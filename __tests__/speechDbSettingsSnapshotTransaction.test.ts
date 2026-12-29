import {beforeEach, describe, expect, it, jest} from '@jest/globals';
import {NativeModules} from 'react-native';
import '../src/db/settings';
import {PersistenceCoordinator} from '../src/application/PersistenceCoordinator';
import type {TaskTrainingPersistencePayload} from '../src/application/TaskTrainingPersistencePayload';
import {
  openSpeechDb,
  MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS,
} from '../src/db/speechDb';
import {writeTaskTrainingPersistencePayload as write} from '../src/db/taskTrainingPersistenceWriter';

jest.mock('react-native', () => ({
  NativeModules: {
    SQLite: {
      open: (_options: unknown, opened: () => void) => opened(),
      backgroundExecuteSqlBatch: jest.fn(),
    },
  },
}));

type Statement = {sql: string; params: (string | number)[]};
type Result = {
  rowsAffected?: number;
  insertId?: number;
  rows?: unknown[];
  message?: string;
};
type Response = {type: 'success' | 'error'; result: Result};
type Finish = (responses: Response[]) => void;
const ok = (result: Result = {}): Response => ({type: 'success', result});
const failure: Response = {
  type: 'error',
  result: {message: 'statement failed'},
};
const snapshot = {
  kind: 'settings-snapshot',
  settings: {
    taskList: [{name: 'Practice'}],
    reverseMode: false,
    selected: null,
  },
} as const;
const json = JSON.stringify(snapshot.settings);
const insert = 'INSERT INTO appSettings';
const cleanup = 'DELETE FROM appSettings';
const verify = 'SELECT rowid, settings';
const commands: Statement[] = [];
let respond: (statement: Statement) => Response;

function success({sql}: Statement): Response {
  if (sql.startsWith(insert)) {
    return ok({insertId: 73, rowsAffected: 1});
  }
  if (sql.startsWith(verify)) {
    return ok({rows: [{rowid: 73, settings: json}]});
  }
  if (sql.startsWith('SELECT RAISE')) {
    return failure;
  }
  return ok({rowsAffected: 1});
}

