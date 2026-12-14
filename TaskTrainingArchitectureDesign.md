# Архитектурный анализ TaskManager, TrainingController и SpeechOrchestrator

## 1. Основа анализа

- Ветка: `master`
- HEAD при первоначальном анализе: `7c9f82fc4875cc0252ae0ab5c80068779cf8f77e`
- HEAD при предыдущем уточнении: `071b510928f9be3e35f63bba16d58feaa08ea034`
- HEAD при текущей редакции: `c68aa277f4ed50f314e8f25366c5b51fe70a16e9`
- Перед текущей редакцией в рабочем дереве уже был изменён этот документ; его существующее содержимое сохранено. Других файлов с изменениями не обнаружено.
- Проверены изменения после `071b510` до текущего HEAD: в Git history изменялся только `TaskTrainingArchitectureDesign.md`; исходники и ключевые cursor tests не изменялись. Дополнительно повторно проверена согласованность самого документа.
- В этой доработке изменяется только данный документ.

## 2. Краткий вывод

В проекте уже есть полезные независимые части: `CreateTask` и чистые операции отбора находятся в `src/helpers/getNextItemUid.ts`; сохранение проекции курсора с cancellation-aware транзакцией реализовано в `src/db/settings.ts`; `speakAndListen` вынесен в `src/speech/flow/speechOrchestrator.ts`; ASR имеет отдельный сервис с `engineId`/`sessionId` и маршрутизацией результатов. Их следует сохранить и оформить более явными границами.

При этом владение task/training state распределено между settings singleton, helper-функциями и React. Наиболее существенные расхождения с целевой архитектурой:

1. `getItemUid('next')` напрямую меняет глобальный cursor, а `handleMatched` затем сохраняет общий settings snapshot без transactional cancellation. Это обход persistence-aware `advanceTaskCursorIfActive`.
2. `advanceTaskCursorIfActive` при ошибке persistence сообщает ошибку, но всё равно продвигает память. Такой fallback прямо зафиксирован тестом для текущего Skip Phrase поведения, но не подходит как единая гарантия cursor transition без явной политики.
3. `TaskEditor` одновременно реализует draft/preview, формирует task items, читает task list из глобальных settings для ErrorItems, сохраняет/выбирает активный task и реализует бизнес-операцию ErrorItems. `SpeechTrainerPhrase` импортирует её из UI-модуля.
4. `SpeechTrainerPhrase` владеет текущей фразой по `phraseIndex`, phase, matched/Next transitions и запускает речевую операцию. `TrainerActions` получает Next через callback из React ref.
5. Apply сейчас меняет память settings до записи в БД. Ошибка записи не откатывает состояние; нет координации активной речевой операции, параллельных Apply или позднего ASR результата.
6. Settings API возвращает mutable ссылки на внутренний store. Изменение полученного `taskList` или task объекта меняет состояние без `setAppSettingValue`.
7. Полный `saveAppSettingsToDb()` сериализует весь singleton и выполняет `DELETE` + `INSERT` вне одной явной транзакции. Task-only запись не должна подменять несвязанные настройки устаревшим snapshot.

Нужен последовательный рефакторинг небольшими этапами. Сначала следует зафиксировать существующую семантику cursor и persistence, затем ввести TaskManager как единственный фасад изменений task state; после этого выделять TrainingController и подключать UI/commands. `SpeechOrchestrator` уже выделен и не требует переноса в TrainerActions.

## 3. Текущая архитектура и доказательства

### 3.1. Task model, формирование и курсоры

`LearnTask` в `src/helpers/getNextItemUid.ts` содержит `name`, `selectedTopics`, лимиты, `itemUids`, `indf`, `indr`. Это одновременно конфигурация, сформированный список элементов и execution progress. `getNextTaskCursor(task, reverse)` берёт активный cursor (`indr` при reverse, иначе `indf`), прибавляет один и циклически переходит к нулю. Сам reverse не разворачивает `itemUids`: направление выбирает отдельный cursor, а преобразование текста элемента производится через `toReverse` в тренажёре.

`GetLearnTaskUid(task, reverse)` возвращает `itemUids[activeCursor]`; `getTaskItemIndex` разрешает этот uid в текущий массив загруженных `SpItem`. Индекс текущей фразы, следовательно, производен от uid и может стать неверным при изменении списка загруженных items.

В `projectTaskCursor` строится копия списка с новым активным cursor. `advanceTaskCursorIfActive` проверяет отмену, рассчитывает проекцию, вызывает persistence и лишь затем применяет cursor к живому task. Но при исключении persistence вызывает `onPersistenceError` и продолжает к мутации, если операция не отменена. Текущие тесты `taskCursorAdvance.test.ts` прямо ожидают продвижение после ошибки. Параллельные вызовы из одного cursor также оба могут сохранять одну и ту же следующую позицию; это не двойной шаг, но не сериализованное подтверждение переходов.

`getItemUid('next')` использует глобальные настройки и сразу мутирует `indf`/`indr`, затем присваивает тот же список обратно через `setAppSettingValue`. Он не вызывает `saveTaskCursorProjectionToDb`. В `handleMatched` этот путь используется до `saveAppSettingsToDb()`, ошибка сохранения только логируется. Это отдельный путь с другими гарантиями.

### 3.2. Settings/persistence

`src/db/settings.ts` хранит settings в модульном массиве `AppSettings`. `getAppSettingValue` нормализует форму значения, но возвращает сам объект/массив. `getSelectedTask` и `getSelectedTaskTopics` также возвращают внутренние task/topic ссылки. Потребитель может мутировать `taskList`, task или topics в обход setter и менеджера.

`saveTaskCursorProjectionToDb(projectedTaskList, isCancelled)` сохраняет settings snapshot через `writeSettingsSnapshot`, не меняя cursor в памяти перед persistence. Транзакция проверяет отмену между DELETE/INSERT; в отдельном race после native commit запускается восстановительная запись предыдущего списка. Однако snapshot формируется из текущих прочих settings в момент вызова и сериализует их все. Параллельные несвязанные изменения всё ещё требуют единого координатора записи/актуального snapshot.

`saveAppSettingsToDb()` отдельно выполняет DELETE и INSERT всего settings JSON без оборачивания этих двух запросов в транзакцию. Он используется не только для task: `Settings`, `BarChart`, debug API, TaskEditor и тренажёр. TaskManager не должен незаметно заменить остальные settings устаревшими значениями; рекомендуется общий settings repository с сериализацией записей и точечными patch операциями, сохраняя атомарный формат существующего JSON.

`applyAppSettingsPayload` заменяет настройки в памяти и нормализует `taskList`/selected name. Это используется cloud sync, который после этого вызывает `saveAppSettingsToDb`. У TaskManager при такой внешней замене должна быть явная команда `replaceFromExternalSnapshot`/`reload`, иначе его кэш устареет. Это же относится к загрузке settings из БД.

### 3.3. TaskEditor и ErrorItems

`src/components/TaskEditor.tsx` содержит функции `buildTaskItems`, `updateTaskDraft`, `calculateTaskEditorTableData`, загрузку/запись настроек, сброс курсоров и UI. `buildTaskItems` для обычного task фильтрует items по topic; для ErrorItems напрямую читает глобальный `taskList`, находит task с `ErrorItems` и фильтрует его uid. `CreateTask` использует `Date.now()` внутри, поэтому расчёт не детерминирован входами.

`applyTaskPreview` присваивает draft в `taskList` и `selectedTaskName` settings singleton, затем сохраняет. Это означает, что выбор другого task в dropdown, пересчёт preview и локальный draft уже имеют смешанные понятия выбранного/активного task. Сбой записи оставляет новый list активным в памяти. `saveTaskAs` аналогично обновляет локальное selected name и сохраняет через тот же путь.

