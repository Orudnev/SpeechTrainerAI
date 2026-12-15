# Matched Operation Identity, Receipt Contract and Database Schema

**Status:** Implementation proposal; no runtime or schema changes are included in this document's authoring stage.  
**Authority:** `ArchitectureDecisionRecord.md` is authoritative. In particular, ADR §8 requires a separate `matched_operation` table and supersedes older design text that proposed receipt columns in `result`.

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

The ASR event type contains `engineId`, `sessionId`, `sessionRole`, `type`, `text`, and optional error fields. It has no event ID or generation. `AsrService` maintains a private per-role `sessionGeneration` for start/stop races, but neither `AsrSessionIdentity` nor emitted `AsrResultEvent` exposes it. The queue's `CommandContext.commandId` and `generation` are assigned at queue admission, after a match intent exists; they do not identify an ASR event or remain stable if a new command is admitted.

The Can't Remember button also calls `handleMatched(true)` directly, without an ASR event. It is a distinct manual intent and needs an identity path of its own. Existing ErrorItems behavior is: create the task with the existing defaults if absent; otherwise append the UID, and if `length + 1 > plannedDayItemCount`, pop the last UID before appending. This proposal preserves that exact behavior, including its current capacity semantics.

## 2. Stable operation identity

### Findings and invariant

`engineId/sessionId/sessionRole` alone do not identify a completed matched operation: one session emits multiple partial/final results, and a permitted late event may be compared against the currently displayed phrase. The intent must include the phrase UID against which comparison actually succeeded. An event ID would be needed to distinguish arbitrary individual native recognition messages; the current application does not need that distinction to identify one logical phrase completion because completing a phrase immediately changes the phase to speaking, stops that session, and latches the matched handler. A newly trained phrase uses a new training session. A permitted late event compared against a later phrase forms an operation for that later phrase UID.

This design therefore defines an ASR logical operation by the scoped key:

`training session identity + phraseUid at matched-intent formation`

It intentionally excludes ASR text: partial and final messages for one session/phrase can describe the same completion and must not create two commits. The required invariant is **at most one successful completion for a given training session and phrase UID**. `handlingMatchRef` remains a UI-side concurrency guard, while the durable unique key enforces the invariant across command delivery and retries.

### Strategies considered

| Strategy | Identity | Guarantees and limits |
|---|---|---|
| A. Session/phrase scoped operation ID (recommended for this workflow) | Deterministic `operationId` from `sessionRole`, `engineId`, `sessionId`, and `phraseUid` captured in the immutable intent | Stable across repeated delivery and retry without an ASR protocol change. Partial/final variants map to one phrase completion. A later phrase uses a different UID. Relies on the current one-completion-per-session/phrase invariant and session IDs not being reused for a different live training session. The current registry does not explicitly promise globally unique session IDs across process restarts; confirm the native allocator's guarantee or add a session epoch before relying on this across process reuse. |
| B. Native recognition `eventId` | Stable identifier assigned once by the native event producer and carried unchanged in `AsrResultEvent`; operation ID derives from it plus the matched phrase UID | Distinguishes individual recognition events even if the same session produces multiple identical finals. Strongest event-level identity. Requires a native-to-JS event-contract addition and compatibility handling for events without the field. It does not change routing or session lifecycle, but is more invasive than Strategy A. |

Do not use a fresh random UUID alone for ASR intents: a repeated event would form a new intent and new ID, defeating durable deduplication. Do not use the queue command ID: it is assigned too late and changes on re-admission. For manual Can't Remember, generate a collision-resistant UUID when the manual intent is formed and keep it on that immutable intent through retries. The existing `generatePseudoUniqueId()` uses a timestamp plus a small random suffix and is not a suitable durable primary identity without an explicit collision analysis. Use an injected ID factory backed by a platform-supported UUID source; verify the chosen source under the app's Hermes/RN runtime before implementation. A later separate tap is a new operation. The UI latch absorbs a concurrent second tap while the first intent is active.

### Recommended representation

Use Strategy A for the present one-completion-per-session/phrase workflow. Construct an opaque, versioned ID from a length-delimited UTF-8 tuple, for example `asr:v1:<encoded tuple>`, to avoid delimiter collisions. A same-event redelivery computes the same ID. New independent ASR training sessions or phrase UIDs produce a new ID. Manual intents use `manual:v1:<UUID>` and retain it on retry.

