# Stage 05.3.7 — Runtime Verification Report

29 декабря 2026 г. · **BLOCKED** — запуск Android в изоляции не подтверждён. Целевые тесты прошли, новых падений Jest и новых диагностик TypeScript относительно исходного коммита нет.

## 1. Git baseline

- origin — https://github.com/Orudnev/SpeechTrainerAI.git
- Исходная ветка `stage-05-2-mss-domain-algorithm`, SHA `8ff422fe641210f25cf21643740ecaeca4996d66`.
- Проверяемая ветка `stage-05-3-7-runtime-verification-tests`, SHA `82bdf636f46abd670b45e56108c776533acb5c8d`.

После git fetch origin и проверки SHA создана локальная ветка с отслеживанием origin. До переключения и сразу после него git status --short пуст. Для baseline создан отдельный detached worktree. После проверок снята только временная ссылка на зависимости и удалён чистый worktree. Исходная ветка не менялась.

## 2. Окружение

Windows amd64, PowerShell, Node v26.13.0, npm 9.8.1, Jest 29.7.0, TypeScript 4.8.4, React Native 0.74.4, react-native-sqlite-storage 6.0.1. В обоих прогонах использован один физический node_modules через временный junction. SQLite из node:sqlite — 3.54.0. Нативная версия в рамках этого этапа не измерялась.

Gradle Wrapper 8.2, Android Gradle Plugin 8.2.2. Gradle использовал Oracle JDK 17.0.12 из JAVA_HOME. Команда java из PATH отдельно показала Temurin 17.0.17. SDK C:\Android\sdk, compileSdk/targetSdk 34, minSdk 23, Build Tools 34.0.0, NDK 25.2.9519653 по конфигурации проекта.

## 3. Diff и архитектура

В git diff исходного коммита с HEAD только `__tests__/speechDbMigrations.test.ts` (+133) и `__tests__/startup.test.tsx` (+23/−1). Всего +156/−1. Production, зависимости и конфигурация не редактировались. Git blob speechDbMigrations.ts — `196e3588a948bd82afce43fe031a033c4ed46a99`.

По FETCH_HEAD из GitHub проверены ArchitectureDecisionRecord.md, TaskManagerContract.md, src/application/{useStartup,TaskManager,TrainingController}.ts, src/tasks/PhraseSchedulingPolicy.ts и src/db/{speechDbMigrations,settings}.ts. Новые проверки соответствуют контракту запуска и ADR §13 о раздельных ревизиях и миграции. Ветка master не использовалась.

## 4. Миграции — PASS

`npx jest __tests__/speechDbMigrations.test.ts --runInBand --ci` — 9 passed, 0 failed, 0 skipped. Реальные in-memory базы node:sqlite. Функция sqliteTest выполнила тесты.

| Сценарий | Результат | Наблюдение |
|---|---|---|
| v0 → v1 | PASS | Конфликт mssHistory на шаге 8. После rollback версия 0, нет добавленных колонок, сохранены legacy-данные, settings и result. После удаления конфликта та же БД достигла v3, integrity_check ok. |
| v1 → v2 | PASS | Конфликт mssHistory_v1 на шаге 2. Версия 1, строки phrases и истории, тип INTEGER и индекс сохранены. Retry до v3, mss REAL, значение 42, таблицы result нет, integrity_check ok. |
| v1 → v2 → v3 | PASS | View migration_blocker оставил первый переход зафиксированным. После ошибки версия 2, есть cntf и mssF, история REAL со значением 42, result отсутствует. После DROP VIEW получены 13 ожидаемых колонок, фраза и история сохранены, версия 3, integrity_check ok. |

Проверки отдельных полей и структуры выполнялись в объёме assertions. Полный побайтовый снимок каждой промежуточной схемы эти тесты не сравнивают.

## 5. Startup — PASS

`npx jest __tests__/startup.test.tsx __tests__/speechDbStartupMigrationFailure.test.ts --runInBand --ci` — 26 passed, 0 failed, 0 skipped.

- **PASS** — `does not reactivate a phrase after a restored no-eligible state during settings refresh`. Снимок mock-менеджера задаёт phraseUid = null. После mount и смены ASR на android состояние ready, один вызов selectCurrentPhrase суммарно, две загрузки фраз, fatal отсутствует. Тест проверяет реакцию на заданный снимок. Реальное восстановление с диска в нём не выполняется.
- **PASS** — ошибка миграции при начальной гидратации. Причина fatal совпала с ошибкой миграции, снимки AppContext и менеджера остались null, настройки не изменились, нет ожидающих и выполненных записей, ASR, TTS, загрузка и выбор фраз не вызваны. Отдельного счётчика вызовов enqueue тест не содержит.

## 6. Регрессия — PASS

Один запуск npx jest с десятью файлами из задания и --runInBand --ci. Все 85 проверок прошли, без пропусков. Выборки пересекаются с разделами 4 и 5.

