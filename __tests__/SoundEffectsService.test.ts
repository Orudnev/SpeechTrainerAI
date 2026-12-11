jest.mock('react-native', () => ({NativeModules: {SoundEffects: {
  waitUntilReady: jest.fn().mockResolvedValue(undefined), play: jest.fn().mockResolvedValue(17),
}}}));
jest.mock('../src/speech/flow/speechOrchestrator', () => ({speakAndListen: jest.fn()}));

import {createSoundEffectsService} from '../src/speech/sound/SoundEffectsService';
import {createTrainerActions} from '../src/speech/actions/TrainerActions';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

describe('SoundEffectsService', () => {
  test('waits for preload before playing and forwards the UID', async () => {
    const native = {waitUntilReady: jest.fn().mockResolvedValue(undefined), play: jest.fn().mockResolvedValue(17)};
    const service = createSoundEffectsService(native);
    await service.play('correct');
    expect(native.waitUntilReady).toHaveBeenCalledTimes(1);
    expect(native.play).toHaveBeenCalledWith('correct');
  });

  test('propagates preload failure without calling native play', async () => {
    const native = {waitUntilReady: jest.fn().mockRejectedValue(new Error('preload failed')), play: jest.fn()};
    const service = createSoundEffectsService(native);
    await expect(service.play('correct')).rejects.toThrow('preload failed');
    expect(native.play).not.toHaveBeenCalled();
  });

  test('propagates native playback failure after successful preload', async () => {
    const native = {waitUntilReady: jest.fn().mockResolvedValue(undefined), play: jest.fn().mockRejectedValue(new Error('native play failed'))};
    const service = createSoundEffectsService(native);
    await expect(service.play('correct')).rejects.toThrow('native play failed');
    expect(native.play).toHaveBeenCalledWith('correct');
  });

  test('does not call native play when cancellation happens while preload is pending', async () => {
    const loading = deferred<void>();
    const native = {waitUntilReady: jest.fn(() => loading.promise), play: jest.fn().mockResolvedValue(17)};
    const service = createSoundEffectsService(native);
    const actions = createTrainerActions({
      getCurrentQuestion: () => '', getTrainingEngineId: () => 'vosk-ru', isActive: () => true,
      nextPhrase: async () => {}, repeatQuestion: jest.fn(),
      playSound: (uid, isCancelled) => service.play(uid, isCancelled),
    });
    let cancelled = false;
    const playback = actions.playSound('correct', () => cancelled);

    expect(native.play).not.toHaveBeenCalled();
    cancelled = true;
    loading.resolve(undefined);
    await playback;

    expect(native.play).not.toHaveBeenCalled();
  });
});
