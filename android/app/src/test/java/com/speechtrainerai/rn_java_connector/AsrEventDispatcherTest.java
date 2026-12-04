package com.speechtrainerai.rn_java_connector;

import org.junit.Test;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class AsrEventDispatcherTest {
    @Test
    public void dispatchDoesNotBlockCallbackWaitingForAudioLock() throws Exception {
        AsrEventDispatcher dispatcher = new AsrEventDispatcher();
        Object audioLock = new Object();
        CountDownLatch callbackReturned = new CountDownLatch(1);
        CountDownLatch deliveryCompleted = new CountDownLatch(1);
        AtomicBoolean eventAccepted = new AtomicBoolean();
        synchronized (audioLock) {
            Thread callbackThread = new Thread(() -> {
                eventAccepted.set(dispatcher.dispatch(() -> {
                    synchronized (audioLock) { deliveryCompleted.countDown(); }
                }));
                callbackReturned.countDown();
            }, "simulated-asr-main-callback");
            callbackThread.start();
            assertTrue(callbackReturned.await(250, TimeUnit.MILLISECONDS));
        }

        assertTrue(eventAccepted.get());
        assertTrue(deliveryCompleted.await(1, TimeUnit.SECONDS));
        dispatcher.shutdownAndAwait(1000);
    }

    @Test
    public void serialDispatcherPreservesFinalBeforeTerminalOrder() throws Exception {
        AsrEventDispatcher dispatcher = new AsrEventDispatcher();
        List<String> delivered = Collections.synchronizedList(new ArrayList<>());
        CountDownLatch terminalDelivered = new CountDownLatch(1);

        assertTrue(dispatcher.dispatch(() -> delivered.add("final")));
        assertTrue(dispatcher.dispatch(() -> {
            delivered.add("terminal");
            terminalDelivered.countDown();
        }));

        assertTrue(terminalDelivered.await(1, TimeUnit.SECONDS));
        assertEquals(java.util.Arrays.asList("final", "terminal"), delivered);
        dispatcher.shutdownAndAwait(1000);
    }

    @Test
    public void shutdownDrainsQueuedEventsAndCanBeReopened() throws Exception {
        AsrEventDispatcher dispatcher = new AsrEventDispatcher();
        CountDownLatch delivered = new CountDownLatch(1);
        assertTrue(dispatcher.dispatch(delivered::countDown));
        dispatcher.shutdownAndAwait(1000);
        assertEquals(0, delivered.getCount());
        assertFalse(dispatcher.dispatch(() -> { }));

        dispatcher.reopen();
        CountDownLatch afterReopen = new CountDownLatch(1);
        assertTrue(dispatcher.dispatch(afterReopen::countDown));
        assertTrue(afterReopen.await(1, TimeUnit.SECONDS));
        dispatcher.shutdownAndAwait(1000);
    }
}
