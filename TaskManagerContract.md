# TaskManager and Training State Contract

**Status:** Normative target architecture and migration contract. This document does not claim that every requirement is already implemented.

## 1. Purpose and document authority

This contract defines target responsibilities, state ownership, operation boundaries, and persistence/publication guarantees for task and training state. It must be read consistently with [`ArchitectureDecisionRecord.md`](ArchitectureDecisionRecord.md), which is authoritative for accepted architecture and behavior. Stage 04 of the SpeechTrainerAI project documentation records the accepted AppContext-first/asynchronous-persistence model and is incorporated into ADR §12.

**Temporary refactoring-completion scope:** The approved interim delivery policy is recorded in [`RefactoringCompletionStrategy.md`](RefactoringCompletionStrategy.md). It governs the remaining work of the current refactoring: on any SQLite persistence failure, log the failure, show a critical user-visible error, and enter fatal shutdown; do not expand the current scope with additional retry/recovery hardening or research into hypothetical failures. The linked directive is temporary and does not replace the ADR's long-term target architecture.

The factual implementation status, actual call chains, legacy mechanisms, and gaps are recorded in [`Stage5.6LegacyTaskStateCleanupAudit.md`](Stage5.6LegacyTaskStateCleanupAudit.md) and other stage-specific audit documents. Those documents are point-in-time implementation snapshots, not normative architecture. They must not be used to restore an earlier persistence-before-publication rule.

This contract preserves the existing persisted task/settings representation unless a separately reviewed decision changes it. It does not authorize source changes or imply that a target requirement is already implemented.

## 2. Component responsibilities and state ownership

### 2.1 AppContext and AppContextStore

AppContext is the single in-memory storage location and consistent read view for state shared across application components. It publishes each coordinated runtime transition atomically so observers see one consistent current state.

Shared task/training state includes the task list and task projections, selected task, per-direction cursors, current training direction, current phrase identity (`phraseUid`), and the immutable `PhraseSchedulingSnapshot` defined in ADR §13. The scheduling projection contains `uid`, `topic`, `dfcltF/R`, nullable `mssF/R`, `tsf/tsr`, and `intf/intr` for all phrases; it does not contain phrase content or legacy statistics. A task snapshot or subscription is a read/notification contract over this shared state; it must not become a second authoritative task store.

AppContext is not a business service. It does not build tasks, persist data, choose navigation, coordinate commands, or manage speech lifecycle. No specific publication method name or additional per-field access-control mechanism is required.

Other settings belong in shared state only where the application has a multi-consumer requirement. Component-local presentation state, editor drafts, phrase content rows, comparison buffers, and speech readiness do not become shared task state merely because they participate in rendering or training. The scheduling projection is the explicit phrase-data exception: task composition and training selection must not use stale local `SpItem` copies for scheduling fields.

### 2.2 TaskManager

TaskManager is the single business-operation owner for task data and task-related operations. It owns task identity and revision, task creation/modification/deletion/selection/configuration, generated `itemUids`, and task cursor semantics (`indf` and `indr`).

For a persisted task-state transition, TaskManager and the coordinating application use case:
- Calculate the candidate from the latest AppContext runtime snapshot.
- Publish the complete accepted task/runtime result atomically to AppContext.
- Produce an immutable persistence payload representing that exact transition.
- Submit that payload through the PersistenceCoordinator application port.

TaskManager does not retain a separate authoritative task copy and does not own the durable-write FIFO/retry mechanism. It must not manage the training lifecycle, choose the active phrase independently from the shared state, start or stop speech, call TrainingController, or contain training UI logic. It exposes public contracts for other application components to access or change task state.

Task construction is based on explicit inputs and remains separate from persistence and UI behavior. TaskManager projection preparation must not depend on hidden global state or ErrorItems. The target Task/Training architecture does not own or require ErrorItems (ADR §9).

### 2.3 TrainingController

