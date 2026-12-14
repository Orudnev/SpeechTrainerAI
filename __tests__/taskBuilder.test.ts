import {describe, expect, test} from '@jest/globals';
import {SpItem} from '../src/db/speechDb';
import {buildTaskItems, ErrorItemsTaskTopic} from '../src/tasks/taskBuilder';

const now = new Date('2026-06-10T12:00:00.000Z').getTime();

function item(uid: string, topic = 'one', patch: Partial<SpItem> = {}): SpItem {
  return {uid, topic, q: uid, a: uid, ...patch};
}

function build(
  items: SpItem[],
  changes: Partial<Parameters<typeof buildTaskItems>[0]> = {},
) {
  return buildTaskItems({
    items,
    selectedTopics: [],
    errorItemUids: [],
    plannedDayItemCount: 20,
    maxFreshItemCount: 20,
    isReverse: false,
    now,
    ...changes,
  });
}

describe('Task Domain Builder', () => {
  test('returns the same result for identical inputs and now', () => {
    const items = [
      item('new'),
      item('review', 'one', {
        cntf: 2,
        correctf: 1,
        tsf: now - 400_000,
        intf: 300_000,
      }),
    ];
    expect(build(items).map(row => row.uid)).toEqual(
      build(items).map(row => row.uid),
    );
  });

  test('uses the explicit now when classifying due items', () => {
    const due = item('due', 'one', {
      cntf: 2,
      correctf: 1,
      tsf: now,
      intf: 300_000,
    });
    const fresh = item('fresh');
    expect(build([due, fresh], {now: now - 1}).map(row => row.uid)).toEqual([
      'fresh',
      'due',
    ]);
    expect(
      build([due, fresh], {now: now + 400_000}).map(row => row.uid),
    ).toEqual(['due', 'fresh']);
  });

  test('filters by one topic or several topics', () => {
    const items = [item('a', 'one'), item('b', 'two'), item('c', 'three')];
    expect(build(items, {selectedTopics: ['two']}).map(row => row.uid)).toEqual(
      ['b'],
    );
    expect(
      build(items, {selectedTopics: ['one', 'three']}).map(row => row.uid),
    ).toEqual(['a', 'c']);
  });

  test('an empty topic selection includes every topic', () => {
    expect(
      build([item('a', 'one'), item('b', 'two')]).map(row => row.uid),
    ).toEqual(['a', 'b']);
  });

  test('filters ErrorItems by explicit UIDs, including an empty or absent list', () => {
    const items = [item('a'), item('b')];
    expect(
      build(items, {
        selectedTopics: [ErrorItemsTaskTopic],
        errorItemUids: ['b'],
      }).map(row => row.uid),
    ).toEqual(['b']);
    expect(
      build(items, {selectedTopics: [ErrorItemsTaskTopic], errorItemUids: []}),
    ).toEqual([]);
    expect(build(items, {selectedTopics: [ErrorItemsTaskTopic]})).toEqual([]);
  });

  test('removes duplicate UIDs and respects both count limits', () => {
    const items = [item('a'), item('a'), item('b'), item('c')];
    expect(build(items, {maxFreshItemCount: 3}).map(row => row.uid)).toEqual([
      'a',
      'b',
    ]);
    expect(
      build([item('a'), item('b'), item('c')], {maxFreshItemCount: 2}).map(
        row => row.uid,
      ),
    ).toEqual(['a', 'b']);
    expect(build(items, {plannedDayItemCount: 1}).map(row => row.uid)).toEqual([
      'a',
    ]);
  });

  test('uses reverse direction scheduling fields', () => {
    const row = item('reverse-due', 'one', {
      cntf: 1,
      correctf: 0,
      intf: 300_000,
      tsf: now,
      cntr: 1,
      intr: 300_000,
      tsr: now - 400_000,
      correctr: 1,
    });
    expect(build([row], {isReverse: false})).toEqual([]);
    expect(build([row], {isReverse: true}).map(result => result.uid)).toEqual([
      'reverse-due',
    ]);
  });

  test('does not mutate input arrays or change the original item order', () => {
    const items = [item('c', 'two'), item('a', 'one'), item('b', 'two')];
    const selectedTopics = ['two', 'one'];
    const errorItemUids = ['b', 'c'];
    const itemsSnapshot = items.map(row => ({...row}));
    const selectedTopicsSnapshot = [...selectedTopics];
    const errorItemUidsSnapshot = [...errorItemUids];

    buildTaskItems({
      items,
      selectedTopics,
      errorItemUids,
      plannedDayItemCount: 20,
      maxFreshItemCount: 20,
      isReverse: false,
      now,
    });

    expect(items).toEqual(itemsSnapshot);
    expect(items.map(row => row.uid)).toEqual(['c', 'a', 'b']);
    expect(selectedTopics).toEqual(selectedTopicsSnapshot);
    expect(errorItemUids).toEqual(errorItemUidsSnapshot);
  });

  test('orders overdue, fresh, then other and returns an empty result when limited to zero', () => {
    const rows = [
      item('other', 'one', {cntf: 4, correctf: 2, intf: 900_000, tsf: now}),
      item('fresh'),
      item('overdue', 'one', {
        cntf: 4,
        correctf: 2,
        intf: 300_000,
        tsf: now - 400_000,
      }),
    ];
    expect(build(rows).map(row => row.uid)).toEqual([
      'overdue',
      'fresh',
      'other',
    ]);
    expect(build(rows, {plannedDayItemCount: 0})).toEqual([]);
  });
});
