# Stage 5.6C.19B.3 — Android Native Driver Feasibility Audit

**Status:** source-level audit complete; native implementation/build not yet verified.  
**Application base:** c20f09b83b29de454f28521260919bb29af22383.  
**Spike branch:** experiment/stage-5-6c-19b-sqlite-driver-spike.  
**Production changes:** none.

## 1. Exact dependency and selected Android source

The application lockfile resolves react-native-sqlite-storage@6.0.1.

The upstream package source at commit b6aeac439b9d038bbb9d2e16812d512c38246775 contains two Android implementations:

- platforms/android — Android framework SQLiteDatabase.
- platforms/android-native — bundled io.liteglue JNI SQLite connector.

The package's react-native.config.js selects platforms/android by default. The application repository has no root react-native.config.js override, so the current autolinking path is the framework implementation. The NDK implementation is not currently selected.

## 2. Current DBRunner ownership model

In upstream 6.0.1 Android source:

- SQLitePlugin.dbrmap stores one DBRunner per database name.
- Each DBRunner owns a LinkedBlockingQueue of DBQuery objects.
- DBRunner.run() opens the database once and consumes queued DBQuery objects serially on its dedicated thread.
- executeSqlBatch() executes each query in the batch loop and records per-statement success/error results. A statement failure does not stop the loop; later statements in that same batch are still attempted.
- The NDK implementation has the same batch-loop behavior.
- The JavaScript layer serializes normal transactions through txLocks. A new atomic bridge operation must use this same admission queue; calling a new native method outside txLocks could interleave it with a legacy transaction spanning multiple native batches.

The existing DBRunner is a suitable single-thread owner for a new ATOMIC_TRANSACTION DBQuery action. It is not sufficient to keep using the existing batch executor unchanged.

## 3. Why the framework SQLiteDatabase path is insufficient

The framework implementation calls beginTransaction(), setTransactionSuccessful(), and endTransaction().

The Android framework implementation of SQLiteSession.endTransactionUnchecked() performs its Java-side transaction-stack bookkeeping before it issues the underlying COMMIT or ROLLBACK:

1. It removes the current transaction from mTransactionStack and recycles the transaction object.
2. It executes the underlying COMMIT or ROLLBACK.
3. It releases the SQLite connection in a finally block.

Consequently, if the underlying COMMIT throws, SQLiteDatabase.inTransaction() can already report false because the Java transaction stack has been cleared. That value is not equivalent to SQLite's sqlite3_get_autocommit() for the physical connection and cannot establish whether the failed COMMIT committed or automatically rolled back.

The framework connection pool may recycle a released connection unless it has been explicitly discarded or the pool has been closed. The public SQLiteDatabase API does not expose the exact sqlite3 handle or a public per-connection discard operation. Closing the whole database pool and permanently blocking that DBRunner is a possible conservative quarantine, but it is not a way to recover a definite COMMIT outcome.

Additional framework-path hazard: setTransactionSuccessful() sets the Java transaction's successful flag before closing open dependents. If that method throws after setting the flag, a subsequent endTransaction() can still commit. A generic catch-and-call-endTransaction cleanup is therefore not a safe rollback strategy.

Source references inspected: AOSP SQLiteSession.java (hasTransaction(), setTransactionSuccessful(), endTransactionUnchecked()) and SQLiteDatabase.java (inTransaction()). The transaction stack is popped before the underlying COMMIT/ROLLBACK call, and the connection is released in finally. Links: https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/database/sqlite/SQLiteSession.java and https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/database/sqlite/SQLiteDatabase.java. This is source-level evidence; exact behavior on every runtime from minSdk 23 onward remains a native-test requirement.

**Conclusion:** the framework SQLiteDatabase path can implement a single DBRunner work item and conservative unknown + quarantine after a COMMIT error. It cannot implement the desired same-connection autocommit inspection and conditional rollback after COMMIT error using only its public API.

## 4. NDK implementation: a promising alternative

The package's platforms/android-native path owns an io.liteglue.SQLiteConnection created by SQLiteConnector.newSQLiteConnection(). The connection is used on the DBRunner thread. The current wrapper exposes:

