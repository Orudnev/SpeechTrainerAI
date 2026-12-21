# Stage 5.6C.19B.3C — Android Application Integration Build

**Result:** full Android debug build passed with the isolated NDK SQLite package selected.  
**GitHub Actions run:** 50828840127.  
**APK artifact ID:** 17450845569.  
**APK artifact:** https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50828840127/artifacts/17450845569  
**Production integration:** none; package selection and binary replacement occurred only in the workflow runner's temporary node_modules tree.

## 1. Verified build chain

The workflow completed all steps successfully:

1. Built the pinned Android-sqlite-native-driver source with NDK r25.2.9519653.
2. Regenerated the JNI/Java API and rebuilt sqlite-connector.jar.
3. Compiled the Java atomic executor and LiteGlue adapter against that JAR.
4. Passed all 14 Node/SQLite harness tests.
5. Passed all 7 Java executor smoke tests.
6. Ran npm ci using Node 22.16.0.
7. Replaced only the workflow runner's node_modules/react-native-sqlite-storage/platforms/android-native/libs contents with the newly built connector JAR and native libraries.
8. Temporarily changed the package's node_modules react-native.config.js sourceDir from platforms/android to platforms/android-native.
9. Ran npx react-native config and confirmed the NDK variant sourceDir was selected.
10. Ran :app:assembleDebug successfully.
11. Verified the packaged APK contains libsqlc-native-driver.so for both supported ABIs.
12. Uploaded the APK and native driver build artifacts.

Gradle result: **BUILD SUCCESSFUL**, 137 actionable tasks.

## 2. APK inspection

The downloaded artifact ZIP contained app-debug.apk. The APK was inspected locally after download.

- APK size: 125,987,156 bytes.
- SHA-256: b92889c15ee1c6da7237bbd7f3284b28b6762f95612748931fb01cd6b61efe0e

Native libraries inside APK:

| APK entry | Size |
|---|---:|
| lib/arm64-v8a/libsqlc-native-driver.so | 989,360 bytes |
| lib/armeabi-v7a/libsqlc-native-driver.so | 476,904 bytes |

The exact rebuilt libraries from the NDK driver artifact were packaged into the application APK.

## 3. What this proves

**Proven:**

- The upstream NDK variant can be selected through React Native autolinking for this app's locked dependencies.
- The rebuilt connector JAR and native libraries are compatible with the app's Gradle configuration.
- The complete SpeechTrainerAI Android project assembles with the NDK SQLite variant.
- Both native ABIs are packaged into the resulting APK.
- The Java transaction executor compiles against the real rebuilt connector.

**Not proven:**

- The APK has not been installed or run on a physical Android device or emulator.
- JNI library loading at runtime has not been exercised.
- sqlite3_get_autocommit() behavior after real native COMMIT/ROLLBACK failures has not been fault-injected on Android.
- The new executor is not yet wired into DBRunner/SQLitePlugin or the JavaScript txLocks queue. This build proves package integration only, not the atomic transaction API.
- No production app source, package.json, lockfile, or autolinking configuration was changed.

## 4. Build warnings

The build completed with existing deprecation warnings from React Native dependencies and Gradle. The build also reports that deprecated Gradle features will be incompatible with Gradle 9.0. No warning prevented the APK from being assembled.

The earlier npm ci run reported 66 dependency advisories (1 low, 48 moderate, 14 high, 3 critical). No dependency upgrade or audit fix was applied as part of this isolated experiment.
