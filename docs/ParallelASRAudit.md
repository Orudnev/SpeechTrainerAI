# SpeechTrainerAI — аудит подготовки к параллельному ASR

Дата аудита: 2026-12-04. Аудит выполнен по текущим исходникам репозитория. Исходный код не изменялся.

## 1. Текущий путь PCM и результатов

```text
Микрофон
  └─ AudioCaptureManager (AudioRecord, mono PCM16, 16 kHz)
       └─ один AudioDataConsumer, только когда forwarding включён
            └─ RnJavaConnectorModule: currentEngine.pushAudio(...)
                 ├─ VoskAsrEngine → nativePushAudio → SpeechEngine::instance()
                 │                  → один AudioBuffer → один recognizer/worker
                 └─ OpenAiRealtimeAsrEngine → собственный ограниченный pre-ready буфер
                                       → PCM-конвертация/кодирование → WebSocket

AndroidSpeechRecognizerAsrEngine → самостоятельно получает микрофон;
                                 PCM от AudioCaptureManager не принимает.

Результат: движок формирует JSON → SpeechResult → AsrService.subscribeResults()
```

- Захват создаётся с `MediaRecorder.AudioSource.MIC`, 16 kHz, mono, PCM16; один reader thread читает массив `short[]` блоками до 4000 кадров. PCM передаётся синхронно в consumer под `forwardingGate`. См. `AudioCaptureManager.java` и `AudioDataConsumer.java`.
- Сейчас consumer читает один `currentEngine` и отправляет данные только ему, если активен ASR и `needsExternalAudio()`. Прямого fan-out нет. См. `RnJavaConnectorModule.java:99–104`.
- Vosk-путь проходит через JNI в singleton `SpeechEngine::instance()`. JNI получает элементы массива, а `AudioBuffer::push()` копирует данные в собственный vector под mutex. Буфер ограничен десятью секундами и при переполнении удаляет самые старые кадры. См. `speechtrainer_jni.cpp:27–37`, `SpeechEngine.cpp:16–22`, `AudioBuffer.h`.
- OpenAI-путь принадлежит объекту `OpenAiRealtimeAsrEngine`: PCM временно буферизуется до готовности WebSocket-сессии, затем преобразуется из 16 kHz в 24 kHz и кодируется для отправки. У него уже есть собственные состояние сессии и socket lock, но результат всё равно публикуется через общий callback без надёжного session ID.
- Результаты нативного Vosk сериализуются как `{type,text}` и проходят через один статический `onNativeResult`. Java передаёт их в `SpeechResult`; TypeScript подставляет текущий `activeEngine`. При запаздывающем callback такое сопоставление может ошибочно приписать событие новой сессии. См. `speechtrainer_jni.cpp:14–25, 43–51`, `RnJavaConnectorModule.java:518–526`, `AsrService.ts:151–175`.

## 2. AudioCaptureManager, маршруты и восстановление

- `AudioCaptureManager` владеет `AudioRecord`, reader thread, `AudioInputManager`, состоянием forwarding и счётчиком generation. `startAudioCapture()` проверяет разрешение, готовит маршрут, создаёт/запускает `AudioRecord`, проверяет Bluetooth input и затем запускает reader.
- Остановка закрывает forwarding, увеличивает generation, останавливает `AudioRecord`, ждёт reader до двух секунд и освобождает ресурсы. Если reader не завершился, захват остаётся выделенным и очистка откладывается; это намеренно предотвращает одновременный запуск двух readers.
- Ошибка чтения очищает только ту generation, которая упала, и уведомляет JS через `AudioCaptureError`. Ошибки старого reader после перезапуска отбрасываются.
- `AudioInputManager` выбирает Bluetooth-вход и следит за изменением устройств. На disconnect/reconnect `AudioCaptureManager` временно запрещает forwarding, останавливает reader, пересоздаёт `AudioRecord` и восстанавливает forwarding только если ASR по-прежнему активен. Сохранить эту единую точку владения микрофоном — предпочтительная основа fan-out.
- Чтобы один медленный ASR не задерживал reader и остальные движки, не следует выполнять сетевую отправку и тяжёлую обработку всех ASR непосредственно в capture thread. Нужна изолированная очередь/consumer на каждый внешний движок с ограниченной ёмкостью, политикой переполнения, метриками и гарантированным сбросом очереди при остановке сессии. Входной массив переиспользуется reader-ом, поэтому consumer должен копировать PCM либо передавать неизменяемый буфер с явным временем жизни.

## 3. Java ASR и JNI

### Java

