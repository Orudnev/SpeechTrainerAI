# Stage D0: анализ интеграции Command ASR

## Цель и границы анализа

Проверены обе требуемые конфигурации:

1. Training Vosk + Command Vosk.
2. Training Android SpeechRecognizer + Command Vosk.

Также прослежены текущие остановка/запуск Training ASR вокруг TTS, обработка ролей в TypeScript и native, а также возможности временной приостановки распознавания. В рамках Stage D0 исходный код не менялся. Документ фиксирует состояние реализации и требования к безопасной реализации Stage D.

## Вывод

| Конфигурация | Состояние по текущему коду | Причина |
| --- | --- | --- |
| Training Vosk + Command Vosk | Поддерживается архитектурой текущего native audio pipeline | Две независимые Vosk-сессии используют один AudioRecord и получают PCM через fan-out `PcmAudioRouter`; у каждой сессии свой engine instance, recognizer, очередь и worker. |
| Training Android SpeechRecognizer + Command Vosk | Одновременный запуск блокируется | Android SpeechRecognizer владеет микрофоном эксклюзивно. Native `startRecognition()` отклоняет обе последовательности запуска с `CAPTURE_MODE_BUSY`. |

Переключать Command на Android SpeechRecognizer не требуется и в этом анализе такой вариант не рассматривается. Для одновременной работы Android Training ASR и Vosk Command ASR нужны изменения native/audio архитектуры и подтверждение, что целевой Android audio capture допускает совместное получение микрофона. При текущем коде гарантировать такую работу нельзя.

## 1. Training Vosk + Command Vosk

### Создание сессий

`AsrService.startSession()` принимает роль и по умолчанию использует `training`. Реестр TypeScript хранит активные сессии отдельно по ролям. Поэтому активная command-сессия не вытесняет training-сессию (`src/speech/asr/AsrService.ts`, `src/speech/asr/AsrSessionRegistry.ts`).

Native `AsrSessionRuntimeRegistry` также хранит `activeByRole` отдельно для `TRAINING` и `COMMAND`. Для Vosk `AsrEngineManager.createSessionEngine()` создаёт отдельный `VoskAsrEngine` для каждой сессии. `startRecognition()` запрещает повторное использование одного и того же engine instance, но не запрещает две Vosk-сессии с разными экземплярами. Native Vosk registry адресует распознаватели по паре engine ID и session ID.

### PCM и конфигурация моделей

Native-модуль создаёт один `AudioCaptureManager`; полученные блоки PCM поступают в `PcmAudioRouter.offer()`. Для каждой Vosk-сессии router регистрирует отдельного consumer с собственной очередью и worker. Это именно общий микрофонный capture с fan-out, а не два независимых захвата.

Модель выбирается по engine ID и конфигурация применяется к session-owned engine перед запуском (`AsrSessionEngineConfiguration.apply`). Для `vosk-en` и `vosk-ru` используются отдельные engine IDs и пути моделей. Даже когда обе роли используют один Vosk engine ID, Java создаёт отдельные session engine instances, а native сессии имеют отдельные session IDs.

`AsrService.prepareEngine()` также обновляет выбранный engine в bridge, но при переключении native не выключает Vosk, пока существуют живые Vosk runtime. Сам запуск сессии получает engine ID и session ID явно. По просмотренной логике это глобальное поле не является причиной конфликта двух Vosk-сессий и не требует переключения движков между ролями.

### Итог по Vosk/Vosk

Ролевая модель, сессионные экземпляры и PCM fan-out дают необходимую основу для параллельной работы. Командную сессию следует запускать как `vosk-ru` с ролью `command`, не останавливая training-сессию. При этом одновременная работа распознавателей на реальном устройстве не проверялась в Stage D0; native lifecycle tests и анализ кода не заменяют такую проверку.

## 2. Training Android SpeechRecognizer + Command Vosk

### Где возникает `CAPTURE_MODE_BUSY`

В `RnJavaConnectorModule.startRecognition()` сначала проверяется тип аудиоисточника runtime:

- Если запускается Android SpeechRecognizer (`needsExternalAudio() == false`), вызов `hasOtherLiveRuntime(runtime)` отклоняет запуск при любой другой живой сессии.
- Если запускается внешний движок, включая Vosk (`needsExternalAudio() == true`), вызов `hasLiveAndroidRecognizerRuntime()` отклоняет запуск, пока Android SpeechRecognizer-сессия не перешла в `STOPPED`.

Обе ветви возвращают `CAPTURE_MODE_BUSY` и сообщение `Android SpeechRecognizer retains its exclusive microphone mode` (`RnJavaConnectorModule.java`, строки около 640–646). Дополнительная проверка в `startAudioCapture()` также отклоняет AudioRecord capture при живой Android SpeechRecognizer-сессии.

Следовательно, результат не зависит от порядка запуска:

1. Если Training Android уже активен, Command Vosk не может начать AudioRecord/PCM capture.
2. Если Command Vosk уже активен, Training Android не может начать работу с эксклюзивным микрофоном.

Проверки учитывают все runtime, кроме `STOPPED`, поэтому одной лишь смены выбранного engine ID или разделения ролей недостаточно. Это намеренное ограничение native audio coordination, а не конфликт TypeScript-реестра или выбранного глобального engine.

### Можно ли исправить только в TypeScript

Нет, если требуется одновременная работа и неизменное поведение Training ASR. TypeScript не может заставить Android SpeechRecognizer и AudioRecord параллельно владеть одним физическим микрофоном или обойти native проверки, не рискуя конфликтом захвата.

Возможное направление вне текущего Stage D0 — спроектировать native audio ownership, который разрешает совместное получение аудио Android SpeechRecognizer и AudioRecord на поддерживаемых версиях Android/устройствах, затем маршрутизирует PCM только Vosk Command consumer. Это требует отдельной проверки возможностей платформы, политик микрофона и устройств. Текущий код такой схемы не содержит; гарантировать её заранее нельзя.

## 3. Временная пауза Training ASR и сохранение состояния

### Что делает текущий сценарий

`SpeechTrainerPhrase` запускает `speakAndListen()` для вопроса. `speechOrchestrator.speakAndListen()` останавливает только роль `training`, произносит текст через `TtsService.speak()` и `waitFinish()`, затем запускает новую training-сессию. Таким образом, Training ASR уже прерывается на время учебного TTS, но это остановка и новая сессия, а не пауза с сохранением состояния.

В `AsrService.stopSession()` вызывается native `stopRecognitionSession()`. Для Vosk реализация `VoskAsrEngine.stopRecognition()` вызывает `nativeStopRecognition()` и `nativeDestroySession()`. Возобновить тот же распознаватель и его текущий контекст после этого нельзя: создаётся новый session ID и новый decoder/session runtime.

Android adapter при остановке вызывает `SpeechRecognizer.stopListening()` и `cancel()`, сбрасывает активный session ID и generation. Существующего API suspend/resume нет. Новый запуск устанавливает listener и начинает новое recognition request; состояние текущего Android recognition request не сохраняется.

### Оценка вариантов

- **Vosk Training:** состояние можно сохранять, если добавить отдельное suspend/resume управление PCM consumer, не вызывая stop/destroy сессии. Пауза должна прекратить передачу новых блоков конкретному распознавателю и определить судьбу уже поставленной в очередь PCM (очистить или дренировать) без воздействия на вторую роль. Сейчас у `PcmAudioRouter` нет API паузы отдельного consumer.
- **Android Training:** текущий adapter не умеет приостановить активное recognition request и продолжить его с тем же состоянием. Освобождение микрофона для Vosk требует завершить/отменить Android request; новый запрос теряет состояние предыдущего распознавания. Временное чередование владения микрофоном возможно рассматривать лишь как изменение поведения с потерей текущего ASR-контекста и дополнительной платформенной проверкой.
- **Без изменения Training поведения:** нельзя приостанавливать Android Training для запуска Vosk Command. Это не обеспечивает требуемую одновременную работу и не сохраняет состояние Training.

Для Vosk/Vosk минимальное архитектурное развитие — добавить per-session pause/resume PCM подачи в native router и согласовать его с TypeScript session lifecycle. Не следует реализовывать паузу через `stopSession()` с последующим созданием новой сессии, если требование — сохранить состояние.

## 4. TTS и поступление команд

`TtsService` — единый singleton, который отправляет команды в один native TTS engine и хранит один `activeUtteranceId`. `stop()` вызывает глобальный `stopTts()` и завершает все текущие waiters. Одновременные вызовы из тренировки и Command ASR поэтому не изолированы автоматически.

При запуске командной Vosk-сессии вместе с Training Vosk аудио захват остаётся активным и PCM fan-out продолжает работать во время произнесения вопросов. Command Vosk может получить акустическую копию собственного TTS или подсказки тренировки. Простое игнорирование command events в TypeScript предотвратит выполнение команды, но не остановит декодирование и не решает гонку timeout prompt с тренировочным TTS.

Для Stage D рекомендуется явная координация, без временных задержек:

1. Все TTS-вызовы тренировки и команд должны сериализоваться через общий координатор, который вызывает только существующий `TtsService.speak()` и ожидает `waitFinish(utteranceId)`.
2. На время любой активной TTS-команды контроллер должен приостанавливать обработку command hypotheses и timeout countdown либо временно отключать именно Command PCM consumer. Пауза должна быть явной и возобновляться по завершению utterance, включая ошибку/остановку.
3. Если используется pause/resume PCM consumer, не останавливать общий `AudioCaptureManager` и Training ASR. Возобновление должно отбрасывать старые queued chunks, чтобы речь, произнесённая во время TTS, не исполнилась позднее.
4. Остановка страницы тренировки должна инвалидировать `CommandAsrController` до остановки конкретной command-сессии. Командная ошибка не должна вызывать `stopSession()` без роли, так как default в текущем `AsrService` — Training.

