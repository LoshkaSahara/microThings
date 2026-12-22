import { listenPrivateEvent } from './src/private-events.js';
import { applyMicroCaptureIcons, setMicroCaptureIcon } from './src/microcapture-icons.js';
import { isDesktop, convertFileSrc, invoke, listen, startResize } from './src/desktop.js';
import { Input, MP4, UrlSource, BlobSource, VideoSampleSink, CanvasSource, Output, Mp4OutputFormat, AppendOnlyStreamTarget, Quality } from 'mediabunny';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const MIN_CLIP_SECONDS = 0.1;

function readCachedTheme() {
  try {
    const cached = JSON.parse(localStorage.getItem('utility-hub-theme-cache') || '{}');
    return cached.darkTheme ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next;
  const meta = $('meta[name="theme-color"]');
  if (meta) meta.content = next === 'dark' ? '#282a36' : '#f5f6fa';
}

applyTheme(window.__MICROCAPTURE_INITIAL_THEME__ || readCachedTheme());
console.info('[microCapture][INSPECTOR][BUILD] ui=2026-11-06-r71.9; icon_pack=user_icon2s_audio_pause; recording_controls=equal_grid_500px; text_edge_reflow=disabled; text_intrinsic_child_width=locked; multi_monitor_dpi_sync=ready_gate; marker=stroke_only_hit_area; marker_inspector=line_left_opacity_right; element_color_control=shape_blur_hidden; step_number_tool=removed; blur=unchanged; audio_track_controls=two_rows_svg_lock_volume; playback_toggle=global_capture_space_keydown_keypress_fallback_keyup; timeline_selection=ctrl_multi_clip; timeline_wheel=vertical_shift_horizontal; delete_undo=30; inspector=sticky_full_width_delete');
applyMicroCaptureIcons();
const minimizeButton = $('[data-action="minimize"]');
minimizeButton.hidden = typeof window.microThings?.minimize !== 'function';
minimizeButton.addEventListener('click', async () => {
  try { await window.microThings.minimize(); }
  catch (error) { toast(`Не удалось свернуть microRecord: ${error}`); }
});

let toastTimer;
function toast(message) {
  const element = $('#capture-toast');
  if (!element) return;
  element.textContent = message;
  element.classList.add('visible');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => element.classList.remove('visible'), 2800);
}

async function closeWindow() {
  if (isDesktop) {
    try { await window.microThings.close(); }
    catch (error) { toast(`Не удалось закрыть microRecord: ${error}`); }
  } else {
    window.close();
  }
}

const resizeGrip = $('#resize-grip');
if (isDesktop && resizeGrip) {
  resizeGrip.addEventListener('pointerdown', async event => {
    if (event.button !== 0) return;
    event.preventDefault();
    try { startResize(event); }
    catch (error) { toast(`Не удалось изменить размер окна: ${error}`); }
  });
}

const video = $('#recorded-video');
const videoFrame = $('#video-frame');
const videoContent = $('#video-content');
const annotationLayer = $('#annotation-layer');
const videoClip = $('#video-clip');
const videoSegmentsLayer = $('#video-segments');
const videoTrack = $('#video-track-content');
const timelineViewport = $('#timeline-viewport');
const timelineStage = $('#timeline-stage');
const annotationTracks = $('#annotation-tracks');
const audioTracksElement = $('#audio-tracks');
const playhead = $('#timeline-playhead');
const inspector = $('#annotation-inspector');
const annotationOpacityStyle = $('#annotation-opacity-style');
const annotationOpacityHome = annotationOpacityStyle?.parentElement || null;
const annotationOutlineStyle = $('#annotation-outline-style');
const annotationOutlineHome = annotationOutlineStyle?.parentElement || null;
const annotationFillStyle = $('#annotation-fill-style');
const annotationContentColumn = $('.inspector-content-column');
const propertiesEmpty = $('#properties-empty');
const propertySelectedType = $('#property-selected-type');
const propertySelectedCard = $('#property-selected-card');
const propertySelectedIcon = $('#property-selected-icon');
const propertyPanelStatus = $('#property-panel-status');
const annotationColorValue = $('#annotation-color-value');
const annotationFillColorValue = $('#annotation-fill-color-value');
const previewSeek = $('#preview-seek');
const editorLayout = $('.editor-layout');
const previewExpandToggle = $('#preview-expand-toggle');

// Rebalance the workspace: Properties occupies the upper-left, Elements the lower-left.
const editorTopRow = $('.editor-top-row');
const editorBottomSide = $('.project-side');
const propertyPanelNode = $('.property-panel');
const toolsPanelNode = $('.tools-panel');
const previewPanelNode = $('.preview-panel');
if (editorTopRow && editorBottomSide && propertyPanelNode && toolsPanelNode && previewPanelNode) {
  editorTopRow.insertBefore(propertyPanelNode, previewPanelNode);
  editorBottomSide.replaceChildren(toolsPanelNode);
}

function placeAnnotationOpacityInContentColumn(enabled) {
  if (!annotationOpacityStyle) return;
  const target = enabled ? annotationContentColumn : annotationOpacityHome;
  if (target && annotationOpacityStyle.parentElement !== target) target.append(annotationOpacityStyle);
}

function placeAnnotationMarkerLineInContentColumn(enabled) {
  if (!annotationOutlineStyle) return;
  if (enabled) {
    if (annotationContentColumn && annotationOutlineStyle.parentElement !== annotationContentColumn) {
      annotationContentColumn.append(annotationOutlineStyle);
    }
    return;
  }
  if (annotationOutlineHome && annotationOutlineStyle.parentElement !== annotationOutlineHome) {
    annotationOutlineHome.insertBefore(annotationOutlineStyle, annotationFillStyle?.parentElement === annotationOutlineHome ? annotationFillStyle : null);
  }
}

function setPropertyPanelEmpty(isEmpty, title = 'Параметры элемента') {
  if (propertiesEmpty) propertiesEmpty.hidden = !isEmpty;
  if (propertySelectedCard) propertySelectedCard.hidden = isEmpty;
  if (propertyPanelStatus) propertyPanelStatus.hidden = isEmpty;
  if (inspector) {
    inspector.hidden = isEmpty;
    if (isEmpty) inspector.classList.remove('is-arrow', 'is-shape', 'is-marker');
    if (isEmpty) {
      placeAnnotationOpacityInContentColumn(false);
      placeAnnotationMarkerLineInContentColumn(false);
    }
  }
  if (propertySelectedType) {
    propertySelectedType.textContent = isEmpty ? 'Не выбрано' : title;
    propertySelectedType.classList.toggle('is-empty', isEmpty);
    propertySelectedType.dataset.elementType = isEmpty ? '' : title.toLowerCase();
    propertySelectedType.style.removeProperty('--element-type-color');
  }
  if (propertySelectedIcon && !isEmpty) {
    const iconByTitle = { 'Текст': 'text', 'Стрелка': 'arrowUpRight', 'Фигура': 'figure', 'Размытие': 'blur', 'Маркер': 'marker' };
    setMicroCaptureIcon(propertySelectedIcon, iconByTitle[title] || 'settings');
  }
  if (propertySelectedCard) propertySelectedCard.style.removeProperty('--element-type-color');
  const emptyTitle = $('#properties-empty-title');
  const emptyDescription = $('#properties-empty-description');
  if (title === 'Видеоклип') {
    if (emptyTitle) emptyTitle.textContent = 'Выбран видеоклип';
    if (emptyDescription) emptyDescription.textContent = 'Сейчас панель предназначена для настройки текстовых и графических элементов. Выбери такой элемент на видео или таймлайне.';
  } else {
    if (emptyTitle) emptyTitle.textContent = 'Ничего не выбрано';
    if (emptyDescription) emptyDescription.textContent = 'Выбери элемент на видео или его дорожку на таймлайне, чтобы изменить параметры.';
  }
}

function setPreviewFocusMode(enabled) {
  if (!editorLayout || !previewExpandToggle) return;
  editorLayout.classList.toggle('preview-focus-mode', enabled);
  previewExpandToggle.setAttribute('aria-pressed', String(enabled));
  previewExpandToggle.title = enabled ? 'Вернуть обычный вид редактора' : 'Увеличить предпросмотр до размера редактора';
  previewExpandToggle.setAttribute('aria-label', enabled ? 'Свернуть предпросмотр' : 'Увеличить предпросмотр');
  const expandIcon = $('[data-mc-icon]', previewExpandToggle);
  if (expandIcon) setMicroCaptureIcon(expandIcon, enabled ? 'minimize' : 'maximize');
  requestAnimationFrame(() => {
    updateVideoContentSize();
    updateTimelineGeometry();
  });
}

previewExpandToggle?.addEventListener('click', () => {
  setPreviewFocusMode(!editorLayout?.classList.contains('preview-focus-mode'));
  // Do not leave the toggle focused: the next Space press must reach the
  // document playback shortcut instead of activating this button again.
  previewExpandToggle.blur();
});

let activeTool = null;
let recordingDuration = 0;
let selectedAnnotationId = null;
let annotationSequence = 0;
let annotations = [];
let annotationElements = new Map();
let dragAnnotation = null;
let dragAnnotationResize = null;
let dragArrowCreate = null;
let dragMarkerDraw = null;
let dragArrowEndpoint = null;
let suppressNextAnnotationClick = false;
let dragPlayhead = null;
let dragTimelineClip = null;
let dragVideoSegment = null;
let dragTimelineZoom = null;
let timelineTool = 'select';
let timelineZoom = 1;
let timelineTrackHeight = 68;
let timelinePixelsPerSecond = 100;
let timelineContentWidth = 0;
let timelineMarkers = [];
let videoSegments = [];
let recordedAudioTracks = [];
let audioClips = [];
let audioTrackSettings = new Map();
let audioPlaybackElements = new Map();
let selectedAudioTrackSource = null;
let selectedAudioClipId = null;
let dragAudioClip = null;
const deletedTimelineClipHistory = [];
let videoSegmentTransitionPromise = null;
let selectedVideoSegmentId = null;
// Timeline selection is independent from the single active inspector target.
// This allows Ctrl-click multi-selection across video, audio and annotation clips.
const selectedTimelineClipKeys = new Set();
let activeTimelineClipKey = null;
let videoSegmentSequence = 0;
let timelinePlayheadTime = 0;
let activeVideoSegmentId = null;
let playheadAnimationFrame = 0;
const TIMELINE_LABEL_WIDTH = 132;

function timelineClipSelectionKey(type, id) {
  return `${type}:${id}`;
}

function syncTimelineClipSelectionClasses() {
  $$('.video-segment').forEach(element => {
    element.classList.toggle('selected', selectedTimelineClipKeys.has(timelineClipSelectionKey('video', element.dataset.videoSegmentId)));
  });
  $$('.audio-track-clip').forEach(element => {
    element.classList.toggle('selected', selectedTimelineClipKeys.has(timelineClipSelectionKey('audio', element.dataset.audioClipId)));
  });
  $$('.annotation-clip').forEach(element => {
    element.classList.toggle('selected', selectedTimelineClipKeys.has(timelineClipSelectionKey('annotation', element.dataset.annotationId)));
  });
}

function activateTimelineClipKey(key) {
  activeTimelineClipKey = key || null;
  selectedAnnotationId = null;
  selectedVideoSegmentId = null;
  selectedAudioClipId = null;
  selectedAudioTrackSource = null;
  selectedMarkerId = null;

  if (!key) {
    setPropertyPanelEmpty(true);
    renderVisibleAnnotations();
    syncTimelineClipSelectionClasses();
    return;
  }

  const separator = key.indexOf(':');
  const type = key.slice(0, separator);
  const id = key.slice(separator + 1);
  if (type === 'annotation') {
    selectAnnotation(id, { renderTrack: false, preserveTimelineSelection: true });
  } else if (type === 'video') {
    selectedVideoSegmentId = id;
    setPropertyPanelEmpty(true, 'Видеоклип');
    renderVisibleAnnotations();
  } else if (type === 'audio') {
    const clip = audioClips.find(item => item.id === id);
    if (!clip) {
      selectedTimelineClipKeys.delete(key);
      activeTimelineClipKey = [...selectedTimelineClipKeys].at(-1) || null;
      activateTimelineClipKey(activeTimelineClipKey);
      return;
    }
    selectedAudioClipId = id;
    selectedAudioTrackSource = clip.source;
    setPropertyPanelEmpty(true, 'Аудиоклип');
    renderVisibleAnnotations();
  }
  syncTimelineClipSelectionClasses();
}

function updateTimelineClipSelection(type, id, event) {
  const key = timelineClipSelectionKey(type, id);
  const additive = Boolean(event?.ctrlKey || event?.metaKey);
  let toggledOff = false;

  if (!additive) {
    selectedTimelineClipKeys.clear();
    selectedTimelineClipKeys.add(key);
    activeTimelineClipKey = key;
  } else if (selectedTimelineClipKeys.has(key)) {
    selectedTimelineClipKeys.delete(key);
    toggledOff = true;
    if (activeTimelineClipKey === key) activeTimelineClipKey = [...selectedTimelineClipKeys].at(-1) || null;
  } else {
    selectedTimelineClipKeys.add(key);
    activeTimelineClipKey = key;
  }

  activateTimelineClipKey(activeTimelineClipKey);
  return { additive, toggledOff, selected: selectedTimelineClipKeys.has(key) };
}

function replaceTimelineClipSelection(type, id) {
  selectedTimelineClipKeys.clear();
  if (id) selectedTimelineClipKeys.add(timelineClipSelectionKey(type, id));
  activateTimelineClipKey(id ? timelineClipSelectionKey(type, id) : null);
}

function removeTimelineClipFromSelection(type, id) {
  const key = timelineClipSelectionKey(type, id);
  selectedTimelineClipKeys.delete(key);
  if (activeTimelineClipKey === key) activeTimelineClipKey = [...selectedTimelineClipKeys].at(-1) || null;
  activateTimelineClipKey(activeTimelineClipKey);
}

const MIN_TIMELINE_ZOOM = 0.5;
const MAX_TIMELINE_ZOOM = 8;
let loadedRecordingPath = null;
let loadedRecordingFrameRate = 60;
let exportInProgress = false;
try { localStorage.removeItem('microcapture-mp4-export-fps'); } catch { /* Remove the retired manual FPS preference. */ }
try { localStorage.removeItem('microcapture-mp4-export-mode'); } catch { /* Legacy setting is no longer used. */ }
// FPS is chosen automatically: use 60 when WebCodecs H.264 supports the
// selected resolution/bitrate, otherwise fall back to 30. The user only chooses quality.
function getMp4ExportBitrate(preset, fps, width = 1280, height = 720) {
  // Screen recordings are highly correlated between adjacent frames, so a
  // linear 2x bitrate increase at 60 FPS is unnecessarily expensive. Scale
  // bitrate with sqrt(FPS) and sqrt(pixel count) to keep a sensible balance
  // between motion detail, text readability, and output size.
  const referencePixels = 1280 * 720;
  const pixelCount = Math.max(2 * 2, Number(width) * Number(height) || referencePixels);
  const resolutionScale = Math.sqrt(pixelCount / referencePixels);
  const fpsScale = Math.sqrt(Math.max(1, Number(fps) || 30) / 30);
  const scaledBitrate = preset.bitrate * resolutionScale * fpsScale;
  return Math.round(Math.min(40_000_000, Math.max(1_500_000, scaledBitrate)));
}

async function supportsWebCodecsH264AtFps(width, height, fps, bitrate) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoEncoder.isConfigSupported !== 'function') return false;
  const macroblocksPerFrame = Math.ceil(width / 16) * Math.ceil(height / 16);
  const macroblocksPerSecond = macroblocksPerFrame * fps;
  const h264Levels = [
    { id: '28', maxMbsPerSecond: 245760 },
    { id: '2A', maxMbsPerSecond: 522240 },
    { id: '33', maxMbsPerSecond: 983040 },
    { id: '34', maxMbsPerSecond: 2073600 },
    { id: '36', maxMbsPerSecond: 4177920 },
    { id: '3E', maxMbsPerSecond: 16711680 },
  ];
  const adequateLevels = h264Levels.filter(level => level.maxMbsPerSecond >= macroblocksPerSecond);
  const selectedLevels = adequateLevels.length ? adequateLevels : [h264Levels.at(-1)];
  const candidates = [...new Set(selectedLevels.flatMap(level => [
    `avc1.6400${level.id}`,
    `avc1.4D40${level.id}`,
  ]).concat(['avc1.640028', 'avc1.4D4028', 'avc1.42E01E']))];
  for (const codec of candidates) {
    try {
      const result = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'quality',
      });
      if (result.supported) return true;
    } catch { /* Try the next H.264 profile. */ }
  }
  return false;
}

async function resolveAutomaticMp4ExportFps(width, height, qualityPreset, qualityPresetId, ffmpegH264Available) {
  const intermediatePreset = ffmpegH264Available
    ? { ...qualityPreset, bitrate: qualityPresetId === 'high' ? 25_000_000 : 20_000_000 }
    : qualityPreset;
  const bitrate60 = getMp4ExportBitrate(intermediatePreset, 60, width, height);
  if (await supportsWebCodecsH264AtFps(width, height, 60, bitrate60)) {
    return { fps: 60, reason: 'webcodecs_h264_60_supported' };
  }
  const bitrate30 = getMp4ExportBitrate(intermediatePreset, 30, width, height);
  const supports30 = await supportsWebCodecsH264AtFps(width, height, 30, bitrate30);
  return { fps: 30, reason: supports30 ? '60_fps_unsupported_fallback_30' : 'conservative_30_fallback' };
}
// The active export path uses WebCodecs + Mediabunny with explicit timestamps.
// The old Chromium playback/MediaRecorder and CPU Sink Writer routes remain as
// compatibility fallbacks until the native/device matrix is fully verified.
// Base bitrates are calibrated for 1280×720 at 30 FPS. The helper above
// scales them by output resolution and sqrt(FPS), not linearly with FPS.
const MP4_QUALITY_PRESETS = Object.freeze({
  low: { label: 'Низкое', jpegQuality: 0.72, bitrate: 3_000_000 },
  medium: { label: 'Среднее', jpegQuality: 0.88, bitrate: 6_000_000 },
  high: { label: 'Высокое', jpegQuality: 0.96, bitrate: 11_000_000 },
});
let selectedMp4Quality = 'medium';
const GIF_FPS = 30; // Keep GIF motion smooth; preserve the original frame dimensions.
const GIF_ENCODER_COMMAND = 'finish_gif_export_with_ffmpeg'; // Final ShareX-style FFmpeg profile.


function getEditedSequenceDuration() {
  // Preview progress is the length of the edited playback sequence. Gaps
  // between clips remain visible on the timeline but are skipped in playback.
  return videoSegments.reduce((total, segment) => {
    return total + Math.max(0, Number(segment.end) - Number(segment.start));
  }, 0);
}

function getEditedSequenceTimeAtTimelineTime(timelineTime) {
  const ordered = [...videoSegments].sort((a, b) => a.start - b.start);
  let elapsed = 0;
  const target = Math.max(0, Number(timelineTime) || 0);

  for (const segment of ordered) {
    const duration = Math.max(0, segment.end - segment.start);
    if (target < segment.start) return elapsed;
    if (target <= segment.end) return elapsed + clamp(target - segment.start, 0, duration);
    elapsed += duration;
  }
  return elapsed;
}

function getTimelineTimeAtEditedSequenceTime(sequenceTime) {
  const ordered = [...videoSegments].sort((a, b) => a.start - b.start);
  let remaining = clamp(Number(sequenceTime) || 0, 0, getEditedSequenceDuration());
  let lastEnd = 0;

  for (const segment of ordered) {
    const duration = Math.max(0, segment.end - segment.start);
    if (remaining <= duration + 0.0005) return segment.start + clamp(remaining, 0, duration);
    remaining -= duration;
    lastEnd = segment.end;
  }
  return lastEnd;
}

function getTimelineDuration() {
  const segmentEnd = videoSegments.reduce((max, segment) => Math.max(max, segment.end || 0), 0);
  const annotationEnd = annotations.reduce((max, item) => Math.max(max, item.end || 0), 0);
  const markerEnd = timelineMarkers.reduce((max, item) => Math.max(max, item.time || 0), 0);
  const audioEnd = audioClips.reduce((max, item) => Math.max(max, Number(item.end) || 0), 0);
  const contentEnd = Math.max(recordingDuration, segmentEnd, annotationEnd, markerEnd, audioEnd);
  return contentEnd > 0 ? contentEnd + Math.max(4, Math.min(12, recordingDuration * 0.15)) : 1;
}

function getTimelineMoveLimit() {
  return Math.max(recordingDuration + 60, recordingDuration * 3);
}

function findPlayableVideoSegment(time) {
  return [...videoSegments].sort((a, b) => a.start - b.start)
    .find(segment => time >= segment.start - 0.01 && time < segment.end - 0.005) || null;
}

function findVideoSegmentByMediaTime(mediaTime) {
  return videoSegments.find(segment => mediaTime >= (segment.sourceStart ?? segment.start) - 0.01
    && mediaTime < (segment.sourceEnd ?? segment.end) - 0.005) || null;
}

function normalizeVideoTimelineTime(time) {
  if (!videoSegments.length) return clamp(time, 0, getTimelineDuration());
  const target = clamp(time, 0, getTimelineDuration());
  if (findPlayableVideoSegment(target)) return target;
  const next = [...videoSegments].sort((a, b) => a.start - b.start).find(segment => segment.start > target);
  if (next) return next.start;
  const previous = [...videoSegments].sort((a, b) => a.start - b.start).at(-1);
  return previous?.end ?? 0;
}

function updateExportButtonStates() {
  const hasLoadedRecording = Boolean(
    isDesktop
    && loadedRecordingPath
    && video
    && !video.hidden
    && video.videoWidth > 0
    && recordingDuration > 0
  );
  const hasExportableClip = getExportSequence().length > 0;
  const ready = hasLoadedRecording && hasExportableClip;
  const gifButton = $('#copy-gif-button');
  const mp4Button = $('#export-mp4-button');
  const mp4QualityToggle = $('#mp4-quality-toggle');

  let disabledReason = '';
  if (!isDesktop) disabledReason = 'Экспорт доступен в настольной версии microRecord.';
  else if (!loadedRecordingPath || video?.hidden) disabledReason = 'Сначала открой готовую запись.';
  else if (!video?.videoWidth || !recordingDuration) disabledReason = 'Ожидаем загрузку видео.';
  else if (!hasExportableClip) disabledReason = 'На таймлайне нет фрагментов для экспорта.';
  else if (exportInProgress) disabledReason = 'Дождись завершения текущего экспорта.';

  for (const button of [gifButton, mp4Button, mp4QualityToggle]) {
    if (!button) continue;
    if (!button.dataset.readyTitle) button.dataset.readyTitle = button.title;
    button.disabled = !ready || exportInProgress;
    button.title = button.disabled ? disabledReason : button.dataset.readyTitle;
    button.setAttribute('aria-disabled', String(button.disabled));
  }
}

function updateMp4QualityMenu() {
  const preset = MP4_QUALITY_PRESETS[selectedMp4Quality] || MP4_QUALITY_PRESETS.medium;
  const toggle = $('#mp4-quality-toggle');
  const currentLabel = $('#mp4-quality-current');
  if (currentLabel) currentLabel.textContent = preset.label;
  if (toggle) {
    toggle.dataset.readyTitle = `Качество экспорта: ${preset.label}.`;
    if (!toggle.disabled) toggle.title = toggle.dataset.readyTitle;
    toggle.setAttribute('aria-label', `MP4: ${preset.label}`);
  }
  $$('.mp4-quality-option').forEach(option => {
    const selected = option.dataset.mp4Quality === selectedMp4Quality;
    option.classList.toggle('is-selected', selected);
    option.setAttribute('aria-checked', String(selected));
  });
}

function setMp4QualityMenuOpen(open) {
  const menu = $('#mp4-quality-menu');
  const toggle = $('#mp4-quality-toggle');
  if (!menu || !toggle) return;
  const shouldOpen = Boolean(open) && !toggle.disabled;
  menu.hidden = !shouldOpen;
  toggle.setAttribute('aria-expanded', String(shouldOpen));
  if (shouldOpen) {
    menu.querySelector(`[data-mp4-quality="${selectedMp4Quality}"]`)?.focus();
  }
}

function setExportProgress(kind, percent = null, phaseLabel = null) {
  const gifButton = $('#copy-gif-button');
  const mp4Button = $('#export-mp4-button');
  if (kind === 'gif' && gifButton) {
    gifButton.textContent = percent === null
      ? (phaseLabel || 'Подготовка GIF…')
      : `${phaseLabel || 'GIF'} ${percent}%`;
  } else if (kind === 'mp4' && mp4Button) {
    mp4Button.innerHTML = percent === null
      ? `<span aria-hidden="true">↓</span>${phaseLabel || 'Кодирование…'}`
      : `<span aria-hidden="true">↓</span>MP4 ${percent}%`;
  } else {
    if (gifButton) gifButton.innerHTML = '<span class="gif-label">GIF</span>Копировать GIF';
    if (mp4Button) mp4Button.innerHTML = '<span aria-hidden="true">↓</span>Экспорт MP4';
  }
  updateExportButtonStates();
}

function getExportSequence() {
  return [...videoSegments]
    .filter(segment => Number(segment.end) - Number(segment.start) >= MIN_CLIP_SECONDS)
    .sort((a, b) => a.start - b.start)
    .map(segment => ({
      timelineStart: Number(segment.start),
      sourceStart: Number(segment.sourceStart ?? segment.start),
      duration: Math.max(0, Number(segment.end) - Number(segment.start)),
    }));
}

function getExportPosition(sequence, sequenceTime) {
  let elapsed = 0;
  const target = Math.max(0, sequenceTime);
  for (let index = 0; index < sequence.length; index += 1) {
    const segment = sequence[index];
    const localTime = clamp(target - elapsed, 0, segment.duration);
    const segmentEnd = elapsed + segment.duration;
    // At an exact cut boundary, prefer the next clip instead of repeating
    // the final frame of the previous one.
    if (target < segmentEnd - 0.0001 || index === sequence.length - 1) {
      return {
        sourceTime: segment.sourceStart + localTime,
        timelineTime: segment.timelineStart + localTime,
      };
    }
    elapsed = segmentEnd;
  }
  const last = sequence.at(-1);
  return last ? {
    sourceTime: last.sourceStart + last.duration,
    timelineTime: last.timelineStart + last.duration,
  } : { sourceTime: 0, timelineTime: 0 };
}

function waitForVideoData(mediaElement = video) {
  if (mediaElement.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && mediaElement.videoWidth > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      mediaElement.removeEventListener('loadeddata', onLoaded);
      mediaElement.removeEventListener('error', onError);
    };
    const onLoaded = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new Error('Не удалось загрузить кадр исходного видео.')); };
    const timeout = setTimeout(() => { cleanup(); reject(new Error('Истекло время загрузки видео для экспорта.')); }, 15000);
    mediaElement.addEventListener('loadeddata', onLoaded, { once: true });
    mediaElement.addEventListener('error', onError, { once: true });
  });
}

function waitForVideoSeek(targetTime, mediaElement = video) {
  const target = clamp(targetTime, 0, Math.max(0, mediaElement.duration - 0.001));
  const waitStartedAt = performance.now();
  const haveCurrentFrame = mediaElement.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
  const alreadyAtTarget = Math.abs(mediaElement.currentTime - target) < 0.001
    && haveCurrentFrame
    && !mediaElement.seeking;

  // When the requested frame is already decoded, do not add an unnecessary
  // seek or compositor wait. The current frame is safe to draw immediately.
  if (alreadyAtTarget) {
    return Promise.resolve({
      mediaTime: mediaElement.currentTime,
      method: 'already-at-target',
      waitMs: performance.now() - waitStartedAt,
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let paintFrameId = null;

    const cleanup = () => {
      clearTimeout(timeout);
      if (paintFrameId !== null) cancelAnimationFrame(paintFrameId);
      mediaElement.removeEventListener('seeked', onSeeked);
      mediaElement.removeEventListener('error', onError);
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ...result,
        waitMs: performance.now() - waitStartedAt,
      });
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onSeeked = () => {
      if (settled) return;
      // `seeked` guarantees the seek has completed and current frame data is
      // available. Wait for one compositor turn before drawing to Canvas so
      // Chromium cannot hand us the previously presented frame. Do not wait for
      // requestVideoFrameCallback here: on paused media elements it may not
      // fire for every seek and can stall the export for tens of seconds.
      paintFrameId = requestAnimationFrame(() => {
        paintFrameId = null;
        if (settled) return;
        if (mediaElement.seeking || mediaElement.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
          // A seek may still be settling on some hardware decoders. A second
          // paint turn is the bounded fallback; never use a fixed 120 ms delay.
          paintFrameId = requestAnimationFrame(() => {
            paintFrameId = null;
            if (settled) return;
            if (!mediaElement.seeking && mediaElement.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
              finish({ mediaTime: mediaElement.currentTime, method: 'seeked+2raf' });
            } else {
              fail(new Error('После перемотки не удалось получить готовый видеокадр.'));
            }
          });
          return;
        }
        finish({ mediaTime: mediaElement.currentTime, method: 'seeked+raf' });
      });
    };
    const onError = () => fail(new Error('Не удалось декодировать кадр исходного видео.'));
    const timeout = setTimeout(
      () => fail(new Error('Истекло время ожидания кадра видео.')),
      10000,
    );

    mediaElement.addEventListener('seeked', onSeeked, { once: true });
    mediaElement.addEventListener('error', onError, { once: true });
    try {
      mediaElement.currentTime = target;
    } catch (error) {
      fail(error);
    }
  });
}

function canvasColor(hex, alpha = 1) {
  const value = String(hex || '#282a36').replace('#', '').trim();
  if (!/^[\da-f]{6}$/i.test(value)) return `rgba(40,42,54,${alpha})`;
  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);
  return `rgba(${red},${green},${blue},${clamp(alpha, 0, 1)})`;
}

function normalizedFillStyle(style) {
  const value = String(style || 'solid').toLowerCase();
  return ['hachure', 'cross-hatch', 'solid'].includes(value) ? value : 'solid';
}

function getAnnotationFillBinding(annotation) {
  const type = normalizedAnnotationType(annotation?.type);
  if (type === 'text') {
    return {
      enabledKey: 'backgroundEnabled', colorKey: 'backgroundColor',
      opacityKey: 'backgroundOpacity', styleKey: 'backgroundFillStyle',
      defaultColor: '#E9D5FF', defaultOpacity: 0.86,
      heading: 'Фон текста',
    };
  }
  if (type === 'shape') {
    return {
      enabledKey: 'fillEnabled', colorKey: 'fillColor',
      opacityKey: 'fillOpacity', styleKey: 'fillStyle',
      defaultColor: '#E9D5FF', defaultOpacity: 0.55,
      heading: 'Фон фигуры',
    };
  }
  return null;
}

function getAnnotationFillSettings(annotation) {
  const binding = getAnnotationFillBinding(annotation);
  if (!binding) return null;
  return {
    ...binding,
    enabled: Boolean(annotation[binding.enabledKey]),
    color: annotation[binding.colorKey] || binding.defaultColor,
    opacity: clamp(Number(annotation[binding.opacityKey] ?? binding.defaultOpacity), 0, 1),
    style: normalizedFillStyle(annotation[binding.styleKey]),
  };
}

function getAnnotationFillPatch(annotation, values = {}) {
  const binding = getAnnotationFillBinding(annotation);
  if (!binding) return {};
  const patch = {};
  if (Object.hasOwn(values, 'enabled')) patch[binding.enabledKey] = Boolean(values.enabled);
  if (Object.hasOwn(values, 'color')) patch[binding.colorKey] = values.color;
  if (Object.hasOwn(values, 'opacity')) patch[binding.opacityKey] = clamp(Number(values.opacity), 0, 1);
  if (Object.hasOwn(values, 'style')) patch[binding.styleKey] = normalizedFillStyle(values.style);
  return patch;
}

function cssFillBackground(color, opacity, style, scale = 1) {
  const normalized = normalizedFillStyle(style);
  if (normalized === 'solid') return { color: toRgba(color, opacity), image: 'none' };
  // Keep CSS preview spacing and stroke width aligned with SVG/Canvas2D fills.
  const paint = toRgba(color, opacity);
  const lineWidth = `${Math.max(1, 1.4 * scale)}px`;
  const spacing = `${Math.max(8 / Math.SQRT2, 12 * Math.max(0.2, scale))}px`;
  const first = `repeating-linear-gradient(45deg, ${paint} 0 ${lineWidth}, transparent ${lineWidth} ${spacing})`;
  const second = `repeating-linear-gradient(-45deg, ${paint} 0 ${lineWidth}, transparent ${lineWidth} ${spacing})`;
  return { color: 'transparent', image: normalized === 'cross-hatch' ? `${first}, ${second}` : first };
}

function fillCanvasPath(ctx, tracePath, bounds, color, opacity, style = 'solid', scale = 1) {
  const normalized = normalizedFillStyle(style);
  if (normalized === 'solid') {
    ctx.fillStyle = canvasColor(color, opacity);
    tracePath();
    ctx.fill();
    return;
  }
  const x = Number(bounds.x) || 0;
  const y = Number(bounds.y) || 0;
  const width = Math.max(1, Number(bounds.width) || 1);
  const height = Math.max(1, Number(bounds.height) || 1);
  const spacing = Math.max(8, 12 * Math.SQRT2 * scale);
  ctx.save();
  tracePath();
  ctx.clip();
  ctx.beginPath();
  for (let offset = -height; offset <= width + height; offset += spacing) {
    ctx.moveTo(x + offset, y + height);
    ctx.lineTo(x + offset + height, y);
    if (normalized === 'cross-hatch') {
      ctx.moveTo(x + offset, y);
      ctx.lineTo(x + offset + height, y + height);
    }
  }
  ctx.strokeStyle = canvasColor(color, opacity);
  ctx.lineWidth = Math.max(1, 1.4 * scale);
  ctx.lineCap = 'butt';
  ctx.stroke();
  ctx.restore();
}

function normalizedShapeType(shapeType) {
  const aliases = { rect: 'rectangle', oval: 'ellipse', rhombus: 'diamond' };
  const normalized = aliases[String(shapeType || '').toLowerCase()] || String(shapeType || '').toLowerCase();
  return ['rectangle', 'ellipse', 'circle', 'triangle', 'diamond'].includes(normalized) ? normalized : 'rectangle';
}

function getAnnotationToolColor(tool, shapeType) {
  const shape = normalizedShapeType(shapeType);
  const token = tool === 'shape'
    ? (shape === 'ellipse' || shape === 'circle' ? '--mr-tool-ellipse' : '--mr-tool-rectangle')
    : ({ text: '--mr-tool-text', arrow: '--mr-tool-arrow', blur: '--mr-tool-blur', highlight: '--mr-tool-highlight' }[tool]);
  const fallback = {
    text: '#8839EF', arrow: '#1E66F5', rectangle: '#40A02B', ellipse: '#FE640B',
    blur: '#209FB5', highlight: '#DF8E1D',
  };
  return (token && getComputedStyle(document.documentElement).getPropertyValue(token).trim())
    || (tool === 'shape' ? fallback[shape === 'ellipse' || shape === 'circle' ? 'ellipse' : 'rectangle'] : fallback[tool])
    || '#D94C5B';
}

// Annotation drawing defaults are product-colored, independently from the
// per-tool palette used by toolbar icons and timeline lanes. Text is always black.
function getAnnotationObjectDefaultColor(type) {
  if (normalizedAnnotationType(type) === 'text') return '#000000';
  return getComputedStyle(document.documentElement).getPropertyValue('--app-accent').trim() || '#D94C5B';
}

function syncAnnotationToolColors(shapeType) {
  const value = normalizedShapeType(shapeType || $('#annotation-shape-type')?.value || 'rectangle');
  const shapeColorKey = value === 'ellipse' || value === 'circle' ? 'ellipse' : 'rectangle';
  document.querySelectorAll('[data-tool="shape"]').forEach(button => {
    button.dataset.shapeType = shapeColorKey;
  });
}

function getAnnotationShapePath(width, height, shapeType = 'rectangle') {
  const w = Math.max(1, Number(width) || 1);
  const h = Math.max(1, Number(height) || 1);
  const kind = normalizedShapeType(shapeType);
  if (kind === 'ellipse' || kind === 'circle') {
    const rx = kind === 'circle' ? Math.min(w, h) / 2 : w / 2;
    const ry = kind === 'circle' ? rx : h / 2;
    const cx = w / 2;
    const cy = h / 2;
    const k = 0.5522847498;
    return [
      `M ${cx + rx} ${cy}`,
      `C ${cx + rx} ${cy - ry * k} ${cx + rx * k} ${cy - ry} ${cx} ${cy - ry}`,
      `C ${cx - rx * k} ${cy - ry} ${cx - rx} ${cy - ry * k} ${cx - rx} ${cy}`,
      `C ${cx - rx} ${cy + ry * k} ${cx - rx * k} ${cy + ry} ${cx} ${cy + ry}`,
      `C ${cx + rx * k} ${cy + ry} ${cx + rx} ${cy + ry * k} ${cx + rx} ${cy} Z`,
    ].join(' ');
  }
  if (kind === 'triangle') return `M ${w / 2} 0 L ${w} ${h} L 0 ${h} Z`;
  if (kind === 'diamond') return `M ${w / 2} 0 L ${w} ${h / 2} L ${w / 2} ${h} L 0 ${h / 2} Z`;
  return `M 0 0 H ${w} V ${h} H 0 Z`;
}

function traceAnnotationShape(ctx, x, y, width, height, shapeType = 'rectangle') {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const kind = normalizedShapeType(shapeType);
  ctx.beginPath();
  if (kind === 'ellipse' || kind === 'circle') {
    const radiusX = kind === 'circle' ? Math.min(w, h) / 2 : w / 2;
    const radiusY = kind === 'circle' ? radiusX : h / 2;
    ctx.ellipse(x + w / 2, y + h / 2, radiusX, radiusY, 0, 0, Math.PI * 2);
  } else if (kind === 'triangle') {
    ctx.moveTo(x + w / 2, y);
    ctx.lineTo(x + w, y + h);
    ctx.lineTo(x, y + h);
    ctx.closePath();
  } else if (kind === 'diamond') {
    ctx.moveTo(x + w / 2, y);
    ctx.lineTo(x + w, y + h / 2);
    ctx.lineTo(x + w / 2, y + h);
    ctx.lineTo(x, y + h / 2);
    ctx.closePath();
  } else {
    ctx.rect(x, y, w, h);
  }
}

function traceRoundedRect(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, width, height, r);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function wrapCanvasText(ctx, text, maxWidth) {
  const lines = [];
  for (const paragraph of String(text ?? '').split(/\r?\n/)) {
    if (!paragraph) { lines.push(''); continue; }
    const words = paragraph.split(/\s+/);
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
      } else if (!line && ctx.measureText(word).width > maxWidth) {
        let part = '';
        for (const char of word) {
          if (part && ctx.measureText(part + char).width > maxWidth) {
            lines.push(part);
            part = char;
          } else part += char;
        }
        line = part;
      } else line = candidate;
    }
    if (line) lines.push(line);
  }
  return lines.length ? lines : [''];
}

