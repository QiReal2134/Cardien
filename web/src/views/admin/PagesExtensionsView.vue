<script setup lang="ts">
import { confirmAction } from '@web/composables/useConfirm';
import { useUnsavedChanges } from '@web/composables/useUnsavedChanges';
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { api, ApiError, type CustomPageItem, type RuntimeExtensionItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import AdminSwitch from './AdminSwitch.vue';

const site = useSiteStore();
type Section = 'pages' | 'extensions' | 'mail';
const loading = reactive({ pages: true, extensions: true, mail: true });
const errors = reactive({ pages: '', extensions: '', mail: '' });
const generation = { pages: 0, extensions: 0, mail: 0 };
const deleting = ref('');
const testingIds = ref<Set<string>>(new Set());
const pages = ref<CustomPageItem[]>([]);
const extensions = ref<RuntimeExtensionItem[]>([]);
const mailStats = ref<{ smtpConfigured: boolean; active: number; unsubscribed: number } | null>(null);
let isUnmounted = false;

const editingPage = ref<Partial<CustomPageItem> | null>(null);
const pageSnapshot = ref('');
const savingPage = ref(false);

const editingExt = ref<{
  id?: string;
  name: string;
  kind: 'webhook' | 'widget';
  enabled: boolean;
  url: string;
  secret: string;
  events: string;
  slot: string;
  title: string;
  content: string;
} | null>(null);
const extSnapshot = ref('');
const savingExt = ref(false);

const isPageDirty = computed(() => Boolean(editingPage.value) && JSON.stringify(editingPage.value) !== pageSnapshot.value);
const isExtDirty = computed(() => Boolean(editingExt.value) && JSON.stringify(editingExt.value) !== extSnapshot.value);
useUnsavedChanges(() => isPageDirty.value || isExtDirty.value, '离开后未保存的内容将丢失。');

async function confirmDiscardPage(): Promise<boolean> {
  if (!isPageDirty.value) return true;
  return confirmAction({
    title: '放弃未保存的页面？',
    message: '当前页面修改尚未保存。',
    confirmText: '放弃',
    danger: true,
  });
}

async function confirmDiscardExt(): Promise<boolean> {
  if (!isExtDirty.value) return true;
  return confirmAction({
    title: '放弃未保存的扩展？',
    message: '当前扩展修改尚未保存。',
    confirmText: '放弃',
    danger: true,
  });
}

async function load(section: Section) {
  const seq = ++generation[section];
  loading[section] = true;
  errors[section] = '';
  try {
    if (section === 'pages') {
      const res = await api.adminListPages();
      if (!isUnmounted && seq === generation.pages) pages.value = res.pages ?? [];
    } else if (section === 'extensions') {
      const res = await api.adminListExtensions();
      if (!isUnmounted && seq === generation.extensions) extensions.value = res.extensions ?? [];
    } else {
      const res = await api.adminNewsletterStats();
      if (!isUnmounted && seq === generation.mail) mailStats.value = res;
    }
  } catch (err) {
    if (!isUnmounted && seq === generation[section]) {
      errors[section] = err instanceof ApiError ? err.message : '加载失败';
    }
  } finally {
    if (!isUnmounted && seq === generation[section]) loading[section] = false;
  }
}

async function openNewPage() {
  if (isPageDirty.value && (!await confirmDiscardPage() || isUnmounted)) return;
  editingPage.value = { slug: '', title: '', summary: '', content: '', isPublished: true, showInNav: true, sortOrder: 100 };
  pageSnapshot.value = JSON.stringify(editingPage.value);
}

async function editPage(p: CustomPageItem) {
  if (isPageDirty.value && (!await confirmDiscardPage() || isUnmounted)) return;
  editingPage.value = { ...p };
  pageSnapshot.value = JSON.stringify(editingPage.value);
}

async function cancelEditPage() {
  if (isPageDirty.value && (!await confirmDiscardPage() || isUnmounted)) return;
  editingPage.value = null;
  pageSnapshot.value = '';
}

async function savePage() {
  if (!editingPage.value || savingPage.value || isUnmounted) return;
  savingPage.value = true;
  try {
    await api.adminSavePage({
      ...(editingPage.value.id ? { id: editingPage.value.id } : {}),
      slug: String(editingPage.value.slug || '').trim().toLowerCase(),
      title: String(editingPage.value.title || '').trim(),
      summary: String(editingPage.value.summary || '').trim(),
      content: String(editingPage.value.content || '').trim(),
      isPublished: editingPage.value.isPublished !== false,
      showInNav: editingPage.value.showInNav !== false,
      sortOrder: Number(editingPage.value.sortOrder ?? 100),
    });
    if (isUnmounted) return;
    site.notify('页面已保存', 'success');
    editingPage.value = null;
    pageSnapshot.value = '';
    await load('pages');
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '保存失败', 'error');
  } finally {
    if (!isUnmounted) savingPage.value = false;
  }
}

