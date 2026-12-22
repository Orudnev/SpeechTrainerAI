import {describe, expect, it, jest} from '@jest/globals';
import {createTrainingCommandRuntime} from '../src/application/TrainingCommandQueue';
import type {CommandContext} from '../src/application/TrainingCommandQueue';

describe('TrainingCommandRuntime fatal state', () => {
  it('rejects pending and future commands, notifies listeners, and never starts recovery', async () => {
    const readPersistedSnapshot = jest.fn(async () => ({revision: 1}));
    const publishRecoveredSnapshot = jest.fn(() => true);
    const runtime = createTrainingCommandRuntime(readPersistedSnapshot, publishRecoveredSnapshot);
    const fatal = Object.assign(new Error('transaction outcome unknown'), {requiresFatalShutdown: true});
    const listener = jest.fn();
    runtime.subscribeFatalState(listener);

    let rejectActive!: (reason: unknown) => void;
    let activeContext: CommandContext | undefined;
    const active = runtime.run('active', context => {
      activeContext = context;
      return new Promise((_, reject) => { rejectActive = reject; });
    });
    const pendingAction = jest.fn();
    const pending = runtime.run('pending', pendingAction);

    rejectActive(fatal);
    await expect(active).rejects.toBe(fatal);
    await expect(pending).rejects.toBe(fatal);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(runtime.getFatalState()?.reason).toBe(fatal);
    expect(activeContext).toBeDefined();
    expect(runtime.isActiveContext(activeContext!)).toBe(false);
    expect(pendingAction).not.toHaveBeenCalled();
    expect(readPersistedSnapshot).not.toHaveBeenCalled();
    expect(publishRecoveredSnapshot).not.toHaveBeenCalled();
    await expect(runtime.run('future', () => undefined)).rejects.toBe(fatal);
    await expect(runtime.retryPendingReconciliation()).rejects.toBe(fatal);

    runtime.enterFatalState(new Error('second fatal event'));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('notifies a subscriber immediately when fatal state already exists', () => {
    const runtime = createTrainingCommandRuntime(async () => ({}), () => true);
    const fatal = new Error('startup failed');
    runtime.enterFatalState(fatal);
    const listener = jest.fn();
    const unsubscribe = runtime.subscribeFatalState(listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({reason: fatal}));
    unsubscribe();
  });
});
