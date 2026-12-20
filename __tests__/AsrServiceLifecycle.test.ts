jest.mock("react-native", () => {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const bridge = {
    init: jest.fn(async () => true),
    setOpenAiApiKey: jest.fn(async () => true),
    setCurrentEngine: jest.fn(async () => true),
    prepareModel: jest.fn(async (engineId: string) => `/models/${engineId}`),
    loadModelForEngine: jest.fn(async () => true),
    createRecognitionSession: jest.fn(),
    startRecognition: jest.fn(),
    pauseRecognitionSession: jest.fn(async () => true),
    resumeRecognitionSession: jest.fn(async () => true),
    stopRecognitionSession: jest.fn(async () => null),
    stopAudioCapture: jest.fn(async () => null),
    shutdown: jest.fn(async () => null),
  };
  return {
    NativeModules: { RnJavaConnector: bridge },
    DeviceEventEmitter: {
      addListener: jest.fn((name: string, callback: (payload: any) => void) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(callback);
        return { remove: () => listeners.get(name)?.delete(callback) };
      }),
      emit: (name: string, payload: any) => listeners.get(name)?.forEach(callback => callback(payload)),
      __reset: () => listeners.clear(),
    },
  };
});

jest.mock("../src/speech/permissions/audioPermission", () => ({
  ensureAudioPermission: jest.fn(async () => true),
}));
jest.mock("../src/db/settings", () => ({ getAppSettingValue: jest.fn((key: string) => key === "openAiApiKey" ? "test-key" : "") }));

import { DeviceEventEmitter, NativeModules } from "react-native";
import { getAppSettingValue } from "../src/db/settings";
import { AsrServiceImpl, getAsrEngineId } from "../src/speech/asr/AsrService";
import { AppContextStore } from "../src/application/AppContext";

const bridge = (NativeModules as any).RnJavaConnector;
const emitter = DeviceEventEmitter as any;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return {promise, resolve, reject};
}

