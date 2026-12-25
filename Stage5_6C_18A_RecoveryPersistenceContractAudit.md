> **Historical implementation/contract audit — Stage 04 supersedes its old publication-order conclusions.** This document records analysis of the pre-Stage04 ADR/code. Preserve factual transaction, driver, queue, and recovery observations as historical evidence, but do not use its pre-Stage04 normative conclusions. Current target: publish the runtime transition atomically to AppContext first, enqueue an immutable payload in PersistenceCoordinator, retry the same payload in FIFO without rerunning business effects, and enter fatal shutdown only after bounded retries are exhausted. Ordinary durable-write retries are not TrainingReconciliationCoordinator's responsibility. See `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`. Current production conformance remains unverified until separately implemented and audited.

---

# Stage 5.6C.18A — Recovery Persistence Contract Audit

## 1. Executive Summary

Recovery is reconciliation after a command reports an unknown persistence outcome or throws an error marked `requiresReconciliation`. `TrainingCommandQueue` establishes a barrier and delegates to `TrainingReconciliationCoordinator`. While that barrier is active, recovery reads the latest `appSettings` row directly and publishes the normalized snapshot through the settings store and the registered `TaskManager` callback.

The recovery path has no active `CommandContext`. This is deliberate in the current implementation: the queue cannot admit another command while the recovery barrier is active, and the recovery reader runs outside the FIFO. `CommandContext` instances are created only inside the queue pump and accepted only while present in its private active-context set.

There is a contract discrepancy requiring an explicit architecture decision. Recovery currently performs **read → publication**, not **persistence → publication**. It publishes a snapshot read from persistence, which can confirm an earlier write whose outcome was unknown; it does not itself write that snapshot before publication. Normal `TaskManager` mutations do persist before publication. `TaskManager.load()` reads persistence and publishes it, and its active command context does not cause a new persistence write either. No production call site for `TaskManager.load()` was found under `src`.

No option A–D can be recommended as an implementation without clarifying what the persistence-before-publication contract requires of recovery. A is blocked by the queue barrier and context ownership. B needs a new context-free write seam or changes to the existing repository contract and risks a second snapshot mutation path. C is semantically a load, not a persistence write, and has no in-tree caller. D only postpones the same context problem and can leave the barrier active indefinitely. Recommended minimal disposition: retain current contracts and barrier behavior; do not introduce a recovery write or publish a new recovery state under a newly invented exception. Resolve whether confirmation of an already persisted snapshot satisfies the contract, and identify the intended startup owner/call site, before proposing implementation. This audit is not implementation authorization.

## 2. Current Recovery Architecture

### Initiation

`src/application/TrainingCommandQueue.ts` runs one admitted command at a time. After execution:

- A result with `status: 'unknown'` establishes a reconciliation barrier.
- A thrown error with `requiresReconciliation === true` establishes a reconciliation barrier.
- A normal committed/not-committed result does not trigger recovery.

`establishBarrier()` immediately calls `coordinator.notify()`. The coordinator begins recovery without waiting for an application command. Pending queue entries remain blocked while `activeBarrier` exists.

### Participants

1. `TrainingCommandQueue`: owns command admission, active contexts, the barrier, and its private release closure.
2. `TrainingReconciliationCoordinator`: owns recovery generations, cancellation, diagnostics, stale-result checks, and retry.
3. `src/db/settings.ts`: provides the recovery reader and publisher callbacks to the runtime; reads normalized settings from SQLite.
4. `publishRecoveredSnapshot()` in `settings.ts`: publishes settings memory and calls the registered task recovery publisher.
5. `TaskManager`: registers that publisher in its constructor; computes selected phrase and publishes to `AppContextStore`.
6. `AppContextStore`: notifies subscribers of the new confirmed task snapshot.

### Snapshot formation

The recovery snapshot is read by `readPersistedSettingsSnapshot()` from the latest `appSettings` row, parsed, and normalized by `settingsObjectFromPayload()` / `normalizeSettingsObject()`. The callback returns this full normalized settings object. It is not formed by `TaskManager`, and it is not merged with the current `AppContextStore` snapshot.

### Startup path and evidence boundary

