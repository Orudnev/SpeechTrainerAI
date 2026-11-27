package com.speechtrainerai.siwc;

import com.facebook.react.bridge.Promise;

/** Serializes the single active sign-in against sign-out and completion. */
final class SiwcAttemptState {
    private Attempt active;

    synchronized Attempt begin(Promise promise) {
        if (active != null) return null;
        active = new Attempt(promise);
        return active;
    }

    Attempt cancelActive(String code, String message) {
        Attempt attempt;
        synchronized (this) {
            attempt = active;
            if (attempt == null) return null;
            attempt.cancelled = true;
            attempt.settled = true;
            active = null;
        }
        if (attempt.promise != null) attempt.promise.reject(code, message);
        return attempt;
    }

    synchronized boolean isCurrent(Attempt attempt) {
        return active == attempt && !attempt.cancelled && !attempt.settled;
    }

    synchronized boolean runIfCurrent(Attempt attempt, Runnable action) {
        if (!isCurrent(attempt)) return false;
        action.run();
        return true;
    }

    synchronized boolean finish(Attempt attempt) {
        if (!isCurrent(attempt)) return false;
        attempt.settled = true;
        active = null;
        return true;
    }

    synchronized boolean finish(Attempt attempt, Runnable completion) {
        if (!isCurrent(attempt)) return false;
        attempt.settled = true;
        active = null;
        completion.run();
        return true;
    }

    synchronized boolean isActive() { return active != null; }

    static final class Attempt {
        final Promise promise;
        volatile SiwcCallbackServer callbackServer;
        volatile boolean cancelled;
        volatile boolean settled;

        Attempt(Promise promise) { this.promise = promise; }
    }
}
