# Apply Recovery Handoff Design

## Goal and scope

This document analyzes how an `ApplyTaskUseCase` should receive the outcome of an Apply whose persistence result is unknown, and how its required `TrainingController` continuation should be ordered against the existing FIFO. It is a design proposal only. It does not change implementation, ADR, persistence format, or the deferred Stage 8 matched-operation design.

## Current implementation findings

- `createTrainingCommandRuntime()` in `src/application/TrainingCommandQueue.ts` runs one FIFO. If an execution throws an error marked `requiresReconciliation`, it rejects that entry's promise and establishes the barrier. It then stops pumping later entries while the barrier exists.
- `TrainingReconciliationCoordinator` in `src/application/TrainingReconciliationCoordinator.ts` reads and publishes a recovered snapshot. On successful publication it clears pending recovery and calls the queue's barrier-release closure. A failed or cancelled recovery leaves the barrier active; an explicit retry can start another recovery generation.
- The coordinator has no operation-specific Apply result or callback. The recovered snapshot is published, but is not returned to the rejected originating `run()` promise. The current queue has no post-reconciliation continuation for an entry.
- `src/db/settings.ts` writes the full settings JSON in a SQLite transaction. `writeSettingsSnapshot()` returns `committed`, `not-committed`, or `unknown`; unknown is currently raised as `SettingsSnapshotOutcomeUnknownError` by the TaskEditor commit path. Recovery rereads the latest settings row and publishes it. The read/publish hooks carry barrier and generation tokens, but no persistence-operation identity or committed/not-committed proof for that operation.
- Consequently, the current recovery read can establish the actual current persisted settings snapshot, but the implementation shown here cannot always establish whether a particular Apply committed. Snapshot equality is not proof: the candidate may equal the prior state, or the same persisted values may have arisen independently of that write.
- ApplyTaskUseCase and its TrainingController handoff are target architecture documented in `TaskManagerContract.md`; this repository does not yet implement that use case. Existing cancellation and speech-session code therefore does not provide the missing recovery continuation. ADR §5.2 does establish the required semantics: do not revive the cancelled operation, start a new operation when restoring active prior training, and reject late events from the cancelled operation.

### Persistence adapter details

The installed `react-native-sqlite-storage` is 6.0.1. Its JavaScript transaction implementation queues `BEGIN`, the statements added by the transaction callback, and then `COMMIT`. The transaction success callback runs only after the adapter receives a successful callback for `COMMIT`. A statement error aborts and queues `ROLLBACK`; the transaction error callback is reached after rollback success, or with a rollback error if rollback itself fails. A failed `COMMIT` callback takes the adapter's commit-error path and is not followed by a rollback in that JS implementation. The Android native implementation maps begin/commit/rollback to `beginTransaction()`, `setTransactionSuccessful()` plus `endTransaction()`, and `endTransaction()` respectively. This establishes what the adapter reports, not a universal guarantee for lost native/bridge responses or device power loss.

`writeSettingsSnapshot()` currently treats every rejected `db.transaction()` as unknown except when its own cancellation/ownership sentinel fired. It does not preserve whether failure happened before BEGIN, during a statement, during rollback, or at COMMIT. A received successful transaction resolution is evidence that this invocation's commit callback succeeded. A failure before commit followed by an acknowledged successful rollback could prove not committed, but this code does not distinguish that case. A commit error, rollback error, missing/lost response, or process termination around commit must remain unknown unless stronger adapter-specific evidence exists. A transaction callback returning is not itself proof: commit is issued after callback statements are complete. A thrown callback does not establish the durable outcome either.

### Speech cancellation and stale events

`speakAndListen()` checks its cancellation predicate after awaited phases; `AsrService.startSession()` uses per-role generations to clean up a session whose asynchronous start was superseded. `stopSession()` increments the generation and moves an active ASR session to `draining`. However, `AsrSessionRegistry.accepts()` still accepts final/error events for a draining session (only partial events are rejected); after the drain timeout marks the session stopped, events are rejected. Thus the present ASR layer filters stopped sessions and stale starts, but does not by itself ensure every late final event is invalid immediately at Apply cancellation. ADR §5.2/§11.4 requires that stronger application/controller-level invalidation. Also, re-running `speakAndListen()` can stop an already-started session and start another; snapshot-state idempotence does not make this speech side effect idempotent.

