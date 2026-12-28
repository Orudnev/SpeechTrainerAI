import {describe, expect, it, jest} from '@jest/globals';
import {SetPhraseDifficultyUseCase} from '../src/application/SetPhraseDifficultyUseCase';
import {createTrainingCommandRuntime} from '../src/application/TrainingCommandQueue';

const createRuntime = () => createTrainingCommandRuntime(async () => null, () => true);
const input = {phraseUid: 'phrase-a', direction: 'reverse', difficulty: 2} as const;

describe('SetPhraseDifficultyUseCase', () => {
  it.each(['success', 'failure'])('releases the FIFO before durable %s', async outcome => {
    const runtime = createRuntime();
    let commit!: () => void;
    let fail!: (reason: Error) => void;
    const completion = new Promise<void>((resolve, reject) => {
      commit = resolve;
      fail = reject;
    });
    const manager = {setPhraseDifficulty: jest.fn(() => ({sequence: 12, completion}))};
    const useCase = new SetPhraseDifficultyUseCase(manager as any, runtime);
    const settled = jest.fn();
    const pending = useCase.execute(input);
    void pending.then(settled);

    const next = runtime.run('independent', () => {
      expect(manager.setPhraseDifficulty).toHaveBeenCalledWith(
        input, expect.objectContaining({command: 'set-phrase-difficulty'}),
      );
      return 'done';
    });
    await expect(next).resolves.toBe('done');
    expect(settled).not.toHaveBeenCalled();

    if (outcome === 'success') {
      commit();
      await expect(pending).resolves.toEqual({status: 'committed'});
    } else {
      const reason = new Error('SQLite update failed');
      fail(reason);
      const result = await pending;
      expect(result.status).toBe('not-committed');
      if (result.status === 'not-committed') expect(result.reason).toBe(reason);
    }
  });

  it('does not enqueue a write when the requested phrase is no longer current', async () => {
    const manager = {setPhraseDifficulty: jest.fn(() => null)};
    const useCase = new SetPhraseDifficultyUseCase(
      manager as any,
      createRuntime(),
    );

    await expect(useCase.execute({
      phraseUid: 'stale-phrase',
      direction: 'forward',
      difficulty: 1,
    })).resolves.toEqual({
      status: 'not-committed',
      reason: 'phrase-is-not-current-in-the-requested-direction',
    });
  });

  it('reports command errors through the same result contract', async () => {
    const reason = new Error('Admission failed');
    const manager = {setPhraseDifficulty: () => { throw reason; }};
    const useCase = new SetPhraseDifficultyUseCase(manager as any, createRuntime());
    await expect(useCase.execute(input)).resolves.toEqual({status: 'not-committed', reason});
  });
});
