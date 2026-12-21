# Stage 5.6C.19B.2 / 19B.3A — Test Evidence

**Branch:** experiment/stage-5-6c-19b-sqlite-driver-spike.  
**Production changes:** none.

## Node / real SQLite harness

GitHub Actions run 50795052057 checked out commit e7aa0424bf7b2c2a11525745d3e6bef250c9b56a and completed successfully:

- Node.js 22.16.0;
- 11 tests passed;
- 0 failed.

After that CI run, three tests were added for the serialized JS connection owner:

- pending native work retains the queue slot;
- queued work does not execute after quarantine;
- an unexpected executor exception quarantines the connection.

A local Node.js 22.16.0 run of the expanded 14-case harness completed with 14 passed, 0 failed. The updated 14-case version has not yet been rerun by GitHub Actions; the successful CI run above is for the earlier 11-case commit.

The harness uses Node's built-in node:sqlite and a real in-memory SQLite database for normal transaction behavior. Faults at COMMIT/ROLLBACK boundaries are deterministic injected failures, not OS/device I/O failures.

## Java NDK executor state machine

The isolated Java executor and its fake-connection smoke test were compiled with javac and executed locally:

- 7 smoke tests passed;
- adapter compilation also passed against minimal stubs matching the patched io.liteglue API.

The Java tests cover commit success, COMMIT failure before effect followed by rollback, COMMIT acknowledgement loss after effect, statement failure, automatic rollback, rollback failure/quarantine, and preflight rejection of transaction-control SQL.

This does not compile against the actual sqlite-connector.jar and does not load sqlc-native-driver.so. It is not an Android build or JNI verification.

The workflow now includes the Java 17 compile/smoke-test step so the Java state machine can be checked by CI on a subsequent workflow run.

## Not tested

- native SQLite JNI extension;
- rebuilt connector JAR and .so files;
- Android Gradle integration;
- Android API 23+ device behavior;
- storage-level IOERR/FULL/BUSY fault injection;
- iOS native implementation.

## Current conclusion

The JavaScript/SQLite state-machine harness is passing. The Android source audit found that the framework SQLiteDatabase path cannot provide the required physical autocommit inspection after an endTransaction COMMIT error. The NDK connector is the more promising path, but its public wrapper must first expose sqlite3_get_autocommit() and sqlite3_changes(), and its native binaries must be rebuilt and tested.


## Android native build workflow attempt

Workflow run 50825745625 completed with:

- transaction-harness job: success;
- android-native-driver-build job: failed during Android SDK setup, before NDK installation or patch application.

The failure was environmental/configuration-only: android-actions/setup-android@v3 attempted to install the obsolete SDK package named tools, which Google no longer serves. The build script itself did not run in that attempt.

The workflow now uses android-actions/setup-android@v4 and explicitly requests platform-tools. The action's current documentation identifies platform-tools as the default and explains that the deprecated tools package is no longer available. A new run is required to validate the corrected setup and continue into patch application and native compilation.
