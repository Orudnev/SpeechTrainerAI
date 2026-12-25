> **Historical implementation snapshot — not a current normative contract.** This audit records repository/code behavior and recommendations from before Stage 04. Preserve its code observations only as facts about the audited revision. Any recommendation or exit criterion that requires persistence-before-publication, suppresses AppContext publication on SQLite failure, or uses reconciliation as the ordinary write-retry owner is superseded. Current target: atomically publish runtime state to AppContext, enqueue the exact immutable payload in `PersistenceCoordinator`, retry that payload in FIFO without repeating business effects, and enter fatal shutdown only after bounded retries are exhausted. See `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`. Do not infer current implementation conformance from this audit.

---

﻿# Stage 5.6 — Legacy Task-State Cleanup Audit (Audit Only)

**Repository:** `Orudnev/SpeechTrainerAI`
**Branch at audit:** `master`
**Authority:** `ArchitectureDecisionRecord.md` §§8.2–8.4, 9, 10 and 11; reconciled `TaskManagerContract.md`
**Scope:** Read-only audit. This report proposes no implementation and does not authorize cleanup.

## 1. Executive summary

The accepted matched-operation contract is implemented along the active matched path: `SpeechTrainerPhrase` captures the displayed phrase UID and actual ASR event, `MatchedOperationUseCase` enters the existing command queue, `TrainingController` validates/calculates the transition, `TaskManager` calls the repository transaction, and confirmed shared state is published only on successful commit. The transaction logically contains exactly phrase statistics, the result/history row, and the task cursor transition. It has no receipt lookup/table, `matched_operation`, `operationId`, or matched deduplication layer. The `Can't Remember` route uses this same path and does not invoke an ErrorItems update.

The main confirmed target-architecture cleanup issue is that `TaskManager.prepareProjection()` reads ErrorItems UIDs and passes them to the task builder, despite ADR §9 excluding ErrorItems from the target Task/Training architecture. TaskManager also exposes `addErrorItem()`. The editor retains standalone ErrorItems preview/append compatibility functions, and the settings module retains a legacy task-state mirror used by live readers and writers. Those findings are distinct from matched processing, which already excludes ErrorItems.

Several older audit/design documents contain implementation snapshots or proposals that have since gone stale. The receipt design is explicitly rejected in its own preface and by the ADR. The older architecture audit documents should be treated as historical evidence, not as current implementation facts or requirements.

## 2. Audit method and sources

Read the complete current ADR and TaskManager contract sections relevant to ownership, task state, Apply, cursor transitions, training direction, matched operations, ErrorItems, queue/reconciliation, migration, open questions, and verification. Inspected current call chains and references in `App.tsx`, `src/application`, `src/db`, `src/tasks`, `src/helpers`, `src/components`, `src/debug`, and `__tests__`. Searched the entire repository documentation/code for `receipt`, `matched_operation`, `operationId`, `ErrorItems`, legacy task-state selectors/writers, and cursor helpers.

The source references below describe the checked-out implementation. The ADR defines intended behavior. The reconciled contract is a target contract and still identifies some source/target gaps. A historical document is not proof of present behavior.

## 3. Accepted matched-operation contract and implementation trace

ADR §8.2 requires one SQLite transaction for exactly three in-scope persistent effects: phrase statistics update, result/history record, task cursor transition. ADR §8.2 expressly excludes ErrorItems. ADR §§8.3–8.4 reject additional deduplication, receipt storage, `matched_operation`, and `operationId` for matched idempotency. ADR §9 excludes ErrorItems from both the target Task/Training architecture and Stage 4B matched processing; `Can't Remember` must not update it.

Current call chain:

1. `SpeechTrainerPhrase` captures the visible phrase UID before comparison and retains the source ASR event; its manual `Can't Remember` action creates a matched intent with no ASR identity. See `src/components/SpeechTrainerPhrase.tsx` around lines 401–438 and 502–602.
2. `MatchedOperationUseCase.execute()` enters the existing `TrainingCommandQueue` as an application command and calls the matched transition/controller and TaskManager path. See `src/application/MatchedOperationUseCase.ts` around lines 45–90.
3. `TrainingController.prepareMatchedTransition()` validates the UID against the current shared snapshot and computes the directional cursor transition. See `src/application/TrainingController.ts` around lines 76–90.
4. `TaskManager.commitMatchedOperation()` validates the task/cursor/UID, creates a candidate with only the cursor transition, persists it via the repository, and publishes only on the committed result. See `src/application/TaskManager.ts` around lines 154–173.
5. `TaskSnapshotRepository` delegates to `persistMatchedTaskOperation`; `settings.ts` serializes the candidate task snapshot and calls `persistMatchedOperationTransaction`. See `src/application/TaskSnapshotRepository.ts` and `src/db/settings.ts` around lines 459–468.
6. `speechDb.ts` executes phrase `UPDATE`, result `INSERT`, and settings snapshot replacement in one `db.transaction` callback. The serialized settings contains the cursor candidate; replacing the containing JSON row does not semantically update ErrorItems. See `src/db/speechDb.ts` lines 223–253.
7. The DB success callback returns `committed`; only then does TaskManager publish through the application flow. On transaction error it returns `not-committed`, without publication. No matched receipt or operation identifier is read or written.

Repository search found no `matched_operation` schema or code path, no `operationId` matched flow, and no receipt lookup/duplicate historical response in current source. The only comprehensive receipt proposals are in the explicitly historical `MatchedOperationReceiptDesign.md`; its preface says they are rejected. Repeated recognition remains the existing comparison/cursor progression behavior, as ADR §8.3 specifies.

## 4. Current task-state ownership map

| State or operation | Current implementation owner/path | Audit finding |
|---|---|---|
| Confirmed task snapshot | `AppContextStore`, used by TaskManager/TrainingController | Intended shared store exists. TaskManager publishes normal confirmed task operations to it. |
| Legacy task/settings mirror | Module singleton in `src/db/settings.ts` (`AppSettings.taskList`, selected task, direction); TaskManager normal publish/load also calls repository mirror publication | A second in-memory confirmed-looking task projection remains. Apply and some other paths intentionally/actually do not mirror, so live legacy readers can observe stale task state. This is a migration target, not a new owner to preserve. |
| Task draft and preview | `TaskEditor` React state and local refs | Local draft/preview state is appropriate; it is not itself duplicate confirmed state. Apply checks its base revision. |
| Matched phrase/result/cursor | Matched use case → TaskManager → repository → one transaction | Correct three-effect scope. ErrorItems is not changed. |
| Standalone ErrorItems append | `TaskEditor.addItemToErrorTask()` and `TaskManager.addErrorItem()` | Legacy functionality exists but has no current production caller from matched handling. It is not required by target architecture. |
| Cursor advance | `TrainingController.nextPhrase()` → queue → `TaskManager.advanceCursor()` | Current trainer path uses the application owner. Old helper path remains in source/tests but no production call site was found. |
| Settings/cloud replacement | Settings module + `applyAppSettingsPayload`; cloud action calls `syncPhrasesRows` and then applies settings | Updates legacy singleton, not AppContext/TaskManager, on the inspected path. Selection/revision consequences remain a documented policy question. |
| Queue and uncertain-write recovery | One `TrainingCommandQueue`, one `TrainingReconciliationCoordinator` in settings runtime | Keep these as the only queue/barrier and reconciliation owners (ADR §10). No cleanup should add another. |

## 5. Legacy code and candidate classification

Classification is for a later, separately authorized cleanup. A = apparently safe dead/internal removal after final whole-repository/public-surface search; B = replaceable by an existing owner/path; C = a product/policy or compatibility decision is needed; D = retain until dependencies are migrated. These labels are not implementation authorization.

