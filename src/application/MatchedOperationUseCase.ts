import type {SpItem} from '../db/speechDb';
import type {AsrEngineId, SessionRole} from '../speech/asr/types';
import type {SharedTaskSnapshot} from './AppContext';
import type {TaskManager} from './TaskManager';
import type {TrainingController} from './TrainingController';
import type {CommandContext, TrainingCommandRuntime} from './TrainingCommandQueue';
import type {AsrResultEvent} from '../speech/asr/types';
import {getAppSettingValue, runTaskTrainingCommand} from '../db/settings';
import {SqliteTransactionFatalError} from '../db/speechDb';
import {buildResultUpdate} from '../helpers/buildResultUpdate';
import {
  calculateMssAnswer,
  type DifficultyLevel,
  type MssHintSnapshot,
  type MssHistoryRecord,
} from '../tasks/mssAlgorithm';
import {calculateMssIntervalMs} from '../tasks/mssIntervals';

export type MatchedIntent = Readonly<{
  phraseUid: string;
  item: SpItem;
  currentAnswer: string;
  listeningStartedAt: number | null;
  direction: 'forward' | 'reverse';
  difficultyAtAnswer: DifficultyLevel;
  hints: MssHintSnapshot;
  resetStreakOnError: boolean;
  asrIdentity: Readonly<{engineId: AsrEngineId; sessionId: string; sessionRole: SessionRole}> | null;
}>;

export type MatchedOperationResult =
  | {status: 'committed'; snapshot: SharedTaskSnapshot; itemPatch: Partial<SpItem>}
  | {status: 'not-committed'; reason: unknown};

type MatchedRuntime = Pick<TrainingCommandRuntime, 'run'>;

export function createMatchedIntent(input: Omit<MatchedIntent, 'asrIdentity'> & {
  asrEvent?: Partial<Pick<AsrResultEvent, 'engineId' | 'sessionId' | 'sessionRole'>> | null;
}): MatchedIntent {
  const {asrEvent: event, ...intent} = input;
  const asrIdentity = event?.engineId && event.sessionId && event.sessionRole
    ? Object.freeze({engineId: event.engineId, sessionId: event.sessionId, sessionRole: event.sessionRole})
    : null;
  const item = Object.freeze({...intent.item,
    ...(intent.item.variants ? {variants: Object.freeze(intent.item.variants.map(variant => Object.freeze({
      ...variant, variants: Object.freeze([...variant.variants]),
    })))} : {}),
  });
  const hints = Object.freeze({...intent.hints});
  return Object.freeze({...intent, item, hints, asrIdentity}) as unknown as MatchedIntent;
}

/** Coordinates one matched phrase through the existing command FIFO and task owners. */
export class MatchedOperationUseCase {
  constructor(
    private readonly taskManager: TaskManager,
    private readonly trainingController: TrainingController,
    private readonly runtime: MatchedRuntime = {run: runTaskTrainingCommand},
  ) {}

  execute(intent: MatchedIntent): Promise<MatchedOperationResult> {
    return this.runtime.run('matched-training-operation', async (context: CommandContext) => {
      const transition = this.trainingController.prepareMatchedTransition(intent.phraseUid, intent.direction);
      if (!transition) return {status: 'not-committed', reason: 'matched-phrase-is-not-current'} as const;

      // One immutable settings snapshot is captured inside the command FIFO.
      // Every calculation for this answer uses the same accepted configuration.
      const mssConfiguration = Object.freeze({
        automaticDifficultyAdjustmentEnabled: getAppSettingValue('automaticDifficultyAdjustmentEnabled'),
        intervalTable: Object.freeze(
          getAppSettingValue('mssIntervalTable').map(row => Object.freeze({...row})),
        ),
        minimumRepeatIntervalMs: getAppSettingValue('minimumRepeatIntervalMs'),
      });
      const previousMss = intent.direction === 'reverse'
        ? intent.item.mssR
        : intent.item.mssF;
      const mssAnswer = calculateMssAnswer({
        difficultyAtAnswer: intent.difficultyAtAnswer,
        previousMss,
        hints: intent.hints,
        automaticDifficultyAdjustmentEnabled: mssConfiguration.automaticDifficultyAdjustmentEnabled,
      });
      const intervalMs = calculateMssIntervalMs({
        difficultyAtAnswer: intent.difficultyAtAnswer,
        mss: mssAnswer.mss,
        intervalTable: mssConfiguration.intervalTable,
        minimumRepeatIntervalMs: mssConfiguration.minimumRepeatIntervalMs,
      });

      const {patch, resultToPersist: rawResult} = buildResultUpdate(
        intent.item,
        intent.currentAnswer,
        intent.listeningStartedAt,
        intent.direction === 'reverse',
        intent.resetStreakOnError,
      );
      const resultToPersist = intent.direction === 'reverse'
        ? {...rawResult, intr: intervalMs}
        : {...rawResult, intf: intervalMs};
      const answeredAt = (intent.direction === 'reverse'
        ? resultToPersist.tsr
        : resultToPersist.tsf) ?? Date.now();
      const mssHistory: MssHistoryRecord = Object.freeze({
        answeredAt,
        direction: intent.direction,
        difficulty: intent.difficultyAtAnswer,
        mss: mssAnswer.mss,
        hintedWordCount: intent.hints.hintedWordCount,
        totalWordCount: intent.hints.totalWordCount,
        fullPhraseHint: intent.hints.fullPhraseHint,
      });
      const itemPatch: Partial<SpItem> = {
        ...patch,
        ...(intent.direction === 'reverse'
          ? {
              dfcltR: mssAnswer.difficultyAfterAnswer,
              mssR: mssAnswer.mss,
              intr: intervalMs,
            }
          : {
              dfcltF: mssAnswer.difficultyAfterAnswer,
              mssF: mssAnswer.mss,
              intf: intervalMs,
            }),
      };

      const result = await this.taskManager.commitMatchedOperation({
        transition,
        phraseUid: intent.phraseUid,
        item: intent.item,
        result: resultToPersist,
        difficultyAfterAnswer: mssAnswer.difficultyAfterAnswer,
        mssHistory,
      }, context);
      if (result.status !== 'committed') {
        return {status: 'not-committed', reason: result.status === 'unknown' ? result.error : result.reason} as const;
      }
      // The business result acknowledges publication and enqueue, independently of durability.
      return {status: 'committed', snapshot: result.snapshot, itemPatch} as const;
    }, undefined, 'application').catch(reason => {
      if (reason instanceof SqliteTransactionFatalError) throw reason;
      return {status: 'not-committed' as const, reason};
    });
  }
}
