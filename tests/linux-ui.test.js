import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('./linux-ui-audit.js', import.meta.url), 'utf8');
test('Linux package includes native audio and Chromium sandbox with no WebKit runtime', () => {
  const script = fs.readFileSync(new URL('../scripts/ci/electron-package.mjs', import.meta.url), 'utf8');
  assert.match(script, /^Depends: .*libpulse0, pulseaudio-utils/m);
  assert.match(script, /chrome-sandbox.*0o4755/);
  assert.doesNotMatch(script, /webkit2gtk|--no-sandbox/);
});
function audit({ style = {}, rect = {}, missing = false, errors = [], broken = false, icons = false } = {}) {
  const element = {
    tagName: 'BUTTON', id: 'primary', hidden: false, parentElement: null,
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30, ...rect }),
    getClientRects: () => [1],
    getAttribute: () => 'synthetic.svg',
    querySelector: () => icons ? null : {},
  };
  const document = {
    documentElement: { clientWidth: 1200, scrollWidth: 1200, dataset: { theme: 'light' } },
    querySelector: () => missing ? null : element,
    querySelectorAll: selector => selector === 'img' && broken ? [{ ...element, complete: true, naturalWidth: 0 }] :
      selector === '[data-icon]' && icons ? [element] : [],
  };
  return vm.runInNewContext(`${source}; auditUI(['#primary'])`, {
    document, window: { __ciErrors: errors }, innerWidth: 1200, innerHeight: 650,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1',
      getPropertyValue: () => '#eff1f5', ...style }),
  });
}

test('native UI audit accepts a visible primary control', () => assert.equal(audit().issues.length, 0));
test('native UI audit rejects missing, hidden, transparent and zero-sized controls', () => {
  for (const options of [{ missing: true }, { style: { display: 'none' } },
    { style: { visibility: 'hidden' } }, { style: { opacity: '0' } }, { rect: { width: 0 } }]) {
    assert.ok(audit(options).issues.length, JSON.stringify(options));
  }
});
test('native UI audit rejects clipped controls, runtime errors and broken assets', () => {
  for (const options of [{ rect: { right: 1300 } }, { errors: ['uncaught synthetic error'] },
    { broken: true }, { icons: true }]) assert.ok(audit(options).issues.length);
});
test('every bundled application entrypoint has an explicit native coverage status', () => {
  const inventory = JSON.parse(fs.readFileSync(new URL('../scripts/ci/linux-ui-coverage.json', import.meta.url)));
  const config = fs.readFileSync(new URL('../vite.config.js', import.meta.url), 'utf8');
  const pages = [...config.matchAll(/:\s*'([^']+\.html)'/g)].map(match => match[1]);
  assert.ok(pages.length >= 9);
  assert.deepEqual(Object.keys(inventory.entrypoints).sort(), pages.sort());
  for (const entry of Object.values(inventory.entrypoints)) {
    assert.ok(['automated', 'uncovered'].includes(entry.status));
    assert.ok(entry.states?.length || entry.reason);
  }
});
