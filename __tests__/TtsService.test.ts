import {afterEach, beforeEach, expect, it, jest} from '@jest/globals';

jest.mock('react-native', () => {
  const listeners = new Set<() => void>();
  return {
    NativeModules: {RnJavaConnector: {isTtsReady: jest.fn()}},
    DeviceEventEmitter: {
      addListener(name: string, callback: () => void) {
        if (name === 'TtsReady') listeners.add(callback);
        return {remove: () => listeners.delete(callback)};
      },
      emitReady: () => listeners.forEach(callback => callback()),
      listenerCount: () => listeners.size,
    },
  };
});

let service: typeof import('../src/speech/tts/TtsService').TtsService;
let check: jest.Mock<() => Promise<boolean>>;
let emitter: {emitReady(): void; listenerCount(): number};

beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers();
  const native = require('react-native');
  check = native.NativeModules.RnJavaConnector.isTtsReady;
  emitter = native.DeviceEventEmitter;
  service = require('../src/speech/tts/TtsService').TtsService;
});

afterEach(() => {
  jest.useRealTimers();
});

function expectClean() {
  expect(emitter.listenerCount()).toBe(0);
  expect(jest.getTimerCount()).toBe(0);
}

it('shares one native check, cleans up and caches native success', async () => {
  check.mockResolvedValue(true);
  const first = service.waitReady();
  expect(service.waitReady()).toBe(first);
  expect(emitter.listenerCount()).toBe(1);
  expect(jest.getTimerCount()).toBe(1);
  await first;
  expectClean();
  await service.waitReady();
  expect(check).toHaveBeenCalledTimes(1);
});

it('keeps listening after false until TtsReady', async () => {
  check.mockResolvedValue(false);
  const ready = service.waitReady();
  await Promise.resolve();
  expect(emitter.listenerCount()).toBe(1);
  emitter.emitReady();
  await ready;
  expectClean();
});

it('accepts an event during the native call and ignores late rejection', async () => {
  let reject!: (error: Error) => void;
  check.mockImplementation(() => {
    emitter.emitReady();
    return new Promise((_, fail) => { reject = fail; });
  });
  await service.waitReady();
  expectClean();
  reject(new Error('late'));
  await service.waitReady();
  expect(check).toHaveBeenCalledTimes(1);
});

it.each(['pending', 'false'])('times out at 15 seconds for %s and ignores late success', async mode => {
  let resolve!: (ready: boolean) => void;
  const native = new Promise<boolean>(done => { resolve = done; });
  check.mockReturnValueOnce(native);
  const ready = service.waitReady();
  if (mode === 'false') resolve(false);
  await Promise.resolve();
  jest.advanceTimersByTime(14_999);
  expect(emitter.listenerCount()).toBe(1);
  jest.advanceTimersByTime(1);
  await expect(ready).rejects.toThrow('timed out after 15000 ms');
  expectClean();
  emitter.emitReady();
  resolve(true);
  await Promise.resolve();
  expect(check).toHaveBeenCalledTimes(1);
  check.mockResolvedValueOnce(true);
  await service.waitReady();
  expect(check).toHaveBeenCalledTimes(2);
  expectClean();
});

it('reports native rejection and removes listener and timer', async () => {
  check.mockRejectedValue(new Error('bridge unavailable'));
  await expect(service.waitReady()).rejects.toThrow(/isTtsReady failed.*bridge unavailable/);
  expectClean();
});
