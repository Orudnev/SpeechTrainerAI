import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
import {expect, it, jest} from '@jest/globals';
import {
  AppContextStore,
  SharedTaskSnapshot,
} from '../src/application/AppContext';
import {ApplyTaskUseCase} from '../src/application/ApplyTaskUseCase';
import {MatchedOperationUseCase} from '../src/application/MatchedOperationUseCase';
import {
  PersistenceAttemptOutcome,
  PersistenceCoordinator,
} from '../src/application/PersistenceCoordinator';
import {SetTrainingDirectionUseCase} from '../src/application/SetTrainingDirectionUseCase';
import {TaskManager} from '../src/application/TaskManager';
import {TaskSnapshotRepository} from '../src/application/TaskSnapshotRepository';
import type {TaskTrainingPersistencePayload} from '../src/application/TaskTrainingPersistencePayload';
import {TrainingController} from '../src/application/TrainingController';
import {
  applyAppSettingsPayload,
  enterTaskTrainingFatalState,
  getTaskTrainingFatalState,
  getTaskTrainingReconciliationDiagnostics,
  loadAppSettingsFromDb,
  runTaskTrainingCommand,
  saveAppSettingsToDb,
  setAppSettingValue,
} from '../src/db/settings';

const task = {
  name: 'A',
  selectedTopics: ['topic'],
  plannedDayItemCount: 3,

  itemUids: ['a', 'b'],
  indf: 1,
  indr: 1,
};
const projection = {
  ...task,
  taskName: task.name,
  phraseSchedulingRevision: 1, baseRevision: 1,
  reverseMode: false,
};

function settingsOf(payload: TaskTrainingPersistencePayload) {
  if (payload.kind === 'phrase-difficulty-update') throw new Error('Expected task settings');
  return payload.settings;
}

function setup(
  write: (
    payload: TaskTrainingPersistencePayload,
  ) => Promise<PersistenceAttemptOutcome>,
) {
  const app = new AppContextStore();
  app.publishTaskSnapshot({
    phraseScheduling:schedulingSnapshot([{uid:'a',topic:'topic',dfcltF:2},{uid:'b',topic:'topic'}]),
    taskList: [task],
    selectedTaskName: task.name,
    phraseUid: 'b',
    revision: 1,
    commandGeneration: 0,
  });
  const persistence =
    new PersistenceCoordinator<TaskTrainingPersistencePayload>({
      write,
      onFatal: enterTaskTrainingFatalState,
    });
  const repository = new TaskSnapshotRepository(persistence);
  const manager = new TaskManager(app, repository);
  const runtime = {run: runTaskTrainingCommand};
  const training = new TrainingController(manager, app, runtime);
  const direction = new SetTrainingDirectionUseCase(
    app,
    runtime,
    repository.enqueueAndMirror.bind(repository),
  );
  const after = jest.fn<() => void>();
  const apply = new ApplyTaskUseCase(manager, app, training, undefined, after);
  const observed: SharedTaskSnapshot[] = [];
  app.subscribeTask(snapshot => observed.push(snapshot));
  const atAdmission: SharedTaskSnapshot[] = [];
  const admit = persistence.enqueue.bind(persistence);
  const enqueue = jest
    .spyOn(persistence, 'enqueue')
    .mockImplementation(payload => {
      atAdmission.push(app.getTaskSnapshot()!);
      return admit(payload);
    });
  return {
    app,
    manager,
    training,
    direction,
    apply,
    after,
    observed,
    enqueue,
    atAdmission,
  };
}

