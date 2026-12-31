import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
import {AppContextStore} from '../src/application/AppContext';
import {resolvePhraseSelection, TrainingController} from '../src/application/TrainingController';
import type {TaskManager} from '../src/application/TaskManager';
import {createTrainerActions, runNextPhraseAction} from '../src/speech/actions/TrainerActions';
import {CommandExecutor} from '../src/speech/commands/CommandExecutor';
import {describe, expect, it, jest} from '@jest/globals';
import {subscribeToTrainerTaskRevisionChanges} from '../src/components/trainerTaskSubscription';

const makeTask = (indf = 0, indr = 1, itemUids = ['u1', 'u2', 'u3']) => ({
  name: 'A', selectedTopics: ['topic'], plannedDayItemCount: 3,
  itemUids, indf, indr,
});

function setup(options: {reverse?: boolean; task?: ReturnType<typeof makeTask>} = {}) {
  const state = new AppContextStore();
  state.publishTaskSnapshot({phraseScheduling:schedulingSnapshot([
    {uid:'u1',topic:'a',dfcltF:2,dfcltR:2},{uid:'u2',topic:'a',dfcltR:2},{uid:'u3',topic:'a',dfcltF:2}
  ]),taskList: [options.task ?? makeTask()], selectedTaskName: 'A', phraseUid: 'u1', reverseMode: options.reverse ?? false, revision: 4, commandGeneration: 2});
  const runtime = {run: jest.fn(async (_name: string, execute: (context: any) => unknown) => execute({commandId: 8, generation: 9, command: _name}))} as any;
  const manager = {
    advanceCursor: jest.fn(async (input: any, _context: any) => {
      const current = state.getTaskSnapshot()!;
      const cursor = input.direction === 'reverse' ? 'indr' : 'indf';
      const task = {...current.taskList[0], selectedTopics: [...current.taskList[0].selectedTopics], itemUids: [...current.taskList[0].itemUids],
        [cursor]: current.taskList[0].itemUids.indexOf(input.phraseUid)};
      const snapshot = state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', phraseUid: input.phraseUid,
        revision: current.revision + 1, commandGeneration: 9}, input.navigation);
      return {status: 'committed', value: task, snapshot};
    }),
  } as unknown as TaskManager;
  const controller = new TrainingController(manager, state, runtime);
  return {state, manager, runtime, controller};
}

function makeNextActions(controller: TrainingController) {
  return createTrainerActions({getCurrentQuestion: () => 'q', getTrainingEngineId: () => 'vosk-ru',
    isActive: () => true,
    previousPhrase: isCancelled => runNextPhraseAction(() => controller.previousPhrase(isCancelled)),
    nextPhrase: isCancelled => runNextPhraseAction(() => controller.nextPhrase(isCancelled)),
    repeatQuestion: async () => undefined});
}

describe('TrainingController previousPhrase', () => {
  it('walks back through confirmed phrases in display order and stops at the first', async () => {
    const {state, controller, manager} = setup();
    const voice = new CommandExecutor(makeNextActions(controller));
    const initial = state.getTaskSnapshot()!;
    state.publishTaskSnapshot({...initial, phraseUid: 'u3', taskList: [makeTask(2)]});
    await controller.nextPhrase();
    expect(state.getTaskSnapshot()?.phraseUid).toBe('u2');
    await expect(voice.execute('previous_word')).resolves.toEqual({status: 'success'});
    expect(state.getTaskSnapshot()?.phraseUid).toBe('u3');
    await controller.previousPhrase();
    expect(state.getTaskSnapshot()?.phraseUid).toBe('u1');
    expect(await controller.previousPhrase()).toEqual({status: 'no-previous'});
    expect(manager.advanceCursor).toHaveBeenCalledTimes(3);
  });

  it('resets history on direction change and preserves it on cancellation', async () => {
    const {state, controller} = setup();
    await controller.nextPhrase();
    state.publishTrainingDirection(state.getTaskSnapshot()!.revision, true, 'u2');
    expect(await controller.previousPhrase()).toEqual({status: 'no-previous'});
    await controller.nextPhrase();
    expect(await controller.previousPhrase(() => true)).toEqual({status: 'cancelled'});
    expect(await controller.previousPhrase()).toMatchObject({snapshot: {phraseUid: 'u2', taskList: [{indr: 1}]}});
  });
});