| Набор | Passed | Failed | Skipped |
|---|---:|---:|---:|
| speechDbStartupMigrationFailure.test.ts | 1 | 0 | 0 |
| speechDbMigrations.test.ts | 9 | 0 | 0 |
| speechDbWatchdog.test.ts | 12 | 0 | 0 |
| trainerStartupGate.test.tsx | 5 | 0 | 0 |
| startup.test.tsx | 25 | 0 | 0 |
| MatchedOperationUseCase.test.ts | 8 | 0 | 0 |
| TrainingController.test.ts | 16 | 0 | 0 |
| taskPersistenceIntegration.test.ts | 4 | 0 | 0 |
| taskBuilder.test.ts | 3 | 0 | 0 |
| phraseSelection.test.ts | 2 | 0 | 0 |

- taskBuilder и phraseSelection проверили границы itemUids, приоритет 4 → 3 → 2 → 1, выбор старейшего timestamp, минимальный интервал включая D1, собственный интервал D1 и исключение для timestamp 0.
- MatchedOperationUseCase и TrainingController проверили согласованность MSS, истории и курсора, отсутствие перехода при no-eligible и повторный Next с тем же заданием при продвижении часов с 100 до 120100 мс. Ревизии task и phraseScheduling изменяются независимо.
- В полном Jest отдельно прошли проверки stale-preview внутри FIFO до prepare/persist (applyTaskUseCase), повторного явного Apply (TaskEditor.apply) и отсутствия retry для unknown outcome (persistenceCoordinator). Проверка settings refresh включена в startup.

## 7. Full Jest baseline comparison

Оба запуска `npm test -- --runInBand --ci` с --json и отдельными --outputFile завершились кодом 1. Сравнение по файлу, полному имени fullName и статусу с учётом повторений.

| Ревизия | Suites passed / failed | Passed | Failed | Skipped / todo | Всего тестов |
|---|---:|---:|---:|---:|---:|
| baseline | 51 / 4 | 522 | 27 | 0 / 0 | 549 |
| candidate | 51 / 4 | 525 | 27 | 0 / 0 | 552 |

Новых падений 0, исправленных 0, прежних 27. Добавлены три успешных теста, два для миграций и один для startup. Для v0 расширен существующий тест. В обеих ревизиях отсутствуют пропущенные suites. Два набора не выполнили ни одного теста и входят в четыре ошибочных набора.

- CommandMatcher.test.ts — 18 падений. Например, для «слушай повтори последнее слово» получен wake_word_missing вместо matched.
- CommandAsrController.test.ts — 9 падений. После «слушай» сохраняется WAITING_WAKE_WORD вместо RECOGNIZING_COMMAND.
- CompareEngineTest.ts — Jest не обнаружил ни одного теста.
- App.test.tsx — ошибка разбора import в react-native-linear-gradient/index.js:1.

Полные имена приведены в приложении. Сохранены baseline.json, candidate.json, comparison.json, migration.json, startup.json, regression.json в локальном каталоге `C:\Users\olrud\AppData\Local\Temp\Stage0537-d4224091`. Это временное хранилище, файлы не включены в Git.

## 8. TypeScript

`npx tsc --noEmit --pretty false` — обе ревизии завершились с ошибками. По 612 диагностик в 22 файлах. Логи baseline-tsc.log и candidate-tsc.log идентичны, SHA-256 `A87EAA2C0D5EEFB9E03ED7F82CD64F78C4860910E9133245EF025FC78B6B8BFB`. В двух изменённых тестах 0 диагностик. В отдельном неизменённом speechDbStartupMigrationFailure.test.ts остаются 37. За пределами тестов прежние ошибки затрагивают App.tsx, TrainingCommandQueue.ts, BarChart.tsx и useSpeechResults.ts.

## 9. Gradle unit tests — PASS

В android выполнена `.\gradlew.bat :app:testDebugUnitTest`. Изначально задача UP-TO-DATE. Повторный запуск с --rerun действительно выполнил задачу, BUILD SUCCESSFUL за 35 с. По 16 свежим XML в android/app/build/test-results/testDebugUnitTest получено 101 passed, 0 failures, 0 errors, 0 skipped. Это локальные JVM-тесты.

## 10. Android assembleDebug — PASS

`.\gradlew.bat :app:assembleDebug` — BUILD SUCCESSFUL за 15 с, выполнено 8 из 136 задач, остальные 128 UP-TO-DATE, включая упаковку APK. Инкрементальная сборка debug. Есть предупреждение об устаревших возможностях Gradle. Через aapt dump badging проверен android/app/build/outputs/apk/debug/app-debug.apk. Он debuggable, targetSdk 34, package com.speechtrainerai, ABI arm64-v8a и armeabi-v7a. Установка не выполнялась.

## 11. Isolated AVD startup verification — BLOCKED

Подключён только SpeechTrainerAI_Migration_API33, emulator-5554. ro.product.cpu.abilist = x86_64, ro.dalvik.vm.native.bridge = 0. Среди установленных системных образов только x86_64. Проект ограничивает ABI в android/app/build.gradle, а android/app/src/main/cpp/CMakeLists.txt требует libvosk.so для целевого ABI. Доступны только две ARM-библиотеки. Отдельного варианта с com.speechtrainerai.stage0537 нет. Даже смена идентификатора сама по себе не устраняет несовместимость ABI.

