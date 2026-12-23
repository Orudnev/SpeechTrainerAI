import type {AppContextStore, SharedTaskSnapshot} from '../application/AppContext';
import {resolvePhraseSelection} from '../application/TrainingController';

/** Projects the confirmed active UID onto loaded Trainer rows without choosing a fallback row. */
export function findTrainerPhraseRowIndex(items: readonly {uid: string}[], phraseUid: string | null): number {
  return phraseUid == null ? -1 : items.findIndex(item => item.uid === phraseUid);
}

/** True only when the local index identifies an actual loaded phrase row. */
export function hasSelectedTrainerPhrase<T extends {uid: string}>(items: readonly T[], phraseIndex: number): boolean {
  return Number.isInteger(phraseIndex) && phraseIndex >= 0 && phraseIndex < items.length && Boolean(items[phraseIndex]?.uid);
}

/** Shared gate used immediately before the Trainer loop can schedule TTS/ASR work. */
export function canStartTrainerSpeech({
  startupReady, hasSelectedPhrase, trainerActive, activationReady,
}: {
  startupReady: boolean;
  hasSelectedPhrase: boolean;
  trainerActive: boolean;
  activationReady: boolean;
}): boolean {
  return startupReady && hasSelectedPhrase && trainerActive && activationReady;
}

/** Captures one mounted Trainer activation so old async work stays stale after a quick return. */
export function captureTrainerActivationGuard(
  isActive: () => boolean,
  getLifecycle: () => number,
): () => boolean {
  const lifecycle = getLifecycle();
  return () => isActive() && getLifecycle() === lifecycle;
}

function sameValues(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function hasConfirmedSelection(snapshot: SharedTaskSnapshot): boolean {
  const selection = resolvePhraseSelection(snapshot, snapshot.reverseMode ? 'reverse' : 'forward');
  return selection.status === 'selected' && selection.phraseUid === snapshot.phraseUid;
}

/** Cursor commits also increment revision. Only reuse an already resolved, unchanged task. */
function canKeepActivation(previous: SharedTaskSnapshot, next: SharedTaskSnapshot): boolean {
  if (previous.selectedTaskName !== next.selectedTaskName || previous.reverseMode !== next.reverseMode ||
      !hasConfirmedSelection(previous) || !hasConfirmedSelection(next)) return false;
  const before = previous.taskList.find(task => task.name === previous.selectedTaskName)!;
  const after = next.taskList.find(task => task.name === next.selectedTaskName)!;
  return before.plannedDayItemCount === after.plannedDayItemCount &&
    before.maxFreshItemCount === after.maxFreshItemCount &&
    sameValues(before.selectedTopics, after.selectedTopics) &&
    sameValues(before.itemUids, after.itemUids);
}

export function subscribeToTrainerTaskRevisionChanges(
  taskState: AppContextStore,
  onRevisionChanged: () => void,
): () => void {
  let previous = taskState.getTaskSnapshot();
  return taskState.subscribeTask(snapshot => {
    const prior = previous;
    previous = snapshot;
    if (prior && (snapshot.revision === prior.revision || canKeepActivation(prior, snapshot))) return;
    onRevisionChanged();
  });
}

/** Routes changed phrase cursors to the Trainer only while its page is active. */
export function subscribeToTrainerPhraseChanges(
  taskState: AppContextStore,
  isActive: () => boolean,
  onPhraseChanged: (snapshot: SharedTaskSnapshot) => void,
): () => void {
  const initial = taskState.getTaskSnapshot();
  let previousPhraseUid = initial?.phraseUid ?? null;
  let previousReverseMode = initial?.reverseMode ?? false;
  return taskState.subscribeTask(snapshot => {
    const directionChanged = snapshot.reverseMode !== previousReverseMode;
    if (snapshot.phraseUid === previousPhraseUid && !directionChanged) return;
    previousPhraseUid = snapshot.phraseUid;
    previousReverseMode = snapshot.reverseMode;
    if (!isActive() && !directionChanged) return;
    onPhraseChanged(snapshot);
  });
}
