import type {CommandContext, TrainingCommandRuntime} from './TrainingCommandQueue';
import {AppContextStore, SharedTaskSnapshot} from './AppContext';
import {ApplyPersistenceUnknownError, PreparedTaskProjection, TaskManager} from './TaskManager';
import type {TrainingController} from './TrainingController';
import {assertActiveTaskTrainingCommandContext, runTaskTrainingCommand} from '../db/settings';

export type ApplyTaskResult =
  | {status: 'applied'; snapshot: SharedTaskSnapshot}
  | {status: 'applied-mirror-publication-failed'; snapshot: SharedTaskSnapshot; error: unknown}
  | {status: 'cancelled'}
  | {status: 'failed'; kind: 'stale' | 'not-committed' | 'unknown' | 'error'; error?: unknown}
  | {status: 'persisted-publication-failed'; snapshot: SharedTaskSnapshot; error: unknown};

type ApplyRuntime = Pick<TrainingCommandRuntime, 'run' | 'assertActiveContext'>;
type ApplyPostPublicationAction = (snapshot: SharedTaskSnapshot) => void | Promise<void>;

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
    private readonly onPostPublicationError: (error: unknown) => void = error => console.warn('Post-Apply action failed', error),
  ) {}

  async execute(projection: PreparedTaskProjection, signal?: AbortSignal): Promise<ApplyTaskResult> {
    let result: ApplyTaskResult;
    try {
      result = await this.runtime.run('apply-task-projection', async (context: CommandContext): Promise<ApplyTaskResult> => {
        if (signal?.aborted) return {status: 'cancelled'};
        const current = this.taskManager.getSnapshot();
        if (!current || current.revision !== projection.baseRevision || current.reverseMode !== projection.reverseMode) {
          return {status: 'failed', kind: 'stale'};
        }

        let commit;
        try {
          commit = await this.taskManager.commitProjection(projection, context);
        } catch (error) {
          if (error instanceof ApplyPersistenceUnknownError) return {status: 'failed', kind: 'unknown', error};
          throw error;
        }
        if (commit.status === 'unknown') return {status: 'failed', kind: 'unknown', error: commit.error};
        if (commit.status === 'not-committed') {
          return signal?.aborted ? {status: 'cancelled'} : {status: 'failed', kind: 'not-committed', error: commit.reason};
        }

        // Cancellation after confirmed persistence cannot suppress publication of B.
        const candidate = commit.snapshot;
        try {
          this.runtime.assertActiveContext(context);
          const phraseSelection = this.trainingController.resolvePhraseSelectionForCurrentDirection(candidate);
          const coordinatedCandidate = {...candidate, phraseUid: phraseSelection.phraseUid};
          const published = this.appContext.publishAppliedSnapshot(coordinatedCandidate);
          try {
            this.taskManager.publishAppliedCompatibilityProjection(published, context);
          } catch (error) {
            return {status: 'applied-mirror-publication-failed', snapshot: published, error};
          }
          return {status: 'applied', snapshot: published};
        } catch (error) {
          // Persistence is confirmed. Keep this distinct; compensation would violate Apply policy.
          return {status: 'persisted-publication-failed', snapshot: candidate, error};
        }
      }, signal);
    } catch (error) {
      if (signal?.aborted) return {status: 'cancelled'};
      return {status: 'failed', kind: 'error', error};
    }

    if ((result.status === 'applied' || result.status === 'applied-mirror-publication-failed') && this.afterPublication) {
      // Queue execution has completed: runtime/speech work cannot hold FIFO or change Apply's result.
      const appliedSnapshot = result.snapshot;
      void Promise.resolve().then(() => this.afterPublication!(appliedSnapshot)).catch(this.onPostPublicationError);
    }
    return result;
  }
}
