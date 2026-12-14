# Архитектурный анализ TaskManager, TrainingController и SpeechOrchestrator

## 1. Основа анализа

- Ветка: `master`
- HEAD при первоначальном анализе: `7c9f82fc4875cc0252ae0ab5c80068779cf8f77e`
- HEAD при предыдущем уточнении: `071b510928f9be3e35f63bba16d58feaa08ea034`
- HEAD при предыдущей полной редакции: `36631bb390deb07f9e627d4496a9a6999f52d852`
- HEAD перед текущей редакцией: `e7f4dabd092159684c736b83ed60090bedcf5ba1` (ветка `master`).
- Перед этой редакцией рабочее дерево было чистым; проверяется текущий документ из HEAD.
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
      TrainingApplicationRepository.ts # общий task/settings JSON adapter и transaction boundary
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

Task и settings операции могут иметь отдельные application ports, но их единственный persisted writer — `TrainingApplicationRepository`; TaskRepository/SettingsRepository не создают собственные очереди или транзакционные boundaries.

### 5.3. Контракты (эскиз)

```ts
interface TaskManager {
  getSnapshot(): Readonly<TrainingApplicationSnapshot>;
  subscribe(listener: () => void): () => void;
  selectDraftTask(name: string): TaskDraft;
  createDraft(input: TaskDraftInput): TaskDraft;
  prepareDraft(draft: TaskDraft, snapshot: TrainingApplicationSnapshot): PreparedTaskChange;
  prepareMatchedTransition(intent: MatchedIntent,
    snapshot: TrainingApplicationSnapshot): MatchedTransitionPatch;
  commitPreparedChange(change: PreparedTaskChange,
    context: QueueContext): Promise<TaskMutationResult>;
  saveAs(draft: TaskDraft, name: string, context: QueueContext): Promise<TaskMutationResult>;
  addErrorItem(uid: string, context: QueueContext): Promise<TaskMutationResult>;
  advanceCursor(expected: CursorExpectation, direction: Direction,
    context: QueueContext): Promise<CursorPersistenceResult>;
  replaceFromExternalSnapshot(payload: unknown,
    context: QueueContext): Promise<TrainingApplicationSnapshot>;
  reload(context: QueueContext): Promise<TrainingApplicationSnapshot>;
}

interface TrainingController {
  getSnapshot(): Readonly<TrainingState>; // phraseUid, derived phrase, phase/counters
  subscribe(listener: () => void): () => void;
  start(options?: {signal?: AbortSignal}): Promise<void>;
  stop(options?: {signal?: AbortSignal}): Promise<void>;
  handleAsrResult(event: AsrResultEvent): Promise<void>;
  next(options?: {signal?: AbortSignal}): Promise<CommandResult<CursorResult>>; // delegates through injected AdvanceTrainingUseCase port
  onMatched(intent: MatchedIntent, options?: {signal?: AbortSignal}): Promise<CommandResult<MatchedResult>>;
  captureForApply(): TrainingRecoverySnapshot;
  suspendForApply(snapshot: TrainingRecoverySnapshot, context: QueueContext): Promise<void>;
  restoreAfterFailedApply(snapshot: TrainingRecoverySnapshot, context: QueueContext): Promise<void>;
  syncWithTaskSnapshot(snapshot: TrainingApplicationSnapshot, policy: SnapshotSyncPolicy,
    context: QueueContext): Promise<SyncResult>; // atomic, idempotent, monotonic revision
}

interface ApplyTaskUseCase {
  execute(draft: TaskDraft, options?: {signal?: AbortSignal}): Promise<CommandResult<ApplyResult>>;
}

interface SetTrainingDirectionUseCase {
  execute(reverseMode: boolean, options?: {signal?: AbortSignal}): Promise<CommandResult<DirectionChangeResult>>;
}

interface AdvanceTrainingUseCase {
  execute(expected: CursorExpectation, options?: {signal?: AbortSignal}): Promise<CommandResult<CursorResult>>;
}

interface MatchedTrainingUseCase {
  execute(intent: MatchedIntent, options?: {signal?: AbortSignal}): Promise<CommandResult<MatchedResult>>;
}

interface TrainingReconciliationCoordinator {
  getSnapshot(): Readonly<ReconciliationSnapshot>;
  subscribe(listener: () => void): () => void;
  setAdapter(adapter: TrainingStateAdapter): () => void;
  synchronizeCommitted(snapshot: TrainingApplicationSnapshot, policy: SnapshotSyncPolicy,
    context: QueueContext, committedPhrase?: SpItem): Promise<ReconciliationSyncResult>;
  retry(): Promise<ReconciliationResult>;
}

interface ErrorTaskCommand {
  addItem(uid: string, options?: {signal?: AbortSignal}): Promise<CommandResult<TaskMutationResult>>;
}

interface TrainingCommandQueue {
  initialize(payload: CommittedTrainingPayload): TrainingApplicationSnapshot;
  getApplicationSnapshot(): TrainingApplicationSnapshot;
  subscribeApplicationSnapshot(listener: () => void): () => void;
  getSnapshot(): Readonly<QueueSnapshot>;
  subscribe(listener: () => void): () => void;
  enqueue<T>(command: TrainingCommand<T>): Promise<CommandResult<T>>;
  holdAfterCurrent(commandId: string): void;
  runAtBarrier<T>(commandId: string, work: (context: QueueContext) => Promise<T>): Promise<T>;
  releaseBarrier(commandId: string): void;
}

type TrainingCommand<T> = {
  kind: 'apply' | 'set-direction' | 'cursor-transition' | 'matched' |
        'save-as' | 'error-item' | 'external-replace' | 'reload';
  execute(context: QueueContext): Promise<T>;
  signal?: AbortSignal;
};
type CommandResult<T> = { commandId: string; sequence: number; value: T };
type QueueContext = Readonly<{
  commandId: string;
  sequence: number;
  signal?: AbortSignal;
  snapshotOf(payload: CommittedTrainingPayload): TrainingApplicationSnapshot;
  confirmCommit(payload: CommittedTrainingPayload): TrainingApplicationSnapshot;
  reconcileLatest(payload: CommittedTrainingPayload): TrainingApplicationSnapshot;
}>;
// snapshotOf is read-only; confirmCommit is valid once and only after durable commit;
// reconcileLatest advances revision only if committed training content differs;
// holdAfterCurrent/runAtBarrier/releaseBarrier are called only by
// TrainingReconciliationCoordinator; QueueSnapshot exposes barrier state only.
type QueueSnapshot = Readonly<{ nextSequence: number; pendingCount: number;
  runningCommandId?: string; reconciliationBarrier?: {blockedCommandId: string} }>;

type TrainingApplicationSnapshot = Readonly<{
  revision: number; // single process-local revision for the complete application snapshot
  tasks: readonly Readonly<TaskSnapshot>[];
  selectedTaskName: string;
  activeTaskName: string | null;
  activeTask: Readonly<TaskSnapshot> | null;
  itemUids: readonly string[];
  indf: number;
  indr: number;
  reverseMode: boolean;
}>;
type CommittedTrainingPayload = Omit<TrainingApplicationSnapshot, 'revision'>;
type RepositoryCommitResult = {status:'committed'; payload:CommittedTrainingPayload} |
  {status:'conflict'; currentPayload:CommittedTrainingPayload};
type TrainingStatePatch = Readonly<{
  tasks?: readonly TaskSnapshot[];
  selectedTaskName?: string;
  reverseMode?: boolean;
}>;
// Stored only by TrainingReconciliationCoordinator, never by the queue.
type PendingReconciliation = Readonly<{
  commandId: string;
  sequence: number;
  committedRevision: number;
  snapshot: TrainingApplicationSnapshot;
  policy: SnapshotSyncPolicy;
  committedPhrase?: SpItem;
  attempts: number;
}>;
type ReconciliationSnapshot = Readonly<{pending?: PendingReconciliation}>;
type ReconciliationSyncResult = {status:'complete'} | {status:'pending'; error:unknown};
type SnapshotSyncPolicy = 'apply-reset' | 'direction' | 'cursor' |
  'preserve-active-phrase' | 'external-replace';
interface TrainingStateAdapter {
  readLatestPayload(context: QueueContext): Promise<CommittedTrainingPayload>;
  sync(snapshot: TrainingApplicationSnapshot, policy: SnapshotSyncPolicy,
    context: QueueContext, committedPhrase?: SpItem): Promise<SyncResult>;
  isCurrentMatch(intent: MatchedIntent): boolean;
  suspendMatchedOperation(intent: MatchedIntent): Promise<boolean>;
}
type MatchedIntent = Readonly<{
  session: AsrSessionIdentity;
  operationGeneration: number;
  phraseUid: string;
  snapshotRevision: number;
  result: SpItemResult;
  addToErrorItems: boolean;
}>;
type MatchedResult = {status:'advanced'; snapshot:TrainingApplicationSnapshot; trainingSync:'complete'} |
  {status:'committed'; snapshot:TrainingApplicationSnapshot; trainingSync:'pending'; syncError:unknown} |
  {status:'stale-event'} |
  {status:'not-committed'; reason:'failed'|'cancelled'|'conflict'; error?:unknown;
   currentSnapshot?:TrainingApplicationSnapshot};
type MatchedTransitionPatch = Readonly<{
  phraseUid: string;
  result: SpItemResult;
  taskPatch: TrainingStatePatch; // next active cursor and optional ErrorItems uid
}>;
type MatchedCommitResult = {status:'committed'; payload:CommittedTrainingPayload;
  updatedPhrase:SpItem} | {status:'conflict'; currentPayload:CommittedTrainingPayload};
type ReconciliationResult = {status:'complete'; revision:number} |
  {status:'pending'; revision:number; error:unknown} | {status:'none'};
type TaskMutationResult = {status:'committed'; snapshot:TrainingApplicationSnapshot} |
  {status:'failed'|'cancelled'|'conflict'; error?:unknown;
   currentSnapshot?:TrainingApplicationSnapshot};
type ApplyResult = {status:'not-committed'; reason:'failed'|'cancelled'|'validation-error'|'conflict';
  error?:unknown; currentSnapshot?:TrainingApplicationSnapshot} |
  {status:'committed'; snapshot:TrainingApplicationSnapshot; trainingSync:'complete'} |
  {status:'committed'; snapshot:TrainingApplicationSnapshot; trainingSync:'pending'; syncError:unknown};
type DirectionChangeResult = ApplyResult;
type CursorResult = {status:'advanced'; snapshot:TrainingApplicationSnapshot; trainingSync:'complete'} |
  {status:'committed'; snapshot:TrainingApplicationSnapshot; trainingSync:'pending'; syncError:unknown} |
  {status:'failed'|'cancelled'; error?:unknown} |
  {status:'conflict'; currentSnapshot:TrainingApplicationSnapshot};
type SyncResult = {status:'applied'|'already-current'|'stale'} |
  {status:'failed'; error:unknown};

interface TrainingApplicationRepository {
  readPayload(): Promise<CommittedTrainingPayload>;
  commit(patch: TrainingStatePatch, expectedBase: TrainingApplicationSnapshot,
    context: QueueContext): Promise<RepositoryCommitResult>;
  commitMatchedTransition(patch: MatchedTransitionPatch,
    expectedBase: TrainingApplicationSnapshot, context: QueueContext): Promise<MatchedCommitResult>;
}

interface SpeechOrchestrator {
  speakAndListen(text: string, engineId: AsrEngineId,
    isCancelled: () => boolean): Promise<AsrSessionIdentity | null>;
  cancelTrainingOperation(): Promise<void>;
}
```

