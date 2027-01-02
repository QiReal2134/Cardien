<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { MAX_POST_CONTENT_LENGTH, MAX_POST_TITLE_LENGTH } from '@shared/constants';
import IconSvg from '@web/components/IconSvg.vue';
import { confirmAction } from '@web/composables/useConfirm';
import type { useFieldError } from '@web/composables/useFieldError';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import { useSiteStore } from '@web/stores/site';
import MarkdownBody from '@web/components/MarkdownBody.vue';
import EditorToolbar, { type Command, type Mode } from './EditorToolbar.vue';
import EditorInsertDialog from './EditorInsertDialog.vue';
import EditorModal from './EditorModal.vue';
import WysiwygEditor from './WysiwygEditor.vue';
import { continueMarkdown, formatMarkdown, insertBlock, insertLink, linkAt, markdownHeadings, type Edit } from './markdown-edit';
import { downloadMarkdown, markdownExtension, readMarkdownFile } from './markdown-file';
import { useEditorHistory, type Snapshot } from './useEditorHistory';

const props = defineProps<{
  article: boolean;
  disabled: boolean;
  canUpload: boolean;
  bodyPlaceholder?: string;
  field: ReturnType<typeof useFieldError>['field'];
  invalidId: string;
  error: string;
}>();
const emit = defineEmits<{ submit: []; invalid: [message: string]; images: [files: File[]]; upload: [] }>();
const title = defineModel<string>('title', { required: true });
const text = defineModel<string>({ required: true });
const site = useSiteStore();
const titleEl = ref<HTMLInputElement>();
const body = ref<HTMLTextAreaElement>();
const preview = ref<HTMLElement>();
const wysiwygRef = ref<InstanceType<typeof WysiwygEditor> | null>(null);
const picker = ref<HTMLInputElement>();
const dialog = ref<{ kind: 'link' | 'table'; selection: Snapshot }>();
const selectionLength = ref(0);
const outlineOpen = ref(false);
const hasOutline = computed(() => markdownHeadings(text.value, 2).length > 1);
const headings = computed(() => markdownHeadings(text.value));
const history = useEditorHistory(title.value, text.value);
const mode = ref<Mode>('write');
const canSplit = useMediaQuery('(min-width: 768px)');
const previewSource = ref('');
const importing = ref(false);
let disposed = false;
let revision = 0;
let composing = false;
let manualBreak = false;
let writeProgress = 0;
let wysiwygBefore: Snapshot | undefined;
let wysiwygTimer: number | null = null;

function clearWysiwygTimer() {
  if (wysiwygTimer !== null) {
    window.clearTimeout(wysiwygTimer);
    wysiwygTimer = null;
  }
}

function wysiwygSnapshot(): Snapshot {
  const value = text.value;
  return {
    field: 'body', title: title.value, text: value,
    start: value.length, end: value.length, scrollTop: body.value?.scrollTop ?? 0,
  };
}

function commitWysiwygHistory() {
  clearWysiwygTimer();
  if (!wysiwygBefore) return;
  const before = wysiwygBefore;
  wysiwygBefore = undefined;
  const after = wysiwygSnapshot();
  if (before.text !== after.text || before.title !== after.title) {
    history.record(after, '', before);
  }
}

function onWysiwygUpdate(next: string) {
  if (next === text.value) return;
  wysiwygBefore ??= wysiwygSnapshot();
  revision++;
  props.field('compose-body').onInput();
  text.value = next;
  clearWysiwygTimer();
  wysiwygTimer = window.setTimeout(commitWysiwygHistory, 600);
}

function scrollProgress(el: HTMLElement) {
  const distance = el.scrollHeight - el.clientHeight;
  return distance > 0 ? el.scrollTop / distance : 0;
}

function syncScroll() {
  if (mode.value !== 'split' || !body.value || !preview.value) return;
  const source = body.value;
  const target = preview.value;
  const range = source.scrollHeight - source.clientHeight;
  if (range > 0) target.scrollTop = source.scrollTop / range * (target.scrollHeight - target.clientHeight);
}

