import {beforeEach, describe, expect, jest, test} from '@jest/globals';

jest.mock('../src/db/speechDb', () => {
  const mockDb = {executeSql: jest.fn(), transaction: jest.fn()};
  return {
    seedSpeechDbIfEmpty: jest.fn(async () => undefined),
    initSpeechDb: jest.fn(async () => undefined),
    openSpeechDb: jest.fn(async () => mockDb),
    registerSpeechDbRuntime: jest.fn(),
    __mockDb: mockDb,
  };
});

import {
  SettingsSnapshotOutcomeUnknownError,
  registerTaskRecoveryPublisher,
  getTaskTrainingReconciliationDiagnostics,
  retryTaskTrainingReconciliation,
  cancelTaskTrainingReconciliation,
  applyAppSettingsPayload,
  clearPendingTrainingCommands,
  getAppSettingValue,
  getAppSettingsSnapshot,
  MssIntervalTable,
  loadAppSettingsFromDb,
  publishTaskSettings,
  readTaskSettingsSnapshot,
  runTaskTrainingCommand,
  saveAppSettingsToDb,
  setAppSettingValue,
  persistTrainingReverseMode,
  saveTaskCursorProjectionToDb,
  saveTaskSettingsProjectionToDb,
  TaskCursorPersistenceOutcomeUnknownError,
} from '../src/db/settings';
import {LearnTask} from '../src/helpers/getNextItemUid';
import {AppContextStore} from '../src/application/AppContext';
import {ApplyTaskUseCase} from '../src/application/ApplyTaskUseCase';
import {TaskManager} from '../src/application/TaskManager';
import {TrainingController} from '../src/application/TrainingController';

type Row = {rowid: number; settings?: string};
type SqlResult = {insertId?: number; rowsAffected?: number; rows?: ReturnType<typeof rowList>};
function rowList(rows: Row[]) {
  return {length: rows.length, item: (index: number) => rows[index], raw: () => rows.slice()};
}
type Query = {
  sql: string;
  params: unknown[];
  resolve: (result?: SqlResult) => void;
  reject: (error: unknown) => void;
  settled: boolean;
};
const db = (require('../src/db/speechDb') as any).__mockDb;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const select = 'SELECT rowid, settings FROM appSettings ORDER BY rowid ASC;';
const selectIds = 'SELECT rowid FROM appSettings ORDER BY rowid ASC;';
const insertSql = 'INSERT INTO appSettings(settings) VALUES(?);';
const cleanup = 'DELETE FROM appSettings WHERE rowid <> ?;';
const discard = 'DELETE FROM appSettings WHERE rowid = ?;';

const task: LearnTask = {
  name: 'Cursor task', selectedTopics: [], plannedDayItemCount: 2, maxFreshItemCount: 2,
  itemUids: ['first', 'second'], indf: 0, indr: 0,
};

function confirmedTaskState(taskList: readonly LearnTask[] = [task], selectedTaskName = task.name, reverseMode = false) {
  return {taskList, selectedTaskName, reverseMode};
}

function persistReverseModeForTest(value: boolean): Promise<void> {
  return runTaskTrainingCommand('test-set-training-reverse-mode', context =>
    persistTrainingReverseMode(value, context), undefined, 'training');
}

