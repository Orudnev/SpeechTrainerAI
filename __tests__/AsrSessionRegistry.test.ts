import { AsrSessionRegistry } from "../src/speech/asr/AsrSessionRegistry";
import { AsrResultEvent } from "../src/speech/asr/types";

const result = (sessionId: string, type: "partial" | "final", isError = false): AsrResultEvent => ({
  engineId: "openai-en", sessionId, type, text: "hello", isError,
});

describe("AsrSessionRegistry lifecycle", () => {
  let registry: AsrSessionRegistry;
  beforeEach(() => { jest.useFakeTimers(); registry = new AsrSessionRegistry(); });
  afterEach(() => jest.useRealTimers());

  test("accepts results for active session A", () => {
    registry.register("openai-en", "A");
    expect(registry.accepts(result("A", "partial"))).toBe(true);
  });
  test("ignores partials after A enters draining", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    expect(registry.accepts(result("A", "partial"))).toBe(false);
  });
  test("accepts a final while A is draining", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    expect(registry.accepts(result("A", "final"))).toBe(true);
  });
  test("ignores all results after A is stopped", () => {
    registry.register("openai-en", "A"); registry.markStopped("openai-en", "A");
    expect(registry.accepts(result("A", "final"))).toBe(false);
  });
  test("ignores A results after B starts", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B");
    expect(registry.accepts(result("A", "final"))).toBe(false);
    expect(registry.accepts(result("B", "final"))).toBe(true);
  });
  test("old session error cannot identify or stop B", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B");
    expect(registry.accepts(result("A", "final", true))).toBe(false);
    expect(registry.isActive("openai-en", "B")).toBe(true);
  });
  test("accepts an active session error", () => {
    registry.register("openai-en", "B");
    expect(registry.accepts(result("B", "final", true))).toBe(true);
  });
  test("keys identity by engine and session", () => {
    registry.register("openai-en", "A");
    expect(registry.accepts({ ...result("A", "final"), engineId: "vosk-en" })).toBe(false);
  });
  test("late OpenAI socket callback from A cannot change B state", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B"); registry.markStopped("openai-en", "A");
    expect(registry.isActive("openai-en", "B")).toBe(true);
  });
  test("stop timeout closes eligibility without producing a final", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 1200);
    jest.advanceTimersByTime(1200);
    expect(registry.get("openai-en", "A")?.state).toBe("stopped");
    expect(registry.accepts(result("A", "final"))).toBe(false);
  });
  test("ending A does not clear B", () => {
    registry.register("openai-en", "A"); registry.beginDraining("openai-en", "A", 2500);
    registry.register("openai-en", "B"); registry.markStopped("openai-en", "A");
    expect(registry.getActive()?.sessionId).toBe("B");
  });
});
