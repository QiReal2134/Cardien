import { extractPlainExcerpt, sanitizeUrl } from '@web/utils/text';

/** Offsets use UTF-16 code units, just like textarea selectionStart and maxlength. */
export interface Edit {
  text: string;
  start: number;
  end: number;
}

type Inline = 'bold' | 'italic' | 'strike' | 'code';
type LineStyle = 'h1' | 'h2' | 'h3' | 'quote' | 'bullet' | 'ordered' | 'task';
export type Format = Inline | LineStyle | 'fence' | 'rule';

export function replaceRange(edit: Edit, value: string, from = value.length, to = from): Edit {
  return {
    text: edit.text.slice(0, edit.start) + value + edit.text.slice(edit.end),
    start: edit.start + from,
    end: edit.start + to,
  };
}

function backticks(value: string, min: number) {
  let size = min;
  for (const match of value.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1);
  return '`'.repeat(size);
}

function inline(edit: Edit, style: Inline): Edit {
  const selected = edit.text.slice(edit.start, edit.end);
  if (!selected.includes('\n')) return inlineSpan(edit, style);
  // Markdown emphasis does not span blank lines. Format the body of each
  // selected line without absorbing heading, quote, or list markers.
  const value = selected.split('\n').map((line, index) => {
    if (!line.trim()) return line;
    const atLineStart = index > 0 || edit.start === 0 || edit.text[edit.start - 1] === '\n';
    const indent = atLineStart ? /^[ \t>]*/.exec(line)![0] : '';
    const prefix = atLineStart ? indent + lineStyle(line.slice(indent.length)).prefix : '';
    if (prefix === line) return line;
    return inlineSpan({ text: line, start: prefix.length, end: line.length }, style).text;
  }).join('\n');
  return replaceRange(edit, value, 0, value.length);
}

function inlineSpan(edit: Edit, style: Inline): Edit {
  const { text } = edit;
  let { start, end } = edit;
  const selection = text.slice(start, end);
  if (selection.trim()) {
    start += selection.length - selection.trimStart().length;
    end -= selection.length - selection.trimEnd().length;
  }
  if (style === 'code' && (text[start] === '`' || text[end - 1] === '`')) {
    const value = text.slice(start, end);
    const fence = backticks(value, 1);
    if (text.slice(0, start).endsWith(fence + ' ') && text.slice(end).startsWith(' ' + fence)) {
      return replaceRange({ text, start: start - fence.length - 1, end: end + fence.length + 1 }, value, 0, value.length);
    }
  }
  const mark = { bold: '**', italic: '*', strike: '~~', code: '`' }[style];
  const char = mark[0];
  const sample = { bold: '加粗文本', italic: '斜体文本', strike: '删除内容', code: '代码' }[style];
  // Accept both the inner selection left by the toolbar and a full Markdown span.
  const original = text.slice(start, end);
  if (original.startsWith(char) && original.endsWith(char)) {
    while (end - start > 2 && text[start] === char && text[end - 1] === char) {
      start++;
      end--;
    }
    if (text.slice(start, end).includes(char) && style !== 'code') {
      start = edit.start;
      end = edit.end;
    }
  }
  let depth = 0;
  while (text[start - depth - 1] === char && text[end + depth] === char) depth++;
  const remove = style === 'italic' ? depth % 2 === 1 : depth >= mark.length;
  if (remove) {
    const length = style === 'code' ? depth : mark.length;
    const inner = text.slice(start, end);
    const value = style === 'code' && /^ `|` $/.test(inner) ? inner.slice(1, -1) : inner;
    return replaceRange({ text, start: start - length, end: end + length }, value, 0, value.length);
  }

  const value = text.slice(start, end) || sample;
  const ticks = style === 'code' ? backticks(value, 1) : mark;
  const pad = style === 'code' && /^`|`$/.test(value) ? ' ' : '';
  const offset = ticks.length + pad.length;
  return replaceRange({ text, start, end }, ticks + pad + value + pad + ticks, offset, offset + value.length);
}

const prefixes: Record<LineStyle, string> = {
  h1: '# ', h2: '## ', h3: '### ', quote: '> ', bullet: '- ', ordered: '1. ', task: '- [ ] ',
};
const listMark = /^([-+*]|\d{1,9}[.)])[ \t]+(\[[ xX]\][ \t]+)?/;

