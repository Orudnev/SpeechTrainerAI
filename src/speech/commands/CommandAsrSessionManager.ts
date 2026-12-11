import {AsrService, AsrServiceImpl, AsrSessionIdentity} from '../asr/AsrService';
import {AsrResultEvent} from '../asr/types';
import {CommandAsrController} from './CommandAsrController';
import {CommandId} from './CommandRegistry';
import {TtsCoordinator} from '../tts/TtsCoordinator';

/** Owns one command session without changing the training role. */
export class CommandAsrSessionManager {
  private generation = 0;
  private desired = false;
  private starting: Promise<void> | null = null;
  private startingGeneration = -1;
  private current: {identity: AsrSessionIdentity; controller: CommandAsrController; unregisterTts: () => void} | null = null;

  constructor(
    private readonly asr: AsrServiceImpl = AsrService,
    private readonly tts: Pick<typeof TtsCoordinator, 'speakAndWait' | 'registerPauseParticipant'> = TtsCoordinator,
    private readonly reportError: (error: unknown) => void = error => {
      console.warn('[CommandAsr] Session lifecycle failed', error);
    },
    private readonly executeCommand: (commandId: CommandId) => Promise<void> = async commandId => {
      console.info('[CommandAsr] No handler configured for command', commandId);
    },
  ) {}

  // [CM_TD_01] [CS_TD_01] Сериализует запуск и создаёт принадлежащую manager сессию.
  async activate(): Promise<void> {
    this.desired = true;
    if (this.current) return;
    if (this.starting) {
      const pending = this.starting;
      const pendingGeneration = this.startingGeneration;
      await pending;
      if (this.desired && !this.current && pendingGeneration !== this.generation) await this.activate();
      return;
    }

    const generation = ++this.generation;
    this.startingGeneration = generation;
    const pending = this.createSession(generation);
    this.starting = pending;
    try {
      await pending;
    } finally {
      if (this.starting === pending) this.starting = null;
    }
  }

  // [CM_TD_04] [CS_TD_03] Инвалидирует generation и останавливает точную сессию.
  async deactivate(): Promise<void> {
    this.desired = false;
    this.generation += 1;
    const current = this.current;
    this.current = null;
    if (current) {
      current.controller.stop();
      current.unregisterTts();
      await this.stopExact(current.identity);
    }
    const pending = this.starting;
    if (pending) {
      // Invalidate AsrService.startSession even when it has not returned an ID yet.
      try { await this.asr.stopSession('command'); }
      catch (error) { this.reportError(error); }
      await pending;
    }
  }

  // [CM_TD_02] [EV_TD_01] Проверяет role/engineId/sessionId до передачи controller.
  handleResult(event: AsrResultEvent): void {
    const current = this.current;
    if (!current || event.sessionRole !== 'command'
        || event.engineId !== current.identity.engineId
        || event.sessionId !== current.identity.sessionId) return;
    current.controller.handleResult(event);
  }

  get activeSession(): AsrSessionIdentity | null {
    return this.current?.identity ?? null;
  }

  // [CS_TD_02] Создаёт controller, сохраняет identity и связывает pause participant.
  private async createSession(generation: number): Promise<void> {
    let identity: AsrSessionIdentity | null;
    try {
      identity = await this.asr.startSession({engineId: 'vosk-ru', sessionRole: 'command'});
    } catch (error) {
      if (this.desired && generation === this.generation) this.reportError(error);
      return;
    }
    if (!identity) return;
    if (!this.desired || generation !== this.generation) {
      await this.stopExact(identity);
      return;
    }

    const controller = new CommandAsrController({
      executeCommand: commandId => this.executeCommand(commandId),
      speakAndWait: text => this.tts.speakAndWait(text),
      log: (message, details) => console.log(message, details),
    });
    controller.start(identity.engineId, identity.sessionId);
    let unregisterTts = () => {};
    // [CM_TD_03] [TT_TD_01] Координирует suspend/resume controller с native session.
    unregisterTts = this.tts.registerPauseParticipant({
      pause: async () => {
        if (this.current?.identity !== identity) return;
        controller.suspend();
        try {
          await this.asr.pauseSession(identity!.engineId, identity!.sessionId, 'command');
        } catch (error) {
          controller.stop();
          if (this.current?.identity === identity) this.current = null;
          unregisterTts();
          await this.stopExact(identity!);
          this.reportError(error);
        }
      },
      resume: async () => {
        if (this.current?.identity !== identity) return;
        try {
          await this.asr.resumeSession(identity!.engineId, identity!.sessionId, 'command');
        } catch (error) {
          controller.stop();
          if (this.current?.identity === identity) this.current = null;
          unregisterTts();
          await this.stopExact(identity!);
          this.reportError(error);
          return;
        }
        controller.resume();
      },
    });
    if (!this.desired || generation !== this.generation) {
      controller.stop();
      unregisterTts();
      await this.stopExact(identity);
      return;
    }
    this.current = {identity, controller, unregisterTts};
  }

  private async stopExact(identity: AsrSessionIdentity): Promise<void> {
    try {
      await this.asr.stopSession(identity.engineId, identity.sessionId, 'command');
    } catch (error) {
      this.reportError(error);
    }
  }
}
