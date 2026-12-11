import {TtsService} from './TtsService';

export type TtsPauseParticipant = {
  pause: () => Promise<void>;
  resume: () => Promise<void>;
};

/** Serializes all trainer/command utterances through the existing native TTS service. */
class TtsCoordinatorImpl {
  private tail: Promise<void> = Promise.resolve();
  private readonly participants = new Set<TtsPauseParticipant>();

  registerPauseParticipant(participant: TtsPauseParticipant): () => void {
    this.participants.add(participant);
    return () => this.participants.delete(participant);
  }

  // [CM_TI_01] [TT_TI_01] Сериализует озвучивание с pause/resume зарегистрированных участников.
  speakAndWait(text: string): Promise<void> {
    const utterance = this.tail.then(async () => {
      const paused: TtsPauseParticipant[] = [];
      try {
        for (const participant of this.participants) {
          await participant.pause();
          paused.push(participant);
        }
        const utteranceId = await TtsService.speak(text);
        await TtsService.waitFinish(utteranceId);
      } finally {
        for (const participant of paused.reverse()) {
          await participant.resume();
        }
      }
    });
    this.tail = utterance.catch(() => undefined);
    return utterance;
  }

  /** Retains the existing app behavior that cancels speech when its owner exits. */
  async stop(): Promise<void> {
    await TtsService.stop();
    await this.tail;
  }
}

export const TtsCoordinator = new TtsCoordinatorImpl();
