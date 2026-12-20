# TaskManager and Training State Contract

**Status:** Normative target architecture and migration contract. This document does not claim that every requirement is already implemented.

## 1. Purpose and document authority

This contract defines the target responsibilities, state ownership, operation boundaries, and persistence/publication guarantees for task and training state. It must be read consistently with [`ArchitectureDecisionRecord.md`](ArchitectureDecisionRecord.md), which is authoritative for the accepted architecture and behavior.

The factual implementation status, actual call chains, legacy mechanisms, and gaps are recorded in [`Stage5.6LegacyTaskStateCleanupAudit.md`](Stage5.6LegacyTaskStateCleanupAudit.md). That audit is a point-in-time implementation snapshot. It does not override the ADR or this normative contract. Earlier design and implementation documents may contain superseded proposals; they do not create requirements where they conflict with the ADR.

This contract preserves the existing persisted task/settings representation unless a separately reviewed decision changes it. It does not authorize source changes or imply that a target requirement is already implemented.

## 2. Component responsibilities and state ownership

### 2.1 AppContext and AppContextStore

AppContext is the single in-memory storage location and consistent read view for state shared across application components. It publishes a coordinated transition atomically so observers see one consistent confirmed state.

Shared task/training state includes the task list and task projections, selected task, per-direction cursors, confirmed training direction, and current phrase identity (`phraseUid`). A task snapshot or subscription is a read/notification contract over this shared state; it must not become a second authoritative task store.

AppContext is not a business service. It does not build tasks, persist data, choose navigation, coordinate commands, or manage speech lifecycle. No specific publication method name or additional per-field access-control mechanism is required.

Other settings belong in shared state only where the application has a multi-consumer requirement. Component-local presentation state, editor drafts, phrase rows, comparison buffers, and speech readiness do not become shared task state merely because they participate in rendering or training.

### 2.2 TaskManager

TaskManager is the single business-operation owner for task data and task-related operations. It owns task creation, modification, deletion, selection, configuration, generated `itemUids`, cursor operations (`indf` and `indr`), task persistence, and publication of confirmed task-state changes through the application contract.

TaskManager may calculate a proposed projection, but it does not retain a separate authoritative task copy. It must not manage training lifecycle, choose the active phrase, start or stop speech, call TrainingController, or contain training UI logic. It exposes public contracts for other application components to access or change task state.

Task construction is based on explicit inputs and remains separate from persistence and UI behavior. TaskManager's projection preparation must not depend on hidden global state or ErrorItems. The target Task/Training architecture does not own or require ErrorItems (ADR §9).

### 2.3 TrainingController

TrainingController is the single business-operation owner for training navigation and lifecycle. It selects and updates the shared `phraseUid`, manages phrase navigation, handles matched training operations and manual Next, and coordinates navigation against confirmed task/direction values in AppContext.

It coordinates cancellation and required start/continuation of speech through the SpeechOrchestrator contract. It reads and operates on shared values through AppContext and public application contracts. It does not persist task state, access the task repository directly, depend on TaskManager internals, or retain independent authoritative copies of the active task, cursor, phrase UID, or direction.

### 2.4 TrainingCommandQueue and reconciliation

The existing TrainingCommandQueue is the sole owner of FIFO command execution, command admission context, and persistence barriers. All conflicting state-changing operations use this shared command boundary. A command that has already been admitted passes its active context through the operation; nested queue admission is not used.

The queue owns serialization and barrier mechanics, not reconciliation business logic. The existing TrainingReconciliationCoordinator is the sole owner of pending reconciliation and recovery for operations covered by that contract. It is not a second queue. No additional queue, mutex, barrier, generation counter, receipt, or parallel serialization/recovery owner is introduced by this contract.

The queue's operation boundary is the one specified by the operation contract. For Apply, it ends after successful persistence and atomic publication; later speech actions do not hold the FIFO slot. Entering TaskEditor clears waiting training commands, but does not require forced termination of already-running TTS. A current TTS may finish, while its continuation must not launch obsolete later stages such as ASR for the old phrase (ADR §10).

