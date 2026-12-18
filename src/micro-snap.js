import { invoke, listen } from './desktop.js';
import { applyMicroCaptureIcons } from './microcapture-icons.js';
import { visualPreferencePatch, mergeToolPreferences, applyToolPreferences } from './snap-preferences.js';
import { resizeRegion, translateAnnotation, boundedScreenRect, distanceToSegment, strokeSegment } from './snap-geometry.js';

const init = window.__MICROSNAP_INIT__ || {};
const root = document.getElementById('snap-root');
const visualLayer = document.getElementById('visual-layer');
const sourceImage = document.getElementById('source-image');
const region = document.getElementById('selection-region');
const revealCanvas = document.getElementById('selection-reveal');
const annotationCanvas = document.getElementById('annotation-canvas');
const selectionCanvas = document.getElementById('selection-overlay');
const elementsPanel = document.getElementById('elements-panel');
const propertyPanel = document.getElementById('property-panel');
const selectionHint = document.getElementById('selection-hint');
const selectionSize = document.getElementById('selection-size');
const textEntryWrap = document.getElementById('text-entry-wrap');
const textEntry = document.getElementById('text-entry');
const errorPanel = document.getElementById('snap-error');
const editorHeader = document.getElementById('editor-header');
const propertyText = document.getElementById('annotation-text');
const propertyFontSize = document.getElementById('annotation-size');
const propertyColor = document.getElementById('annotation-color');
const propertyShapeType = document.getElementById('annotation-shape-type');
const propertyBlurAmount = document.getElementById('annotation-blur-amount');

applyMicroCaptureIcons();
console.info('[microSnap][BUILD] ui=r73.7 inspector=props-strip tools=step-callout+image-clipboard+cursor+screen-image border-toggle');

let mode = 'select';
let selection = null;
let dragStart = null;
let regionResize = null;
const screenCropPreview = document.getElementById('screen-crop-preview');
let activeDraw = null;
let activeTool = 'select';
let toolPreferences = {};
let preferenceTimer;
let preferenceWrites = Promise.resolve();
const pendingPreferences = new Map();
function rememberToolProperties(item, patch) {
  const visual = visualPreferencePatch(patch);
  if (!Object.keys(visual).length) return;
  const tool = item.preferenceTool || item.type;
  toolPreferences = mergeToolPreferences(toolPreferences, tool, visual);
  pendingPreferences.set(tool, {...pendingPreferences.get(tool), ...visual});
  clearTimeout(preferenceTimer);
  preferenceTimer = setTimeout(flushToolPreferences, 150);
}
function flushToolPreferences() {
  clearTimeout(preferenceTimer);
  const pending = [...pendingPreferences];
  pendingPreferences.clear();
  for (const [tool, patch] of pending) {
    preferenceWrites = preferenceWrites.then(() => invoke('save_micro_snap_preferences', {tool, patch})).catch(error => {
      showError('Не удалось сохранить параметры инструмента.');
      console.warn('[microSnap] preferences save failed:', error);
    });
  }
  return preferenceWrites;
}
let annotationTransform = null;
let annotations = [];
let selectedAnnotationIndex = -1;
let propertyPopoverOpen = false;
let pendingText = null;
let textEditingIndex = -1;
let copyInProgress = false;
let stepCounter = 1;
let imageScaleX = 1;
let imageScaleY = 1;
let sourceRect = null;
let sessionStartedAt = 0;
let sessionSequence = 0;
let ownCropId = null;
let peerCrop = null;
let sourceReadySequence = -1;
let sessionAckSequence = -1;
const undoStack = [];
let lastUndoKey = '';
let lastUndoAt = 0;
const MAX_UNDO_STEPS = 100;

const TOOL_META = {
  select: { label: 'Выбор', icon: 'cursor', color: '#1E66F5' },
  text: { label: 'Текст', icon: 'text', color: '#000000' },
  line: { label: 'Линия', icon: 'minus', color: '#e5484d' },
  arrow: { label: 'Стрелка', icon: 'arrowUpRight', color: '#e5484d' },
  shape: { label: 'Фигура', icon: 'figure', color: '#e5484d' },
  blur: { label: 'Размытие', icon: 'blur', color: '#e5484d' },
  highlight: { label: 'Маркер', icon: 'marker', color: '#e5484d' },
  step: { label: 'Шаг', icon: 'chatRound', color: '#8839EF' },
  image: { label: 'Картинка из буфера', icon: 'gallery', color: '#04A5E5' },
  cursor: { label: 'Курсор', icon: 'cursorSquare', color: '#e5484d' },
  'screen-image': { label: 'Картинка с экрана', icon: 'cropScreen', color: '#40A02B' },
};

// Keep toolbar badges, accessibility hints and key handling in one ordered map.
const TOOL_SHORTCUTS = new Map();
document.querySelectorAll('.snap-tool-button[data-tool]').forEach((button, index) => {
  // Десятая кнопка получает хоткей «0» (клавиши «10» не существует).
  const key = button.dataset.tool === 'line' ? 'l' : index === 9 ? '0' : String(index + 1);
  TOOL_SHORTCUTS.set(key, button.dataset.tool);
  button.setAttribute('aria-keyshortcuts', key.toUpperCase());
  const badge = button.querySelector('.snap-shortcut');
  if (badge) badge.textContent = key.toUpperCase();
  const label = TOOL_META[button.dataset.tool]?.label || button.dataset.tool;
  button.title = `${label} (${key.toUpperCase()})`;
});


function showError(message) {
  errorPanel.textContent = message;
  errorPanel.hidden = false;
  window.setTimeout(() => { errorPanel.hidden = true; }, 4500);
}
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
function getImageRect() {
  const rect = sourceImage.getBoundingClientRect();
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}
function refreshSourceMetrics() {
  sourceRect = getImageRect();
  if (!sourceRect.width || !sourceRect.height || !sourceImage.width || !sourceImage.height) return false;
  imageScaleX = sourceImage.width / sourceRect.width;
  imageScaleY = sourceImage.height / sourceRect.height;
  return true;
}
function cropMetrics(rect) {
  const left = clamp(Math.floor(rect.left * imageScaleX), 0, sourceImage.width - 1);
  const top = clamp(Math.floor(rect.top * imageScaleY), 0, sourceImage.height - 1);
  const right = clamp(Math.ceil((rect.left + rect.width) * imageScaleX), left + 1, sourceImage.width);
  const bottom = clamp(Math.ceil((rect.top + rect.height) * imageScaleY), top + 1, sourceImage.height);
  return { left, top, width: right - left, height: bottom - top };
}
function updateRegion(rect) {
  if (!refreshSourceMetrics()) return;
  const crop = cropMetrics(rect);
  if (crop.width < 2 || crop.height < 2) return;
  const visualRect = visualLayer.getBoundingClientRect();
  region.style.left = `${sourceRect.left - visualRect.left + rect.left}px`;
  region.style.top = `${sourceRect.top - visualRect.top + rect.top}px`;
  region.style.width = `${rect.width}px`;
  region.style.height = `${rect.height}px`;
  region.hidden = false;
  region.classList.toggle('region-resizable', Boolean(selection && mode === 'select' && activeTool === 'select'));
  for (const canvas of [revealCanvas, annotationCanvas, selectionCanvas]) {
    if (canvas.width !== crop.width) canvas.width = crop.width;
    if (canvas.height !== crop.height) canvas.height = crop.height;
  }
  const revealContext = revealCanvas.getContext('2d', { alpha: false });
  revealContext.clearRect(0, 0, crop.width, crop.height);
  revealContext.drawImage(sourceImage, crop.left, crop.top, crop.width, crop.height, 0, 0, crop.width, crop.height);
  selectionSize.textContent = `${crop.width} × ${crop.height}`;
  renderAnnotations();
}

function positionToolbarPopover() {
  if (elementsPanel.hidden || propertyPanel.hidden) return;
  const toolbarRect = elementsPanel.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
  const margin = 10;
  const top = toolbarRect.bottom + 8;
  const popoverRect = propertyPanel.getBoundingClientRect();
  const left = clamp(
    toolbarRect.left + toolbarRect.width / 2 - popoverRect.width / 2,
    margin,
    Math.max(margin, viewportWidth - popoverRect.width - margin),
  );
  const availableHeight = Math.max(140, viewportHeight - top - margin);
  // Без округления: Math.round даёт смещение до 0.5px от центра тулбара.
  propertyPanel.style.left = `${left}px`;
  propertyPanel.style.top = `${top}px`;
  propertyPanel.style.transform = 'none';
  propertyPanel.style.setProperty('--snap-popover-max-height', `${Math.min(520, availableHeight)}px`);
}

function openPropertyPopover() {
  const item = annotations[selectedAnnotationIndex];
  if (!item) {
    console.warn('[microSnap][PROPERTIES] open skipped: no selected annotation', { selectedAnnotationIndex, annotationCount: annotations.length });
    return;
  }
  propertyPopoverOpen = true;
  propertyPanel.hidden = false;
  // Разделители (sep-after) добавляют группам padding+border и меняют ширину
  // полосы (width: max-content). Синхронизируем их ДО позиционирования:
  // иначе панель вырастает уже с зафиксированным left и визуально
  // уезжает на несколько пикселей вправо.
  syncStripSeparators();
  positionToolbarPopover();
  const panelRect = propertyPanel.getBoundingClientRect();
  console.info(`[microSnap][PROPERTIES] opened type=${item.type} panel=${Math.round(panelRect.width)}x${Math.round(panelRect.height)}`);
}

function closePropertyPopover() {
  propertyPopoverOpen = false;
  propertyPanel.hidden = true;
}

function selectRegion(rect) {
  selection = {
    left: Math.max(0, rect.left), top: Math.max(0, rect.top),
    width: Math.min(sourceRect.width - rect.left, rect.width),
    height: Math.min(sourceRect.height - rect.top, rect.height),
  };
  if (selection.width < 5 || selection.height < 5) { selection = null; return; }
  annotations = [];
  undoStack.length = 0; lastUndoKey = ''; lastUndoAt = 0;
  selectedAnnotationIndex = -1;
  activeDraw = null;
  annotationTransform = null;
  closeTextEntry();
  updateRegion(selection);
  elementsPanel.hidden = false;
  closePropertyPopover();
  updatePropertyPanel();
  setTool('select');
  selectionHint.innerHTML = '<span class="hint-dot"></span>Панель сверху · <kbd>Ctrl+Z</kbd> шаг назад · <kbd>Enter</kbd> копировать · <kbd>Esc</kbd> отмена';
}

