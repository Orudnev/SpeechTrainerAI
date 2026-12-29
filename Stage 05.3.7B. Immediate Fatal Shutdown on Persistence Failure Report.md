# Stage 05.3.7B. Immediate Fatal Shutdown on Persistence Failure Report

## Baseline and authority

The working tree in D:\LocalProjects\GIT\SpeechTrainerAI-0537A was clean. Branch `stage-05-3-7a-sqlite-promise-contract` and its GitHub counterpart both pointed to `32c26cc6f83f1435931568f12d20f7f4f603d708`.

Checked GitHub master at `f79a1cb725930764b2d723fe4ede5aadf9fd544a` for ArchitectureDecisionRecord.md and RefactoringCompletionStrategy.md. The strategy is absent on the requested branch. Master explicitly authorizes the temporary exception to ADR section 12. Compared PersistenceCoordinator.ts, TrainingCommandQueue.ts, settings.ts, useStartup.ts and App.tsx against master. Only TrainingCommandQueue.ts was identical across these two revisions. Used the requested branch for implementation and tests. No master changes were merged.

## Failure behavior and changed files

- `src/application/PersistenceCoordinator.ts` previously retried a confirmed non-commit twice by default with a 250 ms delay between attempts. Unknown outcomes and rejected writes already stopped the queue. Removed the retry options, loop and timer. A committed write alone advances the FIFO. A confirmed non-commit now produces `not-committed` instead of `retry-exhausted`. Unknown, thrown, rejected, invalid and unsupported results enter `unknown-outcome`. All failure paths stop after exactly one write.
- The coordinator freezes fatal state, rejects active and pending receipts, and rejects future admissions synchronously. It invokes the existing runtime callback even if logging throws. Payload capture, publication and separate durable completion are unchanged. An immediate failure can reject the still-active Apply command before its post-publication action starts. The published snapshot remains in AppContext.
- The existing console.error channel records sequence, fatal kind, attempts, timestamp and a sanitized cause. Known safe messages, transaction kinds or numeric codes may be logged. Arbitrary messages and objects are redacted to a type. The original error or reason remains in fatal state. No payload is passed to the logger.
- `App.tsx` only moves the settings warning inside the existing readiness guard so fatal failures cannot be logged again with their raw cause. No changes to rendering, navigation or exit behavior.
- Five changed test files appear in the table below. This report is the only added file.

## Verification

Targeted Jest run with --runInBand --silent --runTestsByPath passed all 139 tests across nine suites. Paths are relative to __tests__/.

| Suite | Changed | Passed | Coverage |
| --- | --- | ---: | --- |
| persistenceCoordinator.test.ts | Yes | 29 | FIFO, immutable payload, one write per failure, no subsequent write, receipt rejection, future admission, notification, diagnostics, redaction and throwing logger |
| taskPersistenceIntegration.test.ts | Yes | 4 | Apply failure before command release, published snapshot preserved, no recovery or later direction change |
| speechDbMatchedTransaction.test.ts | Yes | 22 | One write and one transaction for each rollback location, COMMIT failure, no repeated publication |
| speechDbStartupMigrationFailure.test.ts | Yes | 1 | Removed obsolete options and verified startup failure |
| App.navigationLifecycle.test.tsx | Yes | 12 | Post-startup failure, critical screen, exit button and settings logging |
| trainingCommandQueue.test.ts | No | 11 | Command ordering and barrier regression |
| TrainingCommandQueueFatal.test.ts | No | 2 | Fatal command handling |
| startup.test.tsx | No | 25 | Startup lifecycle |
| speechDbSettingsSnapshotTransaction.test.ts | No | 33 | Settings transaction regression |

Two initial assertions assumed a command would release before the failed write. The final cases cover both timings. The UI test waits for the main route, fails the App repository write after command release and verifies that the runtime subscription in useStartup replaces navigation with Critical application error. Close application calls BackHandler.exitApp once. The test uses React Test Renderer, a mocked storage writer and a mocked exit handler. No device shutdown or live database was exercised.

| Check | Result |
| --- | --- |
| :app:testDebugUnitTest --rerun | Passed, 101 tests in 16 suites |
| :app:assembleDebug | BUILD SUCCESSFUL, UP-TO-DATE |
| git diff --check | Passed |

## Scope and limitations

Strategy A remains temporary. Unsaved published state may be lost at shutdown. No recovery, retry, rollback of published state, outcome probing or new queue was introduced. Production changes are limited to coordinator failure handling and suppression of the duplicate fatal warning. SQLite schema, migrations, transactions, adapter classification, command ownership, business logic, scheduling, ASR/TTS, ADR and user data are unchanged.

Gradle reported deprecated features incompatible with Gradle 9. Full Jest and TypeScript baseline checks were outside this stage and were not run. No commit or push was performed.