### 2.5 ApplyTaskUseCase and SetTrainingDirectionUseCase

ApplyTaskUseCase coordinates task persistence, atomic confirmed-state publication, and required post-publication training operations. It does not duplicate TaskManager or TrainingController business logic.

SetTrainingDirectionUseCase is the sole application-level use case that changes `reverseMode`. There must not be multiple independent application-level paths that change training direction.

### 2.6 TaskEditor and SpeechTrainerPhrase

TaskEditor owns task-editing UI behavior: local draft, topic selection, preview, and initiating Apply, Save as, and Reload. It does not independently persist task changes or synchronize training state. A draft is local and is not confirmed shared state until the applicable operation succeeds.

SpeechTrainerPhrase owns training presentation and forwards user actions to the appropriate application/controller contracts. It observes shared state through AppContext and the ordinary UI update path. It does not own task cursors or duplicate TrainingController lifecycle logic, and TrainingController does not imperatively mutate React component state.

### 2.7 SpeechOrchestrator and composition root

SpeechOrchestrator owns TTS, ASR, AudioCapture coordination, speech-operation lifecycle, and cancellation. It remains separate from TaskManager and TrainingController; speech orchestration is not moved into TrainerActions.

App.tsx is the composition root: it constructs and injects application dependencies. AppContext is shared storage/read access, not a service or composition mechanism.

## 3. State and task snapshot contract

The confirmed task snapshot contains the task list and task projections, selected task, task cursor values, and a revision/version identifying the confirmed state. `reverseMode` and `phraseUid` are shared AppContext values used with that task state; they are not independent authoritative copies in TaskManager or TrainingController.

Task identity and the serialized task/settings representation remain compatible with the existing format. This contract does not introduce a task table, stable identifier, distributed version, or persisted revision. Identity repair, duplicate-name policy, and normalization beyond behavior required by the ADR remain explicit decisions rather than implicit migrations.

Snapshots and notifications must not expose mutable internal arrays or objects. Consumers receive isolated/read-only values. Revision is used to identify the confirmed state and reject stale prepared operations within the agreed revision scope; it is not a cross-device conflict protocol.

TaskEditor keeps its editable draft and preview locally. A prepared projection is derived from explicit draft, phrase-item, direction, and time inputs. Preparing a projection is side-effect-free: it does not persist, publish, mutate confirmed state, or read ErrorItems or other implicit global state.

## 4. Command serialization and publication boundaries

State-changing commands that can conflict with training state are admitted through the one shared TrainingCommandQueue. TaskManager and repository operations receive the active command context from that admitted operation and do not create their own queue.

For persisted state changes, the general rule is persistence success before publication of the new confirmed value. If persistence fails, the operation does not report a successful state transition or publish its candidate. For operations with uncertain persistence outcomes, use the existing queue and reconciliation contract unless the ADR defines an explicit exception. Recovery publishes the confirmed persisted result before releasing the applicable barrier and does not replay business effects.

A transition affecting multiple shared values publishes a consistent set atomically. Notifications announce confirmed state changes; they are not the source of truth. Post-publication speech/runtime effects are handled under their owning lifecycle contract and do not roll back successfully persisted and published state.

## 5. Apply, Save as, and Reload

### 5.1 Apply

Apply changes the active task configuration immediately, including during an active training session. The operation validates/prepares the local draft, persists the candidate through TaskManager, waits for persistence success, then atomically publishes the confirmed task projection, both applied cursors set to `0`, and resulting `phraseUid` in AppContext. If the applied task is empty, `phraseUid` is `null`; otherwise training begins from the first phrase in the selected direction. Include `reverseMode` only if it changes in that transition. No task snapshot is copied into TrainingController (ADR §§3.4, 4.1, 4.4, 5.1).

