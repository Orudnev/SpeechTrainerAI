> **Historical implementation/contract audit — Stage 04 supersedes its old publication-order conclusions.** This document records analysis of the pre-Stage04 ADR/code. Preserve factual transaction, driver, queue, and recovery observations as historical evidence, but do not use its pre-Stage04 normative conclusions. Current target: publish the runtime transition atomically to AppContext first, enqueue an immutable payload in PersistenceCoordinator, retry the same payload in FIFO without rerunning business effects, and enter fatal shutdown only after bounded retries are exhausted. Ordinary durable-write retries are not TrainingReconciliationCoordinator's responsibility. See `ArchitectureDecisionRecord.md` §12 and `TaskManagerContract.md`. Current production conformance remains unverified until separately implemented and audited.

---

The low-level driver findings remain useful for designing safe transaction retries, but they do not reinstate publish-after-persist. A retry design must use the same immutable logical payload and prevent repeated business effects; Stage 04 leaves the exact adapter/type/retry details for implementation design.

---

# Stage 5.6C.19A — SQLite Transaction Outcome Audit

## 1. Executive Summary

**Текущий адаптер не обеспечивает полный контракт исходов SpeechTrainerAI.** В штатном случае приложение получает подтверждение COMMIT. При ошибке отдельного SQL драйвер пытается откатить транзакцию. При ошибке COMMIT он освобождает JS-блокировку без проверки активности транзакции и без попытки отката. При ошибке всего native batch он может вообще не завершить запрос. Это разные ветви с разными последствиями (C:571–714, J:51–79).

Две гипотезы подтверждены на уровне кода. Settings способен вернуть `not-committed` по флагу запроса отмены даже при ошибке ROLLBACK (S:551–590). Matched возвращает один и тот же прикладной отказ для всех ошибок transaction callback, включая ошибки COMMIT и ROLLBACK (D:232–253). В §8.6 ADR предписан именно отказ при обычной ошибке COMMIT, но также предписана попытка отката при активной транзакции. Вторая часть не обеспечена. Физическое состояние БД из такого отказа вывести нельзя.

Дополнительно обнаружены два риска для целостности бизнес-операции. В одном batch с BEGIN уже передаются изменения, даже если BEGIN впоследствии вернёт ошибку. Исключение внутри success callback DELETE может оставить только DELETE и привести к COMMIT. Это доказанные свойства управления потоком, без утверждения о случившейся потере данных на устройстве.

Проверена рабочая копия `9d4031428e508758885b4050a2c7ba3d44cb1e2c`. Метод — статическая трассировка, поиск всех вызовов и изолированный эксперимент с установленным JS и имитацией моста (§9). Устройство, файловые сбои и фактические данные пользователя не исследовались. Изменяется только этот документ.

## 2. Installed SQLite version and platform configuration

Ссылки вида C:153–159 обозначают файл из таблицы и номера строк от единицы. Для зависимостей корень L = `node_modules/react-native-sqlite-storage/`. Файлы L и сгенерированный PackageList проверены локально, в репозиторий не включаются.

