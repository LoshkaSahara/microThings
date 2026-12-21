// Executed inside the actual Electron renderer and by isolated harness tests.
function auditUI(required) {
  const issues = [];
  const styleOf = element => getComputedStyle(element);
  // Computed opaque sRGB colors on solid action backgrounds only.
  const luminance = rgb => {
    const values = rgb.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
    if (!values) return null;
    const [r,g,b] = values.slice(1).map(channel => {
      const v = Number(channel)/255;
      return v <= 0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4;
    });
    return 0.2126*r + 0.7152*g + 0.0722*b;
  };
  const visible = element => {
    for (let node = element; node; node = node.parentElement) {
      const style = styleOf(node);
      if (node.hidden || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  for (const selector of required) {
    const element = document.querySelector(selector);
    if (!element) { issues.push(`missing ${selector}`); continue; }
    if (!visible(element)) { issues.push(`hidden or zero-sized ${selector}`); continue; }
    const rect = element.getBoundingClientRect();
    if (rect.left < -2 || rect.right > innerWidth + 2) issues.push(`horizontally clipped ${selector}: ${rect.left}..${rect.right}/${innerWidth}`);
  }
  for (const image of document.querySelectorAll('img')) {
    if (visible(image) && (!image.complete || image.naturalWidth === 0)) issues.push(`unloaded image ${image.getAttribute('src')}`);
  }
  for (const icon of document.querySelectorAll('[data-icon]')) {
    if (visible(icon) && !icon.querySelector('svg, img')) issues.push(`unloaded icon ${icon.dataset?.icon || ''}`);
  }
  for (const control of document.querySelectorAll('button,input:not([type=hidden]),select,textarea')) {
    if (!visible(control) || control.classList?.contains('sr-only')) continue;
    const rect = control.getBoundingClientRect();
    // Vertical scrolling is expected; horizontal clipping of controls is not.
    if (rect.top >= innerHeight || rect.bottom <= 0) continue;
    if (rect.left < -2 || rect.right > innerWidth + 2) issues.push(`clipped control ${control.id || control.textContent?.slice(0, 60) || control.tagName}`);
  }
  for (const action of document.querySelectorAll('.send-button,.chat-add-model-button,.nav-item.active,.settings-menu .active,.chat-settings-tab.active,.timeline-tool.is-active,.snap-tool-button.selected,.mm-rw-source-mini.is-active,.mm-record-btn,.mm-tab.active,.mm-meeting-item.active,.finish-button')) {
    if (!visible(action) || action.matches(':disabled,[aria-disabled="true"]')) continue;
    const style = styleOf(action);
    const fg = luminance(style.color), bg = luminance(style.backgroundColor);
    if (fg === null || bg === null) continue;
    const ratio = (Math.max(fg,bg)+0.05)/(Math.min(fg,bg)+0.05);
    if (ratio < (action.innerText.trim() ? 4.5 : 3)) issues.push(`low contrast ${action.className}: ${ratio.toFixed(2)}`);
  }
  for (const label of document.querySelectorAll('#thinking-mode-label, .control-button, .recording-timer, .mm-meeting-list, .mm-window-body')) {
    if (visible(label) && label.scrollWidth > label.clientWidth + 1) issues.push('truncated '+(label.id || label.className));
  }
  for (const toolbar of document.querySelectorAll('.editor-mode #elements-panel')) {
    if (!visible(toolbar)) continue;
    const t = toolbar.getBoundingClientRect();
    for (const part of document.querySelectorAll('.editor-brand, .editor-help')) {
      const p = part.getBoundingClientRect();
      if (visible(part) && p.left < t.right && p.right > t.left && p.top < t.bottom && p.bottom > t.top) issues.push('toolbar overlaps '+part.className);
    }
  }
  for (const body of document.querySelectorAll('.mm-window-body:has(.mm-list-empty):has(.mm-empty-state)')) {
    if (body.scrollHeight > body.clientHeight + 1) issues.push('empty meeting workspace overflows');
  }
  if (!styleOf(document.documentElement).getPropertyValue('--ui-bg').trim()) issues.push('design tokens not loaded');
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 2) issues.push('document horizontal overflow');
  issues.push(...(window.__ciErrors || []));
  return { issues, theme: document.documentElement.dataset.theme, width: innerWidth, height: innerHeight };
}
