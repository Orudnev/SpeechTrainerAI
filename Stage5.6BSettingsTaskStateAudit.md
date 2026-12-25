> **Historical implementation snapshot — not a current normative contract.** This audit records repository/code behavior and recommendations from before Stage 04. Preserve its code observations only as facts about the audited revision. Any recommendation or exit criterion that requires persistence-before-publication, suppresses AppContext publication on SQLite failure, or uses reconciliation as the ordinary write-retry owner is superseded. Current target: atomically publish runtime state to AppContext, enqueue the exact immutable payload in `PersistenceCoordinator`, retry that payload in FIFO without repeating business effects, and enter fatal shutdown only after bounded retries are exhausted. See `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`. Do not infer current implementation conformance from this audit.

---

# Stage 5.6B — Audit of Legacy Task State in `settings.ts`

**Status:** Audit only; no implementation changes.

**Authority:** `ArchitectureDecisionRecord.md` is authoritative. `TaskManagerContract.md` defines the reconciled target contract. `Stage5.6LegacyTaskStateCleanupAudit.md` is a historical implementation snapshot and must be rechecked against source. This document records current source facts separately from risks and policy questions.

## 1. Executive summary

`src/db/settings.ts` still owns a mutable module-level settings object that contains task list, selected task, and training direction. It is more than a settings serialization helper: live UI and service code reads task state from it, several paths write task projections through it, and generic preference writes serialize its full settings payload. AppContext is the accepted single confirmed in-memory task/training store, but these paths do not all keep the mirror synchronized.

The mismatch is observable in current control flow. Apply persists its candidate and publishes AppContext without publishing the legacy mirror. Save As persists and publishes the settings mirror without publishing AppContext. Cloud-to-local applies a settings payload and publishes the mirror without publishing AppContext. A settings-only database load likewise refreshes the mirror without publishing AppContext. Each can leave two in-memory values different; a later full-settings save may also serialize whichever task projection is currently in the legacy mirror.

The migration target is the existing AppContextStore, TaskManager, TaskSnapshotRepository, shared TrainingCommandQueue, and TrainingReconciliationCoordinator boundary. This audit proposes no owner, queue, barrier, receipt, identifier, deduplication mechanism, or new persistence mechanism. Save As active-selection behavior and cloud replacement semantics remain policy questions under the contract.

## 2. Verified normative constraints

- **AppContext:** ADR §§3–4 and TaskManagerContract §§2–3 make AppContext the single confirmed in-memory shared task/training state. A TaskManager snapshot is a read contract over that state, not another authority.
- **Ownership:** TaskManager owns task operations and task persistence; TrainingController owns training navigation/lifecycle. TaskManager must not depend on hidden global state or ErrorItems (ADR §§3–4; Contract §§2, 9).
- **Ordering:** conflicting commands use the one shared TrainingCommandQueue. The existing TrainingReconciliationCoordinator remains the only reconciliation owner (ADR §10; Contract §§2.4, 4).
- **Apply:** persist first, then publish the complete confirmed shared state atomically. On failure, retain the prior AppContext state, including for uncertain persistence outcomes (ADR §§5.1–5.3; Contract §5.1).
- **Direction and cursor:** confirmed changes publish through the existing owner/application boundary only after persistence (ADR §§6–7; Contract §6).
- **Matched operation:** exactly phrase statistics, result/history row, and task cursor transition are in one SQLite transaction; successful commit precedes publication. ErrorItems is excluded (ADR §8.2; Contract §7).
- **Matched duplicates:** no receipt/historical lookup, `matched_operation`, `operationId`, or other matched-event deduplication mechanism (ADR §§8.3–8.4; Contract §7). These are settled decisions, not open questions.
- **ErrorItems:** excluded from target Task/Training architecture and matched processing; the `Can't Remember` matched path must not update it (ADR §9; Contract §8). Any standalone legacy compatibility is outside the target architecture.
- **External replacement:** cloud task-state replacement must enter the existing shared queue and publish a normalized confirmed snapshot through the existing owner boundary. Selection/cursor/phrase replacement semantics remain open (Contract §9 and §11).

## 3. Legacy task-state inventory

The line numbers below refer to the inspected source at this audit. They are navigation aids, not stable identifiers.

