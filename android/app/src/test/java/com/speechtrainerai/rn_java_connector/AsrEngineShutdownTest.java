package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;
import org.junit.Test;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import static org.junit.Assert.*;

public class AsrEngineShutdownTest {
    private static final class FakeEngine implements AsrEngine {
        final String id;
        final CountDownLatch entered = new CountDownLatch(1);
        final CountDownLatch release = new CountDownLatch(1);
        volatile boolean blockPush;
        volatile boolean inPush;
        volatile boolean stopOverlappedPush;
        volatile boolean shutdownOverlappedPush;
        volatile boolean failStop;
        volatile boolean failShutdown;
        volatile int stopCalls;
        volatile int shutdownCalls;
        FakeEngine(String id) { this.id = id; }
        @Override public String getId() { return id; }
        @Override public boolean needsExternalAudio() { return true; }
        @Override public boolean init() { return true; }
        @Override public boolean loadModel(String path) { return true; }
        @Override public boolean startRecognition(String sessionId) { return true; }
        @Override public void pushAudio(short[] data, int frames, String sessionId) {
            inPush = true;
            try {
                entered.countDown();
                if (blockPush) try { release.await(); }
                catch (InterruptedException error) { Thread.currentThread().interrupt(); }
            } finally { inPush = false; }
        }
        @Override public void stopRecognition(String sessionId) {
            stopCalls++;
            if (inPush) stopOverlappedPush = true;
            if (failStop) throw new IllegalStateException("stop failed");
        }
        @Override public void shutdown() {
            shutdownCalls++;
            if (inPush) shutdownOverlappedPush = true;
            if (failShutdown) throw new IllegalStateException("shutdown failed");
        }
    }

