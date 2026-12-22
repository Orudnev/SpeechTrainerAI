import SQLite, { SQLiteDatabase, SQLiteTransaction } from "react-native-sqlite-storage";
import {classifySqliteTransactionFailure} from './sqliteTransactionOutcome';
import { dataRows } from "../debug/testPhraseData";
import type {TrainingCommandRuntime} from '../application/TrainingCommandQueue';
import { getTaskMss } from "../tasks/taskScoring";

SQLite.enablePromise(true);

/**
 * Generate pseudo UID
 */
export function generatePseudoUniqueId() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const timestamp = Date.now()
    .toString(36)
    .toUpperCase()
    .slice(-4);

  const randomPart = Array.from({ length: 4 }, () =>
    chars[Math.floor(Math.random() * chars.length)]
  ).join("");

  return timestamp + randomPart;
}

/**
 * ✅ New Variant structure
 */
export type Tvariant = {
  word: string;
  variants: string[];
};

/**
 * SpItem type
 */
export type SpItem = {
  uid: string;
  topic: string;
  q: string;
  a: string;
  variants?: Tvariant[]; //"фонетические" синонимы
  cntf?: number; //количество показов в прямом режиме
  cntr?: number; //количество показов в обратном режиме
  df?: number; // Средняя продолжительность ответа в миллисекундах в прямом режиме
  dr?: number; // Средняя продолжительность ответа в миллисекундах в обратном режиме
  dwf?: number; // Среднее количество миллисекунд приходящаяся на одно слово ответа п в прямом режиме
  dwr?: number; // Среднее количество миллисекунд приходящаяся на одно слово ответа п в обратном режиме
  tsf?: number; //timestamp последнего показа в прямом режиме
  tsr?: number; //timestamp последнего показа в обратном режиме
  correctf?: number; //количество правильных ответов в прямом режиме
  correctr?: number; //количество правильных ответов в обратном режиме
  streakf?: number; //текущая серия правильных ответов в прямом режиме
  streakr?: number; //текущая серия правильных ответов в обратном режиме
  intf?: number; //запланированный интервал повторения в прямом режиме (миллисекунд)
  intr?: number; //запланированный интервал повторения в обратном режиме 
};

export type SpItemExport = SpItem & {
  mssf: number; // MSS для прямого режима
  mssr: number; // MSS для обратного режима
};


export function MSS(row: SpItem, isReverse = false) {
  return getTaskMss(row, isReverse);
}

export type SpItemResult = Pick<
  SpItem,
  "cntf" | "cntr" | "df" | "dr" | "dwf" | "dwr" | "tsf" | "tsr" | "correctf" | "correctr" | "streakf" | "streakr" | "intf" | "intr"
>;

export const MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS = 60_000;

type FatalRuntime = Pick<TrainingCommandRuntime, 'getFatalState' | 'enterFatalState' | 'subscribeFatalState'>;
let runtime: FatalRuntime | undefined;
let db: SQLiteDatabase | null = null;
let openingDb: Promise<SQLiteDatabase> | undefined;

export function registerSpeechDbRuntime(owner: FatalRuntime): void {
  if (runtime && runtime !== owner) throw new Error('SQLite runtime already registered');
  runtime = owner;
}

function operationalRuntime(): FatalRuntime {
  if (!runtime) throw new Error('SQLite runtime is not registered');
  const fatal = runtime.getFatalState();
  if (fatal) throw fatal.reason;
  return runtime;
}

export class SqliteCallbackTimeoutError extends Error {
  readonly requiresFatalShutdown = true;
  readonly kind = 'callback-timeout';

  constructor(readonly operation: 'openDatabase' | 'executeSql') {
    super(`SQLite ${operation} outcome unknown after ${MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS} ms`);
    this.name = 'SqliteCallbackTimeoutError';
  }
}

// Start the deadline before dispatch, including time spent in the driver queue.
// A fatal transition rejects all outstanding waits. It cannot cancel native SQL.
function watchSqlite<T>(
  operation: SqliteCallbackTimeoutError['operation'],
  dispatch: () => Promise<T>,
): Promise<T> {
  const owner = operationalRuntime();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) owner.enterFatalState(new SqliteCallbackTimeoutError(operation));
    }, MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS);
    const unsubscribe = owner.subscribeFatalState(state => fail(state.reason));

    function finish(): boolean {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      return true;
    }
    function fail(error: unknown) {
      if (finish()) reject(error);
    }
    try {
      dispatch().then(value => {
        if (finish()) resolve(value);
      }, fail);
    } catch (error) {
      fail(error);
    }
  });
}

