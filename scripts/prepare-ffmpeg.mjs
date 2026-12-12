import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const powershellScript = path.join(scriptDir, 'prepare-ffmpeg.ps1');
const preferSystem = process.argv.includes('--dev');

if (process.platform !== 'win32') {
  console.log('[microThings][FFMPEG][BUNDLE] Windows FFmpeg resource preparation skipped on this platform.');
  process.exit(0);
}

const powershell = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe';

const args = [
  '-NoProfile',
  '-ExecutionPolicy', 'Bypass',
  '-File', powershellScript,
  ...(preferSystem ? ['-PreferSystem'] : []),
];

const result = spawnSync(powershell, args, { stdio: 'inherit', windowsHide: true });
if (result.error) {
  console.error(`[microThings][FFMPEG][BUNDLE][ERROR] ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
