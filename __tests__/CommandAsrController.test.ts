import {AsrResultEvent} from '../src/speech/asr/types';
import {CommandAsrController} from '../src/speech/commands/CommandAsrController';

const event = (text: string, type: 'partial' | 'final' = 'partial', overrides: Partial<AsrResultEvent> = {}): AsrResultEvent => ({
  engineId: 'vosk-ru', sessionId: 'session-1', sessionRole: 'command', type, text, ...overrides,
});
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
};
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

describe('CommandAsrController', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('moves through wake, execution, post-actions and back; duplicate events execute once', async () => {
    const execute = jest.fn().mockResolvedValue(undefined);
    const speak = jest.fn().mockResolvedValue(undefined);
    const controller = new CommandAsrController({executeCommand: execute, speakAndWait: speak});
    controller.start('vosk-ru', 'session-1');
    expect(controller.state).toBe('WAITING_WAKE_WORD');
    controller.handleResult(event('слушай'));
    expect(controller.state).toBe('RECOGNIZING_COMMAND');
    controller.handleResult(event('слушай повтори последнее слово'));
    controller.handleResult(event('слушай повтори последнее слово', 'final'));
    expect(controller.state).toBe('EXECUTING_COMMAND');
    await flush();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(controller.state).toBe('WAITING_WAKE_WORD');
    expect(speak).not.toHaveBeenCalled();
  });

  test('does not accumulate hypotheses or authorize command after wake disappears', async () => {
    const execute = jest.fn().mockResolvedValue(undefined);
    const controller = new CommandAsrController({executeCommand: execute, speakAndWait: jest.fn().mockResolvedValue(undefined)});
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай'));
    controller.handleResult(event('повтори последнее слово'));
    expect(execute).not.toHaveBeenCalled();
    expect(controller.state).toBe('RECOGNIZING_COMMAND');
  });

  test.each(['повтори последнее слово слушай', 'пожалуйста слушай'])('does not start timeout for misplaced wake word: %s', phrase => {
    const controller = new CommandAsrController({executeCommand: jest.fn(), speakAndWait: jest.fn(), timeoutMs: 10});
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event(phrase));
    jest.advanceTimersByTime(20);
    expect(controller.state).toBe('WAITING_WAKE_WORD');
  });

  test('starts timeout for a leading but incomplete wake hypothesis and executes a complete first hypothesis immediately', async () => {
    const tts = jest.fn().mockResolvedValue(undefined);
    const execute = jest.fn().mockResolvedValue(undefined);
    const controller = new CommandAsrController({executeCommand: execute, speakAndWait: tts, timeoutMs: 10});
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай пожалуйста'));
    expect(controller.state).toBe('RECOGNIZING_COMMAND');
    controller.stop();
    controller.start('vosk-ru', 'session-2');
    controller.handleResult(event('слушай повтори последнее слово', 'partial', {sessionId: 'session-2'}));
    expect(execute).toHaveBeenCalledTimes(1);
    await flush();
    expect(controller.state).toBe('WAITING_WAKE_WORD');
  });

  test('requires wake word in each complete hypothesis throughout partial and final updates', async () => {
    const execute = jest.fn().mockResolvedValue(undefined);
    const controller = new CommandAsrController({executeCommand: execute, speakAndWait: jest.fn().mockResolvedValue(undefined)});
    controller.start('vosk-ru', 'session-1');
    for (const text of ['слушай', 'повтори', 'повтори последнее', 'повтори последнее слово']) {
      controller.handleResult(event(text));
    }
    controller.handleResult(event('повтори последнее слово', 'final'));
    expect(execute).not.toHaveBeenCalled();

    controller.start('vosk-ru', 'session-2');
    for (const text of ['слушай', 'слушай повтори', 'слушай повтори последнее']) {
      controller.handleResult(event(text, 'partial', {sessionId: 'session-2'}));
    }
    controller.handleResult(event('слушай повтори последнее слово', 'partial', {sessionId: 'session-2'}));
    controller.handleResult(event('слушай повтори последнее слово', 'final', {sessionId: 'session-2'}));
    expect(execute).toHaveBeenCalledTimes(1);
  });

  test('timeout starts once after wake, partials do not extend it, then waits for TTS', async () => {
    const tts = deferred<void>();
    const speak = jest.fn(() => tts.promise);
    const controller = new CommandAsrController({executeCommand: jest.fn(), speakAndWait: speak, timeoutMs: 5000});
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай'));
    jest.advanceTimersByTime(4000);
    controller.handleResult(event('слушай повтори'));
    jest.advanceTimersByTime(1000);
    await flush();
    expect(speak).toHaveBeenCalledWith('Я слушаю. Какую команду выполнить?');
    expect(controller.state).toBe('POST_ACTIONS');
    tts.resolve();
    await flush();
    expect(controller.state).toBe('WAITING_WAKE_WORD');
  });

  test('suspension freezes command timeout and ignores results until resumed', async () => {
    const tts = deferred<void>();
    const execute = jest.fn().mockResolvedValue(undefined);
    const controller = new CommandAsrController({
      executeCommand: execute,
      speakAndWait: () => tts.promise,
      timeoutMs: 5000,
    });
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай'));
    jest.advanceTimersByTime(2000);
    controller.suspend();
    jest.advanceTimersByTime(10000);
    controller.handleResult(event('слушай пауза'));
    expect(execute).not.toHaveBeenCalled();
    expect(controller.state).toBe('RECOGNIZING_COMMAND');

    controller.resume();
    jest.advanceTimersByTime(2999);
    expect(controller.state).toBe('RECOGNIZING_COMMAND');
    jest.advanceTimersByTime(1);
    expect(controller.state).toBe('POST_ACTIONS');
    expect(tts.promise).toBeDefined();
    tts.resolve();
    await flush();
    expect(controller.state).toBe('WAITING_WAKE_WORD');
  });

  test('cancels timeout on match and ignores results while executing or in TTS', async () => {
    const execution = deferred<void>();
    const tts = deferred<void>();
    const execute = jest.fn(() => execution.promise);
    const speak = jest.fn(() => tts.promise);
    const controller = new CommandAsrController({executeCommand: execute, speakAndWait: speak, timeoutMs: 10});
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай'));
    controller.handleResult(event('слушай пауза'));
    controller.handleResult(event('слушай пауза'));
    jest.advanceTimersByTime(20);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(speak).not.toHaveBeenCalled();
    execution.resolve();
    await flush();
    expect(controller.state).toBe('WAITING_WAKE_WORD');
  });

  test('execution error speaks feedback and returns after TTS; TTS errors do not wedge state', async () => {
    const controller = new CommandAsrController({
      executeCommand: jest.fn().mockRejectedValue(new Error('failed')),
      speakAndWait: jest.fn().mockRejectedValue(new Error('tts failed')),
    });
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай пауза'));
    await flush();
    expect(controller.state).toBe('WAITING_WAKE_WORD');
  });

  test('stop cancels timeout, execution and TTS continuations; restart rejects stale session events', async () => {
    const execution = deferred<void>();
    const execute = jest.fn(() => execution.promise);
    const controller = new CommandAsrController({executeCommand: execute, speakAndWait: jest.fn().mockResolvedValue(undefined), timeoutMs: 10});
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай'));
    controller.stop();
    jest.advanceTimersByTime(20);
    expect(controller.state).toBe('RECOGNIZING_COMMAND');
    controller.start('vosk-ru', 'session-2');
    controller.handleResult(event('слушай пауза'));
    expect(execute).not.toHaveBeenCalled();
    controller.handleResult(event('слушай пауза', 'partial', {sessionId: 'session-2'}));
    expect(execute).toHaveBeenCalledTimes(1);
    controller.stop();
    execution.resolve();
    await flush();
    expect(controller.state).toBe('EXECUTING_COMMAND');
  });

  test('ignores training and foreign session events', () => {
    const execute = jest.fn();
    const controller = new CommandAsrController({executeCommand: execute, speakAndWait: jest.fn()});
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай пауза', 'partial', {sessionRole: 'training'}));
    controller.handleResult(event('слушай пауза', 'partial', {sessionId: 'other'}));
    controller.handleResult(event('слушай пауза', 'partial', {engineId: 'vosk-en'}));
    expect(execute).not.toHaveBeenCalled();
  });

  test('stop during TTS prevents a late return callback from changing the stopped cycle', async () => {
    const tts = deferred<void>();
    const controller = new CommandAsrController({executeCommand: jest.fn(), speakAndWait: () => tts.promise, timeoutMs: 1});
    controller.start('vosk-ru', 'session-1');
    controller.handleResult(event('слушай'));
    jest.advanceTimersByTime(1);
    await flush();
    expect(controller.state).toBe('POST_ACTIONS');
    controller.stop();
    tts.resolve();
    await flush();
    expect(controller.state).toBe('POST_ACTIONS');
  });
});
