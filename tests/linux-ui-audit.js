// Executed inside the actual WebKitGTK WebView and by isolated harness tests.
function auditUI(required) {
  const issues = [];
  const styleOf = element => getComputedStyle(element);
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
  if (!styleOf(document.documentElement).getPropertyValue('--ui-bg').trim()) issues.push('design tokens not loaded');
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 2) issues.push('document horizontal overflow');
  issues.push(...(window.__ciErrors || []));
  return { issues, theme: document.documentElement.dataset.theme, width: innerWidth, height: innerHeight };
}
