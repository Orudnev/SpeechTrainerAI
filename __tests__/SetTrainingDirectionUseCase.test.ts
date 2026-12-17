import {AppContextStore} from '../src/application/AppContext';
import {SetTrainingDirectionUseCase} from '../src/application/SetTrainingDirectionUseCase';
import {TrainingController} from '../src/application/TrainingController';
import {createTrainingCommandRuntime} from '../src/application/TrainingCommandQueue';
import type {TaskManager} from '../src/application/TaskManager';
import {describe, expect, it, jest} from '@jest/globals';

const task = {name: 'A', selectedTopics: ['topic'], plannedDayItemCount: 4, maxFreshItemCount: 2,
  itemUids: ['u0', 'u1', 'u2', 'u3', 'u4'], indf: 1, indr: 3};

function makeStore() {
  const store = new AppContextStore();
  store.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', phraseUid: 'u1', reverseMode: false,
    revision: 7, commandGeneration: 4});
  return store;
}

describe('SetTrainingDirectionUseCase', () => {
  it('publishes the selected direction and its independent cursor UID once after persistence', async () => {
    const store = makeStore();
    const seen: Array<[boolean, string | null, number, number]> = [];
    store.subscribeTask(snapshot => seen.push([snapshot.reverseMode, snapshot.phraseUid, snapshot.taskList[0].indf, snapshot.taskList[0].indr]));
    let finishPersistence!: () => void;
    const persisted = new Promise<void>(resolve => { finishPersistence = resolve; });
    const persist = jest.fn(() => persisted);
    const useCase = new SetTrainingDirectionUseCase(store, {run: async (_command, execute) => execute({} as any)}, persist);

    const changing = useCase.execute(true);
    expect(store.getTaskSnapshot()).toMatchObject({reverseMode: false, phraseUid: 'u1'});
    expect(seen).toEqual([]);
    finishPersistence();
    const result = await changing;

    expect(result.status).toBe('changed');
    if (result.status !== 'changed') throw new Error('Expected the direction transition to publish');
    expect(result.snapshot).toMatchObject({reverseMode: true, phraseUid: 'u3', revision: 7, commandGeneration: 4});
    expect(result.snapshot.taskList[0]).toMatchObject({indf: 1, indr: 3});
    expect(seen).toEqual([[true, 'u3', 1, 3]]);
    expect(persist).toHaveBeenCalledTimes(1);

    await useCase.execute(false);
    expect(store.getTaskSnapshot()).toMatchObject({reverseMode: false, phraseUid: 'u1'});
    expect(store.getTaskSnapshot()?.taskList[0]).toMatchObject({indf: 1, indr: 3});
  });

  it('retains the published direction and phrase when persistence fails', async () => {
    const store = makeStore();
    const before = store.getTaskSnapshot();
    const useCase = new SetTrainingDirectionUseCase(store,
      {run: async (_command, execute) => execute({} as any)},
      async () => { throw new Error('write failed'); });
    await expect(useCase.execute(true)).rejects.toThrow('write failed');
    expect(store.getTaskSnapshot()).toBe(before);
  });

  it('keeps unknown persistence behind the existing reconciliation barrier without publishing', async () => {
    const store = makeStore();
    const before = store.getTaskSnapshot();
    const runtime = createTrainingCommandRuntime(async () => new Promise<never>(() => undefined), () => true);
    const unknown = new Error('direction commit response lost');
    Object.assign(unknown, {requiresReconciliation: true});
    const useCase = new SetTrainingDirectionUseCase(store, runtime, async () => { throw unknown; });

    await expect(useCase.execute(true)).rejects.toBe(unknown);
    expect(runtime.getActiveBarrier()).toMatchObject({command: 'set-training-direction'});
    expect(store.getTaskSnapshot()).toBe(before);
    runtime.shutdown();
  });

  it('serializes direction change before Next and advances only the newly active cursor', async () => {
    const store = makeStore();
    let finishPersistence!: () => void;
    const persistGate = new Promise<void>(resolve => { finishPersistence = resolve; });
    const runtime = createTrainingCommandRuntime(async () => ({}), () => true);
    const useCase = new SetTrainingDirectionUseCase(store, runtime, () => persistGate);
    const transitions: string[] = [];
    const manager = {
      advanceCursor: async (input: any) => {
        transitions.push(input.direction);
        const current = store.getTaskSnapshot()!;
        const key = input.direction === 'reverse' ? 'indr' : 'indf';
        const nextTask = {...current.taskList[0], selectedTopics: [...current.taskList[0].selectedTopics],
          itemUids: [...current.taskList[0].itemUids], [key]: input.expectedCursor + 1};
        const snapshot = store.publishTaskSnapshot({taskList: [nextTask], selectedTaskName: 'A',
          reverseMode: current.reverseMode, phraseUid: input.phraseUid, revision: current.revision + 1,
          commandGeneration: input.expectedRevision + 1});
        return {status: 'committed', value: nextTask, snapshot};
      },
    } as unknown as TaskManager;
    const controller = new TrainingController(manager, store, runtime);

    const changing = useCase.execute(true);
    const next = controller.nextPhrase();
    expect(transitions).toEqual([]);
    expect(store.getTaskSnapshot()?.reverseMode).toBe(false);
    finishPersistence();
    await changing;
    await expect(next).resolves.toMatchObject({status: 'advanced'});
    expect(transitions).toEqual(['reverse']);
    expect(store.getTaskSnapshot()).toMatchObject({reverseMode: true, phraseUid: 'u4'});
    expect(store.getTaskSnapshot()?.taskList[0]).toMatchObject({indf: 1, indr: 4});

    await useCase.execute(false);
    await controller.nextPhrase();
    expect(transitions).toEqual(['reverse', 'forward']);
    expect(store.getTaskSnapshot()).toMatchObject({reverseMode: false, phraseUid: 'u2'});
    expect(store.getTaskSnapshot()?.taskList[0]).toMatchObject({indf: 2, indr: 4});
    runtime.shutdown();
  });
});
