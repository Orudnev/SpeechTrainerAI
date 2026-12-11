# Command Voice Interface

Документ описывает фактический поток от распознанного текста до действия тренажёра и возврата к ожиданию. Диаграммные ID продублированы в исходном коде рядом с соответствующими реализациями.

## Назначение и граница аудио

Command ASR запускается только после успешного старта Training Vosk при активной Training-сессии. Training Android SpeechRecognizer и OpenAI/Whisper командный режим не запускают. Training и Command используют отдельные Vosk-сессии. Command создаётся как vosk-ru с ролью command; Training может использовать vosk-en или vosk-ru.

Аудио — только контекст: **Микрофон → PCM / Vosk → Распознанный текст**. PCM от общего источника маршрутизируется отдельным потребителям. Production использует обычный Vosk recognizer; Grammar применяется только в debug WAV runner.

## Главный поток

~~~mermaid
flowchart LR
    MIC["Микрофон → PCM / Vosk"] --> TEXT["Распознанный текст"]
    TEXT --> NATIVE["CM_JA_01 Native result event"]
    NATIVE --> EVT["CM_TA_04 ASR event"]
    EVT --> ROUTE["CM_TC_01 Маршрут по sessionRole"]
    ROUTE -->|command| MGR["CM_TD_02 Проверка identity"]
    MGR --> CTRL["CM_TE_02 Гипотеза"]
    CTRL --> MATCH["CM_TF_01 Точный matcher"]
    MATCH --> REG["CM_TG_01 Реестр команд"]
    CTRL --> RUN["CM_TE_03 Выполнение"]
    RUN --> EXEC["CM_TH_02 Executor"]
    EXEC -->|next_word| ACTION["CM_XA_02 Действие тренажёра"]
    EXEC -->|repeat_last_word| REPEAT["CM_TH_01 Повтор текущего вопроса"]
    REPEAT --> TTS["CM_TI_01 TTS coordinator"]
    TTS --> RESUME["CM_TD_03 Pause / resume"]
    RESUME --> MIC
    ROUTE -->|training| TRAIN["CM_TL_01 Training result handler"]
~~~

## ASR-событие и разделение ролей

После распознавания Java-bridge находит runtime по паре engineId/sessionId. onNativeResult передаёт результат в FIFO dispatcher; emitNativeResult собирает JSON с engineId, sessionId, sessionRole, типом partial/final, текстом и error-полями и отправляет его в React Native как SpeechResult. Session role берётся из runtime, связанного с этой сессией. Это точка передачи результата из native слоя приложению; детали PCM/Vosk остаются за границей описания.

AsrService.subscribeResults разбирает SpeechResult JSON, валидирует поля и формирует AsrResultEvent. AsrSessionRegistry.accepts отклоняет неизвестные и stopped-сессии; partial разрешён только для active, final также для draining. Ошибки захвата приходят отдельным событием и проверяются по identity.

Единственная подписка SpeechTrainerPhrase вызывает routeAsrResultByRole: training идёт в handleTrainingAsrResult, command — в CommandAsrSessionManager.handleResult. Поэтому command-текст не сравнивается с ответом. Training handler проверяет роль; ошибку обрабатывает только для активной сессии, останавливает её и уведомляет экран. Обычные результаты меняют ответ только в listening-фазе.

Manager передаёт событие controller только при совпадении sessionRole, engineId и sessionId текущей сессии. Controller повторяет эти проверки, проверяет active/suspended и игнорирует устаревшие результаты.

~~~mermaid
flowchart TD
    EVT["EV_TA_01 Native result → event"] --> CHECK["EV_TB_01 Registry.accepts"]
    CHECK -->|unknown / stopped / invalid| DROP["Отбросить"]
    CHECK --> ROUTE["EV_TC_01 routeAsrResultByRole"]
    ROUTE -->|training| TRAIN["EV_TL_01 handleTrainingAsrResult"]
    ROUTE -->|command| MGR["EV_TD_01 role + engineId + sessionId"]
    MGR -->|совпали| CTRL["EV_TE_01 controller.handleResult"]
    MGR -->|нет| DROP
    CTRL --> MATCH["EV_TF_01 matcher.match"]
