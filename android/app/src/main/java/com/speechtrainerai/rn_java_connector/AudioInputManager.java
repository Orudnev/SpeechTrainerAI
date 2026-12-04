package com.speechtrainerai.rn_java_connector;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioDeviceCallback;
import android.media.AudioManager.OnCommunicationDeviceChangedListener;
import android.os.Build;
import android.util.Log;

import androidx.core.content.ContextCompat;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.Executor;

/** Selects and releases the communication audio route used by an AudioRecord. */
final class AudioInputManager {
    private static final String TAG = "AudioInputManager";
    private static final long SCO_TIMEOUT_MS = 4000;
    private static final long COMMUNICATION_ROUTE_TIMEOUT_MS = 3500;
    private final Context context;
    private final AudioManager audioManager;
    private int previousMode = AudioManager.MODE_NORMAL;
    private boolean changedMode;
    private boolean startedSco;
    private boolean communicationDeviceSet;
    private boolean previousScoOn;
    private volatile int selectedBluetoothInputId = -1;
    private volatile int selectedBluetoothInputType = -1;
    private volatile String selectedBluetoothInputName = "";
    private volatile boolean selectedBluetoothInputRemoved;
    private int selectedCommunicationDeviceId = -1;
    private BroadcastReceiver scoReceiver;
    private AudioDeviceCallback deviceCallback;
    private OnCommunicationDeviceChangedListener communicationListener;
    private final Executor communicationExecutor = Runnable::run;

    AudioInputManager(Context context) {
        this.context = context.getApplicationContext();
        this.audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
    }

    void watchBluetoothDisconnect(Runnable onDisconnect) {
        watchBluetoothDisconnect(() -> { }, onDisconnect);
    }