`TrainingApplicationSnapshot` — единый глубоко immutable снимок согласованного состояния: `tasks`, `selectedTaskName`, `activeTaskName`, `activeTask`, `itemUids`, `indf`, `indr`, подтверждённый `reverseMode` и ровно одна общая `revision`. `TaskSnapshot` остаётся внутренним DTO и не имеет собственной revision; отдельных task/state revisions нет. Для совместимости активный task идентифицируется существующим уникальным именем; `activeTaskName` равен нормализованному `selectedTaskName`, если такая задача существует, иначе `null`. Все поля строятся из одного прочитанного settings payload; ни один consumer не компонует отдельные task/direction snapshots.

Revision — runtime-only, не добавляется в persisted JSON. На старте `TrainingApplicationRepository.readPayload()` одним чтением загружает полный settings payload, включая taskList и reverseMode; composition root передаёт его в `TrainingCommandQueue.initialize(payload)`, которая создаёт стартовый immutable snapshot с revision `0`. Все компоненты приложения получают этот же snapshot. Revision увеличивается на единицу только после успешного durable commit, меняющего training fields, и только через `QueueContext.confirmCommit`; idempotent/no-op и изменения unrelated settings её не увеличивают. После перезапуска новая очередь начинает с `0`: старые callbacks/ASR operations должны быть остановлены и generation инвалидированы до bootstrap, поэтому сравнения через границу процесса не бывает. Внутри процесса controller отвергает snapshot с меньшей revision, равную считает уже применённой, а большую применяет атомарно. При обнаружении внешнего изменения `context.reconcileLatest(payload)` назначает следующую revision; repository в транзакции сравнивает task/direction fields с `expectedBase` и возвращает conflict вместо записи поверх чужих training changes. Несвязанные settings сливаются из актуального payload. Так нет смешивания task и reverseMode из разных сохранённых версий.

`syncWithTaskSnapshot(snapshot, policy)` атомарно готовит полное новое training state во временном значении. Revision меньше принятой игнорируется; равная revision возвращает успех без повторного reset; большая revision применяется целиком и становится последней синхронизированной только после успешной подготовки/commit внутри controller. При ошибке предыдущее согласованное training state остаётся неизменным. Возвращается явный `SyncResult = {status:'applied'|'already-current'|'stale'} | {status:'failed', error}`.

`SnapshotSyncPolicy` не позволяет общей синхронизации случайно сбросить progress: `apply-reset` очищает старый uid и выбирает первый `itemUids[0]`; `direction` выбирает cursor нового направления; `cursor` разрешает phrase по подтверждённому активному cursor; `preserve-active-phrase` оставляет текущий uid, если он есть в новом active task, иначе использует активный cursor; `external-replace` — явно задаваемая cloud policy, остающаяся открытым продуктовым решением. Каждый policy обновляет весь snapshot атомарно, а не отдельные поля.

`CursorPersistenceResult` различает `{status:'advanced', snapshot}` / `{status:'failed', error}` / `{status:'cancelled'}` / `{status:'conflict', currentSnapshot}`. Ни одна неуспешная cursor операция не меняет в памяти cursor или phrase. `PreparedTaskChange` содержит validated draft и target task; candidate строится из актуального snapshot при начале исполнения команды. `TrainingRecoverySnapshot` содержит прежний `phraseUid`, оба сохранённых cursor values, reverseMode, phase и `wasActive`.

`ApplyResult` и `DirectionChangeResult` различают `{status:'not-committed', reason:'failed'|'cancelled'|'validation-error'|'conflict', error?, currentSnapshot?}`, `{status:'committed', snapshot, trainingSync:'complete'}` и `{status:'committed', snapshot, trainingSync:'pending', syncError}`. Принятая команда не вытесняется более новой. Revision conflict — технический отказ конкретной команды, не потеря/замена запроса; Apply может один раз пересобрать candidate внутри своего FIFO slot по свежему снимку, сохранив draft config и намеренный reset обоих cursors. Cursor transition на conflict возвращает актуальный snapshot и не повторяет advance автоматически. Повторная установка уже подтверждённого направления идемпотентна. После commit отмена не маскирует committed результат.

