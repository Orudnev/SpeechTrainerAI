package com.speechtrainerai.asr;

import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.Nullable;

import com.speechtrainerai.rn_java_connector.RnJavaConnectorModule;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

public class OpenAiRealtimeAsrEngine implements AsrEngine {

    private static final String TAG = "OpenAiRealtimeAsr";
    private static final int INPUT_SAMPLE_RATE = 16000;
    private static final long AUTO_COMMIT_SILENCE_MS = 900L;
    // Approximate one average spoken word; helps avoid committing breaths/noise as utterances.
    private static final long MIN_SPEECH_MS = 600L;
    private static final long MAX_SEGMENT_MS = 10000L;
    private static final int SPEECH_AMPLITUDE_THRESHOLD = 900;
    private static final long STOP_CLOSE_DELAY_MS = 1200L;
    private static final int MAX_PRE_READY_FRAMES = INPUT_SAMPLE_RATE * 2;
    private static final String REALTIME_URL =
            "wss://api.openai.com/v1/realtime?intent=transcription";
    private static final String REALTIME_MODEL = "gpt-realtime-whisper";

    private final String id;
    private final String languageCode;
    private final AtomicBoolean isListening = new AtomicBoolean(false);
    private final AtomicBoolean awaitingFinalAfterStop = new AtomicBoolean(false);
    private final AtomicBoolean sessionReady = new AtomicBoolean(false);
    private final Object socketLock = new Object();
    private final PendingPcmBuffer pendingPcm = new PendingPcmBuffer(MAX_PRE_READY_FRAMES);
    private Handler mainHandler;
    private String lastPartialText = "";
    private final Map<String, StringBuilder> partialsByItemId = new HashMap<>();
    private boolean segmentHasSpeech = false;
    private boolean pendingOverflowLogged;
    private long sessionStartElapsed;
    private long segmentSpeechMs = 0L;
    private long segmentSilenceMs = 0L;
    @Nullable private Runnable stopCloseRunnable;

    @Nullable
    private OkHttpClient httpClient;

    @Nullable
    private WebSocket webSocket;

    @Nullable
    private volatile String apiKey;
    @Nullable
    private String activeSessionId;

    public OpenAiRealtimeAsrEngine(String id, String languageCode) {
        this.id = id;
        this.languageCode = languageCode;
    }

    public OpenAiRealtimeAsrEngine newSessionInstance(@Nullable String configuredApiKey) {
        OpenAiRealtimeAsrEngine instance = new OpenAiRealtimeAsrEngine(id, languageCode);
        instance.setApiKey(configuredApiKey);
        return instance;
    }

    @Override
    public String getId() {
        return id;
    }

    @Override
    public boolean needsExternalAudio() {
        return true;
    }

    public void setApiKey(@Nullable String apiKey) {
        this.apiKey = apiKey != null ? apiKey.trim() : null;
    }

    @Override
    public synchronized boolean init() {
        if (mainHandler == null) mainHandler = new Handler(Looper.getMainLooper());
        if (httpClient == null) {
            httpClient = new OkHttpClient.Builder()
                    .retryOnConnectionFailure(true)
                    .build();
        }
        return true;
    }

    @Override
    public boolean loadModel(String path) {
        return true;
    }

    @Override
    public boolean startRecognition(String sessionId) {
        if (apiKey == null || apiKey.isEmpty()) {
            emitError(sessionId, 401, "OpenAI API key is missing");
            return false;
        }

        if (httpClient == null && !init()) {
            emitError(sessionId, 500, "Failed to initialize OpenAI client");
            return false;
        }

        synchronized (socketLock) {
            if (activeSessionId != null) postSessionEnded(activeSessionId, "replaced");
            isListening.set(false);
            closeSocketLocked(1000, "restart");
            pendingPcm.clear();
            pendingOverflowLogged = false;
            awaitingFinalAfterStop.set(false);
            mainHandler.removeCallbacks(stopCloseRunnable);
            resetSegmentState();
            lastPartialText = "";
            partialsByItemId.clear();
            sessionReady.set(false);
            sessionStartElapsed = SystemClock.elapsedRealtime();
            activeSessionId = sessionId;

            Request request = new Request.Builder()
                    .url(REALTIME_URL)
                    .addHeader("Authorization", "Bearer " + apiKey)
                    .build();

            isListening.set(true);
            webSocket = httpClient.newWebSocket(request, new Listener(sessionId));
        }

        return true;
    }

