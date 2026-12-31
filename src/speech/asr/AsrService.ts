import { NativeModules, DeviceEventEmitter } from "react-native";
import { AsrEngineId, AsrResultEvent, AsrSessionConfig, SessionRole } from "./types";
import { ensureAudioPermission } from "../permissions/audioPermission";
import { getAppSettingValue } from "../../db/settings";
import { AsrSessionRegistry } from "./AsrSessionRegistry";

const { RnJavaConnector } = NativeModules;
const ASR_ENGINE_IDS: AsrEngineId[] = [
  "vosk-en", "vosk-ru", "android-en", "android-ru", "openai-en", "openai-ru",
];

function isAsrEngineId(value: unknown): value is AsrEngineId {
  return typeof value === "string" && ASR_ENGINE_IDS.includes(value as AsrEngineId);
}



export function getAsrEngineId(reverseMode: boolean): AsrEngineId {
  const asrModelType = getAppSettingValue('asrModelType');

  if (asrModelType === 'vosk') {
    return reverseMode ? 'vosk-ru' : 'vosk-en';
  }

  if (asrModelType === 'openai') {
    return reverseMode ? 'openai-ru' : 'openai-en';
  }

  return reverseMode ? 'android-ru' : 'android-en';
}

export type AsrConfiguration = {engineId: AsrEngineId; apiKey?: string};

export function readAsrConfiguration(reverseMode: boolean): AsrConfiguration {
  const engineId = getAsrEngineId(reverseMode);
  return engineId.startsWith('openai-')
    ? {engineId, apiKey: getAppSettingValue('openAiApiKey').trim()}
    : {engineId};
}

export const ASR_STARTUP_TIMEOUT_MS = 60_000;

// The bridge has no cancellation API for these calls. Only the winning result
// can resume the awaiting phase. Both native callbacks stay observed after timeout.
function startupCall<T>(name: string, invoke: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => fail(new Error(`ASR ${name} timed out after ${ASR_STARTUP_TIMEOUT_MS} ms`)),
      ASR_STARTUP_TIMEOUT_MS);
    function finish() {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      return true;
    }
    function fail(error: unknown) {
      if (finish()) reject(error);
    }
    try {
      invoke().then(value => {
        if (finish()) resolve(value);
      }, fail);
    } catch (error) {
      fail(error);
    }
  });
}

export type AsrSessionIdentity = {engineId: AsrEngineId; sessionId: string; sessionRole: SessionRole};

/**
 * Центральный сервис управления ASR.
 */
export class AsrServiceImpl {
  private readonly sessions = new AsrSessionRegistry();
  private selectedEngine: AsrEngineId | null = null;
  private readonly sessionGeneration: Record<SessionRole, number> = { training: 0, command: 0 };

  getActiveSessionIdentity(sessionRole: SessionRole = "training"): AsrSessionIdentity | null {
    const session = this.sessions.getActive(sessionRole);
    return session
      ? {engineId: session.engineId, sessionId: session.sessionId, sessionRole: session.sessionRole}
      : null;
  }

  isActiveSession(engineId: AsrEngineId, sessionId: string, sessionRole?: SessionRole) {
    return this.sessions.isActive(engineId, sessionId, sessionRole);
  }

  async initAllEngines(reverseMode: boolean) {
    await this.initializeSelectedEngine(readAsrConfiguration(reverseMode));
  }

  async initializeSelectedEngine(config: AsrConfiguration) {
    if (config.engineId.startsWith('openai-') && !config.apiKey) throw new Error('OpenAI API key is missing');
    await this.requireStartupSuccess('init', () => RnJavaConnector.init());
    await this.configureEngine(config, true);
  }

  private async requireStartupSuccess(name: string, invoke: () => Promise<boolean>) {
    if (await startupCall(name, invoke) !== true) throw new Error(`ASR ${name} failed`);
  }

  async shutdownAllEngines() {
    console.log("🚀 shutdown ASR engines...");
    await Promise.all((["training", "command"] as SessionRole[]).map(role => this.stopSession(role)));
    await RnJavaConnector.stopAudioCapture();
    await RnJavaConnector.shutdown();
    this.selectedEngine = null;
  }

  // AIR06: JS checks permission and requests native capture for external-audio engines.
  async startAudioCapture() {
    if (this.selectedEngine?.startsWith("android-")) return;
    const ok = await ensureAudioPermission();
    if (!ok) throw new Error("Mic permission denied");
    await RnJavaConnector.startAudioCapture();
  }

  async stopAudioCapture(sessionRole: SessionRole = "training") {
    await this.stopSession(sessionRole);
    const anotherExternalSessionIsActive = this.sessions.getActiveSessions().some(session =>
      session.sessionRole !== sessionRole
        && (session.engineId.startsWith("vosk-") || session.engineId.startsWith("openai-")),
    );
    if (anotherExternalSessionIsActive) return;
    await RnJavaConnector.stopAudioCapture();
  }

