import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { packageName, readVersion, stagePortable, collectPackage, checksumPackage, cleanNativeOutputs } from '../scripts/ci/package-artifacts.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'microthings-package-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, value = 'synthetic') => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), value);
  };
  put('package.json', JSON.stringify({ version: '0.5.2' }));
  put('src-tauri/tauri.conf.json', JSON.stringify({ version: '0.5.2' }));
  put('src-tauri/Cargo.toml', '[package]\nname="microthings"\nversion="0.5.2"\n');
  return { root, put };
}
function pe(machine = 0x8664) {
  const data = Buffer.alloc(512);
  data.write('MZ'); data.writeUInt32LE(128, 60); data.write('PE\0\0', 128); data.writeUInt16LE(machine, 132);
  return data;
}
function portable(t) {
  const f = fixture(t);
  f.put('src-tauri/target/x86_64-pc-windows-msvc/release/microthings.exe', pe());
  for (const file of ['ffmpeg.exe', 'COPYING.GPLv3', 'FFmpeg-LICENSES.md', 'FFmpeg-BUILD-INFO.md']) f.put(`src-tauri/bin/${file}`, file.endsWith('.exe') ? pe() : 'license');
  f.put('src-tauri/webview2-runtime/msedgewebview2.exe', pe());
  f.put('src-tauri/webview2-runtime/icudtl.dat');
  f.put('LICENSE'); f.put('THIRD-PARTY-NOTICES.md'); f.put('THIRD-PARTY-LICENSES.txt');
  f.put('assets/icons/ATTRIBUTION.txt', 'synthetic attribution');
  f.put('assets/icons/PROVENANCE.md', 'synthetic provenance');
  f.put('src-tauri/bin/private-cache.txt', 'must not copy');
  f.put('data/settings.json', 'must not copy');
  return f;
}
test('manifest versions must agree and filenames are safe and architecture-specific', t => {
  const f = fixture(t);
  assert.equal(readVersion(f.root), '0.5.2');
  assert.equal(packageName('windows', '0.5.2'), 'microThings-0.5.2-windows-x64-portable.zip');
  assert.equal(packageName('linux', '0.5.2'), 'microThings-0.5.2-linux-amd64.deb');
  assert.equal(packageName('macos', '0.5.2'), 'microThings-0.5.2-macos-universal.dmg');
  assert.throws(() => packageName('all', '0.5.2'));
  assert.throws(() => packageName('windows', '../private'));
  f.put('package.json', '{"version":"0.5.3"}');
  assert.throws(() => readVersion(f.root), /version/i);
});
test('portable stage contains only required app/runtime/notices and no existing data', t => {
  const f = portable(t);
  const stage = stagePortable(f.root);
  assert.ok(fs.existsSync(path.join(stage, 'portable.flag')));
  assert.ok(fs.existsSync(path.join(stage, 'bin/ffmpeg.exe')));
  assert.ok(fs.existsSync(path.join(stage, 'webview2-runtime/msedgewebview2.exe')));
  assert.equal(fs.existsSync(path.join(stage, 'bin/private-cache.txt')), false);
  assert.equal(fs.existsSync(path.join(stage, 'data')), false);
  assert.equal(fs.readFileSync(path.join(stage, 'THIRD-PARTY-LICENSES.txt'), 'utf8'), 'synthetic');
  assert.equal(fs.readFileSync(path.join(stage, 'licenses/Solar-ATTRIBUTION.txt'), 'utf8'), 'synthetic attribution');
  assert.equal(fs.readFileSync(path.join(stage, 'licenses/ASSET-PROVENANCE.md'), 'utf8'), 'synthetic provenance');
});
test('portable staging rejects missing runtime, wrong architecture and linked resources', t => {
  const f = portable(t);
  fs.unlinkSync(path.join(f.root, 'src-tauri/webview2-runtime/msedgewebview2.exe'));
  assert.throws(() => stagePortable(f.root));
  f.put('src-tauri/webview2-runtime/msedgewebview2.exe', pe(0x14c));
  assert.throws(() => stagePortable(f.root), /x64/);
  f.put('src-tauri/webview2-runtime/msedgewebview2.exe', pe());
  fs.symlinkSync(path.join(f.root, 'LICENSE'), path.join(f.root, 'src-tauri/webview2-runtime/link.txt'));
  assert.throws(() => stagePortable(f.root), /link/i);
});
test('collection requires exactly one package and writes a matching checksum', t => {
  const f = fixture(t);
  const dir = 'src-tauri/target/release/bundle/deb';
  assert.throws(() => collectPackage(f.root, 'linux'));
  f.put(`${dir}/test.deb`, 'synthetic-package');
  const file = collectPackage(f.root, 'linux');
  const sum = checksumPackage(file);
  assert.match(fs.readFileSync(sum, 'utf8'), /^[a-f0-9]{64}  microThings-0\.5\.2-linux-amd64\.deb\n$/);
  f.put(`${dir}/second.deb`);
  assert.throws(() => collectPackage(f.root, 'linux'), /exactly one/);
});
test('native preparation clears stale packages only and leaves strict collection intact', t => {
  const f = fixture(t);
  f.put('package.json', '{"version":"1.0.0"}');
  f.put('src-tauri/tauri.conf.json', '{"version":"1.0.0"}');
  f.put('src-tauri/Cargo.toml', '[package]\nversion="1.0.0"\n');
  const dir = 'src-tauri/target/release/bundle/deb';
  f.put(`${dir}/microThings_0.5.2_amd64.deb`, 'old package');
  f.put(`${dir}/notes.txt`, 'keep');
  cleanNativeOutputs(f.root, 'linux');
  assert.equal(fs.existsSync(path.join(f.root, dir, 'microThings_0.5.2_amd64.deb')), false);
  assert.equal(fs.readFileSync(path.join(f.root, dir, 'notes.txt'), 'utf8'), 'keep');
  assert.throws(() => collectPackage(f.root, 'linux'), /exactly one/);
  f.put(`${dir}/microThings_1.0.0_amd64.deb`, 'new package');
  assert.ok(collectPackage(f.root, 'linux'));
});
test('native cleanup refuses a linked bundle directory', t => {
  const f = fixture(t);
  const bundle = path.join(f.root, 'src-tauri/target/release/bundle');
  fs.mkdirSync(bundle, { recursive: true });
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'microthings-other-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.writeFileSync(path.join(other, 'keep.deb'), 'must remain');
  fs.symlinkSync(other, path.join(bundle, 'deb'), 'junction');
  assert.throws(() => cleanNativeOutputs(f.root, 'linux'), /workspace/);
  assert.equal(fs.readFileSync(path.join(other, 'keep.deb'), 'utf8'), 'must remain');
});

