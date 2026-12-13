import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { renderMarkdown } from '../src/markdown.js';
import { safeUserError } from '../src/user-error.js';

test('every registered application command has an explicit IPC policy', () => {
  const source = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const bridge = source('src-tauri/src/bridge.rs');
  const commands = source('src-tauri/src/commands.rs');
  const policy = source('src-tauri/src/ipc_scope.rs').split('pub fn command_allowed')[1].split('#[cfg(test)]')[0];
  const names = [...commands.matchAll(/^\s*"([a-z0-9_]+)" =>/gm)].map(m => m[1]);
  assert.ok(names.length >= 90);
  for (const name of [...names, 'micro_snap_frame']) assert.ok(policy.includes(JSON.stringify(name)), name);
  assert.match(bridge, /!crate::ipc_scope::command_allowed\(cmd, label\)/);
  assert.match(source('electron/preload.cjs'), /!event.isTrusted/);
  assert.match(source('electron/main.cjs'), /backend.invoke\(record.label, command, args\)/);
});

test('model output cannot inject raw HTML or active URL schemes', () => {
  for (const payload of [
    '<img src=x onerror=alert(1)>',
    '<script>alert(1)</script>',
    '[click](javascript:alert%281%29)',
    '[click](data:text/html;base64,ZXhhbXBsZQ==)',
    '[click](file:///example)',
    '[click](asset://localhost/example)',
    '```html\n</code><script>alert(1)</script>\n```',
  ]) {
    const result = renderMarkdown(payload);
    assert.doesNotMatch(result, /<(?:script|img|iframe)\b/i);
    assert.doesNotMatch(result, /href="(?:javascript|data|file|asset):/i);
  }
});

test('normal markdown and HTTPS links remain usable', () => {
  const result = renderMarkdown('**Hello** [docs](https://example.com)');
  assert.match(result, /<strong>Hello<\/strong>/);
  assert.match(result, /href="https:\/\/example.com\/"/);
  assert.match(result, /rel="noopener noreferrer"/);
});

test('user errors mask credential fields, signed URLs and local paths', () => {
  const credential = 'audit-example-value';
  assert.doesNotMatch(safeUserError(`api_key=${credential}`), new RegExp(credential));
  assert.doesNotMatch(safeUserError('https://example.com?token=fixture'), /token=fixture/);
  assert.doesNotMatch(safeUserError('C:\\Users\\example\\private.txt'), /example|private.txt/);
  assert.doesNotMatch(safeUserError('/home/example/private.txt'), /example|private.txt/);
});
