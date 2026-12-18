import {app, BrowserWindow, protocol, session} from 'electron';
import {readFileSync, mkdirSync, writeFileSync, appendFileSync, mkdtempSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import policy from '../electron/policy.cjs';
import {runCases} from './ui-cases.mjs';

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
  ['micro-dictate',360,90,'#widget.recording','#w-time'],
  ['micro-capture',1400,900,'#capture-app','#video-frame','#preview-expand-toggle'],
  ['capture-overlay',1280,720,'#selection-hud','#cancel-selection'],
  ['capture-controls',600,100,'#pause-recording','#finish-recording'],
  ['micro-snap-editor',1280,800,'#selection-region','#elements-panel'],
];
const cases = pages.flatMap(([label,width,height,...required]) =>
  ['light','dark'].map(theme => ({name:label+'-'+theme, label,width,height,required,theme})));

async function inspect({name,label,width,height,required,theme}) {
  const partition = session.fromPartition('matrix-' + name);
  partition.setPermissionRequestHandler((_wc,_type,done) => done(false));
  partition.protocol.handle('microthings', req => policy.serve(req, resolve('dist'), {label,media:new Set()}));
  let win, timer;
  try {
    win = new BrowserWindow({width,height,show:false,frame:false,enableLargerThanScreen:true,
      webPreferences:{session:partition,preload:resolve('tests/ui-fixture.js'),additionalArguments:['--ui-'+theme],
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
      const image = await wc.capturePage();
      if (image.isEmpty()) errors.push('empty screenshot');
      else writeFileSync(join(output,name+'.png'),image.toPNG());
      if (result.theme !== theme) errors.push('wrong theme: '+result.theme);
      errors.push(...result.issues);
      if (errors.length) throw new Error(errors.join(', '));
    };
    await Promise.race([inspectPage(), new Promise((_,reject) => {
      timer = setTimeout(() => reject(new Error('renderer timeout')),15000);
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
