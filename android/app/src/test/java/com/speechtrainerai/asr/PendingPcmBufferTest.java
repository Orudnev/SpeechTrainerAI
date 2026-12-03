package com.speechtrainerai.asr;

import org.junit.Test;
import java.util.List;
import static org.junit.Assert.*;

public class PendingPcmBufferTest {
    @Test public void drainsCopiedChunksInOrder() {
        PendingPcmBuffer buffer = new PendingPcmBuffer(8);
        short[] first = new short[]{1, 2};
        assertTrue(buffer.offer(first, first.length));
        first[0] = 99;
        assertTrue(buffer.offer(new short[]{3, 4}, 2));

        List<short[]> drained = buffer.drain();
        assertEquals(2, drained.size());
        assertArrayEquals(new short[]{1, 2}, drained.get(0));
        assertArrayEquals(new short[]{3, 4}, drained.get(1));
        assertEquals(0, buffer.sizeFrames());
    }

    @Test public void rejectsDataThatWouldExceedBoundWithoutDroppingEarlierAudio() {
        PendingPcmBuffer buffer = new PendingPcmBuffer(3);
        assertTrue(buffer.offer(new short[]{1, 2}, 2));
        assertFalse(buffer.offer(new short[]{3, 4}, 2));
        assertEquals(2, buffer.sizeFrames());
        assertArrayEquals(new short[]{1, 2}, buffer.drain().get(0));
    }

    @Test public void clearDropsAllPendingFrames() {
        PendingPcmBuffer buffer = new PendingPcmBuffer(4);
        assertTrue(buffer.offer(new short[]{1, 2, 3}, 3));
        buffer.clear();
        assertEquals(0, buffer.sizeFrames());
        assertTrue(buffer.drain().isEmpty());
    }
}
