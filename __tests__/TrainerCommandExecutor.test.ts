jest.mock('../src/speech/flow/speechOrchestrator', () => ({
  speakAndListen: jest.fn().mockResolvedValue(null),
}));

import {speakAndListen} from '../src/speech/flow/speechOrchestrator';
import {createTrainerCommandActions, executeTrainerCommand} from '../src/speech/commands/TrainerCommandExecutor';

describe('TrainerCommandExecutor', () => {
  beforeEach(() => jest.clearAllMocks());

  test('repeat uses the current question and existing speakAndListen flow without advancing', async () => {
    let currentQuestion = 'Текущий вопрос';
    const nextPhrase = jest.fn(async () => { currentQuestion = 'Следующий вопрос'; });
    const actions = createTrainerCommandActions({
      getCurrentQuestion: () => currentQuestion,
      getTrainingEngineId: () => 'vosk-ru',
      isTrainerActive: () => true,
      handleNextPhrase: nextPhrase,
    });

    await executeTrainerCommand('repeat_last_word', actions);

    expect(speakAndListen).toHaveBeenCalledTimes(1);
    expect(speakAndListen).toHaveBeenCalledWith('Текущий вопрос', 'vosk-ru', expect.any(Function));
    expect(currentQuestion).toBe('Текущий вопрос');
    expect(nextPhrase).not.toHaveBeenCalled();
  });

  test('next delegates once to the existing handler and passes a cleanup cancellation check', async () => {
    let trainerActive = true;
    let currentQuestion = 'Текущий вопрос';
    const nextPhrase = jest.fn(async (isCancelled: () => boolean) => {
      if (isCancelled()) return;
      currentQuestion = 'Следующий вопрос';
    });
    const actions = createTrainerCommandActions({
      getCurrentQuestion: () => currentQuestion,
      getTrainingEngineId: () => 'vosk-ru',
      isTrainerActive: () => trainerActive,
      handleNextPhrase: nextPhrase,
    });

    await executeTrainerCommand('next_word', actions);

    expect(nextPhrase).toHaveBeenCalledTimes(1);
    expect(currentQuestion).toBe('Следующий вопрос');
    expect(nextPhrase.mock.calls[0][0]()).toBe(false);

    trainerActive = false;
    await executeTrainerCommand('next_word', actions);
    expect(nextPhrase).toHaveBeenCalledTimes(1);
  });

  test.each(['previous_word', 'pause'] as const)('%s stays without a handler', async commandId => {
    const repeat = jest.fn(async () => {});
    const next = jest.fn(async () => {});
    await executeTrainerCommand(commandId, {repeatLastWord: repeat, nextWord: next});
    expect(repeat).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });
});
