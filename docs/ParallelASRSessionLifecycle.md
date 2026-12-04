# ASR session lifecycle: training and command roles

## Scope and baseline

This change is based on `master` at `3bd44c43075739b2204da8fef8b3df392b6c9990`. The working tree was clean before edits. It adds role-aware lifecycle bookkeeping and event identity; it does not implement concurrent PCM processing or PCM fan-out.

## Session model

TypeScript and Java keep sessions by `sessionId`, with one active-session slot per role (`training`, `command`). A session stores its engine ID and immutable role. Draining sessions remain addressable until their own terminal event or timeout, independent of active sessions in either role. Results and terminal notifications are accepted only when both engine and session IDs match; result roles must also match the registered session. Partial events are accepted only while active, final/error events while active or draining, and events for stopped or mismatched sessions are discarded.

Java `AsrSessionRuntimeRegistry` stores the exact engine instance, IDs, role and runtime state. A second active runtime for one role is rejected, as is concurrent use of the same engine instance. A terminal callback captures its originating runtime and can remove only that exact object. `SpeechResult`, `AudioCaptureError` and `AsrSessionEnded` include `sessionRole` sourced from that exact runtime. Results and terminal events still enter the single-thread `AsrEventDispatcher`, preserving FIFO ordering and non-blocking callback submission.

`AsrService.startSession()` and `stopSession()` accept a role; omitted roles continue to mean `training`. Stopping a role advances only that role's generation. `stopAudioCapture(role)` also leaves the capture stream running when another active external-audio role still needs it.

## Shutdown and invalidation

`shutdown()` and `invalidate()` request stop for all active/created runtimes, stop capture, then release engines and native state after capture has stopped. If invalidation cannot stop the reader immediately, engine/native cleanup remains deferred until `awaitStopped()` succeeds. The dispatcher is then drained and shut down. Runtime timeouts are removed while runtimes are cleared. Duplicate terminal callbacks are harmless because stopped or removed runtime objects are ignored.

## Deliberately retained limits

- Vosk still uses one JNI/C++ singleton and one loaded model. A different live Vosk model is rejected; there are no per-session native handles.
- Android SpeechRecognizer remains microphone-exclusive. It cannot run with another live capture-mode runtime.
- OpenAI engine objects are not per-session. The same engine instance cannot host two simultaneous sessions.
- AudioCaptureManager and PCM forwarding remain a single capture route and a single forwarding target. There is no PCM fan-out, buffering queue, or guarantee of simultaneous recognition from one microphone stream.
- The role bookkeeping does not mean every pair of engines can run concurrently. Engine, capture-mode, and singleton restrictions continue to reject unsupported combinations.

## Changed files

- `src/speech/asr/types.ts` — role type and event/config role.
- `src/speech/asr/AsrSessionRegistry.ts` — role-keyed active sessions and independent draining entries.
- `src/speech/asr/AsrService.ts` — role-aware start/stop and capture stop behavior.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AsrSessionRuntimeRegistry.java` — Java runtime map and role slots.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java` — exact-runtime event delivery and lifecycle cleanup.
- `__tests__/AsrSessionRegistry.test.ts` and `__tests__/AsrServiceLifecycle.test.ts` — role isolation and legacy training behavior.
- `android/app/src/test/java/com/speechtrainerai/rn_java_connector/AsrSessionRuntimeRegistryTest.java` — Java runtime registry tests.
- `docs/ParallelASRSessionLifecycle.md` — lifecycle and verification record.

No changes were made to `AudioCaptureManager`, JNI/C++, `SpeechCompareEngine`, `speakAndListen()`, TTS, wake word, or command parsing.

## Verification

- `npx jest __tests__/AsrSessionRegistry.test.ts __tests__/AsrServiceLifecycle.test.ts --runInBand --detectOpenHandles` — passed (2 suites, 21 tests).
- `android/gradlew.bat :app:testDebugUnitTest --tests com.speechtrainerai.rn_java_connector.AsrEventDispatcherTest --tests com.speechtrainerai.rn_java_connector.AsrSessionRuntimeRegistryTest` — passed. This compiled Java and ran both dispatcher and session runtime suites.
- `android/gradlew.bat :app:assembleDebug` — passed, including CMake C++ builds for `arm64-v8a` and `armeabi-v7a`, JNI library linking/merge, Java compilation, and APK assembly. Gradle reported existing deprecation warnings.
- `npx react-native bundle --platform android --dev false --entry-file index.js --bundle-output android/app/build/generated/assets/react/debug/index.android.bundle --assets-dest android/app/build/generated/res/react/debug` — passed. Metro reported an existing `react-native-sqlite-storage` configuration warning.
- `npx tsc --noEmit` — failed on pre-existing repository diagnostics: Jest globals are absent from TypeScript compilation for tests; several tests import missing exports from `getNextItemUid`; `phraseSelection.test.ts` imports a missing module; `BarChart.tsx` accesses a missing `value` property; and `useSpeechResults.ts` is treated as a global script under `isolatedModules`. No diagnostics were reported for the modified ASR production TypeScript files.
- `git diff --check` — passed.

No dependencies were changed. No PCM fan-out work was started.
