> **Historical implementation snapshot — not a current normative contract.** This audit records repository/code behavior and recommendations from before Stage 04. Preserve its code observations only as facts about the audited revision. Any recommendation or exit criterion that requires persistence-before-publication, suppresses AppContext publication on SQLite failure, or uses reconciliation as the ordinary write-retry owner is superseded. Current target: atomically publish runtime state to AppContext, enqueue the exact immutable payload in `PersistenceCoordinator`, retry that payload in FIFO without repeating business effects, and enter fatal shutdown only after bounded retries are exhausted. See `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`. Do not infer current implementation conformance from this audit.

---

# Stage 5 — TrainingController and SpeechTrainerPhrase Audit

**Audit basis:** repository `master` at `9660dcdad5bdb7bc53e2064821f783cf1e33ad49`. This is an audit and implementation proposal only; no production code, tests, or existing architecture documents were changed.

**Evidence labels:** **Verified fact** describes current source behavior. **ADR requirement** quotes or applies an established decision. **Finding** identifies a discrepancy or risk derived from the evidence. **Proposal** recommends a future implementation direction and is not itself an approved decision.

## 1. Executive Summary

**Verified fact.** The repository has an application composition root, `AppContextStore`, `TaskManager`, `TrainingController`, `ApplyTaskUseCase`, `MatchedOperationUseCase`, and one `TrainingCommandQueue`. Matched persistence is delegated through the application use case and TaskManager. `SpeechOrchestrator` still owns the TTS/ASR sequence.

**Finding.** `TrainingController` is currently a small cursor-navigation coordinator, not the full owner of phrase selection and lifecycle required by the ADR. `SpeechTrainerPhrase` still resolves its initial/activation phrase from legacy settings, owns a mutable local `phraseIndex`, and routes Next through `nextPhraseHandlerRef`. Direction is also read from and written to the settings singleton rather than confirmed in AppContext.

**Verified fact.** Apply persists a projection whose selected task has both cursors set to zero, then publishes it to AppContext. However, `TaskManager.commitProjection()` returns a candidate with `phraseUid: null`, and `AppContextStore.publishAppliedSnapshot()` forces `phraseUid: null`. The legacy settings mirror is not updated on that Apply path.

**ADR requirement.** A successful Apply publishes the applied task, both reset cursors, and the active phrase UID together. The UID is the first item in the selected direction’s cursor order, or `null` for an empty task. Persistence must finish before publication; Apply returns after that atomic publication and does not wait for TTS or ASR.

**Finding.** The Apply publication is incomplete and the direction used to choose its phrase is not part of the AppContext snapshot. Stage 5 must select the UID from the confirmed Apply candidate and confirmed direction before publication, then publish the complete confirmed state once. This must not be repaired by creating another authoritative task or phrase store.

**Proposal.** Make phrase selection explicit in TrainingController, with a calculation contract distinct from publication. Operation-specific coordinators must publish task/direction/phrase values atomically when they change together. The UI should map the confirmed UID to its local phrase-row index only.

## 2. Verified Current Architecture

### Composition and state