for (const ending of ['\n', '\r\n']) test(`workflow selection supports ${ending === '\n' ? 'LF' : 'CRLF'}`, () => {
  const source = fs.readFileSync(new URL('../.github/workflows/build-packages.yml', import.meta.url), 'utf8').replace(/\r?\n/g, ending);
  const yaml = source.replaceAll('\r\n', '\n');
  assert.match(yaml, /workflow_dispatch:/);
  assert.doesNotMatch(yaml, /^\s+(push|pull_request):/m);
  for (const name of ['windows', 'linux', 'macos']) {
    const block = yaml.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))`, 'm'))?.[1];
    assert.ok(block);
    assert.doesNotMatch(block, /^    (needs|permissions):/m);
  }
  for (const platform of ['windows', 'linux', 'macos']) {
    assert.match(yaml, new RegExp(`inputs.platform == '${platform}'`));
    assert.ok(yaml.includes(`inputs.platform == 'all'`));
  }
  assert.equal((yaml.match(/if-no-files-found: error/g) || []).length, 3);
  const gates = [...yaml.matchAll(/^    if: \$\{\{ (.*?) \}\}/gm)].map(match => match[1]);
  assert.equal(gates.length, 4);
  for (const selection of ['all', 'windows', 'linux', 'macos']) {
    const selected = ['windows', 'linux', 'macos'].filter((_, index) =>
      vm.runInNewContext(gates[index].replaceAll('inputs.publish-release', 'inputs.publishRelease').replaceAll('inputs.reuse-macos-run', 'inputs.reuseMacosRun'),
        { inputs: { platform: selection, publishRelease: false, reuseMacosRun: '' } }));
    assert.deepEqual(selected, selection === 'all' ? ['windows', 'linux', 'macos'] : [selection]);
  }
  const retry = ['windows', 'linux', 'macos'].filter((_, index) =>
    vm.runInNewContext(gates[index].replaceAll('inputs.publish-release', 'inputs.publishRelease').replaceAll('inputs.reuse-macos-run', 'inputs.reuseMacosRun'),
      { inputs: { platform: 'all', publishRelease: true, reuseMacosRun: '123' } }));
  assert.deepEqual(retry, ['windows', 'linux']);
  assert.match(yaml, /publish-release:[\s\S]*?default: false/);
  assert.match(yaml, /needs: \[security, windows, linux, macos\]/);
  assert.match(yaml, /inputs\.publish-release && inputs\.platform == 'all'/);
  assert.equal((yaml.match(/contents: write/g) || []).length, 1);
  assert.doesNotMatch(yaml, /nsis|--bundles msi|workflow run|linux-integration\.sh/);
});

test('release requires a successful security job for its own checkout', () => {
  const yaml = fs.readFileSync(new URL('../.github/workflows/build-packages.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const job = name => yaml.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))`, 'm'))?.[1];
  const security = job('security');
  assert.ok(security, 'same-workflow security job missing');
  assert.match(security, /actions\/checkout@/);
  assert.doesNotMatch(security, /\bref:|run-id:|if:\s*\$\{\{/);
  assert.match(security, /npm audit/);
  assert.match(security, /cargo audit/);
  const release = job('release');
  assert.match(release, /needs: \[security, windows, linux, macos\]/);
  const expression = release.match(/^    if: \$\{\{ (.*?) \}\}/m)[1]
    .replaceAll('inputs.publish-release', 'inputs.publishRelease').replaceAll('inputs.reuse-macos-run', 'inputs.reuseMacosRun');
  for (const status of ['success', 'failure', 'skipped', 'cancelled']) {
    const result = vm.runInNewContext(expression, { cancelled: () => false, inputs: { publishRelease: true, platform: 'all', reuseMacosRun: '' },
      needs: { security: { result: status }, windows: { result: 'success' }, linux: { result: 'success' }, macos: { result: 'success' } } });
    assert.equal(result, status === 'success', status);
  }
});
