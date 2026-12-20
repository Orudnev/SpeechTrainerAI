# Stage 5.6C.13 — Audit of Remaining Legacy Task-State APIs

**Repository state audited:** `master`, starting at `586f837c36df399d30be597fd2f4c823daf93f1a` (Stage 5.6C.12).

**Stage 5.6C.13.1** rechecked ErrorItems callers and task-key reads at `0e593120ae84799f4ea104fab77cd63524a7a764`.

**Scope:** Read-only source and caller audit. No cleanup implementation is authorized by this document.

## 1. Scope and Normative Constraints

This audit inventories task-state-related exports and infrastructure in `src/db/settings.ts`, their repository-wide callers, persistence and publication effects, and candidate removals. It follows current source behavior. ADR and `TaskManagerContract.md` define required behavior; prior audits are implementation snapshots and are not runtime evidence.

Applicable requirements include:

- ADR §§3–4.2 and TaskManagerContract §§2–4: AppContext is the single confirmed shared task/training state; TaskManager owns task operations/persistence; TrainingController owns navigation.
- ADR §§5–7 and TaskManagerContract §§5–6: successful persistence precedes confirmed publication; cursor, direction, Apply, and cancellation behavior stay under their existing owners.
- ADR §§8.2–8.4 and 9: matched processing persists its three accepted effects without ErrorItems or additional receipt/deduplication machinery; ErrorItems is outside the target architecture.
- ADR §10 and TaskManagerContract §9: the existing TrainingCommandQueue and TrainingReconciliationCoordinator remain the only queue/barrier and recovery owners.
- TaskManagerContract §§9–10: ordinary settings remain supported without creating a parallel task-state owner; temporary compatibility code cannot become a competing authority.

Files reviewed include the complete `src/db/settings.ts`, current callers in application, components, helpers, debug code and tests, `App.tsx`, Stage 5.6C.12 changes, the current ADR and contract, and the historical audits named in the task. Stage 5.6B/C.6/C.11 contain stale consumers and line numbers; those are called out where relevant. `package.json` identifies a private app and has no `main` or `exports` entry. Repository search cannot rule out separately maintained consumers importing internal modules.

## 2. Inventory of Legacy Task-State APIs

“Mirror” below means the module-local `AppSettings` array in `src/db/settings.ts`, whose serialized task fields remain in the existing appSettings JSON representation. AppContext, not this array, is the confirmed shared in-memory state.

