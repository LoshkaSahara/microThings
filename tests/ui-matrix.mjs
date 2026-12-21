import {app, BrowserWindow, protocol, session} from 'electron';
import {readFileSync, mkdirSync, writeFileSync, appendFileSync, mkdtempSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import policy from '../electron/policy.cjs';
import {runCases} from './ui-cases.mjs';
import {checkInteractions} from './ui-interactions.js';
import {checkMiniApp} from './ui-mini-apps.js';

const output = resolve('test-results/ui');
mkdirSync(output, {recursive:true});
app.setPath('userData', mkdtempSync(join(tmpdir(), 'microthings-ui-')));
app.enableSandbox();
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([{scheme:'microthings', privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
const audit = readFileSync('tests/linux-ui-audit.js','utf8');
const pages = [
  ['main',1200,650,'.sidebar','.apps-grid [data-app-launch]','.apps-grid'],
  ['quick-chat',720,560,'#quick-chat','#user-message','#send-message'],
  ['micro-meet',1400,920,'#mm-search','#mm-record-btn'],
  ['micro-meet-recorder',370,76,'#mm-rw-timer','#mm-rw-stop','#mm-rw-pause'],
  ['micro-dictate',380,140,'#widget.recording.show','#w-time'],
  ['micro-capture',1400,900,'#capture-app','#video-frame','#preview-expand-toggle'],
  ['capture-overlay',1280,720,'#selection-hud','#cancel-selection'],
  ['capture-controls',500,66,'#pause-recording','#finish-recording'],
  ['micro-snap-editor',1280,800,'#selection-region','#elements-panel'],
];
const minimum = {
  'quick-chat': [620,380], 'micro-meet': [1050,680], 'micro-capture': [680,480],
  'capture-controls': [280,54], 'micro-snap-editor': [720,520], 'micro-dictate': [360,90],
};
const cases = pages.flatMap(([label,width,height,...required]) =>
  ['light','dark'].flatMap(theme => {
    const normal = {name:label+'-'+theme, label,width,height,required,theme};
    if (!minimum[label]) return [normal];
    const [w,h] = minimum[label];
    return [normal, {...normal, name:normal.name+'-min', width:w, height:h}];
  }));

for (const base of [...cases]) {
  if (base.label === 'micro-dictate' || (base.name.endsWith('-min') &&
      ['quick-chat','micro-capture','micro-snap-editor'].includes(base.label))) {
    cases.push({...base, name:base.name+'-controls', miniControls:true});
  }
}

for (const theme of ['light','dark']) {
  cases.push({name:'micro-meet-'+theme+'-detail',label:'micro-meet',theme,width:1050,height:680,
    meeting:true,required:['.mm-meeting-item.active','#mm-title-input','.mm-tab.active','#mm-tab-body']});
  for (const label of ['main','micro-meet']) {
    const base = cases.find(item => item.name === label+'-'+theme+(label === 'main' ? '' : '-detail'));
    cases.push({...base, name:label+'-'+theme+'-interactions', interactions:true});
  }
}

// Commit a complete frame after finite transitions. Keep looping status indicators.
const settle = `(async () => {
  await document.fonts.ready;
  for (const animation of document.getAnimations()) {
    if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
  }
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
})()`;

async function inspectHub(wc, name, errors) {
  const content = {
    shortcuts: '.shortcut-table tbody .shortcut-change',
    'microRecord-2': '.microrecord-appearance-card .microrecord-preview-desktop',
    'microMeet-4': '.chat-settings-content .appearance-preview-stack',
    frameSnap: '.chat-settings-content > .info-box:only-child',
    'frameSnap-2': '.frame-snap-settings-card .microsnap-preview-desktop',
  };
  let previous;
  async function capture(view) {
    // Each hub step changes the visible selection. A hidden window may still
    // return the previous frame after two RAFs, so wait for a distinct frame.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await wc.executeJavaScript(settle);
      const image = await wc.capturePage();
      if (image.isEmpty()) continue;
      const png = image.toPNG();
      if (previous?.equals(png)) continue;
      writeFileSync(join(output,view+'.png'),png);
      previous = png;
      return;
    }
    throw new Error(view+': empty or repeated screenshot');
  }
  async function visit(step, selector) {
    const result = await wc.executeJavaScript(`(async () => {
      ${audit}
      const selector = ${JSON.stringify(selector)};
      const target = document.querySelector(selector);
      if (!target) return {issues:['missing '+selector]};
      target.click();
      await ${settle};
      return auditUI(${JSON.stringify([selector+'.active', content[step]].filter(Boolean))});
    })()`);
    errors.push(...result.issues.map(issue => step+': '+issue));
    await capture(name+'-'+step);
  }
  await capture(name);
  await visit('shortcuts', '.sidebar [data-page="shortcuts"]');
  await visit('settings', '.sidebar [data-page="settings"]');
  for (const [section,expected] of Object.entries({quick:5,microRecord:2,microMeet:4,frameSnap:2})) {
    await visit(section, `.settings-menu [data-settings-section="${section}"]`);
    const count = await wc.executeJavaScript("document.querySelectorAll('.chat-settings-tab').length");
    if (count !== expected) errors.push(`expected ${expected} tabs for ${section}, got ${count}`);
    for (let i=2; i<=count; i++) {
      await visit(section+'-'+i, `.chat-settings-tab:nth-child(${i})`);
    }
  }
}

async function inspect({name,label,width,height,required,theme,meeting,interactions,miniControls}) {
  const partition = session.fromPartition('matrix-' + name);
  partition.setPermissionRequestHandler((_wc,_type,done) => done(false));
  partition.protocol.handle('microthings', req => policy.serve(req, resolve('dist'), {label,media:new Set()}));
  let win, timer;
  try {
    win = new BrowserWindow({width,height,show:false,frame:false,enableLargerThanScreen:true,
      webPreferences:{session:partition,preload:resolve('tests/ui-fixture.js'),additionalArguments:[
        '--ui-'+theme, ...(meeting ? ['--ui-meeting'] : []), ...(interactions ? ['--ui-interactions'] : []),
        ...(miniControls ? ['--ui-controls'] : []),
      ],
        backgroundThrottling:false, sandbox:true,contextIsolation:true,nodeIntegration:false}});
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({action:'deny'}));
    wc.on('will-navigate', event => event.preventDefault());
    const errors = [];
    wc.on('preload-error', () => errors.push('preload failed'));
    wc.on('render-process-gone', () => errors.push('renderer exited'));
    const inspectPage = async () => {
      await win.loadURL(policy.origin + '/' + policy.pageFor(label));
      await wc.executeJavaScript('window.uiFixture.start()');
      const deadline = Date.now()+4000;
      let result;
      do {
        await new Promise(resolve => setTimeout(resolve,150));
        result = await wc.executeJavaScript('(() => {'+audit+'\nreturn auditUI('+JSON.stringify(required)+')})()');
        if (!result.issues.length && result.theme === theme) break;
      } while (Date.now() < deadline);
      if (interactions || miniControls) {
        if (result.theme !== theme || result.issues.length) throw new Error(JSON.stringify(result));
        const issues = miniControls ? await checkMiniApp(wc, label)
          : await wc.executeJavaScript(`(${checkInteractions})(${JSON.stringify(label)})`);
        errors.push(...issues);
        if (errors.length) throw new Error(errors.join(', '));
        return;
      }
      if (label === 'main' && process.platform === 'win32') {
        const counts = await wc.executeJavaScript(`(() => {
          const press = repeat => window.dispatchEvent(new KeyboardEvent('keydown', {
            code:'Space', ctrlKey:true, repeat, cancelable:true
          }));
          press(true);
          const ignored = window.uiFixture.chatRequests();
          press(false);
          return [ignored,window.uiFixture.chatRequests()];
        })()`);
        if (counts[0] !== 0 || counts[1] !== 1) errors.push('Ctrl+Space fallback failed');
      }
      await wc.executeJavaScript(settle);
      if (label === 'main') {
        await inspectHub(wc, name, errors);
      } else {
        const image = await wc.capturePage();
        if (image.isEmpty()) errors.push('empty screenshot');
        else writeFileSync(join(output,name+'.png'),image.toPNG());
      }
      if (label === 'quick-chat') {
        // A hidden BrowserWindow never takes OS focus. Emulate it in this renderer only.
        wc.debugger.attach();
        await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:true});
        const issues = await wc.executeJavaScript(`(async () => {
          const problems = [];
          const button = document.querySelector('#chat-settings');
          button.focus();
          await ${settle};
          if (!button.matches(':focus-visible') || getComputedStyle(button).outlineStyle === 'none') problems.push('missing keyboard focus');
          const field = document.querySelector('#user-message');
          field.focus();
          await ${settle};
          const border = getComputedStyle(field.closest('.composer-box')).borderTopColor;
          field.blur();
          await ${settle};
          if (border === getComputedStyle(field.closest('.composer-box')).borderTopColor) problems.push('no focus border');
          return problems;
        })()`);
        wc.debugger.detach();
        errors.push(...issues);
      }
      if (meeting) {
        wc.debugger.attach();
        await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:true});
        const issues = await wc.executeJavaScript(`(async () => {
          const problems = [];
          if (!document.querySelector('.mm-meeting-meta').innerText.includes('0 аудиодорожек')) {
            problems.push('wrong track count for an empty meeting');
          }
          for (const type of ['tags','people']) {
            document.querySelector('[data-add="'+type+'"]').click();
            const input = document.querySelector('.mm-ac-pop .mm-chip-input');
            input.value = 'Пример';
            input.dispatchEvent(new Event('input', {bubbles:true}));
            await ${settle};
            if (!input.getAttribute('aria-label')?.trim()) problems.push(type+': missing accessible name');
            const border = getComputedStyle(input).borderTopColor;
            if (!input.matches(':focus') || border !== getComputedStyle(document.querySelector('.mm-tab.active')).backgroundColor) {
              problems.push(type+': missing accent on focus');
            }
            input.blur();
            await ${settle};
            if (getComputedStyle(input).borderTopColor === border) problems.push(type+': unchanged border after blur');
            input.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          }
          return problems;
        })()`);
        wc.debugger.detach();
        errors.push(...issues);
        await wc.executeJavaScript(`document.querySelector('[data-tab="summary"]').click()`);
        await wc.executeJavaScript(settle);
        const summary = await wc.executeJavaScript('(() => {'+audit+'\nreturn auditUI([".mm-tab.active[data-tab=summary]", "#mm-generate-summary"])})()');
        errors.push(...summary.issues);
        writeFileSync(join(output,name+'-summary.png'),(await wc.capturePage()).toPNG());
      }
      if (label === 'capture-controls') {
        await wc.executeJavaScript("document.querySelector('#pause-recording').click()");
        await wc.executeJavaScript(settle);
        const paused = await wc.executeJavaScript('(() => {'+audit+'\nreturn auditUI(["#pause-recording.is-paused", "#finish-recording"])})()');
        errors.push(...paused.issues.map(issue => 'paused: '+issue));
        writeFileSync(join(output,name+'-paused.png'),(await wc.capturePage()).toPNG());
      }
      if (result.theme !== theme) errors.push('wrong theme: '+result.theme);
      errors.push(...result.issues);
      if (errors.length) throw new Error(errors.join(', '));
    };
    await Promise.race([inspectPage(), new Promise((_,reject) => {
      // On Windows a hidden window can paint at 1 Hz. The hub visits 15 extra views.
      timer = setTimeout(() => reject(new Error('renderer timeout')),label === 'main' ? 60000 : 20000);
    })]);
  } finally {
    clearTimeout(timer);
    if (win && !win.isDestroyed()) win.destroy();
    partition.protocol.unhandle('microthings');
  }
}
function report(results) {
  const last = results.at(-1);
  console.log(last.status, last.name, last.message || '');
  writeFileSync(join(output,'results.json'),JSON.stringify(results,null,2));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    '- '+last.name+' — '+last.status+'\n');
}
app.whenReady().then(() => runCases(cases, inspect, report)).then(code => app.exit(code))
  .catch(error => { console.error(error); app.exit(1); });
