import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const versions = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
export function readVersion(root) {
  const json = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const version = json('package.json').version;
  const cargo = fs.readFileSync(path.join(root, 'src-tauri/Cargo.toml'), 'utf8')
    .match(/\[package\]([\s\S]*?)(?=\n\[|$)/)?.[1].match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  if (!versions.test(version) || version !== cargo) {
    throw new Error('Application manifest version mismatch or unsafe version');
  }
  return version;
}
export function packageName(platform, version) {
  if (!versions.test(version)) throw new Error('Unsafe package version');
  const suffix = { windows: 'windows-x64-portable.zip', linux: 'linux-amd64.deb', macos: 'macos-universal.dmg' }[platform];
  if (!suffix) throw new Error('Unknown packaging platform');
  return `microThings-${version}-${suffix}`;
}
export function releasePlatforms(selection) {
  if (selection === 'windows-linux') return ['windows', 'linux'];
  if (selection === 'all') return ['windows', 'linux', 'macos'];
  throw new Error('Unsupported release platform selection');
}
function regular(file) {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) throw new Error(`Missing, empty or linked package input: ${path.basename(file)}`);
}
function tree(dir) {
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Linked runtime directory refused');
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Linked runtime resource refused');
    if (entry.isDirectory()) tree(file);
    else regular(file);
  }
}
function peX64(file) {
  regular(file);
  const fd = fs.openSync(file, 'r');
  try {
    const header = Buffer.alloc(64);
    if (fs.readSync(fd, header, 0, 64, 0) !== 64 || header.toString('ascii', 0, 2) !== 'MZ') throw new Error('Invalid PE file');
    const pe = Buffer.alloc(6);
    if (fs.readSync(fd, pe, 0, 6, header.readUInt32LE(60)) !== 6 || pe.toString('ascii', 0, 4) !== 'PE\0\0' || pe.readUInt16LE(4) !== 0x8664) {
      throw new Error('Portable executable must be PE x64');
    }
  } finally { fs.closeSync(fd); }
}
export function stageApp(root, resources, backend) {
  const app = path.join(resources, 'app');
  const { name, version, main, type } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (main !== 'electron/main.cjs') throw new Error('Unexpected Electron entry point');
  if (fs.existsSync(app)) throw new Error('App destination already exists');
  fs.mkdirSync(app, { recursive: true });
  for (const dir of ['dist', 'electron']) {
    tree(path.join(root, dir));
    fs.cpSync(path.join(root, dir), path.join(app, dir), { recursive: true });
  }
  regular(path.join(app, main));
  regular(path.join(app, 'electron/preload.cjs'));
  regular(path.join(app, 'dist/index.html'));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name, version, type, main, productName: 'microThings' }));
  regular(backend);
  fs.copyFileSync(backend, path.join(resources, path.basename(backend)));
  fs.copyFileSync(path.join(root, 'src-tauri/icons/icon.png'), path.join(resources, 'icon.png'));
  const notices = ['LICENSE', 'THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-LICENSES.txt', 'assets/icons/ATTRIBUTION.txt', 'assets/icons/PROVENANCE.md'];
  fs.mkdirSync(path.join(resources, 'licenses'));
  for (const file of notices) {
    regular(path.join(root, file));
    fs.copyFileSync(path.join(root, file), path.join(resources, 'licenses', path.basename(file)));
  }
}

