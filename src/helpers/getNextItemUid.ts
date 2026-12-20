import { MSS, SpItem } from "../db/speechDb";
import { minItemInterval } from "./buildResultUpdate";

export function getInterval(item: SpItem, isReverse: boolean) {
  return isReverse ? item.intr ?? 0 : item.intf ?? 0;
}

function getTs(item: SpItem, isReverse: boolean) {
  return isReverse ? item.tsr ?? 0 : item.tsf ?? 0;
}

export function getCnt(item: SpItem, isReverse: boolean) {
  return isReverse ? item.cntr ?? 0 : item.cntf ?? 0;
}

function getCorrect(item: SpItem, isReverse: boolean) {
  return isReverse ? item.correctr ?? 0 : item.correctf ?? 0;
}

export function getStreak(item: SpItem, isReverse: boolean) {
  return isReverse ? item.streakr ?? 0 : item.streakf ?? 0;
}

function isOverdue(item: SpItem, isReverse: boolean, now: number) {
  if (getCnt(item, isReverse) === 0) return false;
  if (getTs(item, isReverse) === 0) return false;
  return now >= getTs(item, isReverse) + getInterval(item, isReverse);
}

function isFresh(item: SpItem, isReverse: boolean) {
  return getInterval(item, isReverse) <= minItemInterval;
}

function isSoon(item: SpItem, isReverse: boolean, now: number, limit: number) {
  const interval = getInterval(item, isReverse);
  if (interval <= minItemInterval) return false;

  const next = getTs(item, isReverse) + interval;
  return next > now && next <= limit;
}

function compareByMssAndTs(a: SpItem, b: SpItem, isReverse: boolean) {
  const mssDiff = MSS(a, isReverse) - MSS(b, isReverse);
  if (mssDiff !== 0) return mssDiff;

  return getTs(a, isReverse) - getTs(b, isReverse);
}

export function clamp(value: number, minValue: number, maxValue: number) {
  if (value < minValue) return minValue;
  if (value > maxValue) return maxValue;
  return value;
}

function getDayStartTs(ts: number): number {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function getSoonRangeTs(ts: number, dayCount: number = 1): number {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + dayCount);
  return date.getTime();
}

export function getNextDayStartTs(ts: number): number {
  return getSoonRangeTs(ts, 1);
}

/** Legacy scheduling helper retained for consumers/tests outside Task cursor navigation. */
export function getNextItemUid(
  allItems: SpItem[],
  isReverse = false,
  currentItemUid = '',
  maxNewItemCount = 15,
): string {
  const now = Date.now();
  const overdue = allItems.filter(item => item.uid !== currentItemUid && isOverdue(item, isReverse, now));
  if (overdue.length) {
    overdue.sort((a, b) => {
      const byScore = MSS(a, isReverse) - MSS(b, isReverse);
      if (byScore) return byScore;
      const byInterval = getInterval(a, isReverse) - getInterval(b, isReverse);
      return byInterval || getTs(a, isReverse) - getTs(b, isReverse);
    });
    return overdue[0].uid;
  }

  const shownToday = allItems.filter(item => wasShownToday(item, isReverse, now)).length;
  const fresh = allItems.filter(item => item.uid !== currentItemUid && isFresh(item, isReverse));
  fresh.sort((a, b) => getCorrect(a, isReverse) - getCorrect(b, isReverse) ||
    getStreak(a, isReverse) - getStreak(b, isReverse) ||
    getCnt(a, isReverse) - getCnt(b, isReverse) || getTs(a, isReverse) - getTs(b, isReverse));
  const repeat = fresh.find(item => getTs(item, isReverse) > 0 && now - getTs(item, isReverse) > minItemInterval);
  if (repeat) return repeat.uid;
  if (shownToday < maxNewItemCount) {
    const unseen = fresh.filter(item => !wasShownToday(item, isReverse, now));
    if (unseen.length) return unseen[Math.floor(Math.random() * unseen.length)].uid;
  }

  const soon = allItems.filter(item => item.uid !== currentItemUid &&
    isSoon(item, isReverse, now, getNextDayStartTs(now)));
  if (soon.length) {
    soon.sort((a, b) => MSS(a, isReverse) - MSS(b, isReverse));
    return soon[0].uid;
  }
  if (shownToday >= maxNewItemCount) return '';
  const maintenance = allItems.filter(item => MSS(item, isReverse) > 80);
  if (maintenance.length) return maintenance[Math.floor(Math.random() * maintenance.length)].uid;
  const fallback = allItems.filter(item => item.uid !== currentItemUid);
  if (!fallback.length) return '';
  return fallback[Math.floor(Math.random() * fallback.length)].uid;
}

export type TItemType = "overdue" | "fresh" | "other";

export type TaskDisplayItem = Pick<SpItem, "uid" | "a"  > & {
  mss: number;
  itmType: TItemType;
  scheduledTime:Date;
};

export type LearnTask = {
  name: string;
  selectedTopics: string[];
  plannedDayItemCount: number;
  maxFreshItemCount: number;
  itemUids: string[];
  indf: number;
  indr: number;
}

export function GetLearnTaskUid(task:LearnTask,isReverse:boolean):string{
  const idx = isReverse?task.indr:task.indf;
  const uid = task.itemUids[idx];
  return uid;
}

export function getItemType(item: SpItem, isReverse: boolean, now: number): TItemType {
  if (isOverdue(item, isReverse, now)) return "overdue";
  if (isFresh(item, isReverse)) return "fresh";
  return "other";
}

export function convertToTaskDisplayItem(item: SpItem, isReverse: boolean, now: number): TaskDisplayItem {
  const result = { ...item, mss: Math.round((MSS(item, isReverse) * 100)) / 100, itmType: getItemType(item, isReverse, now), scheduledTime: new Date(getTs(item, isReverse) + getInterval(item, isReverse)) };
  return result;
}
function wasShownToday(item: SpItem, isReverse: boolean, now: number) {
  if (getCnt(item, isReverse) === 0) return false;

  const ts = getTs(item, isReverse);
  if (ts === 0) return false;

  const dayStart = getDayStartTs(now);
  const nextDayStart = getSoonRangeTs(now);
  return ts >= dayStart && ts < nextDayStart;
}

