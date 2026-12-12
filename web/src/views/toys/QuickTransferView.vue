<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { api } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { TOY_TRANSFER_MAX_FILE_BYTES } from '@shared/schemas/toys';
import { formatUnicodeUrl } from '@web/utils/punycode';
import IconSvg from '@web/components/IconSvg.vue';

const route = useRoute();
const router = useRouter();
const site = useSiteStore();

const activeTab = ref<'send' | 'receive'>('send');

// 发送状态
const textContent = ref('');
const selectedFile = ref<File | null>(null);
const ttlMinutes = ref<10 | 60 | 1440>(1440);
const sending = ref(false);
const sendError = ref('');
const createdResult = ref<{
  code: string;
  expiresAt: string;
  hasText: boolean;
  hasFile: boolean;
  fileName?: string | null;
  fileSize?: number | null;
} | null>(null);

// 提取状态
const lookupCode = ref('');
const loadingLookup = ref(false);
const lookupError = ref('');
const fetchedItem = ref<{
  code: string;
  textContent: string | null;
  fileName: string | null;
  fileMime: string | null;
  fileSize: number | null;
  expiresAt: string;
  createdAt: string;
} | null>(null);

const fileInputRef = ref<HTMLInputElement | null>(null);

function formatSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatExpiry(iso: string): string {
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function onFileSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  sendError.value = '';
  if (!file) {
    selectedFile.value = null;
    return;
  }
  if (file.size > TOY_TRANSFER_MAX_FILE_BYTES) {
    sendError.value = '文件大小不能超过 10 MB';
    input.value = '';
    selectedFile.value = null;
    return;
  }
  selectedFile.value = file;
}

function clearFile() {
  selectedFile.value = null;
  if (fileInputRef.value) fileInputRef.value.value = '';
}

async function submitSend() {
  sendError.value = '';
  const text = textContent.value.trim();
  const file = selectedFile.value;
  if (!text && !file) {
    sendError.value = '请输入文字/代码或选择文件';
    return;
  }

  sending.value = true;
  try {
    if (file) {
      const fd = new FormData();
      fd.append('file', file);
      if (text) fd.append('textContent', text);
      fd.append('ttlMinutes', String(ttlMinutes.value));
      createdResult.value = await api.uploadTransferFile(fd);
    } else {
      createdResult.value = await api.createTransferText({
        textContent: text,
        ttlMinutes: ttlMinutes.value,
      });
    }
    textContent.value = '';
    clearFile();
    site.notify('取件码已生成', 'success');
  } catch (err) {
    sendError.value = err instanceof Error ? err.message : '发送失败';
  } finally {
    sending.value = false;
  }
}

async function fetchByCode(rawCode?: string) {
  const code = (rawCode ?? lookupCode.value).trim();
  if (!/^\d{6}$/.test(code)) {
    lookupError.value = '请输入 6 位数字取件码';
    return;
  }
  lookupError.value = '';
  loadingLookup.value = true;
  fetchedItem.value = null;
  try {
    fetchedItem.value = await api.getTransfer(code);
    if (route.params.code !== code) {
      router.replace(`/toys/transfer/${code}`);
    }
  } catch (err) {
    lookupError.value = err instanceof Error ? err.message : '取件码不存在或已过期';
  } finally {
    loadingLookup.value = false;
  }
}

async function copyText(val: string, label = '已复制') {
  try {
    await navigator.clipboard.writeText(val);
    site.notify(label, 'success');
  } catch {
    site.notify('复制失败', 'error');
  }
}

const createdShareUrl = computed(() => {
  if (!createdResult.value) return '';
  return formatUnicodeUrl(`${window.location.origin}/toys/transfer/${createdResult.value.code}`);
});

const downloadUrl = computed(() => {
  if (!fetchedItem.value?.fileName) return '';
  return `/api/toys/transfer/download?code=${encodeURIComponent(fetchedItem.value.code)}`;
});

watch(
  () => route.params.code,
  (code) => {
    if (typeof code === 'string' && /^\d{6}$/.test(code)) {
      activeTab.value = 'receive';
      lookupCode.value = code;
      if (fetchedItem.value?.code === code) return;
      void fetchByCode(code);
    }
  }
);

