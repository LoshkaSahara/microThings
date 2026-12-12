// Offline, redacted triage. Never prints matched values or file contents.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const git = (...args) => execFileSync('git', args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
const patterns = {
  credential: /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[A-Za-z0-9-]{20,}|AKIA[A-Z0-9]{16})\b/g,
  private_key: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
  assigned_secret: /["']?(?:api[_-]?key|password|access[_-]?token|secret)["']?\s*[:=]\s*["']([^"'\r\n]{8,})["']/gi,
  personal_path: /(?:[A-Z]:[\\/](?:Users|Documents and Settings)[\\/][^\s"'<>]+|\/(?:home|Users)\/[^\s"'<>]+)/gi,
  private_ip: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
  email: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
  url_credentials: /https?:\/\/[^\s/"'<>]+:[^\s/"'<>]+@/gi,
};
const findings = [];
function scan(buffer, file, scope) {
  // Latin-1 also catches printable strings in binary metadata.
  const text = buffer.toString('latin1') + '\n' + buffer.toString('utf16le');
  for (const [category, pattern] of Object.entries(patterns)) {
    pattern.lastIndex = 0;
    let count = 0;
    for (const match of text.matchAll(pattern)) {
      if (category === 'assigned_secret' && /(?:example|placeholder|process\.env|\{env:|скрыт|secret|password|test|value|key|token)/i.test(match[1])) continue;
      count++;
    }
    if (count) findings.push({ scope, file, category, count });
  }
}
const tracked = new Set(git('ls-files', '-z').toString().split('\0').filter(Boolean));
let files = 0;
const generated = {};
function walk(dir, rel = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (['.git', '.security-tools', '.security-audit', 'publication-ready'].includes(name)) continue;
    if (['node_modules', 'src-tauri/target', 'dist'].includes(name)) {
      generated[name] = 'excluded generated dependency/build tree; not publication input';
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) { findings.push({scope: 'workspace', file: name, category: 'symlink'}); continue; }
    if (entry.isDirectory()) walk(full, name);
    else {
      files++;
      const size = fs.statSync(full).size;
      if (size > 64 * 1024 * 1024) { generated[name] = 'oversized binary; manual review required'; continue; }
      scan(fs.readFileSync(full), name, tracked.has(name) ? 'tracked' : 'local');
    }
  }
}
walk(root);
// Every object, including unreachable blobs and commit author metadata.
let objects = 0;
const objectLines = git('cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)').toString().trim().split('\n');
for (const line of objectLines) {
  const [id, type] = line.trim().split(' ');
  if (!['blob', 'commit', 'tag'].includes(type)) continue;
  scan(git('cat-file', type, id), id.slice(0, 12), `git-${type}`);
  objects++;
}
console.log(JSON.stringify({ files, objects, generated, findings }, null, 2));
