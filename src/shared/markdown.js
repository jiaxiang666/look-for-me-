(function initBwkkMarkdown(root) {
  'use strict';

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  function formatInline(escapedText) {
    const codeTokens = [];
    let out = escapedText.replace(/`([^`\n]+)`/g, (_m, code) => {
      const idx = codeTokens.length;
      codeTokens.push('<code>' + code + '</code>');
      return '\u0000CODE' + idx + '\u0000';
    });

    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, urlRaw) => {
      const unescapedUrl = urlRaw
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"');
      const href = safeUrl(unescapedUrl);
      if (!href) return label;
      return (
        '<a href="' +
        escapeHtml(href) +
        '" target="_blank" rel="noopener noreferrer">' +
        label +
        '</a>'
      );
    });

    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');

    out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '');
    return out;
  }

  function isTableDivider(line) {
    return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(line.trim());
  }

  function splitTableRow(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map((cell) => cell.trim());
  }

  function isSpecialBlockStart(lines, idx) {
    const line = lines[idx];
    const trimmed = line.trim();
    if (!trimmed) return true;
    if (/^---+$|^\*\*\*+$/.test(trimmed)) return true;
    if (/^(#{1,6})\s+/.test(line.trimStart())) return true;
    if (trimmed.startsWith('&gt;')) return true;
    if (/^[-*+]\s+/.test(trimmed)) return true;
    if (/^\d+\.\s+/.test(trimmed)) return true;
    if (idx + 1 < lines.length && line.includes('|') && isTableDivider(lines[idx + 1])) return true;
    return false;
  }

  function renderBlocks(escapedBlock) {
    const lines = escapedBlock.split('\n');
    const html = [];
    let i = 0;

    while (i < lines.length) {
      const startI = i;
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      if (/^---+$|^\*\*\*+$/.test(trimmed)) {
        html.push('<hr>');
        i += 1;
        continue;
      }

      const headingMatch = line.trimStart().match(/^(#{1,6})\s+(.*)$/);
      if (headingMatch) {
        const level = Math.min(4, headingMatch[1].length);
        const body = headingMatch[2].trim();
        if (body) {
          html.push('<h' + level + '>' + formatInline(body) + '</h' + level + '>');
        } else {
          html.push('<p>' + formatInline(line) + '</p>');
        }
        i += 1;
        continue;
      }

      if (trimmed.startsWith('&gt;')) {
        const quoteLines = [];
        while (i < lines.length && lines[i].trim().startsWith('&gt;')) {
          quoteLines.push(lines[i].trim().replace(/^&gt;\s?/, ''));
          i += 1;
        }
        html.push('<blockquote>' + quoteLines.map(formatInline).join('<br>') + '</blockquote>');
        continue;
      }

      if (
        i + 1 < lines.length &&
        line.includes('|') &&
        isTableDivider(lines[i + 1])
      ) {
        const headers = splitTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        let table = '<table><thead><tr>';
        for (const h of headers) table += '<th>' + formatInline(h) + '</th>';
        table += '</tr></thead><tbody>';
        for (const row of rows) {
          table += '<tr>';
          for (let c = 0; c < headers.length; c++) {
            table += '<td>' + formatInline(row[c] || '') + '</td>';
          }
          table += '</tr>';
        }
        table += '</tbody></table>';
        html.push(table);
        continue;
      }

      if (/^[-*+]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          items.push('<li>' + formatInline(lines[i].trim().replace(/^[-*+]\s+/, '')) + '</li>');
          i += 1;
        }
        html.push('<ul>' + items.join('') + '</ul>');
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push('<li>' + formatInline(lines[i].trim().replace(/^\d+\.\s+/, '')) + '</li>');
          i += 1;
        }
        html.push('<ol>' + items.join('') + '</ol>');
        continue;
      }

      const paraLines = [];
      while (i < lines.length && !isSpecialBlockStart(lines, i)) {
        paraLines.push(formatInline(lines[i]));
        i += 1;
      }
      if (paraLines.length) {
        html.push('<p>' + paraLines.join('<br>') + '</p>');
      }

      if (i === startI) {
        html.push('<p>' + formatInline(lines[i]) + '</p>');
        i += 1;
      }
    }

    return html.join('');
  }

  function makeCodeBlockHtml(idx, lang, code) {
    const safeLang = escapeHtml(lang || 'text');
    const safeCode = escapeHtml(String(code || '').replace(/\n$/, ''));
    return (
      '<div class="bwkk-code-wrap">' +
      '<div class="bwkk-code-head"><span>' +
      safeLang +
      '</span><button type="button" class="bwkk-copy-code" data-bwkk-copy="' +
      idx +
      '">复制</button></div>' +
      '<pre><code data-bwkk-code-idx="' +
      idx +
      '">' +
      safeCode +
      '</code></pre>' +
      '</div>'
    );
  }

  function renderMarkdown(markdownText) {
    const src = String(markdownText ?? '').replace(/\r\n?/g, '\n');
    if (!src.trim()) return '';

    const codeBlocks = [];
    let withPlaceholders = src.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(makeCodeBlockHtml(idx, lang, code));
      return '\n\u0000BLOCK' + idx + '\u0000\n';
    });

    // Handle trailing unclosed fenced code block during streaming
    withPlaceholders = withPlaceholders.replace(/(^|\n)```([a-zA-Z0-9_+-]*)\n([\s\S]*)$/, (_m, lead, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(makeCodeBlockHtml(idx, lang, code));
      return lead + '\n\u0000BLOCK' + idx + '\u0000\n';
    });

    const parts = withPlaceholders.split(/\u0000BLOCK(\d+)\u0000/);
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 1) {
        out.push(codeBlocks[Number(parts[i])] || '');
      } else if (parts[i]) {
        out.push(renderBlocks(escapeHtml(parts[i])));
      }
    }
    return out.join('');
  }

  root.__BWKK_MD = { renderMarkdown, escapeHtml };
})(typeof globalThis !== 'undefined' ? globalThis : this);
