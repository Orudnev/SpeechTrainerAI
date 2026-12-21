# Isolated iOS SQLite executor

This directory contains a Foundation/sqlite3 helper that can be compiled independently of React Native and SQLite.m. It is not yet wired into the upstream iOS module or JavaScript txLocks.

## Build and run on macOS

```sh
clang -fobjc-arc -framework Foundation -lsqlite3 \
  SQLiteAtomicTransactionExecutor.m \
  SQLiteAtomicTransactionExecutorTest.m \
  -o sqlite-executor-tests
./sqlite-executor-tests
```

The smoke tests use an in-memory SQLite database and cover atomic commit, rollback after a constraint failure, row-count postconditions, multi-statement rejection, and exact bind-parameter count validation.

These are macOS system-SQLite tests. They do not prove behavior on an iOS device or the exact SQLite version shipped by a given iOS release.
