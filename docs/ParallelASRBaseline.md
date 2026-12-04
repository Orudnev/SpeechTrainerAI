# SpeechTrainerAI — проверка baseline перед рефакторингом ASR

Дата: 2026-12-04 (Asia/Bishkek)

## 1. Commit и состояние Git

- Ветка: `master`
- Текущий commit: `03b19d8f9631129942e9c09457c683a5026e40f0`
- До проверок `git status --short` показывал только `?? docs/ParallelASRAudit.md` — отчёт предыдущего этапа, уже присутствующий в рабочей папке.
- `git diff --stat` и адресный `git diff` по исходникам ASR, Android, TypeScript и `SpeechCompare.ts` пусты. Отслеживаемые исходники не изменены.
- После проверок статус Git остался тем же: только неотслеживаемый `docs/ParallelASRAudit.md`. Build outputs не появились как отслеживаемые изменения.
- Единственный файл, созданный в рамках этого этапа: `docs/ParallelASRBaseline.md`.

## 2. Использованные команды

```text
git branch --show-current
git rev-parse HEAD
git status --short
git diff --stat
git diff -- <ASR/Android/TypeScript source paths>
npx tsc --noEmit
.\node_modules\.bin\react-native.cmd bundle --platform android --dev false --entry-file index.js --bundle-output %TEMP%\SpeechTrainerAI-baseline\index.android.bundle --assets-dest %TEMP%\SpeechTrainerAI-baseline\assets
.\gradlew.bat :app:assembleDebug
```

Bundle outputs направлялись во временную папку `%TEMP%\SpeechTrainerAI-baseline`, не в репозиторий. Зависимости не устанавливались и не обновлялись.

## 3. TypeScript и React Native bundle

Установленные `node_modules` и `package-lock.json` присутствуют. В `package.json` нет отдельной команды `typecheck` или `build`; использован установленный TypeScript напрямую.

`npx tsc --noEmit` завершился с кодом 1. Диагностика:

- `src/speech/asr/AsrService.ts:16,20,23`: синтаксические ошибки в выражениях `return reverseMode: ... : ...`.
- `src/speech/asr/AsrService.ts:165–167`: синтаксическая ошибка в тернарном выражении `errorCode`.
- `src/speech/asr/AsrService.ts:171,181–182`: последующие ошибки разбора файла.
- `__tests__/phraseSelection.test.ts:5–6`: некорректное объявление/инициализация тестовых данных; компилятор сообщает ошибки с первой проблемной строкой 6.
- `tsconfig.json:3`: `sourceMap` расположен вне `compilerOptions`; TS6258 сообщает о некорректном расположении параметра.

`types.ts`, `speechOrchestrator.ts` и `src/components/SpeechCompare.ts` не получили отдельных диагностик в этом запуске. Это не является подтверждением корректности всего проекта: typecheck завершился ошибкой на других файлах и конфигурации.

React Native bundle завершился с кодом 1. Metro/Babel остановился при разборе `src/speech/asr/AsrService.ts:16:22` с сообщением `Missing semicolon`; дальнейшая упаковка JS не выполнена. Вывод также содержит предупреждение зависимости `react-native-sqlite-storage` о недопустимом поле `dependency.platforms.ios.project`; оно не было причиной остановки bundle.

## 4. Android / Gradle / Java / native

Команда `:app:assembleDebug` завершилась `BUILD FAILED` (exit code 1) на задаче `:app:compileDebugJavaWithJavac`. Gradle вывел 36 Java compiler errors:

- `android/app/src/main/java/com/speechtrainerai/asr/OpenAiRealtimeAsrEngine.java`: строки 99, 157, 395–396, 493, 563. Условные выражения содержат `:` вместо требуемого синтаксиса тернарного оператора `? :`.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioInputManager.java`: строки 74–77, 248, 250–252. Некорректно записаны условные выражения выбора Bluetooth device/route.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java`: строки 266, 364–366. Некорректны условное выражение логирования `currentEngine` и выбор списка permissions.

До Java-компиляции Gradle выполнил конфигурационные задачи и задачи ресурсов; Java-зависимости React Native прошли или были `UP-TO-DATE`. Сборка приложения не дошла до успешной компиляции приложения.

JNI/C++ компиляция и linking `speechtrainer_jni` не были достигнуты: сборка прервалась на Java compile task. Отдельная CMake/native-команда не запускалась после отказа Gradle, согласно ограничению остановиться при неуспешной сборке. Поэтому состояние C++ компиляции и native linking этим прогоном не установлено.

## 5. Тесты

Тесты не запускались. Проверка Android-сборки завершилась неуспешно; в соответствии с заданным ограничением дальнейшие проверки после failed build остановлены. В репозитории обнаружены Jest-тесты в `__tests__/`, но по именам файлов отдельного теста ASR/речевого orchestrator не найдено. `phraseSelection.test.ts` входит в общий typecheck и уже содержит синтаксически некорректные данные на строках 5–6; Jest не запускался, поэтому фактический результат выполнения тестов неизвестен.

## 6. Обнаруженные ошибки и классификация

### Существовали до начала рефакторинга (подтверждено состоянием Git)

Отслеживаемые исходники не содержали локальных изменений на проверяемом commit, поэтому перечисленные ниже ошибки присутствуют в baseline commit `03b19d8f9631129942e9c09457c683a5026e40f0`:

- `src/speech/asr/AsrService.ts:16,20,23,165–167` — синтаксически некорректные условные выражения.
- `__tests__/phraseSelection.test.ts:5–6` — некорректный тестовый fixture.
- `tsconfig.json:3` — параметр `sourceMap` вне `compilerOptions`.
- `OpenAiRealtimeAsrEngine.java:99,157,395–396,493,563` — синтаксически некорректные условные выражения.
- `AudioInputManager.java:74–77,248,250–252` — синтаксически некорректные условные выражения.
- `RnJavaConnectorModule.java:266,364–366` — синтаксически некорректные условные выражения.

### Ошибки окружения или зависимостей

- Metro сообщил предупреждение о поле `dependency.platforms.ios.project` в конфигурации установленного `react-native-sqlite-storage`. Оно не остановило bundle; остановка вызвана parse error в исходном `AsrService.ts`.
- Gradle сообщил, что использованы deprecated features, несовместимые с Gradle 9.0. Это предупреждение, не непосредственная причина текущего отказа.

Других ошибок окружения/загрузки зависимостей в полученном выводе не выявлено. Версии и происхождение установленных зависимостей отдельно не менялись и не переустанавливались.

### Невозможно классифицировать без дополнительной проверки

- Состояние native C++ compilation/linking неизвестно: задачи не запускались из-за более раннего отказа Java compile.
- Результат Jest и наличие runtime/type errors в непроверенных частях проекта неизвестны: тесты не запускались, а полный TypeScript check завершился синтаксическими ошибками.
- Нельзя подтвердить, пройдут ли `types.ts`, `speechOrchestrator.ts` и `SpeechCompare.ts` в полностью исправной конфигурации: отдельная изолированная проверка этих файлов не выполнялась.

## Итог

Baseline не собирается на текущем commit: React Native bundle падает на синтаксисе `AsrService.ts`, а Android Gradle build — на синтаксисе трёх Java-файлов. Проверка завершена после первого неуспешного Android build, без исправлений и повторных попыток. Native build и тесты остаются непроверенными.
