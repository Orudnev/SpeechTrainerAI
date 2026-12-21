import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(
  new URL('./android-native/sqlite.core.js', import.meta.url),
  'utf8'
);

function loadSqliteCore(native) {
  const module = { exports: {} };
  const context = {
    module,
    exports: module.exports,
    require(name) {
      if (name === 'react-native') return { NativeModules: { SQLite: native } };
      throw new Error('Unexpected module: ' + name);
    },
    global: {},
    setImmediate,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    console
  };
  vm.runInNewContext(source, context, { filename: 'android-native/sqlite.core.js' });
  return module.exports;
}

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

test('quarantine aborts queued transactions, releases JS owner, and allows close', async () => {
  let closeCalls = 0;
  const native = {
    open(_args, success) { success('opened'); },
    executeAtomicTransaction(args, success) {
      success({
        requestToken: args.requestToken,
        outcome: 'not-committed',
        connection: 'quarantined',
        cause: { message: 'rollback failed' }
      });
    },
    ackAtomicTransactionStatus(_args, success) { success(true); },
    close(_args, success) {
      closeCalls++;
      success(null, 'closed');
    }
  };

  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'quarantine-test.db' }, () => {}, error => {
    throw new Error(String(error));
  });
  await tick();

  let activeError = null;
  let queuedError = null;
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['x'] }],
    error => { activeError = error; });
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['y'] }],
    error => { queuedError = error; });
  await tick();

  assert.match(String(activeError), /rollback failed/);
  assert.ok(queuedError, 'queued transaction must be rejected');
  assert.equal(db.openDBs[db.dbname], 'QUARANTINED');

  let closeError = null;
  db.close(() => {}, error => { closeError = error; });
  assert.equal(closeCalls, 1, 'native close must be admitted after terminal quarantine');
  assert.equal(closeError, null);
});

test('confirmed COMMIT is reported as success even when connection is quarantined', async () => {
  const native = {
    open(_args, success) { success('opened'); },
    executeAtomicTransaction(args, success) {
      success({
        requestToken: args.requestToken,
        outcome: 'committed',
        connection: 'quarantined',
        cause: { message: 'post-COMMIT autocommit probe failed' }
      });
    },
    ackAtomicTransactionStatus(_args, success) { success(true); },
    close(_args, success) { success(null, 'closed'); }
  };

  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'committed-quarantine-test.db' }, () => {}, error => {
    throw new Error(String(error));
  });
  await tick();

  let successResult = null;
  let failure = null;
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['x'] }],
    error => { failure = error; },
    result => { successResult = result; });
  await tick();

  assert.equal(failure, null);
  assert.equal(successResult.outcome, 'committed');
  assert.equal(db.openDBs[db.dbname], 'QUARANTINED');
});

test('failed native close preserves the quarantined handle for retry', async () => {
  let closeAttempts = 0;
  const native = {
    open(_args, success) { success('opened'); },
    close(_args, success, error) {
      closeAttempts++;
      if (closeAttempts === 1) error(null, 'native dispose failed');
      else success(null, 'closed');
    }
  };
  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'close-retry-test.db' }, () => {}, error => {
    throw new Error(String(error));
  });
  await tick();

  let firstError = null;
  db.close(() => {}, error => { firstError = error; });
  await tick();
  assert.match(String(firstError), /native dispose failed/);
  assert.equal(db.openDBs[db.dbname], 'QUARANTINED');
  assert.ok(db.dbname in db.openDBs, 'failed close must retain the handle for retry');

  let secondError = null;
  db.close(() => {}, error => { secondError = error; });
  await tick();
  assert.equal(secondError, null);
  assert.equal(closeAttempts, 2);
  assert.equal(db.dbname in db.openDBs, false, 'successful retry removes the handle');
});

test('one throwing queued rejection callback does not prevent rejecting later entries', async () => {
  const native = {
    open(_args, success) { success('opened'); },
    executeAtomicTransaction(args, success) {
      success({
        requestToken: args.requestToken,
        outcome: 'not-committed',
        connection: 'quarantined',
        cause: { message: 'rollback failed' }
      });
    },
    ackAtomicTransactionStatus(_args, success) { success(true); }
  };
  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'callback-isolation-test.db' }, () => {}, () => {});
  await tick();

  let laterCallbackCalled = false;
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['active'] }], () => {});
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['throws'] }], () => {
    throw new Error('consumer callback failed');
  });
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['later'] }], () => {
    laterCallbackCalled = true;
  });
  await tick();

  assert.equal(laterCallbackCalled, true);
  assert.equal(db.openDBs[db.dbname], 'QUARANTINED');
});

test('native quarantine admission error quarantines JS state and aborts queued work', async () => {
  const native = {
    open(_args, success) { success('opened'); },
    executeAtomicTransaction(_args, _success, error) {
      error('Database is quarantined; close it before reuse');
    }
  };
  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'native-quarantine-admission-test.db' }, () => {}, () => {});
  await tick();

  let queuedRejected = false;
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['active'] }], () => {});
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['queued'] }], () => {
    queuedRejected = true;
  });
  await tick();

  assert.equal(db.openDBs[db.dbname], 'QUARANTINED');
  assert.equal(queuedRejected, true);
});

