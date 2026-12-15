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
6. Preserve the previous confirmed application state when an operation fails before a new state is published; a later side-effect failure does not undo an already published confirmed task state.
7. Prevent stale asynchronous results from changing the current training state where the owning operation contract requires it; late ASR events follow the ordinary comparison behavior in §5.6 and are not universally filtered.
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

`TaskManager` is the single business-operation owner for task data and task-related operations. Shared task values are stored once in AppContext as specified in §3.8 and §4.1.

Responsibilities:

- Managing the task list.
- Managing the currently selected task.
- Creating, modifying, deleting, and saving tasks.
- Managing task configuration.
- Managing `itemUids` and topics.
- Maintaining compatibility with the existing `ErrorItems` behavior where required.
- Performing task cursor operations (`indf` and `indr`) through the task-state contract.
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

`TrainingController` is the single business-operation owner for training navigation and lifecycle. Shared values it operates on are stored once in AppContext; it must not retain independent authoritative copies.

Responsibilities:

- Selecting/updating the shared active `phraseUid` through AppContext contracts, without a separate authoritative copy.
- Managing phrase navigation.
- Handling matched training operations. A separate shared `matched` state exists only if multiple components actually consume it; current matched-word comparison state is local to the training UI flow.
- Handling manual Next operations.
- Coordinating training navigation against the shared active-task values.
- Applying direction-dependent training behavior through the direction application contract.
- Coordinating cancellation of the current speech operation.
- Performing required training operations after confirmed Apply state is published.
- Processing late speech events through the existing ASR routing/comparison behavior; Apply adds no special invalidation policy.

`TrainingController` must not:

- Depend on TaskManager's internal implementation.
- Access the task repository directly.
- Implement task persistence.
- Manage the internal structure of task data.
- Retain independent copies of shared task cursors, active task, phrase UID, or direction.

TrainingController reads and operates on task state through AppContext/public application contracts; no independent task snapshot copy is maintained.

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

`ApplyTaskUseCase` coordinates applying a task, publishing its confirmed values into AppContext, and performing required training/runtime operations.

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

`AppContext` is the single storage location for application state used by more than one component. It provides a consistent read view and one atomic publication for each coordinated state transition. It is not a business service: it must not build tasks, persist data, perform navigation decisions, or manage speech lifecycle. Component ownership defines who performs business operations; no additional per-field access-control architecture is required. The current `AppContext` contains only `currPage`; expanding it to hold the shared state described in §4.1 is a target architecture, not current behavior.

### 3.9 TrainerActions

`TrainerActions` remains an application-facing facade for training actions.

`nextPhrase()` must invoke TrainingController through dependency injection.

The existing `nextPhraseHandlerRef` mechanism must not remain the mechanism for routing this action.

---

## 4. Application-Level Coordination and State Contracts

Operations that affect multiple owners must be coordinated by explicit application-level use cases.

The purpose of these use cases is to coordinate operations, not to move ownership of state into another component.

The following rules apply:

1. AppContext is the single storage location for shared application state; it does not own the business rules for changing that state.
2. TaskManager owns task operations and task-specific persistence, including cursor transitions; it publishes confirmed task values to AppContext and keeps no separate authoritative task-state copy.
3. TrainingController owns training/navigation operations and lifecycle; it operates on the shared values through public contracts and keeps no independent copy of shared task, phrase, or direction state.
4. SpeechOrchestrator remains the owner of speech-operation coordination.
5. Cross-component operations use public contracts.
6. A component must not modify another component's internal state directly.
7. Successful persistence is required before a persisted task or direction change is published as confirmed.

### 4.1 Shared AppContext State

The current source inventory identifies the following multi-consumer state for the target AppContext:

- Task list, selected task/active task view, `itemUids`, and persisted `indf`/`indr`: read through settings/helpers by TaskEditor, SpeechTrainerPhrase, Score, debug selectors, and task operations. TaskManager owns task and cursor operations; AppContext stores the single confirmed values.
- `reverseMode`: read by Settings, SpeechTrainerPhrase, Score, result computation, and ASR engine selection. The direction application operation persists and coordinates the resulting training/speech behavior; AppContext stores the confirmed direction.
- Current phrase identity (`phraseUid` or equivalent): required shared state for training operations and UI. Current code derives phrase identity through local `phraseIndex` and settings rather than exposing a shared `phraseUid`.
- `asrModelType` and `openAiApiKey`: read by Settings and `AsrService`.
- `groupingPeriod` and `groupingScope`: edited in BarChart and read by statistics helpers.
- `currPage`: already stored in current AppContext and consumed by SpeechTrainerPhrase.

`matched` is not currently an independent multi-component state value: matched-word/comparison data is held by `SpeechTrainerPhrase` and its `SpeechCompareEngine`. Treat matched as an operation/result unless multiple consumers are later identified. `synonyms` currently have one comparison-engine consumer. TTS readiness, phrase rows, phrase index, comparison buffers, current word, display counters, and editor draft are currently local to one component or service and are not added to shared state without a demonstrated multi-consumer need. This is a code inventory, not a claim that these values already reside in AppContext.

AppContext is the shared state store and read view. TaskManager owns task/cursor operations and persistence; TrainingController owns navigation/training operations; application use cases coordinate transitions. A transition that changes multiple shared values publishes the consistent set atomically (for Apply: active task, both applied cursors, and phrase identity; include `reverseMode` only if that transition changes it). Do not turn AppContext into a business service. No concrete publication method or additional per-field access restriction is prescribed.

### 4.2 Confirmed Task Snapshot

After successfully persisting a task-state change, TaskManager provides immutable confirmed task values for publication into AppContext. For operations affecting multiple owners, the application use case coordinates one shared-state publication with those owners' confirmed results.

The snapshot includes a revision or version that identifies the confirmed state.

AppContext is the single authoritative in-memory representation of successfully persisted task state; a TaskManager snapshot is a read contract over those values, not a second authoritative store.

Events announcing task-state changes are notifications, not the sole source of truth.

TrainingController and UI consumers read the same shared state. Apply does not copy an `activeTask` from TaskManager into an independent TrainingController task store.

### 4.3 Idempotent Shared-State Operations and Speech Effects

Repeated publication of the same confirmed shared state must not create an additional state transition or another authoritative copy.

This does not make speech side effects idempotent. Starting TTS/ASR is a separate effect; do not assume repeating speech startup is harmless because AppContext already contains the same task.

Application operations reject stale commands under their owner contracts. Speech events use the existing ASR routing and handler behavior; do not add an Apply-specific task-revision/generation filter. A late event may be processed by the ordinary comparison flow against the current phrase.

Any retry of speech lifecycle effects requires separate operation identity/status semantics.

### 4.4 Concurrent Apply Operations

Multiple Apply operations must be serialized in FIFO order through persistence and publication of the new shared state. Apply is complete when persistence has returned success to its caller and the complete confirmed state has been atomically published to AppContext.

A later conflicting command must not overtake Apply before persistence succeeds and the confirmed state is atomically published. At that point Apply returns success and its queue slot is complete; subsequent TrainingController and SpeechOrchestrator actions do not delay the result or hold FIFO execution. Their failures do not undo the published task state. Entering TaskEditor clears waiting training commands; it does not require stopping an already-running TTS operation.

---

## 5. Apply Task Semantics

Applying a task means immediately applying its changes to the active training session, including when a training session is already active.

For confirmed transitions, the operation must keep persisted task state and the shared training state consistent. An unknown Apply outcome before AppContext publication is the explicit exception in §5.2: AppContext remains on the previous confirmed state even though SQLite may contain the candidate.

### 5.1 Successful Apply

The operation follows this sequence:

1. Prepare and validate the task draft without changing confirmed shared state.
2. Persist the new task state through TaskManager.
3. Wait for the persistence operation to return success to the caller.
4. Publish the confirmed task projection, both applied cursors set to `0`, and resulting shared phrase identity together to AppContext as one atomic transition. Include `reverseMode` only if it is part of this transition. AppContext remains the single store; no task snapshot is copied into TrainingController.
5. Once publication completes, return Apply success and complete its TrainingCommandQueue slot. Subsequent TrainingController and SpeechOrchestrator actions use the newly published shared state, are handled separately from the Apply result, and do not delay Apply or hold the queue. Do not wait for phrase preparation, TTS, or ASR to finish before returning success.

After a successful Apply:

- The shared `phraseUid` is reset.
- Both cursors (`indf` and `indr`) of the applied task are reset to `0`.
- Training proceeds from the first phrase in the selected direction. In the current UI, the automatic loop starts when TTS is initialized, phrase data is loaded, and the current page is `main`; no separate Start button is required.
- If the applied task is empty, `phraseUid` becomes `null`.

### 5.2 Persistence Failure

Any error from persistence before successful return makes the Apply application operation unsuccessful, including an error returned after SQLite may have committed. In that case:

- Do not publish candidate task B; AppContext retains the previously confirmed task A, phrase UID, and both cursors.
- Notify the user that Apply failed.
- No Apply-specific training or speech operation has yet run; leave the prior training runtime untouched.

For an unknown Apply persistence outcome, the application does not attempt to determine whether this Apply's SQLite `COMMIT` occurred. It does not require an Apply-specific operation ID, receipt, or durable proof; it does not publish the candidate or feed the Apply error into recovery in a way that adopts an uncertain candidate over AppContext A.

The Apply error must be handled inside its already-admitted queue execution so the shared runtime does not receive `{status:'unknown'}` or a `requiresReconciliation` error for this Apply and start generic recovery publication.

This is an application-state policy, not a claim that SQLite rolled back. SQLite may contain B if `COMMIT` occurred but its result was lost. No compensating write is introduced. AppContext remains on A; a later full-settings write formed from A may persist A over physical B. That is expected because the latest application-confirmed state has priority. No special write barrier or protection is introduced for this case.

### 5.3 Cancellation and Commit Boundary

The new task state becomes confirmed in AppContext only after persistence returns success and the combined state is atomically published. Apply does not cancel or restart speech before this boundary.

An uncertain result before AppContext publication follows §5.2, even if SQLite may have committed. The application treats the Apply as failed and keeps A; it does not claim a physical database rollback.

### 5.4 Post-Publication Action Failure

Once B is persisted successfully and published to AppContext as the new confirmed shared state, Apply returns success and its queue slot completes. Subsequent TrainingController and SpeechOrchestrator operations, including phrase preparation, TTS, and ASR, are outside Apply's transactional/completion boundary and do not hold the queue. Their errors are handled separately from the Apply result and do not roll B back to A or make persistence unsuccessful. Do not wait for TTS or ASR completion before returning Apply success.

All components continue reading the same AppContext values. Do not add an Apply rollback or special automatic retry/restore mechanism. When the user activates TaskEditor, queued training commands are cleared; an already-running TTS operation may complete naturally, but its old chain must not start an obsolete next stage such as ASR for the old phrase.

### 5.5 Application Startup and Training Activation

On startup, load and normalize the persisted confirmed settings/task state, then publish the shared values into AppContext before training commands consume them. The current `App.tsx` defaults `currPage` to `main`. `SpeechTrainerPhrase` loads settings and phrase rows, waits for `TtsService.waitReady()`, and its trainer-loop effect calls `speakAndListen()` after TTS is ready, data is present, and the current page is `main`.

After process restart, the previous process's ASR/TTS operation is not resumed. When those existing readiness conditions hold, the application starts a new speech operation with a new runtime/session identity. Do not model startup as waiting for a Start button or assert a dedicated `isTrainingActive` flag; neither exists in the current code.

### 5.6 Late ASR Events

