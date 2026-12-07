package com.speechtrainerai.rn_java_connector;

import org.junit.Test;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class AsrLifecycleEventDeliveryTest {
    @Test
    public void terminalCallbackWaitingBehindShutdownCannotSendOldGeneration() throws Exception {
        Object lifecycleLock = new Object();
        Object audioLock = new Object();
        AtomicInteger generation = new AtomicInteger(1);
        AtomicBoolean eventSent = new AtomicBoolean();
        AtomicBoolean stopped = new AtomicBoolean();
        CountDownLatch shutdownHasLifecycleLock = new CountDownLatch(1);
        CountDownLatch callbackStarted = new CountDownLatch(1);
        CountDownLatch callbackFinished = new CountDownLatch(1);

        synchronized (audioLock) {
            Thread shutdown = new Thread(() -> {
                synchronized (lifecycleLock) {
                    shutdownHasLifecycleLock.countDown();
                    synchronized (audioLock) {
                        generation.incrementAndGet();
                    }
                }
            });
            shutdown.start();
            assertTrue(shutdownHasLifecycleLock.await(1, TimeUnit.SECONDS));

            Thread callback = new Thread(() -> {
                callbackStarted.countDown();
                AsrLifecycleEventDelivery.deliverTerminal(lifecycleLock, audioLock, 1,
                        generation::get, () -> true,
                        () -> { stopped.set(true); return true; },
                        () -> eventSent.set(true));
                callbackFinished.countDown();
            });
            callback.start();
            assertTrue(callbackStarted.await(1, TimeUnit.SECONDS));
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(1);
            while (callback.getState() != Thread.State.BLOCKED && System.nanoTime() < deadline) Thread.yield();
            assertEquals(Thread.State.BLOCKED, callback.getState());
        }

        assertTrue(callbackFinished.await(1, TimeUnit.SECONDS));
        assertEquals(2, generation.get());
        assertFalse(stopped.get());
        assertFalse(eventSent.get());
    }

    @Test
    public void terminalEventIsNotSentWhenRuntimeWasRemoved() {
        AtomicBoolean runtimePresent = new AtomicBoolean(false);
        AtomicBoolean markStoppedCalled = new AtomicBoolean();
        AtomicBoolean eventSent = new AtomicBoolean();

        boolean delivered = AsrLifecycleEventDelivery.deliverTerminal(new Object(), new Object(), 4,
                () -> 4, runtimePresent::get,
                () -> { markStoppedCalled.set(true); return true; },
                () -> eventSent.set(true));

        assertFalse(delivered);
        assertFalse(markStoppedCalled.get());
        assertFalse(eventSent.get());
    }

    @Test
    public void terminalEventIsSentOnlyAfterRuntimeSuccessfullyStops() {
        AtomicBoolean eventSent = new AtomicBoolean();
        boolean delivered = AsrLifecycleEventDelivery.deliverTerminal(new Object(), new Object(), 2,
                () -> 2, () -> true, () -> false, () -> eventSent.set(true));

        assertFalse(delivered);
        assertFalse(eventSent.get());

        delivered = AsrLifecycleEventDelivery.deliverTerminal(new Object(), new Object(), 2,
                () -> 2, () -> true, () -> true, () -> eventSent.set(true));
        assertTrue(delivered);
        assertTrue(eventSent.get());
    }

    @Test
    public void oldSpeechResultIsDroppedAndCurrentGenerationStillDelivers() {
        Object lifecycleLock = new Object();
        AtomicInteger generation = new AtomicInteger(7);
        AtomicInteger sentCount = new AtomicInteger();

        boolean oldDelivered = AsrLifecycleEventDelivery.deliver(lifecycleLock, 6,
                generation::get, () -> true, sentCount::incrementAndGet);
        boolean currentDelivered = AsrLifecycleEventDelivery.deliver(lifecycleLock, 7,
                generation::get, () -> true, sentCount::incrementAndGet);

        assertFalse(oldDelivered);
        assertTrue(currentDelivered);
        assertEquals(1, sentCount.get());
    }
}
