export type DifficultyLevel = 1 | 2 | 3 | 4;

export type MssHintSnapshot = Readonly<{
  /** Number of distinct phrase words for which a hint was requested. */
  hintedWordCount: number;
  /** Total word occurrences in the original phrase, including repetitions. */
  totalWordCount: number;
  /** Whether the complete phrase was revealed during this answer. */
  fullPhraseHint: boolean;
}>;

export type MssHistoryRecord = Readonly<MssHintSnapshot & {
  answeredAt: number;
  direction: 'forward' | 'reverse';
  difficulty: DifficultyLevel;
  mss: number;
}>;

export type MssAnswerInput = Readonly<{
  /** Difficulty used to calculate this answer; later adjustment does not rewrite it. */
  difficultyAtAnswer: DifficultyLevel;
  /** Previous persisted MSS for this direction, or null/undefined before its first answer. */
  previousMss: number | null | undefined;
  hints: MssHintSnapshot;
  /** One application-wide setting, shared by Forward and Reverse. */
  automaticDifficultyAdjustmentEnabled: boolean;
}>;

export type MssAnswerResult = Readonly<{
  difficultyAtAnswer: DifficultyLevel;
  previousMss: number;
  mss: number;
  difficultyAfterAnswer: DifficultyLevel;
}>;

type DifficultyBounds = Readonly<{
  initialMss: number;
  maximumMss: number;
}>;

type DifficultyAdjustmentRule = Readonly<{
  whenMssAtOrAbove?: number;
  difficultyAtOrAbove?: DifficultyLevel;
  whenMssAtOrBelow?: number;
  difficultyAtOrBelow?: DifficultyLevel;
}>;

/**
 * Initial values and upper bounds are defined together so every MSS calculation
 * uses one authoritative set of Difficulty-specific parameters.
 */
export const MSS_DIFFICULTY_BOUNDS: Readonly<Record<DifficultyLevel, DifficultyBounds>> =
  Object.freeze({
    1: Object.freeze({initialMss: 50, maximumMss: 100}),
    2: Object.freeze({initialMss: 30, maximumMss: 90}),
    3: Object.freeze({initialMss: 15, maximumMss: 70}),
    4: Object.freeze({initialMss: 5, maximumMss: 50}),
  });

/**
 * All automatic Difficulty thresholds live in this single definition.
 * Upper MSS thresholds reduce Difficulty; lower MSS thresholds increase it.
 */
export const AUTOMATIC_DIFFICULTY_RULES: Readonly<
  Record<DifficultyLevel, DifficultyAdjustmentRule>
> = Object.freeze({
  1: Object.freeze({whenMssAtOrBelow: 40, difficultyAtOrBelow: 2}),
  2: Object.freeze({
    whenMssAtOrAbove: 75,
    difficultyAtOrAbove: 1,
    whenMssAtOrBelow: 30,
    difficultyAtOrBelow: 3,
  }),
  3: Object.freeze({
    whenMssAtOrAbove: 55,
    difficultyAtOrAbove: 2,
    whenMssAtOrBelow: 15,
    difficultyAtOrBelow: 4,
  }),
  4: Object.freeze({whenMssAtOrAbove: 35, difficultyAtOrAbove: 3}),
});

const MSS_GROWTH_WITHOUT_HINTS = 5;
const WORD_HINT_MAX_PENALTY = 0.5;
const FULL_PHRASE_HINT_FACTOR = 0.25;

function assertDifficulty(value: number): asserts value is DifficultyLevel {
  if (!Number.isInteger(value) || value < 1 || value > 4) {
    throw new RangeError(`Difficulty must be an integer from 1 to 4; received ${value}`);
  }
}

function assertMss(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new RangeError(`MSS must be a finite number from 0 to 100; received ${value}`);
  }
}

function assertHintSnapshot(hints: MssHintSnapshot): void {
  if (
    !Number.isSafeInteger(hints.totalWordCount) ||
    hints.totalWordCount <= 0
  ) {
    throw new RangeError('totalWordCount must be a positive safe integer');
  }

  if (
    !Number.isSafeInteger(hints.hintedWordCount) ||
    hints.hintedWordCount < 0 ||
    hints.hintedWordCount > hints.totalWordCount
  ) {
    throw new RangeError(
      'hintedWordCount must be an integer from 0 to totalWordCount',
    );
  }

  if (typeof hints.fullPhraseHint !== 'boolean') {
    throw new TypeError('fullPhraseHint must be a boolean');
  }
}

