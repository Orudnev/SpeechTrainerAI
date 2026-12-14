# Task and Training Implementation Audit

## 1. Executive Summary

The current implementation is a set of React components and shared settings/database helpers, rather than the target application architecture described in the audit request. There is no `TaskManager`, `TrainingController`, `ApplyTaskUseCase`, `SetTrainingDirectionUseCase`, `TrainingCommandQueue`, or `TrainingReconciliationCoordinator` in the source tree. `SpeechTrainerPhrase` coordinates ASR results, phrase state, persistence, cursor movement, and speech progression directly.

The most important confirmed risks are:

- **Critical — cursor can advance in memory after persistence failure.** `advanceTaskCursorIfActive()` reports persistence errors and then still calls `setTaskCursor()` (`src/helpers/getNextItemUid.ts:128-137`). A test explicitly locks in this behavior (`__tests__/taskCursorAdvance.test.ts`, test “persistence failure still advances…”).
- **Critical — matched result, phrase statistics, history, and task cursor are separate writes.** `saveResult()` updates `phrases` and inserts `result` using separate `executeSql` calls (`src/db/speechDb.ts:193-234`); `SpeechTrainerPhrase.handleMatched()` then mutates cursor and saves settings separately (`src/components/SpeechTrainerPhrase.tsx:423-503`). Failures can leave partial durable state or an in-memory cursor that differs from persisted state.
- **Major — state ownership and serialization are absent.** Mutable settings are read and written from helpers and UI; there is no global FIFO, command identity, reconciliation barrier, pending record, or recovery coordinator.
- **Major — Apply is a persisted TaskEditor preview operation, not an atomic training transition.** It does not cancel speech before writing, serialize rapid submissions, synchronize a controller, or restore a training snapshot on failure.
- **Major — reverse mode is written directly by Settings.** The existing page transition save does not coordinate that setting with active speech or cursor/phrase state.

Existing mechanisms to preserve include `SpeechOrchestrator.speakAndListen`, the ASR session registry and role routing, cancellation predicates in speech/command operations, and the cursor projection transaction helper. They provide useful lifecycle and persistence primitives, but they do not provide the complete target guarantees.

**ADR availability:** `ArchitectureDecisionRecord.md` is not present in the repository. This audit compares implementation against the explicit target decisions in the supplied task (including its stated target component ownership) and the available `TaskTrainingArchitectureDesign.md`. The ADR-specific details cannot be independently verified until that document is available. No attempt is made here to resolve potential disagreements within the ADR.

No source, test, schema, or architecture file was changed. No tests were run.

## 2. Current Architecture

### State and persistence

- Task definitions and the selected task are stored in the singleton `AppSettings` array in `src/db/settings.ts:19-92`; persistence serializes all settings into `appSettings.settings` (`src/db/settings.ts:272-298,301-338`). There is no task repository or task-specific manager.
- `getAppSettingValue()` returns the stored value directly after type normalization (`src/db/settings.ts:216-223`). For arrays and objects this is the same mutable reference. `getSelectedTask()` also returns a task object from that shared array (`src/db/settings.ts:225-233`).
- Training state is held in `SpeechTrainerPhrase` React state and refs: phrase index, phase, phrase rows, ASR presentation state, match latches, and activity/lifecycle flags (`src/components/SpeechTrainerPhrase.tsx:72 onward`). `phraseUid` is not a first-class controller-owned value; it is resolved from the selected task's `itemUids[cursor]` and the component's loaded phrase rows.
- `indf` and `indr` are embedded in each task object. The reverse flag is a separate global app setting. There is no immutable application snapshot or common revision.
- Phrase statistics and result history are in the `speechtrainer.db` database. `phrases` stores current statistics, and `result` is append-only history-like data with only `uid`, `tsf`, `tsr`, `mssf`, and `mssr` (`src/db/speechDb.ts:91-99,105-146`).

### Task creation and editing