| State or mechanism | Current location and behavior | Assessment |
|---|---|---|
| `AppSettings` mutable singleton | `src/db/settings.ts:48–100`; defaults include `reverseMode` (around 62), `taskList` (around 81), and `selectedTaskName` (around 93). The object also contains ordinary preferences. | Legacy in-memory settings store and full-payload serialization source. Its task fields are a second confirmed-looking projection beside AppContext. |
| Settings revision/generation metadata | `settings.ts:102–107`; `confirmedTaskSettingsRevision`, command/recovery generations, recovery publisher, and queue runtime. | Revision/generation and reconciliation runtime are not task data copies. Keep queue/reconciliation ownership intact; the task-settings revision must not be treated as AppContext authority. |
| Task normalization and cloning | `settings.ts:116–240`: clone, normalize task list/selection/settings, and snapshot publication helpers. | Needed by current settings persistence/load paths; not itself a second business owner. |
| Mirror publishers | `publishTaskList()` at ~264, `publishTaskSettings()` at ~277, `publishRecoveredSnapshot()` at ~294. They update task fields in `AppSettings`; recovery publication also invokes the registered TaskManager recovery callback. | Legacy bridge paths. Normal task publication may use the repository mirror before AppContext publication; other paths bypass one side. |
| Generic preference accessor | `getAppSettingValue()` ~333, `setAppSettingValue()` ~342. Direct writes to task list, selected task, and reverse mode are rejected; accepted preference writes run through the shared queue. | Keep generic preference access while removing task-state use. Maintain task/direction write guards. |
| Confirmed settings snapshot getter | `getConfirmedTaskSettingsSnapshot()` ~352 returns mirror task fields and settings revision/generation. Repository search found no production caller. | Compatibility API; its revision is not AppContext’s revision and is not evidence of the current shared confirmed snapshot. |
| Export/settings snapshot and payload | `getAppSettingsSnapshot()` ~367; normalization/application ~375–415. `applyAppSettingsPayload()` ~405 persists a complete payload and publishes the settings singleton. | Cloud/settings path remains live. Current application does not publish the TaskManager/AppContext snapshot. |
| Full settings snapshot construction/writes | `buildSettingsObjectFromMemory()` ~417; `writeSettingsSnapshot()` ~541 deletes/reinserts the serialized settings row in a transaction. | Generic settings writes include task fields from the legacy mirror unless an explicit task override is supplied. This is a stale-write risk when mirror and AppContext differ. |
| Matched operation adapter | `persistMatchedTaskOperation()` ~450; uses candidate task state with the matched atomic persistence path. | Required adapter for matched transaction. Keep exactly the ADR’s three logical effects and commit-gated publication. Do not add ErrorItems. |
| Settings-only load/save | `loadAppSettingsFromDb()` ~460 publishes settings snapshot only; `saveAppSettingsToDb()` ~467 writes from the settings singleton and does not publish AppContext. | Active callers exist. Load/save behavior can expose or preserve a split task projection. |
| Reverse mode persistence | `persistTrainingReverseMode()` ~482 uses confirmed AppContext task fields when supplied, writes the complete payload, then updates the settings mirror. The direction use case separately publishes AppContext. | Existing direction operation is coordinated, but other settings-only loads can still make reverse mode mirror differ from AppContext. |
| Cursor and task projection adapters | `saveTaskCursorProjectionToDb()` ~593 consults prior mirror state; `saveTaskSettingsProjectionToDb()` ~633 serializes supplied task projection with other settings from the mirror; `commitTaskSettingsProjection()` ~648 persists and publishes mirror only. | Repository/legacy adapters. `commitTaskSettingsProjection()` has no current production caller found; the other projection writer has TaskEditor and repository callers. |
| Repository-facing methods | `readTaskSettingsSnapshot()` ~678, `persistTaskSettingsSnapshot()` ~691, `publishConfirmedTaskSettings()` ~697. `TaskSnapshotRepository` delegates to these functions. | Retain as current persistence bridge until the existing TaskManager/repository boundary no longer relies on module task fields. |
| Legacy selected-task helpers | `getSelectedTaskTopics()` ~738; `getItemUid()` in `src/helpers/getNextItemUid.ts:254–262`. | Active Score path reads task selection/cursor through the mirror. |

The persisted `appSettings.settings` JSON remains the storage format in the inspected code. The audit does not propose a schema change.

## 4. Production consumers and call sites

