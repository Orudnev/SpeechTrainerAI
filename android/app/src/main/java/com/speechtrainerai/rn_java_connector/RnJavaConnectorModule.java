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
    public static native boolean nativeStartRecognition();
    public static native void nativeStopRecognition();
    public static native String nativeGetEngineState();
    public static native void nativePushAudio(short[] data, int frames);

    // ============================================================
    // React context
    // ============================================================

    private static ReactApplicationContext reactContext;

    // ============================================================
    // Engines
    // ============================================================

    private final AsrEngineManager asrManager = new AsrEngineManager();
    private AsrEngine currentEngine = null;
    private String currentModelPath = null;

    // Audio capture owns its own lifecycle and forwards PCM only when ASR is active.
    private AudioCaptureManager audioCaptureManager;
    private final Object audioLock = new Object();
    private volatile boolean moduleInvalidated = false;
    private boolean asrRecognitionActive;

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
        audioCaptureManager = new AudioCaptureManager(ctx, (data, frames) -> {
            AsrEngine engine = currentEngine;
            if (engine != null && asrRecognitionActive && engine.needsExternalAudio()) engine.pushAudio(data, frames);
        }, () -> emitAudioCaptureError("AUDIO_READ_FAILED", "Audio capture stopped unexpectedly"));

        Log.i("TTS", "Initializing TextToSpeech...");

        tts = new TextToSpeech(ctx, status -> {

            if (status == TextToSpeech.SUCCESS) {

                Log.i("TTS", "TTS engine ready");

                tts.setLanguage(localeEn);

                tts.setOnUtteranceProgressListener(
                        new UtteranceProgressListener() {

                            @Override
                            public void onStart(String utteranceId) {
                                Log.i("TTS", "Speech started: " + utteranceId);
                            }

                            @Override
                            public void onDone(String utteranceId) {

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
        p.resolve(nativeInit());
    }

    @ReactMethod
    public void shutdown(Promise p) {
        Log.i("RnJavaConnector", "JS -> shutdown()");
        synchronized (audioLock) {
            audioCaptureManager.stopAudioCapture();
            stopCurrentEngineOnce();
            if (currentEngine != null) { currentEngine.shutdown(); currentEngine = null; }
            nativeShutdown();
        }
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
    @ReactMethod public void startAudioCapture(Promise p) {
        try {
            if (moduleInvalidated) throw new IllegalStateException("Module invalidated");
            if (currentEngine != null && !currentEngine.needsExternalAudio()) throw new IllegalStateException("Selected ASR owns microphone capture");
            audioCaptureManager.startAudioCapture();
            p.resolve(true);
        } catch (Exception e) { p.reject("AUDIO_CAPTURE_START_FAILED", e); }
    }

    @ReactMethod public void stopAudioCapture(Promise p) {
        synchronized (audioLock) {
            audioCaptureManager.stopAudioCapture();
            stopCurrentEngineOnce();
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
                audioCaptureManager.disableAudioForwarding();
                stopCurrentEngineOnce();
                if (audioCaptureManager.isRunning() && !next.needsExternalAudio()) audioCaptureManager.stopAudioCapture();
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

    @ReactMethod public void startRecognition(String engineId, Promise p) {
        synchronized (audioLock) {
            if (moduleInvalidated) { p.reject("MODULE_INVALIDATED", "Module invalidated"); return; }
            if (currentEngine == null || !currentEngine.getId().equals(engineId)) { p.reject("ENGINE_MISMATCH", "Engine not active"); return; }
            if (asrRecognitionActive) { p.resolve(true); return; }
            try {
                AsrEngine engine = currentEngine;
                if (engine.needsExternalAudio()) audioCaptureManager.startAudioCapture();
                boolean ok = engine.startRecognition();
                asrRecognitionActive = ok;
                if (ok && engine.needsExternalAudio()) audioCaptureManager.enableAudioForwarding();
                else if (!ok && engine.needsExternalAudio()) audioCaptureManager.disableAudioForwarding();
                Log.i("RnJavaConnector", "ASR started at " + System.currentTimeMillis() + " engine=" + engineId);
                p.resolve(ok);
            } catch (Exception e) {
                audioCaptureManager.disableAudioForwarding();
                p.reject("START_FAILED", e);
            }
        }
    }

    @ReactMethod public void stopRecognition(String engineId, Promise p) {
        synchronized (audioLock) {
            audioCaptureManager.disableAudioForwarding();
            stopCurrentEngineOnce();
            Log.i("RnJavaConnector", "ASR stopped at " + System.currentTimeMillis());
        }
        p.resolve(null);
    }

    private void stopCurrentEngineOnce() {
        if (currentEngine == null || !asrRecognitionActive) return;
        asrRecognitionActive = false;
        try { currentEngine.stopRecognition(); }
        catch (RuntimeException e) { Log.w("RnJavaConnector", "ASR stop failed", e); }
    }
    private void emitAudioCaptureError(String code, String message) {
        ReactApplicationContext context = getReactApplicationContext();
        if (context == null) return;
        WritableMap payload = Arguments.createMap();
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

    // ============================================================
    // Native callback → JS
    // ============================================================

    public static void onNativeResult(String text) {

        if (reactContext == null) return;

        reactContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                .emit("SpeechResult", text);
    }

    @Override
    public void invalidate() {
        moduleInvalidated = true;
        synchronized (audioLock) {
            audioCaptureManager.disableAudioForwarding();
            stopCurrentEngineOnce();
            audioCaptureManager.stopAudioCapture();
            if (currentEngine != null) { currentEngine.shutdown(); currentEngine = null; }
        }
        if (tts != null) { tts.stop(); tts.shutdown(); tts = null; }
        super.invalidate();
    }
}
