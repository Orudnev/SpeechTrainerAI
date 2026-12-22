package spike.sqlite.runtime;

import android.content.Context;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.File;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import io.liteglue.SQLiteConnection;
import io.liteglue.SQLiteConnector;
import io.liteglue.SQLiteOpenFlags;
import io.liteglue.SQLiteStatement;
import spike.sqlite.LiteGlueNativeConnectionAdapter;
import spike.sqlite.SQLiteAtomicTransactionExecutor;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/** Executes the actual NDK driver and transaction executor on an Android runtime. */
@RunWith(AndroidJUnit4.class)
public final class SQLiteAtomicTransactionRuntimeTest {
    @Test
    public void nativeDriverCommitRollbackPostconditionsAndSingleStatementPreflight() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File databaseFile = context.getDatabasePath("sqlite-transaction-runtime-smoke.db");
        File parent = databaseFile.getParentFile();
        assertNotNull(parent);
        assertTrue(parent.exists() || parent.mkdirs());
        if (databaseFile.exists()) assertTrue(databaseFile.delete());

        SQLiteConnection connection = new SQLiteConnector().newSQLiteConnection(
                databaseFile.getAbsolutePath(),
                SQLiteOpenFlags.READWRITE | SQLiteOpenFlags.CREATE);
        try {
            executeControl(connection,
                    "CREATE TABLE records(id INTEGER PRIMARY KEY, value TEXT UNIQUE NOT NULL)");

            LiteGlueNativeConnectionAdapter adapter = new LiteGlueNativeConnectionAdapter(connection);
            SQLiteAtomicTransactionExecutor executor = new SQLiteAtomicTransactionExecutor();

            List<SQLiteAtomicTransactionExecutor.SqlStatement> inserts = Arrays.asList(
                    statement("INSERT INTO records(value) VALUES (?)", "one"),
                    statement("INSERT INTO records(value) VALUES (?)", "two"));
            SQLiteAtomicTransactionExecutor.Result committed = executor.execute(adapter, inserts);
            assertEquals(SQLiteAtomicTransactionExecutor.Outcome.COMMITTED, committed.outcome);
            assertEquals(SQLiteAtomicTransactionExecutor.ConnectionState.REUSABLE, committed.connection);
            assertEquals(2L, countRows(connection));
            assertTrue(adapter.getAutoCommit());

            List<SQLiteAtomicTransactionExecutor.SqlStatement> duplicate = Arrays.asList(
                    statement("INSERT INTO records(value) VALUES (?)", "three"),
                    statement("INSERT INTO records(value) VALUES (?)", "two"),
                    statement("INSERT INTO records(value) VALUES (?)", "must-not-run"));
            SQLiteAtomicTransactionExecutor.Result rolledBack = executor.execute(adapter, duplicate);
            assertEquals(SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED, rolledBack.outcome);
            assertEquals(SQLiteAtomicTransactionExecutor.ConnectionState.REUSABLE, rolledBack.connection);
            assertEquals("confirmed", rolledBack.rollback);
            assertEquals(2L, countRows(connection));
            assertTrue(adapter.getAutoCommit());

            SQLiteAtomicTransactionExecutor.SqlStatement wrongRowCount =
                    new SQLiteAtomicTransactionExecutor.SqlStatement(
                            "UPDATE records SET value=? WHERE id=?",
                            Arrays.<Object>asList("missing", 999L),
                            SQLiteAtomicTransactionExecutor.Expectation.EXACTLY_ONE_CHANGE);
            SQLiteAtomicTransactionExecutor.Result postcondition = executor.execute(
                    adapter, Collections.singletonList(wrongRowCount));
            assertEquals(SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED, postcondition.outcome);
            assertEquals(SQLiteAtomicTransactionExecutor.Phase.POSTCONDITION, postcondition.failedPhase);
            assertEquals("confirmed", postcondition.rollback);
            assertEquals(2L, countRows(connection));
            assertTrue(adapter.getAutoCommit());

            SQLiteAtomicTransactionExecutor.SqlStatement multiStatement =
                    new SQLiteAtomicTransactionExecutor.SqlStatement(
                            "INSERT INTO records(value) VALUES ('hidden'); DELETE FROM records",
                            null, null);
            SQLiteAtomicTransactionExecutor.Result rejected = executor.execute(
                    adapter, Collections.singletonList(multiStatement));
            assertEquals(SQLiteAtomicTransactionExecutor.Outcome.NOT_COMMITTED, rejected.outcome);
            assertEquals(SQLiteAtomicTransactionExecutor.Phase.VALIDATION, rejected.failedPhase);
            assertEquals(2L, countRows(connection));
            assertTrue(adapter.getAutoCommit());
        } finally {
            connection.dispose();
            if (databaseFile.exists()) assertTrue(databaseFile.delete());
        }
    }

    @Test
    public void nativeCloseBusyRetainsHandleForRetry() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File databaseFile = context.getDatabasePath("sqlite-close-retry-runtime-smoke.db");
        File parent = databaseFile.getParentFile();
        assertNotNull(parent);
        assertTrue(parent.exists() || parent.mkdirs());
        if (databaseFile.exists()) assertTrue(databaseFile.delete());

        SQLiteConnection connection = new SQLiteConnector().newSQLiteConnection(
                databaseFile.getAbsolutePath(),
                SQLiteOpenFlags.READWRITE | SQLiteOpenFlags.CREATE);
        SQLiteStatement activeStatement = null;
        boolean closed = false;
        try {
            executeControl(connection, "CREATE TABLE close_probe(value INTEGER)");
            activeStatement = connection.prepareStatement("SELECT 1");
            assertTrue(activeStatement.step());

            try {
                connection.dispose();
                fail("sqlite3_close must report SQLITE_BUSY while a statement is active");
            } catch (java.sql.SQLException expectedBusy) {
                assertEquals("sqlite3_close must return SQLITE_BUSY (5)",
                        5, expectedBusy.getErrorCode());
                // The connector must retain its native handle when sqlite3_close fails.
            }

            assertTrue("connection handle must remain usable after failed close", connection.getAutoCommit());
            activeStatement.dispose();
            activeStatement = null;
            connection.dispose();
            closed = true;
        } finally {
            if (activeStatement != null) activeStatement.dispose();
            if (!closed) {
                try { connection.dispose(); } catch (java.sql.SQLException ignored) { }
            }
            if (databaseFile.exists()) assertTrue(databaseFile.delete());
        }
    }

    private static SQLiteAtomicTransactionExecutor.SqlStatement statement(String sql, String value) {
        return new SQLiteAtomicTransactionExecutor.SqlStatement(
                sql, Collections.<Object>singletonList(value), null);
    }

    private static void executeControl(SQLiteConnection connection, String sql) throws Exception {
        SQLiteStatement statement = connection.prepareStatement(sql);
        try {
            while (statement.step()) {
                // DDL does not return rows.
            }
        } finally {
            statement.dispose();
        }
    }

    private long countRows(SQLiteConnection connection) throws Exception {
        SQLiteStatement statement = connection.prepareStatement("SELECT COUNT(*) FROM records");
        try {
            assertTrue(statement.step());
            return statement.getColumnLong(0);
        } finally {
            statement.dispose();
        }
    }
}
