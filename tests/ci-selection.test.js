import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const workflow = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
function job(name) {
  return workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:|$(?![\\s\\S]))`, 'm'))?.[1];
}

function selected({ windowsOnly = false, debianOnly = false, cancelled = false, packageId = 'built' } = {}) {
  const context = {
    inputs: { windowsOnly, debianOnly },
    needs: { debian: { outputs: { packageId } } },
    cancelled: () => cancelled,
  };
  return Object.fromEntries(['debian', 'debian-install', 'windows', 'security'].map(name => {
    const section = job(name);
    assert.ok(section, `Missing ${name} job`);
    const condition = section.match(/^    if: \$\{\{ (.*?) \}\}$/m)?.[1];
    const code = condition?.replaceAll('inputs.windows-only', 'inputs.windowsOnly')
      .replaceAll('inputs.debian-only', 'inputs.debianOnly')
      .replaceAll('needs.debian.outputs.package-id', 'needs.debian.outputs.packageId');
    return [name, code ? vm.runInNewContext(code, context) : true];
  }));
}

test('default CI runs functional Windows and Debian jobs without an appearance matrix', () => {
  assert.deepEqual(selected(), { debian: true, 'debian-install': true, windows: true, security: true });
  assert.match(job('windows'), /runs-on: windows-2022[\s\S]*tests\/windows-regression\.mjs/);
  assert.match(job('debian-install'), /linux-integration\.sh \/usr\/bin\/microthings\n/);
  assert.doesNotMatch(workflow, /renderer-ui:|ui-matrix\.mjs|font-scale:|macos-\d/);
});

test('manual selectors run either platform or both and always retain security', () => {
  assert.deepEqual(selected({ debianOnly: true }),
    { debian: true, 'debian-install': true, windows: false, security: true });
  assert.deepEqual(selected({ windowsOnly: true, packageId: '' }),
    { debian: false, 'debian-install': false, windows: true, security: true });
  assert.deepEqual(selected({ debianOnly: true, windowsOnly: true }), selected());
});

test('installed Debian needs the package and respects cancellation', () => {
  assert.equal(selected({ cancelled: true })['debian-install'], false);
  assert.equal(selected({ packageId: '' })['debian-install'], false);
  assert.match(job('debian-install'), /actions: read/);
  assert.doesNotMatch(job('windows'), /actions: write/);
});

test('installed Debian retains X11, Weston and renderer sandbox coverage', () => {
  const start = fs.readFileSync(new URL('../scripts/ci/start-debian-ui.sh', import.meta.url), 'utf8');
  const install = job('debian-install');
  assert.match(job('debian'), /container: debian:13-slim/);
  assert.doesNotMatch(job('debian'), /start-debian-ui|linux-integration\.sh/);
  assert.match(install, /start-debian-ui\.sh/);
  assert.match(install, /!cancelled\(\).*steps\.desktop\.outcome == 'success'/);
  assert.match(install, /linux-integration\.sh \/usr\/bin\/microthings wayland/);
  assert.match(start, /sha256sum --check/);
  assert.match(start, /--security-opt .*seccomp=/);
  assert.doesNotMatch(start + install, /--privileged|--cap-add|unconfined|--ipc=host|docker\.sock/);
  for (const file of ['scripts/ci/linux-integration.sh', 'tests/linux-integration.py']) {
    assert.doesNotMatch(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'),
      /--no-sandbox|--disable-(?:setuid|seccomp-filter|namespace|gpu)-sandbox|ELECTRON_DISABLE_SANDBOX/);
  }
});

test('optional visual harness still reports individual failed cases', async () => {
  const { runCases } = await import('./ui-cases.mjs');
  const progress = [];
  const run = async item => { if (item.name === 'first') throw new Error('injected failure'); };
  const code = await runCases([{ name: 'first' }, { name: 'second' }], run, rows => progress.push(rows.at(-1)));
  assert.equal(code, 1);
  assert.deepEqual(progress.map(row => row.status), ['failed', 'passed']);
  assert.match(progress[0].message, /injected failure/);
  assert.equal(await runCases([{ name: 'second' }], run, () => {}), 0);
});
