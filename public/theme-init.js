/* Synchronous theme bootstrap: loaded before stylesheets to avoid a wrong-theme flash. */
(() => {
  const root = document.documentElement;
  const app = root.dataset.app || 'microthings';
  const validMode = value => ['system', 'light', 'dark'].includes(value);
  const readCache = () => {
    try { return JSON.parse(localStorage.getItem('utility-hub-theme-cache') || '{}'); }
    catch { return {}; }
  };
  const cache = readCache();
  const cachedGlobalMode = validMode(cache.themeMode)
    ? cache.themeMode
    : (typeof cache.darkTheme === 'boolean' ? (cache.darkTheme ? 'dark' : 'light') : 'system');
  const injectedGlobalMode = window.__UTILITY_HUB_THEME_MODE__ || window.__MICROCAPTURE_THEME_MODE__ || window.__MICROMEET_THEME_MODE__;
  let globalMode = validMode(injectedGlobalMode) ? injectedGlobalMode : cachedGlobalMode;
  let chatMode = validMode(window.__UTILITY_HUB_CHAT_THEME__)
    ? window.__UTILITY_HUB_CHAT_THEME__
    : (validMode(cache.quickChatTheme) ? cache.quickChatTheme : 'system');

  if (app === 'micro-chat' && validMode(window.__UTILITY_HUB_INITIAL_THEME__)) {
    // Rust provides the effective first-paint theme; the cached preference remains authoritative afterwards.
    const firstPaintMode = window.__UTILITY_HUB_INITIAL_THEME__;
    if (!validMode(injectedGlobalMode) && !validMode(cache.themeMode) && !validMode(cache.quickChatTheme)) {
      globalMode = firstPaintMode;
    }
  }
  if (app === 'micro-capture' && !validMode(injectedGlobalMode) && validMode(window.__MICROCAPTURE_INITIAL_THEME__)) {
    // Backward compatibility with older native windows that injected only an effective theme.
    globalMode = window.__MICROCAPTURE_INITIAL_THEME__;
  }

  const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const resolveDark = mode => mode === 'dark' || (mode === 'system' && Boolean(media?.matches));
  const preferredMode = () => app === 'micro-chat' && chatMode !== 'system' ? chatMode : globalMode;
  const apply = () => {
    const mode = preferredMode();
    const dark = resolveDark(mode);
    root.dataset.theme = dark ? 'dark' : 'light';
    root.style.colorScheme = dark ? 'dark' : 'light';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? '#1E1E2E' : '#EFF1F5';
    const favicon = document.querySelector('link[data-theme-icons]');
    if (favicon) {
      const nextIcon = dark ? favicon.dataset.dark : favicon.dataset.light;
      if (nextIcon) favicon.href = nextIcon;
    }
  };

  window.__MICROTHINGS_APPLY_THEME__ = apply;
  window.__MICROTHINGS_GET_THEME_MODE__ = () => globalMode;
  window.__MICROTHINGS_SET_THEME_MODE__ = mode => {
    if (!validMode(mode)) return;
    globalMode = mode;
    apply();
  };
  window.__MICROTHINGS_SET_CHAT_THEME__ = mode => {
    if (!validMode(mode)) return;
    chatMode = mode;
    apply();
  };
  apply();
  media?.addEventListener?.('change', () => {
    if (globalMode === 'system' && (app !== 'micro-chat' || chatMode === 'system')) apply();
  });
})();
