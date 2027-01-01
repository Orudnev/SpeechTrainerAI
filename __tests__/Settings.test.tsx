import React from 'react';
import {Alert} from 'react-native';
import {afterEach, beforeEach, describe, expect, jest, test} from '@jest/globals';
import TestRenderer, {act} from 'react-test-renderer';
import {Settings} from '../src/components/Settings';
import {AppContext} from '../src/application/AppReactContext';
import {AppContextStore} from '../src/application/AppContext';

const mockStore: Record<string, any> = {};
const mockWrites: Array<{
  name: string;
  value: unknown;
  resolve: () => void;
  reject: (error: Error) => void;
}> = [];
let mockResolveLoad: (() => void) | undefined;
const mockSetAppSettingValue = jest.fn((name: string, value: unknown) => new Promise<void>((resolve, reject) => {
  mockWrites.push({
    name,
    value,
    resolve: () => {
      mockStore[name] = value;
      resolve();
    },
    reject,
  });
}));
const mockSetTrainingDirection = jest.fn((_value: boolean) => Promise.resolve({status: 'changed'}));
const mockTaskState = new AppContextStore();
const publishSnapshot = (reverseMode: boolean) => mockTaskState.publishTaskSnapshot({
  revision: 1,
  commandGeneration: 1,
  reverseMode,
  taskList: [],
  selectedTaskName: 'task',
  phraseUid: null,
});
const settingsElement = () => <AppContext.Provider value={{
  taskState: mockTaskState,
  setTrainingDirection: {execute: mockSetTrainingDirection},
} as any}>
  <Settings />
</AppContext.Provider>;

jest.mock('../src/db/settings', () => ({
  getAppSettingValue: (name: string) => mockStore[name],
  loadAppSettingsFromDb: jest.fn(() => new Promise<void>(resolve => {
    mockResolveLoad = () => {
      mockStore.openAiApiKey = 'loaded-api-key';
      mockStore.rowsCloudDataSource = 'https://loaded.example/source.json';
      resolve();
    };
  })),
  setAppSettingValue: (...args: [string, unknown]) => mockSetAppSettingValue(...args),
}));

jest.mock('../src/db/speechDb', () => ({
  registerSpeechDbRuntime: jest.fn(),
  initSpeechDb: jest.fn(async () => undefined),
}));

jest.mock('../src/debug/debugCommands', () => ({
  synchCloudToLocal: jest.fn(async () => undefined),
  synchLocalToCloud: jest.fn(async () => undefined),
}));

jest.mock('../src/components/Toolbar', () => {
  const ReactModule = require('react');
  return ({children}: {children?: React.ReactNode}) => ReactModule.createElement(ReactModule.Fragment, null, children);
});

jest.mock('react-native-paper', () => {
  const ReactModule = require('react');
  const host = (name: string) => (props: Record<string, unknown>) => ReactModule.createElement(name, props);
  return {
    Appbar: {Action: host('MockAppbarAction')},
    Button: host('MockButton'),
    Switch: host('MockSwitch'),
    TextInput: host('MockTextInput'),
    SegmentedButtons: host('MockSegmentedButtons'),
  };
});

