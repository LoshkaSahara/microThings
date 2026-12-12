import { icon } from '../../src/ui-icons.js';
import '../../src/ui-init.js';

document.querySelectorAll('[data-icon]').forEach(node => { node.innerHTML = icon(node.dataset.icon); });
const root = document.documentElement;
document.getElementById('preview-theme').addEventListener('change', event => { root.dataset.theme = event.target.value; });
document.getElementById('preview-app').addEventListener('change', event => { root.dataset.app = event.target.value; });
document.querySelectorAll('[data-preview-tool]').forEach(button => button.addEventListener('click', () => {
  const selected = button.getAttribute('aria-pressed') !== 'true';
  document.querySelectorAll('[data-preview-tool]').forEach(item => item.setAttribute('aria-pressed', String(item === button && selected)));
}));
document.querySelectorAll('.preview-menu button:not(:disabled)').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.preview-menu button').forEach(item => { item.classList.toggle('selected', item === button); item.setAttribute('aria-pressed', String(item === button)); });
}));
document.querySelector('.composer-right .send-button').addEventListener('click', () => { document.getElementById('preview-result').textContent = 'Демонстрационное действие выполнено. Данные не отправляются.'; });
document.getElementById('preview-range').addEventListener('input', event => { document.getElementById('preview-range-value').value = event.target.value; });

const brands = {
  'micro-chat': ['microChat', 'micro_chat_chat_spark'],
  'microthings': ['microThings', 'microthings_mosaic_m'],
  'micro-capture': ['microRecord', 'micro_capture_cam_recorder_play'],
  'micro-snap': ['microSnap', 'micro_screenshot_frame_snap_classic'],
  'micro-meet': ['microMeet', 'micro_meet_dialog'],
};
function updateBrand() {
  const [name, asset] = brands[root.dataset.app];
  document.getElementById('preview-title').textContent = name;
  document.getElementById('preview-brand').src = '../../public/brand/' + asset + '_' + (root.dataset.theme === 'dark' ? 'mocha' : 'latte') + '.svg';
}
for (const id of ['preview-theme', 'preview-app']) document.getElementById(id).addEventListener('change', updateBrand);