`CreateTask()` in `src/helpers/getNextItemUid.ts:164-217` computes scheduled task items from phrase statistics and `Date.now()`. `TaskEditor` builds and holds a local preview, but initializes from global settings and commits task list plus selected name by mutating the settings singleton and calling `saveAppSettingsToDb()` (`src/components/TaskEditor.tsx:109-124,159-166,489-499`). Save As also changes the selected task before persisting (`src/components/TaskEditor.tsx:533-577`).

ErrorItems is partly hidden inside TaskEditor: task building reads ErrorItems UIDs from global settings (`src/components/TaskEditor.tsx:64-88`), while `addItemToErrorTask()` mutates that task list in place and saves the settings snapshot (`src/components/TaskEditor.tsx:266-280`). `SpeechTrainerPhrase` imports that function from the UI module, creating an undesirable UI-to-UI/domain dependency (`src/components/SpeechTrainerPhrase.tsx:63`).

### Speech coordination

`speakAndListen()` lives in `src/speech/flow/speechOrchestrator.ts:10-31`. It stops ASR, checks cancellation, prepares the engine/audio capture, speaks through `TtsCoordinator`, checks cancellation again, and starts an ASR session. `SpeechTrainerPhrase` calls it in the training loop (`src/components/SpeechTrainerPhrase.tsx`, loop around lines 379-399) and UI actions; `TrainerActions` uses it as the default repeat action (`src/speech/actions/TrainerActions.ts:1-5,37-47`).

ASR sessions carry `engineId`, `sessionId`, and `sessionRole`; `AsrService` checks generation around asynchronous session creation and registers active sessions (`src/speech/asr/AsrService.ts:34-52,131-165`). `SpeechTrainerPhrase` routes results by role and asks `AsrService` whether a session is active before passing training results to comparison (`src/components/SpeechTrainerPhrase.tsx`, subscription around lines 300-328; `src/components/trainingAsrResultHandler.ts`). This lifecycle/session protection is valuable and should be retained. There is no matched operation generation tied to a command queue or durable receipt.

## 3. Implementation Compared with Target Decisions

| Target decision stated in the task | Status | Evidence / assessment |
|---|---|---|
| Task and training state have explicit application owners | **Absent** | No `TaskManager` or `TrainingController` modules/classes found. State is in `AppSettings` and `SpeechTrainerPhrase`. |
| Apply validates, cancels speech, persists, then activates/synchronizes as one command | **Absent** | TaskEditor persists the preview directly. No Apply use case, cancellation boundary, controller sync, or recovery snapshot. |
| Cursor transition is committed only after successful persistence | **Violated** | `advanceTaskCursorIfActive()` advances after a caught persistence error. Matched uses a different direct mutation path that advances before saving settings. |
| Direction changes are an application command coordinated with training state | **Absent** | Settings directly changes `reverseMode`; persistence is deferred to page exit. |
| Matched operation has atomic persistence and durable idempotency | **Absent** | No operation ID/receipt/unique key. Phrase update, result insert, task cursor/settings writes are independent. |
| One FIFO for state-changing commands | **Absent** | No training command queue. Local React refs only suppress a subset of duplicate callbacks and transitions. |
| FIFO ownership is separate from pending reconciliation/retry ownership | **Absent** | Neither component exists; there is no pending reconciliation or retry flow. |
| ErrorItems remains compatible while result-counting ownership is refactored | **Partial** | Existing task format and ErrorItems behavior exist, but matched calls a TaskEditor export and ignores its promise. |
| Existing speech/ASR lifecycle mechanisms are retained | **Implemented in part** | `SpeechOrchestrator`, `AsrService`, `AsrSessionRegistry`, and role routing exist and are covered by focused tests. |

## 4. Critical Discrepancies

### C1. Cursor advances after failed persistence