| API and declaration | Reads / changes | Persistence, queue, publication, and calls | Current classification |
|---|---|---|---|
| `registerTaskRecoveryPublisher()` — `settings.ts:110` | Stores one callback in `taskRecoveryPublisher`. | Called from `TaskManager` constructor (`TaskManager.ts:48`). `publishRecoveredSnapshot()` calls it after accepted recovery and mirror update; the callback republishes recovered task state into AppContext. No DB write of its own. | **Persistence/recovery bridge; retain.** It connects the existing recovery owner to TaskManager/AppContext. |
| `publishTaskList()` — `settings.ts:264` | Clones the list, normalizes the selected name from the mirror and updates mirror fields and counters. | Requires an active `CommandContext`. No SQLite write or AppContext publication. The sole call site is inside the unused `addItemToErrorTask()` (`TaskEditor.tsx:248`). TaskEditor tests only mock it and assert non-use. | **No active repository caller.** Review both exports together in separate ErrorItems cleanup. |
| `publishTaskSettings()` — `settings.ts:277` | Clones/normalizes supplied task list and selected name; changes mirror fields and mirror revision/generation. | Requires active queue context; does not persist and does not publish AppContext. Called by `publishConfirmedTaskSettings()` and by `commitTaskSettingsProjection()`; direct uses also occur in persistence tests. | **Required compatibility publication adapter** for TaskManager; not an independent owner. |
| `getAppSettingValue()` — `settings.ts:333` | Reads a named mirror setting, normalizes it against its default and returns a clone. | No queue, persistence or publication. Settings, BarChart, AsrService, SpeechCompare and statistics use ordinary preferences. Task-key reads are confined to unused helpers and tests (§5). | **Retain for ordinary preferences.** |
| `setAppSettingValue()` — `settings.ts:342` | Rejects direct writes to `taskList`, `selectedTaskName`, and `reverseMode`; otherwise clones and changes one mirror value. | Ordinary writes run through `runTaskTrainingCommand()` but do not themselves persist SQLite or publish AppContext. Production callers include Settings, BarChart, and debug `grantFullAccess()`; those flows trigger save separately where applicable. | **Ordinary-settings API; retain.** Its task-field rejection is an ownership guard. |
| `getConfirmedTaskSettingsSnapshot()` — `settings.ts:352` | Returns revision/generation counters and cloned `taskList`/selected name from the mirror; omits `reverseMode` and `phraseUid`. | No queue, persistence, or publication. No production caller found; `settingsTaskCursorPersistence.test.ts:301` is its only code/test caller. | **Dead production export / test-only compatibility API; removal candidate** after retiring or replacing its mirror-only test and considering unknown external imports. It is not an AppContext snapshot. |
| `getAppSettingsSnapshot()` — `settings.ts:367` | Clones the complete settings metadata/value array, including task fields. | No queue/write/publication. `webApiWrapper.backupSettings()` calls it; that export path is reached by the debug Local-to-Cloud workflow. | **Cloud export dependency; retain** until the separately deferred Cloud Sync refactor. |
| `applyAppSettingsPayload()` — `settings.ts:405` | Normalizes a full supplied settings payload. | Admits `replace-app-settings-payload` through the queue, writes a full SQLite snapshot, then updates `AppSettings` using `publishCommandSettingsSnapshot()`. Current production caller is debug `synchCloudToLocal()` (`debugCommands.ts:70`); tests cover it. This direct chain does not publish TaskManager/AppContext. | **Deferred Cloud Sync dependency with confirmed ownership gap; retain and do not alter in this audit.** It must not be treated as the ordinary TaskManager replacement contract. |
| `persistMatchedTaskOperation()` — `settings.ts:453` | Forms a settings payload from the explicit candidate task list/selection and delegates matched persistence. | Requires an active queue context and calls `persistMatchedOperationTransaction()`. Called by `TaskSnapshotRepository.persistMatched()` (`TaskSnapshotRepository.ts:17–18`) from TaskManager’s matched operation. Does not publish state. | **Matched persistence bridge; must remain** for ADR §8.2’s single three-effect transaction. |
| `loadAppSettingsFromDb()` — `settings.ts:463` | Reads and normalizes the persisted full settings row; updates mirror fields. | Runs `reload-app-settings` through the existing queue and calls `publishCommandSettingsSnapshot()`. Production callers: Settings, Score, BarChart, SpeechTrainerPhrase. It does not itself publish the task snapshot into AppContext. | **Ordinary settings reload path; retain.** Task consumers must continue using AppContext. |
| `saveAppSettingsToDb()` — `settings.ts:470` | Reads persisted settings, combines persisted `taskList`, selection, and direction with current ordinary mirror preferences. | Runs through the existing queue; writes the full appSettings JSON transaction. Called by App page-exit handling, BarChart, and debug `grantFullAccess()`. It does not publish AppContext. | **Ordinary settings persistence path; retain.** Stage 5.6C.9’s persisted task projection source prevents stale mirror task fields from overwriting it. |
| `persistTrainingReverseMode()` — `settings.ts:494` | Builds from the supplied confirmed task projection when given, sets candidate `reverseMode`. | Requires active context; persists through `writeSettingsSnapshot()`, then publishes to mirror. Called by `SetTrainingDirectionUseCase` (`SetTrainingDirectionUseCase.ts:23`). The use case publishes confirmed direction/phrase to AppContext. | **Direction persistence bridge; must remain** for the existing use case. |
| `TaskCursorPersistenceOutcomeUnknownError` — `settings.ts:518` | Error type for cursor write/compensation whose outcome needs reconciliation. | Thrown from cursor compensation failure in `saveTaskCursorProjectionToDb()`; tests assert this outcome. Propagates through TaskManager/reconciliation. | **Cursor/reconciliation contract type; retain** while that path exists. |
| `SettingsSnapshotOutcomeUnknownError` — `settings.ts:529` | Error type for uncertain full settings/task projection writes. | Used by `applyAppSettingsPayload`, `saveAppSettingsToDb`, direction persistence, and task projection/commit paths. The unused `addItemToErrorTask()` also references it. | **Persistence outcome contract type; retain** for active paths. |
| `assertActiveTaskTrainingCommandContext()` — `settings.ts:549` | Validates that a supplied context remains active in the shared runtime; no task data mutation. | Called by `ApplyTaskUseCase` through its runtime adapter (`ApplyTaskUseCase.ts:5, 18–19`). No persistence/publication itself. | **Queue ownership guard; retain.** |
| `saveTaskCursorProjectionToDb()` — `settings.ts:605` | Reads prior confirmed projection supplied by caller; constructs previous and candidate settings payloads. | Requires active context; writes cursor projection transactionally and compensates if cancellation races commit. Called by `TaskSnapshotRepository.persistCursor()` (`TaskSnapshotRepository.ts:13–15`); tests cover cancellation/compensation. TaskManager publishes only after committed result. | **Cursor persistence bridge; must remain.** Removing it would break the active cursor path. |
| `saveTaskSettingsProjectionToDb()` — `settings.ts:663` | Serializes explicit task list/selection with settings into a candidate full row. | Requires active context and persists without publication. `TaskSnapshotRepository.persist()` reaches it through `persistTaskSettingsSnapshot()`. Other call sites are the test-only `commitTaskSettingsProjection()` and unused `addItemToErrorTask()`. | **Required TaskManager persistence bridge.** Retain independently of ErrorItems. |
| `commitTaskSettingsProjection()` — `settings.ts:678` | Accepts task list/selection and commits them. | Creates its own existing queue command, calls `saveTaskSettingsProjectionToDb()`, then `publishTaskSettings()` to mirror only. No production caller found. `settingsTaskCursorPersistence.test.ts:489` directly exercises it; TaskEditor tests assert it is not used. | **No production caller / test-only mirror path; removal candidate** after deciding whether to replace or remove its legacy-only test and checking external imports. It is not the active Apply/Save as path. |
| `readTaskSettingsSnapshot()` — `settings.ts:708` | Reads normalized SQLite task list, selected name, and direction; attaches current compatibility revision and command generation. | Requires an admitted command context; called by `TaskSnapshotRepository.read()` (`TaskSnapshotRepository.ts:9`). `TaskManager.load()` calls repository read then publishes mirror and AppContext (`TaskManager.ts:71–75`). | **TaskManager startup/read bridge; must remain.** |
| `persistTaskSettingsSnapshot()` — `settings.ts:721` | Delegates explicit task projection persistence. | Requires the caller’s active context via `saveTaskSettingsProjectionToDb()`; called by `TaskSnapshotRepository.persist()` (`TaskSnapshotRepository.ts:10–12`). No publication itself. | **TaskManager repository adapter; must remain** while repository contract uses it. |
| `publishConfirmedTaskSettings()` — `settings.ts:727` | Delegates confirmed task values to `publishTaskSettings()` mirror update. | Requires active context through delegated function; called by `TaskSnapshotRepository.publish()` (`TaskSnapshotRepository.ts:20–21`), then TaskManager publishes AppContext. No SQLite write. | **TaskManager publication adapter; must remain** unless the repository boundary is separately redesigned. |
| `runTaskTrainingCommand()` — `settings.ts:742` | Does not read or change task projection directly; delegates command admission/execution. | Adapter to the module’s existing `trainingRuntime.run()`. Used by ApplyTaskUseCase, MatchedOperationUseCase, SetTrainingDirectionUseCase, settings operations, TaskEditor, debug operations, and tests. | **Shared queue adapter; must remain.** It is not an obsolete task-state API. |
| `clearPendingTrainingCommands()` — `settings.ts:752` | No task data read/write; clears waiting training commands. | Delegates to the existing runtime queue. Production caller is `App.handlePageChange()` when entering TaskEditor; tests also cover it. | **Existing queue control surface; retain.** |
| `getTaskTrainingReconciliationDiagnostics()` — `settings.ts:756` | Returns runtime diagnostics only. | No persistence/publication. Current callers found are TaskManager/Apply tests; no production UI consumer found. | **Test/diagnostic export.** Retain for current tests and review separately from general cleanup. |
| `retryTaskTrainingReconciliation()` / `cancelTaskTrainingReconciliation()` — `settings.ts:760, 764` | Delegate retry/cancel to existing runtime coordinator; no direct task-field mutation. | No repository callers found. They are exported controls over the existing coordinator, not additional recovery owners. | **No repository callers; removal candidates only after external-consumer and runtime-control review.** |
| `getSelectedTaskTopics()` — `settings.ts:768` | Reads selected task and topics from mirror. No persistence or publication. | No current production or test caller found after C.12. Its former debug caller was migrated; C.11’s debug caller statement is now stale. | **Unused local helper/export; strongest removal candidate** after external import review. |

