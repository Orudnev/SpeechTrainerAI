import {afterEach, expect, jest, test} from '@jest/globals';
import {DeviceEventEmitter} from 'react-native';
import {AsrService, type AsrSessionIdentity} from '../src/speech/asr/AsrService';
import {CommandAsrSessionManager} from '../src/speech/commands/CommandAsrSessionManager';
import {
  fireSpeechResultEvent, registerDebugCommandSessionControls, startCommandSession, stopCommandSession,
} from '../src/debug/debugSpeech';

const command: AsrSessionIdentity = {engineId: 'vosk-ru', sessionRole: 'command', sessionId: 'c1'};
const training: AsrSessionIdentity = {engineId: 'vosk-en', sessionRole: 'training', sessionId: 't1'};

function setup() {
  let finish!: (session: AsrSessionIdentity | null) => void;
  const pending = new Promise<AsrSessionIdentity | null>(resolve => { finish = resolve; });
  const start = jest.spyOn(AsrService, 'startSession').mockReturnValue(pending);
  jest.spyOn(AsrService, 'stopSession').mockResolvedValue(undefined);
  jest.spyOn(AsrService, 'getActiveSessionIdentity').mockImplementation(role => role === 'command' ? command : training);
  const active = jest.spyOn(AsrService, 'isActiveSession').mockReturnValue(true);
  const emit = jest.spyOn(DeviceEventEmitter, 'emit').mockImplementation(() => {});
  const manager = new CommandAsrSessionManager(AsrService, {
    speakAndWait: async () => {}, registerPauseParticipant: () => () => {},
  });
  const unregister = registerDebugCommandSessionControls({
    activate: () => manager.activate(),
    deactivate: () => manager.deactivate(),
    getActiveSession: () => manager.activeSession,
  });
  return {start, finish, active, emit, unregister, manager};
}

afterEach(() => {
  jest.restoreAllMocks();
});

test('waits for the controller even when ASR already reports an active command session', async () => {
  const {start, finish, emit, unregister, manager} = setup();
  const activation = manager.activate();
  const event = fireSpeechResultEvent('эхо повтор', 'command');
  expect(emit).not.toHaveBeenCalled();
  finish(command);
  await Promise.all([activation, event]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenCalledWith('SpeechResult', JSON.stringify({
    ...command, type: 'partial', text: 'эхо повтор', isError: false,
  }));
  unregister();
});

test('auto-starts once, reuses the ready controller and stops it', async () => {
  const {start, finish, emit, unregister, manager} = setup();
  const first = fireSpeechResultEvent('эхо повтор', 'command');
  expect(start).toHaveBeenCalledTimes(1);
  finish(command);
  await first;
  await fireSpeechResultEvent('эхо повтор', 'command');
  expect(start).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenCalledTimes(2);
  await stopCommandSession();
  expect(manager.activeSession).toBeNull();
  unregister();
});

test('stop cancels a pending synthetic command', async () => {
  const {finish, emit, unregister} = setup();
  const event = fireSpeechResultEvent('эхо повтор', 'command');
  const stop = stopCommandSession();
  finish(command);
  await Promise.all([event, stop]);
  expect(emit).not.toHaveBeenCalled();
  unregister();
});

test('an old request cannot deliver to a replacement trainer after unmount', async () => {
  const {finish, emit, unregister} = setup();
  const event = fireSpeechResultEvent('эхо повтор', 'command');
  unregister();
  const cleanup = registerDebugCommandSessionControls({
    activate: async () => {}, deactivate: async () => {}, getActiveSession: () => command,
  });
  finish(command);
  await event;
  expect(emit).not.toHaveBeenCalled();
  cleanup();
});

test('rejects a manager identity no longer active in ASR', async () => {
  const {active, finish, emit, unregister} = setup();
  active.mockReturnValue(false);
  finish(command);
  await expect(startCommandSession()).resolves.toBeNull();
  await fireSpeechResultEvent('эхо повтор', 'command');
  expect(emit).not.toHaveBeenCalled();
  unregister();
});

test('training remains synchronous and never starts command ASR', async () => {
  const {start, emit, unregister} = setup();
  const result = fireSpeechResultEvent('расстаться');
  expect(emit).toHaveBeenCalledWith('SpeechResult', JSON.stringify({
    ...training, type: 'partial', text: 'расстаться', isError: false,
  }));
  expect(start).not.toHaveBeenCalled();
  await result;
  unregister();
});
