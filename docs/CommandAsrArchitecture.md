# Архитектура Command Voice Interface

Документ описывает код на HEAD репозитория. Узлы с одинаковым ID на разных схемах обозначают тот же логический модуль; комментарий с ID находится рядом с основной реализацией. Production Command ASR сейчас использует отдельную Vosk session, но не включает Grammar.








```mermaid
flowchart LR
    UI["C01_01 SpeechTrainerPhrase"] -->|starts after Training Vosk| MGR["C01_02 CommandAsrSessionManager"]
    MGR -->|role command, vosk-ru| ASR["C01_03 AsrService"]
    CAP["C01_04 AudioCaptureManager"] --> ROUTER["C01_05 PcmAudioRouter"]
    ROUTER -->|independent queues/workers| VOSK["C01_07 Vosk sessions"]
    ASR --> NATIVE["C01_06 Native session runtime"]
    NATIVE --> ROUTER
    VOSK -->|session-tagged events| ASR
    ASR --> EVENT["C02_04 Role event router"]
    EVENT -->|training| UI
    EVENT -->|command| CTRL["C02_05 CommandAsrController"]
    CTRL --> MATCH["C03_03 CommandMatcher"]
    MATCH --> REG["C03_02 CommandRegistry"]
    CTRL --> EXEC["C02_06 TrainerCommandExecutor"]
    EXEC --> UI
    TTS["C02_08 TtsCoordinator"] -->|pauses/resumes| MGR
    UI -->|speakAndListen| FLOW["C02_07 speechOrchestrator"]
    FLOW --> ASR
```


## C01 — взаимодействие модулей

Верхняя схема показывает основной поток. Экран тренировки сначала запускает выбранный Training ASR через `speakAndListen()`. После успешного старта и только для Training Vosk он активирует менеджер Command ASR. Оба внешних Vosk consumers получают PCM от одного захвата через независимые очереди. События возвращаются с идентификаторами движка и сессии и разделяются по роли до обработки результата тренировки или командного контроллера.

| ID | Назначение и реализация |
|---|---|
| C01_01 | Экран тренировки; включает командную сессию после Training Vosk, отключает при уходе со страницы/смене движка и связывает действия команд с текущим заданием. `src/components/SpeechTrainerPhrase.tsx` |
| C01_02 | Владеет командной сессией, контроллером и TTS pause participant. `src/speech/commands/CommandAsrSessionManager.ts` |
| C01_03 | Создание, подготовка, остановка, идентификация сессий и доставка native событий в JS. `src/speech/asr/AsrService.ts` |
| C01_04 | Единственный `AudioRecord`, чтение PCM16 mono 16 kHz и передача блоков в router. `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioCaptureManager.java` |
| C01_05 | Fan-out с независимой очередью/worker на consumer. Очередь capacity 8, при переполнении отбрасывается самый старый chunk. `.../PcmAudioRouter.java` |
| C01_06 | Native Java runtime registry и мост создания/запуска session. `.../AsrSessionRuntimeRegistry.java`, `.../RnJavaConnectorModule.java` |
| C01_07 | Java адаптер Vosk передаёт блоки через JNI и завершает native сессию. `android/app/src/main/java/com/speechtrainerai/asr/VoskAsrEngine.java`; native recognizer хранится по engine/session identity. |

## C02 — жизненный цикл Training и Command ASR

```mermaid
flowchart TD
    UI["C01_01 SpeechTrainerPhrase"] --> ORCH["C02_07 speakAndListen"]
    ORCH -->|остановить Training, подготовить движок, TTS| ASR["C01_03 AsrService"]
    ASR -->|возвращает training identity| GATE["C02_01 Проверка training session"]
    GATE -->|только активный Training Vosk| MGR["C01_02 CommandAsrSessionManager"]
    MGR --> PREP["C02_02 Подготовка command Vosk без выбора Training engine"]
    PREP --> REGISTRY["C02_03 Реестр session role и lifecycle"]
    REGISTRY --> ASR
    MGR --> CTRL["C02_05 CommandAsrController"]
    UI -->|cleanup, выход, смена движка| MGR
```

`getAsrEngineId()` выбирает Training движок из настроек; `ensureCommandSession()` требует, чтобы стартовавшая Training session оставалась активной, соответствовала выбранному движку и была `vosk-*`. Command всегда создаётся как `vosk-ru` с ролью `command`. Подготовка вызывает `prepareModel()` и `loadModelForEngine()`, не меняя глобально выбранный движок Training.

