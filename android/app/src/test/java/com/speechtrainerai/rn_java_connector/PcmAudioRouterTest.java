package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;
import org.junit.Test;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

public class PcmAudioRouterTest {
    private static final class FakeEngine implements AsrEngine {
        final List<short[]> arrays = Collections.synchronizedList(new ArrayList<>());
        final List<Integer> values = Collections.synchronizedList(new ArrayList<>());
        final List<String> sessions = Collections.synchronizedList(new ArrayList<>());
        final CountDownLatch firstEntered = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        volatile boolean block;
        volatile boolean fail;
        volatile boolean inPushAudio;
        volatile boolean stopOverlappedPush;
        volatile boolean shutdownOverlappedPush;
        volatile int stopCalls;
        volatile int shutdownCalls;
        @Override public String getId() { return "fake"; }
        @Override public boolean needsExternalAudio() { return true; }
        @Override public boolean init() { return true; }
        @Override public boolean loadModel(String path) { return true; }
        @Override public boolean startRecognition(String sessionId) { return true; }
        @Override public void pushAudio(short[] data, int frames, String sessionId) {
            inPushAudio = true;
            try {
                arrays.add(data); values.add((int) data[0]); sessions.add(sessionId); firstEntered.countDown();
                if (block) try { release.await(); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                if (fail) throw new RuntimeException("expected");
            } finally { inPushAudio = false; }
        }
        @Override public void stopRecognition(String sessionId) {
            stopCalls++;
            if (inPushAudio) stopOverlappedPush = true;
        }
        @Override public void shutdown() {
            shutdownCalls++;
            if (inPushAudio) shutdownOverlappedPush = true;
        }
    }

    private static void await(CountDownLatch latch) throws Exception { assertTrue(latch.await(2, TimeUnit.SECONDS)); }

