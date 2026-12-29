import {describe, expect, it, jest} from '@jest/globals';
import type {
  SQLiteDatabase,
  SQLiteTransaction,
} from 'react-native-sqlite-storage';
import {migrateSpeechDb} from '../src/db/speechDbMigrations';

type SqliteStatement = {
  columns(): unknown[];
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
};

type SqliteTestDatabase = {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
};

type SqliteModule = {
  DatabaseSync: new (location: string) => SqliteTestDatabase;
};

type SqlResult = {
  rows: {
    length: number;
    item(index: number): Record<string, unknown>;
  };
  rowsAffected: number;
  insertId?: number;
};

const sqlite: SqliteModule | undefined =
  require('process').getBuiltinModule?.('node:sqlite');
const sqliteTest = sqlite ? it : it.skip;

function makeRows(values: Record<string, unknown>[]) {
  return {
    length: values.length,
    item(index: number) {
      return values[index];
    },
  };
}

function execute(
  database: SqliteTestDatabase,
  sql: string,
  params: unknown[] = [],
): SqlResult {
  const statement = database.prepare(sql);
  if (statement.columns().length > 0) {
    return {
      rows: makeRows(statement.all(...params)),
      rowsAffected: 0,
    };
  }

  const result = statement.run(...params);
  return {
    rows: makeRows([]),
    rowsAffected: Number(result.changes),
    insertId: Number(result.lastInsertRowid),
  };
}

/**
 * Adapter for the small SQLiteDatabase surface used by migrateSpeechDb.
 * The transaction executes against a real in-memory SQLite connection, so
 * SQLite itself is responsible for transactional DDL and rollback semantics.
 */
function createDatabaseAdapter(
  database: SqliteTestDatabase,
  sqlLog: string[] = [],
) {
  let transactionCount = 0;

  const transaction = {
    executeSql(
      sql: string,
      params: unknown[] = [],
      success?: (tx: SQLiteTransaction, result: SqlResult) => void,
      error?: (tx: SQLiteTransaction, reason: unknown) => boolean,
    ) {
      sqlLog.push(sql);
      try {
        const result = execute(database, sql, params);
        success?.(transaction as unknown as SQLiteTransaction, result);
      } catch (reason) {
        if (error?.(transaction as unknown as SQLiteTransaction, reason)) {
          return;
        }
        throw reason;
      }
    },
  };

  const adapter = {
    async executeSql(sql: string, params: unknown[] = []) {
      sqlLog.push(sql);
      return [execute(database, sql, params)];
    },
    async transaction(callback: (tx: SQLiteTransaction) => void): Promise<[]> {
      transactionCount += 1;
      database.exec('BEGIN;');
      try {
        callback(transaction as unknown as SQLiteTransaction);
        database.exec('COMMIT;');
        return [];
      } catch (reason) {
        try {
          database.exec('ROLLBACK;');
        } catch {
          // Preserve the original transaction failure.
        }
        throw reason;
      }
    },
    get transactionCount() {
      return transactionCount;
    },
  };

  return adapter as unknown as SQLiteDatabase & {transactionCount: number};
}

function createLegacySchema(database: SqliteTestDatabase) {
  database.exec(`
    CREATE TABLE phrases (
      uid TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      q TEXT NOT NULL,
      a TEXT NOT NULL,
      variants TEXT DEFAULT NULL,
      cntf INTEGER DEFAULT 0,
      cntr INTEGER DEFAULT 0,
      df REAL DEFAULT 0,
      dr REAL DEFAULT 0,
      dwf REAL DEFAULT 0,
      dwr REAL DEFAULT 0,
      tsf INTEGER DEFAULT 0,
      tsr INTEGER DEFAULT 0,
      correctf INTEGER DEFAULT 0,
      correctr INTEGER DEFAULT 0,
      streakf INTEGER DEFAULT 0,
      streakr INTEGER DEFAULT 0,
      intf INTEGER DEFAULT 0,
      intr INTEGER DEFAULT 0
    );
    CREATE TABLE appSettings (settings TEXT DEFAULT NULL);
    CREATE TABLE result (
      uid TEXT,
      tsf INTEGER DEFAULT 0,
      tsr INTEGER DEFAULT 0,
      mssf REAL DEFAULT 0,
      mssr REAL DEFAULT 0
    );
  `);
}


