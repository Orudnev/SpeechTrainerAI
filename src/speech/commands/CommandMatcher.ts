import {CommandId, CommandRegistry, WAKE_WORD} from './CommandRegistry';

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

  // [CM_TF_01] [EV_TF_01] [WM_TF_01] Сопоставляет гипотезу только с точными фразами.
  match(text: string): CommandMatchResult {
    const tokens = normalizeAsrText(text);
    if (tokens[0] !== WAKE_WORD) {
      return tokens.includes(WAKE_WORD)
        ? {status: 'no_command'}
        : {status: 'wake_word_missing'};
    }

    for (const command of this.registry.getCommands()) {
      if (command.normalizedPhrases.some(phrase => containsSequence(tokens, phrase))) {
        return {status: 'matched', commandId: command.id};
      }
    }
    // A leading wake word with an incomplete or unknown command still starts the
    // command window. Full commands are returned above before this branch.
    return {status: 'wake_word_detected'};
  }
}