- **Files/functions:** `src/helpers/getNextItemUid.ts`, `advanceTaskCursorIfActive()` lines 112-137 and `setTaskCursor()` lines 105-110.
- **Actual behavior:** On a thrown save error, the helper calls `onPersistenceError()` but does not return. Unless cancellation is separately signaled, it mutates the selected task cursor in memory and returns the task as advanced.
- **Target:** A cursor transition is successful only after persistence succeeds; an error must leave cursor and confirmed training phrase unchanged.
- **Consequence:** UI can move to a new phrase while the durable settings cursor remains old. Reload/restart can repeat a phrase or restore a different phrase than the one displayed. A callback that itself throws also escapes, but the ordinary logger callback used by the trainer does not.
- **Evidence in tests:** `__tests__/taskCursorAdvance.test.ts` explicitly expects advancement after save failure. This test must change with the implementation; it currently characterizes behavior contrary to the target invariant.

### C2. Matched persistence is not atomic and has no durable deduplication

- **Files/functions:** `src/components/SpeechTrainerPhrase.tsx`, `handleMatched()` lines 423-510; `src/db/speechDb.ts`, `saveResult()` lines 193-235; cursor helper `getItemUid()` lines 230-255.
- **Actual behavior:** `saveResult()` first updates `phrases`, then separately inserts a `result` row. After it returns, matched handling updates React phrase state, may call the ErrorItems helper without awaiting it, increments the task cursor in-place through `getItemUid('next')`, then separately calls full settings persistence and swallows its error. Cursor mutation precedes its persistence attempt.
- **Target:** A matched result is one accepted, idempotent state transition. Result/history, phrase statistics, task cursor, and the required ErrorItems change must share the agreed atomic boundary. Duplicate delivery must not repeat effects.
- **Consequence:** Failure between the two `saveResult()` statements can leave phrase statistics updated without history (or vice versa if ordering changes); settings failure leaves cursor advanced only in memory; ErrorItems can race or fail independently. A process interruption between steps leaves partial state. No durable key exists to distinguish a replay from a new match.
- **Duplicate defenses actually present:** `handlingMatchRef` blocks overlapping handling in the mounted component (`SpeechTrainerPhrase.tsx:431-440`); current-session checks and ASR role routing reject some stale/non-training callbacks. These are process-local/session guards, not durable idempotency. The latch is reset in `finally`, so it is not a receipt for later redelivery.

### C3. Legacy manual Next violates the cursor failure invariant

- **Files/functions:** `src/components/SpeechTrainerPhrase.tsx`, `handleNextPhrasePress()` lines 571-604; `src/helpers/getNextItemUid.ts`, `advanceTaskCursorIfActive()` lines 112-137.
- **Actual behavior:** Next awaits the helper, whose save error is reported but treated as a successful transition. The component then resolves the next phrase and sets `phraseIndex`.
- **Target:** Do not confirm the transition to TrainingController/UI until persistence succeeds.
- **Consequence:** This is a user-visible instance of C1 and allows phrase and persisted cursor to diverge. Existing unit test codifies this legacy outcome.

## 5. Major and Minor Discrepancies

### Major

