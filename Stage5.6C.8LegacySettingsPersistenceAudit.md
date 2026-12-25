> **Historical implementation snapshot — not a current normative contract.** This audit records repository/code behavior and recommendations from before Stage 04. Preserve its code observations only as facts about the audited revision. Any recommendation or exit criterion that requires persistence-before-publication, suppresses AppContext publication on SQLite failure, or uses reconciliation as the ordinary write-retry owner is superseded. Current target: atomically publish runtime state to AppContext, enqueue the exact immutable payload in `PersistenceCoordinator`, retry that payload in FIFO without repeating business effects, and enter fatal shutdown only after bounded retries are exhausted. See `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`. Do not infer current implementation conformance from this audit.

---

# Stage 5.6C.8 — Audit Legacy Settings Persistence Paths

## Scope and baseline

This is a read-only audit of production code at commit `5dbc14d07af23793e78a6824102fac2046d8268c`. No source, test, ADR, contract, or Cloud Sync code was changed for this audit.

The question is whether persisting ordinary legacy settings can write stale task state over the confirmed task projection. The audit follows the full `AppSettings` serialization, every production `saveAppSettingsToDb()` call site, task snapshot publication paths, and the debug/test registration boundaries.

## `saveAppSettingsToDb()` call sites

There are three production-reachable non-debug call sites, plus one additional development-only call site:

| Caller and location | User action / trigger | Fields changed before saving | Task fields used by the save |
|---|---|---|---|
| `App.tsx:84-94` | User leaves Settings. `handlePageChange` saves whenever the current page is `settings`, before switching pages. | No specific setting is changed at this call site. Settings controls may already have changed ordinary values through `setAppSettingValue`. | Reads `taskList`, `selectedTaskName`, and `reverseMode` from the in-memory legacy `AppSettings` entries when the queued save executes. |
| `src/components/BarChart.tsx:319-326` | User selects a chart grouping period. | `groupingPeriod` is first changed by `setAppSettingValue`. | Same three legacy in-memory task fields. |
| `src/components/BarChart.tsx:340-347` | User selects a chart grouping scope. | `groupingScope` is first changed by `setAppSettingValue`. | Same three legacy in-memory task fields. |

`src/debug/debugCommands.ts:277-280` is the additional development-only caller. `grantFullAccess()` is registered only on `globalThis.dbg` by `src/debug/registerDebugApi.ts:9-28`, whose registration returns immediately unless `__DEV__` is true. It is not a production UI save caller. The debug module itself is not wholly debug-only: `Settings.tsx:19` imports its Cloud functions, and `speechDb.ts:2,346-349` imports and uses its `reseedDb()` helper during normal empty-database seeding. Neither fact makes `grantFullAccess()` production reachable; the actual registration guard controls that command.

### What a generic save actually writes

`saveAppSettingsToDb()` at `src/db/settings.ts:470-480` runs in the shared TrainingCommandQueue, calls `buildSettingsObjectFromMemory()` at line 475, and passes that object to `writeSettingsSnapshot()` (`settings.ts:508-539`). `buildSettingsObjectFromMemory()` walks every `AppSettings` entry (`settings.ts:414-449`): it includes the in-memory `taskList`, normalized in-memory `selectedTaskName`, and in-memory `reverseMode`, as well as ordinary settings. The configured task-related keys are explicit in the `AppSettings` definitions at `settings.ts:48-98`.

`writeSettingsSnapshot()` replaces the complete row (`settings.ts:508-539`): it deletes from `appSettings`, then inserts `JSON.stringify(payload)`. It does not merge an ordinary setting with task fields from AppContext or read the current task snapshot. Therefore, if the compatibility mirror in `AppSettings` is stale when the queued save builds its payload, a successful ordinary settings save can persist that stale task projection. The `beforeCommandRelease` callback in `saveAppSettingsToDb()` does not change which payload is written.

`setAppSettingValue()` (`settings.ts:342-352`) rejects direct writes to `taskList`, `selectedTaskName`, and `reverseMode`; this prevents callers from changing those fields through the ordinary setter. It updates only its requested ordinary field in legacy memory. However, a later generic save still serializes all three task fields as described above. There is no settings-only database write API in the audited code.