Apply is successful when persistence has returned success and the complete confirmed state is published. It then completes its queue slot. Subsequent phrase preparation, TTS, and ASR actions do not delay Apply or hold the queue. A later runtime/speech failure does not roll back the confirmed task or make persistence unsuccessful.

Any persistence error before successful return, including an uncertain commit result, is an Apply failure. Keep the previous confirmed AppContext state, do not publish the candidate, and notify the user. Do not determine whether SQLite committed, add Apply-specific proof/receipt/identifier, compensate, or pass the error into generic reconciliation in a way that publishes the uncertain candidate. The database may contain the candidate despite the application-level failure; a later write from the last confirmed state may replace it. This is the explicit Apply exception in ADR §5.2.

Apply does not cancel or restart speech before persistence and publication. After publication, required TrainingController/SpeechOrchestrator work proceeds separately. Activating TaskEditor clears waiting training commands; an in-flight TTS may finish, but its chain must not start obsolete later stages. Late ASR events use ordinary routing/comparison behavior; Apply adds no special invalidation/filtering policy (ADR §§5.3–5.6).

### 5.2 Save as

Save as creates and persists a task from the prepared projection through the shared command/application path. The new task's cursors begin at `0`; confirmed state is published only after persistence succeeds. On failure, retain the prior confirmed state and the local draft. The accepted selection policy is `preserve-current`: retain the active selected task and `phraseUid`, and keep the confirmed `reverseMode` unchanged. The newly created task is added to the confirmed task list but is not activated by Save as. TaskEditor may select it in its local draft; a later Apply can activate it through the ordinary Apply workflow.

TaskManager owns persistence and publishes the task-list addition once after commit. Save as does not coordinate a training transition because the active task, phrase, and direction remain unchanged. No separate persistence owner or command queue is introduced for Save as.

### 5.3 Reload

Reload discards the TaskEditor draft and reconstructs it from the latest confirmed task snapshot. It is read-only and does not Apply, persist, or change training state. Initial hydration and an explicit external database refresh are distinct operations; those use the existing queued load/replacement path and publish only after successful read/normalization.

### 5.4 Deletion and selection

TaskManager owns task deletion and selection operations, but replacement behavior when deleting the selected task or the last task is not settled here. Do not silently choose a fallback or publish a training transition without an explicit policy. Any operation that changes the active selection must coordinate its shared task/phrase state through the existing application and queue boundaries.

## 6. Cursor and direction contracts

### 6.1 Cursor transitions

`indf` and `indr` are independent persisted positions: forward training uses `indf`, reverse training uses `indr`. `itemUids` is not reversed or reordered to implement reverse direction. Direction selects the applicable cursor and phrase transformation occurs in the training/presentation path.

A cursor transition is committed only after its persistence succeeds:

1. Calculate a proposed cursor projection without mutating confirmed state.
2. Persist the proposed projection through TaskManager/repository within the already-admitted command.
3. Check cancellation and persistence outcome.
4. Publish the confirmed cursor/task values to AppContext only after success.
5. TrainingController and UI observe the same published state.

On persistence failure, leave the in-memory cursor and current phrase unchanged and return an explicit failure. Cancellation is not successful advancement. Preserve existing transaction/cancellation guarantees, including races with native persistence; uncertain outcomes for operations covered by reconciliation use the existing barrier/recovery behavior (ADR §6).

Manual Next advances through TrainingController and the task-state contract, in the shared FIFO. The active phrase changes only with confirmed publication. TaskManager persists the cursor; it does not choose or publish a separate runtime phrase identity. No second navigation queue, mutex, or cursor store is added.

### 6.2 Training direction

SetTrainingDirectionUseCase is the only application-level path that changes `reverseMode`. The operation persists the requested direction, waits for success, selects the phrase using the new direction's independent cursor, and publishes confirmed direction and resulting `phraseUid` together. The current phrase is not transferred to the new direction.

