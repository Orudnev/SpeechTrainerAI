import type {AppContextStore, SharedTaskSnapshot} from './AppContext';
import {resolvePhraseSelection} from './TrainingController';
import type {LearnTask} from '../helpers/getNextItemUid';
import type {CommandContext, TrainingCommandRuntime} from './TrainingCommandQueue';
import {runTaskTrainingCommand, persistTrainingReverseMode} from '../db/settings';

export type SetTrainingDirectionResult =
  | {status: 'changed' | 'unchanged'; snapshot: SharedTaskSnapshot}
  | {status: 'not-ready'}
  | {status: 'persisted-publication-failed'; error: Error};

type DirectionRuntime = Pick<TrainingCommandRuntime, 'run'>;
type PersistDirection = (reverseMode: boolean, context: CommandContext,
  confirmedTaskState: {taskList: readonly LearnTask[]; selectedTaskName: string}) => Promise<void>;

const sharedRuntime: DirectionRuntime = {run: runTaskTrainingCommand};

/** Coordinates a confirmed direction write and its cursor-selected phrase in the existing FIFO. */
export class SetTrainingDirectionUseCase {
  constructor(
    private readonly appContext: AppContextStore,
    private readonly runtime: DirectionRuntime = sharedRuntime,
    private readonly persistDirection: PersistDirection = persistTrainingReverseMode,
  ) {}

  execute(reverseMode: boolean): Promise<SetTrainingDirectionResult> {
    return this.runtime.run('set-training-direction', async (context: CommandContext) => {
      const current = this.appContext.getTaskSnapshot();
      if (!current) return {status: 'not-ready'} as const;

      await this.persistDirection(reverseMode, context, {
        taskList: current.taskList.map(task => ({...task,
          selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids],
        })),
        selectedTaskName: current.selectedTaskName,
      });

      const selection = resolvePhraseSelection(current, reverseMode ? 'reverse' : 'forward');
      const published = this.appContext.publishTrainingDirection(
        current.revision,
        reverseMode,
        selection.phraseUid,
      );
      if (!published) {
        return {status: 'persisted-publication-failed', error: new Error('Task state changed before direction publication')} as const;
      }
      return {status: published === current ? 'unchanged' as const : 'changed' as const, snapshot: published};
    }, undefined, 'training');
  }
}