Текущий `CommandAsrController` игнорирует новые результаты лишь в состояниях `EXECUTING_COMMAND` и `POST_ACTIONS`. У него нет интерфейса приостановки входящих результатов или заморозки timeout. Для корректного TTS arbitration Stage D потребуется небольшой явный API/зависимость у контроллера или эквивалентный интеграционный gate, учитывающий уже запущенный timeout.

## 5. Точки интеграции Stage D

На уровне TypeScript точка запуска — `SpeechTrainerPhrase` после загрузки данных, готовности TTS и подтверждения активного тренировочного сценария. Эффект должен быть привязан к факту входа/выхода из тренировки, а не к изменяющимся phase/phrase state; cleanup должен инвалидировать контроллер, снять callback через существующую `AsrService.subscribeResults()` и остановить exact command session. React Strict Mode и асинхронный запуск требуют проверки cleanup между началом `startSession()` и получением session ID.

Существующая подписка в `SpeechTrainerPhrase` сейчас передаёт результаты в `handleTrainingAsrResult`; сам handler отфильтровывает не-training события. При интеграции command events следует направлять контроллеру и не передавать их тренировочному handler. Достаточно использовать единый `AsrService.subscribeResults()` callback и ветвление по `sessionRole`; дополнительный native event listener не нужен.

Для четырёх действий следует повторно использовать имеющиеся UI операции: переход вперёд через `handleNextPhrasePress()`, повтор текущего вопроса через существующий `speakAndListen()`, а переход назад должен опираться на имеющийся механизм task cursor, если он существует в актуальных helpers/UI. В текущем `SpeechTrainerPhrase.tsx` отдельного previous handler нет. Также не найден отдельный pause/resume handler; есть `phase === 'idle'` и кнопка ручного запуска Training ASR. Эти два действия требуют отдельной конкретизации перед реализацией: не следует подменять отсутствие existing handler новым несогласованным изменением cursor или training lifecycle.

До интеграции действий необходимо определить безопасные no-op условия на границах задания и сериализовать команды с уже выполняющимся `handleMatched()`, TTS и сменой phrase index. Командные действия не должны менять тренировочные ASR result/variant buffers напрямую.

## 6. Рекомендуемое решение для Stage D

1. Реализовать параллельный Vosk/Vosk сценарий на текущем `AudioCaptureManager` + `PcmAudioRouter`, не останавливая Training ASR при command recognition.
2. Не заявлять поддержку Android Training + Vosk Command в текущем native/audio контракте. Если эта комбинация обязательна, сначала выделить отдельный этап native/audio design и проверить, возможен ли concurrent microphone capture на целевых Android устройствах.
3. Для TTS внедрить явную сериализацию и блокировку Command input/timeout на время utterance. Не использовать произвольные задержки и не вызывать глобальный `TtsService.stop()` для разрешения гонки между владельцами.
4. Для команды `pause` и `previous_word` до реализации найти или согласовать продуктовую семантику: в компоненте не обнаружены соответствующие existing handlers. `idle`/ручной старт — частичный путь остановить/запустить Training ASR, но он не является полноценной паузой с сохранением состояния и не задаёт поведение предыдущего элемента task cursor.
5. Добавить тесты двух Vosk session roles, изоляции событий, повторного запуска React effect, cleanup и гонок TTS. Отдельно покрыть отказ запуска Command ASR при несовместимом аудиорежиме так, чтобы Training ASR оставался нетронутым; это будет контролируемая деградация, а не одновременная поддержка Android+Vosk.

## Изученные исходники

- `src/components/SpeechTrainerPhrase.tsx`
- `src/components/trainingAsrResultHandler.ts`
- `src/speech/flow/speechOrchestrator.ts`
- `src/speech/asr/AsrService.ts`
- `src/speech/asr/AsrSessionRegistry.ts`
- `src/speech/asr/types.ts`
- `src/speech/tts/TtsService.ts`
- `src/speech/commands/CommandAsrController.ts`
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java`
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AsrSessionRuntimeRegistry.java`
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioCaptureManager.java`
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/PcmAudioRouter.java`
- `android/app/src/main/java/com/speechtrainerai/asr/AsrEngineManager.java`
- `android/app/src/main/java/com/speechtrainerai/asr/AsrSessionEngineConfiguration.java`
- `android/app/src/main/java/com/speechtrainerai/asr/VoskAsrEngine.java`
- `android/app/src/main/cpp/engine/SpeechEngine.cpp`

Анализ основан на статическом чтении кода и существующих lifecycle tests. Android-сборка, запуск на устройстве и фактическая акустическая проверка в рамках Stage D0 не выполнялись.