TrainingController is the single business-operation owner for training navigation and lifecycle. It selects and updates the shared `phraseUid`, manages phrase navigation, handles matched training operations and manual Next, and coordinates navigation against the current task/direction values in AppContext.

It coordinates cancellation and required start/continuation of speech through the SpeechOrchestrator contract. It reads and operates on shared values through AppContext and public application contracts. It does not persist task state, access the task repository directly, depend on TaskManager internals, or retain independent authoritative copies of the active task, cursor, phrase UID, or direction.

### 2.4 TrainingCommandQueue

TrainingCommandQueue is the sole owner of FIFO admission/execution for conflicting business commands and its existing command-context/barrier mechanics where a separate operation contract still requires reconciliation.

For a persisted business-state mutation, the command's state-transition boundary is:
1. Atomic publication of the complete result to AppContext.
2. Successful acceptance of the corresponding immutable payload by PersistenceCoordinator.

The command slot does not remain occupied until SQLite completes the write. TrainingCommandQueue does not own the durable-write FIFO or retry policy. It must not be used as a second persistence queue.

Clearing waiting training commands when TaskEditor becomes active does not cancel an already-running TTS operation; its current TTS may finish, while its continuation must not launch obsolete later stages such as ASR for the old phrase.

### 2.5 PersistenceCoordinator

PersistenceCoordinator is the sole owner of asynchronous durable writes for the task/training state covered by this contract.

It accepts immutable persistence snapshots/deltas after AppContext publication and processes them in strict FIFO order. It executes one SQLite transaction for all related persistent effects belonging to one logical operation. It does not start the next queued item until the current transaction completes successfully.

Persistence outcome classification is mandatory before retry:

- `committed` means the SQLite transaction is confirmed durable. The payload is complete.
- `not-committed` means the storage adapter positively confirms that the transaction did not commit (for example, a confirmed rollback or a failure before SQL dispatch). Only this outcome may be retried, using the exact same immutable payload and the bounded retry policy.
- `unknown` means the adapter cannot establish whether the transaction committed. This outcome is immediately fatal and must never be retried. A rejected bridge promise, timeout, failed COMMIT, failed ROLLBACK, unclassified driver error, or thrown storage exception is `unknown` unless a storage adapter has positively classified it as `not-committed`.

A retry must not rerun the originating business command, rebuild the payload from the latest AppContext state, republish runtime state, repeat phrase comparison, or repeat speech/business effects. It reports durable completion separately from runtime publication. `Matched` is subject to the same rule: an unknown result must not be retried because the transaction may already have inserted a result/history row, and the architecture does not add a receipt or deduplication mechanism.

The initial `PersistenceCoordinator` API accepts a payload synchronously and returns a receipt containing a sequence number and a separate `completion` promise. The business-command queue waits only for synchronous enqueue acceptance; it must not await `completion`. `completion` resolves after durable commit and rejects on terminal persistence failure. The coordinator captures a detached, deeply frozen copy of a JSON-like payload before enqueue acceptance; payloads therefore consist only of plain objects, dense arrays, strings, booleans, finite numbers, and `null` (no cycles, accessors, `undefined`, functions, symbols, or class instances). The initial implementation defaults to two retries after the first attempt, with a fixed 250 ms delay between retries; these constructor-configurable values are implementation defaults, not architectural invariants. Its fatal callback must be connected by the composition root to the application's fatal-state path before business operations are migrated to it.

After bounded retry exhaustion, PersistenceCoordinator reports a terminal failure, the application informs the user and enters fatal shutdown. Normal training and further state-changing commands must not continue with an unresolved write. AppContext is not rolled back to an older snapshot.

PersistenceCoordinator does not own task identity, revision, cursor semantics, phrase selection, business rules, business-command admission, or speech lifecycle. It does not replace TrainingCommandQueue or TrainingReconciliationCoordinator.

