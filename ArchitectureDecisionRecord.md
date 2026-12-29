# Architecture Decision Record — Task Management and Training Architecture

**Status:** Approved architectural decisions through Stage 05.3.1 (2026-12-28); target architecture, implementation incomplete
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
5. Publish each accepted business-state transition atomically to AppContext before asynchronous persistence; persistence success establishes durability, not whether the business transition is active in the running process.
6. Preserve the last published AppContext state when business validation fails before publication. A later SQLite write failure does not roll back an already published state: PersistenceCoordinator retries the immutable payload and enters fatal application state if bounded retries are exhausted.
7. Prevent stale asynchronous results from changing the current training state where the owning operation contract requires it; late ASR events follow the ordinary comparison behavior in §5.6 and are not universally filtered.
8. Provide FIFO execution for conflicting training commands.
9. Handle persistence outcomes without replaying business operations; persistence retry and terminal failure are owned by PersistenceCoordinator, with fatal shutdown after bounded retries are exhausted.
10. Persist matched-operation effects atomically in one queued SQLite transaction, while publishing the resulting runtime state to AppContext before that transaction runs.
11. Allow incremental implementation without requiring an immediate rewrite of unrelated functionality.

### 2.2 Non-Goals

This ADR does not define:

- Durable receipt-based idempotency for matched operations. Repeated ASR recognition continues to be handled by the existing comparison flow; no separate receipt mechanism is introduced.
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
- Performing task cursor operations (`indf` and `indr`) through the task-state contract.
- Preparing task-state transitions and publishing them to AppContext.
- Producing an immutable persistence payload for each accepted transition and submitting it to PersistenceCoordinator through the application persistence port.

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
- Performing required training operations after the Apply runtime state is published.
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

`ApplyTaskUseCase` coordinates applying a task, publishing its resulting runtime values into AppContext, enqueueing the corresponding immutable persistence payload, and performing required training/runtime operations.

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

`AppContext` is the single runtime storage location and read view for application/business state shared by multiple components. A validated business transition is published atomically here before its persistence payload is queued. The published state is current for the running process even while SQLite is behind. AppContext is not a business service: it does not build tasks, persist data, decide navigation, or manage speech lifecycle. Component ownership defines who performs business operations; no additional per-field access-control architecture is required. The current AppContext implementation and its consumers must still be checked against this target; this ADR does not claim that asynchronous persistence has already been implemented.

### 3.9 TrainerActions

`TrainerActions` remains an application-facing facade for training actions.

`nextPhrase()` must invoke TrainingController through dependency injection.

The existing `nextPhraseHandlerRef` mechanism must not remain the mechanism for routing this action.

---

## 4. Application-Level Coordination and State Contracts

Operations that affect multiple owners must be coordinated by explicit application-level use cases.

The purpose of these use cases is to coordinate operations, not to move ownership of state into another component.

The following rules apply:

1. AppContext is the single runtime storage location for shared application state; it does not own the business rules for changing that state.
2. TaskManager owns task identity, revision, task operations and cursor semantics. It publishes each accepted task-state transition to AppContext and submits its immutable persistence payload; it does not retain a second authoritative task copy or own the persistence queue.
3. TrainingController owns training/navigation operations and lifecycle; it operates on shared values through public contracts and keeps no independent copy of shared task, phrase, or direction state.
4. SpeechOrchestrator remains the owner of speech-operation coordination.
5. PersistenceCoordinator owns only asynchronous FIFO durable writes and their bounded retries.
6. Cross-component operations use public contracts, and a component must not modify another component's internal state directly.
7. A persisted business-state change is published to AppContext first, then queued for asynchronous persistence. Successful SQLite completion marks the change durable; it is not a prerequisite for runtime publication.

### 4.1 Shared AppContext State

The current source inventory identifies the following multi-consumer state for the target AppContext:

- Task list, selected task/active task view, `itemUids`, and persisted `indf`/`indr`: read through settings/helpers by TaskEditor, SpeechTrainerPhrase, Score, debug selectors, and task operations. TaskManager owns task and cursor operations; AppContext stores the single current runtime values.
- `reverseMode`: read by Settings, SpeechTrainerPhrase, Score, result computation, and ASR engine selection. The direction application operation publishes the resulting runtime direction and coordinates training/speech behavior, then enqueues its immutable persistence payload; AppContext stores the current direction.
- Current phrase identity (`phraseUid`): `AppContextStore.SharedTaskSnapshot` already includes this field together with `revision`, `commandGeneration`, `reverseMode`, `taskList`, and `selectedTaskName`. UI components may still maintain local presentation indexes; those do not replace the shared phrase identity. This is a current source inventory, not evidence that Stage 04 asynchronous persistence is implemented.
- Phrase scheduling projection (target added by §13): the immutable `PhraseSchedulingSnapshot` for all phrases, containing only `uid`, `topic`, both directions' Difficulty/MSS/timestamps/intervals. It is shared business state required by task composition, scheduler, Matched and manual Difficulty updates; it is not the phrase content model.
- `asrModelType` and `openAiApiKey`: read by Settings and `AsrService`.
- `groupingPeriod` and `groupingScope`: edited in BarChart and read by statistics helpers.
- `currPage`: already stored in current AppContext and consumed by SpeechTrainerPhrase.

