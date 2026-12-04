package com.speechtrainerai.rn_java_connector;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.SystemClock;
import android.util.Log;
import androidx.core.content.ContextCompat;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

/** Owns microphone capture and route for a training session, independently of ASR. */
final class AudioCaptureManager {
    interface ForwardingState { boolean shouldResume(); }
    interface CaptureFailureListener { void onFailure(String engineId, String sessionId); }
    private static final String TAG = "AudioCapture";
    private static final int SAMPLE_RATE = 16000;
    private final Context context;
    private final AudioInputManager input;
    private final AudioDataConsumer consumer;
    private final CaptureFailureListener onCaptureFailure;
    private final ForwardingState forwardingState;
    private final Object lifecycleLock = new Object();
    private final Object forwardingGate = new Object();
    private final AtomicBoolean forwarding = new AtomicBoolean(false);
    private final AtomicBoolean recoveryInProgress = new AtomicBoolean(false);
    private final AtomicBoolean reconnectObservedDuringRecovery = new AtomicBoolean(false);
    private final AtomicLong generation = new AtomicLong();
    private volatile boolean running;
    private AudioRecord record;
    private Thread reader;
    private boolean bluetoothRoute;
    private long captureStartedAt;
    private long forwardingStartedAt;
    private boolean firstForwardedFrame;
    private String forwardingEngineId;
    private String forwardingSessionId;

    AudioCaptureManager(Context context, AudioDataConsumer consumer, CaptureFailureListener onCaptureFailure,
                        ForwardingState forwardingState) {
        this.context = context.getApplicationContext();
        this.input = new AudioInputManager(this.context);
        this.consumer = consumer;
        this.onCaptureFailure = onCaptureFailure;
        this.forwardingState = forwardingState;
    }

    boolean isRunning() { return running; }
    boolean hasResources() { synchronized (lifecycleLock) { return record != null || reader != null || running; } }
    boolean isForwardingEnabled() { return forwarding.get(); }

    void enableAudioForwarding(String engineId, String sessionId, Runnable stateTransition) {
        synchronized (forwardingGate) {
            stateTransition.run();
            forwardingEngineId = engineId;
            forwardingSessionId = sessionId;
            forwardingStartedAt = SystemClock.elapsedRealtime();
            firstForwardedFrame = true;
            forwarding.set(true);
        }
        Log.i(TAG, "Audio forwarding enabled elapsedRealtime=" + forwardingStartedAt);
    }

    boolean resumeAudioForwardingIfActive() {
        synchronized (forwardingGate) {
            if (!forwardingState.shouldResume()) return false;
            if (forwardingEngineId == null || forwardingSessionId == null) return false;
            forwardingStartedAt = SystemClock.elapsedRealtime();
            firstForwardedFrame = true;
            forwarding.set(true);
            Log.i(TAG, "Audio forwarding restored at elapsedRealtime=" + SystemClock.elapsedRealtime());
            return true;
        }
    }

    void disableAudioForwarding() {
        synchronized (forwardingGate) { forwarding.set(false); }
        Log.i(TAG, "Audio forwarding disabled elapsedRealtime=" + SystemClock.elapsedRealtime());
    }

    void disableAudioForwarding(Runnable stateTransition) {
        synchronized (forwardingGate) {
            stateTransition.run();
            forwarding.set(false);
            forwardingEngineId = null;
            forwardingSessionId = null;
        }
        Log.i(TAG, "Audio forwarding disabled elapsedRealtime=" + SystemClock.elapsedRealtime());
    }

