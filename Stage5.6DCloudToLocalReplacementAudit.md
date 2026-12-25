> **Historical implementation snapshot — not a current normative contract.** This audit records repository/code behavior and recommendations from before Stage 04. Preserve its code observations only as facts about the audited revision. Any recommendation or exit criterion that requires persistence-before-publication, suppresses AppContext publication on SQLite failure, or uses reconciliation as the ordinary write-retry owner is superseded. Current target: atomically publish runtime state to AppContext, enqueue the exact immutable payload in `PersistenceCoordinator`, retry that payload in FIFO without repeating business effects, and enter fatal shutdown only after bounded retries are exhausted. See `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`. Do not infer current implementation conformance from this audit.

---

Cloud Sync product policy remains governed by Stage 03 decisions; Stage 04 changes only the runtime publication and durable-save ordering for shared state. Selection/cursor/phrase replacement policy remains open where the audit says it is open.

---

# Stage 5.6D — Cloud-to-Local Replacement Audit and Design

> This document is a non-normative implementation audit and design proposal. It does not amend or override ArchitectureDecisionRecord.md or TaskManagerContract.md.

**Repository:** `Orudnev/SpeechTrainerAI`
**Branch:** `master`
**Audited base HEAD:** `c5df0ea85b0ce4a40b35227acd4997514d2a7279`

## 1. Scope and method

This is a code audit and design analysis only. No production code, tests, ADR, TaskManagerContract, or previous audit documents were changed. Current source was searched for every inbound/outbound cloud sync function, settings replacement/reload/save API, phrase row replacement function, task snapshot read/publication path, and callers. The call paths below are traced from Settings through the transport, database, queue, persistence, and trainer subscribers.

The ADR and TaskManagerContract remain normative. Their constraints relevant here are: `AppContextStore` is the single confirmed shared task-state owner; `TaskManager` owns task operations; the existing `TrainingCommandQueue` is the single FIFO command serializer; `TrainingReconciliationCoordinator` is the existing recovery owner; and publication follows confirmed persistence. No new queue, owner, barrier, receipt, identifier, or recovery subsystem is proposed.

## 2. End-to-end current call graph

### 2.1 Inbound cloud-to-local

1. `src/components/Settings.tsx` renders the **Synchronize Local db from Cloud** button. Its async callback sets `commandStage`, awaits `synchCloudToLocal()`, shows a success/error alert, and resets the stage in `finally` (`Settings.tsx`, button callback around lines 145–158). It does not explicitly stop the trainer or cancel speech before starting the import.
2. `src/debug/debugCommands.ts:synchCloudToLocal()` awaits `ReceiveAllRowsFromCloud()` and checks `response.ok`. It awaits `response.json()` to obtain rows, then awaits `syncPhrasesRows(rows)`.
3. Only after row processing finishes, it awaits `restoreSettings()`, applies `JSON.parse()` to its returned value, and awaits `applyAppSettingsPayload(cloudSettings)`. Any thrown transport, parse, SQL, or settings error exits the handler and is reported to the Settings callback. There is no catch or rollback spanning the earlier row writes.
4. `src/helpers/webApiWrapper.ts:ReceiveAllRowsFromCloud()` POSTs `{methodName: "GetAllRows"}` to the configured Apps Script endpoint and returns the raw `fetch` response. The caller is responsible for checking status and parsing JSON.
5. `restoreSettings()` POSTs `{methodName: "GetSettings"}`, checks `response.ok`, and returns `response.json()`. `synchCloudToLocal()` then calls `JSON.parse(cloudSettingsJson)`. This implies that the transport JSON value must itself be a JSON-encoded string. The server response contract/version is not defined in this repository; whether the remote endpoint always returns that shape is **Unknown** from local source.
6. `src/db/settings.ts:applyAppSettingsPayload()` synchronously converts the supplied payload using `settingsObjectFromPayload()` before queue admission. It then enqueues `replace-app-settings-payload` with `runTaskTrainingCommand()`, initializes the DB, and calls `writeSettingsSnapshot()`.
7. `writeSettingsSnapshot()` replaces the `appSettings` table contents using one `db.transaction()` containing `DELETE FROM appSettings` and `INSERT INTO appSettings(settings)`. If its outcome is committed, `applyAppSettingsPayload()` calls `publishCommandSettingsSnapshot()`, which updates the in-memory `AppSettings` values and confirmed mirror generation/revision. This is not a call to `TaskManager` or `AppContextStore`.
8. On normal success, `synchCloudToLocal()` logs completion and the Settings callback shows success. No explicit `loadAppSettingsFromDb()`, TaskManager reload, or AppContext publication follows.

