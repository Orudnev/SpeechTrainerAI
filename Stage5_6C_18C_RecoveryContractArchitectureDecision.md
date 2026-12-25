> **Superseded proposal — not implementation guidance.** This proposal predates Stage 04 and relies on the former persistence-before-publication/reconciliation model. Its policy options and normative recommendations are superseded by `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`: AppContext publication precedes enqueueing an immutable payload; PersistenceCoordinator owns FIFO durable writes and bounded retries; business effects are not repeated; retry exhaustion causes fatal shutdown without rolling AppContext back. Preserve only source-code observations that remain factually relevant to the audited revision.

---

# Stage 5.6C.18C — Recovery Contract Scope and Architecture Decision

## 1. Executive Summary

**Recommended interpretation: state-level recovery for a defined set of snapshot-backed operations (Option B).** The existing recovery protocol should mean: while the same-queue barrier is held, read the latest normalized persisted application snapshot, reject stale in-memory generations, publish that persisted state, and then resume the queue. It does not, by itself, prove whether the specific command that triggered recovery committed.

This interpretation is the minimum consistent with the existing architecture and ADR as a whole. §10.3 calls for recovering the “confirmed result” / establishing the committed state; §10.4 requires recovery not to repeat business effects and not to restore stale state. Neither section mandates per-operation attribution, and the implementation has no operation candidate/previous snapshot in the recovery contract. Read-only recovery does not replay the business effect. The explicit exceptions in §5.2 (Apply) and the matched transaction resolution in the appended §8.6 further show that outcome policy may differ by operation.

State-level recovery is appropriate only for operations whose confirmed application state is represented by the persisted snapshot and whose recovery needs no repeated business effects. This includes cursor/settings-snapshot and direction persistence paths routed to generic recovery. Apply is explicitly excluded. Matched persistence has its own transaction policy and does not enter generic recovery for its returned unknown/not-committed result in the present code.

Option C, a universal operation-level contract, is not recommended: it would impose stronger guarantees than the current ADR clearly states, is unsupported by the generic recovery input, and would require an explicitly reviewed ADR change plus architectural work outside this stage. This is not a claim that operation-level verification is undesirable; it is a separate requirement that cannot be inferred from “actual persisted result” alone.

**Correction to Stage 5.6C.18B:** the earlier audit searched for `TaskManager.load()` call sites only under `src` and concluded none was found. That scope was incomplete. `App.tsx` constructs the app services and calls `taskManager.load(context)` inside `runTaskTrainingCommand` at startup. A production call site exists in the composition root. The call is not, by itself, proof that every consumer is gated until the load completes.

Option B is a recommendation for review under §11.6. The ADR retains its draft status. Section 8.6 explicitly records the Stage 4B decisions as reviewed and approved.

## 2. Current Architecture and Confirmed Facts

- `App.tsx` is the composition root per ADR §3.8. It creates `AppContextStore`, `TaskManager`, `TrainingController`, and the use cases.
- `App.tsx` startup effect runs `runTaskTrainingCommand('load-task-manager-snapshot', context => taskManager.load(context))`, then initializes ASR engines from the loaded direction.
- `TaskManager.load(context)` uses `TaskSnapshotRepository.read(context)`, publishes its settings projection, then publishes an AppContext task snapshot. It reads and publishes; it does not write SQLite.
- Generic reconciliation starts only when the queue sees a top-level return value `{status: 'unknown'}` or a thrown object whose `requiresReconciliation` flag is `true`.
- Recovery reads the latest normalized `appSettings` row. It receives a barrier/command/recovery generation token, not an operation type or expected old/new state.
- The barrier blocks later commands admitted through that same `TrainingCommandQueue`. It does not block an unrelated/external SQLite writer.
- Recovery never replays the originating business operation; it reads, generation-checks, publishes, and releases the barrier on success.

## 3. Generic Recovery Scope

The generic recovery trigger/search across production code finds:

1. **Cursor advance:** `TaskManager.advanceCursor()` can return `unknown`; `TrainingController.nextPhrase()` turns this into a `requiresReconciliation` error. Cursor persistence uses the appSettings transaction and may also throw `TaskCursorPersistenceOutcomeUnknownError` if cancellation compensation is uncertain.
2. **Settings/task snapshot writes:** `applyAppSettingsPayload()`, `persistTrainingReverseMode()`, and `saveAppSettingsToDb()` convert unknown `writeSettingsSnapshot()` outcomes to `SettingsSnapshotOutcomeUnknownError` (`requiresReconciliation`). `TaskManager.saveAs()` may return `{status:'unknown'}` from its queue callback, which the queue recognizes as a top-level unknown result.
3. **Generic queue contract:** any caller returning top-level `{status:'unknown'}` or throwing `requiresReconciliation` enters the same barrier, regardless of operation-specific semantics. Search found the concrete production triggers above.