function dashFor(style) {
  if (style === 'dashed') return [12, 8];
  if (style === 'dotted') return [2, 7];
  return [];
}
function drawArrowHead(context, x1, y1, x2, y2, kind, size) {
  if (!kind || kind === 'none') return;
  if (kind === 'dot') {
    context.beginPath(); context.arc(x2, y2, Math.max(3, size * .22), 0, Math.PI * 2); context.fill(); return;
  }
  const angle = Math.atan2(y2 - y1, x2 - x1);
  context.beginPath();
  context.moveTo(x2, y2);
  context.lineTo(x2 - size * Math.cos(angle - Math.PI / 6), y2 - size * Math.sin(angle - Math.PI / 6));
  context.moveTo(x2, y2);
  context.lineTo(x2 - size * Math.cos(angle + Math.PI / 6), y2 - size * Math.sin(angle + Math.PI / 6));
  context.stroke();
}
function makeFillPattern(context, style, color) {
  if (style === 'solid') return null;
  // Шахматка осталась только в старых аннотациях — рисуем её крестиком.
  const cross = style === 'cross-hatch' || style === 'checker';
  // Бесшовная плитка 8px: диагональные линии с шагом 4px по перпендикуляру
  // (по оси c шаг 4·√2 ≈ 5.66 совпадает с периодом плитки — швов нет).
  const tile = document.createElement('canvas'); tile.width = 8; tile.height = 8;
  const patternContext = tile.getContext('2d');
  patternContext.strokeStyle = color;
  patternContext.globalAlpha = cross ? .4 : .5;
  patternContext.lineWidth = 1.4;
  patternContext.lineCap = 'square';
  patternContext.beginPath();
  const step = 4 * Math.SQRT2;
  for (let c = 0; c < 16; c += step) {
    // Штриховка x + y = c: отрезок проходит плитку насквозь.
    patternContext.moveTo(c - 8, 8);
    patternContext.lineTo(8, c - 8);
  }
  if (cross) {
    for (let c = -step; c <= step; c += step) {
      // Встречная штриховка y = x − c.
      patternContext.moveTo(0, -c);
      patternContext.lineTo(8, 8 - c);
    }
  }
  patternContext.stroke();
  return context.createPattern(tile, 'repeat');
}
function traceBlurRegion(context, item, left, top, width, height) {
  context.beginPath();
  if (item.blurShape === 'ellipse') {
    context.ellipse(left + width / 2, top + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
  } else context.rect(left, top, width, height);
}
const pixelSampleCanvas = document.createElement('canvas');
function traceShape(context, item) {
  const left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
  const width = Math.abs(item.x2 - item.x1), height = Math.abs(item.y2 - item.y1);
  const type = item.shapeType || 'rectangle';
  context.beginPath();
  if (type === 'ellipse' || type === 'circle') {
    const rx = type === 'circle' ? Math.min(width, height) / 2 : width / 2;
    const ry = type === 'circle' ? rx : height / 2;
    const cx = (item.x1 + item.x2) / 2, cy = (item.y1 + item.y2) / 2;
    context.ellipse(cx, cy, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
  } else if (type === 'triangle') {
    context.moveTo(left + width / 2, top); context.lineTo(left + width, top + height); context.lineTo(left, top + height); context.closePath();
  } else if (type === 'diamond') {
    context.moveTo(left + width / 2, top); context.lineTo(left + width, top + height / 2); context.lineTo(left + width / 2, top + height); context.lineTo(left, top + height / 2); context.closePath();
  } else {
    const radius = clamp(Number(item.radius) || 0, 0, Math.min(width, height) / 2);
    if (radius > 0 && typeof context.roundRect === 'function') context.roundRect(left, top, width, height, radius);
    else context.rect(left, top, width, height);
  }
}
function opacityPercent(value, fallback = 100) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return clamp(number <= 1 ? number * 100 : number, 0, 100);
}
function getAnnotationFillBinding(item) {
  if (item?.type === 'text') return {
    enabledKey: 'backgroundEnabled', colorKey: 'backgroundColor',
    opacityKey: 'backgroundOpacity', styleKey: 'backgroundFillStyle',
    defaultColor: '#E9D5FF', defaultOpacity: .86, heading: 'Заливка фона',
  };
  if (item?.type === 'shape') return {
    enabledKey: 'fillEnabled', colorKey: 'fillColor',
    opacityKey: 'fillOpacity', styleKey: 'fillStyle',
    defaultColor: '#E9D5FF', defaultOpacity: .18, heading: 'Заливка фона',
  };
  return null;
}
function getAnnotationFillSettings(item) {
  const binding = getAnnotationFillBinding(item);
  if (!binding) return null;
  return {
    ...binding,
    enabled: Boolean(item[binding.enabledKey]),
    color: item[binding.colorKey] || binding.defaultColor,
    opacity: clamp(Number(item[binding.opacityKey] ?? binding.defaultOpacity), 0, 1),
    style: ['solid', 'hachure', 'cross-hatch', 'checker'].includes(item[binding.styleKey]) ? item[binding.styleKey] : 'solid',
  };
}
function getAnnotationFillPatch(item, values = {}) {
  const binding = getAnnotationFillBinding(item);
  if (!binding) return {};
  const patch = {};
  if (Object.hasOwn(values, 'enabled')) patch[binding.enabledKey] = Boolean(values.enabled);
  if (Object.hasOwn(values, 'color')) patch[binding.colorKey] = values.color;
  if (Object.hasOwn(values, 'opacity')) patch[binding.opacityKey] = clamp(Number(values.opacity), 0, 1);
  if (Object.hasOwn(values, 'style')) patch[binding.styleKey] = values.style;
  return patch;
}
function pushUndoState(key = 'annotation', force = false) {
  const now = performance.now();
  if (!force && key === lastUndoKey && now - lastUndoAt < 450) {
    lastUndoAt = now;
    return;
  }
  const snapshot = JSON.stringify({ annotations, selectedAnnotationIndex, selection, stepCounter });
  if (undoStack.length && undoStack[undoStack.length - 1].snapshot === snapshot) return;
  undoStack.push({ snapshot, key, at: now });
  if (undoStack.length > MAX_UNDO_STEPS) undoStack.shift();
  lastUndoKey = key;
  lastUndoAt = now;
}
function undoLastAction() {
  const previous = undoStack.pop();
  if (!previous) return false;
  try {
    const state = JSON.parse(previous.snapshot);
    annotations = Array.isArray(state.annotations) ? state.annotations : [];
    selectedAnnotationIndex = Number.isInteger(state.selectedAnnotationIndex)
      ? clamp(state.selectedAnnotationIndex, -1, annotations.length - 1) : -1;
    activeDraw = null;
    annotationTransform = null;
    if (Number.isInteger(state.stepCounter)) stepCounter = state.stepCounter;
    if (state.selection && mode === 'select') { selection = state.selection; updateRegion(selection); }
    updatePropertyPanel();
    renderAnnotations();
    lastUndoKey = '';
    return true;
  } catch (error) {
    console.error('[microSnap][UNDO] failed to restore snapshot', error);
    return false;
  }
}

// Пиксель-арт курсор «Обычный» из исходного SVG (стрелка, bbox 1,3–13,22).
const cursorArrowShape = {
  dark: new Path2D('M1 3h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v2H9v1h1v2h1v2h-1v1H8v-1H7v-2H6v-2H5v1H4v1H3v1H1'),
  light: new Path2D('M2 5h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v1h1v1H8v2h1v2h1v2H8v-2H7v-2H6v-1H5v1H4v1H3v1H2'),
  left: 1, top: 3, right: 13, bottom: 22,
};
// Пиксель-арт курсор «Клик» из исходного SVG (рука-указатель, bbox 14,1–31,23).
const cursorHandShape = {
  dark: new Path2D('M19 1h2v1h1v4h2v1h3v1h2v1h1v1h1v7h-1v3h-1v3H19v-3h-1v-2h-1v-2h-1v-2h-1v-1h-1v-3h3v1h1V2h1'),
  light: new Path2D('M21 2v9h1V7h2v4h1V8h2v4h1V9h1v1h1v7h-1v3h-1v2h-8v-2h-1v-2h-1v-2h-1v-2h-1v-1h-1v-2h2v1h1v1h1V2'),
  left: 14, top: 1, right: 31, bottom: 23,
};
// Стандартный размер курсора: системная стрелка занимает 12×19 физических
// пикселей (силуэт битмапа LoadCursor при 100% DPI), масштабируется с DPI
// монитора — как настоящий курсор на снятом экране.
const systemCursorSize = {
  width: Math.max(12, Math.round(12 * (window.devicePixelRatio || 1))),
  height: Math.max(19, Math.round(19 * (window.devicePixelRatio || 1))),
};
function drawAnnotation(context, item) {
  const opacity = opacityPercent(item.opacity, 100) / 100;
  context.save();
  context.globalAlpha *= opacity;
  context.lineJoin = 'round'; context.lineCap = 'round';
  const color = item.color || TOOL_META[item.type]?.color || '#e5484d';
  const stroke = item.borderColor || item.strokeColor || color;
  const lineWidth = Math.max(.5, Number(item.borderWidth ?? item.lineWidth) || (item.type === 'highlight' ? 14 : 3));
  const strokeEnabled = item.borderEnabled ?? (item.strokeEnabled !== false);
  const lineStyle = item.borderStyle || item.lineStyle || 'solid';
  context.strokeStyle = strokeEnabled ? stroke : 'transparent';
  context.fillStyle = color;
  context.lineWidth = lineWidth;
  context.setLineDash(dashFor(lineStyle));

  if (item.type === 'text') {
    const size = clamp(Number(item.fontSize) || 30, 8, 160);
    const weight = item.bold === false ? '400' : '700';
    const style = item.italic ? 'italic ' : '';
    context.font = `${style}${weight} ${size}px ${item.fontFamily || 'Arial, sans-serif'}`;
    context.textBaseline = 'top';
    context.textAlign = item.textAlign || 'center';
    const lines = String(item.text || '').split('\n');
    const lineHeight = size * 1.25;
    const maxWidth = Math.max(16, ...lines.map(line => context.measureText(line).width));
    let top = item.y;
    const verticalAlign = item.textVerticalAlign || item.textVAlign || 'middle';
    if (verticalAlign === 'middle') top -= lines.length * lineHeight / 2;
    if (verticalAlign === 'bottom') top -= lines.length * lineHeight;
    const boxLeft = item.textAlign === 'center' ? item.x - maxWidth / 2 : item.textAlign === 'right' ? item.x - maxWidth : item.x;
    if (item.backgroundEnabled) {
      context.save();
      context.globalAlpha *= clamp(Number(item.backgroundOpacity ?? .86), 0, 1);
      context.fillStyle = makeFillPattern(context, item.backgroundFillStyle || 'solid', item.backgroundColor || '#E9D5FF') || item.backgroundColor || '#E9D5FF';
      context.fillRect(boxLeft - 5, top - 3, maxWidth + 10, lines.length * lineHeight + 6);
      context.restore();
    }
    context.fillStyle = color;
    lines.forEach((line, index) => {
      context.fillText(line, item.x, top + index * lineHeight);
      if (item.underline) {
        const textWidth = context.measureText(line).width;
        const x = item.textAlign === 'center' ? item.x - textWidth / 2 : item.textAlign === 'right' ? item.x - textWidth : item.x;
        context.beginPath(); context.moveTo(x, top + (index + 1) * lineHeight - 2); context.lineTo(x + textWidth, top + (index + 1) * lineHeight - 2);
        context.strokeStyle = color; context.lineWidth = Math.max(1, size / 18); context.setLineDash([]); context.stroke();
      }
    });
  } else if (item.type === 'arrow' || item.type === 'line') {
    strokeSegment(context, item);
    if (item.type === 'arrow') {
      const head = Math.max(15, Math.min(32, context.canvas.width * .025, lineWidth * 4));
      drawArrowHead(context, item.x1, item.y1, item.x2, item.y2, item.endCap || 'arrow', head);
      if (item.startCap && item.startCap !== 'none') drawArrowHead(context, item.x2, item.y2, item.x1, item.y1, item.startCap, head);
    }
  } else if (item.type === 'shape') {
    traceShape(context, item);
    if (item.fillEnabled ?? item.fillMode === 'colored') {
      context.save(); context.globalAlpha *= clamp(Number(item.fillOpacity ?? .18), 0, 1);
      context.fillStyle = makeFillPattern(context, item.fillStyle || 'solid', item.fillColor || '#E9D5FF') || item.fillColor || '#E9D5FF';
      context.fill(); context.restore();
    }
    if (strokeEnabled) context.stroke();
    if (lineStyle === 'double' && strokeEnabled) {
      context.save(); context.lineWidth = Math.max(1, lineWidth * .32); context.setLineDash([]); context.strokeStyle = stroke; context.stroke(); context.restore();
    }
  } else if (item.type === 'blur') {
    const left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
    const width = Math.max(1, Math.abs(item.x2 - item.x1)), height = Math.max(1, Math.abs(item.y2 - item.y1));
    context.save(); traceBlurRegion(context, item, left, top, width, height); context.clip();
    context.setLineDash([]);
    if (item.blurType === 'pixelate') {
      // Пикселизация: уменьшаем область до «пиксельной» сетки и растягиваем обратно.
      const pixel = clamp(Number(item.blurAmount) || 12, 2, 32) / 3;
      const sampleWidth = Math.max(1, Math.round(width / pixel));
      const sampleHeight = Math.max(1, Math.round(height / pixel));
      pixelSampleCanvas.width = sampleWidth; pixelSampleCanvas.height = sampleHeight;
      const sampleContext = pixelSampleCanvas.getContext('2d');
      sampleContext.clearRect(0, 0, sampleWidth, sampleHeight);
      sampleContext.drawImage(revealCanvas, left, top, width, height, 0, 0, sampleWidth, sampleHeight);
      context.imageSmoothingEnabled = false;
      context.drawImage(pixelSampleCanvas, 0, 0, sampleWidth, sampleHeight, left, top, width, height);
      context.imageSmoothingEnabled = true;
    } else {
      context.filter = `blur(${clamp(Number(item.blurAmount) || 12, 2, 32)}px)`;
      context.drawImage(revealCanvas, 0, 0); context.filter = 'none';
    }
    context.restore();
    if (strokeEnabled) {
      context.save(); traceBlurRegion(context, item, left, top, width, height);
      context.strokeStyle = stroke; context.lineWidth = Math.max(1, lineWidth / 2); context.stroke();
      context.restore();
    }
  } else if (item.type === 'highlight') {
    const points = Array.isArray(item.points) ? item.points : [];
    if (points.length > 1) {
      context.beginPath(); context.moveTo(points[0].x, points[0].y);
      for (let index = 1; index < points.length; index += 1) context.lineTo(points[index].x, points[index].y);
      context.strokeStyle = item.borderColor || color; context.lineWidth = clamp(Number(item.borderWidth ?? item.markerWidth ?? item.lineWidth) || 14, 2, 64);
      context.globalAlpha *= .34; context.setLineDash([]); context.stroke();
    }
  } else if (item.type === 'step') {
    const left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
    const width = Math.max(2, Math.abs(item.x2 - item.x1)), height = Math.max(2, Math.abs(item.y2 - item.y1));
    const centerX = left + width / 2, centerY = top + height / 2;
    // A solid, tapered callout tail joins the numbered ellipse (ShareX style).
    const tailGeometry = stepTailGeometry(item);
    context.setLineDash([]);
    context.fillStyle = color;
    if (tailGeometry) {
      const dx = tailGeometry.tailX - centerX, dy = tailGeometry.tailY - centerY;
      const length = Math.hypot(dx, dy);
      if (length > Math.min(width, height) / 2) {
        const nx = -dy / length, ny = dx / length;
        const halfBase = Math.min(width, height) * .43;
        context.beginPath();
        context.moveTo(centerX + nx * halfBase, centerY + ny * halfBase);
        context.quadraticCurveTo(tailGeometry.controlX + nx * halfBase * .35, tailGeometry.controlY + ny * halfBase * .35, tailGeometry.tailX, tailGeometry.tailY);
        context.quadraticCurveTo(tailGeometry.controlX - nx * halfBase * .35, tailGeometry.controlY - ny * halfBase * .35, centerX - nx * halfBase, centerY - ny * halfBase);
        context.closePath(); context.fill();
      }
    }
    context.beginPath();
    context.ellipse(centerX, centerY, width / 2, height / 2, 0, 0, Math.PI * 2);
    context.fill();
    const fontSize = Math.max(9, Math.min(width, height) * .52);
    context.font = `700 ${fontSize}px Arial, sans-serif`;
    context.textAlign = 'center'; context.textBaseline = 'middle';
    context.fillStyle = '#FFFFFF';
    context.fillText(String(clamp(Math.round(Number(item.step)) || 1, 1, 999)), centerX, centerY + fontSize * .05);
  } else if (item.type === 'cursor') {
    const factor = clamp(Number(item.cursorSize) || 100, 25, 400) / 100;
    const left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
    // Пиксель-арт курсор: тёмная подложка + белое тело, как в исходном SVG.
    const shape = (item.cursorStyle || 'default') === 'click' ? cursorHandShape : cursorArrowShape;
    const shapeWidth = shape.right - shape.left, shapeHeight = shape.bottom - shape.top;
    // Пропорции фигуры зафиксированы: ширина выводится из высоты, деформации нет.
    const height = Math.max(2, Math.abs(item.y2 - item.y1)) * factor;
    const width = height * shapeWidth / shapeHeight;
    context.save();
    context.setLineDash([]);
    context.translate(left, top);
    context.scale(width / shapeWidth, height / shapeHeight);
    context.translate(-shape.left, -shape.top);
    context.fillStyle = '#1F2328';
    context.fill(shape.dark);
    context.fillStyle = '#FFFFFF';
    context.fill(shape.light);
    context.restore();
  } else if (item.type === 'image') {
    const image = getCachedImage(item.src);
    if (image?.complete && image.naturalWidth) {
      const left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
      const width = Math.max(1, Math.abs(item.x2 - item.x1)), height = Math.max(1, Math.abs(item.y2 - item.y1));
      context.drawImage(image, left, top, width, height);
      if (strokeEnabled) { context.setLineDash([]); context.strokeRect(left, top, width, height); }
    }
  } else if (item.type === 'screen-image') {
    // Предпросмотр выделения области; в аннотации не сохраняется —
    // при отпускании кнопки область вырезается в картинку-элемент.
    const left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
    const width = Math.max(1, Math.abs(item.x2 - item.x1)), height = Math.max(1, Math.abs(item.y2 - item.y1));
    context.setLineDash([6, 4]);
    context.strokeStyle = '#1E66F5';
    context.lineWidth = Math.max(1.5, lineWidth);
    context.strokeRect(left, top, width, height);
  }
  context.restore();
}
function annotationBounds(item, context) {
  if (item.type === 'text') {
    const size = Number(item.fontSize) || 30;
    context.save(); context.font = `${item.italic ? 'italic ' : ''}${item.bold === false ? '400' : '700'} ${size}px ${item.fontFamily || 'Arial, sans-serif'}`;
    const lines = String(item.text || '').split('\n');
    const width = Math.max(16, ...lines.map(line => context.measureText(line).width));
    context.restore();
    const align = item.textAlign || 'center';
    const left = align === 'center' ? item.x - width / 2 : align === 'right' ? item.x - width : item.x;
    const verticalAlign = item.textVerticalAlign || item.textVAlign || 'middle';
    const top = verticalAlign === 'middle' ? item.y - (lines.length * size * 1.25) / 2 : verticalAlign === 'bottom' ? item.y - lines.length * size * 1.25 : item.y;
    const padding = item.backgroundEnabled ? 6 : 0;
    return { left: left - padding, top: top - padding, right: left + width + padding, bottom: top + lines.length * size * 1.25 + padding };
  }
  if (item.type === 'highlight' && item.points?.length) {
    const xs = item.points.map(point => point.x), ys = item.points.map(point => point.y);
    const pad = opacityPercent(item.opacity, 100) * 0 + (Number(item.borderWidth ?? item.markerWidth) || 14) / 2;
    return { left: Math.min(...xs) - pad, top: Math.min(...ys) - pad, right: Math.max(...xs) + pad, bottom: Math.max(...ys) + pad };
  }
  if (item.type === 'step') {
    // Границы облачка вместе с кончиком хвоста и точкой изгиба.
    let left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
    let right = Math.max(item.x1, item.x2), bottom = Math.max(item.y1, item.y2);
    const extend = (x, y) => { left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y); };
    const tailX = Number(item.tailX), tailY = Number(item.tailY);
    if (Number.isFinite(tailX) && Number.isFinite(tailY)) extend(tailX, tailY);
    const bendX = Number(item.tailBendX), bendY = Number(item.tailBendY);
    if (Number.isFinite(bendX) && Number.isFinite(bendY)) extend(bendX, bendY);
    const pad = Math.max(6, Math.min(right - left, bottom - top) * .06);
    return { left: left - pad, top: top - pad, right: right + pad, bottom: bottom + pad };
  }
  if (item.type === 'cursor') {
    // Курсор масштабируется пропорционально: ширина выводится из высоты
    // с учётом пропорций выбранной фигуры, деформации нет.
    const factor = clamp(Number(item.cursorSize) || 100, 25, 400) / 100;
    const left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
    const shape = (item.cursorStyle || 'default') === 'click' ? cursorHandShape : cursorArrowShape;
    const height = Math.max(2, Math.abs(item.y2 - item.y1)) * factor;
    const width = height * (shape.right - shape.left) / (shape.bottom - shape.top);
    return { left, top, right: left + width, bottom: top + height };
  }
  const pad = Math.max(0, Number(item.borderWidth ?? item.lineWidth) || 0) / 2;
  return { left: Math.min(item.x1, item.x2) - pad, top: Math.min(item.y1, item.y2) - pad, right: Math.max(item.x1, item.x2) + pad, bottom: Math.max(item.y1, item.y2) + pad };
}
// Границы для ручек ресайза. У курсора вынесены наружу на запас: маленький
// курсор плотно окружён ручками, и вместо переноса пользователь цепляет
// ресайз. Запас больше радиуса хвата ручки, чтобы клик по самому курсору
// всегда означал перенос.
function resizeHandleBounds(item, context) {
  const bounds = annotationBounds(item, context);
  if (item.type !== 'cursor') return bounds;
  const canvasRect = annotationCanvas.getBoundingClientRect();
  const margin = Math.max(14, Math.round(16 * annotationCanvas.width / Math.max(1, canvasRect.width)));
  return { left: bounds.left - margin, top: bounds.top - margin, right: bounds.right + margin, bottom: bounds.bottom + margin };
}
// Точка попадания с учётом внешних ручек курсора: ручки вынесены наружу,
// поэтому интерактивная зона выбранного курсора шире его тела. Иначе до
// внешних ручек не дотянуться — hit-тест отбрасывает точку ещё до их поиска.
function findInteractiveAnnotation(point) {
  let hit = findAnnotationAtPoint(point);
  if (hit < 0 && selectedAnnotationIndex >= 0) {
    const selected = annotations[selectedAnnotationIndex];
    if (selected?.type === 'cursor') {
      const zone = resizeHandleBounds(selected, annotationCanvas.getContext('2d'));
      const canvasRect = annotationCanvas.getBoundingClientRect();
      const radius = Math.max(9, 11 * annotationCanvas.width / Math.max(1, canvasRect.width));
      if (point.x >= zone.left - radius && point.x <= zone.right + radius && point.y >= zone.top - radius && point.y <= zone.bottom + radius) {
        hit = selectedAnnotationIndex;
      }
    }
  }
  return hit;
}
function renderSelectedAnnotation() {
  if (!selectionCanvas.width || !selectionCanvas.height) return;
  const context = selectionCanvas.getContext('2d'); context.clearRect(0, 0, selectionCanvas.width, selectionCanvas.height);
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  // Рамка и ручки — по границам ручек ресайза (у курсора вынесены наружу).
  const bounds = resizeHandleBounds(item, context); const padding = 7;
  context.save(); context.strokeStyle = '#1E66F5'; context.lineWidth = Math.max(2, Math.round(selectionCanvas.width / 1000)); context.setLineDash([7, 5]);
  context.strokeRect(bounds.left - padding, bounds.top - padding, Math.max(8, bounds.right - bounds.left + padding * 2), Math.max(8, bounds.bottom - bounds.top + padding * 2));
  context.setLineDash([]); context.fillStyle = '#1E66F5'; const handle = Math.max(6, Math.round(selectionCanvas.width / 170));
  // Ручки ресайза: у «Шага» ресайзится только облачко — ручки по его углам.
  const handlePoints = item.type === 'step'
    ? [
        [Math.min(item.x1, item.x2), Math.min(item.y1, item.y2)], [Math.max(item.x1, item.x2), Math.min(item.y1, item.y2)],
        [Math.min(item.x1, item.x2), Math.max(item.y1, item.y2)], [Math.max(item.x1, item.x2), Math.max(item.y1, item.y2)],
      ]
    : [[bounds.left, bounds.top], [bounds.right, bounds.top], [bounds.left, bounds.bottom], [bounds.right, bounds.bottom]];
  handlePoints.forEach(([x, y]) => context.fillRect(x - handle / 2, y - handle / 2, handle, handle));
  // Tail editing handles are UI only, never included in the exported screenshot.
  if (item.type === 'step') {
    const tail = stepTailGeometry(item);
    if (tail) for (const [x, y] of [[tail.tailX, tail.tailY], [tail.midX, tail.midY]]) {
      context.beginPath(); context.arc(x, y, handle * .6, 0, Math.PI * 2);
      context.fillStyle = '#FFFFFF'; context.fill(); context.stroke();
    }
  }
  context.restore();
}
function renderAnnotations(preview = null) {
  if (!annotationCanvas.width || !annotationCanvas.height) return;
  const context = annotationCanvas.getContext('2d'); context.clearRect(0, 0, annotationCanvas.width, annotationCanvas.height);
  annotations.forEach(item => drawAnnotation(context, item));
  if (preview && preview.type !== 'screen-image') drawAnnotation(context, preview);
  renderSelectedAnnotation();
}
function pointOnCanvas(event) {
  const rect = annotationCanvas.getBoundingClientRect();
  return { x: clamp((event.clientX - rect.left) * annotationCanvas.width / rect.width, 0, annotationCanvas.width), y: clamp((event.clientY - rect.top) * annotationCanvas.height / rect.height, 0, annotationCanvas.height) };
}
function findAnnotationAtPoint(point) {
  const context = annotationCanvas.getContext('2d');
  for (let index = annotations.length - 1; index >= 0; index -= 1) {
    const item = annotations[index]; const bounds = annotationBounds(item, context); const padding = Math.max(9, (Number(item.lineWidth) || 3) + 5);
    if (item.type === 'arrow' || item.type === 'line') {
      if (distanceToSegment(point, item) <= padding * 1.6) return index;
    } else if (point.x >= bounds.left - padding && point.x <= bounds.right + padding && point.y >= bounds.top - padding && point.y <= bounds.bottom + padding) return index;
  }
  return -1;
}