`matched` is not currently an independent multi-component state value: matched-word/comparison data is held by `SpeechTrainerPhrase` and its `SpeechCompareEngine`. Treat matched as an operation/result unless multiple consumers are later identified. `synonyms` currently have one comparison-engine consumer. TTS readiness, phrase content rows, phrase index, comparison buffers, current word, display counters, and editor draft are currently local to one component or service and are not added to shared state without a demonstrated multi-consumer need. Phrase scheduling fields are the explicit exception defined in §13; full phrase content is not copied into AppContext. This is a code inventory, not a claim that these values already reside in AppContext.

AppContext is the shared state store and read view. TaskManager owns task/cursor operations and runtime publication; PersistenceCoordinator owns asynchronous persistence; TrainingController owns navigation/training operations; application use cases coordinate transitions. A transition that changes multiple shared values publishes the consistent set atomically (for Apply: active task, both applied cursors, and phrase identity; include `reverseMode` only if that transition changes it). Do not turn AppContext into a business service. No concrete publication method or additional per-field access restriction is prescribed.

### 4.2 AppContext Snapshot and Persistence Payload

A task snapshot represents the current published runtime state, whether or not its corresponding SQLite transaction has completed. It includes the TaskManager `revision`/version that identifies task-state transitions. The shared AppContext snapshot also carries the phrase scheduling projection defined in §13 and its separate runtime `phraseSchedulingRevision`. The TaskManager `revision` retains task-state semantics and is not incremented for scheduling-only changes. Both the task snapshot and scheduling projection must be immutable (or defensively isolated) before they are handed to asynchronous persistence.

TaskManager and application use cases publish the complete coordinated state to AppContext. They then derive an immutable persistence payload from that exact transition. Later AppContext changes must not mutate or replace the meaning of a payload already queued for persistence.

Notifications announce state changes; AppContext remains the source of current runtime state. TaskManager snapshots are read contracts over AppContext values, not a second authoritative store. TrainingController and UI consumers read the same shared state; Apply does not copy an active task into an independent controller-owned task store.

### 4.3 PersistenceCoordinator

`PersistenceCoordinator` is the single owner of asynchronous durable writes for application state covered by this Stage. Its responsibilities are:

- Accepting immutable persistence snapshots/deltas produced after AppContext publication.
- Processing accepted payloads in strict FIFO order.
- Executing one SQLite transaction for all related persistent effects belonging to each queued operation.
- Starting the next queued item only after the current transaction has completed successfully.
- Applying a bounded retry policy to a failed/uncertain write without rerunning the business command or republishing its state.
- Reporting durable completion separately from business-state publication.
- After retry exhaustion, notifying the user and requesting fatal application shutdown; normal training/mutations must not continue as though writes were durable.

PersistenceCoordinator does not own task identity, revisions, cursors, phrase selection, training lifecycle, business rules, or command admission. It does not replace `TrainingCommandQueue` or `TrainingReconciliationCoordinator` and must not implement a second business-command FIFO.

Each payload must contain enough immutable data to persist the exact operation after the live AppContext has advanced. Queue processing must never reconstruct an older operation from the latest mutable AppContext state.

### 4.4 Idempotent Shared-State Operations and Speech Effects

Repeated publication of the same shared runtime state must not create an additional state transition or another authoritative copy.

This does not make speech side effects idempotent. Starting TTS/ASR is a separate effect; do not assume repeating speech startup is harmless because AppContext already contains the same task.

Application operations reject stale commands under their owner contracts. Speech events use the existing ASR routing and handler behavior; do not add an Apply-specific task-revision/generation filter. A late event may be processed by the ordinary comparison flow against the current phrase.

Any retry of speech lifecycle effects requires separate operation identity/status semantics.

### 4.5 Concurrent Business Commands

Conflicting business commands are serialized in FIFO order by the existing `TrainingCommandQueue` through the command's atomic AppContext publication and successful enqueue of its immutable persistence payload. The command slot does not remain occupied while SQLite performs the asynchronous write. This separation allows business commands to proceed against the latest published AppContext state while PersistenceCoordinator independently preserves durable-write FIFO order.

For Apply, success at the business-command boundary means the task transition has been published and its immutable persistence payload accepted by PersistenceCoordinator. Durable-save completion is a separate outcome. Subsequent phrase preparation, TTS, and ASR actions do not delay that command boundary or hold the business FIFO slot. Entering TaskEditor clears waiting training commands; an in-flight TTS may finish naturally, but its continuation must not start obsolete later stages such as ASR for the old phrase.

---

## 5. Apply Task Semantics

Applying a task means immediately applying its changes to the active training session, including when a training session is already active.

AppContext represents the currently applied runtime state. SQLite may temporarily lag behind it while the corresponding immutable persistence payload is pending or being written. Runtime publication and durable-save completion are distinct milestones.

### 5.1 Successful Apply

The operation follows this sequence:

