import fs from 'node:fs';

// Tauri's JS API and Rust crate must share major/minor; patches may differ.
// https://v2.tauri.app/develop/updating-dependencies/
export function assertTauriVersions(npmLock, cargoLock) {
  const api = npmLock?.packages?.['node_modules/@tauri-apps/api']?.version;
  const tauriPackage = cargoLock.split(/^\[\[package\]\]\r?$/m)
    .find(block => /^name = "tauri"\r?$/m.test(block));
  const rust = tauriPackage?.match(/^version = "([^"]+)"\r?$/m)?.[1];
  const release = /^(\d+)\.(\d+)\.\d+$/;
  const apiParts = typeof api === 'string' && api.match(release);
  const rustParts = typeof rust === 'string' && rust.match(release);
  if (!apiParts || !rustParts) throw new Error('Missing or invalid resolved Tauri version in package-lock.json or src-tauri/Cargo.lock');
  if (apiParts[1] !== rustParts[1] || apiParts[2] !== rustParts[2]) {
    throw new Error(`@tauri-apps/api ${api} and Rust tauri ${rust} must share major/minor; align their lockfiles before building.`);
  }
}

export function checkProjectTauriVersions() {
  const npmLock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const cargoLock = fs.readFileSync(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8');
  assertTauriVersions(npmLock, cargoLock);
}
