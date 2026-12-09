package com.speechtrainerai.asr;

import com.speechtrainerai.rn_java_connector.RnJavaConnectorModule;

/** Explicit debug helper for experimenting with a separate grammar constrained Vosk session. */
public final class VoskGrammarDebugSession {
    public static final String ENGINE_ID = "vosk-command-grammar-debug";
    public static final String TEST_GRAMMAR_JSON =
            "[\"listen repeat last word\",\"listen next word\",\"listen previous word\",\"listen pause\"]";

    private VoskGrammarDebugSession() { }

    public static boolean start(String modelPath, String sessionId) {
        return modelPath != null && !modelPath.isEmpty()
                && sessionId != null && !sessionId.isEmpty()
                && RnJavaConnectorModule.nativeInit()
                && RnJavaConnectorModule.nativeStartGrammarRecognition(
                        ENGINE_ID, sessionId, modelPath, TEST_GRAMMAR_JSON);
    }

    public static void pushAudio(short[] pcm16, String sessionId) {
        if (pcm16 != null && pcm16.length > 0 && sessionId != null && !sessionId.isEmpty()) {
            RnJavaConnectorModule.nativePushAudio(ENGINE_ID, sessionId, pcm16, pcm16.length);
        }
    }

    public static void stop(String sessionId) {
        if (sessionId != null && !sessionId.isEmpty()) {
            RnJavaConnectorModule.nativeStopRecognition(ENGINE_ID, sessionId);
            RnJavaConnectorModule.nativeDestroySession(ENGINE_ID, sessionId);
        }
    }
}