onMounted(() => {
  const code = route.params.code;
  if (typeof code === 'string' && /^\d{6}$/.test(code)) {
    activeTab.value = 'receive';
    lookupCode.value = code;
    void fetchByCode(code);
  }
});
</script>

<template>
  <div class="max-w-[780px] mx-auto space-y-5">
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="flex items-center gap-3">
        <RouterLink to="/toys" class="ds-btn ds-btn--ghost ds-btn--sm">
          <IconSvg name="back" :size="16" />
          <span>玩具</span>
        </RouterLink>
        <h1 class="text-[1.25rem] font-semibold text-[var(--ds-color-text)] m-0">
          机房极速快传
        </h1>
      </div>
      <div class="inline-flex rounded-full p-1 bg-[var(--ds-color-surface-soft)]">
        <button
          type="button"
          :aria-pressed="activeTab === 'send'"
          class="flex-1 whitespace-nowrap px-5 py-2 rounded-full text-[0.875rem] font-medium transition-colors"
          :class="
            activeTab === 'send'
              ? 'bg-[var(--ds-color-surface)] text-[var(--ds-color-text)] shadow-xs'
              : 'text-[var(--ds-color-text-3)]'
          "
          @click="activeTab = 'send'"
        >
          发送
        </button>
        <button
          type="button"
          :aria-pressed="activeTab === 'receive'"
          class="flex-1 whitespace-nowrap px-5 py-2 rounded-full text-[0.875rem] font-medium transition-colors"
          :class="
            activeTab === 'receive'
              ? 'bg-[var(--ds-color-surface)] text-[var(--ds-color-text)] shadow-xs'
              : 'text-[var(--ds-color-text-3)]'
          "
          @click="activeTab = 'receive'"
        >
          取件
        </button>
      </div>
    </div>

    <!-- 发送面板 -->
    <div v-if="activeTab === 'send'" class="ds-card p-5 sm:p-6 space-y-4">
      <div v-if="createdResult" class="rounded-[var(--ds-radius-lg)] p-5 bg-[var(--ds-color-surface-soft)] text-center space-y-3">
        <div class="text-[0.8125rem] text-[var(--ds-color-text-3)]">6 位取件码</div>
        <div class="text-[2.25rem] font-bold tracking-[0.25em] font-mono text-[var(--ds-color-brand)]">
          {{ createdResult.code }}
        </div>
        <div class="text-[0.8125rem] text-[var(--ds-color-text-3)]">
          有效期至 {{ formatExpiry(createdResult.expiresAt) }}
        </div>
        <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
          <button
            type="button"
            class="ds-btn ds-btn--primary ds-btn--sm"
            @click="copyText(createdResult.code, '取件码已复制')"
          >
            <IconSvg name="copy" :size="15" />
            <span>复制取件码</span>
          </button>
          <button
            type="button"
            class="ds-btn ds-btn--sm"
            @click="copyText(createdShareUrl, '直达链接已复制')"
          >
            <IconSvg name="share" :size="15" />
            <span>复制直达链接</span>
          </button>
          <button
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm"
            @click="createdResult = null"
          >
            继续发送
          </button>
        </div>
      </div>

      <form v-else class="space-y-4" @submit.prevent="submitSend">
        <div class="space-y-1.5">
          <label for="transfer-text" class="block text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">
            文字或代码
          </label>
          <textarea
            id="transfer-text"
            v-model="textContent"
            rows="6"
            placeholder="粘贴文字、代码片段或网址..."
            class="ds-textarea w-full font-mono text-[0.875rem]"
          />
        </div>

        <div class="space-y-1.5">
          <span class="block text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">
            课件 / 文件
          </span>
          <div class="flex flex-wrap items-center gap-3">
            <input
              ref="fileInputRef"
              type="file"
              aria-label="选择文件"
              class="hidden"
              @change="onFileSelected"
            />
            <button
              type="button"
              class="ds-btn ds-btn--sm"
              @click="fileInputRef?.click()"
            >
              <IconSvg name="upload" :size="15" />
              <span>选择文件</span>
            </button>
            <span v-if="selectedFile" class="text-[0.875rem] text-[var(--ds-color-text-2)] flex items-center gap-2">
              <span class="truncate max-w-[260px]">{{ selectedFile.name }}</span>
              <span class="text-[var(--ds-color-text-3)]">({{ formatSize(selectedFile.size) }})</span>
              <button type="button" class="text-[var(--ds-color-danger)] hover:underline" @click="clearFile">
                移除
              </button>
            </span>
            <span v-else class="text-[0.8125rem] text-[var(--ds-color-text-3)]">
              最大 10 MB
            </span>
          </div>
        </div>

        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-[var(--ds-color-border)]">
          <div class="flex items-center gap-2">
            <label for="transfer-ttl" class="shrink-0 text-[0.8125rem] text-[var(--ds-color-text-3)]">有效期</label>
            <select id="transfer-ttl" v-model="ttlMinutes" class="ds-input h-9 text-[0.875rem]">
              <option :value="10">10 分钟</option>
              <option :value="60">1 小时</option>
              <option :value="1440">24 小时</option>
            </select>
          </div>
          <button type="submit" class="ds-btn ds-btn--primary" :disabled="sending">
            {{ sending ? '生成中...' : '生成 6 位取件码' }}
          </button>
        </div>

        <p v-if="sendError" class="text-[0.875rem] text-[var(--ds-color-danger)] m-0">
          {{ sendError }}
        </p>
      </form>
    </div>

    <!-- 取件面板 -->
    <div v-else class="ds-card p-5 sm:p-6 space-y-4">
      <form class="flex items-center gap-2" @submit.prevent="fetchByCode()">
        <input
          v-model="lookupCode"
          type="text"
          inputmode="numeric"
          maxlength="6"
          aria-label="6 位数字取件码"
          placeholder="输入 6 位数字取件码"
          class="ds-input flex-1 font-mono tracking-widest text-center text-[1.125rem]"
        />
        <button type="submit" class="ds-btn ds-btn--primary" :disabled="loadingLookup">
          {{ loadingLookup ? '查询中...' : '提取' }}
        </button>
      </form>

      <p v-if="lookupError" class="text-[0.875rem] text-[var(--ds-color-danger)] m-0">
        {{ lookupError }}
      </p>

      <div v-if="fetchedItem" class="space-y-4 pt-2 border-t border-[var(--ds-color-border)]">
        <div class="flex items-center justify-between text-[0.8125rem] text-[var(--ds-color-text-3)]">
          <span>取件码：<strong class="font-mono text-[var(--ds-color-text)]">{{ fetchedItem.code }}</strong></span>
          <span>有效期至 {{ formatExpiry(fetchedItem.expiresAt) }}</span>
        </div>

        <div v-if="fetchedItem.textContent" class="space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-[0.875rem] font-medium text-[var(--ds-color-text-2)]">文字 / 代码</span>
            <button
              type="button"
              class="ds-btn ds-btn--sm"
              @click="copyText(fetchedItem.textContent!, '内容已复制')"
            >
              <IconSvg name="copy" :size="14" />
              <span>复制</span>
            </button>
          </div>
          <pre class="p-4 rounded-[var(--ds-radius-md)] bg-[var(--ds-color-surface-soft)] text-[0.875rem] font-mono whitespace-pre-wrap break-all overflow-x-auto max-h-[420px]">{{ fetchedItem.textContent }}</pre>
        </div>

        <div
          v-if="fetchedItem.fileName"
          class="flex items-center justify-between gap-3 p-4 rounded-[var(--ds-radius-md)] bg-[var(--ds-color-surface-soft)]"
        >
          <div class="min-w-0">
            <div class="text-[0.9375rem] font-medium text-[var(--ds-color-text)] truncate">
              {{ fetchedItem.fileName }}
            </div>
            <div class="text-[0.8125rem] text-[var(--ds-color-text-3)]">
              {{ formatSize(fetchedItem.fileSize) }}
            </div>
          </div>
          <a :href="downloadUrl" class="ds-btn ds-btn--primary ds-btn--sm shrink-0">
            <IconSvg name="download" :size="15" />
            <span>下载文件</span>
          </a>
        </div>
      </div>
    </div>
  </div>
</template>
