# Stage 5.6C.11 — Audit of Remaining Legacy Settings Consumers

## 1. Scope and Constraints

This audit records the current `master` implementation after Stage 5.6C.10 (`255b3d365b1ba6bcc3963c1b90b08dfac4ebca60`). It covers declarations, production call sites and indirect call chains for `getConfirmedTaskSettingsSnapshot()`, `getAppSettingValue()`, `setAppSettingValue()`, `publishTaskList()`, `publishTaskSettings()`, and the `AppSettings.taskList`, `selectedTaskName`, and `reverseMode` fields. `App.tsx` was inspected to trace Settings page exit and persistence.

This is an audit only. No production code, tests, schema, ADR, or `TaskManagerContract.md` was changed. Debug commands and the deferred Cloud Sync path are identified separately from ordinary application flows. Findings describe the current code, not an expansion of the normative architecture.

## 2. Normative Architecture

- ADR §§3, 4.1–4.2, 5.1, 6, and 11 assign shared confirmed task state to AppContext, task operations and persistence to TaskManager, and navigation to TrainingController. Persistence precedes publication; temporary compatibility code must not become a competing owner.
- ADR §9 excludes ErrorItems from the target Task/Training architecture.
- `TaskManagerContract.md` §§2–4, 6, 9, and 10 require the same ownership and publication boundaries, retain the existing task/settings storage format, and permit unrelated preferences to remain in generic settings code as long as that path cannot overwrite newer confirmed task state.
- The contract does not require the legacy `AppSettings` task fields to be a second authoritative state store. The inventory below distinguishes their remaining mirror and legacy uses from the AppContext/TaskManager owner path.

## 3. Consumer Inventory

| Symbol / field | Declaration | Production consumers | Debug / test consumers | Current responsibility and assessment |
|---|---|---|---|---|
| `getConfirmedTaskSettingsSnapshot()` | `src/db/settings.ts` | None found | `settingsTaskCursorPersistence.test.ts` | Returns revision/generation counters and cloned `taskList`/`selectedTaskName` read through `getAppSettingValue()`. It does not read AppContext, omits `reverseMode` and `phraseUid`, and its “confirmed” values come from the compatibility settings store. Not a production snapshot contract; replacement is not behavior-neutral for its test callers, but no live consumer depends on it. |
| `getAppSettingValue()` — `taskList`, `selectedTaskName` | `src/db/settings.ts` | `TaskEditor.addItemToErrorTask()`; internally `publishTaskList()` and `getSelectedTaskTopics()` | `debugCommands.getSelTopicItems()` via `getSelectedTaskTopics()`; persistence tests | Reads cloned values from mutable `AppSettings`. The TaskEditor call is only the standalone legacy ErrorItems flow; debug selection is debug-only. These are not ordinary TaskManager consumers. The core trainer, Score, Settings direction switch, and TaskEditor normal task flows read AppContext snapshots. |
| `getAppSettingValue()` — `reverseMode` | `src/db/settings.ts` | No ordinary production call found | `debugCommands.printRows()`; persistence guard tests | Production direction consumers use AppContext. The debug printer reads the compatibility mirror and can display a direction that is stale relative to AppContext. |
| `getAppSettingValue()` — ordinary settings | `src/db/settings.ts` | `Settings.tsx`: `asrModelType`, `openAiApiKey`, `rowsCloudDataSource`, `fullAccess`; `AsrService.ts`: `asrModelType`, `openAiApiKey`; `BarChart.tsx`: `groupingPeriod`, `groupingScope`; `helpers/statistics.ts`: grouping fields; `SpeechCompare.ts`: `synonyms` | ASR and settings tests | These values remain ordinary settings owned by the settings store. `rowsCloudDataSource` and `fullAccess` are UI/configuration values; `fullAccess` is also set by a debug command. `synonyms` is read by the comparison engine. Reads return normalized clones. |
| `setAppSettingValue()` | `src/db/settings.ts` | `Settings.tsx`: ASR model, API key, cloud-source preference; `BarChart.tsx`: grouping preferences | Tests; `debugCommands.grantFullAccess()` | Rejects direct writes to `taskList`, `selectedTaskName`, and `reverseMode`, then serializes ordinary in-memory value changes through the shared command runtime. It does not itself write SQLite. BarChart and `grantFullAccess()` separately call `saveAppSettingsToDb()`; the Settings UI handlers found here do not. |
| `publishTaskList()` | `src/db/settings.ts` | `TaskEditor.addItemToErrorTask()` only | TaskEditor and persistence tests | Under the active queue context it clones/normalizes the task list, updates the legacy task-list and selected-name fields, and records mirror publication. Its only production caller is legacy ErrorItems code; that caller separately persists via the existing settings projection function. It does not publish AppContext. Do not generalize this path to target task operations. |
| `publishTaskSettings()` | `src/db/settings.ts` | Through `publishConfirmedTaskSettings()` from `TaskSnapshotRepository.publish()`; also called by `commitTaskSettingsProjection()` | Persistence tests | Updates the compatibility mirror after a caller has a confirmed task projection. In the active TaskManager path, `TaskManager.publish()` calls repository publication and then publishes AppContext. The mirror write is part of that existing publication adapter, not another owner. `commitTaskSettingsProjection()` has no direct production caller found. |
| `AppSettings.taskList`, `selectedTaskName` | `src/db/settings.ts` | TaskManager repository publication mirror; legacy ErrorItems helper; settings snapshot load/recovery; debug selectors | Persistence/TaskManager tests | These fields remain in the existing serialized settings format and in-memory compatibility store. They are not the current trainer/UI source of truth. `getAppSettingsSnapshot()` exposes them for export; its observed consumer is the deferred cloud backup path. |
| `AppSettings.reverseMode` | `src/db/settings.ts` | TaskManager/repository persisted snapshot and confirmed publication; full settings load/recovery | Debug row printer; tests | Direction changes are owned by `SetTrainingDirectionUseCase` and reflected in AppContext after persistence. Direct `setAppSettingValue('reverseMode', ...)` throws. The field remains necessary in the existing persisted settings format and compatibility mirror. |

