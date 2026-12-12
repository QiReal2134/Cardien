<script setup lang="ts">
import ResponsiveTable from './ResponsiveTable.vue';
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import {
  api,
  ApiError,
  type AdminOverviewData,
  type IpAccessLogItem,
  type UpdateCheckResult,
  type UpdateStatusPayload,
} from '@web/api/client';
import { confirmAction } from '@web/composables/useConfirm';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { formatShanghaiFull } from '@web/utils/format';
import { formatBytes } from '@web/utils/image-compress';
import { sanitizeUrl } from '@web/utils/text';

const auth = useAuthStore();
const site = useSiteStore();

type IpLogRow = IpAccessLogItem & {
  hitCount?: number;
  blockedCount?: number;
};

type OverviewResponse = AdminOverviewData & {
  ipLogs?: IpLogRow[];
};

const loading = ref(true);
const overview = ref<OverviewResponse | null>(null);
const ipLogs = ref<IpLogRow[]>([]);
const ipLoading = ref(false);

const canViewIpLogs = computed(() => auth.canAdmin('ipLogs'));

/* 系统更新：仅站长可见（manageConfig 为 owner-only 能力） */
const canCheckUpdate = computed(() => auth.canAdmin('manageConfig'));
const updateChecking = ref(false);
const updateResult = ref<UpdateCheckResult | null>(null);
const updateError = ref('');
const safeReleaseUrl = computed(() => sanitizeUrl(updateResult.value?.releaseUrl || '', false));

/* 一键更新：API 只写触发文件，进度由 update-runner.sh 写回 status.json */
const updateConfigured = ref<boolean | null>(null);
const updateStatus = ref<UpdateStatusPayload | null>(null);
const updateApplying = ref(false);
const updateRestarting = ref(false);
const showUpdateLog = ref(false);
let updatePollTimer: ReturnType<typeof setInterval> | null = null;
let consecutivePollErrors = 0;
let isUnmounted = false;
const MAX_POLL_ERRORS = 30;

/* 数据备份：仅站长（DEV）可见 */
const backupController = shallowRef<AbortController | null>(null);
const backupBytes = ref(0);
const backupError = ref('');
const lastBackup = ref<{ at: string; filename: string; size: number } | null>(null);

async function downloadBackup() {
  if (!canCheckUpdate.value || backupController.value || isUnmounted) return;
  const controller = new AbortController();
  backupController.value = controller;
  backupBytes.value = 0;
  backupError.value = '';
  try {
    const { blob, filename } = await api.adminDownloadBackup({
      signal: controller.signal,
      onProgress: (bytes) => { backupBytes.value = bytes; },
    });
    if (controller.signal.aborted) return;
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    }
    lastBackup.value = { at: new Date().toISOString(), filename, size: blob.size };
    site.notify('备份已下载', 'success');
  } catch (err) {
    if (!controller.signal.aborted) {
      backupError.value = err instanceof ApiError ? err.message : '备份下载失败';
    }
  } finally {
    backupController.value = null;
  }
}

const updateInProgress = computed(() => {
  const state = updateStatus.value?.state;
  return updateApplying.value || state === 'queued' || state === 'running';
});

const updateStatusText = computed(() => {
  const r = updateResult.value;
  if (!r) return '';
  if (!r.reachable) return r.error || '检查失败';
  if (r.hasUpdate) return `发现新版本 v${r.latestVersion}`;
  return '已是最新版本';
});

const applyStateTag = computed(() => {
  const s = updateStatus.value;
  if (!s || s.state === 'idle') return null;
  if (s.state === 'failed') return { theme: 'danger' as const, text: s.message || '更新失败' };
  if (s.state === 'success') return { theme: 'success' as const, text: s.message || '更新完成' };
  if (updateRestarting.value) return { theme: 'primary' as const, text: '服务重启中' };
  return { theme: 'primary' as const, text: s.message || '更新中' };
});

