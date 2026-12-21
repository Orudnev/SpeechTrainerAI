# Stage 5.6C.19B.5 — Android lifecycle hardening

Status: isolated Android spike only; no production integration authorized.

## Scope decision

iOS implementation and iOS CI are out of scope. The earlier Objective-C draft sources were removed. This stage continues only with the Android NDK-backed driver and its React Native JS bridge.

## CI baseline

Baseline workflow run [50831523594](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50831523594) completed successfully:
- Node transaction harness: 16 tests passed.
- Java executor smoke tests: 7 passed.

After the additional JS/native lifecycle tests, workflow run [50837029727](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50837029727) completed its transaction-harness job successfully:
- Node transaction harness: 22 tests passed, 0 failed.
- Java executor/registry smoke tests: 11 passed.
- Its Android native/app-build job was still running when this document was updated.
- Android NDK driver build completed.
- React Native Android debug APK assembled against the isolated fork.
- APK inspection confirmed native driver libraries for both supported ABIs were packaged.

This verifies compilation and packaging, not runtime behavior on a physical device or emulator.

## Additional lifecycle findings

### 1. DBRunner could exit after an unexpected query failure

The original DBRunner loop caught an exception around the entire queue loop and then returned. An unexpected exception could therefore terminate the sole connection owner while queued operations and close requests remained unprocessed.

Change:
- DBRunner now processes one queue item at a time.
- Unexpected query failures quarantine the connection and are handled without abandoning the queue owner.
- An unexpected failure associated with an accepted atomic request attempts to publish an UNKNOWN/QUARANTINED terminal status through the process-local registry.
- failClosed(null, error) now creates an explicit quarantined result when the native handle is unavailable, instead of relying on a secondary null-disposal exception.

### 2. Native dispose failure was silently reported as a successful close

The NDK SQLiteDatabaseNDK.closeDatabaseNow() swallowed dispose() exceptions. DBRunner could then remove itself from dbrmap and report close success although native disposal had not been confirmed.

Change:
- Dispose failure now propagates as an unchecked close failure.
- DBRunner retains its quarantined registry entry and remains alive when close fails.
- A later close request can retry disposal.
- The runner is removed from dbrmap only after disposal returns successfully.
- Success-callback exceptions are handled separately from native disposal, so they cannot cause a second close attempt after the handle was already closed.

### 3. closeAllOpenDatabases disposed handles outside their owner thread

The previous cleanup path directly disposed each connection from the caller thread, then stopped and removed the DBRunner. That could race an in-flight statement or atomic transaction.

Change:
- Cleanup now enqueues a close request to each DBRunner.
- The DBRunner remains the sole owner of its connection and performs disposal on its own thread.
- The cleanup caller no longer removes runner entries before disposal has completed.

### 4. JavaScript close removed the database handle before native confirmation

The JS close() path deleted openDBs[dbname] before the native close callback. A failed native close made a retry through the same JS handle impossible.

Change:
- JS removes the handle only after native close success.
- On close failure, the handle remains addressable and is marked QUARANTINED, permitting another close attempt but preventing normal SQL admission.

### 5. Native quarantine admission errors were not reflected in JS state

An atomic request rejected by native because its DBRunner was quarantined previously released the JS queue as an ordinary admission error. JS could then attempt to start queued work against a native quarantined runner.

Change:
- A native admission error explicitly identifying quarantine now marks the JS handle QUARANTINED and aborts all queued transactions.
- Queue callbacks are isolated individually: one consumer callback throwing cannot prevent later queued requests from receiving rejection callbacks.

### 6. Terminal registry completion is now pending-only

Added completeIfPending() so an error path cannot overwrite a terminal transaction result. The native executor also handles an unavailable connection in its fail-closed path.


### 7. Legacy transaction batch-level bridge failures could strand the JS queue

The legacy SQLitePluginTransaction.run() path treated a top-level backgroundExecuteSqlBatch error as a log-only event. If the native bridge failed before per-statement callbacks arrived, the active transaction could remain finalized neither way and txLocks.inProgress could remain true indefinitely.

Change:
- A top-level batch bridge failure now finalizes the active legacy transaction.
- The JS database handle is marked QUARANTINED because the native execution outcome is unresolved.
- Pending transactions are rejected without attempting a ROLLBACK on a connection whose state is unknown.
- The active transaction's error callback is invoked with the bridge failure.

A dedicated JS test verifies that the active legacy transaction receives an error, queued legacy work is rejected, and the handle enters QUARANTINED.

### 8. Unexpected DBRunner error callbacks are isolated

The DBRunner fallback path now protects both atomic and legacy error callbacks. A consumer callback throwing cannot escape the error handler and terminate the DBRunner owner thread.

## Tests added or expanded

Node tests now cover:
- quarantined transaction rejects queued work and still permits native close;
- confirmed COMMIT is reported as committed even if the connection is quarantined;
- native close failure preserves the handle for retry;
- a throwing queued rejection callback does not prevent later callbacks;
- native quarantine admission error propagates to JS state and aborts queued work.

Java smoke tests now additionally cover:
- fail-closed disposal when a connection object is available;
- explicit UNKNOWN/QUARANTINED classification when the native connection is unavailable;
- pending-only registry completion and refusal to overwrite a terminal result.



### 9. Close/reopen admission race across JS and DBRunner

The close path previously had two independent admission races:
- JS could call close while a transaction was still queued for its next-tick start, because close checked only inProgress and not the pending queue length.
- A second native caller could enqueue SQL or open the same database after a close request had been queued but before DBRunner processed it. The old runner could then close while the new caller believed the database was open.

