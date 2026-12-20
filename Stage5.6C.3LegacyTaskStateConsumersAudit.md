# Stage 5.6C.3 — Legacy Task-State Consumer Audit

**Status:** Audit only
**Repository:** `Orudnev/SpeechTrainerAI`
**Branch and audited HEAD:** `master`, `c201e250603b50ab5c92f90730338f409ed4cd55`

## 1. Objective and scope

This audit identifies current production code that reads task state through the legacy `settings.ts` singleton, directly or through helpers. It records the call paths, timing and stale-state risks, migration paths that already exist, compatibility-only uses, and the separate cloud-to-local replacement path. It makes no code or architecture changes.

The accepted target remains the one in `ArchitectureDecisionRecord.md` and `TaskManagerContract.md`: `AppContextStore` publishes the confirmed task snapshot; `TaskManager` owns task operations and persistence; `TrainingController` owns navigation and training lifecycle; the existing `TrainingCommandQueue` serializes commands. This audit proposes no additional owner, queue, synchronization mechanism, identifier, or persistence path.

## 2. Method and inspected areas

The audit used repository-wide searches for `getAppSettingValue`, `AppSettings`, `loadAppSettingsFromDb`, task fields (`taskList`, `selectedTaskName`, `reverseMode`, `indf`, `indr`, selected topics), legacy selectors/helpers, direct settings imports, and callers of `getAsrEngineId`, settings reload/save, cloud synchronization, and ErrorItems compatibility. Search results were traced through imports and runtime entry points. Test files were excluded from the production inventory and checked separately for legacy helper use.

Inspected current implementation areas include:

- `App.tsx`; `src/application/{AppContext,AppReactContext,TaskManager,TaskSnapshotRepository,TrainingController,SetTrainingDirectionUseCase}.ts` and `ApplyTaskUseCase.ts`.
- `src/components/{Settings,SpeechTrainerPhrase,Score,TaskEditor,BarChart}.tsx`, plus `src/components/trainerTaskSubscription.ts`.
- `src/db/settings.ts`; `src/debug/{debugCommands,registerDebugApi}.ts`.
- `src/speech/asr/AsrService.ts`; `src/helpers/{getNextItemUid,statistics,webApiWrapper}.ts`.
- Current ADR §§8.2–8.4 and 9; current TaskManagerContract; Stage 5.6 legacy and Stage 5.6B audits.

The earlier Stage 5.6B audit is a baseline only. This document records current HEAD: Score consumes the AppContext snapshot (Stage 5.6C.1), and TaskEditor ordinary editing/Save As consumes TaskManager/AppContext (Stage 5.6C.2). The remaining exported `addItemToErrorTask` helper is a standalone legacy ErrorItems path, not TaskEditor’s normal editing path.

## 3. Production consumers and call paths

