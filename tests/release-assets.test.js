import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { packageName } from '../scripts/ci/package-artifacts.mjs';
import { verifyReleaseAssets, verifyMacReuse } from '../scripts/ci/publish-release.mjs';

function fixture(t, platforms = ['windows', 'linux', 'macos']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'microthings-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const platform of platforms) {
    const name = packageName(platform, '1.0.0');
    const dir = path.join(root, name.slice(0, -path.extname(name).length));
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, name), platform);
    fs.writeFileSync(path.join(dir, 'SHA256SUMS'), `${createHash('sha256').update(platform).digest('hex')}  ${name}\n`);
  }
  const name = packageName('windows', '1.0.0');
  return { root, name, dir: path.join(root, name.slice(0, -4)) };
}
test('release accepts exactly three verified assets of the requested version', t => {
  const f = fixture(t);
  const assets = verifyReleaseAssets(f.root, '1.0.0');
  assert.equal(assets.length, 3);
  assert.deepEqual(assets.map(asset => asset.name).sort(), ['windows', 'linux', 'macos'].map(platform => packageName(platform, '1.0.0')).sort());
});
test('Windows and Debian release requires exactly its two verified package files', t => {
  const platforms = ['windows', 'linux'];
  const f = fixture(t, platforms);
  assert.deepEqual(verifyReleaseAssets(f.root, '1.0.0', 'windows-linux').map(asset => asset.name),
    platforms.map(platform => packageName(platform, '1.0.0')));
  assert.throws(() => verifyReleaseAssets(f.root, '1.0.0', 'windows'), /release platform/i);
  assert.throws(() => verifyReleaseAssets(f.root, '1.0.0', 'all'), /artifact folders/i);
  assert.throws(() => verifyReleaseAssets(fixture(t).root, '1.0.0', 'windows-linux'), /artifact folders/i);
  fs.writeFileSync(path.join(f.dir, f.name), 'tampered Windows bytes');
  assert.throws(() => verifyReleaseAssets(f.root, '1.0.0', 'windows-linux'), /checksum/i);
});
test('release rejects changed package bytes despite matching name', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, f.name), 'tampered');
  assert.throws(() => verifyReleaseAssets(f.root, '1.0.0'), /checksum/i);
});
test('release rejects missing packages and old-version inputs', t => {
  const f = fixture(t);
  assert.throws(() => verifyReleaseAssets(f.root, '0.5.2'));
  fs.unlinkSync(path.join(f.dir, f.name));
  assert.throws(() => verifyReleaseAssets(f.root, '1.0.0'));
});
test('release rejects unexpected files and checksum filename substitution', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'SHA256SUMS'), `${'0'.repeat(64)}  ../../private\n`);
  assert.throws(() => verifyReleaseAssets(f.root, '1.0.0'), /checksum/i);
  fs.writeFileSync(path.join(f.dir, 'extra.txt'), 'unexpected');
  assert.throws(() => verifyReleaseAssets(f.root, '1.0.0'), /exact/i);
});
function provenance(overrides = {}) {
  const run = { status: 'completed', event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/build-packages.yml',
    head_repository: { full_name: 'owner/repo' }, head_sha: 'abc', ...overrides.run };
  const request = route => {
    if (route.includes('/compare/')) return { status: 'ahead', behind_by: 0, files: [{ filename: 'tests/package-artifacts.test.js', status: 'modified' }], ...overrides.comparison };
    if (route.includes('/jobs?')) return { jobs: [{ name: 'macOS Universal DMG', conclusion: overrides.job || 'success' }] };
    if (route.includes('/artifacts?')) return { artifacts: [{ name: 'microThings-1.0.0-macos-universal', expired: false, size_in_bytes: 123, ...overrides.artifact }] };
    return run;
  };
  return () => verifyMacReuse(request, { repo: 'owner/repo', runId: '123', commit: 'def', version: '1.0.0' });
}
test('macOS reuse accepts only successful source-equivalent provenance', () => {
  assert.equal(provenance()().artifact, 'microThings-1.0.0-macos-universal');
  for (const options of [{ job: 'failure' }, { run: { head_branch: 'other' } }, { run: { head_repository: { full_name: 'attacker/repo' } } },
    { comparison: { files: [{ filename: 'src/chat.js', status: 'modified' }] } },
    { comparison: { files: [{ filename: 'tests/package-artifacts.test.js', status: 'renamed', previous_filename: 'src/chat.js' }] } }, { comparison: { status: 'diverged' } },
    { artifact: { expired: true } }, { artifact: { name: 'microThings-0.5.2-macos-universal' } }]) assert.throws(provenance(options));
});
