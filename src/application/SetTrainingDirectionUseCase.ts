import type {AppContextStore, SharedTaskSnapshot} from './AppContext';
import {resolvePhraseSelection} from './TrainingController';
import type {
  CommandContext,
  TrainingCommandRuntime,
} from './TrainingCommandQueue';

export type SetTrainingDirectionResult =
  | {status: 'changed' | 'unchanged'; snapshot: SharedTaskSnapshot}
  | {status: 'not-ready'}
  | {status: 'persisted-publication-failed'; error: Error};

type DirectionRuntime = Pick<TrainingCommandRuntime, 'run'>;
type EnqueueDirection = (
  snapshot: SharedTaskSnapshot,
  context: CommandContext,
) => void;

export class SetTrainingDirectionUseCase {
  constructor(
    private readonly appContext: AppContextStore,
    private readonly runtime: DirectionRuntime,
    private readonly enqueueDirection: EnqueueDirection,
  ) {}

  execute(reverseMode: boolean): Promise<SetTrainingDirectionResult> {
    return this.runtime.run(
      'set-training-direction',
      (context: CommandContext) => {
        const current = this.appContext.getTaskSnapshot();
        if (!current) {
          return {status: 'not-ready'} as const;
        }

        const selection = resolvePhraseSelection(
          current,
          reverseMode ? 'reverse' : 'forward',
        );
        const published = this.appContext.publishTrainingDirection(
          current.revision,
          reverseMode,
          selection.phraseUid,
        );
        if (!published) {
          return {
            status: 'persisted-publication-failed',
            error: new Error('Task state changed before direction publication'),
          } as const;
        }
        this.enqueueDirection(published, context);
        return {
          status:
            published === current
              ? ('unchanged' as const)
              : ('changed' as const),
          snapshot: published,
        };
      },
      undefined,
      'training',
    );
  }
}
