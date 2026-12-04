package com.speechtrainerai.rn_java_connector;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.facebook.react.bridge.ReactApplicationContext;

import android.util.Log;
import android.os.Build;

import android.Manifest;
import android.content.pm.PackageManager;
import androidx.core.content.ContextCompat;
import androidx.core.app.ActivityCompat;

import com.facebook.react.modules.core.PermissionAwareActivity;
import com.facebook.react.modules.core.PermissionListener;
import android.app.Activity;

import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import java.util.Locale;
import java.util.UUID;
import org.json.JSONException;
import org.json.JSONObject;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.WritableMap;

import com.speechtrainerai.asr.AsrEngine;
import com.speechtrainerai.asr.AsrEngineManager;
import com.speechtrainerai.asr.OpenAiRealtimeAsrEngine;

public class RnJavaConnectorModule extends ReactContextBaseJavaModule {

    static {
        System.loadLibrary("speechtrainer_jni");
    }

    // ============================================================
    // Native JNI methods
    // ============================================================

    public static native boolean nativeInit();
    public static native void nativeShutdown();

    public static native void nativeFullReset();
    public static native boolean nativeIsInitialized();
    public static native boolean nativeLoadModel(String path);
    public static native boolean nativeStartRecognition(String engineId, String sessionId);
    public static native void nativeStopRecognition(String sessionId);
    public static native String nativeGetEngineState();
    public static native void nativePushAudio(String engineId, String sessionId, short[] data, int frames);

    // ============================================================
    // React context
    // ============================================================

    private static ReactApplicationContext reactContext;
    private static volatile RnJavaConnectorModule moduleInstance;

    // ============================================================
    // Engines
    // ============================================================

    private final AsrEngineManager asrManager = new AsrEngineManager();
    private volatile AsrEngine currentEngine = null;
    private String currentModelPath = null;

    // Audio capture owns its own lifecycle and forwards PCM only when ASR is active.
    private AudioCaptureManager audioCaptureManager;
    private final Object audioLock = new Object();
    private volatile boolean moduleInvalidated = false;
    private volatile boolean asrRecognitionActive;
    private String activeSessionId;
    private final AsrEventDispatcher asrEventDispatcher = new AsrEventDispatcher();

    // ============================================================
    // Permissions
    // ============================================================

    private Promise permissionPromise;
    private PermissionListener permissionListener;

    // ============================================================
    // TTS
    // ============================================================

    private TextToSpeech tts;
    private boolean ttsReady = false;

    private final Locale localeEn = Locale.US;
    private final Locale localeRu = new Locale("ru", "RU");

    // ============================================================
    // Constructor
    // ============================================================

    public RnJavaConnectorModule(ReactApplicationContext ctx) {
        super(ctx);
        reactContext = ctx;
        moduleInstance = this;
        // AIR11: Forward captured PCM only to the selected external-audio engine while ASR is active.
        audioCaptureManager = new AudioCaptureManager(ctx, (data, frames, engineId, sessionId) -> {
            AsrEngine engine = currentEngine;
            if (engine != null && engine.getId().equals(engineId) && asrRecognitionActive
                    && engine.needsExternalAudio()) engine.pushAudio(data, frames, sessionId);
        }, (engineId, sessionId) -> emitAudioCaptureError(engineId, sessionId,
                        "AUDIO_READ_FAILED", "Audio capture stopped unexpectedly"),
                () -> asrRecognitionActive && currentEngine != null && currentEngine.needsExternalAudio());

        Log.i("TTS", "Initializing TextToSpeech...");

        tts = new TextToSpeech(ctx, status -> {

            if (status == TextToSpeech.SUCCESS) {

                Log.i("TTS", "TTS engine ready");

                tts.setLanguage(localeEn);

                tts.setOnUtteranceProgressListener(
                        new UtteranceProgressListener() {

                            @Override
                            public void onStart(String utteranceId) {
                                Log.i("TTS", "Speech started elapsedRealtime=" + android.os.SystemClock.elapsedRealtime()
                                        + " utterance=" + utteranceId);
                            }

                            @Override
                            public void onDone(String utteranceId) {
                                Log.i("TTS", "Speech finished elapsedRealtime=" + android.os.SystemClock.elapsedRealtime()
                                        + " utterance=" + utteranceId);

                                WritableMap map = Arguments.createMap();
                                map.putString("utteranceId", utteranceId);

                                reactContext
                                        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                                        .emit("TtsFinished", map);
                            }

                            @Override
                            public void onError(String utteranceId) {

                                WritableMap map = Arguments.createMap();
                                map.putString("utteranceId", utteranceId);

                                reactContext
                                        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                                        .emit("TtsError", map);
                            }

                            @Override
                            public void onStop(String utteranceId, boolean interrupted) {
                                WritableMap map = Arguments.createMap();
                                map.putString("utteranceId", utteranceId);
                                map.putBoolean("interrupted", interrupted);
                                reactContext
                                        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                                        .emit("TtsStopped", map);
                            }
                        });

                ttsReady = true;

                WritableMap map = Arguments.createMap();
                map.putBoolean("ready", true);

                reactContext
                        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                        .emit("TtsReady", map);

            } else {

                Log.e("TTS", "TTS init failed");
                ttsReady = false;
            }
        });
    }