function openNativeDb(): Promise<SQLiteDatabase> {
  // 6.0.1 resolves the Promise with a handle before native open succeeds.
  // Only the explicit callbacks confirm open. Also observe setup rejections.
  return new Promise((resolve, reject) => {
    SQLite.openDatabase({name: 'speechtrainer.db', location: 'default'}, resolve, reject)
      .catch(reject);
  });
}

export function openSpeechDb(): Promise<SQLiteDatabase> {
  try {
    operationalRuntime();
  } catch (error) {
    return Promise.reject(error);
  }
  if (db) return Promise.resolve(db);
  if (openingDb) return openingDb;

  openingDb = watchSqlite('openDatabase', openNativeDb).then(nativeDb => {
    operationalRuntime();
    const handle: SQLiteDatabase = {
      executeSql: (statement, params) =>
        watchSqlite('executeSql', () => nativeDb.executeSql(statement, params)),
      transaction: (callback, error, success) => {
        operationalRuntime();
        return nativeDb.transaction(callback, error, success);
      },
    };
    db = handle;
    return handle;
  }).finally(() => { openingDb = undefined; });
  return openingDb;
}

/**
 * Init schema
 */
export async function initSpeechDb() {
  const db = await openSpeechDb();

  await db.executeSql(`
    CREATE TABLE IF NOT EXISTS phrases (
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
  `);

  await db.executeSql(`
    CREATE TABLE IF NOT EXISTS appSettings (
      settings TEXT DEFAULT NULL
    );
  `);

  await db.executeSql(`
    CREATE TABLE IF NOT EXISTS result (
      uid TEXT,
      tsf INTEGER DEFAULT 0,
      tsr INTEGER DEFAULT 0,
      mssf REAL DEFAULT 0,
      mssr REAL DEFAULT 0
    );
  `);


}


/**
 * Load all phrases
 */
export async function loadAllPhrases(): Promise<SpItem[]> {
  const db = await openSpeechDb();

  const res = await db.executeSql(`SELECT * FROM phrases ORDER BY topic;`);

  const rows = res[0].rows;
  const items: SpItem[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows.item(i);
    items.push({
      ...row,
      variants: row.variants
        ? JSON.parse(row.variants)
        : [],
    });
  }
  return items;
}

/**
 * Save variants into DB
 */
export async function saveVariantsToPhrase(
  uid: string,
  variants: Tvariant[]
) {
  const db = await openSpeechDb();

  await db.executeSql(
    `UPDATE phrases SET variants=? WHERE uid=?`,
    [JSON.stringify(variants), uid]
  );
}

/**
 * Save learning result into DB
 */
export async function saveResult(
  srcItem: SpItem,
  result: SpItemResult
) {
  const uid = srcItem.uid;
  const db = await openSpeechDb();

  await db.executeSql(
    `UPDATE phrases
      SET cntf=?, cntr=?, df=?, dr=?, dwf=?, dwr=?, tsf=?, tsr=?, correctf=?, correctr=?, streakf=?, streakr=?, intf=?, intr=?
      WHERE uid=?`,
    [
      result.cntf ?? 0,
      result.cntr ?? 0,
      result.df ?? 0,
      result.dr ?? 0,
      result.dwf ?? 0,
      result.dwr ?? 0,
      result.tsf ?? 0,
      result.tsr ?? 0,
      result.correctf ?? 0,
      result.correctr ?? 0,
      result.streakf ?? 0,
      result.streakr ?? 0,
      result.intf ?? 0,
      result.intr ?? 0,
      uid,
    ]
  );

  const newResultRow = { ...srcItem, ...result };
  await db.executeSql(
    `INSERT INTO result(uid, tsf, tsr, mssf, mssr) VALUES (?, ?, ?, ?, ?);`,
    [
      uid,
      newResultRow.tsf ?? 0,
      newResultRow.tsr ?? 0,
      MSS(newResultRow, false),
      MSS(newResultRow, true),
    ]
  );
  console.log(`saveResult() : ${newResultRow.a} \r\nmssf:${MSS(newResultRow, false)}, ${MSS(newResultRow, true)}`);
}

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
    super(kind === 'callback-timeout'
      ? `SQLite transaction did not complete within ${MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS} ms`
      : `SQLite transaction ended with an unconfirmed outcome: ${kind}`);
    this.name = 'SqliteTransactionFatalError';
  }
}

