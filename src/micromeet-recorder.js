import { icon } from './ui-icons.js';
import { listenPrivateEvent } from './private-events.js';
// microMeet — компактный виджет записи (отдельное нативное окно Electron).
// Перетаскивание за левую часть (кнопки drag не запускают), пауза/стоп/возврат окна.
// События приходят через 'micromeet-event' (recording-started / recording-paused).

import { isDesktop, invoke, listen } from './desktop.js';

const state = {
  meetingId: null,
  startedAtMs: 0,
  paused: false,
  pausedAt: null,
  pausedAccum: 0,
  timerInterval: null,
};

const root = document.getElementById('micro-meet-recorder');
const timerEl = document.getElementById('mm-rw-timer');
const stateEl = document.getElementById('mm-rw-state');
const pauseBtn = document.getElementById('mm-rw-pause');
const stopBtn = document.getElementById('mm-rw-stop');
const restoreBtn = document.getElementById('mm-rw-restore');
const sourceBtns = Array.from(document.querySelectorAll('.mm-rw-source-mini'));

const mutes = { me: false, them: false };

/// Сбой звуковой дорожки: компактная плашка поверх виджета, исчезает сама.
function showTrackError(message) {
  let toastEl = document.getElementById('mm-rw-toast');
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.id = 'mm-rw-toast';
    toastEl.setAttribute('role', 'alert');
    document.body.appendChild(toastEl);
  }
  toastEl.textContent = message;
  toastEl.classList.add('is-visible');
  clearTimeout(showTrackError._timer);
  showTrackError._timer = setTimeout(() => toastEl.classList.remove('is-visible'), 8000);
}

