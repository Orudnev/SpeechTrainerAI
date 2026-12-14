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

## Contract requirements

For an unknown persistence result, the original Apply owns the application-level continuation. It must synchronize TrainingController from a recovered confirmed snapshot if the operation committed, or restore its captured prior runtime state if it did not. A cancelled speech operation is never resumed; its late events remain invalid.

TaskManager continues to own task state; TrainingController owns training runtime and speech lifecycle; TrainingCommandQueue owns the sole FIFO and barrier; TrainingReconciliationCoordinator owns the sole persistence recovery. Neither TaskManager nor the coordinator owns TrainingController lifecycle. No second queue, reconciliation owner, receipt schema, or independent retry mechanism is proposed here.

The queue must not begin a later conflicting command until the earlier Apply continuation completes. Otherwise B can change task/controller state after recovery adopts A's snapshot but before the controller has synchronized with A, violating consistency at the command boundary.

## Competing designs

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

Recommend the B shape, with operation-outcome proof supplied by the existing persistence/reconciliation boundary, subject to the evidence gap below. This preserves one FIFO and one reconciliation owner, keeps TrainingController lifecycle in the originating application operation, and gives the required ordering a clear owner: the queue does not release its existing barrier until the original entry's continuation completes. The coordinator only reconciles persisted state and reports recovery completion/outcome through the existing runtime boundary; it never synchronizes TrainingController.

The protocol contract is:

1. Apply captures the prior runtime state and cancels the current speech operation. It submits persistence through its admitted queue entry.
2. If persistence returns a definite not-committed result, Apply restores the prior runtime state per ADR §5.2. If training was active, it starts a new operation for the previous phrase. No uncertain recovery is needed.
3. If persistence is known committed, Apply synchronizes TrainingController from the committed confirmed snapshot. A synchronization failure is reported as committed task state plus controller-sync failure; it is not reclassified as persistence uncertainty.
4. If persistence is unknown, the queue establishes its existing barrier and keeps later conflicting entries blocked. The coordinator reads actual persistence and TaskManager adopts the recovered confirmed snapshot.
5. The recovery path must determine the outcome of this specific Apply from operation-aware evidence, not by comparing snapshot values. It hands that outcome and the recovered confirmed snapshot to the original Apply continuation.
6. The continuation synchronizes TrainingController from the recovered snapshot when committed. When not committed, it restores the captured prior runtime state, starting a new operation if training was active. It never resumes the cancelled operation; late events from it remain invalid.
7. Only after the continuation completes successfully does the queue release the existing barrier and resume pending commands in FIFO order. If recovery fails, the barrier remains active, as today. If the controller continuation fails, it is a separate synchronization failure and FIFO must not run a conflicting next command; the failure/retention policy requires explicit ADR clarification before implementation.

This is a contract recommendation, not a claim that the current queue or coordinator implements it. The operation-aware evidence mechanism and controller-continuation failure policy remain unresolved; no receipt schema or retry API is specified.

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
  UC-->>Q: continuation completed
  Q->>RC: acknowledge continuation; complete existing barrier
  RC-->>Q: release existing barrier
  Q->>Q: resume pending entries in FIFO order
