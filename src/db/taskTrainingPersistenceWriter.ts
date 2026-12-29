import type {PersistenceAttemptOutcome} from '../application/PersistenceCoordinator';
import type {TaskTrainingPersistencePayload} from '../application/TaskTrainingPersistencePayload';
import {openSpeechDb, persistMatchedOperationTransaction} from './speechDb';
import {runTrainingTransaction} from './trainingTransaction';

/** One attempt for an immutable, coordinator-validated snapshot. */
export async function writeTaskTrainingPersistencePayload(
  payload: TaskTrainingPersistencePayload,
): Promise<PersistenceAttemptOutcome> {
  try {
    if (payload.kind === 'matched-operation') {
      return await persistMatchedOperationTransaction(
        {uid: payload.phraseUid},
        payload.scheduling,
        payload.settings,
        payload.mssHistory,
      );
    }
    const db = await openSpeechDb();
    if (payload.kind === 'phrase-difficulty-update') {
      return await runTrainingTransaction(db, '', payload);
    }
    const settings = JSON.stringify(payload.settings);
    return await runTrainingTransaction(db, settings, {kind: payload.kind});
  } catch (error) {
    return {status: 'unknown', error};
  }
}
