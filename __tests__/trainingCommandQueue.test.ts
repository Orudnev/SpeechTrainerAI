import {TrainingCommandQueue} from '../src/application/TrainingCommandQueue';
import {TrainingReconciliationCoordinator} from '../src/application/TrainingReconciliationCoordinator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

describe('TrainingCommandQueue', () => {
  test('executes commands strictly FIFO without concurrent handlers', async () => {
    const queue = new TrainingCommandQueue();
    const firstGate = deferred<number>();
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const first = queue.run('first', async () => {
      active += 1;
      maxActive = Math.max(active, maxActive);
      events.push('first-start');
      const value = await firstGate.promise;
      events.push('first-end');
      active -= 1;
      return value;
    });
    const second = queue.run('second', () => {
      active += 1;
      maxActive = Math.max(active, maxActive);
      events.push('second');
      active -= 1;
      return 2;
    });
    await flush();
    expect(events).toEqual(['first-start']);
    firstGate.resolve(1);
    await expect(first).resolves.toBe(1);
    await expect(second).resolves.toBe(2);
    expect(events).toEqual(['first-start', 'first-end', 'second']);
    expect(maxActive).toBe(1);
  });

  test('holds later commands behind a barrier until explicit reconciliation confirmation', async () => {
    const queue = new TrainingCommandQueue();
    const handlerGate = deferred<void>();
    let observedBarrier: {id: number} | undefined;
    queue.setReconciliationHandler(async barrier => {
      observedBarrier = barrier;
      await handlerGate.promise;
    });
    const uncertain = Object.assign(new Error('commit uncertain'), {requiresReconciliation: true});
    const calls: string[] = [];
    const first = queue.run('uncertain-write', () => { calls.push('first'); throw uncertain; });
    const second = queue.run('later-write', () => { calls.push('second'); return 'done'; });

    await expect(first).rejects.toBe(uncertain);
    await flush();
    expect(queue.activeBarrier?.command).toBe('uncertain-write');
    expect(calls).toEqual(['first']);

    queue.confirmReconciled(observedBarrier!.id);
    handlerGate.resolve();
    await expect(second).resolves.toBe('done');
    expect(calls).toEqual(['first', 'second']);
  });

  test('does not release a barrier when reconciliation fails; FIFO callers retain their results', async () => {
    const queue = new TrainingCommandQueue();
    queue.setReconciliationHandler(async () => { throw new Error('reconcile unavailable'); });
    const uncertain = Object.assign(new Error('unknown'), {requiresReconciliation: true});
    const first = queue.run('write', () => { throw uncertain; });
    const later = queue.run('later', () => 'later-result');
    const laterOutcome = later.catch(error => error);
    await expect(first).rejects.toBe(uncertain);
    await flush();
    expect(queue.activeBarrier).not.toBeNull();
    await flush();
    expect(queue.activeBarrier).not.toBeNull();
    queue.shutdown(new Error('test complete'));
    await expect(laterOutcome).resolves.toMatchObject({message: 'test complete'});
  });

  test('cancelling a queued command does not reorder commands around the active one', async () => {
    const queue = new TrainingCommandQueue();
    const gate = deferred<void>();
    const events: string[] = [];
    const first = queue.run('active', async () => { events.push('active'); await gate.promise; });
    const controller = new AbortController();
    const cancelled = queue.run('cancelled', () => events.push('cancelled'), controller.signal);
    const last = queue.run('last', () => events.push('last'));
    controller.abort();
    await expect(cancelled).rejects.toThrow('cancelled while queued');
    gate.resolve();
    await first;
    await last;
    expect(events).toEqual(['active', 'last']);
  });
});

describe('TrainingReconciliationCoordinator', () => {
  test.each(['previous', 'proposed', 'newer-confirmed'])('publishes the database snapshot (%s) instead of guessing a command outcome', async persistedName => {
    const queue = new TrainingCommandQueue();
    const coordinator = new TrainingReconciliationCoordinator(queue);
    const published: string[] = [];
    coordinator.configureRecovery(async () => {
      published.push(persistedName);
      return {taskCount: 1, selectedTaskName: persistedName, source: 'persisted-snapshot'};
    });
    const unknown = Object.assign(new Error('commit status unknown'), {requiresReconciliation: true});
    const first = queue.run('task-state-write', () => { throw unknown; });
    const next = queue.run('queued-transition', () => published[published.length - 1]);
    await expect(first).rejects.toBe(unknown);
    await flush();
    await expect(next).resolves.toBe(persistedName);
    expect(published).toEqual([persistedName]);
    expect(queue.activeBarrier).toBeNull();
  });

  test('publishes confirmed persisted state before resuming FIFO commands and retries failures idempotently', async () => {
    const queue = new TrainingCommandQueue();
    const coordinator = new TrainingReconciliationCoordinator(queue);
    const persisted = {selectedTaskName: 'previous'};
    const published: string[] = [];
    let failReads = true;
    coordinator.configureRecovery(async () => {
      if (failReads) throw new Error('database read unavailable');
      published.push(persisted.selectedTaskName);
      return {taskCount: 1, selectedTaskName: persisted.selectedTaskName, source: 'persisted-snapshot'};
    });
    const uncertain = Object.assign(new Error('transaction result unknown'), {requiresReconciliation: true});
    const command = queue.run('cursor', () => { throw uncertain; });
    const next = queue.run('next-cursor', () => 'next');
    await expect(command).rejects.toBe(uncertain);
    await flush();
    expect(queue.activeBarrier).not.toBeNull();
    expect(coordinator.getDiagnostics().at(-1)?.state).toBe('failed');

    failReads = false;
    await coordinator.retryPending();
    await expect(next).resolves.toBe('next');
    expect(published).toEqual(['previous']);
    expect(coordinator.getDiagnostics().at(-1)?.state).toBe('succeeded');
    await coordinator.retryPending();
    expect(published).toEqual(['previous']);
  });
});
