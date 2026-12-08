package com.speechtrainerai.rn_java_connector;

import java.util.List;

/** Delivers one capture-generation failure to every active session using external capture. */
final class AudioCaptureFailureFanout {
    interface Handler { void onFailure(AsrSessionRuntimeRegistry.Runtime runtime); }
    private AudioCaptureFailureFanout() { }

    static void dispatch(long failedGeneration, long currentGeneration,
                         List<AsrSessionRuntimeRegistry.Runtime> runtimes,
                         Handler handler) {
        if (failedGeneration != currentGeneration) return;
        for (AsrSessionRuntimeRegistry.Runtime runtime : runtimes) {
            if (runtime.state == AsrSessionRuntimeRegistry.State.ACTIVE
                    && runtime.engine.needsExternalAudio()) handler.onFailure(runtime);
        }
    }
}