1. **No explicit state owners or queue.** `src/db/settings.ts:216-238` exposes read/write access to the global settings array. Callers mutate shared objects, and no serial admission order exists for Apply, Next, direction, matched, task edits, or cloud replacement. Concurrent asynchronous writes can use stale snapshots and overwrite each other.
2. **TaskEditor Apply is not a training Apply transaction.** `src/components/TaskEditor.tsx:489-499` writes task data directly. It neither stops a running speech operation nor synchronizes a controller. Save As changes selected task and persists at lines 533-577. Rapid Apply taps start independent async save paths; there is no queue, lock, sequence, or stale revision check. The trainer resynchronizes mainly on page/direction effects, not on a committed application event.
3. **Settings snapshot writes have different guarantees.** `saveAppSettingsToDb()` deletes then inserts outside a transaction (`src/db/settings.ts:327-338`). The task cursor path uses a transaction (`writeSettingsSnapshot`, lines 340-378), but general task edits, reverse mode and cloud settings use the non-transactional full snapshot helper. A failed insert after delete can leave no settings row.
4. **Reverse mode is not coordinated with speech or cursor.** `src/components/Settings.tsx:94-102` mutates the setting immediately. `App.tsx:54-68` only saves settings when leaving Settings. There is no cancellation/commit/restart command. The trainer derives engine/direction from global settings and resynchronizes after page/direction rerenders (`SpeechTrainerPhrase.tsx` around lines 94-120, 240-248); this is not an atomic transition and may use state captured by a running asynchronous step.
5. **Cloud replacement bypasses state coordination.** `synchCloudToLocal()` updates phrase rows, calls `applyAppSettingsPayload()` (in-memory replacement), then saves settings (`src/debug/debugCommands.ts:64-78`). `syncPhrasesRows()` writes rows one by one (`src/db/speechDb.ts:240 onward`). There is no queue admission, transaction spanning rows/settings, event to invalidate local component caches, or defined active phrase/cursor reconciliation.
6. **ErrorItems crosses UI ownership and is not part of matched commit.** `SpeechTrainerPhrase` imports `addItemToErrorTask` from `TaskEditor`; it mutates the global task list and writes settings separately. Its returned Promise is not awaited (`SpeechTrainerPhrase.tsx:468-470`). ErrorItems is added only on the `resetStreakOnError` branch; the current boolean/policy is implicitly represented by a callback argument, not frozen as part of an admitted operation.
7. **No recovery barrier or unknown-commit recovery.** There is no accepted command ID, barrier, pending record, status subscription, retry owner, or read-after-ambiguous-commit protocol. Errors are generally logged/caught; subsequent state-changing work can proceed without knowing whether earlier independent writes committed.

### Minor / technical debt

- `getItemUid('next')` is a state-changing helper despite its name: it directly mutates `indf`/`indr`, then reassigns the same task list (`src/helpers/getNextItemUid.ts:230-255`). `getNextTaskCursor()` and `projectTaskCursor()` are pure alternatives already present and should be retained as building blocks.
- `CreateTask()` embeds `Date.now()` (`src/helpers/getNextItemUid.ts:164-171`), limiting deterministic reproduction and testing.
- TaskEditor has local draft-like state, but its loading path passes mutable objects returned from global settings (`src/components/TaskEditor.tsx:109-124`). No deep-copy boundary prevents accidental mutation of source task objects.
- `Score` reads global active task and direction directly (`src/components/Score.tsx:28-65`); Settings, ASR engine selection, statistics and debug utilities also read global settings. There is no subscription contract for a future owner.
- `App.tsx` has page-level persistence and startup wiring, but is not a composition root for application services; it initializes ASR and registers debug API only (`App.tsx:34-43`).

## 6. Dependency Map

| Concern | Current readers | Current writers / initiators | Persistence / side effects |
|---|---|---|---|
| Task state (`taskList`, selected task) | TaskEditor, SpeechTrainerPhrase helpers, Score, settings helpers, debug commands | TaskEditor, `getItemUid('next')`, `addItemToErrorTask`, cloud payload application, debug setters | `saveAppSettingsToDb`; cursor helper transaction |
| Training state (`phraseIndex`, phase, current phrase) | SpeechTrainerPhrase and its callbacks; TrainerActions reads current question through closures | SpeechTrainerPhrase effects, `handleMatched`, manual Next, page lifecycle | React local state only; phrase stats persisted separately |
| Cursor | `getItemUid('current')`, Score, SpeechTrainerPhrase | `getItemUid('next')`, `advanceTaskCursorIfActive`, TaskEditor reset/selection/preview calculations, cloud replacement | full settings snapshot or cursor projection transaction |
| Direction | Settings, SpeechTrainerPhrase, AsrService engine selector, Score, TaskEditor | Settings switch; cloud replacement/debug payload | save on page exit or explicit full settings save |
| Speech operations | SpeechTrainerPhrase, TrainerActions, command session services | Trainer loop, repeat/Next actions, lifecycle effects | SpeechOrchestrator → TTS and AsrService; stop calls from component/service |
| Phrase result/history | Score/statistics and phrase loader | SpeechTrainerPhrase matched callback | `saveResult()` in `speechDb.ts`, split SQL statements |
| React components with business logic | — | `TaskEditor` builds/persists tasks; `SpeechTrainerPhrase` matches, persists results, advances cursor, coordinates speech; `Settings` writes direction | Global singleton helpers and direct DB functions |

