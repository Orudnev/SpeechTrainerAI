import type {SpItem} from '../db/speechDb';
import {getTaskMss} from './taskScoring';

export const minItemInterval = 60000 * 2;

export const ErrorItemsTask = 'ErrorItems';
export const ErrorItemsTaskTopic = 'Err';

export type TaskBuildInput = {
  items: SpItem[];
  selectedTopics: string[];
  errorItemUids: string[];
  plannedDayItemCount: number;
  maxFreshItemCount: number;
  isReverse: boolean;
  now: number;
};

/** Builds task content from an explicit snapshot of all required inputs. */
export function buildTaskItems(input: TaskBuildInput): SpItem[] {
  const {
    items,
    selectedTopics,
    errorItemUids,
    plannedDayItemCount,
    maxFreshItemCount,
    isReverse,
    now,
  } = input;

  const selectedItems = selectedTopics.includes(ErrorItemsTaskTopic)
    ? items.filter(item => errorItemUids.includes(item.uid))
    : items.filter(
        item =>
          selectedTopics.length === 0 || selectedTopics.includes(item.topic),
      );

  return createTaskDomainItems(
    selectedItems,
    plannedDayItemCount,
    maxFreshItemCount,
    isReverse,
    now,
  );
}

function getInterval(item: SpItem, isReverse: boolean) {
  return isReverse ? item.intr ?? 0 : item.intf ?? 0;
}

function getTs(item: SpItem, isReverse: boolean) {
  return isReverse ? item.tsr ?? 0 : item.tsf ?? 0;
}

function getCorrect(item: SpItem, isReverse: boolean) {
  return isReverse ? item.correctr ?? 0 : item.correctf ?? 0;
}

function isOverdue(item: SpItem, isReverse: boolean, now: number) {
  if (
    (isReverse ? item.cntr ?? 0 : item.cntf ?? 0) === 0 ||
    getTs(item, isReverse) === 0
  ) {
    return false;
  }
  return now >= getTs(item, isReverse) + getInterval(item, isReverse);
}

function isFresh(item: SpItem, isReverse: boolean) {
  return getInterval(item, isReverse) <= minItemInterval;
}

function getItemType(item: SpItem, isReverse: boolean, now: number) {
  if (isOverdue(item, isReverse, now)) {
    return 'overdue';
  }
  if (isFresh(item, isReverse)) {
    return 'fresh';
  }
  return 'other';
}

function compareByMssAndTs(a: SpItem, b: SpItem, isReverse: boolean) {
  const mssDiff = getTaskMss(a, isReverse) - getTaskMss(b, isReverse);
  return mssDiff || getTs(a, isReverse) - getTs(b, isReverse);
}

export function createTaskDomainItems(
  items: SpItem[],
  plannedDayItemCount: number,
  maxFreshItemCount: number,
  isReverse: boolean,
  now: number,
): SpItem[] {
  const overdue = items.filter(item => isOverdue(item, isReverse, now));
  const fresh = items
    .filter(item => isFresh(item, isReverse))
    .sort((a, b) => compareByMssAndTs(a, b, isReverse))
    .slice(0, Math.max(0, maxFreshItemCount));
  const other = items
    .filter(item => getItemType(item, isReverse, now) === 'other')
    .filter(item => getCorrect(item, isReverse) > 0);
  const typePriority = {overdue: 0, fresh: 1, other: 2} as const;
  return [...overdue, ...fresh, ...other]
    .filter(
      (item, index, array) =>
        array.findIndex(candidate => candidate.uid === item.uid) === index,
    )
    .sort((a, b) => {
      const priorityDiff =
        typePriority[getItemType(a, isReverse, now)] -
        typePriority[getItemType(b, isReverse, now)];
      if (priorityDiff) {
        return priorityDiff;
      }
      const mssDiff = getTaskMss(a, isReverse) - getTaskMss(b, isReverse);
      return mssDiff || getTs(a, isReverse) - getTs(b, isReverse);
    })
    .slice(0, Math.max(0, plannedDayItemCount));
}
