import { icon, hasIcon } from './ui-icons.js';

// Compatibility adapter: existing tool names/data bindings remain unchanged.
export function setMicroCaptureIcon(target, name) {
  if (!target || !hasIcon(name)) return false;
  target.innerHTML = icon(name, 24).replace('<svg', '<svg class="microcapture-icon-svg"');
  target.dataset.mcIconApplied = name;
  return true;
}
export function applyMicroCaptureIcons(root = document) {
  root.querySelectorAll('[data-mc-icon]').forEach(target => setMicroCaptureIcon(target, target.dataset.mcIcon));
}