- `AsrEngine` описывает один объект движка и операции без параметров сессии: `startRecognition()`, `pushAudio()`, `stopRecognition()`. Комментарий интерфейса прямо говорит, что активен только один движок.
- `AsrEngineManager` создаёт отдельные Java-объекты для Vosk, OpenAI и Android по языкам, но наличие объектов не означает параллельность.
- `RnJavaConnectorModule` хранит один `currentEngine`, одну строку `currentModelPath` и один `asrRecognitionActive`. `setCurrentEngine()` останавливает прежний движок и вызывает его `shutdown()`. Затем `nativeFullReset()` сбрасывает общий native Vosk. В `startRecognition()` для движка с собственным микрофоном текущий `AudioRecord` останавливается. Это последовательная схема с переключением движков.
- Для параллельных сессий Java-реестр должен хранить состояния по ключу `engineId + sessionId` (или отдельному уникальному `sessionId`, если engine ID уже часть записи). Требуются операции запуска/остановки конкретной сессии, отдельные конфиги, статусы и обработка частичной ошибки запуска. `selectedEngine/currentEngine` нельзя использовать как источник идентичности результата.
- Настройки Vosk-модели, OpenAI credentials и фиксированный язык должны принадлежать экземпляру/конфигурации движка. Нельзя менять общую текущую модель, пока другой Vosk recognizer ещё её использует.

### JNI / native C++

- `SpeechEngine` — singleton со своим `VoskModel*`, единственным `VoskRecognizer*`, `AudioBuffer`, worker и callback. Один `nativePushAudio()` пишет в этот же объект; stop/shutdown воздействуют на единственную сессию.
- Для независимых Vosk-сессий нужен native registry/handle API: создать экземпляр с конфигурацией, загрузить/привязать модель, начать/остановить, передать PCM по handle, уничтожить. Каждый экземпляр должен владеть recognizer, буфером, состоянием worker, stop/drain и идентификаторами. JNI должен маршрутизировать PCM и завершение только адресату.
- В callbacks необходимо передавать `engineId` и `sessionId` как отдельные поля, а строки текста — безопасно сериализовать (сейчас C++ вручную собирает JSON, что ломается на кавычках и обратных слешах в распознанном тексте). Нужно также корректно привязывать/отвязывать JNI thread и освобождать global refs при жизненном цикле модуля.
- CMake уже собирает `SpeechEngine.cpp` и JNI-файл, поэтому принципиально новая библиотека не требуется; потребуются новые/переписанные native-типы и JNI-сигнатуры.

### Модель Vosk

