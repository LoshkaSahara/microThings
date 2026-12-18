
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const app = { enableSandbox() {}, requestSingleInstanceLock: () => false, exit() {} };
const electron = { app, ipcMain: { handle() {}, on() {} }, protocol: { registerSchemesAsPrivileged() {} } };
const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');

function fixture() {
  const sandbox = {
    Buffer, process: { platform: 'win32' },
    require(name) {
      if (name === 'electron') return electron;
      if (name === './host.cjs') return { profiles: () => ({}) };
      return name.startsWith('./') ? {} : require(name);
    },
  };
  vm.runInNewContext(main + '\nglobalThis.snap = { windows, handleSnapCrop, finishSnapCrop };', sandbox);
  const { windows, handleSnapCrop, finishSnapCrop } = sandbox.snap;
  function add(label, focused, visible = true) {
    const events = [];
    const win = {
      webContents: { send: (...event) => events.push(event.slice(1)) },
      isDestroyed: () => false, isVisible: () => visible, isFocused: () => focused,
      focus: () => { focused = true; },
    };
    const record = { label, win, events };
    windows.set(label, record);
    return record;
  }
  return { add, handleSnapCrop, finishSnapCrop };
}

function imageHeader(width, height) {
  const header = Buffer.from('89504e470d0a1a0a0000000d494844520000000000000000', 'hex');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return 'data:image/png;base64,' + header.toString('base64');
}

test('screen image only routes from a visible peer to the active editor overlay', () => {
  const { add, handleSnapCrop } = fixture();
  const owner = add('micro-snap-overlay', true);
  const peer = add('micro-snap-overlay-secondary', true);
  const hidden = add('micro-snap-overlay-disconnected', true, false);
  const hub = add('main', true);

  assert.equal(handleSnapCrop(hub, { action: 'begin' }), null);
  const id = handleSnapCrop(owner, { action: 'begin' });
  assert.equal(peer.events[0][0], 'snap-screen-image-begin');
  assert.equal(peer.events[0][1].id, id);
  const complete = { action: 'complete', id, image: imageHeader(20, 12), width: 20, height: 12 };
  handleSnapCrop(hub, complete);
  handleSnapCrop(hidden, complete);
  handleSnapCrop(peer, { ...complete, id: id + 1 });
  assert.equal(owner.events.length, 0);
  assert.throws(() => handleSnapCrop(peer, { ...complete, width: 21 }), /размер изображения/);
  handleSnapCrop(peer, complete);
  assert.equal(owner.events[0][0], 'snap-screen-image-complete');
  assert.equal(owner.events[0][1].image, complete.image);
  assert.equal(peer.events[1][0], 'snap-screen-image-end');
  assert.equal(hidden.events.length, 0);
  handleSnapCrop(peer, complete);
  assert.equal(owner.events.length, 1);
});

test('Electron image fallback awaits clipboard.write with a PNG item', async () => {
  const host = readFileSync(new URL('../electron/host.cjs', import.meta.url), 'utf8');
  const module = { exports: {} };
  const writes = [];
  const png = Buffer.from([1, 2, 3]);
  const electronHost = {
    ClipboardItem: class { constructor(data) { this.data = data; } },
    clipboard: { async write(items) { writes.push(...items); } },
    nativeImage: { createFromBitmap: () => ({ isEmpty: () => false, toPNG: () => png }) },
  };
  vm.runInNewContext(host, {
    Blob, process, module, require: name => name === 'electron' ? electronHost : require(name),
  });
  const result = module.exports.handleClipboard(
    { action: 'image', width: 1, height: 1 },
    Buffer.from([25, 50, 75, 255]),
  );
  assert.equal(typeof result.then, 'function');
  await result;
  assert.equal(writes.length, 1);
  assert.deepEqual(Buffer.from(await writes[0].data['image/png'].arrayBuffer()), png);
});

test('closing a capture invalidates an outstanding screen-image request', () => {
  const { add, handleSnapCrop, finishSnapCrop } = fixture();
  const owner = add('micro-snap-overlay', true);
  const peer = add('micro-snap-overlay-secondary', true);
  const id = handleSnapCrop(owner, { action: 'begin' });
  finishSnapCrop(true);
  assert.equal(owner.events[0][0], 'snap-screen-image-end');
  handleSnapCrop(peer, { action: 'complete', id, image: imageHeader(8, 8), width: 8, height: 8 });
  assert.equal(owner.events.length, 1);
});