The module also exports `TSettingName`, whose union includes task-owned setting keys, and `TsettingsItem`, the settings serialization item type (`settings.ts:27, 41`). They are compile-time types; they do not read/write/persist/publish state. `AppSettings` itself is module-private (`settings.ts:48`) but still stores the task keys in the existing format. Internal helpers such as `publishRecoveredSnapshot()`, `publishCommandSettingsSnapshot()`, `readPersistedSettingsSnapshot()`, `buildSettingsObjectFromMemory()`, and `writeSettingsSnapshot()` are not exported APIs; they implement mirror normalization, recovery, and writes used by the APIs above.

## 3. Caller Classification

| API | A. Production task/training | B. Persistence/recovery infrastructure | C. ErrorItems | D. Debug-only | E. Tests | F. No callers |
|---|---|---|---|---|---|---|
| `getAppSettingValue()` | Ordinary preferences only | No task-key reads via this API | Unused helper and its `publishTaskList()` call (§5) | No task-key reads | Direct mirror reads and indirect snapshot reads in persistence tests | — |
| `setAppSettingValue()` | Settings and BarChart ordinary preferences | Enters shared queue; no direct persistence | No ErrorItems write; task-owned keys throw | `grantFullAccess()` sets ordinary `fullAccess` | Persistence and UI tests | — |
| `addItemToErrorTask()` | — | — | Exported legacy implementation | — | None | No repository callers |
| `publishTaskList()` | — | — | Sole call site inside unused `addItemToErrorTask()` | — | Mock and negative assertions only | No active repository caller |
| `publishTaskSettings()` | TaskManager confirmed publication adapter | `publishConfirmedTaskSettings()` and `commitTaskSettingsProjection()` call it | — | — | Persistence tests | — |
| `getConfirmedTaskSettingsSnapshot()` | — | — | — | — | `settingsTaskCursorPersistence.test.ts` | No production caller |
| `getAppSettingsSnapshot()` | — | Cloud export dependency | Snapshot may contain serialized legacy ErrorItems entry | Reached through debug Local-to-Cloud workflow | No relevant caller found | — |
| `applyAppSettingsPayload()` | — | Queue + full settings transaction + mirror publication | Can accept/persist serialized task data, but is not ErrorItems-specific | `synchCloudToLocal()` only | `settingsTaskCursorPersistence.test.ts` | — |
| `persistMatchedTaskOperation()` | MatchedOperationUseCase → TaskManager | Repository matched transaction | Explicitly no ErrorItems effect | — | Matched operation tests | — |
| `loadAppSettingsFromDb()` / `saveAppSettingsToDb()` | UI hydration, Settings exit, BarChart preferences | Existing queue and SQLite full-row read/write | Full row can retain serialized legacy data; ordinary save preserves persisted task projection | `grantFullAccess()` also saves | Settings, Score, persistence, App lifecycle tests | — |
| `persistTrainingReverseMode()` | SetTrainingDirectionUseCase | Existing queue context, SQLite transaction, mirror update | — | — | Direction/persistence tests | — |
| Cursor/task projection persistence and read APIs | TaskManager → TaskSnapshotRepository | SQLite projection read/write, cursor compensation, queue context | `saveTaskSettingsProjectionToDb()` referenced in unused ErrorItems helper | — | TaskManager/settings cursor tests | — |
| Recovery publisher and context guard | TaskManager callback / ApplyTaskUseCase | Existing queue/reconciliation connection and active-context guard | — | — | TaskManager/Apply tests | — |
| `commitTaskSettingsProjection()` | — | Old helper owns queue admission and mirror publication | — | — | Persistence test only | No production caller |
| `getTaskTrainingReconciliationDiagnostics()` | — | Reads existing runtime diagnostics | — | — | TaskManager/Apply tests | No production UI caller |
| retry/cancel reconciliation exports | — | Delegate to existing runtime/coordinator | — | — | No caller found | No repository callers |
| `getSelectedTaskTopics()` | — | — | — | Former debug caller removed in C.12 | No caller found | Yes, no repository callers |

