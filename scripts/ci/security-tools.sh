#!/usr/bin/env bash
set -euo pipefail
tools=$(mktemp -d)
trap 'rm -rf "$tools"' EXIT
curl --fail --location --proto '=https' --tlsv1.2 \
  https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz -o "$tools/gitleaks.tgz"
echo "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  $tools/gitleaks.tgz" | sha256sum --check
tar -xzf "$tools/gitleaks.tgz" -C "$tools" gitleaks
"$tools/gitleaks" git --redact --log-opts='--all' .
"$tools/gitleaks" dir --redact .
node scripts/check-publication.mjs .
curl --fail --location --proto '=https' --tlsv1.2 \
  https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz -o "$tools/actionlint.tgz"
echo "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8  $tools/actionlint.tgz" | sha256sum --check
tar -xzf "$tools/actionlint.tgz" -C "$tools" actionlint
"$tools/actionlint" -color .github/workflows/ci.yml .github/workflows/build-packages.yml
