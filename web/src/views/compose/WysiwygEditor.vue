<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { marked } from 'marked';
import { renderSafeMarkdown } from '@web/utils/markdown';

const props = defineProps<{ modelValue: string; disabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const surface = ref<HTMLElement | null>(null);
// Keep the source of each rendered block. DOM serialization is lossy for GFM
// tables, task lists, fenced code and raw HTML, even when only a paragraph changes.
const sourceBlocks = new Map<Element, { raw: string; html: string; locked: boolean }>();
const readOnly = ref(false);
let rendered = '';
let currentSource = '';
let prefix = '';

function nodeToMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent || '';
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as HTMLElement;
  const tag = el.tagName;
  const children = () => Array.from(el.childNodes).map(nodeToMarkdown).join('');

  if (tag === 'BR') return '\n';
  if (tag === 'HR') return '\n---\n\n';
  if (tag === 'STRONG' || tag === 'B') return `**${children()}**`;
  if (tag === 'EM' || tag === 'I') return `*${children()}*`;
  if (tag === 'DEL' || tag === 'S') return `~~${children()}~~`;
  if (tag === 'CODE' && el.parentElement?.tagName !== 'PRE') return `\`${el.textContent || ''}\``;
  if (tag === 'A') {
    const href = el.getAttribute('href') || '';
    const txt = children() || href;
    return href ? `[${txt}](${href})` : txt;
  }
  if (tag === 'IMG') {
    const src = el.getAttribute('src') || '';
    const alt = el.getAttribute('alt') || '';
    return src ? `![${alt}](${src})` : '';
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
    return `\n\`\`\`${lang}\n${(code?.textContent ?? el.textContent ?? '').replace(/\n$/, '')}\n\`\`\`\n\n`;
  }
  if (tag === 'UL') {
    return Array.from(el.children)
      .map((li) => `- ${nodeToMarkdown(li).trim()}`)
      .join('\n') + '\n\n';
  }
  if (tag === 'OL') {
    return Array.from(el.children)
      .map((li, i) => `${i + 1}. ${nodeToMarkdown(li).trim()}`)
      .join('\n') + '\n\n';
  }
  if (tag === 'LI') {
    return children();
  }
  if (tag === 'P' || tag === 'DIV') {
    const inner = children().replace(/\n+$/, '');
    return inner ? `${inner}\n\n` : '\n';
  }
  return children();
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

onMounted(() => renderIntoDom(props.modelValue));
watch(() => props.modelValue, (next) => {
  if (next !== currentSource && surface.value) {
    renderIntoDom(next);
  }
});

defineExpose({ exec, focus: () => surface.value?.focus({ preventScroll: true }) });
</script>

<template>
  <div class="wysiwyg-wrap">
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
    />
  </div>
</template>

<style scoped>
.wysiwyg-wrap { height: 100%; overflow: auto; }
.wysiwyg-surface {
  min-height: 100%;
  padding: 16px 6px;
  outline: none;
  font-size: 1rem;
  line-height: 1.8;
  color: var(--ds-color-text);
}
.wysiwyg-surface:focus { box-shadow: inset 0 -2px var(--ds-color-brand); }
</style>
