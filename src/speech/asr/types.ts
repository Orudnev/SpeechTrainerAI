export type AsrEngineId =
  | "vosk-en"
  | "vosk-ru"
  | "android-en"
  | "android-ru"
  | "openai-en"
  | "openai-ru";

export type SessionRole = "training" | "command";

export type AsrResultEvent = {
  engineId: AsrEngineId;
  sessionId: string;
  sessionRole: SessionRole;
  type: "partial" | "final";
  text: string;
  isError?: boolean;
  errorCode?: number | string;
};

export type AsrSessionConfig = {
  engineId: AsrEngineId;
  /** Existing callers default to the training lifecycle. */
  sessionRole?: SessionRole;
};