function switchMode(next: Mode) {
  if (mode.value === 'wysiwyg') commitWysiwygHistory();
  if (next !== 'write') previewSource.value = text.value;
  if (mode.value !== 'preview' && mode.value !== 'wysiwyg' && body.value) writeProgress = scrollProgress(body.value);
  mode.value = next;
  void nextTick(() => {
    if (next === 'preview') {
      preview.value?.focus({ preventScroll: true });
    } else if (next === 'wysiwyg') {
      wysiwygRef.value?.focus();
    } else if (body.value) {
      body.value.focus({ preventScroll: true });
      body.value.scrollTop = (body.value.scrollHeight - body.value.clientHeight) * writeProgress;
      syncScroll();
    }
  });
}

watch(canSplit, wide => {
  if (!wide && mode.value === 'split') mode.value = 'write';
});
watch([text, mode], ([source, current], _, cleanup) => {
  if (current === 'write' || source === previewSource.value) return;
  // Don't parse a long article on every keystroke, or at all in write-only mode.
  const timer = window.setTimeout(() => {
    previewSource.value = source;
    void nextTick(syncScroll);
  }, 100);
  cleanup(() => window.clearTimeout(timer));
});
watch(() => props.invalidId, id => {
  if (id === 'compose-body' && mode.value === 'preview') mode.value = 'write';
});
onBeforeUnmount(() => {
  disposed = true;
  clearWysiwygTimer();
});

async function jumpToSection(index: number) {
  outlineOpen.value = false;
  await nextTick();
  const section = headings.value[index];
  if (!section) return;
  if (mode.value === 'wysiwyg' && wysiwygRef.value) {
    wysiwygRef.value.scrollToHeading(index);
    return;
  }
  const el = body.value;
  if (!el) return;
  if (mode.value === 'preview' && preview.value) {
    const target = preview.value.querySelectorAll('.md-prose > :is(h1,h2,h3,h4,h5,h6)')[index];
    if (target) {
      preview.value.focus({ preventScroll: true });
      preview.value.scrollTop += target.getBoundingClientRect().top - preview.value.getBoundingClientRect().top - 12;
    }
    return;
  }

  // A plain line count cannot account for soft wrapping. Measure the prefix in
  // an identically styled, off-screen textarea only when a section is picked.
  const measure = el.cloneNode(false) as HTMLTextAreaElement;
  measure.removeAttribute('id');
  measure.style.cssText = 'position:fixed;visibility:hidden;height:0;overflow:hidden;width:' + el.clientWidth + 'px';
  measure.value = el.value.slice(0, section.offset) + '\u200b';
  el.after(measure);
  const top = measure.scrollHeight - parseFloat(getComputedStyle(el).lineHeight) - 40;
  measure.remove();
  el.focus({ preventScroll: true });
  el.setSelectionRange(section.offset, section.offset);
  el.scrollTop = Math.max(0, top);
  el.scrollIntoView?.({ block: 'nearest' });
  selectionChanged();
  syncScroll();
}

function snapshot(field: Snapshot['field'] = 'body'): Snapshot {
  const el = field === 'title' ? titleEl.value! : body.value!;
  return {
    field,
    title: titleEl.value?.value ?? title.value,
    text: mode.value === 'wysiwyg' ? text.value : (body.value?.value ?? text.value),
    start: el.selectionStart ?? 0,
    end: el.selectionEnd ?? 0,
    scrollTop: body.value?.scrollTop ?? 0,
  };
}

function selectionChanged() {
  const el = body.value;
  selectionLength.value = el ? el.selectionEnd - el.selectionStart : 0;
}

function restore(state: Snapshot) {
  revision++;
  clearWysiwygTimer();
  wysiwygBefore = undefined;
  if (state.title !== title.value) props.field('compose-title').onInput();
  if (state.text !== text.value) props.field('compose-body').onInput();
  title.value = state.title;
  text.value = state.text;
  if (state.field === 'body' && mode.value === 'preview') mode.value = 'write';
  void nextTick(() => {
    if (mode.value === 'wysiwyg' && state.field === 'body') {
      wysiwygRef.value?.focus();
      return;
    }
    const control = state.field === 'title' ? titleEl.value : body.value;
    if (!control || !body.value) return;
    control.focus({ preventScroll: true });
    control.setSelectionRange(state.start, state.end);
    const el = body.value;
    el.scrollTop = state.field === 'body' && state.end === state.text.length && state.start > 0
      ? el.scrollHeight : state.scrollTop;
    selectionChanged();
  });
}

