> **Historical / superseded target proposal — Stage 04 takes precedence.** This document was written under the earlier persistence-before-publication model. Its diagrams, proposed contracts, and recommendations about waiting for SQLite before publishing AppContext (or keeping the prior AppContext snapshot on a write failure) are no longer normative. The accepted target is AppContext-first publication followed by enqueueing an immutable payload to the FIFO `PersistenceCoordinator`; persistence retries do not rerun business logic, and retry exhaustion triggers fatal shutdown without rolling AppContext back. Use `ArchitectureDecisionRecord.md` §§4, 5–8, 10 and 12 and `TaskManagerContract.md` as the current contract. Stage 04 is a target architecture; verify current production code independently.

---

# Apply Semantics and Shared AppContext State

**Status:** Revised target contract following the Apply/AppContext decision. Documentation only; the current implementation does not yet satisfy this contract.

## Current implementation findings

- `App.tsx` currently puts only `currPage` and `setCurrPage` in `AppContext`. It initializes ASR, renders the pages, and calls `saveAppSettingsToDb()` when navigating away from Settings. It does not currently provide shared task/training state or construct TaskManager, TrainingController, or ApplyTaskUseCase.
- Shared settings currently live in module-level `AppSettings` in `src/db/settings.ts`. `taskList`, `selectedTaskName`, `reverseMode`, and preferences are read through `getAppSettingValue()`. The persisted task and selected-task values are used from TaskEditor, task helpers, SpeechTrainerPhrase, Score, Settings, ASR services, charts/statistics, and debug helpers. This creates a singleton settings store, not an AppContext state contract.
- `SpeechTrainerPhrase.tsx` currently holds `items`, `phraseIndex`, speaking/listening/idle phase, comparison state, current word, ASR result data, and display state locally. It derives the current task phrase from the task cursor; no explicit shared `phraseUid` or `isTrainingActive` field was found.
- The trainer loop's `useEffect` calls `speakAndListen()` after TTS is ready, phrase data is present, and `ctx.currPage === 'main'`. App starts on `main`; there is no separate Start button. Restart therefore creates a new runtime/ASR session when these conditions become true; it cannot resume the prior process's speech operation identity.
- The current settings transaction deletes/reinserts the full `appSettings.settings` JSON row. `writeSettingsSnapshot()` can return `unknown`; TaskEditor currently throws `SettingsSnapshotOutcomeUnknownError` inside the shared `runTaskTrainingCommand()` path. The current queue recognizes `requiresReconciliation`, establishes a barrier, and the coordinator rereads/publishes the actual settings snapshot. That behavior is incompatible with the revised Apply policy if it publishes candidate B over prior AppContext state A. The current implementation must therefore not be described as already following the revised policy.
- `AsrSessionRegistry` accepts final/error events from sessions in `draining` state; stopped sessions are rejected. `SpeechTrainerPhrase` routes accepted events through the ordinary recognition handler; Apply-specific immediate invalidation is not required.
- The TaskEditor transition boundary is now implemented: `App.tsx` clears queued commands tagged as training; the runtime leaves active work and unrelated queued application commands alone. `SpeechTrainerPhrase` cancels the old loop continuation without stopping an in-flight TTS, so the old `speakAndListen()` call returns before starting ASR.

## Shared AppContext state and ownership

**AppContext is the single storage location for state consumed by more than one component.** It provides a consistent read view and atomic publication for a coordinated transition. It is not a business service and must not contain task building, persistence, navigation algorithms, or speech lifecycle logic. Component operation ownership remains; no additional per-field access-control system or specific publication API is prescribed.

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

Persistence must return success to the caller before AppContext is published. Any persistence error before successful return is an application-level Apply failure. A failure after atomic publication is handled separately and does not undo confirmed task state.

### Scenario A — error before confirmed publication

For active task A and candidate B, a persistence error before successful return means Apply failed:

1. Keep AppContext on A, including the previous phrase UID and cursor values.
2. Notify the user that Apply failed; do not publish or expose B as confirmed.
3. Do not determine whether this Apply's SQLite `COMMIT` happened. Do not add an Apply-specific operation ID, receipt, outcome record, or proof mechanism.
4. Apply has not yet performed TrainingController or speech operations, so the previous training runtime remains untouched.
5. Do not claim that the database was rolled back. If SQLite committed B but its result was lost, the database may contain B while AppContext remains A. No compensating transaction is authorized by this decision.

For the shared queue, the Apply error must be consumed inside the admitted Apply execution and returned as an ordinary application failure, not passed to generic persistence reconciliation. Otherwise the current queue/coordinator may recover and publish persisted B, violating the decision to keep AppContext A. The current implementation does not yet meet this policy: the unknown typed error is recognized by the generic runtime and triggers recovery. The queue remains the only FIFO owner. No Apply-specific recovery barrier is created. A later full-settings write formed from AppContext A may persist A over physical B; that is expected because the latest application-confirmed state has priority. No special write protection or recovery is introduced.

