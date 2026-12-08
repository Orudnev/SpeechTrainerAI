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
    private static final String TAG = "PcmAudioRouter";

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
        boolean accepting = true;
        boolean closing;
        boolean processing;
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
    private boolean closed;

    PcmAudioRouter() { this(DEFAULT_CAPACITY); }
    PcmAudioRouter(int capacity) {
        if (capacity < 1) throw new IllegalArgumentException("capacity must be positive");
        this.capacity = capacity;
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
                consumer.accepting = false;
                consumer.closing = true;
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
                    if (!consumer.accepting || consumer.closing) continue;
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
    boolean drainAndRemove(String engineId, String sessionId) {
        Consumer consumer;
        synchronized (lock) {
            consumer = consumers.get(key(engineId, sessionId));
            if (consumer == null) return true;
            synchronized (consumer) { consumer.accepting = false; consumer.closing = true; consumer.notifyAll(); }
        }
        if (consumer.worker != Thread.currentThread()) {
            try { consumer.worker.join(); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); return false; }
        }
        synchronized (lock) { consumers.remove(key(engineId, sessionId), consumer); }
        synchronized (consumer) { consumer.queue.clear(); }
        return true;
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

    private void workLoop(String key, Consumer consumer) {
        try {
            while (true) {
                Chunk chunk;
                synchronized (consumer) {
                    while (consumer.queue.isEmpty() && !consumer.closing) {
                        try { consumer.wait(); }
                        catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
                    }
                    if (consumer.queue.isEmpty() && consumer.closing) return;
                    chunk = consumer.queue.removeFirst();
                    consumer.processing = true;
                }
                try { consumer.engine.pushAudio(chunk.data, chunk.frames, consumer.sessionId); }
                catch (Throwable error) {
                    Log.e(TAG, "PCM consumer failed engine=" + consumer.engineId + " session=" + consumer.sessionId, error);
                } finally {
                    synchronized (consumer) { consumer.processing = false; consumer.notifyAll(); }
                }
            }
        } finally {
            synchronized (lock) {
                if (consumers.get(key) == consumer && consumer.closing) consumers.remove(key);
            }
            synchronized (consumer) { consumer.queue.clear(); consumer.notifyAll(); }
        }
    }

    private static String key(String engineId, String sessionId) { return engineId + '\u0000' + sessionId; }
}