| Candidate and evidence | Class | Audit notes / dependency |
|---|:---:|---|
| `getSelectedTask()` in `src/db/settings.ts` | A | No internal caller found. Confirm there is no external package consumer before deleting the exported helper. |
| `getTaskItemIndex()` in `src/helpers/getNextItemUid.ts` | A | Production caller search found none; tests use it, including `TrainingController.test.ts`. Remove only together with superseded tests or replacement assertions and an external export check. |
| `createTaskItems()` and deprecated `CreateTask()` in `getNextItemUid.ts` | A | No live production caller found; the remaining reference is commented debug sample. `taskBuilder.createTaskDomainItems` is the current pure builder path. Verify public API usage before removal. |
| `advanceTaskCursorIfActive()`, `getNextTaskCursor()`, `projectTaskCursor()` | B | Old settings-singleton cursor path has test callers but no production callers. Replace/remove against `TrainingController.nextPhrase()` + `TaskManager.advanceCursor()`; migrate relevant failure/cancellation/wrap assertions to current owner tests before deleting old tests. Keep unrelated phrase/display helpers in the same file. |
| `commitTaskSettingsProjection()` | B | No production caller found; Apply uses `ApplyTaskUseCase`/TaskManager. Tests still exercise the legacy direct persistence/publish path. Confirm no external consumer and preserve any generic settings use that is not task projection. |
| `saveResult()` | B | No current production caller found; it independently updates phrase stats then inserts result and is not the matched transaction. Current matched flow uses `persistMatchedOperationTransaction()`. Verify external usage before removing; do not route matched work back through it. |
| `getItemUid()` / `GetLearnTaskUid()` and Score task selectors | B | `Score` is a live consumer of the settings singleton and selected task cursor. Migrate it to the existing AppContext snapshot/task selection flow before removing the compatibility selectors. |
| `getSelectedTaskTopics()` and `getAppSettingValue()` task-state reads | B | Live consumers include Score, TaskEditor loader/legacy helpers, debug utilities, and settings persistence. Replace task-state reads with AppContext/TaskManager at each call site; retain generic preference access needed for non-task settings. |
| Legacy task projection wrappers and settings mirror (`publishTaskList`, `publishTaskSettings`, `getConfirmedTaskSettingsSnapshot`, TaskManager repository mirror) | D | Do not remove while active readers/writers and cloud/settings paths still depend on the settings singleton. Migrate all task-state readers/writers and recovery publication first; AppContext remains the target confirmed shared state. |
| `TaskManager.prepareProjection()` ErrorItems UID read (`src/application/TaskManager.ts` around 73–87) and builder ErrorItems input | B | Direct target-architecture gap: preparation reads an implicit legacy ErrorItems task and passes its UIDs into the builder. Remove this dependency from the TaskManager projection path in a later cleanup, preserving the pure ordinary topic/limit builder. ErrorItems must not be added to matched transaction. |
| `TaskManager.addErrorItem()` | B | No production caller found; it persists/publishes a separate ErrorItems task from TaskManager, which the target architecture excludes. Remove from the target TaskManager surface after checking external consumers. |
| `TaskEditor.addItemToErrorTask()` and ErrorItems exports/preview handling | C | Standalone compatibility function mutates settings and publishes legacy state; no matched caller found. Decide whether the standalone legacy UI/consumer is to be deleted or temporarily retained outside Task/Training ownership. Either choice must leave matched processing untouched. ADR §9 does not require preserving it. |
| `TaskEditor` Save As implementation and TaskManager `saveAs()` seam | C | UI currently writes the selected newly created task through a direct settings projection and does not publish AppContext; the existing TaskManager API supports preserve-current or select-created but is not wired. TaskManagerContract §14.1 leaves selection semantics open. Resolve the accepted selection behavior before migrating the UI; do not invent a second persistence owner. |
| Cloud-to-local task/settings replacement | C | `Settings` invokes `synchCloudToLocal()`, which applies the cloud payload to the settings singleton without publishing the TaskManager/AppContext snapshot. Contract §14 lists cloud replacement behavior as open. Decide replacement/selection/cursor semantics and then route through existing task-state owner. |
| `TrainingController.nextPhrase()` in-flight promise guard | C | `nextPhraseInFlight` coalesces concurrent calls before/around the shared queue. ADR §10 establishes one FIFO queue; whether this existing guard is only a UI single-flight behavior or changes accepted repeated-Next semantics should be checked against intended action semantics before altering it. Do not add another guard or queue. |
| `SpeechTrainerPhrase` and Score local phrase/item arrays, indexes, direction mirror | D | These serve rendering/speech projection and local lifecycle. They are not automatically extra authoritative stores. Keep only as view/projection state and derive shared selection/direction from AppContext; migrate legacy settings reads before removing any local state. |
| `debugCommands.ts` import of `ErrorItemsTask` from `TaskEditor.tsx` | A | The only use found is in commented sample code. Remove the dead import/comment in a cleanup after checking debug build behavior. The module is imported from `speechDb.ts` for seeding and the Settings screen for cloud sync; avoid treating all of `debugCommands` as development-only. |
| `syncPhrasesRows()` and cloud phrase persistence | D | This is phrase-data synchronization rather than TaskManager task-state ownership. Keep separate from task-state migration; ensure cloud payload task state is routed through the selected existing owner once policy is resolved. |

## 6. ErrorItems scope and impact

