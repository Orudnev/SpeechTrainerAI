import {
  initSpeechDb,
  openSpeechDb,
  registerSpeechDbRuntime,
  seedSpeechDbIfEmpty,
} from './speechDb';
import {SQLiteDatabase} from 'react-native-sqlite-storage';
import type {TDiagramScopeName} from '../helpers/statistics';
import type {LearnTask} from '../helpers/getNextItemUid';
import type {TaskSnapshotRepository} from '../application/TaskSnapshotRepository';
import type {SharedTaskSnapshot} from '../application/AppContext';
import { dataRows } from '../debug/testPhraseData';
import {
  CommandContext,
  ReconciliationToken,
  TrainingCommandKind,
  TrainingCommandRuntime,
  createTrainingCommandRuntime,
} from '../application/TrainingCommandQueue';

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

export type MssIntervalRange = {
  minMss: number;
  maxMss: number;
  intervalDays: number;
};

export type MssIntervalTable = MssIntervalRange[];

const defaultMssIntervalTable: MssIntervalTable = [
  {minMss: 0, maxMss: 19, intervalDays: 1},
  {minMss: 20, maxMss: 39, intervalDays: 7},
  {minMss: 40, maxMss: 59, intervalDays: 21},
  {minMss: 60, maxMss: 79, intervalDays: 45},
  {minMss: 80, maxMss: 100, intervalDays: 90},
];

export type AppSettingValueMap = {
  fullAccess: boolean;
  asrModelType: 'vosk' | 'openai' | 'android';
  openAiApiKey: string;
  reverseMode: boolean;
  rowsCloudDataSource: string;
  groupingPeriod: string;
  groupingScope: TDiagramScopeName;
  taskList: LearnTask[];
  selectedTaskName: string;
  synonyms: string[][];
  mssIntervalTable: MssIntervalTable;
  automaticDifficultyAdjustmentEnabled: boolean;
  minimumRepeatIntervalMs: number;
};

export type TSettingName = keyof AppSettingValueMap;
export type TServiceCommandName = 'downloadRowsFromCloud' | 'uploadRowsToCloud';

type StoredAppSettingValue<K extends TSettingName> =
  | AppSettingValueMap[K]
  | (K extends 'taskList' ? SharedTaskSnapshot['taskList'] : never);

export type TsettingsItem<K extends TSettingName = TSettingName> = {
  [P in TSettingName]: {
    name: P;
    value?: StoredAppSettingValue<P>;
    defaultValue: AppSettingValueMap[P];
    needAdvancedRights?: boolean;
  };
}[K];

const AppSettings: TsettingsItem[] = [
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
      indf:0,
      indr:0
    }],
  },
  {
    name: 'selectedTaskName',
    defaultValue: 'Default Task',
  },
  {
    name: 'synonyms',
    defaultValue:[["he's", "he is"]]
  },
  {
    name: 'mssIntervalTable',
    defaultValue: defaultMssIntervalTable,
  },
  {
    name: 'automaticDifficultyAdjustmentEnabled',
    defaultValue: true,
  },
  {
    name: 'minimumRepeatIntervalMs',
    defaultValue: 120_000,
  },
];

let confirmedTaskSettingsRevision = 0;
let latestConfirmedCommandGeneration = 0;
let latestRecoveryGeneration = 0;
let lastPublishedRecoveryGeneration = 0;
let trainingRuntime: TrainingCommandRuntime;
type TaskSettingsOwner = {
  getSnapshot: () => SharedTaskSnapshot | null;
  repository: Pick<TaskSnapshotRepository, 'enqueue' | 'hasPendingWrites'>;
};
let taskOwner: TaskSettingsOwner;
let taskRecoveryPublisher: ((taskList: LearnTask[], selectedTaskName: string, commandGeneration: number, reverseMode: boolean) => void) | undefined;

