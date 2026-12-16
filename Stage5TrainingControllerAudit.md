# Stage 5 — TrainingController and SpeechTrainerPhrase Audit

**Audit basis:** repository `master` at `9660dcdad5bdb7bc53e2064821f783cf1e33ad49`. This report records current behavior and recommendations only. No production code, tests, or existing architecture documents were changed.

## 1. Executive Summary

The repository has completed a substantial part of the task/training migration: `App.tsx` composes an `AppContextStore`, `TaskManager`, `TrainingController`, `ApplyTaskUseCase`, and `MatchedOperationUseCase`; `TrainingCommandQueue` remains the shared FIFO; and matched persistence is delegated through the application use case and TaskManager.

`TrainingController` is currently a small navigation coordinator, not a controller of the full training lifecycle. Its public API is `prepareMatchedTransition()` and `nextPhrase()`. It has no startup/current-phrase resolution API and does not coordinate the direction setting. `SpeechTrainerPhrase` still resolves the initial/activation phrase from the legacy settings getter, owns the speech loop and most interactive state, and routes Next through a mutable callback ref.

The main Stage 5 gaps against the current ADR are:

- Confirmed task values are mirrored in both `AppContextStore` and the legacy settings singleton. The component, TaskEditor, and Score still read the settings copy, while TaskManager reads and publishes through AppContext.
- `phraseUid` is in AppContext for task transitions, but initial load and Trainer activation select the displayed phrase from the settings cursor through `getItemUid()`.
- Direction remains in the settings singleton; `SetTrainingDirectionUseCase` is not implemented, and AppContext does not include `reverseMode`.
- `nextPhraseHandlerRef` still routes the stable `TrainerActions` facade to the latest component callback, contrary to ADR §3.9.
- Forward/reverse next-cursor arithmetic is calculated in both `TrainingController.nextPhrase()` and `TaskManager.advanceCursor()`.

The current matched persistence ownership is sound: `SpeechTrainerPhrase` creates the intent and calls `MatchedOperationUseCase`; `TrainingController` validates/prepares its cursor transition; `TaskManager` persists the phrase result and cursor in the matched transaction and publishes the confirmed snapshot afterward. `SpeechOrchestrator` remains the correct owner for TTS/ASR sequencing and should stay outside `TrainingController`.

## 2. Verified Current Architecture

### Composition and state