`AsrSessionRegistry` индексирует сессии по session ID и хранит не более одной active session каждой роли. Сессии переходят через `active`, `draining`, `stopped`; во время drain допускается final, но не partial. `AsrService` использует generation счётчик по каждой роли: остановка инвалидирует отложенный старт, а полученная после отмены native session очищается. `CommandAsrSessionManager` дополнительно поддерживает `desired`, собственный generation и ожидание незавершённого старта; деактивация останавливает конкретную принадлежащую ему identity.

При размонтировании, уходе со страницы либо выборе Android/OpenAI командная сессия деактивируется. Cleanup экрана отменяет TTS и Training session/capture. Отложенные действия команд проверяют активность страницы и generation перехода; контроллер также инвалидирует async действия своим generation в `stop()`.

## C02 — общий Android audio pipeline

```mermaid
flowchart LR
    RECORD["C02_09 AudioRecord"] --> CAP["C01_04 AudioCaptureManager"]
    CAP -->|PCM16 mono 16 kHz chunks| ROUTER["C01_05 PcmAudioRouter"]
    ROUTER --> TQ["C02_10 Training consumer queue/worker"]
    ROUTER --> CQ["C02_11 Command consumer queue/worker"]
    TQ --> TV["C01_07 Training Vosk session"]
    CQ --> CV["C01_07 Command Vosk session"]
```

**Примечание по traceability:** `C02_09`, `C02_10`, `C02_11` — отдельные аспекты тех же реализаций захвата/router, для которых кодовые якоря указаны ниже через соседние методы `AudioCaptureManager.readLoop` и `PcmAudioRouter`. Чтобы каждый диаграммный ID имел буквальный кодовый якорь, дополнительные комментарии стоят непосредственно у методов регистрации, паузы и worker loop.

`AudioCaptureManager` владеет одним `AudioRecord`, читает PCM mono 16 kHz/16-bit и передаёт считанные кадры router-у. `PcmAudioRouter` копирует capture buffer один раз и делит immutable-by-contract chunk между очередями. Каждый consumer получает свой worker `AsrPcm-<sessionId>`; блокирующая обработка одного Vosk recognizer не удерживает worker другого.

Capacity каждой очереди — 8 chunks; на переполнении удаляется oldest. При pause одного consumer его очередь очищается, текущий `pushAudio` завершается, новые chunks ему не ставятся; resume очищает остаток ещё раз. При остановке consumer перестаёт принимать PCM и worker дренирует принятые chunks; штатный предел ожидания worker drain — 2000 ms, после timeout предусмотрен deferred cleanup после завершения in-flight push. Native session адресуется engine ID и session ID; Java runtime дополнительно хранит роль. Vosk не владеет микрофоном, поэтому Training и Command могут потреблять один capture через отдельные recognizers.

Android `SpeechRecognizer` использует эксклюзивный microphone mode. Native bridge останавливает AudioRecord перед запуском такого движка и не разрешает удерживать этот режим вместе с внешним capture. В любом случае экран не создаёт Command ASR при Android Training; то же верно для OpenAI/Whisper Training.

## C02 — маршрутизация ASR событий

```mermaid
flowchart LR
    NATIVE["C01_06 Native session runtime"] -->|engineId, sessionId, sessionRole| SERVICE["C01_03 AsrService"]
    SERVICE -->|валидирует поля и актуальность| SESS["C02_03 Реестр session role и lifecycle"]
    SESS --> ROUTE["C02_04 Role event router"]
    ROUTE -->|training only| TRAIN["C02_12 handleTrainingAsrResult / SpeechCompare"]
    ROUTE -->|command only| MGR["C01_02 CommandAsrSessionManager"]
    MGR --> CTRL["C02_05 CommandAsrController"]
```

Тип события несёт `engineId`, `sessionId`, `sessionRole`, `partial/final`, текст и необязательные ошибку/code. `subscribeResults()` валидирует поля, а Registry отбрасывает неизвестные, остановленные и несвоевременные события. Ошибки захвата приходят отдельным событием, преобразуются в session-tagged error и проверяются той же Registry. Завершение помечает указанную session остановленной.

Экран имеет одну подписку. `routeAsrResultByRole()` отправляет `training` только в `handleTrainingAsrResult`, а `command` только в manager/controller. Кроме этого, менеджер и контроллер сверяют роль, engine ID и session ID со своей текущей session. Поэтому Command hypothesis не попадает в Training `SpeechCompare` и не засчитывается как произнесённый ответ.

## C03 — matcher и state machine контроллера

```mermaid
flowchart LR
    WAIT["C03_09 WAITING_WAKE_WORD"] -->|leading wake word| RECOG["C03_10 RECOGNIZING_COMMAND"]
    WAIT -->|full exact match| EXEC["C03_11 EXECUTING_COMMAND"]
    RECOG -->|full exact match| EXEC
    RECOG -->|timeout| POST["C03_12 POST_ACTIONS"]
    EXEC -->|completion or failure| POST
    POST -->|post-actions finished| WAIT
```

