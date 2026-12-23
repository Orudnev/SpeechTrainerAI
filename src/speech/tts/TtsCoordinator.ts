import {errorFields, trainerLog, type TrainerDiag} from '../trainerDiag';
import {TtsService} from './TtsService';

export type TtsPauseParticipant = {
  pause: () => Promise<void>;
  resume: () => Promise<void>;
};

/** Serializes all trainer/command utterances through the existing native TTS service. */
class TtsCoordinatorImpl {
  private nextOperationId = 0;
  private tail: Promise<void> = Promise.resolve();
  private readonly participants = new Set<TtsPauseParticipant>();

  registerPauseParticipant(participant: TtsPauseParticipant): () => void {
    this.participants.add(participant);
    return () => this.participants.delete(participant);
  }

  // [CM_TI_01] [TT_TI_01] Сериализует озвучивание с pause/resume зарегистрированных участников.
  speakAndWait(text: string, diag?: TrainerDiag): Promise<void> {
    const operationId = ++this.nextOperationId;
    let stage = 'queued';
    trainerLog(diag, 'TTS_SPEAK_QUEUED', {operationId});
    const utterance = this.tail.then(async () => {
      trainerLog(diag, 'TTS_SPEAK_BEGIN', {operationId});
      stage = 'pause';
      const paused: TtsPauseParticipant[] = [];
      try {
        for (const participant of this.participants) {
          await participant.pause();
          paused.push(participant);
        }
        stage = 'speak';
        trainerLog(diag, 'TTS_NATIVE_SPEAK', {operationId});
        const utteranceId = await TtsService.speak(text);
        stage = 'waitFinish';
        trainerLog(diag, 'TTS_WAIT_FINISH', {operationId});
        await TtsService.waitFinish(utteranceId);
      } finally {
        for (const participant of paused.reverse()) {
          try {
            await participant.resume();
          } catch (error) {
            stage = 'resume';
            throw error;
          }
        }
      }
      trainerLog(diag, 'TTS_SPEAK_COMPLETED', {operationId});
    });
    this.tail = utterance.catch(error => {
      trainerLog(diag, 'TTS_SPEAK_FAILED', {operationId, stage, ...errorFields(error)});
    });
    return utterance;
  }

  /** Retains the existing app behavior that cancels speech when its owner exits. */
  async stop(diag?: TrainerDiag): Promise<void> {
    const operationId = ++this.nextOperationId;
    trainerLog(diag, 'TTS_STOP_BEGIN', {operationId});
    try {
      await TtsService.stop();
      trainerLog(diag, 'TTS_NATIVE_STOP_COMPLETED', {operationId});
      await this.tail;
      trainerLog(diag, 'TTS_STOP_COMPLETED', {operationId});
    } catch (error) {
      trainerLog(diag, 'TTS_STOP_FAILED', {operationId, ...errorFields(error)});
      throw error;
    }
  }
}

export const TtsCoordinator = new TtsCoordinatorImpl();
