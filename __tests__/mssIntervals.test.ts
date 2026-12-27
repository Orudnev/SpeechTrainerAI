import {describe, expect, it} from '@jest/globals';
import {calculateMssIntervalMs} from '../src/tasks/mssIntervals';

const intervals = [
  {minMss: 0, maxMss: 19, intervalDays: 1},
  {minMss: 20, maxMss: 39, intervalDays: 7},
  {minMss: 40, maxMss: 59, intervalDays: 21},
  {minMss: 60, maxMss: 79, intervalDays: 45},
  {minMss: 80, maxMss: 100, intervalDays: 90},
] as const;
const minimumRepeatIntervalMs = 120_000;
const day = 86_400_000;

describe('calculateMssIntervalMs', () => {
  it.each([
    [0, 1],
    [0.5, 1],
    [19, 1],
    [19.5, 1],
    [19.999, 1],
    [20, 7],
    [20.5, 7],
    [39, 7],
    [39.5, 7],
    [39.999, 7],
    [40, 21],
    [59, 21],
    [59.5, 21],
    [59.999, 21],
    [60, 45],
    [79, 45],
    [79.5, 45],
    [79.999, 45],
    [80, 90],
    [99.999, 90],
    [100, 90],
  ] as const)('maps MSS %f to the configured Difficulty 1 interval', (mss, days) => {
    expect(calculateMssIntervalMs({
      difficultyAtAnswer: 1,
      mss,
      intervalTable: intervals,
      minimumRepeatIntervalMs,
    })).toBe(days * day);
  });

  it.each([2, 3, 4] as const)(
    'does not store an individual MSS interval for Difficulty %i',
    difficultyAtAnswer => {
      expect(calculateMssIntervalMs({
        difficultyAtAnswer,
        mss: 90,
        intervalTable: intervals,
        minimumRepeatIntervalMs,
      })).toBe(0);
    },
  );

  it('clamps a configured Difficulty 1 interval to the shared minimum', () => {
    expect(calculateMssIntervalMs({
      difficultyAtAnswer: 1,
      mss: 10,
      intervalTable: [{minMss: 0, maxMss: 100, intervalDays: 1}],
      minimumRepeatIntervalMs: 2 * day,
    })).toBe(2 * day);
  });

  it('rejects an MSS outside the supported range', () => {
    expect(() => calculateMssIntervalMs({
      difficultyAtAnswer: 1,
      mss: 101,
      intervalTable: intervals,
      minimumRepeatIntervalMs,
    })).toThrow(RangeError);
  });

  it('rejects a missing MSS band', () => {
    expect(() => calculateMssIntervalMs({
      difficultyAtAnswer: 1,
      mss: 50,
      intervalTable: [{minMss: 0, maxMss: 20, intervalDays: 1}],
      minimumRepeatIntervalMs,
    })).toThrow(RangeError);
  });
});
