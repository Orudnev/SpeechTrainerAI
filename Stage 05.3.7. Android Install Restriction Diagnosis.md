# Stage 05.3.7. Android Install Restriction Diagnosis

29 декабря 2026 · время устройства UTC+06

**Единственная контрольная установка успешна.** Тестовый пакет установлен для пользователя 0 и не запускался. Установка больше не заблокирована. Причину второго исторического отклонения удалось определить только до этапа подтверждения MIUI.

## Что произошло при отказах

Обе прошлые сессии прошли через `com.miui.securitycenter/com.miui.permcenter.install.AdbInstallActivity`. В истории Package Installer у обеих UID установщика 2000 (shell), размер 125105480 байт и `mFinalStatus=-111`. Сразу после закрытия окна MIUI компонент PKMSImpl сообщил `msg=Install canceled by user`, затем PackageInstallerSession зарегистрировал `INSTALL_FAILED_USER_RESTRICTED`. Эта формулировка сама по себе не доказывает нажатие кнопки отмены.

| Сессия | Факты из журналов | Вывод |
| --- | --- | --- |
| 1367721644 | 10:14:36.504 — LocalDisplayAdapter, state=OFF. 10:14:37.614 — создана AdbInstallActivity. 10:14:37.687 — wm_pause_activity, userLeaving=false,sleep. 10:14:38.190 — wm_stop_activity. 10:14:50.019 — wm_finish_activity, app-request. В 10:14:50.121 зафиксирован отказ. | Экран выключился до появления подтверждения. Android приостановил окно из-за сна. Закрытие через 12,4 с согласуется с истечением времени ожидания, явной записи таймера нет. |
| 1077698005 | 10:21:18.770 — создана AdbInstallActivity. 10:21:19.145 — Focus entering. 10:21:19.361 — wm_finish_activity, app-request. В 10:21:19.579 зафиксирован отказ. | Окно получило фокус и закрылось примерно через 216 мс. В журнале нет однозначного указания на действие пользователя, таймер или внутреннее решение MIUI. Причину первой попытки на вторую переносить нельзя. |

Выдержки из исторического logcat

```text
10:14:50.121 PackageInstallerSession: Marking session 1367721644 as failed: INSTALL_FAILED_USER_RESTRICTED: Install canceled by user
10:21:19.579 PKMSImpl: MIUILOG- assertCallerAndPackage: uid=2000, installerPkg=null, msg=Install canceled by user
10:21:19.579 PackageInstallerSession: Marking session 1077698005 as failed: INSTALL_FAILED_USER_RESTRICTED: Install canceled by user
```

## Проверки перед установкой

- adb devices -l показал device. Xiaomi Redmi Note 13, 23129RAA4G, Android 13 / API 33, MIUI 14 V14.0.7.0.TNGMIXM. Основной ABI arm64-v8a, дополнительно armeabi-v7a и armeabi.
- Активен основной пользователь 0. dumpsys user показал Effective restrictions: none, глобальные ограничения политики null, локальные none. no_install_unknown_sources встречается у гостя и в шаблонах. Для пользователя 0 запрет не действует. В доступной выдаче dumpsys device_policy не выявлено запрета установки.
- Только чтение. development_settings_enabled=1, adb_enabled=1, persist.security.adbinstall=1, persist.sys.usb.config=adb, package_verifier_user_consent=1, verifier_timeout=17000, install_non_market_apps=1. Пользователь также подтвердил, что установка по USB была включена до первой попытки. Данных о её отключении нет.
- Для пользователя 0 включены com.miui.global.packageinstaller, com.google.android.packageinstaller, com.miui.securitycenter и com.miui.securitycore. До команды экран был активен, блокировка не показывалась, в фокусе был Launcher, ожидающего окна установки не обнаружено.
- Тестовый пакет отсутствовал. aapt подтвердил debuggable и com.speechtrainerai.stage0537test. SHA-256 APK `207D9ABBAFFAB0FACDC1D6D076851C4E9DD1C7951D13AB28A328FF522A82EF45`.

## Контрольная установка

В 10:49:52.211 выполнена одна команда `adb -s <serial> install android\app\build\outputs\apk\deviceTest\debug\app-deviceTest-debug.apk`. Повторов и дополнительных флагов не было.

Полный stdout

```text
Performing Streamed Install
Success
```

stderr пуст, код возврата 0 в 10:50:05.772.

- 10:49:58.580 — VerificationCheck вернул `Pass(reason=SHELL_INSTALL, message=null)`. В 10:49:58.605 VerifyApps зарегистрировал `VERIFICATION_ALLOW`.
- 10:49:59.951 — ActivityTaskManager запустил AdbInstallActivity. В 10:50:00.723 записано `Displayed com.miui.securitycenter/com.miui.permcenter.install.AdbInstallActivity`. В 10:50:05.010 окно закрылось. Событие показа подтверждено logcat, периодический опрос окна его пропустил.
- pm path подтвердил наличие base.apk. dumpsys package для com.speechtrainerai.stage0537test показал versionName=1.0, primaryCpuAbi=arm64-v8a, firstInstallTime=2026-12-29 10:50:05, installed=true, stopped=true, notLaunched=true. Подтверждение больше не ожидается.

## Материалы и следующий шаг

Локальные файлы в `.gradle/install-0537-1049/` не добавлены в Git. stdout.txt и stderr.txt содержат полные исходные потоки ADB. preflight.txt, timeline.txt и package.txt содержат проверки и время. logcat.txt содержит отфильтрованные сообщения текущей попытки, prior-logcat.txt, context.txt и history.txt — выдержки о двух прошлых отказах.

Настройки телефона, системные защиты и политики не менялись. Root и обход ограничений не применялись. Приложения и данные не удалялись. Production-код и данные приложений не затрагивались. Запуск, открытие БД и миграции не выполнялись. Commit и push не создавались.

**Следующий шаг** — оставить тестовый пакет установленным и не запускать его вручную. Сейчас действий на телефоне не требуется. На отдельном этапе перед переносом синтетической базы проверить run-as только для тестового package ID. При будущей установке держать экран активным до завершения запроса MIUI и сверять, какой пакет устанавливается.
