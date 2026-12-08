package com.speechtrainerai.rn_java_connector;

import android.util.Log;

import com.speechtrainerai.asr.AsrEngine;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Fans each captured PCM block out to independently bounded external ASR consumers. */
final class PcmAudioRouter {
    static final int DEFAULT_CAPACITY = 8;
    static final long WORKER_DRAIN_TIMEOUT_MILLIS = 2000L;
    private static final String TAG = "PcmAudioRouter";

    enum DrainResult { DRAINED, FAILED, TIMED_OUT, INTERRUPTED }
    enum Failure { PUSH_AUDIO_FAILED, WORKER_DRAIN_TIMEOUT, WORKER_DRAIN_INTERRUPTED }
    enum ConsumerState { ACCEPTING, DRAINING, FAILED }
    interface FailureListener { void onFailure(String engineId, String sessionId, Failure failure); }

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
        boolean processing;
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
    private boolean closed;

    PcmAudioRouter() { this(DEFAULT_CAPACITY, WORKER_DRAIN_TIMEOUT_MILLIS, (e, s, f) -> { }); }
    PcmAudioRouter(int capacity) { this(capacity, WORKER_DRAIN_TIMEOUT_MILLIS, (e, s, f) -> { }); }
    PcmAudioRouter(FailureListener listener) { this(DEFAULT_CAPACITY, WORKER_DRAIN_TIMEOUT_MILLIS, listener); }
    PcmAudioRouter(int capacity, long workerDrainTimeoutMillis, FailureListener listener) {
        if (capacity < 1) throw new IllegalArgumentException("capacity must be positive");
        if (workerDrainTimeoutMillis < 1) throw new IllegalArgumentException("workerDrainTimeoutMillis must be positive");
        this.capacity = capacity;
        this.workerDrainTimeoutMillis = workerDrainTimeoutMillis;
        this.failureListener = listener;
    }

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
                    if (consumer.state != ConsumerState.ACCEPTING) continue;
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
        Consumer consumer;
        synchronized (lock) {
            consumer = consumers.get(key(engineId, sessionId));
            if (consumer == null) return DrainResult.DRAINED;
            synchronized (consumer) {
                if (consumer.state == ConsumerState.FAILED
                        && consumer.failure == Failure.WORKER_DRAIN_TIMEOUT
                        && consumer.worker.isAlive()) return DrainResult.TIMED_OUT;
                if (consumer.state == ConsumerState.ACCEPTING) consumer.state = ConsumerState.DRAINING;
                consumer.notifyAll();
            }
        }
        if (consumer.worker != Thread.currentThread()) {
            try { consumer.worker.join(workerDrainTimeoutMillis); }
            catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                failConsumer(consumer, Failure.WORKER_DRAIN_INTERRUPTED);
                return DrainResult.INTERRUPTED;
            }
        }
        if (consumer.worker.isAlive()) {
            int remaining;
            synchronized (consumer) {
                consumer.state = ConsumerState.FAILED;
                consumer.failure = Failure.WORKER_DRAIN_TIMEOUT;
                remaining = consumer.queue.size();
                consumer.queue.clear();
                consumer.notifyAll();
            }
            logFailure("PCM worker drain timed out engine=" + engineId + " session=" + sessionId
                    + " state=FAILED processing=" + consumer.processing + " queuedChunks=" + remaining, null);
            reportFailure(consumer, Failure.WORKER_DRAIN_TIMEOUT);
            return DrainResult.TIMED_OUT;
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
            synchronized (lock) {
                // A timed-out consumer stays visible for as long as pushAudio is executing.
                // Once this finally block is reached, it is safe to release the quarantine entry.
                boolean workerFinished = consumer.state == ConsumerState.DRAINING
                        || (consumer.state == ConsumerState.FAILED
                        && consumer.failure == Failure.WORKER_DRAIN_TIMEOUT);
                if (consumers.get(key) == consumer && workerFinished) consumers.remove(key);
            }
            synchronized (consumer) { consumer.queue.clear(); consumer.notifyAll(); }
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