`TrainingCommandQueue` — единственный application-level сериализатор, создаваемый composition root; у него один FIFO и один последовательный worker. Каждый вызов получает собственный Promise, `commandId` и `sequence`; FIFO определяется синхронным моментом принятия командой queue. Apply, SetTrainingDirection и cursor transition (matched и ручной Next) всегда входят в этот pipeline. Use cases не создают очередь и передают work в неё ровно один раз; TaskManager не создаёт queue. TaskManager mutations, способные изменить tasks, активный выбор, cursor или snapshot (`saveAs`, `addErrorItem`, external replace, state-changing reload), также входят в ту же очередь. Repository mutation доступен только с `QueueContext`; UI и generic settings API не пишут эти поля напрямую. Прочие settings могут обновляться отдельно только если они не меняют training payload; полный settings writer обязан слить patch в актуальный payload внутри той же DB-транзакции и не затереть training fields.

`TrainingCommandQueue` владеет только порядком выполнения и FIFO barrier; она не хранит pending snapshot и не предоставляет retry API. Ожидающую команду можно отменить без изменения порядка остальных. Выполняющаяся команда проверяет signal до commit boundary. Начатая запись завершается commit или rollback; после commit abort не маскирует committed результат. Ошибка одной команды освобождает worker для следующей, кроме состояния barrier, которое явно удерживается координатором.

`TrainingReconciliationCoordinator` — единственный владелец `PendingReconciliation`, адаптера синхронизации и retry. Apply, direction, cursor и остальные state-changing command use cases передают committed snapshot/policy координатору до завершения своего queue slot. Координатор пробует синхронизацию через один `TrainingStateAdapter`; при failure сохраняет snapshot/policy, вызывает `queue.holdAfterCurrent(commandId)` и возвращает committed/pending результат. Очередь продолжает принимать запросы, но не запускает их и не допускает side effects, пока координатор не вызовет retry. `retry()` выполняется через `queue.runAtBarrier(...)`, перечитывает repository, защищает от stale revision и синхронизирует последнюю committed версию. Успех очищает pending у координатора и вызывает `releaseBarrier`; повторная ошибка сохраняет pending и barrier. UI наблюдает `TrainingReconciliationCoordinator` и вызывает только его `retry()` API. При перезапуске процессный pending не восстанавливается: TrainingController инициализируется из авторитетного committed snapshot и запускает новую речевую операцию.

TaskEditor SaveAs/Reload, `ErrorTaskCommand`, matched result и external replace — application commands того же worker, не прямые вызовы TaskManager из UI. После успешной записи они передают snapshot координатору до освобождения queue slot: task changes, сохраняющие активную фразу, используют `preserve-active-phrase`; ErrorItems применяет тот же режим. Direction, cursor, matched и Apply используют соответствующие policy. Cloud replace использует `external-replace`; выбор cursor/phrase policy после внешней замены остаётся открытым продуктовым решением. Ни одна TaskManager mutation не меняет TrainingController вне queue.

Команды используют внутренние `executeInQueue(context)` методы, чтобы не допустить вложенного enqueue/deadlock. TrainingController вызывает `AdvanceTrainingUseCase`/`MatchedTrainingUseCase` ports; task use cases вызывают TaskManager и `TrainingReconciliationCoordinator`. Координатор вызывает TrainingController только через зарегистрированный `TrainingStateAdapter`. TaskManager и TrainingController друг друга напрямую не вызывают.

### 5.4. События

- TaskManager: `tasksChanged`, `activeTaskChanged`, `taskProgressChanged`, `externalSnapshotApplied`. Направление не является событием TaskManager; `SetTrainingDirectionUseCase` возвращает подтверждённое значение и передаёт его TrainingController.
- TrainingController: публикует единый неизменяемый `TrainingState` snapshot; отдельное событие для каждого поля не требуется.
- SpeechOrchestrator/ASR события остаются в текущем `AsrService` контракте (`engineId`, `sessionId`, `sessionRole`).
- Все подписки возвращают disposer. React подписывается в effect и вызывает disposer при unmount.
- Обычные подписчики получают уведомление и затем читают текущий `TrainingApplicationSnapshot`. Для критической синхронизации Apply use case получает цельный snapshot от queue после repository commit и передаёт его controller. Никакой use case не компонует раздельные task/direction snapshots. TaskManager notification не вызывает controller и не запускает второй sync.
- До синхронизации task snapshot и TrainingState не сливаются UI в видимость «успешно применённой тренировки». TrainingController не публикует частичное состояние; очередь публикует `committed-sync-pending`, а TaskEditor может показать, что task уже сохранён, но синхронизация тренировки ожидает восстановления. Training UI получает новый согласованный state только после успешного `syncWithTaskSnapshot`.

### 5.5. TrainingCommandQueue и запись состояния

`TrainingCommandQueue` создаётся один раз composition root и владеет только FIFO, sequence allocator, serial worker и process-local общей revision counter. В очередь входят `apply`, `set-direction`, `cursor-transition`, `matched` и все TaskManager mutations, способные менять training snapshot. Use cases enqueue ровно один раз; их `executeInQueue(context)` не создают вложенных очередей. `TaskManager` выполняет repository операции только с `QueueContext` и не управляет сериализацией. Ни `TrainingCommandQueue`, ни use cases не хранят локальный task revision или отдельный stateRevision.

Очередь присваивает `commandId` и возрастающий `sequence` при синхронном принятии запроса; это единственная точка определения FIFO. Worker запускает только голову очереди. Promise каждой команды разрешается её собственным `{commandId, sequence, value}`; `value` — типизированный исход команды (`cancelled`, `conflict`, `not-committed` или `committed`). Ошибка одной команды не отменяет следующие. Отмена до старта удаляет только ожидающую команду и разрешает её Promise как `cancelled`; остальные sequence не меняются. Во время исполнения отмена проверяется до side effect и до durable commit; после старта DB transaction repository однозначно завершает commit/rollback. После commit abort не преобразует результат в `cancelled`.

`TrainingApplicationRepository` — единственная persistence boundary для task/direction payload. `commit(patch, expectedBase)` внутри одной DB transaction читает актуальный settings row, сравнивает training fields с `expectedBase`, накладывает patch на свежий полный payload, сохраняет его и возвращает committed payload. Task и `reverseMode` поэтому читаются и пишутся как одна версия; несвязанные settings не теряются. При conflict use case возвращает conflict и синхронизирует controller с актуальным committed snapshot через coordinator до продолжения FIFO. Сейчас `saveAppSettingsToDb()` делает отдельные DELETE/INSERT без общей транзакции, поэтому целевая архитектура выводит его из write path и переводит все settings writes на общий patch writer; generic settings API также не может менять `taskList`, `selectedTaskName` или `reverseMode`. Сейчас `applyAppSettingsPayload()` сразу меняет live singleton; целевой cloud import только разбирает/нормализует input, ставит `external-replace` в очередь, коммитит его и применяет in-memory payload после commit. Стартовая `readPayload()`/hydrate — единственное применение вне queue, до создания consumers. Ни старый полный settings snapshot, ни live singleton не являются источником для конкурентной записи.

