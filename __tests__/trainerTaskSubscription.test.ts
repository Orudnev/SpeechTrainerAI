import {AppContextStore} from '../src/application/AppContext';
import {describe, expect, it, jest} from '@jest/globals';
import {canStartTrainerSpeech, findTrainerPhraseRowIndex, hasSelectedTrainerPhrase,
  captureTrainerActivationGuard, subscribeToTrainerPhraseChanges, subscribeToTrainerTaskRevisionChanges} from '../src/components/trainerTaskSubscription';

const task = {name: 'Practice', selectedTopics: ['topic'], plannedDayItemCount: 2,
  maxFreshItemCount: 1, itemUids: ['phrase-a', 'phrase-b', 'phrase-c'], indf: 0, indr: 0};

describe('Trainer task snapshot subscription', () => {
  it('maps the published UID to its loaded row and leaves missing or null UIDs idle', () => {
    const items = [{uid: 'phrase-a'}, {uid: 'phrase-b'}];
    expect(findTrainerPhraseRowIndex(items, 'phrase-b')).toBe(1);
    expect(findTrainerPhraseRowIndex(items, 'missing')).toBe(-1);
    expect(findTrainerPhraseRowIndex(items, null)).toBe(-1);
    expect(hasSelectedTrainerPhrase(items, -1)).toBe(false);
    expect(hasSelectedTrainerPhrase(items, 2)).toBe(false);
    expect(hasSelectedTrainerPhrase(items, 1)).toBe(true);
  });

  it('requires loaded data and a completed activation before scheduling speech', () => {
    const ready = {ttsReady: true, trainerDataReady: true, hasSelectedPhrase: true, trainerActive: true, activationReady: true};
    expect(canStartTrainerSpeech({...ready, trainerDataReady: false})).toBe(false);
    expect(canStartTrainerSpeech(ready)).toBe(true);
    expect(canStartTrainerSpeech({...ready, activationReady: false})).toBe(false);
    expect(canStartTrainerSpeech({...ready, ttsReady: false})).toBe(false);
    expect(canStartTrainerSpeech({...ready, trainerActive: false})).toBe(false);
    expect(canStartTrainerSpeech({...ready, hasSelectedPhrase: false})).toBe(false);
  });

  it('keeps callbacks from an old activation stale after the page becomes active again', () => {
    let active = true;
    let lifecycle = 4;
    const isCurrentActivation = captureTrainerActivationGuard(() => active, () => lifecycle);
    expect(isCurrentActivation()).toBe(true);

    active = false;
    lifecycle += 1;
    active = true;
    lifecycle += 1;

    expect(isCurrentActivation()).toBe(false);
  });

  it('reactivates only for a new task revision, so phrase-only publication cannot loop', () => {
    const state = new AppContextStore();
    state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'Practice', phraseUid: 'phrase-a', revision: 1, commandGeneration: 1});
    const activate = jest.fn();
    const unsubscribe = subscribeToTrainerTaskRevisionChanges(state, activate);
    state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'Practice', phraseUid: 'phrase-a', revision: 2, commandGeneration: 2});
    expect(activate).toHaveBeenCalledTimes(1);
    state.publishPhraseSelection(2, 'phrase-b');
    expect(activate).toHaveBeenCalledTimes(1);
    state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'Practice', phraseUid: 'phrase-c', revision: 3, commandGeneration: 3});
    expect(activate).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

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

  it('reacts to a direction transition even when the selected UID is unchanged', () => {
    const state = new AppContextStore();
    state.publishTaskSnapshot({taskList: [task], selectedTaskName: 'Practice', phraseUid: 'phrase-a',
      reverseMode: false, revision: 4, commandGeneration: 7});
    const seen: Array<[boolean, string | null]> = [];
    const unsubscribe = subscribeToTrainerPhraseChanges(state, () => true,
      snapshot => seen.push([snapshot.reverseMode, snapshot.phraseUid]));

    state.publishTrainingDirection(4, true, 'phrase-a');

    expect(seen).toEqual([[true, 'phrase-a']]);
    unsubscribe();
  });
});
