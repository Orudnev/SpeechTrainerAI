import {describe, expect, it} from '@jest/globals';
import {MssHintTracker} from '../src/tasks/mssHintTracker';

describe('MssHintTracker', () => {
  it('counts distinct normalized word hints and ignores repeated requests', () => {
    const tracker = new MssHintTracker();
    tracker.recordWordHint('hello');
    tracker.recordWordHint(' world ');
    tracker.recordWordHint('hello');

    expect(tracker.snapshot(4)).toEqual({
      hintedWordCount: 2,
      totalWordCount: 4,
      fullPhraseHint: false,
    });
  });

  it('records a full-phrase hint independently of individual word hints', () => {
    const tracker = new MssHintTracker();
    tracker.recordWordHint('word');
    tracker.recordFullPhraseHint();

    expect(tracker.snapshot(3)).toEqual({
      hintedWordCount: 1,
      totalWordCount: 3,
      fullPhraseHint: true,
    });
  });

  it('returns a detached immutable snapshot', () => {
    const tracker = new MssHintTracker();
    tracker.recordWordHint('word');
    const first = tracker.snapshot(2);
    tracker.recordWordHint('other');

    expect(first).toEqual({
      hintedWordCount: 1,
      totalWordCount: 2,
      fullPhraseHint: false,
    });
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('clears all answer metadata when reset', () => {
    const tracker = new MssHintTracker();
    tracker.recordWordHint('word');
    tracker.recordFullPhraseHint();
    tracker.reset();

    expect(tracker.snapshot(3)).toEqual({
      hintedWordCount: 0,
      totalWordCount: 3,
      fullPhraseHint: false,
    });
  });

  it('rejects a snapshot whose distinct hinted words exceed phrase word occurrences', () => {
    const tracker = new MssHintTracker();
    tracker.recordWordHint('one');
    tracker.recordWordHint('two');
    expect(() => tracker.snapshot(1)).toThrow(RangeError);
  });
});