function syncInspectorSelect(select) {
  if (!select) return;
  const wrapper = select.closest('[data-inspector-select]');
  if (!wrapper) return;
  const selected = [...select.options].find(option => option.value === select.value);
  const valueLabel = wrapper.querySelector('.inspector-select-value');
  const optionButton = [...wrapper.querySelectorAll('[data-inspector-option]')].find(option => option.dataset.value === select.value);
  if (valueLabel && optionButton) {
    // Иконочная опция копируется в триггер целиком; текстовая — обновляет подпись.
    // Шрифт триггера всегда интерфейсный: своим шрифтом показываются только
    // опции в раскрытом списке выбора шрифта.
    const icon = optionButton.querySelector('svg');
    if (icon) valueLabel.innerHTML = icon.outerHTML;
    else valueLabel.textContent = optionButton.textContent.trim();
    valueLabel.style.fontFamily = '';
  }
  wrapper.querySelectorAll('[data-inspector-option]').forEach(option => {
    const active = option.dataset.value === select.value;
    option.classList.toggle('is-selected', active);
    option.setAttribute('aria-selected', String(active));
  });
}
function initializeInspectorSelectMenus() {
  const wrappers = [...propertyPanel.querySelectorAll('[data-inspector-select]')];
  const closeOthers = except => wrappers.forEach(wrapper => {
    if (wrapper === except) return;
    wrapper.classList.remove('is-open');
    wrapper.querySelector('.inspector-select-trigger')?.setAttribute('aria-expanded', 'false');
    const menu = wrapper.querySelector('.inspector-select-menu');
    if (menu) menu.hidden = true;
  });
  wrappers.forEach(wrapper => {
    const select = wrapper.querySelector('select');
    const trigger = wrapper.querySelector('.inspector-select-trigger');
    const menu = wrapper.querySelector('.inspector-select-menu');
    const options = [...wrapper.querySelectorAll('[data-inspector-option]')];
    if (!select || !trigger || !menu || !options.length) return;
    const close = restore => {
      wrapper.classList.remove('is-open'); trigger.setAttribute('aria-expanded', 'false'); menu.hidden = true;
      if (restore) trigger.focus();
    };
    const open = () => {
      closeOthers(wrapper); wrapper.classList.add('is-open'); trigger.setAttribute('aria-expanded', 'true'); menu.hidden = false;
      (options.find(option => option.dataset.value === select.value) || options[0])?.focus();
    };
    trigger.addEventListener('click', () => wrapper.classList.contains('is-open') ? close(false) : open());
    options.forEach(option => option.addEventListener('click', () => {
      if (select.value !== option.dataset.value) {
        select.value = option.dataset.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      close(true);
    }));
    select.addEventListener('change', () => syncInspectorSelect(select));
    wrapper.addEventListener('keydown', event => {
      if (!wrapper.classList.contains('is-open')) {
        if (event.target === trigger && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) { event.preventDefault(); open(); }
        return;
      }
      const activeIndex = options.indexOf(document.activeElement);
      let next = activeIndex;
      if (event.key === 'ArrowDown') next = Math.min(options.length - 1, Math.max(0, activeIndex) + 1);
      else if (event.key === 'ArrowUp') next = Math.max(0, activeIndex - 1);
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = options.length - 1;
      else if (event.key === 'Escape') { event.preventDefault(); close(true); return; }
      else if (event.key === 'Tab') { close(false); return; }
      else return;
      event.preventDefault(); options[next]?.focus();
    });
    syncInspectorSelect(select);
  });
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('[data-inspector-select]')) closeOthers(null);
  });
  propertyPanel.addEventListener('keydown', event => { if (event.key === 'Escape') closeOthers(null); });
}
function syncInspectorChoices(item) {
  const fill = getAnnotationFillSettings(item);
  propertyPanel.querySelectorAll('[data-border-style]').forEach(button => {
    const active = String(button.dataset.borderStyle) === String(item.borderStyle || 'solid');
    button.classList.toggle('is-active', active); button.setAttribute('aria-pressed', String(active));
  });
  propertyPanel.querySelectorAll('[data-text-align]').forEach(button => {
    const active = button.dataset.textAlign === (item.textAlign || 'center');
    button.classList.toggle('is-active', active); button.setAttribute('aria-pressed', String(active));
  });
  const borderEnabled = Boolean(item.borderEnabled);
  const borderStyleRow = document.getElementById('annotation-border-style-row');
  const isMarker = item.type === 'highlight';
  if (borderStyleRow) borderStyleRow.hidden = item.type === 'text' || isMarker || !borderEnabled;
  const fillEnabled = Boolean(fill?.enabled);
  const fillSection = document.getElementById('annotation-fill-style');
  // Активный чип паттерна показывает реальный цвет заливки; выключенная
  // заливка оставляет все чипы серыми, а color picker — приглушённым.
  if (fillSection) fillSection.style.setProperty('--fill-chip-color', fillEnabled ? (fill?.color || '#E9D5FF') : '#C2C6D2');
  const fillPicker = document.getElementById('annotation-fill-picker');
  if (fillPicker) fillPicker.classList.toggle('is-dim', !fillEnabled);
  propertyPanel.querySelectorAll('[data-fill-style]').forEach(button => {
    const active = Boolean(fillEnabled) && button.dataset.fillStyle === (fill?.style || 'solid');
    button.classList.toggle('is-active', active); button.setAttribute('aria-pressed', String(active));
  });
  propertyPanel.querySelectorAll('[data-blur-shape]').forEach(button => {
    const active = button.dataset.blurShape === (item.blurShape || 'rectangle');
    button.classList.toggle('is-active', active); button.setAttribute('aria-pressed', String(active));
  });
  propertyPanel.querySelectorAll('[data-blur-type]').forEach(button => {
    const active = button.dataset.blurType === (item.blurType || 'blur');
    button.classList.toggle('is-active', active); button.setAttribute('aria-pressed', String(active));
  });
  propertyPanel.querySelectorAll('[data-cursor-style]').forEach(button => {
    const active = button.dataset.cursorStyle === (item.cursorStyle || 'default');
    button.classList.toggle('is-active', active); button.setAttribute('aria-pressed', String(active));
  });
  ['#annotation-font-family', '#annotation-arrow-start-cap', '#annotation-arrow-end-cap', '#annotation-shape-type']
    .forEach(selector => syncInspectorSelect(document.querySelector(selector)));
  syncStripSeparators();
}
// Разделители полосы: между соседними видимыми группами в одной строке.
// Если следующая группа ушла на новую строку (перенос), разделитель не ставим —
// иначе линия висит у правого края строки.
function syncStripSeparators() {
  const strip = document.getElementById('props-strip');
  if (!strip) return;
  const groups = [...strip.querySelectorAll('.pgroup')].filter(group => !group.hidden && group.offsetParent);
  groups.forEach(group => group.classList.remove('sep-after'));
  for (let index = 0; index < groups.length - 1; index += 1) {
    if (groups[index].offsetTop !== groups[index + 1].offsetTop) continue;
    groups[index].classList.add('sep-after');
  }
}
function updatePropertyPanel() {
  const item = annotations[selectedAnnotationIndex];
  if (!item) { closePropertyPopover(); return; }

  const isText = item.type === 'text';
  const isArrow = item.type === 'arrow';
  const isShape = item.type === 'shape';
  const isMarker = item.type === 'highlight';
  const isBlur = item.type === 'blur';
  const isStep = item.type === 'step';
  const isCursor = item.type === 'cursor';
  const isStamp = isStep || isCursor;
  const fill = getAnnotationFillSettings(item);
  document.getElementById('annotation-text-content').hidden = !(isText || isArrow || isStep);
  document.getElementById('annotation-font-group').hidden = !isText;
  document.getElementById('annotation-size-group').hidden = !isText;
  document.getElementById('annotation-style-group').hidden = !isText;
  document.getElementById('annotation-align-group').hidden = !isText;
  document.getElementById('annotation-border-group').hidden = isText || isStamp;
  document.getElementById('annotation-arrow-ends').hidden = !isArrow;
  document.getElementById('annotation-shape-type-control').hidden = !isShape;
  document.getElementById('annotation-step-number-group').hidden = !isStep;
  document.getElementById('annotation-cursor-style-group').hidden = !isCursor;
  document.getElementById('annotation-cursor-size-group').hidden = !isCursor;
  document.getElementById('annotation-fill-style').hidden = !fill;
  document.getElementById('annotation-fill-opacity-group').hidden = !(fill && fill.enabled);
  document.getElementById('annotation-radius-group').hidden = !isShape;
  document.getElementById('annotation-blur-style').hidden = !isBlur;
  document.getElementById('annotation-blur-shape-group').hidden = !isBlur;
  document.getElementById('annotation-blur-type-group').hidden = !isBlur;
  document.getElementById('annotation-opacity-style').hidden = isCursor;
  document.getElementById('annotation-fill-heading').textContent = fill?.heading || 'Заливка';
  document.getElementById('annotation-outline-heading').textContent = isMarker ? 'Маркер' : 'Обводка';
  document.getElementById('annotation-color-label').textContent = 'Цвет';

  const textColor = item.color || '#000000';
  const outlineColor = item.borderColor || item.strokeColor || item.color || '#e5484d';
  document.getElementById('annotation-text').value = item.text || '';
  document.getElementById('annotation-font-family').value = item.fontFamily || 'Arial, sans-serif';
  document.getElementById('annotation-size').value = String(item.fontSize || 30);
  document.getElementById('annotation-color').value = isText ? textColor : (isArrow ? outlineColor : textColor);
  document.getElementById('annotation-color-value').textContent = (isText ? textColor : outlineColor).toUpperCase();
  document.getElementById('annotation-bold').setAttribute('aria-pressed', String(item.bold !== false));
  document.getElementById('annotation-italic').setAttribute('aria-pressed', String(Boolean(item.italic)));
  document.getElementById('annotation-underline').setAttribute('aria-pressed', String(Boolean(item.underline)));
  document.getElementById('annotation-shape-type').value = item.shapeType || 'rectangle';
  document.getElementById('annotation-border-enabled').checked = Boolean(item.borderEnabled);
  // Чип «прозрачной обводки»: активен, когда обводка выключена;
  // цвет и толщина при этом приглушены.
  const borderOn = Boolean(item.borderEnabled);
  const borderToggle = document.getElementById('annotation-border-toggle');
  if (borderToggle) {
    borderToggle.classList.toggle('on', !borderOn);
    borderToggle.setAttribute('aria-pressed', String(!borderOn));
  }
  document.getElementById('annotation-border-color')?.closest('.pcolor')?.classList.toggle('is-dim', !borderOn);
  document.getElementById('annotation-border-width')?.closest('.pnum')?.classList.toggle('is-dim', !borderOn);
  document.getElementById('annotation-border-color').value = outlineColor;
  document.getElementById('annotation-border-style').value = item.borderStyle || 'solid';
  document.getElementById('annotation-border-width').value = String(item.borderWidth ?? (isMarker ? item.markerWidth || 14 : item.lineWidth || 3));
  document.getElementById('annotation-radius').value = String(clamp(Number(item.radius) || 0, 0, 100));
  document.getElementById('annotation-step-number').value = String(clamp(Math.round(Number(item.step)) || 1, 1, 999));
  const cursorSize = clamp(Math.round(Number(item.cursorSize) || 100), 25, 400);
  document.getElementById('annotation-cursor-size').value = String(cursorSize);
  document.getElementById('annotation-cursor-size-value').textContent = `${cursorSize}%`;
  document.getElementById('annotation-arrow-start-cap').value = item.startCap || 'none';
  document.getElementById('annotation-arrow-end-cap').value = item.endCap || 'arrow';
  propertyBlurAmount.value = String(clamp(Number(item.blurAmount) || 12, 2, 32));
  document.getElementById('annotation-blur-amount-value').textContent = `${propertyBlurAmount.value}`;
  document.getElementById('annotation-fill-enabled').checked = Boolean(fill?.enabled);
  document.getElementById('annotation-fill-color').value = fill?.color || '#E9D5FF';
  document.getElementById('annotation-fill-color-value').textContent = (fill?.color || '#E9D5FF').toUpperCase();
  document.getElementById('annotation-fill-opacity').value = String(Math.round((fill?.opacity ?? .18) * 100));
  document.getElementById('annotation-fill-opacity-value').textContent = `${Math.round((fill?.opacity ?? .18) * 100)}%`;
  const opacity = opacityPercent(item.opacity, 100);
  document.getElementById('annotation-opacity').value = String(opacity);
  document.getElementById('annotation-opacity-value').textContent = `${Math.round(opacity)}%`;
  // Видимость поповера выставляем ДО синхронизации choices: иначе
  // syncStripSeparators измеряет группы при скрытой панели (offsetParent
  // у всех null) и разделители не вешаются.
  propertyPanel.hidden = !propertyPopoverOpen;
  syncInspectorChoices(item);

  if (propertyPopoverOpen) {
    // Разделители зависят от набора видимых групп и меняют ширину полосы,
    // поэтому пересчитываем их до позиционирования поповера.
    syncStripSeparators();
    positionToolbarPopover();
  }
}