function normalizedAnnotationType(type) {
  return type === 'caption' || type === 'callout' ? 'text' : type;
}

function getArrowHeadGeometry(tipX, tipY, fromX, fromY, scale, lineWidth, maxLengthRatio = 0.9) {
  const dx = tipX - fromX;
  const dy = tipY - fromY;
  const lineLength = Math.hypot(dx, dy);
  if (lineLength < 0.5) return null;
  const unitX = dx / lineLength;
  const unitY = dy / lineLength;
  const headLength = Math.min(Math.max(12 * scale, lineWidth * 5), lineLength * maxLengthRatio);
  const halfWidth = Math.min(Math.max(6 * scale, lineWidth * 2.7), headLength * 0.7);
  const baseX = tipX - unitX * headLength;
  const baseY = tipY - unitY * headLength;
  const normalX = -unitY * halfWidth;
  const normalY = unitX * halfWidth;
  return {
    tipX, tipY, baseX, baseY,
    leftX: baseX + normalX,
    leftY: baseY + normalY,
    rightX: baseX - normalX,
    rightY: baseY - normalY,
  };
}

function getArrowShaftGeometry(x1, y1, x2, y2, startCap, endCap, scale, lineWidth) {
  // When both ends have arrowheads, leave a visible shaft between their bases.
  const headLengthRatio = startCap === 'arrow' && endCap === 'arrow' ? 0.42 : 0.9;
  const startHead = startCap === 'arrow'
    ? getArrowHeadGeometry(x1, y1, x2, y2, scale, lineWidth, headLengthRatio)
    : null;
  const endHead = endCap === 'arrow'
    ? getArrowHeadGeometry(x2, y2, x1, y1, scale, lineWidth, headLengthRatio)
    : null;
  return {
    startX: startHead?.baseX ?? x1,
    startY: startHead?.baseY ?? y1,
    endX: endHead?.baseX ?? x2,
    endY: endHead?.baseY ?? y2,
    headLengthRatio,
  };
}

function drawArrowEndpoint(ctx, x, y, fromX, fromY, cap, scale, lineWidth, color, headLengthRatio = 0.9) {
  if (cap === 'dot') {
    ctx.beginPath();
    ctx.fillStyle = color;
    ctx.arc(x, y, Math.max(2.5 * scale, lineWidth * 1.35), 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  if (cap !== 'arrow') return;
  const head = getArrowHeadGeometry(x, y, fromX, fromY, scale, lineWidth, headLengthRatio);
  if (!head) return;
  ctx.beginPath();
  ctx.fillStyle = color;
  ctx.moveTo(head.tipX, head.tipY);
  ctx.lineTo(head.leftX, head.leftY);
  ctx.lineTo(head.rightX, head.rightY);
  ctx.closePath();
  ctx.fill();
}

function isAnnotationVisibleAtTimelineTime(annotation, timelineTime) {
  const time = Number(timelineTime);
  const start = Number(annotation?.start);
  const end = Number(annotation?.end);
  return Number.isFinite(time)
    && Number.isFinite(start)
    && Number.isFinite(end)
    && end >= start
    && time >= start - 0.001
    && time <= end + 0.001;
}

function drawExportAnnotation(ctx, annotation, timelineTime, width, height, scratchCanvas, gpuBlurRegions = null) {
  if (!isAnnotationVisibleAtTimelineTime(annotation, timelineTime)) return;
  const type = normalizedAnnotationType(annotation.type);
  annotation.type = type;
  if (type === 'arrow') {
    if (annotation.borderStyle === 'double') annotation.borderStyle = 'solid';
    if (!Number.isFinite(Number(annotation.borderWidth)) || Number(annotation.borderWidth) <= 0) annotation.borderWidth = 8;
  }
  const textTypes = type === 'text';
  const scale = width / 640;
  const centerX = (Number(annotation.x) / 100) * width;
  const centerY = (Number(annotation.y) / 100) * height;
  const paddingX = 8 * scale;
  const paddingY = 5 * scale;
  const fontSize = Math.max(8, Number(annotation.fontSize) || 30) * scale;
  const fontWeight = annotation.bold === false ? '400' : '750';
  const fontStyle = annotation.italic ? 'italic' : 'normal';
  const fontFamily = annotation.fontFamily || 'Arial, sans-serif';
  const radius = Math.max(0, Number(annotation.cornerRadius ?? (textTypes ? 6 : 8))) * scale;
  const opacity = clamp(Number(annotation.opacity ?? 1), 0.1, 1);
  const isArea = ['shape', 'blur'].includes(type);

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = annotation.borderColor || annotation.color || getAnnotationToolColor(type, annotation.shapeType);
  ctx.fillStyle = annotation.color || getAnnotationToolColor(type, annotation.shapeType);
  ctx.lineWidth = Math.max(0.5, Number(annotation.borderWidth) || 2) * scale;

  if (type === 'highlight') {
    const points = Array.isArray(annotation.points) ? annotation.points : [];
    if (annotation.borderEnabled !== false && points.length) {
      const markerWidth = Math.max(1, Number(annotation.borderWidth) || 8) * scale;
      ctx.strokeStyle = annotation.borderColor || getAnnotationToolColor('highlight');
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = markerWidth;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.setLineDash([]);
      ctx.beginPath();
      points.forEach((point, index) => {
        const px = clamp(Number(point?.x) || 0, 0, 100) / 100 * width;
        const py = clamp(Number(point?.y) || 0, 0, 100) / 100 * height;
        if (index === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      if (points.length === 1) {
        const px = clamp(Number(points[0]?.x) || 0, 0, 100) / 100 * width;
        const py = clamp(Number(points[0]?.y) || 0, 0, 100) / 100 * height;
        ctx.arc(px, py, markerWidth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.stroke();
      }
    }
    ctx.restore();
    return;
  }

  if (isArea) {
    const boxWidth = Math.max(16 * scale, (Number(annotation.width) ? Number(annotation.width) / 100 * width : width * 0.30));
    const boxHeight = Math.max(16 * scale, (Number(annotation.height) ? Number(annotation.height) / 100 * height : height * 0.24));
    const x = centerX - boxWidth / 2;
    const y = centerY - boxHeight / 2;
    if (type === 'shape') {
      const shapeFill = getAnnotationFillSettings(annotation);
      if (shapeFill?.enabled) {
        fillCanvasPath(
          ctx,
          () => traceAnnotationShape(ctx, x, y, boxWidth, boxHeight, annotation.shapeType),
          { x, y, width: boxWidth, height: boxHeight },
          shapeFill.color,
          shapeFill.opacity,
          shapeFill.style,
          scale,
        );
      }
      if (annotation.borderEnabled !== false) {
        ctx.setLineDash(annotation.borderStyle === 'dashed' ? [7 * scale, 5 * scale] : annotation.borderStyle === 'dotted' ? [Math.max(1, Number(annotation.borderWidth) || 2) * scale, 4 * scale] : []);
        traceAnnotationShape(ctx, x, y, boxWidth, boxHeight, annotation.shapeType);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
      return;
    }
    if (type === 'blur') {
      if (gpuBlurRegions) {
        // Blur is applied by the WebGPU shader directly to the decoded video
        // texture. The 2D layer only draws tint and outline, avoiding a CPU
        // readback of the video frame.
        gpuBlurRegions.push([x / width, y / height, boxWidth / width, boxHeight / height]);
      } else {
        try {
          const scratch = scratchCanvas;
          const scratchContext = scratch.getContext('2d');
          const blurRadius = Math.max(2, 12 * scale);
          const padding = Math.ceil(blurRadius * 2);
          const sourceLeft = clamp(Math.floor(x - padding), 0, width);
          const sourceTop = clamp(Math.floor(y - padding), 0, height);
          const sourceRight = clamp(Math.ceil(x + boxWidth + padding), 0, width);
          const sourceBottom = clamp(Math.ceil(y + boxHeight + padding), 0, height);
          const sourceWidth = Math.max(1, sourceRight - sourceLeft);
          const sourceHeight = Math.max(1, sourceBottom - sourceTop);
          scratchContext.clearRect(sourceLeft, sourceTop, sourceWidth, sourceHeight);
          scratchContext.save();
          scratchContext.filter = `blur(${blurRadius}px)`;
          scratchContext.drawImage(
            exportVideoCanvas,
            sourceLeft, sourceTop, sourceWidth, sourceHeight,
            sourceLeft, sourceTop, sourceWidth, sourceHeight,
          );
          scratchContext.restore();
          ctx.save();
          ctx.beginPath();
          ctx.rect(x, y, boxWidth, boxHeight);
          ctx.clip();
          ctx.drawImage(
            scratch,
            sourceLeft, sourceTop, sourceWidth, sourceHeight,
            sourceLeft, sourceTop, sourceWidth, sourceHeight,
          );
          ctx.restore();
        } catch { /* The translucent blur overlay still makes the target area visible. */ }
      }
      ctx.fillStyle = 'rgba(255,255,255,0.12)';
      traceRoundedRect(ctx, x, y, boxWidth, boxHeight, radius);
      ctx.fill();
    }
    if (annotation.borderEnabled !== false) {
      ctx.setLineDash(annotation.borderStyle === 'dashed' ? [7 * scale, 5 * scale] : annotation.borderStyle === 'dotted' ? [2 * scale, 4 * scale] : []);
      traceRoundedRect(ctx, x, y, boxWidth, boxHeight, radius);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
    return;
  }

  if (type === 'arrow') {
    const x1 = clamp(Number(annotation.startX ?? (annotation.x - 5)) / 100, 0, 1) * width;
    const y1 = clamp(Number(annotation.startY ?? annotation.y) / 100, 0, 1) * height;
    const x2 = clamp(Number(annotation.endX ?? (annotation.x + 5)) / 100, 0, 1) * width;
    const y2 = clamp(Number(annotation.endY ?? annotation.y) / 100, 0, 1) * height;
    const color = annotation.borderColor || getAnnotationToolColor('arrow');
    const lineWidth = Math.max(0.5, Number(annotation.borderWidth) || 8) * scale;
    // A double outline creates two parallel shafts, which is not the intended
    // visual style for a directional arrow. Normalize legacy values to solid.
    const lineStyle = annotation.borderStyle === 'double' ? 'solid' : (annotation.borderStyle || 'solid');
    if (annotation.borderEnabled !== false) {
      ctx.strokeStyle = color;
      ctx.lineWidth = lineWidth;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (lineStyle === 'dashed') ctx.setLineDash([8 * scale, 5 * scale]);
      else if (lineStyle === 'dotted') ctx.setLineDash([Math.max(1, lineWidth), 3.5 * scale]);
      else ctx.setLineDash([]);
      const shaft = getArrowShaftGeometry(
        x1, y1, x2, y2, annotation.startCap || 'none', annotation.endCap || 'arrow', scale, lineWidth,
      );
      ctx.beginPath();
      ctx.moveTo(shaft.startX, shaft.startY);
      ctx.lineTo(shaft.endX, shaft.endY);
      ctx.stroke();
      ctx.setLineDash([]);
      drawArrowEndpoint(ctx, x1, y1, x2, y2, annotation.startCap || 'none', scale, lineWidth, color, shaft.headLengthRatio);
      drawArrowEndpoint(ctx, x2, y2, x1, y1, annotation.endCap || 'arrow', scale, lineWidth, color, shaft.headLengthRatio);
    }
    ctx.restore();
    return;
  }

  const text = String(annotation.text ?? '');
  ctx.font = `${fontStyle} ${fontWeight} ${fontSize}px ${fontFamily}`;
  const customWidth = Number(annotation.width) > 0 ? Number(annotation.width) / 100 * width : null;
  const contentMaxWidth = customWidth ? Math.max(20, customWidth - paddingX * 2) : Math.max(80, width * 0.8);
  // Annotation geometry and text do not change during an export. Cache line
  // wrapping/measureText once instead of recalculating it for every video frame.
  let textLayout = annotation._exportTextLayout;
  if (!textLayout) {
    const lines = wrapCanvasText(ctx, text, contentMaxWidth);
    const lineWidths = lines.map(line => ctx.measureText(line).width);
    textLayout = {
      lines,
      lineWidths,
      measuredWidth: Math.max(16 * scale, ...lineWidths),
    };
    annotation._exportTextLayout = textLayout;
  }
  const lines = textLayout.lines;
  const lineWidths = textLayout.lineWidths;
  const lineHeight = fontSize * 1.2;
  const measuredWidth = textLayout.measuredWidth;
  const boxWidth = customWidth || measuredWidth + paddingX * 2;
  const naturalHeight = lines.length * lineHeight + paddingY * 2;
  const boxHeight = Number(annotation.height) > 0 ? Number(annotation.height) / 100 * height : naturalHeight;
  const x = centerX - boxWidth / 2;
  const y = centerY - boxHeight / 2;

  const textBackground = getAnnotationFillSettings(annotation);
  if (textBackground?.enabled) {
    fillCanvasPath(
      ctx,
      () => traceRoundedRect(ctx, x, y, boxWidth, boxHeight, radius),
      { x, y, width: boxWidth, height: boxHeight },
      textBackground.color,
      textBackground.opacity,
      textBackground.style,
      scale,
    );
  }
  if (annotation.borderEnabled) {
    ctx.strokeStyle = annotation.borderColor || annotation.color || getAnnotationToolColor(type, annotation.shapeType);
    ctx.setLineDash(annotation.borderStyle === 'dashed' ? [7 * scale, 5 * scale] : annotation.borderStyle === 'dotted' ? [2 * scale, 4 * scale] : []);
    traceRoundedRect(ctx, x, y, boxWidth, boxHeight, radius);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const horizontal = annotation.textAlign || 'center';
  const vertical = annotation.textVerticalAlign || 'middle';
  const textX = horizontal === 'center' ? centerX : horizontal === 'right' ? x + boxWidth - paddingX : x + paddingX;
  let firstBaseline = vertical === 'top'
    ? y + paddingY + fontSize
    : vertical === 'bottom'
      ? y + boxHeight - paddingY - (lines.length - 1) * lineHeight
      : centerY - ((lines.length - 1) * lineHeight) / 2 + fontSize * 0.35;
  ctx.fillStyle = annotation.color || getAnnotationToolColor(type, annotation.shapeType);
  ctx.textAlign = horizontal;
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = 'rgba(0,0,0,0.5)';
  ctx.shadowBlur = 2 * scale;
  lines.forEach((line, index) => {
    const lineY = firstBaseline + index * lineHeight;
    ctx.fillText(line, textX, lineY, contentMaxWidth);
    if (annotation.underline) {
      const lineWidth = lineWidths[index] ?? ctx.measureText(line).width;
      const underlineX = horizontal === 'center' ? textX - lineWidth / 2 : horizontal === 'right' ? textX - lineWidth : textX;
      ctx.beginPath();
      ctx.lineWidth = Math.max(1, scale);
      ctx.strokeStyle = annotation.color || getAnnotationToolColor(type, annotation.shapeType);
      ctx.moveTo(underlineX, lineY + 2 * scale);
      ctx.lineTo(underlineX + lineWidth, lineY + 2 * scale);
      ctx.stroke();
    }
  });
  ctx.restore();
}

const WEBGPU_MAX_BLUR_REGIONS = 32;

async function createWebGpuExportCompositor(width, height) {
  if (!navigator.gpu || typeof VideoFrame === 'undefined') {
    throw new Error('WebGPU или VideoFrame недоступен в текущем Chromium.');
  }

  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('WebGPU не вернул high-performance GPU adapter.');
  const device = await adapter.requestDevice();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const gpuContext = canvas.getContext('webgpu');
  if (!gpuContext) {
    device.destroy();
    throw new Error('WebGPU canvas context недоступен.');
  }

  const format = navigator.gpu.getPreferredCanvasFormat();
  gpuContext.configure({ device, format, alphaMode: 'opaque' });

  const shader = device.createShaderModule({
    label: 'microCapture WebGPU video + annotation compositor',
    code: `
      struct Params {
        width: f32,
        height: f32,
        blurCount: u32,
        rotation: u32,
        flip: u32,
        _padding0: u32,
        _padding1: u32,
        _padding2: u32,
        blurRects: array<vec4<f32>, ${WEBGPU_MAX_BLUR_REGIONS}>,
      };

      @group(0) @binding(0) var videoTexture: texture_external;
      @group(0) @binding(1) var videoSampler: sampler;
      @group(0) @binding(2) var<uniform> params: Params;

      struct VertexOutput {
        @builtin(position) position: vec4<f32>,
        @location(0) uv: vec2<f32>,
      };

      @vertex
      fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
        var positions = array<vec2<f32>, 6>(
          vec2<f32>(-1.0, -1.0),
          vec2<f32>( 1.0, -1.0),
          vec2<f32>(-1.0,  1.0),
          vec2<f32>(-1.0,  1.0),
          vec2<f32>( 1.0, -1.0),
          vec2<f32>( 1.0,  1.0),
        );
        let position = positions[vertexIndex];
        var output: VertexOutput;
        output.position = vec4<f32>(position, 0.0, 1.0);
        output.uv = vec2<f32>((position.x + 1.0) * 0.5, (1.0 - position.y) * 0.5);
        return output;
      }

      fn transformVideoUv(outputUv: vec2<f32>) -> vec2<f32> {
        var uv = outputUv;
        // VideoSample rotation is clockwise; flip is applied after rotation.
        if (params.flip != 0u) {
          uv.x = 1.0 - uv.x;
        }
        switch (params.rotation) {
          case 90u: { uv = vec2<f32>(uv.y, 1.0 - uv.x); }
          case 180u: { uv = vec2<f32>(1.0 - uv.x, 1.0 - uv.y); }
          case 270u: { uv = vec2<f32>(1.0 - uv.y, uv.x); }
          default: {}
        }
        return uv;
      }

      fn sampleVideo(outputUv: vec2<f32>) -> vec4<f32> {
        return textureSampleBaseClampToEdge(videoTexture, videoSampler, transformVideoUv(outputUv));
      }

      @fragment
      fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
        var baseColor = sampleVideo(input.uv);
        let texel = vec2<f32>(1.0 / params.width, 1.0 / params.height);

        for (var index: u32 = 0u; index < params.blurCount; index = index + 1u) {
          let rect = params.blurRects[index];
          let insideX = input.uv.x >= rect.x && input.uv.x <= rect.x + rect.z;
          let insideY = input.uv.y >= rect.y && input.uv.y <= rect.y + rect.w;
          if (insideX && insideY) {
            // 5x5 separable-binomial kernel (25 taps), radius 16 output pixels.
            // The blur is evaluated only inside privacy regions, not for the full frame.
            var blurred = vec4<f32>(0.0);
            let weights = array<f32, 5>(1.0, 4.0, 6.0, 4.0, 1.0);
            var weightSum = 0.0;
            for (var oy: i32 = -2; oy <= 2; oy = oy + 1) {
              for (var ox: i32 = -2; ox <= 2; ox = ox + 1) {
                let weight = weights[u32(ox + 2)] * weights[u32(oy + 2)];
                let offset = vec2<f32>(f32(ox), f32(oy)) * texel * 8.0;
                blurred += sampleVideo(input.uv + offset) * weight;
                weightSum += weight;
              }
            }
            baseColor = blurred / weightSum;
          }
        }

        return vec4<f32>(baseColor.rgb, 1.0);
      }
    `,
  });
  const compilation = await shader.getCompilationInfo();
  const shaderErrors = compilation.messages.filter(message => message.type === 'error');
  if (shaderErrors.length) {
    device.destroy();
    throw new Error(`Ошибка WGSL: ${shaderErrors.map(message => message.message).join('; ')}`);
  }

  const pipeline = device.createRenderPipeline({
    label: 'microCapture WebGPU video + blur pipeline',
    layout: 'auto',
    vertex: { module: shader, entryPoint: 'vertexMain' },
    fragment: { module: shader, entryPoint: 'fragmentMain', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });

  // Render annotations in a second pass with the WebGPU fixed-function blend
  // stage. The source texture is explicitly premultiplied when copied from the
  // Canvas2D overlay, so srcFactor=one is the correct source-over operation.
  // Keeping video/blur and annotations in separate passes avoids relying on
  // hand-written RGB compositing in the video shader (the r9 visibility issue).
  const annotationShader = device.createShaderModule({
    label: 'microCapture WebGPU annotation overlay shader',
    code: `
      @group(0) @binding(0) var overlayTexture: texture_2d<f32>;
      @group(0) @binding(1) var overlaySampler: sampler;

      struct OverlayVertexOutput {
        @builtin(position) position: vec4<f32>,
        @location(0) uv: vec2<f32>,
      };

      @vertex
      fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> OverlayVertexOutput {
        var positions = array<vec2<f32>, 6>(
          vec2<f32>(-1.0, -1.0),
          vec2<f32>( 1.0, -1.0),
          vec2<f32>(-1.0,  1.0),
          vec2<f32>(-1.0,  1.0),
          vec2<f32>( 1.0, -1.0),
          vec2<f32>( 1.0,  1.0),
        );
        let position = positions[vertexIndex];
        var output: OverlayVertexOutput;
        output.position = vec4<f32>(position, 0.0, 1.0);
        output.uv = vec2<f32>((position.x + 1.0) * 0.5, (1.0 - position.y) * 0.5);
        return output;
      }

      @fragment
      fn fragmentMain(input: OverlayVertexOutput) -> @location(0) vec4<f32> {
        return textureSample(overlayTexture, overlaySampler, input.uv);
      }
    `,
  });
  const annotationCompilation = await annotationShader.getCompilationInfo();
  const annotationShaderErrors = annotationCompilation.messages.filter(message => message.type === 'error');
  if (annotationShaderErrors.length) {
    device.destroy();
    throw new Error(`Ошибка WGSL annotation overlay: ${annotationShaderErrors.map(message => message.message).join('; ')}`);
  }

  const annotationPipeline = device.createRenderPipeline({
    label: 'microCapture WebGPU premultiplied annotation blend pipeline',
    layout: 'auto',
    vertex: { module: annotationShader, entryPoint: 'vertexMain' },
    fragment: {
      module: annotationShader,
      entryPoint: 'fragmentMain',
      targets: [{
        format,
        blend: {
          color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'triangle-list' },
  });

  const annotationCanvas = document.createElement('canvas');
  annotationCanvas.width = width;
  annotationCanvas.height = height;
  const annotationContext = annotationCanvas.getContext('2d', { alpha: true });
  if (!annotationContext) {
    gpuContext.unconfigure();
    device.destroy();
    throw new Error('Не удалось создать 2D-слой аннотаций для WebGPU compositor.');
  }

  const annotationTexture = device.createTexture({
    label: 'microCapture annotation overlay texture',
    size: { width, height, depthOrArrayLayers: 1 },
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  const annotationBindGroup = device.createBindGroup({
    layout: annotationPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: annotationTexture.createView() },
      { binding: 1, resource: sampler },
    ],
  });
  const paramsHeaderBytes = 32;
  const paramsBuffer = device.createBuffer({
    label: 'microCapture WebGPU compositor params',
    size: paramsHeaderBytes + WEBGPU_MAX_BLUR_REGIONS * 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const paramsBytes = new ArrayBuffer(paramsHeaderBytes + WEBGPU_MAX_BLUR_REGIONS * 16);
  const paramsView = new DataView(paramsBytes);
  paramsView.setFloat32(0, width, true);
  paramsView.setFloat32(4, height, true);

  const adapterInfo = adapter.info || {};
  const adapterLabel = [adapterInfo.vendor, adapterInfo.architecture, adapterInfo.device]
    .filter(Boolean).join('/') || 'WebGPU adapter details unavailable';
  console.info(`[microCapture][MP4][GPU][WEBGPU][READY] adapter=${adapterLabel}; compositor=external-video-frame+two-pass-premultiplied-overlay; annotation_blend=source-over; overlay_cache=visibility-keyed; blur=WGSL; output=${width}x${height}; surface_format=${format}; backend=WebGPU`);

  let disposed = false;
  let lastOverlayKey = null;
  let cachedBlurRegions = [];
  let annotationUploadCount = 0;
  let annotationOverlayVerified = false;
  device.lost.then(info => {
    if (!disposed) console.error(`[microCapture][MP4][GPU][WEBGPU][LOST] reason=${info.reason}; message=${info.message || 'n/a'}`);
  }).catch(() => {});

  return {
    canvas,
    async render(sample, scratchCanvas, sourcePosition, annotationsSnapshot) {
      if (disposed) throw new Error('WebGPU compositor уже закрыт.');

      // Annotation content is static during an export; only its timeline
      // visibility changes. Re-rasterize/upload the overlay only when the set
      // of visible annotations changes, rather than copying a full RGBA texture
      // on every output frame.
      const activeAnnotations = [];
      annotationsSnapshot.forEach((annotation, index) => {
        if (isAnnotationVisibleAtTimelineTime(annotation, sourcePosition.timelineTime)) {
          activeAnnotations.push({ annotation, index });
        }
      });
      const overlayKey = activeAnnotations.map(item => item.index).join(',');
      if (overlayKey !== lastOverlayKey) {
        annotationContext.clearRect(0, 0, width, height);
        cachedBlurRegions = [];
        for (const { annotation } of activeAnnotations) {
          drawExportAnnotation(
            annotationContext,
            annotation,
            sourcePosition.timelineTime,
            width,
            height,
            scratchCanvas,
            cachedBlurRegions,
          );
        }
        if (cachedBlurRegions.length > WEBGPU_MAX_BLUR_REGIONS) {
          throw new Error(`Слишком много blur-областей для GPU compositor: ${cachedBlurRegions.length}/${WEBGPU_MAX_BLUR_REGIONS}.`);
        }
        device.queue.copyExternalImageToTexture(
          { source: annotationCanvas, flipY: false },
          { texture: annotationTexture, premultipliedAlpha: true, colorSpace: 'srgb' },
          { width, height, depthOrArrayLayers: 1 },
        );
        lastOverlayKey = overlayKey;
        annotationUploadCount += 1;

        if (activeAnnotations.length > 0 && !annotationOverlayVerified) {
          const overlayPixels = annotationContext.getImageData(0, 0, width, height).data;
          let nonTransparentPixels = 0;
          for (let index = 3; index < overlayPixels.length; index += 4) {
            if (overlayPixels[index] > 0) nonTransparentPixels += 1;
          }
          const overlayMessage = `[microCapture][MP4][GPU][ANNOTATIONS][OVERLAY] active=${activeAnnotations.length}; nontransparent_pixels=${nonTransparentPixels}; blend=premultiplied-source-over; uploads=${annotationUploadCount}`;
          console.info(overlayMessage);
          await invoke('log_export_diagnostic', { message: overlayMessage }).catch(() => {});
          if (nonTransparentPixels === 0) {
            throw new Error('Canvas2D не сформировал пиксели annotation overlay для WebGPU.');
          }
          annotationOverlayVerified = true;
        }
      }

      const blurRegions = cachedBlurRegions;
      const videoFrame = sample.toVideoFrame();
      try {
        const externalVideoTexture = device.importExternalTexture({ source: videoFrame, colorSpace: 'srgb' });
        paramsView.setUint32(8, blurRegions.length, true);
        paramsView.setUint32(12, ((Number(sample.rotation) % 360) + 360) % 360, true);
        paramsView.setUint32(16, sample.flip ? 1 : 0, true);
        paramsView.setUint32(20, 0, true);
        paramsView.setUint32(24, 0, true);
        paramsView.setUint32(28, 0, true);
        for (let index = 0; index < WEBGPU_MAX_BLUR_REGIONS; index += 1) {
          const rect = blurRegions[index] || [0, 0, 0, 0];
          const offset = paramsHeaderBytes + index * 16;
          for (let component = 0; component < 4; component += 1) {
            paramsView.setFloat32(offset + component * 4, rect[component], true);
          }
        }
        device.queue.writeBuffer(paramsBuffer, 0, paramsBytes);

        const videoBindGroup = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: externalVideoTexture },
            { binding: 1, resource: sampler },
            { binding: 2, resource: { buffer: paramsBuffer } },
          ],
        });
        const commandEncoder = device.createCommandEncoder({ label: 'microCapture WebGPU video + annotation composition' });
        const outputView = gpuContext.getCurrentTexture().createView();
        const videoPass = commandEncoder.beginRenderPass({
          colorAttachments: [{
            view: outputView,
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          }],
        });
        videoPass.setPipeline(pipeline);
        videoPass.setBindGroup(0, videoBindGroup);
        videoPass.draw(6, 1, 0, 0);
        videoPass.end();

        const annotationPass = commandEncoder.beginRenderPass({
          colorAttachments: [{
            view: outputView,
            loadOp: 'load',
            storeOp: 'store',
          }],
        });
        annotationPass.setPipeline(annotationPipeline);
        annotationPass.setBindGroup(0, annotationBindGroup);
        annotationPass.draw(6, 1, 0, 0);
        annotationPass.end();
        device.queue.submit([commandEncoder.finish()]);
        // Keep the imported VideoFrame alive until the GPU has consumed both
        // passes before releasing the external texture's source frame.
        await device.queue.onSubmittedWorkDone();
      } finally {
        videoFrame.close();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try { gpuContext.unconfigure(); } catch { /* Best-effort context teardown. */ }
      try { annotationTexture.destroy(); } catch { /* Best-effort texture teardown. */ }
      try { paramsBuffer.destroy(); } catch { /* Best-effort buffer teardown. */ }
      try { device.destroy(); } catch { /* Best-effort device teardown. */ }
      canvas.width = 1;
      canvas.height = 1;
      annotationCanvas.width = 1;
      annotationCanvas.height = 1;
    },
  };
}

let exportVideoCanvas = null;
function renderExportCanvasFrame(canvas, context, scratchCanvas, sourcePosition, annotationsSnapshot, sourceVideo = video) {
  context.clearRect(0, 0, canvas.width, canvas.height);
  // Mediabunny VideoSample draws its decoded VideoFrame directly into the
  // Canvas context and applies source rotation/flip metadata when present.
  if (sourceVideo && typeof sourceVideo.draw === 'function') {
    sourceVideo.draw(context, 0, 0, canvas.width, canvas.height);
  } else {
    context.drawImage(sourceVideo, 0, 0, canvas.width, canvas.height);
  }
  for (const annotation of annotationsSnapshot) {
    drawExportAnnotation(context, annotation, sourcePosition.timelineTime, canvas.width, canvas.height, scratchCanvas);
  }
}

function blobToBase64(blob) {
  return blob.arrayBuffer().then(buffer => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  });
}

function canvasToJpegBlob(canvas, quality = 0.88) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) { reject(new Error('Не удалось подготовить кадр для MP4.')); return; }
      resolve(blob);
    }, 'image/jpeg', quality);
  });
}

async function canvasToJpegBase64(canvas, quality = 0.88) {
  return blobToBase64(await canvasToJpegBlob(canvas, quality));
}

function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) { reject(new Error('Не удалось подготовить PNG-кадр для GIF.')); return; }
      resolve(blob);
    }, 'image/png');
  });
}

async function canvasToPngBase64(canvas) {
  return blobToBase64(await canvasToPngBlob(canvas));
}

// Prefer the Chromium MediaRecorder H.264 path only when the runtime reports
// that MP4 recording is supported, smooth and power-efficient. This is a
// capability hint, not a guarantee about the exact encoder chosen at runtime.
async function probeHardwareMp4Recorder(width, height, fps, bitrate) {
  const sequence = getExportSequence();
  if (sequence.length !== 1) {
    return { use: false, reason: `GPU MediaRecorder пока включается только для одного непрерывного клипа (segments=${sequence.length})` };
  }
  if (typeof MediaRecorder === 'undefined'
    || typeof HTMLCanvasElement.prototype.captureStream !== 'function'
    || !navigator.mediaCapabilities?.encodingInfo) {
    return { use: false, reason: 'MediaRecorder/Canvas capture/MediaCapabilities недоступны' };
  }

  const candidates = [
    'video/mp4;codecs=avc1.4D4028',
    'video/mp4;codecs=avc1',
    'video/mp4',
  ];
  for (const mimeType of candidates) {
    if (!MediaRecorder.isTypeSupported(mimeType)) continue;
    try {
      const info = await navigator.mediaCapabilities.encodingInfo({
        type: 'record',
        video: { contentType: mimeType, width, height, bitrate, framerate: fps },
      });
      if (info.supported && info.smooth && info.powerEfficient) {
        return {
          use: true,
          mimeType,
          bitrate,
          smooth: Boolean(info.smooth),
          powerEfficient: Boolean(info.powerEfficient),
        };
      }
      return {
        use: false,
        reason: `MediaCapabilities: supported=${Boolean(info.supported)}; smooth=${Boolean(info.smooth)}; powerEfficient=${Boolean(info.powerEfficient)}`,
        mimeType,
      };
    } catch (error) {
      // Some Chromium builds reject the spec-valid "record" enum. Do not treat
      // that API mismatch as proof that MediaRecorder MP4 is unavailable.
      return {
        use: true,
        mimeType,
        bitrate,
        smooth: null,
        powerEfficient: null,
        reason: `MediaCapabilities unavailable; relying on MediaRecorder.isTypeSupported: ${error?.message || error}`,
      };
    }
  }
  return { use: false, reason: 'Chromium не поддерживает MediaRecorder MP4/H.264' };
}

async function uploadMediaRecorderMp4(sessionId, blob, outputPath, frameCount, fps, duration) {
  if (!(blob instanceof Blob) || blob.size < 1024) {
    throw new Error('MediaRecorder не вернул корректный MP4-файл.');
  }
  const chunkSize = 2 * 1024 * 1024;
  const chunkCount = Math.ceil(blob.size / chunkSize);
  const uploadStarted = performance.now();
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const start = chunkIndex * chunkSize;
    const encoded = await blobToBase64(blob.slice(start, Math.min(blob.size, start + chunkSize)));
    await invoke('write_export_mp4_blob_chunk', { sessionId, chunkIndex, chunkBase64: encoded });
  }
  const uploadElapsed = performance.now() - uploadStarted;
  await invoke('log_export_diagnostic', {
    message: `[microCapture][MP4][GPU-RECORDER][UPLOAD] chunks=${chunkCount}; bytes=${blob.size}; elapsed=${(uploadElapsed / 1000).toFixed(2)}s; mime=${blob.type || 'unknown'}`,
  }).catch(() => {});
  await invoke('finish_media_recorder_mp4_export', {
    sessionId,
    outputPath,
    chunkCount,
    expectedSize: blob.size,
    frameCount,
    fps,
    duration,
    mimeType: blob.type || 'video/mp4',
  });
}

function uint8ArrayToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize)));
  }
  return btoa(binary);
}

async function createMediabunnyInput(sourceUrl) {
  let urlInput = null;
  try {
    // UrlSource uses HTTP byte-range reads when the asset server supports them;
    // this avoids duplicating a large recording in JavaScript memory.
    urlInput = new Input({ source: new UrlSource(sourceUrl), formats: [MP4] });
    const track = await urlInput.getPrimaryVideoTrack();
    if (track) return { input: urlInput, track, sourceMode: 'url-range' };
    urlInput.dispose();
  } catch (error) {
    try { urlInput?.dispose(); } catch { /* Best-effort cleanup. */ }
    console.warn('[microCapture][MP4][WEBCODECS][SOURCE][RANGE_FALLBACK]', error);
  }

  // Some asset protocol versions do not expose HTTP range requests. A BlobSource
  // fallback remains correct, with a one-time memory cost equal to the source file.
  const response = await fetch(sourceUrl, { cache: 'no-store' });
  if (!response.ok) throw new Error(`Не удалось прочитать исходное видео (${response.status}).`);
  const sourceBlob = await response.blob();
  if (sourceBlob.size < 1024) throw new Error('Исходный MP4 пустой или повреждён.');
  const blobInput = new Input({ source: new BlobSource(sourceBlob), formats: [MP4] });
  const track = await blobInput.getPrimaryVideoTrack();
  if (!track) {
    blobInput.dispose();
    throw new Error('В исходном MP4 не найдена видеодорожка.');
  }
  return { input: blobInput, track, sourceMode: `blob-fallback:${sourceBlob.size}` };
}

async function createVideoSampleCursor(sampleSink, startTimestamp, endTimestamp) {
  let currentSample = null;
  try { currentSample = await sampleSink.getSample(startTimestamp); }
  catch { currentSample = null; }

  const iterator = sampleSink.samples(startTimestamp + 0.000001, endTimestamp)[Symbol.asyncIterator]();
  let nextResult = await iterator.next();
  if (!currentSample && !nextResult.done) {
    currentSample = nextResult.value;
    nextResult = await iterator.next();
  }

  return {
    async frameAt(timestamp) {
      while (!nextResult.done && nextResult.value.timestamp <= timestamp + 0.000001) {
        if (currentSample && currentSample !== nextResult.value) currentSample.close();
        currentSample = nextResult.value;
        nextResult = await iterator.next();
      }
      if (!currentSample && !nextResult.done) {
        currentSample = nextResult.value;
        nextResult = await iterator.next();
      }
      return currentSample;
    },
    async close() {
      try { currentSample?.close(); } catch { /* Best-effort release. */ }
      if (!nextResult.done && nextResult.value !== currentSample) {
        try { nextResult.value.close(); } catch { /* Best-effort release. */ }
      }
      try { await iterator.return?.(); } catch { /* Best-effort release. */ }
    },
  };
}

