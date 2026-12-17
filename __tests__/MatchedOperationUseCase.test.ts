import {AppContextStore} from '../src/application/AppContext';
import {createMatchedIntent, MatchedOperationUseCase, MatchedIntent} from '../src/application/MatchedOperationUseCase';
import {TaskManager} from '../src/application/TaskManager';
import {TrainingController} from '../src/application/TrainingController';

const task = {name: 'Practice', selectedTopics: ['topic'], plannedDayItemCount: 2,
  maxFreshItemCount: 1, itemUids: ['phrase-a', 'phrase-b'], indf: 0, indr: 0};
const legacyErrorTask = {name: 'ErrorItems', selectedTopics: ['ErrorItems'], plannedDayItemCount: 10,
  maxFreshItemCount: 0, itemUids: ['legacy-error'], indf: 0, indr: 0};
const item = {uid: 'phrase-a', topic: 'topic', q: 'question', a: 'answer'};
const intent: MatchedIntent = {phraseUid: item.uid, item, currentAnswer: 'answer', listeningStartedAt: 10,
  direction: 'forward', resetStreakOnError: false,
  asrIdentity: {engineId: 'android-en', sessionId: 'session-1', sessionRole: 'training'}};

function setup(persistMatched: jest.Mock) {
  const app = new AppContextStore();
  app.publishTaskSnapshot({taskList: [task, legacyErrorTask], selectedTaskName: task.name, phraseUid: item.uid, revision: 1, commandGeneration: 1});
  const repository = {
    persist: jest.fn(), persistCursor: jest.fn(), persistMatched, publish: jest.fn(), read: jest.fn(),
  };
  const manager = new TaskManager(app, repository as any);
  const controller = new TrainingController(manager, app, {run: jest.fn()});
  const context = {commandId: 5, generation: 2, command: 'matched-training-operation'};
  const runtime = {run: jest.fn(async (_name: string, execute: (ctx: any) => Promise<unknown>, _signal?: unknown, _kind?: unknown) => execute(context))};
  return {app, repository, manager, controller, context, runtime};
}

describe('MatchedOperationUseCase', () => {
  it('commits one candidate and publishes the next directional cursor after persistence', async () => {
    const persistMatched = jest.fn(async () => ({status: 'committed' as const}));
    const state = setup(persistMatched);
    const useCase = new MatchedOperationUseCase(state.manager, state.controller, state.runtime as any);
    const result = await useCase.execute(intent);

    expect(result.status).toBe('committed');
    expect(persistMatched).toHaveBeenCalledWith(expect.objectContaining({
      item, result: expect.objectContaining({cntf: 1, correctf: 1, streakf: 1}), selectedTaskName: 'Practice', taskList: [
        expect.objectContaining({indf: 1, itemUids: ['phrase-a', 'phrase-b']}),
        expect.objectContaining({name: 'ErrorItems', itemUids: ['legacy-error']}),
      ],
    }), state.context);
    expect(state.app.getTaskSnapshot()).toMatchObject({phraseUid: 'phrase-b', taskList: [{indf: 1}, {name: 'ErrorItems', itemUids: ['legacy-error']} ]});
    expect(state.runtime.run).toHaveBeenCalledWith('matched-training-operation', expect.any(Function), undefined, 'application');
  });

  it('keeps shared state unchanged after a rolled back transaction and rejects a stale phrase', async () => {
    const persistMatched = jest.fn(async () => ({status: 'not-committed' as const, reason: new Error('rollback')}));
    const failed = setup(persistMatched);
    const before = failed.app.getTaskSnapshot();
    const useCase = new MatchedOperationUseCase(failed.manager, failed.controller, failed.runtime as any);
    expect(await useCase.execute(intent)).toMatchObject({status: 'not-committed'});
    expect(failed.app.getTaskSnapshot()).toBe(before);

    expect(await useCase.execute({...intent, phraseUid: 'not-current'})).toMatchObject({status: 'not-committed', reason: 'matched-phrase-is-not-current'});
    expect(persistMatched).toHaveBeenCalledTimes(1);
  });

  it('uses the reverse cursor independently and rejects an out-of-range cursor without resetting it', async () => {
    const persistMatched = jest.fn(async () => ({status: 'committed' as const}));
    const state = setup(persistMatched);
    state.app.publishTaskSnapshot({taskList: [{...task, indr: 1}], selectedTaskName: task.name,
      phraseUid: 'phrase-b', reverseMode: true, revision: 2, commandGeneration: 2});
    const useCase = new MatchedOperationUseCase(state.manager, state.controller, state.runtime as any);
    const reverseIntent = {...intent, phraseUid: 'phrase-b', item: {...item, uid: 'phrase-b'}, direction: 'reverse' as const};
    const committed = await useCase.execute(reverseIntent);
    expect(committed.status).toBe('committed');
    expect(state.app.getTaskSnapshot()).toMatchObject({phraseUid: 'phrase-a', taskList: [{indf: 0, indr: 0}]});

    const before = state.app.getTaskSnapshot();
    state.app.publishTaskSnapshot({taskList: [{...task, indf: 4}], selectedTaskName: task.name,
      phraseUid: 'phrase-a', reverseMode: false, revision: 3, commandGeneration: 3});
    const invalidBefore = state.app.getTaskSnapshot();
    expect(await useCase.execute(intent)).toMatchObject({status: 'not-committed', reason: 'matched-phrase-is-not-current'});
    expect(state.app.getTaskSnapshot()).toBe(invalidBefore);
    expect(state.app.getTaskSnapshot()).not.toBe(before);
    expect(persistMatched).toHaveBeenCalledTimes(1);
  });

  it('copies the actual compared ASR event identity into the matched intent', () => {
    const captured = createMatchedIntent({phraseUid: item.uid, item, currentAnswer: 'answer', listeningStartedAt: 10, direction: 'forward',
      resetStreakOnError: false, asrEvent: {engineId: 'android-en', sessionId: 'session-1', sessionRole: 'training'}});
    expect(captured.asrIdentity).toEqual({engineId: 'android-en', sessionId: 'session-1', sessionRole: 'training'});
    expect(createMatchedIntent({phraseUid: item.uid, item, currentAnswer: 'answer', listeningStartedAt: 10, direction: 'forward',
      resetStreakOnError: true, asrEvent: null}).asrIdentity).toBeNull();
  });
});
