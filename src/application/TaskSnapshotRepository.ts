import type {CommandContext, PersistenceOutcome} from './TrainingCommandQueue';
import type {LearnTask} from '../helpers/getNextItemUid';
import {persistTaskSettingsSnapshot, publishConfirmedTaskSettings, readTaskSettingsSnapshot} from '../db/settings';

/** Task projection adapter over the existing appSettings JSON transaction. */
export class TaskSnapshotRepository {
  read(context: CommandContext) { return readTaskSettingsSnapshot(context); }
  persist(taskList: LearnTask[], selectedTaskName: string, context: CommandContext): Promise<PersistenceOutcome> {
    return persistTaskSettingsSnapshot(taskList, selectedTaskName, context);
  }
  publish(taskList: LearnTask[], selectedTaskName: string, context: CommandContext): void {
    publishConfirmedTaskSettings(taskList, selectedTaskName, context);
  }
}
