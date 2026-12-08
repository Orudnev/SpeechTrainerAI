package com.speechtrainerai.asr;

import org.junit.Test;

import java.lang.reflect.Field;
import java.util.HashMap;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotSame;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

public class AsrEngineManagerSessionTest {
    private static AsrEngineManager managerWith(String id, AsrEngine engine) {
        Map<String, AsrEngine> prototypes = new HashMap<>();
        prototypes.put(id, engine);
        return new AsrEngineManager(prototypes);
    }

    private static final class SharedAndroidEngine implements AsrEngine {
        @Override public String getId() { return "android-en"; }
        @Override public boolean needsExternalAudio() { return false; }
        @Override public boolean init() { return true; }
        @Override public boolean loadModel(String path) { return true; }
        @Override public boolean startRecognition(String sessionId) { return true; }
        @Override public void pushAudio(short[] data, int frames, String sessionId) { }
        @Override public void stopRecognition(String sessionId) { }
        @Override public void shutdown() { }
    }

    private static Object field(Object instance, String name) throws Exception {
        Field field = instance.getClass().getDeclaredField(name);
        field.setAccessible(true);
        return field.get(instance);
    }

    @Test public void voskSessionsHaveIndependentInstancesAndPreparedPaths() throws Exception {
        AsrEngineManager manager = managerWith("vosk-en", new VoskAsrEngine("vosk-en"));
        VoskAsrEngine training = (VoskAsrEngine) manager.createSessionEngine("vosk-en", null);
        VoskAsrEngine command = (VoskAsrEngine) manager.createSessionEngine("vosk-en", null);

        assertNotSame(training, command);
        assertEquals("vosk-en", training.getId());
        assertEquals("vosk-en", command.getId());
        assertTrue(training.loadModel("/models/training"));
        assertTrue(command.loadModel("/models/command"));
        assertEquals("/models/training", field(training, "modelPath"));
        assertEquals("/models/command", field(command, "modelPath"));
    }

    @Test public void openAiSessionsCopyLatestKeyAndRemainIndependent() throws Exception {
        OpenAiRealtimeAsrEngine prototype = new OpenAiRealtimeAsrEngine("openai-en", "en");
        AsrEngineManager manager = managerWith("openai-en", prototype);
        prototype.setApiKey("old-key");
        OpenAiRealtimeAsrEngine created = (OpenAiRealtimeAsrEngine)
                manager.createSessionEngine("openai-en", "key-at-create");
        OpenAiRealtimeAsrEngine otherRole = (OpenAiRealtimeAsrEngine)
                manager.createSessionEngine("openai-en", "key-at-create");

        assertNotSame(prototype, created);
        assertNotSame(created, otherRole);
        assertEquals("openai-en", created.getId());
        assertEquals("key-at-create", field(created, "apiKey"));
        assertEquals("en", field(created, "languageCode"));
        created.setApiKey("key-at-start");
        assertEquals("key-at-start", field(created, "apiKey"));
        assertEquals("key-at-create", field(otherRole, "apiKey"));
        assertNotSame(field(created, "pendingPcm"), field(otherRole, "pendingPcm"));
        assertNotSame(field(created, "partialsByItemId"), field(otherRole, "partialsByItemId"));
    }

    @Test public void androidRecognizerKeepsItsSharedExclusiveInstance() {
        AsrEngine prototype = new SharedAndroidEngine();
        AsrEngineManager manager = managerWith("android-en", prototype);
        assertSame(prototype, manager.createSessionEngine("android-en", null));
        assertFalse(prototype.needsExternalAudio());
    }
}
