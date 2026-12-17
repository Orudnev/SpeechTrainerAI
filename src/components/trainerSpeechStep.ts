import type {AsrEngineId} from '../speech/asr/types';
import type {AsrSessionIdentity} from '../speech/asr/AsrService';

export async function runTrainerSpeechStep(input: {
  question: string;
  engineId: AsrEngineId;
  isCancelled: () => boolean;
  speakAndListen: (question: string, engineId: AsrEngineId, isCancelled: () => boolean) => Promise<AsrSessionIdentity | null>;
  ensureCommandSession: (session: AsrSessionIdentity | null, isCancelled: () => boolean) => Promise<void>;
  onSpeaking: () => void;
  onListening: (startedAt: number) => void;
  onError: (error: unknown) => void;
  onCommandSessionError: (error: unknown) => void;
}): Promise<void> {
  if (input.isCancelled()) return;
  input.onSpeaking();
  try {
    const session = await input.speakAndListen(input.question, input.engineId, input.isCancelled);
    if (input.isCancelled()) return;
    void input.ensureCommandSession(session, input.isCancelled).catch(input.onCommandSessionError);
    input.onListening(Date.now());
  } catch (error) {
    if (input.isCancelled()) return;
    input.onError(error);
  }
}