1. Prepare and validate the TaskEditor draft without mutating shared runtime state.
2. Calculate the complete candidate projection, including both applied cursors set to `0` and the resulting `phraseUid` for the selected direction.
3. Atomically publish the complete candidate task/training state to AppContext. This is the runtime state transition; it does not wait for SQLite.
4. Derive an immutable payload from that exact published transition and enqueue it in PersistenceCoordinator.
5. Complete the Apply business-command slot once publication and successful enqueue have completed. Do not wait for the SQLite transaction, phrase preparation, TTS, or ASR before releasing the TrainingCommandQueue slot.
6. Report durable-save completion separately when PersistenceCoordinator confirms the transaction.

After a successful Apply:

- The shared `phraseUid` is reset.
- Both cursors (`indf` and `indr`) of the applied task are reset to `0`.
- For a non-empty applied task, the initial `phraseUid` is `itemUids[0]`, the first UID in the task's prepared composition order. Apply does not invoke the runtime scheduler to choose a different initial UID. Runtime scheduler eligibility and priority rules govern subsequent next-phrase selection as specified in Stage 03.
- In the current UI, the automatic loop starts when TTS is initialized, phrase data is loaded, and the current page is `main`; no separate Start button is required.
- If the applied task is empty, `phraseUid` becomes `null`.

### 5.2 Persistence Failure and Fatal Handling

A write failure occurs after the runtime candidate has already been published and queued. Therefore it does not convert the business transition into an unpublished/failed transition, and it must not roll AppContext back from B to A.

PersistenceCoordinator retries the same immutable payload according to a bounded policy. A retry must not rerun Apply, recalculate a candidate from current AppContext, repeat speech actions, or create a second business transition. If a transaction outcome is uncertain, the adapter/driver must classify it conservatively and ensure that retry cannot duplicate non-idempotent effects; transaction semantics and safe retry remain explicit implementation requirements.

If all configured attempts fail, PersistenceCoordinator reports a terminal persistence failure, the application informs the user and enters fatal shutdown. Normal training and further state-changing commands must not continue with an unresolved unsaved operation. The AppContext value is not rolled back. On the next process start, AppContext is rebuilt from SQLite; state that had not become durable before termination may be lost. Stage 04 intentionally does not specify retry counts, delays, or UI mechanism.

### 5.3 Cancellation and Publication Boundary

Cancellation before the business transition is published may prevent the operation from being applied. Once the transition has been published and its immutable payload accepted by PersistenceCoordinator, later UI unmount, navigation, or speech cancellation must not discard or mutate that payload. Cancellation of trainer-only continuation remains governed by the existing speech lifecycle contract; it does not undo the published business state or cancel its durable-save obligation.

### 5.4 Post-Publication Action Failure

Once B is published to AppContext and its immutable payload is accepted by PersistenceCoordinator, the Apply business command completes. Subsequent TrainingController and SpeechOrchestrator operations, including phrase preparation, TTS, and ASR, are outside Apply's business-state boundary and do not hold the FIFO slot. Their errors are handled separately and do not roll B back to A. SQLite durability is reported separately by PersistenceCoordinator.

All components continue reading the same AppContext values. Do not add an Apply rollback or special automatic retry/restore mechanism. When the user activates TaskEditor, queued training commands are cleared; an already-running TTS operation may complete naturally, but its old chain must not start an obsolete next stage such as ASR for the old phrase.

### 5.5 Application Startup and Training Activation

On startup, load and normalize the persisted confirmed settings/task state, then publish the shared values into AppContext before training commands consume them. The current `App.tsx` defaults `currPage` to `main`. `SpeechTrainerPhrase` loads settings and phrase rows, waits for `TtsService.waitReady()`, and its trainer-loop effect calls `speakAndListen()` after TTS is ready, data is present, and the current page is `main`.

Startup resumes the persisted training position; it is not a new Apply operation. After restoring the active task and `reverseMode`, resolve the initial `phraseUid` from the saved cursor for that direction: `indf` in Forward mode or `indr` in Reverse mode, using the UID at that cursor in the unchanged `itemUids` order. Do not reset either cursor to `0` and do not replace cursor restoration with an initial runtime-scheduler scan. An empty task resolves to `phraseUid = null`.

After process restart, the previous process's ASR/TTS operation is not resumed. When those existing readiness conditions hold, the application starts a new speech operation with a new runtime/session identity. Do not model startup as waiting for a Start button or assert a dedicated `isTrainingActive` flag; neither exists in the current code.

### 5.6 Late ASR Events

An ASR event arriving after a task transition may be processed by the ordinary recognition and comparison flow against the current phrase. Apply does not introduce special event filtering or immediate logical invalidation. A mismatching answer is treated as a non-match; an accidental match is permitted by this decision. Do not claim that `AsrSessionRegistry` itself filters every late event: it accepts final/error events while a session is draining, while downstream handling applies its existing checks.

---

## 6. Cursor Transition and Persistence Semantics

A cursor transition becomes the current runtime state when its complete candidate is atomically published to AppContext. SQLite completion later establishes durability; it does not decide which cursor is active in the running process.

This rule applies to:
- Matched phrase progression.
- Manual Next.
- Other navigation operations that advance or change the task cursor.

### 6.1 Required Transition Sequence

