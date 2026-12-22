import {describe, expect, test} from '@jest/globals';
import {createTrainingCommandRuntime, CommandContext} from '../src/application/TrainingCommandQueue';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
type Snapshot = {value: string};
const unknownError = () => Object.assign(new Error('commit status unknown'), {requiresReconciliation: true});

describe('TrainingCommandRuntime FIFO and reconciliation', () => {
  test('executes strictly FIFO without parallel command execution', async () => {
    const gate = deferred<number>();
    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;
    const runtime = createTrainingCommandRuntime<Snapshot>(async () => ({value: 'persisted'}), () => true);
    const first = runtime.run('first', async () => {
      active += 1; maxActive = Math.max(maxActive, active); calls.push('first-start');
      const result = await gate.promise;
      calls.push('first-end'); active -= 1;
      return result;
    });
    const second = runtime.run('second', () => { active += 1; maxActive = Math.max(maxActive, active); calls.push('second'); active -= 1; return 2; });
    await flush();
    expect(calls).toEqual(['first-start']);
    gate.resolve(1);
    await expect(first).resolves.toBe(1);
    await expect(second).resolves.toBe(2);
    expect(calls).toEqual(['first-start', 'first-end', 'second']);
    expect(maxActive).toBe(1);
  });

  test('unknown write blocks FIFO until persisted snapshot is published then resumed', async () => {
    const recovered: string[] = [];
    const runtime = createTrainingCommandRuntime<Snapshot>(
      async () => ({value: 'confirmed-db'}),
      snapshot => { recovered.push(snapshot.value); return true; },
    );
    const first = runtime.run('uncertain-write', () => { throw unknownError(); });
    const next = runtime.run('next', () => recovered.at(-1));
    await expect(first).rejects.toMatchObject({requiresReconciliation: true});
    await expect(next).resolves.toBe('confirmed-db');
    expect(recovered).toEqual(['confirmed-db']);
    expect(runtime.getActiveBarrier()).toBeNull();
  });

  test('failed recovery retains barrier and queued command until explicit retry succeeds', async () => {
    let fail = true;
    const published: string[] = [];
    const runtime = createTrainingCommandRuntime<Snapshot>(
      async () => { if (fail) throw new Error('read failed'); return {value: 'db-value'}; },
      snapshot => { published.push(snapshot.value); return true; },
    );
    const first = runtime.run('uncertain-write', () => { throw unknownError(); });
    let nextStarted = false;
    const next = runtime.run('queued', () => { nextStarted = true; return 'done'; });
    await expect(first).rejects.toMatchObject({requiresReconciliation: true});
    await flush();
    expect(runtime.getActiveBarrier()).not.toBeNull();
    expect(runtime.getReconciliationDiagnostics().at(-1)?.state).toBe('failed');
    expect(nextStarted).toBe(false);
    fail = false;
    await runtime.retryPendingReconciliation();
    await expect(next).resolves.toBe('done');
    expect(published).toEqual(['db-value']);
  });

  test('queued cancellation preserves order and does not execute cancelled work', async () => {
    const gate = deferred<void>();
    const events: string[] = [];
    const runtime = createTrainingCommandRuntime<Snapshot>(async () => ({value: 'db'}), () => true);
    const first = runtime.run('active', async () => { events.push('active'); await gate.promise; });
    const controller = new AbortController();
    const cancelled = runtime.run('cancelled', () => events.push('cancelled'), controller.signal);
    const final = runtime.run('final', () => events.push('final'));
    controller.abort();
    await expect(cancelled).rejects.toThrow('cancelled while queued');
    gate.resolve();
    await first;
    await final;
    expect(events).toEqual(['active', 'final']);
  });

  test('TaskEditor boundary clears waiting training work but preserves the active command and other queued work', async () => {
    const gate = deferred<void>();
    const events: string[] = [];
    const runtime = createTrainingCommandRuntime<Snapshot>(async () => ({value: 'db'}), () => true);
    const active = runtime.run('active-training', async () => { events.push('active-start'); await gate.promise; events.push('active-end'); }, undefined, 'training');
    const nextTraining = runtime.run('next-training', () => events.push('cancelled-training'), undefined, 'training')
      .catch(error => error);
    const appWork = runtime.run('unrelated-settings', () => events.push('settings'));
    expect(runtime.clearPendingTrainingCommands()).toBe(1);
    expect(await nextTraining).toMatchObject({name: 'TrainingCommandClearedError'});
    expect(events).toEqual(['active-start']);
    gate.resolve();
    await active;
    await appWork;
    expect(events).toEqual(['active-start', 'active-end', 'settings']);
  });

  test('duplicate retry notifications reuse the in-flight recovery and publish once', async () => {
    const read = deferred<Snapshot>();
    let reads = 0;
    let publications = 0;
    const runtime = createTrainingCommandRuntime<Snapshot>(
      () => { reads += 1; return read.promise; },
      () => { publications += 1; return true; },
    );
    const first = runtime.run('unknown', () => { throw unknownError(); });
    await expect(first).rejects.toMatchObject({requiresReconciliation: true});
    await flush();
    const retryA = runtime.retryPendingReconciliation();
    const retryB = runtime.retryPendingReconciliation();
    expect(retryA).toBe(retryB);
    expect(reads).toBe(1);
    read.resolve({value: 'current-db'});
    await Promise.all([retryA, retryB]);
    expect(publications).toBe(1);
    await runtime.retryPendingReconciliation();
    expect(publications).toBe(1);
  });

  test('concurrent retries wait for cancelled recovery and publish only the fresh result', async () => {
    const oldRead = deferred<Snapshot>();
    let readCount = 0;
    const published: string[] = [];
    const runtime = createTrainingCommandRuntime<Snapshot>(
      () => { readCount += 1; return readCount === 1 ? oldRead.promise : Promise.resolve({value: 'new'}); },
      snapshot => { published.push(snapshot.value); return true; },
    );
    const first = runtime.run('unknown', () => { throw unknownError(); });
    await expect(first).rejects.toMatchObject({requiresReconciliation: true});
    await flush();
    runtime.cancelActiveReconciliation();
    const retry = runtime.retryPendingReconciliation();
    expect(runtime.retryPendingReconciliation()).toBe(retry);
    await flush();
    expect(readCount).toBe(1);
    expect(runtime.getActiveBarrier()).not.toBeNull();
    expect(published).toEqual([]);
    oldRead.resolve({value: 'old'});
    await retry;
    expect(readCount).toBe(2);
    expect(runtime.getActiveBarrier()).toBeNull();
    expect(published).toEqual(['new']);
  });

  test('a second barrier can start only after the cancelled read and its retry finish', async () => {
    const oldRead = deferred<Snapshot>();
    const newBarrierRead = deferred<Snapshot>();
    let reads = 0;
    const state = {value: 'initial', revision: 0};
    const runtime = createTrainingCommandRuntime<Snapshot>(
      () => {
        reads += 1;
        if (reads === 1) return oldRead.promise;
        if (reads === 2) return Promise.resolve({value: 'confirmed-A'});
        return newBarrierRead.promise;
      },
      snapshot => {
        state.value = snapshot.value;
        state.revision += 1;
        return true;
      },
    );
    const first = runtime.run('unknown-A', () => { throw unknownError(); });
    const second = runtime.run('unknown-B', () => { throw unknownError(); });
    await expect(first).rejects.toMatchObject({requiresReconciliation: true});
    const firstBarrier = runtime.getActiveBarrier()!;
    runtime.cancelActiveReconciliation();
    const retry = runtime.retryPendingReconciliation();
    await flush();
    expect(runtime.getActiveBarrier()).toBe(firstBarrier);
    expect(state).toEqual({value: 'initial', revision: 0});
    oldRead.resolve({value: 'stale-A'});
    await retry;
    await flush();
    const secondBarrier = runtime.getActiveBarrier()!;
    expect(secondBarrier.id).not.toBe(firstBarrier.id);
    expect(state).toEqual({value: 'confirmed-A', revision: 1});

    newBarrierRead.resolve({value: 'confirmed-B'});
    await expect(second).rejects.toMatchObject({requiresReconciliation: true});
    await flush();
    expect(runtime.getActiveBarrier()).toBeNull();
    expect(state).toEqual({value: 'confirmed-B', revision: 2});
  });

  test('failed recovery does not publish or clear barrier; retry reads actual state', async () => {
    let revision = 0;
    const runtime = createTrainingCommandRuntime<Snapshot>(
      async () => { if (revision === 0) throw new Error('offline'); return {value: `db-${revision}`}; },
      () => { revision += 1; return true; },
    );
    const first = runtime.run('unknown', () => { throw unknownError(); });
    await expect(first).rejects.toMatchObject({requiresReconciliation: true});
    await flush();
    expect(revision).toBe(0);
    expect(runtime.getActiveBarrier()).not.toBeNull();
    revision = 10;
    await runtime.retryPendingReconciliation();
    expect(revision).toBe(11);
    expect(runtime.getActiveBarrier()).toBeNull();
  });
});