An ASR event arriving after a task transition may be processed by the ordinary recognition and comparison flow against the current phrase. Apply does not introduce special event filtering or immediate logical invalidation. A mismatching answer is treated as a non-match; an accidental match is permitted by this decision. Do not claim that `AsrSessionRegistry` itself filters every late event: it accepts final/error events while a session is draining, while downstream handling applies its existing checks.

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
4. Only after successful persistence, publish the new cursor into AppContext.
5. TrainingController and UI consumers use the same published state; do not copy it into a second controller-owned task store.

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
3. Have the direction/training operation select the cursor and phrase for that direction from shared state.
4. Publish the confirmed `reverseMode` and resulting `phraseUid` together in AppContext.
5. Start a new speech operation when the existing lifecycle/readiness conditions require it.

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

After successful persistence and shared-state publication, a new speech operation must be started for the phrase selected in the new direction when the existing readiness conditions hold.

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

- Enforcing strict FIFO execution for admitted commands through each command's defined completion boundary. For Apply, that boundary is successful persistence followed by atomic AppContext publication; later speech actions do not hold the slot.
- Preventing concurrent execution of conflicting training commands.
- Establishing a barrier when a persistence result is uncertain.
- Preventing subsequent conflicting commands from executing while the barrier is active.
- Waiting for reconciliation confirmation.
- Resuming FIFO execution when the barrier is successfully released.
- Clearing waiting training commands when TaskEditor becomes active. This does not cancel an already-running TTS operation; its current TTS may finish, while its continuation must not start obsolete later stages (such as ASR for the old phrase).

`TrainingCommandQueue` must not implement reconciliation business logic.

It is a command execution and serialization mechanism, not a recovery coordinator.
Clearing queued commands is distinct from cancelling a running operation. Do not add a second FIFO or require forced termination of in-flight TTS for this page transition.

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
It does not determine or recover the outcome of an Apply handled as failed under §5.2.

### 10.3 Barrier and Recovery Protocol

When a persistence operation has an uncertain outcome, the normal reconciliation protocol below applies unless it is an Apply whose application-level failure is handled under §5.2. The Apply error is consumed inside the admitted queue execution as an ordinary application failure, not returned as `{status:'unknown'}` or thrown with `requiresReconciliation`. An uncertain Apply does not trigger recovery that publishes its candidate over the previously confirmed AppContext values. No Apply-specific commit proof is required.

For an operation covered by reconciliation:

1. `TrainingCommandQueue` establishes a barrier.
2. Conflicting commands remain blocked.
3. `TrainingReconciliationCoordinator` investigates and recovers the confirmed outcome.
4. Recovery must establish which state is actually committed.
5. The coordinator notifies the queue when reconciliation is complete.
6. The queue releases the barrier.
7. Pending commands continue in their original FIFO order.

No conflicting command may execute while the persistence outcome remains unresolved for an operation covered by reconciliation. An Apply error is returned as an application-level failure and preserves the prior AppContext state; its possible database divergence is the explicit §5.2 limitation. The existing queue and coordinator remain the sole FIFO/barrier and reconciliation owners for other operations.

### 10.4 Recovery Guarantees

Reconciliation must not repeat business effects that have already been committed.

It must not restore stale state over a newer confirmed state.

Recovery must establish the actual persisted result for operations covered by this protocol and allow the command queue to continue safely. It does not determine whether an uncertain Apply committed or publish an Apply candidate as recovered state.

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

Asynchronous operations must respect cancellation and lifecycle boundaries defined by their owning contracts. This is not a requirement to filter every late ASR event: under §5.6, a late event from an older speech operation may be processed by ordinary comparison against the current phrase, and even an accidental match may be counted. Apply introduces no special ASR filtering.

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
- Speech-operation lifecycle and existing ASR event routing; do not add an Apply-specific late-event filter.

Tests must verify both persistent state and in-memory state where the operation affects both.

### 11.6 Architectural Authority

This ADR is the authoritative record of the decisions described here.

Implementation documents, audits, and technical designs may provide additional detail, but they must not silently redefine these decisions.

If implementation reveals a need to change an accepted decision, the change must be explicitly reviewed and recorded in an updated ADR.


