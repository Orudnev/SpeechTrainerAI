# Stage 5.6C.19B.5 — Android lifecycle hardening

Status: isolated Android spike only; no production integration authorized.

## Scope decision

iOS implementation and iOS CI are out of scope. The earlier Objective-C draft sources were removed. This stage continues only with the Android NDK-backed driver and its React Native JS bridge.

## CI baseline

Workflow run [50831523594](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50831523594) completed successfully:
- Node transaction harness: 16 tests passed.
- Java executor smoke tests: 7 passed.
- Android NDK driver build completed.
- React Native Android debug APK assembled against the isolated fork.
- APK inspection confirmed native driver libraries for both supported ABIs were packaged.

This verifies compilation and packaging, not runtime behavior on a physical device or emulator.

## Additional lifecycle findings

### 1. DBRunner could exit after an unexpected query failure

The original DBRunner loop caught an exception around the entire queue loop and then returned. An unexpected exception could therefore terminate the sole connection owner while queued operations and close requests remained unprocessed.

Change:
- DBRunner now processes one queue item at a time.
- Unexpected query failures quarantine the connection and are handled without abandoning the queue owner.
- An unexpected failure associated with an accepted atomic request attempts to publish an UNKNOWN/QUARANTINED terminal status through the process-local registry.
- failClosed(null, error) now creates an explicit quarantined result when the native handle is unavailable, instead of relying on a secondary null-disposal exception.

### 2. Native dispose failure was silently reported as a successful close

The NDK SQLiteDatabaseNDK.closeDatabaseNow() swallowed dispose() exceptions. DBRunner could then remove itself from dbrmap and report close success although native disposal had not been confirmed.

Change:
- Dispose failure now propagates as an unchecked close failure.
- DBRunner retains its quarantined registry entry and remains alive when close fails.
- A later close request can retry disposal.
- The runner is removed from dbrmap only after disposal returns successfully.
- Success-callback exceptions are handled separately from native disposal, so they cannot cause a second close attempt after the handle was already closed.

### 3. closeAllOpenDatabases disposed handles outside their owner thread

The previous cleanup path directly disposed each connection from the caller thread, then stopped and removed the DBRunner. That could race an in-flight statement or atomic transaction.

Change:
- Cleanup now enqueues a close request to each DBRunner.
- The DBRunner remains the sole owner of its connection and performs disposal on its own thread.
- The cleanup caller no longer removes runner entries before disposal has completed.

### 4. JavaScript close removed the database handle before native confirmation

The JS close() path deleted openDBs[dbname] before the native close callback. A failed native close made a retry through the same JS handle impossible.

Change:
- JS removes the handle only after native close success.
- On close failure, the handle remains addressable and is marked QUARANTINED, permitting another close attempt but preventing normal SQL admission.

### 5. Native quarantine admission errors were not reflected in JS state

An atomic request rejected by native because its DBRunner was quarantined previously released the JS queue as an ordinary admission error. JS could then attempt to start queued work against a native quarantined runner.

Change:
- A native admission error explicitly identifying quarantine now marks the JS handle QUARANTINED and aborts all queued transactions.
- Queue callbacks are isolated individually: one consumer callback throwing cannot prevent later queued requests from receiving rejection callbacks.

### 6. Terminal registry completion is now pending-only

Added completeIfPending() so an error path cannot overwrite a terminal transaction result. The native executor also handles an unavailable connection in its fail-closed path.

## Tests added or expanded

Node tests now cover:
- quarantined transaction rejects queued work and still permits native close;
- confirmed COMMIT is reported as committed even if the connection is quarantined;
- native close failure preserves the handle for retry;
- a throwing queued rejection callback does not prevent later callbacks;
- native quarantine admission error propagates to JS state and aborts queued work.

Java smoke tests now additionally cover:
- fail-closed disposal when a connection object is available;
- explicit UNKNOWN/QUARANTINED classification when the native connection is unavailable;
- pending-only registry completion and refusal to overwrite a terminal result.

## Remaining verification

The latest workflow run for this hardening batch is [50836589119](https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50836589119). Its final result must be checked before treating these changes as validated.

Even after CI passes, this remains a feasibility prototype. The following still require runtime validation:
- transaction execution and fault injection on a real Android device/emulator;
- actual bridge callback loss and status polling under load;
- native connection disposal failure and subsequent close retry on device;
- lifecycle behavior during React Native module invalidation/process shutdown;
- full end-to-end integration with the application's persistence call sites.

## Boundaries preserved

- No production application code changed.
- No package dependency or lockfile changed.
- No database schema changed.
- No ADR changed.
- No operationId, durable receipt, deduplication, or matched_operation mechanism added.
- iOS implementation and CI are excluded.
