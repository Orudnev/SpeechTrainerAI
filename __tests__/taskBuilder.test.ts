import {expect, test} from '@jest/globals';
import {buildTaskItems} from '../src/tasks/taskBuilder';
import {
  schedulingSnapshot,
  selectPhrase,
} from '../src/tasks/PhraseSchedulingPolicy';
import {AppContextStore} from '../src/application/AppContext';

const phrases = schedulingSnapshot([
  {uid: 'a', topic: 't', dfcltF: 1, tsf: 10, intf: 50},
  {uid: 'b', topic: 't', dfcltF: 1, mssF: 49.99, tsf: 15},
  {uid: 'c', topic: 't', dfcltF: 2, tsf: 20, intf: 500},
  {uid: 'd', topic: 't', dfcltF: 3, tsf: 21},
  {uid: 'e', topic: 't', dfcltF: 4, tsf: 22, tsr: 40},
  {uid: 'f', topic: 't', dfcltF: 4, tsf: 23},
  {uid: 'outside', topic: 'x'},
]);
const items = Object.freeze(Object.values(phrases));
const pick = (now: number, itemUids = ['a', 'b', 'c', 'd', 'e', 'f']) =>
  selectPhrase({
    now,
    itemUids,
    phrases,
    direction: 'forward',
    minimumRepeatIntervalMs: 10,
  });
test('composition is stable, limited, topic scoped and independent of due time', () => {
  const input = {
    items,
    selectedTopics: ['t'],
    plannedDayItemCount: 6,
    isReverse: false,
  };
  expect(buildTaskItems(input).map(r => r.uid)).toEqual([
    'e',
    'f',
    'd',
    'c',
    'b',
    'a',
  ]);
  expect(
    buildTaskItems({...input, plannedDayItemCount: 2, isReverse: true}).map(
      r => r.uid,
    ),
  ).toEqual(['a', 'b']);
  expect(phrases.a.mssF).toBeNull();
});
test('closed full scan, exact minimum, retry, priorities and individual interval', () => {
  expect(pick(100, []).status).toBe('no-eligible');
  expect(pick(24).status).toBe('no-eligible');
  for (const [time, uid] of [
    [25, 'b'],
    [30, 'c'],
    [31, 'd'],
    [32, 'e'],
    [33, 'e'],
  ] as const)
    expect(pick(time)).toMatchObject({uid});
  expect(pick(59, ['a']).status).toBe('no-eligible');
  expect(pick(60, ['b', 'a'])).toMatchObject({uid: 'a', index: 1});
  expect(
    selectPhrase({
      phrases,
      direction: 'reverse',
      itemUids: ['e', 'a'],
      now: 41,
      minimumRepeatIntervalMs: 10,
    }),
  ).toMatchObject({uid: 'a'});
});
test('frozen projection has an independent revision, including additions and removals', () => {
  const store = new AppContextStore();
  const input = {
    taskList: [],
    revision: 1,
    commandGeneration: 0,
    selectedTaskName: 'x',
    phraseScheduling: phrases,
  };
  const first = store.publishTaskSnapshot(input);
  expect(Object.isFrozen(first.phraseScheduling.a)).toBe(true);
  expect(
    store.publishTaskSnapshot({
      ...input,
      revision: 2,
      phraseScheduling: schedulingSnapshot(items),
    }).phraseSchedulingRevision,
  ).toBe(1);
  expect(
    store.publishTaskSnapshot({...input, revision: 2, phraseScheduling: {}}),
  ).toMatchObject({revision: 2, phraseSchedulingRevision: 2});
});
