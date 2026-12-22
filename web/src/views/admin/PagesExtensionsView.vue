<script setup lang="ts">
import { confirmAction } from '@web/composables/useConfirm';
import { onMounted, reactive, ref } from 'vue';
import { api, ApiError, type CustomPageItem, type RuntimeExtensionItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import AdminSwitch from './AdminSwitch.vue';

const site = useSiteStore();
type Section = 'pages' | 'extensions' | 'mail';
const loading = reactive({ pages: true, extensions: true, mail: true });
const errors = reactive({ pages: '', extensions: '', mail: '' });
const generation = { pages: 0, extensions: 0, mail: 0 };
const deleting = ref('');
const pages = ref<CustomPageItem[]>([]);
const extensions = ref<RuntimeExtensionItem[]>([]);
const mailStats = ref<{ smtpConfigured: boolean; active: number; unsubscribed: number } | null>(null);

const editingPage = ref<Partial<CustomPageItem> | null>(null);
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
const savingExt = ref(false);

async function load(section: Section) {
  const seq = ++generation[section];
  loading[section] = true;
  errors[section] = '';
  try {
    if (section === 'pages') {
      const res = await api.adminListPages();
      if (seq === generation.pages) pages.value = res.pages ?? [];
    } else if (section === 'extensions') {
      const res = await api.adminListExtensions();
      if (seq === generation.extensions) extensions.value = res.extensions ?? [];
    } else {
      const res = await api.adminNewsletterStats();
      if (seq === generation.mail) mailStats.value = res;
    }
  } catch (err) {
    if (seq === generation[section]) errors[section] = err instanceof ApiError ? err.message : '加载失败';
  } finally {
    if (seq === generation[section]) loading[section] = false;
  }
}

function openNewPage() {
  editingPage.value = { slug: '', title: '', summary: '', content: '', isPublished: true, showInNav: true, sortOrder: 100 };
}

function editPage(p: CustomPageItem) {
  editingPage.value = { ...p };
}

async function savePage() {
  if (!editingPage.value || savingPage.value) return;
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
    site.notify('页面已保存', 'success');
    editingPage.value = null;
    await load('pages');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '保存失败', 'error');
  } finally {
    savingPage.value = false;
  }
}

async function removeItem(section: 'pages' | 'extensions', id: string, name: string) {
  if (deleting.value || savingPage.value || savingExt.value) return;
  deleting.value = id;
  try {
    if (!await confirmAction({
      title: section === 'pages' ? '永久删除页面？' : '永久删除扩展？',
      message: name, danger: true, confirmText: '删除',
    })) return;
    if (section === 'pages') {
      await api.adminDeletePage(id);
      if (editingPage.value?.id === id) editingPage.value = null;
    } else {
      await api.adminDeleteExtension(id);
      if (editingExt.value?.id === id) editingExt.value = null;
    }
    site.notify('已删除', 'success');
    await load(section);
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '删除失败', 'error');
  } finally {
    deleting.value = '';
  }
}

function openNewExt(kind: 'webhook' | 'widget') {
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
}

function editExt(ext: RuntimeExtensionItem) {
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
}

async function saveExt() {
  if (!editingExt.value || savingExt.value) return;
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
    site.notify('扩展已保存', 'success');
    editingExt.value = null;
    await load('extensions');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '保存失败', 'error');
  } finally {
    savingExt.value = false;
  }
}

async function testWebhook(id: string) {
  try {
    await api.adminTestExtension(id);
    site.notify('已触发测试投递', 'success');
    await load('extensions');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '测试失败', 'error');
  }
}

