package com.speechtrainerai.asr;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Центральный реестр ASR движков.
 *
 * По задаче:
 * количество движков фиксируется в Java слое (hardcoded).
 */
public class AsrEngineManager {

    private final HashMap<String, AsrEngine> engines = new HashMap<>();

    public AsrEngineManager() {

        // Vosk движки
        engines.put("vosk-en", new VoskAsrEngine("vosk-en"));
        engines.put("vosk-ru", new VoskAsrEngine("vosk-ru"));

        // OpenAI Realtime движки
        engines.put("openai-en", new OpenAiRealtimeAsrEngine("openai-en", "en"));
        engines.put("openai-ru", new OpenAiRealtimeAsrEngine("openai-ru", "ru"));

        // Android SpeechRecognizer движки
        engines.put("android-en", new AndroidSpeechRecognizerAsrEngine("android-en", Locale.US));
        engines.put("android-ru", new AndroidSpeechRecognizerAsrEngine("android-ru", new Locale("ru", "RU")));
    }

    AsrEngineManager(Map<String, AsrEngine> prototypes) {
        engines.putAll(prototypes);
    }

    public AsrEngine getEngine(String id) {
        return engines.get(id);
    }

    /** Returns a session-owned engine for external-audio engines; Android capture remains shared. */
    public AsrEngine createSessionEngine(String id, String openAiApiKey) {
        AsrEngine prototype = engines.get(id);
        if (prototype instanceof VoskAsrEngine) {
            return ((VoskAsrEngine) prototype).newSessionInstance();
        }
        if (prototype instanceof OpenAiRealtimeAsrEngine) {
            return ((OpenAiRealtimeAsrEngine) prototype).newSessionInstance(openAiApiKey);
        }
        return prototype;
    }
}