Caller category does not determine safety alone. In particular, an API may have no UI caller and still be a required TaskManager repository or recovery dependency.

## 4. Persistence and Recovery Dependency Map

### Normal load and task publication

`App.tsx` → `runTaskTrainingCommand('load-task-manager-snapshot', …)` → `TaskManager.load()` → `TaskSnapshotRepository.read()` → `readTaskSettingsSnapshot(context)` → private persisted settings read. TaskManager then calls repository publication (`publishConfirmedTaskSettings()` → `publishTaskSettings()`) for the compatibility mirror and publishes the loaded confirmed snapshot into AppContext. This is the startup TaskManager path; `loadAppSettingsFromDb()` is a separate generic settings reload.

### Task changes and cursor transitions

TaskManager operations use `TaskSnapshotRepository.persist()` → `persistTaskSettingsSnapshot()` → `saveTaskSettingsProjectionToDb()` for task projection writes. Cursor transitions use repository `persistCursor()` → `saveTaskCursorProjectionToDb()`; cancellation racing commit can invoke a compensating write using the previous confirmed projection. TaskManager publishes only according to the returned persistence outcome. These writers require the current `CommandContext`; they do not create another queue.

### Matched operation

MatchedOperationUseCase uses `runTaskTrainingCommand()` and TaskManager; `TaskSnapshotRepository.persistMatched()` delegates to `persistMatchedTaskOperation()`, which calls the transaction implementation in `speechDb.ts`. Preserve the existing atomic phrase-statistics, result/history, and cursor effects and publication boundary. Do not route matched work through ordinary full settings saves or ErrorItems helpers.

