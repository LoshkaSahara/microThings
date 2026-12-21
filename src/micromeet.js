import { listenPrivateEvent } from './private-events.js';
// microMeet — модуль заметок со встреч (страница «Встречи» в microThings).
// Запись — локально (2 трека), расшифровка и сводки — через сервер ИИ (Open WebUI API).
// UI по утверждённому макету docs/micromeet-mockup.html.

import { isDesktop, invoke, listen, emit, convertFileSrc } from './desktop.js';
import { icon } from './meet-icons.js';
import { formatAudioTracks } from './meet-format.js';
import { icon as uiIcon } from './ui-icons.js';


const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
function esc(value = '') { return String(value).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }

const STATUS_BADGE = {
  new: ['Новая', 'new', 'clock'],
  recording: ['Запись', 'recording', 'mic'],
  transcribing: ['Расшифровка', 'progress', 'clock'],
  summarizing: ['Сводка', 'progress', 'sparkles'],
  ready: ['Готово', 'done', 'check'],
  failed: ['Ошибка', 'error', 'warning'],
};

// Статус встречи для списка: «Готово» — только когда есть сводка.
// Расшифровка без сводки — это ещё «Расшифровка», не «Готово».
function statusBadgeFor(m) {
  if (m.status === 'ready' && !m.hasSummary) {
    return ['Расшифровка', 'progress', 'clock'];
  }
  return STATUS_BADGE[m.status] || [m.status, '', 'clock'];
}

// ===== Состояние модуля (переживает переключение страниц) =====
const state = {
  initialized: false,
  meetings: [],
  registries: { tags: [], people: [] },
  selectedId: null,
  tagFilter: null,
  personFilter: null,
  query: '',
  tab: 'transcript',
  detail: null,          // кэш открытой встречи
  recording: null,       // {meetingId, startedAtMs, paused}
  pausedAccum: 0,
  pausedAt: null,
  liveLines: [],
  timerInterval: null,
  searchTimer: null,
  searchRequest: 0,
  searchResults: null,
  searchFailed: false,
  viewRequest: 0,
  summaryBusyId: null,   // id встречи, для которой готовится сводка
  summaryProgress: null, // сколько фрагментов сводки уже обработано
  summaryTotal: null,    // всего фрагментов сводки
  summaryMerge: false,   // true — идёт этап объединения частичных сводок
  transcribeProgress: null, // { meetingId, done, total } — расшифровка по пакетам
};

// ===== Утилиты =====
function toast(message) {
  const root = $('#toast-root');
  if (root) {
    const node = document.createElement('div');
    node.className = 'toast';
    node.textContent = message;
    root.append(node);
    setTimeout(() => node.remove(), 3600);
  } else {
    console.info('[microMeet]', message);
  }
}

// ===== Модалка подтверждения (вместо window.confirm) =====
// Возвращает null (отмена/Esc) или { checkbox } при подтверждении.
function showConfirmModal({ title, description = '', checkboxLabel = null, checkboxChecked = false, confirmLabel = 'Удалить' }) {
  return new Promise((resolve) => {
    const root = $('#mm-modal-root');
    if (!root) { resolve(null); return; }
    root.innerHTML = `
      <div class="modal-backdrop">
        <section class="modal mm-confirm-modal" role="dialog" aria-modal="true" aria-labelledby="mm-confirm-title">
          <div class="modal-head">
            <h2 id="mm-confirm-title">${esc(title)}</h2>
            <button class="modal-close" type="button" data-mm-action="cancel" aria-label="Закрыть">${icon('close', 16)}</button>
          </div>
          ${description ? `<p class="modal-description">${esc(description)}</p>` : ''}
          ${checkboxLabel ? `<label class="mm-confirm-check"><input type="checkbox" id="mm-confirm-audio" ${checkboxChecked ? 'checked' : ''}><span>${esc(checkboxLabel)}</span></label>` : ''}
          <div class="modal-actions">
            <button type="button" class="secondary-btn" data-mm-action="cancel">Отмена</button>
            <button type="button" class="primary-btn mm-confirm-danger" data-mm-action="confirm">${esc(confirmLabel)}</button>
          </div>
        </section>
      </div>`;
    const backdrop = $('.modal-backdrop', root);
    const finish = (result) => {
      document.removeEventListener('keydown', onKey);
      backdrop.classList.add('is-closing');
      backdrop.addEventListener('animationend', (event) => {
        if (event.target !== backdrop) return;
        root.innerHTML = '';
      }, { once: true });
      resolve(result);
    };
    const onKey = (event) => { if (event.key === 'Escape') finish(null); };
    document.addEventListener('keydown', onKey);
    // Крестик и кнопка «Отмена» — оба data-mm-action="cancel", вешаем на все.
    $$('[data-mm-action="cancel"]', root).forEach((btn) => btn.addEventListener('click', () => finish(null)));
    $('[data-mm-action="confirm"]', root)?.addEventListener('click', () => {
      finish({ checkbox: $('#mm-confirm-audio', root)?.checked ?? false });
    });
  });
}

function initials(name) {
  const value = String(name).trim();
  return value === 'Я' ? 'Я' : value.slice(0, 1).toUpperCase() || '?';
}

function personStyle(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.codePointAt(0)) % 360;
  // Preserve the person's existing hue; choose black/white by relative luminance.
  const channel = n => {
    const k = (n + h / 30) % 12;
    const rgb = .52 - .45 * .48 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return rgb <= .04045 ? rgb / 12.92 : ((rgb + .055) / 1.055) ** 2.4;
  };
  const luminance = .2126 * channel(0) + .7152 * channel(8) + .0722 * channel(4);
  const ink = (luminance + .05) / .05 >= 1.05 / (luminance + .05) ? '#000000' : '#FFFFFF';
  return `background:hsl(${h} 45% 52%);--avatar-ink:${ink}`;
}

function formatClock(totalSeconds) {
  const secs = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(secs / 3600);
  const m = Math.round((secs % 3600) / 60);
  if (h > 0) return `${h} ч ${m} мин`;
  return `${m} мин`;
}