## AppContext and compatibility mirror publication paths

| Path | Persistence order | Compatibility mirror / AppContext order | Can a generic full save observe a stale mirror? |
|---|---|---|---|
| Startup task load: `App.tsx:53-58` → `TaskManager.load()` (`TaskManager.ts:71-75`) | Reads the persisted task settings. | `TaskManager.load()` publishes the loaded task list/name to the legacy mirror through `repository.publish()` first, then publishes the AppContext snapshot. | No on successful load. The store begins without a snapshot; the mirror is synchronized before AppContext is published. |
| Save As and task deletion: `TaskManager.save()` (`TaskManager.ts:85-94`), called by `saveAs()` and `deleteTask()` (`:113-137`) | `repository.persist()` first. | Private `TaskManager.publish()` (`:51-62`) publishes legacy task settings first, then AppContext. | No on successful operation. Both publications happen in the same queued operation; a subsequent queued generic save sees the new mirror. |
| Next / cursor advancement: `TrainingController.nextPhrase()` (`TrainingController.ts:103-139`) → `TaskManager.advanceCursor()` (`TaskManager.ts:139-158`) | `repository.persistCursor()` first. | On committed persistence, `TaskManager.publish()` updates the compatibility mirror, then AppContext. Cancellation compensation persists the prior projection before returning; it does not publish a cancelled cursor transition. | No on successful publication. Generic saves share the command queue and cannot interleave inside the transition. |
| Matched operation: `MatchedOperationUseCase.execute()` (`MatchedOperationUseCase.ts:53-67`) → `TaskManager.commitMatchedOperation()` (`TaskManager.ts:160-179`) | `repository.persistMatched()` performs the matched transaction first. | On commit, `TaskManager.publish()` writes the compatibility mirror and then AppContext. The matched transaction remains the existing matched-operation transaction; this audit makes no change to it. | No on successful publication. The queue serializes the later full save after both publications. |
| Apply: `ApplyTaskUseCase.execute()` (`ApplyTaskUseCase.ts:42-70`) | `TaskManager.commitProjection()` persists the projection first (`TaskManager.ts:97-111`). | Apply then publishes AppContext at `ApplyTaskUseCase.ts:61` and updates the compatibility mirror afterward at `:63`. | **Yes, if the post-AppContext mirror update throws.** AppContext then contains the new snapshot while the legacy `taskList` / selected name may remain old. A later generic save serializes that stale mirror. The catch returns `applied-mirror-publication-failed` (`ApplyTaskUseCase.ts:64-66`) and does not roll back persistence or AppContext. This failure is explicitly modeled and tested by an injected throwing mirror in `__tests__/applyTaskUseCase.test.ts`; the test establishes the failure behavior, not that a normal valid projection naturally causes the mirror method to throw. |
| Training direction: `SetTrainingDirectionUseCase.execute()` (`SetTrainingDirectionUseCase.ts:24-48`) | `persistTrainingReverseMode()` persists a payload with the current confirmed AppContext task list/name and the requested direction (`settings.ts:483-504`). | Successful persistence updates the settings mirror via `publishCommandSettingsSnapshot()`, then `publishTrainingDirection()` updates AppContext. | No on success: the task fields used for persistence are explicitly copied from the current AppContext snapshot, and the mirror is updated before AppContext. If AppContext publication fails after persistence, the persisted/mirror direction may be ahead of AppContext; a later generic save will use the newer mirror direction. The code has a `persisted-publication-failed` return for this boundary (`SetTrainingDirectionUseCase.ts:39-45`). This is a direction publication failure, not a demonstrated stale task-list overwrite. |
| Phrase selection: `TrainingController.selectCurrentPhrase()` (`TrainingController.ts:64-73`) → `AppContextStore.publishPhraseSelection()` (`AppContext.ts:34-42`) | No persistence. | Publishes only the current phrase UID while retaining the existing task projection. | No task projection change; a generic save cannot persist a changed cursor from this publication because it does not change the task cursor. |
| Reconciliation recovery: `publishRecoveredSnapshot()` (`settings.ts:294-307`) | Reconciliation first rereads persisted settings through the queue runtime configured at `settings.ts:721-730`. | It restores the legacy settings snapshot, then calls the registered `TaskManager` recovery publisher. The publisher resolves the phrase and publishes the recovered task snapshot to AppContext (`TaskManager.ts:47-50`). | No on successful recovery. Settings and AppContext are rebuilt from the same recovered persisted snapshot before the blocked command queue resumes. |
| `loadAppSettingsFromDb()` (`settings.ts:463-468`) called by `BarChart.tsx:301-305`, `Score.tsx:49-53`, `Settings.tsx:48-55`, and `SpeechTrainerPhrase.tsx:276-282` | Reads the full persisted settings row; it does not write the database. | Updates legacy in-memory `AppSettings` via `publishCommandSettingsSnapshot()`. It does not publish an AppContext snapshot. | It can make the compatibility mirror reflect persisted values while AppContext retains a different state, if those sources already diverged. The read itself cannot overwrite database state; a later generic save would persist the values it loaded. |
| Cloud-to-Local payload import: `Settings.tsx:163-181` → `synchCloudToLocal()` (`debugCommands.ts:60-74`) → `applyAppSettingsPayload()` (`settings.ts:405-416`) | Writes the normalized complete settings payload to SQLite. | `applyAppSettingsPayload()` publishes the payload to legacy memory, but does not call TaskManager or AppContext. | This path can leave the legacy task fields and persisted settings different from the currently confirmed AppContext snapshot. The Settings UI imports/calls this Cloud function and shows it when `fullAccess` is true; it is not protected by the `registerDebugApi()` dev-only guard. Cloud Sync is explicitly deferred and unchanged by this audit. |

