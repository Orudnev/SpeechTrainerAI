# Stage 5.6C.16 — Audit of remaining ErrorItems dependencies

**Source revision** `18e91955df126e25d3fd666125bb651ed716a6ce` (after Stage 5.6C.15).

**Finding.** TaskEditor still gives the literal topic `Err` two meanings. Preview uses membership in a task named `ErrorItems`. Apply uses actual phrase topics. A user can therefore apply a different list from the one displayed, including an empty list. Save As blocks this preview. The builder itself never consults the legacy task.

**Mutation boundary.** No dedicated error-list writer remains. A stronger claim that the stored entry can never change would be incorrect. Ordinary Apply, task creation, cursor updates and full settings replacement can affect a record with that name. No evidence establishes how often such records occur.

## 1. Scope and authority

This is a read-only audit of the editor, task construction, training, storage, tests and documentation. `ArchitectureDecisionRecord.md` §§3–5, 8–10 governs ownership, publication, matched effects and ErrorItems exclusion. `TaskManagerContract.md` §§2–5 and 7–9 specifies explicit projection inputs, confirmed AppContext state and persistence boundaries. Neither ordinary matching nor Can't Remember may add an ErrorItems effect. Legacy support, synchronization and migration are outside the target contract. ADR §9 allows separate cleanup.

`Stage5.6C.13RemainingLegacyTaskStateApiAudit.md` §§3–6, 8–11 describes an earlier revision. Its unused exports were removed in subsequent work. No cleanup, data conversion or change to those documents is part of this audit.

## 2. Method and coverage

Searched the entire tracked tree at the revision above, including source, tests, documentation, entry points and exports. Searches covered `ErrorItemsTask`, `ErrorItemsTaskTopic`, case and spacing variants of ErrorItems, `errorItemUids`, standalone `Err`, both removed names, `append-error-item-task`, `itemUids`, builder calls, topic selection, task names, command handlers, publication and settings writes. Traced imports, actual invocations and UI entry points separately from declarations, test doubles and historical prose. File references below are relative to `src/` for production and `__tests__/` for tests unless otherwise specified.

The two production files with specific logic or identifiers are `tasks/taskBuilder.ts` and `components/TaskEditor.tsx`. Four test files have explicit fixtures or assertions (§7). The remaining files below were checked for indirect effects. Neither `addItemToErrorTask` nor `publishTaskList` has a remaining source, test, debug or barrel reference. No command registration or invocation for the former append operation was found.

## 3. A — Standalone preview and editor state

| Location | Direct caller or entry point | Actual effect |
|---|---|---|
| `tasks/taskBuilder.ts:6–7` | TaskEditor imports at 28–32 | Exports `ErrorItemsTask = 'ErrorItems'` and `ErrorItemsTaskTopic = 'Err'`. Only the editor interprets these values specially. |
| `TaskEditor.tsx:33` | Re-export from the editor module | No in-tree importer of these re-exports found. Their existence alone does not open the preview. |
| `TaskEditor.tsx:221–293, 354–431, 750–779` | Root `App.tsx:100,132` renders TaskEditor. Load effects read phrases and the latest TaskManager snapshot. | The dropdown lists every task. The initial or reloaded selection may already contain `Err`. Topic chips come from distinct nonblank SQLite phrase topics. No synthetic chip or dedicated ErrorItems button is added. |
| `handleTaskSelectionChange` (455–478) | Dropdown `onChange` | Copies the selected task's topics and limits into local inputs, recalculates, resets local indices and marks the draft dirty. Selection alone does not change AppContext. |
| `toggleTopic` (434–453) | Chip press | Adding a topic appends it. Removing **any** selected topic also removes `Err`. A real phrase topic named `Err` can enter preview on any task. A stored marker can activate it even without a matching chip to deselect. |
| `calculateTaskEditorTableData` (82–121) | Initialization, `recalculateTaskEditorState`, direction subscription, Apply direction mismatch and `reloadTaskPreview` | Computes candidate rows and the local task list as described below. |
| `updateTaskDraft`, `applyLocalTaskState`, `syncCurrentTaskInputs` (63–80, 305–332) | Calculation, topic edits, task selection, load/reload and result handling | Maintain local `taskList`/ref, selection, topics, limits and `tableData`. The table renders at 862–897. These shared helpers serve ordinary tasks too. |