```mermaid
flowchart TD
    HYP["C03_06 Current partial/final hypothesis"] --> MATCH["C03_03 CommandMatcher"]
    MATCH --> REG["C03_02 CommandRegistry"]
    MATCH -->|matched / wake_word_detected / other| CTRL["C02_05 CommandAsrController"]
    CTRL -->|single command at a time| EXEC["C02_06 TrainerCommandExecutor"]
    CTRL -->|timeout or execution failure prompt| TTS["C02_08 TtsCoordinator"]
```

Controller принимает только активной session события роли `command` с точными engine/session ID. Ошибочное ASR-событие логируется, но не завершает цикл и не останавливает session. Каждый partial/final обрабатывается самостоятельно: гипотезы не конкатенируются. При `matched` запускается команда немедленно, в том числе на partial; во время `EXECUTING_COMMAND` и `POST_ACTIONS` все результаты игнорируются. Timeout по умолчанию 5000 ms начинается при первом leading wake word, последующие partial его не продлевают. На паузе TTS сохраняется остаток времени; после возобновления таймер продолжается. `stop()` сбрасывает таймер и инвалидирует незавершённые async операции.

Matcher нормализует Unicode буквы/цифры в нижний регистр, пунктуацию заменяет пробелами, затем сравнивает точную непрерывную последовательность токенов, начиная с позиции 0. Wake word внутри/в конце или после ведущего постороннего слова не активирует команду: это `no_command`, если wake word присутствует, иначе `wake_word_missing`. Leading wake word без полной команды — `wake_word_detected`; полная команда с разрешённым продолжением после неё — `matched`. Неизвестная/неполная команда с leading wake word остаётся в окне ожидания до timeout. Fuzzy matching и пропуск шумовых слов отсутствуют.

Registry задаёт `WAKE_WORD = "слушай"`; фразы: «слушай повтори последнее слово», «слушай пожалуйста повтори последнее слово», «слушай следующее слово», «слушай предыдущее слово», «слушай пауза». Все зарегистрированные варианты должны начинаться с wake word; registry отклоняет повторяющиеся ID, пустые фразы и prefix collisions нормализованных фраз. `getGrammarPhrases()` возвращает фразы, но production путь его сейчас не вызывает.

## C02 — выполнение команд и переход к следующей фразе

```mermaid
flowchart LR
    CTRL["C02_05 CommandAsrController"] --> EXEC["C02_06 TrainerCommandExecutor"]
    EXEC -->|repeat_last_word| REPEAT["C03_07 speakAndListen(current question)"]
    EXEC -->|next_word| NEXT["C03_01 handleNextPhrasePress"]
    NEXT --> CURSOR["C03_05 advanceTaskCursorIfActive"]
    CURSOR --> DB["C03_04 saveTaskCursorProjectionToDb"]
    NEXT --> UI["C01_01 SpeechTrainerPhrase state / next phrase"]
```

`repeat_last_word` проверяет активность тренировки и вызывает `speakAndListen()` с текущим вопросом и Training engine ID. `next_word` проверяет active страницу, флаг защиты от повторного перехода и наличие текущего элемента. Затем выбирается следующее значение `indf` либо `indr`, при конце списка cursor становится 0. Строится копия task list с projected cursor и сохраняется через `saveTaskCursorProjectionToDb()` до изменения live cursor. Если отмена обнаружена до commit, переход прекращается. Ошибка записи логируется, после чего helper всё равно применяет cursor в памяти, если операция не отменена. После успешного advance экран ищет индекс следующего задания, сбрасывает listening state и меняет phrase index; если индекс не найден, останавливает тренировочный audio capture. `finally` снимает guard.

`previous_word` и `pause` зарегистрированы в Registry, но `executeTrainerCommand()` возвращается без действия для них. Их нельзя считать реализованными командами.

## C02 — TTS и пауза Command ASR

```mermaid
sequenceDiagram
    participant FLOW as C02_07 speechOrchestrator
    participant COORD as C02_08 TtsCoordinator
    participant MGR as C01_02 CommandAsrSessionManager
    participant CTRL as C02_05 CommandAsrController
    participant ASR as C01_03 AsrService
    participant TTS as C03_08 TtsService/native TTS
    FLOW->>ASR: stop Training session
    FLOW->>COORD: speakAndWait(training prompt)
    COORD->>MGR: pause participant
    MGR->>CTRL: suspend; freeze command timeout
    MGR->>ASR: pause command session/consumer
    COORD->>TTS: speak and await utterance completion
    TTS-->>COORD: finished/error
    COORD->>MGR: resume participant
    MGR->>ASR: resume command consumer
    MGR->>CTRL: resume remaining timeout
    FLOW->>ASR: start Training session
```