function createVersionOneSchema(database: SqliteTestDatabase) {
  createLegacySchema(database);
  database.exec(`
    ALTER TABLE phrases ADD COLUMN dfcltF INTEGER NOT NULL DEFAULT 4
      CHECK (dfcltF IN (1,2,3,4));
    ALTER TABLE phrases ADD COLUMN dfcltR INTEGER NOT NULL DEFAULT 4
      CHECK (dfcltR IN (1,2,3,4));
    ALTER TABLE phrases ADD COLUMN mssF INTEGER NULL CHECK (mssF BETWEEN 0 AND 100);
    ALTER TABLE phrases ADD COLUMN mssR INTEGER NULL CHECK (mssR BETWEEN 0 AND 100);
    CREATE TABLE mssHistory (
      uid TEXT NOT NULL,
      answeredAt INTEGER NOT NULL,
      direction TEXT NOT NULL,
      difficulty INTEGER NOT NULL,
      mss INTEGER NOT NULL,
      hintedWordCount INTEGER NOT NULL,
      totalWordCount INTEGER NOT NULL,
      fullPhraseHint INTEGER NOT NULL
    );
    CREATE INDEX mssHistory_uid_direction_time
      ON mssHistory(uid, direction, answeredAt);
    INSERT INTO phrases(uid, topic, q, a, cntf, dfcltF, dfcltR, mssF, mssR, tsf, tsr, intf, intr)
      VALUES ('phrase-v1', 'Travel', 'вокзал', 'station', 7, 2, 3, 42, NULL, 123, 456, 789, 987);
    INSERT INTO mssHistory(uid, answeredAt, direction, difficulty, mss,
      hintedWordCount, totalWordCount, fullPhraseHint)
      VALUES ('phrase-v1', 123456, 'forward', 2, 42, 1, 5, 0);
    PRAGMA user_version = 1;
  `);
}

