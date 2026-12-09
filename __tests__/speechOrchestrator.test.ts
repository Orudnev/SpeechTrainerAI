jest.mock('../src/speech/asr/AsrService', () => ({
  AsrService: {
    stopSession: jest.fn(async () => undefined),
    prepareEngine: jest.fn(async () => undefined),
    startAudioCapture: jest.fn(async () => undefined),
    startSession: jest.fn(async () => ({engineId: 'vosk-ru', sessionId: 'training-1', sessionRole: 'training'})),
  },
}));
jest.mock('../src/speech/tts/TtsCoordinator', () => ({
  TtsCoordinator: {speakAndWait: jest.fn(async () => undefined)},
}));

import {AsrService} from '../src/speech/asr/AsrService';
import {TtsCoordinator} from '../src/speech/tts/TtsCoordinator';
import {speakAndListen} from '../src/speech/flow/speechOrchestrator';

describe('speakAndListen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (TtsCoordinator.speakAndWait as jest.Mock).mockResolvedValue(undefined);
    (AsrService.startSession as jest.Mock).mockResolvedValue({
      engineId: 'vosk-ru', sessionId: 'training-1', sessionRole: 'training',
    });
  });

  test('uses the supplied current phrase, TTS coordinator, and restarts the Training session', async () => {
    const identity = await speakAndListen('Текущий вопрос', 'vosk-ru');

    expect(AsrService.stopSession).toHaveBeenCalledTimes(1);
    expect(AsrService.prepareEngine).toHaveBeenCalledWith('vosk-ru');
    expect(AsrService.startAudioCapture).toHaveBeenCalledTimes(1);
    expect(TtsCoordinator.speakAndWait).toHaveBeenCalledWith('Текущий вопрос');
    expect(AsrService.startSession).toHaveBeenCalledWith({engineId: 'vosk-ru'});
    expect(identity).toEqual({engineId: 'vosk-ru', sessionId: 'training-1', sessionRole: 'training'});
  });

  test('does not restart Training ASR if the page is cleaned up during TTS', async () => {
    let resolveSpeech!: () => void;
    (TtsCoordinator.speakAndWait as jest.Mock).mockImplementationOnce(() => new Promise<void>(resolve => {
      resolveSpeech = resolve;
    }));
    let trainerActive = true;
    const speaking = speakAndListen('Текущий вопрос', 'vosk-ru', () => !trainerActive);

    await new Promise<void>(resolve => setImmediate(resolve));
    trainerActive = false;
    resolveSpeech();

    await expect(speaking).resolves.toBeNull();
    expect(AsrService.startSession).not.toHaveBeenCalled();
  });
});