TaskManager’s normal `publish()` order is important: the repository mirror is updated before AppContext (`TaskManager.ts:51-62`). Apply is the exception: it publishes AppContext before compatibility mirror, and C.7.1 deliberately separates failure of those two steps. The normal success path in C.7 updates both; the exceptional mirror failure path leaves the known mismatch described above.

## Concrete stale-write scenarios and safe paths

### Confirmed conditional risk: Apply mirror update fails

1. AppContext is at task projection A and the settings mirror is at A.
2. Apply commits projection B to persistence.
3. Apply publishes B to AppContext.
4. `publishAppliedCompatibilityProjection(B, context)` throws before replacing the settings mirror; the result is `applied-mirror-publication-failed` and AppContext remains B.
5. The user changes a chart grouping preference in BarChart, or leaves Settings after changing an ordinary setting. Those paths enqueue `saveAppSettingsToDb()`.
6. `buildSettingsObjectFromMemory()` reads legacy task projection A and the full-row write stores A, replacing persisted task projection B.

Steps 2–4 and the result contract are established by `ApplyTaskUseCase.ts:42-70`; step 5 is established by `BarChart.tsx:319-347` and `App.tsx:84-94`; step 6 is established by `settings.ts:414-449, 470-480, 508-539`. The outcome is a concrete consequence **if** mirror publication throws. The test suite injects that throw; it does not establish a naturally occurring throw for valid task data. The audit therefore confirms the overwrite path and its precondition, but not the likelihood of that precondition in normal operation.

The generic save is queued, as are the task and ordinary setting mutations, so it cannot interleave between Apply’s AppContext publication and mirror update. The risk is a subsequent save after an unsuccessful mirror update, not a race through the middle of the successful Apply command.

### Cloud-to-Local task state replacement

With `fullAccess` enabled, the Settings UI calls `synchCloudToLocal()`. After cloud phrase replacement, that function restores settings and passes the response to `applyAppSettingsPayload()`. That function persists and publishes a complete settings snapshot to legacy memory, but there is no AppContext publication in its implementation. Thus the current in-memory and persisted task projection can diverge from AppContext. This path is concrete in source, but is Cloud Sync behavior and is expressly out of scope for implementation here. A generic save after the import will serialize the imported legacy task projection; it will not repair AppContext.

### Paths safe with respect to the identified ordinary-save overwrite

