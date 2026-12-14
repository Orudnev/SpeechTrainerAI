# Architecture Decision Record — Task Management and Training Architecture

**Status:** Reconstructed draft — pending review and approval
**Scope:** Task management, training lifecycle, speech orchestration, persistence, and coordination
**Purpose:** Establish explicit ownership boundaries, application-level coordination contracts, and consistency guarantees for Task and Training operations.

---

## 1. Context and Problem Statement

The current Task and Training implementation has responsibilities distributed across UI components, application services, persistence helpers, and speech-related modules.

Some operations affect several parts of the application simultaneously. For example:

- Applying a modified task affects persisted task data and the active training state.
- Advancing to the next phrase changes a task cursor and the phrase displayed by the training UI.
- Matching a phrase may update phrase data, results, cursors, and error-related state.
- Changing the training direction affects cursor selection and the active speech operation.
- Persistence failures and cancellation can leave the in-memory state and persisted state inconsistent.
- Asynchronous speech and persistence operations may complete after a newer operation has already started.

Without explicit ownership and coordination contracts, these operations can produce duplicated effects, stale state, race conditions, or partially applied changes.

This ADR establishes the target architecture and the consistency guarantees required for Task Management and Training.

The architecture must separate task data management, training lifecycle management, speech orchestration, UI responsibilities, and application-level coordination.

---

## 2. Architectural Goals and Non-Goals

### 2.1 Goals

The target architecture must:

1. Establish a single owner for each category of application state.
2. Separate Task Management from Training lifecycle management.
3. Keep speech orchestration independent from task and training business logic.
4. Coordinate cross-component operations through explicit application-level use cases.
5. Ensure that persistence success is the prerequisite for committing state transitions.
6. Preserve the previous confirmed state when an operation fails.
7. Prevent stale asynchronous results from changing the current training state.
8. Provide FIFO execution for conflicting training commands.
9. Support recovery when the result of a persistence operation is uncertain.
10. Make matched operations idempotent and transactionally consistent.
11. Allow incremental implementation without requiring an immediate rewrite of unrelated functionality.

### 2.2 Non-Goals

This ADR does not define:

- The final database schema for matched-operation receipts.
- The final contract or serialization format of `MatchedCommitReceipt`.
- A complete redesign of result counting or statistics.
- A mandatory redesign of the existing speech orchestration implementation.
- The final removal of legacy `ErrorItems` functionality.
- UI layout or presentation details.

These concerns may be addressed by subsequent decisions or dedicated refactoring work.

---

## 3. Component Responsibilities and Ownership

Each component must have a clearly defined responsibility and must not take ownership of another component's state.

### 3.1 TaskManager

`TaskManager` is the single owner of task data and task-related operations.

Responsibilities:

- Managing the task list.
- Managing the currently selected task.
- Creating, modifying, deleting, and saving tasks.
- Managing task configuration.
- Managing `itemUids` and topics.
- Maintaining compatibility with the existing `ErrorItems` behavior where required.
- Managing task cursors (`indf` and `indr`).
- Persisting task-related state.
- Publishing confirmed task-state changes.

`TaskManager` must not:

- Manage the training lifecycle.
- Decide which phrase is currently active in the training session.
- Start or stop speech operations.
- Call `TrainingController`.
- Contain training UI logic.

TaskManager exposes public contracts through which other application components can access or modify task state.

### 3.2 TrainingController

`TrainingController` is the single owner of training state and lifecycle.

Responsibilities:

- Maintaining the active `phraseUid`.
- Managing phrase navigation.
- Managing the `matched` state.
- Handling manual Next operations.
- Synchronizing training state with the active task.
- Managing the current training direction.
- Coordinating cancellation of the current speech operation.
- Restoring training state after an unsuccessful Apply operation.
- Ensuring that stale asynchronous events cannot modify the current training session.

`TrainingController` must not:

- Depend on TaskManager's internal implementation.
- Access the task repository directly.
- Implement task persistence.
- Manage the internal structure of task data.
- Duplicate TaskManager's cursor ownership.

TrainingController interacts with task state through public application contracts and confirmed task snapshots.

### 3.3 SpeechOrchestrator

`SpeechOrchestrator` owns speech-related coordination.

Responsibilities:

- TTS operations.
- ASR operations.
- AudioCapture coordination.
- Starting and completing speech operations.
- Cancelling speech operations.
- Managing speech-operation and speech-session lifecycles.

SpeechOrchestrator must remain separate from TaskManager and TrainingController.

The existing `src/speech/flow/speechOrchestrator.ts` and `speakAndListen` flow remain in the speech layer.

`speakAndListen` must not be moved into `TrainerActions`.

SpeechOrchestrator does not own task state, training navigation, or task persistence.

### 3.4 ApplyTaskUseCase

