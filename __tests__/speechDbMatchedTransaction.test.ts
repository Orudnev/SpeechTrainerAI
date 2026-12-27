import {beforeEach, describe, expect, it, jest} from '@jest/globals';
import {NativeModules} from 'react-native';
import {
  openSpeechDb,
  persistMatchedOperationTransaction,
  MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS,
} from '../src/db/speechDb';
import {AppContextStore} from '../src/application/AppContext';
import {TaskSnapshotRepository} from '../src/application/TaskSnapshotRepository';
import {PersistenceCoordinator} from '../src/application/PersistenceCoordinator';
import type {TaskTrainingPersistencePayload} from '../src/application/TaskTrainingPersistencePayload';
import {writeTaskTrainingPersistencePayload} from '../src/db/taskTrainingPersistenceWriter';
import {TaskManager} from '../src/application/TaskManager';
import {TrainingController} from '../src/application/TrainingController';
import {MatchedOperationUseCase} from '../src/application/MatchedOperationUseCase';
import {
  enterTaskTrainingFatalState,
  getAppSettingValue,
  runTaskTrainingCommand,
  setAppSettingValue,
} from '../src/db/settings';

// Exercise the installed driver's Promise wrappers, batch scheduling and
// transaction callbacks. Only the native bridge is replaced.
jest.mock('react-native', () => ({
  NativeModules: {SQLite: {
    open: (_options: unknown, success: () => void) => success(),
    backgroundExecuteSqlBatch: jest.fn(),
  }},
}));

type Statement = {sql: string; params: (string | number)[]};
type Response = {
  type: 'success' | 'error';
  result: {
    rowsAffected?: number;
    insertId?: number;
    rows?: unknown[];
    message?: string;
  };
};
type Batch = {executes: Statement[]; finish: (responses: Response[]) => void};
const ok = (result: Response['result'] = {}): Response => ({type: 'success', result});
const failure: Response = {type: 'error', result: {message: 'statement failed'}};
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const batches: Batch[] = [];
let started: Promise<void>;
let signalStart: () => void;
const update = 'UPDATE phrases';
const history = 'INSERT INTO mssHistory';
const insert = 'INSERT INTO appSettings';
const cleanup = 'DELETE FROM appSettings WHERE rowid <> ?;';
const verification = 'SELECT rowid, settings FROM appSettings LIMIT 2;';
const effects = [update, history, insert, cleanup];
const testMssHistory = {
  answeredAt: 10,
  direction: 'forward' as const,
  difficulty: 4 as const,
  mss: 10,
  hintedWordCount: 0,
  totalWordCount: 1,
  fullPhraseHint: false,
};
const item = {uid: 'phrase-a', topic: 'topic', q: 'question', a: 'answer'};
const result = {cntf: 1, cntr: 0, df: 10, dr: 0, dwf: 10, dwr: 0, tsf: 10, tsr: 0,
  correctf: 1, correctr: 0, streakf: 1, streakr: 0, intf: 60000, intr: 0};

function take(...sql: string[]) {
  expect(batches).toHaveLength(1);
  const batch = batches.shift()!;
  expect(batch.executes).toHaveLength(sql.length);
  sql.forEach((prefix, index) => expect(batch.executes[index].sql).toContain(prefix));
  return batch;
}

async function begin() {
  await started;
  take('BEGIN', 'SELECT 1').finish([ok(), ok()]);
}

function matched() {
  const app = new AppContextStore();
  const task = {name: 'Practice', itemUids: [item.uid, 'phrase-b'], selectedTopics: ['topic'],
    plannedDayItemCount: 2, maxFreshItemCount: 1, indf: 0, indr: 0};
  app.publishTaskSnapshot({
    taskList: [task],
    selectedTaskName: task.name,
    phraseUid: item.uid, revision: 1, commandGeneration: 1, reverseMode: false});
  const published = jest.fn();
  app.subscribeTask(published);
  const write = jest.fn(writeTaskTrainingPersistencePayload);
  const persistence =
    new PersistenceCoordinator<TaskTrainingPersistencePayload>({
      write,
      retryDelayMs: 0,
      onFatal: enterTaskTrainingFatalState,
    });
  const enqueue = jest.spyOn(persistence, 'enqueue');
  const manager = new TaskManager(app, new TaskSnapshotRepository(persistence));
  const controller = new TrainingController(manager, app, {run: runTaskTrainingCommand});
  const saving = new MatchedOperationUseCase(manager, controller).execute({
    phraseUid: item.uid, item, currentAnswer: 'answer', listeningStartedAt: 10,
    direction: 'forward', difficultyAtAnswer: 4,
    hints: {hintedWordCount: 0, totalWordCount: 1, fullPhraseHint: false},
    resetStreakOnError: false, asrIdentity: null,
  });
  const completion = () => {
    const receipt = enqueue.mock.results[0];
    if (receipt.type !== 'return') {
      throw new Error('Expected enqueue acceptance');
    }
    return receipt.value.completion;
  };
  return {saving, app, published, write, enqueue, completion};
}

