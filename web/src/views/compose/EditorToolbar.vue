<script setup lang="ts">
import { nextTick, ref } from 'vue';
import IconSvg from '@web/components/IconSvg.vue';
import EditorModal from './EditorModal.vue';
import type { Format } from './markdown-edit';

export type Command = Format | 'link' | 'table' | 'undo' | 'redo' | 'image' | 'math' | 'mermaid';
export type Mode = 'write' | 'preview' | 'split' | 'wysiwyg';
const props = defineProps<{ mode: Mode; canSplit: boolean; canUndo: boolean; canRedo: boolean; canUpload: boolean }>();
const emit = defineEmits<{ command: [action: Command]; switch: [mode: Mode] }>();

const modes = [
  { key: 'write', label: '源码' },
  { key: 'preview', label: '预览' },
  { key: 'split', label: '分栏' },
  { key: 'wysiwyg', label: '可视化' },
] as const;
const tools: Record<Command, { label: string; path: string; key?: string }> = {
  h1: { label: '一级标题', path: 'M3 5v14M14 5v14M3 12h11m3 1 3-2v8' },
  h2: { label: '二级标题', path: 'M3 5v14M13 5v14M3 12h10m3 1a2.5 2.5 0 1 1 4.1 1.9L16 19h5' },
  h3: { label: '三级标题', path: 'M3 5v14M13 5v14M3 12h10m3-1.5h5l-3.5 3.4a2.8 2.8 0 1 1-1.4 4.2' },
  bold: { label: '加粗', key: 'B', path: 'M6 4h7a4 4 0 1 1 0 8H6zm0 8h8a4 4 0 1 1 0 8H6z' },
  italic: { label: '斜体', key: 'I', path: 'M10 4h10M4 20h10M15 4 9 20' },
  strike: { label: '删除线', path: 'M17 6.5C15 2 6 3 6.5 7.5c.2 2 2 3.2 5.5 4.5s5.4 2.2 5.4 4.6C17.4 21 8 22 6 17M3 12h18' },
  bullet: { label: '无序列表', path: 'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1' },
  ordered: { label: '有序列表', path: 'M10 7h11M10 17h11M3 5l2-1v6m-2 5a2 2 0 1 1 3 2l-3 3h4' },
  task: { label: '任务清单', path: 'M3 6l2 2 4-5m-6 14 2 2 4-5m3-8h9m-9 11h9' },
  quote: { label: '引用', path: 'M3 5h7v7c0 4-2 6-6 7v-3c2-.5 3-2 3-4H3zM14 5h7v7c0 4-2 6-6 7v-3c2-.5 3-2 3-4h-4z' },
  link: { label: '链接', key: 'K', path: 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7L12 5m2 6a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7L12 19' },
  rule: { label: '分隔线', path: 'M3 12h18M9 6h6M9 18h6' },
  code: { label: '行内代码', path: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16' },
  fence: { label: '代码块', path: 'M3 4h18v16H3zM3 8h18M7 12l2 2-2 2m5 0h4' },
  table: { label: '表格', path: 'M3 4h18v16H3zM3 9h18M3 14.5h18M9 9v11M15 9v11' },
  undo: { label: '撤销', key: 'Z', path: 'm9 5-5 5 5 5M4 10h10a6 6 0 0 1 6 6v2' },
  redo: { label: '重做', key: 'Shift+Z', path: 'm15 5 5 5-5 5m5-5H10a6 6 0 0 0-6 6v2' },
  image: { label: '添加图片', path: 'M3 4h18v16H3zM3 17l5-5 4 4 3-3 6 6M14 9a1.5 1.5 0 1 0 3 0 1.5 1.5 0 1 0-3 0' },
  math: { label: '数学公式', path: 'M4 6h14M4 18h14M6 6l6 6-6 6' },
  mermaid: { label: '流程图', path: 'M4 4h6v5H4zM14 15h6v5h-6zM10 6.5h7V15' },
};
const primary: Command[] = ['undo', 'redo', 'h2', 'bold', 'italic', 'strike', 'quote', 'bullet', 'ordered', 'task', 'link', 'code', 'fence', 'table'];
const more = ref(false);
const tabStop = ref<Command | 'more'>('h2');
const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';

function disabled(action: Command) {
  if (props.mode === 'wysiwyg' && !['h1', 'h2', 'h3', 'bold', 'italic', 'strike', 'image'].includes(action)) return true;
  return (action === 'undo' && !props.canUndo) || (action === 'redo' && !props.canRedo) ||
    (action === 'image' && !props.canUpload);
}

function choose(action: Command) {
  if (more.value) {
    more.value = false;
    // Restore the trigger before moving focus into a new dialog or the text.
    void nextTick(() => emit('command', action));
  } else emit('command', action);
}

function navigate(event: KeyboardEvent) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const bar = event.currentTarget as HTMLElement;
  const buttons = Array.from(bar.querySelectorAll('button:enabled')).filter(b => b.getClientRects().length);
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
  (buttons[next] as HTMLButtonElement).focus();
}
</script>

<template>
  <div class="editor-bar">
    <div v-if="mode !== 'preview'" class="editor-tools" role="toolbar" aria-label="Markdown 排版"
      @keydown="navigate" @focusout="tabStop = 'h2'">
      <button v-for="id in primary" :key="id" :data-tool="id" type="button" :disabled="disabled(id)"
        :aria-label="tools[id].label" :tabindex="tabStop === id ? 0 : -1" @focus="tabStop = id"
        :title="tools[id].label + (tools[id].key ? ' · ' + modifier + tools[id].key : '')"
        :aria-keyshortcuts="tools[id].key ? 'Control+' + tools[id].key + ' Meta+' + tools[id].key : undefined"
        @click="choose(id)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="tools[id].path" /></svg>
      </button>
      <button type="button" aria-label="更多工具" title="更多工具" aria-haspopup="dialog" :aria-expanded="more"
        :tabindex="tabStop === 'more' ? 0 : -1" @focus="tabStop = 'more'" @click="more = true">
        <IconSvg name="more" :size="20" />
      </button>
    </div>
    <span v-else class="preview-label"><IconSvg name="eye" :size="16" />正文预览</span>
    <div class="mode-switch" role="group" aria-label="编辑模式">
      <button v-for="item in modes" v-show="item.key !== 'split' || canSplit" :key="item.key" type="button"
        :aria-pressed="mode === item.key" @click="emit('switch', item.key)">{{ item.label }}</button>
    </div>
  </div>

  <EditorModal v-if="more" title="Markdown 工具" @close="more = false">
    <div class="tool-grid">
      <button v-for="(tool, id) in tools" :key="id" :disabled="disabled(id)" type="button"
        :aria-label="tool.label" :data-initial="id === 'h1' ? '' : undefined" @click="choose(id)">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="tool.path" /></svg>{{ tool.label }}
        <kbd v-if="tool.key">{{ modifier + tool.key }}</kbd>
      </button>
    </div>
  </EditorModal>
</template>

<style scoped>
.editor-bar, .editor-tools, .mode-switch, .preview-label, button { display: flex; align-items: center; }
.editor-bar {
  min-height: 46px;
  justify-content: space-between;
  flex-wrap: wrap;
  padding: 4px 6px;
  background: var(--ds-color-surface-soft);
  border-radius: var(--ds-radius-md);
  font-size: var(--ds-text-sm);
}
button {
  color: var(--ds-color-text-2);
  cursor: pointer;
  white-space: nowrap;
  border-radius: var(--ds-radius-sm);
  justify-content: center;
  height: var(--ds-control-md);
}
button:disabled { opacity: .45; cursor: not-allowed; }
.editor-tools { flex-wrap: wrap; }
.editor-tools button { width: var(--ds-control-md); position: relative; }
.editor-tools svg, .tool-grid svg {
  width: 19px;
  height: 19px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.9;
}
[data-tool="bold"] svg { stroke-width: 2.65; }
.mode-switch { gap: 2px; }
.mode-switch button { min-width: 48px; padding-inline: 8px; font-weight: 500; }
.mode-switch [aria-pressed="true"] {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-surface);
  box-shadow: inset 0 0 0 1px var(--ds-color-border);
  font-weight: 600;
}
.preview-label { color: var(--ds-color-text-3); gap: 7px; padding-left: 8px; }
.tool-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; }
.tool-grid button { height: 46px; justify-content: start; gap: 9px; padding: 0 8px; font-size: 0.875rem; }
.tool-grid svg { color: var(--ds-color-brand-text); }
.tool-grid kbd { font: .6875rem var(--ds-mono); color: var(--ds-color-text-3); margin-left: auto; }
@media (hover: hover) {
  button:enabled:not([aria-pressed="true"]):hover { color: var(--ds-color-text); background: var(--ds-color-brand-soft); }
}
button:enabled:active { background: var(--ds-color-surface-sink); }
@container (min-width: 565px) {
  .editor-tools :is([data-tool="h2"], [data-tool="quote"], [data-tool="link"]) { margin-left: 13px; }
  .editor-tools :is([data-tool="h2"], [data-tool="quote"], [data-tool="link"])::before {
    content: ''; position: absolute; left: -7px; height: 16px; width: 1px; background: var(--ds-color-border-hover);
  }
}
@container (max-width: 750px) {
  .editor-tools :is([data-tool="strike"], [data-tool="fence"], [data-tool="code"]) { display: none; }
}
@container (max-width: 655px) {
  .editor-tools :is([data-tool="task"], [data-tool="table"], [data-tool="ordered"]) { display: none; }
}
@container (max-width: 564px) {
  .editor-tools :is([data-tool="undo"], [data-tool="redo"], [data-tool="quote"]) { display: none; }
}
@media (max-width: 767px) {
  .editor-bar { padding: 2px 0; }
  .editor-tools button, .mode-switch button {
    width: var(--ds-control-touch);
    min-width: var(--ds-control-touch);
    height: var(--ds-control-touch);
  }
  .mode-switch { gap: 0; margin-left: auto; }
  .mode-switch button { width: auto; }
  .editor-tools { justify-content: space-between; }
  .tool-grid button { flex-direction: column; justify-content: center; gap: 4px; height: 62px; font-size: .8125rem; }
  .tool-grid kbd { display: none; }
}
@container (max-width: 456px) {
  .editor-tools { flex-basis: 100%; }
  .mode-switch { flex-basis: 100%; }
  .mode-switch button { flex: 1; }
}
@container (max-width: 351px) {
  .editor-tools [data-tool="italic"] { display: none; }
}
@container (max-width: 307px) {
  .editor-tools [data-tool="link"] { display: none; }
}
</style>
