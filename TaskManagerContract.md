# TaskManager Contract and Migration Analysis

**Stage:** 3.2 analysis only
**Status:** Proposed contract; no production behavior is changed by this document.

## 1. Executive summary

The persisted task state is currently embedded in the `taskList` and `selectedTaskName` fields of the full `AppSettings` JSON snapshot. There is no TaskManager, task repository, or immutable task subscription API yet. The `settings.ts` module is the current in-memory publisher and persistence boundary for these fields.

The current code already has a shared `TrainingCommandQueue` runtime and `TrainingReconciliationCoordinator`. Task settings commits and cursor projections use the shared queue and the SQLite `appSettings` transaction. Cursor projection is persisted before `publishTaskList` exposes it. This is materially different from the historical audit, which describes an older implementation where those pieces were absent and cursor state advanced after persistence failure.

AppContext is the target single storage location for shared application state. TaskManager owns task operations and task-specific persistence, including cursor transitions, but not a separate authoritative copy of task values. TrainingController owns training navigation and lifecycle operations, but does not keep independent copies of shared task, phrase, or direction values. Apply remains an application use case coordinating TaskManager, shared-state publication, and TrainingController/SpeechOrchestrator effects.

The current AppContext contains only `currPage`; the shared-state model below is target architecture. Important unresolved decisions include Save as activation semantics, deletion of the selected/last task, the current name-based task identity, persistence divergence after an Apply error at an uncertain COMMIT boundary, and FIFO policy after a post-publication speech/runtime error. The ADR is authoritative where it differs from this supplementary contract.

## 2. Sources and authority

- `ArchitectureDecisionRecord.md` is the architectural authority for this analysis. It identifies itself as a reconstructed draft pending review, but the Stage 3.2 brief explicitly designates it as the source of truth.
- `TaskTrainingArchitectureDesign.md` supplies implementation detail where it is consistent with the ADR.
- `TaskTrainingImplementationAudit.md` is historical. Its claims that the ADR, queue, and reconciliation coordinator are absent, and that cursor persistence failures still advance memory, do not match the current checkout. No contract below relies on those claims.
- Current behavior was verified directly in the source files listed in Section 7.

## 3. Architectural boundaries

### TaskManager owns task operations

- Creating, updating, deleting, loading, and persisting task records through application commands.
- Task configuration: topics and item-count limits.
- The generated `itemUids` projection and task creation/update/deletion.
- Persisting task cursor transitions (`indf` and `indr`) after command admission.
- Compatibility operations on the existing `ErrorItems` task, without creating a new result/error subsystem.
- Loading, normalizing, persisting, and publishing immutable confirmed task snapshots through the existing settings storage format.

TaskManager does not own a separate confirmed in-memory copy: after persistence succeeds it publishes task values into AppContext, which is their single shared storage location.

### TrainingController owns training operations and lifecycle

- Phrase navigation, matched training operations, and coordination of training lifecycle changes.
- Using the shared `phraseUid`, task/cursor, and direction values through AppContext/application contracts; it must not maintain independent authoritative copies.
- Requesting task cursor transitions through the task/application contract; TaskManager persists them.
- Coordinating cancellation and start of speech operations through SpeechOrchestrator's public contract.

TrainingController does not own task persistence or speech internals, and it does not own a second copy of the active task, cursors, `phraseUid`, or `reverseMode`.

### AppContext stores shared state

AppContext provides one consistent read view of values used by multiple components. It contains state and selectors, not task-building, persistence, navigation, or speech business logic. State changes flow through application-level operations and owner contracts; do not expose arbitrary setters.

The current code inventory for the target shared store is:

- `taskList`/selected task/active-task view, `itemUids`, and `indf`/`indr`: consumed by TaskEditor, SpeechTrainerPhrase, Score, task helpers, and debug selectors. TaskManager owns operations/persistence; AppContext stores the confirmed value.
- `reverseMode`: consumed by Settings, SpeechTrainerPhrase, Score, result calculations, and ASR engine selection. Direction change uses the direction application operation; AppContext stores the confirmed value.
- `phraseUid` or equivalent current phrase identity: needed by TrainingController and training UI; it is currently derived from local `phraseIndex` and task cursor.
- `asrModelType` and `openAiApiKey`: consumed by Settings and AsrService.
- `groupingPeriod` and `groupingScope`: edited in BarChart and read by statistics helpers.
- `currPage`: already stored in AppContext and consumed by SpeechTrainerPhrase.

`matched` is currently an operation/result flow, not a separate multi-component state field; matched-word state is local to SpeechTrainerPhrase/SpeechCompareEngine. `synonyms`, TTS readiness, phrase rows, phrase index, comparison buffers, current word, counters, and TaskEditor draft currently have only one component/service consumer and remain local unless a multi-consumer need is established.

The `indf`/`indr` values are persisted task progress. TaskManager owns their persistence operations; AppContext stores the one confirmed value; TrainingController owns navigation operations and requests cursor transitions through the application command contract. The shared `phraseUid` describes the current runtime phrase and is also stored once in AppContext.

`reverseMode` remains a training-direction setting controlled by `SetTrainingDirectionUseCase`, not TaskManager. AppContext stores its confirmed value. A direction selects the applicable cursor; it does not reorder `itemUids`.

## 4. Components and dependencies

```mermaid
flowchart LR
  Context[AppContext<br/>single shared state store]
  UI[TaskEditor UI<br/>local draft and preview] -->|apply command| Apply[ApplyTaskUseCase]
  UI -->|save-as command| TaskCommands[Task mutation application commands]
  UI -->|read shared state| Context
  Score[Score UI] -->|read shared state| Context
  Debug[Debug and cloud sync UI] -->|read or external-replace command| TaskCommands

  Apply -->|one shared command admission| Queue[TrainingCommandQueue runtime]
  TaskCommands -->|same shared command admission| Queue
  Training[TrainingController] -->|Next / matched intent ports| TrainingCommands[Training application use cases]
  TrainingCommands -->|same shared command admission| Queue
  Queue --> TM[TaskManager operations]
  TM -->|repository port| Repo[Existing settings persistence boundary]
  TrainingCommands -->|prepare matched task patch| TM
  TrainingCommands -->|single matched transaction: phrase + result + task patch + receipt| Repo
  Repo --> DB[(appSettings.settings JSON<br/>SQLite transaction)]
  DB --> Repo
  Repo -->|newly committed task values| TM
  TM -->|publish confirmed task state for task-only operations| Context
  TM -->|confirmed task projection for Apply| Apply
  Apply -->|coordinate runtime operation| Training[TrainingController operations]
  Training -->|resolve phrase identity through contract| Apply
  Apply -->|publish combined confirmed task + phrase state| Context
  Training --> Speech[SpeechOrchestrator]
  Speech --> ASR[ASR / TTS services]

  Queue -. unknown outcome for covered operations .-> Coordinator[TrainingReconciliationCoordinator]
  Coordinator -. persistence recovery for covered operations .-> Repo
  Coordinator -. recovered generic state only where applicable .-> Context
```

