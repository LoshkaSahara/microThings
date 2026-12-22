'use strict';

const { app, clipboard, ClipboardItem, dialog, globalShortcut, Menu, nativeImage, screen, Tray } = require('electron');
const { existsSync, mkdirSync, writeFileSync, unlinkSync } = require('node:fs');
const { dirname, join, isAbsolute } = require('node:path');
const windows = process.platform === 'win32';

function profiles() {
  const base = app.getPath('home');
  const id = 'com.utilityhub.desktop';
  const portable = app.isPackaged && existsSync(join(dirname(process.execPath), 'portable.flag'));
  const dev = process.env.MICRO_TEST_PROFILE;
  const build = dev && process.env.GITHUB_ACTIONS === 'true' ? 'target/release' : 'target/debug';
  const local = !app.isPackaged ? (dev && isAbsolute(dev) ? dev : join(app.getAppPath(), 'test-results', 'dev-profile'))
    : portable ? join(dirname(process.execPath), 'data') : null;
  const linux = process.platform === 'linux';
  const config = local || join(app.getPath('appData'), id);
  const data = local || (linux ? join(process.env.XDG_DATA_HOME || join(base, '.local', 'share'), id) : config);
  const cache = local ? join(local, 'cache') : join(linux ? process.env.XDG_CACHE_HOME || join(base, '.cache')
    : windows ? process.env.LOCALAPPDATA || app.getPath('appData') : join(base, 'Library', 'Caches'), id);
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'src-tauri');
  const chromium = join(local || app.getPath('appData'), 'microThings-Electron');
  mkdirSync(chromium, { recursive: true, mode: 0o700 });
  app.setPath('userData', chromium);
  return {
    icon: join(resources, app.isPackaged ? 'icon.png' : 'icons/icon.png'),
    executable: join(resources, app.isPackaged ? '' : build, windows ? 'microthings.exe' : 'microthings'),
    env: { MICRO_CONFIG_DIR: config, MICRO_DATA_DIR: data, MICRO_CACHE_DIR: cache, MICRO_RESOURCE_DIR: resources },
  };
}

function autostart(enabled) {
  // A development run must never register the local Electron executable on login.
  if (!app.isPackaged) {
    if (enabled === true) throw new Error('Автозапуск доступен после установки');
    return false;
  }
  if (process.platform !== 'linux') {
    if (typeof enabled === 'boolean') app.setLoginItemSettings({ openAtLogin: enabled, name: 'microThings' });
    return app.getLoginItemSettings({ name: 'microThings' }).openAtLogin;
  }
  const folder = join(app.getPath('appData'), 'autostart');
  const file = join(folder, 'microThings.desktop');
  if (enabled === true) {
    if (!/^[/a-zA-Z0-9._ -]+$/.test(process.execPath)) throw new Error('Недопустимый путь запуска');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(file, '[Desktop Entry]\nType=Application\nName=microThings\nExec="' + process.execPath + '"\n', { mode: 0o600 });
  } else if (enabled === false && existsSync(file)) unlinkSync(file);
  return existsSync(file);
}

function displayInfo(display) {
  const { bounds, scaleFactor, id } = display;
  const size = { width: Math.round(bounds.width * scaleFactor), height: Math.round(bounds.height * scaleFactor) };
  const position = windows ? screen.dipToScreenPoint(bounds)
    : { x: Math.round(bounds.x * scaleFactor), y: Math.round(bounds.y * scaleFactor) };
  return { name: String(id), primary: id === screen.getPrimaryDisplay().id, size, position, scaleFactor };
}

