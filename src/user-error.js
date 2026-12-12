const MAX_USER_ERROR_LENGTH = 280;

/**
 * Reduce native/provider errors to a bounded message suitable for the UI.
 * Technical diagnostics belong in the local console log, not user-facing toasts.
 */
export function safeUserError(error, fallback = 'Операция не выполнена') {
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : error == null
        ? ''
        : String(error);

  let message = raw.split(/\r?\n/, 1)[0].trim();
  if (!message) return fallback;

  message = message
    // Credentials in common header/config formats.
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [скрыто]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*([:=])\s*([^\s,;]+)/gi, '$1$2[скрыто]')
    // Well-known token prefixes.
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g, '[секрет скрыт]')
    // Remove query strings/fragments that may contain credentials or signed URLs.
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1?[параметры скрыты]')
    // Hide absolute local paths to avoid leaking account names and folder structure.
    .replace(/\b[A-Za-z]:\\(?:[^\s"'<>|]+\\?)+/g, '[локальный путь]')
    .replace(/\\\\[^\\\s]+\\[^\s"'<>]+/g, '[сетевой путь]')
    .replace(/\/(?:Users|home|root|tmp|var|etc|mnt|private|opt)\/[^\s"'<>]+/g, '[локальный путь]')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!message) return fallback;
  return message.length > MAX_USER_ERROR_LENGTH
    ? `${message.slice(0, MAX_USER_ERROR_LENGTH - 1)}…`
    : message;
}
