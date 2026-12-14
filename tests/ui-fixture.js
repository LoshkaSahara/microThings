// Sandboxed test preload. Synthetic renderer data only, no native IPC.
const { contextBridge } = require('electron');
const expose = (key, value) => contextBridge.exposeInMainWorld(key, value);
const themeMode = process.argv.includes('--ui-dark') ? 'dark' : 'light';
const monitor = { name:'fixture', scaleFactor:devicePixelRatio,
  size:{width:Math.round(innerWidth * devicePixelRatio),height:Math.round(innerHeight * devicePixelRatio)} };
const overlay = {monitorName:monitor.name, overlayLabel:'capture-overlay', sessionId:1, showHud:true};
expose('__UTILITY_HUB_THEME_MODE__', themeMode);
expose('__MICROCAPTURE_THEME_MODE__', themeMode);
expose('__MICROCAPTURE_INITIAL_THEME__', themeMode);
expose('__MICROCAPTURE_OVERLAY_INIT__', overlay);
expose('__MICROSNAP_INIT__', {mode:'prewarm'});
let chatRequests = 0;
const listeners = new Map();
expose('microThings', {
  listen(name, fn) {
    listeners.set(name, fn);
    return () => listeners.delete(name);
  },
  async emit() {},
  async invoke(name) {
    switch (name) {
      case 'open_quick_chat': chatRequests++; break;
      case 'load_settings': return {themeMode, darkTheme:themeMode==='dark', providers:[], quickChat:{theme:'system'}};
      case 'micromeet_list_meetings': return [];
      case 'micromeet_list_registries': return {tags:[],people:[]};
      case 'micromeet_get_config': return {providers:[]};
      case 'micromeet_recording_status': return {recording:true,meetingId:'fixture',startedAtMs:Date.now()};
      case 'list_capture_monitors': return [monitor];
      case 'capture_overlay_webview_ready': listeners.get('capture-selection-reset')?.(overlay); break;
      case 'list_audio_devices': return {capture:[],render:[]};
      default: return null;
    }
  },
});
expose('uiFixture', {
  chatRequests: () => chatRequests,
  start() {
    listeners.get('microdictate-event')?.({kind:'recording'});
    if (listeners.has('snap-start')) {
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 500;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#89b4fa';
      ctx.fillRect(0,0,800,500);
      listeners.get('snap-start')({mode:'editor', screenshot:canvas.toDataURL()});
    }
  },
});
