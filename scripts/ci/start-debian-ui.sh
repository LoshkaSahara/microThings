#!/usr/bin/env bash
set -euo pipefail

# Only the disposable browser test container needs nested namespaces.
# Follow https://playwright.dev/docs/docker using Moby seccomp v0.3.0.
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl --fail --silent --show-error --proto '=https' --retry 3 \
  https://raw.githubusercontent.com/moby/profiles/4b8214fc4971e06172938a1f1554ccff6647ee80/seccomp/default.json \
  -o "$tmp/default.json"
echo "6416b47770785a41ac59073cdc77d9fe98517df2799dc83ef207e622de3053f6  $tmp/default.json" | sha256sum --check
jq -e 'select(.defaultAction == "SCMP_ACT_ERRNO") |
  .syscalls += [{"names":["clone","setns","unshare"],"action":"SCMP_ACT_ALLOW"}]' \
  "$tmp/default.json" > "$tmp/ui.json"

# Keep inputs read-only and the runner checkout and credentials out of the guest.
docker run --detach --rm --init --name microthings-ui --shm-size=1g \
  --security-opt "seccomp=$tmp/ui.json" --workdir /work \
  --env MICRO_DEVICE_SCALE \
  --volume "$PWD/scripts/ci:/work/scripts/ci:ro" \
  --volume "$PWD/tests:/work/tests:ro" \
  --volume "$PWD/src-tauri/Cargo.toml:/work/src-tauri/Cargo.toml:ro" \
  --volume "$PWD/test-results:/work/test-results" \
  --volume "$PWD/test-results/debian-package:/work/test-results/debian-package:ro" \
  debian:13-slim sleep infinity
