import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepare, verify, allowed } from '../scripts/check-publication.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'microthings-publication-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const dest = path.join(root, 'candidate');
  for (const dir of [source, dest]) fs.mkdirSync(dir);
  const put = (base, file, text) => {
    fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    fs.writeFileSync(path.join(base, file), text);
  };
  put(source, 'scripts/spec-kit-files.json', JSON.stringify({files: ['AGENTS.md']}));
  put(source, 'AGENTS.md', 'shared rules');
  put(source, 'src/main.js', 'export const value = 1;');
  put(source, 'LICENSE', 'preserved license');
  put(dest, 'LICENSE', 'preserved license');
  return { source, dest, put };
}

test('publication policy rejects private/generated state and unlisted agent files', () => {
  const shared = new Set(['AGENTS.md']);
  for (const file of ['.git/config', '.env', 'CONTEXT.md', 'src/settings.json', 'data/a.wav',
    'src-tauri/target/a.rs', 'src-tauri/bin/ffmpeg.exe', '.specify/feature.json',
    '.agents/skills/other/SKILL.md', 'src/private.key', 'src/.env.example', 'scripts/local.log',
    'SECURITY_AUDIT.md', 'SECURITY_REVIEW.md', 'specs/SECURITY_AUDIT-copy.md',
    'scripts/security-audit.json', 'assets/Security_Review.txt', '.security-audit/report.md',
    'specs/001-private-feature/spec.md', 'specs/001-private-feature/research.md']) {
    assert.equal(allowed(file, shared), false, file);
  }
  assert.equal(allowed('AGENTS.md', shared), true);
  assert.equal(allowed('SECURITY.md', shared), true);
  assert.equal(allowed('SECURITY_AUDIT.md', new Set(['SECURITY_AUDIT.md'])), false);
  assert.equal(allowed('src-tauri/src/main.rs', shared), true);
  for (const file of ['docs/DESIGN_SYSTEM.md', 'docs/design/index.html', 'assets/fonts/inter/InterVariable.woff2']) assert.equal(allowed(file, shared), true, file);
  for (const file of ['docs/private.md', 'docs/design/private.html', 'assets/fonts/private.woff2', 'docs/design/../private.md']) assert.equal(allowed(file, shared), false, file);
});

test('preparation preserves destination history and LICENSE, copies allowed bytes only', t => {
  const {source, dest, put} = fixture(t);
  put(source, '.git/private-history', 'private');
  put(source, 'CONTEXT.md', 'private');
  put(source, 'SECURITY_AUDIT.md', 'synthetic private report');
  put(source, 'specs/SECURITY_REVIEW.md', 'synthetic private report');
  put(source, 'specs/001-private-feature/research.md', 'synthetic private notes');
  put(dest, '.git/config', 'existing public repo');
  prepare(source, dest);
  assert.equal(fs.readFileSync(path.join(dest, '.git/config'), 'utf8'), 'existing public repo');
  assert.equal(fs.existsSync(path.join(dest, '.git/private-history')), false);
  assert.equal(fs.existsSync(path.join(dest, 'CONTEXT.md')), false);
  assert.equal(fs.existsSync(path.join(dest, 'SECURITY_AUDIT.md')), false);
  assert.equal(fs.existsSync(path.join(dest, 'specs/SECURITY_REVIEW.md')), false);
  assert.equal(fs.existsSync(path.join(dest, 'specs/001-private-feature/research.md')), false);
  assert.equal(verify(dest, source).files, 4);
});

test('candidate rejects unexpected files and mismatched source bytes', t => {
  const {source, dest, put} = fixture(t);
  prepare(source, dest);
  put(dest, 'src/main.js', 'changed');
  assert.throws(() => verify(dest, source), /mismatch/);
  put(dest, 'src/main.js', 'export const value = 1;');
  put(dest, '.env', 'private');
  assert.throws(() => verify(dest, source), /Forbidden/);
});

test('preparation refuses to replace a different existing LICENSE', t => {
  const {source, dest, put} = fixture(t);
  put(source, 'LICENSE', 'different');
  assert.throws(() => prepare(source, dest), /LICENSE/);
  assert.equal(fs.readFileSync(path.join(dest, 'LICENSE'), 'utf8'), 'preserved license');
});

test('preparation refuses an internal report already present in the candidate', t => {
  const {source, dest, put} = fixture(t);
  prepare(source, dest);
  put(dest, 'SECURITY_AUDIT.md', 'synthetic private report');
  assert.throws(() => prepare(source, dest), /Forbidden publication file/);
  assert.throws(() => verify(dest), /Forbidden publication file/);
});

test('manifest traversal and extra shared tooling files are rejected', t => {
  const {source, dest, put} = fixture(t);
  put(source, 'scripts/spec-kit-files.json', JSON.stringify({files: ['../outside']}));
  assert.throws(() => prepare(source, dest), /manifest/);
});

test('publication rejects linked source files before copying', t => {
  const {source, dest, put} = fixture(t);
  put(source, 'src/real.js', 'synthetic');
  // Junction creation needs no Windows symlink privilege; directory links must
  // be rejected as strictly as file links.
  fs.symlinkSync(path.join(source, 'src'), path.join(source, 'public'),
    process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepare(source, dest), /link/i);
});

test('a fresh source copy excludes Git identity and history without changing the source', t => {
  const {source, dest, put} = fixture(t);
  put(source, '.git/config', 'synthetic private identity');
  put(source, '.git/refs/heads/main', 'synthetic original ref');
  put(source, '.security-audit/private.md', 'synthetic private evidence');
  put(source, 'THIRD-PARTY-LICENSES.txt', 'synthetic license text');
  prepare(source, dest);
  assert.equal(fs.existsSync(path.join(dest, '.git')), false);
  assert.equal(fs.existsSync(path.join(dest, '.security-audit')), false);
  assert.equal(fs.readFileSync(path.join(source, '.git/refs/heads/main'), 'utf8'), 'synthetic original ref');
  assert.equal(fs.readFileSync(path.join(dest, 'THIRD-PARTY-LICENSES.txt'), 'utf8'), 'synthetic license text');
  assert.ok(verify(dest, source).files > 0);
});
