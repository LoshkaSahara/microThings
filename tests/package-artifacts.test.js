import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packageName, readVersion, stagePortable, collectPackage, checksumPackage, cleanNativeOutputs } from '../scripts/ci/package-artifacts.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'microthings-package-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, value = 'synthetic') => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), value);
  };
  put('package.json', JSON.stringify({ version: '0.5.2', name: 'microthings', main: 'electron/main.cjs', type: 'module' }));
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
  f.put('node_modules/electron/dist/electron.exe', pe());
  f.put('node_modules/electron/dist/icudtl.dat');
  for (const input of ['electron/main.cjs','electron/preload.cjs','dist/index.html','src-tauri/icons/icon.png']) f.put(input);
  f.put('LICENSE'); f.put('THIRD-PARTY-NOTICES.md'); f.put('THIRD-PARTY-LICENSES.txt');
  f.put('assets/icons/ATTRIBUTION.txt', 'synthetic attribution');
  f.put('assets/icons/PROVENANCE.md', 'synthetic provenance');
  f.put('src-tauri/bin/private-cache.txt', 'must not copy');
  f.put('data/settings.json', 'must not copy');
  return f;
}
test('prepare accepts release jobs for the platform set selected in Actions', t => {
  const { root } = fixture(t);
  const script = fileURLToPath(new URL('../scripts/ci/package-artifacts.mjs', import.meta.url));
  const output = path.join(root, 'github-output');
  const prepare = (selection, platform) => spawnSync(process.execPath, [script, 'prepare', platform], {
    cwd: root,
    env: { ...process.env, GITHUB_OUTPUT: output, PUBLISH_RELEASE: 'true', PLATFORM_SELECTION: selection },
    encoding: 'utf8',
  });
  for (const [selection, platform] of [['windows-linux', 'windows'], ['windows-linux', 'linux'], ['all', 'macos']]) {
    const result = prepare(selection, platform);
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(output, 'utf8'), new RegExp(`^name=${packageName(platform, '0.5.2')}$`, 'm'));
  }
  for (const [selection, platform] of [['windows-linux', 'macos'], ['windows', 'windows'], ['unknown', 'linux']]) {
    const result = prepare(selection, platform);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /release platform/i);
  }
});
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
  assert.ok(fs.existsSync(path.join(stage, 'resources/bin/ffmpeg.exe')));
  for (const output of ['microThings.exe','icudtl.dat','resources/microthings.exe','resources/app/electron/main.cjs','resources/app/dist/index.html']) {
    assert.ok(fs.existsSync(path.join(stage, output)), output);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(stage, 'resources/app/package.json'))).main, 'electron/main.cjs');
  assert.equal(fs.existsSync(path.join(stage, 'resources/bin/private-cache.txt')), false);
  assert.equal(fs.existsSync(path.join(stage, 'data')), false);
  assert.equal(fs.readFileSync(path.join(stage, 'resources/licenses/THIRD-PARTY-LICENSES.txt'), 'utf8'), 'synthetic');
  assert.equal(fs.readFileSync(path.join(stage, 'resources/licenses/ATTRIBUTION.txt'), 'utf8'), 'synthetic attribution');
  assert.equal(fs.readFileSync(path.join(stage, 'resources/licenses/PROVENANCE.md'), 'utf8'), 'synthetic provenance');
});
test('portable staging rejects missing runtime, wrong architecture and linked resources', t => {
  const f = portable(t);
  fs.unlinkSync(path.join(f.root, 'node_modules/electron/dist/electron.exe'));
  assert.throws(() => stagePortable(f.root));
  f.put('node_modules/electron/dist/electron.exe', pe(0x14c));
  assert.throws(() => stagePortable(f.root), /x64/);
  f.put('node_modules/electron/dist/electron.exe', pe());
  fs.symlinkSync(path.join(f.root, 'src-tauri/bin'), path.join(f.root, 'node_modules/electron/dist/link'), 'junction');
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
  for (const selection of ['all', 'windows-linux', 'windows', 'linux', 'macos']) {
    const selected = ['windows', 'linux', 'macos'].filter((_, index) =>
      vm.runInNewContext(gates[index].replaceAll('inputs.publish-release', 'inputs.publishRelease').replaceAll('inputs.reuse-macos-run', 'inputs.reuseMacosRun'),
        { inputs: { platform: selection, publishRelease: false, reuseMacosRun: '' } }));
    const expected = selection === 'all' ? ['windows', 'linux', 'macos'] :
      selection === 'windows-linux' ? ['windows', 'linux'] : [selection];
    assert.deepEqual(selected, expected);
  }
  const retry = ['windows', 'linux', 'macos'].filter((_, index) =>
    vm.runInNewContext(gates[index].replaceAll('inputs.publish-release', 'inputs.publishRelease').replaceAll('inputs.reuse-macos-run', 'inputs.reuseMacosRun'),
      { inputs: { platform: 'all', publishRelease: true, reuseMacosRun: '123' } }));
  assert.deepEqual(retry, ['windows', 'linux']);
  assert.match(yaml, /publish-release:[\s\S]*?default: false/);
  assert.match(yaml, /needs: \[security, windows, linux, macos\]/);
  assert.equal((yaml.match(/contents: write/g) || []).length, 1);
  assert.doesNotMatch(yaml, /nsis|--bundles msi|workflow run|linux-integration\.sh/);
});

