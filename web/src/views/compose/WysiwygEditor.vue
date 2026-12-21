<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { renderSafeMarkdown } from '@web/utils/markdown';

const props = defineProps<{ modelValue: string; disabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const surface = ref<HTMLElement | null>(null);
let internalSync = false;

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
  if (!surface.value) return;
  internalSync = true;
  const md = Array.from(surface.value.childNodes)
    .map(nodeToMarkdown)
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
  emit('update:modelValue', md);
  window.setTimeout(() => {
    internalSync = false;
  }, 0);
}

function renderIntoDom(md: string) {
  if (!surface.value) return;
  const html = renderSafeMarkdown(md || '');
  surface.value.innerHTML = html || '<p><br></p>';
}

function exec(cmd: string, val?: string) {
  if (props.disabled) return;
  surface.value?.focus();
  document.execCommand(cmd, false, val);
  syncFromDom();
}

onMounted(() => renderIntoDom(props.modelValue));
watch(() => props.modelValue, (next) => {
  if (!internalSync && surface.value) {
    renderIntoDom(next);
  }
});

defineExpose({ exec });
</script>

<template>
  <div class="wysiwyg-wrap">
    <div
      ref="surface"
      class="wysiwyg-surface md-prose"
      :contenteditable="!disabled"
      role="textbox"
      aria-multiline="true"
      aria-label="所见即所得正文编辑器"
      @input="syncFromDom"
      @blur="syncFromDom"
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
