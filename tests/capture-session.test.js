import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function eventTarget() {
  const handlers = new Map();
  return {
    addEventListener(name, handler) { handlers.set(name, handler); },
    dispatch(name, event) { return handlers.get(name)?.(event); },
  };
}

function recordingRenderer(entry, invokeReply = () => undefined) {
  const nodes = new Map();
  const nativeEvents = new Map();
  const timeouts = new Map();
  const calls = [];
  let interval;
  let now = 0;
  let nextTimer = 0;

  function node(id) {
    if (!nodes.has(id)) {
      const classes = new Set();
      const attributes = new Map();
      let capturedPointer;
      nodes.set(id, {
        ...eventTarget(),
        hidden: false,
        disabled: false,
        textContent: '',
        style: { setProperty() {} },
        classList: {
          add(...names) { for (const name of names) classes.add(name); },
          remove(...names) { for (const name of names) classes.delete(name); },
          toggle(name, enabled) { if (enabled) classes.add(name); else classes.delete(name); },
          contains: name => classes.has(name),
        },
        setAttribute: (name, value) => attributes.set(name, value),
        getAttribute: name => attributes.get(name) ?? null,
        removeAttribute: name => attributes.delete(name),
        closest: () => null,
        setPointerCapture(pointerId) { capturedPointer = pointerId; },
        hasPointerCapture: pointerId => capturedPointer === pointerId,
        releasePointerCapture(pointerId) {
          assert.equal(capturedPointer, pointerId);
          capturedPointer = undefined;
        },
      });
    }
    return nodes.get(id);
  }

  const window = {
    ...eventTarget(), innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1.25,
    setTimeout(callback, delay) {
      timeouts.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(callback) { interval = callback; },
  };
  const document = {
    ...eventTarget(),
    documentElement: { dataset: {}, style: { setProperty() {} } },
    querySelector: node,
    visibilityState: 'hidden',
  };

  const source = readFileSync(new URL('../src/' + entry, import.meta.url), 'utf8')
    .replace(/^import .*;\n/gm, '');
  vm.runInNewContext(source, {
    window, document, console: { info() {}, warn() {}, error() {} },
    performance: { now: () => now },
    applyMicroCaptureIcons() {},
    requestAnimationFrame: queueMicrotask,
    setTimeout: queueMicrotask,
    async listen(name, handler) { nativeEvents.set(name, handler); },
    async emit() {},
    async invoke(command, args) {
      calls.push({ command, args: structuredClone(args) });
      return invokeReply(command);
    },
  }, { filename: entry });

  return {
    node, window, document,
    native(name, payload) { return nativeEvents.get(name)({ payload }); },
    callsFor(command) { return calls.filter(call => call.command === command).map(call => call.args); },
    runTimeout(delay) {
      const timers = [...timeouts].filter(([, timer]) => timer.delay === delay);
      assert.equal(timers.length, 1, 'Expected one scheduled timer');
      const [id, { callback }] = timers[0];
      timeouts.delete(id);
      callback();
    },
    advance(milliseconds) { now += milliseconds; interval(); },
  };
}

const monitor = { name: 'DISPLAY2', size: { width: 1600, height: 1000 }, scaleFactor: 1.25 };
const session = {
  monitorName: monitor.name, overlayLabel: 'capture-overlay', sessionId: 7,
  dimPercent: 72, showHud: true, systemAudio: true, microphoneAudio: false,
};
const flush = () => new Promise(resolve => setImmediate(resolve));

async function selection(startRecording = () => undefined, getMonitor = () => monitor) {
  const ui = recordingRenderer('capture-overlay.js', command => {
    if (command === 'list_capture_monitors') return Promise.resolve(getMonitor()).then(value => [value]);
    if (command === 'start_region_recording') return startRecording();
    if (command === 'capture_overlay_webview_ready') ui.native('capture-selection-reset', session);
  });
  const layer = ui.node('#selection-layer');
  ui.native('capture-selection-reset', session);
  await flush();

  return {
    ...ui, layer,
    pointer(type, clientX, clientY, pointerId = 1) {
      return layer.dispatch(type, { clientX, clientY, pointerId, button: 0, target: layer });
    },
    drag(x1, y1, x2, y2) {
      this.pointer('pointerdown', x1, y1);
      return this.pointer('pointerup', x2, y2);
    },
    escape() { ui.window.dispatch('keydown', { key: 'Escape', preventDefault() {} }); },
  };
}

test('Record rejects a small region, then submits a reversed drag on the same display at 125%', async () => {
  const ui = await selection();
  await ui.drag(60, 45, 70, 55);
  assert.match(ui.node('#selection-error').textContent, /слишком маленькая/);
  assert.deepEqual(ui.callsFor('start_region_recording'), []);
  assert.equal(ui.node('#screen-shade').hidden, false);
  assert.equal(ui.node('#selection-box').hidden, true);

  await ui.drag(140, 120, -20, 20);
  assert.deepEqual(ui.callsFor('start_region_recording'), [{
    monitorName: 'DISPLAY2', overlayLabel: 'capture-overlay',
    x: 0, y: 20, width: 140, height: 100, scaleFactor: 1.25,
    systemAudio: true, microphoneAudio: false,
  }]);
  assert.ok(ui.layer.classList.contains('is-recording'));
});

test('Record restores the selection after failed startup, accepts retry, and resets for another session', async () => {
  let refuse = true;
  const ui = await selection(() => { if (refuse) throw new Error('test startup refusal'); });
  await ui.drag(24, 50, 184, 146);
  assert.match(ui.node('#selection-error').textContent, /test startup refusal/);
  assert.equal(ui.node('#screen-shade').hidden, false);
  assert.equal(ui.node('#selection-hud').hidden, false);
  assert.equal(ui.layer.classList.contains('is-starting'), false);

  refuse = false;
  await ui.drag(24, 50, 184, 146);
  assert.equal(ui.callsFor('start_region_recording').length, 2);
  assert.equal(ui.layer.classList.contains('is-recording'), true);
  ui.native('capture-selection-reset', { ...session, sessionId: 8 });
  await flush();
  assert.equal(ui.layer.classList.contains('is-recording'), false);
  assert.equal(ui.node('#screen-shade').hidden, false);
  assert.equal(ui.node('#selection-box').hidden, true);
});

test('Record Escape cancels selection, and a delayed start response cannot change a newer selection', async () => {
  let resolveStart;
  const ui = await selection(() => new Promise(resolve => { resolveStart = resolve; }));
  ui.escape();
  assert.equal(ui.callsFor('cancel_capture_selection').length, 1);
  const oldStart = ui.drag(24, 50, 184, 146);
  ui.escape();
  assert.equal(ui.callsFor('cancel_capture_selection').length, 1);
  ui.native('capture-selection-reset', { ...session, sessionId: 8 });
  await flush();
  resolveStart();
  await oldStart;
  assert.equal(ui.layer.classList.contains('is-recording'), false);
  assert.equal(ui.node('#screen-shade').hidden, false);
});

test('Record revalidates the latest viewport size without resetting audio options', async () => {
  let currentMonitor = monitor;
  const ui = await selection(undefined, () => currentMonitor);
  ui.document.visibilityState = 'visible';
  const microphone = ui.node('#microphone-audio-toggle');
  microphone.checked = true;
  await microphone.dispatch('change');
  ui.pointer('pointerdown', 24, 50);
  ui.pointer('pointermove', 184, 146);
  ui.window.dispatch('resize');
  ui.pointer('pointerup', 184, 146);
  assert.equal(ui.callsFor('start_region_recording').length, 0);
  ui.window.innerWidth = 1600;
  ui.window.innerHeight = 1000;
  ui.window.devicePixelRatio = 1;
  currentMonitor = { ...monitor, scaleFactor: 1 };
  ui.window.dispatch('resize');
  ui.native('capture-selection-reset', session);
  ui.runTimeout(120);
  await flush();
  assert.equal(ui.callsFor('list_capture_monitors').length, 2);
  await ui.drag(24, 50, 184, 146);
  const requests = ui.callsFor('start_region_recording');
  assert.equal(requests.length, 1, ui.node('#selection-error').textContent);
  assert.equal(requests[0].scaleFactor, 1);
  assert.equal(requests[0].microphoneAudio, true);
});

test('Record discards an older monitor refresh that resolves after a newer resize', async () => {
  let currentMonitor = monitor;
  const ui = await selection(undefined, () => currentMonitor);
  ui.document.visibilityState = 'visible';
  let resolveOlder;
  currentMonitor = new Promise(resolve => { resolveOlder = resolve; });
  ui.window.dispatch('resize');
  ui.runTimeout(120);

  currentMonitor = { ...monitor, scaleFactor: 1 };
  ui.window.innerWidth = 1600;
  ui.window.innerHeight = 1000;
  ui.window.devicePixelRatio = 1;
  ui.window.dispatch('resize');
  ui.runTimeout(120);
  await flush();
  resolveOlder(monitor);
  await flush();
  await ui.drag(24, 50, 184, 146);
  assert.equal(ui.callsFor('start_region_recording').length, 1);
  assert.equal(ui.callsFor('start_region_recording')[0].scaleFactor, 1);
});

test('Record clears an interrupted drag and preserves the frame after normal pointer release', async () => {
  for (const interruption of ['pointercancel', 'lostpointercapture']) {
    const ui = await selection();
    ui.pointer('pointerdown', 24, 50);
    ui.pointer('pointermove', 184, 146);
    ui.pointer(interruption, 184, 146, 2);
    assert.equal(ui.node('#selection-box').hidden, false);
    ui.pointer(interruption, 184, 146);
    assert.equal(ui.layer.hasPointerCapture(1), false);
    await ui.pointer('pointerup', 184, 146);
    assert.equal(ui.callsFor('start_region_recording').length, 0);
    assert.equal(ui.node('#selection-hud').hidden, false);
    assert.equal(ui.node('#screen-shade').hidden, false);
    assert.equal(ui.node('#selection-box').hidden, true);

    await ui.drag(24, 50, 184, 146);
    ui.pointer('lostpointercapture', 184, 146);
    ui.document.visibilityState = 'visible';
    ui.window.dispatch('resize');
    assert.equal(ui.callsFor('start_region_recording').length, 1);
    assert.equal(ui.callsFor('list_capture_monitors').length, 1);
    assert.equal(ui.node('#selection-box').hidden, false);
    assert.ok(ui.layer.classList.contains('is-recording'));
  }
});

test('Record controls pause the clock and clear mute when reused for silent capture', async () => {
  const ui = recordingRenderer('capture-controls.js');
  const pause = ui.node('#pause-recording');
  const mute = ui.node('#mute-recording');
  const timer = ui.node('#recording-timer');
  ui.native('capture-controls-reset', true);
  ui.advance(2000);
  await pause.dispatch('click');
  ui.advance(7000);
  assert.equal(timer.textContent, '00:00:02');
  await pause.dispatch('click');
  ui.advance(1000);
  assert.equal(timer.textContent, '00:00:03');
  assert.deepEqual(ui.callsFor('set_capture_paused'), [{ paused: true }, { paused: false }]);

  await mute.dispatch('click');
  assert.deepEqual(ui.callsFor('set_capture_muted'), [{ muted: true }]);
  assert.equal(mute.getAttribute('aria-pressed'), 'true');
  ui.native('capture-controls-reset', false);
  assert.equal(mute.disabled, true);
  assert.equal(mute.getAttribute('aria-pressed'), 'false');
  assert.equal(timer.textContent, '00:00:00');
});

test('Record controls suppress duplicate stops and recover from a save error', async () => {
  let failStop;
  const ui = recordingRenderer('capture-controls.js', command => {
    if (command === 'stop_region_recording') return new Promise((_resolve, reject) => { failStop = reject; });
  });
  const finish = ui.node('#finish-recording');
  const pause = ui.node('#pause-recording');
  const original = finish.dispatch('click');
  assert.equal(finish.disabled, true);
  assert.equal(pause.disabled, true);
  await finish.dispatch('click');
  assert.equal(ui.callsFor('stop_region_recording').length, 1);
  failStop(new Error('test finalize refusal'));
  await original;
  assert.equal(finish.disabled, false);
  assert.equal(pause.disabled, false);
  assert.equal(ui.node('#recording-status-label').textContent, 'Не удалось сохранить');
});
