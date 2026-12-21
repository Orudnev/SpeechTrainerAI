# Stage 5.6C.18B — Recovery ADR Conformance and Persisted Outcome Verification Audit

## 1. Executive Summary

**Main finding:** SQLite read-back is sufficient to restore the latest normalized persisted application state, but the current recovery mechanism does not establish whether a particular uncertain operation committed. It does not receive that operation's candidate or previous snapshot, compare durable state with either, or retain an operation identity. The barrier prevents subsequent commands routed through the same queue from running while reconciliation is pending, but it does not turn a latest-row read into proof of the originating operation's outcome.

The ADR distinguishes these guarantees in §10.4: do not repeat committed business effects, do not restore stale state over newer confirmed state, and establish the actual persisted result for covered operations. Current recovery has generation checks and reads the latest DB row, which support state restoration and stale-result rejection against in-memory command generations. They do not prove operation-level outcome. The implementation is therefore **NOT PROVEN** against the operation-outcome requirement; it is not labeled NON-COMPLIANT because the ADR does not prescribe a particular proof mechanism and some operations' resulting task snapshot can be observable in the DB.

No broad “persistence-before-publication requires a new write” conclusion follows from the ADR. §4.2 says TaskManager publishes confirmed values after successful persistence; §10.4 says recovery establishes the actual persisted result. Recovery reads the persisted source and publishes it. Whether that is enough to satisfy §10.4 depends on operation-level verification, not on adding a redundant write. Rewriting the read snapshot could overwrite an intervening persisted change and is not required by the cited text.

Scenario A (a new mutation) and Scenario B (recovery of persisted state) have different contracts. New task/cursor/direction mutations persist before publication. Recovery does not create a new state mutation; it adopts a normalized state read from SQLite. `TaskManager.load()` is also a read-and-publish operation, but §5.5 specifically makes startup load part of initialization before training commands consume state. It is not proven to be a semantic replacement for live recovery.

The architectural gap is bounded: the generic recovery mechanism can restore latest state while holding the queue barrier, but cannot always prove a specific operation's result. No code or ADR changes were made. No test suite was run; this stage is an audit. The audit document is committed separately; the commit SHA is reported after the commit.

## 2. Applicable ADR Requirements

`ArchitectureDecisionRecord.md` is marked “Reconstructed draft — pending review and approval.” This audit evaluates conformance to that repository ADR text, without making a claim about any separate approval process.

