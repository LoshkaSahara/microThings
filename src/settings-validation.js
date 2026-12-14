const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const boundedString = (value, maxLength, fallback = '') => {
  if (typeof value !== 'string') return fallback;
  const normalized = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return normalized.length > maxLength ? normalized.slice(0, maxLength) : normalized;
};
const boundedInteger = (value, min, max, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.round(number))) : fallback;
};
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const SAFE_PROVIDER_ID = /^[A-Za-z0-9_-]{1,100}$/;
const PROVIDER_TYPES = new Set(['openai', 'claude', 'openai-format', 'ollama', 'lm-studio']);
const COMMAND_SCOPES = new Set(['context', 'message', 'both']);
const PRESET_COMMAND_IDS = new Set(['simple', 'longer', 'proofread', 'rewrite', 'summary', 'translate']);

export function sanitizeCommandList(value, fallback = []) {
  if (!Array.isArray(value)) return structuredClone(fallback);
  const seen = new Set();
  const result = [];
  for (const item of value.slice(0, 100)) {
    if (!isRecord(item)) continue;
    const id = boundedString(item.id, 100);
    const name = boundedString(item.name, 120);
    const prompt = boundedString(item.prompt, 12_000);
    if (!SAFE_ID.test(id) || !name.trim() || !prompt.trim() || seen.has(id)) continue;
    seen.add(id);
    result.push({
      id,
      name,
      prompt,
      scope: COMMAND_SCOPES.has(item.scope) ? item.scope : 'context',
      preset: PRESET_COMMAND_IDS.has(id) && item.preset === true,
      customized: item.customized === true,
    });
  }
  return result;
}

export function sanitizeProviderList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const item of value.slice(0, 200)) {
    if (!isRecord(item)) continue;
    const id = boundedString(item.id, 100);
    const type = item.type;
    if (!SAFE_PROVIDER_ID.test(id) || seen.has(id) || !PROVIDER_TYPES.has(type)) continue;
    seen.add(id);
    const models = [];
    const modelIds = new Set();
    if (Array.isArray(item.models)) {
      for (const model of item.models.slice(0, 200)) {
        const source = typeof model === 'string' ? { id: model, enabled: true } : model;
        if (!isRecord(source)) continue;
        const modelId = boundedString(source.id, 200);
        if (!modelId || modelIds.has(modelId)) continue;
        modelIds.add(modelId);
        models.push({
          id: modelId,
          enabled: source.enabled !== false,
          source: source.source === 'legacy' ? 'legacy' : 'manual',
        });
      }
    }
    result.push({
      id,
      type,
      name: boundedString(item.name, 60, type).trim() || type,
      baseUrl: boundedString(item.baseUrl, 2048),
      hasApiKey: item.hasApiKey === true,
      models,
      lastTestSucceeded: typeof item.lastTestSucceeded === 'boolean' ? item.lastTestSucceeded : null,
      lastTestMessage: boundedString(item.lastTestMessage, 500),
    });
  }
  return result;
}

export function sanitizeQuickChatSettings(value, defaults = {}) {
  const source = isRecord(value) ? value : {};
  const safeDefaults = isRecord(defaults) ? defaults : {};
  const defaultShortcuts = isRecord(safeDefaults.shortcuts) ? safeDefaults.shortcuts : {};
  const reasoningModes = {};
  if (isRecord(source.reasoningModes)) {
    for (const [key, mode] of Object.entries(source.reasoningModes).slice(0, 200)) {
      const safeKey = boundedString(key, 320);
      if (safeKey && /^[A-Za-z0-9][A-Za-z0-9._:/+\-]{0,319}$/.test(safeKey) && ['auto', 'on', 'off', 'default', 'low', 'medium', 'high', 'xhigh'].includes(mode)) {
        reasoningModes[safeKey] = mode;
      }
    }
  }
  return {
    hotkey: boundedString(source.hotkey, 64, safeDefaults.hotkey || defaultShortcuts.quickChat || 'ctrl+space'),
    openAtCursor: typeof source.openAtCursor === 'boolean' ? source.openAtCursor : (typeof safeDefaults.openAtCursor === 'boolean' ? safeDefaults.openAtCursor : true),
    freshConversation: typeof source.freshConversation === 'boolean' ? source.freshConversation : (typeof safeDefaults.freshConversation === 'boolean' ? safeDefaults.freshConversation : true),
    captureSelection: typeof source.captureSelection === 'boolean' ? source.captureSelection : (typeof safeDefaults.captureSelection === 'boolean' ? safeDefaults.captureSelection : true),
    acceptFiles: typeof source.acceptFiles === 'boolean' ? source.acceptFiles : (typeof safeDefaults.acceptFiles === 'boolean' ? safeDefaults.acceptFiles : true),
    theme: ['system', 'light', 'dark'].includes(source.theme) ? source.theme : 'system',
    width: boundedInteger(source.width, 620, 900, Number.isFinite(safeDefaults.width) ? safeDefaults.width : 720),
    height: boundedInteger(source.height, 380, 900, Number.isFinite(safeDefaults.height) ? safeDefaults.height : 560),
    enterToSend: typeof source.enterToSend === 'boolean' ? source.enterToSend : (typeof safeDefaults.enterToSend === 'boolean' ? safeDefaults.enterToSend : true),
    defaultModel: boundedString(source.defaultModel, 512),
    systemPrompt: boundedString(source.systemPrompt, 3000),
    reasoningModes,
  };
}