- **Verified fact.** `App()` constructs `AppContextStore`, `TaskManager`, `ApplyTaskUseCase`, `TrainingController`, and `MatchedOperationUseCase`, and injects them through `AppContext`. It loads the TaskManager snapshot through `runTaskTrainingCommand()` ([App.tsx](App.tsx#L36-L55), [AppReactContext.ts](src/application/AppReactContext.ts#L9-L19)).
- **Verified fact.** `AppContextStore` stores immutable task list, selected task name, revision, command generation, and `phraseUid`; it has no `reverseMode` field ([AppContext.ts](src/application/AppContext.ts#L10-L59)).
- **Verified fact.** Normal TaskManager publication updates a settings compatibility mirror and then AppContext. Several existing readers still use `getAppSettingValue()` for task data. This is a second in-memory task projection in the current implementation, even though the ADR requires AppContext to be the single confirmed shared store ([TaskManager.ts](src/application/TaskManager.ts#L45-L68), [TaskSnapshotRepository.ts](src/application/TaskSnapshotRepository.ts#L1-L20), [settings.ts](src/db/settings.ts#L333-L345)).
- **Verified fact.** Apply is a distinct path: `TaskManager.commitProjection()` persists a candidate and returns a snapshot with both selected-task cursors reset to zero, but does not call its normal `publish()` method. `ApplyTaskUseCase` then publishes through `AppContextStore.publishAppliedSnapshot()`, which currently overrides the candidate UID with `null` ([TaskManager.ts](src/application/TaskManager.ts#L92-L106), [ApplyTaskUseCase.ts](src/application/ApplyTaskUseCase.ts#L30-L77), [AppContext.ts](src/application/AppContext.ts#L56-L62)). The settings singleton remains on its prior task projection on this path.
- **Finding.** Legacy settings readers can therefore observe stale task state after Apply. A later full-settings save is also built from the settings singleton, so it can write stale task fields back to SQLite. The correction is to migrate these task readers/writers to the AppContext-backed application contract, not to make the settings singleton a second source of truth.
- **Verified fact.** `TrainingController` receives concrete `TaskManager` and `AppContextStore` references, a queue runtime, and an `isReverse` getter. It has no React, UI, ASR, TTS, or SpeechOrchestrator dependency ([TrainingController.ts](src/application/TrainingController.ts#L22-L30)).
- **Verified fact.** `Settings` calls `setTrainingReverseMode()`, which persists and publishes the legacy settings snapshot. `SharedTaskSnapshot` and the constructed AppContext state do not include `reverseMode`; no `SetTrainingDirectionUseCase` is wired in `App.tsx` ([Settings.tsx](src/components/Settings.tsx#L100-L112), [settings.ts](src/db/settings.ts#L488-L501), [App.tsx](App.tsx#L40-L47)).
- **Verified fact.** `TrainingCommandQueue` remains the only FIFO/barrier owner. `App.handlePageChange('task')` clears pending training commands; it does not create a second queue or alter matched-operation ownership ([App.tsx](App.tsx#L66-L85), [TrainingCommandQueue.ts](src/application/TrainingCommandQueue.ts#L1-L40)).

### Architecture document precedence

**Verified fact.** The ADR is labeled a reconstructed draft, but this audit follows the user-designated settled ADR decisions as authoritative. `TaskTrainingImplementationAudit.md` describes a pre-migration source tree and incorrectly claims that the manager, controller, queue, and ADR are absent. `TaskManagerContract.md` is proposed Stage 3.2 analysis and retains stale introductory claims about there being no TaskManager and AppContext only containing `currPage`. `TaskTrainingArchitectureDesign.md` marks earlier proposals as superseded and defers to the ADR/contract for current ownership. Where those documents conflict with current source or the settled ADR, this report names the conflict and follows the ADR; it does not revive superseded designs.

## 3. TrainingController API and Responsibilities

| API | Verified current contract | Responsibility and boundary |
|---|---|---|
| `prepareMatchedTransition(phraseUid, direction)` | Returns a frozen transition or `null`. It reads AppContext, validates that the displayed UID is at the selected task’s directional cursor, and calculates the next cursor/UID ([TrainingController.ts](src/application/TrainingController.ts#L31-L44)). | **Verified fact.** Preparation only; `MatchedOperationUseCase` coordinates the call and TaskManager persists the cursor with result/statistics. |
| `nextPhrase(isCancelled?)` | Returns `advanced`, `cancelled`, `empty`, `no-task`, or `failed`; unknown persistence is rethrown with reconciliation metadata ([TrainingController.ts](src/application/TrainingController.ts#L46-L85)). | **Verified fact.** Owns the Next navigation decision and uses TaskManager for the cursor commit. |

**Verified fact.** The controller has no method to resolve or publish the active phrase at startup/reactivation, and no direction-change method/use case. The manual Next path calculates the proposed next cursor/UID in TrainingController, while `TaskManager.advanceCursor()` calculates the cursor again before persisting it ([TrainingController.ts](src/application/TrainingController.ts#L59-L74), [TaskManager.ts](src/application/TaskManager.ts#L133-L147)). The calculations currently agree and expected revision/cursor checks guard stale commits; this is duplication, not a demonstrated bad transition.

**ADR requirement.** TrainingController owns navigation and selects/updates the shared active phrase UID through AppContext contracts. It must not own task persistence, keep a second task/cursor/phrase copy, or absorb SpeechOrchestrator.

**Finding.** The current public API covers Next and matched cursor preparation, but not the ADR’s phrase-selection responsibility. A narrow extension is needed. Speech lifecycle coordination must remain a separate concern: `SpeechOrchestrator` owns TTS, ASR, capture, and operation cancellation.

## 4. SpeechTrainerPhrase Responsibility Map

### A. UI responsibility

- **Verified fact.** Owns phrase rows and presentation state: `phraseIndex`, phase, current word, comparison snapshot, variants, listening time, and counter ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L82-L140)).
- **ADR requirement.** Keep row-index mapping and rendering in React, but do not make `phraseIndex` the authoritative shared active phrase identity.
- **Verified fact.** `handleSaveVariants()` calls `saveVariantsToPhrase()` directly. This persists phrase variants, not task/cursor or matched-result state ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L540-L576)).

### B. Application coordination responsibility

- **Verified fact.** Subscribes to AppContext task snapshots via `subscribeToTrainerPhraseChanges()`. That callback reacts only to a changed `phraseUid`, then maps it to a local index/counter or idles if the row is missing ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L180-L196), [trainerTaskSubscription.ts](src/components/trainerTaskSubscription.ts#L1-L17)).
- **Verified fact.** Captures `rawItem.uid` immediately before `SpeechCompareEngine.process()`. On a training-role match, it creates `MatchedIntent` and calls `MatchedOperationUseCase`; matched persistence and publication are not component-owned ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L344-L380), [MatchedOperationUseCase.ts](src/application/MatchedOperationUseCase.ts#L46-L68)).
- **Verified fact.** Next goes through `TrainerActions` → `nextPhraseHandlerRef` → `handleNextPhrasePress()` → `TrainingController.nextPhrase()` ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L162-L169), [SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L599-L615)).
- **ADR requirement.** `TrainerActions.nextPhrase()` must route to TrainingController through dependency injection; `nextPhraseHandlerRef` must not be the routing mechanism.

### C. Speech orchestration responsibility

- **Verified fact.** A component effect starts the automatic loop when TTS is ready, data is loaded, and `currPage === 'main'`; it calls `speakAndListen()` with a cancellation predicate ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L386-L431), [speechOrchestrator.ts](src/speech/flow/speechOrchestrator.ts#L10-L40)).
- **Verified fact.** ASR results are routed by session role and training results are checked by the handler before entering comparison ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L279-L326), [AsrEventRouter.ts](src/speech/asr/AsrEventRouter.ts#L1-L15), [trainingAsrResultHandler.ts](src/components/trainingAsrResultHandler.ts#L14-L43)).
- **ADR requirement.** Keep speech sequencing, cancellation, and session lifecycle at the SpeechOrchestrator/speech-service level. Do not move `speakAndListen()` to TrainingController or TrainerActions.

## 5. End-to-End Call Chains

1. **Initial startup.** **Verified fact:** `App()` → queued `TaskManager.load()` → repository read/settings publication → AppContext publication. Separately, the component mount effect calls `loadAppSettingsFromDb()` and `loadAllPhrases()`, then `syncCurrentTaskItem()` → `getItemUid()` → `getTaskItemIndex()` → local `phraseIndex` ([App.tsx](App.tsx#L48-L55), [SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L210-L230), [getNextItemUid.ts](src/helpers/getNextItemUid.ts#L232-L245), [getNextItemUid.ts](src/helpers/getNextItemUid.ts#L282-L292)). **Finding:** active phrase selection bypasses TrainingController; TaskManager load currently leaves `phraseUid` null on initial publication.

2. **Automatic speech.** **Verified fact:** readiness/data/page effect → `speakAndListen(currentQuestion, engineId, isCancelled)` → ASR stop/engine preparation/capture as needed → TTS → training ASR start → optional Vosk command-session start. SpeechOrchestrator owns the speech sequence; the component owns UI readiness and reacts to the result.

3. **ASR comparison.** **Verified fact:** `AsrService.subscribeResults()` → role router → `handleTrainingAsrResult()` → `setLastAsrResult()` → comparison effect captures UID → `SpeechCompareEngine.process()` → matched edge calls `handleMatched()`. Capture occurs before `process()` as required.

4. **Matched commit.** **Verified fact:** `handleMatched()` → `createMatchedIntent()` → `MatchedOperationUseCase.execute()` in the shared runtime → `TrainingController.prepareMatchedTransition()` → `TaskManager.commitMatchedOperation()` → existing atomic SQLite transaction → confirmed publication → result returns. Only then does the production continuation helper gate component-local updates/TTS ([SpeechTrainerPhrase.tsx](src/components/SpeechTrainerPhrase.tsx#L442-L537), [matchedTrainerContinuation.ts](src/components/matchedTrainerContinuation.ts#L1-L14)).

5. **Manual/voice Next.** **Verified fact:** Skip button or command action → TrainerActions → component ref handler → TrainingController → shared runtime → TaskManager cursor persistence → settings compatibility publication and AppContext publication → subscription maps UID to local index. TaskManager owns persistence; TrainingController owns navigation selection.

6. **Voice Repeat.** **Verified fact:** command ASR → command session/controller/executor → `TrainerActions.repeatLastWord()` → current-question getter → default `speakAndListen()` adapter. No separate Repeat button was found; “Say Word” and tapping the ASR result are distinct UI speech actions.

7. **Direction change.** **Verified fact:** Settings → `setTrainingReverseMode()` → shared runtime/settings snapshot persistence and settings publication. There is no `SetTrainingDirectionUseCase`, AppContext `reverseMode`, TrainingController phrase selection, or coordinated speech cancellation/restart in this chain. On return to Trainer, the component re-reads settings and derives an index from settings cursor.

8. **Apply.** **Verified fact:** TaskEditor → `ApplyTaskUseCase.execute()` → `TaskManager.commitProjection()` persists selected task with `indf=0`, `indr=0` → `AppContextStore.publishAppliedSnapshot()` publishes task state with `phraseUid=null` → Apply returns success. **ADR requirement:** before that one publication, the selected phrase UID must be resolved from the applied task and confirmed direction; it is `itemUids[0]` after both cursors are reset, or `null` for an empty task. Direction changes presentation with `toReverse()` and does not reorder `itemUids`. Apply must not wait for speech.

9. **Navigate to TaskEditor during speech.** **Verified fact:** App clears pending training commands and changes `currPage`; the component marks Trainer inactive, deactivates command ASR, and stops training ASR/capture. Its loop cleanup prevents an old TTS chain from creating the next ASR stage. Accepted matched persistence remains application work and is not canceled; the post-commit continuation is suppressed while inactive.

10. **Return from TaskEditor.** **Verified fact:** `currPage='main'` triggers component activation and settings-backed `syncCurrentTaskItem()`, then the automatic loop may restart when readiness conditions hold. **Finding:** the selected UID is not resolved/published by TrainingController, so `phraseIndex` is still used as the visible source after activation.

11. **External task snapshot while Trainer is active.** **Verified fact:** AppContext subscription only reacts when `phraseUid` changes. It maps to already-loaded phrase rows; it does not reload rows or respond to a task/selection change that preserves the same UID. This is a UI synchronization limitation, not a persistence failure.

## 6. Confirmed Defects and Architectural Risks

### Confirmed discrepancies

- **Apply phrase identity — Finding.** Current `TaskManager.commitProjection()` resets both selected-task cursors to zero but returns `phraseUid:null`; `publishAppliedSnapshot()` forces null. **ADR requirement:** successful Apply must publish the resulting first active phrase UID atomically, except for an empty task. **Correction:** after confirmed persistence, TrainingController must resolve the UID from the committed candidate and confirmed direction; Apply coordination must include it in the same AppContext publication as the task/cursor candidate. No intermediate null publication and no later repair publication.
- **Apply bypasses legacy settings publication — Verified fact / Finding.** Normal TaskManager cursor/matched publication updates settings and AppContext, but Apply’s `commitProjection()` plus `publishAppliedSnapshot()` path updates AppContext only. The old settings task projection can therefore remain stale after Apply; old readers and full-settings writers may later consume or persist stale task fields. **ADR requirement:** AppContext is the only confirmed shared store. **Correction:** migrate task readers/writers to AppContext-backed contracts and ensure legacy full-settings serialization cannot overwrite task data from stale memory. Do not “fix” this by treating the settings singleton as another authoritative store.
- **Phrase selection is not a TrainingController responsibility in current code — Finding.** Startup/reactivation uses `getItemUid()` and a local index. TrainingController has no resolve/select-and-publish contract despite ADR §3.2 assigning it active phrase selection.
- **Direction contract missing — Finding.** No `SetTrainingDirectionUseCase` is constructed or called, and confirmed AppContext state omits `reverseMode`; current source does not satisfy ADR §§3.5 and 7.1–7.4.
- **Next route still uses `nextPhraseHandlerRef` — Finding.** This contradicts ADR §3.9. The ref does track the latest render handler, so it is not independently evidence of a stale-closure defect.
- **Next cursor arithmetic duplicated — Finding.** Controller calculates next cursor/UID; TaskManager calculates next cursor again. Current formulas match and stale revisions are rejected, so no incorrect commit was observed.

### Architectural risks, not established data defects

- `phraseIndex`, settings cursor, and AppContext `phraseUid` encode the same active phrase in separate forms. The AppContext UID must become the shared identity; the row index should remain only a UI projection.
- AppContext subscriptions keyed only to UID miss same-UID task/selection changes. Activation resync currently hides some cases by returning through Trainer, but does not satisfy a general active-snapshot synchronization contract.
- A matched commit completed while Trainer is inactive suppresses local phrase-row updates by design. Activation currently resynchronizes the index but does not reload phrase rows; whether stale statistics become visible needs focused testing.
- The component’s speech-loop error and ASR callbacks can update local state after lifecycle transitions in some async orderings. Characterize these existing paths without adding Apply-specific ASR filtering or changing the ordinary late-event policy.

### Intentional boundaries

- Keep phrase rows, comparison buffers, current word, and display state local to React.
- Keep matched persistence in `MatchedOperationUseCase`/TaskManager and speech sequencing in SpeechOrchestrator.
- Keep the one existing FIFO/barrier owner. Do not infer duplicate persistence ownership from UI index updates.

## 7. Target Responsibility Boundaries

| Owner | ADR-aligned responsibility | Must not become |
|---|---|---|
| `SpeechTrainerPhrase` | UI rendering, local phrase-row/index mapping from the shared UID, user input forwarding, and reacting to speech results. | Owner of cursor, confirmed active UID, direction, or matched persistence. |
| `TrainingController` | Decide current/next phrase from the confirmed task/cursor/direction; coordinate active UID selection through AppContext contracts; expose navigation outcomes. | Task persistence owner, React component, or speech-sequence implementation. |
| `TaskManager` | Task/cursor operations and persistence; return committed projections for coordinated publication. | A second confirmed store or speech/navigation UI owner. |
| `ApplyTaskUseCase` | Coordinate TaskManager persistence, TrainingController’s selected phrase decision, one atomic AppContext publication, and Apply result. | Owner of TTS/ASR completion or speech rollback. |
| `SetTrainingDirectionUseCase` | Sole application-level direction writer: persist, select new-direction cursor phrase, atomically publish confirmed direction/UID, then coordinate lifecycle action. | A second direction writer or task repository. |
| `AppContextStore` | Single shared confirmed task/cursor/direction/phrase state and atomic publication. | Business rule, persistence, or a duplicate state cache. |
| `SpeechOrchestrator` | TTS/ASR/capture operation start, cancellation, and session lifecycle. | Task/cursor or phrase-selection authority. |
| `MatchedOperationUseCase` | Existing Stage 4B matched coordination and committed-state publication. | Trainer UI continuation or another receipt/dedup layer. |

**ADR requirement.** For Apply/direction transitions, the use case coordinates one publication containing all values changed by that operation. TrainingController owns the phrase-selection decision; AppContext stores the selected UID. Speech actions occur separately after publication and cannot roll back confirmed state.

## 8. Proposed TrainingController Contract

The current `resolveCurrentPhrase(): CurrentPhraseResult` proposal was ambiguous because it did not distinguish calculation from changing shared state. Use separate responsibilities and operation-specific atomic publication:

```ts
type PhraseSelection =
  | Readonly<{status: 'selected'; taskName: string; direction: Direction; phraseUid: string}>
  | Readonly<{status: 'empty'; taskName: string; direction: Direction; phraseUid: null}>
  | Readonly<{status: 'no-task'; direction: Direction; phraseUid: null}>
  | Readonly<{status: 'invalid-cursor'; taskName: string; direction: Direction; phraseUid: null}>;

// Pure decision from one confirmed task projection and an explicit confirmed direction.
resolvePhraseSelection(snapshot: SharedTaskSnapshot, direction: Direction): PhraseSelection;

// Select/activate against the current confirmed AppContext state and publish the UID
// through the existing AppContext contract when it differs.
selectCurrentPhrase(): PhraseSelectionResult;
```

**Proposal.** `resolvePhraseSelection()` is pure: it reads the selected task’s `indf` or `indr`, selects that `itemUids` element without reordering the array, and returns an explicit result for selected phrase, empty task, missing task, or invalid cursor. It neither writes AppContext nor retains a cursor/UID copy. `selectCurrentPhrase()` is the activation operation: it reads current confirmed shared state, invokes the pure decision, and ensures the chosen UID is visible in AppContext. The precise public result type and publication method should be aligned with current `SharedTaskSnapshot` revision semantics before implementation.

For transitions that also change task state or direction, do **not** call a separate phrase publication after the main commit. The operation coordinator obtains the selection from TrainingController and includes it in its one AppContext publication. This preserves the ADR atomicity rule. The UI then maps the published UID to its local loaded-row index; it does not decide which task cursor is active.

| Scenario | Initiator | Phrase decision owner | Publication point / consumer |
|---|---|---|---|
| Initial startup after TaskManager load | App composition/Trainer activation after confirmed task load | TrainingController resolves selected task and confirmed direction cursor | Controller activation publishes UID to AppContext; Trainer maps UID to row index. Empty task publishes `null`. |
| Successful Apply | TaskEditor invokes ApplyTaskUseCase | TrainingController resolves from the committed candidate and confirmed direction; both cursors are zero, so selected UID is `itemUids[0]` or null | ApplyTaskUseCase publishes candidate plus UID once, only after persistence succeeds. It returns after publication and does not wait for speech. |
| Return from TaskEditor | App page activation path | TrainingController reads the latest AppContext task/direction; it preserves a valid published UID or resolves the directional cursor when activation state requires selection | AppContext reflects the selected UID before UI mapping/loop continuation. |
| Manual Next | TrainerActions invokes TrainingController | TrainingController chooses the next directional UID from current confirmed snapshot | TaskManager persists cursor; successful transition publication contains task/cursor/UID together. |
| Direction change | SetTrainingDirectionUseCase after persistence succeeds | TrainingController resolves the cursor belonging to requested direction | Direction use case publishes `reverseMode` and UID atomically; speech lifecycle action follows publication under existing readiness rules. |

**Finding.** Current TrainingController lacks both the pure selection contract and the active-selection operation, and ApplyTaskUseCase is not injected with TrainingController. `AppContextStore.publishAppliedSnapshot()` currently cannot preserve a supplied active UID because it hardcodes null. These are the smallest identified seams to address; no new state store or queue is needed.

## 9. Incremental Stage 5 Implementation Plan

**Proposal.** Each stage must leave the application runnable. Stage 4B matched persistence, queue ownership, and the no-wait Apply completion boundary remain unchanged.

| Stage | Objective and expected files | Responsibility change | Preserve | Dependencies, focused tests, completion criteria |
|---|---|---|---|---|
| 1. Phrase-selection contract | `TrainingController.ts`, `AppContext.ts`, `SpeechTrainerPhrase.tsx`, `TrainingController.test.ts`, AppContext tests. | Add pure selection from a supplied confirmed snapshot/direction and an activation operation that makes the selected UID visible in AppContext. Replace settings-based startup/activation phrase choice; UI only maps UID to row index. | TaskManager remains persistence owner; UI row data remains local; one AppContext store and one queue. | First. Test initial loaded state, no task/empty task, both cursors, invalid cursor, missing UI row, repeat activation, publication only when needed. Completion: initial and return activation use AppContext phrase UID and do not rely on `getItemUid()` for active identity. |
| 2. Apply atomic phrase publication | `ApplyTaskUseCase.ts`, `TaskManager.ts`, `AppContext.ts`, `App.tsx`, `applyTaskUseCase.test.ts`, AppContext tests. | Inject/use TrainingController to resolve UID from the successfully persisted candidate and confirmed direction. Allow `publishAppliedSnapshot` to publish candidate task, both zero cursors, and UID in one call. Remove forced-null behavior. Migrate or adapt legacy full-settings persistence/read paths so stale settings memory cannot override AppContext task state. | Persistence success precedes publication; failure leaves old state; Apply result returns after publication; post-publication speech is separate/fire-and-forget and never awaited or rolled back. Empty task UID remains null. | Depends on Stage 1 selection contract. Test non-empty forward/reverse (UID at index zero), empty task, persistence failure, exactly one atomic publication, and stale legacy full-settings save protection. Completion: no intermediate null UID; AppContext contains candidate and correct UID on success. |
| 3. Next navigation and command routing | `TrainingController.ts`, `TaskManager.ts`, `SpeechTrainerPhrase.tsx`, `TrainerActions.ts`, controller/actions/TaskManager tests. | Make one owner calculate next cursor/UID; remove `nextPhraseHandlerRef` as the Next route and inject the stable controller action. | TaskManager persists cursor; existing revision/cursor validation and cancellation; voice/UI Next share one route; command facade remains React-independent. | Depends on Stage 1. Test forward/reverse/wrap, queue failure/unknown/cancel, UID publication, rapid repeated calls, and UI/voice routing. Completion: no duplicate cursor arithmetic and no ref-backed component route. |
| 4. Direction transition | Existing `SetTrainingDirectionUseCase` decision, `AppContext.ts`, `Settings.tsx`, `App.tsx`, direction/TrainingController/speech lifecycle tests; introduce the use case only if needed to realize the ADR. | Settings requests the single direction use case. It persists first; on success, the operation cancels the old active speech operation, TrainingController resolves the new-direction UID, and AppContext publishes confirmed `reverseMode`/UID atomically. A replacement speech operation starts only after publication/readiness; if inactive, none starts. | Independent `indf`/`indr`, no `itemUids` reorder, no controller ownership of TTS/ASR. On persistence failure, keep the old direction/UID and prior speech operation active; do not start a replacement. | Depends on Stage 1 and shared-state publication capability from Stage 2. Test active/inactive direction change, persist failure, cursor selection, atomic publication, cancellation and readiness-gated restart. Completion: exactly one direction write path and ADR §§7.1–7.4 behavior. |
| 5. Activation, reactivation, and navigation lifecycle | `App.tsx`, `SpeechTrainerPhrase.tsx`, activation/subscription tests, `speechOrchestrator.test.ts`. | Ensure startup/return asks TrainingController to select from AppContext before UI row mapping; refresh phrase rows after inactive committed changes where needed; retain lifecycle ownership and ordinary late-ASR handling. | Accepted matched operations complete; TaskEditor clears only waiting training commands; current TTS/cancellation boundary and SpeechOrchestrator ownership remain. | Depends on Stages 1–4. Test Apply→return, TaskEditor during TTS/match, latest UID on return, inactive local-effect suppression, stale-row refresh, and late events. Completion: active UI reflects confirmed state without component-owned active phrase identity. |
| 6. Remove task-state compatibility readers/writers | `TaskEditor.tsx`, `Score.tsx`, `Settings.tsx` if applicable, `settings.ts`, `TaskSnapshotRepository.ts`, debug/cloud consumers and focused integration tests. | Replace remaining task/cursor reads with AppContext-backed contracts; ensure full-settings serialization composes task fields from the confirmed store or otherwise cannot publish stale task data; retire settings task mirror only after repository-wide consumer search. | Existing persisted JSON shape, shared queue, transaction semantics, unrelated settings, and backward compatibility. | Depends on Stages 1–5. Test every former consumer and full-settings save after Apply/Next/direction change. Completion: one in-memory authoritative shared task/cursor/direction/phrase state and no stale settings write path. |

Do not merge these transfers into one rewrite. Each stage has an explicit prior contract and a regression gate.

## 10. Test Strategy

- `TrainingController.test.ts`: pure phrase selection, active selection publication, current cursor, both directions, empty/no task, Next wrap and error outcomes.
- `applyTaskUseCase.test.ts` and `appContextTaskSnapshot.test.ts`: post-persistence single publication, UID for both directions, empty task null, old state retained on persistence failure, and no speech wait.
- `MatchedOperationUseCase.test.ts`, `taskManager.test.ts`, `speechDbMatchedTransaction.test.ts`: retain Stage 4B atomic match persistence/publication behavior unchanged.
- `TrainerActions.test.ts`, `CommandExecutor.test.ts`, `CommandAsrSessionManager.test.ts`: single injected Next path and Repeat action behavior.
- Direction use case tests: persist-before-publish, selected independent cursor, active cancellation/restart, inactive no-start, and failure preserving old confirmed direction/UID.
- Activation/component-boundary tests: initial load, Apply return, TaskEditor return, external snapshot, inactive matched completion, phrase-row refresh, and normal late-ASR processing.
- `speechOrchestrator.test.ts`, `AsrServiceLifecycle.test.ts`, `AsrEventRouter.test.ts`, `trainingAsrResultHandler.test.ts`: preserve speech sequencing/session identity and ordinary event routing.
- `settingsTaskCursorPersistence.test.ts` and consumer-focused integration tests: ensure full-settings saves cannot restore stale task/cursor values after AppContext has advanced.

Use controlled promises for persistence, publication, cancellation, and speech-start ordering. Do not add timing delays or a broad React Native test framework solely for this work.

## 11. Out of Scope

- Changing `TrainingCommandQueue` ownership, FIFO/barrier semantics, matched transaction design, or Stage 4B intent/identity behavior.
- Adding receipts, `operationId`, `matched_operation`, deduplication, Apply-specific ASR filtering, or ErrorItems matched processing.
- Moving `speakAndListen()` into TrainingController or TrainerActions; changing SpeechOrchestrator’s architectural level.
- Making Apply wait for TTS/ASR, rolling back confirmed Apply state after speech failure, or adding a second task/direction/phrase store.
- Changing SQLite schema, persisted task JSON shape, repeated-token behavior, or existing ADR decisions.
- Moving display-only phrase index, comparison buffers, or UI state into AppContext.

## 12. Open Questions

These are implementation details not settled by the ADR; none changes the direction or Apply behavior required above.

1. What is the narrowest public AppContext publication contract for a phrase-only startup/reactivation selection, while Apply and direction transitions continue to publish task/direction/UID atomically in one operation?
2. What existing SpeechOrchestrator/service call should the direction use case use to signal cancellation of an in-flight loop? The ADR requires cancel/restart when active, but the current `speakAndListen()` API exposes a cancellation predicate rather than a returned cancellation handle.
3. During the legacy-reader migration, how should full-settings writes obtain unrelated settings while sourcing task/cursor/direction fields exclusively from AppContext, without treating the old `AppSettings` task values as authoritative?
4. Should initial phrase selection occur in the App composition flow immediately after `TaskManager.load()`, or in a TrainingController activation call made by the Trainer page? Both must complete before phrase-index mapping/speech starts; the exact trigger is not yet represented in the current API.
5. Should rapid repeated Next requests that arrive while a cursor commit is pending be processed in FIFO order or coalesced? The current component suppresses overlapping handler calls, while the queue itself does not coalesce.

### Reviewed files and functions

- `ArchitectureDecisionRecord.md` §§3.2, 3.7–3.8, 4.1, 5.1–5.6, 7.1–7.4, 8.
- `TaskTrainingArchitectureDesign.md`, `TaskTrainingImplementationAudit.md`, `TaskManagerContract.md` (historical/proposed statements compared against ADR and source).
- `App.tsx`, `src/application/AppContext.ts`, `AppReactContext.ts`, `TrainingController.ts`, `TaskManager.ts`, `TaskSnapshotRepository.ts`, `MatchedOperationUseCase.ts`, `ApplyTaskUseCase.ts`, `TrainingCommandQueue.ts`.
- `src/components/SpeechTrainerPhrase.tsx`, `matchedTrainerContinuation.ts`, `trainerTaskSubscription.ts`, `trainingAsrResultHandler.ts`, `src/helpers/getNextItemUid.ts`.
- `src/speech/flow/speechOrchestrator.ts`, `src/speech/actions/TrainerActions.ts`, command executor/session manager, ASR event router.
- `src/db/settings.ts`, `src/components/Settings.tsx`.
- `__tests__/TrainingController.test.ts`, `MatchedOperationUseCase.test.ts`, `applyTaskUseCase.test.ts`, `TrainerActions.test.ts`, command/session/orchestrator/ASR tests, `appContextTaskSnapshot.test.ts`, `taskCursorAdvance.test.ts`, `taskManager.test.ts`, `speechDbMatchedTransaction.test.ts`, `settingsTaskCursorPersistence.test.ts`, and `matchedTrainerContinuation.test.ts`.