test('only explicit macOS packaging uses and audits the universal merger dependencies', () => {
  const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const root = JSON.parse(read('package-lock.json'));
  const directory = 'scripts/ci/macos';
  assert.equal(root.packages['node_modules/@electron/universal'], undefined);
  assert.equal(root.packages['node_modules/plist'], undefined);
  const mac = JSON.parse(read(`${directory}/package-lock.json`));
  assert.equal(mac.packages['node_modules/@electron/universal'].version, '3.0.6');
  assert.equal(mac.packages['node_modules/plist'].version, '3.1.1');
  assert.doesNotMatch(read('.github/workflows/ci.yml'), /scripts\/ci\/macos|macos-\d/);

  const yaml = read('.github/workflows/build-packages.yml');
  assert.equal((yaml.match(/npm ci --prefix scripts\/ci\/macos/g) || []).length, 1);
  assert.match(yaml, /^  macos:\n(?:(?!^  \w).|\n)*?npm ci --prefix scripts\/ci\/macos/m);
  const audit = yaml.match(/- name: Locked macOS packaging dependency audit\n +if: \$\{\{ (.*?) \}\}\n +run: npm audit --prefix scripts\/ci\/macos --audit-level=moderate/);
  assert.ok(audit, 'explicit macOS dependency audit missing');
  for (const [platform, expected] of [['windows-linux', false], ['windows', false], ['linux', false], ['macos', true], ['all', true]]) {
    assert.equal(vm.runInNewContext(audit[1], { inputs: { platform } }), expected);
  }
});

test('release requires a successful security job for its own checkout', () => {
  const yaml = fs.readFileSync(new URL('../.github/workflows/build-packages.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const job = name => yaml.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))`, 'm'))?.[1];
  const security = job('security');
  assert.ok(security, 'same-workflow security job missing');
  assert.match(security, /actions\/checkout@/);
  assert.doesNotMatch(security, /\bref:|run-id:|^    if:\s*\$\{\{/m);
  assert.match(security, /npm audit/);
  assert.match(security, /cargo audit/);
  const release = job('release');
  assert.match(release, /needs: \[security, windows, linux, macos\]/);
  assert.match(release, /github\.ref == 'refs\/heads\/main'/);
  const expression = release.match(/^    if: \$\{\{ (.*?) \}\}/m)[1]
    .replaceAll('inputs.publish-release', 'inputs.publishRelease').replaceAll('inputs.reuse-macos-run', 'inputs.reuseMacosRun');
  for (const status of ['success', 'failure', 'skipped', 'cancelled']) {
    const result = vm.runInNewContext(expression, { cancelled: () => false, github: {ref: 'refs/heads/main'}, inputs: { publishRelease: true, platform: 'all', reuseMacosRun: '' },
      needs: { security: { result: status }, windows: { result: 'success' }, linux: { result: 'success' }, macos: { result: 'success' } } });
    assert.equal(result, status === 'success', status);
  }
  const ready = {
    cancelled: () => false,
    github: { ref: 'refs/heads/main' },
    inputs: { publishRelease: true, platform: 'windows-linux', reuseMacosRun: '' },
    needs: { security: { result: 'success' }, windows: { result: 'success' }, linux: { result: 'success' }, macos: { result: 'skipped' } },
  };
  const canRelease = changes => vm.runInNewContext(expression, { ...ready, ...changes });
  assert.equal(canRelease({}), true);
  assert.equal(canRelease({ github: { ref: 'refs/heads/codex/testing' } }), false);
  for (const inputs of [{ publishRelease: false }, { platform: 'windows' }, { platform: 'linux' },
    { platform: 'all' }, { reuseMacosRun: '123' }]) {
    assert.equal(canRelease({ inputs: { ...ready.inputs, ...inputs } }), false);
  }
  for (const job of ['security', 'windows', 'linux']) {
    assert.equal(canRelease({ needs: { ...ready.needs, [job]: { result: 'failure' } } }), false);
  }
  assert.equal(canRelease({ needs: { ...ready.needs, macos: { result: 'success' } } }), false);
  assert.equal(canRelease({ inputs: { ...ready.inputs, platform: 'all', reuseMacosRun: '123' } }), true);
});