/** Writes every persistent effect of one matched operation in a single SQLite transaction. */
export async function persistMatchedOperationTransaction(
  srcItem: SpItem,
  result: SpItemResult,
  settingsPayload: Record<string, unknown>,
): Promise<{status: 'committed'} | {status: 'not-committed'; reason: unknown}> {
  const uid = srcItem.uid;
  const db = await openSpeechDb();
  const newResultRow = {...srcItem, ...result};
  // Prepare values before BEGIN. The driver logs exceptions in statement
  // success callbacks without treating them as transaction failures.
  const settings = JSON.stringify(settingsPayload);
  const history = [uid, newResultRow.tsf ?? 0, newResultRow.tsr ?? 0,
    MSS(newResultRow, false), MSS(newResultRow, true)];
  const statistics = [result.cntf ?? 0, result.cntr ?? 0, result.df ?? 0, result.dr ?? 0,
    result.dwf ?? 0, result.dwr ?? 0, result.tsf ?? 0, result.tsr ?? 0,
    result.correctf ?? 0, result.correctr ?? 0, result.streakf ?? 0,
    result.streakr ?? 0, result.intf ?? 0, result.intr ?? 0, uid];

  function cleanSettings(tx: SQLiteTransaction, inserted: {insertId?: number; rowsAffected: number}) {
    if (timedOut) {
      requestLateRollback(tx);
      return;
    }
    const id = inserted.insertId;
    if (inserted.rowsAffected !== 1 || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
      // 6.0.1 aborts on SQL errors, not JS throws. RAISE outside a trigger
      // always fails preparation, forcing the driver's normal ROLLBACK path.
      tx.executeSql("SELECT RAISE(ABORT, 'Invalid appSettings insert result');", []);
      return;
    }
    tx.executeSql('DELETE FROM appSettings WHERE rowid <> ?;', [id]);
  }

  function insertSettings(tx: SQLiteTransaction) {
    if (timedOut) {
      requestLateRollback(tx);
      return;
    }
    tx.executeSql('INSERT INTO appSettings(settings) VALUES(?);', [settings], cleanSettings);
  }

  function insertHistory(tx: SQLiteTransaction) {
    if (timedOut) {
      requestLateRollback(tx);
      return;
    }
    tx.executeSql('INSERT INTO result(uid, tsf, tsr, mssf, mssr) VALUES (?, ?, ?, ?, ?);',
      history, insertSettings);
  }

  let timedOut = false;
  let settled = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;

  function clearWatchdog() {
    if (watchdog !== undefined) {
      clearTimeout(watchdog);
      watchdog = undefined;
    }
  }

  function requestLateRollback(tx: SQLiteTransaction) {
    // The native request already in flight cannot be cancelled. If its callback
    // arrives after timeout and the transaction is still open, enqueue a SQL
    // failure so the driver's own abort path attempts ROLLBACK instead of
    // committing only a prefix of the matched-operation statements.
    try {
      tx.executeSql("SELECT RAISE(ABORT, 'Matched transaction watchdog expired');", []);
    } catch {
      // The driver may already have finalized COMMIT/ROLLBACK. The outcome
      // remains fatal and is recovered only by a fresh process on next launch.
    }
  }

  return new Promise((resolve, reject) => {
    const expireWatchdog = () => {
      timedOut = true;
      rejectOnce(new SqliteTransactionFatalError('callback-timeout', new Error(
        `No transaction callback within ${MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS} ms`,
      )));
    };
    const armWatchdog = () => {
      clearWatchdog();
      watchdog = setTimeout(expireWatchdog, MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS);
    };
    const resolveOnce = (value: {status: 'committed'} | {status: 'not-committed'; reason: unknown}) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      resolve(value);
    };
    const rejectOnce = (error: SqliteTransactionFatalError) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      reject(error);
    };

    // This first deadline also detects a transaction that never leaves the
    // driver's per-database queue. It is reset when the transaction callback
    // begins, so queue wait and native execution each get a bounded interval.
    armWatchdog();
    try {
      db.transaction((transaction: SQLiteTransaction) => {
        clearWatchdog();
        if (timedOut) {
          requestLateRollback(transaction);
          return;
        }
        armWatchdog();

        // BEGIN shares its native batch with the initial statements. Keep that
        // batch read-only so a failed BEGIN cannot leave an autocommitted UPDATE.
        transaction.executeSql('SELECT 1', [], tx => {
          if (timedOut) {
            requestLateRollback(tx);
            return;
          }
          tx.executeSql(
            `UPDATE phrases
              SET cntf=?, cntr=?, df=?, dr=?, dwf=?, dwr=?, tsf=?, tsr=?, correctf=?, correctr=?, streakf=?, streakr=?, intf=?, intr=?
              WHERE uid=?`,
            statistics, insertHistory,
          );
        });
      },
      error => {
        if (timedOut) return;
        const classification = classifySqliteTransactionFailure(error);
        if (classification.kind === 'not-committed') {
          resolveOnce({status: 'not-committed', reason: error});
          return;
        }
        rejectOnce(new SqliteTransactionFatalError(classification.kind, error));
      },
      () => resolveOnce({status: 'committed'}));
    } catch (error) {
      rejectOnce(new SqliteTransactionFatalError('unclassified-outcome', error));
    }
  });
}

