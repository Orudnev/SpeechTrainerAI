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
  getAppSettingValue,
  publishTaskSettings,
  runTaskTrainingCommand,
  setAppSettingValue,
} from '../src/db/settings';
import {
  saveTaskCursorProjectionToDb,
  saveTaskSettingsProjectionToDb,
  TaskCursorPersistenceOutcomeUnknownError,
} from '../src/db/settings';
import {advanceTaskCursorIfActive, LearnTask} from '../src/helpers/getNextItemUid';

type Query = {
  sql: string;
  params: unknown[];
  success?: (transaction: any, result: unknown) => void;
};
type TransactionControl = {resolve: () => void; reject: (error: unknown) => void};
const db = (require('../src/db/speechDb') as any).__mockDb;

const task: LearnTask = {
  name: 'Cursor task', selectedTopics: [], plannedDayItemCount: 2, maxFreshItemCount: 2,
  itemUids: ['first', 'second'], indf: 0, indr: 0,
};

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
    await runTaskTrainingCommand('test-seed-task-settings', context => {
      publishTaskSettings([{...task}], task.name, context);
    });
  });

  test('aborts the transaction before inserting a projected cursor when cancelled during DELETE', async () => {
    let cancelled = false;
    const projected = [{...task, indf: 1}];
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb(projected, () => cancelled, context));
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
      saveTaskCursorProjectionToDb,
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
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb(projected, () => cancelled, context));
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
    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb([{...task, indf: 1}], () => false, context));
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
    await expect(saveTaskCursorProjectionToDb([{...task, indf: 1}], () => false, undefined as never))
      .rejects.toThrow('active TrainingCommandQueue context');
    expect(() => setAppSettingValue('taskList', [{...task, indf: 1}]))
      .toThrow('can only be published from a TrainingCommandQueue command');
    expect(queries).toHaveLength(0);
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
    queries[1].success?.(tx, {});
    control.resolve();
    await replacement;
    expect(getAppSettingValue<LearnTask[]>('taskList')[0].indf).toBe(1);
    expect(getAppSettingValue<string>('selectedTaskName')).toBe('Cursor task');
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
      expect(JSON.parse(String(rollbackInsert.params[0])).taskList[0].indf).toBe(0);
      rollbackInsert.success?.(transaction, {});
      return Promise.resolve();
    });

    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb([{...task, indf: 1}], () => cancelled, context));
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

    const saving = runTaskTrainingCommand('test-cursor-write', context => saveTaskCursorProjectionToDb([{...task, indf: 1}], () => cancelled, context));
    await new Promise<void>(resolve => setImmediate(resolve));
    firstQueries[0].success?.(firstTransaction, {});
    firstQueries[1].success?.(firstTransaction, {});
    cancelled = true;
    control.resolve();

    await expect(saving).rejects.toBeInstanceOf(TaskCursorPersistenceOutcomeUnknownError);
  });
});
