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
    .replaceAll('inputs.source-run-id', 'inputs.sourceRunId')
    .replaceAll('needs.debian.outputs.package-id', 'needs.debian.outputs.packageId'),
  { fromJSON: JSON.parse, ...context });
}
function selected(failedOnly, { cancelled = false, packageId = 'built', sourceRunId = '48124275164' } = {}) {
  const context = { inputs: { failedOnly, sourceRunId }, needs: { debian: { outputs: { packageId } } },
    github: { run_id: 123 }, cancelled: () => cancelled };
  const field = (name, pattern) => expression(job(name).match(pattern)[0], context);
  return {
    debian: field('debian', /^    if: .+$/m),
    security: field('security', /^    if: .+$/m),
    install: field('debian-install', /^    if: .+$/m),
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
    assert.deepEqual(Array.from(result.platforms), ['Ubuntu', 'Windows', 'macOS']);
    assert.deepEqual(Array.from(result.scales), ['1', '1.5', '2']);
    assert.equal(result.source, 123);
  }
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