### Scenario B — B published, later action fails

If persistence succeeds, B is published as the new confirmed AppContext state, and a subsequent action fails (for example phrase preparation or starting a new speech operation):

- Keep B current in AppContext; do not return to A or mark the persistence as failed.
- Handle speech/TTS errors through the existing speech-operation architecture; they are not specific to Apply.
- All components continue to read the single shared B state; do not allow stale local copies of A to drive commands.
- Do not roll back B or introduce Apply-specific automatic restart/retry.
- Activating TaskEditor clears waiting training commands; an in-flight TTS may finish naturally, while its chain must not start an obsolete next stage such as ASR for the old phrase. No separate Apply FIFO block is introduced.

No separate “synchronize TaskManager's active task copy into TrainingController's active task copy” operation is needed in the target architecture: both use the one shared AppContext state. Runtime phrase preparation and speech startup remain real operations that can fail independently.

### Scenario C — successful Apply

After persistence returns success to the caller, the application atomically publishes confirmed B, `indf=0`, `indr=0`, and resulting phrase identity to AppContext. Include `reverseMode` only if changed by this transition. Required TrainingController and speech operations follow publication. AppContext contains one shared state; no task snapshot is copied into a separate TrainingController store.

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
  UC->>TM: persist candidate B and reset both task cursors
  TM->>Repo: write full settings snapshot
  Repo->>DB: SQLite transaction
  DB-->>Repo: result / possible lost result
  Repo-->>TM: persistence outcome
  alt persistence returns an error (including unknown outcome)
    TM-->>UC: error; do not publish candidate B
    Note over Ctx: AppContext remains A with prior phraseUid and cursors
    Note over UC,DB: Do not probe whether COMMIT occurred; DB may contain B
    UC-->>Q: handle as ordinary Apply failure inside admitted command
    UC-->>UI: notify Apply error
  else persistence success confirmed
    TM-->>UC: confirmed B projection; indf=0; indr=0
    UC->>Ctx: atomically publish confirmed task/cursors/phraseUid
    Note over Ctx: Include reverseMode only if changed by this transition
    Note over Ctx,TC: One shared state; no independent task copies to synchronize
    UC->>TC: perform required post-publication training operation
    alt later phrase/runtime/speech action succeeds
      opt TTS ready, phrase data loaded, page is main, and task is non-empty
        TC->>SO: start new speech operation with new identity
      end
      UC-->>UI: Apply succeeded
    else later action fails
      Note over Ctx: B remains confirmed; do not restore A
      UC-->>UI: report post-publication action error separately
    end
  end
```

## Startup and speech identity

At startup, load and normalize persisted settings/task values and publish the resulting shared state into AppContext. `SpeechTrainerPhrase` then loads phrase rows and waits for `TtsService.waitReady()`. Its existing trainer-loop effect calls `speakAndListen()` when TTS is initialized, data is present, and `currPage` is `main` (the current initial page). Thus restart starts a **new** speech operation when those conditions are met. The operation from the previous process is not resumed. Do not describe startup as waiting for a nonexistent Start button, or claim a dedicated `isTrainingActive` state exists.

An ASR event arriving after a task transition may be handled by the ordinary recognition/comparison flow against the current phrase. Apply adds no special late-event filter or immediate logical invalidation. The current registry accepts final/error events from draining sessions; downstream consumers apply existing checks, so the registry alone is not a guarantee that all such events are ignored.

## Queue and reconciliation boundaries

The existing `TrainingCommandQueue` remains the sole FIFO/barrier owner, and `TrainingReconciliationCoordinator` remains the sole persistence-reconciliation owner for operations covered by the generic reconciliation contract. Neither owns TrainingController lifecycle; neither becomes a second queue/retry owner.

For Apply, the revised policy does not ask the coordinator to establish whether Apply committed. The Apply failure must be normalized inside the active queue execution so the runtime does not see `{status:'unknown'}` or a `requiresReconciliation` exception for this Apply. Later writes may use the current AppContext A and persist it over physical B; this is expected, and no special barrier or write protection is introduced.

For other uncertain persistence operations, retain the existing barrier, persisted snapshot recovery, and confirmed shared-state publication before barrier release. Recovery must not replay business effects. Any future matched-operation evidence remains governed by ADR §8; it is not reused for Apply.

## Remaining architectural questions

The Apply and AppContext decisions in this document are settled. Open questions outside those decisions remain listed in `TaskManagerContract.md` (including Save as selection, cloud replacement policy, task identity/deletion, cursor normalization, and the exact matched-transaction seam). This document does not prescribe an atomic-publication method name.

## Readiness

This document records the accepted Apply semantics and AppContext ownership principle. The TaskEditor activation boundary has been implemented in the shared runtime and trainer loop. Other Stage 1/2 gaps remain, including legacy UI persistence paths and the absence of TrainingController. No Apply-specific commit proof is required.
