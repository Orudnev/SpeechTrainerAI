import type {CommandContext} from './TrainingCommandQueue';
import type {LearnTask} from '../helpers/getNextItemUid';
import type {SharedTaskSnapshot} from './AppContext';
import type {PersistenceCoordinator} from './PersistenceCoordinator';
import type {TaskTrainingPersistencePayload} from './TaskTrainingPersistencePayload';
import {
  assertActiveTaskTrainingCommandContext,
  buildSettingsPayload,
  enterTaskTrainingFatalState,
  publishAppliedTaskSettings,
  publishTaskSettings,
  readTaskSettingsSnapshot,
} from '../db/settings';
import {MSS, SpItem, SpItemResult} from '../db/speechDb';

export type MatchedEffects = {item: SpItem; result: SpItemResult};

/** Capture the exact published task projection alongside the current preferences. */
export class TaskSnapshotRepository {
  constructor(
    private readonly persistence: PersistenceCoordinator<TaskTrainingPersistencePayload>,
  ) {}

  assertActive(context: CommandContext) {
    assertActiveTaskTrainingCommandContext(context);
  }

  read(context: CommandContext, startup = false) {
    return readTaskSettingsSnapshot(context, startup);
  }

  enqueue(
    snapshot: SharedTaskSnapshot,
    context: CommandContext,
    matched?: MatchedEffects,
  ) {
    assertActiveTaskTrainingCommandContext(context);
    try {
      const settings = buildSettingsPayload(snapshot);
      if (!matched) {
        return this.persistence.enqueue({
          kind: 'settings-snapshot',
          settings,
        });
      }

      const {item, result: s} = matched;
      const row = {...item, ...s};
      return this.persistence.enqueue({
        kind: 'matched-operation',
        settings,
        phraseUid: item.uid,
        statistics: {
          cntf: s.cntf ?? 0,
          cntr: s.cntr ?? 0,
          df: s.df ?? 0,
          dr: s.dr ?? 0,
          dwf: s.dwf ?? 0,
          dwr: s.dwr ?? 0,
          tsf: s.tsf ?? 0,
          tsr: s.tsr ?? 0,
          correctf: s.correctf ?? 0,
          correctr: s.correctr ?? 0,
          streakf: s.streakf ?? 0,
          streakr: s.streakr ?? 0,
          intf: s.intf ?? 0,
          intr: s.intr ?? 0,
        },
        result: {
          tsf: row.tsf ?? 0,
          tsr: row.tsr ?? 0,
          mssf: MSS(row),
          mssr: MSS(row, true),
        },
      });
    } catch (error) {
      // Publication is irrevocable even if synchronous admission fails.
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