Not in generic recovery:

- **Apply:** `ApplyTaskUseCase` consumes unknown inside the admitted callback and returns an ordinary `{status:'failed', kind:'unknown'}` result, per ADR §5.2.
- **Matched:** `persistMatchedOperationTransaction()` resolves `committed` or `not-committed`; SQL transaction error is returned as not-committed. `MatchedOperationUseCase` converts any `unknown` result to its own not-committed application result. The generic queue does not see unknown. This follows §8.6 for ordinary SQLite commit errors.
- **Startup load/reload:** `TaskManager.load()` and `loadAppSettingsFromDb()` are reads, not uncertain writes. A read error rejects the command but is not marked `requiresReconciliation`.
- **Memory-only app setting changes:** `setAppSettingValue()` does not persist in that command and does not return unknown.

## 4. Operation-by-Operation Analysis

| Operation | Persistence boundary and durable effects | Unknown handling / generic recovery | Relevant ADR and actual guarantee |
|---|---|---|---|
| `ApplyTaskUseCase` | `TaskManager.commitProjection()` writes one settings payload. If committed, use case publishes combined AppContext state; if unknown, candidate is not published. | Unknown is caught inside Apply and returned as failed; no generic barrier. | §5.2 explicitly excludes determining whether Apply COMMIT occurred. SQLite may physically contain B while AppContext remains A. COMPLIANT. |
| `TaskManager.advanceCursor` / manual Next | Settings row transaction writes projected cursor and settings. Cancellation after commit may attempt previous snapshot compensation. | Unknown result is rethrown by `TrainingController` as `requiresReconciliation`; compensation uncertainty has the same flag. | §§6, 6.1–6.3 require persistence-before-publication and reconciliation when cancellation leaves durable outcome uncertain. Recovery restores persisted task projection; it does not repeat cursor advance. State-level sufficient under recommended scope. |
| `SetTrainingDirectionUseCase` | `persistTrainingReverseMode()` writes full settings snapshot, then use case publishes direction and selected phrase. | `SettingsSnapshotOutcomeUnknownError` triggers generic barrier. | §7.1 requires persist then combined publication. Recovery restores persisted direction/task state. It does not replay direction change or speech effects. State-level sufficient for persistence state; speech lifecycle side effects remain separate. |
| `TaskManager.saveAs` via TaskEditor | Repository writes full settings projection; TaskManager publishes only if committed. | Returned `TaskResult` with status `unknown` exits the queue callback, and queue recognizes top-level unknown. | §§2.1(5), 4.2 and generic §§10.3–10.4 apply. Persisted task snapshot can be restored without repeating Save As. State-level sufficient; exact UI operation outcome is not separately proven. |
| `applyAppSettingsPayload` | Normalizes external payload, writes full settings row, then publishes settings memory on committed. | Unknown throws `SettingsSnapshotOutcomeUnknownError`; generic recovery. | §4.7 requires persistence before confirmed state. Recovery restores the latest snapshot; it cannot attribute row to this payload. State-level sufficient only for current app state. |
| `saveAppSettingsToDb` | Reads persisted task/direction fields, combines with ordinary in-memory settings, writes full appSettings row. | Unknown throws `SettingsSnapshotOutcomeUnknownError`; generic recovery. | §4/§10.4. Read-back restores latest settings row but does not prove save operation attribution. No business operation is replayed. |
| Matched operation | One SQLite transaction updates phrase statistics, inserts result/history, and replaces appSettings (cursor). | Transaction helper resolves only committed/not-committed; no generic unknown is surfaced in current implementation. | §8.2 and appended §8.6 specify transaction semantics and no matched-specific unknown recovery. Atomic rollback/commit result is the intended guarantee. If COMMIT callback classification is itself ambiguous in the platform API, implementation evidence/tests would be needed; this audit does not infer that from source alone. |
| Startup `TaskManager.load` | Read normalized persisted settings; publish repository/settings view and AppContext. No write. | Read error rejects startup command; no recovery barrier is established. | §5.5 requires startup load before training consumes snapshot. `App.tsx` provides the call site. |
| `loadAppSettingsFromDb` | Read latest settings and publish settings compatibility projection under queue context. | No write and no unknown write outcome. | Used by UI components; not itself reconciliation. |

## 5. Interpretation A — State-Level Recovery

