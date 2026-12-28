import type {CommandContext} from './TrainingCommandQueue';
import type {LearnTask} from '../helpers/getNextItemUid';
import type {SharedTaskSnapshot} from './AppContext';
import type {PersistenceCoordinator} from './PersistenceCoordinator';
import type {DifficultyLevel, MssHistoryRecord, TaskTrainingPersistencePayload} from './TaskTrainingPersistencePayload';
import {
  assertActiveTaskTrainingCommandContext,
  buildSettingsPayload,
  enterTaskTrainingFatalState,
  publishAppliedTaskSettings,
  publishTaskSettings,
  readTaskSettingsSnapshot,
} from '../db/settings';
import {loadAllPhrases} from '../db/speechDb';
import {schedulingSnapshot} from '../tasks/PhraseSchedulingPolicy';
import type {SpItem, SpItemResult} from '../db/speechDb';

export type MatchedEffects = Readonly<{
  item: SpItem;
  result: SpItemResult;
  difficultyAfterAnswer: DifficultyLevel;
  mssHistory: MssHistoryRecord;
}>;

/** Capture the exact published task projection alongside the current preferences. */
export class TaskSnapshotRepository {
  constructor(
    private readonly persistence: PersistenceCoordinator<TaskTrainingPersistencePayload>,
  ) {}

  assertActive(context: CommandContext) {
    assertActiveTaskTrainingCommandContext(context);
  }

  async read(context: CommandContext, startup = false) {
    const settings = await readTaskSettingsSnapshot(context, startup);
    const phraseScheduling = startup ? schedulingSnapshot(await loadAllPhrases()) : undefined;
    return {...settings, phraseScheduling};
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

      const {item, result: s, difficultyAfterAnswer, mssHistory} = matched;
      const isForward = mssHistory.direction === 'forward';
      const statistics = {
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
        dfcltF: isForward ? difficultyAfterAnswer : item.dfcltF ?? 4,
        dfcltR: isForward ? item.dfcltR ?? 4 : difficultyAfterAnswer,
        mssF: isForward ? mssHistory.mss : item.mssF ?? null,
        mssR: isForward ? item.mssR ?? null : mssHistory.mss,
      };
      return this.persistence.enqueue({
        kind: 'matched-operation',
        settings,
        phraseUid: item.uid,
        statistics,
        mssHistory,
      });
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
    return this.persistence.enqueue({
      kind: 'phrase-difficulty-update',
      phraseUid,
      direction,
      difficulty,
    });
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
