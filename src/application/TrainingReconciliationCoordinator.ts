import type {ReconciliationRead, ReconciliationPublish, ReconciliationToken} from './TrainingCommandQueue';

export type ReconciliationBarrier = {
  readonly id: number;
  readonly command: string;
  readonly commandGeneration: number;
  readonly cause: unknown;
  readonly createdAt: number;
};

export type ReconciliationState = 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'superseded';
export type ReconciliationDiagnostic = {
  barrierId: number;
  command: string;
  commandGeneration: number;
  recoveryGeneration: number;
  state: ReconciliationState;
  startedAt: number;
  completedAt?: number;
  detail?: string;
  error?: unknown;
};

type RecoveryExecution = {
  promise: Promise<void>;
  controller: AbortController;
  retry?: Promise<void>;
};

/** Recovery owner. The only barrier release capability is the closure supplied by its runtime. */
export class TrainingReconciliationCoordinator<S> {
  private readonly diagnostics = new Map<number, ReconciliationDiagnostic>();
  private readonly inFlight = new Map<number, RecoveryExecution>();
  private readonly latestSuccessfulRecovery = new Map<number, number>();
  private latestRecoveryGeneration = 0;
  private pendingBarrier: ReconciliationBarrier | null = null;

  constructor(
    private readonly readPersistedSnapshot: ReconciliationRead<S>,
    private readonly publishRecoveredSnapshot: ReconciliationPublish<S>,
    private readonly releaseBarrier: (barrierId: number) => void,
  ) {}

  /** Called only by the queue/runtime closure; duplicate notifications are idempotent. */
  notify(barrier: ReconciliationBarrier): void {
    this.pendingBarrier = barrier;
    const diagnostic = this.diagnostics.get(barrier.id);
    if (this.inFlight.has(barrier.id) || diagnostic?.state === 'succeeded') return;
    if (diagnostic?.state === 'failed' || diagnostic?.state === 'cancelled') return;
    void this.startRecovery(barrier).catch(() => undefined);
  }

  getDiagnostics(): ReconciliationDiagnostic[] {
    return [...this.diagnostics.values()].map(item => ({...item}));
  }

  retryPending(): Promise<void> {
    const barrier = this.pendingBarrier;
    if (!barrier) return Promise.resolve();
    const current = this.inFlight.get(barrier.id);
    if (!current) return this.startRecovery(barrier);
    if (!current.controller.signal.aborted) return current.promise;

    // startRecovery unregisters the old execution on settlement. Both DELETE
    // outcomes require a fresh read, shared by all callers waiting to retry.
    const restart = () => {
      if (this.pendingBarrier === barrier) return this.startRecovery(barrier);
    };
    return current.retry ??= current.promise.then(restart, restart);
  }

  cancelActiveRecovery(): void {
    for (const [barrierId, execution] of this.inFlight) {
      execution.controller.abort();
      // Abort suppresses publication but cannot stop SQL already sent to SQLite.
      // Keep the execution in flight until readPersistedSnapshot settles.
      const diagnostic = this.diagnostics.get(barrierId);
      if (diagnostic?.state === 'pending') {
        diagnostic.state = 'cancelled';
        diagnostic.detail = 'Cancellation requested; waiting for recovery to finish';
      }
    }
  }

  private startRecovery(barrier: ReconciliationBarrier): Promise<void> {
    const existing = this.inFlight.get(barrier.id);
    if (existing) return existing.promise;
    const recoveryGeneration = ++this.latestRecoveryGeneration;
    const token: ReconciliationToken = Object.freeze({
      barrierId: barrier.id,
      commandGeneration: barrier.commandGeneration,
      recoveryGeneration,
    });
    const controller = new AbortController();
    const diagnostic: ReconciliationDiagnostic = {
      barrierId: barrier.id,
      command: barrier.command,
      commandGeneration: barrier.commandGeneration,
      recoveryGeneration,
      state: 'pending',
      startedAt: Date.now(),
    };
    this.diagnostics.set(barrier.id, diagnostic);

    const promise = this.recover(barrier, token, controller.signal, diagnostic);
    this.inFlight.set(barrier.id, {promise, controller});
    void promise.then(
      () => { if (this.inFlight.get(barrier.id)?.promise === promise) this.inFlight.delete(barrier.id); },
      () => { if (this.inFlight.get(barrier.id)?.promise === promise) this.inFlight.delete(barrier.id); },
    );
    return promise;
  }

  private async recover(
    barrier: ReconciliationBarrier,
    token: ReconciliationToken,
    signal: AbortSignal,
    diagnostic: ReconciliationDiagnostic,
  ): Promise<void> {
    try {
      const snapshot = await this.readPersistedSnapshot(token, signal);
      if (signal.aborted) {
        diagnostic.state = 'cancelled';
        diagnostic.completedAt = Date.now();
        diagnostic.detail = 'Recovery was cancelled; the queue barrier remains active';
        return;
      }
      if (token.recoveryGeneration !== this.latestRecoveryGeneration) {
        diagnostic.state = 'superseded';
        diagnostic.completedAt = Date.now();
        diagnostic.detail = 'A newer recovery attempt superseded this result';
        return;
      }
      if (this.latestSuccessfulRecovery.get(barrier.id)! > token.recoveryGeneration) {
        diagnostic.state = 'superseded';
        diagnostic.completedAt = Date.now();
        diagnostic.detail = 'A newer recovery generation already confirmed this barrier';
        return;
      }
      if (!this.publishRecoveredSnapshot(snapshot, token)) {
        diagnostic.state = 'superseded';
        diagnostic.completedAt = Date.now();
        diagnostic.detail = 'Snapshot was stale relative to a newer confirmed state';
        return;
      }
      this.latestSuccessfulRecovery.set(barrier.id, token.recoveryGeneration);
      diagnostic.state = 'succeeded';
      diagnostic.completedAt = Date.now();
      diagnostic.detail = 'Published the actual persisted settings snapshot';
      this.pendingBarrier = null;
      this.releaseBarrier(barrier.id);
    } catch (error) {
      if (signal.aborted) {
        diagnostic.state = 'cancelled';
        diagnostic.detail = 'Recovery was cancelled; the queue barrier remains active';
      } else {
        diagnostic.state = 'failed';
        diagnostic.error = error;
        diagnostic.detail = 'Persisted state could not be confirmed; the queue barrier remains active';
      }
      diagnostic.completedAt = Date.now();
      throw error;
    }
  }
}