/** Registers the shared task view for snapshots confirmed by the existing recovery owner. */
export function registerTaskRecoveryPublisher(
  publisher: (taskList: LearnTask[], selectedTaskName: string, commandGeneration: number, reverseMode: boolean) => void,
  owner?: TaskSettingsOwner,
): void {
  if (owner) {
    taskOwner = owner;
  }
  taskRecoveryPublisher = publisher;
}

function clonePlainSettingValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => clonePlainSettingValue(item)) as T;
  if (value && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const copy: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        copy[key] = clonePlainSettingValue(item);
      }
      return copy as T;
    }
  }
  // Preserve runtime objects such as Date, Map, class instances and functions.
  return value;
}

function cloneTaskList(taskList: LearnTask[]): LearnTask[] {
  return taskList.map(task => ({
    ...task,
    selectedTopics: [...task.selectedTopics],
    itemUids: [...task.itemUids],
  }));
}

function getAppSettingOrFail<K extends TSettingName>(name: K): TsettingsItem<K> {
  const found = AppSettings.find((setting): setting is TsettingsItem<K> => setting.name === name);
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

function normalizeSelectedTask(value: any, taskList: SharedTaskSnapshot['taskList'], defaultValue: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    return defaultValue;
  }

  return taskList.some(task => task.name === value) ? value : defaultValue;
}

// statistics imports settings at runtime. Keep this list exhaustive without a cycle.
const diagramScopes: Record<TDiagramScopeName, true> = {
  Phrase: true,
  'Current Topic': true,
  'All Selected': true,
};

export function calculationIntervalTable(raw: unknown): readonly MssIntervalRange[] {
  return isMssIntervalTable(raw) ? raw : defaultMssIntervalTable;
}

function isMssIntervalTable(value: unknown): value is MssIntervalTable {
  if (!Array.isArray(value) || value.length !== 5) return false;

  let expectedMin = 0;
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    const prototype = Object.getPrototypeOf(row);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if (Reflect.ownKeys(row).length !== 3 ||
        !['minMss', 'maxMss', 'intervalDays'].every(key =>
          Object.prototype.propertyIsEnumerable.call(row, key))) return false;

    const {minMss, maxMss, intervalDays} = row;
    if (!Number.isInteger(minMss) || minMss !== expectedMin ||
        !Number.isInteger(maxMss) || maxMss < minMss || maxMss > 100 ||
        !Number.isInteger(intervalDays) || intervalDays <= 0 ||
        !Number.isSafeInteger(intervalDays * 86400000)) {
      return false;
    }
    expectedMin = maxMss + 1;
  }
  return expectedMin === 101;
}

function meetsSettingConstraints(name: TSettingName, value: unknown): boolean {
  switch (name) {
    case 'mssIntervalTable':
      return isMssIntervalTable(value);
    case 'asrModelType':
      return value === 'vosk' || value === 'openai' || value === 'android';
    case 'automaticDifficultyAdjustmentEnabled':
      return typeof value === 'boolean';
    case 'minimumRepeatIntervalMs':
      return Number.isSafeInteger(value) && (value as number) > 0;
    case 'groupingScope':
      return (
        typeof value === 'string' &&
        Object.prototype.hasOwnProperty.call(diagramScopes, value)
      );
    case 'synonyms':
      if (!Array.isArray(value)) {
        return false;
      }
      for (const group of value) {
        if (!Array.isArray(group)) {
          return false;
        }
        for (const word of group) {
          if (typeof word !== 'string') {
            return false;
          }
        }
      }
      return true;
    default:
      return true;
  }
}

export type SettingsValidationDiagnostic = {
  name: 'mssIntervalTable';
  code: 'invalid-mss-interval-table';
  detectedAt: number;
};

type SettingsSnapshot = Record<TSettingName, any> & {invalidMssJson?: string};

let invalidMss: {json: string; diagnostic: SettingsValidationDiagnostic} | undefined;

export function getSettingsValidationDiagnostics(): SettingsValidationDiagnostic[] {
  return invalidMss ? [{...invalidMss.diagnostic}] : [];
}