Для matched operation `TrainingApplicationRepository.commitMatchedTransition()` использует ту же SQLite database и одну транзакцию для `phrases` UPDATE, `result` INSERT, task cursor/опционального ErrorItems patch и полного settings row. Это заменяет текущие раздельные `saveResult()` и cursor/settings write пути. Ошибка/отмена откатывает весь matched commit: результат, ErrorItems и cursor не применяются. После commit repository возвращает payload и обновлённую phrase; очередь выдаёт общий snapshot/revision, затем reconciliation coordinator синхронизирует controller. Только после этого публикуются phrase/training snapshots и запускается следующая операция речи.

После durable commit `context.confirmCommit(payload)` назначает следующую общую runtime revision и формирует immutable `TrainingApplicationSnapshot`; до commit revision не меняется и новое состояние не публикуется. Apply, direction, cursor, matched и external snapshot используют этот snapshot. Cursor transition на conflict не повторяется автоматически; Apply может пересобрать только свой candidate в текущем FIFO slot; остальные операции возвращают conflict и синхронизируют actual state.

При sync failure после durable commit use case передаёт committed snapshot и policy единственному `TrainingReconciliationCoordinator`. Координатор хранит pending record; queue только ставит barrier через `holdAfterCurrent(commandId)`. Команды, поступившие во время barrier, получают sequence и остаются ожидающими: их body не запускается и они не меняют committed snapshot. UI вызывает только `TrainingReconciliationCoordinator.retry()`. Retry выполняется в зарезервированном `queue.runAtBarrier(...)`, читает latest payload через единый adapter/repository, сверяет runtime revision и повторяет sync; успех очищает pending и снимает barrier, ошибка сохраняет pending/barrier. Coordinator не создаёт второй FIFO, а queue не хранит snapshot и не имеет retry API. Pending состояние runtime-only: при process restart controller инициализируется из последнего committed payload, старые операции речи инвалидируются.

## 6. Семантика cursor и reverseMode

1. `indf` — текущая позиция прямого прохода; `indr` — текущая позиция обратного прохода. На текущей реализации reverse меняет выбор cursor и ориентацию вопрос/ответ, но не порядок `itemUids`.
2. `getNextTaskCursor` трактует cursor как текущий элемент: следующий — `cursor + 1`, wrap к `0`. «Первая фраза» нового задания — `itemUids[0]` независимо от направления; reverse выбирает `indr` и меняет ориентацию вопрос/ответ, но не выбирает последний uid и не разворачивает массив.
3. На Apply новый `itemUids` берётся из draft preview. Оба курсора устанавливаются в 0; пустой список также использует 0 как inert cursor. При загрузке/external replacement TaskManager проверяет, что непустой task имеет целочисленные cursors в `[0, length-1]`; поведение восстановления для нарушенной границы задаётся открытым вопросом в пункте 7 ниже. Обычный cursor transition не исправляет ошибочное состояние скрытой мутацией.
4. Controller хранит `phraseUid`; загруженный индекс вычисляет selector `findIndex`. Если uid не найден после обновления массива, состояние разрешается через TaskManager-confirmed current cursor, не через устаревший index.
5. `indf` и `indr` — независимые сохранённые cursors. Переключение направления сериализуется с cursor transition и выбирает phrase по cursor нового направления; текущий `phraseUid` автоматически не переносится. `itemUids` не разворачивается: reverse меняет ориентацию пары через `toReverse` и выбирает `indr`, но не меняет порядок массива.
6. При активной тренировке direction command сначала инвалидирует generation и отменяет старую речевую операцию; после commit и успешной синхронизации запускает новую операцию для выбранного сохранённого cursor. При неактивной тренировке синхронизируется phrase/state, но речь не запускается. Если persistence не состоялась, прежнее направление и фраза восстанавливаются; при прежней активности создаётся новая сессия на прежней фразе. Текущий `phraseUid` не переносится между направлениями.
7. Если состав `itemUids` изменился вне Apply и сохранённый cursor вышел за новую границу, нужно определить политику clamp/reset/reject; этот edge case остаётся открытым отдельно от reverse semantics.

### Единый cursor transition

`TrainingController.next` инициирует `AdvanceTrainingUseCase`; `onMatched` передаёт весь match intent в `MatchedTrainingUseCase`. Ручной Next входит как `cursor-transition`, а matched result — как единая `matched` команда в `TrainingCommandQueue`. После commit соответствующий use case вызывает `TrainingReconciliationCoordinator.synchronizeCommitted(snapshot, 'cursor', context)`; только после успешного sync controller публикует новый phraseUid/state. При failed/cancelled/conflict cursor и phrase не меняются. При conflict возвращается current snapshot, cursor transition не повторяется автоматически. Apply ставит reset обоих cursor в ту же очередь. Безуспешная запись не продвигает cursor ни в памяти, ни в UI.

После успешной cursor persistence, если TrainingController не смог атомарно применить snapshot, команда всё равно имеет исход `committed/trainingSync:'pending'`; она не сообщается как failed и не откатывает уже сохранённый cursor. `TrainingReconciliationCoordinator` сохраняет snapshot/policy, устанавливает queue barrier и отвечает за retry. Повторный Apply/direction/cursor/task mutation ждёт общего retry; после reconciliation controller читает выбранный cursor и разрешает phraseUid из committed snapshot.

## 7. Apply: согласованность, отмена и concurrency

### 7.1. Предлагаемый алгоритм

`ApplyTaskUseCase` — отдельный application-level coordinator и единственная точка входа Apply. Он передаёт команду в `TrainingCommandQueue`; сама очередь сериализует Apply вместе с direction, cursor и task mutations. TaskManager владеет task-domain operations, TrainingController — training state/recovery; ни один не импортирует другой. Алгоритм:

1. Получить immutable draft. До Apply изменения draft не касаются активного state.
2. TrainingController `captureForApply()` возвращает полный `TrainingRecoverySnapshot`: phraseUid, оба cursor values, направление, phase и `wasActive`. Snapshot живёт у coordinator до конца операции.
3. В начале FIFO slot use case читает актуальный `TrainingApplicationSnapshot`, валидирует draft и строит immutable candidate. Draft config сохраняется, а неизменяемые поля/данные берутся из свежего snapshot; оба cursor намеренно ставятся в 0. Если данные из внешнего источника конфликтуют с candidate, use case делает одно повторное построение в том же slot; нерешаемая коллизия возвращает `not-committed/conflict`. Пустой список допустим.
4. TrainingController `suspendForApply(snapshot)` инвалидирует generation старой операции и отменяет текущие TTS/ASR действия существующим SpeechOrchestrator/AsrService механизмом. Она не меняет курсор и не подтверждает matched. Coordinator ждёт завершения cancellation boundary перед записью.
5. TaskManager просит `TrainingApplicationRepository.commit({tasks, selectedTaskName}, expectedBase)` сделать один транзакционный commit актуального settings payload. При конфликте TaskManager передаёт актуальный snapshot use case для единственного пересоздания candidate. После durable commit TaskManager вызывает `context.confirmCommit(payload)`: queue присваивает revision и возвращает полный `TrainingApplicationSnapshot`; до commit active snapshot/cursors не меняются. Все прочие training writes проходят через тот же queue и ту же repository boundary.
6. Coordinator получает полный committed `TrainingApplicationSnapshot`; событие TaskManager служит только уведомлением. Он вызывает `TrainingReconciliationCoordinator.synchronizeCommitted(snapshot, 'apply-reset', context)`; coordinator через единственный зарегистрированный `TrainingStateAdapter` синхронизирует controller: сбрасывает прежний phraseUid и выбирает `itemUids[0]` либо `null` для пустого задания. Тренировка сохраняет active/inactive режим: если активна и список непустой — после sync стартует новая речь; если неактивна или список пуст — речь не стартует. Это обязательная часть команды до её `trainingSync:'complete'` результата.
7. Если persistence завершился ошибкой/cancellation до commit, TaskManager сохраняет старое active state. Coordinator вызывает `restoreAfterFailedApply(snapshot)`. Controller восстанавливает phraseUid, прежние оба cursor values, направление, фазу и активность. Отменённая ASR session не переиспользуется: если `wasActive`, controller запускает новую речевую операцию с прежним phraseUid, новым operation generation и новой ASR session; иначе остаётся stopped/inactive. Ошибка Apply возвращается UI.
8. Если запись успешна, но controller sync завершился ошибкой, изменение остаётся committed, а controller сохраняет прежнее целое состояние. `ApplyTaskUseCase` передаёт snapshot в единственный `TrainingReconciliationCoordinator`; он сохраняет `PendingReconciliation`, устанавливает queue barrier и возвращает `{status:'pending', error}`. Apply возвращает `{status:'committed', snapshot, trainingSync:'pending', syncError}`; retry не дублируется в Apply или direction use case. Следующие команды могут быть приняты и получить FIFO sequence, но их work не запускается и snapshot не меняется. `TrainingReconciliationCoordinator.retry()` получает эксклюзивный recovery slot через `TrainingCommandQueue.runAtBarrier`, читает latest payload, проверяет revision через тот же adapter и повторяет sync. При повторной ошибке coordinator сохраняет pending snapshot; при успехе очищает его и освобождает barrier, после чего очередь выполняет команды по исходному порядку. UI обращается к одному coordinator retry API. Direction и cursor используют ту же политику. Persistence failure до commit завершает только текущую команду и не блокирует последующие.