function apply(edit: Edit, before = snapshot(), nextTitle = before.title) {
  if (disposed || props.disabled) return;
  if (edit.text.length > MAX_POST_CONTENT_LENGTH) {
    emit('invalid', '正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字');
    return;
  }
  const after: Snapshot = {
    text: edit.text, start: edit.start, end: edit.end, title: nextTitle,
    scrollTop: edit.start === 0 ? 0 : before.scrollTop, field: 'body',
  };
  history.record(after, '', before);
  restore(after);
}

function run(command: Command) {
  if (props.disabled || composing) return;
  if (mode.value === 'wysiwyg') {
    if (command === 'image') { emit('upload'); return; }
    if (!wysiwygRef.value) return;
    if (command === 'bold') { commitWysiwygHistory(); wysiwygRef.value.exec('bold'); commitWysiwygHistory(); return; }
    if (command === 'italic') { commitWysiwygHistory(); wysiwygRef.value.exec('italic'); commitWysiwygHistory(); return; }
    if (command === 'strike') { commitWysiwygHistory(); wysiwygRef.value.exec('strikeThrough'); commitWysiwygHistory(); return; }
    if (command === 'h1' || command === 'h2' || command === 'h3') { commitWysiwygHistory(); wysiwygRef.value.exec('formatBlock', command); commitWysiwygHistory(); return; }
    return;
  }
  if (command === 'undo' || command === 'redo') {
    const state = history.step(command === 'redo');
    if (state) restore(state);
  } else if (command === 'image') {
    emit('upload');
  } else if (command === 'math') {
    const before = snapshot();
    apply(insertBlock(before, '$$\nE = mc^2\n$$'), before);
  } else if (command === 'mermaid') {
    const before = snapshot();
    apply(insertBlock(before, '```mermaid\nflowchart LR\n  A[开始] --> B[处理] --> C[完成]\n```'), before);
  } else if (command === 'link' || command === 'table') {
    dialog.value = { kind: command, selection: snapshot() };
  } else {
    apply(formatMarkdown(snapshot(), command));
  }
}

function insert(edit: Edit) {
  const before = dialog.value!.selection;
  dialog.value = undefined;
  apply(edit, before);
}

function continueLine(event: Event) {
  if (!props.article) return;
  const edit = continueMarkdown(snapshot());
  if (!edit) return;
  event.preventDefault();
  apply(edit);
}

const shortcuts: Record<string, Command> = { b: 'bold', i: 'italic', k: 'link' };

function keydown(e: KeyboardEvent) {
  if (e.isComposing || composing || e.keyCode === 229 || e.altKey || props.disabled) return;
  const inBody = e.target === body.value;
  const key = e.key.toLowerCase();
  manualBreak = key === 'enter' && e.shiftKey;
  if (!(e.metaKey || e.ctrlKey)) {
    if (key !== 'enter' || e.shiftKey) return;
    manualBreak = false;
    if (inBody) continueLine(e);
    else {
      e.preventDefault();
      switchMode(mode.value === 'preview' ? 'write' : mode.value);
    }
    return;
  }
  if (key === 'enter' && !e.shiftKey) {
    e.preventDefault();
    if (!e.repeat) emit('submit');
    return;
  }
  let action: Command | undefined;
  if (key === 'z') action = e.shiftKey ? 'redo' : 'undo';
  else if (key === 'y' && !e.shiftKey) action = 'redo';
  else if (props.article && inBody && !e.shiftKey) action = shortcuts[key];
  if (!action) return;
  if (mode.value === 'wysiwyg' && (action === 'undo' || action === 'redo')) return;
  e.preventDefault();
  if (!e.repeat || action === 'undo' || action === 'redo') run(action);
}

