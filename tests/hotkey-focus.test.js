import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const require = createRequire(import.meta.url);
const module = { exports: {} };
vm.runInNewContext(readFileSync(new URL('../electron/host.cjs', import.meta.url), 'utf8'), {
  require: name => name === 'electron' ? {} : require(name), process, module
});
const { windowAction } = module.exports;
test('foreground request restores and raises ordinary windows', () => {
  const calls = [];
  const win = { isMinimized: () => true, isVisible: () => false, isFocused: () => false };
  for (const method of ['restore', 'show', 'moveTop', 'focus']) win[method] = () => calls.push(method);
  const record = { label: 'micro-meet', win };
  windowAction(record, 'set_focus');
  assert.deepEqual(calls, ['restore', 'show', 'moveTop', 'focus']);
  assert.equal(windowAction(record, 'is_focused'), false);
});
test('foreground request preserves overlay focus behavior', () => {
  let focused = false;
  windowAction({ label: 'capture-overlay-A', win: { focus: () => { focused = true; } } }, 'set_focus');
  assert.equal(focused, true);
});
test('focus still runs when the platform rejects moveTop', () => {
  const calls = [];
  windowAction({ label: 'quick-chat', win: { isMinimized: () => false, isVisible: () => true,
    moveTop: () => { throw new Error('unsupported'); }, focus: () => calls.push('window'),
    webContents: { focus: () => calls.push('renderer') } } }, 'set_focus');
  assert.deepEqual(calls, ['window', 'renderer']);
});
