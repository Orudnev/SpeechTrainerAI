import type {SpItem} from '../db/speechDb';

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

/** Pure score calculation shared by task selection and the legacy DB API. */
export function getTaskMss(row: SpItem, isReverse = false) {
  const correct = (isReverse ? row.correctr : row.correctf) ?? 0;
  const dw = (isReverse ? row.dwr : row.dwf) ?? 0;
  const streak = (isReverse ? row.streakr : row.streakf) ?? 0;
  const count = (isReverse ? row.cntr : row.cntf) ?? 0;
  if (count === 0) {
    return 0;
  }

  const interval = (isReverse ? row.intr : row.intf) ?? 0;
  const accuracy = (correct + 1) / (count + 2);
  const speedFactor = clamp(1 - dw / 800, 0.3, 1);
  const days = interval / 86400000;
  const intervalFactor = clamp(Math.log2(days + 1) / 5, 0.3, 1);
  const stabilityFactor = clamp(0.5 + streak / 20, 0.5, 1);
  return (
    100 *
    accuracy *
    (0.5 + 0.5 * speedFactor) *
    intervalFactor *
    stabilityFactor
  );
}