| Consumer | Legacy task-state access | Current path and consequence |
|---|---|---|
| `App.tsx` | Startup invokes TaskManager load through `runTaskTrainingCommand`; page transition from Settings calls `saveAppSettingsToDb()`. | Startup TaskManager load is the coordinated path. Settings exit uses the generic full snapshot writer, whose task projection comes from the mirror. |
| TaskEditor load/reload | `loadTaskEditorSettingsFromAppSettings()` (`TaskEditor.tsx:96–111`) calls `loadAppSettingsFromDb()` then reads mirror task list/selection. `reloadTaskPreview()` calls that loader (~629). | Settings-only load can replace mirror state without updating AppContext; editor draft is then formed from that source. Draft state itself is local UI state. |
| TaskEditor Apply | Uses `appContext.taskManager.prepareProjection` and `appContext.applyTask.execute`. | Successful commit updates persistence and AppContext. `commitProjection()` does not publish the repository mirror (see §5). |
| TaskEditor Save As | Around `TaskEditor.tsx:673–742`, calls `saveTaskSettingsProjectionToDb()` then `publishTaskSettings()`. | Persists and updates legacy mirror; does not publish AppContext. Current UI path bypasses TaskManager’s existing `saveAs()` seam. Selection behavior remains unresolved. |
| Score | `Score.tsx:29–65, 75–78` loads settings, reads `reverseMode`, `getSelectedTaskTopics()`, then `getItemUid()`. | Live screen computes filtered task items, direction, and current item from settings mirror rather than AppContext. |
| Settings | `Settings.tsx:34` reloads settings; preference controls read mirror fields. Reverse mode action uses `setTrainingDirection.execute()`. Cloud actions invoke `synchCloudToLocal()` / `synchLocalToCloud()` (~151, 166). | Reverse change has an application use case; settings reload/cloud restore remain settings-module paths. Other preferences are not task state. |
| SpeechTrainerPhrase | Mount loads settings at ~272; trainer actions use controller/AppContext. | The settings-only load can refresh mirror while controller reads AppContext. Local phrase/index/display values are view/runtime projection, not a replacement confirmed task store. |
| ASR service | `src/speech/asr/AsrService.ts` reads `reverseMode` and ASR preference through settings getters. | Direction-sensitive service reads can differ from AppContext after settings-only replacement. Other ASR preferences remain generic settings. |
| BarChart | `BarChart.tsx:303–344` loads and writes grouping preferences using generic settings functions. | It does not intentionally select a task, but generic save writes a full settings payload including task fields from the mirror. |
| Debug API | `registerDebugApi.ts:9–24` exposes `grantFullAccess` and `getSelTopicItems`; `debugCommands.ts:149, 276–278` reads selected task data or saves full settings. | Dev API is a real callable path in development builds. `grantFullAccess()` changes a preference then invokes generic full save. |
| Cloud sync functions | `debugCommands.ts:61–76`; Settings calls them directly. Cloud-to-local syncs phrase rows and applies settings payload. | Live UI path, not merely dead debug code. Phrase-row synchronization and task/settings replacement are distinct writes. |
| Old cursor helper | `advanceTaskCursorIfActive()` at `getNextItemUid.ts:166–224` reads the singleton and uses an injected persistence callback. | Repository search found no active production caller after the earlier cleanup; tests/compatibility may still reference it. Current trainer navigation uses TrainingController/TaskManager. |
| `TaskSnapshotRepository` | Delegates read/persist/publish to settings module adapters. | Persistence boundary still touches the mirror; not all its methods are equivalent to AppContext publication. |

`getConfirmedTaskSettingsSnapshot()` and `commitTaskSettingsProjection()` have no current production caller found in repository search. This is a bounded search finding, not a claim about external consumers.

## 5. Write chains and split-state behavior