async function renderExportFramesWebCodecs({
  fps,
  width,
  height,
  duration,
  sequence,
  frameCount,
  annotationsSnapshot,
  bitrate,
  sessionId,
  outputPath,
  progressLabel,
  forceCanvas2D = false,
}) {
  if (typeof VideoEncoder === 'undefined' || typeof WritableStream === 'undefined') {
    throw new Error('WebCodecs VideoEncoder или WritableStream недоступен в текущем Chromium.');
  }
  const sourceUrl = video.currentSrc || video.src;
  if (!sourceUrl) throw new Error('Не найден адрес исходной записи.');

  // H.264 level must be high enough for both the frame dimensions and FPS.
  // For example, 1404x824 at 60 FPS exceeds Level 4.0 macroblocks/second.
  const macroblocksPerFrame = Math.ceil(width / 16) * Math.ceil(height / 16);
  const macroblocksPerSecond = macroblocksPerFrame * fps;
  const h264Levels = [
    { id: '28', maxMbsPerSecond: 245760 },   // Level 4.0
    { id: '2A', maxMbsPerSecond: 522240 },   // Level 4.2
    { id: '33', maxMbsPerSecond: 983040 },   // Level 5.1
    { id: '34', maxMbsPerSecond: 2073600 },  // Level 5.2
    { id: '36', maxMbsPerSecond: 4177920 },  // Level 6.0
    { id: '3E', maxMbsPerSecond: 16711680 }, // Level 6.2
  ];
  const adequateLevels = h264Levels.filter(level => level.maxMbsPerSecond >= macroblocksPerSecond);
  const selectedLevels = adequateLevels.length ? adequateLevels : [h264Levels.at(-1)];
  const encoderCandidates = selectedLevels.flatMap(level => [
    `avc1.6400${level.id}`, // High profile
    `avc1.4D40${level.id}`, // Main profile
  ]).concat(['avc1.640028', 'avc1.4D4028', 'avc1.42E01E']);
  let supportedEncoderConfig = null;
  for (const codec of [...new Set(encoderCandidates)]) {
    try {
      const result = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration: 'prefer-hardware',
        latencyMode: 'quality',
      });
      if (result.supported) {
        supportedEncoderConfig = result.config;
        break;
      }
    } catch { /* Try the next H.264 profile. */ }
  }
  if (!supportedEncoderConfig) {
    throw new Error(`WebCodecs не поддерживает H.264 для ${width}×${height} при ${fps} FPS.`);
  }

  let input = null;
  let output = null;
  let canvasSource = null;
  let exportCanvas = null;
  let scratchCanvas = null;
  let exportContext = null;
  let gpuCompositor = null;
  let uploadedBytes = 0;
  let chunkIndex = 0;
  let streamPosition = 0;
  const chunkSize = 2 * 1024 * 1024;
  const pendingParts = [];
  let pendingBytes = 0;

  const takePendingBytes = count => {
    const outputBytes = new Uint8Array(count);
    let outputOffset = 0;
    while (outputOffset < count) {
      const part = pendingParts[0];
      if (!part) throw new Error('Внутренняя ошибка буфера MP4: недостаточно данных.');
      const copyLength = Math.min(part.byteLength, count - outputOffset);
      outputBytes.set(part.subarray(0, copyLength), outputOffset);
      outputOffset += copyLength;
      if (copyLength === part.byteLength) pendingParts.shift();
      else pendingParts[0] = part.subarray(copyLength);
    }
    pendingBytes -= count;
    return outputBytes;
  };

  const flushUploadChunks = async (flushRemainder = false) => {
    while (pendingBytes >= chunkSize || (flushRemainder && pendingBytes > 0)) {
      const currentSize = pendingBytes >= chunkSize ? chunkSize : pendingBytes;
      const bytes = takePendingBytes(currentSize);
      await invoke('write_export_mp4_blob_chunk', {
        sessionId,
        chunkIndex,
        chunkBase64: uint8ArrayToBase64(bytes),
      });
      uploadedBytes += bytes.byteLength;
      chunkIndex += 1;
    }
  };

  // AppendOnlyStreamTarget is paired with fastStart:'fragmented' below.
  // Unlike StreamTarget, it emits Uint8Array chunks in append-only order, so
  // the native side can safely assemble them without random-access writes.
  const targetWritable = new WritableStream({
    async write(chunk) {
      if (!(chunk instanceof Uint8Array)) {
        throw new Error('Mediabunny передал некорректный MP4 chunk.');
      }
      if (chunk.byteLength === 0) return;
      streamPosition += chunk.byteLength;
      pendingParts.push(chunk.slice());
      pendingBytes += chunk.byteLength;
      await flushUploadChunks(false);
    },
    async close() {
      await flushUploadChunks(true);
    },
  });

  try {
    const sourceResult = await createMediabunnyInput(sourceUrl);
    input = sourceResult.input;
    const sampleSink = new VideoSampleSink(sourceResult.track, {
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: false,
    });

    scratchCanvas = document.createElement('canvas');
    scratchCanvas.width = width;
    scratchCanvas.height = height;
    // CanvasSource does not reliably capture the composited WebGPU canvas in
    // the user's Chromium runtime: the GPU overlay texture can contain pixels
    // and the render passes can complete, while those pixels are absent from
    // the encoded MP4. r10's Canvas2D painter is the last user-verified route
    // for visible annotations. Keep it for every annotated project until a
    // readback/capture path is verified end-to-end on Windows. This does NOT
    // revert decoding or encoding: Mediabunny/WebCodecs and the append-only MP4
    // muxer remain the active pipeline. Clean projects may still use WebGPU.
    const useCanvas2DForAnnotations = annotationsSnapshot.length > 0;
    if (!forceCanvas2D && !useCanvas2DForAnnotations) {
      try {
        gpuCompositor = await createWebGpuExportCompositor(width, height);
        exportCanvas = gpuCompositor.canvas;
        exportVideoCanvas = null;
        const gpuReadyMessage = `[microCapture][MP4][GPU][ACTIVE] compositor=WebGPU; source=VideoFrame.importExternalTexture; annotations=none; blur=WGSL; encoder=WebCodecs AVC; hardware_acceleration=requested-prefer-hardware`;
        console.info(gpuReadyMessage);
        await invoke('log_export_diagnostic', { message: gpuReadyMessage }).catch(() => {});
      } catch (gpuError) {
        const fallbackMessage = `[microCapture][MP4][GPU][WEBGPU][FALLBACK] ${gpuError?.message || gpuError}; compositor=Canvas2D; encoder=WebCodecs AVC.`;
        console.warn(fallbackMessage);
        await invoke('log_export_diagnostic', { message: fallbackMessage }).catch(() => {});
      }
    } else {
      const reason = forceCanvas2D
        ? (annotationsSnapshot.length > 0 ? 'explicit_compatibility_retry' : 'stable_canvas2d_compact_export')
        : 'known_good_canvas2d_for_annotations; WebGPU canvas capture not verified';
      const compatibilityMessage = `[microCapture][MP4][GPU][ANNOTATION_COMPAT] compositor=Canvas2D; reason=${reason}; annotations=${annotationsSnapshot.length}; encoder=WebCodecs AVC; source=VideoSampleSink`;
      console.warn(compatibilityMessage);
      await invoke('log_export_diagnostic', { message: compatibilityMessage }).catch(() => {});
    }

    if (!gpuCompositor) {
      exportCanvas = document.createElement('canvas');
      exportCanvas.width = width;
      exportCanvas.height = height;
      exportContext = exportCanvas.getContext('2d', { alpha: false });
      if (!exportContext) throw new Error('Не удалось создать Canvas для WebCodecs-экспорта.');
      exportContext.imageSmoothingEnabled = true;
      exportContext.imageSmoothingQuality = 'high';
      exportVideoCanvas = exportCanvas;
    }

    let encoderConfigLog = 'not-reported';
    canvasSource = new CanvasSource(exportCanvas, {
      codec: 'avc',
      quality: new Quality({ bitrate }),
      fullCodecString: supportedEncoderConfig.codec,
      keyFrameInterval: 2,
      hardwareAcceleration: 'prefer-hardware',
      latencyMode: 'quality',
      contentHint: 'motion',
      onEncoderConfig(config) {
        encoderConfigLog = JSON.stringify({
          codec: config.codec,
          width: config.width,
          height: config.height,
          framerate: config.framerate,
          bitrate: config.bitrate,
          hardwareAcceleration: config.hardwareAcceleration,
          latencyMode: config.latencyMode,
        });
        console.info(`[microCapture][MP4][WEBCODECS][ENCODER_CONFIG] ${encoderConfigLog}`);
      },
    });

    const target = new AppendOnlyStreamTarget(targetWritable);
    output = new Output({
      // Fragmented MP4 is append-only and can be streamed without retaining
      // the complete encoded video or seeking back to rewrite earlier bytes.
      format: new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 1 }),
      target,
    });
    output.addVideoTrack(canvasSource, { frameRate: fps });
    await output.start();

    const sourceMessage = `[microCapture][MP4][WEBCODECS][SOURCE] mode=${sourceResult.sourceMode}; source_codec=${sourceResult.track.codec || 'unknown'}; source_mbps=${macroblocksPerSecond}; decoder_hardware_hint=prefer-hardware; encoder_hardware_hint=prefer-hardware; codec=${supportedEncoderConfig.codec}; fps=${fps}; size=${width}x${height}; muxer=MP4 fragmented append-only`;
    console.info(sourceMessage);
    await invoke('log_export_diagnostic', { message: sourceMessage }).catch(() => {});

    let sequenceOffset = 0;
    let outputFrameIndex = 0;
    let previousSample = null;
    let heldFrameCount = 0;
    let decodedSampleCount = 0;
    let annotationFrameDiagnosticWritten = false;
    const encodeStartedAt = performance.now();

    for (let segmentIndex = 0; segmentIndex < sequence.length; segmentIndex += 1) {
      const segment = sequence[segmentIndex];
      const startFrame = Math.ceil(sequenceOffset * fps - 1e-7);
      const endFrame = Math.min(frameCount, Math.ceil((sequenceOffset + segment.duration) * fps - 1e-7));
      if (endFrame <= startFrame) {
        sequenceOffset += segment.duration;
        continue;
      }

      const firstLocalTime = Math.max(0, startFrame / fps - sequenceOffset);
      const firstSourceTime = segment.sourceStart + firstLocalTime;
      const sourceEnd = segment.sourceStart + segment.duration;
      const cursor = await createVideoSampleCursor(sampleSink, firstSourceTime, sourceEnd);
      const segmentStartedAt = performance.now();
      let segmentFrames = 0;

      try {
        for (let frameIndex = startFrame; frameIndex < endFrame; frameIndex += 1) {
          const sequenceTime = frameIndex / fps;
          const localTime = clamp(sequenceTime - sequenceOffset, 0, segment.duration);
          const sourceTime = segment.sourceStart + localTime;
          const timelineTime = segment.timelineStart + localTime;
          const sample = await cursor.frameAt(sourceTime);
          if (!sample) {
            throw new Error(`Source Reader не вернул исходный кадр для сегмента ${segmentIndex + 1} на ${sourceTime.toFixed(3)}s.`);
          }
          decodedSampleCount += sample === previousSample ? 0 : 1;
          if (sample === previousSample) heldFrameCount += 1;
          if (gpuCompositor) {
            try {
              await gpuCompositor.render(sample, scratchCanvas, { sourceTime, timelineTime }, annotationsSnapshot);
            } catch (gpuRenderError) {
              const taggedError = new Error(`WebGPU compositor failed: ${gpuRenderError?.message || gpuRenderError}`);
              taggedError.code = 'WEBGPU_COMPOSITOR_FAILED';
              taggedError.cause = gpuRenderError;
              throw taggedError;
            }
          } else {
            renderExportCanvasFrame(
              exportCanvas,
              exportContext,
              scratchCanvas,
              { sourceTime, timelineTime },
              annotationsSnapshot,
              sample,
            );
          }
          if (!annotationFrameDiagnosticWritten && annotationsSnapshot.length > 0) {
            const visibleAnnotations = annotationsSnapshot.filter(annotation =>
              isAnnotationVisibleAtTimelineTime(annotation, timelineTime),
            ).length;
            if (visibleAnnotations > 0) {
              const annotationFrameMessage = `[microCapture][MP4][ANNOTATIONS][FRAME] timeline=${timelineTime.toFixed(3)}s; visible=${visibleAnnotations}/${annotationsSnapshot.length}; compositor=${gpuCompositor ? 'webgpu' : 'canvas2d'}; canvas=${width}x${height}`;
              console.info(annotationFrameMessage);
              await invoke('log_export_diagnostic', { message: annotationFrameMessage }).catch(() => {});
              annotationFrameDiagnosticWritten = true;
            }
          }
          const timestamp = frameIndex / fps;
          const sampleDuration = Math.max(0.000001, Math.min(1 / fps, duration - timestamp));
          await canvasSource.add(timestamp, sampleDuration);
          previousSample = sample;
          outputFrameIndex += 1;
          segmentFrames += 1;
          if (outputFrameIndex % Math.max(1, Math.floor(fps / 2)) === 0 || outputFrameIndex === frameCount) {
            progressLabel?.(Math.round((outputFrameIndex / frameCount) * 100));
          }
        }
      } finally {
        await cursor.close();
      }

      const segmentMessage = `[microCapture][MP4][WEBCODECS][SEGMENT][DONE] index=${segmentIndex}; source=${segment.sourceStart.toFixed(3)}s; duration=${segment.duration.toFixed(3)}s; frames=${segmentFrames}; elapsed=${((performance.now() - segmentStartedAt) / 1000).toFixed(2)}s`;
      console.info(segmentMessage);
      await invoke('log_export_diagnostic', { message: segmentMessage }).catch(() => {});
      sequenceOffset += segment.duration;
    }

    if (outputFrameIndex !== frameCount) {
      throw new Error(`WebCodecs подготовил ${outputFrameIndex}/${frameCount} кадров.`);
    }
    if (!annotationFrameDiagnosticWritten && annotationsSnapshot.length > 0) {
      const noVisibleAnnotationMessage = `[microCapture][MP4][ANNOTATIONS][FRAME] visible=0/${annotationsSnapshot.length}; reason=no_timeline_overlap; duration=${duration.toFixed(3)}s; compositor=${gpuCompositor ? 'webgpu' : 'canvas2d'}`;
      console.warn(noVisibleAnnotationMessage);
      await invoke('log_export_diagnostic', { message: noVisibleAnnotationMessage }).catch(() => {});
    }

    setExportProgress('mp4', null, 'Завершение H.264 и MP4…');
    await output.finalize();
    await flushUploadChunks(true);
    if (uploadedBytes !== streamPosition || chunkIndex <= 0) {
      throw new Error(`Поток MP4 записан не полностью: uploaded=${uploadedBytes}, muxed=${streamPosition}, chunks=${chunkIndex}.`);
    }
    const mimeType = await output.getMimeType();
    const elapsedMs = performance.now() - encodeStartedAt;
    const doneMessage = `[microCapture][MP4][WEBCODECS][DONE] frames=${outputFrameIndex}/${frameCount}; fps=${fps}; duration=${duration.toFixed(3)}s; elapsed=${(elapsedMs / 1000).toFixed(2)}s; encoded_bytes=${uploadedBytes}; chunks=${chunkIndex}; held_output_frames=${heldFrameCount}; decoder_samples=${decodedSampleCount}; encoder_config=${encoderConfigLog}; hardware_acceleration_requested=prefer-hardware; hardware_encoder_actual=not-exposed-by-webcodecs; compositor=${gpuCompositor ? 'webgpu' : 'canvas2d'}; mime=${mimeType}`;
    console.info(doneMessage);
    await invoke('log_export_diagnostic', { message: doneMessage }).catch(() => {});

    await invoke('finish_media_recorder_mp4_export', {
      sessionId,
      outputPath,
      chunkCount: chunkIndex,
      expectedSize: uploadedBytes,
      frameCount,
      fps,
      duration,
      mimeType,
    });
    return { frameCount: outputFrameIndex, duration, bytes: uploadedBytes, chunks: chunkIndex, mimeType };
  } catch (error) {
    try { await output?.cancel(); } catch { /* Best-effort encoder cleanup. */ }
    throw error;
  } finally {
    try { input?.dispose(); } catch { /* Best-effort decoder cleanup. */ }
    exportVideoCanvas = null;
    try { gpuCompositor?.dispose(); } catch { /* Best-effort GPU teardown. */ }
    gpuCompositor = null;
    if (exportCanvas) {
      exportCanvas.width = 1;
      exportCanvas.height = 1;
    }
    if (scratchCanvas) {
      scratchCanvas.width = 1;
      scratchCanvas.height = 1;
    }
  }
}

function openPlaybackRestoreState() {
  return { timelineTime: timelinePlayheadTime, mediaTime: video.currentTime, wasPlaying: !video.paused };
}

async function restorePlaybackState(state) {
  if (!video || !Number.isFinite(state.mediaTime)) return;
  try {
    await waitForVideoSeek(state.mediaTime);
    timelinePlayheadTime = state.timelineTime;
    updatePlayhead();
    if (state.wasPlaying) await video.play();
    else video.pause();
  } catch {
    video.pause();
    updatePlayhead();
  }
}

function createSequentialExportFailure(message, cause = null) {
  const error = new Error(message);
  error.name = 'SequentialExportPlaybackError';
  if (cause) error.cause = cause;
  return error;
}

async function renderExportFramesSequentially({
  fps,
  width,
  height,
  onFrame,
  progressLabel,
  frameCount,
  duration,
  sequence,
  annotationsSnapshot,
  jpegQuality = 0.88,
  mediaRecorderConfig = null,
  imageSmoothingEnabled = true,
  frameBlobType = 'image/jpeg',
  frameIndexMode = 'nearest',
  outputFormatLabel = 'MP4',
}) {
  if (typeof HTMLVideoElement === 'undefined'
    || typeof HTMLVideoElement.prototype.requestVideoFrameCallback !== 'function') {
    throw createSequentialExportFailure(`Последовательное чтение кадров не поддерживается этим renderer (${outputFormatLabel}).`);
  }

  const sourceUrl = video.currentSrc || video.src;
  if (!sourceUrl) throw createSequentialExportFailure('Не найден адрес исходной записи.');

  // Use a separate hidden media element so export does not disturb the visible
  // preview, timeline playhead, or user playback state.
  const exportVideo = document.createElement('video');
  exportVideo.crossOrigin = 'anonymous';
  exportVideo.muted = true;
  exportVideo.defaultMuted = true;
  exportVideo.playsInline = true;
  exportVideo.preload = 'auto';
  exportVideo.playbackRate = 1;
  exportVideo.defaultPlaybackRate = 1;
  exportVideo.disablePictureInPicture = true;
  exportVideo.disableRemotePlayback = true;
  exportVideo.controls = false;
  Object.assign(exportVideo.style, {
    position: 'fixed',
    left: '0px',
    top: '0px',
    width: '16px',
    height: '16px',
    opacity: '0.001',
    pointerEvents: 'none',
    zIndex: '2147483647',
  });
  document.body.appendChild(exportVideo);
  exportVideo.src = sourceUrl;
  exportVideo.load();

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) {
    exportVideo.remove();
    throw new Error('Не удалось создать Canvas для MP4-экспорта.');
  }
  context.imageSmoothingEnabled = Boolean(imageSmoothingEnabled);
  context.imageSmoothingQuality = imageSmoothingEnabled ? 'high' : 'low';
  const scratchCanvas = document.createElement('canvas');
  scratchCanvas.width = width;
  scratchCanvas.height = height;
  exportVideoCanvas = canvas;

  let captureStream = null;
  let captureTrack = null;
  let mediaRecorder = null;
  let mediaRecorderChunks = [];
  let mediaRecorderError = null;
  let recorderFailureHandler = null;
  let resolveRecorderStopped = null;
  let rejectRecorderStopped = null;
  let recorderStoppedPromise = null;
  let recorderRequestedFrames = 0;
  if (mediaRecorderConfig) {
    try {
      captureStream = canvas.captureStream(0);
      captureTrack = captureStream.getVideoTracks()[0] || null;
      if (!captureTrack || typeof captureTrack.requestFrame !== 'function') {
        throw new Error('CanvasCaptureMediaStreamTrack.requestFrame недоступен в этом Chromium.');
      }
      try { captureTrack.contentHint = 'motion'; } catch { /* contentHint is optional. */ }
      mediaRecorder = new MediaRecorder(captureStream, {
        mimeType: mediaRecorderConfig.mimeType,
        videoBitsPerSecond: mediaRecorderConfig.bitrate,
      });
      if (!/^video\/mp4(?:;|$)/i.test(mediaRecorder.mimeType || '')) {
        throw new Error(`Chromium создал неожиданный формат MediaRecorder: ${mediaRecorder.mimeType || 'unknown'}`);
      }
      recorderStoppedPromise = new Promise((resolve, reject) => {
        resolveRecorderStopped = resolve;
        rejectRecorderStopped = reject;
      });
      // Attach a rejection handler immediately; the same promise is awaited
      // after stop, but a mid-recording error must not become unhandled.
      recorderStoppedPromise.catch(() => {});
      mediaRecorder.addEventListener('dataavailable', event => {
        if (event.data && event.data.size > 0) mediaRecorderChunks.push(event.data);
      });
      mediaRecorder.addEventListener('stop', () => resolveRecorderStopped?.());
      mediaRecorder.addEventListener('error', event => {
        mediaRecorderError = event.error || new Error('MediaRecorder завершился с ошибкой.');
        rejectRecorderStopped?.(mediaRecorderError);
        recorderFailureHandler?.(mediaRecorderError);
      });
      // Start only after the first segment seek has completed. This keeps
      // decoder warm-up/seek latency out of the MP4 media timeline.
    } catch (error) {
      captureStream?.getTracks().forEach(track => track.stop());
      exportVideo.remove();
      exportVideoCanvas = null;
      canvas.width = 1;
      scratchCanvas.width = 1;
      throw createSequentialExportFailure(`Не удалось запустить GPU-preferred MediaRecorder: ${error?.message || error}`, error);
    }
  }

  // A bounded producer/consumer queue keeps Canvas composition in step with
  // Chromium decoding. In MediaRecorder mode the canvas track is fed directly;
  // in the compatibility route frames continue through JPEG/IPC.
  const maxQueuedFrames = 3;
  const playbackStats = {
    callbacks: 0,
    capturedFrames: 0,
    duplicatedOutputFrames: 0,
    droppedPresentedFrames: 0,
    maxQueueLength: 0,
    pauseCount: 0,
    maxCallbackGapMs: 0,
    maxMediaTimeGapMs: 0,
    recorderRequestedFrames: 0,
  };
  let outputIndex = 0;
  let sequenceOffset = 0;
  let activeFrameWatchdog = null;
  let activeEndedHandler = null;

  try {
    try {
      await waitForVideoData(exportVideo);
    } catch (error) {
      throw createSequentialExportFailure(`Не удалось подготовить отдельный видеопоток для ${outputFormatLabel}-экспорта.`, error);
    }

    for (let segmentIndex = 0; segmentIndex < sequence.length; segmentIndex += 1) {
      const segment = sequence[segmentIndex];
      if (mediaRecorder && mediaRecorder.state === 'recording' && segmentIndex > 0) {
        mediaRecorder.pause();
      }
      const startFrame = Math.ceil(sequenceOffset * fps - 1e-7);
      const endFrame = Math.min(frameCount, Math.ceil((sequenceOffset + segment.duration) * fps - 1e-7));
      if (endFrame <= startFrame) {
        sequenceOffset += segment.duration;
        continue;
      }

      const firstLocalTime = Math.max(0, startFrame / fps - sequenceOffset);
      const firstSourceTime = segment.sourceStart + firstLocalTime;
      const segmentStartMessage = `[microCapture][MP4][PLAYBACK][SEGMENT][BEGIN] output_frames=${startFrame}..${endFrame - 1}; source_start=${firstSourceTime.toFixed(3)}s; timeline_start=${segment.timelineStart.toFixed(3)}s; duration=${segment.duration.toFixed(3)}s`;
      console.info(segmentStartMessage);
      await invoke('log_export_diagnostic', { message: segmentStartMessage }).catch(() => {});
      try {
        exportVideo.pause();
        await waitForVideoSeek(firstSourceTime, exportVideo);
        if (mediaRecorderError) throw mediaRecorderError;
        if (mediaRecorder && mediaRecorder.state === 'inactive') {
          mediaRecorder.start(1000);
          console.info(`[microCapture][MP4][GPU-RECORDER][START] mime=${mediaRecorder.mimeType}; requested_bitrate=${mediaRecorderConfig.bitrate}; actual_bitrate=${mediaRecorder.videoBitsPerSecond || 'n/a'}; canvas_capture=manual_requestFrame; power_efficient_hint=${mediaRecorderConfig.powerEfficient}`);
        } else if (mediaRecorder && mediaRecorder.state === 'paused') {
          mediaRecorder.resume();
        }
      } catch (error) {
        throw createSequentialExportFailure('Не удалось перейти к началу фрагмента для последовательного экспорта.', error);
      }

      const queue = [];
      let producerDone = false;
      let producerPaused = false;
      let producerError = null;
      let lastQueuedIndex = startFrame - 1;
      let lastBlobPromise = null;
      let lastPresentedFrames = null;
      let lastCallbackAt = null;
      let lastMediaTime = null;
      let maxMediaTimeGapMs = 0;
      let wakeConsumer = null;
      let frameWatchdog = null;

      const notifyConsumer = () => {
        if (wakeConsumer) {
          const wake = wakeConsumer;
          wakeConsumer = null;
          wake();
        }
      };
      const waitForQueueChange = () => new Promise(resolve => { wakeConsumer = resolve; });
      const positionForFrame = globalFrameIndex => {
        const sequenceTime = globalFrameIndex / fps;
        const localTime = clamp(sequenceTime - sequenceOffset, 0, segment.duration);
        return {
          sourceTime: segment.sourceStart + localTime,
          timelineTime: segment.timelineStart + localTime,
        };
      };
      const enqueueFrame = (globalFrameIndex, existingBlobPromise = null) => {
        if (globalFrameIndex <= lastQueuedIndex) return;
        let blobPromise = existingBlobPromise;
        if (!blobPromise) {
          const sourcePosition = positionForFrame(globalFrameIndex);
          renderExportCanvasFrame(canvas, context, scratchCanvas, sourcePosition, annotationsSnapshot, exportVideo);
          // The MediaRecorder route captures the composed Canvas surface
          // directly. It deliberately does not create a JPEG/Blob per frame.
          blobPromise = captureTrack
            ? Promise.resolve(null)
            : frameBlobType === 'image/png'
              ? canvasToPngBlob(canvas)
              : canvasToJpegBlob(canvas, jpegQuality);
        }
        if (captureTrack) {
          if (mediaRecorderError) throw mediaRecorderError;
          if (!mediaRecorder || mediaRecorder.state !== 'recording') {
            throw new Error(`MediaRecorder не готов принимать кадры (state=${mediaRecorder?.state || 'missing'}).`);
          }
          captureTrack.requestFrame();
          recorderRequestedFrames += 1;
          playbackStats.recorderRequestedFrames = recorderRequestedFrames;
        }
        queue.push({ globalFrameIndex, blobPromise });
        playbackStats.maxQueueLength = Math.max(playbackStats.maxQueueLength, queue.length);
        if (existingBlobPromise) playbackStats.duplicatedOutputFrames += 1;
        else playbackStats.capturedFrames += 1;
        lastBlobPromise = blobPromise;
        lastQueuedIndex = globalFrameIndex;
      };
      const fillMissingFramesFromLast = targetExclusive => {
        while (lastQueuedIndex + 1 < targetExclusive && lastBlobPromise) {
          enqueueFrame(lastQueuedIndex + 1, lastBlobPromise);
        }
      };
      const finishProducer = () => {
        if (producerDone) return;
        fillMissingFramesFromLast(endFrame);
        producerDone = true;
        if (frameWatchdog) clearTimeout(frameWatchdog);
        frameWatchdog = null;
        activeFrameWatchdog = null;
        exportVideo.pause();
        notifyConsumer();
      };
      const failProducer = error => {
        if (producerDone) return;
        producerError = createSequentialExportFailure(`Последовательное декодирование видео прервалось; ${outputFormatLabel}-экспорт остановлен, чтобы не создавать файл с пропусками кадров.`, error);
        producerDone = true;
        if (frameWatchdog) clearTimeout(frameWatchdog);
        frameWatchdog = null;
        activeFrameWatchdog = null;
        exportVideo.pause();
        notifyConsumer();
      };
      recorderFailureHandler = failProducer;

      // The seeked frame is a reliable first sample; all following frames are
      // received sequentially from the decoder without seeking the file again.
      enqueueFrame(startFrame);
      if (endFrame === startFrame + 1) {
        finishProducer();
      }

      const scheduleNextFrame = () => {
        if (producerDone || producerPaused) return;
        if (frameWatchdog) clearTimeout(frameWatchdog);
        frameWatchdog = setTimeout(() => {
          failProducer(new Error('Видеодекодер не выдал следующий кадр за 5 секунд.'));
        }, 5000);
        activeFrameWatchdog = frameWatchdog;
        try {
          exportVideo.requestVideoFrameCallback((_now, metadata) => {
            if (frameWatchdog) clearTimeout(frameWatchdog);
            frameWatchdog = null;
            activeFrameWatchdog = null;
            if (producerDone) return;

            try {
              const callbackAt = performance.now();
              if (lastCallbackAt !== null) {
                playbackStats.maxCallbackGapMs = Math.max(playbackStats.maxCallbackGapMs, callbackAt - lastCallbackAt);
              }
              lastCallbackAt = callbackAt;
              playbackStats.callbacks += 1;
              const presentedFrames = Number(metadata?.presentedFrames);
              if (Number.isFinite(presentedFrames)) {
                if (lastPresentedFrames !== null && presentedFrames > lastPresentedFrames + 1) {
                  playbackStats.droppedPresentedFrames += presentedFrames - lastPresentedFrames - 1;
                }
                lastPresentedFrames = presentedFrames;
              }
              const mediaTime = Number.isFinite(metadata?.mediaTime)
                ? metadata.mediaTime
                : exportVideo.currentTime;
              if (Number.isFinite(mediaTime)) {
                if (lastMediaTime !== null) {
                  maxMediaTimeGapMs = Math.max(maxMediaTimeGapMs, (mediaTime - lastMediaTime) * 1000);
                  playbackStats.maxMediaTimeGapMs = Math.max(playbackStats.maxMediaTimeGapMs, maxMediaTimeGapMs);
                }
                lastMediaTime = mediaTime;
              }
              const elapsed = Math.max(0, mediaTime - segment.sourceStart);
              const outputFramePosition = (sequenceOffset + elapsed) * fps;
              // GIF uses a fixed output time grid. floor(+epsilon) selects the
              // first presented source frame at/after each 1/FPS target instead
              // of rounding early to an arbitrary in-between 60-FPS frame.
              const globalFrameIndex = frameIndexMode === 'floor'
                ? Math.floor(outputFramePosition + 1e-3)
                : Math.round(outputFramePosition);

              if (globalFrameIndex >= endFrame) {
                finishProducer();
                return;
              }

              if (globalFrameIndex > lastQueuedIndex) {
                fillMissingFramesFromLast(globalFrameIndex);
                enqueueFrame(globalFrameIndex);
              }

              if (lastQueuedIndex >= endFrame - 1) {
                finishProducer();
                return;
              }
              if (queue.length >= maxQueuedFrames) {
                producerPaused = true;
                playbackStats.pauseCount += 1;
                exportVideo.pause();
              } else {
                scheduleNextFrame();
              }
              notifyConsumer();
            } catch (error) {
              failProducer(error);
            }
          });
        } catch (error) {
          failProducer(error);
        }
      };

      const onEnded = () => finishProducer();
      activeEndedHandler = onEnded;
      exportVideo.addEventListener('ended', onEnded, { once: true });

      if (!producerDone) {
        try {
          scheduleNextFrame();
          await exportVideo.play();
        } catch (error) {
          failProducer(error);
        }
      }

      while (!producerDone || queue.length > 0) {
        if (queue.length > 0) {
          const item = queue.shift();
          const blob = await item.blobPromise;
          if (mediaRecorderError) throw mediaRecorderError;
          if (onFrame) await onFrame(canvas, outputIndex, frameCount, blob);
          outputIndex += 1;
          if (outputIndex % Math.max(1, Math.floor(fps / 2)) === 0 || outputIndex === frameCount) {
            progressLabel?.(Math.round((outputIndex / frameCount) * 100));
          }

          if (producerPaused && !producerDone && queue.length < maxQueuedFrames - 1) {
            producerPaused = false;
            try {
              scheduleNextFrame();
              await exportVideo.play();
            } catch (error) {
              failProducer(error);
            }
          }
          continue;
        }

        if (producerError) throw producerError;
        await waitForQueueChange();
      }

      exportVideo.removeEventListener('ended', onEnded);
      activeEndedHandler = null;
      if (frameWatchdog) clearTimeout(frameWatchdog);
      frameWatchdog = null;
      activeFrameWatchdog = null;
      if (producerError) throw producerError;
      const segmentQuality = exportVideo.getVideoPlaybackQuality?.();
      const segmentMessage = `[microCapture][MP4][PLAYBACK][SEGMENT][DONE] index=${sequenceOffset.toFixed(3)}s; duration=${segment.duration.toFixed(3)}s; captured=${playbackStats.capturedFrames}; output_duplicates=${playbackStats.duplicatedOutputFrames}; presented_gaps=${playbackStats.droppedPresentedFrames}; queue_max=${playbackStats.maxQueueLength}; backpressure_pauses=${playbackStats.pauseCount}; max_callback_gap=${playbackStats.maxCallbackGapMs.toFixed(1)}ms; max_media_gap=${maxMediaTimeGapMs.toFixed(1)}ms; dropped_video_frames=${segmentQuality?.droppedVideoFrames ?? 'n/a'}`;
      console.info(segmentMessage);
      await invoke('log_export_diagnostic', { message: segmentMessage }).catch(() => {});
      if (mediaRecorder && segmentIndex < sequence.length - 1 && mediaRecorder.state === 'recording') {
        mediaRecorder.pause();
      }
      recorderFailureHandler = null;
      sequenceOffset += segment.duration;
    }

    const quality = exportVideo.getVideoPlaybackQuality?.();
    const droppedFrames = Math.max(playbackStats.droppedPresentedFrames, Number(quality?.droppedVideoFrames) || 0);
    const allowedDroppedFrames = Math.max(2, Math.floor(outputIndex * 0.005));
    const playbackDoneMessage = `[microCapture][MP4][PLAYBACK][DONE] frames=${outputIndex}/${frameCount}; callbacks=${playbackStats.callbacks}; captured=${playbackStats.capturedFrames}; output_duplicates=${playbackStats.duplicatedOutputFrames}; presented_gaps=${playbackStats.droppedPresentedFrames}; dropped_video_frames=${quality?.droppedVideoFrames ?? 'n/a'}; queue_max=${playbackStats.maxQueueLength}; backpressure_pauses=${playbackStats.pauseCount}; max_callback_gap=${playbackStats.maxCallbackGapMs.toFixed(1)}ms; duration=${duration.toFixed(3)}s`;
    console.info(playbackDoneMessage);
    await invoke('log_export_diagnostic', { message: playbackDoneMessage }).catch(() => {});
    if (droppedFrames > allowedDroppedFrames) {
      throw new Error(`Во время последовательного декодирования ${outputFormatLabel} потеряно ${droppedFrames} видеокадров (допустимо ${allowedDroppedFrames}). Экспорт отменён, чтобы не создавать файл с пропусками кадров.`);
    }

    let recordedBlob = null;
    if (mediaRecorder) {
      if (mediaRecorderError) throw mediaRecorderError;
      if (recorderRequestedFrames !== outputIndex) {
        throw new Error(`MediaRecorder получил ${recorderRequestedFrames} запросов кадра при ${outputIndex} выходных кадрах.`);
      }
      // Let the final requestFrame cross the canvas-capture task boundary
      // before stopping the recorder, otherwise the last image could be lost.
      await new Promise(resolve => setTimeout(resolve, 100));
      if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
      await recorderStoppedPromise;
      if (mediaRecorderError) throw mediaRecorderError;
      recordedBlob = new Blob(mediaRecorderChunks, { type: mediaRecorder.mimeType || mediaRecorderConfig.mimeType });
      mediaRecorderChunks = [];
      if (recordedBlob.size < 1024) throw new Error('MediaRecorder завершился без корректного MP4-потока.');
      const recorderDoneMessage = `[microCapture][MP4][GPU-RECORDER][DONE] frames_requested=${recorderRequestedFrames}; blob_bytes=${recordedBlob.size}; mime=${recordedBlob.type || 'unknown'}; actual_video_bitrate=${mediaRecorder.videoBitsPerSecond || 'n/a'}; state=${mediaRecorder.state}; capability_power_efficient=${mediaRecorderConfig.powerEfficient}`;
      console.info(recorderDoneMessage);
      await invoke('log_export_diagnostic', { message: recorderDoneMessage }).catch(() => {});
    }
    return { frameCount: outputIndex, duration, playbackStats, recordedBlob, recorderMimeType: mediaRecorder?.mimeType || null };
  } finally {
    recorderFailureHandler = null;
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      try { mediaRecorder.stop(); } catch { /* Best effort shutdown after export failure. */ }
    }
    captureStream?.getTracks().forEach(track => track.stop());
    if (activeFrameWatchdog) clearTimeout(activeFrameWatchdog);
    if (activeEndedHandler) exportVideo.removeEventListener('ended', activeEndedHandler);
    exportVideo.pause();
    exportVideo.removeAttribute('src');
    exportVideo.load();
    exportVideo.remove();
    exportVideoCanvas = null;
    canvas.width = 1;
    canvas.height = 1;
    scratchCanvas.width = 1;
    scratchCanvas.height = 1;
  }
}

async function renderExportFrames({
  fps,
  width,
  height,
  onFrame,
  progressLabel,
  includeLastFrame = false,
  sequentialPlayback = false,
  jpegQuality = 0.88,
  mediaRecorderConfig = null,
  imageSmoothingEnabled = true,
  frameBlobType = 'image/jpeg',
  frameIndexMode = 'nearest',
  outputFormatLabel = 'MP4',
}) {
  await waitForVideoData();
  const sequence = getExportSequence();
  const duration = sequence.reduce((sum, segment) => sum + segment.duration, 0);
  if (!sequence.length || duration <= 0) throw new Error('На таймлайне нет фрагментов для экспорта.');
  // Do not cap the sequence duration or frame count here: long recordings are
  // processed incrementally and streamed to the native side in small chunks.
  const baseFrameCount = Math.max(1, Math.ceil(duration * fps));
  const frameCount = baseFrameCount + (includeLastFrame && duration > (1 / fps) ? 1 : 0);
  const annotationsSnapshot = annotations.map(item => ({
    ...item,
    start: Number(item.start) || 0,
    end: Number(item.end) || 0,
    x: Number(item.x) || 50,
    y: Number(item.y) || 50,
  })).filter(item => item.end > item.start && item.type);
  if (annotationsSnapshot.length) {
    const ranges = annotationsSnapshot.map(item => `${item.type}:${item.start.toFixed(3)}-${item.end.toFixed(3)}s`).join(', ');
    console.info(`[microRecord][ANNOTATION_EXPORT_SNAPSHOT] ${ranges}`);
  }

  if (sequentialPlayback) {
    return renderExportFramesSequentially({
      fps,
      width,
      height,
      onFrame,
      progressLabel,
      frameCount,
      duration,
      sequence,
      annotationsSnapshot,
      jpegQuality,
      mediaRecorderConfig,
      imageSmoothingEnabled,
      frameBlobType,
      frameIndexMode,
      outputFormatLabel,
    });
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Не удалось создать Canvas для MP4-экспорта.');
  context.imageSmoothingEnabled = Boolean(imageSmoothingEnabled);
  context.imageSmoothingQuality = imageSmoothingEnabled ? 'high' : 'low';
  const scratchCanvas = document.createElement('canvas');
  scratchCanvas.width = width;
  scratchCanvas.height = height;
  exportVideoCanvas = canvas;
  const playbackState = openPlaybackRestoreState();
  const framePreparationStats = {
    seekWaitMs: 0,
    seekMaxWaitMs: 0,
    seekRafCount: 0,
    canvasRenderMs: 0,
    canvasRenderMaxMs: 0,
  };
  video.pause();
  try {
    for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
      const sequenceTime = Math.min(frameIndex / fps, Math.max(0, duration - 0.001));
      const sourcePosition = getExportPosition(sequence, sequenceTime);
      const seekResult = await waitForVideoSeek(sourcePosition.sourceTime);
      framePreparationStats.seekWaitMs += seekResult.waitMs || 0;
      framePreparationStats.seekMaxWaitMs = Math.max(framePreparationStats.seekMaxWaitMs, seekResult.waitMs || 0);
      if (seekResult.method === 'seeked+raf' || seekResult.method === 'seeked+2raf') framePreparationStats.seekRafCount += 1;
      const renderStartedAt = performance.now();
      renderExportCanvasFrame(canvas, context, scratchCanvas, sourcePosition, annotationsSnapshot);
      const renderElapsedMs = performance.now() - renderStartedAt;
      framePreparationStats.canvasRenderMs += renderElapsedMs;
      framePreparationStats.canvasRenderMaxMs = Math.max(framePreparationStats.canvasRenderMaxMs, renderElapsedMs);
      await onFrame(canvas, frameIndex, frameCount, null);
      if (frameIndex % Math.max(1, Math.floor(fps / 2)) === 0 || frameIndex === frameCount - 1) {
        const percent = Math.round(((frameIndex + 1) / frameCount) * 100);
        progressLabel?.(percent);
      }
    }
    console.info(
      `[microCapture][MP4] renderer frame prep: seek wait ${(framePreparationStats.seekWaitMs / 1000).toFixed(2)}s (avg ${(framePreparationStats.seekWaitMs / Math.max(1, frameCount)).toFixed(2)}ms/frame, max ${framePreparationStats.seekMaxWaitMs.toFixed(2)}ms, RAF ${framePreparationStats.seekRafCount}/${frameCount}); Canvas render ${(framePreparationStats.canvasRenderMs / 1000).toFixed(2)}s (avg ${(framePreparationStats.canvasRenderMs / Math.max(1, frameCount)).toFixed(2)}ms/frame, max ${framePreparationStats.canvasRenderMaxMs.toFixed(2)}ms`
    );
    return { frameCount, duration, framePreparationStats };
  } finally {
    exportVideoCanvas = null;
    scratchCanvas.width = 1;
    scratchCanvas.height = 1;
    await restorePlaybackState(playbackState);
  }
}

