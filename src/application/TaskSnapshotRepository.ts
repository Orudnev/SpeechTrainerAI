import type {CommandContext, PersistenceOutcome} from './TrainingCommandQueue';
import type {LearnTask} from '../helpers/getNextItemUid';
import type {SharedTaskSnapshot} from './AppContext';
import {persistMatchedTaskOperation, persistTaskSettingsSnapshot, publishAppliedTaskSettings, publishConfirmedTaskSettings, readTaskSettingsSnapshot, saveTaskCursorProjectionToDb} from '../db/settings';
import type {SpItem, SpItemResult} from '../db/speechDb';

/** Task projection adapter over the existing appSettings JSON transaction. */
export class TaskSnapshotRepository {
  read(context: CommandContext, startup = false) { return readTaskSettingsSnapshot(context, startup); }
  persist(taskList: SharedTaskSnapshot['taskList'], selectedTaskName: string, context: CommandContext,
    reverseMode?: boolean): Promise<PersistenceOutcome> {
    return persistTaskSettingsSnapshot(taskList, selectedTaskName, context, reverseMode);
  }
  persistCursor(taskList: LearnTask[], previousConfirmedState: SharedTaskSnapshot,
    isCancelled: () => boolean, context: CommandContext): Promise<PersistenceOutcome> {
    return saveTaskCursorProjectionToDb(taskList, previousConfirmedState, isCancelled, context);
  }
  persistMatched(input: {item: SpItem; result: SpItemResult; taskList: LearnTask[]; selectedTaskName: string}, context: CommandContext): Promise<PersistenceOutcome> {
    return persistMatchedTaskOperation(input, context);
  }
  publish(taskList: LearnTask[], selectedTaskName: string, context: CommandContext): void {
    publishConfirmedTaskSettings(taskList, selectedTaskName, context);
  }
  publishApplied(snapshot: SharedTaskSnapshot, context: CommandContext): void {
    publishAppliedTaskSettings(snapshot, context);
  }
}
