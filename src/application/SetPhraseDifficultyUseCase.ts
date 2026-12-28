import type {DifficultyLevel} from '../tasks/mssAlgorithm';
import type {TrainingCommandRuntime} from './TrainingCommandQueue';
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

  async execute(input: SetPhraseDifficultyInput): Promise<SetPhraseDifficultyResult> {
    try {
      const receipt = await this.runtime.run(
        'set-phrase-difficulty',
        context => this.taskManager.setPhraseDifficulty(input, context),
        undefined,
        'application',
      );
      if (!receipt) {
        return {
          status: 'not-committed',
          reason: 'phrase-is-not-current-in-the-requested-direction',
        };
      }

      // The command FIFO ends at admission. Only the caller waits for SQLite.
      await receipt.completion;
      return {status: 'committed'};
    } catch (reason) {
      return {status: 'not-committed', reason};
    }
  }
}
