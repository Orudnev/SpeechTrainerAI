import {describe, expect, it} from '@jest/globals';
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
    async transaction(
      callback: (tx: SQLiteTransaction) => void,
      onError?: (reason: unknown) => void,
      onSuccess?: () => void,
    ) {
      transactionCount += 1;
      database.exec('BEGIN;');
      try {
        callback(transaction as unknown as SQLiteTransaction);
        database.exec('COMMIT;');
        onSuccess?.();
      } catch (reason) {
        try {
          database.exec('ROLLBACK;');
        } catch {
          // Preserve the original transaction failure.
        }
        if (onError) {
          onError(reason);
          return;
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

describe('speech database schema migration', () => {
  sqliteTest('creates the complete version 2 schema from an empty database', async () => {
    const database = new sqlite!.DatabaseSync(':memory:');
    try {
      const adapter = createDatabaseAdapter(database);
      await migrateSpeechDb(adapter, () => false);

      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 2});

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
          cntf: 12,
          tsf: 123456,
          correctf: 9,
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
        .toEqual({user_version: 2});
    } finally {
      database.close();
    }
  });

  sqliteTest('is idempotent and does not rerun DDL after version 1 is confirmed', async () => {
    const database = new sqlite!.DatabaseSync(':memory:');
    try {
      const sqlLog: string[] = [];
      const adapter = createDatabaseAdapter(database, sqlLog);

      await migrateSpeechDb(adapter, () => false);
      const firstRunSql = sqlLog.length;
      const firstRunDdl = sqlLog.filter(sql => /^(CREATE|ALTER)\s/i.test(sql.trimStart()));
      expect(adapter.transactionCount).toBe(2);
      expect(firstRunDdl.length).toBeGreaterThan(0);

      await migrateSpeechDb(adapter, () => false);

      expect(adapter.transactionCount).toBe(2);
      expect(sqlLog.slice(firstRunSql)).toEqual(['PRAGMA user_version;']);
      expect(sqlLog.filter(sql => /^(CREATE|ALTER)\s/i.test(sql.trimStart()))).toHaveLength(
        firstRunDdl.length,
      );
      expect(database.prepare('PRAGMA user_version;').all()[0])
        .toEqual({user_version: 2});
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
        .toEqual({user_version: 2});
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
      expect(adapter.transactionCount).toBe(1);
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
    } finally {
      database.close();
    }
  });
});
