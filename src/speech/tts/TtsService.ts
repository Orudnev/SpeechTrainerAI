import { NativeModules, DeviceEventEmitter } from "react-native";

const { RnJavaConnector } = NativeModules;

class TtsServiceImpl {
  private ready = false;
  private waiting: Promise<void> | null = null;
  private activeUtteranceId: string | null = null;
  private completed = new Set<string>();
  private failures = new Map<string, Error>();
  private waiters = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();

  constructor() {
    DeviceEventEmitter.addListener('TtsFinished', evt => {
      console.log('[TTS] Native completion event', evt);
      this.finishWaiter(evt.utteranceId);
    });
    DeviceEventEmitter.addListener('TtsError', evt => {
      console.error('[TTS] Native error event', evt);
      this.failWaiter(evt.utteranceId, new Error('TTS playback failed'));
    });
    DeviceEventEmitter.addListener('TtsStopped', evt => {
      console.log('[TTS] Native stop event', evt);
      this.finishWaiter(evt.utteranceId);
    });
  }

  async waitReady(): Promise<void> {
    if (this.ready) return;

    const nativeReady = await RnJavaConnector.isTtsReady();
    if (nativeReady) {
      this.ready = true;
      return;
    }

    if (this.waiting) return this.waiting;

    this.waiting = new Promise((resolve) => {
      const sub = DeviceEventEmitter.addListener("TtsReady", () => {
        this.ready = true;
        this.waiting = null;
        sub.remove();
        resolve();
      });
    });

    return this.waiting;
  }

  // [CM_TJ_01] [TT_TJ_01] Связывает вызов native TTS с идентификатором utterance.
  async speak(text: string): Promise<string> {
    await this.waitReady();
    console.log('[TTS] Calling native speak', { text });
    try {
      const utteranceId = await RnJavaConnector.speak(text);
      this.activeUtteranceId = utteranceId;
      console.log('[TTS] Native speak returned', { text, utteranceId });
      return utteranceId;
    } catch (err) {
      console.error('[TTS] Native speak rejected', { text, err });
      throw err;
    }
  }

  // [CM_TJ_01] [TT_TJ_01] Ожидает native callback завершения или ошибки utterance.
  waitFinish(utteranceId: string) {
    console.log('[TTS] Waiting for completion event', { utteranceId });
    const failure = this.failures.get(utteranceId);
    if (failure) {
      this.failures.delete(utteranceId);
      return Promise.reject(failure);
    }
    if (this.completed.delete(utteranceId)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => this.waiters.set(utteranceId, { resolve, reject }));
  }

  async stop(): Promise<void> {
    const activeId = this.activeUtteranceId;
    await RnJavaConnector.stopTts();
    if (activeId) this.finishWaiter(activeId);
    for (const id of Array.from(this.waiters.keys())) this.finishWaiter(id);
  }

  private finishWaiter(utteranceId?: string) {
    if (!utteranceId) return;
    this.rememberCompleted(utteranceId);
    this.failures.delete(utteranceId);
    if (this.activeUtteranceId === utteranceId) this.activeUtteranceId = null;
    const waiter = this.waiters.get(utteranceId);
    if (waiter) {
      this.waiters.delete(utteranceId);
      this.completed.delete(utteranceId);
      waiter.resolve();
    }
  }

  private failWaiter(utteranceId: string, error: Error) {
    if (this.activeUtteranceId === utteranceId) this.activeUtteranceId = null;
    const waiter = this.waiters.get(utteranceId);
    if (waiter) {
      this.waiters.delete(utteranceId);
      waiter.reject(error);
    } else this.failures.set(utteranceId, error);
  }

  private rememberCompleted(utteranceId: string) {
    this.completed.add(utteranceId);
    while (this.completed.size > 32) {
      const oldest = this.completed.values().next().value;
      if (oldest === undefined) break;
      this.completed.delete(oldest);
    }
  }
}

export const TtsService = new TtsServiceImpl();
