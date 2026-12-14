# Архитектурный анализ TaskManager, TrainingController и SpeechOrchestrator

## 1. Основа анализа

- Ветка: `master`
- HEAD: `7c9f82fc4875cc0252ae0ab5c80068779cf8f77e`
- Рабочее дерево на момент анализа: чистое (`git status --short --branch` показал только `## master...origin/master`).
- Анализ выполнен по исходному коду этой ревизии. Код и существующие файлы не менялись.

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

`Score.tsx` берёт reverse mode, выбранные темы и текущий task через settings/helpers. Он должен читать immutable snapshot TaskManager и TrainingController, не менять state. `Settings.tsx` сейчас меняет `reverseMode` через `setAppSettingValue`; переключение направления следует маршрутизировать через TrainingController (который согласует active cursor/current phrase) и сохранять настройку через settings/task facade. ASR engine selection продолжает идти в свой settings/service API.

`debugCommands.ts` содержит `synchCloudToLocal`: после получения payload вызывает `applyAppSettingsPayload`, затем сохраняет в БД. Cloud sync должен быть application-level внешним событием, сериализованно принято TaskManager, затем TrainingController должен получить подтверждённое активное task изменение. Команда не должна оставлять старый кэш.

Корневой `App.tsx` сейчас является UI root: запускает `AsrService.initAllEngines`, регистрирует debug API, держит навигацию и рендерит экраны; экземпляры TaskManager/TrainingController там пока не создаются. Целевая сборка сервисов должна происходить в `App.tsx` либо в вызываемом им bootstrap-модуле, но task/training алгоритмы не должны оказаться в App. `handlePageChange` сейчас сохраняет полный settings snapshot при уходе со Settings, что также нужно перевести на repository/facade boundary.

## 4. Карта операций и будущие владельцы

| Текущий API/операция | Текущее место и поведение | Целевой владелец |
|---|---|---|
| `CreateTask` | `helpers/getNextItemUid.ts`, генерация расписания, `Date.now()` внутри | Task domain `buildTaskItems(input, now)` |
| `buildTaskItems` / preview calculation | `TaskEditor.tsx`, включая чтение task list для ErrorItems | Task domain/application; все входы явные: items/topics/error UIDs/limits/reverse/now |
| `taskList`, `selectedTaskName` read/write | `db/settings.ts` singleton; многими компонентами | TaskManager + repository; settings bridge на время миграции |
| `getItemUid('current'/'next')` | `helpers/getNextItemUid.ts`; `next` сразу мутирует глобальный cursor | TaskManager read `getActiveTask`; переход cursor командует TrainingController через TaskManager API |
| `advanceTaskCursorIfActive` | helper + `saveTaskCursorProjectionToDb`; cancellation-aware persistence | TaskManager `advanceCursor(expectedRevision, direction, signal)` с одной политикой ошибки |
| `GetLearnTaskUid`, `getTaskItemIndex` | helper; uid→loaded item index | чистые selector/domain функции; controller хранит `phraseUid`, UI selector вычисляет index |
| Apply / Save as / Reload / draft | `TaskEditor.tsx`, местами заменяет активный state | UI draft + `TaskManager.applyDraft/saveAs/reloadDraft` |
| ErrorItems update | `TaskEditor.tsx`, вызывается тренажёром | `TaskManager.addErrorItem(uid)` |
| matched persistence and transition | `SpeechTrainerPhrase.handleMatched` | TrainingController координирует результат и запрос transition; ResultRepository сохраняет результат |
| manual Next | `SpeechTrainerPhrase.handleNextPhrasePress` | TrainingController `next()` |
| `TrainerActions.nextPhrase` | callback через React ref | DI на TrainingController `next()` |
| `speakAndListen` | `speech/flow/speechOrchestrator.ts` | оставить SpeechOrchestrator; вызвать через порт из TrainingController |
| task stats/current item | `Score.tsx` + settings/helpers | readonly TaskManager/TrainingController snapshots |
| reverse mode | `Settings.tsx`, читается тренажёром и ASR engine selector | `TrainingController.setDirection`; settings facade сохраняет значение и публикует настройку |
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
  getSnapshot(): Readonly<TaskManagerState>;
  subscribe(listener: () => void): () => void;
  getActiveTask(): Readonly<LearnTask> | null;
  selectDraftTask(name: string): TaskDraft;
  createDraft(input: TaskDraftInput): TaskDraft;
  applyDraft(draft: TaskDraft, options?: { requestId?: string }): Promise<ApplyResult>;
  saveAs(draft: TaskDraft, name: string): Promise<void>;
  addErrorItem(uid: string): Promise<void>;
  advanceCursor(expected: CursorExpectation, direction: Direction): Promise<CursorResult>;
  setReverseMode(value: boolean): Promise<void>;
  replaceFromExternalSnapshot(payload: unknown): Promise<void>;
  reload(): Promise<void>;
}

