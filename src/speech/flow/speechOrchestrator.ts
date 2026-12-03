import { AsrEngineId } from "../asr/types";
import { AsrService } from "../asr/AsrService";
import { TtsService } from "../tts/TtsService";

/**
 * Core loop:
 * Stop ASR → Speak prompt → Restart ASR
 */
export async function speakAndListen(
  text: string,
  engineId: AsrEngineId,
  isCancelled: () => boolean = () => false,
) {
  console.log("🎤 Stopping ASR before speaking...");
  await AsrService.stopSession();
  if (isCancelled()) return;

  // Select the engine and establish external audio before the first prompt.
  await AsrService.prepareEngine(engineId);
  if (isCancelled()) return;
  if (!engineId.startsWith("android-")) {
    await AsrService.startAudioCapture();
    if (isCancelled()) return;
  }

  console.log("🔊 Speaking:", text);
  const utteranceId = await TtsService.speak(text);

  console.log("⏳ Waiting TTS finish...");
  await TtsService.waitFinish(utteranceId);
  if (isCancelled()) return;

  console.log("🎤 Restarting ASR...");
  await AsrService.startSession({ engineId });
}