it('publishes all six transitions before admission and releases FIFO while the first write is pending', async () => {
  let commit!: () => void;
  const pending = new Promise<void>(resolve => {
    commit = resolve;
  });
  const writes: TaskTrainingPersistencePayload[] = [];
  const state = setup(async payload => {
    writes.push(payload);
    await pending;
    return {status: 'committed'};
  });
  const {manager, training, direction, apply, observed, enqueue, atAdmission} =
    state;

  expect((await apply.execute(projection)).status).toBe('applied');
  await runTaskTrainingCommand('save-as', context =>
    manager.saveAs(
      {
        name: 'B',
        projection: {...projection, baseRevision: 2},
        selection: 'preserve-current',
      },
      context,
    ),
  );
  await runTaskTrainingCommand('delete', context =>
    manager.deleteTask('B', {replacementSelectedTaskName: 'A'}, context),
  );
  expect((await training.nextPhrase()).status).toBe('advanced');
  expect((await direction.execute(true)).status).toBe('changed');
  const matched = new MatchedOperationUseCase(manager, training);
  await expect(
    matched.execute({
      phraseUid: 'a',
      direction: 'reverse',

      hints: {hintedWordCount: 0, totalWordCount: 1, fullPhraseHint: false},

      asrIdentity: null,
    }),
  ).resolves.toMatchObject({status: 'committed'});

  expect(
    observed.map(s => [s.taskList.length, s.phraseUid, s.reverseMode]),
  ).toEqual([
    [1, 'a', false],
    [2, 'a', false],
    [1, 'a', false],
    [1, 'b', false],
    [1, 'a', true],
    [1, 'b', true],
  ]);
  expect(enqueue).toHaveBeenCalledTimes(6);
  observed.forEach((snapshot, index) => {
    expect(atAdmission[index]).toBe(snapshot);
    expect(settingsOf(enqueue.mock.calls[index][0])).toMatchObject({
      taskList: snapshot.taskList,
      selectedTaskName: snapshot.selectedTaskName,
      reverseMode: snapshot.reverseMode,
    });
  });
  await loadAppSettingsFromDb();
  expect(
    await runTaskTrainingCommand('reload', context => manager.load(context)),
  ).toBe(observed[5]);
  expect(observed).toHaveLength(6);
  await setAppSettingValue('groupingScope', 'Current Topic');
  const saved = saveAppSettingsToDb();
  await runTaskTrainingCommand('after-settings', () => undefined);
  expect(writes).toHaveLength(1);
  expect(Object.isFrozen(settingsOf(writes[0]).taskList)).toBe(true);
  commit();
  await saved;
  expect(writes).toHaveLength(7);
  expect(settingsOf(writes[0])).toMatchObject({
    reverseMode: false,
    taskList: [{indf: 0, indr: 0}],
  });
  expect(writes[5]).toMatchObject({
    kind: 'matched-operation',
    phraseUid: 'a',
    scheduling: {tsr: expect.any(Number)},
  });
  expect(settingsOf(writes[6])).toMatchObject({
    reverseMode: true,
    taskList: [{indf: 1, indr: 1}],
    groupingScope: 'Current Topic',
  });
  expect(writes.map(p => settingsOf(p))).toEqual(
    enqueue.mock.calls.map(([p]) => settingsOf(p)),
  );
});

it('deletes the active task with the explicitly chosen replacement and its cursor phrase', async () => {
  const {app, manager, atAdmission} = setup(async () => ({
    status: 'committed',
  }));
  await runTaskTrainingCommand('save-as', context =>
    manager.saveAs(
      {
        name: 'B',
        projection: {...projection, itemUids: ['replacement']},
        selection: 'preserve-current',
      },
      context,
    ),
  );
  await runTaskTrainingCommand('delete', context =>
    manager.deleteTask('A', {replacementSelectedTaskName: 'B'}, context),
  );
  expect(atAdmission[1]).toBe(app.getTaskSnapshot());
  expect(atAdmission[1]).toMatchObject({
    selectedTaskName: 'B',
    phraseUid: 'replacement',
  });
});

it('publishes imported legacy tasks before enqueue and preserves missing fields in JSON', async () => {
  const write = jest.fn(async (_payload: TaskTrainingPersistencePayload) => ({
    status: 'committed' as const,
  }));
  const {app, atAdmission} = setup(write);
  await applyAppSettingsPayload({
    taskList: [{name: 'Legacy', itemUids: ['old']}],
    selectedTaskName: 'Legacy',
    reverseMode: true,
  });
  expect(atAdmission[0]).toBe(app.getTaskSnapshot());
  expect(app.getTaskSnapshot()).toMatchObject({
    phraseUid: 'old',
    reverseMode: true,
  });
  expect(settingsOf(write.mock.calls[0][0]).taskList).toEqual([
    {name: 'Legacy', itemUids: ['old'], selectedTopics: [], indf: 0, indr: 0},
  ]);
});

it('fails immediately without replaying Apply, rolling back, or starting reconciliation', async () => {
  const attempts: TaskTrainingPersistencePayload[] = [];
  const state = setup(async payload => {
    attempts.push(payload);
    return {status: 'not-committed', reason: 'rollback'};
  });
  // The failure reaches the runtime before the active command releases its slot.
  await expect(state.apply.execute(projection)).resolves.toMatchObject({
    status: 'failed', error: {kind: 'not-committed', attempts: 1},
  });
  const receipt = state.enqueue.mock.results[0];
  if (receipt.type !== 'return') {
    throw new Error('Expected a receipt');
  }
  await expect(receipt.value.completion).rejects.toMatchObject({
    state: {kind: 'not-committed'},
  });
  expect(attempts).toHaveLength(1);
  expect(state.after).not.toHaveBeenCalled();
  expect(state.observed).toHaveLength(1);
  expect(state.app.getTaskSnapshot()).toBe(state.observed[0]);
  expect(getTaskTrainingFatalState()?.reason).toMatchObject({
    kind: 'not-committed',
    attempts: 1,
  });
  expect(getTaskTrainingReconciliationDiagnostics()).toEqual([]);
  await expect(state.direction.execute(true)).rejects.toMatchObject({
    kind: 'not-committed',
  });
});