`TaskManager.load(context)` calls `TaskSnapshotRepository.read(context)`, then `repository.publish(...)`, then `AppContextStore.publishTaskSnapshot(...)`. `TaskSnapshotRepository.read()` delegates to `readTaskSettingsSnapshot(context)`; `publish()` validates the active context through the settings adapter. This is read-then-publication, not a DB write.

Search of `src` found the method and `TaskManager` type references, but no call to `.load(...)`, constructor site, or startup bootstrap. Therefore the concrete startup owner and invocation cannot be confirmed from the current source tree. It may be outside `src`, test-only, or absent; that remains an open question.

## 3. Recovery Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    participant Caller as Command caller
    participant Queue as TrainingCommandQueue
    participant Coordinator as TrainingReconciliationCoordinator
    participant DB as SQLite appSettings
    participant Settings as settings.ts publisher
    participant TM as TaskManager recovery callback
    participant App as AppContextStore / subscribers

    Caller->>Queue: run(command, execute, optional signal)
    Queue->>Queue: create branded context inside pump; mark active
    Queue->>Caller: execute(context)
    Caller-->>Queue: status unknown OR throw requiresReconciliation
    Queue->>Queue: establishBarrier(); queued commands blocked
    Queue->>Coordinator: notify(barrier)
    Coordinator->>Coordinator: allocate recoveryGeneration + AbortController
    Coordinator-)Settings: readPersistedSnapshot(token, signal)
    Settings-)DB: init DB, SELECT latest appSettings row
    DB-->>Settings: persisted JSON (or no row)
    Settings-->>Coordinator: parse + normalize snapshot
    Note over Coordinator,Settings: Async boundary; signal is passed but reader does not inspect it
    Coordinator->>Coordinator: check aborted, generation, stale command generation
    Coordinator->>Settings: publishRecoveredSnapshot(snapshot, token)
    Settings->>Settings: update in-memory AppSettings; advance generations
    Settings->>TM: registered recovery publisher(taskList, selectedTask, generation, direction)
    TM->>TM: resolve phrase selection
    TM->>App: publishTaskSnapshot(...)
    App-->>App: notify listeners synchronously
    Settings-->>Coordinator: true / false (stale)
    Coordinator->>Queue: releaseBarrier(id) on success
    Queue-->>Queue: pump next queued command

    opt cancellation or retry
        Caller->>Coordinator: cancelActiveRecovery() or retryPendingReconciliation()
        Coordinator->>Coordinator: abort read / permit newer generation
        Note over Coordinator: No rollback or persistence write is performed
    end
