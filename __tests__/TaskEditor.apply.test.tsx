import React from 'react';
import {Text, View} from 'react-native';
import renderer, {act} from 'react-test-renderer';
import {AppContext} from '../src/application/AppReactContext';
import {AppContextStore} from '../src/application/AppContext';
import {ApplyTaskUseCase} from '../src/application/ApplyTaskUseCase';
import {SetTrainingDirectionUseCase} from '../src/application/SetTrainingDirectionUseCase';
import {TrainingController} from '../src/application/TrainingController';
import {TaskEditor} from '../src/components/TaskEditor';
import {LearnTask} from '../src/helpers/getNextItemUid';

const mockInitialTask: LearnTask = {name: 'Default Task', selectedTopics: ['topic-a'], plannedDayItemCount: 4,
  maxFreshItemCount: 2, itemUids: ['phrase-1'], indf: 2, indr: 3};
const mockPhrases = [{uid: 'phrase-1', topic: 'topic-a', q: 'question', a: 'answer'}];
let mockPhraseRows = mockPhrases;
function directionalPhrases() {
  const now = Date.now();
  return [
    {uid: 'forward-only', topic: 'topic-a', q: 'forward question', a: 'forward answer', cntf: 1, correctf: 0,
      intf: 300_000, tsf: now - 600_000, cntr: 1, correctr: 0, intr: 300_000, tsr: now},
    {uid: 'reverse-only', topic: 'topic-a', q: 'reverse question', a: 'reverse answer', cntf: 1, correctf: 0,
      intf: 300_000, tsf: now, cntr: 1, correctr: 0, intr: 300_000, tsr: now - 600_000},
  ];
}

jest.mock('react-native-paper', () => {
  const ReactModule = require('react');
  const Native = require('react-native');
  const Button = ({children, onPress, disabled}: any) => ReactModule.createElement(Native.Text,
    {testID: `button-${String(children)}`, onPress, disabled}, children);
  const Chip = ({children, onPress, selected}: any) => ReactModule.createElement(Native.Text,
    {testID: `chip-${String(children)}`, onPress, accessibilityState: {selected}}, children);
  const TextInput = ({label, value, onChangeText}: any) => ReactModule.createElement(Native.Text,
    {testID: `input-${label}`, value, onChangeText}, label);
  return {Appbar: {Action: () => null}, Button, Chip, DataTable: Native.View, TextInput};
});
jest.mock('react-native-element-dropdown', () => ({Dropdown: () => null}));
jest.mock('../src/components/Toolbar', () => ({__esModule: true, default: ({children}: any) => children}));
jest.mock('../src/db/settings', () => ({
  commitTaskSettingsProjection: jest.fn(async () => undefined),
  getAppSettingValue: jest.fn((key: string) => {
    if (key === 'taskList') return [{...mockInitialTask, selectedTopics: [...mockInitialTask.selectedTopics], itemUids: [...mockInitialTask.itemUids]}];
    if (key === 'selectedTaskName') return 'Default Task';
    if (key === 'reverseMode') return false;
    return undefined;
  }),
  loadAppSettingsFromDb: jest.fn(async () => undefined),
  publishTaskList: jest.fn(),
  publishTaskSettings: jest.fn(),
  runTaskTrainingCommand: jest.fn(async (_name: string, execute: (context: any) => unknown) => execute({commandId: 1, generation: 1, command: 'test'})),
  saveTaskSettingsProjectionToDb: jest.fn(async () => ({status: 'committed'})),
  SettingsSnapshotOutcomeUnknownError: class extends Error {},
}));
jest.mock('../src/db/speechDb', () => ({
  MSS: jest.fn(() => 0),
  initSpeechDb: jest.fn(async () => undefined),
  loadAllPhrases: jest.fn(async () => mockPhraseRows),
  openSpeechDb: jest.fn(async () => ({executeSql: jest.fn(async () => [{rows: {
    length: 2, item: (index: number) => ({topic: index === 0 ? 'topic-a' : 'topic-b'}),
  }}])})),
}));