| ADR section | Requirement / exact language | Obligation and applicable operation | Production evidence | Status |
|---|---|---|---|---|
| §2.1(5), (9) | “Ensure that persistence success is the prerequisite for committing state transitions”; “Support recovery when the result of a persistence operation is uncertain.” | New confirmed mutations need persistence success; uncertain covered operations need recovery. | TaskManager write paths persist before publication; queue recognizes unknown outcomes / `requiresReconciliation`. | COMPLIANT for ordinary task mutation ordering and recovery initiation. |
| §4(7) | “Successful persistence is required before a persisted task or direction change is published as confirmed.” | New task or direction changes. | `TaskManager.save` and cursor methods publish only after `committed`; direction use case awaits persistence first. | COMPLIANT for these paths, subject to each helper's outcome classification. |
| §4.2 | “After successfully persisting a task-state change, TaskManager provides immutable confirmed task values for publication into AppContext.” | New task-state change. | `TaskManager` delegates persistence to repository and publishes afterward; Apply has its explicit use case contract. | COMPLIANT in observed mutation paths. |
| §5.1 | Sequence requires persist, wait for persistence success, then one complete confirmed AppContext publication. | Apply. | `ApplyTaskUseCase` catches unknown as application failure and only publishes committed projection. | COMPLIANT for intended Apply path. |
| §5.2 | Unknown Apply must not publish candidate or enter generic recovery. | Apply unknown outcome. | Unknown is returned as failed inside `ApplyTaskUseCase`; the queue does not see an unknown result or reconciliation error. | COMPLIANT. |
| §6, §6.1–6.3 | Cursor is committed only after persistence succeeds; uncertain cancellation races use reconciliation. | Cursor transitions, including Next and matched cursor. | `advanceCursor` persists before `publish`; unknown reaches `TrainingController` as `requiresReconciliation`; cancellation helper compensates committed cursor writes when observed. | COMPLIANT for ordering and routing. Outcome proof after reconciliation is separately NOT PROVEN below. |
| §7.1 | Direction must persist, then publish confirmed direction and selected phrase together. | Direction change. | `SetTrainingDirectionUseCase` awaits `persistTrainingReverseMode`, then publishes direction and phrase to AppContext. | COMPLIANT for persistence ordering. |
| §8.2 / §8.4 (Physical Storage Decision) | In-scope matched effects are one atomic transaction; no `matched_operation` receipt table. | Matched operation. | `TaskManager.commitMatchedOperation` calls `persistMatchedTaskOperation`, which calls existing atomic transaction; no receipt storage is used. | COMPLIANT for observed implementation. |
| §10.1 | Queue establishes barrier for uncertain outcome, blocks conflicting commands, resumes after release; it does not implement reconciliation logic. | Queue execution. | `TrainingCommandQueue` establishes barrier for unknown result or marked error; pump stops while barrier exists. | COMPLIANT in the inspected runtime. |
| §10.2 | Coordinator is sole owner of pending reconciliation/recovery and does not become another queue. | Recovery. | `TrainingReconciliationCoordinator` owns in-flight recovery/retry/cancel and releases via a private runtime closure. | COMPLIANT. |
| §10.3 | Recovery “must establish which state is actually committed”; no conflicting command executes while unresolved. | Covered uncertain operations. | Barrier blocks admitted commands; coordinator reads latest normalized settings state and publishes it. It has no operation candidate/previous state input. | NOT PROVEN for which operation/state outcome; barrier serialization is COMPLIANT for same-queue commands. |
| §10.4 | “Reconciliation must not repeat business effects”; “must not restore stale state over a newer confirmed state”; “Recovery must establish the actual persisted result for operations covered by this protocol.” | Covered uncertain operations. | Recovery only reads and publishes; uses `commandGeneration`, `recoveryGeneration`, and stale checks. No operation-specific comparison or durable identity. | NOT PROVEN for operation result; partial evidence for stale in-memory generation protection. |
| §5.5 | Startup loads and normalizes persisted state and publishes to AppContext before training consumes it. | Startup only. | `TaskManager.load()` implements read then settings/AppContext publish but no call site appears in `src`. | NOT PROVEN for application startup wiring; method semantics exist. |
| §11.6 | ADR is authoritative; audits may add detail but not silently redefine decisions. | This audit. | No ADR edits. | COMPLIANT. |

Requested §§8.5 and 8.6 are not headings inside the ADR's main numbered §8 in the current file. The main §8 has §8.1–8.4 only. A “§8.6 Discussion Resolution — Matched Operation Semantics” appears after `**End of ADR**` near the end of the file. It is relevant contextual text for matched behavior but its placement and authority relative to the marked draft should be confirmed. No §8.5 heading was found. This audit does not silently renumber or relocate ADR text.

## 3. Current Recovery Execution Path

1. A command is admitted through `TrainingCommandRuntime.run()` and receives a branded context created by the queue pump.
2. A persistence helper can return `{status: 'unknown'}`. `TrainingCommandQueue.pump()` establishes a barrier for that result. A thrown error with `requiresReconciliation === true` also establishes a barrier.
3. The barrier blocks the pump from executing later queue entries. `TrainingReconciliationCoordinator.notify()` starts a recovery generation.
4. The settings recovery reader calls `readPersistedSettingsSnapshot()`: initialize/open SQLite, select the most recent `appSettings` row, parse JSON, normalize the complete settings object.
5. The coordinator checks cancellation and recovery generation. `publishRecoveredSnapshot()` rejects when the recovery token's command generation predates `latestConfirmedCommandGeneration`, or its recovery generation is stale.
6. On acceptance, `settings.ts` publishes the normalized settings projection in memory and invokes the registered TaskManager recovery publisher. TaskManager resolves phrase selection and calls `AppContextStore.publishTaskSnapshot()`.
7. The AppContext store notifies subscribers synchronously (listener failures are caught). On successful publication, the coordinator releases the matching barrier; the queue pumps pending commands.

