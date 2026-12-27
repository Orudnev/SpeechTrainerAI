import {afterEach, beforeEach, expect, jest, test} from '@jest/globals';

// Keep the installed driver's Promise wrappers and its per-database queue.
jest.mock('react-native', () => ({
  NativeModules: {SQLite: {open: jest.fn(), backgroundExecuteSqlBatch: jest.fn()}},
}));

type Reply = {type: 'success' | 'error'; result: Record<string, unknown>};
type Batch = {executes: {sql: string}[]};
type Bridge = {
  open: jest.Mock<(options: unknown, success: () => void, error: (reason: Error) => void) => void>;
  backgroundExecuteSqlBatch: jest.Mock<(batch: Batch, finish: (results: Reply[]) => void) => void>;
};
let bridge: Bridge;
let speech: typeof import('../src/db/speechDb');
let settings: typeof import('../src/db/settings');
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const ok: Reply = {type: 'success', result: {}};
const failure: Reply = {type: 'error', result: {message: 'SQL failed'}};
const deadline = 60_000;

beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers({doNotFake: ['setImmediate']});
  bridge = require('react-native').NativeModules.SQLite;
  speech = require('../src/db/speechDb');
  settings = require('../src/db/settings');
});

afterEach(() => { jest.useRealTimers(); });

async function open() {
  const pending = speech.openSpeechDb();
  bridge.open.mock.calls[0][1]();
  return pending;
}

test('no driver call is allowed before runtime registration', async () => {
  jest.resetModules();
  const isolated: typeof speech = require('../src/db/speechDb');
  const native: Bridge = require('react-native').NativeModules.SQLite;
  await expect(isolated.openSpeechDb()).rejects.toThrow('SQLite runtime is not registered');
  expect(native.open).not.toHaveBeenCalled();
});

test('parallel opens share one native callback, not the early driver handle', async () => {
  const first = speech.openSpeechDb();
  const second = speech.openSpeechDb();
  const ready = jest.fn();
  void first.then(ready);
  expect(first).toBe(second);
  expect(bridge.open).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(deadline - 1);
  expect(ready).not.toHaveBeenCalled();
  bridge.open.mock.calls[0][1]();
  const handle = await first;
  expect(await second).toBe(handle);
  expect(await speech.openSpeechDb()).toBe(handle);
  await jest.advanceTimersByTimeAsync(deadline);
  expect(settings.getTaskTrainingFatalState()).toBeNull();
  expect(bridge.open).toHaveBeenCalledTimes(1);
});

test('open error clears the shared wait and allows an explicit new attempt', async () => {
  const pending = speech.openSpeechDb();
  const error = new Error('cannot open');
  bridge.open.mock.calls[0][2](error);
  // 6.0.1 normalizes native open errors before calling the app's error handler.
  await expect(pending).rejects.toThrow('Could not open database');
  await jest.advanceTimersByTimeAsync(deadline);
  expect(settings.getTaskTrainingFatalState()).toBeNull();
  expect(bridge.open).toHaveBeenCalledTimes(1);
  const retry = speech.openSpeechDb();
  bridge.open.mock.calls[1][1]();
  await expect(retry).resolves.toHaveProperty('executeSql');
});

test('missing open callback stops startup and FIFO; late success cannot cache a usable handle', async () => {
  const publish = jest.fn();
  const waiting = jest.fn();
  const startup = settings.runTaskTrainingCommand('startup', async () => {
    await speech.initSpeechDb();
    publish();
  }).catch(error => error);
  const queued = settings.runTaskTrainingCommand('queued', waiting).catch(error => error);
  await jest.advanceTimersByTimeAsync(deadline);
  const error = await startup;
  expect(error).toMatchObject({operation: 'openDatabase', requiresFatalShutdown: true});
  expect(settings.getTaskTrainingFatalState()?.reason).toBe(error);
  expect(await queued).toBe(error);
  bridge.open.mock.calls[0][1]();
  await tick();
  await expect(speech.openSpeechDb()).rejects.toBe(error);
  await expect(settings.runTaskTrainingCommand('later', waiting)).rejects.toBe(error);
  expect(bridge.open).toHaveBeenCalledTimes(1);
  expect(bridge.backgroundExecuteSqlBatch).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(waiting).not.toHaveBeenCalled();
  expect(settings.getTaskTrainingReconciliationDiagnostics()).toEqual([]);
});

test('ordinary SQL errors stay nonfatal and a subsequent result is returned unchanged', async () => {
  const db = await open();
  const failed = db.executeSql('invalid SQL');
  await tick();
  bridge.backgroundExecuteSqlBatch.mock.calls[0][1]([ok, failure]);
  await expect(failed).rejects.toMatchObject({message: 'SQL failed'});
  const success = db.executeSql('SELECT 42 AS n');
  await tick();
  bridge.backgroundExecuteSqlBatch.mock.calls[1][1]([ok, {type: 'success', result: {rows: [{n: 42}]}}]);
  const [result] = await success;
  expect(result.rows.item(0)).toEqual({n: 42});
  await jest.advanceTimersByTimeAsync(deadline);
  expect(settings.getTaskTrainingFatalState()).toBeNull();
});