Under Interpretation A, “actual persisted result” means the latest normalized snapshot visible in the authoritative persisted store is restored to the in-memory confirmed view. The recovery contract does not promise attribution of that state to the exact triggering command.

### ADR support

- §10.3 places recovery in the reconciliation process after an uncertain persistence outcome and requires the queue to wait until reconciliation is complete.
- §10.4 says recovery must not repeat business effects or restore stale state over a newer confirmed state. A read and publication does not repeat those effects.
- §4.2 defines AppContext as the single authoritative in-memory representation of successfully persisted task state.
- §5.2 expressly accepts a case where SQLite may physically hold Apply candidate B while AppContext remains A. It proves that the ADR does not require one universal operation-outcome policy.
- §8.2 and appended §8.6 specify a separate matched transaction policy.

### Guarantees needed for this interpretation

1. The recovered row is normalized and published as one coherent current-state projection.
2. Same-runtime conflicting commands stay blocked until read, stale checks, and publication complete.
3. Recovery itself does not replay the failed business operation.
4. A result read from an older recovery generation or older than a newer confirmed command generation is not published.
5. Operation-specific exceptions (Apply and matched) retain their own explicitly defined policies.

Current code provides 1–4 for writes routed through the queue, with the known exception that external DB writers are outside the barrier and generation scheme. It does not guarantee operation attribution; Interpretation A does not require it.

### Compatibility

Interpretation A is compatible with current queue/coordinator/repository boundaries and with all listed operation paths. It is compatible with the ADR when §10.3–10.4 are read as recovery of confirmed persisted state, not a promise to report the exact originating command's commit status.

## 6. Interpretation B — Operation-Level Verification

Under Interpretation B, recovery must classify the triggering operation as committed, not committed, or unresolved. A plain SELECT of the latest snapshot is not enough in all cases.

### ADR support and tensions

- “Recovering the confirmed result of an uncertain operation” in §10.2 and “establish which state is actually committed” in §10.3 can support this reading.
- §10.4's phrase “actual persisted result for operations covered by this protocol” also supports a stronger reading.
- However, no algorithm, operation input, candidate snapshot, comparison rule, or receipt is defined in §10.3–10.4. §5.2 explicitly says Apply does not require determining its commit result. The matched discussion says do not introduce matched-specific unknown reconciliation or durable receipt semantics.
- Therefore operation-level attribution cannot be treated as a universal obligation without clarifying the covered operation set and reconciling these exceptions.

Current recovery lacks operation-specific data and cannot implement this interpretation generally. It may be possible to compare expected old/new cursor values if those values were supplied, but they are not present in `ReconciliationToken`, reader callback, or coordinator. Equal-value/no-op cases remain ambiguous, and matched effects include tables not inspected by recovery. This is an architecture gap only if Interpretation B is formally required.

## 7. Recovery Barrier Guarantees

| Property requested | Classification | Evidence / limit |
|---|---|---|
| FIFO serialization of admitted queue commands | GUARANTEED | One pump runs at a time; it stops while the active barrier exists. |
| Blocking later commands | GUARANTEED | `pump()` exits when `activeBarrier` is set; release resumes pump. Applies to that runtime. |
| No concurrent TaskManager mutations through same runtime during recovery | GUARANTEED | Later queue entries cannot acquire an active context until barrier release. |
| Protection against stale recovery publication from older generation | GUARANTEED | Coordinator and settings publisher compare recovery generation; command generation is compared to latest confirmed generation. |
| Protection from external SQLite writers | NOT GUARANTEED | Barrier governs queue only; no DB lock/compare-and-swap spans read and publish. |
| Protection from DB change between SELECT and publication | NOT GUARANTEED | Generation counters represent queue-confirmed writes, not arbitrary DB writes. |
| Avoid repeating already committed business effects | GUARANTEED for recovery action itself | Recovery performs read and state publication only, not the originating business operation. It does not prove an external retry cannot repeat effects. |
| Cancel SQLite read work | NOT GUARANTEED | Settings reader ignores AbortSignal; cancellation is observed after await and suppresses publication. |
| Atomic settings/AppContext publication | PARTIALLY GUARANTEED | Both writes occur synchronously after coordinator acceptance; no rollback if the TaskManager callback unexpectedly throws after settings memory publication. |

## 8. Architecture Options A–C