function normalizeSettingsObject(payload: Record<string, any>): Record<TSettingName, any> {
  const defaultTaskList = getAppSettingOrFail('taskList').defaultValue;
  const legacySelectedTopics = Array.isArray(payload.selectedTopics)
    ? payload.selectedTopics.filter((topic: unknown) => typeof topic === 'string')
    : [];
  const taskList = normalizeTaskList(
    payload.taskList,
    defaultTaskList,
    legacySelectedTopics,
  );

  const normalized = {} as Record<TSettingName, any>;
  for (const item of AppSettings) {
    if (item.name === 'taskList') {
      normalized[item.name] = taskList;
      continue;
    }

    if (item.name === 'selectedTaskName') {
      normalized[item.name] = normalizeSelectedTask(
        payload.selectedTaskName ?? payload.selectedTask,
        taskList,
        item.defaultValue,
      );
      continue;
    }

    const value = payload[item.name] ?? item.defaultValue;
    normalized[item.name] = clonePlainSettingValue(
      meetsSettingConstraints(item.name, value) ? value : item.defaultValue,
    );
  }
  return normalized;
}

function publishSettingsSnapshot(payload: SettingsSnapshot): void {
  // Only accepted snapshots may replace the active diagnostic and persisted value.
  const json = payload.invalidMssJson;
  if (json === undefined) {
    invalidMss = undefined;
  } else if (invalidMss?.json !== json) {
    invalidMss = {
      json,
      diagnostic: {name: 'mssIntervalTable', code: 'invalid-mss-interval-table', detectedAt: Date.now()},
    };
  }
  for (const item of AppSettings) {
    item.value = item.name === 'taskList'
      ? cloneTaskList(payload.taskList)
      : clonePlainSettingValue(payload[item.name]);
  }
}

function recordConfirmedTaskSettings(commandGeneration: number): void {
  confirmedTaskSettingsRevision += 1;
  latestConfirmedCommandGeneration = Math.max(latestConfirmedCommandGeneration, commandGeneration);
}

function publishCommandSettingsSnapshot(
  payload: SettingsSnapshot,
  context: CommandContext,
): void {
  trainingRuntime.assertActiveContext(context);
  publishSettingsSnapshot(payload);
  if (payload.reverseMode !== undefined || payload.taskList !== undefined) {
    recordConfirmedTaskSettings(context.generation);
  }
}

export function publishTaskSettings(
  taskList: LearnTask[],
  selectedTaskName: string,
  context: CommandContext,
): void {
  trainingRuntime.assertActiveContext(context);
  const isolatedTaskList = cloneTaskList(taskList);
  const normalizedSelectedTask = normalizeSelectedTask(
    selectedTaskName,
    isolatedTaskList,
    getAppSettingOrFail('selectedTaskName').defaultValue,
  );
  updateTaskMirror(isolatedTaskList, normalizedSelectedTask, context);
}

/** Apply's list is already isolated and deeply frozen. Settings readers return defensive copies. */
export function publishAppliedTaskSettings(snapshot: SharedTaskSnapshot, context: CommandContext): void {
  trainingRuntime.assertActiveContext(context);
  getAppSettingOrFail('reverseMode').value = snapshot.reverseMode;
  updateTaskMirror(snapshot.taskList, snapshot.selectedTaskName, context);
}

function updateTaskMirror(taskList: SharedTaskSnapshot['taskList'], selectedTaskName: string, context: CommandContext): void {
  getAppSettingOrFail('taskList').value = taskList;
  getAppSettingOrFail('selectedTaskName').value = selectedTaskName;
  recordConfirmedTaskSettings(context.generation);
}

