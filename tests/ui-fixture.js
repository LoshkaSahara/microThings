// Sandboxed test preload. Synthetic renderer data only, no native IPC.
const { contextBridge } = require('electron');
const expose = (key, value) => contextBridge.exposeInMainWorld(key, value);
const themeMode = process.argv.includes('--ui-dark') ? 'dark' : 'light';
const meeting = process.argv.includes('--ui-meeting') ? {
  id:'sample', title:'Обсуждение плана выпуска и проверка интерфейса всех мини-приложений',
  startedAtMs:Date.UTC(2026, 11, 10, 12), durationSec:120, status:'ready',
  tags:['Проверка интерфейса'], people:['Тестовый участник'], tracks:[],
  transcript:[{tStartSec:0, speaker:'me', text:'Проверим список встреч и вкладки.'}],
  steps:[],
} : null;
const interactions = process.argv.includes('--ui-interactions');
const controls = process.argv.includes('--ui-controls');
const meetings = meeting ? [meeting] : [];
if (interactions && meeting) meetings.push({
  ...meeting, id:'second', title:'Вторая встреча', startedAtMs:meeting.startedAtMs - 60000,
  tags:['План'], people:['Второй участник'], transcript:[],
});
const tags = meetings.flatMap(item => item.tags);
if (interactions) for (let i=1; i<=24; i++) tags.push('Тег '+i);
let holdNext, pending, saves = 0;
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
  async invoke(name, args) {
    if (interactions && holdNext === name) {
      holdNext = null;
      await new Promise((resolve,reject) => { pending = {resolve,reject}; });
    }
    switch (name) {
      case 'open_quick_chat': chatRequests++; break;
      case 'load_settings': return {
        themeMode, darkTheme:themeMode==='dark', providers:[], quickChat:{theme:'system'},
        ...(controls && document.querySelector('#quick-chat') ? {
          commands:[{id:'sample', name:'Пример', prompt:'Проверка', scope:'message'}],
          providers:[{id:'local',type:'claude',models:['test-model']}],
          quickChat:{theme:'system',defaultModel:'local::test-model'},
        } : {}),
      };
      case 'save_settings': saves++; break;
      case 'micromeet_list_meetings': return meetings;
      case 'micromeet_get_meeting': return meetings.find(item => item.id === args.id);
      case 'micromeet_search': return meetings.filter(item => item.title.includes(args.query));
      case 'micromeet_list_registries': return {tags:tags.map(value => ({value,count:1})),people:[]};
      case 'micromeet_add_meeting_tag': {
        const item = meetings.find(m => m.id === args.id);
        if (!item.tags.includes(args.value)) item.tags.push(args.value);
        break;
      }
      case 'micromeet_delete_meeting': {
        const index = meetings.findIndex(m => m.id === args.id);
        if (index >= 0) meetings.splice(index,1);
        break;
      }
      case 'micromeet_remove_meeting_tag': {
        const item = meetings.find(m => m.id === args.id);
        item.tags = item.tags.filter(tag => tag !== args.value);
        break;
      }
      case 'micromeet_get_config': return {providers:[]};
      case 'micromeet_recording_status': return {recording:!meeting,meetingId:'fixture',startedAtMs:Date.now()};
      case 'list_capture_monitors': return [monitor];
      case 'capture_overlay_webview_ready': listeners.get('capture-selection-reset')?.(overlay); break;
      case 'list_audio_devices': return {capture:[],render:[]};
      default: return null;
    }
  },
});
expose('uiFixture', {
  dictate(payload) { listeners.get('microdictate-event')?.(payload); },
  holdNext(name) { holdNext = name; },
  held: () => Boolean(pending),
  release(fail = false) {
    if (fail) pending.reject(new Error('Тестовый сбой'));
    else pending.resolve();
    pending = null;
  },
  saves: () => saves,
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