export function getInitialMss(difficulty: DifficultyLevel): number {
  assertDifficulty(difficulty);
  return MSS_DIFFICULTY_BOUNDS[difficulty].initialMss;
}

export function getMaximumMss(difficulty: DifficultyLevel): number {
  assertDifficulty(difficulty);
  return MSS_DIFFICULTY_BOUNDS[difficulty].maximumMss;
}

/**
 * Calculates the next MSS from the previous value for one direction.
 *
 * The caller must provide a hint snapshot from the same completed answer.
 * Word counts refer to the original phrase: H is the number of distinct
 * hinted words, while L counts every word occurrence, including repetitions.
 * Fractional MSS values are preserved; this function does not round.
 */
export function calculateNextMss(input: Readonly<{
  difficulty: DifficultyLevel;
  previousMss: number | null | undefined;
  hints: MssHintSnapshot;
}>): number {
  const {difficulty, previousMss, hints} = input;
  assertDifficulty(difficulty);
  assertHintSnapshot(hints);

  const currentMss = previousMss == null
    ? getInitialMss(difficulty)
    : previousMss;
  assertMss(currentMss);

  let rawMss: number;
  if (hints.fullPhraseHint) {
    // A complete-phrase hint supersedes any individual-word hint penalty.
    rawMss = currentMss * FULL_PHRASE_HINT_FACTOR;
  } else if (hints.hintedWordCount > 0) {
    const hintedWordRatio = hints.hintedWordCount / hints.totalWordCount;
    const hintFactor = 1 - WORD_HINT_MAX_PENALTY * hintedWordRatio;
    rawMss = currentMss * hintFactor;
  } else {
    rawMss = currentMss + MSS_GROWTH_WITHOUT_HINTS;
  }

  return Math.min(
    getMaximumMss(difficulty),
    Math.max(0, rawMss),
  );
}

/**
 * Returns the Difficulty after one threshold check.
 *
 * The function intentionally performs at most one adjacent-level transition.
 * It does not re-evaluate the thresholds for the returned Difficulty.
 */
export function getDifficultyAfterMss(
  difficulty: DifficultyLevel,
  mss: number,
  automaticAdjustmentEnabled: boolean,
): DifficultyLevel {
  assertDifficulty(difficulty);
  assertMss(mss);

  if (!automaticAdjustmentEnabled) return difficulty;

  const rule = AUTOMATIC_DIFFICULTY_RULES[difficulty];
  if (
    rule.whenMssAtOrAbove !== undefined &&
    mss >= rule.whenMssAtOrAbove
  ) {
    return rule.difficultyAtOrAbove!;
  }

  if (
    rule.whenMssAtOrBelow !== undefined &&
    mss <= rule.whenMssAtOrBelow
  ) {
    return rule.difficultyAtOrBelow!;
  }

  return difficulty;
}

/**
 * Applies the agreed answer-processing order for MSS and automatic Difficulty:
 * calculate MSS for the Difficulty snapshot, then check one automatic threshold.
 *
 * Interval calculation and persistence intentionally remain outside this pure
 * domain function and are handled by their respective application stages.
 */
export function calculateMssAnswer(input: MssAnswerInput): MssAnswerResult {
  const {difficultyAtAnswer, previousMss, hints, automaticDifficultyAdjustmentEnabled} = input;
  assertDifficulty(difficultyAtAnswer);

  const resolvedPreviousMss = previousMss == null
    ? getInitialMss(difficultyAtAnswer)
    : previousMss;
  assertMss(resolvedPreviousMss);

  const mss = calculateNextMss({
    difficulty: difficultyAtAnswer,
    previousMss: resolvedPreviousMss,
    hints,
  });
  const difficultyAfterAnswer = getDifficultyAfterMss(
    difficultyAtAnswer,
    mss,
    automaticDifficultyAdjustmentEnabled,
  );

  return Object.freeze({
    difficultyAtAnswer,
    previousMss: resolvedPreviousMss,
    mss,
    difficultyAfterAnswer,
  });
}