function updateSelectedAnnotation(patch, historyKey = 'property') {
  const item = annotations[selectedAnnotationIndex];
  if (!item) return;
  pushUndoState(historyKey);
  Object.assign(item, patch);
  rememberToolProperties(item, patch);
  syncInspectorChoices(item);
  renderAnnotations();
}
function openTextEntry(point) {
  const rect = region.getBoundingClientRect(); pendingText = point; textEditingIndex = -1;
  textEntryWrap.style.left = `${clamp(rect.left + point.x / (annotationCanvas.width / rect.width), 8, window.innerWidth - 288)}px`;
  textEntryWrap.style.top = `${clamp(rect.top + point.y / (annotationCanvas.height / rect.height), 8, window.innerHeight - 46)}px`;
  textEntryWrap.hidden = false; textEntry.focus();
}
function closeTextEntry() { textEntryWrap.hidden = true; textEntry.value = ''; pendingText = null; textEditingIndex = -1; }
// Re-opens the inline text field for an existing text annotation (double-click edit).
function beginTextEditing(index) {
  const item = annotations[index];
  if (!item || item.type !== 'text') return;
  const rect = region.getBoundingClientRect();
  const point = { x: item.x, y: item.y };
  textEntryWrap.style.left = `${clamp(rect.left + point.x / (annotationCanvas.width / rect.width), 8, window.innerWidth - 288)}px`;
  textEntryWrap.style.top = `${clamp(rect.top + point.y / (annotationCanvas.height / rect.height), 8, window.innerHeight - 46)}px`;
  textEntry.value = item.text || '';
  pendingText = point;
  textEditingIndex = index;
  textEntryWrap.hidden = false;
  textEntry.focus();
  textEntry.select();
}
function saveTextEntry() {
  const text = textEntry.value.trim();
  if (text && textEditingIndex >= 0) {
    pushUndoState('edit-text', true);
    annotations[textEditingIndex].text = text;
    selectedAnnotationIndex = textEditingIndex;
    renderAnnotations(); updatePropertyPanel();
    openPropertyPopover();
    setTool('select');
  } else if (text && pendingText) {
    const item = applyToolPreferences({ type: 'text', x: pendingText.x, y: pendingText.y, text, color: '#000000', fontFamily: 'Arial, sans-serif', fontSize: Math.max(22, Math.round(annotationCanvas.width / 32)), bold: true, italic: false, underline: false, textAlign: 'center', textVerticalAlign: 'middle', backgroundEnabled: false, backgroundColor: '#E9D5FF', backgroundOpacity: .86, backgroundFillStyle: 'solid', opacity: 100 }, toolPreferences);
    pushUndoState('create-text', true); annotations.push(item); selectedAnnotationIndex = annotations.length - 1; renderAnnotations(); updatePropertyPanel();
    // ShareX behavior: new element's properties show immediately.
    openPropertyPopover();
    // Return to the select tool right away so the element can be moved/resized.
    setTool('select');
  }
  closeTextEntry();
}
function defaultDrawItem(tool, point) {
  const meta = TOOL_META[tool];
  const paintColor = '#e5484d';
  const baseWidth = tool === 'highlight' ? 14 : Math.max(2, Math.round(annotationCanvas.width / 650));
  const base = { type: tool, x1: point.x, y1: point.y, x2: point.x, y2: point.y, color: paintColor, strokeColor: paintColor, borderColor: paintColor, borderEnabled: tool !== 'text', borderWidth: baseWidth, borderStyle: 'solid', lineWidth: baseWidth, lineStyle: 'solid', opacity: 100, fillEnabled: false, fillColor: '#E9D5FF', fillOpacity: .18, fillStyle: 'solid', backgroundEnabled: false, backgroundColor: '#E9D5FF', backgroundOpacity: .86, backgroundFillStyle: 'solid', strokeEnabled: true, shapeType: 'rectangle', radius: 0, blurShape: 'rectangle', blurType: 'blur' };
  if (tool === 'arrow') return { ...base, startCap: 'none', endCap: 'arrow' };
  if (tool === 'blur') return { ...base, blurAmount: 12 };
  if (tool === 'highlight') return { ...base, points: [{ x: point.x, y: point.y }], markerWidth: 14, borderWidth: 14, opacity: 100 };
  if (tool === 'step') return { ...base, step: stepCounter, tailX: point.x, tailY: point.y, borderEnabled: false, borderWidth: 0 };
  if (tool === 'cursor') return { ...base, cursorStyle: 'default', cursorSize: 100, borderEnabled: false, borderWidth: 0 };
  return base;
}

function newDrawItem(tool, point) {
  return applyToolPreferences(defaultDrawItem(tool, point), toolPreferences, tool);
}

