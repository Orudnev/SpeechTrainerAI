import type {AsrSessionIdentity} from '../src/speech/asr/AsrService';
import {captureTrainerActivationGuard} from '../src/components/trainerTaskSubscription';
import {runTrainerSpeechStep} from '../src/components/trainerSpeechStep';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

const session: AsrSessionIdentity = {engineId: 'vosk-en', sessionId: 'training-1', sessionRole: 'training'};

describe('Trainer speech step lifecycle', () => {
  it('does not continue an old TTS step after the Trainer is deactivated and reactivated', async () => {
    let active = true;
    let lifecycle = 1;
    const isCurrentActivation = captureTrainerActivationGuard(() => active, () => lifecycle);
    const ttsStarted = deferred<void>();
    const finishTts = deferred<AsrSessionIdentity | null>();
    const speakAndListen = jest.fn(() => {
      ttsStarted.resolve();
      return finishTts.promise;
    });
    const ensureCommandSession = jest.fn(async () => undefined);
    const onSpeaking = jest.fn();
    const onListening = jest.fn();
    const onError = jest.fn();

    const step = runTrainerSpeechStep({
      question: 'question', engineId: 'vosk-en', isCancelled: () => !isCurrentActivation(),
      speakAndListen, ensureCommandSession, onSpeaking, onListening, onError,
      onCommandSessionError: jest.fn(),
    });
    await ttsStarted.promise;

    active = false;
    lifecycle += 1;
    active = true;
    lifecycle += 1;
    finishTts.resolve(session);
    await step;

    expect(speakAndListen).toHaveBeenCalledTimes(1);
    expect(onSpeaking).toHaveBeenCalledTimes(1);
    expect(ensureCommandSession).not.toHaveBeenCalled();
    expect(onListening).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps the active TTS to listening continuation available', async () => {
    const onListening = jest.fn();
    const ensureCommandSession = jest.fn(async () => undefined);
    await runTrainerSpeechStep({
      question: 'question', engineId: 'vosk-en', isCancelled: () => false,
      speakAndListen: async () => session, ensureCommandSession,
      onSpeaking: jest.fn(), onListening, onError: jest.fn(), onCommandSessionError: jest.fn(),
    });

    expect(ensureCommandSession).toHaveBeenCalledWith(session, expect.any(Function));
    expect(onListening).toHaveBeenCalledTimes(1);
    expect(onListening.mock.calls[0][0]).toEqual(expect.any(Number));
  });
});