| Operation | Current write/publication chain | Resulting task-state destinations |
|---|---|---|
| Startup TaskManager load | App startup → shared queue → TaskManager → TaskSnapshotRepository read/publish → AppContext | Normal load publishes the confirmed snapshot through the task owner path and initializes shared state. |
| Apply | ApplyTaskUseCase → shared queue → `TaskManager.commitProjection()` → repository persistence → `AppContextStore.publishAppliedSnapshot()` | SQLite and AppContext move to candidate B; settings mirror is not published by `commitProjection()`. If it held A, it stays A. This is source-confirmed. |
| Normal cursor/matched publication | Training use case/controller → shared queue → TaskManager/repository persistence → TaskManager publish/mirror → AppContext | Successful confirmed operations mirror then publish; matched persistence remains exactly three effects and commit-gated. No receipt or ErrorItems write is involved. |
| Save As in TaskEditor | Existing command wrapper → `saveTaskSettingsProjectionToDb()` → `publishTaskSettings()` | SQLite and settings mirror receive created/selected task B; AppContext remains its prior snapshot A. Source-confirmed; selection policy is not resolved by this audit. |
| Cloud-to-local replacement | Settings UI → `synchCloudToLocal()` → phrase-row sync → `applyAppSettingsPayload()` → full settings write → settings-only mirror publish | Phrase data and settings payload follow separate persistence calls; mirror/database task settings can become B while AppContext remains A. Source-confirmed for task snapshot publication omission. |
| Settings-only reload | UI/Score/editor/trainer → `loadAppSettingsFromDb()` → serialized read → mirror publish | Mirror becomes the persisted value; AppContext is not published by this function. Source-confirmed. |
| Generic preference save | App/BarChart/debug caller → `saveAppSettingsToDb()` → `buildSettingsObjectFromMemory()` → `writeSettingsSnapshot()` | Complete serialized settings row takes task fields from the module mirror. It does not merge task state from AppContext. |
| Direction change | SetTrainingDirectionUseCase → shared queue → `persistTrainingReverseMode()` with AppContext task fields → mirror publication → AppContext publication | Existing coordinated path writes direction and task snapshot; it does not make unrelated settings-only loads publish AppContext. |
| TaskEditor legacy projection wrapper | `commitTaskSettingsProjection()` → projection persistence → `publishTaskSettings()` | Mirror only. No production caller found; preserve as legacy evidence, not target behavior. |

### Concrete divergence scenarios

1. **Apply leaves the mirror behind.** Let both stores contain A. Apply B succeeds. `commitProjection()` persists B; `ApplyTaskUseCase` then publishes B into AppContext. No repository mirror publish occurs on this path, so `AppSettings.taskList/selectedTaskName` remain A. Score or another mirror reader can therefore observe A while training reads B from AppContext.
2. **Save As leaves AppContext behind.** Let AppContext contain A. The current editor Save As writes the chosen projection and calls `publishTaskSettings()`. The database and mirror contain B, while AppContext still contains A. Existing TaskManager `saveAs()` is not used by this UI path; its accepted selection policy remains open in Contract §5.2.
3. **Cloud replacement leaves AppContext behind.** A successful cloud-to-local payload applies a normalized full settings object to the database and module singleton. `applyAppSettingsPayload()` does not publish a normalized TaskManager snapshot to AppContext. The settings mirror/database can thus contain B while the shared snapshot remains A. The contract’s replacement policy remains open in Contract §§9 and 11.
4. **Settings-only reload refreshes one store.** A caller loads the persisted settings after a database/mirror difference. `loadAppSettingsFromDb()` updates the singleton but not AppContext. Score/editor/Settings/trainer mount paths call this function, so each can use mirror data while controller operations still use AppContext.
5. **A full save can serialize a stale task projection.** `saveAppSettingsToDb()` builds the full JSON from `AppSettings`. If the mirror remains A after Apply has confirmed B in AppContext, a later generic preference save can write A’s task fields into the settings row. This is a conditional consequence of the verified writer source, not a claim that every preference save currently occurs in that timing window. Apply’s explicit unknown-outcome rule in ADR §5.2 separately permits a later write from the last confirmed AppContext state to replace an uncertain physical DB candidate; it does not authorize using a stale settings mirror as that state.
6. **Mixed direction reads after replacement.** After settings-only load/replacement changes mirror `reverseMode` but not AppContext, ASR/settings consumers can read the mirror’s direction while controller/navigation consumers read AppContext. The code exposes both reads; exact user-visible timing depends on the caller sequence.
7. **Editor draft can be sourced from a different snapshot.** The editor loader first reloads settings into the mirror and forms a local draft from it, while Apply’s base revision validation reads TaskManager/AppContext. If those stores diverge, the displayed draft source and base confirmed revision do not describe the same projection. The draft is UI-local; this is a stale-source risk rather than a third authority.

## 6. Save As and cloud replacement are separate policy cases

### Save As

**Verified source fact:** the current TaskEditor UI persists and publishes through settings-module task projection functions and does not publish AppContext. TaskManager already exposes a `saveAs()` operation with a selection argument, but the inspected UI does not use it.