The diagram shows the target boundaries. `App.tsx` is currently a UI composition root whose `AppContext` contains only `currPage`; it initializes ASR, registers debug API, renders pages, and saves generic settings when leaving Settings. It does not yet construct TaskManager, TrainingController, or Apply use cases. Composition must expand the context store and inject shared command admission into state-changing application operations. AppContext is storage/read access, not a new business service.

The queue serializes task mutations with cursor, direction, matched, Apply, and external replacement commands. TaskManager receives the active branded command context; it does not call `runTaskTrainingCommand` from inside a command, which would risk nested admission/deadlock. Apply coordinates TaskManager persistence/publication and TrainingController runtime/speech operations over AppContext's shared state; it does not synchronize independent task copies. `TrainingReconciliationCoordinator` remains the generic persistence recovery owner for operations covered by reconciliation, not a controller lifecycle owner.

Under the revised Apply policy, an Apply error is handled as an application-level failure before a candidate is published; the Apply path must not pass its unknown persistence result to the coordinator in a way that adopts candidate B. The shared queue/coordinator reconciliation mechanism remains for other operations whose contracts require recovery.

## 5. Apply, Save as, and Reload

### Apply sequence

```mermaid
sequenceDiagram
  actor UI as TaskEditor
  participant UC as ApplyTaskUseCase
  participant Q as Shared TrainingCommandQueue
  participant Ctx as AppContext shared state
  participant TC as TrainingController
  participant SO as SpeechOrchestrator
  participant TM as TaskManager
  participant Repo as Existing settings repository boundary
  participant DB as SQLite appSettings JSON

  UI->>UC: execute(immutable prepared projection)
  UC->>Q: enqueue Apply
  Q->>UC: run in FIFO slot with active context
  UC->>TC: capture prior speech/runtime information
  UC->>TC: logically invalidate and cancel current speech operation
  TC->>SO: cancel current speech operation
  SO-->>TC: cancellation boundary reached
  UC->>TM: commit projection (active context)
  TM->>Repo: persist task list + selected name; reset both applied cursors
  Repo->>DB: transaction writes full existing settings snapshot
  DB-->>Repo: committed / not committed / unknown
  Repo-->>TM: persistence outcome
  alt error before candidate publication (definite failure or unknown persistence result)
    TM-->>UC: error; do not publish candidate B
    Note over Ctx: Keep previous confirmed task A, phraseUid, and cursors unchanged
    Note over UC,DB: Do not investigate whether this Apply's COMMIT occurred; DB may nevertheless contain B
    UC-->>Q: complete Apply as application failure; do not trigger Apply reconciliation
    UC->>TC: retain/restore previous runtime state
    opt old speech operation was cancelled and prior training requires speech
      TC->>SO: start a new operation for A's previous phrase
    end
    UC-->>UI: report Apply error
  else persistence success confirmed
    TM-->>UC: confirmed B projection; indf=0; indr=0
    UC->>TC: resolve shared phraseUid from B and direction
    TC-->>UC: first phrase UID or null
    UC->>Ctx: publish confirmed B and phraseUid as one state transition
    Note over Ctx,TC: TrainingController and UI read one shared state; no task snapshot copy is synchronized
    alt post-publication action succeeds
      opt TTS ready, phrase data loaded, current page is main, and B is non-empty
        UC->>SO: start a new speech operation for B's selected phrase
      end
      UC-->>UI: Apply succeeded
    else phrase preparation or speech start fails
      Note over Ctx: B remains the new confirmed shared state; never restore A
      UC-->>UI: report post-publication action error separately
    end
  end
  Note over TM,SO: TaskManager never owns TrainingController or SpeechOrchestrator lifecycle.
```

The diagram distinguishes three outcomes. **A — Error before confirmed publication:** any Apply error is an application failure, including an unknown COMMIT result. AppContext retains A, its previous phrase UID, and cursors; the user is notified; the candidate is not published. The app does not attempt Apply-specific outcome proof or reconciliation. SQLite may contain B if COMMIT happened, so this policy does not claim physical rollback. If speech was cancelled, a new operation for A may be started; the cancelled operation is never resumed.

**B — Persistence succeeded and a later action failed:** once B is published as confirmed shared state, errors preparing the current phrase or starting speech do not roll B back. AppContext remains the only common task/phrase/direction store; components must not continue from private stale copies. Do not invent automatic speech retry. Whether the FIFO should block conflicting commands while a post-publication action is incomplete remains open.

**C — Successful Apply:** after persistence confirmation TaskManager supplies the confirmed B projection with both cursors reset to `0`; TrainingController resolves the phrase UID; the application publishes the combined B/cursor/phrase state to AppContext as one transition. The current automatic training loop starts a new speech operation when TTS is initialized, phrase data is loaded, and the page is `main`; no Start button or `isTrainingActive` flag is assumed.

The current TaskEditor resets cursors when the dropdown changes, but ordinary edits can preserve them in the draft. The target Apply operation performs the reset as part of publishing the newly confirmed state. Apply errors are consumed as application failures and must not enter the coordinator's generic recovered-snapshot publication path. Reconciliation remains available through the existing queue/coordinator for other persistence operations.

On speech cancellation, the operation identity must become logically invalid for training-state changes immediately; native ASR drain/cleanup may finish later. The current `AsrSessionRegistry` accepts final/error events while a session is `draining`, so current behavior alone does not meet immediate invalidation. This is a target requirement, not a claim about the implementation.

### Save as sequence

```mermaid
sequenceDiagram
  actor UI as TaskEditor
  participant App as SaveAs application command
  participant Q as Shared TrainingCommandQueue
  participant TM as TaskManager
  participant Repo as Existing settings repository boundary
  participant DB as SQLite appSettings JSON
  participant TC as TrainingController

  UI->>UI: validate name; freeze draft and preview UIDs
  UI->>App: saveAs(input, selection policy)
  App->>Q: enqueue Save as
  Q->>App: run in FIFO slot with active context
  App->>TM: create task from explicit projection
  TM->>TM: validate identity; initialize indf/indr to zero
  TM->>Repo: persist new task and selection policy
  Repo->>DB: transaction writes existing full settings snapshot
  DB-->>Repo: committed / not committed / unknown
  Repo-->>TM: persistence outcome
  alt not committed
    TM-->>App: failure; old confirmed snapshot remains
    App-->>UI: failure; keep draft available
  else committed
    TM-->>App: immutable confirmed snapshot
    opt policy selects the new task
      App->>TC: coordinate selection through the approved training sync path
    end
    App-->>UI: committed snapshot
  end
```

Save as is task creation and persistence. TaskEditor owns form validation and the draft; TaskManager owns the created record and confirmed selected name. The UI must not display a selected task as confirmed before persistence succeeds. Whether Save as changes the confirmed selected name is not settled by the ADR. The current TaskEditor does select the new task after saving; the technical design identifies the policy as open. This document therefore requires the caller to provide an explicit selection policy until that decision is recorded. A selection change that affects training must be synchronized outside TaskManager.

### Reload sequence

```mermaid
sequenceDiagram
  actor UI as TaskEditor
  participant TM as TaskManager
  participant TC as TrainingController

  UI->>TM: getSnapshot()
  TM-->>UI: latest immutable confirmed snapshot
  UI->>UI: discard local draft; rebuild editor draft and preview
  Note over UI,TC: Reload is read-only and does not Apply or change training state.
```

