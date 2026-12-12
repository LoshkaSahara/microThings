#!/usr/bin/env bash
set -euo pipefail
mode=${1:?build or runtime}
export DEBIAN_FRONTEND=noninteractive
. /etc/os-release
printf 'Linux CI: %s (%s)\n' "$PRETTY_NAME" "$VERSION_ID"
if [ "$ID" = debian ]; then test "$VERSION_ID" = 13; fi
apt-get update
if [ "$mode" = build ]; then
  apt-get install -y --no-install-recommends build-essential pkg-config curl git ca-certificates \
    libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf \
    libssl-dev libxdo-dev libxkbcommon-dev libdbus-1-dev libpulse-dev libicu-dev
elif [ "$mode" != runtime ]; then
  echo 'Unknown dependency mode' >&2
  exit 1
fi
apt-get install -y --no-install-recommends python3 dbus-x11 xvfb xauth xdotool xclip \
  pulseaudio pulseaudio-utils webkit2gtk-driver fonts-dejavu-core file \
  openbox xcompmgr hsetroot scrot python3-pil x11-utils x11-xserver-utils \
  gstreamer1.0-plugins-bad gstreamer1.0-tools
