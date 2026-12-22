import React from 'react';
import renderer, {act} from 'react-test-renderer';
import App from '../App';

const mockClearPendingTrainingCommands = jest.fn();
const mockLoadTaskSnapshot = jest.fn();
const mockInitAllEngines = jest.fn();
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
jest.mock('../src/components/Settings', () => ({Settings: () => null}));
jest.mock('../src/components/Score', () => ({Score: () => null}));
jest.mock('../src/components/TaskEditor', () => ({TaskEditor: () => null}));
jest.mock('../src/debug/registerDebugApi', () => ({registerDebugApi: jest.fn()}));
jest.mock('../src/speech/asr/AsrService', () => ({AsrService: {initAllEngines: (...args: unknown[]) => mockInitAllEngines(...args)}}));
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
}}));
jest.mock('../src/application/TrainingController', () => ({TrainingController: class {}}));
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
    expect(mockInitAllEngines).not.toHaveBeenCalled();

    await act(async () => {
      load.resolve({reverseMode: true});
      await load.promise;
    });
    expect(mockInitAllEngines).toHaveBeenCalledTimes(1);
    expect(mockInitAllEngines).toHaveBeenCalledWith(true);
    await act(async () => { tree.unmount(); });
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
