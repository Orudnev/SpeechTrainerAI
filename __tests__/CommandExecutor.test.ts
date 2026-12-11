import {TrainerActions} from '../src/speech/actions/TrainerActions';
import {CommandExecutor} from '../src/speech/commands/CommandExecutor';
import {CommandDefinition, CommandRegistry, WAKE_WORD} from '../src/speech/commands/CommandRegistry';

const actions = {repeatLastWord: jest.fn(), nextPhrase: jest.fn()} as unknown as TrainerActions;

function makeRegistry(definition: Omit<CommandDefinition, 'id' | 'phrases'>): CommandRegistry {
  return new CommandRegistry([{id: 'next_word', phrases: [`${WAKE_WORD} next`], ...definition}]);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

describe('CommandExecutor', () => {
  test('runs the definition and then its success hook sequentially', async () => {
    const order: string[] = [];
    const onSuccess = jest.fn(async () => { order.push('success'); });
    const registry = makeRegistry({
      runHandler: async () => { order.push('run'); await Promise.resolve(); order.push('run-done'); },
      onSuccess,
    });

    await expect(new CommandExecutor(actions, registry).execute('next_word')).resolves.toEqual({status: 'success'});
    expect(order).toEqual(['run', 'run-done', 'success']);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  test('returns not_implemented without running hooks and checks cancellation before runHandler', async () => {
    const runHandler = jest.fn(async () => {});
    const onSuccess = jest.fn(async () => {});
    const executor = new CommandExecutor(actions, makeRegistry({runHandler, onSuccess}));

    await expect(executor.execute('pause')).resolves.toEqual({status: 'not_implemented'});
    await expect(executor.execute('next_word', () => true)).resolves.toEqual({status: 'cancelled'});
    expect(runHandler).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  test.each([
    {
      label: 'synchronous throw',
      runHandler: (): Promise<void> => { throw new Error('sync run failure'); },
      message: 'sync run failure',
    },
    {
      label: 'rejected promise',
      runHandler: () => Promise.reject(new Error('async run failure')),
      message: 'async run failure',
    },
  ])('classifies runHandler $label when terminal hooks are absent', async ({runHandler, message}) => {
    const executor = new CommandExecutor(actions, makeRegistry({runHandler}));

    const result = await executor.execute('next_word');

    expect(result).toMatchObject({status: 'failed', stage: 'runHandler', error: expect.objectContaining({message})});
  });

  test('returns success when onSuccess is not configured', async () => {
    const runHandler = jest.fn(async () => {});
    await expect(new CommandExecutor(actions, makeRegistry({runHandler})).execute('next_word'))
      .resolves.toEqual({status: 'success'});
    expect(runHandler).toHaveBeenCalledTimes(1);
  });

  test('passes runHandler error to onError once; successful onError does not turn command into success', async () => {
    const runError = new Error('run failed');
    const order: string[] = [];
    const onError = jest.fn(async () => { order.push('error'); });
    const onSuccess = jest.fn(async () => { order.push('success'); });
    const executor = new CommandExecutor(actions, makeRegistry({
      runHandler: async () => { order.push('run'); throw runError; },
      onError,
      onSuccess,
    }));

    const result = await executor.execute('next_word');

    expect(result).toEqual({status: 'failed', stage: 'runHandler', error: runError});
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({commandId: 'next_word'}), runError);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(order).toEqual(['run', 'error']);
  });

  test('reports onSuccess failure separately and does not invoke onError or repeat a terminal hook', async () => {
    const successError = new Error('success hook failed');
    const runHandler = jest.fn(async () => {});
    const onSuccess = jest.fn(async () => { throw successError; });
    const onError = jest.fn(async () => {});
    const executor = new CommandExecutor(actions, makeRegistry({runHandler, onSuccess, onError}));

    const result = await executor.execute('next_word');

    expect(result).toEqual({status: 'failed', stage: 'onSuccess', error: successError});
    expect(runHandler).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  test('returns cancelled when cancellation occurs while runHandler is pending and skips terminal hooks', async () => {
    const handler = deferred();
    let cancelled = false;
    const onSuccess = jest.fn(async () => {});
    const onError = jest.fn(async () => {});
    const runHandler = jest.fn(async () => handler.promise);
    const executor = new CommandExecutor(actions, makeRegistry({runHandler, onSuccess, onError}));

    const execution = executor.execute('next_word', () => cancelled);
    expect(runHandler).toHaveBeenCalledTimes(1);
    cancelled = true;
    handler.resolve();

    await expect(execution).resolves.toEqual({status: 'cancelled'});
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  test('detects cancellation while onSuccess is pending and does not invoke another terminal hook', async () => {
    const successHook = deferred();
    let cancelled = false;
    const order: string[] = [];
    const runHandler = jest.fn(async () => { order.push('run'); });
    const onSuccess = jest.fn(async () => { order.push('success-start'); await successHook.promise; order.push('success-end'); });
    const onError = jest.fn(async () => { order.push('error'); });
    const executor = new CommandExecutor(actions, makeRegistry({runHandler, onSuccess, onError}));

    const execution = executor.execute('next_word', () => cancelled);
    await Promise.resolve();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    cancelled = true;
    successHook.resolve();

    await expect(execution).resolves.toEqual({status: 'cancelled'});
    expect(order).toEqual(['run', 'success-start', 'success-end']);
    expect(onError).not.toHaveBeenCalled();
  });

  test('detects cancellation while onError is pending and preserves the original error for the hook', async () => {
    const runError = new Error('run failed');
    const errorHook = deferred();
    let cancelled = false;
    const order: string[] = [];
    const onError = jest.fn(async (_context, error: unknown) => {
      order.push('error-start');
      expect(error).toBe(runError);
      await errorHook.promise;
      order.push('error-end');
    });
    const onSuccess = jest.fn(async () => { order.push('success'); });
    const executor = new CommandExecutor(actions, makeRegistry({
      runHandler: async () => { throw runError; },
      onError,
      onSuccess,
    }));

    const execution = executor.execute('next_word', () => cancelled);
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
    cancelled = true;
    errorHook.resolve();

    await expect(execution).resolves.toEqual({status: 'cancelled'});
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(order).toEqual(['error-start', 'error-end']);
  });

  test('reports onError hook failure and retains the original run error', async () => {
    const runError = new Error('run');
    const errorHookError = new Error('error hook');
    const onError = jest.fn(async () => { throw errorHookError; });
    const onSuccess = jest.fn(async () => {});
    const result = await new CommandExecutor(actions, makeRegistry({
      runHandler: async () => { throw runError; },
      onError,
      onSuccess,
    })).execute('next_word');

    expect(result).toEqual({status: 'failed', stage: 'onError', error: errorHookError, handlerError: runError});
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
  });
});