1. Calculate the candidate cursor and resulting phrase selection from the current AppContext snapshot without mutating that snapshot in place.
2. Atomically publish the candidate cursor and corresponding `phraseUid`/training state to AppContext.
3. Capture an immutable persistence payload for the cursor transition and enqueue it in PersistenceCoordinator.
4. Complete the business command after the payload is accepted; do not await SQLite in the TrainingCommandQueue slot.
5. TrainingController and UI consumers observe the single published AppContext state.

The candidate must not be modified in place before atomic publication; the new state becomes current at publication, not at database completion.

### 6.2 Persistence Failure

If SQLite persistence fails after publication, keep the published cursor/phrase as the current runtime state and retry the immutable payload. Do not compensate by reverting the cursor or republishing the prior phrase. Retry exhaustion is a fatal persistence failure under §5.2; training must not continue normally.

### 6.3 Cancellation

Cancellation before AppContext publication may abort the candidate. Once published and queued, the persistence payload must remain in FIFO and cannot be cancelled merely because the originating component unmounted or the trainer page changed. An uncertain SQLite result is handled by PersistenceCoordinator's bounded persistence policy; it must not trigger a second business operation or restore a stale in-memory cursor.

## 7. Training Direction and reverseMode

`SetTrainingDirectionUseCase` is the only application-level use case responsible for changing `reverseMode`.

The direction change is coordinated with AppContext publication, asynchronous persistence, cursor selection, and the speech lifecycle.

### 7.1 Direction Change Semantics

The operation must:

1. Validate the requested direction and select the phrase using that direction's independent cursor from the current AppContext snapshot.
2. Atomically publish `reverseMode` and the resulting `phraseUid` together in AppContext.
3. Enqueue the immutable settings/task persistence payload in PersistenceCoordinator.
4. Continue the existing speech lifecycle behavior using the newly published direction, subject to existing readiness conditions.

The new direction becomes active at AppContext publication; persistence completion is a separate durability milestone.

### 7.2 Independent Cursors

The two directions use independent cursors:

- `indf` for the forward direction.
- `indr` for the reverse direction.

Changing direction selects the cursor belonging to the new direction. The `itemUids` collection must not be reversed or physically reordered to implement reverse training.

### 7.3 Current Phrase Behavior

The current `phraseUid` must not be automatically transferred to the new direction. The new direction determines the active phrase through its own cursor.

### 7.4 Speech Lifecycle

An active speech operation is cancelled when direction changes. After AppContext publication, a new speech operation is started for the phrase selected in the new direction when the existing readiness conditions hold. If training was inactive, changing direction does not start speech.

A later persistence failure does not reinstate the old direction. PersistenceCoordinator retries the payload and enters fatal shutdown if retries are exhausted.

## 8. Matched Operation: Atomic Persistence and Publication

A matched operation affects multiple persistent and runtime values. The operation publishes its complete resulting runtime state first; all persistent effects remain one logical SQLite transaction queued for asynchronous persistence. This does not require a durable receipt or separate idempotency protocol.

### 8.1 Matched Intent Context

For an ASR-originated matched intent, preserve the identity carried by the actual ASR event:

`engineId + sessionId + sessionRole`

Capture the `phraseUid` for the phrase being compared immediately before calling `SpeechCompareEngine.process()`. If comparison returns `matched`, pass that captured UID with the same ASR event identity into the application layer.

No separate native `eventId` is required. This identity is contextual information for the accepted matched intent; it is not a durable deduplication key and must not be used to introduce additional ASR-event filtering.

### 8.2 Atomic Persistent Effects

All persistent effects belonging to one matched operation that remain in scope must be committed atomically within one SQLite transaction.

These effects include:

- The current phrase scheduling-state update (Difficulty/MSS/timestamps/intervals as applicable).
- One immutable `mssHistory` record for the completed answer.
- The task cursor transition.

The transaction must not include `ErrorItems`, which are excluded from this Stage 4B work.

The essential requirement is that these persistent effects must not be partially committed. They are written in one SQLite transaction by PersistenceCoordinator. A candidate runtime state is published atomically to AppContext before this transaction is attempted. If the transaction fails, retry the same immutable payload; do not rerun the matched business operation or roll back AppContext.

### 8.3 Repeated ASR Recognition

The existing `SpeechCompareEngine` comparison and cursor-progression behavior remains responsible for ordinary repeated ASR recognition.

Do not add a receipt table, durable event ledger, operation-ID lookup, or another deduplication layer for matched events. Do not change the existing comparison behavior to address the previously discussed repeated-token edge case; that behavior was reviewed and accepted.

### 8.4 Physical Storage Decision

No `matched_operation` table or other durable receipt storage will be introduced for Stage 4B.

Do not add an `operationId` solely for matched-operation idempotency. Do not extend the `result` table for this purpose.

This decision can be revisited only if implementation or production evidence demonstrates a concrete failure mode that the existing comparison flow and transactional persistence do not address.

### 8.6 Discussion Resolution — Matched Operation Semantics

The following decisions were explicitly reviewed and approved during the Stage 4B architecture discussion.

#### Transaction completion and failure

A matched operation uses one SQLite transaction for all persistent effects that remain in scope.

