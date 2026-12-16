import {AppContextStore} from '../src/application/AppContext';
import {subscribeToTrainerPhraseChanges} from '../src/components/trainerTaskSubscription';

const task = {name: 'Practice', selectedTopics: ['topic'], plannedDayItemCount: 2,
  maxFreshItemCount: 1, itemUids: ['phrase-a', 'phrase-b', 'phrase-c'], indf: 0, indr: 0};

describe('Trainer task snapshot subscription', () => {
  it('handles active phrase changes and ignores UI continuation while TaskEditor is active', () => {
    const state = new AppContextStore();
    state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'Practice', phraseUid: 'phrase-a', revision: 1, commandGeneration: 1});
    let active = true;
    const handled: string[] = [];
    const unsubscribe = subscribeToTrainerPhraseChanges(state, () => active, snapshot => {
      handled.push(snapshot.phraseUid!);
    });

    state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'Practice', phraseUid: 'phrase-b', revision: 2, commandGeneration: 2});
    expect(handled).toEqual(['phrase-b']);

    active = false;
    state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'Practice', phraseUid: 'phrase-c', revision: 3, commandGeneration: 3});
    expect(handled).toEqual(['phrase-b']);
    expect(state.getTaskSnapshot()).toMatchObject({phraseUid: 'phrase-c', revision: 3});

    // The existing activation effect synchronizes from current task state when returning to Trainer.
    active = true;
    expect(state.getTaskSnapshot()?.phraseUid).toBe('phrase-c');
    state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'Practice', phraseUid: 'phrase-a', revision: 4, commandGeneration: 4});
    expect(handled).toEqual(['phrase-b', 'phrase-a']);
    unsubscribe();
  });
});
