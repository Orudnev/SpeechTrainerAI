# SQLite transaction driver spike

Isolated feasibility harness; not production code.

## Requirements and run

Node.js 22.16.0+ (built-in `node:sqlite`; no npm dependencies).

```sh
cd experiments/sqlite-transaction-driver-spike
npm test
```

The suite uses real in-memory SQLite plus deterministic before-effect / after-effect fault injection. It does not emulate Android SQLiteDatabase, iOS queue ownership, React Native bridge delivery, or device storage failures.

Current coverage: atomic commit/rollback, stop-on-first-error, row-count postconditions, BEGIN/COMMIT acknowledgement failures, rollback failure/quarantine, and process-local callback correlation.

Known limitation: this harness is synchronous and single-process. It does not yet prove native thread scheduling, actual bridge loss under device load, connection-pool quarantine, or recovery across process death.
