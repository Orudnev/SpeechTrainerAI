# Refactoring Completion Strategy — SQLite Persistence

**Status:** Approved temporary delivery directive (2026-12-29)  
**Scope:** Remaining work required to complete the current SpeechTrainerAI refactoring  
**Authority:** User-approved interim decision. This document limits the scope and failure-handling work for refactoring completion; it does not replace the long-term target architecture recorded in `ArchitectureDecisionRecord.md`.

## 1. Purpose

The immediate project goal is to finish the current refactoring and obtain a working SpeechTrainerAI application that can be launched and used in real operation for a period of time.

The current refactoring is not required to prove SQLite persistence resilience against every hypothetical driver, bridge, transaction, or storage failure. Further hardening is deferred unless real operational evidence demonstrates that it is necessary.

**The completion criterion is a usable application with clear fail-stop behavior, not exhaustive proof of persistence fault tolerance.**

## 2. Required behavior on a persistence failure

When an SQLite persistence operation reports an error:

1. Record the error and available diagnostic context in the application logs.
2. Display a clear critical-error message to the user.
3. Stop normal application operation and enter the existing fatal-shutdown path.
4. Do not accept further business/training commands or continue using potentially inconsistent runtime/database state.

The application must fail closed. It must not silently treat a failed write as successful or continue training after a persistence failure.

## 3. Explicitly deferred work

For the purpose of completing the current refactoring, do not expand the scope to implement or investigate additional persistence resilience mechanisms, including:

- additional retry policies or retry orchestration;
- generic recovery/reconciliation for persistence failures;
- exhaustive classification of hypothetical transaction/bridge/driver outcomes;
- driver forks, native transaction-state inspection, or replacement SQLite adapters;
- additional fault-injection campaigns aimed solely at hypothetical failures that have not occurred in operation.

This deferral does not prohibit the focused checks needed to verify that the required logging, user-visible error, and fatal-shutdown behavior works.

## 4. When persistence hardening may resume

Resume work on SQLite persistence reliability only if real application operation produces evidence of a persistence problem that cannot be handled adequately by the fail-stop behavior above.

Any resumed work must be based on the observed failure, its logs, and its actual impact. Do not reopen the deferred research program pre-emptively.

## 5. Relationship to the Architecture Decision Record

This is an interim refactoring-completion directive, not a replacement for the long-term architecture.

- `ArchitectureDecisionRecord.md` remains the authoritative record of accepted long-term architecture.
- ADR §12 describes the target AppContext-first publication and asynchronous persistence architecture, including its intended bounded retry/fatal semantics.
- For the remaining refactoring-completion work, this document authorizes the narrower operational policy in §§2–3: persistence failure is logged, reported to the user, and causes fatal shutdown; additional retry/recovery hardening is deferred.
- This temporary scope restriction does not silently rewrite the ADR or declare its long-term target superseded.
- Any future decision to make this interim policy permanent or to change the long-term architecture requires explicit review and an ADR update.

## 6. Completion criteria

The current refactoring may be considered complete when:

- the application builds and launches in the supported target environment;
- the agreed core application workflows are usable;
- a persistence failure is logged with useful diagnostic information;
- the user receives a critical-error message;
- the application stops normal operation through its fatal-shutdown path;
- no further persistence-hardening work remains as a blocker solely because hypothetical failure modes have not been exhaustively investigated.

---

**End of document**
