import {initSpeechDb, openSpeechDb, persistMatchedOperationTransaction, SpItem, SpItemResult} from './speechDb';
import {SQLiteDatabase, SQLiteTransaction} from 'react-native-sqlite-storage';
import type {TDiagramPeriodName} from '../helpers/statistics';
import type {LearnTask} from '../helpers/getNextItemUid';
import { dataRows } from '../debug/testPhraseData';
import {
  CommandContext,
  PersistenceOutcome,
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

let confirmedTaskSettingsRevision = 0;
let latestConfirmedCommandGeneration = 0;
let latestRecoveryGeneration = 0;
let lastPublishedRecoveryGeneration = 0;
let trainingRuntime: TrainingCommandRuntime;
let taskRecoveryPublisher: ((taskList: LearnTask[], selectedTaskName: string, commandGeneration: number, reverseMode: boolean) => void) | undefined;

/** Registers the shared task view for snapshots confirmed by the existing recovery owner. */
export function registerTaskRecoveryPublisher(
  publisher: (taskList: LearnTask[], selectedTaskName: string, commandGeneration: number, reverseMode: boolean) => void,
): void {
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

function normalizeSettingsObject(payload: Record<string, any>): Record<TSettingName, any> {
  const defaultTaskList = getAppSettingOrFail('taskList').defaultValue as LearnTask[];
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

    normalized[item.name] = clonePlainSettingValue(payload[item.name] ?? item.defaultValue);
  }
  return normalized;
}

function publishSettingsSnapshot(payload: Record<TSettingName, any>): void {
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
  payload: Record<TSettingName, any>,
  context: CommandContext,
): void {
  trainingRuntime.assertActiveContext(context);
  publishSettingsSnapshot(payload);
  if (payload.reverseMode !== undefined || payload.taskList !== undefined) {
    recordConfirmedTaskSettings(context.generation);
  }
}

export function publishTaskList(taskList: LearnTask[], context: CommandContext): void {
  trainingRuntime.assertActiveContext(context);
  const isolatedTaskList = cloneTaskList(taskList);
  const selectedTask = normalizeSelectedTask(
    getAppSettingValue<string>('selectedTaskName'),
    isolatedTaskList,
    getAppSettingOrFail('selectedTaskName').defaultValue,
  );
  getAppSettingOrFail('taskList').value = isolatedTaskList;
  getAppSettingOrFail('selectedTaskName').value = selectedTask;
  recordConfirmedTaskSettings(context.generation);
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
  getAppSettingOrFail('taskList').value = isolatedTaskList;
  getAppSettingOrFail('selectedTaskName').value = normalizedSelectedTask;
  recordConfirmedTaskSettings(context.generation);
}

function publishRecoveredSnapshot(
  snapshot: Record<TSettingName, any>,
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
  );
  return clonePlainSettingValue(result) as T;
}

export function setAppSettingValue(name: TSettingName, value: any): Promise<void> {
  if (name === 'taskList' || name === 'selectedTaskName' || name === 'reverseMode') {
    throw new Error(`${name} must be published through its queue-owned state API`);
  }
  return runTaskTrainingCommand(`set-app-setting-${name}`, () => {
    const setting = getAppSettingOrFail(name);
    setting.value = clonePlainSettingValue(value);
  });
}

export function getConfirmedTaskSettingsSnapshot(): {
  revision: number;
  commandGeneration: number;
  taskList: LearnTask[];
  selectedTaskName: string;
} {
  return {
    revision: confirmedTaskSettingsRevision,
    commandGeneration: latestConfirmedCommandGeneration,
    taskList: getAppSettingValue<LearnTask[]>('taskList'),
    selectedTaskName: getAppSettingValue<string>('selectedTaskName'),
  };
}

/** Read-only serializable settings metadata for export/backup consumers. */
export function getAppSettingsSnapshot(): TsettingsItem[] {
  return AppSettings.map(item => ({
    ...item,
    value: clonePlainSettingValue(item.value),
    defaultValue: clonePlainSettingValue(item.defaultValue),
  }));
}

function settingsObjectFromPayload(payload: unknown): Record<TSettingName, any> {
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

    return normalizeSettingsObject(nextPayload as Record<string, any>);
  }

  if (payload && typeof payload === 'object') {
    return normalizeSettingsObject(payload as Record<string, any>);
  }

  return normalizeSettingsObject({});
}

