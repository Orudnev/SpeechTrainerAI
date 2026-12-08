package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;

import java.util.IdentityHashMap;
import java.util.Map;

/** Keeps engine instances unavailable while a session still needs safe cleanup. */
final class AsrEngineCleanupRegistry {
    private final Map<AsrEngine, AsrSessionRuntimeRegistry.Runtime> unresolved = new IdentityHashMap<>();

    synchronized boolean quarantine(AsrSessionRuntimeRegistry.Runtime runtime) {
        AsrSessionRuntimeRegistry.Runtime existing = unresolved.get(runtime.engine);
        if (existing != null && existing != runtime) return false;
        unresolved.put(runtime.engine, runtime);
        return true;
    }

    void stopOnce(AsrSessionRuntimeRegistry.Runtime runtime) {
        synchronized (this) {
            if (runtime.stopAttempted.get()) {
                if (runtime.stopFailure != null) {
                    throw new IllegalStateException("stopRecognition previously failed for session "
                            + runtime.sessionId + ": " + runtime.stopFailure);
                }
                return;
            }
            AsrSessionRuntimeRegistry.Runtime existing = unresolved.get(runtime.engine);
            if (existing != null && existing != runtime) {
                throw new IllegalStateException("Another session still owns cleanup for engine " + runtime.engineId);
            }
            unresolved.put(runtime.engine, runtime);
            if (!runtime.stopAttempted.compareAndSet(false, true)) {
                if (runtime.stopFailure != null) {
                    throw new IllegalStateException("stopRecognition previously failed for session "
                            + runtime.sessionId + ": " + runtime.stopFailure);
                }
                return;
            }
        }

        try {
            runtime.engine.stopRecognition(runtime.sessionId);
            synchronized (this) {
                runtime.stopSucceeded = true;
                unresolved.remove(runtime.engine, runtime);
            }
        } catch (RuntimeException | Error error) {
            // Keep the instance quarantined; a failed stop is not successful cleanup.
            runtime.stopFailure = error.toString();
            throw error;
        }
    }

    synchronized boolean isQuarantined(AsrEngine engine) { return unresolved.containsKey(engine); }

    synchronized String unresolvedSessionId(AsrEngine engine) {
        AsrSessionRuntimeRegistry.Runtime runtime = unresolved.get(engine);
        return runtime == null ? null : runtime.sessionId;
    }

    synchronized void clearAfterGlobalShutdown() { unresolved.clear(); }
}
