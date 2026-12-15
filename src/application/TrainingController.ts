import type {AppContextStore, SharedTaskSnapshot} from './AppContext';
import type {TaskManager, TaskResult} from './TaskManager';
import type {CommandContext, TrainingCommandRuntime} from './TrainingCommandQueue';

export type NextPhraseResult =
  | {status: 'advanced'; snapshot: SharedTaskSnapshot}
  | {status: 'cancelled' | 'empty' | 'no-task'}
  | {status: 'failed'; reason: unknown};

type TrainingRuntime = Pick<TrainingCommandRuntime, 'run'>;

/** Coordinates cursor navigation while keeping confirmed state in AppContextStore. */
export class TrainingController {
  constructor(
    private readonly taskManager: TaskManager,
    private readonly appContext: AppContextStore,
    private readonly runtime: TrainingRuntime,
    private readonly isReverse: () => boolean,
  ) {}

  nextPhrase(isCancelled: () => boolean = () => false): Promise<NextPhraseResult> {
    return this.runtime.run<NextPhraseResult>('training-next-phrase', async (context: CommandContext): Promise<NextPhraseResult> => {
      if (isCancelled()) return {status: 'cancelled'};
      const current = this.appContext.getTaskSnapshot();
      if (!current) return {status: 'no-task'};
      const tasks = current.taskList.filter(task => task.name === current.selectedTaskName);
      if (tasks.length !== 1) return {status: 'no-task'};
      const task = tasks[0];
      if (task.itemUids.length === 0) return {status: 'empty'};

      const direction = this.isReverse() ? 'reverse' : 'forward';
      const cursorKey = direction === 'reverse' ? 'indr' : 'indf';
      const nextCursor = (task[cursorKey] + 1) % task.itemUids.length;
      const result: TaskResult<unknown> = await this.taskManager.advanceCursor({
        taskName: task.name,
        direction,
        expectedCursor: task[cursorKey],
        expectedRevision: current.revision,
        phraseUid: task.itemUids[nextCursor] ?? null,
        isCancelled,
      }, context);
      if (result.status === 'unknown') {
        const error = new Error('Cursor persistence outcome is unknown');
        Object.assign(error, {requiresReconciliation: true});
        throw error;
      }
      if (result.status !== 'committed') return {status: isCancelled() ? 'cancelled' : 'failed', reason: result};
      return {status: 'advanced', snapshot: result.snapshot};
    }, undefined, 'training').catch(reason => {
      if (reason && typeof reason === 'object' && (reason as {requiresReconciliation?: unknown}).requiresReconciliation === true) throw reason;
      return isCancelled() ? {status: 'cancelled' as const} : {status: 'failed' as const, reason};
    });
  }
}
