// microDictate — фронтенд виджета диктовки (dictate.html).
// Только статусы и анимации: вся логика (захват, расшифровка, буфер) — в Rust.
// События приходят из micro_dictate.rs как `microdictate-event`:
//   { kind: 'recording', startedAtMs } | { kind: 'processing' } | { kind: 'done' }
//   | { kind: 'error' } | { kind: 'hidden' }

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const widget = document.getElementById('widget');
const pillWrap = document.getElementById('pill-wrap');
const timeEl = document.getElementById('w-time');
const parts = {};
document.querySelectorAll('#widget .w-part').forEach((part) => { parts[part.dataset.part] = part; });

const PART_FOR = { recording: 'rec', processing: 'proc', done: 'done', error: 'err' };

let timer = null;
let timerStart = 0;

function setParts(active) {
  for (const [name, el] of Object.entries(parts)) {
    el.style.display = name === active ? '' : 'none';
  }
}

function stopTimer() {
  if (timer) { clearInterval(timer); timer = null; }
}

function formatSeconds(total) {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** Сообщить бэкенду фактическую ширину пилюли — нужно для зеркалирования у края экрана. */
function reportLayout() {
  if (!isTauri) return;
  const width = Math.ceil(widget.getBoundingClientRect().width);
  invoke('microdictate_report_layout', { width }).catch(() => {});
}

function toState(next, payload = {}) {
  stopTimer();
  if (next === 'error') parts.err.querySelector('.w-label').textContent = payload.message || 'Ничего не распознано';
  widget.classList.remove('recording', 'processing', 'done', 'error', 'leaving', 'show');
  if (next === 'hidden') {
    // Плавный уход: бэкенд спрячет окно через ~560 мс.
    widget.classList.add('leaving');
    return;
  }
  setParts(PART_FOR[next] || null);
  void widget.offsetWidth; // перезапуск анимаций появления и морфинга
  widget.classList.add('show', next);
  if (next !== 'recording') pillWrap.classList.add('swap');
  setTimeout(() => pillWrap.classList.remove('swap'), 520);

  if (next === 'recording') {
    timerStart = Number(payload.startedAtMs) || Date.now();
    timeEl.textContent = '0:00';
    timer = setInterval(() => {
      const seconds = Math.max(0, Math.floor((Date.now() - timerStart) / 1000));
      timeEl.textContent = formatSeconds(seconds);
    }, 500);
  }
  reportLayout();
}

async function wireEvents() {
  if (!isTauri) return;
  try {
    await listen('microdictate-event', (event) => {
      const payload = event.payload || {};
      switch (payload.kind) {
        case 'recording': toState('recording', payload); break;
        case 'processing': toState('processing'); break;
        case 'done': toState('done'); break;
        case 'error': toState('error', payload); break;
        case 'hidden': toState('hidden'); break;
        default: break;
      }
    });
  } catch (error) {
    console.warn('[microDictate] не удалось подписаться на события:', error);
  }
  // Тема виджета следует теме приложения (как в microMeet).
  try {
    await listen('utility-hub-theme-changed', (event) => {
      const mode = event.payload?.themeMode;
      if (['system', 'light', 'dark'].includes(mode) && window.__MICROTHINGS_SET_THEME_MODE__) {
        window.__MICROTHINGS_SET_THEME_MODE__(mode);
      }
    });
  } catch (error) {
    console.warn('[microDictate] не удалось подписаться на смену темы:', error);
  }
}

wireEvents();
