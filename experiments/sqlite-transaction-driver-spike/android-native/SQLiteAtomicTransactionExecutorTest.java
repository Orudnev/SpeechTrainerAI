package spike.sqlite;

import java.util.Collections;

public final class SQLiteAtomicTransactionExecutorTest {
    static final class FakeConnection implements SQLiteAtomicTransactionExecutor.NativeConnection {
        boolean autoCommit = true;
        boolean failCommitBefore;
        boolean failCommitAfter;
        boolean failRollback;
        boolean failStatement;
        boolean autoRollbackStatement;
        boolean disposed;
        int writes;
        int businessStatements;

        @Override public boolean getAutoCommit() { return autoCommit; }
        @Override public long getChanges() { return writes; }
        @Override public void dispose() { disposed = true; autoCommit = true; }

        @Override public SQLiteAtomicTransactionExecutor.NativeStatement prepare(String sql) {
            return new SQLiteAtomicTransactionExecutor.NativeStatement() {
                @Override public void bindNull(int p) {}
                @Override public void bindInteger(int p, int v) {}
                @Override public void bindLong(int p, long v) {}
                @Override public void bindDouble(int p, double v) {}
                @Override public void bindText(int p, String v) {}
                @Override public int getParameterCount() { return sql.contains("?") ? 1 : 0; }
                @Override public boolean step() {
                    if ("BEGIN IMMEDIATE".equals(sql)) { autoCommit = false; return false; }
                    if ("ROLLBACK".equals(sql)) {
                        if (failRollback) throw new IllegalStateException("rollback failure");
                        autoCommit = true;
                        writes = 0;
                        return false;
                    }
                    if ("COMMIT".equals(sql)) {
                        if (failCommitBefore) throw new IllegalStateException("commit failed before effect");
                        autoCommit = true;
                        if (failCommitAfter) throw new IllegalStateException("commit acknowledgement lost");
                        return false;
                    }
                    businessStatements++;
                    if (failStatement) {
                        if (autoRollbackStatement) autoCommit = true;
                        throw new IllegalStateException("statement failure");
                    }
                    writes++;
                    return false;
                }
                @Override public void close() {}
            };
        }
    }

    private static SQLiteAtomicTransactionExecutor.SqlStatement insert() {
        return new SQLiteAtomicTransactionExecutor.SqlStatement(
                "INSERT INTO t(v) VALUES (?)", Collections.<Object>singletonList("v"),
                SQLiteAtomicTransactionExecutor.Expectation.EXACTLY_ONE_CHANGE);
    }

