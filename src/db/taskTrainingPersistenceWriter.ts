import type {PersistenceAttemptOutcome} from '../application/PersistenceCoordinator';
import type {TaskTrainingPersistencePayload} from '../application/TaskTrainingPersistencePayload';
import {openSpeechDb} from './speechDb';
import {runTrainingTransaction} from './trainingTransaction';

/** One attempt for an immutable, coordinator-validated snapshot. */
export async function writeTaskTrainingPersistencePayload(
  payload: TaskTrainingPersistencePayload,
): Promise<PersistenceAttemptOutcome> {
  try {
    const settings = JSON.stringify(payload.settings);
    const db = await openSpeechDb();
    if (payload.kind === 'settings-snapshot') {
      return await runTrainingTransaction(db, settings, {kind: payload.kind});
    }
    const {phraseUid, statistics: s, result: r} = payload;
    return await runTrainingTransaction(db, settings, {
      kind: payload.kind,
      statistics: [
        s.cntf,
        s.cntr,
        s.df,
        s.dr,
        s.dwf,
        s.dwr,
        s.tsf,
        s.tsr,
        s.correctf,
        s.correctr,
        s.streakf,
        s.streakr,
        s.intf,
        s.intr,
        phraseUid,
      ],
      history: [phraseUid, r.tsf, r.tsr, r.mssf, r.mssr],
    });
  } catch (error) {
    return {status: 'unknown', error};
  }
}
