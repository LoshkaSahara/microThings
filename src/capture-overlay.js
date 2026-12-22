import { applyMicroCaptureIcons } from './microcapture-icons.js';
import { invoke, listen, emit } from './desktop.js';

applyMicroCaptureIcons();

function applyOverlayTheme(mode) {
  const next = ['system', 'light', 'dark'].includes(mode) ? mode : 'system';
  window.__MICROTHINGS_SET_THEME_MODE__?.(next);
  if (!window.__MICROTHINGS_SET_THEME_MODE__) {
    const dark = next === 'dark' || (next === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }
}

applyOverlayTheme(window.__MICROCAPTURE_THEME_MODE__ || 'system');
listen('utility-hub-theme-changed', event => applyOverlayTheme(event.payload?.themeMode || (event.payload?.darkTheme ? 'dark' : 'light'))).catch(error => {
  console.warn('[microCapture][OVERLAY] Не удалось подключить синхронизацию темы:', error);
});

const initialOverlay = window.__MICROCAPTURE_OVERLAY_INIT__ || {};
console.info('[microCapture][CAPTURE-OVERLAY][BUILD] ui=2026-11-06-r71.11; selection_mode=all_displays_simultaneous; overlay_windows=one_per_display; hud_visibility=session_locked_to_hotkey_cursor_monitor; capture_source=display_under_drag; controls_position=below_selection; cursor_follow_controls=false; native_session_reset=targeted_every_open');

const $ = selector => document.querySelector(selector);
const layer = $('#selection-layer');
const shade = $('#screen-shade');
const hud = $('#selection-hud');
const box = $('#selection-box');
const sizeLabel = $('#selection-size');
const errorLabel = $('#selection-error');
const systemAudioToggle = $('#system-audio-toggle');
const microphoneAudioToggle = $('#microphone-audio-toggle');

let pointerStart = null;
let currentSelection = null;
let isStarting = false;
let selectedMonitor = null;
let overlayLabel = initialOverlay.overlayLabel || 'capture-overlay';
let currentSessionId = Number(initialOverlay.sessionId) || 0;
let lastResetSessionId = 0;
let monitorViewportReady = false;
let resetGeneration = 0;
let overlayHasInitialized = false;
let visibleInitTimer = null;
let viewportResizeTimer = null;
let hudVisible = initialOverlay.showHud !== false;
let dimScreen = initialOverlay.dimScreen !== false;

function setHudVisibility(visible) {
  hudVisible = visible === true;
  if (hud) hud.hidden = !hudVisible;
}

// Native code sets the HUD state before showing reused overlay windows. The
// HUD starts hidden in HTML so newly-created windows cannot flash on every display.
listen('capture-hud', ({ payload }) => setHudVisibility(payload));
setHudVisibility(false);

let audioOptions = {
  systemAudio: initialOverlay.systemAudio ?? true,
  microphoneAudio: initialOverlay.microphoneAudio ?? false,
};

function applyDimmingOption(enabled, percent) {
  const value = Number.isInteger(percent) ? Math.max(0, Math.min(100, percent)) : (enabled === false ? 0 : 72);
  document.documentElement.style.setProperty('--dim-alpha', String(value / 100));
  dimScreen = value > 0;
  shade?.classList.toggle('is-active', dimScreen);
  box?.classList.toggle('is-dimmed', dimScreen);
}

function monitorKey(monitor) {
  return String(monitor?.name || '').toLowerCase();
}

async function logOverlayDiagnostic(message) {
  try {
    await invoke('log_capture_overlay_diagnostic', { message });
  } catch (error) {
    console.warn(`[microCapture][OVERLAY][DIAGNOSTIC][IPC-FAILED] ${error}`);
  }
}

applyAudioOptions(audioOptions);
applyDimmingOption(initialOverlay.dimScreen, initialOverlay.dimPercent);

function showError(message) {
  errorLabel.textContent = message;
  errorLabel.hidden = false;
  window.setTimeout(() => { errorLabel.hidden = true; }, 5000);
}

function applyAudioOptions(next) {
  if (typeof next?.systemAudio === 'boolean') audioOptions.systemAudio = next.systemAudio;
  if (typeof next?.microphoneAudio === 'boolean') audioOptions.microphoneAudio = next.microphoneAudio;
  if (systemAudioToggle) systemAudioToggle.checked = audioOptions.systemAudio;
  if (microphoneAudioToggle) microphoneAudioToggle.checked = audioOptions.microphoneAudio;
}

async function publishAudioOptions() {
  applyAudioOptions({
    systemAudio: systemAudioToggle?.checked ?? true,
    microphoneAudio: microphoneAudioToggle?.checked ?? false,
  });
  try {
    await emit('capture-audio-options-changed', audioOptions);
  } catch (error) {
    console.warn(`[microCapture][OVERLAY][AUDIO-OPTIONS][EMIT-FAILED] ${error}`);
  }
}

systemAudioToggle?.addEventListener('change', publishAudioOptions);
microphoneAudioToggle?.addEventListener('change', publishAudioOptions);

listen('capture-audio-options-changed', event => {
  applyAudioOptions(event?.payload || {});
}).catch(error => {
  console.error(`[microCapture][OVERLAY][AUDIO-OPTIONS][LISTEN-FAILED] ${error}`);
});

async function waitForMonitorViewport(monitor, generation) {
  let stableFrames = 0;
  let lastMeasurement = null;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (generation !== resetGeneration) return { ready: false, stale: true };
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (generation !== resetGeneration) return { ready: false, stale: true };

    const viewportWidth = Math.round(window.innerWidth);
    const viewportHeight = Math.round(window.innerHeight);
    const dpr = Number(window.devicePixelRatio) || 1;
    const targetWidth = Number(monitor?.size?.width) || 0;
    const targetHeight = Number(monitor?.size?.height) || 0;
    const scaleX = viewportWidth > 0 ? targetWidth / viewportWidth : 0;
    const scaleY = viewportHeight > 0 ? targetHeight / viewportHeight : 0;
    const geometricScale = (scaleX + scaleY) / 2;
    const expectedScale = Number(monitor?.scaleFactor) > 0 ? Number(monitor.scaleFactor) : dpr;
    const scaleAxesAgree = scaleX > 0 && scaleY > 0 && Math.abs(scaleX - scaleY) <= 0.06;
    const dprAgrees = Math.abs(geometricScale - dpr) <= Math.max(0.10, dpr * 0.08);
    const monitorScaleAgrees = Math.abs(geometricScale - expectedScale) <= Math.max(0.12, expectedScale * 0.10);
    const ready = viewportWidth >= 320 && viewportHeight >= 240 && scaleAxesAgree && dprAgrees && monitorScaleAgrees;
    lastMeasurement = { viewportWidth, viewportHeight, dpr, scaleX, scaleY, geometricScale, expectedScale, ready };
    stableFrames = ready ? stableFrames + 1 : 0;
    if (stableFrames >= 3) return { ready: true, scaleFactor: geometricScale, measurement: lastMeasurement };
    await new Promise(resolve => setTimeout(resolve, 25));
  }

  const measurement = lastMeasurement || {};
  const message = `[microCapture][OVERLAY][READY][MISMATCH] monitor=${monitor?.name || 'unknown'} expected=${monitor?.size?.width || 0}x${monitor?.size?.height || 0}@${monitor?.scaleFactor || 1}; actual=${measurement.viewportWidth || window.innerWidth}x${measurement.viewportHeight || window.innerHeight}@${measurement.dpr || window.devicePixelRatio || 1}; geometryScale=${Number(measurement.geometricScale || 0).toFixed(3)}`;
  console.warn(message);
  void logOverlayDiagnostic(message);
  return { ready: false, measurement: lastMeasurement };
}