Stage 04 itself does not prescribe TypeScript interfaces, payload format, retry count, retry delays, queue capacity, or platform-specific fatal-shutdown implementation. This first implementation defines the enqueue receipt and JSON-like payload snapshot contract above, with defaults of two retries and 250 ms delay; queue capacity and platform-specific fatal-shutdown details remain open.

### 2.6 TrainingReconciliationCoordinator

TrainingReconciliationCoordinator remains the owner of pending runtime reconciliation/recovery for explicitly covered scenarios. It is not a durable-write FIFO and does not own ordinary PersistenceCoordinator retry attempts.

It must not publish an older SQLite snapshot over newer AppContext state, re-execute business effects, or bypass PersistenceCoordinator's bounded retry/fatal policy. Any retained reconciliation behavior must be separately justified by the operation contract.

### 2.7 ApplyTaskUseCase and SetTrainingDirectionUseCase

ApplyTaskUseCase coordinates Apply across TaskManager, AppContext publication, persistence enqueueing, and required post-publication training/runtime operations. It does not duplicate TaskManager or TrainingController business logic.

SetTrainingDirectionUseCase is the sole application-level use case that changes `reverseMode`. There must not be multiple independent application-level paths that change training direction.

### 2.8 TaskEditor and SpeechTrainerPhrase

TaskEditor owns task-editing UI behavior: local draft, topic selection, preview, and initiating Apply, Save as, and Reload. It does not independently own confirmed task state or create a parallel persistence owner. A draft is local and is not shared runtime state until the applicable operation accepts and publishes it.

SpeechTrainerPhrase owns training presentation and forwards user actions to the appropriate application/controller contracts. It observes shared state through AppContext and the ordinary UI update path. It does not own task cursors or duplicate TrainingController lifecycle logic, and TrainingController does not imperatively mutate React component state.

### 2.9 SpeechOrchestrator and composition root

SpeechOrchestrator owns TTS, ASR, AudioCapture coordination, speech-operation lifecycle, and cancellation. It remains separate from TaskManager and TrainingController; speech orchestration is not moved into TrainerActions.

App.tsx is the composition root: it constructs and injects application dependencies. AppContext is shared runtime storage/read access, not a service or composition mechanism.

## 3. Runtime snapshot and persistence payload contract

The task snapshot represents the current published runtime state, regardless of whether its corresponding SQLite transaction has completed. It contains the task projection, selected task, direction-specific cursors, current direction, phrase identity, and a revision/version identifying the in-process state transition.

Task identity and the serialized task/settings representation remain compatible with the existing format. This contract does not introduce a task table, stable identifier, distributed version, or persisted revision. Identity repair, duplicate-name policy, and normalization beyond behavior required by the ADR remain explicit decisions rather than implicit migrations.

Snapshots and notifications must not expose mutable internal arrays or objects. Consumers receive isolated/read-only values. The revision identifies the published runtime state and is used to reject stale prepared operations within the agreed revision scope; it is not a cross-device conflict protocol.

TaskEditor keeps its editable draft and preview locally. A prepared projection is derived from explicit draft, AppContext scheduling projection and direction inputs. Preparing a projection is side-effect-free: it does not persist, publish, mutate AppContext, or read ErrorItems or other implicit global state.

Before a payload is enqueued, it must be an immutable representation of the exact business transition already published to AppContext. Later AppContext mutations must not change the contents or meaning of an earlier payload. PersistenceCoordinator must never reconstruct an older payload by rereading the latest mutable runtime state.

## 4. Command serialization and persistence boundaries

State-changing business commands that can conflict with training state are admitted through the one shared TrainingCommandQueue. TaskManager and repository/application operations receive the active command context from that admitted operation and do not create their own business queue.

For each persisted business-state mutation, the order is:
1. Calculate and validate the transition from the latest AppContext snapshot.
2. Atomically publish the complete resulting shared state to AppContext.
3. Create the immutable persistence payload for that exact transition and enqueue it in PersistenceCoordinator.
4. Complete the business-command slot after the enqueue has been accepted.

