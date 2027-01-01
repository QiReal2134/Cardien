<script setup lang="ts">
import { nextTick, ref } from 'vue';
import { MAX_POST_CONTENT_LENGTH } from '@shared/constants';
import { insertBlock, insertLink, linkAt, markdownTable, replaceRange, tableAt, type Edit } from './markdown-edit';
import EditorModal from './EditorModal.vue';

const props = defineProps<{ kind: 'link' | 'table'; selection: Edit }>();
const emit = defineEmits<{ close: []; insert: [edit: Edit] }>();
const link = props.kind === 'link' ? linkAt(props.selection) : undefined;
const table = props.kind === 'table' ? tableAt(props.selection) : undefined;
const selected = props.selection.text.slice(props.selection.start, props.selection.end).trim();
const isAddress = /^(?:https?:\/\/|mailto:|\/|#\S)/i.test(selected) && !/\s/.test(selected);
const label = ref(link?.label ?? (isAddress ? '' : selected.replace(/\n/g, ' ')));
const address = ref(link?.url ?? (isAddress ? selected : ''));
const urlInput = ref<HTMLInputElement>();
const error = ref('');

function submit(edit: Edit) {
  if (edit.text.length > MAX_POST_CONTENT_LENGTH) {
    error.value = '正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字';
    return;
  }
  emit('insert', edit);
}

function addLink() {
  const edit = insertLink(link?.range ?? props.selection, label.value, address.value);
  if (edit) submit(edit);
  else {
    error.value = '请输入有效的链接地址';
    urlInput.value?.focus();
  }
}

const maxRows = 20;
const maxCols = 8;
const rows = ref(2);
const cols = ref(3);
const grid = ref<HTMLDivElement>();
const tableTooLarge = table && (table.cells.length > maxRows + 1 || table.cells[0].length > maxCols);
const cells = ref(Array.from({ length: maxRows + 1 }, () => Array<string>(maxCols).fill('')));

function fillTable(data: string[][], y = 0, x = 0) {
  if (data.length + y > maxRows + 1 || data.some(row => row.length + x > maxCols)) {
    error.value = '最多 ' + maxCols + ' 列、' + maxRows + ' 行数据';
    return;
  }
  const width = Math.max(...data.map(row => row.length));
  data.forEach((row, i) => row.forEach((item, j) => { cells.value[i + y][j + x] = item; }));
  rows.value = Math.max(y + data.length - 1, y || x ? rows.value : 1);
  cols.value = Math.max(x + width, y || x ? cols.value : 1);
  error.value = '';
}
function spreadsheet(value: string) {
  return value.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(row => row.split('\t'));
}

if (table) fillTable(table.cells);
else if (props.kind === 'table' && selected) fillTable(spreadsheet(selected));

function pasteCells(e: ClipboardEvent, y: number, x: number) {
  const value = e.clipboardData?.getData('text/plain');
  if (!value || !/[\t\n]/.test(value)) return;
  e.preventDefault();
  if (value.length > MAX_POST_CONTENT_LENGTH) {
    error.value = '正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字';
    return;
  }
  fillTable(spreadsheet(value), y, x);
}

async function nextRow(event: KeyboardEvent, y: number, x: number) {
  if (event.isComposing) return;
  event.preventDefault();
  if (y === rows.value && rows.value < maxRows) rows.value++;
  await nextTick();
  grid.value?.querySelectorAll('input')[(y + 1) * cols.value + x]?.focus();
}

function addTable() {
  const data = cells.value.slice(0, rows.value + 1).map(row => row.slice(0, cols.value));
  const source = markdownTable(data, table?.separators);
  submit(table ? replaceRange(table.range, source) : insertBlock(props.selection, source));
}
</script>

<template>
  <EditorModal :title="link ? '编辑链接' : table ? '编辑表格' : kind === 'link' ? '插入链接' : '插入表格'" @close="emit('close')">
    <form v-if="kind === 'link'" class="grid gap-3" @input="error = ''" @submit.prevent="addLink">
      <label>链接文字
        <input v-model="label" class="ds-input" :data-initial="isAddress ? '' : undefined" />
      </label>
      <label>链接地址
        <input ref="urlInput" v-model="address" class="ds-input" :data-initial="!isAddress ? '' : undefined"
          inputmode="url" autocapitalize="off" spellcheck="false" placeholder="https://"
          :aria-invalid="error ? 'true' : undefined" :aria-describedby="error ? 'editor-url-error' : undefined" />
      </label>
      <p v-if="error" id="editor-url-error" role="alert" class="ds-field-error">{{ error }}</p>
      <div class="actions">
        <button v-if="link" type="button" class="ds-btn ds-btn--ghost mr-auto"
          @click="emit('insert', replaceRange(link.range, link.label))">移除链接</button>
        <button type="button" class="ds-btn ds-btn--ghost" @click="emit('close')">取消</button>
        <button type="submit" class="ds-btn ds-btn--primary">{{ link ? '更新' : '插入' }}</button>
      </div>
    </form>
    <div v-else-if="tableTooLarge" class="flex flex-col gap-4">
      <p role="alert" class="ds-field-error">{{ error }}</p>
      <div class="actions">
        <button type="button" class="ds-btn" @click="emit('close')">关闭</button>
      </div>
    </div>
    <div v-else @input="error = ''">
      <div class="flex items-center gap-4 mb-3">
        <label class="dimensions">列数
          <select v-model.number="cols" class="ds-select" aria-label="列数">
            <option v-for="n in maxCols" :key="n" :value="n">{{ n }}</option>
          </select>
        </label>
        <label class="dimensions">数据行
          <select v-model.number="rows" class="ds-select" aria-label="数据行">
            <option v-for="n in maxRows" :key="n" :value="n">{{ n }}</option>
          </select>
        </label>
      </div>
      <div ref="grid" class="table-grid" :style="{ gridTemplateColumns: 'repeat(' + cols + ', minmax(96px, 1fr))' }">
        <template v-for="r in rows + 1" :key="r">
          <input v-for="c in cols" :key="c" v-model="cells[r - 1][c - 1]" type="text"
            :class="{ heading: r === 1 }" :data-initial="r === 1 && c === 1 ? '' : undefined"
            :aria-label="r === 1 ? '表头 ' + c : '第 ' + (r - 1) + ' 行第 ' + c + ' 列'"
            :placeholder="r === 1 ? '列 ' + c : ''"
            @paste="pasteCells($event, r - 1, c - 1)" @keydown.enter="nextRow($event, r - 1, c - 1)" />
        </template>
      </div>
      <p v-if="error" role="alert" class="ds-field-error">{{ error }}</p>
      <div class="actions mt-4">
        <button type="button" class="ds-btn ds-btn--ghost" @click="emit('close')">取消</button>
        <button type="button" class="ds-btn ds-btn--primary" :disabled="!!error" @click="addTable">{{ table ? '更新' : '插入' }}</button>
      </div>
    </div>
  </EditorModal>
</template>

<style scoped>
label { display: grid; gap: 5px; color: var(--ds-color-text-2); font-size: .875rem; }
.actions, .dimensions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; justify-content: end; }
.actions button { min-width: 76px; }
.dimensions select { width: 76px; }
.table-grid {
  display: grid;
  max-height: clamp(88px, 100dvh - 250px, 44dvh);
  overflow: auto;
  border: 1px solid var(--ds-color-border);
  border-radius: var(--ds-radius-sm);
  overscroll-behavior: contain;
}
.table-grid input {
  min-width: 0;
  height: 44px;
  border: solid var(--ds-color-border);
  border-width: 0 1px 1px 0;
  padding: 0 9px;
  font-size: 1rem;
  color: var(--ds-color-text);
}
.table-grid .heading {
  position: sticky; top: 0;
  font-weight: 600;
  background: var(--ds-color-surface-soft);
}
.table-grid input:focus { outline: 2px solid var(--ds-color-focus); outline-offset: -2px; }
@media (max-width: 767px) {
  .actions button, .dimensions select, .ds-input { min-height: 44px; }
}
</style>
