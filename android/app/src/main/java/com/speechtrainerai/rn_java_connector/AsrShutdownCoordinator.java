package com.speechtrainerai.rn_java_connector;

import java.util.Collection;
import java.util.HashSet;
import java.util.Set;

/** Tracks session terminal events while a module shutdown is in progress. */
final class AsrShutdownCoordinator {
    private final Set<String> waitingForTerminal = new HashSet<>();
    private boolean started;
    private boolean cleanupClaimed;
    private boolean completed;

    synchronized boolean begin(Collection<String> sessionIds) {
        if (started) return false;
        started = true;
        waitingForTerminal.addAll(sessionIds);
        return true;
    }

    synchronized boolean terminal(String sessionId) {
        return waitingForTerminal.remove(sessionId);
    }

    synchronized Set<String> forceTerminalForRemaining() {
        Set<String> remaining = new HashSet<>(waitingForTerminal);
        waitingForTerminal.clear();
        return remaining;
    }

    synchronized boolean isReady() {
        return started && waitingForTerminal.isEmpty() && !completed;
    }

    synchronized boolean claimCleanup() {
        if (!isReady() || cleanupClaimed) return false;
        cleanupClaimed = true;
        return true;
    }

    synchronized void complete() { completed = true; }
    synchronized boolean isCompleted() { return completed; }
    synchronized boolean isStarted() { return started; }

    synchronized void reset() {
        if (!completed) throw new IllegalStateException("Cannot reset shutdown before cleanup completes");
        waitingForTerminal.clear();
        started = false;
        cleanupClaimed = false;
        completed = false;
    }
}