test('legacy batch bridge failure quarantines connection and releases the active queue', async () => {
  const native = {
    open(_args, success) { success('opened'); },
    backgroundExecuteSqlBatch(_args, _success, error) {
      setImmediate(() => error('native batch bridge failure'));
    }
  };
  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'legacy-batch-failure-test.db' }, () => {}, () => {});
  await tick();

  let activeError = null;
  let queuedError = null;
  db.transaction(tx => {
    tx.executeSql('INSERT INTO records(value) VALUES (?)', ['active']);
  }, error => { activeError = error; });
  db.transaction(tx => {
    tx.executeSql('INSERT INTO records(value) VALUES (?)', ['queued']);
  }, error => { queuedError = error; });

  await tick();
  await tick();
  assert.match(String(activeError), /native batch bridge failure/);
  assert.ok(queuedError, 'queued legacy transaction must be rejected');
  assert.equal(db.openDBs[db.dbname], 'QUARANTINED');
});

test('close refuses to overtake a transaction queued before its next-tick start', async () => {
  let closeCalls = 0;
  const native = {
    open(_args, success) { success('opened'); },
    executeAtomicTransaction(args, success) {
      success({ requestToken: args.requestToken, outcome: 'committed', connection: 'reusable' });
    },
    ackAtomicTransactionStatus(_args, success) { success(true); },
    close(_args, success) { closeCalls++; success(null, 'closed'); }
  };
  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'close-pending-transaction-test.db' }, () => {}, () => {});
  await tick();

  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['queued'] }], () => {});
  let closeError = null;
  db.close(() => {}, error => { closeError = error; });
  assert.match(String(closeError), /active or pending/);
  assert.equal(closeCalls, 0);
  await tick();
});

test('CLOSING state blocks new atomic work until native close completes', async () => {
  let finishClose;
  let atomicCalls = 0;
  const native = {
    open(_args, success) { success('opened'); },
    executeAtomicTransaction() { atomicCalls++; },
    close(_args, success) { finishClose = success; }
  };
  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'close-admission-test.db' }, () => {}, () => {});
  await tick();

  db.close(() => {}, () => {});
  assert.equal(db.openDBs[db.dbname], 'CLOSING');

  let transactionError = null;
  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['must-not-run'] }],
    error => { transactionError = error; });
  assert.match(String(transactionError), /not open/);
  assert.equal(atomicCalls, 0);

  finishClose(null, 'closed');
  assert.equal(db.dbname in db.openDBs, false);
});

test('reopen attempts cannot erase CLOSING or QUARANTINED JS state', async () => {
  let finishClose;
  const native = {
    open(_args, success) { success('opened'); },
    executeAtomicTransaction(args, success) {
      success({
        requestToken: args.requestToken,
        outcome: 'not-committed',
        connection: 'quarantined',
        cause: { message: 'rollback failed' }
      });
    },
    ackAtomicTransactionStatus(_args, success) { success(true); },
    close(_args, success) { finishClose = success; }
  };
  const sqlite = loadSqliteCore(native);
  const db = new sqlite.SQLitePlugin({ name: 'reopen-state-guard-test.db' }, () => {}, () => {});
  await tick();

  db.atomicTransaction([{ sql: 'INSERT INTO records(value) VALUES (?)', params: ['x'] }], () => {});
  await tick();
  assert.equal(db.openDBs[db.dbname], 'QUARANTINED');

  let quarantineOpenError = null;
  new sqlite.SQLitePlugin({ name: db.dbname }, () => {}, error => { quarantineOpenError = error; });
  assert.match(String(quarantineOpenError), /quarantined/);
  assert.equal(db.openDBs[db.dbname], 'QUARANTINED');

  db.close(() => {}, () => {});
  assert.equal(db.openDBs[db.dbname], 'CLOSING');

  let closingOpenError = null;
  new sqlite.SQLitePlugin({ name: db.dbname }, () => {}, error => { closingOpenError = error; });
  assert.match(String(closingOpenError), /closing/);
  assert.equal(db.openDBs[db.dbname], 'CLOSING');

  finishClose(null, 'closed');
  assert.equal(db.dbname in db.openDBs, false);
});

test('close does not overtake an open request that has not completed', async () => {
  let finishOpen;
  let closeCalls = 0;
  const native = {
    open(_args, success) { finishOpen = success; },
    close(_args, success) { closeCalls++; success(null, 'closed'); }
  };
  const sqlite = loadSqliteCore(native);
  let openError = null;
  const db = new sqlite.SQLitePlugin({ name: 'open-close-race-test.db' }, () => {}, error => {
    openError = error;
  });

  let closeError = null;
  db.close(() => {}, error => { closeError = error; });
  assert.match(String(closeError), /open is still in progress/);
  assert.equal(closeCalls, 0);

  finishOpen('opened');
  await tick();
  assert.equal(openError, null);
  assert.equal(db.openDBs[db.dbname], 'OPEN');
});
