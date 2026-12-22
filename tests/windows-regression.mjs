// Execute with Electron, never from a packaged build. This test harness owns
// its windows and a fresh synthetic profile. No remote debugging endpoint.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import http from 'node:http';
import { app, BrowserWindow, clipboard, globalShortcut, nativeImage } from 'electron';

assert.ok(!app.isPackaged && process.platform === 'win32');
const checkout = path.resolve(import.meta.dirname, '..');
app.setAppPath(checkout);
const dir = path.join(checkout,'test-results');
mkdirSync(dir,{recursive:true});
const root = mkdtempSync(path.join(dir,'electron-'));
process.env.MICRO_TEST_PROFILE = path.join(root,'data');
mkdirSync(process.env.MICRO_TEST_PROFILE);
const settings = {
  providers:[{id:'audit-synthetic-chat',name:'Synthetic',type:'openai-format',
    models:[{id:'audit-model',name:'Synthetic',enabled:true}]}],
  apps:{aiQuickChat:true,microRecord:true,microSnap:true,microMeet:true},
  shortcuts:{quickChat:'ctrl+alt+shift+f10',microSnap:'ctrl+alt+shift+f9'},quickChat:{captureSelection:false,defaultModel:'audit-model'},
  microRecord:{dimPercent:70},
  microMeet:{providers:[]},showTray:false,themeMode:'light'
};
const results = [];
const start=performance.now();
const captureViewport = new WeakMap();
app.on('web-contents-created',(_e,wc)=>{
  wc.on('preload-error',(_e,_path,error)=>console.error('preload error',error.message));
  wc.on('did-fail-load',(_e,code,text)=>console.error('load error',code,text));
  wc.on('console-message', (details, _level, legacyMessage) => {
    const message = details.message ?? legacyMessage;
    if (message?.startsWith('[microCapture][OVERLAY][READY]')) captureViewport.set(wc, message);
  });
});
async function page(suffix, matches = () => true) {
  const deadline=Date.now()+20000;
  do {
    const win=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL()==='microthings://app'+suffix && matches(w));
    if(win && !win.webContents.isLoading()){
      const wc=win.webContents;
      const client={
        win,
        eval: expression=>wc.executeJavaScript(expression),
        event: (name,payload)=>wc.send('desktop:event',name,payload),
        invoke(command,args={}) {return this.eval(`window.microThings.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`);}
      };
      if(await client.eval("typeof window.microThings?.invoke==='function'"))return client;
    }
    await new Promise(resolve=>setTimeout(resolve,100));
  }while(Date.now()<deadline);
  const states = BrowserWindow.getAllWindows().map(win => ({
    page: new URL(win.webContents.getURL() || 'about:blank').pathname,
    visible: win.isVisible(), focused: win.isFocused(), minimized: win.isMinimized(),
  }));
  throw new Error('Missing test page: ' + suffix + ' — ' + JSON.stringify(states));
}
async function until(predicate, description, timeout = 4000) {
  const deadline = Date.now() + timeout;
  do {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  throw new Error(description);
}
async function check(name, run) {
  try { const detail = await run(); results.push({name, status:'passed', detail}); return detail; }
  catch(error) { results.push({name,status:'failed',error:String(error)}); console.error('FAIL',name,String(error)); }
}
async function openPage(suffix, prepare = async () => {}) {
  let client;
  await check('Open ' + suffix, async () => {
    await prepare();
    client = await page(suffix);
  });
  if (client) return client;
  const unavailable = () => { throw new Error('Prerequisite failed: ' + suffix); };
  return {eval:unavailable, invoke:unavailable, event:unavailable, get win() { return unavailable(); }};
}
async function denied(client, command, args={}) {
  await assert.rejects(client.invoke(command,args), /Операция недоступна/);
}
function drag(win, start, end) {
  win.webContents.sendInputEvent({ type:'mouseMove', ...start });
  win.webContents.sendInputEvent({ type:'mouseDown', button:'left', clickCount:1, ...start });
  win.webContents.sendInputEvent({ type:'mouseMove', ...end });
  win.webContents.sendInputEvent({ type:'mouseUp', button:'left', clickCount:1, ...end });
}
async function dragCaptureViewport(debuggerClient, start, end) {
  const mouse = (type, point, button, buttons, clickCount = 0) =>
    debuggerClient.sendCommand('Input.dispatchMouseEvent', { type, ...point, button, buttons, clickCount });
  await mouse('mouseMoved', start, 'none', 0);
  await mouse('mousePressed', start, 'left', 1, 1);
  await mouse('mouseMoved', end, 'none', 1);
  await mouse('mouseReleased', end, 'left', 0, 1);
}
const requests = [];
const server = http.createServer(async (req,res) => {
  let body=''; for await (const chunk of req) body+=chunk;
  requests.push({url:req.url, body});
  if(req.url.endsWith('/models')) return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:'audit-model'}]}));
  const input = JSON.parse(body || '{}');
  if(input.messages?.at(-1)?.content==='Synthetic oversized response') {
    return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{message:{content:'x'.repeat(4*1024*1024+1)}}]}));
  }
  if(input.messages?.at(-1)?.content==='Synthetic unterminated SSE') {
    return res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+'x'.repeat(1024*1024+1));
  }
  if(input.stream) {
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.write(`data: ${JSON.stringify({choices:[{delta:{content:'Synthetic audit response'}}]})}\n\n`);
    return res.end('data: [DONE]\n\n');
  }
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{message:{content:'Synthetic audit response'}}]}));
});
// Bind before bootstrapping Electron. Never send test requests to an unrelated service.
await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
settings.providers[0].baseUrl = 'http://127.0.0.1:' + server.address().port;
writeFileSync(path.join(root,'data/settings.json'),JSON.stringify(settings));
// Exercise the real registered callback without depending on OS key injection
// in the hosted desktop session.
const register = globalShortcut.register;
let snapHotkey;
globalShortcut.register = function (accelerator, callback) {
  const registered = register.call(this, accelerator, callback);
  if (registered && accelerator.toLowerCase() === settings.shortcuts.microSnap) snapHotkey = callback;
  return registered;
};
createRequire(import.meta.url)('../electron/main.cjs');
async function run(){
await app.whenReady();
try {
  const main = await page('/index.html');
  globalShortcut.register = register;
  console.log('Hub ready ms', Math.round(performance.now()-start), 'working set KiB',app.getAppMetrics().reduce((n,p)=>n+p.memory.workingSetSize,0));
  if(process.argv.includes('--startup-only')) return;
  if(process.argv.includes('--inspect')) {
    console.log(JSON.stringify(await main.eval(`({label:'main', buttons:[...document.querySelectorAll('button')].map(e=>({text:e.innerText,title:e.title})), inputs:[...document.querySelectorAll('input,textarea')].map(e=>({id:e.id,type:e.type,placeholder:e.placeholder}))})`),null,2));
  } else {
    await check('portable settings use the synthetic profile',async()=>assert.equal((await main.invoke('load_settings')).providers[0].id,'audit-synthetic-chat'));
    await check('main cannot read meetings or use media export',async()=>{await denied(main,'micromeet_list_meetings');await denied(main,'create_export_session');});
    const snap = await openPage('/micro-snap.html');
    const dictate = await openPage('/dictate.html');
    await check('overlays cannot access keys, meetings, settings or audio',async()=>{
      for(const client of [snap,dictate]) for(const command of ['store_provider_api_key','micromeet_list_meetings','save_settings','microdictate_start','create_export_session']) await denied(client,command);
    });
    await check('raw snapshot protocol rejects other mini-apps',async()=>denied(main,'micro_snap_frame'));
    await check('Windows hub accepts focus and native movement', async () => {
      assert.ok(main.win.isFocusable() && main.win.isMovable() && main.win.isResizable());
      assert.equal(dictate.win.isFocusable(), false);
      assert.ok(globalShortcut.isRegistered(settings.shortcuts.quickChat));
    });
    await check('Snap hotkey captures the desktop and copies the selected pixels', async () => {
      assert.equal(typeof snapHotkey, 'function', 'Snap shortcut was not registered');
      await clipboard.clear();
      await snapHotkey();
      const live = await page('/micro-snap.html', win => win.isVisible() && win.isFocused());
      try {
        await until(() => live.eval("document.hasFocus() && document.querySelector('#source-image').width > 0"), 'Missing frozen frame');
        const bounds = await live.eval(`(() => {
          const canvas = document.querySelector('#source-image');
          return { width: canvas.width / innerWidth, height: canvas.height / innerHeight };
        })()`);
        drag(live.win, { x:24, y:96 }, { x:120, y:168 });
        await until(() => live.eval("!document.querySelector('#selection-region').hidden && document.querySelector('#selection-reveal').width > 0"), 'Snap did not select a region');
        const expected = await live.eval(`(() => {
          const canvas = document.querySelector('#selection-reveal');
          return { width:canvas.width, height:canvas.height,
            pixel:[...canvas.getContext('2d').getImageData(0,0,1,1).data] };
        })()`);
        assert.ok(Math.abs(expected.width - 96 * bounds.width) <= 1);
        assert.ok(Math.abs(expected.height - 72 * bounds.height) <= 1);
        live.win.webContents.sendInputEvent({type:'keyDown', keyCode:'Enter'});
        live.win.webContents.sendInputEvent({type:'keyUp', keyCode:'Enter'});
        await until(() => !live.win.isVisible(), 'Snap did not complete');
        const item = (await clipboard.read()).find(entry => entry.types.includes('image/png'));
        assert.ok(item, 'Snap did not copy PNG');
        const image = nativeImage.createFromBuffer(Buffer.from(await (await item.getType('image/png')).arrayBuffer()));
        assert.deepEqual(image.getSize(), { width:expected.width, height:expected.height });
        const [r, g, b, a] = expected.pixel;
        assert.deepEqual([...image.toBitmap().subarray(0, 4)], [b, g, r, a]);
      } finally {
        if (live.win.isVisible()) await live.invoke('close_micro_snap');
        main.win.show();
      }
    });
    await check('Snap cancels a native selection without copying and reopens without the previous crop', async () => {
      const marker = 'Snap clipboard before cancellation';
      await clipboard.writeText(marker);
      for (const selectFirst of [true, false]) {
        await snapHotkey();
        const live = await page('/micro-snap.html', win => win.isVisible() && win.isFocused());
        try {
          await until(() => live.eval("document.hasFocus() && document.querySelector('#source-image').width > 0"),
            'Snap did not receive a new frozen frame');
          assert.equal(await live.eval("document.querySelector('#selection-region').hidden"), true);
          if (selectFirst) {
            drag(live.win, { x:24, y:96 }, { x:120, y:168 });
            await until(() => live.eval("!document.querySelector('#selection-region').hidden"), 'Snap did not select a region');
          }
        } finally {
          // Wait for the backend to release the native session before reopening.
          await live.invoke('close_micro_snap');
          main.win.show();
        }
        assert.equal(live.win.isVisible(), false);
        assert.equal(await clipboard.readText(), marker);
      }
    });
    if (process.env.GITHUB_ACTIONS === 'true') {
      for (const keyCode of ['Escape', 'Enter', 'unresponsive']) {
        await check('Snap recovery: ' + keyCode, async () => {
          const {win} = snap;
          assert.ok(win.isFocusable());
          const screenshot = await snap.eval(`(() => {
            const canvas = document.createElement('canvas');
            canvas.width = 300;
            canvas.height = 150;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#123456';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            return canvas.toDataURL();
          })()`);
          try {
            snap.event('snap-start', {mode:keyCode === 'Enter' ? 'editor' : 'select', screenshot});
            win.show();
            if (keyCode === 'unresponsive') {
              win.emit('unresponsive');
              assert.equal(win.isVisible(), false);
              return;
            }
            win.focus();
            await until(() => snap.eval("document.hasFocus() && document.querySelector('#snap-root').style.visibility === 'visible'"), 'Snap did not receive focus');
            if (keyCode === 'Enter') {
              await until(() => snap.eval("!document.querySelector('#selection-region').hidden"), 'Missing selection');
              await clipboard.clear();
            }
            win.webContents.sendInputEvent({type:'keyDown', keyCode});
            win.webContents.sendInputEvent({type:'keyUp', keyCode});
            await until(() => !win.isVisible(), 'Snap stayed open after ' + keyCode);
            if (keyCode === 'Enter') {
              const item = (await clipboard.read()).find(entry => entry.types.includes('image/png'));
              assert.ok(item, 'Snap did not place an image on the clipboard');
              const png = await item.getType('image/png');
              const image = nativeImage.createFromBuffer(Buffer.from(await png.arrayBuffer()));
              assert.deepEqual(image.getSize(), {width:300,height:150});
              // Windows nativeImage bitmaps use BGRA byte order.
              assert.deepEqual([...image.toBitmap().subarray(0, 4)], [0x56, 0x34, 0x12, 0xff]);
            }
          } finally { win.hide(); main.win.show(); }
        });
      }
    }
    const chat = await openPage('/chat.html', async () => {
      await main.invoke('open_quick_chat');
    });
    await check('direct chat launch is focusable and visible', async () => {
      await until(() => chat.win.isVisible() && chat.win.isFocusable(), 'Chat stayed hidden');
    });
    await check('chat cannot read meeting data or export media',async()=>{await denied(chat,'micromeet_list_meetings');await denied(chat,'create_export_session');await denied(chat,'store_provider_api_key');});
    await check('chat cannot replace provider settings',async()=>{
      const next = structuredClone(settings);next.providers=[];next.quickChat.defaultModel='audit-model';
      await chat.invoke('save_settings',{settings:next});
      assert.equal((await main.invoke('load_settings')).providers[0].id,'audit-synthetic-chat');
      assert.equal((await chat.invoke('load_settings')).microMeet,undefined);
    });
    await check('MicroChat response through native IPC and local mock',async()=>{
      const answer=await chat.invoke('generate_ai_response',{providerId:'audit-synthetic-chat',modelId:'audit-model',messages:[{role:'user',content:'Synthetic question',images:[],documents:[]}]});
      assert.equal(answer,'Synthetic audit response');
      assert.equal(requests.length,1);
    });
    await check('MicroChat SSE channel and synthetic image/text attachments',async()=>{
      const events=await chat.eval(`(async()=>{const events=[];const id=900;const off=window.microThings.listen('channel:'+id,message=>events.push(message));try{await window.microThings.invoke('generate_ai_response_stream',{providerId:'audit-synthetic-chat',modelId:'audit-model',thinkingMode:'off',messages:[{role:'user',content:'Synthetic attachments',images:[{name:'fixture.png',mimeType:'image/png',dataBase64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0yYAAAAASUVORK5CYII='}],documents:[{name:'fixture.txt',mimeType:'text/plain',dataBase64:btoa('Synthetic document text')}]}],onEvent:id});await new Promise(r=>setTimeout(r,50));return events;}finally{off()}})()`);
      assert.ok(JSON.stringify(events).includes('Synthetic audit response'));
      assert.ok(requests.at(-1).body.includes('Synthetic document text'));
      assert.ok(requests.at(-1).body.includes('data:image/png;base64,'));
    });
    await check('MicroChat UI renders a streamed synthetic answer',async()=>{
      await chat.eval(`(()=>{const select=document.querySelector('#model-select');select.value='audit-synthetic-chat::audit-model';select.dispatchEvent(new Event('change',{bubbles:true}));const input=document.querySelector('#user-message');input.value='Synthetic UI question';input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#send-message').click();})()`);
      const deadline=Date.now()+5000;
      let rendered=false;
      do { rendered=await chat.eval(`document.body.innerText.includes('Synthetic audit response')`); if(rendered)break; await new Promise(r=>setTimeout(r,100)); } while(Date.now()<deadline);
      assert.ok(rendered,'No streamed answer rendered in the actual chat DOM');
    });
    await check('chat refuses an unselected file attachment',async()=>{
      await assert.rejects(chat.invoke('get_image_preview',{path:path.join(root,'unselected.png')}),/Отказано/);
    });
    await check('provider response exceeding four MiB is rejected',async()=>{
      await assert.rejects(chat.invoke('generate_ai_response',{providerId:'audit-synthetic-chat',modelId:'audit-model',messages:[{role:'user',content:'Synthetic oversized response',images:[],documents:[]}]}),/превышает допустимый размер/);
    });
    await check('unterminated SSE frame exceeding one MiB is rejected',async()=>{
      await assert.rejects(chat.eval(`(async()=>{const id=901;const off=()=>{};try{return await window.microThings.invoke('generate_ai_response_stream',{providerId:'audit-synthetic-chat',modelId:'audit-model',thinkingMode:'off',messages:[{role:'user',content:'Synthetic unterminated SSE',images:[],documents:[]}],onEvent:id});}finally{off()}})()`),/превышает допустимый размер/);
    });
    await check('aggregate chat history limit rejects before network request',async()=>{
      const before=requests.length;
      await assert.rejects(chat.invoke('generate_ai_response',{providerId:'audit-synthetic-chat',modelId:'audit-model',messages:Array.from({length:5},()=>({role:'user',content:'x'.repeat(450000),images:[],documents:[]}))}),/Общий текст запроса/);
      assert.equal(requests.length,before);
    });
    await check('dictation error text is displayed without interpreting HTML',async()=>{
      const message='<img src=x onerror=alert(1)>Synthetic limit';
      dictate.event('microdictate-event',{kind:'error',message});
      await new Promise(resolve=>setTimeout(resolve,100));
      assert.equal(await dictate.eval(`document.querySelector('[data-part="err"] .w-label').textContent`),message);
      assert.equal(await dictate.eval(`document.querySelectorAll('[data-part="err"] img').length`),0);
    });
    await check('forged frontend drag-drop never grants file access',async()=>{
      await assert.rejects(chat.invoke('drop',{paths:[path.join(root,'unselected.png')]}));
      await assert.rejects(chat.invoke('get_image_preview',{path:path.join(root,'unselected.png')}),/Отказано/);
    });
    const meet = await openPage('/micromeet.html', () => main.invoke('open_micro_meet'));
    await check('MicroMeet empty synthetic database and search',async()=>{assert.deepEqual(await meet.invoke('micromeet_list_meetings'),[]);assert.deepEqual(await meet.invoke('micromeet_search',{query:"' OR 1=1 --"}),[]);});
    await check('MicroMeet cannot change keys, storage or capture',async()=>{
      await denied(meet,'store_provider_api_key'); await denied(meet,'start_region_recording');
      await assert.rejects(meet.invoke('micromeet_save_config',{patch:{storageDir:root}}),/только модели/);
    });
    await check('MicroMeet events are confined to meeting windows',async()=>{
      for(const client of [meet,chat]) await client.eval(`(async()=>{window.__auditMeetingEvents=[];window.microThings.listen('microthings-private:micromeet-event',e=>window.__auditMeetingEvents.push(e))})()`);
      await meet.invoke('micromeet_regenerate_summary',{id:'00000000-0000-4000-8000-000000000001'});
      await new Promise(r=>setTimeout(r,100));
      assert.ok((await meet.eval('window.__auditMeetingEvents.length'))>0);
      assert.equal(await chat.eval('window.__auditMeetingEvents.length'),0);
    });
    await check('asset protocol does not expose meeting DB or settings',async()=>{
      for(const file of ['data/settings.json','data/micromeet/meetings.db']) {
        const status=await chat.eval(`fetch('microthings://app/media?path='+encodeURIComponent(${JSON.stringify(path.join(root,file))})).then(r=>r.status).catch(()=>403)`);
        assert.ok(status===403 || status===404, `Private file returned ${status}`);
      }
    });
    await check('audio device enumeration',async()=>{
      const devices = await main.invoke('list_audio_devices');
      assert.ok(Array.isArray(devices.capture) && Array.isArray(devices.render));return {captureCount:devices.capture.length,renderCount:devices.render.length};
    });
    await check('shortcuts update and restore',async()=>{
      assert.equal(await main.invoke('set_quick_chat_shortcut',{shortcut:'ctrl+alt+shift+f11'}),'ctrl+alt+shift+f11');
      assert.equal(await main.invoke('set_quick_chat_shortcut',{shortcut:settings.shortcuts.quickChat}),settings.shortcuts.quickChat);
    });
    await check('unknown command fails closed',async()=>await denied(main,'unregistered_security_probe'));
    const record = await openPage('/microcapture.html', () => main.invoke('open_micro_capture'));
    await check('Record minimizes and restores the same editor', async () => {
      assert.equal(await main.eval("typeof window.microThings.minimize"), 'undefined');
      await record.eval(`(() => {
        const button = document.querySelector('[data-action="minimize"]');
        if (button.hidden || !button.getClientRects().length) throw new Error('Missing Minimize button');
        window.__editorState = 'same-editor';
        button.click();
      })()`);
      await until(() => record.win.isMinimized(), 'Editor did not minimize');
      await main.invoke('open_micro_capture');
      await until(() => !record.win.isMinimized() && record.win.isVisible(), 'Hub did not restore the editor');
      assert.equal(await record.eval('window.__editorState'), 'same-editor');
    });
    await check('Record selects, clears shade, pauses and restores editor with a playable recording', async () => {
      main.win.show();
      main.win.focus();
      await record.eval("window.microThings.minimize()");
      await main.invoke('open_capture_selection');
      const overlay = await page('/capture-overlay.html', win => win.isVisible());
      const isShaded = "getComputedStyle(document.querySelector('#screen-shade')).backdropFilter !== 'none'";
      const wc = overlay.win.webContents;
      let controls;
      try {
        // Drive the real pointer handlers and backend without relying on the
        // hosted Windows shell granting foreground activation to the overlay.
        wc.debugger.attach();
        await until(() => overlay.eval(`(${isShaded}) && !document.querySelector('#selection-hud').hidden`), 'Selection did not dim the desktop');
        try {
          await until(() => /\bready=true;/.test(captureViewport.get(wc)), 'Capture viewport did not become ready', 10000);
        } catch (error) {
          const selectionError = await overlay.eval("document.querySelector('#selection-error').textContent");
          throw new Error(`${error.message}: ${captureViewport.get(wc) || selectionError || 'no renderer diagnostic'}`);
        }
        // Select below the HUD in CSS coordinates, including on smaller viewports.
        const point = await overlay.eval(`(() => {
          const hud = document.querySelector('#selection-hud').getBoundingClientRect();
          const y = Math.max(24, Math.ceil(hud.bottom) + 8);
          if (y + 96 >= innerHeight || innerWidth < 200) throw new Error('Viewport too small for capture fixture');
          return { x:24, y };
        })()`);
        await dragCaptureViewport(wc.debugger, point, { x:point.x + 16, y:point.y + 16 });
        await until(() => overlay.eval(`(${isShaded}) && !document.querySelector('#screen-shade').hidden &&
          document.querySelector('#selection-error').textContent.includes('слишком маленькая')`), 'Small selection did not restore the shade');
        await overlay.eval(`document.querySelectorAll('.audio-options input').forEach(input => {
          input.checked = false;
          input.dispatchEvent(new Event('change'));
        })`);
        await dragCaptureViewport(wc.debugger, point, { x:point.x + 160, y:point.y + 96 });
        await until(async () => {
          const state = await overlay.eval(`({
            active: document.querySelector('#selection-layer').classList.contains('is-recording'),
            error: document.querySelector('#selection-error').hidden ? '' : document.querySelector('#selection-error').textContent
          })`);
          assert.equal(state.error, '');
          return state.active;
        }, 'Recording did not start', 15000);
        controls = await page('/capture-controls.html', win => win.isVisible());
        const assertUnshaded = async () => {
          assert.equal(await overlay.eval(isShaded), false);
          assert.doesNotMatch(await overlay.eval("getComputedStyle(document.querySelector('#selection-box')).boxShadow"), /99999px/);
        };
        await assertUnshaded();
        await controls.eval("document.querySelector('#pause-recording').click()");
        await until(() => controls.eval("document.querySelector('#pause-recording').classList.contains('is-paused')"), 'Record did not pause');
        await assertUnshaded();
        await controls.eval("document.querySelector('#pause-recording').click()");
        await until(() => controls.eval("!document.querySelector('#pause-recording').classList.contains('is-paused')"), 'Record did not resume');
        // Deliberate sample duration for the real capture pipeline.
        await new Promise(resolve => setTimeout(resolve, 1200));
        await controls.eval("document.querySelector('#finish-recording').click()");
        await until(() => !record.win.isMinimized() && record.win.isVisible(), 'Recording did not restore the editor', 15000);
        await until(() => record.eval("document.querySelector('#recorded-video').readyState >= 1 && document.querySelector('#recorded-video').duration > 0"), 'No recording in the editor');
        await record.eval("document.querySelector('#preview-play').click()");
        await until(() => record.eval("document.querySelector('#recorded-video').currentTime > 0.1"), 'Recorded video did not play');
      } finally {
        if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
        if (controls && !controls.win.isDestroyed() && controls.win.isVisible()) await controls.invoke('stop_region_recording');
        else if (overlay.win.isVisible()) await overlay.invoke('cancel_capture_selection');
      }
    });
    await check('Record starts a fresh selection after stop and can cancel it without changing the clip', async () => {
      const videoSource = await record.eval("document.querySelector('#recorded-video').currentSrc");
      assert.ok(videoSource, 'Prerequisite failed: the previous capture must be loaded');
      await main.invoke('open_capture_selection');
      const overlay = await page('/capture-overlay.html', win => win.isVisible());
      try {
        await until(() => overlay.eval(`(() => {
          const shade = document.querySelector('#screen-shade');
          return !shade.hidden && getComputedStyle(shade).backdropFilter !== 'none' &&
            !document.querySelector('#selection-hud').hidden && document.querySelector('#selection-box').hidden;
        })()`), 'The next selection did not restore dimming or clear the previous region');
        await overlay.eval("document.querySelector('#cancel-selection').click()");
        await until(() => !overlay.win.isVisible(), 'Record selection did not close');
        assert.equal(await record.eval("document.querySelector('#recorded-video').currentSrc"), videoSource);
      } finally {
        if (overlay.win.isVisible()) await overlay.invoke('cancel_capture_selection');
      }
    });
    await check('renderer isolation and cross-window theme updates', async()=>{
      const clients = [chat, meet, record, snap];
      for (const client of [main, dictate, ...clients]) {
        assert.ok(await client.eval("typeof require==='undefined' && typeof process==='undefined' && typeof window.microThings.system==='undefined'"));
      }
      await assert.rejects(chat.eval("window.microThings.emit('utility-hub-theme-changed',{themeMode:'dark'})"), /недоступно/);
      for (const theme of ['dark','light']) {
        const payload = {themeMode:theme,darkTheme:theme==='dark',quickChatTheme:'system'};
        await main.eval(`window.microThings.emit('utility-hub-theme-changed',${JSON.stringify(payload)})`);
        for (const client of clients) {
          await until(() => client.eval('document.documentElement.dataset.theme').then(value => value === theme),
            `Theme did not reach ${new URL(client.win.webContents.getURL()).pathname}: ${theme}`);
        }
      }
    });
    await check('concurrent export sessions have unique directories',async()=>{
      const ids=await Promise.all(Array.from({length:20},()=>record.invoke('create_export_session')));
      assert.equal(new Set(ids).size,20);
      for(const sessionId of ids) await record.invoke('discard_export_session',{sessionId});
    });
    let frames;
    await check('Synthetic video frames', async () => { frames = await record.eval(`(()=>{const canvas=document.createElement('canvas');canvas.width=320;canvas.height=240;const ctx=canvas.getContext('2d');const jpg=[],png=[];for(let i=0;i<6;i++){ctx.fillStyle=['#ffffff','#dd3333','#33aa33','#3333dd','#dddd33','#33dddd'][i];ctx.fillRect(0,0,320,240);ctx.fillStyle='#111111';ctx.fillText('Synthetic frame '+i,20,40);jpg.push(canvas.toDataURL('image/jpeg',.9).split(',')[1]);png.push(canvas.toDataURL('image/png').split(',')[1]);}return{jpg,png};})()`); });
    const mp4=path.join(root,'data/recordings/native-fixture.mp4');
    await check('MP4 export through native Media Foundation',async()=>{
      await fs.mkdir(path.dirname(mp4),{recursive:true});
      await fs.writeFile(mp4,'Synthetic previous recording');
      const sessionId=await record.invoke('create_export_session');
      await record.invoke('write_export_frame_batch',{sessionId,startIndex:0,frames:frames.jpg});
      await record.invoke('finish_mp4_export',{sessionId,outputPath:mp4,width:320,height:240,fps:10,frameCount:6,qualityPreset:'medium'});
      assert.ok((await fs.stat(mp4)).size>1024);
    });
    await check('copy replaces an existing recording with exact original bytes',async()=>{
      const output=path.join(root,'data/recordings/copy-fixture.mp4');
      await fs.writeFile(output,'Synthetic previous recording');
      await record.invoke('copy_original_recording',{sourcePath:mp4,outputPath:output});
      assert.deepEqual(await fs.readFile(output),await fs.readFile(mp4));
    });
    await check('MP4 chunk upload and finalization preserve exact bytes',async()=>{
      const bytes=await fs.readFile(mp4);
      const sessionId=await record.invoke('create_export_session');
      await record.invoke('write_export_mp4_blob_chunk',{sessionId,chunkIndex:0,chunkBase64:bytes.toString('base64')});
      const output=path.join(root,'data/recordings/blob-fixture.mp4');
      await fs.writeFile(output,'Synthetic previous recording');
      await record.invoke('finish_media_recorder_mp4_export',{sessionId,outputPath:output,chunkCount:1,expectedSize:bytes.length,frameCount:6,fps:10,duration:.6,mimeType:'video/mp4'});
      assert.deepEqual(await fs.readFile(output),bytes);
    });
    await check('invalid MP4 finalization preserves an existing recording',async()=>{
      const output=path.join(root,'data/recordings/rejected-fixture.mp4');
      const previous=await fs.readFile(mp4);
      await fs.writeFile(output,previous);
      const sessionId=await record.invoke('create_export_session');
      const invalid=Buffer.alloc(2048,0x78);
      await record.invoke('write_export_mp4_blob_chunk',{sessionId,chunkIndex:0,chunkBase64:invalid.toString('base64')});
      await assert.rejects(record.invoke('finish_media_recorder_mp4_export',{sessionId,outputPath:output,chunkCount:1,expectedSize:invalid.length,frameCount:6,fps:10,duration:.6,mimeType:'video/mp4'}),/ftyp/);
      assert.deepEqual(await fs.readFile(output),previous);
    });
    await check('FFmpeg replaces MP4 after mixing synthetic silent WAV',async()=>{
      const output=path.join(root,'data/recordings/mixed-fixture.mp4');
      const audio=path.join(root,'data/recordings/synthetic-silence.wav');
      const pcmBytes=16000*2*.6;
      const wav=Buffer.alloc(44+pcmBytes);
      wav.write('RIFF',0);wav.writeUInt32LE(36+pcmBytes,4);wav.write('WAVEfmt ',8);
      wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
      wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
      wav.write('data',36);wav.writeUInt32LE(pcmBytes,40);
      await fs.writeFile(audio,wav);await fs.copyFile(mp4,output);
      const result=await record.invoke('optimize_mp4_h264_ffmpeg',{outputPath:output,qualityPreset:'medium',preserveVideo:true,audioMix:{duration:.6,segments:[{sourcePath:audio,sourceStart:0,outputStart:0,duration:.6,volume:1}]}});
      assert.equal(result.available,true);assert.equal(result.audioMixed,true);
      const bytes=await fs.readFile(output);
      assert.ok(bytes.length>1024);assert.equal(bytes.subarray(4,8).toString(),'ftyp');
    });
    await check('media export cannot overwrite portable settings',async()=>{
      await assert.rejects(record.invoke('copy_original_recording',{sourcePath:mp4,outputPath:path.join(root,'data/settings.json')}),/Отказано/);
      await assert.rejects(record.invoke('copy_original_recording',{sourcePath:mp4,outputPath:path.join(root,'data/micromeet/meetings.db')}),/Отказано/);
    });
    if(process.env.GITHUB_ACTIONS==='true') await check('GIF encoding and clipboard publication',async()=>{
      const sessionId=await record.invoke('create_export_session');
      await record.invoke('write_gif_export_frame_batch',{sessionId,startIndex:0,width:320,height:240,frames:frames.png});
      const result=await record.invoke('finish_gif_export_with_ffmpeg',{sessionId,frameCount:6,fps:10,width:320,height:240});
      assert.equal(result.decodedFrameCount,6); assert.equal(result.gifDurationMs,600);
      assert.ok(result.outputBytes>0); return result;
    });
    if(process.env.GITHUB_ACTIONS==='true') await check('microSnap synthetic RGBA clipboard write',async()=>{
      await snap.eval(`(()=>{const bytes=new Uint8Array(8+16);const view=new DataView(bytes.buffer);view.setUint32(0,2,true);view.setUint32(4,2,true);bytes.set([255,0,0,255,0,255,0,255,0,0,255,255,255,255,255,255],8);return window.microThings.invoke('copy_micro_snap_frame',bytes.buffer);})()`);
    });
    await check('frontend cannot disable native content protection',async()=>{
      await assert.rejects(chat.invoke('set_content_protected',{label:'micro-snap-overlay',protected:false}),/недоступна/i);
    });
    console.log(JSON.stringify(results,null,2));
    await fs.writeFile(path.join(root,'regression-results.json'),JSON.stringify(results,null,2));
    await fs.writeFile(path.join(dir,'windows-regression.json'),JSON.stringify(results.map(({name,status})=>({name,status})),null,2));
    if(results.some(r=>r.status==='failed')) process.exitCode=1;
  }
} catch(error){console.error(error);process.exitCode=1;} finally { server.close();app.quit(); }

}
void run().catch(error=>{console.error(error);app.exit(1);});