interface TrainingController {
  getSnapshot(): Readonly<TrainingState>; // phraseUid, derived phrase, phase/counters
  subscribe(listener: () => void): () => void;
  start(): Promise<void>;
  stop(): Promise<void>;
  next(): Promise<void>;
  onMatched(result: MatchResult): Promise<void>;
  applyActiveTask(task: Readonly<LearnTask>): Promise<void>; // internal coordinator port
  setDirection(reverse: boolean): Promise<void>;
}

interface SpeechOrchestrator {
  speakAndListen(text: string, engineId: AsrEngineId,
    isCancelled: () => boolean): Promise<AsrSessionIdentity | null>;
  cancelTrainingOperation(): Promise<void>;
}
```

Контракты иллюстративны: полезно различать `ApplyResult = {status:'applied', task} | {status:'failed', error} | {status:'superseded'}`; не передавать наружу изменяемый task. В API `advanceCursor` передавать ожидаемую идентичность task и активного cursor/revision, чтобы отклонить устаревший transition. Ошибка persistence должна быть явной и не менять память.

### 5.4. События

- TaskManager: `tasksChanged`, `activeTaskChanged`, `directionChanged`, `taskProgressChanged`, `externalSnapshotApplied`.
- TrainingController: публикует единый неизменяемый `TrainingState` snapshot; отдельное событие для каждого поля не требуется.
- SpeechOrchestrator/ASR события остаются в текущем `AsrService` контракте (`engineId`, `sessionId`, `sessionRole`).
- Все подписки возвращают disposer. React подписывается в effect и вызывает disposer при unmount.
- Порядок событий: repository commit → TaskManager обновил snapshot → TaskManager event → TrainingController обработал подтверждённый snapshot → training snapshot event → UI render.
- Исключение для Apply координируется синхронным application command (ниже), чтобы обеспечить немедленное отображение сразу по завершении persistence, не ждать UI round-trip.

## 6. Семантика cursor и reverseMode

1. `indf` — текущая позиция прямого прохода; `indr` — текущая позиция обратного прохода. На текущей реализации reverse меняет выбор cursor и ориентацию вопрос/ответ, но не порядок `itemUids`.
2. `getNextTaskCursor` трактует cursor как текущий элемент: следующий — `cursor + 1`, wrap к `0`. Следовательно «первая фраза» нового задания — `itemUids[0]` независимо от направления; меняется только поле активного cursor. Не следует выбирать последний uid при reverse без подтверждения продуктом: код этого не делает.
3. На Apply новый `itemUids` берётся из draft preview. Оба курсора нормализуются: если список пуст — 0; если заполнен — оба устанавливаются в 0 согласно требованию начинать новое задание с первой фразы. Для обычного cursor transition при изменившемся списке `clamp`/reset policy ещё надо решить: безопасный вариант нормализовать индекс в `[0, length-1]`, а удалённый текущий uid считать переходом в первую позицию.
4. Controller хранит `phraseUid`; загруженный индекс вычисляет selector `findIndex`. Если uid не найден после обновления массива, состояние разрешается через TaskManager-confirmed current cursor, не через устаревший index.
5. `setDirection` сериализуется с cursor transition. По текущему поведению при переключении направления выбирается uid на сохранённом противоположном cursor, а не сохраняется текущий uid. Это лучше всего сохраняет существующую семантику двух независимых прогрессов. UI, ASR engine selection и TrainingController получают одно подтверждённое значение reverse mode.
6. Требуется продуктово решить: должно ли изменение направления выбирать противоположный сохранённый cursor (текущее поведение), либо сохранять текущую фразу и переставлять только ориентацию; также что делать с cursor при удалении/переформировании `itemUids` вне Apply.

### Единый cursor transition

Один application command `TrainingController.advance(reason)` вычисляет целевую позицию через чистую domain функцию, передаёт TaskManager ожидаемую revision/cursor. TaskManager сохраняет projection cancellation-aware и только после подтверждённого commit заменяет snapshot и публикует событие. Controller обновляет `phraseUid` по подтверждённой задаче. `matched` и UI/voice Next используют одну команду; Apply использует coordinated reset transaction с двумя курсорами 0. Безуспешное сохранение не продвигает текущий cursor ни в памяти, ни в UI.

## 7. Apply: согласованность, отмена и concurrency

### 7.1. Предлагаемый алгоритм

Вызов TaskManager сериализуется через очередь/lock (либо monotonic request revision с исключением устаревших запросов). Подготовка использует immutable draft и явный `now`. Проверяются уникальность имени, limits, topics, uid списка и активность целевого task. Затем получаем свежую task/settings revision и строим новый task snapshot с обоими cursor = 0. До persistence новое состояние не публикуется и не помещается в глобальный store.

Затем TaskManager вызывает coordinator TrainingController: запоминается текущий `TrainingState` (включая phraseUid, cursor expectation и phase), operation generation инвалидируется, текущий TTS/ASR отменяется через существующую команду SpeechOrchestrator/AsrService. Controller блокирует matched/Next от старого поколения и дожидается остановки текущей async речевой операции. Поздние ASR события и continuation старого `speakAndListen` игнорируются по существующим `engineId`/`sessionId` проверкам плюс локальному operation generation guard контроллера.

TaskRepository атомарно сохраняет task list + selected name в рамках одного актуального settings snapshot. Другие настройки должны браться из актуального store непосредственно перед транзакцией и конкурентные записи сериализуются общим writer. Только после commit TaskManager публикует новый active task. Controller обнуляет phraseUid, выбирает `itemUids[0]` (либо null для пустого задания), ставит соответствующий курсор в 0 и публикует новый TrainingState. UI видит применённое состояние немедленно после завершения Apply.

Если persistence падает: TaskManager не меняет active snapshot и не публикует activeTaskChanged. Controller восстанавливает сохранённое до Apply состояние (фраза/cursor/phase); если операция была отменена, перезапускает старую речевую операцию через текущий orchestrator при условии, что тренировка до Apply была активна. Никакой matched/cursor progress не подтверждается от stale операции. Это сохраняет phrase/progress, хотя может повторно произнести прежний prompt; продуктовое поведение такого восстановления можно уточнить.

### 7.2. Инвариант и сложные случаи

- **DB failure после cancel:** cancel не означает commit состояния. Старые task/cursor/phrase остаются; training возобновляется со старой phrase. Новое задание не активируется.
- **TTS/ASR в полёте:** Apply ждёт cancellation boundary/завершение операции, не считает текущую фразу завершённой и не делает cursor advance.
- **Старый ASR result:** `AsrSessionRegistry`/`AsrService.isActiveSession(engineId, sessionId)` остаются первым фильтром. Controller дополнительно проверяет, что capture generation операции совпадает с актуальной тренировкой до обработки matched. Это guard состояния, не замена ASR session identity.
- **Быстрый повторный Apply:** сериализовать запросы; определить политику последнего draft. Предлагается последовательно завершать запись, а queued draft проверять на актуальной revision. Более простой вариант — latest-wins до persistence, но начатая транзакция обязана завершиться/откатиться прежде, чем следующая активируется.
- **Cursor успел измениться:** весь matched/Next/Apply проходит через одну очередь TaskManager. Draft Apply строится на актуальной task revision; reset обоих курсоров является намеренной частью успешного Apply, а не записью старого cursor snapshot.
- **Unsaved full settings collision:** все settings writers должны использовать общую очередь/транзакционный patch repository. Task write не может сериализовать давний копированный AppSettings и потерять, например, новый reverseMode/cloud preference.

### Диаграмма 2. Apply

```mermaid
sequenceDiagram
  actor UI as TaskEditor
  participant TM as TaskManager
  participant TC as TrainingController
  participant SO as SpeechOrchestrator
  participant Repo as TaskRepository/settings
  UI->>TM: applyDraft(immutable draft)
  TM->>TM: validate + build candidate, cursors=0
  TM->>TC: prepareApply(candidate, request generation)
  TC->>TC: capture prior phrase/cursor/phase; invalidate old continuation
  TC->>SO: cancelTrainingOperation()
  SO-->>TC: speech stopped; stale result guard remains
  TM->>Repo: save task list + selected task (atomic)
  alt persistence fails
    Repo-->>TM: error / rollback
    TM-->>TC: abortApply(prior state)
    TC->>SO: resume prior phrase if previously active
    TC-->>UI: prior training state + Apply error
  else commit succeeds
    Repo-->>TM: committed snapshot
    TM->>TM: publish active task only now
    TM-->>TC: activeTaskChanged(candidate)
    TC->>TC: clear old phrase; choose candidate.itemUids[0], or null
    TC-->>UI: new task and first phrase immediately
  end
