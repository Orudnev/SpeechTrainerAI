package com.speechtrainerai.rn_java_connector;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.facebook.react.bridge.ReactApplicationContext;

import android.util.Log;
import android.media.AudioRecord;
import android.media.AudioFormat;
import android.media.MediaRecorder;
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
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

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

    // ============================================================
    // AudioRecord
    // ============================================================

    private AudioRecord audioRecord;
    private Thread audioThread;
    private volatile boolean audioRunning = false;
    private final Object audioLock = new Object();
    private final AudioInputManager audioInputManager;
    private final AtomicBoolean routeRecoveryInProgress = new AtomicBoolean(false);
    private final AtomicLong audioGeneration = new AtomicLong(0);
    private volatile boolean moduleInvalidated = false;
    private boolean deferredEngineStop;
    private boolean deferredEngineShutdown;
    private boolean asrRecognitionActive;

    private static final int SAMPLE_RATE = 16000;
    private int audioBufferSize = 0;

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
        audioInputManager = new AudioInputManager(ctx);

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
        nativeShutdown();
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

    // ============================================================
    // ENGINE SWITCH (FULL RESET)
    // ============================================================

    @ReactMethod
    public void setCurrentEngine(String engineId, Promise p) {

        AsrEngine next = asrManager.getEngine(engineId);

        if (next == null) {
            p.reject("ENGINE_NOT_FOUND", "Unknown engine: " + engineId);
            return;
        }

        Log.i("RnJavaConnector", "🔄 Switching engine to: " + engineId);
        audioGeneration.incrementAndGet();

        synchronized (audioLock) {
        if (moduleInvalidated) {
            p.reject("MODULE_INVALIDATED", "Native module is no longer active");
            return;
        }
        try {

            // ============================================================
            // 1) Полностью остановить AudioRecord + thread
            // ============================================================
            if (!fullStopAndRelease()) {
                p.reject("AUDIO_STOP_TIMEOUT", "Audio thread has not stopped; engine switch aborted");
                return;
            }

            // ============================================================
            // 2) Полностью остановить и уничтожить старый движок
            // ============================================================
            if (currentEngine != null) {
                Log.i("RnJavaConnector", "Shutting down previous engine: "
                        + currentEngine.getId());
                shutdownCurrentEngineOnce();
            }

            // ============================================================
            // 3) Активируем новый движок
            // ============================================================
            currentEngine = next;

            // ============================================================
            // 4) Полная инициализация движка заново
            // ============================================================
            Log.i("RnJavaConnector", "Init engine: " + engineId);

            boolean ok = currentEngine.init();

            if (!ok) {
                p.reject("ENGINE_INIT_FAILED", "Init failed: " + engineId);
                return;
            }

            // ============================================================
            // 5) Если модель уже установлена → загружаем заново
            // ============================================================
            if (currentModelPath != null && !"openai-en".equals(engineId) && !"openai-ru".equals(engineId)) {

                Log.i("RnJavaConnector", "Reloading model: " + currentModelPath);

                boolean modelOk = currentEngine.loadModel(currentModelPath);

                if (!modelOk) {
                    p.reject("MODEL_LOAD_FAILED",
                            "Model load failed: " + currentModelPath);
                    return;
                }
            }

            // ============================================================
            // ✅ 6) ВАЖНО: Полный reset состояния Vosk (C++ layer)
            // ============================================================
            Log.i("RnJavaConnector", "Performing native FULL RESET");

            nativeFullReset();

            // ============================================================
            // 7) Готово
            // ============================================================
            Log.i("RnJavaConnector", "✅ Engine switched successfully: " + engineId);

            p.resolve(true);

        } catch (Exception ex) {

            Log.e("RnJavaConnector", "ENGINE_SWITCH_FAILED", ex);

            p.reject("ENGINE_SWITCH_FAILED", ex.toString());
        }
        }
    }


    // ============================================================
    // START / STOP RECOGNITION
    // ============================================================

    @ReactMethod
    public void startRecognition(String engineId, Promise p) {

        Log.i("RnJavaConnector", "🎤 startRecognition() requested engineId=" + engineId
                + ", currentEngine=" + (currentEngine != null ? currentEngine.getId() : "null")
                + ", currentModelPath=" + currentModelPath);

        if (currentEngine == null) {
            p.reject("NO_ENGINE", "Call setCurrentEngine() first");
            return;
        }

        if (!currentEngine.getId().equals(engineId)) {
            p.reject("ENGINE_MISMATCH", "Engine not active");
            return;
        }

        synchronized (audioLock) {
        if (moduleInvalidated) {
            p.reject("MODULE_INVALIDATED", "Native module is no longer active");
            return;
        }
        if (currentEngine == null) {
            p.reject("NO_ENGINE", "Call setCurrentEngine() first");
            return;
        }
        if (!currentEngine.getId().equals(engineId)) {
            p.reject("ENGINE_MISMATCH", "Engine not active");
            return;
        }
        if (audioRunning) {
            p.resolve(true);
            return;
        }
        long generation = audioGeneration.incrementAndGet();
        try {

            if (audioRecord != null && !fullStopAndRelease()) {
                p.reject("AUDIO_STOP_TIMEOUT", "Previous audio thread is still stopping");
                return;
            }

            if (currentEngine.needsExternalAudio()) {
                initAudioRecord();
            }
            if (generation != audioGeneration.get()) {
                fullStopAndRelease();
                p.reject("START_CANCELLED", "Recognition start was superseded");
                return;
            }

            AsrEngine engine = currentEngine;
            boolean ok = engine.startRecognition();
            asrRecognitionActive = ok;
            if (generation != audioGeneration.get()) {
                stopCurrentEngineOnce();
                fullStopAndRelease();
                p.reject("START_CANCELLED", "Recognition start was superseded");
                return;
            }
            if (ok && currentEngine.needsExternalAudio()) {
                startAudioThread(generation);
                if (generation != audioGeneration.get() || !audioRunning) {
                    stopCurrentEngineOnce();
                    fullStopAndRelease();
                    p.reject("START_CANCELLED", "Recognition start was superseded");
                    return;
                }
            }
            if (!ok) fullStopAndRelease();
            p.resolve(ok);

        } catch (Exception ex) {
            if (fullStopAndRelease()) stopCurrentEngineOnce();
            else deferredEngineStop = true;
            p.reject("START_FAILED", ex.toString());
        }
        }
    }

    @ReactMethod
    public void stopRecognition(String engineId, Promise p) {
        audioGeneration.incrementAndGet();
        synchronized (audioLock) {
        boolean stopped = fullStopAndRelease();
        if (stopped) stopCurrentEngineOnce();
        else deferredEngineStop = true;
        if (!stopped) Log.e("RnJavaConnector", "Audio thread still stopping; capture remains blocked until it exits");
        p.resolve(null);
        }
    }

    // ============================================================
    // AudioRecord init with permission check
    // ============================================================

    private void initAudioRecord() {
        if (ContextCompat.checkSelfPermission(getReactApplicationContext(), Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            throw new SecurityException("RECORD_AUDIO permission not granted");
        }
        audioBufferSize = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT);
        if (audioBufferSize <= 0) throw new IllegalStateException("Invalid buffer size");

        boolean bluetoothCandidate = audioInputManager.prepare();
        audioRecord = new AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, audioBufferSize);
        if (audioRecord.getState() != AudioRecord.STATE_INITIALIZED) {
            audioRecord.release();
            audioRecord = null;
            audioInputManager.release();
            throw new IllegalStateException("AudioRecord not initialized");
        }
        if (bluetoothCandidate) {
            audioInputManager.selectPreferredInput(audioRecord);
        }
        audioRecord.startRecording();
        if (bluetoothCandidate) {
            if (!audioInputManager.awaitBluetoothInput(audioRecord, 2000)) {
                Log.w("RnJavaConnector", "Bluetooth route not confirmed; falling back to built-in microphone");
                try { audioRecord.stop(); } catch (RuntimeException ignored) {}
                audioRecord.release();
                audioRecord = null;
                audioInputManager.release();
                audioRecord = new AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, audioBufferSize);
                if (audioRecord.getState() != AudioRecord.STATE_INITIALIZED)
                    throw new IllegalStateException("Fallback AudioRecord not initialized");
                audioRecord.startRecording();
            }
        } else {
            Log.i("RnJavaConnector", "Using built-in microphone (Bluetooth input unavailable)");
        }
    }

    private void startAudioThread(long generation) {
        synchronized (audioLock) {
            if (audioRunning || audioRecord == null || generation != audioGeneration.get() || moduleInvalidated) return;
            final AudioRecord record = audioRecord;
            audioRunning = true;
            audioThread = new Thread(() -> {
                short[] buffer = new short[4000];
                boolean unexpectedExit = false;
                try {
                    while (audioRunning && record == audioRecord && generation == audioGeneration.get()) {
                        int read = record.read(buffer, 0, buffer.length);
                        if (read > 0 && audioRunning) {
                            AsrEngine engine = currentEngine;
                            if (engine != null) engine.pushAudio(buffer, read);
                        } else if (read < 0 && audioRunning) {
                            Log.e("RnJavaConnector", "AudioRecord.read failed: " + read);
                            audioRunning = false;
                            unexpectedExit = true;
                            break;
                        }
                    }
                } catch (RuntimeException e) {
                    Log.e("RnJavaConnector", "Audio capture thread failed", e);
                    if (audioRunning && generation == audioGeneration.get()) {
                        audioRunning = false;
                        unexpectedExit = true;
                    }
                } finally {
                    if (unexpectedExit || !audioRunning) {
                        cleanupCaptureAfterThreadExit(record, Thread.currentThread(), generation, unexpectedExit);
                    }
                }
            }, "AudioRecordThread");
            try {
                audioInputManager.watchBluetoothDisconnect(() -> recoverAfterBluetoothDisconnect(generation));
                audioThread.start();
            } catch (RuntimeException e) {
                audioRunning = false;
                audioInputManager.stopWatchingBluetoothDisconnect();
                audioThread = null;
                throw e;
            }
        }
    }

    private void cleanupCaptureAfterThreadExit(AudioRecord record, Thread exitedThread,
                                               long generation, boolean unexpectedExit) {
        new Thread(() -> {
            try { exitedThread.join(); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
            boolean reportUnexpected = false;
            synchronized (audioLock) {
                if (audioRecord == record && audioThread == exitedThread && !audioRunning) {
                    try { record.release(); } catch (RuntimeException ignored) {}
                    audioRecord = null;
                    audioThread = null;
                    audioInputManager.release();
                    Log.i("RnJavaConnector", "Released AudioRecord after capture thread exit");
                }
                if (unexpectedExit && generation == audioGeneration.get()) {
                    // Invalidate recovery work from the failed capture before stopping ASR.
                    audioGeneration.incrementAndGet();
                    deferredEngineStop = true;
                    reportUnexpected = true;
                }
                finishDeferredEngineLifecycleLocked();
            }
            if (reportUnexpected) emitAudioCaptureError("AUDIO_READ_FAILED", "Audio capture stopped unexpectedly");
        }, "AudioCaptureCleanup").start();
    }

    private void recoverAfterBluetoothDisconnect(long generation) {
        if (!audioRunning || generation != audioGeneration.get()
                || !routeRecoveryInProgress.compareAndSet(false, true)) return;
        new Thread(() -> {
            boolean oldCaptureStopped = false;
            try {
                synchronized (audioLock) {
                if (moduleInvalidated || generation != audioGeneration.get() || !audioRunning) return;
                Log.w("RnJavaConnector", "Recreating AudioRecord after Bluetooth input disconnect");
                if (!fullStopAndRelease()) {
                    deferredEngineStop = true;
                    return;
                }
                oldCaptureStopped = true;
                if (moduleInvalidated || generation != audioGeneration.get()) return;
                if (currentEngine != null && currentEngine.needsExternalAudio()) {
                    initAudioRecord();
                    if (moduleInvalidated || generation != audioGeneration.get()) {
                        fullStopAndRelease();
                        return;
                    }
                    startAudioThread(generation);
                    if (!audioRunning) throw new IllegalStateException("Replacement audio thread did not start");
                    oldCaptureStopped = false;
                    Log.i("RnJavaConnector", "Audio capture resumed with fallback input");
                }
                }
            } catch (Exception e) {
                Log.e("RnJavaConnector", "Could not recover audio after Bluetooth disconnect", e);
                if (oldCaptureStopped) {
                    synchronized (audioLock) {
                        fullStopAndRelease();
                        deferredEngineStop = true;
                        finishDeferredEngineLifecycleLocked();
                    }
                }
            } finally {
                routeRecoveryInProgress.set(false);
            }
        }, "AudioRouteRecovery").start();
    }

    private boolean fullStopAndRelease() {
        // Callers serialize transitions with audioLock. Keep references until read()
        // has exited; a timed-out thread must never overlap a new AudioRecord.
        audioRunning = false;
        final Thread thread = audioThread;
        final AudioRecord record = audioRecord;
        // stop() unblocks a pending blocking read, so it must happen before join().
        if (record != null) {
            try { if (record.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) record.stop(); }
            catch (RuntimeException ignored) {}
        }
        if (thread != null) {
            try {
                thread.join(2000);
                if (thread.isAlive()) {
                    Log.e("RnJavaConnector", "Audio thread did not exit within 2 seconds; retaining AudioRecord and blocking restart");
                    return false;
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                Log.e("RnJavaConnector", "Interrupted while waiting for audio thread; retaining AudioRecord", e);
                return false;
            }
        }
        if (record != null) {
            try { record.release(); } catch (RuntimeException ignored) {}
        }
        audioRecord = null;
        audioThread = null;
        audioInputManager.release();
        finishDeferredEngineLifecycleLocked();
        return true;
    }

    private void finishDeferredEngineLifecycleLocked() {
        if (currentEngine == null) {
            deferredEngineStop = false;
            deferredEngineShutdown = false;
            return;
        }
        if (deferredEngineStop || deferredEngineShutdown) {
            try { stopCurrentEngineOnce(); }
            catch (RuntimeException e) { Log.w("RnJavaConnector", "Deferred ASR stop failed", e); }
            deferredEngineStop = false;
        }
        if (deferredEngineShutdown) {
            shutdownCurrentEngineOnce();
            deferredEngineShutdown = false;
        }
    }

    private void stopCurrentEngineOnce() {
        if (currentEngine == null || !asrRecognitionActive) return;
        AsrEngine engine = currentEngine;
        asrRecognitionActive = false;
        try { engine.stopRecognition(); }
        catch (RuntimeException e) { Log.w("RnJavaConnector", "ASR stop failed", e); }
    }

    private void shutdownCurrentEngineOnce() {
        if (currentEngine == null) return;
        stopCurrentEngineOnce();
        AsrEngine engine = currentEngine;
        currentEngine = null;
        try { engine.shutdown(); }
        catch (RuntimeException e) { Log.w("RnJavaConnector", "ASR shutdown failed", e); }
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
        audioGeneration.incrementAndGet();
        synchronized (audioLock) {
            if (!fullStopAndRelease()) {
                Log.e("RnJavaConnector", "invalidate(): audio thread did not stop; AudioRecord retained until it exits");
                deferredEngineStop = true;
                deferredEngineShutdown = true;
            } else if (currentEngine != null) {
                shutdownCurrentEngineOnce();
            }
        }

        if (tts != null) {
            tts.stop();
            tts.shutdown();
            tts = null;
        }
        super.invalidate();
    }
}