The source contains ErrorItems compatibility at several layers: `taskBuilder.ts` defines `ErrorItems`/`Err` and optional UID selection; TaskEditor preview reads the ErrorItems task and has an exported append helper; TaskManager preparation reads ErrorItems and TaskManager exposes an append method; legacy settings may serialize an ErrorItems `LearnTask` entry. This is legacy code/data, not authority to retain ErrorItems in the new architecture.

The matched path is separate and conforms: `handleMatched` submits a matched intent; it does not call either append helper. `commitMatchedOperation` changes only the selected task cursor candidate. The one transaction persists phrase statistics, result/history, and cursor; any preexisting ErrorItems JSON remains unchanged as part of the full settings snapshot. The `Can't Remember` matched path therefore does not update ErrorItems or add it as a fourth transaction effect.

A later cleanup may remove remaining ErrorItems code as a separate refactoring, as ADR §9 explicitly allows. Before changing standalone behavior, map any external consumer beyond repository references and decide how the editor treats a legacy saved `ErrorItems` task. No ErrorItems migration, compatibility subsystem, matched side effect, or new persistence owner is authorized by the ADR.

## 7. Indirect, debug, and dynamic call paths

- `App.tsx` constructs the task/training services and loads TaskManager through `runTaskTrainingCommand`. Page navigation can clear pending training commands; it does not own a second queue.
- Settings' cloud buttons call `synchCloudToLocal` / `synchLocalToCloud`, so cloud paths are live UI paths rather than merely commented debug code. The cloud-to-local path synchronizes phrase rows then applies settings payload through the settings module; it does not publish the task snapshot to AppContext in the inspected implementation.
- `speechDb.ts` imports `reseedDb` from `debugCommands.ts` and calls it when seeding an empty DB. `debugCommands.ts` imports `ErrorItemsTask` from `TaskEditor.tsx`, but its only reference is commented. This creates a source-level dependency from the DB module through the debug module to a React component module; confirm emitted/runtime behavior before any broader module rearrangement. The dead ErrorItems import is a narrow cleanup candidate.
- Debug API registration is gated in `App.tsx` by development mode, but `debugCommands.ts` is also directly imported by production Settings and DB code. Avoid labeling the whole module unreachable.
- `SpeechTrainerPhrase` has a mounted-component `handlingMatchRef` guard and a trainer lifecycle guard. These are ephemeral UI/concurrency controls, not durable receipt storage or matched deduplication. Their presence does not justify adding another mechanism; preserve current behavior unless a separately scoped behavior change is authorized.
- The UI path for manual Next and the voice `nextPhrase` action routes through TrainerActions / TrainingController into the existing queue. The old `advanceTaskCursorIfActive` helper is not the current action path.

## 8. Stale documentation and authority conflicts

| Document | Status for this audit |
|---|---|
| `ArchitectureDecisionRecord.md` | Authoritative. §§8.2–8.4, 9, 10, 11 govern the scope described here. Do not modify it. |
| `TaskManagerContract.md` | Reconciled target contract. Its matched-operation and ErrorItems clauses align with the ADR. Some introductory/current-source inventory text is a Stage 3.2 snapshot; compare source for present facts. |
| `MatchedOperationReceiptDesign.md` | Explicitly historical/rejected in its preface. Its receipt schema, operation ID, duplicate handling, ErrorItems matched update, and recovery proposals conflict with the ADR and are not implementation guidance. |
| `TaskTrainingImplementationAudit.md` | Historical pre-migration implementation snapshot. Claims that current managers/queue/architecture are absent are stale. |
| `ApplyRecoveryHandoffDesign.md` | Older implementation findings are stale where they say AppContext contains only `currPage`, there is no TaskManager/TrainingController, or Apply publishes no candidate phrase. The accepted Apply behavior is governed by ADR and current source. |
| `Stage5TrainingControllerAudit.md` | Point-in-time audit with useful ownership context, but some statements are stale (including Apply phrase UID and current service wiring). Recheck source before relying on any implementation assertion. |
| `TaskTrainingArchitectureDesign.md` | Contains earlier proposals and marks portions superseded; use the ADR and reconciled contract for authority, not receipt/ErrorItems proposals found in earlier sections. |

No unresolved contradiction was found between the accepted ADR and the reconciled contract on matched transaction scope, receipt/dedup prohibition, or ErrorItems matched exclusion. Stale implementation descriptions in earlier artifacts are evidence of documentation drift, not a reason to reinterpret the ADR.

## 9. Risks and migration dependencies

