# Command Voice Interface

Документ описывает фактический поток от распознанного текста до действия тренажёра и возврата к ожиданию. Диаграммные ID связываются с исходником через таблицу соответствия; в рамках этой задачи меняется только документация.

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
    EVT["CM_TA_04 Native result → event"] --> CHECK["CM_TB_01 Registry.accepts"]
    CHECK -->|unknown / stopped / invalid| DROP["Отбросить"]
    CHECK --> ROUTE["CM_TC_01 routeAsrResultByRole"]
    ROUTE -->|training| TRAIN["CM_TL_01 handleTrainingAsrResult"]
    ROUTE -->|command| MGR["CM_TD_02 role + engineId + sessionId"]
    MGR -->|совпали| CTRL["CM_TE_02 controller.handleResult"]
    MGR -->|нет| DROP
    CTRL --> MATCH["CM_TF_01 matcher.match"]
~~~

## Создание и остановка сессии

SpeechTrainerPhrase.ensureCommandSession запускается после получения Training identity. Gate требует активный экран, актуальный выбранный engine, активную Training session и engine с префиксом vosk-. Manager.activate сериализует старты promise/generation и вызывает AsrService.startSession({engineId:'vosk-ru', sessionRole:'command'}). Сервис проверяет Vosk для command, разрешение микрофона, готовит модель, создаёт native session, регистрирует и запускает её. prepareCommandEngine не меняет выбранный Training engine. Generation очищает сессию при отменённом запуске.

Затем manager создаёт controller, запускает с identity и регистрирует TTS participant. При deactivate он инвалидирует generation, останавливает controller, снимает participant и останавливает точную identity. Незавершённый старт инвалидируется stopSession('command'). Экран деактивирует command при cleanup/уходе и неподдерживаемом Training engine. Registry ведёт active/draining/stopped.

~~~mermaid
flowchart TD
    UI["CM_XA_01 ensureCommandSession"] --> GATE{"Training active + Vosk + экран активен?"}
    GATE -->|нет| NO["Command не запускается"]
    GATE -->|да| MGR["CM_TD_01 activate / createSession"]
    MGR --> START["CM_TA_01 startSession"]
    START --> PREP["CM_TA_02 Подготовка Vosk"]
    PREP --> CTRL["CM_TE_01 controller.start(identity)"]
    CTRL --> ACTIVE["CM_TD_09 Manager хранит identity"]
    ACTIVE --> STOP["CM_TD_04 deactivate / stopExact"]
~~~

## Wake word и сопоставление

Wake word — «слушай». Каждая partial/final гипотеза проверяется отдельно; тексты не накапливаются и после wake word распознавание не перезапускается. Matcher нормализует регистр/пунктуацию и ищет только точную непрерывную фразу с первого токена. Нет fuzzy matching, пропуска слов или ведущих произвольных слов. Registry требует wake word в начале фраз и проверяет prefix-коллизии.

Полное совпадение запускается сразу, в том числе на partial. Одно ведущее «слушай» включает RECOGNIZING_COMMAND с таймаутом 5 секунд; partial не продлевают таймер. На время TTS таймер заморожен, resume продолжает остаток.

~~~mermaid
flowchart TD
    HYP["CM_TE_02 Гипотеза"] --> MATCH["CM_TF_01 normalize / match"]
    MATCH --> REG["CM_TG_01 Фразы"]
    MATCH -->|точно совпало| RUN["CM_TE_03 runCommand"]
    MATCH -->|leading wake word| WINDOW["CM_TE_04 RECOGNIZING_COMMAND; 5 секунд"]
    MATCH -->|wake отсутствует / не ведущий| IGNORE["Ожидание"]
    WINDOW -->|совпадение| RUN
    WINDOW -->|timeout| POST["CM_TE_05 POST_ACTIONS / prompt"]
    RUN --> POST
    POST --> IDLE["CM_TE_07 WAITING_WAKE_WORD"]
~~~

Состояния: WAITING_WAKE_WORD, RECOGNIZING_COMMAND, EXECUTING_COMMAND, POST_ACTIONS. Во время execution/post-actions события игнорируются. ASR error логируется; stop отменяет async-поколение и очищает таймер.

## Действия и TTS

executeTrainerCommand реализует repeat_last_word и next_word. Первая произносит текущий вопрос через speakAndListen: остановка Training ASR, TTS, запуск Training session заново. Вторая вызывает handleNextPhrasePress, которая проверяет отмену/активность, сохраняет проекцию курсора и показывает следующую фразу. previous_word и pause зарегистрированы, но не имеют логики executor.

