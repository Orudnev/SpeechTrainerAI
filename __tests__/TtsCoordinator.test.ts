jest.mock('../src/speech/tts/TtsService', () => ({
  TtsService: {
    speak: jest.fn(),
    waitFinish: jest.fn(),
    stop: jest.fn(),
  },
}));

import {TtsService} from '../src/speech/tts/TtsService';
import {TtsCoordinator} from '../src/speech/tts/TtsCoordinator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return {promise, resolve};
}

describe('TtsCoordinator', () => {
  test('serializes utterances and pauses/resumes registered command consumers', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    (TtsService.speak as jest.Mock)
      .mockResolvedValueOnce('one')
      .mockResolvedValueOnce('two');
    (TtsService.waitFinish as jest.Mock)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const states: string[] = [];
    const unregister = TtsCoordinator.registerPauseParticipant({
      pause: async () => { states.push('pause'); },
      resume: async () => { states.push('resume'); },
    });

    const one = TtsCoordinator.speakAndWait('first');
    const two = TtsCoordinator.speakAndWait('second');
    await Promise.resolve();
    await Promise.resolve();
    expect(TtsService.speak).toHaveBeenCalledTimes(1);
    expect(TtsService.speak).toHaveBeenNthCalledWith(1, 'first');
    expect(states).toEqual(['pause']);

    first.resolve();
    await one;
    await Promise.resolve();
    await Promise.resolve();
    expect(TtsService.speak).toHaveBeenCalledTimes(2);
    expect(TtsService.speak).toHaveBeenNthCalledWith(2, 'second');
    second.resolve();
    await two;
    unregister();
    expect(states).toEqual(['pause', 'resume', 'pause', 'resume']);
  });

  test('resumes command consumers when TTS rejects', async () => {
    (TtsService.speak as jest.Mock).mockRejectedValueOnce(new Error('tts failed'));
    const resume = jest.fn();
    const unregister = TtsCoordinator.registerPauseParticipant({
      pause: jest.fn().mockResolvedValue(undefined),
      resume: resume.mockResolvedValue(undefined),
    });

    await expect(TtsCoordinator.speakAndWait('bad')).rejects.toThrow('tts failed');
    expect(resume).toHaveBeenCalledTimes(1);
    unregister();
  });
});
