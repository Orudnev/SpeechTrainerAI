# Stage 5.6C.19B.6 — Final Android SQLite Driver Feasibility Report

**Scope:** Android only; isolated feasibility spike.
**Branch:** `experiment/stage-5-6c-19b-sqlite-driver-spike`
**Reviewed baseline:** commit `5baabed7ae750eec417a10de8227d0ced613f2e8`
**Latest workflow:** [Run 50963744216](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50963744216)
**Production integration:** not authorized.
**iOS:** explicitly out of scope.

## 1. Executive decision

### GO — next isolated validation/prototype stage

The Android NDK route is technically feasible enough to continue in an isolated branch. The project has:
- a reproducible native driver/connector build for the required application ABIs;
- a successful React Native Android app build with the isolated NDK package selected;
- a native transaction executor with explicit commit, rollback, unknown-outcome and quarantine classifications;
- a JS/native bridge prototype using the existing per-database JS transaction queue and DBRunner owner;
- successful Android emulator instrumentation against the rebuilt JNI driver and executor.

### NO-GO — production integration

The evidence is not sufficient to integrate this driver or bridge into production. In particular:
1. the React Native JS/native bridge has been compiled but not exercised end-to-end on Android;
2. native COMMIT ambiguity and storage I/O failures have not been fault-injected on Android;
3. lifecycle review found a disposal-state reporting defect in the executor and a DBRunner interruption path that can strand the connection;
4. the bundled SQLite baseline is 3.20.1 and needs a maintenance/security and upgrade assessment;
5. process death, API 23 compatibility, physical-device behavior and app-level persistence recovery remain unverified.

The next stage must address the blocking code findings and add runtime coverage. It must remain isolated. This report does not authorize changes to production source, ADR, schema, dependency lockfiles, or application persistence call sites.

## 2. Evidence reviewed

### 2.1 CI and runtime evidence

Workflow [50963744216](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50963744216), for commit `5baabed7ae750eec417a10de8227d0ced613f2e8`, completed all three jobs successfully:

| Job | Result | What it establishes |
|---|---|---|
| transaction-harness | success | isolated Node/SQLite and Java executor/registry tests passed |
| android-native-driver-build | success | patched JNI driver and connector rebuilt; executor/adapter compile against rebuilt connector |
| android-emulator-runtime | success | Android instrumentation task completed successfully on API 34 emulator |

The emulator job log records `:app:connectedDebugAndroidTest`, `Starting 2 tests`, and `BUILD SUCCESSFUL`. The two test methods in `SQLiteAtomicTransactionRuntimeTest.java` are:
- `nativeDriverCommitRollbackPostconditionsAndSingleStatementPreflight`
- `nativeCloseBusyRetainsHandleForRetry`

The second test asserts the exact SQLite error code `SQLITE_BUSY == 5` after close is attempted with an outstanding statement. The successful instrumentation task establishes that both test methods completed without a reported failure. The available console log does not include individual JUnit XML records; the conclusion is based on the successful Gradle instrumentation task and the checked-in test source.

The first instrumentation method exercises the actual rebuilt NDK driver and Java executor for:
- a two-statement commit;
- a uniqueness violation, stop-on-first-error and confirmed rollback;
- an `EXACTLY_ONE_CHANGE` postcondition failure and rollback;
- rejection of a multi-statement SQL string;
- autocommit state and row-count checks after each outcome.

Earlier evidence:
- Run [50826834856](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50826834856): NDK driver/connector build, generated JNI API and ABI artifacts.
- Run [50828840127](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50828840127): full app debug build with the isolated NDK package selected and both native ABIs packaged.
- Run [50963744216](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50963744216): final Android emulator instrumentation.

### 2.2 Source-level review

Reviewed the isolated:
- `SQLiteAtomicTransactionExecutor.java`;
- `LiteGlueNativeConnectionAdapter.java`;
- `AtomicTransactionRegistry.java`;
- patched `SQLitePlugin.java`;
- patched `sqlite.core.js`;
- Android instrumentation test source;
- architecture, native build, bridge, SQL validation and lifecycle reports.

This was a source-level review of the branch, not a claim that every lifecycle or fault path has been executed on a device.