async function checkUpdate() {
  if (!canCheckUpdate.value || updateChecking.value || isUnmounted) return;
  updateChecking.value = true;
  updateError.value = '';
  try {
    const result = await api.adminCheckUpdate();
    if (isUnmounted) return;
    updateResult.value = result;
  } catch (err) {
    if (isUnmounted) return;
    updateResult.value = null;
    updateError.value = err instanceof ApiError ? err.message : '检查更新失败';
  } finally {
    if (!isUnmounted) updateChecking.value = false;
  }
}

async function loadUpdateStatus(fromPolling = false) {
  if (!canCheckUpdate.value || isUnmounted) return null;
  try {
    const res = await api.adminUpdateStatus();
    if (isUnmounted) return null;
    consecutivePollErrors = 0;
    updateConfigured.value = res.configured;
    updateStatus.value = res.status;
    updateRestarting.value = false;
    return res.status.state;
  } catch (err) {
    if (isUnmounted) return null;
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      stopUpdatePolling();
      updateRestarting.value = false;
      updateError.value = err.message;
      return 'failed' as const;
    }
    if (!fromPolling) {
      updateRestarting.value = false;
      return null;
    }
    consecutivePollErrors += 1;
    if (consecutivePollErrors >= MAX_POLL_ERRORS) {
      stopUpdatePolling();
      updateRestarting.value = false;
      updateError.value = '更新状态轮询超时，请稍后刷新查看';
      return 'failed' as const;
    }
    /* API 正在重启时请求必然失败：视为「重启中」，继续轮询等待恢复 */
    updateRestarting.value = true;
    return null;
  }
}

function stopUpdatePolling() {
  if (updatePollTimer) {
    clearInterval(updatePollTimer);
    updatePollTimer = null;
  }
}

function startUpdatePolling() {
  stopUpdatePolling();
  if (isUnmounted) return;
  consecutivePollErrors = 0;
  updatePollTimer = setInterval(() => {
    void (async () => {
      if (isUnmounted) {
        stopUpdatePolling();
        return;
      }
      const state = await loadUpdateStatus(true);
      if (isUnmounted) {
        stopUpdatePolling();
        return;
      }
      if (state === 'success' || state === 'failed') {
        stopUpdatePolling();
        if (state === 'success') {
          site.notify('更新完成', 'success');
          /* 重启后版本已变化，重新比对一次 */
          void checkUpdate();
        }
      }
    })();
  }, 2000);
}

async function applyUpdate() {
  if (!canCheckUpdate.value || updateInProgress.value) return;
  const latest = updateResult.value?.latestVersion;
  const confirmed = await confirmAction({
    title: '立即更新',
    message: latest ? `将更新到 v${latest}，期间服务会短暂重启` : '将更新到最新版本，期间服务会短暂重启',
    confirmText: '更新',
    danger: true,
  });
  if (!confirmed || isUnmounted) return;

  updateApplying.value = true;
  updateError.value = '';
  try {
    await api.adminApplyUpdate(latest ? { targetTag: `v${latest}` } : {});
    if (isUnmounted) return;
    updateStatus.value = {
      state: 'queued',
      step: 'queued',
      message: '已提交更新请求',
      requestId: null,
      startedAt: null,
      finishedAt: null,
      updatedAt: new Date().toISOString(),
      fromVersion: updateResult.value?.currentVersion ?? null,
      toVersion: latest ?? null,
      logTail: null,
      stale: false,
    };
    startUpdatePolling();
  } catch (err) {
    if (!isUnmounted) {
      updateError.value = err instanceof ApiError ? err.message : '触发更新失败';
    }
  } finally {
    if (!isUnmounted) updateApplying.value = false;
  }
}

const trendMax = computed(() => {
  const list = overview.value?.trend || [];
  return Math.max(1, ...list.map((d) => Number(d.count || 0)));
});

const ipColumns = [
  { colKey: 'ip', title: '来源 IP', width: 150 },
  { colKey: 'method', title: '方法', width: 80 },
  { colKey: 'path', title: '请求路径', minWidth: 180, ellipsis: true },
  { colKey: 'status', title: '请求 / 拦截', width: 130 },
  { colKey: 'createdAt', title: '时间', width: 165 },
];

const overviewError = ref('');
const ipError = ref('');

