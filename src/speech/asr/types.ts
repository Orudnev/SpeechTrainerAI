export type AsrEngineId =
  | "vosk-en"
  | "vosk-ru"
  | "android-en"
  | "android-ru"
  | "openai-en"
  | "openai-ru";

export type AsrResultEvent = {
  engineId: AsrEngineId;
  sessionId: string;
  type: "partial" | "final";
  text: string;
  isError?: boolean;
  errorCode?: number | string;
};

export type AsrSessionConfig = {
  engineId: AsrEngineId;
};

