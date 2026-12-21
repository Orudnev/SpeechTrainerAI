package spike.sqlite;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/**
 * Isolated transaction state machine for the io.liteglue NDK adapter.
 * The DBRunner must call execute() on the same thread that owns the connection.
 */
public final class SQLiteAtomicTransactionExecutor {
    public enum Outcome { COMMITTED, NOT_COMMITTED, UNKNOWN }
    public enum ConnectionState { REUSABLE, QUARANTINED }
    public enum Phase { VALIDATION, BEGIN, STATEMENT, POSTCONDITION, COMMIT, UNEXPECTED }
    public enum Expectation { ANY, EXACTLY_ONE_CHANGE, AT_LEAST_ONE_CHANGE }

    public interface NativeConnection {
        boolean getAutoCommit() throws Exception;
        NativeStatement prepare(String sql) throws Exception;
        long getChanges() throws Exception;
        void dispose() throws Exception;
    }

    public interface NativeStatement {
        void bindNull(int position) throws Exception;
        void bindInteger(int position, int value) throws Exception;
        void bindLong(int position, long value) throws Exception;
        void bindDouble(int position, double value) throws Exception;
        void bindText(int position, String value) throws Exception;
        int getParameterCount() throws Exception;
        boolean step() throws Exception;
        void close() throws Exception;
    }

    public static final class SqlStatement {
        public final String sql;
        public final List<Object> parameters;
        public final Expectation expectation;

        public SqlStatement(String sql, List<Object> parameters, Expectation expectation) {
            this.sql = sql;
            this.parameters = parameters == null ? Collections.emptyList()
                    : Collections.unmodifiableList(new ArrayList<>(parameters));
            this.expectation = expectation == null ? Expectation.ANY : expectation;
        }
    }

    public static final class Result {
        public final Outcome outcome;
        public final ConnectionState connection;
        public final Phase failedPhase;
        public final Throwable cause;
        public final Throwable cleanupCause;
        public final String rollback;
        public final List<Long> rowsAffected;

        private Result(Outcome outcome, ConnectionState connection, Phase failedPhase,
                       Throwable cause, Throwable cleanupCause, String rollback, List<Long> rowsAffected) {
            this.outcome = outcome;
            this.connection = connection;
            this.failedPhase = failedPhase;
            this.cause = cause;
            this.cleanupCause = cleanupCause;
            this.rollback = rollback;
            this.rowsAffected = Collections.unmodifiableList(new ArrayList<>(rowsAffected));
        }
    }

    private static final class StatementCloseException extends Exception {
        StatementCloseException(Throwable cause) { super("preflight statement finalization failed", cause); }
    }

    /** Fail closed if an unexpected Java-side exception escapes the state machine. */
    public Result failClosed(NativeConnection connection, Throwable error) {
        if (connection == null) {
            return result(Outcome.UNKNOWN, ConnectionState.QUARANTINED, Phase.UNEXPECTED,
                    error, new IllegalStateException("native connection unavailable for cleanup"),
                    "not-confirmed", Collections.<Long>emptyList());
        }
        return quarantine(connection, Outcome.UNKNOWN, Phase.UNEXPECTED, error,
                null, "not-confirmed", Collections.<Long>emptyList());
    }