Reload in TaskEditor should discard the local editor draft and reconstruct it from TaskManager's latest confirmed snapshot. A standalone TaskManager `reload()` method would duplicate `getSnapshot()` while the manager is current. Initial hydration and an explicit external database refresh are distinct operations and must go through the existing queued load/replacement path. This distinction avoids turning a UI Reload into an accidental training Apply.

## 6. Current state and proposed model

| State | Current location and authority | Proposed operation owner and single storage |
|---|---|---|
| Task list | `AppSettings.taskList`, serialized inside `appSettings.settings`; current publisher in `settings.ts` | TaskManager owns task operations/persistence; AppContext stores the one confirmed list; repository keeps the same JSON format |
| Selected/active task | `AppSettings.selectedTaskName`; normalized against task list | TaskManager owns selection operations; AppContext stores the single confirmed selected/active task view; draft selection stays local to TaskEditor |
| Task identity | `LearnTask.name`; no persisted ID field | Use name as compatibility identity initially; reject ambiguous duplicate names for mutations. Adding stable IDs requires a separate storage decision |
| Topics and limits | Each persisted `LearnTask` (`selectedTopics`, `plannedDayItemCount`, `maxFreshItemCount`) | TaskManager-owned task definition; editor edits a local draft |
| `itemUids` | Persisted task projection built by `taskBuilder.ts` from phrase items and explicit inputs | TaskManager-owned confirmed projection; `buildTaskItems` remains the pure domain function |
| `indf` / `indr` | Persisted on each `LearnTask`; cursor projection helpers and queue-backed persistence in `getNextItemUid.ts` / `settings.ts` | TaskManager owns cursor operations/persistence; AppContext stores the single confirmed cursor values as part of task state; TrainingController/use cases request transitions |
| ErrorItems | A normal `LearnTask` named `ErrorItems`, with UIDs and the legacy limit in the same task list | Compatibility task inside TaskManager's confirmed state, not a separate error store |
| Editor draft | TaskEditor React state/refs; preview currently uses cloned settings and phrase arrays | TaskEditor-owned transient `TaskDraft`; no publication or persistence until Apply/Save as |
| Current phrase identity | No explicit persisted `phraseUid`; currently derived from `phraseIndex`, settings, and phrase rows in `SpeechTrainerPhrase` | TrainingController owns phrase-navigation operations; AppContext stores one shared `phraseUid` or equivalent. No independent task/controller copies |
| Runtime training presentation | `SpeechTrainerPhrase` local phase, ASR activity, comparison buffers, current word, and display counters | TrainingController owns training process/lifecycle operations; UI presentation buffers stay local. Put a value in AppContext only if more than one component consumes it |
| Direction | `AppSettings.reverseMode`; read by Settings, SpeechTrainerPhrase, Score and `AsrService` | Direction application operation owns persistence/lifecycle coordination; AppContext stores the single confirmed value |
| Other shared preferences | `asrModelType`, `openAiApiKey` (Settings/AsrService); `groupingPeriod`, `groupingScope` (BarChart/statistics); `currPage` (already in AppContext) | AppContext stores one value per shared parameter; respective settings/navigation operations own changes |
| Confirmed revision | `settings.ts` process-local `confirmedTaskSettingsRevision` and command generation; not persisted | Carry revision with the single AppContext state publication/read contract to reject stale prepared operations. Keep scope process-local unless ADR/storage decision requires durable revisions |
| Phrase data/results | `phrases` and `result` tables in speech DB | Phrase repository / matched application flow; outside TaskManager |

The task projection contains task definitions, selected name, task cursors, `revision`, and `commandGeneration`, but AppContext is the only shared store. `reverseMode` and `phraseUid` are separate shared AppContext values, not independent fields owned by TaskManager or TrainingController. A `PreparedTaskProjection` carries its `baseRevision` and target task identity so a stale projection can be rejected or rebuilt inside the admitted Apply command. No mutation may retain a reference to caller arrays or expose writable internal objects. Use readonly types plus isolated copies (and optionally development-time freezing).

There is currently no `TaskDraft` domain object. Keeping drafts in TaskEditor is consistent with ADR §3.6 and avoids making TaskManager own UI editing state.

## 7. Current call-site inventory

The entries below are active source call sites found by repository-wide search. Commented-out debug snippets are called out separately and are not treated as live consumers.

