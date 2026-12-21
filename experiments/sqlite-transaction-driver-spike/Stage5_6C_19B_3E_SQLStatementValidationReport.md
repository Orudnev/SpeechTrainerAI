# Stage 5.6C.19B.3E — SQL Statement Boundary and Bind Validation

**Status:** implementation prepared; native/connector rebuild and Android app compile pending.

## 1. Native driver API v3

The pinned Android SQLite native driver patch now adds:

- `sqlc_st_bind_parameter_count()`, backed by `sqlite3_bind_parameter_count()`;
- strict one-statement preparation in `sqlc_db_prepare_st()`, using the `sqlite3_prepare_v2()` tail pointer and rejecting a second statement or malformed trailing SQL;
- the existing `sqlite3_get_autocommit()` and `sqlite3_changes()` accessors.

The build script now bumps the driver API version from 1 to 3 and regenerates the Java JNI interface from the patched header.

## 2. Connector API

The connector patch adds `getBindParameterCount()` to:

- `SQLStatementHandle`;
- `SQLiteStatement`;
- `SQLGDatabaseHandle.SQLGStatementHandle`;
- `SQLiteGlueConnection.SQLGStatement`.

The LiteGlue adapter exposes this as `NativeStatement.getParameterCount()`. The transaction executor now rejects a parameter list whose size does not exactly match the prepared SQL statement's bind parameter count.

## 3. Tests

The Java executor smoke suite now includes:

- rejection of missing bind values during preflight, before BEGIN or DML;
- AtomicTransactionRegistry pending → terminal → acknowledged lifecycle;
- existing COMMIT/ROLLBACK/statement-failure classification tests.

The Objective-C iOS helper also validates exact bind count with `sqlite3_bind_parameter_count()` and has a corresponding smoke test.

## 4. Why this matters

The earlier adapter could bind all supplied values but could not detect unbound placeholders, which SQLite treats as NULL. It also could not prove that a supplied SQL string contained only one statement. API v3 closes both gaps for the Android NDK path:

- no implicit NULL caused by omitted bind values;
- no silent execution of only the first statement in a multi-statement payload.

The Android bridge still needs the upcoming CI run to validate that the v3 JNI interface, connector, patched SQLitePlugin.java, and patched sqlite.core.js compile together.