- prepareStatement() and statement bind/step methods;
- getTotalChanges();
- getLastInsertRowid();
- dispose().

It does not currently expose transaction state. Its lower-level C handle is private inside SQLGDatabaseHandle.

The upstream native driver source is liteglue/Android-sqlite-native-driver, commit b8e8c4fae0100f8a70e9e91cb51b645195d25aed. Its README identifies the bundled SQLite version as 3.20.1. The connector source is liteglue/Android-sqlite-connector, commit 8b79f4c42053bb800ba64aa47a6a11fa15c4031f.

A small native API extension can expose sqlite3_get_autocommit(db) through the existing JNI handle:

- add sqlc_db_get_autocommit() and sqlc_db_changes() to native/sqlc.h and native/sqlc.c;
- regenerate SQLiteNative.java with the existing GlueGen make regen target;
- bump SQLC_API_VERSION in the C header and generated Java class together, so an old .so is rejected at connector startup;
- extend SQLDatabaseHandle, SQLGDatabaseHandle, SQLiteConnection, and SQLiteGlueConnection with checked getAutoCommit() and getChanges() methods; getChanges() wraps sqlite3_changes() so row-count postconditions exclude trigger side effects;
- rebuild the native driver libraries and connector JAR, then replace only the copies under the isolated spike.

