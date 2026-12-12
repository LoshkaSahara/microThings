// Development-only vendoring. No runtime network requests or npm dependency.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const version = '0.468.0';
const base = `https://raw.githubusercontent.com/lucide-icons/lucide/${version}`;
const aliases = {
  home:'house', grid:'layout-grid', apps:'layout-grid', keyboard:'keyboard', settings:'settings',
  message:'message-square-text', chat:'message-square-text', video:'video', videoCamera:'video',
  chevron:'chevron-down', chevronDown:'chevron-down', 'chevron-down':'chevron-down',
  arrow:'arrow-right', close:'x', x:'x', plus:'plus', minus:'minus', pencil:'pencil', trash:'trash-2', 'trash-2':'trash-2',
  reset:'refresh-cw', refresh:'refresh-cw', info:'info', power:'power', tray:'inbox', file:'file-text',
  sparkles:'sparkles', shield:'shield-check', sliders:'sliders-horizontal', context:'text-quote', quote:'text-quote',
  appearance:'palette', 'models-configuration':'settings-2', 'dark-theme':'moon',
  'show-input':'eye', 'hide-input':'eye-off', 'provider-openai':'bot', 'provider-claude':'sparkles', 'provider-openai-format':'code',
  mic:'mic', send:'send', think:'brain', warning:'triangle-alert', copy:'copy',
  text:'type', arrowUpRight:'arrow-up-right', figure:'shapes', blur:'blend', marker:'highlighter',
  play:'play', pause:'pause', stop:'square', cursor:'mouse-pointer-2', flag:'flag', scissors:'scissors',
  fitHorizontal:'maximize-2', maximize:'maximize', minimize:'minimize', bold:'bold', italic:'italic', underline:'underline',
  arrowUpLeft:'arrow-up-left', arrowUp:'arrow-up', arrowLeft:'arrow-left', arrowRight:'arrow-right',
  arrowDownLeft:'arrow-down-left', arrowDown:'arrow-down', arrowDownRight:'arrow-down-right',
  arrowHorizontalCenter:'align-center-horizontal', videoFrame:'film', musicNote:'music', lock:'lock', unlock:'lock-open',
  stepCounter:'list-ordered', imagePaste:'clipboard-paste', cursorPointer:'mouse-pointer', crop:'crop',
  capNone:'minus', capDot:'circle', capArrow:'arrow-right', capDotLeft:'circle', capArrowLeft:'arrow-left',
  chatRound:'list-ordered', gallery:'image-plus', cursorSquare:'square-mouse-pointer', cropScreen:'scan-line',
  download:'download', folder:'folder-open', users:'users', tag:'tag', calendar:'calendar', clock:'clock', search:'search',
  check:'check', speaker:'volume-2', 'import-file':'file-up', grip:'grip-vertical', restore:'panels-top-left',
};
async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return Buffer.from(await response.arrayBuffer());
}
const iconDir = path.join(root, 'assets/icons/lucide');
await fs.mkdir(iconDir, {recursive:true});
const names = [...new Set(Object.values(aliases))].sort();
const hashes = {};
// Small batches also avoid hammering the upstream source.
for (let start=0; start<names.length; start+=6) {
  await Promise.all(names.slice(start,start+6).map(async name => {
    const data = await download(`${base}/icons/${name}.svg`);
    const svg = data.toString('utf8');
    if (!svg.includes('viewBox="0 0 24 24"') || /<(?:script|foreignObject)|(?:href|onload)=/i.test(svg)) throw new Error(`Unexpected SVG: ${name}`);
    await fs.writeFile(path.join(iconDir, `${name}.svg`), data);
    hashes[`${name}.svg`] = createHash('sha256').update(data).digest('hex');
  }));
}
await fs.writeFile(path.join(iconDir,'LICENSE.txt'), await download(`${base}/LICENSE`));
await fs.writeFile(path.join(iconDir,'manifest.json'), JSON.stringify({version, source:`https://github.com/lucide-icons/lucide/tree/${version}/icons`, license:'ISC AND MIT (Feather-derived icons)', aliases, sha256:Object.fromEntries(Object.entries(hashes).sort())},null,2)+'\n');
const imports = names.map((name,i)=>`import svg${i} from '../assets/icons/lucide/${name}.svg?raw';`).join('\n')
  + "\nimport providerOpenai from '../assets/icons/providers/openai.svg?raw';\nimport providerClaude from '../assets/icons/providers/claude.svg?raw';";
// Preserve the existing provider logos when regenerating ordinary UI glyphs.
const providerLogos = {'provider-openai':'providerOpenai', 'provider-claude':'providerClaude'};
const map = Object.entries(aliases).map(([name,glyph])=>`  ${JSON.stringify(name)}: ${providerLogos[name] || `svg${names.indexOf(glyph)}`},`).join('\n');
await fs.writeFile(path.join(root,'src/ui-icons.js'), `${imports}\n\n// Generated from the pinned manifest by scripts/vendor-ui-assets.mjs.\nconst sources = Object.freeze({\n${map}\n});\n\nexport function hasIcon(name) { return Object.hasOwn(sources, name); }\n\nexport function icon(name, size = 18) {\n  const source = hasIcon(name) ? sources[name] : sources.info;\n  const pixels = Number.isFinite(Number(size)) ? Math.max(1, Math.min(256, Number(size))) : 18;\n  return source.replace(/<svg\\b([^>]*)>/, (_, attrs) => {\n    const clean = attrs.replace(/\\s+(?:width|height)="[^"]*"/g, '');\n    return \`<svg\${clean} width="\${pixels}" height="\${pixels}" aria-hidden="true" focusable="false">\`;\n  });\n}\n\nexport function applyUiIcons(root = document) {\n  root.querySelectorAll('[data-ui-icon]').forEach(node => { node.innerHTML = icon(node.dataset.uiIcon); });\n}\n`);

const fontDir = path.join(root,'assets/fonts/inter');
await fs.mkdir(fontDir,{recursive:true});
const fontBase='https://raw.githubusercontent.com/rsms/inter/v4.1';
for(const [file,source] of [['InterVariable.woff2','docs/font-files/InterVariable.woff2'],['LICENSE.txt','LICENSE.txt']]) {
  const bytes=await download(`${fontBase}/${source}`);
  await fs.writeFile(path.join(fontDir,file),bytes);
}
const font=await fs.readFile(path.join(fontDir,'InterVariable.woff2'));
await fs.writeFile(path.join(fontDir,'PROVENANCE.md'),`# Inter 4.1\n\nOriginal unmodified InterVariable.woff2 from https://github.com/rsms/inter/tree/v4.1/docs/font-files . SIL Open Font License 1.1; see LICENSE.txt.\n\nSHA256: ${createHash('sha256').update(font).digest('hex')}\n`);
console.log(`Vendored ${names.length} Lucide glyphs (${version}) and Inter 4.1 with upstream licenses.`);