### 8.6 Discussion Resolution — Matched Operation Semantics

The following decisions were explicitly reviewed and approved during the Stage 4B architecture discussion. They refine the matched-operation contract above and take precedence over conflicting assumptions in implementation/design notes.

#### Transaction completion and failure

A matched operation uses one SQLite transaction for all persistent effects that remain in scope.

- A successful `COMMIT` result means the transaction is committed.
- If `COMMIT` returns an error, the repository attempts `ROLLBACK` if the transaction is still active. The operation is treated as not committed.
- A failed transaction must not publish its candidate state to AppContext. The previously confirmed AppContext state remains authoritative.
- Do not model an ordinary SQLite `COMMIT` error as an unknown outcome that requires matched-operation reconciliation. Do not introduce a special matched reconciliation path for a lost acknowledgement scenario.
- This rule concerns the result reported by the SQLite API. A failure occurring after a successful `COMMIT` is a separate post-commit application failure and must not be treated as a failed transaction.

The generic queue/reconciliation mechanisms remain available for other operations whose contracts require them; this matched-operation decision does not remove or redesign those mechanisms.

#### Logical identity and operation ID

For an ASR-originated matched intent, the sufficient identity tuple is:

`engineId + sessionId + sessionRole + phraseUid`

The tuple is captured from the actual ASR event and the phrase against which the successful comparison was performed. No separate native `eventId` is required.

The application-level use case that coordinates the matched operation is responsible for forming the `operationId` from this immutable intent. Persistence receives the already-formed identifier and does not generate one. The identifier must preserve the identity of the logical intent throughout that operation.

The normal comparison flow already prevents the repeated ASR event from causing the same phrase completion to be persisted again: after a successful match advances the cursor, a repeated event containing the previous word is compared with the new current phrase and is rejected as a non-match/noise. Durable receipt validation remains a defensive integrity guard, not the primary mechanism for filtering ordinary repeated ASR delivery.

#### Receipt validation and duplicate outcome

The receipt lookup and identity validation are performed within the matched transaction boundary.

- Existing `operationId` with the same immutable identity returns `already-committed`.
- `already-committed` performs no repeated persistent effects, does not publish state to AppContext, does not increment the shared revision, and does not trigger success TTS.
- Existing `operationId` with a different identity is an integrity/conflict error; it must not be accepted as the receipt for the incoming intent.
- A historical receipt is evidence of the prior operation only. It must not restore its old cursor or snapshot over newer state.

The normal ASR comparison/cursor progression is expected to filter repeated recognition before it reaches matched persistence. The receipt check protects the persistence boundary against inconsistent identity reuse.

#### Transition to TaskEditor while matched is executing

Once a matched intent has been accepted and its operation is executing, navigating to TaskEditor does not cancel that operation.

- If the transaction commits successfully, publish the confirmed shared state to AppContext even if TaskEditor became active while persistence was running.
- If the transaction fails and is rolled back, retain the previous confirmed AppContext state.
- After the user leaves the trainer, suppress trainer-only continuation effects, including success/next-phrase TTS. Suppressing those effects does not cancel or undo an already accepted persistence operation.

A stale TaskEditor draft must not silently overwrite a newer confirmed shared state. The existing draft revision/stale-draft protection remains responsible for requiring reload/review when the shared revision changes before Apply.

#### Shared-state publication and UI observation

AppContext remains the single source of truth for shared task/training state.

The application use case coordinates the confirmed matched transition and publishes the resulting shared state atomically after successful persistence. TrainingController must not imperatively update local React component state.

`SpeechTrainerPhrase` observes the published state through its AppContext subscription and the ordinary React update mechanism. No additional direct synchronization channel from TrainingController to the component is introduced.

#### ErrorItems scope

ErrorItems is planned for removal. It is excluded from further architectural elaboration in this matched-operation discussion; no additional subsystem, compatibility mechanism, or dedicated design work should be introduced for it. Its eventual removal can be handled as a separate cleanup/refactoring task.


---

**End of ADR**
