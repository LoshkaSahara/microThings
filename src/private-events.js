// Sensitive native events are dispatched only inside their destination webview.
// Tauri's global event bus is reserved for non-sensitive notifications.
export function listenPrivateEvent(event, handler) {
  const name = `microthings-private:${event}`;
  const listener = ({ detail }) => handler({ payload: detail });
  window.addEventListener(name, listener);
  return Promise.resolve(() => window.removeEventListener(name, listener));
}