SQLite transaction completion occurs asynchronously after the business-command boundary. It marks the operation durably saved but does not decide whether the transition is current in the running process.

If persistence fails after publication, the operation does not revert AppContext and must not publish a compensating older state. A positively confirmed `not-committed` outcome may retry the same payload. An `unknown` outcome is immediately fatal and is never retried. Exhaustion of retries for confirmed non-commits is also fatal; the application must not continue as if the write succeeded.

A transition affecting multiple shared values publishes the consistent set atomically. Notifications announce state changes; AppContext remains the source of current runtime state. Post-publication speech/runtime effects are handled under their owning lifecycle contract and do not roll back published state.

TrainingReconciliationCoordinator is not the fallback retry owner for ordinary queued writes. Any exceptional reconciliation path must preserve the newer runtime state and must not replay business effects.

## 5. Apply, Save as, Reload, and Startup

### 5.1 Apply

Apply changes the active task configuration immediately, including during an active training session. The operation validates/prepares the local draft and calculates the complete resulting state, including both applied cursors set to `0` and the resulting `phraseUid`.

Apply then:
1. Atomically publishes the complete candidate task/training state to AppContext. This is the runtime application boundary.
2. Creates an immutable persistence payload from that exact published transition and enqueues it in PersistenceCoordinator.
3. Completes the Apply business-command slot when the enqueue is accepted; it does not wait for SQLite, phrase preparation, TTS, or ASR.
4. Reports durable-save completion separately when PersistenceCoordinator confirms the SQLite transaction.

If the applied task is empty, `phraseUid` is `null`; otherwise `phraseUid` is the first UID, `itemUids[0]`, in the task's prepared composition order. Apply does not invoke the runtime scheduler to choose a different initial UID; runtime scheduler rules govern subsequent next-phrase selection. Include `reverseMode` only if it changes in that transition. No task snapshot is copied into TrainingController (ADR §§3.4, 4.1, 4.4, 5.1, 12).

A later persistence failure does not undo the applied runtime state or convert the business transition into an unpublished failure. PersistenceCoordinator retries the same immutable payload. If retries are exhausted, the application informs the user and enters fatal shutdown; it does not continue training in a degraded state.

Apply does not cancel or restart speech before publication. After publication, required TrainingController/SpeechOrchestrator actions proceed separately. Activating TaskEditor clears waiting training commands; an in-flight TTS may finish, but its chain must not start obsolete later stages. Late ASR events use ordinary routing/comparison behavior; Apply adds no special invalidation/filtering policy (ADR §§5.3–5.6).

### 5.2 Save as

Save as creates and persists a task from the prepared projection through the shared command/application path. The new task's cursors begin at `0`. The accepted selection policy remains `preserve-current`: retain the active selected task and `phraseUid`, and keep the current `reverseMode` unchanged. The newly created task is added to the runtime task list but is not activated by Save as. TaskEditor may select it in its local draft; a later Apply can activate it through the ordinary Apply workflow.

Save as follows the Stage 04 ordering: publish the updated task-list state to AppContext, then enqueue the immutable persistence payload. It does not coordinate a training transition because the active task, phrase, and direction remain unchanged. It uses the existing TrainingCommandQueue and PersistenceCoordinator; no separate persistence owner or command queue is introduced.

### 5.3 Reload

Reload discards the TaskEditor draft and reconstructs it from the latest AppContext runtime snapshot. It is read-only and does not Apply, persist, or change training state.

### 5.4 Startup activation

Initial startup hydration and an explicit external database refresh are distinct operations. Startup reads and normalizes SQLite before initializing AppContext. After restoring the active task and direction, startup resumes the saved training position by resolving `phraseUid` from the persisted cursor for that direction (`indf` for Forward, `indr` for Reverse) in the unchanged `itemUids` order. It does not reset the cursor to `0`, apply the Apply first-UID rule, or start a new runtime-scheduler scan. An empty task resolves to `phraseUid = null`.