TtsCoordinator.speakAndWait сериализует реплики, приостанавливает участников перед TTS и возобновляет в обратном порядке после TtsService.speak/waitFinish, включая ошибку. Command participant вызывает controller.suspend и AsrService.pauseSession, после озвучивания resumeSession и controller.resume с остатком таймаута. Ошибка pause/resume останавливает session и снимает participant. Ошибка исполнения даёт error prompt, после чего controller возвращается к ожиданию.

~~~mermaid
sequenceDiagram
    participant CTRL as CM_TE_05 Controller
    participant COORD as CM_TI_01 TtsCoordinator
    participant MGR as CM_TD_03 Command participant
    participant ASR as CM_TA_03 AsrService
    participant TTS as CM_TJ_01 TtsService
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

## Связь объектов и доставка события из SpeechTrainerPhrase

Диаграмма показывает первичную сборку зависимостей и позднее поступление результата. Подписка компонента на AsrService и внутренние DeviceEventEmitter listeners — отдельные уровни.

~~~mermaid
sequenceDiagram
    participant UI as SpeechTrainerPhrase
    participant MGR as CommandAsrSessionManager
    participant ACTIONS as TrainerCommandExecutor
    participant ASR as AsrService
    participant REG as AsrSessionRegistry
    participant JAVA as Native event bridge
    participant ROUTER as AsrEventRouter
    participant CTRL as CommandAsrController
    Note over UI: CM_XA_03 создаёт commandActionsRef с async no-op значениями
    UI->>UI: Создаёт commandSessionManagerRef
    UI->>MGR: CM_XA_04 new Manager(AsrService, TtsCoordinator, undefined, callback)
    MGR->>MGR: CM_TD_08 Сохраняет зависимости и подставляет reportError default
    Note over UI: CM_XA_05 Callback замыкает commandId и вызывает executeTrainerCommand, читая commandActionsRef.current. Значение undefined включает reportError по умолчанию
    UI->>ACTIONS: CM_XA_06 createTrainerCommandActions(dependencies)
    Note over UI: getCurrentQuestion и isTrainerActive — closures. getTrainingEngineId — ссылка на функцию. handleNextPhrase вызывает handleNextPhrasePress
    ACTIONS-->>UI: CM_TH_03 TrainerCommandActions с repeatLastWord и nextWord, обе возвращают Promise
    UI->>UI: Присваивает commandActionsRef.current актуальный объект действий
    Note over UI: Каждый render заменяет ref текущими callbacks. Manager callback читает mutable ref только при вызове
    UI->>ASR: CM_XA_07 useEffect передаёт callback результата в subscribeResults
    ASR->>ASR: CM_TA_05 DeviceEventEmitter.addListener(SpeechResult, AudioCaptureError, AsrSessionEnded)
    Note over UI: CM_XA_10 cleanup вызывает deactivate() без await, затем unsubscribe. unsubscribe удаляет DeviceEventEmitter listeners
    UI->>MGR: CM_XA_01 ensureCommandSession → activate()
    MGR->>ASR: CM_TA_01 await startSession(vosk-ru, command)
    ASR-->>MGR: Promise resolves с engineId/sessionId/sessionRole
    MGR->>CTRL: CM_TD_05 new Controller(executeCommand wrapper, speakAndWait wrapper, log)
    CTRL->>CTRL: CM_TE_06 Сохраняет переданные dependencies
    Note over MGR: CM_TD_06 wrapper вызывает сохранённый Manager executeCommand. Controller не знает о компоненте
    MGR->>CTRL: start(identity)
    JAVA-->>ASR: CM_JA_01 SpeechResult JSON с role и session identity
    ASR->>ASR: CM_TA_06 валидирует payload и формирует AsrResultEvent
    ASR->>REG: accepts(event)
    REG-->>ASR: accepts=true для допустимой identity, иначе событие отброшено
    ASR->>UI: Вызывает callback компонента только после accepts
    UI->>ROUTER: CM_XA_08 routeAsrResultByRole(evt, {training, command})
    ROUTER->>MGR: CM_XA_09 command closure вызывает ref.current?.handleResult(event)
    MGR->>MGR: CM_TD_02 проверяет current, role, engineId и sessionId
    MGR->>CTRL: current.controller.handleResult(event)
    CTRL->>CTRL: CM_TE_02 matcher.match(event.text)
    Note over CTRL: При совпадении запускается void runCommand(...). ASR callback не ожидает Promise команды
~~~