describe('speech database schema migration', () => {
  sqliteTest('creates the complete version 3 schema from an empty database', async () => {
    const database = new sqlite!.DatabaseSync(':memory:');
    try {
      const adapter = createDatabaseAdapter(database);
      await migrateSpeechDb(adapter, () => false);

      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 3});

      const tables = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name;")
        .all()
        .map(row => row.name);
      expect(tables).toEqual(['appSettings', 'mssHistory', 'phrases']);

      const phraseColumns = database
        .prepare('PRAGMA table_info(phrases);')
        .all()
        .map(row => row.name);
      expect(phraseColumns).toEqual(expect.arrayContaining([
        'uid', 'topic', 'q', 'a', 'dfcltF', 'dfcltR', 'mssF', 'mssR',
      ]));

      const historyIndexes = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?;")
        .all('mssHistory_uid_direction_time');
      expect(historyIndexes).toHaveLength(1);
      const historyColumns = database.prepare('PRAGMA table_info(mssHistory);').all();
      expect(historyColumns.find(row => row.name === 'mss')?.type).toBe('REAL');
    } finally {
      database.close();
    }
  });

  sqliteTest('preserves legacy phrases and settings while removing the obsolete result table', async () => {
    const database = new sqlite!.DatabaseSync(':memory:');
    try {
      createLegacySchema(database);
      database.exec(`
        INSERT INTO phrases(uid, topic, q, a, cntf, tsf, correctf)
          VALUES ('legacy-phrase', 'Travel', 'вокзал', 'station', 12, 123456, 9);
        INSERT INTO appSettings(rowid, settings)
          VALUES (7, '{"legacySetting":true}');
        INSERT INTO result(uid, tsf, tsr, mssf, mssr)
          VALUES ('legacy-phrase', 123456, 654321, 42.5, 37.5);
      `);

      await migrateSpeechDb(createDatabaseAdapter(database), () => false);

      expect(database.prepare('SELECT * FROM phrases WHERE uid = ?;').all('legacy-phrase')[0])
        .toMatchObject({
          uid: 'legacy-phrase',
          topic: 'Travel',
          q: 'вокзал',
          a: 'station',
          tsf: 123456,
          dfcltF: 4,
          dfcltR: 4,
          mssF: null,
          mssR: null,
        });
      expect(database.prepare('SELECT rowid, settings FROM appSettings;').all())
        .toEqual([{rowid: 7, settings: '{"legacySetting":true}'}]);
      expect(
        database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'result';").all(),
      ).toEqual([]);
      expect(database.prepare('SELECT * FROM mssHistory;').all()).toEqual([]);
      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 3});
    } finally {
      database.close();
    }
  });

  sqliteTest('is idempotent and does not rerun DDL after version 3 is confirmed', async () => {
    const database = new sqlite!.DatabaseSync(':memory:');
    try {
      const sqlLog: string[] = [];
      const adapter = createDatabaseAdapter(database, sqlLog);

      await migrateSpeechDb(adapter, () => false);
      const firstRunSql = sqlLog.length;
      const firstRunDdl = sqlLog.filter(sql => /^(CREATE|ALTER)\s/i.test(sql.trimStart()));
      expect(adapter.transactionCount).toBe(3);
      expect(firstRunDdl.length).toBeGreaterThan(0);

      await migrateSpeechDb(adapter, () => false);

      expect(adapter.transactionCount).toBe(3);
      expect(sqlLog.slice(firstRunSql)).toEqual(['PRAGMA user_version;']);
      expect(sqlLog.filter(sql => /^(CREATE|ALTER)\s/i.test(sql.trimStart()))).toHaveLength(
        firstRunDdl.length,
      );
      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 3});
    } finally {
      database.close();
    }
  });

  sqliteTest('upgrades version 1 MSS history to REAL values and removes the obsolete result table', async () => {
    const database = new sqlite!.DatabaseSync(':memory:');
    try {
      createLegacySchema(database);
      database.exec(`
        ALTER TABLE phrases ADD COLUMN dfcltF INTEGER NOT NULL DEFAULT 4;
        ALTER TABLE phrases ADD COLUMN dfcltR INTEGER NOT NULL DEFAULT 4;
        ALTER TABLE phrases ADD COLUMN mssF INTEGER NULL;
        ALTER TABLE phrases ADD COLUMN mssR INTEGER NULL;
        CREATE TABLE mssHistory (
          uid TEXT NOT NULL CHECK (length(trim(uid)) > 0),
          answeredAt INTEGER NOT NULL CHECK (typeof(answeredAt) = 'integer' AND answeredAt >= 0),
          direction TEXT NOT NULL CHECK (direction IN ('forward', 'reverse')),
          difficulty INTEGER NOT NULL CHECK (difficulty IN (1,2,3,4)),
          mss INTEGER NOT NULL CHECK (mss BETWEEN 0 AND 100),
          hintedWordCount INTEGER NOT NULL CHECK (typeof(hintedWordCount) = 'integer' AND hintedWordCount BETWEEN 0 AND totalWordCount),
          totalWordCount INTEGER NOT NULL CHECK (typeof(totalWordCount) = 'integer' AND totalWordCount > 0),
          fullPhraseHint INTEGER NOT NULL CHECK (fullPhraseHint IN (0,1))
        );
        CREATE INDEX mssHistory_uid_direction_time ON mssHistory(uid, direction, answeredAt);
        INSERT INTO mssHistory VALUES ('phrase-a', 123456, 'forward', 2, 42.5, 1, 5, 0);
        PRAGMA user_version = 1;
      `);

      const adapter = createDatabaseAdapter(database);
      await migrateSpeechDb(adapter, () => false);

      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 3});
      expect(database.prepare('SELECT * FROM mssHistory;').all()).toEqual([{
        uid: 'phrase-a',
        answeredAt: 123456,
        direction: 'forward',
        difficulty: 2,
        mss: 42.5,
        hintedWordCount: 1,
        totalWordCount: 5,
        fullPhraseHint: 0,
      }]);
      expect(database.prepare('PRAGMA table_info(mssHistory);').all()
        .find(row => row.name === 'mss')?.type).toBe('REAL');
      expect(
        database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'result';").all(),
      ).toEqual([]);
      expect(database.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'mssHistory_uid_direction_time';",
      ).all()).toHaveLength(1);
      expect(adapter.transactionCount).toBe(2);
    } finally {
      database.close();
    }
  });

  sqliteTest('rejects a database schema version newer than the supported version', async () => {
    const database = new sqlite!.DatabaseSync(':memory:');
    try {
      database.exec('PRAGMA user_version = 99;');
      const adapter = createDatabaseAdapter(database);

      await expect(migrateSpeechDb(adapter, () => false)).rejects.toThrow(
        'Unsupported SQLite user_version 99',
      );
      expect(adapter.transactionCount).toBe(0);
      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 99});
      expect(
        database.prepare("SELECT name FROM sqlite_master WHERE type = 'table';").all(),
      ).toEqual([]);
    } finally {
      database.close();
    }
  });

  sqliteTest('rolls back earlier DDL and preserves legacy data when a migration step fails', async () => {
    const database = new sqlite!.DatabaseSync(':memory:');
    try {
      createLegacySchema(database);
      database.exec(`
        INSERT INTO phrases(uid, topic, q, a, cntf)
          VALUES ('legacy-phrase', 'Travel', 'вокзал', 'station', 12);
        INSERT INTO appSettings(rowid, settings)
          VALUES (7, '{"legacySetting":true}');
        INSERT INTO result(uid, tsf, tsr, mssf, mssr)
          VALUES ('legacy-phrase', 123456, 654321, 42.5, 37.5);
        CREATE TABLE mssHistory (existing_marker TEXT);
      `);

      const adapter = createDatabaseAdapter(database);
      await expect(migrateSpeechDb(adapter, () => false)).rejects.toThrow(
        /SQLite migration 0 -> 1 failed at step 8/,
      );

      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 0});
      const phraseColumns = database
        .prepare('PRAGMA table_info(phrases);')
        .all()
        .map(row => row.name);
      expect(phraseColumns).not.toContain('dfcltF');
      expect(phraseColumns).not.toContain('mssF');

      expect(database.prepare('SELECT * FROM phrases;').all()).toEqual([{
        uid: 'legacy-phrase',
        topic: 'Travel',
        q: 'вокзал',
        a: 'station',
        variants: null,
        cntf: 12,
        cntr: 0,
        df: 0,
        dr: 0,
        dwf: 0,
        dwr: 0,
        tsf: 0,
        tsr: 0,
        correctf: 0,
        correctr: 0,
        streakf: 0,
        streakr: 0,
        intf: 0,
        intr: 0,
      }]);
      expect(database.prepare('SELECT rowid, settings FROM appSettings;').all())
        .toEqual([{rowid: 7, settings: '{"legacySetting":true}'}]);
      expect(database.prepare('SELECT * FROM result;').all()).toEqual([{
        uid: 'legacy-phrase',
        tsf: 123456,
        tsr: 654321,
        mssf: 42.5,
        mssr: 37.5,
      }]);
      expect(database.prepare('SELECT * FROM mssHistory;').all()).toEqual([]);

      database.exec('DROP TABLE mssHistory;');
      await migrateSpeechDb(adapter, () => false);
      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 3});
      expect(database.prepare('SELECT uid, topic, q, a FROM phrases;').all())
        .toEqual([{uid: 'legacy-phrase', topic: 'Travel', q: 'вокзал', a: 'station'}]);
      expect(database.prepare('SELECT rowid, settings FROM appSettings;').all())
        .toEqual([{rowid: 7, settings: '{"legacySetting":true}'}]);
      expect(database.prepare('PRAGMA integrity_check;').all())
        .toEqual([{integrity_check: 'ok'}]);
    } finally {
      database.close();
    }
  });
});

