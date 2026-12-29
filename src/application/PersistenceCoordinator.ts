/** Storage classifies each write. The temporary completion policy allows one attempt. */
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

export type PersistenceFatalKind = 'unknown-outcome' | 'not-committed';

export type PersistenceFatalState = Readonly<{
  kind: PersistenceFatalKind;
  sequence: number;
  attempts: number;
  error: unknown;
  occurredAt: number;
}>;

export type PersistenceCoordinatorOptions<TPayload> = Readonly<{
  write: (payload: DeepReadonly<TPayload>) => Promise<PersistenceAttemptOutcome>;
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
      : 'Persistence was not committed for queue entry ' + state.sequence);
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
  private readonly onFatal?: PersistenceCoordinatorOptions<TPayload>['onFatal'];
  private nextSequence = 1;
  private processing = false;
  private fatalState: PersistenceFatalState | null = null;

  constructor(options: PersistenceCoordinatorOptions<TPayload>) {
    this.write = options.write;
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
    try {
      const outcome = await this.write(entry.payload);
      if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) {
        throw new Error('Invalid persistence outcome');
      }
      switch (outcome.status) {
        case 'committed':
          return true;
        case 'not-committed':
          this.enterFatal(entry, 'not-committed', outcome.reason);
          break;
        case 'unknown':
          this.enterFatal(entry, 'unknown-outcome', outcome.error);
          break;
        default:
          throw new Error('Unsupported persistence outcome');
      }
    } catch (error) {
      this.enterFatal(entry, 'unknown-outcome', error);
    }
    return false;
  }

  private enterFatal(
    activeEntry: QueueEntry<TPayload>,
    kind: PersistenceFatalKind,
    error: unknown,
  ): void {
    if (this.fatalState) return;
    const state: PersistenceFatalState = Object.freeze({
      kind,
      sequence: activeEntry.sequence,
      attempts: 1,
      error,
      occurredAt: Date.now(),
    });
    this.fatalState = state;
    const fatalError = new PersistenceCoordinatorFatalError(state);
    activeEntry.reject(fatalError);
    for (const queued of this.queue.splice(0)) queued.reject(fatalError);
    try {
      console.error('SQLite persistence failure', {
        sequence: state.sequence,
        kind,
        attempts: state.attempts,
        timestamp: state.occurredAt,
        error: safeFailureReason(error),
      });
    } catch {
      // Logging must never suppress runtime notification.
    }
    try {
      this.onFatal?.(state);
    } catch {
      // An observer must not prevent the coordinator from remaining fail-closed.
    }
  }
}

// Driver messages can contain SQL, settings or phrase text. Keep the raw cause
// in fatal state only and log known diagnostics without arbitrary object fields.
function safeFailureReason(error: unknown) {
  const reason = error instanceof Error ? error.message : error;
  if (typeof reason === 'string' && [
    'Invalid persistence outcome', 'Unsupported persistence outcome', 'rollback',
    'database is locked', 'database or disk is full', 'disk I/O error',
    'SQLITE_BUSY', 'SQLITE_FULL', 'SQLITE_IOERR', 'SQLITE_LOCKED',
    'SQLITE_READONLY', 'SQLITE_CORRUPT',
  ].includes(reason)) return reason;
  if (error && typeof error === 'object') {
    const {kind, code} = error as {kind?: unknown; code?: unknown};
    if (typeof kind === 'string' && ['commit-outcome-unknown', 'rollback-outcome-unknown',
      'unclassified-outcome', 'callback-timeout'].includes(kind)) return kind;
    if (typeof code === 'number' && Number.isInteger(code)) return {code};
  }
  return error instanceof Error ? 'Error (message redacted)' : typeof error;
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