async function removeItem(section: 'pages' | 'extensions', id: string, name: string) {
  if (deleting.value || savingPage.value || savingExt.value || isUnmounted) return;
  deleting.value = id;
  try {
    if (!await confirmAction({
      title: section === 'pages' ? '永久删除页面？' : '永久删除扩展？',
      message: name, danger: true, confirmText: '删除',
    })) return;
    if (isUnmounted) return;
    if (section === 'pages') {
      await api.adminDeletePage(id);
      if (isUnmounted) return;
      if (editingPage.value?.id === id) {
        editingPage.value = null;
        pageSnapshot.value = '';
      }
    } else {
      await api.adminDeleteExtension(id);
      if (isUnmounted) return;
      if (editingExt.value?.id === id) {
        editingExt.value = null;
        extSnapshot.value = '';
      }
    }
    site.notify('已删除', 'success');
    await load(section);
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '删除失败', 'error');
  } finally {
    if (!isUnmounted) deleting.value = '';
  }
}

async function openNewExt(kind: 'webhook' | 'widget') {
  if (isExtDirty.value && (!await confirmDiscardExt() || isUnmounted)) return;
  editingExt.value = {
    name: '',
    kind,
    enabled: true,
    url: '',
    secret: '',
    events: 'post.published,post.commented',
    slot: 'sidebar',
    title: '',
    content: '',
  };
  extSnapshot.value = JSON.stringify(editingExt.value);
}

async function editExt(ext: RuntimeExtensionItem) {
  if (isExtDirty.value && (!await confirmDiscardExt() || isUnmounted)) return;
  const cfg = ext.configJson || {};
  editingExt.value = {
    id: ext.id,
    name: ext.name,
    kind: ext.kind,
    enabled: ext.enabled,
    url: typeof cfg.url === 'string' ? cfg.url : '',
    secret: typeof cfg.secret === 'string' ? cfg.secret : '',
    events: Array.isArray(cfg.events) ? cfg.events.join(',') : 'post.published',
    slot: typeof cfg.slot === 'string' ? cfg.slot : 'sidebar',
    title: typeof cfg.title === 'string' ? cfg.title : ext.name,
    content: typeof cfg.content === 'string' ? cfg.content : '',
  };
  extSnapshot.value = JSON.stringify(editingExt.value);
}

async function cancelEditExt() {
  if (isExtDirty.value && (!await confirmDiscardExt() || isUnmounted)) return;
  editingExt.value = null;
  extSnapshot.value = '';
}

async function saveExt() {
  if (!editingExt.value || savingExt.value || isUnmounted) return;
  savingExt.value = true;
  try {
    const e = editingExt.value;
    const config =
      e.kind === 'webhook'
        ? {
            url: e.url.trim(),
            secret: e.secret.trim(),
            events: e.events.split(',').map((s) => s.trim()).filter(Boolean),
          }
        : {
            slot: e.slot.trim() || 'sidebar',
            title: e.title.trim() || e.name.trim(),
            content: e.content,
          };
    await api.adminSaveExtension({
      ...(e.id ? { id: e.id } : {}),
      name: e.name.trim(),
      kind: e.kind,
      enabled: e.enabled,
      config,
    });
    if (isUnmounted) return;
    site.notify('扩展已保存', 'success');
    editingExt.value = null;
    extSnapshot.value = '';
    await load('extensions');
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '保存失败', 'error');
  } finally {
    if (!isUnmounted) savingExt.value = false;
  }
}

