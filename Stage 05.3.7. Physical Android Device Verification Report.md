# Stage 05.3.7. Physical Android Device Verification Report

**FAIL · 29.12.2026 · Stage 05.3.7 остаётся открытым.** Оба положительных запуска завершились в fatal. На отрицательной базе Android откатил транзакцию, но ошибка SQL не была передана вызывающему коду. Во всех четырёх запусках зафиксирован SqliteCallbackTimeoutError через 60 с.

| Сценарий | Статус | user_version | Результат SQLite | Состояние App, время UTC+06 |
| --- | --- | --- | --- | --- |
| A · legacy-v0.sqlite | FAIL | 0 → 1 | Зафиксирован только первый шаг | fatal 10:57:56.116 |
| B · mss-v2.sqlite | FAIL | 2 → 3 | Схема и данные v3 корректны | fatal 10:59:53.953 |
| C · blocked-v2.sqlite, VIEW | FAIL | 2 → 3 | Ожидаемая ошибка RENAME на устройстве не возникла | fatal 11:01:25.603 |
| C2 · missing-intr-v2.sqlite | FAIL | 2 → 2 | Ожидаемый SQLITE_ERROR и полный откат подтверждены | fatal 11:03:10.837, причиной стал тайм-аут |

Для C2 проверки отказа SQL, отката, блокировки работы и отсутствия ready прошли. Статус FAIL для полного сценария обусловлен тем, что Promise миграции не завершился ожидаемой ошибкой. Сработала аварийная защита от отсутствия ответа.

## Предварительная проверка

- Репозиторий Orudnev/SpeechTrainerAI. В отдельном клоне выполнен git fetch с GitHub для stage-05-3-7-runtime-verification-tests. FETCH_HEAD и локальный HEAD ветки stage-05-3-7-device-startup-verification совпали с `82bdf636f46abd670b45e56108c776533acb5c8d`.
- Проверены App.tsx, src/application/useStartup.ts, src/db/speechDb.ts, src/db/speechDbMigrations.ts, android/app/build.gradle, ArchitectureDecisionRecord.md §§12.6, 13.3, 13.5. Изменений исходников относительно GitHub нет. Вариант deviceTestDebug существует только в ранее подготовленном локальном diff Gradle. Включается через -PdeviceStartupVerification, использует общий код и Metro. На GitHub базовый applicationId — com.speechtrainerai. Расхождений контракта схемы с ADR при предварительной проверке не обнаружено.
- До запуска в Git присутствовали изменённый android/app/build.gradle и два неотслеживаемых отчёта о проверке устройства и диагностике установки. При этой проверке обновлён только настоящий отчёт. Отдельный прежний Runtime Verification Report ранее не был найден.
- Xiaomi Redmi Note 13, 23129RAA4G, Android 13 API 33, MIUI 14 V14.0.7.0.TNGMIXM, arm64-v8a, пользователь 0. Только `com.speechtrainerai.stage0537test`, UID 10320. Перед A installed=true, stopped=true, notLaunched=true, каталога databases нет. Предыдущие отказы установки и последующий успех описаны в [диагностике](./Stage%2005.3.7.%20Android%20Install%20Restriction%20Diagnosis.md).
- SHA-256 локального app-deviceTest-debug.apk и установленного base.apk совпал — `207d9abbaffab0facdc1d6d076851c4e9dd1c7951d13ab28a328ff522a82ef45`. aapt и unzip -l подтвердили ID, debuggable, arm64-v8a и armeabi-v7a, наличие libvosk.so, libspeechtrainer_jni.so и libhermes.so. В логах подтверждены загрузка JNI и Hermes. До готовности ASR и загрузки модели Vosk startup не дошёл.
- Источники в `D:\tmp\SpeechTrainerAI-TestFixtures-Stage-05.3.7`. Проверены отчёт подготовки, manifest.json (SHA-256 `9774db036bddbbde26c5e8a34e29469e3d88a7f0aad705e79de1411d5fffcb56`), размеры, хеши, DDL, колонки, индексы, строки и PRAGMA обеих баз. Исходные файлы не менялись.

