import {routeAsrResultByRole} from '../src/speech/asr/AsrEventRouter';
import {AsrResultEvent} from '../src/speech/asr/types';

const makeEvent = (sessionRole: 'training' | 'command'): AsrResultEvent => ({
  engineId: 'vosk-ru',
  sessionId: `${sessionRole}-1`,
  sessionRole,
  type: 'partial',
  text: 'слушай пауза',
});

test('routes each role to only its own consumer', () => {
  const training = jest.fn();
  const command = jest.fn();

  routeAsrResultByRole(makeEvent('training'), {training, command});
  routeAsrResultByRole(makeEvent('command'), {training, command});

  expect(training).toHaveBeenCalledTimes(1);
  expect(training).toHaveBeenCalledWith(makeEvent('training'));
  expect(command).toHaveBeenCalledTimes(1);
  expect(command).toHaveBeenCalledWith(makeEvent('command'));
});