### Direction and generic settings

`SetTrainingDirectionUseCase` admits a shared command, calls `persistTrainingReverseMode()` with confirmed state, and publishes direction/phrase through AppContext after persistence. Ordinary `setAppSettingValue()` only updates a preference under the same queue; `saveAppSettingsToDb()` persists ordinary values while sourcing task-owned fields from persisted SQLite snapshot state (C.9). `loadAppSettingsFromDb()` reads/publishes into the compatibility settings array, not AppContext.

### Recovery

The settings module initializes one existing training runtime with `readPersistedSettingsSnapshot()` and `publishRecoveredSnapshot()`. TaskManager registers one publication callback through `registerTaskRecoveryPublisher()`. Recovery normalizes/publishes mirror values and calls the registered TaskManager callback to publish the recovered shared task snapshot. The publisher registration, callback, runtime, error types, and queue adapters are part of the existing persistence/recovery bridge and must not be removed based only on the absence of component callers.

### ErrorItems and Cloud boundaries

The unused ErrorItems implementation is described in §6. TaskManager persists projections through `saveTaskSettingsProjectionToDb()` independently of that helper and publishes through `publishConfirmedTaskSettings()` → `publishTaskSettings()`.

The debug Cloud-to-Local path is `synchCloudToLocal()` → `applyAppSettingsPayload()` → full settings transaction → mirror publication. It does not publish AppContext/TaskManager in that call chain. This is an implementation gap relative to the contract’s external replacement ownership boundary, but Cloud Sync is deferred and was not changed here. Local-to-Cloud export reaches `getAppSettingsSnapshot()` and remains a Cloud dependency.

