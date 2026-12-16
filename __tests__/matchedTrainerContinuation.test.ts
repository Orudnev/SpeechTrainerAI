import {runMatchedTrainerContinuation} from '../src/components/matchedTrainerContinuation';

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
});
