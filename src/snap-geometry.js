// Region coordinates are CSS pixels; annotation coordinates are source pixels.
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
export function resizeRegion(rect, handle, dx, dy, screenWidth, screenHeight, minimum = 5) {
  let { left, top } = rect;
  let right = left + rect.width, bottom = top + rect.height;
  if (handle.includes('w')) left = clamp(left + dx, 0, right - minimum);
  if (handle.includes('e')) right = clamp(right + dx, left + minimum, screenWidth);
  if (handle.includes('n')) top = clamp(top + dy, 0, bottom - minimum);
  if (handle.includes('s')) bottom = clamp(bottom + dy, top + minimum, screenHeight);
  return { left, top, width: right - left, height: bottom - top };
}
export function translateAnnotation(item, dx, dy) {
  const next = { ...item };
  for (const key of ['x', 'x1', 'x2', 'tailX', 'tailBendX']) if (Number.isFinite(item[key])) next[key] = item[key] + dx;
  for (const key of ['y', 'y1', 'y2', 'tailY', 'tailBendY']) if (Number.isFinite(item[key])) next[key] = item[key] + dy;
  if (Array.isArray(item.points)) next.points = item.points.map(point => ({ ...point, x: point.x + dx, y: point.y + dy }));
  return next;
}
export function boundedScreenRect(start, end, width, height) {
  const x1 = clamp(start.x, 0, width), x2 = clamp(end.x, 0, width);
  const y1 = clamp(start.y, 0, height), y2 = clamp(end.y, 0, height);
  return { left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
}

// Segment hit-testing works for horizontal, vertical, diagonal and zero-length segments.
export function distanceToSegment(point, item) {
  const dx = item.x2 - item.x1, dy = item.y2 - item.y1;
  const t = clamp(((point.x - item.x1) * dx + (point.y - item.y1) * dy) / (dx * dx + dy * dy || 1), 0, 1);
  return Math.hypot(point.x - (item.x1 + t * dx), point.y - (item.y1 + t * dy));
}

export function strokeSegment(context, item) {
  context.beginPath();
  context.moveTo(item.x1, item.y1);
  context.lineTo(item.x2, item.y2);
  context.stroke();
}
