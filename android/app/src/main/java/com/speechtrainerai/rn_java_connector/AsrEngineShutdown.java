package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;
import com.speechtrainerai.asr.AsrEngineManager;

import java.util.ArrayList;
import java.util.List;

/** Runs engine shutdown only after the caller confirms that the relevant PCM workers are idle. */
final class AsrEngineShutdown {
    interface EngineLookup { AsrEngine get(String engineId); }
    interface WorkerProbe {
        boolean hasWorker(AsrEngine engine);
        boolean hasAnyVoskWorker();
    }

    static final class Result {
        final boolean complete;
        final boolean voskShutdownPerformed;
        final List<String> failures;
        Result(boolean complete, boolean voskShutdownPerformed, List<String> failures) {
            this.complete = complete;
            this.voskShutdownPerformed = voskShutdownPerformed;
            this.failures = failures;
        }
    }

    private AsrEngineShutdown() { }

    static Result shutdownAll(AsrEngineManager manager, WorkerProbe workers) {
        return shutdownAll(manager::getEngine, workers);
    }

    static Result shutdownAll(AsrEngineManager manager, WorkerProbe workers,
                              AsrEngineCleanupRegistry sessionEngines) {
        return shutdownAll(manager::getEngine, workers, sessionEngines);
    }

    static Result shutdownAll(EngineLookup engines, WorkerProbe workers,
                              AsrEngineCleanupRegistry sessionEngines) {
        if (sessionEngines.hasUnresolvedSessionInstances()) {
            String failure = "session-owned engines still require cleanup: "
                    + sessionEngines.unresolvedDescription();
            LogSupport.error(failure);
            List<String> failures = new ArrayList<>();
            failures.add(failure);
            return new Result(false, false, failures);
        }
        return shutdownAll(engines, workers);
    }

    static Result shutdownAll(EngineLookup engines, WorkerProbe workers) {
        boolean complete = true;
        boolean voskShutdown = false;
        List<String> failures = new ArrayList<>();
        for (String engineId : new String[]{"vosk-en", "vosk-ru", "openai-en", "openai-ru", "android-en", "android-ru"}) {
            AsrEngine engine = engines.get(engineId);
            if (engine == null) continue;
            if (engineId.startsWith("vosk-")) {
                if (workers.hasAnyVoskWorker()) {
                    LogSupport.error("Skipping native Vosk shutdown while a PCM pushAudio worker is still running");
                    complete = false;
                    if (!failures.contains("vosk-global worker still active")) failures.add("vosk-global worker still active");
                    continue;
                }
                if (!voskShutdown) {
                    try { engine.shutdown(); }
                    catch (RuntimeException | Error error) {
                        LogSupport.error("Vosk shutdown failed", error);
                        complete = false;
                        failures.add(engineId + ": " + error);
                    }
                    voskShutdown = true;
                }
            } else {
                if (workers.hasWorker(engine)) {
                    LogSupport.error("Skipping engine shutdown while PCM worker is still running: " + engineId);
                    complete = false;
                    failures.add(engineId + " worker still active");
                    continue;
                }
                try { engine.shutdown(); }
                catch (RuntimeException | Error error) {
                    LogSupport.error("Engine shutdown failed: " + engineId, error);
                    complete = false;
                    failures.add(engineId + ": " + error);
                }
            }
        }
        return new Result(complete, voskShutdown, failures);
    }

    /** Avoids android.util.Log's throwing local test stub while preserving device diagnostics. */
    private static final class LogSupport {
        static void error(String message) { try { android.util.Log.e("RnJavaConnector", message); } catch (RuntimeException ignored) { } }
        static void error(String message, Throwable error) { try { android.util.Log.e("RnJavaConnector", message, error); } catch (RuntimeException ignored) { } }
    }
}
