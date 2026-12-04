package com.speechtrainerai.asr;

import android.util.Log;
import com.speechtrainerai.rn_java_connector.RnJavaConnectorModule;

/**
 * Реализация ASR движка на базе Vosk.
 *
 * Vosk НЕ управляет микрофоном сам → needsExternalAudio() = true
 */
public class VoskAsrEngine implements AsrEngine {

    private final String id;

    public VoskAsrEngine(String id) {
        this.id = id;
    }

    @Override
    public String getId() {
        return id;
    }

    @Override
    public boolean needsExternalAudio() {
        return true;
    }

    @Override
    public boolean init() {
        Log.i("VoskAsrEngine", "init()");
        return RnJavaConnectorModule.nativeInit();
    }

    @Override
    public boolean loadModel(String path) {
        Log.i("VoskAsrEngine", "loadModel(): " + path);
        return RnJavaConnectorModule.nativeLoadModel(path);
    }

    @Override
    public boolean startRecognition(String sessionId) {
        Log.i("VoskAsrEngine", "startRecognition() sessionId=" + sessionId);
        return RnJavaConnectorModule.nativeStartRecognition(id, sessionId);
    }

    @Override
    // AIR14: Pass PCM frames from AudioRecord through JNI into native Vosk.
    public void pushAudio(short[] data, int frames, String sessionId) {
        RnJavaConnectorModule.nativePushAudio(id, sessionId, data, frames);
    }

    @Override
    public void stopRecognition(String sessionId) {
        Log.i("VoskAsrEngine", "stopRecognition() sessionId=" + sessionId);
        RnJavaConnectorModule.nativeStopRecognition(sessionId);
        RnJavaConnectorModule.onAsrSessionEnded(id, sessionId, "stopped");
    }

    @Override
    public void shutdown() {
        Log.i("VoskAsrEngine", "shutdown()");
        RnJavaConnectorModule.nativeShutdown();
    }
}
