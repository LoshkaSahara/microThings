// Explicit publication policy. Never reads or copies the source Git database.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const rootFiles = new Set(['.env.example', '.gitattributes', '.gitignore', 'LICENSE',
  'AGENTS.md', 'ELECTRON.md', 'README.md', 'CI.md', 'SECURITY.md', 'SPEC_KIT.md',
  'SPEC_KIT_LICENSE.txt', 'THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-LICENSES.txt', 'package.json',
  'package-lock.json', 'vite.config.js', 'microcapture.js', 'microcapture.css',
  'index.html', 'chat.html', 'dictate.html', 'micro-snap.html', 'microcapture.html',
  'capture-controls.html', 'capture-overlay.html', 'micromeet.html', 'micromeet-recorder.html',
  'docs/DESIGN_SYSTEM.md', 'docs/design/index.html', 'docs/design/preview.js',
  'docs/design/preview.css', 'docs/design/README.md', 'assets/fonts/inter/InterVariable.woff2']);
const roots = new Map([
  ['electron', /^electron\/(?:main|host|preload|policy|transport)\.cjs$/], ['src', /\.(?:js|css|svg)$/], ['assets', /\.(?:svg|png|md|txt|ps1|json)$/],
  ['public', /\.(?:svg|png|js)$/], ['scripts', /\.(?:mjs|ps1|json|sh|py)$/],
  ['tests', /\.(?:js|mjs|py)$/],
]);
export function allowed(file, shared) {
  if (!file || file.includes('\\') || file.startsWith('/') || file.split('/').some(p => p === '..' || p === '.')) return false;
  if (file.split('/').some(p => /^security[_-](?:audit|review)/i.test(p) || /^\.security-(?:audit|tools)$/i.test(p))) return false;
  if (rootFiles.has(file)) return true;
  if (file.split('/').some(p => p.startsWith('.') && !['.github', '.specify', '.agents', '.keep', '.constitution-template.json', '.gitignore'].includes(p))) return false;
  if (/^(?:\.agents|\.specify)\//.test(file)) return shared.has(file);
  if (/^\.github\/(?:workflows\/[\w-]+\.yml|dependabot\.yml|semgrep\.yml)$/.test(file)) return true;
  if (/^src-tauri\/(?:Cargo\.(?:toml|lock)|bin\/\.keep|icons\/icon\.(?:png|ico)|src\/[\w/-]+\.rs)$/.test(file)) return true;
  const [base] = file.split('/');
  return roots.get(base)?.test(file) ?? false;
}
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function manifest(root) {
  const data = JSON.parse(fs.readFileSync(path.join(root, 'scripts/spec-kit-files.json'), 'utf8'));
  if (!Array.isArray(data.files) || new Set(data.files).size !== data.files.length ||
      data.files.some(f => typeof f !== 'string' || path.isAbsolute(f) || f.includes('\\') || f.split('/').includes('..'))) {
    throw new Error('Invalid shared manifest');
  }
  return new Set(data.files);
}
function walk(root, candidate = false, shared = manifest(root), requireComplete = true) {
  const files = [];
  function visit(rel = '') {
    for (const entry of fs.readdirSync(path.join(root, rel), {withFileTypes: true})) {
      const file = rel ? `${rel}/${entry.name}` : entry.name;
      if (file === '.git') continue;
      const full = path.join(root, file);
      if (entry.isSymbolicLink()) {
        if (candidate || ['electron', 'src', 'src-tauri', 'assets', 'public', 'scripts', 'tests', 'specs', 'docs', '.agents', '.specify', '.github'].includes(file.split('/')[0])) throw new Error(`Link refused: ${file}`);
        continue;
      }
      if (entry.isDirectory()) {
        if (candidate || ['electron', 'src', 'assets', 'public', 'scripts', 'tests', 'specs', 'docs', '.github', '.agents', '.specify', 'src-tauri'].includes(file.split('/')[0])) {
          if (!candidate && /^(?:src-tauri\/(?:target|gen)|\.specify\/(?:cache|extensions|workflows\/runs))($|\/)/.test(file)) continue;
          visit(file);
        }
      } else if (allowed(file, shared)) {
        if (fs.statSync(full).size > 8 * 1024 * 1024) throw new Error(`Oversized publication file: ${file}`);
        files.push(file);
      } else if (candidate) throw new Error(`Forbidden publication file: ${file}`);
    }
  }
  visit();
  if (requireComplete) for (const file of shared) if (!files.includes(file)) throw new Error(`Missing shared file: ${file}`);
  return files.sort();
}
export function verify(candidate, source) {
  const actual = walk(candidate, true);
  if (source) {
    const expected = walk(source);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Publication inventory mismatch');
    for (const file of expected) if (digest(path.join(candidate, file)) !== digest(path.join(source, file))) throw new Error(`Publication hash mismatch: ${file}`);
  }
  return { files: actual.length, bytes: actual.reduce((n, file) => n + fs.statSync(path.join(candidate, file)).size, 0) };
}
export function prepare(source, candidate) {
  source = fs.realpathSync(source);
  candidate = fs.realpathSync(candidate);
  if (source === candidate || source.startsWith(candidate + path.sep)) throw new Error('Unsafe publication destination');
  const files = walk(source);
  // Refuse unknown destination contents rather than deleting user files.
  walk(candidate, true, manifest(source), false);
  const license = path.join(candidate, 'LICENSE');
  if (fs.existsSync(license) && digest(license) !== digest(path.join(source, 'LICENSE'))) throw new Error('Existing LICENSE differs; refusing replacement');
  for (const file of files) {
    const target = path.join(candidate, file);
    // Validate every existing parent to prevent destination link traversal.
    let parent = path.dirname(target);
    while (parent !== candidate) {
      if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink()) throw new Error('Destination link refused');
      parent = path.dirname(parent);
    }
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.copyFileSync(path.join(source, file), target);
  }
  return verify(candidate, source);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(verify(path.resolve(process.argv[2] ?? '.'))));
}
