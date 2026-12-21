package spike.sqlite;

import io.liteglue.SQLiteConnection;
import io.liteglue.SQLiteStatement;

/** Adapter for the patched io.liteglue connector JAR. */
public final class LiteGlueNativeConnectionAdapter implements SQLiteAtomicTransactionExecutor.NativeConnection {
    private final SQLiteConnection connection;

    public LiteGlueNativeConnectionAdapter(SQLiteConnection connection) {
        if (connection == null) throw new IllegalArgumentException("connection required");
        this.connection = connection;
    }

    @Override
    public boolean getAutoCommit() throws Exception {
        return connection.getAutoCommit();
    }

    @Override
    public long getChanges() throws Exception {
        return connection.getChanges();
    }

    @Override
    public SQLiteAtomicTransactionExecutor.NativeStatement prepare(String sql) throws Exception {
        final SQLiteStatement statement = connection.prepareStatement(sql);
        return new SQLiteAtomicTransactionExecutor.NativeStatement() {
            @Override public void bindNull(int position) throws Exception {
                statement.bindNull(position);
            }
            @Override public void bindInteger(int position, int value) throws Exception {
                statement.bindInteger(position, value);
            }
            @Override public void bindLong(int position, long value) throws Exception {
                statement.bindLong(position, value);
            }
            @Override public void bindDouble(int position, double value) throws Exception {
                statement.bindDouble(position, value);
            }
            @Override public void bindText(int position, String value) throws Exception {
                statement.bindTextNativeString(position, value);
            }
            @Override public int getParameterCount() throws Exception {
                return statement.getBindParameterCount();
            }
            @Override public boolean step() throws Exception {
                return statement.step();
            }
            @Override public void close() throws Exception {
                statement.dispose();
            }
        };
    }

    @Override
    public void dispose() throws Exception {
        connection.dispose();
    }
}
