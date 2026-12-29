import {schedulingSnapshot} from '../src/tasks/PhraseSchedulingPolicy';
import {describe, expect, it, jest} from '@jest/globals';
import {AppContextStore} from '../src/application/AppContext';
import {createMatchedIntent, MatchedOperationUseCase, MatchedIntent} from '../src/application/MatchedOperationUseCase';
import {TaskManager} from '../src/application/TaskManager';
import {TrainingController} from '../src/application/TrainingController';

const task = {name: 'Practice', selectedTopics: ['topic'], plannedDayItemCount: 2,
  itemUids: ['phrase-a', 'phrase-b'], indf: 0, indr: 0};
const legacyErrorTask = {name: 'ErrorItems', selectedTopics: ['ErrorItems'], plannedDayItemCount: 10,
  itemUids: ['legacy-error'], indf: 0, indr: 0};
const item = {uid: 'phrase-a', topic: 'topic', q: 'question', a: 'answer'};
const intent: MatchedIntent = {phraseUid: item.uid,
  direction: 'forward',  hints: {hintedWordCount: 0, totalWordCount: 1, fullPhraseHint: false},
  asrIdentity: {engineId: 'android-en', sessionId: 'session-1', sessionRole: 'training'}};

function setup(persistMatched: jest.Mock) {
  const app = new AppContextStore();
  app.publishTaskSnapshot({phraseScheduling:schedulingSnapshot([item,{uid:'phrase-b',topic:'topic'}]),taskList: [task, legacyErrorTask], selectedTaskName: task.name, phraseUid: item.uid, revision: 1, commandGeneration: 1});
  const repository = {
    assertActive: jest.fn(),
    enqueueAndMirror: persistMatched,
    publishApplied: jest.fn(),
  };
  const manager = new TaskManager(app, repository as any);
  const controller = new TrainingController(manager, app, {
    run: async () => {
      throw new Error('Unexpected nested command');
    },
  });
  const context = {commandId: 5, generation: 2, command: 'matched-training-operation'};
  const runtime = {run: jest.fn(async (_name: string, execute: (ctx: any) => Promise<unknown>, _signal?: unknown, _kind?: unknown) => execute(context))};
  return {app, repository, manager, controller, context, runtime};
}

describe('MatchedOperationUseCase', () => {
  it('commits one candidate and publishes the next directional cursor before persistence', async () => {
    const persistMatched = jest.fn();
    const state = setup(persistMatched);
    const useCase = new MatchedOperationUseCase(state.manager, state.controller, state.runtime as any);
    const result = await useCase.execute(intent);

    expect(result.status).toBe('committed');
    expect(persistMatched).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedTaskName: 'Practice',
        taskList: [
          expect.objectContaining({
            indf: 1,
            itemUids: ['phrase-a', 'phrase-b'],
          }),
          expect.objectContaining({
            name: 'ErrorItems',
            itemUids: ['legacy-error'],
          }),
        ],
      }),
      state.context,
      {
        settings:expect.objectContaining({minimumRepeatIntervalMs:expect.any(Number)}),
        scheduling:expect.objectContaining({uid:item.uid,mssF:10,intf:0}),
        mssHistory: expect.objectContaining({
          direction: 'forward',
          difficulty: 4,
          mss: 10,
          hintedWordCount: 0,
          totalWordCount: 1,
          fullPhraseHint: false,
        }),
      },
    );
    expect(state.app.getTaskSnapshot()).toMatchObject({phraseUid: 'phrase-b', taskList: [{indf: 1}, {name: 'ErrorItems', itemUids: ['legacy-error']} ]});
    expect(state.runtime.run).toHaveBeenCalledWith('matched-training-operation', expect.any(Function), undefined, 'application');
  });

  it('preserves forward MSS 19.5 and commits the one-day interval for Difficulty 1', async () => {
    const persistMatched = jest.fn();
    const state = setup(persistMatched);
    const useCase = new MatchedOperationUseCase(state.manager, state.controller, state.runtime as any);
    state.app.publishTaskSnapshot({taskList:[task],selectedTaskName:task.name,revision:1,commandGeneration:1,
      phraseScheduling:schedulingSnapshot([{...item,mssF:39,dfcltF:1}])});
    const result = await useCase.execute({
      ...intent,
      hints: {hintedWordCount: 2, totalWordCount: 2, fullPhraseHint: false},
    });

    expect(result).toMatchObject({
      status: 'committed',
      snapshot:{phraseUid:null,phraseScheduling:{'phrase-a':{mssF:19.5,intf:86_400_000}}},
    });
    expect(persistMatched).toHaveBeenCalledWith(
      expect.anything(),
      state.context,
      expect.objectContaining({
        mssHistory: expect.objectContaining({direction: 'forward', difficulty: 1, mss: 19.5}),
        scheduling: expect.objectContaining({intf: 86_400_000}),
      }),
    );
  });

  it('rejects a stale phrase before publication or enqueue', async () => {
    const state = setup(jest.fn());
    const before = state.app.getTaskSnapshot();
    const useCase = new MatchedOperationUseCase(
      state.manager,
      state.controller,
      state.runtime as any,
    );
    expect(await useCase.execute({...intent, phraseUid: 'not-current'})).toMatchObject({status: 'not-committed', reason: 'matched-phrase-is-not-current'});
    expect(state.app.getTaskSnapshot()).toBe(before);
    expect(state.repository.enqueueAndMirror).not.toHaveBeenCalled();
  });

  it('uses the reverse cursor independently and rejects an out-of-range cursor without resetting it', async () => {
    const persistMatched = jest.fn();
    const state = setup(persistMatched);
    state.app.publishTaskSnapshot({taskList: [{...task, indr: 1}], selectedTaskName: task.name,
      phraseUid: 'phrase-b', reverseMode: true, revision: 2, commandGeneration: 2});
    const useCase = new MatchedOperationUseCase(state.manager, state.controller, state.runtime as any);
    const reverseIntent = {...intent, phraseUid: 'phrase-b', direction: 'reverse' as const};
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
    const captured = createMatchedIntent({phraseUid: item.uid,
      direction: 'forward',
      hints: {hintedWordCount: 1, totalWordCount: 2, fullPhraseHint: false},

      asrEvent: {engineId: 'android-en', sessionId: 'session-1', sessionRole: 'training'}});
    expect(captured.asrIdentity).toEqual({engineId: 'android-en', sessionId: 'session-1', sessionRole: 'training'});
    expect(Object.isFrozen(captured.hints)).toBe(true);
    expect(captured.hints).toEqual({hintedWordCount: 1, totalWordCount: 2, fullPhraseHint: false});
    expect(createMatchedIntent({phraseUid: item.uid,
      direction: 'forward',
      hints: {hintedWordCount: 0, totalWordCount: 2, fullPhraseHint: false},
       asrEvent: null}).asrIdentity).toBeNull();
  });
});

