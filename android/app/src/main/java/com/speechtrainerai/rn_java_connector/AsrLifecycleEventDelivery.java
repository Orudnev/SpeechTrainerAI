package com.speechtrainerai.rn_java_connector;

/** Serializes lifecycle validation with event delivery. Lock order is lifecycle then audio. */
final class AsrLifecycleEventDelivery {
    interface Generation { long get(); }
    interface Check { boolean get(); }
    interface Action { void run(); }

    private AsrLifecycleEventDelivery() { }

    static boolean deliver(Object lifecycleLock, long eventGeneration, Generation currentGeneration,
                           Check runtimeIsCurrent, Action sendEvent) {
        synchronized (lifecycleLock) {
            if (eventGeneration != currentGeneration.get() || !runtimeIsCurrent.get()) return false;
            sendEvent.run();
            return true;
        }
    }

    static boolean deliverTerminal(Object lifecycleLock, Object audioLock, long eventGeneration,
                                   Generation currentGeneration, Check runtimeIsCurrent,
                                   Check markStopped, Action sendEvent) {
        synchronized (lifecycleLock) {
            if (eventGeneration != currentGeneration.get() || !runtimeIsCurrent.get()) return false;
            synchronized (audioLock) {
                if (eventGeneration != currentGeneration.get() || !runtimeIsCurrent.get()
                        || !markStopped.get()) return false;
            }
            sendEvent.run();
            return true;
        }
    }
}