```

The `operation-specific evidence` exchange above is a required capability, not present in the current implementation and not a proposed receipt schema. The diagram also assumes successful controller continuation; the failure case is deliberately not represented as ordinary recovery completion.

## FIFO race and command-boundary guarantee

For Apply A unknown with Apply B already pending, B **must not** start after the coordinator adopts A's recovered snapshot but before A's TrainingController continuation completes. Doing so would allow B to observe/update TaskManager state while TrainingController still reflects the pre-A state. The required boundary is: recovered snapshot adopted, A's corresponding controller sync or prior-state restoration completed, then release the same barrier, then execute B.

ADR §4.3 says later Apply operations must not overtake earlier unresolved Apply operations. ADR §10.1 and §10.3 stop conflicting commands while the persistence barrier is active, but §10.3 currently says the queue releases that barrier after reconciliation confirmation, then pending commands continue. ADR §5 requires training to use the confirmed Apply state, but does not say that this application continuation is part of reconciliation completion or precedes release. The exact rule needing clarification is ADR §10.3 steps 5–7: distinguish “persistence snapshot recovered/adopted” from “originating command continuation completed,” and require the latter before releasing the barrier and resuming FIFO. §10.2 should also state that recovery supplies the originating operation's outcome, without assigning controller lifecycle to the coordinator.

## Failure semantics

| Case | Persistence/task state | Apply / TrainingController behavior | Queue and recovery behavior |
|---|---|---|---|
| 1. Persistence definitely not committed | Candidate is not active; prior task and cursors remain | Restore prior runtime state per §5.2; if previously active, start a new operation for the prior phrase; late events from cancelled operation remain invalid | Ordinary command failure; no unknown-outcome recovery is required |
| 2. Persistence committed, then normal controller sync failed | Task remains committed | Report committed plus sync failure; do not call it a persistence failure or route it to the coordinator | ADR does not assign retry owner or specify whether/how FIFO proceeds after failed sync |
| 3. Initially unknown; recovery confirms committed | Recovered committed snapshot is adopted by TaskManager | Original Apply continuation synchronizes TrainingController from that recovered snapshot; new speech operation as applicable; cancelled operation is not resumed | Existing barrier stays until continuation succeeds, then FIFO resumes. Requires operation-specific proof and handoff |
| 4. Initially unknown; recovery confirms not committed | Recovered actual snapshot is adopted; Apply candidate is not active | Original Apply continuation restores captured prior runtime state; start a new operation if previously active; cancelled operation is not resumed | Existing barrier stays until continuation succeeds, then FIFO resumes. Requires operation-specific proof and handoff |
| 5. Recovery itself fails | Outcome remains unresolved; no candidate is published as confirmed | Do not synchronize from candidate or guess prior/committed state; originating Apply remains unresolved | Existing barrier remains active. Existing diagnostics/retry entry point can retry recovery; no FIFO command passes the barrier |
| 6. Post-recovery TrainingController sync/restoration fails | Persistence outcome remains whatever recovery proved; a committed task stays committed | Report controller continuation failure separately; do not recast it as persistence reconciliation | Do not run a conflicting later command while the command boundary is inconsistent. ADR must define whether the same barrier remains held and what operator/application action resolves it; do not invent an independent retry owner |

Cases 2 and 6 are controller synchronization failures after persistence is known. The current ADR does not assign their retry ownership or fully specify FIFO behavior. Any future policy must keep them distinct from persistence recovery.

## Exact ADR clarification required

The minimum ADR clarification before implementation should:

1. Extend ADR §10.3 so successful persistence reconciliation does not by itself release the barrier: the original command's application-level continuation must first consume the operation-specific recovered outcome and complete its required TrainingController sync/restoration. The same existing queue barrier remains held during that continuation; later conflicting FIFO commands cannot start earlier.
2. Clarify §10.2 that recovery must make an unambiguous committed/not-committed determination for the originating operation and return it, together with the recovered confirmed snapshot, through the original command handoff. Do not specify receipt fields or storage format here; Stage 8 owns that design.
3. State that the queue sequences but does not own controller lifecycle; ApplyTaskUseCase calls TrainingController, and TaskManager/coordinator never do.
4. Define the fail-closed behavior when the persistence outcome is known but the required controller continuation fails: whether the existing barrier stays active and what authorized resolution permits FIFO to continue. Do not silently treat this as persistence reconciliation or assign retry ownership to the coordinator.

The current ADR does not settle points 1–2, and does not provide the operation-aware persistence evidence required by point 2. Therefore this design cannot claim implementation readiness until the ADR contract is clarified and Stage 8 resolves the evidence mechanism without assuming snapshot equality.

## Remaining unresolved questions

1. What operation-aware evidence at the existing persistence boundary distinguishes this Apply committed from not committed when the recovered values equal the prior or candidate values? This design intentionally specifies no receipt schema; the decision belongs to the deferred persistence/Stage 8 contract.
2. What exact existing queue/coordinator boundary delivers the operation outcome and recovered snapshot back to the original Apply continuation while preserving a single barrier owner?
3. When controller synchronization/restoration fails after recovery has proved persistence, does the queue retain the existing barrier indefinitely, or is there another explicitly authorized command-boundary resolution? Who owns that resolution without creating an independent retry mechanism?
4. For known-commit controller sync failure outside unknown recovery, what is the FIFO policy and retry owner? ADR §5 establishes that the task is committed but does not define this policy.
5. Does the intended invariant block only conflicting commands or all commands while Apply continuation is incomplete? The recommendation blocks later conflicting task/training commands; any narrower classification needs explicit command-conflict rules.

