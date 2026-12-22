'use strict';

const { app, BrowserWindow, globalShortcut, ipcMain, Menu, protocol, screen, session } = require('electron');
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const { transport } = require('./transport.cjs');
const { origin, pageFor, isSnap, checkSender, recipients, grantMedia, serve } = require('./policy.cjs');
const { profiles, autostart, displayInfo, windowAction, pick, handleClipboard, handleShortcut, createTray } = require('./host.cjs');

const profile = profiles();
const windows = new Map();
const onWindows = process.platform === 'win32';
const senders = new Map();
let child;
let backend;
let tray;
let stopping = false;
let streamId = 0;
let snapCropId = 0;
let snapCrop;
let snapFocusTimer;
let themeMode = 'system';

app.enableSandbox();
if (process.platform === 'linux' && (process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY)) {
  app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal');
}
protocol.registerSchemesAsPrivileged([{
  scheme: 'microthings',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);

function restore() {
  const win = windows.get('main')?.win;
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

async function notify(system, args) {
  if (stopping) return;
  try { await backend.system(system, args); }
  catch { console.warn('Не удалось выполнить системное действие', system); }
}

// A frozen or unfocused topmost capture must not trap the Windows desktop.
// Hide locally first, even if the native process cannot reply immediately.
function dismissSnap() {
  clearTimeout(snapFocusTimer);
  for (const {win, label} of windows.values()) {
    if (isSnap(label) && !win.isDestroyed() && win.isVisible()) win.hide();
  }
  void notify('closeSnap');
}

function checkSnapFocus() {
  clearTimeout(snapFocusTimer);
  snapFocusTimer = setTimeout(() => {
    const visible = [...windows.values()].filter(({ win, label }) =>
      isSnap(label) && !win.isDestroyed() && win.isVisible());
    if (visible.length && !visible.some(({ win }) => win.isFocused())) dismissSnap();
  }, 1500);
}

function guardSnap(win, label) {
  // Use native click activation. Cursor travel between capture surfaces must
  // neither transfer focus nor affect visibility.
  win.on('show', checkSnapFocus);
  win.on('blur', checkSnapFocus);
  win.on('focus', () => {
    clearTimeout(snapFocusTimer);
    win.webContents.focus();
  });
  win.on('hide', () => {
    const record = windows.get(label);
    if (snapCrop && (snapCrop.owner === record || snapCrop.peers.has(record))) finishSnapCrop(true);
    // Only an explicit session close may discard the frozen frame.
  });
  const failed = () => {
    if (!win.isDestroyed() && win.isVisible()) dismissSnap();
  };
  win.on('unresponsive', failed);
  win.webContents.on('render-process-gone', () => {
    failed();
    if (!win.isDestroyed()) win.destroy();
  });
}

async function createWindow(options) {
  const { label, init = {}, focused, center } = options;
  const page = pageFor(label);
  if (windows.has(label) || stopping) throw new Error('Создание окна недоступно');
  const work = screen.getPrimaryDisplay().workAreaSize;
  const dimensions = {};
  for (const key of ['x', 'y', 'width', 'height', 'minWidth', 'minHeight']) {
    if (Number.isFinite(options[key])) dimensions[key] = Math.round(options[key]);
  }
  if (center) {
    for (const key of ['width', 'height', 'minWidth', 'minHeight']) {
      if (dimensions[key]) dimensions[key] = Math.min(dimensions[key], /width/i.test(key) ? work.width : work.height);
    }
  }

  // A separate session prevents a different role from requesting
  // this window's media or accessing its browser storage.
  const partition = session.fromPartition(label === 'main' ? 'persist:microthings-hub' : 'microthings-' + label);
  const windowsSnapOverlay = onWindows && label.startsWith('micro-snap-overlay');
  const win = new BrowserWindow({
    ...dimensions, title: options.title, icon: profile.icon, frame: options.decorations !== false,
    show: false, center, useContentSize: true, transparent: options.transparent,
    resizable: options.resizable, focusable: options.focusable, hasShadow: options.shadow,
    skipTaskbar: options.skipTaskbar, alwaysOnTop: options.alwaysOnTop, autoHideMenuBar: true,
    // On Windows a non-focusable window is also removed from the taskbar.
    ...(onWindows && label === 'main' ? {
      movable: true, resizable: true, focusable: true, skipTaskbar: false, hasShadow: true,
    } : {}),
    ...(onWindows && (isSnap(label) || label === 'quick-chat') ? { focusable: true } : {}),
    ...(windowsSnapOverlay ? { transparent: false } : {}),
    ...(onWindows && label === 'micro-capture' ? { minimizable: true, skipTaskbar: false } : {}),
    ...(label === 'micro-meet-recorder' ? { maximizable: false, minimizable: false } : {}),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'), session: partition,
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true,
      webviewTag: false, devTools: !app.isPackaged, navigateOnDragDrop: false,
    },
  });
  const wc = win.webContents;
  if (windowsSnapOverlay) win.setAlwaysOnTop(true, 'screen-saver');
  if (label === 'quick-chat') win.on('focus', () => wc.focus());
  if (label === 'capture-controls') {
    win.setMinimizable(false);
    win.on('close', event => {
      if (!stopping && win.isVisible()) event.preventDefault();
    });
  }
  if (isSnap(label)) {
    if (onWindows) guardSnap(win, label);
    else win.on('hide', () => deliver(windows.get(label), 'snap-reset'));
  }
  if (onWindows && label === 'main') {
    init.__MICROCHAT_SPACE_UNAVAILABLE__ = !globalShortcut.isRegistered('Ctrl+Space');
  }
  if (isSnap(label) || label === 'micro-dictate') init.__UTILITY_HUB_THEME_MODE__ = themeMode;
  const record = { win, label, init, focused, media: new Set(), streams: new Map() };
  windows.set(label, record);
  senders.set(wc, record);
  if (options.contentProtected) win.setContentProtection(true);
  if (options.title) win.on('page-title-updated', event => event.preventDefault());
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', event => event.preventDefault());
  wc.on('will-redirect', event => event.preventDefault());
  wc.on('will-attach-webview', event => event.preventDefault());
  const permitted = (source, permission) => source === wc && !win.isDestroyed() && win.isFocused() &&
    ((isSnap(label) && permission === 'clipboard-read') ||
      (label === 'quick-chat' && permission === 'clipboard-sanitized-write'));
  partition.setPermissionCheckHandler(permitted);
  partition.setPermissionRequestHandler((source, permission, callback) => callback(permitted(source, permission)));
  partition.protocol.handle('microthings', request => serve(request, join(app.getAppPath(), 'dist'), record, backend));
  win.on('close', event => {
    if (stopping) return;
    if (label === 'main') {
      event.preventDefault();
      if (tray) win.hide();
      else app.quit();
    } else if (isSnap(label)) {
      event.preventDefault();
      if (onWindows) dismissSnap();
      else void notify('closeSnap');
    }
  });
  win.once('closed', () => {
    record.media.clear();
    record.streams.clear();
    windows.delete(label);
    senders.delete(wc);
    partition.protocol.unhandle('microthings');
    partition.setPermissionCheckHandler(null);
    partition.setPermissionRequestHandler(null);
  });
  try {
    await win.loadURL(origin + '/' + page);
    if (options.visible !== false && !win.isDestroyed()) windowAction(record, 'show');
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

function host(op, args, raw) {
  switch (op) {
    case 'create': return createWindow(args);
    case 'windows': return [...windows.keys()];
    case 'window': {
      const record = windows.get(args.label);
      const result = windowAction(record, args.action, args.value);
      if (onWindows && isSnap(args.label) && args.action === 'hide') deliver(record, 'snap-reset');
      return result;
    }
    case 'monitors': return screen.getAllDisplays().map(displayInfo);
    case 'shortcut': return handleShortcut(args, notify);
    case 'tray':
      if (args.visible && !tray) tray = createTray(profile.icon, restore);
      if (!args.visible && tray) {
        tray.destroy();
        tray = undefined;
      }
      return Boolean(tray);
    case 'autostart': return autostart(args.enabled);
    case 'dialog': return pick(args);
    case 'clipboard': return handleClipboard(args, raw);
    default: throw new Error('Неизвестная системная операция');
  }
}

function deliver(record, event, payload) {
  if (!record || record.win.isDestroyed()) return;
  record.win.webContents.send('desktop:event', event, payload);
}

function backendEvent(label, event, payload) {
  if (label === '*') {
    // Only the chat renderer displays a global shortcut hint.
    if (event === 'microchat-shortcut-changed') deliver(windows.get('quick-chat'), event, payload);
    return;
  }
  const record = windows.get(label);
  if (!record) return;
  if (event.startsWith('channel:')) {
    const id = record.streams.get(Number(event.slice(8)));
    if (id === undefined) return;
    event = 'channel:' + id;
  }
  if (event === 'microthings-private:capture-recording-finished') grantMedia(record, payload);
  deliver(record, event, payload);
}

function sender(event) {
  if (stopping) throw new Error('Приложение завершает работу');
  return checkSender(senders.get(event.sender), event);
}

// Synchronous bootstrap is strictly a local lookup. It must precede theme-init.js.
ipcMain.on('desktop:init', event => {
  try { event.returnValue = sender(event).init; }
  catch { event.returnValue = null; }
});

// Electron logs rejected IPC handlers, including private paths and provider errors.
// Return native errors only to their caller and reject inside the isolated preload.
ipcMain.handle('desktop:invoke', async (event, command, args) => {
  try {
    return { value: await invoke(event, command, args) };
  } catch (error) {
    return { error: error.message || 'Ошибка нативной операции' };
  }
});

function finishSnapCrop(cancelOwner = false) {
  const request = snapCrop;
  if (!request) return;
  snapCrop = undefined;
  for (const peer of request.peers) deliver(peer, 'snap-screen-image-end', { id: request.id });
  if (cancelOwner) deliver(request.owner, 'snap-screen-image-end', { id: request.id });
}

function isSnapCropImage(image, width, height) {
  const prefix = 'data:image/png;base64,';
  if (typeof image !== 'string' || image.length > 32 * 1024 * 1024 || !image.startsWith(prefix) ||
      !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 4 || height < 4 || width * height > 32 * 1024 * 1024) return false;
  const header = Buffer.from(image.slice(prefix.length, prefix.length + 32), 'base64');
  return header.length === 24 && header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
    header.readUInt32BE(8) === 13 && header.toString('ascii', 12, 16) === 'IHDR' &&
    header.readUInt32BE(16) === width && header.readUInt32BE(20) === height;
}

function handleSnapCrop(record, { action, id, image, width, height }) {
  const { win, label } = record;
  if (!onWindows || !label.startsWith('micro-snap-overlay') || !win.isVisible()) return null;

  if (action === 'begin') {
    if (!win.isFocused()) return null;
    const peers = new Set([...windows.values()].filter(peer => peer !== record &&
      peer.label.startsWith('micro-snap-overlay') && !peer.win.isDestroyed() && peer.win.isVisible()));
    if (!peers.size) return null;
    finishSnapCrop(true);
    snapCrop = { id: ++snapCropId, owner: record, peers };
    for (const peer of peers) deliver(peer, 'snap-screen-image-begin', { id: snapCrop.id });
    return snapCrop.id;
  }

  const request = snapCrop;
  if (!request || request.id !== id || request.owner.win.isDestroyed() || !request.owner.win.isVisible()) return null;
  const peer = request.peers.has(record);
  if (action === 'cancel' && (record === request.owner || peer)) {
    finishSnapCrop(peer);
    if (peer) request.owner.win.focus();
  } else if (action === 'complete' && peer && win.isFocused()) {
    if (!isSnapCropImage(image, width, height)) {
      throw new Error('Недопустимый размер изображения с экрана');
    }
    finishSnapCrop();
    deliver(request.owner, 'snap-screen-image-complete', { id, image, width, height });
    request.owner.win.focus();
  }
  return null;
}

async function invoke(event, command, args = {}) {
  const record = sender(event);
  if (typeof command !== 'string' || !/^[a-z_0-9]{1,80}$/.test(command)) throw new Error('Неверная команда');
  if (command === 'copy_micro_snap_frame') {
    if (!isSnap(record.label) || !(args instanceof ArrayBuffer)) throw new Error('Недопустимый снимок');
    return backend.invoke(record.label, command, {}, Buffer.from(args));
  }
  if (!args || Object.getPrototypeOf(args) !== Object.prototype) throw new Error('Ожидались параметры команды');
  if (command === 'micro_snap_screen_image') return handleSnapCrop(record, args);
  let stream;
  if (command === 'generate_ai_response_stream') {
    if (record.label !== 'quick-chat' || !Number.isSafeInteger(args.onEvent)) throw new Error('Неверный канал');
    stream = ++streamId;
    record.streams.set(stream, args.onEvent);
    args.onEvent = stream;
  }
  try {
    // The Rust command allowlist is authoritative. Never merge caller fields
    // into the envelope or allow a renderer to name the calling window.
    const result = await backend.invoke(record.label, command, args);
    if (command === 'take_pending_capture_recording' || command === 'micromeet_get_meeting') grantMedia(record, result);
    return result;
  } finally {
    if (stream) record.streams.delete(stream);
  }
}

ipcMain.handle('desktop:emit', (event, name, payload) => {
  const allowed = recipients(sender(event).label, name);
  if (!payload || JSON.stringify(payload).length > 8192) throw new Error('Неверные данные события');
  if (name === 'utility-hub-theme-changed' && ['light', 'dark', 'system'].includes(payload.themeMode)) {
    themeMode = payload.themeMode;
  }
  for (const [label, target] of windows) if (allowed(label)) deliver(target, name, payload);
});

// This channel is private to the isolated preload and only receives trusted OS drops.
ipcMain.handle('desktop:drop', (event, paths) => {
  if (sender(event).label !== 'quick-chat' || !Array.isArray(paths) || paths.length > 128 ||
      paths.some(path => typeof path !== 'string' || !path)) throw new Error('Недопустимые файлы');
  return backend.system('drop', { paths });
});

ipcMain.handle('desktop:window', (event, action, width, height) => {
  const { label, win } = sender(event);
  if (action === 'close' && ['micro-capture', 'micro-meet', 'quick-chat'].includes(label)) return win.close();
  if (action === 'minimize' && onWindows && label === 'micro-capture') return win.minimize();
  if (action === 'size' && ['quick-chat', 'micro-capture'].includes(label) &&
      [width, height].every(value => Number.isInteger(value) && value > 0 && value <= 16384)) {
    return win.setContentSize(width, height);
  }
  throw new Error('Недопустимая операция окна');
});

async function start() {
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  child = spawn(profile.executable, [], {
    stdio: ['pipe', 'pipe', app.isPackaged ? 'ignore' : 'pipe'], windowsHide: true, env: { ...process.env, ...profile.env },
  });
  if (child.stderr) {
    // Surface only aggregate cadence counters, never AI data or user paths.
    const lines = require('node:readline').createInterface({ input: child.stderr });
    lines.on('line', line => {
      if (/^\[microCapture\]\[CAPTURE\]\[CADENCE\] output_fps=\d+; unique_source_fps=[\d.]+; repeated_frames=\d+; source_updates_dropped=\d+; coalesced_source_updates=\d+; capture_buffer_skips=\d+$/.test(line)) console.error(line);
    });
  }
  backend = transport(child, host, backendEvent, () => {
    if (!stopping) {
      console.error('Нет связи с нативным процессом microThings');
      app.quit();
    }
  });
  await backend.system('init');
  await createWindow({ label: 'main', title: 'microThings', width: 1400, height: 790,
    minWidth: 1200, minHeight: 650, center: true });
}

async function shutdown() {
  stopping = true;
  if (app.isReady()) globalShortcut.unregisterAll();
  const watchdog = setTimeout(() => {
    child?.kill();
    app.exit(1);
  }, 30000);
  try {
    await backend?.system('shutdown');
    child?.stdin.end();
  } catch {
    child?.kill();
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    tray?.destroy();
    app.exit(process.exitCode || 0);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('second-instance', restore);
  app.on('activate', restore);
  app.on('before-quit', event => {
    event.preventDefault();
    if (!stopping) void shutdown();
  });
  app.whenReady().then(start).catch(error => {
    if (!app.isPackaged) console.error(error.message);
    console.error('Не удалось запустить microThings');
    process.exitCode = 1;
    app.quit();
  });
}
