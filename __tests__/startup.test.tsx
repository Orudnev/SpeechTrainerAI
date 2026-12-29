import React from 'react';
import {afterEach, beforeEach, expect, it, jest} from '@jest/globals';
import renderer, {act} from 'react-test-renderer';
import {NativeModules} from 'react-native';
import {createTrainingCommandRuntime} from '../src/application/TrainingCommandQueue';
import {useStartup} from '../src/application/useStartup';
import {ASR_STARTUP_TIMEOUT_MS} from '../src/speech/asr/AsrService';
import {TtsService} from '../src/speech/tts/TtsService';
import {loadAllPhrases} from '../src/db/speechDb';
import {getAppSettingValue} from '../src/db/settings';

jest.mock('react-native', () => ({NativeModules: {RnJavaConnector: {
  init: jest.fn(), setCurrentEngine: jest.fn(), prepareModel: jest.fn(),
  loadModelForEngine: jest.fn(), setOpenAiApiKey: jest.fn(),
}}}));
jest.mock('../src/speech/permissions/audioPermission', () => ({
  ensureAudioPermission: () => { throw new Error('Unexpected microphone request'); },
}));
jest.mock('../src/speech/tts/TtsService', () => ({TtsService: {waitReady: jest.fn()}}));
jest.mock('../src/db/speechDb', () => ({loadAllPhrases: jest.fn()}));
jest.mock('../src/db/settings', () => ({
  getAppSettingValue: jest.fn(),
  saveAppSettingsToDb: jest.fn(),
  runTaskTrainingCommand: (name: string, execute: () => void) => mockRuntime.run(name, execute),
  getTaskTrainingFatalState: () => mockRuntime.getFatalState(),
  enterTaskTrainingFatalState: (error: unknown) => mockRuntime.enterFatalState(error),
  subscribeTaskTrainingFatalState: (listener: () => void) => mockRuntime.subscribeFatalState(listener),
}));

const runtime = () => createTrainingCommandRuntime(async () => ({}), () => true);
let mockRuntime: ReturnType<typeof runtime>;
const bridge = NativeModules.RnJavaConnector;
let currentPhraseUid: string | null = 'a';
const manager = {load: jest.fn(), getSnapshot: () => ({reverseMode: false, phraseUid: currentPhraseUid})};
const controller = {selectCurrentPhrase: jest.fn()};
let startup: ReturnType<typeof useStartup>;
let tree: renderer.ReactTestRenderer;
let engine: string;
let key: string;
function Probe() {
  startup = useStartup(manager as any, controller as any);
  return null;
}
async function mount() {
  await act(async () => { tree = renderer.create(<Probe />); });
}
beforeEach(() => {
  jest.useFakeTimers();
  jest.resetAllMocks();
  mockRuntime = runtime();
  engine = 'vosk';
  key = '';
  currentPhraseUid = 'a';
  (getAppSettingValue as any).mockImplementation((name: string) => name === 'asrModelType' ? engine : key);
  bridge.init.mockResolvedValue(true);
  bridge.prepareModel.mockResolvedValue('/model');
  bridge.loadModelForEngine.mockResolvedValue(true);
  bridge.setCurrentEngine.mockResolvedValue(true);
  bridge.setOpenAiApiKey.mockResolvedValue(true);
  jest.mocked(TtsService.waitReady).mockResolvedValue(undefined);
  jest.mocked(loadAllPhrases).mockResolvedValue([{uid: 'a'}] as any);
  controller.selectCurrentPhrase.mockReturnValue({status: 'selected', phraseUid: 'a'});
});
afterEach(() => {
  act(() => tree.unmount());
  jest.useRealTimers();
});

it.each(['vosk', 'android', 'openai'])('prepares only hydrated %s without microphone access', async selected => {
  let finish!: () => void;
  manager.load.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
  await mount();
  expect(getAppSettingValue).not.toHaveBeenCalled();
  expect(bridge.init).not.toHaveBeenCalled();
  engine = selected;
  key = selected === 'openai' ? '  stored  ' : '';
  await act(async () => { finish(); });
  expect(bridge.setCurrentEngine).toHaveBeenCalledWith(selected + '-en');
  expect(bridge.loadModelForEngine).toHaveBeenCalledTimes(selected === 'vosk' ? 1 : 0);
  if (selected === 'openai') expect(bridge.setOpenAiApiKey).toHaveBeenCalledWith('stored');
  else expect(getAppSettingValue).not.toHaveBeenCalledWith('openAiApiKey');
  expect(startup.isReady()).toBe(true);
  expect(jest.getTimerCount()).toBe(0);
});

it('rechecks missing configuration, ignores duplicate submissions and discards stale engine readiness', async () => {
  engine = 'openai';
  key = '  ';
  await mount();
  expect(startup.state.status).toBe('configuration-required');
  await act(async () => { await startup.run('configuration'); });
  expect(bridge.init).not.toHaveBeenCalled();
  let finish!: (ready: boolean) => void;
  bridge.setCurrentEngine.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
  key = 'new';
  await act(async () => { void startup.run('configuration'); void startup.run('configuration'); });
  expect(bridge.init).toHaveBeenCalledTimes(1);
  expect(startup.isReady()).toBe(false);
  engine = 'vosk';
  key = '';
  await act(async () => { finish(true); });
  expect(bridge.setCurrentEngine.mock.calls).toEqual([['openai-en'], ['vosk-en']]);
  expect(manager.load).toHaveBeenCalledTimes(1);
  expect(TtsService.waitReady).toHaveBeenCalledTimes(1);
  expect(startup.isReady()).toBe(true);
});

