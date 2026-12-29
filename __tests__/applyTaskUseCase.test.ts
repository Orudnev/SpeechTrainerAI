import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
import {describe, expect, it, jest} from '@jest/globals';
import type {PersistenceOutcome} from '../src/application/TrainingCommandQueue';
import {AppContextStore, SharedTaskSnapshot} from '../src/application/AppContext';
import {ApplyTaskUseCase} from '../src/application/ApplyTaskUseCase';
import {
  PreparedTaskProjection,
  TaskManager,
} from '../src/application/TaskManager';
import {TrainingController} from '../src/application/TrainingController';
import {findTrainerPhraseRowIndex} from '../src/components/trainerTaskSubscription';
import {
  assertActiveTaskTrainingCommandContext,
  runTaskTrainingCommand,
} from '../src/db/settings';

const task = (name: string, uid: string | string[], indf = 0, indr = 0) => ({name, selectedTopics: ['a'], plannedDayItemCount: 3,
  itemUids: Array.isArray(uid) ? uid : [uid], indf, indr});
const projection: PreparedTaskProjection = Object.freeze({phraseSchedulingRevision: 0, baseRevision: 1, reverseMode: false, taskName: 'B', selectedTopics: Object.freeze(['a']),
  plannedDayItemCount: 3, itemUids: Object.freeze(['new-0', 'new-1'])});

function setup(commit: (context: unknown) => Promise<unknown>, options: {assertActive?: (context: unknown) => void; after?: (snapshot: SharedTaskSnapshot) => void | Promise<void>; onError?: (error: unknown) => void; runtime?: any; reverse?: boolean; candidateTask?: ReturnType<typeof task>} = {}) {
  const app = new AppContextStore();
  app.publishTaskSnapshot({taskList: [options.candidateTask ?? task('B', 'before', 3, 5), task('A', 'old', 2, 4)],
    selectedTaskName: 'A', phraseUid: 'old-phrase', reverseMode: options.reverse ?? false, revision: 1, commandGeneration: 1});
  const publicationOrder: string[] = [];
  const persist = jest.fn(
    (snapshot: SharedTaskSnapshot, context: {generation: number}) => {
      expect(app.getTaskSnapshot()).toBe(snapshot);
      publicationOrder.push('enqueue');
      return {sequence: 1, completion: commit(context)};
    },
  );
  const repository = {
    enqueue: persist,
    publishApplied: () => {
      publicationOrder.push('mirror');
    },
  };
  const manager = new TaskManager(app, repository as any);
  const prepare = jest.spyOn(manager, 'prepareAppliedSnapshot');
  const mirror = jest.spyOn(manager, 'publishAppliedCompatibilityProjection');
  const context = {commandId: 11, generation: 2, command: 'apply-task-projection'};
  const runtime = options.runtime ?? {
    run: jest.fn(async (_name: string, execute: (ctx: any) => Promise<unknown>) => execute(context)),
    assertActiveContext: jest.fn(options.assertActive ?? (() => undefined)),
  };
  const trainingController = new TrainingController(manager, app, runtime as any);
  const useCase = new ApplyTaskUseCase(manager, app, trainingController, runtime as any, options.after, options.onError);
  return {app, prepare, persist, mirror, context, runtime, manager, trainingController, useCase, publicationOrder};
}