The recovery read callback ignores its `AbortSignal`; cancellation suppresses publication after the awaited read returns, but does not currently cancel SQLite initialization/query. Recovery does not call `TaskSnapshotRepository`, does not write SQLite, and has no active `CommandContext`.

```mermaid
sequenceDiagram
    participant Op as Queue command / persistence helper
    participant Q as TrainingCommandQueue
    participant C as TrainingReconciliationCoordinator
    participant DB as SQLite appSettings
    participant S as settings.ts recovery publisher
    participant TM as TaskManager callback
    participant AC as AppContextStore
    Op->>Q: unknown result or requiresReconciliation error
    Q->>Q: establish barrier; stop later queue entries
    Q->>C: notify(barrier)
    C->>S: readPersistedSnapshot(token, signal)
    S->>DB: SELECT latest appSettings row
    DB-->>S: current persisted JSON
    S-->>C: normalized settings snapshot
    C->>C: cancellation / generation / stale checks
    C->>S: publishRecoveredSnapshot(snapshot, token)
    S->>TM: publish recovered task projection
    TM->>AC: publishTaskSnapshot(...)
    AC-->>AC: notify subscribers
    C->>Q: release barrier after successful publication
    Q->>Q: pump next FIFO entry
```

## 4. Scenario A — New State Mutation

For a new task state B computed from confirmed state A, persistence of B must return committed before B is published as confirmed. In current task mutation methods, the `TaskManager` owns candidate construction and uses `TaskSnapshotRepository.persist(...)`. `save()` waits for the repository outcome and publishes only on committed. `advanceCursor()` and `commitMatchedOperation()` likewise publish only after persistence reports committed.

For cursor persistence, `saveTaskCursorProjectionToDb()` writes a full settings payload inside a transaction. It distinguishes not-committed from unknown. If cancellation is seen after an apparent commit, it attempts to write the previous confirmed payload as compensation. If compensation is unknown/fails, `TaskCursorPersistenceOutcomeUnknownError` is marked `requiresReconciliation`, causing the queue barrier. In a non-cancelled unknown case, `TrainingController` converts the unknown result to a marked error and rethrows it through the queue.

For matched persistence, `persistMatchedTaskOperation()` calls the matched transaction helper. The task cursor snapshot is published only after a committed outcome. A non-committed/unknown result is returned by `MatchedOperationUseCase` as an application-level result, rather than generic queue recovery. This is consistent with the ADR's matched-operation-specific atomic transaction decisions (§8.2 and discussion resolution appended as §8.6), but means matched operation does not enter generic recovery based on this path.

For direction, `SetTrainingDirectionUseCase` awaits the DB write before publishing `reverseMode` and the cursor-selected phrase. Unknown settings write errors are thrown as `SettingsSnapshotOutcomeUnknownError`, marked `requiresReconciliation`; the queue establishes a barrier.

**Persistence failure:** candidate publication does not happen when helpers return not-committed or unknown. Unknown is not treated as rollback: SQLite might have committed. The prior in-memory snapshot remains until recovery or another contract-specific behavior.

## 5. Scenario B — Recovery of Persisted State

Recovery is not a new business mutation. It reads the latest normalized settings payload, then adopts that payload into settings memory and AppContext. This makes SQLite the source for the recovered **current state**, conditional on the repository's single-row `appSettings` model and the barrier/generation checks.

Read-back proves that a row with the returned contents was visible at the time of the SELECT. By itself it does not prove:

- which command wrote that row;
- whether the row represents the candidate of the uncertain command or a prior state;
- whether another writer changed it after the originating command;
- whether an operation's other side effects (for example, effects outside `appSettings`) also committed;
- whether an equal-valued candidate represents a successful no-op or no write.

The read can still be sufficient to recover latest application state when the application contract is “adopt the latest persisted snapshot.” It is not automatically sufficient to attribute a concrete command outcome. ADR §10.4 asks for the latter for operations “covered by this protocol,” while also prohibiting repeated effects. Current recovery has no input with which to make that attribution for every operation.

No new write is implied by this distinction. Rewriting the just-read snapshot is not evidence of which earlier operation produced it and can overwrite a change that occurred between SELECT and write. It would also create a persistence operation of its own.

## 6. Uncertain Persistence Outcome

### Representative cursor chain