**Normative constraint:** Contract §5.2 leaves preserve-current versus select-created unresolved. Once decided, any active selection/phrase transition must be coordinated at the application level; no separate owner or queue is introduced.

**Migration dependency:** decide the documented selection policy, then route the existing UI operation through TaskManager and the existing command/application boundary. The task audit does not select a behavior or prescribe a new API.

### Cloud-to-local replacement

**Verified source fact:** Settings invokes cloud sync in the live UI. Cloud-to-local updates phrase rows and then applies settings payload through the settings module. The payload path writes/publishes the mirror, not AppContext. Phrase rows and task/settings state do not share one transaction in this implementation.

**Normative constraint:** Contract §9 requires external task-state replacement to use the shared queue and publish a normalized confirmed snapshot through the existing owner boundary. Selection, cursor, and active phrase behavior remain open (Contract §11).

**Migration dependency:** resolve those replacement semantics and route task-state replacement through the existing queue/TaskManager/application boundary. Keep phrase-data synchronization distinct from task-state ownership. Do not infer merge/version policy or introduce another persistence owner.

## 7. APIs and mechanisms removable after migration

Removal is conditional on migrating all in-repository consumers and checking external consumers where applicable.

| Candidate | Removal condition |
|---|---|
| Task fields in `AppSettings` (`taskList`, `selectedTaskName`, task-backed `reverseMode` mirror) | All production reads and writes use AppContext/TaskManager contracts; persistence payload construction no longer relies on a second task projection. Preserve ordinary preferences. |
| `publishTaskList()` / `publishTaskSettings()` and direct mirror publication | No caller needs to publish a second task projection. Recovery publication must still reach AppContext through the existing reconciliation/TaskManager owner. |
| `getConfirmedTaskSettingsSnapshot()` and its mirror-only revision | No production/external compatibility need remains; AppContext revision is the confirmed shared-state revision. |
| `getSelectedTaskTopics()` and `getItemUid()` | Score and any debug/other readers have moved to the existing AppContext snapshot/TaskManager read contract. |
| `advanceTaskCursorIfActive()` and its settings-based cursor path | Current controller/TaskManager path covers production navigation and applicable tests/compatibility are reviewed. Keep unrelated helpers in the same module. |
| `commitTaskSettingsProjection()` | Confirm no external consumer; tests/compatibility no longer require a direct mirror-only task write. |
| Direct TaskEditor Save As projection/publish calls | UI uses the existing TaskManager Save As operation under the resolved selection policy. |
| Settings-module task-specific normalization/publication adapters | TaskSnapshotRepository/TaskManager owns task persistence and confirmed publication without these module globals. Remove only after repository adapters no longer depend on them. |

These are later migration candidates, not changes made by this audit. `persistMatchedTaskOperation()` and the matched transaction boundary are not candidates for removal unless a replacement preserves ADR §8.2 exactly.

## 8. APIs and mechanisms to retain during migration

- Keep the one shared TrainingCommandQueue and the existing TrainingReconciliationCoordinator and recovery runtime (ADR §10). Their singleton runtime metadata is not an extra task-state owner.
- Keep generic preference read/write and serialization needed for non-task settings. `setAppSettingValue()` must continue to reject direct task-list, selected-task, and direction mutation while those fields exist in compatibility state.
- Keep `TaskSnapshotRepository` and its TaskManager-facing persistence/publication responsibilities until all task-state paths use the existing owner boundary. Do not create a replacement persistence owner.
- Keep the current storage format unless a separately authorized schema decision changes it. Normalization remains necessary at the boundary where persisted state is read.
- Keep `persistMatchedTaskOperation()` on the matched path with exactly the three effects in ADR §8.2 and publication only after commit. No receipt, `matched_operation`, `operationId`, or matched deduplication layer.
- Keep cloud/settings snapshot functionality while it serves the live Settings UI; migrate its task-state portion under the existing owner boundary before removing compatibility functions.
- Keep local editor draft and trainer presentation state where it represents UI projection/lifecycle rather than confirmed task authority.

## 9. Phased migration plan and exit criteria

### Phase 0 — Confirm the baseline and policy dependencies

- Treat this inventory as source evidence; re-run repository-wide searches before each code change because call sites can change.
- Resolve only already documented policy questions before paths whose semantics depend on them: Save As selection, cloud replacement selection/cursors/phrase, and relevant task deletion fallback (Contract §§5.2, 5.4, 9, 11). Do not infer answers in implementation.
- Preserve shared queue, reconciliation, matched transaction, and storage format boundaries.