export async function applyAppSettingsPayload(payload: unknown): Promise<void> {
  const snapshot = settingsObjectFromPayload(payload);
  await runTaskTrainingCommand('replace-app-settings-payload', async context => {
    await initSpeechDb();
    const db = await openSpeechDb();
    const outcome = await writeSettingsSnapshot(db, snapshot, () => false, () => trainingRuntime.isActiveContext(context));
    if (outcome.status === 'unknown') throw new SettingsSnapshotOutcomeUnknownError(outcome.error);
    if (outcome.status === 'not-committed') throw new Error('Settings payload was not committed');
    publishCommandSettingsSnapshot(snapshot, context);
  });
}

function buildSettingsObjectFromMemory(
  taskListOverride?: LearnTask[],
  selectedTaskNameOverride?: string,
  reverseModeOverride?: boolean,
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

    nextPayload[item.name] = item.name === 'reverseMode' && reverseModeOverride !== undefined
      ? reverseModeOverride
      : clonePlainSettingValue(item.value ?? item.defaultValue);
  }

  return nextPayload;
}

/** Persists phrase statistics, history, and cursor settings atomically for a matched operation. */
export async function persistMatchedTaskOperation(
  input: {item: SpItem; result: SpItemResult; taskList: LearnTask[]; selectedTaskName: string},
  context: CommandContext,
): Promise<PersistenceOutcome> {
  assertTrainingCommandOwnership('Matched operation persistence', context);
  await initSpeechDb();
  const payload = buildSettingsObjectFromMemory(input.taskList, input.selectedTaskName);
  return persistMatchedOperationTransaction(input.item, input.result, payload);
}

export async function loadAppSettingsFromDb() {
  await runTaskTrainingCommand('reload-app-settings', async context => {
    const snapshot = await readPersistedSettingsSnapshot();
    publishCommandSettingsSnapshot(snapshot, context);
  });
}

export async function saveAppSettingsToDb(beforeCommandRelease?: () => void) {
  await runTaskTrainingCommand('save-app-settings', async context => {
    try {
      await initSpeechDb();
      const db = await openSpeechDb();
      // Ordinary settings may use this full-row storage format, but must not
      // write task state from the legacy compatibility mirror. Preserve the
      // task projection already persisted by the queue-owned task APIs.
      const persisted = await readPersistedSettingsSnapshot();
      const payload = buildSettingsObjectFromMemory(
        persisted.taskList,
        persisted.selectedTaskName,
        persisted.reverseMode,
      );
      const outcome = await writeSettingsSnapshot(db, payload, () => false, () => trainingRuntime.isActiveContext(context));
      if (outcome.status === 'unknown') throw new SettingsSnapshotOutcomeUnknownError(outcome.error);
      if (outcome.status === 'not-committed') throw new Error('Settings snapshot was not committed');
    } finally {
      beforeCommandRelease?.();
    }
  });
}

/** Persists reverseMode inside the caller's existing queue slot, then confirms settings memory. */
export async function persistTrainingReverseMode(
  value: boolean,
  context: CommandContext,
  confirmedTaskState?: {taskList: readonly LearnTask[]; selectedTaskName: string},
): Promise<void> {
  assertTrainingCommandOwnership('Training direction persistence', context);
  const snapshot = confirmedTaskState
    ? buildSettingsObjectFromMemory(confirmedTaskState.taskList.map(task => ({
      ...task, selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids],
    })), confirmedTaskState.selectedTaskName)
    : buildSettingsObjectFromMemory();
  snapshot.reverseMode = value;
  await initSpeechDb();
  const outcome = await writeSettingsSnapshot(
    await openSpeechDb(), snapshot, () => false,
    () => trainingRuntime.isActiveContext(context),
  );
  if (outcome.status === 'unknown') throw new SettingsSnapshotOutcomeUnknownError(outcome.error);
  if (outcome.status !== 'committed') throw new Error('reverseMode was not persisted');
  publishCommandSettingsSnapshot(snapshot, context);
}

const CANCELLED_SETTINGS_TRANSACTION_QUERY = 'SELECT * FROM __cancelled_task_cursor_write__';

export class TaskCursorPersistenceOutcomeUnknownError extends Error {
  readonly originalError: unknown;
  readonly requiresReconciliation = true;

