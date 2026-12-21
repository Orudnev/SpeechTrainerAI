# Stage 5.6C.19B.1 — SQLite Driver Prototype Architecture

**Status:** design baseline for an isolated feasibility prototype.  
**Base:** `c20f09b83b29de454f28521260919bb29af22383` (Stage 5.6C.19A).  
**Branch:** `experiment/stage-5-6c-19b-sqlite-driver-spike`.  
**Production integration:** not authorized; no production files, dependencies, database schema, or ADR are changed by this stage.

## 1. Purpose and boundary

Stage 19A established that the installed `react-native-sqlite-storage@6.0.1` callback protocol cannot prove all transaction outcomes required by SpeechTrainerAI. In particular, its JS transaction wrapper can release its lock after a COMMIT error without a conditional rollback, and can remain pending when a native batch response is lost or incomplete.

19B.1 defines the smallest native transaction boundary to prototype. It does **not** patch the application or select a replacement package.

The prototype must demonstrate these properties before any production integration is considered:

1. No business DML executes until BEGIN has succeeded.
2. The first failed statement stops the remaining statements.
3. All statements and transaction finalization execute under one native connection owner and one serialized native work item.
4. A statement failure is followed by rollback when the transaction remains active.
5. A COMMIT error triggers a rollback attempt only if the same transaction is still active.
6. A connection whose transaction state cannot be proven safe is quarantined; it is not returned to the normal request queue.
7. Every native request has at most one terminal result. Duplicate/late callbacks cannot settle a JS Promise twice.
8. A missing response is not interpreted as rollback, commit, or permission to release ownership.

The driver must expose the distinction between **business outcome** and **connection reusability**. These are not the same fact.

## 2. Explicit non-goals and preserved decisions

- No production source edits and no package.json/package-lock.json changes.
- No database schema changes or migration.
- No `operationId`, matched receipt, `matched_operation` table, durable event ledger, or new ASR deduplication.
- No changes to SpeechCompare, Matched semantics, Apply semantics, ErrorItems, FIFO ownership, or generic recovery policy.
- No generic recovery for Matched COMMIT errors. Preserve the accepted application-level refusal policy; do not claim a rollback unless native evidence confirms it.
- No attempt to infer the physical result of a lost response by retrying a write.
- No timer-based release of a transaction lock. A timeout may report that the request remains pending, but it cannot stop native work.

A process-local request token may be used only to correlate a bridge request with its terminal response/status. It is ephemeral transport correlation, not a durable business operation ID, idempotency key, or deduplication mechanism.

## 3. Core design choice: one native transaction work item

Do not orchestrate BEGIN, individual statements, COMMIT, and ROLLBACK as separate JS-to-native bridge calls. A lost JS callback between those calls would leave ownership and native transaction state split across layers. Instead, JS prepares an immutable list of SQL statements and submits one transaction request.

The native implementation performs the phases in order inside one serialized work item:

```text
validate request
  -> BEGIN
  -> verify BEGIN succeeded / transaction is active
  -> execute statement[0]
  -> execute statement[1]
  -> ...
  -> execute statement[n-1]
  -> verify required postconditions (e.g. affected-row expectations)
  -> COMMIT
  -> verify COMMIT completion
  -> emit one terminal result
```

On the first statement or postcondition failure, it stops executing the remaining statements and attempts rollback if the same transaction is active. On COMMIT error it checks transaction activity and attempts rollback only if active. It must not issue a blind ROLLBACK after the transaction is already inactive.

The native transaction is not split across multiple DBRunner tasks or iOS queue blocks. This is important on Android because SQLiteDatabase transaction ownership is thread-scoped; begin, statements, and end must run on the same DBRunner thread. On iOS they must run on the same serialized queue and the same sqlite3 handle.

The JS side owns admission/Promise bookkeeping. Native code owns the physical transaction lifecycle. The existing application TrainingCommandQueue remains the sole application FIFO owner; the spike must not add another application-level command queue.

## 4. Request and response contract

### 4.1 Request

Conceptual TypeScript contract (not production API):

```ts
type PreparedSqlStatement = Readonly<{
  sql: string;
  params: readonly SqlValue[];
  expectation?: Readonly<{
    kind: 'any' | 'exactly-one-row' | 'at-least-one-row';
  }>;
}>;

type NativeTransactionRequest = Readonly<{
  requestToken: string; // ephemeral bridge correlation only
  databaseName: string;
  statements: readonly PreparedSqlStatement[];
}>;
```

