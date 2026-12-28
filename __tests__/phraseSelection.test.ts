import {test, expect} from '@jest/globals';
import {
  schedulingSnapshot,
  selectPhrase,
} from '../src/tasks/PhraseSchedulingPolicy';
const phrases = schedulingSnapshot([
  {uid: 'first', topic: 'a', dfcltF: 1, mssF: 95, tsf: 10, intf: 1, tsr: 100},
  {uid: 'second', topic: 'a', dfcltF: 1, mssF: 15, tsf: 10, intf: 5, tsr: 99},
  {uid: 'third', topic: 'b', dfcltF: 4},
]);
const input = {
  phrases,
  direction: 'forward' as const,
  itemUids: ['missing', 'first', 'second'],
  now: 20,
  minimumRepeatIntervalMs: 10,
};
test('D1 timestamp ties preserve task order regardless of MSS and interval', () => {
  expect(selectPhrase(input)).toEqual({
    status: 'selected',
    index: 1,
    uid: 'first',
  });
  expect(selectPhrase({...input, now: 19})).toEqual({status: 'no-eligible'});
  expect(
    selectPhrase({...input, direction: 'reverse', now: 110}),
  ).toMatchObject({uid: 'second'});
});
test('an eligible current UID may win again and timestamp zero bypasses both intervals', () => {
  const fresh = schedulingSnapshot([{...phrases.first, tsf: 0, intf: 1000}]);
  expect(selectPhrase({...input, now: 1, phrases: fresh})).toMatchObject({
    uid: 'first',
  });
});
