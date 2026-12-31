import {describe, expect, test} from '@jest/globals';
import {CommandRegistry, defaultCommandRegistry, WAKE_WORD} from '../src/speech/commands/CommandRegistry';
import {CommandMatcher} from '../src/speech/commands/CommandMatcher';

describe('CommandRegistry and CommandMatcher', () => {
  const matcher = new CommandMatcher(defaultCommandRegistry);

  test.each([
    ['эхо повтор', 'repeat_last_word'],
    ['эхо дальше', 'next_word'],
    ['эхо назад', 'previous_word'],
    ['эхо пауза', 'pause'],
    ['эхо слово', 'suggest_current_word'],
  ])('matches %s', (text, commandId) => {
    expect(matcher.match(text)).toEqual({status: 'matched', commandId});
  });

  test.each([
    ['повтори последнее слово', 'wake_word_missing'],
    ['эхо повтори последнее', 'wake_word_detected'],
    ['повтори последнее слово эхо', 'no_command'],
    ['эхо пожалуйста дальше', 'wake_word_detected'],
    ['пожалуйста эхо повтор', 'no_command'],
  ])('rejects %s', (text, status) => expect(matcher.match(text).status).toBe(status));

  test('matches a contiguous full phrase with trailing noise and normalizes case/punctuation', () => {
    expect(matcher.match('ЭХО, ПОВТОР!!! ну')).toEqual({status: 'matched', commandId: 'repeat_last_word'});
  });

  test('distinguishes the wake word alone', () => {
    expect(matcher.match('Эхо!')).toEqual({status: 'wake_word_detected'});
  });

  test.each(['эхо пожалуйста', 'эхо повтори', 'эхо неизвестная фраза'])('recognizes a leading wake word in an incomplete hypothesis: %s', text => {
    expect(matcher.match(text)).toEqual({status: 'wake_word_detected'});
  });

  test.each(['повтори последнее слово эхо', 'пожалуйста эхо', 'ну эхо пауза'])('rejects a wake word outside the hypothesis start: %s', text => {
    expect(matcher.match(text).status).toBe('no_command');
  });

  test('exposes phrases and commands by id and rejects prefix collisions', () => {
    expect(defaultCommandRegistry.getById('pause')?.phrases).toEqual(['эхо пауза']);
    expect(defaultCommandRegistry.getGrammarPhrases()).toHaveLength(5);
    expect(() => new CommandRegistry([
      {id: 'pause', phrases: ['эхо пауза']},
      {id: 'next_word', phrases: ['эхо пауза потом']},
    ])).toThrow(/prefix collision/);
  });

  test('all registered phrases start with the configured wake word', () => {
    expect(defaultCommandRegistry.getCommands().flatMap(command => command.phrases)
      .every(phrase => phrase.toLocaleLowerCase('ru-RU').startsWith(WAKE_WORD))).toBe(true);
  });
});