| File / function | Reads | Writes / side effects | Current responsibility | Future owner / route |
|---|---|---|---|---|
| `src/db/settings.ts`: defaults, `normalizeTaskList`, `normalizeSelectedTask`, `normalizeSettingsObject` | Persisted/legacy task settings and defaults | Creates normalized DTO copies; repairs missing cursors to `0`; ensures selected name falls back when not found | Settings format compatibility and normalization | Repository/TaskManager boundary; preserve existing JSON format and normalization unless a separate migration decision changes it |
| `src/db/settings.ts`: `getAppSettingValue`, `getSelectedTask`, `getSelectedTaskTopics`, `getConfirmedTaskSettingsSnapshot` | Task list, selected name, revision, command generation | None; getters return cloned values | Existing read facade; `getSelectedTask` and topic helpers are selectors | Replace consumers with TaskManager snapshot/selectors; keep generic settings access for unrelated keys |
| `src/db/settings.ts`: `publishTaskList`, `publishTaskSettings`, `publishCommandSettingsSnapshot`, `publishRecoveredSnapshot` | Proposed or recovered task/settings snapshots and active command context | Publishes cloned list/name, increments in-memory revision/generation | Current confirmed-state publication | TaskManager becomes the sole task snapshot publisher. Recovery publication must update it before queue barrier release |
| `src/db/settings.ts`: `setAppSettingValue` | Setting name/value | Queued generic setting update; explicitly rejects `taskList`, `selectedTaskName`, and `reverseMode` | Non-task setting mutation guard and shared queue admission | Keep task fields private to TaskManager; reverse mode remains SetTrainingDirectionUseCase |
| `src/db/settings.ts`: `loadAppSettingsFromDb`, `saveAppSettingsToDb`, `applyAppSettingsPayload` | Full serialized settings | Load/publish, full snapshot persistence, or queued full-payload replacement | Shared settings loading, saving, cloud/external replacement | Route task loading and external replacement through TaskManager/repository in the same queue. Generic save must not become a parallel task writer |
| `src/db/settings.ts`: `saveTaskSettingsProjectionToDb`, `commitTaskSettingsProjection` | Task list/name projection plus current other settings | Transactionally writes full settings JSON; wrapper publishes after confirmed commit | TaskEditor Apply/Save as persistence operation | Internal repository operation used only by TaskManager within the admitted application command |
| `src/db/settings.ts`: `saveTaskCursorProjectionToDb` | Projected list, current full settings, cancellation and queue context | Writes full settings snapshot in SQLite transaction; supports cancellation compensation and unknown result | Cursor persistence boundary | Repository call behind TaskManager cursor commit; preserve cancellation/unknown outcome behavior |
| `src/helpers/getNextItemUid.ts`: `getItemUid`, `GetLearnTaskUid`, `getTaskItemIndex`, `getSelectedTaskTopics` consumers | Selected task/name, cursor, UID list, phrase items | None | Reads active task and resolves current UID/index | Pure selectors consume explicit TaskManager/TrainingController snapshots; remove singleton lookup from `getItemUid` |
| `src/helpers/getNextItemUid.ts`: `getNextTaskCursor`, `projectTaskCursor`, `advanceTaskCursorIfActive` | Current task/list, direction, cancellation, persistence port and context | Computes proposed cursor; calls queue; on commit publishes through `publishTaskList` | Cursor transition and persistence | TaskManager commits standalone cursor projections for Advance; Matched prepares a task patch for its shared transaction and must not call the standalone transition. TrainingController consumes the confirmed result. Do not move `phraseUid` here |
| `src/helpers/getNextItemUid.ts`: `CreateTask`, `createTaskItems`, `convertToTaskDisplayItem` | Explicit item inputs for new functions; legacy wrapper uses system time | Pure selected result / presentation row | Task domain selection and preview presentation (with compatibility wrapper retained) | `taskBuilder` remains domain; display conversion remains presentation; no cursor ownership |
| `src/tasks/taskBuilder.ts`, `taskScoring.ts` | Items, topics, ErrorItems UIDs, limits, direction, explicit `now` | Returns selected items / score | Pure Task Domain | Remains a dependency-free domain capability; TaskManager can delegate projection building |
| `src/components/TaskEditor.tsx`: settings loader, `calculateTaskEditorTableData`, input handlers | Settings clone, loaded phrases, local selection, ErrorItems UID list, direction | Local task list/draft, preview rows, reset cursor values in draft | UI draft, topic/limit selection, preview | TaskEditor retains draft and rendering; reads confirmed TaskManager snapshot and calls application commands |
| `src/components/TaskEditor.tsx`: `applyTaskPreview` | Local task list and selected draft name | Current path calls `commitTaskSettingsProjection`; target path delegates to Apply operation | Current Apply saves projection but does not coordinate TrainingController or speech | `ApplyTaskUseCase` coordinates cancellation, TaskManager persistence/publication into AppContext, and TrainingController speech/runtime operations; handles any pre-publication error as failure without generic Apply reconciliation |
| `src/components/TaskEditor.tsx`: `saveTaskAs` | Local name/config/preview and task list | Adds record with both cursors `0`; persists list and new selected name; UI changes its local selection before write succeeds | Current Save as creates and selects task | TaskManager creates and persists; explicit activation policy and any training sync must be decided outside manager |
| `src/components/TaskEditor.tsx`: `reloadTaskPreview` | Loaded settings/phrases | Reloads singleton from DB; restores local editor state and resets cursors only in calculated local projection | UI draft reload; does not explicitly persist reset projection | Read latest manager snapshot and rebuild/discard draft; no training operation. Current use of the pre-load `allItems` closure is a stale-data defect to fix during UI migration, not this contract-only stage |
| `src/components/TaskEditor.tsx`: `handleTaskSelectionChange` | Local task list, selected name, task config | Changes editor-local selected task; resets cursors only in local draft | Draft navigation, not confirmed active selection | Remains local draft selection until Apply or agreed Save as behavior |
| `src/components/TaskEditor.tsx`: `addItemToErrorTask` | Current task list and selected task name | Appends item UID; if over `plannedDayItemCount`, removes the oldest entry; creates ErrorItems with count `10`; persists and publishes queued projection | Legacy ErrorItems mutation, currently exported from a React module | Move compatibility operation out of TaskEditor. Matched flow must compose required ErrorItems change with matched atomic persistence per ADR §8, rather than adding a second uncoordinated write |
| `src/components/SpeechTrainerPhrase.tsx`: initialization, `syncCurrentTaskItem`, counter | Settings load, selected task/cursors, phrase rows and reverse mode | React phrase index/counter and local phrase rows | Runtime phrase resolution/presentation | TrainingController owns navigation operations; AppContext stores the shared phrase identity/task/direction; UI reads the same state, without a controller task copy |
| `src/components/SpeechTrainerPhrase.tsx`: `handleNextPhrasePress` | Current task, direction, phrase rows, cancellation predicate | Calls `advanceTaskCursorIfActive`; updates local phrase index after confirmation | Manual Next command and speech UI | TrainingController forwards to AdvanceTrainingUseCase; TaskManager persists cursor into shared task values in AppContext; phrase identity remains in AppContext |
| `src/components/SpeechTrainerPhrase.tsx`: `handleMatched` | Current phrase/result data, direction, reset-streak policy, current task | Saves result via `saveResult`, advances cursor through queue, updates phrase UI, then separately awaits `addItemToErrorTask` on error branch | Matched orchestration is currently split across UI and independent persistence operations | Matched application use case/repository owns matched operation. TaskManager only supplies task projection/cursor/ErrorItems patch capabilities; do not claim current writes are atomic |
| `src/components/Score.tsx`: `loadScoreScreen` | Selected task topics, selected task cursor UID, reverse mode, phrase data | Chart/current item React state | Read-only report and active task context | Read-only selectors over confirmed task snapshot and training state; no cursor mutation |
| `src/components/Settings.tsx`: reverse-mode switch | Current shared `reverseMode` | Calls queued direction operation | Direction preference UI | Direction operation persists and coordinates lifecycle; AppContext stores the one confirmed value |
| `src/speech/asr/AsrService.ts`: `getAsrEngineId` | ASR model and `reverseMode` | Chooses engine ID | Direction-dependent speech engine selection | Read confirmed shared values through the AppContext/configuration contract; never depend on TaskManager for task data |
| `src/debug/debugCommands.ts`: `getSelTopicItems`, `printRows`, diagnostics | Selected task topics, direction, phrase data | Read-only output; diagnostic task builder example is commented | Debug consumer | Read TaskManager snapshots/selectors; remove UI-module imports. Commented direct setter examples are not live paths |
| `src/debug/debugCommands.ts` + `src/helpers/webApiWrapper.ts`: `synchCloudToLocal`, `synchLocalToCloud`, backup/restore | Cloud phrase rows and complete app settings snapshot | Cloud-to-local updates phrase rows, then restores settings and calls queued `applyAppSettingsPayload`; local-to-cloud uploads rows then backs up all settings | External synchronization | External task replacement must enter the same queue/repository and publish through TaskManager. Keep phrase-row sync separate but coordinate its externally visible operation; no new queue or storage format |
| `App.tsx`: `handlePageChange` | Current page | Calls `saveAppSettingsToDb` when leaving Settings | Generic full-settings flush | Do not use as a TaskManager write path; preserve other settings behavior while preventing stale full snapshots from bypassing task repository |
| `src/db/speechDb.ts`: `loadAllPhrases`, `saveResult`, `syncPhrasesRows` | Phrase/result/cloud row data | Reads/writes phrase and result tables; external sync updates rows one by one | Phrase and result persistence, not task-list persistence | Remains outside TaskManager. Matched transaction coordination is a separate application/repository responsibility; no schema change is proposed here |

