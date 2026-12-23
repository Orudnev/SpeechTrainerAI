import type {AsrEngineId} from '../speech/asr/types';
import type {AsrSessionIdentity} from '../speech/asr/AsrService';
import {errorFields, sessionFields, trainerLog, type TrainerDiag} from '../speech/trainerDiag';

export async function runTrainerSpeechStep(input: {
  question: string;
  engineId: AsrEngineId;
  isCancelled: () => boolean;
  diag?: TrainerDiag;
  speakAndListen: (question: string, engineId: AsrEngineId, isCancelled: () => boolean, diag?: TrainerDiag) => Promise<AsrSessionIdentity | null>;
  ensureCommandSession: (session: AsrSessionIdentity | null, isCancelled: () => boolean) => Promise<void>;
  onSpeaking: () => void;
  onListening: (startedAt: number) => void;
  onError: (error: unknown) => void;
  onCommandSessionError: (error: unknown) => void;
}): Promise<void> {
  const log = (event: string, fields?: object) =>
    trainerLog(input.diag, event, {engineId: input.engineId, ...fields});
  const cancelledAt = (stage: string) => {
    const cancelled = input.isCancelled();
    log('RUN_STEP_CANCEL_CHECK', {stage, cancelled});
    if (cancelled) log('RUN_STEP_CANCELLED', {stage});
    return cancelled;
  };
  log('RUN_STEP_ENTER');
  if (cancelledAt('entry')) return;
  log('RUN_STEP_ON_SPEAKING');
  input.onSpeaking();
  try {
    log('RUN_STEP_SPEAK_AND_LISTEN_START');
    const session = await input.speakAndListen(input.question, input.engineId, input.isCancelled, input.diag);
    log('RUN_STEP_SPEAK_AND_LISTEN_COMPLETED', sessionFields(session));
    if (cancelledAt('afterSpeakAndListen')) return;
    log('RUN_STEP_ENSURE_COMMAND_SESSION');
    void input.ensureCommandSession(session, input.isCancelled).catch(input.onCommandSessionError);
    log('RUN_STEP_ON_LISTENING');
    input.onListening(Date.now());
  } catch (error) {
    log('RUN_STEP_EXCEPTION', errorFields(error));
    if (cancelledAt('exception')) return;
    log('RUN_STEP_ON_ERROR');
    input.onError(error);
  }
}