    @Test public void failedStopRemainsQuarantinedAndIsNotRetriedAsSuccess() {
        FakeEngine engine = new FakeEngine("fake"); engine.failStop = true;
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                "fake", "failed-stop", AsrSessionRuntimeRegistry.Role.TRAINING, engine, 1L);
        AsrEngineCleanupRegistry cleanup = new AsrEngineCleanupRegistry();
        assertTrue(cleanup.quarantine(runtime));
        try {
            cleanup.stopOnce(runtime);
            fail("expected stop failure");
        } catch (IllegalStateException expected) {
            assertEquals("stop failed", expected.getMessage());
        }
        assertTrue(cleanup.isQuarantined(engine));
        assertEquals("failed-stop", cleanup.unresolvedSessionId(engine));
        assertNotNull(runtime.stopFailure);
        try {
            cleanup.stopOnce(runtime);
            fail("failed stop must not be treated as successful cleanup");
        } catch (IllegalStateException expected) { }
        assertEquals(1, engine.stopCalls);
    }

    @Test public void ownedInstanceDisposesOnlyAfterStopAndTerminalAndExactlyOnce() {
        FakeEngine engine = new FakeEngine("vosk-en");
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                "vosk-en", "owned", AsrSessionRuntimeRegistry.Role.TRAINING, engine, 1L, true);
        runtime.engineStartAttempted = true;
        AsrEngineCleanupRegistry cleanup = new AsrEngineCleanupRegistry();
        assertTrue(cleanup.quarantine(runtime));

        cleanup.stopOnce(runtime);
        assertEquals(1, engine.stopCalls);
        assertEquals(0, engine.shutdownCalls);
        assertTrue(cleanup.isQuarantined(engine));

        cleanup.terminal(runtime);
        cleanup.stopOnce(runtime);
        cleanup.terminal(runtime);
        assertEquals(1, engine.stopCalls);
        assertEquals(1, engine.shutdownCalls);
        assertFalse(cleanup.isQuarantined(engine));
    }

    @Test public void neverStartedOwnedInstanceIsDisposedWithoutCallingStop() {
        FakeEngine engine = new FakeEngine("openai-en");
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                "openai-en", "created-only", AsrSessionRuntimeRegistry.Role.COMMAND, engine, 1L, true);
        AsrEngineCleanupRegistry cleanup = new AsrEngineCleanupRegistry();
        assertTrue(cleanup.quarantine(runtime));

        cleanup.terminal(runtime);

        assertEquals(0, engine.stopCalls);
        assertEquals(1, engine.shutdownCalls);
        assertFalse(cleanup.isQuarantined(engine));
    }

    @Test public void failedOwnedDisposalStaysQuarantinedAndBlocksGlobalShutdown() {
        FakeEngine sessionEngine = new FakeEngine("openai-en");
        sessionEngine.failShutdown = true;
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                "openai-en", "failed-dispose", AsrSessionRuntimeRegistry.Role.COMMAND, sessionEngine, 1L, true);
        runtime.engineStartAttempted = true;
        AsrEngineCleanupRegistry cleanup = new AsrEngineCleanupRegistry();
        cleanup.quarantine(runtime);
        cleanup.stopOnce(runtime);
        try {
            cleanup.terminal(runtime);
            fail("expected disposal failure");
        } catch (IllegalStateException expected) {
            assertTrue(expected.getMessage().contains("shutdown failed"));
        }
        assertTrue(cleanup.isQuarantined(sessionEngine));
        assertEquals("failed-dispose", cleanup.unresolvedSessionId(sessionEngine));

        FakeEngine prototype = new FakeEngine("openai-en");
        Map<String, AsrEngine> engines = new HashMap<>();
        engines.put("openai-en", prototype);
        AsrEngineShutdown.Result result = AsrEngineShutdown.shutdownAll(engines::get,
                new AsrEngineShutdown.WorkerProbe() {
                    @Override public boolean hasWorker(AsrEngine engine) { return false; }
                    @Override public boolean hasAnyVoskWorker() { return false; }
                }, cleanup);
        assertFalse(result.complete);
        assertEquals(0, prototype.shutdownCalls);
    }

    @Test public void permanentWorkerHangKeepsSessionQuarantinedAndSkipsShutdown() throws Exception {
        CountDownLatch workerExit = new CountDownLatch(1);
        PcmAudioRouter router = new PcmAudioRouter(2, 60, (e, s, f) -> { }, (e, s, engine) -> workerExit.countDown());
        FakeEngine vosk = new FakeEngine("vosk-en"); vosk.blockPush = true;
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                "vosk-en", "never-returns", AsrSessionRuntimeRegistry.Role.TRAINING, vosk, 1L);
        AsrEngineCleanupRegistry cleanup = new AsrEngineCleanupRegistry();
        cleanup.quarantine(runtime);
        router.register("vosk-en", runtime.sessionId, vosk);
        router.offer(new short[]{1}, 1);
        assertTrue(vosk.entered.await(2, TimeUnit.SECONDS));

        assertEquals(PcmAudioRouter.DrainResult.TIMED_OUT,
                router.drainAndRemove("vosk-en", runtime.sessionId,
                        () -> cleanup.stopOnce(runtime)));
        Map<String, AsrEngine> engines = new HashMap<>(); engines.put("vosk-en", vosk);
        AsrEngineShutdown.Result result = AsrEngineShutdown.shutdownAll(engines::get, new AsrEngineShutdown.WorkerProbe() {
            @Override public boolean hasWorker(AsrEngine engine) { return router.hasLiveWorkerForEngineInstance(engine); }
            @Override public boolean hasAnyVoskWorker() { return router.hasLiveWorkerForEngine("vosk-en"); }
        });

        try {
            assertFalse(result.complete);
            assertEquals(0, vosk.stopCalls);
            assertEquals(0, vosk.shutdownCalls);
            assertTrue(cleanup.isQuarantined(vosk));
            assertEquals(runtime.sessionId, cleanup.unresolvedSessionId(vosk));
            assertFalse(router.isAccepting("vosk-en", runtime.sessionId));
        } finally {
            vosk.release.countDown();
        }
        router.shutdown();
        assertTrue(workerExit.await(2, TimeUnit.SECONDS));
        assertFalse(router.hasLiveWorkers());
    }

    @Test public void voskShutdownIsRetriedAfterTheLastWorkerAndDeferredStopFinish() throws Exception {
        CountDownLatch deferredStop = new CountDownLatch(1);
        CountDownLatch workerExit = new CountDownLatch(1);
        PcmAudioRouter router = new PcmAudioRouter(2, 60, (e, s, f) -> { }, (e, s, engine) -> workerExit.countDown());
        FakeEngine voskEn = new FakeEngine("vosk-en"); voskEn.blockPush = true;
        FakeEngine voskRu = new FakeEngine("vosk-ru");
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                "vosk-en", "shutdown-pending", AsrSessionRuntimeRegistry.Role.TRAINING, voskEn, 1L);
        AsrEngineCleanupRegistry cleanup = new AsrEngineCleanupRegistry();
        cleanup.quarantine(runtime);
        router.register("vosk-en", runtime.sessionId, voskEn);
        router.offer(new short[]{2}, 1);
        assertTrue(voskEn.entered.await(2, TimeUnit.SECONDS));
        assertEquals(PcmAudioRouter.DrainResult.TIMED_OUT,
                router.drainAndRemove("vosk-en", runtime.sessionId, () -> {
                    cleanup.stopOnce(runtime);
                    deferredStop.countDown();
                }));

        Map<String, AsrEngine> engines = new HashMap<>();
        engines.put("vosk-en", voskEn); engines.put("vosk-ru", voskRu);
        AsrEngineShutdown.WorkerProbe probe = new AsrEngineShutdown.WorkerProbe() {
            @Override public boolean hasWorker(AsrEngine engine) { return router.hasLiveWorkerForEngineInstance(engine); }
            @Override public boolean hasAnyVoskWorker() {
                return router.hasLiveWorkerForEngine("vosk-en") || router.hasLiveWorkerForEngine("vosk-ru");
            }
        };
        try {
            AsrEngineShutdown.Result blocked = AsrEngineShutdown.shutdownAll(engines::get, probe);
            assertFalse(blocked.complete);
            assertEquals(0, voskEn.shutdownCalls);
            assertEquals(0, voskRu.shutdownCalls);
            assertFalse(voskEn.shutdownOverlappedPush);
        } finally {
            voskEn.release.countDown();
        }
        assertTrue(deferredStop.await(2, TimeUnit.SECONDS));
        assertTrue(workerExit.await(2, TimeUnit.SECONDS));
        AsrEngineShutdown.Result completed = AsrEngineShutdown.shutdownAll(engines::get, probe);
        assertTrue(completed.complete);
        assertTrue(completed.voskShutdownPerformed);
        assertEquals(1, voskEn.stopCalls);
        assertEquals(1, voskEn.shutdownCalls);
        assertEquals(0, voskRu.shutdownCalls); // One Vosk wrapper performs the global native shutdown.
        assertFalse(voskEn.stopOverlappedPush);
        assertFalse(voskEn.shutdownOverlappedPush);
        router.shutdown();
    }
}