## Contract requirements

For an unknown persistence result, the original Apply owns the application-level continuation. It must synchronize TrainingController from a recovered confirmed snapshot if the operation committed, or restore its captured prior runtime state if it did not. A cancelled speech operation is never resumed; its late events remain invalid.

TaskManager continues to own task state; TrainingController owns training runtime and speech lifecycle; TrainingCommandQueue owns the sole FIFO and barrier; TrainingReconciliationCoordinator owns the sole persistence recovery. Neither TaskManager nor the coordinator owns TrainingController lifecycle. No second queue, reconciliation owner, receipt schema, or independent retry mechanism is proposed here.

The queue must not begin a later conflicting command until the earlier Apply continuation completes. Otherwise B can change task/controller state after recovery adopts A's snapshot but before the controller has synchronized with A, violating consistency at the command boundary.

## Competing designs

### Operation-specific persistence evidence

| Evidence design | Exact committed evidence | Exact not-committed evidence | Survives process termination / lost response? | Distinguishes equal-valued writes? | Schema and settings JSON impact | Must remain unknown when |
|---|---|---|---|---|---|---|
| A. Operation ID plus durable outcome record | The record for this unique Apply operation and its settings write are committed atomically in the same SQLite transaction. A later read finds that operation's committed record. | After the write transaction is known terminal, a serialized durable read finds no record for the unique operation; atomicity guarantees the settings write and record could not split. | Yes after a committed transaction, subject to SQLite/device durability guarantees. It resolves a lost JS/native response once recovery can read the committed record. A process killed before commit leaves no record. | Yes: a distinct operation key attributes the record to this Apply, even if payload values are equal. | Requires additional persistent metadata/schema. The existing appSettings JSON can remain unchanged if metadata is separate. This is Apply-specific evidence, not reuse of Stage 8 `matched_operation`; no table/fields/schema are specified here. | The record cannot be read reliably; the original transaction may still be unresolved; storage is corrupt/unavailable; or platform durability/atomicity cannot be established. Absence before a terminal transaction is not proof. |
| B. Transaction-level adapter/execution evidence | The transaction promise resolves through a received successful COMMIT acknowledgement for this invocation. | The adapter reports a pre-commit failure and an acknowledged successful rollback, with proof the transaction is terminal. | No: the callback/phase is volatile. A successful callback proves commit while the process receives it; it is unavailable after process loss. A lost response cannot be reconstructed from the callback. | In the live call stack, yes, because the callback is tied to the invocation. After response loss/restart, no operation attribution remains. | No schema change; appSettings JSON unchanged. May require adapter API/phase reporting changes, not just current catch-all mapping. | COMMIT acknowledgement fails/is lost, rollback fails/is unacknowledged, transaction completion is uncertain, process ends before result delivery, or adapter/platform semantics do not prove terminal state. |
| C. Infer from existing persisted state and transaction guarantees | Only conditionally: if there is a known pre-write snapshot, an atomic transaction is terminal, no other writer could intervene, and the recovered state differs from the prior snapshot in a way uniquely identifying the candidate, a match can be circumstantial evidence. | Only conditionally: terminal transaction plus recovered prior state and an enforced no-intervening-writer guarantee can support rollback inference. | The values survive, but the causal inference and pre-write comparison may not. It does not solve general lost-response/process-restart cases. | No in general. An equal-valued Apply leaves no distinguishable trace; another writer can also produce identical values. | No schema change and JSON unchanged. | Candidate equals prior/current state, another writer can intervene, the transaction is not known terminal, prior snapshot is unavailable, or any recovery read is merely a later successful read without causal evidence. |

Under the current guarantees, A is the only general way among these to recover an operation-specific answer after process death or a lost commit response. B is useful for an uninterrupted process when a definitive callback is received, but the current settings wrapper discards phase detail and the outcome may already have been lost. C is not a general proof. If additional persistent metadata is disallowed, the honest result for ambiguous cases remains `unknown`; the architecture cannot promise the originating Apply a binary result in those cases.

