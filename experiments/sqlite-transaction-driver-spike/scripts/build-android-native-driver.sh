#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
WORK="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/speechtrainerai-sqlite-native-build"
DRIVER="$WORK/Android-sqlite-native-driver"
CONNECTOR="$WORK/Android-sqlite-connector"
OUT="$ROOT/experiments/sqlite-transaction-driver-spike/artifacts"
DRIVER_COMMIT="b8e8c4fae0100f8a70e9e91cb51b645195d25aed"
CONNECTOR_COMMIT="8b79f4c42053bb800ba64aa47a6a11fa15c4031f"

: "${ANDROID_NDK_HOME:?ANDROID_NDK_HOME must point to the installed Android NDK}"
command -v ndk-build >/dev/null
command -v javac >/dev/null
command -v make >/dev/null

rm -rf "$WORK" "$OUT"
mkdir -p "$WORK" "$OUT"

git clone https://github.com/liteglue/Android-sqlite-native-driver.git "$DRIVER"
git -C "$DRIVER" checkout "$DRIVER_COMMIT"
git -C "$DRIVER" submodule update --init --recursive

grep -Fqx '#define SQLC_API_VERSION 1' "$DRIVER/native/sqlc.h"
sed -i 's/#define SQLC_API_VERSION 1/#define SQLC_API_VERSION 3/' "$DRIVER/native/sqlc.h"
grep -Fqx '#define SQLC_API_VERSION 3' "$DRIVER/native/sqlc.h"

git -C "$DRIVER" apply --check "$ROOT/experiments/sqlite-transaction-driver-spike/patches/android-native-driver.patch"
git -C "$DRIVER" apply "$ROOT/experiments/sqlite-transaction-driver-spike/patches/android-native-driver.patch"

# NDK r17+ removed the legacy armeabi ABI. Include the app's two device ABIs
# plus x86_64 for an isolated Android-emulator runtime smoke test.
DRIVER_ABIS="${SQLITE_DRIVER_ABIS:-armeabi-v7a arm64-v8a x86_64}"
sed -i "s/^APP_ABI :=.*/APP_ABI := $DRIVER_ABIS/" "$DRIVER/jni/Application.mk"

(
  cd "$DRIVER"
  make regen
  make
)

git clone https://github.com/liteglue/Android-sqlite-connector.git "$CONNECTOR"
git -C "$CONNECTOR" checkout "$CONNECTOR_COMMIT"

# Keep the generated Java native interface in lockstep with the rebuilt .so.
cp "$DRIVER/java/io/liteglue/SQLiteNative.java" "$CONNECTOR/src/io/liteglue/SQLiteNative.java"

git -C "$CONNECTOR" apply --check "$ROOT/experiments/sqlite-transaction-driver-spike/patches/android-sqlite-connector.patch"
git -C "$CONNECTOR" apply "$ROOT/experiments/sqlite-transaction-driver-spike/patches/android-sqlite-connector.patch"
git -C "$CONNECTOR" apply --check "$ROOT/experiments/sqlite-transaction-driver-spike/patches/android-sqlite-connector-bindcount.patch"
git -C "$CONNECTOR" apply "$ROOT/experiments/sqlite-transaction-driver-spike/patches/android-sqlite-connector-bindcount.patch"

# The upstream connector Makefile targets Java 6, which current JDKs no longer
# accept. The source is Java-6-compatible; compile it as Java 8 for this build.
sed -i 's/-source 1.6 -target 1.6/-source 8 -target 8/' "$CONNECTOR/Makefile"
(
  cd "$CONNECTOR"
  make
)

# Compile the isolated executor and its real io.liteglue adapter against the
# rebuilt connector JAR. This verifies the Java API surface, not device loading.
javac -cp "$CONNECTOR/sqlite-connector.jar" -d "$WORK/java-out" \
  "$ROOT/experiments/sqlite-transaction-driver-spike/android-native/SQLiteAtomicTransactionExecutor.java" \
  "$ROOT/experiments/sqlite-transaction-driver-spike/android-native/LiteGlueNativeConnectionAdapter.java" \
  "$ROOT/experiments/sqlite-transaction-driver-spike/android-native/AtomicTransactionRegistry.java" \
  "$ROOT/experiments/sqlite-transaction-driver-spike/android-native/SQLiteAtomicTransactionExecutorTest.java"
java -ea -cp "$WORK/java-out:$CONNECTOR/sqlite-connector.jar" spike.sqlite.SQLiteAtomicTransactionExecutorTest

javap -classpath "$CONNECTOR/sqlite-connector.jar" io.liteglue.SQLiteConnection | grep -E "getAutoCommit|getChanges|getBindParameterCount"
for abi in $DRIVER_ABIS; do
  test -f "$DRIVER/lib/$abi/libsqlc-native-driver.so"
done

cp "$CONNECTOR/sqlite-connector.jar" "$OUT/"
cp "$DRIVER/sqlite-native-driver-libs.zip" "$OUT/"
cp "$DRIVER/native/sqlc.h" "$OUT/sqlc.h"
cp "$DRIVER/java/io/liteglue/SQLiteNative.java" "$OUT/SQLiteNative.java"

cat > "$OUT/BUILD_INFO.txt" <<INFO
Android NDK native driver build
Driver source: $DRIVER_COMMIT
Connector source: $CONNECTOR_COMMIT
SQLite amalgamation version: 3.20.1 (upstream driver baseline)
NDK: $ANDROID_NDK_HOME
ABIs: $DRIVER_ABIS
Patch API version: 3
INFO

echo "Android native driver and connector build completed."
