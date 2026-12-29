import React from 'react';
import renderer, {act} from 'react-test-renderer';
import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';
import {Alert, BackHandler} from 'react-native';
import {createTrainingCommandRuntime} from '../src/application/TrainingCommandQueue';
import {saveAppSettingsToDb} from '../src/db/settings';
import App from '../App';
import type {TaskSnapshotRepository} from '../src/application/TaskSnapshotRepository';
import {writeTaskTrainingPersistencePayload} from '../src/db/taskTrainingPersistenceWriter';

let mockRepository: TaskSnapshotRepository;
jest.mock('../src/db/taskTrainingPersistenceWriter', () => ({
  writeTaskTrainingPersistencePayload: jest.fn(),
}));

const createRuntime = () => createTrainingCommandRuntime(async () => ({}), () => true);
let mockRuntime: ReturnType<typeof createRuntime>;
const mockClearPendingTrainingCommands = jest.fn();
const mockLoadTaskSnapshot = jest.fn<(...args: unknown[]) => Promise<{reverseMode: boolean}>>();
const mockReadConfig = jest.fn((reverse: boolean) => ({engineId: reverse ? 'vosk-ru' : 'vosk-en', apiKey: ''}));
const mockSelect = jest.fn<() => Promise<{status: string; phraseUid: string}>>();
const mockRows = jest.fn<() => Promise<{uid: string}[]>>();
const mockWaitReady = jest.fn<() => Promise<void>>();
const mockInitialize = jest.fn<(...args: unknown[]) => Promise<void>>();
let mockCompleteSettingsSave: (() => void) | null = null;
let mockSettingsSaveStarted: (() => void) | null = null;