При создании компонента commandActionsRef сначала содержит async no-op функции. Manager создаётся один раз и получает AsrService, TtsCoordinator, undefined для reportError и callback выполнения. Значение undefined включает default parameter reportError конструктора.

Четвёртый аргумент Manager — closure commandId => executeTrainerCommand(commandId, commandActionsRef.current). Она не сохраняет старую копию действий, а читает текущее значение ref при вызове. Это позволяет долгоживущему Manager использовать callbacks, обновляемые на каждом render.

На render компонент вызывает createTrainerCommandActions и присваивает возвращённый объект в ref. Передаются getter текущего вопроса, ссылка getAsrEngineId, predicate активности с mutable refs и поколением, а также closure isCancelled => handleNextPhrasePress(isCancelled). Функция возвращает Promise-действия repeatLastWord и nextWord. Первое вызывает speakAndListen, второе вызывает переданный handler следующей фразы.

Подписка useEffect передаёт callback компонента в AsrService.subscribeResults. Сервис устанавливает отдельные listeners DeviceEventEmitter. Для результата он валидирует поля, формирует AsrResultEvent, проверяет Registry.accepts и только затем вызывает callback компонента. Callback маршрутизирует событие через routeAsrResultByRole; command closure читает commandSessionManagerRef.current и передаёт event в Manager. При cleanup экран вызывает deactivate() без await, затем unsubscribe снимает DeviceEventEmitter listeners.

## Выполнение команды и возврат Promise

~~~mermaid
sequenceDiagram
    participant CTRL as CommandAsrController
    participant MGR as CommandAsrSessionManager
    participant UI as SpeechTrainerPhrase callback
    participant EXEC as executeTrainerCommand
    participant ACTION as TrainerCommandActions closures
    participant FLOW as speechOrchestrator
    participant ASR as AsrService
    participant TTS as TtsCoordinator
    participant NATIVE as TtsService
    CTRL->>CTRL: CM_TE_03 runCommand(commandId, generation)
    CTRL->>MGR: CM_TD_06 await dependencies.executeCommand(commandId)
    MGR->>UI: Вызывает callback, переданный компонентом в Manager
    UI->>EXEC: CM_XA_05 executeTrainerCommand(commandId, commandActionsRef.current)
    alt repeat_last_word
        EXEC->>ACTION: CM_TH_01 await actions.repeatLastWord()
        ACTION->>FLOW: CM_TK_01 speakAndListen(question, training engine, cancel closure)
        FLOW->>ASR: CM_TA_03 stopSession(training)
        FLOW->>ASR: CM_TA_07 prepareEngine(training engine)
        FLOW->>ASR: CM_TA_08 startAudioCapture()
        FLOW->>TTS: CM_TI_01 speakAndWait(question)
        Note over TTS: TTS action path pauses participants, calls speak and waitFinish, then resumes participants in finally
        TTS->>NATIVE: speak(question), waitFinish(utteranceId)
        alt speakAndListen succeeds
            NATIVE-->>TTS: Promise resolves on finish
            TTS-->>FLOW: Promise resolves after participant resume
            FLOW->>ASR: startSession(training engine)
            FLOW-->>ACTION: Resolves with identity or null
            ACTION-->>EXEC: repeatLastWord Promise resolves
        else TTS/start fails
            NATIVE--xTTS: Promise rejects on native error
            TTS--xFLOW: speakAndListen rejects
            FLOW--xACTION: repeatLastWord rejects
            ACTION--xEXEC: action rejection reaches Executor await
        end
    else next_word
        EXEC->>ACTION: CM_TH_04 await actions.nextWord()
        ACTION->>UI: handleNextPhrase closure(isCancelled)
        UI->>UI: CM_XA_02 await handleNextPhrasePress(isCancelled)
        Note over UI: Сохраняет проекцию курсора, применяет переход и в finally освобождает transition lock
        UI-->>ACTION: Promise resolves после перехода
        ACTION-->>EXEC: nextWord Promise resolves
    end
    alt executeTrainerCommand Promise resolves
        EXEC-->>UI: executeTrainerCommand Promise resolves
        UI-->>MGR: callback компонента Promise resolves
        MGR-->>CTRL: Manager wrapper Promise resolves
        CTRL->>CTRL: await завершён, затем runPostActions(generation)
    else любой action Promise rejects
        EXEC--xUI: async executeTrainerCommand rejects
        UI--xMGR: callback возвращает rejected Promise
        MGR--xCTRL: Controller await попадает в try/catch
        CTRL->>CTRL: failed=true, runPostActions(error prompt)
    end
    opt post-action prompt есть (timeout или execution error)
        CTRL->>MGR: CM_TD_07 dependencies.speakAndWait(text) wrapper
        MGR->>TTS: this.tts.speakAndWait(text)
        TTS->>TTS: CM_TI_02 tail.then сериализует utterance
        TTS->>MGR: await participant.pause()
        MGR->>CTRL: controller.suspend()
        MGR->>ASR: CM_TD_03 pauseSession(command identity)
        TTS->>NATIVE: speak(prompt), waitFinish(utteranceId)
        NATIVE-->>TTS: completion или rejection
        TTS->>MGR: finally participant.resume()
        MGR->>ASR: resumeSession(command identity)
        MGR->>CTRL: controller.resume()
        TTS-->>MGR: speakAndWait Promise settles
        MGR-->>CTRL: wrapper Promise settles and runPostActions ловит TTS rejection
    end
    CTRL->>CTRL: CM_TE_05 state → WAITING_WAKE_WORD