const MONTHS = ['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
function formatDate(ms) {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}
function formatTimeOfDay(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// Сколько секунд идёт запись (для meta открытой встречи; сам виджет — отдельное окно).
function recordingElapsedSec() {
  if (!state.recording) return 0;
  const now = Date.now();
  let elapsed = (now - state.recording.startedAtMs) / 1000 - state.pausedAccum;
  if (state.recording.paused && state.pausedAt) elapsed -= (now - state.pausedAt) / 1000;
  return Math.max(0, elapsed);
}

async function startRecording() {
  if (state.recording) { toast('Запись уже идёт'); return; }
  try {
    const summary = await invoke('micromeet_start_recording');
    state.recording = { meetingId: summary.id, startedAtMs: summary.startedAtMs, paused: false };
    state.pausedAccum = 0;
    state.pausedAt = null;
    state.liveLines = [];
    state.trackErrors = [];
    setRecordButtonState();
    await refreshMeetings();
    state.selectedId = summary.id;
    if (state.meetings.some(m => m.id === summary.id)) renderMeetingView();
    toast('Запись началась — виджет в правом верхнем углу экрана');
  } catch (error) {
    toast(`Не удалось начать запись: ${error}`);
  }
}

async function stopRecording() {
  if (!state.recording) return;
  const meetingId = state.recording.meetingId;
  try {
    await invoke('micromeet_stop_recording');
    state.recording = null;
    state.pausedAt = null;
    setRecordButtonState();
    await refreshMeetings();
    if (state.selectedId === meetingId) renderMeetingView();
  } catch (error) {
    toast(`Не удалось остановить запись: ${error}`);
  }
}

async function togglePause() {
  if (!state.recording) return;
  const nextPaused = !state.recording.paused;
  try {
    await invoke('micromeet_pause_recording', { paused: nextPaused });
    state.recording.paused = nextPaused;
    if (nextPaused) state.pausedAt = Date.now();
    else { state.pausedAccum += state.pausedAt ? (Date.now() - state.pausedAt) / 1000 : 0; state.pausedAt = null; }
    state.recording.paused = nextPaused;
  } catch (error) {
    toast(`Не удалось переключить паузу: ${error}`);
  }
}

function setRecordButtonState() {
  const btn = $('#mm-record-btn');
  if (!btn) return;
  const label = $('#mm-record-label');
  if (state.recording) {
    btn.classList.add('recording');
    if (label) label.textContent = 'Идёт запись…';
  } else {
    btn.classList.remove('recording');
    if (label) label.textContent = 'Записать встречу';
  }
}

// ===== События из Rust =====
async function onMeetEvent(payload) {
  const kind = payload?.kind;
  if (kind === 'transcript') {
    const line = payload.line;
    if (!line) return;
    state.liveLines.push(line);
    if (state.detail && state.detail.id === payload.meetingId) {
      state.detail.transcript.push({ tStartSec: line.t, speaker: line.speaker, text: line.text });
      if (state.tab === 'transcript') appendTranscriptLine(line);
    }
    const meeting = state.meetings.find((m) => m.id === payload.meetingId);
    if (meeting) meeting.transcriptCount = (meeting.transcriptCount || 0) + 1;
  } else if (kind === 'progress' && payload.stage === 'transcribe') {
    // Прогресс расшифровки: сколько аудиопакетов обработано из поступивших.
    state.transcribeProgress = { meetingId: payload.meetingId, done: payload.done, total: payload.total };
    // Этапы в блоке «Сводка» обновляем точечно — полная перерисовка на каждый пакет слишком дорога.
    if (state.detail?.id === payload.meetingId) {
      const count = document.querySelector('[data-role="stage-transcribe-count"]');
      if (count) count.textContent = ` — пакет ${payload.done}/${payload.total}`;
      const label = document.querySelector('[data-role="stage-label"]');
      if (label) label.textContent = `Расшифровка пакета ${payload.done}/${payload.total}…`;
      const fill = document.querySelector('[data-role="stage-fill"]');
      if (fill && payload.total) fill.style.width = `${Math.round((payload.done / payload.total) * 100)}%`;
    }
  } else if (kind === 'transcript-error') {
    toast(`Ошибка расшифровки: ${payload.message || 'неизвестная ошибка'}`);
  } else if (kind === 'status') {
    const meeting = state.meetings.find((m) => m.id === payload.meetingId);
    if (meeting) meeting.status = payload.status;
    if (payload.status === 'summarizing') {
      state.summaryBusyId = payload.meetingId;
      state.summaryMerge = payload.merge === true;
      state.summaryProgress = Number.isFinite(payload.summaryProgress) ? payload.summaryProgress : null;
      state.summaryTotal = Number.isFinite(payload.summaryTotal) ? payload.summaryTotal : null;
      // Этапы обработки показываются в блоке «Сводка» — открываем эту вкладку.
      if (state.detail?.id === payload.meetingId && state.tab !== 'summary') state.tab = 'summary';
    }
    if (payload.status === 'ready' || payload.status === 'failed') {
      if (state.summaryBusyId === payload.meetingId) { state.summaryBusyId = null; state.summaryProgress = null; state.summaryTotal = null; state.summaryMerge = false; }
      if (state.transcribeProgress?.meetingId === payload.meetingId) state.transcribeProgress = null;
    }
    if (state.detail && state.detail.id === payload.meetingId) {
      state.detail.status = payload.status;
      if (payload.status === 'ready' || payload.status === 'failed') {
        await refreshMeetings();
        renderList();
        await renderMeetingView();
      } else {
        renderMeetingView();
      }
    } else if (payload.status === 'ready' || payload.status === 'failed') {
      await refreshMeetings();
      renderList();
    } else {
      renderList();
    }
  } else if (kind === 'recording-started') {
    if (!state.recording) {
      state.recording = { meetingId: payload.meetingId, startedAtMs: payload.startedAtMs, paused: false };
      state.pausedAccum = 0;
      state.pausedAt = null;
      state.liveLines = [];
      state.trackErrors = [];
      setRecordButtonState();
    }
    // Встреча уже в БД — сразу показываем её в боковой панели.
    await refreshMeetings();
    if (!$('#mm-meeting-list')) return; // страница уже переключилась
    renderList();
    if (state.selectedId === payload.meetingId) await renderMeetingView();
  } else if (kind === 'recording-stopped') {
    // Остановка могла прийти из виджета — сбрасываем состояние кнопки записи.
    if (state.recording && (!payload.meetingId || state.recording.meetingId === payload.meetingId)) {
      state.recording = null;
      state.pausedAt = null;
      setRecordButtonState();
      await refreshMeetings();
      if (!$('#mm-meeting-list')) return; // страница уже переключилась
      renderList();
      if (state.selectedId === payload.meetingId) await renderMeetingView();
    }
  } else if (kind === 'track-error') {
    // Сбой дорожки посреди записи: показать сразу, записанное не трогаем.
    toast(String(payload.message || 'Ошибка записи звука'));
  } else if (kind === 'error') {
    toast(String(payload.message || 'Ошибка microMeet'));
  }
}

function appendTranscriptLine(line) {
  const chat = $('#mm-transcript-chat');
  if (!chat) return;
  const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
  chat.querySelector('.mm-transcript-empty')?.remove();
  chat.insertAdjacentHTML('beforeend', transcriptLineHtml(line));
  // Живая расшифровка: держимся нижней границы, если пользователь и так внизу.
  if (atBottom || state.recording) chat.scrollTop = chat.scrollHeight;
}

// ===== Данные =====
async function refreshMeetings() {
  if (!isDesktop) return;
  try {
    state.meetings = await invoke('micromeet_list_meetings');
    await refreshRegistries();
  } catch (error) {
    toast(`Не удалось загрузить встречи: ${error}`);
  }
}

async function refreshRegistries() {
  if (!isDesktop) return;
  try {
    state.registries = await invoke('micromeet_list_registries');
  } catch { /* реестр не критичен */ }
}

// ===== Список встреч =====
// Сортировка: дни сверху вниз по убыванию даты; внутри дня новые сверху,
// встречи в обработке (запись/расшифровка/сводка) — в самом низу своего дня.
const BUSY_STATUSES = new Set(['recording', 'transcribing', 'summarizing', 'processing', 'paused']);
function visibleMeetings() {
  return state.meetings
    .filter((m) =>
      (!state.tagFilter || m.tags.includes(state.tagFilter)) &&
      (!state.personFilter || m.people.includes(state.personFilter)))
    .sort((a, b) => b.startedAtMs - a.startedAtMs);
}

function renderList() {
  const listEl = $('#mm-meeting-list');
  if (!listEl) return;
  const searching = state.query.trim().length >= 2;
  const head = $('#mm-count-pill');
  if (head) head.textContent = String(state.meetings.length);
  if (searching && !state.searchResults) {
    listEl.innerHTML = `<div class="mm-list-empty" role="status">${state.searchFailed
      ? 'Не удалось выполнить поиск. Измени запрос и попробуй снова.' : 'Поиск…'}</div>`;
    return;
  }
  let items = visibleMeetings();
  if (searching) {
    // micromeet_search уже ищет по названиям и расшифровкам; фильтры применяем локально.
    items = items.filter((m) => state.searchResults.has(m.id));
  }
  const groups = new Map();
  for (const meeting of items) {
    const date = formatDate(meeting.startedAtMs);
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(meeting);
  }
  // Внутри дня: готовые сверху (новые сначала), обрабатывающиеся — внизу дня.
  for (const group of groups.values()) {
    group.sort((a, b) =>
      (BUSY_STATUSES.has(a.status) ? 1 : 0) - (BUSY_STATUSES.has(b.status) ? 1 : 0) ||
      b.startedAtMs - a.startedAtMs);
  }
  listEl.innerHTML = [...groups.entries()].map(([date, group]) =>
    `<div class="mm-list-caption">${esc(date)}<span class="mm-date-count">${group.length}</span></div>` + group.map(meetingItemHtml).join('')
  ).join('') || `<div class="mm-list-empty">${searching ? 'Ничего не найдено' : (state.tagFilter || state.personFilter) ? 'Нет встреч по фильтру' : 'Встреч пока нет'}</div>`;
  $$('.mm-meeting-item', listEl).forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedId = btn.dataset.id;
      renderList();
      void renderMeetingView();
    });
  });
}

