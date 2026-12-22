import {TrainingReconciliationCoordinator, ReconciliationBarrier, ReconciliationDiagnostic} from './TrainingReconciliationCoordinator';

declare const commandContextBrand: unique symbol;
export type CommandContext = {
  readonly commandId: number;
  readonly generation: number;
  readonly command: string;
  readonly [commandContextBrand]: true;
};

export type PersistenceOutcome =
  | {status: 'committed'}
  | {status: 'not-committed'; reason?: unknown}
  | {status: 'unknown'; error: unknown};

export type TrainingCommandKind = 'application' | 'training';

export type TrainingFatalState = Readonly<{reason: unknown; enteredAt: number}>;
export type TrainingFatalListener = (state: TrainingFatalState) => void;

export type ReconciliationToken = {
  readonly barrierId: number;
  readonly commandGeneration: number;
  readonly recoveryGeneration: number;
};

export type ReconciliationRead<S> = (
  token: ReconciliationToken,
  signal: AbortSignal,
) => Promise<S>;
export type ReconciliationPublish<S> = (snapshot: S, token: ReconciliationToken) => boolean;

export type TrainingCommandRuntime = {
  run<T>(command: string, execute: (context: CommandContext) => Promise<T> | T, signal?: AbortSignal, kind?: TrainingCommandKind): Promise<T>;
  clearPendingTrainingCommands(reason?: unknown): number;
  assertActiveContext(context: CommandContext): void;
  reportUnknownPersistence(context: CommandContext, cause: unknown): void;
  isActiveContext(context: CommandContext): boolean;
  getActiveBarrier(): Readonly<ReconciliationBarrier> | null;
  getReconciliationDiagnostics(): ReconciliationDiagnostic[];
  retryPendingReconciliation(): Promise<void>;
  cancelActiveReconciliation(): void;
  shutdown(reason?: unknown): void;
  enterFatalState(reason: unknown): void;
  getFatalState(): TrainingFatalState | null;
  subscribeFatalState(listener: TrainingFatalListener): () => void;
};

type QueueEntry = {
  unknownPersistence?: {cause: unknown};
  command: string;
  generation: number;
  execute: (context: CommandContext) => Promise<unknown> | unknown;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  abortListener?: () => void;
  cancelled: boolean;
  kind: TrainingCommandKind;
};

export class TrainingCommandClearedError extends Error {
  constructor(command: string) {
    super(`Queued training command cleared when TaskEditor became active: ${command}`);
    this.name = 'TrainingCommandClearedError';
  }
}