## Изоляция и способ измерения

SQLite.openDatabase в src/db/speechDb.ts:133 использует speechtrainer.db и location default. SQLitePlugin.java:390,414 открывает её через getDatabasePath и Android SQLiteDatabase. Проверенный путь — `/data/user/0/com.speechtrainerai.stage0537test/databases/speechtrainer.db`.

Перед записью проверялись модель, user, package ID, APK, run-as pwd, UID и отсутствие процесса. Файлы передавались бинарным потоком через adb shell -T и run-as в новый каталог. Обратное чтение adb exec-out совпало побайтно с конкретным источником. На этих копиях проверены user_version, integrity_check, foreign_key_check и записи до запуска. Использовался явный компонент тестового пакета с классом com.speechtrainerai.MainActivity.

При подготовке B MIUI запретила pm clear тестового пакета с CLEAR_APP_USER_DATA. Повторных попыток очистки не было. После остановки процесса и сверки хеша каталог databases каждого завершённого запуска перемещался через run-as в completed_A, completed_B или completed_C внутри того же sandbox. Базы независимы, прочие кэши приложения между запусками не очищались. Приложение остановлено. В текущем databases оставлена синтетическая C2. Не запускать вручную в ожидании рабочего режима.

После остановки проверено отсутствие WAL и journal, итоговые файлы прочитаны через run-as. PRAGMA и сравнения выполнены на копиях локальной SQLite 3.49.1. Миграции выполнялись на телефоне реальным драйвером. Android добавил android_metadata с locale ru_RU. Это учтено отдельно от прикладной схемы.

## Проверка результатов

Во всех четырёх случаях до и после запуска integrity_check = ok, foreign_key_check вернул 0 строк. Сохранились обе фразы syn-01 и syn-02, настройки {}, варианты, текст, интервалы и временные метки. На выходе присутствуют sqlite_autoindex_phrases_1(uid) и mssHistory_uid_direction_time(uid,direction,answeredAt). У v0 на входе был только индекс первичного ключа. Временных таблиц phrases_v3 не осталось.

- **A.** Итоговая v1 полностью совпала с эталоном первого шага. В phrases 23 поля, значения dfcltF/R = 4, mssF/R = NULL. Сохранена строка result, история пуста. Следующие два шага не завершены.
- **B.** В phrases 13 целевых полей, удалены 10 устаревших полей. MSS равны (80.25, NULL) и (NULL, 18.75), сложности (1, 3) и (2, 4). Обе строки mssHistory сохранены с rowid и всеми полями. result отсутствует. Сравнение с эталонной v3 прошло.
- **C.** Изолированная копия v2 с CREATE VIEW migration_blocker AS SELECT cntf FROM phrases по __tests__/speechDbMigrations.test.ts. Локальная SQLite при RENAME выдала ошибку и откатилась. На Redmi сохранены v3 и представление со ссылкой на уже удалённую колонку. integrity_check не проверяет пригодность такого представления. Вариант непригоден для гарантированного отказа на этом телефоне.
- **C2.** На новой копии исходной v2 колонка intr переименована в intr_fixture с сохранением данных. После CREATE TABLE phrases_v3 второй оператор INSERT … SELECT не может прочитать intr. Локальная проба подтвердила предсказуемость ошибки. На телефоне запуск сначала ожидал активации экрана. В 11:02:10.824 Android SQLiteLog сообщил `(1) no such column: intr in "INSERT INTO phrases_v3…"`, затем SQLitePlugin зарегистрировал SQLiteException, code 1 SQLITE_ERROR. Две одинаковые копии до остановки и итоговый файл после остановки совпали по SHA-256 `8373f25e88817ce336df2754c544b760f488d58f326dafc6531dfdca286d9f08`. Прикладной DDL, все записи, индексы и версия 2 совпадают с входом. Частичных изменений нет.

