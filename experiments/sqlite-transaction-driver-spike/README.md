# SQLite transaction driver spike

Isolated feasibility harness; not production code.

## Requirements and run

Node.js 22.16.0+ (built-in `node:sqlite`; no npm dependencies).

```sh
cd experiments/sqlite-transaction-driver-spike
npm test
```

The suite uses real in-memory SQLite plus deterministic before-effect / after-effect fault injection. It does not emulate Android SQLiteDatabase, iOS queue ownership, React Native bridge delivery, or device storage failures.

Current coverage: atomic commit/rollback, stop-on-first-error, row-count postconditions, BEGIN/COMMIT acknowledgement failures, rollback failure/quarantine, process-local callback correlation, serialized pending ownership, and rejection of subsequent requests after quarantine.

Known limitation: the SQLite adapter is synchronous and single-process. The serialized owner tests the JS admission invariant with a controllable pending executor, but does not prove native thread scheduling, actual bridge loss under device load, physical connection disposal/reopen, or recovery across process death.
