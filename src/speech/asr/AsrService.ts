import { NativeModules, DeviceEventEmitter } from "react-native";
import { SupportedEngines } from "./engines";
import { AsrEngineId, AsrResultEvent, AsrSessionConfig } from "./types";
import { ensureAudioPermission } from "../permissions/audioPermission";
import { getAppSettingValue } from "../../db/settings";

const { RnJavaConnector } = NativeModules;
const ASR_ENGINE_IDS: AsrEngineId[] = [
  "vosk-en", "vosk-ru", "android-en", "android-ru", "openai-en", "openai-ru",
];

function isAsrEngineId(value: unknown): value is AsrEngineId {
  return typeof value === "string" && ASR_ENGINE_IDS.includes(value as AsrEngineId);
}



export function getAsrEngineId(): AsrEngineId {
  const asrModelType = getAppSettingValue<string>('asrModelType');
  const reverseMode = getAppSettingValue<boolean>('reverseMode');

  if (asrModelType === 'vosk') {
    return reverseMode ? 'vosk-ru' : 'vosk-en';
  }

  if (asrModelType === 'openai') {
    return reverseMode ? 'openai-ru' : 'openai-en';
  }

  return reverseMode ? 'android-ru' : 'android-en';
}

/**
 * Центральный сервис управления ASR.
 */
class AsrServiceImpl {
  private activeEngine: AsrEngineId | null = null;
  private activeSessionId: string | null = null;
  private selectedEngine: AsrEngineId | null = null;
  private sessionGeneration = 0;

  /**
   * Инициализация всех движков при старте приложения.
   */
  async initAllEngines() {
    console.log("🚀 Initializing ASR engines...");

    await RnJavaConnector.init();
    const asrModelId = getAsrEngineId();
    if (asrModelId === "vosk-en" || asrModelId === "vosk-ru") {
      const defaultModelPath = await RnJavaConnector.prepareModel(asrModelId);
      console.log("📦 Initial Vosk model prepared:", asrModelId, defaultModelPath);

      console.log("📥 Loading initial model into native layer:", defaultModelPath);
      await RnJavaConnector.loadModel(defaultModelPath);
    }

    console.log("✅ ASR engines ready:", SupportedEngines);
  }

  async shutdownAllEngines() {
    console.log("🚀 shutdown ASR engines...");
    await this.stopSession();
    await this.stopAudioCapture();
    await RnJavaConnector.shutdown();
    this.activeEngine = null;
    this.activeSessionId = null;
    this.selectedEngine = null;
  }

  // AIR06: JS checks permission and requests native capture for external-audio engines.
  async startAudioCapture() {
    if (this.selectedEngine?.startsWith("android-")) return;
    const ok = await ensureAudioPermission();
    if (!ok) throw new Error("Mic permission denied");
    await RnJavaConnector.startAudioCapture();
  }

  async stopAudioCapture() {
    await this.stopSession();
    await RnJavaConnector.stopAudioCapture();
  }

  // AIR03: Configure credentials/model and select the native ASR engine.
  async prepareEngine(engineId: AsrEngineId) {
    if (engineId === "openai-en" || engineId === "openai-ru") {
      const apiKey = getAppSettingValue<string>("openAiApiKey").trim();
      if (!apiKey) throw new Error("OpenAI API key is missing");
      await RnJavaConnector.setOpenAiApiKey(apiKey);
    }

    if (engineId === "vosk-en" || engineId === "vosk-ru") {
      const modelPath = await RnJavaConnector.prepareModel(engineId);
      console.log("📦 Vosk model installed:", engineId, modelPath);
      await RnJavaConnector.loadModel(modelPath);
    }

    await RnJavaConnector.setCurrentEngine(engineId);
    this.selectedEngine = engineId;
  }

