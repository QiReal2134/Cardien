<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, ApiError } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';

interface InviteItem {
  id: string;
  code: string;
  maxUses: number;
  usedCount: number;
  note: string | null;
  isRevoked: boolean;
  expiresAt: string | null;
  createdAt: string;
}

const site = useSiteStore();

const loading = ref(false);
const creating = ref(false);
const quota = ref<number | null>(null);
const usedCount = ref(0);
const remaining = ref<number | null>(null);
const codes = ref<InviteItem[]>([]);
const maxUses = ref(1);
const note = ref('');
const errorMsg = ref('');

const isUnlimited = computed(() => quota.value === null);
const canCreate = computed(() => isUnlimited.value || (remaining.value ?? 0) > 0);
const maxAllowedInput = computed(() => (isUnlimited.value ? 100000 : Math.max(1, remaining.value ?? 1)));

async function loadInvites() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await api.listInvites();
    quota.value = res.quota;
    usedCount.value = res.usedCount;
    remaining.value = res.remaining;
    codes.value = res.codes;
    if (!isUnlimited.value && remaining.value !== null && maxUses.value > remaining.value) {
      maxUses.value = Math.max(1, remaining.value);
    }
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '加载邀请码失败';
  } finally {
    loading.value = false;
  }
}

async function handleCreate() {
  errorMsg.value = '';
  const count = Math.floor(Number(maxUses.value) || 1);
  if (count < 1) {
    errorMsg.value = '有效人数至少为 1';
    return;
  }
  if (!isUnlimited.value && remaining.value !== null && count > remaining.value) {
    errorMsg.value = `当前剩余可用名额为 ${remaining.value} 人`;
    return;
  }
  creating.value = true;
  try {
    const res = await api.createInvite({
      maxUses: count,
      note: note.value.trim() || undefined,
    });
    codes.value = [res.invite, ...codes.value];
    quota.value = res.quota;
    usedCount.value = res.usedCount;
    remaining.value = res.remaining;
    note.value = '';
    site.notify(`已生成邀请码：${res.invite.code}`, 'success');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '生成邀请码失败';
  } finally {
    creating.value = false;
  }
}

async function handleRevoke(item: InviteItem) {
  try {
    await api.revokeInvite(item.id);
    item.isRevoked = true;
    site.notify('邀请码已作废', 'info');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  }
}

async function copyCode(code: string) {
  try {
    await navigator.clipboard.writeText(code);
    site.notify(`已复制邀请码 ${code}`, 'success');
  } catch {
    site.notify(`邀请码：${code}`, 'info');
  }
}

function statusLabel(item: InviteItem): { text: string; tone: 'ok' | 'muted' | 'danger' } {
  if (item.isRevoked) return { text: '已作废', tone: 'danger' };
  if (item.expiresAt && new Date(item.expiresAt).getTime() <= Date.now()) {
    return { text: '已过期', tone: 'muted' };
  }
  if (item.usedCount >= item.maxUses) return { text: '已用完', tone: 'muted' };
  return { text: '可用', tone: 'ok' };
}

onMounted(() => {
  void loadInvites();
});
</script>

<template>
  <section class="ds-card p-5 flex flex-col gap-4">
    <div class="flex items-start justify-between gap-3 flex-wrap">
      <div>
        <h2 class="text-[0.95rem] font-semibold">我的邀请码</h2>
        <p class="text-[0.8125rem] text-[var(--ds-color-text-3)] mt-0.5 tabular-nums">
          <template v-if="isUnlimited">
            已邀请 {{ usedCount }} 人
          </template>
          <template v-else>
            已邀请 {{ usedCount }} / {{ quota }} 人
          </template>
        </p>
      </div>
      <button type="button" class="ds-btn ds-btn--sm" :disabled="loading" @click="loadInvites">
        {{ loading ? '刷新中…' : '刷新' }}
      </button>
    </div>

    <form class="grid grid-cols-1 sm:grid-cols-[130px_1fr_auto] gap-2.5 items-end" @submit.prevent="handleCreate">
      <div class="flex flex-col gap-1">
        <label class="text-[0.75rem] font-medium text-[var(--ds-color-text-2)]" for="inv-max-uses">
          有效人数
        </label>
        <input
          id="inv-max-uses"
          v-model.number="maxUses"
          type="number"
          min="1"
          :max="maxAllowedInput"
          class="ds-input tabular-nums"
          :disabled="!canCreate || creating"
          required
        />
      </div>

      <div class="flex flex-col gap-1">
        <label class="text-[0.75rem] font-medium text-[var(--ds-color-text-2)]" for="inv-note">
          备注
        </label>
        <input
          id="inv-note"
          v-model="note"
          type="text"
          maxlength="64"
          class="ds-input"
          placeholder="备注"
          :disabled="!canCreate || creating"
        />
      </div>

      <button type="submit" class="ds-btn ds-btn--primary" :disabled="!canCreate || creating">
        {{ creating ? '生成中…' : '生成邀请码' }}
      </button>
    </form>

    <Transition name="ds-expand">
      <p
        v-if="errorMsg"
        class="px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
        style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
      >
        {{ errorMsg }}
      </p>
    </Transition>

    <Transition name="ds-fade" mode="out-in">
      <div v-if="codes.length === 0 && !loading" key="inv-empty" class="text-[0.8125rem] text-[var(--ds-color-text-3)] py-2">
        暂未生成邀请码
      </div>

      <TransitionGroup v-else key="inv-list" name="ds-list" tag="div" class="flex flex-col divide-y divide-[var(--ds-color-border)] relative">
        <div
          v-for="item in codes"
          :key="item.id"
          class="py-2.5 flex items-center justify-between gap-3 flex-wrap"
        >
          <div class="flex items-center gap-2.5 flex-wrap min-w-0">
            <code class="px-2 py-1 rounded-[var(--ds-radius-sm)] text-[0.875rem] font-mono font-semibold tracking-wider" style="background: var(--ds-color-surface-sink)">
              {{ item.code }}
            </code>
            <span class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
              {{ item.usedCount }} / {{ item.maxUses }} 人
            </span>
            <span
              class="ds-badge text-[0.6875rem] transition-colors duration-200"
              :style="
                statusLabel(item).tone === 'ok'
                  ? 'background: var(--ds-color-brand-soft); color: var(--ds-color-brand)'
                  : statusLabel(item).tone === 'danger'
                    ? 'background: var(--ds-color-danger-soft); color: var(--ds-color-danger)'
                    : ''
              "
            >
              {{ statusLabel(item).text }}
            </span>
            <span v-if="item.note" class="text-[0.75rem] text-[var(--ds-color-text-2)] truncate max-w-[200px]">
              {{ item.note }}
            </span>
          </div>

          <div class="flex items-center gap-1.5">
            <button
              type="button"
              class="ds-btn ds-btn--sm"
              :disabled="statusLabel(item).tone !== 'ok'"
              @click="copyCode(item.code)"
            >
              复制
            </button>
            <Transition name="ds-fade">
              <button
                v-if="!item.isRevoked && item.usedCount < item.maxUses"
                type="button"
                class="ds-btn ds-btn--ghost ds-btn--sm text-[var(--ds-color-danger)]"
                @click="handleRevoke(item)"
              >
                作废
              </button>
            </Transition>
          </div>
        </div>
      </TransitionGroup>
    </Transition>
  </section>
</template>
