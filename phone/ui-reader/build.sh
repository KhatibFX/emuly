#!/usr/bin/env bash
# Builds UiReader.java into ../runner/ui-reader-jar.mjs. Run it after each change of UiReader.java.
# Needs javac 17+, and an Android SDK with build-tools and platforms;android-36 (ANDROID_HOME).
# The jar is base64 in a .mjs file, so the setup uploads it like every other runner file.
set -euo pipefail
builtin cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-/opt/android-sdk}"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT
javac -nowarn --release 17 -cp "$SDK/platforms/android-36/android.jar" -d "$OUT/classes" UiReader.java
D8="$(ls -d "$SDK"/build-tools/*/d8 | sort -V | tail -n 1)"
"$D8" --release --min-api 36 --lib "$SDK/platforms/android-36/android.jar" --output "$OUT/ui-reader.jar" "$OUT"/classes/dev/emuly/*.class
{
  echo "// Made by phone/ui-reader/build.sh from UiReader.java. Do not edit."
  echo "export const SOURCE_SHA256 = \"$(sha256sum UiReader.java | cut -d' ' -f1)\";"
  echo "export const UI_READER_JAR = \"$(base64 -w 0 "$OUT/ui-reader.jar")\";"
} > ../runner/ui-reader-jar.mjs
echo "ui-reader.jar: $(stat -c %s "$OUT/ui-reader.jar") bytes"