function publishRecoveredSnapshot(
  snapshot: SettingsSnapshot,
  token: ReconciliationToken,
): boolean {
  if (token.commandGeneration < latestConfirmedCommandGeneration) return false;
  if (token.recoveryGeneration < latestRecoveryGeneration) return false;
  if (token.recoveryGeneration === lastPublishedRecoveryGeneration) return true;
  publishSettingsSnapshot(snapshot);
  confirmedTaskSettingsRevision += 1;
  latestConfirmedCommandGeneration = Math.max(latestConfirmedCommandGeneration, token.commandGeneration);
  lastPublishedRecoveryGeneration = token.recoveryGeneration;
  taskRecoveryPublisher?.(cloneTaskList(snapshot.taskList), snapshot.selectedTaskName, token.commandGeneration, snapshot.reverseMode);
  return true;
}

function normalizeSettingValueByDefaultValue<T>(
  value: T | undefined,
  defaultValue: T,
): T {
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

export function getAppSettingValue<K extends TSettingName>(
  name: K,
): AppSettingValueMap[K] {
  const setting = getAppSettingOrFail(name);
  const result = normalizeSettingValueByDefaultValue<StoredAppSettingValue<K>>(
    setting.value,
    setting.defaultValue,
  );
  // Only the deep copy of a stored readonly task list is mutable.
  return clonePlainSettingValue(result) as AppSettingValueMap[K];
}

export function setAppSettingValue<K extends TSettingName>(
  name: K,
  value: AppSettingValueMap[K],
): Promise<void> {
  if (name === 'taskList' || name === 'selectedTaskName' || name === 'reverseMode') {
    throw new Error(`${name} must be published through its queue-owned state API`);
  }
  if (!meetsSettingConstraints(name, value)) {
    throw new TypeError(`Invalid value for setting: ${name}`);
  }
  // Isolate validated arrays before the caller can mutate them while queued.
  const pendingValue = clonePlainSettingValue(value);
  return runTaskTrainingCommand(`set-app-setting-${name}`, () => {
    const setting = getAppSettingOrFail(name);
    setting.value = pendingValue;
    if (name === 'mssIntervalTable') invalidMss = undefined;
  });
}

/** Read-only serializable settings metadata for export/backup consumers. */
export function getAppSettingsSnapshot(): TsettingsItem[] {
  return AppSettings.map(item => {
    const copy = {...item};
    copy.value = clonePlainSettingValue(item.value);
    copy.defaultValue = clonePlainSettingValue(item.defaultValue);
    return copy;
  });
}

function settingsObjectFromPayload(payload: unknown): Record<string, any> {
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

    return nextPayload;
  }

  if (payload && typeof payload === 'object') {
    return payload as Record<string, any>;
  }

  return {};
}

function currentTaskSnapshot(): SharedTaskSnapshot {
  const snapshot = taskOwner.getSnapshot();
  if (!snapshot) {
    throw new Error('Task state has not been initialized');
  }
  return snapshot;
}

export async function applyAppSettingsPayload(payload: unknown): Promise<void> {
  const settings = normalizeSettingsObject(settingsObjectFromPayload(payload));
  const receipt = await runTaskTrainingCommand(
    'replace-app-settings-payload',
    context => {
      publishCommandSettingsSnapshot(settings, context);
      taskRecoveryPublisher?.(
        cloneTaskList(settings.taskList),
        settings.selectedTaskName,
        context.generation,
        settings.reverseMode,
      );
      return taskOwner.repository.enqueue(currentTaskSnapshot(), context);
    },
  );
  await receipt.completion;
}

export function serializedTasks(tasks: SharedTaskSnapshot['taskList']) {
  return tasks.map(({plannedDayItemCount,...fields}) => ({
    ...fields,
    ...(plannedDayItemCount === undefined ? {} : {plannedDayItemCount}),
  }));
}

