package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;
import com.speechtrainerai.asr.OpenAiRealtimeAsrEngine;
import com.speechtrainerai.asr.VoskAsrEngine;

/** Applies the latest engine-ID configuration to a session-owned engine immediately before use. */
final class AsrSessionEngineConfiguration {
    private AsrSessionEngineConfiguration() { }

    static boolean apply(AsrEngine engine, String modelPath, String openAiApiKey) {
        if (engine instanceof VoskAsrEngine) {
            return modelPath != null && engine.loadModel(modelPath);
        }
        if (engine instanceof OpenAiRealtimeAsrEngine) {
            ((OpenAiRealtimeAsrEngine) engine).setApiKey(openAiApiKey);
        }
        return true;
    }
}