function makeTree(
  applyResult?: 'applied' | 'cancelled' | 'stale' | 'not-committed' | 'unknown' | 'error' | 'persisted-publication-failed',
  existingStore?: AppContextStore,
) {
  const store = existingStore ?? new AppContextStore();
  if (!existingStore) store.publishTaskSnapshot({taskList: [mockInitialTask], selectedTaskName: 'Default Task', phraseUid: 'phrase-1', reverseMode: false, revision: 1, commandGeneration: 1});
  const projection = {baseRevision: 1, taskName: 'Default Task', selectedTopics: ['topic-a'], plannedDayItemCount: 5,
    maxFreshItemCount: 2, itemUids: ['phrase-1']};
  const manager = {
    getSnapshot: () => store.getTaskSnapshot(),
    prepareProjection: jest.fn(() => {
      const reverseMode = store.getTaskSnapshot()?.reverseMode ?? false;
      const directional = mockPhraseRows.some(item => item.uid === 'forward-only' || item.uid === 'reverse-only');
      return {...projection, itemUids: directional ? [reverseMode ? 'reverse-only' : 'forward-only'] : projection.itemUids,
        reverseMode, baseRevision: store.getTaskSnapshot()?.revision ?? 1};
    }),
    commitProjection: jest.fn(async (preparedProjection: any) => {
      if (applyResult === 'unknown') return {status: 'unknown', error: new Error('unknown')};
      if (applyResult === 'not-committed') return {status: 'not-committed', reason: 'rollback'};
      const tasks = [{...mockInitialTask, plannedDayItemCount: 5, itemUids: [...preparedProjection.itemUids], indf: 0, indr: 0}];
      const candidateStore = new AppContextStore();
      const candidate = candidateStore.publishTaskSnapshot({taskList: tasks, selectedTaskName: 'Default Task', phraseUid: null,
        reverseMode: store.getTaskSnapshot()?.reverseMode ?? false,
        revision: (store.getTaskSnapshot()?.revision ?? 1) + 1, commandGeneration: (store.getTaskSnapshot()?.commandGeneration ?? 1) + 1});
      return {status: 'committed', value: candidate.taskList[0], snapshot: candidate};
    }),
  } as any;
  const runtime = {run: async (_name: string, execute: (context: any) => unknown) => execute({commandId: 1, generation: 2, command: 'apply'}),
    assertActiveContext: () => undefined};
  const trainingController = new TrainingController(manager, store, runtime);
  const useCase = new ApplyTaskUseCase(manager, store, trainingController, runtime);
  jest.spyOn(useCase, 'execute');
  if (applyResult === 'cancelled') jest.spyOn(useCase, 'execute').mockResolvedValue({status: 'cancelled'});
  if (applyResult === 'stale') manager.getSnapshot = () => ({...store.getTaskSnapshot(), revision: 2});
  if (applyResult === 'error') jest.spyOn(useCase, 'execute').mockResolvedValue({status: 'failed', kind: 'error', error: new Error('storage unavailable')});
  if (applyResult === 'persisted-publication-failed') jest.spyOn(useCase, 'execute').mockResolvedValue({status: 'persisted-publication-failed', snapshot: store.getTaskSnapshot()!, error: new Error('publish failed')});
  return {store, manager, trainingController, useCase};
}

async function renderReady(result?: Parameters<typeof makeTree>[0], existingStore?: AppContextStore) {
  const {store, manager, trainingController, useCase} = makeTree(result, existingStore);
  let tree!: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<AppContext.Provider value={{currPage: 'task', setCurrPage: jest.fn(), taskState: store, taskManager: manager, applyTask: useCase, trainingController, matchedOperation: {} as any, setTrainingDirection: {} as any}}>
      <TaskEditor />
    </AppContext.Provider>);
    await new Promise<void>(resolve => setImmediate(resolve));
  });
  return {tree, store, manager, useCase};
}

async function dirtyAndApply(tree: renderer.ReactTestRenderer) {
  await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
  const apply = tree.root.findByProps({testID: 'button-Apply'});
  expect(apply.props.disabled).toBe(false);
  await act(async () => { await apply.props.onPress(); });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return {promise, resolve};
}

async function waitForSignal(signal: Promise<void>) {
  await act(async () => { await signal; });
}

function directionUseCase(store: AppContextStore) {
  return new SetTrainingDirectionUseCase(store,
    {run: async (_name, execute) => execute({commandId: 99, generation: 99, command: 'test-direction'} as any)},
    async () => undefined);
}

