import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import wire from '../electron/transport.cjs';
import policy from '../electron/policy.cjs';

function frame(message, raw = Buffer.alloc(0)) {
  const json = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(8);
  header.writeUInt32LE(json.length);
  header.writeUInt32LE(raw.length, 4);
  return Buffer.concat([header, json, raw]);
}

test('pipe framing handles partial headers, split UTF-8, raw bytes and concatenated messages', () => {
  const received = [];
  const read = wire.decoder((message, raw) => received.push([message, [...raw]]));
  const bytes = Buffer.concat([frame({ id: 1, value: 'Снимок' }, Buffer.from([0, 255])), frame({ id: 2 })]);
  for (const byte of bytes.subarray(0, 28)) read(Buffer.from([byte]));
  read(bytes.subarray(28));
  assert.deepEqual(received, [[{ id: 1, value: 'Снимок' }, [0, 255]], [{ id: 2 }, []]]);
  for (const [json, raw] of [[0, 0], [32 * 2 ** 20 + 1, 0], [1, 128 * 2 ** 20 + 1]]) {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(json);
    header.writeUInt32LE(raw, 4);
    assert.throws(() => wire.decoder(assert.fail)(header), /размер/);
  }
});

test('out-of-order replies, callback concurrency, private routing and rejecting work after disconnect', async () => {
  const process = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const messages = new EventEmitter();
  process.stdin.on('data', wire.decoder((message, bytes) => messages.emit('request', message, bytes)));
  let failures = 0;
  let event;
  const backend = wire.transport(process, async op => op === 'windows' ? ['main'] : [], (...args) => { event = args; }, () => failures++);
  const first = once(messages, 'request');
  const pending = backend.invoke('quick-chat', 'load_settings', { label: 'main', system: 'shutdown', id: 18 });
  assert.deepEqual((await first)[0], { id: 1, label: 'quick-chat', command: 'load_settings',
    args: { label: 'main', system: 'shutdown', id: 18 } });
  const second = backend.invoke('micro-snap-editor', 'micro_snap_frame', {});
  const reply = once(messages, 'request');
  process.stdout.write(frame({ call: 1, op: 'windows', args: {} }));
  assert.deepEqual((await reply)[0], { reply: 1, value: ['main'] });
  process.stdout.write(frame({ label: 'quick-chat', event: 'channel:7', payload: { text: 'test' } }));
  assert.deepEqual(event, ['quick-chat', 'channel:7', { text: 'test' }]);
  process.stdout.write(frame({ id: 2 }, Buffer.from([1, 7, 0])));
  assert.deepEqual([...new Uint8Array(await second)], [1, 7, 0]);
  process.stdout.write(frame({ id: 1, error: 'Ошибка' }));
  await assert.rejects(pending, /Ошибка/);
  const queued = backend.system('init');
  process.emit('exit', 1);
  process.emit('exit', 1);
  assert.equal(failures, 1);
  await assert.rejects(queued, /недоступен/);
  await assert.rejects(backend.system('init'), /недоступен/);
});

test('only the registered BrowserWindow, top-level frame and exact role URL can invoke commands', () => {
  const frame = { url: 'microthings://app/chat.html' };
  const sender = { mainFrame: frame };
  const record = { win: { webContents: sender, isDestroyed: () => false }, label: 'quick-chat' };
  assert.equal(policy.checkSender(record, { sender, senderFrame: frame }), record);
  assert.throws(() => policy.checkSender(record, { sender, senderFrame: { ...frame } }));
  assert.throws(() => policy.checkSender(record, { sender: { ...sender }, senderFrame: frame }));
  for (const url of ['microthings://app/index.html', 'microthings://app.invalid/chat.html', 'file:///chat.html']) {
    frame.url = url;
    assert.throws(() => policy.checkSender(record, { sender, senderFrame: frame }));
  }
  assert.throws(() => policy.pageFor('__proto__'));
  assert.throws(() => policy.recipients('quick-chat', 'utility-hub-theme-changed'));
  assert.throws(() => policy.recipients('main', 'microthings-private:micromeet-event'));
  const overlay = policy.recipients('capture-overlay-A', 'capture-audio-options-changed');
  assert.equal(overlay('capture-overlay-B'), true);
  assert.equal(overlay('quick-chat'), false);
});

test('media is granted by native reply, validated by Rust on each range and revoked on close', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'microthings-'));
  const path = join(dir, 'recording.mp4');
  await writeFile(path, 'synthetic');
  t.after(async () => { await unlink(path); await rmdir(dir); });
  const role = { label: 'micro-capture', media: new Set() };
  const chat = { label: 'quick-chat', media: new Set() };
  let reads = 0;
  const backend = { system: async (name, args) => {
    assert.equal(name, 'media');
    assert.deepEqual(args, { label: role.label, path });
    reads++;
    return path;
  } };
  const load = (record, range, url = 'microthings://app/media?path=' + encodeURIComponent(path)) =>
    policy.serve(new Request(url, { headers: range ? { Range: range } : {} }), dir, record, backend);
  assert.equal((await load(role)).status, 403);
  policy.grantMedia(role, { path, audioTracks: [{ path: 'settings.json' }] });
  policy.grantMedia(chat, { path });
  assert.deepEqual([...role.media], [path]);
  assert.equal((await load(chat)).status, 403);
  assert.equal(reads, 0);
  for (const [range, expected] of [['bytes=1-3', 'ynt'], ['bytes=-3', 'tic'], ['bytes=7-', 'ic']]) {
    const response = await load(role, range);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-type'), 'video/mp4');
    assert.equal(await response.text(), expected);
  }
  assert.equal(reads, 3);
  assert.equal((await load(role, 'bytes=100-')).status, 416);
  role.media.clear();
  assert.equal((await load(role)).status, 403);
  for (const url of ['microthings://app/chat.html', 'microthings://app/assets/%2e%2e%2fsettings.json',
    'microthings://app/assets/private.db', 'microthings://other/microcapture.html']) {
    assert.equal((await load(role, null, url)).status, 403);
  }
});

test('renderer associates concurrent stream events with the right listener and unsubscribes on failure', async t => {
  const handlers = new Map();
  const invocations = [];
  globalThis.microThings = {
    listen(name, callback) {
      handlers.set(name, callback);
      return () => handlers.delete(name);
    },
    invoke(command, args) {
      assert.equal(command, 'generate_ai_response_stream');
      assert.ok(Number.isInteger(args.onEvent));
      return new Promise((resolve, reject) => invocations.push({ channel: 'channel:' + args.onEvent, resolve, reject }));
    },
  };
  t.after(() => { delete globalThis.microThings; });
  const { invoke } = await import('../src/desktop.js');
  const chunks = [];
  const first = invoke('generate_ai_response_stream', { onEvent: chunk => chunks.push('one:' + chunk) });
  const second = invoke('generate_ai_response_stream', { onEvent: chunk => chunks.push('two:' + chunk) });
  assert.equal(handlers.size, 2);
  handlers.get(invocations[1].channel)('B');
  handlers.get(invocations[0].channel)('A');
  invocations[0].reject(new Error('cancelled'));
  await assert.rejects(first, /cancelled/);
  assert.equal(handlers.size, 1);
  invocations[1].resolve();
  await second;
  assert.equal(handlers.size, 0);
  assert.deepEqual(chunks, ['two:B', 'one:A']);
});