    public static ReactApplicationContext getAppContext() {
        return reactContext;
    }

    @Override
    public String getName() {
        return "RnJavaConnector";
    }

    // ============================================================
    // Utils
    // ============================================================

    private Locale detectLanguage(String text) {

        for (int i = 0; i < text.length(); i++) {

            char c = text.charAt(i);

            if (c >= 0x0400 && c <= 0x04FF) {
                return localeRu;
            }
        }

        return localeEn;
    }

    // ============================================================
    // BASIC INIT / SHUTDOWN
    // ============================================================

    @ReactMethod
    public void init(Promise p) {
        Log.i("RnJavaConnector", "JS -> init()");
        asrEventDispatcher.reopen();
        p.resolve(nativeInit());
    }

    @ReactMethod
    public void shutdown(Promise p) {
        Log.i("RnJavaConnector", "JS -> shutdown()");
        synchronized (audioLock) {
            stopCurrentEngineOnce();
            if (!audioCaptureManager.stopAudioCapture()) {
                p.reject("AUDIO_STOP_TIMEOUT", "Audio reader is still active; shutdown was not completed");
                return;
            }
            if (currentEngine != null) { currentEngine.shutdown(); currentEngine = null; }
            nativeShutdown();
        }
        asrEventDispatcher.shutdownAndAwait(2000);
        p.resolve(null);
    }

    @ReactMethod
    public void isInitialized(Promise p) {
        p.resolve(nativeIsInitialized());
    }

    // ============================================================
    // MODEL
    // ============================================================

    @ReactMethod
    public void prepareModel(String engineId, Promise p) {

        try {
            String assetFolderName = "vosk-model-small-en-us-0.15";

            if ("vosk-ru".equals(engineId)) {
                assetFolderName = "vosk-model-small-ru-0.22";
            }

            String installedPath =
                    ModelInstaller.installModelIfNeeded(
                            getReactApplicationContext(),
                            assetFolderName
                    );

            p.resolve(installedPath);

        } catch (Exception ex) {
            p.reject("MODEL_INSTALL_ERROR", ex);
        }
    }

    @ReactMethod
    public void loadModel(String path, Promise p) {

        Log.i("RnJavaConnector", "📥 loadModel() requested path=" + path
                + ", currentModelPath(before)=" + currentModelPath
                + ", currentEngine=" + (currentEngine != null ? currentEngine.getId() : "null"));

        currentModelPath = path;

        if (currentEngine != null) {
            currentEngine.loadModel(path);
        } else {
            nativeLoadModel(path);
        }

        Log.i("RnJavaConnector", "✅ loadModel() finished path=" + path
                + ", currentModelPath(after)=" + currentModelPath);

        p.resolve(true);
    }

    @ReactMethod
    public void setOpenAiApiKey(String apiKey, Promise p) {
        AsrEngine openAiEn = asrManager.getEngine("openai-en");
        AsrEngine openAiRu = asrManager.getEngine("openai-ru");

        if (openAiEn instanceof OpenAiRealtimeAsrEngine) {
            ((OpenAiRealtimeAsrEngine) openAiEn).setApiKey(apiKey);
        }

        if (openAiRu instanceof OpenAiRealtimeAsrEngine) {
            ((OpenAiRealtimeAsrEngine) openAiRu).setApiKey(apiKey);
        }

        p.resolve(true);
    }

    // ============================================================
    // PERMISSIONS
    // ============================================================

