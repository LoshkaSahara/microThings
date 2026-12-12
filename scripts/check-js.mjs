import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkProjectTauriVersions } from './check-tauri-versions.mjs';

checkProjectTauriVersions();

const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.(?:js|mjs)$/.test(file)) files.push(file);
  }
}
walk('src');
walk('scripts');
if (fs.existsSync('docs/design')) walk('docs/design');
for (const file of fs.readdirSync('.')) if (/\.(?:js|mjs)$/.test(file)) files.push(file);
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    console.error(`Syntax check failed: ${file}`);
    process.exitCode = 1;
  }
}
console.log(`Checked ${files.length} JavaScript modules.`);