    @Override
    // AIR15: Buffer PCM until ready, then encode/append it to the Realtime WebSocket.
    public void pushAudio(short[] data, int frames, String sessionId) {
        int safeFrames = Math.min(frames, data != null ? data.length : 0);
        if (safeFrames <= 0) return;
        synchronized (socketLock) {
            WebSocket socket = webSocket;
            if (!isListening.get() || socket == null || !sessionId.equals(activeSessionId)) return;
            if (!sessionReady.get()) {
                if (!pendingPcm.offer(data, safeFrames) && !pendingOverflowLogged) {
                    pendingOverflowLogged = true;
                    Log.w(TAG, "OpenAI session not ready; bounded pre-ready PCM buffer is full; newer frames are being dropped");
                }
                return;
            }
            sendAudioLocked(socket, data, safeFrames, sessionId);
        }
    }

    private boolean sendAudioLocked(WebSocket socket, short[] data, int frames, String sessionId) {
        short[] upsampled = upsample16kTo24k(data, frames);
        ByteBuffer pcmBytes = ByteBuffer.allocate(upsampled.length * 2)
                .order(ByteOrder.LITTLE_ENDIAN);

        for (short sample : upsampled) {
            pcmBytes.putShort(sample);
        }

        String base64Audio = Base64.encodeToString(
                pcmBytes.array(),
                Base64.NO_WRAP
        );

        try {
            JSONObject event = new JSONObject();
            event.put("type", "input_audio_buffer.append");
            event.put("audio", base64Audio);
            boolean sent = socket.send(event.toString());
            if (sent) maybeAutoCommitAfterSilence(data, frames, socket);
            return sent;
        } catch (JSONException e) {
            Log.e(TAG, "Failed to send audio chunk", e);
            emitError(sessionId, 500, "Failed to serialize audio chunk");
            return false;
        }
    }

    @Override
    public void stopRecognition(String sessionId) {
        synchronized (socketLock) {
            if (activeSessionId != null && !activeSessionId.equals(sessionId)) return;
            isListening.set(false);
            pendingPcm.clear();
            WebSocket socketSnapshot = webSocket;
            if (socketSnapshot != null && sessionReady.get()) {
                if (sendInputAudioBufferCommit(socketSnapshot)) {
                    awaitingFinalAfterStop.set(true);
                    mainHandler.removeCallbacks(stopCloseRunnable);
                    final String stoppingSessionId = sessionId;
                    final WebSocket stoppingSocket = socketSnapshot;
                    stopCloseRunnable = () -> {
                        synchronized (socketLock) {
                            if (!stoppingSessionId.equals(activeSessionId) || webSocket != stoppingSocket
                                    || !awaitingFinalAfterStop.get()) return;
                            closeSocketLocked(1000, "stop-timeout");
                            awaitingFinalAfterStop.set(false);
                            resetSegmentState();
                            lastPartialText = "";
                            partialsByItemId.clear();
                            sessionReady.set(false);
                            pendingPcm.clear();
                            activeSessionId = null;
                            postSessionEnded(stoppingSessionId, "stop-timeout");
                        }
                    };
                    mainHandler.postDelayed(stopCloseRunnable, STOP_CLOSE_DELAY_MS);
                    return;
                }
            }
            closeSocketLocked(1000, "stop");
            awaitingFinalAfterStop.set(false);
            mainHandler.removeCallbacks(stopCloseRunnable);
            resetSegmentState();
            lastPartialText = "";
            partialsByItemId.clear();
            sessionReady.set(false);
            activeSessionId = null;
            postSessionEnded(sessionId, "stopped");
        }
    }