### 2.2 Current sequence

```mermaid
sequenceDiagram
    actor User
    participant UI as Settings
    participant Sync as synchCloudToLocal
    participant API as webApiWrapper
    participant DB as speechDb
    participant Queue as TrainingCommandQueue
    participant Settings as settings.ts / AppSettings
    participant Recovery as TrainingReconciliationCoordinator
    participant TM as TaskManager
    participant Context as AppContextStore
    participant Trainer as SpeechTrainerPhrase

    User->>UI: press Cloud-to-Local
    UI->>Sync: await synchCloudToLocal()
    Sync->>API: ReceiveAllRowsFromCloud()
    API-->>Sync: fetch Response
    Sync->>Sync: check ok; await response.json()
    loop each cloud row, sequentially
        Sync->>DB: syncPhrasesRows: SELECT uid
        DB-->>Sync: existing row result
        Sync->>DB: UPDATE existing row or INSERT new row
        DB-->>Sync: executeSql settles
    end
    Sync->>API: restoreSettings()
    API-->>Sync: fetch Response; response.json()
    Sync->>Sync: JSON.parse returned value
    Sync->>Settings: applyAppSettingsPayload(payload)
    Settings->>Settings: normalize payload before enqueue
    Settings->>Queue: enqueue replace-app-settings-payload
    Queue->>DB: transaction DELETE + INSERT appSettings JSON
    alt settings transaction committed
        DB-->>Queue: committed
        Queue->>Settings: publishCommandSettingsSnapshot
        Note over Settings: AppSettings singleton updated
        Note over TM,Context: No TaskManager/AppContext publication on normal path
        Queue-->>Sync: resolve
        Sync-->>UI: resolve; show success
    else settings transaction known not committed
        DB-->>Queue: not-committed
        Queue-->>Sync: reject
        Sync-->>UI: show error; phrase rows already processed remain
    else settings transaction outcome unknown
        DB-->>Queue: unknown outcome error
        Queue->>Recovery: establish existing reconciliation barrier
        Recovery->>DB: read persisted appSettings snapshot
        DB-->>Recovery: actual persisted normalized snapshot
        Recovery->>Settings: publishRecoveredSnapshot
        Settings->>TM: existing taskRecoveryPublisher callback
        TM->>Context: publishTaskSnapshot
        Recovery-->>Queue: release barrier after successful publication
        Queue-->>Sync: reject original settings operation
        Sync-->>UI: show error, although recovery may have confirmed/published persisted settings
    end
```

The recovery branch is conditional: `SettingsSnapshotOutcomeUnknownError` is marked `requiresReconciliation`; ordinary validation or known-not-committed errors do not by themselves trigger that queue barrier. The cloud row loop is not inside the barrier or queue command in either branch.

## 3. Payload, persistence and validation facts

### 3.1 Cloud transport and normalization

| Stage | Current behavior | Guarantee or gap |
|---|---|---|
| Rows response | `ReceiveAllRowsFromCloud()` returns a `fetch` response; handler checks `ok` and calls `.json()`. | Network/HTTP/JSON errors reject before row sync. No timeout or retry is implemented in the wrapper. The parsed value is passed to a function typed `any[]`; there is no top-level array/schema check in the handler. |
| Row validation | `syncPhrasesRows(rows)` assumes an iterable of row objects and uses their fields. `variants` parsing has a local fallback to `[]` on JSON parse error. | No complete preflight validation of UID, required text/topic, types, duplicate UIDs, references, size, or row count. Other malformed values can cause a DB error or be written. |
| Settings response | `restoreSettings()` checks HTTP status and returns `response.json()`; caller applies `JSON.parse()` again. | Expected remote body shape is implicit; malformed JSON or a non-string parsed response fails after phrase writes have already happened. No schema version is represented in code. |
| Settings normalization | `settingsObjectFromPayload()` accepts arrays of setting objects or an object. `normalizeSettingsObject()` emits every known `AppSettings` field, using defaults for absent/null values. | Unknown setting names in an array are skipped. A missing/unusable task list falls back to the built-in default task list; invalid task entries are filtered. `selectedTaskName` falls back to the default if not a non-empty name in the normalized list. `indf`/`indr` accept any number, without integer/range validation. Item UIDs are checked as strings, not cross-checked against phrase rows. Duplicate task names are not rejected. |
| Missing/legacy task fields | Missing task list uses default tasks; absent selected task uses default selection; legacy `selectedTask` is accepted; `selectedTopics` can seed task topics for legacy task records lacking them. Missing direction resolves to the default `false`. | The imported full settings payload is a replacement snapshot with defaults, not a merge that preserves every current local setting. Which local settings are intended to be preserved is not encoded as a separate import policy. |
| Settings write | One transaction replaces all rows in `appSettings` with one serialized full settings object. | Atomic only for `appSettings` table replacement. Phrase rows are outside this transaction. |

