export const TOOLTIP_DELAY = 400;

export function rangePercent(value, min = 0, max = 100) {
  const [v, low, high] = [value, min, max].map(Number);
  return Number.isFinite(v) && Number.isFinite(low) && Number.isFinite(high) && high > low
    ? Math.max(0, Math.min(100, (v - low) / (high - low) * 100)) : 0;
}

// Color only. Existing range handlers and values remain owned by the app.
export function installRangeAppearance(doc = document, win = window) {
  let frame = null;
  function refresh() {
    frame = null;
    doc.querySelectorAll('#snap-root .pslider input[type="range"]').forEach(input => {
      input.style.setProperty('--ui-range-progress', `${rangePercent(input.value, input.min || 0, input.max || 100)}%`);
    });
  }
  function schedule() { if (frame === null) frame = win.requestAnimationFrame(refresh); }
  const events = ['input', 'change', 'pointerup', 'keyup', 'focusin'];
  events.forEach(event => doc.addEventListener(event, schedule, true));
  refresh();
  return () => { if (frame !== null) win.cancelAnimationFrame(frame); events.forEach(event => doc.removeEventListener(event,schedule,true)); };
}

export function tooltipPosition(anchor, size, viewport) {
  const gap = 4;
  const left = Math.max(gap, Math.min((anchor.left + anchor.right - size.width) / 2, viewport.width - size.width - gap));
  const below = anchor.bottom + gap;
  const top = below + size.height <= viewport.height - gap ? below : Math.max(gap, anchor.top - size.height - gap);
  return {left, top};
}

// Presentation only: one tooltip and timer per window; no action/focus interception.
export function installTooltips(doc = document, win = window, scheduler = win) {
  let target = null;
  let originalTitle = null;
  let timer = null;
  let tip = null;
  let describedBy = null;
  let tooltipId = 'microthings-ui-tooltip';
  while (doc.getElementById(tooltipId)) tooltipId += '-ui';
  function hide() {
    if (timer !== null) scheduler.clearTimeout(timer);
    timer = null;
    if (target) {
      // Respect dynamic titles (pause/play, keys, volume) changed by the app.
      if (!target.hasAttribute('title') && originalTitle !== null) target.setAttribute('title', originalTitle);
      if (describedBy === null) target.removeAttribute('aria-describedby');
      else target.setAttribute('aria-describedby', describedBy);
    }
    tip?.remove(); tip = null; target = null; originalTitle = null; describedBy = null;
  }
  function enter(event) {
    const node = event.target?.closest?.('[title]');
    if (!node || node === target || node.matches(':disabled, [aria-disabled="true"]') || node.hasAttribute('data-tauri-drag-region')) return;
    hide();
    const title = node.getAttribute('title');
    if (!title?.trim()) return;
    target = node; originalTitle = title; describedBy = node.getAttribute('aria-describedby');
    node.removeAttribute('title');
    timer = scheduler.setTimeout(() => {
      timer = null;
      if (!target?.isConnected || target.matches(':disabled, [aria-disabled="true"]')) { hide(); return; }
      tip = doc.createElement('div'); tip.id = tooltipId; tip.className = 'ui-tooltip';
      tip.setAttribute('role', 'tooltip');
      tip.textContent = target.getAttribute('title') || originalTitle;
      tip.style.maxWidth = `${Math.max(1, win.innerWidth - 8)}px`;
      tip.style.maxHeight = `${Math.max(1, win.innerHeight - 8)}px`;
      // Popover top layer keeps the tooltip visible above existing modal dialogs.
      tip.setAttribute('popover', 'manual'); doc.body.appendChild(tip);
      if (typeof tip.showPopover === 'function') { try { tip.showPopover(); } catch { /* Older WebKit uses fixed fallback. */ } }
      const box = tip.getBoundingClientRect();
      const position = tooltipPosition(target.getBoundingClientRect(), box, {width:win.innerWidth,height:win.innerHeight});
      tip.style.left = `${position.left}px`; tip.style.top = `${position.top}px`;
      target.setAttribute('aria-describedby', [describedBy, tooltipId].filter(Boolean).join(' '));
    }, TOOLTIP_DELAY);
  }
  function leave(event) {
    if (target && !target.contains(event.relatedTarget)) hide();
  }
  function key(event) { if (event.key === 'Escape') hide(); }
  const subscriptions = [[doc,'pointerover',enter],[doc,'focusin',enter],[doc,'pointerout',leave],[doc,'focusout',leave],[doc,'pointerdown',hide],[doc,'keydown',key],[doc,'scroll',hide],[win,'resize',hide],[win,'blur',hide],[win,'pagehide',hide]];
  subscriptions.forEach(([surface, event, handler]) => surface.addEventListener(event, handler, true));
  return () => { hide(); subscriptions.forEach(([surface, event, handler]) => surface.removeEventListener(event, handler, true)); };
}