All JSON serialization, parameter validation, SQL string preparation, and construction of the statement array happen before submission and before BEGIN. No application callback may append more statements after DELETE or after another DML statement has executed.

The request must reject malformed input before opening a transaction. Empty statements are allowed only if explicitly needed by a test; production-facing transaction API should require at least one statement.

### 4.2 Terminal result

Conceptual response:

```ts
type TransactionTerminalResult =
  | {
      requestToken: string;
      outcome: 'committed';
      connection: 'reusable';
      statements: readonly StatementResult[];
      commit: 'confirmed';
    }
  | {
      requestToken: string;
      outcome: 'not-committed';
      connection: 'reusable';
      failedPhase: 'begin' | 'statement' | 'postcondition' | 'commit';
      cause: NativeSqlError;
      rollback: 'confirmed' | 'not-needed';
      statements: readonly StatementResult[];
    }
  | {
      requestToken: string;
      outcome: 'unknown';
      connection: 'quarantined';
      failedPhase: 'begin' | 'statement' | 'rollback' | 'commit' | 'transport';
      cause: NativeSqlError | NativeTransportError;
      rollback: 'not-attempted' | 'failed' | 'not-confirmed';
      transactionActive: 'yes' | 'no' | 'unknown';
      statements: readonly StatementResult[];
    };
```

This is a design target, not a final exported type. In particular, the prototype must validate which native states can be distinguished on each platform before freezing this union.

### 4.3 Outcome versus connection disposition

| Business outcome | Connection disposition | Meaning |
|---|---|---|
| committed | reusable | COMMIT was confirmed and the connection is outside a transaction |
| not-committed | reusable | COMMIT was not confirmed as successful; the transaction was confirmed rolled back or no DML could have committed; connection is clean |
| not-committed | quarantined | The operation cannot have committed because COMMIT was never issued, but the native connection/worker is not safe for another request |
| unknown | quarantined | The COMMIT result or native execution terminal state cannot be proven, or cleanup failed |
| pending | owned / unavailable | Native execution may still be running or its terminal result has not been obtained; no terminal business outcome is returned |

The final implementation may model this as two discriminated unions rather than a combined union. It must not collapse these states into a single `success | error` result.

## 5. Outcome decision rules

These rules are deliberately conservative:

| Failure point | Required native action | Business outcome | Reuse |
|---|---|---|---|
| Request validation before native submission | Do not open transaction | not-committed | reusable |
| BEGIN fails, no DML was run | Inspect transaction activity; clean up if active | not-committed (COMMIT was never issued) | reusable only after clean state is confirmed; otherwise quarantine |
| Statement fails after BEGIN | Stop immediately; rollback if active | not-committed only after native work is terminal and COMMIT was never issued | reusable only after rollback/clean state confirmed |
| Required row-count postcondition fails | Treat as transaction failure; rollback if active | not-committed | reusable only after clean state confirmed |
| COMMIT succeeds and native confirms inactive state | No rollback | committed | reusable |
| COMMIT reports error and transaction remains active | Attempt rollback on same owner/handle | not-committed only if rollback succeeds and inactive state is confirmed | reusable |
| COMMIT reports error and transaction is inactive | Do not blindly rollback; the activity flag alone cannot distinguish commit from automatic rollback | unknown | quarantined pending independent evidence / safe reopen |
| ROLLBACK reports error and transaction remains active | Do not return connection to pool | unknown if commit had been attempted; otherwise not-committed may be known but connection remains quarantined | quarantined |
| ROLLBACK reports error but transaction is inactive | If COMMIT was never issued, business outcome is not-committed; if COMMIT had been issued, outcome remains unknown | according to phase | reusable only after connection health is independently confirmed |
| Native worker has not reached terminal state / response is missing | Keep request ownership; query status if supported | pending | unavailable |
| Native execution terminal but response delivery is lost | Query process-local terminal status by requestToken; if status unavailable, do not infer outcome | pending/unknown | quarantine unless status and clean connection are confirmed |

A key distinction: after a statement error, if COMMIT was never sent and the native work item has definitively stopped, the business operation did not commit even if rollback confirmation failed. The connection still must be quarantined. After a COMMIT error, an inactive transaction does not prove whether COMMIT succeeded or the engine automatically rolled back; the business outcome is unknown.

