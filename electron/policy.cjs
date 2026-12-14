'use strict';

const { open, readFile } = require('node:fs/promises');
const { join, extname } = require('node:path');
const { Readable } = require('node:stream');

const origin = 'microthings://app';
const pages = new Map([
  ['main', 'index.html'], ['quick-chat', 'chat.html'], ['micro-capture', 'microcapture.html'],
  ['micro-meet', 'micromeet.html'], ['micro-meet-recorder', 'micromeet-recorder.html'],
  ['micro-dictate', 'dictate.html'], ['capture-controls', 'capture-controls.html'],
]);
const isOverlay = label => /^capture-overlay(?:-|$)/.test(label);
const isSnap = label => /^micro-snap-(?:editor$|overlay(?:-|$))/.test(label);

function pageFor(label) {
  if (isOverlay(label)) return 'capture-overlay.html';
  if (isSnap(label)) return 'micro-snap.html';
  if (!pages.has(label)) throw new Error('Неизвестная роль окна');
  return pages.get(label);
}

function checkSender(record, event) {
  if (!record || record.win.isDestroyed() || event.sender !== record.win.webContents ||
      !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== origin + '/' + pageFor(record.label)) {
    throw new Error('Недопустимый источник IPC');
  }
  return record;
}

function recipients(label, event) {
  if (label === 'main' && event === 'utility-hub-theme-changed') return () => true;
  if (label === 'main' && event === 'ai-providers-updated') return target => ['quick-chat', 'micro-meet'].includes(target);
  if (label === 'micro-meet' && event === 'micromeet-config-updated') return target => target === 'main';
  if (isOverlay(label) && event === 'capture-audio-options-changed') return isOverlay;
  throw new Error('Событие недоступно из этого окна');
}

// Grants are derived exclusively from trusted backend replies, never renderer input.
// Each role uses its own session. Closing the window revokes all its grants.
function grantMedia(record, payload) {
  if (!payload) return;
  const paths = [];
  if (record.label === 'micro-capture') {
    paths.push(payload.path, ...(payload.audioTracks || []).map(track => track.path));
  } else if (record.label === 'micro-meet') {
    paths.push(...(payload.tracks || []).map(track => track.path));
  }
  for (const path of paths) {
    if (typeof path !== 'string' || !/\.(?:wav|mp4|webm)$/i.test(path)) continue;
    record.media.add(path);
    if (record.media.size > 64) record.media.delete(record.media.values().next().value);
  }
}

function byteRange(range, size) {
  if (!range) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

async function serveMedia(request, record, path, backend) {
  if (!record.media.has(path)) return new Response(null, { status: 403 });
  const canonical = await backend.system('media', { label: record.label, path });
  if (!record.media.has(path)) return new Response(null, { status: 403 });
  const file = await open(canonical, 'r');
  let stream;
  try {
    const { size } = await file.stat();
    const range = request.headers.get('range');
    const bounds = byteRange(range, size);
    if (!bounds) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    const { start, end } = bounds;
    const headers = {
      'Content-Length': String(end - start + 1), 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes',
      'Content-Type': /\.wav$/i.test(path) ? 'audio/wav' : /\.webm$/i.test(path) ? 'video/webm' : 'video/mp4',
      'X-Content-Type-Options': 'nosniff',
    };
    if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
    if (request.method !== 'HEAD' && size) stream = file.createReadStream({ start, end });
    // Explicit byte accounting prevents a large video from being queued as thousands of chunks.
    const body = stream ? Readable.toWeb(stream, { strategy: { highWaterMark: 256 * 1024, size: chunk => chunk.byteLength } }) : null;
    return new Response(body, { status: range ? 206 : 200, headers });
  } finally {
    if (!stream) await file.close();
  }
}

const csp = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
  "img-src 'self' data: blob:", "media-src 'self' blob:", "connect-src 'self'", "object-src 'none'",
  "frame-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');
const mime = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.png': 'image/png', '.svg': 'image/svg+xml',
}));

async function serve(request, dist, record, backend) {
  const url = new URL(request.url);
  if (!['GET', 'HEAD'].includes(request.method) || url.protocol !== 'microthings:' || url.host !== 'app' ||
      url.username || url.password) return new Response(null, { status: 403 });
  try {
    if (url.pathname === '/media') return await serveMedia(request, record, url.searchParams.get('path'), backend);
    const name = url.pathname.slice(1);
    const type = mime.get(extname(name));
    if (!type || !(name === pageFor(record.label) || name === 'theme-init.js' ||
        /^(assets|brand)\/[\w.-]+\.(js|css|woff2|svg|png)$/.test(name))) {
      return new Response(null, { status: 403 });
    }
    const body = await readFile(join(dist, name));
    return new Response(request.method === 'HEAD' ? null : body, { headers: {
      'Content-Type': type, 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff',
    } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

module.exports = { origin, pageFor, isSnap, checkSender, recipients, grantMedia, byteRange, serve };