### A. Return recovery result to the suspended originating command

The originating Apply waits for an operation-specific recovery result and then performs its own TrainingController continuation. The recovery owner must establish and deliver both the recovered confirmed snapshot and a committed/not-committed outcome tied to that Apply. The queue must keep later entries blocked until the continuation completes.

This requires the current `run()`/recovery handoff to keep or reconnect the original command after its unknown result; the current implementation rejects the promise immediately and has no such result. It also requires an operation-aware way to prove the result. The current snapshot read and value equality cannot do that in all cases. A failed controller continuation is a committed-state synchronization failure (if committed), not a persistence reconciliation result; retry ownership and policy remain unresolved. Cancellation and late-event handling stay with TrainingController/SpeechOrchestrator under §5.2.

### B. Queue-scoped post-reconciliation continuation

The original queue entry supplies an application-owned continuation. After the coordinator successfully recovers and TaskManager adopts the confirmed state, the queue hands the operation-specific outcome to that continuation while keeping its existing barrier active. The continuation calls TrainingController to synchronize or restore. The queue releases its barrier and resumes FIFO only after the continuation succeeds.

This requires a narrowly scoped extension to the existing queue/coordinator handoff and the original entry contract; it does not add another queue. The coordinator remains the persistence recovery owner and does not call TrainingController. An operation-specific outcome still must be established without equality. If controller synchronization fails, it must remain classified separately from persistence recovery; FIFO cannot safely pass the incomplete command boundary, but the ADR does not define whether to retain the barrier, fail closed, or provide an application-level recovery path. Cancellation and late events follow §5.2.

### C. Operation outcome/receipt at the existing persistence boundary

The persistence/recovery boundary maintains enough operation-specific evidence to resolve the uncertain write, and exposes that outcome to the originating Apply. The Apply then performs its TrainingController continuation. This can make committed versus not committed unambiguous without comparing settings snapshots, but it changes the current persistence/recovery contract and may require operation-aware durable evidence. The storage representation and receipt design are explicitly deferred to Stage 8 and must not be invented here.

The queue still needs the B-style ordering gate: FIFO cannot resume before the original Apply's controller continuation completes. The persistence boundary/coordinator owns only persistence outcome evidence, not controller lifecycle or sync retry. Controller failure is the same distinct committed-sync failure as in B. Cancellation and late events follow §5.2. This approach has the largest persistence-boundary implications and cannot be specified fully under the current Stage 8 constraint.

## Comparison

| Design | Operation result owner and delivery | Establish committed vs not committed | Snapshot to TrainingController | Barrier and FIFO | Controller sync failure | API / architecture impact |
|---|---|---|---|---|---|---|
| A. Return to suspended command | Recovery produces an operation-specific result; the queue delivers it to the original Apply promise/continuation | Requires operation-aware evidence; current snapshot read/equality is insufficient in general | Original Apply calls TrainingController with recovered confirmed snapshot or restores captured prior runtime state | Existing barrier must remain until Apply continuation finishes; B cannot start earlier | Not persistence reconciliation; committed task remains committed. Retry owner and failure policy unresolved | Changes originating command/recovery handoff; no second queue/owner, but current queue rejects the original promise too early |
| B. Queue-scoped continuation | Recovery produces the result; existing queue routes it to the original entry's application-supplied continuation | Same evidence gap as A | The original continuation calls TrainingController from confirmed recovery data or restores prior state | Existing barrier remains through continuation; release then resumes FIFO; B cannot start before A completes | Keep distinct from recovery failure; cannot safely release FIFO on incomplete synchronization. Exact blocked-state/failure policy is unspecified | Narrow existing queue/coordinator contract extension; no separate queue or lifecycle owner |
| C. Existing persistence boundary outcome | Existing persistence/reconciliation boundary owns operation-specific evidence; queue/application delivers outcome to Apply | Requires operation-aware persistence evidence, not snapshot equality; exact evidence/schema is deferred to Stage 8 | Apply performs sync/restore after the boundary returns recovered confirmed snapshot and outcome | Still needs B's existing-barrier continuation gate; release only after Apply continuation | Same committed-sync failure; no retry owner is assigned | Persistence contract change plus queue handoff; no second recovery owner, but receipt/storage details cannot be designed here |

