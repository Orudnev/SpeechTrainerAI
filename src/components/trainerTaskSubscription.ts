import type {AppContextStore, SharedTaskSnapshot} from '../application/AppContext';

/** Projects the confirmed active UID onto loaded Trainer rows without choosing a fallback row. */
export function findTrainerPhraseRowIndex(items: readonly {uid: string}[], phraseUid: string | null): number {
  return phraseUid == null ? -1 : items.findIndex(item => item.uid === phraseUid);
}

/** Routes changed phrase cursors to the Trainer only while its page is active. */
export function subscribeToTrainerPhraseChanges(
  taskState: AppContextStore,
  isActive: () => boolean,
  onPhraseChanged: (snapshot: SharedTaskSnapshot) => void,
): () => void {
  let previousPhraseUid = taskState.getTaskSnapshot()?.phraseUid ?? null;
  return taskState.subscribeTask(snapshot => {
    if (snapshot.phraseUid === previousPhraseUid) return;
    previousPhraseUid = snapshot.phraseUid;
    if (!isActive() || snapshot.phraseUid == null) return;
    onPhraseChanged(snapshot);
  });
}