describe('Settings text input drafts', () => {
  let renderer: TestRenderer.ReactTestRenderer;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSetTrainingDirection.mockReset().mockResolvedValue({status: 'changed'});
    mockWrites.length = 0;
    mockResolveLoad = undefined;
    const {getAppSettingValue} = jest.requireActual<typeof import('../src/db/settings')>('../src/db/settings');
    Object.assign(mockStore, {
      mssIntervalTable: getAppSettingValue('mssIntervalTable'),
      minimumRepeatIntervalMs: getAppSettingValue('minimumRepeatIntervalMs'),
      automaticDifficultyAdjustmentEnabled: getAppSettingValue('automaticDifficultyAdjustmentEnabled'),
      asrModelType: 'openai',
      fullAccess: true,
      openAiApiKey: 'initial-api-key',
      rowsCloudDataSource: 'https://initial.example/source.json',
      reverseMode: false,
    });
    publishSnapshot(false);
  });

  afterEach(() => {
    if (renderer) act(() => renderer.unmount());
  });

  async function renderAfterLoading(): Promise<void> {
    act(() => {
      renderer = TestRenderer.create(settingsElement());
    });
    await Promise.resolve();
    expect(mockResolveLoad).toBeDefined();
    expect(inputs()).toHaveLength(0);
    await act(async () => {
      mockResolveLoad?.();
      await Promise.resolve();
    });
  }

  function inputs() {
    return renderer.root.findAll(instance =>
      (instance.type as unknown) === 'MockTextInput' && instance.props.keyboardType !== 'numeric',
    );
  }

  function findDirectionSwitches() {
    const label = renderer.root.findAllByProps({children: 'reverseMode'})[0];
    return label?.parent?.findAll(instance => (instance.type as unknown) === 'MockSwitch') ?? [];
  }

  function findDirectionSwitch() {
    const switches = findDirectionSwitches();
    expect(switches).toHaveLength(1);
    return switches[0];
  }

  function inputByValue(value: string) {
    return inputs().find(input => input.props.value === value);
  }

  function repeatIntervalInput() {
    return renderer.root.find(instance =>
      (instance.type as unknown) === 'MockTextInput' &&
      instance.props.accessibilityLabel === 'Minimum repeat interval (seconds)',
    );
  }

  test('loads seconds, saves milliseconds and shows one second after reopening', async () => {
    mockStore.minimumRepeatIntervalMs = 60_000;
    await renderAfterLoading();
    expect(repeatIntervalInput().props.value).toBe('60');
    act(() => repeatIntervalInput().props.onChangeText('1'));
    act(() => repeatIntervalInput().props.onBlur());
    expect(mockWrites).toMatchObject([{name: 'minimumRepeatIntervalMs', value: 1000}]);
    await act(async () => { mockWrites[0].resolve(); });
    act(() => renderer.unmount());
    await renderAfterLoading();
    expect(repeatIntervalInput().props.value).toBe('1');
  });

  test('rejects fractional seconds and restores the saved interval in seconds', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    try {
      mockStore.minimumRepeatIntervalMs = 1000;
      await renderAfterLoading();
      act(() => repeatIntervalInput().props.onChangeText('0.5'));
      act(() => repeatIntervalInput().props.onBlur());
      expect(alert).toHaveBeenCalledWith('Invalid interval', 'Enter a positive whole number of seconds.');
      expect(mockWrites).toHaveLength(0);
      expect(repeatIntervalInput().props.value).toBe('1');
    } finally {
      alert.mockRestore();
    }
  });

  test('offers only ASR configuration and continuation without reloading startup settings', async () => {
    const resume = jest.fn();
    act(() => { renderer = TestRenderer.create(<Settings onContinue={resume} />); });
    expect(mockResolveLoad).toBeUndefined();
    expect(inputs()).toHaveLength(1);
    act(() => inputs()[0].props.onChangeText('new-key'));
    expect(mockWrites[0]).toMatchObject({name: 'openAiApiKey', value: 'new-key'});
    const engines = renderer.root.find(instance => (instance.type as unknown) === 'MockSegmentedButtons');
    act(() => engines.props.onValueChange('unknown'));
    expect(mockWrites).toHaveLength(1);
    act(() => engines.props.onValueChange('vosk'));
    await act(async () => { mockWrites.forEach(write => write.resolve()); });
    expect(inputs()).toHaveLength(0);
    const buttons = renderer.root.findAll(instance => (instance.type as unknown) === 'MockButton');
    expect(buttons).toHaveLength(1);
    act(() => { buttons[0].props.onPress(); });
    expect(resume).toHaveBeenCalledTimes(1);
  });

  test('both Cloud Sync actions remain disabled with no handler',async()=>{
    await renderAfterLoading();
    const buttons=renderer.root.findAll(node=>String(node.type)==='MockButton' &&
      String(node.props.children).includes('temporarily unavailable'));
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.props.disabled).toBe(true);
      expect(button.props.onPress).toBeUndefined();
    }
  });

  test('shows each draft immediately while its settings FIFO Promise is pending', async () => {
    await renderAfterLoading();
    const apiKeyInput = inputByValue('loaded-api-key');
    expect(apiKeyInput).toBeDefined();

    act(() => apiKeyInput!.props.onChangeText('typed-key'));

    expect(inputs()[0].props.value).toBe('typed-key');
    expect(mockWrites).toHaveLength(1);
    expect(mockWrites[0]).toMatchObject({name: 'openAiApiKey', value: 'typed-key'});

    const cloudInput = inputByValue('https://loaded.example/source.json');
    act(() => cloudInput!.props.onChangeText('https://typed.example/source.json'));
    expect(inputs().map(input => input.props.value)).toContain('https://typed.example/source.json');
    expect(mockWrites[1]).toMatchObject({name: 'rowsCloudDataSource', value: 'https://typed.example/source.json'});
  });

  test('sends rapid edits in order and earlier completions do not roll back the draft', async () => {
    await renderAfterLoading();
    const apiKeyInput = inputByValue('loaded-api-key')!;

    act(() => {
      apiKeyInput.props.onChangeText('a');
      apiKeyInput.props.onChangeText('ab');
      apiKeyInput.props.onChangeText('abc');
    });
    expect(mockWrites.map(write => write.value)).toEqual(['a', 'ab', 'abc']);
    expect(inputs()[0].props.value).toBe('abc');

    await act(async () => {
      mockWrites[0].resolve();
      await Promise.resolve();
    });
    expect(inputs()[0].props.value).toBe('abc');
  });

  test('keeps the draft visible and handles a rejected setting command', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await renderAfterLoading();
    const cloudInput = inputByValue('https://loaded.example/source.json')!;
    act(() => cloudInput.props.onChangeText('https://draft.example/source.json'));

    await act(async () => {
      mockWrites[0].reject(new Error('queue command failed'));
      await Promise.resolve();
    });

    expect(inputs()[1].props.value).toBe('https://draft.example/source.json');
    expect(warn).toHaveBeenCalledWith('Failed to update cloud source setting', expect.any(Error));
    warn.mockRestore();
  });

  test('syncs drafts after initial load and leaves them unchanged on rerender or settingsVersion updates', async () => {
    await renderAfterLoading();
    expect(inputs().map(input => input.props.value)).toEqual([
      'loaded-api-key',
      'https://loaded.example/source.json',
    ]);

    const apiKeyInput = inputByValue('loaded-api-key')!;
    act(() => apiKeyInput.props.onChangeText('local-draft'));
    const reverseSwitch = findDirectionSwitch();
    await act(async () => {
      reverseSwitch.props.onValueChange(true);
      await Promise.resolve();
    });
    renderer.update(settingsElement());

    expect(inputs().map(input => input.props.value)).toContain('local-draft');
    expect(inputs().map(input => input.props.value)).toContain('https://loaded.example/source.json');
  });

  test('switches direction through the use case and reflects only its confirmed setting', async () => {
    await renderAfterLoading();
    mockStore.reverseMode = true;
    expect(findDirectionSwitch().props.value).toBe(false);
    mockSetTrainingDirection.mockImplementation(async (value: boolean) => {
      publishSnapshot(value);
      return {status: 'changed'};
    });
    const directionSwitch = findDirectionSwitch();
    expect(directionSwitch.props.value).toBe(false);
    await act(async () => {
      directionSwitch.props.onValueChange(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockSetTrainingDirection).toHaveBeenCalledWith(true);
    expect(findDirectionSwitch().props.value).toBe(true);
  });

  test('keeps the confirmed direction visible when its persistence command fails', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await renderAfterLoading();
    mockSetTrainingDirection.mockRejectedValueOnce(new Error('write failed'));
    const directionSwitch = findDirectionSwitch();
    await act(async () => {
      directionSwitch.props.onValueChange(true);
      await Promise.resolve();
    });
    expect(mockStore.reverseMode).toBe(false);
    expect(findDirectionSwitch().props.value).toBe(false);
    expect(warn).toHaveBeenCalledWith('Failed to persist training direction', expect.any(Error));
    warn.mockRestore();
  });

  test('does not render a direction switch before the first task snapshot, then follows its publication', async () => {
    const emptyTaskState = new AppContextStore();
    act(() => {
      renderer = TestRenderer.create(<AppContext.Provider value={{
        taskState: emptyTaskState,
        setTrainingDirection: {execute: mockSetTrainingDirection},
      } as any}><Settings /></AppContext.Provider>);
    });
    await Promise.resolve();
    expect(findDirectionSwitches()).toHaveLength(0);
    await act(async () => {
      mockResolveLoad?.();
      await Promise.resolve();
    });
    expect(findDirectionSwitches()).toHaveLength(0);
    act(() => {
      emptyTaskState.publishTaskSnapshot({
        revision: 1, commandGeneration: 1, taskList: [], selectedTaskName: 'task', reverseMode: true,
      });
    });
    expect(findDirectionSwitch().props.value).toBe(true);
  });

  test('follows direction snapshots published by another component', async () => {
    await renderAfterLoading();
    expect(findDirectionSwitch().props.value).toBe(false);
    act(() => {
      publishSnapshot(true);
    });
    expect(findDirectionSwitch().props.value).toBe(true);
  });

  test('unsubscribes from task snapshots on unmount', async () => {
    const originalSubscribe = mockTaskState.subscribeTask.bind(mockTaskState);
    const unsubscribe = jest.fn();
    const subscribe = jest.spyOn(mockTaskState, 'subscribeTask').mockImplementation((listener: (snapshot: any) => void) => {
      const actualUnsubscribe = originalSubscribe(listener);
      return () => {
        actualUnsubscribe();
        unsubscribe();
      };
    });
    await renderAfterLoading();
    act(() => renderer.unmount());
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
