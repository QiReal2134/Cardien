<script lang="ts">
import DOMPurify from 'dompurify';
import { sanitizeUrl } from '@web/utils/text';

const PASTE_ALLOWED_TAGS = [
  'p', 'br', 'strong', 'b', 'em', 'i', 'del', 's',
  'code', 'pre', 'blockquote', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img', 'span', 'div',
];

const PASTE_ALLOWED_ATTR = ['href', 'title', 'src', 'alt', 'start', 'class'];

const PASTE_FORBID_TAGS = [
  'script', 'style', 'iframe', 'object', 'embed',
  'form', 'svg', 'math', 'meta', 'link', 'base', 'textarea', 'button', 'input',
];

function backtickFence(value: string, min: number): string {
  let size = min;
  for (const match of value.matchAll(/`+/g)) {
    size = Math.max(size, match[0].length + 1);
  }
  return '`'.repeat(size);
}

function formatInlineCode(raw: string): string {
  const ticks = backtickFence(raw, 1);
  const needsPad = raw.startsWith('`') || raw.endsWith('`') ||
    (raw.startsWith(' ') && raw.endsWith(' ') && raw.trim().length > 0);
  return needsPad ? `${ticks} ${raw} ${ticks}` : `${ticks}${raw}${ticks}`;
}

function formatMarkdownTitle(rawTitle: string | null): string {
  if (!rawTitle) return '';
  const escaped = rawTitle.replace(/\r?\n/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return ` "${escaped}"`;
}

function serializeList(el: HTMLElement, ordered: boolean, depth: number): string {
  const indent = '  '.repeat(depth);
  const startAttr = ordered ? Number.parseInt(el.getAttribute('start') || '1', 10) : 1;
  const start = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1;
  const lines: string[] = [];
  let idx = 0;

  for (const child of Array.from(el.children)) {
    if (child.tagName === 'LI') {
      const marker = ordered ? `${start + idx}. ` : '- ';
      idx += 1;
      const inlineParts: string[] = [];
      const nestedParts: string[] = [];
      for (const liChild of Array.from(child.childNodes)) {
        if (
          liChild.nodeType === Node.ELEMENT_NODE &&
          ((liChild as Element).tagName === 'UL' || (liChild as Element).tagName === 'OL')
        ) {
          const nested = serializeList(
            liChild as HTMLElement,
            (liChild as Element).tagName === 'OL',
            depth + 1
          ).trimEnd();
          if (nested) nestedParts.push(nested);
        } else {
          inlineParts.push(nodeToMarkdown(liChild, depth + 1));
        }
      }
      const body = inlineParts.join('').trim().replace(/\n+/g, `\n${indent}  `);
      lines.push(`${indent}${marker}${body}`);
      for (const nested of nestedParts) lines.push(nested);
    } else if (child.tagName === 'UL' || child.tagName === 'OL') {
      const nested = serializeList(child as HTMLElement, child.tagName === 'OL', depth + 1).trimEnd();
      if (nested) lines.push(nested);
    }
  }

  return lines.join('\n') + (depth === 0 ? '\n\n' : '');
}

function tableToMarkdown(table: HTMLElement): string {
  const trs: HTMLTableRowElement[] = [];
  for (const child of Array.from(table.children)) {
    if (child.tagName === 'TR') {
      trs.push(child as HTMLTableRowElement);
    } else if (child.tagName === 'THEAD' || child.tagName === 'TBODY' || child.tagName === 'TFOOT') {
      for (const row of Array.from(child.children)) {
        if (row.tagName === 'TR') trs.push(row as HTMLTableRowElement);
      }
    }
  }
  const rows = trs
    .map((tr) =>
      Array.from(tr.children)
        .filter((cell) => cell.tagName === 'TH' || cell.tagName === 'TD')
        .map((cell) => nodeToMarkdown(cell).replace(/\r?\n+/g, ' ').trim().replace(/\|/g, '\\|'))
    )
    .filter((cells) => cells.length > 0);
  if (!rows.length) return '';
  const colCount = Math.max(...rows.map((r) => r.length));
  if (colCount === 0) return '';
  const pad = (cells: string[]) => Array.from({ length: colCount }, (_, i) => cells[i] ?? '');
  const formatRow = (cells: string[]) => `| ${pad(cells).join(' | ')} |`;
  const header = formatRow(rows[0]!);
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = rows.slice(1).map(formatRow);
  return [header, sep, ...body].join('\n') + '\n\n';
}

export function nodeToMarkdown(node: Node, listDepth = 0): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent || '';
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as HTMLElement;
  const tag = el.tagName;
  const children = () => Array.from(el.childNodes).map((c) => nodeToMarkdown(c, listDepth)).join('');

  if (tag === 'BR') return '\n';
  if (tag === 'HR') return '\n---\n\n';
  if (tag === 'STRONG' || tag === 'B') return `**${children()}**`;
  if (tag === 'EM' || tag === 'I') return `*${children()}*`;
  if (tag === 'DEL' || tag === 'S') return `~~${children()}~~`;
  if (tag === 'CODE' && el.parentElement?.tagName !== 'PRE') {
    return formatInlineCode(el.textContent || '');
  }
  if (tag === 'A') {
    const href = el.getAttribute('href') || '';
    const txt = children() || href;
    if (!href) return txt;
    return `[${txt}](${href}${formatMarkdownTitle(el.getAttribute('title'))})`;
  }
  if (tag === 'IMG') {
    const src = el.getAttribute('src') || '';
    if (!src || /^data:/i.test(src.trim())) return '';
    const alt = el.getAttribute('alt') || '';
    return `![${alt}](${src}${formatMarkdownTitle(el.getAttribute('title'))})`;
  }
  if (/^H[1-6]$/.test(tag)) {
    const lvl = Number(tag[1]);
    return `${'#'.repeat(lvl)} ${children().trim()}\n\n`;
  }
  if (tag === 'BLOCKQUOTE') {
    const lines = children().trim().split('\n');
    return lines.map((l) => `> ${l}`).join('\n') + '\n\n';
  }
  if (tag === 'PRE') {
    const code = el.querySelector('code');
    const langMatch = /language-([a-z0-9_-]+)/i.exec(code?.className || '');
    const lang = langMatch?.[1] || '';
    const body = (code?.textContent ?? el.textContent ?? '').replace(/\n$/, '');
    const fence = backtickFence(body, 3);
    return `\n${fence}${lang}\n${body}\n${fence}\n\n`;
  }
  if (tag === 'TABLE') {
    const md = tableToMarkdown(el);
    if (!md) return '';
    const prev = el.previousSibling;
    const needsLeadingBreak = prev !== null && (prev.textContent || '').trim().length > 0;
    return (needsLeadingBreak ? '\n\n' : '') + md;
  }
  if (tag === 'UL') return serializeList(el, false, listDepth);
  if (tag === 'OL') return serializeList(el, true, listDepth);
  if (tag === 'LI') return children();
  if (tag === 'P' || tag === 'DIV') {
    const inner = children().replace(/\n+$/, '');
    return inner ? `${inner}\n\n` : '\n';
  }
  return children();
}

function sanitizePastedHtml(html: string): HTMLDivElement {
  const clean = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: PASTE_ALLOWED_TAGS,
    ALLOWED_ATTR: PASTE_ALLOWED_ATTR,
    FORBID_TAGS: PASTE_FORBID_TAGS,
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });
  const container = document.createElement('div');
  container.innerHTML = clean;
  for (const img of Array.from(container.querySelectorAll('img'))) {
    const safe = sanitizeUrl(img.getAttribute('src') || '', true);
    if (!safe) img.remove();
    else img.setAttribute('src', safe);
  }
  for (const a of Array.from(container.querySelectorAll('a'))) {
    const safe = sanitizeUrl(a.getAttribute('href') || '', false);
    if (!safe) a.removeAttribute('href');
    else a.setAttribute('href', safe);
  }
  return container;
}
</script>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { marked } from 'marked';
import { MAX_POST_CONTENT_LENGTH } from '@shared/constants';
import { renderSafeMarkdown } from '@web/utils/markdown';