export function sanitizeSettingsForMain(incoming, defaults = {}) {
  const source = isRecord(incoming) ? incoming : {};
  const safeDefaults = isRecord(defaults) ? defaults : {};
  const defaultApps = isRecord(safeDefaults.apps) ? safeDefaults.apps : {};
  const defaultShortcuts = isRecord(safeDefaults.shortcuts) ? safeDefaults.shortcuts : {};
  const defaultMicroRecord = isRecord(safeDefaults.microRecord) ? safeDefaults.microRecord : {};
  const apps = isRecord(source.apps) ? source.apps : {};
  const shortcuts = isRecord(source.shortcuts) ? source.shortcuts : {};
  const microRecord = isRecord(source.microRecord) ? source.microRecord : {};
  const deletedPresetCommands = Array.isArray(source.deletedPresetCommands)
    ? [...new Set(source.deletedPresetCommands.filter(id => typeof id === 'string' && PRESET_COMMAND_IDS.has(id)))]
    : [];
  return {
    themeMode: ['system', 'light', 'dark'].includes(source.themeMode) ? source.themeMode : undefined,
    darkTheme: typeof source.darkTheme === 'boolean' ? source.darkTheme : undefined,
    autostart: typeof source.autostart === 'boolean' ? source.autostart : typeof safeDefaults.autostart === 'boolean' ? safeDefaults.autostart : false,
    showTray: typeof source.showTray === 'boolean' ? source.showTray : typeof safeDefaults.showTray === 'boolean' ? safeDefaults.showTray : true,
    logLevel: ['errors', 'normal', 'verbose', 'debug'].includes(source.logLevel) ? source.logLevel : 'normal',
    apps: {
      aiQuickChat: typeof apps.aiQuickChat === 'boolean' ? apps.aiQuickChat : defaultApps.aiQuickChat !== false,
      microRecord: typeof apps.microRecord === 'boolean' ? apps.microRecord : apps.screenCapture === true,
    },
    shortcuts: {
      quickChat: boundedString(shortcuts.quickChat, 64, (typeof defaultShortcuts.quickChat === 'string' ? defaultShortcuts.quickChat : 'ctrl+space')),
      microRecord: boundedString(shortcuts.microRecord || shortcuts.screenCapture, 64, (typeof defaultShortcuts.microRecord === 'string' ? defaultShortcuts.microRecord : 'ctrl+shift+f12')),
    },
    microRecord: {
      systemAudio: typeof microRecord.systemAudio === 'boolean' ? microRecord.systemAudio : defaultMicroRecord.systemAudio !== false,
      microphoneAudio: typeof microRecord.microphoneAudio === 'boolean' ? microRecord.microphoneAudio : defaultMicroRecord.microphoneAudio === true,
      dimScreen: typeof microRecord.dimScreen === 'boolean' ? microRecord.dimScreen : defaultMicroRecord.dimScreen !== false,
    },
    quickChat: sanitizeQuickChatSettings(source.quickChat, safeDefaults.quickChat),
    providers: sanitizeProviderList(source.providers),
    commands: sanitizeCommandList(source.commands, Array.isArray(safeDefaults.commands) ? safeDefaults.commands : []),
    deletedPresetCommands,
  };
}

export function sanitizeSettingsForChat(incoming, defaults = {}) {
  const source = isRecord(incoming) ? incoming : {};
  const safeDefaults = isRecord(defaults) ? defaults : {};
  const defaultShortcuts = isRecord(safeDefaults.shortcuts) ? safeDefaults.shortcuts : {};
  return {
    themeMode: ['system', 'light', 'dark'].includes(source.themeMode)
      ? source.themeMode
      : (typeof source.darkTheme === 'boolean' ? (source.darkTheme ? 'dark' : 'light') : 'system'),
    darkTheme: source.darkTheme === true,
    commands: sanitizeCommandList(source.commands, Array.isArray(safeDefaults.commands) ? safeDefaults.commands : []),
    providers: sanitizeProviderList(source.providers),
    shortcuts: {
      quickChat: boundedString(source.shortcuts?.quickChat || source.quickChat?.hotkey, 64, (typeof defaultShortcuts.quickChat === 'string' ? defaultShortcuts.quickChat : 'ctrl+space')),
    },
    quickChat: sanitizeQuickChatSettings(source.quickChat, safeDefaults.quickChat),
  };
}

// Persist integer percentages; retain the old toggle's 0/72 default.
export function normalizeDimPercent(value, fallback = 42) {
  return Number.isInteger(value) ? Math.min(100, Math.max(0, value)) : fallback;
}
