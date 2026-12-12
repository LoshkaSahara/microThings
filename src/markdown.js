const HTML_ESCAPE = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, character => HTML_ESCAPE[character]);
}

function safeLink(rawUrl) {
  const candidate = String(rawUrl || '').trim();
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function renderInlineMarkdown(source) {
  let text = escapeHtml(source);
  const protectedHtml = [];
  const protect = html => {
    const token = `\uE000${protectedHtml.length}\uE001`;
    protectedHtml.push(html);
    return token;
  };

  // Protect code and links before applying emphasis syntax.
  text = text.replace(/`([^`\n]+)`/g, (_, code) => protect(`<code>${code}</code>`));
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, label, rawUrl, title = '') => {
    const href = safeLink(rawUrl);
    if (!href) return label;
    const titleAttribute = title ? ` title="${escapeHtml(title)}"` : '';
    return protect(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttribute}>${label}</a>`);
  });

  text = text
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__(.+?)__/g, '<strong>$1</strong>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    .replace(/_([^_\n]+)_/g, '<em>$1</em>');

  text = text.replace(/  \n/g, '<br>').replace(/\n/g, ' ');
  return text.replace(/\uE000(\d+)\uE001/g, (_, index) => protectedHtml[Number(index)] ?? '');
}

function isUnorderedList(line) { return /^\s*[-*+]\s+/.test(line); }
function isOrderedList(line) { return /^\s*\d+[.)]\s+/.test(line); }
function isBlockStart(lines, index) {
  const line = lines[index] || '';
  return /^\s*(```|~~~)/.test(line) || /^\s{0,3}#{1,6}\s+/.test(line) || /^\s{0,3}>/.test(line) ||
    /^\s{0,3}([-*_]\s*){3,}$/.test(line) || isUnorderedList(line) || isOrderedList(line) ||
    (index + 1 < lines.length && line.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[index + 1]));
}

function splitTableRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(cell => cell.replace(/\\\|/g, '|').trim());
}

function renderTable(lines, start) {
  const headers = splitTableRow(lines[start]);
  const alignments = splitTableRow(lines[start + 1]).map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
  });
  const rows = [];
  let index = start + 2;
  while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
    rows.push(splitTableRow(lines[index]));
    index += 1;
  }
  const cellStyle = column => alignments[column] ? ` style="text-align:${alignments[column]}"` : '';
  const head = headers.map((cell, column) => `<th${cellStyle(column)}>${renderInlineMarkdown(cell)}</th>`).join('');
  const body = rows.map(row => `<tr>${headers.map((_, column) => `<td${cellStyle(column)}>${renderInlineMarkdown(row[column] || '')}</td>`).join('')}</tr>`).join('');
  return { html: `<div class="markdown-table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`, next: index };
}

export function renderMarkdown(markdown = '') {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  const output = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index += 1; continue; }

    const fence = line.match(/^\s{0,3}(```+|~~~+)([\w+-]*)\s*$/);
    if (fence) {
      const marker = fence[1];
      const language = fence[2] ? ` class="language-${escapeHtml(fence[2])}"` : '';
      index += 1;
      const code = [];
      while (index < lines.length && !new RegExp(`^\\s{0,3}${marker[0]}{${marker.length},}\\s*$`).test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      output.push(`<pre><code${language}>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      output.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^\s{0,3}([-*_]\s*){3,}$/.test(line)) {
      output.push('<hr>');
      index += 1;
      continue;
    }

    if (index + 1 < lines.length && line.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[index + 1])) {
      const table = renderTable(lines, index);
      output.push(table.html);
      index = table.next;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s{0,3}>\s?/, ''));
        index += 1;
      }
      output.push(`<blockquote>${renderMarkdown(quote.join('\n'))}</blockquote>`);
      continue;
    }

    if (isUnorderedList(line) || isOrderedList(line)) {
      const ordered = isOrderedList(line);
      const items = [];
      const pattern = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/;
      while (index < lines.length && (ordered ? isOrderedList(lines[index]) : isUnorderedList(lines[index]))) {
        const match = lines[index].match(pattern);
        if (match) {
          const task = match[1].match(/^\[([ xX])\]\s+(.*)$/);
          if (task) {
            const checked = task[1].toLowerCase() === 'x' ? ' checked' : '';
            items.push(`<li class="markdown-task"><input type="checkbox" disabled${checked}><span>${renderInlineMarkdown(task[2])}</span></li>`);
          } else {
            items.push(`<li>${renderInlineMarkdown(match[1])}</li>`);
          }
        }
        index += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      output.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }

    const paragraph = [];
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines, index)) {
      paragraph.push(lines[index]);
      index += 1;
    }
    if (!paragraph.length) {
      output.push(`<p>${renderInlineMarkdown(line)}</p>`);
      index += 1;
    } else {
      output.push(`<p>${renderInlineMarkdown(paragraph.join('\n'))}</p>`);
    }
  }

  return output.join('\n');
}