All three designs require cancellation before persistence to remain a preparation step. The cancelled speech operation is never restarted; restoration, when needed, creates a new operation, and late events from the cancelled operation remain invalid.

## Recommended protocol: existing queue entry with a scoped continuation

Keep the B shape for handoff and FIFO. For evidence, require A's conceptual operation-specific durable evidence if the product requires conclusive outcome recovery across lost responses or process termination. The evidence belongs to the existing persistence boundary and must be committed atomically with the Apply write; this document defines no receipt schema or storage representation. A received successful transaction acknowledgement remains sufficient to report committed in the live process; acknowledged pre-commit rollback may report not committed only when the adapter proves the transaction terminal. Do not infer either result from settings equality. If the project will not accept additional persistent metadata, the outcome must remain unknown whenever transaction-level evidence is lost; that limitation blocks the requested binary handoff.

This preserves one FIFO and one reconciliation owner, keeps TrainingController lifecycle in the originating application operation, and gives ordering a clear owner: the queue does not release its existing barrier until the original entry's continuation completes. The coordinator only reconciles persistence and delivers its recovery result through the existing runtime boundary; it never synchronizes TrainingController.

The protocol contract is:

1. Apply captures the prior runtime state and cancels the current speech operation. It submits persistence through its admitted queue entry.
2. If persistence returns a definite not-committed result, Apply restores the prior runtime state per ADR §5.2. If training was active, it starts a new operation for the previous phrase. No uncertain recovery is needed.
3. If persistence is known committed, Apply synchronizes TrainingController from the committed confirmed snapshot. A synchronization failure is reported as committed task state plus controller-sync failure; it is not reclassified as persistence uncertainty.
4. If persistence is unknown, the queue establishes its existing barrier and keeps later conflicting entries blocked. The coordinator reads actual persistence and TaskManager adopts the recovered confirmed snapshot.
5. The recovery path must determine the outcome of this specific Apply from operation-aware evidence, not by comparing snapshot values. It hands that outcome and the recovered confirmed snapshot to the original Apply continuation.
6. The continuation synchronizes TrainingController from the recovered snapshot when committed. When not committed, it restores the captured prior runtime state, starting a new operation if training was active. It never resumes the cancelled operation; late events from it remain invalid.
7. Only after the continuation completes successfully does the queue release the existing barrier and resume pending commands in FIFO order. If recovery cannot prove the operation outcome, the barrier remains active and no controller state is guessed. If the recovered outcome is known but the controller continuation fails, keep the existing barrier active and fail closed: the original Apply remains unresolved, and no queued command (including non-conflicting work under the current strict FIFO) executes. Do not automatically invoke the continuation again. A release/resolution requires explicit authorization through the originating application operation after controller runtime and speech-operation status are known; no such resolution API is defined here. This is a blocked state, not persistence reconciliation.

This is a contract recommendation, not a claim that the current queue or coordinator implements it. The fail-closed policy is recommended, but safe in-process resolution after partial controller/speech effects is not defined by current contracts. No receipt schema or retry API is specified.

## Unknown-outcome sequence

