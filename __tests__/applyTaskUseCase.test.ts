import {expect} from '@jest/globals';
import {AppContextStore, SharedTaskSnapshot} from '../src/application/AppContext';
import {ApplyTaskUseCase} from '../src/application/ApplyTaskUseCase';
import {ApplyPersistenceUnknownError, PreparedTaskProjection, TaskManager} from '../src/application/TaskManager';
import {TrainingController} from '../src/application/TrainingController';
import {findTrainerPhraseRowIndex} from '../src/components/trainerTaskSubscription';
import {assertActiveTaskTrainingCommandContext, getTaskTrainingReconciliationDiagnostics, runTaskTrainingCommand} from '../src/db/settings';

const task = (name: string, uid: string | string[], indf = 0, indr = 0) => ({name, selectedTopics: ['a'], plannedDayItemCount: 3,
  maxFreshItemCount: 2, itemUids: Array.isArray(uid) ? uid : [uid], indf, indr});
const projection: PreparedTaskProjection = Object.freeze({baseRevision: 1, reverseMode: false, taskName: 'B', selectedTopics: Object.freeze(['a']),
  plannedDayItemCount: 3, maxFreshItemCount: 2, itemUids: Object.freeze(['new'])});

function setup(commit: (context: unknown) => Promise<unknown>, options: {assertActive?: (context: unknown) => void; after?: (snapshot: SharedTaskSnapshot) => void | Promise<void>; onError?: (error: unknown) => void; runtime?: any; reverse?: boolean; candidateTask?: ReturnType<typeof task>} = {}) {
  const app = new AppContextStore();
  app.publishTaskSnapshot({taskList: [task('A', 'old', 2, 4)], selectedTaskName: 'A', phraseUid: 'old-phrase', reverseMode: options.reverse ?? false, revision: 1, commandGeneration: 1});
  const candidateStore = new AppContextStore();
  const candidate = candidateStore.publishTaskSnapshot({taskList: [options.candidateTask ?? task('B', ['new-0', 'new-1'])], selectedTaskName: 'B', phraseUid: null, reverseMode: options.reverse ?? false, revision: 2, commandGeneration: 2});
  const publicationOrder: string[] = [];
  const commitProjection = jest.fn(async (context: unknown) => {
    const result = await commit(context) as any;
    if (result?.status === 'committed') publicationOrder.push('persistence');
    return result?.status === 'committed' && !result.snapshot
      ? {...result, snapshot: candidate, value: candidate.taskList[0]}
      : result;
  });
  const publishAppliedCompatibilityProjection = jest.fn(() => publicationOrder.push('mirror'));
  const manager = {getSnapshot: () => app.getTaskSnapshot(), commitProjection,
    publishAppliedCompatibilityProjection} as unknown as TaskManager;
  const context = {commandId: 11, generation: 2, command: 'apply-task-projection'};
  const runtime = options.runtime ?? {
    run: jest.fn(async (_name: string, execute: (ctx: any) => Promise<unknown>) => execute(context)),
    assertActiveContext: jest.fn(options.assertActive ?? (() => undefined)),
  };
  const trainingController = new TrainingController(manager, app, runtime as any);
  const useCase = new ApplyTaskUseCase(manager, app, trainingController, runtime as any, options.after, options.onError);
  return {app, candidate, context, runtime, manager, trainingController, useCase, publicationOrder};
}