~~~

## Создание и остановка сессии

SpeechTrainerPhrase.ensureCommandSession запускается после получения Training identity. Gate требует активный экран, актуальный выбранный engine, активную Training session и engine с префиксом vosk-. Manager.activate сериализует старты promise/generation и вызывает AsrService.startSession({engineId:'vosk-ru', sessionRole:'command'}). Сервис проверяет Vosk для command, разрешение микрофона, готовит модель, создаёт native session, регистрирует и запускает её. prepareCommandEngine не меняет выбранный Training engine. Generation очищает сессию при отменённом запуске.

Затем manager создаёт controller, запускает с identity и регистрирует TTS participant. При deactivate он инвалидирует generation, останавливает controller, снимает participant и останавливает точную identity. Незавершённый старт инвалидируется stopSession('command'). Экран деактивирует command при cleanup/уходе и неподдерживаемом Training engine. Registry ведёт active/draining/stopped.

~~~mermaid
flowchart TD
    UI["CS_XA_01 ensureCommandSession"] --> GATE{"Training active + Vosk + экран активен?"}
    GATE -->|нет| NO["Command не запускается"]
    GATE -->|да| MGR["CS_TD_01 activate / createSession"]
    MGR --> START["CS_TA_01 startSession"]
    START --> PREP["CS_TA_02 Подготовка Vosk"]
    PREP --> CTRL["CS_TE_01 controller.start(identity)"]
    CTRL --> ACTIVE["CS_TD_02 Manager хранит identity"]
    ACTIVE --> STOP["CS_TD_03 deactivate / stopExact"]
~~~

## Wake word и сопоставление

Wake word — «слушай». Каждая partial/final гипотеза проверяется отдельно; тексты не накапливаются и после wake word распознавание не перезапускается. Matcher нормализует регистр/пунктуацию и ищет только точную непрерывную фразу с первого токена. Нет fuzzy matching, пропуска слов или ведущих произвольных слов. Registry требует wake word в начале фраз и проверяет prefix-коллизии.

Полное совпадение запускается сразу, в том числе на partial. Одно ведущее «слушай» включает RECOGNIZING_COMMAND с таймаутом 5 секунд; partial не продлевают таймер. На время TTS таймер заморожен, resume продолжает остаток.

~~~mermaid
flowchart TD
    HYP["WM_TE_01 Гипотеза"] --> MATCH["WM_TF_01 normalize / match"]
    MATCH --> REG["WM_TG_01 Фразы"]
    MATCH -->|точно совпало| RUN["WM_TE_02 runCommand"]
    MATCH -->|leading wake word| WINDOW["WM_TE_03 RECOGNIZING_COMMAND; 5 секунд"]
    MATCH -->|wake отсутствует / не ведущий| IGNORE["Ожидание"]
    WINDOW -->|совпадение| RUN
    WINDOW -->|timeout| POST["WM_TE_04 POST_ACTIONS / prompt"]
    RUN --> POST
    POST --> IDLE["WM_TE_05 WAITING_WAKE_WORD"]
~~~

Состояния: WAITING_WAKE_WORD, RECOGNIZING_COMMAND, EXECUTING_COMMAND, POST_ACTIONS. Во время execution/post-actions события игнорируются. ASR error логируется; stop отменяет async-поколение и очищает таймер.

## Действия и TTS

executeTrainerCommand реализует repeat_last_word и next_word. Первая произносит текущий вопрос через speakAndListen: остановка Training ASR, TTS, запуск Training session заново. Вторая вызывает handleNextPhrasePress, которая проверяет отмену/активность, сохраняет проекцию курсора и показывает следующую фразу. previous_word и pause зарегистрированы, но не имеют логики executor.

