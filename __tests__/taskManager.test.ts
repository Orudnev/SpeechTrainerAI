import {AppContextStore} from '../src/application/AppContext';
import {TaskManager} from '../src/application/TaskManager';
import {getTaskTrainingReconciliationDiagnostics, runTaskTrainingCommand} from '../src/db/settings';
import * as SettingsApi from '../src/db/settings';
import {LearnTask} from '../src/helpers/getNextItemUid';
import {describe, expect, it, jest} from '@jest/globals';

const seed: LearnTask = {name: 'Initial', selectedTopics: ['a'], plannedDayItemCount: 4, maxFreshItemCount: 2, itemUids: ['one', 'two'], indf: 0, indr: 1};

function setup() {
  const context = new AppContextStore();
  context.publishTaskSnapshot({taskList: [seed], selectedTaskName: seed.name, revision: 1, commandGeneration: 0});
  const repository = {
    read: jest.fn(),
    persist: jest.fn(async () => ({status: 'committed' as const})),
    persistCursor: jest.fn(async (_tasks: unknown, _previous: unknown, _cancelled: () => boolean, _context: unknown) => ({status: 'committed' as const})),
    publish: jest.fn(),
  };
  return {context, manager: new TaskManager(context, repository as any), repository};
}

describe('TaskManager', () => {
  it('publishes the recovered direction with the phrase selected by that direction in one snapshot', () => {
    const register = jest.spyOn(SettingsApi, 'registerTaskRecoveryPublisher');
    const context = new AppContextStore();
    context.publishTaskSnapshot({taskList: [seed], selectedTaskName: seed.name, phraseUid: 'one', reverseMode: false,
      revision: 4, commandGeneration: 8});
    new TaskManager(context, {} as any);
    const publisher = register.mock.calls[register.mock.calls.length - 1]?.[0];
    register.mockRestore();
    expect(publisher).toBeDefined();

    const observed: Array<[boolean, string | null]> = [];
    context.subscribeTask(snapshot => observed.push([snapshot.reverseMode, snapshot.phraseUid]));
    publisher!([seed], seed.name, 9, true);

    expect(observed).toEqual([[true, 'two']]);
    expect(context.getTaskSnapshot()).toMatchObject({reverseMode: true, phraseUid: 'two', revision: 5, commandGeneration: 9});
  });

  it('prepares an isolated projection without publishing and rejects stale projections', async () => {
    const {context, manager} = setup();
    const projection = manager.prepareProjection({draft: {taskName: 'Initial', selectedTopics: ['a'], plannedDayItemCount: 3, maxFreshItemCount: 1},
      items: [{uid: 'x', topic: 'a', q: 'x', a: 'x'}], now: 100});
    expect(projection.itemUids).toEqual(['x']);
    expect(context.getTaskSnapshot()?.revision).toBe(1);
    context.publishTaskSnapshot({taskList: [seed], selectedTaskName: seed.name, revision: 2, commandGeneration: 1});
    await expect(runTaskTrainingCommand('stale-projection', command => manager.commitProjection(projection, command))).rejects.toThrow('stale');
  });

  it.each([
    [false, 'forward-only'],
    [true, 'reverse-only'],
  ])('prepares direction-specific items from the confirmed %s snapshot', (reverseMode, expectedUid) => {
    const {context, manager} = setup();
    const now = Date.now();
    const directionalItems = [
      {uid: 'forward-only', topic: 'a', q: 'q', a: 'a', cntf: 1, correctf: 0, intf: 300_000, tsf: now - 600_000,
        cntr: 1, correctr: 0, intr: 300_000, tsr: now},
      {uid: 'reverse-only', topic: 'a', q: 'q', a: 'a', cntf: 1, correctf: 0, intf: 300_000, tsf: now,
        cntr: 1, correctr: 0, intr: 300_000, tsr: now - 600_000},
    ];
    if (reverseMode) context.publishTrainingDirection(1, true, 'two');

    const projection = manager.prepareProjection({draft: {taskName: 'Initial', selectedTopics: ['a'],
      plannedDayItemCount: 3, maxFreshItemCount: 2}, items: directionalItems, now});

    expect(projection.reverseMode).toBe(reverseMode);
    expect(projection.itemUids).toEqual([expectedUid]);
  });

  it.each([false, true])('rejects commit when direction changes after a %s projection was prepared', async preparedReverse => {
    const {context, manager, repository} = setup();
    if (preparedReverse) context.publishTrainingDirection(1, true, 'two');
    const projection = manager.prepareProjection({draft: {taskName: 'Initial', selectedTopics: ['a'],
      plannedDayItemCount: 1, maxFreshItemCount: 1}, items: [], now: 0});
    const confirmed = context.getTaskSnapshot()!;
    context.publishTrainingDirection(confirmed.revision, !preparedReverse, 'one');

    await expect(runTaskTrainingCommand('direction-stale-apply', command => manager.commitProjection(projection, command)))
      .rejects.toThrow('direction is stale');
    expect(repository.persist).not.toHaveBeenCalled();
  });

  it('saves with an explicit selection policy and advances the expected direction cursor', async () => {
    const {context, manager, repository} = setup();
    const projection = manager.prepareProjection({draft: {taskName: 'New', selectedTopics: ['a'], plannedDayItemCount: 2, maxFreshItemCount: 1},
      items: [{uid: 'new', topic: 'a', q: 'q', a: 'a'}], now: 100});
    await runTaskTrainingCommand('save-as-test', command => manager.saveAs({name: 'New', projection, selection: 'preserve-current'}, command));
    expect(context.getTaskSnapshot()?.selectedTaskName).toBe('Initial');
    expect(context.getTaskSnapshot()?.taskList[1].indf).toBe(0);
    const cursorChanges: Array<[number, string | null]> = [];
    context.subscribeTask(snapshot => cursorChanges.push([snapshot.taskList[0].indr, snapshot.phraseUid]));
    await runTaskTrainingCommand('advance-test', command => manager.advanceCursor({taskName: 'Initial', direction: 'reverse', expectedCursor: 1, expectedRevision: 2, phraseUid: 'one'}, command));
    expect(context.getTaskSnapshot()?.taskList[0].indr).toBe(0);
    expect(context.getTaskSnapshot()?.phraseUid).toBe('one');
    expect(cursorChanges).toEqual([[0, 'one']]);
    expect(repository.persist).toHaveBeenCalledTimes(1);
    expect(repository.persistCursor).toHaveBeenCalledTimes(1);
    expect(repository.persistCursor.mock.calls[0][1]).toMatchObject({selectedTaskName: seed.name, reverseMode: false});
    expect(repository.persistCursor.mock.calls[0][2]()).toBe(false);
  });

  it('does not publish or advance the confirmed snapshot when cursor persistence is not committed', async () => {
    const {context, manager, repository} = setup();
    const before = context.getTaskSnapshot();
    const observed: number[] = [];
    context.subscribeTask(snapshot => observed.push(snapshot.revision));
    repository.persistCursor.mockResolvedValueOnce({status: 'not-committed', reason: 'cancelled-before-commit'});

    const result = await runTaskTrainingCommand('cancelled-cursor-advance', command => manager.advanceCursor({
      taskName: seed.name,
      direction: 'forward',
      expectedCursor: seed.indf,
      expectedRevision: before!.revision,
      phraseUid: 'two',
      isCancelled: () => true,
    }, command));

    expect(result).toMatchObject({status: 'not-committed'});
    expect(context.getTaskSnapshot()).toBe(before);
    expect(observed).toEqual([]);
    expect(repository.publish).not.toHaveBeenCalled();
  });

  it('publishes the cursor snapshot only after persistence confirms commit', async () => {
    const {context, manager, repository} = setup();
    const before = context.getTaskSnapshot();
    let resolvePersistence!: (outcome: {status: 'committed'}) => void;
    repository.persistCursor.mockReturnValueOnce(new Promise(resolve => { resolvePersistence = resolve; }));
    const observed: Array<[number, string | null]> = [];
    context.subscribeTask(snapshot => observed.push([snapshot.taskList[0].indf, snapshot.phraseUid]));

    const advancing = runTaskTrainingCommand('pending-cursor-commit', command => manager.advanceCursor({
      taskName: seed.name,
      direction: 'forward',
      expectedCursor: seed.indf,
      expectedRevision: before!.revision,
      phraseUid: 'two',
    }, command));
    await Promise.resolve();
    expect(repository.persistCursor).toHaveBeenCalledTimes(1);
    expect(context.getTaskSnapshot()).toBe(before);
    expect(observed).toEqual([]);

    resolvePersistence({status: 'committed'});
    await expect(advancing).resolves.toMatchObject({status: 'committed'});
    expect(context.getTaskSnapshot()).toMatchObject({revision: before!.revision + 1, phraseUid: 'two'});
    expect(context.getTaskSnapshot()?.taskList[0].indf).toBe(1);
    expect(observed).toEqual([[1, 'two']]);
  });

  it('publishes preserve-current Save As once after persistence and retains phrase and direction', async () => {
    const {context, manager, repository} = setup();
    context.publishTaskSnapshot({taskList: [seed], selectedTaskName: seed.name, phraseUid: 'two', reverseMode: true,
      revision: 8, commandGeneration: 12});
    const projection = manager.prepareProjection({draft: {taskName: 'New', selectedTopics: ['a'],
      plannedDayItemCount: 2, maxFreshItemCount: 1}, items: [{uid: 'new', topic: 'a', q: '', a: ''}], now: 100});
    const observed: number[] = [];
    context.subscribeTask(snapshot => observed.push(snapshot.revision));

    const result = await runTaskTrainingCommand('save-as-preserve-current', command => manager.saveAs({
      name: 'New', projection, selection: 'preserve-current',
    }, command));

    expect(repository.persist).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('committed');
    expect(observed).toEqual([9]);
    expect(context.getTaskSnapshot()).toMatchObject({selectedTaskName: seed.name, phraseUid: 'two', reverseMode: true});
    expect(context.getTaskSnapshot()?.taskList[1]).toMatchObject({name: 'New', itemUids: ['new'], indf: 0, indr: 0});
  });

  it('does not publish Save As after persistence failure', async () => {
    const {context, manager, repository} = setup();
    const projection = manager.prepareProjection({draft: {taskName: 'New', selectedTopics: ['a'],
      plannedDayItemCount: 2, maxFreshItemCount: 1}, items: [{uid: 'new', topic: 'a', q: '', a: ''}], now: 100});
    const before = context.getTaskSnapshot();
    const observed = jest.fn();
    context.subscribeTask(observed);
    repository.persist.mockResolvedValue({status: 'not-committed', reason: 'write failed'} as any);

    const result = await runTaskTrainingCommand('save-as-failure', command => manager.saveAs({
      name: 'New', projection, selection: 'preserve-current',
    }, command));

    expect(result.status).toBe('not-committed');
    expect(context.getTaskSnapshot()).toBe(before);
    expect(observed).not.toHaveBeenCalled();
  });

  it('rejects stale and duplicate Save As projections before persistence', async () => {
    const stale = setup();
    const projection = stale.manager.prepareProjection({draft: {taskName: 'New', selectedTopics: ['a'],
      plannedDayItemCount: 2, maxFreshItemCount: 1}, items: [], now: 100});
    stale.context.publishTaskSnapshot({taskList: [seed], selectedTaskName: seed.name, revision: 2, commandGeneration: 1});
    await expect(runTaskTrainingCommand('save-as-stale', command => stale.manager.saveAs({
      name: 'New', projection, selection: 'preserve-current',
    }, command))).rejects.toThrow('stale');
    expect(stale.repository.persist).not.toHaveBeenCalled();

    const duplicate = setup();
    const duplicateProjection = duplicate.manager.prepareProjection({draft: {taskName: 'New', selectedTopics: ['a'],
      plannedDayItemCount: 2, maxFreshItemCount: 1}, items: [], now: 100});
    await expect(runTaskTrainingCommand('save-as-duplicate', command => duplicate.manager.saveAs({
      name: 'Initial', projection: duplicateProjection, selection: 'preserve-current',
    }, command))).rejects.toThrow('already exists');
    expect(duplicate.repository.persist).not.toHaveBeenCalled();
  });

  it('commits an Apply projection without publishing to AppContext or notifying subscribers', async () => {
    const {context, manager, repository} = setup();
    const received = jest.fn();
    context.subscribeTask(received);
    const projection = manager.prepareProjection({draft: {taskName: 'Initial', selectedTopics: ['a'], plannedDayItemCount: 1, maxFreshItemCount: 1},
      items: [{uid: 'replacement', topic: 'a', q: '', a: ''}], now: 100});
    const before = context.getTaskSnapshot();
    const result = await runTaskTrainingCommand('apply-persist-only', command => manager.commitProjection(projection, command));
    expect(result.status).toBe('committed');
    expect(result.status === 'committed' && result.snapshot.taskList[0].itemUids).toEqual(['replacement']);
    expect(context.getTaskSnapshot()).toBe(before);
    expect(received).not.toHaveBeenCalled();
    expect(repository.publish).not.toHaveBeenCalled();
  });

  it('retains AppContext after definite Apply persistence failure', async () => {
    const {context, manager, repository} = setup();
    repository.persist.mockResolvedValue({status: 'not-committed', reason: 'write failed'} as any);
    const projection = manager.prepareProjection({draft: {taskName: 'Initial', selectedTopics: ['a'], plannedDayItemCount: 1, maxFreshItemCount: 1},
      items: [{uid: 'replacement', topic: 'a', q: '', a: ''}], now: 100});
    const before = context.getTaskSnapshot();
    await runTaskTrainingCommand('apply-persistence-failure', command => manager.commitProjection(projection, command));
    expect(context.getTaskSnapshot()).toBe(before);
  });

  it('surfaces unknown Apply persistence without entering generic recovery', async () => {
    const {context, manager, repository} = setup();
    repository.persist.mockResolvedValue({status: 'unknown', error: new Error('commit result lost')} as any);
    const projection = manager.prepareProjection({draft: {taskName: 'Initial', selectedTopics: ['a'], plannedDayItemCount: 1, maxFreshItemCount: 1},
      items: [{uid: 'replacement', topic: 'a', q: '', a: ''}], now: 100});
    const before = context.getTaskSnapshot();
    await expect(runTaskTrainingCommand('apply-unknown-no-recovery', command => manager.commitProjection(projection, command)))
      .rejects.toMatchObject({name: 'ApplyPersistenceUnknownError'});
    expect(context.getTaskSnapshot()).toBe(before);
    expect(getTaskTrainingReconciliationDiagnostics().some(entry => entry.command === 'apply-unknown-no-recovery')).toBe(false);
  });

  it('requires a loaded snapshot and prepares ordinary tasks without reading ErrorItems', () => {
    const empty = new TaskManager(new AppContextStore(), {read: jest.fn(), persist: jest.fn(), persistCursor: jest.fn(), publish: jest.fn()} as any);
    const input = {draft: {taskName: 'T', selectedTopics: ['a'], plannedDayItemCount: 1, maxFreshItemCount: 1}, items: [], now: 0};
    expect(() => empty.prepareProjection(input)).toThrow('must be loaded');
    const store = new AppContextStore();
    store.publishTaskSnapshot({taskList: [seed, {...seed, name: 'ErrorItems', itemUids: ['legacy']}, {...seed, name: 'ErrorItems', itemUids: ['other']}],
      selectedTaskName: seed.name, revision: 1, commandGeneration: 0});
    const projection = new TaskManager(store, {} as any).prepareProjection({
      ...input,
      items: [{uid: 'ordinary', topic: 'a', q: '', a: ''}, {uid: 'legacy', topic: 'b', q: '', a: ''}],
    });
    expect(projection.itemUids).toEqual(['ordinary']);
  });

  it('does not activate a Save as task for either unresolved policy', async () => {
    for (const selection of ['preserve-current', 'select-created'] as const) {
      const {context, manager} = setup();
      const projection = manager.prepareProjection({draft: {taskName: 'New', selectedTopics: ['a'], plannedDayItemCount: 1, maxFreshItemCount: 1},
        items: [{uid: 'new', topic: 'a', q: '', a: ''}], now: 1});
      const result = await runTaskTrainingCommand(`save-as-${selection}`, command => manager.saveAs({name: 'New', projection, selection}, command));
      expect(context.getTaskSnapshot()?.selectedTaskName).toBe('Initial');
      expect(result.status === 'committed' && result.selectionRequest).toBe(selection);
    }
  });
});
