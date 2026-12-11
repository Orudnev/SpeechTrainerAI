# Command Voice Interface

This document describes the current TypeScript command ASR path. Native ASR, PCM fan-out, session identity, and training ASR routing remain unchanged.

## Responsibilities

- `SpeechTrainerPhrase` owns the trainer lifecycle and adapts current React state to dependency getters. It creates one `TrainerActions` instance and gives that same instance to the UI and `CommandExecutor`.
- `TrainerActions` (`src/speech/actions/TrainerActions.ts`) is React-independent. It exposes `repeatLastWord()` and `nextPhrase()`. Its injected getters read the latest question, selected training engine, and active-screen state. `repeatLastWord()` retains `speakAndListen`; `nextPhrase()` invokes the trainer's existing `handleNextPhrasePress`, retaining task cursor projection and the existing transition lock.
- `CommandDefinition` combines an id, phrases, and optional `runHandler`, `onSuccess`, and `onError` handlers. Commands without `runHandler` remain explicitly unimplemented.
- `CommandExecutor` resolves a definition, builds a context (`actions`, `commandId`, `isCancelled`), runs the async handler and optional terminal hook, and returns `success`, `failed`, `cancelled`, or `not_implemented`. A failure in `onSuccess` is reported as stage `onSuccess`; a failing `onError` is reported as stage `onError` and retains the original handler error.
- `CommandAsrController` owns wake-word state, matching, timeout, duplicate suppression, and generation safety. It invokes the injected executor and only speaks the existing execution-error prompt for a failed result.
- `CommandAsrSessionManager` owns command session identity/lifecycle and registers the existing TTS pause participant. The coordinator continues to pause/resume command ASR and controller around speech.

## Definitions and current handlers

`CommandDefinition` is declared in `CommandRegistry.ts`:

```ts
type CommandDefinition = {
  id: CommandId;
  phrases: readonly string[];
  runHandler?: (context: CommandExecutionContext) => Promise<void>;
  onSuccess?: (context: CommandExecutionContext) => Promise<void>;
  onError?: (context: CommandExecutionContext, error: unknown) => Promise<void>;
};

type CommandExecutionContext = {
  actions: TrainerActions;
  commandId: CommandId;
  isCancelled: () => boolean;
};
```

The optional handler is intentional: `repeat_last_word` calls `actions.repeatLastWord()`, and `next_word` calls `actions.nextPhrase()`. `previous_word` and `pause` remain registered for matching/grammar and have no implementation.

## Event and command flow

```mermaid
flowchart LR
  ASR[AsrService.subscribeResults] --> SCREEN[SpeechTrainerPhrase]
  SCREEN --> ROUTER[routeAsrResultByRole]
  ROUTER --> MANAGER[CommandAsrSessionManager]
  MANAGER --> CTRL[CommandAsrController]
  CTRL --> MATCH[CommandMatcher / CommandRegistry]
  MATCH --> EXEC[CommandExecutor]
  EXEC --> DEF[CommandDefinition.runHandler]
  DEF --> ACTIONS[TrainerActions]
  ACTIONS --> FLOW[TTS speakAndListen / trainer navigation]
  DEF --> HOOK[onSuccess / onError]
  HOOK --> EXEC
  EXEC --> CTRL
```

```mermaid
sequenceDiagram
  participant ASR as AsrService
  participant UI as SpeechTrainerPhrase
  participant M as CommandAsrSessionManager
  participant C as CommandAsrController
  participant E as CommandExecutor
  participant D as CommandDefinition
  participant A as TrainerActions
  participant T as TtsCoordinator / training flow
  ASR->>UI: subscribeResults callback (AsrResultEvent)
  UI->>M: route command event
  M->>M: verify sessionRole, engineId, sessionId
  M->>C: handleResult(event)
  C->>C: generation, active-state, wake-word and match checks
  C->>E: execute(commandId, isCancelled)
  E->>D: resolve registered definition
  D->>A: runHandler(context)
  alt repeat_last_word
    A->>T: speakAndListen(current question, current engine)
    T-->>A: Promise settles
  else next_word
    A->>UI: existing handleNextPhrasePress(isCancelled)
    UI-->>A: Promise settles after cursor transition
  end
  opt terminal hook exists and command is current
    E->>D: onSuccess(context) or onError(context, error)
  end
  E-->>C: execution result
  C->>C: if current generation, return to waiting (error prompt for failed)
```

## Cancellation, lifecycle, and TTS

The controller's generation changes on start/stop. `CommandExecutor` receives a cancellation predicate tied to that generation and checks it before and after awaited handlers/hooks. Cancellation returns `cancelled`, skips later hooks, and does not trigger the error prompt. The controller also checks its generation before post-actions, so a late promise cannot mutate a newer lifecycle. The injected `TrainerActions` getters read current state rather than state captured at construction; navigation additionally receives a cancellation predicate and checks it before cursor movement. The trainer's existing transition lock remains authoritative.

`repeatLastWord()` still uses `speakAndListen`, which coordinates the training ASR stop/restart flow. Controller prompts still use `TtsCoordinator.speakAndWait`. The manager's pause participant still suspends the controller and pauses/resumes the exact command ASR session during TTS arbitration. No direct TTS service calls were introduced.

The single `AsrService.subscribeResults()` subscription and `routeAsrResultByRole` remain in `SpeechTrainerPhrase`; training events continue through the training handler and command events through the manager. Session role, engine id, and session id checks remain in both manager/controller.

## Removed and retained React callbacks

The component-to-manager `executeTrainerCommand` callback and `commandActionsRef` dispatch chain are removed. `TrainerCommandActions`, `createTrainerCommandActions`, and the id-specific `executeTrainerCommand` switch are replaced by the injected `TrainerActions` and declarative definitions. React refs remain local to `SpeechTrainerPhrase` for live component state and lifecycle; those refs are not exposed to the action service or executor. The component's ASR subscription and manager refs remain because they own subscription/session lifetimes.
