import {AppContextStore} from '../src/application/AppContext';
import {TrainingController} from '../src/application/TrainingController';
import type {TaskManager} from '../src/application/TaskManager';
import {createTrainerActions} from '../src/speech/actions/TrainerActions';
import {describe, expect, it, jest} from '@jest/globals';
import {getTaskItemIndex} from '../src/helpers/getNextItemUid';

const makeTask = (indf = 0, indr = 1, itemUids = ['u1', 'u2', 'u3']) => ({
  name: 'A', selectedTopics: ['topic'], plannedDayItemCount: 3, maxFreshItemCount: 2,
  itemUids, indf, indr,
});

function setup(options: {reverse?: boolean; task?: ReturnType<typeof makeTask>} = {}) {
  const state = new AppContextStore();
  state.publishTaskSnapshot({taskList: [options.task ?? makeTask()], selectedTaskName: 'A', phraseUid: 'u1', revision: 4, commandGeneration: 2});
  const runtime = {run: jest.fn(async (_name: string, execute: (context: any) => unknown) => execute({commandId: 8, generation: 9, command: _name}))} as any;
  const manager = {
    advanceCursor: jest.fn(async (input: any, _context: any) => {
      const current = state.getTaskSnapshot()!;
      const cursor = input.direction === 'reverse' ? 'indr' : 'indf';
      const task = {...current.taskList[0], selectedTopics: [...current.taskList[0].selectedTopics], itemUids: [...current.taskList[0].itemUids],
        [cursor]: (current.taskList[0][cursor] + 1) % current.taskList[0].itemUids.length};
      const snapshot = state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', phraseUid: input.phraseUid,
        revision: current.revision + 1, commandGeneration: 9});
      return {status: 'committed', value: task, snapshot};
    }),
  } as unknown as TaskManager;
  const controller = new TrainingController(manager, state, runtime, () => options.reverse ?? false);
  return {state, manager, runtime, controller};
}

describe('TrainingController nextPhrase', () => {
  it('persists and publishes one forward cursor transition with its phrase UID atomically', async () => {
    const {state, manager, controller} = setup();
    const observed: Array<[number, string | null]> = [];
    state.subscribeTask(snapshot => observed.push([snapshot.taskList[0].indf, snapshot.phraseUid]));
    expect(await controller.nextPhrase()).toMatchObject({status: 'advanced'});
    expect(manager.advanceCursor).toHaveBeenCalledWith(expect.objectContaining({direction: 'forward', expectedCursor: 0, expectedRevision: 4, phraseUid: 'u2'}), expect.anything());
    expect(observed).toEqual([[1, 'u2']]);
  });

  it('uses the reverse cursor and UID without retaining controller state', async () => {
    const {state, manager, controller} = setup({reverse: true});
    expect(await controller.nextPhrase()).toMatchObject({status: 'advanced'});
    expect(manager.advanceCursor).toHaveBeenCalledWith(expect.objectContaining({direction: 'reverse', expectedCursor: 1, phraseUid: 'u3'}), expect.anything());
    expect(state.getTaskSnapshot()?.phraseUid).toBe('u3');
    expect(controller).not.toHaveProperty('task');
    expect(controller).not.toHaveProperty('cursor');
    expect(controller).not.toHaveProperty('phraseUid');
  });

  it('does not report success for failed, unknown, or stale cursor persistence', async () => {
    const failed = setup();
    (failed.manager.advanceCursor as jest.Mock).mockImplementationOnce(async () => ({status: 'not-committed', reason: 'db'}));
    expect(await failed.controller.nextPhrase()).toMatchObject({status: 'failed'});

    const unknown = setup();
    (unknown.manager.advanceCursor as jest.Mock).mockImplementationOnce(async () => ({status: 'unknown', error: 'lost response'}));
    await expect(unknown.controller.nextPhrase()).rejects.toMatchObject({requiresReconciliation: true});

    const stale = setup();
    (stale.manager.advanceCursor as jest.Mock).mockImplementationOnce(async () => { throw new Error('Task cursor is stale'); });
    expect(await stale.controller.nextPhrase()).toMatchObject({status: 'failed'});
  });

  it('honors cancellation before persistence and leaves an empty task unchanged', async () => {
    const cancelled = setup();
    expect(await cancelled.controller.nextPhrase(() => true)).toEqual({status: 'cancelled'});
    expect(cancelled.manager.advanceCursor).not.toHaveBeenCalled();

    const empty = setup({task: makeTask(0, 0, [])});
    const before = empty.state.getTaskSnapshot();
    expect(await empty.controller.nextPhrase()).toEqual({status: 'empty'});
    expect(empty.manager.advanceCursor).not.toHaveBeenCalled();
    expect(empty.state.getTaskSnapshot()).toBe(before);
  });

  it('returns no-task when shared task state is not loaded', async () => {
    const state = new AppContextStore();
    const manager = {advanceCursor: jest.fn()} as unknown as TaskManager;
    const controller = new TrainingController(manager, state, {run: async (_name, execute) => execute({} as any)}, () => false);
    expect(await controller.nextPhrase()).toEqual({status: 'no-task'});
    expect(manager.advanceCursor).not.toHaveBeenCalled();
  });

  it('routes the shared UI/voice next action to one controller transition', async () => {
    const {manager, controller} = setup();
    const actions = createTrainerActions({getCurrentQuestion: () => 'q', getTrainingEngineId: () => 'vosk-ru',
      isActive: () => true, nextPhrase: async isCancelled => { await controller.nextPhrase(isCancelled); }, repeatQuestion: async () => undefined});
    await actions.nextPhrase();
    expect(manager.advanceCursor).toHaveBeenCalledTimes(1);
  });

  it('keeps a confirmed UID detectable as missing from the loaded phrase rows', async () => {
    const {state, controller} = setup();
    const result = await controller.nextPhrase();
    expect(result.status).toBe('advanced');
    const snapshot = state.getTaskSnapshot()!;
    const selected = snapshot.taskList.find(task => task.name === snapshot.selectedTaskName)!;
    expect(snapshot.phraseUid).toBe('u2');
    expect(getTaskItemIndex([{uid: 'u1'}, {uid: 'u3'}] as any, selected as any, false)).toBe(-1);
  });
});