- **Composition root:** `App()` constructs one `AppContextStore`, `TaskManager`, `ApplyTaskUseCase`, `TrainingController`, and `MatchedOperationUseCase`, then supplies them through `AppContext` ([App.tsx](App.tsx#L36-L55), [AppReactContext.ts](src/application/AppReactContext.ts#L9-L19)). `App` also loads the task snapshot through `runTaskTrainingCommand()`.
- **Confirmed task read model:** `AppContextStore` stores an immutable task list, selected task name, revision, command generation, and optional `phraseUid`; it publishes to subscribers synchronously ([AppContext.ts](src/application/AppContext.ts#L10-L59)). `TaskManager.getSnapshot()` reads this store.
- **Compatibility mirror:** `TaskSnapshotRepository.publish()` calls `publishConfirmedTaskSettings()`. `TaskManager.publish()` first publishes to that settings singleton and then publishes to AppContext ([TaskSnapshotRepository.ts](src/application/TaskSnapshotRepository.ts#L1-L18), [TaskManager.ts](src/application/TaskManager.ts#L45-L68), [settings.ts](src/db/settings.ts#L230-L270)). `getAppSettingValue()` returns a clone, but it still reads a second in-memory confirmed copy ([settings.ts](src/db/settings.ts#L333-L340)). This is a migration mirror, not yet the single-source arrangement required by the ADR.
- **Task operations and persistence:** `TaskManager` owns projection, Save As, delete, cursor advance, matched commit, and ErrorItems compatibility methods ([TaskManager.ts](src/application/TaskManager.ts#L70-L181)). `TaskSnapshotRepository` is an adapter over existing settings/SQLite operations, not a second queue.
- **Shared serialization:** application operations use the runtime passed from `runTaskTrainingCommand`; `App.handlePageChange()` clears pending training commands when navigating to TaskEditor ([App.tsx](App.tsx#L66-L85), [TrainingCommandQueue.ts](src/application/TrainingCommandQueue.ts#L1-L40), [settings.ts](src/db/settings.ts#L710-L725)).
- **Direction is outside AppContext:** `SharedTaskSnapshot` has no `reverseMode`. `Settings` calls `setTrainingReverseMode()`, which persists/publishes to the settings singleton; it does not call a direction use case or publish a direction-bearing AppContext snapshot ([Settings.tsx](src/components/Settings.tsx#L100-L112), [settings.ts](src/db/settings.ts#L488-L501)).

### Authority of the architecture documents

`ArchitectureDecisionRecord.md` is marked “Reconstructed draft — pending review and approval” in its header, but this audit follows the task instruction to treat its stated decisions as binding. `TaskTrainingImplementationAudit.md` is a pre-migration audit: it claims the controller, manager, queue, and ADR do not exist, which is false at this repository revision. `TaskManagerContract.md` is marked a proposed Stage 3.2 analysis; its opening still describes AppContext as holding only `currPage` and says there is no TaskManager, while the implementation now has both. `TaskTrainingArchitectureDesign.md` labels itself historical/superseded in places and directs readers to the ADR/contract for current decisions. Source behavior and the supplied settled decisions take precedence over those stale passages.

## 3. TrainingController API and Responsibilities

| Public API | Inputs and output | Actual responsibility and dependencies |
|---|---|---|
| `prepareMatchedTransition(phraseUid, direction)` | Displayed UID and forward/reverse; returns a frozen `MatchedCursorTransition` or `null`. | Reads the selected task from AppContext, verifies the cursor is valid and points at the displayed UID, and calculates the next cursor/UID. It does not persist. Called by `MatchedOperationUseCase` ([TrainingController.ts](src/application/TrainingController.ts#L31-L44), [MatchedOperationUseCase.ts](src/application/MatchedOperationUseCase.ts#L46-L66)). |
| `nextPhrase(isCancelled?)` | Cancellation predicate; returns `advanced`, `cancelled`, `empty`, `no-task`, or `failed`; unknown persistence is rethrown with reconciliation metadata. | Admits a training command, reads the selected AppContext task and current direction, calculates the next cursor/UID, calls `TaskManager.advanceCursor()`, and returns its committed snapshot ([TrainingController.ts](src/application/TrainingController.ts#L46-L85)). |

The controller depends on the concrete `TaskManager`, `AppContextStore`, a `TrainingCommandRuntime` port, and an injected direction getter. It has no React, UI, ASR, TTS, or `SpeechOrchestrator` dependency. Its TaskManager calls use public methods. It does not duplicate task persistence: `TaskManager` validates revision/cursor, persists, then publishes.

**Assessment:** the API is adequate for manual Next and for preparing the cursor patch of a matched operation. It is not sufficient for the ADR’s broader navigation/lifecycle responsibility because it cannot resolve the current phrase at startup/reactivation and has no direction-transition contract. It does not manage the speech lifecycle, which is correctly excluded by the settled architecture. A small phrase-resolution addition is warranted; moving `speakAndListen()` into the controller is not.

There is also a confirmed calculation duplication: `nextPhrase()` computes `nextCursor` to supply `phraseUid`; `TaskManager.advanceCursor()` independently calculates the same increment/wrap before persistence ([TrainingController.ts](src/application/TrainingController.ts#L59-L70), [TaskManager.ts](src/application/TaskManager.ts#L133-L147)). Revision and expected-cursor checks make a mismatched concurrent write fail, so this is not evidence of a current incorrect cursor commit, but it leaves two implementations of the navigation arithmetic.

## 4. SpeechTrainerPhrase Responsibility Map

### A. UI responsibility

- Owns React display state: phrase rows, `phraseIndex`, current phase, ASR display/comparison state, current word, variant buffers, listening time, and counter ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L82-L140)).
- Maps phrase UIDs to local row indexes, displays the selected/reversed phrase, handles buttons/modals, and updates local phrase statistics after a successful matched result ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L150-L159), [SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L479-L530)).
- Persists phrase variants directly through `saveVariantsToPhrase()` in `handleSaveVariants()`. This is a phrase-content write, not task/cursor persistence ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L540-L576)).

### B. Application coordination responsibility

- Subscribes to AppContext task snapshots. `subscribeToTrainerPhraseChanges()` reacts only when `phraseUid` changes; while active it updates the counter/index, or idles and stops capture if the UID is missing locally ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L180-L196), [trainerTaskSubscription.ts](src/components/trainerTaskSubscription.ts#L1-L17)).
- Captures the displayed phrase UID immediately before `SpeechCompareEngine.process()`, then on a training-role match creates a `MatchedIntent` and invokes `MatchedOperationUseCase` ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L344-L380)). The app-level coordinator and TaskManager own matched validation, persistence, and publication; the component owns only the subsequent local UI/TTS continuation ([MatchedOperationUseCase.ts](src/application/MatchedOperationUseCase.ts#L46-L68), [TaskManager.ts](src/application/TaskManager.ts#L149-L168), [matchedTrainerContinuation.ts](src/components/matchedTrainerContinuation.ts#L1-L14)).
- Routes Next through `TrainerActions`, `nextPhraseHandlerRef`, `handleNextPhrasePress()`, then `TrainingController.nextPhrase()` ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L162-L169), [SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L599-L615)).
- Keeps local duplicate-transition and lifecycle refs (`nextPhraseTransitionRef`, `handlingMatchRef`, active-page ref). These coordinate component interactions, not shared task truth.

### C. Speech orchestration responsibility

- Starts the automatic TTS→ASR loop by calling `speakAndListen()` after TTS readiness, phrase data load, and Trainer activation. The loop’s cancellation predicate prevents the next ASR stage after page deactivation ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L386-L431), [speechOrchestrator.ts](src/speech/flow/speechOrchestrator.ts#L10-L40)).
- Receives ASR events, routes by session role, and forwards training events to `handleTrainingAsrResult()` ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L279-L326), [AsrEventRouter.ts](src/speech/asr/AsrEventRouter.ts#L1-L15), [trainingAsrResultHandler.ts](src/components/trainingAsrResultHandler.ts#L14-L43)).
- Uses `SpeechCompareEngine` for comparison, handles TTS for answer/word actions, and calls `TtsCoordinator` for matched confirmation. These are speech/UI effects and should stay in the speech layer/component adapter as currently designed, not move into TaskManager or matched persistence.

## 5. End-to-End Call Chains

1. **Initial Trainer entry:** `App()` effect → `runTaskTrainingCommand('load-task-manager-snapshot')` → `TaskManager.load()` → repository read/settings publication → `AppContextStore.publishTaskSnapshot()`. Separately, `SpeechTrainerPhrase`’s mount effect → `loadAppSettingsFromDb()` and `loadAllPhrases()` → `syncCurrentTaskItem()` → `getItemUid()` reads task/cursor from the settings singleton → `getTaskItemIndex()` → local `phraseIndex`. The manager load and component load are queue-serialized, but the component’s phrase selection is not performed by TrainingController ([App.tsx](App.tsx#L48-L55), [SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L210-L230), [getNextItemUid.ts](src/helpers/getNextItemUid.ts#L232-L245), [getNextItemUid.ts](src/helpers/getNextItemUid.ts#L282-L292)).

2. **Automatic prompt and recognition:** `ttsInitialized` + loaded `items` + `currPage === 'main'` → trainer-loop effect → `speakAndListen(currentQuestion, engineId, isCancelled)` → stop/prepare ASR and capture as required → TTS → start training ASR → `ensureCommandSession()` optionally starts the Vosk command session. Speech sequencing is in `SpeechOrchestrator`; page/phase state and command-session activation remain component-owned.

3. **ASR event and comparison:** `AsrService.subscribeResults()` → `routeAsrResultByRole()` → training handler checks role/session/listening → `setLastAsrResult()` → comparison effect captures `rawItem.uid` → `SpeechCompareEngine.process()` → matched edge calls `handleMatched(..., capturedUid)`. `phraseUid` capture occurs before `process()` as required.

4. **Successful match and publication:** `handleMatched()` → `createMatchedIntent()` → `MatchedOperationUseCase.execute()` in application queue → `TrainingController.prepareMatchedTransition()` → `TaskManager.commitMatchedOperation()` → existing atomic matched SQLite transaction → settings mirror publication and AppContext publication → committed result returns to component. The app operation does not depend on whether the Trainer remains active.

5. **Post-match Trainer continuation:** committed result → `runMatchedTrainerContinuation()` checks committed status and `trainerActiveRef` → if active, updates local phrase statistics/listening state/counter/index and optionally speaks “Correct!”. In parallel, the synchronous AppContext subscriber may already respond to the changed `phraseUid` and set the index/counter; this is duplicated UI synchronization, not a second persistence/cursor transition. If inactive, the extracted continuation helper suppresses those local effects.

6. **Manual/voice Next:** Skip button → `trainerActions.nextPhrase()` → active predicate → stable ref callback → component `handleNextPhrasePress()` → `TrainingController.nextPhrase()` → queue → TaskManager cursor validation/persistence → settings mirror and AppContext publish → subscription maps confirmed UID to local phrase index. The controller owns the navigation request; TaskManager owns the persisted cursor transition.

7. **Repeat:** voice ASR result → command session manager → command controller/executor → `TrainerActions.repeatLastWord()` → current-question getter → default `speakAndListen()` adapter → `SpeechOrchestrator`. No separate UI “Repeat” button was found. “Say Word” and tapping the ASR result are distinct UI-triggered direct calls to `speakAndListen()`.

8. **Direction change:** Settings switch → `setTrainingReverseMode(value)` → shared command runtime → full settings snapshot transaction → settings singleton publication. No `SetTrainingDirectionUseCase`, AppContext direction publication, or TrainingController direction operation is in the call chain. When Trainer becomes active again, its activation effect re-reads `reverseMode` and calls `syncCurrentTaskItem()` from the settings cursor. This provides a return-to-Trainer resync, but the transition itself is not represented atomically in AppContext.

9. **Navigate to TaskEditor during speech:** page navigation → `App.handlePageChange('task')` clears pending training commands → App updates `currPage` → `SpeechTrainerPhrase` active ref becomes false → lifecycle effects deactivate command ASR and stop training ASR/capture. The automatic loop cleanup marks its local run cancelled and leaves an already-running TTS to finish; `speakAndListen()` checks cancellation before starting the next ASR stage. The active FIFO command is not the waiting queue and is not cleared by `clearPendingTrainingCommands()`.

10. **Return to Trainer:** App sets `currPage='main'` → component re-renders and activation effect → `syncCurrentTaskItem(itemsRef.current)` → settings-backed `getItemUid()` and direction select the active row → automatic loop starts again when its other readiness/data conditions hold. This does not resolve the phrase through TrainingController or directly use AppContext’s `phraseUid`.

11. **External confirmed task publication while Trainer is active:** TaskManager/application use case → AppContext publication → subscription callback runs only if `phraseUid` changed. It updates local index/counter using already loaded rows; a missing row sets idle and stops capture. A task/settings publication that preserves the same UID does not trigger this callback. The component does not reload phrase rows in this subscription path.

## 6. Confirmed Defects and Architectural Risks

### Confirmed gaps against the target contract

- **Task state has a compatibility mirror and active legacy readers.** TaskManager publishes both settings and AppContext; SpeechTrainerPhrase initial/activation selection, TaskEditor, and Score still read task values from `settings.ts`. This is not yet the single-store consumer graph specified by the ADR. It is a migration gap, not evidence that the two copies currently diverge during normal queued publication.
- **Current phrase selection bypasses TrainingController.** Initial load and activation use the settings-backed cursor selector; AppContext `phraseUid` is not used there. TaskManager’s initial `load()` does not supply a phrase UID, so it is initially `null` unless retained from an earlier snapshot. The component therefore acts as the startup/activation phrase resolver.
- **Direction transition contract is missing.** There is no `SetTrainingDirectionUseCase`; `reverseMode` is not in `SharedTaskSnapshot`; `TrainingController` only reads a callback to the settings singleton. This conflicts with the ADR’s shared direction contract. The current Settings→persist→return-to-Trainer path is observable and works through re-render/resync, but there is no AppContext atomic direction/phrase transition.
- **Next routing retains `nextPhraseHandlerRef`.** The stable TrainerActions instance calls a mutable ref to a React handler. This contradicts ADR §3.9. It is not a stale callback bug by itself—the ref intentionally tracks the latest handler—but it leaves command routing dependent on component render state.
- **Next-cursor arithmetic is duplicated.** TrainingController and TaskManager both compute the next cursor for manual Next. They currently use the same wrap rule and revision/cursor checks; no failed write or bad cursor was demonstrated.

### Architectural risks, not established runtime defects

- **Local index and confirmed UID can drift.** `phraseIndex`, a settings-derived cursor, and AppContext `phraseUid` represent related identity in different forms. Matched validation prevents committing against a UID/cursor mismatch, but startup and reactivation currently rely on the compatibility mirror.
- **Snapshot subscription is keyed only to `phraseUid`.** It does not refresh counter/index for a task-list or selected-task change that preserves that UID. Activation has a separate resync, but there is no common controller synchronization path for active task changes.
- **Phrase-row cache can lag persistence.** A match while Trainer is inactive correctly suppresses its local `setItems()` update; return activation synchronizes the phrase index but does not reload phrase rows. Whether this stale statistics cache is user-visible depends on the component surfaces and later row reloads; it is a lifecycle risk to test, not a proven incorrect persistent result.
- **Late asynchronous error callbacks can still touch local state.** The loop’s success continuation checks its `cancelled` flag after `speakAndListen`, but its `catch` sets phase/listening state without checking page activity. Similarly, the ASR error handler checks session identity/listening phase, not Trainer page activity. Ordinary late ASR handling is allowed by the ADR, so this is not a reason to add matched-specific filtering; lifecycle-owned UI effects should nevertheless be characterized.
- **UI and application admission have separate guards.** `nextPhraseTransitionRef` prevents overlapping component Next calls, while the FIFO serializes admitted persistence operations but does not coalesce repeated commands. Removing the ref must preserve the intended repeated-tap behavior or deliberately define the controller contract.

### Behaviors that are intentional

- TTS/ASR orchestration remains in `SpeechOrchestrator`; the component supplies cancellation and reacts to results.
- Matched persistence/publication remains in the application operation and TaskManager. Trainer inactivity suppresses only the post-commit Trainer continuation.
- `phraseIndex`, comparison buffers, current word, and display state are local UI state; they need not become AppContext fields. The shared identity they project should have one confirmed source.
- ASR events continue through normal role/session/comparison logic. No additional Apply- or match-specific event filter is proposed.

## 7. Target Responsibility Boundaries

| Owner | Target responsibility | Keep out of this owner |
|---|---|---|
| `SpeechTrainerPhrase` | Render phrase and ASR state; map a confirmed phrase UID to the loaded row index; forward UI intent; own local animation/display state; invoke the injected speech orchestration port and react to its outcomes. | Task cursor arithmetic/persistence, confirmed task/direction source, matched DB work, long-lived navigation policy. |
| `TrainingController` | Resolve the current phrase from confirmed task/cursor/direction; own next/phrase navigation decisions; prepare matched cursor transition; coordinate navigation against AppContext values; expose typed outcomes. | SQLite/task persistence internals, React, ASR/TTS sequencing, phrase-row loading. |
| `TaskManager` | Own task operations, cursor commit and settings repository boundary; publish confirmed task values only after commit. | Training loop, UI index, speech lifecycle, selected phrase presentation. |
| `AppContextStore` | Hold the single immutable confirmed shared task/direction/phrase read model and notify subscribers. | Business rules, cursor calculations, persistence, page navigation, speech. |
| `SpeechOrchestrator` | TTS, ASR, capture setup/teardown and one speak/listen operation’s sequencing/cancellation. | Choosing task/cursor/phrase or matched business policy. |
| `MatchedOperationUseCase` | Coordinate accepted matched intent through TrainingController transition preparation and TaskManager’s existing atomic commit/publication path. | Trainer-local React effects or speech continuation. |

`TrainerActions` remains a thin React-independent facade for Next/Repeat and command actions. It should receive an application-facing navigation callback/port whose target is TrainingController, without requiring `SpeechTrainerPhrase` to keep a mutable handler ref for current-task business logic.

## 8. Proposed TrainingController Contract

Keep the current methods and semantics. Add only the missing phrase-resolution responsibility after defining the `phraseUid === null` rule:

```ts
type CurrentPhraseResult =
  | {status: 'ready'; phraseUid: string; direction: 'forward' | 'reverse'}
  | {status: 'empty' | 'no-task'};

resolveCurrentPhrase(): CurrentPhraseResult;
```

The method should read the current selected task and confirmed direction from the shared state contract, resolve the cursor’s UID, and return it without loading DB phrase rows. The UI can map that UID to its local row index. Decide whether the method uses a published `phraseUid` when present and falls back to the direction cursor when null, or whether startup/Apply must publish a non-null UID as part of its transition. Do not let `getItemUid()` remain a second implicit application-state source after migration.

Keep `nextPhrase(isCancelled?)` as the cursor navigation contract, but consolidate next-cursor calculation so the controller/TaskManager do not independently apply wrap arithmetic. Prefer TaskManager’s committed snapshot as the source of the resulting cursor/UID; keep expected revision/cursor validation and the existing queue.

Keep `prepareMatchedTransition(phraseUid, direction)` as a preparation/validation method used only by `MatchedOperationUseCase`. Do not move matched persistence into TrainingController.

Direction persistence/synchronization should use the already-decided `SetTrainingDirectionUseCase` as the sole write path. That use case should persist first, then publish confirmed `reverseMode` and the selected cursor phrase identity atomically through AppContext; TrainingController may provide the phrase-resolution result it needs. Speech cancellation/restart remains a call to the existing SpeechOrchestrator contract, outside the cursor commit owner. No new queue, lifecycle generation, or receipt mechanism is needed.

## 9. Incremental Stage 5 Implementation Plan

Each step should leave the application runnable and preserve current matched transaction, FIFO, and speech contracts.

| Step | Goal and files | Move/change | Keep unchanged | Depends on; tests and completion criteria |
|---|---|---|---|---|
| 1. Characterize phrase identity | `TrainingController.ts`, `AppContext.ts`, `SpeechTrainerPhrase.tsx`; focused controller/component-boundary tests. | Specify the null-UID/startup rule and add the smallest current-phrase resolution contract. Replace the Trainer’s settings-based initial/activation cursor lookup with the contract; keep row-index mapping in UI. | TaskManager persistence, SpeechOrchestrator, matched flow, queue. | First. Test loaded/unloaded/empty tasks, valid and invalid cursor, both directions, activation after TaskEditor/Apply. Completion: UI row matches the confirmed active UID in all tested entry paths. |
| 2. Consolidate Next transition arithmetic | `TrainingController.ts`, `TaskManager.ts`, `TrainingController.test.ts`, `taskManager.test.ts`. | Ensure one owner computes next cursor and the committed snapshot supplies the resulting phrase UID. Keep controller as navigation API and manager as persistence owner. | Existing `advanceCursor` transaction, expected revision/cursor checks, cancellation/reconciliation semantics. | Step 1 identity contract. Test forward/reverse/wrap, empty, stale revision/cursor, failed/unknown commit. Completion: one arithmetic rule and unchanged confirmed publication semantics. |
| 3. Complete direction state path | `AppContext.ts`, `AppReactContext.ts`, `Settings.tsx`, `settings.ts`, `App.tsx`; implement the already-decided direction application use case and its tests. | Route Settings through `SetTrainingDirectionUseCase`; publish persisted direction plus chosen phrase identity to AppContext; make Trainer/Score read the confirmed snapshot. | JSON schema, separate forward/reverse cursors, SpeechOrchestrator ownership, one shared FIFO. | Step 1 phrase-resolution contract. Test persistence failure leaves old direction, success selects independent cursor, speech-active/inactive behavior. Completion: no direct `reverseMode` state consumer remains outside compatibility/storage boundaries. |
| 4. Remove component callback routing | `SpeechTrainerPhrase.tsx`, `TrainerActions.ts`, related tests. | Route `TrainerActions.nextPhrase()` to the injected controller/navigation API without `nextPhraseHandlerRef`; keep button and voice command on the same action. Retain an explicit duplicate-request policy. | `CommandExecutor`, command session identity, controller queue call, Repeat→SpeechOrchestrator. | Step 2 API. Test UI and voice Next use one transition; repeated calls follow the defined policy; deactivation prevents new trainer-only commands. |
| 5. Characterize lifecycle effects and row cache | `SpeechTrainerPhrase.tsx`, `matchedTrainerContinuation.ts`, `speechOrchestrator.test.ts`, ASR handler/component-boundary tests. | Keep phrase rows/comparison UI local; reconcile row data on activation where a committed match may have completed while inactive; ensure callbacks after page changes cannot update Trainer UI or launch obsolete speech stages. | Accepted matched operation completion/publication; ordinary ASR routing; no match-specific filter, generation, or cancellation. | Steps 1 and 3. Test pending TTS/error/ASR and matched completion across navigation/return. Completion: confirmed state survives navigation and active Trainer UI reflects current phrase and phrase-row stats on return. |

Do not combine steps 3–5 into one lifecycle rewrite. Validate each step against the tests listed and the existing focused suites before moving on.

## 10. Test Strategy

Existing coverage provides useful seams:

- `__tests__/TrainingController.test.ts`: Next forward/reverse, failures, cancellation, empty/missing tasks, and action routing. Add phrase-resolution cases and assertions that cursor calculation is not duplicated.
- `__tests__/MatchedOperationUseCase.test.ts`, `taskManager.test.ts`, `speechDbMatchedTransaction.test.ts`: matched transition, atomic persistence, and confirmed AppContext publication. Preserve these as Stage 4B regression suites.
- `__tests__/matchedTrainerContinuation.test.ts`: controlled pending operation/publication and active/inactive continuation boundary. It tests the extracted production boundary, not a full mounted Trainer screen.
- `__tests__/TrainerActions.test.ts`, `CommandExecutor.test.ts`, `CommandAsrSessionManager.test.ts`: Repeat/Next facade, command dispatch and lifecycle.
- `__tests__/speechOrchestrator.test.ts`, `AsrServiceLifecycle.test.ts`, `AsrEventRouter.test.ts`, `trainingAsrResultHandler.test.ts`: speech sequence, session role/identity, and event handling.
- `__tests__/appContextTaskSnapshot.test.ts`, `taskCursorAdvance.test.ts`, `settingsTaskCursorPersistence.test.ts`: immutable publication, cursor commit/cancellation, and persistence ordering.

Add focused tests at each new contract boundary rather than a broad component test framework. A mounted `SpeechTrainerPhrase` test is not currently established by the Stage 4B tests; if its native dependency graph remains heavy, test the extracted production boundary and separately assert the component’s wiring through a narrow seam.

## 11. Out of Scope

- Changing `TrainingCommandQueue` ownership, FIFO/barrier policy, or TaskManager/SQLite transaction semantics.
- Changing `MatchedOperationUseCase`, matched intent/ASR identity, comparison behavior, or accepted-operation completion.
- Introducing receipts, operation IDs, deduplication, ErrorItems matched behavior, schema changes, or ADR changes.
- Moving `speakAndListen()` into TrainingController or changing speech engine/session behavior.
- Moving phrase rows, comparison buffers, or display-only React state into AppContext.
- Reworking TaskEditor Apply semantics or its revision protection.
- Broad UI component splitting or introducing an abstraction solely to make the code appear layered.

## 12. Open Questions

1. Is `phraseUid: null` a valid “no active phrase” state, or a startup sentinel that must resolve from the selected cursor? Apply currently publishes `null`; TaskManager initial load also does not choose a phrase UID.
2. Should switching direction be possible only while Trainer is inactive (as the current Settings route implies), or should `SetTrainingDirectionUseCase` support a direction change while speech is active and request cancellation/restart?
3. Which component surfaces rely on phrase-row statistics after a matched operation finishes while Trainer is inactive? Should activation reload phrase rows or receive a narrow committed item patch?
4. Should controller current-phrase resolution be synchronous from AppContext, or should TaskManager/application initialization publish a current UID before scenes become active?
5. What is the intended behavior for multiple Next requests queued before the first persistence finishes: process each in FIFO order or coalesce repeated UI input? The current component suppresses overlapping handler calls, while the queue itself is FIFO and does not coalesce.
6. Should the mutable `nextPhraseHandlerRef` be removed by direct stable controller injection, or retained only as an adapter for genuinely render-specific readiness checks? ADR §3.9 currently says it must not route Next.

### Reviewed files and functions

- `ArchitectureDecisionRecord.md` (current stated ownership, direction, queue, matched, and speech constraints).
- `TaskTrainingArchitectureDesign.md`, `TaskTrainingImplementationAudit.md`, `TaskManagerContract.md` (historical/proposed claims compared with source; stale claims are identified above).
- `App.tsx`, `src/application/AppContext.ts`, `AppReactContext.ts`, `TrainingController.ts`, `TaskManager.ts`, `TaskSnapshotRepository.ts`, `MatchedOperationUseCase.ts`, `ApplyTaskUseCase.ts`, `TrainingCommandQueue.ts`.
- `src/components/SpeechTrainerPhrase.tsx`, `matchedTrainerContinuation.ts`, `trainerTaskSubscription.ts`, `trainingAsrResultHandler.ts`, `src/helpers/getNextItemUid.ts`.
- `src/speech/flow/speechOrchestrator.ts`, `src/speech/actions/TrainerActions.ts`, command executor/session manager, ASR event router.
- `src/db/settings.ts`, `src/components/Settings.tsx`.
- `__tests__/TrainingController.test.ts`, `MatchedOperationUseCase.test.ts`, `TrainerActions.test.ts`, `CommandExecutor.test.ts`, `CommandAsrSessionManager.test.ts`, `speechOrchestrator.test.ts`, `AsrServiceLifecycle.test.ts`, `AsrEventRouter.test.ts`, `trainingAsrResultHandler.test.ts`, `appContextTaskSnapshot.test.ts`, `taskCursorAdvance.test.ts`, `taskManager.test.ts`, `speechDbMatchedTransaction.test.ts`, `settingsTaskCursorPersistence.test.ts`, `matchedTrainerContinuation.test.ts`.
