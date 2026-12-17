import type {CommandContext, PersistenceOutcome} from './TrainingCommandQueue';
import type {SpItem} from '../db/speechDb';
import {AppContextStore, ReadonlyLearnTask, SharedTaskSnapshot} from './AppContext';
import {LearnTask} from '../helpers/getNextItemUid';
import {buildTaskItems, ErrorItemsTask, ErrorItemsTaskTopic} from '../tasks/taskBuilder';
import {TaskSnapshotRepository} from './TaskSnapshotRepository';
import {registerTaskRecoveryPublisher} from '../db/settings';
import {resolvePhraseSelection} from './TrainingController';
import type {MatchedCursorTransition} from './TrainingController';

export type PreparedTaskProjection = Readonly<{
  baseRevision: number; reverseMode: boolean; taskName: string; selectedTopics: readonly string[];
  plannedDayItemCount: number; maxFreshItemCount: number; itemUids: readonly string[];
}>;
export type TaskResult<T> =
  | {status: 'committed'; value: T; snapshot: SharedTaskSnapshot; selectionRequest?: 'preserve-current' | 'select-created'}
  | {status: 'not-committed'; reason: unknown}
  | {status: 'unknown'; error: unknown};

/** Apply-specific uncertainty must not enter generic queue reconciliation. */
export class ApplyPersistenceUnknownError extends Error {
  readonly persistenceStatus = 'unknown';
  constructor(readonly originalError: unknown) {
    super('Task Apply persistence outcome is unknown; confirmed application state was retained');
    this.name = 'ApplyPersistenceUnknownError';
  }
}

function cloneTask(task: ReadonlyLearnTask | LearnTask): LearnTask {
  return {...task, selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids]};
}
function freezeProjection(value: PreparedTaskProjection): PreparedTaskProjection {
  return Object.freeze({...value, selectedTopics: Object.freeze([...value.selectedTopics]), itemUids: Object.freeze([...value.itemUids])});
}
function makeSnapshot(taskList: readonly (LearnTask | ReadonlyLearnTask)[], selectedTaskName: string,
  revision: number, commandGeneration: number, reverseMode: boolean): SharedTaskSnapshot {
  return Object.freeze({revision, commandGeneration, selectedTaskName, reverseMode,
    taskList: Object.freeze(taskList.map(task => Object.freeze({...cloneTask(task),
      selectedTopics: Object.freeze([...task.selectedTopics]), itemUids: Object.freeze([...task.itemUids]),
    }))),
    phraseUid: null,
  });
}

/** Owns task operations; confirmed values live only in AppContextStore. */
export class TaskManager {
  constructor(private readonly appContext: AppContextStore, private readonly repository = new TaskSnapshotRepository()) {
    registerTaskRecoveryPublisher((taskList, selectedTaskName, commandGeneration, reverseMode) => {
      const revision = (this.appContext.getTaskSnapshot()?.revision ?? 0) + 1;
      const candidate = {taskList, selectedTaskName, revision, commandGeneration, reverseMode, phraseUid: null};
      const selection = resolvePhraseSelection(candidate, reverseMode ? 'reverse' : 'forward');
      this.appContext.publishTaskSnapshot({...candidate, phraseUid: selection.phraseUid});
    });
  }
  getSnapshot() { return this.appContext.getTaskSnapshot(); }
  subscribe(listener: (snapshot: SharedTaskSnapshot) => void) { return this.appContext.subscribeTask(listener); }

  private publish(taskList: LearnTask[], selectedTaskName: string, context: CommandContext, phraseUid?: string | null): SharedTaskSnapshot {
    this.repository.publish(taskList, selectedTaskName, context);
    const prior = this.getSnapshot();
    return this.appContext.publishTaskSnapshot({taskList, selectedTaskName,
      revision: (prior?.revision ?? 0) + 1, commandGeneration: context.generation,
      ...(phraseUid !== undefined ? {phraseUid} : {})});
  }

  async load(context: CommandContext): Promise<SharedTaskSnapshot> {
    const loaded = await this.repository.read(context);
    this.repository.publish(loaded.taskList, loaded.selectedTaskName, context);
    return this.appContext.publishTaskSnapshot({taskList: loaded.taskList, selectedTaskName: loaded.selectedTaskName,
      revision: (this.getSnapshot()?.revision ?? 0) + 1, commandGeneration: context.generation, reverseMode: loaded.reverseMode});
  }