test.each([ok, failure])('timeout ignores late SQL $type and blocks retained handles', async reply => {
  const db = await open();
  const published = jest.fn();
  const listener = jest.fn();
  settings.subscribeTaskTrainingFatalState(listener);
  const active = settings.runTaskTrainingCommand('write', async () => {
    await db.executeSql('UPDATE phrases SET cntf=1');
    published();
  }).catch(error => error);
  await tick();
  const finish = bridge.backgroundExecuteSqlBatch.mock.calls[0][1];
  await jest.advanceTimersByTimeAsync(deadline - 1);
  expect(listener).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  const error = await active;
  expect(error).toMatchObject({operation: 'executeSql', requiresFatalShutdown: true});
  finish([ok, reply]);
  await tick();
  expect(published).not.toHaveBeenCalled();
  expect(listener).toHaveBeenCalledTimes(1);
  expect(settings.getTaskTrainingFatalState()?.reason).toBe(error);
  expect(() => db.executeSql('SELECT 1')).toThrow(error);
  expect(() => db.transaction(() => undefined)).toThrow(error);
  await expect(speech.openSpeechDb()).rejects.toBe(error);
  expect(bridge.backgroundExecuteSqlBatch).toHaveBeenCalledTimes(1);
  expect(settings.getTaskTrainingReconciliationDiagnostics()).toEqual([]);
});

test('one timeout rejects all pending SQL including work still in the driver queue', async () => {
  const db = await open();
  const listener = jest.fn();
  settings.subscribeTaskTrainingFatalState(listener);
  const first = db.executeSql('SELECT 1').catch(error => error);
  await tick();
  await jest.advanceTimersByTimeAsync(1000);
  const second = db.executeSql('SELECT 2').catch(error => error);
  await tick();
  expect(bridge.backgroundExecuteSqlBatch).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(deadline - 1000);
  expect(await second).toBe(await first);
  expect(await first).toBe(settings.getTaskTrainingFatalState()?.reason);
  await jest.advanceTimersByTimeAsync(deadline);
  expect(listener).toHaveBeenCalledTimes(1);
});

test('standalone SQL expires while waiting behind a native transaction', async () => {
  const db = await open();
  db.transaction(() => undefined);
  await tick();
  const blocked = db.executeSql('SELECT 42').catch(error => error);
  await jest.advanceTimersByTimeAsync(deadline);
  expect(await blocked).toMatchObject({operation: 'executeSql', kind: 'callback-timeout'});
  expect(bridge.backgroundExecuteSqlBatch).toHaveBeenCalledTimes(1);
  expect(bridge.backgroundExecuteSqlBatch.mock.calls[0][0].executes.map(s => s.sql)).toEqual(['BEGIN']);
});

test('SQL timeout cancels active recovery and a late SELECT cannot publish or restart recovery', async () => {
  await open();
  const published = jest.fn();
  settings.registerTaskRecoveryPublisher(published);
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  bridge.backgroundExecuteSqlBatch.mockImplementation(({executes}, finish) => {
    if (executes.length === 1 && executes[0].sql === 'PRAGMA user_version;') {
      finish([{type: 'success', result: {rows: [{user_version: 2}]}}]);
    } else if (executes.some(statement => statement.sql.includes('SELECT rowid, settings'))) {
      started();
    } else {
      throw new Error(`Unexpected SQL during recovery test: ${executes.map(statement => statement.sql).join(' | ')}`);
    }
  });
  await settings.runTaskTrainingCommand('unknown', () => ({status: 'unknown', error: new Error()}));
  const waiting = jest.fn();
  const queued = settings.runTaskTrainingCommand('blocked', waiting).catch(error => error);
  await reading;
  const calls = bridge.backgroundExecuteSqlBatch.mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[1][0].executes[0].sql).toContain('SELECT rowid, settings');
  await jest.advanceTimersByTimeAsync(deadline);
  const error = await queued;
  expect(error).toMatchObject({operation: 'executeSql'});
  expect(settings.getTaskTrainingReconciliationDiagnostics()).toMatchObject([{state: 'cancelled'}]);
  calls[1][1]([ok, {type: 'success', result: {rows: [{rowid: 1}, {rowid: 2}]}}]);
  await tick();
  await expect(settings.retryTaskTrainingReconciliation()).rejects.toBe(error);
  expect(waiting).not.toHaveBeenCalled();
  expect(published).not.toHaveBeenCalled();
  expect(calls).toHaveLength(2);
});

test.each(['rollback-outcome-unknown', 'callback-timeout'])('Matched %s shuts down the same runtime', async kind => {
  await open();
  const publish = jest.fn();
  const saving = settings.runTaskTrainingCommand('matched', async () => {
    await speech.persistMatchedOperationTransaction(
      {uid: 'a', topic: 't', q: 'q', a: 'a'},
      {},
      {},
      {answeredAt: 1, direction: 'forward', difficulty: 4, mss: 5,
        hintedWordCount: 0, totalWordCount: 1, fullPhraseHint: false},
    );
    publish();
  }).catch(error => error);
  await tick();
  await tick();
  const calls = bridge.backgroundExecuteSqlBatch.mock.calls;
  expect(calls[0][0].executes.map(s => s.sql)).toEqual(['BEGIN', 'SELECT 1']);
  if (kind === 'callback-timeout') {
    await jest.advanceTimersByTimeAsync(deadline);
    calls[0][1]([ok, ok]);
    expect(calls[1][0].executes[0].sql).toContain('SELECT RAISE');
  } else {
    calls[0][1]([ok, ok]);
    expect(calls[1][0].executes[0].sql).toContain('UPDATE phrases');
  }
  calls[1][1]([failure]);
  expect(calls[2][0].executes[0].sql).toBe('ROLLBACK');
  calls[2][1]([kind === 'callback-timeout' ? ok : failure]);
  const error = await saving;
  expect(error).toBeInstanceOf(speech.SqliteTransactionFatalError);
  expect(error.kind).toBe(kind);
  expect(settings.getTaskTrainingFatalState()?.reason).toBe(error);
  expect(publish).not.toHaveBeenCalled();
  expect(settings.getTaskTrainingReconciliationDiagnostics()).toEqual([]);
});
