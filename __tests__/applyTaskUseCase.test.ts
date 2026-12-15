import {AppContextStore, SharedTaskSnapshot} from '../src/application/AppContext';
import {ApplyTaskUseCase} from '../src/application/ApplyTaskUseCase';
import {ApplyPersistenceUnknownError, PreparedTaskProjection, TaskManager} from '../src/application/TaskManager';
import {assertActiveTaskTrainingCommandContext, getTaskTrainingReconciliationDiagnostics, runTaskTrainingCommand} from '../src/db/settings';

const task = (name: string, uid: string, indf = 0, indr = 0) => ({name, selectedTopics: ['a'], plannedDayItemCount: 3,
  maxFreshItemCount: 2, itemUids: [uid], indf, indr});
const projection: PreparedTaskProjection = Object.freeze({baseRevision: 1, taskName: 'B', selectedTopics: Object.freeze(['a']),
  plannedDayItemCount: 3, maxFreshItemCount: 2, itemUids: Object.freeze(['new'])});

function setup(commit: (context: unknown) => Promise<unknown>, options: {assertActive?: (context: unknown) => void; after?: (snapshot: SharedTaskSnapshot) => void | Promise<void>; onError?: (error: unknown) => void; runtime?: any} = {}) {
  const app = new AppContextStore();
  app.publishTaskSnapshot({taskList: [task('A', 'old', 2, 4)], selectedTaskName: 'A', phraseUid: 'old-phrase', revision: 1, commandGeneration: 1});
  const candidateStore = new AppContextStore();
  const candidate = candidateStore.publishTaskSnapshot({taskList: [task('B', 'new')], selectedTaskName: 'B', phraseUid: null, revision: 2, commandGeneration: 2});
  const commitProjection = jest.fn(async (context: unknown) => {
    const result = await commit(context) as any;
    return result?.status === 'committed' && !result.snapshot
      ? {...result, snapshot: candidate, value: candidate.taskList[0]}
      : result;
  });
  const manager = {getSnapshot: () => app.getTaskSnapshot(), commitProjection} as unknown as TaskManager;
  const context = {commandId: 11, generation: 2, command: 'apply-task-projection'};
  const runtime = options.runtime ?? {
    run: jest.fn(async (_name: string, execute: (ctx: any) => Promise<unknown>) => execute(context)),
    assertActiveContext: jest.fn(options.assertActive ?? (() => undefined)),
  };
  const useCase = new ApplyTaskUseCase(manager, app, runtime as any, options.after, options.onError);
  return {app, candidate, context, runtime, useCase};
}

describe('ApplyTaskUseCase', () => {
  it('waits for persistence, then publishes the exact confirmed candidate atomically once', async () => {
    let finish!: (result: unknown) => void;
    const {app, candidate, useCase} = setup(() => new Promise(resolve => { finish = resolve; }));
    const received: SharedTaskSnapshot[] = [];
    app.subscribeTask(snapshot => received.push(snapshot));
    const applying = useCase.execute(projection);
    await Promise.resolve();
    expect(received).toHaveLength(0);
    finish({status: 'committed', value: candidate.taskList[0], snapshot: candidate});
    const result = await applying;
    expect(result.status).toBe('applied');
    expect(received).toHaveLength(1);
    expect(received[0].taskList[0].itemUids).toEqual(['new']);
    expect(received[0].selectedTaskName).toBe('B');
    expect(received[0].phraseUid).toBeNull();
    expect(received[0].taskList[0].indf).toBe(0);
    expect(received[0].taskList[0].indr).toBe(0);
    expect(received[0].revision).toBe(candidate.revision);
  });

  it('retains A for definite persistence failure and unknown Apply outcome', async () => {
    const definite = setup(async () => ({status: 'not-committed', reason: 'rollback'}));
    const originalA = definite.app.getTaskSnapshot();
    expect((await definite.useCase.execute(projection)).status).toBe('failed');
    expect(definite.app.getTaskSnapshot()).toBe(originalA);

    const unknown = setup(async () => { throw new ApplyPersistenceUnknownError(new Error('lost commit response')); });
    const unknownA = unknown.app.getTaskSnapshot();
    const result = await unknown.useCase.execute(projection);
    expect(result).toMatchObject({status: 'failed', kind: 'unknown'});
    expect(unknown.app.getTaskSnapshot()).toBe(unknownA);
    expect(unknown.runtime.run).toHaveBeenCalledTimes(1);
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

    const activeController = new AbortController();
    let finish!: (result: unknown) => void;
    const during = setup(() => new Promise(resolve => { finish = resolve; }));
    const applying = during.useCase.execute(projection, activeController.signal);
    await Promise.resolve();
    activeController.abort();
    finish({status: 'committed', snapshot: during.candidate, value: during.candidate.taskList[0]});
    expect((await applying).status).toBe('applied');
    expect(during.app.getTaskSnapshot()?.selectedTaskName).toBe('B');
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
