#!/usr/bin/env bash
set -euo pipefail
. /etc/os-release
test "$ID" = debian
test "$VERSION_ID" = 13
shopt -s nullglob
packages=(test-results/debian-package/*.deb)
test "${#packages[@]}" = 1
package=${packages[0]}
dpkg-deb --info "$package"
test "$(dpkg-deb --field "$package" Package)" = micro-things
expected_version=$(awk -F '"' '/^version = / { print $2; exit }' src-tauri/Cargo.toml)
test -n "$expected_version"
test "$(dpkg-deb --field "$package" Version)" = "$expected_version"
dpkg-deb --contents "$package"
apt-get update
apt-get install -y --no-install-recommends "./$package"
test "$(dpkg-query -W -f='${db:Status-Status}' micro-things)" = installed
for dependency in libpulse0 pulseaudio-utils libglib2.0-bin libgtk-3-0t64 libnss3 libxkbcommon0; do
  dpkg-deb --field "$package" Depends | grep -F "$dependency"
done
test -u /opt/microThings/chrome-sandbox
test -x /opt/microThings/resources/microthings
test -r /opt/microThings/resources/app/electron/main.cjs
test -x /usr/bin/microthings
test -f /usr/share/applications/microThings.desktop
# ldd invokes the loader directly. Give it the real executable so $ORIGIN
# points at Electron's libraries, even when the launcher is a /usr/bin link.
binary=$(realpath -e /usr/bin/microthings)
test "$binary" = /opt/microThings/microthings
ldd "$binary" > test-results/linux-ldd.log
ldd /opt/microThings/resources/microthings >> test-results/linux-ldd.log
if grep -q 'not found' test-results/linux-ldd.log; then cat test-results/linux-ldd.log; exit 1; fi
if ! grep -F 'libffmpeg.so => /opt/microThings/libffmpeg.so ' test-results/linux-ldd.log; then
  cat test-results/linux-ldd.log
  echo 'Electron did not resolve its bundled libffmpeg.so' >&2
  exit 1
fi
# The clean installation must resolve runtime dependencies through the package,
# before any GUI test infrastructure or development libraries are installed.
dpkg-query -W > test-results/linux-installed-packages.log
