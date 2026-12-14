import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const workflow = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
function job(name) {
  return workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))`, 'm'))?.[1];
}
function expression(line, context) {
  const code = line.match(/\$\{\{ (.*?) \}\}/)?.[1];
  assert.ok(code, `Missing expression: ${line}`);
  return vm.runInNewContext(code.replaceAll('inputs.failed-only', 'inputs.failedOnly')
    .replaceAll('inputs.debian-only', 'inputs.debianOnly')
    .replaceAll('inputs.source-run-id', 'inputs.sourceRunId')
    .replaceAll('needs.debian.outputs.package-id', 'needs.debian.outputs.packageId'),
  { fromJSON: JSON.parse, ...context });
}
function selected(failedOnly, { cancelled = false, packageId = 'built', sourceRunId = '48124275164', debianOnly = false, desktop = false, uiRetry = false } = {}) {
  const context = { inputs: { failedOnly, sourceRunId, debianOnly, desktop, uiRetry }, needs: { debian: { outputs: { packageId } } },
    github: { run_id: 123 }, cancelled: () => cancelled };
  const field = (name, pattern) => expression(job(name).match(pattern)[0], context);
  return {
    debian: field('debian', /^    if: .+$/m),
    security: field('security', /^    if: .+$/m),
    install: field('debian-install', /^    if: .+$/m),
    renderer: field('renderer-ui', /^    if: .+$/m),
    native: field('native', /^    if: .+$/m),
    platforms: field('native', /^        include: .+$/m).map(item => item.name),
    scales: field('debian-install', /^        (?:font|ui)-scale: .+$/m),
    source: field('debian-install', /^          run-id: .+$/m),
  };
}

test('ordinary push and full dispatch preserve all platform and font-scale jobs', () => {
  for (const input of [undefined, false]) {
    const result = selected(input);
    assert.equal(result.debian, true);
    assert.equal(result.security, true);
    assert.equal(result.install, true);
    assert.equal(result.native, true);
    assert.deepEqual(Array.from(result.platforms), ['Ubuntu', 'Windows', 'macOS']);
    assert.deepEqual(Array.from(result.scales), ['1', '1.5', '2']);
    assert.equal(result.source, 123);
  }
});

test('Debian-only dispatch retains all UI scales and security without other native platforms', () => {
  const result = selected(false, { debianOnly: true });
  assert.equal(result.debian, true);
  assert.equal(result.install, true);
  assert.equal(result.security, true);
  assert.equal(result.native, false);
  assert.deepEqual(Array.from(result.scales), ['1', '1.5', '2']);
  assert.equal(result.source, 123);
});

test('failed-only dispatch runs just Windows and installed scale 2 using the original artifact', () => {
  const result = selected(true, { packageId: '' });
  assert.equal(result.debian, false);
  assert.equal(result.security, false);
  assert.equal(result.install, true);
  assert.deepEqual(Array.from(result.platforms), ['Windows']);
  assert.deepEqual(Array.from(result.scales), ['2']);
  assert.equal(result.source, '48124275164');
});

test('installation still respects cancellation and missing normal build output', () => {
  assert.equal(selected(true, { cancelled: true, packageId: '' }).install, false);
  assert.equal(selected(false, { packageId: '' }).install, false);
  assert.match(job('debian-install'), /actions: read/);
  assert.doesNotMatch(job('native'), /actions: write/);
});

test('Debian UI keeps the build isolated and runs Weston even on X11 failure', () => {
  const start = fs.readFileSync(new URL('../scripts/ci/start-debian-ui.sh', import.meta.url), 'utf8');
  const install = job('debian-install');
  assert.match(job('debian'), /container: debian:13-slim/);
  assert.doesNotMatch(job('debian'), /start-debian-ui|linux-integration\.sh/);
  assert.match(install, /start-debian-ui\.sh/);
  assert.match(install, /!cancelled\(\).*matrix\.font-scale == '1'.*steps\.desktop\.outcome == 'success'/);
  assert.match(install, /linux-integration\.sh \/usr\/bin\/microthings wayland/);
  assert.match(start, /sha256sum --check/);
  assert.match(start, /--security-opt .*seccomp=/);
  assert.doesNotMatch(start + install, /--privileged|--cap-add|unconfined|--ipc=host|docker\.sock/);
  for (const file of ['scripts/ci/linux-integration.sh', 'tests/linux-integration.py']) {
    assert.doesNotMatch(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'),
      /--no-sandbox|--disable-(?:setuid|seccomp-filter|namespace|gpu)-sandbox|ELECTRON_DISABLE_SANDBOX/);
  }
});

test('UI failures survive subsequent successful cases and do not stop the matrix', async () => {
  const {runCases} = await import('./ui-cases.mjs');
  const progress = [];
  const run = async item => { if (item.name === 'first') throw new Error('injected failure'); };
  const code = await runCases([{name:'first'}, {name:'second'}], run, rows => progress.push(rows.at(-1)));
  assert.equal(code, 1);
  assert.deepEqual(progress.map(r => r.status), ['failed','passed']);
  assert.match(progress[0].message, /injected failure/);
  assert.equal(await runCases([{name:'second'}], run, () => {}), 0);
  assert.match(job('renderer-ui'), /fail-fast: false/);
  assert.match(job('renderer-ui'), /!cancelled\(\)/);
  assert.doesNotMatch(job('renderer-ui'), /continue-on-error/);
});

test('desktop dispatch keeps Debian, Windows, all scales and security', () => {
  const result = selected(false, {desktop:true});
  assert.deepEqual(Array.from(result.platforms), ['Windows']);
  assert.deepEqual(Array.from(result.scales), ['1','1.5','2']);
  assert.ok(result.debian && result.install && result.native && result.security);
});

test('UI retry runs both renderer jobs, Windows and security without rebuilding Debian', () => {
  const result = selected(false, {uiRetry:true, packageId:''});
  assert.deepEqual(Array.from(result.platforms), ['Windows']);
  assert.ok(result.renderer && result.native && result.security);
  assert.equal(result.debian, false);
  assert.equal(result.install, false);
  assert.equal(selected(false).debian, true);
});