**Entry and data chain.** `AppContextStore.getTaskSnapshot → TaskManager.getSnapshot → TaskEditor` supplies cloned task records. `speechDb.loadAllPhrases` (141 onward) supplies all phrase rows. The selected draft's `selectedTopics.includes('Err')` activates preview, regardless of its name. A task named `ErrorItems` without that topic follows ordinary topic filtering. A mixed selection containing `Err` activates the special branch for the whole preview.

**Filtering chain.** The editor finds the first local task named `ErrorItems`, falling back to an empty UID list. In preview mode it intersects loaded phrases with that list by UID, passes the resulting rows and **empty topics** to `buildTaskItems`, then maps the output to display rows and local draft UIDs. Missing phrases drop out. Membership does not guarantee display or preserve stored UID order. If the source is absent the preview is empty. Duplicate names use the first match for lookup, while `updateTaskDraft` patches every matching name. Apply requires a unique target.

**Recalculation.** Selection, topic changes and both limit handlers (480–502) call `recalculateTaskEditorState → calculateTaskEditorTableData`. Direction changes, initial load, Reload and the Apply direction check also call the calculation directly. When editing the named source itself, the filtered output replaces its local UID list. A lower limit can thus shrink the input to later previews even after raising the limit. Reload starts from the confirmed list again. This local effect is distinct from a database write.

## 4. B — Ordinary TaskBuilder behavior

The production callers of `buildTaskItems` are the editor calculation and `application/TaskManager.prepareProjection` (78–88). The latter copies supplied items and draft topics and takes direction and revision from the confirmed snapshot. It does not read other tasks' UID lists to construct the candidate.

- Without `Err`, the editor still looks up the named list but passes **all** rows and the original topics. There is no exclusion, addition or priority adjustment for an overlapping UID.
- `tasks/taskBuilder.ts:19–40` accepts all topics for an empty selection, otherwise exact topic membership. It treats `Err` literally. `createTaskDomainItems` (83 onward) combines overdue, capped fresh and eligible other rows, deduplicates by UID, orders by category, MSS and timestamp, then applies the planned limit. Direction, time, statistics and limits still matter in preview.
- `tasks/taskScoring.getTaskMss` scores rows without task-list access. `helpers/buildResultUpdate.ts` imports the builder's interval constant only. No ErrorItems dependency follows from that import.

### In-memory comparison

Ran the checked-in TypeScript calculation and `updateTaskDraft` in memory with the real builder and scoring functions. Compared local output UIDs with `TaskManager.prototype.prepareProjection` using a supplied snapshot. Only display conversion was replaced by identity for the calculation. Inputs were fresh rows `a` (topic `one`) and `b` (topic `Err`), both limits 10, forward direction, revision 1 and time 1000. No UI, SQLite write or Apply commit was executed.

| Draft name | Topics | Named source UIDs | Available rows | Preview UIDs | Prepared UIDs |
|---|---|---|---|---|---|
| T | one | absent | a, b | a | a |
| T | one | a | a, b | a | a |
| ErrorItems | Err | a | a, b | a | b |
| ErrorItems | Err | a | a | a | empty |
| T | Err, one | absent | a, b | empty | a, b |

The first two rows isolate the overlap question. The last three locate the divergence in editor input preparation. A real topic called `Err` is affected even on installations with no legacy task.

## 5. C — Apply and Save As

**Apply.** The button at `TaskEditor.tsx:798–808` requires a dirty, unlocked, non-stale draft. Initialization and Reload clear dirty state. Selecting a task or editing inputs sets it. `applyTaskPreview` (504–594) checks revision and direction, then uses the normal application path. There is no ErrorItems guard. A direction mismatch refreshes preview and stops that attempt.

