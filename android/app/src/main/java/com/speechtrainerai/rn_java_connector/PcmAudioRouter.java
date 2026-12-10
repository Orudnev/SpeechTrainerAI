package com.speechtrainerai.rn_java_connector;

import android.util.Log;

import com.speechtrainerai.asr.AsrEngine;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Fans each captured PCM block out to independently bounded external ASR consumers. */
// C01_05: Раздаёт PCM независимым bounded consumers с отдельными worker threads.
final class PcmAudioRouter {
    static final int DEFAULT_CAPACITY = 8;
    static final long WORKER_DRAIN_TIMEOUT_MILLIS = 2000L;
    private static final String TAG = "PcmAudioRouter";

    enum DrainResult { DRAINED, FAILED, TIMED_OUT, INTERRUPTED }
    enum Failure { PUSH_AUDIO_FAILED, WORKER_DRAIN_TIMEOUT, WORKER_DRAIN_INTERRUPTED }
    enum ConsumerState { ACCEPTING, DRAINING, FAILED }
    interface FailureListener { void onFailure(String engineId, String sessionId, Failure failure); }
    interface DeferredCleanup {
        /** Called when the timeout is committed; must only record state and return promptly. */
        default void onDrainTimedOut() { }
        /** Runs after pushAudio has returned, on the consumer worker, before it is released. */
        void onWorkerExit();
    }
    interface WorkerExitListener { void onWorkerExit(String engineId, String sessionId, AsrEngine engine); }

    private static final class Chunk {
        final short[] data;
        final int frames;
        Chunk(short[] data, int frames) { this.data = data; this.frames = frames; }
    }

    private static final class Consumer {
        final String engineId;
        final String sessionId;
        final AsrEngine engine;
        final ArrayDeque<Chunk> queue = new ArrayDeque<>();
        final Thread worker;
        ConsumerState state = ConsumerState.ACCEPTING;
        boolean paused;
        boolean processing;
        boolean workerExited;
        boolean deferredCleanupInvoked;
        DeferredCleanup deferredCleanup;
        boolean failureReported;
        Failure failure;
        long dropped;

        Consumer(String engineId, String sessionId, AsrEngine engine, Runnable work) {
            this.engineId = engineId;
            this.sessionId = sessionId;
            this.engine = engine;
            this.worker = new Thread(work, "AsrPcm-" + sessionId);
            this.worker.setDaemon(true);
        }
    }

    private final Object lock = new Object();
    private final Map<String, Consumer> consumers = new HashMap<>();
    private final int capacity;
    private final long workerDrainTimeoutMillis;
    private final FailureListener failureListener;
    private final WorkerExitListener workerExitListener;
    private boolean closed;

    PcmAudioRouter() { this(DEFAULT_CAPACITY, WORKER_DRAIN_TIMEOUT_MILLIS, (e, s, f) -> { }, (e, s, engine) -> { }); }
    PcmAudioRouter(int capacity) { this(capacity, WORKER_DRAIN_TIMEOUT_MILLIS, (e, s, f) -> { }, (e, s, engine) -> { }); }
    PcmAudioRouter(FailureListener listener) { this(DEFAULT_CAPACITY, WORKER_DRAIN_TIMEOUT_MILLIS, listener, (e, s, engine) -> { }); }
    PcmAudioRouter(FailureListener listener, WorkerExitListener workerExitListener) {
        this(DEFAULT_CAPACITY, WORKER_DRAIN_TIMEOUT_MILLIS, listener, workerExitListener);
    }
    PcmAudioRouter(int capacity, long workerDrainTimeoutMillis, FailureListener listener) {
        this(capacity, workerDrainTimeoutMillis, listener, (e, s, engine) -> { });
    }
    PcmAudioRouter(int capacity, long workerDrainTimeoutMillis, FailureListener listener,
                   WorkerExitListener workerExitListener) {
        if (capacity < 1) throw new IllegalArgumentException("capacity must be positive");
        if (workerDrainTimeoutMillis < 1) throw new IllegalArgumentException("workerDrainTimeoutMillis must be positive");
        this.capacity = capacity;
        this.workerDrainTimeoutMillis = workerDrainTimeoutMillis;
        this.failureListener = listener;
        this.workerExitListener = workerExitListener;
    }