jest.mock('react-native-paper', () => {
  const ReactModule = require('react');
  const Native = require('react-native');
  const BottomNavigation = ({navigationState, onIndexChange, renderScene}: any) => {
    const route = navigationState.routes[navigationState.index];
    return ReactModule.createElement(Native.View, null,
      ...navigationState.routes.map((item: any, index: number) => ReactModule.createElement(Native.Text, {
        key: item.key, testID: `nav-${item.key}`, onPress: () => onIndexChange(index),
      }, item.title)),
      ReactModule.createElement(Native.Text, {testID: 'active-route'}, route.key),
      renderScene({route, jumpTo: jest.fn()}));
  };
  return {BottomNavigation, Text: Native.Text, Button: Native.Text, MD3DarkTheme: {}, PaperProvider: ({children}: any) => children};
});
jest.mock('../src/components/SpeechTrainerPhrase', () => ({__esModule: true, default: () => null}));
jest.mock('../src/components/Settings', () => ({Settings: (props: any) => require('react').createElement('Settings', props)}));
jest.mock('../src/components/Score', () => ({Score: () => null}));
jest.mock('../src/components/TaskEditor', () => ({TaskEditor: () => null}));
jest.mock('../src/debug/registerDebugApi', () => ({registerDebugApi: jest.fn()}));
jest.mock('../src/speech/asr/AsrService', () => ({
  readAsrConfiguration: (reverse: boolean) => mockReadConfig(reverse),
  AsrService: {initializeSelectedEngine: (...args: unknown[]) => mockInitialize(...args)},
}));
jest.mock('../src/speech/tts/TtsService', () => ({TtsService: {waitReady: () => mockWaitReady()}}));
jest.mock('../src/db/speechDb', () => ({loadAllPhrases: () => mockRows()}));
jest.mock('../src/db/settings', () => ({
  assertActiveTaskTrainingCommandContext: jest.fn(),
  getTaskTrainingFatalState: () => mockRuntime.getFatalState(),
  subscribeTaskTrainingFatalState: (listener: () => void) => mockRuntime.subscribeFatalState(listener),
  enterTaskTrainingFatalState: (reason: unknown) => mockRuntime.enterFatalState(reason),
  clearPendingTrainingCommands: (...args: unknown[]) => mockClearPendingTrainingCommands(...args),
  runTaskTrainingCommand: jest.fn(async (_name: string, execute: (context: any) => unknown) => execute({})),
  saveAppSettingsToDb: jest.fn((beforeRelease?: () => void) => new Promise<void>(resolve => {
    mockSettingsSaveStarted?.();
    mockCompleteSettingsSave = () => {
      beforeRelease?.();
      resolve();
    };
  })),
}));
jest.mock('../src/application/TaskManager', () => ({TaskManager: class {
  constructor(_app: unknown, repository: TaskSnapshotRepository) {
    mockRepository = repository;
  }
  load = (...args: unknown[]) => mockLoadTaskSnapshot(...args);
  getSnapshot = () => ({reverseMode: true});
}}));
jest.mock('../src/application/TrainingController', () => ({TrainingController: class {selectCurrentPhrase = () => mockSelect();}}));
jest.mock('../src/application/ApplyTaskUseCase', () => ({ApplyTaskUseCase: class {}}));
jest.mock('../src/application/MatchedOperationUseCase', () => ({MatchedOperationUseCase: class {}}));
jest.mock('../src/application/SetTrainingDirectionUseCase', () => ({SetTrainingDirectionUseCase: class {}}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

describe('App navigation lifecycle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRuntime = createRuntime();
    mockInitialize.mockResolvedValue(undefined);
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    mockReadConfig.mockImplementation(reverse => ({engineId: reverse ? 'vosk-ru' : 'vosk-en', apiKey: ''}));
    mockSelect.mockResolvedValue({status: 'selected', phraseUid: 'a'});
    mockRows.mockResolvedValue([{uid: 'a'}]);
    mockWaitReady.mockResolvedValue(undefined);
    mockLoadTaskSnapshot.mockResolvedValue({reverseMode: true});
    mockCompleteSettingsSave = null;
    mockSettingsSaveStarted = null;
  });

  afterEach(() => { jest.restoreAllMocks(); });

  async function openChangedSettings() {
    let tree!: renderer.ReactTestRenderer;
    await act(async () => { tree = renderer.create(<App />); });
    await act(async () => { tree.root.findByProps({testID: 'nav-settings'}).props.onPress(); });
    mockReadConfig.mockClear().mockReturnValue({engineId: 'android-ru', apiKey: ''});
    mockInitialize.mockClear();
    const leave = tree.root.findByProps({testID: 'nav-main'}).props.onPress;
    const route = () => tree.root.findByProps({testID: 'active-route'}).props.children;
    return {tree, leave, route};
  }

  it('waits for one confirmed save and ignores extra taps during save and startup', async () => {
    const {tree, leave, route} = await openChangedSettings();
    const initialized = deferred<void>();
    mockInitialize.mockReturnValueOnce(initialized.promise);
    await act(async () => { leave(); leave(); });
    expect(route()).toBe('settings');
    expect(mockReadConfig).not.toHaveBeenCalled();
    await act(async () => { mockCompleteSettingsSave?.(); });
    expect(mockInitialize).toHaveBeenCalledWith(expect.objectContaining({engineId: 'android-ru'}));
    await act(async () => { leave(); initialized.resolve(); });
    expect(saveAppSettingsToDb).toHaveBeenCalledTimes(1);
    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(route()).toBe('main');
    expect(Alert.alert).not.toHaveBeenCalled();
    act(() => tree.unmount());
  });

  it('stays on Settings after a failed save and starts only after a successful manual retry', async () => {
    const {tree, leave, route} = await openChangedSettings();
    const error = new Error('Settings snapshot was not committed');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.mocked(saveAppSettingsToDb).mockRejectedValueOnce(error);
    await act(async () => { leave(); });
    expect(warn).toHaveBeenCalledWith('Failed to save app settings', error);
    expect(Alert.alert).toHaveBeenCalledWith('Settings not saved', expect.stringContaining('retry saving'));
    expect(route()).toBe('settings');
    expect(mockRuntime.getFatalState()).toBeNull();
    expect(mockReadConfig).not.toHaveBeenCalled();
    await act(async () => { leave(); });
    expect(saveAppSettingsToDb).toHaveBeenCalledTimes(2);
    expect(mockInitialize).not.toHaveBeenCalled();
    await act(async () => { mockCompleteSettingsSave?.(); });
    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(route()).toBe('main');
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it('replaces training with the critical screen after a runtime persistence failure', async () => {
    const exit = jest.spyOn(BackHandler, 'exitApp').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const write = jest.mocked(writeTaskTrainingPersistencePayload);
    const pending = deferred<Awaited<ReturnType<typeof write>>>();
    write.mockReturnValueOnce(pending.promise);
    let tree!: renderer.ReactTestRenderer;
    await act(async () => { tree = renderer.create(<App />); });
    expect(tree.root.findByProps({testID: 'active-route'}).props.children).toBe('main');
    await act(async () => {
      const receipt = await mockRuntime.run('difficulty', context =>
        mockRepository.enqueueDifficultyUpdate('a', 'forward', 1, context));
      pending.resolve({status: 'not-committed', reason: 'SQLITE_FULL'});
      await expect(receipt.completion).rejects.toMatchObject({state: {attempts: 1}});
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(mockRuntime.getFatalState()?.reason).toMatchObject({kind: 'not-committed'});
    expect(tree.root.findAllByProps({testID: 'active-route'})).toHaveLength(0);
    expect(tree.root.findAllByProps({children: 'Critical application error'}).length).toBeGreaterThan(0);
    tree.root.findByProps({children: 'Close application'}).props.onPress();
    expect(exit).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  });

  it('keeps the runtime fatal screen for a fatal SQLite save failure', async () => {
    const {tree, leave} = await openChangedSettings();
    const error = Object.assign(new Error('SQLite callback timeout'), {requiresFatalShutdown: true});
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.mocked(saveAppSettingsToDb).mockImplementationOnce(() =>
      mockRuntime.run('save-app-settings', () => { throw error; }));
    await act(async () => { leave(); });
    expect(mockRuntime.getFatalState()?.reason).toBe(error);
    expect(warn).not.toHaveBeenCalledWith('Failed to save app settings', error);
    expect(mockReadConfig).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(tree.root.findAllByProps({children: 'Critical application error'}).length).toBeGreaterThan(0);
    act(() => tree.unmount());
  });

  it('reports startup failure after a confirmed save without a save alert', async () => {
    const {tree, leave} = await openChangedSettings();
    const error = new Error('ASR init failed');
    mockInitialize.mockRejectedValueOnce(error);
    await act(async () => { leave(); });
    await act(async () => { mockCompleteSettingsSave?.(); });
    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(mockRuntime.getFatalState()?.reason).toBe(error);
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(tree.root.findAllByProps({children: 'Critical application error'}).length).toBeGreaterThan(0);
    act(() => tree.unmount());
  });

  it('waits for the confirmed task snapshot before initializing ASR with its direction', async () => {
    const load = deferred<{reverseMode: boolean}>();
    mockLoadTaskSnapshot.mockReturnValue(load.promise);
    let tree: any;
    await act(async () => { tree = renderer.create(<App />); });

    expect(mockLoadTaskSnapshot).toHaveBeenCalledTimes(1);
    expect(mockInitialize).not.toHaveBeenCalled();

    await act(async () => {
      load.resolve({reverseMode: true});
      await load.promise;
    });
    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(mockInitialize).toHaveBeenCalledWith(expect.objectContaining({engineId: 'vosk-ru'}));
    await act(async () => { tree.unmount(); });
  });

  it('keeps navigation and Trainer unmounted until TTS, rows and activation complete', async () => {
    const tts = deferred<void>();
    const rows = deferred<{uid: string}[]>();
    const selected = deferred<{status: string; phraseUid: string}>();
    mockWaitReady.mockReturnValueOnce(tts.promise);
    mockRows.mockReturnValueOnce(rows.promise);
    mockSelect.mockReturnValueOnce(selected.promise);
    let tree: any;
    await act(async () => { tree = renderer.create(<App />); });
    const navigation = () => tree.root.findAllByProps({testID: 'nav-main'});
    expect(navigation()).toHaveLength(0);
    expect(mockRows).not.toHaveBeenCalled();
    await act(async () => { tts.resolve(); });
    expect(navigation()).toHaveLength(0);
    expect(mockSelect).not.toHaveBeenCalled();
    await act(async () => { rows.resolve([{uid: 'a'}]); });
    expect(navigation()).toHaveLength(0);
    await act(async () => { selected.resolve({status: 'selected', phraseUid: 'a'}); });
    expect(navigation().length).toBeGreaterThan(0);
    act(() => tree.unmount());
  });

  it.each(['openai-ru', 'vosk-ru', 'android-ru'])('resumes once with %s after correcting configuration', async engineId => {
    mockReadConfig.mockReturnValueOnce({engineId: 'openai-ru', apiKey: ''});
    let tree: any;
    await act(async () => { tree = renderer.create(<App />); });
    expect(mockInitialize).not.toHaveBeenCalled();
    expect(tree.root.findAllByProps({testID: 'nav-main'})).toHaveLength(0);
    const resume = tree.root.findByType('Settings').props.onContinue;
    const config = {engineId, apiKey: engineId === 'openai-ru' ? 'key' : ''};
    mockReadConfig.mockReturnValue(config);
    await act(async () => { resume(); resume(); });
    expect(mockInitialize).not.toHaveBeenCalled();
    await act(async () => { mockCompleteSettingsSave?.(); });
    expect(mockLoadTaskSnapshot).toHaveBeenCalledTimes(1);
    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(mockInitialize).toHaveBeenCalledWith(config);
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(tree.root.findByProps({testID: 'active-route'}).props.children).toBe('main');
    act(() => tree.unmount());
  });

  it('clears waiting training commands before direct entry into TaskEditor', async () => {
    let tree: any;
    await act(async () => { tree = renderer.create(<App />); });
    await act(async () => { tree.root.findByProps({testID: 'nav-task'}).props.onPress(); });

    expect(mockClearPendingTrainingCommands).toHaveBeenCalledTimes(1);
    expect(tree.root.findByProps({testID: 'active-route'}).props.children).toBe('task');
    await act(async () => { tree.unmount(); });
  });

  it('clears waiting training commands as the settings save command releases before entering TaskEditor', async () => {
    const saveStarted = deferred<void>();
    mockSettingsSaveStarted = () => saveStarted.resolve();
    let tree: any;
    await act(async () => { tree = renderer.create(<App />); });

    await act(async () => { tree.root.findByProps({testID: 'nav-settings'}).props.onPress(); });
    await act(async () => {
      tree.root.findByProps({testID: 'nav-task'}).props.onPress();
      await saveStarted.promise;
    });
    expect(tree.root.findByProps({testID: 'active-route'}).props.children).toBe('settings');
    expect(mockClearPendingTrainingCommands).not.toHaveBeenCalled();

    await act(async () => { mockCompleteSettingsSave?.(); });

    expect(mockClearPendingTrainingCommands).toHaveBeenCalledTimes(1);
    expect(tree.root.findByProps({testID: 'active-route'}).props.children).toBe('task');
    await act(async () => { tree.unmount(); });
  });
});