TtsCoordinator.speakAndWait сериализует реплики, приостанавливает участников перед TTS и возобновляет в обратном порядке после TtsService.speak/waitFinish, включая ошибку. Command participant вызывает controller.suspend и AsrService.pauseSession, после озвучивания resumeSession и controller.resume с остатком таймаута. Ошибка pause/resume останавливает session и снимает participant. Ошибка исполнения даёт error prompt, после чего controller возвращается к ожиданию.

~~~mermaid
sequenceDiagram
    participant CTRL as TT_TE_01 Controller
    participant COORD as TT_TI_01 TtsCoordinator
    participant MGR as TT_TD_01 Command participant
    participant ASR as TT_TA_01 AsrService
    participant TTS as TT_TJ_01 TtsService
    CTRL->>COORD: speakAndWait
    COORD->>MGR: pause
    MGR->>CTRL: suspend / freeze timeout
    MGR->>ASR: pauseSession(identity)
    COORD->>TTS: speak, waitFinish
    TTS-->>COORD: finish / error
    COORD->>MGR: resume
    MGR->>ASR: resumeSession(identity)
    MGR->>CTRL: resume / remaining timeout
    CTRL->>CTRL: POST_ACTIONS → WAITING_WAKE_WORD
~~~

## ID → исходный код

В главной диаграмме используется префикс CM. В подробных диаграммах используются собственные префиксы: EV — маршрутизация событий, CS — создание/остановка сессии, WM — wake word и matcher, TT — TTS. После префикса идут код исходного файла и номер узла. JA — Java, XA — TSX, TA–TL — TypeScript. Таблица ниже фиксирует главные CM-ID; локальные ID подробных диаграмм перечислены отдельно. Номера не сбрасываются внутри диаграммы.

| ID | Узел | Файл и метод |
|---|---|---|
| CM_JA_01 | Native ASR event bridge | [RnJavaConnectorModule.java](../android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java) — onNativeResult, emitNativeResult |
| CM_XA_01 | Экран/gate | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — ensureCommandSession |
| CM_XA_02 | Следующее слово | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — handleNextPhrasePress |
| CM_TL_01 | Training result | [trainingAsrResultHandler.ts](../src/components/trainingAsrResultHandler.ts) — handleTrainingAsrResult |
| CM_TA_01 | Создание сессии | [AsrService.ts](../src/speech/asr/AsrService.ts) — startSession |
| CM_TA_02 | Подготовка Command Vosk | [AsrService.ts](../src/speech/asr/AsrService.ts) — prepareCommandEngine |
| CM_TA_03 | Pause/resume/stop | [AsrService.ts](../src/speech/asr/AsrService.ts) — pauseSession, resumeSession, stopSession |
| CM_TA_04 | ASR event | [AsrService.ts](../src/speech/asr/AsrService.ts) — subscribeResults |
| CM_TB_01 | Допустимость события | [AsrSessionRegistry.ts](../src/speech/asr/AsrSessionRegistry.ts) — accepts |
| CM_TC_01 | Роутинг по роли | [AsrEventRouter.ts](../src/speech/asr/AsrEventRouter.ts) — routeAsrResultByRole |
| CM_TD_01 | Создание command | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — activate, createSession |
| CM_TD_02 | Проверка identity | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — handleResult |
| CM_TD_03 | TTS pause participant | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — callbacks createSession |
| CM_TD_04 | Деактивация | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — deactivate, stopExact |
| CM_TE_01 | Controller lifecycle | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — start, stop, setState |
| CM_TE_02 | Гипотеза | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — handleResult |
| CM_TE_03 | Исполнение | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — runCommand |
| CM_TE_04 | Таймер | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — armTimeout, suspend, resume |
| CM_TE_05 | Post actions | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — runPostActions |
| CM_TF_01 | Matcher | [CommandMatcher.ts](../src/speech/commands/CommandMatcher.ts) — match, normalizeAsrText |
| CM_TG_01 | Реестр | [CommandRegistry.ts](../src/speech/commands/CommandRegistry.ts) — defaultCommandRegistry, getCommands |
| CM_TH_01 | Повтор вопроса | [TrainerCommandExecutor.ts](../src/speech/commands/TrainerCommandExecutor.ts) — createTrainerCommandActions |
| CM_TH_02 | Executor | [TrainerCommandExecutor.ts](../src/speech/commands/TrainerCommandExecutor.ts) — executeTrainerCommand |
| CM_TI_01 | Координатор TTS | [TtsCoordinator.ts](../src/speech/tts/TtsCoordinator.ts) — speakAndWait |
| CM_TJ_01 | Native TTS bridge | [TtsService.ts](../src/speech/tts/TtsService.ts) — speak, waitFinish |
| CM_TK_01 | Training flow | [speechOrchestrator.ts](../src/speech/flow/speechOrchestrator.ts) — speakAndListen |

