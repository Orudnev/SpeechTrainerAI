package com.speechtrainerai.asr;

import android.util.Log;
import com.speechtrainerai.rn_java_connector.RnJavaConnectorModule;

/**
 * Реализация ASR движка на базе Vosk.
 *
 * Vosk НЕ управляет микрофоном сам → needsExternalAudio() = true
 */
// C01_07: Адаптер Vosk-сессии передаёт PCM и завершает recognizer по sessionId.
public class VoskAsrEngine implements AsrEngine {

    private final String id;
    private volatile String modelPath;

    public VoskAsrEngine(String id) {
        this.id = id;
    }

    public VoskAsrEngine newSessionInstance() {
        return new VoskAsrEngine(id);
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
        if (path == null || path.isEmpty()) return false;
        modelPath = path;
        return true;
    }

    @Override
    public boolean startRecognition(String sessionId) {
        Log.i("VoskAsrEngine", "startRecognition() sessionId=" + sessionId);
        String path = modelPath;
        return path != null && RnJavaConnectorModule.nativeStartRecognition(id, sessionId, path);
    }

    @Override
    // AIR14: Pass PCM frames from AudioRecord through JNI into native Vosk.
    public void pushAudio(short[] data, int frames, String sessionId) {
        RnJavaConnectorModule.nativePushAudio(id, sessionId, data, frames);
    }

    @Override
    public void stopRecognition(String sessionId) {
        Log.i("VoskAsrEngine", "stopRecognition() sessionId=" + sessionId);
        RnJavaConnectorModule.nativeStopRecognition(id, sessionId);
        RnJavaConnectorModule.nativeDestroySession(id, sessionId);
        RnJavaConnectorModule.onAsrSessionEnded(id, sessionId, "stopped");
    }

    @Override
    public void shutdown() {
        Log.i("VoskAsrEngine", "shutdown()");
        // Native sessions are destroyed by stopRecognition; registry shutdown is module-wide.
    }
}