SQLite documents sqlite3_get_autocommit() as the way to detect whether certain statement errors automatically rolled back a transaction. This is exactly the missing state query (https://www.sqlite.org/c3ref/get_autocommit.html). sqlite3_changes() supplies the direct change count for the most recent DML statement (https://www.sqlite.org/c3ref/changes.html); sqlite3_total_changes() is not a substitute for an exact one-statement postcondition because it also counts trigger effects. sqlite3_close() semantics are documented at https://www.sqlite.org/c3ref/close.html.

The connector's dispose() calls sqlite3_close(). SQLite documents that a connection closed while a transaction is open is automatically rolled back, and that sqlite3_close() returns SQLITE_BUSY if unfinalized statements remain. The executor must finalize every statement before disposal and treat a failed disposal as quarantine, not as proof that the connection was destroyed.

## 5. Proposed NDK transaction lifecycle

All steps below run in one DBRunner work item, on the same SQLiteConnection:

    validate and freeze all request statements before enqueue
      -> verify initial getAutoCommit() == true
      -> execute BEGIN IMMEDIATE
      -> verify getAutoCommit() == false
      -> execute statements in order, stop on first error
      -> verify row-count postconditions
      -> execute COMMIT
      -> verify getAutoCommit() == true
      -> return one terminal result

Failure policy:

| Failure | State inspection / cleanup | Result |
|---|---|---|
| BEGIN error | Query autocommit. If false, attempt ROLLBACK and verify true. If state query/rollback is unproven, dispose and quarantine. No DML or COMMIT was issued. | not-committed; reusable only after clean state is confirmed |
| DML/postcondition error | COMMIT was never issued. If autocommit is false, ROLLBACK and verify true. If already true, SQLite automatically ended the transaction. If rollback/connection health is uncertain, dispose and quarantine. | not-committed |
| COMMIT succeeds and autocommit is true | No further SQL. | committed |
| COMMIT error and autocommit is false | ROLLBACK on the same connection; verify autocommit true. | not-committed only after confirmed rollback |
| COMMIT error and autocommit is true | Do not issue a blind ROLLBACK. The transaction ended, but autocommit alone does not prove whether it committed or was automatically rolled back. | unknown; dispose/quarantine |
| COMMIT error and autocommit query fails | Do not issue another SQL command on an untrusted connection. | unknown; dispose/quarantine |
| ROLLBACK error | Re-query autocommit. If still in transaction, disposal is required to force rollback; if disposal fails, keep the DBRunner quarantined. | not-committed if COMMIT was never issued; connection quarantined |
| dispose() fails | Keep the DBRunner as a quarantined sentinel and reject every later request for this DB name. | connection quarantined |

A successful getAutoCommit() == true after a failed COMMIT is not sufficient evidence of commit. It only establishes that no transaction is active.

## 6. Required JS/native queue integration

A direct new NativeModule method that bypasses txLocks is rejected.

The JavaScript API should enqueue an atomic-transaction task through the same SQLitePlugin.prototype.addTransaction() / txLocks[dbname] queue used by existing transactions and executeSql(). The task's start() submits exactly one native request.

- A missing callback leaves the JS queue slot occupied.
- A terminal reusable result releases the slot and starts the next queued task.
- A terminal quarantined result marks the DB name quarantined, rejects pending tasks, and does not start the next task.
- A malformed response or mismatched request token is treated as unknown + quarantine.
- The native method uses the error callback only for validation/rejection before the request is accepted. Once accepted, every completed operation returns one structured terminal result through the success callback, including unknown outcomes.

The native DBRunner must also have a quarantine state. It must reject future enqueue/open requests for the affected DB name and must not leave requests queued against a stopped thread.

## 7. Build and version risks

- The active application currently uses the framework platforms/android source. Selecting platforms/android-native requires an isolated autolinking override and a rebuilt package.
- The bundled NDK SQLite version is 3.20.1. It is old relative to current SQLite releases; compatibility, security maintenance, and upgrade cost must be assessed before production use.
- The native driver build uses GlueGen regeneration and ndk-build, not the application's current CMake/Vosk build. The actual NDK/Gradle integration is not verified.
- The package's prebuilt native libraries and connector JAR must be rebuilt together. The API-version check must reject mismatched Java and native binaries.
- ABIs must match the application's required arm64-v8a and armeabi-v7a.
- No Android build or device test has been run in this environment.

## 8. Executor implementation status

An isolated Java executor and io.liteglue adapter have been added under android-native/. The executor preflights SQL and binds before BEGIN, restricts this first spike to INSERT/UPDATE/DELETE/REPLACE, stops on the first statement error, reads actual autocommit state, conditionally rolls back, and disposes/quarantines on ambiguous outcomes. It uses sqlite3_changes() for direct row-count checks. Its Java smoke tests compile and run against fake connection interfaces; they do not exercise the JNI library or real Android SQLite.

The current io.liteglue prepareStatement() wrapper calls sqlite3_prepare_v2() with a null tail pointer. It therefore does not prove that a request SQL string contains exactly one statement. The native patch must add a single-statement prepare path that inspects SQLite's returned tail pointer, or the integration must constrain all statements to audited application constants and separately validate their one-statement form. The current DML keyword check is not a full SQL parser.

## 9. 19B.3 recommendation

**Prototype the NDK path first**, because it can expose the actual SQLite autocommit state with a small JNI API extension. Keep the framework path as a documented fallback only for conservative unknown + quarantine; do not claim that SQLiteDatabase.inTransaction() is a substitute for sqlite3_get_autocommit().

The Java executor and adapter are now present. The next increment is 19B.3B: apply the pinned native-driver and connector patches, regenerate the GlueGen Java/JNI interface, compile the native libraries for arm64-v8a and armeabi-v7a, rebuild sqlite-connector.jar, and compile the adapter against that real JAR. A reproducible GitHub Actions job and build script have been added. Do not modify production dependencies, autolinking, or application persistence code.

## 10. Evidence boundary

Verified by source inspection:

- app dependency lock resolves react-native-sqlite-storage@6.0.1;
- upstream package source and default Android path;
- DBRunner queue and batch-loop behavior;
- NDK connector's current public Java interface and C handle implementation;
- native driver source reports SQLite 3.20.1;
- Android framework transaction-stack ordering in AOSP source;
- SQLite's documented sqlite3_get_autocommit(), sqlite3_changes(), and sqlite3_close() semantics;
- isolated Java executor smoke tests pass in GitHub Actions;
- pinned-source build script and patch-application checks are prepared.

Not verified:

- successful execution of the corrected NDK build job and its patch application;
- loading the rebuilt native libraries in an Android process;
- installing or running the NDK variant in the application;
- behavior on Android API 23 through the current device API levels;
- actual injected IOERR/FULL/BUSY failures on a device;
- native library ABI coverage in the application build.