function meetingItemHtml(m) {
  const [badgeText, badgeClass, badgeIcon] = statusBadgeFor(m);
  const tags = m.tags.slice(0, 3);
  const people = m.people.slice(0, 3);
  const moreTags = m.tags.length - tags.length;
  const morePeople = m.people.length - people.length;
  return `
    <button class="mm-meeting-item ${m.id === state.selectedId ? 'active' : ''}" data-id="${esc(m.id)}" title="${esc(m.title)}">
      <span class="mm-mi-top"><span class="mm-mi-title">${esc(m.title)}</span></span>
      <span class="mm-mi-meta"><span>${formatTimeOfDay(m.startedAtMs)}</span><span>${m.durationSec > 0 ? formatDuration(m.durationSec) : '—'}</span>
        <span class="mm-mi-status ${badgeClass}">${icon(badgeIcon, 10)}${esc(badgeText)}</span></span>
      ${m.tags.length ? `<span class="mm-mi-tags">${tags.map((t) => `<span class="mm-mi-tag">${esc(t)}</span>`).join('')}${moreTags > 0 ? `<span class="mm-mi-more">+${moreTags}</span>` : ''}</span>` : ''}
      ${m.people.length ? `<span class="mm-mi-people">${people.map((p) => `<span class="mm-mi-person"><span class="mm-avatar-mini" style="${personStyle(p)}">${esc(initials(p))}</span>${esc(p)}</span>`).join('')}${morePeople > 0 ? `<span class="mm-mi-more">+${morePeople}</span>` : ''}</span>` : ''}
    </button>`;
}

// ===== Встреча: общий вид =====
async function renderMeetingView() {
  const viewEl = $('#mm-view-col');
  if (!viewEl) return;
  const id = state.selectedId;
  const request = ++state.viewRequest;
  if (!id) {
    state.detail = null;
    viewEl.innerHTML = `<div class="mm-empty-state"><div><strong>${state.meetings.length ? 'Выбери встречу слева' : 'Здесь появятся расшифровка и сводка'}</strong>${state.recording ? 'Идёт запись встречи' : 'Чтобы начать новую запись, нажми «Записать встречу».'}</div></div>`;
    return;
  }
  // A later request can even be for the same meeting (A → B → A).
  const isCurrent = () => request === state.viewRequest && id === state.selectedId && viewEl.isConnected;
  if (state.detail?.id !== id) {
    state.detail = null;
    viewEl.innerHTML = '<div class="mm-empty-state" role="status">Загрузка встречи…</div>';
  }
  let detail;
  try {
    detail = await invoke('micromeet_get_meeting', { id });
  } catch (error) {
    if (!isCurrent()) return;
    state.selectedId = null;
    state.detail = null;
    renderList();
    viewEl.innerHTML = `<div class="mm-empty-state"><div>${esc(String(error))}</div></div>`;
    return;
  }
  if (!isCurrent()) return;
  state.detail = detail;
  if (state.tab !== 'transcript' && state.tab !== 'summary') state.tab = 'transcript';

  const recordingNow = state.recording?.meetingId === detail.id;
  const audioTracks = detail.tracks.filter((t) => t.exists).length;
  viewEl.innerHTML = `
    <section class="mm-meeting-detail">
      <header class="mm-meeting-head">
        <div class="mm-meeting-title-row">
          <div style="flex:1;min-width:0"><input class="mm-title-input" id="mm-title-input" value="${esc(detail.title)}" title="${esc(detail.title)}" ${recordingNow ? 'readonly' : ''} aria-label="Название встречи" /></div>
          ${recordingNow ? '' : `<div class="mm-meeting-actions">
            <button class="mm-btn mm-btn-quiet" id="mm-export-btn" title="Сохранить встречу в Markdown" aria-label="Экспорт .md">${icon('download', 15)}<span>Экспорт .md</span></button>
            <button class="mm-btn mm-btn-quiet mm-btn-danger" id="mm-delete-btn" title="Удалить встречу" aria-label="Удалить встречу">${icon('trash', 15)}<span>Удалить</span></button>
          </div>`}
        </div>
        <div class="mm-meeting-meta">
          <span class="mm-meta-item">${icon('calendar', 14)} ${formatDate(detail.startedAtMs)}, ${formatTimeOfDay(detail.startedAtMs)}</span>
          <span class="mm-meta-item">${icon('clock', 14)} ${detail.durationSec > 0 ? formatDuration(detail.durationSec) : recordingNow ? formatClock(recordingElapsedSec()) : '—'}</span>
          <span class="mm-meta-item">${icon('folder', 14)} ${formatAudioTracks(audioTracks)}</span>
          ${detail.sourceApp ? `<span class="mm-meta-item">${icon('message', 14)} ${esc(detail.sourceApp)}</span>` : ''}
        </div>
        ${chipRow('tags', detail.tags)}
        ${chipRow('people', detail.people)}
      </header>
      <nav class="mm-tabs" data-tab-style="segmented" aria-label="Разделы встречи">
        <button class="mm-tab ${state.tab === 'transcript' ? 'active' : ''}" data-tab="transcript">${icon('message', 16)} Расшифровка</button>
        <button class="mm-tab ${state.tab === 'summary' ? 'active' : ''}" data-tab="summary">${icon('sparkles', 16)} Сводка</button>
      </nav>
      <div class="mm-tab-body" id="mm-tab-body"></div>
    </section>`;
  wireMeetingHeader(detail);
  wireChips(detail); // баг-фикс: чипы не работали, потому что обработчики не навешивались
  $$('.mm-tab', viewEl).forEach((tab) => {
    tab.addEventListener('click', () => {
      state.tab = tab.dataset.tab;
      $$('.mm-tab', viewEl).forEach((t) => t.classList.toggle('active', t === tab));
      renderTabBody();
    });
  });
  renderTabBody();
}

function wireMeetingHeader(detail) {
  const titleInput = $('#mm-title-input');
  if (titleInput) {
    const saveTitle = async () => {
      const value = titleInput.value.trim();
      if (!value || value === detail.title) { titleInput.value = detail.title; return; }
      try {
        await invoke('micromeet_update_meeting', { id: detail.id, patch: { title: value } });
        detail.title = value;
        const meeting = state.meetings.find((m) => m.id === detail.id);
        if (meeting) meeting.title = value;
        renderList();
        toast('Название сохранено');
      } catch (error) {
        titleInput.value = detail.title;
        toast(String(error));
      }
    };
    titleInput.addEventListener('change', saveTitle);
    titleInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') titleInput.blur();
      if (event.key === 'Escape') { titleInput.value = detail.title; titleInput.blur(); }
    });
  }
  const exportBtn = $('#mm-export-btn');
  if (exportBtn) {
    exportBtn.addEventListener('click', async () => {
      try {
        let targetPath = null;
        if (isDesktop) {
          const stamp = new Date(detail.startedAtMs || Date.now());
          const stampPart = `${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, '0')}${String(stamp.getDate()).padStart(2, '0')}`;
          const safeTitle = detail.title.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'Встреча';
          targetPath = await invoke('pick_save_path', {
            title: 'Куда сохранить встречу',
            defaultPath: `${safeTitle}-${stampPart}.md`,
            filters: [{ name: 'Markdown', extensions: ['md'] }],
          });
          if (!targetPath) return;
        }
        const path = await invoke('micromeet_export_meeting', { id: detail.id, targetPath });
        toast(`Экспортировано: ${path}`);
      } catch (error) { toast(String(error)); }
    });
  }
  const deleteBtn = $('#mm-delete-btn');
  if (deleteBtn) {
    deleteBtn.addEventListener('click', async () => {
      // «Хранить записи встреч после обработки» — от него зависит чекбокс аудио.
      let keepRecordings = true;
      if (isDesktop) {
        try {
          const config = await invoke('micromeet_get_config');
          keepRecordings = config?.keepRecordings !== false;
        } catch { /* не удалось прочитать настройки — показываем чекбокс по умолчанию */ }
      }
      let deleteAudio = true;
      if (isDesktop) {
        const result = await showConfirmModal({
          title: 'Удалить встречу?',
          description: `«${detail.title}» — расшифровка, сводка и заметки будут удалены безвозвратно.`,
          checkboxLabel: keepRecordings ? 'Удалить аудиозапись встречи' : null,
          checkboxChecked: true,
        });
        if (!result) return;
        deleteAudio = Boolean(result.checkbox);
      } else if (!window.confirm(`Удалить встречу «${detail.title}»?`)) {
        return;
      }
      try {
        await invoke('micromeet_delete_meeting', { id: detail.id, deleteAudio });
        toast('Встреча удалена');
        if (state.selectedId === detail.id) {
          state.selectedId = null;
          state.meetings = state.meetings.filter(meeting => meeting.id !== detail.id);
          renderList();
          void renderMeetingView();
        }
        await refreshMeetings();
        renderList();
      } catch (error) { toast(String(error)); }
    });
  }
}

