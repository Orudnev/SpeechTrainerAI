import {AsrEngineId} from '../asr/types';
import {speakAndListen} from '../flow/speechOrchestrator';

export type TrainerActionsDependencies = {
  getCurrentQuestion: () => string;
  getTrainingEngineId: () => AsrEngineId;
  isActive: () => boolean;
  repeatQuestion: (question: string, engineId: AsrEngineId, isCancelled: () => boolean) => Promise<unknown>;
  nextPhrase: (isCancelled: () => boolean) => Promise<void>;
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
}

export function createTrainerActions(dependencies: Omit<TrainerActionsDependencies, 'repeatQuestion'> & {
  repeatQuestion?: TrainerActionsDependencies['repeatQuestion'];
}): TrainerActions {
  return new TrainerActions({
    ...dependencies,
    repeatQuestion: dependencies.repeatQuestion ?? speakAndListen,
  });
}
