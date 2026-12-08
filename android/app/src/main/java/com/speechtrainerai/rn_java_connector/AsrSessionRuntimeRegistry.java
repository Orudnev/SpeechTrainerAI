package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;

import java.util.ArrayList;
import java.util.EnumMap;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/** Role-aware Java bookkeeping. The referenced AsrEngine may still have engine-specific limits. */
final class AsrSessionRuntimeRegistry {
    enum Role {
        TRAINING("training"), COMMAND("command");
        final String wireValue;
        Role(String wireValue) { this.wireValue = wireValue; }
        static Role fromWireValue(String value) {
            for (Role role : values()) if (role.wireValue.equals(value)) return role;
            return null;
        }
    }

    enum State { CREATED, ACTIVE, DRAINING, STOPPED }

    static final class Runtime {
        final String engineId;
        final String sessionId;
        final Role role;
        final AsrEngine engine;
        final boolean ownsEngine;
        final long lifecycleGeneration;
        final AtomicBoolean stopAttempted = new AtomicBoolean();
        final AtomicBoolean disposeAttempted = new AtomicBoolean();
        volatile String stopFailure;
        volatile String disposeFailure;
        volatile boolean stopSucceeded;
        volatile boolean disposeSucceeded;
        volatile boolean engineStartAttempted;
        volatile boolean terminalReached;
        volatile State state = State.CREATED;
        Runnable terminalTimeout;

        Runtime(String engineId, String sessionId, Role role, AsrEngine engine, long lifecycleGeneration) {
            this(engineId, sessionId, role, engine, lifecycleGeneration, false);
        }

        Runtime(String engineId, String sessionId, Role role, AsrEngine engine,
                long lifecycleGeneration, boolean ownsEngine) {
            this.engineId = engineId;
            this.sessionId = sessionId;
            this.role = role;
            this.engine = engine;
            this.lifecycleGeneration = lifecycleGeneration;
            this.ownsEngine = ownsEngine;
        }
    }

    private final Map<String, Runtime> bySessionId = new HashMap<>();
    private final EnumMap<Role, Runtime> activeByRole = new EnumMap<>(Role.class);

    synchronized Runtime create(String engineId, String sessionId, Role role, AsrEngine engine) {
        return create(engineId, sessionId, role, engine, 0L);
    }

    synchronized Runtime create(String engineId, String sessionId, Role role, AsrEngine engine, long lifecycleGeneration) {
        return create(engineId, sessionId, role, engine, lifecycleGeneration, false);
    }

    synchronized Runtime create(String engineId, String sessionId, Role role, AsrEngine engine,
                                long lifecycleGeneration, boolean ownsEngine) {
        if (bySessionId.containsKey(sessionId)) return null;
        Runtime runtime = new Runtime(engineId, sessionId, role, engine, lifecycleGeneration, ownsEngine);
        bySessionId.put(sessionId, runtime);
        return runtime;
    }

    synchronized Runtime get(String engineId, String sessionId) {
        Runtime runtime = bySessionId.get(sessionId);
        return runtime != null && runtime.engineId.equals(engineId) ? runtime : null;
    }

    synchronized Runtime get(String engineId, String sessionId, Role role) {
        Runtime runtime = get(engineId, sessionId);
        return runtime != null && runtime.role == role ? runtime : null;
    }

    synchronized boolean activate(Runtime runtime) {
        if (runtime == null || bySessionId.get(runtime.sessionId) != runtime
                || runtime.state != State.CREATED || activeByRole.containsKey(runtime.role)
                || hasLiveRuntimeForEngineInstance(runtime.engine, runtime)) return false;
        runtime.state = State.ACTIVE;
        activeByRole.put(runtime.role, runtime);
        return true;
    }

    synchronized boolean beginDraining(Runtime runtime) {
        if (runtime == null || bySessionId.get(runtime.sessionId) != runtime
                || runtime.state != State.ACTIVE) return false;
        runtime.state = State.DRAINING;
        if (activeByRole.get(runtime.role) == runtime) activeByRole.remove(runtime.role);
        return true;
    }

    synchronized boolean cancelCreated(Runtime runtime) {
        if (runtime == null || bySessionId.get(runtime.sessionId) != runtime
                || runtime.state != State.CREATED) return false;
        runtime.state = State.DRAINING;
        return true;
    }

    synchronized boolean markStopped(Runtime runtime) {
        if (runtime == null || bySessionId.get(runtime.sessionId) != runtime) return false;
        runtime.state = State.STOPPED;
        if (activeByRole.get(runtime.role) == runtime) activeByRole.remove(runtime.role);
        bySessionId.remove(runtime.sessionId);
        return true;
    }

    synchronized Runtime getActive(Role role) { return activeByRole.get(role); }

    synchronized List<Runtime> snapshot() { return new ArrayList<>(bySessionId.values()); }

    synchronized boolean hasLiveRuntimeForEngine(String engineId) {
        for (Runtime runtime : bySessionId.values()) {
            if (runtime.engineId.equals(engineId)) return true;
        }
        return false;
    }

    synchronized boolean hasLiveRuntimeForEngineInstance(AsrEngine engine, Runtime except) {
        for (Runtime runtime : bySessionId.values()) {
            if (runtime != except && runtime.engine == engine && runtime.state != State.STOPPED) return true;
        }
        return false;
    }
}
