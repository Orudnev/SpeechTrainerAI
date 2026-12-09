import {CommandRegistry, defaultCommandRegistry} from '../src/speech/commands/CommandRegistry';
import {CommandMatcher} from '../src/speech/commands/CommandMatcher';

describe('CommandRegistry and CommandMatcher', () => {
  const matcher = new CommandMatcher(defaultCommandRegistry);

  test.each([
    ['слушай повтори последнее слово', 'repeat_last_word'],
    ['слушай следующее слово', 'next_word'],
    ['слушай предыдущее слово', 'previous_word'],
    ['слушай пауза', 'pause'],
    ['слушай пожалуйста повтори последнее слово', 'repeat_last_word'],
  ])('matches %s', (text, commandId) => {
    expect(matcher.match(text)).toEqual({status: 'matched', commandId});
  });

  test.each([
    ['повтори последнее слово', 'wake_word_missing'],
    ['слушай повтори последнее', 'no_command'],
    ['повтори последнее слово слушай', 'no_command'],
    ['слушай пожалуйста следующее слово', 'no_command'],
    ['пожалуйста слушай повтори последнее слово', 'no_command'],
  ])('rejects %s', (text, status) => expect(matcher.match(text).status).toBe(status));

  test('matches a contiguous full phrase with trailing noise and normalizes case/punctuation', () => {
    expect(matcher.match('СЛУШАЙ, ПОВТОРИ последнее слово!!! ну')).toEqual({status: 'matched', commandId: 'repeat_last_word'});
  });

  test('distinguishes the wake word alone', () => {
    expect(matcher.match('Слушай!')).toEqual({status: 'wake_word_detected'});
  });

  test('exposes phrases and commands by id and rejects prefix collisions', () => {
    expect(defaultCommandRegistry.getById('pause')?.phrases).toEqual(['слушай пауза']);
    expect(defaultCommandRegistry.getGrammarPhrases()).toHaveLength(5);
    expect(() => new CommandRegistry([
      {id: 'pause', phrases: ['слушай пауза']},
      {id: 'next_word', phrases: ['слушай пауза потом']},
    ])).toThrow(/prefix collision/);
  });
});