/**
 * Sync rows with phrases table
 */
export async function syncPhrasesRows(rows: any[]) {
  const db = await openSpeechDb();

  for (const row of rows) {
    const existing = await db.executeSql(
      `SELECT uid FROM phrases WHERE uid=? LIMIT 1`,
      [row.uid]
    );
    let variantsArray = [];
    try {
      variantsArray = JSON.parse(row.variants ?? []);
    } catch (e) {
      console.log(`Wrong value format of ${row.variants} for uid ${row.uid}`);
    }
    let variants = JSON.stringify(variantsArray);
    if (existing[0].rows.length > 0) {
      await db.executeSql(
        `UPDATE phrases
          SET topic=?, q=?, a=?, variants=?, cntf=?, cntr=?, df=?, dr=?, dwf=?, dwr=?, tsf=?, tsr=?, correctf=?, correctr=?, streakf=?, streakr=?, intf=?, intr=?
          WHERE uid=?`,
        [
          row.topic,
          row.q,
          row.a,
          variants,
          row.cntf ?? 0,
          row.cntr ?? 0,
          row.df ?? 0,
          row.dr ?? 0,
          row.dwf ?? 0,
          row.dwr ?? 0,
          row.tsf ?? null,
          row.tsr ?? null,
          row.correctf ?? 0,
          row.correctr ?? 0,
          row.streakf ?? 0,
          row.streakr ?? 0,
          row.intf ?? 0,
          row.intr ?? 0,
          row.uid,
        ]
      );

      continue;
    }

    await db.executeSql(
      `INSERT INTO phrases(
        uid, topic, q, a, variants, cntf, cntr, df, dr, dwf, dwr, tsf, tsr
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      [
        row.uid,
        row.topic,
        row.q,
        row.a,
        variants,
        row.cntf ?? 0,
        row.cntr ?? 0,
        row.df ?? 0,
        row.dr ?? 0,
        row.dwf ?? 0,
        row.dwr ?? 0,
        row.tsf ?? null,
        row.tsr ?? null,
      ]
    );
  }
}

/**
 * Reverse mode helper
 */
export function toReverse(item: SpItem): SpItem {
  return {
    ...item,
    q: item.a,
    a: item.q,
  };
}


export async function dropPhrasesTable() {
  const db = await openSpeechDb();

  await db.executeSql("DROP TABLE IF EXISTS phrases;");

  console.log("💥 Table phrases dropped");
}

export async function reseedDb() {
  await dropPhrasesTable();
  await initSpeechDb();
  const db = await openSpeechDb();
  for (const item of dataRows.data) {
    await db.executeSql(
      `INSERT INTO phrases(uid, topic, q, a)
         VALUES(?, ?, ?, ?);`,
      [item.Uid, item.SheetName, item.Ru, item.En]
    );
  }
  console.log("🌱 Database reseeded");
}

export async function seedSpeechDbIfEmpty() {
  const db = await openSpeechDb();

  const res = await db.executeSql(`SELECT COUNT(*) as cnt FROM phrases;`);
  const count = res[0].rows.item(0).cnt;

  if (count > 0) return;

  console.log("Seeding database...");
  await reseedDb();
}

export async function executeSql(sql: string) {
  const db = await openSpeechDb();
  const res = await db.executeSql(sql);
  const rows = res[0].rows;
  for (let i = 0; i < rows.length; i++) {
    const row = rows.item(i);
    console.log(JSON.stringify(row));
  }
}