## 3. Architecture assessment

### 3.1 Transaction executor

The executor follows the intended conservative structure:
1. validate the full statement batch and supported parameter types;
2. verify the connection starts in autocommit;
3. prepare and bind every application statement before BEGIN;
4. execute `BEGIN IMMEDIATE` and verify transaction state;
5. execute statements in order and stop on the first error;
6. check direct change counts using `sqlite3_changes()`;
7. commit and verify autocommit;
8. on ambiguous/error paths, classify the outcome and quarantine rather than blindly reuse the connection.

The JNI extension exposes the physical connection's `sqlite3_get_autocommit()` and `sqlite3_changes()`. The native prepare patch checks SQLite's tail pointer and rejects a second non-empty statement. This is materially stronger than relying only on a Java keyword preflight.

The emulator test verifies normal commit/rollback/postcondition/single-statement behavior against the actual native library. It does **not** inject an Android SQLite engine failure during COMMIT, so the ambiguous-COMMIT branch remains supported by code review and fake-connection tests, not by device runtime evidence.

### 3.2 Connection ownership and quarantine

The intended ownership model is sound:
- one DBRunner thread owns a database connection;
- an atomic transaction is one DBQuery work item;
- atomic requests are admitted through the existing JS `txLocks` queue;
- a terminal result is stored before attempting the JS callback;
- the process-local registry permits status polling after a callback is lost;
- quarantined connections reject later SQL and require close before reopen;
- close is queued to the DBRunner rather than disposing the connection from another thread.

The registry is process-local and bounded to 256 entries. It is correlation for a live bridge request only, not a durable receipt, idempotency key, replay mechanism, or SQL deduplication mechanism. This is consistent with the stated architecture boundary.

### 3.3 JavaScript queue behavior

The atomic task uses the same `addTransaction` / `txLocks` serialization path as legacy transactions. A pending status poll does not release the queue slot or resubmit SQL. A terminal reusable result releases the slot; unknown/quarantined results abort queued work and mark the JS handle quarantined. Close retains the JS handle after native close failure so that close can be retried.

This behavior is currently source-reviewed and syntax/build-checked. It has not yet been exercised as a complete React Native bridge flow on an emulator.

## 4. Findings requiring correction

### F-1 — disposal confirmation is conflated with earlier cleanup failure

**Severity: high; fix before the next integration prototype.**

In `SQLiteAtomicTransactionExecutor.rollbackAfterFailure()`, a rollback exception is passed to `quarantine()` as `cleanupCause`. The `quarantine()` method retains that non-null value even when the subsequent `connection.dispose()` succeeds.

The DBRunner then uses `result.cleanupCause == null` as the test for whether disposal was confirmed, and only clears `SQLiteDatabaseNDK.mydb` in that case. Therefore, when rollback fails but disposal succeeds, the DBRunner can retain a reference to an already disposed connection and later attempt another dispose during close. The current result field does not distinguish:
- rollback/transaction cleanup failure; and
- native connection disposal failure.

**Required correction:** represent disposal outcome independently (for example, an explicit `disposeConfirmed` flag or separate `disposeCause`). Clear the DBRunner's native handle whenever dispose returned successfully, regardless of an earlier rollback error. Retain the handle only when disposal itself failed. Add a Java regression test for rollback failure + successful dispose and a close/retry test for disposal failure.

Relevant source: `android-native/SQLiteAtomicTransactionExecutor.java` (rollbackAfterFailure/quarantine) and `android-native/SQLitePlugin.java` (DBRunner handle clearing).

### F-2 — interrupted DBRunner can strand a live connection

**Severity: high; fix or explicitly prove unreachable before production.**

In `DBRunner.run()`, an `InterruptedException` from `q.take()` sets `quarantined = true` and returns from the owner thread. The branch does not dispose the connection, remove the runner, or keep an owner alive to process a later close retry. A close request subsequently queued for that runner cannot be processed by the terminated thread.

**Required correction:** define interruption as an owner-thread shutdown protocol that still disposes the connection on the owner thread, or keep the runner alive in a quarantined state so a close retry can be consumed. Add a deterministic test that interrupts an idle DBRunner and proves the native handle is eventually disposed and the map state is recoverable. Also verify React Native module invalidation and executor shutdown behavior.