function windowAction(record, action, value) {
  if (!record) throw new Error('Окно уже закрыто');
  const { win } = record;
  const display = () => screen.getDisplayMatching(win.getBounds());
  switch (action) {
    case 'show':
      if (windows && record.label === 'micro-capture' && win.isMinimized()) win.restore();
      if (windows && record.label === 'capture-controls') {
        const { workArea } = display();
        const { x, y, width, height } = win.getBounds();
        win.setBounds({
          x: Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - width)),
          y: Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - height)),
          width, height,
        });
        win.setIgnoreMouseEvents(false);
        win.setAlwaysOnTop(true, 'screen-saver');
        win.show();
        win.moveTop();
        return;
      }
      return record.focused === false ? win.showInactive() : win.show();
    case 'show_inactive': return win.showInactive();
    case 'set_snap_bounds': {
      if (!windows || !record.label.startsWith('micro-snap-overlay')) throw new Error('Недопустимое окно захвата');
      // Rust sends the physical bounds returned by the monitors operation.
      // Reuse the matching display's DIP bounds instead of scaling a rectangle
      // across displays or against the window's previous monitor.
      const target = screen.getAllDisplays().find(candidate => {
        const { position, size } = displayInfo(candidate);
        return position.x === value.x && position.y === value.y &&
          size.width === value.width && size.height === value.height;
      });
      if (!target) throw new Error('Экран захвата больше недоступен');
      return win.setBounds(target.bounds);
    }
    case 'hide': return win.hide();
    case 'close': return win.close();
    case 'destroy': return win.destroy();
    case 'unminimize': if (win.isMinimized()) win.restore(); return;
    case 'center': return win.center();
    case 'set_focus':
      if (['main', 'quick-chat', 'micro-meet', 'micro-capture'].includes(record.label)) {
        if (win.isMinimized()) win.restore();
        if (!win.isVisible()) win.show();
        try { win.moveTop(); } catch { /* The window manager may not support raising. */ }
      }
      win.focus();
      if (record.label === 'quick-chat') win.webContents.focus();
      return;
    case 'is_focused': return win.isFocused();
    case 'is_visible': return win.isVisible();
    case 'set_ignore_cursor_events': return win.setIgnoreMouseEvents(value);
    case 'set_content_protected': return win.setContentProtection(value);
    case 'handle': {
      const handle = win.getNativeWindowHandle();
      return handle.length === 8 ? Number(handle.readBigUInt64LE()) : handle.readUInt32LE();
    }
    case 'scale_factor': return display().scaleFactor;
    case 'current_monitor': return displayInfo(display());
    case 'set_position': {
      const scale = display().scaleFactor;
      const { x, y } = windows ? screen.screenToDipPoint(value)
        : { x: Math.round(value.x / scale), y: Math.round(value.y / scale) };
      win.setPosition(x, y);
      return;
    }
    case 'set_size': {
      const scale = display().scaleFactor;
      win.setContentSize(Math.round(value.width / scale), Math.round(value.height / scale));
      return;
    }
    case 'outer_size':
    case 'inner_size': {
      const [width, height] = action === 'outer_size' ? win.getSize() : win.getContentSize();
      const scale = display().scaleFactor;
      return { width: Math.round(width * scale), height: Math.round(height * scale) };
    }
    case 'outer_position': {
      const [x, y] = win.getPosition();
      const scale = display().scaleFactor;
      return windows ? screen.dipToScreenPoint({ x, y }) : { x: Math.round(x * scale), y: Math.round(y * scale) };
    }
    default: throw new Error('Неизвестная операция окна');
  }
}

async function pick({ save, multiple, directory, title, defaultPath, filters }) {
  const options = {};
  if (title) options.title = title;
  if (defaultPath) options.defaultPath = defaultPath;
  if (filters?.length) options.filters = filters;
  if (save) {
    const { canceled, filePath } = await dialog.showSaveDialog(options);
    return canceled ? [] : [filePath];
  }
  options.properties = directory ? ['openDirectory'] : multiple ? ['openFile', 'multiSelections'] : ['openFile'];
  return (await dialog.showOpenDialog(options)).filePaths;
}

function handleClipboard({ action, text, width, height }, raw) {
  if (action === 'read') return clipboard.readText();
  if (action === 'write') return clipboard.writeText(text);
  if (action !== 'image' || width <= 0 || height <= 0 || width * height * 4 !== raw.length) {
    throw new Error('Некорректный формат буфера обмена');
  }
  // Chromium nativeImage bitmaps are premultiplied BGRA.
  for (let i = 0; i < raw.length; i += 4) {
    const red = raw[i];
    const alpha = raw[i + 3] / 255;
    raw[i] = Math.round(raw[i + 2] * alpha);
    raw[i + 1] = Math.round(raw[i + 1] * alpha);
    raw[i + 2] = Math.round(red * alpha);
  }
  const image = nativeImage.createFromBitmap(raw, { width, height });
  if (image.isEmpty()) throw new Error('Не удалось создать изображение');
  return clipboard.write([
    new ClipboardItem({ 'image/png': new Blob([image.toPNG()], { type: 'image/png' }) }),
  ]);
}

function handleShortcut({ action, shortcut }, notify) {
  const accelerator = shortcut.replace(/\barrow(up|down|left|right)\b/gi, '$1');
  if (action === 'is_registered') return globalShortcut.isRegistered(accelerator);
  if (action === 'unregister') {
    globalShortcut.unregister(accelerator);
    return true;
  }
  if (action !== 'register') throw new Error('Неизвестная операция');
  return globalShortcut.register(accelerator, async () => {
    await notify('shortcut', { shortcut, pressed: true });
    if (!windows) await notify('shortcut', { shortcut, pressed: false });
  });
}

function createTray(icon, restore) {
  const tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 20, height: 20 }));
  tray.setToolTip('microThings');
  tray.on('click', restore);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть microThings', click: restore },
    { label: 'Выход', click: () => app.quit() },
  ]));
  return tray;
}

module.exports = { profiles, autostart, displayInfo, windowAction, pick, handleClipboard, handleShortcut, createTray };