    @Test public void fansOutSameChunkAndKeepsQueuesIndependentWithDropOldest() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter(2);
        FakeEngine slow = new FakeEngine(); slow.block = true;
        FakeEngine other = new FakeEngine();
        router.register("e1", "s1", slow); router.register("e2", "s2", other);
        router.offer(new short[]{1}, 1); await(slow.firstEntered);
        Thread.sleep(50); // allow the second worker to consume chunk 1
        for (short n = 2; n <= 5; n++) router.offer(new short[]{n}, 1);
        assertEquals(2, router.queuedChunks("e1", "s1"));
        assertEquals(2, router.droppedChunks("e1", "s1"));
        slow.release.countDown();
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, router.drainAndRemove("e1", "s1"));
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, router.drainAndRemove("e2", "s2"));
        assertTrue(other.values.contains(1));
        assertEquals(1, (int) slow.values.get(0));
        assertEquals(4, (int) slow.values.get(1));
        assertEquals(5, (int) slow.values.get(2));
        assertSame(slow.arrays.get(0), other.arrays.get(0));
    }

    @Test public void drainingRejectsNewAudioAndDrainsAcceptedChunksBeforeReturning() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter(8);
        FakeEngine engine = new FakeEngine(); engine.block = true;
        router.register("e", "old", engine);
        short[] input = new short[]{7};
        router.offer(input, 1); await(engine.firstEntered);
        router.offer(new short[]{6}, 1);
        java.util.concurrent.atomic.AtomicReference<PcmAudioRouter.DrainResult> result =
                new java.util.concurrent.atomic.AtomicReference<>();
        CountDownLatch drainStarted = new CountDownLatch(1);
        CountDownLatch drainCompleted = new CountDownLatch(1);
        Thread stopper = new Thread(() -> {
            drainStarted.countDown();
            result.set(router.drainAndRemove("e", "old"));
            drainCompleted.countDown();
        });
        stopper.start();
        await(drainStarted);
        try {
            assertFalse("drain must remain pending while pushAudio is blocked",
                    drainCompleted.await(100, TimeUnit.MILLISECONDS));
            assertEquals(1, engine.values.size());
        } finally {
            engine.release.countDown();
        }
        assertTrue("drain should finish after the accepted chunks are processed",
                drainCompleted.await(2, TimeUnit.SECONDS));
        stopper.join();
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, result.get());
        assertEquals(2, engine.values.size());
        assertEquals(6, (int) engine.values.get(1));
        router.offer(new short[]{8}, 1);
        assertEquals(2, engine.values.size());
        assertFalse(engine.arrays.isEmpty());
        assertNotSame(input, engine.arrays.get(0));
        assertTrue(router.register("e", "new", new FakeEngine()));
        router.shutdown();
    }

    @Test public void consumerFailureDoesNotStopOtherWorker() throws Exception {
        List<String> failures = Collections.synchronizedList(new ArrayList<>());
        PcmAudioRouter router = new PcmAudioRouter((engine, session, failure) -> failures.add(session + ":" + failure));
        FakeEngine failing = new FakeEngine(); failing.fail = true;
        FakeEngine healthy = new FakeEngine();
        router.register("e1", "s1", failing); router.register("e2", "s2", healthy);
        router.offer(new short[]{4}, 1);
        await(healthy.firstEntered);
        assertEquals(PcmAudioRouter.DrainResult.FAILED, router.drainAndRemove("e1", "s1"));
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, router.drainAndRemove("e2", "s2"));
        assertEquals(1, healthy.values.size());
        assertEquals(Collections.singletonList("s1:PUSH_AUDIO_FAILED"), failures);
    }

    @Test public void sameEngineIdFansOutToDistinctSessionOwnedInstances() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter();
        FakeEngine training = new FakeEngine();
        FakeEngine command = new FakeEngine();
        assertNotSame(training, command);
        assertTrue(router.register("vosk-en", "training-session", training));
        assertTrue(router.register("vosk-en", "command-session", command));
        router.offer(new short[]{42}, 1);
        await(training.firstEntered);
        await(command.firstEntered);
        assertEquals(Collections.singletonList("training-session"), training.sessions);
        assertEquals(Collections.singletonList("command-session"), command.sessions);
        assertEquals(PcmAudioRouter.DrainResult.DRAINED,
                router.drainAndRemove("vosk-en", "training-session"));
        assertEquals(PcmAudioRouter.DrainResult.DRAINED,
                router.drainAndRemove("vosk-en", "command-session"));
        router.shutdown();
    }

    @Test public void drainTimeoutQuarantinesConsumerWhileAnotherConsumerKeepsWorking() throws Exception {
        List<String> failures = Collections.synchronizedList(new ArrayList<>());
        PcmAudioRouter router = new PcmAudioRouter(8, 100,
                (engine, session, failure) -> failures.add(session + ":" + failure));
        FakeEngine hung = new FakeEngine(); hung.block = true;
        FakeEngine healthy = new FakeEngine();
        router.register("e1", "hung-session", hung);
        router.register("e2", "healthy-session", healthy);
        router.offer(new short[]{1}, 1);
        await(hung.firstEntered); await(healthy.firstEntered);
        try {
            assertEquals(PcmAudioRouter.DrainResult.TIMED_OUT,
                    router.drainAndRemove("e1", "hung-session"));
            assertFalse(router.isAccepting("e1", "hung-session"));
            router.offer(new short[]{2}, 1);
            awaitValue(healthy, 2);
            assertEquals(Collections.singletonList("hung-session:WORKER_DRAIN_TIMEOUT"), failures);
            assertEquals(Collections.singletonList(1), hung.values);
            assertEquals(PcmAudioRouter.DrainResult.DRAINED,
                    router.drainAndRemove("e2", "healthy-session"));
            healthy.stopRecognition("healthy-session");
            assertEquals(1, healthy.stopCalls);
            long shutdownStarted = System.nanoTime();
            router.shutdown();
            assertTrue("router shutdown must stay bounded with a hung worker",
                    TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - shutdownStarted) < 1000);
            assertTrue(router.hasLiveWorkerForEngine("e1"));
        } finally {
            hung.release.countDown();
        }
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        while (router.hasLiveWorkerForEngine("e1") && System.nanoTime() < deadline) Thread.sleep(10);
        assertFalse(router.hasLiveWorkerForEngine("e1"));
        assertEquals(Collections.singletonList(1), hung.values);
    }

    @Test public void timedOutWorkerRunsDeferredStopExactlyOnceAfterPushReturns() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter(4, 80, (e, s, f) -> { });
        FakeEngine engine = new FakeEngine(); engine.block = true;
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                "fake", "deferred", AsrSessionRuntimeRegistry.Role.TRAINING, engine, 1L, true);
        runtime.engineStartAttempted = true;
        AsrEngineCleanupRegistry cleanup = new AsrEngineCleanupRegistry();
        assertTrue(cleanup.quarantine(runtime));
        CountDownLatch deferredStopFinished = new CountDownLatch(1);
        router.register("fake", "deferred", engine);
        router.offer(new short[]{3}, 1);
        await(engine.firstEntered);

        assertEquals(PcmAudioRouter.DrainResult.TIMED_OUT, router.drainAndRemove("fake", "deferred",
                new PcmAudioRouter.DeferredCleanup() {
                    @Override public void onWorkerExit() {
                        cleanup.stopOnce(runtime);
                        deferredStopFinished.countDown();
                    }
                }));
        assertEquals(0, engine.stopCalls);
        assertTrue(cleanup.isQuarantined(engine));
        cleanup.terminal(runtime);
        assertEquals("terminal delivery must not dispose during a blocked PCM push", 0, engine.shutdownCalls);

        engine.release.countDown();
        assertTrue("deferred stop should run when the worker exits",
                deferredStopFinished.await(2, TimeUnit.SECONDS));
        assertEquals(1, engine.stopCalls);
        assertEquals(1, engine.shutdownCalls);
        cleanup.stopOnce(runtime);
        assertEquals("duplicate stop must be a no-op", 1, engine.stopCalls);
        assertFalse(engine.stopOverlappedPush);
        assertFalse(engine.shutdownOverlappedPush);
        assertFalse(cleanup.isQuarantined(engine));
        router.shutdown();
    }

    @Test public void workerFinishingAtTimeoutSignalStillGetsOneDeferredStop() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter(4, 80, (e, s, f) -> { });
        FakeEngine engine = new FakeEngine(); engine.block = true;
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                "fake", "boundary", AsrSessionRuntimeRegistry.Role.TRAINING, engine, 1L);
        AsrEngineCleanupRegistry cleanup = new AsrEngineCleanupRegistry();
        cleanup.quarantine(runtime);
        CountDownLatch timedOut = new CountDownLatch(1);
        CountDownLatch stopFinished = new CountDownLatch(1);
        router.register("fake", "boundary", engine);
        router.offer(new short[]{4}, 1);
        await(engine.firstEntered);

        PcmAudioRouter.DrainResult result = router.drainAndRemove("fake", "boundary",
                new PcmAudioRouter.DeferredCleanup() {
                    @Override public void onDrainTimedOut() {
                        timedOut.countDown();
                        engine.release.countDown(); // Release at the committed timeout boundary.
                    }
                    @Override public void onWorkerExit() {
                        cleanup.stopOnce(runtime);
                        stopFinished.countDown();
                    }
                });
        assertTrue(timedOut.await(1, TimeUnit.SECONDS));
        assertEquals(PcmAudioRouter.DrainResult.TIMED_OUT, result);
        assertTrue(stopFinished.await(2, TimeUnit.SECONDS));
        assertEquals(1, engine.stopCalls);
        assertFalse(engine.stopOverlappedPush);
        router.shutdown();
    }

    private static void awaitValue(FakeEngine engine, int expected) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2);
        while (System.nanoTime() < deadline && !engine.values.contains(expected)) Thread.sleep(10);
        assertTrue("expected PCM value " + expected + " was not processed", engine.values.contains(expected));
    }

    @Test public void drainingWaitsForCurrentAndQueuedChunksAndRejectsLaterChunks() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter(4);
        FakeEngine engine = new FakeEngine(); engine.block = true;
        router.register("e", "s", engine);
        router.offer(new short[]{1}, 1); await(engine.firstEntered);
        router.offer(new short[]{2}, 1);
        router.beginDraining("e", "s");
        router.offer(new short[]{3}, 1);
        Thread stopper = new Thread(() -> router.drainAndRemove("e", "s"));
        stopper.start();
        Thread.sleep(50);
        assertTrue(stopper.isAlive());
        engine.release.countDown();
        stopper.join(2000);
        assertFalse(stopper.isAlive());
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, router.drainAndRemove("e", "s"));
        assertEquals(2, engine.values.size());
        assertEquals(1, (int) engine.values.get(0));
        assertEquals(2, (int) engine.values.get(1));
    }

    @Test public void pauseWaitsForCurrentPushDropsQueuedAudioAndResumeStartsFresh() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter(4);
        FakeEngine command = new FakeEngine(); command.block = true;
        FakeEngine training = new FakeEngine();
        router.register("vosk-ru", "command", command);
        router.register("vosk-en", "training", training);
        router.offer(new short[]{1}, 1);
        await(command.firstEntered);
        router.offer(new short[]{2}, 1);

        java.util.concurrent.atomic.AtomicBoolean pauseResult = new java.util.concurrent.atomic.AtomicBoolean();
        CountDownLatch pauseFinished = new CountDownLatch(1);
        Thread pauser = new Thread(() -> {
            pauseResult.set(router.pause("vosk-ru", "command"));
            pauseFinished.countDown();
        });
        pauser.start();
        assertFalse("pause must wait for the in-flight pushAudio call",
                pauseFinished.await(100, TimeUnit.MILLISECONDS));
        command.release.countDown();
        assertTrue(pauseFinished.await(2, TimeUnit.SECONDS));
        pauser.join();
        assertTrue(pauseResult.get());

        router.offer(new short[]{3}, 1);
        awaitValue(training, 3);
        assertEquals(Collections.singletonList(1), command.values);
        assertTrue(router.resume("vosk-ru", "command"));
        command.block = false;
        router.offer(new short[]{4}, 1);
        awaitValue(command, 4);
        assertEquals("queued/pre-pause PCM must not be replayed", Collections.singletonList(1),
                command.values.subList(0, 1));
        assertFalse(command.values.contains(2));
        assertFalse(command.values.contains(3));
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, router.drainAndRemove("vosk-ru", "command"));
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, router.drainAndRemove("vosk-en", "training"));
    }

    @Test public void oldSessionChunksCannotReachNewSessionWithSameEngineId() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter();
        FakeEngine oldSession = new FakeEngine();
        router.register("same-engine", "old-session", oldSession);
        router.offer(new short[]{1}, 1);
        await(oldSession.firstEntered);
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, router.drainAndRemove("same-engine", "old-session"));
        FakeEngine newSession = new FakeEngine();
        assertTrue(router.register("same-engine", "new-session", newSession));
        router.offer(new short[]{2}, 1);
        await(newSession.firstEntered);
        assertEquals(PcmAudioRouter.DrainResult.DRAINED, router.drainAndRemove("same-engine", "new-session"));
        assertEquals(Collections.singletonList(1), oldSession.values);
        assertEquals(Collections.singletonList(2), newSession.values);
    }

    @Test public void shutdownJoinsAndRemovesEveryWorker() throws Exception {
        PcmAudioRouter router = new PcmAudioRouter();
        FakeEngine first = new FakeEngine(); first.block = true;
        FakeEngine second = new FakeEngine(); second.block = true;
        router.register("e1", "shutdown-one", first);
        router.register("e2", "shutdown-two", second);
        router.offer(new short[]{1}, 1);
        await(first.firstEntered); await(second.firstEntered);
        first.release.countDown(); second.release.countDown();
        router.shutdown();
        for (Thread thread : Thread.getAllStackTraces().keySet()) {
            assertFalse(thread.getName().equals("AsrPcm-shutdown-one") || thread.getName().equals("AsrPcm-shutdown-two"));
        }
    }
}