- A successful `COMMIT` result means the payload is durably saved.
- If `COMMIT` returns an error, the persistence adapter classifies the transaction outcome and attempts `ROLLBACK` if the transaction is still active.
- A failed or uncertain transaction does not undo or delay the runtime state already published to AppContext.
- PersistenceCoordinator retries the same immutable payload according to its bounded policy. It must not rerun the matched business operation, repeat phrase comparison, republish the state, or create additional business effects.
- If the configured attempts are exhausted, the application enters the fatal shutdown path in §12.5; it does not continue training with the write unresolved.
- A failure occurring after a successful `COMMIT` is a separate post-commit application failure and must not be treated as a failed transaction.

The matched transaction scope remains exactly the in-scope persistent effects in §8.2. The generic queue/reconciliation mechanisms do not replace PersistenceCoordinator's write FIFO and retry ownership.
 
#### ASR identity and phrase capture

For an ASR-originated matched intent, preserve the identity tuple:

`engineId + sessionId + sessionRole + phraseUid`

The ASR identity fields come from the actual event that caused the comparison. `phraseUid` is captured immediately before `SpeechCompareEngine.process()`; if that call returns `matched`, the captured UID is passed into the application layer. Do not reread the current phrase UID from AppContext after comparison.

No separate native `eventId` is required. This tuple describes the source context of the matched intent; it is not a durable idempotency key.

The existing comparison flow remains responsible for ordinary repeated ASR recognition. The previously discussed repeated-token edge case in `SpeechCompareEngine` is accepted and must not be changed as part of Stage 4B. Do not introduce additional event deduplication.

#### No durable receipt or operation ID

A separate `matched_operation` table is not required and will not be implemented in Stage 4B.

- Do not generate or persist an `operationId` solely to deduplicate matched operations.
- Do not add receipt lookup, receipt validation, `already-committed` handling, or identity uniqueness constraints.
- Do not extend the `result` table for idempotency.
- The existing comparison behavior and the single SQLite transaction are the mechanisms in scope.

This decision avoids introducing a second deduplication mechanism without a demonstrated failure mode that requires it. It may be revisited only if concrete implementation or production evidence establishes such a need.

#### Transition to TaskEditor while matched is executing

Once a matched intent has been accepted and its operation is executing, navigating to TaskEditor does not cancel that operation.

- The matched runtime transition is published to AppContext before the immutable persistence payload is queued, even if TaskEditor becomes active after the matched command has been accepted.
- A later transaction failure does not restore the previous AppContext snapshot; PersistenceCoordinator retries the same payload and enters fatal shutdown after retry exhaustion.
- After the user leaves the trainer, suppress trainer-only continuation effects, including success/next-phrase TTS. Suppressing those effects does not cancel or undo an already accepted persistence operation.

A stale TaskEditor draft must not silently overwrite a newer published shared runtime state. The existing draft revision/stale-draft protection remains responsible for requiring reload/review when the shared revision changes before Apply.

#### Shared-state publication and UI observation

AppContext remains the single source of truth for shared task/training state.

The application use case coordinates the matched transition, publishes the resulting shared runtime state atomically to AppContext, and submits its immutable persistence payload to PersistenceCoordinator. Publication is not delayed until SQLite commit. TrainingController must not imperatively update local React component state.

`SpeechTrainerPhrase` observes the published state through its AppContext subscription and the ordinary React update mechanism. No additional direct synchronization channel from TrainingController to the component is introduced.

#### ErrorItems scope

ErrorItems is planned for removal. It is excluded from further architectural elaboration in this matched-operation discussion; no additional subsystem, compatibility mechanism, or dedicated design work should be introduced for it. Its eventual removal can be handled as a separate cleanup/refactoring task.

---

## 9. ErrorItems Legacy Cleanup

`ErrorItems` is excluded from the target Task/Training architecture and from Stage 4B matched processing. The new architecture is not required to preserve, support, synchronize, migrate, or update `ErrorItems`. The `Can't Remember` matched path must not update `ErrorItems`.

Any remaining legacy `ErrorItems` code may be removed in a separate cleanup task. That cleanup is outside Stage 4B; the presence of legacy code does not require the new architecture to use or maintain it.

---

## 10. FIFO Command Execution, Persistence, and Reconciliation

Training commands may conflict when executed concurrently. Durable persistence is asynchronous and has its own FIFO, separate from business-command admission. The architecture therefore distinguishes business-command serialization, durable-write serialization, and any separately applicable recovery coordination.

### 10.1 TrainingCommandQueue

`TrainingCommandQueue` is the single owner of business-command FIFO execution and its existing barrier mechanics for separately specified reconciliation scenarios. Ordinary PersistenceCoordinator write failures use its bounded retry/fatal policy and do not establish a TrainingCommandQueue recovery barrier.

Responsibilities:

- Enforcing strict FIFO execution for admitted commands through the business-state boundary. For a persisted mutation, that boundary is atomic AppContext publication followed by successful acceptance of its immutable payload by PersistenceCoordinator. SQLite completion is a separate durability milestone and does not hold the business FIFO slot.
- Preventing concurrent execution of conflicting business commands.
- Clearing waiting training commands when TaskEditor becomes active. This does not cancel an already-running TTS operation; its current TTS may finish, while its continuation must not start obsolete later stages (such as ASR for the old phrase).