async function refreshIpLogs() {
  if (!canViewIpLogs.value || isUnmounted) return;
  ipLoading.value = true;
  ipError.value = '';
  try {
    const res = await api.adminIpLogs({ limit: 50 });
    if (isUnmounted) return;
    ipLogs.value = (res.items || res.logs || []) as IpLogRow[];
  } catch (err) {
    if (!isUnmounted) {
      ipError.value = err instanceof ApiError ? err.message : '加载 IP 日志失败';
    }
  } finally {
    if (!isUnmounted) ipLoading.value = false;
  }
}

async function loadData() {
  if (isUnmounted) return;
  loading.value = true;
  overviewError.value = '';
  ipError.value = '';
  try {
    const res = (await api.adminOverview()) as OverviewResponse;
    if (isUnmounted) return;
    overview.value = res;
    if (canViewIpLogs.value) {
      if (Array.isArray(res.ipLogs)) {
        ipLogs.value = res.ipLogs;
      } else {
        await refreshIpLogs();
      }
    }
  } catch (err) {
    if (isUnmounted) return;
    const msg = err instanceof ApiError ? err.message : '加载后台概览失败';
    overviewError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted) loading.value = false;
  }
}

onMounted(() => {
  void loadData();
  /* 若上次更新被中断（如刷新页面），恢复进度轮询 */
  void (async () => {
    const state = await loadUpdateStatus();
    if (!isUnmounted && (state === 'queued' || state === 'running')) startUpdatePolling();
  })();
});

onUnmounted(() => {
  isUnmounted = true;
  backupController.value?.abort();
  stopUpdatePolling();
});
</script>