describe('TrainingController nextPhrase', () => {
  it('shows a different phrase on every consecutive voice skip and preserves back navigation', async () => {
    const {state, controller} = setup();
    const voice = new CommandExecutor(makeNextActions(controller));
    for (const uid of ['u2', 'u3', 'u2']) {
      await voice.execute('next_word');
      expect(state.getTaskSnapshot()?.phraseUid).toBe(uid);
    }
    await voice.execute('previous_word');
    expect(state.getTaskSnapshot()?.phraseUid).toBe('u3');
  });

  it('does not publish a false advance when only the current phrase is available', async () => {
    const {controller, manager} = setup({task: makeTask(0, 0, ['u1'])});
    expect(await controller.nextPhrase()).toEqual({status: 'no-eligible'});
    expect(manager.advanceCursor).not.toHaveBeenCalled();
  });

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
    expect(await empty.controller.nextPhrase()).toEqual({status: 'no-eligible'});
    expect(empty.manager.advanceCursor).not.toHaveBeenCalled();
    expect(empty.state.getTaskSnapshot()).toBe(before);
  });

  it('returns no-task when shared task state is not loaded', async () => {
    const state = new AppContextStore();
    const manager = {advanceCursor: jest.fn()} as unknown as TaskManager;
    const controller = new TrainingController(manager, state, {run: async (_name, execute) => execute({} as any)});
    expect(await controller.nextPhrase()).toEqual({status: 'no-task'});
    expect(manager.advanceCursor).not.toHaveBeenCalled();
  });

  it('routes UI and next_word through the same controller operation', async () => {
    const {manager, controller} = setup();
    const transition = jest.spyOn(controller, 'nextPhrase');
    const actions = makeNextActions(controller);
    const voice = new CommandExecutor(actions);
    await actions.nextPhrase();
    expect(manager.advanceCursor).toHaveBeenCalledTimes(1);
    expect(transition).toHaveBeenCalledTimes(1);
    await expect(voice.execute('next_word')).resolves.toEqual({status: 'success'});
    expect(manager.advanceCursor).toHaveBeenCalledTimes(2);
    expect(transition).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent Next requests while one cursor transition is in flight', async () => {
    const {manager, runtime, controller} = setup();
    const advanceCursor = manager.advanceCursor as jest.Mock;
    const normalAdvance = advanceCursor.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    advanceCursor.mockImplementationOnce(async (...args: any[]) => {
      await gate;
      return normalAdvance(...args);
    });

    const actions = makeNextActions(controller);
    const uiNext = actions.nextPhrase();
    const voiceNext = new CommandExecutor(actions).execute('next_word');
    expect(runtime.run).toHaveBeenCalledTimes(1);
    expect(advanceCursor).toHaveBeenCalledTimes(1);
    release();
    await uiNext;
    await expect(voiceNext).resolves.toEqual({status: 'success'});

    await actions.nextPhrase();
    expect(advanceCursor).toHaveBeenCalledTimes(2);
  });

  it('propagates persistence failure through the production Next action into CommandExecutor', async () => {
    const failed = setup();
    const persistenceError = new Error('cursor write failed');
    (failed.manager.advanceCursor as any).mockResolvedValueOnce({status: 'not-committed', reason: persistenceError});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const command = new CommandExecutor(makeNextActions(failed.controller));

    const result = await command.execute('next_word');
    expect(result.status).toBe('failed');
    expect(result).toMatchObject({stage: 'runHandler', error: {message: 'Next phrase persistence failed'}});
    expect((result as any).error.cause).toMatchObject({status: 'not-committed', reason: persistenceError});
    expect(failed.state.getTaskSnapshot()?.phraseUid).toBe('u1');
    expect(warn).toHaveBeenCalledWith('Failed to persist task progress', expect.objectContaining({status: 'not-committed'}));
    warn.mockRestore();
  });

  it('preserves cancelled and unknown outcomes through the production Next action', async () => {
    const cancelled = setup();
    const cancelledCommand = new CommandExecutor(makeNextActions(cancelled.controller));
    await expect(cancelledCommand.execute('next_word', () => true)).resolves.toEqual({status: 'cancelled'});
    expect(cancelled.manager.advanceCursor).not.toHaveBeenCalled();

    const unknown = setup();
    (unknown.manager.advanceCursor as any).mockResolvedValueOnce({status: 'unknown', error: new Error('commit response lost')});
    const unknownCommand = new CommandExecutor(makeNextActions(unknown.controller));
    const result = await unknownCommand.execute('next_word');
    expect(result.status).toBe('failed');
    expect((result as any).error).toMatchObject({requiresReconciliation: true, message: 'Cursor persistence outcome is unknown'});
    expect(unknown.state.getTaskSnapshot()?.phraseUid).toBe('u1');
  });

  it('keeps a confirmed UID detectable as missing from the loaded phrase rows', async () => {
    const {state, controller} = setup();
    const result = await controller.nextPhrase();
    expect(result.status).toBe('advanced');
    const snapshot = state.getTaskSnapshot()!;
    const selected = snapshot.taskList.find(task => task.name === snapshot.selectedTaskName)!;
    expect(snapshot.phraseUid).toBe('u2');
    const loadedItems = [{uid: 'u1'}, {uid: 'u3'}];
    expect(loadedItems.findIndex(item => item.uid === snapshot.phraseUid)).toBe(-1);
  });
});

