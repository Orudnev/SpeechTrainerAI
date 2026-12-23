import { errorFields, sessionFields, trainerLog, type TrainerDiag } from "../trainerDiag";
import { AsrEngineId } from "../asr/types";
import { AsrService, AsrSessionIdentity } from "../asr/AsrService";
import { TtsCoordinator } from "../tts/TtsCoordinator";

/**
 * Core loop:
 * Stop ASR → Speak prompt → Restart ASR
 */
// [CM_TK_01] Останавливает Training ASR, озвучивает prompt и запускает ASR заново.
export async function speakAndListen(
  text: string,
  engineId: AsrEngineId,
  isCancelled: () => boolean = () => false,
  diag?: TrainerDiag,
): Promise<AsrSessionIdentity | null> {
  const log = (event: string, fields?: object) => trainerLog(diag, event, {engineId, ...fields});
  let stage = "ENTER";
  const begin = (name: string) => {
    stage = name;
    log(name + "_START");
  };
  const cancelledAfterStage = () => {
    log(stage + "_COMPLETED");
    const cancelled = isCancelled();
    log("CANCEL_CHECK", {stage, cancelled});
    if (cancelled) log("SPEAK_AND_LISTEN_CANCELLED", {stage, session: null});
    return cancelled;
  };
  const failed = (error: unknown) => log("SPEAK_AND_LISTEN_EXCEPTION", {stage, ...errorFields(error)});

  log("speakAndListen ENTER");
  try {
    console.log("🎤 Stopping ASR before speaking...");
    begin("ASR_STOP");
    await AsrService.stopSession();
    if (cancelledAfterStage()) return null;

    // Select the engine and establish external audio before the first prompt.
    begin("ASR_PREPARE");
    await AsrService.prepareEngine(engineId);
    if (cancelledAfterStage()) return null;
    if (!engineId.startsWith("android-")) {
      begin("ASR_CAPTURE");
      await AsrService.startAudioCapture();
      if (cancelledAfterStage()) return null;
    }

    console.log("🔊 Speaking:", text);
    begin("TTS_SPEAK_AND_WAIT");
    if (diag) await TtsCoordinator.speakAndWait(text, diag);
    else await TtsCoordinator.speakAndWait(text);
    if (cancelledAfterStage()) return null;

    console.log("🎤 Restarting ASR...");
    begin("ASR_START_SESSION");
    const pending = AsrService.startSession({ engineId });
    // Observe settlement without replacing the promise returned to the caller.
    void pending.then(session => {
      log("ASR_START_SESSION_COMPLETED", sessionFields(session));
      log("SPEAK_AND_LISTEN_RESULT", sessionFields(session));
    }, failed);
    return pending;
  } catch (error) {
    failed(error);
    throw error;
  }
}