`ApplyTaskUseCase` coordinates applying a task and synchronizing the training session.

It is an application-level use case that coordinates TaskManager and TrainingController through their public contracts.

It must not duplicate their internal business logic.

### 3.5 SetTrainingDirectionUseCase

`SetTrainingDirectionUseCase` is the single application-level use case responsible for changing `reverseMode`.

There must not be multiple independent application-level paths that change the training direction.

### 3.6 TaskEditor

`TaskEditor` is responsible for task-editing UI behavior:

- Maintaining the local draft.
- Selecting topics.
- Previewing task content.
- Initiating Apply.
- Initiating Save as.
- Initiating Reload.

It must not independently implement task persistence or training synchronization.

### 3.7 SpeechTrainerPhrase

`SpeechTrainerPhrase` is responsible for the training UI and forwarding user actions to the appropriate application/controller contracts.

It must not become the owner of task cursors or duplicate TrainingController's lifecycle logic.

### 3.8 App.tsx

`App.tsx` is the composition root.

It is responsible for dependency construction, dependency injection, and connecting the application components.

### 3.9 TrainerActions

`TrainerActions` remains an application-facing facade for training actions.

`nextPhrase()` must invoke TrainingController through dependency injection.

The existing `nextPhraseHandlerRef` mechanism must not remain the mechanism for routing this action.

---

## 4. Application-Level Coordination and State Contracts

Operations that affect multiple owners must be coordinated by explicit application-level use cases.

The purpose of these use cases is to coordinate operations, not to move ownership of state into another component.

The following rules apply:

1. TaskManager remains the owner of task data and task cursors.
2. TrainingController remains the owner of the active training state.
3. SpeechOrchestrator remains the owner of speech-operation coordination.
4. Cross-component operations use public contracts.
5. A component must not modify another component's internal state directly.
6. A successful persistence operation is required before the corresponding state transition is considered committed.

### 4.1 Confirmed Task Snapshot

After successfully persisting a task-state change, TaskManager publishes an immutable confirmed snapshot.

The snapshot includes a revision or version that identifies the confirmed state.

The snapshot is the authoritative representation of the task state that has been successfully persisted.

Events announcing task-state changes are notifications, not the sole source of truth.

TrainingController must be able to synchronize from a confirmed snapshot, rather than depending exclusively on the delivery of a particular event.

### 4.2 Idempotent Synchronization

Synchronization from a confirmed snapshot must be idempotent.

Receiving the same confirmed state more than once must not produce additional state transitions or duplicate side effects.

TrainingController must reject stale snapshots whose revision is older than the state it has already accepted.

This allows synchronization to be retried safely when event delivery or asynchronous coordination is delayed.

### 4.3 Concurrent Apply Operations

Multiple Apply operations must be serialized in FIFO order.

A later Apply must not overtake an earlier Apply whose outcome has not yet been resolved.

---

## 5. Apply Task Semantics

Applying a task means immediately applying its changes to the active training session, including when a training session is already active.

The operation must preserve consistency between persisted task state and the training state.

### 5.1 Successful Apply

The operation follows this sequence:

1. Prepare and validate the task draft.
2. Cancel the current speech operation.
3. Persist the new task state through TaskManager.
4. Only after successful persistence, consider the new task state applied.
5. Publish or obtain the confirmed task snapshot.
6. Synchronize TrainingController with that confirmed snapshot.
7. Continue training using the synchronized state.

After a successful Apply:

- The previous `phraseUid` is reset.
- Both cursors (`indf` and `indr`) of the applied task are reset to `0`.
- Training starts from the first phrase in the selected direction.
- If the applied task is empty, `phraseUid` becomes `null`.

### 5.2 Persistence Failure

If persistence fails:

- The new task must not become the active task.
- The previous task remains active.
- The previous task cursors remain unchanged.
- TrainingController must restore or retain the previous training state.
- The cancelled speech session must not be resumed.
- If training was active before Apply, a new speech operation must be started for the previously active phrase.
- If training was inactive before Apply, it must remain inactive.

The speech operation that was cancelled before persistence must never be resumed as if it were still active.

If restoration requires speech, a new operation must be created.

Late events from the cancelled operation must not affect the restored training session.

### 5.3 Cancellation and Commit Boundary

Cancelling the current speech operation is a preparation step, not the commit point of Apply.

The new task state becomes active only after persistence succeeds.

Consequently, cancellation of speech followed by persistence failure must result in restoration of the previous training state, not activation of the new task.

---

## 6. Cursor Transition and Persistence Semantics

All cursor transitions must follow one consistency rule:

**A cursor transition is considered committed only after its persistence operation succeeds.**

This rule applies to all cursor-changing operations, including:

- Matched phrase progression.
- Manual Next.
- Other navigation operations that advance or change the task cursor.