1. **Split confirmed task state:** Apply publishes AppContext while legacy settings readers can remain on the prior task. Later full-settings writes can serialize that stale legacy state. Migrate task-state consumers/writers before deleting the mirror.
2. **TaskManager still consumes ErrorItems:** projection preparation cannot yet be called independent of ErrorItems under ADR §9. Remove the dependency in a separate task-domain/application cleanup; do not broaden the matched transaction.
3. **Save As and cloud replace bypass shared publication:** both involve task selection/state policy beyond mechanical call replacement. Resolve their documented open questions, then route through existing TaskManager/queue.
4. **Legacy transaction alternatives:** `saveResult()` uses separate SQL statements and is not an acceptable matched persistence path. Keep matched flow on the transaction helper until any later repository refactor preserves the same three effects and commit-gated publication.
5. **Tests retain retired APIs:** several tests directly exercise legacy cursor/settings helpers and compatibility functions. A later deletion needs tests moved to current application owners, preserving cancellation, failure, wraparound, and publication guarantees. This audit did not run tests.
6. **Historical documents can reintroduce rejected design:** receipt proposal material remains in the repository. Its rejection preface and ADR need to remain visible to future implementers; do not copy proposal details into code or new architecture.
7. **Cloud phrase/task payloads have different persistence paths:** phrase synchronization and task snapshot replacement are not one transaction in the observed code. This is not a matched operation and is not resolved by ADR §8; retain as a separate cloud/task-state policy question.

## 10. Future verification matrix (for an authorized cleanup)

| Area | Verification to add or retain after implementation | Expected invariant |
|---|---|---|
| Matched repository transaction | Spy/transaction test for SQL scope and rollback/error callback | One transaction; phrase statistics, result/history, cursor only; no ErrorItems update or receipt/ID SQL. |
| Matched publication | Use case/TaskManager test for commit and failure | Publish candidate once after successful commit; no publish on failed commit; no separate cursor write. |
| Can't Remember | Component/use-case integration test | Uses matched operation with manual intent and does not append/update ErrorItems. |
| Repeated ASR delivery | Existing comparison-flow tests; no receipt-based cases | Behavior stays governed by accepted comparison and cursor progression; no new lookup/dedup table. |
| Task projection | TaskManager preparation tests | Projection uses explicit draft/items/clock inputs; no hidden ErrorItems read or requirement. |
| Cursor migration | TrainingController + TaskManager tests | Current queue path preserves direction, wrap, stale revision, cancellation and persistence outcomes. |
| Shared state migration | AppContext/settings/Score/Settings tests | Task-state consumers read confirmed shared snapshot; legacy preference persistence remains correct. |
| Save As/cloud | Tests only after policy decision | One existing queue/owner publishes selected task and cursor semantics consistently. |
| Compatibility removal | Repository-wide static search plus focused consumer tests | No live/exported consumer depends on removed helpers; standalone legacy behavior changes only as explicitly decided. |
| Queue/reconciliation | Existing queue/coordinator suite | Still exactly one FIFO/barrier owner and one reconciliation owner. |

These are future verification targets, not tests run in this audit and not new architecture requirements.

## 11. Open questions and next steps

The ADR resolves the matched transaction, ErrorItems matched behavior, and receipt/idempotency questions. They are not open questions. Keep the following existing policy questions open until decided in the contract/appropriate task:

- Save As selection and activation semantics (TaskManagerContract §14.1).
- Cloud task-state replacement behavior (TaskManagerContract §14).
- Selected/last task deletion, task identity, cursor normalization, and revision scope where still listed by the contract.
- Whether standalone legacy ErrorItems UI/data behavior is removed or temporarily left outside target Task/Training ownership. ADR §9 does not require support or migration; this question concerns timing and observable legacy behavior only.
- Whether concurrent Next requests are intentionally coalesced by the current in-flight guard or each represent a FIFO navigation command.

Recommended sequence after this audit, each under its own authorized task: first migrate task-state readers/writers and cloud/Save As policy to the existing owners; then remove the settings mirror and unused legacy wrappers once no callers remain; separately detach/remove ErrorItems projection/append compatibility while keeping matched behavior unchanged; finally remove obsolete tests and historical claims only when specifically included in scope. Do not add a queue, barrier, receipt, identifier, deduplication mechanism, or persistence owner.

**Audit result:** no source or test was changed and no tests were run. This report is documentation only; it does not begin or implement the Stage 5.6 cleanup.
