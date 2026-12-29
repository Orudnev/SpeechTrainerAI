import {cloneAndFreeze} from './PersistenceCoordinator';
import type {AsrEngineId, SessionRole} from '../speech/asr/types';
import type {SharedTaskSnapshot} from './AppContext';
import type {TaskManager} from './TaskManager';
import type {TrainingController} from './TrainingController';
import type {
  CommandContext,
  TrainingCommandRuntime,
} from './TrainingCommandQueue';
import type {AsrResultEvent} from '../speech/asr/types';
import {
  buildSettingsPayload,
  calculationIntervalTable,
  runTaskTrainingCommand,
} from '../db/settings';
import {SqliteTransactionFatalError} from '../db/speechDb';
import {
  calculateMssAnswer,
  type MssHintSnapshot,
  type MssHistoryRecord,
} from '../tasks/mssAlgorithm';
import {calculateMssIntervalMs} from '../tasks/mssIntervals';

export type MatchedIntent = Readonly<{
  phraseUid: string;
  direction: 'forward' | 'reverse';
  hints: MssHintSnapshot;
  asrIdentity: Readonly<{
    engineId: AsrEngineId;
    sessionId: string;
    sessionRole: SessionRole;
  }> | null;
}>;

export type MatchedOperationResult =
  | {status: 'committed'; snapshot: SharedTaskSnapshot}
  | {status: 'not-committed'; reason: unknown};

type MatchedRuntime = Pick<TrainingCommandRuntime, 'run'>;

export function createMatchedIntent(
  input: Omit<MatchedIntent, 'asrIdentity'> & {
    asrEvent?: Partial<
      Pick<AsrResultEvent, 'engineId' | 'sessionId' | 'sessionRole'>
    > | null;
  },
): MatchedIntent {
  const {asrEvent: event, ...intent} = input;
  const asrIdentity =
    event?.engineId && event.sessionId && event.sessionRole
      ? Object.freeze({
          engineId: event.engineId,
          sessionId: event.sessionId,
          sessionRole: event.sessionRole,
        })
      : null;
  if (event && !asrIdentity) throw new Error('Incomplete ASR identity');
  const {hintedWordCount, totalWordCount, fullPhraseHint} = intent.hints;
  return Object.freeze({
    phraseUid: intent.phraseUid,
    direction: intent.direction,
    hints: Object.freeze({hintedWordCount, totalWordCount, fullPhraseHint}),
    asrIdentity,
  });
}

export class MatchedOperationUseCase {
  constructor(
    private readonly taskManager: TaskManager,
    private readonly trainingController: TrainingController,
    private readonly runtime: MatchedRuntime = {run: runTaskTrainingCommand},
  ) {}

  execute(input: MatchedIntent): Promise<MatchedOperationResult> {
    if (
      input.asrIdentity &&
      (!input.asrIdentity.engineId ||
        !input.asrIdentity.sessionId ||
        !input.asrIdentity.sessionRole)
    ) {
      return Promise.resolve({
        status: 'not-committed',
        reason: 'incomplete-asr-identity',
      });
    }
    // Capture answer facts before FIFO admission, even for non-UI callers.
    const intent = createMatchedIntent({
      phraseUid: input.phraseUid,
      direction: input.direction,
      hints: input.hints,
      asrEvent: input.asrIdentity,
    });
    return this.runtime
      .run(
        'matched-training-operation',
        async (context: CommandContext) => {
          const snapshot = this.taskManager.getSnapshot();
          const row = snapshot?.phraseScheduling[intent.phraseUid];
          const reverse = intent.direction === 'reverse';
          if (
            !snapshot ||
            !row ||
            snapshot.phraseUid !== intent.phraseUid ||
            reverse !== snapshot.reverseMode
          ) {
            return {
              status: 'not-committed',
              reason: 'matched-phrase-is-not-current',
            } as const;
          }
          const settings = cloneAndFreeze(buildSettingsPayload(snapshot));
          const difficultyAtAnswer = reverse ? row.dfcltR : row.dfcltF;
          const mssAnswer = calculateMssAnswer({
            difficultyAtAnswer,
            previousMss: reverse ? row.mssR : row.mssF,
            hints: intent.hints,
            automaticDifficultyAdjustmentEnabled:
              settings.automaticDifficultyAdjustmentEnabled,
          });
          const minimumRepeatIntervalMs = settings.minimumRepeatIntervalMs;
          const interval = calculateMssIntervalMs({
            difficultyAtAnswer,
            mss: mssAnswer.mss,
            intervalTable: calculationIntervalTable(settings.mssIntervalTable),
            minimumRepeatIntervalMs,
          });
          const answeredAt = Date.now();
          const scheduling = Object.freeze(
            reverse
              ? {
                  ...row,
                  tsr: answeredAt,
                  intr: interval,
                  mssR: mssAnswer.mss,
                  dfcltR: mssAnswer.difficultyAfterAnswer,
                }
              : {
                  ...row,
                  tsf: answeredAt,
                  intf: interval,
                  mssF: mssAnswer.mss,
                  dfcltF: mssAnswer.difficultyAfterAnswer,
                },
          );
          const phrases = Object.freeze({
            ...snapshot.phraseScheduling,
            [row.uid]: scheduling,
          });
          const transition = this.trainingController.prepareMatchedTransition(
            row.uid,
            intent.direction,
            phrases,
            answeredAt,
            minimumRepeatIntervalMs,
          );
          if (!transition)
            return {
              status: 'not-committed',
              reason: 'matched-phrase-is-not-current',
            } as const;
          const mssHistory: MssHistoryRecord = Object.freeze({
            answeredAt,
            direction: intent.direction,
            difficulty: difficultyAtAnswer,
            mss: mssAnswer.mss,
            ...intent.hints,
          });
          const result = await this.taskManager.commitMatchedOperation(
            {
              transition,
              phraseUid: row.uid,
              phrases,
              effects: {settings, scheduling, mssHistory},
            },
            context,
          );
          if (result.status !== 'committed') {
            return {
              status: 'not-committed',
              reason:
                result.status === 'unknown' ? result.error : result.reason,
            } as const;
          }
          // The business result acknowledges publication and enqueue, independently of durability.
          return {status: 'committed', snapshot: result.snapshot} as const;
        },
        undefined,
        'application',
      )
      .catch(reason => {
        if (reason instanceof SqliteTransactionFatalError) throw reason;
        return {status: 'not-committed' as const, reason};
      });
  }
}
