import {initSpeechDb, openSpeechDb} from './speechDb';
import {SQLiteDatabase, SQLiteTransaction} from 'react-native-sqlite-storage';
import { TDiagramPeriodName } from '../helpers/statistics';
import { LearnTask } from '../helpers/getNextItemUid';
import { dataRows } from '../debug/testPhraseData';

const defaultTaskSelectedTopics = Array.from(
  new Set(
    dataRows.data
      .map(row => row.SheetName)
      .filter((topic): topic is string => typeof topic === 'string' && !!topic),
  ),
);

const defaultTaskItemUids = dataRows.data
  .map(row => row.Uid)
  .filter((uid): uid is string => typeof uid === 'string' && !!uid);

export type TSettingName =
  | 'fullAccess'
  | 'asrModelType'
  | 'openAiApiKey'
  | 'reverseMode'
  | 'rowsCloudDataSource'
  | 'groupingPeriod' 
  | 'groupingScope' // phrase|current topic|all selected topics  grouping for statistics diagram
  | 'taskList'
  | 'selectedTaskName'
  | 'synonyms'
export type TServiceCommandName = 'downloadRowsFromCloud' | 'uploadRowsToCloud';


export type TsettingsItem = {
  name: TSettingName;
  value?: any;
  defaultValue: any;
  needAdvancedRights?: boolean;
};

export const AppSettings: TsettingsItem[] = [
  {
    name: 'fullAccess',
    defaultValue: false,
  },
  {
    name: 'asrModelType',
    defaultValue: 'vosk',
  },
  {
    name: 'openAiApiKey',
    defaultValue: '',
  },
  {
    name: 'reverseMode',
    defaultValue: false,
  },
  {
    name: 'rowsCloudDataSource',
    defaultValue: '',
    needAdvancedRights: true,
  },
  {
    name:'groupingPeriod',
    defaultValue: '1 minute',
    needAdvancedRights: false
  },
  {
    name:'groupingScope',
    defaultValue: 'Phrase',
    needAdvancedRights: false
  },
  {
    name: 'taskList',
    defaultValue: [{
      name: 'Default Task',
      selectedTopics: defaultTaskSelectedTopics,
      itemUids: defaultTaskItemUids,
      plannedDayItemCount: 30,
      maxFreshItemCount: 10,
      indf:0,
      indr:0
    }] as LearnTask [],
  },
  {
    name: 'selectedTaskName',
    defaultValue: 'Default Task',
  },
  {
    name: 'synonyms',
    defaultValue:[["he's", "he is"]]
  }
];

function getAppSettingOrFail(name: TSettingName): TsettingsItem {
  const found = AppSettings.find(setting => setting.name === name);
  if (!found) {
    throw new Error(`Unknown setting: ${name}`);
  }

  return found;
}

function isLearnTask(value: any): value is LearnTask {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof value.name === 'string' &&
    (!('selectedTopics' in value) || Array.isArray(value.selectedTopics)) &&
    Array.isArray(value.itemUids) &&
    value.itemUids.every((uid: unknown) => typeof uid === 'string') &&
    (!('indf' in value) || typeof value.indf === 'number') &&
    (!('indr' in value) || typeof value.indr === 'number'),
  );
}

function normalizeTaskList(
  value: any,
  defaultValue: LearnTask[],
  legacySelectedTopics: string[] = [],
): LearnTask[] {
  if (!Array.isArray(value)) {
    return defaultValue.map(task => ({
      ...task,
      selectedTopics: [...task.selectedTopics],
      indf: task.indf ?? 0,
      indr: task.indr ?? 0,
      itemUids: [...task.itemUids],
    }));
  }

  const normalized = value.filter(isLearnTask).map(task => ({
    name: task.name,
    selectedTopics: Array.isArray(task.selectedTopics)
      ? task.selectedTopics.filter((topic: unknown) => typeof topic === 'string')
      : [...legacySelectedTopics],
    plannedDayItemCount:task.plannedDayItemCount,
    maxFreshItemCount:task.maxFreshItemCount,
    indf: typeof task.indf === 'number' ? task.indf : 0,
    indr: typeof task.indr === 'number' ? task.indr : 0,
    itemUids: [...task.itemUids]    
  }));

  return normalized.length > 0
    ? normalized
    : defaultValue.map(task => ({
      ...task,
      selectedTopics: [...task.selectedTopics],
      indf: task.indf ?? 0,
      indr: task.indr ?? 0,
      itemUids: [...task.itemUids],
    }));
}