`reloadTaskPreview` загружает `loadedItems`, вызывает `setAllItems(loadedItems)`, но в том же async callback передаёт прежнее замыкание `allItems` в `calculateTaskEditorTableData`. Это подтверждённая проблема stale state. При проектировании вычисление должно брать локальный `loadedItems`.

`addItemToErrorTask` и константы `ErrorItemsTask`/`ErrorItemsTaskTopic` экспортируются из TaskEditor, мутируют `taskList` напрямую и сохраняют полный settings snapshot. `SpeechTrainerPhrase` импортирует бизнес-операцию из React-компонента — направление зависимости неверно.

### 3.4. Training и speech

`src/components/SpeechTrainerPhrase.tsx` хранит `items`, `phraseIndex`, `phase`, last ASR result, listening timestamp, сравнение ответа, переходные refs и счётчики. На загрузке вызывает `syncCurrentTaskItem`, которая берёт task из глобального settings и преобразует uid в phrase index. Изменение `reverseMode` инициирует эффект синхронизации, но само значение читается синхронно из settings store, не через наблюдаемый application API.

`handleMatched` выполняет предметную работу: сохраняет результат фразы, обновляет items, проигрывает feedback, изменяет cursor вызовом `getItemUid('next')`, сохраняет настройки и выставляет новый phraseIndex. `handleNextPhrasePress` использует другой путь — `advanceTaskCursorIfActive` — затем меняет phraseIndex. Это дублированная логика с разными гарантиями persistence.

`TrainerActions` — React-independent класс, но `nextPhrase` в его dependencies — внешний callback. `SpeechTrainerPhrase` связывает его с React через `nextPhraseHandlerRef`. Так action facade фактически зависит от UI владельца алгоритма.

`src/speech/flow/speechOrchestrator.ts` уже изолирует последовательность stop ASR → prepare engine/audio capture → TTS → start ASR. Он принимает cancellation predicate и возвращает `AsrSessionIdentity | null`. Сохранить границу и использовать этот orchestration API из TrainingController/речевого порта.

ASR механизмы расположены в `src/speech/asr/AsrService.ts`, `AsrEventRouter.ts`, `AsrSessionRegistry.ts`, `types.ts`; результаты тренировки пропускаются `handleTrainingAsrResult` только для роли `training`, а registry проверяет engine/session/role. `SpeechTrainerPhrase` дополнительно проверяет `AsrService.isActiveSession`. Lifecycle generation в компоненте относится к активности страницы/компонента; это не заменяет guard на Apply или конкретную async transition. Новый controller должен инвалидировать continuation своей операции при изменении training state, но продолжать полагаться на существующую идентичность ASR-сессии. Не вводить альтернативный session id.

В репозитории есть тесты ASR lifecycle/session (`AsrServiceLifecycle`, `AsrSessionRegistry`, `AsrEventRouter`), `speechOrchestrator.test.ts`, `trainingAsrResultHandler.test.ts`, `TrainerActions.test.ts`. Отдельной документации по ASR внутренностям среди файлов Markdown не найдено; перечисленные реализации и тесты являются источником правды для этого анализа.

### 3.5. Остальные потребители и composition root

`Score.tsx` берёт reverse mode, выбранные темы и текущий task через settings/helpers. Он должен читать immutable snapshot TaskManager и TrainingController, не менять state. `Settings.tsx` сейчас меняет `reverseMode` через `setAppSettingValue`; переключение проходит только через `SetTrainingDirectionUseCase`, который сохраняет настройку и синхронизирует TrainingController. ASR engine selection продолжает идти в свой settings/service API.

`debugCommands.ts` содержит `synchCloudToLocal`: после получения payload вызывает `applyAppSettingsPayload`, затем сохраняет в БД. Cloud sync должен быть application-level внешним событием, сериализованно принято TaskManager, затем TrainingController должен получить подтверждённое активное task изменение. Команда не должна оставлять старый кэш.

Корневой `App.tsx` сейчас является UI root: запускает `AsrService.initAllEngines`, регистрирует debug API, держит навигацию и рендерит экраны; экземпляры TaskManager/TrainingController там пока не создаются. Целевая сборка сервисов должна происходить в `App.tsx` либо в вызываемом им bootstrap-модуле, но task/training алгоритмы не должны оказаться в App. `handlePageChange` сейчас сохраняет полный settings snapshot при уходе со Settings, что также нужно перевести на repository/facade boundary.

## 4. Карта операций и будущие владельцы

| Текущий API/операция | Текущее место и поведение | Целевой владелец |
|---|---|---|
| `CreateTask` | `helpers/getNextItemUid.ts`, генерация расписания, `Date.now()` внутри | Task domain `buildTaskItems(input, now)` |
| `buildTaskItems` / preview calculation | `TaskEditor.tsx`, включая чтение task list для ErrorItems | Task domain/application; все входы явные: items/topics/error UIDs/limits/reverse/now |
| `taskList`, `selectedTaskName` read/write | `db/settings.ts` singleton; многими компонентами | TaskManager + repository; settings bridge на время миграции |
| `getItemUid('current'/'next')` | `helpers/getNextItemUid.ts`; `next` сразу мутирует глобальный cursor | Read через immutable task snapshot; переход выполняет `AdvanceTrainingUseCase` через TaskManager, инициируется TrainingController |
| `advanceTaskCursorIfActive` | helper + `saveTaskCursorProjectionToDb`; cancellation-aware persistence | TaskManager `advanceCursor(expectedRevision, direction, signal)` с одной политикой ошибки |
| `GetLearnTaskUid`, `getTaskItemIndex` | helper; uid→loaded item index | чистые selector/domain функции; controller хранит `phraseUid`, UI selector вычисляет index |
| Apply / Save as / Reload / draft | `TaskEditor.tsx`, местами заменяет активный state | UI draft + `ApplyTaskUseCase.execute`; TaskManager `saveAs/reload` only within shared queue |
| ErrorItems update | `TaskEditor.tsx`, вызывается тренажёром | `TaskManager.addErrorItem(uid)` |
| matched persistence and transition | `SpeechTrainerPhrase.handleMatched` | TrainingController координирует результат и запрос transition; ResultRepository сохраняет результат |
| manual Next | `SpeechTrainerPhrase.handleNextPhrasePress` | TrainingController `next()` |
| `TrainerActions.nextPhrase` | callback через React ref | DI на TrainingController `next()` |
| `speakAndListen` | `speech/flow/speechOrchestrator.ts` | оставить SpeechOrchestrator; вызвать через порт из TrainingController |
| task stats/current item | `Score.tsx` + settings/helpers | readonly TaskManager/TrainingController snapshots |
| reverse mode | `Settings.tsx`, читается тренажёром и ASR engine selector | `SetTrainingDirectionUseCase`; единственная команда сохраняет setting и синхронизирует controller |
| cloud payload | `debugCommands.ts` вызывает глобальную замену settings | SettingsSync application service → TaskManager external replace → TrainingController sync |

Дополнительные места, найденные поиском: `debugCommands.ts`, `Settings.tsx`, `BarChart.tsx`, `Score.tsx`, `SpeechCompare.ts`, `AsrService.ts`, `statistics.ts`. Настройки, не относящиеся к task (`fullAccess`, credentials, chart groupings, ASR model, synonyms и cloud source), остаются вне TaskManager.

## 5. Предлагаемая целевая архитектура

### 5.1. Владение данными

Вводить разделение модели постепенно, не меняя persisted JSON на первом этапе:

```ts
type TaskConfig = Pick<LearnTask,
  'name' | 'selectedTopics' | 'plannedDayItemCount' | 'maxFreshItemCount'>;
type TaskDefinition = TaskConfig & { itemUids: string[] };
type TaskProgress = { indf: number; indr: number };
type TaskSnapshot = TaskDefinition & TaskProgress; // формат совместимости/DTO
```

