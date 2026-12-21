import {describe, expect, it, jest} from '@jest/globals';
import {AppContextStore} from '../src/application/AppContext';
import {LearnTask} from '../src/helpers/getNextItemUid';

const task: LearnTask = {name: 'A', selectedTopics: ['topic'], plannedDayItemCount: 5, maxFreshItemCount: 2, itemUids: ['u1'], indf: 0, indr: 0};

describe('AppContextStore task snapshot', () => {
  it('assigns the prepared object before notifying the original set of listeners', () => {
    const store = new AppContextStore();
    const prepared = new AppContextStore().publishTaskSnapshot({
      taskList: [task], selectedTaskName: 'A', revision: 2, commandGeneration: 3, phraseUid: 'u1',
    });
    const seen: unknown[] = [];
    const late = jest.fn();
    store.subscribeTask(() => {
      seen.push(store.getTaskSnapshot());
      unsubscribe();
      store.subscribeTask(late);
    });
    const unsubscribe = store.subscribeTask(snapshot => seen.push(snapshot));
    expect(store.publishPreparedSnapshot(prepared)).toBe(prepared);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(prepared);
    expect(seen[1]).toBe(prepared);
    expect(late).not.toHaveBeenCalled();
  });

  it('starts unloaded and publishes one isolated snapshot to current subscribers', () => {
    const store = new AppContextStore();
    expect(store.getTaskSnapshot()).toBeNull();
    const seen: string[] = [];
    const unsubscribe = store.subscribeTask(snapshot => seen.push(`${snapshot.selectedTaskName}:${snapshot.taskList[0].itemUids[0]}`));
    const published = store.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', revision: 1, commandGeneration: 3});
    expect(seen).toEqual(['A:u1']);
    (task.itemUids as string[]).push('mutated-input');
    expect(published.taskList[0].itemUids).toEqual(['u1']);
    expect(Object.isFrozen(published.taskList[0].itemUids)).toBe(true);
    unsubscribe();
    store.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', revision: 2, commandGeneration: 4});
    expect(seen).toHaveLength(1);
  });

  it('replaces related task fields atomically with a single notification', () => {
    const store = new AppContextStore();
    const observations: Array<[number, string]> = [];
    store.subscribeTask(snapshot => observations.push([snapshot.taskList[0].indf, snapshot.selectedTaskName]));
    store.publishTaskSnapshot({taskList: [{...task, indf: 4}], selectedTaskName: 'A', revision: 1, commandGeneration: 1});
    store.publishTaskSnapshot({taskList: [{...task, indf: 0, indr: 0, name: 'B'}], selectedTaskName: 'B', revision: 2, commandGeneration: 2});
    expect(observations).toEqual([[4, 'A'], [0, 'B']]);
  });

  it('publishes a phrase-only change without advancing task revision or command generation', () => {
    const store = new AppContextStore();
    const seen: unknown[] = [];
    store.subscribeTask(snapshot => seen.push(snapshot));
    const initial = store.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', phraseUid: null, revision: 8, commandGeneration: 13});
    const selected = store.publishPhraseSelection(8, 'uid-1');
    expect(selected).toMatchObject({phraseUid: 'uid-1', revision: 8, commandGeneration: 13});
    expect(selected?.taskList).toEqual(initial.taskList);
    expect(seen).toHaveLength(2);
  });

  it('publishes reverseMode and its selected phrase atomically without changing task revision', () => {
    const store = new AppContextStore();
    const seen: Array<[boolean, string | null]> = [];
    store.subscribeTask(snapshot => seen.push([snapshot.reverseMode, snapshot.phraseUid]));
    store.publishTaskSnapshot({taskList: [{...task, itemUids: ['forward', 'reverse'], indf: 0, indr: 1}],
      selectedTaskName: 'A', phraseUid: 'forward', reverseMode: false, revision: 8, commandGeneration: 13});
    seen.length = 0;

    const changed = store.publishTrainingDirection(8, true, 'reverse');
    expect(changed).toMatchObject({reverseMode: true, phraseUid: 'reverse', revision: 8, commandGeneration: 13});
    expect(seen).toEqual([[true, 'reverse']]);
  });

  it('rejects phrase publication against an absent or stale revision', () => {
    const store = new AppContextStore();
    expect(store.publishPhraseSelection(1, 'uid-1')).toBeNull();
    store.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', phraseUid: null, revision: 2, commandGeneration: 3});
    expect(store.publishPhraseSelection(1, 'uid-1')).toBeNull();
    expect(store.getTaskSnapshot()).toMatchObject({phraseUid: null, revision: 2, commandGeneration: 3});
  });

  it('isolates subscriber exceptions and still completes publication for remaining listeners', () => {
    const store = new AppContextStore();
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const notified = jest.fn();
    store.subscribeTask(() => { throw new Error('broken consumer'); });
    store.subscribeTask(notified);
    expect(() => store.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', revision: 1, commandGeneration: 1})).not.toThrow();
    expect(notified).toHaveBeenCalledTimes(1);
    expect(store.getTaskSnapshot()?.revision).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('exposes readonly task records and nested arrays in its snapshot type at runtime', () => {
    const store = new AppContextStore();
    const snapshot = store.publishTaskSnapshot({taskList: [task], selectedTaskName: 'A', revision: 1, commandGeneration: 1});
    expect(Object.isFrozen(snapshot.taskList[0])).toBe(true);
    expect(Object.isFrozen(snapshot.taskList[0].selectedTopics)).toBe(true);
    expect(Object.isFrozen(snapshot.taskList[0].itemUids)).toBe(true);
  });
});
