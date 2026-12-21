# Android NDK transaction executor spike

This Java source is platform-neutral and intentionally does not import Android or React Native classes. The Android DBRunner adapter must implement the NativeConnection and NativeStatement interfaces using the patched io.liteglue connection.

## Compile and run smoke tests

From this directory:

```sh
mkdir -p out
javac -d out SQLiteAtomicTransactionExecutor.java SQLiteAtomicTransactionExecutorTest.java
java -ea -cp out spike.sqlite.SQLiteAtomicTransactionExecutorTest
```

The tests use a deterministic fake connection. They verify the Java state machine only; they do not replace the Node real-SQLite tests and do not verify JNI, Android DBRunner scheduling, or device SQLite behavior.

## Adapter requirements

- NativeConnection.getAutoCommit() must call sqlite3_get_autocommit() on the same sqlite3 handle and DBRunner thread.
- NativeConnection.getChanges() must call sqlite3_changes() immediately after the statement; do not derive exact row counts from sqlite3_total_changes(), which includes trigger effects.
- NativeStatement.close() must finalize the native statement and propagate a failed finalize.
- NativeConnection.dispose() must call sqlite3_close() and propagate SQLITE_BUSY/other failures.
- Any QUARANTINED result must cause DBRunner and the JS txLocks owner to reject later work for that DB name.