No payload format version or explicit compatibility negotiation appears in the repository. There is no check that imported task item UIDs refer to rows that exist after sync, that selected task is unique, or that cursor indexes are in range. `TrainingController.resolvePhraseSelection()` validates the selected task identity and cursor when selecting a phrase, but it does not repair imported settings.

### 3.2 Phrase rows in SQLite

`src/db/speechDb.ts:syncPhrasesRows()` opens the database and iterates input rows in order. For each row, it awaits a `SELECT uid`, parses `variants` (bad JSON logs and substitutes an empty array), then awaits one `UPDATE` for an existing UID or one `INSERT` for a new UID. The current function does not call `db.transaction()` and does not delete local rows missing from the cloud payload.

For an existing UID, it updates topic, question/answer, variants and the phrase statistics/timestamps/correctness/streak/interval fields (`cntf`, `cntr`, `df`, `dr`, `dwf`, `dwr`, `tsf`, `tsr`, `correctf`, `correctr`, `streakf`, `streakr`, `intf`, `intr`). For a new UID, the insert includes `uid`, topic, question/answer, variants, count/duration fields and timestamps; other columns rely on schema defaults. `result` history rows are not modified by this function. The `phrases.uid` column is a primary key.

Each awaited `executeSql` call completes before the loop proceeds, but there is no encompassing transaction or rollback. A failure at row N leaves successful earlier per-row writes in place; an app/process exit between calls has the same partial-update possibility. Existing local rows absent from the response remain in `phrases`, including any task-referenced UID. This is an upsert/merge of supplied rows, not a full table replacement. Whether remote data is intentionally a complete snapshot or a partial feed is **Unknown** from this repository and requires confirmation against the service contract.

## 4. Queue and persistence boundaries

| Operation | Uses existing queue? | Persistence boundary | After success |
|---|---|---|---|
| Fetch rows (`ReceiveAllRowsFromCloud`, `.json()`) | No | Network response only; no local DB write. | Rows value exists in JS. |
| `syncPhrasesRows(rows)` | No | Sequential individual SELECT/UPDATE/INSERT calls; no explicit encompassing SQLite transaction. | Each successful write is durable independently; no aggregate rollback. |
| Restore settings transport and parsing | No | Network response and JS parsing only. | Payload object is prepared. |
| Payload normalization | No; it occurs before `runTaskTrainingCommand()` inside `applyAppSettingsPayload()`. | No write. | Complete normalized settings object ready for queued persistence. |
| `applyAppSettingsPayload()` | Yes, via `runTaskTrainingCommand('replace-app-settings-payload', ...)`. | `writeSettingsSnapshot()` transaction over `appSettings` DELETE + INSERT only. | On committed outcome, `publishCommandSettingsSnapshot()` updates the settings singleton, not AppContext. |
| Unknown settings transaction outcome | Existing queue’s reconciliation barrier/coordinator; recovery read is performed outside the FIFO while barrier blocks subsequent commands. | Recovery reads persisted `appSettings`; it does not read or reconcile phrase rows. | On accepted recovery snapshot, `publishRecoveredSnapshot()` updates settings memory and invokes TaskManager’s registered callback; TaskManager resolves a phrase UID and publishes AppContext. |
| Normal successful import publication | No AppContext publication call exists in the normal `applyAppSettingsPayload()` path. | No additional transaction. | AppContext and TaskManager remain as previously published until another explicit TaskManager load/publication path runs. |

`loadAppSettingsFromDb()` separately enqueues `reload-app-settings`, reads persisted settings, and calls `publishCommandSettingsSnapshot()`. Search found no call from `synchCloudToLocal()` after replacement. Calling it alone would update the settings singleton; it is not a TaskManager load or AppContext publication.

`saveAppSettingsToDb()` separately enqueues `save-app-settings` and writes a full snapshot built from current `AppSettings` memory. It is not called by the inbound handler. If invoked after inbound, it may persist the newly imported settings singleton, but it does not publish a task snapshot to AppContext and can participate in stale full-snapshot writes if singleton and AppContext have diverged.

