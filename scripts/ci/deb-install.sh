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
test "$(dpkg-query -W -f='${db:Status-Status}' gstreamer1.0-plugins-bad)" = installed
test -x /usr/bin/microthings
test -f /usr/share/applications/microThings.desktop
ldd /usr/bin/microthings > test-results/linux-ldd.log
if grep -q 'not found' test-results/linux-ldd.log; then cat test-results/linux-ldd.log; exit 1; fi
# The clean installation must resolve runtime dependencies through the package,
# before any GUI test infrastructure or development libraries are installed.
dpkg-query -W > test-results/linux-installed-packages.log