const props = defineProps<{ modelValue: string; disabled?: boolean }>();
const emit = defineEmits<{
  'update:modelValue': [value: string];
  images: [files: File[]];
  invalid: [message: string];
}>();

const wrap = ref<HTMLElement | null>(null);
const surface = ref<HTMLElement | null>(null);
// Keep the source of each rendered block. DOM serialization is lossy for GFM
// tables, task lists, fenced code and raw HTML, even when only a paragraph changes.
const sourceBlocks = new Map<Element, { raw: string; html: string; locked: boolean }>();
const readOnly = ref(false);
let rendered = '';
let currentSource = '';
let prefix = '';

function selectionTextLength(root: HTMLElement): number {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return 0;
  const range = sel.getRangeAt(0);
  return root.contains(range.commonAncestorContainer) ? range.toString().length : 0;
}

function isSelectionInsideLocked(root: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return false;
  const startEl = range.startContainer.nodeType === Node.ELEMENT_NODE
    ? (range.startContainer as Element)
    : range.startContainer.parentElement;
  const endEl = range.endContainer.nodeType === Node.ELEMENT_NODE
    ? (range.endContainer as Element)
    : range.endContainer.parentElement;
  return Boolean(startEl?.closest('[contenteditable="false"]') || endEl?.closest('[contenteditable="false"]'));
}

