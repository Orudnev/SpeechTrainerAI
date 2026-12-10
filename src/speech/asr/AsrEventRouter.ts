import {AsrResultEvent} from './types';

/** Routes each accepted ASR result to exactly one role-specific consumer. */
// C02_04: Направляет принятое ASR-событие ровно одному потребителю по sessionRole.
export function routeAsrResultByRole(
  event: AsrResultEvent,
  consumers: {
    training: (event: AsrResultEvent) => void;
    command: (event: AsrResultEvent) => void;
  },
): void {
  if (event.sessionRole === 'training') consumers.training(event);
  else if (event.sessionRole === 'command') consumers.command(event);
}
