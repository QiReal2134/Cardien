<script setup lang="ts">
import AdminDialog from './AdminDialog.vue';
import AdminSwitch from './AdminSwitch.vue';
import ResponsiveTable from './ResponsiveTable.vue';
import { onMounted, onUnmounted, ref } from 'vue';
import {
  FORBIDDEN_WORD_ACTIONS,
  FORBIDDEN_WORD_CATEGORIES,
  type ForbiddenWordAction,
  type ForbiddenWordCategory,
} from '@shared/constants';
import { api, ApiError, type ForbiddenWordItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { confirmAction } from '@web/composables/useConfirm';

const site = useSiteStore();

const words = ref<ForbiddenWordItem[]>([]);
const loading = ref(false);
const categoryFilter = ref<string>('');
const keywordFilter = ref('');

// Add modal
const addDialogOpen = ref(false);
const batchInput = ref('');
const newCategory = ref<ForbiddenWordCategory>('general');
const newAction = ref<ForbiddenWordAction>('review');
const adding = ref(false);

// Live tester
const testTitle = ref('');
const testContent = ref('');
const testing = ref(false);
const testResult = ref<{
  decision: string;
  matchedWords?: string[];
  hits?: Array<{ word: string; category: string; action: string }>;
  sanitizedText?: string;
  privacyHits?: string[];
} | null>(null);

const CATEGORY_LABELS: Record<ForbiddenWordCategory, string> = {
  general: '常规违规',
  spam: '广告引流',
  abuse: '辱骂霸凌',
  sensitive: '高危敏感',
};

const ACTION_LABELS: Record<ForbiddenWordAction, { label: string; theme: 'danger' | 'warning' | 'primary' }> = {
  block: { label: '直接拦截', theme: 'danger' },
  review: { label: '人工审核', theme: 'warning' },
  replace: { label: '脱敏替换', theme: 'primary' },
};

const columns = [
  { colKey: 'word', title: '词条', minWidth: 160 },
  { colKey: 'category', title: '分类', minWidth: 112 },
  { colKey: 'action', title: '处置策略', width: 148 },
  { colKey: 'isEnabled', title: '启用状态', width: 100 },
  { colKey: 'ops', title: '操作', width: 84 },
];

const loadError = ref('');

let loadSeq = 0;
let isUnmounted = false;
const deletingIds = ref<Set<string>>(new Set());
const updatingWordIds = ref<Set<string>>(new Set());

function toggleId(target: typeof deletingIds, id: string, active: boolean) {
  const next = new Set(target.value);
  if (active) next.add(id);
  else next.delete(id);
  target.value = next;
}

async function loadWords() {
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.adminListForbiddenWords({
      category: categoryFilter.value || undefined,
      q: keywordFilter.value.trim() || undefined,
    });
    if (!isUnmounted && seq === loadSeq) words.value = res.items || res.words || [];
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载违禁词库失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) loading.value = false;
  }
}

async function submitBatchAdd() {
  if (adding.value) return;
  const list = batchInput.value
    .split(/[\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!list.length) {
    site.notify('请至少输入一个词条', 'warning');
    return;
  }
  adding.value = true;
  try {
    const res = await api.adminAddForbiddenWords({
      words: list,
      category: newCategory.value,
      action: newAction.value,
    });
    if (isUnmounted) return;
    site.notify(`已写入 ${res.added ?? list.length} 条违禁词规则`, 'success');
    batchInput.value = '';
    addDialogOpen.value = false;
    await loadWords();
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '新增违禁词失败', 'error');
  } finally {
    if (!isUnmounted) adding.value = false;
  }
}

async function toggleEnabled(row: ForbiddenWordItem, nextVal: boolean) {
  if (updatingWordIds.value.has(row.id) || deletingIds.value.has(row.id)) return;
  toggleId(updatingWordIds, row.id, true);
  const prev = row.isEnabled;
  row.isEnabled = nextVal;
  try {
    await api.adminUpdateForbiddenWord({ id: row.id, isEnabled: nextVal });
    if (!isUnmounted) site.notify(nextVal ? '已启用词条' : '已禁用词条', 'success', 1500);
  } catch (err) {
    row.isEnabled = prev;
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '更新状态失败', 'error');
  } finally {
    toggleId(updatingWordIds, row.id, false);
  }
}

