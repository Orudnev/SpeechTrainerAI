import {TrainerActions} from '../actions/TrainerActions';
import {CommandExecutionContext, CommandId, CommandRegistry, defaultCommandRegistry} from './CommandRegistry';

export type CommandExecutionResult =
  | {status: 'success'}
  | {status: 'failed'; stage: 'runHandler' | 'onSuccess' | 'onError'; error: unknown; handlerError?: unknown}
  | {status: 'cancelled'}
  | {status: 'not_implemented'};

export class CommandExecutor {
  constructor(
    private readonly actions: TrainerActions,
    private readonly registry: CommandRegistry = defaultCommandRegistry,
  ) {}

  async execute(commandId: CommandId, isCancelled: () => boolean = () => false): Promise<CommandExecutionResult> {
    const definition = this.registry.getById(commandId);
    if (!definition?.runHandler) return {status: 'not_implemented'};
    const context: CommandExecutionContext = {actions: this.actions, commandId, isCancelled};
    if (isCancelled()) return {status: 'cancelled'};
    try {
      await definition.runHandler(context);
    } catch (error) {
      if (isCancelled()) return {status: 'cancelled'};
      if (definition.onError) {
        try {
          await definition.onError(context, error);
        } catch (handlerError) {
          return isCancelled() ? {status: 'cancelled'} : {status: 'failed', stage: 'onError', error: handlerError, handlerError: error};
        }
      }
      return isCancelled() ? {status: 'cancelled'} : {status: 'failed', stage: 'runHandler', error};
    }
    if (isCancelled()) return {status: 'cancelled'};
    if (definition.onSuccess) {
      try {
        await definition.onSuccess(context);
      } catch (error) {
        return isCancelled() ? {status: 'cancelled'} : {status: 'failed', stage: 'onSuccess', error};
      }
    }
    return isCancelled() ? {status: 'cancelled'} : {status: 'success'};
  }
}
