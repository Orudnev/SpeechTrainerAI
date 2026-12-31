import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
import React from 'react';
import {Animated, Pressable, StyleSheet, Text} from 'react-native';
import {afterEach, expect, it, jest} from '@jest/globals';
import renderer, {act} from 'react-test-renderer';
import {AppContext} from '../src/application/AppReactContext';
import {AppContextStore} from '../src/application/AppContext';
import {SetPhraseDifficultyUseCase} from '../src/application/SetPhraseDifficultyUseCase';
import {createTrainingCommandRuntime} from '../src/application/TrainingCommandQueue';
import * as speechStep from '../src/components/trainerSpeechStep';
import SpeechTrainerPhrase from '../src/components/SpeechTrainerPhrase';

jest.mock('../App', () => require('../src/application/AppReactContext'));
jest.mock('../src/db/speechDb', () => ({
  registerSpeechDbRuntime: jest.fn(),
  toReverse: (item: {q: string; a: string}) => ({...item, q: item.a, a: item.q}),
}));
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

async function mountTrainer(setPhraseDifficulty: Pick<SetPhraseDifficultyUseCase, 'execute'>) {
  jest.useFakeTimers();
  const step = jest.spyOn(speechStep, 'runTrainerSpeechStep').mockResolvedValue(undefined);
  const taskState = new AppContextStore();
  const task = {name: 'task', selectedTopics: ['t'], plannedDayItemCount: 2, itemUids: ['a', 'b'], indf: 0, indr: 1};
  taskState.publishTaskSnapshot({phraseScheduling: schedulingSnapshot([{uid: 'a', topic: 't'}]),
    taskList: [task], selectedTaskName: task.name, phraseUid: 'a',
    commandGeneration: 1, revision: 1, reverseMode: false});
  const context = {taskState, currPage: 'main', startupStatus: 'ready', isStartupReady: () => true,
    trainingController: {}, setPhraseDifficulty};
  let tree!: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<AppContext.Provider value={context as any}>
      <SpeechTrainerPhrase initialItems={[
        {uid: 'a', q: 'question', a: 'answer', dfcltF: 4},
        {uid: 'b', q: 'second question', a: 'second answer', dfcltF: 2, dfcltR: 3},
      ] as any} />
    </AppContext.Provider>);
  });
  const buttons = () => tree.root.findAllByType(Pressable)
    .filter(button => button.props.accessibilityRole === 'radio');
  const button = (level: number) => buttons().find(item =>
    item.props.accessibilityLabel === `Difficulty ${level}`)!.props;
  const selected = () => buttons().filter(item => item.props.accessibilityState.checked)
    .map(item => item.findByType(Text).props.children);
  return {tree, buttons, button, selected, step, taskState};
}

it('checks only the current phrase difficulty on selection, direction change and return', async () => {
  const {tree, selected, taskState} = await mountTrainer({execute: jest.fn<SetPhraseDifficultyUseCase['execute']>()});
  const initial = taskState.getTaskSnapshot()!;
  expect(selected()).toEqual([4]);
  act(() => {
    taskState.publishTaskSnapshot({...initial, phraseUid: 'b', revision: 2,
      taskList: [{...initial.taskList[0], indf: 1}]});
  });
  expect(selected()).toEqual([2]);
  act(() => { taskState.publishTrainingDirection(2, true, 'b'); });
  expect(selected()).toEqual([3]);
  act(() => {
    taskState.publishTaskSnapshot({...taskState.getTaskSnapshot()!, phraseScheduling: schedulingSnapshot([
      {uid: 'a', topic: 't'}, {uid: 'b', topic: 't', dfcltF: 3, dfcltR: 1},
    ])});
  });
  expect(selected()).toEqual([1]);
  act(() => { taskState.publishTrainingDirection(2, false, 'b'); });
  expect(selected()).toEqual([3]);
  act(() => { taskState.publishTaskSnapshot({...initial, revision: 3}, 'previous'); });
  expect(selected()).toEqual([4]);
  act(() => tree.unmount());
});

it('restores opacity on quick taps without restarting on delayed press out', async () => {
  const {tree, button, step} = await mountTrainer({execute: jest.fn<SetPhraseDifficultyUseCase['execute']>()});
  act(() => { jest.advanceTimersByTime(300); });
  act(() => { step.mock.calls[0][0].onListening(Date.now()); });
  const timing = jest.spyOn(Animated, 'timing');
  const current = button(4);
  act(() => { current.onPressIn(); });
  expect(timing.mock.calls[0][1]).toMatchObject({toValue: 0.7, duration: 30});
  act(() => { current.onPress(); });
  expect(timing.mock.calls[1][1]).toMatchObject({toValue: 1, duration: 70});
  act(() => { current.onPressOut(); });
  expect(timing).toHaveBeenCalledTimes(2);
  act(() => tree.unmount());
});