### Локальные ID подробных диаграмм

Эти ID принадлежат только своей диаграмме; одинаковая реализация получает локальный ID в контексте каждой схемы.

| ID | Диаграмма / узел | Файл и метод |
|---|---|---|
| EV_TA_01 | Роутинг: ASR event | [AsrService.ts](../src/speech/asr/AsrService.ts) — subscribeResults |
| EV_TB_01 | Роутинг: приём сессией | [AsrSessionRegistry.ts](../src/speech/asr/AsrSessionRegistry.ts) — accepts |
| EV_TC_01 | Роутинг по роли | [AsrEventRouter.ts](../src/speech/asr/AsrEventRouter.ts) — routeAsrResultByRole |
| EV_TD_01 | Проверка command identity | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — handleResult |
| EV_TE_01 | Передача в controller | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — handleResult |
| EV_TF_01 | Сопоставление текста | [CommandMatcher.ts](../src/speech/commands/CommandMatcher.ts) — match |
| EV_TL_01 | Training result handler | [trainingAsrResultHandler.ts](../src/components/trainingAsrResultHandler.ts) — handleTrainingAsrResult |
| CS_XA_01 | Gate командной сессии | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — ensureCommandSession |
| CS_TD_01 | Создание command session | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — activate, createSession |
| CS_TA_01 | Создание ASR session | [AsrService.ts](../src/speech/asr/AsrService.ts) — startSession |
| CS_TA_02 | Подготовка Vosk | [AsrService.ts](../src/speech/asr/AsrService.ts) — prepareCommandEngine |
| CS_TE_01 | Старт controller | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — start |
| CS_TD_02 | Хранение активной identity | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — createSession |
| CS_TD_03 | Деактивация | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — deactivate, stopExact |
| WM_TE_01 | Обработка гипотезы | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — handleResult |
| WM_TF_01 | Точный matcher | [CommandMatcher.ts](../src/speech/commands/CommandMatcher.ts) — match, normalizeAsrText |
| WM_TG_01 | Варианты команд | [CommandRegistry.ts](../src/speech/commands/CommandRegistry.ts) — getCommands |
| WM_TE_02 | Запуск действия | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — runCommand |
| WM_TE_03 | Окно команды | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — armTimeout |
| WM_TE_04 | Таймаут/post-actions | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — runPostActions |
| WM_TE_05 | Возврат в ожидание | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — setState |
| TT_TE_01 | Controller вызывает речь | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — runPostActions |
| TT_TI_01 | Очередь TTS и participants | [TtsCoordinator.ts](../src/speech/tts/TtsCoordinator.ts) — speakAndWait |
| TT_TD_01 | Пауза command session | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — pause/resume callbacks |
| TT_TA_01 | Native ASR pause/resume | [AsrService.ts](../src/speech/asr/AsrService.ts) — pauseSession, resumeSession |
| TT_TJ_01 | Завершение озвучивания | [TtsService.ts](../src/speech/tts/TtsService.ts) — speak, waitFinish |