    @Override
    public void shutdown() {
        isListening.set(false);
        String endingSessionId = activeSessionId;
        synchronized (socketLock) {
            pendingPcm.clear();
            closeSocketLocked(1000, "shutdown");
            awaitingFinalAfterStop.set(false);
            sessionReady.set(false);
            activeSessionId = null;
            resetSegmentState();
            lastPartialText = "";
            partialsByItemId.clear();
        }
        Handler handler = mainHandler;
        if (handler != null) handler.removeCallbacks(stopCloseRunnable);
        if (endingSessionId != null) RnJavaConnectorModule.onAsrSessionEnded(id, endingSessionId, "shutdown");

        if (httpClient != null) {
            httpClient.dispatcher().executorService().shutdown();
            httpClient.connectionPool().evictAll();
            httpClient = null;
        }
    }

    private void sendSessionUpdate(WebSocket socket) throws JSONException {
        JSONObject transcription = new JSONObject()
                .put("model", REALTIME_MODEL)
                .put("language", languageCode);
        JSONObject inputFormat = new JSONObject()
                .put("type", "audio/pcm")
                .put("rate", 24000);
        JSONObject audioInput = new JSONObject()
                .put("format", inputFormat)
                .put("transcription", transcription);
        JSONObject audio = new JSONObject()
                .put("input", audioInput);
        JSONObject session = new JSONObject()
                .put("type", "transcription")
                .put("audio", audio);
        session.put("include", new org.json.JSONArray()
                .put("item.input_audio_transcription.logprobs"));

        JSONObject event = new JSONObject();
        event.put("type", "session.update");
        event.put("session", session);

        Log.i(TAG, "Sending session.update: " + event);
        socket.send(event.toString());
    }

    private boolean sendInputAudioBufferCommit(WebSocket socket) {
        try {
            JSONObject event = new JSONObject();
            event.put("type", "input_audio_buffer.commit");
            Log.i(TAG, "Sending input_audio_buffer.commit");
            return socket.send(event.toString());
        } catch (JSONException e) {
            Log.e(TAG, "Failed to serialize input_audio_buffer.commit", e);
            return false;
        }
    }

    private void maybeAutoCommitAfterSilence(short[] data, int frames, WebSocket socket) {
        if (awaitingFinalAfterStop.get()) {
            return;
        }

        long chunkMs = Math.max(1L, Math.round((frames * 1000.0) / INPUT_SAMPLE_RATE));
        boolean isSpeech = isSpeechChunk(data, frames);

        if (isSpeech) {
            segmentHasSpeech = true;
            segmentSpeechMs += chunkMs;
            segmentSilenceMs = 0L;
            return;
        }

        if (!segmentHasSpeech) {
            return;
        }

        segmentSilenceMs += chunkMs;
        if (segmentSpeechMs >= MAX_SEGMENT_MS
                || (segmentSpeechMs >= MIN_SPEECH_MS && segmentSilenceMs >= AUTO_COMMIT_SILENCE_MS)) {
            Log.i(TAG, "Auto-committing buffered audio: speechMs=" + segmentSpeechMs
                    + ", silenceMs=" + segmentSilenceMs);
            if (sendInputAudioBufferCommit(socket)) {
                resetSegmentState();
            }
        }
    }

    private boolean isSpeechChunk(short[] data, int frames) {
        long totalAmplitude = 0L;
        for (int i = 0; i < frames; i++) {
            totalAmplitude += Math.abs((int) data[i]);
        }
        long averageAmplitude = totalAmplitude / Math.max(1, frames);
        return averageAmplitude >= SPEECH_AMPLITUDE_THRESHOLD;
    }

    private void resetSegmentState() {
        segmentHasSpeech = false;
        segmentSpeechMs = 0L;
        segmentSilenceMs = 0L;
    }

    private void handleServerMessage(WebSocket source, String sessionId, String text) {
        synchronized (socketLock) {
            if (webSocket != source) return;
            handleServerMessageLocked(source, sessionId, text);
        }
    }