    public Result execute(NativeConnection connection, List<SqlStatement> statements) {
        List<Long> changes = new ArrayList<>();
        try {
            validate(statements);
        } catch (Throwable error) {
            return result(Outcome.NOT_COMMITTED, ConnectionState.REUSABLE,
                    Phase.VALIDATION, error, null, "not-needed", changes);
        }

        try {
            if (!connection.getAutoCommit()) {
                return quarantine(connection, Outcome.NOT_COMMITTED, Phase.BEGIN,
                        new IllegalStateException("connection already has an active transaction"),
                        null, "not-attempted", changes);
            }
        } catch (Throwable error) {
            return quarantine(connection, Outcome.NOT_COMMITTED, Phase.BEGIN,
                    error, null, "not-confirmed", changes);
        }

        // Compile and bind all application SQL before BEGIN. No application SQL
        // callback can append statements after the transaction has started.
        try {
            preflight(connection, statements);
            if (!connection.getAutoCommit()) {
                return quarantine(connection, Outcome.NOT_COMMITTED, Phase.VALIDATION,
                        new IllegalStateException("preflight changed transaction state"),
                        null, "not-attempted", changes);
            }
        } catch (Throwable error) {
            if (error instanceof StatementCloseException || error.getSuppressed().length > 0) {
                return quarantine(connection, Outcome.NOT_COMMITTED, Phase.VALIDATION,
                        error, null, "not-needed", changes);
            }
            try {
                if (!connection.getAutoCommit()) {
                    return quarantine(connection, Outcome.NOT_COMMITTED, Phase.VALIDATION,
                            error, null, "not-confirmed", changes);
                }
            } catch (Throwable stateError) {
                error.addSuppressed(stateError);
                return quarantine(connection, Outcome.NOT_COMMITTED, Phase.VALIDATION,
                        error, stateError, "not-confirmed", changes);
            }
            return result(Outcome.NOT_COMMITTED, ConnectionState.REUSABLE,
                    Phase.VALIDATION, error, null, "not-needed", changes);
        }

        try {
            executeControl(connection, "BEGIN IMMEDIATE");
            if (connection.getAutoCommit()) {
                return quarantine(connection, Outcome.NOT_COMMITTED, Phase.BEGIN,
                        new IllegalStateException("BEGIN returned but autocommit remains enabled"),
                        null, "not-confirmed", changes);
            }
        } catch (Throwable error) {
            return rollbackAfterFailure(connection, Phase.BEGIN, error, changes);
        }

        for (int i = 0; i < statements.size(); i++) {
            SqlStatement statement = statements.get(i);
            try {
                executePrepared(connection, statement);
                long changed = connection.getChanges();
                changes.add(changed);
                if (!matches(statement.expectation, changed)) {
                    return rollbackAfterFailure(connection, Phase.POSTCONDITION,
                            new IllegalStateException("statement[" + i + "] row-count expectation failed"), changes);
                }
            } catch (Throwable error) {
                return rollbackAfterFailure(connection, Phase.STATEMENT, error, changes);
            }
        }

        try {
            executeControl(connection, "COMMIT");
        } catch (Throwable commitError) {
            final boolean autoCommit;
            try {
                autoCommit = connection.getAutoCommit();
            } catch (Throwable stateError) {
                commitError.addSuppressed(stateError);
                return quarantine(connection, Outcome.UNKNOWN, Phase.COMMIT,
                        commitError, stateError, "not-confirmed", changes);
            }
            if (autoCommit) {
                // COMMIT may have succeeded, or SQLite may have automatically rolled back.
                return quarantine(connection, Outcome.UNKNOWN, Phase.COMMIT,
                        commitError, null, "not-attempted", changes);
            }
            return rollbackAfterFailure(connection, Phase.COMMIT, commitError, changes);
        }

        // COMMIT itself returned success. A later state-query failure cannot
        // rewrite the known business outcome, but it prevents connection reuse.
        try {
            if (!connection.getAutoCommit()) {
                return quarantine(connection, Outcome.UNKNOWN, Phase.COMMIT,
                        new IllegalStateException("COMMIT returned but transaction remains active"),
                        null, "not-needed", changes);
            }
            return result(Outcome.COMMITTED, ConnectionState.REUSABLE,
                    null, null, null, "not-needed", changes);
        } catch (Throwable stateError) {
            return quarantine(connection, Outcome.COMMITTED, Phase.COMMIT,
                    stateError, null, "not-needed", changes);
        }
    }

    private static void validate(List<SqlStatement> statements) {
        if (statements == null || statements.isEmpty()) throw new IllegalArgumentException("statements required");
        for (int i = 0; i < statements.size(); i++) {
            SqlStatement statement = statements.get(i);
            if (statement == null || statement.sql == null || statement.sql.trim().isEmpty()) {
                throw new IllegalArgumentException("statement[" + i + "] SQL required");
            }
            String keyword = firstKeyword(statement.sql);
            if (!("INSERT".equals(keyword) || "UPDATE".equals(keyword)
                    || "DELETE".equals(keyword) || "REPLACE".equals(keyword))) {
                throw new IllegalArgumentException("spike allows only INSERT/UPDATE/DELETE/REPLACE");
            }
            for (Object value : statement.parameters) {
                if (value != null && !(value instanceof String) && !(value instanceof Boolean)
                        && !(value instanceof Byte) && !(value instanceof Short)
                        && !(value instanceof Integer) && !(value instanceof Long)
                        && !(value instanceof Float) && !(value instanceof Double)) {
                    throw new IllegalArgumentException("unsupported SQLite parameter type: " + value.getClass());
                }
            }
        }
    }

    private static String firstKeyword(String sql) {
        int i = 0;
        while (i < sql.length()) {
            while (i < sql.length() && Character.isWhitespace(sql.charAt(i))) i++;
            if (i + 1 < sql.length() && sql.charAt(i) == '-' && sql.charAt(i + 1) == '-') {
                i += 2;
                while (i < sql.length() && sql.charAt(i) != '\n' && sql.charAt(i) != '\r') i++;
                continue;
            }
            if (i + 1 < sql.length() && sql.charAt(i) == '/' && sql.charAt(i + 1) == '*') {
                int end = sql.indexOf("*/", i + 2);
                if (end < 0) throw new IllegalArgumentException("unterminated SQL comment");
                i = end + 2;
                continue;
            }
            break;
        }
        int start = i;
        while (i < sql.length() && Character.isLetter(sql.charAt(i))) i++;
        return sql.substring(start, i).toUpperCase(Locale.ROOT);
    }