`getSelectedTaskTopics()` is defined in `src/db/settings.ts`, has no ordinary production caller, and reads `taskList` and `selectedTaskName`; its observed consumer is the debug-only `getSelTopicItems()` command. `getAppSettingsSnapshot()` is a clone/export helper. Its observed indirect path is `synchLocalToCloud()` → `SendDatabaseToCloud()` → `backupSettings()` → `getAppSettingsSnapshot()`.

## 4. Call-Chain Analysis

### 4.1 Normal task navigation and UI reads

`SpeechTrainerPhrase` → `TrainingController.nextPhrase()` → `TaskManager.advanceCursor()` → `TaskSnapshotRepository.persistCursor()` → `saveTaskCursorProjectionToDb()` persists the proposed projection. On commit, TaskManager publishes through `TaskSnapshotRepository.publish()` into the compatibility mirror and then AppContext. The trainer and shared UI consumers observe AppContext. No cursor navigation call chain uses the removed legacy helper or reads the legacy cursor as its source of truth.

TaskEditor reads its confirmed base snapshot through AppContext/TaskManager-facing contracts, and Apply/Save as execute through the task use case and TaskManager. `Score`, `Settings` direction UI, and `SpeechTrainerPhrase` read the AppContext task snapshot. This is consistent with the normative ownership boundary.

### 4.2 Ordinary settings reads and writes

`Settings.tsx` reads initial ordinary setting values from `getAppSettingValue()`. Its ASR model, API key, and cloud-source handlers call `setAppSettingValue()`, which enters the shared `TrainingCommandQueue` through `runTaskTrainingCommand()` and updates the ordinary value in `AppSettings`. These handlers do not call `saveAppSettingsToDb()` directly. The lifecycle persistence path is `AppContext.setCurrPage` → `App.handlePageChange(nextPage)` → when the current page is `settings`, `await saveAppSettingsToDb(...)` → only then `setCurrPage(nextPage)`. `saveAppSettingsToDb()` itself enters the same shared `TrainingCommandQueue`; it reads the persisted SQLite settings snapshot and constructs its write payload with that persisted `taskList`, `selectedTaskName`, and `reverseMode`, plus the in-memory ordinary settings. Thus Settings edits have a lifecycle-triggered save path, and this full-row save does not overwrite task-owned fields with stale values from the compatibility mirror (Stage 5.6C.9 behavior).

`handlePageChange()` catches a save error, logs `Failed to save app settings`, and continues to `setCurrPage(nextPage)`. Navigation therefore waits for the save attempt, but an error does not prevent leaving Settings and does not establish that the ordinary settings were durably written.

`BarChart` loads persisted settings through `loadAppSettingsFromDb()`, reads grouping values from the mirror, then calls `setAppSettingValue()` followed by `saveAppSettingsToDb()` on a grouping change. `saveAppSettingsToDb()` rereads the persisted task projection and builds its write payload with that projection and the persisted direction, so a stale in-memory task mirror does not replace task fields in this ordinary-settings write (Stage 5.6C.9 behavior).

