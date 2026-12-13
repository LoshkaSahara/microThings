import { listen } from './desktop.js';

// Only the main process can deliver private events to the designated window.
export function listenPrivateEvent(event, handler) {
  return listen('microthings-private:' + event, handler);
}