## 6. Native ownership and status correlation

The prototype should keep a process-local registry keyed by `requestToken` with states:

```text
accepted -> running -> terminal
                   \-> quarantined
```

The registry is not durable and is not used to deduplicate or replay writes. It answers only: “what happened to this bridge request in this process?”

A status query must not race a still-running native transaction. On Android it must be serialized with DBRunner ownership; on iOS it must be serialized with the database queue. If a status query is queued behind the active transaction, it can report the stored terminal result after the transaction work item finishes. It must never start a second transaction while the first is active.

If the bridge callback is lost but the native work item finishes, JS may query the process-local status using the same requestToken and receive the original terminal result. It must not resubmit the SQL statements.

If native work remains active or its terminal state cannot be established, the request remains pending/unavailable. A JS timeout may surface diagnostics but must not release the owning queue slot, open another connection to the same file as a workaround, or claim rollback.

Registry retention/cleanup policy is part of the prototype: retain terminal results long enough for a late status query; bound memory; never evict a still-running or quarantined request. Process death destroys the registry, so a post-restart request cannot recover the prior request's exact outcome from this mechanism.

## 7. Android implementation contract

The implementation must be inspected against the exact `react-native-sqlite-storage` Android source version used by the project before coding. Stage 19A identified the Android path as `SQLitePlugin.java` / `DBRunner` / `SQLiteDatabase`.

Required shape:

- Submit one transaction work item to the existing DBRunner for the database.
- Execute BEGIN, every statement, and finalization on that DBRunner thread. Do not begin on one bridge call and continue on a later call.
- Confirm transaction activity using the same `SQLiteDatabase` handle (e.g. `inTransaction()`) only on the owning thread.
- On a statement failure, stop the loop. If active, call the native rollback path on the same thread. Do not call success/finalize after a failed statement.
- On COMMIT failure, inspect whether the transaction is still active. If active, attempt rollback on the same thread; if inactive, do not issue a blind rollback and classify the business outcome as unknown.
- Do not dispatch the next database work item through an unsafe handle. Quarantine/close/reopen behavior must be explicit and tested.
- Deliver exactly one structured terminal response for the request. Catch failures at the DBRunner boundary and preserve both the primary failure and any cleanup failure.

Open question to verify in the spike: Android's `SQLiteDatabase.endTransaction()` may throw while changing native transaction state. `inTransaction()` is useful but does not, by itself, identify whether an errored COMMIT committed or rolled back. The prototype must fault-inject around this boundary and inspect the actual platform implementation/runtime behavior; do not infer it from Java control flow alone.

## 8. iOS implementation contract

The iOS implementation must be inspected against the exact pod/source revision actually built by the app. Stage 19A identified `SQLite.m` and a sqlite3 handle.

Required shape:

- Submit one transaction work item to the serial queue for the database and use the same sqlite3 handle throughout.
- Execute BEGIN, statements, and finalization in that work item; stop on first error.
- Use sqlite3 transaction state inspection (e.g. `sqlite3_get_autocommit(handle)`) on the same queue/handle to determine whether a transaction is active.
- On statement error, rollback if active. Preserve the statement error and any rollback error separately.
- On COMMIT error, rollback only if the transaction remains active. If inactive, do not infer committed vs rolled back from autocommit state alone; classify unknown.
- A handle with unresolved transaction/connection state must not be returned to normal use.
- Return one structured terminal response.

Open question to verify: the actual CocoaPods-selected source and SQLite runtime version. The repository's local pod lock/runtime was not established by 19A. The spike must mark any iOS source/build/runtime result as unverified unless the exact build is run.

## 9. JavaScript bridge contract

The JS layer must be intentionally thin:

1. Validate and freeze the prepared request before native submission.
2. Generate a process-local requestToken.
3. Submit exactly one native transaction call.
4. Validate the complete response shape and requestToken.
5. Settle the Promise once.
6. Ignore duplicate terminal callbacks after recording a diagnostic; never overwrite the first terminal result.
7. If no callback arrives, retain pending ownership and use a status query if the native API supports it.
8. A timeout produces a diagnostic/pending observation only. It does not cancel native work, imply rollback, or release a command/connection lock.
9. Do not expose the old callback-driven `transaction(fn)` interface as a compatibility shim unless its semantics can be proven equivalent. Dynamic SQL scheduling from success callbacks is explicitly disallowed.