The present end-to-end operation therefore has at least two persistence boundaries: many independent phrase row writes, then one `appSettings` transaction. There is no SQLite transaction that atomically covers phrase rows and settings. Both tables live in the same `speechtrainer.db`, but co-location does not make the existing calls atomic.

## 5. State consistency matrix

| Component | Before restore | After normal successful current restore | After a partial failure |
|---|---|---|---|
| Phrase rows in SQLite | Previous local rows. | Supplied UIDs updated/inserted; local UIDs omitted by cloud remain. | Any earlier per-row writes remain; later rows are old/unprocessed. No rollback. |
| `appSettings` JSON in SQLite | Previous persisted snapshot. | Full normalized cloud settings object in one committed replacement transaction. | If row processing fails first: previous settings. If settings write is known not committed: previous settings. If settings outcome is unknown: actual DB contents may be old or new until the existing reconciliation read confirms them. |
| `AppSettings` singleton | Previously loaded/mutated in-memory values. | New normalized settings after committed settings write. | Row failure before settings: old memory. Known settings failure: old memory. Unknown settings result: old until reconciliation publishes the persisted snapshot; recovery can set old or new based on the actual read. |
| `AppContextStore` | Last TaskManager-published snapshot (or `null` before initial load). | Unchanged on normal import success. | Unchanged after row failure or known settings failure. On unknown settings outcome, only if existing reconciliation succeeds, TaskManager’s recovery callback publishes the actually read settings snapshot. |
| TaskManager view | Reads AppContext and exposes the last confirmed snapshot. | Unchanged on normal import success. | Unchanged except the conditional recovery callback. |
| Selected task | AppContext selected name. | Still old in AppContext; singleton and persisted settings contain normalized cloud selection. | Old AppContext value except conditional recovery; persisted state depends on completed settings transaction. |
| Active phrase UID | AppContext `phraseUid`; trainer local row index is based on its loaded `items`. | No normal import publication recalculates it. Trainer page has usually been left to open Settings, but row buffer and AppContext are not refreshed by this handler. | Same unless existing recovery publishes a new task snapshot. A later selection validates against task list/cursor but phrase row list may still be stale in memory. |
| Cursor (`indf`, `indr`) | Last AppContext task projection. | Old in AppContext; new normalized values in singleton and SQLite settings. No bounds check in normalization. | Old in AppContext except recovery; DB settings depends on settings transaction. |
| `reverseMode` | Last AppContext direction. | Old direction in AppContext; imported value in settings memory/SQLite. | Old in AppContext except recovery; DB settings depends on settings transaction. |
| ASR engine/session | Engine ID and session identity held by ASR session; initialized by `App.tsx` and selected by the trainer. | Import handler does not call ASR service or publish direction. Settings page navigation triggers existing trainer page-inactive effects to deactivate command ASR and stop training ASR/audio capture; no inbound-specific engine transition runs. | Same page/lifecycle behavior. On a later AppContext direction publication, existing subscriber requests command-session deactivation and stops training ASR/audio capture. |

**Active training context:** the current import button is in Settings, and Settings navigation normally makes `SpeechTrainerPhrase` inactive. The page-change effect in `SpeechTrainerPhrase` deactivates the command session and requests `AsrService.stopSession()`/`stopAudioCapture()` when leaving main; direction-change subscription also stops those sessions. The cloud handler itself does not stop TTS, invalidate a captured activation, or wait for an active native operation. A queued/in-flight training operation may already exist, and row writes bypass the queue. Exact race timing between native callbacks, page transition, database operations, and any in-flight training command is **not established** by these call sites. The code does not provide an import-specific quiescence guarantee.

## 6. Partial failure scenarios

