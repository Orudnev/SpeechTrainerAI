import {AppContextStore} from '../src/application/AppContext';
import {TaskManager} from '../src/application/TaskManager';
import {runTaskTrainingCommand} from '../src/db/settings';
import {LearnTask} from '../src/helpers/getNextItemUid';

const seed: LearnTask = {name: 'Initial', selectedTopics: ['a'], plannedDayItemCount: 4, maxFreshItemCount: 2, itemUids: ['one', 'two'], indf: 0, indr: 1};

function setup() {
  const context = new AppContextStore();
  context.publishTaskSnapshot({taskList: [seed], selectedTaskName: seed.name, revision: 1, commandGeneration: 0});
  const repository = {
    read: jest.fn(),
    persist: jest.fn(async () => ({status: 'committed' as const})),
    publish: jest.fn(),
  };
  return {context, manager: new TaskManager(context, repository as any), repository};
}

describe('TaskManager', () => {
  it('prepares an isolated projection without publishing and rejects stale projections', async () => {
    const {context, manager} = setup();
    const projection = manager.prepareProjection({draft: {taskName: 'Initial', selectedTopics: ['a'], plannedDayItemCount: 3, maxFreshItemCount: 1},
      items: [{uid: 'x', topic: 'a', q: 'x', a: 'x'}], isReverse: false, now: 100});
    expect(projection.itemUids).toEqual(['x']);
    expect(context.getTaskSnapshot()?.revision).toBe(1);
    context.publishTaskSnapshot({taskList: [seed], selectedTaskName: seed.name, revision: 2, commandGeneration: 1});
    await expect(runTaskTrainingCommand('stale-projection', command => manager.commitProjection(projection, command))).rejects.toThrow('stale');
  });

  it('saves with an explicit selection policy and advances the expected direction cursor', async () => {
    const {context, manager, repository} = setup();
    const projection = manager.prepareProjection({draft: {taskName: 'New', selectedTopics: ['a'], plannedDayItemCount: 2, maxFreshItemCount: 1},
      items: [{uid: 'new', topic: 'a', q: 'q', a: 'a'}], isReverse: false, now: 100});
    await runTaskTrainingCommand('save-as-test', command => manager.saveAs({name: 'New', projection, selection: 'preserve-current'}, command));
    expect(context.getTaskSnapshot()?.selectedTaskName).toBe('Initial');
    expect(context.getTaskSnapshot()?.taskList[1].indf).toBe(0);
    await runTaskTrainingCommand('advance-test', command => manager.advanceCursor({taskName: 'Initial', direction: 'reverse', expectedCursor: 1, expectedRevision: 2}, command));
    expect(context.getTaskSnapshot()?.taskList[0].indr).toBe(0);
    expect(repository.persist).toHaveBeenCalledTimes(2);
  });
});