/** Creates one encapsulated queue/coordinator pair; app code receives no barrier controls. */
export function createTrainingCommandRuntime<S>(
  readPersistedSnapshot: ReconciliationRead<S>,
  publishRecoveredSnapshot: ReconciliationPublish<S>,
): TrainingCommandRuntime {
  const pending: QueueEntry[] = [];
  const activeContexts = new WeakMap<object, QueueEntry>();
  let running = false;
  let closed = false;
  let fatalState: TrainingFatalState | null = null;
  const fatalListeners = new Set<TrainingFatalListener>();
  let nextCommandId = 1;
  let nextGeneration = 1;
  let activeBarrier: ReconciliationBarrier | null = null;
  let coordinator!: TrainingReconciliationCoordinator<S>;

  const assertActiveContext = (context: CommandContext): void => {
    if (fatalState || !context || !activeContexts.has(context as object)) {
      throw new Error('Task/Training mutation requires the active TrainingCommandQueue context');
    }
  };

  const releaseBarrier = (barrierId: number): void => {
    // This closure is held only by the coordinator instance and is never returned.
    if (!activeBarrier || activeBarrier.id !== barrierId) return;
    activeBarrier = null;
    void pump();
  };

  coordinator = new TrainingReconciliationCoordinator<S>(
    readPersistedSnapshot,
    publishRecoveredSnapshot,
    releaseBarrier,
  );

  const establishBarrier = (entry: QueueEntry, cause: unknown): void => {
    if (activeBarrier) return;
    activeBarrier = Object.freeze({
      id: nextCommandId++,
      command: entry.command,
      commandGeneration: entry.generation,
      cause,
      createdAt: Date.now(),
    });
    // Coordinator owns recovery and catches failures into its diagnostic state.
    coordinator.notify(activeBarrier);
  };

  const pump = async (): Promise<void> => {
    if (running || closed || fatalState || activeBarrier) return;
    running = true;
    try {
      while (!closed && !fatalState && !activeBarrier && pending.length > 0) {
        const entry = pending.shift()!;
        if (entry.signal && entry.abortListener) entry.signal.removeEventListener('abort', entry.abortListener);
        if (entry.cancelled) continue;
        const context = Object.freeze({
          commandId: nextCommandId++,
          generation: entry.generation,
          command: entry.command,
        }) as CommandContext;
        activeContexts.set(context, entry);
        try {
          const result = await entry.execute(context);
          if (fatalState) throw fatalState.reason;
          if (!fatalState && isUnknownOutcome(result)) establishBarrier(entry, result.error);
          entry.resolve(result);
        } catch (error) {
          if (requiresFatalShutdown(error)) enterFatalState(error);
          entry.reject(error);
          if (!fatalState && requiresReconciliation(error)) establishBarrier(entry, error);
        } finally {
          activeContexts.delete(context as object);
          if (!fatalState && entry.unknownPersistence) establishBarrier(entry, entry.unknownPersistence.cause);
        }
      }
    } finally {
      running = false;
      if (!closed && !fatalState && !activeBarrier && pending.length > 0) void pump();
    }
  };

  function enterFatalState(reason: unknown): void {
    if (fatalState) return;
    fatalState = Object.freeze({reason, enteredAt: Date.now()});
    closed = true;
    // Recovery cannot establish safety after an unknown transaction terminal state.
    coordinator.cancelActiveRecovery();
    for (const entry of pending.splice(0)) {
      if (entry.signal && entry.abortListener) entry.signal.removeEventListener('abort', entry.abortListener);
      if (!entry.cancelled) entry.reject(reason);
    }
    for (const listener of [...fatalListeners]) {
      try { listener(fatalState); } catch (error) {
        // An observer must not prevent the runtime from remaining fail-closed.
      }
    }
  }

  const run = <T>(
    command: string,
    execute: (context: CommandContext) => Promise<T> | T,
    signal?: AbortSignal,
    kind: TrainingCommandKind = 'application',
  ): Promise<T> => {
    if (fatalState) return Promise.reject(fatalState.reason);
    if (closed) return Promise.reject(new Error('TrainingCommandQueue is shut down'));
    if (signal?.aborted) return Promise.reject(new Error(`Command cancelled before enqueue: ${command}`));
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        command,
        generation: nextGeneration++,
        execute,
        resolve: value => resolve(value as T),
        reject,
        signal,
        cancelled: false,
        kind,
      };
      if (signal) {
        entry.abortListener = () => {
          if (!pending.includes(entry)) return;
          entry.cancelled = true;
          reject(new Error(`Command cancelled while queued: ${command}`));
          void pump();
        };
        signal.addEventListener('abort', entry.abortListener, {once: true});
      }
      pending.push(entry);
      void pump();
    });
  };

  return {
    run,
    enterFatalState,
    getFatalState: () => fatalState,
    subscribeFatalState(listener) {
      fatalListeners.add(listener);
      if (fatalState) listener(fatalState);
      return () => fatalListeners.delete(listener);
    },
    // A use case can translate an unknown SQLite outcome into a domain result
    // before pump sees it. Retire that context before starting recovery.
    reportUnknownPersistence(context, cause) {
      if (fatalState) return;
      const entry = activeContexts.get(context);
      if (!entry) return;
      activeContexts.delete(context);
      entry.unknownPersistence = {cause};
    },
    clearPendingTrainingCommands: (reason?: unknown) => {
      const queuedTraining = pending.filter(entry => entry.kind === 'training');
      for (const entry of queuedTraining) {
        const index = pending.indexOf(entry);
        if (index < 0) continue;
        pending.splice(index, 1);
        entry.cancelled = true;
        if (entry.signal && entry.abortListener) entry.signal.removeEventListener('abort', entry.abortListener);
        entry.reject(reason ?? new TrainingCommandClearedError(entry.command));
      }
      return queuedTraining.length;
    },
    assertActiveContext,
    isActiveContext: context => Boolean(!fatalState && context && activeContexts.has(context as object)),
    getActiveBarrier: () => activeBarrier,
    getReconciliationDiagnostics: () => coordinator.getDiagnostics(),
    retryPendingReconciliation: () => fatalState ? Promise.reject(fatalState.reason) : coordinator.retryPending(),
    cancelActiveReconciliation: () => { if (!fatalState) coordinator.cancelActiveRecovery(); },
    shutdown: (reason = new Error('TrainingCommandQueue shut down')) => {
      if (closed) return;
      closed = true;
      for (const entry of pending.splice(0)) {
        if (entry.signal && entry.abortListener) entry.signal.removeEventListener('abort', entry.abortListener);
        if (!entry.cancelled) entry.reject(reason);
      }
    },
  };
}

function requiresFatalShutdown(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' &&
    (error as {requiresFatalShutdown?: unknown}).requiresFatalShutdown === true);
}

function requiresReconciliation(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' &&
    (error as {requiresReconciliation?: unknown}).requiresReconciliation === true);
}

function isUnknownOutcome(value: unknown): value is {status: 'unknown'; error: unknown} {
  return Boolean(value && typeof value === 'object' &&
    (value as {status?: unknown}).status === 'unknown');
}
