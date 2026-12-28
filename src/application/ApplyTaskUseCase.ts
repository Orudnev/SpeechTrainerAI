import type {
  CommandContext,
  TrainingCommandRuntime,
} from './TrainingCommandQueue';
import {AppContextStore, SharedTaskSnapshot} from './AppContext';
import {PreparedTaskProjection, TaskManager} from './TaskManager';
import type {TrainingController} from './TrainingController';
import {
  assertActiveTaskTrainingCommandContext,
  runTaskTrainingCommand,
} from '../db/settings';

export type ApplyTaskResult =
  | {status: 'applied'; snapshot: SharedTaskSnapshot}
  | {
      status: 'applied-mirror-publication-failed';
      snapshot: SharedTaskSnapshot;
      error: unknown;
    }
  | {status: 'stale-preview'}
  | {status: 'cancelled'}
  | {
      status: 'failed';
      kind: 'stale' | 'not-committed' | 'unknown' | 'error';
      error?: unknown;
    }
  | {
      status: 'persisted-publication-failed';
      snapshot: SharedTaskSnapshot;
      error: unknown;
    };

type ApplyRuntime = Pick<TrainingCommandRuntime, 'run' | 'assertActiveContext'>;
type ApplyPostPublicationAction = (
  snapshot: SharedTaskSnapshot,
) => void | Promise<void>;

const sharedRuntime: ApplyRuntime = {
  run: runTaskTrainingCommand,
  assertActiveContext: assertActiveTaskTrainingCommandContext,
};

/** Coordinates persistence and one atomic AppContext publication inside the shared FIFO. */
export class ApplyTaskUseCase {
  constructor(
    private readonly taskManager: TaskManager,
    private readonly appContext: AppContextStore,
    private readonly trainingController: TrainingController,
    private readonly runtime: ApplyRuntime = sharedRuntime,
    private readonly afterPublication?: ApplyPostPublicationAction,
    private readonly onPostPublicationError: (error: unknown) => void = error =>
      console.warn('Post-Apply action failed', error),
  ) {}

  async execute(
    projection: PreparedTaskProjection,
    signal?: AbortSignal,
  ): Promise<ApplyTaskResult> {
    let result: ApplyTaskResult;
    try {
      result = await this.runtime.run(
        'apply-task-projection',
        (context: CommandContext): ApplyTaskResult => {
          if (signal?.aborted) {
            return {status: 'cancelled'};
          }
          const current = this.taskManager.getSnapshot();
          if (current && current.phraseSchedulingRevision !== projection.phraseSchedulingRevision) {
            return {status: 'stale-preview'};
          }
          if (
            !current ||
            current.revision !== projection.baseRevision ||
            current.reverseMode !== projection.reverseMode
          ) {
            return {status: 'failed', kind: 'stale'};
          }

          this.runtime.assertActiveContext(context);
          const candidate = this.taskManager.prepareAppliedSnapshot(
            projection,
            context,
            snapshot =>
              this.trainingController.resolvePhraseSelectionForCurrentDirection(
                snapshot,
              ).phraseUid,
          );
          this.appContext.publishPreparedSnapshot(candidate);
          this.taskManager.enqueuePublished(candidate, context);
          try {
            this.taskManager.publishAppliedCompatibilityProjection(
              candidate,
              context,
            );
          } catch (error) {
            return {
              status: 'applied-mirror-publication-failed',
              snapshot: candidate,
              error,
            };
          }
          return {status: 'applied', snapshot: candidate};
        },
        signal,
      );
    } catch (error) {
      if (signal?.aborted) return {status: 'cancelled'};
      return {status: 'failed', kind: 'error', error};
    }

    if (
      (result.status === 'applied' ||
        result.status === 'applied-mirror-publication-failed') &&
      this.afterPublication
    ) {
      // Queue execution has completed: runtime/speech work cannot hold FIFO or change Apply's result.
      const appliedSnapshot = result.snapshot;
      Promise.resolve()
        .then(() => this.afterPublication!(appliedSnapshot))
        .catch(this.onPostPublicationError);
    }
    return result;
  }
}
