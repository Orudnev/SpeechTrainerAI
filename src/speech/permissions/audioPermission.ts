import { NativeModules } from 'react-native';

const { RnJavaConnector } = NativeModules;

export async function ensureAudioPermission(): Promise<boolean> {
  // requestAudioPermission preserves the RECORD_AUDIO result while optionally
  // requesting BLUETOOTH_CONNECT on Android 12+. A Bluetooth denial is non-fatal.
  const granted = await RnJavaConnector.requestAudioPermission();
  return granted === true;
}