    private void handleServerMessageLocked(WebSocket source, String sessionId, String text) {
        try {
            JSONObject event = new JSONObject(text);
            String type = event.optString("type", "");

            if ("session.created".equals(type) || "transcription_session.created".equals(type)) {
                Log.i(TAG, "OpenAI server session created; waiting for session.update confirmation");
                return;
            }

            if ("session.updated".equals(type) || "transcription_session.updated".equals(type)) {
                sessionReady.set(true);
                Log.i(TAG, "OpenAI session ready via " + type + " elapsedRealtime=" + SystemClock.elapsedRealtime()
                        + " setupMs=" + (SystemClock.elapsedRealtime() - sessionStartElapsed));
                flushPendingAudioLocked(source, sessionId);
                return;
            }

            if ("input_audio_buffer.speech_started".equals(type)
                    || "input_audio_buffer.speech_stopped".equals(type)
                    || "input_audio_buffer.committed".equals(type)) {
                Log.i(TAG, "OpenAI audio event: " + text);
                return;
            }

            // AIR13: Deliver partial transcription updates.
            if ("conversation.item.input_audio_transcription.delta".equals(type)) {
                String itemId = event.optString("item_id", "");
                String delta = event.optString("delta", "").trim();
                emitPartial(sessionId, itemId, delta);
                return;
            }

            // AIR13: Deliver a completed transcription segment.
            if ("conversation.item.input_audio_transcription.completed".equals(type)) {
                String itemId = event.optString("item_id", "");
                String transcript = event.optString("transcript", "").trim();
                partialsByItemId.remove(itemId);
                emitFinal(sessionId, transcript);
                resetSegmentState();
                if (awaitingFinalAfterStop.get()) {
                    String finishedSessionId = sessionId;
                    synchronized (socketLock) {
                        closeSocketLocked(1000, "stop-complete");
                    }
                    awaitingFinalAfterStop.set(false);
                    mainHandler.removeCallbacks(stopCloseRunnable);
                    sessionReady.set(false);
                    activeSessionId = null;
                    postSessionEnded(finishedSessionId, "final");
                }
                return;
            }

            if ("conversation.item.input_audio_transcription.failed".equals(type)
                    || "error".equals(type)) {
                String itemId = event.optString("item_id", "");
                if (!itemId.isEmpty()) {
                    partialsByItemId.remove(itemId);
                }
                Log.w(TAG, "OpenAI server error event: " + text);
                JSONObject error = event.optJSONObject("error");
                emitError(sessionId, 500, error != null
                        ? error.optString("message", "OpenAI realtime error")
                        : "OpenAI realtime error");
                resetSegmentState();
                if (awaitingFinalAfterStop.get() || "error".equals(type)) {
                    synchronized (socketLock) {
                        closeSocketLocked(1000, "stop-error");
                    }
                    awaitingFinalAfterStop.set(false);
                    mainHandler.removeCallbacks(stopCloseRunnable);
                    sessionReady.set(false);
                    isListening.set(false);
                    activeSessionId = null;
                    postSessionEnded(sessionId, "server-error");
                }
                return;
            }

            Log.d(TAG, "Ignoring OpenAI realtime event: " + type);
        } catch (JSONException e) {
            Log.e(TAG, "Failed to parse OpenAI realtime event: " + text, e);
            emitError(sessionId, 500, "Failed to parse OpenAI event");
        }
    }

    private void flushPendingAudioLocked(WebSocket socket, String sessionId) {
        if (!isListening.get() || webSocket != socket) {
            pendingPcm.clear();
            return;
        }
        List<short[]> chunks = pendingPcm.drain();
        int sentFrames = 0;
        for (short[] chunk : chunks) {
            if (!isListening.get() || webSocket != socket
                    || !sendAudioLocked(socket, chunk, chunk.length, sessionId)) {
                pendingPcm.clear();
                break;
            }
            sentFrames += chunk.length;
        }
        Log.i(TAG, "Flushed pre-ready PCM frames=" + sentFrames + " on current OpenAI socket");
    }

    private void emitPartial(String sessionId, String itemId, String delta) {
        if (delta.isEmpty()) {
            return;
        }

        String text = delta;
        if (!itemId.isEmpty()) {
            StringBuilder builder = partialsByItemId.get(itemId);
            if (builder == null) {
                builder = new StringBuilder();
                partialsByItemId.put(itemId, builder);
            }
            builder.append(delta);
            text = builder.toString().trim();
        }

        if (text.isEmpty() || text.equals(lastPartialText)) {
            return;
        }

        lastPartialText = text;
        emitPayload(sessionId, "partial", text, false, 0);
    }

