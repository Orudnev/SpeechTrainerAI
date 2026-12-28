import {getInitialMss} from './mssAlgorithm';
import type {PhraseSchedulingState} from './PhraseSchedulingPolicy';

export const minItemInterval = 60000 * 2;
export const ErrorItemsTask = 'ErrorItems';
export const ErrorItemsTaskTopic = 'Err';

export function buildTaskItems<T extends PhraseSchedulingState>(input: {
  items: readonly T[];
  selectedTopics: readonly string[];
  plannedDayItemCount: number;
  isReverse: boolean;
}): T[] {
  const {items, selectedTopics, plannedDayItemCount, isReverse} = input;
  const difficulty = isReverse ? 'dfcltR' : 'dfcltF';
  const mss = isReverse ? 'mssR' : 'mssF';
  const ts = isReverse ? 'tsr' : 'tsf';
  return items.filter(item => !selectedTopics.length || selectedTopics.includes(item.topic))
    .sort((a,b) => {
      if (a[difficulty] !== b[difficulty]) return b[difficulty] - a[difficulty];
      if (a[difficulty] === 1) {
        const delta = (a[mss] ?? getInitialMss(1)) - (b[mss] ?? getInitialMss(1));
        if (delta) return delta;
      }
      return a[ts] - b[ts];
    }).slice(0, Math.max(0, plannedDayItemCount));
}
