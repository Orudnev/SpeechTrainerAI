package com.speechtrainerai.rn_java_connector;

import com.speechtrainerai.asr.AsrEngine;
import org.junit.Test;
import java.util.Arrays;
import java.util.ArrayList;
import java.util.List;
import static org.junit.Assert.*;

public class AudioCaptureFailureFanoutTest {
    private static final class FakeEngine implements AsrEngine {
        final String id;
        final boolean external;
        FakeEngine(String id, boolean external) { this.id = id; this.external = external; }
        @Override public String getId() { return id; }
        @Override public boolean needsExternalAudio() { return external; }
        @Override public boolean init() { return true; }
        @Override public boolean loadModel(String path) { return true; }
        @Override public boolean startRecognition(String sessionId) { return true; }
        @Override public void pushAudio(short[] data, int frames, String sessionId) { }
        @Override public void stopRecognition(String sessionId) { }
        @Override public void shutdown() { }
    }

    private static AsrSessionRuntimeRegistry.Runtime runtime(String engineId, String sessionId, boolean external) {
        AsrSessionRuntimeRegistry.Role role = sessionId.equals("training")
                ? AsrSessionRuntimeRegistry.Role.TRAINING : AsrSessionRuntimeRegistry.Role.COMMAND;
        AsrSessionRuntimeRegistry.Runtime runtime = new AsrSessionRuntimeRegistry.Runtime(
                engineId, sessionId, role, new FakeEngine(engineId, external), 1L);
        runtime.state = AsrSessionRuntimeRegistry.State.ACTIVE;
        return runtime;
    }

    @Test public void captureReadFailureIsDeliveredToAllActiveExternalSessionsOnly() {
        AsrSessionRuntimeRegistry.Runtime training = runtime("external-a", "training", true);
        AsrSessionRuntimeRegistry.Runtime command = runtime("external-b", "command", true);
        AsrSessionRuntimeRegistry.Runtime androidRecognizer = runtime("android", "android-session", false);
        List<String> handled = new ArrayList<>();

        AudioCaptureFailureFanout.dispatch(4L, 4L,
                Arrays.asList(training, command, androidRecognizer), affected -> {
                    handled.add(affected.sessionId);
                    affected.state = AsrSessionRuntimeRegistry.State.DRAINING;
                });

        assertEquals(Arrays.asList("training", "command"), handled);
        assertEquals(AsrSessionRuntimeRegistry.State.DRAINING, training.state);
        assertEquals(AsrSessionRuntimeRegistry.State.DRAINING, command.state);
        assertEquals(AsrSessionRuntimeRegistry.State.ACTIVE, androidRecognizer.state);
    }

    @Test public void staleCaptureGenerationCannotNotifySessionsInNewGeneration() {
        AsrSessionRuntimeRegistry.Runtime newSession = runtime("external", "training", true);
        List<String> handled = new ArrayList<>();

        AudioCaptureFailureFanout.dispatch(3L, 4L, Arrays.asList(newSession),
                affected -> handled.add(affected.sessionId));

        assertTrue(handled.isEmpty());
        assertEquals(AsrSessionRuntimeRegistry.State.ACTIVE, newSession.state);
    }
}
