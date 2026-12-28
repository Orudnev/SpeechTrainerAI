import {Alert} from 'react-native';
import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
import React from 'react';
import {afterEach, expect, it, jest} from '@jest/globals';
import renderer, {act} from 'react-test-renderer';
import {AppContext} from '../src/application/AppReactContext';
import {AppContextStore} from '../src/application/AppContext';
import {MatchedOperationUseCase} from '../src/application/MatchedOperationUseCase';
import {TaskManager} from '../src/application/TaskManager';
import {TrainingController} from '../src/application/TrainingController';
import * as subscription from '../src/components/trainerTaskSubscription';
import * as speechStep from '../src/components/trainerSpeechStep';
import {TtsCoordinator} from '../src/speech/tts/TtsCoordinator';
import SpeechTrainerPhrase from '../src/components/SpeechTrainerPhrase';
import {AsrService, getAsrEngineId} from '../src/speech/asr/AsrService';
import {speakAndListen} from '../src/speech/flow/speechOrchestrator';

jest.mock('../App', () => require('../src/application/AppReactContext'));
jest.mock('../src/db/speechDb', () => ({registerSpeechDbRuntime: jest.fn()}));
jest.mock('../src/speech/sound/SoundEffectsService', () => ({SoundEffectsService: {play: async () => undefined}}));
jest.mock('../src/speech/asr/AsrService', () => ({
  getAsrEngineId: jest.fn(() => 'android-en'),
  AsrService: {
    subscribeResults: jest.fn(() => () => undefined),
    stopSession: jest.fn(async () => undefined),
    stopAudioCapture: jest.fn(async () => undefined),
    startSession: jest.fn(async () => ({engineId: 'android-en', sessionId: '1', sessionRole: 'training'})),
  },
}));
jest.mock('../src/speech/flow/speechOrchestrator', () => ({
  speakAndListen: jest.fn(async () => ({engineId: 'android-en', sessionId: '1', sessionRole: 'training'})),
}));
jest.mock('../src/speech/tts/TtsCoordinator', () => ({TtsCoordinator: {
  stop: async () => undefined, speakAndWait: jest.fn(async () => undefined),
}}));
jest.mock('react-native-paper', () => ({
  FAB: 'Mic', Portal: () => null, Modal: 'Modal', Appbar: {Action: 'Action'},
  RadioButton: Object.assign(() => null, {Group: 'RadioButtonGroup'}),
}));
jest.mock('react-native-linear-gradient', () => 'Gradient');
jest.mock('react-native-svg', () => 'Svg');
jest.mock('../src/components/Toolbar', () => 'Toolbar');
jest.mock('../src/components/SvgTest', () => 'SvgTest');
jest.mock('../src/components/SvgButton', () => ({SvgButton: 'SvgButton'}));
jest.mock('../src/components/GradientPanel', () => ({GradientPanel: 'Panel'}));
jest.mock('../src/components/AnchoredOverlay', () => ({AnchoredOverlay: 'Overlay'}));
jest.mock('../src/components/VariantPicker', () => ({VariantPicker: 'Picker'}));

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  jest.useRealTimers();
});