  // AIR03: Configure credentials/model and select the native ASR engine.
  async prepareEngine(engineId: AsrEngineId) {
    const apiKey = engineId.startsWith('openai-') ? getAppSettingValue('openAiApiKey').trim() : undefined;
    await this.configureEngine({engineId, apiKey}, false);
  }

  private async configureEngine({engineId, apiKey}: AsrConfiguration, startup: boolean) {
    const call = (name: string, invoke: () => Promise<boolean>) =>
      startup ? this.requireStartupSuccess(name, invoke) : invoke();
    if (engineId.startsWith('openai-')) {
      if (!apiKey) throw new Error('OpenAI API key is missing');
      await call('setOpenAiApiKey', () => RnJavaConnector.setOpenAiApiKey(apiKey));
    }

    if (engineId.startsWith('vosk-')) {
      const prepare = (): Promise<string> => RnJavaConnector.prepareModel(engineId);
      const modelPath = await (startup ? startupCall('prepareModel', prepare) : prepare());
      if (startup && !modelPath?.trim()) throw new Error('ASR prepareModel returned no model path');
      await call('loadModelForEngine', () => RnJavaConnector.loadModelForEngine(engineId, modelPath));
    }

    // Android selection runs engine.init() and checks SpeechRecognizer availability without recording.
    await call('setCurrentEngine', () => RnJavaConnector.setCurrentEngine(engineId));
    this.selectedEngine = engineId;
  }

  // [CM_TA_02] [CS_TA_02] Готовит Command Vosk без изменения выбранного Training engine.
  private async prepareCommandEngine(engineId: AsrEngineId): Promise<void> {
    if (!engineId.startsWith("vosk-")) throw new Error("Command ASR requires a Vosk engine");
    const modelPath = await RnJavaConnector.prepareModel(engineId);
    await RnJavaConnector.loadModelForEngine(engineId, modelPath);
    // Do not update the global Training engine selection for the command role.
  }

  /**
   * Запуск ASR сессии
   */
  // AIR01: Entry point for an ASR session; AIR02 checks microphone permission below.
  // [CM_TA_01] [CS_TA_01] Создаёт, регистрирует и запускает ASR session указанной роли.
  async startSession(cfg: AsrSessionConfig): Promise<AsrSessionIdentity | null> {
    const sessionRole = cfg.sessionRole ?? "training";
    if (sessionRole === "command" && !cfg.engineId.startsWith("vosk-")) {
      throw new Error("Command ASR requires a Vosk engine");
    }
    const previous = this.sessions.getActive(sessionRole);
    if (previous) await this.stopSession(previous.engineId, previous.sessionId, previous.sessionRole);
    const generation = ++this.sessionGeneration[sessionRole];
    const ok = await ensureAudioPermission();
    if (generation !== this.sessionGeneration[sessionRole]) return null;
    if (!ok) throw new Error("Mic permission denied");
    if (sessionRole === "command") await this.prepareCommandEngine(cfg.engineId);
    else await this.prepareEngine(cfg.engineId);
    if (generation !== this.sessionGeneration[sessionRole]) return null;
    const sessionId: string | null = await RnJavaConnector.createRecognitionSession(cfg.engineId, sessionRole);
    if (!sessionId) throw new Error(`ASR session allocation failed: ${cfg.engineId}`);
    if (generation !== this.sessionGeneration[sessionRole]) {
      await this.cleanupCancelledSession(cfg.engineId, sessionId, sessionRole);
      return null;
    }
    this.sessions.register(cfg.engineId, sessionId, sessionRole);
    if (generation !== this.sessionGeneration[sessionRole]) {
      await this.cleanupCancelledSession(cfg.engineId, sessionId, sessionRole);
      return null;
    }
    const started = await RnJavaConnector.startRecognition(cfg.engineId, sessionId, sessionRole);
    if (generation !== this.sessionGeneration[sessionRole]) {
      await this.cleanupCancelledSession(cfg.engineId, sessionId, sessionRole);
      return null;
    }
    if (!started) {
      this.sessions.markStopped(cfg.engineId, sessionId, sessionRole);
      throw new Error(`ASR engine failed to start: ${cfg.engineId}`);
    }
    return {engineId: cfg.engineId, sessionId, sessionRole};
  }

  private async cleanupCancelledSession(
    engineId: AsrEngineId,
    sessionId: string,
    sessionRole: SessionRole,
  ): Promise<void> {
    this.sessions.markStopped(engineId, sessionId, sessionRole);
    await RnJavaConnector.stopRecognitionSession(engineId, sessionId, sessionRole);
  }

  // [CM_TA_03] [TT_TA_01] Управляет паузой/возобновлением указанной native identity.
  async pauseSession(engineId: AsrEngineId, sessionId: string, sessionRole: SessionRole): Promise<void> {
    await RnJavaConnector.pauseRecognitionSession(engineId, sessionId, sessionRole);
  }

  beginCommandUtterance(engineId: AsrEngineId, sessionId: string): void {
    // Fast Refresh can load this JS before the Android bridge is rebuilt.
    RnJavaConnector.beginCommandUtterance?.(engineId, sessionId);
  }

