import React from 'react';
import renderer, {act} from 'react-test-renderer';
import {expect, it, jest} from '@jest/globals';
import {useTrainerTtsReady} from '../src/components/useTrainerTtsReady';
import {TtsService} from '../src/speech/tts/TtsService';
import {enterTaskTrainingFatalState, getTaskTrainingFatalState, runTaskTrainingCommand,
  subscribeTaskTrainingFatalState} from '../src/db/settings';

jest.mock('../src/db/speechDb', () => ({registerSpeechDbRuntime: jest.fn()}));
jest.mock('../src/speech/tts/TtsService', () => ({TtsService: {waitReady: jest.fn()}}));

function Trainer({reportStartupFailure}: {reportStartupFailure: (error: unknown) => void}) {
  const ready = useTrainerTtsReady(reportStartupFailure);
  return ready ? <>ready</> : null;
}

it('marks the trainer ready only after TTS confirmation', async () => {
  let resolve!: () => void;
  jest.mocked(TtsService.waitReady).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const report = jest.fn();
  let tree!: renderer.ReactTestRenderer;
  await act(async () => { tree = renderer.create(<Trainer reportStartupFailure={report} />); });
  expect(tree.toJSON()).toBeNull();
  await act(async () => { resolve(); });
  expect(tree.toJSON()).toBe('ready');
  expect(report).not.toHaveBeenCalled();
  act(() => tree.unmount());
});

it('ignores a failure after unmount', async () => {
  let reject!: (error: Error) => void;
  jest.mocked(TtsService.waitReady).mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  const report = jest.fn();
  let tree!: renderer.ReactTestRenderer;
  await act(async () => { tree = renderer.create(<Trainer reportStartupFailure={report} />); });
  act(() => tree.unmount());
  await act(async () => { reject(new Error('late')); });
  expect(report).not.toHaveBeenCalled();
});

it('reports TTS startup failure to the shared runtime and blocks training', async () => {
  const failure = new Error('TTS readiness timed out');
  jest.mocked(TtsService.waitReady).mockRejectedValueOnce(failure);
  const listener = jest.fn();
  const unsubscribe = subscribeTaskTrainingFatalState(listener);
  let tree!: renderer.ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<Trainer reportStartupFailure={enterTaskTrainingFatalState} />);
  });
  expect(tree.toJSON()).toBeNull();
  expect(listener).toHaveBeenCalledTimes(1);
  expect(getTaskTrainingFatalState()?.reason).toBe(failure);
  const execute = jest.fn();
  await expect(runTaskTrainingCommand('training', execute)).rejects.toBe(failure);
  expect(execute).not.toHaveBeenCalled();
  unsubscribe();
  act(() => tree.unmount());
});