```mermaid
sequenceDiagram
  actor UI as TaskEditor
  participant UC as ApplyTaskUseCase
  participant Q as Existing TrainingCommandQueue
  participant RC as TrainingReconciliationCoordinator
  participant Repo as Existing persistence boundary
  participant TM as TaskManager
  participant DB as Persisted settings
  participant TC as TrainingController
  participant SO as SpeechOrchestrator

  UI->>UC: execute Apply
  UC->>Q: enqueue original Apply entry
  Q->>UC: execute in FIFO slot
  UC->>TC: capture prior runtime state; cancel current operation
  TC->>SO: cancel speech operation
  UC->>Repo: persist candidate
  Repo-->>UC: outcome unknown
  UC-->>Q: mark original entry requires reconciliation
  Note over Q: Keep existing barrier; later FIFO entries remain blocked
  Q->>RC: recover for this barrier
  RC->>Repo: read actual persisted state and resolve this operation
  Repo->>DB: read persisted snapshot and operation-specific evidence
  DB-->>Repo: actual confirmed state and evidence
  Repo-->>RC: operation outcome plus recovered snapshot
  RC->>TM: adopt recovered confirmed snapshot
  TM-->>RC: adopted
  RC-->>Q: recovery result for original entry
  Q-->>UC: invoke original Apply continuation; keep barrier active
  alt operation committed
    UC->>TC: synchronize recovered confirmed snapshot
    opt prior training active and recovered task non-empty
      TC->>SO: start new speech operation
    end
  else operation not committed
    UC->>TC: restore captured prior runtime state
    opt prior training active
      TC->>SO: start new operation for previous phrase
    end
  end
  Note over TC,SO: Never resume the cancelled operation; reject its late events
  alt continuation succeeds
    UC-->>Q: continuation completed
    Q->>Q: release the same barrier
    Q->>Q: resume pending entries in FIFO order
  else continuation fails after outcome is known
    UC-->>Q: controller synchronization/restoration failed
    Note over Q,UC: Keep barrier active; original Apply unresolved; do not auto-retry or resume FIFO
  end
  opt process terminates while unresolved; later process starts
    Note over Q,RC: In-memory queue, barrier, callbacks, and active speech operation are lost
    RC->>Repo: perform startup recovery using durable operation evidence
    Repo-->>RC: current confirmed persisted snapshot and operation outcome, or unknown
    RC->>TM: initialize/adopt current confirmed snapshot
    Note over TC: New TrainingController starts from current persisted snapshot; do not resume prior speech session
    Note over Q: No old pending FIFO commands survive; admit new commands only after startup state initialization
  end
```

The `operation-specific evidence` exchange above is a required capability, not present in the current implementation and not a proposed receipt schema. Startup recovery is also a target contract, not current behavior. Durable operation evidence can distinguish the old Apply after restart; without it, ambiguous outcomes remain unknown even though startup can read current settings.

## FIFO race and command-boundary guarantee

For Apply A unknown with Apply B already pending, B **must not** start after the coordinator adopts A's recovered snapshot but before A's TrainingController continuation completes. Doing so would allow B to observe/update TaskManager state while TrainingController still reflects the pre-A state. The required boundary is: recovered snapshot adopted, A's corresponding controller sync or prior-state restoration completed, then release the same barrier, then execute B.

ADR §4.3 says later Apply operations must not overtake earlier unresolved Apply operations. ADR §10.1 and §10.3 stop conflicting commands while the persistence barrier is active, but §10.3 currently says the queue releases that barrier after reconciliation confirmation, then pending commands continue. ADR §5 requires training to use the confirmed Apply state, but does not say that this application continuation is part of reconciliation completion or precedes release. The exact rule needing clarification is ADR §10.3 steps 5–7: distinguish “persistence recovery complete,” “operation-specific outcome delivered,” “TaskManager snapshot adopted,” and “originating command continuation complete”; release the same barrier only after all required steps, then resume FIFO. §10.2 should state that recovery can establish and return the originating operation's outcome only when supported by sufficient evidence, without assigning controller lifecycle to the coordinator.

## Failure semantics

