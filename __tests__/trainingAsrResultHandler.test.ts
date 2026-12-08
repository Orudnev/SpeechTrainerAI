import { AsrResultEvent } from '../src/speech/asr/types';
import { handleTrainingAsrResult } from '../src/components/trainingAsrResultHandler';
import { describe, expect, it, jest } from '@jest/globals';

function createEvent(sessionRole: 'training' | 'command'): AsrResultEvent {
  return {
    engineId: 'vosk-en',
    sessionId: `${sessionRole}-session`,
    sessionRole,
    type: 'partial',
    text: 'Hello, WORLD!',
  };
}

describe('handleTrainingAsrResult', () => {
  it('routes training results into trainer state and comparison', () => {
    const event = createEvent('training');
    let lastAsrResult: AsrResultEvent | null = null;
    const variants = new Map<string, number>();
    const compareProcess = jest.fn();

    handleTrainingAsrResult(event, true, {
      isActiveSession: () => true,
      stopSession: jest.fn(),
      onError: jest.fn(),
      onListeningResult: result => {
        lastAsrResult = result;
        compareProcess(result.text);
      },
      addPartialVariant: text => variants.set(text, (variants.get(text) ?? 0) + 1),
    });

    expect(lastAsrResult).toBe(event);
    expect(variants).toEqual(new Map([['hello world', 1]]));
    expect(compareProcess).toHaveBeenCalledWith('Hello, WORLD!');
  });

  it('ignores command results without changing trainer state or invoking comparison', () => {
    const event = createEvent('command');
    let lastAsrResult: AsrResultEvent | null = null;
    const variants = new Map<string, number>();
    const compareProcess = jest.fn();
    const addPartialVariant = jest.fn((text: string) => variants.set(text, 1));
    const onListeningResult = jest.fn((result: AsrResultEvent) => {
      lastAsrResult = result;
      compareProcess(result.text);
    });

    handleTrainingAsrResult(event, true, {
      isActiveSession: jest.fn(() => true),
      stopSession: jest.fn(),
      onError: jest.fn(),
      onListeningResult,
      addPartialVariant,
    });

    expect(lastAsrResult).toBeNull();
    expect(variants.size).toBe(0);
    expect(onListeningResult).not.toHaveBeenCalled();
    expect(addPartialVariant).not.toHaveBeenCalled();
    expect(compareProcess).not.toHaveBeenCalled();
  });
});