// Общий конструктор элемента-картинки (из буфера или вырезанной с экрана).
function makeImageItem(x1, y1, x2, y2, src, preferenceTool = 'image') {
  return applyToolPreferences({ preferenceTool, type: 'image', x1, y1, x2, y2, src, color: '#e5484d', strokeColor: '#e5484d', borderColor: '#e5484d', borderEnabled: false, borderWidth: 3, borderStyle: 'solid', lineWidth: 3, lineStyle: 'solid', opacity: 100, fillEnabled: false, fillColor: '#E9D5FF', fillOpacity: .18, fillStyle: 'solid', backgroundEnabled: false, backgroundColor: '#E9D5FF', backgroundOpacity: .86, backgroundFillStyle: 'solid', strokeEnabled: true, shapeType: 'rectangle', radius: 0, blurShape: 'rectangle', blurType: 'blur' }, toolPreferences, preferenceTool);
}
// Вырезает выбранную область в картинку-элемент. Координаты области —
// экранные (screenX*), относительно видимого снимка: область можно тянуть
// и за пределами текущего региона, пиксели берутся из полного снимка экрана.
function readScreenImageCrop(drawItem) {
  if (!refreshSourceMetrics()) return null;
  const values = [drawItem.screenX1, drawItem.screenY1, drawItem.screenX2, drawItem.screenY2];
  if (!values.every(Number.isFinite)) return null;
  const rect = boundedScreenRect({ x: values[0], y: values[1] }, { x: values[2], y: values[3] }, sourceRect.width, sourceRect.height);
  if (rect.width < 4 || rect.height < 4) return null;
  const crop = cropMetrics(rect);
  if (crop.width < 4 || crop.height < 4) return null;
  const cropped = document.createElement('canvas');
  cropped.width = crop.width; cropped.height = crop.height;
  cropped.getContext('2d').drawImage(sourceImage, crop.left, crop.top, crop.width, crop.height, 0, 0, crop.width, crop.height);
  return { ...crop, image: cropped.toDataURL('image/png') };
}

function addScreenImage(crop, fromPeer = false) {
  const origin = cropMetrics(selection);
  const position = fromPeer ? { left: origin.left, top: origin.top } : crop;
  const placeScale = Math.min(1, annotationCanvas.width / crop.width, annotationCanvas.height / crop.height);
  const placeWidth = Math.max(1, Math.round(crop.width * placeScale));
  const placeHeight = Math.max(1, Math.round(crop.height * placeScale));
  const x1 = clamp(position.left - origin.left, 0, Math.max(0, annotationCanvas.width - placeWidth));
  const y1 = clamp(position.top - origin.top, 0, Math.max(0, annotationCanvas.height - placeHeight));
  const item = makeImageItem(x1, y1, x1 + placeWidth, y1 + placeHeight, crop.image, 'screen-image');
  pushUndoState('create-screen-image', true);
  annotations.push(item);
  selectedAnnotationIndex = annotations.length - 1;
  return item;
}

// Картинка из буфера обмена: dataURL хранится прямо в элементе, поэтому
// undo/redo и клонирование работают без дополнительного состояния.
const clipboardImageCache = new Map();
function getCachedImage(src) {
  if (!src) return null;
  let image = clipboardImageCache.get(src);
  if (!image) {
    image = new Image();
    image.onload = () => renderAnnotations();
    image.src = src;
    clipboardImageCache.set(src, image);
  }
  return image;
}
function addImageAnnotation(dataUrl, center) {
  const image = new Image();
  image.onload = () => {
    const maxWidth = Math.max(120, Math.round(annotationCanvas.width * .45));
    const scale = Math.min(1, maxWidth / Math.max(1, image.naturalWidth));
    const width = Math.max(24, Math.round(image.naturalWidth * scale));
    const height = Math.max(24, Math.round(image.naturalHeight * scale));
    const x1 = clamp(center.x - width / 2, 0, Math.max(0, annotationCanvas.width - width));
    const y1 = clamp(center.y - height / 2, 0, Math.max(0, annotationCanvas.height - height));
    const item = makeImageItem(x1, y1, x1 + width, y1 + height, dataUrl);
    pushUndoState('create-image', true);
    annotations.push(item);
    selectedAnnotationIndex = annotations.length - 1;
    renderAnnotations(); updatePropertyPanel();
    openPropertyPopover();
    setTool('select');
  };
  image.onerror = () => showError('Не удалось прочитать картинку из буфера обмена');
  image.src = dataUrl;
}
async function placeClipboardImage(center) {
  let dataUrl = null;
  try {
    const clipboardItems = await navigator.clipboard.read();
    for (const clipboardItem of clipboardItems) {
      const type = clipboardItem.types.find(candidate => candidate.startsWith('image/'));
      if (!type) continue;
      const blob = await clipboardItem.getType(type);
      dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      break;
    }
  } catch (error) {
    console.warn('[microSnap][CLIPBOARD] read failed:', error);
  }
  if (!dataUrl) { showError('В буфере нет картинки. Скопируй её и нажми Ctrl+V на снимке.'); return; }
  addImageAnnotation(dataUrl, center);
}
// Резервный путь: Ctrl+V вставляет картинку в центр снимка, даже если
// navigator.clipboard.read() недоступен в вебвью.
window.addEventListener('paste', event => {
  if (!selection) return;
  if (event.target?.closest?.('input, textarea, [contenteditable]')) return;
  const imageItem = [...(event.clipboardData?.items || [])].find(candidate => candidate.type.startsWith('image/'));
  if (!imageItem) return;
  const blob = imageItem.getAsFile();
  if (!blob) return;
  event.preventDefault();
  const reader = new FileReader();
  reader.onload = () => addImageAnnotation(String(reader.result), { x: annotationCanvas.width / 2, y: annotationCanvas.height / 2 });
  reader.readAsDataURL(blob);
});
function beginSelection(event) {
  if (mode !== 'select' || event.button !== 0 || event.target.closest('.snap-ui')) return false;
  closeTextEntry(); if (!refreshSourceMetrics()) return false;
  const start = { x: event.clientX - sourceRect.left, y: event.clientY - sourceRect.top };
  if (start.x < 0 || start.y < 0 || start.x > sourceRect.width || start.y > sourceRect.height) return false;
  selection = null; annotations = []; selectedAnnotationIndex = -1; activeDraw = null;
  elementsPanel.hidden = true; propertyPanel.hidden = true; region.hidden = true;
  dragStart = start; updateRegion({ left: start.x, top: start.y, width: 1, height: 1 }); region.hidden = true;
  root.setPointerCapture?.(event.pointerId); return true;
}
function findResizeHandle(point, bounds) {
  const canvasRect = annotationCanvas.getBoundingClientRect();
  const radius = Math.max(9, 11 * annotationCanvas.width / Math.max(1, canvasRect.width));
  // Corners win over edges, then the four edges are draggable too (ShareX-style).
  const corners = [
    ['nw', bounds.left, bounds.top], ['ne', bounds.right, bounds.top],
    ['sw', bounds.left, bounds.bottom], ['se', bounds.right, bounds.bottom],
  ];
  const corner = corners.find(([, x, y]) => Math.hypot(point.x - x, point.y - y) <= radius)?.[0];
  if (corner) return corner;
  const nearLeft = Math.abs(point.x - bounds.left) <= radius;
  const nearRight = Math.abs(point.x - bounds.right) <= radius;
  const nearTop = Math.abs(point.y - bounds.top) <= radius;
  const nearBottom = Math.abs(point.y - bounds.bottom) <= radius;
  const withinX = point.x >= bounds.left - radius && point.x <= bounds.right + radius;
  const withinY = point.y >= bounds.top - radius && point.y <= bounds.bottom + radius;
  if (nearLeft && withinY) return 'w';
  if (nearRight && withinY) return 'e';
  if (nearTop && withinX) return 'n';
  if (nearBottom && withinX) return 's';
  return null;
}
// Геометрия хвоста «Шага»: старт на краю облачка, изгиб (контрольная точка
// Безье) и кончик. Без заданного изгиба контрольная точка лежит на середине
// отрезка — хвост прямой.
function stepTailGeometry(item) {
  const tailX = Number(item.tailX), tailY = Number(item.tailY);
  if (!Number.isFinite(tailX) || !Number.isFinite(tailY)) return null;
  const left = Math.min(item.x1, item.x2), top = Math.min(item.y1, item.y2);
  const width = Math.max(2, Math.abs(item.x2 - item.x1)), height = Math.max(2, Math.abs(item.y2 - item.y1));
  const centerX = left + width / 2, centerY = top + height / 2;
  const deltaX = tailX - centerX, deltaY = tailY - centerY;
  const edgeScaleX = Math.abs(deltaX) > 1e-6 ? width / 2 / Math.abs(deltaX) : Infinity;
  const edgeScaleY = Math.abs(deltaY) > 1e-6 ? height / 2 / Math.abs(deltaY) : Infinity;
  const edgeScale = Math.min(1, Math.min(edgeScaleX, edgeScaleY));
  const startX = centerX + deltaX * edgeScale, startY = centerY + deltaY * edgeScale;
  const bendX = Number(item.tailBendX), bendY = Number(item.tailBendY);
  const hasBend = Number.isFinite(bendX) && Number.isFinite(bendY);
  const controlX = hasBend ? bendX : (startX + tailX) / 2;
  const controlY = hasBend ? bendY : (startY + tailY) / 2;
  return {
    startX, startY, controlX, controlY, tailX, tailY,
    // Точка на кривой при t = 0.5 — визуальная середина хвоста (точка изгиба).
    midX: startX * .25 + controlX * .5 + tailX * .25,
    midY: startY * .25 + controlY * .5 + tailY * .25,
  };
}
// Зона хвата хвоста «Шага»: 'bend' (точка изгиба) или 'tail' (кончик).
// Точка внутри облачка всегда означает перенос или ресайз, а не тягу за хвост.
function stepTailMode(item, point) {
  const geometry = stepTailGeometry(item);
  if (!geometry) return null;
  if (point.x >= Math.min(item.x1, item.x2) && point.x <= Math.max(item.x1, item.x2)
    && point.y >= Math.min(item.y1, item.y2) && point.y <= Math.max(item.y1, item.y2)) return null;
  const canvasRect = annotationCanvas.getBoundingClientRect();
  const radius = Math.max(12, 14 * annotationCanvas.width / Math.max(1, canvasRect.width));
  if (Math.hypot(point.x - geometry.midX, point.y - geometry.midY) <= radius) return 'bend';
  if (Math.hypot(point.x - geometry.tailX, point.y - geometry.tailY) <= radius) return 'tail';
  return null;
}

function cloneAnnotation(item) { return JSON.parse(JSON.stringify(item)); }

function beginAnnotation(event) {
  if (!selection || event.button !== 0) return false;
  const point = pointOnCanvas(event);

  if (activeTool === 'select') {
    const hit = findInteractiveAnnotation(point);
    if (hit < 0) {
      selectedAnnotationIndex = -1;
      annotationTransform = null;
      updatePropertyPanel();
      renderAnnotations();
      return true;
    }
    selectedAnnotationIndex = hit;
    const item = annotations[hit];
    const context = annotationCanvas.getContext('2d');
    const bounds = annotationBounds(item, context);
    let handle = findResizeHandle(point, resizeHandleBounds(item, context));
    let transformMode = handle ? 'resize' : 'move';
    if (item.type === 'step') {
      // Приоритет хвата: точка изгиба → кончик хвоста → ручка облачка → перенос.
      const tailMode = stepTailMode(item, point);
      if (tailMode) {
        transformMode = tailMode;
      } else {
        handle = findResizeHandle(point, {
          left: Math.min(item.x1, item.x2), top: Math.min(item.y1, item.y2),
          right: Math.max(item.x1, item.x2), bottom: Math.max(item.y1, item.y2),
        });
        transformMode = handle ? 'resize' : 'move';
      }
    }
    annotationTransform = { mode: transformMode, handle, index: hit, start: point, original: cloneAnnotation(item), originalBounds: bounds, undoSaved: false };
    annotationCanvas.setPointerCapture?.(event.pointerId);
    updatePropertyPanel();
    // ShareX behavior: selecting an element immediately shows its properties
    // below the toolbar (no "Properties" button press needed).
    openPropertyPopover();
    renderAnnotations();
    event.preventDefault();
    return true;
  }

  if (activeTool === 'text') {
    selectedAnnotationIndex = -1;
    updatePropertyPanel();
    openTextEntry(point);
    event.preventDefault();
    return true;
  }

  if (activeTool === 'image') {
    selectedAnnotationIndex = -1;
    updatePropertyPanel();
    void placeClipboardImage(point);
    event.preventDefault();
    return true;
  }

  selectedAnnotationIndex = -1;
  updatePropertyPanel();
  activeDraw = newDrawItem(activeTool, point);
  if (activeTool === 'screen-image' && sourceRect) {
    // Сырые координаты относительно видимого снимка: область можно выбрать
    // и за пределами текущего региона (пиксели берутся из полного снимка).
    activeDraw.screenX1 = activeDraw.screenX2 = event.clientX - sourceRect.left;
    activeDraw.screenY1 = activeDraw.screenY2 = event.clientY - sourceRect.top;
    root.setPointerCapture?.(event.pointerId);
    updateScreenCropPreview(activeDraw);
  } else annotationCanvas.setPointerCapture?.(event.pointerId);
  renderAnnotations(activeDraw);
  event.preventDefault();
  return true;
}

function setTool(nextTool) {
  if (!TOOL_META[nextTool]) return;
  const previousTool = activeTool;
  activeTool = nextTool;
  if (previousTool !== nextTool && nextTool === 'screen-image' && mode === 'select' && selection) {
    const sequence = sessionSequence;
    invoke('micro_snap_screen_image', { action: 'begin' }).then(id => {
      if (sequence === sessionSequence && activeTool === 'screen-image') ownCropId = id;
      else if (id) void invoke('micro_snap_screen_image', { action: 'cancel', id }).catch(console.warn);
    }).catch(console.warn);
  } else if (nextTool !== 'screen-image' && ownCropId) {
    const id = ownCropId;
    ownCropId = null;
    void invoke('micro_snap_screen_image', { action: 'cancel', id }).catch(console.warn);
  }
  region.classList.toggle('region-resizable', Boolean(selection && mode === 'select' && nextTool === 'select'));
  if (nextTool !== 'screen-image') screenCropPreview.hidden = true;
  document.querySelectorAll('.snap-tool-button[data-tool]').forEach(button => button.classList.toggle('selected', button.dataset.tool === nextTool));
  annotationCanvas.style.cursor = nextTool === 'text' ? 'text' : nextTool === 'select' ? 'default' : 'crosshair';
}