There is **no direct `TaskManager` ↔ `TrainingController` cycle**, because neither exists. The concrete coupling to unwind is `SpeechTrainerPhrase → TaskEditor.addItemToErrorTask`; both are UI modules, and trainer behavior depends on importing the editor module. `TaskEditor` also depends on shared settings and task-building helpers. `AsrService → settings.getAppSettingValue('reverseMode')` means engine selection is coupled to global mutable settings. These are dependency direction issues rather than a confirmed two-module import cycle.

Recommended target direction from the task: React → use cases/application services; TaskManager → task repository/domain helpers; TrainingController → injected Next/matched ports; speech orchestration remains in `SpeechOrchestrator`; coordinator → registered adapter → controller; repository owns persistence. The current implementation does not yet have these boundaries.

## 7. Cursor Persistence Analysis

| Operation | Initiator / calculation | Persistence and memory order | Cancellation / failure behavior | Audit result |
|---|---|---|---|---|
| `getItemUid('current')` | SpeechTrainerPhrase / Score reads selected task | No write | None | Read reflects shared mutable settings object. |
| `getItemUid('next')` | Matched callback; calculates `getNextTaskCursor()` | Mutates selected task first (`getNextItemUid.ts:240-254`); caller later calls `saveAppSettingsToDb()` | No cancellation or rollback; caller logs and suppresses save failure | **Critical:** transition is considered applied before persistence. |
| `advanceTaskCursorIfActive()` | Manual Next; calculates next cursor and projected list (`getNextItemUid.ts:112-127`) | Persists projection, then mutates memory on reported success (`128-137`) | Checks cancellation before/during/after save. But caught persistence errors fall through to memory mutation unless cancellation is true | **Critical:** explicit failure path violates target. |
| `saveTaskCursorProjectionToDb()` | Called by manual Next | One `appSettings` DELETE/INSERT transaction via `writeSettingsSnapshot()` (`settings.ts:340-378,380-401`) | Aborts with a failing SQL on detected cancellation; if cancellation races native commit, attempts a second transaction to restore a previously copied task list | Useful primitive, but recovery write can itself fail and the caller helper currently advances after a thrown error. No queue prevents a stale full-settings snapshot overwriting concurrent writes. |
| TaskEditor reset/rebuild | Task selection/preview and Apply | Local task state first; writes full settings on Apply/Save As (`TaskEditor.tsx:440-463,489-499,533-577`) | No signal or transaction at the component boundary; catches/logs errors | Cursor values may be reset in a preview and then persisted without a training transition. |
| Cloud settings replacement | Settings UI → debug cloud helper | Applies in-memory settings, then saves full settings (`debugCommands.ts:64-78`) | No task/cursor coordinator; DB row sync and settings save are separate | Can replace cursors while the trainer holds loaded items/index. |

`projectTaskCursor()` and `getNextTaskCursor()` are pure projection/calculation helpers (`src/helpers/getNextItemUid.ts:87-103`). Preserve them; remove or constrain call sites that mutate through `getItemUid('next')` after the new command boundary exists.