async function updateAction(row: ForbiddenWordItem, action: ForbiddenWordAction) {
  if (updatingWordIds.value.has(row.id) || deletingIds.value.has(row.id)) return;
  toggleId(updatingWordIds, row.id, true);
  const prev = row.action;
  row.action = action;
  try {
    await api.adminUpdateForbiddenWord({ id: row.id, action });
    if (!isUnmounted) site.notify('已更新处置策略', 'success', 1800);
  } catch (err) {
    row.action = prev;
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '更新策略失败', 'error');
  } finally {
    toggleId(updatingWordIds, row.id, false);
  }
}

async function removeWord(row: ForbiddenWordItem) {
  if (deletingIds.value.has(row.id)) return;
  const ok = await confirmAction({
    title: '删除违禁词',
    message: `确定删除违禁词「${row.word}」吗？`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok || isUnmounted || deletingIds.value.has(row.id)) return;
  toggleId(deletingIds, row.id, true);
  try {
    await api.adminDeleteForbiddenWord(row.id);
    if (isUnmounted) return;
    words.value = words.value.filter((w) => w.id !== row.id);
    site.notify('已删除词条', 'info', 2000);
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '删除失败', 'error');
  } finally {
    toggleId(deletingIds, row.id, false);
  }
}

async function runLiveTest() {
  if (testing.value) return;
  testResult.value = null;
  if (!testTitle.value.trim() && !testContent.value.trim()) {
    site.notify('请输入待测试文本', 'warning');
    return;
  }
  testing.value = true;
  try {
    testResult.value = await api.adminTestForbiddenWords({
      title: testTitle.value,
      content: testContent.value,
    });
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '测试失败', 'error');
  } finally {
    testing.value = false;
  }
}

onMounted(loadWords);
onUnmounted(() => {
  isUnmounted = true;
  ++loadSeq;
});
</script>