```

Отмена речи предшествует persistence по требуемой последовательности, но является отменяемой подготовкой, а не логическим commit. Если speech stack не позволяет безопасно возобновить старую операцию после stop, сохранение старого phraseUid/cursor в контроллере обязательно; при провале записи тренировка стартует заново на той же фразе.

## 8. Целевые зависимости и речевой поток

`TaskManager` зависит от `TaskRepository`, domain функций, clock и event publisher. `TrainingController` зависит от read/command порта TaskManager, phrase/result repository и интерфейса SpeechOrchestrator. TaskManager не импортирует controller напрямую: coordinator задаётся портом при сборке либо единым `ApplyTaskUseCase` владеет согласованием. Предпочтительно `ApplyTaskUseCase` application-level coordinator, чтобы TaskManager оставался владельцем изменения task data, TrainingController — training state, без циклического импорта.

`TrainerActions` получает `TrainingController.next` и другие действия через constructor DI. `SpeechOrchestrator` не знает о TaskManager, TrainingController или React. React не передаёт callbacks внутрь application services, а вызывает сервисы и рендерит подписанные snapshots.

### Диаграмма 1. Целевая архитектура

```mermaid
flowchart LR
  TE[TaskEditor UI] -->|method: draft / apply| TM[TaskManager]
  SP[SpeechTrainerPhrase UI] -->|method: next / start / stop| TC[TrainingController]
  SP -->|subscribe: TrainingState| TC
  TE -->|subscribe: task snapshot| TM
  TC -->|method port: advance/reset task cursor| TM
  TM -->|events: activeTaskChanged / tasksChanged| TC
  TM -->|repository calls| Repo[(TaskRepository / settings)]
  TC -->|speech port| SO[SpeechOrchestrator]
  SO -->|TTS / ASR / AudioCapture| ASR[Existing speech services]
  ASR -->|events: engineId + sessionId| SO
  SO -.->|DI in App.tsx| TC
  TM -.->|DI in App.tsx| TC
  TC -.->|DI| TA[TrainerActions facade]
  TA -->|method: next| TC
  App[App.tsx composition root] -.->|constructs/injects| TM
  App -.->|constructs/injects| TC
  App -.->|constructs/injects| SO
