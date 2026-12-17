import {runMatchedTrainerContinuation} from '../src/components/matchedTrainerContinuation';
import {captureTrainerActivationGuard} from '../src/components/trainerTaskSubscription';

type Result = {status: 'committed'};

describe('matched Trainer continuation boundary', () => {
  it('waits for accepted operation and publication, then suppresses Trainer effects after navigation', async () => {
    let resolveOperation!: (result: Result) => void;
    const publication = jest.fn();
    const execute = jest.fn(() => new Promise<Result>(resolve => {
      resolveOperation = result => {
        publication();
        resolve(result);
      };
    }));
    const trainerEffects = [jest.fn(), jest.fn(), jest.fn(), jest.fn(), jest.fn()];
    let active = true;

    const handling = runMatchedTrainerContinuation(
      execute,
      result => result.status === 'committed',
      () => active,
      async () => { trainerEffects.forEach(effect => effect()); },
    );
    expect(execute).toHaveBeenCalledTimes(1);

    active = false; // Navigation happens while matched persistence is pending.
    resolveOperation({status: 'committed'});
    await expect(handling).resolves.toEqual({status: 'committed'});

    expect(publication).toHaveBeenCalledTimes(1);
    expect(trainerEffects.every(effect => effect.mock.calls.length === 0)).toBe(true);
  });

  it('runs the existing Trainer continuation when Trainer remains active', async () => {
    const trainerEffects = [jest.fn(), jest.fn(), jest.fn(), jest.fn(), jest.fn()];
    const result = await runMatchedTrainerContinuation(
      async () => ({status: 'committed' as const}),
      value => value.status === 'committed',
      () => true,
      async () => { trainerEffects.forEach(effect => effect()); },
    );

    expect(result).toEqual({status: 'committed'});
    expect(trainerEffects.every(effect => effect.mock.calls.length === 1)).toBe(true);
  });

  it('suppresses a previous activation continuation after a quick navigate away and back', async () => {
    let active = true;
    let lifecycle = 8;
    const isCurrentActivation = captureTrainerActivationGuard(() => active, () => lifecycle);
    let resolveOperation!: (result: Result) => void;
    let markExecuteStarted!: () => void;
    const executeStarted = new Promise<void>(resolve => { markExecuteStarted = resolve; });
    const operationFinished = new Promise<Result>(resolve => { resolveOperation = resolve; });
    const execute = jest.fn(() => {
      markExecuteStarted();
      return operationFinished;
    });
    const isCommitted = jest.fn((result: Result) => result.status === 'committed');
    const continuation = jest.fn();

    // Begin the matched operation under activation 8 and wait until execute is blocked on its deferred promise.
    const handling = runMatchedTrainerContinuation(
      execute,
      isCommitted,
      isCurrentActivation,
      continuation,
    );
    await executeStarted;
    expect(execute).toHaveBeenCalledTimes(1);

    // The matched operation remains pending across navigation away and reactivation.
    active = false;
    lifecycle += 1;
    active = true;
    lifecycle += 1;
    expect(isCurrentActivation()).toBe(false);

    // Resolve the old activation's operation only after activation 10 is active.
    resolveOperation({status: 'committed'});
    const result = await handling;

    expect(result).toEqual({status: 'committed'});
    expect(isCommitted).toHaveBeenCalledWith({status: 'committed'});
    expect(active).toBe(true);
    expect(continuation).not.toHaveBeenCalled();
  });

  it('runs a committed continuation once when operation starts and finishes in the same activation', async () => {
    let active = true;
    let lifecycle = 21;
    const isCurrentActivation = captureTrainerActivationGuard(() => active, () => lifecycle);
    const continuation = jest.fn();
    const result = await runMatchedTrainerContinuation(
      async () => ({status: 'committed' as const}),
      value => value.status === 'committed',
      isCurrentActivation,
      continuation,
    );

    expect(result).toEqual({status: 'committed'});
    expect(continuation).toHaveBeenCalledTimes(1);
    expect(active).toBe(true);
    expect(lifecycle).toBe(21);
  });
});