**Восстановление тренировки** не означает восстановление старой ASR session. Controller владеет snapshot и восстановлением state; coordinator гарантирует вызов правильной ветки; после неудачного persistence, активная до Apply тренировка начинает новый речевой цикл на старом вопросе. Новая операция отличается локальной lifecycle generation, а ASR результаты по-прежнему фильтруются штатными `engineId`/`sessionId` и active-session registry. Результат старой session отклоняется registry; уже доставленный callback дополнительно отсекается старым controller generation.

### 7.2. Инвариант и сложные случаи

- **DB failure после завершённой отмены TTS/ASR:** новое задание не активируется; прежний task и cursor остаются. Controller возвращает прежние phraseUid/direction/phase/active flag. Если active flag был true, произносится прежний prompt заново и стартует новая ASR session; старую сессию не оживлять.
- **TTS/ASR в полёте:** Apply ждёт cancellation boundary/завершение операции, не считает текущую фразу завершённой и не делает cursor advance.
- **Старый ASR result:** `AsrSessionRegistry`/`AsrService.isActiveSession(engineId, sessionId)` остаются первым фильтром. Controller дополнительно проверяет, что capture generation операции совпадает с актуальной тренировкой до обработки matched. Это guard состояния, не замена ASR session identity.
- **Быстрый повторный Apply:** каждый принятый запрос получает FIFO position/sequence и завершается до старта следующего. При persistence failure его результат не ломает очередь, следующий запрос продолжает работу. При committed-sync-pending очередь ставит связанный state command поток на паузу до reconciliation retry, не меняя порядок уже ожидающих запросов.
- **Cursor успел измениться после открытия draft:** в начале Apply slot candidate строится из draft плюс latest committed `TrainingApplicationSnapshot`. Cursor transition, принятый раньше, полностью завершится прежде Apply; принятый позже ждёт. Общая очередь устраняет параллельный конфликт revision внутри процесса, а repository transaction защищает от внешней замены/cloud sync. Apply выполняет одно повторное построение на актуальном снимке или возвращает conflict; cursor не теряется.
- **Unsaved full settings collision:** все settings writers должны использовать общую очередь/транзакционный patch repository. Task write не может сериализовать давний копированный AppSettings и потерять, например, новый reverseMode/cloud preference.

### Диаграмма 2. Apply

```mermaid
sequenceDiagram
  actor UI as TaskEditor
  participant UC as ApplyTaskUseCase
  participant AQ as TrainingCommandQueue
  participant RC as TrainingReconciliationCoordinator
  participant TM as TaskManager
  participant TC as TrainingController
  participant Adapter as TrainingStateAdapter
  participant SO as SpeechOrchestrator
  participant ASR as Existing ASR session registry
  participant Repo as TrainingApplicationRepository
  UI->>UC: execute(immutable draft)
  UC->>AQ: enqueue Apply(execute, signal)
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
  TM->>Repo: commit task patch with expectedBase into latest full settings payload
  Repo->>Repo: one DB transaction; preserve unrelated settings
  Note over TM,Repo: On storage revision conflict, rebuild once from current snapshot; unresolved conflict returns not-committed/conflict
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
    Repo-->>TM: committed payload
    TM->>AQ: context.confirmCommit(payload)
    AQ->>AQ: assign monotonic revision; freeze full snapshot
    AQ-->>TM: committed TrainingApplicationSnapshot
    TM-->>UC: committed TrainingApplicationSnapshot
    UC->>RC: synchronizeCommitted(snapshot, apply-reset)
    RC->>Adapter: sync(snapshot, apply-reset)
    Adapter->>TC: syncWithTaskSnapshot(snapshot, apply-reset)
    TC-->>Adapter: sync result
    Adapter-->>RC: sync result
    RC-->>UC: sync result
    alt synchronization fails
      RC->>RC: retain pending snapshot and policy
      RC->>AQ: holdAfterCurrent(commandId)
      UC-->>UI: committed; reconciliation pending
    else synchronized
      TC->>TC: clear old uid; choose itemUids[0] or null
      opt training was active and phrase exists
        TC->>SO: start new operation for first phrase
        SO->>ASR: new sessionId
      end
    end
    UC-->>UI: committed + synchronized
  end
```

Отмена речи предшествует persistence, но является подготовкой, не logical commit. Старый state snapshot сохраняется до отмены. При провале записи новая ASR session запускается на той же старой фразе; повторное произнесение prompt допустимо.

## 8. Целевые зависимости и речевой поток

`TaskManager` зависит от `TrainingApplicationRepository`, domain functions, clock и event publisher. `TrainingController` зависит от phrase/result ports, SpeechOrchestrator и `AdvanceTrainingUseCase`/`MatchedTrainingUseCase` ports; он не импортирует TaskManager и не обращается к repository. Apply/direction/matched/advance commands используют одну queue и передают committed snapshots в единственный `TrainingReconciliationCoordinator`. Координатор хранит pending/retry и вызывает controller только через один зарегистрированный `TrainingStateAdapter`. TaskManager никогда не вызывает controller. Composition root регистрирует adapter после создания controller и затем внедряет coordinator в use cases через ports; позднее связывание этих узких ports устраняет цикл controller → command port → coordinator → adapter → controller. ReverseMode не имеет параллельных setter команд.

`TrainerActions` получает `TrainingController.next` и другие действия через constructor DI. `SpeechOrchestrator` не знает о TaskManager, TrainingController или React. React не передаёт callbacks внутрь application services, а вызывает сервисы и рендерит подписанные snapshots.

### Диаграмма 1. Целевая архитектура

