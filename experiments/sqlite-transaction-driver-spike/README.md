# SQLite transaction driver spike

Isolated Android-only feasibility harness; not production code. iOS implementation and iOS CI are explicitly out of scope.

## Requirements and run

Node.js 22.16.0+ (built-in `node:sqlite`; no npm dependencies).

```sh
cd experiments/sqlite-transaction-driver-spike
npm test
```

The suite uses real in-memory SQLite plus deterministic before-effect / after-effect fault injection. It does not emulate Android SQLiteDatabase, React Native bridge delivery, or device storage failures.

Current coverage: atomic commit/rollback, stop-on-first-error, row-count postconditions, BEGIN/COMMIT acknowledgement failures, rollback failure/quarantine, process-local callback correlation, serialized pending ownership, and rejection of subsequent requests after quarantine.

Known limitation: the SQLite adapter is synchronous and single-process. The serialized owner tests the JS admission invariant with a controllable pending executor, but does not prove native thread scheduling, actual bridge loss under device load, physical connection disposal/reopen, or recovery across process death. The Android-only CI job additionally compiles the isolated NDK driver and the full app APK; it does not prove runtime behavior on a physical device or emulator.


## Android runtime smoke test

The Android-only CI workflow additionally builds an isolated x86_64 runtime test app under android-runtime-smoke and runs it on an API 34 Android emulator. It loads the rebuilt io.liteglue JNI library and exercises the real NDK SQLite connection with the transaction executor:
- multi-statement commit;
- statement failure and confirmed rollback;
- row-count postcondition rollback using sqlite3_changes();
- rejection of multiple SQL statements during preflight;
- sqlite3_close SQLITE_BUSY behavior, confirming the connection handle remains usable and can be closed after the outstanding statement is finalized.

The x86_64 library is built only to run this isolated emulator test. The SpeechTrainerAI APK remains filtered to its two application ABIs: arm64-v8a and armeabi-v7a.
