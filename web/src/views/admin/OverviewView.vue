<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, ApiError, type AdminOverviewData, type IpAccessLogItem, type UpdateCheckResult } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { formatShanghaiFull } from '@web/utils/format';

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

/* 手动检查更新：仅站长可见（manageConfig 为 owner-only 能力） */
const canCheckUpdate = computed(() => auth.canAdmin('manageConfig'));
const updateChecking = ref(false);
const updateResult = ref<UpdateCheckResult | null>(null);
const updateError = ref('');

const updateStatusText = computed(() => {
  const r = updateResult.value;
  if (!r) return '';
  if (!r.reachable) return r.error || '检查失败';
  if (r.hasUpdate) return `发现新版本 v${r.latestVersion}`;
  return '已是最新版本';
});

async function checkUpdate() {
  if (!canCheckUpdate.value || updateChecking.value) return;
  updateChecking.value = true;
  updateError.value = '';
  try {
    updateResult.value = await api.adminCheckUpdate();
  } catch (err) {
    updateResult.value = null;
    updateError.value = err instanceof ApiError ? err.message : '检查更新失败';
  } finally {
    updateChecking.value = false;
  }
}

const trendMax = computed(() => {
  const list = overview.value?.trend || [];
  return Math.max(1, ...list.map((d) => Number(d.count || 0)));
});

const ipColumns = [
  { colKey: 'ip', title: '来源 IP', width: 150 },
  { colKey: 'method', title: '方法', width: 80 },
  { colKey: 'path', title: '请求路径', ellipsis: true },
  { colKey: 'status', title: '请求 / 拦截', width: 130 },
  { colKey: 'createdAt', title: '时间', width: 165 },
];

const overviewError = ref('');
const ipError = ref('');

async function refreshIpLogs() {
  if (!canViewIpLogs.value) return;
  ipLoading.value = true;
  ipError.value = '';
  try {
    const res = await api.adminIpLogs({ limit: 50 });
    ipLogs.value = (res.items || res.logs || []) as IpLogRow[];
  } catch (err) {
    ipError.value = err instanceof ApiError ? err.message : '加载 IP 日志失败';
  } finally {
    ipLoading.value = false;
  }
}

async function loadData() {
  loading.value = true;
  overviewError.value = '';
  ipError.value = '';
  try {
    const res = (await api.adminOverview()) as OverviewResponse;
    overview.value = res;
    if (canViewIpLogs.value) {
      if (Array.isArray(res.ipLogs)) {
        ipLogs.value = res.ipLogs;
      } else {
        await refreshIpLogs();
      }
    }
  } catch (err) {
    const msg = err instanceof ApiError ? err.message : '加载后台概览失败';
    overviewError.value = msg;
    site.notify(msg, 'error');
  } finally {
    loading.value = false;
  }
}

onMounted(loadData);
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
        <t-button size="small" theme="primary" :loading="updateChecking" @click="checkUpdate">
          检查更新
        </t-button>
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
            v-if="updateResult.releaseUrl"
            :href="updateResult.releaseUrl"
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
      </div>

      <Transition name="ds-expand">
        <t-alert v-if="updateError" theme="error" :message="updateError" class="mt-3" />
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
              <span class="text-[0.6875rem] tabular-nums text-[var(--ds-color-text-3)]">{{ bar.count }}</span>
              <div
                class="w-full max-w-[30px] rounded-t-[3px] transition-[height] duration-300 ease-out"
                style="background: var(--ds-color-brand)"
                :style="{ height: `${Math.max(4, Math.round((bar.count / trendMax) * 100))}%` }"
              />
              <span class="text-[0.6875rem] tabular-nums text-[var(--ds-color-text-3)]">{{ bar.date.slice(5) }}</span>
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
        <t-table
          row-key="id"
          :data="ipLogs"
          :columns="ipColumns"
          :loading="ipLoading || loading"
          size="small"
          stripe
          hover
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
        </t-table>
      </div>
    </t-card>
  </div>
</template>