    // C02_10: Registers an independent Training consumer queue and worker for one session.
    boolean register(String engineId, String sessionId, AsrEngine engine) {
        String key = key(engineId, sessionId);
        synchronized (lock) {
            if (closed || consumers.containsKey(key)) return false;
            Consumer[] slot = new Consumer[1];
            Consumer consumer = new Consumer(engineId, sessionId, engine, () -> workLoop(key, slot[0]));
            slot[0] = consumer;
            consumers.put(key, consumer);
            consumer.worker.start();
            return true;
        }
    }

    void beginDraining(String engineId, String sessionId) {
        synchronized (lock) {
            Consumer consumer = consumers.get(key(engineId, sessionId));
            if (consumer != null) synchronized (consumer) {
                if (consumer.state == ConsumerState.ACCEPTING) consumer.state = ConsumerState.DRAINING;
                consumer.notifyAll();
            }
        }
    }

    /** Pauses one consumer, discards queued audio, and waits for its in-flight push to finish. */
    // C02_11: Pauses one consumer, clears its queue, and waits for its active push to finish.
    boolean pause(String engineId, String sessionId) {
        Consumer consumer;
        synchronized (lock) { consumer = consumers.get(key(engineId, sessionId)); }
        if (consumer == null) return false;
        synchronized (consumer) {
            if (consumer.state != ConsumerState.ACCEPTING) return false;
            consumer.paused = true;
            consumer.queue.clear();
            consumer.notifyAll();
            while (consumer.processing) {
                try { consumer.wait(); }
                catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return false;
                }
            }
            return true;
        }
    }

    /** Clears any residual chunks before allowing this consumer to accept audio again. */
    boolean resume(String engineId, String sessionId) {
        Consumer consumer;
        synchronized (lock) { consumer = consumers.get(key(engineId, sessionId)); }
        if (consumer == null) return false;
        synchronized (consumer) {
            if (consumer.state != ConsumerState.ACCEPTING) return false;
            consumer.queue.clear();
            consumer.paused = false;
            consumer.notifyAll();
            return true;
        }
    }

    /** Copies the capture buffer once; all consumer queues share this immutable-by-contract block. */
    void offer(short[] data, int frames) {
        if (frames <= 0) return;
        synchronized (lock) {
            if (closed || consumers.isEmpty()) return;
            short[] copy = new short[frames];
            System.arraycopy(data, 0, copy, 0, frames);
            Chunk chunk = new Chunk(copy, frames);
            for (Consumer consumer : consumers.values()) {
                synchronized (consumer) {
                    if (consumer.state != ConsumerState.ACCEPTING || consumer.paused) continue;
                    if (consumer.queue.size() == capacity) {
                        consumer.queue.removeFirst();
                        consumer.dropped++;
                    }
                    consumer.queue.addLast(chunk);
                    consumer.notifyAll();
                }
            }
        }
    }

    /** Stops accepting new chunks, drains accepted work, then removes the session consumer. */
    DrainResult drainAndRemove(String engineId, String sessionId) {
        return drainAndRemove(engineId, sessionId, null);
    }

    /** A timed out worker owns deferredCleanup until its pushAudio call has returned. */
    DrainResult drainAndRemove(String engineId, String sessionId, DeferredCleanup deferredCleanup) {
        Consumer consumer;
        synchronized (lock) {
            consumer = consumers.get(key(engineId, sessionId));
            if (consumer == null) return DrainResult.DRAINED;
            synchronized (consumer) {
                if (consumer.state == ConsumerState.FAILED
                        && consumer.worker.isAlive()) {
                    if (consumer.failure == Failure.WORKER_DRAIN_TIMEOUT) return DrainResult.TIMED_OUT;
                    if (consumer.failure == Failure.WORKER_DRAIN_INTERRUPTED) return DrainResult.INTERRUPTED;
                }
                if (consumer.state == ConsumerState.ACCEPTING) consumer.state = ConsumerState.DRAINING;
                consumer.notifyAll();
            }
        }
        if (consumer.worker != Thread.currentThread()) {
            try { consumer.worker.join(workerDrainTimeoutMillis); }
            catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                synchronized (consumer) {
                    consumer.state = ConsumerState.FAILED;
                    consumer.failure = Failure.WORKER_DRAIN_INTERRUPTED;
                    consumer.deferredCleanup = deferredCleanup;
                    consumer.queue.clear();
                    consumer.notifyAll();
                }
                reportFailure(consumer, Failure.WORKER_DRAIN_INTERRUPTED);
                return DrainResult.INTERRUPTED;
            }
        }
        boolean timedOut = false;
        if (consumer.worker.isAlive()) {
            int remaining;
            synchronized (consumer) {
                if (!consumer.workerExited) {
                    consumer.state = ConsumerState.FAILED;
                    consumer.failure = Failure.WORKER_DRAIN_TIMEOUT;
                    consumer.deferredCleanup = deferredCleanup;
                    remaining = consumer.queue.size();
                    consumer.queue.clear();
                    consumer.notifyAll();
                    timedOut = true;
                } else {
                    remaining = 0;
                }
            }
            if (timedOut) {
                if (deferredCleanup != null) {
                    try { deferredCleanup.onDrainTimedOut(); }
                    catch (Throwable error) {
                        logFailure("Could not record deferred cleanup engine=" + engineId
                                + " session=" + sessionId, error);
                    }
                }
                logFailure("PCM worker drain timed out engine=" + engineId + " session=" + sessionId
                        + " state=FAILED processing=" + consumer.processing + " queuedChunks=" + remaining, null);
                reportFailure(consumer, Failure.WORKER_DRAIN_TIMEOUT);
                return DrainResult.TIMED_OUT;
            }
        }
        boolean failed;
        synchronized (consumer) { failed = consumer.state == ConsumerState.FAILED; consumer.queue.clear(); }
        synchronized (lock) { consumers.remove(key(engineId, sessionId), consumer); }
        return failed ? DrainResult.FAILED : DrainResult.DRAINED;
    }

    void shutdown() {
        List<Consumer> snapshot;
        synchronized (lock) {
            if (closed && consumers.isEmpty()) return;
            closed = true;
            snapshot = new ArrayList<>(consumers.values());
        }
        for (Consumer consumer : snapshot) drainAndRemove(consumer.engineId, consumer.sessionId);
    }

    long droppedChunks(String engineId, String sessionId) {
        synchronized (lock) {
            Consumer consumer = consumers.get(key(engineId, sessionId));
            if (consumer == null) return 0;
            synchronized (consumer) { return consumer.dropped; }
        }
    }

    int queuedChunks(String engineId, String sessionId) {
        synchronized (lock) {
            Consumer consumer = consumers.get(key(engineId, sessionId));
            if (consumer == null) return 0;
            synchronized (consumer) { return consumer.queue.size(); }
        }
    }

    boolean hasLiveWorkerForEngine(String engineId) {
        synchronized (lock) {
            for (Consumer consumer : consumers.values()) {
                if (consumer.engineId.equals(engineId) && consumer.worker.isAlive()) return true;
            }
            return false;
        }
    }

    boolean hasLiveVoskWorker() {
        synchronized (lock) {
            for (Consumer consumer : consumers.values()) {
                if (consumer.engineId.startsWith("vosk-") && consumer.worker.isAlive()) return true;
            }
            return false;
        }
    }

    boolean hasLiveWorkers() {
        synchronized (lock) {
            for (Consumer consumer : consumers.values()) if (consumer.worker.isAlive()) return true;
            return false;
        }
    }

    List<String> liveWorkerDescriptions() {
        List<String> descriptions = new ArrayList<>();
        synchronized (lock) {
            for (Consumer consumer : consumers.values()) {
                if (!consumer.worker.isAlive()) continue;
                synchronized (consumer) {
                    descriptions.add("engine=" + consumer.engineId + " session=" + consumer.sessionId
                            + " state=" + consumer.state + " processing=" + consumer.processing
                            + " queuedChunks=" + consumer.queue.size());
                }
            }
        }
        return descriptions;
    }

    boolean hasLiveWorkerForEngineInstance(AsrEngine engine) {
        synchronized (lock) {
            for (Consumer consumer : consumers.values()) {
                if (consumer.engine == engine && consumer.worker.isAlive()) return true;
            }
            return false;
        }
    }

    boolean isAccepting(String engineId, String sessionId) {
        synchronized (lock) {
            Consumer consumer = consumers.get(key(engineId, sessionId));
            if (consumer == null) return false;
            synchronized (consumer) { return consumer.state == ConsumerState.ACCEPTING; }
        }
    }

    private void workLoop(String key, Consumer consumer) {
        try {
            while (true) {
                Chunk chunk = null;
                boolean interrupted = false;
                synchronized (consumer) {
                    while (consumer.queue.isEmpty() && consumer.state == ConsumerState.ACCEPTING) {
                        try { consumer.wait(); }
                        catch (InterruptedException e) {
                            interrupted = true;
                            break;
                        }
                    }
                    if (!interrupted) {
                        if (consumer.queue.isEmpty() && consumer.state != ConsumerState.ACCEPTING) return;
                        if (consumer.paused) continue;
                        chunk = consumer.queue.removeFirst();
                        consumer.processing = true;
                    }
                }
                if (interrupted) {
                    failConsumer(consumer, Failure.WORKER_DRAIN_INTERRUPTED);
                    Thread.currentThread().interrupt();
                    return;
                }
                try { consumer.engine.pushAudio(chunk.data, chunk.frames, consumer.sessionId); }
                catch (Throwable error) {
                    logFailure("PCM consumer failed engine=" + consumer.engineId + " session=" + consumer.sessionId, error);
                    failConsumer(consumer, Failure.PUSH_AUDIO_FAILED);
                } finally {
                    synchronized (consumer) { consumer.processing = false; consumer.notifyAll(); }
                }
            }
        } finally {
            DeferredCleanup deferredCleanup = null;
            synchronized (consumer) {
                consumer.workerExited = true;
                if (consumer.state == ConsumerState.FAILED
                        && (consumer.failure == Failure.WORKER_DRAIN_TIMEOUT
                        || consumer.failure == Failure.WORKER_DRAIN_INTERRUPTED)
                        && !consumer.deferredCleanupInvoked) {
                    consumer.deferredCleanupInvoked = true;
                    deferredCleanup = consumer.deferredCleanup;
                }
            }
            if (deferredCleanup != null) {
                try { deferredCleanup.onWorkerExit(); }
                catch (Throwable error) {
                    logFailure("Deferred ASR cleanup failed engine=" + consumer.engineId
                            + " session=" + consumer.sessionId, error);
                }
            }
            synchronized (lock) {
                // A failed consumer stays visible until deferred engine cleanup has returned.
                boolean workerFinished = consumer.state == ConsumerState.DRAINING
                        || (consumer.state == ConsumerState.FAILED
                        && (consumer.failure == Failure.WORKER_DRAIN_TIMEOUT
                        || consumer.failure == Failure.WORKER_DRAIN_INTERRUPTED));
                if (consumers.get(key) == consumer && workerFinished) consumers.remove(key);
            }
            synchronized (consumer) { consumer.queue.clear(); consumer.notifyAll(); }
            try { workerExitListener.onWorkerExit(consumer.engineId, consumer.sessionId, consumer.engine); }
            catch (Throwable error) {
                logFailure("PCM worker exit callback failed engine=" + consumer.engineId
                        + " session=" + consumer.sessionId, error);
            }
        }
    }

    private void failConsumer(Consumer consumer, Failure failure) {
        synchronized (consumer) {
            consumer.state = ConsumerState.FAILED;
            if (consumer.failure == null) consumer.failure = failure;
            consumer.queue.clear();
            consumer.notifyAll();
        }
        reportFailure(consumer, failure);
    }

    private void reportFailure(Consumer consumer, Failure failure) {
        synchronized (consumer) {
            if (consumer.failureReported) return;
            consumer.failureReported = true;
        }
        failureListener.onFailure(consumer.engineId, consumer.sessionId, failure);
    }

    private static void logFailure(String message, Throwable error) {
        try {
            if (error == null) Log.e(TAG, message);
            else Log.e(TAG, message, error);
        } catch (RuntimeException ignored) {
            // Android's local unit-test stub throws when Log is not mocked.
        }
    }

    private static String key(String engineId, String sessionId) { return engineId + '\u0000' + sessionId; }
}