| Scenario | Memory and SQLite state supported by current code | Active UI / restart consequence | Automatic recovery? |
|---|---|---|---|
| 1. Download succeeds; phrase row update fails. | Earlier successful row writes remain; failing and later rows are not confirmed. `appSettings` and singleton have not yet been replaced. AppContext remains old. | Settings callback reports error. If user returns to training in the same process, trainer’s in-memory phrase array may still be the pre-import array; future DB reads can observe a mixed phrase table. After restart, current DB row mixture remains and TaskManager loads old settings. | None for phrase rows. Training reconciliation is not triggered by a plain `syncPhrasesRows` SQL rejection. |
| 2. Phrase rows finish; settings persistence is known not committed. | Supplied phrase rows are updated/inserted; omitted local rows stay. Previous `appSettings` and singleton remain. AppContext remains old. | Settings reports error. Restart loads previous task settings with the mixed/new phrase table. | No settings recovery barrier for a returned `not-committed` outcome; no phrase rollback. |
| 3. Settings persistence succeeds; no AppContext publication follows. | New rows are present (plus omitted old rows); normalized settings are committed and published to singleton. AppContext remains old. | Settings can report success while TaskManager-backed UI still uses old selection/cursor/direction. Main trainer is reactivated using existing in-memory items and old AppContext until some other publication/load occurs. Restart’s `App.tsx` task load reads persisted settings through TaskManager and publishes them, so restart can expose imported settings. | No; this is the normal success path, not an unknown transaction outcome. |
| 4. Settings transaction outcome is unknown after SQLite error. | Settings transaction may have committed or not; phrase row writes already completed. Singleton publication does not occur in the ordinary handler after an unknown result. | Handler reports error. Existing queue establishes a reconciliation barrier; queued task/training commands wait. | Yes, if recovery can read persisted `appSettings`. It publishes the actual settings snapshot through the existing TaskManager callback, then releases the barrier. It does not reconcile phrase rows or make row/settings writes atomic. If recovery fails/cancels, barrier remains active until retry succeeds. |
| 5. Error occurs partway through phrase rows. | Same as scenario 1: successful prior row statements remain; there is no row-level import transaction or compensation. | In-memory trainer rows may differ from DB. Restart does not roll back imported rows. | None from the existing command coordinator because row processing is outside it. |
| 6. Process closes after row writes and before settings write. | Persisted phrase table can be partially or fully updated; old settings JSON remains. | On restart, TaskManager loads old settings and trainer loads current mixed/new phrases. | No import journal or automatic paired rollback is present. |
| 7. Process closes after settings transaction but before UI completion/publication. | New settings JSON is durable; singleton is process-local and disappears. | On restart, App startup’s TaskManager load reads and publishes the new persisted task snapshot. In the interrupted process, no guaranteed in-memory publication can occur after process termination. | Startup load recovers persisted settings, not a cross-table atomic import. |
| 8. User retries after partial failure. | A second request upserts the returned UIDs again; it does not remove omitted rows. Settings replacement runs only if row processing and subsequent restore/parse succeed. | Repeated content may converge for UIDs included by the cloud response, but there is no transaction-wide idempotency or guarantee that phrase rows and settings represent one remote version. | No coordinated retry/recovery; retry is user-triggered from UI. |

These are control-flow consequences, not claims that a particular failure has occurred in production. SQLite driver callback/native commit timing can make a thrown transaction error’s actual commit status uncertain; the settings code explicitly models that as `unknown` and reads the persisted snapshot during recovery.

## 7. Reconciliation and generation behavior

`createTrainingCommandRuntime()` in `TrainingCommandQueue.ts` serializes admitted commands FIFO. `applyAppSettingsPayload()` uses that runtime for its settings transaction. `syncPhrasesRows()`, the two cloud fetches, payload parsing, and row SQL calls are outside the queue. Therefore row replacement can overlap task/training commands, although the later settings replacement itself waits for its queue slot.

When an executed queue command returns `{status: 'unknown'}` or throws an error marked `requiresReconciliation`, the runtime establishes its one barrier and notifies its `TrainingReconciliationCoordinator`. The coordinator reads persisted settings outside the FIFO while the barrier prevents queued commands from running. Its existing token contains `barrierId`, `commandGeneration`, and `recoveryGeneration`; newer recovery attempts supersede older reads. `publishRecoveredSnapshot()` rejects a recovery older than the latest confirmed command/recovery generation, publishes normalized settings memory, and calls the registered TaskManager recovery publisher. TaskManager constructs a snapshot, resolves its cursor-selected phrase UID, and calls `AppContextStore.publishTaskSnapshot()`. Only a successful publication lets the coordinator release the barrier.

Normal committed `applyAppSettingsPayload()` does not throw an uncertainty marker, does not invoke the recovery coordinator, and does not publish AppContext. The queue generation bookkeeping in `publishCommandSettingsSnapshot()` only updates the settings module’s local confirmed settings revision/generation. It is not the AppContext revision. The successful import can therefore leave the settings singleton and `AppContextStore` at different task snapshots without an active recovery barrier.

