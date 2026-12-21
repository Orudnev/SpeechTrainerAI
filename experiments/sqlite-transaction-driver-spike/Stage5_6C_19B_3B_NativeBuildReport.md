# Stage 5.6C.19B.3B — Android NDK Native Build Report

**Result:** native driver and connector build passed.  
**GitHub Actions run:** 50826834856.  
**Artifact ID:** 17449765253.  
**Artifact:** https://github.com/Orudnev/SpeechTrainerAI/actions/runs/50826834856/artifacts/17449765253  
**Production integration:** none.

## 1. Reproducible inputs

- Native driver: liteglue/Android-sqlite-native-driver at b8e8c4fae0100f8a70e9e91cb51b645195d25aed.
- Connector: liteglue/Android-sqlite-connector at 8b79f4c42053bb800ba64aa47a6a11fa15c4031f.
- SQLite amalgamation: 3.20.1, pinned by the native driver submodule.
- Android NDK: 25.2.9519653.
- JDK: 17.
- ABIs: armeabi-v7a and arm64-v8a.
- Native API version: 2.

## 2. Build results

The Android native build job completed successfully:

1. Cloned both upstream repositories at the pinned commits and initialized their submodules.
2. Bumped SQLC_API_VERSION to 2.
3. Applied the C API extension patch.
4. Ran GlueGen regeneration for SQLiteNative.java and JNI glue.
5. Built libsqlc-native-driver.so for both required ABIs with ndk-build.
6. Rebuilt sqlite-connector.jar with the extended Java connection interface.
7. Compiled SQLiteAtomicTransactionExecutor and LiteGlueNativeConnectionAdapter against the rebuilt connector JAR.
8. Ran all 7 Java executor smoke tests successfully.
9. Uploaded the generated artifacts.

The separate transaction-harness job in the same run also passed all 14 Node/SQLite tests.

## 3. Artifact inspection

The downloaded outer artifact is 845,153 bytes and contains:

- BUILD_INFO.txt;
- sqlc.h;
- generated SQLiteNative.java;
- sqlite-connector.jar;
- sqlite-native-driver-libs.zip.

The inner native library archive contains exactly:

| ABI | File | Size | ELF target |
|---|---|---:|---|
| arm64-v8a | libsqlc-native-driver.so | 989,360 bytes | AArch64, Android API 21 |
| armeabi-v7a | libsqlc-native-driver.so | 476,904 bytes | ARM EABI5, Android API 19 |

Both minimum native API levels are below the app's minSdkVersion 23.

The generated SQLiteNative.java was inspected:

- SQLC_API_VERSION = 2;
- sqlc_db_get_autocommit(long);
- sqlc_db_changes(long).

The connector JAR was inspected with javap and exposes:

- SQLiteConnection.getAutoCommit();
- SQLiteConnection.getChanges().

The two native symbols were confirmed in the arm64-v8a shared library:

- sqlc_db_get_autocommit;
- sqlc_db_changes.

SHA-256:

| Artifact | SHA-256 |
|---|---|
| sqlite-connector.jar | 7483753c83f32c2f1127c3a2ee051880dacf04cf9012b40f7136570c6436ca9e |
| sqlite-native-driver-libs.zip | 0ede854ed7cc4c47dc24eb64fb0513b43bbb4c8645c332ecf641973515520be2 |
| arm64-v8a libsqlc-native-driver.so | 521c777070d97eb6212c0fd766cde93c894bdc2e8f66fb22a74baabed76ec7be |
| armeabi-v7a libsqlc-native-driver.so | edf3cc025d5cd02ba05133067e8f071eea1a3bf8e4121e2eaf6a8822d3e593ae |

## 4. Compiler warnings

The upstream SQLite 3.20.1 amalgamation emitted two warnings per ABI about conversion of large long long constants to double in the SQLite numeric conversion code. They were warnings only; both shared libraries linked successfully. No warning originated from the newly added autocommit/change-count functions.

## 5. What this proves — and what it does not

**Proven:**

- The JNI C API extension compiles.
- The generated Java/JNI declarations match the native API version.
- The connector JAR exposes the expected methods.
- The native libraries exist for both application ABIs.
- The Java transaction executor compiles against the rebuilt connector JAR.
- The Java state-machine smoke tests pass.

**Not proven:**

- The native library loads inside an Android process.
- sqlite3_get_autocommit() returns correct values on a device after injected SQLite engine failures.
- DBRunner owns every transaction phase on the same thread in the integrated plugin.
- The JS txLocks queue correctly holds/releases ownership for the new atomic transaction API.
- The NDK plugin variant builds as part of the SpeechTrainerAI Android application.
- Android API/device storage behavior has been exercised.
- SQLite 3.20.1 is acceptable as a maintained production SQLite version.

## 6. Next increment — 19B.3C

The workflow now has an additional isolated application-build step:

- install the application's locked npm dependencies;
- temporarily switch the installed react-native-sqlite-storage package to platforms/android-native;
- copy the newly built connector JAR and ABI libraries into node_modules;
- verify React Native autolinking;
- run :app:assembleDebug.

This is a CI-only modification to the temporary checkout. It does not change package.json, lockfiles, root autolinking config, or production application source. A successful assembleDebug will prove build integration, not runtime transaction correctness.