| Option | ADR fit | Current implementation fit | Components / cost | Benefits | Risks and effect on accepted decisions |
|---|---|---|---|---|---|
| **A — Keep current architecture** | Fits state-level reading; leaves precise operation scope implicit. | Direct fit. | No component changes; only formal clarification needed eventually. | Smallest; preserves TaskManager/repository/queue/coordinator ownership and avoids new persistence mechanisms. | Does not supply operation attribution. ADR ambiguity remains unless documented/approved. External-writer race remains. |
| **B — Clarify generic recovery scope** | Best fit to current architecture and explicit Apply/matched exceptions. | Direct fit after an ADR clarification, no production change required for the definition. | Name eligible snapshot-backed operations; define state-level recovery and excluded policies. | Makes existing guarantees reviewable; avoids asserting proof the system does not provide; preserves no-receipt and queue decisions. | Operations outside the stated scope need explicit policy; requires formal ADR review/update. |
| **C — Universal operation-level recovery contract** | Potentially supported by a strong reading of §§10.2–10.4 but conflicts with explicit exceptions unless scoped/rewritten. | Not supported by current recovery token/callback; would require design and ADR change. | Would affect operation contracts and possibly TaskManager/repository/reconciliation data flow. | Stronger outcome certainty. | High implementation cost; not justified by current wording alone; may conflict with §5.2 and appended §8.6. No operationId/receipt design is proposed here. |

**Recommendation: Option B.** It clarifies what the current architecture already does and scopes state-level recovery to operations whose persisted task/settings snapshot is the durable confirmed state. It preserves Apply and matched as explicit distinct policies. It does not silently claim operation-level verification.

## 9. Startup Initialization Ownership

`App.tsx` is the composition root (§3.8). It constructs `AppContextStore` and `TaskManager`, then in an effect calls `runTaskTrainingCommand('load-task-manager-snapshot', context => taskManager.load(context))` before initializing ASR engines from the resulting direction. This is the production call site missed by the 18B search limited to `src`.

`TaskManager.load()` reads/normalizes through `TaskSnapshotRepository` under an active queue context, publishes settings projection, then publishes AppContext. This implements the load-and-publish step described by §5.5. The full ordering requirement (“before training commands consume them”) is not proven for all consumers by the effect call alone. Startup initialization is distinct from recovery after an uncertain write while application state may already be published.

The trainer's `SpeechTrainerPhrase` effect also calls `loadAppSettingsFromDb()` before loading phrase rows and activating the current task item. That is a legacy settings compatibility read path, not the `TaskManager.load()` owner and not generic recovery. Its interaction/order with the root startup load is serialized through the shared runtime for command calls, but it does not replace the AppContext startup publication guarantee.

**Status:** ownership is `App.tsx` composition root; a startup load call exists. The effect awaits the root load before ASR initialization, but this audit did not prove that every child consumer or training command is gated on that promise because the load is started from a React effect and no shared readiness gate was found. The invocation is evidence that §5.5 is implemented in part; end-to-end ordering is **NOT PROVEN** from the inspected call site alone. No need to use startup load as a recovery substitute.

## 10. ADR Authority and Structural Issues

- ADR header says `Status: Reconstructed draft — pending review and approval`. The repository document is not self-described as an approved final ADR. Architectural conclusions here are conformance to the current text, not proof of organizational approval.
- Main §8 contains §§8.1–8.4. No §8.5 heading exists.
- §8.6 follows §11.6 and precedes the only `**End of ADR**` marker. It explicitly records the Stage 4B approval of the matched-operation decisions.
- The text in §10.3–10.4 is broad, but does not define per-operation verification inputs or outcome categories. §5.2 expressly excludes Apply outcome determination; matched §8.6 says no matched-specific unknown-outcome reconciliation. These differences require formal clarification if the ADR is to state one generic recovery guarantee.
- Under §11.6, an audit cannot silently redefine decisions. Option B should be reviewed and recorded by the ADR owner before the wording is treated as authoritative clarification.

## 11. Architecture Decision Matrix

| Decision question | Recommended answer | Basis |
|---|---|---|
| Does generic recovery promise latest state restoration or exact command attribution? | State-level latest persisted snapshot restoration for named eligible operations. | Current recovery contract and implementation; §10.4 does not specify attribution algorithm. |
| Must Apply outcome be determined by generic recovery? | No. | Explicit §5.2 exception. |
| Does an ordinary SQLite COMMIT error for matched require generic recovery? | No. | §8.6 treats the operation as uncommitted and calls for a rollback attempt if the transaction remains active. |
| Does recovery repeat business effects? | No; it reads and publishes state only. | Current coordinator/settings path. |
| Does same-queue barrier protect from later queue commands? | Yes, until successful publication/release. | `TrainingCommandQueue` pump/barrier implementation. |
| Does barrier protect from external DB writers? | No. | No shared DB lock/CAS; barrier scope is runtime queue. |
| Is TaskManager startup initialization wired? | A production call exists; complete consumer gating is not proven. | `App.tsx` effect invokes and awaits the queue-wrapped load before ASR init, but no shared readiness gate was found. |
| Is a new persistence mechanism, operation ID, or receipt warranted by this stage? | No. | Explicit scope constraints; no such design needed to define state-level scope. |