`TaskSnapshot` в текущем JSON остаётся единственным внешним storage DTO. `TaskManager` владеет иммутабельными клонами и возвращает `Readonly` snapshots (в runtime — новые объекты/массивы или deep freeze в dev). Draft — отдельный объект и не имеет side effect до Apply. Выбранная строка редактора — только локальный выбор draft; она не переключает активный task.

Позже при необходимости repository может нормализовать config/definition/progress в отдельные таблицы. Это необязательно для этой миграции и потребует отдельного решения по схеме; для первого этапа миграция данных не требуется. Legacy payload нормализуется существующими правилами settings.

### 5.2. Предлагаемая структура

```text
src/
  tasks/
    domain/
      LearnTask.ts                 # DTO/model и чистые cursor/build selectors
      buildTaskItems.ts            # планировщик с now и явными входами
    application/
      TaskManager.ts               # владелец списка, active task, draft operations, события
      TaskContracts.ts             # repository, clock, event types
    infrastructure/
      SettingsTaskRepository.ts    # адаптер старого JSON/settings + атомарные операции
  training/
    application/
      TrainingController.ts        # phraseUid, phase, transition, direction, Apply sync
      TrainingContracts.ts         # speech/result/task ports
  speech/
    flow/speechOrchestrator.ts     # существующий orchestration; оставить
    actions/TrainerActions.ts      # facade; next инжектирует controller
  composition/createApplication.ts # опционально, если App.tsx стал бы слишком большим
```

Не заводить абстракцию repository для каждой сущности: достаточно TaskRepository и портов уже имеющихся phrase/result/speech сервисов. React подписывается на snapshot через `subscribe(listener): unsubscribe`; сервисы не импортируют React.

### 5.3. Контракты (эскиз)

```ts
interface TaskManager {
  getSnapshot(): Readonly<VersionedTaskSnapshot>;
  subscribe(listener: () => void): () => void;
  getActiveTaskSnapshot(): Readonly<VersionedTaskSnapshot>;
  selectDraftTask(name: string): TaskDraft;
  createDraft(input: TaskDraftInput): TaskDraft;
  prepareDraft(draft: TaskDraft, expectedRevision: number,
    context: QueueContext): PreparedTaskChange;
  commitPreparedChange(change: PreparedTaskChange, context: QueueContext): Promise<PersistTaskResult>;
  saveAs(draft: TaskDraft, name: string, context: QueueContext): Promise<void>;
  addErrorItem(uid: string, context: QueueContext): Promise<void>;
  advanceCursor(expected: CursorExpectation, direction: Direction,
    context: QueueContext): Promise<CursorPersistenceResult>;
  replaceFromExternalSnapshot(payload: unknown, context: QueueContext): Promise<void>;
  reload(context: QueueContext): Promise<void>;
}

interface TrainingController {
  getSnapshot(): Readonly<TrainingState>; // phraseUid, derived phrase, phase/counters
  subscribe(listener: () => void): () => void;
  start(options?: {signal?: AbortSignal}): Promise<void>;
  stop(options?: {signal?: AbortSignal}): Promise<void>;
  handleAsrResult(event: AsrResultEvent): Promise<void>;
  next(options?: {signal?: AbortSignal}): Promise<CursorResult>; // delegates through injected AdvanceTrainingUseCase port
  onMatched(result: MatchResult, options?: {signal?: AbortSignal}): Promise<CursorResult>;
  captureForApply(): TrainingRecoverySnapshot;
  suspendForApply(snapshot: TrainingRecoverySnapshot, context: QueueContext): Promise<void>;
  restoreAfterFailedApply(snapshot: TrainingRecoverySnapshot, context: QueueContext): Promise<void>;
  syncWithTaskSnapshot(snapshot: ConfirmedTrainingSnapshot,
    context: QueueContext): Promise<SyncResult>; // atomic, idempotent, monotonic revision
}

interface ApplyTaskUseCase {
  execute(draft: TaskDraft, options?: {signal?: AbortSignal}): Promise<ApplyResult>;
  retryPendingReconciliation(): Promise<SyncResult>;
}

interface SetTrainingDirectionUseCase {
  execute(reverseMode: boolean, options?: {signal?: AbortSignal}): Promise<DirectionChangeResult>;
  retryPendingReconciliation(): Promise<SyncResult>;
}

interface AdvanceTrainingUseCase {
  execute(expected: CursorExpectation, options?: {signal?: AbortSignal}): Promise<CursorResult>;
}

interface ErrorTaskCommand {
  addItem(uid: string, options?: {signal?: AbortSignal}): Promise<TaskMutationResult>;
}

interface ApplicationStateCommandQueue {
  getSnapshot(): Readonly<QueueSnapshot>;
  subscribe(listener: () => void): () => void;
  enqueue<T>(kind: StateCommandKind, work: (context: QueueContext) => Promise<T>,
    options?: {signal?: AbortSignal}): Promise<T>;
  commitStateRevision(context: QueueContext): number; // call only after persistence commit
  holdForReconciliation(owner: ReconciliationOwner, revision: number): void;
  retryBlockedCommand(): Promise<SyncResult>;
}

type QueueContext = {
  sequence: number;
  baseStateRevision: number;
  signal?: AbortSignal;
}; // issued for one active command; required for every repository-backed mutation

interface SettingsRepository {
  persistReverseMode(value: boolean, context: QueueContext): Promise<ConfirmedTrainingSnapshot>;
  getConfirmedTrainingSnapshot(context: QueueContext): Promise<ConfirmedTrainingSnapshot>;
}

interface SpeechOrchestrator {
  speakAndListen(text: string, engineId: AsrEngineId,
    isCancelled: () => boolean): Promise<AsrSessionIdentity | null>;
  cancelTrainingOperation(): Promise<void>;
}
```

`VersionedTaskSnapshot` — глубокая immutable копия списка task с active task, `itemUids`, обоими cursor, selected name и монотонной task `revision`. Если reverseMode входит в тот же атомарно подтверждённый settings snapshot, он также включается. В противном случае use case формирует `ConfirmedTrainingSnapshot {taskSnapshot, reverseMode, stateRevision}` из подтверждённых значений. Единственная `ApplicationStateCommandQueue` присваивает `stateRevision` успешным связанным операциям task/cursor/direction; все координаторы используют его для stale comparison. TaskManager остаётся владельцем только task revision/state и не становится владельцем reverseMode.

`syncWithTaskSnapshot(snapshot)` атомарно готовит полное новое training state во временном значении. Revision меньше принятой игнорируется; равная revision возвращает успех без повторного reset; большая revision применяется целиком и становится последней синхронизированной только после успешной подготовки/commit внутри controller. При ошибке предыдущее согласованное training state остаётся неизменным. Возвращается явный `SyncResult = {status:'applied'|'already-current'|'stale'} | {status:'failed', error}`.

`PersistTaskResult` различает `{status:'committed', snapshot}` и `{status:'failed'|'cancelled', error?}`. `CursorPersistenceResult` различает `{status:'advanced', snapshot}` / `{status:'failed', error}` / `{status:'cancelled'}` / `{status:'conflict', currentSnapshot}`. Ни одна неуспешная cursor операция не меняет в памяти cursor или phrase. `PreparedTaskChange` содержит validated draft, base revision и target task; candidate строится заново из актуального snapshot при начале исполнения очередного запроса. `TrainingRecoverySnapshot` содержит прежний `phraseUid`, оба сохранённых cursor values, reverseMode, phase и `wasActive`.

