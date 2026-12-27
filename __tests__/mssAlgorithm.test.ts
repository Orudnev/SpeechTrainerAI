import {describe, expect, it} from '@jest/globals';
import {
  AUTOMATIC_DIFFICULTY_RULES,
  calculateMssAnswer,
  calculateNextMss,
  getDifficultyAfterMss,
  getInitialMss,
  getMaximumMss,
  type DifficultyLevel,
  type MssHintSnapshot,
} from '../src/tasks/mssAlgorithm';

const noHints = {
  hintedWordCount: 0,
  totalWordCount: 5,
  fullPhraseHint: false,
} as const;

function answer(
  difficultyAtAnswer: DifficultyLevel,
  previousMss: number | null = null,
  hints: MssHintSnapshot = noHints,
  automaticDifficultyAdjustmentEnabled = false,
) {
  return calculateMssAnswer({
    difficultyAtAnswer,
    previousMss,
    hints,
    automaticDifficultyAdjustmentEnabled,
  });
}

describe('MSS parameters', () => {
  it.each([
    [4, 5, 50],
    [3, 15, 70],
    [2, 30, 90],
    [1, 50, 100],
  ] as const)(
    'uses the agreed initial MSS and upper bound for Difficulty %i',
    (difficulty, initialMss, maximumMss) => {
      expect(getInitialMss(difficulty)).toBe(initialMss);
      expect(getMaximumMss(difficulty)).toBe(maximumMss);
    },
  );

  it('keeps all automatic adjustment thresholds in one exported definition', () => {
    expect(AUTOMATIC_DIFFICULTY_RULES).toEqual({
      1: {whenMssAtOrBelow: 40, difficultyAtOrBelow: 2},
      2: {
        whenMssAtOrAbove: 75,
        difficultyAtOrAbove: 1,
        whenMssAtOrBelow: 30,
        difficultyAtOrBelow: 3,
      },
      3: {
        whenMssAtOrAbove: 55,
        difficultyAtOrAbove: 2,
        whenMssAtOrBelow: 15,
        difficultyAtOrBelow: 4,
      },
      4: {whenMssAtOrAbove: 35, difficultyAtOrAbove: 3},
    });
  });
});

