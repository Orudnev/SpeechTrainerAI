import {CommandExecutor} from '../src/speech/commands/CommandExecutor';
import {CommandRegistry, WAKE_WORD} from '../src/speech/commands/CommandRegistry';
import {TrainerActions} from '../src/speech/actions/TrainerActions';

const actions = {repeatLastWord: jest.fn(), nextPhrase: jest.fn()} as unknown as TrainerActions;

describe('CommandExecutor', () => {
  test('runs the definition and then its success hook sequentially', async () => {
    const order: string[] = [];
    const registry = new CommandRegistry([{
      id: 'next_word', phrases: [`${WAKE_WORD} next`],
      runHandler: async () => { order.push('run'); await Promise.resolve(); order.push('run-done'); },
      onSuccess: async () => { order.push('success'); },
    }]);
    expect(await new CommandExecutor(actions, registry).execute('next_word')).toEqual({status: 'success'});
    expect(order).toEqual(['run', 'run-done', 'success']);
  });

  test('reports unimplemented and cancelled commands without running hooks', async () => {
    const executor = new CommandExecutor(actions);
    expect(await executor.execute('pause')).toEqual({status: 'not_implemented'});
    expect(await executor.execute('next_word', () => true)).toEqual({status: 'cancelled'});
  });

  test('preserves run and terminal-hook error stages', async () => {
    const runError = new Error('run');
    const registry = new CommandRegistry([{
      id: 'next_word', phrases: [`${WAKE_WORD} next`],
      runHandler: async () => { throw runError; },
      onError: async () => { throw new Error('error hook'); },
    }]);
    expect(await new CommandExecutor(actions, registry).execute('next_word')).toMatchObject({status: 'failed', stage: 'onError', handlerError: runError});
  });
});