onMounted(() => {
  void load('pages');
  void load('extensions');
  void load('mail');
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <t-card title="独立页面（/page/:slug）" :bordered="true" :loading="loading.pages">
      <template #actions>
        <t-button size="small" theme="primary" @click="openNewPage">新建页面</t-button>
      </template>

      <div v-if="editingPage" class="mb-4 p-4 border border-[var(--ds-color-border)] rounded-md flex flex-col gap-3">
        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          <t-input v-model="editingPage.title" placeholder="页面标题（如：关于本站）" />
          <t-input v-model="editingPage.slug" placeholder="路径 slug（如：about）" />
          <t-input v-model="editingPage.sortOrder" type="number" placeholder="排序（默认 100）" />
        </div>
        <t-input v-model="editingPage.summary" placeholder="摘要（可选）" />
        <t-textarea v-model="editingPage.content" :autosize="{ minRows: 5, maxRows: 12 }" placeholder="Markdown 正文" />
        <div class="flex items-center gap-6 flex-wrap">
          <label class="flex items-center gap-2 text-sm"><span>公开展示</span><AdminSwitch v-model="editingPage.isPublished" /></label>
          <label class="flex items-center gap-2 text-sm"><span>显示在导航</span><AdminSwitch v-model="editingPage.showInNav" /></label>
          <div class="ml-auto flex gap-2">
            <t-button size="small" variant="outline" @click="editingPage = null">取消</t-button>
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
        <div v-for="p in pages" :key="p.id" class="py-3 flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="font-medium">{{ p.title }} <code class="text-xs text-[var(--ds-color-text-3)]">/page/{{ p.slug }}</code></div>
            <div class="text-xs text-[var(--ds-color-text-3)]">{{ p.isPublished ? '已发布' : '未发布' }} · {{ p.showInNav ? '导航可见' : '隐藏导航' }}</div>
          </div>
          <div class="flex gap-2 shrink-0">
            <t-button size="small" variant="outline" @click="editPage(p)">编辑</t-button>
            <t-button size="small" variant="text" theme="danger" :disabled="!!deleting || savingPage || savingExt" @click="removeItem('pages', p.id, p.title)">删除</t-button>
          </div>
        </div>
      </div>
    </t-card>

    <t-card title="动态扩展（Webhooks & 挂件）" :bordered="true" :loading="loading.extensions">
      <template #actions>
        <div class="flex gap-2">
          <t-button size="small" variant="outline" @click="openNewExt('widget')">新增挂件</t-button>
          <t-button size="small" theme="primary" @click="openNewExt('webhook')">新增 Webhook</t-button>
        </div>
      </template>

      <div v-if="editingExt" class="mb-4 p-4 border border-[var(--ds-color-border)] rounded-md flex flex-col gap-3">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <t-input v-model="editingExt.name" placeholder="扩展名称" />
          <label class="flex items-center gap-2 text-sm"><span>启用</span><AdminSwitch v-model="editingExt.enabled" /></label>
        </div>
        <template v-if="editingExt.kind === 'webhook'">
          <t-input v-model="editingExt.url" placeholder="Webhook URL (https://...)" />
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <t-input v-model="editingExt.secret" placeholder="HMAC-SHA256 密钥（可选）" />
            <t-input v-model="editingExt.events" placeholder="事件（post.published,post.commented,user.registered,report.created）" />
          </div>
        </template>
        <template v-else>
          <t-input v-model="editingExt.title" placeholder="挂件标题" />
          <t-textarea v-model="editingExt.content" :autosize="{ minRows: 3, maxRows: 8 }" placeholder="挂件 Markdown 内容" />
        </template>
        <div class="flex justify-end gap-2">
          <t-button size="small" variant="outline" @click="editingExt = null">取消</t-button>
          <t-button size="small" theme="primary" :disabled="!!deleting" :loading="savingExt" @click="saveExt">保存</t-button>
        </div>
      </div>

      <div v-if="errors.extensions" role="alert" class="flex gap-2 items-center text-sm text-[var(--ds-color-danger)]">
        {{ errors.extensions }}
        <button type="button" class="ds-btn ds-btn--sm" @click="load('extensions')">重试</button>
      </div>
      <div v-else-if="!extensions.length" class="text-sm text-[var(--ds-color-text-3)]">暂无运行时扩展</div>
      <div v-else class="flex flex-col divide-y divide-[var(--ds-color-border)]">
        <div v-for="ext in extensions" :key="ext.id" class="py-3 flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="font-medium">{{ ext.name }} <t-tag size="small">{{ ext.kind }}</t-tag></div>
            <div class="text-xs text-[var(--ds-color-text-3)]">
              {{ ext.enabled ? '已启用' : '已停用' }}
              <span v-if="ext.lastStatus"> · 最近状态：{{ ext.lastStatus }}</span>
            </div>
          </div>
          <div class="flex gap-2 shrink-0">
            <t-button v-if="ext.kind === 'webhook'" size="small" variant="outline" @click="testWebhook(ext.id)">测试</t-button>
            <t-button size="small" variant="outline" @click="editExt(ext)">编辑</t-button>
            <t-button size="small" variant="text" theme="danger" :disabled="!!deleting || savingPage || savingExt" @click="removeItem('extensions', ext.id, ext.name)">删除</t-button>
          </div>
        </div>
      </div>
    </t-card>

    <t-card :loading="loading.mail" title="邮件订阅（SMTP Newsletter）" :bordered="true">
      <div v-if="errors.mail" role="alert" class="flex gap-2 items-center text-sm text-[var(--ds-color-danger)]">
        {{ errors.mail }}
        <button type="button" class="ds-btn ds-btn--sm" @click="load('mail')">重试</button>
      </div>
      <div v-else-if="mailStats" class="flex items-center gap-6 text-sm flex-wrap">
        <span>SMTP 状态：<strong>{{ mailStats.smtpConfigured ? '已配置' : '未配置（需设置 SMTP_HOST / SMTP_FROM）' }}</strong></span>
        <span>活跃订阅：<strong>{{ mailStats.active }}</strong></span>
        <span>已退订：<strong>{{ mailStats.unsubscribed }}</strong></span>
      </div>
    </t-card>
  </div>
</template>