describe('calculateNextMss', () => {
  it.each([
    [4, 5, 10],
    [3, 15, 20],
    [2, 30, 35],
    [1, 50, 55],
  ] as const)(
    'starts from the Difficulty-specific initial value and adds five without hints (D=%i)',
    (difficulty, initialMss, expectedMss) => {
      expect(calculateNextMss({
        difficulty,
        previousMss: null,
        hints: noHints,
      })).toBe(expectedMss);
      expect(getInitialMss(difficulty)).toBe(initialMss);
    },
  );

  it('adds five to the previous current MSS rather than using historical values', () => {
    expect(calculateNextMss({
      difficulty: 3,
      previousMss: 42,
      hints: noHints,
    })).toBe(47);
  });

  it('applies the word-hint coefficient using distinct hinted words over all word occurrences', () => {
    expect(calculateNextMss({
      difficulty: 1,
      previousMss: 40,
      hints: {
        hintedWordCount: 2,
        totalWordCount: 4,
        fullPhraseHint: false,
      },
    })).toBe(30);
  });

  it('applies a maximum 50 percent penalty when every word was hinted', () => {
    expect(calculateNextMss({
      difficulty: 1,
      previousMss: 40,
      hints: {
        hintedWordCount: 4,
        totalWordCount: 4,
        fullPhraseHint: false,
      },
    })).toBe(20);
  });

  it('does not apply an extra word-hint penalty when the full phrase was revealed', () => {
    expect(calculateNextMss({
      difficulty: 1,
      previousMss: 40,
      hints: {
        hintedWordCount: 3,
        totalWordCount: 5,
        fullPhraseHint: true,
      },
    })).toBe(10);
  });

  it('preserves fractional MSS results instead of rounding an unspecified precision rule', () => {
    expect(calculateNextMss({
      difficulty: 1,
      previousMss: 5,
      hints: {
        hintedWordCount: 1,
        totalWordCount: 3,
        fullPhraseHint: false,
      },
    })).toBeCloseTo(5 * (1 - 0.5 / 3));
  });

  it.each([
    [4, 49, 50],
    [3, 69, 70],
    [2, 89, 90],
    [1, 99, 100],
  ] as const)(
    'clamps an increase at the upper bound for Difficulty %i',
    (difficulty, previousMss, expected) => {
      expect(calculateNextMss({
        difficulty,
        previousMss,
        hints: noHints,
      })).toBe(expected);
    },
  );

  it('applies the current Difficulty upper bound after a Difficulty change', () => {
    expect(calculateNextMss({
      difficulty: 4,
      previousMss: 85,
      hints: noHints,
    })).toBe(50);
  });

  it('does not require the previous MSS to be within the new Difficulty upper bound', () => {
    expect(calculateNextMss({
      difficulty: 4,
      previousMss: 70,
      hints: {
        hintedWordCount: 0,
        totalWordCount: 5,
        fullPhraseHint: true,
      },
    })).toBe(17.5);
  });

  it.each([
    {hintedWordCount: -1, totalWordCount: 5, fullPhraseHint: false},
    {hintedWordCount: 6, totalWordCount: 5, fullPhraseHint: false},
    {hintedWordCount: 1.5, totalWordCount: 5, fullPhraseHint: false},
    {hintedWordCount: 1, totalWordCount: 0, fullPhraseHint: false},
    {hintedWordCount: 0, totalWordCount: 5, fullPhraseHint: 1 as unknown as boolean},
  ])('rejects an invalid hint snapshot %j', hints => {
    expect(() => calculateNextMss({
      difficulty: 2,
      previousMss: 30,
      hints,
    })).toThrow();
  });

  it.each([-1, 100.1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects an invalid previous MSS (%s)',
    previousMss => {
      expect(() => calculateNextMss({
        difficulty: 2,
        previousMss,
        hints: noHints,
      })).toThrow(RangeError);
    },
  );

  it('rejects a Difficulty value outside 1..4', () => {
    expect(() => calculateNextMss({
      difficulty: 5 as DifficultyLevel,
      previousMss: 10,
      hints: noHints,
    })).toThrow(RangeError);
  });
});

describe('automatic Difficulty adjustment', () => {
  it.each([
    [4, 34, 4],
    [4, 35, 3],
    [3, 54, 3],
    [3, 55, 2],
    [3, 16, 3],
    [3, 15, 4],
    [2, 74, 2],
    [2, 75, 1],
    [2, 31, 2],
    [2, 30, 3],
    [1, 41, 1],
    [1, 40, 2],
  ] as const)(
    'uses inclusive thresholds for Difficulty %i and MSS %i',
    (difficulty, mss, expectedDifficulty) => {
      expect(getDifficultyAfterMss(difficulty, mss, true)).toBe(expectedDifficulty);
    },
  );

  it('does not adjust Difficulty when the application-wide setting is disabled', () => {
    expect(getDifficultyAfterMss(4, 50, false)).toBe(4);
    expect(getDifficultyAfterMss(3, 0, false)).toBe(3);
    expect(getDifficultyAfterMss(1, 0, false)).toBe(1);
  });

  it('performs only one adjacent transition for a completed answer', () => {
    expect(getDifficultyAfterMss(4, 50, true)).toBe(3);
    expect(getDifficultyAfterMss(3, 70, true)).toBe(2);
    expect(getDifficultyAfterMss(2, 90, true)).toBe(1);
  });

  it('rejects an MSS outside the supported scale', () => {
    expect(() => getDifficultyAfterMss(2, 101, true)).toThrow(RangeError);
  });
});

describe('calculateMssAnswer', () => {
  it('returns the Difficulty snapshot used for MSS separately from the resulting Difficulty', () => {
    const result = answer(4, 45, noHints, true);

    expect(result).toEqual({
      difficultyAtAnswer: 4,
      previousMss: 45,
      mss: 50,
      difficultyAfterAnswer: 3,
    });
  });

  it('does not recalculate or re-clamp MSS after automatic Difficulty adjustment', () => {
    const result = answer(1, 10, {
      hintedWordCount: 0,
      totalWordCount: 5,
      fullPhraseHint: true,
    }, true);

    expect(result).toEqual({
      difficultyAtAnswer: 1,
      previousMss: 10,
      mss: 2.5,
      difficultyAfterAnswer: 2,
    });
  });

  it('uses the initial MSS belonging to the Difficulty of the current answer', () => {
    expect(answer(2, null, noHints, false)).toEqual({
      difficultyAtAnswer: 2,
      previousMss: 30,
      mss: 35,
      difficultyAfterAnswer: 2,
    });
  });
});