function insertPlainText(root: HTMLElement, text: string) {
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    const range = sel.getRangeAt(0);
    if (root.contains(range.commonAncestorContainer)) {
      range.deleteContents();
      const lines = text.split('\n');
      const frag = document.createDocumentFragment();
      let lastNode: Node | null = null;
      lines.forEach((line, idx) => {
        if (idx > 0) {
          lastNode = document.createElement('br');
          frag.appendChild(lastNode);
        }
        if (line) {
          lastNode = document.createTextNode(line);
          frag.appendChild(lastNode);
        }
      });
      range.insertNode(frag);
      if (lastNode) {
        const nextRange = document.createRange();
        nextRange.setStartAfter(lastNode);
        nextRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      }
      return;
    }
  }
  const lines = text.split('\n');
  const p = document.createElement('p');
  lines.forEach((line, idx) => {
    if (idx > 0) p.appendChild(document.createElement('br'));
    if (line) p.appendChild(document.createTextNode(line));
  });
  if (root.children.length === 1 && root.firstElementChild?.tagName === 'P' && !root.textContent?.trim()) {
    root.replaceChildren(p);
  } else {
    root.appendChild(p);
  }
}

function insertBlockFragment(root: HTMLElement, container: HTMLElement) {
  const nodes = Array.from(container.childNodes).filter(
    (n) => n.nodeType !== Node.TEXT_NODE || Boolean(n.textContent?.trim())
  );
  if (!nodes.length) return;
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    const range = sel.getRangeAt(0);
    if (root.contains(range.commonAncestorContainer)) {
      range.deleteContents();
      let anchor: Node | null = range.startContainer;
      while (anchor && anchor.parentNode !== root) anchor = anchor.parentNode;
      if (anchor instanceof Element) {
        const emptyAnchor = !anchor.textContent?.trim() && !anchor.querySelector('img, table');
        if (emptyAnchor) {
          anchor.replaceWith(...nodes);
        } else {
          anchor.after(...nodes);
        }
        return;
      }
    }
  }
  if (root.children.length === 1 && root.firstElementChild?.tagName === 'P' && !root.textContent?.trim()) {
    root.replaceChildren(...nodes);
  } else {
    root.append(...nodes);
  }
}