function transformSelectedAnnotation(point) {
  if (!annotationTransform) return;
  const { mode: transformMode, index, original, originalBounds, start, handle } = annotationTransform;
  const item = annotations[index];
  if (!item) return;
  let dx = point.x - start.x;
  let dy = point.y - start.y;

  if (transformMode === 'move') {
    dx = clamp(dx, -originalBounds.left, annotationCanvas.width - originalBounds.right);
    dy = clamp(dy, -originalBounds.top, annotationCanvas.height - originalBounds.bottom);
    if (Math.abs(dx) < .25 && Math.abs(dy) < .25) return;
    if (!annotationTransform.undoSaved) { pushUndoState('transform', true); annotationTransform.undoSaved = true; }
    Object.assign(item, cloneAnnotation(original));
    if (item.type === 'text') { item.x = original.x + dx; item.y = original.y + dy; }
    else if (item.type === 'highlight') { item.points = original.points.map(value => ({ x: value.x + dx, y: value.y + dy })); }
    else { item.x1 = original.x1 + dx; item.y1 = original.y1 + dy; item.x2 = original.x2 + dx; item.y2 = original.y2 + dy; }
    // Хвост «Шага» при переносе облачка остаётся на месте: кончик продолжает
    // указывать на ту же точку, как при ресайзе. Точка старта хвоста
    // пересчитывается на краю облачка при отрисовке, а тянуть сам хвост
    // можно отдельно за кончик и за точку изгиба.
    renderAnnotations();
    return;
  }

  const boundedPoint = { x: clamp(point.x, 0, annotationCanvas.width), y: clamp(point.y, 0, annotationCanvas.height) };
  if (transformMode === 'tail' || transformMode === 'bend') {
    // Тянут кончик хвоста (куда указывает) или точку изгиба (форма хвоста).
    if (!annotationTransform.undoSaved) { pushUndoState('transform', true); annotationTransform.undoSaved = true; }
    Object.assign(item, cloneAnnotation(original));
    if (transformMode === 'bend') {
      item.tailBendX = boundedPoint.x; item.tailBendY = boundedPoint.y;
    } else {
      item.tailX = boundedPoint.x; item.tailY = boundedPoint.y;
    }
    renderAnnotations();
    return;
  }
  if (item.type === 'step') {
    // Ресайз облачка за ручки. Хвост не двигается: кончик продолжает
    // указывать на тот же элемент, изгиб пересчитывается при отрисовке.
    const minSize = 14;
    const bubble = {
      left: Math.min(original.x1, original.x2), top: Math.min(original.y1, original.y2),
      right: Math.max(original.x1, original.x2), bottom: Math.max(original.y1, original.y2),
    };
    const next = { ...bubble };
    if (handle.includes('e')) next.right = Math.max(bubble.left + minSize, boundedPoint.x);
    if (handle.includes('w')) next.left = Math.min(bubble.right - minSize, boundedPoint.x);
    if (handle.includes('s')) next.bottom = Math.max(bubble.top + minSize, boundedPoint.y);
    if (handle.includes('n')) next.top = Math.min(bubble.bottom - minSize, boundedPoint.y);
    if (!annotationTransform.undoSaved) { pushUndoState('transform', true); annotationTransform.undoSaved = true; }
    Object.assign(item, cloneAnnotation(original));
    item.x1 = next.left; item.y1 = next.top; item.x2 = next.right; item.y2 = next.bottom;
    renderAnnotations();
    return;
  }
  if (item.type === 'cursor') {
    // Пропорциональное масштабирование: деформации нет, меняется только
    // cursorSize. Якорь — противоположный угол, тянуть можно в любую сторону.
    const anchorX = handle.includes('w') ? originalBounds.right : originalBounds.left;
    const anchorY = handle.includes('n') ? originalBounds.bottom : originalBounds.top;
    let scale = 0;
    if (handle.includes('e') || handle.includes('w')) {
      scale = Math.abs(boundedPoint.x - anchorX) / Math.max(2, originalBounds.right - originalBounds.left);
    }
    if (handle.includes('n') || handle.includes('s')) {
      scale = Math.max(scale, Math.abs(boundedPoint.y - anchorY) / Math.max(2, originalBounds.bottom - originalBounds.top));
    }
    const nextSize = clamp(Math.round((Number(original.cursorSize) || 100) * scale), 25, 400);
    const baseWidth = Math.max(2, Math.abs(original.x2 - original.x1));
    const baseHeight = Math.max(2, Math.abs(original.y2 - original.y1));
    const factor = nextSize / 100;
    const shape = (item.cursorStyle || 'default') === 'click' ? cursorHandShape : cursorArrowShape;
    const renderedWidth = baseHeight * factor * (shape.right - shape.left) / (shape.bottom - shape.top);
    if (!annotationTransform.undoSaved) { pushUndoState('transform', true); annotationTransform.undoSaved = true; }
    Object.assign(item, cloneAnnotation(original));
    item.cursorSize = nextSize;
    item.x1 = handle.includes('w') ? anchorX - renderedWidth : originalBounds.left;
    item.y1 = handle.includes('n') ? anchorY - baseHeight * factor : originalBounds.top;
    item.x2 = item.x1 + baseWidth;
    item.y2 = item.y1 + baseHeight;
    renderAnnotations();
    return;
  }
  // Each dragged edge moves on its own and the opposite edges stay anchored,
  // so pulling a corner grows the element only in that corner's direction and
  // edges never flip to the opposite side.
  const minSize = 8;
  const next = { left: originalBounds.left, top: originalBounds.top, right: originalBounds.right, bottom: originalBounds.bottom };
  if (handle.includes('e')) next.right = Math.max(originalBounds.left + minSize, boundedPoint.x);
  if (handle.includes('w')) next.left = Math.min(originalBounds.right - minSize, boundedPoint.x);
  if (handle.includes('s')) next.bottom = Math.max(originalBounds.top + minSize, boundedPoint.y);
  if (handle.includes('n')) next.top = Math.min(originalBounds.bottom - minSize, boundedPoint.y);
  if (!annotationTransform.undoSaved) { pushUndoState('transform', true); annotationTransform.undoSaved = true; }
  const oldWidth = Math.max(1, originalBounds.right - originalBounds.left);
  const oldHeight = Math.max(1, originalBounds.bottom - originalBounds.top);
  const scaleX = (next.right - next.left) / oldWidth;
  const scaleY = (next.bottom - next.top) / oldHeight;
  const mapX = value => next.left + (value - originalBounds.left) * scaleX;
  const mapY = value => next.top + (value - originalBounds.top) * scaleY;

  Object.assign(item, cloneAnnotation(original));
  if (item.type === 'text') {
    item.x = mapX(original.x);
    item.y = mapY(original.y);
    item.fontSize = clamp(Math.round(original.fontSize * Math.sqrt(scaleX * scaleY)), 8, 160);
  } else if (item.type === 'highlight') {
    item.points = original.points.map(value => ({ x: mapX(value.x), y: mapY(value.y) }));
    item.markerWidth = clamp(original.markerWidth * Math.sqrt(scaleX * scaleY), 2, 64);
    item.lineWidth = item.markerWidth;
  } else {
    item.x1 = mapX(original.x1); item.y1 = mapY(original.y1);
    item.x2 = mapX(original.x2); item.y2 = mapY(original.y2);
  }
  renderAnnotations();
}

// Toolbar uses the same icon assets, shortcut digits and accent mapping as microRecord.
elementsPanel.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.tool) {
    setTool(button.dataset.tool === activeTool ? 'select' : button.dataset.tool);
    closePropertyPopover();
    event.stopPropagation();
    return;
  }
});

propertyPanel.addEventListener('pointerdown', event => event.stopPropagation());
propertyPanel.addEventListener('click', event => event.stopPropagation());

annotationCanvas.addEventListener('dblclick', event => {
  if (!selection || activeTool !== 'select') return;
  const hit = findAnnotationAtPoint(pointOnCanvas(event));
  if (hit < 0) return;
  selectedAnnotationIndex = hit;
  updatePropertyPanel();
  const item = annotations[hit];
  if (item?.type === 'text') beginTextEditing(hit);
  else openPropertyPopover();
  event.preventDefault();
});

function updateScreenCropPreview(draw) {
  if (!sourceRect) return;
  const rect = boundedScreenRect({ x: draw.screenX1, y: draw.screenY1 }, { x: draw.screenX2, y: draw.screenY2 }, sourceRect.width, sourceRect.height);
  const visual = visualLayer.getBoundingClientRect();
  Object.assign(screenCropPreview.style, {
    left: `${sourceRect.left - visual.left + rect.left}px`, top: `${sourceRect.top - visual.top + rect.top}px`,
    width: `${rect.width}px`, height: `${rect.height}px`,
  });
  screenCropPreview.hidden = false;
}
function updateRegionResize(event) {
  const state = regionResize;
  if (!state || !sourceRect) return;
  const next = resizeRegion(state.original, state.handle, event.clientX - state.x, event.clientY - state.y, sourceRect.width, sourceRect.height);
  if (!state.changed && Object.keys(next).every(key => next[key] === state.original[key])) return;
  if (!state.changed) { pushUndoState('resize-region', true); state.changed = true; }
  const before = cropMetrics(state.original), after = cropMetrics(next);
  annotations = state.annotations.map(item => translateAnnotation(item, before.left - after.left, before.top - after.top));
  selection = next;
  updateRegion(selection);
}
root.addEventListener('pointerdown', event => {
  const insideToolbar = event.target.closest('#elements-panel');
  const insidePopover = event.target.closest('#property-panel');
  if (propertyPopoverOpen && !insideToolbar && !insidePopover) closePropertyPopover();
  if (event.target.closest('.snap-ui') || event.target.closest('#text-entry-wrap')) return;
  if (event.button !== 0) return;
  root.focus({ preventScroll: true });
  if (peerCrop && refreshSourceMetrics()) {
    const x = event.clientX - sourceRect.left;
    const y = event.clientY - sourceRect.top;
    peerCrop.draw = { screenX1: x, screenY1: y, screenX2: x, screenY2: y };
    root.setPointerCapture?.(event.pointerId);
    updateScreenCropPreview(peerCrop.draw);
    event.preventDefault();
    return;
  }
  const handle = event.target.closest('[data-region-resize]');
  if (handle && selection && mode === 'select' && activeTool === 'select') {
    regionResize = { handle: handle.dataset.regionResize, original: { ...selection }, x: event.clientX, y: event.clientY, annotations: annotations.map(cloneAnnotation), changed: false };
    root.setPointerCapture?.(event.pointerId);
    event.preventDefault(); return;
  }
  if (event.target === annotationCanvas && selection) { beginAnnotation(event); return; }
  if (mode === 'editor') return;
  // «Картинка с экрана»: тянуть область можно в любом месте видимого
  // снимка, включая затемнённую зону вне текущего региона — это не
  // выбор нового региона, и старая область с аннотациями не сбрасывается.
  if (selection && activeTool === 'screen-image') { beginAnnotation(event); return; }
  beginSelection(event);
});
root.addEventListener('pointermove', event => {
  if (peerCrop?.draw) {
    peerCrop.draw.screenX2 = event.clientX - sourceRect.left;
    peerCrop.draw.screenY2 = event.clientY - sourceRect.top;
    updateScreenCropPreview(peerCrop.draw);
    return;
  }
  if (regionResize) { updateRegionResize(event); return; }
  if (dragStart) {
    const point = { x: event.clientX - sourceRect.left, y: event.clientY - sourceRect.top };
    const rect = boundedScreenRect(dragStart, point, sourceRect.width, sourceRect.height);
    updateRegion(rect); region.hidden = false; return;
  }
  if (annotationTransform) { transformSelectedAnnotation(pointOnCanvas(event)); return; }
  if (activeDraw) {
    const point = pointOnCanvas(event); activeDraw.x2 = point.x; activeDraw.y2 = point.y;
    if (activeDraw.type === 'screen-image' && sourceRect) {
      activeDraw.screenX2 = event.clientX - sourceRect.left;
      activeDraw.screenY2 = event.clientY - sourceRect.top;
      updateScreenCropPreview(activeDraw);
    }
    if (activeDraw.type === 'highlight') {
      const previous = activeDraw.points[activeDraw.points.length - 1];
      if (!previous || Math.hypot(point.x - previous.x, point.y - previous.y) >= 1.5) activeDraw.points.push(point);
    }
    renderAnnotations(activeDraw);
    return;
  }
  if (selection && activeTool === 'select' && event.target === annotationCanvas) {
    const point = pointOnCanvas(event);
    const hit = findInteractiveAnnotation(point);
    if (hit >= 0 && hit === selectedAnnotationIndex) {
      const hoverItem = annotations[hit];
      const cursors = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' };
      if (hoverItem.type === 'step') {
        // Хвост/изгиб → crosshair, ручки облачка → курсоры ресайза, тело → move.
        if (stepTailMode(hoverItem, point)) annotationCanvas.style.cursor = 'crosshair';
        else {
          const hoverHandle = findResizeHandle(point, {
            left: Math.min(hoverItem.x1, hoverItem.x2), top: Math.min(hoverItem.y1, hoverItem.y2),
            right: Math.max(hoverItem.x1, hoverItem.x2), bottom: Math.max(hoverItem.y1, hoverItem.y2),
          });
          annotationCanvas.style.cursor = hoverHandle ? cursors[hoverHandle] : 'move';
        }
      } else {
        const handle = findResizeHandle(point, resizeHandleBounds(hoverItem, annotationCanvas.getContext('2d')));
        annotationCanvas.style.cursor = cursors[handle] || 'move';
      }
    } else annotationCanvas.style.cursor = hit >= 0 ? 'move' : 'default';
  }
});
root.addEventListener('pointerup', event => {
  if (peerCrop?.draw) {
    const { id, draw } = peerCrop;
    peerCrop.draw = null;
    screenCropPreview.hidden = true;
    draw.screenX2 = event.clientX - sourceRect.left;
    draw.screenY2 = event.clientY - sourceRect.top;
    const crop = readScreenImageCrop(draw);
    if (crop) {
      const { image, width, height } = crop;
      void invoke('micro_snap_screen_image', { action: 'complete', id, image, width, height })
        .catch(error => showError(String(error)));
    }
    return;
  }
  if (regionResize) { updateRegionResize(event); regionResize = null; updatePropertyPanel(); return; }
  if (dragStart) {
    const point = { x: event.clientX - sourceRect.left, y: event.clientY - sourceRect.top };
    const rect = boundedScreenRect(dragStart, point, sourceRect.width, sourceRect.height);
    dragStart = null;
    if (rect.width >= 5 && rect.height >= 5) selectRegion(rect); else { region.hidden = true; selection = null; }
    return;
  }
  if (annotationTransform) {
    transformSelectedAnnotation(pointOnCanvas(event));
    annotationTransform = null;
    updatePropertyPanel();
    renderAnnotations();
    return;
  }
  if (activeDraw) {
    const point = pointOnCanvas(event); activeDraw.x2 = point.x; activeDraw.y2 = point.y;
    if (activeDraw.type === 'highlight') {
      const previous = activeDraw.points[activeDraw.points.length - 1];
      if (!previous || Math.hypot(point.x - previous.x, point.y - previous.y) >= 1) activeDraw.points.push(point);
    }
    const isStamp = activeDraw.type === 'step' || activeDraw.type === 'cursor';
    const dragDistance = Math.hypot(activeDraw.x2 - activeDraw.x1, activeDraw.y2 - activeDraw.y1);
    if (activeDraw.type === 'screen-image') {
      // Область снимка превращается в картинку-элемент (можно двигать/ресайзить).
      if (sourceRect) {
        activeDraw.screenX2 = event.clientX - sourceRect.left;
        activeDraw.screenY2 = event.clientY - sourceRect.top;
      }
      const screenDistance = Number.isFinite(Number(activeDraw.screenX1)) && Number.isFinite(Number(activeDraw.screenX2))
        ? Math.hypot(activeDraw.screenX2 - activeDraw.screenX1, activeDraw.screenY2 - activeDraw.screenY1)
        : dragDistance;
      const cropped = screenDistance > 2 ? readScreenImageCrop(activeDraw) : null;
      if (cropped) addScreenImage(cropped);
      activeDraw = null; screenCropPreview.hidden = true; renderAnnotations(); updatePropertyPanel();
      if (cropped) {
        openPropertyPopover(); setTool('select');
        showError('Область вырезана в картинку — её можно двигать и менять в размере.');
      }
      return;
    }
    // Штампы (шаг/курсор): короткий клик ставит элемент стандартного размера,
    // протягивание мышью задаёт размер вручную.
    let committed = activeDraw;
    if (isStamp && dragDistance <= 2) {
      // Штамп: шаг масштабируется от ширины снимка, курсор — точно как
      // системный (12×19 логических пикселей × DPI, см. systemCursorSize).
      const size = activeDraw.type === 'step'
        ? Math.max(34, Math.round(annotationCanvas.width / 28))
        : systemCursorSize.height;
      committed = {
        ...activeDraw,
        x2: Math.min(annotationCanvas.width, activeDraw.x1 + (activeDraw.type === 'step' ? size : Math.round(size * 12 / 19))),
        y2: Math.min(annotationCanvas.height, activeDraw.y1 + size),
      };
    }
    if (committed.type === 'step') {
      // Хвост по умолчанию торчит вниз от облачка; кончик потом тянут мышью.
      const bubbleLeft = Math.min(committed.x1, committed.x2), bubbleTop = Math.min(committed.y1, committed.y2);
      const bubbleWidth = Math.abs(committed.x2 - committed.x1), bubbleHeight = Math.abs(committed.y2 - committed.y1);
      committed.tailX = Math.min(annotationCanvas.width, bubbleLeft + bubbleWidth / 2);
      committed.tailY = Math.min(annotationCanvas.height, bubbleTop + bubbleHeight + Math.max(44, bubbleHeight * 1.1));
      // Прямой хвост: изгиб — в середине отрезка до кончика.
      const tailGeometry = stepTailGeometry(committed);
      if (tailGeometry) {
        committed.tailBendX = (tailGeometry.startX + tailGeometry.tailX) / 2;
        committed.tailBendY = (tailGeometry.startY + tailGeometry.tailY) / 2;
      }
    }
    const shouldCommit = activeDraw.type === 'highlight'
      ? activeDraw.points.length > 1
      : isStamp || dragDistance > 2;
    if (shouldCommit) {
      pushUndoState(`create-${activeDraw.type}`, true);
      annotations.push(committed); selectedAnnotationIndex = annotations.length - 1;
      if (committed.type === 'step') stepCounter += 1;
    }
    activeDraw = null; renderAnnotations(); updatePropertyPanel();
    // ShareX behavior: the freshly placed element stays selected and its
    // properties appear right away.
    if (shouldCommit) openPropertyPopover();
    // After placing an element return to the select tool so
    // the new element can be moved/resized immediately.
    setTool('select');
  }
});