function onKeyup(e: KeyboardEvent) {
  if (e.key === 'Shift' || e.key === 'Enter') manualBreak = false;
}

function beforeInput(event: Event) {
  const e = event as InputEvent;
  if (composing || e.isComposing || !e.cancelable) return;
  if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
    if (mode.value === 'wysiwyg') return;
    e.preventDefault();
    run(e.inputType === 'historyUndo' ? 'undo' : 'redo');
    return;
  }
  const inBody = e.target === body.value;
  if (inBody && !manualBreak && (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph')) {
    continueLine(e);
    if (e.defaultPrevented) return;
  }
  manualBreak = false;
  if (mode.value === 'wysiwyg') commitWysiwygHistory();
  history.capture(snapshot(inBody ? 'body' : 'title'));
}

function onInput(event: Event) {
  if (composing || (event as InputEvent).isComposing) return;
  revision++;
  history.record(snapshot(event.target === body.value ? 'body' : 'title'), (event as InputEvent).inputType);
  selectionChanged();
}

function compositionStart(e: CompositionEvent) {
  composing = true;
  if (mode.value === 'wysiwyg') commitWysiwygHistory();
  history.capture(snapshot(e.target === body.value ? 'body' : 'title'));
}

function compositionEnd(e: CompositionEvent) {
  composing = false;
  onInput(e);
}

async function importFile(file: File) {
  if (importing.value || props.disabled) return;
  if (mode.value === 'wysiwyg') commitWysiwygHistory();
  const before = snapshot();
  const initial = revision;
  const current = () => !disposed && !props.disabled && initial === revision;
  importing.value = true;
  try {
    const doc = await readMarkdownFile(file, before.title);
    if (!current()) return;
    if ((before.title.trim() || before.text.trim()) && !await confirmAction({
      title: '导入 Markdown', message: '替换当前标题和正文？', confirmText: '替换',
    })) return;
    if (current()) apply({ text: doc.text, start: 0, end: 0 }, before, doc.title);
  } catch (error) {
    if (current()) site.notify(error instanceof Error ? error.message : '导入失败', 'warning');
  } finally {
    importing.value = false;
  }
}

function pickFile(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void importFile(file);
}

function transfer(files: FileList) {
  const items = Array.from(files);
  if (props.article && items.length === 1 && markdownExtension.test(items[0].name)) {
    void importFile(items[0]);
    return;
  }
  const images = items.filter(file => /^image\/(?:jpeg|png|webp|gif)$/i.test(file.type));
  if (images.length) emit('images', images);
  else site.notify(props.article ? '仅支持 Markdown 或图片' : '仅支持图片', 'warning');
}

function paste(e: ClipboardEvent) {
  const data = e.clipboardData;
  if (!data || composing || props.disabled) return;
  if (data.files?.length) {
    e.preventDefault();
    transfer(data.files);
    return;
  }
  const value = data.getData('text/plain');
  const before = snapshot();
  const selected = before.text.slice(before.start, before.end);
  if (props.article && selected && !selected.includes('\n') && /^https?:\/\//i.test(value.trim())) {
    const link = linkAt(before);
    const edit = link ? insertLink(link.range, link.label, value) : insertLink(before, selected, value);
    if (edit) {
      e.preventDefault();
      apply(edit, before);
      return;
    }
  }
  if (before.text.length - selected.length + value.replace(/\r\n/g, '\n').length > MAX_POST_CONTENT_LENGTH) {
    e.preventDefault();
    emit('invalid', '正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字');
  }
}

function dragOver(e: DragEvent) {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
}

function drop(e: DragEvent) {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  if (!props.disabled) transfer(e.dataTransfer.files);
}
</script>

