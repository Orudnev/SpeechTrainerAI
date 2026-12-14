# Apply Semantics and Shared AppContext State

**Status:** Revised target contract following the Apply/AppContext decision. Documentation only; the current implementation does not yet satisfy this contract.

## Current implementation findings

- `App.tsx` currently puts only `currPage` and `setCurrPage` in `AppContext`. It initializes ASR, renders the pages, and calls `saveAppSettingsToDb()` when navigating away from Settings. It does not currently provide shared task/training state or construct TaskManager, TrainingController, or ApplyTaskUseCase.
- Shared settings currently live in module-level `AppSettings` in `src/db/settings.ts`. `taskList`, `selectedTaskName`, `reverseMode`, and preferences are read through `getAppSettingValue()`. The persisted task and selected-task values are used from TaskEditor, task helpers, SpeechTrainerPhrase, Score, Settings, ASR services, charts/statistics, and debug helpers. This creates a singleton settings store, not an AppContext state contract.
- `SpeechTrainerPhrase.tsx` currently holds `items`, `phraseIndex`, speaking/listening/idle phase, comparison state, current word, ASR result data, and display state locally. It derives the current task phrase from the task cursor; no explicit shared `phraseUid` or `isTrainingActive` field was found.
- The trainer loop's `useEffect` calls `speakAndListen()` after TTS is ready, phrase data is present, and `ctx.currPage === 'main'`. App starts on `main`; there is no separate Start button. Restart therefore creates a new runtime/ASR session when these conditions become true; it cannot resume the prior process's speech operation identity.
- The current settings transaction deletes/reinserts the full `appSettings.settings` JSON row. `writeSettingsSnapshot()` can return `unknown`; TaskEditor currently throws `SettingsSnapshotOutcomeUnknownError` inside the shared `runTaskTrainingCommand()` path. The current queue recognizes `requiresReconciliation`, establishes a barrier, and the coordinator rereads/publishes the actual settings snapshot. That behavior is incompatible with the revised Apply policy if it publishes candidate B over prior AppContext state A. The current implementation must therefore not be described as already following the revised policy.
- `AsrSessionRegistry` accepts final/error events from sessions in `draining` state; stopped sessions are rejected. Physical drain/cleanup and logical invalidation are distinct. Immediate invalidation of an Apply-cancelled speech operation is a target requirement, not a current guarantee of this registry alone.

## Shared AppContext state and ownership

**AppContext is the single storage location for state consumed by more than one component.** It provides consistent values/read selectors and controlled publication. It is not a business service and must not contain task building, persistence, navigation algorithms, or speech lifecycle logic. Shared state must change through application-level operations and owner contracts; do not expose arbitrary setters.

| Shared value | Current evidence and consumers | Target operation owner | Target single storage |
|---|---|---|---|
| Task list, selected/active task view, `itemUids` | `settings.ts`; TaskEditor, task helpers, SpeechTrainerPhrase, Score, debug selectors | TaskManager owns task creation/update/delete/load and persistence | AppContext |
| `indf` / `indr` | Persisted per task; used by task helpers, editor, training and score paths | TaskManager owns cursor persistence operations; TrainingController/application flow requests navigation transitions | AppContext as part of the task values |
| `phraseUid` or equivalent current phrase identity | No explicit field currently; phrase is derived through local `phraseIndex` and task cursor | TrainingController owns phrase selection/navigation operations | AppContext |
| `reverseMode` | Settings, SpeechTrainerPhrase, Score, result calculations, ASR engine choice | Direction application operation persists and coordinates training/speech behavior | AppContext |
| `asrModelType`, `openAiApiKey` | Settings and `AsrService` | Shared settings operations | AppContext |
| `groupingPeriod`, `groupingScope` | Edited by BarChart; read by statistics helpers | Chart/settings operations | AppContext |
| `currPage` | Already in AppContext; consumed by SpeechTrainerPhrase | App navigation | AppContext |

`matched` is currently an operation/result flow, not an independent multi-component state value. Matched-word comparison state is local to `SpeechTrainerPhrase`/`SpeechCompareEngine`. `synonyms` has one current comparison-engine consumer. TTS readiness, phrase rows, phrase index, comparison buffers, current word, counters, and editor draft are currently local to one component/service and should stay local unless a multi-consumer requirement is established. This inventory does not imply these values already live in AppContext.

Responsibility is split between storage and operations:

- **AppContext:** single common storage and consistent read view; no domain or lifecycle logic.
- **TaskManager:** task operations, task-specific persistence, cursor transitions, and publication of confirmed task values into AppContext. It does not keep a duplicate authoritative task store.
- **TrainingController:** phrase navigation, matched training operations, training process/lifecycle, and coordination of speech cancel/start through its contract. It works with shared values; it does not keep duplicate copies of active task, cursor, phrase UID, or direction.
- **SpeechOrchestrator:** TTS, ASR, AudioCapture, and speech-operation lifecycle. It does not own task/training state.
- **ApplyTaskUseCase:** coordinates Apply across TaskManager and TrainingController; no independent shared-state copy.

## Apply scenarios

The decision boundary is publication of the new confirmed state into AppContext. Any Apply error before that publication is an application-level Apply failure. A failure after publication is a separate post-publication action failure and does not undo the confirmed task state.

### Scenario A — error before confirmed publication

For active task A and candidate B, any error before B is published means Apply failed:

1. Keep AppContext on A, including the previous phrase UID and cursor values.
2. Notify the user that Apply failed; do not publish or expose B as confirmed.
3. Do not determine whether this Apply's SQLite `COMMIT` happened. Do not add an Apply-specific operation ID, receipt, outcome record, or proof mechanism.
4. If the old speech operation was cancelled, retain/restore the previous training runtime state and, when required, start a new speech operation for A's previous phrase. Never resume the old operation.
5. Do not claim that the database was rolled back. If SQLite committed B but its result was lost, the database may contain B while AppContext remains A. No compensating transaction is authorized by this decision.

For the shared queue, the Apply error must be consumed inside the admitted Apply execution and returned as an ordinary application failure, not passed to the generic persistence reconciliation path. Otherwise the current queue/coordinator would recover and publish the persisted B snapshot, violating the decision to keep AppContext A. This is a target behavior; current TaskEditor/queue integration does not implement it. The queue remains the only FIFO owner. No Apply-specific recovery barrier is created. What later writes should do while SQLite may differ from AppContext is an open persistence/FIFO question.

### Scenario B — B published, later action fails

If persistence succeeds, B is published as the new confirmed AppContext state, and a subsequent action fails (for example phrase preparation or starting a new speech operation):

- Keep B current in AppContext; do not return to A or mark the persistence as failed.
- Handle/report the runtime action error separately from persistence.
- All components continue to read the single shared B state; do not allow stale local copies of A to drive commands.
- Do not send the error to `TrainingReconciliationCoordinator` and do not invent an automatic speech restart/retry API.
- Whether the existing FIFO blocks conflicting commands while a post-publication runtime action is incomplete remains unresolved. This is not an unknown-persistence barrier case.

No separate “synchronize TaskManager's active task copy into TrainingController's active task copy” operation is needed in the target architecture: both use the one shared AppContext state. Runtime phrase preparation and speech startup remain real operations that can fail independently.

### Scenario C — successful Apply

After persistence success is received, TaskManager supplies the confirmed B projection with `indf` and `indr` set to `0`. TrainingController resolves the first phrase in the selected direction or `null` for an empty task. The application publishes the combined task/cursor/phrase state to AppContext as one transition. When the current readiness conditions hold, a new speech operation starts. AppContext contains one state; no task snapshot is copied into a separate TrainingController store.

## Apply sequence