`ApplyResult` имеет три раздельных исхода: `{status:'not-committed', reason:'failed'|'cancelled', error?}`; `{status:'committed', snapshot, trainingSync:'complete'}`; `{status:'committed', snapshot, trainingSync:'pending', syncError}`. `superseded` исключён: FIFO означает, что принятый запрос обрабатывается, не заменяется более новым. `DirectionChangeResult` различает `{status:'not-committed', reason:'failed'|'cancelled', error?}`, `{status:'committed', snapshot, trainingSync:'complete'}` и `{status:'committed', snapshot, trainingSync:'pending', syncError}`. Повторная установка уже подтверждённого направления идемпотентна; запоздавший вызов всё равно проходит FIFO и становится очередным применённым запросом, а не обгоняет более ранний. Публичные методы с изменениями передают cancellation signal; уже начатый commit доводится до однозначного committed/rolled-back исхода, после committed cancellation не маскирует commit.

`ApplicationStateCommandQueue` — одна локальная FIFO очередь для Apply, direction changes, cursor transitions и других команд, меняющих согласованный task/training state. Use cases не создают собственные конкурирующие очереди. `ApplyTaskUseCase`, `SetTrainingDirectionUseCase`, `AdvanceTrainingUseCase` и `ErrorTaskCommand` получают её через DI и помещают в неё полную операцию, включая persistence и controller synchronization/recovery. TaskManager и TrainingController не вызывают друг друга напрямую: controller вызывает injected use case ports; use case взаимодействует с TaskManager и возвращает controller подтверждённый snapshot/result. TaskManager notifications не вызывают методы controller.

### 5.4. События

- TaskManager: `tasksChanged`, `activeTaskChanged`, `taskProgressChanged`, `externalSnapshotApplied`. Направление не является событием TaskManager; `SetTrainingDirectionUseCase` возвращает подтверждённое значение и передаёт его TrainingController.
- TrainingController: публикует единый неизменяемый `TrainingState` snapshot; отдельное событие для каждого поля не требуется.
- SpeechOrchestrator/ASR события остаются в текущем `AsrService` контракте (`engineId`, `sessionId`, `sessionRole`).
- Все подписки возвращают disposer. React подписывается в effect и вызывает disposer при unmount.
- Обычные подписчики получают уведомление и затем читают текущий immutable snapshot. Для критической синхронизации Apply `ApplyTaskUseCase` получает task snapshot из результата commit, компонует его с подтверждённым reverseMode и вызывает idempotent `syncWithTaskSnapshot(confirmedSnapshot)`. TaskManager notification не вызывает controller и не запускает второй параллельный sync. После успешной синхронизации controller публикует TrainingState для UI.
- До синхронизации task snapshot и TrainingState не сливаются UI в видимость «успешно применённой тренировки». TrainingController не публикует частичное состояние; очередь публикует `committed-sync-pending`, а TaskEditor может показать, что task уже сохранён, но синхронизация тренировки ожидает восстановления. Training UI получает новый согласованный state только после успешного `syncWithTaskSnapshot`.

### 5.5. Общая сериализация команд и очередь Apply

`ApplicationStateCommandQueue` — единственная локальная FIFO очередь для `ApplyTaskUseCase`, `SetTrainingDirectionUseCase`, `AdvanceTrainingUseCase`, `ErrorTaskCommand` и прочих команд, меняющих связанный task/training state. Запрос принят в момент, когда очередь синхронно назначила ему sequence/position и добавила в FIFO; этот порядок определяет очередность исполнения.

Очередь выполняет одну полную операцию до однозначного результата, включая persistence, controller synchronization/recovery и reconciliation bookkeeping. Следующая операция не начинает side effects до завершения предыдущей. В начале обработки каждый queued draft валидируется заново относительно последней подтверждённой revision; конфигурация остаётся переданным draft, а task progress/settings берутся из свежего snapshot. Ошибка одного work item возвращается как его результат, освобождает очередь и не мешает следующим элементам.

Queued cancellation до старта снимает только этот элемент и возвращает `cancelled`; порядок оставшихся не меняется. Для выполняющейся операции signal проверяется на безопасных границах. Repository доводит уже начатую запись до однозначного commit/rollback; если commit состоялся, результат сообщает committed и выполняет sync/reconciliation, даже если вызывающий UI отменил ожидание. UI получает `queued/running/committed-sync-complete/committed-sync-pending/not-committed/cancelled` и sequence/позицию ожидания.

Cursor transitions и direction changes используют ту же очередь. `TrainingController.next/onMatched` инициируют transition через injected `AdvanceTrainingUseCase` port; он возвращает подтверждённый snapshot/result, который controller применяет после commit. TaskManager и TrainingController не вызывают друг друга напрямую. Не создаются отдельные очереди, конкурирующие за revision.

## 6. Семантика cursor и reverseMode

1. `indf` — текущая позиция прямого прохода; `indr` — текущая позиция обратного прохода. На текущей реализации reverse меняет выбор cursor и ориентацию вопрос/ответ, но не порядок `itemUids`.
2. `getNextTaskCursor` трактует cursor как текущий элемент: следующий — `cursor + 1`, wrap к `0`. «Первая фраза» нового задания — `itemUids[0]` независимо от направления; reverse выбирает `indr` и меняет ориентацию вопрос/ответ, но не выбирает последний uid и не разворачивает массив.
3. На Apply новый `itemUids` берётся из draft preview. Оба курсора устанавливаются в 0; пустой список также использует 0 как inert cursor. TaskManager валидирует boundary при загрузке/external replacement: непустой task требует целочисленные cursors в `[0, length-1]`; некорректный snapshot не активируется, а возвращает validation error и требует явного reload/repair. Обычный cursor transition не исправляет ошибочное состояние скрытой мутацией.
4. Controller хранит `phraseUid`; загруженный индекс вычисляет selector `findIndex`. Если uid не найден после обновления массива, состояние разрешается через TaskManager-confirmed current cursor, не через устаревший index.
5. `SetTrainingDirectionUseCase` сериализуется с cursor transition. По текущему поведению при переключении направления выбирается uid на сохранённом cursor другого направления, а не сохраняется текущий uid. Это сохраняет существующую семантику двух независимых прогрессов. UI, ASR engine selection и TrainingController получают одно подтверждённое значение reverse mode.
6. Требуется продуктово решить: должно ли изменение направления выбирать противоположный сохранённый cursor (текущее поведение), либо сохранять текущую фразу и переставлять только ориентацию; также что делать с cursor при удалении/переформировании `itemUids` вне Apply.

### Единый cursor transition

`TrainingController.next/onMatched` инициируют `AdvanceTrainingUseCase` через injected порт. Use case помещает весь transition в общую FIFO queue, передаёт TaskManager expected task/cursor revision и получает явный persistence result. После commit возвращает controller актуальный snapshot для выбора phraseUid; после failed/cancelled/conflict controller оставляет своё согласованное состояние неизменным. `matched` и UI/voice Next используют этот же путь; Apply использует отдельный coordinated reset с обоими cursor в 0. Безуспешная запись не продвигает cursor ни в памяти, ни в UI.

## 7. Apply: согласованность, отмена и concurrency

### 7.1. Предлагаемый алгоритм

`ApplyTaskUseCase` — отдельный application-level coordinator и единственная точка входа Apply. Он сериализует операции Apply. TaskManager владеет task state/repository, TrainingController — training state/recovery; ни один не импортирует другой. Алгоритм:

1. Получить immutable draft и base revision. До Apply изменения draft не касаются активного state.
2. TrainingController `captureForApply()` возвращает полный `TrainingRecoverySnapshot`: phraseUid, оба cursor values, направление, phase и `wasActive`. Snapshot живёт у coordinator до конца операции.
3. На актуальной revision TaskManager валидирует draft и строит immutable candidate. Если draft был поставлен в очередь до cursor/task update, его конфигурация остаётся пользовательским draft, но cursors и другие persisted поля берутся из последнего подтверждённого snapshot. Удаление выбранного task или иная невалидность возвращает `not-committed/validation-error`, а не `superseded`. В candidate обоим cursor задаётся 0; пустой список допустим.
4. TrainingController `suspendForApply(snapshot)` инвалидирует generation старой операции и отменяет текущие TTS/ASR действия существующим SpeechOrchestrator/AsrService механизмом. Она не меняет курсор и не подтверждает matched. Coordinator ждёт завершения cancellation boundary перед записью.
5. TaskManager `commitPreparedChange(candidate)` сохраняет task list + selected name атомарно в актуальном settings snapshot и только после успешного commit активирует immutable snapshot с новой общей revision. Cursor transitions и direction changes сериализуются той же `ApplicationStateCommandQueue`; transition использует expected revision/cursor и при конфликте возвращает conflict без перезаписи прогресса. Apply reset обоих cursor — намеренная операция на актуальном revision после сериализации.
6. Coordinator получает возвращённый подтверждённый `ConfirmedTrainingSnapshot` непосредственно из commit result. Событие TaskManager служит только уведомлением. Coordinator вызывает `TrainingController.syncWithTaskSnapshot(snapshot)`: идемпотентный вызов игнорирует revision не новее уже применённой, сбрасывает прежний phraseUid и выбирает `itemUids[0]` либо `null` для пустого задания. Тренировка сохраняет прежний active/inactive режим: если она была активна и новый список непустой — после успешного sync запускается новая речь для первой фразы; если была неактивна, речь не стартует; для пустого списка речь не запускается. Это синхронная часть успешного Apply до ответа UI.
7. Если persistence завершился ошибкой/cancellation до commit, TaskManager сохраняет старое active state. Coordinator вызывает `restoreAfterFailedApply(snapshot)`. Controller восстанавливает phraseUid, прежние оба cursor values, направление, фазу и активность. Отменённая ASR session не переиспользуется: если `wasActive`, controller запускает новую речевую операцию с прежним phraseUid, новым operation generation и новой ASR session; иначе остаётся stopped/inactive. Ошибка Apply возвращается UI.
8. Если запись успешна, но `syncWithTaskSnapshot` завершился ошибкой, новое задание остаётся committed. `ApplyTaskUseCase` хранит свой `PendingReconciliation` с последней подтверждённой revision/snapshot и регистрирует себя владельцем barrier в общей очереди. TrainingController сохраняет прежний согласованный state до успешного sync. Перед retry use case читает наиболее новую согласованную revision, поэтому запоздавший retry не применит старое состояние. Retry инициирует явный вызов `retryPendingReconciliation()` (например, от UI или следующего application bootstrap); допускается один bounded immediate retry, но не timer loop/event recursion. `SetTrainingDirectionUseCase` применяет то же правило к committed-настройке направления. Общая очередь хранит один pending barrier/owner и удерживает следующие state commands; recovery control владельца повторяет reconciliation в том же queue slot через `retryBlockedCommand()`. При повторной ошибке UI видит `committed-sync-pending`, controller не публикует частичный state, очередь остаётся остановленной до явного retry. Persistence failure одного запроса, напротив, завершает этот запрос и очередь продолжает следующий элемент.

**Восстановление тренировки** не означает восстановление старой ASR session. Controller владеет snapshot и восстановлением state; coordinator гарантирует вызов правильной ветки; после неудачного persistence, активная до Apply тренировка начинает новый речевой цикл на старом вопросе. Новая операция отличается локальной lifecycle generation, а ASR результаты по-прежнему фильтруются штатными `engineId`/`sessionId` и active-session registry. Результат старой session отклоняется registry; уже доставленный callback дополнительно отсекается старым controller generation.

### 7.2. Инвариант и сложные случаи

- **DB failure после завершённой отмены TTS/ASR:** новое задание не активируется; прежний task и cursor остаются. Controller возвращает прежние phraseUid/direction/phase/active flag. Если active flag был true, произносится прежний prompt заново и стартует новая ASR session; старую сессию не оживлять.
- **TTS/ASR в полёте:** Apply ждёт cancellation boundary/завершение операции, не считает текущую фразу завершённой и не делает cursor advance.
- **Старый ASR result:** `AsrSessionRegistry`/`AsrService.isActiveSession(engineId, sessionId)` остаются первым фильтром. Controller дополнительно проверяет, что capture generation операции совпадает с актуальной тренировкой до обработки matched. Это guard состояния, не замена ASR session identity.
- **Быстрый повторный Apply:** каждый принятый запрос получает FIFO position/sequence и завершается до старта следующего. При persistence failure его результат не ломает очередь, следующий запрос продолжает работу. При committed-sync-pending очередь ставит связанный state command поток на паузу до reconciliation retry, не меняя порядок уже ожидающих запросов.
- **Cursor успел измениться после открытия draft:** на старте Apply candidate строится из draft плюс latest committed task/settings snapshot. Cursor transition, принятый раньше, полностью завершится прежде Apply; принятый позже ждёт. Общая очередь устраняет параллельный конфликт revision внутри процесса, а persistence repository проверяет expected revision на случай внешней замены/cloud sync. Такой конфликт требует reload/rebuild, не перезаписи старого cursor списка.
- **Unsaved full settings collision:** все settings writers должны использовать общую очередь/транзакционный patch repository. Task write не может сериализовать давний копированный AppSettings и потерять, например, новый reverseMode/cloud preference.

### Диаграмма 2. Apply

```mermaid
sequenceDiagram
  actor UI as TaskEditor
  participant UC as ApplyTaskUseCase
  participant AQ as ApplicationStateCommandQueue
  participant TM as TaskManager
  participant TC as TrainingController
  participant SO as SpeechOrchestrator
  participant ASR as Existing ASR session registry
  participant Repo as TaskRepository/settings
  UI->>UC: execute(immutable draft)
  UC->>AQ: enqueue Apply; assign sequence
  AQ-->>UC: execute when prior state command finishes
  UC->>TC: captureForApply()
  TC-->>UC: recovery snapshot (phrase/cursors/direction/phase/active)
  UC->>TM: prepareDraft(draft, current revision)
  TM->>TM: validate + candidate; indf=0, indr=0
  TM-->>UC: prepared candidate
  UC->>TC: suspendForApply(snapshot)
  TC->>TC: invalidate old generation; preserve state snapshot
  TC->>SO: cancelTrainingOperation()
  SO-->>TC: speech stopped; old session is not reusable
  UC->>TM: commitPreparedChange(candidate)
  TM->>Repo: save task list + selected task (atomic)
  alt persistence fails
    Repo-->>TM: error / rollback
    TM-->>UC: persistence error; old active snapshot retained
    UC->>TC: restoreAfterFailedApply(snapshot)
    alt prior training active
      TC->>SO: start new operation for prior phrase
      SO->>ASR: new sessionId
    else prior training inactive
      TC->>TC: restore inactive phase/state
    end
    UC->>AQ: finish failed request; continue FIFO
    UC-->>UI: not-committed + prior state
  else commit succeeds
    Repo-->>TM: committed
    TM->>TM: activate task revision; publish notification
    TM-->>UC: committed immutable task snapshot
    UC->>AQ: assign next shared stateRevision
    UC->>TC: syncWithTaskSnapshot(confirmed snapshot)
    alt synchronization fails
      UC->>UC: retain PendingReconciliation(snapshot, revision)
      UC->>TC: one bounded idempotent retry
      alt retry succeeds
        TC-->>UC: synchronized
        TC->>TC: clear old uid; choose first phrase or null
        opt training was active and phrase exists
          TC->>SO: start new operation for first phrase
          SO->>ASR: new sessionId
        end
      else retry still fails
        UC->>AQ: hold FIFO at committed-sync-pending
        UC-->>UI: committed; reconciliation pending
      end
    else synchronized
      TC->>TC: clear old uid; choose itemUids[0] or null
      opt training was active and phrase exists
        TC->>SO: start new operation for first phrase
        SO->>ASR: new sessionId
      end
    end
    opt sync complete
      UC->>AQ: release queue slot; continue FIFO
      UC-->>UI: committed + synchronized
    end
  end
```

