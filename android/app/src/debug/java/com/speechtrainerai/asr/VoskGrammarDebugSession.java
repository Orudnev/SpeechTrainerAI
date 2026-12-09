package com.speechtrainerai.asr;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Log;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.ActivityEventListener;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;
import com.speechtrainerai.rn_java_connector.ModelInstaller;
import com.speechtrainerai.rn_java_connector.RnJavaConnectorModule;

import java.io.InputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/** Debug-only SAF WAV runner for comparing ordinary and grammar constrained Vosk sessions. */
public final class VoskGrammarDebugSession extends ReactContextBaseJavaModule implements ActivityEventListener {
    private static final String TAG = "VoskGrammarDebug";
    private static final String MODEL_ASSET = "vosk-model-small-ru-0.22";
    private static final String GRAMMAR_JSON =
            "[\"слушай\",\"слушай повтори последнее слово\",\"слушай следующее слово\","
                    + "\"слушай предыдущее слово\",\"слушай пауза\","
                    + "\"слушай пожалуйста повтори последнее слово\"]";
    private static final String ENGINE_PREFIX = "vosk-wav-debug-";
    private static final int PICK_WAV_REQUEST = 48172;
    private static final int TARGET_RATE = 16000;
    private static final int CHUNK_MILLIS = 30;
    private static final ConcurrentMap<String, RunCapture> ACTIVE_RUNS = new ConcurrentHashMap<>();

    private final ExecutorService runner = Executors.newSingleThreadExecutor();
    private Promise pendingPickerPromise;

    public VoskGrammarDebugSession(ReactApplicationContext context) {
        super(context);
        context.addActivityEventListener(this);
    }

    @Override public String getName() { return "VoskGrammarDebug"; }

