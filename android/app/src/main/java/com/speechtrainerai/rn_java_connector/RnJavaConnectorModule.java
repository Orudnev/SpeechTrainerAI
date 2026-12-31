package com.speechtrainerai.rn_java_connector;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.facebook.react.bridge.ReactApplicationContext;

import android.util.Log;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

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
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import org.json.JSONException;
import org.json.JSONObject;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.WritableMap;

import com.speechtrainerai.asr.AsrEngine;
import com.speechtrainerai.asr.AsrEngineManager;
import com.speechtrainerai.asr.OpenAiRealtimeAsrEngine;
import com.speechtrainerai.asr.VoskAsrEngine;

public class RnJavaConnectorModule extends ReactContextBaseJavaModule {

    private static final class StopAction {
        final Runnable operation;
        final boolean countsTowardStopCalls;
        StopAction(Runnable operation, boolean countsTowardStopCalls) {
            this.operation = operation;
            this.countsTowardStopCalls = countsTowardStopCalls;
        }
    }

    static {
        System.loadLibrary("speechtrainer_jni");
    }

    // ============================================================
    // Native JNI methods
    // ============================================================

    public static native boolean nativeInit();
    public static native void nativeShutdown();

    public static native boolean nativeIsInitialized();
    public static native boolean nativeStartRecognition(String engineId, String sessionId, String modelPath);
    public static native void nativeStopRecognition(String engineId, String sessionId);
    private static native void nativeBeginUtterance(String engineId, String sessionId);
    public static native void nativeDestroySession(String engineId, String sessionId);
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
    private volatile String openAiApiKey;
    private final Set<String> initializedEngineIds = new HashSet<>();
    private final Map<String, String> modelPathsByEngine = new HashMap<>();
    private final AsrSessionRuntimeRegistry sessionRuntimes = new AsrSessionRuntimeRegistry();
    private final AsrEngineCleanupRegistry engineCleanupRegistry = new AsrEngineCleanupRegistry();
    private final Handler sessionLifecycleHandler = new Handler(Looper.getMainLooper());
    private final AsrShutdownCoordinator shutdownCoordinator = new AsrShutdownCoordinator();
    private final Object lifecycleLock = new Object();
    private final List<Promise> shutdownPromises = new ArrayList<>();
    private boolean shuttingDown = false;
    private boolean moduleInitialized = false;
    private volatile long lifecycleGeneration = 0;
    private boolean shutdownCaptureStopped = false;
    private boolean shutdownStopCallsFinished = false;
    private boolean shutdownCleanupRunning = false;
    private boolean shutdownCleanupQuarantined = false;
    private boolean shutdownWorkerExitObserved = false;
    private String shutdownCleanupFailure;
    private static final long SHUTDOWN_DEADLINE_MS = 7000L;
    private static final long DISPATCHER_DRAIN_TIMEOUT_MS = 2000L;

