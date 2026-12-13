import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { checkRuntime } from '../scripts/check-runtime.mjs';

test('desktop runtime is pinned and native dependencies exclude system webviews', () => {
  checkRuntime();
  for (const [file, invalid] of [
    ['src-tauri/Cargo.lock', 'name = "wry"'],
    ['src-tauri/Cargo.lock', 'name = "tauri-runtime"'],
    ['package-lock.json', '{"packages":{"node_modules/electron":{"version":"1.0.0"}}}'],
  ]) assert.throws(() => checkRuntime(name => name === file ? invalid :
    fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8')));
});
