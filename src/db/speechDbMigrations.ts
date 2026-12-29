import type {
  SQLiteDatabase,
  SQLiteTransaction,
} from 'react-native-sqlite-storage';

// Index n upgrades user_version n to n + 1. Version 0 covers both empty
// databases and installations created before schema versioning.
const migrations: readonly (readonly string[])[] = [
  [
    `CREATE TABLE IF NOT EXISTS phrases (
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
    );`,
    `CREATE TABLE IF NOT EXISTS appSettings (
      settings TEXT DEFAULT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS result (
      uid TEXT,
      tsf INTEGER DEFAULT 0,
      tsr INTEGER DEFAULT 0,
      mssf REAL DEFAULT 0,
      mssr REAL DEFAULT 0
    );`,
    `ALTER TABLE phrases ADD COLUMN dfcltF INTEGER NOT NULL DEFAULT 4
      CHECK (dfcltF IN (1,2,3,4));`,
    `ALTER TABLE phrases ADD COLUMN dfcltR INTEGER NOT NULL DEFAULT 4
      CHECK (dfcltR IN (1,2,3,4));`,
    'ALTER TABLE phrases ADD COLUMN mssF INTEGER NULL CHECK (mssF BETWEEN 0 AND 100);',
    'ALTER TABLE phrases ADD COLUMN mssR INTEGER NULL CHECK (mssR BETWEEN 0 AND 100);',
    `CREATE TABLE mssHistory (
      uid TEXT NOT NULL CHECK (length(trim(uid)) > 0),
      answeredAt INTEGER NOT NULL CHECK (typeof(answeredAt) = 'integer' AND answeredAt >= 0),
      direction TEXT NOT NULL CHECK (direction IN ('forward', 'reverse')),
      difficulty INTEGER NOT NULL CHECK (difficulty IN (1,2,3,4)),
      mss INTEGER NOT NULL CHECK (mss BETWEEN 0 AND 100),
      hintedWordCount INTEGER NOT NULL CHECK (typeof(hintedWordCount) = 'integer' AND hintedWordCount BETWEEN 0 AND totalWordCount),
      totalWordCount INTEGER NOT NULL CHECK (typeof(totalWordCount) = 'integer' AND totalWordCount > 0),
      fullPhraseHint INTEGER NOT NULL CHECK (fullPhraseHint IN (0,1))
    );`,
    'CREATE INDEX mssHistory_uid_direction_time ON mssHistory(uid, direction, answeredAt);',
  ],
  [
    'DROP INDEX IF EXISTS mssHistory_uid_direction_time;',
    'ALTER TABLE mssHistory RENAME TO mssHistory_v1;',
    `CREATE TABLE mssHistory (
      uid TEXT NOT NULL CHECK (length(trim(uid)) > 0),
      answeredAt INTEGER NOT NULL CHECK (typeof(answeredAt) = 'integer' AND answeredAt >= 0),
      direction TEXT NOT NULL CHECK (direction IN ('forward', 'reverse')),
      difficulty INTEGER NOT NULL CHECK (difficulty IN (1,2,3,4)),
      mss REAL NOT NULL CHECK (mss BETWEEN 0 AND 100),
      hintedWordCount INTEGER NOT NULL CHECK (typeof(hintedWordCount) = 'integer' AND hintedWordCount BETWEEN 0 AND totalWordCount),
      totalWordCount INTEGER NOT NULL CHECK (typeof(totalWordCount) = 'integer' AND totalWordCount > 0),
      fullPhraseHint INTEGER NOT NULL CHECK (fullPhraseHint IN (0,1))
    );`,
    `INSERT INTO mssHistory(
      uid, answeredAt, direction, difficulty, mss,
      hintedWordCount, totalWordCount, fullPhraseHint
    )
    SELECT
      uid, answeredAt, direction, difficulty, mss,
      hintedWordCount, totalWordCount, fullPhraseHint
    FROM mssHistory_v1;`,
    'DROP TABLE mssHistory_v1;',
    'CREATE INDEX mssHistory_uid_direction_time ON mssHistory(uid, direction, answeredAt);',
    'DROP TABLE IF EXISTS result;',
  ],
  [
    `CREATE TABLE phrases_v3 (
      uid TEXT PRIMARY KEY, topic TEXT NOT NULL, q TEXT NOT NULL, a TEXT NOT NULL,
      variants TEXT DEFAULT NULL,
      dfcltF INTEGER NOT NULL DEFAULT 4 CHECK (dfcltF IN (1,2,3,4)),
      dfcltR INTEGER NOT NULL DEFAULT 4 CHECK (dfcltR IN (1,2,3,4)),
      mssF REAL NULL CHECK (mssF BETWEEN 0 AND 100),
      mssR REAL NULL CHECK (mssR BETWEEN 0 AND 100),
      tsf INTEGER DEFAULT 0, tsr INTEGER DEFAULT 0,
      intf INTEGER DEFAULT 0, intr INTEGER DEFAULT 0
    );`,
    `INSERT INTO phrases_v3(uid,topic,q,a,variants,dfcltF,dfcltR,mssF,mssR,tsf,tsr,intf,intr)
    SELECT uid,topic,q,a,variants,dfcltF,dfcltR,mssF,mssR,tsf,tsr,intf,intr FROM phrases;`,
    `DROP TABLE phrases;`,
    `ALTER TABLE phrases_v3 RENAME TO phrases;`,
  ],
];

const readVersion = 'PRAGMA user_version;';

export async function migrateSpeechDb(
  db: SQLiteDatabase,
  stopped: () => boolean,
): Promise<void> {
  const [result] = await db.executeSql(readVersion);
  const version = result.rows.item(0)?.user_version;
  if (
    !Number.isSafeInteger(version) ||
    version < 0 ||
    version > migrations.length
  ) {
    throw new Error(
      `Unsupported SQLite user_version ${version}; latest supported version is ${migrations.length}`,
    );
  }

  for (let from = version; from < migrations.length; from++) {
    const statements = migrations[from];
    const target = from + 1;
    let step = 0;
    let verified = false;

    // Driver 6.0.1 swallows exceptions thrown by statement callbacks.
    // A failing SQL statement instead makes the driver issue ROLLBACK.
    function abort(tx: SQLiteTransaction) {
      tx.executeSql("SELECT RAISE(ABORT, 'Invalid schema migration');", []);
    }

    function next(tx: SQLiteTransaction) {
      if (stopped()) return abort(tx);
      if (step < statements.length) {
        tx.executeSql(statements[step++], [], next);
        return;
      }
      tx.executeSql(`PRAGMA user_version = ${target};`, [], current => {
        current.executeSql(readVersion, [], (last, check) => {
          if (stopped() || check.rows.item(0)?.user_version !== target)
            return abort(last);
          verified = true;
        });
      });
    }

    try {
      // Only a read shares the BEGIN batch. Never dispatch DDL if BEGIN fails.
      await db.transaction(tx => {
        tx.executeSql(readVersion, [], (current, check) => {
          if (check.rows.item(0)?.user_version !== from) return abort(current);
          next(current);
        });
      });
      if (!verified) throw new Error('Missing version confirmation');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `SQLite migration ${from} -> ${target} failed at step ${step}: ${detail}`,
      );
    }
  }
}