Отмена речи предшествует persistence, но является подготовкой, не logical commit. Старый state snapshot сохраняется до отмены. При провале записи новая ASR session запускается на той же старой фразе; повторное произнесение prompt допустимо.

## 8. Целевые зависимости и речевой поток

`TaskManager` зависит от `TaskRepository`, domain функций, clock и event publisher. `TrainingController` зависит от phrase/result ports, SpeechOrchestrator и `AdvanceTrainingUseCase`/`ErrorTaskCommand` application ports; он получает task snapshots/transition results как значения, но не импортирует TaskManager и не обращается к repository. `ApplyTaskUseCase` получает TaskManager и TrainingController порты и единолично координирует Apply. TaskManager никогда не вызывает controller и не импортирует его. `SetTrainingDirectionUseCase` получает SettingsRepository и TrainingController; reverseMode не имеет параллельных setter команд.

`TrainerActions` получает `TrainingController.next` и другие действия через constructor DI. `SpeechOrchestrator` не знает о TaskManager, TrainingController или React. React не передаёт callbacks внутрь application services, а вызывает сервисы и рендерит подписанные snapshots.

### Диаграмма 1. Целевая архитектура

```mermaid
flowchart LR
  TE[TaskEditor UI] -->|method: draft| TM[TaskManager]
  TE -->|method: execute draft| AU[ApplyTaskUseCase]
  AU -->|prepare / commit| TM
  AU -->|capture / suspend / restore / sync| TC[TrainingController]
  SU -->|confirmed direction| TC
  AQ[ApplicationStateCommandQueue] -.->|FIFO serializes| AU
  AQ -.->|FIFO serializes| SU
  AQ -.->|FIFO serializes| AX[AdvanceTrainingUseCase]
  AQ -.->|FIFO serializes| EX[ErrorTaskCommand]
  SU -->|persist setting| SettingsRepo[(SettingsRepository)]
  SP[SpeechTrainerPhrase UI] -->|method: next / start / stop| TC[TrainingController]
  SP -->|subscribe: TrainingState| TC
  TE -->|subscribe: task snapshot| TM
  TC -->|intent via injected port| AX
  AX -->|advance(expected revision)| TM
  EX -->|record error item| TM
  TM -->|committed immutable snapshot| AU
  AX -->|transition result + snapshot| TC
  TM -->|notification: tasksChanged| subscribers[Task snapshot subscribers]
  TM -->|repository calls| Repo[(TaskRepository / settings)]
  TC -->|speech port| SO[SpeechOrchestrator]
  SO -->|TTS / ASR / AudioCapture| ASR[Existing speech services]
  ASR -->|events: engineId + sessionId| SO
  TA[TrainerActions facade] -.->|DI: controller port| TC
  TA -->|method: next| TC
  App[App.tsx composition root] -.->|constructs/injects| TM
  App -.->|constructs/injects| TC
  App -.->|constructs/injects| SO
  App -.->|constructs/injects| TA
  App -.->|constructs/injects| AU
  App -.->|constructs/injects| SU
  App -.->|constructs/injects| AQ
  App -.->|constructs/injects| AX
  App -.->|constructs/injects| EX
```

Сплошные стрелки — вызовы/подписки; пунктир — создание и dependency injection.

### Диаграмма 3. Единое изменение cursor

```mermaid
sequenceDiagram
  participant Caller as UI / ASR matched input
  participant TC as TrainingController
  participant AX as AdvanceTrainingUseCase
  participant AQ as ApplicationStateCommandQueue
  participant TM as TaskManager
  participant Repo as TaskRepository
  participant UC as ApplyTaskUseCase
  Caller->>TC: matched / Next intent
  TC->>AX: execute(expected task + revision)
  AX->>AQ: enqueue transition
  AQ-->>AX: execute in FIFO order
  AX->>TM: advanceCursor(expected task + revision)
  TM->>TM: project next cursor
  TM->>Repo: persist projection
  alt write failed/cancelled
    Repo-->>TM: failure
    TM-->>AX: explicit failed/cancelled result
    AX-->>TC: no committed snapshot; keep current phrase/cursor
  else committed
    Repo-->>TM: committed
    TM->>TM: commit immutable task snapshot + publish notification
    TM-->>AX: confirmed versioned task snapshot
    AX->>AQ: assign stateRevision
    AX-->>TC: confirmed training snapshot/result
    TC->>TC: resolve phraseUid / phraseIndex
    TC-->>Caller: transition complete
  end
  Caller->>UC: Apply(draft), separate path in same queue
  UC->>AQ: enqueue Apply
  AQ-->>UC: execute after prior command
  UC->>TM: prepare + commit reset (indf=0, indr=0)
  TM->>Repo: persist task and cursors
  Repo-->>TM: committed
  TM-->>UC: immutable versioned snapshot
  UC->>TC: syncWithTaskSnapshot(snapshot); clear old uid
```

Cursor persistence выполняется TaskManager repository boundary. Изменение в памяти и новый phraseUid видимы только после commit. Ошибка/отмена возвращает явный результат без изменения cursor, phrase и controller snapshot. Apply — отдельный coordinated reset command: оба cursor становятся 0 только после commit. Событие не является единственным путём передачи значения: вызывающий получает versioned snapshot из результата команды или повторно читает его.

### Диаграмма 4. Речевая операция и отмена

```mermaid
sequenceDiagram
  participant TC as TrainingController
  participant SO as SpeechOrchestrator
  participant TTS as TtsCoordinator
  participant ASR as AsrService / existing registry
  TC->>TC: capture operation generation g
  TC->>SO: speakAndListen(question, engineId, isCancelled(g))
  SO->>ASR: stop session / prepare engine / AudioCapture
  SO->>TTS: speakAndWait(question)
  SO->>ASR: startSession(engineId)
  ASR-->>TC: result(engineId, sessionId, role=training)
  TC->>ASR: validate existing active engineId/sessionId
  TC->>TC: validate operation generation g and phraseUid
  Note over TC,ASR: Apply/stop invalidates g and cancels speech; stale result/continuation is ignored
```

ASR engine/session registry, event routing и lifecycle считаются существующей подсистемой; детали следует сверять с `src/speech/asr/*` и тестами `AsrServiceLifecycle`, `AsrSessionRegistry`, `AsrEventRouter`.

## 9. Reverse mode и настройки

Единственная публичная команда — `SetTrainingDirectionUseCase.execute(reverseMode)`. Настройка остаётся app setting, а не полем TaskManager. Use case сериализуется с Apply и cursor transition общей `ApplicationStateCommandQueue`. После попадания в FIFO запросы направления обрабатываются в порядке поступления; повторное значение сравнивается с подтверждённым значением на старте обработки и становится no-op sync без сброса cursor. Сначала SettingsRepository сохраняет направление, затем use case получает подтверждённый training snapshot/revision и вызывает `syncWithTaskSnapshot`. При ошибке persistence старое направление остаётся активным; если речевая операция уже была отменена, controller восстанавливает прежнее состояние и при прежней активности запускает новый old-direction цикл. После commit при sync failure reverseMode остаётся committed, старое согласованное training state не меняется, use case сохраняет pending snapshot/владельца barrier и retry/reconciliation следует общему механизму; committed setting не откатывается.