Other references to settings in `Settings.tsx`, `BarChart.tsx`, `statistics.ts`, and `AsrService` concern ASR preferences, cloud source, chart grouping, or direction. They must not be swept into TaskManager merely because they share `AppSettings`.

### Active consumers and bypasses

- Active task-list reads occur in TaskEditor, `getItemUid`/cursor helpers, Score selectors, ErrorItems update, debug selectors, and Settings normalization/persistence.
- Task-list writes are already guarded from `setAppSettingValue`; active writes occur through `commitTaskSettingsProjection`, cursor projection + `publishTaskList`, ErrorItems projection + `publishTaskList`, and queued full settings replacement/recovery. The comments in `debugCommands.ts` that directly set `taskList` are inactive.
- `selectedTaskName` is changed by TaskEditor Apply/Save as projections and normalized/published by settings helpers. Dropdown changes are draft-only until persisted.
- No production TaskEditor delete operation exists. The future delete contract is a new capability and needs explicit selected/last-task behavior.
- No separate `itemUids` persistence table exists. `LearnTask.name` is the current identity; there is no stable ID field.

## 8. Proposed TypeScript contract

The following is an interface proposal, not implemented code. `CommandContext` is the existing branded active context from `TrainingCommandQueue`; only the shared queue can supply a valid context. Public UI code receives read methods and application commands, not direct mutation access.

```ts
type TaskName = string; // compatibility identity: LearnTask.name
type Direction = 'forward' | 'reverse';

type TaskRecord = Readonly<{
  name: TaskName;
  selectedTopics: readonly string[];
  plannedDayItemCount: number;
  maxFreshItemCount: number;
  itemUids: readonly string[];
  indf: number;
  indr: number;
}>;

type ConfirmedTaskSnapshot = Readonly<{
  revision: number;
  commandGeneration: number;
  tasks: readonly TaskRecord[];
  selectedTaskName: TaskName;
}>;

type TaskDraft = Readonly<{
  taskName: TaskName;
  selectedTopics: readonly string[];
  plannedDayItemCount: number;
  maxFreshItemCount: number;
}>;

type PreparedTaskProjection = Readonly<{
  baseRevision: number;
  taskName: TaskName;
  selectedTopics: readonly string[];
  plannedDayItemCount: number;
  maxFreshItemCount: number;
  itemUids: readonly string[];
}>;

type PersistenceResult<T> =
  | {status: 'committed'; value: T; snapshot: ConfirmedTaskSnapshot}
  | {status: 'not-committed'; reason: unknown}
  | {status: 'unknown'; error: unknown};

type SaveAsInput = {
  name: TaskName;
  projection: PreparedTaskProjection;
  selection: 'preserve-current' | 'select-created';
};

interface TaskManager {
  /** Stable until the next confirmed publication; null before initial load. */
  getSnapshot(): ConfirmedTaskSnapshot | null;
  /** Notify after a new confirmed snapshot; return an unsubscribe function. */
  subscribe(listener: (snapshot: ConfirmedTaskSnapshot) => void): () => void;

  /** Load/normalize through the existing queued repository path; no partial publication on read failure. */
  load(context: CommandContext): Promise<ConfirmedTaskSnapshot>;

  /** Side-effect-free manager convenience; snapshots ErrorItems UIDs before calling the pure builder. */
  prepareProjection(input: {
    draft: TaskDraft;
    items: readonly SpItem[];
    isReverse: boolean;
    now: number;
  }): PreparedTaskProjection;

  /** ApplyTaskUseCase only: commit projection, select its target, and reset both cursors; return confirmed task values for coordinated AppContext publication. */
  commitProjection(
    projection: PreparedTaskProjection,
    context: CommandContext,
  ): Promise<PersistenceResult<TaskRecord>>;

  /** Create from an already prepared projection; caller supplies the unresolved selection policy. */
  saveAs(input: SaveAsInput, context: CommandContext): Promise<PersistenceResult<TaskRecord>>;

  /** A selected-task switch is committed only as an application-level task apply. */
  deleteTask(
    name: TaskName,
    options: {replacementSelectedTaskName?: TaskName},
    context: CommandContext,
  ): Promise<PersistenceResult<void>>;

  /** Advance stored cursor only; it never selects or owns runtime phraseUid. */
  advanceCursor(input: {
    taskName: TaskName;
    direction: Direction;
    expectedCursor: number;
    expectedRevision: number;
  }, context: CommandContext): Promise<PersistenceResult<TaskRecord>>;

  /** Legacy compatibility patch; preserve existing append/limit rules, no new dedupe policy. */
  addErrorItem(uid: string, context: CommandContext): Promise<PersistenceResult<TaskRecord>>;
}
```

`prepareProjection()` is side-effect-free, but it is not a pure function in the strict sense because it reads TaskManager's current confirmed ErrorItems task. It must copy those UIDs and then call the pure domain `buildTaskItems()` with every input explicit: phrase items, selected topics, copied `errorItemUids`, limits, `isReverse`, and `now`. `buildTaskItems()` must not read TaskManager, Settings Store, global settings, or ErrorItems implicitly. Identical explicit inputs yield the same projection; preparation neither mutates state nor persists.

### Matched task-state participation (API intentionally unresolved)

ADR §8 requires one matched operation's phrase change, result record, cursor transition, required ErrorItems change, and operation receipt to commit atomically. The standalone `advanceCursor()` and `addErrorItem()` calls above are for independent task commands only. A Matched use case must never call either as a separate write for effects belonging to one matched operation.

The required boundary is:

1. Inside the already-admitted matched command, obtain the current confirmed task snapshot and ask TaskManager for an immutable **prepared task patch**. It contains only the proposed cursor and any legacy ErrorItems task change required by current policy; preparation has no persistence or publication side effect.
2. The matched application use case passes that patch to the existing shared persistence transaction alongside phrase statistics, result, and receipt effects. One transaction commits all persistent effects. TaskManager does not open a nested transaction or act as a transaction coordinator.
3. Only after the repository confirms a newly committed operation does TaskManager adopt/publish the resulting current confirmed task snapshot. Publication is part of the post-commit path and copies/isolate data before notifying subscribers.
4. On an unknown matched transaction outcome, TaskManager does not publish the candidate. The queue establishes its existing barrier; the reconciliation owner recovers persisted state and TaskManager adopts it before release. This matched-operation rule does not apply to Apply, whose unknown outcome is handled as failed Apply under §5 without attempting to determine commit status.
5. On duplicate delivery, return the previously committed operation result without applying effects again. Do not publish a historical snapshot from the earlier operation: TaskManager retains the latest confirmed state. The exact signal distinguishing new commit from duplicate and the receipt lookup contract are deferred to Stage 8.

The precise `prepareMatchedTaskPatch` / post-commit adoption signatures cannot be finalized before Stage 8 defines matched operation and repository contracts. This is an explicit API gap, not permission to use the standalone cursor/ErrorItems methods. Stage 8 must preserve atomicity across all five effect categories, publish only the new current committed state, suppress historical publication on duplicates, and route unknown outcomes through the existing single queue/coordinator. Do not define matched receipt fields or database schema here.