| Consumer and read | Runtime call path | Read timing and stale-state risk | Existing migration path |
|---|---|---|---|
| `src/components/Settings.tsx:44` reads `reverseMode` from `getAppSettingValue`; the Switch renders this value (`:105–108`). | App navigation renders Settings → component render reads singleton. On mount, `:32–40` asynchronously calls `initSpeechDb()` and `loadAppSettingsFromDb()`, then updates preference drafts. Direction changes already call `app.setTrainingDirection.execute(value)` (`:110–129`). | Synchronous read on render. The mount reload is asynchronous and does not itself force a render for `reverseMode`; a render can show the pre-reload singleton. After a direction command, this local component is not subscribed to `AppContextStore`; the forced version update in `finally` rerenders, but still reads whichever value is currently in settings memory. | Read the confirmed `app.taskState` snapshot through the existing `AppContext` dependency, as the component already does for direction writes. The existing `setTrainingDirection` use case remains the direction mutation API. |
| `src/speech/asr/AsrService.ts:19–32`, `getAsrEngineId()`, reads generic preference `asrModelType` and task state `reverseMode`. | Production startup `App.tsx:52` → `AsrService.initAllEngines()` (`AsrService.ts:58–69`) → `getAsrEngineId()`. Trainer paths call it at `SpeechTrainerPhrase.tsx:99,180,455,655,740,773`; trainer actions retain it as `getTrainingEngineId` (`:202`). `AsrService.startSession` receives the selected engine ID explicitly. | Each call is synchronous and returns an ID at that point. Engine IDs are also captured into sessions; later changing direction does not change an existing session’s ID. The trainer subscribes to task snapshots and stops active ASR sessions on direction change (`SpeechTrainerPhrase.tsx:221–243`), but calls to the no-argument selector still read singleton `reverseMode`. Startup can run before task state initialization; the ASR engine selection may therefore use the singleton default/old setting. `asrModelType` is a generic preference and can remain a settings read. | Make direction an explicit input to the existing engine-selection call path, sourced by the current caller from the confirmed AppContext snapshot. `SpeechTrainerPhrase` already has the context snapshot/subscription and passes an engine ID to sessions. Startup requires an existing application-level confirmed snapshot contract before selecting a direction-dependent engine; do not add a parallel observer or state owner. Preserve explicit session engine identity and the current stop-on-direction-change lifecycle. |
| `src/debug/debugCommands.ts:88` reads `reverseMode` in `printRows`. | Development-only global API registration (`App.tsx:55–56` → `registerDebugApi`; `registerDebugApi.ts:9–25`, guarded by `__DEV__`) → `dbg.listc()` → `listimpl()` → `printRows()`. | Synchronous debug formatting read; potentially stale if run after state replacement without refreshing the settings singleton. | Category C; no production migration is required. If retained, debug output can accept the direction from an existing snapshot when convenient. |
| `src/debug/debugCommands.ts:150` calls `getSelectedTaskTopics()`, which reads `taskList` and `selectedTaskName` at `src/db/settings.ts:738–743`. | Development-only `dbg.getSelTopicItems()` registered as above → `debugCommands.getSelTopicItems()` → legacy selected-topic helper → SQL query. | The helper is synchronous, then the caller performs async DB access using the returned topic array. Its selected task/topics can be stale relative to AppContext. | Category C; no production screen calls this API. |

| Cloud settings backup serializes task fields in the legacy settings snapshot. | Settings “Upload Local db to Cloud” (`Settings.tsx:160–174`) → `synchLocalToCloud()` (`debugCommands.ts:76–85`) → `SendDatabaseToCloud()` → `backupSettings()` (`webApiWrapper.ts:40–58`) → `getAppSettingsSnapshot()` (`settings.ts:367–373`). | Snapshot is read synchronously after the asynchronous row upload. The export uses the settings singleton and can contain task state older than AppContext, especially after cloud replacement or another path that leaves the mirror stale. | Existing cloud backup compatibility path (B/E boundary), not an ordinary screen task read. Resolve cloud payload semantics and confirmed-state source with the separate cloud replacement decision. |

### Other paths checked