describe('ApplyTaskUseCase', () => {
  it('waits behind an active cursor command, then publishes the confirmed candidate atomically once after persistence', async () => {
    let releaseCursor!: () => void;
    const cursor = runTaskTrainingCommand('pending-cursor', () => new Promise<void>(resolve => { releaseCursor = resolve; }));
    let finish!: (result: unknown) => void;
    const {app, candidate, useCase, manager, publicationOrder} = setup(() => new Promise(resolve => { finish = resolve; }), {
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
      expect(manager.commitProjection).not.toHaveBeenCalled();
      expect(received).toHaveLength(0);
    } finally {
      releaseCursor();
    }
    await cursor;
    expect(manager.commitProjection).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(0);
    finish({status: 'committed', value: candidate.taskList[0], snapshot: candidate});
    const result = await applying;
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
    expect(publicationOrder).toEqual(['persistence', 'app-context', 'mirror']);
    expect(manager.publishAppliedCompatibilityProjection).toHaveBeenCalledWith(received[0], expect.anything());
    expect(findTrainerPhraseRowIndex([{uid: 'new-0'}], received[0].phraseUid)).toBe(0);
  });

  it('does not update the compatibility mirror when AppContext publication fails after persistence', async () => {
    const state = setup(async () => ({status: 'committed'}));
    const previous = state.app.getTaskSnapshot();
    jest.spyOn(state.app, 'publishAppliedSnapshot').mockImplementation(() => {
      throw new Error('AppContext publication failed');
    });

    const result = await state.useCase.execute(projection);

    expect(result).toMatchObject({status: 'persisted-publication-failed'});
    expect(state.app.getTaskSnapshot()).toBe(previous);
    expect(state.manager.publishAppliedCompatibilityProjection).not.toHaveBeenCalled();
  });

  it('reports mirror failure after successful AppContext publication with the exact published snapshot', async () => {
    const after = jest.fn();
    const state = setup(async () => ({status: 'committed'}), {after});
    (state.manager.publishAppliedCompatibilityProjection as jest.Mock).mockImplementation(() => {
      throw new Error('mirror publication failed');
    });

    const result = await state.useCase.execute(projection);

    expect(result).toMatchObject({status: 'applied-mirror-publication-failed', error: new Error('mirror publication failed')});
    expect(result.status).toBe('applied-mirror-publication-failed');
    expect(result.snapshot).toBe(state.app.getTaskSnapshot());
    expect(result.snapshot).toMatchObject({selectedTaskName: 'B', phraseUid: 'new-0'});
    await Promise.resolve();
    expect(after).toHaveBeenCalledWith(result.snapshot);
  });

  it('retains A for definite persistence failure and unknown Apply outcome', async () => {
    const definite = setup(async () => ({status: 'not-committed', reason: 'rollback'}));
    const originalA = definite.app.getTaskSnapshot();
    const resolveSelection = jest.spyOn(definite.trainingController, 'resolvePhraseSelectionForCurrentDirection');
    expect((await definite.useCase.execute(projection)).status).toBe('failed');
    expect(definite.app.getTaskSnapshot()).toBe(originalA);
    expect(resolveSelection).not.toHaveBeenCalled();
    expect(definite.manager.publishAppliedCompatibilityProjection).not.toHaveBeenCalled();

    const unknown = setup(async () => { throw new ApplyPersistenceUnknownError(new Error('lost commit response')); });
    const unknownA = unknown.app.getTaskSnapshot();
    const result = await unknown.useCase.execute(projection);
    expect(result).toMatchObject({status: 'failed', kind: 'unknown'});
    expect(unknown.app.getTaskSnapshot()).toBe(unknownA);
    expect(unknown.manager.publishAppliedCompatibilityProjection).not.toHaveBeenCalled();
    expect(unknown.runtime.run).toHaveBeenCalledTimes(1);
  });

  it('publishes null for an empty or invalid Apply candidate and honors the selected direction', async () => {
    const empty = setup(async () => ({status: 'committed'}), {candidateTask: task('B', [])});
    const emptyEvents: SharedTaskSnapshot[] = [];
    empty.app.subscribeTask(snapshot => emptyEvents.push(snapshot));
    expect((await empty.useCase.execute(projection)).status).toBe('applied');
    expect(emptyEvents).toHaveLength(1);
    expect(emptyEvents[0].phraseUid).toBeNull();

    const invalid = setup(async () => ({status: 'committed'}), {candidateTask: task('B', ['new-0', 'new-1'], 5, -1)});
    expect((await invalid.useCase.execute(projection)).status).toBe('applied');
    expect(invalid.app.getTaskSnapshot()?.phraseUid).toBeNull();

    const reverse = setup(async () => ({status: 'committed'}), {
      reverse: true, candidateTask: task('B', ['new-0', 'new-1'], 0, 1),
    });
    expect((await reverse.useCase.execute({...projection, reverseMode: true})).status).toBe('applied');
    expect(reverse.app.getTaskSnapshot()).toMatchObject({reverseMode: true, phraseUid: 'new-1'});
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
    expect((state.manager as any).commitProjection).not.toHaveBeenCalled();
    expect(state.manager.publishAppliedCompatibilityProjection).not.toHaveBeenCalled();
    expect(state.app.getTaskSnapshot()).toMatchObject({reverseMode: currentReverse});
  });

  it('consumes unknown persistence inside the real queue without establishing recovery', async () => {
    const state = setup(async () => { throw new ApplyPersistenceUnknownError(new Error('commit unknown')); }, {
      runtime: {run: runTaskTrainingCommand, assertActiveContext: assertActiveTaskTrainingCommandContext},
    });
    const result = await state.useCase.execute(projection);
    expect(result).toMatchObject({status: 'failed', kind: 'unknown'});
    expect(getTaskTrainingReconciliationDiagnostics().some(item => item.command === 'apply-task-projection')).toBe(false);
  });

  it('rejects stale projections before persistence and prevents publication from an inactive context', async () => {
    const stale = setup(async () => ({status: 'committed'}));
    stale.app.publishTaskSnapshot({taskList: [task('A', 'changed')], selectedTaskName: 'A', revision: 3, commandGeneration: 3});
    expect(await stale.useCase.execute(projection)).toMatchObject({status: 'failed', kind: 'stale'});
    expect(stale.runtime.assertActiveContext).not.toHaveBeenCalled();

    const inactive = setup(async () => ({status: 'committed', snapshot: stale.candidate}), {assertActive: () => { throw new Error('inactive'); }});
    const before = inactive.app.getTaskSnapshot();
    expect((await inactive.useCase.execute(projection)).status).toBe('persisted-publication-failed');
    expect(inactive.app.getTaskSnapshot()).toBe(before);
  });

  it('cancels before persistence but publishes if cancellation races a confirmed commit', async () => {
    const controller = new AbortController();
    controller.abort();
    const before = setup(async () => ({status: 'committed'}));
    expect(await before.useCase.execute(projection, controller.signal)).toEqual({status: 'cancelled'});
    expect((before.useCase as any).taskManager.commitProjection).not.toHaveBeenCalled();
    expect(before.manager.publishAppliedCompatibilityProjection).not.toHaveBeenCalled();

    const activeController = new AbortController();
    let finish!: (result: unknown) => void;
    const during = setup(() => new Promise(resolve => { finish = resolve; }));
    const applying = during.useCase.execute(projection, activeController.signal);
    await Promise.resolve();
    activeController.abort();
    finish({status: 'committed', snapshot: during.candidate, value: during.candidate.taskList[0]});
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
