#!/usr/bin/env bash
set -euo pipefail
if [ "${1-}" != --session ]; then
  binary=$(realpath "${1:?application binary}")
  workspace=$(pwd)
  mkdir -p test-results
  test "$(id -u)" = 0
  id -u ci-test >/dev/null 2>&1 || useradd --create-home --shell /bin/bash ci-test
  chown ci-test:ci-test test-results
  # The application always runs under an unprivileged user with its sandbox.
  mode=${2:-x11}
  desktop=()
  if [ "$mode" = x11 ]; then
    desktop=(xvfb-run -a -s '-screen 0 3600x2400x24 +extension Composite')
  else
    test "$mode" = wayland
  fi
  runuser -u ci-test -- env MICROTHINGS_CI_BINARY="$binary" MICROTHINGS_CI_WORKSPACE="$workspace" \
    MICRO_DEVICE_SCALE="${MICRO_DEVICE_SCALE:-1}" MICROTHINGS_CI_DESKTOP_WIDTH=3600 XDG_SESSION_TYPE="$mode" \
    dbus-run-session -- "${desktop[@]}" bash scripts/ci/linux-integration.sh --session
  exit
fi
test "$(id -u)" != 0
profile=$(mktemp -d)
export XDG_CONFIG_HOME="$profile/config" XDG_DATA_HOME="$profile/data" XDG_CACHE_HOME="$profile/cache" XDG_RUNTIME_DIR="$profile/runtime"
mkdir -p "$XDG_CONFIG_HOME/com.utilityhub.desktop" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
cat > "$XDG_CONFIG_HOME/com.utilityhub.desktop/settings.json" <<'JSON'
{"providers":[{"id":"synthetic-ci","name":"Synthetic CI","type":"openai","baseUrl":"https://example.invalid","models":[{"id":"synthetic-no-key","enabled":true}]}],"apps":{"microRecord":true,"microSnap":true},"shortcuts":{"microSnap":"ctrl+alt+shift+f9"},"quickChat":{"captureSelection":false,"enterToSend":false,"defaultModel":"synthetic-ci::synthetic-no-key"},"microMeet":{"providers":[],"keepRecordings":true},"showTray":false}
JSON
driver_pid=''
screenshot_pid=''
audio_pid=''
wm_pid=''
compositor_pid=''
cleanup() {
  if [ -n "$screenshot_pid" ]; then kill "$screenshot_pid" 2>/dev/null || true; wait "$screenshot_pid" 2>/dev/null || true; fi
  if [ -n "$driver_pid" ]; then kill "$driver_pid" 2>/dev/null || true; wait "$driver_pid" 2>/dev/null || true; fi
  if [ -n "$audio_pid" ]; then kill "$audio_pid" 2>/dev/null || true; wait "$audio_pid" 2>/dev/null || true; fi
  if [ -n "$compositor_pid" ]; then kill "$compositor_pid" 2>/dev/null || true; wait "$compositor_pid" 2>/dev/null || true; fi
  if [ -n "$wm_pid" ]; then kill "$wm_pid" 2>/dev/null || true; wait "$wm_pid" 2>/dev/null || true; fi
  pulseaudio --kill 2>/dev/null || true
  # Desktop services can still write XDG files briefly after shutdown.
  # Keep the original test status on success and fail on persistent errors.
  local delay
  for delay in 0.1 0.3 0.6; do
    if rm -rf -- "$profile"; then return 0; fi
    sleep "$delay"
  done
  rm -rf -- "$profile"
}
trap cleanup EXIT
run_integration() {
  local port=$1 log=$2 status
  chromedriver --port="$port" --enable-chrome-logs > "$log" 2>&1 &
  driver_pid=$!
  python3 tests/linux-integration.py "$MICROTHINGS_CI_BINARY" || {
    status=$?
    tail -n 50 "$log" >&2
    if [ "$XDG_SESSION_TYPE" = x11 ]; then
      tail -n 20 test-results/linux-gnome-fixture.log >&2
    fi
    return "$status"
  }
}
if [ "$XDG_SESSION_TYPE" = wayland ]; then
  unset DISPLAY
  export WAYLAND_DISPLAY=wayland-ci GDK_BACKEND=wayland
  weston --backend=headless-backend.so --socket="$WAYLAND_DISPLAY" --idle-time=0 \
    --width=1920 --height=1080 > test-results/linux-weston.log 2>&1 &
  compositor_pid=$!
  for _ in {1..100}; do
    if [ -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]; then break; fi
    kill -0 "$compositor_pid"
    sleep 0.1
  done
  test -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY"
  run_integration 4445 test-results/linux-wayland-driver.log
  exit
fi
export GDK_BACKEND=x11
{
  cat /etc/os-release
  printf 'GDK_BACKEND=%s MICRO_DEVICE_SCALE=%s\n' "$GDK_BACKEND" "$MICRO_DEVICE_SCALE"
  dpkg-query -W libgtk-3-0t64 openbox xcompmgr fonts-dejavu-core
  chromedriver --version
  xdpyinfo
} > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-environment.log" 2>&1
openbox > "$MICROTHINGS_CI_WORKSPACE/test-results/linux-window-manager.log" 2>&1 &
wm_pid=$!
# Publish a root pixmap before the compositor reads its wallpaper. xsetroot's
# server-only background is replaced by Xcompmgr's gray fallback.
hsetroot -solid '#89b4fa'
# Normal client-side composition preserves alpha; automatic server-side (-a)
# leaves redirected application surfaces black on this synthetic X11 desktop.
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
python3 tests/gnome-screenshot-fixture.py > test-results/linux-gnome-fixture.log 2>&1 &
screenshot_pid=$!
# Synchronize with ownership of the name on this private D-Bus session.
for _ in {1..100}; do
  kill -0 "$screenshot_pid"
  if gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus \
      --method org.freedesktop.DBus.NameHasOwner org.gnome.Shell | grep -Fxq '(true,)'; then break; fi
  sleep 0.1
done
gdbus introspect --session --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot > /dev/null
run_integration 4444 "$MICROTHINGS_CI_WORKSPACE/test-results/linux-driver.log"
