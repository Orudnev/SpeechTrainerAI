import React from 'react';
import {afterEach, expect, it, jest} from '@jest/globals';
import renderer, {act} from 'react-test-renderer';
import {AppContext} from '../src/application/AppReactContext';
import {AppContextStore} from '../src/application/AppContext';
import SpeechTrainerPhrase from '../src/components/SpeechTrainerPhrase';
import {AsrService} from '../src/speech/asr/AsrService';
import {speakAndListen} from '../src/speech/flow/speechOrchestrator';

jest.mock('../App', () => require('../src/application/AppReactContext'));
jest.mock('../src/db/speechDb', () => ({registerSpeechDbRuntime: jest.fn()}));
jest.mock('../src/application/MatchedOperationUseCase', () => ({createMatchedIntent: jest.fn()}));
jest.mock('../src/speech/asr/AsrService', () => ({
  getAsrEngineId: () => 'android-en',
  AsrService: {
    subscribeResults: () => () => undefined,
    stopSession: jest.fn(async () => undefined),
    stopAudioCapture: jest.fn(async () => undefined),
    startSession: jest.fn(async () => ({engineId: 'android-en', sessionId: '1', sessionRole: 'training'})),
  },
}));
jest.mock('../src/speech/flow/speechOrchestrator', () => ({speakAndListen: jest.fn()}));
jest.mock('../src/speech/tts/TtsCoordinator', () => ({TtsCoordinator: {stop: async () => undefined}}));
jest.mock('react-native-paper', () => ({FAB: 'Mic', Portal: () => null, Modal: 'Modal', Appbar: {Action: 'Action'}}));
jest.mock('react-native-linear-gradient', () => 'Gradient');
jest.mock('react-native-svg', () => 'Svg');
jest.mock('../src/components/Toolbar', () => 'Toolbar');
jest.mock('../src/components/SvgTest', () => 'SvgTest');
jest.mock('../src/components/SvgButton', () => ({SvgButton: 'SvgButton'}));
jest.mock('../src/components/GradientPanel', () => ({GradientPanel: 'Panel'}));
jest.mock('../src/components/AnchoredOverlay', () => ({AnchoredOverlay: 'Overlay'}));
jest.mock('../src/components/VariantPicker', () => ({VariantPicker: 'Picker'}));

afterEach(() => { jest.useRealTimers(); });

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
  const matched = tree.root.findByProps({title: "Can't Remember"}).props.onPress;
  ready = false;
  await act(async () => { matched(); skip(); });
  expect(execute).not.toHaveBeenCalled();
  expect(nextPhrase).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});