async function resetSelectionUi(payload = initialOverlay, options = {}) {
  const force = options?.force === true;
  const incomingSessionId = Number(payload?.sessionId) || 0;
  if (!force && incomingSessionId && incomingSessionId <= lastResetSessionId) {
    console.info(`[microCapture][OVERLAY][RESET][DUPLICATE-IGNORED] label=${overlayLabel} session=${incomingSessionId} last=${lastResetSessionId}`);
    return;
  }
  if (incomingSessionId) {
    currentSessionId = incomingSessionId;
    lastResetSessionId = incomingSessionId;
  }
  const generation = ++resetGeneration;
  window.clearTimeout(viewportResizeTimer);
  const monitorName = payload?.monitorName || initialOverlay.monitorName || null;
  overlayLabel = payload?.overlayLabel || initialOverlay.overlayLabel || overlayLabel;
  setHudVisibility(payload?.showHud ?? initialOverlay.showHud ?? true);
  applyAudioOptions({
    systemAudio: payload?.systemAudio ?? initialOverlay.systemAudio ?? true,
    microphoneAudio: payload?.microphoneAudio ?? initialOverlay.microphoneAudio ?? false,
  });
  applyDimmingOption(payload?.dimScreen ?? initialOverlay.dimScreen ?? true, payload?.dimPercent ?? initialOverlay.dimPercent);

  releaseSelectionPointer();
  restoreSelectionSurface();
  isStarting = false;
  selectedMonitor = null;
  monitorViewportReady = false;
  overlayHasInitialized = false;
  layer.classList.remove('is-starting', 'is-recording');
  box.classList.remove('is-recording');
  sizeLabel.classList.remove('is-recording');
  // A reused renderer can retain the last recording rectangle in inline styles.
  // Clear its geometry as well as its visibility before the next selection session.
  box.style.cssText = '';
  box.removeAttribute('data-session-id');
  sizeLabel.textContent = '';
  errorLabel.hidden = true;

  await syncSelectionViewport(monitorName, generation);
}