// ===== Чипы тегов/участников =====
function chipRow(type, items) {
  const isTag = type === 'tags';
  return `
    <div class="mm-chip-block">
      <span class="mm-chip-label">${icon(isTag ? 'tag' : 'users', 12)} ${isTag ? 'Теги' : 'Участники'}</span>
      <div class="mm-chips" data-type="${type}">
        ${items.map((value) => isTag
          ? `<span class="mm-chip tag">${esc(value)}<button class="mm-chip-remove" data-rm="${esc(value)}" title="Убрать тег" aria-label="Убрать тег ${esc(value)}">${icon('close', 12)}</button></span>`
          : `<span class="mm-chip person"><span class="mm-avatar" style="${personStyle(value)}">${esc(initials(value))}</span>${esc(value)}<button class="mm-chip-remove" data-rm="${esc(value)}" title="Убрать участника" aria-label="Убрать участника ${esc(value)}">${icon('close', 12)}</button></span>`).join('')}
        <button class="mm-chip-add" data-add="${type}">${icon('plus', 13)} ${isTag ? 'Добавить тег' : 'Добавить участника'}</button>
      </div>
    </div>`;
}

function wireChips(detail) {
  $$('#mm-view-col .mm-chips .mm-chip-remove').forEach((btn) => {
    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      const type = btn.closest('.mm-chips').dataset.type;
      const value = btn.dataset.rm;
      try {
        await invoke(type === 'tags' ? 'micromeet_remove_meeting_tag' : 'micromeet_remove_meeting_person', { id: detail.id, value });
        updateMeetingChips(detail.id, type, value, false);
        await refreshRegistries();
      } catch (error) { toast(String(error)); }
    });
  });
  $$('#mm-view-col [data-add]').forEach((btn) => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      openAutocomplete(btn, btn.dataset.add, detail);
    });
  });
}

function updateMeetingChips(id, type, value, added) {
  // The user may have left and reopened this meeting while the change was saved.
  // Apply just the confirmed edit to the current copies, never the old card's arrays.
  const key = type === 'tags' ? 'tags' : 'people';
  const detail = state.detail;
  const meeting = state.meetings.find(item => item.id === id);
  for (const item of [meeting, detail]) {
    if (item?.id !== id) continue;
    if (!added) item[key] = item[key].filter(entry => entry !== value);
    else if (!item[key].includes(value)) item[key].push(value);
  }
  renderList();
  if (detail?.id !== id) return;
  const head = $('#mm-view-col .mm-meeting-head');
  if (!head) return;
  $$('#mm-view-col .mm-chip-block').forEach((node) => node.remove());
  head.insertAdjacentHTML('beforeend', chipRow('tags', detail.tags) + chipRow('people', detail.people));
  wireChips(detail);
}

function closeAllPopovers() {
  $$('.mm-ac-pop, .mm-filter-pop').forEach((p) => p.remove());
  const modelPop = $('#mm-model-pop');
  if (modelPop) modelPop.hidden = true;
  const toggle = $('#mm-model-toggle');
  if (toggle) { toggle.classList.remove('active'); toggle.setAttribute('aria-expanded', 'false'); }
}

document.addEventListener('click', (event) => {
  if (!event.target.closest('.mm-ac-pop') && !event.target.closest('[data-add]') && !event.target.closest('.mm-filter-btn')
    && !event.target.closest('.mm-model-pop') && !event.target.closest('#mm-model-toggle')) closeAllPopovers();
});

// Прокрутка закрывает поповеры: иначе они «висят» над прокручиваемым контентом
// (capture-фаза — скролл внутри контейнеров не всплывает до document).
// Отдельно ловим wheel: он приходит даже когда контент прокрутить нельзя.
function closeOnOutsideScroll(event) {
  if (event.target.closest?.('.mm-ac-pop, .mm-filter-pop')) return;
  closeAllPopovers();
}
document.addEventListener('scroll', closeOnOutsideScroll, true);
document.addEventListener('wheel', closeOnOutsideScroll, { passive: true });

// ===== Поповер «Модели обработки» =====
// Встроен в .mm-record-controls (как в макете): независимые селекты Сводка/Расшифровка
// + подвал с кнопкой «Применить»; сохранение через micromeet_save_config.
async function openModelPopover() {
  const pop = $('#mm-model-pop');
  const toggle = $('#mm-model-toggle');
  if (!pop || !toggle) return;
  if (!pop.hidden) { closeAllPopovers(); return; }
  closeAllPopovers();
  let config = null;
  try {
    config = await invoke('micromeet_get_config');
  } catch (error) { toast(String(error)); return; }

  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const provider = providers.find((p) => p.id === config.providerId) || null;
  const models = provider ? (provider.models || []).filter((m) => m.enabled) : [];

  const modelOptions = (current) => models.map((m) =>
    `<option value="${esc(m.id)}" ${m.id === current ? 'selected' : ''}>${esc(m.id)}</option>`).join('');

  if (!provider || !models.length) {
    pop.innerHTML = `
      <div class="mm-model-pop-title">Модели обработки</div>
      <div class="mm-model-provider-hint">${icon('warning', 14)} Провайдер ещё не подключён. Выбор моделей сохранится; для реальной обработки сначала настрой провайдера ИИ.</div>
      <label class="mm-model-field"><span>Сводка</span><select id="mm-pop-summary-model" disabled><option>—</option></select></label>
      <label class="mm-model-field"><span>Расшифровка</span><select id="mm-pop-transcription-model" disabled><option>—</option></select></label>
      <div class="mm-model-pop-footer"><span>Можно изменить в настройках</span><button class="mm-btn mm-btn-quiet" id="mm-model-open-settings" type="button">Настроить</button></div>`;
  } else {
    pop.innerHTML = `
      <div class="mm-model-pop-title">Модели обработки</div>
      <label class="mm-model-field"><span>Сводка</span><select id="mm-pop-summary-model">${modelOptions(config.summaryModel || models[0].id)}</select></label>
      <label class="mm-model-field"><span>Расшифровка</span><select id="mm-pop-transcription-model">${modelOptions(config.transcriptionModel || models[0].id)}</select></label>
      <div class="mm-model-pop-footer"><span>Можно изменить в настройках</span><button class="mm-btn mm-btn-primary" id="mm-model-apply" type="button">Применить</button></div>`;
  }

  pop.hidden = false;
  toggle.classList.add('active');
  toggle.setAttribute('aria-expanded', 'true');
  pop.addEventListener('click', (event) => event.stopPropagation());

  const openSettings = $('#mm-model-open-settings', pop);
  if (openSettings) {
    openSettings.addEventListener('click', async () => {
      try { await invoke('open_main_settings', { section: 'microMeet' }); }
      catch (error) { toast(String(error)); }
    });
    return;
  }

  const applyBtn = $('#mm-model-apply', pop);
  if (applyBtn) {
    applyBtn.addEventListener('click', async () => {
      const summaryModel = $('#mm-pop-summary-model', pop)?.value || '';
      const transcriptionModel = $('#mm-pop-transcription-model', pop)?.value || '';
      applyBtn.disabled = true;
      try {
        await invoke('micromeet_save_config', { patch: { summaryModel, transcriptionModel } });
        // Сообщаем главному окну: иначе его следующее saveSettings() затрёт
        // модели устаревшим состоянием из памяти (выбор «слетит»).
        await emit('micromeet-config-updated', { summaryModel, transcriptionModel });
        toast('Модели обработки сохранены');
        closeAllPopovers();
      } catch (error) {
        toast(String(error));
        applyBtn.disabled = false;
      }
    });
  }
}