    @ReactMethod
    public void hasAudioPermission(Promise p) {

        boolean granted =
                ContextCompat.checkSelfPermission(
                        getReactApplicationContext(),
                        Manifest.permission.RECORD_AUDIO
                ) == PackageManager.PERMISSION_GRANTED;

        p.resolve(granted);
    }

    @ReactMethod
    public void requestAudioPermission(Promise p) {

        Activity activity = getCurrentActivity();

        if (!(activity instanceof PermissionAwareActivity)) {
            if (ContextCompat.checkSelfPermission(getReactApplicationContext(), Manifest.permission.RECORD_AUDIO)
                    == PackageManager.PERMISSION_GRANTED) {
                // Bluetooth permission is optional; an unavailable Activity must not
                // turn an already-granted microphone permission into a failure.
                p.resolve(true);
                return;
            }
            p.reject("NO_ACTIVITY", "Activity is not PermissionAware");
            return;
        }

        boolean audioGranted = ContextCompat.checkSelfPermission(activity,
                Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        boolean bluetoothGranted = Build.VERSION.SDK_INT < 31 || ContextCompat.checkSelfPermission(activity,
                Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        if (audioGranted && bluetoothGranted) {

            p.resolve(true);
            return;
        }

        permissionPromise = p;

        permissionListener = (requestCode, permissions, grantResults) -> {

            if (requestCode == 12345 && permissionPromise != null) {

                // RECORD_AUDIO is required. BLUETOOTH_CONNECT is optional and only
                // controls whether AudioInputManager may try a Bluetooth route.
                boolean granted = ContextCompat.checkSelfPermission(activity,
                        Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;

                permissionPromise.resolve(granted);

                permissionPromise = null;
                permissionListener = null;

                return true;
            }

            return false;
        };

        ((PermissionAwareActivity) activity).requestPermissions(
                Build.VERSION.SDK_INT >= 31
                        ? new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.BLUETOOTH_CONNECT}
                        : new String[]{Manifest.permission.RECORD_AUDIO},
                12345,
                permissionListener
        );
    }

    // AUDIO CAPTURE + ENGINE COORDINATION
    // AIR06: Native bridge entry point for explicit external audio capture.
    @ReactMethod public void startAudioCapture(Promise p) {
        synchronized (audioLock) { try {
            if (moduleInvalidated) throw new IllegalStateException("Module invalidated");
            if (currentEngine != null && !currentEngine.needsExternalAudio()) throw new IllegalStateException("Selected ASR owns microphone capture");
            audioCaptureManager.startAudioCapture();
            p.resolve(true);
        } catch (Exception e) { p.reject("AUDIO_CAPTURE_START_FAILED", e); } }
    }

    @ReactMethod public void stopAudioCapture(Promise p) {
        synchronized (audioLock) {
            stopCurrentEngineOnce();
            if (!audioCaptureManager.stopAudioCapture()) {
                p.reject("AUDIO_STOP_TIMEOUT", "Audio reader is still active; capture remains allocated");
                return;
            }
        }
        p.resolve(null);
    }

    @ReactMethod public void setCurrentEngine(String engineId, Promise p) {
        AsrEngine next = asrManager.getEngine(engineId);
        if (next == null) { p.reject("ENGINE_NOT_FOUND", "Unknown engine: " + engineId); return; }
        synchronized (audioLock) {
            if (moduleInvalidated) { p.reject("MODULE_INVALIDATED", "Module invalidated"); return; }
            if (currentEngine == next) { p.resolve(true); return; }
            try {
                stopCurrentEngineOnce();
                if (!next.needsExternalAudio() && audioCaptureManager.hasResources()
                        && !audioCaptureManager.stopAudioCapture()) {
                    p.reject("AUDIO_STOP_TIMEOUT", "Audio reader is still active; engine switch was aborted");
                    return;
                }
                if (currentEngine != null) currentEngine.shutdown();
                currentEngine = next;
                if (!currentEngine.init()) { currentEngine = null; p.reject("ENGINE_INIT_FAILED", "Init failed: " + engineId); return; }
                if (currentModelPath != null && !engineId.startsWith("openai-") && !engineId.startsWith("android-")
                        && !currentEngine.loadModel(currentModelPath)) {
                    p.reject("MODEL_LOAD_FAILED", "Model load failed: " + currentModelPath); return;
                }
                nativeFullReset();
                p.resolve(true);
            } catch (Exception e) { p.reject("ENGINE_SWITCH_FAILED", e); }
        }
    }

    // AIR04/AIR12: Coordinate engine-owned mic capture vs AudioRecord external PCM.
    @ReactMethod public void createRecognitionSession(String engineId, Promise p) {
        synchronized (audioLock) {
            if (moduleInvalidated || currentEngine == null || !currentEngine.getId().equals(engineId)) {
                p.reject("ENGINE_MISMATCH", "Engine not active");
                return;
            }
            p.resolve(UUID.randomUUID().toString());
        }
    }

    @ReactMethod public void startRecognition(String engineId, String sessionId, Promise p) {
        synchronized (audioLock) {
            if (moduleInvalidated) { p.reject("MODULE_INVALIDATED", "Module invalidated"); return; }
            if (currentEngine == null || !currentEngine.getId().equals(engineId)) { p.reject("ENGINE_MISMATCH", "Engine not active"); return; }
            if (asrRecognitionActive) { p.reject("SESSION_ACTIVE", "An ASR session is already active"); return; }
            try {
                AsrEngine engine = currentEngine;
                if (!engine.needsExternalAudio() && audioCaptureManager.hasResources()
                        && !audioCaptureManager.stopAudioCapture()) {
                    p.reject("AUDIO_STOP_TIMEOUT", "AudioRecord is still active; SpeechRecognizer cannot start");
                    return;
                }
                if (engine.needsExternalAudio()) audioCaptureManager.startAudioCapture();
                boolean ok = engine.startRecognition(sessionId);
                if (engine.needsExternalAudio()) {
                    if (ok) {
                        activeSessionId = sessionId;
                        audioCaptureManager.enableAudioForwarding(engineId, sessionId,
                                () -> asrRecognitionActive = true);
                    }
                    else {
                        activeSessionId = null;
                        audioCaptureManager.disableAudioForwarding(() -> asrRecognitionActive = false);
                    }
                } else {
                    activeSessionId = ok ? sessionId : null;
                    asrRecognitionActive = ok;
                }
                Log.i("RnJavaConnector", "ASR started elapsedRealtime=" + android.os.SystemClock.elapsedRealtime()
                        + " engine=" + engineId + " session=" + sessionId);
                if (!ok) onAsrSessionEnded(engineId, sessionId, "start-failed");
                p.resolve(ok);
            } catch (Exception e) {
                audioCaptureManager.disableAudioForwarding(() -> asrRecognitionActive = false);
                activeSessionId = null;
                p.reject("START_FAILED", e);
            }
        }
    }

    @ReactMethod public void stopRecognition(String engineId, Promise p) {
        synchronized (audioLock) {
            stopCurrentEngineOnce();
            Log.i("RnJavaConnector", "ASR stopped elapsedRealtime=" + android.os.SystemClock.elapsedRealtime());
        }
        p.resolve(null);
    }

    @ReactMethod public void stopRecognitionSession(String engineId, String sessionId, Promise p) {
        synchronized (audioLock) {
            if (currentEngine != null && currentEngine.getId().equals(engineId)) {
                stopCurrentEngineOnce(sessionId);
            }
        }
        p.resolve(null);
    }

    // AIR18: Disable PCM forwarding before stopping the selected recognition engine.
    private void stopCurrentEngineOnce() {
        stopCurrentEngineOnce(null);
    }

    private void stopCurrentEngineOnce(String expectedSessionId) {
        if (currentEngine == null || !asrRecognitionActive) return;
        if (expectedSessionId != null && !expectedSessionId.equals(activeSessionId)) return;
        AsrEngine engine = currentEngine;
        String sessionId = activeSessionId;
        audioCaptureManager.disableAudioForwarding(() -> asrRecognitionActive = false);
        try { engine.stopRecognition(sessionId); }
        catch (RuntimeException e) { Log.w("RnJavaConnector", "ASR stop failed", e); }
        activeSessionId = null;
    }
    private void emitAudioCaptureError(String engineId, String sessionId, String code, String message) {
        ReactApplicationContext context = getReactApplicationContext();
        if (context == null) return;
        WritableMap payload = Arguments.createMap();
        if (engineId != null) payload.putString("engineId", engineId);
        if (sessionId != null) payload.putString("sessionId", sessionId);
        payload.putString("code", code);
        payload.putString("message", message);
        context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                .emit("AudioCaptureError", payload);
    }

    // ============================================================
    // TTS API
    // ============================================================

    @ReactMethod
    public void isTtsReady(Promise p) {
        p.resolve(ttsReady);
    }

    @ReactMethod
    public void speak(String text, Promise p) {

        if (!ttsReady || tts == null) {
            p.reject("TTS_NOT_READY", "TTS not ready");
            return;
        }

        Locale lang = detectLanguage(text);
        tts.setLanguage(lang);

        String utteranceId = UUID.randomUUID().toString();

        tts.speak(
                text,
                TextToSpeech.QUEUE_FLUSH,
                null,
                utteranceId
        );

        p.resolve(utteranceId);
    }

    @ReactMethod
    public void stopTts(Promise p) {
        Log.i("TTS", "Stopping TTS at elapsedRealtime=" + android.os.SystemClock.elapsedRealtime());
        if (tts != null) tts.stop();
        p.resolve(null);
    }

    // ============================================================
    // Native callback → JS
    // ============================================================

    // Deliver results with identity captured by the originating engine session.
    public static void onNativeResult(String engineId, String sessionId, String type,
                                      String text, boolean isError, int errorCode) {
        RnJavaConnectorModule module = moduleInstance;
        if (module == null) return;
        module.asrEventDispatcher.dispatch(() -> module.emitNativeResult(
                engineId, sessionId, type, text, isError, errorCode));
    }

    public static void onAsrSessionEnded(String engineId, String sessionId, String reason) {
        RnJavaConnectorModule module = moduleInstance;
        if (module == null) return;
        module.asrEventDispatcher.dispatch(() -> module.deliverSessionEnded(engineId, sessionId, reason));
    }

    private void emitNativeResult(String engineId, String sessionId, String type,
                                  String text, boolean isError, int errorCode) {
        ReactApplicationContext context = getReactApplicationContext();
        if (context == null) return;
        try {
            JSONObject payload = new JSONObject();
            payload.put("engineId", engineId);
            payload.put("sessionId", sessionId);
            payload.put("type", type);
            payload.put("text", text);
            payload.put("isError", isError);
            if (isError) payload.put("errorCode", errorCode);
            context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                    .emit("SpeechResult", payload.toString());
        } catch (JSONException e) {
            Log.e("RnJavaConnector", "Failed to serialize ASR result", e);
        }
    }

    private void deliverSessionEnded(String engineId, String sessionId, String reason) {
        synchronized (audioLock) {
            if (sessionId.equals(activeSessionId) && currentEngine != null
                    && engineId.equals(currentEngine.getId())) {
                audioCaptureManager.disableAudioForwarding(() -> asrRecognitionActive = false);
                asrRecognitionActive = false;
                activeSessionId = null;
            }
        }
        ReactApplicationContext context = getReactApplicationContext();
        if (context == null) return;
        WritableMap payload = Arguments.createMap();
        payload.putString("engineId", engineId);
        payload.putString("sessionId", sessionId);
        payload.putString("reason", reason);
        context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                .emit("AsrSessionEnded", payload);
    }

    @Override
    public void invalidate() {
        moduleInvalidated = true;
        boolean deferDispatcherCleanup = false;
        synchronized (audioLock) {
            stopCurrentEngineOnce();
            if (audioCaptureManager.stopAudioCapture()) {
                if (currentEngine != null) { currentEngine.shutdown(); currentEngine = null; }
            } else {
                deferDispatcherCleanup = true;
                Log.e("RnJavaConnector", "invalidate(): reader still active; deferring engine shutdown until capture cleanup");
                new Thread(() -> {
                    if (audioCaptureManager.awaitStopped()) {
                        synchronized (audioLock) {
                            if (currentEngine != null) { currentEngine.shutdown(); currentEngine = null; }
                            nativeShutdown();
                        }
                        asrEventDispatcher.shutdownAndAwait(2000);
                        clearModuleInstance();
                    }
                }, "AudioCaptureInvalidateCleanup").start();
            }
        }
        if (!deferDispatcherCleanup) {
            asrEventDispatcher.shutdownAndAwait(2000);
            clearModuleInstance();
        }
        if (tts != null) { tts.stop(); tts.shutdown(); tts = null; }
        super.invalidate();
    }

    private void clearModuleInstance() {
        if (moduleInstance == this) moduleInstance = null;
        if (reactContext == getReactApplicationContext()) reactContext = null;
    }
}
