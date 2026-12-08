package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

public class AsrSessionRuntimeRegistryTest {
    private static final class TestEngine implements AsrEngine {
        private final String id;
        TestEngine(String id) { this.id = id; }
        public String getId() { return id; }
        public boolean needsExternalAudio() { return true; }
        public boolean init() { return true; }
        public boolean loadModel(String path) { return true; }
        public boolean startRecognition(String sessionId) { return true; }
        public void pushAudio(short[] data, int frames, String sessionId) { }
        public void stopRecognition(String sessionId) { }
        public void shutdown() { }
    }

    @Test
    public void trainingAndCommandCanBeActiveAtOnce() {
        AsrSessionRuntimeRegistry registry = new AsrSessionRuntimeRegistry();
        AsrSessionRuntimeRegistry.Runtime training = registry.create("openai-en", "t1",
                AsrSessionRuntimeRegistry.Role.TRAINING, new TestEngine("openai-en"));
        AsrSessionRuntimeRegistry.Runtime command = registry.create("vosk-en", "c1",
                AsrSessionRuntimeRegistry.Role.COMMAND, new TestEngine("vosk-en"));

        assertTrue(registry.activate(training));
        assertTrue(registry.activate(command));
        assertSame(training, registry.getActive(AsrSessionRuntimeRegistry.Role.TRAINING));
        assertSame(command, registry.getActive(AsrSessionRuntimeRegistry.Role.COMMAND));
    }

    @Test
    public void secondActiveRuntimeForRoleIsRejected() {
        AsrSessionRuntimeRegistry registry = new AsrSessionRuntimeRegistry();
        AsrSessionRuntimeRegistry.Runtime first = registry.create("openai-en", "t1",
                AsrSessionRuntimeRegistry.Role.TRAINING, new TestEngine("openai-en"));
        AsrSessionRuntimeRegistry.Runtime second = registry.create("vosk-en", "t2",
                AsrSessionRuntimeRegistry.Role.TRAINING, new TestEngine("vosk-en"));
        assertTrue(registry.activate(first));
        assertFalse(registry.activate(second));
    }

    @Test
    public void trainingAndCommandMayUseDistinctInstancesWithTheSameEngineId() {
        AsrSessionRuntimeRegistry registry = new AsrSessionRuntimeRegistry();
        TestEngine trainingEngine = new TestEngine("vosk-en");
        TestEngine commandEngine = new TestEngine("vosk-en");
        AsrSessionRuntimeRegistry.Runtime training = registry.create("vosk-en", "training",
                AsrSessionRuntimeRegistry.Role.TRAINING, trainingEngine, 1L, true);
        AsrSessionRuntimeRegistry.Runtime command = registry.create("vosk-en", "command",
                AsrSessionRuntimeRegistry.Role.COMMAND, commandEngine, 1L, true);

        assertNotSame(trainingEngine, commandEngine);
        assertTrue(registry.activate(training));
        assertTrue(registry.activate(command));
        assertSame(trainingEngine, registry.get("vosk-en", "training", AsrSessionRuntimeRegistry.Role.TRAINING).engine);
        assertSame(commandEngine, registry.get("vosk-en", "command", AsrSessionRuntimeRegistry.Role.COMMAND).engine);
        assertTrue(training.ownsEngine);
        assertTrue(command.ownsEngine);
    }

    @Test
    public void terminalRemovesOnlyExactRuntimeAndIsIdempotent() {
        AsrSessionRuntimeRegistry registry = new AsrSessionRuntimeRegistry();
        AsrSessionRuntimeRegistry.Runtime oldTraining = registry.create("openai-en", "old",
                AsrSessionRuntimeRegistry.Role.TRAINING, new TestEngine("openai-en"));
        AsrSessionRuntimeRegistry.Runtime command = registry.create("vosk-en", "command",
                AsrSessionRuntimeRegistry.Role.COMMAND, new TestEngine("vosk-en"));
        assertTrue(registry.activate(oldTraining));
        assertTrue(registry.activate(command));
        assertTrue(registry.beginDraining(oldTraining));
        assertTrue(registry.markStopped(oldTraining));

        AsrSessionRuntimeRegistry.Runtime newTraining = registry.create("android-en", "new",
                AsrSessionRuntimeRegistry.Role.TRAINING, new TestEngine("android-en"));
        assertTrue(registry.activate(newTraining));
        assertFalse(registry.markStopped(oldTraining));
        assertSame(newTraining, registry.getActive(AsrSessionRuntimeRegistry.Role.TRAINING));
        assertSame(command, registry.getActive(AsrSessionRuntimeRegistry.Role.COMMAND));
        assertNull(registry.get("openai-en", "old"));
        assertEquals(2, registry.snapshot().size());
    }

    @Test
    public void sameEngineInstanceIsBusyAcrossActiveAndDrainingRolesButDifferentInstanceIsAllowed() {
        AsrSessionRuntimeRegistry registry = new AsrSessionRuntimeRegistry();
        TestEngine shared = new TestEngine("openai-en");
        AsrSessionRuntimeRegistry.Runtime training = registry.create("openai-en", "t1",
                AsrSessionRuntimeRegistry.Role.TRAINING, shared);
        assertTrue(registry.activate(training));
        assertFalse(registry.hasLiveRuntimeForEngineInstance(shared, training));

        assertTrue(registry.beginDraining(training));
        AsrSessionRuntimeRegistry.Runtime commandSameEngine = registry.create("openai-en", "c1",
                AsrSessionRuntimeRegistry.Role.COMMAND, shared);
        assertTrue(registry.hasLiveRuntimeForEngineInstance(commandSameEngine.engine, commandSameEngine));
        assertFalse(registry.activate(commandSameEngine));
        assertTrue(registry.markStopped(commandSameEngine));

        assertTrue(registry.markStopped(training));
        assertFalse(registry.hasLiveRuntimeForEngineInstance(shared, null));
        AsrSessionRuntimeRegistry.Runtime restarted = registry.create("openai-en", "c2",
                AsrSessionRuntimeRegistry.Role.COMMAND, shared);
        assertTrue(registry.activate(restarted));

        TestEngine otherInstance = new TestEngine("openai-en");
        AsrSessionRuntimeRegistry.Runtime trainingOtherEngine = registry.create("openai-en", "t2",
                AsrSessionRuntimeRegistry.Role.TRAINING, otherInstance);
        assertTrue(registry.activate(trainingOtherEngine));
        assertFalse(registry.hasLiveRuntimeForEngineInstance(otherInstance, trainingOtherEngine));
    }
}
