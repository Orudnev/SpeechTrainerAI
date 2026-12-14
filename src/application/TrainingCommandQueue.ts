export type ReconciliationBarrier = {
  readonly id: number;
  readonly command: string;
  readonly cause: unknown;
  readonly createdAt: number;
};

export type ReconciliationHandler = (barrier: ReconciliationBarrier) => Promise<void>;
export type PersistenceOutcome =
  | {status: 'committed'}
  | {status: 'not-committed'; reason?: unknown}
  | {status: 'unknown'; error: unknown};

type QueueEntry = {
  command: string;
  execute: () => Promise<unknown> | unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  abortListener?: () => void;
  cancelled: boolean;
};

/** The sole FIFO/barrier owner for shared Task/Training persistence commands. */
export class TrainingCommandQueue {
  private readonly pending: QueueEntry[] = [];
  private running = false;
  private executingCommand = false;
  private closed = false;
  private barrier: ReconciliationBarrier | null = null;
  private nextBarrierId = 1;
  private reconciliationHandler: ReconciliationHandler | null = null;

  setReconciliationHandler(handler: ReconciliationHandler): void {
    this.reconciliationHandler = handler;
  }

  run<T>(command: string, execute: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('TrainingCommandQueue is shut down'));
    if (signal?.aborted) return Promise.reject(new Error(`Command cancelled before enqueue: ${command}`));

    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        command, execute, resolve: value => resolve(value as T), reject, signal, cancelled: false,
      };
      if (signal) {
        entry.abortListener = () => {
          if (this.pending.includes(entry)) {
            entry.cancelled = true;
            reject(new Error(`Command cancelled while queued: ${command}`));
            void this.pump();
          }
        };
        signal.addEventListener('abort', entry.abortListener, {once: true});
      }
      this.pending.push(entry);
      void this.pump();
    });
  }

  get activeBarrier(): ReconciliationBarrier | null {
    return this.barrier;
  }

  get isExecutingCommand(): boolean {
    return this.executingCommand;
  }

  /** Only the reconciliation coordinator can release a barrier, by exact id. */
  confirmReconciled(barrierId: number): void {
    if (!this.barrier || this.barrier.id !== barrierId) return;
    this.barrier = null;
    void this.pump();
  }

  shutdown(reason: unknown = new Error('TrainingCommandQueue shut down')): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.splice(0)) {
      if (entry.signal && entry.abortListener) entry.signal.removeEventListener('abort', entry.abortListener);
      if (!entry.cancelled) entry.reject(reason);
    }
  }

  private async pump(): Promise<void> {
    if (this.running || this.closed || this.barrier) return;
    this.running = true;
    try {
      while (!this.closed && !this.barrier && this.pending.length > 0) {
        const entry = this.pending.shift()!;
        if (entry.signal && entry.abortListener) entry.signal.removeEventListener('abort', entry.abortListener);
        if (entry.cancelled) continue;
        try {
          this.executingCommand = true;
          try {
            const result = await entry.execute();
            if (isUnknownPersistenceOutcome(result)) {
              this.establishBarrier(entry.command, result.error);
            }
            entry.resolve(result);
          } finally {
            this.executingCommand = false;
          }
        } catch (error) {
          entry.reject(error);
          if (isReconciliationRequired(error)) this.establishBarrier(entry.command, error);
        }
      }
    } finally {
      this.running = false;
      if (!this.closed && !this.barrier && this.pending.length > 0) void this.pump();
    }
  }

  private establishBarrier(command: string, cause: unknown): void {
    if (this.barrier) return;
    const barrier: ReconciliationBarrier = {
      id: this.nextBarrierId++, command, cause, createdAt: Date.now(),
    };
    // Set synchronously before another queued command can be picked up.
    this.barrier = barrier;
    if (this.reconciliationHandler) void this.reconciliationHandler(barrier).catch(() => undefined);
  }
}

function isReconciliationRequired(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' &&
    (error as {requiresReconciliation?: unknown}).requiresReconciliation === true);
}

function isUnknownPersistenceOutcome(value: unknown): value is {status: 'unknown'; error: unknown} {
  return Boolean(value && typeof value === 'object' &&
    (value as {status?: unknown}).status === 'unknown');
}

export const trainingCommandQueue = new TrainingCommandQueue();
