#!/usr/bin/env bash
# Idempotent Android emulator setup for a GitHub Codespace.
# Pipe-run from OCI: gh codespace ssh -c <NAME> -- bash -s < oci-vm/android/emu-codespace/setup.sh
# Assumes Ubuntu 24.04 blank-template codespace (user "codespace" with passwordless sudo).
set -euo pipefail
# onCreateCommand (prebuild.sh) and the server's setup can start at the same time on a new
# codespace. Two sdkmanager runs in one SDK folder break it, so one setup waits for the other.
exec 8>/tmp/emuly-setup.lock
flock -w 900 8 || { echo "FATAL: another setup still runs after 900 s"; exit 1; }
source "$(dirname "$0")/progress.sh"
source "$(dirname "$0")/node-path.sh"
source "$(dirname "$0")/env.sh"
ph_begin kvm

# The system image (docs/play-store-plan.md). First ~/.emuly-image, which the Play Store devcontainer's
# onCreateCommand wrote: the codespace's own record wins, so a server that sends a wrong device.env
# (an old server, a bug) never puts a second 4 GB image on the disk. Then device.env from the server,
# then the standard image. Only the two known names count.
IMAGE_STANDARD="system-images;android-36;google_apis;x86_64"     # Android 16, with root
IMAGE_PLAYSTORE="system-images;android-36;google_apis_playstore;x86_64"  # Android 16, Google Play, no root
pick_image() {
  local want=""
  if [ -f "$HOME/.emuly-image" ]; then want=$(head -1 "$HOME/.emuly-image"); fi
  if [ -z "$want" ] && [ -f "$HOME/emuly/device.env" ]; then want=$(sed -n 's/^EMULY_IMAGE=//p' "$HOME/emuly/device.env" | tail -1 | tr -d "'\""); fi
  case "$want" in "$IMAGE_STANDARD"|"$IMAGE_PLAYSTORE") echo "$want" ;; *) echo "$IMAGE_STANDARD" ;; esac
}
IMAGE="$(pick_image)"
IMAGE_DIR="$(printf '%s' "$IMAGE" | tr ';' '/')"
CMD_TOOLS_ZIP="commandlinetools-linux-11076708_latest.zip"
CMD_TOOLS_URL="https://dl.google.com/android/repository/${CMD_TOOLS_ZIP}"

# EMULY_PREBUILD=1 (phone/scripts/prebuild.sh): install the SDK, the image and the AVD only.
# The prebuild machine may have no KVM, and the runner files arrive later from the server.
PREBUILD="${EMULY_PREBUILD:-0}"

# --- 1. KVM access (resets on every stop/start; re-applied here) ---
if [ "$PREBUILD" = 1 ]; then
  echo "KVM: skipped (prebuild)"
elif [ -e /dev/kvm ]; then
  kvm_fix || exit 1
  echo "KVM: accessible"
else
  echo "FATAL: /dev/kvm missing on this codespace; KVM tier required"; exit 1
fi
ph_end

# --- 2. X11/runtime libs the emulator needs (blank template lacks them) ---
PKGS="libx11-6 libx11-xcb1 libxcb1 libxcomposite1 libxcursor1 libxdamage1 libxext6 \
libxfixes3 libxi6 libxrandr2 libxrender1 libxtst6 libxkbcommon0 libnss3 libgl1 \
libegl1 libgbm1 libpulse0 unzip curl bubblewrap util-linux openjdk-21-jre-headless \
ffmpeg fonts-dejavu-core python3 netcat-openbsd zip"
# Ubuntu 24.04 renamed libasound2; the codespace image may be older. The version, not apt-cache,
# picks the name: a fresh image has no package lists yet, so apt-cache knows neither name.
. /etc/os-release
if [ "${VERSION_ID%%.*}" -ge 24 ] 2>/dev/null; then PKGS="$PKGS libasound2t64"; else PKGS="$PKGS libasound2"; fi
ph_begin runtime_libraries
disposition=already_present
if ! dpkg -s $PKGS >/dev/null 2>&1; then
  disposition=installed
  # The image ships a yarn apt source whose key expired; it breaks apt-get update and we do not need it.
  sudo rm -f /etc/apt/sources.list.d/yarn.list
  sudo apt-get update -qq || echo "apt-get update reported errors; installing anyway"
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $PKGS >/dev/null
fi
ph_end succeeded none "$disposition"
echo "X11 libs: installed"

# --- 3. Android SDK cmdline-tools ---
sudo mkdir -p "$SDK_DIR"
sudo chown -R "$(id -u):$(id -g)" "$SDK_DIR"
ph_begin sdk_tools
disposition=already_present
# .emuly-ok is written after the move ends. A move that stopped half way (a full disk, 7 Dec 2026)
# leaves bin/sdkmanager without its lib/ jars, and every later sdkmanager call fails.
# An install from before the marker that has its jars counts as good, so it is not downloaded again.
if [ -x "$SDK_DIR/cmdline-tools/latest/bin/sdkmanager" ] && [ ! -f "$SDK_DIR/cmdline-tools/latest/.emuly-ok" ]   && [ -n "$(ls -A "$SDK_DIR/cmdline-tools/latest/lib/repository" 2>/dev/null)" ]; then
  touch "$SDK_DIR/cmdline-tools/latest/.emuly-ok"
