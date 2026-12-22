'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

if (process.isMainFrame) {
  const init = ipcRenderer.sendSync('desktop:init');
  if (init == null) throw new Error('Недопустимый источник IPC');
  for (const [name, value] of Object.entries(init)) {
    if (/^__(?:MICRO|UTILITY_HUB_)[A-Z_]+__$/.test(name)) contextBridge.exposeInMainWorld(name, value);
  }

  const handlers = new Map();
  function dispatch(name, payload) {
    for (const listener of handlers.get(name) || []) listener(payload);
  }
  ipcRenderer.on('desktop:event', (_event, name, payload) => dispatch(name, payload));

  // Never expose the IPC event, ipcRenderer, a system command, or arbitrary
  // channel names to the renderer. The main process authenticates each call.
  contextBridge.exposeInMainWorld('microThings', {
    async invoke(command, args) {
      const reply = await ipcRenderer.invoke('desktop:invoke', command, args);
      if (reply.error) throw new Error(reply.error);
      return reply.value;
    },
    emit: (name, payload) => ipcRenderer.invoke('desktop:emit', name, payload),
    listen(name, callback) {
      if (typeof name !== 'string' || typeof callback !== 'function') throw new TypeError('Неверный обработчик');
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(callback);
      return () => {
        const listeners = handlers.get(name);
        listeners?.delete(callback);
        if (!listeners?.size) handlers.delete(name);
      };
    },
    close: () => ipcRenderer.invoke('desktop:window', 'close'),
    ...(process.platform === 'win32' && location.pathname === '/microcapture.html' ? {
      minimize: () => ipcRenderer.invoke('desktop:window', 'minimize'),
    } : {}),
    setSize: (width, height) => ipcRenderer.invoke('desktop:window', 'size', width, height),
  });

  if (location.pathname === '/chat.html') {
    for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
      window.addEventListener(type, async event => {
        if (!event.isTrusted || !event.dataTransfer?.types.includes('Files')) return;
        event.preventDefault();
        if (type !== 'drop') {
          dispatch('file-drop', { type: type.slice(4) });
          return;
        }
        try {
          const paths = Array.from(event.dataTransfer.files, file => webUtils.getPathForFile(file)).filter(Boolean);
          await ipcRenderer.invoke('desktop:drop', paths);
          dispatch('file-drop', { type: 'drop', paths });
        } catch {
          dispatch('file-drop', { type: 'leave' });
        }
      }, true);
    }
  }
}