// Full MicroRecord-compatible annotation properties adapted to a static screenshot.
textEntry.addEventListener('keydown', event => {
  event.stopPropagation();
  if (event.key === 'Enter') { event.preventDefault(); saveTextEntry(); }
  else if (event.key === 'Escape') { event.preventDefault(); closeTextEntry(); }
});
propertyText.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey) event.stopPropagation(); });
propertyText.addEventListener('input', () => updateSelectedAnnotation({ text: propertyText.value }, 'text'));
propertyFontSize.addEventListener('input', () => updateSelectedAnnotation({ fontSize: clamp(Number(propertyFontSize.value) || 30, 8, 160) }, 'font-size'));
propertyPanel.querySelectorAll('[data-size-step]').forEach(button => button.addEventListener('click', () => {
  const next = clamp((Number(propertyFontSize.value) || 30) + Number(button.dataset.sizeStep), 8, 160);
  propertyFontSize.value = String(next);
  propertyFontSize.dispatchEvent(new Event('input', { bubbles: true }));
}));
propertyPanel.querySelectorAll('[data-width-step]').forEach(button => button.addEventListener('click', () => {
  const borderWidthInput = document.getElementById('annotation-border-width');
  const next = clamp((Number(borderWidthInput.value) || 2) + Number(button.dataset.widthStep), .5, 64);
  borderWidthInput.value = String(next);
  borderWidthInput.dispatchEvent(new Event('change', { bubbles: true }));
}));
propertyPanel.querySelectorAll('[data-radius-step]').forEach(button => button.addEventListener('click', () => {
  const radiusInput = document.getElementById('annotation-radius');
  const next = clamp((Number(radiusInput.value) || 0) + Number(button.dataset.radiusStep), 0, 100);
  radiusInput.value = String(next);
  radiusInput.dispatchEvent(new Event('input', { bubbles: true }));
}));
document.getElementById('annotation-font-family').addEventListener('change', event => updateSelectedAnnotation({ fontFamily: event.target.value }, 'font-family'));
document.getElementById('annotation-bold').addEventListener('click', event => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  const bold = item.bold === false; updateSelectedAnnotation({ bold }, 'text-bold');
  event.currentTarget.setAttribute('aria-pressed', String(bold));
});
document.getElementById('annotation-italic').addEventListener('click', event => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  const italic = !item.italic; updateSelectedAnnotation({ italic }, 'text-italic'); event.currentTarget.setAttribute('aria-pressed', String(italic));
});
document.getElementById('annotation-underline').addEventListener('click', event => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  const underline = !item.underline; updateSelectedAnnotation({ underline }, 'text-underline'); event.currentTarget.setAttribute('aria-pressed', String(underline));
});
propertyColor.addEventListener('input', event => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  const patch = ['arrow','line'].includes(item.type)
    ? { color: event.target.value, borderColor: event.target.value, borderEnabled: true }
    : { color: event.target.value };
  document.getElementById('annotation-color-value').textContent = event.target.value.toUpperCase();
  updateSelectedAnnotation(patch, 'element-color');
});
document.getElementById('annotation-border-color').addEventListener('input', event => {
  document.getElementById('annotation-border-enabled').checked = true;
  const item = annotations[selectedAnnotationIndex];
  const patch = ['arrow','line'].includes(item?.type)
    ? { color: event.target.value, borderColor: event.target.value, borderEnabled: true }
    : { borderColor: event.target.value, borderEnabled: true };
  updateSelectedAnnotation(patch, 'border-color');
  // Чип «прозрачной обводки» и приглушение контролов обновляются сразу.
  updatePropertyPanel();
});
document.getElementById('annotation-border-enabled').addEventListener('change', event => updateSelectedAnnotation({ borderEnabled: event.target.checked }, 'border-enabled'));
document.getElementById('annotation-border-toggle').addEventListener('click', () => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  updateSelectedAnnotation({ borderEnabled: !(item.borderEnabled ?? true) }, 'border-enabled');
  updatePropertyPanel();
});
document.getElementById('annotation-border-style').addEventListener('change', event => updateSelectedAnnotation({ borderStyle: event.target.value, borderEnabled: true }, 'border-style'));
document.getElementById('annotation-border-width').addEventListener('change', event => {
  const width = clamp(Number(event.target.value) || 2, .5, 64);
  updateSelectedAnnotation({ borderWidth: width, lineWidth: width, markerWidth: width, borderEnabled: true }, 'border-width');
  updatePropertyPanel();
});
document.getElementById('annotation-arrow-start-cap').addEventListener('change', event => updateSelectedAnnotation({ startCap: event.target.value }, 'arrow-start-cap'));
document.getElementById('annotation-arrow-end-cap').addEventListener('change', event => updateSelectedAnnotation({ endCap: event.target.value }, 'arrow-end-cap'));
propertyShapeType.addEventListener('change', event => updateSelectedAnnotation({ shapeType: event.target.value }, 'shape-type'));
document.getElementById('annotation-fill-enabled').addEventListener('change', event => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  updateSelectedAnnotation(getAnnotationFillPatch(item, { enabled: event.target.checked }), 'fill-enabled');
  // Слайдер прозрачности фона появляется/исчезает вместе с заливкой.
  updatePropertyPanel();
});
document.getElementById('annotation-fill-color').addEventListener('input', event => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  document.getElementById('annotation-fill-enabled').checked = true;
  document.getElementById('annotation-fill-color-value').textContent = event.target.value.toUpperCase();
  updateSelectedAnnotation(getAnnotationFillPatch(item, { color: event.target.value, enabled: true }), 'fill-color');
  updatePropertyPanel();
});
document.getElementById('annotation-fill-opacity').addEventListener('input', event => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  const value = clamp(Number(event.target.value), 0, 100) / 100;
  document.getElementById('annotation-fill-opacity-value').textContent = `${Math.round(value * 100)}%`;
  updateSelectedAnnotation(getAnnotationFillPatch(item, { opacity: value }), 'fill-opacity');
});
document.getElementById('annotation-opacity').addEventListener('input', event => {
  const value = clamp(Number(event.target.value) || 100, 10, 100);
  document.getElementById('annotation-opacity-value').textContent = `${value}%`;
  updateSelectedAnnotation({ opacity: value }, 'opacity');
});
propertyBlurAmount.addEventListener('input', event => {
  const value = clamp(Number(event.target.value) || 12, 2, 32);
  document.getElementById('annotation-blur-amount-value').textContent = `${value}`;
  updateSelectedAnnotation({ blurAmount: value }, 'blur-amount');
});
document.getElementById('annotation-radius').addEventListener('input', event => {
  const value = clamp(Math.round(Number(event.target.value) || 0), 0, 100);
  updateSelectedAnnotation({ radius: value }, 'shape-radius');
});
propertyPanel.querySelectorAll('[data-text-align]').forEach(button => button.addEventListener('click', () => {
  const item = annotations[selectedAnnotationIndex];
  const nextAlign = button.dataset.textAlign;
  if (!item || item.type !== 'text') { updateSelectedAnnotation({ textAlign: nextAlign }, 'text-align'); return; }
  if ((item.textAlign || 'center') === nextAlign) return;
  // Блок остаётся на месте: выравниваются строки внутри блока.
  // После смены выравнивания сдвигаем якорь так, чтобы левая граница
  // блока не изменилась.
  const context = annotationCanvas.getContext('2d');
  const before = annotationBounds(item, context);
  const after = annotationBounds({ ...item, textAlign: nextAlign }, context);
  updateSelectedAnnotation({ textAlign: nextAlign, x: item.x + before.left - after.left }, 'text-align');
}));
propertyPanel.querySelectorAll('[data-blur-shape]').forEach(button => button.addEventListener('click', () => updateSelectedAnnotation({ blurShape: button.dataset.blurShape }, 'blur-shape')));
propertyPanel.querySelectorAll('[data-blur-type]').forEach(button => button.addEventListener('click', () => updateSelectedAnnotation({ blurType: button.dataset.blurType }, 'blur-type')));
propertyPanel.querySelectorAll('[data-cursor-style]').forEach(button => button.addEventListener('click', () => updateSelectedAnnotation({ cursorStyle: button.dataset.cursorStyle }, 'cursor-style')));
const cursorSizeInput = document.getElementById('annotation-cursor-size');
cursorSizeInput.addEventListener('input', event => {
  const value = clamp(Number(event.target.value) || 100, 25, 400);
  document.getElementById('annotation-cursor-size-value').textContent = `${value}%`;
  updateSelectedAnnotation({ cursorSize: value }, 'cursor-size');
});
document.getElementById('annotation-step-number').addEventListener('change', event => updateSelectedAnnotation({ step: clamp(Math.round(Number(event.target.value)) || 1, 1, 999) }, 'step-number'));
propertyPanel.querySelectorAll('[data-step-number-step]').forEach(button => button.addEventListener('click', () => {
  const stepInput = document.getElementById('annotation-step-number');
  const next = clamp((Number(stepInput.value) || 1) + Number(button.dataset.stepNumberStep), 1, 999);
  stepInput.value = String(next);
  stepInput.dispatchEvent(new Event('change', { bubbles: true }));
}));
propertyPanel.querySelectorAll('[data-fill-style]').forEach(button => button.addEventListener('click', () => {
  const item = annotations[selectedAnnotationIndex]; if (!item) return;
  // The pattern segment doubles as the toggle: clicking the active pattern
  // disables the fill, clicking another one re-enables the fill with it.
  const current = getAnnotationFillSettings(item);
  const samePattern = Boolean(current?.enabled) && (current.style || 'solid') === button.dataset.fillStyle;
  updateSelectedAnnotation(
    getAnnotationFillPatch(item, samePattern ? { enabled: false } : { enabled: true, style: button.dataset.fillStyle }),
    'fill-style',
  );
  // Тумблер меняет видимость слайдера прозрачности фона.
  updatePropertyPanel();
}));
propertyPanel.querySelectorAll('[data-border-style]').forEach(button => button.addEventListener('click', () => {
  const style = button.dataset.borderStyle;
  document.getElementById('annotation-border-style').value = style;
  document.getElementById('annotation-border-enabled').checked = true;
  updateSelectedAnnotation({ borderStyle: style, borderEnabled: true }, 'border-style');
}));
initializeInspectorSelectMenus();
propertyPanel.addEventListener('change', () => { void flushToolPreferences(); });
propertyPanel.addEventListener('click', () => { void flushToolPreferences(); });
propertyPanel.addEventListener('pointerup', () => { void flushToolPreferences(); });

