import { icon } from './ui-icons.js';
import { normalizeDimPercent as dimPercent } from './settings-validation.js';
import { listenPrivateEvent } from './private-events.js';
import { isDesktop, invoke, listen, emit } from './desktop.js';
import { initMicroMeet } from './micromeet.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const defaultCommands = [
  { id: 'simple', name: 'Объясни просто и кратко', prompt: 'Объясни простыми словами. Кратко, по существу, без лишней воды. Если нужно, приведи один понятный пример.', scope: 'context', preset: true, customized: false },
  { id: 'longer', name: 'Сделай текст длиннее', prompt: 'Расширь текст, сохранив исходный смысл. Добавь недостающие пояснения и логичные переходы.', scope: 'both', preset: true, customized: false },
  { id: 'proofread', name: 'Исправь ошибки', prompt: 'Найди и исправь орфографические, пунктуационные и грамматические ошибки. Сохрани исходный стиль.', scope: 'context', preset: true, customized: false },
  { id: 'rewrite', name: 'Переформулируй текст', prompt: 'Переформулируй текст яснее и естественнее, не меняя его смысла.', scope: 'context', preset: true, customized: false },
  { id: 'summary', name: 'Выдели главное', prompt: 'Сделай краткое резюме и перечисли только ключевые мысли.', scope: 'context', preset: true, customized: false },
  { id: 'translate', name: 'Переведи на английский', prompt: 'Переведи текст на естественный английский, сохраняя терминологию и исходный смысл.', scope: 'context', preset: true, customized: false },
];
const defaults = {
  themeMode: 'system',
  darkTheme: false,
  autostart: false,
  showTray: true,
  closeOnRepeatShortcut: true,
  logLevel: 'normal',
  apps: { aiQuickChat: true, microRecord: false, microMeet: true, microSnap: false },
  shortcuts: { quickChat: 'ctrl+space', microRecord: 'ctrl+shift+f12', microSnap: 'ctrl+alt+1', microMeet: 'ctrl+alt+m', microDictate: 'alt+q' },
  quickChat: { hotkey: 'ctrl+space', openAtCursor: true, freshConversation: true, captureSelection: true, acceptFiles: true, theme: 'system', width: 720, height: 560, enterToSend: true, defaultModel: '', systemPrompt: '', reasoningModes: {} },
  microRecord: { systemAudio: true, microphoneAudio: false, dimScreen: true, dimPercent: 72, recordingsDir: '', systemAudioDevice: '', microphoneDevice: '' },
  microSnap: {},
  microMeet: { providerId: '', chunkSeconds: 8, language: 'auto', transcriptionMode: 'server', summaryModel: 'GLM-5.3-Flash', systemPrompt: '', transcriptionModel: '', keepRecordings: true, storageDir: '', microphoneDevice: '', systemDevice: '' },
  microDictate: { pushToTalk: false, polishText: false, microphoneDevice: '' },
  commands: defaultCommands,
  deletedPresetCommands: [],
  providers: [],
};
let settings = structuredClone(defaults);
let page = 'overview';
let settingsSection = 'general';
let chatSettingsSection = 'behavior';
let microRecordSettingsSection = 'behavior';
let microSnapSettingsSection = 'behavior';
let microMeetSettingsSection = 'connection';
let commandEditId = null;
let recordingShortcut = null;
let pendingSettingsScrollSnapshot = null;

function mergeSettings(incoming = {}) {
  const merged = { ...structuredClone(defaults), ...incoming };
  const requestedThemeMode = incoming.themeMode;
  // Preserve existing users' explicit light/dark choice; new installs follow the OS.
  merged.themeMode = ['system', 'light', 'dark'].includes(requestedThemeMode)
    ? requestedThemeMode
    : (typeof incoming.darkTheme === 'boolean' ? (incoming.darkTheme ? 'dark' : 'light') : 'system');
  const systemPrefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
  merged.darkTheme = merged.themeMode === 'dark' || (merged.themeMode === 'system' && systemPrefersDark);
  merged.apps = { ...defaults.apps, ...(incoming.apps || {}) };
  // Keep existing installations compatible with the former screenCapture module key.
  if (!Object.hasOwn(incoming.apps || {}, 'microRecord') && typeof incoming.apps?.screenCapture === 'boolean') {
    merged.apps.microRecord = incoming.apps.screenCapture;
  }
  delete merged.apps.screenCapture;
  merged.microRecord = { ...defaults.microRecord, ...(incoming.microRecord || {}) };
  merged.microRecord.dimPercent = dimPercent(incoming.microRecord?.dimPercent, incoming.microRecord?.dimScreen === false ? 0 : 72);
  merged.microRecord.dimScreen = merged.microRecord.dimPercent > 0;
  merged.microSnap = { ...(incoming.microSnap || {}) };
  merged.microMeet = { ...defaults.microMeet, ...(incoming.microMeet || {}) };
  // Отбрасываем легаси-ключи (microMeet.baseUrl и др.) — строгая валидация бэкенда
  // иначе отклонит сохранение целиком. Живые ключи берём по белому списку.
  const microMeetKeys = [ 'providerId', 'chunkSeconds', 'language', 'transcriptionMode', 'summaryModel', 'systemPrompt', 'transcriptionModel', 'keepRecordings', 'storageDir', 'microphoneDevice', 'systemDevice'];
  merged.microMeet = Object.fromEntries(microMeetKeys.filter(key => key in merged.microMeet).map(key => [key, merged.microMeet[key]]));
  merged.microDictate = { ...defaults.microDictate, ...(incoming.microDictate || {}) };
  const microDictateKeys = ['pushToTalk', 'polishText', 'microphoneDevice', 'transcriptionModel'];
  merged.microDictate = Object.fromEntries(microDictateKeys.filter(key => key in merged.microDictate).map(key => [key, merged.microDictate[key]]));
  merged.shortcuts = { ...defaults.shortcuts, ...(incoming.shortcuts || {}) };
  merged.shortcuts.microDictate = incoming.shortcuts?.microDictate || defaults.shortcuts.microDictate;
  merged.quickChat = { ...defaults.quickChat, ...(incoming.quickChat || {}) };
  merged.quickChat.width = Math.max(620, Math.min(900, Number(merged.quickChat.width) || defaults.quickChat.width));
  const storedChatHeight = Number(incoming.quickChat?.height);
  // Migrate the former default height so the pinned context panel fits above the composer.
  merged.quickChat.height = storedChatHeight === 470 || !storedChatHeight
    ? defaults.quickChat.height
    : Math.max(380, Math.min(900, storedChatHeight));
  merged.shortcuts.quickChat = incoming.shortcuts?.quickChat || incoming.quickChat?.hotkey || defaults.shortcuts.quickChat;
  const storedMicroRecordShortcut = String(incoming.shortcuts?.microRecord || incoming.shortcuts?.screenCapture || defaults.shortcuts.microRecord).toLowerCase().replace(/\s+/g, '');
  // Win + Shift + R is reserved by Windows Game Bar recording; never use it for microRecord.
  const isWindowsRecordingShortcut = ['win+shift+r', 'windows+shift+r', 'meta+shift+r', 'super+shift+r'].includes(storedMicroRecordShortcut);
  merged.shortcuts.microRecord = isWindowsRecordingShortcut ? defaults.shortcuts.microRecord : storedMicroRecordShortcut;
  delete merged.shortcuts.screenCapture;
  merged.quickChat.hotkey = merged.shortcuts.quickChat;
  merged.deletedPresetCommands = Array.isArray(incoming.deletedPresetCommands) ? incoming.deletedPresetCommands : [];
  merged.providers = Array.isArray(incoming.providers) ? incoming.providers.map(provider => ({ ...provider, models: Array.isArray(provider.models) ? provider.models.map(model => typeof model === 'string' ? ({ id: model, enabled: true, source: 'legacy' }) : ({ ...model, enabled: model.enabled !== false })).filter(model => typeof model.id === 'string' && model.id.trim()) : [] })) : [];
  merged.commands = Array.isArray(incoming.commands) ? incoming.commands : structuredClone(defaultCommands);
  // Append defaults introduced by future versions, but preserve presets explicitly deleted by the user.
  for (const preset of defaultCommands) {
    if (!merged.deletedPresetCommands.includes(preset.id) && !merged.commands.some((c) => c.id === preset.id)) {
      merged.commands.push(structuredClone(preset));
    }
  }
  return merged;
}

async function loadSettings() {
  try {
    const saved = isDesktop ? await invoke('load_settings') : JSON.parse(localStorage.getItem('utility-hub-settings') || '{}');
    const storedShortcut = String(saved?.shortcuts?.microRecord || saved?.shortcuts?.screenCapture || '').toLowerCase().replace(/\s+/g, '');
    const migrateWindowsRecordingShortcut = ['win+shift+r', 'windows+shift+r', 'meta+shift+r', 'super+shift+r'].includes(storedShortcut);
    const migrateLegacyAppEnabled = !Object.hasOwn(saved?.apps || {}, 'microRecord') && typeof saved?.apps?.screenCapture === 'boolean';
    settings = mergeSettings(saved || {});
    if (migrateWindowsRecordingShortcut || migrateLegacyAppEnabled) {
      // Persist safe shortcut and module-key migrations once; preserve all other preferences.
      await saveSettings();
    }
  } catch (error) {
    console.warn('Не удалось загрузить настройки, используются значения по умолчанию:', error);
    settings = structuredClone(defaults);
  }
}
async function saveSettings() {
  try {
    if (isDesktop) await invoke('save_settings', { settings });
    else localStorage.setItem('utility-hub-settings', JSON.stringify(settings));
    return true;
  } catch (error) {
    console.error(error);
    toast('Не удалось сохранить настройки');
    return false;
  }
}
const THEME_CACHE_KEY = 'utility-hub-theme-cache';
function cacheThemePreference() {
  try {
    localStorage.setItem(THEME_CACHE_KEY, JSON.stringify({
      themeMode: settings.themeMode || 'system',
      darkTheme: Boolean(settings.darkTheme),
      quickChatTheme: settings.quickChat.theme || 'system',
    }));
  } catch (error) {
    console.warn('Не удалось сохранить кэш темы для мини-приложений:', error);
  }
}
function applyHubTheme() {
  const mode = ['system', 'light', 'dark'].includes(settings.themeMode) ? settings.themeMode : 'system';
  const systemPrefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
  settings.darkTheme = mode === 'dark' || (mode === 'system' && systemPrefersDark);
  const theme = settings.darkTheme ? 'dark' : 'light';
  document.documentElement.dataset.app = 'microthings';
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  window.__MICROTHINGS_SET_THEME_MODE__?.(mode);
  window.__MICROTHINGS_SET_CHAT_THEME__?.(settings.quickChat.theme || 'system');
  cacheThemePreference();
  const themeColor = $('meta[name="theme-color"]');
  if (themeColor) themeColor.content = settings.darkTheme ? '#1E1E2E' : '#EFF1F5';
  const favicon = $('link[rel="icon"]');
  if (favicon) favicon.href = settings.darkTheme
    ? './brand/microthings_mosaic_m_mocha.svg'
    : './brand/microthings_mosaic_m_latte.svg';
}

