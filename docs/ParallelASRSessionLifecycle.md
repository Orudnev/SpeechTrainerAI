# ASR session lifecycle and stale event filtering

## Scope

Baseline for this correction: branch `master`, commit `8f91c23219c62d4a29582b6ebeb6d738df63e798` (clean working tree before edits). The implementation still permits one active ASR session, while retaining multiple draining sessions until their own terminal event or timeout. It does not add PCM fan-out, parallel PCM processing, a Vosk registry, or change comparison, TTS, `speakAndListen()`, or microphone ownership.

## Session states and transitions

`AsrSessionRegistry` stores each `(engineId, sessionId)` as `active`, `draining`, or `stopped`.

- Start allocates a UUID in Java with `createRecognitionSession()`. TypeScript registers the pair before calling `startRecognition(engineId, sessionId)`, preventing early native callbacks from racing registration.
- `active` accepts partials, finals, and errors.
- `stopSession(engineId, sessionId)` addresses that exact session and enters `draining`. Partial results are rejected; final results and errors can be delivered until terminal notification.
- `AsrSessionEnded` or the bounded 2.5 second JS fallback marks only that pair `stopped`. No final transcript is fabricated on timeout.
- New registration leaves existing draining entries and their timers intact. The registry prunes stopped entries above its retention limit; unfinished entries are bounded by their drain timeout.
- The trainer component only reacts to errors for its currently active pair and stops that pair, so an old error cannot stop a new session.

## Engine stop behavior

- **Vosk:** `nativeStopRecognition(sessionId)` drains and emits any final callback synchronously; Java emits the terminal event after JNI returns.
- **Android SpeechRecognizer:** the exact listener session is stopped/cancelled. A final/error callback ends that exact session; if cancellation produces no callback, the JS drain timeout closes it. Partial and late events after timeout are rejected.
- **OpenAI Realtime:** stop disables new audio and commits the buffer. A final transcript is emitted before the session-ended event. If the WebSocket closes/fails, the stop wait expires, or the engine shuts down, the exact session is ended. The stop timeout closes the socket without a synthetic final. The timeout runnable captures both session ID and WebSocket and checks them before touching shared engine state; late callbacks from an earlier socket cannot clear a later session.
- **AudioCaptureError:** it retains the captured engine/session pair and passes through the same registry filter.

## Deadlock prevention and event order

`AsrEventDispatcher` is a module-owned single-thread executor. Both `SpeechResult` and `AsrSessionEnded` are submitted to it, so result and terminal events preserve enqueue order. Engine callbacks only enqueue immutable values; they never acquire `audioLock` or wait for the dispatcher. OpenAI posts terminal delivery to the main handler after callback lock scopes have returned; that handler only enqueues to the serial dispatcher. Terminal delivery acquires `audioLock` only on the dispatcher thread, then clears bridge state only if the engine/session pair still matches. A late terminal event for A therefore cannot clear B.

This removes the lock cycle where a bridge call held `audioLock` while waiting on `socketLock` or the Android main thread, and an engine callback held `socketLock` or ran on the main thread while synchronously waiting on `audioLock`. The Android listener callbacks now enqueue both final/error results and terminal notifications. Because both use the same FIFO dispatcher, a final/error submitted first is emitted before its terminal event.

The dispatcher drains queued work during normal shutdown and invalidation, uses a bounded wait, and can be reopened if the bridge is initialized again after a regular shutdown. Deferred audio cleanup shuts it down after the reader and engine cleanup finish.

## Verification

Commands run:

- `npx jest __tests__/AsrSessionRegistry.test.ts __tests__/AsrServiceLifecycle.test.ts --runInBand --detectOpenHandles` — passed, 14 tests.
- `\.\gradlew.bat :app:testDebugUnitTest --tests com.speechtrainerai.rn_java_connector.AsrEventDispatcherTest` — passed, 3 tests covering non-blocking enqueue under a held lock, final-before-terminal order, and shutdown/reopen.
- `npx react-native bundle --platform android --dev false --entry-file index.js --bundle-output android/app/build/generated/assets/react/release/index.android.bundle --assets-dest android/app/build/generated/res/react/release` — passed after creating the generated output directories. An earlier run raced with Gradle cleaning the output directory.
- `.\gradlew.bat :app:assembleDebug` — passed after final Java changes. Java compilation and CMake builds for `arm64-v8a` and `armeabi-v7a` completed.
- `npx tsc --noEmit` — does not pass because the project lacks Jest globals/types and has existing unrelated missing module/export and component typing errors. It reported no errors in `AsrService.ts`, `AsrSessionRegistry.ts`, or `SpeechTrainerPhrase.tsx`.
- `git diff --check` — passed.

Metro reported the existing `react-native-sqlite-storage` configuration warning. Gradle reported deprecated API and Gradle 9 compatibility warnings.

## Changed files

- `src/speech/asr/AsrSessionRegistry.ts` — session state and event acceptance rules.
- `src/speech/asr/AsrService.ts` — exported implementation class for direct lifecycle tests; existing register-before-start and terminal handling are exercised through the service.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java` — asynchronous ordered result/terminal dispatch and dispatcher shutdown/reopen integration.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AsrEventDispatcher.java` — non-blocking serial event delivery and lifecycle.
- `android/app/src/main/java/com/speechtrainerai/asr/OpenAiRealtimeAsrEngine.java` — defers terminal bridge calls until outside `socketLock` scopes.
- `__tests__/AsrSessionRegistry.test.ts` — draining retention, event filtering, timeout isolation, idempotent terminal delivery, and multiple draining records.
- `__tests__/AsrServiceLifecycle.test.ts` — register-before-start, draining final/partial behavior, and stale terminal isolation through the service API.
- `android/app/src/test/java/com/speechtrainerai/rn_java_connector/AsrEventDispatcherTest.java` — dispatcher concurrency, FIFO ordering, and shutdown/reopen tests.

## Diff and remaining limitations

The complete source changes are represented by the tracked hunks from `git diff` plus new files listed above. Use `git diff` for tracked hunks; untracked files are directly reviewable in the working tree. Real-device WebSocket and Android SpeechRecognizer callback timing was not exercised; automated tests cover the registry, service sequencing, and dispatcher mechanics. Baseline TypeScript errors remain outside this change.
