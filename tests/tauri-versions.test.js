import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { assertTauriVersions } from '../scripts/check-tauri-versions.mjs';

const npmLock = version => ({ packages: { 'node_modules/@tauri-apps/api': { version } } });
const cargoLock = version => `version = 4\n\n[[package]]\nname = "tauri-build"\nversion = "2.8.0"\n\n[[package]]\nname = "tauri"\nversion = "${version}"\n`;

test('Tauri API and Rust may differ in patch but must share major and minor', () => {
  assert.doesNotThrow(() => assertTauriVersions(npmLock('2.13.0'), cargoLock('2.13.2')));
  for (const [api, rust] of [['2.12.4', '2.13.0'], ['3.13.0', '2.13.0']]) {
    assert.throws(() => assertTauriVersions(npmLock(api), cargoLock(rust)), /@tauri-apps\/api.*tauri.*major\/minor/);
  }
});

test('missing or malformed resolved Tauri versions fail rather than bypassing validation', () => {
  assert.throws(() => assertTauriVersions({}, cargoLock('2.13.0')), /Missing or invalid/);
  assert.throws(() => assertTauriVersions(npmLock('2.13.0'), ''), /Missing or invalid/);
  assert.throws(() => assertTauriVersions(npmLock('latest'), cargoLock('2.13.0')), /Missing or invalid/);
  assert.throws(() => assertTauriVersions(npmLock('2.13.0'), cargoLock('unknown')), /Missing or invalid/);
});

test('shipped lockfiles resolve a compatible Tauri pair', () => {
  const npm = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const cargo = fs.readFileSync(new URL('../src-tauri/Cargo.lock', import.meta.url), 'utf8');
  assert.doesNotThrow(() => assertTauriVersions(npm, cargo));
});
