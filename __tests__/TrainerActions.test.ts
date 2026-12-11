import {createTrainerActions} from '../src/speech/actions/TrainerActions';

describe('TrainerActions', () => {
  test('reads current question when repeating and uses the speak-and-listen adapter', async () => {
    let question = 'first';
    const repeatQuestion = jest.fn().mockResolvedValue(undefined);
    const actions = createTrainerActions({
      getCurrentQuestion: () => question,
      getTrainingEngineId: () => 'vosk-ru',
      isActive: () => true,
      nextPhrase: async () => {},
      repeatQuestion,
    });
    question = 'latest';
    await actions.repeatLastWord();
    expect(repeatQuestion).toHaveBeenCalledWith('latest', 'vosk-ru', expect.any(Function));
  });

  test('does not start work after deactivation and forwards cancellation to the existing transition', async () => {
    let active = true;
    const nextPhrase = jest.fn(async (isCancelled: () => boolean) => { expect(isCancelled()).toBe(false); });
    const actions = createTrainerActions({
      getCurrentQuestion: () => '',
      getTrainingEngineId: () => 'vosk-ru',
      isActive: () => active,
      nextPhrase,
      repeatQuestion: jest.fn(),
    });
    await actions.nextPhrase();
    active = false;
    await actions.nextPhrase();
    expect(nextPhrase).toHaveBeenCalledTimes(1);
  });

  test('uses the latest next phrase handler through a stable ref-backed adapter', async () => {
    const firstRenderHandler = jest.fn(async () => {});
    const loadedStateHandler = jest.fn(async () => {});
    let currentHandler = firstRenderHandler;
    const actions = createTrainerActions({
      getCurrentQuestion: () => '',
      getTrainingEngineId: () => 'vosk-ru',
      isActive: () => true,
      nextPhrase: isCancelled => currentHandler(isCancelled),
      repeatQuestion: jest.fn(),
    });

    currentHandler = loadedStateHandler;
    await actions.nextPhrase();

    expect(firstRenderHandler).not.toHaveBeenCalled();
    expect(loadedStateHandler).toHaveBeenCalledTimes(1);
  });

  test('plays a sound by UID and waits for the playback service promise', async () => {
    let finish!: () => void;
    const playSound = jest.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const actions = createTrainerActions({
      getCurrentQuestion: () => '', getTrainingEngineId: () => 'vosk-ru', isActive: () => true,
      nextPhrase: async () => {}, repeatQuestion: jest.fn(), playSound,
    });
    let completed = false;
    const pending = actions.playSound('correct').then(() => { completed = true; });
    await Promise.resolve();
    expect(playSound).toHaveBeenCalledWith('correct', expect.any(Function));
    expect(completed).toBe(false);
    finish();
    await pending;
    expect(completed).toBe(true);
  });

  test('does not play a sound when cancelled or inactive and forwards service errors', async () => {
    let active = false;
    const playSound = jest.fn().mockRejectedValue(new Error('native failure'));
    const actions = createTrainerActions({
      getCurrentQuestion: () => '', getTrainingEngineId: () => 'vosk-ru', isActive: () => active,
      nextPhrase: async () => {}, repeatQuestion: jest.fn(), playSound,
    });
    await actions.playSound('correct', () => true);
    await actions.playSound('correct');
    expect(playSound).not.toHaveBeenCalled();
    active = true;
    await expect(actions.playSound('correct')).rejects.toThrow('native failure');
    expect(playSound).toHaveBeenCalledTimes(1);
  });
});