function isAudioTimelineUnchanged() {
  if (!recordedAudioTracks.length) return true;
  if (audioClips.length !== recordedAudioTracks.length) return false;
  const tolerance = 0.025;
  for (const track of recordedAudioTracks) {
    const settings = getAudioTrackSettings(track.source);
    if (settings.muted || Math.abs((Number(settings.volume) || 0) - 1) > 0.001) return false;
    const clip = audioClips.find(item => item.source === track.source);
    if (!clip) return false;
    const offsetSeconds = (Number(track.offsetMs) || 0) / 1000;
    const sourceStart = Math.max(0, offsetSeconds);
    const timelineStart = Math.max(0, -offsetSeconds);
    const sourceDuration = Math.max(0, Number(track.durationSeconds) || 0);
    const expectedDuration = Math.max(0, Math.min(
      sourceDuration - sourceStart,
      recordingDuration - timelineStart,
    ));
    if (Math.abs(clip.start - timelineStart) > tolerance
      || Math.abs(clip.sourceStart - sourceStart) > tolerance
      || Math.abs(clip.end - (timelineStart + expectedDuration)) > tolerance
      || Math.abs(clip.sourceEnd - (sourceStart + expectedDuration)) > tolerance) return false;
  }
  return true;
}

function canPassthroughOriginalRecording() {
  // Passthrough is safe only while the project is still the original recording:
  // one clip, unchanged source/timeline boundaries, and no rendered annotations.
  // Export FPS/quality are intentionally ignored in this mode: the source MP4
  // is copied byte-for-byte, preserving its native encoding and frame rate.
  if (!loadedRecordingPath || !recordingDuration || annotations.length > 0) return false;
  if (!isAudioTimelineUnchanged()) return false;
  if (videoSegments.length !== 1) return false;

  const segment = videoSegments[0];
  const epsilon = Math.max(0.05, 1 / 30);
  const timelineStart = Number(segment.start) || 0;
  const timelineEnd = Number(segment.end) || 0;
  const sourceStart = Number(segment.sourceStart ?? segment.start) || 0;
  const sourceEnd = Number(segment.sourceEnd ?? segment.end) || 0;

  return Math.abs(timelineStart) <= epsilon
    && Math.abs(sourceStart) <= epsilon
    && Math.abs(timelineEnd - recordingDuration) <= epsilon
    && Math.abs(sourceEnd - recordingDuration) <= epsilon;
}

async function optimizeExportWithFfmpeg(
  outputPath,
  qualityPresetId,
  routeLabel = 'edited_export',
  { audioMix: suppliedAudioMix, preserveVideo = false, targetFps = null } = {},
) {
  const crfByPreset = { low: 22, medium: 18, high: 10 };
  const crf = crfByPreset[qualityPresetId];
  if (!Number.isInteger(crf)) return null;

  const audioMix = suppliedAudioMix === undefined
    ? (recordedAudioTracks.length ? buildAudioMixForExport() : null)
    : suppliedAudioMix;
  const startedAt = performance.now();
  setExportProgress('mp4', 98, preserveVideo ? 'FFmpeg · добавление аудио без перекодирования видео…' : `FFmpeg H.264 · CRF ${crf}…`);
  const startMessage = `[microCapture][MP4][FFMPEG][REQUEST] route=${routeLabel}; quality=${qualityPresetId}; video_mode=${preserveVideo ? 'copy' : 'libx264_crf'}; preserve_video=${preserveVideo}; target_fps=${targetFps ?? 'source'}; encoder=${preserveVideo ? 'copy' : 'libx264'}; crf=${crf}; preset=slow; profile=high; pix_fmt=yuv420p`;
  console.info(startMessage);
  await invoke('log_export_diagnostic', { message: startMessage }).catch(() => {});

  try {
    const result = await invoke('optimize_mp4_h264_ffmpeg', {
      outputPath,
      qualityPreset: qualityPresetId,
      audioMix,
      preserveVideo,
      targetFps,
    });
    if (recordedAudioTracks.length && result?.audioMixed !== true) {
      const reason = result?.detail || result?.reason || 'FFmpeg не подтвердил добавление аудиодорожек';
      throw new Error(`Не удалось добавить звук в MP4: ${reason}`);
    }
    const elapsed = ((performance.now() - startedAt) / 1000).toFixed(2);
    const statusMessage = result?.optimized
      ? `[microCapture][MP4][FFMPEG][RESULT] optimized=true; quality=${qualityPresetId}; video_mode=${preserveVideo ? 'copy' : 'libx264_crf'}; encoder=${result.encoder}; crf=${result.crf}; preset=${result.preset}; audio_mixed=${result.audioMixed === true}; audio_segments=${result.audioSegments ?? 'n/a'}; input_bytes=${result.inputBytes}; output_bytes=${result.outputBytes}; saved_percent=${Number(result.savedPercent || 0).toFixed(1)}; elapsed=${elapsed}s`
      : `[microCapture][MP4][FFMPEG][SKIP] optimized=false; quality=${qualityPresetId}; video_mode=${preserveVideo ? 'copy' : 'libx264_crf'}; reason=${result?.reason || 'unknown'}; kept_input=true; input_bytes=${result?.inputBytes ?? 'n/a'}; elapsed=${elapsed}s`;
    console.info(statusMessage, result);
    await invoke('log_export_diagnostic', { message: statusMessage }).catch(() => {});
    return result || null;
  } catch (error) {
    const message = `[microCapture][MP4][FFMPEG][FAILED] quality=${qualityPresetId}; video_mode=${preserveVideo ? 'copy' : 'libx264_crf'}; ${error?.message || error}; kept_input=true`;
    console.warn(message, error);
    await invoke('log_export_diagnostic', { message }).catch(() => {});
    if (recordedAudioTracks.length) throw error;
    return null;
  }
}

// Audio finalization is deliberately outside the video-render fallback policy.
// If the CRF pass cannot mux edited WAV clips, retry FFmpeg once with -c:v copy
// against the already-rendered MP4. A mux failure must never render the video again.
async function finalizeMp4Export(outputPath, qualityPresetId, routeLabel = 'edited_export', { targetFps = null } = {}) {
  let audioMix = null;
  try {
    audioMix = recordedAudioTracks.length ? buildAudioMixForExport() : null;
  } catch (error) {
    const finalizationError = new Error(`Не удалось подготовить аудиомикс: ${error?.message || error}`);
    finalizationError.code = 'AUDIO_FINALIZE_FAILED';
    finalizationError.cause = error;
    throw finalizationError;
  }

  try {
    return await optimizeExportWithFfmpeg(outputPath, qualityPresetId, routeLabel, { audioMix, targetFps });
  } catch (primaryError) {
    if (!audioMix) throw primaryError;

    const retryMessage = `[microCapture][MP4][AUDIO][REMUX_ONLY][RETRY] route=${routeLabel}; reason=${primaryError?.message || primaryError}; video_reencode=false; video_stream=copy`;
    console.warn(retryMessage, primaryError);
    await invoke('log_export_diagnostic', { message: retryMessage }).catch(() => {});

    try {
      const result = await optimizeExportWithFfmpeg(
        outputPath,
        qualityPresetId,
        `${routeLabel}_audio_remux_only`,
        { audioMix, preserveVideo: true, targetFps },
      );
      if (result?.audioMixed !== true) {
        throw new Error(result?.detail || result?.reason || 'FFmpeg не подтвердил аудиомикс при копировании видеопотока');
      }
      const successMessage = `[microCapture][MP4][AUDIO][REMUX_ONLY][DONE] route=${routeLabel}; audio_segments=${result.audioSegments ?? 'n/a'}; video_reencode=false; encoder=${result.encoder || 'copy'}; output=${outputPath}`;
      console.info(successMessage);
      await invoke('log_export_diagnostic', { message: successMessage }).catch(() => {});
      return result;
    } catch (remuxError) {
      const finalizationError = new Error(
        `Не удалось добавить звук в MP4. Видеоряд уже подготовлен; повторный рендер видео отменён. Основная попытка: ${primaryError?.message || primaryError}. Повторное добавление аудио без перекодирования видео: ${remuxError?.message || remuxError}`,
      );
      finalizationError.code = 'AUDIO_FINALIZE_FAILED';
      finalizationError.cause = remuxError;
      const failureMessage = `[microCapture][MP4][AUDIO][FINALIZE][FAILED] route=${routeLabel}; primary=${primaryError?.message || primaryError}; remux_only=${remuxError?.message || remuxError}; video_rerender=false`;
      console.error(failureMessage, finalizationError);
      await invoke('log_export_diagnostic', { message: failureMessage }).catch(() => {});
      throw finalizationError;
    }
  }
}

async function exportEditedMp4() {
  if (exportInProgress || !isDesktop || !recordingDuration || !videoSegments.length) return;
  const qualityPresetId = MP4_QUALITY_PRESETS[selectedMp4Quality] ? selectedMp4Quality : 'medium';
  const qualityPreset = MP4_QUALITY_PRESETS[qualityPresetId];
  let exportFps = Math.min(60, loadedRecordingFrameRate);
  setMp4QualityMenuOpen(false);
  const originalName = String($('#record-file-name')?.textContent || 'Запись').replace(/\.mp4$/i, '');
  let outputPath;
  try {
    outputPath = await invoke('pick_save_path', {
      title: 'Сохранить видео',
      defaultPath: `${originalName}_edited.mp4`,
      filters: [{ name: 'Видео MP4', extensions: ['mp4'] }],
    });
  } catch (error) {
    toast(`Не удалось открыть диалог сохранения: ${error}`);
    return;
  }
  if (!outputPath) return;

  exportInProgress = true;
  setExportProgress('mp4', 0);
  let sessionId = null;
  try {
    const untouchedOriginal = canPassthroughOriginalRecording();
    const width = video.videoWidth & ~1;
    const height = video.videoHeight & ~1;
    if (width < 2 || height < 2) throw new Error('Размер исходного видео не определён.');

    // FFmpeg x264 is the final quality/size stage for every selected preset.
    // High uses a 25 Mbps base WebCodecs intermediate (capped at 40 Mbps after
    // resolution/FPS scaling) and CRF10 to preserve fine UI text and thin lines.
    // Low/Medium keep the 20 Mbps base intermediate and their existing CRFs.
    const ffmpegProbe = await invoke('check_ffmpeg_h264_support').catch(() => ({ available: false, reason: 'preflight_failed' }));
    const ffmpegH264Available = ffmpegProbe?.available === true;
    const probeMessage = `[microCapture][MP4][FFMPEG][PREFLIGHT] available=${ffmpegH264Available}; reason=${ffmpegProbe?.reason || 'unknown'}; profiles=low:crf22,medium:crf18,high:crf10; intermediate=${ffmpegH264Available ? 'high-bitrate; high_base=25Mbps' : 'quality-preset-bitrate'}`;
    console.info(probeMessage);
    await invoke('log_export_diagnostic', { message: probeMessage }).catch(() => {});

    const exportBitratePreset = ffmpegH264Available
      ? { ...qualityPreset, bitrate: qualityPresetId === 'high' ? 25_000_000 : 20_000_000 }
      : qualityPreset;
    const preserveSourceFps = untouchedOriginal && qualityPresetId === 'high' && !ffmpegH264Available;
    const fpsDecision = preserveSourceFps
      ? { fps: Math.min(60, loadedRecordingFrameRate), reason: 'ffmpeg_unavailable_source_passthrough' }
      : await resolveAutomaticMp4ExportFps(
          width,
          height,
          qualityPreset,
          qualityPresetId,
          ffmpegH264Available,
        );
    exportFps = fpsDecision.fps;
    const fpsDecisionMessage = `[microCapture][MP4][FPS][AUTO] source=${loadedRecordingFrameRate}; output=${exportFps}; max=60; fallback=30; reason=${fpsDecision.reason}`;
    console.info(fpsDecisionMessage);
    await invoke('log_export_diagnostic', { message: fpsDecisionMessage }).catch(() => {});

    // High quality keeps the source stream if FFmpeg is unavailable. When
    // available, the original file goes directly to x264 CRF10 (no WebCodecs
    // generation in between), and is replaced only if the result is smaller.
    if (untouchedOriginal && qualityPresetId === 'high' && !ffmpegH264Available) {
      const passthroughStartedAt = performance.now();
      const buildMessage = '[microThings][BUILD] mp4_pipeline=2026-11-04-r21; ffmpeg_distribution=bundled-resource; export_policy=ffmpeg_x264_crf_all_presets; high_original_fallback=passthrough';
      const routeMessage = `[microCapture][MP4][ROUTE] PASSTHROUGH_ORIGINAL: reason=ffmpeg_unavailable_high_quality; annotations=0; segments=1; source_fps=${loadedRecordingFrameRate}; selected_quality=${qualityPresetId}; original_stream=preserved; reencode=false`;
      console.info(buildMessage);
      console.info(routeMessage);
      await invoke('log_export_diagnostic', { message: buildMessage }).catch(() => {});
      await invoke('log_export_diagnostic', { message: routeMessage }).catch(() => {});
      setExportProgress('mp4', null, 'Копирование оригинала…');
      await invoke('copy_original_recording', { sourcePath: loadedRecordingPath, outputPath });
      const elapsedSeconds = (performance.now() - passthroughStartedAt) / 1000;
      const completeMessage = `[microCapture][MP4][PASSTHROUGH][DONE] output=${outputPath}; elapsed=${elapsedSeconds.toFixed(2)}s; source_fps=${loadedRecordingFrameRate}; reencode=false; reason=ffmpeg_unavailable`;
      console.info(completeMessage);
      await invoke('log_export_diagnostic', { message: completeMessage }).catch(() => {});
      toast(`FFmpeg не найден — оригинал сохранён без перекодирования: ${outputPath.split(/[\\/]/).pop()}`);
      return;
    }

    // High, unedited source can be fed directly to FFmpeg, avoiding a lossy
    // WebCodecs intermediate while retaining the x264 CRF10 policy.
    if (untouchedOriginal && qualityPresetId === 'high' && ffmpegH264Available) {
      const copyStartedAt = performance.now();
      const buildMessage = '[microThings][BUILD] mp4_pipeline=2026-11-04-r21; ffmpeg_distribution=bundled-resource; export_policy=ffmpeg_x264_crf_all_presets; high_original_direct_x264=true';
      const routeMessage = `[microCapture][MP4][ROUTE] ORIGINAL_TO_FFMPEG: reason=high_quality_x264_crf10; source_fps=${loadedRecordingFrameRate}; selected_quality=high; encoder=libx264; crf=10; reencode=true`;
      console.info(buildMessage);
      console.info(routeMessage);
      await invoke('log_export_diagnostic', { message: buildMessage }).catch(() => {});
      await invoke('log_export_diagnostic', { message: routeMessage }).catch(() => {});
      setExportProgress('mp4', null, 'Подготовка оригинала для H.264…');
      await invoke('copy_original_recording', { sourcePath: loadedRecordingPath, outputPath });
      const ffmpegResult = await finalizeMp4Export(outputPath, qualityPresetId, 'original_direct', { targetFps: exportFps });
      if (ffmpegResult?.audioMixed) {
        toast(`MP4 со звуком сохранён · ${ffmpegResult.outputMegabytes.toFixed(1)} МБ`);
      } else if (ffmpegResult?.optimized) {
        toast(`H.264 High · ${ffmpegResult.outputMegabytes.toFixed(1)} МБ (−${ffmpegResult.savedPercent.toFixed(1)}%)`);
      } else {
        toast(`FFmpeg не уменьшил файл — сохранён оригинал: ${outputPath.split(/[\\/]/).pop()}`);
      }
      const elapsed = ((performance.now() - copyStartedAt) / 1000).toFixed(2);
      const doneMessage = `[microCapture][MP4][ORIGINAL_FFMPEG][DONE] optimized=${Boolean(ffmpegResult?.optimized)}; elapsed=${elapsed}s; quality=high; crf=10`;
      console.info(doneMessage);
      await invoke('log_export_diagnostic', { message: doneMessage }).catch(() => {});
      return;
    }

    if (untouchedOriginal) {
      const compactMessage = `[microCapture][MP4][ROUTE] COMPACT_REENCODE_ORIGINAL: reason=${qualityPresetId}_quality_policy; annotations=0; source_fps=${loadedRecordingFrameRate}; output_fps=${exportFps}; quality=${qualityPresetId}; ffmpeg_final_pass=${ffmpegH264Available}; passthrough=false`;
      console.info(compactMessage);
      await invoke('log_export_diagnostic', { message: compactMessage }).catch(() => {});
    }

    const exportBitrate = getMp4ExportBitrate(exportBitratePreset, exportFps, width, height);
    const sequence = getExportSequence();
    const duration = sequence.reduce((sum, segment) => sum + segment.duration, 0);
    const frameCount = Math.max(1, Math.ceil(duration * exportFps - 1e-9));
    const annotationsSnapshot = annotations.map(item => ({
      ...item,
      start: Number(item.start) || 0,
      end: Number(item.end) || 0,
      x: Number(item.x) || 50,
      y: Number(item.y) || 50,
    })).filter(item => item.end > item.start && item.type);

    const selectedCompositor = annotationsSnapshot.length > 0 ? 'canvas2d_annotations' : (untouchedOriginal ? 'canvas2d_compact_video' : 'webgpu_video');
    const buildMessage = `[microThings][BUILD] mp4_pipeline=2026-11-04-r21; ffmpeg_distribution=bundled-resource; export_policy=automatic_60_if_encoder_supports_else_30; crf=low22_medium18_high10; source_fps=${loadedRecordingFrameRate}; frame_source=mediabunny_webcodecs_video_sample_sink; compositor=${selectedCompositor}; encoder=webcodecs_avc; fps=${exportFps}; hardware_acceleration=requested-prefer-hardware; export_mode=${untouchedOriginal ? 'compact_reencode_original' : 'edited_render'}`;
    console.info(buildMessage);
    await invoke('log_export_diagnostic', { message: buildMessage }).catch(() => {});
    const expectedDuplicateFrames = Math.max(0, frameCount - Math.ceil(duration * loadedRecordingFrameRate - 1e-7));
    const routeMessage = `[microCapture][MP4][ROUTE] PRIMARY=Mediabunny VideoSampleSink + CanvasSource + WebCodecs AVC + fragmented append-only MP4 muxer; quality_policy=ffmpeg_x264_crf_all_presets; ffmpeg_crf=low22_medium18_high10_if_available; export_mode=${untouchedOriginal ? 'compact_reencode_original' : 'edited_render'}; annotations=${annotationsSnapshot.length}; segments=${sequence.length}; source_fps=${loadedRecordingFrameRate}; fps_policy=automatic; output_fps=${exportFps}; expected_duplicate_frames=${expectedDuplicateFrames}; frames=${frameCount}; bitrate=${exportBitrate}; bitrate_mode=resolution_fps_scaled_vbr; ffmpeg_h264_available=${ffmpegH264Available}`;
    console.info(routeMessage);
    await invoke('log_export_diagnostic', { message: routeMessage }).catch(() => {});

    sessionId = await invoke('create_export_session');
    setExportProgress('mp4', 0, 'WebCodecs: декодирование и композиция…');

    try {
      const startedAt = performance.now();
      const result = await renderExportFramesWebCodecs({
        fps: exportFps,
        width,
        height,
        duration,
        sequence,
        frameCount,
        annotationsSnapshot,
        bitrate: exportBitrate,
        sessionId,
        outputPath,
        // Compact re-encoding of an untouched source uses the verified Canvas2D
        // presentation path. This avoids relying on the unverified WebGPU canvas
        // capture route for a user-facing export that has no overlay to composite.
        forceCanvas2D: untouchedOriginal,
        progressLabel: percent => setExportProgress('mp4', percent, 'WebCodecs H.264…'),
      });
      const completeMessage = `[microCapture][MP4][WEBCODECS][SAVED] output=${outputPath}; frames=${result.frameCount}; source_fps=${loadedRecordingFrameRate}; fps=${exportFps}; bytes=${result.bytes}; elapsed=${((performance.now() - startedAt) / 1000).toFixed(2)}s`;
      console.info(completeMessage);
      await invoke('log_export_diagnostic', { message: completeMessage }).catch(() => {});
      sessionId = null;
      const ffmpegResult = await finalizeMp4Export(outputPath, qualityPresetId, 'webcodecs', { targetFps: exportFps });
      if (ffmpegResult?.audioMixed) {
        toast(`MP4 со звуком сохранён · ${ffmpegResult.outputMegabytes.toFixed(1)} МБ`);
      } else if (ffmpegResult?.optimized) {
        toast(`MP4 H.264 оптимизирован: ${ffmpegResult.outputMegabytes.toFixed(1)} МБ (−${ffmpegResult.savedPercent.toFixed(1)}%)`);
      } else {
        toast(`MP4 сохранён через WebCodecs H.264: ${outputPath.split(/[\\/]/).pop()}`);
      }
      return;
    } catch (webCodecsError) {
      if (webCodecsError?.code === 'AUDIO_FINALIZE_FAILED') throw webCodecsError;
      let terminalWebCodecsError = webCodecsError;
      if (webCodecsError?.code === 'WEBGPU_COMPOSITOR_FAILED') {
        const retryMessage = `[microCapture][MP4][GPU][ANNOTATION_COMPAT] WebGPU render failed (${webCodecsError?.message || webCodecsError}); retrying Canvas2D compositor with the same WebCodecs encoder.`;
        console.warn(retryMessage, webCodecsError);
        await invoke('log_export_diagnostic', { message: retryMessage }).catch(() => {});
        if (sessionId) {
          try { await invoke('discard_export_session', { sessionId }); } catch { /* Best-effort cleanup before retry. */ }
        }
        sessionId = await invoke('create_export_session');
        try {
          const retryStartedAt = performance.now();
          const retryResult = await renderExportFramesWebCodecs({
            fps: exportFps,
            width,
            height,
            duration,
            sequence,
            frameCount,
            annotationsSnapshot,
            bitrate: exportBitrate,
            sessionId,
            outputPath,
            forceCanvas2D: true,
            progressLabel: percent => setExportProgress('mp4', percent, 'WebCodecs H.264 · совместимая композиция…'),
          });
          const retrySavedMessage = `[microCapture][MP4][WEBCODECS][CANVAS2D_RETRY][SAVED] output=${outputPath}; frames=${retryResult.frameCount}; fps=${exportFps}; bytes=${retryResult.bytes}; elapsed=${((performance.now() - retryStartedAt) / 1000).toFixed(2)}s`;
          console.info(retrySavedMessage);
          await invoke('log_export_diagnostic', { message: retrySavedMessage }).catch(() => {});
          sessionId = null;
          const ffmpegResult = await finalizeMp4Export(outputPath, qualityPresetId, 'canvas2d_retry', { targetFps: exportFps });
          if (ffmpegResult?.audioMixed) {
            toast(`MP4 со звуком сохранён · ${ffmpegResult.outputMegabytes.toFixed(1)} МБ`);
          } else if (ffmpegResult?.optimized) {
            toast(`MP4 H.264 оптимизирован: ${ffmpegResult.outputMegabytes.toFixed(1)} МБ (−${ffmpegResult.savedPercent.toFixed(1)}%)`);
          } else {
            toast(`MP4 сохранён через WebCodecs: ${outputPath.split(/[\\/]/).pop()}`);
          }
          return;
        } catch (canvasRetryError) {
          if (canvasRetryError?.code === 'AUDIO_FINALIZE_FAILED') throw canvasRetryError;
          terminalWebCodecsError = canvasRetryError;
          const retryFailedMessage = `[microCapture][MP4][WEBCODECS][CANVAS2D_RETRY][FAILED] ${canvasRetryError?.message || canvasRetryError}; switching to the existing recorder fallback.`;
          console.warn(retryFailedMessage, canvasRetryError);
          await invoke('log_export_diagnostic', { message: retryFailedMessage }).catch(() => {});
          if (sessionId) {
            try { await invoke('discard_export_session', { sessionId }); } catch { /* Best-effort cleanup before recorder fallback. */ }
          }
          sessionId = await invoke('create_export_session');
        }
      }

      const fallbackMessage = `[microCapture][MP4][WEBCODECS][FALLBACK] Причина=${terminalWebCodecsError?.message || terminalWebCodecsError}; переключаюсь на проверенный Chromium/Media Foundation маршрут.`;
      console.warn(fallbackMessage, terminalWebCodecsError);
      await invoke('log_export_diagnostic', { message: fallbackMessage }).catch(() => {});
      if (sessionId) {
        try { await invoke('discard_export_session', { sessionId }); } catch { /* Best-effort cleanup before fallback. */ }
      }
      sessionId = await invoke('create_export_session');
    }

    // Compatibility fallback retained until WebCodecs is verified across the
    // user's Chromium runtime and GPU drivers. It is isolated in a fresh session.
    const recorderProbe = await probeHardwareMp4Recorder(width, height, exportFps, exportBitrate);
    const recorderProbeMessage = `[microCapture][MP4][GPU-RECORDER][CAPABILITY] use=${recorderProbe.use}; mime=${recorderProbe.mimeType || 'n/a'}; smooth=${recorderProbe.smooth ?? 'n/a'}; powerEfficient=${recorderProbe.powerEfficient ?? 'n/a'}; reason=${recorderProbe.reason || 'supported'}`;
    console.info(recorderProbeMessage);
    await invoke('log_export_diagnostic', { message: recorderProbeMessage }).catch(() => {});

    if (recorderProbe.use) {
      try {
        const gpuRoute = 'Chromium Canvas captureStream + MediaRecorder MP4/H.264 fallback';
        await invoke('log_export_diagnostic', {
          message: `[microCapture][MP4][ROUTE] FALLBACK=${gpuRoute}; annotations=${annotationsSnapshot.length}; segments=${sequence.length}; fps=${exportFps}`,
        }).catch(() => {});
        setExportProgress('mp4', 0, 'Резервное кодирование…');
        const gpuResult = await renderExportFrames({
          fps: exportFps,
          width,
          height,
          onFrame: async () => {},
          progressLabel: percent => setExportProgress('mp4', percent, 'Резервное кодирование…'),
          sequentialPlayback: true,
          jpegQuality: qualityPreset.jpegQuality,
          mediaRecorderConfig: recorderProbe,
        });
        if (!gpuResult.recordedBlob || gpuResult.frameCount <= 0) {
          throw new Error('Резервный MediaRecorder не вернул готовый MP4.');
        }
        await uploadMediaRecorderMp4(
          sessionId,
          gpuResult.recordedBlob,
          outputPath,
          gpuResult.frameCount,
          exportFps,
          gpuResult.duration,
        );
        sessionId = null;
        const ffmpegResult = await finalizeMp4Export(outputPath, qualityPresetId, 'mediarecorder_fallback', { targetFps: exportFps });
        if (ffmpegResult?.audioMixed) {
          toast(`MP4 со звуком сохранён · ${ffmpegResult.outputMegabytes.toFixed(1)} МБ`);
        } else if (ffmpegResult?.optimized) {
          toast(`MP4 H.264 оптимизирован: ${ffmpegResult.outputMegabytes.toFixed(1)} МБ (−${ffmpegResult.savedPercent.toFixed(1)}%)`);
        } else {
          toast(`MP4 сохранён через MediaRecorder: ${outputPath.split(/[\\/]/).pop()}`);
        }
        return;
      } catch (recorderError) {
        if (recorderError?.code === 'AUDIO_FINALIZE_FAILED') throw recorderError;
        const recorderFallbackMessage = `[microCapture][MP4][GPU-RECORDER][FALLBACK] Причина=${recorderError?.message || recorderError}; переключаюсь на CPU Sink Writer.`;
        console.warn(recorderFallbackMessage, recorderError);
        await invoke('log_export_diagnostic', { message: recorderFallbackMessage }).catch(() => {});
        if (sessionId) {
          try { await invoke('discard_export_session', { sessionId }); } catch { /* Best-effort cleanup. */ }
        }
        sessionId = await invoke('create_export_session');
      }
    }

    const pixelCount = width * height;
    const batchSize = pixelCount >= 3840 * 2160 ? 2 : pixelCount >= 1920 * 1080 ? 4 : 8;
    let batch = [];
    let batchStart = 0;
    let encodedFrameCount = 0;
    const writeFrameBatch = async (canvas, frameIndex, currentFrameCount, frameBlob = null) => {
      if (batch.length === 0) batchStart = frameIndex;
      const encodedFrame = frameBlob
        ? await blobToBase64(frameBlob)
        : await canvasToJpegBase64(canvas, qualityPreset.jpegQuality);
      encodedFrameCount += 1;
      batch.push(encodedFrame);
      if (batch.length >= batchSize || frameIndex === currentFrameCount - 1) {
        await invoke('write_export_frame_batch', { sessionId, startIndex: batchStart, frames: batch });
        batch = [];
      }
    };
    setExportProgress('mp4', 0, 'Резервная композиция…');
    const fallbackResult = await renderExportFrames({
      fps: exportFps,
      width,
      height,
      onFrame: writeFrameBatch,
      progressLabel: percent => setExportProgress('mp4', percent, 'Резервная композиция…'),
      sequentialPlayback: true,
      jpegQuality: qualityPreset.jpegQuality,
    });
    if (encodedFrameCount !== fallbackResult.frameCount || batch.length !== 0) {
      throw new Error(`Резервная подготовка завершилась неполным набором кадров: ${encodedFrameCount}/${fallbackResult.frameCount}.`);
    }
    setExportProgress('mp4', null, 'Завершение MP4…');
    await invoke('finish_mp4_export', {
      sessionId,
      outputPath,
      width,
      height,
      fps: exportFps,
      frameCount: fallbackResult.frameCount,
      qualityPreset: qualityPresetId,
    });
    sessionId = null;
    const ffmpegResult = await finalizeMp4Export(outputPath, qualityPresetId, 'native_fallback', { targetFps: exportFps });
    if (ffmpegResult?.audioMixed) {
      toast(`MP4 со звуком сохранён · ${ffmpegResult.outputMegabytes.toFixed(1)} МБ`);
    } else if (ffmpegResult?.optimized) {
      toast(`MP4 H.264 оптимизирован: ${ffmpegResult.outputMegabytes.toFixed(1)} МБ (−${ffmpegResult.savedPercent.toFixed(1)}%)`);
    } else {
      toast(`MP4 сохранён: ${outputPath.split(/[\\/]/).pop()}`);
    }
  } catch (error) {
    console.error('Ошибка экспорта MP4:', error);
    toast(`Не удалось экспортировать MP4: ${error?.message || error}`);
  } finally {
    if (sessionId) {
      try { await invoke('discard_export_session', { sessionId }); } catch { /* Best-effort cleanup. */ }
    }
    exportInProgress = false;
    setExportProgress(null);
  }
}

async function copyEditedGif() {
  if (exportInProgress || !isDesktop || !recordingDuration || !videoSegments.length) return;
  exportInProgress = true;
  const overallStartedAt = performance.now();
  setExportProgress('gif', 0, 'Подготовка GIF…');
  let sessionId = null;
  let width = 0;
  let height = 0;
  let pendingFrames = [];
  let pendingStartIndex = 0;
  let pendingPayloadBytes = 0;
  const maxGifIpcBatchBytes = 8 * 1024 * 1024;
  const maxGifIpcBatchFrames = 8;

  const flushGifFrames = async () => {
    if (!pendingFrames.length) return;
    await invoke('write_gif_export_frame_batch', {
      sessionId,
      startIndex: pendingStartIndex,
      width,
      height,
      frames: pendingFrames,
    });
    pendingFrames = [];
    pendingPayloadBytes = 0;
  };

  try {
    const sourceWidth = Math.trunc(video.videoWidth);
    const sourceHeight = Math.trunc(video.videoHeight);
    if (sourceWidth < 2 || sourceHeight < 2 || sourceWidth > 65535 || sourceHeight > 65535) {
      throw new Error(`Исходное разрешение ${sourceWidth}×${sourceHeight} не поддерживается форматом GIF.`);
    }
    width = sourceWidth;
    height = sourceHeight;

    const sequenceDuration = getExportSequence().reduce((sum, segment) => sum + segment.duration, 0);
    const expectedGifFrames = Math.max(1, Math.ceil(sequenceDuration * GIF_FPS));
    if (expectedGifFrames > 100_000) {
      throw new Error(`GIF слишком длинный: ${expectedGifFrames} кадров. Максимум — 100 000 кадров.`);
    }

    setExportProgress('gif', 2, 'Проверка FFmpeg…');
    const ffmpegProbe = await invoke('check_ffmpeg_gif_support');
    if (ffmpegProbe?.available !== true) {
      throw new Error(ffmpegProbe?.reason === 'ffmpeg_not_found'
        ? 'FFmpeg не найден. Проверь установку приложения и наличие встроенного FFmpeg.'
        : `Текущая сборка FFmpeg не поддерживает palettegen/paletteuse (${ffmpegProbe?.reason || 'неизвестная причина'}).`);
    }

    sessionId = await invoke('create_export_session');
    const renderStartedAt = performance.now();
    const gifResult = await renderExportFrames({
      fps: GIF_FPS,
      width,
      height,
      // Keep GIF on the last proven-good seek-per-frame renderer. The r37
      // requestVideoFrameCallback experiment could miss presented callbacks
      // under Canvas/PNG backpressure and abort otherwise valid GIF exports.
      onFrame: async (canvas, frameIndex) => {
        const encodedFrame = await canvasToPngBase64(canvas);
        if (pendingFrames.length && (pendingFrames.length >= maxGifIpcBatchFrames
          || pendingPayloadBytes + encodedFrame.length > maxGifIpcBatchBytes)) {
          await flushGifFrames();
        }
        if (!pendingFrames.length) pendingStartIndex = frameIndex;
        pendingFrames.push(encodedFrame);
        pendingPayloadBytes += encodedFrame.length;
        if (pendingFrames.length >= maxGifIpcBatchFrames || pendingPayloadBytes >= maxGifIpcBatchBytes) await flushGifFrames();
      },
      progressLabel: percent => setExportProgress('gif', Math.round(percent * 0.72), 'Подготовка кадров'),
    });
    await flushGifFrames();
    const renderElapsedMs = Math.round(performance.now() - renderStartedAt);
    if (gifResult.frameCount !== expectedGifFrames) {
      throw new Error(`Подготовка GIF создала ${gifResult.frameCount} кадров вместо ${expectedGifFrames}. GIF не будет собран с неправильной длительностью.`);
    }

    setExportProgress('gif', 76, 'GIF-кодирование…');
    const encodeStartedAt = performance.now();
    const preparationStats = gifResult.framePreparationStats || {};
    const preparationMessage = [
      '[microCapture][GIF][FRAME-PREPARATION]',
      'mode=seek_per_frame',
      `seek_wait_ms=${Math.round(preparationStats.seekWaitMs || 0)}`,
      `seek_max_wait_ms=${Number(preparationStats.seekMaxWaitMs || 0).toFixed(1)}`,
      `canvas_render_ms=${Math.round(preparationStats.canvasRenderMs || 0)}`,
      `canvas_render_max_ms=${Number(preparationStats.canvasRenderMaxMs || 0).toFixed(1)}`,
    ].join('; ');
    console.info(preparationMessage);
    await invoke('log_export_diagnostic', { message: preparationMessage }).catch(() => {});
    const startMessage = `[microCapture][GIF][EXPORT][START] profile=sharex_palette_full_sierra2_4a; expected_frames=${gifResult.frameCount}; fps=${GIF_FPS}; resolution=${width}x${height}; render_mode=seek_per_frame; render_ms=${renderElapsedMs}`;
    console.info(startMessage);
    await invoke('log_export_diagnostic', { message: startMessage }).catch(() => {});
    const result = await invoke(GIF_ENCODER_COMMAND, {
      sessionId,
      frameCount: gifResult.frameCount,
      fps: GIF_FPS,
      width,
      height,
    });
    const encodeElapsedMs = Math.round(performance.now() - encodeStartedAt);
    sessionId = null;

    const totalElapsedMs = Math.round(performance.now() - overallStartedAt);
    const outputBytes = Number(result?.outputBytes || 0);
    const outputMegabytes = outputBytes / (1024 * 1024);
    const completeMessage = [
      '[microCapture][GIF][EXPORT][DONE]',
      'profile=sharex_palette_full_sierra2_4a',
      `encoder=${result?.encoder || GIF_ENCODER_COMMAND}`,
      `frames=${result?.frameCount ?? gifResult.frameCount}`,
      `fps=${GIF_FPS}`,
      `duration_s=${sequenceDuration.toFixed(3)}`,
      `resolution=${width}x${height}`,
      `input_png_bytes=${result?.inputPngBytes ?? 'n/a'}`,
      'render_mode=seek_per_frame',
      `seek_wait_ms=${Math.round(preparationStats.seekWaitMs || 0)}`,
      `seek_max_wait_ms=${Number(preparationStats.seekMaxWaitMs || 0).toFixed(1)}`,
      `canvas_render_ms=${Math.round(preparationStats.canvasRenderMs || 0)}`,
      `decoded_frames=${result?.decodedFrameCount ?? 'n/a'}`,
      `gif_duration_ms=${result?.gifDurationMs ?? 'n/a'}`,
      `delay_min_cs=${result?.delayMinCs ?? 'n/a'}`,
      `delay_max_cs=${result?.delayMaxCs ?? 'n/a'}`,
      `delay_3cs=${result?.delay3CsCount ?? 'n/a'}`,
      `delay_4cs=${result?.delay4CsCount ?? 'n/a'}`,
      `bytes=${outputBytes}`,
      `size_mb=${outputMegabytes.toFixed(3)}`,
      `render_ms=${renderElapsedMs}`,
      `encode_ms=${result?.encodeElapsedMs ?? encodeElapsedMs}`,
      `invoke_ms=${encodeElapsedMs}`,
      `total_ms=${totalElapsedMs}`,
      `ipc_batch_frames=${maxGifIpcBatchFrames}`,
    ].join('; ');
    console.info(completeMessage);
    await invoke('log_export_diagnostic', { message: completeMessage }).catch(() => {});
    toast(`GIF готов: ${width}×${height}, ${GIF_FPS} FPS, ${outputMegabytes.toFixed(2)} МБ. Скопирован в буфер обмена.`);
  } catch (error) {
    const errorMessage = String(error?.message || error || 'unknown_error').replace(/[\r\n]+/g, ' ').slice(0, 1_500);
    const diagnostic = `[microCapture][GIF][EXPORT][ERROR] profile=sharex_palette_full_sierra2_4a; message=${errorMessage}`;
    console.error(diagnostic, error);
    await invoke('log_export_diagnostic', { message: diagnostic }).catch(() => {});
    toast(`Не удалось создать GIF: ${errorMessage}`);
  } finally {
    if (sessionId) {
      try { await invoke('discard_export_session', { sessionId }); } catch { /* Best-effort cleanup. */ }
    }
    exportInProgress = false;
    setExportProgress(null);
  }
}

