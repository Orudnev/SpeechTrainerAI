import {beforeEach, describe, expect, jest, test} from '@jest/globals';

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
  clearPendingTrainingCommands,
  getAppSettingValue,
  publishTaskSettings,
  readTaskSettingsSnapshot,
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
import {LearnTask} from '../src/helpers/getNextItemUid';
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
    rows: {length: 1, item: () => ({rowid: 1, settings: JSON.stringify(snapshot)})},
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
    let nextRowId = 10;
    db.executeSql.mockImplementation((sql: string, params: unknown[] = []) => {
      if (sql.startsWith('SELECT')) {
        return Promise.resolve([{
          rows: {length: 1, item: () => ({rowid: 1, settings: JSON.stringify({
            taskList: [{...task}], selectedTaskName: task.name, reverseMode: false,
          })})},
        }]);
      }
      let resolvePromise!: (value: any) => void;
      let rejectPromise!: (error: unknown) => void;
      const promise = new Promise<any>((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
      });
      const query: Query = {sql, params, success: () => resolvePromise([{insertId: nextRowId++, rowsAffected: 1}])};
      queries.push(query);
      control = {
        resolve: () => resolvePromise([{insertId: nextRowId++, rowsAffected: 1}]),
        reject: error => rejectPromise(error),
      };
      return promise;
    });
    await setAppSettingValue('fullAccess', false);
    await setAppSettingValue('groupingPeriod', '1 minute');
    await setAppSettingValue('groupingScope', 'Phrase');
    await setAppSettingValue('asrModelType', 'vosk');
    await runTaskTrainingCommand('test-seed-task-settings', context => {
      publishTaskSettings([{...task}], task.name, context);
    });
  });

  test('removes the candidate when cancellation arrives after INSERT', async () => {
    let cancelled = false;
    const projected = [{...task, indf: 1}];
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb(projected, confirmedTaskState(), () => cancelled, context));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(queries[0].sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    cancelled = true;
    queries[0].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    expect(queries[1].sql).toBe('DELETE FROM appSettings WHERE rowid = ?;');
    expect(queries.some(query => query.sql.startsWith('INSERT INTO appSettings'))).toBe(false);
    control.reject(new Error('candidate cleanup failed'));

    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  test('cancels after the candidate INSERT and removes it before returning', async () => {
    let cancelled = false;
    const projected = [{...task, indf: 1}];
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb(projected, confirmedTaskState(), () => cancelled, context));
    await new Promise<void>(resolve => setImmediate(resolve));

    queries[0].success?.(tx, {});

    await flushAsyncQueueMicrotasks();
    expect(queries[1].sql).toBe('DELETE FROM appSettings WHERE rowid <> ?;');
    cancelled = true;
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    expect(queries[2].sql).toBe('DELETE FROM appSettings WHERE rowid = ?;');
    control.reject(new Error('transaction rolled back'));

    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  test('commits the projected settings snapshot when the transition remains active', async () => {
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => false, context));
    await new Promise<void>(resolve => setImmediate(resolve));
    queries[0].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    const insert = queries[0];
    expect(insert.sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    const payload = JSON.parse(String(insert.params[0]));
    expect(payload.taskList[0].indf).toBe(1);
    insert.success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    expect(queries[1].sql).toBe('DELETE FROM appSettings WHERE rowid <> ?;');
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();

    await expect(saving).resolves.toEqual({status: 'committed'});
  });

  test('Apply persists B with its own direction and never rewrites it after a mirror error', async () => {
    const store = new AppContextStore();
    const reverseMode = !getAppSettingValue<boolean>('reverseMode');
    const original = store.publishTaskSnapshot({taskList: [{...task, indf: 1, indr: 1}], selectedTaskName: task.name,
      phraseUid: 'second', revision: 8, commandGeneration: 4, reverseMode});
    const manager = new TaskManager(store);
    const training = new TrainingController(manager, store, {run: runTaskTrainingCommand});
    const apply = new ApplyTaskUseCase(manager, store, training);
    const prepared = jest.spyOn(manager, 'prepareAppliedSnapshot');
    jest.spyOn(manager, 'publishAppliedCompatibilityProjection').mockImplementation(() => {
      throw new Error('mirror unavailable');
    });
    const applying = apply.execute({baseRevision: 8, reverseMode, taskName: task.name, selectedTopics: ['topic'],
      plannedDayItemCount: 3, maxFreshItemCount: 1, itemUids: ['replacement', 'other']});
    await flushAsyncQueueMicrotasks();
    const preparation = prepared.mock.results[0];
    if (preparation.type !== 'return') throw new Error('Expected a prepared snapshot');
    const candidate = preparation.value;
    expect(store.getTaskSnapshot()).toBe(original);
    queries[0].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    const payload = JSON.parse(String(queries[0].params[0]));
    expect(payload.taskList).toEqual(candidate.taskList);
    expect(payload.selectedTaskName).toBe(candidate.selectedTaskName);
    expect(payload.reverseMode).toBe(reverseMode);
    expect(candidate).toMatchObject({revision: 9, reverseMode, phraseUid: 'replacement'});
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await expect(applying).resolves.toMatchObject({status: 'applied-mirror-publication-failed'});
    expect(store.getTaskSnapshot()).toBe(candidate);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(queries.map(query => query.sql)).toEqual([
      'INSERT INTO appSettings(settings) VALUES(?);', 'DELETE FROM appSettings WHERE rowid <> ?;',
    ]);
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
    const trainingController = new TrainingController(taskManager, appContext, {run: runTaskTrainingCommand});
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
    await flushAsyncQueueMicrotasks();
    const applyInsert = queries[0];
    const applyPayload = JSON.parse(String(applyInsert.params[0]));
    expect(applyPayload).toMatchObject({selectedTaskName: taskB.name, taskList: [taskA, {
      ...taskB, selectedTopics: ['new-topic'], plannedDayItemCount: 4, itemUids: ['b-new'], indf: 0, indr: 0,
    }]});
    applyInsert.success?.(tx, {});
    await flushAsyncQueueMicrotasks();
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
    await flushAsyncQueueMicrotasks();
    const savedPayload = JSON.parse(String(queries[saveStart].params[0]));
    expect(savedPayload.selectedTaskName).toBe(taskB.name);
    expect(savedPayload.taskList.find((value: LearnTask) => value.name === taskB.name)?.itemUids).toEqual(['b-new']);
    queries[saveStart + 1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await saving;
  });

  test.each<['groupingPeriod', '5 minutes'] | ['groupingScope', 'Current topic']>([
    ['groupingPeriod', '5 minutes'],
    ['groupingScope', 'Current topic'],
  ])('ordinary %s save preserves the persisted task projection when the legacy mirror is stale', async (setting, value) => {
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
    await flushAsyncQueueMicrotasks();
    const payload = JSON.parse(String(queries[0].params[0]));
    expect(payload).toMatchObject({
      taskList: [confirmedTask], selectedTaskName: confirmedTask.name, reverseMode: true, [setting]: value,
    });
    expect(getAppSettingValue<LearnTask[]>('taskList')).toEqual([staleTask]);
    expect(appContext.getTaskSnapshot()).toBe(confirmedSnapshot);
    expect(notifications).toEqual([]);

    queries[1].success?.(tx, {});

    await flushAsyncQueueMicrotasks();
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
    await flushAsyncQueueMicrotasks();
    const insert = queries[0];
    const payload = JSON.parse(String(insert.params[0]));
    expect(payload.taskList[0].indf).toBe(1);
    expect(payload.selectedTaskName).toBe('Cursor task');
    insert.success?.(tx, {});
    await flushAsyncQueueMicrotasks();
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
    await flushAsyncQueueMicrotasks();
    const payload = JSON.parse(String(queries[0].params[0]));
    expect(payload.reverseMode).toBe(!previous);
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await update;
    expect(getAppSettingValue<boolean>('reverseMode')).toBe(!previous);
  });

  test('failed reverseMode persistence restores the actual previous persisted setting', async () => {
    const previous = getAppSettingValue<boolean>('reverseMode');
    db.executeSql
      .mockRejectedValueOnce(new Error('native INSERT outcome uncertain'))
      .mockResolvedValueOnce([{
        rows: {length: 1, item: () => ({rowid: 1, settings: JSON.stringify({
          taskList: [{...task}], selectedTaskName: task.name, reverseMode: previous,
        })})},
      }]);
    const update = persistReverseModeForTest(!previous);
    await new Promise<void>(resolve => setImmediate(resolve));
    await expect(update).rejects.toMatchObject({name: 'SettingsSnapshotOutcomeUnknownError'});
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(getAppSettingValue<boolean>('reverseMode')).toBe(previous);
  });

  test('recovery reads the latest persisted independent setting after an unknown write', async () => {
    await setAppSettingValue('fullAccess', true);
    const confirmedSave = saveAppSettingsToDb();
    await new Promise<void>(resolve => setImmediate(resolve));
    queries[0].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await confirmedSave;

    db.executeSql
      .mockRejectedValueOnce(new Error('native INSERT outcome uncertain'))
      .mockResolvedValueOnce([{
        rows: {length: 1, item: () => ({rowid: 1, settings: JSON.stringify({
          taskList: [{...task}], selectedTaskName: task.name, reverseMode: false, fullAccess: true,
        })})},
      }]);
    const reverseUpdate = persistReverseModeForTest(true);
    await new Promise<void>(resolve => setImmediate(resolve));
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
    await flushAsyncQueueMicrotasks();
    expect(queries).toHaveLength(2);
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await update;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queries).toHaveLength(3);
    queries[2].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    expect(queries).toHaveLength(4);
    const secondSnapshot = JSON.parse(String(queries[2].params[0]));
    expect(secondSnapshot.reverseMode).toBe(!previous);
    queries[2].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    queries[3].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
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

    await flushAsyncQueueMicrotasks();
    expect(queries).toHaveLength(2);
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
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

    await flushAsyncQueueMicrotasks();
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await reverseUpdate;
    await independentUpdate;
    expect(getAppSettingValue<boolean>('reverseMode')).toBe(true);
    expect(getAppSettingValue<boolean>('fullAccess')).toBe(true);

    mockPersistedSettingsSnapshot({taskList: [{...task}], selectedTaskName: task.name, reverseMode: true});
    const queryStart = queries.length;
    const nextSave = saveAppSettingsToDb();
    await flushAsyncQueueMicrotasks();
    expect(queries[queryStart].sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    queries[queryStart].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    await flushAsyncQueueMicrotasks();
    const nextSnapshot = JSON.parse(String(queries[queryStart].params[0]));
    expect(nextSnapshot).toMatchObject({reverseMode: true, fullAccess: true});
    queries[queryStart + 1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await nextSave;
  });

  test('queues a different independent setting behind reverseMode persistence', async () => {
    const reverseUpdate = persistReverseModeForTest(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    const independentUpdate = setAppSettingValue('asrModelType', 'openai');
    expect(getAppSettingValue<string>('asrModelType')).toBe('vosk');

    queries[0].success?.(tx, {});

    await flushAsyncQueueMicrotasks();
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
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
    await flushAsyncQueueMicrotasks();
    expect(JSON.parse(String(queries[queryStart].params[0])).asrModelType).toBe('openai');
    queries[queryStart + 1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await nextSave;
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
    await flushAsyncQueueMicrotasks();
    const replacementSnapshot = JSON.parse(String(queries[0].params[0]));
    expect(replacementSnapshot.groupingPeriod).toBe('1 minute');
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.resolve();
    await replacement;
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(1);
    expect(getAppSettingValue<string>('selectedTaskName')).toBe('Cursor task');
    expect(getAppSettingValue<string>('groupingPeriod')).toBe('1 minute');
  });

  test('cancellation after candidate INSERT removes only that candidate', async () => {
    let cancelled = false;
    const saving = runTaskTrainingCommand('test-cursor-write', context =>
      saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => cancelled, context));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queries[0].sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    cancelled = true;
    queries[0].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    expect(queries[1].sql).toBe('DELETE FROM appSettings WHERE rowid = ?;');
    expect(queries[1].params).toEqual([10]);
    queries[1].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  test('cleanup failure after cancellation is reported as unknown', async () => {
    let cancelled = false;
    const saving = runTaskTrainingCommand('test-cursor-write', context =>
      saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => cancelled, context));
    await new Promise<void>(resolve => setImmediate(resolve));
    cancelled = true;
    queries[0].success?.(tx, {});
    await flushAsyncQueueMicrotasks();
    control.reject(new Error('candidate cleanup failed'));
    await expect(saving).resolves.toMatchObject({status: 'unknown'});
  });

  test('DELETE error with old and candidate rows removes only candidate and returns not-committed', async () => {
    db.executeSql
      .mockResolvedValueOnce([{insertId: 2}])
      .mockRejectedValueOnce(new Error('DELETE callback failed'))
      .mockResolvedValueOnce([{
        rows: {length: 2, item: (index: number) => ({rowid: index + 1})},
      }])
      .mockResolvedValueOnce([{rowsAffected: 1}]);

    const outcome = await runTaskTrainingCommand('test-delete-error-with-old-row', context =>
      saveTaskSettingsProjectionToDb([{...task, indf: 1}], task.name, context));
    expect(outcome).toMatchObject({status: 'not-committed'});
    expect(db.executeSql.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      'INSERT INTO appSettings(settings) VALUES(?);',
      'DELETE FROM appSettings WHERE rowid <> ?;',
      'SELECT rowid FROM appSettings ORDER BY rowid ASC;',
      'DELETE FROM appSettings WHERE rowid = ?;',
    ]);
  });

  test('DELETE error after actual cleanup is recognized as committed', async () => {
    db.executeSql
      .mockResolvedValueOnce([{insertId: 2}])
      .mockRejectedValueOnce(new Error('completion callback lost'))
      .mockResolvedValueOnce([{
        rows: {length: 1, item: () => ({rowid: 2})},
      }]);

    const outcome = await runTaskTrainingCommand('test-delete-error-after-actual-delete', context =>
      saveTaskSettingsProjectionToDb([{...task, indf: 1}], task.name, context));
    expect(outcome).toEqual({status: 'committed'});
    expect(db.executeSql).toHaveBeenCalledTimes(3);
  });

  test('startup snapshot read cleans duplicate rows before returning confirmed settings', async () => {
    const confirmed = {taskList: [{...task, indf: 0}], selectedTaskName: task.name, reverseMode: false};
    const candidate = {taskList: [{...task, indf: 1}], selectedTaskName: task.name, reverseMode: true};
    db.executeSql
      .mockResolvedValueOnce([{
        rows: {
          length: 2,
          item: (index: number) => index === 0
            ? {rowid: 4, settings: JSON.stringify(confirmed)}
            : {rowid: 5, settings: JSON.stringify(candidate)},
        },
      }])
      .mockResolvedValueOnce([{rowsAffected: 1}]);

    const snapshot = await runTaskTrainingCommand('test-read-with-duplicates', context =>
      readTaskSettingsSnapshot(context));
    expect(snapshot).toMatchObject({taskList: confirmed.taskList, selectedTaskName: task.name, reverseMode: false});
    expect(db.executeSql.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      'SELECT rowid, settings FROM appSettings ORDER BY rowid ASC;',
      'DELETE FROM appSettings WHERE rowid <> ?;',
    ]);
    expect(db.executeSql.mock.calls[1][1]).toEqual([4]);
  });


});