sqliteTest('v2 rollback, retry and exact v3 preservation without rebuilding history',async()=>{
  const db = new sqlite!.DatabaseSync(':memory:');
  try {
    createLegacySchema(db);
    db.exec(`
      DROP TABLE result;
      ALTER TABLE phrases ADD COLUMN dfcltF INTEGER DEFAULT 4;
      ALTER TABLE phrases ADD COLUMN dfcltR INTEGER DEFAULT 4;
      ALTER TABLE phrases ADD COLUMN mssF INTEGER;
      ALTER TABLE phrases ADD COLUMN mssR INTEGER;
      CREATE TABLE mssHistory(uid TEXT, mss REAL);
      INSERT INTO mssHistory VALUES ('a',12.25),('b',95.75);
      INSERT INTO phrases(uid,topic,q,a,variants,dfcltF,dfcltR,mssF,mssR,tsf,tsr,intf,intr)
        VALUES ('a','t','q','answer','[1]',1,3,80.25,NULL,11,22,33,44),
        ('b','r','w','a',NULL,2,4,NULL,18.75,88,77,66,55);
      PRAGMA user_version=2;
      CREATE VIEW injected AS SELECT cntf FROM phrases;
    `);
    const columns='uid,topic,q,a,variants,dfcltF,dfcltR,mssF,mssR,tsf,tsr,intf,intr';
    const rows=()=>db.prepare('SELECT '+columns+' FROM phrases ORDER BY uid').all();
    const history=()=>db.prepare('SELECT rowid,* FROM mssHistory').all();
    const before=rows(), records=history();
    await expect(migrateSpeechDb(createDatabaseAdapter(db),()=>false)).rejects.toThrow('2 -> 3');
    expect(db.prepare('PRAGMA user_version').all()).toEqual([{user_version:2}]);
    expect(rows()).toEqual(before);
    expect(history()).toEqual(records);
    db.exec('DROP VIEW injected');
    const log:string[]=[];
    const adapter=createDatabaseAdapter(db,log);
    await migrateSpeechDb(adapter,()=>false);
    await migrateSpeechDb(adapter,()=>false);
    expect(adapter.transactionCount).toBe(1);
    expect(db.prepare('PRAGMA user_version').all()).toEqual([{user_version:3}]);
    const info=db.prepare('PRAGMA table_info(phrases)').all();
    expect(info.map(r=>r.name)).toEqual(columns.split(','));
    expect(info.filter(r=>String(r.name).startsWith('mss')).map(r=>r.type)).toEqual(['REAL','REAL']);
    expect(rows()).toEqual(before);
    expect(history()).toEqual(records);
    expect(log.join(' ')).not.toMatch(/mssHistory/i);
  } finally {db.close();}
});