## 5. Remaining Production Task-State Reads

No active in-repository production path reads `taskList`, `selectedTaskName` or `reverseMode` through `getAppSettingValue()`. The trainer, Score, Settings direction switch and normal TaskEditor flows use AppContext/TaskManager contracts.

| Consumer | Task-key reads and evidence |
|---|---|
| Unused ErrorItems code | `addItemToErrorTask()` reads `taskList` and `selectedTaskName` (`TaskEditor.tsx:230, 244`). Its only publication helper, `publishTaskList()`, reads `selectedTaskName` (`settings.ts:268`). |
| Unused topics helper | `getSelectedTaskTopics()` reads both list and selection (`settings.ts:769–770`). No repository caller was found. |
| Debug commands | No task-key reads via this getter. `registerDebugApi.ts:17–18, 25` supplies AppContext snapshots to `list`, `listc` and `getSelTopicItems`. |
| Persistence and recovery | No task-key reads via this getter. Load and recovery use `readPersistedSettingsSnapshot()`. `publishRecoveredSnapshot()` takes task fields from the recovered snapshot. |
| Tests | `settingsTaskCursorPersistence.test.ts` reads all three keys directly and calls `getConfirmedTaskSettingsSnapshot()` at line 301. That helper reads list and selection (`settings.ts:361–362`) and returns mirror counters, independent of AppContext revision. |

`getAppSettingValue()` still has active ordinary preference consumers (`asrModelType`, `openAiApiKey`, `rowsCloudDataSource`, `fullAccess`, `groupingPeriod`, `groupingScope`, and `synonyms`). Its general removal is not supported by current caller evidence. `reverseMode` cannot be set through `setAppSettingValue()`; direct writes throw. Remaining test reads of the mirror validate persistence/compatibility behavior, not trainer ownership.

## 6. Legacy ErrorItems Boundary

`TaskEditor.tsx:228–250` still exports `addItemToErrorTask()`. No production or test caller was found in the repository. `SpeechTrainerPhrase.tsx` does not import it. TaskEditor routes Apply through `appContext.applyTask.execute()` and Save as through `appContext.taskManager.saveAs()`.

If invoked, the legacy helper would enter `runTaskTrainingCommand()`, read the mirror, modify the ErrorItems projection and call `saveTaskSettingsProjectionToDb()`. Only a committed result reaches `publishTaskList()` at line 248. This sole call site establishes no active production workflow. `TaskEditor.apply.test.tsx:53, 381, 427` contains only a mock and two assertions that `publishTaskList()` was never called. Neither export has a known active repository caller. External use of both exports is unknown and requires a compatibility check before removal.

ADR §9 and TaskManagerContract §8 exclude ErrorItems from the target architecture and matched processing. This audit neither treats its presence as a target requirement nor authorizes cleanup/removal of its UI, data, or persistence path. In particular, its settings call chain is not evidence that ErrorItems participates in matched writes.

## 7. Debug and Test-Only APIs

