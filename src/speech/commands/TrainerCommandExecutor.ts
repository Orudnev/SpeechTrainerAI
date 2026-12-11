import {CommandId} from './CommandRegistry';
import {AsrEngineId} from '../asr/types';
import {speakAndListen} from '../flow/speechOrchestrator';

export type TrainerCommandActions = {
  repeatLastWord: () => Promise<void>;
  nextWord: () => Promise<void>;
};

export function createTrainerCommandActions(dependencies: {
  getCurrentQuestion: () => string;
  getTrainingEngineId: () => AsrEngineId;
  isTrainerActive: () => boolean;
  handleNextPhrase: (isCancelled: () => boolean) => Promise<void>;
}): TrainerCommandActions {
  return {
    // [CM_TH_01] Повторяет текущий вопрос через общий Training speech flow.
    repeatLastWord: async () => {
      if (!dependencies.isTrainerActive()) return;
      await speakAndListen(
        dependencies.getCurrentQuestion(),
        dependencies.getTrainingEngineId(),
        () => !dependencies.isTrainerActive(),
      );
    },
    nextWord: () => {
      if (!dependencies.isTrainerActive()) return Promise.resolve();
      return dependencies.handleNextPhrase(() => !dependencies.isTrainerActive());
    },
  };
}

/** Dispatches only trainer commands with implemented handlers. */
// [CM_TH_02] Диспетчеризует только команды с реализованными trainer handlers.
export async function executeTrainerCommand(
  commandId: CommandId,
  actions: TrainerCommandActions,
): Promise<void> {
  switch (commandId) {
    case 'repeat_last_word':
      await actions.repeatLastWord();
      return;
    case 'next_word':
      await actions.nextWord();
      return;
    case 'previous_word':
    case 'pause':
      return;
  }
}
