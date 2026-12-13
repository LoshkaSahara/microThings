import fs from 'node:fs';
import assert from 'node:assert/strict';

export function checkRuntime(read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8')) {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const cargo = read('src-tauri/Cargo.lock');
  const pin = pkg.devDependencies.electron;
  assert.match(pin, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.packages['node_modules/electron'].version, pin);
  assert.ok(!Object.keys(lock.packages).some(key => key.includes('@tauri-apps/')));
  assert.doesNotMatch(cargo, /^name = "(?:tauri(?:-.*)?|wry|webkit2gtk.*|webview2-com.*)"\r?$/m);
  assert.equal(read('src-tauri/Cargo.toml').match(/^version = "([^"]+)"/m)[1], pkg.version);
}