export function buildSettingsPayload(
  snapshot: SharedTaskSnapshot,
): Record<TSettingName, any> {
  const settings = {} as Record<TSettingName, any>;
  for (const item of AppSettings) {
    if (item.name === 'taskList') {
      // Legacy tasks can lack count fields. Preserve the JSON omission of undefined values.
      settings.taskList = serializedTasks(snapshot.taskList);
    } else if (
      item.name === 'selectedTaskName' ||
      item.name === 'reverseMode'
    ) {
      settings[item.name] = snapshot[item.name];
    } else if (item.name === 'mssIntervalTable' && invalidMss) {
      settings.mssIntervalTable = JSON.parse(invalidMss.json);
    } else {
      settings[item.name] = clonePlainSettingValue(
        item.value ?? item.defaultValue,
      );
    }
  }
  return settings;
}

export async function loadAppSettingsFromDb() {
  await runTaskTrainingCommand('reload-app-settings', async context => {
    // Pending full snapshots already contain the current preferences.
    if (taskOwner.repository.hasPendingWrites()) {
      return;
    }
    const settings = await readPersistedSettingsSnapshot();
    const {taskList, selectedTaskName, reverseMode} = currentTaskSnapshot();
    publishCommandSettingsSnapshot(
      {...settings, taskList, selectedTaskName, reverseMode},
      context,
    );
  });
}

export async function saveAppSettingsToDb(beforeCommandRelease?: () => void) {
  const receipt = await runTaskTrainingCommand('save-app-settings', context => {
    try {
      return taskOwner.repository.enqueue(currentTaskSnapshot(), context);
    } finally {
      beforeCommandRelease?.();
    }
  });
  // Preserve the settings UI's save acknowledgement outside the business slot.
  await receipt.completion;
}

export class SettingsSnapshotOutcomeUnknownError extends Error {
  readonly requiresReconciliation = true;
  readonly originalError: unknown;

  constructor(originalError: unknown) {
    super('Settings snapshot persistence outcome is unknown');
    this.name = 'SettingsSnapshotOutcomeUnknownError';
    this.originalError = originalError;
  }
}

function assertTrainingCommandOwnership(operation: string, context: CommandContext): void {
  try {
    trainingRuntime.assertActiveContext(context);
  } catch {
    throw new Error(`${operation} requires its active TrainingCommandQueue context`);
  }
}

/** Guards application-level publication against a context that left its FIFO slot. */
export function assertActiveTaskTrainingCommandContext(context: CommandContext): void {
  assertTrainingCommandOwnership('Confirmed task publication', context);
}

async function deleteAppSettingsExcept(db: SQLiteDatabase, rowId: number, expected?: number): Promise<void> {
  const [result] = await db.executeSql('DELETE FROM appSettings WHERE rowid <> ?;', [rowId]);
  const count = result?.rowsAffected;
  // Zero is possible on the first write. Verify the surviving row before confirming it.
  if (!Number.isSafeInteger(count) || count <= 0 || (expected !== undefined && count !== expected)) {
    throw new Error('Unconfirmed appSettings cleanup');
  }
}

async function readPersistedSettingsSnapshot(signal?: AbortSignal): Promise<SettingsSnapshot> {
  try {
    return await readAndCleanSettings(signal);
  } catch (error) {
    throw new SettingsSnapshotOutcomeUnknownError(error);
  }
}

