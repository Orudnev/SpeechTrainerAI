> **Superseded proposal — not implementation guidance.** This proposal predates Stage 04 and relies on the former persistence-before-publication/reconciliation model. Its policy options and normative recommendations are superseded by `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`: AppContext publication precedes enqueueing an immutable payload; PersistenceCoordinator owns FIFO durable writes and bounded retries; business effects are not repeated; retry exhaustion causes fatal shutdown without rolling AppContext back. Preserve only source-code observations that remain factually relevant to the audited revision.

---

The receipt/operation-ID approach was rejected and remains rejected. Stage 04 requires retrying the same immutable persistence payload without rerunning the matched business operation; it does not authorize a durable receipt, `matched_operation` table, or a new event-deduplication mechanism.

---

> [!WARNING]
> **SUPERSEDED — DO NOT IMPLEMENT**
>
> This document is retained only as historical design discussion. Its proposed `matched_operation` table, durable receipt/idempotency protocol, deterministic ASR operation ID, one-completion-per-session/phrase invariant, and receipt-based recovery are rejected for Stage 4B.
>
> The current approved decision is recorded in [ArchitectureDecisionRecord.md, §8](ArchitectureDecisionRecord.md#8-matched-operation-atomic-persistence-and-publication) and §8.6. Stage 4B must use the existing `SpeechCompareEngine` repeated-ASR behavior and one SQLite transaction for phrase statistics, result history, and cursor persistence. Do not add `matched_operation`, `operationId`, receipt lookup, or durable deduplication.
>
> The technical analysis below is historical and must not be treated as implementation requirements. If it conflicts with the ADR, the ADR is authoritative.

---

# Matched Operation Identity, Receipt Contract and Database Schema

**Historical status:** Superseded proposal; retained for audit trail only.  
**Authority:** This document is not authoritative. The current decision is in `ArchitectureDecisionRecord.md`; ADR §8 explicitly rejects a separate `matched_operation` table and durable receipt protocol for Stage 4B.

## 1. Current implementation findings

The current success path is `SpeechTrainerPhrase`'s comparison effect → `handleMatched(resetStreakOnError)` → `buildResultUpdate()` → `saveResult()` → `advanceTaskCursorIfActive()` → optional `addItemToErrorTask()` → local React state updates. The ordinary matched path then speaks `Correct!`; Can't Remember calls the same handler with `resetStreakOnError=true` and does not speak that confirmation.

Persistence is currently split even though all three records use the same `speechtrainer.db` opened by `openSpeechDb()`:

| Effect | Current SQL/storage | Transaction today | In-memory publication today |
|---|---|---|---|
| Phrase scheduling statistics | `UPDATE phrases ... WHERE uid=?` in `saveResult()` | No explicit transaction | `setItems(updatedItems)` later in `handleMatched()` |
| Result history | `INSERT INTO result(uid, tsf, tsr, mssf, mssr)` in `saveResult()` | Separate statement after the phrase update | No separate result/history state |
| Task cursor | Replace `appSettings.settings` JSON through `saveTaskCursorProjectionToDb()` / `writeSettingsSnapshot()` | Yes, a transaction around delete + insert of the JSON snapshot | Legacy settings publication, then `TaskManager`'s registered publisher updates `AppContextStore` |
| ErrorItems, Can't Remember only | Update task list in `appSettings.settings` through `addItemToErrorTask()` | Yes, a second transaction, after result and cursor writes | Settings and task snapshot publication after that write |

`saveResult()` can fail between its phrase update and result insert. A cursor failure can occur after the phrase update and history insert. ErrorItems persistence can fail after those effects and the cursor are already committed; the handler has also called `setItems()` before awaiting ErrorItems. The current `handlingMatchRef` prevents concurrent invocation in one mounted component, but is not a durable receipt and does not deduplicate a later delivery.

`RnJavaConnectorModule.createRecognitionSession()` allocates the native session identity with `UUID.randomUUID().toString()` and registers that ID with its engine and role. `AsrService` includes the returned `sessionId`, `engineId`, and `sessionRole` in each emitted `AsrResultEvent`; `AsrEventRouter` passes the same event object to the training consumer; `handleTrainingAsrResult` passes the event to `onListeningResult`; and `SpeechTrainerPhrase` stores that event in `lastAsrResult`. Its comparison effect reads the event text and, on success, currently calls `handleMatched()` without passing the event. `handleMatched()` then calls parameterless `AsrService.stopSession()`, so the event identity is lost at that boundary and cannot be reconstructed by querying the active session after stopping it.

The smallest required propagation change is to pass the actual `AsrResultEvent` (or its immutable identity tuple) from the comparison effect into `handleMatched` and capture it in the immutable matched intent before stopping ASR. The manually invoked Can't Remember path remains a separate manual intent. No event filtering or ASR lifecycle change is proposed. The comparison must remain tied to the event that caused its successful `process()` call, even if stop has since cleared the active session.

The Can't Remember button also calls `handleMatched(true)` directly, without an ASR event. It is a distinct manual intent and needs an identity path of its own. Existing ErrorItems behavior is: create the task with the existing defaults if absent; otherwise append the UID, and if `length + 1 > plannedDayItemCount`, pop the last UID before appending. This proposal preserves that exact behavior, including its current capacity semantics.

## 2. Stable operation identity

### Findings and invariant

The intent must include the phrase UID against which comparison actually succeeded and the identity carried by that same ASR event. Native session IDs are UUID strings generated for each newly created session. Partial and final messages from one session may still describe the same logical phrase completion, so the accepted invariant remains at most one successful completion for a given training session and phrase UID. A permitted late event compared against a later phrase forms an operation for that later phrase UID. The comparison path currently loses the event identity only because it omits the event when calling `handleMatched`; the propagation change above preserves it.

This design therefore defines an ASR logical operation by the scoped key:

`training session identity + phraseUid at matched-intent formation`

It intentionally excludes ASR text: partial and final messages for one session/phrase can describe the same completion and must not create two commits. The required invariant is **at most one successful completion for a given training session and phrase UID**. `handlingMatchRef` remains a UI-side concurrency guard, while the durable unique key enforces the invariant across command delivery and retries.

### Strategies considered

| Strategy | Identity | Guarantees and limits |
|---|---|---|
| A. Session/phrase scoped operation ID (recommended) | Deterministic `operationId` from `sessionRole`, `engineId`, `sessionId`, and `phraseUid` captured from the actual event in the immutable intent | Stable across repeated delivery and retry. UUID session IDs are generated for each session creation; partial/final variants map to one phrase completion. A later phrase uses a different UID. The invariant is one completion per training session and phrase UID, not one per individual native message. |
| B. Native recognition `eventId` | Stable identifier assigned once by the native event producer and carried unchanged in `AsrResultEvent`; operation ID derives from it plus the matched phrase UID | Distinguishes individual recognition events even if the same session produces multiple identical finals. Strongest event-level identity. Requires a native-to-JS event-contract addition and compatibility handling for events without the field. It does not change routing or session lifecycle, but is more invasive than Strategy A. |

Do not use a fresh random UUID alone for ASR intents: a repeated event would form a new intent and new ID, defeating durable deduplication. Do not use the queue command ID: it is assigned too late and changes on re-admission. For manual Can't Remember, generate a collision-resistant UUID when the manual intent is formed and keep it on that immutable intent through retries. The existing `generatePseudoUniqueId()` uses a timestamp plus a small random suffix and is not a suitable durable primary identity without an explicit collision analysis. Use an injected ID factory backed by a platform-supported UUID source; verify the chosen source under the app's Hermes/RN runtime before implementation. A later separate tap is a new operation. The UI latch absorbs a concurrent second tap while the first intent is active.

### Recommended representation

Use Strategy A for the present one-completion-per-session/phrase workflow. Construct an opaque, versioned ID from a length-delimited UTF-8 tuple, for example `asr:v1:<encoded tuple>`, to avoid delimiter collisions. A redelivery of the same event computes the same ID because its UUID session identity and phrase UID are captured in the intent. A new session receives a newly generated UUID. Strategy B's separate `eventId` is not required by the accepted invariant. Do not silently add ASR filtering: current ADR rules still allow late ASR to follow ordinary comparison against the current phrase.

## 3. `matched_operation` schema proposal

This is an additive table; `result` is not altered for idempotency. The source scope columns make the ASR identity inspectable and provide a unique constraint independent of the opaque operation ID. Manual rows have null session columns; SQLite permits multiple NULL tuples under a unique constraint, while `operation_id` remains their unique key.

```sql
CREATE TABLE IF NOT EXISTS matched_operation (
  operation_id TEXT PRIMARY KEY NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('asr', 'manual')),
  engine_id TEXT,
  session_id TEXT,
  session_role TEXT,
  phrase_uid TEXT NOT NULL,
  intent_kind TEXT NOT NULL CHECK (intent_kind IN ('matched', 'cant_remember')),
  result_payload TEXT NOT NULL,
  committed_at INTEGER NOT NULL,
  CHECK (
    (source_kind = 'asr' AND engine_id IS NOT NULL AND session_id IS NOT NULL
      AND session_role = 'training')
    OR
    (source_kind = 'manual' AND engine_id IS NULL AND session_id IS NULL
      AND session_role IS NULL)
  ),
  UNIQUE (engine_id, session_id, session_role, phrase_uid)
);
```

`operation_id` is the primary key and durable logical identity. For ASR it is the deterministic session/phrase ID above; for manual Can't Remember it is the UUID created at intent formation. The unique ASR tuple is a database-level guard if an implementation bug supplies a different ID for a repeated session/phrase intent.

`result_payload` stores the accepted `SpItemResult` JSON required to return the prior result. `phrase_uid` and `intent_kind` identify which phrase and which current behavior the receipt represents. `committed_at` is diagnostic metadata. Do not store task revision: it is runtime-only and a duplicate must not bump it. Do not store cursor-after as a field used for restoration: the current cursor may have moved since this receipt. If a diagnostic cursor value is later desired, it must be explicitly informational and never used to publish state. No foreign key is proposed: `result` currently has no stable row key, phrase rows/tasks may later be removed, and a historical receipt must remain readable independently.

### Startup and migration

`initSpeechDb()` already creates tables with `CREATE TABLE IF NOT EXISTS`. Add this table creation there in the implementation stage; it is additive and does not rebuild or rewrite `phrases`, `result`, or `appSettings`. Existing databases receive an empty receipt table on startup. Legacy `result` records remain valid and are not backfilled because they have no reliable session/operation identity. The existing app has no explicit schema-version migration runner, so this proposal needs no destructive version bump; if schema-versioning is introduced later, this table belongs to that migration too.

**This DDL is a proposal, not applied schema.** It is the schema change that Stage 4B's stop condition requires to be approved before implementation.

## 4. `MatchedCommitReceipt` contract

```ts
export type MatchedIntentKind = 'matched' | 'cant_remember';

export type MatchedCommitReceipt = Readonly<{
  operationId: string;
  source: 'asr' | 'manual';
  phraseUid: string;
  intentKind: MatchedIntentKind;
  result: SpItemResult;
  committedAt: number;
}>;

export type MatchedCommitOutcome =
  | {status: 'committed'; receipt: MatchedCommitReceipt; updatedPhrase: SpItem; snapshot: SharedTaskSnapshot}
  | {status: 'already-committed'; receipt: MatchedCommitReceipt}
  | {status: 'not-committed'; reason: unknown}
  | {status: 'unknown'; error: unknown};
```

Durable fields are `operationId`, source, phrase UID, intent kind, result payload, and commit timestamp. `updatedPhrase` is derived from the current phrase projection for the first successful call; it is not part of the historical receipt. `snapshot`, revision, and `commandGeneration` are runtime-only and exist only on a newly committed transition. `already-committed` returns the receipt without a snapshot; it must not publish the receipt's historical cursor or task state. This distinction prevents an old duplicate from restoring an earlier phrase after a later command advanced the task.

## 5. Atomic persistence boundary

### Participating tables and statements

The repository operation uses one `SQLiteDatabase.transaction()` and its `SQLiteTransaction` argument for **every** statement:

1. Read the current `appSettings.settings` row inside the transaction.
2. Look up `matched_operation.operation_id`. If present, compare the stored receipt identity with the incoming immutable intent (`source`, `phraseUid`, `intentKind`, and for ASR `engineId`, `sessionId`, `sessionRole`). If any field differs, return an integrity/conflict error; do not treat the receipt as belonging to this intent. If they match, return the receipt without other writes. Lookup and identity validation occur within this same transaction boundary.
3. Validate selected task, task name, expected direction cursor, expected cursor value, expected phrase UID, and the persisted settings base against the immutable intent's expected base. Return conflict without writes if stale.
4. Calculate the next cursor from the task projection, preserving the other direction cursor.
5. For Can't Remember, apply the exact legacy ErrorItems append/capacity rules to the in-memory copy of the task list. Do not mutate AppSettings or AppContext.
6. Update the current phrase's statistics in `phrases` with the `buildResultUpdate()` patch.
7. Insert the history row into `result` using the existing columns and the updated phrase values/MSS.
8. Replace the `appSettings.settings` JSON within the same transaction with the task cursor and optional ErrorItems change merged into the settings payload read in step 1.
9. Insert the `matched_operation` receipt row.
10. Check cancellation/active queue ownership before allowing the transaction callback to complete/commit. Any SQL failure is allowed to fail that transaction, rolling back all statements.

The repository receives expected identity/base values and a prepared result patch; it does not read or mutate React state. Use `SELECT settings FROM appSettings ORDER BY rowid DESC LIMIT 1` as the current persisted base (the same row-selection convention as existing settings recovery), parse it, and construct a private candidate JSON. No publication occurs inside the transaction. The queue serializes task-changing application operations, while expected task/cursor checks catch a stale candidate rather than writing it over a changed task.

After a confirmed commit, the repository returns the confirmed persisted task projection and updated phrase row. TaskManager validates and provides that confirmed task projection through its public contract, while retaining ownership of task/cursor rules and task-specific persistence. TrainingController resolves the runtime phrase UID using the confirmed task state, active direction, and currently loaded phrase rows. The application use case coordinates one atomic AppContextStore publication containing the confirmed task projection and resolved phrase UID, and updates the existing in-memory settings projection through the established publication seam. TaskManager does not decide which phrase is active. SQL remains outside TrainingController. Do not call separate cursor persistence or `addItemToErrorTask()` from the use case after the transaction.

## 6. Failure, cancellation, and reconciliation

| Case | Repository/use case behavior | Queue and shared state |
|---|---|---|
| Failure before transaction | Return/throw definite failure; no writes | No receipt, cursor, phrase UID, or revision change |
| SQL failure with confirmed rollback | Return `not-committed` | Old AppContext/settings remain current; no success TTS |
| Confirmed commit | Return receipt + updated phrase + candidate task projection | TaskManager publishes one confirmed snapshot; ordinary matched may then request `Correct!` |
| Unknown COMMIT outcome | Return/throw an error marked `requiresReconciliation`; no compensating SQL | Existing queue establishes its barrier; do not publish the candidate or speak success |
| Existing `operationId`, matching identity | Return `already-committed` with stored receipt; perform no other writes | Do not increment revision, republish historical cursor/state, or trigger success TTS |
| Existing `operationId`, mismatching identity | Return integrity/conflict error; do not return the receipt as this intent's outcome | No publication or success TTS |
| Cancellation before transaction/commit begins | Abort before writes or fail the transaction before commit | Return cancelled/not-committed; preserve previous snapshot |
| Cancellation races with COMMIT | Do not cancel the native transaction by issuing separate compensation. Await its reported outcome; if uncertain, use the same unknown path | Commit success is handled as committed; uncertain result establishes the normal queue barrier |

### Reconciliation compatibility gap

The current `TrainingCommandRuntime` barrier calls a recovery reader in `settings.ts` that reads only the persisted settings snapshot. Its TaskManager recovery publisher updates task list/selection but does not currently derive and publish the corresponding `phraseUid`, and it does not refresh the UI's local phrase statistics. A matched transaction makes the DB effects atomic, but the present recovery publication contract is insufficient to prove the full cursor/phrase view after an unknown outcome.

Recovery is completed as one operation under the existing reconciliation barrier. Its required order is:

1. Read the persisted task/settings snapshot.
2. Through the existing application contracts, have TaskManager validate/provide the recovered task projection, then have TrainingController resolve runtime `phraseUid` from that projection, active direction, and currently loaded phrase rows using Stage 4A semantics. TaskManager does not perform phrase navigation.
3. Identify the affected phrase UID from the retained immutable matched intent/operation context when available. If that context is unavailable, read the relevant phrase data through the existing phrase repository contract; do not assume the receipt contains a complete historical phrase projection.
4. Reload the affected phrase row from the same SQLite database so recovered local phrase presentation reflects current database values.
5. Have the application use case coordinate one consistent AppContextStore publication of recovered task state and resolved `phraseUid`, and refresh the local phrase presentation from the reloaded row.
6. Only after this complete recovery result is established may the existing TrainingReconciliationCoordinator release its barrier.

`phraseUid` is a runtime projection of confirmed task state plus loaded phrase rows; it is not a durable cursor field. If the direction-specific cursor is valid and its next UID exists among loaded rows, resolve that UID. If that UID is absent from loaded rows, resolve `phraseUid: null`, stop the trainer, and leave the currently displayed phrase row unchanged; do not infer a replacement UID. If the task has no items, resolve `phraseUid: null` and stop. If the direction-specific cursor is outside `[0, itemUids.length)` (including any nonzero cursor for an empty task), preserve the recovered persisted cursor as observed, resolve `phraseUid: null`, and stop for explicit state correction; do not wrap, clamp, or reset it. These outcomes follow Stage 4A semantics.

The receipt is evidence that the operation committed; it is not a command to restore its cursor or phrase projection. If a later command already advanced state, the retry returns `already-committed` and leaves that newer AppContext snapshot untouched. Reloading the affected phrase row before barrier release ensures the normal first-commit UI update is not required for correctness when a retry returns `already-committed`.

The queue/coordinator still owns all FIFO and barrier mechanics. Do not build a second retry/reconciliation service. One unresolved design point is how to trigger the same intent retry after reconciliation without assigning a new ID; the immutable intent must retain `operationId`. The generic queue currently does not automatically retry failed commands, so this remains a caller-level explicit retry or receipt query, not automatic business-effect replay.

## 7. Application ownership

| Component | Proposed responsibility |
|---|---|
| `CompleteTrainingPhraseUseCase` | Accept immutable intent with operation ID, phrase/task/cursor base, result patch, and normal/Can't Remember kind. Admit exactly once to the existing queue. Coordinate TaskManager's confirmed task projection, repository transaction, TrainingController phrase resolution, atomic AppContext publication, and return outcome. It contains no SQL. |
| `TrainingController` | Coordinate training intent/lifecycle and delegate completed phrase intent to the use case. Keep no task/cursor/phrase copy and no SQL. `nextPhrase()` remains a separate operation. |
| `TaskManager` | Validate selected task/revision/cursor; own task/cursor and ErrorItems rules; validate and provide the confirmed persisted task projection through its public contract. It does not decide the active phrase or publish `phraseUid`. |
| `TrainingController` | Own training navigation and resolve runtime `phraseUid` from confirmed task state, active direction, and currently loaded phrase rows. |
| Matched persistence repository | Own the single SQLite transaction and durable receipt lookup/write. It may depend on task projection/serialization helpers, but does not publish AppContext or speech state. |
| `AppContextStore` | Store one confirmed task snapshot. The application use case publishes task list, cursor, resolved phrase UID, revision and command generation in one notification after commit. It does not decide navigation. |
| `SpeechTrainerPhrase` | Validate the UI callback, stop the current ASR session, form an immutable intent from the matched phrase and result calculation, call the application boundary, update local presentation from confirmed output, and request ordinary `Correct!` only after successful normal match. Can't Remember does not request it. |

The operation must be admitted before any matched persistence starts. This uses the existing queue: TaskEditor entry clears waiting training commands, while an already executing command runs to its existing completion boundary. If matched COMMIT is confirmed, publish the actual committed shared state even when TaskEditor became active meanwhile. If rollback is confirmed, retain the previous shared state. An unknown outcome uses the existing reconciliation barrier; do not publish a candidate or compensate. After leaving the trainer page, suppress trainer-only TTS and speech continuation, including continuation after any in-flight TTS resolves.

TaskEditor loads an editable local draft and creates its Apply projection when Apply is pressed. A draft opened from the old state could otherwise be prepared after the matched commit: `prepareProjection()` would read the new revision while combining it with stale draft values, allowing Apply to overwrite the committed task state without the user seeing a conflict. Bind the editor draft to the confirmed snapshot revision on load/open and, if the shared revision changes before Apply, mark the draft stale and require the existing reload/review flow before applying. This is a stale-draft check within the existing Apply contract, not a queue or Apply mechanism. Preserve the existing behavior for an Apply already executing at the same time: queue order and its existing stale projection validation decide its outcome.

Do not add an Apply-specific late-ASR filter or change ASR routing/session lifecycle.

## 8. Sequence diagrams

### 8.1 Successful normal match

```mermaid
sequenceDiagram
  actor UI as SpeechTrainerPhrase
  participant TC as TrainingController
  participant UC as CompleteTrainingPhraseUseCase
  participant Q as Existing TrainingCommandQueue
  participant TM as TaskManager
  participant TC as TrainingController
  participant Repo as MatchedRepository
  participant DB as SQLite
  participant Ctx as AppContextStore
  participant TTS as Existing TTS service
  UI->>UI: compare result; form immutable matched intent + operationId
  UI->>TC: completePhrase(intent)
  TC->>UC: execute(intent)
  UC->>Q: run(training matched command)
  Q->>TM: validate expected task/cursor; prepare projection
  TM-->>UC: projection (not published)
  UC->>Repo: commitMatchedTransition(intent, projection, context)
  Repo->>DB: one transaction: phrase UPDATE + result INSERT + appSettings cursor + receipt INSERT
  DB-->>Repo: commit confirmed
  Repo-->>UC: receipt + updated phrase + task projection
  TM-->>UC: confirmed persisted task projection
  UC->>TC: resolve phraseUid from projection + direction + loaded rows
  TC-->>UC: resolved phraseUid
  UC->>Ctx: atomic snapshot with task projection + phraseUid + revision/generation
  UC-->>UI: committed
  UI->>TTS: request "Correct!"
```

### 8.2 Successful Can't Remember

```mermaid
sequenceDiagram
  actor UI as SpeechTrainerPhrase
  participant UC as CompleteTrainingPhraseUseCase
  participant Q as Existing TrainingCommandQueue
  participant TM as TaskManager
  participant TC as TrainingController
  participant Repo as MatchedRepository
  participant DB as SQLite
  participant Ctx as AppContextStore
  UI->>UI: form manual intent with resetStreakOnError and stable operationId
  UI->>UC: execute(intent)
  UC->>Q: run(training matched command)
  Q->>TM: prepare cursor + legacy ErrorItems projection
  TM-->>UC: candidate projection (not published)
  UC->>Repo: commit matched result + candidate
  Repo->>DB: one transaction: phrase UPDATE + result INSERT + appSettings cursor/ErrorItems + receipt INSERT
  DB-->>Repo: commit confirmed
  Repo-->>UC: committed receipt + projection
  TM-->>UC: confirmed persisted task projection
  UC->>TC: resolve phraseUid from projection + direction + loaded rows
  TC-->>UC: resolved phraseUid
  UC->>Ctx: atomic snapshot with task projection + phraseUid + revision/generation
  UC-->>UI: committed
  Note over UI: No "Correct!" confirmation TTS
```

### 8.3 Duplicate delivery of a committed operation

```mermaid
sequenceDiagram
  actor UI as Caller/retried intent
  participant UC as CompleteTrainingPhraseUseCase
  participant Q as Existing TrainingCommandQueue
  participant Repo as MatchedRepository
  participant DB as SQLite
  participant Ctx as AppContextStore
  UI->>UC: execute(same immutable intent + operationId)
  UC->>Q: run(training matched command)
  Q->>Repo: lookup receipt + validate identity within transaction
  Repo->>DB: SELECT matched_operation by operationId
  DB-->>Repo: prior receipt identity + payload
  Repo->>Repo: compare source, phraseUid, intentKind, and ASR identity tuple
  Repo-->>UC: already-committed if identical; integrity/conflict otherwise
  UC-->>UI: already-committed
  Note over Repo,DB: No phrase/result/settings/receipt write
  Note over Ctx: No publication or revision increment
```

### 8.4 SQL failure with confirmed rollback

```mermaid
sequenceDiagram
  actor UI as SpeechTrainerPhrase
  participant UC as CompleteTrainingPhraseUseCase
  participant Q as Existing TrainingCommandQueue
  participant Repo as MatchedRepository
  participant DB as SQLite
  participant Ctx as AppContextStore
  UI->>UC: execute(intent)
  UC->>Q: run(training matched command)
  Q->>Repo: commitMatchedTransition
  Repo->>DB: transaction writes phrase/result/settings/receipt
  DB-->>Repo: SQL error; transaction rollback confirmed
  Repo-->>UC: not-committed
  UC-->>UI: failure
  Note over Ctx: Existing cursor and phraseUid stay unchanged
  Note over UI: No successful transition and no Correct! TTS
```

### 8.5 Unknown COMMIT and existing reconciliation barrier

```mermaid
sequenceDiagram
  actor UI as SpeechTrainerPhrase
  participant UC as CompleteTrainingPhraseUseCase
  participant Q as Existing TrainingCommandQueue
  participant Repo as MatchedRepository
  participant DB as SQLite
  participant TM as TaskManager
  participant TC as TrainingController
  participant UC as Application use case
  participant RC as Existing ReconciliationCoordinator
  participant View as Trainer phrase presentation
  participant Ctx as AppContextStore
  UI->>UC: execute(intent, operationId retained)
  UC->>Q: run(training matched command)
  Q->>Repo: commitMatchedTransition
  Repo->>DB: one transaction
  DB--xRepo: COMMIT result lost / unknown
  Repo-->>Q: requiresReconciliation; no candidate publication
  Q->>RC: establish existing barrier
  RC->>DB: read persisted task/settings snapshot
  DB-->>RC: recovered settings
  RC->>UC: recover through existing application contracts
  UC->>TM: validate/provide recovered task projection
  TM-->>UC: confirmed task projection
  UC->>TC: resolve phraseUid using Stage 4A loaded-row semantics
  TC-->>UC: resolved phraseUid
  RC->>Repo: reload affected phrase row (intent context or existing phrase repository)
  Repo->>DB: SELECT current phrase row
  DB-->>Repo: current phrase row
  Repo-->>UC: recovered phrase row
  UC->>View: refresh local phrase presentation
  UC->>Ctx: publish task projection + phraseUid together
  UC-->>RC: publication and local refresh complete
  RC-->>Q: reconciliation resolved; release barrier
  Note over UI,UC: Explicit retry, if requested, reuses original operationId
  UC->>Q: retry same immutable intent after barrier release
  Q->>Repo: look up operation receipt
  Repo->>DB: SELECT matched_operation by operationId
  DB-->>Repo: receipt if transaction committed; absent if rollback occurred
  Repo-->>UC: already-committed or safe first execution
```

The diagram's ownership calls and phrase-row refresh are required additions to the existing application/recovery contracts, not current behavior. An unknown result must never be treated as a successful UI transition before recovery establishes the persisted task, resolved phrase UID, and current phrase row. The existing TrainingReconciliationCoordinator remains the sole barrier owner and releases only after the recovery publication/refresh contract reports completion.

### 8.6 Historical duplicate after a later cursor transition

```mermaid
sequenceDiagram
  participant UC as CompleteTrainingPhraseUseCase
  participant Q as Existing TrainingCommandQueue
  participant Repo as MatchedRepository
  participant DB as SQLite
  participant Ctx as AppContextStore
  Note over DB: Operation A committed; a later operation B advanced the task
  UC->>Q: deliver duplicate A with its original operationId
  Q->>Repo: find receipt A
  Repo->>DB: SELECT receipt A
  DB-->>Repo: historical result for A
  Repo-->>UC: already-committed(A)
  UC-->>Ctx: no publication
  Note over Ctx: B remains current; receipt A is not a restore instruction
```

## 9. Decisions requiring architectural approval

1. Approve the additive `matched_operation` table schema above. This resolves ADR §8.5's deferred schema and authorizes the schema change that Stage 4B explicitly required us to stop for.
2. Approve Strategy A's logical identity invariant: one completion per training session and phrase UID, using the UUID `sessionId` captured from the actual ASR event. No separate eventId is proposed.
3. Approve the minimal recovery publication extension described above, using Stage 4A resolution outcomes, without creating another reconciliation owner.
4. Confirm the `already-committed` use case result does not publish a historical snapshot or trigger success TTS. A future retry UI may report the stored receipt without replaying state effects.
5. Confirm the post-COMMIT TaskEditor race policy: confirmed shared state is published after commit, while trainer-only speech/TTS is suppressed.

## 10. Review resolution — Stage 4B-Design

- **Resolved:** corrected ownership: TaskManager validates/provides task state, TrainingController resolves the active phrase, and the application use case publishes one atomic snapshot; added receipt identity validation for duplicate IDs; specified complete phrase-row and shared-state recovery before the existing barrier releases.
- **Required implementation changes:** propagate/capture the original ASR event identity in the immutable intent before stopping; add the matched transaction and receipt table with duplicate identity validation; extend existing application/recovery contracts so the coordinator releases only after task projection, Stage 4A phrase resolution, affected-row reload, atomic publication, and local presentation refresh complete; bind editor drafts to their opening revision and require reload/review if shared state changed.
- **Still requiring explicit approval:** the separate `matched_operation` schema, Strategy A's one-completion-per-training-session-and-phrase invariant, the existing-contract recovery extension, `already-committed` no-publication/no-success-TTS behavior, and confirmed-commit publication during TaskEditor with trainer-only speech suppressed.

No code, schema, tests, runtime behavior, commit, or push were changed in preparing this proposal.