  // [CM_TA_03] [TT_TA_01] Возобновляет указанную native ASR identity.
  async resumeSession(engineId: AsrEngineId, sessionId: string, sessionRole: SessionRole): Promise<void> {
    await RnJavaConnector.resumeRecognitionSession(engineId, sessionId, sessionRole);
  }

  /**
   * Остановка текущей ASR сессии
   */
  async stopSession(sessionRole?: SessionRole): Promise<void>;
  async stopSession(engineId: AsrEngineId, sessionId: string, sessionRole?: SessionRole): Promise<void>;
  // [CM_TA_03] Останавливает заданную сессию с проверкой роли и её lifecycle state.
  async stopSession(
    engineIdOrRole: AsrEngineId | SessionRole = "training",
    sessionId?: string,
    requestedRole?: SessionRole,
  ) {
    const exactSession = typeof sessionId === "string";
    const sessionRole = exactSession
      ? requestedRole ?? this.sessions.get(engineIdOrRole as AsrEngineId, sessionId)?.sessionRole ?? "training"
      : engineIdOrRole as SessionRole;
    this.sessionGeneration[sessionRole] += 1;
    const session = exactSession
      ? this.sessions.get(engineIdOrRole as AsrEngineId, sessionId as string, sessionRole)
      : this.sessions.getActive(sessionRole);
    if (!session || session.state === "stopped" || session.state === "draining") return;
    if (!this.sessions.beginDraining(session.engineId, session.sessionId, 2500, session.sessionRole)) return;
    await RnJavaConnector.stopRecognitionSession(session.engineId, session.sessionId, session.sessionRole);
  }

  /**
   * ✅ NEW: Полная перезагрузка ASR движка
   */
  async reloadCurrentEngine(sessionRole: SessionRole = "training") {
    const current = this.sessions.getActive(sessionRole);
    if (!current) return;
    const engineId = current.engineId;
    await this.stopSession(engineId, current.sessionId, sessionRole);
    const sessionId: string | null = await RnJavaConnector.createRecognitionSession(engineId, sessionRole);
    if (!sessionId) throw new Error(`ASR session allocation failed: ${engineId}`);
    this.sessions.register(engineId, sessionId, sessionRole);
    if (!await RnJavaConnector.startRecognition(engineId, sessionId, sessionRole)) {
      this.sessions.markStopped(engineId, sessionId, sessionRole);
      throw new Error(`ASR engine failed to restart: ${engineId}`);
    }
  }

  /**
   * Подписка на события распознавания
   */
  // AIR17: Parse native result/error events and fan them out to JS subscribers.
  // [CM_TA_04] [EV_TA_01] Разбирает native result/error и передаёт принятый event подписчику.
  subscribeResults(cb: (evt: AsrResultEvent) => void) {
    const sub = DeviceEventEmitter.addListener(
      "SpeechResult",
      (msg: string) => {
        const parsed = JSON.parse(msg);

        const engineId = parsed.engineId;
        const sessionRole = parsed.sessionRole;
        if (!isAsrEngineId(engineId) || (sessionRole !== "training" && sessionRole !== "command")
            || typeof parsed.sessionId !== "string"
            || (parsed.type !== "partial" && parsed.type !== "final")
            || typeof parsed.text !== "string") return;

        const evt: AsrResultEvent = {
          engineId,
          sessionId: parsed.sessionId,
          sessionRole,
          type: parsed.type,
          text: parsed.text,
          isError: parsed.isError === true,
          errorCode:
            typeof parsed.errorCode === "number" || typeof parsed.errorCode === "string"
              ? parsed.errorCode
              : undefined,
        };

        if (this.sessions.accepts(evt)) cb(evt);
      }
    );

    const captureErrorSub = DeviceEventEmitter.addListener("AudioCaptureError", (msg: any) => {
      if (!isAsrEngineId(msg?.engineId) || typeof msg?.sessionId !== "string"
          || (msg?.sessionRole !== "training" && msg?.sessionRole !== "command")) return;
      const evt: AsrResultEvent = {
        engineId: msg.engineId,
        sessionId: msg.sessionId,
        sessionRole: msg.sessionRole,
        type: "final",
        text: "",
        isError: true,
        errorCode: typeof msg.code === "string" ? msg.code : undefined,
      };
      if (this.sessions.accepts(evt)) cb(evt);
    });

    const endedSub = DeviceEventEmitter.addListener("AsrSessionEnded", (msg: any) => {
      if (isAsrEngineId(msg?.engineId) && typeof msg?.sessionId === "string"
          && (msg?.sessionRole === "training" || msg?.sessionRole === "command")) {
        this.sessions.markStopped(msg.engineId, msg.sessionId, msg.sessionRole);
      }
    });

    return () => {
      sub.remove();
      captureErrorSub.remove();
      endedSub.remove();
    };
  }
}

export const AsrService = new AsrServiceImpl();