function normalizeSelectedTask(value: any, taskList: LearnTask[], defaultValue: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    return defaultValue;
  }

  return taskList.some(task => task.name === value) ? value : defaultValue;
}

function applySettingsFromObject(payload: Record<string, any>) {
  const defaultTaskList = getAppSettingOrFail('taskList').defaultValue as LearnTask[];
  const legacySelectedTopics = Array.isArray(payload.selectedTopics)
    ? payload.selectedTopics.filter((topic: unknown) => typeof topic === 'string')
    : [];
  const taskList = normalizeTaskList(
    payload.taskList,
    defaultTaskList,
    legacySelectedTopics,
  );

  for (const item of AppSettings) {
    if (item.name === 'taskList') {
      item.value = taskList;
      continue;
    }

    if (item.name === 'selectedTaskName') {
      item.value = normalizeSelectedTask(
        payload.selectedTaskName ?? payload.selectedTask,
        taskList,
        item.defaultValue,
      );
      continue;
    }

    item.value = payload[item.name] ?? item.defaultValue;
  }
}

function normalizeSettingValueByDefaultValue(
  value: any,
  defaultValue: any,
): any {
  if (value == null) {
    return defaultValue;
  }

  if (Array.isArray(defaultValue)) {
    return Array.isArray(value) ? value : defaultValue;
  }

  const defaultType = typeof defaultValue;
  if (
    defaultType === 'boolean' ||
    defaultType === 'string' ||
    defaultType === 'number'
  ) {
    return typeof value === defaultType ? value : defaultValue;
  }

  return value;
}

export function getAppSettingValue<T = any>(name: TSettingName): T {  
  const setting = getAppSettingOrFail(name);
  const result = normalizeSettingValueByDefaultValue(
    setting.value,
    setting.defaultValue,
  ) as T;
  return result;
}

export function getSelectedTask():LearnTask|undefined{
  const selTaskName = getAppSettingValue<string>('selectedTaskName');
  const selTaskData = getAppSettingValue<LearnTask[]>('taskList').find(t=>t.name === selTaskName);
  if(selTaskData){
    return selTaskData;
  } else {
    return undefined;
  }    
}

export function setAppSettingValue(name: TSettingName, value: any) {
  const setting = getAppSettingOrFail(name);
  setting.value = value;
}

export function applyAppSettingsPayload(payload: unknown) {
  if (Array.isArray(payload)) {
    const nextPayload: Partial<Record<TSettingName, any>> = {};

    for (const item of payload) {
      if (!item || typeof item !== 'object') {
        continue;
      }

      const name = (item as TsettingsItem).name;
      if (!name || !AppSettings.some(setting => setting.name === name)) {
        continue;
      }

      nextPayload[name] =
        Object.prototype.hasOwnProperty.call(item, 'value')
          ? (item as TsettingsItem).value
          : (item as TsettingsItem).defaultValue;
    }

    applySettingsFromObject(nextPayload as Record<string, any>);
    return;
  }

  if (payload && typeof payload === 'object') {
    applySettingsFromObject(payload as Record<string, any>);
    return;
  }

  applySettingsFromObject({});
}

function buildSettingsObjectFromMemory(
  taskListOverride?: LearnTask[],
  selectedTaskNameOverride?: string,
): Record<TSettingName, any> {
  const nextPayload = {} as Record<TSettingName, any>;
  const taskListSetting = getAppSettingOrFail('taskList');
  const normalizedTaskList = normalizeTaskList(
    taskListOverride ?? taskListSetting.value,
    taskListSetting.defaultValue as LearnTask[],
  );

  for (const item of AppSettings) {
    if (item.name === 'taskList') {
      nextPayload[item.name] = normalizedTaskList;
      continue;
    }

    if (item.name === 'selectedTaskName') {
      nextPayload[item.name] = normalizeSelectedTask(
        selectedTaskNameOverride ?? item.value,
        normalizedTaskList,
        item.defaultValue,
      );
      continue;
    }

    nextPayload[item.name] = item.value ?? item.defaultValue;
  }

  return nextPayload;
}

