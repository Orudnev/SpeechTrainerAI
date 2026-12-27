import {describe, expect, it, jest} from '@jest/globals';
import {SetPhraseDifficultyUseCase} from '../src/application/SetPhraseDifficultyUseCase';
import type {CommandContext} from '../src/application/TrainingCommandQueue';

const context = {commandId: 7, generation: 3, command: 'set-phrase-difficulty'} as CommandContext;

describe('SetPhraseDifficultyUseCase', () => {
  it('runs in the application FIFO and waits for durable persistence', async () => {
    let commit!: () => void;
    const completion = new Promise<void>(resolve => { commit = resolve; });
    const manager = {
      setPhraseDifficulty: jest.fn(() => ({sequence: 12, completion})),
    };
    const run = jest.fn(async (_name: string, execute: (ctx: CommandContext) => unknown) =>
      await execute(context),
    );
    const useCase = new SetPhraseDifficultyUseCase(manager as any, {run} as any);

    const pending = useCase.execute({
      phraseUid: 'phrase-a',
      direction: 'reverse',
      difficulty: 2,
    });

    expect(run).toHaveBeenCalledWith(
      'set-phrase-difficulty',
      expect.any(Function),
      undefined,
      'application',
    );
    expect(manager.setPhraseDifficulty).toHaveBeenCalledWith({
      phraseUid: 'phrase-a',
      direction: 'reverse',
      difficulty: 2,
    }, context);

    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    commit();
    await expect(pending).resolves.toEqual({status: 'committed'});
  });

  it('does not enqueue a write when the requested phrase is no longer current', async () => {
    const manager = {setPhraseDifficulty: jest.fn(() => null)};
    const useCase = new SetPhraseDifficultyUseCase(
      manager as any,
      {run: async (_name: string, execute: (ctx: CommandContext) => unknown) => execute(context)} as any,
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

  it('reports a confirmed persistence failure without acknowledging the override', async () => {
    const error = new Error('SQLite update failed');
    const manager = {setPhraseDifficulty: jest.fn(() => ({
      sequence: 13,
      completion: Promise.reject(error),
    }))};
    const useCase = new SetPhraseDifficultyUseCase(
      manager as any,
      {run: async (_name: string, execute: (ctx: CommandContext) => unknown) => execute(context)} as any,
    );

    await expect(useCase.execute({
      phraseUid: 'phrase-a',
      direction: 'forward',
      difficulty: 3,
    })).resolves.toEqual({status: 'not-committed', reason: error});
  });
});
