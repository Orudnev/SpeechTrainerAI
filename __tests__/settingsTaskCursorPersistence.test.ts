import {beforeEach, describe, expect, jest, test} from '@jest/globals';

jest.mock('../src/db/speechDb', () => {
  const mockDb = {executeSql: jest.fn(), transaction: jest.fn()};
  return {
    seedSpeechDbIfEmpty: jest.fn(async () => undefined),
    loadAllPhrases: jest.fn(async () => [{uid:'a',topic:'t'}]),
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
  getSettingsValidationDiagnostics,
  MssIntervalTable,
  loadAppSettingsFromDb,
  publishTaskSettings,
  readTaskSettingsSnapshot,
  runTaskTrainingCommand,
  saveAppSettingsToDb,
  setAppSettingValue,
  buildSettingsPayload,
} from '../src/db/settings';
import {LearnTask} from '../src/helpers/getNextItemUid';
import {AppContextStore} from '../src/application/AppContext';
import {TaskSnapshotRepository} from '../src/application/TaskSnapshotRepository';
import {TaskManager} from '../src/application/TaskManager';
import type {SharedTaskSnapshot} from '../src/application/AppContext';

import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';
import {Settings} from '../src/components/Settings';

jest.mock('../src/debug/debugCommands', () => ({}));
jest.mock('../src/components/Toolbar', () => 'Toolbar');
jest.mock('react-native-paper', () => ({
  Appbar: {Action: 'Action'}, Button: 'Button', Switch: 'Switch',
  TextInput: 'TextInput', SegmentedButtons: 'SegmentedButtons',
}));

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
const cleanup = 'DELETE FROM appSettings WHERE rowid <> ?;';

const task: LearnTask = {
  name: 'Cursor task', selectedTopics: [], plannedDayItemCount: 2,
  itemUids: ['first', 'second'], indf: 0, indr: 0,
};

function confirmedTaskState(taskList: readonly LearnTask[] = [task], selectedTaskName = task.name, reverseMode = false) {
  return {taskList, selectedTaskName, reverseMode};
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
    await applyAppSettingsPayload(payload);
    return JSON.parse(String(table[0].settings));
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    const store = new AppContextStore();
    store.publishTaskSnapshot({
      ...confirmedTaskState(),
      revision: 1,
      commandGeneration: 0,
    });
    const enqueue = jest.fn((snapshot: SharedTaskSnapshot) => {
      mockPersistedSettingsSnapshot(buildSettingsPayload(snapshot));
      return {sequence: 1, completion: Promise.resolve()};
    });
    registerTaskRecoveryPublisher(
      (tasks, selected, generation, reverseMode) => {
        published(tasks, selected, generation, reverseMode);
        store.publishTaskSnapshot({
          taskList: tasks,
          selectedTaskName: selected,
          reverseMode,
          commandGeneration: generation,
          revision: 2,
        });
      },
      {
        getSnapshot: () => store.getTaskSnapshot(),
        repository: {enqueue, hasPendingWrites: () => false},
      },
    );
    queries = [];
    mockPersistedSettingsSnapshot(confirmedTaskState());
    db.executeSql.mockImplementation(
      (sql: string, params: unknown[] = []) =>
        new Promise<SqlResult[]>((resolve, reject) => {
          const settle = () => {
            if (query.settled) {
              throw new Error('Query already settled: ' + sql);
            }
            query.settled = true;
          };
          const query: Query = {
            sql,
            params,
            settled: false,
            resolve(result) {
              settle();
              if (result) {
                return resolve([result]);
              }
              if (sql === select) {
                return resolve([
                  {rows: rowList(table.slice()), rowsAffected: 0},
                ]);
              }
              if (sql !== cleanup) {
                throw new Error('Unexpected SQL: ' + sql);
              }
              const before = table.length;
              table = table.filter(row => row.rowid === params[0]);
              resolve([
                {rowsAffected: before - table.length, rows: rowList([])},
              ]);
            },
            reject(error) {
              settle();
              reject(error);
            },
          };
          queries.push(query);
        }),
    );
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

    const projection = {...confirmedTaskState(), phraseScheduling:{}, phraseSchedulingRevision:0, revision: 1, commandGeneration: 1, phraseUid: null};
    const outgoing = () => buildSettingsPayload(projection).mssIntervalTable;
    const malformed = [{intervalDays: -1}];

    async function reload(payload: unknown) {
      mockPersistedSettingsSnapshot(payload);
      const loading = loadAppSettingsFromDb();
      await readSnapshot();
      await loading;
    }

    test('missing and valid keys clear previous diagnostics and use the runtime table', async () => {
      await reload({mssIntervalTable: null});
      await reload({});
      expect(read()).toEqual(defaults);
      expect(outgoing()).toEqual(defaults);
      expect(getSettingsValidationDiagnostics()).toEqual([]);
      await reload({mssIntervalTable: custom});
      expect(read()).toEqual(custom);
      expect(outgoing()).toEqual(custom);
      expect(getSettingsValidationDiagnostics()).toEqual([]);
    });

    test.each([
      {label: 'null', raw: null, legacy: false},
      {label: 'malformed array', raw: malformed, legacy: false},
      {label: 'legacy object', raw: {bad: true}, legacy: true},
    ])('preserves $label across startup and reload with one isolated diagnostic', async ({raw, legacy}) => {
      const payload = legacy ? [{name: 'mssIntervalTable', value: raw}] : {mssIntervalTable: raw};
      mockPersistedSettingsSnapshot(payload);
      const startup = runTaskTrainingCommand('startup', context => readTaskSettingsSnapshot(context, true));
      await readSnapshot();
      await startup;
      expect(read()).toEqual(defaults);
      expect(outgoing()).toEqual(raw);
      const diagnostics = getSettingsValidationDiagnostics();
      expect(diagnostics).toEqual([{
        name: 'mssIntervalTable', code: 'invalid-mss-interval-table', detectedAt: expect.any(Number),
      }]);
      const detectedAt = diagnostics[0].detectedAt;
      diagnostics[0].detectedAt = -1;
      await reload(payload);
      expect(getSettingsValidationDiagnostics().map(d => d.detectedAt)).toEqual([detectedAt]);
      expect(read()).toEqual(defaults);
      expect(outgoing()).toEqual(raw);
    });

    test('captures the invalid value in matched and ordinary snapshots until queued correction', async () => {
      await reload({mssIntervalTable: malformed});
      expect(read()).toEqual(defaults);
      const enqueue = jest.fn();
      const repository = new TaskSnapshotRepository({enqueue} as any);
      await runTaskTrainingCommand('matched', context => {
        repository.enqueue(projection, context, {
          scheduling: {uid: 'first'}, settings:buildSettingsPayload(projection),
          mssHistory: {direction: 'forward', mss: 20},
        } as any);
      });
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'matched-operation',
        settings: expect.objectContaining({mssIntervalTable: malformed, selectedTaskName: task.name}),
      }));
      outgoing()[0].intervalDays = 10;
      await setAppSettingValue('fullAccess', true);
      expect(outgoing()).toEqual(malformed);
      await saveAppSettingsToDb();
      expect(JSON.parse(table[0].settings!)).toMatchObject({fullAccess: true, mssIntervalTable: malformed});
      expect(() => setAppSettingValue('mssIntervalTable', [])).toThrow(TypeError);
      const blocker = runTaskTrainingCommand('block', tick);
      const correction = setAppSettingValue('mssIntervalTable', custom);
      expect(outgoing()).toEqual(malformed);
      expect(getSettingsValidationDiagnostics()).toHaveLength(1);
      await Promise.all([blocker, correction]);
      expect(getSettingsValidationDiagnostics()).toEqual([]);
      expect(outgoing()).toEqual(custom);
      await saveAppSettingsToDb();
      expect(JSON.parse(table[0].settings!).mssIntervalTable).toEqual(custom);
    });

    test('explicit replacement discards prior invalid JSON and normalizes invalid import', async () => {
      await reload({mssIntervalTable: malformed});
      const saved = await applyAndReadSavedSettings({mssIntervalTable: null});
      expect(saved.mssIntervalTable).toEqual(defaults);
      expect(outgoing()).toEqual(defaults);
      expect(getSettingsValidationDiagnostics()).toEqual([]);
    });

    test('reconciliation restores invalid JSON and diagnostics alongside runtime defaults', async () => {
      await setAppSettingValue('mssIntervalTable', custom);
      mockPersistedSettingsSnapshot({...confirmedTaskState(), mssIntervalTable: null});
      await runTaskTrainingCommand('unknown-write', () => ({status: 'unknown', error: new Error('lost response')}));
      await readSnapshot();
      await runTaskTrainingCommand('after-recovery', () => undefined);
      expect(published).toHaveBeenCalledTimes(1);
      expect(read()).toEqual(defaults);
      expect(outgoing()).toBeNull();
      expect(getSettingsValidationDiagnostics()).toHaveLength(1);
    });

    test('blur preserves invalid JSON until an edit, even when edited back to default', async () => {
      mockPersistedSettingsSnapshot({mssIntervalTable: null});
      let view!: TestRenderer.ReactTestRenderer;
      await act(async () => {
        view = TestRenderer.create(React.createElement(Settings, {}));
      });
      await act(async () => { await readSnapshot(); });
      const input = () => view.root.findAllByProps({dense: true})[0].props;
      const blur = async () => {
        await act(async () => {
          input().onBlur();
          await runTaskTrainingCommand('after-blur', () => undefined);
        });
      };
      await blur();
      expect(outgoing()).toBeNull();
      expect(getSettingsValidationDiagnostics()).toHaveLength(1);
      act(() => { input().onChangeText('2'); });
      act(() => { input().onChangeText('1'); });
      await blur();
      expect(outgoing()).toEqual(defaults);
      expect(getSettingsValidationDiagnostics()).toEqual([]);
      act(() => view.unmount());
    });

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
      const blocker = runTaskTrainingCommand('blocker', tick);
      const input = custom.map(row => ({...row}));
      const pending = setAppSettingValue('mssIntervalTable', input);
      input[0].intervalDays = 3;
      input.pop();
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
      await saveAppSettingsToDb();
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
      const manager = new TaskManager(
        new AppContextStore(),
        new TaskSnapshotRepository({} as any),
      );
    const legacyTask = {...task,maxFreshItemCount:2};
    mockPersistedSettingsSnapshot({...confirmedTaskState([legacyTask], task.name, true), asrModelType, openAiApiKey: 'stored'});
    const pending = runTaskTrainingCommand('startup', context => manager.load(context, true));
    await readSnapshot();
    const snapshot = await pending;
    expect(snapshot.taskList[0]).not.toHaveProperty('maxFreshItemCount');
    expect(buildSettingsPayload(snapshot).taskList[0]).not.toHaveProperty('maxFreshItemCount');
    expect(snapshot.phraseSchedulingRevision).toBe(1);
    expect(snapshot.phraseScheduling.a).toEqual({uid:'a',topic:'t',dfcltF:4,dfcltR:4,mssF:null,mssR:null,
      tsf:0,tsr:0,intf:0,intr:0});
    expect(snapshot.reverseMode).toBe(true);
    expect(snapshot.selectedTaskName).toBe(task.name);
    expect(getAppSettingValue('asrModelType')).toBe(asrModelType);
    expect(getAppSettingValue('openAiApiKey')).toBe('stored');
    expect(queries).toHaveLength(1);
  });

  test('rejects direct task changes', () => {
    expect(() => setAppSettingValue('reverseMode', true)).toThrow(
      'queue-owned state API',
    );
    expect(() => setAppSettingValue('taskList', [])).toThrow(
      'queue-owned state API',
    );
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

  test('clears waiting training work before releasing the settings slot', async () => {
    const blocker = runTaskTrainingCommand('block', tick);
    const saving = saveAppSettingsToDb(clearPendingTrainingCommands);
    const training = jest.fn();
    await Promise.all([
      blocker,
      saving,
      expect(
        runTaskTrainingCommand('training', training, undefined, 'training'),
      ).rejects.toThrow('cleared'),
    ]);
    expect(training).not.toHaveBeenCalled();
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
    await save;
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
    expect(published).toHaveBeenCalledWith([{...task, indf: 1}], task.name, expect.any(Number), false);
    await write;
      expect(JSON.parse(String(table[0].settings))).toMatchObject({
        fullAccess: true,
      });
    expect(queries.every(q => q.settled)).toBe(true);
      expect(published).toHaveBeenCalledTimes(2);
  });
});