    public static void main(String[] args) {
        SQLiteAtomicTransactionExecutor executor = new SQLiteAtomicTransactionExecutor();

        FakeConnection committed = new FakeConnection();
        assert executor.execute(committed, Collections.singletonList(insert())).outcome
                == SQLiteAtomicTransactionExecutor.Outcome.COMMITTED;

        FakeConnection commitError = new FakeConnection();
        commitError.failCommitBefore = true;
        SQLiteAtomicTransactionExecutor.Result rolledBack = executor.execute(commitError, Collections.singletonList(insert()));
        assert rolledBack.outcome == SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED;
        assert rolledBack.connection == SQLiteAtomicTransactionExecutor.ConnectionState.REUSABLE;

        FakeConnection ackLost = new FakeConnection();
        ackLost.failCommitAfter = true;
        SQLiteAtomicTransactionExecutor.Result unknown = executor.execute(ackLost, Collections.singletonList(insert()));
        assert unknown.outcome == SQLiteAtomicTransactionExecutor.Outcome.UNKNOWN;
        assert unknown.connection == SQLiteAtomicTransactionExecutor.ConnectionState.QUARANTINED;
        assert ackLost.disposed;

        FakeConnection statementError = new FakeConnection();
        statementError.failStatement = true;
        SQLiteAtomicTransactionExecutor.Result statementRolledBack = executor.execute(statementError, Collections.singletonList(insert()));
        assert statementRolledBack.outcome == SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED;
        assert statementRolledBack.connection == SQLiteAtomicTransactionExecutor.ConnectionState.REUSABLE;
        assert statementError.businessStatements == 1;

        FakeConnection autoRolledBack = new FakeConnection();
        autoRolledBack.failStatement = true;
        autoRolledBack.autoRollbackStatement = true;
        SQLiteAtomicTransactionExecutor.Result autoRollback = executor.execute(autoRolledBack, Collections.singletonList(insert()));
        assert autoRollback.outcome == SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED;
        assert autoRollback.connection == SQLiteAtomicTransactionExecutor.ConnectionState.QUARANTINED;
        assert autoRolledBack.disposed;

        FakeConnection rollbackError = new FakeConnection();
        rollbackError.failStatement = true;
        rollbackError.failRollback = true;
        SQLiteAtomicTransactionExecutor.Result quarantinedRollback = executor.execute(rollbackError, Collections.singletonList(insert()));
        assert quarantinedRollback.outcome == SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED;
        assert quarantinedRollback.connection == SQLiteAtomicTransactionExecutor.ConnectionState.QUARANTINED;
        assert rollbackError.disposed;

        FakeConnection unexpected = new FakeConnection();
        SQLiteAtomicTransactionExecutor.Result failClosed = executor.failClosed(
                unexpected, new IllegalStateException("unexpected executor failure"));
        assert failClosed.outcome == SQLiteAtomicTransactionExecutor.Outcome.UNKNOWN;
        assert failClosed.connection == SQLiteAtomicTransactionExecutor.ConnectionState.QUARANTINED;
        assert unexpected.disposed;

        SQLiteAtomicTransactionExecutor.Result unavailable = executor.failClosed(
                null, new IllegalStateException("native connection unavailable"));
        assert unavailable.outcome == SQLiteAtomicTransactionExecutor.Outcome.UNKNOWN;
        assert unavailable.connection == SQLiteAtomicTransactionExecutor.ConnectionState.QUARANTINED;
        assert unavailable.cleanupCause != null;

        FakeConnection invalid = new FakeConnection();
        SQLiteAtomicTransactionExecutor.Result validation = executor.execute(invalid, Collections.singletonList(
                new SQLiteAtomicTransactionExecutor.SqlStatement("COMMIT", null, null)));
        assert validation.outcome == SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED;
        assert validation.failedPhase == SQLiteAtomicTransactionExecutor.Phase.VALIDATION;
        assert invalid.businessStatements == 0;

        FakeConnection missingBind = new FakeConnection();
        SQLiteAtomicTransactionExecutor.Result bindValidation = executor.execute(missingBind,
                Collections.singletonList(new SQLiteAtomicTransactionExecutor.SqlStatement(
                        "INSERT INTO t(v) VALUES (?)", Collections.<Object>emptyList(),
                        SQLiteAtomicTransactionExecutor.Expectation.ANY)));
        assert bindValidation.outcome == SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED;
        assert bindValidation.failedPhase == SQLiteAtomicTransactionExecutor.Phase.VALIDATION;
        assert missingBind.businessStatements == 0;

        AtomicTransactionRegistry registry = new AtomicTransactionRegistry();
        assert registry.register("registry-test");
        assert "pending".equals(registry.status("registry-test").state);
        assert !registry.register("registry-test");
        registry.complete("registry-test", executor.execute(new FakeConnection(), Collections.singletonList(insert())));
        assert "terminal".equals(registry.status("registry-test").state);
        registry.acknowledge("registry-test");
        assert "unknown-request".equals(registry.status("registry-test").state);

        assert registry.register("complete-if-pending");
        SQLiteAtomicTransactionExecutor.Result pendingResult =
                executor.execute(new FakeConnection(), Collections.singletonList(insert()));
        assert registry.completeIfPending("complete-if-pending", pendingResult);
        assert !registry.completeIfPending("complete-if-pending", pendingResult);
        assert "terminal".equals(registry.status("complete-if-pending").state);

        System.out.println("11 Java executor/registry smoke tests passed");
    }
}
