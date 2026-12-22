import {expect, jest, test} from '@jest/globals';
import {TrainingReconciliationCoordinator} from '../src/application/TrainingReconciliationCoordinator';

test('a failed retry after cancellation keeps the same barrier until a fresh snapshot succeeds', async () => {
  let finishOld!: (snapshot: string) => void;
  const old = new Promise<string>(resolve => { finishOld = resolve; });
  const read = jest.fn<() => Promise<string>>()
    .mockReturnValueOnce(old)
    .mockRejectedValueOnce(new Error('fresh read failed'))
    .mockResolvedValueOnce('confirmed');
  const publish = jest.fn(() => true);
  const release = jest.fn();
  const coordinator = new TrainingReconciliationCoordinator<string>(read, publish, release);
  const barrier = {id: 7, command: 'save', commandGeneration: 3, cause: new Error(), createdAt: Date.now()};
  coordinator.notify(barrier);
  coordinator.cancelActiveRecovery();
  const retry = coordinator.retryPending();
  coordinator.notify(barrier);
  expect(coordinator.retryPending()).toBe(retry);
  expect(read).toHaveBeenCalledTimes(1);
  expect(coordinator.getDiagnostics()[0].completedAt).toBeUndefined();

  finishOld('stale');
  await expect(retry).rejects.toThrow('fresh read failed');
  expect(coordinator.getDiagnostics()[0]).toMatchObject({barrierId: 7, state: 'failed'});
  expect(publish).not.toHaveBeenCalled();
  expect(release).not.toHaveBeenCalled();

  await coordinator.retryPending();
  expect(read).toHaveBeenCalledTimes(3);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledWith('confirmed', expect.objectContaining({barrierId: 7, recoveryGeneration: 3}));
  expect(release).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledWith(7);
});
