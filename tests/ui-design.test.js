import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('microMeet uses Russian count forms for available audio tracks', async () => {
  const { formatAudioTracks } = await import('../src/meet-format.js');
  for (const [word, counts] of [
    ['аудиодорожка', [1, 21, 101]],
    ['аудиодорожки', [2, 4, 22]],
    ['аудиодорожек', [0, 5, 11, 12, 14, 111]],
  ]) {
    for (const count of counts) assert.equal(formatAudioTracks(count), `${count} ${word}`);
  }
});

test('vendored Lucide is pinned, original, local and deduplicated', () => {
  const manifest = JSON.parse(read('assets/icons/lucide/manifest.json'));
  assert.equal(manifest.version, '0.468.0');
  assert.match(manifest.source, /^https:\/\/github.com\/lucide-icons\/lucide\//);
  const digests = new Set();
  for (const [file, hash] of Object.entries(manifest.sha256)) {
    assert.match(file, /^[a-z0-9-]+\.svg$/);
    const source = read(`assets/icons/lucide/${file}`);
    assert.equal(createHash('sha256').update(source).digest('hex'), hash, file);
    assert.ok(!digests.has(hash), `duplicate ${file}`); digests.add(hash);
    assert.match(source, /viewBox="0 0 24 24"/);
    assert.match(source, /stroke="currentColor"/);
    assert.doesNotMatch(source, /<(?:script|foreignObject)|(?:href|onload)=/i);
  }
  assert.match(read('assets/icons/lucide/LICENSE.txt'), /ISC License/);
  assert.match(read('assets/icons/lucide/LICENSE.txt'), /Cole Bemis/);
  assert.equal(fs.readdirSync(new URL('../assets/icons/lucide/', import.meta.url)).filter(file=>file.endsWith('.svg')).length, Object.keys(manifest.sha256).length);
});

test('Inter font is local, unmodified and carries its OFL notice', () => {
  const font = fs.readFileSync(new URL('../assets/fonts/inter/InterVariable.woff2', import.meta.url));
  assert.equal(font.subarray(0,4).toString(),'wOF2');
  const hash = createHash('sha256').update(font).digest('hex');
  assert.ok(read('assets/fonts/inter/PROVENANCE.md').includes(hash));
  assert.match(read('assets/fonts/inter/LICENSE.txt'), /SIL OPEN FONT LICENSE/i);
  assert.match(read('src/styles/design-tokens.css'), /url\('\.\.\/\.\.\/assets\/fonts\/inter\/InterVariable\.woff2'\)/);
});

test('icon renderer preserves shared semantics, distinct playback actions, and safe fallback', async () => {
  const source = read('src/ui-icons.js').replace(/^import (\w+) from '([^']+)';$/gm, (_, name, file) => {
    const svg = read(file.replace('../', '').replace('?raw', ''));
    return `const ${name} = ${JSON.stringify(svg)};`;
  });
  const { icon } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  assert.equal(icon('close'), icon('x'));
  assert.equal(icon('trash'), icon('trash-2'));
  assert.equal(icon('videoCamera'), icon('video'));
  assert.equal(icon('chevron'), icon('chevronDown'));
  assert.notEqual(icon('pause'), icon('stop'));
  assert.notEqual(icon('pause'), icon('play'));
  for (const provider of ['openai', 'claude']) {
    assert.ok(icon(`provider-${provider}`).includes(read(`assets/icons/providers/${provider}.svg`).match(/viewBox="[^"]+"/)[0]));
    assert.notEqual(icon(`provider-${provider}`), icon(provider === 'openai' ? 'info' : 'sparkles'));
  }
  assert.match(icon('copy', 15), /width="15"/);
  assert.match(icon('copy'), /aria-hidden="true" focusable="false"/);
  assert.equal(icon('<script>'), icon('info'));
  assert.equal(icon('__proto__'), icon('info'));
  assert.doesNotMatch(icon('copy', '" onload="x'), /onload=/);
});

