package com.speechtrainerai.sound;

import android.media.AudioAttributes;
import android.media.SoundPool;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.speechtrainerai.R;
import java.util.Collections;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Map;

/** Owns one preloaded SoundPool for the lifetime of the React Native module. */
public final class SoundEffectsModule extends ReactContextBaseJavaModule {
    private static final int MAX_STREAMS = 4;
    // Add only real res/raw files here. UID values are deliberately independent of Android resource names.
    private static final Map<String, Integer> SOUND_RESOURCES;
    static {
        Map<String, Integer> resources = new HashMap<>();
        resources.put("keypress", R.raw.keypress);
        SOUND_RESOURCES = Collections.unmodifiableMap(resources);
    }

    private final Object lock = new Object();
    private final SoundPool soundPool;
    private final Map<String, Integer> soundIdByUid = new HashMap<>();
    private final Map<String, Integer> loadStatusByUid = new HashMap<>();
    private final ArrayList<Promise> loadWaiters = new ArrayList<>();
    private boolean released;

    SoundEffectsModule(ReactApplicationContext context) {
        super(context);
        AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_GAME)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
        soundPool = new SoundPool.Builder().setMaxStreams(MAX_STREAMS).setAudioAttributes(attributes).build();
        soundPool.setOnLoadCompleteListener((pool, soundId, status) -> onLoadComplete(soundId, status));
        // SoundPool.load is asynchronous. Keep its returned IDs until each callback updates state.
        synchronized (lock) {
            for (Map.Entry<String, Integer> entry : SOUND_RESOURCES.entrySet()) {
                loadStatusByUid.put(entry.getKey(), 0);
                int soundId = soundPool.load(context, entry.getValue(), 1);
                if (soundId == 0) {
                    loadStatusByUid.put(entry.getKey(), -1);
                } else {
                    soundIdByUid.put(entry.getKey(), soundId);
                }
            }
        }
    }

    @Override public String getName() { return "SoundEffects"; }

    @ReactMethod
    public void waitUntilReady(Promise promise) {
        synchronized (lock) {
            if (released) { promise.reject("SOUND_POOL_RELEASED", "Sound pool has been released"); return; }
            for (Map.Entry<String, Integer> entry : loadStatusByUid.entrySet()) {
                if (entry.getValue() == 0) { loadWaiters.add(promise); return; }
                if (entry.getValue() < 0) { promise.reject("SOUND_LOAD_FAILED", "Failed to load sound: " + entry.getKey()); return; }
            }
            promise.resolve(null);
        }
    }

    @ReactMethod
    public void play(String uid, Promise promise) {
        synchronized (lock) {
            if (released) { promise.reject("SOUND_POOL_RELEASED", "Sound pool has been released"); return; }
            Integer soundId = soundIdByUid.get(uid);
            if (soundId == null) { promise.reject("UNKNOWN_SOUND_UID", "Unknown sound UID: " + uid); return; }
            Integer status = loadStatusByUid.get(uid);
            if (status == null || status == 0) { promise.reject("SOUND_NOT_READY", "Sound is still loading: " + uid); return; }
            if (status < 0) { promise.reject("SOUND_LOAD_FAILED", "Sound failed to load: " + uid); return; }
            int streamId = soundPool.play(soundId, 1f, 1f, 1, 0, 1f);
            if (streamId == 0) { promise.reject("SOUND_PLAY_FAILED", "SoundPool could not start sound: " + uid); return; }
            // SoundPool exposes no reliable playback-complete callback. Resolve with its stream ID on start.
            promise.resolve(streamId);
        }
    }

    private void onLoadComplete(int soundId, int status) {
        synchronized (lock) {
            for (Map.Entry<String, Integer> entry : soundIdByUid.entrySet()) {
                if (entry.getValue() == soundId) {
                    loadStatusByUid.put(entry.getKey(), status == 0 ? 1 : -1);
                    break;
                }
            }
            if (!loadWaiters.isEmpty()) {
                for (Map.Entry<String, Integer> entry : loadStatusByUid.entrySet()) {
                    if (entry.getValue() == 0) return;
                    if (entry.getValue() < 0) {
                        for (Promise waiter : loadWaiters) waiter.reject("SOUND_LOAD_FAILED", "Failed to load sound: " + entry.getKey());
                        loadWaiters.clear();
                        return;
                    }
                }
                for (Promise waiter : loadWaiters) waiter.resolve(null);
                loadWaiters.clear();
            }
        }
    }

    @Override public void invalidate() {
        synchronized (lock) {
            if (!released) {
                released = true;
                for (Promise waiter : loadWaiters) waiter.reject("SOUND_POOL_RELEASED", "Sound pool was released while loading");
                loadWaiters.clear();
                soundPool.setOnLoadCompleteListener(null);
                soundPool.release();
            }
        }
        super.invalidate();
    }
}