**Invariant verdict: not satisfied.** The manual Next path has a test for rollback on cancellation and a test for successful persistence, but it also has a test that explicitly expects advancement after persistence failure. The matched path mutates memory before persistence. Neither path can currently serve as the target contract.

## 8. Matched and Idempotency Analysis

1. ASR result is emitted with engine/session/role identity; `SpeechTrainerPhrase` routes by role and checks the session is active through `handleTrainingAsrResult` (`src/components/SpeechTrainerPhrase.tsx` around lines 300-328; `src/components/trainingAsrResultHandler.ts`).
2. The component places the text in React state. A `SpeechCompareEngine` is run in an effect; when comparison reports phrase matched, it calls `handleMatched()` (`SpeechTrainerPhrase.tsx` around lines 330-376).
3. `handleMatched()` checks current `rawItem`, `phase === 'listening'`, and component-local `handlingMatchRef`; it sets the latch and stops ASR (`423-444`). It calculates the result patch, then calls `saveResult()` (`446-455`).
4. After that independent DB operation, it patches local phrase rows, optionally calls ErrorItems, increments cursor using `getItemUid('next')`, persists settings separately, then changes phrase index (`457-503`).

Findings:

- Stable matched `operationId`: **No.** ASR event identity exists, but no command ID is allocated and no identifier links a retry to an accepted operation.
- Atomic DB transaction: **No.** Phrase UPDATE and result INSERT are separate `db.executeSql` calls; cursor/settings and ErrorItems happen later and separately.
- Durable idempotency/receipt: **No.** `result` has no operation/session identity or unique receipt constraint (`speechDb.ts:138-146`). A duplicate result can append another history row and reapply statistics.
- In-memory duplicate defense: **Partial.** `handlingMatchRef` suppresses concurrent calls while one callback is executing; phase and active ASR session checks reject some repeats/stale results. None protects across process restart or a later re-delivery after the latch resets.
- Cancellation: **Partial.** ASR stop and session lifecycle checks exist, but matched persistence has no AbortSignal/transaction cancellation protocol. Stopping ASR does not roll back a result write already started.
- ErrorItems: `resetStreakOnError` triggers an unawaited task-list mutation; it is not atomically coupled to the matched result and cursor. Do not expand this subsystem in the audit phase.
- Result-accounting schema: no design proposal is made here, as requested. The eventual operation receipt/result schema is intentionally left to the later result-counting refactor.

## 9. FIFO and Reconciliation

There is no training/application FIFO or command sequence. Concurrency is mitigated locally: `handlingMatchRef` gates matched callbacks; `nextPhraseTransitionRef` gates repeated manual Next; TTS coordinator serializes utterances; `AsrService` serializes session lifecycle per role. These do not serialize settings/task writes with matched or cursor writes.

There is no persistence-ambiguity lookup protocol, barrier, `PendingReconciliation`, adapter, or retry API. After an error, callers either log/catch it, rethrow from `handleMatched`, or continue after cursor failure. Other state-changing commands can run immediately. Target ownership must remain split as requested: `TrainingCommandQueue` owns FIFO/barrier; `TrainingReconciliationCoordinator` owns pending snapshot/retry. Neither responsibility should be added to `SpeechOrchestrator`, and the two target owners should not be collapsed.

## 10. Test Coverage Analysis