  prepareProjection(input: {draft: {taskName: string; selectedTopics: readonly string[]; plannedDayItemCount: number; maxFreshItemCount: number}; items: readonly SpItem[]; now: number}): PreparedTaskProjection {
    const confirmed = this.getSnapshot();
    if (!confirmed) throw new Error('Task snapshot must be loaded before preparing a projection');
    const errorTasks = confirmed.taskList.filter(task => task.name === ErrorItemsTask);
    if (errorTasks.length > 1) throw new Error('ErrorItems task identity is ambiguous');
    const errorTask = errorTasks[0];
    const errorItemUids = [...(errorTask?.itemUids ?? [])];
    const reverseMode = confirmed.reverseMode;
    const itemUids = buildTaskItems({items: input.items.map(item => ({...item})), selectedTopics: [...input.draft.selectedTopics], errorItemUids,
      plannedDayItemCount: input.draft.plannedDayItemCount, maxFreshItemCount: input.draft.maxFreshItemCount,
      isReverse: reverseMode, now: input.now}).map(item => item.uid);
    return freezeProjection({baseRevision: confirmed.revision, reverseMode, taskName: input.draft.taskName,
      selectedTopics: input.draft.selectedTopics, plannedDayItemCount: input.draft.plannedDayItemCount,
      maxFreshItemCount: input.draft.maxFreshItemCount, itemUids});
  }

  private async save(taskList: LearnTask[], selected: string, context: CommandContext): Promise<TaskResult<SharedTaskSnapshot['taskList']>> {
    const outcome = await this.repository.persist(taskList, selected, context);
    if (outcome.status !== 'committed') return outcome.status === 'unknown' ? outcome : {status: 'not-committed', reason: outcome.reason};
    const snapshot = this.publish(taskList, selected, context);
    return {status: 'committed', value: snapshot.taskList, snapshot};
  }

  async commitProjection(projection: PreparedTaskProjection, context: CommandContext): Promise<TaskResult<ReadonlyLearnTask>> {
    const current = this.getSnapshot();
    if (!current || current.revision !== projection.baseRevision) throw new Error('Prepared task projection is stale');
    if (current.reverseMode !== projection.reverseMode) throw new Error('Prepared task projection direction is stale');
    const old = current.taskList.find(task => task.name === projection.taskName);
    if (!old || current.taskList.filter(task => task.name === projection.taskName).length !== 1) throw new Error('Task name is missing or ambiguous');
    const next = current.taskList.map(task => task.name === projection.taskName ? {...cloneTask(task), selectedTopics: [...projection.selectedTopics],
      plannedDayItemCount: projection.plannedDayItemCount, maxFreshItemCount: projection.maxFreshItemCount,
      itemUids: [...projection.itemUids], indf: 0, indr: 0} : cloneTask(task));
    const outcome = await this.repository.persist(next, projection.taskName, context);
    if (outcome.status === 'unknown') throw new ApplyPersistenceUnknownError(outcome.error);
    if (outcome.status !== 'committed') return {status: 'not-committed', reason: outcome.reason};
    const snapshot = makeSnapshot(next, projection.taskName, current.revision + 1, context.generation, current.reverseMode);
    return {status: 'committed', value: snapshot.taskList.find(task => task.name === projection.taskName)!, snapshot};
  }

  async saveAs(input: {name: string; projection: PreparedTaskProjection; selection: 'preserve-current' | 'select-created'}, context: CommandContext): Promise<TaskResult<ReadonlyLearnTask>> {
    const current = this.getSnapshot();
    if (!current || current.revision !== input.projection.baseRevision) throw new Error('Prepared task projection is stale');
    if (current.taskList.some(task => task.name === input.name)) throw new Error('Task name already exists');
    const created: LearnTask = {name: input.name, selectedTopics: [...input.projection.selectedTopics], plannedDayItemCount: input.projection.plannedDayItemCount,
      maxFreshItemCount: input.projection.maxFreshItemCount, itemUids: [...input.projection.itemUids], indf: 0, indr: 0};
    // Save as always persists task creation against the currently confirmed selection.
    // The explicit policy is retained for the application caller to coordinate any activation.
    const selected = current.selectedTaskName;
    const result = await this.save([...current.taskList.map(cloneTask), created], selected, context);
    return result.status === 'committed'
      ? {...result, value: result.snapshot.taskList.find(task => task.name === input.name)!, selectionRequest: input.selection}
      : result;
  }