- `Score.tsx:78–114,134–145` reads `taskList`, `selectedTaskName`, direction and cursor from `SharedTaskSnapshot`; its `loadAppSettingsFromDb()` call (`:51`) is intended to load chart preferences. That API reloads the full settings singleton and does not itself publish the loaded task snapshot to AppContext. Score is not a remaining direct legacy task-field read, but its reload has broader settings side effects than the chart preference consumer needs.
- `TaskEditor.tsx` ordinary editing subscribes to `appContext.taskState` and uses `appContext.taskManager`; Save As is implemented there via TaskManager (Stage 5.6C.2). It is not a remaining legacy task-state consumer.
- `SpeechTrainerPhrase.tsx` reads task/direction state from `ctx.taskState` and uses `TrainingController`; its separate calls to `loadAppSettingsFromDb()` do not serve as its task-state read API and do not themselves publish the reloaded task state to AppContext. It does, however, call the legacy-backed `getAsrEngineId()` as detailed above.
- `BarChart.tsx:299–305` and `src/helpers/statistics.ts:39–40` read `groupingPeriod` and `groupingScope`, which are generic chart preferences (category D). `BarChart`’s `loadAppSettingsFromDb()` is a whole-settings reload. Its `saveAppSettingsToDb()` calls persist a full settings snapshot assembled from the singleton (`settings.ts:467–477`), so they can also write whatever task fields are currently in that singleton. This is a generic preference writer with a task-snapshot coupling risk, not a direct task-state read by BarChart. Keep the distinction visible in any follow-up persistence work.
- `App.tsx:81` calls `saveAppSettingsToDb()` when leaving Settings. This is another full-settings persistence call (implemented at `settings.ts:467–477`); it serializes task fields held in the singleton even though the navigation handler does not directly read them. It therefore shares the stale full-snapshot write risk and is not a direct UI task-state consumer.
- `src/helpers/getNextItemUid.ts:166–188` contains `advanceTaskCursorIfActive`, which reads `taskList` and persists cursor projection through the compatibility settings adapter. Repository-wide source search found no production caller. `getItemUid()` (`:254–262`) reads selected task state but has no production source caller after Score migration. `GetLearnTaskUid(task, isReverse)` (`:225–229`) reads only its explicit task argument and has no production source caller. These are retained legacy/helper exports, not current production consumers; verify external consumers before removal.
- `TaskEditor.tsx:228–250` exports `addItemToErrorTask`, which reads and persists the legacy task list in a queued standalone ErrorItems compatibility path. No in-repository production caller was found. It is not part of ordinary TaskEditor operations, target Task/Training ownership, or matched processing (category B).
- `AsrService.ts:103` reads `openAiApiKey` in `prepareEngine`; this is a generic credential preference, not task state (category D).
- `getAppSettingValue` and `AppSettings` usages inside `src/db/settings.ts` implement storage, normalization, settings snapshot compatibility, and TaskManager repository adapters. They are persistence/reconciliation internals, not UI task-state consumers. Recovery publication is wired from TaskManager (`TaskManager.ts:48–52`) and preserves the current AppContext publication path.
- `src/components/SpeechCompare.ts:116` reads `synonyms`, a generic speech preference, not task state.
- `src/helpers/webApiWrapper.ts:7` reads a whole settings snapshot for cloud upload. Its production call path and stale-snapshot risk are included in the table above; it is not an ordinary screen task consumer.

## 4. `AsrService.getAsrEngineId()` findings

The selector reads two independent inputs: `asrModelType` chooses the engine family, while `reverseMode` chooses its language variant (`AsrService.ts:19–32`). The model family is a generic preference. Direction is task/training state and should come from the currently confirmed AppContext snapshot because engine language must match the current training direction.

The service currently reads the singleton itself because the helper has no parameter and lives in the service module. That makes the helper convenient for startup and all trainer call sites, but hides the task-state dependency. The trainer already has an AppContext dependency and snapshot subscription; it stops the current training session when direction changes. This lifecycle should remain: select the engine using confirmed direction at session-selection time, then preserve the chosen explicit engine ID for the session, and stop/restart through existing lifecycle when the published direction changes. Do not change ASR session identity or add an event bus, service-held direction cache, or second synchronization mechanism.

The narrow migration is to make the existing selector’s direction input explicit at call sites and pass the current confirmed snapshot’s `reverseMode`; keep the family preference read where it is or pass it through the existing preference API. Startup’s `initAllEngines()` is the special ordering dependency: `App.tsx` invokes it independently of the task snapshot load path, so it needs the established application-level startup contract to provide confirmed direction before direction-dependent initialization. This audit does not prescribe a new bootstrap mechanism. If Vosk initialization is performed for the selected language, preserve that behavior and verify startup and direction-change timing when the follow-up is implemented.

Potential behavior risks to verify in a later implementation include: default or stale direction during startup; selecting an engine from a snapshot that changes before session start; ensuring a direction change stops the old session before a new session uses the new language; and keeping command ASR’s explicit Vosk/session role behavior unchanged. No code was changed here.

## 5. Classification A–E