describe("AsrService session lifecycle", () => {
  let service: AsrServiceImpl;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    (getAppSettingValue as jest.Mock).mockImplementation((name: string) => name === "openAiApiKey" ? "test-key" : "android");
    emitter.__reset();
    service = new AsrServiceImpl();
    bridge.createRecognitionSession.mockReset();
    bridge.createRecognitionSession.mockResolvedValueOnce("A").mockResolvedValueOnce("B");
    bridge.startRecognition.mockReset();
    bridge.startRecognition.mockResolvedValue(true);
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test("selects each engine family from explicit confirmed direction", () => {
    const settingReader = getAppSettingValue as jest.Mock;
    const expected = {
      vosk: ["vosk-en", "vosk-ru"],
      openai: ["openai-en", "openai-ru"],
      android: ["android-en", "android-ru"],
    } as const;

    for (const [model, engineIds] of Object.entries(expected)) {
      settingReader.mockReturnValue(model);
      expect(getAsrEngineId(false)).toBe(engineIds[0]);
      expect(getAsrEngineId(true)).toBe(engineIds[1]);
    }

    expect(settingReader.mock.calls.every(([name]) => name === "asrModelType")).toBe(true);
    expect(settingReader).not.toHaveBeenCalledWith("reverseMode");
  });

  test("selection follows the latest AppContext direction snapshot", () => {
    const settingReader = getAppSettingValue as jest.Mock;
    settingReader.mockReturnValue("vosk");
    const taskState = new AppContextStore();
    taskState.publishTaskSnapshot({
      taskList: [], selectedTaskName: "Default Task", revision: 1, commandGeneration: 1, reverseMode: false,
    });

    expect(getAsrEngineId(taskState.getTaskSnapshot()!.reverseMode)).toBe("vosk-en");
    taskState.publishTrainingDirection(1, true, null);
    expect(getAsrEngineId(taskState.getTaskSnapshot()!.reverseMode)).toBe("vosk-ru");
  });

  test("initializes the Vosk model for the supplied direction", async () => {
    const settingReader = getAppSettingValue as jest.Mock;
    settingReader.mockReturnValue("vosk");

    await service.initAllEngines(true);

    expect(bridge.prepareModel).toHaveBeenCalledWith("vosk-ru");
    expect(bridge.loadModelForEngine).toHaveBeenCalledWith("vosk-ru", "/models/vosk-ru");
    expect(settingReader).toHaveBeenCalledWith("asrModelType");
    expect(settingReader).not.toHaveBeenCalledWith("reverseMode");
  });

  test("registers a session before native start can emit its first result", async () => {
    const received: string[] = [];
    service.subscribeResults(event => received.push(event.text));
    bridge.startRecognition.mockImplementationOnce(async (engineId: string, sessionId: string) => {
      emitter.emit("SpeechResult", JSON.stringify({ engineId, sessionId, sessionRole: "training", type: "partial", text: "early" }));
      return true;
    });
    await service.startSession({ engineId: "android-en" });
    expect(received).toEqual(["early"]);
  });

  test("keeps draining finals but drops draining partials", async () => {
    const received: string[] = [];
    service.subscribeResults(event => received.push(`${event.type}:${event.text}`));
    await service.startSession({ engineId: "android-en" });
    await service.stopSession("android-en", "A");
    emitter.emit("SpeechResult", JSON.stringify({ engineId: "android-en", sessionId: "A", sessionRole: "training", type: "partial", text: "partial" }));
    emitter.emit("SpeechResult", JSON.stringify({ engineId: "android-en", sessionId: "A", sessionRole: "training", type: "final", text: "final" }));
    expect(received).toEqual(["final:final"]);
    emitter.emit("AsrSessionEnded", { engineId: "android-en", sessionId: "A", sessionRole: "training", reason: "complete" });
  });

  test("terminal event for A cannot stop B or reject A final while draining", async () => {
    const received: string[] = [];
    service.subscribeResults(event => received.push(`${event.sessionId}:${event.text}`));
    await service.startSession({ engineId: "android-en" });
    await service.stopSession("android-en", "A");
    await service.startSession({ engineId: "android-en" });
    emitter.emit("SpeechResult", JSON.stringify({ engineId: "android-en", sessionId: "A", sessionRole: "training", type: "final", text: "late-final" }));
    expect(received).toContain("A:late-final");
    emitter.emit("AsrSessionEnded", { engineId: "android-en", sessionId: "A", sessionRole: "training", reason: "complete" });
    expect(service.isActiveSession("android-en", "B")).toBe(true);
  });

  test("stopping one role leaves the other role active", async () => {
    bridge.createRecognitionSession.mockReset();
    bridge.createRecognitionSession.mockResolvedValueOnce("TRAINING").mockResolvedValueOnce("COMMAND");
    await service.startSession({ engineId: "vosk-en", sessionRole: "training" });
    await service.startSession({ engineId: "vosk-ru", sessionRole: "command" });

    await service.stopSession("training");

    expect(service.isActiveSession("vosk-en", "TRAINING", "training")).toBe(false);
    expect(service.isActiveSession("vosk-ru", "COMMAND", "command")).toBe(true);
    expect(bridge.stopRecognitionSession).toHaveBeenCalledWith("vosk-en", "TRAINING", "training");
  });

  test("stopping training capture does not stop an active command audio stream", async () => {
    bridge.createRecognitionSession.mockReset();
    bridge.createRecognitionSession.mockResolvedValueOnce("TRAINING").mockResolvedValueOnce("COMMAND");
    await service.startSession({ engineId: "vosk-en", sessionRole: "training" });
    await service.startSession({ engineId: "vosk-ru", sessionRole: "command" });

    await service.stopAudioCapture("training");

    expect(service.isActiveSession("vosk-ru", "COMMAND", "command")).toBe(true);
    expect(bridge.stopAudioCapture).not.toHaveBeenCalled();
  });

  test("command Vosk preparation does not change the selected Training engine", async () => {
    bridge.createRecognitionSession.mockResolvedValueOnce("TRAINING").mockResolvedValueOnce("COMMAND");
    await service.startSession({ engineId: "vosk-en", sessionRole: "training" });
    await service.startSession({ engineId: "vosk-ru", sessionRole: "command" });

    expect(bridge.setCurrentEngine).toHaveBeenCalledTimes(1);
    expect(bridge.setCurrentEngine).toHaveBeenCalledWith("vosk-en");
    expect(bridge.loadModelForEngine).toHaveBeenCalledWith("vosk-ru", "/models/vosk-ru");
  });

  test("pauses and resumes only the exact command session", async () => {
    await service.pauseSession("vosk-ru", "COMMAND", "command");
    await service.resumeSession("vosk-ru", "COMMAND", "command");
    expect(bridge.pauseRecognitionSession).toHaveBeenCalledWith("vosk-ru", "COMMAND", "command");
    expect(bridge.resumeRecognitionSession).toHaveBeenCalledWith("vosk-ru", "COMMAND", "command");
  });

  test("rejects non-Vosk command sessions before touching the Training engine", async () => {
    await expect(service.startSession({ engineId: "android-ru", sessionRole: "command" }))
      .rejects.toThrow("Command ASR requires a Vosk engine");
    expect(bridge.createRecognitionSession).not.toHaveBeenCalled();
    expect(bridge.setCurrentEngine).not.toHaveBeenCalled();
  });

  test("cancellation during command preparation does not create a native session", async () => {
    const modelPrepared = deferred<string>();
    const preparationEntered = deferred<void>();
    bridge.prepareModel.mockImplementationOnce(() => {
      preparationEntered.resolve();
      return modelPrepared.promise;
    });

    const starting = service.startSession({ engineId: "vosk-ru", sessionRole: "command" });
    await preparationEntered.promise;
    await service.stopSession("command");
    modelPrepared.resolve("/models/vosk-ru");

    await expect(starting).resolves.toBeNull();
    expect(bridge.createRecognitionSession).not.toHaveBeenCalled();
  });

  test("cancellation during native creation cleans up that exact Command session", async () => {
    await service.startSession({ engineId: "vosk-en", sessionRole: "training" });
    const allocation = deferred<string>();
    const creationEntered = deferred<void>();
    bridge.createRecognitionSession.mockReset();
    bridge.createRecognitionSession.mockImplementationOnce((_engineId: string, _role: string) => {
      creationEntered.resolve();
      return allocation.promise;
    });

    const starting = service.startSession({ engineId: "vosk-ru", sessionRole: "command" });
    await creationEntered.promise;
    await service.stopSession("command");
    allocation.resolve("CANCELLED-COMMAND");

    await expect(starting).resolves.toBeNull();
    expect(bridge.stopRecognitionSession).toHaveBeenCalledWith(
      "vosk-ru", "CANCELLED-COMMAND", "command",
    );
    expect(service.isActiveSession("vosk-en", "A", "training")).toBe(true);
    expect(service.isActiveSession("vosk-ru", "CANCELLED-COMMAND", "command")).toBe(false);
    expect(bridge.startRecognition).not.toHaveBeenCalledWith(
      "vosk-ru", "CANCELLED-COMMAND", "command",
    );
  });

  test("cancellation during Training creation uses the Training identity only", async () => {
    await service.startSession({ engineId: "vosk-en", sessionRole: "command" });
    const allocation = deferred<string>();
    const creationEntered = deferred<void>();
    bridge.createRecognitionSession.mockReset();
    bridge.createRecognitionSession.mockImplementationOnce(() => {
      creationEntered.resolve();
      return allocation.promise;
    });

    const starting = service.startSession({ engineId: "vosk-ru", sessionRole: "training" });
    await creationEntered.promise;
    await service.stopSession("training");
    allocation.resolve("CANCELLED-TRAINING");

    await expect(starting).resolves.toBeNull();
    expect(bridge.stopRecognitionSession).toHaveBeenCalledWith(
      "vosk-ru", "CANCELLED-TRAINING", "training",
    );
    expect(service.isActiveSession("vosk-en", "A", "command")).toBe(true);
  });

  test("a cancelled allocation cannot interfere with a newer session of the same role", async () => {
    const allocation = deferred<string>();
    const creationEntered = deferred<void>();
    bridge.createRecognitionSession.mockReset();
    bridge.createRecognitionSession.mockImplementationOnce(() => {
      creationEntered.resolve();
      return allocation.promise;
    }).mockResolvedValueOnce("COMMAND-NEW");

    const cancelledStart = service.startSession({ engineId: "vosk-en", sessionRole: "command" });
    await creationEntered.promise;
    await service.stopSession("command");

    await expect(service.startSession({ engineId: "vosk-en", sessionRole: "command" }))
      .resolves.toEqual({ engineId: "vosk-en", sessionId: "COMMAND-NEW", sessionRole: "command" });
    allocation.resolve("COMMAND-OLD");

    await expect(cancelledStart).resolves.toBeNull();
    expect(bridge.stopRecognitionSession).toHaveBeenCalledWith("vosk-en", "COMMAND-OLD", "command");
    expect(service.isActiveSession("vosk-en", "COMMAND-NEW", "command")).toBe(true);
  });

  test("native cleanup failure is propagated and leaves neither old JS identity active nor replacement invalidated", async () => {
    const startup = deferred<boolean>();
    const startEntered = deferred<void>();
    bridge.createRecognitionSession.mockReset().mockResolvedValueOnce("COMMAND-OLD").mockResolvedValueOnce("COMMAND-NEW");
    bridge.startRecognition.mockImplementationOnce(() => {
      startEntered.resolve();
      return startup.promise;
    }).mockResolvedValue(true);
    const cleanupError = new Error("native cleanup failed");
    bridge.stopRecognitionSession.mockResolvedValueOnce(null).mockRejectedValueOnce(cleanupError);

    const starting = service.startSession({ engineId: "vosk-ru", sessionRole: "command" });
    await startEntered.promise;
    await service.stopSession("command");
    await service.startSession({ engineId: "vosk-ru", sessionRole: "command" });
    startup.resolve(true);

    await expect(starting).rejects.toBe(cleanupError);
    expect(service.isActiveSession("vosk-ru", "COMMAND-OLD", "command")).toBe(false);
    expect(service.isActiveSession("vosk-ru", "COMMAND-NEW", "command")).toBe(true);
    expect(bridge.stopRecognitionSession).toHaveBeenLastCalledWith("vosk-ru", "COMMAND-OLD", "command");
  });

  test("cancellation after registration cleans up the old identity without invalidating its replacement", async () => {
    const startup = deferred<boolean>();
    const startEntered = deferred<void>();
    bridge.createRecognitionSession.mockReset().mockResolvedValueOnce("COMMAND-OLD").mockResolvedValueOnce("COMMAND-NEW");
    bridge.startRecognition.mockImplementationOnce(() => {
      startEntered.resolve();
      return startup.promise;
    }).mockResolvedValue(true);

    const oldStart = service.startSession({ engineId: "vosk-en", sessionRole: "command" });
    await startEntered.promise;
    await service.stopSession("command");
    await expect(service.startSession({ engineId: "vosk-en", sessionRole: "command" }))
      .resolves.toEqual({ engineId: "vosk-en", sessionId: "COMMAND-NEW", sessionRole: "command" });
    startup.resolve(true);

    await expect(oldStart).resolves.toBeNull();
    expect(bridge.stopRecognitionSession).toHaveBeenCalledWith("vosk-en", "COMMAND-OLD", "command");
    expect(service.isActiveSession("vosk-en", "COMMAND-NEW", "command")).toBe(true);
  });
});