An active speech operation is cancelled when direction changes. After persistence and shared-state publication, start a new speech operation for the newly selected phrase when the existing lifecycle/readiness conditions require it. If training is inactive, changing direction does not start speech. If persistence fails, keep the old direction and phrase active (ADR §7).

## 7. Matched operation contract

For an ASR-originated matched intent, preserve the identity from the actual event (`engineId + sessionId + sessionRole`) and capture the compared `phraseUid` immediately before comparison. Pass that captured UID and same event identity into the application operation; do not reread the active UID after comparison. No separate native event ID is required. This is contextual intent information, not a durable idempotency key (ADR §8.1).

One SQLite transaction contains exactly these in-scope persistent effects:

1. Phrase statistics update.
2. Result/history record.
3. Task cursor transition.

These effects commit atomically. On a failed transaction, do not publish its candidate state; retain the previous confirmed AppContext state. After a successful commit, publish the resulting confirmed shared state atomically. Publication is not performed before commit. ADR §8.2 and §8.6 govern transaction completion: a COMMIT error is treated as not committed, with rollback attempted if the transaction remains active; post-commit failures are not transaction failures.

ErrorItems is excluded from the transaction and target matched flow. The `Can't Remember` matched path must not update it. Matched processing must not call a standalone cursor persistence operation as a separate write; the cursor transition is part of the same three-effect transaction (ADR §§8.2, 9).

The existing comparison and cursor-progression behavior handles ordinary repeated ASR recognition. Do not add receipt storage, a `matched_operation` table, `operationId`, receipt/historical lookup, identity uniqueness constraints, or another matched-event deduplication mechanism. Do not alter the accepted repeated-token comparison behavior to add deduplication (ADR §§8.3–8.4 and §8.6).

Once an accepted matched intent is executing, navigating to TaskEditor does not cancel the persistence operation. On commit, publish confirmed state even if TaskEditor became active; on rollback, keep prior confirmed state. Suppress trainer-only continuation effects after leaving the trainer, but do not undo accepted persistence. A stale TaskEditor draft must not silently overwrite a newer confirmed revision (ADR §8.6).

## 8. ErrorItems boundary

ErrorItems is excluded from the target Task/Training architecture and from matched processing. The new architecture is not required to preserve, support, synchronize, migrate, or update it. Any remaining standalone legacy code or persisted entry is outside the target TaskManager/TrainingController responsibilities and does not expand the matched contract.

Remaining legacy ErrorItems code may be removed in a separate cleanup. Its temporary presence does not make it a target requirement or authorize new compatibility behavior. In particular, neither ordinary matched results nor `Can't Remember` may update ErrorItems, and ErrorItems is never a fourth matched transaction effect (ADR §9).

## 9. Persistence, external replacement, and reconciliation

TaskManager owns task-specific persistence through the existing repository/storage boundary and format. Phrase/result storage remains outside TaskManager. A matched application/repository operation coordinates the three matched effects under §7. This contract introduces no schema or storage owner.

External task-state replacement, including cloud restore, must enter the same shared command queue and publish a normalized confirmed task snapshot through the existing owner boundary. TaskManager does not perform network calls. The exact cloud replacement behavior for selected task, cursors, and active phrase remains an open policy question; until resolved, do not infer Apply/reset semantics or a remote merge/version mechanism.

Generic settings operations remain available for unrelated preferences, but they must not become a parallel task-state owner or overwrite newer confirmed task state. Any migration from full settings snapshots must preserve unrelated preference behavior and the accepted task-state publication boundary.

For operations covered by generic reconciliation, the queue establishes and owns the barrier, and the existing coordinator recovers the persisted confirmed outcome before queue release. Recovery does not replay business effects or restore stale state over a newer confirmed state. Apply follows its explicit failure policy in §5.1 and must not invoke recovery that publishes its uncertain candidate. Matched transaction errors follow §7/ADR §8.6; do not add matched-specific receipt or reconciliation behavior.

## 10. Migration and implementation conformance

