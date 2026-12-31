import {schedulingSnapshot, type PhraseSchedulingSnapshot, type PhraseSchedulingState} from '../tasks/PhraseSchedulingPolicy';
import type {LearnTask} from '../helpers/getNextItemUid';

export type ReadonlyLearnTask = Readonly<Omit<LearnTask, 'selectedTopics' | 'itemUids'> & {
  selectedTopics: readonly string[];
  itemUids: readonly string[];
}>;

export type SharedTaskSnapshot = Readonly<{
  phraseScheduling: PhraseSchedulingSnapshot;
  phraseSchedulingRevision: number;
  revision: number;
  commandGeneration: number;
  reverseMode: boolean;
  taskList: readonly ReadonlyLearnTask[];
  selectedTaskName: string;
  phraseUid: string | null;
}>;

function isolate(tasks: readonly ReadonlyLearnTask[]): LearnTask[] {
  return tasks.map(task => ({...task, selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids]}));
}

/** Atomic shared read view for the currently confirmed task projection. */
export class AppContextStore {
  private readonly phraseHistory: string[] = [];

  getPreviousPhraseUid(): string | undefined {
    return this.phraseHistory[this.phraseHistory.length - 1];
  }

  private snapshot: SharedTaskSnapshot | null = null;
  // Copy on subscription changes so notification can iterate a stable list without copying it.
  private listeners: readonly ((snapshot: SharedTaskSnapshot) => void)[] = [];

  getTaskSnapshot(): SharedTaskSnapshot | null { return this.snapshot; }

  subscribeTask(listener: (snapshot: SharedTaskSnapshot) => void): () => void {
    if (!this.listeners.includes(listener)) this.listeners = [...this.listeners, listener];
    return () => { this.listeners = this.listeners.filter(item => item !== listener); };
  }

  /** Publishes only the active phrase when the confirmed task revision is unchanged. */
  publishPhraseSelection(expectedRevision: number, phraseUid: string | null): SharedTaskSnapshot | null {
    const current = this.snapshot;
    if (!current || current.revision !== expectedRevision) return null;
    if (current.phraseUid === phraseUid) return current;
    const taskList = current.taskList.map(task => ({...task,
      selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids],
    }));
    return this.publishTaskSnapshot({...current, taskList, phraseUid});
  }

  /** Publishes the confirmed direction and its cursor-selected phrase as one transition. */
  publishTrainingDirection(
    expectedRevision: number,
    reverseMode: boolean,
    phraseUid: string | null,
  ): SharedTaskSnapshot | null {
    const current = this.snapshot;
    if (!current || current.revision !== expectedRevision) return null;
    if (current.reverseMode === reverseMode && current.phraseUid === phraseUid) return current;
    const taskList = current.taskList.map(task => ({...task,
      selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids],
    }));
    return this.publishTaskSnapshot({...current, taskList, reverseMode, phraseUid});
  }

  publishTaskSnapshot(input: Omit<SharedTaskSnapshot, 'taskList' | 'phraseUid' | 'reverseMode' | 'phraseScheduling' | 'phraseSchedulingRevision'> & {
    phraseScheduling?: PhraseSchedulingSnapshot;
    taskList: readonly ReadonlyLearnTask[]; phraseUid?: string | null; reverseMode?: boolean;
  }, navigation: 'next' | 'previous' = 'next'): SharedTaskSnapshot {
    const prior = this.snapshot?.phraseScheduling ?? schedulingSnapshot([]);
    const incoming = input.phraseScheduling ?? prior;
    const changed = incoming !== prior && (Object.keys(incoming).length !== Object.keys(prior).length ||
      Object.keys(incoming).some(uid => {
        const row = incoming[uid];
        return row !== prior[uid] && (!prior[uid] || (Object.keys(row) as (keyof PhraseSchedulingState)[]).some(key => row[key] !== prior[uid][key]));
      }));
    const next = Object.freeze({
      phraseScheduling: changed ? schedulingSnapshot(Object.values(incoming), prior) : prior,
      phraseSchedulingRevision: (this.snapshot?.phraseSchedulingRevision ?? 0) + Number(changed),
      revision: input.revision,
      commandGeneration: input.commandGeneration,
      reverseMode: input.reverseMode ?? this.snapshot?.reverseMode ?? false,
      taskList: Object.freeze(isolate(input.taskList).map(task => Object.freeze({...task,
        selectedTopics: Object.freeze([...task.selectedTopics]), itemUids: Object.freeze([...task.itemUids]),
      }))),
      selectedTaskName: input.selectedTaskName,
      phraseUid: input.phraseUid !== undefined ? input.phraseUid : this.snapshot?.phraseUid ?? null,
    });
    return this.publish(next, navigation);
  }

  /** Only for deeply frozen snapshots. Assignment completes publication before notifications. */
  publishPreparedSnapshot(preparedSnapshot: SharedTaskSnapshot): SharedTaskSnapshot {
    const current = this.snapshot;
    if (current && (preparedSnapshot.phraseScheduling !== current.phraseScheduling ||
        preparedSnapshot.phraseSchedulingRevision !== current.phraseSchedulingRevision)) {
      throw new Error('Prepared task cannot replace scheduling state');
    }
    return this.publish(preparedSnapshot);
  }

  private publish(preparedSnapshot: SharedTaskSnapshot, navigation: 'next' | 'previous' = 'next'): SharedTaskSnapshot {
    // Include automatic advances after a match, and consume history only on publication.
    const prior = this.snapshot;
    if (!prior || prior.selectedTaskName !== preparedSnapshot.selectedTaskName ||
        prior.reverseMode !== preparedSnapshot.reverseMode) {
      this.phraseHistory.length = 0;
    } else if (navigation === 'previous') {
      this.phraseHistory.pop();
    } else if (prior.phraseUid && prior.phraseUid !== preparedSnapshot.phraseUid) {
      this.phraseHistory.push(prior.phraseUid);
    }
    this.snapshot = preparedSnapshot;
    const listeners = this.listeners;
    for (let index = 0; index < listeners.length; index++) {
      try {
        const listener = listeners[index];
        listener(preparedSnapshot);
      } catch (error) {
        try {
          console.error('AppContext task snapshot subscriber failed', error);
        } catch {
          // A failing diagnostic sink must not interrupt notification either.
        }
      }
    }
    return preparedSnapshot;
  }

  /** Applies one already-persisted candidate as a complete task/runtime state transition. */
  publishAppliedSnapshot(candidate: SharedTaskSnapshot): SharedTaskSnapshot {
    const taskList = candidate.taskList.map(task => ({...task,
      selectedTopics: [...task.selectedTopics], itemUids: [...task.itemUids],
    }));
    return this.publishTaskSnapshot({...candidate, taskList, phraseUid: candidate.phraseUid});
  }
}