async function syncSelectionViewport(monitorName, generation) {
  try {
    if (!monitorName) throw new Error('Нативное окно не передало экран, на котором открыто выделение.');
    const available = await invoke('list_capture_monitors');
    if (generation !== resetGeneration) return;
    const monitor = available.find(item => monitorKey(item) === monitorName.toLowerCase());
    if (!monitor) {
      const names = available.map(item => item.name || 'unknown').join(', ');
      throw new Error(`Экран ${monitorName} не найден в Windows. Доступны: ${names}`);
    }
    selectedMonitor = monitor;
    const sync = await waitForMonitorViewport(monitor, generation);
    if (generation !== resetGeneration || sync.stale) return;
    monitorViewportReady = sync.ready;
    if (sync.ready) selectedMonitor = { ...monitor, runtimeScaleFactor: sync.scaleFactor };
    overlayHasInitialized = sync.ready;

    const message = `[microCapture][OVERLAY][READY] session=${currentSessionId || 'unknown'} monitor=${monitor.name} overlay=${overlayLabel} ready=${sync.ready}; viewport=${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio || 1}; runtimeScale=${sync.scaleFactor || 'unresolved'}; showHud=${hudVisible}`;
    console.info(message);
    void logOverlayDiagnostic(message);
    if (!monitorViewportReady) showError('Экран ещё синхронизируется с окном выбора. Подожди немного и попробуй снова.');
  } catch (error) {
    if (generation !== resetGeneration) return;
    showError(`Не удалось подготовить экран для записи: ${error}`);
    void logOverlayDiagnostic(`[microCapture][OVERLAY][INIT][ERROR] monitor=${monitorName || 'unknown'} overlay=${overlayLabel}; error=${error}`);
  }
}

let resetListenerReady = false;
let resetRequestInFlight = false;

