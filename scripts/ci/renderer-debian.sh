#!/usr/bin/env bash
set -euo pipefail

# Use the same isolated Debian namespace environment as the installed matrix.
mkdir -p test-results/{debian-package,ui}
bash scripts/ci/start-debian-ui.sh
trap 'docker stop microthings-ui' EXIT
docker exec microthings-ui bash scripts/ci/linux-deps.sh runtime
docker exec microthings-ui apt-get install -y --no-install-recommends \
  libgtk-3-0t64 libnss3 libnspr4 libatk-bridge2.0-0t64 libdrm2 libgbm1 \
  libasound2t64 libcups2t64 libxss1 libxkbcommon0 libx11-xcb1 libxtst6
docker exec microthings-ui useradd --create-home --shell /bin/bash ci-test
docker exec microthings-ui chown ci-test:ci-test /work/test-results/ui
docker cp node_modules/electron/dist microthings-ui:/opt/electron
docker cp dist microthings-ui:/work/dist
docker cp electron microthings-ui:/work/electron
docker exec microthings-ui runuser -u ci-test -- dbus-run-session -- \
  xvfb-run -a -s '-screen 0 1920x1080x24' /opt/electron/electron tests/ui-matrix.mjs