1. `TaskManager.prepareProjection` receives the selected name, original topics, limits, **allItems** and current time. It never receives preview membership as a constraint.
2. `ApplyTaskUseCase.execute → TaskManager.commitProjection` validates the projection and unique target, replaces its topics, limits and UIDs, resets both indices and persists the selected name through the repository. On success the use case coordinates phrase selection, calls `AppContextStore.publishAppliedSnapshot` and then `TaskManager.publishAppliedCompatibilityProjection`.
3. The editor rebuilds the table from confirmed UIDs (569–587). A uniquely named legacy entry can be overwritten and selected. For another task carrying the marker, only that target is replaced. Neither case appends an error after recognition.

**Save As.** `saveTaskAs` (651–737) checks the trimmed name and duplicates first. Any selection containing `Err` then shows “Save As for the standalone ErrorItems preview is unavailable through TaskManager.” It returns before queue admission. The check is independent of the task name and the presence of a source list.

Otherwise `runTaskTrainingCommand('task-editor-save-as') → prepareProjection(allItemsRef.current) → TaskManager.saveAs → save → repository.persist → publish` creates the new task with the confirmed selection preserved. The editor locally selects the new draft. The name `ErrorItems` is not reserved and can be created when absent. A duplicate blocks creation like any other duplicate. There is no corresponding special guard in TaskManager.

The preview filter, special deselection rule and Save As guard can be reviewed together. Removing only the guard would allow saving a projection different from the displayed list. Removing only the filter would leave an ordinary topic with special editing and saving restrictions.

## 6. D — Persistence, state and training

| Path and files | Behavior for a legacy record |
|---|---|
| `App.tsx:42–65 → TaskManager.load → TaskSnapshotRepository.read → settings.readTaskSettingsSnapshot → readPersistedSettingsSnapshot` | SQLite `appSettings.settings` stores JSON. `db/settings.ts:81–96,132–239` defaults to Default Task, validates and clones generic tasks, normalizes topics, indices and selection. Valid named entries can survive or be selected. No dedicated table, seed, migration or removal rule was found. |
| `TaskSnapshotRepository.persist → persistTaskSettingsSnapshot → saveTaskSettingsProjectionToDb` and `publish → publishConfirmedTaskSettings → publishTaskSettings` | Active storage and compatibility publication paths. TaskManager uses both. The removed list publisher has no role here. Ordinary settings saves preserve persisted task fields and direct task-key setters reject writes. |
| `settings.ts:281ff, 690ff` recovery → `publishRecoveredSnapshot → registerTaskRecoveryPublisher` callback in `TaskManager.ts:48–53 → AppContextStore.publishTaskSnapshot` | The runtime reads persisted settings and restores accepted state through the existing callback. `application/AppContext.ts:17–88` isolates task arrays and snapshots generically. No special recovery or ownership for this record. |
| `SpeechTrainerPhrase.tsx:98–112,214,764 → TrainingController.nextPhrase → TaskManager.advanceCursor → TaskSnapshotRepository.persistCursor → saveTaskCursorProjectionToDb` | The trainer displays the selected cursor/count. Navigation can advance a valid uniquely selected task named ErrorItems. `resolvePhraseSelection` and `SetTrainingDirectionUseCase` use ordinary directional cursors and preserve membership. |
| `SpeechTrainerPhrase.tsx:444,510–551,768 → handleMatched(false/true) → MatchedOperationUseCase.execute → TrainingController.prepareMatchedTransition → TaskManager.commitMatchedOperation → persistMatched → persistMatchedTaskOperation → speechDb.persistMatchedOperationTransaction` | Can't Remember passes true to the result calculation through the intent. Only phrase statistics, result/history and the accepted cursor transition are persisted. No list insertion or membership update occurs. A separate legacy task is carried through unchanged. If that record itself is active and valid, its cursor can move like any selected task, including on Can't Remember. This is a conditional consequence of generic selection, not a fourth effect. |
| `components/Score.tsx:79–109,140–146`, `debug/registerDebugApi → debugCommands.getSelTopicItems` | Score reads selected topics and cursor UIDs. Debug queries actual topics from the current snapshot. Neither uses preview membership. `helpers/getNextItemUid.ts` declares `LearnTask.itemUids` and a generic `GetLearnTaskUid` with no in-tree call found. |
| `components/Settings.tsx:148–185` full-access actions → `debug/debugCommands.ts:60–84` | Cloud-to-local sync restores rows and calls `applyAppSettingsPayload`. Full settings replacement can introduce, replace or omit a legacy entry. This direct path updates storage and mirror without directly publishing AppContext. Local-to-cloud sync reaches `webApiWrapper.SendDatabaseToCloud → backupSettings → getAppSettingsSnapshot`. These are reachable UI actions despite the debug module name. |
| `TaskManager.deleteTask` (128–137) | Generic deletion with explicit replacement constraints could target the name. No production invocation found. The definition alone is not an active mutation path. |