describe('TaskEditor Apply migration', () => {
  beforeEach(() => { jest.clearAllMocks(); mockPhraseRows = mockPhrases; });

  it('uses ApplyTaskUseCase, publishes the returned snapshot once, refreshes preview and clears dirty state', async () => {
    const {tree, store, manager, useCase} = await renderReady('applied');
    const notifications: number[] = [];
    store.subscribeTask(snapshot => notifications.push(snapshot.revision));
    await dirtyAndApply(tree);
    expect(manager.prepareProjection).toHaveBeenCalledWith(expect.objectContaining({draft: expect.objectContaining({taskName: 'Default Task'})}));
    expect((useCase as any).execute).toHaveBeenCalledTimes(1);
    expect(require('../src/db/settings').commitTaskSettingsProjection).not.toHaveBeenCalled();
    expect(notifications).toEqual([2]);
    expect(store.getTaskSnapshot()?.taskList[0].indf).toBe(0);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    expect(tree.root.findAllByProps({children: 'phrase-1'}).length).toBeGreaterThan(0);
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    await act(async () => { await tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect(manager.prepareProjection.mock.results.map(result => result.value.baseRevision)).toEqual([1, 2]);
    expect(store.getTaskSnapshot()?.revision).toBe(3);
    expect(notifications).toEqual([2, 3]);
    await act(async () => { tree.unmount(); });
  });

  it.each([
    [false, true, 'forward-only', 'reverse-only'],
    [true, false, 'reverse-only', 'forward-only'],
  ])('refreshes an open %s TaskEditor preview when confirmed direction changes to %s and preserves its draft', async (
    initialReverse, nextReverse, initialUid, nextUid,
  ) => {
    mockPhraseRows = directionalPhrases();
    const store = new AppContextStore();
    store.publishTaskSnapshot({taskList: [{...mockInitialTask, itemUids: ['forward-only', 'reverse-only']}],
      selectedTaskName: 'Default Task', phraseUid: initialReverse ? 'reverse-only' : 'forward-only',
      reverseMode: initialReverse, revision: 1, commandGeneration: 1});
    const {tree} = await renderReady(undefined, store);

    expect(tree.root.findAllByProps({children: initialUid}).length).toBeGreaterThan(0);
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-b'}).props.onPress(); });
    expect(tree.root.findByProps({testID: 'chip-topic-b'}).props.accessibilityState.selected).toBe(true);

    await act(async () => { await directionUseCase(store).execute(nextReverse); });

    expect(tree.root.findAllByProps({children: nextUid}).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({children: initialUid})).toHaveLength(0);
    expect(tree.root.findByProps({testID: 'chip-topic-b'}).props.accessibilityState.selected).toBe(true);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(false);
    await act(async () => { await tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect((tree.root.findByProps({testID: 'button-Apply'}).props as any).disabled).toBe(true);
    expect(tree.root.findAllByProps({children: nextUid}).length).toBeGreaterThan(0);
    expect(store.getTaskSnapshot()?.reverseMode).toBe(nextReverse);
    await act(async () => { tree.unmount(); });
  });

  it.each([
    ['cancelled', ''], ['not-committed', 'Task changes were not saved'], ['unknown', 'save result is unknown'],
    ['stale', 'Task state changed'], ['error', 'storage unavailable'],
    ['persisted-publication-failed', 'were saved, but the app could not publish'],
  ] as const)('preserves dirty preview for %s', async (status, expectedMessage) => {
    const {tree, store} = await renderReady(status);
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    await act(async () => { await tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    const isPublicationFailure = status === 'persisted-publication-failed';
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(isPublicationFailure);
    if (isPublicationFailure) {
      expect(tree.root.findByProps({testID: 'chip-topic-a'}).props.accessibilityState.selected).toBe(false);
    }
    expect(store.getTaskSnapshot()?.revision).toBe(1);
    if (expectedMessage) expect(JSON.stringify(tree.toJSON())).toContain(expectedMessage);
    await act(async () => { tree.unmount(); });
  });

  it('blocks an old draft from applying after a matched state publication', async () => {
    const {tree, store, useCase} = await renderReady();
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    await act(async () => {
      store.publishTaskSnapshot({taskList: [{...mockInitialTask, indf: 3}], selectedTaskName: 'Default Task',
        phraseUid: 'phrase-1', revision: 2, commandGeneration: 2});
    });
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain('Reload before applying it');
    await act(async () => { await tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect((useCase as any).execute).not.toHaveBeenCalled();
    await act(async () => { tree.unmount(); });
  });

  it('keeps a draft stale when the confirmed revision changes during initial loading, then recovers on Reload', async () => {
    const loading = deferred<typeof mockPhrases>();
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const loadPhrases = require('../src/db/speechDb').loadAllPhrases as jest.Mock;
    loadPhrases.mockImplementationOnce(() => { signalStarted(); return loading.promise; });
    const {tree, store, useCase} = await renderReady();
    await waitForSignal(started);
    await act(async () => {
      store.publishTaskSnapshot({taskList: [{...mockInitialTask, indf: 3}], selectedTaskName: 'Default Task',
        phraseUid: 'phrase-1', revision: 2, commandGeneration: 2});
      loading.resolve(mockPhrases);
      await Promise.resolve();
    });
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    expect(JSON.stringify(tree.toJSON())).toContain('Reload before applying it');
    await act(async () => { await tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect((useCase as any).execute).not.toHaveBeenCalled();

    await act(async () => { await tree.root.findByProps({testID: 'button-Reload'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(false);
    await act(async () => { tree.unmount(); });
  });

  it('keeps a Reload draft stale when the revision changes in flight, then allows Apply after a clean Reload', async () => {
    const {tree, store, useCase} = await renderReady();
    const loadPhrases = require('../src/db/speechDb').loadAllPhrases as jest.Mock;
    const loading = deferred<typeof mockPhrases>();
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    loadPhrases.mockImplementationOnce(() => { signalStarted(); return loading.promise; });
    let reload!: () => Promise<void>;
    await act(async () => {
      reload = tree.root.findByProps({testID: 'button-Reload'}).props.onPress;
      void reload();
      await started;
    });
    await act(async () => {
      store.publishTaskSnapshot({taskList: [{...mockInitialTask, indf: 4}], selectedTaskName: 'Default Task',
        phraseUid: 'phrase-1', revision: 2, commandGeneration: 2});
      loading.resolve(mockPhrases);
      await Promise.resolve();
    });
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    await act(async () => { await tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect((useCase as any).execute).not.toHaveBeenCalled();

    await act(async () => { await tree.root.findByProps({testID: 'button-Reload'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(false);
    await act(async () => { await tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect((useCase as any).execute).toHaveBeenCalledTimes(1);
    await act(async () => { tree.unmount(); });
  });

  it('keeps the publication-failure lock through edits, Reload and editor remount', async () => {
    const first = await renderReady('persisted-publication-failed');
    await act(async () => { first.tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    await act(async () => { await first.tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect((first.useCase as any).execute).toHaveBeenCalledTimes(1);
    expect(first.tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);

    await act(async () => { await first.tree.root.findByProps({testID: 'button-Reload'}).props.onPress(); });
    expect(first.tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    expect((first.useCase as any).execute).toHaveBeenCalledTimes(1);
    await act(async () => { first.tree.unmount(); });

    const remounted = await renderReady(undefined, first.store);
    expect(remounted.tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    await act(async () => { remounted.tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    expect(remounted.tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    await act(async () => { await remounted.tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect((remounted.useCase as any).execute).not.toHaveBeenCalled();
    expect(remounted.store.getTaskSnapshot()?.revision).toBe(1);
    await act(async () => { remounted.tree.unmount(); });
  });

  it('keeps Save As and Reload on their existing settings path', async () => {
    const {tree, useCase} = await renderReady();
    const settings = require('../src/db/settings');
    await act(async () => { tree.root.findByProps({testID: 'button-Save as'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Second Task'); });
    await act(async () => { await tree.root.findByProps({testID: 'button-OK'}).props.onPress(); });
    expect(settings.saveTaskSettingsProjectionToDb).toHaveBeenCalledTimes(1);
    const [savedTasks, selectedTaskName] = settings.saveTaskSettingsProjectionToDb.mock.calls[0];
    expect(selectedTaskName).toBe('Second Task');
    expect(savedTasks[1]).toMatchObject({name: 'Second Task', itemUids: ['phrase-1'], indf: 0, indr: 0});
    expect(settings.publishTaskSettings).toHaveBeenCalledTimes(1);
    expect(settings.saveTaskSettingsProjectionToDb.mock.invocationCallOrder[0])
      .toBeLessThan(settings.publishTaskSettings.mock.invocationCallOrder[0]);
    expect((useCase as any).execute).not.toHaveBeenCalled();

    await act(async () => { await tree.root.findByProps({testID: 'button-Reload'}).props.onPress(); });
    expect(require('../src/db/settings').loadAppSettingsFromDb).toHaveBeenCalledTimes(2);
    expect((useCase as any).execute).not.toHaveBeenCalled();
    await act(async () => { tree.unmount(); });
  });

  it('calculates Save As inside the admitted command using a direction change that ran first', async () => {
    mockPhraseRows = directionalPhrases();
    const store = new AppContextStore();
    store.publishTaskSnapshot({taskList: [mockInitialTask], selectedTaskName: 'Default Task', phraseUid: 'forward-only',
      reverseMode: false, revision: 1, commandGeneration: 1});
    const {tree} = await renderReady(undefined, store);
    const settings = require('../src/db/settings');
    const commandContext = {commandId: 100, generation: 100, command: 'task-editor-save-as'};
    let executeSave!: () => Promise<unknown>;
    settings.runTaskTrainingCommand.mockImplementationOnce((_name: string, execute: (context: any) => unknown) =>
      new Promise<unknown>((resolve, reject) => {
        executeSave = () => Promise.resolve(execute(commandContext)).then(value => { resolve(value); return value; }, error => {
          reject(error);
          throw error;
        });
      }));

    await act(async () => { tree.root.findByProps({testID: 'button-Save as'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Second Task'); });
    await act(async () => { tree.root.findByProps({testID: 'button-OK'}).props.onPress(); });
    expect(settings.saveTaskSettingsProjectionToDb).not.toHaveBeenCalled();

    await act(async () => { await directionUseCase(store).execute(true); });
    await act(async () => { await executeSave(); });

    const [savedTasks, selectedTaskName] = settings.saveTaskSettingsProjectionToDb.mock.calls[0];
    expect(savedTasks.find((task: LearnTask) => task.name === 'Second Task'))
      .toMatchObject({itemUids: ['reverse-only'], indf: 0, indr: 0});
    expect(selectedTaskName).toBe('Second Task');
    expect(settings.publishTaskSettings).toHaveBeenCalledTimes(1);
    await act(async () => { tree.unmount(); });
  });

  it('persists the old-direction Save As projection before a subsequent direction change', async () => {
    mockPhraseRows = directionalPhrases();
    const store = new AppContextStore();
    store.publishTaskSnapshot({taskList: [mockInitialTask], selectedTaskName: 'Default Task', phraseUid: 'forward-only',
      reverseMode: false, revision: 1, commandGeneration: 1});
    const {tree} = await renderReady(undefined, store);
    const settings = require('../src/db/settings');
    const commandContext = {commandId: 101, generation: 101, command: 'task-editor-save-as'};
    let executeSave!: () => Promise<unknown>;
    settings.runTaskTrainingCommand.mockImplementationOnce((_name: string, execute: (context: any) => unknown) =>
      new Promise<unknown>((resolve, reject) => {
        executeSave = () => Promise.resolve(execute(commandContext)).then(value => { resolve(value); return value; }, error => {
          reject(error);
          throw error;
        });
      }));

    await act(async () => { tree.root.findByProps({testID: 'button-Save as'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Second Task'); });
    await act(async () => { tree.root.findByProps({testID: 'button-OK'}).props.onPress(); });
    await act(async () => { await executeSave(); });
    const [savedTasks, selectedTaskName] = settings.saveTaskSettingsProjectionToDb.mock.calls[0];
    const savedTask = savedTasks.find((task: LearnTask) => task.name === 'Second Task');
    expect(savedTask).toMatchObject({itemUids: ['forward-only'], indf: 0, indr: 0});
    expect(selectedTaskName).toBe('Second Task');

    await act(async () => { await directionUseCase(store).execute(true); });
    expect(savedTask.itemUids).toEqual(['forward-only']);
    expect(settings.publishTaskSettings).toHaveBeenCalledTimes(1);
    await act(async () => { tree.unmount(); });
  });

  it('does not publish a Save As task when persistence fails', async () => {
    const {tree} = await renderReady();
    const settings = require('../src/db/settings');
    const warningObserved = deferred<void>();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => { warningObserved.resolve(); });
    settings.saveTaskSettingsProjectionToDb.mockResolvedValueOnce({status: 'not-committed', reason: 'write failed'});

    await act(async () => { tree.root.findByProps({testID: 'button-Save as'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Second Task'); });
    await act(async () => {
      tree.root.findByProps({testID: 'button-OK'}).props.onPress();
      await warningObserved.promise;
    });

    expect(settings.saveTaskSettingsProjectionToDb).toHaveBeenCalledTimes(1);
    expect(settings.publishTaskSettings).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Failed to save task editor settings', expect.any(Error));
    warn.mockRestore();
    await act(async () => { tree.unmount(); });
  });
});
