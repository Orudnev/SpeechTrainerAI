import type {AsrSessionIdentity} from './asr/AsrService';

export type TrainerDiag = {
  componentInstanceId: number;
  trainerLoopRunId: number | null;
  source?: string;
};

export function trainerLog(context: TrainerDiag | undefined, event: string, fields?: object) {
  const component = context?.componentInstanceId ?? null;
  const run = context?.trainerLoopRunId ?? null;
  console.log(`[TrainerDiag] component=${component} event=${event} run=${run}`,
    context?.source ? {source: context.source, ...fields} : fields ?? {});
}

export function sessionFields(session: AsrSessionIdentity | null) {
  if (!session) return {session: null};
  const {engineId, sessionId, sessionRole} = session;
  return {session: {engineId, sessionId, sessionRole}};
}

// Native error messages may contain credentials.
export function errorFields(error: unknown) {
  return {errorType: error instanceof TypeError ? 'TypeError' :
    error instanceof Error ? 'Error' : typeof error};
}