  /**
   * Запуск ASR сессии
   */
  // AIR01: Entry point for an ASR session; AIR02 checks microphone permission below.
  async startSession(cfg: AsrSessionConfig) {
    const generation = ++this.sessionGeneration;
    const ok = await ensureAudioPermission();
    if (generation !== this.sessionGeneration) return;
    if (!ok) throw new Error("Mic permission denied");
    await this.prepareEngine(cfg.engineId);
    if (generation !== this.sessionGeneration) return;
    this.activeEngine = cfg.engineId;
    this.activeSessionId = null;
    console.log("🎤 Starting ASR session:", cfg.engineId);
    const sessionId: string | null = await RnJavaConnector.startRecognition(cfg.engineId);
    if (!sessionId) {
      if (generation === this.sessionGeneration) {
        this.activeEngine = null;
        this.activeSessionId = null;
      }
      throw new Error(`ASR engine failed to start: ${cfg.engineId}`);
    }
    if (generation !== this.sessionGeneration) {
      await RnJavaConnector.stopRecognitionSession(cfg.engineId, sessionId);
    } else {
      this.activeSessionId = sessionId;
    }
  }

  /**
   * Остановка текущей ASR сессии
   */
  async stopSession() {
    this.sessionGeneration += 1;
    if (!this.activeEngine) return;

    console.log("🛑 Stopping ASR session:", this.activeEngine);
    if (this.activeSessionId) {
      await RnJavaConnector.stopRecognitionSession(this.activeEngine, this.activeSessionId);
    } else {
      await RnJavaConnector.stopRecognition(this.activeEngine);
    }

    this.activeEngine = null;
    this.activeSessionId = null;
  }

  /**
   * ✅ NEW: Полная перезагрузка ASR движка
   */
  async reloadCurrentEngine() {
    if (!this.activeEngine) {
      console.log("⚠️ No active engine to reload");
      return;
    }

    const engineId = this.activeEngine;

    console.log("🔁 Reloading ASR engine:", engineId);

    // 1) Stop current session
    if (this.activeSessionId) {
      await RnJavaConnector.stopRecognitionSession(engineId, this.activeSessionId);
    } else {
      await RnJavaConnector.stopRecognition(engineId);
    }

    // Keep the selected engine and ongoing AudioCapture.
    const sessionId: string | null = await RnJavaConnector.startRecognition(engineId);
    if (!sessionId) throw new Error(`ASR engine failed to restart: ${engineId}`);
    this.activeSessionId = sessionId;

    console.log("✅ ASR reloaded successfully");
  }

  /**
   * Подписка на события распознавания
   */
  // AIR17: Parse native result/error events and fan them out to JS subscribers.
  subscribeResults(cb: (evt: AsrResultEvent) => void) {
    const sub = DeviceEventEmitter.addListener(
      "SpeechResult",
      (msg: string) => {
        const parsed = JSON.parse(msg);

        const engineId = parsed.engineId;
        if (!isAsrEngineId(engineId) || typeof parsed.sessionId !== "string"
            || (parsed.type !== "partial" && parsed.type !== "final")
            || typeof parsed.text !== "string") return;

        const evt: AsrResultEvent = {
          engineId,
          sessionId: parsed.sessionId,
          type: parsed.type,
          text: parsed.text,
          isError: parsed.isError === true,
          errorCode:
            typeof parsed.errorCode === "number" || typeof parsed.errorCode === "string"
              ? parsed.errorCode
              : undefined,
        };

        cb(evt);
      }
    );

    const captureErrorSub = DeviceEventEmitter.addListener("AudioCaptureError", (msg: any) => {
      if (!isAsrEngineId(msg?.engineId) || typeof msg?.sessionId !== "string") return;
      cb({
        engineId: msg.engineId,
        sessionId: msg.sessionId,
        type: "final",
        text: "",
        isError: true,
        errorCode: typeof msg.code === "string" ? msg.code : undefined,
      });
    });

    return () => {
      sub.remove();
      captureErrorSub.remove();
    };
  }
}

export const AsrService = new AsrServiceImpl();