| Case | Persistence/task state | Apply / TrainingController behavior | Queue and recovery behavior |
|---|---|---|---|
| 1. Persistence definitely not committed | Candidate is not active; prior task and cursors remain | Restore prior runtime state per §5.2; if previously active, start a new operation for the prior phrase; late events from cancelled operation remain invalid | Ordinary command failure; no unknown-outcome recovery is required |
| 2. Persistence committed, then normal controller sync failed | Task remains committed | Report committed plus sync failure; do not call it a persistence failure or route it to the coordinator | ADR does not assign retry owner or specify whether/how FIFO proceeds after failed sync |
| 3. Initially unknown; recovery confirms committed | Recovered committed snapshot is adopted by TaskManager | Original Apply continuation synchronizes TrainingController from that recovered snapshot; new speech operation as applicable; cancelled operation is not resumed | Existing barrier stays until continuation succeeds, then FIFO resumes. Requires operation-specific proof and handoff |
| 4. Initially unknown; recovery confirms not committed | Recovered actual snapshot is adopted; Apply candidate is not active | Original Apply continuation restores captured prior runtime state; start a new operation if previously active; cancelled operation is not resumed | Existing barrier stays until continuation succeeds, then FIFO resumes. Requires operation-specific proof and handoff |
| 5. Recovery itself fails | Outcome remains unresolved; no candidate is published as confirmed | Do not synchronize from candidate or guess prior/committed state; originating Apply remains unresolved | Existing barrier remains active. Existing diagnostics/retry entry point can retry recovery; no FIFO command passes the barrier |
| 6. Post-recovery TrainingController sync/restoration fails | Persistence outcome remains whatever recovery proved; a committed task stays committed and recovered snapshot remains TaskManager-confirmed | Report controller continuation failure separately; do not recast it as persistence reconciliation or automatically replay sync/speech | Keep the same existing barrier active, keep original Apply unresolved, fail closed, and run no queued command. Any explicitly authorized resolution belongs to the original Apply application operation after runtime/speech status is known; no resolution/retry API is specified |
| 7. Process terminates while unresolved, then restarts | Database retains whichever settings transaction actually committed; in-memory TaskManager/queue/controller and queued commands are lost | Do not resume old Apply continuation or speech operation. Initialize a fresh inactive TrainingController from the currently confirmed persisted snapshot; old speech events must be rejected by session identity/lifecycle filters | Old barrier and pending FIFO disappear with the process. New commands are not admitted until startup recovery/adoption and controller initialization finish. Durable operation evidence resolves the old Apply outcome; without it, that outcome remains unknown. Startup behavior is not implemented today |

Cases 2 and 6 are controller synchronization failures after persistence is known. Case 6's recommended policy is fail closed on the same barrier with no automatic retry; the safe explicit resolution is still unspecified. Case 2 occurs on the normal known-commit path, before an unknown-outcome barrier exists; ADR must clarify its FIFO/blocked-state policy too. Neither case belongs to persistence reconciliation.

## Continuation failure policy alternatives

| Policy | Owner and resolution authority | Idempotent state sync / speech effects | Termination and queued work | Conflicts, extra owners, and assessment |
|---|---|---|---|---|
| A. Keep existing barrier until the same continuation succeeds | Original Apply application operation retains unresolved continuation; queue retains its existing barrier. No automatic retry. A retry/release could only be explicitly authorized through that originating application operation after establishing current runtime/speech status. | ADR §4.2 supports idempotent snapshot adoption, but does not prove that replaying speech startup is harmless. Current `speakAndListen()` can stop/restart an active session; an operation-aware speech lifecycle result is needed before replay. | Queued entries remain pending; current strict FIFO means even nominally non-conflicting commands wait. Process termination loses in-memory operation/barrier; restart must initialize from actual persisted state and must not revive old speech. | No second queue/barrier/coordinator/retry owner. Best preserves command-boundary consistency. Risk: in-process failure can leave FIFO blocked until explicit resolution or process restart. **Recommended fail-closed behavior.** |
| B. Keep barrier and expose an application-level resolution action | Original Apply owns unresolved continuation; an explicit caller/user action routed to that use case may request resolution. | Safe only if TrainingController sync is idempotent and speech start has separately queryable/operation-idempotent lifecycle semantics. Current contract/code does not establish the latter; no action/API is specified here. | Queue remains pending until explicit resolution; restart loses the action and needs startup hydration. | No independent queue or reconciliation owner, but it is an explicit application-level resolution policy. Do not prescribe mechanics until speech outcome can be determined. Could later resolve policy A's blocked state. |
| C. Release barrier and track “TrainingController unsynchronized” separately | A new readiness state needs an owner and every conflicting command must gate against it. | Sync may be retried, but speech side effects still need separate deduplication. | Some non-conflicting commands might proceed only with a conflict taxonomy and readiness checks; otherwise inconsistency leaks to FIFO. State must survive/reconstruct on restart if relied upon. | Adds a second state gate that functions like another barrier and a retry owner; weakens the single-barrier contract. Reject. |
| D. Coordinator retries TrainingController continuation | Coordinator would own controller lifecycle recovery in addition to persistence reconciliation. | It cannot safely retry speech start from snapshot idempotency alone; duplicate/interrupted speech operations remain possible. | It would hold queue progress and require recovery state spanning restarts. | Violates ownership boundaries and makes coordinator a controller retry owner. Reject. |

