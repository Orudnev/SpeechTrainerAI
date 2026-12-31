import {AsrEngineId, AsrResultEvent} from '../asr/types';
import {CommandId, defaultCommandRegistry} from './CommandRegistry';
import {CommandMatcher} from './CommandMatcher';
import {CommandExecutor} from './CommandExecutor';

export type CommandAsrState = 'WAITING_WAKE_WORD' | 'RECOGNIZING_COMMAND' | 'EXECUTING_COMMAND' | 'POST_ACTIONS';
export type CommandAsrDependencies = {
  executor?: CommandExecutor;
  onPartialCommandAccepted?: () => void;
  /** @deprecated Compatibility for isolated legacy controller tests; production injects CommandExecutor. */
  executeCommand?: (commandId: CommandId) => Promise<void>;
  speakAndWait: (text: string) => Promise<void>;
  timeoutMs?: number;
  log?: (message: string, details?: unknown) => void;
  onStateChange?: (state: CommandAsrState) => void;
};

const TIMEOUT_PROMPT = 'Я слушаю. Какую команду выполнить?';
const EXECUTION_ERROR_PROMPT = 'Не удалось выполнить команду';

/** Handles one explicitly started command ASR session. It never owns the recognizer or microphone. */
export class CommandAsrController {
  private stateValue: CommandAsrState = 'WAITING_WAKE_WORD';
  private engineId: AsrEngineId | null = null;
  private sessionId: string | null = null;
  private active = false;
  private generation = 0;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private timeoutDeadline: number | null = null;
  private suspended = false;
  private remainingTimeoutMs: number | null = null;
  private readonly matcher = new CommandMatcher(defaultCommandRegistry);
  private readonly timeoutMs: number;

  constructor(private readonly dependencies: CommandAsrDependencies) {
    this.timeoutMs = dependencies.timeoutMs ?? 5000;
  }

  get state(): CommandAsrState { return this.stateValue; }

  // [CM_TE_01] [CS_TE_01] Запускает controller для identity и сбрасывает состояние цикла.
  start(engineId: AsrEngineId, sessionId: string): void {
    this.clearTimeout();
    this.suspended = false;
    this.remainingTimeoutMs = null;
    this.generation += 1;
    this.engineId = engineId;
    this.sessionId = sessionId;
    this.active = true;
    this.setState('WAITING_WAKE_WORD');
    this.log('started', {engineId, sessionId});
  }

  // [CM_TE_01] Завершает жизненный цикл controller и инвалидирует его отложенные действия.
  stop(): void {
    this.generation += 1;
    this.active = false;
    this.clearTimeout();
    this.suspended = false;
    this.remainingTimeoutMs = null;
    this.log('stopped', {engineId: this.engineId, sessionId: this.sessionId});
  }

  /** Temporarily blocks result handling and freezes the wake-word timeout. */
  // [CM_TE_04] Замораживает окно ожидания во время TTS.
  suspend(): void {
    if (this.suspended) return;
    this.suspended = true;
    if (this.timeout !== null) {
      this.remainingTimeoutMs = Math.max(0, (this.timeoutDeadline ?? Date.now()) - Date.now());
      this.clearTimeout();
    }
  }