    // AIR20: Device callbacks trigger capture recovery when Bluetooth input changes.
    void watchBluetoothDisconnect(Runnable onBluetoothInputAdded, Runnable onDisconnect) {
        if (Build.VERSION.SDK_INT < 23 || deviceCallback != null) return;
        AudioDeviceCallback callback = new AudioDeviceCallback() {
            @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
                // A new headset should trigger recovery only when capture uses
                // the built-in input, not when another Bluetooth input is active.
                if (selectedBluetoothInputId >= 0 && !selectedBluetoothInputRemoved) return;
                for (AudioDeviceInfo device : added) {
                    if (isBluetoothInput(device)) {
                        selectedBluetoothInputRemoved = false;
                        Log.i(TAG, "Bluetooth microphone connected: " + describe(device));
                        onBluetoothInputAdded.run();
                        return;
                    }
                }
            }

            @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
                for (AudioDeviceInfo device : removed) {
                    boolean sameDevice = selectedBluetoothInputId >= 0
                            ? device.getId() == selectedBluetoothInputId
                            : isBluetoothInput(device) && device.getType() == selectedBluetoothInputType
                                    && selectedBluetoothInputName.equals(String.valueOf(device.getProductName()));
                    if (sameDevice && selectedBluetoothInputId < 0) {
                        for (AudioDeviceInfo stillAvailable : audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                            if (isBluetoothInput(stillAvailable)
                                    && stillAvailable.getType() == selectedBluetoothInputType
                                    && selectedBluetoothInputName.equals(String.valueOf(stillAvailable.getProductName()))) {
                                sameDevice = false;
                                break;
                            }
                        }
                    }
                    if (isBluetoothInput(device) && sameDevice) {
                        selectedBluetoothInputRemoved = true;
                        Log.w(TAG, "Bluetooth input disconnected during recognition: " + describe(device));
                        onDisconnect.run();
                        return;
                    }
                }
            }
        };
        try {
            audioManager.registerAudioDeviceCallback(callback, null);
            deviceCallback = callback;
        } catch (RuntimeException e) {
            deviceCallback = null;
            throw e;
        }
    }

    boolean hasSelectedBluetoothInput() {
        return selectedBluetoothInputId >= 0;
    }

    void stopWatchingBluetoothDisconnect() {
        if (deviceCallback == null) return;
        try { audioManager.unregisterAudioDeviceCallback(deviceCallback); }
        catch (IllegalArgumentException e) { Log.w(TAG, "Bluetooth device callback was already unregistered", e); }
        finally { deviceCallback = null; }
    }

    // AIR07: Prefer an available Bluetooth communication microphone; otherwise use device input.
    boolean prepare() {
        logDevices("available inputs", audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS));
        if (Build.VERSION.SDK_INT >= 31) return prepareModern();
        return prepareLegacy();
    }

    private boolean prepareModern() {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT)
                != PackageManager.PERMISSION_GRANTED) {
            Log.i(TAG, "Bluetooth route skipped: BLUETOOTH_CONNECT not granted");
            return false;
        }
        AudioDeviceInfo chosen = null;
        for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
            if (isBluetoothCommunicationDevice(device)) { chosen = device; break; }
        }
        if (chosen == null) {
            Log.i(TAG, "No Bluetooth communication device with microphone capability");
            return false;
        }
        previousMode = audioManager.getMode();
        CountDownLatch routeSelected = new CountDownLatch(1);
        try {
            Log.i(TAG, "Requesting Bluetooth communication route: " + describe(chosen));
            AudioDeviceInfo activeBeforeRequest = audioManager.getCommunicationDevice();
            boolean routeAlreadyActive = activeBeforeRequest != null
                    && activeBeforeRequest.getId() == chosen.getId();
            selectedCommunicationDeviceId = chosen.getId();
            communicationListener = (device) -> {
                if (device != null && device.getId() == selectedCommunicationDeviceId) {
                    Log.i(TAG, "Communication device changed to " + describe(device));
                    routeSelected.countDown();
                }
            };
            audioManager.addOnCommunicationDeviceChangedListener(communicationExecutor, communicationListener);
            changedMode = previousMode != AudioManager.MODE_IN_COMMUNICATION;
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            if (routeAlreadyActive) {
                Log.i(TAG, "Bluetooth communication route was already active; leaving route ownership unchanged");
                routeSelected.countDown();
            } else {
                communicationDeviceSet = audioManager.setCommunicationDevice(chosen);
            }
            if (routeAlreadyActive || communicationDeviceSet) {
                AudioDeviceInfo active = audioManager.getCommunicationDevice();
                if (active != null && active.getId() == chosen.getId()) routeSelected.countDown();
                boolean ready = routeSelected.await(COMMUNICATION_ROUTE_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                Log.i(TAG, "Communication route confirmed=" + ready);
                if (ready) return true;
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "Bluetooth communication route failed", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            Log.w(TAG, "Interrupted while waiting for Bluetooth route", e);
        }
        clearCommunicationRoute();
        if (changedMode) {
            audioManager.setMode(previousMode);
            changedMode = false;
        }
        return false;
    }

    private boolean prepareLegacy() {
        AudioDeviceInfo candidate = null;
        // SCO output indicates a connected voice-capable headset; the input is commonly
        // exposed only after SCO has connected, so verify it later through AudioRecord.
        AudioDeviceInfo[] outputs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        logDevices("available outputs", outputs);
        for (AudioDeviceInfo device : outputs) {
            if (device.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) { candidate = device; break; }
        }
        if (candidate == null) {
            Log.i(TAG, "No Bluetooth SCO input; using built-in microphone");
            return false;
        }
        previousMode = audioManager.getMode();
        previousScoOn = audioManager.isBluetoothScoOn();
        changedMode = previousMode != AudioManager.MODE_IN_COMMUNICATION;
        CountDownLatch connected = new CountDownLatch(1);
        scoReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context c, Intent intent) {
                int state = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, AudioManager.SCO_AUDIO_STATE_ERROR);
                Log.i(TAG, "SCO state=" + state);
                if (state == AudioManager.SCO_AUDIO_STATE_CONNECTED) connected.countDown();
            }
        };
        try {
            audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            IntentFilter filter = new IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED);
            if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(scoReceiver, filter, Context.RECEIVER_EXPORTED);
            else context.registerReceiver(scoReceiver, filter);
            Log.i(TAG, "Starting Bluetooth SCO for " + describe(candidate));
            if (!previousScoOn) {
                startedSco = true;
                audioManager.startBluetoothSco();
            }
            if (previousScoOn || audioManager.isBluetoothScoOn()) connected.countDown();
            boolean ready = connected.await(SCO_TIMEOUT_MS, TimeUnit.MILLISECONDS);
            Log.i(TAG, "SCO ready=" + ready);
            if (!ready) releaseRoute();
            return ready;
        } catch (Exception e) {
            Log.w(TAG, "SCO setup failed; using built-in microphone", e);
            releaseRoute();
            return false;
        }
    }

    boolean selectPreferredInput(AudioRecord record) {
        if (Build.VERSION.SDK_INT < 23 || record == null) return false;
        AudioDeviceInfo actual = record.getRoutedDevice();
        if (isBluetoothInput(actual)) {
            Log.i(TAG, "AudioRecord routed to Bluetooth input: " + describe(actual));
            return true;
        }
        for (AudioDeviceInfo input : audioManager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
            if (isBluetoothInput(input)) {
                boolean selected = record.setPreferredDevice(input);
                Log.i(TAG, "Preferred Bluetooth input " + describe(input) + ", accepted=" + selected);
                return selected;
            }
        }
        return false;
    }

    boolean verifyBluetoothInput(AudioRecord record) {
        if (record == null || Build.VERSION.SDK_INT < 23) return false;
        AudioDeviceInfo routed = record.getRoutedDevice();
        logDevices("current AudioRecord route", routed == null ? new AudioDeviceInfo[0] : new AudioDeviceInfo[]{routed});
        boolean bluetooth = isBluetoothInput(routed);
        selectedBluetoothInputId = bluetooth && routed.getId() >= 0 ? routed.getId() : -1;
        selectedBluetoothInputType = bluetooth ? routed.getType() : -1;
        selectedBluetoothInputName = bluetooth ? String.valueOf(routed.getProductName()) : "";
        Log.i(TAG, "Bluetooth microphone actually selected=" + bluetooth);
        selectedBluetoothInputRemoved = false;
        return bluetooth;
    }

    boolean awaitBluetoothInput(AudioRecord record, long timeoutMs) {
        long deadline = android.os.SystemClock.elapsedRealtime() + timeoutMs;
        do {
            if (verifyBluetoothInput(record)) return true;
            try { Thread.sleep(100); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); return false; }
        } while (android.os.SystemClock.elapsedRealtime() < deadline);
        return false;
    }

    void release() {
        releaseInternal(true);
    }

    void releaseRoute() {
        releaseInternal(false);
    }

    private void releaseInternal(boolean releaseDeviceWatcher) {
        if (releaseDeviceWatcher) stopWatchingBluetoothDisconnect();
        if (startedSco) {
            try { audioManager.stopBluetoothSco(); } catch (RuntimeException ignored) {}
            startedSco = false;
        }
        if (scoReceiver != null) {
            try { context.unregisterReceiver(scoReceiver); } catch (IllegalArgumentException ignored) {}
            scoReceiver = null;
        }
        clearCommunicationRoute();
        if (changedMode) {
            audioManager.setMode(previousMode);
            changedMode = false;
        }
        selectedBluetoothInputId = -1;
        selectedBluetoothInputType = -1;
        selectedBluetoothInputName = "";
        selectedBluetoothInputRemoved = false;
        Log.i(TAG, "Audio route released; previous mode restored where changed");
    }

    private void clearCommunicationRoute() {
        if (Build.VERSION.SDK_INT >= 31 && communicationListener != null) {
            try { audioManager.removeOnCommunicationDeviceChangedListener(communicationListener); }
            catch (RuntimeException e) { Log.w(TAG, "Could not remove communication-device listener", e); }
            communicationListener = null;
        }
        if (Build.VERSION.SDK_INT >= 31 && communicationDeviceSet) {
            try { audioManager.clearCommunicationDevice(); }
            catch (SecurityException e) { Log.w(TAG, "Could not clear communication device", e); }
            communicationDeviceSet = false;
        }
        selectedCommunicationDeviceId = -1;
    }

    private static boolean isBluetoothCommunicationDevice(AudioDeviceInfo d) {
        if (d == null) return false;
        if (Build.VERSION.SDK_INT >= 31) {
            return d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                    || d.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET;
        }
        return d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO;
    }

    private static boolean isBluetoothInput(AudioDeviceInfo d) {
        return d != null && d.isSource() && (d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
                || (Build.VERSION.SDK_INT >= 31 && d.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET));
    }

    private static void logDevices(String title, AudioDeviceInfo[] devices) {
        Log.i(TAG, title + " (" + devices.length + ")");
        for (AudioDeviceInfo d : devices) Log.i(TAG, "  " + describe(d));
    }

    private static String describe(AudioDeviceInfo d) {
        return "type=" + d.getType() + ", name=" + d.getProductName() + ", source=" + d.isSource();
    }
}
