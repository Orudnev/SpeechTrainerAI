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

    @Test
    public void delayedDispatcherDoesNotHoldSessionWaitAfterDeadlineAndKeepsQueuedOrder() throws Exception {
        AsrEventDispatcher dispatcher = new AsrEventDispatcher();
        AsrShutdownCoordinator coordinator = new AsrShutdownCoordinator();
        List<String> delivered = Collections.synchronizedList(new ArrayList<>());
        CountDownLatch blockerStarted = new CountDownLatch(1);
        CountDownLatch releaseBlocker = new CountDownLatch(1);
        CountDownLatch terminalDelivered = new CountDownLatch(1);
        dispatcher.dispatch(() -> {
            blockerStarted.countDown();
            try { releaseBlocker.await(); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); }
            delivered.add("earlier-result");
        });
        assertTrue(blockerStarted.await(1, TimeUnit.SECONDS));
        dispatcher.dispatch(() -> delivered.add("queued-terminal"));
        coordinator.begin(Collections.singletonList("session"));

        assertEquals(Collections.singleton("session"), coordinator.forceTerminalForRemaining());
        assertTrue(coordinator.isSessionWaitComplete());
        assertTrue(coordinator.isReady());
        assertTrue(coordinator.hasPendingForcedDeliveries());
        assertTrue(coordinator.claimCleanup());
        assertTrue(dispatcher.dispatch(() -> {
            delivered.add("forced-terminal-delivery");
            coordinator.terminal("session");
            terminalDelivered.countDown();
        }));

        releaseBlocker.countDown();
        assertTrue(terminalDelivered.await(1, TimeUnit.SECONDS));
        assertEquals(java.util.Arrays.asList("earlier-result", "queued-terminal", "forced-terminal-delivery"), delivered);
        assertFalse(coordinator.terminal("session"));
        assertFalse(coordinator.hasPendingForcedDeliveries());
        assertTrue(dispatcher.shutdownAndDrain(1000));
    }

    @Test
    public void reinitializationWaitsUntilShutdownDispatcherIsFullyClosed() throws Exception {
        AsrEventDispatcher dispatcher = new AsrEventDispatcher();
        AsrShutdownCoordinator coordinator = new AsrShutdownCoordinator();
        CountDownLatch blockedTaskStarted = new CountDownLatch(1);
        CountDownLatch releaseTask = new CountDownLatch(1);
        CountDownLatch dispatcherClosed = new CountDownLatch(1);
        dispatcher.dispatch(() -> {
            blockedTaskStarted.countDown();
            try { releaseTask.await(); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); }
        });
        assertTrue(blockedTaskStarted.await(1, TimeUnit.SECONDS));
        coordinator.begin(Collections.emptyList());
        assertTrue(coordinator.claimCleanup());

        Thread cleanup = new Thread(() -> {
            assertTrue(dispatcher.shutdownAndDrain(1000));
            coordinator.complete();
            dispatcherClosed.countDown();
        });
        cleanup.start();
        assertFalse(dispatcherClosed.await(100, TimeUnit.MILLISECONDS));
        assertFalse(coordinator.canInitialize());

        releaseTask.countDown();
        assertTrue(dispatcherClosed.await(1, TimeUnit.SECONDS));
        assertTrue(coordinator.canInitialize());
        coordinator.reset();
        dispatcher.reopen();
        CountDownLatch reopenedDelivery = new CountDownLatch(1);
        assertTrue(dispatcher.dispatch(reopenedDelivery::countDown));
        assertTrue(reopenedDelivery.await(1, TimeUnit.SECONDS));
        assertTrue(dispatcher.shutdownAndDrain(1000));
    }

    @Test
    public void stuckDispatcherIsBoundedAndCannotReopenUntilRetiredThreadStops() throws Exception {
        AsrEventDispatcher dispatcher = new AsrEventDispatcher();
        CountDownLatch taskStarted = new CountDownLatch(1);
        CountDownLatch releaseTask = new CountDownLatch(1);
        CountDownLatch taskFinished = new CountDownLatch(1);
        dispatcher.dispatch(() -> {
            taskStarted.countDown();
            boolean released = false;
            while (!released) {
                try { releaseTask.await(); released = true; }
                catch (InterruptedException ignored) { /* Simulate an uninterruptible emitter. */ }
            }
            taskFinished.countDown();
        });
        assertTrue(taskStarted.await(1, TimeUnit.SECONDS));

        assertFalse(dispatcher.shutdownAndDrain(50));
        assertFalse(dispatcher.reopen());
        releaseTask.countDown();
        assertTrue(taskFinished.await(1, TimeUnit.SECONDS));

        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(1);
        while (!dispatcher.reopen() && System.nanoTime() < deadline) Thread.sleep(5);
        assertTrue(dispatcher.dispatch(() -> { }));
        assertTrue(dispatcher.shutdownAndDrain(1000));
    }
}
