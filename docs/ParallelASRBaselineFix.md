# SpeechTrainerAI — восстановление собираемости baseline

Дата: 2026-12-04 (Asia/Bishkek)

## Изменённые файлы

- `src/speech/asr/AsrService.ts`
  - В `getAsrEngineId()` восстановлен тернарный выбор языкового engine ID по `reverseMode` для Vosk, OpenAI и Android.
  - В `subscribeResults()` восстановлена проверка типа `errorCode`: числовое значение сохраняется, иначе передаётся `undefined`.
- `__tests__/phraseSelection.test.ts`
  - Исправлено объявление fixture в виде массива `Partial<SpItem>[]`; заполнены числовые поля `cntf`, `tsf`, `correctf`, `dwf`, `streakf`. Проверки теста и вызовы selector-а не менялись.
- `tsconfig.json`
  - `sourceMap` перенесён внутрь `compilerOptions`; остальные настройки не менялись.
- `android/app/src/main/java/com/speechtrainerai/asr/OpenAiRealtimeAsrEngine.java`
  - Восстановлены ветви null-check для API key, длины входных PCM массивов, текста серверной ошибки и HTTP-кода ответа.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/AudioInputManager.java`
  - При удалении устройства сохранено сравнение по ID, если ID известен; иначе используется проверка Bluetooth-типа и имени. Для route logging используется пустой массив при `null`. Тип, имя и ID маршрута задаются только для подтверждённого Bluetooth input; для остальных маршрутов используются прежние fallback значения.
- `android/app/src/main/java/com/speechtrainerai/rn_java_connector/RnJavaConnectorModule.java`
  - Восстановлен null-safe вывод ID текущего engine. Выбор permissions сохранён: на API 31+ запрашиваются `RECORD_AUDIO` и `BLUETOOTH_CONNECT`, на более старых — только `RECORD_AUDIO`.

Иных файлов исходного кода, алгоритмов или конфигурации сборки не менял. Зависимости не переустанавливались и не обновлялись.

## Результаты проверок

| Проверка | Результат |
|---|---|
| `npx tsc --noEmit` | **Не проходит**: ошибки за пределами исправленного синтаксиса, см. ниже. |
| React Native Android bundle | **Успешно**; bundle и assets созданы во временной папке `%TEMP%\SpeechTrainerAI-baseline-fix`. |
| `android\gradlew.bat :app:assembleDebug` | **Успешно** (`BUILD SUCCESSFUL`). |
| Java compilation | **Успешно** как часть `assembleDebug`; остались только сообщения о deprecated API. |
| JNI/C++ compilation и native linking | **Успешно** как часть Gradle build: выполнены `configureCMakeDebug` и `buildCMakeDebug` для `arm64-v8a` и `armeabi-v7a`; сборка дошла до `mergeDebugNativeLibs` и `assembleDebug`. Отдельная CMake-команда не требовалась. |
| `npm test -- --runInBand` | **Не проходит**: 10 suites failed, 1 passed; 5 tests failed, 1 passed. Причины перечислены ниже. |

### TypeScript: оставшиеся ошибки

Синтаксические ошибки, отмеченные в baseline-отчёте, устранены: `tsc` больше не выдаёт parse errors в `AsrService.ts`, fixture `phraseSelection.test.ts` или ошибку расположения `sourceMap`. Полный typecheck всё ещё завершается с кодом 1:

- В `__tests__` отсутствуют типы Jest (`describe`, `test`, `jest`, `expect` и lifecycle hooks); `@types/jest` не добавлялся, поскольку обновление зависимостей запрещено.
- Несколько тестов импортируют отсутствующие/переименованные exports `getNextItemUid`, `getNextDayStartTs` или отсутствующие модули `src/helpers/getNextItem` и `src/components/phraseSelection`.
- `src/components/BarChart.tsx:281` — свойство `value` отсутствует в типе `TBarChartDataItem` для одного из вариантов типа.
- `src/speech/asr/useSpeechResults.ts:1` — файл не считается модулем при `isolatedModules`.
- В `__tests__/getNextItemUid.dynamicGrowth.test.ts` есть дополнительные типовые ошибки (в том числе `Date.now` mock и implicit `any`).

Эти ошибки требуют отдельных изменений типов, API, тестов или зависимостей и не являются следствием исправленных синтаксических выражений. Они оставлены без изменений.

### Jest: причины оставшихся отказов

- `phraseSelection.test.ts` теперь разбирается, но Jest не находит импортируемый `src/components/phraseSelection`; реализация в `src` отсутствует.
- `getNextItem.test.ts` не находит `src/helpers/getNextItem`.
- Тесты `getNextItemUid.*` и `learningScenario.test.ts` ожидают отсутствующие runtime exports; `getItemAndBuildResult.ts` также падает на `getNextItemUid`.
- `getNextItemUid.dynamicGrowth.test.ts` превысил 5-секундный timeout при чтении cloud rows.
- `CompareEngineTest.ts` не содержит ни одного теста.
- `App.test.tsx` не проходит Jest transform для ESM `react-native-linear-gradient` (`Cannot use import statement outside a module`). Настройка Jest не менялась.
- `stemmer.test.ts` прошёл.

Эти причины не исправлялись: они находятся за пределами синтаксического baseline patch и потребовали бы изменения тестовой логики, модулей, Jest-конфигурации или зависимостей.

## Предупреждения

- React Native CLI сообщает о поле `dependency.platforms.ios.project` в конфигурации `react-native-sqlite-storage`; bundle при этом проходит.
- Node/Metro выводят предупреждение о конфликтующих `NO_COLOR` и `FORCE_COLOR`.
- Gradle сообщает об использовании deprecated features, несовместимых с Gradle 9.0.
- Android SDK сообщает о несоответствии версии SDK XML и неизвестных старому parser элементам `abis`/`translatedAbis`. Несмотря на это, обе CMake ABI-сборки и итоговый APK завершились успешно.
- Java сообщает о deprecated API.

## Проверка области изменений

`git diff --check` не выявил whitespace ошибок. Архитектура и поведение ASR не менялись: исправлены только синтаксис условных выражений/fixture и расположение `sourceMap`, чтобы восстановить уже подразумеваемые ветвления и конфигурацию. Не добавлялись engine sessions, PCM fan-out или новые API. Git commit не создавался.