A runtime refresh must be explicitly coordinated and must not silently replace a newer AppContext snapshot with an older persisted snapshot while queued writes remain pending.

### 5.5 Deletion and selection

TaskManager owns task deletion and selection operations, but replacement behavior when deleting the selected task or the last task is not settled here. Do not silently choose a fallback or publish a training transition without an explicit policy.

A deletion or selection change that alters persisted shared state follows the same Stage 04 sequence: calculate candidate, atomically publish AppContext, then enqueue its immutable persistence payload. Any operation that changes the active selection must coordinate the shared task/phrase state through the existing application and TrainingCommandQueue boundaries.

## 6. Cursor and direction contracts

### 6.1 Cursor transitions

`indf` and `indr` are independent positions in the published task state: forward training uses `indf`, reverse training uses `indr`. `itemUids` is not reversed or reordered to implement reverse direction. Direction selects the applicable cursor and phrase transformation occurs in the training/presentation path.

A cursor transition follows this order:

1. Calculate the candidate cursor and resulting phrase selection from the latest AppContext snapshot without mutating that snapshot in place.
2. Atomically publish the candidate cursor and corresponding `phraseUid`/training state to AppContext.
3. Capture an immutable persistence payload for the cursor transition and enqueue it in PersistenceCoordinator.
4. Complete the business command after payload acceptance; do not await SQLite in the TrainingCommandQueue slot.
5. TrainingController and UI consumers observe the single published AppContext state.

The transition becomes current in the running process at AppContext publication. SQLite completion later establishes durability.

If SQLite persistence fails after publication, keep the published cursor/phrase as the current runtime state. Retry the immutable payload only when the storage adapter positively confirms `not-committed`; an `unknown` outcome is immediately fatal and must not be retried. Do not compensate by reverting the cursor or republishing the prior phrase. Exhausting retries for confirmed non-commits is also fatal; training must not continue normally.

Cancellation before AppContext publication may abort the candidate. Once published and queued, the persistence payload must remain in FIFO and cannot be cancelled merely because the originating component unmounted or the trainer page changed.

Manual Next advances through TrainingController and the shared business FIFO. The active phrase changes at AppContext publication. TaskManager owns task cursor semantics and task operations; it does not select or publish a separate controller-owned runtime phrase identity. No second navigation queue, mutex, or cursor store is added.

### 6.2 Training direction

SetTrainingDirectionUseCase is the only application-level path that changes `reverseMode`. The operation selects the phrase using the requested direction's independent cursor from the current AppContext snapshot, then atomically publishes `reverseMode` and the resulting `phraseUid` together in AppContext. It then enqueues the immutable task/settings persistence payload in PersistenceCoordinator.

The new direction becomes active at AppContext publication; persistence completion is a separate durability milestone. A later persistence failure does not reinstate the old direction. PersistenceCoordinator retries the payload and enters fatal shutdown if retries are exhausted.

An active speech operation is cancelled when direction changes. After AppContext publication, start a new speech operation for the newly selected phrase when the existing lifecycle/readiness conditions require it. If training is inactive, changing direction does not start speech.

## 7. Matched operation contract

For an ASR-originated matched intent, preserve the identity from the actual event (`engineId + sessionId + sessionRole`) and capture the compared `phraseUid` immediately before comparison. Pass that captured UID and same event identity into the application operation; do not reread the active UID after comparison. No separate native event ID is required. This is contextual intent information, not a durable idempotency key (ADR §8.1).

A matched operation publishes its complete resulting runtime state (including the updated phrase scheduling record, cursor, and selected next `phraseUid` or `null`) atomically to AppContext before its persistence transaction is attempted. It then enqueues one immutable payload containing exactly these persistent effects:

1. Current phrase scheduling-state update (only the applicable Difficulty/MSS/timestamp/interval fields).
2. One immutable `mssHistory` record for the completed answer.
3. The corresponding task cursor/state transition.
4. The same immutable full `AppSettings` snapshot used for this Matched calculation, including its settings persistence payload.

These effects are committed together in one SQLite transaction. The transaction does not update the removed legacy statistics columns or old `result` table. ErrorItems is excluded from the transaction and target matched flow. The `Can't Remember` matched path must not update it. A matched operation must not call a standalone cursor persistence operation as a separate write.

If the transaction is confirmed `not-committed`, AppContext remains on the already-published runtime state and PersistenceCoordinator may retry the same immutable payload. If the transaction outcome is `unknown`, enter fatal state immediately and do not retry: the transaction may already have inserted the `mssHistory` row, and repeating it could create a duplicate. In either case, never rerun comparison, matched business logic, state publication, or speech effects. Exhausting retries for confirmed non-commits also invokes fatal shutdown. Do not add a receipt table, `matched_operation`, `operationId`, receipt/historical lookup, identity uniqueness constraints, or another matched-event deduplication mechanism. Do not alter the accepted repeated-token comparison behavior to add deduplication (ADR §§8.3–8.4 and §8.6).

Once an accepted matched intent is executing, navigating to TaskEditor does not cancel its persistence obligation. After leaving the trainer, suppress trainer-only continuation effects, but do not undo the already-published runtime state or discard its immutable payload. A stale TaskEditor draft must not silently overwrite a newer published revision (ADR §8.6).

## 8. ErrorItems boundary

ErrorItems is excluded from the target Task/Training architecture and from matched processing. The new architecture is not required to preserve, support, synchronize, migrate, or update it. Any remaining standalone legacy code or persisted entry is outside the target TaskManager/TrainingController responsibilities and does not expand the matched contract.

Remaining legacy ErrorItems code may be removed in a separate cleanup. Its temporary presence does not make it a target requirement or authorize new compatibility behavior. Neither ordinary matched results nor `Can't Remember` may update ErrorItems, and ErrorItems is never a fourth matched transaction effect (ADR §9).

## 9. Persistence, external replacement, and reconciliation

TaskManager owns task-specific business operations and prepares the task-state changes that are published to AppContext. PersistenceCoordinator owns their asynchronous durable writes through the existing persistence/storage boundary and persisted format. Phrase scheduling-state and `mssHistory` persistence remain part of the matched transaction payload under §7. This contract defines the target `phrases` schema and the v2→v3 table-rebuild migration in ADR §13 and Stage 05.3.1. The actual SQLite migration remains a separately bounded implementation step; no unrelated schema or Cloud Sync protocol migration is implied.

External task-state replacement, including cloud restore, must enter the same shared business-command queue, calculate a candidate using the applicable product policy, publish its normalized runtime snapshot to AppContext, and enqueue its immutable persistence payload. TaskManager does not perform network calls. The exact cloud replacement behavior for selected task, cursors, and active phrase remains an open policy question; Stage 04 does not change those Stage 03 product semantics or authorize a new merge/version protocol.

Generic settings operations remain available for unrelated preferences, but they must not become a parallel task-state owner or overwrite a newer published AppContext state. Their persistence must preserve unrelated preference behavior while respecting the Stage 04 publication/enqueue boundary for any shared business state they change.

TrainingReconciliationCoordinator handles only separately defined reconciliation paths. It is not used as ordinary persistence retry. No recovery path may restore an older SQLite snapshot over a newer published AppContext snapshot or repeat business effects.

## 10. Migration and implementation conformance

This contract defines the destination, not a statement that every requirement is already implemented. Implementation may proceed incrementally, but temporary compatibility code must not establish a competing owner or weaken a normative behavior.

Conformance requires that:

- AppContext remains the one current runtime task/training state store; its published snapshot is distinct from durable-save status.
- TaskManager owns task identity, task revision, task operations and cursor semantics; AppContext carries both the task state and the immutable `PhraseSchedulingSnapshot` with its separate runtime `phraseSchedulingRevision`. The two revisions have independent semantics: task-only transitions change TaskManager `revision`, scheduling-projection changes increment `phraseSchedulingRevision` once per atomic publication, and a publication changing both updates both independently. TrainingController owns training navigation/lifecycle; PersistenceCoordinator owns asynchronous durable-write FIFO/retries. None retains a duplicate authoritative task/training state.
- TaskEditor drafts remain local and confirmed/published runtime changes go through application contracts.
- Conflicting business changes use the one TrainingCommandQueue; durable writes use the one PersistenceCoordinator; no second queue is introduced.
- Every persisted shared business-state transition publishes its complete candidate to AppContext before enqueueing an immutable payload.
- A business-command slot ends after atomic publication and payload acceptance, not after SQLite commit.
- A persistence failure does not roll AppContext back. Retry the same payload only after a positively confirmed non-commit; an unknown transaction outcome is immediately fatal and is never retried. Retry exhaustion for confirmed non-commits is also fatal.
- Apply, Save as, Reload, deletion, Next, direction changes, matched processing, activation, and separately defined recovery follow the boundaries above and ADR §§5–12.
- The matched transaction contains the phrase scheduling-state update, one `mssHistory` row, task cursor/state effects, and the same immutable full `AppSettings` snapshot used for calculation; it excludes legacy phrase statistics, the old `result` table, and ErrorItems; no receipt/operation ID/deduplication path is added.
- No code path treats legacy ErrorItems as a matched or target Task/Training responsibility.

Implementation status and actual callers must be verified against current GitHub source and reported in the relevant Stage 5.6 audit, not inferred from this target contract.

## 11. Open decisions

The ADR-resolved matched transaction scope, ErrorItems matched exclusion, repeated recognition behavior, and rejection of receipt/operation-ID deduplication are not open questions.

The following decisions remain unresolved unless separately recorded:

- Replacement selection when deleting the selected task or the last task.
- Task identity and duplicate-name handling, including whether any persisted identity change is warranted.
- Cloud/external task replacement behavior for selection, cursors, and active phrase.
- Validation/normalization policy for imported task data and cursor bounds beyond requirements explicitly established in the ADR.
- Concrete persistence payload/type design, retry count/backoff, queue capacity, UI notification, and platform-specific fatal-shutdown mechanism. These are implementation details Stage 04 leaves open; they must not change the accepted ownership/order/failure semantics.

Resolve these details explicitly before a change depends on one of these policies. Do not introduce a schema or protocol to settle them implicitly.

## 12. Verification criteria

For implementation stages, verify the relevant criteria with focused tests and repository-wide call-site checks:

- AppContext publication is atomic and provides isolated snapshots; mutable consumer references cannot mutate the stored state.
- Apply publishes its complete candidate state and accepts its immutable payload before the business command completes; SQLite failure does not roll back AppContext.
- Save as preserves the active selected task and phrase, leaves direction unchanged, and publishes the new task-list state before enqueueing its payload.
- Reload is read-only over the latest AppContext runtime snapshot; startup hydration remains SQLite read/normalize followed by AppContext initialization.
- Cursor success, cancellation-before-publication, persistence retry, FIFO ordering, and phrase selection obey §§5–6 and ADR §6.
- Direction publication updates `reverseMode` and `phraseUid` atomically before its persistence payload is enqueued.
- Matched runtime publication precedes persistence; SQLite persistence is one atomic transaction with the phrase scheduling-state update, one `mssHistory` row, task cursor/state effects, and the same immutable full `AppSettings` snapshot used for calculation; only positively confirmed non-commits may retry the same payload; unknown outcomes are immediately fatal and never retried; legacy statistics, old `result`, ErrorItems, and receipt/operation ID/dedup paths are excluded.
- Accepted matched work and its persistence payload survive TaskEditor navigation; trainer-only continuation is suppressed after leaving the trainer.
- TrainingCommandQueue and PersistenceCoordinator each have one owner and distinct responsibilities; reconciliation does not become a second persistence retry queue.
- External replacement and generic settings changes do not bypass the shared task-state owner or overwrite a newer AppContext snapshot.
- Legacy ErrorItems compatibility remains outside target Task/Training behavior and does not enter matched processing.

