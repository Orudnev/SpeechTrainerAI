import {describe, expect, it, jest} from '@jest/globals';
import {
  PersistenceCoordinator,
  PersistenceCoordinatorFatalError,
} from '../src/application/PersistenceCoordinator';
import type {DeepReadonly, PersistenceAttemptOutcome} from '../src/application/PersistenceCoordinator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return {promise, resolve, reject};
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const committed = Object.freeze({status: 'committed'} as const);

function expectRejectedPayload(payload: unknown) {
  const write = jest.fn(async () => committed);
  const coordinator = new PersistenceCoordinator<unknown>({write});

  expect(() => coordinator.enqueue(payload)).toThrow(TypeError);
  expect(coordinator.getPendingCount()).toBe(0);
  expect(write).not.toHaveBeenCalled();
  expect(coordinator.getFatalState()).toBeNull();
  expect(coordinator.enqueue(null).sequence).toBe(1);
}

describe('PersistenceCoordinator', () => {
  it('preserves an own __proto__ key and JSON without changing the prototype', async () => {
    const json = '{"__proto__":{"flag":true},"name":"A"}';
    const write = jest.fn(async (_payload: unknown) => committed);
    const coordinator = new PersistenceCoordinator<unknown>({write});
    await coordinator.enqueue(JSON.parse(json)).completion;

    const snapshot = write.mock.calls[0][0];
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
    const descriptor = Object.getOwnPropertyDescriptor(snapshot, '__proto__');
    expect(descriptor).toMatchObject({enumerable: true, value: {flag: true}});
    expect(Object.isFrozen(descriptor?.value)).toBe(true);
    expect(JSON.stringify(snapshot)).toBe(json);
  });

  it('accepts shared references across branches and freezes both copies', async () => {
    const shared = Object.assign(Object.create(null), {value: 1});
    const original = {left: shared, right: [shared]};
    const write = jest.fn(
      async (_payload: DeepReadonly<typeof original>) => committed,
    );
    const coordinator = new PersistenceCoordinator<typeof original>({write});
    const receipt = coordinator.enqueue(original);
    shared.value = 2;
    await receipt.completion;

    const snapshot = write.mock.calls[0][0];
    expect(snapshot).toEqual({left: {value: 1}, right: [{value: 1}]});
    expect(Object.isFrozen(snapshot.left)).toBe(true);
    expect(Object.isFrozen(snapshot.right[0])).toBe(true);
  });

  it.each([
    {kind: 'object', source: {}, key: 'value'},
    {kind: 'array', source: [1], key: '0'},
  ])('rejects an $kind getter without invoking it', ({source, key}) => {
    const get = jest.fn(() => 1);
    Object.defineProperty(source, key, {enumerable: true, get});
    expectRejectedPayload(source);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    {kind: 'sparse array', payload: new Array(2)},
    {
      kind: 'hole masked by 01',
      payload: Object.assign(new Array(1), {'01': 1}),
    },
    {kind: 'extra array property', payload: Object.assign([1], {extra: true})},
    {kind: 'array symbol', payload: Object.assign([1], {[Symbol()]: 2})},
    {kind: 'object symbol', payload: {[Symbol()]: 2}},
    {kind: 'hidden index', payload: Object.defineProperty([], '0', {value: 1})},
    {
      kind: 'hidden property',
      payload: Object.defineProperty({}, 'x', {value: 1}),
    },
    {
      kind: 'setter',
      payload: Object.defineProperty({}, 'x', {
        enumerable: true,
        set: jest.fn(),
      }),
    },
    {kind: 'class instance', payload: new Date()},
    {kind: 'undefined', payload: undefined},
    {kind: 'function', payload: () => 1},
    {kind: 'symbol', payload: Symbol()},
    {kind: 'bigint', payload: BigInt(1)},
    {kind: 'NaN', payload: NaN},
    {kind: 'infinity', payload: Infinity},
  ])('rejects $kind synchronously before queue admission', ({payload}) => {
    expectRejectedPayload(payload);
  });

  it('accepts writes without waiting for SQLite and processes them strictly FIFO', async () => {
    const firstWrite = deferred<PersistenceAttemptOutcome>();
    const order: number[] = [];
    const coordinator = new PersistenceCoordinator<{value: number}>({
      write: jest.fn(async (payload: DeepReadonly<{value: number}>) => {
        order.push(payload.value);
        if (payload.value === 1) return firstWrite.promise;
        return committed;
      }),
      maxRetries: 0,
      retryDelayMs: 0,
    });

    const first = coordinator.enqueue({value: 1});
    const second = coordinator.enqueue({value: 2});
    await flush();

    expect(order).toEqual([1]);
    expect(coordinator.getPendingCount()).toBe(2);

    firstWrite.resolve(committed);
    await Promise.all([first.completion, second.completion]);
    expect(order).toEqual([1, 2]);
    expect(coordinator.getPendingCount()).toBe(0);
  });

  it('retries the same detached immutable payload only after a confirmed non-commit', async () => {
    const original = {task: {name: 'A'}, cursors: [1, 2]};
    const attempts: Array<DeepReadonly<typeof original>> = [];
    let count = 0;
    const coordinator = new PersistenceCoordinator<typeof original>({
      write: async payload => {
        attempts.push(payload);
        count += 1;
        return count === 1
          ? {status: 'not-committed', reason: new Error('transaction rolled back')}
          : committed;
      },
      maxRetries: 2,
      retryDelayMs: 0,
    });

    const receipt = coordinator.enqueue(original);
    original.task.name = 'mutated-after-enqueue';
    original.cursors.push(3);
    await receipt.completion;

    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toBe(attempts[1]);
    expect(attempts[0]).toEqual({task: {name: 'A'}, cursors: [1, 2]});
    expect(Object.isFrozen(attempts[0])).toBe(true);
    expect(Object.isFrozen(attempts[0].task)).toBe(true);
    expect(Object.isFrozen(attempts[0].cursors)).toBe(true);
    expect(coordinator.getFatalState()).toBeNull();
  });

  it('does not retry an unknown transaction outcome and rejects later queued writes', async () => {
    const writer = jest.fn(async (): Promise<PersistenceAttemptOutcome> => ({
      status: 'unknown', error: new Error('commit result unknown'),
    }));
    const onFatal = jest.fn();
    const coordinator = new PersistenceCoordinator<{value: number}>({
      write: writer,
      maxRetries: 3,
      retryDelayMs: 0,
      onFatal,
    });

    const first = coordinator.enqueue({value: 1});
    const second = coordinator.enqueue({value: 2});
    await expect(first.completion).rejects.toBeInstanceOf(PersistenceCoordinatorFatalError);
    await expect(second.completion).rejects.toBeInstanceOf(PersistenceCoordinatorFatalError);

    expect(writer).toHaveBeenCalledTimes(1);
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(coordinator.getFatalState()).toMatchObject({kind: 'unknown-outcome', sequence: 1, attempts: 1});
    expect(() => coordinator.enqueue({value: 3})).toThrow(PersistenceCoordinatorFatalError);
  });

  it('enters fatal state after the configured number of confirmed non-commit attempts', async () => {
    const writer = jest.fn(async (): Promise<PersistenceAttemptOutcome> => ({
      status: 'not-committed', reason: new Error('confirmed rollback'),
    }));
    const coordinator = new PersistenceCoordinator<{value: number}>({
      write: writer,
      maxRetries: 2,
      retryDelayMs: 0,
    });

    const receipt = coordinator.enqueue({value: 7});
    await expect(receipt.completion).rejects.toMatchObject({
      name: 'PersistenceCoordinatorFatalError',
      state: {kind: 'retry-exhausted', sequence: 1, attempts: 3},
    });
    expect(writer).toHaveBeenCalledTimes(3);
  });

  it('treats a rejected storage promise as an unknown outcome rather than retrying', async () => {
    const writer = jest.fn(async (): Promise<PersistenceAttemptOutcome> => {
      throw new Error('bridge rejected after dispatch');
    });
    const coordinator = new PersistenceCoordinator<{value: number}>({
      write: writer,
      maxRetries: 5,
      retryDelayMs: 0,
    });

    await expect(coordinator.enqueue({value: 1}).completion)
      .rejects.toMatchObject({state: {kind: 'unknown-outcome', attempts: 1}});
    expect(writer).toHaveBeenCalledTimes(1);
  });

  it('rejects non-JSON-like payloads before accepting them', () => {
    const coordinator = new PersistenceCoordinator<{value: number}>({
      write: async () => committed,
    });
    const cyclic: {self?: unknown} = {};
    cyclic.self = cyclic;

    expect(() => coordinator.enqueue(cyclic as {value: number})).toThrow(/cycles/);
    expect(coordinator.getPendingCount()).toBe(0);
  });
});