The recovery reader reads only `appSettings`. It cannot determine whether all phrase rows were processed, restore previous phrase values, or prove that task UIDs/cursors agree with the imported row set. Reconciliation provides settings persistence outcome recovery, not cloud import atomicity.

## 8. Active training and ASR effects

- User action is available on Settings. `App.tsx` passes `currPage` through `AppContext`; the trainer marks itself active only on `main`. When page leaves `main`, existing trainer effects deactivate `CommandAsrSessionManager`, stop the training ASR session/audio capture, clear current phrase selection, and idle the UI. This is page lifecycle behavior, not a cloud-import protocol.
- The page-inactive effect does not establish that every outstanding trainer promise or SQLite operation has settled before `synchCloudToLocal()` begins. Existing training operations use the shared queue, but phrase row writes do not.
- `syncPhrasesRows()` writes fields the trainer uses for future prompts/statistics. It does not update the trainer’s loaded `items` array. No import callback tells that array to reload.
- A normal inbound import does not publish `reverseMode`, selected task, cursor, or `phraseUid` to AppContext. It does not reselect a phrase or change the ASR engine. Existing trainer snapshot subscriptions only react when AppContext publishes a changed phrase UID/direction or task revision.
- If the existing settings reconciliation path publishes a recovered snapshot, trainer subscribers can react to its task revision and phrase/direction. Direction-change handling deactivates command ASR, stops ASR/audio capture and idles the phrase flow. The subscriber’s stop/deactivate requests are not awaited before publication returns, and the recovery path does not coordinate TTS/phrase row reload as one import operation.
- On normal return from Settings to `main`, the trainer page-active effect calls `activateCurrentTaskItem()` using `itemsRef.current`; whether a mounted trainer reloads phrase rows is not part of that effect. Initial load does `loadAllPhrases()` and then selects a phrase. Therefore a normal cloud sync does not guarantee current in-memory phrase rows are refreshed before training resumes.

## 9. Outbound sync and overlap

`Settings.tsx` **Upload Local db to Cloud** calls `synchLocalToCloud()`. That function reads all phrase rows with `loadAllPhrases()`, maps them to exported rows with `MSS` values, and awaits `SendDatabaseToCloud(rowsExp)`. The transport POSTs `UpdateRows`, checks the response status, parses JSON, logs it, and then calls `backupSettings()`.

`backupSettings()` reads `getAppSettingsSnapshot()` from the legacy `AppSettings` singleton and POSTs `{methodName: "BackupSettings", payload: settings}`. It does not read AppContext or enter `TrainingCommandQueue`. It also does not check `response.ok` or parse the backup response. Thus outbound task settings may be a stale mirror, and outbound phrase rows/settings are not one queue slot or local snapshot. Network errors from `fetch` reject; backup HTTP error status is not surfaced by current code.

Both Settings button handlers set `commandStage` to `'processing'` before awaiting their respective operation and reset it to `'idle'` in `finally`. The state changes only the displayed button text. Neither `<Button>` receives a `disabled` prop, and neither `onPress` handler checks `commandStage` before starting. There is no other UI guard in these handlers. Therefore the UI code does not prevent repeated Cloud-to-Local presses before completion and does not make the inbound and outbound buttons mutually exclusive; either operation can be started while the other is in progress.

This UI finding is separate from internal serialization. `synchCloudToLocal()` performs fetch, response parsing, and all `syncPhrasesRows()` row writes outside `TrainingCommandQueue`; only its later `applyAppSettingsPayload()` settings write enters the existing queue. `synchLocalToCloud()` performs row loading, row upload, and `backupSettings()` outside that queue. The queue can serialize individual admitted settings/task commands with each other, but it does not serialize either complete sync workflow or prevent the inbound/outbound network and phrase-row stages from overlapping. The row database calls are individually awaited, not wrapped in a shared workflow lock or transaction. An outbound row payload can reflect rows read before or during inbound updates, while its later settings backup can reflect the legacy mirror before or after inbound settings publication. Remote API version/conflict behavior is unknown.

## 10. Architectural options