**Exit criteria:** decisions are recorded in the authoritative contract/ADR workflow; no new owner or mechanism is proposed as a substitute for those decisions.

### Phase 1 — Move task-state reads to the confirmed shared snapshot

- Migrate Score’s selected topics/current cursor/direction reads to AppContext/TaskManager’s existing read contract.
- Migrate TaskEditor load/reload inputs from the settings mirror to the existing TaskManager snapshot while keeping unsaved editor draft local.
- Migrate reverse-mode consumers in Settings, ASR, and any direction-sensitive display/calculation to AppContext’s confirmed value or existing application operation.
- Migrate debug task selectors and review the obsolete helper callers. Keep ordinary preference reads on the settings API.
- Retain `loadAppSettingsFromDb()` only for the settings responsibilities that still need it; it must cease to republish task fields as a second confirmed store.

**Exit criteria:** production task list, selection, cursor, and direction readers do not read `AppSettings` or settings-based helper projections. AppContext/TaskManager is the only confirmed shared task-state read view.

### Phase 2 — Route task-state writes and replacement through existing ownership

- Route Save As through existing TaskManager operation and the shared application command boundary after its selection policy is settled.
- Route cloud task-state replacement through the shared queue and existing TaskManager/application owner after replacement policy is settled; keep phrase synchronization separate.
- Ensure generic preference persistence does not serialize task state from a stale mirror. Use the existing confirmed task owner’s projection at the existing persistence boundary; do not add a queue, owner, or persistence protocol.
- Keep Apply and direction publication consistent with their accepted commit/publication boundaries. Keep cursor and matched writes on existing task/application paths.

**Exit criteria:** every task-state mutation/replacement persists through the existing task owner and publishes the normalized confirmed snapshot to AppContext after success; generic preference writes cannot replace task fields from an obsolete mirror.

### Phase 3 — Remove the mirror and obsolete compatibility surface

- Once all readers/writers are migrated, remove the task fields and mirror-only publication/revision APIs listed in §7.
- Retain generic settings serialization and only those repository adapter functions still required by TaskManager.
- Remove the settings-based cursor helper only after verifying remaining test/external use and preserving current navigation behavior.

**Exit criteria:** source search finds no production task-state access through `AppSettings`, `getAppSettingValue()` task keys, `getSelectedTaskTopics()`, `getItemUid()`, or settings-only task publication. One AppContext confirmed snapshot remains; TaskManager/TrainingController ownership and queue/reconciliation constraints hold.

### Phase 4 — Verify boundaries and regression behavior

- Verify each task mutation publishes only after successful persistence and that failed/uncertain Apply retains prior AppContext state as specified.
- Verify cursor and direction transitions use current owner/queue boundaries.
- Verify matched persistence is exactly phrase statistics + result/history + task cursor, in one SQLite transaction, with AppContext publication only after commit. Confirm `Can't Remember` does not update ErrorItems and no receipt/dedup mechanism exists.
- Verify Save As and cloud replacement against their resolved policies, including phrase/cursor/selection state and command ordering.
- Search all production code for legacy task singleton reads/writes and review every remaining match as non-task preference or persistence DTO code.

**Exit criteria:** all checks above pass; legacy settings may still store a JSON DTO, but no second mutable in-memory confirmed task state remains.

## 10. Unresolved policy questions

These are the remaining policy questions found in the authoritative contract; this audit does not answer them:

- Does Save As preserve current selection or select the created task? (Contract §5.2.)
- On cloud/external task replacement, what happens to selected task, both cursors, and active phrase? (Contract §§9, 11.)
- What is the replacement selection when deleting the selected or last task? (Contract §5.4.)
- Are there external consumers of currently unreferenced compatibility APIs such as `getConfirmedTaskSettingsSnapshot()` and `commitTaskSettingsProjection()`? Repository search cannot establish that.

The matched transaction scope, ErrorItems exclusion, repeated recognition behavior, and rejection of receipt/`operationId` deduplication are resolved by ADR §§8.2–8.4 and 9; they are not questions for this migration.

## 11. Verification record

This document is an audit artifact. No source, tests, schema, ADR, or TaskManager contract changes are included. Before commit, verify the source tree remains unchanged, re-search the relevant names and consumers, run `git diff --check`, and inspect the complete document-only diff.