## 13. Related documents

- [`ArchitectureDecisionRecord.md`](ArchitectureDecisionRecord.md) — authoritative decisions and constraints, including Stage 04 §12.
- [`Stage5.6LegacyTaskStateCleanupAudit.md`](Stage5.6LegacyTaskStateCleanupAudit.md) — historical factual implementation snapshot; subordinate to the ADR and this contract.
- `TaskTrainingArchitectureDesign.md`, `TaskTrainingImplementationAudit.md`, `Stage5TrainingControllerAudit.md`, `ApplyRecoveryHandoffDesign.md`, and `MatchedOperationReceiptDesign.md` — earlier designs/audits. Treat implementation statements as historical where they conflict with current GitHub source; treat proposals as superseded where they conflict with the ADR. The matched receipt proposal is rejected and is not implementation guidance.


## 13. Phrase scheduling projection and schema decision

Stage 05.3.1 adds the immutable `PhraseSchedulingSnapshot` to the shared AppContext read view. It contains only scheduling state for all phrases: `uid`, `topic`, `dfcltF/R`, nullable `mssF/R`, `tsf/tsr`, and `intf/intr`. Phrase content (`q`, `a`, `variants`) remains outside this projection. UI `SpItem` values are not a business source for scheduler/MSS inputs.

Task revision tracks task transitions only. Each atomic change to the scheduling projection (including additions and removals) increments phraseSchedulingRevision once, independently of task revision. Preview captures phraseSchedulingRevision. Any scheduling revision change marks it stale. Inside the command FIFO, Apply compares that revision before publication and retains the task revision guard. On mismatch it returns `stale-preview` without publication or enqueue. TaskEditor rebuilds from current AppContext, preserves the draft, displays the revised membership and requires another explicit Apply.

TaskManager continues to own task identity, `itemUids`,  and cursor semantics. Pure scheduling policy evaluates an explicit candidate set and immutable scheduling snapshot and returns a selection result; it does not read SQLite or mutate cursor state. The coordinating application/controller obtains the result and requests the corresponding TaskManager cursor transition.

The target `phrases` table retains: `uid`, `topic`, `q`, `a`, `variants`, `dfcltF`, `dfcltR`, `mssF`, `mssR`, `tsf`, `tsr`, `intf`, and `intr`. It physically removes: `cntf`, `cntr`, `df`, `dr`, `dwf`, `dwr`, `correctf`, `correctr`, `streakf`, and `streakr`. The old `result` table is not restored; `mssHistory` is the only history for completed answers.

At the current Stage 05.3.1 baseline, the schema is version 2. A versioned v2→v3 migration must rebuild `phrases` transactionally while preserving every retained value/UID and all rows, including nullable and fractional MSS, and omitting the ten legacy columns. Existing migrations are not edited; `mssHistory` is preserved. Cloud Sync remains disabled until the local MSS refactor is complete.

Manual Next scans all itemUids with the runtime scheduler, including the current UID. TaskManager sets the selected index. On no-eligible, notify and stay in training without changing task, cursor or phraseUid. Only post-Matched no-eligible clears phraseUid while retaining cursor and membership and saving the answer. Apply resets both cursors and uses the first UID. Startup restores the active cursor. Direction change uses the target cursor. None of these three scans the scheduler.