The recommendation is to retain the existing barrier and fail closed, never auto-retrying a failed continuation. The original Apply remains the logical owner of the unresolved continuation. A safe explicit in-process resolution mechanism is not currently defined; inventing one would exceed this design stage. Until its preconditions and authority are specified, the queue remains blocked. On restart, the old in-memory continuation cannot be resumed: initialize TrainingController from the current persisted snapshot in an inactive state, and do not recreate the old speech operation. Whether product behavior should resume training after restart is a separate decision.

## Exact ADR clarification required

The minimum ADR clarification before implementation should:

1. **ADR §4.3:** serialize an Apply through its complete application continuation, not only until its persistence outcome is known. A later conflicting command cannot start before the earlier Apply has synchronized/restored TrainingController.
2. **ADR §5:** specify unknown-outcome branches: reconcile the operation-specific persistence result, adopt only the recovered confirmed TaskManager snapshot, then have the original Apply operation synchronize or restore TrainingController. The cancelled speech operation is never resumed and late events are invalid. Distinguish controller continuation failure after known persistence from persistence failure/reconciliation.
3. **ADR §10.1/§10.3:** distinguish persistence recovery completion, outcome delivery, TaskManager adoption, and continuation completion. The queue retains its one existing barrier through the original Apply continuation and releases it only after success; queue sequences but does not own controller lifecycle. Pending FIFO resumes afterward.
4. **ADR §10.2:** recovery returns an operation-specific outcome only when evidence proves it. Snapshot equality is insufficient; durable operation outcome metadata may be required for lost-response/restart recovery. Do not prescribe record schema here or reuse `matched_operation` by assumption; keep Apply evidence separate from ADR §8.
5. **ADR §10:** for known persistence outcome with failed TrainingController continuation, default to fail closed on the same barrier with no automatic retry. The original Apply remains unresolved; explicit resolution authority and safe speech-lifecycle retry preconditions are required before FIFO release. Also specify that after process restart old queued commands/continuations are gone and fresh TrainingController initializes from confirmed state without reviving old speech.

The current ADR does not settle these handoff/failure rules, and current persistence has no operation-specific evidence. Therefore this design cannot claim implementation readiness until the ADR contract is clarified and the project accepts durable Apply outcome evidence (or explicitly accepts that some outcomes remain unknown). Continuation resolution and restart/resume behavior also need explicit application/product decisions.

## Remaining unresolved questions

1. Will the project accept Apply-specific durable operation outcome metadata (separate from Stage 8 `matched_operation`) so recovery can distinguish equal-valued writes after process death/lost responses? If not, which cases are explicitly allowed to remain unknown?
2. What exact existing queue/coordinator boundary delivers proven outcome and recovered snapshot to the original Apply continuation while preserving a single barrier owner?
3. After a failed post-recovery continuation, who can explicitly resolve the fail-closed original Apply, and how can that action establish whether speech already started without replaying it?
4. What FIFO policy and resolution owner apply to controller sync failure after a normal known commit (case 2), where no persistence barrier exists?
5. Does product require training to resume after process restart? Recommended safe baseline is a fresh inactive controller initialized from currently persisted state; old speech is never resumed.
6. What controller-level generation/identity rule makes all late events invalid immediately when Apply cancels speech? Current `draining` registry state can still accept final/error events until stopped.
7. Should the queue block all pending commands, as current strict FIFO does, or only conflicting commands? Recommendation retains strict FIFO while Apply continuation is unresolved.