  async deleteTask(name: string, options: {replacementSelectedTaskName?: string}, context: CommandContext): Promise<TaskResult<void>> {
    const current = this.getSnapshot();
    if (!current) throw new Error('Task state is not loaded');
    if (!options.replacementSelectedTaskName) throw new Error('Delete requires an explicit replacement selection');
    const target = current.taskList.filter(task => task.name === name);
    const rest = current.taskList.filter(task => task.name !== name).map(cloneTask);
    if (target.length !== 1 || !rest.length || !rest.some(task => task.name === options.replacementSelectedTaskName)) throw new Error('Delete policy or task identity is invalid');
    if (name !== current.selectedTaskName) return this.save(rest, current.selectedTaskName, context).then(r => r.status === 'committed' ? {...r, value: undefined} : r);
    return this.save(rest, options.replacementSelectedTaskName, context).then(r => r.status === 'committed' ? {...r, value: undefined} : r);
  }

  async advanceCursor(input: {taskName: string; direction: 'forward' | 'reverse'; expectedCursor: number; expectedRevision: number; phraseUid?: string | null; isCancelled?: () => boolean}, context: CommandContext): Promise<TaskResult<ReadonlyLearnTask>> {
    const current = this.getSnapshot();
    if (!current || current.revision !== input.expectedRevision) throw new Error('Task revision is stale');
    const matches = current.taskList.filter(task => task.name === input.taskName);
    if (matches.length !== 1) throw new Error('Task name is missing or ambiguous');
    const task = matches[0], key = input.direction === 'reverse' ? 'indr' : 'indf';
    if (task[key] !== input.expectedCursor) throw new Error('Task cursor is stale');
    const nextCursor = task.itemUids.length ? (task[key] + 1) % task.itemUids.length : 0;
    const list = current.taskList.map(value => value.name === task.name ? {...cloneTask(value), [key]: nextCursor} : cloneTask(value));
    const outcome = await this.repository.persistCursor(list, input.isCancelled ?? (() => false), context);
    if (outcome.status === 'unknown') return outcome;
    if (outcome.status !== 'committed') return {status: 'not-committed', reason: outcome.reason};
    const snapshot = this.publish(list, current.selectedTaskName, context, input.phraseUid);
    return {status: 'committed', value: snapshot.taskList.find(value => value.name === task.name)!, snapshot};
  }

  async commitMatchedOperation(input: {transition: MatchedCursorTransition; phraseUid: string; item: SpItem; result: import('../db/speechDb').SpItemResult}, context: CommandContext): Promise<TaskResult<ReadonlyLearnTask>> {
    const current = this.getSnapshot();
    if (!current || current.revision !== input.transition.expectedRevision) throw new Error('Matched task revision is stale');
    const matches = current.taskList.filter(task => task.name === input.transition.taskName);
    if (matches.length !== 1) throw new Error('Matched task name is missing or ambiguous');
    const task = matches[0];
    const cursorKey = input.transition.direction === 'reverse' ? 'indr' : 'indf';
    if (task[cursorKey] !== input.transition.expectedCursor || task.itemUids[task[cursorKey]] !== input.phraseUid) {
      throw new Error('Matched phrase cursor is stale');
    }
    const taskList = current.taskList.map(value => value.name === task.name
      ? {...cloneTask(value), [cursorKey]: input.transition.nextCursor}
      : cloneTask(value));
    const outcome = await this.repository.persistMatched({item: input.item, result: input.result,
      taskList, selectedTaskName: current.selectedTaskName}, context);
    if (outcome.status !== 'committed') return outcome.status === 'unknown'
      ? outcome : {status: 'not-committed', reason: outcome.reason};
    const snapshot = this.publish(taskList, current.selectedTaskName, context, input.transition.nextPhraseUid);
    return {status: 'committed', value: snapshot.taskList.find(value => value.name === task.name)!, snapshot};
  }

  async addErrorItem(uid: string, context: CommandContext): Promise<TaskResult<ReadonlyLearnTask>> {
    const current = this.getSnapshot();
    if (!current) throw new Error('Task state is not loaded');
    const existing = current.taskList.filter(task => task.name === ErrorItemsTask);
    if (existing.length > 1) throw new Error('ErrorItems task name is ambiguous');
    const task = existing[0] ? cloneTask(existing[0]) : {name: ErrorItemsTask, selectedTopics: [ErrorItemsTaskTopic], plannedDayItemCount: 10,
      maxFreshItemCount: 10, itemUids: [], indf: 0, indr: 0};
    task.itemUids.push(uid);
    while (task.itemUids.length > task.plannedDayItemCount) task.itemUids.shift();
    const list = existing.length ? current.taskList.map(value => value.name === ErrorItemsTask ? task : cloneTask(value)) : [...current.taskList.map(cloneTask), task];
    const result = await this.save(list, current.selectedTaskName, context);
    return result.status === 'committed' ? {...result, value: result.snapshot.taskList.find(value => value.name === ErrorItemsTask)!} : result;
  }
}
