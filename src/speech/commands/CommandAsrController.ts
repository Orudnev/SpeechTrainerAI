import {AsrEngineId, AsrResultEvent} from '../asr/types';
import {CommandId, defaultCommandRegistry} from './CommandRegistry';
import {CommandMatcher, normalizeAsrText} from './CommandMatcher';

export type CommandAsrState = 'WAITING_WAKE_WORD' | 'RECOGNIZING_COMMAND' | 'EXECUTING_COMMAND' | 'POST_ACTIONS';
export type CommandAsrDependencies = {
  executeCommand: (commandId: CommandId) => Promise<void>;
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
  private readonly matcher = new CommandMatcher(defaultCommandRegistry);
  private readonly timeoutMs: number;

  constructor(private readonly dependencies: CommandAsrDependencies) {
    this.timeoutMs = dependencies.timeoutMs ?? 5000;
  }

  get state(): CommandAsrState { return this.stateValue; }

  start(engineId: AsrEngineId, sessionId: string): void {
    this.clearTimeout();
    this.generation += 1;
    this.engineId = engineId;
    this.sessionId = sessionId;
    this.active = true;
    this.setState('WAITING_WAKE_WORD');
    this.log('started', {engineId, sessionId});
  }

  stop(): void {
    this.generation += 1;
    this.active = false;
    this.clearTimeout();
    this.log('stopped', {engineId: this.engineId, sessionId: this.sessionId});
  }

  handleResult(event: AsrResultEvent): void {
    if (!this.active || event.sessionRole !== 'command' || event.engineId !== this.engineId || event.sessionId !== this.sessionId) {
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
      void this.runCommand(result.commandId, this.generation);
      return;
    }
    if ((result.status === 'wake_word_detected'
      || (result.status === 'no_command' && normalizeAsrText(event.text).includes('слушай')))
      && this.stateValue === 'WAITING_WAKE_WORD') {
      this.setState('RECOGNIZING_COMMAND');
      const generation = this.generation;
      this.log('wake word detected', {engineId: this.engineId, sessionId: this.sessionId});
      this.timeout = setTimeout(() => {
        this.timeout = null;
        if (!this.isCurrent(generation) || this.stateValue !== 'RECOGNIZING_COMMAND') return;
        this.log('command timeout', {engineId: this.engineId, sessionId: this.sessionId});
        void this.runPostActions(generation, TIMEOUT_PROMPT);
      }, this.timeoutMs);
    }
    // Each partial is evaluated from scratch. If wake disappears, it cannot authorize a match.
  }

  private async runCommand(commandId: CommandId, generation: number): Promise<void> {
    if (!this.isCurrent(generation) || this.stateValue === 'EXECUTING_COMMAND' || this.stateValue === 'POST_ACTIONS') return;
    this.setState('EXECUTING_COMMAND');
    this.log('command execution started', {commandId, engineId: this.engineId, sessionId: this.sessionId});
    let failed = false;
    try {
      await this.dependencies.executeCommand(commandId);
      this.log('command execution completed', {commandId});
    } catch (error) {
      failed = true;
      this.log('command execution failed', {commandId, error});
    }
    if (!this.isCurrent(generation)) return;
    await this.runPostActions(generation, failed ? EXECUTION_ERROR_PROMPT : undefined);
  }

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
  private clearTimeout(): void {
    if (this.timeout !== null) clearTimeout(this.timeout);
    this.timeout = null;
  }
  private setState(state: CommandAsrState): void {
    if (this.stateValue === state) return;
    this.stateValue = state;
    this.dependencies.onStateChange?.(state);
    this.log('state changed', {state, engineId: this.engineId, sessionId: this.sessionId});
  }
  private log(message: string, details?: unknown): void { this.dependencies.log?.(`[CommandAsr] ${message}`, details); }
}