## 12. Recommended Architecture

Adopt Option B as the architecture interpretation for the next ADR review:

1. Generic recovery is a **state restoration protocol**, not a generic operation-result receipt/proof protocol.
2. It applies to uncertain operations whose confirmed state is fully represented in the persisted settings/task snapshot and whose recovery can safely adopt that state without replaying business effects: cursor/settings snapshot writes, direction writes, and Save As/task snapshot writes routed through the generic queue.
3. The queue barrier prevents same-runtime later commands from racing until state publication succeeds; it does not claim to serialize external database writers.
4. Apply retains §5.2's separate “application failure, keep old AppContext state” policy, even if SQLite physically holds B.
5. Matched retains its transaction-specific policy under §§8.2 and 8.6.
6. Startup uses the existing `App.tsx` → queue context → `TaskManager.load()` path and remains separate from live recovery.

This recommendation does not authorize changes. If formal review instead chooses operation-level verification, that decision must define covered operations and required evidence, then explicitly revise ADR contracts before implementation. No particular mechanism is designed here.

## 13. Required ADR Clarifications

For formal review, clarify §§10.2–10.4 to state:

- whether “confirmed result” means current persisted state or attribution to the triggering operation;
- which operations are “covered by this protocol” and which retain special policy (at minimum Apply and matched);
- that generic recovery does not replay business effects and publishes a latest persisted snapshot under the queue barrier;
- that the barrier covers only operations routed through the same TrainingCommandQueue, not external DB writers;
- whether recovery is allowed to complete state restoration without determining the caller's exact committed/not-committed result.

The numbering gap at §8.5 does not change the scope of §8.6.

## 14. Open Questions

1. Does the ADR owner accept state-level interpretation for all generic triggers listed in §3, especially Save As and `applyAppSettingsPayload`?
2. Was the numbering gap at §8.5 intentional?
3. Does application deployment support any `appSettings` writer outside `TrainingCommandQueue`? If yes, should that remain an explicitly accepted limitation?
4. Is operation-level outcome information needed by UI/callers, beyond safe restoration of shared current state? Current retry/reconciliation API returns only completion/failure and diagnostics, not the originating command's commit classification.
5. Should the failure/cancellation behavior of the native SQLite APIs for matched transactions be characterized with existing tests, given that the helper maps transaction error callback to `not-committed`?

## 15. Recommended Next Stage

Conduct a short ADR review focused on §§10.2–10.4 and their interaction with §8.6. Record the decision on state-level versus operation-level semantics and list the operations in scope. If Option B is approved, update the ADR in a separately authorized stage; no production changes are indicated by this audit. If Option C is selected, first define a new operation-level contract and assess its effect on §5.2 and matched transaction policy before implementation planning.

### Investigated files

- `ArchitectureDecisionRecord.md` — §§2.1, 3.8, 4.2, 5.2, 5.5, 6, 7.1, 8.2/8.4, 10.1–10.4, 11.6, and appended §8.6.
- `App.tsx` — service composition and startup TaskManager load call.
- `src/application/TrainingCommandQueue.ts` — unknown/error trigger, barrier and FIFO pump.
- `src/application/TrainingReconciliationCoordinator.ts` — read, generations, publication, cancellation/retry, release.
- `src/db/settings.ts` — SQLite snapshot write/read paths and unknown-outcome classification.
- `src/db/speechDb.ts` — atomic matched transaction result handling.
- `src/application/TaskManager.ts` and `TaskSnapshotRepository.ts` — load/mutation/persistence boundaries.
- `src/application/TrainingController.ts` — cursor unknown routing.
- `src/application/SetTrainingDirectionUseCase.ts` — direction persistence/publication.
- `src/application/ApplyTaskUseCase.ts` — Apply exception policy.
- `src/application/MatchedOperationUseCase.ts` — matched result handling.
- `src/application/AppContext.ts` — shared state publication.
- `src/components/TaskEditor.tsx`, `SpeechTrainerPhrase.tsx`, `Settings.tsx`, `Score.tsx`, `BarChart.tsx`, and `src/debug/debugCommands.ts` — production queue/reload/save call sites.
- Prior audits `Stage5_6C_18A_RecoveryPersistenceContractAudit.md` and `Stage5_6C_18B_RecoveryADRConformanceAudit.md`.
