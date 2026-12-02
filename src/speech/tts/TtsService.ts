import { NativeModules, DeviceEventEmitter } from "react-native";

const { RnJavaConnector } = NativeModules;

class TtsServiceImpl {
  private ready = false;
  private waiting: Promise<void> | null = null;

  constructor() {
    DeviceEventEmitter.addListener('TtsFinished', evt => {
      console.log('[TTS] Native completion event', evt);
    });
    DeviceEventEmitter.addListener('TtsError', evt => {
      console.error('[TTS] Native error event', evt);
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

  async speak(text: string): Promise<string> {
    await this.waitReady();
    console.log('[TTS] Calling native speak', { text });
    try {
      const utteranceId = await RnJavaConnector.speak(text);
      console.log('[TTS] Native speak returned', { text, utteranceId });
      return utteranceId;
    } catch (err) {
      console.error('[TTS] Native speak rejected', { text, err });
      throw err;
    }
  }

  waitFinish(utteranceId: string) {
    console.log('[TTS] Waiting for completion event', { utteranceId });
    return new Promise<void>((resolve) => {
      const sub = DeviceEventEmitter.addListener("TtsFinished", (evt) => {
        if (evt.utteranceId !== utteranceId) {
          console.log('[TTS] Ignoring completion for another utterance', {
            waitingFor: utteranceId,
            received: evt.utteranceId,
          });
          return;
        }
        sub.remove();
        console.log('[TTS] Matched completion event', { utteranceId });
        resolve();
      });
    });
  }
}

export const TtsService = new TtsServiceImpl();