function formatClock(seconds, withMillis = false) {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const whole = Math.floor(safe);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const base = hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return withMillis ? `${base}.${String(Math.floor((safe % 1) * 1000)).padStart(3, '0')}` : base;
}

function setPlayIcon(playing) {
  const button = $('#preview-play');
  if (!button) return;
  button.setAttribute('aria-label', playing ? 'Пауза' : 'Воспроизвести');
  button.title = playing ? 'Поставить воспроизведение на паузу' : 'Воспроизвести';
  button.classList.toggle('is-playing', Boolean(playing));

  let iconHost = button.querySelector('.preview-play-icon');
  if (!iconHost) {
    iconHost = document.createElement('span');
    iconHost.className = 'preview-play-icon';
    iconHost.setAttribute('aria-hidden', 'true');
    button.replaceChildren(iconHost);
  }

  // Synchronous local Lucide renderer; no asynchronous icon hydration.
  setMicroCaptureIcon(iconHost, playing ? 'pause' : 'play');
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function currentDuration() {
  return Number.isFinite(video?.duration) ? video.duration : recordingDuration;
}

function chooseRulerStep() {
  const desired = 86 / Math.max(1, timelinePixelsPerSecond);
  const power = Math.pow(10, Math.floor(Math.log10(Math.max(desired, 0.001))));
  const normalized = desired / power;
  const multiplier = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return multiplier * power;
}

function renderTimelineMarkers() {
  const ruler = $('#timeline-ruler');
  if (!ruler) return;
  ruler.querySelectorAll('.timeline-marker').forEach(item => item.remove());
  for (const marker of timelineMarkers) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `timeline-marker${marker.id === selectedMarkerId ? ' selected' : ''}`;
    button.style.left = `${marker.time * timelinePixelsPerSecond}px`;
    button.title = `${marker.label} · ${formatClock(marker.time, true)} (правый клик — удалить)`;
    button.setAttribute('aria-label', `${marker.label}, ${formatClock(marker.time, true)}`);
    button.innerHTML = '<span></span>';
    button.addEventListener('click', event => {
      event.stopPropagation();
      selectedMarkerId = marker.id;
      seekTo(marker.time, true);
      renderTimelineMarkers();
    });
    button.addEventListener('contextmenu', event => {
      event.preventDefault();
      timelineMarkers = timelineMarkers.filter(item => item.id !== marker.id);
      if (selectedMarkerId === marker.id) selectedMarkerId = null;
      markProjectChanged();
      renderTimelineMarkers();
      toast('Маркер удалён.');
    });
    ruler.append(button);
  }
}

let selectedMarkerId = null;

function renderTimelineRuler() {
  const ruler = $('#timeline-ruler');
  if (!ruler) return;
  ruler.replaceChildren();
  const duration = Math.max(0, getTimelineDuration());
  if (!recordingDuration) {
    const label = document.createElement('span');
    label.className = 'ruler-empty';
    label.textContent = '00:00';
    ruler.append(label);
    return;
  }
  const step = chooseRulerStep();
  const count = Math.ceil(duration / step);
  for (let index = 0; index <= count; index += 1) {
    const time = Math.min(duration, index * step);
    const tick = document.createElement('span');
    tick.className = 'ruler-tick';
    tick.style.left = `${time * timelinePixelsPerSecond}px`;
    const text = document.createElement('span');
    text.className = 'ruler-tick-label';
    text.textContent = formatClock(time);
    tick.append(text);
    ruler.append(tick);
  }
  renderTimelineMarkers();
}

function updateTimelineGeometry({ anchorClientX = null, anchorTime = null } = {}) {
  if (!timelineViewport || !timelineStage) return;
  const viewportRect = timelineViewport.getBoundingClientRect();
  const availableWidth = Math.max(160, viewportRect.width - TIMELINE_LABEL_WIDTH - 2);
  const duration = Math.max(0.1, getTimelineDuration());
  const fitScale = availableWidth / duration;
  timelinePixelsPerSecond = Math.max(8, fitScale * timelineZoom);
  timelineContentWidth = Math.max(availableWidth, duration * timelinePixelsPerSecond);
  timelineStage.style.width = `${TIMELINE_LABEL_WIDTH + timelineContentWidth}px`;
  timelineStage.style.setProperty('--timeline-label-width', `${TIMELINE_LABEL_WIDTH}px`);
  timelineStage.style.setProperty('--timeline-content-width', `${timelineContentWidth}px`);
  timelineStage.style.setProperty('--timeline-scale', `${timelinePixelsPerSecond}px`);
  timelineStage.style.setProperty('--timeline-track-height', `${timelineTrackHeight}px`);
  const heightValue = $('#timeline-height-value');
  if (heightValue) heightValue.textContent = `${Math.round((timelineTrackHeight / 68) * 100)}%`;
  timelineStage.dataset.mode = timelineTool;
  const videoTrackContent = $('#video-track-content');
  if (videoTrackContent) videoTrackContent.style.width = `${timelineContentWidth}px`;
  if (videoClip) videoClip.style.width = `${Math.max(1, recordingDuration * timelinePixelsPerSecond)}px`;
  [annotationTracks, audioTracksElement].filter(Boolean).forEach(root => {
    $$('.track-content', root).forEach(track => { track.style.width = `${timelineContentWidth}px`; });
  });
  $('#timeline-zoom-value').textContent = `${Math.round(timelineZoom * 100)}%`;
  renderTimelineRuler();
  renderVideoSegments();
  renderAudioTracks();
  renderAnnotationTrack();
  updatePlayhead();

  if (anchorClientX !== null && anchorTime !== null) {
    requestAnimationFrame(() => {
      const currentViewportRect = timelineViewport.getBoundingClientRect();
      const pointerOffset = anchorClientX - currentViewportRect.left;
      timelineViewport.scrollLeft = Math.max(0, TIMELINE_LABEL_WIDTH + anchorTime * timelinePixelsPerSecond - pointerOffset);
    });
  }
}

function syncRangeProgress(input) {
  if (!(input instanceof HTMLInputElement) || input.type !== 'range') return;
  const min = Number.isFinite(Number(input.min)) ? Number(input.min) : 0;
  const max = Number.isFinite(Number(input.max)) ? Number(input.max) : 100;
  const value = Number.isFinite(Number(input.value)) ? Number(input.value) : min;
  const ratio = max > min ? clamp((value - min) / (max - min), 0, 1) : 0;
  input.style.setProperty('--range-progress', `${ratio * 100}%`);
}

function syncAllRangeProgress() {
  $$('#capture-app input[type="range"]').forEach(syncRangeProgress);
}

// Chromium does not paint a filled WebKit range track from accent-color alone.
// Update the custom track fill on every user input and after programmatic value changes.
$$('#capture-app input[type="range"]').forEach(input => {
  input.addEventListener('input', () => syncRangeProgress(input), { passive: true });
});
syncAllRangeProgress();

function syncPreviewSeekProgress() {
  if (!previewSeek) return;
  const max = Math.max(1, Number(previewSeek.max) || 1000);
  const value = clamp(Number(previewSeek.value) || 0, 0, max);
  const progress = `${(value / max) * 100}%`;
  previewSeek.style.setProperty('--preview-seek-progress', progress);
  syncRangeProgress(previewSeek);
}

function updatePlayhead({ renderAnnotations = true } = {}) {
  if (!video || !playhead || !recordingDuration) return;
  const displayTime = dragPlayhead?.targetTime ?? timelinePlayheadTime;
  // Timeline time and edited sequence time differ after trims, moves and gaps.
  // Convert project position to a compact playback position for the preview.
  const previewDuration = getEditedSequenceDuration();
  const previewCurrentTime = getEditedSequenceTimeAtTimelineTime(displayTime);
  const ratio = previewDuration > 0 ? clamp(previewCurrentTime / previewDuration, 0, 1) : 0;
  const contentX = displayTime * timelinePixelsPerSecond;
  const scrollLeft = timelineViewport?.scrollLeft || 0;
  const visibleContentWidth = Math.max(0, (timelineViewport?.clientWidth || 0) - TIMELINE_LABEL_WIDTH);
  const visibleContentX = contentX - scrollLeft;
  // The labels are sticky. Do not let the playhead paint on top of their fixed column.
  playhead.style.visibility = visibleContentX >= -0.5 && visibleContentX <= visibleContentWidth + 0.5
    ? 'visible'
    : 'hidden';
  playhead.style.left = `${TIMELINE_LABEL_WIDTH + contentX}px`;
  // The legacy #timeline-time label was removed from microcapture.html.
  // Keep the actual preview labels in sync without assuming optional UI nodes exist.
  const previewCurrentLabel = $('#preview-current');
  if (previewCurrentLabel) {
    previewCurrentLabel.textContent = formatClock(previewCurrentTime, true);
  }
  const previewDurationLabel = $('#preview-duration');
  if (previewDurationLabel) {
    previewDurationLabel.textContent = formatClock(previewDuration, true);
  }
  if (previewSeek && !previewSeek.matches(':active')) {
    previewSeek.value = String(Math.round(ratio * Number(previewSeek.max || 1000)));
  }
  syncPreviewSeekProgress();
  if (renderAnnotations) renderVisibleAnnotations(displayTime);
}

function stopPlayheadAnimation() {
  if (playheadAnimationFrame) cancelAnimationFrame(playheadAnimationFrame);
  playheadAnimationFrame = 0;
}

function animatePlayhead() {
  if (!video || video.paused || video.ended) {
    stopPlayheadAnimation();
    return;
  }

  const active = findVideoSegmentByMediaTime(video.currentTime)
    || videoSegments.find(segment => segment.id === activeVideoSegmentId);
  if (active) {
    activeVideoSegmentId = active.id;
    const sourceStart = active.sourceStart ?? active.start;
    timelinePlayheadTime = clamp(
      active.start + (video.currentTime - sourceStart),
      active.start,
      active.end,
    );
  }

  updatePlayhead();
  playheadAnimationFrame = requestAnimationFrame(animatePlayhead);
}

function startPlayheadAnimation() {
  if (playheadAnimationFrame) return;
  playheadAnimationFrame = requestAnimationFrame(animatePlayhead);
}

function updateVideoContentSize() {
  if (!videoContent || !videoFrame || !video.videoWidth || !video.videoHeight) return;
  const frameRect = videoFrame.getBoundingClientRect();
  const style = getComputedStyle(videoFrame);
  const availableWidth = Math.max(1, frameRect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 2);
  const availableHeight = Math.max(1, frameRect.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 2);
  const ratio = video.videoWidth / video.videoHeight;
  let width = availableWidth;
  let height = width / ratio;
  if (height > availableHeight) {
    height = availableHeight;
    width = height * ratio;
  }
  videoContent.style.width = `${Math.floor(width)}px`;
  videoContent.style.height = `${Math.floor(height)}px`;
  videoContent.style.aspectRatio = `${video.videoWidth} / ${video.videoHeight}`;
  renderVisibleAnnotations();
}

function getAnnotation(id) {
  return annotations.find(item => item.id === id) || null;
}

function toRgba(hex, alpha = 0.84) {
  const value = String(hex || '#282a36').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(value)) return `rgba(40,42,54,${alpha})`;
  const red = parseInt(value.slice(0, 2), 16);
  const green = parseInt(value.slice(2, 4), 16);
  const blue = parseInt(value.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function annotationLabel(annotation) {
  const type = normalizedAnnotationType(annotation.type);
  const labels = {
    text: annotation.text || 'Текст',
    arrow: 'Стрелка',
    shape: 'Фигура',
    blur: 'Размытие',
    highlight: 'Маркер',
  };
  return labels[type] || 'Элемент';
}

function borderScaleSafe(value) { return Math.max(0.2, Number(value) || 1); }

function startStyleForArrow(annotation) {
  return ['none', 'dot', 'arrow'].includes(annotation.startCap) ? annotation.startCap : 'none';
}

function endStyleForArrow(annotation) {
  return ['none', 'dot', 'arrow'].includes(annotation.endCap) ? annotation.endCap : 'arrow';
}

function setArrowHeadPath(path, tipX, tipY, fromX, fromY, scale, lineWidth, color, visible, headLengthRatio = 0.9) {
  if (!visible) {
    path.removeAttribute('d');
    return;
  }
  const head = getArrowHeadGeometry(tipX, tipY, fromX, fromY, scale, lineWidth, headLengthRatio);
  if (!head) {
    path.removeAttribute('d');
    return;
  }
  path.setAttribute('d', `M ${head.tipX} ${head.tipY} L ${head.leftX} ${head.leftY} L ${head.rightX} ${head.rightY} Z`);
  path.setAttribute('fill', color);
}

function createArrowSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('annotation-arrow-svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('preserveAspectRatio', 'none');
  const hitLine = document.createElementNS(ns, 'line');
  hitLine.classList.add('annotation-arrow-hit-line');
  const doubleLine = document.createElementNS(ns, 'line');
  doubleLine.classList.add('annotation-arrow-double-line');
  const visibleLine = document.createElementNS(ns, 'line');
  visibleLine.classList.add('annotation-arrow-visible-line');
  const startHead = document.createElementNS(ns, 'path');
  startHead.classList.add('annotation-arrow-head', 'start');
  const endHead = document.createElementNS(ns, 'path');
  endHead.classList.add('annotation-arrow-head', 'end');
  const startDot = document.createElementNS(ns, 'circle');
  startDot.classList.add('annotation-arrow-dot', 'start');
  const endDot = document.createElementNS(ns, 'circle');
  endDot.classList.add('annotation-arrow-dot', 'end');
  svg.append(hitLine, doubleLine, visibleLine, startHead, endHead, startDot, endDot);
  return svg;
}

function createMarkerSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('annotation-marker-svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('preserveAspectRatio', 'none');
  const selectionLine = document.createElementNS(ns, 'polyline');
  selectionLine.classList.add('annotation-marker-selection-line');
  const visibleLine = document.createElementNS(ns, 'polyline');
  visibleLine.classList.add('annotation-marker-visible-line');
  const hitLine = document.createElementNS(ns, 'polyline');
  hitLine.classList.add('annotation-marker-hit-line');
  hitLine.setAttribute('stroke', 'transparent');
  hitLine.setAttribute('pointer-events', 'stroke');
  svg.append(selectionLine, visibleLine, hitLine);
  return svg;
}

function createShapeSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('annotation-shape-svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('preserveAspectRatio', 'none');
  const defs = document.createElementNS(ns, 'defs');
  const pattern = document.createElementNS(ns, 'pattern');
  pattern.classList.add('annotation-shape-fill-pattern');
  pattern.setAttribute('patternUnits', 'userSpaceOnUse');
  const patternPath = document.createElementNS(ns, 'path');
  patternPath.classList.add('annotation-shape-fill-pattern-path');
  pattern.append(patternPath);
  defs.append(pattern);
  const path = document.createElementNS(ns, 'path');
  path.classList.add('annotation-shape-path');
  svg.append(defs, path);
  return svg;
}

function updateShapeSvgFill(svg, annotation, scale) {
  const path = $('.annotation-shape-path', svg);
  const pattern = $('.annotation-shape-fill-pattern', svg);
  const patternPath = $('.annotation-shape-fill-pattern-path', svg);
  if (!path || !pattern || !patternPath) return;
  const fill = getAnnotationFillSettings(annotation);
  const patternId = `annotation-fill-${String(annotation.id).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const step = Math.max(8, 12 * Math.SQRT2 * scale);
  pattern.setAttribute('id', patternId);
  pattern.setAttribute('x', '0');
  pattern.setAttribute('y', '0');
  pattern.setAttribute('width', String(step));
  pattern.setAttribute('height', String(step));
  patternPath.setAttribute('fill', 'none');
  patternPath.setAttribute('stroke', fill?.color || '#ffc9c9');
  patternPath.setAttribute('stroke-opacity', String(fill?.opacity ?? 0.55));
  patternPath.setAttribute('stroke-width', String(Math.max(1, 1.4 * scale)));
  // Each segment spans one complete tile diagonal. SVG repeats the tile so
  // adjacent segments join into continuous straight lines instead of zigzags.
  patternPath.setAttribute('stroke-linecap', 'butt');
  const d = fill?.style === 'cross-hatch'
    ? `M 0 ${step} L ${step} 0 M 0 0 L ${step} ${step}`
    : `M 0 ${step} L ${step} 0`;
  patternPath.setAttribute('d', d);
  if (!fill?.enabled) {
    path.setAttribute('fill', 'none');
    path.setAttribute('fill-opacity', '1');
  } else if (fill.style === 'solid') {
    path.setAttribute('fill', fill.color);
    path.setAttribute('fill-opacity', String(fill.opacity));
  } else {
    path.setAttribute('fill', `url(#${patternId})`);
    path.setAttribute('fill-opacity', '1');
  }
}

function ensureAnnotationElement(annotation, displayTime = (dragPlayhead?.targetTime ?? timelinePlayheadTime)) {
  annotation.type = normalizedAnnotationType(annotation.type);
  let element = annotationElements.get(annotation.id);
  if (!element) {
    element = document.createElement('div');
    element.className = 'annotation-item';
    element.dataset.annotationId = annotation.id;
    element.tabIndex = 0;
    element.setAttribute('role', 'button');
    element.setAttribute('aria-label', 'Элемент видео. Перетащите для перемещения и изменения размера.');
    const content = document.createElement('span');
    content.className = 'annotation-content';
    element.append(content);
    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = `annotation-resize-handle ${corner}`;
      handle.dataset.resizeHandle = corner;
      handle.setAttribute('aria-label', `Изменить размер: ${corner}`);
      handle.tabIndex = -1;
      element.append(handle);
    }
    element.append(createArrowSvg(), createShapeSvg());
    for (const endpoint of ['start', 'end']) {
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = `annotation-arrow-endpoint ${endpoint}`;
      handle.dataset.arrowEndpoint = endpoint;
      handle.setAttribute('aria-label', endpoint === 'start' ? 'Изменить начало стрелки' : 'Изменить конец стрелки');
      handle.tabIndex = -1;
      element.append(handle);
    }
    annotationLayer.append(element);
    annotationElements.set(annotation.id, element);
  }

  const isArrow = annotation.type === 'arrow';
  const isMarker = annotation.type === 'highlight';
  const isShape = annotation.type === 'shape';
  if (isShape) {
    annotation.shapeType = normalizedShapeType(annotation.shapeType);
    if (annotation.borderStyle === 'double') annotation.borderStyle = 'solid';
    if (!Number.isFinite(Number(annotation.borderWidth)) || Number(annotation.borderWidth) <= 0) annotation.borderWidth = 2;
  }
  if (isArrow) {
    if (annotation.borderStyle === 'double') annotation.borderStyle = 'solid';
    if (!Number.isFinite(Number(annotation.borderWidth)) || Number(annotation.borderWidth) <= 0) annotation.borderWidth = 8;
  }
  const isSelected = annotation.id === selectedAnnotationId;
  const scale = Math.max(0.2, (videoContent?.clientWidth || 640) / 640);
  const hasCustomSize = annotation.type === 'text' ? Number(annotation.width) > 0 : Boolean(annotation.width || annotation.height);
  element.className = `annotation-item annotation-${annotation.type}${isSelected ? ' is-selected' : ''}${hasCustomSize ? ' has-custom-size' : ''}`;
  element.style.color = annotation.color || getAnnotationToolColor(annotation.type, annotation.shapeType);
  element.style.fontSize = `${(annotation.fontSize || 30) * scale}px`;
  element.style.fontFamily = annotation.fontFamily || 'Arial, sans-serif';
  element.style.fontWeight = annotation.bold === false ? '400' : '750';
  element.style.fontStyle = annotation.italic ? 'italic' : 'normal';
  element.style.textDecoration = annotation.underline ? 'underline' : 'none';
  element.style.textAlign = annotation.textAlign || 'center';
  element.style.setProperty('--annotation-text-align', annotation.textAlign === 'right' ? 'flex-end' : annotation.textAlign === 'center' ? 'center' : 'flex-start');
  element.style.setProperty('--annotation-color', annotation.color || getAnnotationToolColor(annotation.type, annotation.shapeType));
  element.style.setProperty('--annotation-scale', String(scale));
  element.style.alignItems = annotation.textVerticalAlign === 'top' ? 'flex-start' : annotation.textVerticalAlign === 'bottom' ? 'flex-end' : 'center';
  element.style.borderRadius = `${Math.max(0, Number(annotation.cornerRadius ?? (isArrow ? 0 : 6))) * borderScaleSafe(scale)}px`;
  const content = $('.annotation-content', element);
  const arrowSvg = $('.annotation-arrow-svg', element);
  let markerSvg = $('.annotation-marker-svg', element);
  const shapeSvg = $('.annotation-shape-svg', element);
  const shapePath = $('.annotation-shape-path', shapeSvg);
  const arrowHandles = $$('.annotation-arrow-endpoint', element);
  const resizeHandles = $$('.annotation-resize-handle', element);

  if (isArrow) {
    element.style.left = '0';
    element.style.top = '0';
    element.style.width = '100%';
    element.style.height = '100%';
    element.style.transform = 'none';
    element.style.display = 'block';
    element.style.padding = '0';
    element.style.border = '0';
    element.style.background = 'transparent';
    element.style.boxShadow = 'none';
    element.style.opacity = '1';
    element.style.pointerEvents = 'none';
    content.hidden = true;
    resizeHandles.forEach(handle => { handle.hidden = true; });
    arrowSvg.hidden = false;
    shapeSvg.hidden = true;

    const layerWidth = Math.max(1, annotationLayer.clientWidth || videoContent.clientWidth || 1);
    const layerHeight = Math.max(1, annotationLayer.clientHeight || videoContent.clientHeight || 1);
    arrowSvg.setAttribute('viewBox', `0 0 ${layerWidth} ${layerHeight}`);
    const x1 = clamp(Number(annotation.startX ?? 50), 0, 100) / 100 * layerWidth;
    const y1 = clamp(Number(annotation.startY ?? 50), 0, 100) / 100 * layerHeight;
    const x2 = clamp(Number(annotation.endX ?? 60), 0, 100) / 100 * layerWidth;
    const y2 = clamp(Number(annotation.endY ?? 50), 0, 100) / 100 * layerHeight;
    const color = annotation.borderColor || getAnnotationToolColor('arrow');
    const strokeWidth = Math.max(0.5, Number(annotation.borderWidth) || 8) * scale;
    const arrowLineStyle = annotation.borderStyle === 'double' ? 'solid' : (annotation.borderStyle || 'solid');
    const dash = arrowLineStyle === 'dashed'
      ? `${8 * scale} ${5 * scale}`
      : arrowLineStyle === 'dotted' ? `${Math.max(1, strokeWidth)} ${3.5 * scale}` : '';
    const hitLine = $('.annotation-arrow-hit-line', arrowSvg);
    const doubleLine = $('.annotation-arrow-double-line', arrowSvg);
    const visibleLine = $('.annotation-arrow-visible-line', arrowSvg);
    [hitLine, doubleLine].forEach(line => {
      line.setAttribute('x1', String(x1));
      line.setAttribute('y1', String(y1));
      line.setAttribute('x2', String(x2));
      line.setAttribute('y2', String(y2));
    });
    const startStyle = startStyleForArrow(annotation);
    const endStyle = endStyleForArrow(annotation);
    const shaft = getArrowShaftGeometry(x1, y1, x2, y2, startStyle, endStyle, scale, strokeWidth);
    visibleLine.setAttribute('x1', String(shaft.startX));
    visibleLine.setAttribute('y1', String(shaft.startY));
    visibleLine.setAttribute('x2', String(shaft.endX));
    visibleLine.setAttribute('y2', String(shaft.endY));
    hitLine.setAttribute('stroke', 'transparent');
    hitLine.setAttribute('stroke-width', String(Math.max(18, strokeWidth * 4)));
    hitLine.setAttribute('stroke-linecap', 'round');
    visibleLine.setAttribute('stroke', color);
    visibleLine.setAttribute('stroke-width', String(strokeWidth));
    visibleLine.setAttribute('stroke-linecap', 'round');
    visibleLine.setAttribute('stroke-linejoin', 'round');
    if (dash && annotation.borderStyle !== 'double') visibleLine.setAttribute('stroke-dasharray', dash);
    else visibleLine.removeAttribute('stroke-dasharray');
    visibleLine.style.display = annotation.borderEnabled === false ? 'none' : '';
    doubleLine.setAttribute('stroke', color);
    doubleLine.setAttribute('stroke-width', String(Math.max(0.75, strokeWidth * 0.55)));
    doubleLine.setAttribute('stroke-linecap', 'round');
    // The second SVG line is retained for DOM compatibility but never shown
    // for arrows: a directional arrow always has one continuous shaft.
    doubleLine.style.display = 'none';
    arrowSvg.style.opacity = String(clamp(Number(annotation.opacity ?? 1), 0.1, 1));

    const headsVisible = annotation.borderEnabled !== false;
    const startHead = $('.annotation-arrow-head.start', arrowSvg);
    const endHead = $('.annotation-arrow-head.end', arrowSvg);
    const startDot = $('.annotation-arrow-dot.start', arrowSvg);
    const endDot = $('.annotation-arrow-dot.end', arrowSvg);
    setArrowHeadPath(startHead, x1, y1, x2, y2, scale, strokeWidth, color, headsVisible && startStyle === 'arrow', shaft.headLengthRatio);
    setArrowHeadPath(endHead, x2, y2, x1, y1, scale, strokeWidth, color, headsVisible && endStyle === 'arrow', shaft.headLengthRatio);
    for (const [dot, x, y, cap] of [[startDot, x1, y1, startStyle], [endDot, x2, y2, endStyle]]) {
      dot.style.display = headsVisible && cap === 'dot' ? '' : 'none';
      dot.setAttribute('cx', String(x));
      dot.setAttribute('cy', String(y));
      dot.setAttribute('r', String(Math.max(2.5 * scale, strokeWidth * 1.35)));
      dot.setAttribute('fill', color);
    }

    arrowHandles.forEach(handle => {
      const isStart = handle.dataset.arrowEndpoint === 'start';
      handle.hidden = !isSelected;
      handle.style.left = `${isStart ? x1 / layerWidth * 100 : x2 / layerWidth * 100}%`;
      handle.style.top = `${isStart ? y1 / layerHeight * 100 : y2 / layerHeight * 100}%`;
    });
  } else if (isMarker) {
    if (!markerSvg) {
      markerSvg = createMarkerSvg();
      element.append(markerSvg);
    }
    element.style.left = '0';
    element.style.top = '0';
    element.style.width = '100%';
    element.style.height = '100%';
    element.style.transform = 'none';
    element.style.display = 'block';
    element.style.padding = '0';
    element.style.border = '0';
    element.style.borderRadius = '0';
    element.style.background = 'transparent';
    element.style.backgroundImage = 'none';
    element.style.boxShadow = 'none';
    element.style.opacity = '1';
    element.style.pointerEvents = 'none';
    content.hidden = true;
    resizeHandles.forEach(handle => { handle.hidden = true; });
    arrowHandles.forEach(handle => { handle.hidden = true; });
    arrowSvg.hidden = true;
    markerSvg.hidden = false;
    shapeSvg.hidden = true;

    const layerWidth = Math.max(1, annotationLayer.clientWidth || videoContent.clientWidth || 1);
    const layerHeight = Math.max(1, annotationLayer.clientHeight || videoContent.clientHeight || 1);
    markerSvg.setAttribute('viewBox', `0 0 ${layerWidth} ${layerHeight}`);
    markerSvg.style.opacity = String(clamp(Number(annotation.opacity ?? 1), 0.1, 1));
    markerSvg.style.pointerEvents = 'none';
    const points = Array.isArray(annotation.points) ? annotation.points : [];
    const pointString = points.map(point => {
      const px = clamp(Number(point?.x) || 0, 0, 100) / 100 * layerWidth;
      const py = clamp(Number(point?.y) || 0, 0, 100) / 100 * layerHeight;
      return `${px},${py}`;
    }).join(' ');
    const selectionLine = $('.annotation-marker-selection-line', markerSvg);
    const visibleLine = $('.annotation-marker-visible-line', markerSvg);
    const hitLine = $('.annotation-marker-hit-line', markerSvg);
    const strokeWidth = Math.max(1, Number(annotation.borderWidth) || 8) * scale;
    const color = annotation.borderColor || getAnnotationToolColor('highlight');
    [selectionLine, visibleLine, hitLine].forEach(line => line.setAttribute('points', pointString));
    selectionLine.setAttribute('stroke-width', String(strokeWidth + Math.max(4, 4 * scale)));
    selectionLine.style.display = isSelected ? '' : 'none';
    visibleLine.setAttribute('stroke', color);
    visibleLine.setAttribute('stroke-width', String(strokeWidth));
    visibleLine.style.display = annotation.borderEnabled === false ? 'none' : '';
    hitLine.setAttribute('stroke-width', String(Math.max(12 * scale, Math.min(22 * scale, strokeWidth + 6 * scale))));
    hitLine.style.pointerEvents = 'stroke';
  } else {
    element.style.left = `${annotation.x}%`;
    element.style.top = `${annotation.y}%`;
    element.style.transform = 'translate(-50%, -50%)';
    element.style.display = '';
    element.style.opacity = String(clamp(Number(annotation.opacity ?? 1), 0.1, 1));
    element.style.pointerEvents = 'auto';
    element.style.width = annotation.width ? `${annotation.width}%` : '';
    element.style.height = annotation.height ? `${annotation.height}%` : '';
    element.style.padding = '';
    element.style.borderWidth = annotation.borderEnabled ? `${Math.max(0.5, Number(annotation.borderWidth) || 2) * Math.max(0.2, scale)}px` : '0';
    element.style.borderStyle = annotation.borderEnabled ? (annotation.borderStyle || 'solid') : 'none';
    element.style.borderColor = annotation.borderColor || annotation.color || getAnnotationToolColor(annotation.type, annotation.shapeType);
    if (isShape) {
      element.style.border = '0';
      element.style.borderRadius = '0';
      element.style.background = 'transparent';
      element.style.boxShadow = 'none';
      element.style.padding = '0';
      element.style.overflow = 'visible';
    }
    const previewFill = getAnnotationFillSettings(annotation);
    if (isShape) {
      // Shape fill is painted by the SVG path, not by the rectangular host element.
      element.style.backgroundColor = 'transparent';
      element.style.backgroundImage = 'none';
    } else if (previewFill?.enabled) {
      const paint = cssFillBackground(previewFill.color, previewFill.opacity, previewFill.style, scale);
      element.style.backgroundColor = paint.color;
      element.style.backgroundImage = paint.image;
    } else {
      element.style.backgroundColor = annotation.type === 'blur' ? '#ffffff18' : 'transparent';
      element.style.backgroundImage = 'none';
    }
    content.hidden = isShape || annotation.type === 'blur';
    arrowSvg.hidden = true;
    shapeSvg.hidden = !isShape;
    arrowHandles.forEach(handle => { handle.hidden = true; });
    resizeHandles.forEach(handle => { handle.hidden = false; });
    if (isShape) {
      const shapeWidth = Math.max(1, element.clientWidth || (Number(annotation.width) ? annotation.width / 100 * (annotationLayer.clientWidth || 640) : (annotationLayer.clientWidth || 640) * 0.30));
      const shapeHeight = Math.max(1, element.clientHeight || (Number(annotation.height) ? annotation.height / 100 * (annotationLayer.clientHeight || 360) : (annotationLayer.clientHeight || 360) * 0.24));
      shapeSvg.setAttribute('viewBox', `0 0 ${shapeWidth} ${shapeHeight}`);
      shapePath.setAttribute('d', getAnnotationShapePath(shapeWidth, shapeHeight, annotation.shapeType));
      updateShapeSvgFill(shapeSvg, annotation, scale);
      shapePath.setAttribute('stroke', annotation.borderEnabled !== false ? (annotation.borderColor || getAnnotationToolColor('shape', annotation.shapeType)) : 'none');
      shapePath.setAttribute('stroke-width', String(Math.max(0.5, Number(annotation.borderWidth) || 2) * Math.max(0.2, scale)));
      shapePath.setAttribute('stroke-linejoin', 'round');
      const shapeDash = annotation.borderStyle === 'dashed'
        ? `${7 * scale} ${5 * scale}`
        : annotation.borderStyle === 'dotted' ? `${Math.max(1, Number(annotation.borderWidth) || 2) * scale} ${4 * scale}` : '';
      if (shapeDash) shapePath.setAttribute('stroke-dasharray', shapeDash);
      else shapePath.removeAttribute('stroke-dasharray');
    }
    content.textContent = isShape || annotation.type === 'blur' ? '' : (annotation.text ?? '');
  }
  const visibleAtPlayhead = isAnnotationVisibleAtTimelineTime(annotation, displayTime);
  element.hidden = !visibleAtPlayhead;
  element.classList.toggle('is-outside-time', !visibleAtPlayhead);
  if (visibleAtPlayhead) element.removeAttribute('aria-hidden');
  else element.setAttribute('aria-hidden', 'true');
  return element;
}

function renderVisibleAnnotations(displayTime = (dragPlayhead?.targetTime ?? timelinePlayheadTime)) {
  if (!annotationLayer) return;
  const resolvedTime = Number.isFinite(Number(displayTime)) ? Number(displayTime) : 0;
  const liveIds = new Set(annotations.map(annotation => annotation.id));
  for (const annotation of annotations) ensureAnnotationElement(annotation, resolvedTime);
  // Remove orphaned preview nodes if the model was replaced or an element was deleted.
  for (const [id, element] of annotationElements) {
    if (!liveIds.has(id)) {
      element.remove();
      annotationElements.delete(id);
    }
  }
}

function markProjectChanged() {
  const state = $('#project-save-state');
  if (state) state.innerHTML = '<i></i>Есть изменения';
}

function createTrackLabel(icon, title, _subtitle, iconClass = 'text-track-icon') {
  const label = document.createElement('div');
  label.className = 'track-label timeline-sticky-label';
  const badge = document.createElement('span');
  badge.className = `track-icon ${iconClass}`;
  if (typeof icon === 'string' && icon.startsWith('mc:')) setMicroCaptureIcon(badge, icon.slice(3));
  else badge.textContent = icon;
  const copy = document.createElement('span');
  const strong = document.createElement('b');
  strong.textContent = title;
  copy.append(strong);
  label.append(badge, copy);
  return label;
}

function splitAudioClipAt(time, source = null) {
  const index = audioClips.findIndex(clip => (!source || clip.source === source) && time > clip.start + MIN_CLIP_SECONDS && time < clip.end - MIN_CLIP_SECONDS);
  if (index < 0) {
    toast('Разрез аудио можно сделать внутри выбранного клипа, не ближе 0,1 секунды к краям.');
    return false;
  }
  const original = audioClips[index];
  const sourceSplit = original.sourceStart + (time - original.start);
  const left = { ...original, id: `audio-clip-${original.source}-${Date.now()}-L`, end: time, sourceEnd: sourceSplit };
  const right = { ...original, id: `audio-clip-${original.source}-${Date.now()}-R`, start: time, sourceStart: sourceSplit };
  audioClips.splice(index, 1, left, right);
  selectedAudioClipId = right.id;
  selectedAudioTrackSource = right.source;
  replaceTimelineClipSelection('audio', right.id);
  markProjectChanged();
  renderAudioTracks();
  syncAudioPlayback(true);
  toast(`${right.source === 'system' ? 'Системный звук' : 'Микрофон'} разрезан на ${formatClock(time, true)}.`);
  return true;
}

function cloneTimelineClip(clip) {
  if (typeof structuredClone === 'function') return structuredClone(clip);
  return JSON.parse(JSON.stringify(clip));
}

function rememberDeletedTimelineClip(type, clip, index) {
  if (!clip || index < 0) return;
  deletedTimelineClipHistory.push({ type, clip: cloneTimelineClip(clip), index });
  if (deletedTimelineClipHistory.length > 30) deletedTimelineClipHistory.shift();
}

function undoLastDeletedTimelineClip() {
  const deleted = deletedTimelineClipHistory[deletedTimelineClipHistory.length - 1];
  if (!deleted?.clip) return false;

  const clip = cloneTimelineClip(deleted.clip);
  if (deleted.type === 'annotation') {
    if (annotations.some(item => item.id === clip.id)) return false;
    annotations.splice(clamp(deleted.index, 0, annotations.length), 0, clip);
    annotationElements.delete(clip.id);
    selectedAnnotationId = clip.id;
    selectedVideoSegmentId = null;
    selectedAudioClipId = null;
    selectedAudioTrackSource = null;
    renderVideoSegments();
    renderAudioTracks();
    renderAnnotationTrack();
    selectAnnotation(clip.id);
  } else if (deleted.type === 'video') {
    if (videoSegments.some(item => item.id === clip.id)) return false;
    videoSegments.splice(clamp(deleted.index, 0, videoSegments.length), 0, clip);
    selectedVideoSegmentId = clip.id;
    selectedAnnotationId = null;
    selectedAudioClipId = null;
    selectedAudioTrackSource = null;
    replaceTimelineClipSelection('video', clip.id);
    activeVideoSegmentId = clip.id;
    renderAudioTracks();
    renderVideoSegments();
    updateTimelineGeometry();
    updateExportButtonStates();
    seekTo(clip.start, true);
  } else if (deleted.type === 'audio') {
    if (audioClips.some(item => item.id === clip.id)) return false;
    audioClips.splice(clamp(deleted.index, 0, audioClips.length), 0, clip);
    selectedAudioClipId = clip.id;
    selectedAudioTrackSource = clip.source;
    selectedAnnotationId = null;
    selectedVideoSegmentId = null;
    replaceTimelineClipSelection('audio', clip.id);
    renderVideoSegments();
    renderAnnotationTrack();
    renderAudioTracks();
    syncAudioPlayback(true);
  } else {
    return false;
  }

  deletedTimelineClipHistory.pop();
  markProjectChanged();
  toast('Удаление клипа отменено.');
  return true;
}