sqliteTest('rolls back the v1 to v2 transaction and retries from the same v1 database', async () => {
  const database = new sqlite!.DatabaseSync(':memory:');
  try {
    createVersionOneSchema(database);
    database.exec('CREATE TABLE mssHistory_v1 (collision_marker TEXT);');

    const phraseBefore = database.prepare('SELECT * FROM phrases ORDER BY uid;').all();
    const historyBefore = database.prepare('SELECT * FROM mssHistory ORDER BY uid;').all();
    await expect(migrateSpeechDb(createDatabaseAdapter(database), () => false))
      .rejects.toThrow(/SQLite migration 1 -> 2 failed at step 2/);

    expect(database.prepare('PRAGMA user_version;').all())
      .toEqual([{user_version: 1}]);
    expect(database.prepare('SELECT * FROM phrases ORDER BY uid;').all())
      .toEqual(phraseBefore);
    expect(database.prepare('SELECT * FROM mssHistory ORDER BY uid;').all())
      .toEqual(historyBefore);
    expect(database.prepare('PRAGMA table_info(mssHistory);').all()
      .find(row => row.name === 'mss')?.type).toBe('INTEGER');
    expect(database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'mssHistory_uid_direction_time';",
    ).all()).toHaveLength(1);

    database.exec('DROP TABLE mssHistory_v1;');
    const adapter = createDatabaseAdapter(database);
    await migrateSpeechDb(adapter, () => false);

    expect(database.prepare('PRAGMA user_version;').all())
      .toEqual([{user_version: 3}]);
    expect(database.prepare('SELECT uid, mss FROM mssHistory ORDER BY uid;').all())
      .toEqual([{uid: 'phrase-v1', mss: 42}]);
    expect(database.prepare('PRAGMA table_info(mssHistory);').all()
      .find(row => row.name === 'mss')?.type).toBe('REAL');
    expect(database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'result';",
    ).all()).toEqual([]);
    expect(database.prepare('PRAGMA integrity_check;').all())
      .toEqual([{integrity_check: 'ok'}]);
  } finally {
    database.close();
  }
});

