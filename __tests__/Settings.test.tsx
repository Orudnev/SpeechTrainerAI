import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';
import {Settings} from '../src/components/Settings';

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
const mockSetTrainingReverseMode = jest.fn((_value: boolean) => Promise.resolve());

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
  setTrainingReverseMode: (value: boolean) => mockSetTrainingReverseMode(value),
}));

jest.mock('../src/db/speechDb', () => ({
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
    mockWrites.length = 0;
    mockResolveLoad = undefined;
    Object.assign(mockStore, {
      asrModelType: 'openai',
      fullAccess: true,
      openAiApiKey: 'initial-api-key',
      rowsCloudDataSource: 'https://initial.example/source.json',
      reverseMode: false,
    });
  });

  async function renderAfterLoading(): Promise<void> {
    act(() => {
      renderer = TestRenderer.create(<Settings />);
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
    return renderer.root.findAll(instance => (instance.type as unknown) === 'MockTextInput');
  }

  function inputByValue(value: string) {
    return inputs().find(input => input.props.value === value);
  }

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
    const reverseSwitch = renderer.root.find(instance => (instance.type as unknown) === 'MockSwitch');
    await act(async () => {
      reverseSwitch.props.onValueChange(true);
      await Promise.resolve();
    });
    renderer.update(<Settings />);

    expect(inputs().map(input => input.props.value)).toContain('local-draft');
    expect(inputs().map(input => input.props.value)).toContain('https://loaded.example/source.json');
  });
});
