import {test, expect} from '@jest/globals';
import {
  schedulingSnapshot,
  selectPhrase,
} from '../src/tasks/PhraseSchedulingPolicy';

test.each([1, 2, 3, 4] as const)(
  'D%i checks directional time boundaries without fallback',
  difficulty => {
    const phrases = schedulingSnapshot([
      {uid: 'a', topic: 't', dfcltR: difficulty, tsr: 5, intr: 12},
    ]);
    const now = difficulty === 1 ? 17 : 15;
    const input = {
      phrases,
      direction: 'reverse' as const,
      itemUids: ['a'],
      now,
      minimumRepeatIntervalMs: 10,
    };
    expect(selectPhrase({...input, now: now - 1})).toEqual({
      status: 'no-eligible',
    });
    expect(selectPhrase(input)).toMatchObject({uid: 'a'});
    expect(
      selectPhrase({...input, direction: 'forward', now: 1}),
    ).toMatchObject({uid: 'a'});
  },
);
