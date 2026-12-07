package com.speechtrainerai.rn_java_connector;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/** Serial, non-blocking delivery for ASR result and terminal callbacks. */
final class AsrEventDispatcher {
    private static final AtomicInteger THREAD_NUMBER = new AtomicInteger();
    private final Object lock = new Object();
    private ExecutorService executor = newExecutor();

    private static ExecutorService newExecutor() {
        return Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "AsrEventDispatcher-" + THREAD_NUMBER.incrementAndGet());
            thread.setDaemon(true);
            return thread;
        });
    }

    boolean dispatch(Runnable event) {
        synchronized (lock) {
            if (executor == null || executor.isShutdown()) return false;
            executor.execute(event);
            return true;
        }
    }

    void reopen() {
        synchronized (lock) {
            if (executor == null || executor.isShutdown()) executor = newExecutor();
        }
    }

    void shutdownAndAwait(long timeoutMs) {
        ExecutorService toStop;
        synchronized (lock) {
            toStop = executor;
            executor = null;
        }
        if (toStop == null) return;
        toStop.shutdown();
        try {
            if (!toStop.awaitTermination(timeoutMs, TimeUnit.MILLISECONDS)) toStop.shutdownNow();
        } catch (InterruptedException e) {
            toStop.shutdownNow();
            Thread.currentThread().interrupt();
        }
    }

    /** Gracefully closes after every queued event runs; intended for the shutdown worker. */
    void shutdownAndDrain() {
        ExecutorService toStop;
        synchronized (lock) {
            toStop = executor;
            executor = null;
        }
        if (toStop == null) return;
        toStop.shutdown();
        boolean interrupted = false;
        while (true) {
            try {
                if (toStop.awaitTermination(1, TimeUnit.DAYS)) break;
            } catch (InterruptedException e) {
                interrupted = true;
            }
        }
        if (interrupted) Thread.currentThread().interrupt();
    }
}