При неактивной тренировке controller сохраняет inactive phase и после подтверждённой записи разрешает phraseUid по cursor нового направления, но не запускает речь. При активной тренировке use case сначала сохраняет recovery snapshot и отменяет текущую речевую операцию, поскольку изменятся вопрос/ответ и потенциально ASR engine; после persistence controller выбирает отдельный сохранённый cursor `indr`/`indf`, разрешает новую phraseUid и запускает новую операцию. Текущий phraseUid автоматически не переносится между направлениями. Отменённая session не переиспользуется. Если setting persistence падает, восстанавливается старая phrase/direction; если тренировка была активна — запускается новая речевая операция с прежней настройкой. Запоздавшее пользовательское переключение не обгоняет ранее принятое FIFO изменение.

Направление не разворачивает `itemUids`: текущий тренажёр использует `toReverse(rawItem)` для ориентации пары, а индекс получает через выбранный cursor. Выбор cursor и разрешение phraseUid выполняет только TrainingController по одному подтверждённому `reverseMode`; остальные компоненты получают snapshot.

### Диаграмма 5. Изменение reverseMode

```mermaid
sequenceDiagram
  actor UI as Settings
  participant UC as SetTrainingDirectionUseCase
  participant AQ as ApplicationStateCommandQueue
  participant Repo as SettingsRepository
  participant TC as TrainingController
  participant SO as SpeechOrchestrator
  UI->>UC: execute(reverseMode)
  UC->>AQ: enqueue direction change
  AQ-->>UC: execute in FIFO order
  UC->>UC: if already confirmed, return idempotent success
  UC->>TC: capture prior state
  opt training active
    UC->>TC: suspend
    TC->>SO: cancel current speech operation
  end
  UC->>Repo: persist reverseMode
  alt persistence fails
    Repo-->>UC: error; old setting retained
    UC->>TC: restore old phrase/direction/phase
    opt was active
      TC->>SO: start a new old-direction operation
    end
  else persisted
    Repo-->>UC: confirmed direction
    UC->>TC: syncWithTaskSnapshot(confirmed training snapshot)
    alt synchronization succeeds
      TC->>TC: select saved indr/indf; resolve phraseUid atomically
      opt was active
        TC->>SO: start new operation for selected phrase
      end
      UC->>AQ: release queue slot
    else synchronization fails
      UC->>UC: retain committed snapshot for reconciliation
      UC->>AQ: hold FIFO until explicit retry succeeds
    end
  end
```

Для неизменяемости task state: `getAppSettingValue('taskList')` временно возвращает deep clone для массивов/объектов и setter клонирует input. Долгосрочно task ключи доступны только repository/TaskManager; generic settings API исключает `taskList`/`selectedTaskName` из публичного write type либо помечается deprecated. Чтение прочих scalar settings остаётся без изменений. Совместимость persisted JSON сохраняется: имена полей и legacy selected task normalization прежние.

Cloud sync обрабатывает payload через один `SettingsSyncService`: валидирует/нормализует payload, сериализованно записывает полный snapshot, после commit вызывает TaskManager `replaceFromExternalSnapshot`, затем TrainingController синхронизируется по той же Apply-like правилам. Если облако меняет неактивные настройки, сохранить phrase/cursor можно; если active task/reverse меняется — продуктовая политика должна быть явной. Нельзя сперва менять глобальный singleton, а потом пытаться уведомить кэш.

## 10. TaskEditor / ErrorItems / функции построения

- Разделить `TaskDraft` от `LearnTask`. Любое изменение slider/topic/selection меняет только локальный draft; выбор dropdown выбирает объект draft, не выбранный активный task.
- `TaskManager.preview(draft, {now})` или чистая функция `buildTaskItems(input)` принимает `items`, task config, `errorItemUids`, confirmed `reverseMode`, `now`. Ни чтения settings, ни React, ни `Date.now()` внутри domain logic.
- Инжектировать `Clock.now()` в TaskManager/use case и `CreateTask`-замену; один `now` передавать во все категории/preview строки, чтобы таблица и список совпадали.
- `ErrorItems` остаётся специальной задачей в application/domain: `addErrorItem(uid)` idempotent, не дублирует uid, ограничение task count и политика удаления задаются явным контрактом. Константы не экспортировать из TaskEditor.
- `Apply` обновляет активный выбранный task атомарно по правилам выше. `Save as` создаёт и сохраняет новый task, но отдельно решить, должен ли он активироваться немедленно; текущий UI сохраняет его selected. `Reload` возвращает draft из активного TaskManager snapshot и заново строит preview на локальном `loadedItems`.
- Статистика получает immutable task/current phrase snapshot и selected topics через application APIs.

## 11. Миграция потребителей и DI

1. **TaskEditor:** убрать прямые `get/setAppSettingValue`, `saveAppSettingsToDb`; использовать draft APIs `getDraft/selectDraft/updateDraft/preview`, отправлять Apply через `ApplyTaskUseCase.execute`, Save as/Reload через task application ports в общей очереди. Подписка освобождается в effect.
2. **SpeechTrainerPhrase:** оставить отображение, сравнение текста/кнопки и подписку; переносить phrase state, match/Next transition, current phrase resolution и cancellation в TrainingController небольшими подэтапами. ErrorItems проходит через injected `ErrorTaskCommand`, не через UI или прямой TaskManager доступ.
3. **TrainerActions/voice commands:** dependency `nextPhrase` заменяется injection `TrainingController.next`; voice-command executor сохраняет cancellation predicate и не обращается к React refs.
4. **Score:** заменить `getSelectedTaskTopics/getItemUid/GetLearnTaskUid` на read snapshots/selectors. Не давать Score право менять cursor.
5. **Settings:** reverse mode направить только через `SetTrainingDirectionUseCase`. Остальные settings оставить на generic API. Cloud sync — через SettingsSyncService.
6. **debugCommands:** команды диагностики читают TaskManager; cloud import использует внешнюю snapshot команду. Удалить только после миграции API.
7. **AsrService:** `getAsrEngineId` продолжает получать подтверждённый direction. AudioCapture/PCM routing/lifecycle не менять в рамках этой задачи.

Порядок сборки в `App.tsx`: Settings/Task/Phrase repositories + единый `ApplicationStateCommandQueue` → SpeechOrchestrator → TaskManager → `AdvanceTrainingUseCase` и `ErrorTaskCommand` (queue + TaskManager ports) → TrainingController (speech/action ports; без TaskManager/repository) → `ApplyTaskUseCase` и `SetTrainingDirectionUseCase` (инжектируют controller, manager/settings ports и ту же queue) → SettingsSyncService → TrainerActions → React tree. Apply и Direction use cases создаются после controller; training task command ports до controller, поэтому циклического DI нет. TaskManager не инжектирует controller. Все подписки и teardown принадлежат composition root.

## 12. План рефакторинга

