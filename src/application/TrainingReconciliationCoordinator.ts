import {ReconciliationBarrier, TrainingCommandQueue, trainingCommandQueue} from './TrainingCommandQueue';

export type ReconciliationState = 'pending' | 'succeeded' | 'failed';
export type ReconciliationDiagnostic = {
  barrierId: number;
  command: string;
  state: ReconciliationState;
  startedAt: number;
  completedAt?: number;
  detail?: string;
  error?: unknown;
};

export type RecoveredTaskSettings = {
  taskCount: number;
  selectedTaskName: string;
  source: 'persisted-snapshot';
};

/** Owns uncertain-outcome recovery; it never schedules application commands. */
export class TrainingReconciliationCoordinator {
  private recoverPersistedState: (() => Promise<RecoveredTaskSettings>) | null = null;
  private readonly diagnostics = new Map<number, ReconciliationDiagnostic>();
  private readonly inFlight = new Map<number, Promise<void>>();

  constructor(private readonly queue: TrainingCommandQueue) {
    queue.setReconciliationHandler(barrier => this.reconcile(barrier));
  }

  configureRecovery(recover: () => Promise<RecoveredTaskSettings>): void {
    this.recoverPersistedState = recover;
  }

  getDiagnostics(): ReconciliationDiagnostic[] {
    return [...this.diagnostics.values()].map(entry => ({...entry}));
  }

  retryPending(): Promise<void> {
    const barrier = this.queue.activeBarrier;
    if (!barrier) return Promise.resolve();
    return this.reconcile(barrier);
  }

  reconcile(barrier: ReconciliationBarrier): Promise<void> {
    const existing = this.inFlight.get(barrier.id);
    if (existing) return existing;
    const current = this.diagnostics.get(barrier.id);
    if (current?.state === 'succeeded') return Promise.resolve();

    const diagnostic: ReconciliationDiagnostic = {
      barrierId: barrier.id,
      command: barrier.command,
      state: 'pending',
      startedAt: current?.startedAt ?? Date.now(),
    };
    diagnostic.completedAt = undefined;
    diagnostic.detail = undefined;
    diagnostic.error = undefined;
    this.diagnostics.set(barrier.id, diagnostic);
    const work = this.reconcileOnce(barrier, diagnostic);
    this.inFlight.set(barrier.id, work);
    void work.then(
      () => this.inFlight.delete(barrier.id),
      () => this.inFlight.delete(barrier.id),
    );
    return work;
  }

  private async reconcileOnce(
    barrier: ReconciliationBarrier,
    diagnostic: ReconciliationDiagnostic,
  ): Promise<void> {
    try {
      if (!this.recoverPersistedState) throw new Error('No persistence recovery reader is configured');
      const recovered = await this.recoverPersistedState();
      diagnostic.state = 'succeeded';
      diagnostic.completedAt = Date.now();
      diagnostic.detail = `Published persisted snapshot (${recovered.taskCount} tasks; selected ${recovered.selectedTaskName})`;
      // The recovery callback reads and publishes the persisted snapshot before this release.
      this.queue.confirmReconciled(barrier.id);
    } catch (error) {
      diagnostic.state = 'failed';
      diagnostic.completedAt = Date.now();
      diagnostic.error = error;
      diagnostic.detail = 'Persisted state could not be confirmed; queue barrier remains active';
      throw error;
    }
  }
}

export const trainingReconciliationCoordinator = new TrainingReconciliationCoordinator(
  trainingCommandQueue,
);