- **Normal Apply success:** DB persistence is followed by AppContext and compatibility mirror publication, both inside the shared command. Once the command succeeds, a later ordinary full save reads the updated mirror.
- **Save As, delete, Next/cursor, and matched success:** these persist first and then call `TaskManager.publish()`, which updates the mirror before AppContext within the command. A generic save is serialized after that command.
- **Successful reverse-mode change:** the write is built using the current confirmed AppContext task list/name plus the requested reverse mode, then the settings mirror and AppContext are updated. No normal successful path leaves the task projection stale.
- **Ordinary preference setters by themselves:** they mutate only the requested ordinary setting and reject task-list, selection, and direction keys. They do not write the database; their subsequent full save is safe only while the task mirror is synchronized.
- **Read-only settings loads:** `loadAppSettingsFromDb()` is not a write path. It can align legacy memory to persisted data but does not publish task state to AppContext, so it should not be treated as a task-state reconciliation mechanism.

## Remaining legacy reads and writes by runtime class

### Production-reachable

- `getAppSettingValue()` / `getAppSettingsSnapshot()` read legacy in-memory settings (`settings.ts:353-370`). Production consumers include chart grouping/preferences, Settings UI ordinary values, ASR setup, and speech direction helpers. Task fields are explicitly rejected by the setter, but task-related reads remain in legacy APIs.
- `setAppSettingValue()` is used by BarChart (`groupingPeriod`, `groupingScope`) and Settings (`asrModelType`, `openAiApiKey`, `rowsCloudDataSource`). These calls queue ordinary in-memory updates. BarChart subsequently uses the full save; Settings navigation uses the full save on exit.
- `loadAppSettingsFromDb()` is used by the four screen paths listed above. It reloads all legacy values from the database but does not reconcile AppContext.
- `saveAppSettingsToDb()` is reachable from App navigation and the BarChart actions described above.
- Cloud-to-Local is imported by the production Settings component and is conditionally rendered when `fullAccess` is true. It uses `applyAppSettingsPayload()` to write the full payload and update legacy memory without AppContext publication. Cloud code remains deferred.
- `TaskSnapshotRepository` and settings persistence functions continue to read/write task projections in the legacy `appSettings` JSON row as the persistence backend. TaskManager’s repository APIs own those task writes; they are not ordinary UI settings writes.

### Development-only

- `grantFullAccess()` changes the ordinary `fullAccess` value and then invokes the generic full save. It is exposed through `globalThis.dbg` only when `__DEV__` is true (`App.tsx:60-64`, `registerDebugApi.ts:9-28`). It can serialize task fields just like any generic save, but it is not a production command.
- Other debug commands that use cloud or reseeding functions are not all debug-only by module location alone. Reachability depends on their actual imports and UI/API registrations. This audit makes no broader “debug module is debug-only” claim.

### Test-only

The additional references under `__tests__` are test fixtures and assertions, not production callers. They include direct coverage of generic full saves and queue timing in `settingsTaskCursorPersistence.test.ts`, and mocked save behavior in `App.navigationLifecycle.test.tsx`. No test file was changed by this audit.

## Assessment and minimum next step

Stage 5.6C.7 removes the ordinary-success ordering gap by publishing the Apply compatibility mirror after AppContext in the same queue command. Stage 5.6C.7.1 correctly reports mirror failure without claiming AppContext publication failed. These changes **partially reduce, but do not fully eliminate**, the overwrite risk: a generic full save still takes task fields exclusively from legacy in-memory `AppSettings`, and the modeled Apply mirror-failure path can leave that mirror stale. The Cloud-to-Local settings payload path is another existing source of AppContext/legacy divergence and remains deferred.

The smallest follow-up should stay within existing persistence ownership and the shared queue: make ordinary-setting persistence preserve task fields from the current confirmed task snapshot, or add an ordinary-setting persistence operation that does not rewrite task-related fields. No such settings-only persistence path exists in the current code. Cloud-to-Local reconciliation requires its separately deferred stage. This audit does not select or implement either change.

## Verification limits

This audit is based on static call-chain inspection at the stated commit. Tests and builds were not run because no code or tests were changed. The injected mirror-failure test proves the explicit failure result and AppContext behavior; it does not prove that valid production data naturally causes the mirror publisher to throw. The audit also does not establish cloud server payload contents or Cloud Sync concurrency behavior.