test('tooltip delay, cancellation, dynamic titles and cleanup preserve the control contract', async () => {
  const { installTooltips } = await import('../src/ui-components.js');
  function surface() {
    const listeners = new Map();
    return {
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name) { listeners.delete(name); },
      emit(name, event = {}) { listeners.get(name)?.(event); },
      listeners,
    };
  }
  const doc = surface(), win = Object.assign(surface(), {innerWidth:370,innerHeight:76});
  const children = [];
  doc.getElementById = () => null;
  doc.body = {appendChild(node) { children.push(node); }};
  doc.createElement = () => ({style:{}, setAttribute() {}, getBoundingClientRect:()=>({width:90,height:28}), remove() { children.splice(children.indexOf(this),1); }});
  const attrs = new Map([['title','Пауза'], ['aria-describedby','existing-help']]);
  const button = {
    isConnected:true, disabled:false,
    closest() { return this; }, contains(node) { return node === this; },
    matches() { return this.disabled; },
    getAttribute(name) { return attrs.get(name) ?? null; }, hasAttribute(name) { return attrs.has(name); },
    setAttribute(name, value) { attrs.set(name,value); }, removeAttribute(name) { attrs.delete(name); },
    getBoundingClientRect:()=>({left:320,right:348,top:25,bottom:53}),
  };
  let pending = null;
  const scheduler = {setTimeout(fn,delay) { assert.equal(delay,400); pending=fn; return 1; },clearTimeout() { pending=null; }};
  const dispose = installTooltips(doc,win,scheduler);
  doc.emit('pointerover',{target:button});
  assert.equal(children.length,0); assert.equal(attrs.has('title'),false);
  doc.emit('pointerout',{relatedTarget:null});
  assert.equal(pending,null); assert.equal(attrs.get('title'),'Пауза');
  doc.emit('focusin',{target:button});
  const advance = () => { const fn=pending; pending=null; fn(); };
  button.setAttribute('title','Продолжить'); advance();
  assert.equal(children[0].textContent,'Продолжить');
  assert.equal(attrs.get('aria-describedby'),'existing-help microthings-ui-tooltip');
  doc.emit('keydown',{key:'Escape'});
  assert.equal(children.length,0); assert.equal(attrs.get('title'),'Продолжить');
  assert.equal(attrs.get('aria-describedby'),'existing-help');
  button.disabled=true; doc.emit('pointerover',{target:button}); assert.equal(pending,null);
  button.disabled=false; doc.emit('pointerover',{target:button}); button.isConnected=false; advance();
  assert.equal(children.length,0);
  dispose(); assert.equal(doc.listeners.size,0); assert.equal(win.listeners.size,0);
});

test('range paint respects non-zero bounds, clamping and invalid/zero ranges', async () => {
  const { rangePercent } = await import('../src/ui-components.js');
  assert.equal(rangePercent(15,10,20),50);
  assert.equal(rangePercent(5,10,20),0);
  assert.equal(rangePercent(25,10,20),100);
  assert.equal(rangePercent(1,1,1),0);
  assert.equal(rangePercent('invalid',0,10),0);
  assert.equal(rangePercent(-5,-10,0),50);
});

test('all windows use shared presentation without changing native entry contracts', () => {
  for (const file of ['index.html','chat.html','microcapture.html','micro-snap.html','micromeet.html','micromeet-recorder.html','capture-controls.html','capture-overlay.html','dictate.html']) {
    const html = read(file);
    assert.match(html, /src\/styles\/design-tokens\.css/, file);
    assert.match(html, /src\/styles\/ui-components\.css/, file);
    assert.match(html, /data-app="[a-z-]+"/, file);
  }
  assert.doesNotMatch(read('micro-snap.html'), /<button[^>]+(?:id="toggle-properties"|data-tool="properties")/);
  for (const file of ['src/main.js','src/chat.js','src/meet-icons.js','src/microcapture-icons.js','src/micromeet-recorder.js','src/dictate.js','microcapture.js']) {
    assert.doesNotMatch(read(file), /(?:assets\/icons\/solar|assets\/microcapture-icons|const iconPaths|<path\b)/, file);
  }
});

test('tooltip placement stays within the viewport, including tiny support windows', async () => {
  const { tooltipPosition, TOOLTIP_DELAY } = await import('../src/ui-components.js');
  assert.equal(TOOLTIP_DELAY, 400);
  for (const viewport of [{width:800,height:600}, {width:370,height:76}]) {
    for (const rect of [{left:0,right:20,top:0,bottom:20}, {left:viewport.width-20,right:viewport.width,top:viewport.height-20,bottom:viewport.height}]) {
      const {left, top} = tooltipPosition(rect, {width:200,height:28}, viewport);
      assert.ok(left >= 4 && left + 200 <= viewport.width - 4);
      assert.ok(top >= 4 && top + 28 <= viewport.height - 4);
    }
  }
});