describe('task cursor settings persistence', () => {
  let queries: Query[];
  let table: Row[];
  const published = jest.fn();

  function mockPersistedSettingsSnapshot(snapshot: unknown) {
    table = [{rowid: 1, settings: JSON.stringify(snapshot)}];
  }

  async function next(sql: string, params?: unknown[]) {
    await tick();
    const query = queries.find(item => !item.settled);
    expect(query?.sql).toBe(sql);
    if (params) expect(query?.params).toEqual(params);
    return query!;
  }

  async function readSnapshot() {
    (await next(select)).resolve();
    await tick();
  }

  async function applyAndReadSavedSettings(payload: unknown) {
    const pending = applyAppSettingsPayload(payload);
    (await next(insertSql)).resolve();
    (await next(cleanup)).resolve();
    await pending;
    return JSON.parse(String(table[0].settings));
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    registerTaskRecoveryPublisher(published);
    queries = [];
    mockPersistedSettingsSnapshot(confirmedTaskState());
    let nextRowId = 10;
    db.executeSql.mockImplementation((sql: string, params: unknown[] = []) =>
      new Promise<SqlResult[]>((resolve, reject) => {
        const settle = () => {
          if (query.settled) throw new Error('Query already settled: ' + sql);
          query.settled = true;
        };
        const query: Query = {
          sql, params, settled: false,
          resolve(result) {
            settle();
            if (result) return resolve([result]);
            if (sql === select || sql === selectIds) {
              const rows = sql === select ? table.slice() : table.map(({rowid}) => ({rowid}));
              return resolve([{rows: rowList(rows), rowsAffected: 0}]);
            }
            if (sql === insertSql) {
              const insertId = nextRowId++;
              table.push({rowid: insertId, settings: String(params[0])});
              return resolve([{insertId, rowsAffected: 1, rows: rowList([])}]);
            }
            if (sql !== cleanup && sql !== discard) throw new Error('Unexpected SQL: ' + sql);
            const before = table.length;
            table = table.filter(row => sql === cleanup ? row.rowid === params[0] : row.rowid !== params[0]);
            resolve([{rowsAffected: before - table.length, rows: rowList([])}]);
          },
          reject(error) {
            settle();
            reject(error);
          },
        };
        queries.push(query);
      }));
    await setAppSettingValue('fullAccess', false);
    await setAppSettingValue('groupingPeriod', '1 minute');
    await setAppSettingValue('groupingScope', 'Phrase');
    await setAppSettingValue('asrModelType', 'vosk');
    await setAppSettingValue('synonyms', [["he's", 'he is']]);
    await runTaskTrainingCommand('test-seed-task-settings', context => {
      publishTaskSettings([{...task}], task.name, context);
    });
  });

  describe('mssIntervalTable', () => {
    const defaults: MssIntervalTable = [
      {minMss: 0, maxMss: 19, intervalDays: 1},
      {minMss: 20, maxMss: 39, intervalDays: 7},
      {minMss: 40, maxMss: 59, intervalDays: 21},
      {minMss: 60, maxMss: 79, intervalDays: 45},
      {minMss: 80, maxMss: 100, intervalDays: 90},
    ];
    const maxDays = Math.floor(Number.MAX_SAFE_INTEGER / 86400000);
    const custom: MssIntervalTable = [
      {minMss: 0, maxMss: 0, intervalDays: maxDays},
      {minMss: 1, maxMss: 30, intervalDays: 2},
      {minMss: 31, maxMss: 70, intervalDays: 2},
      {minMss: 71, maxMss: 99, intervalDays: 6},
      {minMss: 100, maxMss: 100, intervalDays: 1},
    ];
    const read = () => getAppSettingValue('mssIntervalTable');
    const snapshot = () => getAppSettingsSnapshot().find(item => item.name === 'mssIntervalTable');
    const replaceSecond = (row: unknown) => [custom[0], row, ...custom.slice(2)];
    const changeSecond = (fields: object) => replaceSecond({...custom[1], ...fields});

    test('registers the exact default and isolates readers of legacy settings', async () => {
      const loading = loadAppSettingsFromDb();
      await readSnapshot();
      await loading;
      expect(snapshot()?.defaultValue).toEqual(defaults);
      read()[0].intervalDays = 99;
      expect(read()).toEqual(defaults);
      await setAppSettingValue('mssIntervalTable', defaults);
      expect(read()).toEqual(defaults);
    });

    test('copies the accepted table before FIFO execution and isolates subsequent reads', async () => {
      const blocker = saveAppSettingsToDb();
      const input = custom.map(row => ({...row}));
      const pending = setAppSettingValue('mssIntervalTable', input);
      input[0].intervalDays = 3;
      input.pop();
      await readSnapshot();
      (await next(insertSql)).resolve();
      (await next(cleanup)).resolve();
      await blocker;
      await pending;
      read()[1].maxMss = 1;
      expect(read()).toEqual(custom);
      expect(snapshot()?.value).toEqual(custom);
    });

    const invalid: [string, unknown][] = [
      ['non-array', {}],
      ['four rows', custom.slice(1)],
      ['six rows', [...custom, custom[0]]],
      ['null row', replaceSecond(null)],
      ['non-plain row', replaceSecond(Object.assign(new Date(), custom[1]))],
      ['missing minMss', replaceSecond({maxMss: 30, intervalDays: 2})],
      ['missing maxMss', replaceSecond({minMss: 1, intervalDays: 2})],
      ['missing intervalDays', replaceSecond({minMss: 1, maxMss: 30})],
      ['extra field', changeSecond({extra: true})],
      ['string minMss', changeSecond({minMss: '1'})],
      ['string maxMss', changeSecond({maxMss: '30'})],
      ['string days', changeSecond({intervalDays: '2'})],
      ['fractional minMss', changeSecond({minMss: 1.5})],
      ['fractional maxMss', changeSecond({maxMss: 30.5})],
      ['negative minMss', changeSecond({minMss: -1})],
      ['negative maxMss', changeSecond({maxMss: -1})],
      ['large minMss', changeSecond({minMss: 101})],
      ['large maxMss', changeSecond({maxMss: 101})],
      ['inverted range', [custom[0], {...custom[1], maxMss: 0}, {...custom[2], minMss: 1}, ...custom.slice(3)]],
      ['wrong start', [{...defaults[0], minMss: 1}, ...defaults.slice(1)]],
      ['wrong end', [...defaults.slice(0, 4), {...defaults[4], maxMss: 99}]],
      ['overlap', changeSecond({minMss: 0})],
      ['gap', changeSecond({minMss: 2})],
      ['wrong order', [custom[0], custom[2], custom[1], ...custom.slice(3)]],
      ['zero days', changeSecond({intervalDays: 0})],
      ['negative days', changeSecond({intervalDays: -1})],
      ['fractional days', changeSecond({intervalDays: 1.5})],
      ['unsafe milliseconds', changeSecond({intervalDays: maxDays + 1})],
    ];

    test.each(invalid)('rejects %s synchronously before FIFO admission', async (_, value) => {
      const generation = () => runTaskTrainingCommand('probe', context => context.generation);
      const before = await generation();
      expect(() => setAppSettingValue('mssIntervalTable', value as MssIntervalTable)).toThrow(TypeError);
      expect(await generation()).toBe(before + 1);
    });

    test('replaces the whole invalid table on import and reload while retaining other settings', async () => {
      const malformed = changeSecond({intervalDays: 0});
      const saved = await applyAndReadSavedSettings([
        {name: 'mssIntervalTable', value: malformed},
        {name: 'asrModelType', value: 'android'},
      ]);
      expect(saved).toMatchObject({mssIntervalTable: defaults, asrModelType: 'android'});
      expect(read()).toEqual(defaults);
      await setAppSettingValue('mssIntervalTable', custom);
      mockPersistedSettingsSnapshot({mssIntervalTable: malformed, groupingScope: 'All Selected'});
      const loading = loadAppSettingsFromDb();
      await readSnapshot();
      await loading;
      expect(read()).toEqual(defaults);
      expect(getAppSettingValue('groupingScope')).toBe('All Selected');
    });

    test('round trips a custom table through ordinary settings JSON', async () => {
      await setAppSettingValue('mssIntervalTable', custom);
      const saving = saveAppSettingsToDb();
      await readSnapshot();
      const insert = await next(insertSql);
      expect(JSON.parse(String(insert.params[0])).mssIntervalTable).toEqual(custom);
      insert.resolve();
      (await next(cleanup)).resolve();
      await saving;
      await setAppSettingValue('mssIntervalTable', defaults);
      const loading = loadAppSettingsFromDb();
      await readSnapshot();
      await loading;
      expect(read()).toEqual(custom);
    });
  });

  describe('constrained settings', () => {
    const defaults = {
      asrModelType: 'vosk',
      groupingScope: 'Phrase',
      synonyms: [["he's", 'he is']],
    };

    test.each(['Phrase', 'Current Topic', 'All Selected'])(
      'preserves valid settings with scope %s',
      async groupingScope => {
        const synonyms = [['one', '1'], [], ['two']];
        const payload = {asrModelType: 'android', groupingScope, synonyms};
        expect(await applyAndReadSavedSettings(payload)).toMatchObject(payload);
        expect(getAppSettingValue('asrModelType')).toBe('android');
        expect(getAppSettingValue('groupingScope')).toBe(groupingScope);
        expect(getAppSettingValue('synonyms')).toEqual(synonyms);
      },
    );

    test.each([
      {synonyms: 'one'},
      {synonyms: [['valid'], 'two']},
      {synonyms: [['valid'], ['two', 2]]},
      {synonyms: [['valid', null]]},
    ])('replaces malformed synonyms in full: %j', async payload => {
      const valid = {asrModelType: 'openai', groupingScope: 'Current Topic'};
      expect(await applyAndReadSavedSettings({...valid, ...payload})).toMatchObject({
        ...valid,
        synonyms: defaults.synonyms,
      });
      expect(getAppSettingValue('synonyms')).toEqual(defaults.synonyms);
      expect(getAppSettingValue('asrModelType')).toBe('openai');
      expect(getAppSettingValue('groupingScope')).toBe('Current Topic');
    });

    const invalid = {
      asrModelType: 'unknown',
      groupingScope: 'Current topic',
      synonyms: [['valid'], [false]],
      fullAccess: true,
      groupingPeriod: '5 minutes',
    };
    const legacy = Object.entries(invalid).map(([name, value]) => ({name, value}));

    test.each([
      {format: 'object', payload: invalid},
      {format: 'legacy array', payload: legacy},
    ])('normalizes $format on import and database load', async ({payload}) => {
      const expected = {...defaults, fullAccess: true, groupingPeriod: '5 minutes'};
      expect(await applyAndReadSavedSettings(payload)).toMatchObject(expected);
      function checkSettings() {
        expect(getAppSettingValue('asrModelType')).toBe(defaults.asrModelType);
        expect(getAppSettingValue('groupingScope')).toBe(defaults.groupingScope);
        expect(getAppSettingValue('synonyms')).toEqual(defaults.synonyms);
        expect(getAppSettingValue('fullAccess')).toBe(true);
        expect(getAppSettingValue('groupingPeriod')).toBe('5 minutes');
      }
      checkSettings();
      await setAppSettingValue('asrModelType', 'android');
      await setAppSettingValue('groupingScope', 'All Selected');
      await setAppSettingValue('synonyms', []);
      await setAppSettingValue('fullAccess', false);
      mockPersistedSettingsSnapshot(payload);
      const loading = loadAppSettingsFromDb();
      await readSnapshot();
      await loading;
      checkSettings();
    });

    test('rejects invalid writes synchronously and keeps previous values', async () => {
      await setAppSettingValue('asrModelType', 'openai');
      await setAppSettingValue('groupingScope', 'All Selected');
      const words = [['one']];
      const pending = setAppSettingValue('synonyms', words);
      words[0].push('late');
      await pending;
      // @ts-expect-error Simulate an untyped caller.
      expect(() => setAppSettingValue('asrModelType', 'bad')).toThrow(TypeError);
      // @ts-expect-error Inherited object keys are not scopes.
      expect(() => setAppSettingValue('groupingScope', 'toString')).toThrow(TypeError);
      // @ts-expect-error Simulate a malformed nested array.
      expect(() => setAppSettingValue('synonyms', [[null]])).toThrow(TypeError);
      expect(getAppSettingValue('asrModelType')).toBe('openai');
      expect(getAppSettingValue('groupingScope')).toBe('All Selected');
      expect(getAppSettingValue('synonyms')).toEqual([['one']]);
    });
  });

  test.each(['vosk', 'openai', 'android'])('hydrates %s alongside the task in one startup read', async asrModelType => {
    const manager = new TaskManager(new AppContextStore());
    mockPersistedSettingsSnapshot({...confirmedTaskState([task], task.name, true), asrModelType, openAiApiKey: 'stored'});
    const pending = runTaskTrainingCommand('startup', context => manager.load(context, true));
    await readSnapshot();
    const snapshot = await pending;
    expect(snapshot.reverseMode).toBe(true);
    expect(snapshot.selectedTaskName).toBe(task.name);
    expect(getAppSettingValue('asrModelType')).toBe(asrModelType);
    expect(getAppSettingValue('openAiApiKey')).toBe('stored');
    expect(queries).toHaveLength(1);
  });

  test('commits the projected settings snapshot when the transition remains active', async () => {
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => false, context));
    await tick();
    queries[0].resolve();
    await tick();
    const insert = queries[0];
    expect(insert.sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    const payload = JSON.parse(String(insert.params[0]));
    expect(payload.taskList[0].indf).toBe(1);
    expect(queries[1].sql).toBe('DELETE FROM appSettings WHERE rowid <> ?;');
    queries[1].resolve();
    await expect(saving).resolves.toEqual({status: 'committed'});
  });

  test('Apply persists B with its own direction and never rewrites it after a mirror error', async () => {
    const store = new AppContextStore();
    const reverseMode = !getAppSettingValue('reverseMode');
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
    await tick();
    const preparation = prepared.mock.results[0];
    if (preparation.type !== 'return') throw new Error('Expected a prepared snapshot');
    const candidate = preparation.value;
    expect(store.getTaskSnapshot()).toBe(original);
    queries[0].resolve();
    await tick();
    const payload = JSON.parse(String(queries[0].params[0]));
    expect(payload.taskList).toEqual(candidate.taskList);
    expect(payload.selectedTaskName).toBe(candidate.selectedTaskName);
    expect(payload.reverseMode).toBe(reverseMode);
    expect(candidate).toMatchObject({revision: 9, reverseMode, phraseUid: 'replacement'});
    queries[1].resolve();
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
      mirrorAtAppContextPublication = getAppSettingValue('taskList');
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
    await tick();
    queries[0].resolve();
    await tick();
    const applyInsert = queries[0];
    const applyPayload = JSON.parse(String(applyInsert.params[0]));
    expect(applyPayload).toMatchObject({selectedTaskName: taskB.name, taskList: [taskA, {
      ...taskB, selectedTopics: ['new-topic'], plannedDayItemCount: 4, itemUids: ['b-new'], indf: 0, indr: 0,
    }]});
    queries[1].resolve();
    await expect(applying).resolves.toMatchObject({status: 'applied'});

    expect(mirrorAtAppContextPublication?.find(value => value.name === taskB.name)?.itemUids).toEqual(['b-old']);
    const copy: LearnTask[] = getAppSettingValue('taskList');
    copy[1].itemUids.push('local-only');
    expect(appContext.getTaskSnapshot()).toMatchObject({selectedTaskName: taskB.name});
    expect(appContext.getTaskSnapshot()?.taskList.find(value => value.name === taskB.name)?.itemUids).toEqual(['b-new']);
    expect(getAppSettingValue('selectedTaskName')).toBe(taskB.name);
    expect(getAppSettingValue('taskList').find(value => value.name === taskB.name)?.itemUids).toEqual(['b-new']);

    const saveStart = queries.length + 1;
    const saving = saveAppSettingsToDb();
    await readSnapshot();
    queries[saveStart].resolve();
    await tick();
    const savedPayload = JSON.parse(String(queries[saveStart].params[0]));
    expect(savedPayload.selectedTaskName).toBe(taskB.name);
    expect(savedPayload.taskList.find((value: LearnTask) => value.name === taskB.name)?.itemUids).toEqual(['b-new']);
    queries[saveStart + 1].resolve();
    await saving;
  });

  test.each<['groupingPeriod', '5 minutes'] | ['groupingScope', 'Current Topic']>([
    ['groupingPeriod', '5 minutes'],
    ['groupingScope', 'Current Topic'],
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
    await readSnapshot();
    queries[1].resolve();
    await tick();
    const payload = JSON.parse(String(queries[1].params[0]));
    expect(payload).toMatchObject({
      taskList: [confirmedTask], selectedTaskName: confirmedTask.name, reverseMode: true, [setting]: value,
    });
    expect(getAppSettingValue('taskList')).toEqual([staleTask]);
    expect(appContext.getTaskSnapshot()).toBe(confirmedSnapshot);
    expect(notifications).toEqual([]);

    queries[2].resolve();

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
    await readSnapshot();
    queries[1].reject(new Error('ordinary settings write failed'));

    await expect(saving).rejects.toMatchObject({name: 'SettingsSnapshotOutcomeUnknownError'});
    await readSnapshot();
    expect(appContext.getTaskSnapshot()).toBe(confirmedSnapshot);
    expect(appContext.getTaskSnapshot()?.revision).toBe(12);
    expect(notifications).toEqual([]);
  });

  test('persists TaskEditor cursor projection without changing in-memory settings first', async () => {
    const saving = runTaskTrainingCommand('test-settings-write', context => saveTaskSettingsProjectionToDb([{...task, indf: 1}], 'Cursor task', context));
    await tick();

    expect(getAppSettingValue('taskList')[0].indf).toBe(0);
    queries[0].resolve();
    await tick();
    const insert = queries[0];
    const payload = JSON.parse(String(insert.params[0]));
    expect(payload.taskList[0].indf).toBe(1);
    expect(payload.selectedTaskName).toBe('Cursor task');
    queries[1].resolve();
    await expect(saving).resolves.toEqual({status: 'committed'});
    expect(getAppSettingValue('taskList')[0].indf).toBe(0);
  });

  test('task snapshot persistence and publication reject callers outside the shared queue', async () => {
    await expect(saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => false, undefined as never))
      .rejects.toThrow('active TrainingCommandQueue context');
    expect(() => setAppSettingValue('taskList', [{...task, indf: 1}]))
      .toThrow('queue-owned state API');
    expect(queries).toHaveLength(0);
  });

  test('rejects direct selected task changes', () => {
    expect(() => setAppSettingValue('selectedTaskName', 'other')).toThrow('queue-owned state API');
  });

  test('public settings getter returns isolated task and nested-array snapshots', () => {
    const first = getAppSettingValue('taskList');
    first.push({...task, name: 'injected'});
    first[0].itemUids.push('injected');
    first[0].selectedTopics.push('injected');
    first[0].indf = 99;
    first[0].indr = 99;

    const second = getAppSettingValue('taskList');
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({indf: 0, indr: 0, itemUids: ['first', 'second'], selectedTopics: []});
    expect(getAppSettingValue('synonyms')[0]).toEqual(["he's", 'he is']);
  });

  test('external callers cannot mutate or persist task state while an owned command is suspended', async () => {
    let release!: () => void;
    const command = runTaskTrainingCommand('suspended-owner', async context => {
      await new Promise<void>(resolve => { release = resolve; });
      publishTaskSettings([{...task, indf: 1}], task.name, context);
    });
    await tick();
    expect(() => setAppSettingValue('taskList', [{...task, indf: 99}])).toThrow();
    await expect(saveTaskCursorProjectionToDb([{...task, indf: 99}], confirmedTaskState(), () => false, undefined as never)).rejects.toThrow();
    expect(getAppSettingValue('taskList')[0].indf).toBe(0);
    release();
    await command;
    expect(getAppSettingValue('taskList')[0].indf).toBe(1);
  });

  test('direct reverseMode mutation is rejected and a queued write persists before publication', async () => {
    const previous = getAppSettingValue('reverseMode');
    expect(() => setAppSettingValue('reverseMode', !previous)).toThrow('queue-owned state API');
    const update = persistReverseModeForTest(!previous);
    await tick();
    expect(getAppSettingValue('reverseMode')).toBe(previous);
    queries[0].resolve();
    await tick();
    const payload = JSON.parse(String(queries[0].params[0]));
    expect(payload.reverseMode).toBe(!previous);
    queries[1].resolve();
    await update;
    expect(getAppSettingValue('reverseMode')).toBe(!previous);
  });
  test('failed reverseMode INSERT preserves the previous persisted setting', async () => {
    const update = persistReverseModeForTest(true);
    (await next(insertSql)).reject(new Error('INSERT failed'));
    await expect(update).rejects.toBeInstanceOf(SettingsSnapshotOutcomeUnknownError);
    await readSnapshot();
    expect(queries.map(q => q.sql)).toEqual([insertSql, select]);
    expect(getAppSettingValue('reverseMode')).toBe(false);
  });

  test('recovery reads the latest persisted independent setting after an unknown write', async () => {
    await setAppSettingValue('fullAccess', true);
    const confirmedSave = saveAppSettingsToDb();
    await readSnapshot();
    queries[1].resolve();
    await tick();
    queries[2].resolve();
    await confirmedSave;

    const reverseUpdate = persistReverseModeForTest(true);
    (await next(insertSql)).reject(new Error('INSERT failed'));
    await expect(reverseUpdate).rejects.toBeInstanceOf(SettingsSnapshotOutcomeUnknownError);
    await readSnapshot();

    expect(getAppSettingValue('fullAccess')).toBe(true);
    expect(getAppSettingValue('reverseMode')).toBe(false);
  });

  test('full settings snapshot save is ordered after a pending reverseMode update', async () => {
    const previous = getAppSettingValue('reverseMode');
    const update = persistReverseModeForTest(!previous);
    const genericSave = saveAppSettingsToDb();
    await tick();
    expect(queries).toHaveLength(1);
    queries[0].resolve();
    await tick();
    expect(queries).toHaveLength(2);
    queries[1].resolve();
    await update;
    await readSnapshot();
    expect(queries).toHaveLength(4);
    queries[3].resolve();
    await tick();
    expect(queries).toHaveLength(5);
    const secondSnapshot = JSON.parse(String(queries[3].params[0]));
    expect(secondSnapshot.reverseMode).toBe(!previous);
    queries[4].resolve();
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
    await readSnapshot();
    expect(queries).toHaveLength(2);
    expect(events).toEqual([]);

    queries[1].resolve();

    await tick();
    expect(queries).toHaveLength(3);
    queries[2].resolve();
    await saving;
    await expect(waitingTraining).resolves.toMatchObject({name: 'TrainingCommandClearedError'});
    expect(events).toEqual(['clear-training']);
  });

  test('queues fullAccess changes behind reverseMode persistence and includes them in the next snapshot', async () => {
    const reverseUpdate = persistReverseModeForTest(true);
    await tick();
    expect(queries).toHaveLength(1);

    let independentUpdateFinished = false;
    const independentUpdate = setAppSettingValue('fullAccess', true).then(() => {
      independentUpdateFinished = true;
    });
    expect(independentUpdateFinished).toBe(false);
    expect(getAppSettingValue('fullAccess')).toBe(false);

    queries[0].resolve();

    await tick();
    queries[1].resolve();
    await reverseUpdate;
    await independentUpdate;
    expect(getAppSettingValue('reverseMode')).toBe(true);
    expect(getAppSettingValue('fullAccess')).toBe(true);

    const queryStart = queries.length + 1;
    const nextSave = saveAppSettingsToDb();
    await readSnapshot();
    expect(queries[queryStart].sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    queries[queryStart].resolve();
    await tick();
    const nextSnapshot = JSON.parse(String(queries[queryStart].params[0]));
    expect(nextSnapshot).toMatchObject({reverseMode: true, fullAccess: true});
    queries[queryStart + 1].resolve();
    await nextSave;
  });

  test('queues a different independent setting behind reverseMode persistence', async () => {
    const reverseUpdate = persistReverseModeForTest(true);
    await tick();
    const independentUpdate = setAppSettingValue('asrModelType', 'openai');
    expect(getAppSettingValue('asrModelType')).toBe('vosk');

    queries[0].resolve();

    await tick();
    queries[1].resolve();
    await reverseUpdate;
    await independentUpdate;
    expect(getAppSettingValue('asrModelType')).toBe('openai');

    const queryStart = queries.length + 1;
    const nextSave = saveAppSettingsToDb();
    await readSnapshot();
    queries[queryStart].resolve();
    await tick();
    expect(JSON.parse(String(queries[queryStart].params[0])).asrModelType).toBe('openai');
    queries[queryStart + 1].resolve();
    await nextSave;
  });

  test('external settings replacement is queued and published only after its snapshot commits', async () => {
    await setAppSettingValue('groupingPeriod', '5 minutes');
    let release!: () => void;
    const blocker = runTaskTrainingCommand('pending-cursor', async () => new Promise<void>(resolve => { release = resolve; }));
    const replacement = applyAppSettingsPayload({taskList: [{...task, indf: 1}], selectedTaskName: 'Cursor task'});
    await Promise.resolve();
    expect(queries).toHaveLength(0);
    expect(getAppSettingValue('taskList')[0].indf).toBe(0);

    release();
    await blocker;
    await tick();
    queries[0].resolve();
    await tick();
    const replacementSnapshot = JSON.parse(String(queries[0].params[0]));
    expect(replacementSnapshot.groupingPeriod).toBe('1 minute');
    queries[1].resolve();
    await replacement;
    expect(getAppSettingValue('taskList')[0].indf).toBe(1);
    expect(getAppSettingValue('selectedTaskName')).toBe('Cursor task');
    expect(getAppSettingValue('groupingPeriod')).toBe('1 minute');
  });

  test('cancellation after candidate INSERT removes only that candidate', async () => {
    let cancelled = false;
    const saving = runTaskTrainingCommand('test-cursor-write', context =>
      saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => cancelled, context));
    await tick();
    expect(queries[0].sql).toBe('INSERT INTO appSettings(settings) VALUES(?);');
    cancelled = true;
    queries[0].resolve();
    await tick();
    expect(queries[1].sql).toBe('DELETE FROM appSettings WHERE rowid = ?;');
    expect(queries[1].params).toEqual([10]);
    queries[1].resolve();
    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  test('cleanup failure after cancellation is reported as unknown', async () => {
    let cancelled = false;
    const saving = runTaskTrainingCommand('test-cursor-write', context =>
      saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => cancelled, context));
    await tick();
    cancelled = true;
    queries[0].resolve();
    await tick();
    queries[1].reject(new Error('candidate cleanup failed'));
    await expect(saving).resolves.toMatchObject({status: 'unknown'});
    await readSnapshot();
    (await next(cleanup, [1])).resolve();
    await retryTaskTrainingReconciliation();
  });

  const old = {rowid: 4, settings: JSON.stringify(confirmedTaskState([{...task, indf: 1}]))};
  const newer = {rowid: 9, settings: JSON.stringify(confirmedTaskState())};
  const diagnostic = () => getTaskTrainingReconciliationDiagnostics().slice(-1)[0];

  test('A startup returns the minimum rowid only after removing all candidates', async () => {
    table = [old, newer, {...newer, rowid: 12}];
    const read = runTaskTrainingCommand('startup', readTaskSettingsSnapshot);
    const returned = jest.fn();
    void read.then(returned);
    await readSnapshot();
    expect(returned).not.toHaveBeenCalled();
    (await next(cleanup, [4])).resolve();
    await expect(read).resolves.toMatchObject(confirmedTaskState([{...task, indf: 1}]));
    expect(table).toEqual([old]);
  });

  test.each(['reject', 'short count'])('B/C failed cleanup (%s) blocks settings until retry publishes A', async failure => {
    table = [old, newer];
    const read = runTaskTrainingCommand('startup', readTaskSettingsSnapshot);
    await readSnapshot();
    (await next(cleanup, [4])).reject(new Error('startup cleanup failed'));
    const error = await read.catch(reason => reason);
    expect(error).toBeInstanceOf(SettingsSnapshotOutcomeUnknownError);
    expect(error.requiresReconciliation).toBe(true);
    const mutation = setAppSettingValue('fullAccess', true);
    const queuedRead = runTaskTrainingCommand('queued-read', readTaskSettingsSnapshot);
    const save = saveAppSettingsToDb();
    const replace = applyAppSettingsPayload(confirmedTaskState());
    await readSnapshot();
    const recovery = retryTaskTrainingReconciliation();
    const deletion = await next(cleanup, [4]);
    if (failure === 'reject') deletion.reject(new Error('recovery cleanup failed'));
    else deletion.resolve({rowsAffected: 0});
    await expect(recovery).rejects.toMatchObject({requiresReconciliation: true});
    const failed = diagnostic();
    expect(failed.state).toBe('failed');
    expect(failed.error).toBeInstanceOf(SettingsSnapshotOutcomeUnknownError);
    expect(queries.map(q => q.sql)).toEqual([select, cleanup, select, cleanup]);
    expect(getAppSettingValue('fullAccess')).toBe(false);
    expect(getAppSettingValue('taskList')[0].indf).toBe(0);
    const retry = retryTaskTrainingReconciliation();
    await readSnapshot();
    expect(published).not.toHaveBeenCalled();
    expect(queries).toHaveLength(6);
    (await next(cleanup, [4])).resolve();
    await retry;
    expect(diagnostic()).toMatchObject({state: 'succeeded', barrierId: failed.barrierId});
    expect(diagnostic().recoveryGeneration).toBeGreaterThan(failed.recoveryGeneration);
    expect(table).toEqual([old]);
    expect(published).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledWith([{...task, indf: 1}], task.name, failed.commandGeneration, false);
    await mutation;
    expect(getAppSettingValue('fullAccess')).toBe(true);
    await readSnapshot();
    await expect(queuedRead).resolves.toMatchObject(confirmedTaskState([{...task, indf: 1}]));
    await readSnapshot();
    (await next(insertSql)).resolve();
    (await next(cleanup, [10])).resolve();
    await save;
    (await next(insertSql)).resolve();
    (await next(cleanup, [11])).resolve();
    await replace;
  });

  test('retry waits for a cancelled SELECT and skips its stale cleanup', async () => {
    const read = runTaskTrainingCommand('startup', readTaskSettingsSnapshot);
    (await next(select)).reject(new Error('read failed'));
    await expect(read).rejects.toBeInstanceOf(SettingsSnapshotOutcomeUnknownError);
    const stale = await next(select);
    cancelTaskTrainingReconciliation();
    const retry = retryTaskTrainingReconciliation();
    await tick();
    expect(queries.map(q => q.sql)).toEqual([select, select]);
    stale.resolve({rows: rowList([old, newer])});
    const fresh = await next(select);
    expect(published).not.toHaveBeenCalled();
    fresh.resolve();
    await retry;
    expect(queries.map(q => q.sql)).toEqual([select, select, select]);
    expect(published).toHaveBeenCalledTimes(1);
  });

  test.each(['resolve', 'reject'])('retry waits for cancelled recovery DELETE (%s) before admitting C', async outcome => {
    table = [old, newer];
    await runTaskTrainingCommand('unknown-write', () => ({status: 'unknown', error: new Error('lost response')}));
    await readSnapshot();
    const pendingDelete = await next(cleanup, [4]);
    const generation = diagnostic().recoveryGeneration;
    cancelTaskTrainingReconciliation();
    const finished = jest.fn();
    const retry = retryTaskTrainingReconciliation().then(finished);
    const write = applyAppSettingsPayload({...confirmedTaskState(), fullAccess: true});
    await tick();
    expect(queries.map(q => q.sql)).toEqual([select, cleanup]);
    expect(table).toEqual([old, newer]);
    expect(finished).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();

    if (outcome === 'resolve') pendingDelete.resolve();
    else pendingDelete.reject(new Error('old DELETE failed'));
    const fresh = await next(select);
    expect(table).toEqual(outcome === 'resolve' ? [old] : [old, newer]);
    expect(published).not.toHaveBeenCalled();
    expect(finished).not.toHaveBeenCalled();
    expect(queries.map(q => q.sql)).toEqual([select, cleanup, select]);
    fresh.resolve();
    if (outcome === 'reject') {
      const freshDelete = await next(cleanup, [4]);
      expect(published).not.toHaveBeenCalled();
      expect(finished).not.toHaveBeenCalled();
      freshDelete.resolve();
    }
    await retry;
    expect(diagnostic().recoveryGeneration).toBeGreaterThan(generation);
    expect(published).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledWith([{...task, indf: 1}], task.name, expect.any(Number), false);
    expect(table).toEqual([old]);
    const insert = await next(insertSql);
    expect(JSON.parse(String(insert.params[0]))).toMatchObject({fullAccess: true});
    insert.resolve();
    (await next(cleanup, [10])).resolve();
    await write;
    await tick();
    expect(queries.map(q => q.sql)).toEqual([
      select, cleanup, select, ...(outcome === 'reject' ? [cleanup] : []), insertSql, cleanup,
    ]);
    expect(queries.every(q => q.settled)).toBe(true);
    expect(table).toEqual([{rowid: 10, settings: insert.params[0]}]);
    expect(published).toHaveBeenCalledTimes(1);
  });

  function project() {
    return runTaskTrainingCommand('project', context =>
      saveTaskSettingsProjectionToDb([{...task, indf: 1}], task.name, context));
  }

  test.each([true, false])('zero affected rows require verification (empty table: %s)', async empty => {
    if (empty) table = [];
    const saving = project();
    (await next(insertSql)).resolve();
    (await next(cleanup, [10])).resolve({rowsAffected: 0});
    (await next(selectIds)).resolve();
    if (!empty) (await next(discard, [10])).resolve();
    await expect(saving).resolves.toMatchObject({status: empty ? 'committed' : 'not-committed'});
    expect(table.map(row => row.rowid)).toEqual([empty ? 10 : 1]);
  });

  test.each(['B', 'A+B', 'read failed', 'discard failed', 'zero discarded'])('D ambiguous DELETE with %s', async state => {
    const saving = project();
    const original = table[0];
    (await next(insertSql)).resolve();
    const candidate = table[1];
    if (state === 'B') table = [candidate];
    (await next(cleanup, [10])).reject(new Error('lost DELETE response'));
    const check = await next(selectIds);
    if (state === 'read failed') check.reject(new Error('read failed'));
    else check.resolve();
    if (state === 'B') {
      await expect(saving).resolves.toEqual({status: 'committed'});
      expect(table).toEqual([candidate]);
      expect(queries).toHaveLength(3);
      return;
    }
    if (state !== 'read failed') {
      const remove = await next(discard, [10]);
      if (state === 'discard failed') remove.reject(new Error('discard failed'));
      else if (state === 'zero discarded') remove.resolve({rowsAffected: 0});
      else remove.resolve();
    }
    if (state === 'A+B') {
      await expect(saving).resolves.toMatchObject({status: 'not-committed'});
    } else {
      await expect(saving).resolves.toMatchObject({status: 'unknown'});
      expect(diagnostic().state).toBe('pending');
      await readSnapshot();
      (await next(cleanup, [1])).resolve();
      await retryTaskTrainingReconciliation();
    }
    expect(table).toEqual([original]);
  });

  test.each(['restored', 'INSERT failed', 'DELETE uncertain', 'definite failure'])('cursor compensation: %s', async state => {
    let cancelled = false;
    const saving = runTaskTrainingCommand('cursor', context =>
      saveTaskCursorProjectionToDb([{...task, indf: 1}], confirmedTaskState(), () => cancelled, context));
    (await next(insertSql)).resolve();
    const commit = await next(cleanup, [10]);
    cancelled = true;
    commit.resolve();
    const restore = await next(insertSql);
    const projected = table[0];
    expect(table).toHaveLength(1);
    expect(JSON.parse(String(projected.settings)).taskList[0].indf).toBe(1);
    expect(JSON.parse(String(restore.params[0]))).toEqual({
      ...JSON.parse(String(projected.settings)), taskList: [task],
    });
    if (state === 'INSERT failed') restore.reject(new Error('compensation INSERT failed'));
    else {
      restore.resolve();
      const deletion = await next(cleanup, [11]);
      if (state === 'restored') {
        deletion.resolve();
        await expect(saving).resolves.toEqual({status: 'not-committed', reason: 'cancelled-and-compensated'});
        expect(table).toEqual([{rowid: 11, settings: restore.params[0]}]);
        return;
      }
      deletion.reject(new Error('lost DELETE response'));
      const check = await next(selectIds);
      if (state === 'definite failure') {
        check.resolve();
        (await next(discard, [11])).resolve();
        await expect(saving).resolves.toEqual({status: 'committed'});
        expect(table).toEqual([projected]);
        return;
      }
      check.reject(new Error('read failed'));
    }
    const error = await saving.catch(reason => reason);
    expect(error).toBeInstanceOf(TaskCursorPersistenceOutcomeUnknownError);
    expect(error.requiresReconciliation).toBe(true);
    expect(diagnostic()).toMatchObject({command: 'cursor', state: 'pending'});
    const waiting = jest.fn();
    const queued = runTaskTrainingCommand('waiting', waiting);
    await tick();
    expect(waiting).not.toHaveBeenCalled();
    await readSnapshot();
    if (state === 'DELETE uncertain') (await next(cleanup, [10])).resolve();
    await queued;
    expect(diagnostic().state).toBe('succeeded');
    expect(table).toEqual([projected]);
    expect(getAppSettingValue('taskList')[0].indf).toBe(1);
  });

  test('an invalid insertId never authorizes deleting the confirmed row', async () => {
    const saving = project();
    const original = table[0];
    table.push(newer);
    (await next(insertSql)).resolve({rowsAffected: 1});
    await expect(saving).resolves.toMatchObject({status: 'unknown'});
    await readSnapshot();
    (await next(cleanup, [1])).resolve();
    await retryTaskTrainingReconciliation();
    expect(table).toEqual([original]);
  });

  test('Apply cannot hide an unknown SQLite write from the queue', async () => {
    const store = new AppContextStore();
    store.publishTaskSnapshot({...confirmedTaskState(), revision: 1, commandGeneration: 1, phraseUid: 'first'});
    const manager = new TaskManager(store);
    const training = new TrainingController(manager, store, {run: runTaskTrainingCommand});
    const applying = new ApplyTaskUseCase(manager, store, training).execute({
      baseRevision: 1, reverseMode: false, taskName: task.name, selectedTopics: [],
      plannedDayItemCount: 2, maxFreshItemCount: 1, itemUids: ['replacement'],
    });
    (await next(insertSql)).reject(new Error('INSERT uncertain'));
    await expect(applying).resolves.toMatchObject({status: 'failed', kind: 'unknown'});
    expect(diagnostic()).toMatchObject({command: 'apply-task-projection', state: 'pending'});
    await readSnapshot();
    expect(diagnostic().state).toBe('succeeded');
  });
});