async function requestNativeSelectionReset(reason = 'visible', force = false) {
  if (!resetListenerReady || document.visibilityState !== 'visible' || (isStarting && !force)) return;
  if (resetRequestInFlight) return;
  resetRequestInFlight = true;
  try {
    await invoke('capture_overlay_webview_ready', { overlayLabel });
    const message = `[microCapture][OVERLAY][RESET][REQUESTED] label=${overlayLabel} reason=${reason}`;
    console.info(message);
    void logOverlayDiagnostic(message);
  } catch (error) {
    const message = `[microCapture][OVERLAY][RESET][REQUEST-FAILED] label=${overlayLabel} reason=${reason}; error=${error}`;
    console.error(message);
    void logOverlayDiagnostic(message);
    showError(`Не удалось подготовить окно выбора: ${error}`);
  } finally {
    resetRequestInFlight = false;
  }
}

listen('capture-selection-reset', event => {
  const payload = event?.payload || {};
  const incomingLabel = String(payload.overlayLabel || '');
  const expectedLabel = String(initialOverlay.overlayLabel || overlayLabel);
  if (incomingLabel && incomingLabel.toLowerCase() !== expectedLabel.toLowerCase()) {
    const message = `[microCapture][OVERLAY][RESET][IGNORED] current=${expectedLabel} incoming=${incomingLabel}`;
    console.warn(message);
    void logOverlayDiagnostic(message);
    return;
  }
  console.info(`[microCapture][OVERLAY][RESET][RECEIVED] label=${overlayLabel} session=${Number(payload.sessionId) || 'legacy'} monitor=${payload.monitorName || 'unknown'}`);
  void resetSelectionUi(payload);
}).then(() => {
  resetListenerReady = true;
  if (document.visibilityState === 'visible') {
    void requestNativeSelectionReset('listener-ready');
  }
}).catch(error => {
  console.error(`[microCapture][OVERLAY][RESET][LISTEN-FAILED] ${error}`);
  void logOverlayDiagnostic(`[microCapture][OVERLAY][RESET][LISTEN-FAILED] ${error}`);
});

function initializeVisibleOverlay(force = false) {
  if (document.visibilityState !== 'visible' || (isStarting && !force) || (!force && overlayHasInitialized)) return;
  window.clearTimeout(visibleInitTimer);
  visibleInitTimer = window.setTimeout(() => {
    visibleInitTimer = null;
    // A completed recording leaves isStarting=true in the reused overlay until
    // the native reset arrives. On every fresh show/visibility session, force the
    // reset request even when the previous session ended in the recording state.
    if (document.visibilityState === 'visible' && (force || !isStarting)) {
      const reason = force ? 'visible-session-reset' : 'visible-window';
      const message = `[microCapture][OVERLAY][RESET][VISIBLE-SESSION] label=${overlayLabel} reason=${reason} previousStarting=${isStarting}`;
      console.info(message);
      void logOverlayDiagnostic(message);
      void requestNativeSelectionReset(reason, force);
    }
  }, 120);
}
window.addEventListener('focus', () => initializeVisibleOverlay(false));
window.addEventListener('resize', () => {
  if (!selectedMonitor || isStarting || document.visibilityState !== 'visible') return;
  cancelSelectionPointer();
  overlayHasInitialized = false;
  monitorViewportReady = false;
  const { name } = selectedMonitor;
  const generation = ++resetGeneration;
  // Recheck geometry within the current session. A native session reset would
  // repeat the same session ID and would be ignored by the reset listener.
  window.clearTimeout(viewportResizeTimer);
  viewportResizeTimer = window.setTimeout(() => {
    void syncSelectionViewport(name, generation);
  }, 120);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') initializeVisibleOverlay(true);
});