function lineStyle(line: string): { style?: LineStyle; prefix: string } {
  const heading = /^(#{1,6})[ \t]+/.exec(line);
  if (heading) return { style: ('h' + heading[1].length) as LineStyle, prefix: heading[0] };
  const list = listMark.exec(line);
  if (list) return { style: list[2] ? 'task' : /^\d/.test(list[1]) ? 'ordered' : 'bullet', prefix: list[0] };
  return { prefix: '' };
}

function formatLines({ text, start, end }: Edit, style: LineStyle): Edit {
  const from = text.slice(0, start).lastIndexOf('\n') + 1;
  const last = end > start && text[end - 1] === '\n' ? end - 1 : end;
  const next = text.indexOf('\n', last);
  const to = next === -1 ? text.length : next;
  const lines = text.slice(from, to).split('\n').map(line => {
    const indent = line.match(style === 'quote' ? /^[ \t]*/ : /^(?:[ \t]*>[ \t]?)*[ \t]*/)![0];
    const body = line.slice(indent.length);
    const current = style === 'quote'
      ? { style: 'quote', prefix: /^>[ \t]?/.exec(body)?.[0] || '' }
      : lineStyle(body);
    return { indent, body, ...current };
  });
  const nonEmpty = lines.filter(line => line.body);
  const remove = nonEmpty.length > 0 && nonEmpty.every(line => line.style === style && line.prefix);
  let number = 0;
  let cursor = start - from;
  let sampleLength = 0;
  let contentStart = 0;
  const formatted = lines.map(({ indent, body, prefix, style: current }) => {
    if (!body && lines.length > 1) return indent;
    const marker = remove ? '' : style === 'ordered' ? ++number + '. '
      : style === 'task' && current === 'task' ? prefix : prefixes[style];
    let value = body.slice(prefix.length);
    if (!value && !remove) {
      value = style === 'quote' ? '引用内容' : style.startsWith('h') ? '小标题' : style === 'task' ? '待办事项' : '列表项';
      sampleLength = value.length;
    }
    contentStart = indent.length + marker.length;
    cursor = contentStart + Math.max(0, cursor - indent.length - prefix.length);
    return indent + marker + value;
  }).join('\n');
  if (start !== end) {
    return replaceRange({ text, start: from, end: to }, formatted, lines.length === 1 ? contentStart : 0, formatted.length);
  }
  return replaceRange({ text, start: from, end: to }, formatted, cursor, cursor + sampleLength);
}

export function insertBlock(edit: Edit, block: string, from = block.length, to = from): Edit {
  const left = edit.text.slice(0, edit.start);
  const right = edit.text.slice(edit.end);
  const before = !left || left.endsWith('\n\n') ? '' : left.endsWith('\n') ? '\n' : '\n\n';
  const after = !right || right.startsWith('\n\n') ? '' : right.startsWith('\n') ? '\n' : '\n\n';
  return replaceRange(edit, before + block + after, before.length + from, before.length + to);
}

export function formatMarkdown(edit: Edit, style: Format): Edit {
  switch (style) {
    case 'bold': case 'italic': case 'strike': case 'code':
      return inline(edit, style);
    case 'fence': {
      const content = edit.text.slice(edit.start, edit.end) || '代码';
      const fence = backticks(content, 3);
      const start = fence.length + 1;
      if (edit.text.slice(0, edit.start).endsWith(fence + '\n') && edit.text.slice(edit.end).startsWith('\n' + fence)) {
        return replaceRange({ ...edit, start: edit.start - start, end: edit.end + start }, content, 0, content.length);
      }
      return insertBlock(edit, fence + '\n' + content + '\n' + fence, start, start + content.length);
    }
    case 'rule': {
      const inserted = insertBlock({ ...edit, start: edit.end }, '---');
      if (!inserted.text.slice(inserted.end).startsWith('\n\n')) return replaceRange(inserted, '\n\n');
      return { ...inserted, start: inserted.end + 2, end: inserted.end + 2 };
    }
    default:
      return formatLines(edit, style);
  }
}

// Scan only possible fences and headings, stopping at the requested limit.
function scanMarkdown(text: string, limit?: number) {
  const headings: Array<{ level: number; title: string; offset: number }> = [];
  let fence = '';
  const lines = /(?:^|\n)([ \t>]*[#~`][^\n]*)/g;
  let row;
  while ((row = lines.exec(text))) {
    const line = row[1];
    const marker = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (fence || limit === undefined) continue;
    const match = /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
    if (!match) continue;
    const title = extractPlainExcerpt(match[2].replace(/[ \t]+#+[ \t]*$/, ''), 80);
    if (title) headings.push({ title, level: match[1].length, offset: lines.lastIndex - line.length });
    if (headings.length >= limit) break;
  }
  return { fence, headings };
}

function insideFence(text: string) {
  return !!scanMarkdown(text).fence;
}

export function markdownHeadings(text: string, limit = Infinity) {
  return text.includes('#') ? scanMarkdown(text, limit).headings : [];
}

/** Enter continues a list or quote. A second Enter removes the empty marker. */
export function continueMarkdown(edit: Edit): Edit | null {
  const { text, start, end } = edit;
  if (start !== end) return null;
  const from = text.slice(0, start).lastIndexOf('\n') + 1;
  const left = text.slice(from, start);
  const quote = /^(?:[ \t]*>[ \t]?)+/.exec(left)?.[0] ?? '';
  const rest = left.slice(quote.length);
  const indent = /^[ \t]*/.exec(rest)![0];
  const list = listMark.exec(rest.slice(indent.length));
  if ((!quote && !list) || insideFence(text.slice(0, from))) return null;
  const current = quote + indent + (list?.[0] || '');
  if (!left.slice(current.length).trim()) {
    if (text.slice(start).split('\n', 1)[0].trim()) return null;
    const keep = list ? quote : quote.slice(0, quote.lastIndexOf('>'));
    return replaceRange({ text, start: from, end }, keep);
  }
  const marker = list?.[1] || '';
  const next = /^\d/.test(marker) ? (parseInt(marker, 10) + 1) + marker.at(-1)! : marker;
  return replaceRange(edit, '\n' + quote + indent + (next ? next + ' ' : '') + (list?.[2] ? '[ ] ' : ''));
}

export function insertLink(edit: Edit, label: string, address: string): Edit | null {
  const url = sanitizeUrl(address);
  if (!url) return null;
  if (/^https?:/i.test(url)) {
    if (!/^https?:\/\/[^/]/i.test(url)) return null;
    try { new URL(url); } catch { return null; }
  }
  const name = (label.trim() || url).replace(/\r?\n/g, ' ').replace(/[\\[\]]/g, '\\$&');
  const target = url.replace(/\(/g, '%28').replace(/\)/g, '%29');
  return replaceRange(edit, '[' + name + '](' + target + ')');
}

/** Only edit simple inline links; leave images, references and nested Markdown alone. */
export function linkAt(edit: Edit) {
  const { text, start, end } = edit;
  const from = text.slice(0, start).lastIndexOf('\n') + 1;
  const line = text.slice(from).split('\n', 1)[0];
  for (const match of line.matchAll(/\[((?:\\.|[^\\[\]])*)\]\(([^()\s]+)\)/g)) {
    const left = from + match.index!;
    const right = left + match[0].length;
    if (text[left - 1] === '!' || start < left || end > right || insideFence(text.slice(0, from))) continue;
    return {
      range: { text, start: left, end: right },
      label: match[1].replace(/\\([\\[\]])/g, '$1'),
      url: match[2],
    };
  }
}

/** Recognize pipe-delimited GFM tables without rewriting surrounding prose. */
export function tableAt(edit: Edit) {
  const { text, start, end } = edit;
  let from = text.slice(0, start).lastIndexOf('\n') + 1;
  if (text[from] !== '|') return;
  while (from > 0) {
    const prev = text.slice(0, from - 1).lastIndexOf('\n') + 1;
    if (text[prev] !== '|') break;
    from = prev;
  }
  if (insideFence(text.slice(0, from))) return;
  const rows: string[][] = [];
  let to = from;
  for (const line of text.slice(from).split('\n')) {
    if (!line.startsWith('|') || !line.trimEnd().endsWith('|')) break;
    const cells: string[] = [];
    let value = '';
    const row = line.trimEnd().slice(1, -1);
    for (let i = 0; i < row.length; i++) {
      if (row[i] === '\\' && (row[i + 1] === '|' || row[i + 1] === '\\')) value += row[++i];
      else if (row[i] === '|') {
        cells.push(value.trim());
        value = '';
      } else value += row[i];
    }
    cells.push(value.trim());
    if (rows.length && rows[0].length !== cells.length) return;
    rows.push(cells);
    to += line.length + 1;
  }
  if (end > to - 1 || rows.length < 2 || !rows[1].every(s => /^:?-+:?$/.test(s))) return;
  const [separators] = rows.splice(1, 1);
  return { range: { text, start: from, end: to - 1 }, cells: rows, separators };
}

export function markdownTable(cells: string[][], separators?: string[]): string {
  const row = (items: string[]) => '| ' + items.map(value =>
    value.trim().replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|')
  ).join(' | ') + ' |';
  const headings = cells[0].map((cell, i) => cell.trim() || '列 ' + (i + 1));
  return [row(headings), row(headings.map((_, i) => separators?.[i] || '---')), ...cells.slice(1).map(row)].join('\n');
}
