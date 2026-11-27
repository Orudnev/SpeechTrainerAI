package com.speechtrainerai.siwc;

import java.util.concurrent.Callable;

/** Ensures an expired/interrupted wait cannot launch a queued Custom Tab afterward. */
final class SiwcLaunchGate {
    private boolean expired;

    synchronized boolean runIfOpen(Callable<Boolean> launch) throws Exception {
        if (expired) return false;
        return launch.call();
    }

    synchronized boolean expire(boolean currentResult) {
        expired = true;
        return currentResult;
    }
}