### API notes

| Operation | Timing / queue | Confirmed-state boundary and failure behavior |
|---|---|---|
| `getSnapshot`, subscription | Synchronous, no queue | Read contract over task values held once in AppContext. Notifications follow confirmed publication; AppContext is the shared store |
| `load` | Async; invoke inside existing queue for ordered startup/external refresh | Publish only after read and normalization succeed. Read failure leaves prior snapshot intact; on first load return an error/no snapshot |
| `prepareProjection` | Synchronous, side-effect-free convenience; no queue required | Reads/copies confirmed ErrorItems UIDs, then calls pure `buildTaskItems()` with explicit inputs. No mutation or persistence; projection records `baseRevision` |
| `commitProjection` | Async inside the already-admitted Apply queue command | Validate base revision/target, persist task projection + selected name with both applied cursors reset, then return the confirmed projection for the coordinated AppContext publication with phrase UID. Any error before publication is an Apply failure and leaves prior AppContext state unchanged. Unknown COMMIT is not investigated or reconciled for Apply; DB may nevertheless contain the candidate |
| `saveAs` | Async inside the shared Save as command | Validate name; persist new task with cursors `0`; publish only after commit. Duplicate name is definite failure. Activation policy is an explicit input until decided |
| Existing task update via `commitProjection` | Async inside the already-admitted Apply queue command | Updates config and generated UIDs together, resets both cursors per ADR Apply, and publishes only after commit; avoids config/UID drift |
| `deleteTask` | Async in a task-mutation queue command | Missing task and unresolved selected fallback are definite failures. Never delete the last task silently. Deleting active task requires a valid replacement and an application-level training synchronization policy |
| `advanceCursor` | Async in the same queue as Apply/direction and standalone cursor commands | Compare expected revision/cursor, persist projection, then publish. Not valid as an independent write inside matched; matched uses the deferred prepared task patch. A stale expectation is a conflict; unknown uses existing reconciliation |
| `addErrorItem` | Async in the shared queue for a standalone compatibility command | Preserve current append/oldest-eviction semantics, including current duplicate behavior. Not valid as a separate write inside matched; matched includes its prepared legacy patch in the shared transaction |

`PersistenceResult` is shown as a conceptual domain-facing result. The current adapter sometimes throws typed errors instead (`SettingsSnapshotOutcomeUnknownError`) and `TrainingCommandRuntime` recognizes `{status:'unknown'}` or an error with `requiresReconciliation`. Reconciliation is selected by the enclosing operation contract: the target Apply use case handles any Apply error inside its admitted queue execution as an application failure without forwarding it to generic reconciliation; other operations retain the existing queue/coordinator contract. This preserves AppContext A but cannot guarantee the DB contains A. No new barrier or retry owner is introduced.

Read and write snapshots must copy nested arrays. TypeScript `Readonly` alone does not prevent runtime mutation, so no object/array held internally may be returned directly. Revision is process-local in current settings and is not a persisted distributed version.

The interface deliberately omits separate public `updateTask()`, `selectTask()`, and `reload()` methods. Updating an existing task's topics/limits and its generated UID list is one `commitProjection`, avoiding a configuration/list mismatch. Selection that changes the confirmed active task must be committed in the appropriate application-level Apply/selection command; a TaskEditor dropdown changes only its draft. Reloading a draft is `getSnapshot()` plus local draft reconstruction. This avoids duplicate APIs for the same committed projection and prevents TaskManager from silently changing training state.

## 9. Apply / Save as / Reload responsibilities

| Operation | TaskEditor | Application use case | TaskManager / repository | TrainingController |
|---|---|---|---|---|
| Apply | Validate UI fields; build/freeze projection; show result/error | Own FIFO admission and orchestration. Before AppContext publication, any error is failed Apply: leave prior shared state, report error, and restore old speech with a new operation if needed. After B is published, report later action errors separately and do not roll back B | Validate revision/target; persist list/name/cursors atomically in existing settings transaction; publish confirmed task values to AppContext only after successful persistence | Own training/navigation operations over AppContext values; cancel old speech operation; update shared phrase UID through its contract; no copied activeTask sync. Never resume cancelled operation |
| Save as | Validate uniqueness feedback and keep draft on failure | Admit one task command; apply explicitly decided selected-task policy; coordinate controller if policy changes current active task | Create task with `itemUids` from prepared projection and both cursors zero; persist then publish | No direct manager call. Synchronize only under an agreed activation policy/use case |
| Reload | Discard editor draft and rebuild controls/preview | No cross-component Apply command | Supply latest confirmed snapshot; external DB refresh uses existing shared queued load/replacement path | No call and no state transition |

Apply must not be implemented as `TaskManager.apply()` that directly controls training. `ApplyTaskUseCase` coordinates TaskManager persistence/publication and TrainingController runtime/speech operations. No independent task snapshot is copied into TrainingController. Before publication, any error leaves prior AppContext state and is returned to the user as Apply failure; unknown COMMIT is not probed and may leave the DB on B. After publication, B is confirmed and is not rolled back because phrase preparation or speech startup failed. That latter failure is separate from persistence reconciliation; FIFO behavior remains open.

## 10. Cursor and TrainingController contract

1. `indf` and `indr` are stored on each task in the existing settings JSON. They are independent positions; reverse mode reads `indr`, forward reads `indf`.
2. `itemUids` is not reversed to train in reverse direction. Direction selects the cursor and phrase transformation is handled in the training/presentation path.
3. AppContext stores the single shared task/cursor/phrase/direction values. TaskManager owns task/cursor operations and persistence; TrainingController owns navigation/training lifecycle operations. Neither keeps an independent authoritative copy.
4. Pure arithmetic may calculate a proposed next cursor (`getNextTaskCursor`). The standalone Advance command uses TaskManager's cursor commit. Matched calculates/prepares the cursor patch without persistence and includes it in the matched transaction; it must not call the standalone `advanceCursor()` method.
5. TaskManager publishes a standalone cursor projection only after its persistence succeeds. For Matched, the shared matched transaction persists the patch and TaskManager adopts/publishes only its newly committed task snapshot afterward. No method returns a new `phraseUid` or starts speech.
6. A confirmed cursor operation publishes the task values to AppContext; TrainingController and UI read the same state. Do not pass/copy a separate task snapshot into the controller. For non-Apply unknown cursor outcomes, the existing queue barrier/reconciliation/adoption flow remains. If Apply's task write is unknown, preserve old AppContext and do not invoke Apply-specific reconciliation; the database may differ.
7. Apply resets both cursor values for the applied task to `0` and sets the one shared phrase UID to the first phrase or `null` after successful persistence and AppContext publication. Direction change selects the other stored cursor without changing task order, per ADR §7.
8. AppContext is the only shared storage. TaskManager and TrainingController may hold transient calculation/runtime locals but not another authoritative copy of shared task, cursor, phrase, or direction values.

Current code already has pure `getNextTaskCursor`/`projectTaskCursor` and a queue-backed `advanceTaskCursorIfActive`. Active call sites are matched completion and manual Next in SpeechTrainerPhrase. `getItemUid()` is a global-state selector despite its name, not the transition owner. The historical audit's persistence-failure claim is stale: current `advanceTaskCursorIfActive` throws/returns no task for definite failure and publishes only after persistence.

