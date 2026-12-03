package com.speechtrainerai.rn_java_connector;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;
import androidx.core.content.ContextCompat;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/** Owns microphone capture and route for a training session, independently of ASR. */
final class AudioCaptureManager {
    private static final String TAG = "AudioCapture";
    private static final int SAMPLE_RATE = 16000;
    private final Context context;
    private final AudioInputManager input;
    private final AudioDataConsumer consumer;
    private final Runnable onCaptureFailure;
    private final Object lifecycleLock = new Object();
    private final Object forwardingGate = new Object();
    private final AtomicBoolean forwarding = new AtomicBoolean(false);
    private final AtomicBoolean recoveryInProgress = new AtomicBoolean(false);
    private final AtomicLong generation = new AtomicLong();
    private volatile boolean running;
    private AudioRecord record;
    private Thread reader;
    private boolean bluetoothRoute;

    AudioCaptureManager(Context context, AudioDataConsumer consumer, Runnable onCaptureFailure) {
        this.context = context.getApplicationContext();
        this.input = new AudioInputManager(this.context);
        this.consumer = consumer;
        this.onCaptureFailure = onCaptureFailure;
    }

    boolean isRunning() { return running; }

    void enableAudioForwarding() {
        synchronized (forwardingGate) { forwarding.set(true); }
        Log.i(TAG, "Audio forwarding enabled at " + System.currentTimeMillis());
    }

    void disableAudioForwarding() {
        synchronized (forwardingGate) { forwarding.set(false); }
        Log.i(TAG, "Audio forwarding disabled at " + System.currentTimeMillis());
    }

