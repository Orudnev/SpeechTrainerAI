export const COMMAND_IDS = [
  'repeat_last_word',
  'suggest_current_word',
  'next_word',
  'previous_word',
  'pause',
] as const;

export type CommandId = typeof COMMAND_IDS[number];
export const WAKE_WORD = 'эхо';

export type CommandExecutionContext = {
  actions: import('../actions/TrainerActions').TrainerActions;
  commandId: CommandId;
  isCancelled: () => boolean;
};
export type CommandDefinition = Readonly<{
  id: CommandId;
  phrases: readonly string[];
  runHandler?: (context: CommandExecutionContext) => Promise<void>;
  onSuccess?: (context: CommandExecutionContext) => Promise<void>;
  onError?: (context: CommandExecutionContext, error: unknown) => Promise<void>;
}>;

export type RegisteredCommand = CommandDefinition & Readonly<{
  normalizedPhrases: readonly (readonly string[])[];
}>;

function normalizePhrase(text: string): string[] {
  return text.toLocaleLowerCase('ru-RU').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/u).filter(Boolean);
}

// [CM_TG_01] [WM_TG_01] Хранит варианты фраз и валидирует их при создании реестра.
export class CommandRegistry {
  private readonly commands: readonly RegisteredCommand[];
  private readonly byId: ReadonlyMap<CommandId, RegisteredCommand>;

  constructor(definitions: readonly CommandDefinition[]) {
    const ids = new Set<CommandId>();
    const entries: RegisteredCommand[] = definitions.map(definition => {
      if (ids.has(definition.id)) throw new Error(`Duplicate command id: ${definition.id}`);
      ids.add(definition.id);
      if (definition.phrases.length === 0) throw new Error(`Command has no phrases: ${definition.id}`);
      const normalizedPhrases = definition.phrases.map(phrase => normalizePhrase(phrase));
      if (normalizedPhrases.some(tokens => tokens.length === 0 || tokens[0] !== WAKE_WORD)) {
        throw new Error(`Every command phrase must start with wake word "${WAKE_WORD}": ${definition.id}`);
      }
      return Object.freeze({
        id: definition.id,
        phrases: Object.freeze([...definition.phrases]),
        runHandler: definition.runHandler,
        onSuccess: definition.onSuccess,
        onError: definition.onError,
        normalizedPhrases: Object.freeze(normalizedPhrases.map(tokens => Object.freeze(tokens))),
      });
    });

    const allPhrases = entries.flatMap(command => command.normalizedPhrases.map(tokens => ({id: command.id, tokens})));
    for (let i = 0; i < allPhrases.length; i += 1) {
      for (let j = i + 1; j < allPhrases.length; j += 1) {
        const left = allPhrases[i].tokens;
        const right = allPhrases[j].tokens;
        const prefixLength = Math.min(left.length, right.length);
        if (left.slice(0, prefixLength).every((token, index) => token === right[index])) {
          throw new Error(`Command phrase prefix collision: ${allPhrases[i].id} / ${allPhrases[j].id}`);
        }
      }
    }

    this.commands = Object.freeze(entries);
    this.byId = new Map(entries.map(command => [command.id, command]));
  }

  getCommands(): readonly RegisteredCommand[] { return this.commands; }
  getById(id: CommandId): RegisteredCommand | undefined { return this.byId.get(id); }
  getGrammarPhrases(): string[] { return this.commands.flatMap(command => [...command.phrases]); }
}

export const defaultCommandRegistry = new CommandRegistry([
  {id: 'repeat_last_word', phrases: [`${WAKE_WORD} повтор`], 
          runHandler: async ({actions, isCancelled}) => actions.repeatLastWord(isCancelled)},
  {id: 'suggest_current_word', phrases: [`${WAKE_WORD} слово`,`${WAKE_WORD} слова`],
          runHandler: ({actions, isCancelled}) => actions.suggestCurrentWord(isCancelled)},
  {id: 'next_word', phrases: [`${WAKE_WORD} дальше`],
          runHandler: async ({actions, isCancelled}) => actions.nextPhrase(isCancelled)},
  {id: 'previous_word', phrases: [`${WAKE_WORD} назад`],
          runHandler: ({actions, isCancelled}) => actions.previousPhrase(isCancelled)},
  {id: 'pause', phrases: [`${WAKE_WORD} пауза`]},
]);
