import type {DifficultyLevel} from './mssAlgorithm';

export type MssIntervalRange = Readonly<{
  minMss: number;
  maxMss: number;
  intervalDays: number;
}>;

const MILLISECONDS_PER_DAY = 86_400_000;

/**
 * Difficulty 2..4 do not have a per-item MSS interval; their eligibility is
 * governed by the shared minimum-repeat rule in the planner.
 *
 * Difficulty 1 uses the configured MSS band and cannot be scheduled earlier
 * than the configured minimum repeat interval.
 */
export function calculateMssIntervalMs(input: Readonly<{
  difficultyAtAnswer: DifficultyLevel;
  mss: number;
  intervalTable: readonly MssIntervalRange[];
  minimumRepeatIntervalMs: number;
}>): number {
  const {difficultyAtAnswer, mss, intervalTable, minimumRepeatIntervalMs} = input;

  if (!Number.isInteger(difficultyAtAnswer) || difficultyAtAnswer < 1 || difficultyAtAnswer > 4) {
    throw new RangeError('difficultyAtAnswer must be an integer from 1 to 4');
  }
  if (!Number.isFinite(mss) || mss < 0 || mss > 100) {
    throw new RangeError('mss must be a finite number from 0 to 100');
  }
  if (!Number.isSafeInteger(minimumRepeatIntervalMs) || minimumRepeatIntervalMs <= 0) {
    throw new RangeError('minimumRepeatIntervalMs must be a positive safe integer');
  }

  if (difficultyAtAnswer !== 1) return 0;

  if (!Array.isArray(intervalTable) || intervalTable.length === 0) {
    throw new TypeError('intervalTable must contain at least one range');
  }

  const intervalMss = Math.floor(mss);
  const match = intervalTable.find(row =>
    Number.isInteger(row.minMss) &&
    Number.isInteger(row.maxMss) &&
    row.minMss <= intervalMss &&
    intervalMss <= row.maxMss,
  );

  if (!match || !Number.isSafeInteger(match.intervalDays) || match.intervalDays <= 0) {
    throw new RangeError(`No valid interval range for MSS ${mss}`);
  }

  const intervalMs = match.intervalDays * MILLISECONDS_PER_DAY;
  if (!Number.isSafeInteger(intervalMs)) {
    throw new RangeError('Configured MSS interval exceeds the safe millisecond range');
  }

  return Math.max(intervalMs, minimumRepeatIntervalMs);
}

