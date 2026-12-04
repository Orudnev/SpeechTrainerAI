jest.mock("react-native", () => {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const bridge = {
    init: jest.fn(async () => true),
    setCurrentEngine: jest.fn(async () => true),
    createRecognitionSession: jest.fn(),
    startRecognition: jest.fn(),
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
jest.mock("../src/db/settings", () => ({ getAppSettingValue: jest.fn(() => "") }));

import { DeviceEventEmitter, NativeModules } from "react-native";
import { AsrServiceImpl } from "../src/speech/asr/AsrService";

const bridge = (NativeModules as any).RnJavaConnector;
const emitter = DeviceEventEmitter as any;

describe("AsrService session lifecycle", () => {
  let service: AsrServiceImpl;
  beforeEach(() => {
    jest.clearAllMocks();
    emitter.__reset();
    service = new AsrServiceImpl();
    bridge.createRecognitionSession.mockReset();
    bridge.createRecognitionSession.mockResolvedValueOnce("A").mockResolvedValueOnce("B");
    bridge.startRecognition.mockReset();
    bridge.startRecognition.mockResolvedValue(true);
  });

  test("registers a session before native start can emit its first result", async () => {
    const received: string[] = [];
    service.subscribeResults(event => received.push(event.text));
    bridge.startRecognition.mockImplementationOnce(async (engineId: string, sessionId: string) => {
      emitter.emit("SpeechResult", JSON.stringify({ engineId, sessionId, type: "partial", text: "early" }));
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
    emitter.emit("SpeechResult", JSON.stringify({ engineId: "android-en", sessionId: "A", type: "partial", text: "partial" }));
    emitter.emit("SpeechResult", JSON.stringify({ engineId: "android-en", sessionId: "A", type: "final", text: "final" }));
    expect(received).toEqual(["final:final"]);
    emitter.emit("AsrSessionEnded", { engineId: "android-en", sessionId: "A", reason: "complete" });
  });

  test("terminal event for A cannot stop B or reject A final while draining", async () => {
    const received: string[] = [];
    service.subscribeResults(event => received.push(`${event.sessionId}:${event.text}`));
    await service.startSession({ engineId: "android-en" });
    await service.stopSession("android-en", "A");
    await service.startSession({ engineId: "android-en" });
    emitter.emit("SpeechResult", JSON.stringify({ engineId: "android-en", sessionId: "A", type: "final", text: "late-final" }));
    expect(received).toContain("A:late-final");
    emitter.emit("AsrSessionEnded", { engineId: "android-en", sessionId: "A", reason: "complete" });
    expect(service.isActiveSession("android-en", "B")).toBe(true);
  });
});
