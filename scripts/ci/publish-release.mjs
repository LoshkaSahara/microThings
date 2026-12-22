import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packageName, readVersion } from './package-artifacts.mjs';

function regular(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || !stat.size) throw new Error('Empty, linked or non-file release asset');
}
function digest(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
export function verifyReleaseAssets(root, version, selection = 'all') {
  if (!['all', 'windows-linux'].includes(selection)) throw new Error('Unsupported release platform selection');
  if (fs.lstatSync(root).isSymbolicLink()) throw new Error('Linked artifact root');
  const platforms = selection === 'all' ? ['windows', 'linux', 'macos'] : ['windows', 'linux'];
  const expected = platforms.map(platform => packageName(platform, version));
  const folders = expected.map(name => name.slice(0, -path.extname(name).length));
  if (fs.readdirSync(root).sort().join('\n') !== [...folders].sort().join('\n')) {
    throw new Error('Unexpected release artifact folders for ' + selection);
  }
  return expected.map((name, index) => {
    const dir = path.join(root, folders[index]);
    if (!fs.lstatSync(dir).isDirectory() || fs.lstatSync(dir).isSymbolicLink()) throw new Error('Invalid artifact directory');
    if (fs.readdirSync(dir).sort().join('\n') !== ['SHA256SUMS', name].sort().join('\n')) throw new Error('Expected exact package and checksum contents');
    const file = path.join(dir, name);
    const sums = path.join(dir, 'SHA256SUMS');
    regular(file); regular(sums);
    if (fs.statSync(sums).size > 1024) throw new Error('Oversized checksum metadata');
    const line = fs.readFileSync(sums, 'utf8').trim();
    const checksum = digest(file);
    if (line !== `${checksum}  ${name}`) throw new Error('Release checksum or checksum filename mismatch');
    return { file, name, checksum };
  });
}
function gh(args, allowMissing = false) {
  const result = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (allowMissing && /HTTP 404/.test(result.stderr)) return null;
    throw new Error(`GitHub release command failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}
export function verifyMacReuse(request, { repo, runId, commit, version }) {
  if (!/^\d+$/.test(runId || '')) throw new Error('Invalid macOS source run');
  const run = request(`repos/${repo}/actions/runs/${runId}`);
  if (run.status !== 'completed' || run.event !== 'workflow_dispatch' || run.head_branch !== 'main' ||
      run.path !== '.github/workflows/build-packages.yml' || run.head_repository?.full_name !== repo) throw new Error('Untrusted macOS source run');
  const jobs = request(`repos/${repo}/actions/runs/${runId}/jobs?per_page=100`).jobs;
  if (!jobs.some(job => job.name === 'macOS Universal DMG' && job.conclusion === 'success')) throw new Error('macOS source job did not succeed');
  const comparison = request(`repos/${repo}/compare/${run.head_sha}...${commit}`);
  const allowed = new Set(['.github/workflows/build-packages.yml', 'scripts/ci/package-artifacts.mjs', 'scripts/ci/publish-release.mjs',
    'tests/package-artifacts.test.js', 'tests/release-assets.test.js', 'CI.md']);
  if (!['ahead', 'identical'].includes(comparison.status) || comparison.behind_by !== 0 || !Array.isArray(comparison.files) ||
      comparison.files.length >= 300 || comparison.files.some(file => !allowed.has(file.filename) ||
        !['modified', 'added'].includes(file.status) || file.previous_filename)) throw new Error('macOS packaged source changed or cannot be verified');
  const name = packageName('macos', version).replace(/\.dmg$/, '');
  const matches = request(`repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`).artifacts.filter(artifact => artifact.name === name);
  if (matches.length !== 1 || matches[0].expired || !matches[0].size_in_bytes) throw new Error('Missing or expired macOS artifact');
  return { artifact: name, source: run.head_sha, runId };
}
function reuseContext(root) {
  return verifyMacReuse(route => JSON.parse(gh(['api', route])), {
    repo: process.env.GITHUB_REPOSITORY, runId: process.env.REUSE_MACOS_RUN, commit: process.env.GITHUB_SHA, version: readVersion(root),
  });
}
function publish(root) {
  const version = readVersion(root);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Stable release requires a stable version');
  const tag = `v${version}`;
  const repo = process.env.GITHUB_REPOSITORY;
  const commit = process.env.GITHUB_SHA;
  const selection = process.env.PLATFORM_SELECTION || '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit || '') || !process.env.GH_TOKEN) throw new Error('Missing trusted GitHub release context');
  if (process.env.GITHUB_REF !== 'refs/heads/main' || process.env.PUBLISH_RELEASE !== 'true') {
    throw new Error('Publication must be explicitly enabled on main');
  }
  if (selection !== 'all' && process.env.REUSE_MACOS_RUN) throw new Error('macOS artifact reuse requires all platforms');
  const assets = verifyReleaseAssets(path.join(root, 'test-results/release-inputs'), version, selection);
  const reused = process.env.REUSE_MACOS_RUN ? reuseContext(root) : null;
  const output = path.join(root, 'test-results/release');
  fs.mkdirSync(output, { recursive: true });
  const sums = path.join(output, 'SHA256SUMS');
  fs.writeFileSync(sums, assets.map(asset => `${asset.checksum}  ${asset.name}\n`).join(''));
  const notes = path.join(output, 'notes.md');
  const macNotes = selection === 'all' ?
    '- macOS Universal: DMG для Apple Silicon и Intel. Подпись ad-hoc. Gatekeeper может запросить разрешение, поскольку у сборки нет нотариализации Apple.\n' : '';
  fs.writeFileSync(notes, `# microThings ${version}\n\n- Windows x64. Распакуйте портативный ZIP целиком и запустите microThings.exe.\n- Linux amd64. Установите пакет DEB на Debian 13 через apt, чтобы подтянуть зависимости.\n${macNotes}\nРевизия релиза ${commit}. Пакеты собраны и проверены в GitHub Actions. Контрольные суммы приведены в SHA256SUMS. Ключи API хранятся в системном keyring.\n` +
    (reused ? `\nmacOS повторно использован из успешного прогона https://github.com/${repo}/actions/runs/${reused.runId}, исходная ревизия ${reused.source}. Подтверждено отсутствие изменений исходников, ресурсов и manifests приложения; последующие изменения относятся только к упаковке/проверкам.\n` : ''));
  let ref = gh(['api', `repos/${repo}/git/ref/tags/${tag}`], true);
  if (!ref) ref = gh(['api', '--method', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/tags/${tag}`, '-f', `sha=${commit}`]);
  const tagRef = JSON.parse(ref);
  if (tagRef.object.type !== 'commit' || tagRef.object.sha !== commit) throw new Error('Release tag does not match verified build commit');
  const findRelease = () => JSON.parse(gh(['api', `repos/${repo}/releases?per_page=100`])).find(release => release.tag_name === tag);
  const current = findRelease();
  if (current) {
    if (!current.draft || current.target_commitish !== commit) throw new Error('Refusing to overwrite public release or unrelated draft');
  } else {
    gh(['release', 'create', tag, '--repo', repo, '--target', commit, '--title', `microThings ${version}`, '--notes-file', notes, '--draft']);
  }
  gh(['release', 'edit', tag, '--repo', repo, '--title', `microThings ${version}`, '--notes-file', notes, '--draft=true']);
  gh(['release', 'upload', tag, ...assets.map(asset => asset.file), sums, '--repo', repo, '--clobber']);
  const draft = findRelease();
  const expected = [...assets.map(asset => asset.name), 'SHA256SUMS'].sort();
  if (!draft?.draft || draft.assets.map(asset => asset.name).sort().join('\n') !== expected.join('\n') || draft.assets.some(asset => asset.state !== 'uploaded' || asset.size === 0)) throw new Error('Release uploads incomplete; draft remains unpublished');
  const uploaded = new Map([...assets, { file: sums, name: 'SHA256SUMS', checksum: digest(sums) }].map(asset => [asset.name, asset]));
  for (const asset of draft.assets) {
    const source = uploaded.get(asset.name);
    if (asset.size !== fs.statSync(source.file).size || (asset.digest && asset.digest !== `sha256:${source.checksum}`)) throw new Error('Uploaded asset verification failed; draft remains unpublished');
  }
  gh(['release', 'edit', tag, '--repo', repo, '--draft=false', '--latest']);
  console.log(`Published https://github.com/${repo}/releases/tag/${tag}`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--validate-reused-macos')) {
    const reused = reuseContext(process.cwd());
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `artifact=${reused.artifact}\n`);
    console.log(`Verified macOS artifact from run ${reused.runId}, source ${reused.source}`);
  } else publish(process.cwd());
}
