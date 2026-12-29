/**
 * Zero-dependency, strictly XSS-safe Markdown renderer for offline runbook documentation.
 * - Escapes all raw HTML before formatting (no script/iframe/event-handler injection).
 * - Only allows https:, http:, and mailto: links (all external links get noopener noreferrer).
 * - Supports headings, paragraphs, bold/italic/strike, inline code, fenced code blocks with
 *   copy headers, GFM tables, blockquotes, ordered/unordered/task lists, and horizontal rules.
 */

export function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sanitizeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) {
    // Reject control characters or whitespace inside href
    if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return null;
    return trimmed;
  }
  return null;
}

function formatInline(raw: string): string {
  const codeTokens: string[] = [];
  // 1. Protect inline code spans before escaping / emphasis
  let working = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });

  // 2. Escape all HTML so raw tags can never execute
  working = escapeHtml(working);

  // 3. Protect Markdown links [text](url)
  const linkTokens: string[] = [];
  working = working.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, rawHref: string) => {
    const unescapedHref = rawHref.replaceAll('&amp;', '&');
    const safe = sanitizeHref(unescapedHref);
    if (!safe) {
      return `${label} (${rawHref})`;
    }
    const idx = linkTokens.length;
    linkTokens.push(
      `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`,
    );
    return `\u0000LINK_${idx}\u0000`;
  });

  // 4. Auto-link bare http(s) URLs
  working = working.replace(
    /(^|[\s(（【])(https?:\/\/[^\s<>"'）)\]]+)/g,
    (_m, lead: string, rawUrl: string) => {
      let url = rawUrl;
      let trailing = '';
      while (/[.,;:!?。，；：！？]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      const unescaped = url.replaceAll('&amp;', '&');
      const safe = sanitizeHref(unescaped);
      if (!safe) return `${lead}${rawUrl}`;
      const idx = linkTokens.length;
      linkTokens.push(
        `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${escapeHtml(safe)}</a>`,
      );
      return `${lead}\u0000LINK_${idx}\u0000${trailing}`;
    },
  );

  // 5. Bold, italic, strikethrough
  working = working
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__(.+?)__/g, '<strong>$1</strong>')
    .replace(/~~(.+?)~~/g, '<del>$1</del>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

  // 6. Restore link & code placeholders
  working = working.replace(/\u0000LINK_(\d+)\u0000/g, (_m, idx: string) => linkTokens[Number(idx)] ?? '');
  working = working.replace(/\u0000CODE_(\d+)\u0000/g, (_m, idx: string) => codeTokens[Number(idx)] ?? '');
  return working;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function parseTableAlignments(line: string): Array<'left' | 'center' | 'right'> | null {
  if (!line.includes('|') && !/^\s*:?-{3,}:?\s*$/.test(line)) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns: Array<'left' | 'center' | 'right'> = [];
  for (const c of cells) {
    if (!/^:?-{3,}:?$/.test(c)) return null;
    if (c.startsWith(':') && c.endsWith(':')) aligns.push('center');
    else if (c.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx] ?? '';
  if (!line.trim()) return true;
  if (/^(```|~~~)/.test(line.trim())) return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(line.trim())) return true;
  if (/^>\s?/.test(line)) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  if (line.includes('|') && idx + 1 < lines.length && parseTableAlignments(lines[idx + 1] ?? '') !== null) {
    return true;
  }
  return false;
}

function renderBlocks(lines: string[], depth = 0): string {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 1. Fenced code block
    const fenceMatch = /^(```|~~~)\s*([^\s`~]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const rawLang = fenceMatch[2] ?? '';
      const lang = /^[a-zA-Z0-9_+#.-]{1,24}$/.test(rawLang) ? rawLang : '';
      i++;
      const codeLines: string[] = [];
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(fence)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++; // consume closing fence
      const langBadge = lang
        ? `<span class="md-code-lang">${escapeHtml(lang)}</span>`
        : '<span class="md-code-lang">code</span>';
      out.push(
        `<div class="md-code-block"><div class="md-code-head">${langBadge}<button type="button" class="md-code-copy" data-md-copy>复制</button></div><pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`,
      );
      continue;
    }

    // 2. Headings (# .. ######)
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      out.push(`<h${level}>${formatInline(headingMatch[2]!)}</h${level}>`);
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (/^(\*{3,}|-{3,}|_{3,})\s*$/.test(trimmed)) {
      out.push('<hr />');
      i++;
      continue;
    }

    // 4. Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i] ?? '')) {
        quoteLines.push((lines[i] ?? '').replace(/^>\s?/, ''));
        i++;
      }
      const inner = depth < 4 ? renderBlocks(quoteLines, depth + 1) : `<p>${formatInline(quoteLines.join(' '))}</p>`;
      out.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    // 5. GFM Table
    if (line.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableAlignments(lines[i + 1] ?? '');
      if (aligns) {
        const headers = splitTableRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length) {
          const rowLine = lines[i] ?? '';
          if (!rowLine.trim() || !rowLine.includes('|')) break;
          rows.push(splitTableRow(rowLine));
          i++;
        }
        const thead = headers
          .map((cell, idx) => {
            const align = aligns[idx] ?? 'left';
            return `<th style="text-align:${align}">${formatInline(cell)}</th>`;
          })
          .join('');
        const tbody = rows
          .map(
            (r) =>
              `<tr>${headers
                .map((_, idx) => {
                  const align = aligns[idx] ?? 'left';
                  return `<td style="text-align:${align}">${formatInline(r[idx] ?? '')}</td>`;
                })
                .join('')}</tr>`,
          )
          .join('');
        out.push(`<div class="md-table-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
        continue;
      }
    }

    // 6. Unordered list (including task checklists)
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? '')) {
        const content = (lines[i] ?? '').replace(/^\s*[-*+]\s+/, '');
        const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
        if (task) {
          const checked = task[1]!.toLowerCase() === 'x';
          items.push(
            `<li class="md-task-item"><span class="md-task-box${checked ? ' is-checked' : ''}" aria-hidden="true">${checked ? '✓' : ''}</span><span>${formatInline(task[2]!)}</span></li>`,
          );
        } else {
          items.push(`<li>${formatInline(content)}</li>`);
        }
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // 7. Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        const content = (lines[i] ?? '').replace(/^\s*\d+\.\s+/, '');
        items.push(`<li>${formatInline(content)}</li>`);
        i++;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // 8. Paragraph
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]!);
      i++;
    }
    out.push(`<p>${paraLines.map((pl) => formatInline(pl)).join('<br />')}</p>`);
  }

  return out.join('\n');
}

export function renderSafeMarkdown(markdown: string): string {
  const normalized = (markdown ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  return renderBlocks(normalized.split('\n'));
}
