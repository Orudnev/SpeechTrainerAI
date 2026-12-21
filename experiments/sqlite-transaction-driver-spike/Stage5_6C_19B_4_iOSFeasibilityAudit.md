# Stage 5.6C.19B.4 — iOS Native Driver Feasibility Audit

**Status:** source-level audit complete; isolated Objective-C executor and macOS SQLite smoke tests added. No Xcode app build or iOS device test has been run.  
**Application base:** c20f09b83b29de454f28521260919bb29af22383.  
**Upstream package:** react-native-sqlite-storage 6.0.1, source commit b6aeac439b9d038bbb9d2e16812d512c38246775.  
**Production changes:** none.

## 1. iOS implementation and SQLite runtime

The app repository contains an iOS project and Podfile. The Podfile uses React Native autolinking. There is no committed ios/Podfile.lock in the inspected master tree, so the exact CocoaPods resolution and SQLite runtime are not pinned by a lockfile.

The upstream react-native-sqlite-storage podspec:

- compiles platforms/ios/*.{h,m};
- links the system sqlite3 library;
- declares an iOS deployment target of 8.0;
- does not vendor a private SQLite amalgamation for iOS.

Therefore iOS uses the SQLite implementation supplied by the operating system. The exact runtime SQLite version depends on the iOS version. sqlite3_get_autocommit() and sqlite3_changes() are long-standing SQLite APIs and are available in the iOS deployment range declared by this podspec, but the exact runtime version must still be recorded in a device/simulator test.

## 2. Existing native serialization

In SQLite.m:

- runInBackground dispatches work to a global concurrent dispatch queue.
- open, close, attach, delete, executeSqlBatch, and executeSql use @synchronized(self).
- executeSqlBatch holds @synchronized(self) around the complete loop over the batch.
- executeSqlWithDict uses the same openDBs dictionary and sqlite3* handle.
- openDBs stores dbPointer and dbPath per database name.

The queue is not a dedicated serial dispatch queue, and a later call may run on a different worker thread. However, @synchronized(self) serializes all database operations through this SQLite module instance. An atomic transaction method can execute BEGIN, all DML, COMMIT/ROLLBACK, autocommit inspection, and finalization inside one @synchronized(self) block, on one worker thread and one sqlite3* handle. Existing executeSqlBatch/executeSql calls cannot interleave while that block is held.

This is a viable native ownership boundary for the prototype. It serializes all databases globally, which is conservative but may reduce concurrency; no additional native queue is required for the first spike.

## 3. Existing failure behavior and gaps

### Batch execution continues after errors

executeSqlBatch iterates over every statement in executes. If executeSqlWithDict returns an error for one statement, the method appends an error result and continues to the next statement. It then invokes the success callback with the result array.

This is not an atomic transaction executor. The new method must stop on the first failed statement and must return one transaction-level terminal result.

### Existing statement API does not validate one-statement SQL

executeSqlWithDict calls sqlite3_prepare_v2(db, sql_stmt, -1, &statement, NULL). Passing NULL for the tail pointer means it does not verify that the supplied SQL text contains only one statement. It also uses sqlite3_total_changes() deltas for rowsAffected, which include trigger effects.

The atomic executor should prepare one statement at a time with a non-NULL tail pointer, reject any non-whitespace/comment SQL tail, and use sqlite3_changes() immediately after each completed DML statement for direct row-count postconditions.

### Close path does not inspect sqlite3_close result

The existing close method calls sqlite3_close(db), ignores its return code, removes the database from openDBs, and reports success. This is not sufficient for quarantine. sqlite3_close() can return SQLITE_BUSY if prepared statements remain unfinalized. A quarantined handle must not be treated as closed unless sqlite3_close returns SQLITE_OK.

The atomic executor must finalize every sqlite3_stmt before close. If sqlite3_close fails, retain a quarantined sentinel for that database name and reject subsequent work. Do not remove the only reference to a still-open handle.

### Open and ordinary execution do not know quarantine state

open reuses any existing openDBs entry with a dbPointer. executeSqlWithDict checks only that the entry and pointer exist. Both paths must reject a database entry marked quarantined. Otherwise a later operation could reuse a connection whose COMMIT/ROLLBACK outcome or health is unresolved.

## 4. Native API design

Add an Objective-C bridge method in SQLite.m:

- executeAtomicTransaction(options, success, error);
- getAtomicTransactionStatus(requestToken, success, error).

The atomic request contains an ephemeral requestToken, database name, and a fully prepared array of SQL strings and parameter arrays. No JS callback may append SQL after the transaction starts.

The native method should:

1. Register requestToken as accepted in a process-local registry before dispatching work.
2. Run on the existing background execution path.
3. Acquire @synchronized(self) once for the entire transaction.
4. Reject missing, closed, or quarantined database entries.
5. Confirm sqlite3_get_autocommit(db) == 1 before BEGIN.
6. Preflight every DML statement with sqlite3_prepare_v2 and parameter binding, inspect the returned tail pointer for additional statements, then finalize the preflight statement. No DML occurs during preflight.
7. Execute BEGIN IMMEDIATE on the same sqlite3* handle.
8. Verify sqlite3_get_autocommit(db) == 0.
9. Execute prepared DML statements in order, stepping to SQLITE_DONE, checking sqlite3_changes(db), and finalizing each statement. Stop at the first error.
10. Execute COMMIT. If it succeeds and sqlite3_get_autocommit(db) == 1, return committed.
11. On a statement/postcondition error, COMMIT has not been issued. If a transaction is active, attempt ROLLBACK and verify autocommit is restored. A confirmed rollback permits connection reuse. If SQLite already auto-rolled back, outcome is not-committed but connection should be quarantined conservatively.
12. On a COMMIT error, inspect sqlite3_get_autocommit(db). If still 0, attempt ROLLBACK on the same handle and return not-committed only after confirmed rollback. If it is 1, do not issue a blind ROLLBACK; outcome is unknown and the handle is quarantined.
13. Store one immutable terminal result in the process-local registry and invoke exactly one success callback with that result. Unknown is a terminal business outcome, not a bridge error.
14. On quarantine, close the handle and inspect sqlite3_close's return code. If close fails, retain the handle in a quarantined openDBs entry. In either case reject later open/execute/attach work for that DB name until an explicit recovery/reopen policy is designed.

The iOS system SQLite API already exposes sqlite3_get_autocommit() and sqlite3_changes(); unlike the Android framework SQLiteDatabase path, no JNI or custom SQLite build is needed.

## 5. Process-local terminal status

The module can maintain:

- in-flight request tokens;
- a bounded map of terminal results;
- a quarantined database-name set or state in openDBs.

The status query acquires @synchronized(self). If the transaction is still running, the query waits for the atomic method to release the lock, then returns the stored terminal result. If it runs before the transaction block acquires the lock, it may return pending; it must not retry SQL.

Retain terminal results for a bounded period/count. Never evict an in-flight request. This registry is process-local transport correlation only; it is not a durable receipt, operation ID, deduplication key, or restart recovery mechanism.

## 6. JavaScript txLocks integration

The upstream lib/sqlite.core.js has a per-database txLocks queue:

- addTransaction enqueues transaction objects;
- startNextTransaction sets inProgress and starts one item;
- SQLitePluginTransaction.start() invokes the callback and then run();
- finish/abort release inProgress and start the next queued item.

The atomic JS wrapper must enqueue an atomic transaction task through this same addTransaction/txLocks owner. It must not call the native method outside the queue or create a second JS queue.

On a reusable terminal result, release inProgress and start the next task. On a quarantined result, mark the database quarantined, abort/reject queued tasks, and do not start the next task. If no native response arrives, keep the queue slot owned and query process-local status; do not release on timeout alone.

## 7. Platform-specific failure matrix

| Failure | Native inspection/cleanup | Business result | Connection |
|---|---|---|---|
| BEGIN error, autocommit remains 1 | No DML or COMMIT; conservatively close/quarantine after engine error | not-committed | quarantined |
| BEGIN error, autocommit 0 | ROLLBACK on same handle; verify autocommit 1 | not-committed if confirmed | reusable only after confirmed rollback |
| DML error, autocommit 0 | Stop remaining SQL; ROLLBACK; verify autocommit 1 | not-committed if confirmed | reusable |
| DML error, autocommit 1 | SQLite already ended the transaction; COMMIT was never sent | not-committed | quarantined |
| COMMIT succeeds, autocommit 1 | No cleanup | committed | reusable |
| COMMIT error, autocommit 0 | Conditional ROLLBACK; verify autocommit 1 | not-committed if confirmed | reusable |
| COMMIT error, autocommit 1 | Do not blindly rollback | unknown | quarantined |
| ROLLBACK error | Inspect autocommit; close and quarantine | not-committed if COMMIT was never issued; otherwise unknown | quarantined |
| sqlite3_close returns SQLITE_BUSY | Keep handle quarantined; reject all future work | unchanged business result | quarantined |
| Native callback missing | Query process-local terminal status; never resubmit SQL | pending until status found | owned/unavailable |

## 8. iOS implementation risks

1. @synchronized(self) serializes all databases, not just the selected DB. This is safe for the spike but may reduce concurrency.
2. The native module currently stores raw sqlite3 pointers in NSValue. Quarantine must preserve the pointer if sqlite3_close fails; removing the dictionary entry would leak an inaccessible live connection.
3. The existing close method ignores sqlite3_close's return code. The atomic implementation must not reuse this method for uncertain handles.
4. The system SQLite version varies by iOS release. The app repository has no Podfile.lock, so the runtime version is not pinned in source control.
5. The existing SQLite.m has no transaction-level status registry. The requestToken registry must be bounded and process-local.
6. Xcode/macOS build and simulator/device fault injection have not been run in this environment.

## 9. 19B.4 conclusion

**iOS is technically more straightforward than Android.** The required autocommit and direct-change-count APIs already exist in the system SQLite library, and the current native module has a global synchronization boundary that can protect a complete transaction work item.

The iOS implementation still needs a source patch, JS txLocks integration, quarantine-aware open/execute/close behavior, and a macOS Xcode build. Source inspection alone is not runtime verification.

An isolated helper has now been added under ios/SQLiteAtomicTransactionExecutor.{h,m}. It uses sqlite3_prepare_v2() with tail inspection to reject multi-statement payloads, preflights and binds all DML before BEGIN, executes the batch on the supplied handle, uses sqlite3_changes() for row-count expectations, and classifies rollback/COMMIT outcomes using sqlite3_get_autocommit(). A macos-latest CI job compiles this helper against Foundation + system SQLite and runs in-memory commit/rollback/postcondition/multi-statement smoke tests. This helper is not yet wired into upstream SQLite.m or JS txLocks, and its macOS smoke tests are not an iOS device test. No production source has been modified.
