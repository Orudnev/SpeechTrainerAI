> **Superseded proposal — not implementation guidance.** This proposal predates Stage 04 and relies on the former persistence-before-publication/reconciliation model. Its policy options and normative recommendations are superseded by `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`: AppContext publication precedes enqueueing an immutable payload; PersistenceCoordinator owns FIFO durable writes and bounded retries; business effects are not repeated; retry exhaustion causes fatal shutdown without rolling AppContext back. Preserve only source-code observations that remain factually relevant to the audited revision.

---

# Stage 5.6C.18D — ADR Recovery Contract Clarification Proposal

## 1. Executive Summary

**Proposed for owner review under [ADR §11.6](ArchitectureDecisionRecord.md#L576).** This document neither amends the ADR nor authorizes implementation. Evidence baseline: `8371669`.

Adopt Stage 18C Option B. Generic recovery resolves uncertainty about the persisted state from which the queue can safely continue. The originating caller may still have an unknown commit outcome. A recovery retry reads SQLite again and never repeats the business action. Only §§10.2–10.4 need replacement wording. The proposed relocation of §8.6 is editorial.

## 2. Source Decisions — Stages 18A–18C

- [18A, §§3–4 and 9](Stage5_6C_18A_RecoveryPersistenceContractAudit.md) traced the read and publication outside the blocked FIFO. A fresh write would create another uncertain operation. No recovery command context or new write path is proposed. Option B in **18A** described a different proposal for a specialized write.
- [18B, §§6–10](Stage5_6C_18B_RecoveryADRConformanceAudit.md) distinguished current state from attribution. Identical values may follow either a successful write or no write. The audit did not prove attribution.
- [18C, §§3–7 and 12](Stage5_6C_18C_RecoveryContractArchitectureDecision.md) recommended limiting state-level recovery to named operations. It also located the startup call outside the earlier search under `src`. The corrected audits locate §8.6 before the end marker.

## 3. Current ADR Ambiguities

[§§10.2–10.4](ArchitectureDecisionRecord.md#L482) refer to “the confirmed result of an uncertain operation”, “which state is actually committed” and “the actual persisted result”. These phrases leave the release criterion unclear. For a one-item task, Next can persist the same cursor value. The current cursor can be known even when the history of that write cannot be inferred. Conversely, a successful SELECT alone cannot justify publishing a superseded result.

## 4. Proposed Changes to §10.2

Keep pending reconciliation, retry, recovery and the completion signal with the coordinator. Define the object of confirmation as the current persisted state needed for safe continuation. Preserve queue ownership of admission, FIFO and barriers. See the complete wording in section 13.

## 5. Proposed Changes to §10.3

Specify scope, entry signals, read-back, publication checks and the release sequence. [The queue](src/application/TrainingCommandQueue.ts#L106) recognizes a top-level unknown result or a marked exception. [The coordinator](src/application/TrainingReconciliationCoordinator.ts#L104) checks cancellation and generation after awaiting the read. A cancelled read can still finish. Its result cannot authorize release.

## 6. Proposed Changes to §10.4

Define success in terms of confirmed, current state and safe continuation. Preserve the prohibitions on replay and stale restoration. [The reader](src/db/settings.ts#L650) selects the latest row by descending rowid and normalizes it. Missing rows may yield defaults. Defaults do not prove a particular write occurred. [Publication checks](src/db/settings.ts#L281) compare runtime generations. Those counters do not version SQLite rows. The barrier's scope is the corresponding queue.

## 7. Generic Recovery Operation Scope

The table covers the current entry paths. Each row describes the state needed to resume, independently of what the caller can report about its earlier request.

| Operation and evidence | How uncertainty reaches the queue | Why restoring the snapshot suffices for this state |
|---|---|---|
| [Manual Next](src/application/TrainingController.ts#L118) via [TaskManager.advanceCursor](src/application/TaskManager.ts#L139) | Controller marks an unknown cursor write. [Uncertain cancellation compensation](src/db/settings.ts#L610) throws a marked error. | The selected task, ordered items, direction and persisted cursors determine the current phrase. Read the resulting position without incrementing again or reporting a cancelled Next as successful. |
| [SetTrainingDirectionUseCase](src/application/SetTrainingDirectionUseCase.ts#L26) | [persistTrainingReverseMode](src/db/settings.ts#L467) throws a marked settings error. | Persisted reverseMode selects the applicable cursor and phrase. Speech effects remain subject to §7.4. |
| [TaskManager.saveAs](src/application/TaskManager.ts#L113) | [TaskEditor](src/components/TaskEditor.tsx#L659) returns the task result directly to the queue before UI error handling. | The persisted list and selection show which tasks are available. Recovery need not create the task again or infer who created it. |
| [applyAppSettingsPayload](src/db/settings.ts#L378) | Full payload replacement throws a marked settings error. The located caller is [debug import](src/debug/debugCommands.ts#L71). | The row contains the resulting settings and task projection. This covers only that local write, not an entire cloud synchronization. |
| [saveAppSettingsToDb](src/db/settings.ts#L443) | Full settings save throws a marked settings error. Callers include [App](App.tsx#L88) and [BarChart](src/components/BarChart.tsx#L323). | The row contains ordinary settings together with the persisted task and direction fields. No navigation callback or settings edit needs replay. |

No additional active application entry point was found. [deleteTask](src/application/TaskManager.ts#L128) can propagate unknown through the same private save helper, but no production caller was found. A future direct return would trigger the queue mechanically. Its scope must be assessed before use. Memory-only setting changes, startup and reload reads do not produce uncertain writes.

[TaskManager's recovery callback](src/application/TaskManager.ts#L47) derives the phrase and publishes shared values. The settings mirror is updated first. A missing callback or partial publication would need separate conformance analysis. This proposal does not certify atomicity across both stores.

## 8. Apply and Matched Exceptions

[Apply](src/application/ApplyTaskUseCase.ts#L43) consumes uncertainty inside its queue slot. Under [§5.2](ArchitectureDecisionRecord.md#L273) the application reports failure and retains A even if SQLite holds B. No compensation or proof is required. An unrelated later settings read cannot prove the Apply outcome. The full-row reader does not distinguish a prior uncertain Apply candidate by provenance. Any conflict between adopting that row and retaining A remains subject to §5.2 and owner review.

[Matched persistence](src/db/speechDb.ts#L224) groups phrase statistics, result history and cursor settings in one transaction. [MatchedOperationUseCase](src/application/MatchedOperationUseCase.ts#L63) returns an application failure for a noncommitted result. Reading settings alone cannot establish all three effects. Preserve §8.6's ordinary COMMIT error and post-commit distinction.

## 9. §8.6 Formal Incorporation Proposal

[§8.6](ArchitectureDecisionRecord.md#L585) already follows §11.6 **inside** the ADR, before the [only end marker](ArchitectureDecisionRecord.md#L648). It records explicit approval during Stage 4B. For discoverability, move the complete block once to follow §8.4 before §9. Keep its number, heading, text and subheadings. Leave the final separator and end marker at the end. This move requires no substantive reapproval of matched semantics.

## 10. §8.5 Reference Resolution

`git show 4ca1233 -- ArchitectureDecisionRecord.md` records removal of former §8.5 “Physical Storage Decision”. Current [§8.4](ArchitectureDecisionRecord.md#L439) rejects the former receipt table. The ADR contains no live §8.5 reference. [The historical reference](MatchedOperationReceiptDesign.md#L367) belongs to a [superseded design](MatchedOperationReceiptDesign.md#L1). Its local subsection 8.5 is internal to that design. Retain the numbering gap and historical record. Direct current storage references to §8.4 and matched semantics to §8.6. Do not recreate §8.5.

## 11. Startup Initialization Compatibility

[App.tsx](App.tsx#L41) constructs the services and awaits `runTaskTrainingCommand('load-task-manager-snapshot', context => taskManager.load(context))` before ASR initialization. [TaskManager.load](src/application/TaskManager.ts#L71) reads through [TaskSnapshotRepository](src/application/TaskSnapshotRepository.ts#L9) and publishes under an admitted context. Live recovery operates under a barrier without a new queue slot. §5.5 still requires publication before training consumption. The root effect alone does not establish ordering for every consumer.

## 12. Cross-Section Consistency Review

| ADR section | Change required | Compatibility |
|---|---|---|
| §2.1 | No | Persistence remains a prerequisite for confirmed changes. Recovery preserves FIFO and handles uncertainty. |
| §§3.8, 4.1–4.2 | No | App constructs dependencies, TaskManager owns task persistence, AppContext holds the confirmed shared view. |
| §§4.3–4.4 | No | Reconciliation grants no exception to idempotent publication or Apply ordering. Replaying speech is outside recovery. |
| §§5.1–5.4 | No | Successful Apply still requires persistence and atomic publication. Unknown Apply retains A. Subsequent effect failures do not undo publication. |
| §5.5 | No | Startup retains its own ordering requirement. |
| §§6–6.3 | No | Cancellation remains distinct from success. Uncertain compensation uses reconciliation. |
| §§7.1–7.4 | No | Direction and derived phrase remain coordinated. Recovery cannot bypass direction or speech lifecycle rules. |
| §§8.2–8.4 | No | Single transaction, existing repeated recognition behavior and storage exclusions remain binding. |
| §8.6 | Editorial move only | Retain all Stage 4B decisions verbatim. |
| §10.1 | No | The queue alone owns FIFO and the barrier. |
| §10.2 | Yes | Clarify what the coordinator confirms. |
| §10.3 | Yes | Specify covered writes, exceptions, checks and release. |
| §10.4 | Yes | Define state-level completion and its limits. |
| §11.6 | No | Only explicit review and a separately approved ADR update can adopt this proposal. |

## 13. Complete Proposed ADR Text

The first block is the complete text to relocate. The following three sections replace §§10.2–10.4 in place. No other section requires replacement.

### 8.6 Discussion Resolution — Matched Operation Semantics

The following decisions were explicitly reviewed and approved during the Stage 4B architecture discussion.

#### Transaction completion and failure

A matched operation uses one SQLite transaction for all persistent effects that remain in scope.

- A successful `COMMIT` result means the transaction is committed.
- If `COMMIT` returns an error, the repository attempts `ROLLBACK` if the transaction is still active. The operation is treated as not committed.
- A failed transaction must not publish its candidate state to AppContext. The previously confirmed AppContext state remains authoritative.
- Do not introduce matched-specific unknown-outcome reconciliation for an ordinary SQLite `COMMIT` error.
- A failure occurring after a successful `COMMIT` is a separate post-commit application failure and must not be treated as a failed transaction.

The generic queue/reconciliation mechanisms remain available for other operations whose contracts require them; this matched-operation decision does not remove or redesign those mechanisms.

#### ASR identity and phrase capture

For an ASR-originated matched intent, preserve the identity tuple:

`engineId + sessionId + sessionRole + phraseUid`

The ASR identity fields come from the actual event that caused the comparison. `phraseUid` is captured immediately before `SpeechCompareEngine.process()`; if that call returns `matched`, the captured UID is passed into the application layer. Do not reread the current phrase UID from AppContext after comparison.

No separate native `eventId` is required. This tuple describes the source context of the matched intent; it is not a durable idempotency key.

The existing comparison flow remains responsible for ordinary repeated ASR recognition. The previously discussed repeated-token edge case in `SpeechCompareEngine` is accepted and must not be changed as part of Stage 4B. Do not introduce additional event deduplication.

#### No durable receipt or operation ID

A separate `matched_operation` table is not required and will not be implemented in Stage 4B.

- Do not generate or persist an `operationId` solely to deduplicate matched operations.
- Do not add receipt lookup, receipt validation, `already-committed` handling, or identity uniqueness constraints.
- Do not extend the `result` table for idempotency.
- The existing comparison behavior and the single SQLite transaction are the mechanisms in scope.

This decision avoids introducing a second deduplication mechanism without a demonstrated failure mode that requires it. It may be revisited only if concrete implementation or production evidence establishes such a need.

#### Transition to TaskEditor while matched is executing

Once a matched intent has been accepted and its operation is executing, navigating to TaskEditor does not cancel that operation.

- If the transaction commits successfully, publish the confirmed shared state to AppContext even if TaskEditor became active while persistence was running.
- If the transaction fails and is rolled back, retain the previous confirmed AppContext state.
- After the user leaves the trainer, suppress trainer-only continuation effects, including success/next-phrase TTS. Suppressing those effects does not cancel or undo an already accepted persistence operation.

A stale TaskEditor draft must not silently overwrite a newer confirmed shared state. The existing draft revision/stale-draft protection remains responsible for requiring reload/review when the shared revision changes before Apply.

#### Shared-state publication and UI observation

AppContext remains the single source of truth for shared task/training state.

The application use case coordinates the confirmed matched transition and publishes the resulting shared state atomically after successful persistence. TrainingController must not imperatively update local React component state.

`SpeechTrainerPhrase` observes the published state through its AppContext subscription and the ordinary React update mechanism. No additional direct synchronization channel from TrainingController to the component is introduced.

#### ErrorItems scope

ErrorItems is planned for removal. It is excluded from further architectural elaboration in this matched-operation discussion; no additional subsystem, compatibility mechanism, or dedicated design work should be introduced for it. Its eventual removal can be handled as a separate cleanup/refactoring task.

### 10.2 TrainingReconciliationCoordinator

`TrainingReconciliationCoordinator` is the single owner of pending reconciliation and recovery. Generic recovery restores the current persisted application state for the operations covered by §10.3.

The coordinator must:

- Maintain pending reconciliation state at runtime and determine whether reconciliation is required under the applicable operation contract.
- Coordinate retries and recovery, including cancellation and rejection of obsolete attempts.
- Establish the current persisted state required for safe continuation and coordinate its publication through the existing state owners.
- Notify `TrainingCommandQueue` when reconciliation is complete and execution may safely continue.

The coordinator must not act as a second queue or independently schedule FIFO execution. It does not determine or recover the outcome of an Apply handled as failed under §5.2.

### 10.3 Barrier and Recovery Protocol

Generic reconciliation applies to uncertain writes whose relevant application state is fully represented in the persisted SQLite settings and task snapshot and can be restored without repeating the business operation. The covered writes are:

- `TaskManager.advanceCursor`, including uncertainty about cancellation compensation.
- Direction persistence for `SetTrainingDirectionUseCase`.
- Task creation and selection persistence for `TaskManager.saveAs`.
- Settings payload replacement through `applyAppSettingsPayload`.
- Settings persistence through `saveAppSettingsToDb`.

Coverage concerns the persisted effects listed above. It does not extend to separate speech, navigation or remote operations. An operation requiring evidence beyond that snapshot must follow its own explicitly defined outcome policy.

An uncertain Apply is handled as an application failure inside the admitted queue execution under §5.2. It must neither return `{status:'unknown'}` to the queue nor throw a `requiresReconciliation` error to it. AppContext retains confirmed A, including the phrase and both cursors, even if SQLite physically contains candidate B. The application must not publish B as recovery of that Apply, launch generic recovery for it, require commit proof or introduce a compensating write.

Matched operations retain §§8.2–8.4 and §8.6. An ordinary SQLite `COMMIT` error follows the matched transaction failure policy and does not initiate generic recovery. A failure after successful commit remains a separate application failure.

For a covered operation:

1. On an uncertain persistence result signalled by a top-level `{status:'unknown'}` result or an error marked `requiresReconciliation`, `TrainingCommandQueue` establishes a barrier.
2. The queue blocks execution of subsequent commands in that queue until reconciliation succeeds. Existing cancellation and clearing rules continue to apply.
3. `TrainingReconciliationCoordinator` reads the latest persisted settings and task state from SQLite through the existing recovery reader and uses the established normalization rules.
4. Before publication, verify that the attempt is still applicable to the pending barrier, has not been cancelled or superseded, and passes the recovery and confirmed-command generation checks. Reject any result that would replace newer confirmed state with stale state.
5. Publish the admissible recovered state through the existing publication contracts, including the consistent shared task, direction, cursors and derived phrase identity in AppContext. Preserve the operation-specific policies above.
6. Only after successful reconciliation and publication may the coordinator notify the queue that execution can safely continue.
7. The queue releases the matching barrier and resumes the remaining pending commands in their original FIFO order.

A failed read, cancelled or superseded attempt, rejected snapshot or unsuccessful publication must not authorize barrier release. While the required state remains unresolved, conflicting commands must remain blocked. A retry repeats reconciliation from a fresh read.

### 10.4 Recovery Guarantees

For covered operations, the actual persisted result means the current persisted application state established under §10.3 and safely reflected in the confirmed application view. A successful read alone does not authorize publication. Restoring already persisted values requires no additional write. Any new persisted state change remains subject to successful persistence before confirmed publication.

Generic recovery does not guarantee attribution of a SQLite commit to the particular command that triggered reconciliation. The absence of operation-level verification does not violate this contract when all state restoration and safe continuation requirements are met. Successful reconciliation does not reclassify the original caller's result as success.

Reconciliation must never replay the originating business operation, repeat committed business effects or restore stale state over a newer confirmed state. It must neither determine whether an uncertain Apply committed nor publish its candidate as recovered state. The matched transaction policy remains in force.

## 14. Remaining Decisions Requiring Owner Approval

1. Approve the state-level definition, five covered writes and release criterion in section 13. This resolves the interpretation left open by 18B without asserting operation attribution.
2. Confirm how §5.2 applies when a later, unrelated recovery reads a row that may still contain B. The proposal preserves the prohibition on adopting an uncertain Apply candidate. It does not assert that the current reader can identify its origin or authorize an exception.
3. Approve the editorial relocation of §8.6 while retaining the §8.5 numbering gap. The ADR's overall draft status and §11.6 review process remain unchanged.

Approval of this proposal and authorization to edit the ADR are separate decisions.
