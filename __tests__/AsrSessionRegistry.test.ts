import { AsrSessionRegistry } from "../src/speech/asr/AsrSessionRegistry";
import { AsrResultEvent } from "../src/speech/asr/types";

const result = (sessionId: string, type: "partial" | "final", isError = false, sessionRole: "training" | "command" = "training"): AsrResultEvent => ({
  engineId: "openai-en", sessionId, sessionRole, type, text: "hello", isError,
});

describe("AsrSessionRegistry draining lifecycle", () => {
  let registry: AsrSessionRegistry;
  beforeEach(() => { jest.useFakeTimers(); registry = new AsrSessionRegistry(); });
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

  test("one active session accepts events", () => {
    registry.register("openai-en", "A");
    expect(registry.accepts(result("A", "partial"))).toBe(true);
    expect(() => registry.register("openai-en", "B")).toThrow("role: training");
  });
  test("draining A remains draining when B is registered", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B");
    expect(registry.get("openai-en", "A")?.state).toBe("draining");
    expect(registry.getActive()?.sessionId).toBe("B");
  });
  test("final from A is accepted while B is active", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B");
    expect(registry.accepts(result("A", "final"))).toBe(true);
  });
  test("partial from draining A is rejected", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B");
    expect(registry.accepts(result("A", "partial"))).toBe(false);
  });
  test("terminal A stops only A and leaves B active", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B"); registry.markStopped("openai-en", "A");
    expect(registry.get("openai-en", "A")?.state).toBe("stopped");
    expect(registry.getActive()?.sessionId).toBe("B");
  });
  test("late A events are rejected after terminal", () => {
    registry.register("openai-en", "A"); registry.markStopped("openai-en", "A");
    expect(registry.accepts(result("A", "final"))).toBe(false);
  });
  test("A timeout cannot stop active B", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 1200);
    registry.register("openai-en", "B"); jest.advanceTimersByTime(1200);
    expect(registry.get("openai-en", "A")?.state).toBe("stopped");
    expect(registry.getActive()?.sessionId).toBe("B");
  });
  test("duplicate terminal event is harmless", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B");
    expect(registry.markStopped("openai-en", "A")).toBe(true);
    expect(registry.markStopped("openai-en", "A")).toBe(false);
    expect(registry.isActive("openai-en", "B")).toBe(true);
  });
  test("sessionId with wrong engineId is rejected", () => {
    registry.register("openai-en", "A");
    expect(registry.accepts({ ...result("A", "final"), engineId: "vosk-en" })).toBe(false);
  });
  test("multiple draining records are retained independently", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B"); registry.beginDraining("openai-en", "B", 2500);
    registry.register("openai-en", "C");
    expect(registry.get("openai-en", "A")?.state).toBe("draining");
    expect(registry.get("openai-en", "B")?.state).toBe("draining");
    expect(registry.getActive()?.sessionId).toBe("C");
  });
  test("old session completion and timeout leave B unchanged", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 1200);
    registry.register("openai-en", "B"); registry.markStopped("openai-en", "A");
    jest.advanceTimersByTime(1200);
    expect(registry.getActive()?.sessionId).toBe("B");
  });

  test("training and command can be active independently", () => {
    registry.register("openai-en", "training-1", "training");
    registry.register("vosk-en", "command-1", "command");
    expect(registry.getActive("training")?.sessionId).toBe("training-1");
    expect(registry.getActive("command")?.sessionId).toBe("command-1");
  });

  test("a second active session for the same role is rejected", () => {
    registry.register("openai-en", "training-1", "training");
    expect(() => registry.register("vosk-en", "training-2", "training")).toThrow("role: training");
  });

  test("both roles can drain independently and draining final is accepted", () => {
    registry.register("openai-en", "training-1", "training");
    registry.register("vosk-en", "command-1", "command");
    registry.beginDraining("openai-en", "training-1", 2500, "training");
    registry.beginDraining("vosk-en", "command-1", 2500, "command");
    registry.register("android-en", "command-2", "command");
    expect(registry.accepts(result("training-1", "final", false, "training"))).toBe(true);
    expect(registry.getActive("command")?.sessionId).toBe("command-2");
  });

  test("terminal and timeout for an old training session do not affect command", () => {
    registry.register("openai-en", "training-old", "training");
    registry.beginDraining("openai-en", "training-old", 1000, "training");
    registry.register("vosk-en", "training-new", "training");
    registry.register("android-en", "command-1", "command");
    registry.markStopped("openai-en", "training-old", "training");
    jest.advanceTimersByTime(1000);
    expect(registry.getActive("training")?.sessionId).toBe("training-new");
    expect(registry.getActive("command")?.sessionId).toBe("command-1");
  });

  test("event with a mismatched role is rejected", () => {
    registry.register("openai-en", "training-1", "training");
    expect(registry.accepts(result("training-1", "final", false, "command"))).toBe(false);
  });
});