## Причина отказа startup

В каждом процессе через отладочный интерфейс Hermes прочитаны состояние React-компонента App и getTaskTrainingFatalState(). Фактическая причина — `SqliteCallbackTimeoutError: SQLite migration outcome unknown after 60000 ms`, operation=migration. В UI зафиксирован Critical application error. Во всех процессах globalThis.dbg отсутствовал, в логах нет Debug API registered. App.tsx:90 регистрирует его только после ready. Штатная работа не началась.

Механизм воспроизведён без изменения production-кода. В src/db/speechDbMigrations.ts:149 вызывается await db.transaction(fn). В src/db/speechDb.ts:152–154 обёртка передаёт nativeDb.transaction(callback, error, success), даже когда оба обработчика отсутствуют. При включённом SQLite.enablePromise(true) обёртка react-native-sqlite-storage 6.0.1 в sqlite.js добавляет обработчики Promise **после** переданных аргументов. Получается пять позиций — fn, undefined, undefined, reject, resolve. SQLitePlugin.prototype.transaction в lib/sqlite.core.js:153 принимает только первые три. SQLite может выполнить COMMIT или ROLLBACK, а вызывающий код продолжает ждать.

Локальная проверка callback-probe.cjs использует реальную Promise-обёртку установленного драйвера и имитацию завершения нижнего уровня. Прямой вызов разрешил Promise при commit и отклонил при rollback. При передаче двух undefined оба Promise остались pending спустя 100 мс. На устройстве через 60 с срабатывает watchSqlite. Это объясняет сохранённую v1 после первого шага A, сохранённую v3 в B и потерю исходной ошибки в C2. Исправление не вносилось.

## Доказательства и тесты

[Локальные материалы](./.gradle/stage0537-device/) находятся в `.gradle/stage0537-device/`. В каталогах A, B, C и C2 сохранены adb.txt, start.txt, startup.log по UID, system.log по пакету, hermes.jsonl, ui.json, before.sqlite, speechtrainer.db, before.json, after.json и comparison.json. Для C2 также сохранены live.sqlite и live.json. В A первая попытка чтения Hermes вернула ошибку выражения, следующая дала состояние App. comparison.json сравнивает с эталоном **фактически достигнутой** версии, а не с критерием успеха startup. В корне находятся отрицательные базы, вспомогательные скрипты, probe.txt и metro.log.

### Ранее выполненные регрессии

Сравнение с выгруженными через git archive исходниками и тестами HEAD при одинаковых node_modules.

- TypeScript `tsc --noEmit` — 612 ошибок в обоих запусках, включая отсутствующие типы Jest. Логи побайтно совпадают.
- Jest `--runInBand --ci` — 525 passed, 27 failed, 552 total. Упали App.test.tsx, CommandAsrController.test.ts, CommandMatcher.test.ts и CompareEngineTest.ts. Список падений совпадает с повторным прогоном baseline. Первый прогон baseline дополнительно дал таймаут 15 с в TaskEditor.apply.test.tsx.
- speechDbMigrations, speechDbStartupMigrationFailure, startup и trainerStartupGate прошли. Новых регрессий в сравнении не выявлено.

При этом прогоне Jest и TypeScript повторно не запускались. Ранее обе сборки assembleDebug и deviceTestDebug прошли. Выполнены git diff --check, проверка APK, четыре запуска, сверка SQLite и изолированная проверка Promise. Metro остановлен, созданный на время проверки adb reverse снят. Production-пакет не запускался, его данные и пользовательские БД не читались. Root, изменения настроек, commit и push не использовались.

**Следующий шаг** — отдельно согласовать исправление передачи аргументов transaction и тест на завершение Promise при commit и rollback. Затем повторить A, B и C2 с новыми копиями исходных баз.
