import {NativeModules} from 'react-native';

type SoundEffectsNativeModule = {
  waitUntilReady(): Promise<void>;
  play(uid: string): Promise<number>;
};

const nativeModule = NativeModules.SoundEffects as SoundEffectsNativeModule | undefined;

/** Android sound effects. play() resolves when SoundPool accepts the playback request (not on completion). */
class SoundEffectsServiceImpl {
  private readonly ready: Promise<void>;

  constructor(private readonly native: SoundEffectsNativeModule | undefined) {
    this.ready = native
      ? Promise.resolve(native.waitUntilReady())
      : Promise.reject(new Error('SoundEffects native module is unavailable on this platform'));
    // Keep an early initialization rejection from becoming unhandled; callers still receive it from ready.
    void this.ready.catch(() => undefined);
  }

  async waitUntilReady(): Promise<void> {
    await this.ready;
  }

  async play(uid: string, isCancelled: () => boolean = () => false): Promise<void> {
    if (isCancelled()) return;
    await this.ready;
    if (isCancelled()) return;
    if (!this.native) throw new Error('SoundEffects native module is unavailable on this platform');
    await this.native.play(uid);
  }
}

/** Creates a service around one native module; exported to keep readiness and playback errors independently testable. */
export function createSoundEffectsService(native: SoundEffectsNativeModule | undefined): SoundEffectsServiceImpl {
  return new SoundEffectsServiceImpl(native);
}

export const SoundEffectsService = createSoundEffectsService(nativeModule);