export async function loadAppSettingsFromDb() {
  await initSpeechDb();
  const db = await openSpeechDb();

  const res = await db.executeSql(
    `SELECT settings FROM appSettings ORDER BY rowid DESC LIMIT 1;`,
  );

  if (res[0].rows.length === 0) {
    applySettingsFromObject({});
    return;
  }

  let parsed: Record<string, any> = {};
  const row = res[0].rows.item(0);

  if (row?.settings) {
    try {
      parsed = JSON.parse(row.settings);
    } catch (e) {
      parsed = {};
    }
  }
  applyAppSettingsPayload(parsed);
}

export async function saveAppSettingsToDb() {
  await initSpeechDb();
  const db = await openSpeechDb();

  const payload = buildSettingsObjectFromMemory();
  await db.executeSql(`DELETE FROM appSettings;`);
  await db.executeSql(`INSERT INTO appSettings(settings) VALUES(?);`, [
    JSON.stringify(payload),
  ]);
}

const CANCELLED_SETTINGS_TRANSACTION_QUERY = 'SELECT * FROM __cancelled_task_cursor_write__';

export class TaskCursorPersistenceOutcomeUnknownError extends Error {
  readonly originalError: unknown;

  constructor(originalError: unknown) {
    super('Task cursor persistence committed, but cancellation compensation failed');
    this.name = 'TaskCursorPersistenceOutcomeUnknownError';
    this.originalError = originalError;
  }
}

async function writeSettingsSnapshot(
  db: SQLiteDatabase,
  payload: Record<TSettingName, any>,
  isCancelled: () => boolean = () => false,
): Promise<{committed: boolean; cancelled: boolean}> {
  let abortedForCancellation = false;
  const abortForCancellation = (transaction: SQLiteTransaction) => {
    abortedForCancellation = true;
    transaction.executeSql(CANCELLED_SETTINGS_TRANSACTION_QUERY);
  };

  try {
    await db.transaction(transaction => {
      if (isCancelled()) {
        abortForCancellation(transaction);
        return;
      }
      transaction.executeSql('DELETE FROM appSettings;', [], currentTransaction => {
        if (isCancelled()) {
          abortForCancellation(currentTransaction);
          return;
        }
        currentTransaction.executeSql(
          'INSERT INTO appSettings(settings) VALUES(?);',
          [JSON.stringify(payload)],
          insertedTransaction => {
            if (isCancelled()) abortForCancellation(insertedTransaction);
          },
        );
      });
    });
  } catch (error) {
    if (abortedForCancellation) return {committed: false, cancelled: true};
    throw error;
  }

  return {committed: true, cancelled: isCancelled()};
}

/** Saves a projected task cursor without changing the in-memory settings first. */
export async function saveTaskCursorProjectionToDb(
  projectedTaskList: LearnTask[],
  isCancelled: () => boolean,
): Promise<boolean> {
  await initSpeechDb();
  const db = await openSpeechDb();
  if (isCancelled()) return false;

  const previousTaskList = getAppSettingValue<LearnTask[]>('taskList').map(task => ({...task}));
  const projectedPayload = buildSettingsObjectFromMemory(projectedTaskList);
  const result = await writeSettingsSnapshot(db, projectedPayload, isCancelled);
  if (result.cancelled) {
    if (result.committed) {
      // Cancellation raced the native COMMIT callback. Restore the still-current
      // in-memory cursor before returning so the cancelled transition stays old.
      try {
        await writeSettingsSnapshot(db, buildSettingsObjectFromMemory(previousTaskList));
      } catch (error) {
        throw new TaskCursorPersistenceOutcomeUnknownError(error);
      }
    }
    return false;
  }
  return result.committed;
}

/** Persists a task/settings projection before exposing it through the in-memory settings store. */
export async function saveTaskSettingsProjectionToDb(
  taskList: LearnTask[],
  selectedTaskName: string,
): Promise<boolean> {
  await initSpeechDb();
  const db = await openSpeechDb();
  const payload = buildSettingsObjectFromMemory(taskList, selectedTaskName);
  const result = await writeSettingsSnapshot(db, payload);
  return result.committed;
}

export function getSelectedTaskTopics(): string[] {
  const taskList = getAppSettingValue<LearnTask[]>('taskList');
  const selectedTask = getAppSettingValue<string>('selectedTaskName');
  const currentTask = taskList.find(task => task.name === selectedTask);
  return currentTask?.selectedTopics ?? [];
}