<template>
  <div class="editor" @beforeinput="beforeInput" @input="onInput" @keyup="onKeyup"
    @compositionstart="compositionStart" @compositionend="compositionEnd">
    <div v-if="article" class="title-row">
      <input ref="titleEl" v-bind="field('compose-title')" v-model="title" class="compose-title"
        type="text" :maxlength="MAX_POST_TITLE_LENGTH" aria-label="长文标题"
        enterkeyhint="next" placeholder="长文标题" @keydown="keydown" />
      <span v-if="title.length" class="count">{{ title.length }}/{{ MAX_POST_TITLE_LENGTH }}</span>
    </div>
    <p v-if="invalidId === 'compose-title' || invalidId === 'compose-body'" id="compose-error"
      role="alert" class="ds-field-error mb-2">{{ error }}</p>

    <EditorToolbar v-if="article" :mode="mode" :can-split="canSplit" :can-undo="history.canUndo.value"
      :can-redo="history.canRedo.value" :can-upload="canUpload" @switch="switchMode" @command="run" />

    <div class="editor-pages" :class="{ 'is-split': mode === 'split', 'is-moment': !article }" @dragover="dragOver" @drop="drop">
      <textarea v-show="mode === 'write' || mode === 'split'" ref="body" v-bind="field('compose-body')" v-model="text"
        :maxlength="MAX_POST_CONTENT_LENGTH" class="compose-body" :aria-label="article ? '长文正文' : '说说内容'"
        :placeholder="bodyPlaceholder || (article ? '正文…' : '今天想和同学们聊点什么？')"
        @keydown="keydown" @paste="paste" @scroll="syncScroll" @select="selectionChanged"
        @keyup="selectionChanged" @pointerup="selectionChanged" />
      <WysiwygEditor
        v-if="mode === 'wysiwyg'"
        ref="wysiwygRef"
        :model-value="text"
        :disabled="disabled"
        @update:model-value="onWysiwygUpdate"
        @images="emit('images', $event)"
        @invalid="emit('invalid', $event)"
      />
      <div v-if="mode === 'preview' || mode === 'split'" ref="preview" class="compose-preview" tabindex="0" role="region" aria-label="正文预览">
        <MarkdownBody v-if="previewSource.trim()" :source="previewSource.trim()" />
        <span v-else class="text-sm text-[var(--ds-color-text-3)]">暂无预览</span>
      </div>
    </div>

    <div v-if="article || text.length >= MAX_POST_CONTENT_LENGTH - 100" class="editor-status">
      <span class="count">
        <span v-if="selectionLength && mode !== 'preview'">已选 {{ selectionLength }} 字</span>
        <span v-else-if="article">Markdown</span>
        <span :class="{ limit: text.length >= MAX_POST_CONTENT_LENGTH }">{{ text.length }} / {{ MAX_POST_CONTENT_LENGTH }} 字</span>
      </span>
      <div v-if="article" class="flex items-center">
        <button v-if="hasOutline" type="button" aria-haspopup="dialog" aria-label="长文大纲"
          class="outline-tool" @click="outlineOpen = true"><IconSvg name="article" :size="16" />大纲</button>
        <input ref="picker" type="file" accept=".md,.markdown" aria-label="Markdown 文件" hidden @change="pickFile" />
        <button type="button" aria-label="导入 Markdown" title="导入 Markdown" :disabled="importing"
          :aria-busy="importing" @click="picker?.click()">
          <IconSvg name="upload" :size="16" />{{ importing ? '导入中' : '导入' }}
        </button>
        <button type="button" aria-label="导出 Markdown" title="导出 Markdown" :disabled="!text.trim() && !title.trim()"
          @click="downloadMarkdown(title, text)">
          <IconSvg name="download" :size="16" />导出
        </button>
      </div>
    </div>

    <EditorModal v-if="outlineOpen" title="长文大纲" @close="outlineOpen = false">
      <nav aria-label="长文大纲" class="outline-list">
        <button v-for="(section, i) in headings" :key="section.offset" type="button"
          :style="{ paddingLeft: 8 + (section.level - 1) * 12 + 'px' }"
          :data-initial="i === 0 ? '' : undefined" @click="jumpToSection(i)">
          <span>H{{ section.level }}</span><span class="truncate">{{ section.title }}</span>
        </button>
      </nav>
    </EditorModal>
    <EditorInsertDialog v-if="dialog" :kind="dialog.kind" :selection="dialog.selection"
      @close="dialog = undefined" @insert="insert" />
  </div>
