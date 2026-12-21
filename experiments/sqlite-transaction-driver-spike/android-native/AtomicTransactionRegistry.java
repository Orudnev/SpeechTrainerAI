package spike.sqlite;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Process-local bridge correlation only. It is not a durable receipt,
 * operation identifier, idempotency key, or SQL deduplication mechanism.
 */
public final class AtomicTransactionRegistry {
    private static final int MAX_ENTRIES = 256;

    public static final class Status {
        public final String state;
        public final SQLiteAtomicTransactionExecutor.Result result;

        private Status(String state, SQLiteAtomicTransactionExecutor.Result result) {
            this.state = state;
            this.result = result;
        }
    }

    private static final class Entry {
        SQLiteAtomicTransactionExecutor.Result result;
    }

    private final LinkedHashMap<String, Entry> entries = new LinkedHashMap<>();

    public synchronized boolean register(String requestToken) {
        if (requestToken == null || requestToken.trim().isEmpty()) return false;
        if (entries.containsKey(requestToken) || entries.size() >= MAX_ENTRIES) return false;
        entries.put(requestToken, new Entry());
        return true;
    }

    public synchronized void complete(String requestToken, SQLiteAtomicTransactionExecutor.Result result) {
        Entry entry = entries.get(requestToken);
        if (entry == null) throw new IllegalStateException("atomic request token was not registered");
        if (entry.result != null) throw new IllegalStateException("atomic request already has a terminal result");
        if (result == null) throw new IllegalArgumentException("terminal result is required");
        entry.result = result;
    }

    /** Complete only a still-pending request; never overwrite a terminal result. */
    public synchronized boolean completeIfPending(String requestToken,
            SQLiteAtomicTransactionExecutor.Result result) {
        Entry entry = entries.get(requestToken);
        if (entry == null || entry.result != null || result == null) return false;
        entry.result = result;
        return true;
    }

    /** Remove a request only when native admission failed before SQL execution. */
    public synchronized void reject(String requestToken) {
        Entry entry = entries.get(requestToken);
        if (entry != null && entry.result == null) entries.remove(requestToken);
    }

    public synchronized Status status(String requestToken) {
        Entry entry = entries.get(requestToken);
        if (entry == null) return new Status("unknown-request", null);
        if (entry.result == null) return new Status("pending", null);
        return new Status("terminal", entry.result);
    }

    /** Release a terminal entry after JS has consumed its result. */
    public synchronized void acknowledge(String requestToken) {
        Entry entry = entries.get(requestToken);
        if (entry != null && entry.result != null) entries.remove(requestToken);
    }

    public synchronized int size() {
        return entries.size();
    }
}
