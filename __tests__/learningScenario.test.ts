import {test, expect} from '@jest/globals';
import {calculateMssAnswer} from '../src/tasks/mssAlgorithm';
import {
  schedulingSnapshot,
  selectPhrase,
} from '../src/tasks/PhraseSchedulingPolicy';

test('ten successive answers compose from the previous MSS and never escape the task', () => {
  let phrases = schedulingSnapshot([
    {uid: 'a', topic: 'topic'},
    {uid: 'outside', topic: 'topic'},
  ]);
  for (let i = 1; i <= 10; i++) {
    const now = i * 100;
    const input = {
      itemUids: ['a'],
      phrases,
      direction: 'forward' as const,
      now,
      minimumRepeatIntervalMs: 100,
    };
    expect(selectPhrase(input)).toMatchObject({uid: 'a'});
    const row = phrases.a;
    const answer = calculateMssAnswer({
      difficultyAtAnswer: row.dfcltF,
      previousMss: row.mssF,
      automaticDifficultyAdjustmentEnabled: true,
      hints: {hintedWordCount: 0, totalWordCount: 2, fullPhraseHint: false},
    });
    expect(answer.mss).toBeGreaterThan(row.mssF ?? 0);
    phrases = schedulingSnapshot([
      {
        ...row,
        tsf: now,
        dfcltF: answer.difficultyAfterAnswer,
        mssF: answer.mss,
      },
      phrases.outside,
    ]);
    expect(selectPhrase({...input, phrases})).toEqual({status: 'no-eligible'});
    expect(phrases.a.mssR).toBeNull();
  }
});