Before implementation, confirm that native `sessionId` values are not reused in a way that can collide with a retained receipt for the same phrase. If they can be reused, or if the one-completion-per-session/phrase invariant is not accepted, choose Strategy B or add a stable `sessionEpoch`/event identity contract. Do not silently add ASR filtering: current ADR rules still allow late ASR to follow ordinary comparison against the current phrase.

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
2. Look up `matched_operation.operation_id`. If present, return its receipt without other writes.
3. Validate selected task, task name, expected direction cursor, expected cursor value, expected phrase UID, and the persisted settings base against the immutable intent's expected base. Return conflict without writes if stale.
4. Calculate the next cursor from the task projection, preserving the other direction cursor.
5. For Can't Remember, apply the exact legacy ErrorItems append/capacity rules to the in-memory copy of the task list. Do not mutate AppSettings or AppContext.
6. Update the current phrase's statistics in `phrases` with the `buildResultUpdate()` patch.
7. Insert the history row into `result` using the existing columns and the updated phrase values/MSS.
8. Replace the `appSettings.settings` JSON within the same transaction with the task cursor and optional ErrorItems change merged into the settings payload read in step 1.
9. Insert the `matched_operation` receipt row.
10. Check cancellation/active queue ownership before allowing the transaction callback to complete/commit. Any SQL failure is allowed to fail that transaction, rolling back all statements.

The repository receives expected identity/base values and a prepared result patch; it does not read or mutate React state. Use `SELECT settings FROM appSettings ORDER BY rowid DESC LIMIT 1` as the current persisted base (the same row-selection convention as existing settings recovery), parse it, and construct a private candidate JSON. No publication occurs inside the transaction. The queue serializes task-changing application operations, while expected task/cursor checks catch a stale candidate rather than writing it over a changed task.

After a confirmed commit, the use case asks TaskManager to publish the confirmed task projection and phrase UID atomically to AppContext and updates the existing in-memory settings projection through the established publication seam. The exact publication seam needs a small TaskManager/repository contract addition; SQL remains outside TrainingController. Do not call separate cursor persistence or `addItemToErrorTask()` from the use case after the transaction.

## 6. Failure, cancellation, and reconciliation

| Case | Repository/use case behavior | Queue and shared state |
|---|---|---|
| Failure before transaction | Return/throw definite failure; no writes | No receipt, cursor, phrase UID, or revision change |
| SQL failure with confirmed rollback | Return `not-committed` | Old AppContext/settings remain current; no success TTS |
| Confirmed commit | Return receipt + updated phrase + candidate task projection | TaskManager publishes one confirmed snapshot; ordinary matched may then request `Correct!` |
| Unknown COMMIT outcome | Return/throw an error marked `requiresReconciliation`; no compensating SQL | Existing queue establishes its barrier; do not publish the candidate or speak success |
| Existing `operationId` | Return `already-committed` with stored receipt; perform no other writes | Do not increment revision or republish historical cursor/state |
| Cancellation before transaction/commit begins | Abort before writes or fail the transaction before commit | Return cancelled/not-committed; preserve previous snapshot |
| Cancellation races with COMMIT | Do not cancel the native transaction by issuing separate compensation. Await its reported outcome; if uncertain, use the same unknown path | Commit success is handled as committed; uncertain result establishes the normal queue barrier |

### Reconciliation compatibility gap

The current `TrainingCommandRuntime` barrier calls a recovery reader in `settings.ts` that reads only the persisted settings snapshot. Its TaskManager recovery publisher updates task list/selection but does not currently derive and publish the corresponding `phraseUid`, and it does not refresh the UI's local phrase statistics. A matched transaction makes the DB effects atomic, but the present recovery publication contract is insufficient to prove the full cursor/phrase view after an unknown outcome.

Before implementation, define the smallest recovery extension that preserves the single queue/coordinator: recovered settings must publish a phrase UID consistent with the recovered task cursor/direction, and the UI must refresh the changed phrase row from the same database after the barrier resolves. The receipt is then queried by the same `operationId` on a retried intent. A receipt is evidence that the operation committed; it is not a command to restore its cursor. If a later command already advanced state, the retry returns `already-committed` and leaves that newer AppContext snapshot untouched.

The queue/coordinator still owns all FIFO and barrier mechanics. Do not build a second retry/reconciliation service. One unresolved design point is how to trigger the same intent retry after reconciliation without assigning a new ID; the immutable intent must retain `operationId`. The generic queue currently does not automatically retry failed commands, so this remains a caller-level explicit retry or receipt query, not automatic business-effect replay.

## 7. Application ownership

