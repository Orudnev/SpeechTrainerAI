import type {PersistenceAttemptOutcome} from '../application/PersistenceCoordinator';
import type {TaskTrainingPersistencePayload} from '../application/TaskTrainingPersistencePayload';
import {openSpeechDb} from './speechDb';
import {runTrainingTransaction} from './trainingTransaction';

/** One attempt for an immutable, coordinator-validated snapshot. */
export async function writeTaskTrainingPersistencePayload(
  payload: TaskTrainingPersistencePayload,
): Promise<PersistenceAttemptOutcome> {
  try {
    const db = await openSpeechDb();
    if (payload.kind === 'phrase-difficulty-update') {
      return await runTrainingTransaction(db, '', payload);
    }
    const settings = JSON.stringify(payload.settings);
    if (payload.kind === 'settings-snapshot') {
      return await runTrainingTransaction(db, settings, {kind: payload.kind});
    }
    const {phraseUid, statistics: s, mssHistory: h} = payload;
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
        s.dfcltF,
        s.dfcltR,
        s.mssF,
        s.mssR,
        phraseUid,
      ],
      history: [
        phraseUid,
        h.answeredAt,
        h.direction,
        h.difficulty,
        h.mss,
        h.hintedWordCount,
        h.totalWordCount,
        h.fullPhraseHint ? 1 : 0,
      ],
    });
  } catch (error) {
    return {status: 'unknown', error};
  }
}