describe('ApplyTaskUseCase', () => {
  it('prepares one isolated frozen B before persistence and publishes that exact B despite a throwing subscriber', async () => {
    const input = {...projection, reverseMode: true, selectedTopics: ['topic'], itemUids: ['one', 'two']};
    let finish!: (outcome: PersistenceOutcome) => void;
    const state = setup(() => new Promise(resolve => { finish = resolve; }), {reverse: true});
    const previous = state.app.getTaskSnapshot()!;
    const select = jest.spyOn(state.trainingController, 'resolvePhraseSelectionForCurrentDirection');
    const received: SharedTaskSnapshot[] = [];
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    state.app.subscribeTask(() => { throw new Error('subscriber'); });
    state.app.subscribeTask(snapshot => {
      received.push(snapshot);
      state.publicationOrder.push('app-context');
    });
    try {
      const applying = state.useCase.execute(input);
      expect(received).toHaveLength(1);
      const prepared = state.prepare.mock.results[0].value as SharedTaskSnapshot;
      const [snapshot, context] = state.persist.mock.calls[0];
      const {
        taskList: tasks,
        selectedTaskName: name,
        reverseMode: reverse,
      } = snapshot;
      expect(tasks).toBe(prepared.taskList);
      expect(prepared).toMatchObject({selectedTaskName: name, revision: 2,
        commandGeneration: context.generation, reverseMode: reverse, phraseUid: 'one'});
      expect(reverse).toBe(true);
      expect(tasks[0]).toMatchObject({name: 'B', indf: 0, indr: 0});
      expect(tasks[1]).toEqual(previous.taskList[1]);
      expect(tasks[1]).not.toBe(previous.taskList[1]);
      expect(Object.isFrozen(prepared)).toBe(true);
      expect(Object.isFrozen(tasks)).toBe(true);
      for (const item of tasks) {
        expect(Object.isFrozen(item)).toBe(true);
        expect(Object.isFrozen(item.itemUids)).toBe(true);
        expect(Object.isFrozen(item.selectedTopics)).toBe(true);
      }
      input.itemUids[0] = 'changed';
      input.selectedTopics.push('changed');
      expect(tasks[0].itemUids).toEqual(['one', 'two']);
      expect(tasks[0].selectedTopics).toEqual(['topic']);
      expect(select.mock.invocationCallOrder[0]).toBeLessThan(state.persist.mock.invocationCallOrder[0]);
      finish({status: 'committed'});
      const result = await applying;
      if (result.status !== 'applied') throw new Error(result.status);
      expect(result.snapshot).toBe(prepared);
      expect(state.app.getTaskSnapshot()).toBe(prepared);
      expect(received[0]).toBe(prepared);
      expect(state.publicationOrder).toEqual([
        'app-context',
        'enqueue',
        'mirror',
      ]);
      expect(state.prepare).toHaveBeenCalledTimes(1);
      expect(select).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it('keeps A and skips persistence if phrase preparation fails', async () => {
    const state = setup(async () => ({status: 'committed'}));
    const previous = state.app.getTaskSnapshot();
    jest.spyOn(state.trainingController, 'resolvePhraseSelectionForCurrentDirection')
      .mockImplementation(() => { throw new Error('selection failed'); });
    expect(await state.useCase.execute(projection)).toMatchObject({status: 'failed', kind: 'error'});
    expect(state.persist).not.toHaveBeenCalled();
    expect(state.app.getTaskSnapshot()).toBe(previous);
    expect(state.mirror).not.toHaveBeenCalled();
  });

  it('waits behind an active cursor command, then publishes the confirmed candidate atomically once before persistence', async () => {
    let releaseCursor!: () => void;
    const cursor = runTaskTrainingCommand('pending-cursor', () => new Promise<void>(resolve => { releaseCursor = resolve; }));
    let finish!: (result: unknown) => void;
    const {app, prepare, useCase, manager, publicationOrder} = setup(() => new Promise(resolve => { finish = resolve; }), {
      runtime: {run: runTaskTrainingCommand, assertActiveContext: assertActiveTaskTrainingCommandContext},
    });
    const received: SharedTaskSnapshot[] = [];
    app.subscribeTask(snapshot => {
      received.push(snapshot);
      publicationOrder.push('app-context');
    });
    const applying = useCase.execute(projection);
    await Promise.resolve();
    try {
      expect(manager.prepareAppliedSnapshot).not.toHaveBeenCalled();
      expect(received).toHaveLength(0);
    } finally {
      releaseCursor();
    }
    await cursor;
    expect(manager.prepareAppliedSnapshot).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(1);
    const candidate = prepare.mock.results[0].value as SharedTaskSnapshot;
    const result = await applying;
    finish({status: 'committed'});
    expect(result.status).toBe('applied');
    expect(received).toHaveLength(1);
    expect(received[0].taskList[0].itemUids).toEqual(['new-0', 'new-1']);
    expect(received[0].selectedTaskName).toBe('B');
    expect(received[0].phraseUid).toBe('new-0');
    expect(received[0].taskList[0].indf).toBe(0);
    expect(received[0].taskList[0].indr).toBe(0);
    expect(received[0].revision).toBe(candidate.revision);
    expect(received[0].commandGeneration).toBe(candidate.commandGeneration);
    expect(received.every(snapshot => snapshot.phraseUid !== null)).toBe(true);
    expect(publicationOrder).toEqual(['app-context', 'enqueue', 'mirror']);
    expect(manager.publishAppliedCompatibilityProjection).toHaveBeenCalledWith(received[0], expect.anything());
    expect(findTrainerPhraseRowIndex([{uid: 'new-0'}], received[0].phraseUid)).toBe(0);
  });

  it('does not update the compatibility mirror or enqueue when AppContext publication fails', async () => {
    const state = setup(async () => ({status: 'committed'}));
    const previous = state.app.getTaskSnapshot();
    jest.spyOn(state.app, 'publishPreparedSnapshot').mockImplementation(() => {
      throw new Error('AppContext publication failed');
    });

    const result = await state.useCase.execute(projection);

    expect(result).toMatchObject({status: 'failed', kind: 'error'});
    expect(state.persist).not.toHaveBeenCalled();
    expect(state.app.getTaskSnapshot()).toBe(previous);
    expect(state.manager.publishAppliedCompatibilityProjection).not.toHaveBeenCalled();
  });

  it('reports mirror failure after successful AppContext publication with the exact published snapshot', async () => {
    const after = jest.fn(() => undefined);
    const state = setup(async () => ({status: 'committed'}), {after});
    state.mirror.mockImplementation(() => {
      throw new Error('mirror publication failed');
    });

    const result = await state.useCase.execute(projection);

    expect(result).toMatchObject({status: 'applied-mirror-publication-failed', error: new Error('mirror publication failed')});
    if (result.status !== 'applied-mirror-publication-failed') throw new Error('Expected mirror failure');
    expect(state.persist).toHaveBeenCalledTimes(1);
    expect(result.snapshot).toBe(state.app.getTaskSnapshot());
    expect(result.snapshot).toMatchObject({selectedTaskName: 'B', phraseUid: 'new-0'});
    await Promise.resolve();
    expect(after).toHaveBeenCalledWith(result.snapshot);
  });

  it('handles empty answers and resets both cursors before selecting in either direction', async () => {
    const empty = setup(async () => ({status: 'committed'}), {candidateTask: task('B', [])});
    const emptyEvents: SharedTaskSnapshot[] = [];
    empty.app.subscribeTask(snapshot => emptyEvents.push(snapshot));
    expect((await empty.useCase.execute({...projection, itemUids: []})).status).toBe('applied');
    expect(emptyEvents).toHaveLength(1);
    expect(emptyEvents[0].phraseUid).toBeNull();

    const invalid = setup(async () => ({status: 'committed'}), {candidateTask: task('B', ['new-0', 'new-1'], 5, -1)});
    expect((await invalid.useCase.execute(projection)).status).toBe('applied');
    expect(invalid.app.getTaskSnapshot()?.phraseUid).toBe('new-0');

    const reverse = setup(async () => ({status: 'committed'}), {
      reverse: true, candidateTask: task('B', ['new-0', 'new-1'], 0, 1),
    });
    expect((await reverse.useCase.execute({...projection, reverseMode: true})).status).toBe('applied');
    expect(reverse.app.getTaskSnapshot()).toMatchObject({reverseMode: true, phraseUid: 'new-0'});
  });

  it.each([
    [false, true],
    [true, false],
  ])('rejects a projection when confirmed direction changes from %s to %s before Apply', async (preparedReverse, currentReverse) => {
    const state = setup(async () => ({status: 'committed'}), {reverse: preparedReverse});
    const oldSnapshot = state.app.getTaskSnapshot()!;
    state.app.publishTrainingDirection(oldSnapshot.revision, currentReverse, currentReverse ? 'old-reverse' : 'old-forward');

    const result = await state.useCase.execute({...projection, reverseMode: preparedReverse});

    expect(result).toEqual({status: 'failed', kind: 'stale'});
      expect(
        (state.manager as any).prepareAppliedSnapshot,
      ).not.toHaveBeenCalled();
    expect(state.manager.publishAppliedCompatibilityProjection).not.toHaveBeenCalled();
    expect(state.app.getTaskSnapshot()).toMatchObject({reverseMode: currentReverse});
  });

  it('rejects stale projections before persistence and prevents publication from an inactive context', async () => {
    const stale = setup(async () => ({status: 'committed'}));
    stale.app.publishTaskSnapshot({taskList: [task('A', 'changed')], selectedTaskName: 'A', revision: 3, commandGeneration: 3});
    expect(await stale.useCase.execute(projection)).toMatchObject({status: 'failed', kind: 'stale'});
    expect(stale.runtime.assertActiveContext).not.toHaveBeenCalled();

    const inactive = setup(async () => ({status: 'committed'}), {assertActive: () => { throw new Error('inactive'); }});
    const before = inactive.app.getTaskSnapshot();
    expect(await inactive.useCase.execute(projection)).toMatchObject({status: 'failed', kind: 'error'});
    expect(inactive.persist).not.toHaveBeenCalled();
    expect(inactive.app.getTaskSnapshot()).toBe(before);
  });

  it('cancels before persistence but publishes if cancellation races durability', async () => {
    const controller = new AbortController();
    controller.abort();
    const before = setup(async () => ({status: 'committed'}));
    expect(await before.useCase.execute(projection, controller.signal)).toEqual({status: 'cancelled'});
    expect(
      (before.useCase as any).taskManager.prepareAppliedSnapshot,
    ).not.toHaveBeenCalled();
    expect(before.manager.publishAppliedCompatibilityProjection).not.toHaveBeenCalled();

    const activeController = new AbortController();
    let finish!: (result: unknown) => void;
    const during = setup(() => new Promise(resolve => { finish = resolve; }));
    const applying = during.useCase.execute(projection, activeController.signal);
    await Promise.resolve();
    activeController.abort();
    finish({status: 'committed'});
    expect((await applying).status).toBe('applied');
    expect(during.app.getTaskSnapshot()?.selectedTaskName).toBe('B');
    expect(during.manager.publishAppliedCompatibilityProjection).toHaveBeenCalledTimes(1);
  });

  it('does not wait for post-publication actions or roll back B when they fail', async () => {
    let finishAction!: () => void;
    const actionError = jest.fn();
    const state = setup(async () => ({status: 'committed'}), {
      runtime: {run: runTaskTrainingCommand, assertActiveContext: assertActiveTaskTrainingCommandContext},
      after: () => new Promise<void>((_, reject) => { finishAction = () => reject(new Error('speech failed')); }),
      onError: actionError,
    });
    const result = await state.useCase.execute(projection);
    expect(result.status).toBe('applied');
    await runTaskTrainingCommand('after-apply-slot', () => 'next command ran');
    finishAction();
    await Promise.resolve();
    await Promise.resolve();
    expect(actionError).toHaveBeenCalledTimes(1);
    expect(state.app.getTaskSnapshot()?.selectedTaskName).toBe('B');
  });
});

it('rechecks the preview revision inside FIFO before preparing or enqueuing',async()=>{
  let resume!:()=>void;
  const gate=new Promise<void>(resolve=>{resume=resolve;});
  const runtime={run:async (_name:string,run:()=>unknown)=>{await gate;return run();},assertActiveContext:jest.fn()};
  const state=setup(async()=>({status:'committed'}),{runtime});
  const pending=state.useCase.execute(projection);
  const changed=state.app.publishTaskSnapshot({...state.app.getTaskSnapshot()!,
    phraseScheduling:schedulingSnapshot([{uid:'a',topic:'new'}])});
  resume();
  await expect(pending).resolves.toEqual({status:'stale-preview'});
  expect(state.app.getTaskSnapshot()).toBe(changed);
  expect(state.prepare).not.toHaveBeenCalled();
  expect(state.persist).not.toHaveBeenCalled();
});
