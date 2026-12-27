import type {DifficultyLevel} from '../tasks/mssAlgorithm';
import type {TrainingCommandRuntime, CommandContext} from './TrainingCommandQueue';
import {runTaskTrainingCommand} from '../db/settings';
import type {TaskManager} from './TaskManager';

export type SetPhraseDifficultyInput = Readonly<{
  phraseUid: string;
  direction: 'forward' | 'reverse';
  difficulty: DifficultyLevel;
}>;

export type SetPhraseDifficultyResult =
  | Readonly<{status: 'committed'}>
  | Readonly<{status: 'not-committed'; reason: unknown}>;

type Runtime = Pick<TrainingCommandRuntime, 'run'>;

/**
 * Persists a manual Difficulty override through the shared command FIFO and
 * PersistenceCoordinator without changing statistics, intervals, timestamps,
 * settings snapshots, or MSS history.
 */
export class SetPhraseDifficultyUseCase {
  constructor(
    private readonly taskManager: TaskManager,
    private readonly runtime: Runtime = {run: runTaskTrainingCommand},
  ) {}

  execute(input: SetPhraseDifficultyInput): Promise<SetPhraseDifficultyResult> {
    return this.runtime.run(
      'set-phrase-difficulty',
      async (context: CommandContext) => {
        const receipt = this.taskManager.setPhraseDifficulty(input, context);
        if (!receipt) {
          return {
            status: 'not-committed',
            reason: 'phrase-is-not-current-in-the-requested-direction',
          } as const;
        }

        try {
          await receipt.completion;
          return {status: 'committed'} as const;
        } catch (reason) {
          return {status: 'not-committed', reason} as const;
        }
      },
      undefined,
      'application',
    ).catch(reason => ({status: 'not-committed' as const, reason}));
  }
}
