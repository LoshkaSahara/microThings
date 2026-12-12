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
    GDK_BACKEND=x11 GDK_DPI_SCALE="${GDK_DPI_SCALE:-1}" MICROTHINGS_CI_DESKTOP_WIDTH=3600 \
    dbus-run-session -- xvfb-run -a -s '-screen 0 3600x2400x24 +extension Composite' \
    bash scripts/ci/linux-integration.sh --session
  exit
fi
test "$(id -u)" != 0
profile=$(mktemp -d)
export XDG_CONFIG_HOME="$profile/config" XDG_DATA_HOME="$profile/data" XDG_CACHE_HOME="$profile/cache" XDG_RUNTIME_DIR="$profile/runtime"
mkdir -p "$XDG_CONFIG_HOME/com.utilityhub.desktop" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
cat > "$XDG_CONFIG_HOME/com.utilityhub.desktop/settings.json" <<'JSON'
{"providers":[{"id":"synthetic-ci","name":"Synthetic CI","type":"openai","baseUrl":"https://example.invalid","models":[]}],"apps":{"microRecord":true},"quickChat":{"captureSelection":false,"enterToSend":false},"microMeet":{"providers":[],"keepRecordings":true},"showTray":false}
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
  gst-inspect-1.0 fakevideosink
  gst-inspect-1.0 wavparse
  xdpyinfo
} > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-environment.log" 2>&1
openbox > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-window-manager.log" 2>&1 &
wm_pid=$!
# Publish a root pixmap before the compositor reads its wallpaper. xsetroot's
# server-only background is replaced by Xcompmgr's gray fallback.
hsetroot -solid '#89b4fa'
# Normal client-side composition preserves alpha; automatic server-side (-a)
# leaves redirected WebKit surfaces black on this synthetic X11 desktop.
xcompmgr -n > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-compositor.log" 2>&1 &
compositor_pid=$!
# Wait for the window manager/compositor to claim their X selections.
python3 - <<'PY'
import subprocess
import time
import ctypes
import ctypes.util
display_api = ctypes.CDLL(ctypes.util.find_library('X11'))
display_api.XOpenDisplay.argtypes = [ctypes.c_char_p]
display_api.XOpenDisplay.restype = ctypes.c_void_p
display_api.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
display_api.XInternAtom.restype = ctypes.c_ulong
display_api.XGetSelectionOwner.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
display_api.XGetSelectionOwner.restype = ctypes.c_ulong
display_api.XCloseDisplay.argtypes = [ctypes.c_void_p]
display = display_api.XOpenDisplay(None)
if not display:
    raise SystemExit('Cannot open synthetic X11 display')
selection = display_api.XInternAtom(display, b'_NET_WM_CM_S0', False)
deadline = time.monotonic() + 10
while time.monotonic() < deadline:
    value = subprocess.check_output(['xprop', '-root', '_NET_SUPPORTING_WM_CHECK'], text=True)
    if 'window id #' in value and display_api.XGetSelectionOwner(display, selection):
        break
    time.sleep(.1)
else:
    raise SystemExit('Openbox or X11 compositor did not claim ownership')
display_api.XCloseDisplay(display)
PY
kill -0 "$wm_pid" "$compositor_pid"
# The known root pixmap makes opaque black corners observable in screenshots.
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