`TrainingController.nextPhrase()` → queue `run('training-next-phrase', ...)` → `TaskManager.advanceCursor()` → `TaskSnapshotRepository.persistCursor()` → `saveTaskCursorProjectionToDb()` → `writeSettingsSnapshot()` transaction → outcome.

- `committed`: `TaskManager` publishes the new cursor/phrase to settings and AppContext.
- `not-committed`: no publication; caller reports cancelled/failed.
- `unknown`: controller throws `requiresReconciliation`; the queue catches it and establishes a barrier.
- cancellation observed after commit: helper attempts previous-payload compensation. If compensation is indeterminate, the marked error enters generic recovery.

Then queue → barrier → coordinator → latest settings read → generation validation → recovered publication → barrier release.

### Representative direction chain

`SetTrainingDirectionUseCase.execute()` → queue slot → `persistTrainingReverseMode()` → `writeSettingsSnapshot()` → committed memory confirmation → AppContext publication. Unknown persistence is thrown as a reconciliation-marked error, then follows generic barrier flow.

### Apply exception

Apply's unknown outcome is consumed inside `ApplyTaskUseCase` and returned as `{status: 'failed', kind: 'unknown'}`. The queue sees neither unknown status nor a reconciliation-marked error. This is deliberate and compliant with ADR §5.2; generic recovery must not adopt an uncertain Apply candidate over prior AppContext state.

### What recovery knows

The recovery token contains `barrierId`, `commandGeneration`, and `recoveryGeneration`; it contains no operation type, candidate snapshot, previous snapshot, or persistence outcome detail. The coordinator reads one snapshot and decides whether it is stale relative to in-memory generations. It does not compare persisted state against the failed operation's expected old/new states. The implementation therefore performs current-state restoration, not general operation-outcome verification.

## 7. Persisted Outcome Verification

| Question | Finding |
|---|---|
| Is latest snapshot read enough to determine operation outcome? | Not in general. It determines a current persisted snapshot. It may be suggestive for cursor/direction writes where old and new values differ, but recovery is not given those values, so it does not perform that comparison. |
| Can success be distinguished from “no changes were saved”? | Not generically. The read may equal the candidate, previous state, or both for a no-op. No per-operation identity/receipt exists, by design for matched operations and absent from generic recovery. |
| Can a recovered snapshot be ambiguous? | Yes. Equal-valued states, another writer, or an operation with effects outside the task settings snapshot make attribution ambiguous. Matched transaction includes phrase statistics and result/history alongside cursor; recovery reads appSettings only, not all matched effects. Matched path currently does not enter generic recovery on its returned unknown result. |
| What if SQLite changes after the original operation? | The barrier blocks subsequent operations through the same queue. It does not exclude external writers. A change before SELECT is read as current state; a change after SELECT can make the published read stale unless a newer queue-owned command generation has already been confirmed. |
| How is a snapshot read before another operation finishes excluded? | The queue barrier excludes later commands in that runtime. The originating command's promise has reached unknown/error before barrier establishment. External writes are not excluded. Generation comparisons reject older recovery against newer confirmed in-memory command state, not external DB writes that have no command generation. |
| Does the barrier prevent parallel operations? | It prevents the queue pump from executing later admitted commands while active. It does not cancel an already-running command (barrier is established after it returns/throws), and does not govern code that writes DB outside that runtime. |

**State recovery vs operation confirmation:** state recovery means replacing in-memory state with the latest readable persisted state. Operation confirmation means proving that a specific operation's effects committed or did not commit. Current implementation provides the first on successful read/publication and generation checks; it does not generally provide the second. This limitation must be stated directly under ADR §10.4.

## 8. Recovery Barrier Guarantees

### Guaranteed by current implementation

- For same-runtime operations, the queue does not execute the next pending entry while `activeBarrier` is non-null.
- Duplicate notifications for an in-flight/succeeded barrier do not start a duplicate simultaneous read.
- Recovery generations prevent older overlapping reads from publishing after a newer retry generation.
- `publishRecoveredSnapshot()` rejects a token older than `latestConfirmedCommandGeneration` and rejects an older recovery generation.
- Barrier release is private to the coordinator/runtime closure and happens only after successful publication.
- Failed, cancelled, or superseded recovery leaves the barrier active; explicit retry can start a new generation after failure/cancellation.