function finishEffects() {
  take(update).finish([ok({rowsAffected: 1})]);
  take(history).finish([ok({rowsAffected: 1})]);
  const candidate = take(insert);
  const settings = candidate.executes[0].params[0];
  candidate.finish([ok({rowsAffected: 1, insertId: 73})]);
  take(cleanup).finish([ok({rowsAffected: 0})]);
  take(verification).finish([ok({rows: [{rowid: 73, settings}]})]);
  return JSON.parse(String(settings));
}

describe('persistMatchedOperationTransaction', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    started = new Promise(resolve => { signalStart = resolve; });
    expect(batches).toHaveLength(0);
    NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
      ({executes}: Pick<Batch, 'executes'>, finish: Batch['finish']) => {
        batches.push({executes, finish});
        if (executes[0].sql === 'BEGIN') signalStart();
      },
    );
    const db = await openSpeechDb();
    if (!jest.isMockFunction(db.transaction)) jest.spyOn(db, 'transaction');
  });

  it('writes phrase stats, history, and settings through one SQLite transaction', async () => {
    const db = await openSpeechDb();
    const done = jest.fn();
    const saving = persistMatchedOperationTransaction(item, result, {taskList: [{name: 'Practice', indf: 1}]}, testMssHistory);
    void saving.then(done);
    await begin();
    expect(db.transaction).toHaveBeenCalledTimes(1);
    take(update).finish([ok({rowsAffected: 1})]);
    take(history).finish([ok({rowsAffected: 1, insertId: 6})]);
    const candidate = take(insert);
    expect(candidate.executes[0].params[0]).toContain('Practice');
    expect(batches).toHaveLength(0);
    candidate.finish([ok({rowsAffected: 1, insertId: 73})]);
    const deletion = take(cleanup);
    expect(deletion.executes[0]).toMatchObject({sql: cleanup, params: [73]});
    deletion.finish([ok({rowsAffected: 2})]);
    const check = take(verification);
    expect(batches).toHaveLength(0);
    check.finish([ok({rows: [{rowid: 73, settings: candidate.executes[0].params[0]}]})]);
    const commit = take('COMMIT');
    await tick();
    expect(done).not.toHaveBeenCalled();
    commit.finish([ok()]);
    await expect(saving).resolves.toEqual({status: 'committed'});
  });

  it.each(effects)(
    'retries the identical payload after rollback at %s without repeating publication',
    async failAt => {
      const db = await openSpeechDb();
      const {app, published, saving, write, enqueue, completion} = matched();
      await expect(saving).resolves.toMatchObject({status: 'committed'});
      const snapshot = app.getTaskSnapshot();
      expect(snapshot?.phraseUid).toBe('phrase-b');
      await begin();
      for (const sql of effects) {
        const batch = take(sql);
        if (sql === failAt) {
          batch.finish([failure]);
          break;
        }
        batch.finish([ok({rowsAffected: 1, insertId: 73})]);
      }
      const rollback = take('ROLLBACK');
      started = new Promise(resolve => {
        signalStart = resolve;
      });
      rollback.finish([ok()]);
      await begin();
      finishEffects();
      take('COMMIT').finish([ok()]);
      await completion();
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(write.mock.calls[0][0]).toBe(write.mock.calls[1][0]);
      expect(app.getTaskSnapshot()).toBe(snapshot);
      expect(published).toHaveBeenCalledTimes(1);
    },
  );

  it.each([{rowsAffected: 1}, {insertId: 0, rowsAffected: 1}, {insertId: 73, rowsAffected: 0},
    {insertId: Number.MAX_SAFE_INTEGER + 1, rowsAffected: 1}])('rejects invalid candidate metadata %j without DELETE', async metadata => {
    const saving = persistMatchedOperationTransaction(item, result, {}, testMssHistory);
    await begin();
    take(update).finish([ok({rowsAffected: 1})]);
    take(history).finish([ok({rowsAffected: 1})]);
    take(insert).finish([ok(metadata)]);
    take('SELECT RAISE').finish([failure]);
    take('ROLLBACK').finish([ok()]);
    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  it('does not send writes in the failed BEGIN batch', async () => {
    const saving = persistMatchedOperationTransaction(item, result, {}, testMssHistory);
    await started;
    take('BEGIN', 'SELECT 1').finish([failure, ok()]);
    take('ROLLBACK').finish([ok()]);
    await expect(saving).resolves.toMatchObject({status: 'not-committed'});
  });

  it('publishes and releases the command before COMMIT', async () => {
    const original = getAppSettingValue('mssIntervalTable');
    const updated = original.map(row => ({...row, intervalDays: row.intervalDays + 1}));
    const setting = setAppSettingValue('mssIntervalTable', updated);
    const {app, published, saving, completion} = matched();
    const restore = setAppSettingValue('mssIntervalTable', original);
    const waiting = jest.fn();
    const queued = runTaskTrainingCommand('after-matched', waiting);
    await setting;
    await begin();
    expect(finishEffects().mssIntervalTable).toEqual(updated);
    const commit = take('COMMIT');
    await expect(saving).resolves.toMatchObject({status: 'committed'});
    await restore;
    await queued;
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(published).toHaveBeenCalledTimes(1);
    expect(app.getTaskSnapshot()).toMatchObject({phraseUid: 'phrase-b', taskList: [{indf: 1}]});
    commit.finish([ok()]);
    await completion();
  });

  it('enters fatal shutdown when ROLLBACK fails after a statement error', async () => {
    const saving = persistMatchedOperationTransaction(item, result, {taskList: []}, testMssHistory);
    await begin();
    take(update).finish([failure]);
    take('ROLLBACK').finish([{type: 'error', result: {message: 'rollback I/O error'}}]);
    await expect(saving).rejects.toMatchObject({
      name: 'SqliteTransactionFatalError',
      kind: 'rollback-outcome-unknown',
    });
  });


  it('times out if the transaction never leaves the driver queue', async () => {
    jest.useFakeTimers({doNotFake: ['setImmediate']});
    const db = await openSpeechDb();
    const transaction = jest.spyOn(db, 'transaction').mockImplementation(() => undefined as any);
    try {
      const saving = persistMatchedOperationTransaction(item, result, {taskList: []}, testMssHistory);
      await tick();
      expect(transaction).toHaveBeenCalledTimes(1);
      const timeout = expect(saving).rejects.toMatchObject({
        name: 'SqliteTransactionFatalError',
        kind: 'callback-timeout',
      });
      await jest.advanceTimersByTimeAsync(MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS);
      await timeout;
    } finally {
      transaction.mockRestore();
      jest.useRealTimers();
    }
  });

  it('fails closed when the COMMIT callback is missing, even if it arrives late as success', async () => {
    jest.useFakeTimers({doNotFake: ['setImmediate']});
    try {
      const saving = persistMatchedOperationTransaction(item, result, {taskList: []}, testMssHistory);
      await begin();
      finishEffects();
      const commit = take('COMMIT');
      const timeout = expect(saving).rejects.toMatchObject({
        name: 'SqliteTransactionFatalError',
        kind: 'callback-timeout',
      });
      await jest.advanceTimersByTimeAsync(MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS);
      await timeout;
      // The DB may already have committed. A late success must not revive the
      // operation's Promise or permit publication in the current process.
      commit.finish([ok()]);
      await tick();
      expect(batches).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('times out a missing native callback and aborts a late callback before it can enqueue writes', async () => {
    jest.useFakeTimers({doNotFake: ['setImmediate']});
    try {
      const saving = persistMatchedOperationTransaction(item, result, {taskList: []}, testMssHistory);
      await started;
      const timeout = expect(saving).rejects.toMatchObject({
        name: 'SqliteTransactionFatalError',
        kind: 'callback-timeout',
      });
      await jest.advanceTimersByTimeAsync(MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS);
      await timeout;
      take('BEGIN', 'SELECT 1').finish([ok(), ok()]);
      take('SELECT RAISE').finish([failure]);
      take('ROLLBACK').finish([ok()]);
      expect(batches).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  // Older Node releases supported by this project lack the built-in SQLite engine.
  const sqlite: typeof import('node:sqlite') | undefined = require('process').getBuiltinModule?.('node:sqlite');
  const sqliteTest = sqlite ? it : it.skip;
  sqliteTest.each(['commit', 'UPDATE ON phrases', 'INSERT ON mssHistory', 'INSERT ON appSettings',
    'DELETE ON appSettings', 'missing insertId'])('SQLite in memory: %s', async scenario => {
    // react-native-sqlite-storage advances its transaction queue with setImmediate.
    // Ensure fake timers from neighbouring tests cannot stall that driver queue.
    jest.useRealTimers();
    const db = new sqlite!.DatabaseSync(':memory:');
    const commands: string[] = [];
    NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
      ({executes}: Pick<Batch, 'executes'>, finish: Batch['finish']) => {
        const responses = executes.map(({sql, params}) => {
          commands.push(sql);
          try {
            if (sql === 'PRAGMA user_version;' || sql === verification) {
              return ok({rows: db.prepare(sql).all()});
            }
            const {changes, lastInsertRowid} = db.prepare(sql).run(...params);
            const insertId = sql.startsWith('INSERT') && !(scenario === 'missing insertId' && sql.startsWith(insert))
              ? Number(lastInsertRowid) : undefined;
            return ok({rowsAffected: Number(changes), insertId});
          } catch (error) {
            return {type: 'error', result: {message: String(error)}};
          }
        });
        // The native bridge delivers its batch callback asynchronously.
        setTimeout(() => finish(responses), 0);
      },
    );
    try {
      // Migration behaviour is covered by speechDbMigrations.test.ts. These
      // scenarios focus on the transaction writer and therefore start from a
      // known schema without running the migration driver again.
      db.exec(`
        CREATE TABLE phrases (
          uid TEXT PRIMARY KEY, topic TEXT, q TEXT, a TEXT,
          cntf INTEGER DEFAULT 0, cntr INTEGER DEFAULT 0,
          dfcltF INTEGER NOT NULL DEFAULT 4, dfcltR INTEGER NOT NULL DEFAULT 4,
          mssF REAL NULL, mssR REAL NULL,
          df REAL DEFAULT 0, dr REAL DEFAULT 0,
          dwf REAL DEFAULT 0, dwr REAL DEFAULT 0,
          tsf INTEGER DEFAULT 0, tsr INTEGER DEFAULT 0,
          correctf INTEGER DEFAULT 0, correctr INTEGER DEFAULT 0,
          streakf INTEGER DEFAULT 0, streakr INTEGER DEFAULT 0,
          intf INTEGER DEFAULT 0, intr INTEGER DEFAULT 0
        );
        CREATE TABLE mssHistory (
          uid TEXT NOT NULL,
          answeredAt INTEGER NOT NULL,
          direction TEXT NOT NULL,
          difficulty INTEGER NOT NULL,
          mss REAL NOT NULL,
          hintedWordCount INTEGER NOT NULL,
          totalWordCount INTEGER NOT NULL,
          fullPhraseHint INTEGER NOT NULL
        );
        CREATE TABLE appSettings (settings TEXT DEFAULT NULL);
        INSERT INTO phrases(uid, topic, q, a) VALUES ('phrase-a', 'topic', 'q', 'a');
        INSERT INTO appSettings(rowid, settings) VALUES (4, 'old'), (71, 'older candidate');
      `);
      commands.length = 0;
      if (scenario.includes(' ON ')) {
        db.exec(`CREATE TEMP TRIGGER fail_statement BEFORE ${scenario}
          BEGIN SELECT RAISE(ABORT, 'injected statement failure'); END;`);
      }
      const rows = () => db.prepare('SELECT rowid, settings FROM appSettings ORDER BY rowid').all();
      const before = rows();
      const payload = {taskList: [{name: 'Practice', indf: 1}]};
      const outcome = await persistMatchedOperationTransaction(item, result, payload, testMssHistory);
      const committed = scenario === 'commit';
      expect(outcome.status).toBe(committed ? 'committed' : 'not-committed');
      expect(commands.filter(sql => sql === 'BEGIN')).toHaveLength(1);
      expect(commands[commands.length - 1]).toBe(committed ? 'COMMIT' : 'ROLLBACK');
      expect(db.prepare('SELECT cntf FROM phrases').get()).toEqual({cntf: committed ? 1 : 0});
      expect(db.prepare('SELECT uid, answeredAt, direction, difficulty, mss, hintedWordCount, totalWordCount, fullPhraseHint FROM mssHistory').all()).toEqual(committed ? [{uid: item.uid, ...testMssHistory, fullPhraseHint: 0}] : []);
      expect(rows()).toEqual(committed ? [{rowid: 72, settings: JSON.stringify(payload)}] : before);
    } finally {
      db.close();
    }
  });

  it('enters fatal shutdown on COMMIT error and rejects queued commands', async () => {
    const db = await openSpeechDb();
    const {app, published, saving, write, completion} = matched();
    await saving;
    await begin();
    finishEffects();
    take('COMMIT').finish([failure]);
    await expect(completion()).rejects.toMatchObject({
      state: {kind: 'unknown-outcome'},
    });
    const waiting = jest.fn();
    await expect(
      runTaskTrainingCommand('after-fatal', waiting),
    ).rejects.toMatchObject({kind: 'unknown-outcome'});
    expect(waiting).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(app.getTaskSnapshot()?.phraseUid).toBe('phrase-b');
    expect(published).toHaveBeenCalledTimes(1);
    await expect(openSpeechDb()).rejects.toMatchObject({
      kind: 'unknown-outcome',
    });
    expect(() => db.executeSql('SELECT 1')).toThrow();
  });

});