## 11. ErrorItems compatibility

- Current authoritative state is the regular `LearnTask` entry named `ErrorItems`, stored in `AppSettings.taskList`; its `itemUids`, `plannedDayItemCount`, topics, and cursors use the same JSON/task model.
- `TaskEditor.addItemToErrorTask()` currently creates it with limit `10`, appends the UID, and removes the oldest UID if the append exceeds the limit. It does not deduplicate UIDs or remove them on later success. Do not silently change these rules.
- `SpeechTrainerPhrase.handleMatched()` currently calls this function only on its reset-streak/error branch and awaits it, but the update is a separate queued settings write after result and cursor work. It is not in the same atomic matched transaction today.
- Move the operation out of the React module. The TaskManager may expose the legacy append/cap mutation for compatible standalone callers. A matched use case must instead ask TaskManager to prepare the required task patch without writing, then include it in the same matched persistence transaction as phrase change, result, cursor, and receipt. TaskManager publishes the current task snapshot only after a newly committed transaction. It does not publish an older snapshot when a duplicate delivery returns a historical receipt.
- Do not add a new deduplication layer, error table, result policy, or persistence format. The builder only receives explicit ErrorItems UIDs and does not discover a global task list.
- Preserve `ErrorItemsTask`/`ErrorItemsTaskTopic` compatibility exports temporarily until all consumers (including debug and UI imports) are migrated.

The design document suggests an idempotent, deduplicating `addErrorItem`. That suggestion conflicts with ADR §9's prohibition on creating a separate ErrorItems deduplication subsystem and is not adopted here.

## 12. Local/cloud persistence and reconciliation

### Existing persistence boundary

- `settings.ts` stores task state in the full settings object under `appSettings.settings`; there is no task table or task-specific schema.
- `writeSettingsSnapshot()` deletes and reinserts the settings row inside one SQLite transaction and returns `committed`, `not-committed`, or `unknown`.
- `saveTaskSettingsProjectionToDb()` constructs a full snapshot using the task projection plus current other settings. `commitTaskSettingsProjection()` enters `runTaskTrainingCommand`, persists, then publishes task settings.
- `saveTaskCursorProjectionToDb()` is also queue-context guarded and uses a transaction with cancellation handling/compensation. `advanceTaskCursorIfActive()` publishes the projection only after a confirmed commit.
- `loadAppSettingsFromDb()`, `setTrainingReverseMode()`, cursor projection, TaskEditor commits, ErrorItems append, and full payload replacement use the existing module-level training runtime. Do not add a queue inside TaskManager or repository.
- `setAppSettingValue()` rejects writes to `taskList`, `selectedTaskName`, and `reverseMode`; this is an important guard to retain.

### Unknown outcomes and FIFO

`createTrainingCommandRuntime()` owns command order and contexts. For operations whose contract requires persistence reconciliation, `{status:'unknown'}` or `requiresReconciliation` establishes the existing barrier; the coordinator rereads persisted settings, and generation tokens prevent stale recovered snapshots. Keep this single runtime for those operations. Under the revised Apply decision, `ApplyTaskUseCase` consumes any Apply error (including unknown COMMIT) as application failure and must not send that outcome into the generic recovery publication path. AppContext remains on A; the persisted DB may contain B. This is an explicit Apply-specific exception to the generic uncertain-write recovery contract, not a second owner or barrier.

Today the recovery publisher writes the recovered snapshot into the settings singleton. There is no AppContext-backed TaskManager yet. During migration, recovery for operations still covered by this mechanism must publish normalized recovered shared state before the queue releases the barrier. Recovery must not replay task mutations. It must not be invoked for an Apply error under §5, and must not replace A in AppContext with B merely because an uncertain Apply may have committed. Matched-operation status remains a Stage 8 persistence contract question; do not define its receipt schema here.

FIFO prevents competing in-process full-settings writers from interleaving while queued. Task settings projection writes preserve unrelated setting values by constructing the full payload at command execution time. The serialized JSON and existing transaction remain unchanged. This is not a cross-device revision/merge protocol.

### Cloud paths and bypasses

- `synchCloudToLocal()` gets phrase rows from the web API, calls `syncPhrasesRows()` (direct row-by-row `phrases` updates/inserts), then restores cloud settings and calls `applyAppSettingsPayload()`. The settings replacement is queued and transactional; phrase-row synchronization is not part of that settings transaction or currently admitted through the shared task command before it runs.
- `synchLocalToCloud()` reads all phrase rows and uploads them. `SendDatabaseToCloud()` then calls `backupSettings()`, which serializes the full current `getAppSettingsSnapshot()`. This is a whole-settings export, not an individual task repository call.
- A future cloud task replacement must enter the same shared queue, update TaskManager only from the committed normalized payload, and then coordinate any active task/training synchronization according to an explicit external-replace policy. `TaskManager` must not perform HTTP calls.
- `saveAppSettingsToDb()` is a generic full-snapshot writer used by App page exit and unrelated settings consumers. Migration must prevent it from acting as a second task-state writer or overwriting a newer manager snapshot. Keep unrelated settings functionality and the current persisted format.

Phrase/result tables and `saveResult()` are not TaskManager persistence. Their atomicity with cursor/ErrorItems belongs to the future matched application/repository work and the ADR, without adding a task table or changing schema in Stage 3.2.

## 13. Migration plan

1. **Shared state contract:** expand AppContext as the single shared-state store and define controlled publication contracts; preserve current JSON DTO and builder behavior. Keep cursor and queue tests as characterization.
2. **Task snapshot repository seam:** make one persistence adapter responsible for normalized task snapshots using the existing settings transaction and queue context. Publish confirmed values into AppContext after persistence. Apply unknown errors are surfaced as failed Apply without a recovery publication. No new queue or table.
3. **TaskManager:** implement task operations, load/read contracts, side-effect-free projection preparation, Apply commit, task create/update/delete, standalone cursor persistence, and ErrorItems compatibility. All writes require active shared command context; publish after commit only. Leave a matched task-patch seam for Stage 8.
4. **TaskEditor:** keep draft in UI; replace settings reads/writes with AppContext selectors and application commands. Apply goes through ApplyTaskUseCase; Save as uses the agreed selection policy; Reload reconstructs draft from confirmed state.
5. **Training and cursor consumers:** move navigation/lifecycle operations to TrainingController and shared phrase identity to AppContext. Advance/Matched use cases request TaskManager cursor operations through the same FIFO. Score becomes read-only shared-state consumer. Remove global selectors only after search verifies no consumers.
6. **ErrorItems and cloud:** move ErrorItems compatibility operation out of TaskEditor. Keep matched ErrorItems effects in the ADR matched transaction. Route external task snapshot replacement through the shared command path and AppContext publisher.
7. **Compatibility removal:** remove old exported wrappers and direct settings task APIs only after repository-wide search confirms zero active consumers. Keep generic settings operations for unrelated settings.

## 14. Open questions and discrepancies