`AsrService` reads the selected ASR model/API key from ordinary settings; `SpeechCompare` reads `synonyms`; `statistics` reads grouping values. These are settings consumers, not task-state owners. `saveAppSettingsToDb()` only persists and does not publish AppContext task state.

### 4.3 Task mirror publication and the legacy ErrorItems exception

The normal TaskManager publication chain is `TaskManager.publish()` → `TaskSnapshotRepository.publish()` → `publishConfirmedTaskSettings()` → `publishTaskSettings()`, followed by AppContext publication in TaskManager. The mirror reflects already-confirmed task state; it does not initiate or confirm the operation.

The only direct production caller of `publishTaskList()` is `TaskEditor.addItemToErrorTask()`. That function reads the current mirror, creates/updates the legacy ErrorItems task, persists a task settings projection, then updates the mirror. It does not publish AppContext. This is a separate legacy ErrorItems code path, not a target TaskManager task operation. ADR §9 and contract §8 exclude ErrorItems from the target architecture; this audit does not modify that code.

### 4.4 Load, recovery, and deferred Cloud Sync

`loadAppSettingsFromDb()` queues a full normalized settings read and calls `publishCommandSettingsSnapshot()`, which publishes into `AppSettings`. It is invoked by Settings, Score, BarChart, and SpeechTrainerPhrase. Task recovery is separately coordinated by the existing runtime for covered uncertain operations; a normal settings reload itself is not a TaskManager task operation. Consumers that need current confirmed task/training state use AppContext.

The debug Cloud-to-Local command calls `applyAppSettingsPayload()`. That function queues a full payload write and then calls `publishCommandSettingsSnapshot()`; it updates the compatibility settings store and does not call TaskManager or publish AppContext in that call chain. This is a confirmed Cloud Sync ownership gap, but Cloud Sync is explicitly deferred for separate refactoring and is not changed here.

The reverse debug command exports rows and settings through `SendDatabaseToCloud()` and `getAppSettingsSnapshot()`. It is not an ordinary production task-state consumer. `debugCommands.printRows()` reads `reverseMode` from the mirror; `getSelTopicItems()` reads selected task/topics through `getSelectedTaskTopics()`.

## 5. Legacy Ownership Assessment

| Mechanism | Consumers / need | Compatibility-only? | Bypass or ownership issue | Migration assessment |
|---|---|---|---|---|
| `getConfirmedTaskSettingsSnapshot()` | Test-only; no production caller | Yes, despite its name it snapshots settings mirror values | It can be stale relative to AppContext and is not a full shared snapshot | No production migration required. Any test replacement should use the owner whose behavior it is testing. |
| `getAppSettingValue()` | Needed for ordinary settings; task-field calls are ErrorItems/debug/internal mirror logic | Mixed: ordinary settings are active; task reads are legacy/debug/internal | Task mirror reads can be stale; `getAppSettingsSnapshot()` and ErrorItems retain legacy consumers | Migrate only task-state consumers to AppContext/TaskManager. Preserve ordinary preference reads until their settings consumers move. |
| `setAppSettingValue()` | Needed by ordinary settings UI and BarChart; debug also sets `fullAccess` | Ordinary settings API remains active; task-state writes are explicitly rejected | It changes in-memory settings only. Direct task-field writes throw, but full-payload `applyAppSettingsPayload()` is a separate Cloud Sync bypass | Keep for ordinary preferences for now. Audit persistence of Settings UI edits separately. Cloud restore belongs to the deferred Cloud Sync refactor. |
| `publishTaskList()` | One production consumer: legacy ErrorItems helper | Legacy-only in current production usage | Writes task fields and persistence without AppContext publication; the only caller is excluded ErrorItems behavior | Do not repurpose it. Removal or ErrorItems cleanup is a separate decision. |
| `publishTaskSettings()` | Called by TaskManager's repository publication adapter; also by an unreferenced exported helper | Mirror publication is compatibility work; target task publication remains required through TaskManager/AppContext | Safe only as a publication of already-confirmed owner state; direct use outside that sequence could create a second path | Keep the adapter while it serves TaskManager. No evidence supports removing the function independently. |
| `taskList` / `selectedTaskName` fields | TaskManager mirror; ErrorItems, debug, full-settings import/export | Compatibility plus existing serialized storage representation | Legacy consumers can observe or mutate values without AppContext, especially ErrorItems and Cloud Sync | Migrate or retire each remaining legacy consumer before removing the fields or changing storage format. |
| `reverseMode` field | Persisted settings projection and compatibility mirror; debug printer | Existing persisted representation plus compatibility | Direct generic write is rejected; Cloud full-payload path remains distinct | Keep persisted projection and TaskManager-owned direction path. Migrate debug read if debug accuracy becomes a requirement. |