it('publishes manual Difficulty before admission and matches against it while SQLite is pending',async()=>{
  const persist=jest.fn();
  const {manager,app,controller,runtime,repository,context}=setup(persist);
  const manual=jest.fn(()=>{
    expect(app.getTaskSnapshot()).toMatchObject({revision:1,phraseSchedulingRevision:2,
      phraseScheduling:{'phrase-a':{dfcltF:2,dfcltR:4,mssF:null,intf:0,tsf:0}}});
    return {completion:new Promise<void>(()=>{})};
  });
  Object.assign(repository,{enqueueDifficultyUpdate:manual});
  const observed=jest.fn();
  app.subscribeTask(observed);
  manager.setPhraseDifficulty({phraseUid:item.uid,direction:'forward',difficulty:2},context as import('../src/application/TrainingCommandQueue').CommandContext);
  const result=await new MatchedOperationUseCase(manager,controller,runtime as any).execute(intent);
  expect(result).toMatchObject({status:'committed',snapshot:{revision:2,phraseSchedulingRevision:3,phraseUid:'phrase-b'}});
  expect(observed).toHaveBeenCalledTimes(2);
  expect(manual).toHaveBeenCalledTimes(1);
  expect(persist).toHaveBeenCalledTimes(1);
  expect(persist.mock.calls[0][2]).toMatchObject({mssHistory:{difficulty:2}});
});

it('records an answer with no eligible UID, preserves cursor and retries the full task', async()=>{
  const persist=jest.fn();
  const {manager,app,controller,runtime}=setup(persist);
  const one={...task,itemUids:[item.uid]};
  app.publishTaskSnapshot({taskList:[one],selectedTaskName:task.name,revision:1,commandGeneration:1});
  const observed=jest.fn();
  app.subscribeTask(observed);
  const useCase=new MatchedOperationUseCase(manager,controller,runtime as any);
  const clock=jest.spyOn(Date,'now').mockReturnValue(100);
  try {
    expect(await useCase.execute(intent)).toMatchObject({status:'committed',snapshot:{
      phraseUid:null,revision:1,taskList:[one],phraseScheduling:{'phrase-a':{tsf:100,mssF:10}}}});
    expect(observed).toHaveBeenCalledTimes(1);
    const training=new TrainingController(manager,app,runtime as any);
    expect(await training.nextPhrase()).toEqual({status:'no-eligible'});
    expect(persist).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(120100);
    expect(await training.nextPhrase()).toMatchObject({status:'advanced',snapshot:{phraseUid:item.uid}});
  } finally {clock.mockRestore();}
});

it('captures the full settings once and keeps the original invalid interval table for persistence', async()=>{
  const settings = require('../src/db/settings') as typeof import('../src/db/settings');
  const malformed=[{intervalDays:-1}];
  const persisted=jest.fn();
  const state=setup(persisted);
  state.app.publishTaskSnapshot({taskList:[task],selectedTaskName:task.name,revision:1,commandGeneration:1,
    phraseScheduling:schedulingSnapshot([{...item,mssF:39,dfcltF:1}])});
  const full={...settings.buildSettingsPayload(state.app.getTaskSnapshot()!),mssIntervalTable:malformed};
  const capture=jest.spyOn(settings,'buildSettingsPayload').mockReturnValue(full);
  const useCase=new MatchedOperationUseCase(state.manager,state.controller,state.runtime as any);
  try {
    const result=await useCase.execute({...intent,hints:{hintedWordCount:2,totalWordCount:2,fullPhraseHint:false}});
    expect(capture).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({status:'committed',snapshot:{phraseScheduling:{'phrase-a':{mssF:19.5,intf:86400000}}}});
    const effects=persisted.mock.calls[0][2] as import('../src/application/TaskSnapshotRepository').MatchedEffects;
    expect(effects.settings).toEqual(full);
    expect(Object.isFrozen(effects.settings.mssIntervalTable)).toBe(true);
    malformed[0].intervalDays=5;
    expect(effects.settings.mssIntervalTable).toEqual([{intervalDays:-1}]);
  } finally {capture.mockRestore();}
});