Подготовлены две синтетические базы в каталоге из раздела 7. Исходные DDL взяты из цепочки миграций проверенного коммита. Создана v2 с двумя тестовыми фразами, отдельная копия получила таблицу-конфликт phrases_v3. Положительная база доведена до v3. Проверены manifest.json, настройки, UID, версия, схема и индекс. Синтетическая задача Synthetic, itemUids [lab-a, lab-b], forward, indf=1, indr=0. Ожидаемая фраза lab-b. Реальная гидратация Android не наблюдалась.

## 12. SQLite integrity и logcat

| Файл | Версия | integrity_check | foreign_key_check | SHA-256 |
|---|---:|---|---|---|
| positive.db | 3 | ok | 0 строк | `4a0d5d9960432612740323fb460c7676b265533b2cfb48be2edd6c13f6dd8171` |
| negative.db | 2 | ok | 0 строк | `ed1a35a0d30443b1a7d22c91c0609dfd61bd99b868a2123368b60039e10c7fa7` |

На v3 подтверждены appSettings, mssHistory, phrases, точные списки колонок и индекс mssHistory_uid_direction_time(uid, direction, answeredAt). На отдельных рабочих копиях через адаптер node:sqlite запущена неизменённая migrateSpeechDb. Для положительной базы выполнен только запрос версии, 0 транзакций. Для отрицательной — одна транзакция, `SQLite migration 2 -> 3 failed at step 1: table phrases_v3 already exists`, после rollback версия 2. Это локальные проверки SQLite. У изолированного приложения не было процесса и logcat. Отсутствие ошибок в Android не подтверждено.

## 13. Все BLOCKED сценарии

- Изолированная установка и проверка runtime package ID.
- Positive startup на AVD — отсутствие повторной миграции, гидратация settings и TaskSnapshot, ready и соответствие phraseUid курсору и направлению.
- Negative startup на AVD — native migration failure, fatal, отсутствие публикации task snapshot, запуска ASR/TTS и enqueue.
- Проверка Android logcat на SQLite errors и необъяснимые исключения в обоих сценариях.

## 14. Ограничения

Для продолжения нужен изолированный debug-вариант с отдельным applicationId и совместимый AVD с поддержкой ARM либо разрешённая сборка с комплектом нативных библиотек для x86_64. Конфигурация, SDK и зависимости не менялись. Физический телефон, production private data, пользовательская база, резервные копии и cloud sync не использовались. Результаты Stage 05.3.6D не засчитывались за startup.

## 15. Итог — BLOCKED

Целевые автоматизированные проверки и Gradle прошли. Полный Jest и TypeScript сохраняют исходные ошибки. Обязательные проверки приложения на AVD остаются открытыми. Этап не завершён. Условие создания коммита не выполнено, нового SHA и сообщения нет. Push и merge не выполнялись.

## Приложение. Неизменившиеся падения Jest по полному имени

- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher matches слушай повтори последнее слово`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher matches слушай следующее слово`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher matches слушай предыдущее слово`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher matches слушай пауза`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher matches слушай пожалуйста повтори последнее слово`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher rejects слушай повтори последнее`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher rejects повтори последнее слово слушай`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher rejects слушай пожалуйста следующее слово`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher rejects пожалуйста слушай повтори последнее слово`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher matches a contiguous full phrase with trailing noise and normalizes case/punctuation`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher distinguishes the wake word alone`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher recognizes a leading wake word in an incomplete hypothesis: слушай пожалуйста`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher recognizes a leading wake word in an incomplete hypothesis: слушай повтори`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher recognizes a leading wake word in an incomplete hypothesis: слушай неизвестная фраза`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher rejects a wake word outside the hypothesis start: повтори последнее слово слушай`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher rejects a wake word outside the hypothesis start: пожалуйста слушай`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher rejects a wake word outside the hypothesis start: ну слушай пауза`
- `CommandMatcher.test.ts / CommandRegistry and CommandMatcher exposes phrases and commands by id and rejects prefix collisions`
- `CommandAsrController.test.ts / CommandAsrController moves through wake, execution, post-actions and back; duplicate events execute once`
- `CommandAsrController.test.ts / CommandAsrController does not accumulate hypotheses or authorize command after wake disappears`
- `CommandAsrController.test.ts / CommandAsrController starts timeout for a leading but incomplete wake hypothesis and executes a complete first hypothesis immediately`
- `CommandAsrController.test.ts / CommandAsrController requires wake word in each complete hypothesis throughout partial and final updates`
- `CommandAsrController.test.ts / CommandAsrController timeout starts once after wake, partials do not extend it, then waits for TTS`
- `CommandAsrController.test.ts / CommandAsrController suspension freezes command timeout and ignores results until resumed`
- `CommandAsrController.test.ts / CommandAsrController cancels timeout on match and ignores results while executing or in TTS`
- `CommandAsrController.test.ts / CommandAsrController stop cancels timeout, execution and TTS continuations; restart rejects stale session events`
- `CommandAsrController.test.ts / CommandAsrController stop during TTS prevents a late return callback from changing the stopped cycle`