Relevant source: `android-native/SQLitePlugin.java`, DBRunner `run()` around the `q.take()` interruption handler.

## 5. Remaining risks and evidence gaps

| Area | Current evidence | Required next evidence |
|---|---|---|
| Real NDK commit/rollback | API 34 emulator: normal commit, statement failure rollback, postcondition rollback | injected COMMIT failure before/after effect; rollback failure |
| SQLite I/O failures | no device fault injection | deterministic FULL/IOERR/BUSY paths and resulting classification/quarantine |
| JS/native bridge | JS syntax, Java compile and APK build | emulator end-to-end test through React Native module: execute, lost callback, status polling, ack, queue ordering |
| DBRunner lifecycle | source review and close-busy driver test | interruption, module invalidation, close failure/retry and concurrent open/close tests |
| Registry capacity | source review; fixed cap 256 | ack loss/retry and capacity exhaustion tests; define safe operational behavior |
| Process death | registry is intentionally process-local | document/rehearse restart recovery when SQL may have committed but terminal bridge result was lost |
| Android compatibility | native ABI build; API 34 emulator | minimum supported API 23 and representative physical devices |
| SQLite version | pinned SQLite 3.20.1 build/runtime | maintenance/security review and explicit decision on upgrade strategy |
| Application SQL compatibility | static spot-check of observed SQL modules | execute full production query suite against the NDK driver |
| Production persistence integration | not implemented | separate design/review of call sites and recovery semantics |

### Additional implementation considerations

- Integer parameters cross the React Native numeric bridge as Java `double`. Values outside JavaScript's safe-integer range cannot be represented exactly. The parser currently converts integral doubles to `long`; a future API contract should reject unsafe integer values or define an explicit lossless representation.
- Registry entries are retained until acknowledged. A lost acknowledgement can leave a terminal entry resident; repeated lost acknowledgements can eventually fill the 256-entry registry and cause safe pre-admission rejection. Add bounded-retention/ack-retry policy and tests. Do not evict pending or unconsumed terminal results silently.
- A process restart destroys the in-memory registry. If the database transaction committed before process death but the app did not observe its result, the bridge cannot recover the old terminal result. Recovery must rely on application-level persisted-state reconciliation, not replaying the SQL request.
- SQLite 3.20.1 is old. Passing a build and emulator smoke test does not establish that this version is acceptable for a maintained production app.

## 6. Scope and architecture boundaries preserved

The reviewed spike does not authorize or require:
- changes to production application source;
- changes to package.json or lockfiles;
- database schema changes;
- ADR changes;
- a durable operation receipt, operationId, matched_operation table, deduplication or replay mechanism;
- changes to matched-operation semantics or TrainingCommandQueue;
- an iOS implementation.

The iOS feasibility document is historical reference only; current scope is Android only.

## 7. Next stage exit criteria

Proceed only with an isolated Android bridge/runtime hardening stage. It should:
1. fix F-1 and F-2;
2. add regression tests for both findings;
3. run a React Native emulator test through the actual JS/native bridge;
4. test callback loss/status polling without resubmitting SQL;
5. inject COMMIT/ROLLBACK and storage errors and verify outcome classification;
6. test close failure/retry, DBRunner interruption and module invalidation;
7. test registry acknowledgement loss and capacity handling;
8. decide whether SQLite 3.20.1 can remain or must be upgraded;
9. retain API 23 compatibility evidence and keep all changes isolated.

## 8. Final conclusion

**Android NDK SQLite transaction driver: feasible as an isolated prototype.**

**Production integration: NO-GO.**

The successful emulator run is meaningful evidence: the rebuilt JNI library was loaded on Android and the real native transaction executor passed the two instrumentation test methods, including the exact `SQLITE_BUSY` close assertion. It does not validate the complete React Native bridge or the untested fault/lifecycle paths.

The two source findings above must be corrected before relying on the bridge lifecycle. Production adoption requires a separate explicit decision after the next isolated stage meets its exit criteria.