    private static void preflight(NativeConnection connection, List<SqlStatement> statements) throws Exception {
        for (SqlStatement statement : statements) {
            NativeStatement prepared = connection.prepare(statement.sql);
            Throwable primary = null;
            try {
                bind(prepared, statement.parameters);
            } catch (Throwable error) {
                primary = error;
                throw error;
            } finally {
                try {
                    prepared.close();
                } catch (Throwable closeError) {
                    if (primary != null) primary.addSuppressed(closeError);
                    else throw new StatementCloseException(closeError);
                }
            }
        }
    }

    private static void executePrepared(NativeConnection connection, SqlStatement statement) throws Exception {
        NativeStatement prepared = connection.prepare(statement.sql);
        Throwable primary = null;
        try {
            bind(prepared, statement.parameters);
            while (prepared.step()) { /* drain all rows before finalizing */ }
        } catch (Throwable error) {
            primary = error;
            throw error;
        } finally {
            try {
                prepared.close();
            } catch (Throwable closeError) {
                if (primary != null) primary.addSuppressed(closeError);
                else throw closeError;
            }
        }
    }

    private static void bind(NativeStatement statement, List<Object> values) throws Exception {
        int expected = statement.getParameterCount();
        if (expected != values.size()) {
            throw new IllegalArgumentException("expected " + expected + " bind values, received " + values.size());
        }
        for (int i = 0; i < values.size(); i++) {
            Object value = values.get(i);
            int position = i + 1;
            if (value == null) statement.bindNull(position);
            else if (value instanceof Boolean) statement.bindInteger(position, (Boolean) value ? 1 : 0);
            else if (value instanceof Byte || value instanceof Short || value instanceof Integer) {
                statement.bindInteger(position, ((Number) value).intValue());
            } else if (value instanceof Long) statement.bindLong(position, (Long) value);
            else if (value instanceof Float || value instanceof Double) {
                statement.bindDouble(position, ((Number) value).doubleValue());
            } else statement.bindText(position, (String) value);
        }
    }

    private static void executeControl(NativeConnection connection, String sql) throws Exception {
        NativeStatement statement = connection.prepare(sql);
        Throwable primary = null;
        try {
            while (statement.step()) { /* transaction control should not return rows */ }
        } catch (Throwable error) {
            primary = error;
            throw error;
        } finally {
            try {
                statement.close();
            } catch (Throwable closeError) {
                if (primary != null) primary.addSuppressed(closeError);
                else throw closeError;
            }
        }
    }

    private static Result rollbackAfterFailure(NativeConnection connection, Phase phase,
                                               Throwable cause, List<Long> changes) {
        try {
            if (connection.getAutoCommit()) {
                // SQLite may have auto-rolled back after an engine error. The
                // operation is not committed, but discard the connection
                // conservatively because the failure may have affected its health.
                return quarantine(connection, Outcome.NOT_COMMITTED, phase,
                        cause, null, "already-in-autocommit", changes);
            }
            executeControl(connection, "ROLLBACK");
            if (connection.getAutoCommit()) {
                return result(Outcome.NOT_COMMITTED, ConnectionState.REUSABLE, phase,
                        cause, null, "confirmed", changes);
            }
            return quarantine(connection, Outcome.NOT_COMMITTED, phase,
                    cause, null, "not-confirmed", changes);
        } catch (Throwable rollbackError) {
            cause.addSuppressed(rollbackError);
            return quarantine(connection, Outcome.NOT_COMMITTED, phase,
                    cause, rollbackError, "failed", changes);
        }
    }

    private static Result quarantine(NativeConnection connection, Outcome outcome, Phase phase,
                                     Throwable cause, Throwable cleanupCause, String rollback,
                                     List<Long> changes) {
        Throwable cleanup = cleanupCause;
        try {
            connection.dispose();
        } catch (Throwable disposeError) {
            if (cleanup == null) cleanup = disposeError;
            else cleanup.addSuppressed(disposeError);
            if (cause != null) cause.addSuppressed(disposeError);
        }
        return result(outcome, ConnectionState.QUARANTINED, phase,
                cause, cleanup, rollback, changes);
    }

    private static boolean matches(Expectation expectation, long changes) {
        switch (expectation) {
            case EXACTLY_ONE_CHANGE: return changes == 1;
            case AT_LEAST_ONE_CHANGE: return changes >= 1;
            default: return true;
        }
    }

    private static Result result(Outcome outcome, ConnectionState connection, Phase phase,
                                 Throwable cause, Throwable cleanup, String rollback,
                                 List<Long> changes) {
        return new Result(outcome, connection, phase, cause, cleanup, rollback, changes);
    }
}