| Этап | Файлы / API | Удаляемые обходы | Тесты и инварианты | Критерий завершения |
|---|---|---|---|---|
| 1. Контракты и characterization | `tasks/*Contracts`, `training/*Contracts`, `ApplicationStateCommandQueue`, `ApplyTaskUseCase`, `SetTrainingDirectionUseCase`, `AdvanceTrainingUseCase`; cursor/apply tests | Пока ничего | Зафиксировать FIFO order, wrap, direction, persistence vs post-commit sync errors, ASR guards | Контракты согласованы; определены результаты, cancellation и revision |
| 2. Task domain | Новый чистый builder/model; `getNextItemUid.ts`, `TaskEditor.tsx` | `CreateTask` с неявным `Date.now`, скрытое чтение store в build | Builder boundary/time/ErrorItems inputs, preview determinism | Одинаковый набор входов даёт одинаковые itemUids |
| 3. TaskManager и repository | `settings.ts`, новый TaskManager/SettingsTaskRepository | Прямой task setter и `getItemUid('next')` | Load/save/select/create/draft/error/failure/copy mutation/cursor transaction; заменить тест, ожидающий advance при persistence failure | Task mutations принадлежат менеджеру; persisted JSON совместим; cursor меняется только после commit |
| 4. TaskEditor integration | `TaskEditor.tsx` | UI сохранение через settings; local taskList как источник активного state | draft isolation, Save as, Reload stale array, Apply failure | Любое редактирование до Apply не меняет active task |
| 5. TrainingController | Новый controller, `SpeechTrainerPhrase.tsx`, cursor helpers | React phraseIndex как primary state; matched/Next duplicate paths | forward/reverse/empty/uid resolve; failure/cancel не меняют cursor/phrase; recovery snapshot | Controller без React и владеет phraseUid/transition |
| 6. Speech/actions integration | `TrainerActions.ts`, `SpeechTrainerPhrase.tsx`, `speechOrchestrator.ts` при нужде только API | `nextPhraseHandlerRef`, UI callback DI | cancel in-flight, stale session, old generation, repeat/Next | TrainerActions вызывает controller; orchestrator отдельный |
| 7. Score/Settings/cloud sync | `Score.tsx`, `Settings.tsx`, `debugCommands.ts`, `settings.ts`, `SetTrainingDirectionUseCase` | Все прямые task/reverse writes через store; внешний cloud replace | stats selectors, единственная direction command, cloud update/reload and active task reconciliation | Нет устаревшего TaskManager cache; прочие settings не теряются |
| 8. Удаление legacy и проверка | consumers, helpers, `App.tsx`, tests | Deprecated task APIs после нулевого числа потребителей | полный регрессионный набор persistence/cancellation/ASR | Поиск не находит обходов; инварианты и runtime wiring подтверждены |

Каждый этап должен быть отдельным небольшим изменением. На этапах 3–7 временный compatibility adapter допускает старые читатели, но все новые записи направляются в TaskManager. Не удалять helper API, пока `rg` не подтвердит отсутствие потребителей.

## 13. Стратегия тестирования

Набор тестов расширять вместе с этапами, сохраняя существующие тесты как characterization.

- **TaskManager:** загрузка/нормализация и совместимость JSON; create/update/select; draft isolation; ErrorItems deduplication; builder deterministic `now`; repository failure; read/write copy isolation; только task patch меняет task поля и не теряет остальные settings.
- **TrainingController:** initial sync по активному cursor; phraseUid→loaded index; matched/Next единый переход; wrap; обе стороны `indf`/`indr`; direction switch через единственную use case; пустое задание; Apply всегда очищает старый uid, даже если он присутствует в новом списке; новое задание начинается с индекса 0; duplicate same-revision sync не сбрасывает state; stale revision игнорируется; sync failure сохраняет целое предыдущее состояние; recovery без повторного использования старой ASR session.
- **Apply integration/concurrency:** happy path event order; сохранение падает до activation; cancel активной операции + восстановление старой phrase и запуск новой session только если ранее active; stale ASR после Apply и recovery; FIFO порядок нескольких быстрых Apply; persistence error не мешает следующему запросу; queued cancellation не переставляет очередь; cursor/direction/Apply используют общую revision queue; cursor update одновременно с подготовкой draft; успешная persistence при временном sync failure, pending barrier/retry, идемпотентный reconciliation и отбрасывание stale revision; UI status complete vs pending; внешний cloud replace.
- **SetTrainingDirectionUseCase:** forward/reverse независимые cursors, persistence-before-activation, отмена/перезапуск речи, failure recovery, повторное значение без cursor reset, FIFO запоздавших запросов, committed setting + sync pending/retry.
- **Settings persistence:** сохранить `settingsTaskCursorPersistence.test.ts` гарантии транзакционной отмены до/во время DELETE/INSERT и race native commit. Расширить тесты на полный Task Apply, serialized writers и сохранение unrelated settings.
- **Speech regression:** сохранить `AsrServiceLifecycle`, `AsrSessionRegistry`, `AsrEventRouter`, `speechOrchestrator`, `trainingAsrResultHandler`, command session manager tests. Не менять model engineId/sessionId, role routing, PCM/AudioCapture lifecycle.
- **UI thinness:** компонентные тесты для подписки/unsubscribe, отображения snapshots, нажатий как вызовов сервисов; не тестировать там domain cursor algorithm.

Найденные релевантные текущие тесты: `__tests__/taskCursorAdvance.test.ts`, `settingsTaskCursorPersistence.test.ts`, `TrainerActions.test.ts`, `speechOrchestrator.test.ts`, `trainingAsrResultHandler.test.ts`, `AsrServiceLifecycle.test.ts`, `AsrSessionRegistry.test.ts`, `AsrEventRouter.test.ts`, `App.test.tsx`. Тестов непосредственно TaskEditor/SpeechTrainerPhrase в просмотренном списке нет.

Текущий `taskCursorAdvance.test.ts` содержит тест `persistence failure still advances for the existing Skip Phrase behavior`. Его ожидаемый результат нужно намеренно изменить: метод возвращает `{status:'failed', error}`, active task cursor остаётся прежним и setter не вызывается. Проверки успешного persistence, cancellation, wrap и отсутствия двойного шага сохранить. `settingsTaskCursorPersistence.test.ts` сохраняет проверку cancellation/rollback; дополнительно подтвердить, что ни при одной ошибке/отмене in-memory cursor не коммитится. Это целевое изменение поведения, а не попытка сохранить старую семантику helper.

## 14. Открытые продуктовые/технические вопросы

1. Должна ли Save as активировать новый task? Текущая реализация выбирает его и сохраняет как selected; новый Apply coordinator может оставить сохранение отделённым от Apply.
2. Нужно ли применять новую конфигурацию ErrorItems к активному task немедленно при каждой ошибке ответа, и как удалять uid из неё после успешного ответа?
3. При cloud sync, меняющем активное задание, использовать Apply semantics (reset cursor/phrase) или восстанавливать облачные cursors? Текущая payload синхронизация заменяет весь taskList; отдельного правила нет.
4. Следует ли разделить task storage в отдельную таблицу в будущей миграции, или JSON snapshot является долгосрочным форматом? Для описанного рефакторинга изменение схемы не требуется.

Решены данным уточнением и больше не являются открытыми: reverse использует отдельные сохранённые cursors без перестановки массива; неудачный Apply возобновляет ранее активную фразу новой речевой операцией; пустой task приводит к `phraseUid=null`; быстрые Apply сериализуются; успешная persistence с временной ошибкой синхронизации сохраняет новый active task и требует идемпотентного reconciliation.

## 15. Файлы, изученные при анализе

- `App.tsx`; корневой composition root.
- `src/helpers/getNextItemUid.ts`; `src/helpers/buildResultUpdate.ts`; `src/helpers/statistics.ts`.
- `src/db/settings.ts`; `src/db/speechDb.ts`.
- `src/components/TaskEditor.tsx`; `SpeechTrainerPhrase.tsx`; `trainingAsrResultHandler.ts`; `Score.tsx`; `Settings.tsx`; `BarChart.tsx`; `SpeechCompare.ts`.
- `src/speech/actions/TrainerActions.ts`; `src/speech/flow/speechOrchestrator.ts`.
- `src/speech/asr/AsrService.ts`, `AsrEventRouter.ts`, `AsrSessionRegistry.ts`, `types.ts`; `src/speech/tts/TtsCoordinator.ts`.
- `src/debug/debugCommands.ts`; `src/debug/registerDebugApi.ts`.
- `__tests__/taskCursorAdvance.test.ts`; `settingsTaskCursorPersistence.test.ts`; `TrainerActions.test.ts`; `speechOrchestrator.test.ts`; `trainingAsrResultHandler.test.ts`; `AsrServiceLifecycle.test.ts`; `AsrSessionRegistry.test.ts`; `AsrEventRouter.test.ts`; `App.test.tsx`; cursor/task builder tests (`getNextItemUid.*`, `phraseSelection.test.ts`, `learningScenario.test.ts`).

