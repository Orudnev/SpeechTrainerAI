# Stage 05.3.7A.1. Independent Promise Contract Audit Report

29 декабря 2026 · **FAIL**

Дефект позиций аргументов transaction исправлен. В проверенной реализации воспроизведено нарушение атомарности Matched при исключении обработчика результата SQL. Кроме того, миграция теряет текст SQL-ошибки, переданной драйвером в виде объекта. В соответствии с §8 задания дальнейшие эксперименты остановлены после обнаружения конфликта с ADR. Исправления не выполнялись.

## 1. Критический результат · частичный COMMIT

[ADR §8.2](https://github.com/Orudnev/SpeechTrainerAI/blob/82bdf636f46abd670b45e56108c776533acb5c8d/ArchitectureDecisionRecord.md) требует атомарного сохранения эффектов Matched. См. также строки 396, 406, 426–435, 628 и 698 документа. Нельзя сохранить новые scheduling и историю без согласованного снимка настроек и состояния курсора.

**Воспроизведение в памяти.** Использованы реальные исходники локального адаптера и драйвера 6.0.1. TypeScript преобразован в JavaScript в памяти. Нативный транспорт заменён исполнением SQL в node:sqlite :memory:. Подключены минимальная заглушка runtime и пустой модуль демонстрационных данных. Вход — фраза x, одна строка настроек old, пустая история. Вызван runTrainingTransaction с matched-operation, forward, tsf=123, intf=42, dfcltF=2, mssF=80.5 и настройками new. На результате успешного INSERT appSettings воспроизведён бросающий getter insertId из теста speechDbSettingsSnapshotTransaction. Это искусственный отказ обработки результата. Реальное возникновение такого getter на Android не установлено.

| Наблюдение | Фактический результат |
| --- | --- |
| Порядок операторов | BEGIN → SELECT 1 → UPDATE phrases → INSERT mssHistory → INSERT appSettings → COMMIT |
| Пропущены | DELETE прежней строки и контрольный SELECT настроек |
| После завершения | tsf = 123, в mssHistory одна строка, в appSettings остались old и new, isTransaction = false |
| JavaScript | SqliteTransactionFatalError, kind = unclassified-outcome, originalError.message = Incomplete transaction |

Причинная цепочка

1. В src/db/trainingTransaction.ts обновление расписания и вставка истории предшествуют записи настроек. Удаление старой строки и контрольная выборка зависят от успешного callback вставки.
2. В lib/sqlite.core.js:533–560 драйвер читает response.insertId до вызова обработчика приложения. Исключение попадает в catch обработчика пакета в run() на строках 581–607. Для успешного ответа didSucceed остаётся true. txFailure не устанавливается, очередь пуста, вызывается finish() с COMMIT.
3. В src/db/trainingTransaction.ts:210–223 проверка complete замечает незавершённость лишь после успешного COMMIT. Повтор заблокирован, но база уже изменилась. При восстановлении src/db/settings.ts:681–694 выбирает самый ранний rowid. Старый снимок может сохраниться вместе с новым расписанием и историей. Повторный запуск с этими данными не проводился.

Новый тест на поглощённое исключение проверяет только статус unknown у settings-snapshot. Его транспорт не исполняет SQL. Поэтому тест проходит даже при отправке COMMIT для неполной последовательности. Нет проверки всей операции Matched и фактических строк после такого исключения. Риск связан с существующей последовательностью SQL и поведением 6.0.1. Доказательств, что именно diff 05.3.7A впервые ввёл этот риск, нет.

## 2. Второй дефект · потеря текста ошибки миграции

Android SQLitePlugin.java:717–740 возвращает объект с полем message. В lib/sqlite.core.js:29–50 newSQLError может оставить объект обычным объектом. При успешном откате драйвер передаёт его дальше. В src/db/speechDbMigrations.ts:158–162 для значения, не являющегося экземпляром Error, вызывается String(error).

В изолированной проверке создана БД штатными миграциями в памяти. Для проверки формы ошибки после получения v3 выставлена метка v2 и intr переименована в intr_fixture. Это направленная проверка диагностического пути, не полноценная историческая v2. Получены native-подобный объект с message = no such column: intr, code = 0 и ROLLBACK. Наружу вышло `SQLite migration 2 -> 3 failed at step 2: [object Object]`. Контекст шага сохранён, исходный текст и объект потеряны. Новый тест проверяет только префикс. Эта строка мигратора не менялась в diff.

## 3. Идентичность исходников и границы аудита

- Дерево `D:\LocalProjects\GIT\SpeechTrainerAI-0537A`, ветка `stage-05-3-7a-sqlite-promise-contract`, HEAD `82bdf636f46abd670b45e56108c776533acb5c8d`. GitHub ls-remote подтвердил тот же HEAD для stage-05-3-7-runtime-verification-tests в Orudnev/SpeechTrainerAI.
- [ArchitectureDecisionRecord.md из GitHub](https://raw.githubusercontent.com/Orudnev/SpeechTrainerAI/stage-05-3-7-runtime-verification-tests/ArchitectureDecisionRecord.md) прочитан непосредственно по HTTP. 57 171 байт, Git blob `a7a30f3220f9adf6c7b1e551145017004b2d048b` совпал с HEAD и локальным файлом.
- [Архив npm 6.0.1](https://registry.npmjs.org/react-native-sqlite-storage/-/react-native-sqlite-storage-6.0.1.tgz) проверен в памяти по SHA-512 integrity из package-lock.json. Побайтное совпадение с установленными package.json, sqlite.js, lib/sqlite.core.js, platforms/android/src/main/java/org/pgsqlite/SQLitePlugin.java и platforms/android-native/src/main/java/io/liteglue/SQLitePlugin.java. Проверка транзакционного пути относится к org.pgsqlite. В архиве нет .d.ts.
- SHA-256 sqlite.js — `5ea55a8593c98b46e30a34e6f730c0c58371b3a5ff7e5229d23c81c384752267`, lib/sqlite.core.js — `5220157c43c0568c82165805e9abd793aefffaa32bd94e5b48822c81185919e4`, Android org.pgsqlite — `de5a19e07e84214ca25e7fa1ae27faa3b3248b9db1b67501a742c076fe691a5f`.
- Проверен полный git diff от указанного SHA. До аудита было шесть изменённых файлов и один неотслеживаемый отчёт. Других изменений не обнаружено. Production diff ограничен адаптером, обработкой Promise и декларацией. SQL, бизнес-логика, ADR, миграции и архитектурные границы не менялись.

## 4. Проверенные файлы и места вызова

| Файл | Результат |
| --- | --- |
| src/db/speechDb.ts | Единственная обёртка nativeDb.transaction(callback), строки 152–155. Проверены enablePromise, openNativeDb, watchSqlite, initSpeechDb и путь persistMatchedOperationTransaction. |
| src/db/trainingTransaction.ts | runTrainingTransaction:202 принимает решение по Promise, complete и finalized. Отдельная защита ожидания и исполнения. |
| src/types/react-native-sqlite-storage.d.ts | transaction(fn): Promise<[]> соответствует success() без аргументов при включённом Promise API. Тип не запрещает асинхронное тело, которое драйвер не ожидает. |
| __tests__/speechDbMatchedTransaction.test.ts | Spy и ожидание очереди через pending Promise, повторы, BEGIN, COMMIT, ROLLBACK, таймеры и тесты с SQLite. |
| __tests__/speechDbMigrations.test.ts | Тестовый адаптер и два варианта интеграции через установленный JS-драйвер. |
| __tests__/speechDbSettingsSnapshotTransaction.test.ts | Прямые вызовы transaction на строках 116 и 130, writer, spies и моделирование сбоев. |
| Stage 05.3.7A. SQLite Transaction Promise Contract Fix Report.md | Прочитан отдельно как untracked. Сопоставлен с кодом и существующими логами. |
| src/db/speechDbMigrations.ts | migrateSpeechDb:149 — второй production-потребитель, await db.transaction(fn) на каждый шаг. |
| src/db/sqliteTransactionOutcome.ts | Префиксы терминальных ошибок, обработка неизвестной формы. |
| src/db/taskTrainingPersistenceWriter.ts | Маршрутизация Matched, настроек и сложности, преобразование фатального отказа в unknown. |
| src/db/settings.ts, src/application/useStartup.ts | Выбор подтверждённого снимка, распространение фатального отказа запуска. |
| src/application/PersistenceCoordinator.ts | unknown останавливает обработку. Только not-committed позволяет ограниченный повтор. |
| __tests__/speechDbWatchdog.test.ts | Прямые transaction на строках 139 и 164, поздние ответы и fatal. |
| __tests__/sqliteTransactionOutcome.test.ts, __tests__/settingsTaskCursorPersistence.test.ts | Проверки классификатора и заглушка transaction соответственно. |
| ArchitectureDecisionRecord.md, package-lock.json, package.json из node_modules для jest, typescript, react-native, react-native-sqlite-storage и npm | Контракты и версии. Исходники драйвера перечислены в §3. |

Поиск git grep по отслеживаемым TS, TSX и JS не выявил иных production-вызовов transaction, readTransaction или sqlBatch. Вызовы training поступают от taskTrainingPersistenceWriter и persistMatchedOperationTransaction. Внутри transaction используется единственный механизм завершения Promise. За пределами этого метода openDatabase использует явные callbacks и catch для ранней ошибки, tx.executeSql использует callbacks для постановки SQL в очередь. Его декларация void описывает способ использования, а JS-обёртка фактически возвращает Promise. Гарантия для transaction не распространяется автоматически на эти методы.

## 5. Транзакционные сценарии

В sqlite.js:17, 47–76 обёртка добавляет функции ошибки и успеха после переданных аргументов. lib/sqlite.core.js:153 принимает три позиции. Перехват типов аргументов в отдельном процессе подтвердил для старого вызова function, undefined, undefined, function, function. SQL уже дошёл до COMMIT, а Promise остался pending на контрольной отметке 100 мс. Новый вызов передал три функции и разрешился значением []. Штатный v0 → v3 дошёл до версии 3. Нативный Android-путь использует beginTransaction, setTransactionSuccessful и endTransaction. При откате вызывается endTransaction без отметки успеха.

| Сценарий | Цепочка и оценка |
| --- | --- |
| Штатный COMMIT | finish → success() → resolve([]) → complete и finalized → committed. Оснований для повтора нет. При исключении до complete действует дефект §1. |
| SQL-ошибка и успешный ROLLBACK | run → abort → error(txFailure) → reject. В памяти подтверждена идентичность объекта ошибки при запросе несуществующего поля. Для training при finalized и отсутствии complete обычная SQL-ошибка даёт not-committed. Исключение для миграций описано в §2. |
| Ошибка COMMIT | finish.failed → префикс commit → commit-outcome-unknown → writer unknown → coordinator fatal. Нельзя подтвердить активность нативной транзакции из этого ответа. Условие ADR о попытке rollback при остающейся активной транзакции независимо не подтверждено. |
| Ошибка ROLLBACK | abort.failed → префикс roll back → rollback-outcome-unknown → fatal. Автоматического повтора нет. |
| До старта / BEGIN | Нет active или finalized при исключении start → unclassified-outcome. Отдельно, ошибка BEGIN с успешным rollback даёт not-committed. В первом пакете нет бизнес-записей. |
| Неизвестный исход | Нет сообщения, неполная проверка или нет финализации → unknown. finalized устанавливается перед отправкой завершающей команды и отдельно не доказывает откат. Классификация зависит от текста и поведения 6.0.1. |
| Timeout | Таймер 60 с охватывает очередь, затем перевзводится для работы. Отдельный watchSqlite ограничивает миграцию. Приложение получает fatal. Таймер не отменяет SQL и не разрешает внутренний Promise драйвера. |
| Повторный / поздний ответ | Однократность Promise и finish защищают внешний результат. Тест повторяет COMMIT success → failure. Он не доказывает однократность побочных эффектов драйвера при дубликатах промежуточных пакетов или обратном порядке. |

## 6. Тесты и достоверность baseline

Существующие журналы в .gradle/checks0537a/ — before.json, after.json, final.json, target.json, before-jest.log, final-jest.log, red.log, target.log, before-tsc.log, after-tsc.log, final-tsc.log, unit.log и build.log. Для Android дополнительно учтены TEST-*.xml из android/app/build/test-results/testDebugUnitTest. Повторного полного запуска Jest, tsc, Gradle не было.

- В red.log четыре тайм-аута 1800 мс и одно расхождение числа аргументов. В итоговом наборе все шесть новых случаев прошли. Реальная JS-обёртка и очередь сохранены, подменён нативный транспорт. Старый прямой тестовый адаптер сам по себе не воспроизводит дефект. Spy на внешнем db.transaction не видит аргументы нативной обёртки, поэтому существенны ожидание реального Promise и отдельная проверка в памяти.
- Целевые проверки — 119/119. В полном Jest до изменения 525/552, после 531/558. Сравнение мультимножеств (путь, полное имя, статус) показало 0 пропавших или изменённых, 6 добавленных passed. Все 27 именованных падений совпадают, включая кратность. CommandMatcher — 18, CommandAsrController — 9. App.test.tsx и CompareEngineTest.ts в обоих запусках завершились без выполненных тестов.
- before-tsc.log и final-tsc.log совпали побайтно, по 161476 байт и 612 сообщений error TS. SHA-256 `a87eaa2c0d5eefb9e03ed7f82cd64f78c4860910e9133245ef025fc78b6b8bfb`.
- В обоих Jest-логах видны npx.cmd jest --runInBand --ci --json --outputFile. Совпадение результатов подтверждено. Полных независимых снимков Git SHA, окружения, argv TypeScript и дерева зависимостей на момент каждого запуска в этих файлах нет. Общий junction и неизменный lock-файл поддерживают сопоставимость, но не доказывают историческое тождество. На момент аудита Node 26.13.0, npm 11.20.0 по package.json, SQLite 3.54.0, Jest 29.7.0, TypeScript 4.8.4, React Native 0.74.4.
- Не хватает проверки сохранённых эффектов после исключения в успешном callback, проверки полного сообщения и причины миграции, дубликатов промежуточных ответов и проверки состояния реального Android-соединения при ошибке COMMIT. В тестах node:sqlite есть условный skip при отсутствии модуля. В сохранённом прогоне пропусков нет.

**Архитектурный итог.** Для штатного выполнения границы §10.2 и §12 сохранены. §8.2 не выполняется в воспроизведённом сценарии. Защита на уровне возвращаемого статуса не предотвращает уже произошедший частичный COMMIT. Точная вероятность на физическом устройстве не исследовалась. Аудит остановлен без изменения реализации, тестов, ADR и прежних артефактов. Устройство и пользовательские базы не использовались. Единственный новый файл — настоящий отчёт.