    void startAudioCapture() {
        synchronized (lifecycleLock) {
            if (running) return;
            if (record != null || reader != null) {
                if (!stopReaderAndRelease()) throw new IllegalStateException("Previous AudioRecord reader is still stopping");
                input.release();
            }
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                    != PackageManager.PERMISSION_GRANTED) throw new SecurityException("RECORD_AUDIO permission not granted");
            Log.i(TAG, "AudioCapture start requested at " + System.currentTimeMillis());
            long token = generation.incrementAndGet();
            try {
                Log.i(TAG, "Bluetooth route preparation started at " + System.currentTimeMillis());
                bluetoothRoute = input.prepare();
                int size = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                if (size <= 0) throw new IllegalStateException("Invalid AudioRecord buffer size: " + size);
                record = createRecord(size);
                Log.i(TAG, "AudioRecord initialized at " + System.currentTimeMillis());
                if (bluetoothRoute) input.selectPreferredInput(record);
                record.startRecording();
                if (bluetoothRoute && !input.awaitBluetoothInput(record, 2000)) {
                    Log.w(TAG, "Bluetooth route not confirmed; falling back to built-in microphone");
                    fallbackToBuiltInMic(size);
                }
                if (bluetoothRoute) Log.i(TAG, "Bluetooth route confirmed at " + System.currentTimeMillis());
                running = true;
                AudioRecord activeRecord = record;
                reader = new Thread(() -> readLoop(activeRecord, token), "AudioCaptureThread");
                input.watchBluetoothDisconnect(() -> recoverAfterBluetoothDeviceChange(token));
                reader.start();
                Log.i(TAG, "AudioRecord started at " + System.currentTimeMillis());
            } catch (RuntimeException e) {
                running = false;
                forwarding.set(false);
                releaseRecord();
                input.release();
                throw e;
            }
        }
    }

    private AudioRecord createRecord(int bufferBytes) {
        AudioRecord created = new AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(bufferBytes, 4000));
        if (created.getState() != AudioRecord.STATE_INITIALIZED) {
            created.release();
            throw new IllegalStateException("AudioRecord not initialized");
        }
        return created;
    }

    private void fallbackToBuiltInMic(int bufferBytes) {
        try { record.stop(); } catch (RuntimeException ignored) { }
        releaseRecord();
        input.release();
        bluetoothRoute = false;
        record = createRecord(bufferBytes);
        record.startRecording();
    }

    private void readLoop(AudioRecord activeRecord, long token) {
        short[] buffer = new short[4000];
        boolean firstFrame = true;
        try {
            while (running && token == generation.get()) {
                int frames = activeRecord.read(buffer, 0, buffer.length);
                if (frames > 0 && running && token == generation.get()) {
                    synchronized (forwardingGate) {
                        if (forwarding.get()) {
                            if (firstFrame) {
                                Log.i(TAG, "First audio frame received at " + System.currentTimeMillis());
                                firstFrame = false;
                            }
                            consumer.onAudioData(buffer, frames);
                        }
                    }
                } else if (frames < 0) {
                    throw new IllegalStateException("AudioRecord.read failed: " + frames);
                }
            }
        } catch (RuntimeException e) {
            if (running && token == generation.get()) {
                Log.e(TAG, "Audio capture read failed", e);
                running = false;
                forwarding.set(false);
                new Thread(() -> {
                    stopAudioCapture();
                    onCaptureFailure.run();
                }, "AudioCaptureFailureCleanup").start();
            }
        }
    }

    private void recoverAfterBluetoothDeviceChange(long token) {
        if (token != generation.get() || !running || !recoveryInProgress.compareAndSet(false, true)) return;
        new Thread(() -> {
            try {
                synchronized (lifecycleLock) {
                    if (token != generation.get() || !running) return;
                    Log.w(TAG, "Bluetooth route changed; AudioCapture recovery started at " + System.currentTimeMillis());
                    disableAudioForwarding();
                    running = false; // read() is expected to unblock during route replacement
                    if (!stopReaderAndRelease()) return;
                    try {
                        input.release();
                        bluetoothRoute = input.prepare();
                        int size = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                        if (size <= 0) throw new IllegalStateException("Invalid recovery buffer size: " + size);
                        record = createRecord(size);
                        if (bluetoothRoute) input.selectPreferredInput(record);
                        record.startRecording();
                        if (bluetoothRoute && !input.awaitBluetoothInput(record, 2000)) {
                            Log.w(TAG, "Bluetooth route unavailable during recovery; using built-in microphone");
                            fallbackToBuiltInMic(size);
                        }
                        running = true;
                        AudioRecord replacement = record;
                        reader = new Thread(() -> readLoop(replacement, token), "AudioCaptureThread");
                        input.watchBluetoothDisconnect(() -> recoverAfterBluetoothDeviceChange(token));
                        reader.start();
                        Log.i(TAG, "AudioCapture recovery completed at " + System.currentTimeMillis());
                    } catch (RuntimeException e) {
                        running = false;
                        releaseRecord();
                        input.release();
                        Log.e(TAG, "AudioCapture recovery failed", e);
                        onCaptureFailure.run();
                    }
                }
            } finally {
                recoveryInProgress.set(false);
            }
        }, "AudioCaptureRecovery").start();
    }

    void stopAudioCapture() {
        synchronized (lifecycleLock) {
            if (!running && record == null && reader == null) {
                disableAudioForwarding();
                return;
            }
            generation.incrementAndGet();
            disableAudioForwarding();
            running = false;
            if (!stopReaderAndRelease()) return;
            input.release();
            bluetoothRoute = false;
            Log.i(TAG, "AudioCapture stopped at " + System.currentTimeMillis());
        }
    }

    private boolean stopReaderAndRelease() {
        Thread thread = reader;
        AudioRecord active = record;
        if (active != null) {
            try { if (active.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) active.stop(); }
            catch (RuntimeException ignored) { }
        }
        if (thread != null && thread != Thread.currentThread()) {
            try { thread.join(2000); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); return false; }
            if (thread.isAlive()) {
                Log.e(TAG, "Reader still active; retaining AudioRecord to prevent overlapping capture");
                scheduleDeferredCleanup(thread);
                return false;
            }
        }
        releaseRecord();
        reader = null;
        return true;
    }

    private void scheduleDeferredCleanup(Thread thread) {
        new Thread(() -> {
            try { thread.join(); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
            synchronized (lifecycleLock) {
                if (reader == thread && !running) {
                    releaseRecord();
                    reader = null;
                    input.release();
                    bluetoothRoute = false;
                }
            }
        }, "AudioCaptureDeferredCleanup").start();
    }

    private void releaseRecord() {
        if (record != null) {
            try { record.release(); } catch (RuntimeException ignored) { }
            record = null;
        }
    }
}