sqliteTest('keeps the committed v1 to v2 migration when the later v2 to v3 transaction fails', async () => {
  const database = new sqlite!.DatabaseSync(':memory:');
  try {
    createVersionOneSchema(database);
    database.exec('CREATE VIEW migration_blocker AS SELECT cntf FROM phrases;');

    await expect(migrateSpeechDb(createDatabaseAdapter(database), () => false))
      .rejects.toThrow(/SQLite migration 2 -> 3 failed/);

    expect(database.prepare('PRAGMA user_version;').all())
      .toEqual([{user_version: 2}]);
    const phraseColumns = database.prepare('PRAGMA table_info(phrases);')
      .all().map(row => row.name);
    expect(phraseColumns).toContain('cntf');
    expect(phraseColumns).toContain('mssF');
    expect(database.prepare('SELECT uid, mss FROM mssHistory;').all())
      .toEqual([{uid: 'phrase-v1', mss: 42}]);
    expect(database.prepare('PRAGMA table_info(mssHistory);').all()
      .find(row => row.name === 'mss')?.type).toBe('REAL');
    expect(database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'result';",
    ).all()).toEqual([]);

    database.exec('DROP VIEW migration_blocker;');
    await migrateSpeechDb(createDatabaseAdapter(database), () => false);

    expect(database.prepare('PRAGMA user_version;').all())
      .toEqual([{user_version: 3}]);
    expect(database.prepare('PRAGMA table_info(phrases);').all()
      .map(row => row.name)).toEqual([
        'uid', 'topic', 'q', 'a', 'variants', 'dfcltF', 'dfcltR',
        'mssF', 'mssR', 'tsf', 'tsr', 'intf', 'intr',
      ]);
    expect(database.prepare('SELECT uid, topic, q, a, mssF, mssR FROM phrases;').all())
      .toEqual([{
        uid: 'phrase-v1', topic: 'Travel', q: 'вокзал', a: 'station',
        mssF: 42, mssR: null,
      }]);
    expect(database.prepare('SELECT uid, mss FROM mssHistory;').all())
      .toEqual([{uid: 'phrase-v1', mss: 42}]);
    expect(database.prepare('PRAGMA integrity_check;').all())
      .toEqual([{integrity_check: 'ok'}]);
  } finally {
    database.close();
  }
});

// Keep the installed 6.0.1 JS queue, Promise wrapper and transaction callbacks.
// Only the native batch transport is replaced with in-memory SQLite.
jest.mock('react-native', () => ({
  NativeModules: {SQLite: {
    open: (_options: unknown, success: () => void) => success(),
    backgroundExecuteSqlBatch: jest.fn(),
  }},
}));

sqliteTest.each([false, true])('driver migration from v0 (v2 rollback and retry: %s)', async retry => {
  const database = new sqlite!.DatabaseSync(':memory:');
  const log: string[] = [];
  const bridge = require('react-native').NativeModules.SQLite;
  bridge.backgroundExecuteSqlBatch.mockImplementation(
    ({executes}: {executes: {sql: string; params: unknown[]}[]}, finish: (results: unknown[]) => void) => {
      const results = executes.map(({sql, params}) => {
        log.push(sql);
        try {
          const result = execute(database, sql, params);
          const rows = Array.from({length: result.rows.length}, (_, i) => result.rows.item(i));
          return {type: 'success', result: {...result, rows}};
        } catch (error) {
          return {type: 'error', result: {message: String(error)}};
        }
      });
      setImmediate(() => finish(results));
    },
  );
  const {initSpeechDb, openSpeechDb} = require('../src/db/speechDb') as typeof import('../src/db/speechDb');
  require('../src/db/settings');
  const version = () => database.prepare('PRAGMA user_version').all()[0].user_version;
  try {
    jest.clearAllMocks();
    createLegacySchema(database);
    database.exec("INSERT INTO phrases(uid, topic, q, a) VALUES ('probe', 't', 'q', 'a')");
    const transaction = jest.spyOn(await openSpeechDb(), 'transaction');
    if (retry) {
      // Same controlled INSERT failure as the device's C2 fixture.
      database.exec('ALTER TABLE phrases RENAME COLUMN intr TO intr_fixture');
      await expect(initSpeechDb()).rejects.toThrow('SQLite migration 2 -> 3 failed at step 2');
      expect(version()).toBe(2);
      expect(log.filter(s => s === 'ROLLBACK')).toHaveLength(1);
      expect(database.prepare("SELECT name FROM sqlite_master WHERE name='phrases_v3'").all()).toEqual([]);
      database.exec('ALTER TABLE phrases RENAME COLUMN intr_fixture TO intr');
    }
    await expect(initSpeechDb()).resolves.toBeUndefined();
    expect(version()).toBe(3);
    expect(transaction).toHaveBeenCalledTimes(retry ? 4 : 3);
    expect(transaction.mock.calls.every(args => args.length === 1)).toBe(true);
    expect(log.filter(s => s === 'COMMIT')).toHaveLength(3);
    expect(database.prepare('SELECT uid FROM phrases').all()).toEqual([{uid: 'probe'}]);
  } finally {
    database.close();
  }
});