| Метка | Файл и проверенное свойство |
|---|---|
| Версия | [package.json](package.json#L20):20 и [package-lock.json](package-lock.json#L10141):18,10141–10144 задают ^6.0.1 и разрешённый пакет 6.0.1. L/package.json:3–5 подтверждает **6.0.1**, main = sqlite.js |
| J, C | [sqlite.js](node_modules/react-native-sqlite-storage/sqlite.js#L13):10–85 и [lib/sqlite.core.js](node_modules/react-native-sqlite-storage/lib/sqlite.core.js#L85):16–100,134–199,253–333,402–720,742–794. Общий JS для двух платформ |
| A | [SQLitePlugin.java](node_modules/react-native-sqlite-storage/platforms/android/src/main/java/org/pgsqlite/SQLitePlugin.java#L583) в L/platforms/android/src/main/java/org/pgsqlite/. Здесь же SQLitePluginPackage.java:21–39 и CallbackContext.java:48–49,64–74 |
| I | [L/platforms/ios/SQLite.m](node_modules/react-native-sqlite-storage/platforms/ios/SQLite.m#L407):137,243–266,298–329,407–446,469–601 |
| D, S | [src/db/speechDb.ts](src/db/speechDb.ts#L5) и [src/db/settings.ts](src/db/settings.ts#L545) |
| T, R | [TaskManager.ts](src/application/TaskManager.ts#L150) и [TaskSnapshotRepository.ts](src/application/TaskSnapshotRepository.ts#L9) в src/application/ |
| Q, G | [TrainingCommandQueue.ts](src/application/TrainingCommandQueue.ts#L107) и [TrainingReconciliationCoordinator.ts](src/application/TrainingReconciliationCoordinator.ts#L111) в src/application/ |
| ADR | [ArchitectureDecisionRecord.md](ArchitectureDecisionRecord.md#L273), включая §8.6 в конце файла, строки 585–599 |

Android. L/react-native.config.js:7–9 выбирает platforms/android. Локальный `android/app/build/generated/rncli/src/main/java/com/facebook/react/PackageList.java:21,72` импортирует и создаёт org.pgsqlite.SQLitePluginPackage. Пакет создаёт SQLitePlugin, который использует android.database.sqlite.SQLiteDatabase (A:12). Реализация БД здесь находится в самом плагине. Вариант platforms/android-native с пакетом io.liteglue не выбран. D:77–85 не передаёт androidLockWorkaround (A:894–895,929–935).

iOS. `ios/Podfile:28–34` включает autolinking цели SpeechTrainerAI. L/react-native.config.js:4–6 и L/react-native-sqlite-storage.podspec:18,21 указывают platforms/ios и sqlite3. Это основание анализировать I. Локальный ios/Podfile.lock отсутствует, фактическая линковка конкретного бинарника и версия системного движка не установлены.

D:5,77–85 включает `SQLite.enablePromise(true)`, открывает и кеширует speechtrainer.db с location default. Типы `src/types/react-native-sqlite-storage.d.ts:3–21,28–36` допускают callbacks с Promise транзакции, но не описывают подстановку лишних аргументов. J:26,59–75 и C:253–295,742–794 возвращают handle через resolve(retValue) до обязательного подтверждения native open. Пока состояние INIT, SQL ждёт. При ошибке открытия драйвер удаляет запись и вызывает abortFromQ ожидающих транзакций (C:190–202,283–291,716–720). У одиночного executeSql нет transaction error handler, поэтому такой запрос может остаться pending.

## 3. SQLite library transaction lifecycle

1. **Регистрация.** J:13–27,51–79 заменяет методы прототипов. Для `db.transaction(fn)` добавляет error, success именно в этом порядке. C:153–159 отклоняет закрытую базу до постановки. Иначе создаёт transaction с txlock=true. C:134–151,169–188 держит очередь на имя БД. На следующем тике при OPEN устанавливает inProgress и вызывает start. Это внутренняя очередь драйвера, отдельная от Q.
2. **Формирование.** C:422–465 добавляет BEGIN как первый statement, синхронно вызывает fn(tx), затем run. Возвращаемый fn Promise не ожидается. Синхронный throw из fn до run освобождает lock и вызывает error без отправки SQL. Тот же catch охватывает первый run, поэтому произвольный throw из start не доказывает отсутствие отправки.
3. **Отправка.** C:468–531,571–579,611–655 отделяет текущий список, очищает executes для следующих SQL, заводит waiting по длине и индексные callbacks. C:85–90 вызывает NativeModules.SQLite.backgroundExecuteSqlBatch. qid одинаковый 1111, соответствие определяется позицией ответа. BEGIN не имеет отдельного предварительного подтверждения.
4. **Android.** A:130–146,185–201,236–274 обрабатывает оба имени batch общим кодом. DBQuery попадает в очередь DBRunner. Нет runner или ошибка постановки → cbc.error. DBRunner берёт запросы через take (A:921–941), при внешнем исключении логирует без гарантии callback. Нет handle в executeSqlBatch → cbc.error (A:583–592). Иначе цикл по всем SQL. UPDATE/DELETE используют executeUpdateDelete, INSERT — executeInsert, остальные запросы — rawQuery и чтение курсора (A:599–669,710–717,784–829). BEGIN → beginTransaction, COMMIT → setTransactionSuccessful и endTransaction, ROLLBACK → endTransaction без установки успеха (A:670–708). Исключение не сообщает, какая часть COMMIT состоялась. При ошибке statement цикл добавляет type=error и продолжается. В конце cbc.success(batchResults) (A:719–740, CallbackContext.java:48–49,73–74).
5. **iOS.** I:137,407–446 отправляет работу в фон, executeSqlBatch синхронизирует один batch, последовательно вызывает executeSqlWithDict и возвращает массив через success, включая type=error. Нет handle → ошибка элемента (I:479–480). BEGIN/COMMIT/ROLLBACK проходят как SQL через prepare_v2, step, обработку DONE/error и finalize (I:510–521,572–601). В этом цикле нет остановки на первой SQL-ошибке и нет проверки остаточной активности транзакции.
6. **Приём.** C:627–644 mysuccess разбирает массив. После первой ошибки следующие обработчики SQL пропускаются, но счётчик уменьшается при каждом вызванном обработчике. Это не отменяет уже выполненные native-команды. C:533–569,579–607 вызывает handleStatementSuccess либо handleStatementFailure. Отсутствие error handler или ответ, отличный от false, вызывает исключение. run его логирует и в любом случае при didSucceed=false ставит txFailure. Возврат false не спасает транзакцию. Исключение success handler тоже перехватывается, но **не** выставляет txFailure. При waiting=0 выполняется abort, новый run для динамически добавленных SQL либо finish.
7. **Откат.** C:658–685 очищает путь повторной финализации через finalized=true, отправляет ROLLBACK отдельным run. Успех снимает inProgress, планирует следующую транзакцию, вызывает tx.error с исходной ошибкой. Ошибка ROLLBACK делает то же с новой ошибкой `error while trying to roll back`. Исходная причина при этом не передана как структурированная пара.
8. **COMMIT.** C:687–714 аналогично заранее ставит finalized=true. Успех освобождает lock, планирует следующую работу и вызывает tx.success. Ошибка освобождает lock и вызывает tx.error с `error while trying to commit`. Последующий вызов abort из run возвращается на проверке finalized (C:598–602,660–662). Дополнительного ROLLBACK нет. Снятие JS-lock не доказывает закрытия native-транзакции.
9. **Ошибка канала.** C:646–655 myerror вызывает только plugin.log, который зависит от DEBUG (C:92–96). Нет декремента waiting, abort, finish, release, reject. Также опасны пустой, короткий ответ и неизвестный type без вызова q[type] (C:627–644). Это относится и к финальным batch, когда finalized уже true. JS close при inProgress сам отклоняется (C:298–304).
10. **Promise.** J:17,20,24,55–79 добавляет callbacks после пользовательских. Для transaction без явных callbacks это resolve([]) или reject(err). Для `db.transaction(fn,onError,onSuccess)` C:153 принимает только первые три аргумента. Внутренний Promise обёртки в обычном ходе не получает callbacks. У Matched завершается собственный внешний Promise. Для `tx.executeSql(sql,params)` rejectOnError=false, при SQL-ошибке внутренний Promise не отклоняется. При третьем аргументе success в Settings четвёртым становится добавленный resolve, который на ошибке может **разрешить** Promise statement, хотя run всё равно откатит транзакцию (C:485–497,562–602). Проект эти statement Promises не ожидает.

**Ещё один риск Android.** В A:194–200 исключение executeAndPossiblyThrow приводит к cbc.error и повторному throw. Внешние методы A:130–146 в catch снова вызывают error.invoke. Это две попытки отправить ошибку по одной ветви. Получение двух сообщений JS или конкретное поведение React Native при повторном вызове не доказаны. Для закрытого, но ещё ненулевого handle проверка A:568–570,586–592 сама по себе не обнаруживает закрытие. Возможна обычная ошибка элемента при обращении к БД.

## 4. Native-to-JS callback sequence diagrams

### 4.1 Нормальный COMMIT (C:571–655,687–714, S:563–586)

```mermaid
sequenceDiagram
    participant P as Settings
    participant J as JS transaction
    participant N as Native batch
    participant DB as SQLite
    P->>J: transaction(fn)
    J->>J: inProgress = true, start
    J->>N: BEGIN и DELETE
    N->>DB: последовательно выполнить
    N-->>J: success с двумя результатами
    J->>J: callback DELETE добавляет INSERT
    J->>N: INSERT
    N->>DB: запись JSON
    N-->>J: success с результатом INSERT
    J->>N: finish, COMMIT
    N->>DB: завершение транзакции
    DB-->>N: успех
    N-->>J: success с успешным COMMIT
    J->>J: снять lock, запланировать следующую
    J-->>P: tx.success, resolve
```

### 4.2 SQL failure и ROLLBACK (A:599–740, I:422–446, C:579–607,658–685)

```mermaid
sequenceDiagram
    participant P as Matched
    participant J as JS transaction
    participant N as Native
    P->>J: transaction с callbacks
    J->>N: BEGIN и четыре SQL
    N->>N: ошибка одного SQL, обработка остальных
    N-->>J: success с массивом, включая error
    J->>J: txFailure, waiting = 0
    J->>N: abort, ROLLBACK
    alt ROLLBACK успешен
        N-->>J: success элемента
        J-->>P: снять lock, tx.error исходного SQL
    else ROLLBACK error
        N-->>J: error элемента
        J-->>P: снять lock, tx.error отката
    end
    P->>P: оба случая дают not-committed
```

### 4.3 COMMIT error (C:598–602,658–662,687–710)

```mermaid
sequenceDiagram
    participant P as Приложение
    participant J as JS transaction
    participant N as Native
    J->>J: finish, finalized = true
    J->>N: COMMIT
    N-->>J: batch success, COMMIT type=error
    J->>J: failed, снять lock, startNextTransaction
    J-->>P: tx.error с ошибкой COMMIT
    J->>J: run вызывает abort, finalized прекращает вызов
    Note over J,N: ROLLBACK не отправлен, состояние соединения не проверено
```

### 4.4 Native batch error (A:261–273,583–592, C:627–655)

```mermaid
sequenceDiagram
    participant Q as TrainingCommandQueue
    participant J as JS transaction
    participant N as Native
    Q->>J: ожидание операции
    J->>N: backgroundExecuteSqlBatch
    alt error канала
        N-->>J: error без массива результатов
        J->>J: myerror только логирует
    else нет ответа
        Note over J,N: callback не поступает
    end
    Note over Q,J: inProgress удержан, нет settlement и сигнала для barrier
```

### 4.5 JS Promise lifecycle (J:51–79, D:232–253, S:563–593)

```mermaid
sequenceDiagram
    participant P as Владелец
    participant W as Promise wrapper
    participant C as Core
    P->>W: db.transaction
    W->>C: аргументы приложения плюс error и success
    alt Settings без явных callbacks
        C-->>W: tx.success или tx.error
        W-->>P: resolve или reject
    else Matched с явными callbacks
        C-->>P: вызвать явный callback
        P->>P: resolve внешнего Promise
        Note over W: добавленные callbacks не вызваны
    else нет terminal callback
        Note over P,C: ожидаемый приложением Promise остаётся pending
    end
```

## 5. Transaction outcome matrix

В таблице предполагается исходно исправное соединение, один владелец, корректная доставка указанных сообщений и отсутствие вмешательства другого SQL. Promise — ожидаемый приложением, в колонке приведены Settings / Matched. Физическое подтверждение относится к транзакции, а полнота бизнес-эффектов проверяется отдельно.

| Сценарий | Native DB state | JS transaction state | Promise result | Можно ли доказать rollback/commit? |
|---|---|---|---|---|
| Успешны BEGIN, SQL и COMMIT | Native подтвердил завершение | finalized, lock снят | resolve / committed | Да, COMMIT при корректном ответе, C:693–710 |
| Ошибка SQL после успешного BEGIN, ROLLBACK успешен | Драйвер подтвердил откат данной транзакции | finalized, lock снят | reject исходной ошибки / not-committed | Да, при сохранённой границе той же транзакции, C:664–681 |
| Ошибка SQL, ROLLBACK error | unknown / not proven, возможна активная транзакция | finalized, lock снят | reject ошибки отката / not-committed | Нет, C:671–681 |
| COMMIT error как элемент | unknown / not proven | finalized, lock снят, откат не послан | reject ошибки COMMIT / not-committed | Нет, C:687–714 |
| Native batch error без results, включая финальный SQL | От недоставки до утраты результата, точная фаза существенна | waiting не исчерпан, lock удержан | pending / pending | В общем случае нет. A:263–273 доказывает неотправку именно этого batch при отсутствии runner, но не судьбу предыдущих |
| База закрыта до transaction в JS | Работы этой транзакции нет | отказ до lock | reject / not-committed | Да, вызов отклонён до запуска, C:153–158 |
| Handle исчез в ходе работы | Android при null даёт batch error, iOS при отсутствии dbPointer даёт error элемента | Android зависание, iOS попытка отката для рабочего batch либо ошибка финального SQL | pending либо terminal error по ветви | unknown / not proven для уже отправленных SQL, A:586–592, I:479–480 |
| Throw тела fn до run | Batch не отправлен | start освобождает lock | reject / not-committed | Доказана неотправка, C:453–465 |
| Throw success callback SQL | Возможен COMMIT уже поставленных SQL | исключение логируется, run продолжается | возможен resolve / committed | Только подтверждённый COMMIT фактически отправленного набора, C:581–606 |
| Ошибка/throw error handler SQL | Срабатывает txFailure | abort для рабочего batch | определяется ROLLBACK | Само исключение ничего не доказывает, C:562–602 |
| Ошибка BEGIN внутри batch | Следующие SQL всё равно могут выполниться вне ожидаемой транзакции | после массива следует попытка ROLLBACK | reject / not-committed при доставке финального ответа | Даже успешный откат не доказывает охват SQL после неуспешного BEGIN |
| Потеря ответа, пустой/неполный массив | unknown / not proven | lock удержан, возможно finalized | pending / pending | Нет, C:598–655 |

В частности, если ошибка произошла на UPDATE Matched, native уже мог выполнить INSERT истории и DELETE/INSERT настроек до вызова abort из JS. Это **не доказательство частичного COMMIT**. При сохранённой транзакции успешный откат покрывает и поздние команды. Драйвер не проверяет, осталась ли та же транзакция активной после ошибки. При провале BEGIN либо потере транзакционной границы последующий ROLLBACK не даёт ретроспективной гарантии.

### Требуемая семантика на границе адаптера

| Состояние | Минимально достаточное основание |
|---|---|
| `committed` | Подтверждён успешный COMMIT именно открытой транзакции. Для успеха операции также проверены все обязательные SQL и бизнес-постусловия |
| `not-committed` | Доказана неотправка изменений либо подтверждено отсутствие commit всех эффектов, например успешный ROLLBACK той же непрерывной транзакции. Запрос отмены, строка ошибки и снятый lock недостаточны |
| `unknown` | Запрос завершился без доказательства любого из двух исходов, включая непроверенный COMMIT/ROLLBACK error или потерю связи после передачи работы. Безопасность повторного использования соединения оценивается отдельно |
| `pending/unresolved` | Запрос ещё не получил terminal callback и может продолжать работу. Это состояние наблюдения, не четвёртый результат завершённого Promise и не предложение расширить Q:11–14. Истечение времени не доказывает остановку SQL |

Обычная политика Matched и Apply применяется **поверх** этих фактов. Без доработки или замены библиотеки возможны консервативное unknown и подтверждение штатного успеха, но недоступны все требуемые гарантии. Нет структурированного ответа с фазой, подтверждением владения транзакцией и состоянием соединения. Строковые префиксы C:675,704 полезны для диагностики, не заменяют эти доказательства.

## 6. Settings persistence audit

### Общая запись

S:508,545–594. Два локальных флага изначально false. До DELETE, внутри его success и внутри success INSERT проверяются отмена и владение. При потере владения приоритет отдаётся ей. abortForCancellation либо abortForOwnershipLoss **сначала** устанавливает флаг, затем добавляет `SELECT * FROM __cancelled_task_cursor_write__`. Этой таблицы нет в штатном DDL (D:94–132). Это попытка вызвать SQL failure, а не команда ROLLBACK. При нормальном ходе последовательность batch такова: BEGIN + DELETE, INSERT, COMMIT. При начальной отмене первый batch содержит BEGIN и провоцирующий ошибку SELECT. При поздней проверке SELECT отправляется в следующем batch.

| Событие | Реальная классификация S:587–593 | Следствие |
|---|---|---|
| resolve транзакции | committed без проверки флагов | Успех SQL-маркера вместо ошибки не предотвращает COMMIT |
| reject и ownership flag | not-committed / command-context-expired | Не проверяется подтверждение отката |
| reject и cancellation flag | not-committed / cancelled-before-commit | Включает reject при провале ROLLBACK |
| reject без флагов | unknown | Даже после штатного подтверждённого отката, также при COMMIT error и ошибке тела fn |
| Нет settlement | функция не возвращает результат | Флаги сами не завершают ожидание |

Конкретный контрпример: DELETE успешен → отмена → флаг = true → SELECT возвращает error → ROLLBACK возвращает error → C:671–675 вызывает reject → S:589 выдаёт not-committed. В S:631–650 при всё ещё активной отмене этот результат остаётся отказом без reconciliation. Аналогично для потери владельца. Реальная частота такой гонки не установлена.

**Окно после DELETE.** S:569–585 вызывает JSON.stringify(payload) при подготовке INSERT внутри success callback. При синхронном исключении до постановки INSERT C:588–605 может перейти к finish с одним DELETE. Для Matched сериализация D:249 выполняется в теле fn до run, поэтому аналогичный throw предотвращает отправку. Достижимость ошибки сериализации при штатных нормализованных значениях не доказана.

### Владельцы и маршруты

| Путь | Цепочка и публикация | Неуспех и очередь |
|---|---|---|
| Apply | src/application/ApplyTaskUseCase.ts:36–70 → T:89–121 → R:10–13 → S:704–708,655–670 → writeSettingsSnapshot. Предварительные проверки и B до записи, после committed присваивание в src/application/AppContext.ts:77–83, затем зеркало | T:119 выбрасывает ApplyPersistenceUnknownError. Use case:49–54 превращает его либо status unknown в failed внутри того же слота. A сохраняется, Q не видит unknown, generic recovery исключён. При pending результата ещё нет |
| Save, Save As, удаление | T:75–86,124–147 → R.persist → S:704–708,655–670. Предварительная проверка владельца до записи, isCancelled всегда false. T.publish после committed | T возвращает unknown наружу. src/components/TaskEditor.tsx:659–683 возвращает saveAs из команды, Q видит status. Для других вызывающих это зависит от передачи результата |
| Cursor | src/application/TrainingController.ts:94–135 → T:150–168 → R:14–17 → S:597–652. Подготовлены предыдущая и новая версии из подтверждённого состояния. До записи отмена и неактивный владелец дают доказанную неотправку целевой записи | Первичный unknown возвращается через T. Контроллер:126–130 создаёт Error с requiresReconciliation=true внутри команды. Не используется специальный класс компенсации для первичного unknown |
| Направление | src/application/SetTrainingDirectionUseCase.ts:27–47 → S:486–506. В текущем слоте после записи обновляет settings, затем use case публикует направление и фразу | S:503 создаёт SettingsSnapshotOutcomeUnknownError, прочий отказ — обычный Error. Ошибка публикации выделена отдельно |
| Обычная запись | App.tsx:88, src/components/BarChart.tsx:323,344, src/debug/debugCommands.ts:275 → S:462–483. В FIFO читается сохранённая task-проекция, добавляются независимые настройки из памяти. Прямой публикации AppContext нет. finally вызывает beforeCommandRelease даже при отказе | S:477 создаёт SettingsSnapshotOutcomeUnknownError. При обычном отказе бросается Error. Бросок из необязательного finally теоретически может скрыть исходную ошибку |
| Замена payload | src/debug/debugCommands.ts:61–72 → S:389–398. Нормализация до команды, полная запись внутри FIFO, затем publishCommandSettingsSnapshot (S:254–263), без прямого обновления AppContext | S:395 создаёт SettingsSnapshotOutcomeUnknownError, прочий отказ — Error |

Ошибки initSpeechDb/openSpeechDb и сборки payload **до** writeSettingsSnapshot не проходят его catch. setAppSettingValue (S:340–348) изменяет допустимые значения в памяти через очередь, самостоятельно SQL не запускает.

**Поздняя отмена курсора.** S:629–651 при committed и отмене делает вторую самостоятельную запись предыдущего payload. Успех второй даёт прикладной not-committed / cancelled-and-compensated при двух физических COMMIT. Это не ROLLBACK. При unknown второй записи либо исключении создаётся TaskCursorPersistenceOutcomeUnknownError (S:510–519,639–646). При not-committed второй записи S:643 возвращает committed первой, T:167 публикует, TrainingController:132 отвечает advanced. Повторной проверки отмены в этих двух местах нет. Это условный конфликт с §6.3. Достижимость потери контекста именно в этой точке в текущей FIFO не доказана.

**Как запускается recovery.** Оба класса S:510–530 имеют requiresReconciliation=true. Q:94–134,202–209 после await проверяет верхнеуровневый status либо пойманный маркер. Барьер останавливает pump. G:40–46,105–150 читает вне FIFO через S:714–723 → S:673–688, проверяет сигнал и актуальность, вызывает S:292–305 → зарегистрированный T:39–45. После успешной публикации освобождает барьер. При ошибке чтения барьер сохраняется. S:739–749 предоставляет диагностику, retry и отмену. Читается последняя строка через тот же кешированный handle, пустой результат нормализуется в значения по умолчанию. Такая выборка без доказанной чистоты соединения не устанавливает, что видимые значения уже зафиксированы. Если SQL вообще не завершился, Q:122 продолжает ждать, до establishBarrier дело не доходит.

## 7. Matched persistence audit

`src/components/SpeechTrainerPhrase.tsx:572` → `src/application/MatchedOperationUseCase.ts:52–68` (application-команда) → T:171–189 (revision, имя, курсор, phraseUid) → R:18–20 → S:445–453 (владелец, init, settings payload) → D:224–254. В одном вызове db.transaction синхронно ставятся UPDATE phrases по uid, INSERT result, DELETE appSettings, INSERT appSettings с новым курсором. Все четыре SQL идут с BEGIN в первом batch. D:94–132 не задаёт внешнего ключа result → phrases. Ноль изменённых строк UPDATE не проверяется (D:234–242, A:620–635). Если запись фразы отсутствует, успешный SQL сам по себе не подтверждает обновление статистики.

- D:232–253 оборачивает callbacks в отдельный Promise. Успех → committed. Каждая доставленная transaction error → resolve с not-committed и reason. Ошибки BEGIN, обычного SQL после отката, самого отката и COMMIT не различаются. При batch error в myerror этот callback не вызывается. Внешний Promise зависает. Незавершённый внутренний Promise J при **доставленных** callbacks сам по себе очередь не блокирует.
- T:186–189 пропускает unknown, отказ не публикует, при committed вызывает T:50–55 (сначала зеркало, затем AppContext). Use case:63–64 даже гипотетический unknown превращает в прикладной not-committed внутри команды. D фактически такой status не возвращает. Нет отдельного matched recovery.
- Use case:68 ловит также исключения после успешного COMMIT, например throw из T.publish. Тогда наружу выходит not-committed, хотя транзакция была подтверждена. Это отдельный дефект §8.6. Синхронные ошибки подписчиков изолированы в AppContext.ts:77–95 и не служат примером этого сбоя.
- Обычный COMMIT error должен оставаться прикладным отказом по §8.6. Проблема состоит в отсутствии условного отката и в потере различия между техническими исходами. Нет доказательств ни гарантированной атомарности во всех отказах §8.2, ни фактической частичной записи на устройстве.

## 8. Other transaction call sites

Поиск по исходникам проекта `.transaction(`, `.executeSql(`, `.readTransaction(` и `.sqlBatch(` выявил ровно две явные production-транзакции (S:563, D:233), рассмотренные выше. Вложенные SQL S:555,559,569,575 и D:234,243,248,249 принадлежат им. Ниже все прямые db.executeSql, включая доступные из debug API.

**Общее поведение одиночного вызова** (J:20,55–72, C:402–420,444–450,682–684,711–713). Драйвер ставит в свою очередь SELECT 1 и пользовательский SQL с txlock=false. Нет явных BEGIN/COMMIT/ROLLBACK. Promise привязан к callback пользовательского SQL, обычная ошибка этого элемента отклоняет Promise. Если первым падает SELECT 1, txFailure подавляет callback следующего элемента, который native уже мог исполнить. Внутренний lock тогда может освободиться при pending внешнем Promise. При batch error удерживается и lock. У следующих строк по умолчанию нет собственной классификации исходов, публикации AppContext, training FIFO или recovery. Ошибка SQL передаётся вызывающему через await. Любая строка способна косвенно задержать очередь из-за общей БД.

| Владелец и строки | Эффект | Отличия от общего поведения |
|---|---|---|
| D:91–135 initSpeechDb, вызовы 94,118,124 | Три самостоятельных CREATE TABLE IF NOT EXISTS для phrases, appSettings, result | Частичное создание возможно. Запускается также внутри команд и recovery до основной работы |
| D:141–162 loadAllPhrases, 144 | SELECT phrases для UI и экспорта | Загрузка строк, например src/components/Score.tsx:52, SpeechTrainerPhrase.tsx:305, TaskEditor.tsx:350,593. Нет записи |
| D:164–175 saveVariantsToPhrase, 170 | UPDATE variants | src/components/SpeechTrainerPhrase.tsx:655, отдельно от Matched |
| D:179–221 saveResult, 186,210 | Раздельные UPDATE статистики и INSERT истории | Возможен успех только первого. Активного вызова saveResult в src не найдено, Matched использует D:224 |
| D:259–329 syncPhrasesRows, 263,275,305 | SELECT uid и UPDATE либо INSERT по строкам | src/debug/debugCommands.ts:61–72. Частичный импорт возможен до отдельной команды настроек |
| D:340–350 seedSpeechDbIfEmpty, 343 | COUNT, затем при пустой базе reseedDb | src/components/Score.tsx:49, SpeechTrainerPhrase.tsx:300, см. debug ниже |
| D:352–360 executeSql, 354 | Произвольный SQL и вывод строк | src/debug/registerDebugApi.ts:1,27. Потенциальные изменения вне Q, включая состояние соединения |
| S:673–700, 676 | SELECT последнего JSON, ошибка разбора бросается | Startup App.tsx:55 → T:63–68 → R:9 публикует AppContext. S:455–460 reload обновляет settings. S:470 читает в FIFO. S:714–723 при recovery читает под барьером вне FIFO, ошибка не освобождает барьер |
| src/components/TaskEditor.tsx:345–366, 347 | SELECT DISTINCT topic | UI обрабатывает сбой загрузки |
| src/helpers/statistics.ts:42–86, 86 | Запрос отчёта по выбранной группировке | Только чтение |
| src/debug/debugCommands.ts:33–60, 36,43,52 | dropPhrasesTable, clearDb, reseedDb. DROP, DELETE, вставки | Изменения не объединены. reseed вызывается и при штатной инициализации |
| src/debug/debugCommands.ts:109–158, 115,155 | listimpl, getSelTopicItems. Чтение фраз и выборка тем | Используют переданный snapshot, сами его не публикуют |

## 9. Existing tests coverage

Проведён аудит исходников тестов. Jest в этом этапе не запускался. Номера обозначают начало теста или группы параметров. Для всех строк в соответствующей группе действует указанный общий предел модели.

### 9.1 Прямые тесты адаптеров

[settingsTaskCursorPersistence.test.ts](__tests__/settingsTaskCursorPersistence.test.ts#L78) в строках 3–12,67–102 подменяет speechDb. executeSql записывает текст, параметры и success. Тест вручную вызывает callbacks и отдельно завершает Promise транзакции. Модель отражает отложенное завершение и возможность добавить запрос из callback. Ни одна строка ниже не исполняет BEGIN, COMMIT, ROLLBACK, JS-драйвер, native batch, реальную блокировку или чтение с диска.

| Строка | Что моделируется и утверждается | Что остаётся непроверенным |
|---|---|---|
| 104 | Отмена во время DELETE, маркер вместо INSERT, reject даёт отказ | Фактический откат и ошибка отката |
| 120 | Отмена во время INSERT, маркер после него, reject | Судьба уже выполненного INSERT |
| 136 | Активный курсор в JSON и resolve → committed | Подтверждение COMMIT от native |
| 150 | Направление B, данные INSERT, одна запись при исключении зеркала | Реальная сохранность B на диске |
| 186 | Apply, публикация, зеркало и последующий полный save | Реальное повторное чтение |
| 244 ×2 | groupingPeriod и groupingScope сохраняют подставленную persisted-проекцию при устаревшем зеркале | Изоляция чтения при незакрытой транзакции |
| 281 | reject обычной записи даёт SettingsSnapshotOutcomeUnknownError, отдельный store не изменён | Этот store не доказывает поведение зарегистрированного recovery publisher |
| 301 | Проекция TaskEditor сохраняется без раннего обновления settings | Ошибка COMMIT |
| 318 | Отказ без контекста очереди | Потеря владельца во время ROLLBACK |
| 326 | Изоляция вложенных массивов getter | SQL не моделируется |
| 340 | Защита от внешней мутации при занятой очереди | Native lock |
| 355 | Прямое изменение направления запрещено, публикация после resolve | Достоверность resolve |
| 370 | reject и чтение подставленного прежнего направления | Откат не исполнялся |
| 383 | После unknown повторное чтение сохраняет независимый fullAccess | Отличие committed от видимого на том же handle |
| 407 | Порядок полной записи после направления | Зависший запрос |
| 431 | Очистка ожидающих training-команд до освобождения слота | Очистка при отсутствии settlement |
| 460 | fullAccess за сменой направления и включение в следующий JSON | Физическая запись |
| 494 | Порядок другой независимой настройки | Native-конкуренция |
| 519 | Замена payload через FIFO, публикация после resolve | Частичный batch |
| 542 | Поздняя отмена и второй payload из подтверждённого состояния, две успешные имитации | SQL ROLLBACK, статус not-committed второй записи |
| 588 | Reject второй записи приводит к TaskCursorPersistenceOutcomeUnknownError | Физическое состояние после двух попыток и завершение recovery |

[speechDbMatchedTransaction.test.ts](__tests__/speechDbMatchedTransaction.test.ts#L3):3–18 заменяет весь пакет. Строка 33 проверяет один вызов transaction, порядок четырёх SQL, содержимое настроек и явный onSuccess. Строка 46 ×4 бросает **при регистрации** соответственно UPDATE, INSERT истории, DELETE или INSERT настроек. Проверяются not-committed и длина списка 1, 2, 3, 4. Это аналог throw тела fn до run, а не native statement error. Реальный batch обычно уже содержит все четыре SQL. Нет проверки самого AppContext, отката, неудачного BEGIN, нулевого UPDATE, COMMIT error, исключения после подтверждения или Promise wrapper.

### 9.2 Смежные проверки

Здесь перечислены проверенные тесты из `__tests__/`. Модель каждого — готовый результат, исключение, управляемый Promise, подставленное чтение или состояние UI. Их доказательства ограничены указанным слоем. Они не подтверждают native-атомарность и не моделируют потерю callback драйвера.

| Файл | Строки и предмет проверок |
|---|---|
| applyTaskUseCase.test.ts | 43 идентичность B и подписчики, 95 ошибка подготовки, 106 порядок FIFO, 147 сбой публикации, 161 зеркало, 179 отказ/unknown, 197 курсоры, 216 оба изменения направления, 232 поглощение unknown в реальной Q, 241 устаревание/владелец, 254 ранняя и поздняя отмена, 274 действие после публикации. Входной исход задаёт repository mock |
| taskManager.test.ts | 23 recovery, 41 изоляция, 51/72 направления и устаревание, 85 сохранение/курсор, 104 отказ, 126 ожидание committed, 153/173/191 Save As успех/сбой/валидация, 210/225/235 Apply без публикации/отказ/unknown, 247/261 загрузка и выбор. Подменяется репозиторий |
| TrainingController.test.ts | 41/50 оба курсора, 60 отказ/unknown/stale, 74 отмена/пустота, 86 отсутствие задачи, 94/107 общий Next и параллельные вызовы, 131/147 передача ошибки, отмены и unknown, 162/175/186/199 UID и выбор, 211/224/249 публикация и конфликты. Проверяется реакция на результат |
| MatchedOperationUseCase.test.ts | 29 кандидат после успеха, 46 подставленный отказ и stale, 58 обратный курсор и диапазон, 79 ASR identity. Название rolled back не подтверждает ROLLBACK |
| SetTrainingDirectionUseCase.test.ts | 19 успех, 46 отказ, 56 барьер при помеченной ошибке, 70 порядок с Next. Persistence подставлена |
| trainingCommandQueue.test.ts | 15 FIFO, 37 unknown, 51 повтор после сбоя, 72 отмена, 88 очистка, 105 общий retry, 127 поздний ответ, 145 старый барьер, 186 неудачное чтение, 205/224 владение. Проверяет механизм Q/G при доставленном событии |
| TaskEditor.apply.test.tsx | 54–124 подставленные БД и результаты. 167/187 успех и зеркало, 222 направление, 252 сообщения об отмене/отказах, 270/284/304 stale и загрузка, 336 блокировка, 358/383 инициализация, 398/427/446 Save As, 466/482 Err. Проверяется интерфейс |
| debugCommands.taskSnapshot.test.ts | 54–63 mock SELECT, 75 направление, 101 темы, 115/127 пропуск запросов. Покрывает выборку, без записи |
| Settings.test.tsx | 124/141/160/176 ожидание, порядок, отказ и загрузка черновика, 196/215/230/253/262 подтверждение направления, отказ и подписки. UI, без драйвера |
| App.navigationLifecycle.test.tsx и matchedTrainerContinuation.test.ts | Первый 64/82/91 ожидает startup и проверяет очистку при навигации. Второй 7/35/48/90 проверяет продолжение после подтверждения и смены активации. Не различают SQL-фазы |
| appContextTaskSnapshot.test.ts и trainerTaskSubscription.test.ts | Первый 8/28/43/52/63/76/84/97 проверяет присваивание, изоляцию, атомарные обновления и подписчиков. Второй 10/25/39/53/78 проверяет UID, активации, revision и направление. Только опубликованное состояние |

### 9.3 Контрольный эксперимент с установленным JS

Одноразовый процесс Node без записи файлов. Через Module._load подменён только `react-native` с NativeModules.SQLite. Загружен настоящий `require('react-native-sqlite-storage')`, включён enablePromise(true). Для каждого случая отдельное имя БД, open вызывает success. backgroundExecuteSqlBatch записывает executes и на setImmediate возвращает массив по порядку с type=success и rows=[] либо выбранным type=error с message. Сразу следом поставлена вторая transaction с SQL-меткой next. Наблюдались вызовы моста, callbacks и then/rejection через 150 мс. A, B, bad и next — условные метки, SQL-движок не запускался.

| Инъекция | Зафиксированная последовательность первой операции | Следующая стартовала |
|---|---|---|
| Без ошибки | BEGIN+A+B → COMMIT → resolved | Да |
| bad в середине | BEGIN+bad+B → ROLLBACK → reject fail bad | Да |
| bad и ошибка отката | BEGIN+bad+B → ROLLBACK → reject error while trying to roll back | Да |
| COMMIT type=error | BEGIN+A+B → COMMIT → reject error while trying to commit, без ROLLBACK | Да |
| Первый batch вызывает error либо success([]), два опыта | Только BEGIN+A+B, нет settlement | Нет |
| Throw в success первого рабочего SQL | BEGIN+A+B → COMMIT → resolved | Да |
| Отдельно throw в success DELETE до добавления INSERT | BEGIN+DELETE → COMMIT → resolved, INSERT не отправлен | Да |
| Одиночный db.executeSql, ошибка первого SELECT 1 | SELECT 1 + work, Promise work без settlement при освобождённом lock | Да |
| Throw тела transaction | reject fn без отправки первого batch | Да |
| Явные callbacks | BEGIN+A+B → COMMIT → явный success, без then обёртки | Да |
| BEGIN type=error | BEGIN+A+B → ROLLBACK → reject fail BEGIN | Да |

Интервал наблюдения сам по себе не доказывает вечного ожидания. Причину отсутствия дальнейшего перехода показывают C:627–655. Эксперимент подтверждает логику JS, он не подтверждает состояние native SQLite.

## 10. ADR conformance

| Норма и строки ADR | Доказанное соответствие | Доказанный разрыв либо предел доказательства |
|---|---|---|
| §5.2, 273–285 | Apply поглощает доставленный unknown внутри Q, не публикует B и не инициирует recovery (§6) | При pending нет результата для уведомления. Совпадение SQLite с A не требуется и не доказано |
| §5.3, 287–291 | Публикация B следует за успешным возвратом, поздняя отмена её не подавляет | Подтверждение полноты записанного JSON условно при исключении в callback DELETE |
| §6, 323–354 | До успешного результата нет продвижения. Первичный unknown и неизвестная компенсация передаются Q | Ошибка ROLLBACK при флаге скрывает неопределённость. Ветка S:643 допускает advanced при отмене. Достижимость второго случая требует проверки |
| §8.2, 419–431 | Запланирована одна транзакция, публикация только на callback успеха | Нет гарантии остановки после неудачного BEGIN и подтверждённого отката при ошибке. SQL с нулём обновлений не проверяется. Реальный частичный COMMIT не установлен |
| §8.6, 585–599 | Успех COMMIT признаётся, обычная ошибка COMMIT даёт прикладной отказ без специальной reconciliation | Доказано отсутствие проверки активности и условного ROLLBACK. При оставшейся активной транзакции требование не выполнено. Catch use case:68 смешивает post-commit failure с отказом транзакции |
| §10.3, 499–513 | Для переданного unknown либо маркера Q ставит барьер и вызывает G. Apply исключён | При ошибке отката с флагом Q не получает требуемый сигнал. При pending слот занят без диагностируемого барьера |
| §10.4, 515–521 | G проверяет актуальность, не повторяет бизнес-операцию, освобождает после публикации | Чтение через сомнительный handle не доказывает durable outcome. Не гарантировано возобновление при зависшем lock |

## 11. Technical solution alternatives

| Вариант | Достоверность и платформы | Изменения и Promise | Риск Q, тестирование, стоимость |
|---|---|---|---|
| A. Только приложение | Можно прекратить вывод об откате из флага и разделить ошибки публикации. Android и iOS по-прежнему скрывают состояние соединения | Локально S, D и use case. Никакого исправления myerror и потерянных callbacks | Высокий остаточный риск зависания. Unit-тесты классификации, низкая стоимость. Недостаточно |
| B. Собственный адаптер над текущим API | Единообразные фазы, проверка payload, консервативный unknown. Публичный API обеих платформ не даёт владения native-транзакцией после ошибки | Средний объём, единый интерфейс приложения. Таймер обнаружит задержку, не отменит native и не снимет txLocks. Отдельные db.executeSql для BEGIN и COMMIT не изолируют промежуточные команды | Высокий риск при потере ответа. Удобная имитация состояний, нужны платформенные проверки. Средняя стоимость |
| C. Поддерживаемое исправление/форк | Можно отделить BEGIN, прекратить исполнение при ошибке, проверять активность в DBRunner Android и на sqlite3 handle iOS, передавать фазы и неопределённость | Изменения JS и обеих native-ветвей. Нужны однократное завершение при доставленных ошибках, контроль позднего ответа и безопасное исключение проблемного соединения из использования | Риск снижается только после fault injection на обеих платформах. Высокая стоимость сопровождения. Потерянное подтверждение всё ещё допускает unknown |
| D. Другой адаптер | Требуется подтвердить те же свойства на Android и iOS исходниками и испытаниями, включая атомарность и повторное открытие | Затронуты открытие, путь к существующей БД, формат результатов, транзакции, типы и native-сборки. Lifecycle зависит от кандидата | До проверки риск неизвестен. Контрактные тесты и проверка миграции существующего файла, высокая стоимость |

Для полного контракта предпочтительно **сначала проверить вариант C** на ограниченном прототипе. Если нельзя наблюдать активность, изолировать незавершённую работу или поддерживать обе платформы, оценить D теми же тестами. A и B полезны как локальные улучшения, но не решают задачу полностью. Ни один вариант не гарантирует восстановления потерянного подтверждения при остановке процесса.

## 12. Confirmed defects

1. **Зависание драйвера.** myerror и неполные результаты не завершают ожидание и не освобождают lock (C:627–655). Это может заблокировать последующие обращения ко всей БД.
2. **Необоснованный отказ с гарантией отката.** S:588–589 опирается на намерение прервать запрос, в том числе при явном отказе ROLLBACK. D:251 теряет фазу при прикладной классификации.
3. **Преждевременная готовность соединения.** C:671–679,700–710 запускает следующую работу при ошибке финализации без доказанной чистоты. После COMMIT error отсутствует условная попытка отката.
4. **Незащищённая граница batch.** BEGIN и DML передаются вместе, обе реализации продолжают обработку после ошибки. Нет подтверждения, что каждый эффект вошёл в ту же транзакцию.
5. **Потеря исключений.** C:581–606 допускает COMMIT при исключении success callback. S:569–585 зависит от успешного формирования INSERT в таком callback.
6. **Ошибочная классификация после подтверждения.** MatchedOperationUseCase.ts:68 может сообщить not-committed при сбое публикации после успешного COMMIT. D:234–242 также не проверяет фактическое обновление фразы.
7. **Несовпадение Promise и callbacks.** При текущем Matched явные callbacks обходят settlement Promise драйвера. Это отдельное наблюдение, не доказательство утечки памяти или зависания самой команды при доставленном callback.

## 13. Unproven assumptions

- Не установлены версия движка на конкретных устройствах, фактическая iOS-сборка и соответствие установленного на телефоне бинарника локальным исходникам.
- Не определён физический результат конкретного COMMIT error, ROLLBACK error, потери callback, закрытия handle, падения процесса или сбоя накопителя. Возможны разные состояния. Нет доказательства фактической частичной записи, потери данных или повторного бизнес-эффекта.
- Не проверены остаточная активность и пригодность соединения после каждой ошибки Android endTransaction и iOS step, автоматический откат движка и видимость записей при повторном чтении. Нет доказательства, что чтение тем же handle всегда возвращает только подтверждённые данные.
- Не установлены частота и достижимость на устройстве потери владения во время компенсации, исключения сериализации штатного payload, исчезновения строки phrases, успешного запроса к таблице-маркеру, неполного массива и потери ответа. Доказана реакция кода при таких входах.
- Не доказаны бесконечная длительность конкретного ожидания, отсутствие внешнего восстановления процесса, доставка повторного Android callback или утечка памяти. В исследованных ветвях потери ответа нет собственного гарантированного завершения.
- Не установлены пригодность конкретной альтернативной библиотеки и достаточность предлагаемого исправления до native-испытаний. Физический исход неизвестного Apply не расследуется согласно §5.2.

## 14. Recommended next implementation stage

Отдельно согласовать этап проверки и исправления **границы транзакции драйвера**. Сохранить политики Apply, Matched и generic recovery, существующих владельцев FIFO и схему.

1. Зафиксировать контракт из §5. Раздельно фиксировать фазы BEGIN, statement, COMMIT, ROLLBACK и transport, исходную ошибку, результат завершения и допустимость повторного использования handle. Различать ожидающий запрос и доставленный неопределённый результат.
2. В изолированном прототипе проверять успех BEGIN до DML. Прекращать оставшиеся изменения при первом сбое, проверять обязательный UPDATE. Для активной транзакции после ошибки выполнять допустимый откат под тем же владельцем. После подтверждённого COMMIT откат исключён. Не допускать новую работу через сомнительное соединение до доказанной безопасной границы.
3. Проверить terminal callback ровно один раз, обработку пустых/неполных ответов, исключений JS, отсутствия ответа, поздних и повторных сообщений. По истечении времени диагностировать pending. Запрещено считать тайм-аут откатом или просто освобождать FIFO при продолжающейся native-записи.
4. Испытать Android и iOS с ошибками BEGIN, каждого из четырёх SQL Matched, DELETE/INSERT настроек, COMMIT до и после фактического завершения, ROLLBACK, отсутствующим handle и потерей ответа. Для каждого случая проверять независимое чтение после безопасного завершения, все три таблицы, состояние AppContext, следующую команду и барьер. Отдельно воспроизвести отмену и обе ветви компенсации. Не повторять запись ради проверки.
5. Только после доказательства свойств адаптера согласовать интеграцию. Сохранить отказ Apply с A без generic recovery и прикладной отказ Matched при обычной ошибке COMMIT. Не приравнивать техническую неопределённость к успешному откату. Если безопасное продолжение без изменения действующих решений недоказуемо, зафиксировать вопрос отдельно до интеграции.

## 15. Exact files and functions affected by the recommended stage

Перечень для будущего согласования. В этом коммите перечисленные исходники не изменяются.

| Граница | Точные места будущей проверки или исправления |
|---|---|
| Поддерживаемая версия зависимости | J:createPromiseRuntime, C:SQLitePlugin.transaction, executeSql, startNextTransaction, SQLitePluginTransaction.start/run/handleStatementFailure/abort/finish/abortFromQ, callbacks mysuccess/myerror. Воспроизводимое подключение через package.json и package-lock.json только при выборе версии. Локальная правка node_modules не является поставкой |
| Android | A:backgroundExecuteSqlBatch, executeSqlBatch, executeAndPossiblyThrow, DBRunner.run, CallbackContext.success/error. Проверка состояния на том же потоке и обработка ошибок доставки |
| iOS | I:backgroundExecuteSqlBatch, executeSqlBatch, executeSqlWithDict. Контроль границ транзакции и доставки результата |
| Следующая интеграция | src/types/react-native-sqlite-storage.d.ts:SQLiteDatabase/SQLiteTransaction. D:openSpeechDb, persistMatchedOperationTransaction. S:writeSettingsSnapshot, saveTaskCursorProjectionToDb, saveTaskSettingsProjectionToDb, persistTrainingReverseMode, saveAppSettingsToDb, applyAppSettingsPayload. Подготовка JSON до DELETE, проверка подтверждений вместо флагов |
| Разделение исходов | R:persist/persistCursor/persistMatched, T:advanceCursor/commitMatchedOperation/publish и src/application/MatchedOperationUseCase.ts:execute. Проверить контракт передачи и исключить смешение post-commit и transaction failure |
| Регрессии | __tests__/settingsTaskCursorPersistence.test.ts, speechDbMatchedTransaction.test.ts, MatchedOperationUseCase.test.ts, applyTaskUseCase.test.ts, TrainingController.test.ts, taskManager.test.ts, SetTrainingDirectionUseCase.test.ts, trainingCommandQueue.test.ts. Дополнить проверками реального JS и испытаниями на обеих native-платформах |
| Только контроль совместимости | ApplyTaskUseCase.execute, AppContextStore.publishPreparedSnapshot, TrainingController, Q:pump и G:recover. Пересмотр политик, схемы и ADR не входит в рекомендацию |

Аудит ограничен документом. Рекомендация не разрешает реализацию.