async function testWebhook(id: string) {
  if (testingIds.value.has(id) || isUnmounted) return;
  const next = new Set(testingIds.value);
  next.add(id);
  testingIds.value = next;
  try {
    await api.adminTestExtension(id);
    if (isUnmounted) return;
    site.notify('已触发测试投递', 'success');
    await load('extensions');
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '测试失败', 'error');
  } finally {
    if (!isUnmounted) {
      const after = new Set(testingIds.value);
      after.delete(id);
      testingIds.value = after;
    }
  }
}

onMounted(() => {
  void load('pages');
  void load('extensions');
  void load('mail');
});

onUnmounted(() => {
  isUnmounted = true;
  generation.pages += 1;
  generation.extensions += 1;
  generation.mail += 1;
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <t-card title="独立页面" :bordered="true" :loading="loading.pages">
      <template #actions>
        <t-button size="small" theme="primary" :variant="editingPage ? 'text' : 'base'" @click="openNewPage">新建页面</t-button>
      </template>

      <div v-if="editingPage" class="mb-4 pb-4 border-b border-[var(--ds-color-border)] flex flex-col gap-3">
        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          <t-input v-model="editingPage.title" aria-label="页面标题" :maxlength="120" placeholder="页面标题" />
          <t-input v-model="editingPage.slug" aria-label="路径 slug" :maxlength="64" placeholder="路径 slug" />
          <t-input v-model="editingPage.sortOrder" type="number" aria-label="排序" :min="0" :max="9999" placeholder="排序" />
        </div>
        <t-input v-model="editingPage.summary" aria-label="摘要" :maxlength="240" placeholder="摘要" />
        <t-textarea v-model="editingPage.content" aria-label="Markdown 正文" :maxlength="60000" :autosize="{ minRows: 5, maxRows: 12 }" placeholder="Markdown 正文" />
        <div class="flex items-center gap-6 flex-wrap">
          <label class="flex items-center gap-2 text-sm"><span>公开展示</span><AdminSwitch v-model="editingPage.isPublished" /></label>
          <label class="flex items-center gap-2 text-sm"><span>显示在导航</span><AdminSwitch v-model="editingPage.showInNav" /></label>
          <div class="ml-auto flex gap-2">
            <t-button size="small" variant="text" @click="cancelEditPage">取消</t-button>
            <t-button size="small" theme="primary" :disabled="!!deleting" :loading="savingPage" @click="savePage">保存</t-button>
          </div>
        </div>
      </div>

      <div v-if="errors.pages" role="alert" class="flex gap-2 items-center text-sm text-[var(--ds-color-danger)]">
        {{ errors.pages }}
        <button type="button" class="ds-btn ds-btn--sm" @click="load('pages')">重试</button>
      </div>
      <div v-else-if="!pages.length" class="text-sm text-[var(--ds-color-text-3)]">暂无独立页面</div>
      <div v-else class="flex flex-col divide-y divide-[var(--ds-color-border)]">
        <div v-for="p in pages" :key="p.id" class="py-3 flex flex-wrap items-center gap-3">
          <div class="min-w-0 grow basis-64 wrap-anywhere">
            <div class="font-medium">{{ p.title }} <code class="text-xs text-[var(--ds-color-text-3)]">/page/{{ p.slug }}</code></div>
            <div class="text-xs text-[var(--ds-color-text-3)]">{{ p.isPublished ? '已发布' : '未发布' }} · {{ p.showInNav ? '导航可见' : '隐藏导航' }}</div>
          </div>
          <div class="ml-auto flex flex-wrap gap-1">
            <t-button size="small" variant="text" theme="primary" @click="editPage(p)">编辑</t-button>
            <t-button size="small" variant="text" theme="danger" :disabled="!!deleting || savingPage || savingExt" @click="removeItem('pages', p.id, p.title)">删除</t-button>
          </div>
        </div>
      </div>
    </t-card>

    <t-card title="动态扩展" :bordered="true" :loading="loading.extensions">
      <template #actions>
        <div class="flex flex-wrap gap-1">
          <t-button size="small" variant="text" theme="primary" @click="openNewExt('widget')">新增挂件</t-button>
          <t-button size="small" variant="text" theme="primary" @click="openNewExt('webhook')">新增 Webhook</t-button>
        </div>
      </template>

      <div v-if="editingExt" class="mb-4 pb-4 border-b border-[var(--ds-color-border)] flex flex-col gap-3">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <t-input v-model="editingExt.name" aria-label="扩展名称" :maxlength="80" placeholder="扩展名称" />
          <label class="flex items-center gap-2 text-sm"><span>启用</span><AdminSwitch v-model="editingExt.enabled" /></label>
        </div>
        <template v-if="editingExt.kind === 'webhook'">
          <t-input v-model="editingExt.url" aria-label="Webhook URL" :maxlength="500" placeholder="Webhook URL" />
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
            <t-input v-model="editingExt.secret" type="password" autocomplete="new-password" aria-label="HMAC-SHA256 密钥" :maxlength="256" placeholder="HMAC-SHA256 密钥" />
            <t-input v-model="editingExt.events" aria-label="事件列表" :maxlength="240" placeholder="事件列表" />
          </div>
        </template>
        <template v-else>
          <t-input v-model="editingExt.title" aria-label="挂件标题" :maxlength="80" placeholder="挂件标题" />
          <t-textarea v-model="editingExt.content" aria-label="挂件 Markdown 内容" :maxlength="10000" :autosize="{ minRows: 3, maxRows: 8 }" placeholder="挂件 Markdown 内容" />
        </template>
        <div class="flex justify-end gap-2">
          <t-button size="small" variant="text" @click="cancelEditExt">取消</t-button>
          <t-button size="small" theme="primary" :disabled="!!deleting" :loading="savingExt" @click="saveExt">保存</t-button>
        </div>
      </div>

      <div v-if="errors.extensions" role="alert" class="flex gap-2 items-center text-sm text-[var(--ds-color-danger)]">
        {{ errors.extensions }}
        <button type="button" class="ds-btn ds-btn--sm" @click="load('extensions')">重试</button>
      </div>
      <div v-else-if="!extensions.length" class="text-sm text-[var(--ds-color-text-3)]">暂无运行时扩展</div>
      <div v-else class="flex flex-col divide-y divide-[var(--ds-color-border)]">
        <div v-for="ext in extensions" :key="ext.id" class="py-3 flex flex-wrap items-center gap-3">
          <div class="min-w-0 grow basis-64 wrap-anywhere">
            <div class="font-medium">{{ ext.name }} <t-tag size="small">{{ ext.kind }}</t-tag></div>
            <div class="text-xs text-[var(--ds-color-text-3)]">
              {{ ext.enabled ? '已启用' : '已停用' }}
              <span v-if="ext.lastStatus"> · 最近状态：{{ ext.lastStatus }}</span>
            </div>
            <div v-if="ext.lastError" role="alert" class="mt-1 text-xs text-[var(--ds-color-danger)]">
              最近错误：{{ ext.lastError }}
            </div>
          </div>
          <div class="ml-auto flex flex-wrap gap-1">
            <t-button
              v-if="ext.kind === 'webhook'"
              size="small"
              variant="text"
              :loading="testingIds.has(ext.id)"
              :disabled="testingIds.has(ext.id) || !!deleting || savingExt"
              @click="testWebhook(ext.id)"
            >测试</t-button>
            <t-button size="small" variant="text" theme="primary" @click="editExt(ext)">编辑</t-button>
            <t-button size="small" variant="text" theme="danger" :disabled="!!deleting || savingPage || savingExt" @click="removeItem('extensions', ext.id, ext.name)">删除</t-button>
          </div>
        </div>
      </div>
    </t-card>

    <t-card :loading="loading.mail" title="邮件订阅" :bordered="true">
      <div v-if="errors.mail" role="alert" class="flex gap-2 items-center text-sm text-[var(--ds-color-danger)]">
        {{ errors.mail }}
        <button type="button" class="ds-btn ds-btn--sm" @click="load('mail')">重试</button>
      </div>
      <div v-else-if="mailStats" class="flex items-center gap-6 text-sm flex-wrap">
        <span>SMTP 状态：<strong>{{ mailStats.smtpConfigured ? '已配置' : '未配置' }}</strong></span>
        <span>活跃订阅：<strong>{{ mailStats.active }}</strong></span>
        <span>已退订：<strong>{{ mailStats.unsubscribed }}</strong></span>
      </div>
    </t-card>
  </div>
</template>
