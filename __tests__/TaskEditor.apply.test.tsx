// @ts-nocheck
import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
import {buildTaskItems} from '../src/tasks/taskBuilder';
import React from 'react';
import renderer, {act} from 'react-test-renderer';
import {AppContext} from '../src/application/AppReactContext';
import {AppContextStore} from '../src/application/AppContext';
import {ApplyTaskUseCase} from '../src/application/ApplyTaskUseCase';
import {SetTrainingDirectionUseCase} from '../src/application/SetTrainingDirectionUseCase';
import {TrainingController} from '../src/application/TrainingController';
import {TaskManager} from '../src/application/TaskManager';
import {TaskEditor} from '../src/components/TaskEditor';
import {LearnTask} from '../src/helpers/getNextItemUid';

const mockInitialTask: LearnTask = {name: 'Default Task', selectedTopics: ['topic-a'], plannedDayItemCount: 4,
  itemUids: ['phrase-1'], indf: 2, indr: 3};
const mockPhrases = [{uid: 'phrase-1', topic: 'topic-a', q: 'question', a: 'answer'}];
let mockPhraseRows = mockPhrases;
jest.mock('../src/tasks/taskBuilder', () => {
  const actual = jest.requireActual('../src/tasks/taskBuilder');
  return {...actual, buildTaskItems: jest.fn(actual.buildTaskItems)};
});
function directionalPhrases() {
  const now = Date.now();
  return [
    {uid: 'forward-only', topic: 'topic-a', q: 'forward question', a: 'forward answer',
      intf: 300_000, tsf: now - 600_000, intr: 300_000, tsr: now},
    {uid: 'reverse-only', topic: 'topic-a', q: 'reverse question', a: 'reverse answer',
      intf: 300_000, tsf: now, intr: 300_000, tsr: now - 600_000},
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
jest.mock('react-native-element-dropdown', () => {
  const ReactModule = require('react');
  const Native = require('react-native');
  return {Dropdown: ({value, onChange}: any) => ReactModule.createElement(Native.Text, {testID: 'task-dropdown', value, onChange})};
});
jest.mock('../src/components/Toolbar', () => ({__esModule: true, default: ({children}: any) => children}));
jest.mock('../src/db/settings', () => ({
  getAppSettingValue: jest.fn((key: string) => {
    if (key === 'taskList') return [{...mockInitialTask, selectedTopics: [...mockInitialTask.selectedTopics], itemUids: [...mockInitialTask.itemUids]}];
    if (key === 'selectedTaskName') return 'Default Task';
    if (key === 'reverseMode') return false;
    return undefined;
  }),
  loadAppSettingsFromDb: jest.fn(async () => undefined),
  publishTaskSettings: jest.fn(),
  runTaskTrainingCommand: jest.fn(async (_name: string, execute: (context: any) => unknown) => execute({commandId: 1, generation: 1, command: 'test'})),
  saveTaskSettingsProjectionToDb: jest.fn(async () => ({status: 'committed'})),
}));
jest.mock('../src/db/speechDb', () => ({
  MSS: jest.fn(() => 0),
  initSpeechDb: jest.fn(async () => undefined),
  loadAllPhrases: jest.fn(async () => mockPhraseRows),
  openSpeechDb: jest.fn(async () => ({executeSql: jest.fn(async () => [{rows: {
    length: 3, item: (index: number) => ({topic: ['topic-a', 'topic-b', 'Err'][index]}),
  }}])})),
}));

function makeTree(
  applyResult?: 'applied' | 'applied-mirror-publication-failed' | 'cancelled' | 'stale' | 'not-committed' | 'unknown' | 'error' | 'persisted-publication-failed',
  existingStore?: AppContextStore,
) {
  const store = existingStore ?? new AppContextStore();
  if (!existingStore) store.publishTaskSnapshot({phraseScheduling:schedulingSnapshot([...mockPhraseRows,{uid:'b',topic:'topic-b'}]),taskList: [mockInitialTask], selectedTaskName: 'Default Task', phraseUid: 'phrase-1', reverseMode: false, revision: 1, commandGeneration: 1});
  const projection = {baseRevision: 1, taskName: 'Default Task', selectedTopics: ['topic-a'], plannedDayItemCount: 5,
    itemUids: ['phrase-1']};
  const manager = {
    getSnapshot: () => store.getTaskSnapshot(),
    publishAppliedCompatibilityProjection: jest.fn(),
    saveAs: jest.fn(async ({name, projection, selection}: any, command: any) => {
      const current = store.getTaskSnapshot();
      const created = {name, selectedTopics: [...projection.selectedTopics],
        plannedDayItemCount: projection.plannedDayItemCount,
        itemUids: [...projection.itemUids], indf: 0, indr: 0};
      const taskList = (current?.taskList ?? []).map(task => ({...task,
        selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids]}));
      const snapshot = store.publishTaskSnapshot({
        taskList: [...taskList, created],
        selectedTaskName: current?.selectedTaskName ?? '',
        phraseUid: current?.phraseUid ?? null,
        reverseMode: current?.reverseMode ?? false,
        revision: (current?.revision ?? 0) + 1,
        commandGeneration: command.generation,
      });
      return {status: 'committed', value: snapshot.taskList.find(task => task.name === name), snapshot, selectionRequest: selection};
    }),
    prepareProjection: jest.fn((input: any) => {
      const reverseMode = store.getTaskSnapshot()?.reverseMode ?? false;
      const directional = mockPhraseRows.some(item => item.uid === 'forward-only' || item.uid === 'reverse-only');
      return {...projection, ...input.draft,
        itemUids: directional ? [reverseMode ? 'reverse-only' : 'forward-only'] : projection.itemUids,
        reverseMode, baseRevision: store.getTaskSnapshot()?.revision ?? 1};
    }),
    enqueuePublished: jest.fn(),
    prepareAppliedSnapshot: jest.fn((preparedProjection: any) => {
      const tasks = [{...mockInitialTask, plannedDayItemCount: 5, itemUids: [...preparedProjection.itemUids], indf: 0, indr: 0}];
      const candidateStore = new AppContextStore();
      const candidate = candidateStore.publishTaskSnapshot({phraseScheduling:store.getTaskSnapshot().phraseScheduling,taskList: tasks, selectedTaskName: 'Default Task', phraseUid: null,
        reverseMode: store.getTaskSnapshot()?.reverseMode ?? false,
        revision: (store.getTaskSnapshot()?.revision ?? 1) + 1, commandGeneration: (store.getTaskSnapshot()?.commandGeneration ?? 1) + 1});
      const current=store.getTaskSnapshot();
      return Object.freeze({...candidate,phraseScheduling:current.phraseScheduling,
        phraseSchedulingRevision:current.phraseSchedulingRevision});
    }),
  } as any;
  const runtime = {run: async (_name: string, execute: (context: any) => unknown) => execute({commandId: 1, generation: 2, command: 'apply'}),
    assertActiveContext: () => undefined};
  const trainingController = new TrainingController(manager, store, runtime);
  const useCase = new ApplyTaskUseCase(manager, store, trainingController, runtime);
  jest.spyOn(useCase, 'execute');
  if (applyResult === 'unknown' || applyResult === 'not-committed') {
    jest
      .spyOn(useCase, 'execute')
      .mockResolvedValue({status: 'failed', kind: applyResult});
  }
  if (applyResult === 'cancelled') jest.spyOn(useCase, 'execute').mockResolvedValue({status: 'cancelled'});
  if (applyResult === 'stale') jest.spyOn(useCase, 'execute').mockResolvedValue({status: 'failed', kind: 'stale'});
  if (applyResult === 'error') jest.spyOn(useCase, 'execute').mockResolvedValue({status: 'failed', kind: 'error', error: new Error('storage unavailable')});
  if (applyResult === 'persisted-publication-failed') jest.spyOn(useCase, 'execute').mockResolvedValue({status: 'persisted-publication-failed', snapshot: store.getTaskSnapshot()!, error: new Error('publish failed')});
  if (applyResult === 'applied-mirror-publication-failed') {
    const current = store.getTaskSnapshot()!;
    const published = store.publishAppliedSnapshot({...current, revision: current.revision + 1, commandGeneration: current.commandGeneration + 1});
    jest.spyOn(useCase, 'execute').mockResolvedValue({status: 'applied-mirror-publication-failed', snapshot: published, error: new Error('mirror failed')});
  }
  return {store, manager, trainingController, useCase};
}

async function renderReady(result?: Parameters<typeof makeTree>[0], existingStore?: AppContextStore) {
  const {store, manager, trainingController, useCase} = makeTree(result, existingStore);
  let tree!: renderer.ReactTestRenderer;
  const page = (currPage: 'main' | 'task') => (
    <AppContext.Provider value={{currPage, setCurrPage: jest.fn(), taskState: store, taskManager: manager, applyTask: useCase, trainingController, matchedOperation: {} as any, setTrainingDirection: {} as any}}>
      <TaskEditor />
    </AppContext.Provider>
  );
  await act(async () => {
    tree = renderer.create(page('task'));
    await new Promise<void>(resolve => setImmediate(resolve));
  });
  return {tree, store, manager, useCase, page};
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

  it('refreshes membership and displayed Difficulty once from the delivered snapshot', async () => {
    const store = new AppContextStore();
    const rows = [...mockPhrases, {...mockPhrases[0], uid: 'second', dfcltF: 2}];
    const initial = store.publishTaskSnapshot({phraseScheduling: schedulingSnapshot(rows),
      taskList: [{...mockInitialTask, plannedDayItemCount: 1}], selectedTaskName: mockInitialTask.name,
      phraseUid: 'phrase-1', revision: 1, commandGeneration: 1});
    const {tree, manager} = await renderReady(undefined, store);
    expect(buildTaskItems).toHaveBeenCalledTimes(1);
    expect(tree.root.findAllByProps({children: 'phrase-1'}).length).toBeGreaterThan(0);
    manager.getSnapshot = jest.fn(() => initial);
    await act(async () => {
      store.publishTaskSnapshot({...initial, phraseScheduling: schedulingSnapshot([
        {...rows[0], dfcltF: 1}, rows[1],
      ])});
    });
    expect(buildTaskItems).toHaveBeenCalledTimes(2);
    expect(tree.root.findAllByProps({children: 'phrase-1'}).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({children: 1}).length).toBeGreaterThan(0);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    act(() => tree.root.findByProps({testID: 'button-Task Preview'}).props.onPress());
    expect(tree.root.findAllByProps({children: 'phrase-1'})).toHaveLength(0);
    expect(tree.root.findAllByProps({children: 'second'}).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({children: 2}).length).toBeGreaterThan(0);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(false);
    await act(async () => {
      store.publishTaskSnapshot({...store.getTaskSnapshot(), revision: 2});
    });
    expect(buildTaskItems).toHaveBeenCalledTimes(2);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    tree.unmount();
  });

  it('opens on the actual reverse task and keeps a lower ranked phrase separate from the preview', async () => {
    const store = new AppContextStore();
    mockPhraseRows = [
      {...mockPhrases[0], uid: 'priority', dfcltR: 4},
      {...mockPhrases[0], uid: 'active', dfcltR: 3, mssR: 23.75},
    ];
    store.publishTaskSnapshot({phraseScheduling: schedulingSnapshot(mockPhraseRows),
      taskList: [{...mockInitialTask, plannedDayItemCount: 1, itemUids: ['active']}],
      selectedTaskName: mockInitialTask.name, reverseMode: true, phraseUid: 'active',
      revision: 1, commandGeneration: 1});
    const {tree, manager, useCase} = await renderReady(undefined, store);
    manager.prepareProjection.mockImplementation(TaskManager.prototype.prepareProjection.bind(manager));
    const visible = children => tree.root.findAllByProps({children}).length > 0;
    const press = name => tree.root.findByProps({testID: 'button-' + name}).props.onPress();
    expect(visible('active')).toBe(true);
    expect(visible(3)).toBe(true);
    expect(visible('23.75')).toBe(true);
    expect(visible('priority')).toBe(false);
    act(() => press('Apply'));
    expect(useCase.execute).not.toHaveBeenCalled();
    act(() => press('Task Preview'));
    expect(visible('priority')).toBe(true);
    expect(visible(4)).toBe(true);
    expect(visible('active')).toBe(false);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(false);
    act(() => press('Current Task'));
    expect(visible('active')).toBe(true);
    expect(buildTaskItems).toHaveBeenCalledTimes(1);
    act(() => press('Task Preview'));
    await act(async () => { press('Apply'); });
    expect(useCase.execute).toHaveBeenCalledWith(expect.objectContaining({itemUids: ['priority']}));
    expect(store.getTaskSnapshot().taskList[0].itemUids).toEqual(['priority']);
    expect(visible('priority')).toBe(true);
    tree.unmount();
  });

  it('returns from Trainer to the current rows without discarding the edited preview', async () => {
    const {tree, store, page} = await renderReady();
    act(() => tree.root.findByProps({testID: 'chip-topic-b'}).props.onPress());
    expect(tree.root.findAllByProps({children: 'b'}).length).toBeGreaterThan(0);
    act(() => tree.update(page('main')));
    const snapshot = store.getTaskSnapshot();
    act(() => {
      store.publishTaskSnapshot({...snapshot, phraseScheduling: schedulingSnapshot([
        {...mockPhrases[0], dfcltF: 3}, snapshot.phraseScheduling.b,
      ])});
    });
    act(() => tree.update(page('task')));
    expect(tree.root.findAllByProps({children: 'b'})).toHaveLength(0);
    expect(tree.root.findAllByProps({children: 3}).length).toBeGreaterThan(0);
    act(() => tree.root.findByProps({testID: 'button-Task Preview'}).props.onPress());
    expect(tree.root.findAllByProps({children: 'b'}).length).toBeGreaterThan(0);
    expect(tree.root.findByProps({testID: 'chip-topic-b'}).props.accessibilityState.selected).toBe(true);
    tree.unmount();
  });

  it('updates Difficulty in place without dirtying an unchanged task or rebuilding on duplicate notifications', async () => {
    const {tree, store} = await renderReady();
    const prior = store.getTaskSnapshot();
    const phraseScheduling = schedulingSnapshot([
      {...prior.phraseScheduling['phrase-1'], dfcltF: 3}, prior.phraseScheduling.b,
    ]);
    buildTaskItems.mockClear();
    act(() => {
      store.publishTaskSnapshot({...prior, phraseScheduling});
      store.publishTaskSnapshot({...prior, phraseScheduling});
    });
    expect(buildTaskItems).toHaveBeenCalledTimes(1);
    expect(tree.root.findAllByProps({children: 3}).length).toBeGreaterThan(0);
    act(() => tree.root.findByProps({testID: 'button-Task Preview'}).props.onPress());
    expect(tree.root.findAllByProps({children: 3}).length).toBeGreaterThan(0);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    tree.unmount();
  });

  it('keeps a newer scheduling publication when the successful Apply result arrives late', async () => {
    const {tree, store, useCase} = await renderReady();
    useCase.execute.mockImplementationOnce(async projection => {
      const result = await ApplyTaskUseCase.prototype.execute.call(useCase, projection);
      store.publishTaskSnapshot({...result.snapshot, phraseScheduling: schedulingSnapshot([
        {...mockPhrases[0], dfcltF: 2}, {uid: 'b', topic: 'topic-b'},
      ])});
      return result;
    });
    await dirtyAndApply(tree);
    expect(tree.root.findAllByProps({children: 2}).length).toBeGreaterThan(0);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(false);
    expect(JSON.stringify(tree.toJSON())).toContain('press Apply again');
    tree.unmount();
  });

  it('uses the edited task, topics and limit once when scheduling and direction change together', async () => {
    const store = new AppContextStore();
    const rows = [...mockPhrases, {uid: 'b', topic: 'topic-b', dfcltF: 1, dfcltR: 1}];
    const initial = store.publishTaskSnapshot({phraseScheduling: schedulingSnapshot(rows),
      taskList: [mockInitialTask, {...mockInitialTask, name: 'Other'}],
      selectedTaskName: mockInitialTask.name, revision: 1, commandGeneration: 1});
    const {tree} = await renderReady(undefined, store);
    const dropdown = () => tree.root.findByProps({testID: 'task-dropdown'});
    const slider = () => tree.root.findByProps({label: 'Planned day item count'});
    const topic = () => tree.root.findByProps({testID: 'chip-topic-b'});
    act(() => dropdown().props.onChange({value: 'Other'}));
    act(() => topic().props.onPress());
    act(() => slider().props.onChange(1));
    buildTaskItems.mockClear();
    act(() => {
      store.publishTaskSnapshot({...initial, reverseMode: true, phraseScheduling: schedulingSnapshot([
        {...rows[0], dfcltR: 2}, {...rows[1], dfcltR: 3},
      ])});
    });
    expect(buildTaskItems).toHaveBeenCalledTimes(1);
    expect(buildTaskItems).toHaveBeenCalledWith(expect.objectContaining({
      isReverse: true, plannedDayItemCount: 1, selectedTopics: ['topic-a', 'topic-b'],
    }));
    expect(dropdown().props.value).toBe('Other');
    expect(slider().props.value).toBe(1);
    expect(topic().props.accessibilityState.selected).toBe(true);
    expect(tree.root.findAllByProps({children: 'b'}).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({children: 3}).length).toBeGreaterThan(0);
    act(() => tree.root.findByProps({testID: 'button-Current Task'}).props.onPress());
    expect(tree.root.findAllByProps({children: 'phrase-1'}).length).toBeGreaterThan(0);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    act(() => tree.root.findByProps({testID: 'button-Task Preview'}).props.onPress());
    expect(dropdown().props.value).toBe('Other');
    expect(slider().props.value).toBe(1);
    expect(topic().props.accessibilityState.selected).toBe(true);
    expect(tree.root.findAllByProps({children: 'b'}).length).toBeGreaterThan(0);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(false);
    tree.unmount();
  });

  it('uses ApplyTaskUseCase, publishes the returned snapshot once, refreshes preview and clears dirty state', async () => {
    const {tree, store, manager, useCase} = await renderReady('applied');
    const notifications: number[] = [];
    store.subscribeTask(snapshot => notifications.push(snapshot.revision));
    await dirtyAndApply(tree);
    expect(manager.prepareProjection).toHaveBeenCalledWith(expect.objectContaining({draft: expect.objectContaining({taskName: 'Default Task'})}));
    expect((useCase as any).execute).toHaveBeenCalledTimes(1);
    expect(manager.publishAppliedCompatibilityProjection).toHaveBeenCalledTimes(1);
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
  }, 15000);

  it('keeps the published AppContext state and reports mirror failure without locking or retrying Apply', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const {tree, store, useCase} = await renderReady('applied-mirror-publication-failed');
    await dirtyAndApply(tree);
    expect((useCase as any).execute).toHaveBeenCalledTimes(1);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    expect(tree.root.findByProps({testID: 'chip-topic-a'}).props.accessibilityState.selected).toBe(true);
    expect(JSON.stringify(tree.toJSON())).not.toContain('could not publish the new state');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('published to AppContext'), expect.any(Error));
    expect(store.getTaskSnapshot()?.revision).toBe(2);

    await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    expect(tree.root.findByProps({testID: 'chip-topic-a'}).props.accessibilityState.selected).toBe(false);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(false);
    expect((useCase as any).execute).toHaveBeenCalledTimes(1);

    const current = store.getTaskSnapshot()!;
    const secondSnapshotStore = new AppContextStore();
    const secondSnapshot = secondSnapshotStore.publishTaskSnapshot({...current,
      taskList: current.taskList.map(task => ({...task, selectedTopics: []})),
      revision: current.revision + 1, commandGeneration: current.commandGeneration + 1});
    let publishedSecondSnapshot!: ReturnType<AppContextStore['publishAppliedSnapshot']>;
    (useCase as any).execute.mockImplementationOnce(async () => {
      publishedSecondSnapshot = store.publishAppliedSnapshot(secondSnapshot);
      return {status: 'applied', snapshot: publishedSecondSnapshot};
    });
    await act(async () => { await tree.root.findByProps({testID: 'button-Apply'}).props.onPress(); });
    expect((useCase as any).execute).toHaveBeenCalledTimes(2);
    expect(store.getTaskSnapshot()).toBe(publishedSecondSnapshot);
    expect(tree.root.findByProps({testID: 'chip-topic-a'}).props.accessibilityState.selected).toBe(false);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    await act(async () => { tree.unmount(); });
    warn.mockRestore();
  });

  it.each([
    [false, true, 'forward-only', 'reverse-only'],
    [true, false, 'reverse-only', 'forward-only'],
  ])('refreshes an open %s TaskEditor preview when confirmed direction changes to %s and preserves its draft', async (
    initialReverse, nextReverse, initialUid, nextUid,
  ) => {
    mockPhraseRows = directionalPhrases();
    const store = new AppContextStore();
    store.publishTaskSnapshot({phraseScheduling:schedulingSnapshot([...mockPhraseRows,{uid:'b',topic:'topic-b',tsf:Date.now(),tsr:Date.now()}]),taskList: [{...mockInitialTask, plannedDayItemCount:1, itemUids: ['forward-only', 'reverse-only']}],
      selectedTaskName: 'Default Task', phraseUid: initialReverse ? 'reverse-only' : 'forward-only',
      reverseMode: initialReverse, revision: 1, commandGeneration: 1});
    const {tree} = await renderReady(undefined, store);

    expect(tree.root.findAllByProps({children: initialUid}).length).toBeGreaterThan(0);
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-b'}).props.onPress(); });
    expect(tree.root.findByProps({testID: 'chip-topic-b'}).props.accessibilityState.selected).toBe(true);

    buildTaskItems.mockClear();
    await act(async () => { await directionUseCase(store).execute(nextReverse); });
    expect(buildTaskItems).toHaveBeenCalledTimes(1);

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

  it('initializes from the latest snapshot when it changes during phrase loading', async () => {
    const loading = deferred<typeof mockPhrases>();
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const loadPhrases = require('../src/db/speechDb').loadAllPhrases as jest.Mock;
    loadPhrases.mockImplementationOnce(() => { signalStarted(); return loading.promise; });
    const {tree, store, useCase} = await renderReady();
    await waitForSignal(started);
    await act(async () => {
      store.publishTaskSnapshot({taskList: [{...mockInitialTask, indf: 3}], selectedTaskName: 'Default Task',
        phraseScheduling: schedulingSnapshot([{...mockPhrases[0], dfcltF: 2}]),
        phraseUid: 'phrase-1', revision: 2, commandGeneration: 2});
    });
    expect(buildTaskItems).not.toHaveBeenCalled();
    await act(async () => {
      loading.resolve(mockPhrases);
      await Promise.resolve();
    });
    expect(buildTaskItems).toHaveBeenCalledTimes(1);
    expect(tree.root.findAllByProps({children: 2}).length).toBeGreaterThan(0);
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    expect(tree.root.findByProps({testID: 'task-dropdown'}).props.value).toBe('Default Task');
    expect((useCase as any).execute).not.toHaveBeenCalled();
    await act(async () => { tree.unmount(); });
  });

  it('reloads without SQLite and marks a subsequent task revision stale, then allows Apply after a clean Reload', async () => {
    const {tree, store, useCase} = await renderReady();
    const loadPhrases = require('../src/db/speechDb').loadAllPhrases as jest.Mock;
    const reads = loadPhrases.mock.calls.length;
    await act(async () => { await tree.root.findByProps({testID:'button-Reload'}).props.onPress(); });
    expect(loadPhrases).toHaveBeenCalledTimes(reads);
    await act(async () => {
      store.publishTaskSnapshot({taskList: [{...mockInitialTask, indf: 4}], selectedTaskName: 'Default Task',
        phraseUid: 'phrase-1', revision: 2, commandGeneration: 2});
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

  it('initializes and Reloads from the latest AppContext snapshot without settings persistence', async () => {
    const store = new AppContextStore();
    store.publishTaskSnapshot({phraseScheduling:schedulingSnapshot(mockPhraseRows),taskList: [mockInitialTask, {...mockInitialTask, name: 'Second Task', itemUids: ['phrase-1']}],
      selectedTaskName: 'Default Task', phraseUid: 'phrase-1', reverseMode: false, revision: 1, commandGeneration: 1});
    const {tree, useCase} = await renderReady(undefined, store);
    const settings = require('../src/db/settings');
    expect(tree.root.findByProps({testID: 'task-dropdown'}).props.value).toBe('Default Task');

    let latestSnapshot!: ReturnType<AppContextStore['getTaskSnapshot']>;
    await act(async () => {
      latestSnapshot = store.publishTaskSnapshot({phraseScheduling:schedulingSnapshot(mockPhraseRows),taskList: [mockInitialTask, {...mockInitialTask, name: 'Latest Task'}],
        selectedTaskName: 'Latest Task', phraseUid: 'phrase-1', reverseMode: true, revision: 3, commandGeneration: 3});
    });
    await act(async () => { await tree.root.findByProps({testID: 'button-Reload'}).props.onPress(); });
    expect(store.getTaskSnapshot()).toBe(latestSnapshot);
    expect(store.getTaskSnapshot()?.taskList[0]).toMatchObject({indf: 2, indr: 3});
    expect(tree.root.findByProps({testID: 'task-dropdown'}).props.value).toBe('Latest Task');
    expect(tree.root.findByProps({testID: 'chip-topic-a'}).props.accessibilityState.selected).toBe(true);
    expect(settings.loadAppSettingsFromDb).not.toHaveBeenCalled();
    expect(settings.saveTaskSettingsProjectionToDb).not.toHaveBeenCalled();
    expect(settings.publishTaskSettings).not.toHaveBeenCalled();
    expect((useCase as any).execute).not.toHaveBeenCalled();
    await act(async () => { tree.unmount(); });
  });

  it('waits for the AppContext snapshot when mounted before initial TaskManager load', async () => {
    const store = new AppContextStore();
    const {tree} = await renderReady(undefined, store);
    expect(JSON.stringify(tree.toJSON())).toContain('Loading task editor');
    expect(require('../src/db/settings').getAppSettingValue).not.toHaveBeenCalled();

    await act(async () => {
      store.publishTaskSnapshot({phraseScheduling:schedulingSnapshot([...mockPhraseRows,{uid:'b',topic:'topic-b'}]),taskList: [mockInitialTask], selectedTaskName: 'Default Task', phraseUid: 'phrase-1',
        reverseMode: true, revision: 1, commandGeneration: 1});
    });
    expect(tree.root.findByProps({testID: 'task-dropdown'}).props.value).toBe('Default Task');
    expect(tree.root.findByProps({testID: 'button-Apply'}).props.disabled).toBe(true);
    await act(async () => { tree.unmount(); });
  });

  it('routes Save As through TaskManager in the shared command with preserve-current selection', async () => {
    mockPhraseRows = directionalPhrases();
    const store = new AppContextStore();
    store.publishTaskSnapshot({phraseScheduling:schedulingSnapshot([...mockPhraseRows,{uid:'b',topic:'topic-b'}]),taskList: [mockInitialTask], selectedTaskName: 'Default Task', phraseUid: 'forward-only',
      reverseMode: true, revision: 1, commandGeneration: 1});
    const {tree, manager} = await renderReady(undefined, store);
    const settings = require('../src/db/settings');
    const notifications: number[] = [];
    store.subscribeTask(snapshot => notifications.push(snapshot.revision));

    await act(async () => { tree.root.findByProps({testID: 'button-Save as'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Second Task'); });
    await act(async () => { tree.root.findByProps({testID: 'button-OK'}).props.onPress(); });
    expect(settings.runTaskTrainingCommand).toHaveBeenCalledWith('task-editor-save-as', expect.any(Function));
    expect(manager.saveAs).toHaveBeenCalledTimes(1);
    const [input, commandContext] = manager.saveAs.mock.calls[0];
    expect(input).toMatchObject({name: 'Second Task', selection: 'preserve-current', projection: {
      taskName: 'Second Task', reverseMode: true, itemUids: ['reverse-only'], baseRevision: 1,
    }});
    expect(commandContext).toMatchObject({command: 'test', generation: 1});
    expect(store.getTaskSnapshot()).toMatchObject({selectedTaskName: 'Default Task', phraseUid: 'forward-only', reverseMode: true});
    expect(store.getTaskSnapshot()?.taskList[1]).toMatchObject({name: 'Second Task', indf: 0, indr: 0});
    expect(notifications).toEqual([2]);
    expect(tree.root.findByProps({testID: 'task-dropdown'}).props.value).toBe('Second Task');
    expect(settings.saveTaskSettingsProjectionToDb).not.toHaveBeenCalled();
    expect(settings.publishTaskSettings).not.toHaveBeenCalled();
    await act(async () => { tree.unmount(); });
  });

  it('keeps AppContext and editor selection unchanged when TaskManager Save As fails', async () => {
    const {tree, store, manager} = await renderReady();
    const settings = require('../src/db/settings');
    const before = store.getTaskSnapshot();
    manager.saveAs.mockResolvedValueOnce({status: 'not-committed', reason: 'write failed'});

    await act(async () => { tree.root.findByProps({testID: 'button-Save as'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Second Task'); });
    await act(async () => { await tree.root.findByProps({testID: 'button-OK'}).props.onPress(); });

    expect(manager.saveAs).toHaveBeenCalledTimes(1);
    expect(store.getTaskSnapshot()).toBe(before);
    expect(tree.root.findByProps({testID: 'task-dropdown'}).props.value).toBe('Default Task');
    expect(JSON.stringify(tree.toJSON())).toContain('Task was not saved');
    expect(settings.runTaskTrainingCommand).toHaveBeenCalledTimes(1);
    expect(settings.publishTaskSettings).not.toHaveBeenCalled();
    await act(async () => { tree.unmount(); });
  });

  it('rejects stale and duplicate Save As requests before TaskManager persistence', async () => {
    const {tree, store, manager} = await renderReady();
    await act(async () => { tree.root.findByProps({testID: 'button-Save as'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Second Task'); });
    await act(async () => {
      store.publishTaskSnapshot({taskList: [{...mockInitialTask, indf: 1}], selectedTaskName: 'Default Task',
        phraseUid: 'phrase-1', reverseMode: false, revision: 2, commandGeneration: 2});
    });
    await act(async () => { await tree.root.findByProps({testID: 'button-OK'}).props.onPress(); });
    expect(manager.saveAs).not.toHaveBeenCalled();
    expect(JSON.stringify(tree.toJSON())).toContain('Task state changed');

    await act(async () => { await tree.root.findByProps({testID: 'button-Reload'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Default Task'); });
    await act(async () => { await tree.root.findByProps({testID: 'button-OK'}).props.onPress(); });
    expect(manager.saveAs).not.toHaveBeenCalled();
    expect(JSON.stringify(tree.toJSON())).toContain('Task with this name already exists');
    await act(async () => { tree.unmount(); });
  });

  it('previews Err by phrase topic regardless of the UIDs stored in ErrorItems', async () => {
    mockPhraseRows = [...mockPhrases, {uid: 'phrase-2', topic: 'Err', q: 'second', a: 'answer'}];
    const store = new AppContextStore();
    store.publishTaskSnapshot({phraseScheduling:schedulingSnapshot(mockPhraseRows),taskList: [mockInitialTask,
      {...mockInitialTask, name: 'ErrorItems', selectedTopics: ['Err'], indf: 0, indr: 0}],
      selectedTaskName: 'Default Task', phraseUid: 'phrase-1',
      reverseMode: false, revision: 1, commandGeneration: 1});
    const {tree} = await renderReady(undefined, store);
    await act(async () => { tree.root.findByProps({testID: 'task-dropdown'}).props.onChange({value: 'ErrorItems'}); });
    expect(tree.root.findByProps({testID: 'task-dropdown'}).props.value).toBe('ErrorItems');
    expect(tree.root.findAllByProps({children: 'phrase-2'}).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({children: 'phrase-1'})).toHaveLength(0);
    expect(store.getTaskSnapshot()?.taskList[1].itemUids).toEqual(['phrase-1']);
    await act(async () => { tree.unmount(); });
  });

  it('keeps Err selected when removing another topic and saves the preview through TaskManager', async () => {
    mockPhraseRows = [...mockPhrases, {uid: 'phrase-2', topic: 'Err', q: 'second', a: 'answer'}];
    const {tree, manager, store} = await renderReady();
    await act(async () => { tree.root.findByProps({testID: 'chip-Err'}).props.onPress(); });
    expect(tree.root.findAllByProps({children: 'phrase-1'}).length).toBeGreaterThan(0);
    expect(tree.root.findAllByProps({children: 'phrase-2'}).length).toBeGreaterThan(0);
    await act(async () => { tree.root.findByProps({testID: 'chip-topic-a'}).props.onPress(); });
    expect(tree.root.findByProps({testID: 'chip-Err'}).props.accessibilityState.selected).toBe(true);
    expect(tree.root.findAllByProps({children: 'phrase-1'})).toHaveLength(0);
    expect(tree.root.findAllByProps({children: 'phrase-2'}).length).toBeGreaterThan(0);

    manager.prepareProjection.mockImplementationOnce(TaskManager.prototype.prepareProjection.bind(manager));
    await act(async () => { tree.root.findByProps({testID: 'button-Save as'}).props.onPress(); });
    await act(async () => { tree.root.findByProps({testID: 'input-New task name'}).props.onChangeText('Err practice'); });
    await act(async () => { await tree.root.findByProps({testID: 'button-OK'}).props.onPress(); });
    expect(require('../src/db/settings').runTaskTrainingCommand).toHaveBeenCalledWith('task-editor-save-as', expect.any(Function));
    expect(manager.prepareProjection).toHaveBeenCalledWith(expect.objectContaining({draft:expect.objectContaining({selectedTopics:['Err']})}));
    expect(manager.saveAs).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Err practice', selection: 'preserve-current',
      projection: expect.objectContaining({selectedTopics: ['Err'], itemUids: ['phrase-2']}),
    }), expect.objectContaining({command: 'test'}));
    expect(store.getTaskSnapshot()).toMatchObject({selectedTaskName: 'Default Task', phraseUid: 'phrase-1'});
    expect(tree.root.findByProps({testID: 'task-dropdown'}).props.value).toBe('Err practice');
    await act(async () => { tree.unmount(); });
  });
});

it('refreshes once while Apply is queued and waits for explicit re-apply after stale-preview', async () => {
  mockPhraseRows = mockPhrases;
  const {tree,store,manager,useCase} = await renderReady();
  const chip = () => tree.root.findByProps({testID:'chip-topic-b'});
  await act(async () => {chip().props.onPress();});
  const prior = store.getTaskSnapshot();
  const apply = () => tree.root.findByProps({testID:'button-Apply'}).props.onPress();
  const gate = deferred<void>();
  useCase.execute.mockImplementationOnce(async projection => {
    await gate.promise;
    return ApplyTaskUseCase.prototype.execute.call(useCase, projection);
  });
  buildTaskItems.mockClear();
  act(() => { apply(); });
  expect(useCase.execute).toHaveBeenCalledWith(expect.objectContaining({
    phraseSchedulingRevision: prior.phraseSchedulingRevision,
  }));
  await act(async () => {
    store.publishTaskSnapshot({...prior,phraseScheduling:schedulingSnapshot([
      ...Object.values(prior.phraseScheduling),{uid:'added',topic:'topic-b'},
    ])});
  });
  const changed = store.getTaskSnapshot();
  expect(tree.root.findAllByProps({children:'added'}).length).toBeGreaterThan(0);
  await act(async () => {gate.resolve(); await useCase.execute.mock.results[0].value;});
  expect(buildTaskItems).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(tree.toJSON())).toContain('press Apply again');
  expect(store.getTaskSnapshot()).toBe(changed);
  expect(manager.enqueuePublished).not.toHaveBeenCalled();
  expect(chip().props.accessibilityState.selected).toBe(true);
  expect(tree.root.findAllByProps({children:'added'}).length).toBeGreaterThan(0);
  await act(async () => {await apply();});
  expect(useCase.execute).toHaveBeenLastCalledWith(expect.objectContaining({
    phraseSchedulingRevision: changed.phraseSchedulingRevision,
  }));
  expect(manager.enqueuePublished).toHaveBeenCalledTimes(1);
  tree.unmount();
});