```mermaid
flowchart LR
  TE[TaskEditor UI] -->|method: draft| TM[TaskManager]
  TE -->|method: execute draft| AU[ApplyTaskUseCase]
  SU[SetTrainingDirectionUseCase]
  AX[AdvanceTrainingUseCase]
  MX[MatchedTrainingUseCase]
  EX[ErrorTaskCommand]
  RC[TrainingReconciliationCoordinator]
  SA[TrainingStateAdapter]
  TC[TrainingController]
  SO[SpeechOrchestrator]
  ASR[Existing speech services]
  TA[TrainerActions facade]
  Repo[TrainingApplicationRepository: TaskRepository + SettingsRepository ports]
  AU -->|prepare / commit| TM
  AU -->|capture / suspend / restore| TC[TrainingController]
  AQ[TrainingCommandQueue] -.->|FIFO serializes| AU
  AQ -.->|FIFO serializes| SU
  AQ -.->|FIFO serializes| AX[AdvanceTrainingUseCase]
  AQ -.->|FIFO serializes| MX[MatchedTrainingUseCase]
  AQ -.->|FIFO serializes| EX[ErrorTaskCommand]
  AQ -.->|FIFO serializes task mutations| TM
  AU -->|committed snapshot| RC[TrainingReconciliationCoordinator]
  SU -->|committed snapshot| RC
  AX -->|committed snapshot| RC
  MX -->|committed snapshot| RC
  RC -->|one registered adapter| SA
  SA -->|snapshot sync| TC
  RC -->|pause / recovery slot| AQ
  SU -->|state patch| Repo
  SP[SpeechTrainerPhrase UI] -->|method: next / start / stop| TC[TrainingController]
  SP -->|subscribe: TrainingState| TC
  TE -->|subscribe: task snapshot| TM
  TC -->|intent via injected port| AX
  TC -->|matched intent via port| MX
  TC -->|ErrorItems intent| EX
  AX -->|advance(expected revision)| TM
  EX -->|record error item| TM
  TM -->|task result/value| AU
  AX -->|command result| Caller[Next caller]
  TM -->|notification: tasksChanged| subscribers[Task snapshot subscribers]
  TM -->|task patch/read| Repo
  SU -->|same transaction boundary| Repo
  TC -->|speech port| SO[SpeechOrchestrator]
  SO -->|TTS / ASR / AudioCapture| ASR[Existing speech services]
  ASR -->|events: engineId + sessionId| SO
  TA[TrainerActions facade] -.->|DI: controller port| TC
  TA -->|method: next| TC
  App[App.tsx composition root] -.->|creates single queue| AQ
  App -.->|constructs/injects| Repo
  App -.->|constructs/injects| TM
  App -.->|constructs/injects| TC
  App -.->|registers| SA
  App -.->|constructs/injects| RC
  App -.->|constructs/injects| SO
  App -.->|constructs/injects| TA
  App -.->|constructs/injects| AU
  App -.->|constructs/injects| SU
  App -.->|constructs/injects| AQ
  App -.->|constructs/injects| AX
  App -.->|constructs/injects| MX
  App -.->|constructs/injects| EX
```

Сплошные стрелки — вызовы/подписки; пунктир — создание и dependency injection.

### Диаграмма 3. Единое изменение cursor

```mermaid
sequenceDiagram
  participant Caller as UI / voice Next
  participant TC as TrainingController
  participant AX as AdvanceTrainingUseCase
  participant AQ as TrainingCommandQueue
  participant RC as TrainingReconciliationCoordinator
  participant Adapter as TrainingStateAdapter
  participant TM as TaskManager
  participant Repo as TrainingApplicationRepository
  Caller->>TC: Next intent
  TC->>AX: execute(expected task + revision)
  AX->>AQ: enqueue cursor-transition(signal)
  AQ-->>AX: execute in FIFO order
  AX->>TM: advanceCursor(expected task + revision)
  TM->>TM: project next cursor
  TM->>Repo: commit cursor patch in current payload
  alt write failed/cancelled
    Repo-->>TM: failure / rollback
    TM-->>AX: explicit failed/cancelled result; no in-memory update
    AX-->>TC: no committed snapshot; keep current phrase/cursor
  else revision conflict
    Repo-->>TM: conflict + current payload
    TM-->>AX: conflict + current snapshot
    AX->>RC: synchronizeCommitted(currentSnapshot, preserve-active-phrase)
    RC->>Adapter: sync current committed snapshot
    Adapter->>TC: sync current snapshot if controller is stale
    Adapter-->>RC: sync result
    RC-->>AX: reconciliation result
    AX-->>Caller: not-committed/conflict; do not advance
  else committed
    Repo-->>TM: committed payload
    TM->>AQ: context.confirmCommit(payload)
    AQ->>AQ: assign revision; freeze full snapshot
    AQ-->>TM: committed TrainingApplicationSnapshot
    TM-->>AX: confirmed snapshot/result
    AX->>RC: synchronizeCommitted(snapshot, cursor)
    RC->>Adapter: sync snapshot with cursor policy
    Adapter->>TC: syncWithTaskSnapshot(snapshot, cursor)
    TC-->>Adapter: sync result
    Adapter-->>RC: sync result
    RC-->>AX: confirmed snapshot/result
    alt controller applies snapshot
      TC->>TC: resolve phraseUid / phraseIndex atomically
      TC-->>Caller: advanced + trainingSync complete
    else controller sync fails
      RC->>RC: retain pending snapshot and policy
      RC->>AQ: holdAfterCurrent(commandId)
      AX-->>Caller: committed + trainingSync pending
    end
  end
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

### Matched operation и порядок относительно Apply

1. `AsrEventRouter` направляет только `sessionRole:'training'` в TrainingController. До создания match intent controller проверяет `AsrService.isActiveSession(engineId, sessionId, sessionRole)`, активную generation операции, `phraseUid`, для которого была запущена речь, и текущую listening phase. `MatchedIntent` сохраняет `engineId`, `sessionId`, `sessionRole`, generation, phraseUid, общую snapshot revision и результат, вычисленный для этой фразы. Поздний или повторный event отбрасывается до persistence.
2. Как только ответ становится matched, controller синхронно ставит in-flight guard и сразу отправляет intent в `MatchedTrainingUseCase.execute()`; до enqueue нельзя делать await TTS, сохранять результат или менять cursor. Команда `matched` получает FIFO sequence вместе с Apply, direction и Next.
3. В начале её queue slot matched use case повторно вызывает `TrainingStateAdapter.isCurrentMatch(intent)`. Если session, generation, phraseUid, revision или phase уже не совпадают — возвращается `stale-event` без записи, ErrorItems и cursor transition. Если совпадают, adapter останавливает текущую training operation; generation становится недействительной до любых следующих await.
4. `TaskManager.prepareMatchedTransition()` рассчитывает обновлённый cursor и опциональное ErrorItems добавление из актуального snapshot. `TrainingApplicationRepository.commitMatchedTransition()` сохраняет phrase result, result-history row, task cursor и, если политика ErrorItems требует, ErrorItems uid одной SQLite transaction. Это одна persistence commit boundary: все изменения commit вместе или все откатываются. Текущие `saveResult()` и settings cursor write не вызываются по отдельности в целевой реализации.
5. После commit queue stamp-ит один `TrainingApplicationSnapshot` revision. Matched use case передаёт snapshot и `updatedPhrase` в `TrainingReconciliationCoordinator.synchronizeCommitted(..., 'cursor', context)`. Только после успешного adapter sync controller публикует обновлённые phrase items/cursor/phraseUid и, если тренировка активна, начинает следующую речевую операцию. При persistence rollback cursor и controller state остаются прежними; если старую речь уже остановили, активная тренировка запускает для прежней phraseUid новую operation/session. При committed-but-sync-pending coordinator хранит также `updatedPhrase`, чтобы retry опубликовал результат после синхронизации.
6. Порядок гонки с Apply задаёт принятие queue: если matched первым получил sequence, его transaction, snapshot sync и публикация завершаются до старта Apply; Apply снимает recovery snapshot уже после cursor advance. Если Apply принят первым, он при запуске инвалидирует прежнюю generation и отменяет session; следующий matched intent не проходит повторную валидацию и возвращает `stale-event` без side effects. Между сравнением и enqueue у controller нет await, поэтому не существует неупорядоченного промежуточного окна.

Вызовы `engineId`, `sessionId`, `sessionRole`, `AsrSessionRegistry`, event routing и lifecycle generation сохраняют действующие значения и фильтры. Проверки после await остаются обязательными: ни callback старой сессии, ни позднее продолжение matched command не может опубликовать cursor/phrase после применения Apply.

```mermaid
sequenceDiagram
  participant ASR as AsrEventRouter / AsrService
  participant TC as TrainingController
  participant MU as MatchedTrainingUseCase
  participant AQ as TrainingCommandQueue
  participant Guard as TrainingStateAdapter
  participant TM as TaskManager
  participant Repo as TrainingApplicationRepository
  participant RC as TrainingReconciliationCoordinator
  ASR->>TC: event(engineId, sessionId, sessionRole)
  TC->>TC: check training role, active session, generation, phraseUid, phase
  alt stale or non-training event
    TC-->>ASR: ignore; no writes
  else match accepted
    TC->>TC: latch intent; capture generation/phraseUid/revision/result
    TC->>MU: execute(intent) without an intervening await
    MU->>AQ: enqueue matched(intent)
    AQ-->>MU: execute at assigned FIFO sequence
    Note over AQ: If Apply has an earlier sequence it invalidates generation first; if matched is earlier, Apply waits until this command completes
    MU->>Guard: isCurrentMatch(intent)
    Guard->>TC: recheck session/generation/phrase/revision
    alt stale after queue wait
      Guard-->>MU: stale-event
      MU-->>TC: no result, ErrorItems, or cursor mutation
    else still current
      MU->>Guard: suspendMatchedOperation(intent)
      Guard->>TC: stop old speech; invalidate generation
      MU->>TM: prepare result + next cursor + optional ErrorItems patch
      MU->>Repo: commitMatchedTransition(patch, expectedBase)
      Repo->>Repo: one SQLite transaction: phrases UPDATE, result INSERT, appSettings task/cursor patch
      alt transaction fails or conflicts
        Repo-->>MU: rollback / conflict; no task or phrase mutation
        opt training was active
          MU->>Guard: restart old phrase with new generation/session
        end
        MU-->>TC: failed/conflict; cursor and phrase remain old
      else transaction commits
        Repo-->>MU: committed payload + updatedPhrase
        MU->>AQ: context.confirmCommit(payload)
        AQ->>AQ: increment common runtime revision once
        AQ-->>MU: immutable TrainingApplicationSnapshot
        MU->>RC: synchronizeCommitted(snapshot, cursor, updatedPhrase)
        RC->>Guard: sync(snapshot, cursor, updatedPhrase)
        Guard->>TC: publish result + cursor + next phrase atomically
        alt sync succeeds
          TC-->>MU: complete; start next speech if active
        else sync fails
          RC->>RC: retain snapshot, policy, updatedPhrase
          RC->>AQ: holdAfterCurrent(commandId)
          MU-->>TC: committed/trainingSync pending
        end
      end
    end
  end