function setSelection(rect) {
  currentSelection = rect;
  box.hidden = false;
  box.style.left = `${rect.left}px`;
  box.style.top = `${rect.top}px`;
  box.style.width = `${rect.width}px`;
  box.style.height = `${rect.height}px`;
  box.classList.toggle('is-dimmed', dimScreen);
  sizeLabel.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)} px`;
}

function restoreSelectionSurface() {
  currentSelection = null;
  box.hidden = true;
  shade.hidden = false;
  hud.hidden = !hudVisible;
}

function releaseSelectionPointer() {
  const pointerId = pointerStart?.pointerId;
  pointerStart = null;
  if (pointerId == null) return;
  try {
    if (layer.hasPointerCapture(pointerId)) layer.releasePointerCapture(pointerId);
  } catch { /* The device may already have released the pointer. */ }
}

function cancelSelectionPointer(event) {
  if (!pointerStart || (event && event.pointerId !== pointerStart.pointerId)) return;
  releaseSelectionPointer();
  restoreSelectionSurface();
}

function getRect(x1, y1, x2, y2) {
  const maxX = Math.max(0, window.innerWidth);
  const maxY = Math.max(0, window.innerHeight);
  const ax = Math.min(maxX, Math.max(0, x1));
  const ay = Math.min(maxY, Math.max(0, y1));
  const bx = Math.min(maxX, Math.max(0, x2));
  const by = Math.min(maxY, Math.max(0, y2));
  const left = Math.min(ax, bx);
  const top = Math.min(ay, by);
  return { left, top, width: Math.max(0, Math.abs(bx - ax)), height: Math.max(0, Math.abs(by - ay)) };
}

layer.addEventListener('pointerdown', event => {
  if (!monitorViewportReady || !selectedMonitor?.name) {
    if (!isStarting) showError('Экран ещё синхронизируется. Подожди немного и попробуй снова.');
    return;
  }
  if (isStarting || pointerStart || event.button !== 0 || event.target.closest('button, .selection-hud')) return;
  pointerStart = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
  currentSelection = null;
  shade.hidden = true;
  hud.hidden = true;
  errorLabel.hidden = true;
  setSelection(getRect(event.clientX, event.clientY, event.clientX, event.clientY));
  layer.setPointerCapture(event.pointerId);
});

layer.addEventListener('pointermove', event => {
  if (!pointerStart || event.pointerId !== pointerStart.pointerId) return;
  setSelection(getRect(pointerStart.x, pointerStart.y, event.clientX, event.clientY));
});

layer.addEventListener('pointercancel', cancelSelectionPointer);
layer.addEventListener('lostpointercapture', cancelSelectionPointer);

layer.addEventListener('pointerup', async event => {
  if (!pointerStart || event.pointerId !== pointerStart.pointerId) return;
  const rect = getRect(pointerStart.x, pointerStart.y, event.clientX, event.clientY);
  pointerStart = null;
  if (rect.width < 64 || rect.height < 64) {
    restoreSelectionSurface();
    showError('Область слишком маленькая. Выдели не менее 64 × 64 пикселя.');
    return;
  }

  if (!selectedMonitor?.name || !overlayLabel) {
    showError('Не удалось определить экран, на котором выделена область.');
    return;
  }

  currentSelection = rect;
  isStarting = true;
  const generation = resetGeneration;
  layer.classList.add('is-starting');
  sizeLabel.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)} px · запуск...`;
  try {
    await invoke('start_region_recording', {
      monitorName: selectedMonitor.name,
      overlayLabel,
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      scaleFactor: selectedMonitor.runtimeScaleFactor || selectedMonitor.scaleFactor || window.devicePixelRatio || 1,
      systemAudio: audioOptions.systemAudio,
      microphoneAudio: audioOptions.microphoneAudio,
    });
    if (generation !== resetGeneration) return;
    layer.classList.add('is-recording');
    box.classList.add('is-recording');
    sizeLabel.classList.add('is-recording');
    sizeLabel.textContent = `● ЗАПИСЬ · ${Math.round(rect.width)} × ${Math.round(rect.height)} px`;
  } catch (error) {
    if (generation !== resetGeneration) return;
    isStarting = false;
    restoreSelectionSurface();
    showError(`Не удалось начать запись: ${error}`);
  } finally {
    if (generation === resetGeneration) layer.classList.remove('is-starting');
  }
});

async function cancelSelection() {
  if (isStarting) return;
  try {
    await invoke('cancel_capture_selection');
  } catch (error) {
    showError(`Не удалось закрыть выбор области: ${error}`);
  }
}

$('#cancel-selection')?.addEventListener('click', cancelSelection);
window.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    void cancelSelection();
  }
});
