// Build from the Electron release pinned by npm ci. Only the development
// runner fetches artifacts. The distributed app never downloads a runtime.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readVersion, stageApp } from './package-artifacts.mjs';

const root = process.cwd();
const version = readVersion(root);
const stage = path.resolve('test-results/staging');
const electron = JSON.parse(fs.readFileSync('node_modules/electron/package.json'));
const checksums = JSON.parse(fs.readFileSync('node_modules/electron/checksums.json'));
const run = (binary, ...args) => execFileSync(binary, args, { stdio: 'inherit' });

async function extract(name, platform, arch) {
  const file = `${name}-v${electron.version}-${platform}-${arch}.zip`;
  const expected = checksums[file];
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Missing pinned checksum for ' + file);
  const target = fs.mkdtempSync(path.join(stage, name + '-'));
  const zip = path.join(target, file);
  const response = await fetch(`https://github.com/electron/electron/releases/download/v${electron.version}/${file}`);
  if (!response.ok || !response.url.startsWith('https://')) throw new Error(`Download failed: ${file} HTTP ${response.status}`);
  await pipeline(response.body, fs.createWriteStream(zip, { flags: 'wx' }));
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(zip)) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error('Checksum mismatch for ' + file);
  if (platform === 'darwin') run('ditto', '-x', '-k', zip, target);
  else run('unzip', '-q', zip, '-d', target);
  return target;
}

function debian() {
  const deb = path.join(stage, 'debian');
  const app = path.join(deb, 'opt/microThings');
  if (fs.existsSync(deb)) throw new Error('Refusing to overwrite staged Debian package');
  fs.cpSync('node_modules/electron/dist', app, { recursive: true });
  fs.renameSync(path.join(app, 'electron'), path.join(app, 'microthings'));
  fs.chmodSync(path.join(app, 'chrome-sandbox'), 0o4755);
  stageApp(root, path.join(app, 'resources'), 'src-tauri/target/release/microthings');
  for (const dir of ['DEBIAN', 'usr/bin', 'usr/share/applications']) fs.mkdirSync(path.join(deb, dir), { recursive: true });
  fs.symlinkSync('/opt/microThings/microthings', path.join(deb, 'usr/bin/microthings'));
  fs.writeFileSync(path.join(deb, 'usr/share/applications/microThings.desktop'), `[Desktop Entry]
Type=Application
Name=microThings
Exec=/usr/bin/microthings
Icon=/opt/microThings/resources/icon.png
Terminal=false
Categories=Utility;
`);
  fs.writeFileSync(path.join(deb, 'DEBIAN/control'), `Package: micro-things
Version: ${version}
Architecture: amd64
Maintainer: microThings <noreply@github.com>
Depends: libgtk-3-0t64, libnss3, libnspr4, libatk-bridge2.0-0t64, libdrm2, libgbm1, libasound2t64, libcups2t64, libxss1, libxkbcommon0, libx11-xcb1, libxtst6, libpulse0, pulseaudio-utils, libglib2.0-bin, libdbus-1-3, libayatana-appindicator3-1, libsecret-1-0, ca-certificates, xdg-utils
Description: microThings experimental Electron desktop with native Rust backend
`);
  const out = 'src-tauri/target/release/bundle/deb';
  fs.mkdirSync(out, { recursive: true });
  run('dpkg-deb', '--root-owner-group', '--build', deb, out + '/microThings.deb');
}

async function macos() {
  const { makeUniversalApp } = await import('./macos/universal.mjs');
  const image = path.join(stage, 'image');
  const app = path.join(image, 'microThings.app');
  fs.mkdirSync(image);
  const paths = {};
  for (const [arch, target] of [['arm64', 'aarch64'], ['x64', 'x86_64']]) {
    const folder = await extract('electron', 'darwin', arch);
    const bundle = path.join(folder, 'Electron.app');
    const resources = path.join(bundle, 'Contents/Resources');
    stageApp(root, resources, `src-tauri/target/${target}-apple-darwin/release/microthings`);
    for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
      fs.copyFileSync(path.join(folder, file), path.join(resources, 'licenses', 'Electron-' + file));
    }
    paths[arch + 'AppPath'] = bundle;
  }
  await makeUniversalApp({ ...paths, outAppPath: app });
  const plist = path.join(app, 'Contents/Info.plist');
  for (const [key, value] of Object.entries({
    CFBundleDisplayName: 'microThings', CFBundleName: 'microThings',
    CFBundleIdentifier: 'com.utilityhub.desktop', CFBundleVersion: version,
    CFBundleShortVersionString: version, CFBundleIconFile: 'microThings.icns',
    NSMicrophoneUsageDescription: 'Use the microphone for recordings started in microThings.',
  })) run('plutil', '-replace', key, '-string', value, plist);
  const iconset = path.join(stage, 'microThings.iconset');
  fs.mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const ratio of [1, 2]) {
      const px = String(size * ratio);
      run('sips', '-z', px, px, 'src-tauri/icons/icon.png', '--out',
        path.join(iconset, `icon_${size}x${size}${ratio === 2 ? '@2x' : ''}.png`));
    }
  }
  const resources = path.join(app, 'Contents/Resources');
  run('iconutil', '-c', 'icns', iconset, '-o', path.join(resources, 'microThings.icns'));
  run('codesign', '--force', '--sign', '-', path.join(resources, 'microthings'));
  run('codesign', '--force', '--deep', '--sign', '-', app);
  const out = 'src-tauri/target/universal-apple-darwin/release/bundle/dmg';
  fs.mkdirSync(out, { recursive: true });
  run('hdiutil', 'create', '-volname', 'microThings', '-srcfolder', image, '-format', 'UDZO', out + '/microThings.dmg');
}

fs.mkdirSync(stage, { recursive: true });
switch (process.argv[2]) {
  case 'driver': {
    const dir = await extract('chromedriver', 'linux', 'x64');
    run('install', '-m755', path.join(dir, 'chromedriver'), '/usr/local/bin/chromedriver');
    break;
  }
  case 'linux': debian(); break;
  case 'macos': await macos(); break;
  default: throw new Error('Usage: electron-package.mjs driver|linux|macos');
}