| Area | Existing coverage | Missing / contrary coverage |
|---|---|---|
| Task builder / selection | `getNextItemUid.*`, `phraseSelection.test.ts`, `learningScenario.test.ts` exercise scheduling, limits, dynamic growth and selection helpers. | No TaskManager repository/ownership, immutable snapshot, draft-vs-active, persistence failure, or rapid Apply tests. Builder's implicit clock is not independently injected. |
| Cursor persistence | `taskCursorAdvance.test.ts` covers pre-cancel, cancellation during persistence, success, wrap, missing phrase, duplicate concurrent call, reverse cursor; `settingsTaskCursorPersistence.test.ts` covers transaction callback cancellation and a native commit race restoration attempt. | **Contrary test:** persistence failure still advances. No integrated assertion that UI phrase index remains unchanged after a failed DB write, no concurrent writer/stale snapshot test, and no queue ordering. |
| Matched | `trainingAsrResultHandler.test.ts` verifies role routing and partial variant normalization. | No matched callback integration test, transaction/rollback, duplicate ASR delivery, stale event after Apply, old operation replay, cancellation, ErrorItems atomicity, or ambiguous commit recovery. |
| Speech | `speechOrchestrator.test.ts` verifies stop → prepare → capture → TTS → ASR and cancellation during TTS; `AsrServiceLifecycle`, `AsrSessionRegistry`, and `AsrEventRouter` tests cover session lifecycle/identity/routing. | No end-to-end late result against an old phrase generation combined with cursor/Apply; do not replace existing ASR lifecycle tests/mechanisms. |
| Trainer actions | `TrainerActions.test.ts` verifies stable callback delegation, inactive/cancel behavior, repeat and sound promise behavior. | These tests do not establish command ordering or cursor durability. |
| Apply / direction / reconciliation | No matching dedicated use-case/controller tests found because those modules do not exist. | Requires new failure ordering, rollback/recovery, fast repeated Apply, reverse toggle while speaking, sync pending/retry, and queue barrier tests. |
| External writes | No tests found for cloud replacement coordinated with task/training state. | Add tests for invalidation/reconciliation, failure midway through cloud replacement, stale component cache, and preservation of unrelated settings once design exists. |

Tests are not modified or executed in this audit.

## 11. Recommended Implementation Sequence

Each stage should preserve a working application. Keep the existing speech orchestrator and ASR lifecycle as infrastructure. Do not implement durable matched result accounting until its dedicated schema/design decision is available.

