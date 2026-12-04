package com.speechtrainerai.asr;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Log;

import androidx.annotation.Nullable;

import com.speechtrainerai.rn_java_connector.RnJavaConnectorModule;

import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Реализация ASR движка на базе Android SpeechRecognizer API.
 *
 * SpeechRecognizer сам управляет микрофоном → needsExternalAudio() = false
 */
public class AndroidSpeechRecognizerAsrEngine implements AsrEngine {

    private static final String TAG = "AndroidAsrEngine";
    private static final long DEFAULT_RESTART_DELAY_MS = 450L;
    private static final long SILENCE_RESTART_DELAY_MS = 1800L;
    private static final long MIN_RESTART_GAP_MS = 900L;
    private static final long MAX_NO_MATCH_BACKOFF_MS = 6000L;

    private final String id;
    private final Locale locale;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    @Nullable
    private SpeechRecognizer speechRecognizer;

    private final AtomicBoolean shouldBeListening = new AtomicBoolean(false);
    private final AtomicInteger restartGeneration = new AtomicInteger(0);
    private final AtomicInteger consecutiveNoMatchErrors = new AtomicInteger(0);
    private final AtomicLong lastListenStartAtMs = new AtomicLong(0L);
    private final AtomicReference<Intent> currentIntent = new AtomicReference<>();
    private final AtomicReference<String> activeSessionId = new AtomicReference<>();
    private final AtomicReference<Runnable> pendingRestart = new AtomicReference<>();

    public AndroidSpeechRecognizerAsrEngine(String id, Locale locale) {
        this.id = id;
        this.locale = locale;
    }

    @Override
    public String getId() {
        return id;
    }

    @Override
    public boolean needsExternalAudio() {
        return false;
    }

    @Override
    public boolean init() {
        AtomicBoolean initResult = new AtomicBoolean(false);

        runOnMainThreadBlocking(() -> {
            Context context = RnJavaConnectorModule.getAppContext();

            if (context == null) {
                Log.e(TAG, "init() failed: app context is null");
                return;
            }

            if (!SpeechRecognizer.isRecognitionAvailable(context)) {
                Log.e(TAG, "init() failed: SpeechRecognizer is not available");
                return;
            }

            speechRecognizer = SpeechRecognizer.createSpeechRecognizer(context);
            Log.i(TAG, "init() ok: " + id + " locale=" + locale);
            initResult.set(true);
        });

        return initResult.get();
    }

    private RecognitionListener createRecognitionListener(String sessionId) {
        return new RecognitionListener() {
            @Override
            public void onReadyForSpeech(Bundle params) {
                cancelPendingRestart(sessionId);
                if (sessionId.equals(activeSessionId.get())) consecutiveNoMatchErrors.set(0);
                Log.i(TAG, "onReadyForSpeech() sessionId=" + sessionId);
            }

            @Override
            public void onBeginningOfSpeech() {
                cancelPendingRestart(sessionId);
                Log.i(TAG, "onBeginningOfSpeech() sessionId=" + sessionId);
            }

            @Override public void onRmsChanged(float rmsdB) { }
            @Override public void onBufferReceived(byte[] buffer) { }

            @Override
            public void onEndOfSpeech() {
                Log.i(TAG, "onEndOfSpeech() sessionId=" + sessionId);
            }

            @Override
            public void onError(int error) {
                Log.w(TAG, "onError(): " + error + " sessionId=" + sessionId);
                emitError(sessionId, error);
                if (sessionId.equals(activeSessionId.get())) {
                    restartIfNeeded(getRestartDelayForError(error), sessionId);
                } else {
                    RnJavaConnectorModule.onAsrSessionEnded(id, sessionId, "recognizer-error");
                }
            }

            @Override
            public void onResults(Bundle results) {
                emitResults(sessionId, results, "final");
                if (sessionId.equals(activeSessionId.get())) {
                    consecutiveNoMatchErrors.set(0);
                    restartIfNeeded(DEFAULT_RESTART_DELAY_MS, sessionId);
                } else {
                    RnJavaConnectorModule.onAsrSessionEnded(id, sessionId, "recognizer-final");
                }
            }

            @Override
            public void onPartialResults(Bundle partialResults) {
                emitResults(sessionId, partialResults, "partial");
            }

            @Override public void onEvent(int eventType, Bundle params) { }
        };
    }

    @Override
    public boolean loadModel(String path) {
        // Для Android SpeechRecognizer загрузка модели не требуется.
        return true;
    }

