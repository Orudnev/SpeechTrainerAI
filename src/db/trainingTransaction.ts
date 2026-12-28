import type {
  SQLiteDatabase,
  SQLiteTransaction,
} from 'react-native-sqlite-storage';
import {classifySqliteTransactionFailure} from './sqliteTransactionOutcome';

export const MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS = 60_000;

export type SqliteTransactionFatalKind =
  | 'commit-outcome-unknown'
  | 'rollback-outcome-unknown'
  | 'unclassified-outcome'
  | 'callback-timeout';

export class SqliteTransactionFatalError extends Error {
  readonly requiresFatalShutdown = true;

  constructor(
    readonly kind: SqliteTransactionFatalKind,
    readonly originalError: unknown,
  ) {
    super(
      kind === 'callback-timeout'
        ? `SQLite transaction did not complete within ${MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS} ms`
        : `SQLite transaction ended with an unconfirmed outcome: ${kind}`,
    );
    this.name = 'SqliteTransactionFatalError';
  }
}

type Bindings = (number | string | null)[];
type Effects =
  | {kind: 'settings-snapshot'}
  | {
      kind: 'matched-operation';
      scheduling: Bindings;
      direction: 'forward' | 'reverse';
      history: Bindings;
    }
  | {
      kind: 'phrase-difficulty-update';
      phraseUid: string;
      direction: 'forward' | 'reverse';
      difficulty: 1 | 2 | 3 | 4;
    };
type Outcome =
  | {status: 'committed'}
  | {status: 'not-committed'; reason: unknown};

/** Keep the legacy SQL sequence intact while sharing the watchdog and write path. */
export function runTrainingTransaction(
  db: SQLiteDatabase,
  settings: string,
  effects: Effects,
): Promise<Outcome> {
  let complete = false;
  // Driver 6.0.1 also routes exceptions from start() to the error callback.
  // Only abort()/finish() set finalized before dispatching ROLLBACK/COMMIT.
  let active: (SQLiteTransaction & {finalized?: boolean}) | undefined;

  // 6.0.1 swallows exceptions in success callbacks. RAISE outside a trigger
  // fails SQL preparation and makes the driver issue ROLLBACK.
  function abort(tx: SQLiteTransaction) {
    tx.executeSql(
      "SELECT RAISE(ABORT, 'Invalid training transaction result');",
      [],
    );
  }

  function cleanSettings(
    tx: SQLiteTransaction,
    inserted: {insertId?: number; rowsAffected: number},
  ) {
    const id = inserted?.insertId;
    if (
      settled ||
      typeof id !== 'number' ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      inserted.rowsAffected !== 1
    ) {
      return abort(tx);
    }
    tx.executeSql(
      'DELETE FROM appSettings WHERE rowid <> ?;',
      [id],
      current => {
        if (settled) {
          return abort(current);
        }
        current.executeSql(
          'SELECT rowid, settings FROM appSettings LIMIT 2;',
          [],
          (last, result) => {
            const rows = result?.rows;
            const row = rows?.length === 1 ? rows.item(0) : undefined;
            if (settled || row?.rowid !== id || row.settings !== settings) {
              return abort(last);
            }
            complete = true;
          },
        );
      },
    );
  }

  function insertSettings(tx: SQLiteTransaction) {
    if (settled) {
      return abort(tx);
    }
    tx.executeSql(
      'INSERT INTO appSettings(settings) VALUES(?);',
      [settings],
      cleanSettings,
    );
  }

  function writeEffects(tx: SQLiteTransaction) {
    if (settled) {
      return abort(tx);
    }
    if (effects.kind === 'settings-snapshot') {
      return insertSettings(tx);
    }
    if (effects.kind === 'phrase-difficulty-update') {
      const column = effects.direction === 'reverse' ? 'dfcltR' : 'dfcltF';
      tx.executeSql(
        `UPDATE phrases SET ${column}=? WHERE uid=?`,
        [effects.difficulty, effects.phraseUid],
        (current, update) => {
          if (settled || update?.rowsAffected !== 1) {
            return abort(current);
          }
          complete = true;
        },
      );
      return;
    }
    tx.executeSql(
      effects.direction === 'forward'
        ? 'UPDATE phrases SET tsf=?, intf=?, dfcltF=?, mssF=? WHERE uid=?'
        : 'UPDATE phrases SET tsr=?, intr=?, dfcltR=?, mssR=? WHERE uid=?',
      effects.scheduling,
      (current, update) => {
        if (settled || update?.rowsAffected !== 1) {
          return abort(current);
        }
        current.executeSql(
          `INSERT INTO mssHistory(
            uid, answeredAt, direction, difficulty, mss,
            hintedWordCount, totalWordCount, fullPhraseHint
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
          effects.history,
          (next, history) => {
            if (history?.rowsAffected !== 1) {
              return abort(next);
            }
            insertSettings(next);
          },
        );
      },
    );
  }

  let settled = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  function clearWatchdog() {
    if (watchdog !== undefined) {
      clearTimeout(watchdog);
      watchdog = undefined;
    }
  }

  return new Promise((resolve, reject) => {
    function finish() {
      if (settled) {
        return false;
      }
      settled = true;
      clearWatchdog();
      return true;
    }
    function fail(kind: SqliteTransactionFatalKind, error: unknown) {
      if (finish()) {
        reject(new SqliteTransactionFatalError(kind, error));
      }
    }
    function armWatchdog() {
      clearWatchdog();
      watchdog = setTimeout(() => {
        fail(
          'callback-timeout',
          new Error('Missing SQLite transaction callback'),
        );
      }, MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS);
    }

    // Bound both queue wait and execution. BEGIN shares its batch with SELECT 1.
    armWatchdog();
    try {
      const pending = db.transaction(
        tx => {
          if (settled) {
            return abort(tx);
          }
          active = tx;
          armWatchdog();
          tx.executeSql('SELECT 1', [], writeEffects);
        },
        error => {
          if (settled) {
            return;
          }
          // Only the 6.0.1 transaction error callback following a started
          // transaction can confirm rollback. A Promise rejection cannot.
          const {kind} = classifySqliteTransactionFailure(error);
          if (kind === 'not-committed') {
            if (active?.finalized !== true || complete) {
              return fail('unclassified-outcome', error);
            }
            if (finish()) {
              resolve({status: 'not-committed', reason: error});
            }
            return;
          }
          fail(kind, error);
        },
        () => {
          if (!complete) {
            return fail(
              'unclassified-outcome',
              new Error('Incomplete transaction'),
            );
          }
          if (finish()) {
            resolve({status: 'committed'});
          }
        },
      );
      pending?.catch(error => fail('unclassified-outcome', error));
    } catch (error) {
      fail('unclassified-outcome', error);
    }
  });
}