```

Сплошные стрелки — вызовы/подписки; пунктир — создание и dependency injection.

### Диаграмма 3. Единое изменение cursor

```mermaid
sequenceDiagram
  participant Caller as matched / Next / Apply
  participant TC as TrainingController
  participant TM as TaskManager
  participant Repo as TaskRepository
  Caller->>TC: advance(reason) or apply(task)
  TC->>TM: request transition(expected task + cursor revision)
  TM->>TM: project cursor (or reset both to 0 for Apply)
  TM->>Repo: persist projection
  alt write failed/cancelled
    Repo-->>TM: failure
    TM-->>TC: rejected; old cursor remains visible
  else committed
    Repo-->>TM: committed
    TM->>TM: commit immutable snapshot + publish event
    TM-->>TC: confirmed task snapshot
    TC->>TC: resolve phraseUid / phraseIndex; Apply clears old uid first
    TC-->>Caller: transition complete
  end
```

Cursor persistence выполняется TaskManager repository boundary. Controller видит новый cursor только после commit. Для Apply порядок подготовки речевой отмены описан в диаграмме 2; общий паттерн подтверждения task-state здесь тот же.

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

Операция `TrainingController.setDirection(value)` должна быть единственной точкой изменения направления для тренировки. Она сериализуется с переходами, просит TaskManager/SettingsRepository сохранить `reverseMode`, затем выбирает cursor направления из подтверждённого task snapshot и заново разрешает phrase uid. ASR engine id пересчитывается по уже существующей `getAsrEngineId()` логике после публикации настройки. Пока миграция не завершена, `Settings` вызывает фасад, который внутри синхронно обновляет settings и информирует controller; прямой setter в компоненте постепенно запрещается.

Для неизменяемости task state: `getAppSettingValue('taskList')` временно возвращает deep clone для массивов/объектов и setter клонирует input. Долгосрочно task ключи доступны только repository/TaskManager; generic settings API исключает `taskList`/`selectedTaskName` из публичного write type либо помечается deprecated. Чтение прочих scalar settings остаётся без изменений. Совместимость persisted JSON сохраняется: имена полей и legacy selected task normalization прежние.

Cloud sync обрабатывает payload через один `SettingsSyncService`: валидирует/нормализует payload, сериализованно записывает полный snapshot, после commit вызывает TaskManager `replaceFromExternalSnapshot`, затем TrainingController синхронизируется по той же Apply-like правилам. Если облако меняет неактивные настройки, сохранить phrase/cursor можно; если active task/reverse меняется — продуктовая политика должна быть явной. Нельзя сперва менять глобальный singleton, а потом пытаться уведомить кэш.

## 10. TaskEditor / ErrorItems / функции построения

- Разделить `TaskDraft` от `LearnTask`. Любое изменение slider/topic/selection меняет только локальный draft; выбор dropdown выбирает объект draft, не выбранный активный task.
- `TaskManager.preview(draft, {now})` или чистая функция `buildTaskItems(input)` принимает `items`, task config, `errorItemUids`, `reverseMode`, `now`. Ни чтения settings, ни React, ни `Date.now()` внутри domain logic.
- Инжектировать `Clock.now()` в TaskManager/use case и `CreateTask`-замену; один `now` передавать во все категории/preview строки, чтобы таблица и список совпадали.
- `ErrorItems` остаётся специальной задачей в application/domain: `addErrorItem(uid)` idempotent, не дублирует uid, ограничение task count и политика удаления задаются явным контрактом. Константы не экспортировать из TaskEditor.
- `Apply` обновляет активный выбранный task атомарно по правилам выше. `Save as` создаёт и сохраняет новый task, но отдельно решить, должен ли он активироваться немедленно; текущий UI сохраняет его selected. `Reload` возвращает draft из активного TaskManager snapshot и заново строит preview на локальном `loadedItems`.
- Статистика получает immutable task/current phrase snapshot и selected topics через application APIs.

## 11. Миграция потребителей и DI

1. **TaskEditor:** убрать прямые `get/setAppSettingValue`, `saveAppSettingsToDb`; использовать draft APIs `getDraft/selectDraft/updateDraft/preview/apply/saveAs/reload`. Подписка освобождается в effect.
2. **SpeechTrainerPhrase:** оставить отображение, сравнение текста/кнопки и подписку; переносить phrase state, match/Next transition, current phrase resolution и cancellation в TrainingController небольшими подэтапами. ErrorItems вызывает TaskManager.
3. **TrainerActions/voice commands:** dependency `nextPhrase` заменяется injection `TrainingController.next`; voice-command executor сохраняет cancellation predicate и не обращается к React refs.
4. **Score:** заменить `getSelectedTaskTopics/getItemUid/GetLearnTaskUid` на read snapshots/selectors. Не давать Score право менять cursor.
5. **Settings:** reverse mode направить через controller/settings facade. Остальные settings оставить на generic API. Cloud sync — через SettingsSyncService.
6. **debugCommands:** команды диагностики читают TaskManager; cloud import использует внешнюю snapshot команду. Удалить только после миграции API.
7. **AsrService:** `getAsrEngineId` продолжает получать подтверждённый direction. AudioCapture/PCM routing/lifecycle не менять в рамках этой задачи.

Порядок создания в `App.tsx`: settings repository + phrase/result repositories → SpeechOrchestrator (адаптер над существующими сервисами) → TaskManager → TrainingController (получает task port и speech port) → Apply coordinator/SettingsSyncService → TrainerActions (получает controller) → React tree. Связь event subscription и teardown принадлежит composition root. Чтобы избежать цикла TaskManager↔TrainingController, `ApplyTaskUseCase` получает оба порта и оркестрирует prepare/cancel → persistence → commit/sync.

## 12. План рефакторинга

| Этап | Файлы / API | Удаляемые обходы | Тесты и инварианты | Критерий завершения |
|---|---|---|---|---|
| 1. Контракты и characterization | Новые `tasks/*Contracts`, `training/*Contracts`; тесты cursor/apply semantics | Пока ничего | Зафиксировать wrap, direction, persistence errors, existing ASR guards | Контракты согласованы; исходные гарантии покрыты тестами |
| 2. Task domain | Новый чистый builder/model; `getNextItemUid.ts`, `TaskEditor.tsx` | `CreateTask` с неявным `Date.now`, скрытое чтение store в build | Builder boundary/time/ErrorItems inputs, preview determinism | Одинаковый набор входов даёт одинаковые itemUids |
| 3. TaskManager и repository | `settings.ts`, новый TaskManager/SettingsTaskRepository | Прямой task setter и `getItemUid('next')` | Load/save/select/create/draft/error/failure/copy mutation/cursor transaction | Task mutations принадлежат менеджеру; persisted JSON совместим |
| 4. TaskEditor integration | `TaskEditor.tsx` | UI сохранение через settings; local taskList как источник активного state | draft isolation, Save as, Reload stale array, Apply failure | Любое редактирование до Apply не меняет active task |
| 5. TrainingController | Новый controller, `SpeechTrainerPhrase.tsx`, cursor helpers | React phraseIndex как primary state; matched/Next duplicate paths | forward/reverse/empty/uid resolve; persistence errors не меняют cursor | Controller без React и владеет phraseUid/transition |
| 6. Speech/actions integration | `TrainerActions.ts`, `SpeechTrainerPhrase.tsx`, `speechOrchestrator.ts` при нужде только API | `nextPhraseHandlerRef`, UI callback DI | cancel in-flight, stale session, old generation, repeat/Next | TrainerActions вызывает controller; orchestrator отдельный |
| 7. Score/Settings/cloud sync | `Score.tsx`, `Settings.tsx`, `debugCommands.ts`, `settings.ts` | Все прямые task/reverse writes через store; внешний cloud replace | stats selectors, reverse sync, cloud update/reload and active task event | Нет устаревшего TaskManager cache; прочие settings не теряются |
| 8. Удаление legacy и проверка | consumers, helpers, `App.tsx`, tests | Deprecated task APIs после нулевого числа потребителей | полный регрессионный набор persistence/cancellation/ASR | Поиск не находит обходов; инварианты и runtime wiring подтверждены |

Каждый этап должен быть отдельным небольшим изменением. На этапах 3–7 временный compatibility adapter допускает старые читатели, но все новые записи направляются в TaskManager. Не удалять helper API, пока `rg` не подтвердит отсутствие потребителей.

## 13. Стратегия тестирования

Набор тестов расширять вместе с этапами, сохраняя существующие тесты как characterization.

- **TaskManager:** загрузка/нормализация и совместимость JSON; create/update/select; draft isolation; ErrorItems deduplication; builder deterministic `now`; repository failure; read/write copy isolation; только task patch меняет task поля и не теряет остальные settings.
- **TrainingController:** initial sync по активному cursor; phraseUid→loaded index; matched/Next единый переход; wrap; обе стороны `indf`/`indr`; direction switch; пустое задание; Apply всегда очищает старый uid, даже если он присутствует в новом списке; новое задание начинается с индекса 0.
- **Apply integration/concurrency:** happy path event order; сохранение падает до activation; cancel вызванной операции + восстановление старой phrase; stale ASR after Apply; две быстрые Apply; cursor update одновременно с подготовкой Apply; task revision mismatch; внешний cloud replace.
- **Settings persistence:** сохранить текущие `settingsTaskCursorPersistence.test.ts` guarantees: cancellation до/во время DELETE/INSERT, race native commit. Расширить транзакционный тест для полного Task Apply, сериализованных settings writers, сохранения не связанных task настроек.
- **Speech regression:** сохранить `AsrServiceLifecycle`, `AsrSessionRegistry`, `AsrEventRouter`, `speechOrchestrator`, `trainingAsrResultHandler`, command session manager tests. Не менять model engineId/sessionId, role routing, PCM/AudioCapture lifecycle.
- **UI thinness:** компонентные тесты для подписки/unsubscribe, отображения snapshots, нажатий как вызовов сервисов; не тестировать там domain cursor algorithm.

Найденные релевантные текущие тесты: `__tests__/taskCursorAdvance.test.ts`, `settingsTaskCursorPersistence.test.ts`, `TrainerActions.test.ts`, `speechOrchestrator.test.ts`, `trainingAsrResultHandler.test.ts`, `AsrServiceLifecycle.test.ts`, `AsrSessionRegistry.test.ts`, `AsrEventRouter.test.ts`, `App.test.tsx`. Тестов непосредственно TaskEditor/SpeechTrainerPhrase в просмотренном списке нет.

## 14. Открытые продуктовые/технические вопросы

1. Подтвердить, что «первая фраза reverse» — `itemUids[0]` с reverse mapping вопрос/ответ (так работает текущий код), а не последний элемент.
2. При переключении reverse mode оставлять отдельный progress каждого направления или удерживать текущий phrase uid? Сегодня используются отдельные cursors; код поддерживает первый вариант.
3. При неудаче Apply после успешной отмены, автоматически возобновлять старый prompt/ASR или оставаться в idle с той же видимой фразой и кнопкой продолжения? Для инварианта достаточно не терять phrase/cursor.
4. Должна ли Save as активировать новый task? Текущая реализация выбирает его и сохраняет как selected.
5. Что делать с пустым заданием: разрешить Apply с `phraseUid=null` и остановленной речью или считать draft невалидным?
6. Нужно ли применять новую конфигурацию ErrorItems к активному task немедленно при каждой ошибке ответа, и как удалять uid из неё после успешного ответа?
7. При cloud sync, меняющем активное задание, использовать Apply semantics (reset cursor/phrase) или восстанавливать облачные cursors? Текущая payload синхронизация заменяет весь taskList; отдельного правила нет.
8. Допустимы ли повторные быстрые Apply как FIFO или latest-wins до начала persistence? Нужна UX политика для disable Apply/in-progress.
9. Следует ли разделить task storage в отдельную таблицу в будущей миграции, или JSON snapshot является долгосрочным форматом? Для описанного рефакторинга изменение схемы не требуется.

## 15. Файлы, изученные при анализе

- `App.tsx`; корневой composition root.
- `src/helpers/getNextItemUid.ts`; `src/helpers/buildResultUpdate.ts`; `src/helpers/statistics.ts`.
- `src/db/settings.ts`; `src/db/speechDb.ts`.
- `src/components/TaskEditor.tsx`; `SpeechTrainerPhrase.tsx`; `trainingAsrResultHandler.ts`; `Score.tsx`; `Settings.tsx`; `BarChart.tsx`; `SpeechCompare.ts`.
- `src/speech/actions/TrainerActions.ts`; `src/speech/flow/speechOrchestrator.ts`.
- `src/speech/asr/AsrService.ts`, `AsrEventRouter.ts`, `AsrSessionRegistry.ts`, `types.ts`; `src/speech/tts/TtsCoordinator.ts`.
- `src/debug/debugCommands.ts`; `src/debug/registerDebugApi.ts`.
- `__tests__/taskCursorAdvance.test.ts`; `settingsTaskCursorPersistence.test.ts`; `TrainerActions.test.ts`; `speechOrchestrator.test.ts`; `trainingAsrResultHandler.test.ts`; `AsrServiceLifecycle.test.ts`; `AsrSessionRegistry.test.ts`; `AsrEventRouter.test.ts`; `App.test.tsx`; cursor/task builder tests (`getNextItemUid.*`, `phraseSelection.test.ts`, `learningScenario.test.ts`).

