// @ts-nocheck
import React from 'react';
import TestRenderer, {act} from 'react-test-renderer';
import {AppContextStore, SharedTaskSnapshot} from '../src/application/AppContext';
import {AppContext} from '../src/application/AppReactContext';
import {Score} from '../src/components/Score';
import {getDataForBarDiagram} from '../src/helpers/statistics';
import {loadAllPhrases} from '../src/db/speechDb';
import {loadAppSettingsFromDb} from '../src/db/settings';

jest.mock('react-native', () => ({
  StyleSheet: {create: (styles: unknown) => styles},
  Text: 'Text',
  View: 'View',
}));
jest.mock('react-native-paper', () => ({Appbar: {Action: 'Action'}}));
jest.mock('../src/components/Toolbar', () => ({__esModule: true, default: ({children}: any) => children}));
jest.mock('../src/components/BarChart', () => ({BarChart: 'BarChart'}));
jest.mock('../src/helpers/screen', () => ({useScreenScale: () => ({
  isLandscape: false,
  sch: (value: number) => value,
  scw: (value: number) => value,
})}));
jest.mock('../src/helpers/statistics', () => ({getDataForBarDiagram: jest.fn()}));
jest.mock('../src/db/speechDb', () => ({
  initSpeechDb: jest.fn(),
  seedSpeechDbIfEmpty: jest.fn(),
  loadAllPhrases: jest.fn(),
  toReverse: jest.fn((item: any) => ({...item, reversed: true})),
}));
jest.mock('../src/db/settings', () => ({loadAppSettingsFromDb: jest.fn()}));

const phrases = [
  {uid: 'one', topic: 'alpha', a: 'first'},
  {uid: 'two', topic: 'beta', a: 'second'},
  {uid: 'three', topic: 'alpha', a: 'third'},
] as any[];

function makeSnapshot(overrides: Partial<SharedTaskSnapshot> = {}): SharedTaskSnapshot {
  return {
    revision: 1,
    commandGeneration: 1,
    reverseMode: false,
    taskList: [{
      name: 'Chosen', selectedTopics: ['alpha'], plannedDayItemCount: 2,
      maxFreshItemCount: 2, itemUids: ['two', 'three'], indf: 1, indr: 0,
    }],
    selectedTaskName: 'Chosen',
    phraseUid: 'one',
    ...overrides,
  };
}

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe('Score AppContext task snapshot', () => {
  let store: AppContextStore;
  let tree: TestRenderer.ReactTestRenderer | undefined;
  const appValue = {taskState: null} as any;

  beforeEach(() => {
    jest.clearAllMocks();
    store = new AppContextStore();
    appValue.taskState = store;
    (loadAllPhrases as jest.Mock).mockResolvedValue(phrases);
    (getDataForBarDiagram as jest.Mock).mockResolvedValue([]);
  });

  afterEach(() => {
    if (tree) act(() => tree?.unmount());
    tree = undefined;
  });

  function mount() {
    tree = TestRenderer.create(
      <AppContext.Provider value={appValue}>
        <Score />
      </AppContext.Provider>,
    );
  }

  test('waits for the first snapshot and uses the selected task topics and forward cursor', async () => {
    mount();
    await flush();
    expect(getDataForBarDiagram).not.toHaveBeenCalled();

    act(() => { store.publishTaskSnapshot(makeSnapshot()); });
    await flush();

    expect(getDataForBarDiagram).toHaveBeenCalledWith(false, expect.objectContaining({uid: 'three'}));
    expect(loadAppSettingsFromDb).toHaveBeenCalledTimes(1);
  });

  test('uses reverse cursor and recalculates from later confirmed snapshots', async () => {
    store.publishTaskSnapshot(makeSnapshot());
    mount();
    await flush();
    expect(getDataForBarDiagram).toHaveBeenLastCalledWith(false, expect.objectContaining({uid: 'three'}));

    act(() => {
      store.publishTaskSnapshot(makeSnapshot({
        revision: 2,
        reverseMode: true,
        taskList: [{
          name: 'Chosen', selectedTopics: ['alpha'], plannedDayItemCount: 2,
          maxFreshItemCount: 2, itemUids: ['one', 'three'], indf: 0, indr: 1,
        }],
      }));
    });
    await flush();

    expect(getDataForBarDiagram).toHaveBeenLastCalledWith(true,
      expect.objectContaining({uid: 'three', reversed: true}));
  });

  test('does not choose a fallback task when selectedTaskName is missing', async () => {
    store.publishTaskSnapshot(makeSnapshot({selectedTaskName: 'Missing'}));
    mount();
    await flush();

    expect(getDataForBarDiagram).not.toHaveBeenCalled();
  });

  test('does not choose a phrase when the selected direction cursor is invalid', async () => {
    store.publishTaskSnapshot(makeSnapshot({
      taskList: [{
        name: 'Chosen', selectedTopics: ['beta'], plannedDayItemCount: 2,
        maxFreshItemCount: 2, itemUids: ['one', 'two'], indf: 8, indr: 1,
      }],
    }));
    mount();
    await flush();

    expect(getDataForBarDiagram).not.toHaveBeenCalled();
  });

  test('unsubscribes from task snapshot changes on unmount', () => {
    const unsubscribeSpy = jest.fn();
    const subscribe = store.subscribeTask.bind(store);
    jest.spyOn(store, 'subscribeTask').mockImplementation(listener => {
      const unsubscribe = subscribe(listener);
      return () => {
        unsubscribe();
        unsubscribeSpy();
      };
    });
    mount();
    act(() => tree?.unmount());
    tree = undefined;
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    // A later publication is harmless and has no Score listener to invoke.
    expect(() => store.publishTaskSnapshot(makeSnapshot())).not.toThrow();
  });
});