function deleteSelectedAnnotation() {
  if (selectedAnnotationIndex < 0 || !annotations[selectedAnnotationIndex]) return;
  pushUndoState('delete', true);
  annotations.splice(selectedAnnotationIndex, 1); selectedAnnotationIndex = -1;
  closePropertyPopover(); updatePropertyPanel(); renderAnnotations();
}
document.getElementById('property-delete').addEventListener('click', deleteSelectedAnnotation);

async function cancelCapture() {
  if (copyInProgress) return;
  clearSession();
  try { await flushToolPreferences(); await invoke('close_micro_snap'); } catch (error) { root.style.visibility = 'visible'; showError(`Не удалось закрыть microSnap: ${error}`); }
}
async function copyCapture() {
  if (copyInProgress || !selection || region.hidden || !revealCanvas.width || !revealCanvas.height) return;
  copyInProgress = true;
  elementsPanel.style.pointerEvents = 'none'; propertyPanel.style.pointerEvents = 'none';
  const totalStarted = performance.now();
  try {
    const composeStarted = performance.now();
    const output = document.createElement('canvas'); output.width = revealCanvas.width; output.height = revealCanvas.height;
    const context = output.getContext('2d', { alpha: false, desynchronized: true });
    if (!context) throw new Error('Не удалось подготовить холст снимка');
    context.drawImage(revealCanvas, 0, 0); context.drawImage(annotationCanvas, 0, 0);
    const composeMs = performance.now() - composeStarted;

    const pixelsStarted = performance.now();
    const imageData = context.getImageData(0, 0, output.width, output.height);
    const pixelsMs = performance.now() - pixelsStarted;
    // Raw RGBA payload: [u32 LE width][u32 LE height][RGBA bytes]. The Rust
    // side writes these pixels straight into the clipboard — no PNG encoding,
    // no base64, no decode on the backend.
    const buffer = new ArrayBuffer(8 + imageData.data.byteLength);
    const header = new DataView(buffer);
    header.setUint32(0, output.width, true);
    header.setUint32(4, output.height, true);
    new Uint8Array(buffer, 8).set(imageData.data);
    console.info(`[microSnap][COPY] compose=${composeMs.toFixed(1)}ms getImageData=${pixelsMs.toFixed(1)}ms rgbaBytes=${imageData.data.byteLength}`);

    const ipcStarted = performance.now();
    await invoke('copy_micro_snap_frame', buffer);
    const ipcMs = performance.now() - ipcStarted;
    console.info(`[microSnap][COPY] clipboard-ipc=${ipcMs.toFixed(1)}ms total=${(performance.now() - totalStarted).toFixed(1)}ms`);
    clearSession();
    await flushToolPreferences();
    await invoke('close_micro_snap');
  } catch (error) {
    copyInProgress = false; elementsPanel.style.pointerEvents = ''; propertyPanel.style.pointerEvents = '';
    showError(`Не удалось скопировать снимок: ${error}`);
  }
}

window.addEventListener('keydown', event => {
  const cropId = peerCrop?.id || ownCropId;
  if (event.key === 'Escape' && cropId) {
    event.preventDefault();
    if (peerCrop) void invoke('micro_snap_screen_image', { action: 'cancel', id: cropId }).catch(console.warn);
    else setTool('select');
    return;
  }
  if (peerCrop) return;
  if (event.key === 'Escape') { event.preventDefault(); if (propertyPopoverOpen) closePropertyPopover(); else if (!textEntryWrap.hidden) closeTextEntry(); else cancelCapture(); return; }
  const active = document.activeElement;
  const editing = active === textEntry || active === propertyText || active?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(active?.tagName) || Boolean(active?.closest?.('.snap-ui'));
  const textEditing = active === textEntry || active === propertyText || active?.isContentEditable || ['TEXTAREA'].includes(active?.tagName) || (active?.tagName === 'INPUT' && ['text', 'search', 'email', 'url'].includes(active.type));
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !event.shiftKey && !textEditing) { event.preventDefault(); if (!undoLastAction()) console.info('[microSnap][UNDO] no actions to undo'); return; }
  if (event.key === 'Enter' && !editing) { event.preventDefault(); copyCapture(); return; }
  const deleteEditing = active?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(active?.tagName);
  if (!deleteEditing && ['Delete', 'Backspace'].includes(event.key) && selectedAnnotationIndex >= 0) { event.preventDefault(); deleteSelectedAnnotation(); return; }
  const shortcut = event.code === 'KeyL' ? 'l' : event.key.toLowerCase();
  if (!editing && !event.ctrlKey && !event.metaKey && !event.altKey && TOOL_SHORTCUTS.has(shortcut)) setTool(TOOL_SHORTCUTS.get(shortcut));
});
root.addEventListener('pointercancel', () => {
  if (peerCrop) peerCrop.draw = null;
  if (regionResize?.changed) undoLastAction();
  regionResize = null;
  if (dragStart) { dragStart = null; region.hidden = true; }
  activeDraw = null; annotationTransform = null; screenCropPreview.hidden = true;
  renderAnnotations();
});
window.addEventListener('resize', () => {
  if (!refreshSourceMetrics()) return;
  if (sourceReadySequence !== sessionSequence) {
    revealCurrentSourceImage();
    return;
  }
  if (mode === 'editor' && selection) { selection = { left: 0, top: 0, width: sourceRect.width, height: sourceRect.height }; updateRegion(selection); positionToolbarPopover(); }
  else if (selection) positionToolbarPopover();
});
function acknowledgeCurrentSession() {
  if (sessionAckSequence === sessionSequence) return;
  sessionAckSequence = sessionSequence;
  invoke('micro_snap_session_ready').catch(error => console.warn('[microSnap] session-ready handshake failed:', error));
}

function revealCurrentSourceImage() {
  if (!sourceImage.width || !sourceImage.height || sourceReadySequence === sessionSequence) return;
  if (!refreshSourceMetrics()) return;
  sourceReadySequence = sessionSequence;
  const decodedAt = performance.now();
  if (sessionStartedAt) console.info(`[microSnap][WEBVIEW] frame ready after ${(decodedAt - sessionStartedAt).toFixed(1)}ms (${sourceImage.width}x${sourceImage.height})`);
  root.style.visibility = 'visible';
  if (mode === 'editor') { selection = { left: 0, top: 0, width: sourceRect.width, height: sourceRect.height }; updateRegion(selection); elementsPanel.hidden = false; selectionHint.hidden = true; positionToolbarPopover(); }
  else { selectionHint.hidden = false; console.info(`[microSnap][WEBVIEW] selection ready after ${(performance.now() - sessionStartedAt).toFixed(1)}ms`); }
  acknowledgeCurrentSession();
}

function loadRawFrame(nextInit) {
  const sequence = sessionSequence;
  const fetchStarted = performance.now();
  const width = Number(nextInit.frameWidth) || 0;
  const height = Number(nextInit.frameHeight) || 0;
  invoke('micro_snap_frame')
    .then(buffer => {
      if (sequence !== sessionSequence) return;
      if (!width || !height || buffer.byteLength !== width * height * 4) throw new Error('Некорректный размер кадра');
      sourceImage.width = width; sourceImage.height = height;
      const context = sourceImage.getContext('2d', { alpha: false });
      context.putImageData(new ImageData(new Uint8ClampedArray(buffer), width, height), 0, 0);
      console.info(`[microSnap][WEBVIEW] raw frame drawn after ${(performance.now() - fetchStarted).toFixed(1)}ms (${width}x${height})`);
      revealCurrentSourceImage();
    })
    .catch(error => {
      if (sequence !== sessionSequence) return;
      console.warn('[microSnap][WEBVIEW] raw frame fetch failed:', error);
      root.style.visibility = 'visible';
      showError('Не удалось получить снимок экрана. Нажми Esc для выхода.');
      acknowledgeCurrentSession();
    });
}

function loadLegacyScreenshot(dataUrl) {
  const sequence = sessionSequence;
  const image = new Image();
  image.onload = () => {
    if (sequence !== sessionSequence) return;
    sourceImage.width = image.naturalWidth; sourceImage.height = image.naturalHeight;
    const context = sourceImage.getContext('2d', { alpha: false });
    context.clearRect(0, 0, sourceImage.width, sourceImage.height);
    context.drawImage(image, 0, 0);
    revealCurrentSourceImage();
  };
  image.onerror = () => {
    if (sequence !== sessionSequence) return;
    root.style.visibility = 'visible'; showError('Не удалось загрузить снимок экрана. Нажми Esc для выхода.'); acknowledgeCurrentSession();
  };
  image.src = dataUrl;
}

function clearSession() {
  sessionSequence += 1;
  root.style.visibility = 'hidden';
  ownCropId = null;
  peerCrop = null;
  selection = null; dragStart = null; regionResize = null; activeDraw = null; annotationTransform = null;
  sourceRect = null;
  annotations = []; undoStack.length = 0; lastUndoKey = ''; lastUndoAt = 0;
  selectedAnnotationIndex = -1; copyInProgress = false; stepCounter = 1;
  closeTextEntry();
  region.hidden = true; elementsPanel.hidden = true; propertyPanel.hidden = true; screenCropPreview.hidden = true;
  propertyPopoverOpen = false;
  for (const canvas of [sourceImage, revealCanvas, annotationCanvas, selectionCanvas]) {
    canvas.width = 0;
    canvas.height = 0;
  }
  clipboardImageCache.clear();
}

function startSession(nextInit = {}) {
  clearSession();
  // Native snapshot contains preferences shared by all display-specific renderers.
  // Pending local changes win if a new session arrives before the debounce expires.
  toolPreferences = nextInit.toolPreferences || {};
  for (const [tool, patch] of pendingPreferences) toolPreferences = mergeToolPreferences(toolPreferences, tool, patch);
  void flushToolPreferences();
  sourceReadySequence = -1;
  sessionAckSequence = -1;
  sessionStartedAt = performance.now();
  // The native window can be shown immediately after the setup handshake.
  // Keep stale controls/image out of the first painted frame until the new
  // screenshot has decoded.
  root.style.visibility = 'hidden';
  console.info('[microSnap][WEBVIEW] startSession received; preparing screenshot frame');
  if (Number.isInteger(nextInit.dimPercent)) document.documentElement.style.setProperty('--snap-alpha', String(clamp(nextInit.dimPercent, 0, 100) / 100));
  else document.documentElement.style.removeProperty('--snap-alpha');
  mode = nextInit.mode === 'editor' ? 'editor' : 'select';
  root.classList.toggle('editor-mode', mode === 'editor');
  root.classList.toggle('select-mode', mode === 'select');
  editorHeader.hidden = mode !== 'editor'; document.querySelector('.screen-shade').hidden = mode === 'editor'; selectionHint.hidden = mode === 'editor';
  propertyPanel.style.left = ''; propertyPanel.style.top = ''; propertyPanel.style.transform = '';
  propertyPanel.style.removeProperty('--snap-popover-max-height');
  errorPanel.hidden = true; elementsPanel.style.pointerEvents = ''; propertyPanel.style.pointerEvents = '';
  selectionHint.innerHTML = '<span class="hint-dot"></span>Выдели область экрана <kbd>Esc</kbd> отмена';
  setTool('select');
  if (nextInit.frame && nextInit.windowLabel) loadRawFrame(nextInit);
  else if (nextInit.screenshot) loadLegacyScreenshot(nextInit.screenshot);
  else { sourceImage.width = 0; sourceImage.height = 0; root.style.visibility = 'visible'; if (mode === 'select') showError('Не удалось подготовить снимок экрана.'); acknowledgeCurrentSession(); }
}
listen('utility-hub-theme-changed', ({ payload }) => window.__MICROTHINGS_SET_THEME_MODE__?.(payload.themeMode));
listen('snap-start', ({ payload }) => startSession(payload));
listen('snap-reset', clearSession);
listen('snap-screen-image-begin', ({ payload: { id } }) => {
  if (!sourceRect || copyInProgress) return;
  peerCrop = { id, originalHint: selectionHint.innerHTML, originalHidden: selectionHint.hidden };
  selectionHint.textContent = 'Выдели область для картинки · Esc отмена';
  selectionHint.hidden = false;
});
listen('snap-screen-image-end', ({ payload: { id } }) => {
  if (ownCropId === id) {
    ownCropId = null;
    setTool('select');
  }
  if (peerCrop?.id !== id) return;
  selectionHint.innerHTML = peerCrop.originalHint;
  selectionHint.hidden = peerCrop.originalHidden;
  screenCropPreview.hidden = true;
  peerCrop = null;
});
listen('snap-screen-image-complete', ({ payload }) => {
  if (ownCropId !== payload.id || activeTool !== 'screen-image' || !selection) return;
  ownCropId = null;
  addScreenImage(payload, true);
  setTool('select');
  renderAnnotations();
  updatePropertyPanel();
  openPropertyPopover();
});
if (init.mode === 'prewarm') root.style.visibility = 'hidden'; else startSession(init);
invoke('micro_snap_overlay_ready').catch(error => console.warn('[microSnap] frontend-ready handshake failed:', error));