it('admits only listening events and completes accepted changes across phase transitions', async () => {
  let commit!: () => void;
  const completion = new Promise<{status: 'committed'}>(resolve => {
    commit = () => resolve({status: 'committed'});
  });
  const execute = jest.fn(() => completion);
  const {tree, buttons, button, selected, step, taskState} = await mountTrainer({execute});
  const checkButtons = (disabled: boolean) => {
    expect(buttons().map(item => item.findByType(Text).props.children)).toEqual([4, 3, 2, 1]);
    expect(buttons().map(item => item.props.disabled)).toEqual(Array(4).fill(disabled));
    buttons().forEach(item => {
      const {checked} = item.props.accessibilityState;
      const style = StyleSheet.flatten(item.props.style);
      const label = StyleSheet.flatten(item.findByType(Text).props.style);
      expect(style.borderColor).toBe('#FFF');
      expect(style.borderWidth).toBeGreaterThan(0);
      if (checked) {
        expect(style.backgroundColor).not.toBe('#000');
      } else {
        expect(style.backgroundColor).toBe('#000');
        expect(label.color).toBe('#FFF');
      }
    });
  };

  checkButtons(true);
  act(() => { button(2).onPress(); });
  expect(execute).not.toHaveBeenCalled();
  act(() => { jest.advanceTimersByTime(300); });
  const {onSpeaking, onListening} = step.mock.calls[0][0];
  act(() => { onSpeaking(); });
  checkButtons(true);
  act(() => { button(2).onPress(); });
  expect(execute).not.toHaveBeenCalled();

  act(() => { onListening(Date.now()); });
  checkButtons(false);
  const listeningEvent = button(2).onPress;
  act(() => { onSpeaking(); });
  act(() => { listeningEvent(); });
  expect(execute).not.toHaveBeenCalled();

  act(() => { onListening(Date.now()); });
  act(() => { button(4).onPress(); });
  expect(execute).not.toHaveBeenCalled();
  act(() => { button(2).onPress(); });
  expect(execute).toHaveBeenCalledWith({phraseUid: 'a', direction: 'forward', difficulty: 2});
  checkButtons(true);
  act(() => { button(1).onPress(); });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(selected()).toEqual([4]);

  act(() => { onSpeaking(); });
  act(()=>{ taskState.publishTaskSnapshot({...taskState.getTaskSnapshot()!, commandGeneration:2,
    phraseScheduling:schedulingSnapshot([{uid:'a',topic:'t',dfcltF:2}])}); });
  expect(selected()).toEqual([2]);
  await act(async () => { commit(); await completion; });
  expect(selected()).toEqual([2]);
  checkButtons(true);
  act(() => { onListening(Date.now()); });
  checkButtons(false);
  act(() => tree.unmount());
});

it('commits an accepted Difficulty update after unmount while persistence is pending', async () => {
  const runtime = createTrainingCommandRuntime(async () => null, () => true);
  let commit!: () => void;
  const completion = new Promise<void>(resolve => { commit = resolve; });
  const persisted = jest.fn();
  void completion.then(persisted);
  const manager = {setPhraseDifficulty: jest.fn(() => ({sequence: 1, completion}))};
  const useCase = new SetPhraseDifficultyUseCase(manager as any, runtime);
  const execute = jest.spyOn(useCase, 'execute');
  const {tree, button, step} = await mountTrainer(useCase);

  act(() => { jest.advanceTimersByTime(300); });
  act(() => { step.mock.calls[0][0].onListening(Date.now()); });
  await act(async () => { button(2).onPress(); });

  expect(execute).toHaveBeenCalledTimes(1);
  expect(manager.setPhraseDifficulty).toHaveBeenCalledTimes(1);
  expect(manager.setPhraseDifficulty).toHaveBeenCalledWith(
    {phraseUid: 'a', direction: 'forward', difficulty: 2},
    expect.objectContaining({command: 'set-phrase-difficulty'}),
  );
  const result = execute.mock.results[0];
  if (result.type !== 'return') throw new Error('Expected execute to return a promise');
  const pending = result.value;
  const settled = jest.fn();
  void pending.then(settled);
  await act(async () => { tree.unmount(); });
  expect(persisted).not.toHaveBeenCalled();
  expect(settled).toHaveBeenCalledWith({status:'committed'});

  commit();
  await expect(pending).resolves.toEqual({status: 'committed'});
  expect(persisted).toHaveBeenCalledTimes(1);
  expect(manager.setPhraseDifficulty).toHaveBeenCalledTimes(1);
});