function onPaste(e: ClipboardEvent) {
  const root = surface.value;
  if (!root || props.disabled || readOnly.value) {
    e.preventDefault();
    return;
  }
  const data = e.clipboardData;
  if (!data) return;

  const files = Array.from(data.files ?? []);
  if (!files.length && data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (files.length) {
    e.preventDefault();
    const images = files.filter((f) => /^image\/(?:jpeg|png|webp|gif)$/i.test(f.type));
    if (images.length) emit('images', images);
    return;
  }

  e.preventDefault();
  if (isSelectionInsideLocked(root)) return;

  const html = data.getData('text/html');
  const plain = data.getData('text/plain').replace(/\r\n?/g, '\n');
  const selectedLen = selectionTextLength(root);

  if (html && /<table\b/i.test(html)) {
    const cleaned = sanitizePastedHtml(html);
    const mdFragment = Array.from(cleaned.childNodes).map((n) => nodeToMarkdown(n)).join('').trim();
    if (!mdFragment) return;
    if (currentSource.length - selectedLen + mdFragment.length > MAX_POST_CONTENT_LENGTH) {
      emit('invalid', '正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字');
      return;
    }
    insertBlockFragment(root, cleaned);
    syncFromDom();
    renderIntoDom(currentSource);
    return;
  }

  let insertText = plain;
  if (!insertText && html) {
    const cleaned = sanitizePastedHtml(html);
    insertText = Array.from(cleaned.childNodes).map((n) => nodeToMarkdown(n)).join('').trim();
  }
  if (!insertText) return;
  if (currentSource.length - selectedLen + insertText.length > MAX_POST_CONTENT_LENGTH) {
    emit('invalid', '正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字');
    return;
  }
  insertPlainText(root, insertText);
  syncFromDom();
}

function syncFromDom() {
  const root = surface.value;
  if (!root || root.innerHTML === rendered || props.disabled || readOnly.value) return;
  // A range deletion can cross a contenteditable=false island in some browsers.
  for (const [el, block] of sourceBlocks) {
    if (block.locked && (el.parentNode !== root || el.outerHTML !== block.html)) {
      renderIntoDom(currentSource);
      return;
    }
  }
  const parts: string[] = [];
  for (const node of root.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && !node.textContent?.trim()) continue;
    const original = node instanceof Element ? sourceBlocks.get(node) : undefined;
    if (original && original.html === (node as Element).outerHTML) {
      parts.push(original.raw);
    } else {
      const text = nodeToMarkdown(node).replace(/\n+$/, '');
      const suffix = original?.raw.match(/[\r\n]*$/)?.[0] ?? '';
      parts.push(text + suffix);
    }
  }
  const md = prefix + parts.map((part, i) =>
    i < parts.length - 1 && !/[\r\n]$/.test(part) ? part + '\n\n' : part
  ).join('');
  if (md.length > MAX_POST_CONTENT_LENGTH && md.length > currentSource.length) {
    renderIntoDom(currentSource);
    emit('invalid', '正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字');
    return;
  }
  rendered = root.innerHTML;
  if (md !== currentSource) {
    currentSource = md;
    emit('update:modelValue', md);
  }
}