Change:
- JS close now refuses to overtake an unfinished native open, an active transaction, or a pending transaction. A close request made while the handle is still INIT is rejected without changing the open state.
- JS enters an explicit CLOSING state before invoking native close. New work is rejected while close is pending; a failed close transitions to QUARANTINED and remains retryable.
- JS open() refuses to overwrite CLOSING or QUARANTINED state with INIT.
- Native DBRunner has a closing flag. SQL, attach, atomic, open, close, and delete admission checks are synchronized on the runner so accepted SQL is ordered before close and later SQL/open requests are rejected.
- Concurrent open attempts use ConcurrentHashMap.putIfAbsent so they cannot create two DBRunner instances for the same database.
- closeAllOpenDatabases queues close on each owning runner under the same admission lock.

Dedicated JS tests verify pending-transaction close refusal, CLOSING admission blocking, and preservation of CLOSING/QUARANTINED state across reopen attempts.

## SQLite SQL compatibility spot-check

Inspected the production query modules on the application branch: src/db/speechDb.ts and src/db/settings.ts. The observed production statements use ordinary CREATE TABLE, SELECT, INSERT, UPDATE, and DELETE syntax. No observed production query requires UPSERT syntax, RETURNING, JSON1, or window functions that would force a newer SQLite baseline than the pinned 3.20.1 amalgamation.

The native driver's prepare patch also rejects a second non-empty SQL statement in the same SQL string. The inspected application code submits statements separately through executeSql/transaction.executeSql. This is a static compatibility spot-check, not proof that every application SQL path has been executed against the NDK driver.

## Remaining verification

The latest workflow run covering the pending-open close guard is [50838185668](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50838185668). Its transaction-harness job passed all 26 Node tests and 11 Java smoke tests. The Android native/app-build job was still running when this document was updated.

The immediately preceding run [50837933862](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50837933862) completed successfully end-to-end. It built the NDK driver, compiled the modified SQLitePlugin.java through the app's Gradle build, assembled the SpeechTrainerAI debug APK, and verified both packaged native libraries. The Gradle app build completed successfully in 2m 48s. Artifacts:
- [NDK-backed SpeechTrainerAI debug APK](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50837933862/artifacts/17453836601)
- [Android native driver artifacts](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50837933862/artifacts/17453188681)

The latest run is needed to validate the final pending-open JS guard and corresponding test; the native Java changes are identical to the successfully built run 50837933862.

Even after CI passes, this remains a feasibility prototype. The following still require runtime validation:
- transaction execution and fault injection on a real Android device/emulator;
- actual bridge callback loss and status polling under load;
- native connection disposal failure and subsequent close retry on device;
- lifecycle behavior during React Native module invalidation/process shutdown;
- full end-to-end integration with the application's persistence call sites.


## Android emulator runtime validation added

A separate standalone Android instrumentation project now lives under android-runtime-smoke. The NDK build also emits x86_64 solely for this test; the SpeechTrainerAI APK continues to package only arm64-v8a and armeabi-v7a.

The API 34 emulator test loads the rebuilt JNI library through SQLiteConnector and exercises the actual NDK connection and transaction executor:
- atomic multi-statement commit;
- SQL constraint failure, stop-on-first-error, and confirmed rollback;
- row-count postcondition failure using sqlite3_changes();
- native single-statement preflight rejection;
- sqlite3_close returning SQLITE_BUSY with an outstanding statement, followed by successful retry after statement finalization.

The emulator step is part of the Android-only GitHub Actions workflow. The x86_64 NDK build completed successfully in run [50839276657](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50839276657); that run was still in the app-assembly step when checked. Run [50839428832](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50839428832) includes the additional SQLITE_BUSY close-retry test and is also in progress. Emulator execution has not yet been confirmed.

## Boundaries preserved

- No production application code changed.
- No package dependency or lockfile changed.
- No database schema changed.
- No ADR changed.
- No operationId, durable receipt, deduplication, or matched_operation mechanism added.
- iOS implementation and CI are excluded.


The subsequent workflow for the pending-open close guard is [50838185668](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50838185668). Its result is pending.

## CI emulator boot failure and runner stabilization (2026-12-21)

Workflow run [50839428832](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50839428832) completed the following successfully:
- Node transaction harness: 26 passed, 0 failed.
- Java executor/registry smoke tests: 11 passed.
- NDK native driver build, including x86_64.
- SpeechTrainerAI Android debug APK assembly against the isolated native driver.
- APK inspection confirmed both `arm64-v8a` and `armeabi-v7a` native libraries.

The emulator instrumentation step did **not** execute. The runner repeatedly reported `adb: device 'emulator-5554' not found` and finally `Timeout waiting for emulator to boot`. The emulator process was started with software rendering and hardware acceleration disabled; no instrumentation test result was produced. This is an infrastructure/startup failure, not a SQLite assertion failure.

CI-only adjustment committed as [1619690](https://github.com/Orudnev/SpeechTrainerAI/commit/161969023dd2570689b83e26800418e2fe921b71):
- Pin both jobs to `ubuntu-24.04` instead of `ubuntu-latest`.
- Increase emulator boot timeout to 900 seconds.
- Enable emulator verbose and guest-kernel output to make a repeat failure diagnosable.
- Keep API 34, Google APIs, x86_64, Pixel 2, and software rendering.
- No SQLite source, test assertions, application production code, dependencies, schema, or ADR changed.

Validation of the runner adjustment is in workflow run [50847416341](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50847416341). The transaction-harness job has passed; the Android native-driver job is still in progress at the time of this update. Emulator runtime remains unverified until that job reaches and completes its instrumentation step.