Текущий код освобождает recognizer, затем model при смене модели и shutdown. Отдельный recognizer на каждую параллельную сессию обязателен, иначе состояние декодирования смешается. Vosk C API позволяет создавать recognizer из `VoskModel*`; реализация API использует ref-counted `Model` (`vosk_model_new` и `vosk_model_free` вызывают `Unref`, а конструктор recognizer принимает model). Это даёт техническую основу для кэширования модели и нескольких recognizer-ов, но репозиторий/публичный API сами по себе не гарантируют безопасность параллельного декодирования на одном model. Начальный безопасный вариант — независимое владение экземпляром модели на каждую активную Vosk-сессию либо явно проверенный model cache с ref-count и подтверждением thread-safety для используемой версии Vosk. Источники: [Vosk C API implementation](https://github.com/alphacep/vosk-api/blob/master/src/vosk_api.cc), [Vosk API repository](https://github.com/alphacep/vosk-api).

## 4. TypeScript-сервис и жизненный цикл событий

- `AsrService` держит один `activeEngine`, один `selectedEngine` и общий `sessionGeneration`; `startSession()` подготавливает/переключает engine перед запуском. Для параллельной работы это нужно заменить реестром активных сессий с независимыми generation/token и конфигами.
- Событие результата должно содержать как минимум `{engineId, sessionId, type, text, isError, errorCode}`. Событие следует принимать только если пара `engineId/sessionId` всё ещё зарегистрирована и активна (либо имеет отдельный статус draining, пока принимается финальный результат). После закрытия сессии её события отбрасываются; повторное использование engine ID не должно оживлять старую сессию.
- Текущая логика stop у Vosk дренирует очередь и вызывает финальный результат. Для OpenAI stop может ждать финальную транскрипцию до таймаута. API сессий должен явно описывать `stopping/draining/stopped`, иначе поздний final либо потеряется, либо попадёт в новую тренировочную сессию.
- `speechOrchestrator.speakAndListen()` намеренно останавливает ASR перед TTS и запускает выбранный движок после речи. Этот тренировочный цикл не следует менять в рамках архитектурной подготовки; Command ASR в область не входит.
- Для обратной совместимости можно сохранить текущие публичные методы как фасад над одной сессией, а параллельный интерфейс добавить отдельно, но нельзя оставлять внутри общий `currentEngine` как фактический routing state.

## 5. Android SpeechRecognizer вместе с AudioRecord

Гарантировать получение одного и того же микрофонного сигнала одновременно через Android `SpeechRecognizer` и app-owned `AudioRecord` на всех поддерживаемых устройствах нельзя.

Текущий код уже явно сериализует эти способы захвата: `AndroidSpeechRecognizerAsrEngine.needsExternalAudio()` возвращает false; `startRecognition()` в `RnJavaConnectorModule` останавливает `AudioCaptureManager`, если выбран такой движок; `startAudioCapture()` запрещает захват, когда текущий engine владеет микрофоном. Это предотвращает локальный конфликт ценой невозможности параллельного Command ASR на общей записи.

Android документирует, что конкурентный capture зависит от версии ОС, приоритета приложений и типа источника: один capture может получать тишину, а другой — звук; на Android 10 и ниже ограничения строже. Начиная с Android 11 платформа позволяет наблюдать состояние через recording callbacks, включая `isClientSilenced()`, смену устройства и формата. Это наблюдение не превращает два API в гарантированный splitter. `SpeechRecognizer` сам управляет своим аудио, его реализация может передавать звук удалённому сервису, API требует main thread и `destroy()`, и Android отдельно предупреждает, что он не рассчитан на continuous recognition из-за батареи/сети. См. [Android: Sharing audio input](https://developer.android.com/media/platform/sharing-audio-input), [SpeechRecognizer API](https://developer.android.com/reference/android/speech/SpeechRecognizer).

Для обязательного общего PCM-потока оба потребителя должны получать данные из одного `AudioRecord`: то есть Training ASR и Command ASR используют движки, принимающие внешний PCM. Android `SpeechRecognizer` можно оставить альтернативным эксклюзивным режимом или исследовать отдельным экспериментом по устройствам/API, но архитектурно нельзя заявлять о гарантированной параллельности с ним. Обходные решения сейчас не реализуются.

## 6. Риски

| Риск | Причина и последствие | Архитектурная мера |
|---|---|---|
| Память | Vosk-модель обычно велика; две модели плюс recognizer состояния и очереди могут превышать бюджет устройства. | Лимит активных сессий, модельный cache с ref-count только после проверки, измерение native heap/RSS. |
| CPU/нагрев | Два декодера работают на одном мобильном CPU и конкурируют за ядра. | Ограничение параллельности, профилирование worst-case, возможность приостановки/понижения частоты. |
| Backpressure | OpenAI сериализует/кодирует и отправляет сеть; медленный consumer может задержать reader. | Независимые bounded queues, задаваемый drop policy и счётчики потерянных кадров. |
| Синхронизация | Capture recovery, stop, restart и callbacks могут пересечься. | Явные состояния и generation/session IDs на каждом уровне; остановка без блокировки UI/capture thread. |
| Задержки | JNI-bridge, копирование fan-out и очереди добавляют задержку; очередь может стареть. | Размер очереди в миллисекундах, метрики end-to-end latency, сброс устаревших кадров по политике. |
| Жизненный цикл | Поздний final/error после stop или при пересоздании React module может быть неверно привязан. | Session registry, draining semantics, stale-event filtering и корректная очистка JNI refs. |
| Маршрут Bluetooth | Пересоздание `AudioRecord` прерывает вход; новые consumers должны получить единый новый поток без старых буферов. | Один владелец route/capture; атомарно сбрасывать/перезапускать все consumer queues на generation change. |
| Совместимость Android | `SpeechRecognizer` и `AudioRecord` конкурируют за системный input; поведение зависит от ОС/OEM/service. | Не включать внутренний microphone recognizer в гарантированный параллельный режим. |

## 7. План небольшими этапами

1. **Зафиксировать контракт и базовую сборку.** Уточнить инварианты сессий, очередей, лимит одновременных движков и допустимый режим Android SpeechRecognizer; проверить собираемость текущего baseline до реализации.
2. **Добавить идентификаторы событий без параллельности.** Расширить событие Java/JNI/TS полями `engineId`, `sessionId`; сделать фильтрацию stale events и сохранить текущий single-engine facade.
3. **Изолировать Java engine sessions.** Заменить `currentEngine/asrRecognitionActive` реестром состояний, добавить независимый start/stop/config и lifecycle без ещё одного consumer PCM.
4. **Реализовать fan-out внешнего PCM.** Один capture публикует неизменяемые чанки в bounded queue каждого зарегистрированного внешнего движка; включить независимое переполнение, сброс и generation при Bluetooth recovery.
5. **Перевести native Vosk на instance handles.** Ввести native registry; перенести recognizer, очередь, worker, drain и callback на экземпляр; не освобождать один экземпляр при остановке другого. Сначала без общего model cache.
6. **Добавить безопасное повторное использование Vosk Model, если нужно.** Только после определения thread-safety используемой версии; ref-counted cache по model path и проверка порядка разрушения recognizer перед model.
7. **Подключить второй внешний движок и провести профилирование.** Проверить параллельный Vosk+OpenAI, overflow, stop/drain, смену route, ошибки сети и уничтожение модуля; измерить CPU, память и задержку.
8. **Отдельно принять решение о SpeechRecognizer.** На матрице Android/API/OEM проверить режимы совместного capture и документировать его как best-effort/эксклюзивный, если отсутствуют гарантии.

## 8. Файлы, которые потребуются

| Файл | Предлагаемое изменение |
|---|---|
| `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioCaptureManager.java` | Добавить регистрацию нескольких PCM consumers и lifecycle generation для fan-out, сохранив единственное владение `AudioRecord`. |
| `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioDataConsumer.java` | Уточнить API чанка/consumer, ownership и передачу ошибок/переполнения. |
| `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java` | Убрать single-current routing для сессий; хранить реестр, маршрутизировать PCM, расширить методы/events ID. |
| `android/app/src/main/java/com/speechtrainerai/asr/AsrEngine.java` | Определить контракт конфигурации, session start/stop, PCM input и результата с ID. |
| `android/app/src/main/java/com/speechtrainerai/asr/AsrEngineManager.java` | Реестр/фабрика независимых engine session instances вместо только фиксированных singleton-подобных объектов по языку. |
| `android/app/src/main/java/com/speechtrainerai/asr/VoskAsrEngine.java` | Перейти с глобальных native методов на instance handle и session-aware callbacks. |
| `android/app/src/main/java/com/speechtrainerai/asr/OpenAiRealtimeAsrEngine.java` | Передавать session ID во всех callback-ах; гарантировать закрытие socket/state именно своей сессии. |
| `android/app/src/main/java/com/speechtrainerai/asr/AndroidSpeechRecognizerAsrEngine.java` | Сохранить текущий эксклюзивный режим; при необходимости добавить явный capability/режим, не обещающий PCM fan-out. |
| `android/app/src/main/cpp/engine/SpeechEngine.h/.cpp` | Превратить singleton в экземплярный native engine с отдельными recognizer, AudioBuffer, worker и callback context. |
| `android/app/src/main/cpp/engine/AudioBuffer.h`, `Threading.h` | Обеспечить независимое состояние каждого экземпляра; определить bounded queue/drop поведение. |
| `android/app/src/main/cpp/jni/speechtrainer_jni.cpp` | Ввести handle-based JNI API, валидировать длины/ошибки, передавать IDs и безопасно управлять JNI thread/global references. |
| `android/app/src/main/cpp/CMakeLists.txt` | Добавить новые native source files, если registry/session types будут вынесены. |
| `src/speech/asr/AsrService.ts` | Хранить несколько сессий, выдавать session ID, отдельно запускать/останавливать и фильтровать устаревшие события. |
| `src/speech/asr/types.ts` | Определить session config и событие `{engineId, sessionId, type, text, isError, errorCode}`. |
| `src/speech/flow/speechOrchestrator.ts` | Менять только если согласован новый API; тренировочную последовательность Stop → TTS → Start сохранить. |

`AudioInputManager.java` менять не требуется для первого fan-out: он уже управляет единственным маршрутом `AudioRecord`. Его затрагивать только если проверка покажет, что новый lifecycle требует API уведомления о смене маршрута/generation.

## 9. Решения для согласования до реализации

1. Какие пары движков должны работать одновременно в первой версии (например, Vosk Training + OpenAI Command), и сколько активных сессий разрешено?
2. Какой лимит очереди каждого движка и политика переполнения: отбрасывать старые кадры, новые кадры или завершать проблемный движок?
3. Допустима ли отдельная загрузка модели Vosk на каждую сессию в первой версии, либо требуется общий model cache сразу (с дополнительной проверкой потокобезопасности)?
4. Считать ли Android `SpeechRecognizer` эксклюзивным режимом вне параллельной функции? Рекомендация аудита: да.
5. Какова семантика остановки: ждать финальный результат в draining-состоянии с таймаутом или немедленно закрывать сессию и отбрасывать поздние callbacks?
6. Нужна ли обратная совместимость старого API single-engine и старого формата event consumers на время миграции?

## Примечание по baseline

При статическом чтении обнаружены выражения, которые выглядят как повреждённые тернарные операторы и синтаксически некорректны, например `return reverseMode: ... : ...` в `src/speech/asr/AsrService.ts` и `apiKey != null: ... : null` в `OpenAiRealtimeAsrEngine.java`. В рамках запрета на изменение кода и тестирование не исправлялись и не проверялись сборкой. Этап 1 должен установить фактическое состояние baseline, прежде чем планировать интеграцию.