  constructor(originalError: unknown) {
    super('Task cursor persistence committed, but cancellation compensation failed');
    this.name = 'TaskCursorPersistenceOutcomeUnknownError';
    this.originalError = originalError;
  }
}

export class SettingsSnapshotOutcomeUnknownError extends Error {
  readonly requiresReconciliation = true;
  readonly originalError: unknown;

  constructor(originalError: unknown) {
    super('Settings snapshot transaction outcome is unknown');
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

async function writeSettingsSnapshot(
  db: SQLiteDatabase,
  payload: Record<TSettingName, any>,
  isCancelled: () => boolean = () => false,
  isOwnerActive: () => boolean = () => true,
): Promise<PersistenceOutcome> {
  let abortedForCancellation = false;
  let abortedForOwnershipLoss = false;
  const abortForCancellation = (transaction: SQLiteTransaction) => {
    abortedForCancellation = true;
    transaction.executeSql(CANCELLED_SETTINGS_TRANSACTION_QUERY);
  };
  const abortForOwnershipLoss = (transaction: SQLiteTransaction) => {
    abortedForOwnershipLoss = true;
    transaction.executeSql(CANCELLED_SETTINGS_TRANSACTION_QUERY);
  };

  try {
    await db.transaction(transaction => {
      if (isCancelled() || !isOwnerActive()) {
        if (!isOwnerActive()) abortForOwnershipLoss(transaction);
        else abortForCancellation(transaction);
        return;
      }
      transaction.executeSql('DELETE FROM appSettings;', [], currentTransaction => {
        if (isCancelled() || !isOwnerActive()) {
          if (!isOwnerActive()) abortForOwnershipLoss(currentTransaction);
          else abortForCancellation(currentTransaction);
          return;
        }
        currentTransaction.executeSql(
          'INSERT INTO appSettings(settings) VALUES(?);',
          [JSON.stringify(payload)],
          insertedTransaction => {
            if (isCancelled() || !isOwnerActive()) {
              if (!isOwnerActive()) abortForOwnershipLoss(insertedTransaction);
              else abortForCancellation(insertedTransaction);
            }
          },
        );
      });
    });
  } catch (error) {
    if (abortedForOwnershipLoss) return {status: 'not-committed', reason: 'command-context-expired'};
    if (abortedForCancellation) return {status: 'not-committed', reason: 'cancelled-before-commit'};
    return {status: 'unknown', error};
  }

  return {status: 'committed'};
}

/** Saves a projected task cursor without changing the in-memory settings first. */
export async function saveTaskCursorProjectionToDb(
  projectedTaskList: LearnTask[],
  previousConfirmedState: {
    taskList: readonly LearnTask[];
    selectedTaskName: string;
    reverseMode: boolean;
  },
  isCancelled: () => boolean,
  context: CommandContext,
): Promise<PersistenceOutcome> {
  assertTrainingCommandOwnership('Task cursor persistence', context);
  await initSpeechDb();
  const db = await openSpeechDb();
  if (isCancelled()) return {status: 'not-committed', reason: 'cancelled-before-write'};

  const previousTaskList = previousConfirmedState.taskList.map(task => ({
    ...task,
    selectedTopics: [...task.selectedTopics],
    itemUids: [...task.itemUids],
  }));
  const previousPayload = buildSettingsObjectFromMemory(
    previousTaskList,
    previousConfirmedState.selectedTaskName,
    previousConfirmedState.reverseMode,
  );
  const projectedPayload = buildSettingsObjectFromMemory(
    projectedTaskList,
    previousConfirmedState.selectedTaskName,
    previousConfirmedState.reverseMode,
  );
  const isOwnerActive = () => trainingRuntime.isActiveContext(context);
  if (!isOwnerActive()) return {status: 'not-committed', reason: 'command-context-expired'};
  const result = await writeSettingsSnapshot(db, projectedPayload, isCancelled, isOwnerActive);
  if (result.status === 'unknown') return result;
  if (isCancelled()) {
    if (result.status === 'committed') {
      // Cancellation raced the native COMMIT callback. Restore the still-current
      // in-memory cursor before returning so the cancelled transition stays old.
      try {
        const compensation = await writeSettingsSnapshot(
          db, previousPayload, () => false, isOwnerActive,
        );
        if (compensation.status === 'unknown') {
          throw new TaskCursorPersistenceOutcomeUnknownError(compensation.error);
        }
        if (compensation.status === 'committed') return {status: 'not-committed', reason: 'cancelled-and-compensated'};
        return {status: 'committed'};
      } catch (error) {
        if (error instanceof TaskCursorPersistenceOutcomeUnknownError) throw error;
        throw new TaskCursorPersistenceOutcomeUnknownError(error);
      }
    }
    return {status: 'not-committed', reason: 'cancelled-before-commit'};
  }
  return result;
}

/** Persists a task/settings projection before exposing it through the in-memory settings store. */
export async function saveTaskSettingsProjectionToDb(
  taskList: LearnTask[],
  selectedTaskName: string,
  context: CommandContext,
): Promise<PersistenceOutcome> {
  assertTrainingCommandOwnership('Task settings persistence', context);
  await initSpeechDb();
  const db = await openSpeechDb();
  const isOwnerActive = () => trainingRuntime.isActiveContext(context);
  if (!isOwnerActive()) return {status: 'not-committed', reason: 'command-context-expired'};
  const payload = buildSettingsObjectFromMemory(taskList, selectedTaskName);
  return writeSettingsSnapshot(db, payload, () => false, isOwnerActive);
}

/** Queue TaskEditor Apply/Save as and publish only the snapshot that committed. */
export async function commitTaskSettingsProjection(
  taskList: LearnTask[],
  selectedTaskName: string,
): Promise<void> {
  await runTaskTrainingCommand('task-editor-apply-or-save-as', async context => {
    const outcome = await saveTaskSettingsProjectionToDb(taskList, selectedTaskName, context);
    if (outcome.status === 'unknown') throw new SettingsSnapshotOutcomeUnknownError(outcome.error);
    if (outcome.status !== 'committed') throw new Error('Task settings projection was not committed');
    publishTaskSettings(taskList, selectedTaskName, context);
  });
}

async function readPersistedSettingsSnapshot(): Promise<Record<TSettingName, any>> {
  await initSpeechDb();
  const db = await openSpeechDb();
  const result = await db.executeSql('SELECT settings FROM appSettings ORDER BY rowid DESC LIMIT 1;');
  if (result[0].rows.length === 0) return normalizeSettingsObject({});
  const row = result[0].rows.item(0);
  let parsed: Record<string, any> = {};
  if (typeof row?.settings === 'string') {
    try {
      parsed = JSON.parse(row.settings);
    } catch (error) {
      throw new Error(`Persisted app settings are not valid JSON: ${String(error)}`);
    }
  }
  return settingsObjectFromPayload(parsed);
}

/** Read the normalized persisted snapshot from an already admitted command. */
export async function readTaskSettingsSnapshot(context: CommandContext) {
  assertTrainingCommandOwnership('Task snapshot read', context);
  const snapshot = await readPersistedSettingsSnapshot();
  return {
    taskList: cloneTaskList(snapshot.taskList),
    selectedTaskName: snapshot.selectedTaskName as string,
    reverseMode: snapshot.reverseMode as boolean,
    revision: confirmedTaskSettingsRevision,
    commandGeneration: context.generation,
  };
}

/** Task persistence seam; callers must pass their current queue context. */
export async function persistTaskSettingsSnapshot(
  taskList: LearnTask[], selectedTaskName: string, context: CommandContext,
): Promise<PersistenceOutcome> {
  return saveTaskSettingsProjectionToDb(taskList, selectedTaskName, context);
}

export function publishConfirmedTaskSettings(taskList: LearnTask[], selectedTaskName: string, context: CommandContext): void {
  publishTaskSettings(taskList, selectedTaskName, context);
}

trainingRuntime = createTrainingCommandRuntime(
  async (_token, _signal) => {
    // Reconciliation reads outside the FIFO because the barrier blocks commands.
    // The generation is recorded before the async read so older reads go stale.
    const token = _token;
    latestRecoveryGeneration = Math.max(latestRecoveryGeneration, token.recoveryGeneration);
    return readPersistedSettingsSnapshot();
  },
  publishRecoveredSnapshot,
);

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

export function getSelectedTaskTopics(): string[] {
  const taskList = getAppSettingValue<LearnTask[]>('taskList');
  const selectedTask = getAppSettingValue<string>('selectedTaskName');
  const currentTask = taskList.find(task => task.name === selectedTask);
  return currentTask?.selectedTopics ?? [];
}