    // Audio capture owns its own lifecycle and forwards PCM only when ASR is active.
    private AudioCaptureManager audioCaptureManager;
    private final PcmAudioRouter pcmAudioRouter;
    private final Object audioLock = new Object();
    private volatile boolean moduleInvalidated = false;
    private volatile String forwardingSessionId;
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
        pcmAudioRouter = new PcmAudioRouter(this::onPcmConsumerFailure, this::onPcmWorkerExit);
        // Capture reads once; the router shares an immutable copy across external ASR consumers.
        audioCaptureManager = new AudioCaptureManager(ctx,
                (data, frames, engineId, sessionId) -> pcmAudioRouter.offer(data, frames),
                this::onAudioCaptureFailure,
                this::hasActiveForwardingRuntime);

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
        synchronized (lifecycleLock) {
            synchronized (audioLock) {
                if (moduleInvalidated || !shutdownCoordinator.canInitialize() || shuttingDown) {
                    p.reject("MODULE_SHUTTING_DOWN", "Cannot initialize while ASR shutdown is still in progress");
                    return;
                }
                if (moduleInitialized) {
                    p.resolve(nativeIsInitialized());
                    return;
                }
            }
            if (!asrEventDispatcher.reopen()) {
                p.reject("DISPATCHER_DRAINING", "Previous ASR event dispatcher has not terminated");
                return;
            }
            synchronized (audioLock) {
                if (shutdownCoordinator.isCompleted()) {
                    shutdownCoordinator.reset();
                    shutdownCaptureStopped = false;
                    shutdownStopCallsFinished = false;
                }
                lifecycleGeneration++;
            }
            boolean initialized = nativeInit();
            synchronized (audioLock) { moduleInitialized = initialized; }
            p.resolve(initialized);
        }
    }

    @ReactMethod
    public void shutdown(Promise p) {
        Log.i("RnJavaConnector", "JS -> shutdown()");
        beginShutdown(p, false);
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
        synchronized (audioLock) {
            if (shuttingDown || moduleInvalidated) { p.reject("MODULE_SHUTTING_DOWN", "Module is shutting down"); return; }
            if (currentEngine == null) {
                p.reject("ENGINE_NOT_FOUND", "Select an engine before loading its model");
                return;
            }
            loadModelForSelectedEngineLocked(currentEngine, path, p);
        }
    }

    @ReactMethod
    public void loadModelForEngine(String engineId, String path, Promise p) {
        synchronized (audioLock) {
            if (shuttingDown || moduleInvalidated) { p.reject("MODULE_SHUTTING_DOWN", "Module is shutting down"); return; }
            AsrEngine engine = asrManager.getEngine(engineId);
            if (engine == null) {
                p.reject("ENGINE_NOT_FOUND", "Unknown engine: " + engineId);
                return;
            }
            loadModelForSelectedEngineLocked(engine, path, p);
        }
    }

    private void loadModelForSelectedEngineLocked(AsrEngine engine, String path, Promise p) {
        if (engineCleanupRegistry.isQuarantined(engine) || pcmAudioRouter.hasLiveWorkerForEngineInstance(engine)) {
            p.reject("ENGINE_CLEANUP_PENDING", "Cannot access an ASR engine with unresolved worker cleanup");
            return;
        }
        String previousPath = modelPathsByEngine.get(engine.getId());
        if (path.equals(previousPath)) {
            p.resolve(true);
            return;
        }
        if (!ensureEngineInitializedLocked(engine)) {
            p.reject("ENGINE_INIT_FAILED", "Init failed: " + engine.getId());
            return;
        }
        if (!engine.loadModel(path)) {
            p.reject("MODEL_LOAD_FAILED", "Model load failed: " + path);
            return;
        }
        modelPathsByEngine.put(engine.getId(), path);
        p.resolve(true);
    }

    private boolean ensureEngineInitializedLocked(AsrEngine engine) {
        if (initializedEngineIds.contains(engine.getId())) return true;
        if (!engine.init()) return false;
        initializedEngineIds.add(engine.getId());
        return true;
    }

    @ReactMethod
    public void setOpenAiApiKey(String apiKey, Promise p) {
        synchronized (audioLock) {
            openAiApiKey = apiKey;
            AsrEngine openAiEn = asrManager.getEngine("openai-en");
            AsrEngine openAiRu = asrManager.getEngine("openai-ru");
            if (openAiEn instanceof OpenAiRealtimeAsrEngine) {
                ((OpenAiRealtimeAsrEngine) openAiEn).setApiKey(apiKey);
            }
            if (openAiRu instanceof OpenAiRealtimeAsrEngine) {
                ((OpenAiRealtimeAsrEngine) openAiRu).setApiKey(apiKey);
            }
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
        synchronized (audioLock) {
            try {
                if (moduleInvalidated || shuttingDown) throw new IllegalStateException("Module is shutting down");
                if (hasLiveAndroidRecognizerRuntime()) {
                    throw new IllegalStateException("Android SpeechRecognizer owns the microphone");
                }
                audioCaptureManager.startAudioCapture();
                p.resolve(true);
            } catch (Exception e) {
                p.reject("AUDIO_CAPTURE_START_FAILED", e);
            }
        }
    }

    @ReactMethod public void stopAudioCapture(Promise p) {
        synchronized (audioLock) {
            if (!audioCaptureManager.stopAudioCapture()) {
                p.reject("AUDIO_STOP_TIMEOUT", "Audio reader is still active; capture remains allocated");
                return;
            }
            forwardingSessionId = null;
        }
        p.resolve(null);
    }

    @ReactMethod public void setCurrentEngine(String engineId, Promise p) {
        AsrEngine next = asrManager.getEngine(engineId);
        if (next == null) { p.reject("ENGINE_NOT_FOUND", "Unknown engine: " + engineId); return; }
        synchronized (audioLock) {
            if (moduleInvalidated || shuttingDown) { p.reject("MODULE_SHUTTING_DOWN", "Module is shutting down"); return; }
            if (engineCleanupRegistry.isQuarantined(next)) {
                p.reject("ENGINE_CLEANUP_PENDING", "The requested ASR engine has unresolved session cleanup");
                return;
            }
            if (pcmAudioRouter.hasLiveWorkerForEngineInstance(next)) {
                p.reject("ENGINE_CLEANUP_PENDING", "The requested ASR engine still has an active PCM worker");
                return;
            }
            if (currentEngine == next) { p.resolve(true); return; }
            try {
                if (currentEngine != null && (engineCleanupRegistry.isQuarantined(currentEngine)
                        || pcmAudioRouter.hasLiveWorkerForEngineInstance(currentEngine))) {
                    p.reject("ENGINE_CLEANUP_PENDING", "The current ASR engine still has unresolved worker cleanup");
                    return;
                }
                if (currentEngine != null && !hasLiveRuntimeForEngine(currentEngine.getId())
                        && !(currentEngine.getId().startsWith("vosk-") && hasLiveVoskRuntime())) {
                    currentEngine.shutdown();
                    initializedEngineIds.remove(currentEngine.getId());
                }
                if (!ensureEngineInitializedLocked(next)) {
                    p.reject("ENGINE_INIT_FAILED", "Init failed: " + engineId);
                    return;
                }
                currentEngine = next;
                p.resolve(true);
            } catch (Exception e) { p.reject("ENGINE_SWITCH_FAILED", e); }
        }
    }

    @ReactMethod public void createRecognitionSession(String engineId, String sessionRole, Promise p) {
        synchronized (audioLock) {
            AsrSessionRuntimeRegistry.Role role = AsrSessionRuntimeRegistry.Role.fromWireValue(sessionRole);
            AsrEngine prototype = asrManager.getEngine(engineId);
            if (moduleInvalidated || shuttingDown || role == null || prototype == null || !initializedEngineIds.contains(engineId)) {
                p.reject("SESSION_CREATE_FAILED", "Engine must be prepared and sessionRole must be training or command");
                return;
            }
            boolean sessionFactoryEngine = prototype instanceof VoskAsrEngine
                    || prototype instanceof OpenAiRealtimeAsrEngine;
            if (!sessionFactoryEngine && engineCleanupRegistry.isQuarantined(prototype)) {
                p.reject("ENGINE_CLEANUP_PENDING", "This ASR engine still has unresolved session cleanup");
                return;
            }
            if (!sessionFactoryEngine && pcmAudioRouter.hasLiveWorkerForEngineInstance(prototype)) {
                p.reject("ENGINE_CLEANUP_PENDING", "This ASR engine still has an active PCM worker");
                return;
            }
            AsrEngine engine = asrManager.createSessionEngine(engineId, openAiApiKey);
            if (engine == null) {
                p.reject("ENGINE_NOT_FOUND", "Unknown engine: " + engineId);
                return;
            }
            String sessionId = UUID.randomUUID().toString();
            boolean ownsEngine = engine != prototype;
            AsrSessionRuntimeRegistry.Runtime runtime = sessionRuntimes.create(
                    engineId, sessionId, role, engine, lifecycleGeneration, ownsEngine);
            if (runtime == null) {
                if (ownsEngine) {
                    try { engine.shutdown(); }
                    catch (RuntimeException | Error error) {
                        Log.e("RnJavaConnector", "Failed to dispose an unregistered session engine", error);
                    }
                }
                p.reject("SESSION_ID_COLLISION", "Could not allocate a unique ASR session");
                return;
            }
            try {
                if (engine instanceof VoskAsrEngine) {
                    String modelPath = modelPathsByEngine.get(engineId);
                    if (!AsrSessionEngineConfiguration.apply(engine, modelPath, openAiApiKey)) {
                        throw new IllegalStateException("Vosk model is not prepared for " + engineId);
                    }
                    // Native Vosk initialization is registry-wide and was performed once per engine ID.
                } else if (engine instanceof OpenAiRealtimeAsrEngine) {
                    if (!engine.init() || !AsrSessionEngineConfiguration.apply(engine,
                            modelPathsByEngine.get(engineId), openAiApiKey)) {
                        throw new IllegalStateException("Could not initialize OpenAI session engine");
                    }
                }
            } catch (RuntimeException | Error error) {
                disposeUnstartedRuntimeLocked(runtime);
                p.reject("SESSION_ENGINE_INIT_FAILED", error);
                return;
            }
            p.resolve(sessionId);
        }
    }

    private void disposeUnstartedRuntimeLocked(AsrSessionRuntimeRegistry.Runtime runtime) {
        engineCleanupRegistry.quarantine(runtime);
        try { engineCleanupRegistry.disposeNeverStarted(runtime); }
        catch (RuntimeException | Error error) {
            Log.e("RnJavaConnector", "Session engine disposal failed before start session=" + runtime.sessionId, error);
        }
        sessionRuntimes.markStopped(runtime);
    }

    private void failCreatedSessionLocked(AsrSessionRuntimeRegistry.Runtime runtime, String reason) {
        if (!sessionRuntimes.cancelCreated(runtime)) return;
        if (!engineCleanupRegistry.quarantine(runtime)) {
            Log.e("RnJavaConnector", "Could not quarantine failed session engine=" + runtime.engineId
                    + " session=" + runtime.sessionId);
        }
        dispatchSessionEnded(runtime, reason);
    }

    @ReactMethod public void startRecognition(String engineId, String sessionId, String sessionRole, Promise p) {
        synchronized (audioLock) {
            if (moduleInvalidated || shuttingDown) { p.reject("MODULE_SHUTTING_DOWN", "Module is shutting down"); return; }
            AsrSessionRuntimeRegistry.Role role = AsrSessionRuntimeRegistry.Role.fromWireValue(sessionRole);
            AsrSessionRuntimeRegistry.Runtime runtime = role == null
                    ? null : sessionRuntimes.get(engineId, sessionId, role);
            if (runtime == null || !runtime.engineId.equals(engineId)
                    || !runtime.sessionId.equals(sessionId) || runtime.role != role) {
                p.reject("ENGINE_SESSION_MISMATCH", "No matching prepared engine session");
                return;
            }
            if (engineCleanupRegistry.isQuarantined(runtime.engine)) {
                p.reject("ENGINE_CLEANUP_PENDING", "This ASR engine still has unresolved session cleanup");
                return;
            }
            if (pcmAudioRouter.hasLiveWorkerForEngineInstance(runtime.engine)) {
                p.reject("ENGINE_CLEANUP_PENDING", "This ASR engine still has an active PCM worker");
                return;
            }
            if (runtime.state != AsrSessionRuntimeRegistry.State.CREATED) {
                p.reject("SESSION_NOT_CREATED", "ASR session has already been started or stopped");
                return;
            }
            if (sessionRuntimes.getActive(role) != null) {
                p.reject("ROLE_SESSION_ACTIVE", "The role already has an active ASR session");
                return;
            }
            if (sessionRuntimes.hasLiveRuntimeForEngineInstance(runtime.engine, runtime)) {
                p.reject("ENGINE_SESSION_BUSY", "This ASR engine instance still has an unfinished session");
                return;
            }
            if (!AsrSessionEngineConfiguration.apply(runtime.engine,
                    modelPathsByEngine.get(engineId), openAiApiKey)) {
                failCreatedSessionLocked(runtime, "session-config-failed");
                p.reject("SESSION_CONFIG_FAILED", "Could not apply current engine configuration");
                return;
            }
            if (!runtime.engine.needsExternalAudio() && hasOtherLiveRuntime(runtime)) {
                p.reject("CAPTURE_MODE_BUSY", "Android SpeechRecognizer retains its exclusive microphone mode");
                return;
            }
            if (runtime.engine.needsExternalAudio() && hasLiveAndroidRecognizerRuntime()) {
                p.reject("CAPTURE_MODE_BUSY", "Android SpeechRecognizer retains its exclusive microphone mode");
                return;
            }

            try {
                if (!runtime.engine.needsExternalAudio() && audioCaptureManager.hasResources()
                        && !audioCaptureManager.stopAudioCapture()) {
                    p.reject("AUDIO_STOP_TIMEOUT", "AudioRecord is still active; SpeechRecognizer cannot start");
                    return;
                }
                if (runtime.engine.needsExternalAudio()) audioCaptureManager.startAudioCapture();
                if (!sessionRuntimes.activate(runtime)) {
                    p.reject("ROLE_SESSION_ACTIVE", "The role already has an active ASR session");
                    return;
                }

                runtime.engineStartAttempted = true;
                boolean ok = runtime.engine.startRecognition(sessionId);
                if (ok && runtime.engine.needsExternalAudio()) {
                    if (!pcmAudioRouter.register(engineId, sessionId, runtime.engine)) {
                        throw new IllegalStateException("Failed to register PCM consumer for session " + sessionId);
                    }
                    forwardingSessionId = sessionId;
                    audioCaptureManager.enableAudioForwarding(engineId, sessionId, () -> { });
                }
                if (!ok) {
                    StopAction action = beginStopRuntimeLocked(runtime);
                    dispatchSessionEnded(runtime, "start-failed");
                    runStopActionDetached(action);
                }
                Log.i("RnJavaConnector", "ASR started elapsedRealtime=" + android.os.SystemClock.elapsedRealtime()
                        + " engine=" + engineId + " role=" + sessionRole + " session=" + sessionId);
                p.resolve(ok);
            } catch (Exception e) {
                stopForwardingForSessionLocked(sessionId);
                if (runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE) {
                    StopAction action = beginStopRuntimeLocked(runtime);
                    dispatchSessionEnded(runtime, "start-failed");
                    runStopActionDetached(action);
                } else {
                    failCreatedSessionLocked(runtime, "start-failed");
                }
                p.reject("START_FAILED", e);
            }
        }
    }

    @ReactMethod public void beginCommandUtterance(String engineId, String sessionId) {
        synchronized (audioLock) {
            AsrSessionRuntimeRegistry.Runtime runtime = sessionRuntimes.get(
                    engineId, sessionId, AsrSessionRuntimeRegistry.Role.COMMAND);
            if (runtime != null && runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE
                    && runtime.engine.needsExternalAudio()) {
                nativeBeginUtterance(engineId, sessionId);
            }
        }
    }

    @ReactMethod public void pauseRecognitionSession(String engineId, String sessionId, String sessionRole, Promise p) {
        AsrSessionRuntimeRegistry.Runtime runtime;
        synchronized (audioLock) {
            AsrSessionRuntimeRegistry.Role role = AsrSessionRuntimeRegistry.Role.fromWireValue(sessionRole);
            runtime = role == null ? null : sessionRuntimes.get(engineId, sessionId, role);
            if (runtime == null || role != AsrSessionRuntimeRegistry.Role.COMMAND
                    || runtime.state != AsrSessionRuntimeRegistry.State.ACTIVE
                    || !runtime.engine.needsExternalAudio()) {
                p.reject("SESSION_PAUSE_UNAVAILABLE", "Only an active external-audio command session can be paused");
                return;
            }
        }
        if (!pcmAudioRouter.pause(engineId, sessionId)) {
            p.reject("SESSION_PAUSE_FAILED", "Could not pause the command PCM consumer");
            return;
        }
        p.resolve(true);
    }

    @ReactMethod public void resumeRecognitionSession(String engineId, String sessionId, String sessionRole, Promise p) {
        AsrSessionRuntimeRegistry.Runtime runtime;
        synchronized (audioLock) {
            AsrSessionRuntimeRegistry.Role role = AsrSessionRuntimeRegistry.Role.fromWireValue(sessionRole);
            runtime = role == null ? null : sessionRuntimes.get(engineId, sessionId, role);
            if (runtime == null || role != AsrSessionRuntimeRegistry.Role.COMMAND
                    || runtime.state != AsrSessionRuntimeRegistry.State.ACTIVE
                    || !runtime.engine.needsExternalAudio()) {
                p.reject("SESSION_RESUME_UNAVAILABLE", "Only an active external-audio command session can be resumed");
                return;
            }
        }
        if (!pcmAudioRouter.resume(engineId, sessionId)) {
            p.reject("SESSION_RESUME_FAILED", "Could not resume the command PCM consumer");
            return;
        }
        p.resolve(true);
    }

    @ReactMethod public void stopRecognition(String engineId, Promise p) {
        StopAction stopAction = null;
        synchronized (audioLock) {
            AsrSessionRuntimeRegistry.Runtime runtime = sessionRuntimes.getActive(
                    AsrSessionRuntimeRegistry.Role.TRAINING);
            if (runtime == null || !runtime.engineId.equals(engineId)) {
                runtime = findActiveRuntimeForEngine(engineId);
            }
            if (runtime != null) stopAction = beginStopRuntimeLocked(runtime);
        }
        runStopAction(stopAction, p);
    }

    @ReactMethod public void stopRecognitionSession(String engineId, String sessionId, String sessionRole, Promise p) {
        StopAction stopAction = null;
        synchronized (audioLock) {
            AsrSessionRuntimeRegistry.Role role = AsrSessionRuntimeRegistry.Role.fromWireValue(sessionRole);
            AsrSessionRuntimeRegistry.Runtime runtime = role == null
                    ? null : sessionRuntimes.get(engineId, sessionId, role);
            if (runtime != null) stopAction = beginStopRuntimeLocked(runtime);
        }
        runStopAction(stopAction, p);
    }

    private void runStopAction(StopAction stopAction, Promise promise) {
        if (stopAction == null) { promise.resolve(null); return; }
        new Thread(() -> {
            try { stopAction.operation.run(); promise.resolve(null); }
            catch (RuntimeException e) { promise.reject("STOP_FAILED", e); }
            finally {
                if (stopAction.countsTowardStopCalls) onStopActionFinished();
            }
        }, "AsrSessionStop").start();
    }

    private void runStopActionDetached(StopAction stopAction) {
        if (stopAction == null) return;
        new Thread(() -> {
            try { stopAction.operation.run(); }
            catch (RuntimeException e) { Log.e("RnJavaConnector", "ASR failure cleanup failed", e); }
            finally { if (stopAction.countsTowardStopCalls) onStopActionFinished(); }
        }, "AsrFailureStop").start();
    }

    private void onPcmConsumerFailure(String engineId, String sessionId, PcmAudioRouter.Failure failure) {
        AsrSessionRuntimeRegistry.Runtime runtime = sessionRuntimes.get(engineId, sessionId);
        if (runtime == null) return;
        if (failure == PcmAudioRouter.Failure.WORKER_DRAIN_TIMEOUT
                || failure == PcmAudioRouter.Failure.WORKER_DRAIN_INTERRUPTED) {
            dispatchSessionEnded(runtime, failure == PcmAudioRouter.Failure.WORKER_DRAIN_TIMEOUT
                    ? "pcm-worker-drain-timeout" : "pcm-worker-drain-interrupted");
            return;
        }
        StopAction action;
        synchronized (audioLock) {
            runtime = sessionRuntimes.get(engineId, sessionId);
            action = runtime != null && runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE
                    ? beginStopRuntimeLocked(runtime) : null;
        }
        if (action != null) {
            dispatchSessionEnded(runtime, "pcm-consumer-failed");
            runStopActionDetached(action);
        }
    }

    private void onPcmWorkerExit(String engineId, String sessionId, AsrEngine engine) {
        String unresolvedSession = engineCleanupRegistry.unresolvedSessionId(engine);
        if (unresolvedSession != null && engineCleanupRegistry.hasCleanupFailure(engine)) {
            Log.e("RnJavaConnector", "PCM worker exited with unresolved engine cleanup engine=" + engineId
                    + " session=" + unresolvedSession + " workerSession=" + sessionId);
        }
        synchronized (audioLock) {
            if (shutdownCleanupRunning) {
                shutdownWorkerExitObserved = true;
                return;
            }
        }
        maybeFinalizeShutdown();
    }

    private void onAudioCaptureFailure(long failedCaptureGeneration) {
        List<AsrSessionRuntimeRegistry.Runtime> affected = new ArrayList<>();
        List<StopAction> actions = new ArrayList<>();
        synchronized (audioLock) {
            long currentGeneration = audioCaptureManager.currentGeneration();
            if (failedCaptureGeneration != currentGeneration || !audioCaptureManager.isCurrentGeneration(failedCaptureGeneration)) {
                Log.i("RnJavaConnector", "Ignoring stale AudioCapture failure generation=" + failedCaptureGeneration);
                return;
            }
            AudioCaptureFailureFanout.dispatch(failedCaptureGeneration, currentGeneration,
                    sessionRuntimes.snapshot(), runtime -> {
                StopAction action = beginStopRuntimeLocked(runtime);
                if (action != null) {
                    affected.add(runtime);
                    actions.add(action);
                }
            });
        }
        for (int i = 0; i < affected.size(); i++) {
            AsrSessionRuntimeRegistry.Runtime runtime = affected.get(i);
            emitAudioCaptureError(runtime.engineId, runtime.sessionId,
                    "AUDIO_READ_FAILED", "Audio capture stopped unexpectedly");
            runStopActionDetached(actions.get(i));
        }
    }

    /** Called with audioLock held; only state changes happen here. */
    private StopAction beginStopRuntimeLocked(AsrSessionRuntimeRegistry.Runtime runtime) {
        if (runtime.state == AsrSessionRuntimeRegistry.State.CREATED) {
            if (!sessionRuntimes.cancelCreated(runtime)) return null;
            if (!engineCleanupRegistry.quarantine(runtime)) {
                Log.e("RnJavaConnector", "Could not quarantine never-started engine session=" + runtime.sessionId);
            }
            return new StopAction(() -> dispatchSessionEnded(runtime, "stopped-before-start"), false);
        }
        if (!sessionRuntimes.beginDraining(runtime)) return null;
        if (!engineCleanupRegistry.quarantine(runtime)) {
            Log.e("RnJavaConnector", "Could not quarantine engine for stopping session=" + runtime.sessionId);
        }
        stopForwardingForSessionLocked(runtime.sessionId);
        runtime.terminalTimeout = () -> dispatchSessionEnded(runtime, "terminal-timeout");
        sessionLifecycleHandler.postDelayed(runtime.terminalTimeout, 3000L);
        shutdownCoordinator.stopCallStarted();
        return new StopAction(() -> {
            if (runtime.engine.needsExternalAudio()) {
                PcmAudioRouter.DrainResult drain = pcmAudioRouter.drainAndRemove(
                        runtime.engineId, runtime.sessionId,
                        () -> engineCleanupRegistry.stopOnce(runtime));
                if (drain == PcmAudioRouter.DrainResult.TIMED_OUT
                        || drain == PcmAudioRouter.DrainResult.INTERRUPTED) {
                    dispatchSessionEnded(runtime, drain == PcmAudioRouter.DrainResult.TIMED_OUT
                            ? "pcm-worker-drain-timeout" : "pcm-worker-drain-interrupted");
                    throw new IllegalStateException("PCM worker did not drain for session " + runtime.sessionId
                            + " result=" + drain); // Never race stopRecognition against an unfinished pushAudio.
                }
                if (drain == PcmAudioRouter.DrainResult.FAILED) {
                    Log.e("RnJavaConnector", "PCM consumer failed before stop; worker exited, stopping session="
                            + runtime.sessionId);
                }
            }
            try { engineCleanupRegistry.stopOnce(runtime); }
            catch (RuntimeException e) {
                Log.w("RnJavaConnector", "ASR stop failed", e);
                dispatchSessionEnded(runtime, "stop-failed");
            }
        }, true);
    }

    private void stopForwardingForSessionLocked(String sessionId) {
        for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
            if (runtime.sessionId.equals(sessionId) && runtime.engine.needsExternalAudio()) {
                pcmAudioRouter.beginDraining(runtime.engineId, runtime.sessionId);
                break;
            }
        }
        if (!hasAnyActiveExternalRuntime()) {
            audioCaptureManager.disableAudioForwarding(() -> forwardingSessionId = null);
        }
    }

    private AsrSessionRuntimeRegistry.Runtime findActiveRuntimeForEngine(String engineId) {
        for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
            if (runtime.engineId.equals(engineId) && runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE) return runtime;
        }
        return null;
    }

    private boolean hasActiveRuntimeForEngine(String engineId) {
        return findActiveRuntimeForEngine(engineId) != null;
    }

    private boolean hasLiveRuntimeForEngine(String engineId) {
        return sessionRuntimes.hasLiveRuntimeForEngine(engineId);
    }

    private boolean hasOtherLiveRuntime(AsrSessionRuntimeRegistry.Runtime except) {
        for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
            if (runtime != except && runtime.state != AsrSessionRuntimeRegistry.State.STOPPED) return true;
        }
        return false;
    }

    private boolean hasLiveVoskRuntime() {
        for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
            if (runtime.engineId.startsWith("vosk-") && runtime.state != AsrSessionRuntimeRegistry.State.STOPPED) return true;
        }
        return false;
    }

    private boolean hasLiveVoskRuntimeForOtherEngine(String engineId) {
        for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
            if (runtime.engineId.startsWith("vosk-") && !runtime.engineId.equals(engineId)
                    && runtime.state != AsrSessionRuntimeRegistry.State.STOPPED) return true;
        }
        return false;
    }

    private boolean hasLiveAndroidRecognizerRuntime() {
        for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
            if (!runtime.engine.needsExternalAudio() && runtime.state != AsrSessionRuntimeRegistry.State.STOPPED) return true;
        }
        return false;
    }

    private boolean hasActiveForwardingRuntime() {
        for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
            if (runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE
                    && runtime.engine.needsExternalAudio()) return true;
        }
        return false;
    }

    private boolean hasAnyActiveExternalRuntime() { return hasActiveForwardingRuntime(); }

    private boolean hasOtherActiveExternalRuntime(AsrSessionRuntimeRegistry.Runtime except) {
        for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
            if (runtime != except && runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE
                    && runtime.engine.needsExternalAudio()) return true;
        }
        return false;
    }

    private void beginShutdown(Promise promise, boolean fromInvalidate) {
        List<StopAction> stopActions = new ArrayList<>();
        boolean alreadyComplete = false;
        boolean retryCleanup = false;
        synchronized (lifecycleLock) {
            synchronized (audioLock) {
                if (fromInvalidate) moduleInvalidated = true;
                if (shutdownCoordinator.isCompleted()) {
                    alreadyComplete = true;
                } else {
                    if (promise != null) shutdownPromises.add(promise);
                    if (shuttingDown) {
                        if (!shutdownCleanupQuarantined) return;
                        shutdownCleanupQuarantined = false;
                        shutdownCleanupFailure = null;
                        retryCleanup = true;
                    } else {
                        shuttingDown = true;
                        moduleInitialized = false;
                        audioCaptureManager.disableAudioForwarding(() -> forwardingSessionId = null);
                        List<AsrSessionRuntimeRegistry.Runtime> runtimes = sessionRuntimes.snapshot();
                        List<String> sessionIds = new ArrayList<>();
                        for (AsrSessionRuntimeRegistry.Runtime runtime : runtimes) sessionIds.add(runtime.sessionId);
                        shutdownCoordinator.begin(sessionIds);
                        for (AsrSessionRuntimeRegistry.Runtime runtime : runtimes) {
                            if (runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE
                                    || runtime.state == AsrSessionRuntimeRegistry.State.CREATED) {
                                StopAction action = beginStopRuntimeLocked(runtime);
                                if (action != null) stopActions.add(action);
                            }
                        }
                        sessionLifecycleHandler.postDelayed(this::forceShutdownTimeout, SHUTDOWN_DEADLINE_MS);
                    }
                }
            }
        }
        if (alreadyComplete) {
            if (promise != null) promise.resolve(null);
            if (fromInvalidate) clearModuleInstance();
            return;
        }
        if (retryCleanup) {
            maybeFinalizeShutdown();
            return;
        }

        new Thread(() -> {
            for (StopAction stopAction : stopActions) {
                try { stopAction.operation.run(); }
                catch (RuntimeException e) { Log.w("RnJavaConnector", "ASR stop request failed during shutdown", e); }
                finally {
                    if (stopAction.countsTowardStopCalls) onStopActionFinished();
                }
            }
            synchronized (audioLock) { shutdownStopCallsFinished = shutdownCoordinator.areStopCallsFinished(); }
            maybeFinalizeShutdown();
        }, "AsrShutdownStopRequests").start();

        new Thread(() -> {
            boolean stopped = audioCaptureManager.stopAudioCapture();
            if (!stopped) stopped = audioCaptureManager.awaitStopped();
            if (!stopped) Log.e("RnJavaConnector", "Audio capture did not report stopped during shutdown");
            synchronized (audioLock) { shutdownCaptureStopped = stopped; }
            maybeFinalizeShutdown();
        }, "AsrShutdownCapture").start();
    }

    private void onStopActionFinished() {
        shutdownCoordinator.stopCallFinished(true);
        synchronized (audioLock) {
            if (shuttingDown && shutdownCoordinator.areStopCallsFinished()) shutdownStopCallsFinished = true;
        }
        maybeFinalizeShutdown();
    }

    private void forceShutdownTimeout() {
        Set<String> remainingSessionIds = shutdownCoordinator.forceTerminalForRemaining();
        List<AsrSessionRuntimeRegistry.Runtime> remaining = sessionRuntimes.snapshot();
        Log.w("RnJavaConnector", "ASR shutdown deadline expired; forcing terminal delivery for "
                + remainingSessionIds.size() + " sessions");
        Set<String> foundRuntimeIds = new HashSet<>();
        for (AsrSessionRuntimeRegistry.Runtime runtime : remaining) {
            if (!remainingSessionIds.contains(runtime.sessionId)) continue;
            foundRuntimeIds.add(runtime.sessionId);
            boolean queued = asrEventDispatcher.dispatch(() -> deliverSessionEnded(runtime, "shutdown-timeout"));
            if (!queued) {
                Log.e("RnJavaConnector", "Dispatcher rejected forced terminal delivery for " + runtime.sessionId);
                shutdownCoordinator.terminal(runtime.sessionId);
            }
        }
        for (String sessionId : remainingSessionIds) {
            if (!foundRuntimeIds.contains(sessionId)) shutdownCoordinator.terminal(sessionId);
        }
        // Capture stop disables forwarding before it can return false. Never mark
        // engine stop calls complete here; only their counted actions can do that.
        synchronized (audioLock) {
            shutdownStopCallsFinished = shutdownCoordinator.areStopCallsFinished();
            shutdownCaptureStopped = true;
        }
        maybeFinalizeShutdown();
    }

    private void maybeFinalizeShutdown() {
        synchronized (audioLock) {
            if (!shutdownCaptureStopped || !shutdownStopCallsFinished || shutdownCleanupRunning
                    || !shutdownCoordinator.claimCleanup()) return;
            shutdownCleanupRunning = true;
            sessionLifecycleHandler.removeCallbacksAndMessages(null);
        }
        new Thread(() -> {
            boolean completed = false;
            try {
                pcmAudioRouter.shutdown();
                if (pcmAudioRouter.hasLiveWorkers()) {
                    shutdownCleanupFailure = "PCM workers still active: " + pcmAudioRouter.liveWorkerDescriptions();
                    Log.e("RnJavaConnector", "ASR cleanup remains quarantined: " + shutdownCleanupFailure);
                    return;
                }
                AsrEngineShutdown.Result result = shutdownAllEngines();
                if (!result.complete) {
                    shutdownCleanupFailure = "Engine shutdown incomplete: " + result.failures;
                    Log.e("RnJavaConnector", "ASR cleanup remains quarantined: " + shutdownCleanupFailure);
                    return;
                }
                nativeShutdown();
                initializedEngineIds.clear();
                modelPathsByEngine.clear();
                engineCleanupRegistry.clearAfterGlobalShutdown();
                forwardingSessionId = null;
                currentEngine = null;
                boolean dispatcherDrained = asrEventDispatcher.shutdownAndDrain(DISPATCHER_DRAIN_TIMEOUT_MS);
                if (!dispatcherDrained) {
                    Log.w("RnJavaConnector", "ASR dispatcher did not drain before timeout; pending events were not reported as delivered");
                }
                for (AsrSessionRuntimeRegistry.Runtime runtime : sessionRuntimes.snapshot()) {
                    if (runtime.terminalTimeout != null) sessionLifecycleHandler.removeCallbacks(runtime.terminalTimeout);
                    sessionRuntimes.markStopped(runtime);
                }
                synchronized (lifecycleLock) {
                    synchronized (audioLock) {
                        shutdownCoordinator.complete();
                        lifecycleGeneration++;
                        moduleInitialized = false;
                        if (!moduleInvalidated) shuttingDown = false;
                        shutdownStopCallsFinished = false;
                        shutdownCaptureStopped = false;
                        shutdownCleanupQuarantined = false;
                        shutdownCleanupFailure = null;
                        shutdownWorkerExitObserved = false;
                    }
                }
                completed = true;
                List<Promise> completedPromises;
                synchronized (audioLock) {
                    completedPromises = new ArrayList<>(shutdownPromises);
                    shutdownPromises.clear();
                }
                for (Promise pending : completedPromises) pending.resolve(null);
                if (moduleInvalidated) clearModuleInstance();
            } catch (RuntimeException | Error e) {
                shutdownCleanupFailure = "ASR shutdown threw: " + e;
                Log.e("RnJavaConnector", "ASR shutdown operation failed", e);
            } finally {
                if (!completed) rejectQuarantinedShutdownPromises();
                else synchronized (audioLock) { shutdownCleanupRunning = false; }
            }
        }, "AsrShutdownCleanup").start();
    }

    private void rejectQuarantinedShutdownPromises() {
        List<Promise> pending;
        synchronized (audioLock) {
            shutdownCleanupRunning = false;
            shutdownCleanupQuarantined = true;
            shutdownCoordinator.releaseCleanupClaim();
            pending = new ArrayList<>(shutdownPromises);
            shutdownPromises.clear();
        }
        String failure = shutdownCleanupFailure == null ? "engine cleanup remains unresolved" : shutdownCleanupFailure;
        for (Promise promise : pending) {
            promise.reject("ASR_CLEANUP_PENDING", "ASR engine cleanup is still pending: " + failure);
        }
        boolean retry;
        synchronized (audioLock) {
            retry = shutdownWorkerExitObserved;
            shutdownWorkerExitObserved = false;
        }
        if (retry) maybeFinalizeShutdown();
    }

    private AsrEngineShutdown.Result shutdownAllEngines() {
        return AsrEngineShutdown.shutdownAll(asrManager, new AsrEngineShutdown.WorkerProbe() {
            @Override public boolean hasWorker(AsrEngine engine) {
                return pcmAudioRouter.hasLiveWorkerForEngineInstance(engine);
            }
            @Override public boolean hasAnyVoskWorker() {
                return pcmAudioRouter.hasLiveWorkerForEngine("vosk-en")
                        || pcmAudioRouter.hasLiveWorkerForEngine("vosk-ru");
            }
        }, engineCleanupRegistry);
    }

    private void emitAudioCaptureError(String engineId, String sessionId, String code, String message) {
        AsrSessionRuntimeRegistry.Runtime runtime = sessionRuntimes.get(engineId, sessionId);
        if (runtime == null) return;
        AsrLifecycleEventDelivery.deliver(lifecycleLock, runtime.lifecycleGeneration,
                () -> lifecycleGeneration,
                () -> sessionRuntimes.get(engineId, sessionId) == runtime
                        && runtime.state != AsrSessionRuntimeRegistry.State.STOPPED,
                () -> {
                    ReactApplicationContext context = getReactApplicationContext();
                    if (context == null) return;
                    WritableMap payload = Arguments.createMap();
                    payload.putString("engineId", runtime.engineId);
                    payload.putString("sessionId", runtime.sessionId);
                    payload.putString("sessionRole", runtime.role.wireValue);
                    payload.putString("code", code);
                    payload.putString("message", message);
                    context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                            .emit("AudioCaptureError", payload);
                });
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
    // Native callback â†’ JS
    // ============================================================

    // Deliver result and terminal events through one FIFO dispatcher. Role is read
    // from the immutable runtime identified by the exact engine/session pair.
    // [CM_JA_01] Находит runtime по identity и ставит callback результата в FIFO dispatcher.
    public static void onNativeResult(String engineId, String sessionId, String type,
                                      String text, boolean isError, int errorCode) {
        RnJavaConnectorModule module = moduleInstance;
        if (module == null) return;
        AsrSessionRuntimeRegistry.Runtime runtime = module.sessionRuntimes.get(engineId, sessionId);
        if (runtime == null) return;
        module.asrEventDispatcher.dispatch(() -> module.emitNativeResult(
                runtime, type, text, isError, errorCode));
    }

    public static void onAsrSessionEnded(String engineId, String sessionId, String reason) {
        RnJavaConnectorModule module = moduleInstance;
        if (module == null) return;
        AsrSessionRuntimeRegistry.Runtime runtime = module.sessionRuntimes.get(engineId, sessionId);
        if (runtime == null) return;
        module.handleEngineTerminal(runtime, reason);
    }

    private void handleEngineTerminal(AsrSessionRuntimeRegistry.Runtime runtime, String reason) {
        StopAction stopAction = null;
        synchronized (audioLock) {
            if (sessionRuntimes.get(runtime.engineId, runtime.sessionId) != runtime) return;
            if (runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE) {
                stopAction = beginStopRuntimeLocked(runtime);
            } else if (runtime.state == AsrSessionRuntimeRegistry.State.CREATED) {
                failCreatedSessionLocked(runtime, reason);
                return;
            }
        }
        if (stopAction != null) runStopActionDetached(stopAction);
        dispatchSessionEnded(runtime, reason);
    }

    private void dispatchSessionEnded(AsrSessionRuntimeRegistry.Runtime runtime, String reason) {
        if (runtime.lifecycleGeneration != lifecycleGeneration
                || sessionRuntimes.get(runtime.engineId, runtime.sessionId) != runtime) return;
        asrEventDispatcher.dispatch(() -> deliverSessionEnded(runtime, reason));
    }

    // [CM_JA_01] Формирует role-tagged payload и отправляет SpeechResult в React Native.
    private void emitNativeResult(AsrSessionRuntimeRegistry.Runtime runtime, String type,
                                  String text, boolean isError, int errorCode) {
        AsrLifecycleEventDelivery.deliver(lifecycleLock, runtime.lifecycleGeneration,
                () -> lifecycleGeneration,
                () -> sessionRuntimes.get(runtime.engineId, runtime.sessionId) == runtime
                        && runtime.state != AsrSessionRuntimeRegistry.State.STOPPED,
                () -> {
                    ReactApplicationContext context = getReactApplicationContext();
                    if (context == null) return;
                    try {
                        JSONObject payload = new JSONObject();
                        payload.put("engineId", runtime.engineId);
                        payload.put("sessionId", runtime.sessionId);
                        payload.put("sessionRole", runtime.role.wireValue);
                        payload.put("type", type);
                        payload.put("text", text);
                        payload.put("isError", isError);
                        if (isError) payload.put("errorCode", errorCode);
                        context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                                .emit("SpeechResult", payload.toString());
                    } catch (JSONException e) {
                        Log.e("RnJavaConnector", "Failed to serialize ASR result", e);
                    }
                });
    }

    private void deliverSessionEnded(AsrSessionRuntimeRegistry.Runtime runtime, String reason) {
        boolean delivered = AsrLifecycleEventDelivery.deliverTerminal(lifecycleLock, audioLock,
                runtime.lifecycleGeneration, () -> lifecycleGeneration,
                () -> sessionRuntimes.get(runtime.engineId, runtime.sessionId) == runtime
                        && runtime.state != AsrSessionRuntimeRegistry.State.STOPPED,
                () -> {
                if (runtime.engine.needsExternalAudio()) {
                    pcmAudioRouter.beginDraining(runtime.engineId, runtime.sessionId);
                }
                if (runtime.engine.needsExternalAudio() && !hasOtherActiveExternalRuntime(runtime)) {
                    audioCaptureManager.disableAudioForwarding(() -> {
                        if (runtime.sessionId.equals(forwardingSessionId)) forwardingSessionId = null;
                    });
                }
                if (runtime.terminalTimeout != null) sessionLifecycleHandler.removeCallbacks(runtime.terminalTimeout);
                    return sessionRuntimes.markStopped(runtime);
                },
                () -> {
                    ReactApplicationContext context = getReactApplicationContext();
                    if (context == null) return;
                    WritableMap payload = Arguments.createMap();
                    payload.putString("engineId", runtime.engineId);
                    payload.putString("sessionId", runtime.sessionId);
                    payload.putString("sessionRole", runtime.role.wireValue);
                    payload.putString("reason", reason);
                    context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class)
                            .emit("AsrSessionEnded", payload);
                });
        if (!delivered) return;
        try { engineCleanupRegistry.terminal(runtime); }
        catch (RuntimeException | Error error) {
            Log.e("RnJavaConnector", "Session-owned engine disposal failed engine=" + runtime.engineId
                    + " session=" + runtime.sessionId, error);
        }
        shutdownCoordinator.terminal(runtime.sessionId);
        maybeFinalizeShutdown();
    }

    @Override
    public void invalidate() {
        beginShutdown(null, true);
        if (tts != null) { tts.stop(); tts.shutdown(); tts = null; }
        super.invalidate();
    }
    private void clearModuleInstance() {
        if (moduleInstance == this) moduleInstance = null;
        if (reactContext == getReactApplicationContext()) reactContext = null;
    }
}
