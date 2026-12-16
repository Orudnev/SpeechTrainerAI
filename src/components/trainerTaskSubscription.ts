import type {AppContextStore, SharedTaskSnapshot} from '../application/AppContext';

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
