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
    private ExecutorService closingExecutor;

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

    boolean reopen() {
        synchronized (lock) {
            if (executor != null && !executor.isShutdown()) return true;
            if (closingExecutor != null && !closingExecutor.isTerminated()) return false;
            closingExecutor = null;
            executor = newExecutor();
            return true;
        }
    }

    void shutdownAndAwait(long timeoutMs) {
        shutdownAndDrain(timeoutMs);
    }

    /** Drains accepted events for a bounded interval, then interrupts and retires the executor. */
    boolean shutdownAndDrain(long timeoutMs) {
        ExecutorService toStop;
        ExecutorService priorClosing;
        synchronized (lock) {
            toStop = executor;
            executor = null;
            if (toStop != null) closingExecutor = toStop;
            priorClosing = closingExecutor;
        }
        if (toStop == null) return priorClosing == null || priorClosing.isTerminated();
        toStop.shutdown();
        boolean terminated = false;
        try {
            terminated = toStop.awaitTermination(Math.max(0, timeoutMs), TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        if (!terminated) toStop.shutdownNow();
        synchronized (lock) {
            if (terminated && closingExecutor == toStop) closingExecutor = null;
        }
        return terminated;
    }

    boolean isRetiredExecutorTerminated() {
        synchronized (lock) { return closingExecutor == null || closingExecutor.isTerminated(); }
    }
}
