import {AppContextStore} from '../src/application/AppContext';
import {LearnTask} from '../src/helpers/getNextItemUid';

const task: LearnTask = {name: 'A', selectedTopics: ['topic'], plannedDayItemCount: 5, maxFreshItemCount: 2, itemUids: ['u1'], indf: 0, indr: 0};

describe('AppContextStore task snapshot', () => {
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
});
