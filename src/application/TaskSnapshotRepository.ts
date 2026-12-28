import type {CommandContext} from './TrainingCommandQueue';
import type {LearnTask} from '../helpers/getNextItemUid';
import type {SharedTaskSnapshot} from './AppContext';
import {
  cloneAndFreeze,
  type PersistenceCoordinator,
} from './PersistenceCoordinator';
import type {
  DifficultyLevel,
  MssHistoryRecord,
  TaskTrainingPersistencePayload,
} from './TaskTrainingPersistencePayload';
import {
  assertActiveTaskTrainingCommandContext,
  buildSettingsPayload,
  serializedTasks,
  enterTaskTrainingFatalState,
  publishAppliedTaskSettings,
  publishTaskSettings,
  readTaskSettingsSnapshot,
} from '../db/settings';
import {loadAllPhrases} from '../db/speechDb';
import {schedulingSnapshot} from '../tasks/PhraseSchedulingPolicy';
import type {PhraseSchedulingState} from '../tasks/PhraseSchedulingPolicy';
import type {SettingsSnapshot} from './TaskTrainingPersistencePayload';
import type {PersistenceEnqueueReceipt} from './PersistenceCoordinator';

export interface PhraseRepository {
  enqueueDifficultyUpdate(
    uid: string,
    direction: 'forward' | 'reverse',
    difficulty: DifficultyLevel,
    context: CommandContext,
  ): PersistenceEnqueueReceipt;
}

export type MatchedEffects = Readonly<{
  scheduling: PhraseSchedulingState;
  settings: SettingsSnapshot;
  mssHistory: MssHistoryRecord;
}>;

/** Capture the exact published task projection alongside the current preferences. */
export class TaskSnapshotRepository implements PhraseRepository {
  constructor(
    private readonly persistence: PersistenceCoordinator<TaskTrainingPersistencePayload>,
  ) {}

  assertActive(context: CommandContext) {
    assertActiveTaskTrainingCommandContext(context);
  }

  async read(context: CommandContext, startup = false) {
    const settings = await readTaskSettingsSnapshot(context, startup);
    const phraseScheduling = startup
      ? schedulingSnapshot(await loadAllPhrases())
      : undefined;
    return {...settings, phraseScheduling};
  }

  enqueue(
    snapshot: SharedTaskSnapshot,
    context: CommandContext,
    matched?: MatchedEffects,
  ) {
    assertActiveTaskTrainingCommandContext(context);
    try {
      if (!matched) {
        return this.persistence.enqueue({
          kind: 'settings-snapshot',
          settings: buildSettingsPayload(snapshot),
        });
      }
      // Preserve the captured preferences (including malformed interval JSON).
      // Only the task projection changes as a result of this answer.
      const settings = Object.freeze({
        ...matched.settings,
        taskList: cloneAndFreeze(serializedTasks(snapshot.taskList)),
      });
      return this.persistence.enqueue(
        Object.freeze({
          kind: 'matched-operation' as const,
          settings,
          phraseUid: matched.scheduling.uid,
          scheduling: matched.scheduling,
          mssHistory: matched.mssHistory,
        }),
      );
    } catch (error) {
      // Publication is irrevocable even if synchronous admission fails.
      enterTaskTrainingFatalState(error);
      throw error;
    }
  }

  enqueueDifficultyUpdate(
    phraseUid: string,
    direction: 'forward' | 'reverse',
    difficulty: DifficultyLevel,
    context: CommandContext,
  ) {
    assertActiveTaskTrainingCommandContext(context);
    try {
      return this.persistence.enqueue(
        Object.freeze({
          kind: 'phrase-difficulty-update' as const,
          phraseUid,
          direction,
          difficulty,
        }),
      );
    } catch (error) {
      enterTaskTrainingFatalState(error);
      throw error;
    }
  }

  enqueueAndMirror(
    snapshot: SharedTaskSnapshot,
    context: CommandContext,
    matched?: MatchedEffects,
  ) {
    const receipt = this.enqueue(snapshot, context, matched);
    this.publishApplied(snapshot, context);
    return receipt;
  }

  hasPendingWrites() {
    return this.persistence.getPendingCount() > 0;
  }

  publish(
    taskList: LearnTask[],
    selectedTaskName: string,
    context: CommandContext,
  ): void {
    publishTaskSettings(taskList, selectedTaskName, context);
  }
  publishApplied(snapshot: SharedTaskSnapshot, context: CommandContext): void {
    publishAppliedTaskSettings(snapshot, context);
  }
}