it('checks live readiness before manual speech, cursor changes, automatic speech and Matched', async () => {
  jest.useFakeTimers();
  const taskState = new AppContextStore();
  taskState.publishTaskSnapshot({taskList: [], selectedTaskName: '', phraseUid: 'a',
    commandGeneration: 1, revision: 1, reverseMode: false});
  let ready = false;
  const nextPhrase = jest.fn(async () => undefined);
  const execute = jest.fn();
  const context = {taskState, currPage: 'main', startupStatus: 'ready', isStartupReady: () => ready,
    trainingController: {nextPhrase}, matchedOperation: {execute}};
  let tree!: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<AppContext.Provider value={context as any}>
      <SpeechTrainerPhrase initialItems={[{uid: 'a', q: 'question', a: 'answer'}] as any} />
    </AppContext.Provider>);
  });
  const mic = tree.root.findByProps({icon: 'microphone'}).props.onPress;
  const skip = tree.root.findByProps({title: 'Skip Phrase'}).props.onPress;
  const say = tree.root.findByProps({title: 'Say Word'}).props.onPress;
  await act(async () => {
    jest.advanceTimersByTime(500);
    await mic();
    skip();
    await say();
    await tree.root.findByProps({label: 'Current ASR result:'}).props.onPress();
  });
  expect(AsrService.startSession).not.toHaveBeenCalled();
  expect(speakAndListen).not.toHaveBeenCalled();
  expect(nextPhrase).not.toHaveBeenCalled();
  ready = true;
  await act(async () => { skip(); await mic(); });
  expect(nextPhrase).toHaveBeenCalledTimes(1);
  expect(AsrService.startSession).toHaveBeenCalledTimes(1);
  const receive = jest.mocked(AsrService.subscribeResults).mock.calls[0][0];
  ready = false;
  await act(async () => {
    receive({type: 'final', text: 'answer', engineId: 'android-en', sessionId: '1', sessionRole: 'training'});
    skip();
  });
  expect(execute).not.toHaveBeenCalled();
  expect(nextPhrase).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});

const task = {name: 'Practice', selectedTopics: ['topic'], plannedDayItemCount: 2,
  itemUids: ['a', 'b'], indf: 0, indr: 0};
const items = [{uid: 'a', topic: 'topic', q: 'first', a: 'hello'},
  {uid: 'b', topic: 'topic', q: 'second', a: 'world'}];

async function mountTrainer(single=false) {
  jest.useFakeTimers();
  const taskState = new AppContextStore();
  taskState.publishTaskSnapshot({phraseScheduling:schedulingSnapshot(items),taskList: [single ? {...task,itemUids:['a']} : task], selectedTaskName: task.name, phraseUid: 'a',
    commandGeneration: 1, revision: 1});
  const runtime: ConstructorParameters<typeof TrainingController>[2] = {
    run: async (_name, execute) => execute({generation: 2} as any),
  };
  const manager = new TaskManager(taskState, {
    assertActive: jest.fn(),
    enqueueAndMirror: jest.fn(),
    publishApplied: jest.fn(),
  } as any);
  const trainingController = new TrainingController(manager, taskState, runtime);
  const select = jest.spyOn(trainingController, 'selectCurrentPhrase');
  const matchedOperation = new MatchedOperationUseCase(manager, trainingController, runtime);
  const view = (currPage: string) => (
    <AppContext.Provider value={{taskState, currPage, startupStatus: 'ready', isStartupReady: () => true,
      trainingController, matchedOperation} as any}>
      <SpeechTrainerPhrase initialItems={items} />
    </AppContext.Provider>
  );
  let tree!: renderer.ReactTestRenderer;
  await act(async () => { tree = renderer.create(view('main')); });
  return {tree, taskState, select, view};
}

it('keeps the next speech timer and selection ready after a committed training answer', async () => {
  const gate = jest.spyOn(subscription, 'canStartTrainerSpeech');
  const step = jest.spyOn(speechStep, 'runTrainerSpeechStep');
  const {tree, taskState, select} = await mountTrainer();
  await act(async () => { jest.advanceTimersByTime(300); });
  expect(speakAndListen).toHaveBeenCalledTimes(1);
  gate.mockClear();
  const receive = jest.mocked(AsrService.subscribeResults).mock.calls[0][0];
  await act(async () => {
    receive({type: 'final', text: 'hello', engineId: 'android-en', sessionId: '1', sessionRole: 'training'});
  });
  expect(taskState.getTaskSnapshot()).toMatchObject({revision: 2, phraseUid: 'b', taskList: [{indf: 1}]});
  expect(TtsCoordinator.speakAndWait).toHaveBeenCalledWith('Correct!', expect.anything());
  expect(select).not.toHaveBeenCalled();
  expect(gate.mock.calls).toEqual([[expect.objectContaining({activationReady: true, hasSelectedPhrase: true})]]);
  expect(tree.root.findAllByProps({icon: 'microphone'})).toHaveLength(0);
  await act(async () => { jest.advanceTimersByTime(299); });
  expect(speakAndListen).toHaveBeenCalledTimes(1);
  await act(async () => { jest.advanceTimersByTime(1); });
  expect(step).toHaveBeenCalledTimes(2);
  expect(speakAndListen).toHaveBeenLastCalledWith('second', 'android-en', expect.any(Function), expect.anything());
  act(() => tree.unmount());
});

