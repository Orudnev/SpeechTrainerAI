import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
import React from 'react';
import {afterEach, expect, it, jest} from '@jest/globals';
import renderer, {act} from 'react-test-renderer';
import {AppContext} from '../src/application/AppReactContext';
import {AppContextStore} from '../src/application/AppContext';
import {SetPhraseDifficultyUseCase} from '../src/application/SetPhraseDifficultyUseCase';
import {createTrainingCommandRuntime} from '../src/application/TrainingCommandQueue';
import * as speechStep from '../src/components/trainerSpeechStep';
import SpeechTrainerPhrase from '../src/components/SpeechTrainerPhrase';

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

async function mountTrainer(setPhraseDifficulty: Pick<SetPhraseDifficultyUseCase, 'execute'>) {
  jest.useFakeTimers();
  const step = jest.spyOn(speechStep, 'runTrainerSpeechStep').mockResolvedValue(undefined);
  const taskState = new AppContextStore();
  taskState.publishTaskSnapshot({phraseScheduling:schedulingSnapshot([{uid:'a',topic:'t'}]),taskList: [], selectedTaskName: '', phraseUid: 'a',
    commandGeneration: 1, revision: 1, reverseMode: false});
  const context = {taskState, currPage: 'main', startupStatus: 'ready', isStartupReady: () => true,
    trainingController: {}, setPhraseDifficulty};
  let tree!: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<AppContext.Provider value={context as any}>
      <SpeechTrainerPhrase initialItems={[{uid: 'a', q: 'question', a: 'answer', dfcltF: 4}] as any} />
    </AppContext.Provider>);
  });
  const group = () => tree.root.findByType('RadioButtonGroup' as any).props;
  return {tree, group, step,taskState};
}

it('admits only listening events and completes accepted changes across phase transitions', async () => {
  let commit!: () => void;
  const completion = new Promise<{status: 'committed'}>(resolve => {
    commit = () => resolve({status: 'committed'});
  });
  const execute = jest.fn(() => completion);
  const {tree, group, step,taskState} = await mountTrainer({execute});
  const checkButtons = (disabled: boolean) => {
    const buttons = tree.root.findAll(node => typeof node.props.disabled === 'boolean' &&
      ['4', '3', '2', '1'].includes(node.props.value));
    expect(buttons.map(button => button.props.value)).toEqual(['4', '3', '2', '1']);
    expect(buttons.map(button => button.props.disabled)).toEqual(Array(4).fill(disabled));
  };

  checkButtons(true);
  act(() => { group().onValueChange('2'); });
  expect(execute).not.toHaveBeenCalled();
  act(() => { jest.advanceTimersByTime(300); });
  const {onSpeaking, onListening} = step.mock.calls[0][0];
  act(() => { onSpeaking(); });
  checkButtons(true);
  act(() => { group().onValueChange('2'); });
  expect(execute).not.toHaveBeenCalled();

  act(() => { onListening(Date.now()); });
  checkButtons(false);
  const listeningEvent = group().onValueChange;
  act(() => { onSpeaking(); });
  act(() => { listeningEvent('2'); });
  expect(execute).not.toHaveBeenCalled();

  act(() => { onListening(Date.now()); });
  act(() => { group().onValueChange('4'); });
  expect(execute).not.toHaveBeenCalled();
  act(() => { group().onValueChange('2'); });
  expect(execute).toHaveBeenCalledWith({phraseUid: 'a', direction: 'forward', difficulty: 2});
  checkButtons(true);
  act(() => { group().onValueChange('1'); });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(group().value).toBe('4');

  act(() => { onSpeaking(); });
  act(()=>{ taskState.publishTaskSnapshot({taskList:[],selectedTaskName:'',revision:1,commandGeneration:2,
    phraseScheduling:schedulingSnapshot([{uid:'a',topic:'t',dfcltF:2}])}); });
  expect(group().value).toBe('2');
  await act(async () => { commit(); await completion; });
  expect(group().value).toBe('2');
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
  const {tree, group, step} = await mountTrainer(useCase);

  act(() => { jest.advanceTimersByTime(300); });
  act(() => { step.mock.calls[0][0].onListening(Date.now()); });
  await act(async () => { group().onValueChange('2'); });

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
