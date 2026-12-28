/**
 * Persistence attempts are classified by the storage adapter.
 * Only a positively confirmed non-commit is safe to retry.
 */
export type PersistenceAttemptOutcome =
  | Readonly<{status: 'committed'}>
  | Readonly<{status: 'not-committed'; reason: unknown}>
  | Readonly<{status: 'unknown'; error: unknown}>;

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? never
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? {readonly [K in keyof T]: DeepReadonly<T[K]>}
      : T;

export type PersistenceFatalKind = 'unknown-outcome' | 'retry-exhausted';

export type PersistenceFatalState = Readonly<{
  kind: PersistenceFatalKind;
  sequence: number;
  attempts: number;
  error: unknown;
  occurredAt: number;
}>;

export type PersistenceCoordinatorOptions<TPayload> = Readonly<{
  write: (payload: DeepReadonly<TPayload>) => Promise<PersistenceAttemptOutcome>;
  /** Number of retries after the initial attempt. Defaults to 2. */
  maxRetries?: number;
  /** Fixed delay between confirmed non-commit retries. Defaults to 250 ms. */
  retryDelayMs?: number;
  onFatal?: (state: PersistenceFatalState) => void;
}>;

export type PersistenceEnqueueReceipt = Readonly<{
  sequence: number;
  /** Resolves when this payload is durably committed; rejects after fatal failure. */
  completion: Promise<void>;
}>;

type QueueEntry<TPayload> = {
  sequence: number;
  payload: DeepReadonly<TPayload>;
  resolve: () => void;
  reject: (error: Error) => void;
};

export class PersistenceCoordinatorFatalError extends Error {
  readonly state: PersistenceFatalState;

  constructor(state: PersistenceFatalState) {
    super(state.kind === 'unknown-outcome'
      ? 'Persistence outcome is unknown for queue entry ' + state.sequence
      : 'Persistence retries exhausted for queue entry ' + state.sequence);
    this.name = 'PersistenceCoordinatorFatalError';
    this.state = state;
  }
}

/**
 * FIFO owner for asynchronous durable writes. Enqueue is synchronous and does
 * not wait for SQLite; each receipt exposes the separate durability result.
 */
export class PersistenceCoordinator<TPayload> {
  private readonly queue: QueueEntry<TPayload>[] = [];
  private readonly write: PersistenceCoordinatorOptions<TPayload>['write'];
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly onFatal?: PersistenceCoordinatorOptions<TPayload>['onFatal'];
  private nextSequence = 1;
  private processing = false;
  private fatalState: PersistenceFatalState | null = null;