Stage 5.6C.12 passes the existing AppContextStore from App composition into `registerDebugApi()`. `list`/`listc` and `getSelTopicItems` read the current snapshot when each command is invoked. They no longer use `getAppSettingValue('reverseMode')` or `getSelectedTaskTopics()`. `getSelectedTaskTopics()` now has no repository caller. C.11’s previous description of active debug consumers is superseded.

Test-only/diagnostic APIs include `getConfirmedTaskSettingsSnapshot()`; `commitTaskSettingsProjection()`; and `getTaskTrainingReconciliationDiagnostics()` (also used to verify Apply behavior). Tests for `publishTaskSettings`, `saveTaskSettingsProjectionToDb`, cursor cancellation/compensation, queue admission, and recovery bridges verify active contracts and should not be described as dead tests merely because those APIs have no UI caller. `commitTaskSettingsProjection()` tests only the old mirror-only direct commit helper; its removal would require updating/removing that specific test.

Repository search classifies an export as “no callers” only within checked-in code/tests. Since the app is private and has no package entry point, internal external use is not advertised; separately maintained code importing `src/db/settings.ts` cannot be disproved by repository search.

## 8. Safe Removal Candidates

### First general cleanup package

The following candidates require a separate cleanup decision and external compatibility checks.

1. **`getSelectedTaskTopics()`** — definition only in current source; its only former repository caller was removed in C.12. No current test calls the implementation. Search external/internal dynamic access before removal.
2. **`getConfirmedTaskSettingsSnapshot()`** — one test-only caller, no production caller. It exposes a mirror-only, incomplete “snapshot”. Retire or rewrite its test around the behavior actually under test, then remove if no external consumer is in scope.
3. **`commitTaskSettingsProjection()`** — no production caller, one direct persistence test, and TaskEditor’s normal Apply/Save as do not use it. The test should be removed or redirected to the TaskManager contract before deleting the wrapper. Do not remove the lower-level `saveTaskSettingsProjectionToDb()` with it.

### Separate reviews

- **Diagnostics and recovery controls.** Keep `getTaskTrainingReconciliationDiagnostics()` for TaskManager and Apply tests. Review external and operational use of `retryTaskTrainingReconciliation()` and `cancelTaskTrainingReconciliation()` separately. No checked-in calls were found. Preserve the active coordinator and recovery infrastructure.
- **ErrorItems cleanup only.** Consider `addItemToErrorTask()` and `publishTaskList()` together after checking external imports of both modules. Exclude them from the first package. Keep `saveTaskSettingsProjectionToDb()` for TaskManager.

No broader cleanup of the settings API or task fields is supported by these candidates. Each removal needs a fresh full-repository search and a focused test review. External consumer compatibility is not established by this audit.

## 9. APIs That Must Remain

- **Ordinary preferences:** `getAppSettingValue()` and `setAppSettingValue()` remain needed for non-task preferences; direct task writes stay rejected. `loadAppSettingsFromDb()` and `saveAppSettingsToDb()` remain active settings paths, with the latter retaining C.9’s persisted task projection behavior.
- **TaskManager repository bridge:** `readTaskSettingsSnapshot()`, `persistTaskSettingsSnapshot()`, `saveTaskSettingsProjectionToDb()`, `saveTaskCursorProjectionToDb()`, `publishConfirmedTaskSettings()`, and `publishTaskSettings()` support current TaskManager/TaskSnapshotRepository operations.
- **Matched and direction persistence:** `persistMatchedTaskOperation()` and `persistTrainingReverseMode()` implement accepted operation contracts and remain behind their existing application/repository owners.
- **Queue/recovery bridge:** `runTaskTrainingCommand()`, `assertActiveTaskTrainingCommandContext()`, `registerTaskRecoveryPublisher()`, the persistence outcome error types, and `clearPendingTrainingCommands()` are used by active application or infrastructure paths. The existing runtime and reconciliation callbacks must remain singular.
- **Deferred Cloud Sync** still uses `getAppSettingsSnapshot()` and `applyAppSettingsPayload()`. Retain both pending the separate Cloud Sync work.
- **Serialized field/type compatibility:** `taskList`, `selectedTaskName`, and `reverseMode` remain in the existing persisted settings projection and `TSettingName` for current persistence. This audit does not authorize changing schema or format.