it('reselects after task switches and configuration changes and stays idle without a selection', async () => {
  const {tree, taskState, select} = await mountTrainer();
  const other = {...task, name: 'Other'};
  const publish = async (revision: number, taskList: typeof task[], phraseUid: string | null) => {
    await act(async () => {
      taskState.publishTaskSnapshot({revision, taskList, selectedTaskName: other.name, phraseUid, commandGeneration: 2});
    });
  };
  await publish(2, [task, other], 'a');
  expect(select).toHaveBeenCalledTimes(1);
  await publish(3, [task, {...other, plannedDayItemCount: 5}], 'a');
  expect(select).toHaveBeenCalledTimes(2);
  await publish(4, [{...other, itemUids: []}], null);
  expect(tree.root.findByProps({icon: 'microphone'})).toBeDefined();
  await publish(5, [], null);
  expect(select).toHaveBeenCalledTimes(2);
  await act(async () => { jest.advanceTimersByTime(300); });
  expect(speakAndListen).not.toHaveBeenCalled();
  act(() => tree.unmount());
});

it('cancels speech on exit and reactivates on return and engine change', async () => {
  const {tree, select, view} = await mountTrainer();
  await act(async () => { tree.update(view('task')); });
  await act(async () => { jest.advanceTimersByTime(300); });
  expect(speakAndListen).not.toHaveBeenCalled();
  await act(async () => { tree.update(view('main')); });
  expect(select).toHaveBeenCalledTimes(1);
  await act(async () => { jest.advanceTimersByTime(300); });
  expect(speakAndListen).toHaveBeenCalledTimes(1);
  jest.mocked(getAsrEngineId).mockReturnValue('android-ru');
  await act(async () => { tree.update(view('main')); });
  expect(select).toHaveBeenCalledTimes(2);
  act(() => tree.unmount());
  jest.advanceTimersByTime(300);
  expect(speakAndListen).toHaveBeenCalledTimes(1);
  jest.mocked(getAsrEngineId).mockReturnValue('android-en');
});

it('keeps the trainer idle on no-eligible and allows a later Skip from null', async()=>{
  const alert=jest.spyOn(Alert,'alert').mockImplementation(()=>undefined);
  const {tree,taskState,select}=await mountTrainer(true);
  await act(async()=>{jest.advanceTimersByTime(300);});
  const receive=jest.mocked(AsrService.subscribeResults).mock.calls[0][0];
  await act(async()=>{receive({type:'final',text:'hello',engineId:'android-en',sessionId:'1',sessionRole:'training'});});
  const before=taskState.getTaskSnapshot();
  expect(before).toMatchObject({phraseUid:null,taskList:[{indf:0,itemUids:['a']}]});
  expect(alert).toHaveBeenCalledTimes(1);
  const skip=tree.root.findByProps({title:'Skip Phrase'}).props.onPress;
  await act(async()=>{skip();});
  expect(alert).toHaveBeenCalledTimes(2);
  expect(taskState.getTaskSnapshot()).toBe(before);
  expect(select).not.toHaveBeenCalled();
  await act(async()=>{jest.advanceTimersByTime(120000);});
  expect(speakAndListen).toHaveBeenCalledTimes(1);
  await act(async()=>{skip();});
  expect(taskState.getTaskSnapshot()?.phraseUid).toBe('a');
  await act(async()=>{jest.advanceTimersByTime(300);});
  expect(speakAndListen).toHaveBeenCalledTimes(2);
  act(()=>tree.unmount());
});