  /** Resumes result handling and the remaining command timeout after a pause. */
  // [CM_TE_04] Возобновляет обработку и остаток таймера после TTS.
  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    if (this.active && this.stateValue === 'RECOGNIZING_COMMAND' && this.timeout === null) {
      this.armTimeout(this.remainingTimeoutMs ?? this.timeoutMs, this.generation);
      this.remainingTimeoutMs = null;
    }
  }

  // [CM_TE_02] [EV_TE_01] [WM_TE_01] Проверяет event и оценивает текущую гипотезу.
  handleResult(event: AsrResultEvent): void {
    if (!this.active || this.suspended || event.sessionRole !== 'command' || event.engineId !== this.engineId || event.sessionId !== this.sessionId) {
      this.log('ignored event: inactive or session mismatch', {engineId: event.engineId, sessionId: event.sessionId, sessionRole: event.sessionRole});
      return;
    }
    if (this.stateValue === 'EXECUTING_COMMAND' || this.stateValue === 'POST_ACTIONS') {
      this.log('ignored event: controller busy', {state: this.stateValue, text: event.text});
      return;
    }
    this.log('ASR result', {engineId: this.engineId, sessionId: this.sessionId, type: event.type, text: event.text});
    if (event.isError) {
      this.log('ASR error', event.errorCode);
      return;
    }

    const result = this.matcher.match(event.text);
    if (result.status === 'matched') {
      this.clearTimeout();
      // Vosk normally clears its partial hypothesis at the final result.
      // Acting early can interrupt that utterance before a final arrives.
      if (event.type === 'partial') this.dependencies.onPartialCommandAccepted?.();
      void this.runCommand(result.commandId, this.generation);
      return;
    }
    if (result.status === 'wake_word_detected' && this.stateValue === 'WAITING_WAKE_WORD') {
      this.setState('RECOGNIZING_COMMAND');
      const generation = this.generation;
      this.log('wake word detected', {engineId: this.engineId, sessionId: this.sessionId});
      this.armTimeout(this.timeoutMs, generation);
    }
    // Each partial is evaluated from scratch. If wake disappears, it cannot authorize a match.
  }

  // [CM_TE_03] [WM_TE_02] Запускает ровно одно совпавшее действие.
  private async runCommand(commandId: CommandId, generation: number): Promise<void> {
    if (!this.isCurrent(generation) || this.stateValue === 'EXECUTING_COMMAND' || this.stateValue === 'POST_ACTIONS') return;
    this.setState('EXECUTING_COMMAND');
    this.log('command execution started', {commandId, engineId: this.engineId, sessionId: this.sessionId});
    let failed = false;
    try {
      const result = this.dependencies.executor
        ? await this.dependencies.executor.execute(commandId, () => !this.isCurrent(generation))
        : this.dependencies.executeCommand
          ? (await this.dependencies.executeCommand(commandId), {status: 'success' as const})
          : {status: 'not_implemented' as const};
      if (result.status === 'not_implemented') console.info('[CommandAsr] No handler configured for command', commandId);
      if (result.status === 'failed') {
        failed = true;
        this.log('command execution failed', {commandId, result});
      } else {
        this.log('command execution completed', {commandId, status: result.status});
      }
    } catch (error) {
      failed = true;
      this.log('command execution failed', {commandId, error});
    }
    if (!this.isCurrent(generation)) return;
    await this.runPostActions(generation, failed ? EXECUTION_ERROR_PROMPT : undefined);
  }

  // [CM_TE_05] [WM_TE_04] [TT_TE_01] Озвучивает обязательный prompt и возвращает цикл к ожиданию.
  private async runPostActions(generation: number, prompt?: string): Promise<void> {
    if (!this.isCurrent(generation)) return;
    this.setState('POST_ACTIONS');
    if (prompt) {
      try {
        this.log('TTS started', {prompt, engineId: this.engineId, sessionId: this.sessionId});
        await this.dependencies.speakAndWait(prompt);
        this.log('TTS completed', {prompt});
      } catch (error) {
        this.log('TTS failed', {prompt, error});
      }
    }
    if (this.isCurrent(generation)) this.setState('WAITING_WAKE_WORD');
  }

  private isCurrent(generation: number): boolean { return this.active && this.generation === generation; }
  // [CM_TE_04] [WM_TE_03] Запускает ограниченное по времени окно ожидания команды.
  private armTimeout(delayMs: number, generation: number): void {
    this.clearTimeout();
    this.timeoutDeadline = Date.now() + delayMs;
    this.timeout = setTimeout(() => {
      this.timeout = null;
      this.timeoutDeadline = null;
      if (!this.isCurrent(generation) || this.suspended || this.stateValue !== 'RECOGNIZING_COMMAND') return;
      this.log('command timeout', {engineId: this.engineId, sessionId: this.sessionId});
      void this.runPostActions(generation, TIMEOUT_PROMPT);
    }, delayMs);
  }
  private clearTimeout(): void {
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = null;
    this.timeoutDeadline = null;
  }
  // [WM_TE_05] Обновляет текущее состояние controller.
  // [CM_TE_01] Централизует переходы между состояниями controller.
  private setState(state: CommandAsrState): void {
    if (this.stateValue === state) return;
    this.stateValue = state;
    this.dependencies.onStateChange?.(state);
    this.log('state changed', {state, engineId: this.engineId, sessionId: this.sessionId});
  }
  private log(message: string, details?: unknown): void { this.dependencies.log?.(`[CommandAsr] ${message}`, details); }
}