</template>

<style scoped>
/* finesse · component: Markdown editor · register=product · tokens: inherited (tokens.css) */
.editor { min-width: 0; container-type: inline-size; }
.title-row, .editor-status, .count, .editor-status button {
  display: flex;
  align-items: center;
  gap: 12px;
}
.title-row { margin-bottom: 8px; }
.compose-title, .compose-body {
  min-width: 0;
  caret-color: var(--ds-color-brand-text);
  border-radius: var(--ds-radius-control);
  outline-offset: -2px;
}
.compose-title {
  min-height: 48px;
  flex: 1;
  padding-inline: 12px;
  font-weight: 600;
  font-size: var(--ds-text-2xl);
}
.compose-title::placeholder, .compose-body::placeholder { color: var(--ds-color-muted); }
:is(.compose-title, .compose-body):focus:not([aria-invalid="true"]) { background: var(--ds-color-brand-soft); }
.editor-pages {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  margin-top: 8px;
  gap: 12px;
  height: clamp(300px, 100dvh - 425px, 680px);
  min-height: 240px;
  overflow: hidden;
  resize: vertical;
}
.editor-pages.is-split { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.editor-pages.is-moment {
  margin-top: 0;
  height: clamp(156px, 26dvh, 248px);
  min-height: 140px;
}
.compose-body, .compose-preview {
  width: 100%;
  height: 100%;
  font-size: var(--ds-text-md);
  line-height: var(--ds-leading-reading);
  padding: 16px 12px;
  overflow: auto;
  scrollbar-width: thin;
}
.compose-body { resize: none; tab-size: 4; }
.compose-body:not([aria-invalid="true"]) { background: var(--ds-color-surface-soft); }
.compose-preview:focus-visible { outline-offset: -2px; }
.editor-status { justify-content: space-between; min-height: 44px; }
.editor-status button, .count {
  color: var(--ds-color-text-3);
  font-size: .8125rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.editor-status button {
  gap: 5px;
  min-width: 62px;
  min-height: 36px;
  padding: 0 7px;
  border-radius: var(--ds-radius-sm);
  cursor: pointer;
}
.count .limit { color: var(--ds-color-danger); font-weight: 600; }
.outline-list button {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 44px;
  padding-right: 8px;
  cursor: pointer;
  color: var(--ds-color-text);
  border-radius: var(--ds-radius-sm);
}
.outline-list button span:first-child { font: .8125rem var(--ds-mono); color: var(--ds-color-brand-text); }
.editor-status button:disabled { opacity: .5; cursor: not-allowed; }
@media (hover: hover) {
  .outline-list button:hover { background: var(--ds-color-surface-soft); }
  .editor-status button:enabled:hover { background: var(--ds-color-surface-soft); color: var(--ds-color-brand-text); }
}
.outline-list button:active, .editor-status button:enabled:active { background: var(--ds-color-surface-sink); }
@media (max-width: 1023px) {
  .editor-pages { height: clamp(280px, 45dvh, 480px); }
}
@media (max-width: 767px) {
  .title-row { margin-bottom: 4px; }
  .compose-title { font-size: var(--ds-text-xl); }
  .editor-pages { height: clamp(220px, 42dvh, 460px); min-height: 180px; resize: none; }
  .editor-status button { min-height: 44px; }
}
@container (max-width: 364px) {
  .count, .editor-status { gap: 6px; font-size: .75rem; }
  .editor-status button { font-size: .75rem; min-width: 52px; padding: 0 3px; }
}
@container (max-width: 352px) {
  .editor-status:has(.outline-tool) button :deep(svg) { display: none; }
  .editor-status:has(.outline-tool) button { min-width: 44px; justify-content: center; }
}
@container (max-width: 316px) {
  .editor-status:has(.outline-tool) .count span:first-child { display: none; }
  .editor-status button :deep(svg) { display: none; }
  .editor-status button { min-width: 44px; justify-content: center; }
}
</style>