No ordinary training operation requires ErrorItems to exist. The audit found no other dedicated ErrorItems mutation mechanism. ADR §9 excludes ErrorItems updates on Can't Remember. If that exclusion is understood to protect every field of an active record identified only by its name, the generic cursor path does not guarantee it. With two valid UIDs and forward index 0, an accepted match on the first UID computes index 1 even for that name. This is a source-level finding. A task name alone cannot establish whether the user intended a legacy list or an ordinary task. No storage or synchronization changes are proposed.

## 7. E — Test coverage

| Test and evidence | What it establishes | After UI removal |
|---|---|---|
| `TaskEditor.apply.test.tsx:465–480`, “blocks Save As for the standalone ErrorItems preview…” | Selects the named fixture with topic `Err`, confirms dropdown selection, attempts a copy, checks the message and absence of a manager call. It never asserts displayed UID membership or Apply behavior. | Retire or revise the special restriction only with the UI decision. Preserve ordinary Apply, Save As, stale and failure coverage. |
| `taskBuilder.test.ts:69–81`, empty selection and “treats every selected topic as an ordinary phrase topic” | Empty topics allow all. Selecting `Err` returns only row b whose topic is literally Err. Adjacent tests cover limits and UID deduplication. | Keep these ordinary builder contracts. |
| `taskManager.test.ts:247–259`, “requires a loaded snapshot and prepares ordinary tasks without reading ErrorItems” | Requires a snapshot. Two legacy entries coexist with a task selecting topic a. Only ordinary is returned. The legacy row has topic b and the limit is one, so this alone cannot establish overlap behavior. | Keep projection independence and loaded-state coverage. |
| `MatchedOperationUseCase.test.ts:8–17,29–44` | The ordinary forward match preserves a separate legacy UID list in persistence input and AppContext. Fixture topic is `ErrorItems`, not the editor marker. Other tests reuse setup for rollback and direction. The true flag in the intent identity test does not exercise a committed Can't Remember transition. | Keep unrelated-task preservation and matched transaction coverage. |

No direct assertion was found for the preview intersection, repeated local narrowing, mixed topics, overlapping eligible UIDs, applying the marker, or a selected legacy record during Can't Remember. The probe in §4 supplements source inspection without adding tests. Generic UID fixtures in `Score`, `SetTrainingDirectionUseCase`, `TrainingController`, `appContextTaskSnapshot`, `applyTaskUseCase`, `debugCommands.taskSnapshot`, `settingsTaskCursorPersistence` and `trainerTaskSubscription` tests do not establish ErrorItems-specific behavior.

## 8. F — Documentation inventory

The normative references are `ArchitectureDecisionRecord.md:55,429,447–451,642–644` and `TaskManagerContract.md:31,73,145,151–155,179–210`. They remain authoritative. The following tracked documents contain historical references, grouped by subject. None is a runtime caller.