`TrainingCommandQueue` does not own asynchronous durable writes or their retry policy. It must not become a second persistence queue.

### 10.2 PersistenceCoordinator

`PersistenceCoordinator` is the single owner of the asynchronous durable-write FIFO and bounded retries.

Responsibilities:

- Accepting immutable persistence snapshots/deltas after AppContext publication.
- Preserving enqueue order and executing one SQLite transaction per queued logical operation.
- Starting the next queued item only after the current transaction succeeds.
- Retrying the same immutable payload without rerunning business logic or republishing AppContext state.
- Reporting durable completion separately from business-state publication.
- Entering fatal application state and notifying the user after bounded retry exhaustion.

PersistenceCoordinator does not perform task/training business logic, determine phrase selection, mutate AppContext, admit business commands, clear the TrainingCommandQueue, or own speech lifecycle. It must not rebuild payloads from the latest mutable AppContext snapshot.

### 10.3 TrainingReconciliationCoordinator

`TrainingReconciliationCoordinator` remains the owner of any explicitly retained runtime reconciliation workflow. It is not a durable-write FIFO and does not own ordinary PersistenceCoordinator retry attempts.

It must not publish an older SQLite snapshot over newer AppContext state or bypass PersistenceCoordinator's bounded retry/fatal policy. Any retained reconciliation behavior must be separately justified by its operation contract and must not replay business effects.

### 10.4 Recovery Guarantees

Any retained reconciliation path must not repeat business effects already applied in AppContext and must not overwrite a newer runtime snapshot with an older SQLite read. Recovery may publish only a state proven to be the current startup baseline or an explicitly authorized external replacement. It does not replace PersistenceCoordinator's FIFO, retries, durable-completion reporting, or fatal-on-exhaustion policy.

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

Matched persistence atomicity is part of Stage 4B and must be implemented without a receipt table or durable idempotency protocol. The cursor persistence contract defined in Section 6 must be enforced in the matched path.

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
- Matched-operation atomicity, runtime-state publication, and durable-payload retry; no receipt-based duplicate-delivery tests are required.
- FIFO execution and barrier behavior.
- Reconciliation and recovery.
- Speech-operation lifecycle and existing ASR event routing; do not add an Apply-specific late-event filter.

Tests must verify both persistent state and in-memory state where the operation affects both.

### 11.6 Architectural Authority

This ADR is the authoritative record of the decisions described here.

Implementation documents, audits, and technical designs may provide additional detail, but they must not silently redefine these decisions.

If implementation reveals a need to change an accepted decision, the change must be explicitly reviewed and recorded in an updated ADR.


## 12. Stage 04 — AppContext-first publication and asynchronous persistence

