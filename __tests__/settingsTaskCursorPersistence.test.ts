jest.mock('../src/db/speechDb', () => {
  const mockDb = {executeSql: jest.fn(), transaction: jest.fn()};
  return {
    initSpeechDb: jest.fn(async () => undefined),
    openSpeechDb: jest.fn(async () => mockDb),
    __mockDb: mockDb,
  };
});

import {
  applyAppSettingsPayload,
  commitTaskSettingsProjection,
  clearPendingTrainingCommands,
  getConfirmedTaskSettingsSnapshot,
  getAppSettingValue,
  publishTaskSettings,
  runTaskTrainingCommand,
  saveAppSettingsToDb,
  setAppSettingValue,
  persistTrainingReverseMode,
} from '../src/db/settings';
import {
  saveTaskCursorProjectionToDb,
  saveTaskSettingsProjectionToDb,
  TaskCursorPersistenceOutcomeUnknownError,
} from '../src/db/settings';
import {advanceTaskCursorIfActive, LearnTask} from '../src/helpers/getNextItemUid';
import {AppContextStore} from '../src/application/AppContext';
import {ApplyTaskUseCase} from '../src/application/ApplyTaskUseCase';
import {TaskManager} from '../src/application/TaskManager';
import {TrainingController} from '../src/application/TrainingController';

type Query = {
  sql: string;
  params: unknown[];
  success?: (transaction: any, result: unknown) => void;
};
type TransactionControl = {resolve: () => void; reject: (error: unknown) => void};
const db = (require('../src/db/speechDb') as any).__mockDb;

async function flushAsyncQueueMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

const task: LearnTask = {
  name: 'Cursor task', selectedTopics: [], plannedDayItemCount: 2, maxFreshItemCount: 2,
  itemUids: ['first', 'second'], indf: 0, indr: 0,
};

function confirmedTaskState(taskList: readonly LearnTask[] = [task], selectedTaskName = task.name, reverseMode = false) {
  return {taskList, selectedTaskName, reverseMode};
}

function mockPersistedSettingsSnapshot(snapshot: Record<string, unknown>): void {
  db.executeSql.mockResolvedValueOnce([{
    rows: {length: 1, item: () => ({settings: JSON.stringify(snapshot)})},
  }]);
}

function persistReverseModeForTest(value: boolean): Promise<void> {
  return runTaskTrainingCommand('test-set-training-reverse-mode', context =>
    persistTrainingReverseMode(value, context), undefined, 'training');
}

