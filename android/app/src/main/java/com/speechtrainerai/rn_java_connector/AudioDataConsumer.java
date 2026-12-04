package com.speechtrainerai.rn_java_connector;

/** Receives fresh PCM16 microphone frames while forwarding is enabled. */
interface AudioDataConsumer {
    void onAudioData(short[] data, int frames, String engineId, String sessionId);
}