| Category | Current findings |
|---|---|
| **A — Production task-state consumers to migrate** | `Settings`’ direct `reverseMode` render read; `AsrService.getAsrEngineId()`’s direct `reverseMode` read, including `SpeechTrainerPhrase` and startup call paths. Both can use the existing AppContext snapshot contract; no new owner is needed. |
| **B — Legacy persistence/compatibility with separate purpose** | `addItemToErrorTask` standalone legacy ErrorItems helper; `advanceTaskCursorIfActive` and the no-caller selected-task helper exports in `getNextItemUid.ts`; settings repository, snapshot load/save and recovery adapters; outbound cloud settings backup through `getAppSettingsSnapshot()`. These are not evidence that ordinary task consumers should read the singleton. ErrorItems remains outside target Task/Training and matched processing per ADR §9. |
| **C — Debug/test-only** | `debugCommands.printRows` reads direction; `dbg.getSelTopicItems` reads selected topics through `getSelectedTaskTopics`. Both are only registered in development. Legacy helpers with no production call site are listed under B as retained exports, not claimed as active consumers. |
| **D — Generic preferences** | ASR model family, OpenAI key, chart grouping period/scope, cloud data source, full-access flag and other non-task settings. Their `getAppSettingValue` use is outside task-state migration. Whole-settings load/save wrappers remain coupled to task fields as noted above. |
| **E — Separate architectural decision** | Cloud-to-local payload replacement updates task settings outside ordinary TaskManager operations and currently does not publish the replacement to AppContext. It needs a separate decision before it can be folded into the confirmed task-state path. |

## 6. Cloud-to-local replacement

The production entry is the Settings screen button (`Settings.tsx:145–158`) → `synchCloudToLocal()` (`debugCommands.ts:61–73`) → fetch rows and `syncPhrasesRows(rows)` → restore cloud settings → `applyAppSettingsPayload(cloudSettings)` (`settings.ts:405–414`). `applyAppSettingsPayload` runs a `replace-app-settings-payload` command through the existing queue, initializes the DB, writes the settings snapshot and calls `publishCommandSettingsSnapshot`.

That command publishes the settings singleton and records task settings as confirmed, but does not call the TaskManager/AppContext task snapshot publisher. Thus a cloud payload can replace persisted `taskList`, `selectedTaskName`, or `reverseMode` while existing AppContext consumers continue seeing the earlier snapshot. This is a state-replacement/publication gap, separate from ordinary reads through the singleton. The operation also synchronizes phrase rows before settings, so readers may observe a period where phrase data and task state are from different points in the replacement flow. The audit does not assign a new owner or propose a replacement protocol; determine the intended cloud replacement semantics and publication boundary separately, then route any accepted task-state publication through existing architecture and queue ownership.

`synchLocalToCloud()` is also exposed from Settings. It uploads phrase rows and then `SendDatabaseToCloud()` backs up the current settings snapshot. This outbound settings serialization is distinct from inbound cloud-to-local replacement; both use the legacy settings representation and can carry task fields.

## 7. Migration risks and recommended order

1. Resolve the cloud replacement publication semantics separately (category E), because it can change the persisted settings snapshot and invalidate assumptions made by consumers.
2. Migrate the Settings `reverseMode` display to the existing confirmed snapshot subscription/read path. Keep the existing direction mutation through `setTrainingDirection`.
3. Migrate direction-dependent ASR selection by passing confirmed direction explicitly through existing call sites, including startup. Preserve session identity, Vosk preparation, command-session behavior, and stop-on-direction-change behavior; validate initialization ordering and active-session transitions.
4. Decide whether development-only task selectors and unused legacy helper exports remain useful. They are not production blockers; any removal should account for out-of-repository debug consumers.
5. Address whole-settings persistence coupling separately if generic chart preference save/reload remains capable of overwriting task fields from stale singleton memory. Keep generic preference use out of the task-consumer list.

Score and TaskEditor/Save As are already migrated at this HEAD and should not be repeated. Keep the existing shared `TrainingCommandQueue`, TaskManager persistence and AppContext publication architecture. Do not restore ErrorItems ownership or include ErrorItems in matched processing.

## 8. Verification record

- Audited branch/HEAD: `master` / `c201e250603b50ab5c92f90730338f409ed4cd55`.
- Search and call-site trace covered direct settings reads, task field selectors, helper indirection, callers, debug registration, ASR initialization/session paths, and cloud sync entry points.
- Current production direct task-state read inventory: Settings `reverseMode`; ASR selector `reverseMode` (called at startup and trainer sites). Current indirect whole-snapshot read: outbound cloud settings backup. Current debug-only reads: debug row formatting direction and selected task topics. Ordinary Score and TaskEditor task state comes from AppContext/TaskManager.
- Generic chart preferences are categorized separately. The task-state coupling in full-snapshot persistence is explicitly recorded.
- Cloud-to-local replacement is documented separately from ordinary reads.
- No source, tests, ADR, contract, or other existing documents were changed as part of this audit.