function openAutocomplete(anchor, type, detail) {
  closeAllPopovers();
  const isTag = type === 'tags';
  const pop = document.createElement('div');
  pop.className = 'mm-ac-pop';
  const label = isTag ? 'Новый тег' : 'Имя участника';
  pop.innerHTML = `
    <input class="mm-chip-input mm-input" style="width:calc(100% - 8px);margin:4px;border-radius:6px" aria-label="${label}" placeholder="${label}…" />
    <div class="ac-sugs"></div>`;
  document.body.append(pop);
  const rect = anchor.getBoundingClientRect();
  pop.style.left = `${Math.min(rect.left, window.innerWidth - 210)}px`;
  pop.style.top = `${rect.bottom + 6}px`;
  const input = pop.querySelector('input');
  const sugs = pop.querySelector('.ac-sugs');
  input.focus();

  const registryValues = () => (isTag ? state.registries.tags : state.registries.people).map((item) => item.value);

  function renderSugs() {
    const q = input.value.trim().toLowerCase();
    const existing = isTag ? detail.tags : detail.people;
    const list = registryValues().filter((v) => v.toLowerCase().includes(q) && !existing.includes(v));
    const exact = q && !registryValues().some((v) => v.toLowerCase() === q) && !existing.includes(input.value.trim());
    sugs.innerHTML = (exact ? `<button class="ac-item"><span class="new">${icon('plus', 13)} Создать «${esc(input.value.trim())}»</span></button>` : '') +
      list.map((v) => `<button class="ac-item">${esc(v)}</button>`).join('') +
      (!exact && !list.length ? `<div class="ac-empty">${q ? 'Нет совпадений' : 'Реестр пуст — введи первое значение'}</div>` : '');
    $$('.ac-item', sugs).forEach((b, idx) => {
      b.addEventListener('click', () => {
        const value = exact && idx === 0 ? input.value.trim() : (exact ? list[idx - 1] : list[idx]);
        void addValue(value);
      });
    });
  }

  async function addValue(value) {
    if (!value) return;
    try {
      await invoke(isTag ? 'micromeet_add_meeting_tag' : 'micromeet_add_meeting_person', { id: detail.id, value });
      pop.remove();
      updateMeetingChips(detail.id, type, value, true);
      await refreshRegistries();
      toast(isTag ? `Тег «${value}» добавлен` : `Участник «${value}» добавлен`);
    } catch (error) { toast(String(error)); }
  }

  input.addEventListener('input', renderSugs);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void addValue(input.value.trim()); }
    if (event.key === 'Escape') closeAllPopovers();
  });
  pop.addEventListener('click', (event) => event.stopPropagation());
  renderSugs();
}

// ===== Вкладки встречи =====
function renderTabBody() {
  const body = $('#mm-tab-body');
  const detail = state.detail;
  if (!body || !detail) return;
  if (state.tab === 'transcript') renderTranscriptTab(body, detail);
  else renderSummaryTab(body, detail);
}

function transcriptLineHtml(line) {
  const who = line.speaker === 'me' ? 'Я' : line.speaker === 'them' ? 'Собеседник' : line.speaker;
  const t = Number(line.tStartSec ?? line.t);
  return `
    <div class="mm-msg ${line.speaker === 'me' ? 'me' : ''}">
      <span class="mm-avatar" style="${personStyle(who)}">${esc(initials(who))}</span>
      <div class="mm-msg-body">
        <span class="mm-msg-meta">${esc(who)}${Number.isFinite(t) ? `<span class="mm-msg-time">${formatClock(t)}</span>` : ''}</span>
        <div class="mm-bubble">${esc(line.text)}</div>
      </div>
    </div>`;
}

function trackLabel(kind) {
  return kind === 'me' || kind === 'microphone' ? 'Мой микрофон' : 'Звук с компьютера';
}

function renderTranscriptTab(body, detail) {
  // Длинную расшифровку рисуем порциями: первые 400 строк сразу, остальные —
  // в фоне, чтобы переключение вкладки не подвисало на тысячах DOM-узлов.
  const TRANSCRIPT_INITIAL = 400;
  const lines = detail.transcript || [];
  const visible = lines.slice(0, TRANSCRIPT_INITIAL);
  body.innerHTML = `
    <section class="mm-card">
      <div class="mm-card-heading"><h2>Расшифровка</h2></div>
      ${detail.status === 'transcribing' ? '<div class="mm-processing-note"><span class="mm-status-dot"></span> Идёт обработка аудио — строки появятся здесь в реальном времени…</div>' : ''}
      ${detail.status === 'failed' && detail.lastError ? `<div class="mm-error-note">${icon('warning', 16)} ${esc(detail.lastError)}</div>` : ''}
      <div class="mm-transcript-wrap">
        <div class="mm-transcript-list" id="mm-transcript-chat">${visible.map(transcriptLineHtml).join('') ||
          '<div class="mm-transcript-empty">Расшифровка появится здесь по мере готовности чанков — не нужно ждать остановки записи.</div>'}
          <button class="mm-jump-end" id="mm-jump-end" type="button" title="В конец расшифровки" aria-label="В конец расшифровки" hidden>${icon('chevron-down', 18)}</button>
        </div>
      </div>
    </section>
    ${detail.tracks.some((t) => t.exists) ? renderAudioPlayersCard(detail) : ''}`;

  const chat = $('#mm-transcript-chat');
  const jumpBtn = $('#mm-jump-end');
  const updateJump = () => {
    if (!chat || !jumpBtn) return;
    const distance = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
    jumpBtn.hidden = distance < 48;
  };
  if (chat && jumpBtn) {
    chat.addEventListener('scroll', updateJump, { passive: true });
    jumpBtn.addEventListener('click', () => chat.scrollTo({ top: chat.scrollHeight, behavior: 'smooth' }));
  }
  if (chat) chat.scrollTop = state.recording?.meetingId === detail.id ? chat.scrollHeight : 0;
  updateJump();
  $$('.mm-audio-track', body).forEach((node) => wireWavePlayer(node));

  // Дорисовываем остаток расшифровки порциями, пока открыта эта же вкладка.
  if (chat && lines.length > visible.length) {
    let index = visible.length;
    const step = () => {
      if (!chat.isConnected || state.tab !== 'transcript' || state.detail?.id !== detail.id) return;
      const end = Math.min(index + 300, lines.length);
      const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
      let html = '';
      for (let i = index; i < end; i++) html += transcriptLineHtml(lines[i]);
      chat.insertAdjacentHTML('beforeend', html);
      index = end;
      if (atBottom) chat.scrollTop = chat.scrollHeight;
      if (index < lines.length) setTimeout(step, 0);
    };
    setTimeout(step, 0);
  }
}

// ===== Аудиоплеер с волной (перемотка кликом по волне) =====
function trackFileName(path) {
  return String(path || '').split(/[\\/]/).pop() || 'audio.wav';
}

function renderAudioPlayersCard(detail) {
  const players = detail.tracks.filter((t) => t.exists).map((track) => `
    <div class="mm-audio-track" data-track-path="${esc(track.path)}" data-track-kind="${esc(track.kind)}">
      <div class="mm-audio-track-head">
        <div class="mm-audio-track-source">${icon(track.kind === 'me' || track.kind === 'microphone' ? 'mic' : 'speaker', 16)}<span><strong>${esc(trackLabel(track.kind))}</strong><small>${esc(trackFileName(track.path))}</small></span></div>
        <span class="mm-audio-time" data-role="time">--:-- / --:--</span>
        <button class="mm-audio-open" data-role="open">${icon('folder', 17)}<span>Открыть файл</span></button>
      </div>
      <div class="mm-audio-track-body">
        <button class="mm-audio-play" data-role="play" title="Прослушать" aria-label="Воспроизвести">${icon('play', 16)}</button>
        <div class="mm-audio-wave"><canvas data-role="wave"></canvas></div>
      </div>
      <audio class="mm-audio" preload="metadata" src="${esc(convertFileSrc(track.path))}"></audio>
    </div>`).join('');
  return `
    <section class="mm-card mm-audio-card">
      <div class="mm-card-heading"><h2>Аудиозаписи</h2><span class="mm-card-source">клик по волне — перемотка</span></div>
      ${players}
    </section>`;
}

