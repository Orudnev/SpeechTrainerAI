package com.speechtrainerai.asr;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/** Bounded FIFO for PCM captured while a realtime ASR session is not ready. */
final class PendingPcmBuffer {
    private final int maxFrames;
    private final ArrayDeque<short[]> chunks = new ArrayDeque<>();
    private int frames;

    PendingPcmBuffer(int maxFrames) {
        if (maxFrames <= 0) throw new IllegalArgumentException("maxFrames must be positive");
        this.maxFrames = maxFrames;
    }

    synchronized boolean offer(short[] pcm, int count) {
        int safeCount = Math.min(count, pcm == null ? 0 : pcm.length);
        if (safeCount <= 0 || frames + safeCount > maxFrames) return false;
        short[] copy = new short[safeCount];
        System.arraycopy(pcm, 0, copy, 0, safeCount);
        chunks.addLast(copy);
        frames += safeCount;
        return true;
    }

    synchronized List<short[]> drain() {
        List<short[]> drained = new ArrayList<>(chunks);
        chunks.clear();
        frames = 0;
        return drained;
    }

    synchronized void clear() {
        chunks.clear();
        frames = 0;
    }

    synchronized int sizeFrames() { return frames; }
}
