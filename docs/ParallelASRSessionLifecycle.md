# ASR session lifecycle and stale event filtering

## Scope

Baseline: branch `master`, commit `68b6f4348aae99b5976f3a275364e43a4e536a26` (clean working tree before edits). This change keeps the single-engine/single-session design. It adds a TypeScript lifecycle registry, exact-session stop calls, and explicit terminal events. It does not add parallel recognition, PCM fan-out, a Vosk registry, or change comparison, TTS, `speakAndListen()`, or microphone ownership.

## Session states and transitions

`AsrSessionRegistry` stores each `(engineId, sessionId)` as `active`, `draining`, or `stopped`.

- Start allocates a UUID in Java with `createRecognitionSession()`. TypeScript registers the pair before calling `startRecognition(engineId, sessionId)`, preventing early native callbacks from racing registration.
- `active` accepts partials, finals, and errors.
- `stopSession(engineId, sessionId)` addresses that exact session and enters `draining`. Partial results are rejected; final results and errors can be delivered until terminal notification.
- `AsrSessionEnded` or the bounded 2.5 second JS fallback marks the pair `stopped`. No final transcript is fabricated on timeout.
- A new registration stops any remaining draining entry. An old session’s events cannot match the new session even when its engine ID is the same.
- The trainer component only reacts to errors for its currently active pair and stops that pair, so an old error cannot stop a new session.

## Engine stop behavior

- **Vosk:** `nativeStopRecognition(sessionId)` drains and emits any final callback synchronously; Java emits the terminal event after JNI returns.
- **Android SpeechRecognizer:** the exact listener session is stopped/cancelled. A final/error callback ends that exact session; if cancellation produces no callback, the JS drain timeout closes it. Partial and late events after timeout are rejected.
- **OpenAI Realtime:** stop disables new audio and commits the buffer. A final transcript is emitted before the session-ended event. If the WebSocket closes/fails, the stop wait expires, or the engine shuts down, the exact session is ended. The stop timeout closes the socket without a synthetic final. The timeout runnable captures both session ID and WebSocket and checks them before touching shared engine state; late callbacks from an earlier socket cannot clear a later session.
- **AudioCaptureError:** it retains the captured engine/session pair and passes through the same registry filter.

## Verification

Commands run:

- `npx jest __tests__/AsrSessionRegistry.test.ts --runInBand` — passed, 11 tests.
- `npx react-native bundle --platform android --dev false --entry-file index.js --bundle-output android/app/build/generated/assets/react/release/index.android.bundle --assets-dest android/app/build/generated/res/react/release` — passed after creating the generated output directories. An earlier run raced with Gradle cleaning the output directory.
- `.\gradlew.bat :app:assembleDebug` — passed after final Java changes. Java compilation and CMake builds for `arm64-v8a` and `armeabi-v7a` completed.
- `npx tsc --noEmit` — does not pass because the project lacks Jest globals/types and has existing unrelated missing module/export and component typing errors. No errors from the changed lifecycle source files were reported.
- `git diff --check` — passed.

Metro reported the existing `react-native-sqlite-storage` configuration warning. Gradle reported deprecated API and Gradle 9 compatibility warnings.

## Changed files

- `src/speech/asr/AsrSessionRegistry.ts` — session state and event acceptance rules.
- `src/speech/asr/AsrService.ts` — register-before-start, exact-session draining/stopping, and terminal event handling.
- `src/components/SpeechTrainerPhrase.tsx` — guard error handling by the exact active session.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java` — two-phase session allocation/start and terminal session event.
- `android/app/src/main/java/com/speechtrainerai/asr/VoskAsrEngine.java` — terminal notification after JNI drain.
- `android/app/src/main/java/com/speechtrainerai/asr/AndroidSpeechRecognizerAsrEngine.java` — terminal notification from the stopped session’s final/error callback.
- `android/app/src/main/java/com/speechtrainerai/asr/OpenAiRealtimeAsrEngine.java` — per-stop timeout capture and terminal notifications for close, failure, completion, timeout, replacement, and shutdown.
- `__tests__/AsrSessionRegistry.test.ts` — 11 lifecycle scenarios, including stale results/errors, same-engine different sessions, timeout, and isolation of B from A.

## Diff and remaining limitations

The complete source changes are represented by the tracked hunks from `git diff` plus the three new files listed above (`AsrSessionRegistry.ts`, `AsrSessionRegistry.test.ts`, and this report). Use `git diff` for the tracked hunks; the new files are directly reviewable in the working tree. No commit was created. Real-device WebSocket and Android SpeechRecognizer callback timing was not exercised; the Jest tests verify lifecycle registry behavior, while Gradle verifies compilation/linking. Baseline TypeScript errors remain outside this change.
