<script setup lang="ts">
import { onMounted, ref } from 'vue';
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
  review: { label: '转人工审', theme: 'warning' },
  replace: { label: '脱敏替换', theme: 'primary' },
};

const columns = [
  { colKey: 'word', title: '词条', width: 200 },
  { colKey: 'category', title: '分类', width: 130 },
  { colKey: 'action', title: '处置策略', width: 130 },
  { colKey: 'isEnabled', title: '启用状态', width: 110 },
  { colKey: 'ops', title: '操作', width: 100 },
];

const loadError = ref('');

async function loadWords() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.adminListForbiddenWords({
      category: categoryFilter.value || undefined,
      q: keywordFilter.value.trim() || undefined,
    });
    words.value = res.items || res.words || [];
  } catch (err) {
    const msg = err instanceof ApiError ? err.message : '加载违禁词库失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    loading.value = false;
  }
}

async function submitBatchAdd() {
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
    site.notify(`已写入 ${res.added ?? list.length} 条违禁词规则`, 'success');
    batchInput.value = '';
    addDialogOpen.value = false;
    await loadWords();
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '新增违禁词失败', 'error');
  } finally {
    adding.value = false;
  }
}

async function toggleEnabled(row: ForbiddenWordItem, nextVal: boolean) {
  const prev = row.isEnabled;
  row.isEnabled = nextVal;
  try {
    await api.adminUpdateForbiddenWord({ id: row.id, isEnabled: nextVal });
    site.notify(nextVal ? '已启用词条' : '已禁用词条', 'success', 1500);
  } catch (err) {
    row.isEnabled = prev;
    site.notify(err instanceof ApiError ? err.message : '更新状态失败', 'error');
  }
}

async function updateAction(row: ForbiddenWordItem, action: ForbiddenWordAction) {
  const prev = row.action;
  row.action = action;
  try {
    await api.adminUpdateForbiddenWord({ id: row.id, action });
    site.notify('已更新处置策略', 'success', 1800);
  } catch (err) {
    row.action = prev;
    site.notify(err instanceof ApiError ? err.message : '更新策略失败', 'error');
  }
}

async function removeWord(row: ForbiddenWordItem) {
  const ok = await confirmAction({
    title: '删除违禁词',
    message: `确定删除违禁词「${row.word}」吗？`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.adminDeleteForbiddenWord(row.id);
    words.value = words.value.filter((w) => w.id !== row.id);
    site.notify('已删除词条', 'info', 2000);
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '删除失败', 'error');
  }
}

async function runLiveTest() {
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
</script>

<template>
  <div class="flex flex-col gap-5">
    <!-- Live Tester -->
    <t-card title="词库测试" :bordered="true">
      <div class="flex flex-col gap-3">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <t-input v-model="testTitle" placeholder="标题" @enter="runLiveTest" />
          <t-input v-model="testContent" placeholder="待测文本" @enter="runLiveTest" />
        </div>
        <div class="flex justify-end">
          <t-button theme="primary" size="small" :loading="testing" @click="runLiveTest">
            检测
          </t-button>
        </div>

        <Transition name="ds-expand">
          <div
            v-if="testResult"
            class="p-3.5 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] flex flex-col gap-2 text-[0.8125rem]"
            style="background: var(--ds-color-surface-soft)"
          >
            <div class="flex items-center gap-2 flex-wrap">
              <span>判定结果：</span>
              <t-tag
                :theme="
                  testResult.decision === 'block'
                    ? 'danger'
                    : testResult.decision === 'review'
                      ? 'warning'
                      : testResult.decision === 'replace'
                        ? 'primary'
                        : 'success'
                "
              >
                {{ testResult.decision }}
              </t-tag>
              <t-tag v-for="w in testResult.matchedWords || []" :key="w" theme="danger" variant="light" size="small">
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
    <t-card title="违禁词" :bordered="true">
      <template #actions>
        <div class="flex items-center gap-2 flex-wrap">
          <t-select v-model="categoryFilter" placeholder="分类" clearable style="width: 120px" size="small" @change="loadWords">
            <t-option v-for="c in FORBIDDEN_WORD_CATEGORIES" :key="c" :value="c" :label="CATEGORY_LABELS[c]" />
          </t-select>
          <t-input
            v-model="keywordFilter"
            placeholder="搜索…"
            size="small"
            style="width: 160px"
            @enter="loadWords"
          />
          <t-button size="small" variant="outline" @click="loadWords">筛选</t-button>
          <t-button size="small" theme="primary" @click="addDialogOpen = true">新增</t-button>
        </div>
      </template>

      <Transition name="ds-expand">
        <t-alert v-if="loadError" theme="error" :message="loadError" class="mb-3">
          <template #operation>
            <t-button size="small" variant="outline" @click="loadWords">重试</t-button>
          </template>
        </t-alert>
      </Transition>

      <div class="overflow-x-auto">
        <t-table
          row-key="id"
          :data="words"
          :columns="columns"
          :loading="loading"
          size="small"
          stripe
          hover
          empty="暂无违禁词规则"
        >
          <template #category="{ row }">
            <t-tag variant="outline" size="small">
              {{ CATEGORY_LABELS[row.category as ForbiddenWordCategory] || row.category }}
            </t-tag>
          </template>
          <template #action="{ row }">
            <t-select
              :value="row.action"
              size="small"
              style="width: 112px"
              @change="(val: unknown) => updateAction(row, val as ForbiddenWordAction)"
            >
              <t-option v-for="a in FORBIDDEN_WORD_ACTIONS" :key="a" :value="a" :label="ACTION_LABELS[a].label" />
            </t-select>
          </template>
          <template #isEnabled="{ row }">
            <t-switch
              :value="row.isEnabled"
              :aria-label="`${row.isEnabled ? '禁用' : '启用'}违禁词 ${row.word}`"
              @change="(val: unknown) => toggleEnabled(row, Boolean(val))"
            />
          </template>
          <template #ops="{ row }">
            <t-button size="small" variant="text" theme="danger" @click="removeWord(row)">删除</t-button>
          </template>
        </t-table>
      </div>
    </t-card>

    <!-- Batch Add Dialog -->
    <t-dialog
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
            placeholder="每行一个词条"
          />
        </div>
      </div>
    </t-dialog>
  </div>
</template>
