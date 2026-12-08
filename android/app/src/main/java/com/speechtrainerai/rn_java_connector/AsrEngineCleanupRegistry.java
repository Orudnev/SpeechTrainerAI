package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;

import java.util.IdentityHashMap;
import java.util.Map;

/** Keeps session engines quarantined until stop and their terminal disposal both succeed. */
final class AsrEngineCleanupRegistry {
    private final Map<AsrEngine, AsrSessionRuntimeRegistry.Runtime> unresolved = new IdentityHashMap<>();

    synchronized boolean quarantine(AsrSessionRuntimeRegistry.Runtime runtime) {
        AsrSessionRuntimeRegistry.Runtime existing = unresolved.get(runtime.engine);
        if (existing != null && existing != runtime) return false;
        unresolved.put(runtime.engine, runtime);
        return true;
    }

    void stopOnce(AsrSessionRuntimeRegistry.Runtime runtime) {
        boolean alreadyStopped = false;
        synchronized (this) {
            if (runtime.stopAttempted.get()) {
                if (runtime.stopFailure != null) {
                    throw new IllegalStateException("stopRecognition previously failed for session "
                            + runtime.sessionId + ": " + runtime.stopFailure);
                }
                alreadyStopped = runtime.stopSucceeded;
                if (!alreadyStopped) return;
            } else {
                AsrSessionRuntimeRegistry.Runtime existing = unresolved.get(runtime.engine);
                if (existing != null && existing != runtime) {
                    throw new IllegalStateException("Another session still owns cleanup for engine " + runtime.engineId);
                }
                unresolved.put(runtime.engine, runtime);
                if (!runtime.stopAttempted.compareAndSet(false, true)) return;
            }
        }
        if (alreadyStopped) { disposeIfReady(runtime); return; }

        try { runtime.engine.stopRecognition(runtime.sessionId); }
        catch (RuntimeException | Error error) {
            // Keep the exact instance quarantined; a failed stop is not successful cleanup.
            runtime.stopFailure = error.toString();
            throw error;
        }
        synchronized (this) {
            runtime.stopSucceeded = true;
            if (!runtime.ownsEngine) unresolved.remove(runtime.engine, runtime);
        }
        disposeIfReady(runtime);
    }

    /** Marks terminal delivery. Owned engines are disposed only after stop has succeeded. */
    void terminal(AsrSessionRuntimeRegistry.Runtime runtime) {
        synchronized (this) {
            runtime.terminalReached = true;
            if (!runtime.stopAttempted.get() && !runtime.engineStartAttempted) {
                runtime.stopSucceeded = true; // Created but never started: shutdown alone is sufficient.
            }
            if (!runtime.ownsEngine && runtime.stopSucceeded) unresolved.remove(runtime.engine, runtime);
        }
        disposeIfReady(runtime);
    }

    /** Disposes a newly created instance when session preparation fails before it is returned. */
    void disposeNeverStarted(AsrSessionRuntimeRegistry.Runtime runtime) {
        synchronized (this) {
            runtime.terminalReached = true;
            runtime.stopSucceeded = true;
            unresolved.put(runtime.engine, runtime);
        }
        disposeIfReady(runtime);
    }

    private void disposeIfReady(AsrSessionRuntimeRegistry.Runtime runtime) {
        synchronized (this) {
            if (!runtime.terminalReached || !runtime.stopSucceeded || runtime.stopFailure != null) return;
            if (!runtime.ownsEngine) {
                unresolved.remove(runtime.engine, runtime);
                return;
            }
            if (runtime.disposeSucceeded) return;
            if (!runtime.disposeAttempted.compareAndSet(false, true)) {
                if (runtime.disposeFailure != null) {
                    throw new IllegalStateException("shutdown previously failed for session "
                            + runtime.sessionId + ": " + runtime.disposeFailure);
                }
                return; // Another thread is currently disposing this exact instance.
            }
            unresolved.put(runtime.engine, runtime);
        }

        try {
            runtime.engine.shutdown();
            synchronized (this) {
                runtime.disposeSucceeded = true;
                unresolved.remove(runtime.engine, runtime);
            }
        } catch (RuntimeException | Error error) {
            runtime.disposeFailure = error.toString();
            throw error; // Retain quarantine so global shutdown cannot pass this failed disposal.
        }
    }

    synchronized boolean isQuarantined(AsrEngine engine) { return unresolved.containsKey(engine); }

    synchronized String unresolvedSessionId(AsrEngine engine) {
        AsrSessionRuntimeRegistry.Runtime runtime = unresolved.get(engine);
        return runtime == null ? null : runtime.sessionId;
    }

    synchronized boolean hasCleanupFailure(AsrEngine engine) {
        AsrSessionRuntimeRegistry.Runtime runtime = unresolved.get(engine);
        return runtime != null && (runtime.stopFailure != null || runtime.disposeFailure != null);
    }

    synchronized boolean hasUnresolvedSessionInstances() { return !unresolved.isEmpty(); }

    synchronized String unresolvedDescription() {
        StringBuilder result = new StringBuilder();
        for (AsrSessionRuntimeRegistry.Runtime runtime : unresolved.values()) {
            if (result.length() > 0) result.append(", ");
            result.append(runtime.engineId).append('/').append(runtime.sessionId);
            if (runtime.stopFailure != null) result.append(" stop=").append(runtime.stopFailure);
            if (runtime.disposeFailure != null) result.append(" shutdown=").append(runtime.disposeFailure);
        }
        return result.toString();
    }

    synchronized void clearAfterGlobalShutdown() {
        if (!unresolved.isEmpty()) {
            throw new IllegalStateException("Session-owned engine cleanup is unresolved: " + unresolvedDescription());
        }
    }
}