export function stagePortable(root) {
  const version = readVersion(root);
  const exe = path.join(root, 'src-tauri/target/x86_64-pc-windows-msvc/release/microthings.exe');
  const runtime = path.join(root, 'node_modules/electron/dist');
  const files = ['ffmpeg.exe', 'COPYING.GPLv3', 'FFmpeg-LICENSES.md', 'FFmpeg-BUILD-INFO.md'];
  peX64(exe);
  peX64(path.join(runtime, 'electron.exe'));
  peX64(path.join(root, 'src-tauri/bin/ffmpeg.exe'));
  tree(runtime);
  for (const file of files) regular(path.join(root, 'src-tauri/bin', file));
  const stage = path.join(root, 'test-results/staging', `microThings-${version}`);
  if (fs.existsSync(stage)) throw new Error('Portable stage already exists; refusing stale content');
  fs.cpSync(runtime, stage, { recursive: true });
  fs.renameSync(path.join(stage, 'electron.exe'), path.join(stage, 'microThings.exe'));
  if (fs.existsSync(path.join(stage, 'electron_wer.dll'))) {
    fs.renameSync(path.join(stage, 'electron_wer.dll'), path.join(stage, 'microThings_wer.dll'));
  }
  const resources = path.join(stage, 'resources');
  stageApp(root, resources, exe);
  fs.mkdirSync(path.join(resources, 'bin'));
  for (const file of files) fs.copyFileSync(path.join(root, 'src-tauri/bin', file), path.join(resources, 'bin', file));
  fs.writeFileSync(path.join(stage, 'portable.flag'), '');
  fs.writeFileSync(path.join(stage, 'README.txt'),
    `microThings ${version} for Windows x64 (experimental portable)\r\nExtract the complete folder into a new writable directory and run microThings.exe. Keep resources next to it. Data lives in ./data. Keys use Windows Credential Manager.\r\n`);
  return stage;
}
export function outputPath(root, platform) {
  return path.join(root, 'test-results/packages', platform, packageName(platform, readVersion(root)));
}
export function collectPackage(root, platform) {
  const folder = { linux: 'src-tauri/target/release/bundle/deb', macos: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg' }[platform];
  if (!folder) throw new Error('Collection requires linux or macos');
  const ext = platform === 'linux' ? '.deb' : '.dmg';
  const dir = path.join(root, folder);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(file => file.endsWith(ext)) : [];
  if (files.length !== 1) throw new Error('Expected exactly one native package');
  const source = path.join(dir, files[0]); regular(source);
  const output = outputPath(root, platform);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(source, output);
  return output;
}
export function cleanNativeOutputs(root, platform) {
  const folder = { linux: 'src-tauri/target/release/bundle/deb', macos: 'src-tauri/target/universal-apple-darwin/release/bundle/dmg' }[platform];
  if (!folder) return;
  const dir = path.join(root, folder);
  if (!fs.existsSync(dir)) return;
  const realRoot = fs.realpathSync(root);
  const realDir = fs.realpathSync(dir);
  if (fs.lstatSync(dir).isSymbolicLink() || !realDir.startsWith(realRoot + path.sep)) throw new Error('Native bundle directory escapes workspace');
  const extension = platform === 'linux' ? '.deb' : '.dmg';
  for (const name of fs.readdirSync(dir).filter(name => name.endsWith(extension))) {
    const file = path.join(realDir, name);
    regular(file);
    fs.unlinkSync(file);
  }
}
export function checksumPackage(file) {
  regular(file);
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let bytes;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
  } finally { fs.closeSync(fd); }
  const output = path.join(path.dirname(file), 'SHA256SUMS');
  fs.writeFileSync(output, `${hash.digest('hex')}  ${path.basename(file)}\n`);
  return output;
}
function prepare(root, platform) {
  if (process.env.PUBLISH_RELEASE === 'true' && !releasePlatforms(process.env.PLATFORM_SELECTION).includes(platform)) {
    throw new Error('Package is outside the selected release platforms');
  }
  const version = readVersion(root);
  cleanNativeOutputs(root, platform);
  const output = outputPath(root, platform);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT,
    `version=${version}\nname=${path.basename(output)}\nartifact=${path.basename(output, path.extname(output))}\n`);
  console.log(`Package: ${path.basename(output)}`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, platform] = process.argv.slice(2);
  const root = process.cwd();
  if (command === 'prepare') prepare(root, platform);
  else if (command === 'stage' && platform === 'windows') console.log(stagePortable(root));
  else if (command === 'collect') console.log(collectPackage(root, platform));
  else if (command === 'checksum') console.log(checksumPackage(outputPath(root, platform)));
  else throw new Error('Usage: package-artifacts.mjs prepare|stage|collect|checksum windows|linux|macos');
}
