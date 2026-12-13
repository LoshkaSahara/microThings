// Reproducible Windows entry point: retain FFmpeg verification and remap local
// source/toolchain paths in Rust diagnostics embedded in distributed binaries.
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') throw new Error('This build entry point is for Windows');
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
if (process.env.RUSTFLAGS && !process.env.CARGO_ENCODED_RUSTFLAGS) {
  throw new Error('Pass custom Rust flags through CARGO_ENCODED_RUSTFLAGS before running this build');
}
const flags = process.env.CARGO_ENCODED_RUSTFLAGS?.split('\x1f').filter(Boolean) || [];
for (const [source, replacement] of [
  [os.homedir(), '/build/user'],
  [process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'), '/build/cargo'],
  [process.env.RUSTUP_HOME || path.join(os.homedir(), '.rustup'), '/build/rustup'],
  [root, '/build/microthings'],
]) {
  for (const prefix of new Set([source, source.replaceAll('\\', '/')])) {
    flags.push(`--remap-path-prefix=${prefix}=${replacement}`);
  }
}
for (const [command, args] of [
  [process.execPath, ['scripts/prepare-ffmpeg.mjs']],
  [process.execPath, ['node_modules/vite/bin/vite.js', 'build']],
  ['cargo', ['build', '--manifest-path', 'src-tauri/Cargo.toml', '--release', '--locked', '--target', 'x86_64-pc-windows-msvc']],
]) {
  const result = spawnSync(command, args, {
    cwd: root,
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') },
    stdio: 'inherit', windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