    @ReactMethod
    public void runWavTests(Promise promise) {
        if (pendingPickerPromise != null) {
            promise.reject("TEST_ALREADY_RUNNING", "A WAV selection or test run is already active.");
            return;
        }
        Activity activity = getCurrentActivity();
        if (activity == null) {
            promise.reject("NO_ACTIVITY", "The Android activity is not available.");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("audio/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        pendingPickerPromise = promise;
        try {
            activity.startActivityForResult(intent, PICK_WAV_REQUEST);
        } catch (Exception e) {
            pendingPickerPromise = null;
            promise.reject("WAV_PICKER_FAILED", e);
        }
    }

    @Override public void onActivityResult(Activity activity, int requestCode, int resultCode, Intent data) {
        if (requestCode != PICK_WAV_REQUEST || pendingPickerPromise == null) return;
        Promise promise = pendingPickerPromise;
        pendingPickerPromise = null;
        if (resultCode != Activity.RESULT_OK || data == null) {
            promise.resolve(Arguments.createArray());
            return;
        }
        List<Uri> uris = selectedUris(data);
        if (uris.isEmpty()) {
            promise.resolve(Arguments.createArray());
            return;
        }
        runner.execute(() -> executeSuite(uris, promise));
    }

    @Override public void onNewIntent(Intent intent) { }

    private void executeSuite(List<Uri> uris, Promise promise) {
        try {
            String modelPath = ModelInstaller.installModelIfNeeded(
                    getReactApplicationContext(), MODEL_ASSET);
            if (!RnJavaConnectorModule.nativeInit()) {
                throw new IllegalStateException("Native Vosk registry initialization failed.");
            }
            nativeRegisterCallback();

            List<NamedUri> files = new ArrayList<>();
            for (Uri uri : uris) files.add(new NamedUri(displayName(uri), uri));
            Collections.sort(files, Comparator.comparingInt(item -> numericPrefix(item.name)));

            WritableArray output = Arguments.createArray();
            for (NamedUri file : files) {
                WavInfo wav;
                try {
                    try (PcmWavReader probe = new PcmWavReader(
                            getReactApplicationContext().getContentResolver().openInputStream(file.uri))) {
                        wav = probe.info;
                    }
                } catch (Exception e) {
                    output.pushMap(errorResult(file.name, "SOURCE_ERROR", e));
                    continue;
                }
                output.pushMap(runOne(file.name, wav, file.uri, modelPath, false));
                output.pushMap(runOne(file.name, wav, file.uri, modelPath, true));
            }
            promise.resolve(output);
        } catch (Exception e) {
            Log.e(TAG, "WAV suite failed", e);
            promise.reject("WAV_TEST_FAILED", e);
        }
    }

    private WritableMap runOne(String fileName, WavInfo wav, Uri uri, String modelPath, boolean grammar) {
        String mode = grammar ? "GRAMMAR" : "NORMAL";
        String engineId = ENGINE_PREFIX + (grammar ? "grammar" : "normal");
        String sessionId = UUID.randomUUID().toString();
        RunCapture capture = new RunCapture();
        ACTIVE_RUNS.put(sessionId, capture);
        long startedAt = System.nanoTime();
        int chunks = 0;
        String error = null;
        boolean started = false;
        try {
            started = grammar
                    ? nativeStartGrammarRecognition(engineId, sessionId, modelPath, GRAMMAR_JSON)
                    : RnJavaConnectorModule.nativeStartRecognition(engineId, sessionId, modelPath);
            if (!started) {
                error = "Recognizer creation failed; inspect Vosk Logcat output for the native error.";
            } else {
                int chunkSamples = TARGET_RATE * CHUNK_MILLIS / 1000;
                try (PcmWavReader reader = new PcmWavReader(
                        getReactApplicationContext().getContentResolver().openInputStream(uri))) {
                    short[] block = new short[chunkSamples];
                    int count;
                    while ((count = reader.readResampled(block, 0, block.length)) > 0) {
                        short[] chunk = count == block.length ? block.clone()
                                : java.util.Arrays.copyOf(block, count);
                        capture.submittedSamples.addAndGet(count);
                        RnJavaConnectorModule.nativePushAudio(engineId, sessionId, chunk, count);
                        chunks++;
                        Thread.sleep(CHUNK_MILLIS);
                    }
                }
            }
        } catch (Exception e) {
            error = e.toString();
        } finally {
            if (started) {
                RnJavaConnectorModule.nativeStopRecognition(engineId, sessionId);
                RnJavaConnectorModule.nativeDestroySession(engineId, sessionId);
            }
        }
        long elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L;
        long durationMs = wav.outputSamples * 1000L / TARGET_RATE;
        long pcmBytes = wav.outputSamples * 2L;

        WritableMap result = Arguments.createMap();
        result.putString("file", fileName);
        result.putString("mode", mode);
        result.putString("model", MODEL_ASSET);
        result.putString("engineId", engineId);
        result.putString("sessionId", sessionId);
        result.putInt("sourceSampleRate", wav.sourceRate);
        result.putString("sourceEncoding", "PCM_SIGNED");
        result.putInt("sourceChannels", 1);
        result.putInt("sourceBitsPerSample", 16);
        WritableArray sourceChunks = Arguments.createArray();
        for (String chunk : wav.sourceChunks) sourceChunks.pushString(chunk);
        result.putArray("sourceChunks", sourceChunks);
        result.putInt("sampleRate", TARGET_RATE);
        result.putInt("channels", 1);
        result.putInt("bitsPerSample", 16);
        result.putInt("chunks", chunks);
        result.putInt("chunkMillis", CHUNK_MILLIS);
        result.putDouble("durationMs", durationMs);
        result.putDouble("pcmBytes", pcmBytes);
        result.putDouble("processingMs", elapsedMs);
        result.putString("final", capture.finalText);
        WritableArray events = Arguments.createArray();
        synchronized (capture.events) {
            for (PartialEvent item : capture.events) {
                WritableMap event = Arguments.createMap();
                event.putString("type", item.type);
                event.putString("text", item.text);
                event.putDouble("audioMs", item.audioMs);
                event.putBoolean("isError", item.isError);
                event.putInt("errorCode", item.errorCode);
                events.pushMap(event);
            }
        }
        result.putArray("results", events);
        if (error != null) result.putString("error", error);
        Log.i(TAG, "file=" + fileName + " mode=" + mode + " model=" + MODEL_ASSET
                + " engine=" + engineId + " session=" + sessionId + " chunks=" + chunks
                + " pcmBytes=" + pcmBytes + " audioMs=" + durationMs + " processingMs=" + elapsedMs
                + " final=\"" + capture.finalText + "\"" + (error == null ? "" : " error=" + error));
        ACTIVE_RUNS.remove(sessionId);
        return result;
    }

    private static WritableMap errorResult(String file, String code, Exception error) {
        WritableMap result = Arguments.createMap();
        result.putString("file", file);
        result.putString("errorCode", code);
        result.putString("error", error.toString());
        Log.e(TAG, "file=" + file + " errorCode=" + code, error);
        return result;
    }

    public static void onNativeResult(String engineId, String sessionId, String type,
                                      String text, boolean isError, int errorCode) {
        RunCapture capture = ACTIVE_RUNS.get(sessionId);
        if (capture == null) return;
        long audioMs = capture.submittedSamples.get() * 1000L / TARGET_RATE;
        synchronized (capture.events) {
            if ("final".equals(type)) capture.finalText = text;
            capture.events.add(new PartialEvent(type, text, audioMs, isError, errorCode));
        }
        Log.i(TAG, "engine=" + engineId + " session=" + sessionId + " type=" + type
                + " audioMs=" + audioMs + " text=\"" + text + "\""
                + (isError ? " errorCode=" + errorCode : ""));
    }

    private List<Uri> selectedUris(Intent data) {
        List<Uri> uris = new ArrayList<>();
        if (data.getClipData() != null) {
            for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                Uri uri = data.getClipData().getItemAt(i).getUri();
                if (uri != null) uris.add(uri);
            }
        } else if (data.getData() != null) {
            uris.add(data.getData());
        }
        return uris;
    }

    private String displayName(Uri uri) {
        try (Cursor cursor = getReactApplicationContext().getContentResolver()
                .query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (index >= 0) return cursor.getString(index);
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not read WAV display name", e);
        }
        return uri.getLastPathSegment() == null ? "audio.wav" : uri.getLastPathSegment();
    }

    private static int numericPrefix(String name) {
        try { return Integer.parseInt(name.replaceFirst("\\.wav$", "")); }
        catch (NumberFormatException ignored) { return Integer.MAX_VALUE; }
    }

    private static final class NamedUri {
        final String name;
        final Uri uri;
        NamedUri(String name, Uri uri) { this.name = name; this.uri = uri; }
    }

    private static final class RunCapture {
        final AtomicLong submittedSamples = new AtomicLong();
        final List<PartialEvent> events = new ArrayList<>();
        volatile String finalText = "";
    }

    private static final class PartialEvent {
        final String type;
        final String text;
        final long audioMs;
        final boolean isError;
        final int errorCode;
        PartialEvent(String type, String text, long audioMs, boolean isError, int errorCode) {
            this.type = type;
            this.text = text;
            this.audioMs = audioMs;
            this.isError = isError;
            this.errorCode = errorCode;
        }
    }

    static final class WavInfo {
        final int sourceRate;
        final long sourceSamples;
        final long outputSamples;
        final long dataBytes;
        final List<String> sourceChunks;
        WavInfo(int sourceRate, long sourceSamples, long dataBytes, List<String> sourceChunks) {
            this.sourceRate = sourceRate;
            this.sourceSamples = sourceSamples;
            this.outputSamples = sourceSamples * TARGET_RATE / sourceRate;
            this.dataBytes = dataBytes;
            this.sourceChunks = sourceChunks;
        }
    }

    /** Parses WAV headers and incrementally resamples PCM without loading the data chunk into memory. */
    static final class PcmWavReader implements AutoCloseable {
        private static final int SOURCE_CACHE_SIZE = 8192;
        final InputStream input;
        final WavInfo info;
        private final short[] sourceCache = new short[SOURCE_CACHE_SIZE];
        private long dataBytesRemaining;
        private long sourceIndexRead;
        private long outputIndexRead;

        PcmWavReader(InputStream input) throws Exception {
            if (input == null) throw new IllegalArgumentException("Could not open selected WAV.");
            this.input = new java.io.BufferedInputStream(input);
            try {
            byte[] riffHeader = readExact(this.input, 12);
            if (!ascii(riffHeader, 0, "RIFF") || !ascii(riffHeader, 8, "WAVE")) {
                this.input.close();
                throw new IllegalArgumentException("Not a RIFF/WAVE file.");
            }
            long riffSize = uint32(riffHeader, 4);
            if (riffSize < 4) {
                this.input.close();
                throw new IllegalArgumentException("Truncated RIFF/WAVE header.");
            }
            long bytesLeft = riffSize - 4;
            int format = -1, channels = -1, sampleRate = -1, byteRate = -1, blockAlign = -1, bits = -1;
            long dataSize = -1;
            List<String> chunkNames = new ArrayList<>();
            while (bytesLeft >= 8) {
                byte[] chunkHeader = readExact(this.input, 8);
                bytesLeft -= 8;
                String id = new String(chunkHeader, 0, 4, java.nio.charset.StandardCharsets.US_ASCII);
                chunkNames.add(id);
                long size = uint32(chunkHeader, 4);
                long paddedSize = size + (size & 1L);
                if (paddedSize > bytesLeft) throw new IllegalArgumentException("WAV chunk " + id + " exceeds RIFF bounds.");
                if ("fmt ".equals(id)) {
                    if (size < 16) throw new IllegalArgumentException("WAV fmt chunk is shorter than 16 bytes.");
                    byte[] fmt = readExact(this.input, 16);
                    format = uint16(fmt, 0);
                    channels = uint16(fmt, 2);
                    sampleRate = (int) uint32(fmt, 4);
                    byteRate = (int) uint32(fmt, 8);
                    blockAlign = uint16(fmt, 12);
                    bits = uint16(fmt, 14);
                    skipFully(this.input, size - 16);
                    if ((size & 1L) != 0) skipFully(this.input, 1);
                    bytesLeft -= paddedSize;
                    continue;
                } else if ("data".equals(id)) {
                    if (format < 0) throw new IllegalArgumentException("WAV data chunk appears before its fmt chunk.");
                    dataSize = size;
                    dataBytesRemaining = size;
                    bytesLeft -= size;
                    break;
                }
                skipFully(this.input, paddedSize);
                bytesLeft -= paddedSize;
            }
            if (format != 1 || channels != 1 || bits != 16 || sampleRate <= 0
                    || blockAlign != channels * bits / 8 || byteRate != sampleRate * blockAlign
                    || dataSize <= 0 || (dataSize % blockAlign) != 0) {
                this.input.close();
                throw new IllegalArgumentException("Expected PCM16 mono WAV; found format=" + format
                        + " channels=" + channels + " rate=" + sampleRate + " bits=" + bits
                        + " blockAlign=" + blockAlign + " byteRate=" + byteRate + ".");
            }
            if ((dataSize & 1L) != 0) throw new IllegalArgumentException("PCM16 data chunk has an odd byte length.");
            this.info = new WavInfo(sampleRate, dataSize / 2, dataSize, chunkNames);
            } catch (Exception e) {
                try { this.input.close(); } catch (Exception closeError) { e.addSuppressed(closeError); }
                throw e;
            }
        }

        int readResampled(short[] target, int offset, int maxSamples) throws Exception {
            int written = 0;
            while (written < maxSamples && outputIndexRead < info.outputSamples) {
                double sourcePosition = (double) outputIndexRead * info.sourceRate / TARGET_RATE;
                long left = (long) sourcePosition;
                long right = Math.min(left + 1, info.sourceSamples - 1);
                ensureSourceSample(right);
                short leftSample = cachedSourceSample(left);
                short rightSample = cachedSourceSample(right);
                double fraction = sourcePosition - left;
                target[offset + written] = (short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE,
                        Math.round(leftSample * (1.0 - fraction) + rightSample * fraction)));
                outputIndexRead++;
                written++;
            }
            return written;
        }

        private void ensureSourceSample(long index) throws Exception {
            while (sourceIndexRead <= index) {
                if (dataBytesRemaining < 2) throw new IllegalArgumentException("Truncated PCM data chunk.");
                int low = input.read();
                int high = input.read();
                if (low < 0 || high < 0) throw new IllegalArgumentException("Truncated PCM data chunk.");
                sourceCache[(int) (sourceIndexRead % SOURCE_CACHE_SIZE)] = (short) ((high << 8) | low);
                sourceIndexRead++;
                dataBytesRemaining -= 2;
            }
        }

        private short cachedSourceSample(long index) {
            return sourceCache[(int) (index % SOURCE_CACHE_SIZE)];
        }

        @Override public void close() throws Exception { input.close(); }

        private static void skipFully(InputStream input, long amount) throws Exception {
            long skipped = 0;
            while (skipped < amount) {
                long n = input.skip(amount - skipped);
                if (n > 0) { skipped += n; continue; }
                if (input.read() < 0) throw new IllegalArgumentException("Truncated WAV chunk.");
                skipped++;
            }
        }

        private static byte[] readExact(InputStream input, int size) throws Exception {
            byte[] result = new byte[size];
            int offset = 0;
            while (offset < size) {
                int n = input.read(result, offset, size - offset);
                if (n < 0) throw new IllegalArgumentException("Truncated RIFF/WAVE file.");
                offset += n;
            }
            return result;
        }

        private static int uint16(byte[] bytes, int offset) {
            return (bytes[offset] & 0xff) | ((bytes[offset + 1] & 0xff) << 8);
        }

        private static long uint32(byte[] bytes, int offset) {
            return ((long) bytes[offset] & 0xff)
                    | (((long) bytes[offset + 1] & 0xff) << 8)
                    | (((long) bytes[offset + 2] & 0xff) << 16)
                    | (((long) bytes[offset + 3] & 0xff) << 24);
        }

        private static boolean ascii(byte[] bytes, int offset, String text) {
            return new String(bytes, offset, text.length(), java.nio.charset.StandardCharsets.US_ASCII).equals(text);
        }
    }

    private static native void nativeRegisterCallback();
    private static native boolean nativeStartGrammarRecognition(
            String engineId, String sessionId, String modelPath, String grammarJson);
}