~~~

Controller создаётся Manager-ом после await AsrService.startSession вернул identity. Переданный в Controller executeCommand — wrapper commandId => this.executeCommand(commandId). Controller зависит от callback и не знает о компоненте или Executor. Аналогично speakAndWait wrapper вызывает this.tts.speakAndWait(text).

После совпадения Matcher Controller вызывает void runCommand(...), поэтому обработчик ASR не ждёт исполнения. Внутри runCommand Controller await-ит injected callback. Manager вызывает callback компонента, а тот запускает async executeTrainerCommand с актуальными actions из ref. Executor выбирает нужную ветку и await-ит соответствующее Promise-действие. Разрешение Promise проходит обратно по тем же callback-слоям в Controller; rejection также поднимается до try/catch в runCommand.

В ветке repeat_last_word action await-ит speakAndListen. Этот отдельный TTS путь останавливает Training session, подготавливает engine/capture, говорит через TtsCoordinator и затем создаёт Training session. В ветке next_word Executor await-ит actions.nextWord, та вызывает handleNextPhrase closure, а он — async handleNextPhrasePress. Handler ждёт сохранение проекции курсора и освобождает transition lock в finally. Persistence helper сам ловит ошибку записи и передаёт её callback-у; другие rejection действия попадут в Controller catch. previous_word и pause остаются без реализации.

Post-action TTS Controller — отдельный путь: он вызывается только при наличии prompt (timeout/error). runPostActions await-ит injected speakAndWait, Manager wrapper передаёт вызов coordinator. Coordinator сериализует через tail, ждёт pause participants, TtsService.speak и waitFinish, затем в finally возобновляет приостановленных участников в обратном порядке. После завершения или перехвата TTS rejection Controller переходит в WAITING_WAKE_WORD. При успешной команде без prompt он возвращается в ожидание без post-action озвучивания.

## ID → исходный код

Все диаграммы используют общую схему CM_XX_YY. XX закреплён за исходным файлом: JA — Java, XA — TSX, TA–TL — TypeScript. YY уникален в пределах исходного файла и не сбрасывается между диаграммами. Повторное использование ID означает тот же логический узел.