| Stage | Goal and files | Contract / dependency | Regression risks and required tests | Completion criteria |
|---|---|---|---|---|
| 0. Confirm decision baseline | Add/identify `ArchitectureDecisionRecord.md`; reconcile its actual text with the supplied target summary. No code changes. | Prerequisite for claiming exact ADR conformance. | Risk: implementing an assumed contract. Review target decisions and document any internal ADR contradictions separately. | ADR text is available and its applicable decision IDs/sections are known. |
| 1. Characterize existing boundaries | Tests only initially: `taskCursorAdvance.test.ts`, `settingsTaskCursorPersistence.test.ts`, speech and component tests. | No runtime contract change. | Make failure-order and lifecycle cases explicit; note the legacy cursor-failure expectation as behavior to change later. | Baseline scenarios reproducible, existing ASR lifecycle guarantees captured. |
| 2. Correct cursor failure semantics | `src/helpers/getNextItemUid.ts`, `src/components/SpeechTrainerPhrase.tsx`, `__tests__/taskCursorAdvance.test.ts`. | After stage 1. Keep projection persistence API initially. | Manual Next/matched legacy paths may have different behavior; ensure failed writes never move phrase/cursor and preserve wrap/cancel behavior. | All cursor transitions report failure and retain both old in-memory cursor and phrase on storage failure. |
| 3. Isolate immutable task access and persistence boundary | `src/db/settings.ts`, `src/helpers/getNextItemUid.ts`, `src/components/TaskEditor.tsx`, `Score.tsx`, tests. | After cursor behavior is explicit. | Copy-vs-reference behavior, old JSON compatibility, full-settings overwrite, preview/save semantics. | Callers cannot mutate shared task state via getters; existing persisted settings remain compatible; regression tests cover copy isolation and settings write failure. |
| 4. Introduce TaskManager/repository incrementally | New task application modules plus `settings.ts`, `TaskEditor.tsx`, debug/cloud entry points and `App.tsx`. | After repository contract and stage 3; route one operation at a time. | Draft isolation, Save As semantics, unrelated settings loss, cloud partial replacement. | Task reads/writes go through manager/repository; UI does not mutate global task fields directly; writes preserve unrelated settings. |
| 5. Establish TrainingController around existing speech services | New controller plus `SpeechTrainerPhrase.tsx`, `TrainerActions.ts`, tests. Keep `speakAndListen`, ASR roles/session registry. | After stable task/application snapshot reads. | Phrase index/UID mapping, React effect timing, cancellation cleanup, late callbacks. | Controller owns phrase/phase/generation state; components render/forward intents; ASR lifecycle tests remain valid. |
| 6. Implement Apply and direction commands separately | New `ApplyTaskUseCase`, then `SetTrainingDirectionUseCase`; `TaskEditor.tsx`, `Settings.tsx`, controller ports, repository. | After TaskManager and controller contracts. Do not combine the two large transitions. | Stop-before-persist order, rollback restoration, new ASR session, reverse cursor selection, rapid submissions. | Apply and direction each serialize, expose committed/pending outcomes, and recover according to ADR; tests cover fast repeated Apply and persistence failures. |
| 7. Add queue and separate reconciliation coordinator | `TrainingCommandQueue`, `TrainingReconciliationCoordinator`, adapter, composition root and affected use cases. | After individual command contracts are testable. | FIFO admission race, recovery-slot deadlock, commands accepted behind barrier, monotonic snapshots. | All state-changing operations share FIFO; queue owns only FIFO/barrier mechanics; coordinator alone owns pending/retry; retry resumes original order. |
| 8. Refactor matched result accounting | `SpeechTrainerPhrase`, result repository/service and tests; schema only after its separate approved design. | After queue/controller/reconciliation; schema contract must be settled first. | Historical statistics compatibility, duplicates, cancellation at transaction boundary, ambiguous commit, ErrorItems behavior. | Matched is one accepted command; durable dedupe and all required writes follow the separately agreed contract; no cursor/result partial outcome. |
| 9. Route external state changes and remove bypasses | `Settings.tsx`, `Score.tsx`, `debugCommands.ts`, cloud helper, generic settings APIs, `App.tsx`. | After owners and command APIs are stable. | Cloud replacement and active phrase/cursor policy, stale selectors, unrelated setting writes. | All task/direction/cursor replacements notify or reconcile through application boundary; `rg` finds no direct legacy writes. |

## 12. Risks and Questions Requiring a Decision

1. **ADR not in checkout.** Supply/identify the authoritative `ArchitectureDecisionRecord.md` before implementation, as the task says it is the primary source. In particular, exact transaction and matched result schema requirements cannot be inferred solely from the detailed design document.
2. **Matched transaction result schema is intentionally unresolved here.** The request explicitly defers the `matched_operation` structure to the later result-counting refactor. No alternative result-table extension or replacement schema is proposed in this audit.
3. **Save As semantics.** Current Save As selects the newly saved task immediately. Confirm whether that is product behavior to preserve or whether saving must be separate from applying/activating.
4. **Cloud replacement policy.** Decide whether cloud task replacement resets cursors/phrase like Apply or restores remote cursor values, and what happens if phrase rows and settings replacement partially fail.
5. **ErrorItems policy and compatibility.** Preserve current task identity/selection/storage and dedupe/order behavior until the result-counting refactor decides which behaviors remain. Current additions are asynchronous and unawaited from matched handling.
6. **Cursor projection cancellation compensation.** `saveTaskCursorProjectionToDb()` may issue a compensating full settings write if cancellation races native commit. A failure of this compensation must be handled without allowing the caller to treat the cursor as advanced.

### Final verification

- `ArchitectureDecisionRecord.md` is absent from the repository file list; this limitation is recorded above.
- This audit created only `TaskTrainingImplementationAudit.md`.
- No source code, tests, database schema/migrations, `TaskTrainingArchitectureDesign.md`, or other architecture document was changed.
- No tests were run.
