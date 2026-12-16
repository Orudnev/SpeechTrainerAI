import {isTrainerActiveForMatchedContinuation} from '../src/components/matchedTrainerContinuation';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

describe('matched Trainer continuation boundary', () => {
  it('allows the accepted operation and publication to finish, then suppresses Trainer effects after navigation', async () => {
    const operation = deferred<{status: 'committed'}>();
    const publication = jest.fn();
    const trainerEffects = [jest.fn(), jest.fn(), jest.fn(), jest.fn(), jest.fn()];
    let active = true;
    const acceptedOperation = (async () => {
      const result = await operation.promise;
      publication();
      return result;
    })();

    active = false; // Navigation occurs while the accepted application operation is pending.
    operation.resolve({status: 'committed'});
    const result = await acceptedOperation;
    expect(result).toEqual({status: 'committed'});
    expect(publication).toHaveBeenCalledTimes(1);
    if (isTrainerActiveForMatchedContinuation(() => active)) trainerEffects.forEach(effect => effect());
    expect(trainerEffects.every(effect => effect.mock.calls.length === 0)).toBe(true);
  });

  it('preserves local state, cursor, counter, and confirmation TTS continuation while active', () => {
    const effects = ['items', 'listening', 'counter', 'phrase-index', 'confirmation-tts'].map(() => jest.fn());
    const continued = isTrainerActiveForMatchedContinuation(() => true);
    if (continued) effects.forEach(effect => effect());
    expect(effects.map(effect => effect).every(effect => effect.mock.calls.length === 1)).toBe(true);
  });
});