1. **Save as selection:** current TaskEditor selects the new task; the technical design leaves this open. The ADR specifies Apply, but not Save as. Decide whether Save as preserves or changes `selectedTaskName`, and what controller synchronization policy applies when it changes.
2. **Delete fallback:** there is no current delete API or ADR rule for deleting the selected/last task. Define required replacement selection and whether deleting the final task is prohibited.
3. **Task identity:** persisted identity is `name`, but normalization does not reject duplicate names from imported settings. Decide whether manager load rejects/repairs duplicates, and whether a stable ID warrants a separately approved persisted-format migration.
4. **Revision scope:** current revision is process-local and shared with task/direction confirmation. Decide whether in-process monotonic revision suffices for stale projections or whether an external/cloud version is needed; do not imply distributed conflict detection from this counter.
5. **Post-publication action failure:** B remains confirmed in AppContext if phrase preparation or new speech startup fails after persistence and publication. Define the user-facing resolution and whether the existing FIFO should block conflicting commands; do not roll B back or invent automatic speech retry.
6. **Matched task patch and duplicate publication:** ADR §8 requires atomic phrase/result/cursor/required ErrorItems/receipt persistence. TaskManager must prepare the task patch without writing, participate through the same transaction boundary, and publish only a newly committed current snapshot. Stage 8 must determine the exact prepared-patch and post-commit API and how the existing reconciliation path recovers operation status without defining a second recovery owner here. No receipt fields/schema or dedup policy are proposed here; ADR §9's ErrorItems constraint remains authoritative.
7. **Cloud replacement policy:** current settings restore replaces the full normalized payload after phrase rows are synced separately. Decide how a cloud change to the active task/cursors maps to Apply/reset/preserve behavior. Keep the existing shared queue and storage format.
8. **Generic full-settings flush:** determine how App's `saveAppSettingsToDb()` and cloud backup coexist with a sole TaskManager publisher so unrelated settings remain safe without allowing stale task snapshots to overwrite confirmed manager state.
9. **Normalization constraints:** current normalizer validates task name/UID/cursor field types but does not validate numeric limits or cursor bounds against `itemUids`. Decide whether TaskManager preserves this behavior or rejects invalid projections; do not silently clamp/reset existing cursor data outside ADR Apply semantics.
10. **Apply cursor reset:** both cursors reset to `0` after successful persistence and publication. Current TaskEditor only resets them on draft task-dropdown change; normal edits can preserve them. Migration must implement the confirmed Apply reset.
11. **Apply uncertain-COMMIT divergence:** policy keeps A in AppContext and does not determine whether SQLite committed B. The DB may contain B. Decide how/when this divergence should be handled by a future explicit product/persistence policy; do not add Apply-specific proof, compensation, or silent coordinator adoption under this contract.
12. **Apply error and subsequent FIFO:** an unknown Apply error is returned as an application failure rather than sent to generic reconciliation. Determine whether following commands may continue using shared AppContext A while DB may contain B, and how a later write/exit flush avoids making the divergence worse. No second barrier is proposed.
13. **Post-publication speech failure FIFO:** B remains the confirmed shared state but speech startup may have failed. Define whether conflicting commands block and how the user resolves training; do not assume retries are harmless.
14. **Shared-state publication contract:** decide the concrete provider/selector and controlled publication boundary when AppContext expands beyond `currPage`; do not put domain logic or arbitrary setters in the provider.
15. **Restart behavior:** current app automatically starts `speakAndListen()` when TTS is ready, phrase data exists, and `currPage` is `main`. Confirm product acceptance of a new speech operation after restart; the previous process's session identity is never resumed.
16. **Stale speech events:** target requires immediate logical invalidation on cancellation, while current ASR registry permits final/error events during `draining`. Define controller-level invalidation at implementation without changing physical drain semantics.

### Explicit document conflicts

- `TaskTrainingImplementationAudit.md` says the ADR and queue/coordinator are absent and that cursor failure still advances memory. The current repository contains the ADR and runtime, and the current cursor helper publishes only after successful persistence. Current source and ADR take precedence.
- `TaskTrainingArchitectureDesign.md` proposes extending the `result` table for matched receipts in parts of its later text/open questions. ADR §8 chooses a separate `matched_operation` table and defers its schema. The ADR choice wins; this Stage 3.2 contract does not change either schema.
- The design proposes ErrorItems idempotent deduplication; ADR §9 rejects a separate deduplication subsystem. No deduplication is specified here.
- `TaskTrainingArchitectureDesign.md` also retains prior assumptions about independent TrainingController snapshot synchronization and coordinator-owned post-commit retry/reconciliation. Those conflict with this revision's AppContext single-storage rule and Apply error policies. This document follows the ADR; the architecture design was not edited and must be reconciled before implementation.

## 15. Verification checklist

- [x] Repository-wide searches covered production settings access, task/cursor helpers, TaskEditor, trainer, Score, Settings, debug/cloud, persistence, and speech DB call sites.
- [x] AppContext is identified as target shared storage; TaskManager and TrainingController are assigned operation/lifecycle responsibilities without duplicate authoritative state copies.
- [x] TaskManager has no React, TaskEditor, SpeechTrainerPhrase, TTS, ASR, or SpeechOrchestrator dependency in the proposed graph.
- [x] The proposal uses the existing TrainingCommandQueue and TrainingReconciliationCoordinator; it introduces no queue, mutex, barrier, or retry owner.
- [x] Apply's pre-publication error policy is distinct from generic reconciliation; post-publication action failure leaves B confirmed. Save as selection remains unresolved.
- [x] Matched task cursor/ErrorItems effects are prepared for one shared transaction; standalone writes are excluded from matched flow; exact Stage 8 API and receipt handling remain unresolved.
- [x] `buildTaskItems()` remains a strict pure function with explicit ErrorItems UIDs/time; TaskManager preparation is described as side-effect-free, not strictly pure.
- [x] Apply diagram distinguishes pre-publication failure, post-publication action failure, and successful Apply; AppContext is the shared store, and speech cancellation remains outside TaskManager.
- [x] No production code, tests, Settings Store schema, queue, coordinator, or persistence format was modified for this analysis.

## 16. Files reviewed

- `ArchitectureDecisionRecord.md`
- `TaskTrainingArchitectureDesign.md`
- `TaskTrainingImplementationAudit.md` (historical comparison only)
- `App.tsx`
- `src/db/settings.ts`, `src/db/speechDb.ts`
- `src/helpers/getNextItemUid.ts`, `src/helpers/buildResultUpdate.ts`, `src/helpers/statistics.ts`, `src/helpers/webApiWrapper.ts`
- `src/tasks/taskBuilder.ts`, `src/tasks/taskScoring.ts`
- `src/components/TaskEditor.tsx`, `src/components/SpeechTrainerPhrase.tsx`, `src/components/Score.tsx`, `src/components/Settings.tsx`, `src/components/BarChart.tsx`
- `src/application/TrainingCommandQueue.ts`, `src/application/TrainingReconciliationCoordinator.ts`
- `src/speech/asr/AsrService.ts`, `src/debug/debugCommands.ts`
- Repository-wide call-site search across `src` and tests.
