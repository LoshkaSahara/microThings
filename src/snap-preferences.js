// Persist only visual properties, never coordinates, text, image contents or numbering.
const colors = new Set(['color', 'strokeColor', 'borderColor', 'fillColor', 'backgroundColor']);
const flags = new Set(['borderEnabled', 'strokeEnabled', 'fillEnabled', 'backgroundEnabled', 'bold', 'italic', 'underline']);
const numbers = { borderWidth: [0,64], lineWidth: [0,64], markerWidth: [0,64], opacity: [0,100], fillOpacity: [0,1], backgroundOpacity: [0,1], fontSize: [8,160], radius: [0,100], blurAmount: [2,32], cursorSize: [25,400] };
const choices = {
  borderStyle: ['solid','dashed','dotted','double'], lineStyle: ['solid','dashed','dotted','double'],
  fillStyle: ['solid','hachure','cross-hatch','checker'], backgroundFillStyle: ['solid','hachure','cross-hatch','checker'],
  shapeType: ['rectangle','ellipse','circle','triangle','diamond'], blurShape: ['rectangle','ellipse'], blurType: ['blur','pixelate'],
  cursorStyle: ['default','click'], startCap: ['none','dot','arrow'], endCap: ['none','dot','arrow'],
  textAlign: ['left','center','right'], textVerticalAlign: ['top','middle','bottom'],
  fontFamily: ['Arial, sans-serif','Inter, sans-serif','Segoe UI, sans-serif','Tahoma, sans-serif','Verdana, sans-serif','Georgia, serif',"'Times New Roman', serif",'Consolas, monospace'],
};
export const SNAP_PREFERENCE_TOOLS = ['text','arrow','line','shape','blur','highlight','step','cursor','image','screen-image'];
export function visualPreferencePatch(patch) {
  return Object.fromEntries(Object.entries(patch || {}).filter(([key, value]) => {
    if (colors.has(key)) return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
    if (flags.has(key)) return typeof value === 'boolean';
    if (Object.hasOwn(numbers, key)) return typeof value === 'number' && Number.isFinite(value) && value >= numbers[key][0] && value <= numbers[key][1];
    return Object.hasOwn(choices, key) && choices[key].includes(value);
  }));
}
export function mergeToolPreferences(current, tool, patch) {
  if (!SNAP_PREFERENCE_TOOLS.includes(tool)) return current;
  return {...current, [tool]: {...visualPreferencePatch(current?.[tool]), ...visualPreferencePatch(patch)}};
}
export function applyToolPreferences(item, preferences, tool = item.type) {
  return {...item, ...visualPreferencePatch(preferences?.[tool])};
}