describe('task training persistence writer', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    commands.length = 0;
    respond = success;
    NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
      ({executes}: {executes: Statement[]}, finish: Finish) => {
        commands.push(...executes);
        finish(executes.map(respond));
      },
    );
    const db = await openSpeechDb();
    if (!jest.isMockFunction(db.transaction)) {
      jest.spyOn(db, 'transaction');
    }
  });

  it('passes only the transaction body and settles once after COMMIT', async () => {
    const db = await openSpeechDb();
    const done = jest.fn();
    NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
      ({executes}: {executes: Statement[]}, finish: Finish) => {
        commands.push(...executes);
        finish(executes.map(success));
        if (executes[0].sql === 'COMMIT') finish([failure]);
      },
    );
    const attempt = write(snapshot);
    void attempt.then(done);
    await expect(attempt).resolves.toEqual({status: 'committed'});
    expect(db.transaction).toHaveBeenCalledWith(expect.any(Function));
    expect(done).toHaveBeenCalledTimes(1);
    expect(commands.filter(c => c.sql === 'COMMIT')).toHaveLength(1);
  });

  it('rejects with the original SQL error only after ROLLBACK', async () => {
    const db = await openSpeechDb();
    const reason = {code: 19, message: 'constraint failed'};
    let release!: () => void;
    let signal!: () => void;
    const rollingBack = new Promise<void>(resolve => { signal = resolve; });
    NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
      ({executes}: {executes: Statement[]}, finish: Finish) => {
        if (executes[0].sql === 'ROLLBACK') {
          release = () => finish([ok()]);
          signal();
        } else {
          finish(executes.map(s => s.sql.startsWith(insert)
            ? {type: 'error', result: reason} : success(s)));
        }
      },
    );
    const rejected = jest.fn();
    const pending = db.transaction(tx => tx.executeSql(
      'INSERT INTO appSettings(settings) VALUES(?);', [json],
    ));
    void pending.catch(rejected);
    await rollingBack;
    expect(rejected).not.toHaveBeenCalled();
    release();
    await expect(pending).rejects.toBe(reason);
    expect(rejected).toHaveBeenCalledTimes(1);
  });

  it('rejects a throwing transaction body before dispatch without claiming rollback', async () => {
    const db = await openSpeechDb();
    const error = new Error('body failed');
    await expect(db.transaction(() => { throw error; })).rejects.toBe(error);
    expect(commands).toHaveLength(0);
  });

  it('fails closed if the driver swallows a statement callback exception', async () => {
    respond = statement => {
      if (!statement.sql.startsWith(insert)) return success(statement);
      return ok({get insertId(): number { throw new Error('unreadable id'); }});
    };
    await expect(write(snapshot)).resolves.toMatchObject({
      status: 'unknown', error: {kind: 'unclassified-outcome'},
    });
  });

  it.each(['COMMIT', 'ROLLBACK'])(
    'isolates unrelated shared SQL until %s',
    async terminal => {
      const db = await openSpeechDb();
      const other = 'UPDATE phrases SET tsf = 5 WHERE uid = ?';
      let resume!: () => void;
      const paused = new Promise<void>(resolve => {
        NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
          ({executes}: {executes: Statement[]}, finish: Finish) => {
            commands.push(...executes);
            if (executes[0].sql.startsWith(insert)) {
              resume = () =>
                finish(
                  terminal === 'COMMIT' ? executes.map(success) : [failure],
                );
              resolve();
            } else {
              finish(executes.map(success));
            }
          },
        );
      });
      const saving = write(snapshot);
      await paused;
      const unrelated = db.executeSql(other, ['other']);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(commands.map(c => c.sql)).not.toContain(other);
      resume();
      await Promise.all([saving, unrelated]);
      expect(commands.slice(-3).map(c => c.sql)).toEqual([
        terminal,
        'SELECT 1',
        other,
      ]);
    },
  );

  it('starts the next payload only after the driver confirms COMMIT', async () => {
    let resume!: () => void;
    const paused = new Promise<void>(resolve => {
      NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
        ({executes}: {executes: Statement[]}, finish: Finish) => {
          commands.push(...executes);
          if (executes[0].sql === 'COMMIT' && !resume) {
            resume = () => finish([ok()]);
            resolve();
          } else {
            finish(executes.map(success));
          }
        },
      );
    });
    const attempt = jest.fn(write);
    const persistence =
      new PersistenceCoordinator<TaskTrainingPersistencePayload>({
        write: attempt,
      });
    const first = persistence.enqueue(snapshot);
    const second = persistence.enqueue(snapshot);
    await paused;
    expect(attempt).toHaveBeenCalledTimes(1);
    resume();
    await Promise.all([first.completion, second.completion]);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(
      commands.filter(c => ['BEGIN', 'COMMIT'].includes(c.sql)).map(c => c.sql),
    ).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
  });

  it('replaces and verifies settings in one transaction before acknowledging COMMIT', async () => {
    const db = await openSpeechDb();
    await expect(write(snapshot)).resolves.toEqual({status: 'committed'});
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(commands.map(c => c.sql)).toEqual([
      'BEGIN',
      'SELECT 1',
      'INSERT INTO appSettings(settings) VALUES(?);',
      'DELETE FROM appSettings WHERE rowid <> ?;',
      'SELECT rowid, settings FROM appSettings LIMIT 2;',
      'COMMIT',
    ]);
    expect(commands[2].params).toEqual([json]);
    expect(commands[3].params).toEqual([73]);
  });

  it.each([
    {rowsAffected: 1},
    {rowsAffected: 1, insertId: 0},
    {rowsAffected: 1, insertId: 1.5},
    {rowsAffected: 1, insertId: Number.MAX_SAFE_INTEGER + 1},
    {rowsAffected: 0, insertId: 73},
    {rowsAffected: 2, insertId: 73},
  ])('rolls back invalid insert metadata %j before cleanup', async metadata => {
    respond = statement =>
      statement.sql.startsWith(insert) ? ok(metadata) : success(statement);
    await expect(write(snapshot)).resolves.toMatchObject({
      status: 'not-committed',
    });
    expect(commands.slice(3).map(c => c.sql)).toEqual([
      expect.stringContaining('SELECT RAISE'),
      'ROLLBACK',
    ]);
  });

  it.each([insert, cleanup, verify, 'COMMIT', 'ROLLBACK'])(
    'classifies a failure at %s',
    async step => {
      respond = statement =>
        statement.sql.startsWith(step) ||
        (step === 'ROLLBACK' && statement.sql.startsWith(cleanup))
          ? failure
          : success(statement);
      const outcome = await write(snapshot);
      if (step === 'COMMIT' || step === 'ROLLBACK') {
        expect(outcome).toMatchObject({
          status: 'unknown',
          error: {
            requiresFatalShutdown: true,
            kind: step === 'COMMIT' ? 'commit-outcome-unknown' : 'rollback-outcome-unknown',
          },
        });
      } else {
        expect(outcome).toMatchObject({status: 'not-committed', reason: failure.result});
      }
      expect(commands[commands.length - 1].sql).toBe(
        step === 'COMMIT' ? 'COMMIT' : 'ROLLBACK',
      );
      expect(commands.filter(c => c.sql === 'BEGIN')).toHaveLength(1);
    },
  );

  it('does not treat an arbitrary rejected transaction promise as rollback', async () => {
    const db = await openSpeechDb();
    const error = new Error('bridge disconnected');
    jest.spyOn(db, 'transaction').mockRejectedValueOnce(error);
    await expect(write(snapshot)).resolves.toMatchObject({
      status: 'unknown',
      error: {kind: 'unclassified-outcome'},
    });
    expect(commands).toHaveLength(0);
  });

  it('does not mistake a bridge exception in start() for confirmed rollback', async () => {
    NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementationOnce(
      () => {
        throw new Error('dispatch lost');
      },
    );
    await expect(write(snapshot)).resolves.toMatchObject({
      status: 'unknown',
      error: {kind: 'unclassified-outcome'},
    });
  });

  it.each(['BEGIN', 'COMMIT', 'ROLLBACK'])(
    'keeps a missing %s callback unknown after late success',
    async step => {
      jest.useFakeTimers({doNotFake: ['setImmediate']});
      try {
        let resume!: () => void;
        let signal!: () => void;
        const paused = new Promise<void>(resolve => {
          signal = resolve;
        });
        NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
          ({executes}: {executes: Statement[]}, finish: Finish) => {
            commands.push(...executes);
            if (executes[0].sql === step) {
              resume = () => finish(executes.map(success));
              signal();
            } else if (
              step === 'ROLLBACK' &&
              executes[0].sql.startsWith(insert)
            ) {
              finish([failure]);
            } else {
              finish(executes.map(success));
            }
          },
        );
        const saving = write(snapshot);
        await paused;
        await jest.advanceTimersByTimeAsync(
          MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS,
        );
        await expect(saving).resolves.toMatchObject({
          status: 'unknown',
          error: {kind: 'callback-timeout'},
        });
        resume();
        await expect(saving).resolves.toMatchObject({status: 'unknown'});
        if (step === 'BEGIN') {
          expect(commands.map(c => c.sql)).toEqual([
            'BEGIN',
            'SELECT 1',
            expect.stringContaining('SELECT RAISE'),
            'ROLLBACK',
          ]);
        }
      } finally {
        jest.useRealTimers();
      }
    },
  );

  const sqlite: typeof import('node:sqlite') | undefined =
    require('process').getBuiltinModule?.('node:sqlite');
  const sqliteTest = sqlite ? it : it.skip;
  sqliteTest.each([
    'commit',
    'insert failure',
    'delete failure',
    'ignored delete',
    'wrong content',
    'wrong id',
    'matched',
    'matched rollback',
    'missing phrase',
  ])('SQLite in memory: %s', async scenario => {
    // react-native-sqlite-storage advances its transaction queue with setImmediate.
    // Ensure fake timers from neighbouring tests cannot stall that driver queue.
    jest.useRealTimers();
    const db = new sqlite!.DatabaseSync(':memory:');
    respond = ({sql, params}) => {
      try {
        const statement = db.prepare(sql);
        if (sql.startsWith('SELECT') || sql === 'PRAGMA user_version;') {
          return ok({rows: statement.all(...params)});
        }
        const {changes, lastInsertRowid} = statement.run(...params);
        return ok({
          rowsAffected: Number(changes),
          insertId: scenario === 'wrong id' ? 4 : Number(lastInsertRowid),
        });
      } catch (error) {
        return {type: 'error', result: {message: String(error)}};
      }
    };
    NativeModules.SQLite.backgroundExecuteSqlBatch.mockImplementation(
      ({executes}: {executes: Statement[]}, finish: Finish) => {
        commands.push(...executes);
        const responses = executes.map(respond);
        // Match the asynchronous callback contract of the native bridge.
        setTimeout(() => finish(responses), 0);
      },
    );
    try {
      // Migration behaviour is covered by speechDbMigrations.test.ts. These
      // scenarios focus on the transaction writer and start from a known schema.
      db.exec(`
        CREATE TABLE appSettings (settings TEXT DEFAULT NULL);
        CREATE TABLE phrases (
          uid TEXT PRIMARY KEY, topic TEXT, q TEXT, a TEXT,
          dfcltF INTEGER DEFAULT 4, dfcltR INTEGER DEFAULT 4,
          mssF REAL NULL, mssR REAL NULL,
          tsf INTEGER DEFAULT 0, tsr INTEGER DEFAULT 0,
          intf INTEGER DEFAULT 0, intr INTEGER DEFAULT 0
        );
        CREATE TABLE mssHistory (
          uid TEXT NOT NULL, answeredAt INTEGER NOT NULL, direction TEXT NOT NULL,
          difficulty INTEGER NOT NULL, mss REAL NOT NULL, hintedWordCount INTEGER NOT NULL,
          totalWordCount INTEGER NOT NULL, fullPhraseHint INTEGER NOT NULL
        );
        INSERT INTO appSettings(rowid, settings) VALUES (4, 'old'), (71, 'older');
        INSERT INTO phrases(uid, topic, q, a) VALUES ('p', 't', 'q', 'a');
      `);
      commands.length = 0;
      if (
        scenario === 'insert failure' ||
        scenario === 'delete failure' ||
        scenario === 'matched rollback'
      ) {
        const action = scenario === 'insert failure' ? 'INSERT' : 'DELETE';
        db.exec(
          `CREATE TEMP TRIGGER fail BEFORE ${action} ON appSettings BEGIN SELECT RAISE(ABORT,'injected'); END;`,
        );
      }
      if (scenario === 'ignored delete') {
        db.exec(
          'CREATE TEMP TRIGGER skip BEFORE DELETE ON appSettings BEGIN SELECT RAISE(IGNORE); END;',
        );
      }
      if (scenario === 'wrong content') {
        db.exec(
          "CREATE TEMP TRIGGER corrupt AFTER INSERT ON appSettings BEGIN UPDATE appSettings SET settings='wrong' WHERE rowid=NEW.rowid; END;",
        );
      }
      const rows = () =>
        db
          .prepare('SELECT rowid,settings FROM appSettings ORDER BY rowid')
          .all();
      const before = rows();
      const matched =
        scenario.startsWith('matched') || scenario === 'missing phrase';
      const scheduling = {uid:'p',topic:'t',tsf:7,tsr:8,intf:13,intr:14,
        dfcltF:3 as const, dfcltR:2 as const,mssF:42.5,mssR:21.5};
      const mssHistory = {
        answeredAt: 7,
        direction: 'forward' as const,
        difficulty: 3 as const,
        mss: 42.5,
        hintedWordCount: 1,
        totalWordCount: 5,
        fullPhraseHint: false,
      };
      const outcome = await write(
        matched
          ? {
              kind: 'matched-operation',
              phraseUid: scenario === 'missing phrase' ? 'absent' : 'p',
              settings: snapshot.settings,
              scheduling,
              mssHistory,
            }
          : snapshot,
      );
      const committed = scenario === 'commit' || scenario === 'matched';
      expect(outcome.status).toBe(committed ? 'committed' : 'not-committed');
      expect(commands.filter(c => c.sql === 'BEGIN')).toHaveLength(1);
      expect(commands[commands.length - 1].sql).toBe(
        committed ? 'COMMIT' : 'ROLLBACK',
      );
      expect(rows()).toEqual(
        committed ? [{rowid: 72, settings: json}] : before,
      );
      const saved = scenario === 'matched';
      expect(db.prepare('SELECT * FROM mssHistory').all()).toEqual(
        saved ? [{uid: 'p', ...mssHistory, fullPhraseHint: 0}] : [],
      );
      expect(db.prepare('SELECT * FROM phrases').get()).toMatchObject(
        saved ? {tsf:7,intf:13,dfcltF:3,mssF:42.5,tsr:0,intr:0,dfcltR:4,mssR:null} : {tsf: 0},
      );
      if (saved) {
        expect(commands.map(c => c.sql.split(/\s+/)[0])).toEqual([
          'BEGIN',
          'SELECT',
          'UPDATE',
          'INSERT',
          'INSERT',
          'DELETE',
          'SELECT',
          'COMMIT',
        ]);
        expect(commands.map(c => c.sql).join(' ')).not.toMatch(
          /ErrorItems|receipt/i,
        );
      }
    } finally {
      db.close();
    }
  });
});