function formatClock(totalSeconds) {
  const secs = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function elapsedSec() {
  if (!state.meetingId) return 0;
  const now = Date.now();
  let elapsed = (now - state.startedAtMs) / 1000 - state.pausedAccum;
  if (state.paused && state.pausedAt) elapsed -= (now - state.pausedAt) / 1000;
  return Math.max(0, elapsed);
}

function renderState() {
  if (!root) return;
  const recording = Boolean(state.meetingId);
  root.dataset.state = !recording ? 'new' : state.paused ? 'paused' : 'recording';
  if (stateEl) {
    stateEl.textContent = !recording ? 'Нет записи' : state.paused ? 'Пауза' : 'Идёт запись';
  }
  if (pauseBtn) {
    pauseBtn.title = state.paused ? 'Продолжить' : 'Пауза';
    pauseBtn.setAttribute('aria-label', pauseBtn.title);
    pauseBtn.innerHTML = icon(state.paused ? 'play' : 'pause', 14);
  }
  if (timerEl) timerEl.textContent = formatClock(elapsedSec());
  renderMutes();
}

function renderMutes() {
  for (const btn of sourceBtns) {
    const track = btn.dataset.track;
    if (track !== 'me' && track !== 'them') continue;
    const muted = Boolean(mutes[track]);
    btn.classList.toggle('is-active', !muted);
    const label = track === 'me' ? 'Микрофон' : 'Системный звук';
    btn.title = muted ? `${label} выключен` : `${label} включён`;
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-pressed', String(!muted));
  }
}

async function toggleMute(track) {
  if (track !== 'me' && track !== 'them') return;
  const next = !mutes[track];
  mutes[track] = next;
  renderMutes();
  try {
    await invoke('micromeet_set_track_muted', { track, muted: next });
  } catch (error) {
    mutes[track] = !next; // откат при ошибке
    renderMutes();
    console.warn('[microMeet][widget] переключение звука не удалось:', error);
  }
}

function startTimer() {
  if (state.timerInterval) return;
  state.timerInterval = setInterval(() => {
    if (timerEl) timerEl.textContent = formatClock(elapsedSec());
  }, 1000);
}

function stopTimer() {
  if (state.timerInterval) { clearInterval(state.timerInterval); state.timerInterval = null; }
}

function applyRecording(payload) {
  state.meetingId = payload?.meetingId || null;
  state.startedAtMs = payload?.startedAtMs || Date.now();
  state.paused = Boolean(payload?.paused);
  state.pausedAt = null;
  state.pausedAccum = 0;
  renderState();
  if (state.meetingId) startTimer(); else stopTimer();
}

async function togglePause() {
  if (!state.meetingId) return;
  const nextPaused = !state.paused;
  try {
    await invoke('micromeet_pause_recording', { paused: nextPaused });
    // Событие recording-paused обновит состояние; здесь — оптимистично.
    if (nextPaused) state.pausedAt = Date.now();
    else { state.pausedAccum += state.pausedAt ? (Date.now() - state.pausedAt) / 1000 : 0; state.pausedAt = null; }
    state.paused = nextPaused;
    renderState();
  } catch (error) {
    console.warn('[microMeet][widget] пауза не удалась:', error);
  }
}

async function stopRecording() {
  try {
    await invoke('micromeet_stop_recording');
    // Бэкенд сам закроет окно виджета и вернёт основное окно.
  } catch (error) {
    console.warn('[microMeet][widget] остановка не удалась:', error);
  }
}

async function restoreMainWindow() {
  try {
    await invoke('micromeet_show_main_window');
  } catch (error) {
    console.warn('[microMeet][widget] возврат окна не удался:', error);
  }
}

function wire() {
  pauseBtn?.addEventListener('click', () => void togglePause());
  stopBtn?.addEventListener('click', () => void stopRecording());
  restoreBtn?.addEventListener('click', () => void restoreMainWindow());
  for (const btn of sourceBtns) {
    btn.addEventListener('click', () => void toggleMute(btn.dataset.track));
  }

  // Перетаскивание — через data-tauri-drag-region в micromeet-recorder.html
  // (ручной startDragging в этом приложении не работает).
}

async function init() {
  wire();
  if (!isDesktop) {
    if (stateEl) stateEl.textContent = 'Предпросмотр';
    if (stopBtn) stopBtn.disabled = true;
    return;
  }
  try {
    await listen('utility-hub-theme-changed', ({ payload }) => window.__MICROTHINGS_SET_THEME_MODE__?.(payload.themeMode));
    const status = await invoke('micromeet_recording_status');
    if (status?.recording) {
      applyRecording(status);
      if (status.mutes) {
        mutes.me = Boolean(status.mutes.me);
        mutes.them = Boolean(status.mutes.them);
        renderMutes();
      }
    } else {
      // Окно открыто без активной записи — скоро закроется бэкендом.
      state.meetingId = null;
      renderState();
    }
  } catch (error) {
    console.warn('[microMeet][widget] статус записи недоступен:', error);
  }
  try {
    await listenPrivateEvent('micromeet-event', (event) => {
      const payload = event.payload || {};
      if (payload.kind === 'recording-started') {
        applyRecording(payload);
      } else if (payload.kind === 'recording-paused' && payload.meetingId === state.meetingId) {
        state.paused = Boolean(payload.paused);
        if (state.paused) state.pausedAt = Date.now();
        else { state.pausedAccum += state.pausedAt ? (Date.now() - state.pausedAt) / 1000 : 0; state.pausedAt = null; }
        renderState();
      } else if (payload.kind === 'recording-muted' && payload.meetingId === state.meetingId) {
        const track = payload.track === 'them' ? 'them' : 'me';
        mutes[track] = Boolean(payload.muted);
        renderMutes();
      } else if (payload.kind === 'track-error') {
        // Сбой дорожки посреди записи: показать сразу, записанное не трогаем.
        showTrackError(String(payload.message || 'Ошибка записи звука'));
      }
    });
  } catch (error) {
    console.warn('[microMeet][widget] подписка на события недоступна:', error);
  }
}

void init();