| Criterion | A. Stage and validate, then one atomic local commit and publication | B. Separate writes with explicit compensation/reconciliation | C. Integrate replacement through existing TaskManager/TaskSnapshotRepository and FIFO |
|---|---|---|---|
| SQLite consistency | Strongest if phrase rows and `appSettings` are written in one SQLite transaction after download/validation. Requires replacing current per-row `executeSql` loop with a repository transaction that covers both tables. | Two persistence boundaries remain. It cannot claim atomic import. Compensation must define what happens if either side fails and must preserve enough prior data to restore it; current coordinator only rereads settings. | Can provide the same strong consistency as A if existing repository boundary is extended to persist phrase rows and task settings in one transaction. TaskManager alone currently has no cloud-replacement operation and `TaskSnapshotRepository` only adapts settings snapshot/cursor/matched persistence. |
| Memory / publication | Publish AppSettings compatibility values and one AppContext snapshot only after transaction commit. TaskManager must supply selected phrase UID from imported rows/settings. | Must avoid publishing either half as a fully confirmed whole. Reconciliation cannot reconstruct old phrase rows from current persisted settings. More state coordination is needed within existing owners. | Fits the single confirmed-state owner: TaskManager can publish after repository confirms the complete replacement. Need explicit import semantics and an appropriate existing repository transaction contract. |
| Partial failure | Rollback leaves both tables old; unknown commit requires reading actual persisted task snapshot and respecting existing queue barrier. | Can leave old rows/new settings or new rows/old settings; compensating row restoration is itself fallible. Existing settings reconciliation is insufficient for row restoration. | Similar to A if all local effects share transaction. If repository only does settings transaction, it reduces to B and does not solve cross-table atomicity. |
| Queue and training | Download can finish before admission; local replacement and publication execute in the existing TrainingCommandQueue slot. It waits behind earlier training commands and later commands wait behind import. | Existing queue can serialize the settings part, but not current row part unless row writes are also moved into the same slot. | Explicitly aligns complete replacement with existing FIFO; no second queue. Native speech lifecycle still requires a defined transition/activation policy around publication. |
| Active training | Queue serializes admitted application/training commands, but does not by itself stop already active TTS/ASR. Post-commit AppContext publication lets existing subscribers react; implementation must address phrase row refresh and lifecycle timing. | Partial state can be visible to active or resumed training. Compensation/recovery interaction is more complex. | Uses TaskManager/AppContext publication and existing trainer subscribers. Must define what happens to active phrase and loaded phrase rows; do not add another lifecycle owner. |
| Fit with current APIs | `db.transaction()` exists in `speechDb.ts`; `writeSettingsSnapshot()` exists but is settings-only. A repository-level combined transaction is not currently exposed. | Current coordinator can recover unknown settings JSON, not phrase rows. There is no existing full-import compensation API. | Preserves ownership model and queue, but requires an explicit TaskManager/repository operation and transaction extension; no current replacement method exists. |
| Assessment | **Recommended direction**, subject to confirming remote payload semantics and contract decisions. | Not recommended as a way to claim consistency; potentially acceptable only if product accepts mixed-version local data and explicit non-atomic semantics. | Best ownership/integration shape for A, not independently sufficient for atomicity. Combine C’s ownership path with A’s transaction boundary. |

Recommendation: treat A and C as complementary, not mutually exclusive. Stage network results and validate before queue admission. Run a replacement through the existing FIFO and existing TaskManager/TaskSnapshotRepository ownership. Extend the repository persistence boundary so all local data declared part of the import can commit together; then publish the resulting confirmed task snapshot through AppContext only after commit. The current code does not expose the combined transaction needed to do this. Do not implement this plan until the import contract and schema/payload semantics are agreed.

## 11. Decisions required before implementation

These are not settled by current code or the cited normative documents:

1. Does `GetAllRows` represent a complete phrase-table snapshot or an incremental set? Should local rows omitted by the payload be deleted, retained, or otherwise handled?
2. Which phrase fields are authoritative from cloud? Current upsert overwrites statistics and timestamps for existing UIDs, while `result` history rows remain local.
3. Which settings are cloud-owned versus local-only? Current `applyAppSettingsPayload()` replaces the full normalized settings object and defaults missing fields; it does not preserve an explicit subset of local preferences.
4. What is the supported cloud settings payload envelope/version, and is the double JSON parse intentional? What malformed/missing fields should reject the entire import versus normalize to defaults?
5. What is the import policy for duplicate task names, invalid/out-of-range cursors, item UIDs absent after row import, task lists with ErrorItems-era entries, and selected task normalization? ErrorItems remains excluded from the target Task/Training architecture under ADR §9.
6. What should the new `phraseUid` be after import: cursor-selected UID under imported direction, a preserved matching active UID, or no active selection? Current recovery resolves from the selected task/cursor; normal import does not.
7. Should import be allowed while training is active, and what exact existing lifecycle transition should occur for TTS, training ASR, command ASR, audio capture, in-flight matched work, and the trainer’s loaded phrase rows?
8. Does outbound sync upload a consistent pair of rows and settings, and how should concurrent inbound/outbound sync be prevented or ordered using the existing queue/owners? Current handlers do not serialize the complete cloud operations.
9. What is the desired user-visible result after settings persistence returns an unknown outcome but existing reconciliation successfully reads and publishes the committed snapshot? Current UI reports an error from the original operation.