**Normative source:** [Stage 04. AppContext и асинхронное сохранение](https://github.com/Orudnev/MyNotes/blob/main/01%20Projects/SpeechTrainerAI/Prompt/Update%20MSS%20Algorithm/%D0%90%D0%BD%D0%B0%D0%BB%D0%B8%D0%B7/Stage%2004.%20AppContext%20%D0%B8%20%D0%B0%D1%81%D0%B8%D0%BD%D1%85%D1%80%D0%BE%D0%BD%D0%BD%D0%BE%D0%B5%20%D1%81%D0%BE%D1%85%D1%80%D0%B0%D0%BD%D0%B5%D0%BD%D0%B8%D0%B5.md)

This section records the Stage 04 decision and is normative for every persisted business-state transition. If any earlier wording in this ADR or a related design document implies that SQLite success must precede runtime publication, that wording is superseded by this section.

**Temporary refactoring-completion directive:** The remaining work of the current refactoring is governed by [`RefactoringCompletionStrategy.md`](RefactoringCompletionStrategy.md). For this limited scope, any reported SQLite persistence failure must be logged, shown to the user as a critical error, and routed to fatal shutdown; additional retry/recovery hardening and investigation of hypothetical persistence failures are deferred. This is a temporary delivery-scope exception, not a replacement of the long-term target architecture in this ADR. See the linked document for scope and completion criteria.

### 12.1 Runtime state and durable state

- AppContext is the single runtime source of current shared application/business state.
- SQLite is the durable store used to restore runtime state at process startup. It is not the current runtime source while the app is running.
- AppContext may legitimately be ahead of SQLite while persistence payloads are queued or being written. This is expected asynchronous-persistence behavior, not an instruction to roll back runtime state.
- Business state is considered applied in the running process when its coordinated snapshot is atomically published to AppContext. It is considered durably saved only when the corresponding SQLite transaction has completed successfully.

### 12.2 Standard state-change sequence

Every persisted business-state operation follows this ordering:

1. The application command calculates and validates the business transition from the latest AppContext snapshot.
2. The complete resulting shared state is atomically published to AppContext.
3. An immutable persistence payload representing exactly that transition is created and enqueued in PersistenceCoordinator.
4. PersistenceCoordinator writes the payload in a SQLite transaction.
5. After successful transaction completion, the payload is marked durably saved and the next payload may start.

No later AppContext mutation may change the contents or meaning of an already enqueued payload. A persistence retry must not repeat the business command, state publication, phrase comparison, speech action, or other business effects.

### 12.3 Two independent FIFO boundaries

- `TrainingCommandQueue` serializes conflicting business commands. Its state-transition boundary is atomic AppContext publication plus acceptance of the corresponding immutable payload by PersistenceCoordinator. It does not wait for SQLite completion.
- `PersistenceCoordinator` serializes durable writes in FIFO order. It starts the next SQLite transaction only after the previous transaction succeeds.
- `TrainingReconciliationCoordinator` is not a persistence queue and does not own ordinary write retries. It must not be used to publish a stale database snapshot over a newer AppContext state or to bypass PersistenceCoordinator's retry/fatal policy.

### 12.4 Matched transaction and other related effects

A matched operation publishes its complete runtime result (including the updated phrase scheduling record, cursor and next phrase identity) to AppContext before the persistence transaction runs. Its immutable payload is then enqueued. Under Stage 05.3.1, the atomic persistence scope is the current phrase scheduling-state update, one `mssHistory` record, and task cursor/state effects, committed together in one SQLite transaction. The payload also includes the same immutable full `AppSettings` snapshot used for the Matched calculation, with its settings persistence in that transaction. `ErrorItems` remains excluded. The removed legacy phrase statistics and old `result` table are not part of this transaction. No matched receipt, `operationId`, or additional deduplication mechanism is introduced. A retry writes the same payload and does not repeat matched business logic.

The same publish-then-enqueue rule applies to Apply, Save as, Next/cursor changes, direction changes, and other shared business-state changes requiring persistence. Their operation-specific product semantics (selection, cursor choice, phrase identity, speech lifecycle) remain as specified elsewhere in this ADR unless expressly superseded by Stage 04.

### 12.5 Save failures and fatal shutdown

- PersistenceCoordinator uses a bounded retry policy. Stage 04 does not prescribe retry counts or delays.
- If a retry succeeds, the operation becomes durably saved and FIFO processing continues.
- If all configured attempts fail, the application notifies the user and enters fatal shutdown. Ordinary training and further state-changing commands must not continue while the write remains unresolved.
- AppContext is not rolled back to an older value on save failure. The process is terminated rather than continuing in a degraded state.
- A process crash/forced exit before a queued payload becomes durable may lose that latest runtime change. On next launch, AppContext is rebuilt from the last persisted SQLite state.

### 12.6 Startup and retained product decisions

Startup remains read/normalize from SQLite followed by initialization/publication of AppContext before training commands consume it. Stage 04 changes runtime mutation ordering. Stage 05.3.1 further refines the accepted phrase data model, AppContext scheduling projection, matched persistence scope, and SQLite migration. Other Stage 03 product decisions concerning MSS, Difficulty, scheduler ordering, and Cloud Sync remain in force unless explicitly superseded. Exact TypeScript implementation details remain outside the ADR where not specified in §13.

### 12.7 Implementation status

This ADR defines the target contract. It does not claim that the current implementation already has PersistenceCoordinator or follows publish-before-persist for every writer. Current source paths that still await persistence before AppContext publication are migration gaps to be handled in separately authorized implementation stages. No production-code change is authorized by this document update alone.

---

**End of ADR**


## 13. Stage 05.3.1 — PhraseSchedulingSnapshot and phrase progress schema

**Normative source:** [Stage 05.3.1. AppContext PhraseSchedulingSnapshot и новая модель phrases](https://github.com/Orudnev/MyNotes/blob/main/01%20Projects/SpeechTrainerAI/Prompt/Update%20MSS%20Algorithm/%D0%90%D0%BD%D0%B0%D0%BB%D0%B8%D0%B7/Stage%2005.3.1.%20AppContext%20PhraseSchedulingSnapshot%20%D0%B8%20%D0%BD%D0%BE%D0%B2%D0%B0%D1%8F%20%D0%BC%D0%BE%D0%B4%D0%B5%D0%BB%D1%8C%20phrases.md)

This section records the approved Stage 05.3.1 decisions and supersedes earlier target wording that retained legacy phrase statistics columns or described Matched as updating the old statistics and `result` table. Sections 13.1–13.6 are normative for the approved choices. Section 13.2 records the approved separate revision contract and the approved TaskEditor preview behavior.

### 13.1 AppContext phrase scheduling projection

AppContext includes an immutable `PhraseSchedulingSnapshot` for all phrases. Each entry contains exactly the scheduling inputs/state:
- `uid`, `topic`;
- `dfcltF`, `dfcltR`;
- `mssF`, `mssR` (nullable);
- `tsf`, `tsr`;
- `intf`, `intr`.

The projection excludes phrase presentation/content (`q`, `a`, `variants`), UI state, and all legacy statistics. Phrase content remains on its separate data path. The projection is a part of the same published AppContext state as task/direction/cursor/current phrase identity; it is not a separate authoritative store or mutable cache.

Task composition, scheduling, Matched and manual Difficulty operations read scheduling data from the latest AppContext snapshot, never from potentially stale React `SpItem` state or from SQLite while the app is running. MSS and scheduler policies remain domain/application logic, not AppContext responsibilities.

### 13.2 Separate revisions

The existing TaskManager `revision` has task-state semantics and represents task-state transitions. It is not repurposed to represent phrase scheduling changes.

**Approved decision:** AppContext carries a separate runtime `phraseSchedulingRevision` for the `PhraseSchedulingSnapshot`.

- The revision changes exactly when a new AppContext publication changes the scheduling projection. A single publication increments it once, even when that publication changes multiple phrase records or scheduling fields.
- Changes to any scheduling record field (`uid`, `topic`, `dfcltF/R`, `mssF/R`, `tsf/tsr`, or `intf/intr`), as well as phrase additions/removals, change the projection and therefore increment `phraseSchedulingRevision`.
- Task-only publications do not increment `phraseSchedulingRevision`. Scheduling-only publications do not increment the TaskManager `revision`; when one atomic transition changes both task state and the scheduling projection, each revision follows its own semantics.
- The scheduling projection and its revision are published atomically as part of the same AppContext snapshot. The revision is runtime metadata; it is not a phrase column, SQLite schema version, or durable phrase value.
- Consumers that need to determine whether a scheduling projection is still the one they previously observed compare the captured `phraseSchedulingRevision` with the current AppContext value.

Preview captures phraseSchedulingRevision. Any scheduling revision change marks it stale. Inside the command FIFO, Apply compares that revision before publication and retains the task revision guard. On mismatch it returns `stale-preview` without publication or enqueue. TaskEditor rebuilds from current AppContext, preserves the draft, displays the revised membership and requires another explicit Apply.

Manual Next scans all itemUids with the runtime scheduler, including the current UID. TaskManager sets the selected index. On no-eligible, notify and stay in training without changing task, cursor or phraseUid. Only post-Matched no-eligible clears phraseUid while retaining cursor and membership and saving the answer. Apply resets both cursors and uses the first UID. Startup restores the active cursor. Direction change uses the target cursor. None of these three scans the scheduler.

### 13.3 Startup and state ownership

Startup loads and normalizes phrase data from SQLite and publishes the complete phrase scheduling projection to AppContext before task composition or phrase selection commands can run. Thereafter AppContext is the runtime source of scheduling truth. Persisted SQLite data may lag while immutable persistence payloads wait in PersistenceCoordinator.

TaskManager remains owner of task identity, task revision, `itemUids`, and cursor semantics. TrainingController remains owner of training navigation/lifecycle. Application use cases coordinate phrase scheduling transitions and publish them atomically to AppContext. PersistenceCoordinator owns only FIFO durable writes and their retry/fatal policy. No second owner, scheduler cache, or cursor store is introduced.

### 13.4 Matched and manual Difficulty transitions

Matched calculates the new scheduling state from the latest AppContext phrase record and accepted answer facts. It publishes the resulting scheduling record, cursor, and selected next `phraseUid` (or `null` for the accepted no-eligible case) in one AppContext transition, then enqueues the corresponding immutable persistence payload.

The Matched SQLite transaction commits the current phrase scheduling fields, exactly one immutable `mssHistory` row, the corresponding task cursor/state effects, and the same immutable full `AppSettings` snapshot used for the calculation atomically. The transaction does not update legacy statistics, the removed `result` table, or `ErrorItems`. It introduces no receipt table, `operationId`, or new ASR deduplication.

Manual Difficulty updates only `dfcltF` or `dfcltR` for the specified phrase. It does not change MSS, timestamps, intervals, or `mssHistory`. As with other Stage 04 business-state changes, the new value is first published to AppContext, then an immutable payload is enqueued.

### 13.5 Target phrase schema and migration

The target `phrases` table retains:
- `uid`, `topic`, `q`, `a`, `variants`;
- `dfcltF`, `dfcltR`;
- nullable `mssF`, `mssR`;
- `tsf`, `tsr`, `intf`, `intr`.

The following ten legacy statistics columns are removed physically: `cntf`, `cntr`, `df`, `dr`, `dwf`, `dwr`, `correctf`, `correctr`, `streakf`, `streakr`.

MSS may be fractional; the target SQLite columns `mssF` and `mssR` use REAL affinity and preserve `NULL`. No old statistics are backfilled into current MSS/history. The old `result` table remains deleted; `mssHistory` is the only history for completed answers.

The current migration chain at the Stage 05.3.1 baseline is at schema version 2. A new versioned v2→v3 migration must rebuild `phrases` transactionally, copy all retained content and scheduling fields exactly, preserve every UID and all rows, preserve nullable/fractional MSS, and omit the ten legacy fields. Existing migrations must not be rewritten. `mssHistory` is retained and is not recreated by this migration.

Cloud Sync remains deferred until the local MSS refactor is complete; both directions of the existing UI sync entry points must be disabled during the incompatible local migration period. The local database and training remain usable.

### 13.6 Implementation boundary

This is an approved target architecture/schema decision, not implementation evidence. It does not authorize changing production TypeScript or SQLite migrations by itself. Implementation remains a separately bounded stage with migration, hydration, scheduler, Matched, manual Difficulty, writer, Cloud Sync disabling, and test acceptance criteria.