```

## 9. Reverse mode и настройки

Единственная публичная команда — `SetTrainingDirectionUseCase.execute(reverseMode)`. Настройка хранится в общем settings payload, но не принадлежит TaskManager. Команда использует тот же `TrainingCommandQueue`, что Apply и cursor transition. В FIFO slot она сравнивает запрошенное направление с текущим подтверждённым snapshot; совпадение — no-op без сброса cursor. Иначе use case при необходимости приостанавливает речь, затем `TrainingApplicationRepository` коммитит patch `{reverseMode}` внутри актуального полного payload одной DB-транзакцией. Queue присваивает revision; use case передаёт полный snapshot в `TrainingReconciliationCoordinator.synchronizeCommitted(snapshot, 'direction', context)`, после чего adapter синхронизирует controller. При ошибке до commit старое направление остаётся подтверждённым; если речь была приостановлена, controller восстанавливает прежнее состояние и при прежней активности запускает новый old-direction цикл. После commit при sync failure reverseMode остаётся committed, controller сохраняет прежнее целое состояние, а координатор хранит pending snapshot и устанавливает queue barrier. В use case нет отдельного retry state/API.

При неактивной тренировке controller сохраняет inactive phase и после подтверждённой записи разрешает phraseUid по cursor нового направления, но не запускает речь. При активной тренировке use case сначала сохраняет recovery snapshot и отменяет текущую речевую операцию, поскольку изменятся вопрос/ответ и потенциально ASR engine; после persistence controller выбирает отдельный сохранённый cursor `indr`/`indf`, разрешает новую phraseUid и запускает новую операцию. Текущий phraseUid автоматически не переносится между направлениями. Отменённая session не переиспользуется. Если setting persistence падает, восстанавливается старая phrase/direction; если тренировка была активна — запускается новая речевая операция с прежней настройкой. Запоздавшее пользовательское переключение не обгоняет ранее принятое FIFO изменение.

Направление не разворачивает `itemUids`: текущий тренажёр использует `toReverse(rawItem)` для ориентации пары, а индекс получает через выбранный cursor. Выбор cursor и разрешение phraseUid выполняет только TrainingController по одному подтверждённому `reverseMode`; остальные компоненты получают snapshot.

### Диаграмма 5. Изменение reverseMode

```mermaid
sequenceDiagram
  actor UI as Settings
  participant UC as SetTrainingDirectionUseCase
  participant AQ as TrainingCommandQueue
  participant RC as TrainingReconciliationCoordinator
  participant Repo as TrainingApplicationRepository
  participant TC as TrainingController
  participant Adapter as TrainingStateAdapter
  participant SO as SpeechOrchestrator
  UI->>UC: execute(reverseMode)
  UC->>AQ: enqueue direction change(signal)
  AQ-->>UC: execute in FIFO order
  UC->>UC: if already confirmed, return idempotent success
  UC->>TC: capture prior state
  opt training active
    UC->>TC: suspend
    TC->>SO: cancel current speech operation
  end
  UC->>Repo: commit patch {reverseMode} with expectedBase
  Repo->>Repo: one DB transaction; preserve tasks and unrelated settings
  alt revision conflict
    Repo-->>UC: conflict + current committed payload
    UC->>AQ: context.reconcileLatest(payload)
    UC->>RC: synchronizeCommitted(currentSnapshot, preserve-active-phrase)
    RC->>Adapter: sync current committed snapshot
    Adapter->>TC: sync current snapshot if controller is stale
    opt conflict snapshot sync fails
      RC->>RC: retain pending snapshot and policy
      RC->>AQ: holdAfterCurrent(commandId)
    end
    UC-->>UI: not-committed/conflict
  else persistence fails or cancelled
    Repo-->>UC: error; old setting retained
    UC->>TC: restore old phrase/direction/phase
    opt was active
      TC->>SO: start a new old-direction operation
    end
  else persisted
    Repo-->>UC: committed payload
    UC->>AQ: context.confirmCommit(payload)
    AQ->>AQ: assign revision; freeze full snapshot
    AQ-->>UC: committed TrainingApplicationSnapshot
    UC->>RC: synchronizeCommitted(snapshot, direction)
    RC->>Adapter: sync snapshot
    Adapter->>TC: syncWithTaskSnapshot(snapshot, direction)
    alt synchronization succeeds
      TC->>TC: select saved indr/indf; resolve phraseUid atomically
      opt was active
        TC->>SO: start new operation for selected phrase
      end
    else synchronization fails
      RC->>RC: retain one pending snapshot
      RC->>AQ: holdAfterCurrent(commandId)
    end
  end