    private void emitFinal(String sessionId, String text) {
        lastPartialText = "";
        emitPayload(sessionId, "final", text, false, 0);
    }

    private void emitError(String sessionId, int errorCode, String message) {
        Log.w(TAG, "emitError(" + errorCode + "): " + message);
        lastPartialText = "";
        emitPayload(sessionId, "final", "", true, errorCode);
    }

    private void emitPayload(String sessionId, String type, String text, boolean isError, int errorCode) {
        try {
            RnJavaConnectorModule.onNativeResult(id, sessionId, type, text, isError, errorCode);
        } catch (RuntimeException e) {
            Log.e(TAG, "Failed to emit payload", e);
        }
    }

    private void postSessionEnded(String sessionId, String reason) {
        // Defer terminal delivery until callbacks holding socketLock have returned.
        mainHandler.post(() -> RnJavaConnectorModule.onAsrSessionEnded(id, sessionId, reason));
    }

    private void closeSocketLocked(int code, String reason) {
        pendingPcm.clear();
        if (webSocket != null) {
            webSocket.close(code, reason);
            webSocket = null;
        }
    }

    private short[] upsample16kTo24k(short[] source, int frames) {
        int safeFrames = Math.min(frames, source != null ? source.length : 0);
        if (safeFrames <= 0) {
            return new short[0];
        }

        short[] output = new short[safeFrames + (safeFrames / 2)];
        int outIndex = 0;

        for (int i = 0; i < safeFrames; i++) {
            short current = source[i];
            output[outIndex++] = current;

            if (i < safeFrames - 1 && i % 2 == 0) {
                short next = source[i + 1];
                output[outIndex++] = (short) ((current + next) / 2);
            }
        }

        return output;
    }

    private final class Listener extends WebSocketListener {
        private final String sessionId;

        private Listener(String sessionId) {
            this.sessionId = sessionId;
        }

        @Override
        public void onOpen(WebSocket webSocket, Response response) {
            synchronized (socketLock) {
                if (OpenAiRealtimeAsrEngine.this.webSocket != webSocket || !isListening.get()) return;
                try {
                    Log.i(TAG, "OpenAI realtime socket opened");
                    sendSessionUpdate(webSocket);
                } catch (JSONException e) {
                    Log.e(TAG, "Failed to send session.update", e);
                    emitError(sessionId, 500, "Failed to configure OpenAI session");
                }
            }
        }

        @Override
        public void onMessage(WebSocket webSocket, String text) {
            handleServerMessage(webSocket, sessionId, text);
        }

        @Override
        public void onClosing(WebSocket webSocket, int code, String reason) {
            webSocket.close(code, reason);
        }

        @Override
        public void onClosed(WebSocket webSocket, int code, String reason) {
            synchronized (socketLock) {
                if (OpenAiRealtimeAsrEngine.this.webSocket == webSocket) {
                    OpenAiRealtimeAsrEngine.this.webSocket = null;
                    pendingPcm.clear();
                    awaitingFinalAfterStop.set(false);
                    mainHandler.removeCallbacks(stopCloseRunnable);
                    resetSegmentState();
                    sessionReady.set(false);
                }
            }
            postSessionEnded(sessionId, "websocket-closed");
        }

        @Override
        public void onFailure(WebSocket webSocket, Throwable t, @Nullable Response response) {
            Log.e(TAG, "OpenAI realtime socket failed", t);
            boolean isCurrentSession;
            synchronized (socketLock) {
                isCurrentSession = sessionId.equals(activeSessionId);
                if (isCurrentSession) {
                    OpenAiRealtimeAsrEngine.this.webSocket = null;
                    pendingPcm.clear();
                    awaitingFinalAfterStop.set(false);
                    mainHandler.removeCallbacks(stopCloseRunnable);
                    resetSegmentState();
                    sessionReady.set(false);
                    if (isListening.get()) {
                        emitError(sessionId, response != null ? response.code() : 500,
                                "OpenAI realtime connection failed");
                    }
                    activeSessionId = null;
                }
            }
            postSessionEnded(sessionId, "websocket-failure");
        }
    }
}