describe('TrainingController phrase selection', () => {
  it('resolves the directional cursor without modifying or reordering its snapshot', () => {
    const forward = makeTask(2, 0, ['u1', 'u2', 'u3']);
    const state = new AppContextStore();
    const snapshot = state.publishTaskSnapshot({taskList: [forward], selectedTaskName: 'A', phraseUid: 'old', revision: 12, commandGeneration: 7});
    const beforeUids = [...snapshot.taskList[0].itemUids];
    expect(resolvePhraseSelection(snapshot, 'forward')).toEqual({status: 'selected', taskName: 'A', direction: 'forward', phraseUid: 'u3'});
    expect(resolvePhraseSelection(snapshot, 'reverse')).toEqual({status: 'selected', taskName: 'A', direction: 'reverse', phraseUid: 'u1'});
    expect(snapshot.taskList[0].itemUids).toEqual(beforeUids);
    expect(snapshot.phraseUid).toBe('old');
  });

  it('resolves a supplied Apply candidate with the current direction', () => {
    const state = stateFor(makeTask(1, 2, ['u1', 'u2', 'u3']));
    const manager = {advanceCursor: jest.fn()} as unknown as TaskManager;
    const forward = new TrainingController(manager, state, {run: async (_name, execute) => execute({} as any)});
    const reverse = new TrainingController(manager, state, {run: async (_name, execute) => execute({} as any)});
    const candidate = state.getTaskSnapshot()!;
    expect(forward.resolvePhraseSelectionForCurrentDirection(candidate)).toMatchObject({direction: 'forward', phraseUid: 'u2'});
    const reverseCandidate = state.publishTaskSnapshot({...candidate,
      taskList: candidate.taskList.map(task => ({...task, selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids]})),
      reverseMode: true});
    expect(reverse.resolvePhraseSelectionForCurrentDirection(reverseCandidate)).toMatchObject({direction: 'reverse', phraseUid: 'u3'});
  });

  it('distinguishes empty, absent task and invalid cursors', () => {
    const base = stateFor(makeTask(0, 0, []));
    expect(resolvePhraseSelection(base.getTaskSnapshot(), 'forward')).toMatchObject({status: 'empty', phraseUid: null});
    expect(resolvePhraseSelection(null, 'forward')).toEqual({status: 'no-task', direction: 'forward', phraseUid: null});
    expect(resolvePhraseSelection(stateFor(makeTask(-1)).getTaskSnapshot(), 'forward')).toMatchObject({status: 'invalid-cursor'});
    expect(resolvePhraseSelection(stateFor(makeTask(1.5)).getTaskSnapshot(), 'forward')).toMatchObject({status: 'invalid-cursor'});
    expect(resolvePhraseSelection(stateFor(makeTask(3)).getTaskSnapshot(), 'forward')).toMatchObject({status: 'invalid-cursor'});
    const noSelectedTask = new AppContextStore();
    noSelectedTask.publishTaskSnapshot({taskList: [makeTask()], selectedTaskName: 'missing', revision: 1, commandGeneration: 1});
    expect(resolvePhraseSelection(noSelectedTask.getTaskSnapshot(), 'forward')).toMatchObject({status: 'no-task'});
  });

  it('publishes only a changed phrase UID with stable task revision and command generation', async () => {
    const {state, controller, manager} = setup();
    const seen: Array<{revision: number; generation: number; uid: string | null}> = [];
    state.subscribeTask(snapshot => seen.push({revision: snapshot.revision, generation: snapshot.commandGeneration, uid: snapshot.phraseUid}));
    expect(await controller.selectCurrentPhrase()).toMatchObject({status: 'selected', phraseUid: 'u1'});
    expect(seen).toEqual([]);
    state.publishTaskSnapshot({taskList: [makeTask(2, 0)], selectedTaskName: 'A', phraseUid: 'u1', revision: 4, commandGeneration: 2});
    seen.length = 0;
    expect(await controller.selectCurrentPhrase()).toMatchObject({status: 'selected', phraseUid: 'u3'});
    expect(seen).toEqual([{revision: 4, generation: 2, uid: 'u3'}]);
    expect(manager.advanceCursor).not.toHaveBeenCalled();
  });

  it('publishes null for an empty task and returns a conflict if its revision changes before publication', async () => {
    const empty = setup({task: makeTask(0, 0, [])});
    empty.state.publishTaskSnapshot({taskList: [makeTask(0, 0, [])], selectedTaskName: 'A', phraseUid: 'stale', revision: 4, commandGeneration: 2});
    expect(await empty.controller.selectCurrentPhrase()).toMatchObject({status: 'empty', phraseUid: null});
    expect(empty.state.getTaskSnapshot()).toMatchObject({phraseUid: null, revision: 4, commandGeneration: 2});

    const state = new AppContextStore();
    state.publishTaskSnapshot({taskList: [makeTask()], selectedTaskName: 'A', phraseUid: 'u1', revision: 4, commandGeneration: 2});
    const getSnapshot = state.getTaskSnapshot.bind(state);
    let conflictOnRead = true;
    jest.spyOn(state, 'getTaskSnapshot').mockImplementation(() => {
      const current = getSnapshot();
      if (conflictOnRead) {
        conflictOnRead = false;
        state.publishTaskSnapshot({taskList: [makeTask(1)], selectedTaskName: 'A', phraseUid: 'u2', revision: 5, commandGeneration: 3});
      }
      return current;
    });
    const manager = {advanceCursor: jest.fn()} as unknown as TaskManager;
    const controller = new TrainingController(manager, state, {run: async (_name, execute) => execute({} as any)});
    expect(await controller.selectCurrentPhrase()).toEqual({status: 'conflict', direction: 'forward', phraseUid: null});
    expect(state.getTaskSnapshot()).toMatchObject({revision: 5, commandGeneration: 3, phraseUid: 'u2'});
    expect(manager.advanceCursor).not.toHaveBeenCalled();
  });

  it('recovers a revision conflict from the newly published snapshot without retrying recursively', async () => {
    const state = new AppContextStore();
    state.publishTaskSnapshot({taskList: [makeTask(0, 1)], selectedTaskName: 'A', phraseUid: 'u1', revision: 4, commandGeneration: 2});
    let changeRevision = true;
    let conflictArmed = false;
    let retry: Promise<unknown> | undefined;
    const manager = {advanceCursor: jest.fn()} as unknown as TaskManager;
    const getSnapshot = state.getTaskSnapshot.bind(state);
    jest.spyOn(state, 'getTaskSnapshot').mockImplementation(() => {
      const current = getSnapshot();
      if (changeRevision && conflictArmed) {
        changeRevision = false;
        state.publishTaskSnapshot({taskList: [makeTask(1, 1)], selectedTaskName: 'A', phraseUid: null, revision: 5, commandGeneration: 3});
      }
      return current;
    });
    const controller = new TrainingController(manager, state, {run: async (_name, execute) => execute({} as any)});
    const unsubscribe = subscribeToTrainerTaskRevisionChanges(state, () => {
      retry = controller.selectCurrentPhrase();
    });
    conflictArmed = true;

    expect(await controller.selectCurrentPhrase()).toMatchObject({status: 'conflict'});
    expect(await retry).toMatchObject({status: 'selected', phraseUid: 'u2'});
    expect(state.getTaskSnapshot()).toMatchObject({revision: 5, phraseUid: 'u2'});
    expect(manager.advanceCursor).not.toHaveBeenCalled();
    unsubscribe();
  });
});

function stateFor(task: ReturnType<typeof makeTask>) {
  const state = new AppContextStore();
  state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', phraseUid: 'u1', revision: 4, commandGeneration: 2});
  return state;
}
