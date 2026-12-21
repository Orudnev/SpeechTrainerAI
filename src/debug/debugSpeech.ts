import {DeviceEventEmitter} from 'react-native';
import {AsrService, type AsrSessionIdentity} from '../speech/asr/AsrService';
import type {SessionRole} from '../speech/asr/types';

type CommandSessionControls = {
  activate: () => Promise<void>;
  deactivate: () => Promise<void>;
  getActiveSession: () => AsrSessionIdentity | null;
};

let controls: CommandSessionControls | null = null;
let generation = 0;

export function registerDebugCommandSessionControls(owner: CommandSessionControls) {
  controls = owner;
  generation++;
  return () => {
    if (controls === owner) {
      controls = null;
      generation++;
    }
  };
}

function readySession() {
  const session = controls?.getActiveSession();
  return session?.sessionRole === 'command'
    && AsrService.isActiveSession(session.engineId, session.sessionId, 'command') ? session : null;
}

export async function startCommandSession() {
  if (!controls) {
    console.warn('Cannot start command session: trainer is not active');
    return null;
  }
  const current = generation;
  await controls.activate();
  if (current !== generation) return null;
  const session = readySession();
  if (!session) console.warn('Command session did not become active');
  return session;
}

export async function stopCommandSession() {
  generation++;
  await controls?.deactivate();
}

export async function fireSpeechResultEvent(recognizedText: string, sessionRole: SessionRole = 'training') {
  // Native registration precedes controller readiness. Join the manager's pending activation.
  let session = sessionRole === 'command' ? readySession() : AsrService.getActiveSessionIdentity(sessionRole);
  if (!session && sessionRole === 'command') {
    session = await startCommandSession();
    if (!session || session !== readySession()) return;
  }
  if (!session) {
    console.warn(`Cannot fire synthetic SpeechResult: no active ${sessionRole} session`);
    return;
  }
  DeviceEventEmitter.emit('SpeechResult', JSON.stringify({
    ...session, type: 'partial', text: recognizedText, isError: false,
  }));
}
