# Android native driver build patches

The build script applies two source patches to pinned upstream revisions:

- android-native-driver.patch applies to liteglue/Android-sqlite-native-driver at b8e8c4fae0100f8a70e9e91cb51b645195d25aed.
- android-sqlite-connector.patch applies to liteglue/Android-sqlite-connector at 8b79f4c42053bb800ba64aa47a6a11fa15c4031f.

The native driver's Makefile regenerates SQLiteNative.java and its JNI glue from sqlc.h. The generated Java file is copied into the connector source before the connector JAR is rebuilt. Both artifacts must use the same SQLC_API_VERSION.

Run scripts/build-android-native-driver.sh from the repository root. It requires Android NDK (r25.2.9519653 in CI), ndk-build, make, git, zip/unzip, and JDK 17. The script restricts the native build to the application's armeabi-v7a and arm64-v8a ABIs because the upstream Application.mk still lists the removed legacy armeabi ABI.

The generated artifacts are build outputs only; they are not committed and are not wired into the application dependency or autolinking.