// Пики WAV считает Rust (micromeet_wav_peaks): чтение через asset-протокол из webview ненадёжно.
async function loadWavPeaks(path, buckets = 700) {
  const result = await invoke('micromeet_wav_peaks', { path, buckets });
  return { peaks: Float32Array.from(result.peaks || []), duration: Number(result.duration) || 0 };
}

function drawWave(canvas, peaks, progress) {
  if (!canvas.isConnected) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.clientWidth === 0 || canvas.clientHeight === 0) {
    // Холст ещё не в раскладке — пробуем на следующем кадре.
    requestAnimationFrame(() => drawWave(canvas, peaks, progress));
    return;
  }
  const width = canvas.width = canvas.clientWidth * dpr;
  const height = canvas.height = canvas.clientHeight * dpr;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);
  if (!peaks || !peaks.length) return;
  const styles = getComputedStyle(document.body);
  const accent = styles.getPropertyValue('--app-accent').trim() || '#179299';
  const muted = styles.getPropertyValue('--ui-border').trim() || '#dde3ea';
  const barCount = peaks.length;
  const barWidth = Math.max(1, width / barCount - 1);
  const playedX = width * progress;
  for (let i = 0; i < barCount; i += 1) {
    const h = Math.max(2, peaks[i] * (height - 4));
    const x = (i * width) / barCount;
    ctx.fillStyle = x + barWidth <= playedX ? accent : muted;
    ctx.fillRect(x, (height - h) / 2, barWidth, h);
  }
}

