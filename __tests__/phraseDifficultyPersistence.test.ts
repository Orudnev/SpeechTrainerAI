import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';
import {NativeModules} from 'react-native';
import type {TaskTrainingPersistencePayload} from '../src/application/TaskTrainingPersistencePayload';
import {writeTaskTrainingPersistencePayload} from '../src/db/taskTrainingPersistenceWriter';

jest.mock('react-native', () => ({
  NativeModules: {
    SQLite: {
      open: (_options: unknown, success: () => void) => success(),
      backgroundExecuteSqlBatch: jest.fn(),
    },
  },
}));

type SqliteStatement = {
  columns(): unknown[];
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): {changes: number | bigint; lastInsertRowid: number | bigint};
};
type SqliteDatabase = {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
};
type SqliteModule = {DatabaseSync: new (location: string) => SqliteDatabase};
type Statement = {sql: string; params: (string | number | null)[]};
type BridgeResponse = {
  type: 'success' | 'error';
  result: {
    rowsAffected?: number;
    insertId?: number;
    rows?: Record<string, unknown>[];
    message?: string;
  };
};
type Finish = (responses: BridgeResponse[]) => void;

const sqlite: SqliteModule | undefined = require('process').getBuiltinModule?.('node:sqlite');
const sqliteTest = sqlite ? it : it.skip;
const ok = (result: BridgeResponse['result'] = {}): BridgeResponse => ({
  type: 'success',
  result,
});

let database: SqliteDatabase | undefined;
let commands: string[];

beforeEach(async () => {
  jest.clearAllMocks();
  commands = [];
  database = new sqlite!.DatabaseSync(':memory:');
  database.exec(`
    CREATE TABLE phrases (
      uid TEXT PRIMARY KEY,
      dfcltF INTEGER NOT NULL DEFAULT 4,
      variants TEXT,
      dfcltR INTEGER NOT NULL DEFAULT 4,
      mssF REAL NULL,
      mssR REAL NULL,
      tsf INTEGER NOT NULL DEFAULT 0,
      tsr INTEGER NOT NULL DEFAULT 0,
      intf INTEGER NOT NULL DEFAULT 0,
      intr INTEGER NOT NULL DEFAULT 0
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
    INSERT INTO phrases(uid, dfcltF, dfcltR, mssF, mssR, tsf, tsr, intf, intr)
      VALUES ('phrase-a', 4, 3, 42.5, 21.5, 100, 200, 300, 400);
  `);

  NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
    ({executes}: {executes: Statement[]}, finish: Finish) => {
      commands.push(...executes.map(statement => statement.sql));
      const responses = executes.map(({sql, params}) => {
        try {
          const statement = database!.prepare(sql);
          if (statement.columns().length > 0) {
            return ok({rows: statement.all(...params)});
          }
          const result = statement.run(...params);
          return ok({
            rowsAffected: Number(result.changes),
            insertId: Number(result.lastInsertRowid),
          });
        } catch (error) {
          return {
            type: 'error' as const,
            result: {message: String(error)},
          };
        }
      });
      setImmediate(() => finish(responses));
    },
  );

  // The module registers the production TrainingCommandRuntime contract.
  await require('../src/db/settings');
});

afterEach(() => {
  database?.close();
  database = undefined;
});

describe('manual phrase Difficulty persistence', () => {
  sqliteTest.each([
    ['forward', 'dfcltF', 3, 3],
    ['reverse', 'dfcltR', 4, 2],
  ] as Array<['forward'|'reverse','dfcltF'|'dfcltR',number,2|3]>)(
    'updates only %s Difficulty',
    async (direction, column, expectedOther, newDifficulty) => {
      const payload: TaskTrainingPersistencePayload = {
        kind: 'phrase-difficulty-update',
        phraseUid: 'phrase-a',
        direction,
        difficulty: newDifficulty,
      };

      await expect(writeTaskTrainingPersistencePayload(payload)).resolves.toEqual({
        status: 'committed',
      });

      const row = database!.prepare('SELECT * FROM phrases WHERE uid = ?').all('phrase-a')[0];
      expect(row[column]).toBe(newDifficulty);
      expect(row[direction === 'forward' ? 'dfcltR' : 'dfcltF']).toBe(expectedOther);
      expect(row).toMatchObject({
        mssF: 42.5,
        mssR: 21.5,
        tsf: 100,
        tsr: 200,
        intf: 300,
        intr: 400,
      });

      expect(database!.prepare('SELECT * FROM mssHistory').all()).toEqual([]);
      expect(database!.prepare('SELECT * FROM appSettings').all()).toEqual([]);
      expect(commands).toEqual([
        'BEGIN',
        'SELECT 1',
        `UPDATE phrases SET ${column}=? WHERE uid=?`,
        'COMMIT',
      ]);
    },
  );
});

sqliteTest('variant update preserves the complete scheduling record',async()=>{
  const row=()=>database!.prepare('SELECT * FROM phrases').all()[0];
  const before=row();
  const variants=[{word:'one',variants:['won']}];
  await require('../src/db/speechDb').saveVariantsToPhrase('phrase-a',variants);
  expect(row()).toEqual({...before,variants:JSON.stringify(variants)});
});