    // AIR08: Prepare AudioRecord as 16 kHz mono PCM16 and start its reader thread.
    void startAudioCapture() {
        synchronized (lifecycleLock) {
            if (running) return;
            if (record != null || reader != null) {
                if (!stopReaderAndRelease()) throw new IllegalStateException("Previous AudioRecord reader is still stopping");
                input.release();
            }
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO)
                    != PackageManager.PERMISSION_GRANTED) throw new SecurityException("RECORD_AUDIO permission not granted");
            captureStartedAt = SystemClock.elapsedRealtime();
            Log.i(TAG, "AudioCapture start requested elapsedRealtime=" + captureStartedAt);
            long token = generation.incrementAndGet();
            try {
                Log.i(TAG, "Bluetooth route preparation started elapsedRealtime=" + SystemClock.elapsedRealtime());
                bluetoothRoute = input.prepare();
                int size = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                if (size <= 0) throw new IllegalStateException("Invalid AudioRecord buffer size: " + size);
                record = createRecord(size);
                Log.i(TAG, "AudioRecord initialized elapsedRealtime=" + SystemClock.elapsedRealtime());
                if (bluetoothRoute) input.selectPreferredInput(record);
                record.startRecording();
                if (bluetoothRoute && !input.awaitBluetoothInput(record, 2000)) {
                    Log.w(TAG, "Bluetooth route not confirmed; falling back to built-in microphone");
                    fallbackToBuiltInMic(size);
                }
                if (bluetoothRoute) Log.i(TAG, "Bluetooth route confirmed elapsedRealtime=" + SystemClock.elapsedRealtime());
                running = true;
                AudioRecord activeRecord = record;
                reader = new Thread(() -> readLoop(activeRecord, token), "AudioCaptureThread");
                input.watchBluetoothDisconnect(
                        () -> recoverAfterBluetoothDeviceChange(token, true),
                        () -> recoverAfterBluetoothDeviceChange(token, false));
                reader.start();
                Log.i(TAG, "AudioCapture ready elapsedRealtime=" + SystemClock.elapsedRealtime()
                        + " setupMs=" + (SystemClock.elapsedRealtime() - captureStartedAt));
            } catch (RuntimeException e) {
                running = false;
                synchronized (forwardingGate) { forwarding.set(false); }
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
        input.releaseRoute();
        bluetoothRoute = false;
        record = createRecord(bufferBytes);
        record.startRecording();
    }

    // AIR09/AIR10: Read PCM continuously; forwardingGate gates chunks on active ASR.
    private void readLoop(AudioRecord activeRecord, long token) {
        short[] buffer = new short[4000];
        boolean firstCaptureFrame = true;
        try {
            while (running && token == generation.get()) {
                int frames = activeRecord.read(buffer, 0, buffer.length);
                if (frames > 0 && running && token == generation.get()) {
                    if (firstCaptureFrame) {
                        Log.i(TAG, "First captured PCM frame elapsedRealtime=" + SystemClock.elapsedRealtime());
                        firstCaptureFrame = false;
                    }
                    synchronized (forwardingGate) {
                        if (forwarding.get()) {
                            if (firstForwardedFrame) {
                                long firstForwardedAt = SystemClock.elapsedRealtime();
                                Log.i(TAG, "First PCM forwarded to ASR elapsedRealtime=" + firstForwardedAt
                                        + " sinceForwardingEnabledMs=" + (firstForwardedAt - forwardingStartedAt));
                                firstForwardedFrame = false;
                            }
                            consumer.onAudioData(buffer, frames, forwardingEngineId, forwardingSessionId);
                        }
                    }
                } else if (frames < 0) {
                    throw new IllegalStateException("AudioRecord.read failed: " + frames);
                }
            }
        } catch (RuntimeException e) {
            if (running && token == generation.get()) {
                Log.e(TAG, "Audio capture read failed", e);
                String failedEngineId;
                String failedSessionId;
                synchronized (forwardingGate) {
                    failedEngineId = forwardingEngineId;
                    failedSessionId = forwardingSessionId;
                }
                Thread failedReader = Thread.currentThread();
                new Thread(() -> cleanupAfterReadFailure(activeRecord, token, failedReader,
                                failedEngineId, failedSessionId),
                        "AudioCaptureFailureCleanup").start();
            }
        }
    }

    // AIR21: Release only the failed capture generation, then notify JS via callback.
    private void cleanupAfterReadFailure(AudioRecord failedRecord, long failedGeneration,
                                         Thread failedReader, String failedEngineId, String failedSessionId) {
        try {
            failedReader.join();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return;
        }

        boolean cleanedUp = false;
        synchronized (lifecycleLock) {
            // A normal stop, a restart, or Bluetooth recovery may have superseded this reader.
            // Stale failures must not change the newer capture or emit an error event.
            if (generation.get() != failedGeneration || record != failedRecord || reader != failedReader) {
                return;
            }
            running = false;
            synchronized (forwardingGate) { forwarding.set(false); }
            releaseRecord();
            reader = null;
            input.release();
            bluetoothRoute = false;
            cleanedUp = true;
            Log.i(TAG, "AudioCapture failed generation cleaned up elapsedRealtime="
                    + SystemClock.elapsedRealtime());
        }
        if (cleanedUp) onCaptureFailure.onFailure(failedEngineId, failedSessionId);
    }

