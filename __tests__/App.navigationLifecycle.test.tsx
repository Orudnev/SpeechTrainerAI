import React from 'react';
import renderer, {act} from 'react-test-renderer';
import {beforeEach, describe, expect, it, jest} from '@jest/globals';
import App from '../App';

const mockClearPendingTrainingCommands = jest.fn();
const mockLoadTaskSnapshot = jest.fn<(...args: unknown[]) => Promise<{reverseMode: boolean}>>();
const mockReadConfig = jest.fn((reverse: boolean) => ({engineId: reverse ? 'vosk-ru' : 'vosk-en', apiKey: ''}));
const mockSelect = jest.fn<() => Promise<{status: string; phraseUid: string}>>();
const mockRows = jest.fn<() => Promise<{uid: string}[]>>();
const mockWaitReady = jest.fn<() => Promise<void>>();
const mockInitialize = jest.fn();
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
  return {BottomNavigation, Text: Native.Text, MD3DarkTheme: {}, PaperProvider: ({children}: any) => children};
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
  getTaskTrainingFatalState: () => null,
  subscribeTaskTrainingFatalState: () => () => undefined,
  enterTaskTrainingFatalState: (reason: unknown) => { throw reason; },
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
    mockReadConfig.mockImplementation(reverse => ({engineId: reverse ? 'vosk-ru' : 'vosk-en', apiKey: ''}));
    mockSelect.mockResolvedValue({status: 'selected', phraseUid: 'a'});
    mockRows.mockResolvedValue([{uid: 'a'}]);
    mockWaitReady.mockResolvedValue(undefined);
    mockLoadTaskSnapshot.mockResolvedValue({reverseMode: true});
    mockCompleteSettingsSave = null;
    mockSettingsSaveStarted = null;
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