function deleteSelectedAudioClip() {
  if (!selectedAudioClipId) return false;
  const index = audioClips.findIndex(item => item.id === selectedAudioClipId);
  const clip = audioClips[index];
  if (!clip) return false;
  rememberDeletedTimelineClip('audio', clip, index);
  audioClips.splice(index, 1);
  removeTimelineClipFromSelection('audio', clip.id);
  markProjectChanged();
  renderAudioTracks();
  syncAudioPlayback(true);
  toast('Аудиоклип удалён с таймлайна. Нажми Ctrl+Z, чтобы вернуть его.');
  return true;
}

function getAudioTimelineLimit() {
  const declaredDuration = Math.max(0, Number(recordingDuration) || 0);
  const mediaDuration = Number(video?.duration);
  return Number.isFinite(mediaDuration) && mediaDuration > 0
    ? Math.min(declaredDuration || mediaDuration, mediaDuration)
    : declaredDuration;
}

function findNearestFreeAudioStart(requestedStart, duration, movingId, source) {
  const siblings = audioClips.filter(clip => clip.id !== movingId && clip.source === source).sort((a, b) => a.start - b.start);
  // Audio clips are always constrained to the actual video timeline. The
  // general timeline move limit intentionally allows annotations beyond the
  // recording, but must never let an audio clip outlive its video.
  const limit = getAudioTimelineLimit();
  const gaps = [];
  let cursor = 0;
  for (const clip of siblings) {
    if (clip.start - cursor >= duration - 0.001) gaps.push([cursor, clip.start - duration]);
    cursor = Math.max(cursor, clip.end);
  }
  if (limit - cursor >= duration - 0.001) gaps.push([cursor, limit - duration]);
  if (!gaps.length) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const [min, max] of gaps) {
    const candidate = clamp(requestedStart, min, Math.max(min, max));
    const distance = Math.abs(candidate - requestedStart);
    if (distance < bestDistance) { best = candidate; bestDistance = distance; }
  }
  return best;
}

function updateAudioClipDuringDrag() {
  if (!dragAudioClip) return;
  const clipModel = audioClips.find(item => item.id === dragAudioClip.id);
  const sourceTrack = recordedAudioTracks.find(item => item.source === dragAudioClip.source);
  if (!clipModel || !sourceTrack) return;
  const drag = dragAudioClip;
  const delta = (drag.lastX - drag.startX) / Math.max(1, timelinePixelsPerSecond);
  const siblings = audioClips.filter(item => item.source === clipModel.source && item.id !== clipModel.id);
  const previousEnd = siblings.filter(item => item.end <= drag.start + 0.001).reduce((max, item) => Math.max(max, item.end), 0);
  const nextStart = siblings.filter(item => item.start >= drag.end - 0.001).reduce((min, item) => Math.min(min, item.start), getTimelineMoveLimit());

  if (drag.edge === 'move') {
    const duration = drag.end - drag.start;
    const nextPosition = findNearestFreeAudioStart(drag.start + delta, duration, clipModel.id, clipModel.source);
    if (nextPosition === null) return;
    clipModel.start = nextPosition;
    clipModel.end = nextPosition + duration;
  } else if (drag.edge === 'start') {
    const sourceStart = drag.sourceStart;
    const minStart = Math.max(previousEnd, 0, drag.start - sourceStart);
    const nextPosition = clamp(drag.start + delta, minStart, drag.end - MIN_CLIP_SECONDS);
    clipModel.start = nextPosition;
    clipModel.end = drag.end;
    clipModel.sourceStart = clamp(sourceStart + (nextPosition - drag.start), 0, drag.sourceEnd - MIN_CLIP_SECONDS);
    clipModel.sourceEnd = drag.sourceEnd;
  } else if (drag.edge === 'end') {
    const maximumFromSource = drag.start + Math.max(0, Number(sourceTrack.durationSeconds) - drag.sourceStart);
    const maxEnd = Math.min(nextStart, maximumFromSource, getAudioTimelineLimit());
    const nextPosition = clamp(drag.end + delta, drag.start + MIN_CLIP_SECONDS, maxEnd);
    clipModel.start = drag.start;
    clipModel.end = nextPosition;
    clipModel.sourceStart = drag.sourceStart;
    clipModel.sourceEnd = clamp(drag.sourceEnd + (nextPosition - drag.end), drag.sourceStart + MIN_CLIP_SECONDS, Number(sourceTrack.durationSeconds) || drag.sourceEnd);
  }

  const element = audioTracksElement?.querySelector(`[data-audio-clip-id="${CSS.escape(clipModel.id)}"]`);
  if (element) {
    const width = Math.max(5, (clipModel.end - clipModel.start) * timelinePixelsPerSecond);
    element.style.left = `${clipModel.start * timelinePixelsPerSecond}px`;
    element.style.width = `${width}px`;
    element.title = `${clipModel.source === 'system' ? 'Системный звук' : 'Микрофон'} · ${formatClock(clipModel.start)} – ${formatClock(clipModel.end)} · Края — изменить длительность · Середина — переместить`;
    const canvas = $('.audio-track-waveform', element);
    if (canvas) {
      canvas.dataset.cssWidth = String(Math.max(1, Math.ceil(width - 4)));
      drawAudioTrackWaveform(canvas, sourceTrack, clipModel.sourceStart, clipModel.end - clipModel.start);
    }
  }
  const actualChange = drag.edge === 'move'
    ? Math.abs(clipModel.start - drag.start)
    : Math.max(Math.abs(clipModel.start - drag.start), Math.abs(clipModel.end - drag.end));
  if (actualChange > 0.02) drag.moved = true;
  syncTimelineWidthForCurrentContent();
  syncAudioPlayback(true);
}

function updateAnnotationClipGeometry(annotation) {
  const clip = annotationTracks?.querySelector(`[data-annotation-id="${CSS.escape(annotation.id)}"] .annotation-clip`);
  if (!clip) return;
  clip.style.left = `${annotation.start * timelinePixelsPerSecond}px`;
  clip.style.width = `${Math.max(18, (annotation.end - annotation.start) * timelinePixelsPerSecond)}px`;
  clip.title = `${annotationLabel(annotation)} · ${formatClock(annotation.start, true)} – ${formatClock(annotation.end, true)}`;
  const time = $('.annotation-clip-time', clip);
  if (time) time.textContent = `${formatClock(annotation.start)} – ${formatClock(annotation.end)}`;
}

function renderVideoSegments() {
  if (!videoSegmentsLayer) return;
  videoSegmentsLayer.replaceChildren();
  for (const segment of videoSegments) {
    const clip = document.createElement('button');
    clip.type = 'button';
    clip.className = `video-segment${selectedTimelineClipKeys.has(timelineClipSelectionKey('video', segment.id)) ? ' selected' : ''}`;
    clip.dataset.videoSegmentId = segment.id;
    clip.style.left = `${segment.start * timelinePixelsPerSecond}px`;
    clip.style.width = `${Math.max(2, (segment.end - segment.start) * timelinePixelsPerSecond)}px`;
    clip.title = `Середина — переместить · Края — изменить длительность · ${formatClock(segment.start, true)} – ${formatClock(segment.end, true)} · Delete — удалить`;
    clip.setAttribute('aria-label', `Фрагмент видео ${formatClock(segment.start)} – ${formatClock(segment.end)}`);
    const startHandle = document.createElement('span');
    startHandle.className = 'video-segment-handle start';
    startHandle.dataset.videoEdge = 'start';
    startHandle.setAttribute('aria-label', 'Изменить начало фрагмента');
    startHandle.title = 'Перетащить, чтобы изменить начало клипа';
    const name = document.createElement('span');
    name.className = 'video-segment-name';
    name.textContent = $('#record-file-name')?.textContent || 'Запись экрана';
    const endHandle = document.createElement('span');
    endHandle.className = 'video-segment-handle end';
    endHandle.dataset.videoEdge = 'end';
    endHandle.setAttribute('aria-label', 'Изменить конец фрагмента');
    endHandle.title = 'Перетащить, чтобы изменить конец клипа';
    clip.append(startHandle, name, endHandle);
    videoSegmentsLayer.append(clip);
  }
}

function splitVideoSegmentAt(time) {
  if (!recordingDuration || !videoSegments.length) return false;
  const index = videoSegments.findIndex(segment => time > segment.start + MIN_CLIP_SECONDS && time < segment.end - MIN_CLIP_SECONDS);
  if (index < 0) {
    toast('Разрез можно сделать внутри видеоклипа, не ближе 0,1 секунды к его краям.');
    return false;
  }
  const original = videoSegments[index];
  const sourceStart = original.sourceStart ?? original.start;
  const sourceEnd = original.sourceEnd ?? original.end;
  const sourceSplit = sourceStart + (time - original.start);
  const left = { ...original, id: `video-segment-${++videoSegmentSequence}`, end: time, sourceStart, sourceEnd: sourceSplit };
  const right = { ...original, id: `video-segment-${++videoSegmentSequence}`, start: time, sourceStart: sourceSplit, sourceEnd };
  videoSegments.splice(index, 1, left, right);
  updateExportButtonStates();
  videoSegments.sort((a, b) => a.start - b.start);
  selectedVideoSegmentId = right.id;
  replaceTimelineClipSelection('video', right.id);
  markProjectChanged();
  renderVideoSegments();
  seekTo(time, true);
  toast(`Клип разрезан на ${formatClock(time, true)}. Выбери ненужный фрагмент и нажми Delete.`);
  return true;
}

function deleteSelectedVideoSegment() {
  if (!selectedVideoSegmentId) return false;
  const index = videoSegments.findIndex(item => item.id === selectedVideoSegmentId);
  const segment = videoSegments[index];
  if (!segment) return false;
  rememberDeletedTimelineClip('video', segment, index);
  videoSegments.splice(index, 1);
  removeTimelineClipFromSelection('video', segment.id);
  updateExportButtonStates();
  markProjectChanged();
  renderVideoSegments();
  if (videoSegments.length) {
    const next = videoSegments.find(item => item.start >= segment.start) || videoSegments[videoSegments.length - 1];
    seekTo(next.start, true);
  } else {
    video.pause();
    toast('Все видеосегменты удалены. Добавить исходный клип снова пока можно только повторной загрузкой записи.');
  }
  toast('Выбранный фрагмент удалён. Нажми Ctrl+Z, чтобы вернуть его.');
  return true;
}

function setTimelineTrackHeight(nextHeight) {
  timelineTrackHeight = clamp(nextHeight, 46, 144);
  timelineStage?.style.setProperty('--timeline-track-height', `${timelineTrackHeight}px`);
  const value = $('#timeline-height-value');
  if (value) value.textContent = `${Math.round((timelineTrackHeight / 68) * 100)}%`;
  renderAudioTracks();
}

function getAudioTrackSettings(source) {
  if (!audioTrackSettings.has(source)) audioTrackSettings.set(source, { volume: 1, muted: false });
  return audioTrackSettings.get(source);
}

function disposeAudioPlaybackElements() {
  for (const audio of audioPlaybackElements.values()) {
    try { audio.pause(); } catch { /* Best-effort stop. */ }
    audio.removeAttribute('src');
    try { audio.load(); } catch { /* Best-effort release. */ }
  }
  audioPlaybackElements.clear();
}

function initializeAudioEditingState(tracks = recordedAudioTracks) {
  disposeAudioPlaybackElements();
  audioClips = [];
  audioTrackSettings = new Map();
  selectedAudioClipId = null;
  selectedAudioTrackSource = null;
  const durationLimit = getAudioTimelineLimit();
  for (const track of Array.isArray(tracks) ? tracks : []) {
    const source = String(track.source || '');
    if (!['system', 'microphone'].includes(source)) continue;
    const sourceDuration = Math.max(0, Number(track.durationSeconds) || 0);
    const offsetSeconds = (Number(track.offsetMs) || 0) / 1000;
    // Positive offset means the audio worker started before video: trim its
    // leading samples. Negative offset means it started later: delay on timeline.
    const sourceStart = Math.max(0, offsetSeconds);
    const timelineStart = Math.max(0, -offsetSeconds);
    const clipDuration = Math.max(0, Math.min(sourceDuration - sourceStart, durationLimit - timelineStart));
    getAudioTrackSettings(source);
    if (clipDuration > 0.02) {
      audioClips.push({
        id: `audio-clip-${source}-${Date.now()}-${audioClips.length + 1}`,
        source,
        start: timelineStart,
        end: timelineStart + clipDuration,
        sourceStart,
        sourceEnd: sourceStart + clipDuration,
      });
    }
    if (track.path && typeof convertFileSrc === 'function') {
      const audio = new Audio();
      audio.preload = 'auto';
      audio.playsInline = true;
      audio.src = convertFileSrc(track.path);
      audio.volume = 1;
      audio.addEventListener('error', () => {
        console.warn(`[microCapture][AUDIO][PREVIEW][ERROR] source=${source}; path=${track.path}; code=${audio.error?.code ?? 'unknown'}`);
      });
      console.info(`[microCapture][AUDIO][EDITOR][SOURCE] source=${source}; channels=${track.channels}; sample_rate=${track.sampleRate}; duration=${sourceDuration.toFixed(3)}s; offset_ms=${track.offsetMs}; path=${track.path}`);
      audioPlaybackElements.set(source, audio);
    }
  }
  // The source MP4 already contains the capture-time mix. When editable WAV
  // tracks are available, mute that baked mix and preview the editable sources.
  if (video) video.muted = audioPlaybackElements.size > 0;
  renderAudioTracks();
}

function pauseAudioPlayback() {
  for (const audio of audioPlaybackElements.values()) {
    if (!audio.paused) audio.pause();
  }
}

function findAudioClipAtTime(source, timelineTime) {
  return audioClips
    .filter(clip => clip.source === source && timelineTime >= clip.start - 0.001 && timelineTime < clip.end - 0.001)
    .sort((a, b) => a.start - b.start)[0] || null;
}

function syncAudioPlayback(forceSeek = false) {
  if (!video || audioPlaybackElements.size === 0) return;
  const timelineTime = clamp(timelinePlayheadTime, 0, Math.max(0, getTimelineDuration()));
  const shouldPlay = !video.paused && !video.ended;
  for (const [source, audio] of audioPlaybackElements) {
    const settings = getAudioTrackSettings(source);
    const clip = findAudioClipAtTime(source, timelineTime);
    if (!shouldPlay || settings.muted || settings.volume <= 0 || !clip) {
      if (!audio.paused) audio.pause();
      continue;
    }
    audio.volume = clamp(Number(settings.volume) || 0, 0, 1);
    const expectedSourceTime = clamp(
      clip.sourceStart + (timelineTime - clip.start),
      clip.sourceStart,
      clip.sourceEnd,
    );
    // Do not seek for normal decoder jitter. Correct only a meaningful drift or
    // an explicit user seek/segment transition.
    if (forceSeek || Math.abs(audio.currentTime - expectedSourceTime) > 0.24) {
      try { audio.currentTime = expectedSourceTime; } catch { /* loadedmetadata may still be pending */ }
    }
    if (audio.paused) {
      audio.play().catch(error => {
        console.warn(`[microCapture][AUDIO][PREVIEW][PLAY-ERROR] source=${source}; ${error?.message || error}`);
      });
    }
  }
}

function buildAudioMixForExport() {
  const sequence = getExportSequence();
  const duration = sequence.reduce((sum, segment) => sum + segment.duration, 0);
  const tracksBySource = new Map(recordedAudioTracks.map(track => [track.source, track]));
  const missingSources = recordedAudioTracks.filter(track => !track.path).map(track => track.source);
  if (missingSources.length) throw new Error(`Не найдены WAV-файлы аудиодорожек: ${missingSources.join(', ')}`);
  const segments = [];
  let sequenceOffset = 0;

  for (const videoSegment of sequence) {
    const videoStart = videoSegment.timelineStart;
    const videoEnd = videoStart + videoSegment.duration;
    for (const clip of audioClips) {
      const settings = getAudioTrackSettings(clip.source);
      if (settings.muted || settings.volume <= 0) continue;
      const sourceTrack = tracksBySource.get(clip.source);
      if (!sourceTrack?.path) continue;
      const overlapStart = Math.max(videoStart, clip.start);
      const overlapEnd = Math.min(videoEnd, clip.end);
      if (overlapEnd - overlapStart <= 0.005) continue;
      const sourceStart = clip.sourceStart + (overlapStart - clip.start);
      segments.push({
        source: clip.source,
        sourcePath: sourceTrack.path,
        sourceStart,
        outputStart: sequenceOffset + (overlapStart - videoStart),
        duration: overlapEnd - overlapStart,
        volume: clamp(Number(settings.volume) || 0, 0, 1),
      });
    }
    sequenceOffset += videoSegment.duration;
  }

  // A Razor split does not necessarily create a real audio edit. Merge adjacent
  // pieces from the same WAV when both source time and timeline time are
  // continuous and the track volume is unchanged. This avoids feeding FFmpeg
  // multiple redundant inputs for a clip that is still effectively contiguous.
  const groupedSegments = segments.sort((a, b) => (
    a.source.localeCompare(b.source) || a.outputStart - b.outputStart
  ));
  const compactSegments = [];
  for (const segment of groupedSegments) {
    const previous = compactSegments[compactSegments.length - 1];
    const tolerance = 0.003;
    const canMerge = previous
      && previous.source === segment.source
      && previous.sourcePath === segment.sourcePath
      && Math.abs(previous.volume - segment.volume) <= 0.0001
      && Math.abs((previous.outputStart + previous.duration) - segment.outputStart) <= tolerance
      && Math.abs((previous.sourceStart + previous.duration) - segment.sourceStart) <= tolerance;
    if (canMerge) {
      previous.duration += segment.duration;
    } else {
      compactSegments.push({ ...segment });
    }
  }
  const exportSegments = compactSegments.sort((a, b) => (
    a.outputStart - b.outputStart || a.source.localeCompare(b.source)
  ));

  const message = `[microCapture][AUDIO][EXPORT][PLAN] video_segments=${sequence.length}; recorded_tracks=${recordedAudioTracks.length}; audio_clips=${audioClips.length}; mix_segments=${exportSegments.length}; duration=${duration.toFixed(3)}s; muted_sources=${[...audioTrackSettings.entries()].filter(([, value]) => value.muted).map(([key]) => key).join(',') || 'none'}; segments=${exportSegments.map(item => `${item.source}:${item.outputStart.toFixed(3)}+${item.duration.toFixed(3)}@${item.sourceStart.toFixed(3)}s*${item.volume.toFixed(2)}`).join('|') || 'none'}`;
  console.info(message);
  invoke('log_export_diagnostic', { message }).catch(() => {});
  return { duration, segments: exportSegments };
}

function drawAudioTrackWaveform(canvas, track, sourceTrimSeconds, visibleDurationSeconds) {
  if (!canvas) return;
  const channels = Math.max(1, Math.min(2, Number(track.channels) || 1));
  const waveform = Array.isArray(track.waveform) ? track.waveform : [];
  const sampleBins = Math.floor(waveform.length / channels);
  const cssWidth = Math.max(1, Number(canvas.dataset.cssWidth) || 1);
  const cssHeight = Math.max(1, Number(canvas.dataset.cssHeight) || 20);
  const pixelRatio = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const logicalWidth = Math.max(1, Math.min(cssWidth, 8000));
  const backingWidth = Math.max(1, Math.round(logicalWidth * pixelRatio));
  canvas.width = backingWidth;
  canvas.height = Math.max(1, Math.round(cssHeight * pixelRatio));
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;
  const context = canvas.getContext('2d');
  if (!context) return;
  context.scale(backingWidth / logicalWidth, pixelRatio);
  context.clearRect(0, 0, logicalWidth, cssHeight);
  const colors = track.source === 'system'
    ? ['#287f98', '#55a8bb']
    : ['#8061c7', '#a48cdb'];
  const laneHeight = cssHeight / channels;
  const binsPerSecond = 100;
  const visibleStartBin = Math.max(0, Math.floor(sourceTrimSeconds * binsPerSecond));
  const visibleBins = Math.max(1, Math.ceil(visibleDurationSeconds * binsPerSecond));
  for (let channel = 0; channel < channels; channel += 1) {
    context.fillStyle = colors[channel];
    for (let x = 0; x < logicalWidth; x += 1) {
      const relativeStart = Math.floor((x / logicalWidth) * visibleBins);
      const relativeEnd = Math.max(relativeStart + 1, Math.floor(((x + 1) / logicalWidth) * visibleBins));
      const firstBin = visibleStartBin + relativeStart;
      const lastBin = Math.min(sampleBins, visibleStartBin + relativeEnd);
      let peak = 0;
      for (let bin = firstBin; bin < lastBin; bin += 1) {
        peak = Math.max(peak, waveform[bin * channels + channel] || 0);
      }
      const amplitude = Math.max(1, (peak / 255) * Math.max(2, laneHeight - 3));
      const centerY = laneHeight * channel + laneHeight / 2;
      context.globalAlpha = 0.9;
      context.fillRect(x, centerY - amplitude / 2, 1, amplitude);
    }
  }
  context.globalAlpha = 1;
}

function renderAudioTracks() {
  if (!audioTracksElement) return;
  audioTracksElement.replaceChildren();
  const tracks = Array.isArray(recordedAudioTracks) ? recordedAudioTracks : [];
  audioTracksElement.hidden = tracks.length === 0 || !recordingDuration;
  if (audioTracksElement.hidden) return;

  const order = ['system', 'microphone'];
  tracks.slice().sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source)).forEach(track => {
    const isSystem = track.source === 'system';
    const sourceName = isSystem ? 'Системный' : 'Микрофон';
    const channels = Math.max(1, Number(track.channels) || (isSystem ? 2 : 1));
    const settings = getAudioTrackSettings(track.source);
    const row = document.createElement('div');
    row.className = `timeline-row audio-track-row ${isSystem ? 'system-audio-row' : 'microphone-audio-row'}${settings.muted ? ' is-muted' : ''}`;
    row.dataset.audioTrackSource = track.source;

    const label = document.createElement('div');
    label.className = 'track-label timeline-sticky-label audio-track-label';
    const heading = document.createElement('div');
    heading.className = 'audio-track-heading';
    const trackIcon = document.createElement('span');
    trackIcon.className = `track-icon ${isSystem ? 'audio-system-icon' : 'audio-microphone-icon'}`;
    setMicroCaptureIcon(trackIcon, 'musicNote');
    const trackTitle = document.createElement('b');
    trackTitle.className = 'audio-track-name';
    trackTitle.textContent = sourceName;
    heading.append(trackIcon, trackTitle);

    const controls = document.createElement('div');
    controls.className = 'audio-track-controls';
    const muteButton = document.createElement('button');
    muteButton.type = 'button';
    muteButton.className = `audio-track-mute${settings.muted ? ' is-muted' : ''}`;
    muteButton.dataset.audioMuteSource = track.source;
    muteButton.title = settings.muted ? `Включить дорожку «${sourceName}»` : `Отключить дорожку «${sourceName}»`;
    muteButton.setAttribute('aria-label', muteButton.title);
    muteButton.setAttribute('aria-pressed', String(settings.muted));
    setMicroCaptureIcon(muteButton, settings.muted ? 'lock' : 'unlock');
    const volume = document.createElement('input');
    volume.type = 'range';
    volume.className = 'audio-track-volume';
    volume.dataset.audioVolumeSource = track.source;
    volume.min = '0';
    volume.max = '100';
    volume.step = '1';
    volume.value = String(Math.round(clamp(settings.volume, 0, 1) * 100));
    volume.title = `Громкость «${sourceName}»: ${volume.value}%`;
    volume.setAttribute('aria-label', `Громкость ${sourceName}`);
    controls.append(muteButton, volume);
    label.append(heading, controls);
    row.append(label);
    syncRangeProgress(volume);

    const content = document.createElement('div');
    content.className = 'track-content audio-track-content';
    content.style.width = `${timelineContentWidth}px`;
    const sourceClips = audioClips.filter(clip => clip.source === track.source).sort((a, b) => a.start - b.start);
    for (const model of sourceClips) {
      const duration = Math.max(0, model.end - model.start);
      if (duration <= 0.005) continue;
      const clip = document.createElement('div');
      clip.className = `audio-track-clip ${isSystem ? 'system-audio-clip' : 'microphone-audio-clip'}${selectedTimelineClipKeys.has(timelineClipSelectionKey('audio', model.id)) ? ' selected' : ''}`;
      clip.dataset.audioClipId = model.id;
      clip.dataset.audioTrackSource = model.source;
      clip.style.left = `${model.start * timelinePixelsPerSecond}px`;
      const clipWidth = Math.max(5, duration * timelinePixelsPerSecond);
      clip.style.width = `${clipWidth}px`;
      clip.title = `${sourceName} · ${channels === 2 ? 'Стерео' : 'Моно'} · ${formatClock(model.start)} – ${formatClock(model.end)} · Края — изменить длительность · Середина — переместить`;
      clip.setAttribute('aria-label', `${sourceName}, ${formatClock(model.start)} – ${formatClock(model.end)}`);

      const waveformCanvas = document.createElement('canvas');
      waveformCanvas.className = 'audio-track-waveform';
      waveformCanvas.dataset.cssWidth = String(Math.max(1, Math.ceil(clipWidth - 4)));
      const clipHeight = clamp(timelineTrackHeight * 0.76, 24, 104);
      waveformCanvas.dataset.cssHeight = String(Math.max(18, Math.round(clipHeight - 4)));
      drawAudioTrackWaveform(waveformCanvas, track, model.sourceStart, duration);

      const clipLabel = document.createElement('span');
      clipLabel.className = 'audio-track-clip-label';
      clipLabel.textContent = channels === 2 ? 'L · R' : 'MONO';
      const startHandle = document.createElement('span');
      startHandle.className = 'audio-clip-handle start';
      startHandle.dataset.audioEdge = 'start';
      startHandle.title = 'Изменить начало аудиоклипа';
      const endHandle = document.createElement('span');
      endHandle.className = 'audio-clip-handle end';
      endHandle.dataset.audioEdge = 'end';
      endHandle.title = 'Изменить конец аудиоклипа';
      clip.append(waveformCanvas, clipLabel, startHandle, endHandle);
      content.append(clip);
    }
    row.append(content);
    audioTracksElement.append(row);
  });
}

function renderAnnotationTrack() {
  if (!annotationTracks) return;
  annotationTracks.replaceChildren();
  if (!recordingDuration || annotations.length === 0) {
    const emptyRow = document.createElement('div');
    emptyRow.className = 'timeline-empty-row';
    const emptyLabel = document.createElement('div');
    emptyLabel.className = 'track-label timeline-sticky-label';
    const emptyContent = document.createElement('div');
    emptyContent.className = 'timeline-empty-state';
    emptyContent.textContent = 'Добавь элемент на видео — для него появится отдельная дорожка';
    emptyRow.append(emptyLabel, emptyContent);
    annotationTracks.append(emptyRow);
    return;
  }

  annotations.forEach((annotation, index) => {
    annotation.type = normalizedAnnotationType(annotation.type);
    const row = document.createElement('div');
    row.className = 'timeline-row annotation-track-row';
    row.dataset.annotationId = annotation.id;
    const names = {
      text: ['mc:text', 'Текст', 'Текстовый слой'], arrow: ['mc:arrowUpRight', 'Стрелка', 'Линейный указатель'],
      shape: ['mc:figure', 'Фигура', 'Графический слой'], blur: ['mc:blur', 'Размытие', 'Скрытие области'],
      highlight: ['mc:marker', 'Маркер', 'Свободная линия'],
    };
    const [icon, title, subtitle] = names[annotation.type] || ['•', 'Элемент', 'Слой'];
    const trackToolColor = getAnnotationToolColor(annotation.type, annotation.shapeType);
    row.style.setProperty('--annotation-track-color', trackToolColor);
    row.append(createTrackLabel(icon, title, `${index + 1}. ${subtitle}`, annotation.type === 'arrow' ? 'arrow-track-icon' : 'text-track-icon'));
    const track = document.createElement('div');
    track.className = 'track-content annotation-track-content';
    track.style.width = `${timelineContentWidth}px`;
    const clip = document.createElement('div');
    clip.className = `annotation-clip${selectedTimelineClipKeys.has(timelineClipSelectionKey('annotation', annotation.id)) ? ' selected' : ''}`;
    clip.style.left = `${annotation.start * timelinePixelsPerSecond}px`;
    clip.style.width = `${Math.max(18, (annotation.end - annotation.start) * timelinePixelsPerSecond)}px`;
    clip.dataset.annotationId = annotation.id;
    clip.title = `${annotationLabel(annotation)} · ${formatClock(annotation.start, true)} – ${formatClock(annotation.end, true)}`;
    const leftHandle = document.createElement('span');
    leftHandle.className = 'annotation-clip-handle start';
    leftHandle.dataset.clipEdge = 'start';
    const label = document.createElement('span');
    label.className = 'annotation-clip-label';
    label.textContent = annotationLabel(annotation);
    const time = document.createElement('span');
    time.className = 'annotation-clip-time';
    time.textContent = `${formatClock(annotation.start)} – ${formatClock(annotation.end)}`;
    const rightHandle = document.createElement('span');
    rightHandle.className = 'annotation-clip-handle end';
    rightHandle.dataset.clipEdge = 'end';
    clip.append(leftHandle, label, time, rightHandle);
    track.append(clip);
    row.append(track);
    annotationTracks.append(row);
  });
}

function syncInspectorSelect(select) {
  if (!select) return;
  const wrapper = select.closest('[data-inspector-select]');
  if (!wrapper) return;
  const selectedOption = [...select.options].find(option => option.value === select.value);
  const valueLabel = $('.inspector-select-value', wrapper);
  if (valueLabel && selectedOption) valueLabel.textContent = selectedOption.textContent.trim();
  $$('[data-inspector-option]', wrapper).forEach(option => {
    const selected = option.dataset.value === select.value;
    option.classList.toggle('is-selected', selected);
    option.setAttribute('aria-selected', String(selected));
  });
}

function closeInspectorSelectMenus(except = null, restoreFocus = false) {
  $$('[data-inspector-select].is-open').forEach(wrapper => {
    if (wrapper === except) return;
    wrapper.classList.remove('is-open');
    const trigger = $('.inspector-select-trigger', wrapper);
    const menu = $('.inspector-select-menu', wrapper);
    trigger?.setAttribute('aria-expanded', 'false');
    if (menu) menu.hidden = true;
    if (restoreFocus) trigger?.focus();
  });
}

function initializeInspectorSelectMenus() {
  const wrappers = $$('[data-inspector-select]');
  wrappers.forEach(wrapper => {
    const select = $('select', wrapper);
    const trigger = $('.inspector-select-trigger', wrapper);
    const menu = $('.inspector-select-menu', wrapper);
    const options = $$('[data-inspector-option]', wrapper);
    if (!select || !trigger || !menu || !options.length) return;

    const open = () => {
      closeInspectorSelectMenus(wrapper);
      wrapper.classList.add('is-open');
      trigger.setAttribute('aria-expanded', 'true');
      menu.hidden = false;
      const selected = options.find(option => option.dataset.value === select.value) || options[0];
      selected?.focus();
    };
    const close = (restoreFocus = false) => {
      wrapper.classList.remove('is-open');
      trigger.setAttribute('aria-expanded', 'false');
      menu.hidden = true;
      if (restoreFocus) trigger.focus();
    };

    trigger.addEventListener('click', () => {
      if (wrapper.classList.contains('is-open')) close();
      else open();
    });
    options.forEach(option => option.addEventListener('click', () => {
      if (select.value !== option.dataset.value) {
        select.value = option.dataset.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      syncInspectorSelect(select);
      close(true);
    }));
    select.addEventListener('change', () => syncInspectorSelect(select));
    wrapper.addEventListener('keydown', event => {
      if (!wrapper.classList.contains('is-open')) {
        if (event.target === trigger && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
          event.preventDefault();
          open();
        }
        return;
      }
      const currentIndex = options.indexOf(document.activeElement);
      let nextIndex = currentIndex;
      if (event.key === 'ArrowDown') nextIndex = Math.min(options.length - 1, Math.max(0, currentIndex) + 1);
      else if (event.key === 'ArrowUp') nextIndex = Math.max(0, currentIndex < 0 ? 0 : currentIndex - 1);
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = options.length - 1;
      else if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
        return;
      } else if (event.key === 'Tab') {
        close(true);
        return;
      } else return;
      event.preventDefault();
      options[nextIndex]?.focus();
    });
    syncInspectorSelect(select);
  });

  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('[data-inspector-select]')) closeInspectorSelectMenus();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeInspectorSelectMenus();
  });
}