Все utterances проходят через `TtsCoordinator`, который ставит их в последовательную promise chain. Перед каждым utterance он по очереди вызывает `pause()` зарегистрированных участников; после завершения/ошибки возобновляет успешно приостановленных в обратном порядке. Manager suspend-ит controller и просит native router приостановить конкретный command consumer: его очередь очищается и in-flight push дожидается завершения. На resume очередь снова очищается и прием PCM продолжается; controller возобновляет оставшуюся часть timeout. Training consumer и общий AudioCapture остаются запущены во время этого pause. `speechOrchestrator.speakAndListen()` отдельно останавливает Training session перед фразой TTS, готовит выбранный Training engine, для не-Android движка включает capture, произносит prompt и запускает Training session заново. Это штатный lifecycle Training, отдельный от TTS-паузы Command consumer.

## Реализации и ограничения

- Command ASR включается только для активной Training Vosk session. Конфигурация Command — `vosk-ru`, роль `command`; подготовка модели не переключает Training engine. Android SpeechRecognizer и OpenAI/Whisper Training не запускают Command ASR.
- Захват общий для внешних движков; очереди и worker threads consumers независимы. Training и Command Vosk имеют отдельные runtime/session identities и recognizers.
- Production `VoskAsrEngine.startRecognition()` вызывает `nativeStartRecognition(engineId, sessionId, modelPath)` без Grammar. Grammar JNI/debug WAV API присутствует, registry отдаёт фразы для Grammar, но production session path не передаёт их. JS matcher — фактический фильтр команд. Нельзя заявлять, что Command распознаётся с Grammar.
- Реально подключённые команды: `repeat_last_word`, `next_word`. `previous_word` и `pause` только зарегистрированы.
- Ошибки capture/router/engine привязаны к session, однако восстановление Command после ошибки само по себе не запускается: controller только пишет ошибку, внешний lifecycle решает дальнейшие действия.
- Успешная сборка и unit tests не подтверждают поведение на реальном Android устройстве или микрофоне. В рамках этого изменения фактическое поведение устройства не проверялось.

## Traceability ID → production комментарии

| ID | Файл |
|---|---|
| C01_01 | `src/components/SpeechTrainerPhrase.tsx` |
| C01_02 | `src/speech/commands/CommandAsrSessionManager.ts` |
| C01_03 | `src/speech/asr/AsrService.ts` |
| C01_04 | `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioCaptureManager.java` |
| C01_05 | `android/app/src/main/java/com/speechtrainerai/rn_java_connector/PcmAudioRouter.java` |
| C01_06 | `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java` |
| C01_07 | `android/app/src/main/java/com/speechtrainerai/asr/VoskAsrEngine.java` |
| C02_01 | `src/components/SpeechTrainerPhrase.tsx` |
| C02_02 | `src/speech/asr/AsrService.ts` |
| C02_03 | `src/speech/asr/AsrSessionRegistry.ts` |
| C02_04 | `src/speech/asr/AsrEventRouter.ts` |
| C02_05 | `src/speech/commands/CommandAsrController.ts` |
| C02_06 | `src/speech/commands/TrainerCommandExecutor.ts` |
| C02_07 | `src/speech/flow/speechOrchestrator.ts` |
| C02_08 | `src/speech/tts/TtsCoordinator.ts` |
| C02_09 | `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioCaptureManager.java` |
| C02_10 | `android/app/src/main/java/com/speechtrainerai/rn_java_connector/PcmAudioRouter.java` |
| C02_11 | `android/app/src/main/java/com/speechtrainerai/rn_java_connector/PcmAudioRouter.java` |
| C02_12 | `src/components/SpeechTrainerPhrase.tsx` |
| C03_01 | `src/components/SpeechTrainerPhrase.tsx` |
| C03_02 | `src/speech/commands/CommandRegistry.ts` |
| C03_03 | `src/speech/commands/CommandMatcher.ts` |
| C03_04 | `src/db/settings.ts` |
| C03_05 | `src/helpers/getNextItemUid.ts` |
| C03_06 | `src/speech/commands/CommandAsrController.ts` |
| C03_07 | `src/speech/commands/TrainerCommandExecutor.ts` |
| C03_08 | `src/speech/tts/TtsService.ts` |
| C03_09 | `src/speech/commands/CommandAsrController.ts` |
| C03_10 | `src/speech/commands/CommandAsrController.ts` |
| C03_11 | `src/speech/commands/CommandAsrController.ts` |
| C03_12 | `src/speech/commands/CommandAsrController.ts` |
