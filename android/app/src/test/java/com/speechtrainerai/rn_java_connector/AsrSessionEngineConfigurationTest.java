package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.OpenAiRealtimeAsrEngine;
import com.speechtrainerai.asr.VoskAsrEngine;
import org.junit.Test;

import java.lang.reflect.Field;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class AsrSessionEngineConfigurationTest {
    private static Object field(Object instance, String name) throws Exception {
        Field field = instance.getClass().getDeclaredField(name);
        field.setAccessible(true);
        return field.get(instance);
    }

    @Test public void latestVoskPathIsAppliedImmediatelyBeforeStart() throws Exception {
        VoskAsrEngine session = new VoskAsrEngine("vosk-en");
        assertTrue(AsrSessionEngineConfiguration.apply(session, "/models/at-create", null));
        assertTrue(AsrSessionEngineConfiguration.apply(session, "/models/at-start", null));
        assertEquals("/models/at-start", field(session, "modelPath"));
        assertFalse(AsrSessionEngineConfiguration.apply(session, null, null));
    }

    @Test public void latestOpenAiKeyIsAppliedImmediatelyBeforeStart() throws Exception {
        OpenAiRealtimeAsrEngine session = new OpenAiRealtimeAsrEngine("openai-en", "en");
        assertTrue(AsrSessionEngineConfiguration.apply(session, null, "key-at-create"));
        assertTrue(AsrSessionEngineConfiguration.apply(session, null, "key-at-start"));
        assertEquals("key-at-start", field(session, "apiKey"));
    }
}
