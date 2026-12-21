import { applyMicroCaptureIcons } from './microcapture-icons.js';
import { invoke, listen } from './desktop.js';

applyMicroCaptureIcons();

function applyControlsTheme(mode) {
  const next = ['system', 'light', 'dark'].includes(mode) ? mode : 'system';
  window.__MICROTHINGS_SET_THEME_MODE__?.(next);
  if (!window.__MICROTHINGS_SET_THEME_MODE__) {
    const dark = next === 'dark' || (next === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }
}

applyControlsTheme(window.__MICROCAPTURE_THEME_MODE__ || 'system');
listen('utility-hub-theme-changed', event => applyControlsTheme(event.payload?.themeMode || (event.payload?.darkTheme ? 'dark' : 'light'))).catch(error => {
  console.warn('[microRecord] Не удалось подключить синхронизацию темы панели:', error);
});
console.info('[microCapture][CONTROLS][BUILD] ui=2026-11-06-r71.12; transparent_surface=true; pause_icon=pause-linear.svg; pause_render=css-mask');

const $ = selector => document.querySelector(selector);
const panel = $('#recording-controls');
const timer = $('#recording-timer');
const pauseButton = $('#pause-recording');
const pauseLabel = $('#pause-label');
const muteButton = $('#mute-recording');
const finishButton = $('#finish-recording');
const status = $('#recording-status');
const statusLabel = $('#recording-status-label');
const recordingIndicatorLabel = $('#recording-indicator-label');

function setRecordingStatus(message, showPauseIcon = false) {
  statusLabel.textContent = message;
  status.classList.toggle('is-paused-status', showPauseIcon);
}

let paused = false;
let busy = false;
let activeMilliseconds = 0;
let lastResumeAt = performance.now();

function displayMute(muted) {
  muteButton.setAttribute('aria-pressed', String(muted));
  muteButton.setAttribute('aria-label', muted ? 'Включить звук записи' : 'Выключить звук записи');
}

muteButton.addEventListener('click', async () => {
  if (busy) return;
  const muted = muteButton.getAttribute('aria-pressed') !== 'true';
  muteButton.disabled = true;
  try {
    await invoke('set_capture_muted', { muted });
    displayMute(muted);
  } catch {
    setRecordingStatus('Ошибка звука');
  } finally {
    muteButton.disabled = false;
  }
});

function resetControlsUi(event) {
  displayMute(false);
  muteButton.disabled = event?.payload === false;
  if (muteButton.disabled) muteButton.setAttribute('aria-label', 'Запись без звука');
  paused = false;
  busy = false;
  activeMilliseconds = 0;
  lastResumeAt = performance.now();
  pauseButton.disabled = false;
  finishButton.disabled = false;
  pauseButton.classList.remove('is-paused');
  panel.classList.remove('is-paused', 'is-busy');
  pauseLabel.textContent = 'Пауза';
  if (recordingIndicatorLabel) recordingIndicatorLabel.textContent = 'REC';
  setRecordingStatus('Запись');
  updateTimer();
}

// Recording controls are reused between sessions instead of being destroyed
// while their renderer is still resolving the stop command.
listen('capture-controls-reset', resetControlsUi).catch(error => {
  console.error('[microRecord] Не удалось подключить сброс панели записи:', error);
});

function formatTime(milliseconds) {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const hours = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

function updateTimer() {
  const elapsed = activeMilliseconds + (paused ? 0 : performance.now() - lastResumeAt);
  timer.textContent = formatTime(elapsed);
}

window.setInterval(updateTimer, 200);

pauseButton.addEventListener('click', async () => {
  if (busy) return;
  const nextPaused = !paused;
  try {
    await invoke('set_capture_paused', { paused: nextPaused });
    if (nextPaused) {
      activeMilliseconds += performance.now() - lastResumeAt;
      paused = true;
      pauseLabel.textContent = 'Продолжить';
      panel.classList.add('is-paused');
      if (recordingIndicatorLabel) recordingIndicatorLabel.textContent = 'PAUSE';
      setRecordingStatus('Пауза', true);
    } else {
      paused = false;
      lastResumeAt = performance.now();
      pauseLabel.textContent = 'Пауза';
      panel.classList.remove('is-paused');
      if (recordingIndicatorLabel) recordingIndicatorLabel.textContent = 'REC';
      setRecordingStatus('Запись');
    }
    pauseButton.classList.toggle('is-paused', paused);
    updateTimer();
  } catch (error) {
    setRecordingStatus('Ошибка паузы');
    console.error('[microRecord] Не удалось изменить состояние записи:', error);
  }
});

finishButton.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  finishButton.disabled = true;
  pauseButton.disabled = true;
  panel.classList.add('is-busy');
  setRecordingStatus('Сохранение…');
  try {
    await invoke('stop_region_recording');
  } catch (error) {
    busy = false;
    finishButton.disabled = false;
    pauseButton.disabled = false;
    panel.classList.remove('is-busy');
    setRecordingStatus('Не удалось сохранить');
    console.error('[microRecord] Не удалось завершить запись:', error);
  }
});
