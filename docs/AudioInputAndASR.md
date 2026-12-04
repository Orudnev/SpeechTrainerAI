# Захват аудио и распознавание ASR

Диаграмма показывает путь от запуска сессии до передачи результатов в React Native. Для Vosk и OpenAI Realtime приложение само захватывает PCM через `AudioRecord`; Android `SpeechRecognizer` самостоятельно получает звук с микрофона.

```mermaid
flowchart TD
    AIR01["AIR01 — Запрос запуска ASR-сессии"] --> AIR02["AIR02 — Проверка разрешения микрофона"]
    AIR02 --> AIR03["AIR03 — Выбор и подготовка движка"]
    AIR03 --> AIR04{"AIR04 — Нужен внешний аудиопоток?"}
    AIR04 -- "Нет: Android SpeechRecognizer" --> AIR05["AIR05 — SpeechRecognizer запускает захват микрофона"]
    AIR05 --> AIR13["AIR13 — Получение partial/final результата"]
    AIR04 -- "Да: Vosk или OpenAI Realtime" --> AIR06["AIR06 — Проверка разрешения и запуск AudioCapture"]
    AIR06 --> AIR07["AIR07 — Выбор аудиовхода и маршрута"]
    AIR07 --> AIR08["AIR08 — Инициализация AudioRecord: 16 кГц, mono, PCM 16-bit"]
    AIR08 --> AIR09["AIR09 — Чтение PCM-блоков в потоке захвата"]
    AIR09 --> AIR10{"AIR10 — Распознавание активно и forwarding включён?"}
    AIR10 -- "Нет" --> AIR09
    AIR10 -- "Да" --> AIR11["AIR11 — Передача PCM выбранному ASR-движку"]
    AIR11 --> AIR12{"AIR12 — Тип движка"}
    AIR12 -- "Vosk" --> AIR14["AIR14 — JNI передаёт PCM нативному Vosk"]
    AIR12 -- "OpenAI Realtime" --> AIR15["AIR15 — PCM конвертируется и отправляется по WebSocket"]
    AIR14 --> AIR13
    AIR15 --> AIR13
    AIR13 --> AIR16["AIR16 — Событие SpeechResult доставляется в JS"]
    AIR16 --> AIR17["AIR17 — AsrService разбирает событие и уведомляет подписчиков"]
    AIR17 --> AIR18["AIR18 — Остановка ASR отключает forwarding и завершает движок"]
    AIR18 --> AIR19["AIR19 — Остановка AudioCapture освобождает AudioRecord и маршрут"]

    AIR07 -. "При смене/потере Bluetooth" .-> AIR20["AIR20 — Перезапуск захвата и восстановление forwarding"]
    AIR20 --> AIR09
    AIR09 -. "Ошибка чтения" .-> AIR21["AIR21 — Очистка захвата и событие AudioCaptureError"]
    AIR21 --> AIR17
```

## Идентификаторы в коде

Комментарии `AIRXX` в исходниках служат якорями для узлов диаграммы.

- `AIR01`–`AIR04`, `AIR06`, `AIR16`–`AIR18`: `src/speech/asr/AsrService.ts`
- `AIR05`, `AIR13`: `android/app/src/main/java/com/speechtrainerai/asr/AndroidSpeechRecognizerAsrEngine.java`
- `AIR07`, `AIR20`: `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioInputManager.java` и `AudioCaptureManager.java`
- `AIR08`–`AIR10`, `AIR19`, `AIR21`: `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioCaptureManager.java`
- `AIR11`, `AIR16`, `AIR18`: `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java`
- `AIR12`, `AIR14`: `android/app/src/main/java/com/speechtrainerai/asr/VoskAsrEngine.java`
- `AIR15`: `android/app/src/main/java/com/speechtrainerai/asr/OpenAiRealtimeAsrEngine.java`
- `AIR17`: `src/speech/asr/AsrService.ts`

Для OpenAI Realtime захват начинается при старте распознавания, а не только через JS-метод `startAudioCapture`: модуль координирует запуск `AudioCaptureManager` вместе с ASR. Вход Android `SpeechRecognizer` не использует этот внешний PCM-поток.
