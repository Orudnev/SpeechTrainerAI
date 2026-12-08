package com.speechtrainerai.rn_java_connector;

import java.util.Collection;
import java.util.HashSet;
import java.util.Set;

/** Tracks session terminal events while a module shutdown is in progress. */
final class AsrShutdownCoordinator {
    private final Set<String> waitingForTerminal = new HashSet<>();
    private final Set<String> forcedTerminalDeliveryPending = new HashSet<>();
    private boolean started;
    private boolean cleanupClaimed;
    private boolean completed;
    private int stopCallsInFlight;

    synchronized boolean begin(Collection<String> sessionIds) {
        if (started) return false;
        started = true;
        waitingForTerminal.addAll(sessionIds);
        return true;
    }

    synchronized boolean terminal(String sessionId) {
        boolean terminalWasExpected = waitingForTerminal.remove(sessionId);
        boolean forcedDeliveryWasPending = forcedTerminalDeliveryPending.remove(sessionId);
        return terminalWasExpected || forcedDeliveryWasPending;
    }

    synchronized Set<String> forceTerminalForRemaining() {
        Set<String> remaining = new HashSet<>(waitingForTerminal);
        waitingForTerminal.clear();
        forcedTerminalDeliveryPending.addAll(remaining);
        return remaining;
    }

    synchronized boolean isReady() {
        return started && waitingForTerminal.isEmpty() && !completed;
    }

    synchronized boolean isSessionWaitComplete() { return started && waitingForTerminal.isEmpty(); }

    synchronized boolean hasPendingForcedDeliveries() { return !forcedTerminalDeliveryPending.isEmpty(); }

    synchronized boolean canInitialize() { return !started || completed; }

    synchronized void stopCallStarted() { stopCallsInFlight++; }

    synchronized void stopCallFinished(boolean wasCounted) {
        if (wasCounted && stopCallsInFlight > 0) stopCallsInFlight--;
    }

    synchronized boolean areStopCallsFinished() { return stopCallsInFlight == 0; }

    synchronized boolean claimCleanup() {
        if (!isReady() || cleanupClaimed) return false;
        cleanupClaimed = true;
        return true;
    }

    synchronized void releaseCleanupClaim() {
        if (!completed) cleanupClaimed = false;
    }

    synchronized void complete() { completed = true; }
    synchronized boolean isCompleted() { return completed; }
    synchronized boolean isStarted() { return started; }

    synchronized void reset() {
        if (!completed) throw new IllegalStateException("Cannot reset shutdown before cleanup completes");
        waitingForTerminal.clear();
        forcedTerminalDeliveryPending.clear();
        started = false;
        cleanupClaimed = false;
        completed = false;
        stopCallsInFlight = 0;
    }
}
