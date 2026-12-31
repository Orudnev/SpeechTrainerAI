import {AsrServiceImpl, AsrSessionIdentity} from '../src/speech/asr/AsrService';
import {AsrResultEvent} from '../src/speech/asr/types';
import {CommandAsrSessionManager} from '../src/speech/commands/CommandAsrSessionManager';
import {CommandExecutor} from '../src/speech/commands/CommandExecutor';
import {TrainerActions} from '../src/speech/actions/TrainerActions';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
};

const identity: AsrSessionIdentity = {engineId: 'vosk-ru', sessionId: 'command-1', sessionRole: 'command'};
const event = (text: string, overrides: Partial<AsrResultEvent> = {}): AsrResultEvent => ({
  ...identity, type: 'partial', text, ...overrides,
});
const flushPromises = async () => { for (let index = 0; index < 10; index += 1) await Promise.resolve(); };

describe('CommandAsrSessionManager', () => {
  test.each([
    ['эхо дальше', 'nextPhrase'],
    ['эхо назад', 'previousPhrase'],
    ['эхо повтор', 'repeatLastWord'],
    ['эхо слово', 'suggestCurrentWord'],
  ])('accepts consecutive %s without waiting for a final', async (phrase, method) => {
    const action = jest.fn().mockResolvedValue(undefined);
    const beginCommandUtterance = jest.fn();
    const service = {
      startSession: jest.fn().mockResolvedValue(identity),
      stopSession: jest.fn(),
      beginCommandUtterance,
    } as unknown as AsrServiceImpl;
    const manager = new CommandAsrSessionManager(service, undefined, undefined,
      new CommandExecutor({[method]: action} as unknown as TrainerActions));
    await manager.activate();
    manager.handleResult(event('эхо'));
    expect(beginCommandUtterance).not.toHaveBeenCalled();
    for (let count = 1; count <= 2; count++) {
      manager.handleResult(event(phrase));
      manager.handleResult(event(phrase));
      await flushPromises();
      expect(action).toHaveBeenCalledTimes(count);
      expect(beginCommandUtterance).toHaveBeenCalledTimes(count);
      expect(beginCommandUtterance).toHaveBeenCalledWith(identity.engineId, identity.sessionId);
    }
    manager.handleResult(event(phrase, {type: 'final'}));
    await flushPromises();
    expect(action).toHaveBeenCalledTimes(3);
    expect(beginCommandUtterance).toHaveBeenCalledTimes(2);
    await manager.deactivate();
  });

  test('starts one Vosk command session and stops that exact role without touching Training', async () => {
    const startSession = jest.fn().mockResolvedValue(identity);
    const stopSession = jest.fn().mockResolvedValue(undefined);
    const pauseSession = jest.fn().mockResolvedValue(undefined);
    const resumeSession = jest.fn().mockResolvedValue(undefined);
    const service = {startSession, stopSession, pauseSession, resumeSession, beginCommandUtterance: jest.fn()} as unknown as AsrServiceImpl;
    const participants: Array<{pause: () => Promise<void>; resume: () => Promise<void>}> = [];
    const unregister = jest.fn();
    const tts = {
      speakAndWait: jest.fn().mockResolvedValue(undefined),
      registerPauseParticipant: jest.fn((participant: (typeof participants)[number]) => {
        participants.push(participant);
        return unregister;
      }),
    } as any;
    const manager = new CommandAsrSessionManager(service, tts);

    await Promise.all([manager.activate(), manager.activate()]);
    expect(startSession).toHaveBeenCalledTimes(1);
    expect(startSession).toHaveBeenCalledWith({engineId: 'vosk-ru', sessionRole: 'command'});
    expect(manager.activeSession).toEqual(identity);

    const info = jest.spyOn(console, 'info').mockImplementation(() => {});
    manager.handleResult(event('эхо пауза', {sessionId: 'stale'}));
    manager.handleResult(event('эхо пауза', {sessionRole: 'training'}));
    manager.handleResult(event('эхо пауза'));
    await flushPromises();
    expect(info).toHaveBeenCalledWith('[CommandAsr] No handler configured for command', 'pause');
    info.mockRestore();
    expect(tts.registerPauseParticipant).toHaveBeenCalledTimes(1);
    await participants[0].pause();
    expect(pauseSession).toHaveBeenCalledWith('vosk-ru', 'command-1', 'command');
    await participants[0].resume();
    expect(resumeSession).toHaveBeenCalledWith('vosk-ru', 'command-1', 'command');

    await manager.deactivate();
    await manager.deactivate();
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(stopSession).toHaveBeenCalledTimes(1);
    expect(stopSession).toHaveBeenCalledWith('vosk-ru', 'command-1', 'command');
    expect(manager.activeSession).toBeNull();
  });

  test('cleanup during asynchronous session creation stops the late session', async () => {
    const starting = deferred<AsrSessionIdentity | null>();
    const startSession = jest.fn(() => starting.promise);
    const stopSession = jest.fn().mockResolvedValue(undefined);
    const service = {startSession, stopSession} as unknown as AsrServiceImpl;
    const manager = new CommandAsrSessionManager(service, {
      speakAndWait: jest.fn().mockResolvedValue(undefined),
      registerPauseParticipant: jest.fn(() => jest.fn()),
    });

    const activation = manager.activate();
    const cleanup = manager.deactivate();
    starting.resolve(identity);
    await Promise.all([activation, cleanup]);

    expect(stopSession).toHaveBeenCalledWith('vosk-ru', 'command-1', 'command');
    expect(manager.activeSession).toBeNull();
  });

  test('a quick deactivate/reactivate does not lose the replacement session', async () => {
    const first = deferred<AsrSessionIdentity | null>();
    const startSession = jest.fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce({...identity, sessionId: 'command-2'});
    const stopSession = jest.fn().mockResolvedValue(undefined);
    const service = {startSession, stopSession} as unknown as AsrServiceImpl;
    const manager = new CommandAsrSessionManager(service, {
      speakAndWait: jest.fn().mockResolvedValue(undefined),
      registerPauseParticipant: jest.fn(() => jest.fn()),
    });

    const initialActivation = manager.activate();
    const deactivation = manager.deactivate();
    const replacementActivation = manager.activate();
    first.resolve(identity);
    await Promise.all([initialActivation, deactivation, replacementActivation]);

    expect(startSession).toHaveBeenCalledTimes(2);
    expect(stopSession).toHaveBeenCalledWith('vosk-ru', 'command-1', 'command');
    expect(manager.activeSession).toEqual({...identity, sessionId: 'command-2'});
    await manager.deactivate();
  });

  test('command startup failure is reported and does not escape into the caller', async () => {
    const reportError = jest.fn();
    const service = {startSession: jest.fn().mockRejectedValue(new Error('prepare failed'))} as unknown as AsrServiceImpl;
    const manager = new CommandAsrSessionManager(service, undefined, reportError);

    await expect(manager.activate()).resolves.toBeUndefined();
    expect(reportError).toHaveBeenCalledWith(expect.objectContaining({message: 'prepare failed'}));
    expect(manager.activeSession).toBeNull();
  });

  test('routes repeat and next through the controller once and ignores unknown phrases and pause', async () => {
    const phraseHistory = ['Текущая фраза'];
    const spoken: string[] = [];
    const actions = {
      repeatLastWord: async () => { spoken.push(phraseHistory[phraseHistory.length - 1]); },
      nextWord: async () => { phraseHistory.push('Следующая фраза'); },
    };
    const service = {
      beginCommandUtterance: jest.fn(),
      startSession: jest.fn().mockResolvedValue(identity),
      stopSession: jest.fn().mockResolvedValue(undefined),
    } as unknown as AsrServiceImpl;
    const manager = new CommandAsrSessionManager(service, undefined, undefined,
      new CommandExecutor({repeatLastWord: actions.repeatLastWord, nextPhrase: actions.nextWord} as unknown as TrainerActions));
    await manager.activate();

    manager.handleResult(event('эхо повтор'));
    manager.handleResult(event('эхо повтор', {type: 'final'}));
    await flushPromises();
    expect(spoken).toEqual(['Текущая фраза']);
    expect(phraseHistory).toEqual(['Текущая фраза']);

    manager.handleResult(event('эхо дальше'));
    manager.handleResult(event('эхо дальше', {type: 'final'}));
    await flushPromises();
    expect(phraseHistory).toEqual(['Текущая фраза', 'Следующая фраза']);

    manager.handleResult(event('эхо предыдущее слово'));
    manager.handleResult(event('эхо пауза'));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(phraseHistory).toEqual(['Текущая фраза', 'Следующая фраза']);
    expect(spoken).toEqual(['Текущая фраза']);
    await manager.deactivate();
  });

  test('handler failure does not wedge command dispatch and cleanup blocks late state changes', async () => {
    const lateAction = deferred<void>();
    const actionStarted = deferred<void>();
    let trainerActive = true;
    let successfulActionCount = 0;
    let failFirstRepeat = true;
    const actions = {
      repeatLastWord: async () => {
        if (failFirstRepeat) {
          failFirstRepeat = false;
          throw new Error('repeat failed');
        }
        actionStarted.resolve();
        await lateAction.promise;
        if (trainerActive) successfulActionCount += 1;
      },
      nextWord: async () => { successfulActionCount += 1; },
    };
    const speakAndWait = jest.fn().mockResolvedValue(undefined);
    const service = {
      beginCommandUtterance: jest.fn(),
      startSession: jest.fn().mockResolvedValue(identity),
      stopSession: jest.fn().mockResolvedValue(undefined),
    } as unknown as AsrServiceImpl;
    const manager = new CommandAsrSessionManager(service, {
      speakAndWait,
      registerPauseParticipant: jest.fn(() => jest.fn()),
    }, undefined, new CommandExecutor({repeatLastWord: actions.repeatLastWord, nextPhrase: actions.nextWord} as unknown as TrainerActions));
    await manager.activate();

    manager.handleResult(event('эхо повтор'));
    await flushPromises();
    expect(speakAndWait).toHaveBeenCalled();

    manager.handleResult(event('эхо повтор'));
    await actionStarted.promise;
    trainerActive = false;
    await manager.deactivate();
    lateAction.resolve();
    await flushPromises();

    expect(successfulActionCount).toBe(0);
    expect(manager.activeSession).toBeNull();
    expect(service.startSession).toHaveBeenCalledTimes(1);
  });
});
