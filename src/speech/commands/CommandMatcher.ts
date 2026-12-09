import {COMMAND_WAKE_WORD, CommandId, CommandRegistry} from './CommandRegistry';

export type CommandMatchResult =
  | {status: 'wake_word_detected'; commandId?: never}
  | {status: 'matched'; commandId: CommandId}
  | {status: 'wake_word_missing'}
  | {status: 'no_command'};

export function normalizeAsrText(text: string): string[] {
  return text.toLocaleLowerCase('ru-RU').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/u).filter(Boolean);
}

function containsSequence(hypothesis: readonly string[], phrase: readonly string[]): boolean {
  // The hypothesis may continue after the phrase, but it must begin at the wake word.
  // This prevents leading filler (including "пожалуйста") from authorizing a command.
  return phrase.every((token, index) => hypothesis[index] === token);
}

/** Exact, contiguous matching against the current complete ASR hypothesis. */
export class CommandMatcher {
  constructor(private readonly registry: CommandRegistry) {}

  match(text: string): CommandMatchResult {
    const tokens = normalizeAsrText(text);
    const wakeWordDetected = tokens.includes(COMMAND_WAKE_WORD);
    if (!wakeWordDetected) return {status: 'wake_word_missing'};

    for (const command of this.registry.getCommands()) {
      if (command.normalizedPhrases.some(phrase => containsSequence(tokens, phrase))) {
        return {status: 'matched', commandId: command.id};
      }
    }
    return tokens.length === 1 && tokens[0] === COMMAND_WAKE_WORD
      ? {status: 'wake_word_detected'}
      : {status: 'no_command'};
  }
}