| Component | Proposed responsibility |
|---|---|
| `CompleteTrainingPhraseUseCase` | Accept immutable intent with operation ID, phrase/task/cursor base, result patch, and normal/Can't Remember kind. Admit exactly once to the existing queue. Coordinate TaskManager projection, repository transaction, confirmed publication, and return outcome. It contains no SQL. |
| `TrainingController` | Coordinate training intent/lifecycle and delegate completed phrase intent to the use case. Keep no task/cursor/phrase copy and no SQL. `nextPhrase()` remains a separate operation. |
| `TaskManager` | Validate selected task/revision/cursor; build confirmed task projection; own cursor and ErrorItems task rules; publish the committed projection through AppContext after repository success. Do not publish before commit. |
| Matched persistence repository | Own the single SQLite transaction and durable receipt lookup/write. It may depend on task projection/serialization helpers, but does not publish AppContext or speech state. |
| `AppContextStore` | Store one confirmed task snapshot. Publish task list, cursor, phrase UID, revision and command generation in one notification after commit. It does not decide navigation. |
| `SpeechTrainerPhrase` | Validate the UI callback, stop the current ASR session, form an immutable intent from the matched phrase and result calculation, call the application boundary, update local presentation from confirmed output, and request ordinary `Correct!` only after successful normal match. Can't Remember does not request it. |

The operation must be admitted before any matched persistence starts. That serializes it with Skip Phrase and TaskEditor entry under the existing queue. TaskEditor activation currently clears waiting training commands but does not cancel an already active queue command. Check the cancellation/active-owner predicate before and within the transaction so a command that has not committed cannot write after losing authority. A narrow race remains if the native COMMIT succeeds just as navigation/cancellation arrives: once commit is confirmed, AppContext must publish that actual committed state or it would become stale relative to SQLite. Suppress route-specific speech/TTS effects after leaving the trainer page, but do not suppress confirmed shared-state publication. If Stage 4B intends to forbid even that publication after TaskEditor navigation, it conflicts with atomic persistence and the single confirmed-state contract and requires an explicit architectural decision. Do not add an Apply-specific late-ASR filter or change ASR routing/session lifecycle.

## 8. Sequence diagrams

### 8.1 Successful normal match

```mermaid
sequenceDiagram
  actor UI as SpeechTrainerPhrase
  participant TC as TrainingController
  participant UC as CompleteTrainingPhraseUseCase
  participant Q as Existing TrainingCommandQueue
  participant TM as TaskManager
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
  UC->>TM: publish confirmed projection
  TM->>Ctx: one snapshot with cursor + phraseUid + revision/generation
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
  UC->>TM: publish confirmed projection
  TM->>Ctx: one snapshot with cursor + phraseUid + revision/generation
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
  Q->>Repo: lookup receipt within transaction
  Repo->>DB: SELECT matched_operation by operationId
  DB-->>Repo: prior receipt
  Repo-->>UC: already-committed receipt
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
  participant RC as Existing ReconciliationCoordinator
  participant Ctx as AppContextStore
  UI->>UC: execute(intent, operationId retained)
  UC->>Q: run(training matched command)
  Q->>Repo: commitMatchedTransition
  Repo->>DB: one transaction
  DB--xRepo: COMMIT result lost / unknown
  Repo-->>Q: requiresReconciliation; no candidate publication
  Q->>RC: establish existing barrier
  RC->>DB: read persisted confirmed task snapshot
  DB-->>RC: persisted settings snapshot
  RC->>Ctx: publish recovered current state (with resolved phraseUid)
  RC-->>Q: reconciliation resolved; release barrier
  Note over UI,UC: Explicit retry, if requested, reuses original operationId
  UC->>Q: retry same immutable intent after barrier release
  Q->>Repo: look up operation receipt
  Repo->>DB: SELECT matched_operation by operationId
  DB-->>Repo: receipt if transaction committed; absent if rollback occurred
  Repo-->>UC: already-committed or safe first execution
```

The diagram's phrase UID recovery and phrase-row refresh are required additions to the current recovery publication/read seam, not current behavior. An unknown result must never be treated as a successful UI transition before recovery establishes the persisted state.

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
2. Approve Strategy A's logical identity invariant (one completion per training session + phrase UID) and confirm native `sessionId` non-reuse; otherwise approve the identity-only `eventId` extension in Strategy B.
3. Approve a minimal extension to the existing recovery publication seam so it publishes a phrase UID consistent with recovered task cursor/direction and refreshes the changed phrase row after the barrier. This must not create a second reconciliation owner or let the coordinator control TrainingController lifecycle.
4. Confirm the `already-committed` use case result does not publish a historical snapshot or trigger success TTS. A future retry UI may report the stored receipt without replaying state effects.
5. Confirm the post-COMMIT navigation race policy: a commit confirmed after TaskEditor becomes active still publishes its actual shared state, while trainer-only speech/TTS is suppressed. Preventing that publication would leave AppContext inconsistent with the durable transaction.

No code, schema, tests, runtime behavior, commit, or push were changed in preparing this proposal.