describe('task cursor settings persistence', () => {
  let queries: Query[];
  let tx: any;
  let control: TransactionControl;

  beforeEach(async () => {
    jest.clearAllMocks();
    queries = [];
    tx = {
      executeSql: jest.fn((sql: string, params: unknown[] = [], success?: Query['success']) => {
        queries.push({sql, params, success});
      }),
    };
    db.transaction.mockImplementation((callback: (transaction: any) => void, onError: (error: unknown) => void, onSuccess: () => void) => {
      let resolvePromise!: () => void;
      let rejectPromise!: (error: unknown) => void;
      const promise = new Promise<void>((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
      });
      callback(tx);
      control = {
        resolve: () => { onSuccess?.(); resolvePromise(); },
        reject: error => { onError?.(error); rejectPromise(error); },
      };
      return promise;
    });
    db.executeSql.mockResolvedValue([{
      rows: {length: 1, item: () => ({settings: JSON.stringify({taskList: [{...task}], selectedTaskName: task.name, reverseMode: false})})},
    }]);
    await setAppSettingValue('fullAccess', false);
    await setAppSettingValue('groupingPeriod', '1 minute');
    await setAppSettingValue('groupingScope', 'Phrase');
    await setAppSettingValue('asrModelType', 'vosk');
    await runTaskTrainingCommand('test-seed-task-settings', context => {
      publishTaskSettings([{...task}], task.name, context);
    });
  });

  test('aborts the transaction before inserting a projected cursor when cancelled during DELETE', async () => {
    let cancelled = false;
    const projected = [{...task, indf: 1}];
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb(projected, confirmedTaskState(), () => cancelled, context));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(queries[0].sql).toBe('DELETE FROM appSettings;');
    cancelled = true;
    queries[0].success?.(tx, {});
    expect(queries[1].sql).toContain('__cancelled_task_cursor_write__');
    expect(queries.some(query => query.sql.startsWith('INSERT INTO appSettings'))).toBe(false);
    control.reject(new Error('transaction rolled back'));

    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  test('integrated cancellation during save leaves both live and persisted cursor at the old position', async () => {
    let cancelled = false;
    const liveTask = getAppSettingValue<LearnTask[]>('taskList')[0];
    const advancing = advanceTaskCursorIfActive(
      liveTask,
      false,
      () => cancelled,
      (projected, isCancelled, context) => saveTaskCursorProjectionToDb(
        projected, confirmedTaskState([liveTask]), isCancelled, context,
      ),
      error => { throw error; },
    );
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(queries[0].sql).toBe('DELETE FROM appSettings;');
    expect(liveTask.indf).toBe(0);
    cancelled = true;
    queries[0].success?.(tx, {});
    expect(queries.some(query => query.sql.startsWith('INSERT INTO appSettings'))).toBe(false);
    control.reject(new Error('transaction rolled back'));

    await expect(advancing).resolves.toBeNull();
    expect(liveTask.indf).toBe(0);
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(0);
  });

  test('aborts if cancellation arrives while the projected INSERT is pending', async () => {
    let cancelled = false;
    const projected = [{...task, indf: 1}];
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb(projected, confirmedTaskState(), () => cancelled, context));
    await new Promise<void>(resolve => setImmediate(resolve));

    queries[0].success?.(tx, {});
    expect(queries[1].sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    cancelled = true;
    queries[1].success?.(tx, {});
    expect(queries[2].sql).toContain('__cancelled_task_cursor_write__');
    control.reject(new Error('transaction rolled back'));

    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  test('commits the projected settings snapshot when the transition remains active', async () => {
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => false, context));
    await new Promise<void>(resolve => setImmediate(resolve));
    queries[0].success?.(tx, {});
    const insert = queries[1];
    expect(insert.sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    const payload = JSON.parse(String(insert.params[0]));
    expect(payload.taskList[0].indf).toBe(1);
    insert.success?.(tx, {});
    control.resolve();

    await expect(saving).resolves.toEqual({status: 'committed'});
  });

  test('Apply publishes the committed projection then mirrors it, and a later full save preserves it', async () => {
    const taskA: LearnTask = {...task, name: 'Task A', itemUids: ['a-old']};
    const taskB: LearnTask = {...task, name: 'Task B', itemUids: ['b-old']};
    await runTaskTrainingCommand('seed-apply-task-state', context => {
      publishTaskSettings([taskA, taskB], taskA.name, context);
    });
    const appContext = new AppContextStore();
    appContext.publishTaskSnapshot({taskList: [taskA, taskB], selectedTaskName: taskA.name,
      revision: 1, commandGeneration: 1, reverseMode: false, phraseUid: 'a-old'});
    const taskManager = new TaskManager(appContext);
    const trainingController = new TrainingController(taskManager, appContext);
    const apply = new ApplyTaskUseCase(taskManager, appContext, trainingController);
    let mirrorAtAppContextPublication: LearnTask[] | undefined;
    appContext.subscribeTask(() => {
      mirrorAtAppContextPublication = getAppSettingValue<LearnTask[]>('taskList');
    });
    const projection = {
      baseRevision: 1,
      reverseMode: false,
      taskName: taskB.name,
      selectedTopics: ['new-topic'],
      plannedDayItemCount: 4,
      maxFreshItemCount: 2,
      itemUids: ['b-new'],
    };

    const applying = apply.execute(projection);
    await new Promise<void>(resolve => setImmediate(resolve));
    queries[0].success?.(tx, {});
    const applyInsert = queries[1];
    const applyPayload = JSON.parse(String(applyInsert.params[0]));
    expect(applyPayload).toMatchObject({selectedTaskName: taskB.name, taskList: [taskA, {
      ...taskB, selectedTopics: ['new-topic'], plannedDayItemCount: 4, itemUids: ['b-new'], indf: 0, indr: 0,
    }]});
    applyInsert.success?.(tx, {});
    control.resolve();
    await expect(applying).resolves.toMatchObject({status: 'applied'});

    expect(mirrorAtAppContextPublication?.find(value => value.name === taskB.name)?.itemUids).toEqual(['b-old']);
    expect(appContext.getTaskSnapshot()).toMatchObject({selectedTaskName: taskB.name});
    expect(appContext.getTaskSnapshot()?.taskList.find(value => value.name === taskB.name)?.itemUids).toEqual(['b-new']);
    expect(getAppSettingValue<string>('selectedTaskName')).toBe(taskB.name);
    expect(getAppSettingValue<LearnTask[]>('taskList').find(value => value.name === taskB.name)?.itemUids).toEqual(['b-new']);

    mockPersistedSettingsSnapshot({...applyPayload, fullAccess: false});
    const saveStart = queries.length;
    const saving = saveAppSettingsToDb();
    await new Promise<void>(resolve => setImmediate(resolve));
    queries[saveStart].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    const savedPayload = JSON.parse(String(queries[saveStart + 1].params[0]));
    expect(savedPayload.selectedTaskName).toBe(taskB.name);
    expect(savedPayload.taskList.find((value: LearnTask) => value.name === taskB.name)?.itemUids).toEqual(['b-new']);
    queries[saveStart + 1].success?.(tx, {});
    control.resolve();
    await saving;
  });

  test.each([
    ['groupingPeriod', '5 minutes'],
    ['groupingScope', 'Current topic'],
  ] as const)('ordinary %s save preserves the persisted task projection when the legacy mirror is stale', async (setting, value) => {
    const confirmedTask: LearnTask = {...task, name: 'Confirmed task', indf: 1, indr: 1};
    const staleTask: LearnTask = {...task, name: 'Legacy stale task', indf: 0, indr: 0};
    const appContext = new AppContextStore();
    const confirmedSnapshot = appContext.publishTaskSnapshot({taskList: [confirmedTask],
      selectedTaskName: confirmedTask.name, revision: 8, commandGeneration: 8, reverseMode: true, phraseUid: 'second'});
    await runTaskTrainingCommand('seed-stale-compatibility-mirror', context => {
      publishTaskSettings([staleTask], staleTask.name, context);
    });
    const notifications: number[] = [];
    appContext.subscribeTask(snapshot => notifications.push(snapshot.revision));
    await setAppSettingValue(setting, value);
    mockPersistedSettingsSnapshot({
      taskList: [confirmedTask], selectedTaskName: confirmedTask.name, reverseMode: true,
      groupingPeriod: '1 minute', groupingScope: 'Phrase',
    });

    const saving = saveAppSettingsToDb();
    await new Promise<void>(resolve => setImmediate(resolve));
    await flushAsyncQueueMicrotasks();
    queries[0].success?.(tx, {});
    const payload = JSON.parse(String(queries[1].params[0]));
    expect(payload).toMatchObject({
      taskList: [confirmedTask], selectedTaskName: confirmedTask.name, reverseMode: true, [setting]: value,
    });
    expect(getAppSettingValue<LearnTask[]>('taskList')).toEqual([staleTask]);
    expect(appContext.getTaskSnapshot()).toBe(confirmedSnapshot);
    expect(notifications).toEqual([]);

    queries[1].success?.(tx, {});
    control.resolve();
    await saving;
  });

  test('ordinary settings persistence failure leaves the confirmed task snapshot and revision unchanged', async () => {
    const appContext = new AppContextStore();
    const confirmedSnapshot = appContext.publishTaskSnapshot({taskList: [{...task, indf: 1}],
      selectedTaskName: task.name, revision: 12, commandGeneration: 12, reverseMode: false, phraseUid: 'second'});
    const notifications: number[] = [];
    appContext.subscribeTask(snapshot => notifications.push(snapshot.revision));
    await setAppSettingValue('groupingPeriod', '5 minutes');
    mockPersistedSettingsSnapshot({taskList: [{...task, indf: 1}], selectedTaskName: task.name, reverseMode: false});

    const saving = saveAppSettingsToDb();
    await new Promise<void>(resolve => setImmediate(resolve));
    await flushAsyncQueueMicrotasks();
    control.reject(new Error('ordinary settings write failed'));

    await expect(saving).rejects.toMatchObject({name: 'SettingsSnapshotOutcomeUnknownError'});
    expect(appContext.getTaskSnapshot()).toBe(confirmedSnapshot);
    expect(appContext.getTaskSnapshot()?.revision).toBe(12);
    expect(notifications).toEqual([]);
  });

  test('persists TaskEditor cursor projection without changing in-memory settings first', async () => {
    const saving = runTaskTrainingCommand('test-settings-write', context => saveTaskSettingsProjectionToDb([{...task, indf: 1}], 'Cursor task', context));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(0);
    queries[0].success?.(tx, {});
    const insert = queries[1];
    const payload = JSON.parse(String(insert.params[0]));
    expect(payload.taskList[0].indf).toBe(1);
    expect(payload.selectedTaskName).toBe('Cursor task');
    insert.success?.(tx, {});
    control.resolve();

    await expect(saving).resolves.toEqual({status: 'committed'});
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(0);
  });

  test('task snapshot persistence and publication reject callers outside the shared queue', async () => {
    await expect(saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => false, undefined as never))
      .rejects.toThrow('active TrainingCommandQueue context');
    expect(() => setAppSettingValue('taskList', [{...task, indf: 1}]))
      .toThrow('queue-owned state API');
    expect(queries).toHaveLength(0);
  });

  test('public settings getter returns isolated task and nested-array snapshots', () => {
    const first = getAppSettingValue<LearnTask[]>('taskList');
    first.push({...task, name: 'injected'});
    first[0].itemUids.push('injected');
    first[0].selectedTopics.push('injected');
    first[0].indf = 99;
    first[0].indr = 99;

    const second = getAppSettingValue<LearnTask[]>('taskList');
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({indf: 0, indr: 0, itemUids: ['first', 'second'], selectedTopics: []});
    const snapshot = getConfirmedTaskSettingsSnapshot();
    snapshot.taskList[0].itemUids.pop();
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].itemUids).toEqual(['first', 'second']);
    expect(getAppSettingValue<string[][]>('synonyms')[0]).toEqual(["he's", 'he is']);
  });

  test('external callers cannot mutate or persist task state while an owned command is suspended', async () => {
    let release!: () => void;
    const command = runTaskTrainingCommand('suspended-owner', async context => {
      await new Promise<void>(resolve => { release = resolve; });
      publishTaskSettings([{...task, indf: 1}], task.name, context);
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(() => setAppSettingValue('taskList', [{...task, indf: 99}])).toThrow();
    await expect(saveTaskCursorProjectionToDb([{...task, indf: 99}], confirmedTaskState(), () => false, undefined as never)).rejects.toThrow();
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(0);
    release();
    await command;
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(1);
  });

  test('direct reverseMode mutation is rejected and a queued write persists before publication', async () => {
    const previous = getAppSettingValue<boolean>('reverseMode');
    expect(() => setAppSettingValue('reverseMode', !previous)).toThrow('queue-owned state API');
    const update = persistReverseModeForTest(!previous);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(getAppSettingValue<boolean>('reverseMode')).toBe(previous);
    queries[0].success?.(tx, {});
    const payload = JSON.parse(String(queries[1].params[0]));
    expect(payload.reverseMode).toBe(!previous);
    queries[1].success?.(tx, {});
    control.resolve();
    await update;
    expect(getAppSettingValue<boolean>('reverseMode')).toBe(!previous);
  });

  test('failed reverseMode persistence restores the actual previous persisted setting', async () => {
    const previous = getAppSettingValue<boolean>('reverseMode');
    db.executeSql.mockResolvedValueOnce([{
      rows: {length: 1, item: () => ({settings: JSON.stringify({taskList: [{...task}], selectedTaskName: task.name, reverseMode: previous})})},
    }]);
    const update = persistReverseModeForTest(!previous);
    await new Promise<void>(resolve => setImmediate(resolve));
    control.reject(new Error('native transaction outcome uncertain'));
    await expect(update).rejects.toMatchObject({name: 'SettingsSnapshotOutcomeUnknownError'});
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(getAppSettingValue<boolean>('reverseMode')).toBe(previous);
  });

  test('recovery reads the latest persisted independent setting after an unknown write', async () => {
    await setAppSettingValue('fullAccess', true);
    const confirmedSave = saveAppSettingsToDb();
    await new Promise<void>(resolve => setImmediate(resolve));
    queries[0].success?.(tx, {});
    queries[1].success?.(tx, {});
    control.resolve();
    await confirmedSave;

    db.executeSql.mockResolvedValueOnce([{
      rows: {length: 1, item: () => ({settings: JSON.stringify({
        taskList: [{...task}], selectedTaskName: task.name, reverseMode: false, fullAccess: true,
      })})},
    }]);
    const reverseUpdate = persistReverseModeForTest(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    control.reject(new Error('native transaction outcome uncertain'));
    await expect(reverseUpdate).rejects.toMatchObject({name: 'SettingsSnapshotOutcomeUnknownError'});
    await flushAsyncQueueMicrotasks();

    expect(getAppSettingValue<boolean>('fullAccess')).toBe(true);
    expect(getAppSettingValue<boolean>('reverseMode')).toBe(false);
  });

  test('full settings snapshot save is ordered after a pending reverseMode update', async () => {
    const previous = getAppSettingValue<boolean>('reverseMode');
    mockPersistedSettingsSnapshot({taskList: [{...task}], selectedTaskName: task.name, reverseMode: !previous});
    const update = persistReverseModeForTest(!previous);
    const genericSave = saveAppSettingsToDb();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queries).toHaveLength(1);
    queries[0].success?.(tx, {});
    expect(queries).toHaveLength(2);
    queries[1].success?.(tx, {});
    control.resolve();
    await update;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queries).toHaveLength(3);
    queries[2].success?.(tx, {});
    expect(queries).toHaveLength(4);
    const secondSnapshot = JSON.parse(String(queries[3].params[0]));
    expect(secondSnapshot.reverseMode).toBe(!previous);
    queries[2].success?.(tx, {});
    queries[3].success?.(tx, {});
    control.resolve();
    await genericSave;
  });

  test('clears waiting training work inside the settings command before its FIFO slot is released', async () => {
    let releaseBlocker!: () => void;
    const events: string[] = [];
    const blocker = runTaskTrainingCommand('active-application', () => new Promise<void>(resolve => {
      releaseBlocker = resolve;
    }));
    const saving = saveAppSettingsToDb(() => {
      events.push('clear-training');
      expect(clearPendingTrainingCommands()).toBe(1);
    });
    const waitingTraining = runTaskTrainingCommand('waiting-training', () => {
      events.push('training-ran');
    }, undefined, 'training').catch(error => error);

    releaseBlocker();
    await blocker;
    await flushAsyncQueueMicrotasks();
    expect(queries).toHaveLength(1);
    expect(events).toEqual([]);

    queries[0].success?.(tx, {});
    expect(queries).toHaveLength(2);
    queries[1].success?.(tx, {});
    control.resolve();
    await saving;
    await expect(waitingTraining).resolves.toMatchObject({name: 'TrainingCommandClearedError'});
    expect(events).toEqual(['clear-training']);
  });

  test('queues fullAccess changes behind reverseMode persistence and includes them in the next snapshot', async () => {
    const reverseUpdate = persistReverseModeForTest(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queries).toHaveLength(1);

    let independentUpdateFinished = false;
    const independentUpdate = setAppSettingValue('fullAccess', true).then(() => {
      independentUpdateFinished = true;
    });
    expect(independentUpdateFinished).toBe(false);
    expect(getAppSettingValue<boolean>('fullAccess')).toBe(false);

    queries[0].success?.(tx, {});
    queries[1].success?.(tx, {});
    control.resolve();
    await reverseUpdate;
    await independentUpdate;
    expect(getAppSettingValue<boolean>('reverseMode')).toBe(true);
    expect(getAppSettingValue<boolean>('fullAccess')).toBe(true);

    mockPersistedSettingsSnapshot({taskList: [{...task}], selectedTaskName: task.name, reverseMode: true});
    const queryStart = queries.length;
    const nextSave = saveAppSettingsToDb();
    await flushAsyncQueueMicrotasks();
    expect(queries[queryStart].sql).toBe('DELETE FROM appSettings;');
    queries[queryStart].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    const nextSnapshot = JSON.parse(String(queries[queryStart + 1].params[0]));
    expect(nextSnapshot).toMatchObject({reverseMode: true, fullAccess: true});
    queries[queryStart + 1].success?.(tx, {});
    control.resolve();
    await nextSave;
  });

  test('queues a different independent setting behind reverseMode persistence', async () => {
    const reverseUpdate = persistReverseModeForTest(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    const independentUpdate = setAppSettingValue('asrModelType', 'openai');
    expect(getAppSettingValue<string>('asrModelType')).toBe('vosk');

    queries[0].success?.(tx, {});
    queries[1].success?.(tx, {});
    control.resolve();
    await reverseUpdate;
    await independentUpdate;
    expect(getAppSettingValue<string>('asrModelType')).toBe('openai');

    mockPersistedSettingsSnapshot({taskList: [{...task}], selectedTaskName: task.name, reverseMode: true});
    const queryStart = queries.length;
    const nextSave = saveAppSettingsToDb();
    await flushAsyncQueueMicrotasks();
    queries[queryStart].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    expect(JSON.parse(String(queries[queryStart + 1].params[0])).asrModelType).toBe('openai');
    queries[queryStart + 1].success?.(tx, {});
    control.resolve();
    await nextSave;
  });

  test('queues an independent setting change behind a full cursor snapshot', async () => {
    const liveTask = getAppSettingValue<LearnTask[]>('taskList')[0];
    const cursorAdvance = advanceTaskCursorIfActive(
      liveTask,
      false,
      () => false,
      (projected, isCancelled, context) => saveTaskCursorProjectionToDb(
        projected, confirmedTaskState([liveTask]), isCancelled, context,
      ),
      error => { throw error; },
    );
    await new Promise<void>(resolve => setImmediate(resolve));
    const settingUpdate = setAppSettingValue('groupingPeriod', '5 minutes');
    expect(getAppSettingValue<string>('groupingPeriod')).toBe('1 minute');

    queries[0].success?.(tx, {});
    queries[1].success?.(tx, {});
    control.resolve();
    await cursorAdvance;
    await settingUpdate;
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(1);
    expect(getAppSettingValue<string>('groupingPeriod')).toBe('5 minutes');

    mockPersistedSettingsSnapshot({taskList: [{...task, indf: 1}], selectedTaskName: task.name, reverseMode: false});
    const queryStart = queries.length;
    const nextSave = saveAppSettingsToDb();
    await flushAsyncQueueMicrotasks();
    queries[queryStart].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    const nextSnapshot = JSON.parse(String(queries[queryStart + 1].params[0]));
    expect(nextSnapshot.taskList[0].indf).toBe(1);
    expect(nextSnapshot.groupingPeriod).toBe('5 minutes');
    queries[queryStart + 1].success?.(tx, {});
    control.resolve();
    await nextSave;
  });

  test('TaskEditor projection waits behind an active cursor command and publishes after commit', async () => {
    let release!: () => void;
    const blocker = runTaskTrainingCommand('pending-cursor', async () => new Promise<void>(resolve => { release = resolve; }));
    const committing = commitTaskSettingsProjection([{...task, indf: 1}], 'Cursor task');
    await Promise.resolve();
    expect(queries).toHaveLength(0);
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(0);

    release();
    await blocker;
    await new Promise<void>(resolve => setImmediate(resolve));
    queries[0].success?.(tx, {});
    queries[1].success?.(tx, {});
    control.resolve();
    await committing;
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(1);
    expect(getAppSettingValue<string>('selectedTaskName')).toBe('Cursor task');
  });

  test('external settings replacement is queued and published only after its snapshot commits', async () => {
    await setAppSettingValue('groupingPeriod', '5 minutes');
    let release!: () => void;
    const blocker = runTaskTrainingCommand('pending-cursor', async () => new Promise<void>(resolve => { release = resolve; }));
    const replacement = applyAppSettingsPayload({taskList: [{...task, indf: 1}], selectedTaskName: 'Cursor task'});
    await Promise.resolve();
    expect(queries).toHaveLength(0);
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(0);

    release();
    await blocker;
    await new Promise<void>(resolve => setImmediate(resolve));
    queries[0].success?.(tx, {});
    const replacementSnapshot = JSON.parse(String(queries[1].params[0]));
    expect(replacementSnapshot.groupingPeriod).toBe('1 minute');
    queries[1].success?.(tx, {});
    control.resolve();
    await replacement;
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(1);
    expect(getAppSettingValue<string>('selectedTaskName')).toBe('Cursor task');
    expect(getAppSettingValue<string>('groupingPeriod')).toBe('1 minute');
  });

  test('restores the old cursor if cancellation races the native commit callback', async () => {
    let cancelled = false;
    const firstQueries: Query[] = [];
    let firstTransaction: any;
    db.transaction.mockImplementationOnce((callback: (transaction: any) => void) => new Promise<void>((resolve, reject) => {
      const transaction = {
        executeSql: (sql: string, params: unknown[] = [], success?: Query['success']) => {
          firstQueries.push({sql, params, success});
        },
      };
      firstTransaction = transaction;
      callback(transaction);
      control = {resolve, reject};
    })).mockImplementationOnce((callback: (transaction: any) => void) => {
      const rollbackQueries: Query[] = [];
      const transaction = {
        executeSql: (sql: string, params: unknown[] = [], success?: Query['success']) => {
          rollbackQueries.push({sql, params, success});
        },
      };
      callback(transaction);
      rollbackQueries[0].success?.(transaction, {});
      const rollbackInsert = rollbackQueries[1];
      expect(JSON.parse(String(rollbackInsert.params[0])).taskList).toEqual([confirmedTask]);
      expect(JSON.parse(String(rollbackInsert.params[0]))).toMatchObject({selectedTaskName: 'Confirmed task', reverseMode: true});
      rollbackInsert.success?.(transaction, {});
      return Promise.resolve();
    });

    await runTaskTrainingCommand('seed-stale-settings-mirror', context => publishTaskSettings(
      [{...task, name: 'Legacy stale'}], 'Legacy stale', context,
    ));
    const confirmedTask = {...task, name: 'Confirmed task', indf: 0, indr: 1};
    const previous = confirmedTaskState([confirmedTask], confirmedTask.name, true);
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb(
      [{...confirmedTask, indr: 0}], previous, () => cancelled, context,
    ));
    await new Promise<void>(resolve => setImmediate(resolve));
    firstQueries[0].success?.(firstTransaction, {});
    firstQueries[1].success?.(firstTransaction, {});
    cancelled = true;
    control.resolve();

    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  test('rejects when the compensating settings write fails after cancellation races native commit', async () => {
    let cancelled = false;
    const firstQueries: Query[] = [];
    let firstTransaction: any;
    db.transaction.mockImplementationOnce((callback: (transaction: any) => void) => new Promise<void>((resolve, reject) => {
      const transaction = {
        executeSql: (sql: string, params: unknown[] = [], success?: Query['success']) => {
          firstQueries.push({sql, params, success});
        },
      };
      firstTransaction = transaction;
      callback(transaction);
      control = {resolve, reject};
    })).mockImplementationOnce((callback: (transaction: any) => void) => {
      const compensationQueries: Query[] = [];
      const transaction = {
        executeSql: (sql: string, params: unknown[] = [], success?: Query['success']) => {
          compensationQueries.push({sql, params, success});
        },
      };
      callback(transaction);
      expect(compensationQueries[0].sql).toBe('DELETE FROM appSettings;');
      compensationQueries[0].success?.(transaction, {});
      expect(JSON.parse(String(compensationQueries[1].params[0])).taskList[0].indf).toBe(0);
      return Promise.reject(new Error('compensating settings write failed'));
    });

    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => cancelled, context));
    await new Promise<void>(resolve => setImmediate(resolve));
    firstQueries[0].success?.(firstTransaction, {});
    firstQueries[1].success?.(firstTransaction, {});
    cancelled = true;
    control.resolve();

    await expect(saving).rejects.toBeInstanceOf(TaskCursorPersistenceOutcomeUnknownError);
  });
});
