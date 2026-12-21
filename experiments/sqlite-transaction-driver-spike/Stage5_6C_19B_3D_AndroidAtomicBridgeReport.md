# Stage 5.6C.19B.3D — Android Atomic Transaction Bridge Prototype

**Status:** isolated Java/JS bridge implementation prepared; compile and app-build validation pending.  
**Upstream package:** react-native-sqlite-storage 6.0.1 at b6aeac439b9d038bbb9d2e16812d512c38246775.  
**Production changes:** none.

## 1. Native API

The isolated replacement SQLitePlugin.java adds:

- executeAtomicTransaction({dbname, requestToken, statements}, success, error);
- getAtomicTransactionStatus({requestToken}, success, error);
- ackAtomicTransactionStatus({requestToken}, success, error).

The execute method validates and converts the complete immutable statement batch before registering the request and queueing one DBQuery. Once registered, transaction outcomes are returned through the success callback as a terminal result; the error callback is reserved for pre-admission failures where no SQL can have run.

## 2. DBRunner ownership

The atomic DBQuery is processed by the existing per-database DBRunner thread. It does not create another executor thread or a second database queue.

The DBRunner:

1. rejects the atomic operation if the database is already quarantined or uses the framework SQLite implementation;
2. accesses the same SQLiteDatabaseNDK connection used by ordinary queries;
3. invokes SQLiteAtomicTransactionExecutor through LiteGlueNativeConnectionAdapter;
4. marks the DBRunner quarantined on a quarantined result;
5. clears SQLiteDatabaseNDK.mydb only when connection disposal was confirmed;
6. stores the terminal result before attempting the JS callback, so a lost callback can be recovered by status query.

Normal queued SQL is rejected after quarantine. startDatabase refuses to reuse a quarantined DBRunner. The caller must close the database before a new DBRunner/connection can be created.

The quarantine flag is volatile because the React Native module thread checks it while the DBRunner thread updates it.

## 3. Process-local status registry

AtomicTransactionRegistry is bounded to 256 entries. It stores pending/terminal state only in process memory.

- requestToken is ephemeral bridge correlation only;
- duplicate active tokens are rejected;
- pending entries are never evicted;
- terminal entries remain until JS acknowledges them;
- when the registry is full, new requests are rejected before SQL execution;
- there is no persistence, replay, deduplication, operation ID, or matched receipt.

## 4. JavaScript queue integration

The isolated sqlite.core.js adds atomicTransaction(statements, error, success) and SQLitePluginAtomicTransaction.

The new task is submitted through the existing addTransaction/txLocks queue. It does not create a second JS queue.

- reusable terminal results release the existing queue slot and start the next queued transaction;
- quarantined/unknown results mark the JS database state QUARANTINED and abort queued work;
- a missing callback triggers status polling;
- pending status never releases the queue slot;
- SQL is never resubmitted during status polling;
- only a terminal result or a pre-admission rejection releases the current task.

## 5. CI integration

The workflow now copies the isolated executor, adapter, registry, patched SQLitePlugin.java, and patched sqlite.core.js into the temporary node_modules package before React Native autolinking and :app:assembleDebug.

It also runs node --check on the patched sqlite.core.js. The next run must verify:

- Java compilation of the native bridge;
- JS syntax;
- autolinking still selects platforms/android-native;
- full Android debug APK assembly;
- both native driver ABIs remain packaged.

## 6. Remaining validation limits

This bridge prototype has not yet been built or executed on an Android device. The Java executor's native SQLite calls have been compiled in the earlier NDK connector build, and the app has previously assembled with the NDK package variant, but the new DBRunner/JS bridge integration still requires the next CI run.

The current adapter also lacks native bind-parameter-count introspection and the connector prepare API does not expose SQLite's SQL tail pointer. The helper preflights and binds the supplied parameters, but strict exact parameter-count and single-statement enforcement remain explicit follow-up requirements before production integration.