fi
if [ ! -x "$SDK_DIR/cmdline-tools/latest/bin/sdkmanager" ] || [ ! -f "$SDK_DIR/cmdline-tools/latest/.emuly-ok" ]; then
  disposition=installed
  curl -fsSL "$CMD_TOOLS_URL" -o /tmp/tools.zip
  # conductor: sha256 of commandlinetools-linux-11076708_latest.zip; its sha1 matches Google's repository2-3.xml.
  echo "2d2d50857e4eb553af5a6dc3ad507a17adf43d115264b1afc116f95c92e5e258  /tmp/tools.zip" | sha256sum -c -
  rm -rf /tmp/tools && unzip -qq /tmp/tools.zip -d /tmp/tools
  rm -rf "$SDK_DIR/cmdline-tools" /tmp/tools.zip
  mkdir -p "$SDK_DIR/cmdline-tools/latest"
  mv /tmp/tools/cmdline-tools/* "$SDK_DIR/cmdline-tools/latest/"
  touch "$SDK_DIR/cmdline-tools/latest/.emuly-ok"
fi
ph_end succeeded none "$disposition"
export ANDROID_HOME="$SDK_DIR"
export PATH="$SDK_DIR/cmdline-tools/latest/bin:$SDK_DIR/platform-tools:$SDK_DIR/emulator:$PATH"

# --- 4. Licenses + minimal packages for a headless emulator ---
# Each sdkmanager call starts a JVM (2-7 s on a wake, more while the emulator boots).
# A stamp records the last good install; skip the calls while it still matches.
SDK_STAMP="$SDK_DIR/.emuly-sdk-ok"
SDK_WANT="$IMAGE|platform-tools|emulator|build-tools;36.0.0"
ph_begin sdk_packages
if [ "$(cat "$SDK_STAMP" 2>/dev/null)" = "$SDK_WANT" ] && [ -x "$SDK_DIR/emulator/emulator" ] \
  && [ -x "$SDK_DIR/platform-tools/adb" ] && [ -d "$SDK_DIR/$IMAGE_DIR" ]; then
  ph_end succeeded none already_present
else
  yes | sdkmanager --licenses >/dev/null 2>&1 || true
  # Keep dependency resolution together until isolated comparison verifies splitting is equivalent.
  sdkmanager --install "platform-tools" "emulator" "build-tools;36.0.0" "$IMAGE" > /dev/null 2>&1 \
    || sdkmanager "platform-tools" "emulator" "build-tools;36.0.0" "$IMAGE" > /dev/null
  printf '%s' "$SDK_WANT" > "$SDK_STAMP"
  ph_end succeeded none installed
fi
echo "SDK: $IMAGE at $SDK_DIR"

# --- 4b. Android CLI: removed in the conductor fork (curl | bash of a `latest` script; boot.sh does not use it) ---
# Pin SDK + opt out of usage metrics
printf -- '--sdk=%s\n--no-metrics\n' "$SDK_DIR" > "$HOME/.androidrc"

# --- 5. AVD (skip if it already exists) ---
ph_begin avd
disposition=already_present
# A config.ini check avoids a 2 s avdmanager JVM start on every wake.
if [ ! -f "$HOME/.android/avd/${AVD_NAME}.avd/config.ini" ] && ! avdmanager list avd 2>/dev/null | grep -q "Path:.*${AVD_NAME}.avd"; then
  disposition=installed
  echo no | avdmanager create avd -n "$AVD_NAME" -k "$IMAGE"
  echo "AVD: created $AVD_NAME ($IMAGE)"
else
  echo "AVD: $AVD_NAME exists, left untouched (state preserved)"
fi
# The Play Store app shows only when config.ini says so. avdmanager may leave it out.
if [ "$IMAGE" = "$IMAGE_PLAYSTORE" ] && [ -f "$HOME/.android/avd/${AVD_NAME}.avd/config.ini" ]; then
  set_cfg "$HOME/.android/avd/${AVD_NAME}.avd/config.ini" PlayStore.enabled true
fi
ph_end succeeded none "$disposition"

if [ "$PREBUILD" = 1 ]; then echo "PREBUILD OK: SDK, image and AVD are ready."; exit 0; fi
# Release the lock before later steps: a daemon they start would inherit fd 8 and hold it.
exec 8>&-

echo
echo "SETUP OK. Serial hint: emulator-5554 (boot.sh uses -port 5554)."
echo "Next: boot  ->  bash boot.sh"

# scrcpy wire protocol is versioned with this exact server binary.
SCRCPY_SHA=764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536
SCRCPY_FILE="$(dirname "$0")/../runner/scrcpy-server.jar"
ph_begin scrcpy
disposition=already_present
if ! echo "$SCRCPY_SHA  $SCRCPY_FILE" | sha256sum -c - >/dev/null 2>&1; then
  disposition=installed
  curl -fsSL https://github.com/Genymobile/scrcpy/releases/download/v5.0.1/scrcpy-server-v5.0.1 -o "$SCRCPY_FILE.tmp"
  echo "$SCRCPY_SHA  $SCRCPY_FILE.tmp" | sha256sum -c - || { rm -f "$SCRCPY_FILE.tmp"; exit 1; }
  mv "$SCRCPY_FILE.tmp" "$SCRCPY_FILE"
fi
ph_end succeeded none "$disposition"

# eSpeak NG (GPL-3.0-or-later, docs/third-party-notices.md): the speech engine for TalkBack
# (docs/talkback-plan.md). Google TTS in the image fails on Android 16. The first TalkBack on installs it only when Piper
# is not ready (runner/talkback-route.mjs); boot.sh does not.
# A download or checksum failure skips TalkBack speech only; the phone still works.
ESPEAK_SHA=0a7822fec54d7f7ae759ffedc9afeaa77f809587b171fb2101998787821ec790
ESPEAK_FILE="$(dirname "$0")/../runner/espeak-ng.apk"
ph_begin espeak
disposition=already_present
if ! echo "$ESPEAK_SHA  $ESPEAK_FILE" | sha256sum -c - >/dev/null 2>&1; then
  disposition=installed
  if curl -fsSL https://f-droid.org/repo/com.reecedunn.espeak_22.apk -o "$ESPEAK_FILE.tmp"     && echo "$ESPEAK_SHA  $ESPEAK_FILE.tmp" | sha256sum -c - >/dev/null 2>&1; then
    mv "$ESPEAK_FILE.tmp" "$ESPEAK_FILE"
  else
    rm -f "$ESPEAK_FILE.tmp"; disposition=skipped
    echo "talkback: eSpeak NG download failed or its SHA-256 did not match; TalkBack will be silent"
  fi
fi
ph_end succeeded none "$disposition"

# Piper voice (sherpa-onnx 1.12.22, Apache-2.0; LJSpeech medium voice, public domain): the
# default TalkBack voice, more natural than eSpeak. 84 MB, so it is kept in the repo folder on
# /workspaces (a stop clears /tmp). On a failure, TalkBack keeps eSpeak.
PIPER_SHA=c294f065d946003af69236bb5b137f9083b0751efb62175cf9f92be974119418
PIPER_FILE="$(dirname "$0")/../runner/piper-tts.apk"
ph_begin piper
disposition=already_present
if ! echo "$PIPER_SHA  $PIPER_FILE" | sha256sum -c - >/dev/null 2>&1; then
  disposition=installed
  if curl -fsSL https://huggingface.co/csukuangfj/sherpa-onnx-apk/resolve/main/tts-engine-new/1.12.22/sherpa-onnx-1.12.22-x86_64-en-tts-engine-vits-piper-en_US-ljspeech-medium.apk -o "$PIPER_FILE.tmp" \
    && echo "$PIPER_SHA  $PIPER_FILE.tmp" | sha256sum -c - >/dev/null 2>&1; then
    mv "$PIPER_FILE.tmp" "$PIPER_FILE"
  else
    rm -f "$PIPER_FILE.tmp"; disposition=skipped
    echo "talkback: Piper download failed or its SHA-256 did not match; TalkBack keeps eSpeak"
  fi
fi
ph_end succeeded none "$disposition"

# --- 6. agent-device CLI, pinned so the laptop CLI, the Codespace proxy and the API agree ---
ph_begin agent_device
disposition=already_present
INSTALLED_AGENT_DEVICE="$(agent-device --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)"
if [ -z "${AGENT_DEVICE_VERSION:-}" ]; then
  echo "agent-device: AGENT_DEVICE_VERSION is unset, skipping"
elif ! [[ "$AGENT_DEVICE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "agent-device: AGENT_DEVICE_VERSION is not a release version, skipping"
elif ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 12) ? 0 : 1)' 2>/dev/null; then
  echo "WARNING: agent-device $AGENT_DEVICE_VERSION needs Node >= 22.12, skipping"
elif [ "$INSTALLED_AGENT_DEVICE" = "$AGENT_DEVICE_VERSION" ]; then
  echo "agent-device: $AGENT_DEVICE_VERSION already installed"
else
  disposition=installed
  # A failed CLI install must not fail Android setup; the runner works without it.
  if npm install -g "agent-device@$AGENT_DEVICE_VERSION" >/tmp/agent-device-install.log 2>&1; then
    echo "agent-device: installed $AGENT_DEVICE_VERSION"
  else
    disposition=unknown
    echo "WARNING: agent-device install failed; see /tmp/agent-device-install.log"
  fi
fi
ph_end succeeded none "$disposition"
