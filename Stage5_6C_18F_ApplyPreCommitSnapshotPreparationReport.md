> **Historical implementation/contract audit — Stage 04 supersedes its old publication-order conclusions.** This document records analysis of the pre-Stage04 ADR/code. Preserve factual transaction, driver, queue, and recovery observations as historical evidence, but do not use its pre-Stage04 normative conclusions. Current target: publish the runtime transition atomically to AppContext first, enqueue an immutable payload in PersistenceCoordinator, retry the same payload in FIFO without rerunning business effects, and enter fatal shutdown only after bounded retries are exhausted. Ordinary durable-write retries are not TrainingReconciliationCoordinator's responsibility. See `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`. Current production conformance remains unverified until separately implemented and audited.

---

# Stage 5.6C.18F — Apply Pre-Commit Snapshot Preparation

## 1. Executive Summary

Apply готовит один неизменяемый снимок B, пока AppContext содержит A. В SQLite уходит сохраняемая часть B. Только подтверждённый COMMIT разрешает заменить A ссылкой на B. Подписчики получают уже опубликованный объект. Затем отдельно обновляется зеркало настроек.

## 2. Previous Apply Sequence

В общей FIFO команда `ApplyTaskUseCase.execute` проверяла отмену и актуальность, затем вызывала `TaskManager.commitProjection`. Менеджер строил список задач и ожидал `TaskSnapshotRepository.persist` → `persistTaskSettingsSnapshot` → `saveTaskSettingsProjectionToDb` → `writeSettingsSnapshot`. Направление для JSON бралось из настроек.

После COMMIT оставались поиск задачи, `makeSnapshot` с копированием и замораживанием, проверка активного контекста, `TrainingController.resolvePhraseSelectionForCurrentDirection`, создание объекта с phraseUid и `AppContextStore.publishAppliedSnapshot` с проверкой и повторной подготовкой данных. Ошибка между записью и присваиванием могла оставить A в памяти при сохранённом B. После публикации вызывался `publishAppliedCompatibilityProjection`.

## 3. New Apply Sequence

1. Внутри той же FIFO Apply проверяет сигнал, наличие A, baseRevision, reverseMode и активность CommandContext.
2. `commitProjection` синхронно вызывает `prepareAppliedSnapshot`. До обращения к репозиторию готовы B и ссылка на выбранную задачу.
3. `persist(B.taskList, B.selectedTaskName, context, B.reverseMode)` передаёт данные через прежнюю цепочку настроек. До начала транзакции строится payload. Пока ожидается результат, AppContext содержит A.
4. При committed менеджер возвращает B. Apply вызывает `publishPreparedSnapshot(B)`, затем `publishAppliedCompatibilityProjection(B, context)`. Повторных проверок revision, отмены и выбора фразы между COMMIT и присваиванием нет.
5. После выхода из очереди необязательное действие afterPublication запускается отдельно. Его ошибка передаётся обработчику и не меняет результат Apply.

## 4. Snapshot Preparation Contract

Менеджер проверяет версию и направление, отклоняет пустое, отсутствующее или неоднозначное имя. Для каждой задачи создаёт объект и копии selectedTopics и itemUids. У выбранной задачи применяет параметры projection и сбрасывает indf и indr в ноль. Курсоры остальных задач сохраняются. Массивы, задачи и список замораживаются.

В B входят selectedTaskName, revision A + 1, generation команды и reverseMode из A. Третий аргумент `commitProjection` передаёт функцию выбора phraseUid. Apply всегда использует существующий TrainingController, который читает уже подготовленный список и сброшенный курсор. После заполнения phraseUid замораживается сам B. Для прежних вызовов с двумя аргументами сохранён phraseUid = null.

Репозиторий принимает readonly-список и необязательное направление. При явном направлении адаптер использует этот список без повторной нормализации и явно задаёт reverseMode, даже если зеркало устарело. Проверенное имя присутствует в списке и сохраняется без замены. Без направления остаётся прежняя обработка. В appSettings попадают список с курсорами, имя и направление. revision, commandGeneration и phraseUid существуют в памяти и сохраняют значения благодаря публикации того же объекта. Отдельных полей SQLite для них не добавлено.

## 5. AppContext Publication Contract

Предусловие `publishPreparedSnapshot` — вызывающая сторона передаёт глубоко замороженный снимок. Операция завершается присваиванием `this.snapshot = preparedSnapshot`. Метод не проверяет содержимое, не копирует данные и не вызывает freeze. Прежние методы публикации сохранены.

Список получателей заменяется при изменении подписок. Обход после присваивания использует стабильную ссылку. Синхронные исключения каждого подписчика и сбой диагностического вывода изолированы. Остальные подписчики получают B.

## 6. Compatibility Mirror Behavior

