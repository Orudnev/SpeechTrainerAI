import { getAppSettingValue, setAppSettingValue } from "../db/settings";
import { MSS, SpItem } from "../db/speechDb";
import { minItemInterval } from "./buildResultUpdate";
import {PersistenceOutcome, TrainingCommandQueue, trainingCommandQueue} from '../application/TrainingCommandQueue';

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

export function getNextTaskCursor(task: LearnTask, isReverse: boolean): number {
  const currentIndex = isReverse ? task.indr : task.indf;
  return currentIndex + 1 < task.itemUids.length ? currentIndex + 1 : 0;
}

/** Creates a persisted task-list projection without mutating the live cursor. */
export function projectTaskCursor(
  taskList: LearnTask[],
  task: LearnTask,
  isReverse: boolean,
  cursor: number,
): LearnTask[] {
  return taskList.map(candidate => {
    if (candidate !== task) return candidate;
    return isReverse ? {...candidate, indr: cursor} : {...candidate, indf: cursor};
  });
}

/** Applies a previously persisted cursor to the in-memory task state. */
function setTaskCursor(task: LearnTask, isReverse: boolean, cursor: number): void {
  if (isReverse) task.indr = cursor;
  else task.indf = cursor;
  setAppSettingValue('taskList', getAppSettingValue<LearnTask[]>('taskList'));
}

export class CursorTransitionOutcomeUnknownError extends Error {
  readonly requiresReconciliation = true;
  readonly originalError?: unknown;

  constructor(message: string, originalError?: unknown) {
    super(message);
    this.name = 'CursorTransitionOutcomeUnknownError';
    this.originalError = originalError;
  }
}

export async function advanceTaskCursorIfActive(
  task: LearnTask,
  isReverse: boolean,
  isCancelled: () => boolean,
  persistProjection: (taskList: LearnTask[], isCancelled: () => boolean) => Promise<boolean | PersistenceOutcome>,
  onPersistenceError: (error: unknown) => void,
  queue: TrainingCommandQueue = trainingCommandQueue,
): Promise<LearnTask | null> {
  return queue.run(isReverse ? 'advance-reverse-cursor' : 'advance-forward-cursor', async () => {
    if (isCancelled()) return null;
    const confirmedCursor = isReverse ? task.indr : task.indf;
    const nextCursor = getNextTaskCursor(task, isReverse);
    const taskList = getAppSettingValue<LearnTask[]>('taskList');
    const projectedTaskList = projectTaskCursor(taskList, task, isReverse, nextCursor);

    let persistenceOutcome: boolean | PersistenceOutcome;
    try {
      persistenceOutcome = await persistProjection(projectedTaskList, isCancelled);
    } catch (error) {
      onPersistenceError(error);
      if (error && typeof error === 'object' &&
        (error as {requiresReconciliation?: unknown}).requiresReconciliation === true) throw error;
      throw new CursorTransitionOutcomeUnknownError(
        'Cursor persistence failed without a confirmed commit or rollback; reconciliation is required', error,
      );
    }
    const persistenceStatus = typeof persistenceOutcome === 'boolean'
      ? (persistenceOutcome ? 'committed' : 'not-committed')
      : persistenceOutcome.status;
    if (typeof persistenceOutcome !== 'boolean' && persistenceOutcome.status === 'unknown') {
      const error = new CursorTransitionOutcomeUnknownError(
        'Cursor persistence outcome is unknown; reconciliation is required',
        persistenceOutcome.error,
      );
      onPersistenceError(error);
      throw error;
    }
    if (persistenceStatus === 'not-committed') {
      if (isCancelled()) return null;
      const error = new Error('Task cursor projection was not persisted');
      onPersistenceError(error);
      throw error;
    }

    if (isCancelled()) {
      throw new CursorTransitionOutcomeUnknownError(
        'Cursor persistence completed before cancellation was observed; reconciliation is required',
      );
    }

    const currentTaskList = getAppSettingValue<LearnTask[]>('taskList');
    const currentCursor = isReverse ? task.indr : task.indf;
    if (!currentTaskList.includes(task) || currentCursor !== confirmedCursor) {
      throw new CursorTransitionOutcomeUnknownError(
        'Task or cursor changed while its persisted projection was pending; reconciliation is required',
      );
    }

    setTaskCursor(task, isReverse, nextCursor);
    return task;
  });
}

export function GetLearnTaskUid(task:LearnTask,isReverse:boolean):string{
  const idx = isReverse?task.indr:task.indf;
  const uid = task.itemUids[idx];
  return uid;
}

export function getTaskItemIndex(allItems: SpItem[], task: LearnTask, isReverse: boolean): number {
  const itemUid = GetLearnTaskUid(task, isReverse);
  if (!itemUid) return -1;
  return allItems.findIndex(item => item.uid === itemUid);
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


export function CreateTask(
  items: SpItem[],
  plannedDayItemCount: number,
  maxFreshItemCount: number,
  isReverse = false,
): SpItem[] {
  const now = Date.now();

  const overdue = items
    .filter((item) => isOverdue(item, isReverse, now));

  const fresh = items
    .filter((item) => isFresh(item, isReverse))
    .sort((a, b) => compareByMssAndTs(a, b, isReverse))
    .slice(0, Math.max(0, maxFreshItemCount));

  const other = items
    .filter((item) => getItemType(item, isReverse, now) === "other")
    .filter(item => getCorrect(item, isReverse) > 0);

  const cmpTypes = (a: SpItem, b: SpItem) => {
    const typePriority = {
      overdue: 0,
      fresh: 1,
      other: 2,
    };
    const typeA = getItemType(a, isReverse, now);
    const typeB = getItemType(b, isReverse, now);
    const priorityDiff = typePriority[typeA] - typePriority[typeB];
    return priorityDiff;
  };

  const result = [...overdue, ...fresh, ...other]
    .filter((item, index, array) =>
      //удаление дубликатов по полю uid (на всякий cлучай )
      array.findIndex((candidate) => candidate.uid === item.uid) === index
    )
    .sort((a, b) => {
      const typeDiff = cmpTypes(a, b);
      if (typeDiff !== 0) return typeDiff;
      const mssA = MSS(a, isReverse);
      const mssB = MSS(b, isReverse);
      const mssDiff = mssA - mssB;
      if (mssDiff !== 0) {
        return mssDiff;
      }
      const ats = getTs(a, isReverse);
      const bts = getTs(b, isReverse);
      return ats - bts;
    });

  return result
    .slice(0, Math.max(0, plannedDayItemCount));
}

function wasShownToday(item: SpItem, isReverse: boolean, now: number) {
  if (getCnt(item, isReverse) === 0) return false;

  const ts = getTs(item, isReverse);
  if (ts === 0) return false;

  const dayStart = getDayStartTs(now);
  const nextDayStart = getSoonRangeTs(now);
  return ts >= dayStart && ts < nextDayStart;
}

export function getItemUid(): LearnTask {
  const taskList = getAppSettingValue<LearnTask[]>('taskList');
  const selectedTaskName = getAppSettingValue<string>('selectedTaskName')
  const selectedTaskData = taskList.find(t => t.name === selectedTaskName);
  if (!selectedTaskData) {
    throw Error(`Task ${selectedTaskName} not found`);
  }
  return selectedTaskData;
}