```

Potential failure points: DB initialization/open/select or JSON normalization; cancellation while the read is pending; generation/staleness rejection; synchronous publisher callback; listener exceptions are caught inside `AppContextStore`. A thrown read/publish failure marks recovery failed and retains the barrier. A stale/false publication marks it superseded and also retains the barrier. The barrier is released only after successful publication.

## 4. Persistence and Publication Boundaries

### Normal task mutation

The normal mutation path is `TaskManager` → `TaskSnapshotRepository.persist(...)` → `persistTaskSettingsSnapshot()` → `saveTaskSettingsProjectionToDb()` → `writeSettingsSnapshot()` transaction. Only after a committed outcome does `TaskManager` call `repository.publish(...)` and publish the shared `AppContextStore` snapshot. The persistence helper checks active context and reports `committed`, `not-committed`, or `unknown`.

### Recovery

Recovery uses a different existing boundary: a direct persisted snapshot read followed by the settings recovery publisher. It does not call `TaskSnapshotRepository`, `TaskManager.load()`, `persistTaskSettingsSnapshot()`, or `writeSettingsSnapshot()`. Thus:

- The value being published has already been read from SQLite.
- Recovery does not prove that its source row was written by the failed command versus an older or competing persisted state; it only reads the latest row.
- Recovery does not perform a fresh persistence transaction before publication.
- A failure between read and publication leaves durable state as read, while in-memory state remains at its previous value; the barrier remains active.
- A successful settings publication invokes the `TaskManager` callback synchronously, which then publishes to `AppContextStore`. There is no `await` between these in-memory publication steps.

`TaskManager.load()` also reads then publishes. The fact it takes an active command context enforces queue ownership, but does not turn load into persistence. If the stated contract means every published snapshot must be freshly written immediately before publication, neither recovery nor load currently meets that literal rule. If it means no unpersisted candidate may be published and reading the persisted source is confirmation, both read-based paths can be consistent. This semantic distinction must be resolved.

## 5. Failure and Cancellation Analysis

| Scenario | Current behavior | Consequence |
|---|---|---|
| Recovery cancelled before persistence | There is no recovery persistence operation. `cancelActiveRecovery()` aborts the signal, removes the in-flight entry, and marks diagnostics cancelled. On read return, the coordinator checks `signal.aborted` before publication. | No recovery publication; barrier remains active; explicit retry can start a newer generation. The queue remains blocked. |
| Recovery cancelled after persistence but before publication | Not reachable in current recovery code because recovery performs no persistence. If external/other persistence changes the row in the interval, recovery may publish whichever snapshot its earlier read returned, subject to generation checks. | Possible durable/in-memory divergence until a later reconciliation; current code does not compensate or reread at the publication boundary. |
| Persistence fails | Recovery performs no write, so this scenario is not a recovery branch. A read/init/select failure is caught as recovery failure. For the original command, `unknown` or `requiresReconciliation` starts recovery. | Diagnostic becomes failed; barrier stays active; queue does not progress. Retry is available. No snapshot is published by the failed read. |
| Recovery is repeated after partial completion | A successful recovery is idempotently ignored for the same barrier. Failed/cancelled attempts can be retried. Cancellation removes the in-flight entry while old async read may continue; generation checks prevent a stale old read from publishing. | Multiple read operations may overlap after cancellation/retry. Latest generation wins; no durable write/rollback is involved. `pendingBarrier` is cleared only after successful publish. |
| Recovery overlaps another TaskManager operation | Queue barrier prevents a new queued command from becoming active while recovery is running. An already executing command has ended before barrier establishment. External DB writers not routed through this queue are not excluded by this mechanism. | No internal queue race for normal TaskManager operations; external persistence mutation can race the recovery read/publication because there is no DB-level coordination here. |
| Recovery runs after source snapshot changed | Recovery reads the latest row at read time. `publishRecoveredSnapshot()` rejects if `token.commandGeneration < latestConfirmedCommandGeneration` or recovery generation is older; coordinator also verifies generation. A newer DB-only external change after read is not detected. | In-memory state can reflect a stale read if persistence changes after SELECT and before publish outside queue ownership. If a newer command publication happened, generation checks reject. |

Command cancellation is distinct from recovery cancellation. Queue `run()` only cancels a command while it is pending; once active, the `signal` is not used by the pump to interrupt the command. Cursor persistence has its own cancellation and compensation behavior, but generic recovery does not.

## 6. Retry and Concurrency Analysis

- `notify()` starts recovery once per barrier and ignores duplicate notification while in-flight or after success.
- `retryPending()` returns an existing promise while a current attempt is in flight; otherwise it starts a new generation for the pending barrier.
- `cancelActiveRecovery()` aborts each read and removes it from `inFlight`, allowing immediate explicit retry even if the old read has not settled.
- The reader receives `AbortSignal` but current `settings.ts` callback ignores it. Cancellation is cooperative only at the coordinator check after the awaited read. It cannot stop SQLite initialization/select in current code.
- Each recovery start increments a coordinator-wide generation. `settings.ts` records the generation before asynchronous DB read so an older recovery result can be rejected after a newer attempt begins.
- Queue serialization protects operations admitted through the same runtime while the barrier is active. It does not serialize arbitrary code that writes `appSettings` outside that runtime.
- There are no recovery durable receipts, operation IDs, or dedicated DB records. Retry is a fresh read and publication attempt, not replay of a recorded write.

## 7. Architecture Options A–D

### A — Recovery through existing CommandContext

**Architecture fit:** Poor under the current queue contract. Only the queue pump creates a context and its assertion is backed by a private `WeakSet`. Recovery runs while the barrier blocks the pump. Recovery cannot create a valid context itself.

**Required changes:** Either defer recovery until a queue command can be admitted (which implies releasing/altering the barrier first), or change queue ownership/context semantics. No existing API supplies a context to the coordinator.

**Risks and contract effects:** Creating a forged context fails active-context validation. Re-entering `run()` behind the active barrier deadlocks progress. Releasing the barrier before persistence/publication allows queued commands to race recovery and weakens current reconciliation guarantees. Extending queue context ownership would change the queue architecture, explicitly out of scope.

**Cancellation/retry/races:** Existing generation checks remain useful for reads, but any context-based write would need to hold the active queue slot and preserve cancellation semantics. Retry under barrier still cannot obtain a context.

**Conclusion:** Not available without changing queue/barrier contracts.

### B — Specialized persistence operation at TaskManager / TaskSnapshotRepository boundary

**Architecture fit:** The ownership boundary is conceptually close, but current repository persistence methods all require active `CommandContext`; `TaskManager` mutation methods likewise require one. A context-free operation is not present.

**Required changes:** Add or repurpose a persistence seam callable by recovery, and define which snapshot is written and which settings fields are preserved. Route the resulting confirmed value back through existing TaskManager publication ownership without bypassing it.

**Risks and contract effects:** A standalone recovery writer could become a second independent snapshot mutation path alongside queue-command persistence. Reusing current methods is impossible without a valid context. Passing a made-up context violates validation. Writing the snapshot just read is a new DB transaction and may overwrite changes made after the read; without new synchronization (prohibited), a read/write race remains. Adding context-free repository API changes the boundary contract.

**Persistence-before-publication:** A new successful write could establish a literal write-before-publication order, but only if its authority, input freshness, and failure/unknown outcomes are defined. It does not currently fit the existing ownership contract.

**Cancellation/retry/races:** Cancellation after commit but before publish creates the exact durable/in-memory split requiring recovery/retry semantics. Repeating a whole-settings write is not guaranteed harmless if intervening settings changed. Concurrent TaskManager operation is blocked by barrier; external writers are not.

**Conclusion:** Technically conceivable, but not justified as minimal and risks a second mutation path; requires contract changes.

### C — Route recovery through Startup `TaskManager.load()`

**Architecture fit:** `load(context)` uses the normal repository read and publication boundary with a valid context. However, it does not persist and needs a context. No `load()` startup call site was found in `src`.

**Required changes:** Establish who invokes startup load and how it obtains a queued active context. Recovery cannot call `load()` during the barrier without that context. Calling `load()` after barrier release changes ordering and opens a race. Calling it with an existing application command context is not possible after that command has left its FIFO slot.

**Semantics:** Startup loading is appropriate before a shared snapshot exists. Recovery occurs after the app has a potentially published snapshot and after a persistence outcome became uncertain. Re-running load can publish state during an active UI session and reset phrase selection to the load defaults; it may also overwrite in-memory state from the latest DB row. This is not equivalent to reconciling an unknown write unless that behavior is explicitly accepted.

**Cancellation/retry/races:** A queued load can be delayed behind the barrier; releasing the barrier to run it can admit other work first. Retry is another read. Context expiration across async boundaries is guarded at publication and may reject.

**Conclusion:** Not a direct fix for recovery’s persistence question; startup call site/semantics remain unverified.

### D — Defer recovery until a context is available

**Architecture fit:** No existing mechanism signals or provides a context to a pending recovery. All contexts are created by the pump, which is blocked by the recovery barrier.

**Required changes:** At minimum, change barrier scheduling or introduce a way to grant a context to recovery. Both alter current queue ownership behavior. A UI or lifecycle trigger alone does not create an active `CommandContext`.

**Risks and contract effects:** Barrier can remain active indefinitely, keeping queued user operations blocked and leaving UI/in-memory state unreconciled. If barrier is released to allow context creation, recovery is no longer the gate that prevents subsequent operations from racing. UI can continue displaying prior snapshot while persisted state is uncertain.

**Cancellation/retry/races:** Delays extend divergence; repeated triggers may cause duplicate attempts unless current generation/idempotency policy is retained. Retry does not solve lack of context while barrier remains.

**Conclusion:** Deferral postpones rather than resolves the contract conflict.

## 8. Comparison Matrix

| Option | Fits current contracts | Fresh persistence before publish | Main risk | Cancellation/retry | Assessment |
|---|---|---|---|---|---|
| A. Existing CommandContext | No; queue barrier blocks context creation | Could, only after queue contract change | Deadlock or barrier weakening | Retry cannot acquire context | Not currently admissible |
| B. Specialized persistence | No existing context-free repository operation | Possible with new seam | Second snapshot writer; stale overwrite | Commit/publication split on cancellation | Requires architectural decision/change |
| C. Startup load | Load is existing API but needs active context; no call site found | No, load only reads | Startup semantics applied to live published state | Repeat reads; queue/barrier conflict | Does not address literal write requirement |
| D. Defer | No context delivery mechanism | Not by itself | Indefinite barrier and stale UI | Delays or repeats same blocked attempt | Not a resolution |

## 9. Recommended Minimal Approach

Do not change production code or ADR in this stage. Keep the current coordinator, barrier, and active-context checks intact.

Before implementation, resolve one contract question: **Does persistence-before-publication require a new successful write for every publication, or does publication of a snapshot read from the authoritative persisted store count as confirmation of prior persistence?** Current startup `TaskManager.load()` and recovery both use read-then-publish, while ordinary mutations use write-then-publish.

If a fresh write is mandatory, none of A–D is compatible with the current boundaries as implemented. A future proposal must explicitly change/extend an ownership contract and explain how it avoids a second independent snapshot write path and stale overwrite; it cannot be treated as a local implementation detail. If persisted-source confirmation is sufficient, recovery’s existing read-before-publication shape may be valid, but that conclusion must be recorded by the architecture owner and tested. Neither interpretation authorizes implementation under this audit.

## 10. Required Tests

1. Unknown persistence outcome establishes one barrier, reads persisted snapshot, and publishes only after a successful read.
2. `requiresReconciliation` error follows the same recovery path; ordinary errors do not.
3. Recovery reader failure leaves the barrier active and does not publish; retry starts a newer generation and can release the barrier on success.
4. Cancellation before read completion prevents publication; old read completion after retry is rejected as superseded.
5. Generation checks reject a read older than a subsequently confirmed command snapshot.
6. Stale `publishRecoveredSnapshot()` result does not release barrier and records superseded diagnostics.
7. Successful recovery updates both settings compatibility projection and `AppContextStore` snapshot in order, then releases barrier and pumps queued work.
8. No persistence write is issued by current recovery; if contract decision instead requires fresh write, add tests for commit-before-publication, not-committed, unknown outcome, cancellation at commit boundary, and stale source snapshot.
9. Queue barrier prevents a normal `TaskManager` command from executing concurrently with recovery; explicitly characterize writes outside the runtime if those are supported.
10. Startup `TaskManager.load()` test confirms its actual call owner, active context requirement, and behavior when an `AppContextStore` snapshot already exists.
11. Recovery retry after cancellation/failure does not publish an older generation and does not release a different barrier.
12. Subscriber exceptions do not reverse successful in-memory publication or prevent barrier release.

## 11. Open Questions and Architectural Risks

1. What is the authoritative definition of persistence-before-publication for recovery and startup reads: fresh write, or confirmation from persisted source?
2. Where is `TaskManager` constructed and `load()` invoked at application startup? No production call site was found under `src`.
3. Is `appSettings` writable anywhere outside `TrainingCommandQueue`? If so, the current barrier cannot exclude external snapshot changes between recovery read and publication.
4. Should recovery cancellation be expected to abort SQLite work? Current reader ignores `AbortSignal`; cancellation only suppresses publication after await.
5. `publishRecoveredSnapshot()` updates settings memory before calling the task publisher. If that publisher were to throw, recovery would fail with settings memory changed and AppContext potentially unchanged. Current registered `TaskManager` publisher has no expected throwing branch, but this partial publication boundary is not transactionally rolled back.
6. Literal write-before-publication for recovery introduces a new cancellation window after DB commit and before in-memory publication. Existing recovery has no compensation contract for this window.
7. Rewriting a whole settings snapshot during recovery could overwrite newer external values because the current design provides no recovery write serialization or compare-and-swap.

## Investigated Files

- `src/application/TrainingCommandQueue.ts`
- `src/application/TrainingReconciliationCoordinator.ts`
- `src/application/TaskManager.ts`
- `src/application/TaskSnapshotRepository.ts`
- `src/application/AppContext.ts`
- `src/db/settings.ts`
- `src/application/TrainingController.ts` (selection resolution)
- Search across `src` for `TaskManager`, `.load()`, recovery retry/cancel entry points, and runtime construction.
