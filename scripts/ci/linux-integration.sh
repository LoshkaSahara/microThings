#!/usr/bin/env bash
set -euo pipefail
if [ "${1-}" != --session ]; then
  binary=$(realpath "${1:?application binary}")
  workspace=$(pwd)
  mkdir -p test-results
  test "$(id -u)" = 0
  useradd --create-home --shell /bin/bash ci-test
  chown ci-test:ci-test test-results
  # Never disable the WebKit sandbox to run the application as root.
  runuser -u ci-test -- env MICROTHINGS_CI_BINARY="$binary" MICROTHINGS_CI_WORKSPACE="$workspace" \
    GDK_BACKEND=x11 GDK_DPI_SCALE="${GDK_DPI_SCALE:-1}" \
    dbus-run-session -- xvfb-run -a -s '-screen 0 3200x2200x24 +extension Composite' \
    bash scripts/ci/linux-integration.sh --session
  exit
fi
test "$(id -u)" != 0
profile=$(mktemp -d)
export XDG_CONFIG_HOME="$profile/config" XDG_DATA_HOME="$profile/data" XDG_CACHE_HOME="$profile/cache" XDG_RUNTIME_DIR="$profile/runtime"
mkdir -p "$XDG_CONFIG_HOME/com.utilityhub.desktop" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
cat > "$XDG_CONFIG_HOME/com.utilityhub.desktop/settings.json" <<'JSON'
{"providers":[{"id":"synthetic-ci","name":"Synthetic CI","type":"openai","baseUrl":"https://example.invalid","models":[]}],"quickChat":{"captureSelection":false,"enterToSend":false},"microMeet":{"providers":[],"keepRecordings":true},"showTray":false}
JSON
export TAURI_WEBVIEW_AUTOMATION=true
driver_pid=''
audio_pid=''
wm_pid=''
compositor_pid=''
cleanup() {
  if [ -n "$driver_pid" ]; then kill "$driver_pid" 2>/dev/null || true; wait "$driver_pid" 2>/dev/null || true; fi
  if [ -n "$audio_pid" ]; then kill "$audio_pid" 2>/dev/null || true; wait "$audio_pid" 2>/dev/null || true; fi
  if [ -n "$compositor_pid" ]; then kill "$compositor_pid" 2>/dev/null || true; wait "$compositor_pid" 2>/dev/null || true; fi
  if [ -n "$wm_pid" ]; then kill "$wm_pid" 2>/dev/null || true; wait "$wm_pid" 2>/dev/null || true; fi
  pulseaudio --kill 2>/dev/null || true
  rm -rf "$profile"
}
trap cleanup EXIT
{
  cat /etc/os-release
  printf 'GDK_BACKEND=%s GDK_DPI_SCALE=%s\n' "$GDK_BACKEND" "$GDK_DPI_SCALE"
  dpkg-query -W libwebkit2gtk-4.1-0 webkit2gtk-driver openbox xcompmgr fonts-dejavu-core
  xdpyinfo
} > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-environment.log" 2>&1
openbox > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-window-manager.log" 2>&1 &
wm_pid=$!
xcompmgr -a > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-compositor.log" 2>&1 &
compositor_pid=$!
# Wait for the window manager/compositor to claim their X selections.
python3 - <<'PY'
import subprocess
import time
deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    value = subprocess.check_output(['xprop', '-root', '_NET_SUPPORTING_WM_CHECK'], text=True)
    if 'window id #' in value:
        break
    time.sleep(.1)
else:
    raise SystemExit('Openbox did not start')
PY
kill -0 "$wm_pid" "$compositor_pid"
# A known desktop color makes opaque black corners observable in screenshots.
xsetroot -solid '#89b4fa'
pulseaudio --start --exit-idle-time=-1
pactl load-module module-null-sink sink_name=ci-synthetic rate=16000 channels=1
pactl set-default-sink ci-synthetic
pactl set-default-source ci-synthetic.monitor
# Deterministic silence from a virtual sink: no host microphone or API access.
pacat --playback --raw --rate=16000 --channels=1 --format=s16le < /dev/zero &
audio_pid=$!
tauri-driver --native-driver /usr/bin/WebKitWebDriver > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-driver.log" 2>&1 &
driver_pid=$!
python3 tests/linux-integration.py "$MICROTHINGS_CI_BINARY"