`publishTaskList()` and `publishTaskSettings()` do not create a second queue: both require the already admitted `CommandContext`. Their risk is ownership/publication semantics, not independent serialization. Existing `TrainingCommandQueue` and reconciliation ownership remain unchanged.

## 6. Remaining Risks and Gaps

### Confirmed facts

1. `getConfirmedTaskSettingsSnapshot()` has no production consumer and reads the settings mirror rather than AppContext.
2. The TaskEditor ErrorItems path is the only production consumer found that reads `taskList`/`selectedTaskName` through `getAppSettingValue()` and directly calls `publishTaskList()`.
3. Debug commands read legacy task fields for `reverseMode` and selected topics.
4. Ordinary preference handlers update in-memory `AppSettings`; leaving the Settings page invokes `saveAppSettingsToDb()` before the page changes. That save uses the shared TrainingCommandQueue and retains the persisted task projection rather than copying task-owned fields from the legacy mirror.
5. The Settings-exit save is best-effort with respect to navigation: `App.handlePageChange()` catches and warns on persistence errors, then still changes pages. A failed attempt does not guarantee durable storage; the user can leave Settings despite the error. `setAppSettingValue()` also protects the three task-owned fields from direct writes.
6. The debug Cloud-to-Local full-payload path updates the settings mirror without a TaskManager/AppContext publication in its direct call chain. It is a confirmed gap in a deferred subsystem, not a reason to change Cloud Sync in this stage.

### Not established

- Whether every ordinary preference edit is eventually saved if the user remains on Settings and does not trigger a page change; the inspected lifecycle path saves on exit.
- Whether ErrorItems helper activity can leave an active AppContext task snapshot and the task fields in SQLite divergent in user-visible scenarios; the helper does not publish AppContext, but broader ErrorItems lifecycle behavior was not audited here.
- Whether every exported settings helper is reachable through runtime UI paths; no public library entry point exists (`package.json` has `private: true` and no `main`/`exports`), but internal debug exports remain callable by the debug command surface.

## 7. Recommended Follow-up

1. **Settings save-error behavior (optional separate task)** — decide whether a failed save during Settings exit should continue to permit navigation or should surface a retry/blocking choice. The current code logs a warning and navigates; changing that behavior is a separate product/implementation task and is outside this corrective audit.
2. **Debug task-field consumer migration** — switch debug direction/selected-topic reads to AppContext-backed application access, or explicitly retain the debug-only mirror behavior. Check debug command initialization and no-task behavior.
3. **ErrorItems cleanup decision** — separately decide whether to retain or remove the standalone ErrorItems flow. Any removal must be scoped to its actual legacy UI/persistence behavior and must not reintroduce ErrorItems into target matched processing.
4. **Cloud-to-Local replacement refactor** — separately route restored task state through the existing task owner and shared queue, then verify atomic AppContext publication and persisted state. Do not add another queue or owner.
5. **Legacy helper retirement** — after its remaining test/debug/ErrorItems and Cloud consumers are addressed, reassess `getConfirmedTaskSettingsSnapshot()` and the AppSettings task mirror fields. Do not remove the persisted task projection or alter its format as part of this audit.

## 8. Verification

- Files inspected: `ArchitectureDecisionRecord.md`, `TaskManagerContract.md`, `package.json`, `App.tsx`, `src/db/settings.ts`, `src/application/AppContext.ts`, `src/application/TaskManager.ts`, `src/application/TaskSnapshotRepository.ts`, `src/application/TrainingController.ts`, `src/application/SetTrainingDirectionUseCase.ts`, `src/components/TaskEditor.tsx`, `src/components/SpeechTrainerPhrase.tsx`, `src/components/Score.tsx`, `src/components/Settings.tsx`, `src/components/BarChart.tsx`, `src/components/SpeechCompare.ts`, `src/helpers/statistics.ts`, `src/helpers/webApiWrapper.ts`, `src/debug/debugCommands.ts`, and relevant settings/task tests.
- Searches covered declarations, imports, direct calls, indirect settings export/restore paths, and reads/writes of `taskList`, `selectedTaskName`, and `reverseMode`; in particular: `getConfirmedTaskSettingsSnapshot`, `getAppSettingValue`, `setAppSettingValue`, `publishTaskList`, `publishTaskSettings`, `getSelectedTaskTopics`, `getAppSettingsSnapshot`, `applyAppSettingsPayload`, and `loadAppSettingsFromDb`.
- Tests run: none. This stage changes documentation only; no implementation or test behavior was changed.
- `git diff --check`: run before commit; result recorded in the completion report.
- Production code and normative architecture documents are unchanged.