function wireWavePlayer(node) {
  const audio = node.querySelector('.mm-audio');
  const canvas = node.querySelector('[data-role="wave"]');
  const playBtn = node.querySelector('[data-role="play"]');
  const timeEl = node.querySelector('[data-role="time"]');
  const openBtn = node.querySelector('[data-role="open"]');
  if (openBtn) openBtn.addEventListener('click', () => void invoke('micromeet_reveal_path', { path: node.dataset.trackPath }));
  if (!audio || !canvas || !playBtn) return;

  let peaks = null;
  let seeking = false;

  const fmt = (sec) => formatClock(Number.isFinite(sec) ? sec : 0);
  const update = () => {
    const progress = audio.duration > 0 ? audio.currentTime / audio.duration : 0;
    if (peaks) drawWave(canvas, peaks, progress);
    timeEl.textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`;
  };

  // Волна строим из самого WAV-файла; при ошибке остаётся перемотка по времени.
  void (async () => {
    try {
      const result = await loadWavPeaks(node.dataset.trackPath || audio.src);
      peaks = result.peaks;
      drawWave(canvas, peaks, 0);
    } catch (error) {
      console.warn('[microMeet] не удалось построить волну:', error);
      // Пока запись идёт, WAV ещё пишется на диск — волны не будет, и это не ошибка.
      const recordingNow = state.recording?.meetingId === state.detail?.id;
      const text = recordingNow
        ? 'Запись ещё идёт — волна появится после остановки'
        : `Волна недоступна: ${error?.message || String(error)}`;
      const fallback = Object.assign(document.createElement('div'), { className: 'mm-wave-fallback', textContent: text });
      if (recordingNow) fallback.classList.add('is-live');
      canvas.replaceWith(fallback);
    }
  })();

  const seekFromEvent = (event) => {
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    if (audio.duration > 0) {
      audio.currentTime = ratio * audio.duration;
      update();
    }
  };
  canvas.addEventListener('pointerdown', (event) => {
    seeking = true;
    canvas.setPointerCapture(event.pointerId);
    seekFromEvent(event);
  });
  canvas.addEventListener('pointermove', (event) => { if (seeking) seekFromEvent(event); });
  canvas.addEventListener('pointerup', () => { seeking = false; });

  playBtn.addEventListener('click', () => {
    if (audio.paused) {
      $$('.mm-audio-track').forEach((other) => {
        if (other !== node) {
          other.querySelector('.mm-audio')?.pause();
          const btn = other.querySelector('[data-role="play"]');
          if (btn) btn.innerHTML = icon('play', 16);
        }
      });
      audio.play().catch((error) => toast(`Не удалось воспроизвести: ${error}`));
    } else {
      audio.pause();
    }
  });
  audio.addEventListener('play', () => { playBtn.innerHTML = icon('pause', 16); });
  audio.addEventListener('pause', () => { playBtn.innerHTML = icon('play', 16); });
  audio.addEventListener('ended', () => { playBtn.innerHTML = icon('play', 16); audio.currentTime = 0; update(); });
  audio.addEventListener('timeupdate', () => { if (!seeking) update(); });
  audio.addEventListener('loadedmetadata', update);
  window.addEventListener('resize', () => { if (peaks) drawWave(canvas, peaks, audio.duration > 0 ? audio.currentTime / audio.duration : 0); });
}

function renderSummaryTab(body, detail) {
  const summary = detail.summary;
  const busy = state.summaryBusyId === detail.id || detail.status === 'summarizing';

  let summaryHtml;
  if (busy || detail.status === 'transcribing') {
    // Этапы обработки: расшифровка → сводка по фрагментам → объединение частей.
    const tp = state.transcribeProgress?.meetingId === detail.id ? state.transcribeProgress : null;
    const transcribing = detail.status === 'transcribing';
    const merging = !transcribing && state.summaryMerge;
    const fragmenting = !transcribing && !merging;
    const p = state.summaryProgress;
    const t = state.summaryTotal;
    let stageLabel;
    let barWidth = null;
    if (transcribing) {
      stageLabel = tp?.total ? `Расшифровка пакета ${tp.done}/${tp.total}…` : 'Расшифровка аудио…';
      if (tp?.total) barWidth = (tp.done / tp.total) * 100;
    } else if (merging) {
      stageLabel = 'Объединение частей сводки…';
      barWidth = 100;
    } else if (fragmenting && t) {
      stageLabel = `Сводка: фрагмент ${(p ?? 0) + 1}/${t}…`;
      barWidth = ((p ?? 0) / t) * 100;
    } else {
      stageLabel = 'ИИ готовит сводку…';
    }
    summaryHtml = `
      <section class="mm-card">
        <div class="mm-card-heading"><h2>Сводка</h2><span class="mm-card-source">ИИ обрабатывает встречу</span></div>
        <ol class="mm-summary-stages">
          <li class="${transcribing ? 'active' : 'done'}">Расшифровка аудио${transcribing && tp?.total ? `<span data-role="stage-transcribe-count"> — пакет ${tp.done}/${tp.total}</span>` : ''}</li>
          <li class="${fragmenting ? 'active' : merging ? 'done' : ''}">Сводка по фрагментам${fragmenting && t ? ` — ${(p ?? 0) + 1}/${t}` : ''}</li>
          <li class="${merging ? 'active' : ''}">Объединение частей</li>
        </ol>
        <div class="mm-progress ${barWidth == null ? 'indeterminate' : ''}">
          <div class="mm-progress-track"><div class="mm-progress-fill" data-role="stage-fill" ${barWidth != null ? `style="width:${barWidth}%"` : ''}></div></div>
          <span class="mm-progress-label" data-role="stage-label">${esc(stageLabel)}</span>
        </div>
        ${busy ? `<div class="mm-summary-actions"><button class="mm-btn" id="mm-cancel-summary">${icon('close', 15)} Отменить</button></div>` : ''}
      </section>`;
  } else if (summary) {
    const sections = Array.isArray(summary.sections) ? summary.sections : [];
    summaryHtml = `
      <section class="mm-card">
        <div class="mm-card-heading"><h2>Сводка</h2><span class="mm-card-source">сгенерировано по расшифровке · ${esc(formatDate(detail.startedAtMs))}</span></div>
        ${sections.map((s) => `
          <div class="mm-summary-section"><h3>${esc(s.h || '')}</h3>
            <ul>${(s.items || []).map((item) => `<li>${esc(item)}</li>`).join('')}</ul>
          </div>`).join('') || '<div class="mm-transcript-empty">Сводка пуста</div>'}
        <div class="mm-summary-actions"><button class="mm-btn" id="mm-generate-summary">${icon('refresh', 16)} Пересоздать сводку</button></div>
      </section>`;
  } else if (detail.summaryRaw) {
    summaryHtml = `
      <section class="mm-card">
        <div class="mm-card-heading"><h2>Сводка</h2><span class="mm-card-source">модель вернула неструктурированный текст</span></div>
        <div class="mm-raw-summary">${esc(detail.summaryRaw)}</div>
        <div class="mm-summary-actions"><button class="mm-btn" id="mm-generate-summary">${icon('refresh', 16)} Пересоздать</button></div>
      </section>`;
  } else if (detail.status === 'transcribing') {
    summaryHtml = `
      <section class="mm-card">
        <div class="mm-empty-summary">
          <div class="mm-empty-summary-icon">${icon('sparkles', 21)}</div>
          <h3>Сводка появится после расшифровки</h3>
          <p>Идёт расшифровка аудио — кнопка «Подготовить сводку» появится, когда расшифровка будет готова.</p>
        </div>
      </section>`;
  } else if (detail.status === 'failed' && detail.lastError) {
    summaryHtml = `
      <section class="mm-card">
        <div class="mm-card-heading"><h2>Сводка</h2></div>
        <div class="mm-error-note">${icon('warning', 16)} ${esc(detail.lastError)}</div>
        <div class="mm-summary-actions"><button class="mm-btn" id="mm-generate-summary">${icon('sparkles', 16)} Подготовить сводку</button></div>
      </section>`;
  } else if (!detail.transcript.length) {
    summaryHtml = `
      <section class="mm-card">
        <div class="mm-empty-summary">
          <div class="mm-empty-summary-icon">${icon('sparkles', 21)}</div>
          <h3>Сводка недоступна</h3>
          <p>Расшифровка пуста. Запиши встречу или проверь провайдера расшифровки в настройках.</p>
        </div>
      </section>`;
  } else {
    summaryHtml = `
      <section class="mm-card">
        <div class="mm-empty-summary">
          <div class="mm-empty-summary-icon">${icon('sparkles', 21)}</div>
          <h3>Сводка ещё не создана</h3>
          <button class="mm-btn mm-btn-primary" id="mm-generate-summary">${icon('sparkles', 16)} Подготовить сводку</button>
        </div>
      </section>`;
  }

  // «Следующие шаги» — всегда: шаги сводки (AI) + личные шаги (user, переживают regenerate).
  const steps = Array.isArray(detail.steps) ? detail.steps : [];
  const stepsHtml = `
    <section class="mm-card mm-steps-card">
      <div class="mm-card-heading"><h2>Следующие шаги</h2>${steps.length ? `<span class="mm-card-source">${steps.length} шт.</span>` : ''}</div>
      <div class="mm-next-steps">
        ${steps.length ? steps.map((s) => `
          <div class="mm-step ${s.done ? 'done' : ''}" data-step-row="${esc(s.id)}">
            <input type="checkbox" ${s.done ? 'checked' : ''} data-step-id="${esc(s.id)}" aria-label="Отметить шаг">
            <span class="mm-step-owner ${s.owner === 'Я' ? '' : 'other'}">${esc(s.owner || '—')}</span>
            <span class="mm-step-text">${esc(s.task || '')}</span>
            ${s.source === 'user' ? '' : '<span class="mm-step-ai">ИИ</span>'}
            <button class="mm-step-remove" data-step-rm="${esc(s.id)}" data-step-source="${esc(s.source || 'user')}" title="Удалить шаг">${icon('close', 13)}</button>
          </div>`).join('') : '<div class="mm-steps-empty">Шагов ещё нет — добавь свою заметку или задачу ниже.</div>'}
      </div>
      <form class="mm-step-form" id="mm-step-form">
        <span class="mm-step-owner">Я</span>
        <input type="text" id="mm-step-input" placeholder="Добавить свою заметку или задачу…" maxlength="500" autocomplete="off" />
        <button type="submit" class="mm-btn mm-btn-primary">${icon('plus', 16)} Добавить</button>
      </form>
      <div class="mm-step-hint">Личные записи попадут в общий список следующих шагов.</div>
    </section>`;

  body.innerHTML = summaryHtml + stepsHtml;

  const generateBtn = $('#mm-generate-summary');
  if (generateBtn) {
    generateBtn.addEventListener('click', async () => {
      try {
        await invoke('micromeet_regenerate_summary', { id: detail.id });
        toast('ИИ готовит сводку…');
      } catch (error) { toast(String(error)); }
    });
  }

  const cancelBtn = $('#mm-cancel-summary');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', async () => {
      try {
        await invoke('micromeet_cancel_summary', { id: detail.id });
        toast('Сводка отменена — текущий запрос к модели доработает и цикл остановится');
      } catch (error) { toast(String(error)); }
    });
  }

  $$('#mm-tab-body [data-step-id]').forEach((checkbox) => {
    checkbox.addEventListener('change', async () => {
      const stepId = checkbox.dataset.stepId;
      try {
        await invoke('micromeet_set_step_done', { id: detail.id, stepId, done: checkbox.checked });
        const row = checkbox.closest('.mm-step');
        if (row) row.classList.toggle('done', checkbox.checked);
        const step = detail.steps.find((s) => s.id === stepId);
        if (step) step.done = checkbox.checked;
      } catch (error) { toast(String(error)); }
    });
  });

  $$('#mm-tab-body [data-step-rm]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const stepId = btn.dataset.stepRm;
      try {
        if (btn.dataset.stepSource === 'ai') {
          // Шаг из сводки: удаляем по позиции в summary_json.steps.
          const index = Number(stepId.replace('ai-', ''));
          if (!Number.isInteger(index)) return;
          await invoke('micromeet_delete_ai_step', { id: detail.id, index });
        } else {
          await invoke('micromeet_delete_step', { id: detail.id, stepId });
        }
        detail.steps = detail.steps.filter((s) => s.id !== stepId);
        renderTabBody();
      } catch (error) { toast(String(error)); }
    });
  });

  const form = $('#mm-step-form');
  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = $('#mm-step-input');
      const task = input?.value.trim();
      if (!task) return;
      try {
        const step = await invoke('micromeet_add_personal_step', { id: detail.id, task });
        detail.steps.push(step);
        renderTabBody();
        toast('Шаг добавлен');
      } catch (error) { toast(String(error)); }
    });
  }
}

// ===== Фильтры по тегам и участникам =====
function refreshFilterButtons() {
  const tagBtn = $('#mm-tag-filter');
  const personBtn = $('#mm-person-filter');
  if (!tagBtn || !personBtn) return;
  tagBtn.classList.toggle('set', !!state.tagFilter);
  tagBtn.innerHTML = `${icon('tag', 14)} <span>Тег:</span><span class="filter-value">${esc(state.tagFilter || 'все')}</span>${state.tagFilter ? ` <span class="clear-filter">${icon('close', 12)}</span>` : ''}`;
  personBtn.classList.toggle('set', !!state.personFilter);
  personBtn.innerHTML = `${icon('users', 14)} <span>Участник:</span><span class="filter-value">${esc(state.personFilter || 'все')}</span>${state.personFilter ? ` <span class="clear-filter">${icon('close', 12)}</span>` : ''}`;
}

function openFilterPop(anchor, type) {
  closeAllPopovers();
  const pop = document.createElement('div');
  pop.className = 'mm-filter-pop';
  const items = (type === 'tags' ? state.registries.tags : state.registries.people)
    .slice()
    .sort((a, b) => b.count - a.count);
  pop.innerHTML = items.map((item) =>
    `<button class="pop-item" data-value="${esc(item.value)}">${type === 'people' ? icon('users', 14) : icon('tag', 14)} ${esc(item.value)}<span class="cnt">${item.count}</span></button>`
  ).join('') || '<div class="pop-empty">Пока ничего не добавлено</div>';
  document.body.append(pop);
  const rect = anchor.getBoundingClientRect();
  pop.style.left = `${Math.min(rect.left, window.innerWidth - 220)}px`;
  pop.style.top = `${rect.bottom + 6}px`;
  $$('.pop-item', pop).forEach((btn) => {
    btn.addEventListener('click', () => {
      const value = btn.dataset.value;
      if (type === 'tags') state.tagFilter = value; else state.personFilter = value;
      closeAllPopovers();
      refreshFilterButtons();
      renderList();
    });
  });
  pop.addEventListener('click', (event) => event.stopPropagation());
}

// ===== Страница =====
function renderMicroMeetPage() {
  return `
    <div class="mm-page">
      <div class="mm-content-wrap">
        <div class="mm-workspace">
          <aside class="mm-list-col" aria-label="Список встреч">
            <div class="mm-list-head"><h2>Мои встречи</h2><span class="mm-count-pill" id="mm-count-pill">0</span></div>
            <div class="mm-record-controls">
              <button class="mm-record-btn" id="mm-record-btn"><span class="mm-record-dot"></span><span id="mm-record-label">Записать встречу</span></button>
              <button class="mm-model-toggle" id="mm-model-toggle" type="button" aria-label="Выбрать модели сводки и расшифровки" aria-expanded="false" aria-controls="mm-model-pop" title="Модели сводки и расшифровки">${icon('chevron-down', 20)}</button>
              <div class="mm-model-pop" id="mm-model-pop" hidden></div>
            </div>
            <div class="mm-search-wrap">
              <span class="mm-search-icon">${icon('search', 17)}</span>
              <input class="mm-search" id="mm-search" type="search" placeholder="Поиск по встречам" value="${esc(state.query)}" autocomplete="off" aria-label="Поиск по встречам и расшифровкам" title="Поиск по встречам и расшифровкам" />
            </div>
            <div class="mm-filter-block">
              <div class="mm-filter-row">
                <button class="mm-filter-btn" id="mm-tag-filter"></button>
                <button class="mm-filter-btn" id="mm-person-filter"></button>
              </div>
            </div>
            <div class="mm-meeting-list" id="mm-meeting-list" aria-live="polite"><div class="mm-list-empty">Загрузка…</div></div>
          </aside>
          <section class="mm-view-col" id="mm-view-col" aria-label="Содержимое встречи"><div class="mm-empty-state"><div><strong>Загрузка…</strong></div></div></section>
        </div>
      </div>
    </div>`;
}

function wireMicroMeetPage() {
  const recordBtn = $('#mm-record-btn');
  if (recordBtn) recordBtn.addEventListener('click', () => void startRecording());

  const search = $('#mm-search');
  if (search) {
    search.addEventListener('input', () => {
      state.query = search.value;
      const q = state.query.trim();
      const request = ++state.searchRequest;
      clearTimeout(state.searchTimer);
      state.searchResults = null;
      state.searchFailed = false;
      renderList();
      if (q.length < 2) return;
      state.searchTimer = setTimeout(async () => {
        try {
          const results = await invoke('micromeet_search', { query: q });
          if (request !== state.searchRequest) return;
          state.searchResults = new Set(results.map(m => m.id));
        } catch {
          if (request !== state.searchRequest) return;
          state.searchFailed = true;
        }
        renderList();
      }, 300);
    });
  }

  const modelToggle = $('#mm-model-toggle');
  if (modelToggle) modelToggle.addEventListener('click', (event) => {
    event.stopPropagation();
    void openModelPopover();
  });

  const tagBtn = $('#mm-tag-filter');
  const personBtn = $('#mm-person-filter');
  if (tagBtn) {
    tagBtn.addEventListener('click', (event) => {
      if (state.tagFilter) { state.tagFilter = null; refreshFilterButtons(); renderList(); event.stopPropagation(); return; }
      event.stopPropagation();
      openFilterPop(tagBtn, 'tags');
    });
  }
  if (personBtn) {
    personBtn.addEventListener('click', (event) => {
      if (state.personFilter) { state.personFilter = null; refreshFilterButtons(); renderList(); event.stopPropagation(); return; }
      event.stopPropagation();
      openFilterPop(personBtn, 'people');
    });
  }

  refreshFilterButtons();
  setRecordButtonState();
  void (async () => {
    await refreshMeetings();
    if (!$('#mm-meeting-list')) return; // страница уже переключилась
    if (!state.selectedId && state.meetings.length) state.selectedId = state.meetings[0].id;
    renderList();
    await renderMeetingView();
  })();
}

// ===== Секция настроек microMeet (страница «Настройки» хаба) =====
// Разметку и привязку секции целиком делает main.js (renderMicroMeetSettings/
// wireMicroMeetSettings) — здесь ничего привязывать не нужно.

// ===== Инициализация модуля =====
async function initMicroMeet() {
  if (state.initialized) return;
  state.initialized = true;
  if (!isDesktop) return;
  try {
    const status = await invoke('micromeet_recording_status');
    if (status?.recording) {
      state.recording = { meetingId: status.meetingId, startedAtMs: status.startedAtMs, paused: !!status.paused };
      setRecordButtonState();
    }
  } catch { /* микросервис мог быть недоступен — не критично */ }
  try {
    await listenPrivateEvent('micromeet-event', (event) => void onMeetEvent(event.payload));
  } catch (error) {
    console.warn('[microMeet] не удалось подписаться на события:', error);
  }
}

// ===== Баннер подключения ИИ (только в отдельном окне) =====
// Как в microChat: пока провайдер с ключом не выбран, окно подсказывает открыть настройки.
async function refreshConnectBanner() {
  const root = $('#mm-window-root');
  if (!root || !isDesktop) return;
  let connected = null;
  try {
    const config = await invoke('micromeet_get_config');
    connected = Boolean(config?.hasProvider && (config?.hasConnection ?? config?.hasApiKey));
  }
  catch { return; }
  const existing = $('#mm-connect-banner');
  if (connected === false && !existing) {
    const banner = document.createElement('div');
    banner.className = 'mm-connect-banner';
    banner.id = 'mm-connect-banner';
    banner.innerHTML = `
      <span class="mm-connect-icon" aria-hidden="true">${icon('sparkles', 20)}</span>
      <div class="mm-connect-copy"><strong>Подключи провайдера ИИ</strong><span>Без настроенного провайдера расшифровка и сводки недоступны — аудио при этом записывается локально.</span></div>
      <div class="mm-connect-actions"><button class="mm-btn mm-btn-quiet" id="mm-connect-open">Настроить</button></div>`;
    root.prepend(banner);
    $('#mm-connect-open').addEventListener('click', async () => {
      try { await invoke('open_main_settings', { section: 'microMeet' }); }
      catch (error) { toast(String(error)); }
    });
  } else if (connected === true && existing) {
    existing.remove();
  }
}

// ===== Отдельное окно microMeet =====
const isStandaloneWindow = typeof document !== 'undefined' && !!document.getElementById('mm-window-root');

async function initMicroMeetWindow() {
  const root = $('#mm-window-root');
  root.innerHTML = renderMicroMeetPage();
  wireMicroMeetPage();
  await initMicroMeet();
  void refreshConnectBanner();
  window.addEventListener('focus', () => void refreshConnectBanner());

  // Перетаскивание окна — через data-tauri-drag-region в micromeet.html
  // (ручной startDragging в этом приложении не работает).

  const settingsBtn = $('#mm-open-settings');
  if (settingsBtn) {
    settingsBtn.innerHTML = uiIcon('settings');
    settingsBtn.addEventListener('click', async () => {
      if (isDesktop) {
        try { await invoke('open_main_settings', { section: 'microMeet' }); }
        catch (error) { toast(String(error)); }
      } else toast('Настройки microMeet — в главном окне microThings');
    });
  }
  const closeBtn = $('#mm-close');
  if (closeBtn) {
    closeBtn.innerHTML = uiIcon('close');
    closeBtn.addEventListener('click', async () => {
      if (isDesktop) {
        try { await window.microThings.close(); }
        catch (error) { toast(String(error)); }
      } else window.close();
    });
  }
  if (isDesktop) {
    try {
      await listen('ai-providers-updated', () => void refreshConnectBanner());
      await listen('utility-hub-theme-changed', (event) => {
        const mode = event.payload?.themeMode;
        if (['system', 'light', 'dark'].includes(mode) && window.__MICROTHINGS_SET_THEME_MODE__) {
          window.__MICROTHINGS_SET_THEME_MODE__(mode);
        }
      });
    } catch (error) {
      console.warn('[microMeet] не удалось подписаться на смену темы:', error);
    }
  }
}

if (isStandaloneWindow) void initMicroMeetWindow();

export { initMicroMeet };
