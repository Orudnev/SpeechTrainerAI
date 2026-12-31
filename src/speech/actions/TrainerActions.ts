import {AsrEngineId} from '../asr/types';
import {speakAndListen} from '../flow/speechOrchestrator';
import {SoundEffectsService} from '../sound/SoundEffectsService';

export type TrainerActionsDependencies = {
  getCurrentQuestion: () => string;
  suggestCurrentWord?: (isCancelled: () => boolean) => Promise<void>;
  getTrainingEngineId: () => AsrEngineId;
  isActive: () => boolean;
  repeatQuestion: (question: string, engineId: AsrEngineId, isCancelled: () => boolean) => Promise<unknown>;
  previousPhrase?: (isCancelled: () => boolean) => Promise<void>;
  nextPhrase: (isCancelled: () => boolean) => Promise<void>;
  playSound: (soundUid: string, isCancelled: () => boolean) => Promise<void>;
};

export type NextPhraseActionResult = {status: string; reason?: unknown};

/** Propagates a failed application transition so CommandExecutor cannot report success. */
export async function runNextPhraseAction(
  execute: () => Promise<NextPhraseActionResult | undefined>,
): Promise<void> {
  const result = await execute();
  if (result?.status !== 'failed') return;

  console.warn('Failed to persist task progress', result.reason);
  if (result.reason instanceof Error) throw result.reason;
  const error = new Error('Next phrase persistence failed');
  Object.assign(error, {cause: result.reason});
  throw error;
}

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

  async suggestCurrentWord(isExecutionCancelled: () => boolean = () => false): Promise<void> {
    const isCancelled = () => !this.dependencies.isActive() || isExecutionCancelled();
    if (isCancelled()) return;
    await this.dependencies.suggestCurrentWord?.(isCancelled);
  }

  async nextPhrase(isExecutionCancelled: () => boolean = () => false): Promise<void> {
    const isCancelled = () => !this.dependencies.isActive() || isExecutionCancelled();
    if (isCancelled()) return;
    await this.dependencies.nextPhrase(isCancelled);
  }

  async previousPhrase(isExecutionCancelled: () => boolean = () => false): Promise<void> {
    const isCancelled = () => !this.dependencies.isActive() || isExecutionCancelled();
    if (isCancelled()) return;
    await this.dependencies.previousPhrase?.(isCancelled);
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
