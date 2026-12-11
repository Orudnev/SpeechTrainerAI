import { AsrEngineId, AsrResultEvent } from '../speech/asr/types';
import { normalizeText } from './SpeechCompare';

type TrainingAsrResultActions = {
  isActiveSession: (engineId: AsrEngineId, sessionId: string) => boolean;
  stopSession: (engineId: AsrEngineId, sessionId: string) => void;
  onError: () => void;
  onListeningResult: (event: AsrResultEvent) => void;
  addPartialVariant: (normalizedText: string) => void;
};

/** Routes only training results into the trainer's state and comparison pipeline. */
// [CM_TL_01] [EV_TL_01] Обрабатывает ASR event только роли training.
export function handleTrainingAsrResult(
  evt: AsrResultEvent,
  isListening: boolean,
  actions: TrainingAsrResultActions,
) {
  if (evt.sessionRole !== 'training') return;

  if (evt.isError) {
    if (!actions.isActiveSession(evt.engineId, evt.sessionId)) return;
    actions.stopSession(evt.engineId, evt.sessionId);
    actions.onError();
    return;
  }

  if (!isListening) return;

  actions.onListeningResult(evt);

  if (evt.type === 'partial') {
    const normalizedText = normalizeText(evt.text);
    if (normalizedText) actions.addPartialVariant(normalizedText);
  }
}