describe('TrainingCommandRuntime ownership context', () => {
  test('unrelated code cannot mutate during await; nested context survives and expires at completion', async () => {
    const gate = deferred<void>();
    let captured!: CommandContext;
    const runtime = createTrainingCommandRuntime<Snapshot>(async () => ({value: 'db'}), () => true);
    const command = runtime.run('A', async context => {
      captured = context;
      runtime.assertActiveContext(context);
      await gate.promise;
      runtime.assertActiveContext(context);
      return 'done';
    });
    await flush();
    expect(() => runtime.assertActiveContext({commandId: captured.commandId, generation: captured.generation, command: 'forged'} as CommandContext)).toThrow();
    expect(() => runtime.assertActiveContext(captured)).not.toThrow();
    gate.resolve();
    await expect(command).resolves.toBe('done');
    expect(() => runtime.assertActiveContext(captured)).toThrow();
  });

  test('context from completed A cannot authorize a mutation while queued command B executes', async () => {
    const gate = deferred<void>();
    let contextA!: CommandContext;
    let rejectedOldContext = false;
    const runtime = createTrainingCommandRuntime<Snapshot>(async () => ({value: 'db'}), () => true);
    const a = runtime.run('A', context => { contextA = context; });
    const b = runtime.run('B', async () => {
      await gate.promise;
      try { runtime.assertActiveContext(contextA); } catch { rejectedOldContext = true; }
    });
    await a;
    await flush();
    gate.resolve();
    await b;
    expect(rejectedOldContext).toBe(true);
  });
});
