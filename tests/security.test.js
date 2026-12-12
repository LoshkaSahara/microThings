import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { renderMarkdown } from '../src/markdown.js';
import { safeUserError } from '../src/user-error.js';

test('every registered application command has an explicit IPC policy', () => {
  const main = fs.readFileSync(new URL('../src-tauri/src/main.rs', import.meta.url), 'utf8');
  const policy = fs.readFileSync(new URL('../src-tauri/src/ipc_scope.rs', import.meta.url), 'utf8');
  const handlers = main.match(/tauri::generate_handler!\[([\s\S]*?)\]/)[1];
  const names = handlers.split(',').map(s => s.trim().split('::').at(-1)).filter(Boolean);
  const renames = {invoke_load_settings: 'load_settings', invoke_generate_ai_response: 'generate_ai_response', invoke_generate_ai_response_stream: 'generate_ai_response_stream', set_micro_record_enabled_command: 'set_micro_record_enabled'};
  const allowlist = policy.slice(policy.indexOf('pub fn command_allowed'), policy.indexOf('#[cfg(test)]'));
  for (const name of names) assert.ok(allowlist.includes(`"${renames[name] || name}"`), `Missing command policy: ${name}`);
  assert.match(main, /ipc_scope::command_allowed\(invoke\.message\.command\(\),\s*invoke\.message\.webview_ref\(\)\.label\(\)\)/);
  assert.doesNotMatch(main, /\.listen\("tauri:\/\/drag-drop"/);
  assert.match(main, /on_webview_event/);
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