    // AIR20: Recreate capture route/AudioRecord and restore forwarding if ASR is active.
    private void recoverAfterBluetoothDeviceChange(long token, boolean reconnectEvent) {
        if (token != generation.get() || !running) return;
        if (!recoveryInProgress.compareAndSet(false, true)) {
            if (reconnectEvent) reconnectObservedDuringRecovery.set(true);
            return;
        }
        new Thread(() -> {
            boolean recovered = false;
            try {
                synchronized (lifecycleLock) {
                    if (token != generation.get() || !running) return;
                    boolean restoreForwarding = isForwardingEnabled();
                    String failedEngineId;
                    String failedSessionId;
                    synchronized (forwardingGate) {
                        failedEngineId = forwardingEngineId;
                        failedSessionId = forwardingSessionId;
                    }
                    long recoveryStartedAt = SystemClock.elapsedRealtime();
                    Log.w(TAG, "Bluetooth route changed; AudioCapture recovery started elapsedRealtime=" + recoveryStartedAt);
                    disableAudioForwarding();
                    running = false; // read() is expected to unblock during route replacement
                    if (!stopReaderAndRelease()) {
                        onCaptureFailure.onFailure(failedEngineId, failedSessionId);
                        return;
                    }
                    try {
                        input.releaseRoute();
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
                        input.watchBluetoothDisconnect(
                                () -> recoverAfterBluetoothDeviceChange(token, true),
                                () -> recoverAfterBluetoothDeviceChange(token, false));
                        reader.start();
                        if (token == generation.get() && restoreForwarding) resumeAudioForwardingIfActive();
                        recovered = true;
                        Log.i(TAG, "AudioCapture recovery completed elapsedRealtime=" + SystemClock.elapsedRealtime()
                                + " recoveryMs=" + (SystemClock.elapsedRealtime() - recoveryStartedAt));
                    } catch (RuntimeException e) {
                        running = false;
                        releaseRecord();
                        input.release();
                        Log.e(TAG, "AudioCapture recovery failed", e);
                        onCaptureFailure.onFailure(failedEngineId, failedSessionId);
                    }
                }
            } finally {
                recoveryInProgress.set(false);
            }
            if (!recovered) reconnectObservedDuringRecovery.set(false);
            else if (reconnectObservedDuringRecovery.getAndSet(false)
                    && token == generation.get() && running && !input.hasSelectedBluetoothInput()) {
                recoverAfterBluetoothDeviceChange(token, false);
            }
        }, "AudioCaptureRecovery").start();
    }

    // AIR19: Stop reader, release AudioRecord and clear the selected audio route.
    boolean stopAudioCapture() {
        synchronized (lifecycleLock) {
            if (!running && record == null && reader == null) {
                disableAudioForwarding();
                synchronized (forwardingGate) {
                    forwardingEngineId = null;
                    forwardingSessionId = null;
                }
                input.release();
                return true;
            }
            generation.incrementAndGet();
            reconnectObservedDuringRecovery.set(false);
            disableAudioForwarding();
            running = false;
            if (!stopReaderAndRelease()) return false;
            input.release();
            bluetoothRoute = false;
            synchronized (forwardingGate) {
                forwardingEngineId = null;
                forwardingSessionId = null;
            }
            Log.i(TAG, "AudioCapture stopped elapsedRealtime=" + SystemClock.elapsedRealtime());
            return true;
        }
    }

    boolean awaitStopped() {
        Thread thread;
        synchronized (lifecycleLock) {
            thread = reader;
            if (!running && thread == null && record == null) {
                input.release();
                return true;
            }
        }
        if (thread != null && thread != Thread.currentThread()) {
            try { thread.join(); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); return false; }
        }
        synchronized (lifecycleLock) {
            if (!running && reader == null && record == null) {
                input.release();
                return true;
            }
            if (reader != thread || running) return false;
            releaseRecord();
            reader = null;
            input.release();
            bluetoothRoute = false;
            return true;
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
            catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                scheduleDeferredCleanup(thread, generation.get());
                return false;
            }
            if (thread.isAlive()) {
                Log.e(TAG, "Reader still active; retaining AudioRecord to prevent overlapping capture");
                scheduleDeferredCleanup(thread, generation.get());
                return false;
            }
        }
        releaseRecord();
        reader = null;
        return true;
    }

    private void scheduleDeferredCleanup(Thread thread, long cleanupGeneration) {
        new Thread(() -> {
            try { thread.join(); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
            synchronized (lifecycleLock) {
                if (reader == thread && !running && generation.get() == cleanupGeneration) {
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
