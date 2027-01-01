<script setup lang="ts">
import AdminDialog from './AdminDialog.vue';
import AdminSwitch from './AdminSwitch.vue';
import ResponsiveTable from './ResponsiveTable.vue';
import { onMounted, onUnmounted, ref } from 'vue';
import { api, ApiError, type BlockItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { confirmAction } from '@web/composables/useConfirm';

const site = useSiteStore();

const blocks = ref<BlockItem[]>([]);
const loading = ref(false);
const loadError = ref('');
const saving = ref(false);
const deletingIds = ref<Set<string>>(new Set());
let loadSeq = 0;
let isUnmounted = false;

// Create form
const createOpen = ref(false);
const newSlug = ref('');
const newName = ref('');
const newDescription = ref('');
const newIsAnonymous = ref(false);
const newIsPrivate = ref(false);
const newSortOrder = ref(100);

// Edit dialog
const editOpen = ref(false);
const editingId = ref('');
const editSlug = ref('');
const editName = ref('');
const editDescription = ref('');
const editIsAnonymous = ref(false);
const editIsPrivate = ref(false);
const editSortOrder = ref(0);

const columns = [
  { colKey: 'name', title: '板块', minWidth: 180 },
  { colKey: 'slug', title: '标识', width: 140 },
  { colKey: 'flags', title: '属性', width: 124 },
  { colKey: 'sortOrder', title: '排序', width: 90 },
  { colKey: 'postCount', title: '内容数', width: 90 },
  { colKey: 'ops', title: '操作', width: 130 },
];

async function loadBlocks(fresh = false) {
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.listBlocks(fresh ? { fresh: true } : undefined);
    if (isUnmounted || seq !== loadSeq) return;
    blocks.value = res.blocks || [];
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载板块失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) loading.value = false;
  }
}

function openCreate() {
  newSlug.value = '';
  newName.value = '';
  newDescription.value = '';
  newIsAnonymous.value = false;
  newIsPrivate.value = false;
  newSortOrder.value = (blocks.value.at(-1)?.sortOrder ?? 0) + 10;
  createOpen.value = true;
}

async function submitCreate() {
  if (saving.value) return;
  const slug = newSlug.value.trim();
  const name = newName.value.trim();
  if (!slug || !name) {
    site.notify('请填写板块标识与名称', 'warning');
    return;
  }
  saving.value = true;
  try {
    await api.adminCreateBlock({
      slug,
      name,
      description: newDescription.value.trim(),
      isAnonymous: newIsAnonymous.value,
      isPrivate: newIsPrivate.value,
      sortOrder: newSortOrder.value,
    });
    if (isUnmounted) return;
    site.notify('板块已创建', 'success');
    createOpen.value = false;
    await loadBlocks(true);
    if (isUnmounted) return;
    await site.refreshBlocks(true);
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '创建板块失败', 'error');
  } finally {
    if (!isUnmounted) saving.value = false;
  }
}

function openEdit(row: BlockItem) {
  editingId.value = row.id;
  editSlug.value = row.slug;
  editName.value = row.name;
  editDescription.value = row.description || '';
  editIsAnonymous.value = Boolean(row.isAnonymous);
  editIsPrivate.value = Boolean(row.isPrivate);
  editSortOrder.value = row.sortOrder ?? 0;
  editOpen.value = true;
}

async function submitEdit() {
  if (saving.value) return;
  const name = editName.value.trim();
  if (!name) {
    site.notify('板块名称不能为空', 'warning');
    return;
  }
  saving.value = true;
  try {
    await api.adminUpdateBlock({
      id: editingId.value,
      name,
      description: editDescription.value.trim(),
      isAnonymous: editIsAnonymous.value,
      isPrivate: editIsPrivate.value,
      sortOrder: editSortOrder.value,
    });
    if (isUnmounted) return;
    site.notify('板块已更新', 'success');
    editOpen.value = false;
    await loadBlocks(true);
    if (isUnmounted) return;
    await site.refreshBlocks(true);
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '更新板块失败', 'error');
  } finally {
    if (!isUnmounted) saving.value = false;
  }
}

async function removeBlock(row: BlockItem) {
  if (deletingIds.value.has(row.id)) return;
  const nextSet = new Set(deletingIds.value);
  nextSet.add(row.id);
  deletingIds.value = nextSet;
  try {
    const ok = await confirmAction({
      title: '删除板块',
      message: `确定删除「${row.name}」吗？`,
      confirmText: '删除',
      danger: true,
    });
    if (!ok || isUnmounted) return;

    await api.adminDeleteBlock(row.id);
    if (isUnmounted) return;
    site.notify('板块已删除', 'success');
    await loadBlocks(true);
    if (isUnmounted) return;
    await site.refreshBlocks(true);
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '删除板块失败', 'error');
  } finally {
    if (!isUnmounted) {
      const afterSet = new Set(deletingIds.value);
      afterSet.delete(row.id);
      deletingIds.value = afterSet;
    }
  }
}

