# Stage 05.3.7A. SQLite Transaction Promise Contract Fix Report

29 декабря 2026 · **Целевые проверки Stage 05.3.7A пройдены.** При завершении этапа повторно прошли 119 тестов Jest в 9 наборах и 101 Android unit test. Задача `:app:assembleDebug` завершилась успешно. Полные прогоны Jest и TypeScript из таблицы ниже относятся к предыдущей проверке. Сравнение сохранённых результатов подтвердило прежние ошибки baseline. Замечания отдельного аудита 05.3.7A.1 сохранены. Проверка на Redmi Note 13 остаётся отдельным шагом.

## Исходное состояние и изоляция

Источник [Orudnev/SpeechTrainerAI](https://github.com/Orudnev/SpeechTrainerAI/tree/82bdf636f46abd670b45e56108c776533acb5c8d), ветка stage-05-3-7-runtime-verification-tests. git ls-remote и git fetch в отдельном клоне подтвердили `82bdf636f46abd670b45e56108c776533acb5c8d`. Проверены ADR, исходники и поиск transaction по FETCH_HEAD.

Открытая ветка stage-05-3-7-device-startup-verification уже содержала отдельный коммит cce0019 с двумя отчётами и настройкой Gradle. Рабочее дерево было чистым. Для исправления создано отдельное дерево `D:\LocalProjects\GIT\SpeechTrainerAI-0537A`, ветка `stage-05-3-7a-sqlite-promise-contract` от исходного SHA. Использованы существующие node_modules через junction и локальный путь Android SDK. Исходные ветки, отчёты, синтетические базы и evidence сохранены.

## Аудит и исправление

В установленном react-native-sqlite-storage 6.0.1 файл sqlite.js включает transaction с reverseCallbacks и rejectOnError. При enablePromise(true) обёртка вызывает исходную функцию с переданными аргументами, затем добавляет error и success. В lib/sqlite.core.js:153 исходный метод принимает только fn, error, success. Вызов success() после COMMIT разрешает Promise пустым массивом. После успешного ROLLBACK вызывается error с исходной ошибкой. При ошибке завершения abort/finish формируют различимые префиксы. start() может отвергнуть транзакцию до отправки SQL. Исключение в обработчике успешного оператора драйвер может поглотить.

В старом адаптере вызов с одним телом превращался в `transaction(fn, undefined, undefined, reject, resolve)`. Для записи два места занимали явные callbacks. В обоих случаях функции завершения Promise оказывались вне трёх читаемых позиций. После исправления единственный вызов Promise API — `transaction(fn)`. Внутри драйвера это `transaction(fn, reject, resolve)`.

| Файл | Роль и изменение |
| --- | --- |
| src/db/speechDb.ts | Единственный адаптер nativeDb.transaction. Проверяет operationalRuntime и передаёт только тело транзакции. persistMatchedOperationTransaction делегирует запись runTrainingTransaction. |
| src/db/trainingTransaction.ts | Единственный вызов db.transaction для эффектов обучения. Завершение через then с двумя обработчиками вместо комбинации callbacks и catch. Сохранены таймеры и однократная выдача результата. |
| src/types/react-native-sqlite-storage.d.ts | Используемая проектом декларация теперь принимает один аргумент и возвращает Promise<[]> в режиме Promise. Пакет не содержит собственных .d.ts. |
| src/db/speechDbMigrations.ts | Без изменений. migrateSpeechDb вызывает await db.transaction(fn) для каждого шага. initSpeechDb ограничивает ожидание миграции. |
| src/db/taskTrainingPersistenceWriter.ts | Без изменений. Настройки и изменение сложности идут через runTrainingTransaction, Matched — через persistMatchedOperationTransaction. Фатальная ошибка преобразуется в unknown. |
| src/db/sqliteTransactionOutcome.ts | Без изменений. Классифицирует префиксы ошибок COMMIT/ROLLBACK. Дополнительную проверку подтверждения выполняет runTrainingTransaction. |

Первые три строки — весь production diff. Других production-вызовов transaction, readTransaction или sqlBatch не обнаружено. В тестах есть прямые обращения к адаптеру, тестовый адаптер миграций, spies и заглушки в speechDbWatchdog, speechDbMigrations, speechDbMatchedTransaction, speechDbSettingsSnapshotTransaction и settingsTaskCursorPersistence. SQL-операторы внутри транзакции по-прежнему ставятся в очередь из callbacks tx.executeSql. Их возвращаемые Promise не используются для подтверждения транзакции.

## Классификация и ADR

- Успешное завершение требует разрешения Promise, complete и active.finalized. При отсутствии подтверждения возвращается фатальная ошибка unclassified-outcome.
- После ошибки SQL и подтверждённого отката отклонение Promise сохраняет исходную ошибку. Для training результат not-committed допустим при finalized=true, незавершённых эффектах и распознанной ошибке без префикса сбоя COMMIT/ROLLBACK.
- Ошибки COMMIT и ROLLBACK классифицируются как commit-outcome-unknown и rollback-outcome-unknown. Исключение до старта, отсутствие активной транзакции, неизвестная форма ошибки и неполная последовательность не считаются подтверждением отката. Ошибка BEGIN с подтверждённым ROLLBACK не отправляет записи.
- Сохраняется watchdog 60 000 мс для ожидания очереди и выполнения. Пропуск ответа приводит к callback-timeout. Поздний или повторный ответ не меняет выданный результат.

[ADR](https://github.com/Orudnev/SpeechTrainerAI/blob/82bdf636f46abd670b45e56108c776533acb5c8d/ArchitectureDecisionRecord.md) §§8.2, 10.2 и 12 не изменялся. Все эффекты остаются в одной транзакции. Публикация AppContext, порядок FIFO, владение повторами одного immutable payload и fatal shutdown остаются за существующими компонентами. Бизнес-операция не повторяется. При сбое COMMIT драйвер 6.0.1 не сообщает, активна ли ещё нативная транзакция. Адаптер сохраняет fail-closed классификацию и не отправляет самостоятельный ROLLBACK через общую очередь. Подтверждение нативного состояния при таком сбое остаётся ограничением API. Миграции, схема, MSS, startup, зависимости и Android-конфигурация не менялись.

## Регрессионные тесты

- __tests__/speechDbMigrations.test.ts — тестовый адаптер приведён к одному Promise-контракту. Два новых сценария используют initSpeechDb, установленный JS-драйвер и SQLite в памяти вместо нативного транспорта. Проверены v0 → v3, ошибка INSERT на шаге 2 → 3 при переименованной intr, сохранение v2 без phrases_v3 и успешный повтор v2 → v3 после восстановления имени колонки.
- __tests__/speechDbSettingsSnapshotTransaction.test.ts — четыре новых теста на число аргументов и повторное завершение, идентичность ошибки после ROLLBACK, исключение в теле до отправки SQL и поглощённое исключение обработчика. Усилены проверки конкретных видов фатальных ошибок и причины not-committed.
- __tests__/speechDbMatchedTransaction.test.ts — отсутствие ответа в очереди моделируется незавершающимся Promise согласно сигнатуре драйвера.

Перед исправлением пять выбранных новых проверок упали. Четыре превысили диагностический лимит Jest 1800 мс, ещё одна обнаружила три аргумента вместо одного. Итоговые проверки выполнены со стандартными настройками Jest. Производственный тайм-аут не сокращался.

| Проверка | Результат |
| --- | --- |
| speechDbMigrations | 11/11 |
| speechDbSettingsSnapshotTransaction | 33/33 |
| speechDbMatchedTransaction | 22/22 |
| speechDbWatchdog | 12/12 |
| sqliteTransactionOutcome | 6/6 |
| speechDbStartupMigrationFailure | 1/1 |
| startup | 25/25 |
| trainerStartupGate | 5/5 |
| taskPersistenceIntegration | 4/4 |
| Итого целевой Jest | 119/119, 9 suites, 0 skipped |
| npx jest --runInBand --ci, baseline | 525 passed, 27 failed, 552 total, 51/55 suites passed |
| npx jest --runInBand --ci, итог | 531 passed, 27 failed, 558 total, 51/55 suites passed, exit 1 |
| npx tsc --noEmit | 612 ошибок до и после, exit 2 |
| gradlew.bat :app:testDebugUnitTest | BUILD SUCCESSFUL, 101 тест в 16 классах, 0 ошибок, 0 пропусков |
| gradlew.bat :app:assembleDebug | BUILD SUCCESSFUL, 136 задач. Предупреждения CXX5304 о версии SDK XML и deprecated Gradle API |
| git diff --check | PASS |

По сочетанию файла и полного имени теста совпали статусы всех 552 существующих тестов. Все шесть добавленных прошли. CommandMatcher.test.ts — 18 падений, CommandAsrController.test.ts — 9. Ещё две suites не стартовали на обоих прогонах. В CompareEngineTest.ts нет тестов, в App.test.tsx Jest не разобрал import из react-native-linear-gradient. Вывод tsc побайтно совпал, в том числе прежние ошибки отсутствующих типов Jest. SHA-256 обоих журналов `A87EAA2C0D5EEFB9E03ED7F82CD64F78C4860910E9133245EF025FC78B6B8BFB`. Новых ошибок по изменённым файлам нет. Исходные проблемы не исправлялись и не исключались из полного запуска.

## Воспроизведение и ограничения

Node 26.13.0, встроенная SQLite 3.54.0. Для повторения основных проверок из корня feature-дерева выполнить `npx jest --ci --runInBand speechDbMigrations speechDbSettingsSnapshotTransaction speechDbMatchedTransaction speechDbWatchdog sqliteTransactionOutcome`. Логи и JSON хранятся локально в `.gradle/checks0537a/` (before, red, target, final, unit, build). Сравнение выполнялось на одних зависимостях.

Внутреннее поле finalized и префиксы ошибок зависят от версии драйвера. Jest проверяет настоящий JS-слой 6.0.1, но не Android bridge. Отдельный последующий этап должен повторить A, B и C2 на изолированном deviceTestDebug с исходными синтетическими копиями, проверить ready для A/B и исходную ошибку SQL, откат и fatal для C2. На этом этапе APK не устанавливался, телефон и пользовательские данные не использовались. Merge и push не выполнялись.