### 6.1 Required Transition Sequence

A cursor transition must follow this sequence:

1. Calculate the proposed cursor projection without mutating the current in-memory cursor.
2. Persist the proposed projection.
3. Verify the operation's cancellation state and persistence result.
4. Only after successful persistence, apply the new in-memory cursor.
5. Notify or synchronize TrainingController with the committed state.

The in-memory cursor must not be changed before the persistence operation is confirmed.

### 6.2 Persistence Failure

If persistence fails:

- The in-memory cursor remains unchanged.
- The current training phrase remains unchanged.
- TrainingController receives no successful transition confirmation.
- The operation returns an explicit error or failure result.

The previous behavior in which the in-memory cursor could advance despite persistence failure must not be preserved.

### 6.3 Cancellation

Cancellation must not be interpreted as successful cursor advancement.

If an operation is cancelled or its result is not confirmed, the corresponding state transition must not be committed in memory.

The implementation must preserve the existing cancellation and transaction guarantees, including handling races between cancellation and native persistence completion.

Where persistence may have committed before cancellation was observed, the application must not silently assume that the durable and in-memory states are identical. Such uncertain outcomes must be handled by the reconciliation mechanism defined in this ADR.

---

## 7. Training Direction and reverseMode

`SetTrainingDirectionUseCase` is the only application-level use case responsible for changing `reverseMode`.

The direction change must be coordinated with persistence, cursor selection, and the speech lifecycle.

### 7.1 Direction Change Semantics

The operation must:

1. Persist the requested direction.
2. Wait for successful persistence.
3. Activate the new direction in TrainingController.
4. Select the cursor corresponding to that direction.
5. Synchronize the active training phrase.
6. Start a new speech operation if training was active.

The new direction must not become active before persistence succeeds.

### 7.2 Independent Cursors

The two directions use independent cursors:

- `indf` for the forward direction.
- `indr` for the reverse direction.

Changing direction selects the cursor belonging to the new direction.

The `itemUids` collection must not be reversed or physically reordered to implement reverse training.

### 7.3 Current Phrase Behavior

The current `phraseUid` must not be automatically transferred to the new direction.

The new direction determines the active phrase through its own cursor.

### 7.4 Speech Lifecycle

An active speech operation must be cancelled when the direction changes.

After successful persistence and synchronization, a new speech operation must be started for the phrase selected in the new direction.

If training was inactive, changing direction must not start speech.

If persistence fails, the new direction must not be activated and the previous direction must remain in effect.

---

## 8. Matched Operation: Atomicity and Idempotency

A matched operation may affect multiple pieces of persistent and in-memory state.

These effects must be treated as one logical operation.

### 8.1 Stable Operation Identity

Every logical matched operation must have one stable `operationId`.

The identifier is created when the matched intent is formed.

Rules:

- A retry or repeated delivery of the same logical operation must reuse the same `operationId`.
- A new independent matched operation must receive a new `operationId`.
- An identifier must not be regenerated merely because an operation is retried.

### 8.2 Atomic Persistent Effects

All persistent effects belonging to one matched operation must be committed atomically within one database transaction.

These effects include:

- The phrase change.
- The result record.
- The cursor transition.
- Required `ErrorItems` changes that belong to the current behavior.
- The operation receipt.

The exact database representation of these effects is not specified by this ADR.

The essential requirement is that the effects of one matched operation must not be partially committed.

### 8.3 Duplicate Delivery

If the same matched operation is delivered again with an already committed `operationId`:

- The previously committed result must be returned.
- Persistent effects must not be repeated.
- The cursor must not advance again.
- A new task revision must not be created merely because of the duplicate delivery.

### 8.4 Historical Receipt and Current State

Returning a receipt for a previously committed operation must not restore the historical state represented by that receipt.

For example:

1. Operation A is committed.
2. Operation B is committed afterward.
3. A duplicate delivery of operation A arrives.

The application must return the receipt for A without reverting the current state from B back to A.

A receipt describes the outcome of its operation; it is not an instruction to restore that operation's historical state.

### 8.5 Physical Storage Decision

The accepted storage decision is to use a separate database table named `matched_operation`.

The `result` table must not be extended solely to provide matched-operation idempotency.

The exact schema of `matched_operation`, its fields, relationships, receipt representation, and the final `MatchedCommitReceipt` contract are deliberately deferred until the future refactoring of result counting.

This ADR establishes the separate-table decision but does not prescribe its final schema.

---

## 9. ErrorItems Compatibility

`ErrorItems` is a legacy subsystem and is not considered a mandatory part of the target architecture.

It may be removed or redesigned during the future refactoring of result counting.

Until that refactoring:

1. Existing behavior that requires `ErrorItems` must remain compatible.
2. No additional management layers or independent coordination mechanisms should be introduced solely for `ErrorItems`.
3. No new deduplication subsystem should be created specifically for `ErrorItems`.
4. If the current matched operation changes `ErrorItems`, those changes must remain consistent with the other effects of the same matched operation.
5. The future removal or redesign of `ErrorItems` belongs to the result-counting refactoring, not to the initial Task/Training architecture implementation.

The matched-operation transaction must include any `ErrorItems` changes that are part of the existing matched behavior, without making `ErrorItems` a permanent architectural dependency.

---

## 10. FIFO Command Execution and Reconciliation

Training commands may conflict when executed concurrently or when a persistence operation has an uncertain outcome.

The architecture therefore separates command serialization from recovery coordination.

Two components have distinct responsibilities.

### 10.1 TrainingCommandQueue

`TrainingCommandQueue` is the single owner of command FIFO execution and persistence barriers.

Responsibilities:

- Enforcing strict FIFO execution.
- Preventing concurrent execution of conflicting training commands.
- Establishing a barrier when a persistence result is uncertain.
- Preventing subsequent conflicting commands from executing while the barrier is active.
- Waiting for reconciliation confirmation.
- Resuming FIFO execution when the barrier is successfully released.

`TrainingCommandQueue` must not implement reconciliation business logic.

It is a command execution and serialization mechanism, not a recovery coordinator.

### 10.2 TrainingReconciliationCoordinator

`TrainingReconciliationCoordinator` is the single owner of pending reconciliation and recovery.

Responsibilities:

- Maintaining runtime pending-reconciliation state.
- Determining whether reconciliation is required.
- Performing retry and reconciliation operations.
- Recovering the confirmed result of an uncertain operation.
- Notifying `TrainingCommandQueue` when execution may safely continue.

It must not become a second command queue.

It must not independently implement FIFO scheduling.

### 10.3 Barrier and Recovery Protocol

When a persistence operation has an uncertain outcome:

1. `TrainingCommandQueue` establishes a barrier.
2. Conflicting commands remain blocked.
3. `TrainingReconciliationCoordinator` investigates and recovers the confirmed outcome.
4. Recovery must establish which state is actually committed.
5. The coordinator notifies the queue when reconciliation is complete.
6. The queue releases the barrier.
7. Pending commands continue in their original FIFO order.

No conflicting command may execute while the persistence outcome remains unresolved.

### 10.4 Recovery Guarantees

Reconciliation must not repeat business effects that have already been committed.

It must not restore stale state over a newer confirmed state.

Recovery must establish the actual confirmed result and allow the command queue to continue safely.

---

## 11. Implementation Strategy and Architectural Constraints

This ADR defines the target architecture and behavioral contracts. It does not require all architectural changes to be implemented in one step.

Implementation must be incremental, with tests that characterize existing behavior before changing it.

The following constraints apply throughout implementation.

### 11.1 Preserve Ownership Boundaries

New code must respect the ownership rules defined in Section 3.

Temporary compatibility code may be retained where necessary, but it must not establish a competing owner of state or business logic.

### 11.2 Do Not Mix Independent Refactoring Goals

Cursor persistence semantics and the complete matched-operation redesign are related but separate implementation concerns.

The cursor persistence contract defined in Section 6 must be enforced independently, including in the matched path.

The complete matched-operation atomicity and idempotency implementation may be performed later, when the result-counting refactoring provides the appropriate context for defining its final schema and receipt contract.

The decision to defer the final matched-operation schema must not be used as a reason to preserve incorrect cursor persistence behavior.

### 11.3 Preserve Speech Layer Separation

SpeechOrchestrator remains a separate subsystem.

Task and Training refactoring must not move speech orchestration into `TrainerActions` or make task management responsible for speech-session internals.

### 11.4 Preserve Cancellation and Lifecycle Guarantees

Asynchronous operations must continue to respect cancellation and lifecycle boundaries.

Late events from cancelled or superseded operations must not modify the current training state.

Any new coordination mechanism must preserve these guarantees.

### 11.5 Tests and Verification

Implementation stages must include tests for the relevant contracts, particularly:

- Task state ownership and synchronization.
- Apply success and failure semantics.
- Cursor persistence success, failure, and cancellation.
- Direction changes and independent cursors.
- Matched-operation atomicity and duplicate delivery.
- FIFO execution and barrier behavior.
- Reconciliation and recovery.
- Speech-operation cancellation and stale-event filtering.

Tests must verify both persistent state and in-memory state where the operation affects both.

### 11.6 Architectural Authority

This ADR is the authoritative record of the decisions described here.

Implementation documents, audits, and technical designs may provide additional detail, but they must not silently redefine these decisions.

If implementation reveals a need to change an accepted decision, the change must be explicitly reviewed and recorded in an updated ADR.

---

**End of ADR**
