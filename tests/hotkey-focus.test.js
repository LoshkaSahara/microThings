import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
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

test('Windows editor show requests restore a minimized window before showing it', () => {
  const winActions = [];
  const windowsHost = { exports: {} };
  vm.runInNewContext(readFileSync(new URL('../electron/host.cjs', import.meta.url), 'utf8'), {
    require: name => name === 'electron' ? {} : require(name),
    process: { platform: 'win32' },
    module: windowsHost,
  });
  const win = {
    isMinimized: () => true,
    restore: () => winActions.push('restore'),
    show: () => winActions.push('show'),
  };
  windowsHost.exports.windowAction({ label: 'micro-capture', win }, 'show');
  assert.deepEqual(winActions, ['restore', 'show']);
});

test('Snap peers retain their frames on hover and a click can transfer focus', () => {
  const electron = {
    app: { enableSandbox() {}, requestSingleInstanceLock: () => false, exit() {} },
    ipcMain: { on() {}, handle() {} },
    protocol: { registerSchemesAsPrivileged() {} },
  };
  const closed = [];
  const timers = new Set();
  const context = {
    require: name => ({
      electron,
      './host.cjs': { profiles: () => ({}) },
      './policy.cjs': { isSnap: label => label.startsWith('micro-snap-overlay') },
    })[name] ?? (name.startsWith('node:') ? require(name) : {}),
    process: { platform: 'win32' },
    setTimeout: callback => { timers.add(callback); return callback; },
    clearTimeout: callback => timers.delete(callback),
    closeSnap: name => closed.push(name),
  };
  const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
  const { addSnap } = vm.runInNewContext(main + `
    backend = { system: closeSnap };
    ({ addSnap(label, win) {
      windows.set(label, { win, label });
      guardSnap(win, label);
      win.emit('show');
    } });
  `, context);

  function surface() {
    const win = new EventEmitter();
    win.webContents = new EventEmitter();
    win.webContents.focus = () => {};
    win.isVisible = () => win.visible;
    win.isDestroyed = () => false;
    win.isFocused = () => win.focused;
    win.visible = true;
    win.focused = false;
    win.focus = () => { win.focused = true; win.emit('focus'); };
    win.hide = () => { win.visible = false; win.emit('hide'); };
    return win;
  }

  const peers = [surface(), surface(), surface()];
  peers.forEach((win, index) => addSnap('micro-snap-overlay-' + index, win));
  peers[0].focus();
  for (const peer of peers.slice(1)) {
    peer.webContents.emit('before-mouse-event', {}, { type: 'mouseMove' });
    assert.equal(peer.focused, false);
    assert.ok(peer.visible);
  }
  assert.equal(timers.size, 0);
  peers[0].focused = false;
  peers[0].emit('blur');
  peers[1].focus();
  assert.equal(timers.size, 0);
  assert.ok(peers.every(win => win.visible));
  peers[1].focused = false;
  peers[1].emit('blur');
  assert.equal(timers.size, 1);
  [...timers][0]();
  assert.ok(peers.every(win => !win.visible));
  assert.deepEqual(closed, ['closeSnap']);
});