function syncPropertyChoiceButtons(annotation) {
  const choices = [
    ['data-border-width', annotation.borderWidth ?? 2],
    ['data-border-style', annotation.borderStyle || 'solid'],
    ['data-font-size', annotation.fontSize ?? 30],
  ];
  for (const [attribute, value] of choices) {
    $$(`[${attribute}]`).forEach(button => {
      const active = String(button.getAttribute(attribute)) === String(value);
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }
  $$('[data-text-align]').forEach(button => {
    const active = button.dataset.textAlign === (annotation.textAlign || 'center');
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $$('[data-text-valign]').forEach(button => {
    const active = button.dataset.textValign === (annotation.textVerticalAlign || 'middle');
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  ['#annotation-font-family', '#annotation-arrow-start-cap', '#annotation-arrow-end-cap', '#annotation-shape-type']
    .forEach(selector => syncInspectorSelect($(selector)));
  const fill = getAnnotationFillSettings(annotation);
  $$('[data-color-prop]').forEach(button => {
    const prop = button.dataset.colorProp;
    const borderIsActive = prop !== 'borderColor' || Boolean(annotation.borderEnabled);
    const fillIsActive = prop !== 'fillColor' || Boolean(fill?.enabled);
    const currentColor = prop === 'fillColor' ? fill?.color : annotation[prop];
    const active = borderIsActive && fillIsActive
      && String(currentColor || '').toLowerCase() === String(button.dataset.color || '').toLowerCase();
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  // A transparent border hides its border-specific controls. Transparent text background
  // hides only its colour picker; fill opacity and pattern remain available.
  const borderEnabled = Boolean(annotation.borderEnabled);
  const borderControls = $('#annotation-border-controls');
  borderControls?.classList.remove('is-disabled');
  const borderWidthRow = $('#annotation-border-width-row');
  const borderStyleRow = $('#annotation-border-style-row');
  const isMarker = normalizedAnnotationType(annotation.type) === 'highlight';
  if (borderWidthRow) borderWidthRow.hidden = !borderEnabled;
  if (borderStyleRow) borderStyleRow.hidden = !borderEnabled || isMarker;
  const fillEnabled = Boolean(fill?.enabled);
  const fillControls = $('#annotation-fill-controls');
  if (fillControls) fillControls.hidden = !fillEnabled;
  $$('[data-fill-mode]').forEach(button => {
    const active = button.dataset.fillMode === (fillEnabled ? 'colored' : 'transparent');
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  const fillOpacityRow = $('#annotation-fill-opacity-row');
  if (fillOpacityRow) fillOpacityRow.hidden = false;
  const fillOpacity = clamp(Math.round(Number(fill?.opacity ?? 0) * 100), 0, 100);
  const fillOpacityInput = $('#annotation-fill-opacity');
  const fillOpacityValue = $('#annotation-fill-opacity-value');
  if (fillOpacityInput) fillOpacityInput.value = String(fillOpacity);
  if (fillOpacityValue) fillOpacityValue.textContent = `${fillOpacity}%`;
  // Fill opacity and pattern remain editable in both background modes.
  const fillStyleRow = $('.fill-style-row');
  if (fillStyleRow) fillStyleRow.hidden = false;
  $$('[data-fill-style]').forEach(button => {
    const active = fill?.style === button.dataset.fillStyle;
    button.disabled = false;
    button.removeAttribute('aria-disabled');
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $$('[data-border-transparent]').forEach(button => {
    button.hidden = isMarker;
    button.classList.toggle('is-active', !borderEnabled);
  });
  const opacity = clamp(Math.round(Number(annotation.opacity ?? 1) * 100), 10, 100);
  const opacityInput = $('#annotation-opacity');
  const opacityValue = $('#annotation-opacity-value');
  if (opacityInput) opacityInput.value = String(opacity);
  if (opacityValue) opacityValue.textContent = `${opacity}%`;
}

function selectAnnotation(id, { renderTrack = true, preserveTimelineSelection = false } = {}) {
  if (id && !preserveTimelineSelection) {
    selectedTimelineClipKeys.clear();
    selectedTimelineClipKeys.add(timelineClipSelectionKey('annotation', id));
    activeTimelineClipKey = timelineClipSelectionKey('annotation', id);
  }
  selectedVideoSegmentId = null;
  selectedAudioClipId = null;
  selectedAudioTrackSource = null;
  selectedMarkerId = null;
  renderVideoSegments();
  selectedAnnotationId = id;
  const annotation = getAnnotation(id);
  if (!annotation) {
    inspector?.classList.remove('is-arrow', 'is-shape', 'is-marker');
    placeAnnotationOpacityInContentColumn(false);
    placeAnnotationMarkerLineInContentColumn(false);
    setPropertyPanelEmpty(true);
    renderVisibleAnnotations();
    if (renderTrack) renderAnnotationTrack();
    return;
  }
  annotation.type = normalizedAnnotationType(annotation.type);
  if (annotation.type === 'arrow') {
    if (annotation.borderStyle === 'double') annotation.borderStyle = 'solid';
    if (!Number.isFinite(Number(annotation.borderWidth)) || Number(annotation.borderWidth) <= 0) annotation.borderWidth = 8;
  }
  if (annotation.type === 'shape') {
    annotation.shapeType = normalizedShapeType(annotation.shapeType);
    if (annotation.borderStyle === 'double') annotation.borderStyle = 'solid';
  }
  const typeNames = { text: 'Текст', arrow: 'Стрелка', shape: 'Фигура', blur: 'Размытие', highlight: 'Маркер' };
  const selectedName = typeNames[annotation.type] || 'Элемент';
  setPropertyPanelEmpty(false, selectedName);
  // The selected-element card identifies the tool type, not the user's custom object color.
  // Keep it on the MicroRecord annotation palette (Text=Mauve, Arrow=Blue, etc.).
  const selectedAnnotationColor = getAnnotationToolColor(annotation.type, annotation.shapeType);
  if (propertySelectedType) {
    propertySelectedType.style.setProperty('--element-type-color', selectedAnnotationColor);
    propertySelectedType.classList.remove('is-empty');
    propertySelectedType.dataset.elementType = annotation.type;
  }
  if (propertySelectedCard) propertySelectedCard.style.setProperty('--element-type-color', selectedAnnotationColor);
  if (propertySelectedIcon) {
    const iconByType = { text: 'text', arrow: 'arrowUpRight', shape: 'figure', blur: 'blur', highlight: 'marker' };
    setMicroCaptureIcon(propertySelectedIcon, iconByType[annotation.type] || 'settings');
  }
  const isText = annotation.type === 'text';
  const isArrow = annotation.type === 'arrow';
  const isShape = annotation.type === 'shape';
  const isBlur = annotation.type === 'blur';
  const isMarker = annotation.type === 'highlight';
  inspector?.classList.toggle('is-arrow', isArrow);
  inspector?.classList.toggle('is-shape', isShape);
  inspector?.classList.toggle('is-marker', isMarker);
  // Shape opacity remains in the left/content column; marker line controls move left so
  // they align horizontally with marker opacity, which stays in the right/appearance column.
  placeAnnotationOpacityInContentColumn(isShape);
  placeAnnotationMarkerLineInContentColumn(isMarker);
  const textColumnHeading = $('#inspector-text-column-heading');
  if (textColumnHeading) textColumnHeading.textContent = isText ? 'Текст' : 'Параметры';
  // Only text and arrows own the generic element-color palette. Shapes use
  // their outline/fill colors; blur uses its dedicated effect/outline controls.
  const hasGenericElementColor = isText || isArrow;
  const genericElementColorControl = $('#annotation-text-content');
  if (genericElementColorControl) {
    genericElementColorControl.hidden = !hasGenericElementColor;
    genericElementColorControl.setAttribute('aria-hidden', String(!hasGenericElementColor));
  }
  $('#annotation-text-field').hidden = !isText;
  $('#annotation-text-style').hidden = !isText;
  const fillBinding = getAnnotationFillBinding(annotation);
  $('#annotation-fill-style').hidden = !fillBinding || isArrow || isMarker;
  $('#annotation-arrow-ends').hidden = !isArrow;
  $('#annotation-shape-type-control').hidden = !isShape;
  $('#annotation-outline-style').hidden = isText;
  $('#annotation-shape-type').value = normalizedShapeType(annotation.shapeType);
  const fillHeading = $('#annotation-fill-heading');
  if (fillHeading) fillHeading.textContent = fillBinding?.heading || 'Фон';
  const outlineHeading = $('#annotation-outline-heading');
  if (outlineHeading) outlineHeading.textContent = isMarker ? 'Линия маркера' : 'Обводка';
  $('#annotation-text').value = annotation.text || '';
  $('#annotation-color').value = annotation.color || getAnnotationToolColor(annotation.type, annotation.shapeType);
  if (annotationColorValue) annotationColorValue.textContent = ($('#annotation-color').value || '').toUpperCase();
  $('#annotation-color-label').firstChild.textContent = isText ? 'Цвет текста' : 'Цвет элемента';
  $('#annotation-size-label').firstChild.textContent = 'Размер';
  $('#annotation-size').value = annotation.fontSize || 30;
  $('#annotation-font-family').value = annotation.fontFamily || 'Arial, sans-serif';
  $('#annotation-border-enabled').checked = !!annotation.borderEnabled;
  $('#annotation-border-color').value = annotation.borderColor || annotation.color || getAnnotationToolColor(annotation.type, annotation.shapeType);
  $('#annotation-border-style').value = annotation.borderStyle || 'solid';
  $('#annotation-border-width').value = String(annotation.borderWidth ?? (isArrow || isMarker ? 8 : 2));
  $('#annotation-arrow-start-cap').value = ['none', 'dot', 'arrow'].includes(annotation.startCap) ? annotation.startCap : 'none';
  $('#annotation-arrow-end-cap').value = ['none', 'dot', 'arrow'].includes(annotation.endCap) ? annotation.endCap : 'arrow';
  const fillSettings = getAnnotationFillSettings(annotation);
  $('#annotation-fill-enabled').checked = Boolean(fillSettings?.enabled);
  $('#annotation-fill-color').value = fillSettings?.color || '#E9D5FF';
  if (annotationFillColorValue) annotationFillColorValue.textContent = ($('#annotation-fill-color').value || '').toUpperCase();
  $('#annotation-opacity').value = String(Math.round(Number(annotation.opacity ?? 1) * 100));
  $('#annotation-opacity-value').textContent = `${Math.round(Number(annotation.opacity ?? 1) * 100)}%`;
  syncPropertyChoiceButtons(annotation);
  $('#annotation-bold').setAttribute('aria-pressed', String(annotation.bold !== false));
  $('#annotation-italic').setAttribute('aria-pressed', String(!!annotation.italic));
  $('#annotation-underline').setAttribute('aria-pressed', String(!!annotation.underline));
  $$('[data-text-align]').forEach(button => {
    const active = button.dataset.textAlign === (annotation.textAlign || 'center');
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $$('[data-text-valign]').forEach(button => {
    const active = button.dataset.textValign === (annotation.textVerticalAlign || 'middle');
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  renderVisibleAnnotations();
  if (renderTrack) renderAnnotationTrack();
  syncAllRangeProgress();
}

function updateSelectedAnnotation(patch) {
  const annotation = getAnnotation(selectedAnnotationId);
  if (!annotation) return;
  Object.assign(annotation, patch);
  $('#project-save-state').innerHTML = '<i></i>Есть изменения';
  const videoLimit = getAudioTimelineLimit();
  if (videoLimit < MIN_CLIP_SECONDS) return;
  annotation.start = clamp(Number(annotation.start) || 0, 0, Math.max(0, videoLimit - MIN_CLIP_SECONDS));
  annotation.end = clamp(Number(annotation.end) || videoLimit, annotation.start + MIN_CLIP_SECONDS, videoLimit);
  if (timelinePlayheadTime < annotation.start || timelinePlayheadTime > annotation.end) {
    annotationElements.get(annotation.id)?.setAttribute('data-outside-time', 'true');
  }
  renderVisibleAnnotations();
  renderAnnotationTrack();
  syncPropertyChoiceButtons(annotation);
}

function addAnnotation(event) {
  if (!recordingDuration || video.hidden || !videoContent) {
    toast('Сначала запиши видео, чтобы добавлять элементы.');
    return;
  }
  const rect = annotationLayer.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const x = clamp(((event.clientX - rect.left) / rect.width) * 100, 3, 97);
  const y = clamp(((event.clientY - rect.top) / rect.height) * 100, 5, 95);
  const videoLimit = getAudioTimelineLimit();
  if (videoLimit < MIN_CLIP_SECONDS) return;
  const start = clamp(timelinePlayheadTime || 0, 0, Math.max(0, videoLimit - MIN_CLIP_SECONDS));
  const end = Math.min(videoLimit, start + Math.min(3, Math.max(MIN_CLIP_SECONDS, videoLimit - start)));
  const type = normalizedAnnotationType(activeTool || 'text');
  if (type === 'arrow' || type === 'highlight') return;
  const objectDefaultColor = getAnnotationObjectDefaultColor(type);
  const annotation = {
    id: `annotation-${++annotationSequence}`,
    type,
    text: 'Новый текст',
    x, y, start, end,
    fontSize: 30,
    fontFamily: 'Arial, sans-serif',
    bold: true,
    italic: false,
    underline: false,
    textAlign: 'center',
    color: objectDefaultColor,
    backgroundColor: '#E9D5FF',
    backgroundEnabled: false,
    backgroundOpacity: 0.86,
    backgroundFillStyle: 'solid',
    borderEnabled: ['shape', 'highlight', 'blur'].includes(type),
    borderColor: objectDefaultColor,
    borderStyle: 'solid',
    borderWidth: 2,
    fillEnabled: false,
    fillColor: objectDefaultColor,
    fillOpacity: 0.18,
    fillStyle: 'solid',
    shapeType: type === 'shape' ? 'rectangle' : undefined,
    width: type === 'shape' ? 30 : undefined,
    height: type === 'shape' ? 24 : undefined,
    cornerRadius: type === 'shape' ? 10 : 6,
    opacity: 1,
    textVerticalAlign: 'middle',
  };
  annotations.push(annotation);
  $('#project-save-state').innerHTML = '<i></i>Есть изменения';
  selectAnnotation(annotation.id);
  setTool(null);
  toast(`${annotationLabel(annotation)} добавлен. Режим добавления отключён — выбери инструмент снова для следующего элемента.`);
}

function setTool(button) {
  const requestedTool = button?.dataset?.tool || null;
  // Clicking the currently selected tool again cancels placement mode without
  // changing or deleting any existing annotation.
  activeTool = requestedTool && requestedTool !== activeTool ? requestedTool : null;
  syncAnnotationToolColors();
  $$('[data-tool]').forEach(item => {
    const selected = !!activeTool && item.dataset.tool === activeTool;
    item.classList.toggle('selected', selected);
    item.setAttribute('aria-pressed', String(selected));
  });
  const names = { text: 'Текст', arrow: 'Стрелка', shape: 'Фигура', blur: 'Размытие', highlight: 'Маркер' };
  videoContent?.classList.toggle('is-freehand-tool', activeTool === 'highlight');
  const hint = $('#tool-hint-text');
  if (hint) hint.textContent = activeTool === 'arrow'
    ? 'Стрелка: зажми ЛКМ на видео, протяни линию и отпусти.'
    : activeTool === 'highlight'
      ? 'Маркер: зажми ЛКМ и рисуй произвольную линию прямо на видео.'
      : activeTool
      ? `Выбран инструмент «${names[activeTool] || 'Элемент'}». Нажми на видео, чтобы добавить.`
      : 'Выбери элемент. Текст и фигуру можно разместить кликом, стрелку и маркер — протягиванием мыши.';
}

function seekTo(seconds, pause = false) {
  if (!recordingDuration || !Number.isFinite(seconds)) return;
  const target = normalizeVideoTimelineTime(seconds);
  const segment = findPlayableVideoSegment(target)
    || [...videoSegments].sort((a, b) => a.start - b.start).find(item => Math.abs(item.end - target) < 0.02);
  timelinePlayheadTime = target;
  if (dragPlayhead) dragPlayhead.targetTime = target;
  if (pause) { video.pause(); pauseAudioPlayback(); }
  if (segment) {
    activeVideoSegmentId = segment.id;
    const sourceStart = segment.sourceStart ?? segment.start;
    const sourceTime = clamp(sourceStart + (target - segment.start), sourceStart, segment.sourceEnd ?? segment.end);
    try { video.currentTime = sourceTime; } catch { /* Metadata may still be loading. */ }
  }
  updatePlayhead();
}

function applyRecordedCapture(recording) {
  if (!recording?.path || !video) return;
  if (loadedRecordingPath === recording.path && !video.hidden) return;
  loadedRecordingPath = recording.path;
  const reportedFrameRate = Number(recording.frameRate ?? recording.fps);
  loadedRecordingFrameRate = Number.isFinite(reportedFrameRate) && reportedFrameRate >= 50 ? 60 : 30;
  updateMp4QualityMenu();
  const fileName = String(recording.path).split(/[\\/]/).pop() || 'Запись экрана.mp4';
  $('#capture-app').classList.add('has-recording');
  video.hidden = false;
  videoContent.hidden = false;
  $('#mock-desktop').hidden = true;
  $('.preview-stage')?.classList.add('has-recording');

  const resolution = `${recording.width} × ${recording.height}`;
  recordingDuration = Math.max(0, Number(recording.durationSeconds) || 0);
  deletedTimelineClipHistory.length = 0;
  annotations = [];
  timelineMarkers = [];
  recordedAudioTracks = Array.isArray(recording.audioTracks) ? recording.audioTracks : [];
  initializeAudioEditingState(recordedAudioTracks);
  selectedAudioTrackSource = null;
  selectedMarkerId = null;
  videoSegmentSequence = 1;
  videoSegments = recordingDuration > 0 ? [{ id: `video-segment-${videoSegmentSequence}`, start: 0, end: recordingDuration, sourceStart: 0, sourceEnd: recordingDuration }] : [];
  selectedVideoSegmentId = videoSegments[0]?.id || null;
  selectedTimelineClipKeys.clear();
  activeTimelineClipKey = selectedVideoSegmentId ? timelineClipSelectionKey('video', selectedVideoSegmentId) : null;
  if (selectedVideoSegmentId) selectedTimelineClipKeys.add(activeTimelineClipKey);
  activeVideoSegmentId = selectedVideoSegmentId;
  timelinePlayheadTime = 0;
  timelineZoom = 1;
  annotationElements.clear();
  annotationLayer.replaceChildren();
  selectedAnnotationId = null;
  setPropertyPanelEmpty(true);

  $('#preview-meta').innerHTML = `<span class="live-dot"></span><span>${resolution}</span><span class="meta-separator"></span><span>${loadedRecordingFrameRate} FPS</span>`;
  $('#record-duration').textContent = formatClock(recordingDuration);
  $('#record-resolution').textContent = resolution;
  $('#record-file-name').textContent = fileName;
  $('#record-file-note').textContent = 'Готово к редактированию';
  $('#project-save-state').innerHTML = '<i></i>Изменения в памяти';
  previewSeek.disabled = false;
  previewSeek.value = '0';
  syncPreviewSeekProgress();
  video.addEventListener('loadedmetadata', () => {
    const exactMediaDuration = Number(video.duration);
    if (Number.isFinite(exactMediaDuration) && exactMediaDuration > 0) {
      recordingDuration = exactMediaDuration;
    }
    initializeAudioEditingState(recordedAudioTracks);
    videoSegmentSequence = 1;
    videoSegments = recordingDuration > 0 ? [{ id: `video-segment-${videoSegmentSequence}`, start: 0, end: recordingDuration, sourceStart: 0, sourceEnd: recordingDuration }] : [];
    updateExportButtonStates();
    selectedVideoSegmentId = videoSegments[0]?.id || null;
    selectedTimelineClipKeys.clear();
    activeTimelineClipKey = selectedVideoSegmentId ? timelineClipSelectionKey('video', selectedVideoSegmentId) : null;
    if (activeTimelineClipKey) selectedTimelineClipKeys.add(activeTimelineClipKey);
    activeVideoSegmentId = selectedVideoSegmentId;
    timelinePlayheadTime = 0;
    updateExportButtonStates();
    $('#record-duration').textContent = formatClock(recordingDuration);
    updateVideoContentSize();
    updateTimelineGeometry();
    updatePlayhead();
    video.currentTime = 0;
  }, { once: true });
  video.crossOrigin = 'anonymous';
  video.src = convertFileSrc(recording.path);
  video.load();
  updateExportButtonStates();
  toast(recording.audioWarning ? `Видео сохранено, но звук записан не полностью: ${recording.audioWarning}` : 'Видео готово к редактированию. Выбери инструмент, чтобы добавить элемент.');
}

$('#copy-gif-button')?.addEventListener('click', copyEditedGif);
$('#export-mp4-button')?.addEventListener('click', exportEditedMp4);
$('#mp4-quality-toggle')?.addEventListener('click', () => {
  const menu = $('#mp4-quality-menu');
  setMp4QualityMenuOpen(Boolean(menu?.hidden));
});
$('#mp4-quality-menu')?.addEventListener('click', event => {
  const qualityOption = event.target.closest('[data-mp4-quality]');
  if (!qualityOption || !MP4_QUALITY_PRESETS[qualityOption.dataset.mp4Quality]) return;
  selectedMp4Quality = qualityOption.dataset.mp4Quality;
  updateMp4QualityMenu();
  setMp4QualityMenuOpen(false);
  $('#mp4-quality-toggle')?.focus();
});
document.addEventListener('pointerdown', event => {
  const control = $('#mp4-export-control');
  if (control && !control.contains(event.target)) setMp4QualityMenuOpen(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (!$('#mp4-quality-menu')?.hidden) {
    setMp4QualityMenuOpen(false);
    $('#mp4-quality-toggle')?.focus();
  }
});
updateMp4QualityMenu();

// Toolbar and window actions.
$('#capture-app').addEventListener('click', async event => {
  const tool = event.target.closest('[data-tool]');
  if (tool) {
    setTool(tool);
    return;
  }
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action === 'close') {
    await closeWindow();
    return;
  }
  if (action === 'settings') {
    try { await invoke('open_main_settings'); }
    catch (error) { toast(`Не удалось открыть настройки: ${error?.message || error}`); }
  }
});

// Arrow and freehand-marker creation use pointer drags: press, draw, release.
function annotationPointFromClient(clientX, clientY, rect = annotationLayer.getBoundingClientRect()) {
  return {
    x: clamp(((clientX - rect.left) / Math.max(1, rect.width)) * 100, 0, 100),
    y: clamp(((clientY - rect.top) / Math.max(1, rect.height)) * 100, 0, 100),
  };
}

videoContent?.addEventListener('pointerdown', event => {
  if (!['arrow', 'highlight'].includes(activeTool) || event.button !== 0) return;
  if (event.target.closest('.annotation-item') && activeTool !== 'highlight') return;
  if (!recordingDuration || video.hidden) {
    toast('Сначала запиши видео, чтобы добавлять элементы.');
    return;
  }
  const rect = annotationLayer.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  event.preventDefault();
  event.stopPropagation();
  const point = annotationPointFromClient(event.clientX, event.clientY, rect);
  const videoLimit = getAudioTimelineLimit();
  if (videoLimit < MIN_CLIP_SECONDS) return;
  const start = clamp(timelinePlayheadTime || 0, 0, Math.max(0, videoLimit - MIN_CLIP_SECONDS));
  const end = Math.min(videoLimit, start + Math.min(3, Math.max(MIN_CLIP_SECONDS, videoLimit - start)));
  if (activeTool === 'highlight') {
    const annotation = {
      id: `annotation-${++annotationSequence}`,
      type: 'highlight',
      points: [point, { ...point }],
      start, end,
      borderEnabled: true,
      borderColor: getAnnotationObjectDefaultColor('highlight'),
      borderStyle: 'solid',
      borderWidth: 8,
      opacity: 0.3,
    };
    annotations.push(annotation);
    dragMarkerDraw = { id: annotation.id, pointerId: event.pointerId, rect };
  } else {
    const annotation = {
      id: `annotation-${++annotationSequence}`,
      type: 'arrow',
      start, end,
      startX: point.x, startY: point.y,
      endX: point.x, endY: point.y,
      borderEnabled: true,
      borderColor: getAnnotationObjectDefaultColor('arrow'),
      borderStyle: 'solid',
      borderWidth: 8,
      startCap: 'none',
      endCap: 'arrow',
      opacity: 1,
    };
    annotations.push(annotation);
    dragArrowCreate = { id: annotation.id, pointerId: event.pointerId, rect };
  }
  suppressNextAnnotationClick = true;
  videoContent.setPointerCapture?.(event.pointerId);
  renderVisibleAnnotations();
});

syncAnnotationToolColors();

// Clicking ordinary text/shape tools places them; the arrow tool is drag-only.
videoContent?.addEventListener('click', event => {
  if (suppressNextAnnotationClick) {
    suppressNextAnnotationClick = false;
    event.preventDefault();
    return;
  }
  if (event.target.closest('.annotation-item')) return;
  if (activeTool === 'arrow' || activeTool === 'highlight') return;
  if (activeTool) {
    addAnnotation(event);
    return;
  }
  if (selectedTimelineClipKeys.size || selectedAnnotationId) {
    selectedTimelineClipKeys.clear();
    activeTimelineClipKey = null;
    selectedAnnotationId = null;
    selectedVideoSegmentId = null;
    selectedAudioClipId = null;
    selectedAudioTrackSource = null;
    setPropertyPanelEmpty(true);
    syncTimelineClipSelectionClasses();
    renderVisibleAnnotations();
  }
});

annotationLayer?.addEventListener('click', event => {
  const element = event.target.closest('.annotation-item');
  if (!element || suppressNextAnnotationClick) return;
  const id = element.dataset.annotationId;
  if (!id || !getAnnotation(id)) return;
  if (event.detail === 0 && selectedAnnotationId !== id) selectAnnotation(id);
  event.stopPropagation();
});

annotationLayer?.addEventListener('pointerdown', event => {
  if (activeTool === 'highlight') return;
  const element = event.target.closest('.annotation-item');
  if (!element) return;
  event.preventDefault();
  event.stopPropagation();
  const id = element.dataset.annotationId;
  const selection = updateTimelineClipSelection('annotation', id, event);
  if (selection.additive) return;
  const annotation = getAnnotation(id);
  if (!annotation) return;
  const layerRect = annotationLayer.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  const arrowEndpoint = event.target.closest('[data-arrow-endpoint]');
  if (arrowEndpoint && annotation.type === 'arrow') {
    dragArrowEndpoint = {
      id, pointerId: event.pointerId, endpoint: arrowEndpoint.dataset.arrowEndpoint,
      startX: event.clientX, startY: event.clientY,
      startXValue: annotation.startX, startYValue: annotation.startY,
      endXValue: annotation.endX, endYValue: annotation.endY,
      layerRect,
    };
    arrowEndpoint.setPointerCapture?.(event.pointerId);
    return;
  }
  if (annotation.type === 'highlight') {
    const points = Array.isArray(annotation.points) ? annotation.points.map(point => ({ x: point.x, y: point.y })) : [];
    if (!points.length) return;
    dragAnnotation = {
      id, kind: 'marker', pointerId: event.pointerId,
      startX: event.clientX, startY: event.clientY,
      points, rect: layerRect,
    };
    event.target.setPointerCapture?.(event.pointerId);
    return;
  }
  const resizeHandle = event.target.closest('.annotation-resize-handle');
  if (resizeHandle && annotation.type !== 'arrow') {
    dragAnnotationResize = {
      id, pointerId: event.pointerId, corner: resizeHandle.dataset.resizeHandle,
      startX: event.clientX, startY: event.clientY,
      x: annotation.x, y: annotation.y,
      width: (elementRect.width / Math.max(1, layerRect.width)) * 100,
      height: (elementRect.height / Math.max(1, layerRect.height)) * 100,
      layerRect,
    };
    resizeHandle.setPointerCapture?.(event.pointerId);
    return;
  }
  if (annotation.type === 'arrow') {
    dragAnnotation = {
      id, kind: 'arrow', pointerId: event.pointerId,
      startX: event.clientX, startY: event.clientY, rect: layerRect,
      startXValue: annotation.startX, startYValue: annotation.startY,
      endXValue: annotation.endX, endYValue: annotation.endY,
    };
    const arrowSvg = element.querySelector('.annotation-arrow-svg');
    (arrowSvg || event.target).setPointerCapture?.(event.pointerId);
    return;
  }
  dragAnnotation = { id, kind: 'move', pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: annotation.x, y: annotation.y, rect: layerRect };
  element.setPointerCapture?.(event.pointerId);
});

function secondsFromTimelineClientX(clientX) {
  if (!timelineStage) return 0;
  const rect = timelineStage.getBoundingClientRect();
  return clamp((clientX - rect.left - TIMELINE_LABEL_WIDTH) / Math.max(1, timelinePixelsPerSecond), 0, getTimelineDuration());
}

function setTimelineTool(tool) {
  timelineTool = ['select', 'marker', 'razor'].includes(tool) ? tool : 'select';
  timelineStage.dataset.mode = timelineTool;
  $$('[data-timeline-tool]').forEach(button => {
    const selected = button.dataset.timelineTool === timelineTool;
    button.classList.toggle('is-active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  if (timelineTool === 'marker') toast('Режим маркера: нажми на линейку, чтобы поставить метку.');
  else if (timelineTool === 'razor') toast('Режим «Разрезать»: нажми на видеоклип или аудиоклип в точке разреза.');
}

function setTimelineZoom(nextZoom, anchorClientX = null) {
  if (!timelineViewport || !recordingDuration) return;
  const viewportRect = timelineViewport.getBoundingClientRect();
  const anchorX = anchorClientX === null
    ? timelineViewport.clientWidth / 2
    : anchorClientX - viewportRect.left;
  const contentTime = clamp(
    (timelineViewport.scrollLeft + anchorX - TIMELINE_LABEL_WIDTH) / Math.max(1, timelinePixelsPerSecond),
    0,
    getTimelineDuration(),
  );
  timelineZoom = clamp(nextZoom, MIN_TIMELINE_ZOOM, MAX_TIMELINE_ZOOM);
  updateTimelineGeometry({ anchorClientX: viewportRect.left + anchorX, anchorTime: contentTime });
}

function addTimelineMarker(time) {
  if (!recordingDuration) return;
  const marker = { id: `marker-${Date.now()}-${timelineMarkers.length + 1}`, time: clamp(time, 0, recordingDuration), label: `Маркер ${timelineMarkers.length + 1}` };
  timelineMarkers.push(marker);
  selectedMarkerId = marker.id;
  markProjectChanged();
  renderTimelineMarkers();
  seekTo(marker.time, true);
  toast(`${marker.label} установлен: ${formatClock(marker.time, true)}`);
}

function syncTimelineWidthForCurrentContent() {
  if (!timelineStage) return;
  const duration = getTimelineDuration();
  const nextWidth = Math.max(160, duration * timelinePixelsPerSecond);
  if (nextWidth <= timelineContentWidth + 1) return;
  timelineContentWidth = nextWidth;
  timelineStage.style.width = `${TIMELINE_LABEL_WIDTH + timelineContentWidth}px`;
  timelineStage.style.setProperty('--timeline-content-width', `${timelineContentWidth}px`);
  const videoTrackContent = $('#video-track-content');
  if (videoTrackContent) videoTrackContent.style.width = `${timelineContentWidth}px`;
  if (videoClip) videoClip.style.width = `${Math.max(1, recordingDuration * timelinePixelsPerSecond)}px`;
  [annotationTracks, audioTracksElement].filter(Boolean).forEach(root => {
    $$('.track-content', root).forEach(track => { track.style.width = `${timelineContentWidth}px`; });
  });
  if (timelineRulerElement) timelineRulerElement.style.width = `${timelineContentWidth}px`;
}

const timelineRulerElement = $('#timeline-ruler');

function findNearestFreeVideoStart(requestedStart, duration, movingId) {
  const others = videoSegments.filter(segment => segment.id !== movingId).sort((a, b) => a.start - b.start);
  const limit = getTimelineMoveLimit();
  const gaps = [];
  let cursor = 0;
  for (const segment of others) {
    if (segment.start - cursor >= duration - 0.001) gaps.push([cursor, segment.start - duration]);
    cursor = Math.max(cursor, segment.end);
  }
  if (limit - cursor >= duration - 0.001) gaps.push([cursor, limit - duration]);
  if (!gaps.length) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const [min, max] of gaps) {
    const candidate = clamp(requestedStart, min, Math.max(min, max));
    const distance = Math.abs(candidate - requestedStart);
    if (distance < bestDistance) { best = candidate; bestDistance = distance; }
  }
  return best;
}

function updateVideoSegmentDuringDrag() {
  if (!dragVideoSegment) return;
  const segment = videoSegments.find(item => item.id === dragVideoSegment.id);
  if (!segment) return;
  const drag = dragVideoSegment;
  const delta = (drag.lastX - drag.startX) / Math.max(1, timelinePixelsPerSecond);
  const siblings = videoSegments.filter(item => item.id !== segment.id);
  const previousEnd = siblings
    .filter(item => item.end <= drag.start + 0.001)
    .reduce((max, item) => Math.max(max, item.end), 0);
  const nextStart = siblings
    .filter(item => item.start >= drag.end - 0.001)
    .reduce((min, item) => Math.min(min, item.start), getTimelineMoveLimit());

  if (drag.edge === 'move') {
    const duration = drag.end - drag.start;
    const requestedStart = drag.start + delta;
    const nextPosition = findNearestFreeVideoStart(requestedStart, duration, segment.id);
    if (nextPosition === null) return;
    segment.start = nextPosition;
    segment.end = nextPosition + duration;
  } else if (drag.edge === 'start') {
    const sourceStart = drag.sourceStart;
    const earliestFromSource = drag.start - sourceStart;
    const minStart = Math.max(previousEnd, earliestFromSource, 0);
    const nextPosition = clamp(drag.start + delta, minStart, drag.end - MIN_CLIP_SECONDS);
    segment.start = nextPosition;
    segment.end = drag.end;
    segment.sourceStart = clamp(sourceStart + (nextPosition - drag.start), 0, drag.sourceEnd - MIN_CLIP_SECONDS);
    segment.sourceEnd = drag.sourceEnd;
  } else if (drag.edge === 'end') {
    const sourceEnd = drag.sourceEnd;
    const latestFromSource = drag.end + (recordingDuration - sourceEnd);
    const maxEnd = Math.min(nextStart, latestFromSource, getTimelineMoveLimit());
    const nextPosition = clamp(drag.end + delta, drag.start + MIN_CLIP_SECONDS, maxEnd);
    segment.start = drag.start;
    segment.end = nextPosition;
    segment.sourceStart = drag.sourceStart;
    segment.sourceEnd = clamp(sourceEnd + (nextPosition - drag.end), drag.sourceStart + MIN_CLIP_SECONDS, recordingDuration);
  }

  const clip = videoSegmentsLayer?.querySelector(`[data-video-segment-id="${CSS.escape(segment.id)}"]`);
  if (clip) {
    clip.style.left = `${segment.start * timelinePixelsPerSecond}px`;
    clip.style.width = `${Math.max(2, (segment.end - segment.start) * timelinePixelsPerSecond)}px`;
    clip.title = `Середина — переместить · Края — изменить длительность · ${formatClock(segment.start, true)} – ${formatClock(segment.end, true)} · Delete — удалить`;
    const name = $('.video-segment-name', clip);
    if (name) name.textContent = $('#record-file-name')?.textContent || 'Запись экрана';
  }
  const actualChange = drag.edge === 'move'
    ? Math.abs(segment.start - drag.start)
    : Math.max(Math.abs(segment.start - drag.start), Math.abs(segment.end - drag.end));
  if (actualChange > 0.02) drag.moved = true;
  syncTimelineWidthForCurrentContent();
  // Keep preview duration and seek progress synchronized while the user drags
  // either edge, rather than waiting until pointerup.
  updatePlayhead({ renderAnnotations: false });
}

function updateClipDuringDrag() {
  if (!dragTimelineClip) return;
  const annotation = getAnnotation(dragTimelineClip.id);
  if (!annotation) return;
  const delta = (dragTimelineClip.lastX - dragTimelineClip.startX) / Math.max(1, timelinePixelsPerSecond);
  const videoLimit = getAudioTimelineLimit();
  if (videoLimit < MIN_CLIP_SECONDS) return;
  const duration = Math.min(dragTimelineClip.end - dragTimelineClip.start, videoLimit);
  if (dragTimelineClip.edge === 'move') {
    annotation.start = clamp(dragTimelineClip.start + delta, 0, Math.max(0, videoLimit - duration));
    annotation.end = annotation.start + duration;
  } else if (dragTimelineClip.edge === 'start') {
    annotation.end = Math.min(annotation.end, videoLimit);
    annotation.start = clamp(dragTimelineClip.start + delta, 0, annotation.end - MIN_CLIP_SECONDS);
  } else if (dragTimelineClip.edge === 'end') {
    annotation.start = clamp(annotation.start, 0, Math.max(0, videoLimit - MIN_CLIP_SECONDS));
    annotation.end = clamp(dragTimelineClip.end + delta, annotation.start + MIN_CLIP_SECONDS, videoLimit);
  }
  updateAnnotationClipGeometry(annotation);
  renderVisibleAnnotations();
}

videoSegmentsLayer?.addEventListener('pointerdown', event => {
  const clip = event.target.closest('.video-segment');
  if (!clip || event.button !== 0 || !recordingDuration) return;
  const time = secondsFromTimelineClientX(event.clientX);
  const segment = videoSegments.find(item => item.id === clip.dataset.videoSegmentId);
  if (!segment) return;
  if (timelineTool === 'razor') {
    event.preventDefault();
    event.stopPropagation();
    splitVideoSegmentAt(time);
    return;
  }
  if (timelineTool !== 'select') return;
  const selection = updateTimelineClipSelection('video', segment.id, event);
  event.preventDefault();
  event.stopPropagation();
  video.pause();
  if (selection.additive) return;
  activeVideoSegmentId = segment.id;

  const edgeElement = event.target.closest('[data-video-edge]');
  const edge = edgeElement?.dataset.videoEdge || 'move';
  if (edge === 'move') {
    timelinePlayheadTime = clamp(time, segment.start, segment.end);
    seekTo(timelinePlayheadTime, true);
  }
  clip.classList.add('dragging');
  clip.setPointerCapture?.(event.pointerId);
  dragVideoSegment = {
    id: segment.id,
    edge,
    pointerId: event.pointerId,
    startX: event.clientX,
    lastX: event.clientX,
    start: segment.start,
    end: segment.end,
    sourceStart: segment.sourceStart ?? segment.start,
    sourceEnd: segment.sourceEnd ?? segment.end,
    clickTime: time,
    moved: false,
  };
});

annotationTracks?.addEventListener('pointerdown', event => {
  const clip = event.target.closest('.annotation-clip');
  if (!clip || timelineTool !== 'select' || event.button !== 0) return;
  const id = clip.dataset.annotationId;
  const annotation = getAnnotation(id);
  if (!annotation) return;
  const selection = updateTimelineClipSelection('annotation', id, event);
  event.preventDefault();
  if (selection.additive) return;
  const edgeElement = event.target.closest('[data-clip-edge]');
  const edge = edgeElement?.dataset.clipEdge || 'move';
  clip.classList.add('dragging');
  clip.setPointerCapture?.(event.pointerId);
  dragTimelineClip = {
    id, edge, pointerId: event.pointerId, startX: event.clientX, lastX: event.clientX,
    start: annotation.start, end: annotation.end, moved: false,
  };
});

function startPlayheadDrag(event) {
  if (!recordingDuration || event.button !== 0) return;
  event.preventDefault();
  video.pause();
  dragPlayhead = { pointerId: event.pointerId, targetTime: secondsFromTimelineClientX(event.clientX) };
  timelineViewport?.setPointerCapture?.(event.pointerId);
  seekTo(dragPlayhead.targetTime);
}

$('#playhead-handle')?.addEventListener('pointerdown', startPlayheadDrag);

audioTracksElement?.addEventListener('pointerdown', event => {
  const muteButton = event.target.closest('.audio-track-mute');
  const volumeSlider = event.target.closest('.audio-track-volume');
  if (muteButton || volumeSlider) return;
  const clipElement = event.target.closest('.audio-track-clip');
  if (!clipElement || event.button !== 0) return;
  const clip = audioClips.find(item => item.id === clipElement.dataset.audioClipId);
  if (!clip) return;
  const time = secondsFromTimelineClientX(event.clientX);
  if (timelineTool === 'razor') {
    event.preventDefault();
    event.stopPropagation();
    splitAudioClipAt(time, clip.source);
    return;
  }
  if (timelineTool !== 'select') return;
  const selection = updateTimelineClipSelection('audio', clip.id, event);
  event.preventDefault();
  event.stopPropagation();
  video.pause();
  if (selection.additive) return;
  clipElement.classList.add('dragging');
  const edgeElement = event.target.closest('[data-audio-edge]');
  const edge = edgeElement?.dataset.audioEdge || 'move';
  if (edge === 'move') seekTo(clamp(time, clip.start, clip.end), true);
  clipElement.setPointerCapture?.(event.pointerId);
  dragAudioClip = {
    id: clip.id,
    source: clip.source,
    edge,
    pointerId: event.pointerId,
    startX: event.clientX,
    lastX: event.clientX,
    start: clip.start,
    end: clip.end,
    sourceStart: clip.sourceStart,
    sourceEnd: clip.sourceEnd,
    clickTime: time,
    moved: false,
  };
});

audioTracksElement?.addEventListener('click', event => {
  const muteButton = event.target.closest('.audio-track-mute');
  if (muteButton) {
    event.preventDefault();
    event.stopPropagation();
    const source = muteButton.dataset.audioMuteSource;
    const settings = getAudioTrackSettings(source);
    settings.muted = !settings.muted;
    const audio = audioPlaybackElements.get(source);
    if (audio) audio.muted = settings.muted;
    markProjectChanged();
    renderAudioTracks();
    syncAudioPlayback(true);
    return;
  }
});

audioTracksElement?.addEventListener('input', event => {
  const slider = event.target.closest('.audio-track-volume');
  if (!slider) return;
  const source = slider.dataset.audioVolumeSource;
  const settings = getAudioTrackSettings(source);
  syncRangeProgress(slider);
  settings.volume = clamp(Number(slider.value) / 100, 0, 1);
  slider.title = `Громкость «${source === 'system' ? 'Системный звук' : 'Микрофон'}»: ${slider.value}%`;
  const audio = audioPlaybackElements.get(source);
  if (audio) audio.volume = settings.volume;
  syncAudioPlayback();
  markProjectChanged();
});

timelineStage?.addEventListener('pointerdown', event => {
  if (!recordingDuration || event.button !== 0) return;
  if (event.target.closest('.annotation-clip, .video-segment, .audio-track-clip, .timeline-marker, .playhead-handle')) return;
  if (event.target.closest('.track-label')) return;
  if (event.target.closest('#timeline-ruler') && timelineTool === 'marker') {
    event.preventDefault();
    addTimelineMarker(secondsFromTimelineClientX(event.clientX));
    return;
  }
  if (event.target.closest('#timeline-ruler') || event.target.closest('.track-content')) {
    startPlayheadDrag(event);
  }
});

timelineViewport?.addEventListener('pointerdown', event => {
  if (event.button !== 1 || !recordingDuration) return;
  event.preventDefault();
  dragTimelineZoom = { pointerId: event.pointerId, startY: event.clientY, startZoom: timelineZoom, anchorX: event.clientX };
  timelineViewport.setPointerCapture?.(event.pointerId);
  timelineViewport.classList.add('is-zoom-dragging');
});

timelineViewport?.addEventListener('scroll', () => updatePlayhead({ renderAnnotations: false }), { passive: true });

timelineViewport?.addEventListener('wheel', event => {
  if (!recordingDuration) return;
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault();
    setTimelineZoom(timelineZoom * Math.exp(-event.deltaY * 0.002), event.clientX);
    return;
  }
  if (event.shiftKey) {
    event.preventDefault();
    const horizontalDelta = event.deltaY || event.deltaX;
    if (horizontalDelta) timelineViewport.scrollLeft += horizontalDelta;
    return;
  }
  // Leave vertical scrolling to the native scroll container. Block unmodified
  // trackpad horizontal gestures so only Shift+wheel can move the timeline sideways.
  if (event.deltaX !== 0) {
    event.preventDefault();
    if (event.deltaY !== 0) timelineViewport.scrollTop += event.deltaY;
  }
}, { passive: false });

document.addEventListener('pointermove', event => {
  if (dragMarkerDraw && event.pointerId === dragMarkerDraw.pointerId) {
    const annotation = getAnnotation(dragMarkerDraw.id);
    if (annotation) {
      const point = annotationPointFromClient(event.clientX, event.clientY, dragMarkerDraw.rect);
      const points = Array.isArray(annotation.points) ? annotation.points : (annotation.points = []);
      const previous = points[points.length - 1];
      const dx = ((point.x - previous.x) / 100) * dragMarkerDraw.rect.width;
      const dy = ((point.y - previous.y) / 100) * dragMarkerDraw.rect.height;
      if (Math.hypot(dx, dy) >= 1.25) {
        points.push(point);
        renderVisibleAnnotations();
      }
    }
  }
  if (dragArrowCreate && event.pointerId === dragArrowCreate.pointerId) {
    const annotation = getAnnotation(dragArrowCreate.id);
    if (annotation) {
      const point = annotationPointFromClient(event.clientX, event.clientY, dragArrowCreate.rect);
      annotation.endX = point.x;
      annotation.endY = point.y;
      renderVisibleAnnotations();
    }
  }
  if (dragArrowEndpoint && event.pointerId === dragArrowEndpoint.pointerId) {
    const drag = dragArrowEndpoint;
    const annotation = getAnnotation(drag.id);
    if (annotation && drag.layerRect.width && drag.layerRect.height) {
      const point = annotationPointFromClient(event.clientX, event.clientY, drag.layerRect);
      if (drag.endpoint === 'start') {
        annotation.startX = point.x;
        annotation.startY = point.y;
      } else {
        annotation.endX = point.x;
        annotation.endY = point.y;
      }
      renderVisibleAnnotations();
    }
  }
  if (dragPlayhead && event.pointerId === dragPlayhead.pointerId) {
    const viewportRect = timelineViewport.getBoundingClientRect();
    if (event.clientX > viewportRect.right - 18) timelineViewport.scrollLeft += 14;
    else if (event.clientX < viewportRect.left + 18) timelineViewport.scrollLeft = Math.max(0, timelineViewport.scrollLeft - 14);
    seekTo(secondsFromTimelineClientX(event.clientX));
  }
  if (dragTimelineZoom && event.pointerId === dragTimelineZoom.pointerId) {
    const deltaY = event.clientY - dragTimelineZoom.startY;
    setTimelineZoom(dragTimelineZoom.startZoom * Math.exp(-deltaY * 0.008), dragTimelineZoom.anchorX);
  }
  if (dragTimelineClip && event.pointerId === dragTimelineClip.pointerId) {
    dragTimelineClip.lastX = event.clientX;
    if (Math.abs(dragTimelineClip.lastX - dragTimelineClip.startX) > 2) dragTimelineClip.moved = true;
    updateClipDuringDrag();
  }
  if (dragVideoSegment && event.pointerId === dragVideoSegment.pointerId) {
    dragVideoSegment.lastX = event.clientX;
    const viewportRect = timelineViewport.getBoundingClientRect();
    if (event.clientX > viewportRect.right - 18) timelineViewport.scrollLeft += 12;
    else if (event.clientX < viewportRect.left + 18) timelineViewport.scrollLeft = Math.max(0, timelineViewport.scrollLeft - 12);
    updateVideoSegmentDuringDrag();
  }
  if (dragAudioClip && event.pointerId === dragAudioClip.pointerId) {
    dragAudioClip.lastX = event.clientX;
    const viewportRect = timelineViewport.getBoundingClientRect();
    if (event.clientX > viewportRect.right - 18) timelineViewport.scrollLeft += 12;
    else if (event.clientX < viewportRect.left + 18) timelineViewport.scrollLeft = Math.max(0, timelineViewport.scrollLeft - 12);
    updateAudioClipDuringDrag();
  }
  if (dragAnnotationResize && event.pointerId === dragAnnotationResize.pointerId) {
    const drag = dragAnnotationResize;
    const annotation = getAnnotation(drag.id);
    if (!annotation || !drag.layerRect.width || !drag.layerRect.height) return;
    const dx = ((event.clientX - drag.startX) / drag.layerRect.width) * 100;
    const dy = ((event.clientY - drag.startY) / drag.layerRect.height) * 100;
    const west = drag.corner.includes('w');
    const north = drag.corner.includes('n');
    const width = clamp(drag.width + (west ? -dx : dx), 2, 100);
    const height = clamp(drag.height + (north ? -dy : dy), 2, 100);
    const actualDx = width - drag.width;
    const actualDy = height - drag.height;
    annotation.width = width;
    annotation.height = height;
    annotation.x = drag.x + (west ? -actualDx / 2 : actualDx / 2);
    annotation.y = drag.y + (north ? -actualDy / 2 : actualDy / 2);
    const element = annotationElements.get(annotation.id);
    if (element) {
      element.style.width = `${width}%`;
      element.style.height = `${height}%`;
      element.style.left = `${annotation.x}%`;
      element.style.top = `${annotation.y}%`;
      element.classList.add('has-custom-size');
      if (annotation.type === 'shape') ensureAnnotationElement(annotation);
    }
  }
  if (dragAnnotation && event.pointerId === dragAnnotation.pointerId) {
    const drag = dragAnnotation;
    const annotation = getAnnotation(drag.id);
    if (!annotation || !drag.rect.width || !drag.rect.height) return;
    if (drag.kind === 'arrow') {
      let dx = ((event.clientX - drag.startX) / drag.rect.width) * 100;
      let dy = ((event.clientY - drag.startY) / drag.rect.height) * 100;
      const minX = Math.min(drag.startXValue, drag.endXValue);
      const maxX = Math.max(drag.startXValue, drag.endXValue);
      const minY = Math.min(drag.startYValue, drag.endYValue);
      const maxY = Math.max(drag.startYValue, drag.endYValue);
      dx = clamp(dx, -minX, 100 - maxX);
      dy = clamp(dy, -minY, 100 - maxY);
      annotation.startX = drag.startXValue + dx;
      annotation.endX = drag.endXValue + dx;
      annotation.startY = drag.startYValue + dy;
      annotation.endY = drag.endYValue + dy;
      renderVisibleAnnotations();
      return;
    }
    if (drag.kind === 'marker') {
      const rawDx = ((event.clientX - drag.startX) / drag.rect.width) * 100;
      const rawDy = ((event.clientY - drag.startY) / drag.rect.height) * 100;
      const minX = Math.min(...drag.points.map(point => point.x));
      const maxX = Math.max(...drag.points.map(point => point.x));
      const minY = Math.min(...drag.points.map(point => point.y));
      const maxY = Math.max(...drag.points.map(point => point.y));
      const dx = clamp(rawDx, -minX, 100 - maxX);
      const dy = clamp(rawDy, -minY, 100 - maxY);
      annotation.points = drag.points.map(point => ({ x: point.x + dx, y: point.y + dy }));
      renderVisibleAnnotations();
      return;
    }
    // Do not clamp the object's centre at the canvas edge. Let it move outside
    // on both sides instead of reflowing/wrapping text near the right edge.
    annotation.x = clamp(drag.x + ((event.clientX - drag.startX) / drag.rect.width) * 100, -100, 200);
    annotation.y = clamp(drag.y + ((event.clientY - drag.startY) / drag.rect.height) * 100, -100, 200);
    const element = annotationElements.get(annotation.id);
    if (element) { element.style.left = `${annotation.x}%`; element.style.top = `${annotation.y}%`; }
  }

});

function finishPointerInteraction(event) {
  if (dragMarkerDraw && event.pointerId === dragMarkerDraw.pointerId) {
    const drag = dragMarkerDraw;
    dragMarkerDraw = null;
    const annotation = getAnnotation(drag.id);
    if (event.type === 'pointercancel' || !annotation) {
      annotations = annotations.filter(item => item.id !== drag.id);
      annotationElements.get(drag.id)?.remove();
      annotationElements.delete(drag.id);
      renderVisibleAnnotations();
    } else {
      markProjectChanged();
      selectAnnotation(drag.id);
      renderAnnotationTrack();
      setTool(null);
      toast('Маркер добавлен. Выбери его линию, чтобы переместить, или настрой цвет и толщину.');
    }
    suppressNextAnnotationClick = event.type === 'pointerup';
    if (suppressNextAnnotationClick) setTimeout(() => { suppressNextAnnotationClick = false; }, 0);
  }
  if (dragArrowCreate && event.pointerId === dragArrowCreate.pointerId) {
    const drag = dragArrowCreate;
    dragArrowCreate = null;
    const annotation = getAnnotation(drag.id);
    if (event.type === 'pointercancel' || !annotation) {
      annotations = annotations.filter(item => item.id !== drag.id);
      annotationElements.get(drag.id)?.remove();
      annotationElements.delete(drag.id);
      renderVisibleAnnotations();
    } else {
      const dx = ((annotation.endX - annotation.startX) / 100) * drag.rect.width;
      const dy = ((annotation.endY - annotation.startY) / 100) * drag.rect.height;
      if (Math.hypot(dx, dy) < 6) {
        annotations = annotations.filter(item => item.id !== drag.id);
        annotationElements.get(drag.id)?.remove();
        annotationElements.delete(drag.id);
        renderVisibleAnnotations();
        toast('Чтобы создать стрелку, протяни ЛКМ хотя бы на несколько пикселей.');
      } else {
        markProjectChanged();
        selectAnnotation(drag.id);
        renderAnnotationTrack();
        setTool(null);
        toast('Стрелка добавлена. Перетаскивай её концы, чтобы изменить направление и длину.');
      }
    }
    suppressNextAnnotationClick = event.type === 'pointerup';
    if (suppressNextAnnotationClick) setTimeout(() => { suppressNextAnnotationClick = false; }, 0);
  }
  if (dragArrowEndpoint && event.pointerId === dragArrowEndpoint.pointerId) {
    const drag = dragArrowEndpoint;
    dragArrowEndpoint = null;
    const annotation = getAnnotation(drag.id);
    if (annotation && event.type === 'pointercancel') {
      annotation.startX = drag.startXValue;
      annotation.startY = drag.startYValue;
      annotation.endX = drag.endXValue;
      annotation.endY = drag.endYValue;
    } else if (annotation) {
      markProjectChanged();
      renderAnnotationTrack();
    }
    renderVisibleAnnotations();
  }
  if (dragPlayhead && event.pointerId === dragPlayhead.pointerId) { dragPlayhead = null; updatePlayhead(); }
  if (dragTimelineZoom && event.pointerId === dragTimelineZoom.pointerId) {
    dragTimelineZoom = null;
    timelineViewport?.classList.remove('is-zoom-dragging');
  }
  if (dragAudioClip && event.pointerId === dragAudioClip.pointerId) {
    const drag = dragAudioClip;
    dragAudioClip = null;
    const clip = audioClips.find(item => item.id === drag.id);
    if (clip) {
      if (event.type === 'pointercancel') {
        clip.start = drag.start; clip.end = drag.end;
        clip.sourceStart = drag.sourceStart; clip.sourceEnd = drag.sourceEnd;
      } else if (drag.moved) {
        markProjectChanged();
      } else if (drag.edge === 'move') {
        seekTo(clamp(drag.clickTime, clip.start, clip.end), true);
      }
      renderAudioTracks();
      syncAudioPlayback(true);
    }
  }
  if (dragVideoSegment && event.pointerId === dragVideoSegment.pointerId) {
    const drag = dragVideoSegment;
    dragVideoSegment = null;
    const segment = videoSegments.find(item => item.id === drag.id);
    if (segment) {
      videoSegments.sort((a, b) => a.start - b.start);
      if (drag.moved) {
        activeVideoSegmentId = segment.id;
        if (drag.edge === 'move') {
          timelinePlayheadTime = segment.start;
          seekTo(segment.start, true);
          toast(`Видеофрагмент перемещён на ${formatClock(segment.start, true)}.`);
        } else {
          const playheadWithinClip = clamp(timelinePlayheadTime, segment.start, segment.end);
          if (Math.abs(playheadWithinClip - timelinePlayheadTime) > 0.01) {
            timelinePlayheadTime = playheadWithinClip;
            seekTo(playheadWithinClip, true);
          }
          toast(`Длительность фрагмента изменена: ${formatClock(segment.end - segment.start, true)}.`);
        }
        markProjectChanged();
      } else if (drag.edge === 'move') {
        seekTo(clamp(drag.clickTime, segment.start, segment.end), true);
      }
    }
    updateTimelineGeometry();
    updateExportButtonStates();
  }
  if (dragTimelineClip && event.pointerId === dragTimelineClip.pointerId) {
    const drag = dragTimelineClip;
    const annotation = getAnnotation(drag.id);
    dragTimelineClip = null;
    if (annotation) {
      if (!drag.moved && drag.edge === 'move') seekTo(annotation.start, true);
      markProjectChanged();
    }
    renderAnnotationTrack();
    renderVisibleAnnotations();
    updatePlayhead();
    if (annotation && drag.moved) {
      console.info(`[microRecord][ANNOTATION_TIMELINE] id=${annotation.id}; start=${annotation.start.toFixed(3)}s; end=${annotation.end.toFixed(3)}s; playhead=${timelinePlayheadTime.toFixed(3)}s; visible=${isAnnotationVisibleAtTimelineTime(annotation, timelinePlayheadTime)}`);
    }
  }
  if (dragAnnotationResize && event.pointerId === dragAnnotationResize.pointerId) {
    dragAnnotationResize = null;
    markProjectChanged();
    renderVisibleAnnotations();
    renderAnnotationTrack();
  }
  if (dragAnnotation && event.pointerId === dragAnnotation.pointerId) {
    const drag = dragAnnotation;
    dragAnnotation = null;
    const annotation = getAnnotation(drag.id);
    if (annotation && event.type === 'pointercancel' && drag.kind === 'arrow') {
      annotation.startX = drag.startXValue;
      annotation.startY = drag.startYValue;
      annotation.endX = drag.endXValue;
      annotation.endY = drag.endYValue;
    } else if (annotation && event.type === 'pointercancel' && drag.kind === 'marker') {
      annotation.points = drag.points;
    } else if (event.type !== 'pointercancel') {
      markProjectChanged();
    }
    renderVisibleAnnotations();
    renderAnnotationTrack();
  }
}
document.addEventListener('pointerup', finishPointerInteraction);
document.addEventListener('pointercancel', finishPointerInteraction);

videoTrack?.addEventListener('click', event => {
  if (event.target.closest('.video-segment') || !recordingDuration || timelineTool === 'marker' || timelineTool === 'razor') return;
  seekTo(secondsFromTimelineClientX(event.clientX), true);
});

$$('[data-timeline-tool]').forEach(button => button.addEventListener('click', () => {
  const tool = button.dataset.timelineTool;
  setTimelineTool(tool === timelineTool ? 'select' : tool);
}));
$('#timeline-zoom-in')?.addEventListener('click', () => setTimelineZoom(timelineZoom * 1.25));
$('#timeline-zoom-out')?.addEventListener('click', () => setTimelineZoom(timelineZoom / 1.25));
$('#timeline-zoom-fit')?.addEventListener('click', () => setTimelineZoom(1));
$('#timeline-height-down')?.addEventListener('click', () => setTimelineTrackHeight(timelineTrackHeight - 8));
$('#timeline-height-up')?.addEventListener('click', () => setTimelineTrackHeight(timelineTrackHeight + 8));

async function transitionToNextVideoSegment(nextSegment) {
  if (!nextSegment || videoSegmentTransitionPromise) return videoSegmentTransitionPromise;
  const shouldResume = Boolean(video && !video.paused);
  const targetSourceTime = Number(nextSegment.sourceStart ?? nextSegment.start);
  videoSegmentTransitionPromise = (async () => {
    video.pause();
    activeVideoSegmentId = nextSegment.id;
    timelinePlayheadTime = nextSegment.start;
    updatePlayhead();
    try {
      await waitForVideoSeek(targetSourceTime);
      if (shouldResume) {
        await video.play();
        syncAudioPlayback(true);
      }
    } catch (error) {
      video.pause();
      console.error('[microCapture][PLAYBACK][SEGMENT][TRANSITION-ERROR]', error);
      toast(`Не удалось перейти к следующему видеоклипу: ${error?.message || error}`);
    } finally {
      updatePlayhead();
    }
  })().finally(() => { videoSegmentTransitionPromise = null; });
  return videoSegmentTransitionPromise;
}

function togglePreviewPlayback() {
  if (!recordingDuration) {
    toast('Сначала загрузи запись.');
    return;
  }
  if (!videoSegments.length) {
    toast('На таймлайне нет видеоклипов.');
    return;
  }

  // A segment transition owns the media element until its seek completes.
  // Do not race its pause/seek/resume sequence with a new playback request.
  if (videoSegmentTransitionPromise) return videoSegmentTransitionPromise;

  if (!video.paused) {
    video.pause();
    pauseAudioPlayback();
    return;
  }

  const sortedSegments = [...videoSegments].sort((a, b) => a.start - b.start);
  const currentTimelineSegment = findPlayableVideoSegment(timelinePlayheadTime);
  const targetSegment = currentTimelineSegment
    || sortedSegments.find(segment => segment.start >= timelinePlayheadTime - 0.01)
    || sortedSegments[0];

  if (!targetSegment) return;

  const targetTimelineTime = currentTimelineSegment
    ? clamp(timelinePlayheadTime, targetSegment.start, targetSegment.end)
    : targetSegment.start;
  const sourceStart = Number(targetSegment.sourceStart ?? targetSegment.start);
  const sourceEnd = Number(targetSegment.sourceEnd ?? targetSegment.end);
  const targetSourceTime = clamp(
    sourceStart + (targetTimelineTime - targetSegment.start),
    sourceStart,
    Math.max(sourceStart, sourceEnd - 0.001),
  );

  activeVideoSegmentId = targetSegment.id;
  timelinePlayheadTime = targetTimelineTime;
  updatePlayhead();

  // IMPORTANT: call play() synchronously in the original click/keyboard
  // gesture. Waiting for seeked/loadeddata first can lose transient user
  // activation in Chromium and make play() reject with NotAllowedError.
  // HTMLMediaElement queues playback while the requested seek/data is pending.
  if (Math.abs(video.currentTime - targetSourceTime) > 0.015) {
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      try {
        video.currentTime = targetSourceTime;
      } catch (error) {
        console.error('[microCapture][PLAYBACK][SEEK-START-ERROR]', error);
        toast(`Не удалось перемотать видео: ${error?.message || error}`);
        return;
      }
    } else {
      // The recording can be exposed to the editor before Chromium has read
      // its metadata. Queue the requested position, but never delay play().
      video.addEventListener('loadedmetadata', () => {
        if (video.paused) return;
        try {
          video.currentTime = targetSourceTime;
        } catch (error) {
          console.error('[microCapture][PLAYBACK][DEFERRED-SEEK-ERROR]', error);
        }
      }, { once: true });
    }
  }

  let playRequest;
  try {
    playRequest = video.play();
  } catch (error) {
    console.error('[microCapture][PLAYBACK][START-ERROR]', error);
    toast(`Не удалось воспроизвести видео: ${error?.message || error}`);
    return;
  }

  if (playRequest && typeof playRequest.catch === 'function') {
    return playRequest.catch(error => {
      if (error?.name !== 'AbortError') {
        console.error('[microCapture][PLAYBACK][START-ERROR]', error);
        toast(`Не удалось воспроизвести видео: ${error?.message || error}`);
      }
    });
  }
  return playRequest;
}

$('#preview-play')?.addEventListener('click', () => {
  void togglePreviewPlayback();
});
previewSeek?.addEventListener('input', () => {
  syncPreviewSeekProgress();
  const previewDuration = getEditedSequenceDuration();
  if (!previewDuration) return;
  const sequenceTime = (Number(previewSeek.value) / Number(previewSeek.max || 1000)) * previewDuration;
  seekTo(getTimelineTimeAtEditedSequenceTime(sequenceTime));
});
video?.addEventListener('play', () => {
  setPlayIcon(true);
  startPlayheadAnimation();
  syncAudioPlayback(true);
});
video?.addEventListener('pause', () => {
  setPlayIcon(false);
  stopPlayheadAnimation();
  pauseAudioPlayback();
  updatePlayhead();
});
video?.addEventListener('ended', () => {
  stopPlayheadAnimation();
  updatePlayhead();
});
video?.addEventListener('timeupdate', () => {
  if (exportInProgress || video.seeking) return;
  if (!recordingDuration || !videoSegments.length) {
    if (!videoSegments.length) video.pause();
    updatePlayhead();
    return;
  }
  if (videoSegmentTransitionPromise) return;

  // Keep the current segment active through its end boundary. Switching to the
  // next source range is asynchronous; do not let a transient seek gap make
  // this handler conclude that there is no playable segment and pause forever.
  let active = videoSegments.find(segment => segment.id === activeVideoSegmentId);
  if (!active || video.currentTime < (active.sourceStart ?? active.start) - 0.03) {
    active = findVideoSegmentByMediaTime(video.currentTime);
  }
  if (!active) {
    video.pause();
    updatePlayhead();
    return;
  }
  const sourceEnd = active.sourceEnd ?? active.end;
  if (!video.paused && video.currentTime >= sourceEnd - 0.025) {
    const next = [...videoSegments].sort((a, b) => a.start - b.start)
      .find(segment => segment.start >= active.end - 0.005);
    if (next) {
      const nextSourceStart = Number(next.sourceStart ?? next.start);
      const continuousSource = Math.abs(nextSourceStart - sourceEnd) <= Math.max(0.035, 0.75 / Math.max(1, loadedRecordingFrameRate));
      if (continuousSource) {
        // A razor cut keeps adjacent source ranges contiguous. Let the source
        // video continue without pause/seek; this avoids a visible playback hitch.
        activeVideoSegmentId = next.id;
        timelinePlayheadTime = next.start + Math.max(0, video.currentTime - nextSourceStart);
        syncAudioPlayback(true);
        updatePlayhead();
      } else {
        void transitionToNextVideoSegment(next);
      }
      return;
    }
    timelinePlayheadTime = active.end;
    video.pause();
    pauseAudioPlayback();
    updatePlayhead();
    return;
  }
  activeVideoSegmentId = active.id;
  timelinePlayheadTime = active.start + (video.currentTime - (active.sourceStart ?? active.start));
  syncAudioPlayback();
  updatePlayhead();
});

video?.addEventListener('loadedmetadata', () => {
  updateVideoContentSize();
  updateExportButtonStates();
});
video?.addEventListener('loadeddata', updateExportButtonStates);
video?.addEventListener('canplay', updateExportButtonStates);
video?.addEventListener('seeked', updateExportButtonStates);
video?.addEventListener('durationchange', updateExportButtonStates);
video?.addEventListener('resize', updateVideoContentSize);
video?.addEventListener('error', () => toast('Не удалось прочитать видеофайл записи.'));
window.addEventListener('resize', () => { updateVideoContentSize(); updateTimelineGeometry(); });

// Annotation inspector.
$('#annotation-text')?.addEventListener('input', event => updateSelectedAnnotation({ text: event.target.value }));
$('#annotation-color')?.addEventListener('input', event => {
  if (annotationColorValue) annotationColorValue.textContent = event.target.value.toUpperCase();
  updateSelectedAnnotation({ color: event.target.value });
});
$('#annotation-size')?.addEventListener('change', event => updateSelectedAnnotation({ fontSize: clamp(Number(event.target.value) || 30, 8, 160) }));
$('#annotation-font-family')?.addEventListener('change', event => updateSelectedAnnotation({ fontFamily: event.target.value }));
$('#annotation-border-enabled')?.addEventListener('change', event => {
  updateSelectedAnnotation({ borderEnabled: event.target.checked });
});
function activateSelectedAnnotationBorder(patch) {
  const enabledInput = $('#annotation-border-enabled');
  if (enabledInput) enabledInput.checked = true;
  updateSelectedAnnotation({ ...patch, borderEnabled: true });
}
$('#annotation-border-color')?.addEventListener('input', event => {
  activateSelectedAnnotationBorder({ borderColor: event.target.value });
});
$('#annotation-border-style')?.addEventListener('change', event => {
  activateSelectedAnnotationBorder({ borderStyle: event.target.value });
});
$('#annotation-border-width')?.addEventListener('change', event => {
  activateSelectedAnnotationBorder({ borderWidth: clamp(Number(event.target.value) || 2, 0.5, 16) });
});
$('#annotation-bold')?.addEventListener('click', () => {
  const annotation = getAnnotation(selectedAnnotationId); if (!annotation) return;
  updateSelectedAnnotation({ bold: annotation.bold === false });
  $('#annotation-bold').setAttribute('aria-pressed', String(annotation.bold !== false));
});
$('#annotation-italic')?.addEventListener('click', () => {
  const annotation = getAnnotation(selectedAnnotationId); if (!annotation) return;
  updateSelectedAnnotation({ italic: !annotation.italic });
  $('#annotation-italic').setAttribute('aria-pressed', String(!!annotation.italic));
});
$('#annotation-underline')?.addEventListener('click', () => {
  const annotation = getAnnotation(selectedAnnotationId); if (!annotation) return;
  updateSelectedAnnotation({ underline: !annotation.underline });
  $('#annotation-underline').setAttribute('aria-pressed', String(!!annotation.underline));
});
$$('[data-text-align]').forEach(button => button.addEventListener('click', () => {
  updateSelectedAnnotation({ textAlign: button.dataset.textAlign });
}));
$$('[data-text-valign]').forEach(button => button.addEventListener('click', () => {
  updateSelectedAnnotation({ textVerticalAlign: button.dataset.textValign });
}));
$$('[data-fill-mode]').forEach(button => button.addEventListener('click', () => {
  const fillEnabled = button.dataset.fillMode === 'colored';
  const fillInput = $('#annotation-fill-enabled');
  if (!fillInput) return;
  fillInput.checked = fillEnabled;
  fillInput.dispatchEvent(new Event('change', { bubbles: true }));
}));
$('#annotation-fill-enabled')?.addEventListener('change', event => {
  const annotation = getAnnotation(selectedAnnotationId);
  if (!annotation) return;
  updateSelectedAnnotation(getAnnotationFillPatch(annotation, { enabled: event.target.checked }));
});
$('#annotation-fill-color')?.addEventListener('input', event => {
  if (annotationFillColorValue) annotationFillColorValue.textContent = event.target.value.toUpperCase();
  const annotation = getAnnotation(selectedAnnotationId);
  if (!annotation) return;
  $('#annotation-fill-enabled').checked = true;
  updateSelectedAnnotation(getAnnotationFillPatch(annotation, { color: event.target.value, enabled: true }));
});
$('#annotation-fill-opacity')?.addEventListener('input', event => {
  const annotation = getAnnotation(selectedAnnotationId);
  if (!annotation) return;
  const fillOpacity = clamp(Number(event.target.value), 0, 100) / 100;
  updateSelectedAnnotation(getAnnotationFillPatch(annotation, { opacity: fillOpacity }));
  $('#annotation-fill-opacity-value').textContent = `${Math.round(fillOpacity * 100)}%`;
});
$$('[data-fill-style]').forEach(button => button.addEventListener('click', () => {
  const annotation = getAnnotation(selectedAnnotationId);
  if (!annotation || !getAnnotationFillBinding(annotation)) return;
  updateSelectedAnnotation(getAnnotationFillPatch(annotation, { style: button.dataset.fillStyle }));
}));
$('#annotation-arrow-start-cap')?.addEventListener('change', event => updateSelectedAnnotation({ startCap: event.target.value }));
$('#annotation-arrow-end-cap')?.addEventListener('change', event => updateSelectedAnnotation({ endCap: event.target.value }));
$('#annotation-shape-type')?.addEventListener('change', event => {
  const nextShapeType = normalizedShapeType(event.target.value);
  const annotation = getAnnotation(selectedAnnotationId);
  if (annotation?.type === 'shape') {
    const previousShapeType = normalizedShapeType(annotation.shapeType);
    const oldDefault = getAnnotationToolColor('shape', previousShapeType).toLowerCase();
    const nextDefault = getAnnotationToolColor('shape', nextShapeType);
    const legacyDefaults = new Set(['#e5484d', '#d20f39', '#ffc9c9']);
    const currentBorder = String(annotation.borderColor || '').toLowerCase();
    const currentFill = String(annotation.fillColor || '').toLowerCase();
    const patch = { shapeType: nextShapeType };
    if (!currentBorder || currentBorder === oldDefault || legacyDefaults.has(currentBorder)) patch.borderColor = nextDefault;
    if (!currentFill || currentFill === oldDefault || legacyDefaults.has(currentFill)) patch.fillColor = nextDefault;
    updateSelectedAnnotation(patch);
  } else {
    updateSelectedAnnotation({ shapeType: nextShapeType });
  }
  syncAnnotationToolColors(nextShapeType);
});
initializeInspectorSelectMenus();
$('#annotation-opacity')?.addEventListener('input', event => {
  const opacity = clamp(Number(event.target.value) || 100, 10, 100) / 100;
  updateSelectedAnnotation({ opacity });
  $('#annotation-opacity-value').textContent = `${Math.round(opacity * 100)}%`;
});
$$('[data-color-prop]').forEach(button => button.addEventListener('click', () => {
  const prop = button.dataset.colorProp;
  const color = button.dataset.color;
  const inputId = { color: 'annotation-color', borderColor: 'annotation-border-color', fillColor: 'annotation-fill-color' }[prop];
  if (inputId && document.getElementById(inputId)) document.getElementById(inputId).value = color;
  if (prop === 'color' && annotationColorValue) annotationColorValue.textContent = color.toUpperCase();
  if (prop === 'fillColor' && annotationFillColorValue) annotationFillColorValue.textContent = color.toUpperCase();
  if (prop === 'borderColor') {
    $('#annotation-border-enabled').checked = true;
    updateSelectedAnnotation({ [prop]: color, borderEnabled: true });
  } else if (prop === 'fillColor') {
    const annotation = getAnnotation(selectedAnnotationId);
    if (!annotation) return;
    $('#annotation-fill-enabled').checked = true;
    updateSelectedAnnotation(getAnnotationFillPatch(annotation, { color, enabled: true }));
  } else {
    updateSelectedAnnotation({ [prop]: color });
  }
}));
$$('[data-border-transparent]').forEach(button => button.addEventListener('click', () => {
  $('#annotation-border-enabled').checked = false;
  updateSelectedAnnotation({ borderEnabled: false });
}));
$$('[data-fill-transparent]').forEach(button => button.addEventListener('click', () => {
  const annotation = getAnnotation(selectedAnnotationId);
  if (!annotation) return;
  $('#annotation-fill-enabled').checked = false;
  updateSelectedAnnotation(getAnnotationFillPatch(annotation, { enabled: false }));
}));
$$('[data-border-width]').forEach(button => button.addEventListener('click', () => {
  const width = Number(button.dataset.borderWidth);
  $('#annotation-border-width').value = String(width);
  $('#annotation-border-enabled').checked = true;
  updateSelectedAnnotation({ borderWidth: width, borderEnabled: true });
}));
$$('[data-border-style]').forEach(button => button.addEventListener('click', () => {
  const style = button.dataset.borderStyle;
  $('#annotation-border-style').value = style;
  $('#annotation-border-enabled').checked = true;
  updateSelectedAnnotation({ borderStyle: style, borderEnabled: true });
}));
$$('[data-font-size]').forEach(button => button.addEventListener('click', () => {
  const fontSize = Number(button.dataset.fontSize);
  $('#annotation-size').value = String(fontSize);
  updateSelectedAnnotation({ fontSize });
}));

$('#delete-annotation')?.addEventListener('click', () => {
  if (!selectedAnnotationId) return;
  const deletedId = selectedAnnotationId;
  const deletedIndex = annotations.findIndex(item => item.id === deletedId);
  const deletedAnnotation = annotations[deletedIndex];
  if (deletedAnnotation) rememberDeletedTimelineClip('annotation', deletedAnnotation, deletedIndex);
  annotationElements.get(deletedId)?.remove();
  annotationElements.delete(deletedId);
  annotations = annotations.filter(item => item.id !== deletedId);
  removeTimelineClipFromSelection('annotation', deletedId);
  $('#project-save-state').innerHTML = '<i></i>Есть изменения';
  renderAnnotationTrack();
  renderVisibleAnnotations();
  toast('Элемент удалён. Нажми Ctrl+Z, чтобы вернуть его.');
});
// Space is a global preview shortcut while a recording is loaded.
// Chromium normally sends keydown + keyup, but some embedded keyboard paths
// can expose only keypress or keyup. The latch guarantees one toggle per press.
let previewSpaceKeyHeld = false;
function isPreviewSpaceKey(event) {
  return event.code === 'Space'
    || event.code === 'Spacebar'
    || event.key === ' '
    || event.key === 'Space'
    || event.key === 'Spacebar'
    || event.keyCode === 32
    || event.which === 32
    || event.charCode === 32;
}

function isTextEntryTarget(target) {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement && target.type === 'range') return false;
  if (target.isContentEditable || target.closest('[contenteditable="true"]')) return true;
  return Boolean(target.closest('textarea, select, input:not([type="range"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="checkbox"]):not([type="radio"]):not([type="color"])'));
}

function getKeyboardEventTarget(event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const eventTarget = path.find(item => item instanceof Element)
    || (event.target instanceof Element ? event.target : null);
  if (eventTarget && eventTarget !== document.body && eventTarget !== document.documentElement) {
    return eventTarget;
  }
  return document.activeElement instanceof Element ? document.activeElement : eventTarget;
}

function stopPreviewSpaceEvent(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function handlePreviewSpaceKey(event) {
  if (!isPreviewSpaceKey(event)) return;

  // A normal keydown/keypress already toggled playback. Release the latch and
  // swallow keyup so a focused button cannot perform its native second action.
  if (event.type === 'keyup') {
    if (previewSpaceKeyHeld) {
      previewSpaceKeyHeld = false;
      stopPreviewSpaceEvent(event);
      return;
    }

    // Last-resort Chromium fallback: when keydown/keypress were not delivered,
    // use keyup as the one and only playback trigger for this press.
    const target = getKeyboardEventTarget(event);
    if (isTextEntryTarget(target) || !recordingDuration || event.ctrlKey || event.altKey || event.metaKey) return;
    stopPreviewSpaceEvent(event);
    void togglePreviewPlayback();
    return;
  }

  const target = getKeyboardEventTarget(event);
  if (isTextEntryTarget(target) || !recordingDuration || event.ctrlKey || event.altKey || event.metaKey) return;

  stopPreviewSpaceEvent(event);
  if (event.repeat || previewSpaceKeyHeld) return;
  previewSpaceKeyHeld = true;

  const activeElement = document.activeElement;
  if (activeElement instanceof HTMLButtonElement
    || (activeElement instanceof HTMLInputElement && activeElement.type === 'range')) {
    activeElement.blur();
  }
  void togglePreviewPlayback();
}

function handlePreviewSpaceKeyPress(event) {
  if (!isPreviewSpaceKey(event)) return;
  const target = getKeyboardEventTarget(event);
  if (isTextEntryTarget(target) || !recordingDuration || event.ctrlKey || event.altKey || event.metaKey) return;
  stopPreviewSpaceEvent(event);
  if (previewSpaceKeyHeld) return;
  previewSpaceKeyHeld = true;

  const activeElement = document.activeElement;
  if (activeElement instanceof HTMLButtonElement
    || (activeElement instanceof HTMLInputElement && activeElement.type === 'range')) {
    activeElement.blur();
  }
  void togglePreviewPlayback();
}

window.addEventListener('keydown', handlePreviewSpaceKey, { capture: true });
window.addEventListener('keypress', handlePreviewSpaceKeyPress, { capture: true });
window.addEventListener('keyup', handlePreviewSpaceKey, { capture: true });
// Document capture is retained for renderer implementations that retarget
// keyboard events before they reach the Window listener.
document.addEventListener('keydown', handlePreviewSpaceKey, { capture: true });
document.addEventListener('keypress', handlePreviewSpaceKeyPress, { capture: true });
document.addEventListener('keyup', handlePreviewSpaceKey, { capture: true });
window.addEventListener('blur', () => { previewSpaceKeyHeld = false; });

document.addEventListener('keydown', event => {
  const target = event.target;
  const isRangeSlider = target instanceof HTMLInputElement && target.type === 'range';
  const isEditingField = target instanceof HTMLElement && (
    target.isContentEditable
    || ['TEXTAREA', 'SELECT'].includes(target.tagName)
    || (target instanceof HTMLInputElement && !isRangeSlider)
  );
  if (isEditingField) return;
  if (!event.ctrlKey && !event.altKey && !event.metaKey) {
    // KeyboardEvent.code is based on the physical key, so shortcuts work in both RU and EN layouts.
    const physicalCode = event.code.startsWith('Numpad')
      ? `Digit${event.code.slice('Numpad'.length)}`
      : event.code;
    const timelineShortcuts = {
      Digit1: 'select', Digit2: 'marker', Digit3: 'razor',
    };
    const elementShortcuts = {
      Digit4: 'text', Digit5: 'arrow', Digit6: 'shape',
      Digit7: 'blur', Digit8: 'highlight',
    };
    if (timelineShortcuts[physicalCode]) {
      event.preventDefault();
      if (!event.repeat) setTimelineTool(timelineShortcuts[physicalCode]);
      return;
    }
    if (elementShortcuts[physicalCode]) {
      const toolButton = document.querySelector(`[data-tool="${elementShortcuts[physicalCode]}"]`);
      if (toolButton) {
        event.preventDefault();
        if (!event.repeat) setTool(toolButton);
        return;
      }
    }
  }
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.code === 'KeyZ') {
    if (undoLastDeletedTimelineClip()) event.preventDefault();
    return;
  }
  if (!['Delete', 'Backspace'].includes(event.key)) return;
  if (selectedVideoSegmentId) { event.preventDefault(); deleteSelectedVideoSegment(); return; }
  if (selectedAudioClipId) { event.preventDefault(); deleteSelectedAudioClip(); return; }
  if (!selectedAnnotationId) return;
  event.preventDefault();
  $('#delete-annotation')?.click();
});

// Recording arrives either as an event or as a pending payload after editor creation.
if (isDesktop) {
  listenPrivateEvent('capture-recording-finished', event => applyRecordedCapture(event.payload))
    .catch(error => console.warn('Не удалось получить завершённую запись:', error));
  invoke('take_pending_capture_recording')
    .then(recording => { if (recording) applyRecordedCapture(recording); })
    .catch(error => console.warn('Не удалось получить ожидающую запись:', error));
  listen('utility-hub-theme-changed', event => applyTheme(event.payload?.darkTheme ? 'dark' : 'light'))
    .catch(error => console.warn('Не удалось подписаться на изменение темы:', error));
  listen('microcapture-mp4-encode-progress', event => {
    if (!exportInProgress) return;
    const percent = Number(event.payload);
    if (Number.isFinite(percent)) setExportProgress('mp4', clamp(Math.round(percent), 0, 100));
  }).catch(error => console.warn('Не удалось получить прогресс кодирования MP4:', error));
}

setTimelineTool('select');
setTimelineTrackHeight(timelineTrackHeight);
updateTimelineGeometry();

// Keep overlay geometry and the playhead aligned when the editor layout changes.
if ('ResizeObserver' in window && videoFrame) {
  const observer = new ResizeObserver(() => {
    updateVideoContentSize();
    if (timelineViewport) updateTimelineGeometry();
    updatePlayhead();
  });
  observer.observe(videoFrame);
  if (timelineViewport) observer.observe(timelineViewport);
}

// The editor deliberately keeps source media intact; destructive export is implemented separately.