async function broadcastTheme() {
  cacheThemePreference();
  if (!isDesktop) return;
  try {
    await emit('utility-hub-theme-changed', {
      themeMode: settings.themeMode || 'system',
      darkTheme: Boolean(settings.darkTheme),
      quickChatTheme: settings.quickChat.theme || 'system',
    });
  } catch (error) {
    console.warn('Не удалось синхронизировать тему с мини-приложениями:', error);
  }
}
function toast(message) {
  const root = $('#toast-root');
  const node = document.createElement('div'); node.className = 'toast'; node.textContent = message; root.append(node);
  setTimeout(() => {
    node.classList.add('is-leaving');
    node.addEventListener('animationend', () => node.remove(), { once: true });
  }, 2600);
}
function esc(value = '') { return String(value).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }
function dimSlider(key, value) { return `<div class="dim-control"><input type="range" min="0" max="100" step="1" data-setting="${key}" aria-label="Сила затемнения" value="${value}"><output>${value}%</output></div>`; }
function switchButton(key, value, label) { return `<button class="switch ${value ? 'on' : ''}" role="switch" aria-checked="${!!value}" aria-label="${esc(label)}" data-setting="${key}"></button>`; }
function appIcon(app) {
  const assets = {
    chat: 'micro_chat_chat_spark',
    capture: 'micro_capture_cam_recorder_play',
    frameSnap: 'micro_screenshot_frame_snap_classic',
    microMeet: 'micro_meet_dialog',
  };
  const className = app === 'chat' ? 'chat' : app === 'capture' ? 'capture' : app === 'microMeet' ? 'meet' : 'frame-snap';
  const name = assets[app] || assets.capture;
  return `<span class="app-icon app-icon-${className}" aria-hidden="true"><img class="brand-logo brand-logo-latte" src="./brand/${name}_latte.svg" alt=""/><img class="brand-logo brand-logo-mocha" src="./brand/${name}_mocha.svg" alt=""/></span>`;
}
function settingsBrandIcon(app) {
  const assets = {
    chat: 'micro_chat_chat_spark',
    capture: 'micro_capture_cam_recorder_play',
    frameSnap: 'micro_screenshot_frame_snap_classic',
    microMeet: 'micro_meet_dialog',
  };
  const name = assets[app] || assets.capture;
  return `<span class="settings-app-brand-icon" aria-hidden="true"><img class="brand-logo brand-logo-latte" src="./brand/${name}_latte.svg" alt=""/><img class="brand-logo brand-logo-mocha" src="./brand/${name}_mocha.svg" alt=""/></span>`;
}
function formatShortcutDisplay(value) {
  const labels = { ctrl: 'Ctrl', control: 'Ctrl', alt: 'Alt', shift: 'Shift', super: 'Win', win: 'Win', meta: 'Win', space: 'Space', enter: 'Enter', escape: 'Esc', tab: 'Tab', backspace: 'Backspace', delete: 'Delete', insert: 'Insert', home: 'Home', end: 'End', pageup: 'Page Up', pagedown: 'Page Down', up: '↑', down: '↓', left: '←', right: '→' };
  return String(value || '').split('+').map(part => {
    const token = part.trim();
    const lower = token.toLowerCase();
    return labels[lower] || (/^f\d+$/i.test(token) ? token.toUpperCase() : (token.length === 1 ? token.toUpperCase() : token));
  }).join(' + ');
}
function keycaps(text) { return `<div class="key-group">${formatShortcutDisplay(text).split('+').map((part, i) => `${i ? '<span class="key-plus">+</span>' : ''}<span class="keycap">${esc(part.trim())}</span>`).join('')}</div>`; }
function renderOverview() {
  return `<div class="page-heading"><div><h1>Мини-приложения</h1></div></div>
    <section class="apps-grid" aria-label="Мини-приложения">
      ${renderAppRow('chat')}
      ${renderAppRow('capture')}
      ${renderAppRow('microMeet')}
      ${renderAppRow('frameSnap')}
    </section>
    <div class="hub-lower-grid">
      <section class="panel hub-shortcuts-panel">
        <div class="panel-head"><h2>Горячие клавиши</h2><button class="text-link" data-page="shortcuts">Изменить</button></div>
        <div class="hub-shortcut-list">
          <div class="hub-shortcut-row"><span>Открыть microChat</span>${keycaps(settings.shortcuts.quickChat)}</div>
          <div class="hub-shortcut-row"><span>Начать запись microRecord</span>${keycaps(settings.shortcuts.microRecord)}</div>
          <div class="hub-shortcut-row"><span>Открыть microMeet</span>${keycaps(settings.shortcuts.microMeet)}</div>
          <div class="hub-shortcut-row"><span>Диктовка: голос в буфер обмена</span>${keycaps(settings.shortcuts.microDictate)}</div>
          <div class="hub-shortcut-row"><span>Открыть microSnap</span>${keycaps(settings.shortcuts.microSnap)}</div>
        </div>
      </section>
      <section class="panel hub-settings-panel">
        <div class="panel-head"><h2>Настройки хаба</h2><button class="text-link" data-page="settings">Все</button></div>
        <div class="mini-settings">
          <div class="mini-setting-row"><span class="setting-symbol">${icon('power',19)}</span><span class="mini-setting-label">Автозапуск</span>${switchButton('autostart',settings.autostart,'Автозапуск')}</div>
          <div class="mini-setting-row"><span class="setting-symbol">${icon('tray',19)}</span><span class="mini-setting-label">Свернуть в трей</span>${switchButton('showTray',settings.showTray,'Свернуть в трей')}</div>
        </div>
      </section>
    </div>`;
}
function renderAppRow(which) {
  const isChat = which === 'chat';
  const isFrameSnap = which === 'frameSnap';
  const isMicroMeet = which === 'microMeet';
  const key = isChat ? 'aiQuickChat' : isMicroMeet ? 'microMeet' : isFrameSnap ? 'microSnap' : 'microRecord';
  const enabled = settings.apps[key];
  const title = isChat ? 'microChat' : isMicroMeet ? 'microMeet' : isFrameSnap ? 'microSnap' : 'microRecord';
  const shortDescription = isChat ? 'Быстрый чат с ассистентом' : isMicroMeet ? 'Заметки со встреч и диктовка' : isFrameSnap ? 'Захват скриншотов' : 'Запись и редактирование видео';
  const cardClass = isChat ? 'chat' : isMicroMeet ? 'meet' : isFrameSnap ? 'frame-snap' : 'record';
  const bottomContent = isFrameSnap
    ? `<span class="app-shortcut-label">Горячая клавиша</span>${keycaps(settings.shortcuts.microSnap)}`
    : isMicroMeet
      ? `<span class="app-card-bottom-keys"><span class="app-shortcut-label">Горячая клавиша</span>${keycaps(settings.shortcuts.microMeet)}<span class="app-shortcut-label">Диктовка</span>${keycaps(settings.shortcuts.microDictate)}</span>`
      : `<span class="app-shortcut-label">Горячая клавиша</span>${keycaps(isChat ? settings.shortcuts.quickChat : settings.shortcuts.microRecord)}`;
  return `<article class="app-card ${cardClass} ${enabled ? '' : 'is-disabled'}" data-app-card="${which}">
      <button type="button" class="app-card-main app-launch-target" data-app-launch="${which}" aria-label="${isMicroMeet ? `Открыть ${title}` : `Открыть настройки ${title}`}">
        <span class="app-card-top">
          <span class="app-brand">${appIcon(which)}<span class="app-brand-copy"><strong>${title}</strong><small>${shortDescription}</small></span></span>
        </span>
        <span class="app-card-bottom">${bottomContent}</span>
      </button>
      <div class="app-card-switch">${switchButton(`apps.${key}`,enabled,`Включить ${title}`)}</div>
    </article>`;
}
function renderShortcutControl(target, value) {
  if (recordingShortcut === target) {
    return `<div class="shortcut-capture" role="status" aria-live="polite"><span>Ожидание нового сочетания…</span></div>`;
  }
  return keycaps(value);
}
function renderShortcutAction(target) {
  if (recordingShortcut === target) return `<button class="small-button" data-action="cancel-shortcut-recording">Отмена</button>`;
  const action = target === 'quickChat' ? 'record-quick-chat-shortcut' : target === 'microRecord' ? 'record-micro-record-shortcut' : target === 'microSnap' ? 'record-micro-snap-shortcut' : target === 'microMeet' ? 'record-micro-meet-shortcut' : 'record-micro-dictate-shortcut';
  return `<button class="secondary-btn shortcut-change" data-action="${action}">Изменить</button>`;
}
function renderShortcuts() {
  const spaceHint = navigator.userAgent.includes('Windows') && settings.shortcuts.quickChat === 'ctrl+space';
  return `<div class="page-heading"><div><h1>Горячие клавиши</h1><p>${spaceHint ? 'Если Ctrl + Space открывает предпросмотр файла, измени сочетание для microChat или отключи его в программе предпросмотра.' : 'Сочетания для быстрого вызова мини-приложений.'}</p></div></div>
    <section class="panel"><div class="panel-head"><h2>Назначенные сочетания</h2></div><table class="shortcut-table"><colgroup><col class="shortcut-col-name"><col class="shortcut-col-key"><col class="shortcut-col-action"></colgroup><thead><tr><th>Мини-приложение</th><th>Сочетание</th><th>Управление</th></tr></thead><tbody>
      <tr><td>Открыть microChat</td><td class="shortcut-key-cell">${renderShortcutControl('quickChat', settings.shortcuts.quickChat)}</td><td class="shortcut-action-cell">${renderShortcutAction('quickChat')}</td></tr>
      <tr><td>Начать запись microRecord</td><td class="shortcut-key-cell">${renderShortcutControl('microRecord', settings.shortcuts.microRecord)}</td><td class="shortcut-action-cell">${renderShortcutAction('microRecord')}</td></tr>
      <tr><td>Открыть microMeet</td><td class="shortcut-key-cell">${renderShortcutControl('microMeet', settings.shortcuts.microMeet)}</td><td class="shortcut-action-cell">${renderShortcutAction('microMeet')}</td></tr>
      <tr><td>Диктовка: голос в буфер обмена</td><td class="shortcut-key-cell">${renderShortcutControl('microDictate', settings.shortcuts.microDictate)}</td><td class="shortcut-action-cell">${renderShortcutAction('microDictate')}</td></tr>
      <tr><td>Открыть microSnap</td><td class="shortcut-key-cell">${renderShortcutControl('microSnap', settings.shortcuts.microSnap)}</td><td class="shortcut-action-cell">${renderShortcutAction('microSnap')}</td></tr>
    </tbody></table></section>
    <div class="info-box shortcut-help"><span class="shortcut-help-icon">${icon('keyboard',18)}</span><div><strong>Как назначить горячую клавишу</strong><p>Нажми «Изменить» и задай сочетание из Ctrl, Alt, Shift или Win и буквы, цифры, F1–F12 либо служебной клавиши; Esc отменяет выбор.</p></div></div>`;
}
function renderSettings() {
  const items = [ ['general','settings','Общие'], ['quick','chat','microChat'], ['microRecord','capture','microRecord'], ['microMeet','microMeet','microMeet'], ['frameSnap','frameSnap','microSnap'] ];
  const settingsApp = settingsSection === 'quick' ? 'micro-chat' : settingsSection === 'microRecord' ? 'micro-capture' : settingsSection === 'microMeet' ? 'micro-meet' : settingsSection === 'frameSnap' ? 'frame-snap' : 'microthings';
  const settingsMenuIcon = (ic) => ic === 'chat' || ic === 'capture' || ic === 'frameSnap' || ic === 'microMeet' ? settingsBrandIcon(ic) : icon(ic, 18);
  resetSettingsGroups(`${settingsSection}:${settingsSection === 'quick' ? chatSettingsSection : settingsSection === 'microRecord' ? microRecordSettingsSection : settingsSection === 'microMeet' ? microMeetSettingsSection : settingsSection === 'frameSnap' ? microSnapSettingsSection : ''}`);
  return `<div class="page-heading"><div><h1>Настройки</h1></div></div>
    <div class="settings-page-layout" data-settings-app="${settingsApp}"><aside class="panel settings-menu">${items.map(([id,ic,label])=>`<button class="${settingsSection===id?'active':''}" data-settings-section="${id}">${settingsMenuIcon(ic)}${label}</button>`).join('')}</aside>
    <section class="panel settings-body">${renderSettingsSection()}</section></div>`;
}
function settingRow(label, hint, control) { return `<div class="setting-row"><div><div class="setting-label">${label}</div>${hint ? `<span class="setting-hint">${hint}</span>` : ''}</div><div class="setting-control">${control}</div></div>`; }
const onOff = (value) => (value ? 'вкл' : 'выкл');
const themeLabel = () => settings.themeMode === 'light' ? 'Светлая' : settings.themeMode === 'dark' ? 'Тёмная' : 'Системная';
// Аккордеон-группы настроек (макет mockups/settings_sections.html, вариант A+D):
// шапка группы кликабельна, справа — сводка текущих значений. Раскрытое состояние
// запоминается, пока пользователь смотрит ту же вкладку; при смене вкладки — сброс.
const settingsGroupStates = new Map();
let settingsGroupsView = '';
function resetSettingsGroups(viewKey) {
  if (settingsGroupsView !== viewKey) { settingsGroupsView = viewKey; settingsGroupStates.clear(); }
}
const settingGroupSummaries = new Map();
function settingGroup(id, { ic, title, description, summary, open = false, body }) {
  if (typeof summary === 'function') settingGroupSummaries.set(id, summary);
  const isOpen = settingsGroupStates.get(id) ?? open;
  return `<section class="setting-group${isOpen ? ' open' : ''}" data-group-id="${esc(id)}">
    <button type="button" class="setting-group-head" aria-expanded="${isOpen}">
      <span class="setting-group-chip" aria-hidden="true">${icon(ic, 17)}</span>
      <span class="setting-group-copy"><strong>${title}</strong>${description ? `<span>${description}</span>` : ''}</span>
      ${summary ? `<span class="setting-group-state">${typeof summary === 'function' ? esc(summary()) : esc(summary)}</span>` : ''}
      <span class="setting-group-chevron" aria-hidden="true">${icon('chevron', 16)}</span>
    </button>
    <div class="setting-group-body"><div class="setting-group-inner">${body}</div></div>
  </section>`;
}
function refreshSettingGroupSummaries() {
  settingGroupSummaries.forEach((compute, id) => {
    const node = document.querySelector(`.setting-group[data-group-id="${CSS.escape(id)}"] .setting-group-state`);
    if (node) node.textContent = compute();
  });
}
// Выбор источника звука: селекты устройств (microRecord / microMeet / диктовка).
// Список устройств приходит из Rust (list_audio_devices, WASAPI) и кэшируется;
// до загрузки селект показывает только вариант «по умолчанию» + текущее значение.
let audioDevicesCache = null;
function loadAudioDevices() {
  if (!isDesktop) return Promise.resolve(null);
  if (!audioDevicesCache) {
    audioDevicesCache = invoke('list_audio_devices')
      .catch(error => { console.warn('[settings] list_audio_devices failed:', error); return null; });
  }
  return audioDevicesCache;
}
function deviceOptionsHtml(current, defaultLabel = 'По умолчанию') {
  const options = [`<option value="">${esc(defaultLabel)}</option>`];
  if (current) options.push(`<option value="${esc(current)}" selected>${esc(current)}</option>`);
  return options.join('');
}
async function fillDeviceSelects(root = document) {
  const lists = await loadAudioDevices();
  if (!lists) return;
  const selects = $$('.select[data-device-list]', root);
  selects.forEach(select => {
    const isCapture = select.dataset.deviceList === 'capture';
    const names = isCapture ? (lists.capture || []) : (lists.render || []);
    const defaultName = isCapture ? lists.defaultCapture : lists.defaultRender;
    const defaultLabel = select.dataset.deviceDefaultLabel || 'По умолчанию';
    const current = select.value;
    const seen = new Set();
    const options = [`<option value="">${esc(defaultLabel)}${defaultName ? ` — ${esc(defaultName)}` : ''}</option>`];
    names.forEach(name => {
      if (seen.has(name)) return;
      seen.add(name);
      options.push(`<option value="${esc(name)}"${name === current ? ' selected' : ''}>${esc(name)}</option>`);
    });
    if (current && !seen.has(current)) options.push(`<option value="${esc(current)}" selected>${esc(current)}</option>`);
    select.innerHTML = options.join('');
    select.value = current || '';
  });
}
function renderSettingsSection() {
  settingGroupSummaries.clear();
  // Селекты устройств заполняются асинхронно, после вставки разметки.
  requestAnimationFrame(() => { void fillDeviceSelects(document.getElementById('page-content') || document); });
  if (settingsSection === 'microRecord') return renderMicroRecordSettings();
  if (settingsSection === 'microMeet') return renderMicroMeetSettings();
  if (settingsSection === 'frameSnap') return renderMicroSnapSettings();
  if (settingsSection === 'general') return `<h2>Запуск и поведение</h2>
    ${settingGroup('general-system', { ic: 'sliders', title: 'Система', description: 'Автозапуск, сворачивание в трей и журнал приложения.', summary: () => `Автозапуск: ${onOff(settings.autostart)} · Трей: ${onOff(settings.showTray)}`, open: true, body:
      `${settingRow('Автозапуск при старте системы','После входа в систему запускается microThings. Мини-приложения открываются только через него.',switchButton('autostart',settings.autostart,'Автозапуск при старте системы'))}
      ${settingRow('Закрывать повторным сочетанием','Повторное нажатие скрывает окно мини-приложения или отменяет выделение. Активная запись продолжается.',switchButton('closeOnRepeatShortcut',settings.closeOnRepeatShortcut,'Закрывать повторным сочетанием'))}
      ${settingRow('Свернуть в трей','Крестик скроет окно microThings, но приложение продолжит работать. Нажми на значок в области уведомлений, чтобы вернуть окно.',switchButton('showTray',settings.showTray,'Свернуть в трей'))}
      ${settingRow('Уровень логирования','Выбери объём диагностической информации для журнала приложения.',`<select class="select" style="max-width:230px" data-setting="logLevel"><option value="errors" ${settings.logLevel==='errors'?'selected':''}>Только ошибки</option><option value="normal" ${settings.logLevel==='normal'?'selected':''}>Обычный</option><option value="verbose" ${settings.logLevel==='verbose'?'selected':''}>Подробный</option><option value="debug" ${settings.logLevel==='debug'?'selected':''}>Отладка</option></select>`)}`
    })}
    ${settingGroup('general-appearance', { ic: 'appearance', title: 'Внешний вид', description: 'Единая тема для microThings и мини-приложений; «Системная» следует настройкам ОС.', summary: () => `Тема: ${themeLabel()}`, body:
      settingRow('Тема оформления','Общая тема хаба и мини-приложений. Для microChat можно выбрать отдельную тему.',`<select class="select" data-setting="themeMode" aria-label="Тема оформления"><option value="system" ${settings.themeMode==='system'?'selected':''}>Системная</option><option value="light" ${settings.themeMode==='light'?'selected':''}>Светлая — Latte</option><option value="dark" ${settings.themeMode==='dark'?'selected':''}>Тёмная — Mocha</option></select>`)
    })}
    ${settingGroup('general-ai', { ic: 'models-configuration', title: 'Подключение к ИИ', description: 'Общий реестр для microChat, microMeet и диктовки.', open: true, body: renderProviderSettings() })}`;
  return renderChatSettings();
}
function renderMicroSnapSettings() {
  const sections = [['behavior', 'sliders', 'Поведение'], ['appearance', 'appearance', 'Внешний вид']];
  return `<div class="chat-settings-header frame-snap-settings-header"><div><h2>microSnap</h2></div></div>
    <nav class="chat-settings-tabs" aria-label="Настройки microSnap">${sections.map(([id, ic, label]) => `<button type="button" class="chat-settings-tab ${microSnapSettingsSection === id ? 'active' : ''}" data-microsnap-settings-section="${id}" aria-current="${microSnapSettingsSection === id ? 'page' : 'false'}">${icon(ic, 16)}<span>${label}</span></button>`).join('')}</nav>
    <div class="chat-settings-content">${renderMicroSnapSettingsContent()}</div>`;
}
function renderMicroSnapSettingsContent() {
  if (microSnapSettingsSection === 'behavior') {
    return `<div class="info-box" data-group-id="snap-behavior">${icon('info',16)}<span>Параметры захвата пока недоступны. На вкладке «Внешний вид» можно настроить затемнение экрана.</span></div>`;
  }
  const previewScene = `<div class="microsnap-preview-desktop" aria-hidden="true">
      <div class="microrecord-preview-app-window">
        <div class="microrecord-preview-app-bar"><span></span><span></span><span></span></div>
        <div class="microrecord-preview-app-content"><div class="microrecord-preview-side"></div><div class="microrecord-preview-lines"><i></i><i></i><i></i><i></i></div></div>
      </div>
      <div class="microsnap-preview-shade" style="--dim-alpha:${dimPercent(settings.microSnap.dimPercent, settings.darkTheme ? 48 : 42) / 100}"></div>
      <div class="microsnap-preview-selection"></div>
      <div class="microsnap-preview-toolbar"><i></i><i></i><i class="is-accent"></i><i></i></div>
    </div>`;
  const dimmed = dimPercent(settings.microSnap.dimPercent, settings.darkTheme ? 48 : 42);
  return `<h3>Внешний вид</h3>
    ${settingGroup('snap-screen', { ic: 'appearance', title: 'Экран', description: 'Затемнение при выборе области.', open: true, body: settingRow('Сила затемнения','0% — без затемнения.',dimSlider('microSnap.dimPercent', dimmed)) })}
    <div class="setting-card frame-snap-settings-card">
      <div class="appearance-preview-stack"><div class="appearance-preview-description"><strong>Предпросмотр</strong><span>Так выглядит выделение области при захвате скриншота.</span></div>
        ${renderAppAppearancePreview({ appName: 'microSnap', scene: previewScene })}
      </div>
    </div>`;
}
function renderMicroMeetSettings() {
  const sections = [['connection','models-configuration','Подключение'], ['recording','sliders','Запись'], ['dictate','mic','Диктовка'], ['appearance','appearance','Внешний вид']];
  return `<div class="chat-settings-header"><div><h2>microMeet</h2></div></div>
    <nav class="chat-settings-tabs" aria-label="Настройки microMeet">${sections.map(([id, ic, label]) => `<button type="button" class="chat-settings-tab ${microMeetSettingsSection === id ? 'active' : ''}" data-micromeet-settings-section="${id}" aria-current="${microMeetSettingsSection === id ? 'page' : 'false'}">${icon(ic, 16)}<span>${label}</span></button>`).join('')}</nav>
    <div class="chat-settings-content" id="mm-settings-content">${renderMicroMeetSettingsContent()}</div>`;
}
function renderMicroMeetSettingsContent() {
  if (microMeetSettingsSection === 'recording') {
    const meetProviders = providerListOf('meet');
    const providerOptions = [`<option value="">Не выбран</option>`]
      .concat(meetProviders.map((provider) => `<option value="${esc(provider.id)}">${esc(provider.name || providerTypes[provider.type]?.label || provider.id)}</option>`))
      .join('');
    return `${settingGroup('mm-recording', { ic: 'sliders', title: 'Запись и расшифровка', description: 'Режим расшифровки, длина чанков и язык распознавания.', summary: () => { const meet = settings.microMeet || {}; const lang = meet.language === 'ru' ? 'русский' : meet.language === 'en' ? 'english' : 'авто'; const devices = (meet.microphoneDevice || meet.systemDevice) ? 'устройства: свои' : 'устройства: по умолчанию'; return `Чанк ${meet.chunkSeconds ?? 8} с · Язык: ${lang} · ${devices}`; }, open: true, body:
      `${settingRow('Режим расшифровки','Локальный whisper.cpp — в следующих версиях',`<select class="select" id="mm-setting-mode" style="max-width:260px"><option value="server">Сервер API (локальный или удалённый)</option><option value="local" disabled>Локально (whisper.cpp) — недоступно</option></select>`)}
      ${settingRow('Длительность чанка','5–15 секунд; нарезка по паузам в речи',`<input class="input" type="number" id="mm-setting-chunk" min="5" max="15" style="max-width:90px" />`)}
      ${settingRow('Язык встреч','Подсказка для распознавания речи',`<select class="select" id="mm-setting-language" style="max-width:220px"><option value="auto">Автоопределение</option><option value="ru">Русский</option><option value="en">English</option></select>`)}
      ${settingRow('Микрофон','С какого микрофона писать дорожку «Я». По умолчанию — текущее устройство записи системы.',`<select class="select" id="mm-setting-mic" data-device-list="capture" data-device-default-label="Системный микрофон" style="max-width:300px" aria-label="Микрофон встречи">${deviceOptionsHtml(settings.microMeet?.microphoneDevice, 'Системный микрофон')}</select>`)}
      ${settingRow('Звук системы','С какого устройства вывода писать собеседников (loopback). По умолчанию — текущее устройство вывода системы.',`<select class="select" id="mm-setting-sys" data-device-list="render" data-device-default-label="Системное устройство вывода" style="max-width:300px" aria-label="Устройство системного звука встречи">${deviceOptionsHtml(settings.microMeet?.systemDevice, 'Системное устройство вывода')}</select>`)}`
    })}
    ${settingGroup('mm-model', { ic: 'models-configuration', title: 'Модель для microMeet', description: 'Провайдер и модели — общий реестр с microChat.', summary: () => { const meet = settings.microMeet || {}; const provider = providerListOf('meet').find(item => item.id === meet.providerId); return `${provider ? (provider.name || provider.id) : 'Провайдер не выбран'} · ${meet.summaryModel || 'модель не выбрана'}`; }, body:
      `${settingRow('Провайдер','Общий реестр провайдеров — тот же, что и в microChat',`<select class="select" id="mm-setting-provider" style="max-width:280px">${providerOptions}</select>`)}
      ${settingRow('Модель сводок','Модели выбранного провайдера. Для распознавания речи сервер должен поддерживать /v1/audio/transcriptions.',`<select class="select" id="mm-setting-model" style="max-width:280px"><option value="">Загрузка…</option></select>`)}
      ${settingRow('Системный промпт сводки','Дополнительная инструкция для AI-сводок. Формат JSON и правила обработки сохраняются.',`<textarea class="input" rows="5" maxlength="3000" id="mm-setting-system-prompt" style="width:100%;max-width:380px;resize:vertical" aria-label="Системный промпт сводки">${esc(settings.microMeet?.systemPrompt || '')}</textarea>`)}
      ${settingRow('Модель расшифровки','Модель ASR (audio/transcriptions) того же провайдера. Если не выбрана — сервер использует модель по умолчанию',`<select class="select" id="mm-setting-transcription-model" style="max-width:280px"><option value="">Загрузка…</option></select>`)}`
    })}
    ${settingGroup('mm-storage', { ic: 'file', title: 'Хранение записей', description: 'Где лежат аудиофайлы и сколько они живут.', summary: () => { const meet = settings.microMeet || {}; return `Хранить: ${onOff(meet.keepRecordings !== false)} · ${meet.storageDir ? 'своя папка' : 'папка по умолчанию'}`; }, body:
      `${settingRow('Хранить записи после обработки','Если выключено — аудио удаляется сразу после расшифровки и сводки. Расшифровка, сводка и заметки остаются.',`<button class="switch" role="switch" aria-checked="true" id="mm-setting-keep" aria-label="Хранить записи встреч после обработки"></button>`)}
      ${settingRow('Папка для записей','Где хранить аудиофайлы встреч. По умолчанию — папка данных microThings (micromeet).',`<div style="display:flex;gap:8px;align-items:center"><input class="input" id="mm-setting-storage" style="max-width:300px" placeholder="По умолчанию" /><button class="small-button" id="mm-setting-pick">Выбрать…</button><button class="small-button" id="mm-setting-open">Открыть</button></div>`)}`
    })}
    <div class="info-box">${icon('shield',16)}<span>Приватность: аудиофайлы остаются на диске; на сервер уходит только короткий аудиочанк и текст расшифровки. «Удалить встречу» стирает и аудио.</span></div>`;
  }
  if (microMeetSettingsSection === 'dictate') {
    return `${settingGroup('mm-dictate', { ic: 'mic', title: 'Режим расшифровки', description: 'Голос в буфер обмена: нажал сочетание — запись у курсора, ещё раз — текст в буфере. По умолчанию быстрый режим — без вычитки.', summary: () => { const dictate = settings.microDictate || {}; return `Зажато: ${onOff(dictate.pushToTalk)} · Улучшение: ${onOff(dictate.polishText)} · Микрофон: ${dictate.microphoneDevice ? 'свой' : 'по умолчанию'}`; }, open: true, body:
      `${settingRow('Запись «пока зажато»','Диктовка идёт, пока удерживаешь сочетание; отпустил — стоп и расшифровка',`<button class="switch" role="switch" aria-checked="false" id="mm-setting-ppt" aria-label="Запись пока зажато"></button>`)}
      ${settingRow('Улучшать текст','После расшифровки модель поправит пунктуацию, заглавные буквы и очевидные ошибки распознавания. Текст будет лучше, но расшифровка займёт заметно больше времени — обычно на несколько секунд. Выкл — быстрая расшифровка как есть.',`<button class="switch" role="switch" aria-checked="false" id="mm-setting-polish" aria-label="Улучшать текст"></button>`)}
      ${settingRow('Модель диктовки','Отдельная ASR-модель того же провайдера. По умолчанию используется модель встреч.',`<select class="select" id="mm-setting-dictate-model"><option value="">Загрузка…</option></select>`)}
      ${settingRow('Микрофон диктовки','Каким микрофоном записывать голос. По умолчанию — текущее устройство записи системы. Во время встречи диктовка использует микрофон встречи независимо от этой настройки.',`<select class="select" id="mm-setting-dictate-mic" data-device-list="capture" data-device-default-label="Системный микрофон" style="max-width:300px" aria-label="Микрофон диктовки">${deviceOptionsHtml(settings.microDictate?.microphoneDevice, 'Системный микрофон')}</select>`)}`
    })}
    <div class="info-box">${icon('shield',16)}<span>Во время записи встречи диктовка не включает второй микрофон — она подключается к потоку встречи, и надиктованный текст попадает в её стенограмму. Провайдер берётся со вкладки «Запись», модель диктовки выбирается отдельно.</span></div>`;
  }
  if (microMeetSettingsSection === 'appearance') {
    const previewScene = `<div class="micromeet-preview-window" aria-hidden="true">
      <div class="micromeet-preview-titlebar"><span class="micromeet-preview-mark"></span><strong>microMeet</strong><span class="micromeet-preview-rec"><i></i>Запись</span></div>
      <div class="micromeet-preview-body">
        <div class="micromeet-preview-line is-me">Итак, начали: первый пункт — бюджет проекта.</div>
        <div class="micromeet-preview-line is-them">Принял, записываю. Что по срокам?</div>
        <div class="micromeet-preview-live"><i></i>Расшифровка идёт…</div>
      </div>
    </div>`;
    return `<h3>Внешний вид</h3>
    <div class="setting-card microrecord-settings-card">
      <div class="appearance-preview-stack"><div class="appearance-preview-description"><strong>Предпросмотр</strong><span>Так выглядит окно microMeet во время встречи: заголовок, индикатор записи и живая расшифровка.</span></div>
        ${renderAppAppearancePreview({ appName: 'microMeet', scene: previewScene })}
      </div>
    </div>`;
  }
  return sharedProviderLink();
}
function wireMicroMeetSettings() {
  const root = $('#mm-settings-content');
  if (!root) return;
  const applyPatch = async (patch) => {
    if (!isDesktop) {
      // Браузерное превью: правим локальные настройки без бэкенда.
      settings.microMeet = { ...(settings.microMeet || {}), ...patch };
      await saveSettings();
      refreshSettingGroupSummaries();
      return null;
    }
    try {
      const config = await invoke('micromeet_save_config', { patch });
      // Синхронизируем память: micromeet_save_config пишет файл напрямую,
      // и без этого следующий saveSettings() (тема, тумблер и т.п.) затрёт
      // microMeet устаревшим состоянием — выбор модели «слетит».
      settings.microMeet = { ...(settings.microMeet || {}), ...patch };
      refreshSettingGroupSummaries();
      return config;
    } catch (error) { toast(String(error)); return null; }
  };

  // Заполнить select моделей включёнными моделями выбранного провайдера (реестр microMeet).
  const updateMeetModelOptions = (providerId, current, selectId = 'mm-setting-model') => {
    const modelSelect = $(`#${selectId}`);
    if (!modelSelect) return;
    const provider = providerListOf('meet').find(item => item.id === providerId);
    const models = (provider?.models || []).filter(model => model.enabled);
    if (!provider || !models.length) {
      modelSelect.innerHTML = `<option value="">${provider ? 'Нет включённых моделей — настрой провайдера' : 'Сначала выбери провайдера'}</option>`;
      return;
    }
    const isAsr = selectId === 'mm-setting-transcription-model';
    const value = current || (isAsr ? '' : models[0].id);
    modelSelect.innerHTML = (isAsr ? '<option value="">По умолчанию на сервере</option>' : '') + models.map(model => `<option value="${esc(model.id)}" ${model.id === value ? 'selected' : ''}>${esc(model.id)}</option>`).join('');
    if (value && !models.some(model => model.id === value)) modelSelect.add(new Option(value, value, true, true));
    modelSelect.value = value;
  };

  void (async () => {
    let config = null;
    if (isDesktop) {
      try { config = await invoke('micromeet_get_config'); }
      catch (error) { if (root.isConnected) toast(String(error)); return; }
      // Switching tabs replaces the root. Only wire the view that requested this config.
      if (!root.isConnected) return;
    } else {
      const meet = settings.microMeet || {};
      config = { providerId: meet.providerId || '', chunkSeconds: meet.chunkSeconds ?? 8, language: meet.language || 'auto', transcriptionMode: meet.transcriptionMode || 'server', summaryModel: meet.summaryModel || '', transcriptionModel: meet.transcriptionModel || '', keepRecordings: meet.keepRecordings !== false, storageDir: meet.storageDir || '', defaultStorageDir: '' };
    }
    const provider = $('#mm-setting-provider');
    const chunk = $('#mm-setting-chunk');
    const language = $('#mm-setting-language');
    const mode = $('#mm-setting-mode');
    if (provider) provider.value = config.providerId || '';
    if (chunk) chunk.value = config.chunkSeconds ?? 8;
    if (language) language.value = config.language || 'auto';
    if (mode) mode.value = config.transcriptionMode || 'server';
    const systemPrompt = $('#mm-setting-system-prompt');
    if (systemPrompt) systemPrompt.value = config.systemPrompt ?? settings.microMeet?.systemPrompt ?? '';
    // Выбор устройств: значения живут в settings (microMeet / microDictate);
    // если селект ещё не заполнен списком устройств — добавляем текущее значение как опцию.
    const setDeviceValue = (id, value) => {
      const el = $(`#${id}`);
      if (!el) return;
      el.value = value || '';
      if (value && el.value !== value) el.add(new Option(value, value, true, true));
    };
    setDeviceValue('mm-setting-mic', settings.microMeet?.microphoneDevice || '');
    setDeviceValue('mm-setting-sys', settings.microMeet?.systemDevice || '');
    setDeviceValue('mm-setting-dictate-mic', settings.microDictate?.microphoneDevice || '');
    updateMeetModelOptions(config.providerId || '', config.summaryModel || '', 'mm-setting-model');
    updateMeetModelOptions(config.providerId || '', config.transcriptionModel || '', 'mm-setting-transcription-model');
    const dictateModel = $('#mm-setting-dictate-model');
    if (dictateModel) {
      const current = settings.microDictate?.transcriptionModel || '';
      const provider = providerListOf('meet').find(item => item.id === config.providerId);
      const ids = [...new Set([...(provider?.models || []).filter(model => model.enabled).map(model => model.id), ...(current ? [current] : [])])];
      dictateModel.innerHTML = '<option value="">Как у встреч</option>' + ids.map(id => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
      dictateModel.value = current;
      dictateModel.addEventListener('change', async () => {
        const previous = settings.microDictate.transcriptionModel || '';
        settings.microDictate.transcriptionModel = dictateModel.value;
        if (!await saveSettings()) {
          settings.microDictate.transcriptionModel = previous;
          dictateModel.value = previous;
        }
      });
    }
    // Хранение записей
    const keep = $('#mm-setting-keep');
    if (keep) {
      keep.classList.toggle('on', Boolean(config.keepRecordings));
      keep.setAttribute('aria-checked', String(Boolean(config.keepRecordings)));
    }
    const storage = $('#mm-setting-storage');
    if (storage) {
      storage.value = config.storageDir || '';
      storage.placeholder = config.defaultStorageDir || 'По умолчанию';
    }
    // Диктовка: переключатели хранятся в общем settings.microDictate.
    const dictate = settings.microDictate || {};
    const dictateSwitch = (id, key) => {
      const el = $(`#${id}`);
      if (!el) return;
      const state = () => Boolean(settings.microDictate?.[key]);
      el.classList.toggle('on', state());
      el.setAttribute('aria-checked', String(state()));
      el.addEventListener('click', () => {
        settings.microDictate[key] = !state();
        el.classList.toggle('on', state());
        el.setAttribute('aria-checked', String(state()));
        void saveSettings();
        refreshSettingGroupSummaries();
      });
    };
    dictateSwitch('mm-setting-ppt', 'pushToTalk');
    dictateSwitch('mm-setting-polish', 'polishText');
    // Значения загружены — обновляем сводки в шапках групп.
    refreshSettingGroupSummaries();
  })();

  const provider = $('#mm-setting-provider');
  if (provider) {
    provider.addEventListener('change', async () => {
      const providerId = provider.value;
      updateMeetModelOptions(providerId, null, 'mm-setting-model');
      updateMeetModelOptions(providerId, null, 'mm-setting-transcription-model');
      // Модель ASR выбирается отдельно: текстовая модель не считается распознавателем.
      const summaryModel = $('#mm-setting-model')?.value || '';
      await applyPatch({ providerId, summaryModel, transcriptionModel: '' });
    });
  }
  $('#mm-setting-system-prompt')?.addEventListener('change', event => void applyPatch({ systemPrompt: event.target.value }));
  const model = $('#mm-setting-model');
  if (model) model.addEventListener('change', () => void applyPatch({ summaryModel: model.value }));
  const transcriptionModel = $('#mm-setting-transcription-model');
  if (transcriptionModel) transcriptionModel.addEventListener('change', () => void applyPatch({ transcriptionModel: transcriptionModel.value }));
  const chunk = $('#mm-setting-chunk');
  if (chunk) {
    chunk.addEventListener('change', () => {
      const value = Math.max(5, Math.min(15, Number(chunk.value) || 8));
      chunk.value = value;
      void applyPatch({ chunkSeconds: value });
    });
  }
  const language = $('#mm-setting-language');
  if (language) language.addEventListener('change', () => void applyPatch({ language: language.value }));
  const mode = $('#mm-setting-mode');
  if (mode) mode.addEventListener('change', () => void applyPatch({ transcriptionMode: mode.value }));

  // Устройства записи: микрофон и loopback системного звука встречи.
  const mic = $('#mm-setting-mic');
  if (mic) mic.addEventListener('change', () => void applyPatch({ microphoneDevice: mic.value }));
  const sys = $('#mm-setting-sys');
  if (sys) sys.addEventListener('change', () => void applyPatch({ systemDevice: sys.value }));
  // Микрофон диктовки хранится в settings.microDictate (общий save_settings).
  const dictateMic = $('#mm-setting-dictate-mic');
  if (dictateMic) {
    dictateMic.addEventListener('change', () => {
      settings.microDictate.microphoneDevice = dictateMic.value;
      void saveSettings();
      refreshSettingGroupSummaries();
    });
  }

  // Хранение записей: переключатель и папка
  const keep = $('#mm-setting-keep');
  if (keep) {
    keep.addEventListener('click', async () => {
      const next = !keep.classList.contains('on');
      keep.classList.toggle('on', next);
      keep.setAttribute('aria-checked', String(next));
      await applyPatch({ keepRecordings: next });
    });
  }
  const storage = $('#mm-setting-storage');
  if (storage) {
    storage.addEventListener('change', () => {
      void applyPatch({ storageDir: storage.value.trim() });
    });
  }
  const pick = $('#mm-setting-pick');
  if (pick) {
    pick.addEventListener('click', async () => {
      if (!isDesktop) { toast('Выбор папки доступен в приложении microThings.'); return; }
      try {
        const picked = await invoke('pick_open_paths', { directory: true, multiple: false, title: 'Папка для записей microMeet' });
        const selected = Array.isArray(picked) ? picked[0] : null;
        if (typeof selected === 'string' && selected.trim()) {
          storage.value = selected.trim();
          await applyPatch({ storageDir: selected.trim() });
        }
      } catch (error) { toast(String(error)); }
    });
  }
  const openFolder = $('#mm-setting-open');
  if (openFolder) {
    openFolder.addEventListener('click', async () => {
      const dir = storage?.value.trim();
      if (!dir) { toast('Папка не выбрана — записи хранятся в папке данных microThings (micromeet).'); return; }
      try { await invoke('micromeet_reveal_path', { path: dir }); } catch (error) { toast(String(error)); }
    });
  }
}

function renderAppAppearancePreview({ appName, scene, variant = '' }) {
  return `<section class="app-appearance-preview ${variant}" aria-label="Предпросмотр внешнего вида ${esc(appName)}">
    <div class="app-appearance-preview-bar"><span class="preview-window-dots" aria-hidden="true"><i></i><i></i><i></i></span><strong>${esc(appName)}</strong><span class="preview-window-label">Предпросмотр</span></div>
    <div class="app-appearance-preview-scene">${scene}</div>
  </section>`;
}

function renderMicroRecordSettings() {
  const sections = [
    ['behavior', 'sliders', 'Поведение'],
    ['appearance', 'appearance', 'Внешний вид'],
  ];
  return `<div class="chat-settings-header"><div><h2>microRecord</h2></div></div>
    <nav class="chat-settings-tabs" aria-label="Настройки microRecord">${sections.map(([id, ic, label]) => `<button type="button" class="chat-settings-tab ${microRecordSettingsSection === id ? 'active' : ''}" data-microrecord-settings-section="${id}" aria-current="${microRecordSettingsSection === id ? 'page' : 'false'}">${icon(ic, 16)}<span>${label}</span></button>`).join('')}</nav>
    <div class="chat-settings-content">${renderMicroRecordSettingsContent()}</div>`;
}
function renderMicroRecordSettingsContent() {
  if (microRecordSettingsSection === 'behavior') return `${settingGroup('mr-sources', { ic: 'sliders', title: 'Источники звука', description: 'Какие источники включаются по умолчанию — переключатели можно изменить перед началом записи.', summary: () => { const mr = settings.microRecord; const devices = (mr.systemAudioDevice || mr.microphoneDevice) ? 'устройства: свои' : 'устройства: по умолчанию'; return `Системный звук: ${onOff(mr.systemAudio)} · Микрофон: ${onOff(mr.microphoneAudio)} · ${devices}`; }, open: true, body:
      `${settingRow('Системный звук','Записывать звук компьютера по умолчанию. Переключатель можно изменить перед началом записи.',switchButton('microRecord.systemAudio', settings.microRecord.systemAudio, 'Записывать системный звук по умолчанию'))}
      ${settingRow('Микрофон','Записывать звук с микрофона по умолчанию. Переключатель можно изменить перед началом записи.',switchButton('microRecord.microphoneAudio', settings.microRecord.microphoneAudio, 'Записывать микрофон по умолчанию'))}
      ${settingRow('Устройство системного звука','С какого устройства вывода записывать звук компьютера. По умолчанию — текущее устройство вывода системы.',`<select class="select" data-setting="microRecord.systemAudioDevice" data-device-list="render" data-device-default-label="Системное устройство вывода" style="max-width:300px" aria-label="Устройство системного звука">${deviceOptionsHtml(settings.microRecord.systemAudioDevice, 'Системное устройство вывода')}</select>`)}
      ${settingRow('Устройство микрофона','Каким микрофоном записывать голос. По умолчанию — текущее устройство записи системы.',`<select class="select" data-setting="microRecord.microphoneDevice" data-device-list="capture" data-device-default-label="Системный микрофон" style="max-width:300px" aria-label="Устройство микрофона">${deviceOptionsHtml(settings.microRecord.microphoneDevice, 'Системный микрофон')}</select>`)}`
    })}
    ${settingGroup('mr-storage', { ic: 'file', title: 'Хранение записей', description: 'Где хранить видеозаписи microRecord. Записи сохраняются только в выбранную папку.', summary: () => `Папка: ${settings.microRecord.recordingsDir ? 'своя' : 'по умолчанию'}`, body:
      settingRow('Папка для записей','Где хранить видеозаписи microRecord. По умолчанию — папка данных microThings. Записи сохраняются только в эту папку.',`<div style="display:flex;gap:8px;align-items:center"><input class="input" style="max-width:300px" data-setting="microRecord.recordingsDir" value="${esc(settings.microRecord.recordingsDir || '')}" placeholder="По умолчанию" /><button class="small-button" id="mr-setting-pick">Выбрать…</button><button class="small-button" id="mr-setting-open">Открыть</button></div>`)
    })}`;

  const dimmed = settings.microRecord.dimPercent;
  const previewScene = `<div class="microrecord-preview-desktop" aria-hidden="true">
      <div class="microrecord-preview-app-window">
        <div class="microrecord-preview-app-bar"><span></span><span></span><span></span></div>
        <div class="microrecord-preview-app-content"><div class="microrecord-preview-side"></div><div class="microrecord-preview-lines"><i></i><i></i><i></i><i></i></div></div>
      </div>
      <div class="microrecord-preview-shade ${dimmed ? 'is-active' : ''}" style="--dim-alpha:${dimmed / 100}"></div>
      <div class="microrecord-preview-hud"><span class="microrecord-preview-brand">microRecord</span><strong>Выдели область для записи</strong><small>Потяни курсор по экрану</small></div>
    </div>`;
  return `${settingGroup('mr-screen', { ic: 'appearance', title: 'Экран', description: 'Затемнение экрана при выборе области и во время записи.', summary: () => `Затемнение: ${settings.microRecord.dimPercent}%`, open: true, body:
      settingRow('Сила затемнения','0% — без затемнения.',dimSlider('microRecord.dimPercent', dimmed))
    })}
    <div class="setting-card microrecord-settings-card microrecord-appearance-card">
      <div class="appearance-preview-stack"><div class="appearance-preview-description"><strong>Предпросмотр</strong><span>Так будет выглядеть экран при начале записи.</span></div>
        ${renderAppAppearancePreview({ appName: 'microRecord', scene: previewScene })}
      </div>
    </div>`;
}

function renderChatSettings() {
  const sections = [
    ['behavior','sliders','Поведение'],
    ['context','context','Контекст'],
    ['appearance','appearance','Внешний вид'],
    ['commands','sparkles','Команды'],
    ['models','models-configuration','Модели и подключение'],
  ];
  return `<div class="chat-settings-header"><div><h2>microChat</h2></div></div>
    <nav class="chat-settings-tabs" aria-label="Настройки microChat">${sections.map(([id,ic,label])=>`<button type="button" class="chat-settings-tab ${chatSettingsSection===id?'active':''}" data-chat-settings-section="${id}" aria-current="${chatSettingsSection===id?'page':'false'}">${icon(ic,16)}<span>${label}</span></button>`).join('')}</nav>
    <div class="chat-settings-content">${renderChatSettingsContent()}</div>`;
}
function renderChatSettingsContent() {
  if (chatSettingsSection === 'behavior') return `${settingGroup('chat-behavior', { ic: 'sliders', title: 'Поведение окна', description: 'Как открывается и ведёт себя плавающее окно чата.', summary: () => `Курсор: ${onOff(settings.quickChat.openAtCursor)} · Новый диалог: ${onOff(settings.quickChat.freshConversation)} · Enter: ${onOff(settings.quickChat.enterToSend)}`, open: true, body:
      `${settingRow('Открывать рядом с курсором','При вызове окно появляется около текущего положения указателя.',switchButton('quickChat.openAtCursor',settings.quickChat.openAtCursor,'Открывать рядом с курсором'))}
      ${settingRow('Начинать новый диалог','Каждое открытие чата начинает новую переписку.',switchButton('quickChat.freshConversation',settings.quickChat.freshConversation,'Новый диалог при открытии'))}
      ${settingRow('Системный промпт','Дополнительная системная инструкция для каждого запроса.',`<textarea class="input" rows="5" maxlength="3000" data-setting="quickChat.systemPrompt" style="width:100%;min-width:0;min-height:110px;resize:vertical" aria-label="Системный промпт">${esc(settings.quickChat.systemPrompt || '')}</textarea>`)}
      ${settingRow('Enter отправляет сообщение','Shift + Enter добавляет новую строку.',switchButton('quickChat.enterToSend',settings.quickChat.enterToSend,'Отправлять по Enter'))}`
    })}`;
  if (chatSettingsSection === 'context') return `${settingGroup('chat-context', { ic: 'context', title: 'Источники контекста', description: 'Что можно добавить к запросу до отправки сообщения.', summary: () => `Выделенный текст: ${onOff(settings.quickChat.captureSelection)} · Файлы: ${onOff(settings.quickChat.acceptFiles)}`, open: true, body:
      `${settingRow('Выделенный текст','Получать текст, выделенный в активном приложении, при вызове чата.',switchButton('quickChat.captureSelection',settings.quickChat.captureSelection,'Использовать выделенный текст'))}
      ${settingRow('Файлы','Разрешить прикрепление документов и файлов через перетаскивание и системный диалог.',switchButton('quickChat.acceptFiles',settings.quickChat.acceptFiles,'Разрешить файлы'))}`
    })}`;
  if (chatSettingsSection === 'appearance') {
    const previewDark = settings.quickChat.theme === 'dark' || (settings.quickChat.theme === 'system' && settings.darkTheme);
    const previewScene = `<div class="microchat-preview-window ${previewDark ? 'is-dark' : 'is-light'}" aria-hidden="true">
      <div class="microchat-preview-titlebar"><div class="microchat-preview-brand"><span>${icon('message', 12)}</span><strong>microChat</strong></div><div class="microchat-preview-actions"><i></i><i></i></div></div>
      <div class="microchat-preview-messages"><div class="microchat-preview-bubble is-user">Помоги разобраться с задачей</div><div class="microchat-preview-bubble is-assistant">Конечно! Давай разберём её по шагам.</div></div>
      <div class="microchat-preview-composer"><span>Задай вопрос...</span><i>↗</i></div>
    </div>`;
    return `${settingGroup('chat-window', { ic: 'appearance', title: 'Окно чата', description: 'Тема и начальный размер плавающего окна.', summary: () => `Тема: ${settings.quickChat.theme === 'system' ? 'как в microThings' : settings.quickChat.theme === 'light' ? 'светлая' : 'тёмная'} · ${settings.quickChat.width}×${settings.quickChat.height}`, open: true, body:
        `${settingRow('Тема','Выбор цветовой схемы окна чата.',`<select class="select" data-setting="quickChat.theme"><option value="system" ${settings.quickChat.theme==='system'?'selected':''}>Как в microThings</option><option value="light" ${settings.quickChat.theme==='light'?'selected':''}>Светлая</option><option value="dark" ${settings.quickChat.theme==='dark'?'selected':''}>Тёмная</option></select>`)}
        ${settingRow('Ширина окна','Начальный размер окна в пикселях.',`<input class="input" type="number" min="620" max="900" step="20" data-setting="quickChat.width" value="${settings.quickChat.width}">`)}
        ${settingRow('Высота окна','Начальный размер окна в пикселях.',`<input class="input" type="number" min="380" max="900" step="20" data-setting="quickChat.height" value="${settings.quickChat.height}">`)}`
      })}
      <div class="setting-card microchat-appearance-card"><div class="appearance-preview-stack"><div class="appearance-preview-description"><strong>Предпросмотр</strong><span>Так будет выглядеть плавающее окно microChat.</span></div>
        ${renderAppAppearancePreview({ appName: 'microChat', scene: previewScene, variant: 'microchat-appearance-preview' })}
      </div></div>`;
  }
  if (chatSettingsSection === 'commands') return renderCommandsSettings();
  return sharedProviderLink();
}

const providerTypes = {
  openai: { label: 'OpenAI', defaultName: 'OpenAI', baseUrl: 'https://api.openai.com/v1', keyRequired: true },
  claude: { label: 'Claude', defaultName: 'Claude', baseUrl: 'https://api.anthropic.com', keyRequired: true },
  ollama: { label: 'Ollama', defaultName: 'Ollama', baseUrl: 'http://localhost:11434/v1', keyRequired: false },
  'lm-studio': { label: 'LM Studio', defaultName: 'LM Studio', baseUrl: 'http://localhost:1234/v1', keyRequired: false },
  'openai-format': { label: 'OpenAI-format', defaultName: 'OpenAI Format', baseUrl: 'https://api.example.com/v1', keyRequired: false },
};
let providerModalState = null;

// A single connection registry; modules keep their own model selections.
function providerListOf(_context) {
  if (!Array.isArray(settings.providers)) settings.providers = [];
  return settings.providers;
}
function currentProviderContext() { return 'chat'; }
function sharedProviderLink() {
  return `<div class="setting-card"><h3>Общее подключение к ИИ</h3><p>Провайдеры и ключи настраиваются один раз в разделе «Общие». Модели для записи и диктовки выбираются отдельно.</p><button class="secondary-btn" data-settings-section="general">Открыть общие настройки</button></div>`;
}

function renderProviderSettings(context = 'chat') {
  const providers = providerListOf(context);
  return `<div class="provider-settings-head"><div><h3>Модели и подключение</h3></div></div>
    <div class="provider-add-grid">
      <button class="provider-add-card" data-action="add-provider" data-provider-type="openai"><span class="provider-add-mark openai-mark">${icon('provider-openai',22)}</span><span><strong>OpenAI</strong><small>Официальный API</small></span><span class="provider-add-plus" aria-hidden="true">${icon('plus',22)}</span></button>
      <button class="provider-add-card" data-action="add-provider" data-provider-type="claude"><span class="provider-add-mark claude-mark">${icon('provider-claude',22)}</span><span><strong>Claude</strong><small>Anthropic API</small></span><span class="provider-add-plus" aria-hidden="true">${icon('plus',22)}</span></button>
      <button class="provider-add-card" data-action="add-provider" data-provider-type="openai-format"><span class="provider-add-mark format-mark">${icon('provider-openai-format',22)}</span><span><strong>OpenAI-format</strong><small>Совместимый API</small></span><span class="provider-add-plus" aria-hidden="true">${icon('plus',22)}</span></button>
      ${['ollama','lm-studio'].map(type => `<button class="provider-add-card" data-action="add-provider" data-provider-type="${type}"><span class="provider-add-mark format-mark">${icon('provider-openai-format',22)}</span><span><strong>${providerTypes[type].label}</strong><small>Локальный API</small></span><span class="provider-add-plus" aria-hidden="true">${icon('plus',22)}</span></button>`).join('')}
    </div>
    <div class="provider-list">${providers.length ? providers.map(renderProviderCard).join('') : `<div class="provider-empty"><span class="provider-empty-icon">${icon('models-configuration',22)}</span><strong>Провайдеры ещё не добавлены</strong><span>Добавь облачный или локальный AI-провайдер.</span></div>`}</div>
    <div class="info-box provider-security-note">${icon('shield',16)}<span>API-ключи сохраняются в защищённом хранилище операционной системы. CORS не требуется: запросы выполняются из нативной части microThings.</span></div>`;
}

function renderProviderCard(provider) {
  const type = providerTypes[provider.type] || providerTypes['openai-format'];
  const models = Array.isArray(provider.models) ? provider.models : [];
  const enabledCount = models.filter(model => model.enabled).length;
  const connectionLabel = provider.hasApiKey ? 'API-ключ сохранён' : !type.keyRequired ? 'Ключ не указан' : 'Требуется API-ключ';
  return `<article class="provider-card" data-provider-id="${esc(provider.id)}">
    <div class="provider-card-main"><span class="provider-add-mark ${provider.type==='openai'?'openai-mark':provider.type==='claude'?'claude-mark':'format-mark'}">${icon(provider.type==='openai'?'provider-openai':provider.type==='claude'?'provider-claude':'provider-openai-format',22)}</span><div class="provider-card-copy"><strong>${esc(provider.name || type.label)}</strong><span>${esc(type.label)} · ${esc(provider.baseUrl || type.baseUrl)}</span><small>${esc(connectionLabel)} · ${enabledCount} из ${models.length} моделей включено</small></div></div>
    <div class="provider-card-actions"><button class="secondary-btn" data-action="edit-provider" data-id="${esc(provider.id)}">Настроить</button><button class="small-button danger icon-only" data-action="remove-provider" data-id="${esc(provider.id)}" title="Удалить провайдера" aria-label="Удалить провайдера">${icon('trash',14)}</button></div>
  </article>`;
}
function renderCommandsSettings() {
  const removedPresets = settings.deletedPresetCommands.length;
  return `<div class="settings-title-row"><div><h2>Команды</h2></div><div class="commands-toolbar">${removedPresets ? `<button class="secondary-btn" data-action="restore-deleted-presets">${icon('reset',14)} Вернуть удалённые (${removedPresets})</button>` : ''}<button class="primary-btn" data-action="new-command">${icon('plus',22)} Новая команда</button></div></div>
    <div class="command-list">${settings.commands.map(cmd=>`<article class="command-item"><div><strong>${esc(cmd.name)} <span class="pill ${cmd.preset?'preset':''}">${cmd.preset?'Предустановленная':'Пользовательская'}</span></strong><p>${esc(cmd.prompt)}</p><p>Применение: ${cmd.scope==='context'?'К контексту':cmd.scope==='message'?'К сообщению':'К контексту и сообщению'}</p></div><div class="command-actions"><button class="small-button" type="button" data-action="edit-command" data-id="${esc(cmd.id)}">Изменить</button>${cmd.preset ? `<button class="small-button icon-only" type="button" data-action="reset-command" data-id="${esc(cmd.id)}" ${cmd.customized?'':'disabled'} title="Восстановить исходную команду" aria-label="Восстановить исходную команду">${icon('reset',14)}</button>` : ''}<button class="small-button danger icon-only" type="button" data-action="delete-command" data-id="${esc(cmd.id)}" title="Удалить команду" aria-label="Удалить команду">${icon('trash',14)}</button></div></article>`).join('') || `<div class="empty-list">Команд пока нет. Создай новую команду или верни удалённые предустановленные.</div>`}</div>`;
}
function renderPage({ transition = false, transitionScope = 'page' } = {}) {
  const content = $('#page-content');
  content.innerHTML = page === 'overview' ? renderOverview() : page === 'shortcuts' ? renderShortcuts() : renderSettings();
  if (page === 'settings' && settingsSection === 'microMeet') wireMicroMeetSettings();

  // Animate only the content panel when switching microChat or microRecord settings tabs.
  // Main page navigation keeps its own, broader entrance transition.
  // ВАЖНО: без принудительного reflow (offsetWidth) — WebKitGTK (Linux) успевает
  // отрисовать промежуточное состояние «контент без класса анимации», и переключение
  // вкладки выглядит как двойная перестройка. Дочерние узлы здесь всегда новые,
  // поэтому их анимации стартуют и без перезапуска класса.
  content.classList.remove('page-enter');
  const scopedTransition = transitionScope === 'chat-settings-content'
    ? $('.chat-settings-content', content)
    : content;
  const transitionClass = transitionScope === 'chat-settings-content'
    ? 'chat-settings-content-enter'
    : 'page-enter';
  if (transition && scopedTransition) {
    scopedTransition.classList.add(transitionClass);
  }


  $$('.nav-item').forEach(btn => btn.classList.toggle('active', btn.dataset.page === page));
}
function navigate(next) {
  if (recordingShortcut && next !== 'shortcuts') void cancelShortcutRecording({ render: false });
  const shouldTransition = next !== page;
  page = next;
  renderPage({ transition: shouldTransition });
}

$$('.nav-item').forEach(btn => btn.addEventListener('click', () => navigate(btn.dataset.page)));
$('#modal-root').addEventListener('click', async event => {
  const actionElement = event.target.closest('[data-action]');
  const action = actionElement?.dataset.action;
  if (action === 'close-modal') { closeModal(); return; }
  if (action === 'add-provider-model') { addProviderModelFromModal(); return; }
  if (action === 'toggle-provider-key') {
    const input = $('#provider-api-key');
    if (!input) return;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    actionElement.innerHTML = icon(show ? 'hide-input' : 'show-input', 16);
    actionElement.title = show ? 'Скрыть ключ' : 'Показать ключ';
    actionElement.setAttribute('aria-label', actionElement.title);
    return;
  }
  if (action === 'test-provider') { await testProviderFromModal(); return; }
  if (action === 'clear-provider-key') {
    providerModalState.clearKey = true;
    providerModalState.hasApiKey = false;
    $('#provider-api-key').value = '';
    actionElement.remove();
    const hint = $('.field-hint'); if (hint) hint.textContent = 'Сохранённый ключ будет удалён при сохранении.';
    return;
  }
  if (action === 'remove-provider-model') {
    const removedModelId = actionElement.dataset.modelId;
    providerModalState.models = providerModalState.models.filter(model => model.id !== removedModelId);
    if (providerModalState.defaultModelId === removedModelId) providerModalState.defaultModelId = '';
    refreshProviderModelList();
    return;
  }
  if (action === 'remove-provider-from-modal') {
    const id = providerModalState.id;
    const context = providerModalState.context || 'chat';
    providerModalState = null;
    closeModal();
    await removeProvider(id, context);
  }
});
$('#modal-root').addEventListener('change', event => {
  const defaultCheckbox = event.target.closest('[data-provider-default-model]');
  if (defaultCheckbox && providerModalState) {
    const modelId = defaultCheckbox.dataset.providerDefaultModel;
    const model = providerModalState.models.find(item => item.id === modelId);
    if (defaultCheckbox.checked && model) {
      model.enabled = true;
      providerModalState.defaultModelId = modelId;
    } else if (providerModalState.defaultModelId === modelId) {
      providerModalState.defaultModelId = '';
    }
    refreshProviderModelList();
    return;
  }
  const checkbox = event.target.closest('[data-provider-model]');
  if (!checkbox || !providerModalState) return;
  const model = providerModalState.models.find(item => item.id === checkbox.dataset.providerModel);
  if (model) {
    model.enabled = checkbox.checked;
    if (!model.enabled && providerModalState.defaultModelId === model.id) providerModalState.defaultModelId = '';
  }
  refreshProviderModelList();
});

$('#modal-root').addEventListener('input', event => {
  if (event.target.id === 'provider-model-search') refreshProviderModelList();
});
function setNested(obj, path, value) { const parts = path.split('.'); let node = obj; for (const part of parts.slice(0,-1)) node = node[part]; node[parts.at(-1)] = value; }
function updateSwitchInPlace(path, enabled) {
  const content = $('#page-content');
  const controls = $$('.switch[data-setting]', content).filter(control => control.dataset.setting === path);

  // Update only the switch itself. Rebuilding page-content here would recreate
  // the selected tabs and replay their entrance animation on every toggle.
  controls.forEach(control => {
    control.classList.toggle('on', Boolean(enabled));
    control.setAttribute('aria-checked', String(Boolean(enabled)));
  });

  if (path === 'microRecord.dimScreen') {
    const shade = $('.microrecord-preview-shade', content);
    shade?.classList.toggle('is-active', Boolean(enabled));
  }

  const appMatch = /^apps\.(aiQuickChat|microRecord|microMeet|microSnap)$/.exec(path);
  if (appMatch) {
    const rowName = appMatch[1] === 'aiQuickChat' ? 'chat' : appMatch[1] === 'microMeet' ? 'microMeet' : appMatch[1] === 'microSnap' ? 'frameSnap' : 'capture';
    const appCard = $(`[data-app-card="${rowName}"]`, content);
    appCard?.classList.toggle('is-disabled', !enabled);
    $$(`[data-app-card="${rowName}"] .status-chip`, content).forEach(status => {
      // Update the chip without a scale/pop animation or forced reflow.
      status.classList.toggle('is-enabled', Boolean(enabled));
      status.classList.toggle('is-disabled', !enabled);
      status.textContent = enabled ? 'Включено' : 'Отключено';
    });
    if (appMatch[1] === 'microRecord') {
      const quickShortcut = $('[data-microrecord-quick-shortcut]', content);
      if (quickShortcut) {
        quickShortcut.innerHTML = keycaps(settings.shortcuts.microRecord);
        quickShortcut.classList.toggle('is-disabled', !enabled);
      }
    }
  }
}

function updateAppearancePreviewInPlace() {
  const preview = $('.microchat-preview-window', $('#page-content'));
  if (!preview) return;
  const useDark = settings.quickChat.theme === 'dark' || (settings.quickChat.theme === 'system' && settings.darkTheme);
  preview.classList.toggle('is-dark', useDark);
  preview.classList.toggle('is-light', !useDark);
}

function updateSettingInPlace(path, value) {
  const content = $('#page-content');
  if (path.startsWith('apps.') || path.startsWith('quickChat.') && typeof value === 'boolean' || path.startsWith('microRecord.') && typeof value === 'boolean' || ['darkTheme', 'autostart', 'showTray', 'closeOnRepeatShortcut'].includes(path)) {
    updateSwitchInPlace(path, Boolean(value));
  }
  const controls = $$('[data-setting]', content).filter(control => control.dataset.setting === path && !control.classList.contains('switch'));
  controls.forEach(control => { control.value = String(value ?? (path.endsWith('.dimPercent') ? dimPercent(undefined, settings.darkTheme ? 48 : 42) : '')); });
  if (path.endsWith('.dimPercent')) updateDimPreview(path, dimPercent(value, settings.darkTheme ? 48 : 42));
  if (path === 'quickChat.theme' || path === 'themeMode' || path === 'darkTheme') updateAppearancePreviewInPlace();
  refreshSettingGroupSummaries();
}

function captureSettingsScroll() {
  const elements = [document.scrollingElement, $('#page-content'), ...$$('.settings-body')].filter(Boolean);
  return {
    positions: [...new Set(elements)].map(element => ({ element, top: element.scrollTop, left: element.scrollLeft })),
    activeElement: document.activeElement,
  };
}
function restoreSettingsScroll(snapshot) {
  const restore = () => {
    snapshot.positions.forEach(({ element, top, left }) => {
      if (!element.isConnected) return;
      element.scrollTop = top;
      element.scrollLeft = left;
    });
    if (snapshot.activeElement?.isConnected && typeof snapshot.activeElement.focus === 'function') {
      snapshot.activeElement.focus({ preventScroll: true });
    }
  };
  requestAnimationFrame(() => {
    restore();
    requestAnimationFrame(restore);
  });
}

async function applySetting(path, value) {
  const scrollSnapshot = pendingSettingsScrollSnapshot || captureSettingsScroll();
  scrollSnapshot.activeElement = document.activeElement;
  pendingSettingsScrollSnapshot = null;
  const previousValue = path.split('.').reduce((value, key) => value?.[key], settings);

  // Enabling/disabling MicroRecord also controls native shortcut registration and its renderers.
  if (path === 'apps.microRecord' && isDesktop) {
    try {
      await invoke('set_micro_record_enabled', { enabled: Boolean(value) });
      setNested(settings, path, Boolean(value));
      updateSettingInPlace(path, Boolean(value));
    } catch (error) {
      toast(`Не удалось ${value ? 'включить' : 'отключить'} microRecord: ${error}`);
      updateSettingInPlace(path, previousValue);
    }
    restoreSettingsScroll(scrollSnapshot);
    return;
  }

  setNested(settings, path, value);
  if (path === 'microRecord.dimPercent') settings.microRecord.dimScreen = value > 0;
  const appearanceChanged = path === 'themeMode' || path === 'darkTheme' || path === 'quickChat.theme';
  if (path === 'themeMode' || path === 'darkTheme') applyHubTheme();
  if (path === 'autostart' && isDesktop) {
    try {
      const actualState = await invoke('set_autostart_enabled', { enabled: Boolean(value) });
      if (Boolean(actualState) !== Boolean(value)) {
        throw new Error('Система не подтвердила изменение параметра автозапуска');
      }
      setNested(settings, path, Boolean(actualState));
    } catch (error) {
      setNested(settings, path, previousValue);
      updateSettingInPlace(path, previousValue);
      toast(`Автозапуск не изменён: ${error}`);
      restoreSettingsScroll(scrollSnapshot);
      return;
    }
  }
  if (path === 'showTray' && isDesktop) {
    // Rust is the single source of truth: it persists showTray, updates the
    // tray icon and changes the runtime CloseRequested behavior in one command.
    try {
      await invoke('set_tray_visible', { visible: Boolean(value) });
    } catch (error) {
      setNested(settings, path, previousValue);
      updateSettingInPlace(path, previousValue);
      toast(`Не удалось изменить настройку «Свернуть в трей»: ${error}`);
      restoreSettingsScroll(scrollSnapshot);
      return;
    }
    updateSettingInPlace(path, value);
    restoreSettingsScroll(scrollSnapshot);
    return;
  }
  const saved = await saveSettings();
  if (!saved) {
    setNested(settings, path, previousValue);
    if (path === 'microRecord.dimPercent') settings.microRecord.dimScreen = previousValue > 0;
    if (path === 'themeMode' || path === 'darkTheme') applyHubTheme();
    if (path === 'showTray' && isDesktop) invoke('set_tray_visible', { visible: Boolean(previousValue) }).catch(() => {});
    if (path === 'autostart' && isDesktop) { try { await invoke('set_autostart_enabled', { enabled: Boolean(previousValue) }); } catch (error) { console.error('Не удалось восстановить состояние автозапуска:', error); } }
    updateSettingInPlace(path, previousValue);
    restoreSettingsScroll(scrollSnapshot);
    return;
  }
  if (appearanceChanged) await broadcastTheme();
  updateSettingInPlace(path, value);
  restoreSettingsScroll(scrollSnapshot);
}
let modalReturnFocus = null;
function showModal(content, modalClass = '') {
  modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  $('#modal-root').innerHTML = `<div class="modal-backdrop"><section class="modal ${modalClass}" role="dialog" aria-modal="true" tabindex="-1">${content}</section></div>`;
  const dialog = $('.modal-backdrop .modal');
  const title = dialog?.querySelector('h1, h2, h3');
  if (dialog && title) {
    if (!title.id) title.id = 'modal-title';
    dialog.setAttribute('aria-labelledby', title.id);
  }
  dialog?.focus();
}
function closeModal() {
  const backdrop = $('.modal-backdrop');
  if (!backdrop || backdrop.classList.contains('is-closing')) return;
  backdrop.classList.add('is-closing');
  if (modalReturnFocus?.isConnected) modalReturnFocus.focus();
  const finishClose = event => {
    if (event.target !== backdrop) return;
    backdrop.removeEventListener('animationend', finishClose);
    backdrop.remove();
  };
  backdrop.addEventListener('animationend', finishClose);
}
// Модальные окна: Escape закрывает, Tab удерживает фокус внутри диалога.
window.addEventListener('keydown', event => {
  const backdrop = $('.modal-backdrop');
  if (!backdrop) return;
  if (event.key === 'Escape') { closeModal(); return; }
  if (event.key !== 'Tab') return;
  const focusables = [...backdrop.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter(el => !el.disabled && el.offsetParent !== null);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey) {
    if (document.activeElement === first || !backdrop.contains(document.activeElement)) { event.preventDefault(); last.focus(); }
  } else if (document.activeElement === last || !backdrop.contains(document.activeElement)) {
    event.preventDefault();
    first.focus();
  }
});
function providerId() {
  return `provider-${crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
}

function providerModalHtml() {
  const draft = providerModalState;
  const info = providerTypes[draft.type];
  const isMeet = draft.context === 'meet';
  const title = `Настроить ${info.label}`;
  const keyLabel = info.keyRequired ? 'API key *' : 'API key';
  const keyHint = draft.hasApiKey ? 'Ключ уже сохранён. Оставь поле пустым, чтобы не менять его.' : info.keyRequired ? 'API-ключ обязателен для этого провайдера.' : 'Ключ необязателен для некоторых совместимых endpoint.';
  const modelsDescription = isMeet
    ? 'Укажи credentials и выбери модели — они будут доступны microMeet.'
    : 'Укажи подключение и выбери модели для всех AI-модулей. Для распознавания нужен сервер с поддержкой /v1/audio/transcriptions.';
  const defaultModelHint = isMeet ? '' : '<p class="provider-default-model-hint">Отметь одну включённую модель, которую microChat будет выбирать автоматически при каждом открытии.</p>';
  return `<div class="modal-head"><div><h2>${title}</h2><p class="modal-description">${modelsDescription}</p></div><button class="modal-close" type="button" data-action="close-modal" aria-label="Закрыть">${icon('close',16)}</button></div>
    <form id="provider-form" class="provider-config-form">
      <div class="field"><label for="provider-display-name">Display name</label><input id="provider-display-name" maxlength="60" required value="${esc(draft.name)}" placeholder="Например, OpenAI"></div>
      <div class="field"><label for="provider-api-key">${keyLabel}</label><div class="provider-key-row"><div class="provider-key-input-wrap"><input id="provider-api-key" type="password" autocomplete="new-password" spellcheck="false" placeholder="${draft.hasApiKey ? 'Ключ сохранён · оставь пустым, чтобы не менять' : 'Вставь API key'}"><button type="button" class="provider-key-toggle" data-action="toggle-provider-key" title="Показать ключ" aria-label="Показать ключ">${icon('show-input',16)}</button></div><button type="button" class="secondary-btn provider-test-button" data-action="test-provider">Тест</button></div><small class="field-hint">${keyHint}</small>${draft.hasApiKey ? `<button type="button" class="text-link provider-clear-key" data-action="clear-provider-key">${icon('trash',14)}<span>Удалить сохранённый ключ</span></button>` : ''}</div>
      <div class="field"><label for="provider-base-url">Base URL</label><input id="provider-base-url" type="url" required value="${esc(draft.baseUrl)}" placeholder="https://api.example.com/v1"></div>
      <div class="provider-test-status" id="provider-test-status" data-state="${draft.testState || 'idle'}">${esc(draft.testMessage || 'Нажми «Тест», чтобы проверить подключение и получить список моделей.')}</div>
      <div class="provider-models-section"><div class="provider-section-title"><strong>Модели</strong><span>${draft.models.filter(model => model.enabled).length} включено</span></div>${defaultModelHint}
        <div class="provider-model-add"><div class="field"><label for="provider-model-id">Model ID</label><input id="provider-model-id" placeholder="${draft.type === 'claude' ? 'Например, claude-sonnet-4-5' : draft.type === 'openai' ? 'Например, gpt-5' : 'Например, model-name'}"></div><button type="button" class="secondary-btn provider-model-add-button" data-action="add-provider-model">${icon('plus',17)}<span>Добавить</span></button></div>
        <div class="field provider-model-search-field"><input id="provider-model-search" placeholder="Поиск доступных моделей..." aria-label="Поиск моделей"></div>
        <div class="provider-model-list" id="provider-model-list">${renderProviderModelRows()}</div>
      </div>
      <div class="modal-actions provider-modal-actions">
        ${draft.existing ? `<button type="button" class="secondary-btn danger provider-delete-button" data-action="remove-provider-from-modal">${icon('trash',16)}<span>Удалить провайдера</span></button>` : ''}
        <span class="modal-actions-spacer"></span><button type="button" class="secondary-btn" data-action="close-modal">Отмена</button><button type="submit" class="primary-btn" id="save-provider-button">Сохранить</button>
      </div>
    </form>`;
}

function renderProviderModelRows() {
  if (!providerModalState) return '';
  const query = ($('#provider-model-search')?.value || '').trim().toLowerCase();
  const models = providerModalState.models.filter(model => !query || model.id.toLowerCase().includes(query));
  if (!models.length) return `<div class="provider-model-empty">${providerModalState.models.length ? 'Ничего не найдено.' : 'Моделей пока нет — добавь Model ID вручную или нажми «Тест».'}</div>`;
  return models.map(model => {
    const isDefault = providerModalState.defaultModelId === model.id;
    const defaultCell = providerModalState.context === 'chat'
      ? `<label class="provider-model-default" title="Автоматически выбирать эту модель при каждом открытии microChat"><input type="checkbox" data-provider-default-model="${esc(model.id)}" ${isDefault ? 'checked' : ''}><span>Модель по умолчанию</span></label>`
      : '';
    return `<div class="provider-model-row">
      <label class="provider-model-enabled"><input type="checkbox" data-provider-model="${esc(model.id)}" ${model.enabled ? 'checked' : ''}><span>${esc(model.id)}</span></label>
      ${defaultCell}
      <button type="button" class="tiny-icon danger provider-model-remove" data-action="remove-provider-model" data-model-id="${esc(model.id)}" title="Удалить модель" aria-label="Удалить модель">${icon('trash',16)}</button>
    </div>`;
  }).join('');
}

function refreshProviderModelList() {
  const root = $('#provider-model-list');
  if (!root) return;
  root.innerHTML = renderProviderModelRows();
  const count = $('.provider-section-title span');
  if (count) count.textContent = `${providerModalState.models.filter(model => model.enabled).length} включено`;
}

function openProviderModal(provider = null, type = 'openai', context = 'chat') {
  const normalizedType = provider?.type || type;
  const info = providerTypes[normalizedType] || providerTypes.openai;
  providerModalState = provider ? {
    ...structuredClone(provider),
    context,
    models: (provider.models || []).map(model => typeof model === 'string' ? ({ id: model, enabled: true }) : ({ ...model })),
    existing: true,
    defaultModelId: context === 'chat' && (settings.quickChat.defaultModel || '').startsWith(`${provider.id}::`) ? settings.quickChat.defaultModel.slice(provider.id.length + 2) : '',
    clearKey: false,
    testState: 'idle',
    testMessage: provider.lastTestMessage || '',
  } : {
    id: providerId(), type: normalizedType, name: info.defaultName, baseUrl: info.baseUrl, context,
    hasApiKey: false, models: [], existing: false, defaultModelId: '', clearKey: false,
    testState: 'idle', testMessage: '',
  };
  showModal(providerModalHtml(), 'provider-config-modal');
  $('#provider-form').addEventListener('submit', saveProviderFromModal);
}

async function testProviderFromModal() {
  const draft = providerModalState;
  if (!draft) return;
  const name = $('#provider-display-name').value.trim();
  const baseUrl = $('#provider-base-url').value.trim();
  const apiKey = $('#provider-api-key').value.trim();
  const modelId = $('#provider-model-id').value.trim() || draft.models.find(model => model.enabled)?.id || draft.models[0]?.id || '';
  if (!name || !baseUrl) { toast('Заполни Display name и Base URL'); return; }
  if (!isDesktop) { toast('Проверка API доступна в запущенном приложении microThings.'); return; }
  const button = $('[data-action="test-provider"]');
  button.disabled = true;
  button.textContent = 'Проверка...';
  const status = $('#provider-test-status');
  status.dataset.state = 'loading';
  status.textContent = 'Проверяю credentials и запрашиваю список моделей...';
  try {
    const result = await invoke('test_ai_provider_connection', {
      provider: { id: draft.id, type: draft.type, baseUrl, modelId: modelId || null },
      apiKey: apiKey || null,
    });
    for (const modelId of result.models || []) {
      if (!draft.models.some(model => model.id === modelId)) draft.models.push({ id: modelId, enabled: false, source: 'discovered' });
    }
    draft.testState = 'success';
    draft.testMessage = result.message || 'Подключение успешно.';
    status.dataset.state = 'success';
    status.textContent = draft.testMessage;
    refreshProviderModelList();
  } catch (error) {
    draft.testState = 'error';
    draft.testMessage = String(error?.message || error);
    status.dataset.state = 'error';
    status.textContent = draft.testMessage;
  } finally {
    button.disabled = false;
    button.textContent = 'Тест';
  }
}

function addProviderModelFromModal() {
  const input = $('#provider-model-id');
  const id = input.value.trim();
  if (!id) { toast('Введи Model ID'); return; }
  if (id.length > 200) { toast('Model ID слишком длинный'); return; }
  const existing = providerModalState.models.find(model => model.id.toLowerCase() === id.toLowerCase());
  if (existing) existing.enabled = true;
  else providerModalState.models.push({ id, enabled: true, source: 'manual' });
  input.value = '';
  refreshProviderModelList();
}

async function saveProviderFromModal(event) {
  event.preventDefault();
  const draft = providerModalState;
  if (!draft) return;
  const name = $('#provider-display-name').value.trim();
  const baseUrl = $('#provider-base-url').value.trim();
  const apiKey = $('#provider-api-key').value.trim();
  const enabledModels = draft.models.filter(model => model.enabled);
  const info = providerTypes[draft.type];
  if (!name || !baseUrl) { toast('Заполни Display name и Base URL'); return; }
  if (info.keyRequired && !apiKey && !draft.hasApiKey) { toast('Для этого провайдера требуется API-ключ'); $('#provider-api-key').focus(); return; }
  if (!enabledModels.length) { toast('Добавь и включи хотя бы одну модель'); return; }
  if (!isDesktop && (apiKey || draft.clearKey)) { toast('Сохранять API-ключи можно только в приложении microThings.'); return; }

  const saveButton = $('#save-provider-button');
  saveButton.disabled = true;
  saveButton.textContent = 'Сохранение...';
  try {
    if (apiKey) await invoke('store_provider_api_key', { providerId: draft.id, apiKey });
    else if (draft.clearKey) await invoke('delete_provider_api_key', { providerId: draft.id });
    const savedProvider = {
      id: draft.id,
      type: draft.type,
      name,
      baseUrl,
      hasApiKey: apiKey ? true : (draft.clearKey ? false : Boolean(draft.hasApiKey)),
      models: draft.models.map(model => ({ id: model.id, enabled: Boolean(model.enabled), source: model.source || 'manual' })),
      lastTestSucceeded: draft.testState === 'success' ? true : draft.testState === 'error' ? false : Boolean(draft.lastTestSucceeded),
      lastTestMessage: ['success', 'error'].includes(draft.testState) ? draft.testMessage : (draft.lastTestMessage || ''),
    };
    const previousDefaultModel = settings.quickChat.defaultModel || '';
    if (draft.context === 'chat') {
      if (draft.defaultModelId) settings.quickChat.defaultModel = `${draft.id}::${draft.defaultModelId}`;
      else if (previousDefaultModel.startsWith(`${draft.id}::`)) settings.quickChat.defaultModel = '';
    }
    const providers = providerListOf(draft.context);
    const oldIndex = providers.findIndex(provider => provider.id === draft.id);
    if (oldIndex >= 0) providers.splice(oldIndex, 1, savedProvider);
    else providers.push(savedProvider);
    const saved = await saveSettings();
    if (!saved) return;
    if (isDesktop) await emit('ai-providers-updated', { providerId: draft.id });
    providerModalState = null;
    closeModal();
    renderPage();
    toast('AI-провайдер сохранён');
  } catch (error) {
    toast(`Не удалось сохранить провайдера: ${error?.message || String(error)}`);
  } finally {
    if ($('#save-provider-button')) {
      $('#save-provider-button').disabled = false;
      $('#save-provider-button').textContent = 'Сохранить';
    }
  }
}

async function removeProvider(providerIdToRemove, context = 'chat') {
  const providers = providerListOf(context);
  const provider = providers.find(item => item.id === providerIdToRemove);
  if (!provider) return;
  if (!window.confirm(`Удалить провайдера «${provider.name}» и его API-ключ из защищённого хранилища?`)) return;
  try {
    if (isDesktop) await invoke('delete_provider_api_key', { providerId: provider.id });
    const index = providers.findIndex(item => item.id === provider.id);
    if (index >= 0) providers.splice(index, 1);
    if (context === 'chat') {
      if ((settings.quickChat.defaultModel || '').startsWith(`${provider.id}::`)) settings.quickChat.defaultModel = '';
    }
    if (settings.microMeet?.providerId === provider.id) {
      settings.microMeet.providerId = '';
      settings.microMeet.summaryModel = '';
      settings.microMeet.transcriptionModel = '';
      settings.microDictate.transcriptionModel = '';
    }
    if (!await saveSettings()) return;
    if (isDesktop) await emit('ai-providers-updated', { providerId: provider.id, removed: true });
    renderPage();
    toast('Провайдер удалён');
  } catch (error) {
    toast(`Не удалось удалить провайдера: ${error?.message || String(error)}`);
  }
}

function commandModal(command = null) {
  commandEditId = command?.id || null;
  const isPreset = !!command?.preset;
  showModal(`<div class="modal-head"><h2>${command ? 'Изменить команду':'Новая команда'}</h2><button class="modal-close" data-action="close-modal">${icon('close',16)}</button></div>
    <p class="modal-description">Команда добавляется к запросу как инструкция. Её можно применить к контексту, сообщению или к обоим.</p>
    <form id="command-form">
      <div class="field"><label for="command-name">Название</label><input id="command-name" maxlength="60" required value="${esc(command?.name || '')}" placeholder="Например: Объясни как для новичка"></div>
      <div class="field"><label for="command-prompt">Текст инструкции</label><textarea id="command-prompt" maxlength="3000" required placeholder="Опиши, как нейросеть должна обработать запрос...">${esc(command?.prompt || '')}</textarea></div>
      <div class="field"><label for="command-scope">Применять к</label><select id="command-scope"><option value="context" ${command?.scope==='context'?'selected':''}>Контексту (выделенный текст и файлы)</option><option value="message" ${command?.scope==='message'?'selected':''}>Сообщению пользователя</option><option value="both" ${!command || command?.scope==='both'?'selected':''}>Контексту и сообщению</option></select></div>
      ${isPreset?'<div class="info-box">Это предустановленная команда. Можно менять её текст и область применения; исходный вариант можно восстановить.</div>':''}
      <div class="modal-actions"><button type="button" class="secondary-btn" data-action="close-modal">Отмена</button><button type="submit" class="primary-btn">Сохранить</button></div>
    </form>`);
  $('#command-form').addEventListener('submit', async e => {
    e.preventDefault();
    const existing = settings.commands.find(c=>c.id===commandEditId);
    const payload = { id: existing?.id || `custom-${crypto.randomUUID()}`, name: $('#command-name').value.trim(), prompt: $('#command-prompt').value.trim(), scope: $('#command-scope').value, preset: existing?.preset || false, customized: existing?.preset ? true : false };
    if (!payload.name || !payload.prompt) return;
    if (existing) Object.assign(existing,payload); else settings.commands.push(payload);
    await saveSettings(); closeModal(); renderPage(); toast('Команда сохранена');
  });
}
async function openQuickChat() {
  if (!settings.apps.aiQuickChat) { toast('Сначала включи microChat на главной странице.'); return; }
  if (isDesktop) {
    try { await invoke('open_quick_chat'); } catch (error) { toast(`Не удалось открыть чат: ${error}`); }
  } else toast('Откройте приложение через Electron, чтобы вызвать отдельное окно чата.');
}
async function openMicroRecord() {
  if (!settings.apps.microRecord) {
    toast('Сначала включи microRecord на главной странице.');
    return;
  }
  if (isDesktop) {
    try { await invoke('open_capture_selection'); }
    catch (error) { toast(`Не удалось начать запись microRecord: ${error}`); }
    return;
  }
  const preview = window.open('./microcapture.html', 'microRecord', 'width=1360,height=900,resizable=yes');
  if (!preview) toast('Браузер заблокировал окно microRecord. Открой microcapture.html напрямую.');
}

async function cancelShortcutRecording({ render = true } = {}) {
  const target = recordingShortcut;
  if (!target) return;
  recordingShortcut = null;
  if (isDesktop) {
    const resumeCommand = target === 'microRecord' ? 'resume_micro_record_shortcut' : target === 'microMeet' ? 'resume_micro_meet_shortcut' : target === 'microSnap' ? 'resume_micro_snap_shortcut' : target === 'microDictate' ? 'resume_micro_dictate_shortcut' : 'resume_quick_chat_shortcut';
    try { await invoke(resumeCommand); }
    catch (error) { toast(`Не удалось вернуть горячую клавишу: ${error}`); }
  }
  if (render) renderPage();
}
async function startShortcutRecording(target) {
  if (recordingShortcut || !['quickChat', 'microRecord', 'microMeet', 'microSnap', 'microDictate'].includes(target)) return;
  if (isDesktop) {
    const pauseCommand = target === 'microRecord' ? 'pause_micro_record_shortcut' : target === 'microMeet' ? 'pause_micro_meet_shortcut' : target === 'microSnap' ? 'pause_micro_snap_shortcut' : target === 'microDictate' ? 'pause_micro_dictate_shortcut' : 'pause_quick_chat_shortcut';
    try { await invoke(pauseCommand); }
    catch (error) { toast(`Не удалось временно отключить горячую клавишу: ${error}`); return; }
  }
  recordingShortcut = target;
  renderPage();
}
function keyCodeToShortcutKey(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code.toLowerCase();
  const keys = { Space: 'space', Enter: 'enter', Escape: 'escape', Tab: 'tab', Backspace: 'backspace', Delete: 'delete', Insert: 'insert', Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  return keys[code] || null;
}
async function captureShortcutKeydown(event) {
  if (!recordingShortcut) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'Escape') { await cancelShortcutRecording(); return; }
  if (event.repeat || ['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return;
  const key = keyCodeToShortcutKey(event.code);
  if (!key) { toast('Эта клавиша пока не поддерживается. Выбери букву, цифру, F1–F12 или Space.'); return; }
  const modifiers = [];
  if (event.ctrlKey) modifiers.push('ctrl');
  if (event.altKey) modifiers.push('alt');
  if (event.shiftKey) modifiers.push('shift');
  if (event.metaKey) modifiers.push('super');
  if (!modifiers.length) { toast('Добавь к клавише Ctrl, Alt, Shift или Win.'); return; }
  const target = recordingShortcut;
  const accelerator = [...modifiers, key].join('+');
  // The new combination must not clash with any other module shortcut.
  const shortcutLabels = { quickChat: 'microChat', microRecord: 'microRecord', microMeet: 'microMeet', microSnap: 'microSnap', microDictate: 'Диктовка' };
  const conflict = Object.entries(shortcutLabels).find(([key, label]) => key !== target && settings.shortcuts[key] === accelerator)?.[1];
  if (conflict) {
    toast(`Это сочетание уже назначено для ${conflict}. Выбери другое.`);
    return;
  }
  if (target === 'microRecord' && accelerator === 'super+shift+r') {
    toast('Win + Shift + R зарезервировано системной записью Windows. Выбери другое сочетание.');
    return;
  }
  if (!isDesktop) {
    settings.shortcuts[target] = accelerator;
    if (target === 'quickChat') settings.quickChat.hotkey = accelerator;
    recordingShortcut = null;
    await saveSettings();
    renderPage();
    toast(`Сочетание ${shortcutLabels[target]}: ${formatShortcutDisplay(accelerator)}`);
    return;
  }
  try {
    const command = target === 'microRecord' ? 'set_micro_record_shortcut' : target === 'microMeet' ? 'set_micro_meet_shortcut' : target === 'microSnap' ? 'set_micro_snap_shortcut' : target === 'microDictate' ? 'set_micro_dictate_shortcut' : 'set_quick_chat_shortcut';
    const registered = await invoke(command, { shortcut: accelerator });
    settings.shortcuts[target] = registered;
    if (target === 'quickChat') settings.quickChat.hotkey = registered;
    recordingShortcut = null;
    renderPage();
    toast(`Сочетание ${shortcutLabels[target]} изменено: ${formatShortcutDisplay(registered)}`);
  } catch (error) {
    await cancelShortcutRecording();
    toast(`Не удалось назначить сочетание: ${error}`);
  }
}
window.addEventListener('keydown', captureShortcutKeydown, true);

// Only handle keys that Windows actually delivers to the focused hub.
window.addEventListener('keydown', event => {
  if (!isDesktop || !navigator.userAgent.includes('Windows') || recordingShortcut || event.defaultPrevented ||
      event.repeat || event.isComposing || event.code !== 'Space' || !event.ctrlKey || event.shiftKey ||
      event.metaKey || event.altKey || settings.shortcuts.quickChat !== 'ctrl+space' ||
      $('.modal-backdrop') || event.target.closest?.('input,textarea,select,[contenteditable]')) return;
  event.preventDefault();
  void openQuickChat();
});

// Capture scroll before a native select opens or a switch receives focus. Some Chromium
// builds can adjust a nested overflow container while committing a form control value.
$('#page-content').addEventListener('pointerdown', event => {
  if (event.target.closest('[data-setting]')) pendingSettingsScrollSnapshot = captureSettingsScroll();
}, true);
$('#page-content').addEventListener('keydown', event => {
  if (event.target.closest('[data-setting]')) pendingSettingsScrollSnapshot = captureSettingsScroll();
}, true);

$('#page-content').addEventListener('click', async (event) => {
  const groupHead = event.target.closest('.setting-group-head');
  if (groupHead) {
    const group = groupHead.closest('.setting-group');
    const open = group.classList.toggle('open');
    groupHead.setAttribute('aria-expanded', String(open));
    if (group.dataset.groupId) settingsGroupStates.set(group.dataset.groupId, open);
    return;
  }
  const settingSwitch = event.target.closest('[data-setting]');
  if (settingSwitch?.classList.contains('switch')) {
    event.stopPropagation();
    const path = settingSwitch.dataset.setting;
    const current = path.startsWith('apps.') ? settings.apps[path.split('.')[1]] : path.startsWith('quickChat.') ? settings.quickChat[path.split('.')[1]] : path.startsWith('microRecord.') ? settings.microRecord[path.split('.')[1]] : settings[path];
    await applySetting(path, !current); return;
  }
  const settingSelect = event.target.closest('select[data-setting],input[data-setting]');
  if (settingSelect) return;
  // microRecord: выбор и открытие пользовательской папки записей.
  if (event.target.closest('#mr-setting-pick')) {
    if (!isDesktop) { toast('Выбор папки доступен в приложении microThings.'); return; }
    try {
      const picked = await invoke('pick_open_paths', { directory: true, multiple: false, title: 'Папка для записей microRecord' });
      const selected = Array.isArray(picked) ? picked[0] : null;
      if (typeof selected === 'string' && selected.trim()) {
        await applySetting('microRecord.recordingsDir', selected.trim());
      }
    } catch (error) { toast(String(error)); }
    return;
  }
  if (event.target.closest('#mr-setting-open')) {
    const dir = String(settings.microRecord?.recordingsDir || '').trim();
    if (!dir) { toast('Папка не выбрана — записи хранятся в папке данных microThings (recordings).'); return; }
    try { await invoke('micromeet_reveal_path', { path: dir }); } catch (error) { toast(String(error)); }
    return;
  }
  // Clicking a mini-app row opens that app's settings. The enable/disable
  // switch is handled above and never navigates away from the dashboard.
  const appLaunch = event.target.closest('[data-app-launch]');
  if (appLaunch) {
    if (appLaunch.dataset.appLaunch === 'chat') {
      settingsSection = 'quick';
      chatSettingsSection = 'behavior';
      navigate('settings');
      return;
    }
    if (appLaunch.dataset.appLaunch === 'capture') {
      settingsSection = 'microRecord';
      microRecordSettingsSection = 'behavior';
      navigate('settings');
      return;
    }
    if (appLaunch.dataset.appLaunch === 'frameSnap') {
      settingsSection = 'frameSnap';
      microSnapSettingsSection = 'behavior';
      navigate('settings');
      return;
    }
    if (appLaunch.dataset.appLaunch === 'microMeet') {
      settingsSection = 'microMeet';
      microMeetSettingsSection = 'connection';
      navigate('settings');
      return;
    }
  }
  const settingsNav = event.target.closest('[data-settings-section]'); if (settingsNav) { settingsSection = settingsNav.dataset.settingsSection; renderPage({ transition: false }); return; }
  const chatSettingsNav = event.target.closest('[data-chat-settings-section]'); if (chatSettingsNav) {
    const nextSection = chatSettingsNav.dataset.chatSettingsSection;
    if (nextSection !== chatSettingsSection) {
      chatSettingsSection = nextSection;
      renderPage({ transition: true, transitionScope: 'chat-settings-content' });
    }
    return;
  }
  const microSnapSettingsNav = event.target.closest('[data-microsnap-settings-section]');
  if (microSnapSettingsNav) {
    const nextSection = microSnapSettingsNav.dataset.microsnapSettingsSection;
    if (nextSection !== microSnapSettingsSection) { microSnapSettingsSection = nextSection; renderPage({ transition: true, transitionScope: 'chat-settings-content' }); }
    return;
  }
  const microRecordSettingsNav = event.target.closest('[data-microrecord-settings-section]');
  if (microRecordSettingsNav) {
    const nextSection = microRecordSettingsNav.dataset.microrecordSettingsSection;
    if (nextSection !== microRecordSettingsSection) {
      microRecordSettingsSection = nextSection;
      renderPage({ transition: true, transitionScope: 'chat-settings-content' });
    }
    return;
  }
  const microMeetSettingsNav = event.target.closest('[data-micromeet-settings-section]');
  if (microMeetSettingsNav) {
    const nextSection = microMeetSettingsNav.dataset.micromeetSettingsSection;
    if (nextSection !== microMeetSettingsSection) {
      microMeetSettingsSection = nextSection;
      renderPage({ transition: true, transitionScope: 'chat-settings-content' });
    }
    return;
  }
  const nav = event.target.closest('[data-page]'); if (nav) { navigate(nav.dataset.page); return; }
  // Launch controls are explicit buttons, separate from the enabled/disabled switch.
  // Clicking the app's icon, name, description or chevron always launches the app;
  // it never navigates to that app's settings page.
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action === 'record-quick-chat-shortcut') { await startShortcutRecording('quickChat'); return; }
  if (action === 'record-micro-record-shortcut') { await startShortcutRecording('microRecord'); return; }
  if (action === 'record-micro-meet-shortcut') { await startShortcutRecording('microMeet'); return; }
  if (action === 'record-micro-dictate-shortcut') { await startShortcutRecording('microDictate'); return; }
  if (action === 'record-micro-snap-shortcut') { await startShortcutRecording('microSnap'); return; }
  if (action === 'cancel-shortcut-recording') { await cancelShortcutRecording(); return; }
  if (action === 'open-shortcuts') { await cancelShortcutRecording({ render: false }); navigate('shortcuts'); return; }
  if (action === 'open-chat') { await openQuickChat(); return; }
  if (action === 'open-capture') { await openMicroRecord(); return; }
  if (action === 'add-provider') { openProviderModal(null, event.target.closest('[data-provider-type]')?.dataset.providerType || 'openai', currentProviderContext()); return; }
  if (action === 'edit-provider') { openProviderModal(providerListOf(currentProviderContext()).find(provider => provider.id === event.target.closest('[data-id]').dataset.id), null, currentProviderContext()); return; }
  if (action === 'remove-provider') { await removeProvider(event.target.closest('[data-id]').dataset.id, currentProviderContext()); return; }
  if (action === 'new-command') { commandModal(); return; }
  if (action === 'edit-command') { commandModal(settings.commands.find(c=>c.id===event.target.closest('[data-id]').dataset.id)); return; }
  if (action === 'delete-command') {
    const id = event.target.closest('[data-id]').dataset.id;
    const command = settings.commands.find(c => c.id === id);
    if (!command || !window.confirm(`Удалить команду «${command.name}»?`)) return;
    settings.commands = settings.commands.filter(c => c.id !== id);
    if (command.preset && !settings.deletedPresetCommands.includes(id)) settings.deletedPresetCommands.push(id);
    await saveSettings(); renderPage(); toast('Команда удалена'); return;
  }
  if (action === 'reset-command') {
    const id=event.target.closest('[data-id]').dataset.id;
    const original=defaultCommands.find(c=>c.id===id);
    const index=settings.commands.findIndex(c=>c.id===id);
    if(original && index>=0) settings.commands[index]=structuredClone(original);
    await saveSettings(); renderPage(); toast('Исходный вариант восстановлен'); return;
  }
  if (action === 'restore-deleted-presets') {
    const restored = defaultCommands.filter(command => settings.deletedPresetCommands.includes(command.id));
    settings.commands.push(...restored.map(command => structuredClone(command)));
    settings.deletedPresetCommands = [];
    await saveSettings(); renderPage(); toast('Предустановленные команды восстановлены'); return;
  }
  if (action === 'close-modal') closeModal();
});
function updateDimPreview(path, value) {
  const control = $(`[data-setting="${path}"]`);
  const output = control?.parentElement.querySelector('output');
  if (output) output.textContent = `${value}%`;
  const preview = $(path === 'microRecord.dimPercent' ? '.microrecord-preview-shade' : '.microsnap-preview-shade');
  preview?.style.setProperty('--dim-alpha', String(value / 100));
  if (path === 'microRecord.dimPercent') preview?.classList.toggle('is-active', value > 0);
}
$('#page-content').addEventListener('input', event => {
  const el = event.target.closest('input[type="range"][data-setting]');
  if (el?.dataset.setting.endsWith('.dimPercent')) updateDimPreview(el.dataset.setting, Number(el.value));
});
$('#page-content').addEventListener('change', async (event) => {
  const el = event.target.closest('[data-setting]'); if (!el) return;
  let value = el.value;
  if (el.type === 'number' || el.type === 'range') value = Math.max(Number(el.min || 0), Math.min(Number(el.max || 9999), Number(value)));
  await applySetting(el.dataset.setting, value);
});
// App launch controls are native buttons, so Enter/Space work without a custom row handler.

function hydrateStaticIcons() {
  document.querySelectorAll('[data-icon]').forEach(node => {
    if (!node.querySelector('svg')) node.innerHTML = icon(node.dataset.icon, 18);
  });
}

async function init() {
  hydrateStaticIcons();
  await loadSettings();
  if (window.__MICROCHAT_SPACE_UNAVAILABLE__ && settings.apps.aiQuickChat && settings.shortcuts.quickChat === 'ctrl+space') {
    toast('Ctrl + Space недоступно. Выбери другое сочетание для microChat в разделе «Горячие клавиши».');
  }
  applyHubTheme();
  // Prewarmed windows have separate storage partitions.
  await broadcastTheme();
  const systemThemeMedia = window.matchMedia?.('(prefers-color-scheme: dark)');
  systemThemeMedia?.addEventListener?.('change', async () => {
    if (settings.themeMode !== 'system') return;
    const previous = settings.darkTheme;
    applyHubTheme();
    updateAppearancePreviewInPlace();
    if (previous !== settings.darkTheme) {
      const saved = await saveSettings();
      if (saved) await broadcastTheme();
    }
  });
  if (isDesktop) {
    // Окно microMeet сохраняет модели напрямую в settings.json. Перезагружаем
    // настройки в память главного окна, иначе его следующее saveSettings()
    // затрёт выбор моделей устаревшим состоянием.
    await listen('micromeet-config-updated', async () => { await loadSettings(); });
    await listenPrivateEvent('navigate-main-to-settings', async event => {
      // microChat can update the preferred model in the shared settings file.
      // Reload before rendering so the default-model checkbox is always current.
      await loadSettings();
      const payload = event.payload;
      if (payload && typeof payload === 'object') {
        settingsSection = payload.settingsSection || 'quick';
        chatSettingsSection = payload.chatSettingsSection || 'behavior';
      } else if (payload === 'quick-models') {
        settingsSection = 'general';
        chatSettingsSection = 'models';
      } else {
        settingsSection = payload || 'quick';
        chatSettingsSection = 'behavior';
      }
      navigate('settings');
    });
  }
  if (isDesktop) {
    try { settings.autostart = Boolean(await invoke('is_autostart_enabled')); }
    catch (error) { console.warn('Не удалось получить состояние автозапуска Windows:', error); }
  }
  renderPage();
}
init();