<template>
  <div class="flex flex-col gap-5">
    <Transition name="ds-expand">
      <t-alert v-if="overviewError" theme="error" :message="overviewError">
        <template #operation>
          <t-button size="small" variant="outline" @click="loadData">重试</t-button>
        </template>
      </t-alert>
    </Transition>

    <!-- 系统更新（站长专属） -->
    <t-card v-if="canCheckUpdate" title="系统更新" :bordered="true">
      <template #actions>
        <div class="flex items-center gap-2">
          <t-button
            size="small"
            variant="outline"
            :loading="updateChecking"
            :disabled="updateInProgress"
            @click="checkUpdate"
          >
            检查更新
          </t-button>
          <t-button
            v-if="updateResult?.hasUpdate"
            size="small"
            theme="primary"
            :loading="updateApplying"
            :disabled="updateInProgress || updateConfigured === false"
            @click="applyUpdate"
          >
            立即更新
          </t-button>
        </div>
      </template>

      <div class="flex flex-wrap items-center gap-x-4 gap-y-2 text-[0.8125rem]">
        <span class="text-[var(--ds-color-text-3)]">
          当前版本
          <span class="text-[var(--ds-color-text)] font-semibold tabular-nums">
            {{ updateResult?.currentVersion ? `v${updateResult.currentVersion}` : '—' }}
          </span>
        </span>

        <template v-if="updateResult">
          <span class="text-[var(--ds-color-text-3)]">
            最新版本
            <span class="text-[var(--ds-color-text)] font-semibold tabular-nums">
              {{ updateResult.latestVersion ? `v${updateResult.latestVersion}` : '—' }}
            </span>
          </span>
          <t-tag
            :theme="!updateResult.reachable ? 'warning' : updateResult.hasUpdate ? 'primary' : 'success'"
            variant="light"
            size="small"
          >
            {{ updateStatusText }}
          </t-tag>
          <a
            v-if="safeReleaseUrl"
            :href="safeReleaseUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="text-[var(--ds-color-brand-text)] no-underline hover:underline"
          >
            更新说明
          </a>
          <span class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
            {{ formatShanghaiFull(updateResult.checkedAt) }}
          </span>
        </template>

        <t-tag v-if="updateConfigured === false" theme="warning" variant="light" size="small">
          自动更新未部署
        </t-tag>
      </div>

      <!-- 更新进度 -->
      <div v-if="applyStateTag" class="mt-3 flex flex-wrap items-center gap-2 text-[0.8125rem]">
        <t-tag :theme="applyStateTag.theme" variant="light" size="small">
          {{ applyStateTag.text }}
        </t-tag>
        <span v-if="updateStatus?.toVersion" class="text-[var(--ds-color-text-3)] tabular-nums">
          {{ updateStatus.fromVersion ? `v${updateStatus.fromVersion} → ` : '' }}v{{ updateStatus.toVersion }}
        </span>
        <t-button
          v-if="updateStatus?.logTail"
          size="small"
          variant="text"
          @click="showUpdateLog = !showUpdateLog"
        >
          {{ showUpdateLog ? '收起日志' : '查看日志' }}
        </t-button>
      </div>

      <pre
        v-if="showUpdateLog && updateStatus?.logTail"
        class="mt-2 max-h-[220px] overflow-auto rounded-[var(--ds-radius-md)] p-3 text-[0.75rem] leading-relaxed whitespace-pre-wrap break-all"
        style="background: var(--ds-color-surface); color: var(--ds-color-text-2)"
      >{{ updateStatus.logTail }}</pre>

      <Transition name="ds-expand">
        <t-alert v-if="updateError" theme="error" :message="updateError" class="mt-3" />
      </Transition>
    </t-card>

    <!-- 数据备份（站长专属） -->
    <t-card v-if="canCheckUpdate" title="数据备份" :bordered="true">
      <template #actions>
        <t-button v-if="backupController" size="small" variant="outline" @click="backupController.abort()">
          取消
        </t-button>
        <t-button v-else size="small" theme="primary" @click="downloadBackup">
          下载备份
        </t-button>
      </template>

      <div class="flex flex-wrap items-center gap-x-4 gap-y-2 text-[0.8125rem]">
        <span class="text-[var(--ds-color-text-3)]">
          格式
          <span class="text-[var(--ds-color-text)] font-semibold">JSON</span>
        </span>
        <span v-if="backupController" class="text-[var(--ds-color-brand-text)] tabular-nums">
          {{ backupBytes ? `已接收 ${formatBytes(backupBytes)}` : '正在生成…' }}
        </span>
        <template v-else-if="lastBackup">
          <span class="text-[var(--ds-color-text-3)]">
            最近下载
            <span class="text-[var(--ds-color-text)] tabular-nums">
              {{ formatShanghaiFull(lastBackup.at) }}
            </span>
          </span>
          <span class="text-[0.75rem] text-[var(--ds-color-text-3)] break-all">
            {{ lastBackup.filename }} · {{ formatBytes(lastBackup.size) }}
          </span>
        </template>
      </div>

      <Transition name="ds-expand">
        <t-alert v-if="backupError" theme="error" :message="backupError" class="mt-3" />
      </Transition>
    </t-card>

    <!-- 4 KPI Cards -->
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-4">
      <t-card :bordered="true" shadow="hover">
        <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">用户数</div>
        <div class="text-[1.625rem] font-semibold tabular-nums mt-1">
          {{ overview?.kpi?.totalUsers ?? '—' }}
        </div>
      </t-card>

      <t-card :bordered="true" shadow="hover">
        <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">帖子 / 今日</div>
        <div class="text-[1.625rem] font-semibold tabular-nums mt-1">
          {{ overview?.kpi?.totalPosts ?? '—' }}
          <span class="text-[0.875rem] text-[var(--ds-color-brand-text)] font-normal">
            +{{ overview?.kpi?.postsToday ?? 0 }}
          </span>
        </div>
      </t-card>

      <t-card :bordered="true" shadow="hover">
        <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">待审核</div>
        <div class="text-[1.625rem] font-semibold tabular-nums mt-1" style="color: var(--ds-color-accent-text)">
          {{ overview?.kpi?.pendingReviews ?? 0 }}
        </div>
      </t-card>

      <t-card :bordered="true" shadow="hover">
        <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">已拦截</div>
        <div class="text-[1.625rem] font-semibold tabular-nums mt-1" style="color: var(--ds-color-danger)">
          {{ overview?.kpi?.blockedRequests ?? overview?.ipSummary?.blockedRequests ?? 0 }}
        </div>
      </t-card>
    </div>

    <!-- 7-Day Trend + Audit Feed -->
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <t-card title="7 日趋势" :bordered="true" :loading="loading">
        <Transition name="ds-fade" mode="out-in">
          <div
            v-if="overview?.trend?.length"
            key="trend-bars"
            class="h-[200px] pt-4 pb-1 px-2 flex items-end justify-between gap-2 border-b border-[var(--ds-color-border)]"
          >
            <div
              v-for="bar in overview.trend"
              :key="bar.date"
              class="flex-1 h-full flex flex-col justify-end items-center gap-1.5"
            >
              <span class="text-[0.75rem] tabular-nums text-[var(--ds-color-text-3)]">{{ bar.count }}</span>
              <div
                class="w-full max-w-[30px] rounded-t-[3px] transition-[height] duration-300 ease-out"
                style="background: var(--ds-color-brand)"
                :style="{ height: `${Math.max(4, Math.round((bar.count / trendMax) * 100))}%` }"
              />
              <span class="text-[0.75rem] tabular-nums text-[var(--ds-color-text-3)]">{{ bar.date.slice(5) }}</span>
            </div>
          </div>
          <div v-else key="trend-empty" class="py-10 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">暂无趋势统计</div>
        </Transition>
      </t-card>

      <t-card title="审计日志" :bordered="true" :loading="loading">
        <Transition name="ds-fade" mode="out-in">
          <div v-if="overview?.auditLogs?.length" key="audit-list" class="flex flex-col divide-y divide-[var(--ds-color-border)] max-h-[220px] overflow-y-auto">
            <div v-for="log in overview.auditLogs.slice(0, 12)" :key="log.id" class="py-2.5 flex items-center justify-between gap-2 text-[0.8125rem]">
              <div class="min-w-0">
                <div class="font-semibold truncate">{{ log.action }}</div>
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)] truncate">
                  操作者：{{ log.operatorName || '系统' }}
                  <span v-if="log.targetId"> · 目标 #{{ log.targetId }}</span>
                </div>
              </div>
              <span class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums shrink-0">
                {{ formatShanghaiFull(log.createdAt) }}
              </span>
            </div>
          </div>
          <div v-else key="audit-empty" class="py-10 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">暂无审计日志</div>
        </Transition>
      </t-card>
    </div>

    <!-- IP Access Logs Table (Strictly Gated by canAdmin('ipLogs')) -->
    <t-card v-if="canViewIpLogs" title="IP 访问日志" :bordered="true">
      <template #actions>
        <t-button size="small" variant="outline" :loading="ipLoading" @click="refreshIpLogs">刷新</t-button>
      </template>

      <Transition name="ds-expand">
        <t-alert v-if="ipError" theme="error" :message="ipError" class="mb-3">
          <template #operation>
            <t-button size="small" variant="outline" @click="refreshIpLogs">重试</t-button>
          </template>
        </t-alert>
      </Transition>

      <div class="overflow-x-auto">
        <ResponsiveTable
          :data="ipLogs"
          :columns="ipColumns"
          :loading="ipLoading || loading"
          empty="暂无 IP 日志记录"
        >
          <template #status="{ row }">
            <t-tag
              :theme="(row.blockedCount ?? 0) > 0 || row.blocked ? 'danger' : 'success'"
              variant="light"
              size="small"
              class="tabular-nums"
            >
              {{
                (row.blockedCount ?? 0) > 0
                  ? `${row.hitCount ?? row.count ?? 0} 次 / 拦截 ${row.blockedCount}`
                  : row.blocked
                    ? `${row.hitCount ?? row.count ?? 0} 次 / 已拦截`
                    : `${row.hitCount ?? row.count ?? 0} 次`
              }}
            </t-tag>
          </template>
          <template #createdAt="{ row }">
            <span class="tabular-nums text-[0.75rem]">{{ formatShanghaiFull(row.lastSeenAt || row.createdAt) }}</span>
          </template>
        </ResponsiveTable>
      </div>
    </t-card>
  </div>
</template>
