#!/usr/bin/env bash
set -euo pipefail
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
curl --fail --location --proto '=https' --tlsv1.2 \
  https://github.com/PowerShell/PowerShell/releases/download/v7.7.0/powershell-7.7.0-linux-x64.tar.gz -o "$archive"
echo "c89d9c682d2c403dfe726f3df948e359675235a5bd6fab535776de69729ca0cb  $archive" | sha256sum --check
mkdir -p /opt/microthings-pwsh
tar -xzf "$archive" -C /opt/microthings-pwsh
chmod +x /opt/microthings-pwsh/pwsh
ln -s /opt/microthings-pwsh/pwsh /usr/local/bin/pwsh