| Documents at the audited revision | Interpretation |
|---|---|
| `TaskTrainingImplementationAudit.md:35–186`, `TaskTrainingArchitectureDesign.md:51–958`, `MatchedOperationReceiptDesign.md:19–245` | Earlier global reads, trainer append, candidate design and transaction discussions. Their older flow descriptions cannot establish a current trainer dependency. |
| `Stage5TrainingControllerAudit.md:199`, `Stage5.6LegacyTaskStateCleanupAudit.md:10–144`, `Stage5.6BSettingsTaskStateAudit.md:18–195` | Historical exclusions, editor dependencies, mirror reads and cleanup planning. |
| `Stage5.6C.3LegacyTaskStateConsumersAudit.md:15–88`, `Stage5.6C.6RemainingLegacyTaskStateConsumersAudit.md:15–91`, `Stage5.6C.11RemainingLegacySettingsConsumersAudit.md:5–106`, `Stage5.6C.13RemainingLegacyTaskStateApiAudit.md:5–199` | Successive caller inventories. C.13 classified the dormant mutation path before C.15 removed it. |
| `Stage5.6DCloudToLocalReplacementAudit.md:213` | Open import-policy question for legacy data. No current ErrorItems-specific migration follows from it. |

`ApplyRecoveryHandoffDesign.md` also mentions generic `itemUids` without establishing an ErrorItems dependency.

## 9. Classification and recommendations

| Element | Actual purpose | Category | Active dependency | Removal assessment |
|---|---|---|---|---|
| Named source, marker constants and editor imports | Identify membership and trigger preview | A | Yes | Remove only with all special consumers. Check external imports of both modules. |
| Editor re-exports | Expose both constants | A | No internal caller found | Candidate with the constants. External consumers unknown. |
| UID intersection, empty topic override and local recalculation | Show a limited subset of legacy rows | A | Yes | Special branch is separable. Preserve normal calculation, table, dropdown, draft and Reload. |
| Topic deselection rule | Also drops Err when removing another topic | A | Yes | Remove with marker semantics. Mixed selections will behave differently. |
| Builder, scoring, UID selection and limits | Construct normal tasks | B | Yes, generic | Keep unchanged. No ErrorItems exclusion to remove. |
| Apply projection and commit | Replace and select a unique target | C | Yes, generic | Keep. Removing the preview override aligns input semantics for Err. No special Apply guard exists to delete. |
| Save As marker guard and message | Prevent copying the special preview | C | Yes | Candidate together with preview removal. Literal Err topics would then be saveable. |
| Generic saved records, cursors, snapshots, storage, recovery and cloud payloads | Carry ordinary task data | D | Yes, generic | Keep. Removing UI logic will neither hide nor erase a stored task. |
| Editor restriction test | Enforce current block | E | Test only | Revisit with UI scope. |
| Builder, manager and matched tests | Verify generic contracts | E | Test only | Keep independent of preview removal. |
| Earlier designs and audits | Record prior states | F | Historical only | Retain as history. Follow current ADR and contract. |

**Decision for a future scope.** Removing the special preview can leave ordinary tasks without the marker unchanged. It necessarily changes the treatment of literal or mixed `Err` topics. A previously saved task can still appear in the ordinary dropdown and be edited or trained. Hiding it, preserving its original membership, reserving its name or changing stored data would be separate decisions. No next stage is started here.

## 10. Limits and verification

- Full tracked-tree search, call tracing and the isolated comparison used the source revision above. No device database, live cloud payload or external consumer was inspected. Actual data prevalence, user intent behind an `Err` topic and external imports remain unknown.
- The working tree started clean. Only this audit was added. Production, tests, ADR, contract and previous audits remain unchanged. Jest, Android and device tests were not run for this documentation audit.
- `git diff --check` passed. The staged file is also checked with `git diff --cached --check` because an untracked file is absent from the ordinary diff. Post-commit verification requires a single added audit file and empty `git status --porcelain` output. The accompanying commit report records the SHA and final results.