Зеркало обновляется после уведомлений через `TaskSnapshotRepository.publishApplied` и `publishAppliedTaskSettings`. Отдельная проверка владельца относится к зеркалу. Настройки используют уже замороженный список и имя, обновляют счётчики подтверждения. Читатели задач получают защитные копии. Прежний API publish сохранён.

При `applied-mirror-publication-failed` AppContext уже содержит B, SQLite содержит сохраняемую часть B. Ошибка относится только к зеркалу, которое может устареть. Она не превращается в `persisted-publication-failed`. Компенсации, повторной записи и отката AppContext нет.

## 7. Persistence Outcome Preservation

| Исход | AppContext | Результат |
| --- | --- | --- |
| committed | B даже при поздней отмене | applied либо отдельная ошибка зеркала при штатной публикации |
| not-committed | A | failed / not-committed либо cancelled при отмене |
| unknown | A | failed / unknown, без запуска generic reconciliation |

Отмена до выполнения команды исключает запись и публикацию. Обработка ApplyPersistenceUnknownError остаётся внутри команды. При unknown фактическое состояние БД неизвестно. Гарантии возврата в A через ROLLBACK нет. Тело `writeSettingsSnapshot`, схема, очередь, Matched, generic recovery и ADR не изменены.

## 8. Tests and Verification

- Целевой Jest с --runInBand --silent --runTestsByPath прошёл 135 тестов в 12 наборах. Проверены applyTaskUseCase, appContextTaskSnapshot, settingsTaskCursorPersistence, taskManager, TrainingController, TaskEditor.apply, trainingCommandQueue, SetTrainingDirectionUseCase, MatchedOperationUseCase, speechDbMatchedTransaction, taskBuilder и trainerTaskSubscription.
- Тесты сравнивают ссылки до и после ожидания, меняют исходные массивы, проверяют freeze, оба направления, пустой список, порядок вызовов, отмену, исключения подготовки и подписчиков, исходы записи и отсутствие reconciliation. Тест адаптера проверяет JSON INSERT при расхождении направления с зеркалом и единственную транзакцию DELETE/INSERT при ошибке зеркала.
- Полный Jest с доступом к облачным данным прошёл 246 тестов из 273, 35 наборов из 42. В CommandMatcher и CommandAsrController упали 27 проверок. В phraseSelection и getNextItem отсутствуют импортируемые модули, в getItemAndBuildResult и CompareEngineTest нет тестов, в App.test.tsx Jest не разбирает импорт react-native-linear-gradient. Первичная ошибка fetch в dynamicGrowth при повторе с доступом к сети исчезла.
- `npx tsc --noEmit` завершился с кодом 1. Сравнение по файлу, коду и тексту без позиции не выявило новых диагностик. Остаются, в частности, отсутствующие глобальные типы Jest и прежняя несовместимость readonly в TaskSnapshotRepository.persistCursor.
- `git diff --check` прошёл. Android assembleDebug не запускался. Изменены только TypeScript, тесты и отчёт, конфигурация сборки и нативный код не затронуты.

## 9. Remaining Risks

**До COMMIT** теперь обрабатываются ошибки проверки контекста Apply, выбора фразы, поиска задачи, копирования и замораживания B. При сбое подготовки репозиторий не вызывается. Ошибки открытия БД, сериализации и самой транзакции остаются возможны.

**После COMMIT** остановка процесса до присваивания всё ещё возможна. SQLite и память не образуют общую транзакцию. Защитный результат persisted-publication-failed сохранён для исключительного сбоя самой операции публикации, проверенного подменой метода. Ошибки подписчиков, зеркала и последующих действий обрабатываются раздельно. Новая операция доверяет подготовителю, поэтому будущие вызывающие стороны обязаны обеспечить неизменяемость до вызова. SQL проверен на управляемом адаптере Jest, без реального сбоя устройства.

## 10. Changed Files and Commit

Отдельный коммит `Stage 5.6C.18F: prepare immutable Apply snapshot before persistence` поверх `acc85c95599f27c0ba3fa1e13befc4812b3480a2`. SHA коммита с этим отчётом доступен через `git log -1 --format=%H -- Stage5_6C_18F_ApplyPreCommitSnapshotPreparationReport.md`.

- `src/application/ApplyTaskUseCase.ts`
- `src/application/TaskManager.ts`
- `src/application/AppContext.ts`
- `src/application/TaskSnapshotRepository.ts`
- `src/db/settings.ts`
- `__tests__/applyTaskUseCase.test.ts`
- `__tests__/appContextTaskSnapshot.test.ts`
- `__tests__/settingsTaskCursorPersistence.test.ts`
- `Stage5_6C_18F_ApplyPreCommitSnapshotPreparationReport.md`