| ID | Узел | Файл и метод |
|---|---|---|
| CM_JA_01 | Native ASR event bridge | [RnJavaConnectorModule.java](../android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java) — onNativeResult, emitNativeResult |
| CM_XA_01 | Экран/gate командной сессии | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — ensureCommandSession |
| CM_XA_02 | Переход к следующей фразе | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — handleNextPhrasePress |
| CM_XA_03 | Инициализация actions ref | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — commandActionsRef |
| CM_XA_04 | Создание manager ref и объекта | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — commandSessionManagerRef initialization |
| CM_XA_05 | Callback выполнения с чтением ref | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — executeCommand constructor argument |
| CM_XA_06 | Сборка и присваивание trainer actions | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — createTrainerCommandActions assignment |
| CM_XA_07 | Подписка компонента на ASR | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — useEffect, subscribeResults |
| CM_XA_08 | Передача события в role router | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — subscription callback |
| CM_XA_09 | Command consumer closure | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — command callback using manager ref |
| CM_XA_10 | Cleanup subscription и Manager | [SpeechTrainerPhrase.tsx](../src/components/SpeechTrainerPhrase.tsx) — useEffect cleanup |
| CM_TL_01 | Training result handler | [trainingAsrResultHandler.ts](../src/components/trainingAsrResultHandler.ts) — handleTrainingAsrResult |
| CM_TA_01 | Создание ASR-сессии | [AsrService.ts](../src/speech/asr/AsrService.ts) — startSession |
| CM_TA_02 | Подготовка Command Vosk | [AsrService.ts](../src/speech/asr/AsrService.ts) — prepareCommandEngine |
| CM_TA_03 | Управление ASR session | [AsrService.ts](../src/speech/asr/AsrService.ts) — pauseSession, resumeSession, stopSession |
| CM_TA_04 | Получение результата ASR | [AsrService.ts](../src/speech/asr/AsrService.ts) — subscribeResults |
| CM_TA_05 | Регистрация native listeners | [AsrService.ts](../src/speech/asr/AsrService.ts) — DeviceEventEmitter.addListener calls |
| CM_TA_06 | Валидация/сборка event и вызов callback | [AsrService.ts](../src/speech/asr/AsrService.ts) — SpeechResult listener внутри subscribeResults |
| CM_TA_07 | Подготовка Training engine | [AsrService.ts](../src/speech/asr/AsrService.ts) — prepareEngine |
| CM_TA_08 | Запуск общего audio capture | [AsrService.ts](../src/speech/asr/AsrService.ts) — startAudioCapture |
| CM_TB_01 | Проверка допустимости события | [AsrSessionRegistry.ts](../src/speech/asr/AsrSessionRegistry.ts) — accepts |
| CM_TC_01 | Роутинг события по роли | [AsrEventRouter.ts](../src/speech/asr/AsrEventRouter.ts) — routeAsrResultByRole |
| CM_TD_01 | Запуск/создание command session | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — activate, createSession |
| CM_TD_02 | Проверка identity входного события | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — handleResult |
| CM_TD_03 | Pause participant команды | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — callbacks createSession |
| CM_TD_04 | Деактивация/остановка | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — deactivate, stopExact |
| CM_TD_05 | Создание Controller | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — createSession |
| CM_TD_06 | Вызов executeCommand wrapper | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — injected executeCommand callback passed to Controller |
| CM_TD_07 | Вызов speakAndWait wrapper | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — speakAndWait callback passed to Controller |
| CM_TD_08 | Constructor Manager и defaults | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — constructor |
| CM_TD_09 | Сохранение активной identity | [CommandAsrSessionManager.ts](../src/speech/commands/CommandAsrSessionManager.ts) — createSession, assignment to current |
| CM_TE_01 | Controller lifecycle | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — start, stop, setState |
| CM_TE_02 | Обработка command hypothesis | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — handleResult |
| CM_TE_03 | Запуск команды и ожидание callback | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — runCommand |
| CM_TE_04 | Таймер/wake window | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — armTimeout, suspend, resume |
| CM_TE_05 | Post-actions и возврат в idle | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — runPostActions |
| CM_TE_06 | Зависимости Controller | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — constructor, CommandAsrDependencies |
| CM_TE_07 | Состояние ожидания wake word | [CommandAsrController.ts](../src/speech/commands/CommandAsrController.ts) — initial stateValue, setState |
| CM_TF_01 | Точный matcher | [CommandMatcher.ts](../src/speech/commands/CommandMatcher.ts) — match, normalizeAsrText |
| CM_TG_01 | Реестр команд/фраз | [CommandRegistry.ts](../src/speech/commands/CommandRegistry.ts) — defaultCommandRegistry, getCommands |
| CM_TH_01 | Действие repeatLastWord | [TrainerCommandExecutor.ts](../src/speech/commands/TrainerCommandExecutor.ts) — createTrainerCommandActions.repeatLastWord |
| CM_TH_02 | Выбор действия executor | [TrainerCommandExecutor.ts](../src/speech/commands/TrainerCommandExecutor.ts) — executeTrainerCommand |
| CM_TH_03 | Создание объекта TrainerCommandActions | [TrainerCommandExecutor.ts](../src/speech/commands/TrainerCommandExecutor.ts) — createTrainerCommandActions |
| CM_TH_04 | Действие nextWord | [TrainerCommandExecutor.ts](../src/speech/commands/TrainerCommandExecutor.ts) — createTrainerCommandActions.nextWord |
| CM_TI_01 | Общий TTS coordinator | [TtsCoordinator.ts](../src/speech/tts/TtsCoordinator.ts) — speakAndWait |
| CM_TI_02 | Сериализация по tail | [TtsCoordinator.ts](../src/speech/tts/TtsCoordinator.ts) — speakAndWait tail.then |
| CM_TJ_01 | Native TTS service | [TtsService.ts](../src/speech/tts/TtsService.ts) — speak, waitFinish |
| CM_TK_01 | Training speak/listen flow | [speechOrchestrator.ts](../src/speech/flow/speechOrchestrator.ts) — speakAndListen |