```

Для неизменяемости task state: `getAppSettingValue('taskList')` временно возвращает deep clone для массивов/объектов и setter клонирует input. Долгосрочно task ключи доступны только repository/TaskManager; generic settings API исключает `taskList`/`selectedTaskName` из публичного write type либо помечается deprecated. Чтение прочих scalar settings остаётся без изменений. Совместимость persisted JSON сохраняется: имена полей и legacy selected task normalization прежние.

### Диаграмма 6. Reconciliation barrier и retry

```mermaid
sequenceDiagram
  participant RC as TrainingReconciliationCoordinator
  participant Queue as TrainingCommandQueue
  participant Adapter as TrainingStateAdapter
  participant TC as TrainingController
  participant UI as Recovery control
  participant Repo as TrainingApplicationRepository
  RC->>RC: retain pending snapshot, policy, commandId
  RC->>Queue: holdAfterCurrent(commandId)
  RC-->>UI: committed-sync-pending
  Note over Queue: New commands get FIFO sequence but execute no work while barrier is held
  UI->>RC: retry()
  RC->>Queue: runAtBarrier(commandId, retry work)
  Queue-->>RC: exclusive recovery slot before queued commands
  RC->>Adapter: readLatestPayload()
  Adapter->>Repo: read one committed settings payload
  Repo-->>Adapter: task + selected name + reverseMode
  Adapter-->>RC: latest payload
  RC->>Queue: context.reconcileLatest(payload)
  Queue-->>RC: immutable snapshot with current revision
  RC->>Adapter: sync(snapshot, saved policy, committed phrase result?)
  Adapter->>TC: syncWithTaskSnapshot(snapshot, policy)
  alt snapshot applied, already current, or safely stale
    TC-->>Adapter: success
    Adapter-->>RC: success
    RC->>RC: clear pending record
    RC->>Queue: releaseBarrier(commandId)
    Queue->>Queue: resume original FIFO sequence
  else sync still fails
    TC-->>Adapter: failed; retain prior controller state
    Adapter-->>RC: failed
    RC->>RC: retain pending record and barrier
    RC-->>UI: committed-sync-pending
  end
```

Cloud sync обрабатывает payload через один `SettingsSyncService`: валидирует/нормализует payload и ставит внешнюю замену в `TrainingCommandQueue`. `TrainingApplicationRepository` записывает task/direction fields единым patch в одной транзакции, queue формирует snapshot, после чего controller синхронизируется либо ставится reconciliation barrier. Запрещена прямая замена settings singleton в обход очереди. Если облако меняет активное задание, применять Apply semantics или восстанавливать облачные cursors — оставленный открытый продуктовый вопрос; сама запись и синхронизация в любом случае идут по общей очереди.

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

Порядок сборки в composition root: сначала `TrainingApplicationRepository`, `TrainingCommandQueue`, SpeechOrchestrator и TaskManager; затем controller с deferred `AdvanceTrainingUseCase`/`MatchedTrainingUseCase` ports; после controller создаётся один `TrainingStateAdapter`, затем `TrainingReconciliationCoordinator(queue, adapter)` и Apply/direction/matched/advance/task mutation use cases с теми же instances. Composition root связывает deferred ports после создания объектов. UI получает только command APIs и coordinator retry/status. Очередь не импортирует controller, TaskManager не инжектирует controller, прямой TaskManager → TrainingController вызовов нет. Все подписки и teardown принадлежат composition root.

## 12. План рефакторинга

| Этап | Файлы / API | Удаляемые обходы | Тесты и инварианты | Критерий завершения |
|---|---|---|---|---|
| 1. Контракты и characterization | `tasks/*Contracts`, `training/*Contracts`, `TrainingCommandQueue`, `TrainingReconciliationCoordinator`, `TrainingStateAdapter`, `ApplyTaskUseCase`, `SetTrainingDirectionUseCase`, `AdvanceTrainingUseCase`, `MatchedTrainingUseCase`; cursor/apply/matched tests | Пока ничего | Зафиксировать FIFO order включая matched-vs-Apply, wrap, direction, matched transaction boundary, persistence vs post-commit sync errors, ASR session/generation guards | Контракты согласованы; определены результаты, cancellation, общая revision и единственный retry owner |
| 2. Task domain | Новый чистый builder/model; `getNextItemUid.ts`, `TaskEditor.tsx` | `CreateTask` с неявным `Date.now`, скрытое чтение store в build | Builder boundary/time/ErrorItems inputs, preview determinism | Одинаковый набор входов даёт одинаковые itemUids |
| 3. TaskManager и repository | `settings.ts`, новый TaskManager/TrainingApplicationRepository | Прямой task setter и `getItemUid('next')` | Load/save/select/create/draft/error/failure/copy mutation/cursor transaction; заменить тест, ожидающий advance при persistence failure | Task mutations принадлежат менеджеру; persisted JSON совместим; cursor меняется только после commit |
| 4. TaskEditor integration | `TaskEditor.tsx` | UI сохранение через settings; local taskList как источник активного state | draft isolation, Save as, Reload stale array, Apply failure | Любое редактирование до Apply не меняет active task |
| 5. TrainingController | Новый controller, `SpeechTrainerPhrase.tsx`, cursor helpers, `MatchedTrainingUseCase` | React phraseIndex как primary state; matched/Next duplicate paths | forward/reverse/empty/uid resolve; failure/cancel не меняют cursor/phrase; matched result/cursor atomicity; recovery snapshot | Controller без React и владеет phraseUid/transition; matched uses the same command queue and commit boundary |
| 6. Speech/actions integration | `TrainerActions.ts`, `SpeechTrainerPhrase.tsx`, `speechOrchestrator.ts` при нужде только API | `nextPhraseHandlerRef`, UI callback DI | cancel in-flight, stale session, old generation, repeat/Next, matched-vs-Apply FIFO in both orders | TrainerActions вызывает controller; orchestrator отдельный; ASR role/session/generation guards preserved |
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
5. Как корректировать сохранённые cursors, если `itemUids` изменился вне Apply и индекс вышел за новую границу: clamp, reset или reject/repair?

Решены данным уточнением и больше не являются открытыми: reverse использует независимые `indf`/`indr`, выбирает сохранённый cursor нового направления, не переносит прежний phraseUid и не разворачивает `itemUids`; при активной тренировке старая операция отменяется и после commit стартует новая, при неактивной речь не стартует. Неудачный Apply возобновляет ранее активную фразу новой речевой операцией; пустой task приводит к `phraseUid=null`; быстрые команды сериализуются; успешная persistence с временной ошибкой синхронизации требует единого reconciliation retry.

## 15. Файлы, изученные при анализе

- `App.tsx`; корневой composition root.
- `src/helpers/getNextItemUid.ts`; `src/helpers/buildResultUpdate.ts`; `src/helpers/statistics.ts`.
- `src/db/settings.ts`; `src/db/speechDb.ts`.
- `src/components/TaskEditor.tsx`; `SpeechTrainerPhrase.tsx`; `trainingAsrResultHandler.ts`; `Score.tsx`; `Settings.tsx`; `BarChart.tsx`; `SpeechCompare.ts`.
- `src/speech/actions/TrainerActions.ts`; `src/speech/flow/speechOrchestrator.ts`.
- `src/speech/asr/AsrService.ts`, `AsrEventRouter.ts`, `AsrSessionRegistry.ts`, `types.ts`; `src/speech/tts/TtsCoordinator.ts`.
- `src/debug/debugCommands.ts`; `src/debug/registerDebugApi.ts`.
- `__tests__/taskCursorAdvance.test.ts`; `settingsTaskCursorPersistence.test.ts`; `TrainerActions.test.ts`; `speechOrchestrator.test.ts`; `trainingAsrResultHandler.test.ts`; `AsrServiceLifecycle.test.ts`; `AsrSessionRegistry.test.ts`; `AsrEventRouter.test.ts`; `App.test.tsx`; cursor/task builder tests (`getNextItemUid.*`, `phraseSelection.test.ts`, `learningScenario.test.ts`).