### Not guaranteed

- The SQLite query is not cancelled by `AbortSignal`; cancellation suppresses publication after the read resolves.
- The barrier does not lock SQLite against writers outside the runtime.
- A generation token does not prove the operation's commit result.
- There is no compare-and-swap between read and publication.
- Recovery does not inspect every durable side effect of a multi-effect operation.
- If the settings publisher updates settings memory and then the TaskManager callback throws, there is no rollback of that partial in-memory publication. The callback is synchronous and normally resolves selection/publishes AppContext, but the boundary is not transactional.

## 9. TaskManager.load() Analysis

`TaskManager.load(context)` exists to load the normalized persisted task/settings projection through the task repository and publish it under an active queue command context. Repository read validates context ownership; repository publish validates it again. The method increments the AppContext revision and assigns the active command generation.

The method does not write SQLite. It is consistent with an initialization/read contract, not with the literal idea that every publication must be preceded by a fresh write. ADR §5.5 says startup must load and normalize persisted confirmed state, then publish to AppContext before training commands consume it. That makes startup initialization a separate semantic scenario from a live reconciliation barrier.

The repository search found no production `.load(...)` call, TaskManager construction site, or startup composition in `src`. Consequently:

- the startup owner and actual wiring are not established by this source tree;
- method existence does not prove §5.5 is implemented end-to-end;
- routing live recovery through `load()` is not proven semantically equivalent;
- startup load uses an active queue context, while recovery runs when the barrier blocks command admission and has no active context.

Under ADR §3.8, `App.tsx` is the composition root and should own dependency construction. Whether it (or another bootstrap layer) is expected to own startup task initialization is unresolved because corresponding source wiring was not found.

## 10. ADR Conformance Matrix

| Requirement | Scenario | Status | Reason |
|---|---|---|---|
| Successful persistence precedes publication (§4.7, §4.2) | New task mutation | COMPLIANT | TaskManager persists first and publishes only on committed result. |
| Cursor transition persists before publication (§6, §6.1) | Manual Next/cursor | COMPLIANT | Cursor projection is written before TaskManager publication. |
| Cancellation race does not silently assume durable and memory state identical (§6.3) | Cursor cancellation | COMPLIANT for handling; recovery outcome proof NOT PROVEN | Compensation is attempted; unknown compensation enters reconciliation, which restores current state but cannot attribute outcome. |
| Direction persistence precedes combined direction/phrase publication (§7.1) | Direction | COMPLIANT for ordering | Awaited persistence precedes AppContext direction publication. |
| Matched persistent effects atomic and candidate only after transaction success (§8.2) | Matched | COMPLIANT in observed path | Existing transaction boundary and commit check precede snapshot publish. |
| Uncertain covered operation creates barrier and blocks later conflicting commands (§10.1, §10.3) | Generic uncertain operation | COMPLIANT within queue | Barrier established after unknown/error; pump stops. External writers are outside scope. |
| Recovery owned by one coordinator (§10.2) | Recovery | COMPLIANT | Coordinator owns recovery/retry; queue owns FIFO/barrier. |
| Recovery establishes which state is actually committed (§10.3) | Generic recovery | NOT PROVEN | Current read yields latest state, but operation outcome is not checked against expected states. |
| Recovery establishes actual persisted result for covered operation (§10.4) | Generic recovery | NOT PROVEN | Token/callback lack operation candidate/previous projection; single latest-row read cannot generally prove attribution. |
| Recovery does not restore stale state over newer confirmed state (§10.4) | Recovery | COMPLIANT for queue-confirmed generations; NOT PROVEN for out-of-band DB writes | Command/recovery generation checks exist; no external DB version/CAS. |
| Startup loads state before training consumes it (§5.5) | Startup | NOT PROVEN | Load method exists, but no production invocation/composition was found in `src`. |
| Apply unknown does not enter generic recovery (§5.2) | Apply | COMPLIANT | `ApplyTaskUseCase` consumes unknown as application failure inside admitted command. |

## 11. Confirmed Architectural Gaps

