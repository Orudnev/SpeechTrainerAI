import {migrateSpeechDb} from './speechDbMigrations';
import SQLite, {SQLiteDatabase} from 'react-native-sqlite-storage';
import {
  MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS,
  runTrainingTransaction,
} from './trainingTransaction';
export {
  MATCHED_SQLITE_TRANSACTION_TIMEOUT_MS,
  SqliteTransactionFatalError,
} from './trainingTransaction';
export type {SqliteTransactionFatalKind} from './trainingTransaction';
import { dataRows } from "../debug/testPhraseData";
import type {TrainingCommandRuntime} from '../application/TrainingCommandQueue';
import type {MssHistoryRecord} from '../tasks/mssAlgorithm';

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
  dfcltF?: 1 | 2 | 3 | 4;
  dfcltR?: 1 | 2 | 3 | 4;
  mssF?: number | null;
  mssR?: number | null;
  variants?: Tvariant[]; //"фонетические" синонимы
  tsf?: number; //timestamp последнего показа в прямом режиме
  tsr?: number; //timestamp последнего показа в обратном режиме
  intf?: number; //запланированный интервал повторения в прямом режиме (миллисекунд)
  intr?: number; //запланированный интервал повторения в обратном режиме 
};

export type SpItemExport = SpItem & {
  mssf: number; // MSS для прямого режима
  mssr: number; // MSS для обратного режима
};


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

  constructor(readonly operation: 'openDatabase' | 'executeSql' | 'migration') {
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
      transaction: callback => {
        operationalRuntime();
        // 6.0.1 appends reject/resolve after all supplied arguments.
        return nativeDb.transaction(callback);
      },
    };
    db = handle;
    return handle;
  }).finally(() => { openingDb = undefined; });
  return openingDb;
}

let initializing: Promise<void> | undefined;

export function initSpeechDb(): Promise<void> {
  if (!initializing) {
    initializing = openSpeechDb()
      .then(handle =>
        watchSqlite('migration', () =>
          migrateSpeechDb(handle, () => Boolean(runtime?.getFatalState())),
        ),
      )
      .finally(() => {
        initializing = undefined;
      });
  }
  return initializing;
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
      dfcltF: row.dfcltF ?? 4,
      dfcltR: row.dfcltR ?? 4,
      mssF: row.mssF ?? null,
      mssR: row.mssR ?? null,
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

/** Writes every persistent effect of one matched operation in a single SQLite transaction. */
export async function persistMatchedOperationTransaction(
  srcItem: Pick<SpItem,'uid'>,
  result: Pick<SpItem,'tsf'|'tsr'|'intf'|'intr'|'dfcltF'|'dfcltR'>,
  settingsPayload: Record<string, unknown>,
  mssHistory: MssHistoryRecord,
): Promise<{status: 'committed'} | {status: 'not-committed'; reason: unknown}> {
  const {uid} = srcItem;
  if (!uid) throw new TypeError('Missing phrase UID');
  const forward = mssHistory.direction === 'forward';
  const difficulty = forward ? result.dfcltF : result.dfcltR;
  const interval = forward ? result.intf : result.intr;
  if (difficulty == null || interval == null) throw new Error('Missing answer scheduling state');
  const scheduling = [mssHistory.answeredAt, interval, difficulty, mssHistory.mss, uid];
  const settings = JSON.stringify(settingsPayload);
  const db = await openSpeechDb();
  const history = [
    uid,
    mssHistory.answeredAt,
    mssHistory.direction,
    mssHistory.difficulty,
    mssHistory.mss,
    mssHistory.hintedWordCount,
    mssHistory.totalWordCount,
    mssHistory.fullPhraseHint ? 1 : 0,
  ];

  return runTrainingTransaction(db, settings, {
    kind: 'matched-operation',
    scheduling, direction:mssHistory.direction,
    history,
  });
}

// Import stays disabled until Cloud Sync can publish a consistent runtime projection.
export async function syncPhrasesRows(_rows: unknown[]): Promise<never> {
  throw new Error('Cloud Sync temporarily unavailable');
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
  await initSpeechDb();
  const db = await openSpeechDb();
  await db.executeSql('DELETE FROM phrases;');
  await insertSeedPhrases(db);
}

async function insertSeedPhrases(db: SQLiteDatabase) {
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
  await insertSeedPhrases(db);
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