    @Override
    // AIR05: Android SpeechRecognizer owns microphone capture; no AudioRecord PCM is supplied.
    public boolean startRecognition(String sessionId) {
        AtomicBoolean started = new AtomicBoolean(false);

        runOnMainThreadBlocking(() -> {
            if (speechRecognizer == null) {
                Log.e(TAG, "startRecognition() failed: not initialized");
                return;
            }

            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale.toLanguageTag());
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 3000);
            intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 2500);
            intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 1200);

            shouldBeListening.set(true);
            activeSessionId.set(sessionId);
            restartGeneration.incrementAndGet();
            consecutiveNoMatchErrors.set(0);
            cancelPendingRestart();
            currentIntent.set(intent);

            speechRecognizer.setRecognitionListener(createRecognitionListener(sessionId));
            startListeningSafely(intent);
            started.set(true);
        });

        return started.get();
    }

    @Override
    public void pushAudio(short[] data, int frames, String sessionId) {
        // Android SpeechRecognizer reads the microphone on its own.
    }

    @Override
    public void stopRecognition(String sessionId) {
        if (!sessionId.equals(activeSessionId.get())) return;
        shouldBeListening.set(false);
        restartGeneration.incrementAndGet();
        cancelPendingRestart();

        runOnMainThreadBlocking(() -> {
            if (speechRecognizer == null) {
                return;
            }

            speechRecognizer.stopListening();
            speechRecognizer.cancel();
        });

        currentIntent.set(null);
        activeSessionId.compareAndSet(sessionId, null);
    }

    @Override
    public void shutdown() {
        shouldBeListening.set(false);
        activeSessionId.set(null);
        restartGeneration.incrementAndGet();
        cancelPendingRestart();

        runOnMainThreadBlocking(() -> {
            if (speechRecognizer == null) {
                return;
            }

            speechRecognizer.destroy();
            speechRecognizer = null;
        });
    }

    private void runOnMainThreadBlocking(Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action.run();
            return;
        }

        CountDownLatch latch = new CountDownLatch(1);

        mainHandler.post(() -> {
            try {
                action.run();
            } finally {
                latch.countDown();
            }
        });

        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            Log.e(TAG, "Interrupted while waiting main thread task", e);
        }
    }

    private void emitResults(String sessionId, Bundle results, String type) {
        if (results == null) {
            return;
        }

        ArrayList<String> texts = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);

        if (texts == null || texts.isEmpty()) {
            return;
        }

        String text = texts.get(0);

        try {
            RnJavaConnectorModule.onNativeResult(id, sessionId, type, text, false, 0);
        } catch (RuntimeException e) {
            Log.e(TAG, "Failed to emit recognition result", e);
        }
    }

    private void emitError(String sessionId, int errorCode) {
        RnJavaConnectorModule.onNativeResult(id, sessionId, "final", "", true, errorCode);
    }

    private void restartIfNeeded(long delayMs, String sessionId) {
        int generation = restartGeneration.get();
        cancelPendingRestart();
        AtomicReference<Runnable> task = new AtomicReference<>();
        Runnable restart = () -> {
            pendingRestart.compareAndSet(task.get(), null);
            if (generation != restartGeneration.get()
                    || !sessionId.equals(activeSessionId.get())) {
                return;
            }
            restartNowIfNeeded(sessionId);
        };
        task.set(restart);
        pendingRestart.set(restart);
        mainHandler.postDelayed(restart, Math.max(0L, delayMs));
    }

    private void restartNowIfNeeded(String sessionId) {
        if (!shouldBeListening.get() || !sessionId.equals(activeSessionId.get())) {
            return;
        }
        if (speechRecognizer == null) {
            return;
        }

        Intent intent = currentIntent.get();
        if (intent == null) {
            return;
        }

        startListeningSafely(intent);
    }

    private void cancelPendingRestart() {
        Runnable pending = pendingRestart.getAndSet(null);
        if (pending != null) mainHandler.removeCallbacks(pending);
    }

    private void cancelPendingRestart(String sessionId) {
        if (sessionId.equals(activeSessionId.get())) cancelPendingRestart();
    }

    private long getRestartDelayForError(int error) {
        if (error == SpeechRecognizer.ERROR_NO_MATCH
                || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
            int noMatchCount = Math.min(4, consecutiveNoMatchErrors.incrementAndGet());
            long exponentialBackoff = SILENCE_RESTART_DELAY_MS * (1L << (noMatchCount - 1));
            return Math.min(MAX_NO_MATCH_BACKOFF_MS, exponentialBackoff);
        }

        consecutiveNoMatchErrors.set(0);

        return DEFAULT_RESTART_DELAY_MS;
    }

    private void startListeningSafely(Intent intent) {
        if (speechRecognizer == null) {
            return;
        }

        long now = System.currentTimeMillis();
        long elapsedSinceLastStart = now - lastListenStartAtMs.get();
        if (elapsedSinceLastStart < MIN_RESTART_GAP_MS) {
            String sessionId = activeSessionId.get();
            if (sessionId != null) restartIfNeeded(MIN_RESTART_GAP_MS - elapsedSinceLastStart, sessionId);
            return;
        }

        try {
            speechRecognizer.startListening(intent);
            lastListenStartAtMs.set(System.currentTimeMillis());
        } catch (IllegalStateException illegalState) {
            Log.w(TAG, "startListening in illegal state, fallback to cancel+start", illegalState);
            try {
                speechRecognizer.cancel();
                speechRecognizer.startListening(intent);
                lastListenStartAtMs.set(System.currentTimeMillis());
            } catch (Exception e) {
                Log.e(TAG, "Failed to restart recognition", e);
            }
        } catch (Exception e) {
            Log.e(TAG, "Failed to restart recognition", e);
        }
    }
}