## 10. Required fault-injection matrix for the spike

Each test must inspect both the business outcome and connection disposition, and verify whether the next request can run safely.

| Injection | Expected invariant |
|---|---|
| BEGIN error before transaction starts | No DML; no COMMIT; safe result and cleanup |
| BEGIN reports error with transaction active | No DML; rollback same owner; quarantine if cleanup unconfirmed |
| Failure in first/middle/last statement | No later statement executes; no COMMIT; rollback attempted if active |
| Required UPDATE affects zero rows | Postcondition failure; later statements stop; rollback |
| COMMIT error while transaction remains active | Conditional rollback; no publication |
| COMMIT error after transaction became inactive | No blind rollback; unknown; quarantine |
| ROLLBACK error while transaction remains active | Preserve primary and cleanup errors; quarantine |
| ROLLBACK error after transaction becomes inactive | Outcome depends on whether COMMIT had been issued; never infer from activity flag alone |
| Native callback error / missing callback | Pending until native status is known; no timeout unlock |
| Empty, short, malformed, or wrong-token response | Reject protocol result; do not mark committed; retain/quarantine ownership until native terminal status is known |
| Duplicate callback | One Promise settlement and one terminal record |
| Late callback after status query | Same terminal result; no second settlement |
| JS exception before submission | No native transaction starts |
| JS exception while preparing a later SQL payload | Preparation must fail before any DML is submitted |
| Native exception during execution | Terminal status must preserve phase and cleanup state, or remain pending/quarantined |
| Next request after confirmed rollback | It runs on a clean reusable connection |
| Next request after unresolved transaction | It is blocked from the affected connection |

Tests must use a real SQLite engine for normal transaction semantics and deterministic fault-injection seams for errors that cannot reliably be induced with ordinary SQL. A mock-only suite is insufficient.

## 11. Prototype milestones

### 19B.1 — Architecture and lifecycle (this document)
Define the ownership model, result semantics, platform boundaries, and fault-injection matrix. No production edits.

### 19B.2 — JavaScript/SQLite harness
Build an isolated harness with real SQLite and deterministic fault injection. Validate statement sequencing, preparation-before-BEGIN, one-shot settlement, status correlation, and outcome classification.

### 19B.3 — Android native spike
Implement the one-work-item transaction lifecycle against the exact Android plugin/runtime. Run Android unit/instrumentation tests where toolchain/device availability permits.

### 19B.4 — iOS native spike
Implement/assess the same contract against the actual iOS source/runtime. If Xcode is unavailable, provide source-level implementation proposal and explicitly mark native build/runtime claims unverified.

### 19B.5 — Final feasibility report
Compare platform behavior, remaining unknowns, test evidence, integration cost, and go/no-go recommendation. Production integration requires a separate explicit decision.

## 12. Feasibility risks to resolve before integration

1. **COMMIT ambiguity:** transaction-active state after a COMMIT error may not distinguish committed from automatically rolled back. The driver must return unknown rather than fabricate certainty.
2. **Connection quarantine:** the existing plugin may not expose a supported way to quarantine/reopen one handle without creating a second writer to the same database file. This needs platform-specific proof.
3. **Bridge response loss:** a process-local status registry can recover a lost response only while the process and native module survive. It cannot survive process death and is not a durable receipt.
4. **Thread/queue ownership:** Android transaction operations must remain on one DBRunner thread; iOS on one serialized queue/handle.
5. **Native API shape:** a single native transaction request is materially different from the existing JS callback API. A thin adapter over the existing public transaction API is not sufficient if it cannot own the native transaction lifecycle.
6. **Dependency maintenance:** if a fork is needed, the prototype must quantify the patch surface and how it will be kept aligned with upstream releases.

## 13. Acceptance criteria for 19B.1

- [x] Production boundary and non-goals are explicit.
- [x] Transaction lifecycle has one native owner and one native work item.
- [x] Business outcome is separated from connection disposition.
- [x] COMMIT-error and ROLLBACK-error cases are classified conservatively.
- [x] Missing response and timeout do not imply rollback or unlock.
- [x] Android and iOS ownership requirements are documented.
- [x] No durable receipt, operation ID, schema, ADR, or production changes are proposed.
- [x] Fault-injection matrix and next milestones are defined.

**19B.1 result:** architecture baseline is ready for the isolated JS/SQLite harness. This is not evidence that either native platform implementation is feasible or verified.
