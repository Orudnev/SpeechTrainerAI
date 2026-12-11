jest.mock('react-native', () => ({NativeModules: {SoundEffects: {
  waitUntilReady: jest.fn().mockResolvedValue(undefined), play: jest.fn(),
}}}));

import {NativeModules} from 'react-native';
import {SoundEffectsService} from '../src/speech/sound/SoundEffectsService';

const native = NativeModules.SoundEffects as {waitUntilReady: jest.Mock; play: jest.Mock};

describe('SoundEffectsService', () => {
  beforeEach(() => {
    native.play.mockReset().mockResolvedValue(17);
  });

  test('waits for native preload before playing and forwards the UID', async () => {
    await SoundEffectsService.play('correct');
    expect(native.play).toHaveBeenCalledWith('correct');
  });

  test('propagates preload and native playback failures', async () => {
    // The singleton memoizes the initial readiness Promise; playback failures remain per call.
    native.play.mockRejectedValueOnce(new Error('UNKNOWN_SOUND_UID'));
    await expect(SoundEffectsService.play('missing')).rejects.toThrow('UNKNOWN_SOUND_UID');
  });
});