it.each(['init', 'prepareModel', 'loadModelForEngine', 'setCurrentEngine', 'setOpenAiApiKey'])(
  'blocks late %s completion after timeout', async method => {
    if (method === 'setOpenAiApiKey') { engine = 'openai'; key = 'key'; }
    let finish!: (value: unknown) => void;
    bridge[method].mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await mount();
    await act(async () => { jest.advanceTimersByTime(ASR_STARTUP_TIMEOUT_MS); });
    expect(startup.state.status).toBe('fatal');
    const failure = mockRuntime.getFatalState()?.reason;
    expect(String(failure)).toContain(method + ' timed out');
    await act(async () => { finish(method === 'prepareModel' ? '/model' : true); });
    await act(async () => { await startup.run('configuration'); });
    expect(startup.isReady()).toBe(false);
    expect(TtsService.waitReady).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    await expect(mockRuntime.run('training', () => true)).rejects.toBe(failure);
  });

it.each(['init', 'loadModelForEngine', 'setCurrentEngine'])('treats false from %s as fatal', async method => {
  if (method === 'setCurrentEngine') engine = 'android';
  bridge[method].mockResolvedValueOnce(false);
  await mount();
  expect(startup.state.status).toBe('fatal');
  expect(TtsService.waitReady).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

it.each(['native rejection', 'TTS timeout', 'TTS rejection'])('routes %s into the shared fatal runtime', async message => {
  const failure = new Error(message);
  if (message === 'native rejection') bridge.init.mockRejectedValueOnce(failure);
  else jest.mocked(TtsService.waitReady).mockRejectedValueOnce(failure);
  await mount();
  expect(mockRuntime.getFatalState()?.reason).toBe(failure);
  expect(startup.state.status).toBe('fatal');
  expect(loadAllPhrases).not.toHaveBeenCalled();
});

it('preserves completed phases when settings require a new engine', async () => {
  await mount();
  engine = 'openai';
  await act(async () => { await startup.run('settings'); });
  expect(startup.state.status).toBe('configuration-required');
  expect(startup.isReady()).toBe(false);
  key = 'updated';
  await act(async () => { await startup.run('configuration'); });
  expect(bridge.setOpenAiApiKey).toHaveBeenCalledWith(key);
  expect(bridge.setCurrentEngine).toHaveBeenLastCalledWith('openai-en');
  expect(manager.load).toHaveBeenCalledTimes(1);
  expect(TtsService.waitReady).toHaveBeenCalledTimes(1);
  expect(startup.isReady()).toBe(true);
});

it('does not start recovery or ASR on failed initial hydration', async () => {
  const error = Object.assign(new Error('read failed'), {requiresReconciliation: true});
  manager.load.mockImplementationOnce(() => { throw error; });
  await mount();
  expect(mockRuntime.getFatalState()?.reason).toBe(error);
  expect(bridge.init).not.toHaveBeenCalled();
});

it('accepts an empty task after TTS and phrase loading without selecting a fallback row', async () => {
  controller.selectCurrentPhrase.mockReturnValue({status: 'empty', phraseUid: null});
  await mount();
  expect(TtsService.waitReady).toHaveBeenCalledTimes(1);
  expect(loadAllPhrases).toHaveBeenCalledTimes(1);
  expect(controller.selectCurrentPhrase).toHaveBeenCalledTimes(1);
  expect(startup.state.status).toBe('ready');
  expect(startup.isReady()).toBe(true);
  expect(mockRuntime.getFatalState()).toBeNull();
});

it.each([
  {status: 'no-task', phraseUid: null},
  {status: 'invalid-cursor', phraseUid: null},
  {status: 'conflict', phraseUid: null},
  {status: 'empty', phraseUid: 'a'},
])('rejects invalid activation $status with phraseUid $phraseUid', async result => {
  controller.selectCurrentPhrase.mockReturnValue(result);
  await mount();
  expect(startup.state.status).toBe('fatal');
  expect(startup.isReady()).toBe(false);
  expect(mockRuntime.getFatalState()?.reason).toEqual(new Error(`Startup phrase activation failed: ${result.status}`));
});

it('does not publish ready for a missing phrase', async () => {
  controller.selectCurrentPhrase.mockReturnValue({status: 'selected', phraseUid: 'missing'});
  await mount();
  expect(startup.state.status).toBe('fatal');
});


it('does not reactivate a phrase after a restored no-eligible state during settings refresh', async () => {
  currentPhraseUid = null;
  controller.selectCurrentPhrase.mockReturnValue({status: 'empty', phraseUid: null});
  await mount();

  expect(startup.state.status).toBe('ready');
  expect(controller.selectCurrentPhrase).toHaveBeenCalledTimes(1);

  engine = 'android';
  await act(async () => {
    await startup.run('settings');
  });

  expect(startup.state.status).toBe('ready');
  expect(controller.selectCurrentPhrase).toHaveBeenCalledTimes(1);
  expect(loadAllPhrases).toHaveBeenCalledTimes(2);
  expect(mockRuntime.getFatalState()).toBeNull();
});

it('does not act on late TTS rejection after unmount', async () => {
  let reject!: (error: Error) => void;
  jest.mocked(TtsService.waitReady).mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  await mount();
  act(() => tree.unmount());
  await act(async () => { reject(new Error('late')); });
  expect(mockRuntime.getFatalState()).toBeNull();
  expect(loadAllPhrases).not.toHaveBeenCalled();
});