function renderIntoDom(md: string) {
  const root = surface.value;
  if (!root) return;
  currentSource = md;
  sourceBlocks.clear();
  root.innerHTML = renderSafeMarkdown(md) || '<p><br></p>';
  const blocks: Array<{ raw: string; type: string }> = [];
  prefix = '';
  const source = md.replace(/\r\n?/g, '\n');
  let pos = 0;
  for (const { type, raw } of marked.lexer(source)) {
    // Definitions are kept by the lexer in tokens.links rather than tokens[].
    const offset = source.indexOf(raw, pos);
    if (offset < pos) break;
    if (offset > pos) blocks.push({ type: 'definition', raw: source.slice(pos, offset) });
    if (type !== 'space') blocks.push({ type, raw });
    else if (blocks.length) blocks[blocks.length - 1]!.raw += raw;
    else prefix += raw;
    pos = offset + raw.length;
  }
  if (pos < source.length) blocks.push({ type: 'definition', raw: source.slice(pos) });

  // Raw HTML can render as zero or many elements. Keep it inside one locked
  // block instead of making adjacent paragraphs uneditable.
  if (blocks.length && (blocks.length !== root.children.length ||
    blocks.some(block => block.type === 'html' || block.type === 'definition'))) {
    const fragment = document.createDocumentFragment();
    const container = document.createElement('div');
    for (const block of blocks) {
      if (block.type === 'definition' || block.type === 'html') {
        const literal = document.createElement('pre');
        literal.textContent = block.raw.trimEnd();
        fragment.append(literal);
      } else {
        container.innerHTML = renderSafeMarkdown(block.raw);
        const el = container.firstElementChild;
        if (el && container.children.length === 1) {
          el.removeAttribute('id');
          fragment.append(el);
        } else {
          const literal = document.createElement('pre');
          literal.textContent = block.raw.trimEnd();
          block.type = 'literal';
          fragment.append(literal);
        }
      }
    }
    root.replaceChildren(fragment);
  }

  // Recover original CRLF/CR bytes, including blank lines within fenced code.
  if (md !== source) {
    const endings = md.match(/\r\n?|\n/g) ?? [];
    let line = 0;
    const restore = (value: string) => value.replace(/\n/g, () => endings[line++] ?? '\n');
    prefix = restore(prefix);
    for (const block of blocks) block.raw = restore(block.raw);
  }
  readOnly.value = Boolean(md.trim()) && (blocks.length !== root.children.length ||
    prefix + blocks.map(b => b.raw).join('') !== md);
  if (!readOnly.value) {
    blocks.forEach(({ type, raw }, i) => {
      const el = root.children[i]!;
      const locked = !['paragraph', 'heading'].includes(type) ||
        Boolean(el.querySelector('input, table, pre, ul, ol')) || /<\/?[a-z][^>]*>/i.test(raw);
      if (locked) {
        el.setAttribute('contenteditable', 'false');
        el.setAttribute('title', '仅源码模式可编辑');
      }
      sourceBlocks.set(el, { raw, html: el.outerHTML, locked });
    });
  }
  rendered = root.innerHTML;
}

function exec(cmd: string, val?: string) {
  if (props.disabled || readOnly.value) return;
  surface.value?.focus();
  document.execCommand(cmd, false, val);
  syncFromDom();
}

function scrollToHeading(index: number): boolean {
  const root = surface.value;
  const scroller = wrap.value;
  if (!root || !scroller) return false;
  const target = Array.from(root.children).filter(
    (el): el is HTMLElement => /^H[1-6]$/.test(el.tagName)
  )[index];
  if (!target) return false;
  scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
  target.scrollIntoView?.({ block: 'nearest' });
  root.focus({ preventScroll: true });
  return true;
}

onMounted(() => renderIntoDom(props.modelValue));
watch(() => props.modelValue, (next) => {
  if (next !== currentSource && surface.value) {
    renderIntoDom(next);
  }
});

defineExpose({
  exec,
  scrollToHeading,
  focus: () => surface.value?.focus({ preventScroll: true }),
});
</script>

<template>
  <div ref="wrap" class="wysiwyg-wrap">
    <p v-if="readOnly" role="status" class="text-sm">仅源码模式可编辑</p>
    <div
      ref="surface"
      class="wysiwyg-surface md-prose"
      :contenteditable="!disabled && !readOnly"
      :aria-readonly="disabled || readOnly"
      role="textbox"
      aria-multiline="true"
      aria-label="所见即所得正文编辑器"
      @beforeinput.stop
      @input.stop="syncFromDom"
      @paste.stop="onPaste"
    />
  </div>
</template>

<style scoped>
.wysiwyg-wrap { height: 100%; overflow: auto; }
.wysiwyg-surface {
  min-height: 100%;
  padding: 16px 12px;
  border-radius: var(--ds-radius-control);
  background: var(--ds-color-surface-soft);
  caret-color: var(--ds-color-brand-text);
  font-size: 1rem;
  line-height: 1.8;
  color: var(--ds-color-text);
}
.wysiwyg-surface:focus { background: var(--ds-color-brand-soft); }
.wysiwyg-surface:focus-visible { outline: 2px solid var(--ds-color-focus); outline-offset: -2px; }
</style>