async function readAndCleanSettings(signal?: AbortSignal, startup = false): Promise<SettingsSnapshot> {
  await initSpeechDb();
  if (startup) await seedSpeechDbIfEmpty();
  const db = await openSpeechDb();
  if (signal?.aborted) throw new Error('Settings recovery cancelled');
  const result = await db.executeSql('SELECT rowid, settings FROM appSettings ORDER BY rowid ASC;');
  // A retry may already have released the barrier while this SELECT was pending.
  if (signal?.aborted) throw new Error('Settings recovery cancelled');
  const rows = result[0].rows;
  if (rows.length === 0) return normalizeSettingsObject({});

  const confirmedRow = rows.item(0);
  if (!Number.isSafeInteger(confirmedRow?.rowid) || confirmedRow.rowid <= 0) {
    throw new Error('appSettings contains an invalid rowid');
  }

  // A crash between candidate INSERT and old-row cleanup leaves duplicates.
  // The lowest rowid is the previously confirmed snapshot; do not publish until
  // all newer candidates have been removed successfully.
  if (rows.length > 1) {
    await deleteAppSettingsExcept(db, confirmedRow.rowid, rows.length - 1);
  }

  let parsed: Record<string, any> = {};
  if (typeof confirmedRow?.settings === 'string') {
    try {
      parsed = JSON.parse(confirmedRow.settings);
    } catch (error) {
      throw new Error(`Persisted app settings are not valid JSON: ${String(error)}`);
    }
  }
  const raw = settingsObjectFromPayload(parsed);
  const snapshot: SettingsSnapshot = normalizeSettingsObject(raw);
  if (Object.prototype.hasOwnProperty.call(raw, 'mssIntervalTable') &&
      !isMssIntervalTable(raw.mssIntervalTable)) {
    // Keep JSON null distinct from absence and isolate every outgoing payload.
    snapshot.invalidMssJson = JSON.stringify(raw.mssIntervalTable);
  }
  return snapshot;
}

/** Read the normalized persisted snapshot from an already admitted command. */
export async function readTaskSettingsSnapshot(context: CommandContext, startup = false) {
  assertTrainingCommandOwnership('Task snapshot read', context);
  // Initial hydration has no prior confirmed state to reconcile. Its owner
  // reports failures directly to the runtime before releasing the queue slot.
  const snapshot = startup ? await readAndCleanSettings(undefined, true) : await readPersistedSettingsSnapshot();
  if (startup) {
    trainingRuntime.assertActiveContext(context);
    // TaskManager publishes the task projection and records its revision in this same command.
    publishSettingsSnapshot(snapshot);
  }
  return {
    taskList: cloneTaskList(snapshot.taskList),
    selectedTaskName: snapshot.selectedTaskName as string,
    reverseMode: snapshot.reverseMode as boolean,
    revision: confirmedTaskSettingsRevision,
    commandGeneration: context.generation,
  };
}

trainingRuntime = createTrainingCommandRuntime(
  async (token, signal) => {
    // Reconciliation reads outside the FIFO because the barrier blocks commands.
    // The generation is recorded before the async read so older reads go stale.
    latestRecoveryGeneration = Math.max(
      latestRecoveryGeneration,
      token.recoveryGeneration,
    );
    // A pending transition is already current. Do not re-publish it or a stale SQLite row.
    if (taskOwner?.repository.hasPendingWrites()) {
      return null;
    }
    return readPersistedSettingsSnapshot(signal);
  },
  (snapshot, token) =>
    snapshot === null || publishRecoveredSnapshot(snapshot, token),
);

registerSpeechDbRuntime(trainingRuntime);

export function runTaskTrainingCommand<T>(
  command: string,
  execute: (context: CommandContext) => Promise<T> | T,
  signal?: AbortSignal,
  kind?: TrainingCommandKind,
): Promise<T> {
  return trainingRuntime.run(command, execute, signal, kind);
}

/** Drop waiting training work on TaskEditor entry; the active queue command is untouched. */
export function clearPendingTrainingCommands(): number {
  return trainingRuntime.clearPendingTrainingCommands();
}

export function getTaskTrainingReconciliationDiagnostics() {
  return trainingRuntime.getReconciliationDiagnostics();
}

export function retryTaskTrainingReconciliation(): Promise<void> {
  return trainingRuntime.retryPendingReconciliation();
}

export function cancelTaskTrainingReconciliation(): void {
  trainingRuntime.cancelActiveReconciliation();
}

export function enterTaskTrainingFatalState(reason: unknown): void {
  trainingRuntime.enterFatalState(reason);
}

export function getTaskTrainingFatalState() {
  return trainingRuntime.getFatalState();
}

export function subscribeTaskTrainingFatalState(listener: (state: import('../application/TrainingCommandQueue').TrainingFatalState) => void) {
  return trainingRuntime.subscribeFatalState(listener);
}
