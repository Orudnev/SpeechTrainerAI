import {selectPhrase, type PhraseSchedulingSnapshot} from '../tasks/PhraseSchedulingPolicy';
import {getAppSettingValue} from '../db/settings';
import type {AppContextStore, SharedTaskSnapshot} from './AppContext';
import type {TaskManager, TaskResult} from './TaskManager';
import type {CommandContext, TrainingCommandRuntime} from './TrainingCommandQueue';

export type NextPhraseResult =
  | {status: 'advanced'; snapshot: SharedTaskSnapshot}
  | {status: 'cancelled' | 'no-previous' | 'no-eligible' | 'empty' | 'no-task'}
  | {status: 'failed'; reason: unknown};

export type MatchedCursorTransition = Readonly<{
  taskName: string;
  direction: 'forward' | 'reverse';
  expectedCursor: number;
  expectedRevision: number;
  nextCursor: number;
  nextPhraseUid: string | null;
}>;

type TrainingRuntime = Pick<TrainingCommandRuntime, 'run'>;

export type PhraseSelection =
  | Readonly<{status: 'selected'; taskName: string; direction: 'forward' | 'reverse'; phraseUid: string}>
  | Readonly<{status: 'empty'; taskName: string; direction: 'forward' | 'reverse'; phraseUid: null}>
  | Readonly<{status: 'no-task'; direction: 'forward' | 'reverse'; phraseUid: null}>
  | Readonly<{status: 'invalid-cursor'; taskName: string; direction: 'forward' | 'reverse'; phraseUid: null}>;

export type PhraseSelectionResult = PhraseSelection | Readonly<{
  status: 'conflict'; direction: 'forward' | 'reverse'; phraseUid: null;
}>;

/** Resolves the active UID from one supplied confirmed snapshot without modifying it. */
export function resolvePhraseSelection(
  snapshot: Pick<SharedTaskSnapshot, 'taskList'|'selectedTaskName'> | null,
  direction: 'forward' | 'reverse',
): PhraseSelection {
  if (!snapshot) return Object.freeze({status: 'no-task', direction, phraseUid: null});
  const matches = snapshot.taskList.filter(task => task.name === snapshot.selectedTaskName);
  if (matches.length !== 1) return Object.freeze({status: 'no-task', direction, phraseUid: null});
  const task = matches[0];
  if (task.itemUids.length === 0) return Object.freeze({status: 'empty', taskName: task.name, direction, phraseUid: null});
  const cursor = direction === 'reverse' ? task.indr : task.indf;
  if (!Number.isInteger(cursor) || cursor < 0 || cursor >= task.itemUids.length) {
    return Object.freeze({status: 'invalid-cursor', taskName: task.name, direction, phraseUid: null});
  }
  return Object.freeze({status: 'selected', taskName: task.name, direction, phraseUid: task.itemUids[cursor]});
}

/** Coordinates cursor navigation while keeping confirmed state in AppContextStore. */
export class TrainingController {
  private nextPhraseInFlight: Promise<NextPhraseResult> | null = null;
  private readonly skippedBySnapshot = new WeakMap<SharedTaskSnapshot, ReadonlySet<string>>();

  constructor(
    private readonly taskManager: TaskManager,
    private readonly appContext: AppContextStore,
    private readonly runtime: TrainingRuntime,
  ) {}

  /** Resolves a supplied confirmed candidate using its own published direction. */
  resolvePhraseSelectionForCurrentDirection(snapshot: SharedTaskSnapshot): PhraseSelection {
    return resolvePhraseSelection(snapshot, snapshot.reverseMode ? 'reverse' : 'forward');
  }

  /** Resolves the current cursor and publishes its UID without task persistence. */
  selectCurrentPhrase(): Promise<PhraseSelectionResult> {
    return this.runtime.run<PhraseSelectionResult>('training-select-current-phrase', () => {
      const current = this.appContext.getTaskSnapshot();
      if (!current) return resolvePhraseSelection(null, 'forward');
      const selection = this.resolvePhraseSelectionForCurrentDirection(current);
      if (selection.status === 'no-task' || selection.status === 'invalid-cursor') return selection;
      const published = current && this.appContext.publishPhraseSelection(current.revision, selection.phraseUid);
      return published ? selection : Object.freeze({status: 'conflict', direction: selection.direction, phraseUid: null});
    }, undefined, 'application');
  }

