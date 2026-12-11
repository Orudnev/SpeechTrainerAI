import {NativeModules} from 'react-native';

type SoundEffectsNativeModule = {
  waitUntilReady(): Promise<void>;
  play(uid: string): Promise<number>;
};

const nativeModule = NativeModules.SoundEffects as SoundEffectsNativeModule | undefined;

/** Android sound effects. play() resolves when SoundPool accepts the playback request (not on completion). */
class SoundEffectsServiceImpl {
  private readonly ready: Promise<void>;

  constructor() {
    this.ready = nativeModule
      ? Promise.resolve(nativeModule.waitUntilReady())
      : Promise.reject(new Error('SoundEffects native module is unavailable on this platform'));
    // Keep an early initialization rejection from becoming unhandled; callers still receive it from ready.
    void this.ready.catch(() => undefined);
  }

  async waitUntilReady(): Promise<void> {
    await this.ready;
  }

  async play(uid: string): Promise<void> {
    await this.ready;
    if (!nativeModule) throw new Error('SoundEffects native module is unavailable on this platform');
    await nativeModule.play(uid);
  }
}

export const SoundEffectsService = new SoundEffectsServiceImpl();