1. **Outcome attribution gap:** the recovery API carries barrier and generation metadata, not the uncertain operation's old/new state or side-effect scope. Recovery can publish latest state but cannot generically prove the outcome of the triggering operation.
2. **Durable scope gap:** recovery reads `appSettings`. It does not verify auxiliary durable effects (for example matched statistics/result rows). The matched path does not currently use generic recovery for a returned unknown result, consistent with its special transaction policy, but the system-wide recovery guarantee should be scoped accordingly.
3. **External writer gap:** same-queue serialization does not cover DB writes outside the runtime; no CAS/revision is persisted in DB for recovery to validate.
4. **Startup wiring gap:** `TaskManager.load()` has no discovered production call site in `src`, so ADR §5.5's end-to-end startup ordering is not proven.
5. **Signal gap:** recovery cancellation cannot stop the SQLite read because the settings callback ignores the passed signal.

These are audit findings, not authorization to change the architecture. In particular, adding operation IDs, durable receipts, a second writer, or queue changes is outside this stage and conflicts with stated constraints.

## 12. Unresolved Questions

1. For generic §10.4 recovery, does “actual persisted result” mean adopting the latest current persisted application state, or proving the specific triggering operation's outcome? The wording “for operations covered by this protocol” suggests operation-level scope, but code exposes only state-level recovery.
2. Which concrete operations are covered by generic reconciliation? The queue is generic, but persistence implementations differ (single settings row, cursor compensation, matched multi-table transaction, Apply exception).
3. Is the appended §8.6 discussion resolution after `**End of ADR**` authoritative despite its placement? The ADR is itself marked pending review. Also no §8.5 heading exists.
4. Where is TaskManager constructed and `load()` called in the real application bootstrap, if outside `src` or through indirect naming?
5. Are there supported writers of `appSettings` outside `TrainingCommandQueue`? If yes, barrier and generation checks cannot detect them.
6. Does the product require cancellable DB reads, or is publication suppression after read completion sufficient?

## 13. Conclusions and Recommended Next Stage

Current recovery is a valid **latest persisted state restoration** mechanism within its runtime barrier, and current mutation paths generally honor persistence-before-confirmed-publication. However, based on ADR §10.3–10.4, the repository does not prove that generic recovery establishes the committed/not-committed outcome of the specific uncertain operation in all cases. The correct conformance status for that guarantee is **NOT PROVEN**, not NON-COMPLIANT, because the ADR does not define a verification algorithm and the recovery contract may intend state restoration rather than operation attribution.

Reading SQLite does not inherently require a fresh write before publication. The read gives evidence of a persisted current state; it does not necessarily prove operation attribution. A redundant write would not repair that distinction and may cause a stale overwrite.

Recommended next stage is a decision-only clarification of ADR §10.3–10.4: define the scope of “actual persisted result,” specify which operations are covered, and state whether state-level restoration is sufficient. Separately establish the actual startup owner/call site for §5.5. Do not implement a recovery write or alter the queue/coordinator based on this audit alone. If operation-level proof is required, record the needed architectural change in an explicitly reviewed ADR before implementation; this audit grants no implementation authorization.

### Investigated files

- `ArchitectureDecisionRecord.md` — §§2.1, 3.1, 3.8, 4.2, 5.1–5.5, 6, 7, 8.1–8.4, 10.1–10.4, 11.6, appended discussion resolution labelled §8.6.
- `src/application/TrainingCommandQueue.ts` — command outcomes, barrier, context ownership, FIFO pump.
- `src/application/TrainingReconciliationCoordinator.ts` — recovery generations, cancellation, retry, publish/release protocol.
- `src/db/settings.ts` — write transactions, read/normalize, recovery callbacks, unknown outcome errors.
- `src/application/TaskManager.ts` — load, task/cursor persistence and publication.
- `src/application/TaskSnapshotRepository.ts` — repository delegation and context requirements.
- `src/application/ApplyTaskUseCase.ts` — Apply unknown-outcome exception.
- `src/application/TrainingController.ts` — Next cursor unknown routing.
- `src/application/MatchedOperationUseCase.ts` — matched outcome handling.
- `src/application/SetTrainingDirectionUseCase.ts` — direction persist-before-publish.
- `src/application/AppContext.ts` — confirmed shared snapshot publication.
- Searches across `src` for `TaskManager`, `.load(`, `requiresReconciliation`, and `status: 'unknown'`.