  constructor(options: PersistenceCoordinatorOptions<TPayload>) {
    const maxRetries = options.maxRetries ?? 2;
    const retryDelayMs = options.retryDelayMs ?? 250;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new RangeError('maxRetries must be a non-negative integer');
    }
    if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
      throw new RangeError('retryDelayMs must be a finite non-negative number');
    }
    this.write = options.write;
    this.maxRetries = maxRetries;
    this.retryDelayMs = retryDelayMs;
    this.onFatal = options.onFatal;
  }

  /**
   * Captures a detached, deeply frozen JSON-like payload before accepting it.
   * Invalid payloads are rejected synchronously and never enter the FIFO.
   */
  enqueue(payload: TPayload): PersistenceEnqueueReceipt {
    if (this.fatalState) {
      throw new PersistenceCoordinatorFatalError(this.fatalState);
    }

    const immutablePayload = cloneAndFreeze(payload) as DeepReadonly<TPayload>;
    const sequence = this.nextSequence++;
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const completion = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    // The coordinator owns failure reporting even when a caller only needs the
    // enqueue acknowledgement and intentionally does not observe durability.
    void completion.catch(() => undefined);

    this.queue.push({sequence, payload: immutablePayload, resolve, reject});
    this.startProcessing();
    return Object.freeze({sequence, completion});
  }

  getFatalState(): PersistenceFatalState | null {
    return this.fatalState;
  }

  getPendingCount(): number {
    return this.queue.length + (this.processing ? 1 : 0);
  }

  private startProcessing(): void {
    if (this.processing || this.fatalState) return;
    this.processing = true;
    void this.drain();
  }

  private async drain(): Promise<void> {
    try {
      while (!this.fatalState && this.queue.length > 0) {
        const entry = this.queue.shift()!;
        const committed = await this.persistEntry(entry);
        if (!committed) break;
        entry.resolve();
      }
    } finally {
      this.processing = false;
      if (!this.fatalState && this.queue.length > 0) this.startProcessing();
    }
  }

  private async persistEntry(entry: QueueEntry<TPayload>): Promise<boolean> {
    const maxAttempts = this.maxRetries + 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let outcome: PersistenceAttemptOutcome;
      try {
        outcome = await this.write(entry.payload);
      } catch (error) {
        this.enterFatal(entry, 'unknown-outcome', attempt, error);
        return false;
      }

      if (!outcome || typeof outcome !== 'object' || !('status' in outcome)) {
        this.enterFatal(entry, 'unknown-outcome', attempt,
          new Error('Persistence adapter returned an invalid outcome'));
        return false;
      }
      const status = (outcome as {status?: unknown}).status;
      if (status === 'committed') return true;
      if (status === 'unknown') {
        this.enterFatal(entry, 'unknown-outcome', attempt, (outcome as {error?: unknown}).error);
        return false;
      }
      if (status !== 'not-committed') {
        this.enterFatal(entry, 'unknown-outcome', attempt,
          new Error('Unsupported persistence outcome: ' + String(status)));
        return false;
      }

      if (attempt === maxAttempts) {
        this.enterFatal(entry, 'retry-exhausted', attempt, (outcome as {reason?: unknown}).reason);
        return false;
      }
      await this.waitBeforeRetry();
    }
    return false;
  }

  private async waitBeforeRetry(): Promise<void> {
    if (this.retryDelayMs === 0) {
      await Promise.resolve();
      return;
    }
    await new Promise<void>(resolve => setTimeout(resolve, this.retryDelayMs));
  }

  private enterFatal(
    activeEntry: QueueEntry<TPayload>,
    kind: PersistenceFatalKind,
    attempts: number,
    error: unknown,
  ): void {
    if (this.fatalState) return;
    const state: PersistenceFatalState = Object.freeze({
      kind,
      sequence: activeEntry.sequence,
      attempts,
      error,
      occurredAt: Date.now(),
    });
    this.fatalState = state;
    const fatalError = new PersistenceCoordinatorFatalError(state);
    activeEntry.reject(fatalError);
    for (const queued of this.queue.splice(0)) queued.reject(fatalError);
    try {
      this.onFatal?.(state);
    } catch {
      // An observer must not prevent the coordinator from remaining fail-closed.
    }
  }
}

function ownDataValue(source: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor?.enumerable || !('value' in descriptor)) {
    throw new TypeError(
      'Persistence payload properties must be enumerable data properties',
    );
  }
  return descriptor.value;
}

export function cloneAndFreeze<T>(value: T, ancestors = new WeakSet<object>()): DeepReadonly<T> {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value as DeepReadonly<T>;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Persistence payload numbers must be finite');
    return value as DeepReadonly<T>;
  }
  if (typeof value !== 'object') {
    throw new TypeError('Persistence payload must contain only JSON-like values');
  }

  const source = value as object;
  if (ancestors.has(source)) throw new TypeError('Persistence payload must not contain cycles');
  ancestors.add(source);

  let copy: unknown;
  if (Array.isArray(value)) {
    const length = value.length;
    // Each index is checked below, leaving only the built-in length property.
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      Reflect.ownKeys(value).length !== length + 1
    ) {
      throw new TypeError(
        'Persistence payload arrays must be dense and have no custom properties',
      );
    }
    const target: unknown[] = [];
    for (let index = 0; index < length; index++) {
      target.push(cloneAndFreeze(ownDataValue(value, index), ancestors));
    }
    copy = target;
  } else {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Persistence payload objects must be plain objects');
    }
    const target = Object.create(prototype);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') {
        throw new TypeError(
          'Persistence payload objects must not contain symbol keys',
        );
      }
      Object.defineProperty(target, key, {
        enumerable: true,
        value: cloneAndFreeze(ownDataValue(value, key), ancestors),
      });
    }
    copy = target;
  }

  ancestors.delete(source);
  return Object.freeze(copy) as DeepReadonly<T>;
}
