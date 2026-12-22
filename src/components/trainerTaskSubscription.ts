import type {AppContextStore, SharedTaskSnapshot} from '../application/AppContext';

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
  ttsReady, trainerDataReady, hasSelectedPhrase, trainerActive, activationReady,
}: {
  ttsReady: boolean;
  trainerDataReady: boolean;
  hasSelectedPhrase: boolean;
  trainerActive: boolean;
  activationReady: boolean;
}): boolean {
  return ttsReady && trainerDataReady && hasSelectedPhrase && trainerActive && activationReady;
}

/** Captures one mounted Trainer activation so old async work stays stale after a quick return. */
export function captureTrainerActivationGuard(
  isActive: () => boolean,
  getLifecycle: () => number,
): () => boolean {
  const lifecycle = getLifecycle();
  return () => isActive() && getLifecycle() === lifecycle;
}

/** Retriggers activation only for a new confirmed task revision, not phrase-only publication. */
export function subscribeToTrainerTaskRevisionChanges(
  taskState: AppContextStore,
  onRevisionChanged: () => void,
): () => void {
  let previousRevision = taskState.getTaskSnapshot()?.revision ?? null;
  return taskState.subscribeTask(snapshot => {
    if (snapshot.revision === previousRevision) return;
    previousRevision = snapshot.revision;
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