## 10. Findings, Risks, and Unresolved Questions

### Confirmed findings

1. The normal task-state owner path is TaskManager → TaskSnapshotRepository → settings persistence adapter → AppContext publication after confirmed outcomes; settings helpers in that path are not dead just because UI components no longer import them.
2. `getSelectedTaskTopics()` has no current caller; C.12’s migration supersedes the C.6/C.11 debug references.
3. `getConfirmedTaskSettingsSnapshot()` and `commitTaskSettingsProjection()` have tests but no production callers. The former returns compatibility mirror data; the latter is a mirror-only legacy write wrapper.
4. `addItemToErrorTask()` has no repository production or test caller. Its body contains the sole `publishTaskList()` call. No active production, debug or recovery path reads task keys through `getAppSettingValue()`.
5. `applyAppSettingsPayload()` is called by Cloud-to-Local debug flow and updates settings persistence/mirror without TaskManager/AppContext publication. This is a confirmed gap; Cloud Sync remains out of scope.
6. Queue admission and persistence/reconciliation context are supplied through `runTaskTrainingCommand()` and active contexts. Repository bridge functions do not instantiate another queue.

### Risks / unresolved

- Repository search cannot establish whether exported APIs have untracked/external consumers.
- An external caller of `addItemToErrorTask()` could persist task fields and update the mirror without AppContext publication. No such invocation was found in the repository.
- Cloud payload restore can write task fields and update only the settings mirror in its direct chain. Its selected task/cursor/active phrase semantics and owner migration require the separately deferred Cloud Sync design.
- Several older documents describe former live consumers or obsolete locations. In particular, C.6’s Score/debug references and C.11’s debug-helper reference must not be used as current caller evidence after migrations.
- `loadAppSettingsFromDb()` updates the mirror but not AppContext. Current ordinary callers use it for settings reload/hydration; any external/full task replacement must use the existing TaskManager owner path, not infer that generic reload is a replacement protocol.

No source-vs-normative contradiction was found in the active TaskManager cursor, direction, Apply, matched, or queue/reconciliation bridges reviewed here. The Cloud-to-Local behavior is a known deferred implementation gap against the target external replacement boundary.

## 11. Recommended Cleanup Sequence

1. Remove `getSelectedTaskTopics()` after a final repository and external-consumer check; no replacement is needed because C.12 consumers now read AppContext snapshots.
2. Retire the `getConfirmedTaskSettingsSnapshot()` compatibility test/API; use AppContextStore tests for confirmed shared state and settings-specific tests for mirror isolation.
3. Finish the first package with `commitTaskSettingsProjection()` and its test after checking external usage. Keep the underlying TaskManager projection writer.
4. Review diagnostics and reconciliation controls separately. Preserve active persistence and recovery APIs.
5. In a separate ErrorItems cleanup, check both exports for external consumers. If compatible, remove `addItemToErrorTask()` and reassess `publishTaskList()` for removal once its sole call site is gone.
6. Keep Cloud Sync separate. Any later review of mirror publication and serialized task fields must account for active repository and recovery dependencies and preserve the current database representation.

## Verification

- Reviewed complete `src/db/settings.ts`, all listed API definitions, complete checked-in code/test references, active TaskManager/TaskSnapshotRepository/reconciliation call chains, and the specified normative and historical documents.
- Search distinguished declarations, direct and indirect calls, test-only calls, Cloud-only calls, ErrorItems calls, and no-caller exports. Historic docs/comments were not treated as runtime callers.
- Tests were not run; this stage changes only an audit document.
- `git diff --check` is run before commit and its result is reported separately.
- No production code, tests, ADR, or `TaskManagerContract.md` is changed.