  /** Calculates the cursor projection for an already matched displayed phrase. */
  prepareMatchedTransition(phraseUid: string, direction: 'forward' | 'reverse', phrases: PhraseSchedulingSnapshot, now:number, minimumRepeatIntervalMs:number): MatchedCursorTransition | null {
    const current = this.appContext.getTaskSnapshot();
    if (!current || current.phraseUid !== phraseUid) return null;
    if ((direction === 'reverse') !== current.reverseMode) return null;
    const tasks = current.taskList.filter(task => task.name === current.selectedTaskName);
    if (tasks.length !== 1) return null;
    const task = tasks[0];
    if (task.itemUids.length === 0) return null;
    const key = direction === 'reverse' ? 'indr' : 'indf';
    const cursor = task[key];
    if (!Number.isInteger(cursor) || cursor < 0 || cursor >= task.itemUids.length || task.itemUids[cursor] !== phraseUid) return null;
    const selected = selectPhrase({itemUids: task.itemUids, direction, phrases, now, minimumRepeatIntervalMs});
    const nextCursor = selected.status === 'selected' ? selected.index : cursor;
    return Object.freeze({taskName: task.name, direction, expectedCursor: cursor,
      expectedRevision: current.revision, nextCursor, nextPhraseUid: selected.status === 'selected' ? selected.uid : null});
  }

  previousPhrase(isCancelled: () => boolean = () => false): Promise<NextPhraseResult> {
    if (isCancelled()) return Promise.resolve({status: 'cancelled'});
    return this.navigate('previous', isCancelled);
  }

  nextPhrase(isCancelled: () => boolean = () => false): Promise<NextPhraseResult> {
    if (isCancelled()) return Promise.resolve({status: 'cancelled'});
    if (this.nextPhraseInFlight) return this.nextPhraseInFlight;
    const transition = this.navigate('next', isCancelled);
    this.nextPhraseInFlight = transition;
    const clearInFlight = () => {
      if (this.nextPhraseInFlight === transition) this.nextPhraseInFlight = null;
    };
    void transition.then(clearInFlight, clearInFlight);
    return transition;
  }

  private navigate(navigation: 'next' | 'previous', isCancelled: () => boolean): Promise<NextPhraseResult> {
    return this.runtime.run<NextPhraseResult>(`training-${navigation}-phrase`, async (context: CommandContext): Promise<NextPhraseResult> => {
      if (isCancelled()) return {status: 'cancelled'};
      const current = this.appContext.getTaskSnapshot();
      if (!current) return {status: 'no-task'};
      const tasks = current.taskList.filter(task => task.name === current.selectedTaskName);
      if (tasks.length !== 1) return {status: 'no-task'};
      const task = tasks[0];


      const direction = current.reverseMode ? 'reverse' : 'forward';
      const cursorKey = direction === 'reverse' ? 'indr' : 'indf';
      let phraseUid: string;
      let skipped: Set<string> | undefined;
      if (navigation === 'previous') {
        const previous = this.appContext.getPreviousPhraseUid();
        if (!previous || !task.itemUids.includes(previous)) return {status: 'no-previous'};
        phraseUid = previous;
      } else {
        // Skipping doesn't change difficulty or timestamps. Without exclusions
        // the scheduler can keep returning the same highest-priority phrase.
        skipped = new Set(this.skippedBySnapshot.get(current));
        if (current.phraseUid) skipped.add(current.phraseUid);
        const now = Date.now();
        const choose = (excluded: ReadonlySet<string>) => selectPhrase({
          itemUids: task.itemUids.filter(uid => !excluded.has(uid)),
          direction, now, phrases: current.phraseScheduling,
          minimumRepeatIntervalMs: getAppSettingValue('minimumRepeatIntervalMs'),
        });
        let selection = choose(skipped);
        if (selection.status === 'no-eligible' && skipped.size > 1) {
          skipped.clear();
          if (current.phraseUid) skipped.add(current.phraseUid);
          selection = choose(skipped);
        }
        if (selection.status === 'no-eligible') return selection;
        phraseUid = selection.uid;
      }
      const result: TaskResult<unknown> = await this.taskManager.advanceCursor({
        taskName: task.name,
        direction,
        expectedCursor: task[cursorKey],
        expectedRevision: current.revision,
        phraseUid,
        navigation,
        isCancelled,
      }, context);
      if (result.status === 'unknown') {
        const error = new Error('Cursor persistence outcome is unknown');
        Object.assign(error, {requiresReconciliation: true});
        throw error;
      }
      if (result.status !== 'committed') return {status: isCancelled() ? 'cancelled' : 'failed', reason: result};
      if (skipped) this.skippedBySnapshot.set(result.snapshot, skipped);
      return {status: 'advanced', snapshot: result.snapshot};
    }, undefined, 'training').catch(reason => {
      if (reason && typeof reason === 'object' && (reason as {requiresReconciliation?: unknown}).requiresReconciliation === true) throw reason;
      return isCancelled() ? {status: 'cancelled' as const} : {status: 'failed' as const, reason};
    });
  }
}
