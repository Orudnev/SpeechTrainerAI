import { AsrEngineId } from "../asr/types";
import { AsrService, AsrSessionIdentity } from "../asr/AsrService";
import { TtsCoordinator } from "../tts/TtsCoordinator";

/**
 * Core loop:
 * Stop ASR → Speak prompt → Restart ASR
 */
// C02_07: Останавливает Training ASR перед TTS и запускает его заново после utterance.
export async function speakAndListen(
  text: string,
  engineId: AsrEngineId,
  isCancelled: () => boolean = () => false,
): Promise<AsrSessionIdentity | null> {
  console.log("🎤 Stopping ASR before speaking...");
  await AsrService.stopSession();
  if (isCancelled()) return null;

  // Select the engine and establish external audio before the first prompt.
  await AsrService.prepareEngine(engineId);
  if (isCancelled()) return null;
  if (!engineId.startsWith("android-")) {
    await AsrService.startAudioCapture();
    if (isCancelled()) return null;
  }

  console.log("🔊 Speaking:", text);
  await TtsCoordinator.speakAndWait(text);
  if (isCancelled()) return null;

  console.log("🎤 Restarting ASR...");
  return AsrService.startSession({ engineId });
}