```mermaid
sequenceDiagram
  actor UI as TaskEditor
  participant UC as ApplyTaskUseCase
  participant Q as Existing TrainingCommandQueue
  participant TM as TaskManager operations
  participant Repo as Existing settings persistence
  participant DB as SQLite appSettings JSON
  participant Ctx as AppContext shared state
  participant TC as TrainingController operations
  participant SO as SpeechOrchestrator

  UI->>UC: submit prepared candidate B
  UC->>Q: enqueue Apply
  Q->>UC: admitted FIFO execution and context
  UC->>TC: capture prior runtime/speech information
  UC->>TC: logically invalidate and cancel old speech operation
  TC->>SO: cancel old operation; native cleanup may drain later
  UC->>TM: persist candidate B and reset both task cursors
  TM->>Repo: write full settings snapshot
  Repo->>DB: SQLite transaction
  DB-->>Repo: result / possible lost result
  Repo-->>TM: persistence outcome
  alt definite failure or unknown result before AppContext publication
    TM-->>UC: error; do not publish candidate B
    Note over Ctx: AppContext remains A with prior phraseUid and cursors
    Note over UC,DB: Do not probe whether COMMIT occurred; DB may contain B
    UC-->>Q: handle as ordinary Apply failure inside admitted command
    UC->>TC: retain/restore prior runtime state
    opt old operation was cancelled and prior phrase needs speech
      TC->>SO: start a new operation for A's phrase
    end
    UC-->>UI: notify Apply error
  else persistence success confirmed
    TM-->>UC: confirmed B projection; indf=0; indr=0
    UC->>TC: resolve phraseUid from B and direction
    TC-->>UC: first phrase UID or null
    UC->>Ctx: publish combined confirmed task/cursor/phrase state
    Note over Ctx,TC: One shared state; no independent task copies to synchronize
    alt later phrase/runtime/speech action succeeds
      opt TTS ready, phrase data loaded, page is main, and task is non-empty
        TC->>SO: start new speech operation with new identity
      end
      UC-->>UI: Apply succeeded
    else later action fails
      Note over Ctx: B remains confirmed; do not restore A
      UC-->>UI: report post-publication action error separately
      Note over Q: FIFO policy after this failure remains open
    end
  end
```

## Startup and speech identity

At startup, load and normalize persisted settings/task values and publish the resulting shared state into AppContext. `SpeechTrainerPhrase` then loads phrase rows and waits for `TtsService.waitReady()`. Its existing trainer-loop effect calls `speakAndListen()` when TTS is initialized, data is present, and `currPage` is `main` (the current initial page). Thus restart starts a **new** speech operation when those conditions are met. The operation from the previous process is not resumed. Do not describe startup as waiting for a nonexistent Start button, or claim a dedicated `isTrainingActive` state exists.

On Apply cancellation, speech-operation identity must become logically invalid for all updates to shared training state immediately. Physical ASR drain/native cleanup can finish later. The current `AsrSessionRegistry` accepts final/error events while a session is `draining`, so controller/event-boundary invalidation must reject those old events before they can change AppContext. This target contract does not claim the current registry already does so.

## Queue and reconciliation boundaries

The existing `TrainingCommandQueue` remains the sole FIFO/barrier owner, and `TrainingReconciliationCoordinator` remains the sole persistence-reconciliation owner for operations covered by the generic reconciliation contract. Neither owns TrainingController lifecycle; neither becomes a second queue/retry owner.

For Apply, the revised policy explicitly does not ask the coordinator to establish whether the Apply committed. The Apply failure must be normalized inside the active queue execution so the runtime does not see `{status:'unknown'}` or a `requiresReconciliation` exception for this Apply. This leaves the queue free to finish the failed command and continue FIFO with AppContext A. The possible DB/AppContext divergence is acknowledged and is not repaired by this decision.

For other uncertain persistence operations, retain the existing barrier, persisted snapshot recovery, and confirmed shared-state publication before barrier release. Recovery must not replay business effects. Any future matched-operation evidence remains governed by ADR §8; it is not reused for Apply.

## Remaining unresolved questions

1. If an Apply COMMIT is unknown and AppContext remains A while SQLite may contain B, may later queued operations proceed using A? How should later full-settings writes or app-exit flushes avoid unexpected overwrite/divergence? No proof, compensation, or new barrier was chosen.
2. If B is already published but phrase preparation or speech startup fails, should the existing FIFO block conflicting operations? Who presents/resolves that error? No retry API or automatic speech restart is authorized.
3. If restoration of A's runtime after a pre-publication Apply error fails, how is that reported and how should the queue proceed? The Apply decision says preserve A, but does not fully specify runtime recovery policy.
4. Which concrete AppContext provider/selector/publication contract will hold shared values while keeping arbitrary setters and domain logic out of the provider?
5. Confirm the post-restart automatic start policy. Current implementation starts a new speech operation under existing readiness conditions; no old operation identity is resumed.
6. What controller-level mechanism immediately invalidates all late events while native ASR may still be draining? Current registry alone does not meet this target.

## Readiness

This document records the accepted Apply error policy and AppContext ownership principle, but the architecture is not fully implementation-ready. The AppContext publication contract, handling of possible database divergence after unknown Apply COMMIT, FIFO policy after post-publication errors, and immediate stale-event invalidation still need implementation-level decisions. No Apply-specific commit proof is required under the accepted policy.
