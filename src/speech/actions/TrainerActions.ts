import {AsrEngineId} from '../asr/types';
import {speakAndListen} from '../flow/speechOrchestrator';
import {SoundEffectsService} from '../sound/SoundEffectsService';

export type TrainerActionsDependencies = {
  getCurrentQuestion: () => string;
  getTrainingEngineId: () => AsrEngineId;
  isActive: () => boolean;
  repeatQuestion: (question: string, engineId: AsrEngineId, isCancelled: () => boolean) => Promise<unknown>;
  nextPhrase: (isCancelled: () => boolean) => Promise<void>;
  playSound: (soundUid: string, isCancelled: () => boolean) => Promise<void>;
};

/** Stable, React-independent API for actions shared by the trainer UI and voice commands. */
export class TrainerActions {
  constructor(private readonly dependencies: TrainerActionsDependencies) {}

  async repeatLastWord(isExecutionCancelled: () => boolean = () => false): Promise<void> {
    const isCancelled = () => !this.dependencies.isActive() || isExecutionCancelled();
    if (isCancelled()) return;
    const question = this.dependencies.getCurrentQuestion();
    const engineId = this.dependencies.getTrainingEngineId();
    await this.dependencies.repeatQuestion(question, engineId, isCancelled);
  }

  async nextPhrase(isExecutionCancelled: () => boolean = () => false): Promise<void> {
    const isCancelled = () => !this.dependencies.isActive() || isExecutionCancelled();
    if (isCancelled()) return;
    await this.dependencies.nextPhrase(isCancelled);
  }

  async playSound(soundUid: string, isExecutionCancelled: () => boolean = () => false): Promise<void> {
    const isCancelled = () => !this.dependencies.isActive() || isExecutionCancelled();
    if (isCancelled()) return;
    await this.dependencies.playSound(soundUid, isCancelled);
  }
}

export function createTrainerActions(dependencies: Omit<TrainerActionsDependencies, 'repeatQuestion' | 'playSound'> & {
  repeatQuestion?: TrainerActionsDependencies['repeatQuestion'];
  playSound?: TrainerActionsDependencies['playSound'];
}): TrainerActions {
  return new TrainerActions({
    ...dependencies,
    repeatQuestion: dependencies.repeatQuestion ?? speakAndListen,
    playSound: dependencies.playSound ?? ((uid, isCancelled) => SoundEffectsService.play(uid, isCancelled)),
  });
}