<template>
  <div class="grid min-w-0 grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_clamp(17rem,22vw,23rem)]">
    <!-- Live Tester -->
    <t-card title="词库测试" :bordered="true" class="min-w-0 xl:col-start-2 xl:row-start-1 xl:sticky xl:top-20">
      <div class="flex min-w-0 flex-col gap-3">
        <div class="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] xl:grid-cols-1 gap-2">
          <t-input v-model="testTitle" aria-label="测试标题" placeholder="标题" @enter="runLiveTest" />
          <t-input v-model="testContent" aria-label="待测文本" placeholder="待测文本" @enter="runLiveTest" />
          <t-button variant="outline" :loading="testing" @click="runLiveTest">
            检测
          </t-button>
        </div>

        <Transition name="ds-expand">
          <div
            v-if="testResult"
            role="status"
            class="pt-3 border-t border-[var(--ds-color-border)] flex flex-col gap-2 text-[0.8125rem] max-h-[45dvh] overflow-y-auto wrap-anywhere"
          >
            <div class="flex items-center gap-2 flex-wrap">
              <span>结果</span>
              <t-tag
                variant="light"
                :theme="ACTION_LABELS[testResult.decision as ForbiddenWordAction]?.theme ?? 'success'"
              >
                {{ ACTION_LABELS[testResult.decision as ForbiddenWordAction]?.label ?? (testResult.decision === 'pass' ? '通过' : testResult.decision) }}
              </t-tag>
              <t-tag v-for="w in testResult.matchedWords || []" :key="w" variant="light" size="small">
                {{ w }}
              </t-tag>
              <t-tag v-for="p in testResult.privacyHits || []" :key="p" theme="warning" variant="light" size="small">
                隐私特征：{{ p }}
              </t-tag>
            </div>
            <div v-if="testResult.sanitizedText" class="text-[0.75rem] text-[var(--ds-color-text-3)]">
              脱敏输出：{{ testResult.sanitizedText }}
            </div>
          </div>
        </Transition>
      </div>
    </t-card>

    <!-- Forbidden Words CRUD Table -->
    <t-card :bordered="true" class="min-w-0">
      <div class="grid grid-cols-2 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto_auto] items-center gap-2 mb-4">
        <t-select v-model="categoryFilter" aria-label="分类" placeholder="全部分类" clearable @change="loadWords">
          <t-option v-for="c in FORBIDDEN_WORD_CATEGORIES" :key="c" :value="c" :label="CATEGORY_LABELS[c]" />
        </t-select>
        <t-input
          v-model="keywordFilter"
          placeholder="搜索词条"
          aria-label="搜索词条"
          clearable
          @enter="loadWords"
          @clear="loadWords"
        />
        <t-button variant="outline" :loading="loading" @click="loadWords">筛选</t-button>
        <t-button theme="primary" @click="addDialogOpen = true">新增词条</t-button>
      </div>

      <Transition name="ds-expand">
        <t-alert v-if="loadError" theme="error" :message="loadError" class="mb-3">
          <template #operation>
            <t-button size="small" variant="outline" @click="loadWords">重试</t-button>
          </template>
        </t-alert>
      </Transition>

      <div class="overflow-x-auto">
        <ResponsiveTable
          :data="words"
          :columns="columns"
          :loading="loading"
          empty="暂无违禁词规则"
        >
          <template #word="{ row }">
            <span class="font-medium wrap-anywhere">{{ row.word }}</span>
          </template>
          <template #category="{ row }">
            <span class="text-[0.8125rem] text-[var(--ds-color-text-2)]">
              {{ CATEGORY_LABELS[row.category as ForbiddenWordCategory] || row.category }}
            </span>
          </template>
          <template #action="{ row }">
            <t-select
              :value="row.action"
              :disabled="updatingWordIds.has(row.id) || deletingIds.has(row.id)"
              :aria-label="`${row.word} 的处置策略`"
              size="small"
              style="width: 112px"
              @change="(val: unknown) => updateAction(row, val as ForbiddenWordAction)"
            >
              <t-option v-for="a in FORBIDDEN_WORD_ACTIONS" :key="a" :value="a" :label="ACTION_LABELS[a].label" />
            </t-select>
          </template>
          <template #isEnabled="{ row }">
            <AdminSwitch
              :model-value="row.isEnabled"
              :disabled="updatingWordIds.has(row.id) || deletingIds.has(row.id)"
              :aria-label="`${row.isEnabled ? '禁用' : '启用'}违禁词 ${row.word}`"
              @update:model-value="(val: unknown) => toggleEnabled(row, Boolean(val))"
            />
          </template>
          <template #ops="{ row }">
            <t-button size="small" variant="text" theme="danger" :disabled="deletingIds.has(row.id)" @click="removeWord(row)">删除</t-button>
          </template>
        </ResponsiveTable>
      </div>
    </t-card>

    <!-- Batch Add Dialog -->
    <AdminDialog
      v-model:visible="addDialogOpen"
      header="新增违禁词"
      width="min(520px, 92vw)"
      confirm-btn="保存"
      :confirm-loading="adding"
      @confirm="submitBatchAdd"
    >
      <div class="flex flex-col gap-3">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">分类</div>
            <t-select v-model="newCategory">
              <t-option v-for="c in FORBIDDEN_WORD_CATEGORIES" :key="c" :value="c" :label="CATEGORY_LABELS[c]" />
            </t-select>
          </div>
          <div>
            <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">策略</div>
            <t-select v-model="newAction">
              <t-option v-for="a in FORBIDDEN_WORD_ACTIONS" :key="a" :value="a" :label="ACTION_LABELS[a].label" />
            </t-select>
          </div>
        </div>
        <div>
          <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">词条</div>
          <t-textarea
            v-model="batchInput"
            :autosize="{ minRows: 5, maxRows: 10 }"
            placeholder="换行或逗号分隔"
          />
        </div>
      </div>
    </AdminDialog>
  </div>
</template>
