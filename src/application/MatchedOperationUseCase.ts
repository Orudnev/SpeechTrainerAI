import type {SpItem} from '../db/speechDb';
import type {AsrEngineId, SessionRole} from '../speech/asr/types';
import type {SharedTaskSnapshot} from './AppContext';
import type {TaskManager} from './TaskManager';
import type {TrainingController} from './TrainingController';
import type {CommandContext, TrainingCommandRuntime} from './TrainingCommandQueue';
import type {AsrResultEvent} from '../speech/asr/types';
import {runTaskTrainingCommand} from '../db/settings';
import {SqliteTransactionFatalError} from '../db/speechDb';
import {buildResultUpdate} from '../helpers/buildResultUpdate';

export type MatchedIntent = Readonly<{
  phraseUid: string;
  item: SpItem;
  currentAnswer: string;
  listeningStartedAt: number | null;
  direction: 'forward' | 'reverse';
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
  const event = input.asrEvent;
  const asrIdentity = event?.engineId && event.sessionId && event.sessionRole
    ? Object.freeze({engineId: event.engineId, sessionId: event.sessionId, sessionRole: event.sessionRole})
    : null;
  const {asrEvent: _asrEvent, ...intent} = input;
  const item = Object.freeze({...intent.item,
    ...(intent.item.variants ? {variants: Object.freeze(intent.item.variants.map(variant => Object.freeze({
      ...variant, variants: Object.freeze([...variant.variants]),
    })))} : {}),
  });
  return Object.freeze({...intent, item, asrIdentity}) as unknown as MatchedIntent;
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
      const {patch, resultToPersist} = buildResultUpdate(intent.item, intent.currentAnswer,
        intent.listeningStartedAt, intent.direction === 'reverse', intent.resetStreakOnError);
      const result = await this.taskManager.commitMatchedOperation({
        transition,
        phraseUid: intent.phraseUid,
        item: intent.item,
        result: resultToPersist,
      }, context);
      if (result.status !== 'committed') {
        return {status: 'not-committed', reason: result.status === 'unknown' ? result.error : result.reason} as const;
      }
      // TaskManager publishes the confirmed snapshot only after the SQLite transaction commits.
      return {status: 'committed', snapshot: result.snapshot, itemPatch: patch} as const;
    }, undefined, 'application').catch(reason => {
      if (reason instanceof SqliteTransactionFatalError) throw reason;
      return {status: 'not-committed' as const, reason};
    });
  }
}
