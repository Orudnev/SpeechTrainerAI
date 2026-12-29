import {afterEach, describe, expect, it, jest} from '@jest/globals';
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

  it('writes a detached immutable payload', async () => {
    const original = {task: {name: 'A'}, cursors: [1, 2]};
    const attempts: Array<DeepReadonly<typeof original>> = [];
    const coordinator = new PersistenceCoordinator<typeof original>({
      write: async payload => {
        attempts.push(payload);
        return committed;
      },
    });

    const receipt = coordinator.enqueue(original);
    original.task.name = 'mutated-after-enqueue';
    original.cursors.push(3);
    await receipt.completion;

    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toEqual({task: {name: 'A'}, cursors: [1, 2]});
    expect(Object.isFrozen(attempts[0])).toBe(true);
    expect(Object.isFrozen(attempts[0].task)).toBe(true);
    expect(Object.isFrozen(attempts[0].cursors)).toBe(true);
    expect(coordinator.getFatalState()).toBeNull();
  });

  afterEach(() => { jest.restoreAllMocks(); });

  it.each([
    {label: 'confirmed rollback', outcome: {status: 'not-committed', reason: 'SQLITE_FULL'}},
    {label: 'unknown', outcome: {status: 'unknown', error: new Error('database is locked')}},
    {label: 'rejection', outcome: new Error('disk I/O error')},
    {label: 'null', outcome: null},
    {label: 'missing status', outcome: {}},
    {label: 'unsupported', outcome: {status: 'unexpected'}},
  ])('fails once and rejects active, pending and future writes on $label', async ({outcome}) => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const pending = deferred<PersistenceAttemptOutcome>();
    const write = jest.fn(() => pending.promise);
    const onFatal = jest.fn();
    const coordinator = new PersistenceCoordinator<number>({write, onFatal});
    const receipts = [1, 2, 3].map(value => coordinator.enqueue(value));
    if (outcome instanceof Error) pending.reject(outcome);
    else pending.resolve(outcome as PersistenceAttemptOutcome);

    for (const receipt of receipts) {
      await expect(receipt.completion).rejects.toBeInstanceOf(PersistenceCoordinatorFatalError);
    }
    const kind = outcome && 'reason' in outcome ? 'not-committed' : 'unknown-outcome';
    const state = coordinator.getFatalState();
    expect(state).toMatchObject({kind, sequence: 1, attempts: 1});
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(onFatal).toHaveBeenCalledWith(state);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('SQLite persistence failure', {
      sequence: 1, kind, attempts: 1, timestamp: state?.occurredAt,
      error: state?.error instanceof Error ? state.error.message : state?.error,
    });
    expect(() => coordinator.enqueue(4)).toThrow(PersistenceCoordinatorFatalError);
    expect(coordinator.getPendingCount()).toBe(0);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(1);
  });

  it('notifies the runtime even when write and logging both throw synchronously', async () => {
    const cause = new Error('private text');
    const write = jest.fn(() => { throw cause; });
    const log = jest.spyOn(console, 'error').mockImplementation(() => { throw new Error('logger'); });
    const onFatal = jest.fn();
    const coordinator = new PersistenceCoordinator<string>({write, onFatal});
    const receipt = coordinator.enqueue('private payload');
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(coordinator.getFatalState()?.error).toBe(cause);
    await expect(receipt.completion).rejects.toMatchObject({state: {attempts: 1}});
    expect(write).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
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