These decisions should be resolved without changing ADR or TaskManagerContract silently. If they alter normative architecture, take the required architecture review first.

## 12. Minimal future migration plan

1. Agree on cloud row/settings ownership, snapshot/merge semantics, payload shape/version, task validity rules, selected task/cursor/phrase selection, and outbound consistency.
2. Define and validate a complete staged payload before any local writes. Keep validation and network work outside state mutation; reject invalid payloads without touching local DB.
3. Extend existing persistence ownership/boundary so a single admitted replacement command can atomically write the agreed phrase-table changes and `appSettings` snapshot. Use the existing TrainingCommandQueue and existing recovery owner; do not add a second queue or recovery subsystem.
4. Route the confirmed imported task state through existing TaskManager/AppContext publication after successful commit only. Reuse the existing phrase-selection rules where the agreed import policy permits them; do not publish a fabricated or unvalidated UID.
5. Define active training transition using existing trainer, ASR, TTS and command-session lifecycle mechanisms. Ensure phrase row memory is refreshed or otherwise made consistent before training can resume.
6. Align outbound backup with the agreed settings source and ordering, and specify errors/retries for row upload and settings backup separately from inbound replacement.
7. Add tests for successful full import, malformed response, every DB boundary/rollback, unknown commit/reconciliation, process interruption, retry, concurrent training command, concurrent outbound sync, active TTS/ASR, selected task/cursor/phrase UID, direction/ASR consistency, and no pre-commit publication.

No implementation is performed in this stage.

## 13. Findings by certainty

### Confirmed facts

- `syncPhrasesRows()` runs before settings download/application and has no encompassing SQLite transaction or row deletion.
- Settings replacement runs through the existing queue and atomically replaces only `appSettings`.
- Normal successful payload application updates `AppSettings` memory but has no AppContext/TaskManager publication call.
- Unknown settings persistence is marked for existing reconciliation; recovery reads persisted settings and can publish through the registered TaskManager callback. It does not reconcile phrase rows.
- Imported task normalization does not validate cursor bounds or cross-check UIDs against phrase rows.
- Outbound row upload is followed by a settings backup read from `AppSettings`, outside the shared queue.

### Inferences

- Current inbound sync can leave phrase rows and settings from different import attempts/versions after row or settings failure.
- A normal successful sync can leave persisted settings and `AppSettings` newer than AppContext/TaskManager.
- Returning from Settings does not by itself guarantee a phrase-row reload in an already mounted trainer.
- A single queue slot plus AppContext publication is needed to prevent training commands from interleaving with the chosen local replacement boundary; queue admission alone does not stop native audio/TTS.

### Unknowns

- Cloud endpoint response schema/version and whether rows are complete snapshot or partial feed.
- Remote conflict and ordering behavior for simultaneous uploads/backups/imports.
- Actual native timing of in-flight trainer operations relative to Settings navigation and independent SQL calls.
- Product intent for local-only settings, phrase result history, stale local rows, and post-import phrase selection.

### Decisions required

- Import ownership and merge/delete contract; atomic table set; validation rejection policy; task selection/cursor/phraseUid behavior; active training lifecycle; outbound/inbound ordering and user-visible handling of recovered unknown outcomes.

## 14. Verification

- Base was `master` at `c5df0ea85b0ce4a40b35227acd4997514d2a7279`; audit conclusions above were checked against current source rather than copied from previous audits.
- Repository-wide searches traced `synchCloudToLocal`, `synchLocalToCloud`, `applyAppSettingsPayload`, `restoreSettings`, `syncPhrasesRows`, `loadAppSettingsFromDb`, and `saveAppSettingsToDb` callers.
- Source references in this document point to existing files/functions in the audited HEAD. No remote endpoint source is in this repository, so its response envelope and snapshot semantics are marked unknown.
- No source code, tests, ADR, TaskManagerContract, or previous audit documents were modified.
- Mermaid sequence diagram uses standard `sequenceDiagram`, participants, `loop`, `alt/else`, notes, and messages; no local Mermaid CLI/package was identified or run.