This contract defines the destination, not a statement that the repository already conforms. Implementation may proceed incrementally, but temporary compatibility code must not establish a competing owner or weaken a normative behavior.

Conformance requires that:

- AppContext remains the one confirmed shared task/training state store.
- TaskManager owns task operations and task persistence; TrainingController owns navigation and lifecycle; neither retains a duplicate authoritative copy.
- TaskEditor drafts remain local and confirmed changes go through application contracts.
- Conflicting state changes use the one TrainingCommandQueue and its existing context; the existing coordinator remains the only reconciliation owner.
- Persisted changes publish only after successful persistence, subject to the explicitly defined Apply unknown-outcome policy.
- Apply, Save as, Reload, deletion, Next, direction changes, matched processing, activation, and recovery follow the boundaries above and ADR §§5–10.
- The matched transaction has exactly the three effects in §7, excludes ErrorItems, and publishes only after commit; no receipt/id/dedup mechanism is added.
- No code path treats legacy ErrorItems as a matched or target Task/Training responsibility.

Implementation status and actual callers must be verified against the code and reported in the Stage 5.6 audit, not inferred from this target contract.

## 11. Open decisions

The ADR-resolved matched transaction scope, ErrorItems matched exclusion, repeated recognition behavior, and rejection of receipt/operation-ID deduplication are not open questions.

The following decisions remain unresolved unless separately recorded:

- Replacement selection when deleting the selected task or the last task.
- Task identity and duplicate-name handling, including whether any persisted identity change is warranted.
- Revision scope beyond the confirmed in-process state contract.
- Cloud/external task replacement behavior for selection, cursors, and active phrase.
- Validation/normalization policy for imported task data and cursor bounds beyond the requirements explicitly established in the ADR.

No speculative API, schema, mechanism, or behavior is proposed here to settle these questions. Resolve them explicitly before a change depends on one of these policies.

## 12. Verification criteria

For implementation stages, verify the relevant criteria with focused tests and repository-wide call-site checks:

- Task/AppContext ownership has one confirmed shared state; mutable snapshots cannot be changed through consumer references.
- Apply success persists before atomic publication; Apply failure retains the prior AppContext state and does not invoke generic recovery for an uncertain Apply; post-publication errors do not roll back confirmed state.
- Save as preserves the active selected task and phrase, leaves direction unchanged, and publishes the new task only after persistence succeeds; deletion follows only its explicitly accepted selection policy; Reload is read-only.
- Cursor success, failure, cancellation, direction selection, and FIFO order obey §§5–6 and ADR §§6–7.
- Matched persistence is one atomic SQLite transaction with exactly phrase statistics, result/history, and cursor; a failed transaction does not publish; no ErrorItems effect or receipt/`operationId`/dedup path exists.
- Accepted matched work commits even if TaskEditor becomes active while it runs; trainer-only continuation is suppressed after leaving the trainer.
- Queue/barrier and reconciliation behavior has one owner each and preserves original FIFO order without replaying business effects.
- External replacement and generic settings changes do not bypass the shared task-state owner or overwrite a newer confirmed snapshot.
- Legacy ErrorItems compatibility remains outside target Task/Training behavior and does not enter matched processing.

## 13. Related documents

- [`ArchitectureDecisionRecord.md`](ArchitectureDecisionRecord.md) — authoritative decisions and constraints.
- [`Stage5.6LegacyTaskStateCleanupAudit.md`](Stage5.6LegacyTaskStateCleanupAudit.md) — factual implementation snapshot, call chains, gaps, and cleanup candidates; subordinate to the ADR and this contract.
- `TaskTrainingArchitectureDesign.md`, `TaskTrainingImplementationAudit.md`, `Stage5TrainingControllerAudit.md`, `ApplyRecoveryHandoffDesign.md`, and `MatchedOperationReceiptDesign.md` — earlier designs/audits. Treat proposals or implementation statements as historical or superseded where they conflict with the ADR or this contract. The matched receipt proposal is rejected and is not implementation guidance.