onMounted(() => {
  void loadBlocks();
});
onUnmounted(() => {
  isUnmounted = true;
  ++loadSeq;
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <t-card :bordered="true">
      <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
        <span class="text-sm text-[var(--ds-color-text-3)] tabular-nums" role="status">
          {{ loading ? '加载中…' : `共 ${blocks.length} 个板块` }}
        </span>
        <div class="flex items-center gap-2">
          <t-button variant="outline" :loading="loading" @click="loadBlocks(true)">刷新</t-button>
          <t-button theme="primary" @click="openCreate">新建板块</t-button>
        </div>
      </div>

      <Transition name="ds-expand">
        <t-alert v-if="loadError" theme="error" :message="loadError" class="mb-3">
          <template #operation>
            <t-button size="small" variant="outline" @click="loadBlocks(true)">重试</t-button>
          </template>
        </t-alert>
      </Transition>

      <div class="overflow-x-auto">
        <ResponsiveTable
          :data="blocks"
          :columns="columns"
          :loading="loading"
          empty="暂无板块"
        >
          <template #name="{ row }">
            <div class="font-medium wrap-anywhere">{{ row.name }}</div>
            <div v-if="row.description" class="mt-1 text-[0.8125rem] font-normal text-[var(--ds-color-text-3)] wrap-anywhere line-clamp-2" :title="row.description">
              {{ row.description }}
            </div>
          </template>
          <template #slug="{ row }">
            <code class="text-[0.8125rem] wrap-anywhere">{{ row.slug }}</code>
          </template>
          <template #flags="{ row }">
            <div class="flex items-center gap-1 flex-wrap">
              <t-tag v-if="row.isAnonymous" size="small" variant="light">匿名</t-tag>
              <t-tag v-if="row.isPrivate" size="small" theme="warning" variant="light">私密</t-tag>
              <span v-if="!row.isAnonymous && !row.isPrivate" class="text-[0.75rem] text-[var(--ds-color-text-3)]">公开</span>
            </div>
          </template>
          <template #sortOrder="{ row }">
            <span class="tabular-nums text-[0.8125rem]">{{ row.sortOrder ?? 0 }}</span>
          </template>
          <template #postCount="{ row }">
            <span class="tabular-nums text-[0.8125rem]">{{ row.postCount ?? 0 }}</span>
          </template>
          <template #ops="{ row }">
            <t-button size="small" variant="text" theme="primary" @click="openEdit(row)">编辑</t-button>
            <t-button size="small" variant="text" theme="danger" :disabled="deletingIds.has(row.id)" @click="removeBlock(row)">删除</t-button>
          </template>
        </ResponsiveTable>
      </div>
    </t-card>

    <AdminDialog
      v-model:visible="createOpen"
      header="新建板块"
      width="min(520px, 92vw)"
      confirm-btn="创建"
      :confirm-loading="saving"
      @confirm="submitCreate"
    >
      <div class="flex flex-col gap-3">
        <div>
          <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">板块标识</div>
          <t-input v-model="newSlug" :maxlength="32" placeholder="2–32 位小写字母、数字、- 或 _" />
        </div>
        <div>
          <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">板块名称</div>
          <t-input v-model="newName" :maxlength="24" />
        </div>
        <div>
          <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">简介</div>
          <t-textarea v-model="newDescription" :maxlength="120" :autosize="{ minRows: 2, maxRows: 4 }" />
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">排序</div>
            <t-input-number v-model="newSortOrder" :min="0" :max="9999" style="width: 100%" />
          </div>
          <div class="flex flex-col justify-center gap-2">
            <label class="inline-flex items-center gap-2 text-[0.8125rem] cursor-pointer">
              <AdminSwitch v-model="newIsAnonymous" />
              <span>默认匿名</span>
            </label>
            <label class="inline-flex items-center gap-2 text-[0.8125rem] cursor-pointer">
              <AdminSwitch v-model="newIsPrivate" />
              <span>私密板块</span>
            </label>
          </div>
        </div>
      </div>
    </AdminDialog>

    <AdminDialog
      v-model:visible="editOpen"
      :header="`编辑板块 · ${editSlug}`"
      width="min(520px, 92vw)"
      confirm-btn="保存"
      :confirm-loading="saving"
      @confirm="submitEdit"
    >
      <div class="flex flex-col gap-3">
        <div>
          <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">板块名称</div>
          <t-input v-model="editName" :maxlength="24" />
        </div>
        <div>
          <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">简介</div>
          <t-textarea v-model="editDescription" :maxlength="120" :autosize="{ minRows: 2, maxRows: 4 }" />
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">排序</div>
            <t-input-number v-model="editSortOrder" :min="0" :max="9999" style="width: 100%" />
          </div>
          <div class="flex flex-col justify-center gap-2">
            <label class="inline-flex items-center gap-2 text-[0.8125rem] cursor-pointer">
              <AdminSwitch v-model="editIsAnonymous" />
              <span>默认匿名</span>
            </label>
            <label class="inline-flex items-center gap-2 text-[0.8125rem] cursor-pointer">
              <AdminSwitch v-model="editIsPrivate" />
              <span>私密板块</span>
            </label>
          </div>
        </div>
      </div>
    </AdminDialog>
  </div>
</template>
