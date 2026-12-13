const desktop = globalThis.microThings;
export const isDesktop = Boolean(desktop);
let nextChannel = 0;

export async function invoke(command, args) {
  if (!desktop) throw new Error('Запусти настольное приложение microThings.');
  if (command !== 'generate_ai_response_stream') return desktop.invoke(command, args);
  const channel = ++nextChannel;
  const unsubscribe = desktop.listen('channel:' + channel, args.onEvent);
  try {
    return await desktop.invoke(command, { ...args, onEvent: channel });
  } finally {
    unsubscribe();
  }
}

export async function emit(name, payload) {
  return desktop.emit(name, payload);
}

export async function listen(name, callback) {
  return desktop.listen(name, payload => callback({ payload }));
}

export function convertFileSrc(path) {
  return 'microthings://app/media?path=' + encodeURIComponent(path);
}

// Electron handles the outer resize border. Preserve the existing custom
// bottom-right grips inside the editor and chat windows as well.
export function startResize(event) {
  const grip = event.currentTarget;
  const width = window.innerWidth;
  const height = window.innerHeight;
  const { screenX, screenY, pointerId } = event;
  grip.setPointerCapture(pointerId);
  let frame;
  function move(next) {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const w = Math.max(1, Math.round(width + next.screenX - screenX));
      const h = Math.max(1, Math.round(height + next.screenY - screenY));
      desktop.setSize(w, h).catch(() => {});
    });
  }
  grip.addEventListener('pointermove', move);
  grip.addEventListener('lostpointercapture', () => grip.removeEventListener('pointermove', move), { once: true });
}
