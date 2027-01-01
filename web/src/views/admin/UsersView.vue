<script setup lang="ts">
import AdminDialog from './AdminDialog.vue';
import AdminSwitch from './AdminSwitch.vue';
import ResponsiveTable from './ResponsiveTable.vue';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  ADMIN_CAPABILITY_PERMS,
  ADMIN_PERMISSIONS,
  ALL_PERMISSIONS,
  PERM,
  parsePerm,
  type PermKey,
  type UserRole,
} from '@shared/permissions';
import { SPECIAL_TITLE_VALUES } from '@shared/levels';
import { formatBanDuration, formatBannedLabel } from '@shared/ban';
import { MAX_CUSTOM_TITLES_PER_USER } from '@shared/constants';
import { api, ApiError, type AdminUserItem, type CustomTitleItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { useAuthStore } from '@web/stores/auth';
import { confirmAction } from '@web/composables/useConfirm';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import { CustomTitleBadges } from '@web/installed';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';

const site = useSiteStore();
const auth = useAuthStore();
const canManageIdentity = computed(() => auth.user?.role === 'super_admin');
const levelsEnabled = computed(() => site.isPluginEnabled('levels'));
const invitesEnabled = computed(() => site.isPluginEnabled('invites'));
const canManageTitles = computed(() => levelsEnabled.value && auth.canAdmin('manageTitles'));

const PAGE_SIZE = 50;
const users = ref<AdminUserItem[]>([]);
const loading = ref(false);
const searchQ = ref('');
const appliedQuery = ref('');
const offset = ref(0);
const total = ref(0);
const hasMore = ref(false);
const nextOffset = ref<number | null>(null);

const currentPage = computed(() => Math.floor(offset.value / PAGE_SIZE) + 1);
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));

// Edit user dialog
const editOpen = ref(false);
const editingUser = ref<AdminUserItem | null>(null);
const editLevel = ref(1);
const editExp = ref(0);
const editSpecialTitle = ref<string>('');
const editRole = ref<UserRole>('user');
const editName = ref('');
const editVerified = ref(false);
const selectedPerms = ref<PermKey[]>([]);
const permsDirty = ref(false);
const saving = ref(false);

// Ban duration dialog
const banOpen = ref(false);
const banTarget = ref<AdminUserItem | null>(null);
const banDays = ref(1);
const banHours = ref(0);
const banMinutes = ref(0);
const banSeconds = ref(0);
const banPermanent = ref(false);
const banSaving = ref(false);
const banPresets = [
  { label: '10分钟', days: 0, hours: 0, minutes: 10 },
  { label: '1小时', days: 0, hours: 1, minutes: 0 },
  { label: '1天', days: 1, hours: 0, minutes: 0 },
  { label: '7天', days: 7, hours: 0, minutes: 0 },
  { label: '30天', days: 30, hours: 0, minutes: 0 },
];

const banTotalSeconds = computed(() => {
  const d = Math.max(0, Math.floor(Number(banDays.value) || 0));
  const h = Math.max(0, Math.floor(Number(banHours.value) || 0));
  const m = Math.max(0, Math.floor(Number(banMinutes.value) || 0));
  const s = Math.max(0, Math.floor(Number(banSeconds.value) || 0));
  return d * 86400 + h * 3600 + m * 60 + s;
});

const banDurationPreview = computed(() => {
  if (banPermanent.value) return '永久封禁';
  return `封禁 ${formatBanDuration(banTotalSeconds.value * 1000)}`;
});

const updatingUserIds = ref<Set<string>>(new Set());
let isUnmounted = false;

function setRowUpdating(userId: string, active: boolean) {
  const next = new Set(updatingUserIds.value);
  if (active) next.add(userId);
  else next.delete(userId);
  updatingUserIds.value = next;
}

// Custom title library + grant state
const titleLibrary = ref<CustomTitleItem[]>([]);
const selectedTitleId = ref('');
const granting = ref(false);

const PERM_LABELS: Array<{ key: PermKey; label: string }> = [
  { key: 'ENTER_SITE', label: '访问站点' },
  { key: 'CREATE_POST', label: '发布帖子' },
  { key: 'CREATE_COMMENT', label: '发表评论' },
  { key: 'LIKE_CONTENT', label: '点赞互动' },
  { key: 'CREATE_VOTE', label: '参与投票' },
  { key: 'PIN_POST', label: '帖子置顶' },
  { key: 'MODERATE_POST', label: '内容审核与词库' },
  { key: 'MANAGE_BLOCK', label: '板块管理' },
  { key: 'MANAGE_USER', label: '用户管理' },
  { key: 'MANAGE_TITLE', label: '称号库' },
  { key: 'ACCESS_ADMIN', label: '进入管理后台' },
  { key: 'MANAGE_CONFIG', label: '修改站点配置' },
];

const visiblePerms = computed(() => PERM_LABELS.filter(p =>
  (p.key !== 'MANAGE_TITLE' || levelsEnabled.value) && (p.key !== 'CREATE_VOTE' || site.isPluginEnabled('polls'))
));

const columns = computed(() => [
  { colKey: 'user', title: '用户', minWidth: 200 },
  { colKey: 'role', title: levelsEnabled.value ? '角色与称号' : '角色', minWidth: 144 },
  ...(levelsEnabled.value ? [{ colKey: 'level', title: '等级 / 经验', width: 110 }] : []),
  ...(invitesEnabled.value ? [{ colKey: 'inviter', title: '邀请人', minWidth: 130 }] : []),
  { colKey: 'isVerified', title: '用户认证', width: 88 },
  { colKey: 'isMuted', title: '禁言', width: 68 },
  { colKey: 'isBanned', title: '封禁', width: 120 },
  { colKey: 'ops', title: '操作', width: 72 },
]);

const loadError = ref('');

type AdminUsersResponse = Awaited<ReturnType<typeof api.adminListUsers>> & {
  hasMore?: boolean;
  nextOffset?: number | null;
};

let loadSeq = 0;
async function loadUsers() {
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = '';
  try {
    const res = (await api.adminListUsers({
      q: appliedQuery.value || undefined,
      limit: PAGE_SIZE,
      offset: offset.value,
    } as Parameters<typeof api.adminListUsers>[0] & { offset?: number })) as AdminUsersResponse;
    if (isUnmounted || seq !== loadSeq) return;
    const list = res.items || res.users || [];
    users.value = list;
    total.value = typeof res.total === 'number' ? res.total : list.length;
    hasMore.value =
      typeof res.hasMore === 'boolean' ? res.hasMore : offset.value + list.length < total.value;
    nextOffset.value =
      res.nextOffset !== undefined
        ? res.nextOffset
        : hasMore.value
          ? offset.value + PAGE_SIZE
          : null;
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载用户列表失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) loading.value = false;
  }
}

function searchUsers() {
  appliedQuery.value = searchQ.value.trim();
  offset.value = 0;
  void loadUsers();
}

function goPrevPage() {
  if (offset.value <= 0 || loading.value) return;
  offset.value = Math.max(0, offset.value - PAGE_SIZE);
  void loadUsers();
}

function goNextPage() {
  if (!hasMore.value || loading.value) return;
  offset.value = nextOffset.value ?? offset.value + PAGE_SIZE;
  void loadUsers();
}

async function toggleMute(row: AdminUserItem, nextMuted: boolean) {
  if (updatingUserIds.value.has(row.id)) return;
  const ok = await confirmAction({
    title: nextMuted ? '禁言用户' : '解除禁言',
    message: nextMuted
      ? `确定禁言「${row.name}」吗？`
      : `确定解除「${row.name}」的禁言状态吗？`,
    confirmText: nextMuted ? '禁言' : '解除',
    danger: nextMuted,
  });
  if (!ok || isUnmounted || updatingUserIds.value.has(row.id)) return;

  setRowUpdating(row.id, true);
  const prev = Boolean(row.isMuted);
  row.isMuted = nextMuted;
  try {
    const res = await api.adminUpdateUser({ userId: row.id, isMuted: nextMuted });
    if (isUnmounted) return;
    if (res.user) {
      row.permissions = res.user.permissions;
      row.isMuted = res.user.isMuted;
    }
    site.notify(nextMuted ? `已禁言 ${row.name}` : `已解除禁言 ${row.name}`, 'success');
  } catch (err) {
    row.isMuted = prev;
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '更新禁言状态失败', 'error');
  } finally {
    setRowUpdating(row.id, false);
  }
}

async function toggleVerify(row: AdminUserItem, nextVerified: boolean) {
  if (updatingUserIds.value.has(row.id)) return;
  const ok = await confirmAction({
    title: nextVerified ? '用户认证' : '取消用户认证',
    message: nextVerified
      ? `确定将「${row.name}」设为认证用户吗？`
      : `确定取消「${row.name}」的用户认证吗？`,
    confirmText: nextVerified ? '认证' : '取消认证',
    danger: !nextVerified,
  });
  if (!ok || isUnmounted || updatingUserIds.value.has(row.id)) return;

  setRowUpdating(row.id, true);
  const prev = Boolean(row.isVerified);
  row.isVerified = nextVerified;
  try {
    const res = await api.adminUpdateUser({ userId: row.id, isVerified: nextVerified });
    if (isUnmounted) return;
    if (res.user) {
      row.isVerified = Boolean(res.user.isVerified);
    }
    site.notify(nextVerified ? `已认证 ${row.name}` : `已取消 ${row.name} 的用户认证`, 'success');
  } catch (err) {
    row.isVerified = prev;
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '更新用户认证状态失败', 'error');
  } finally {
    setRowUpdating(row.id, false);
  }
}

function setBanPreset(days: number, hours: number, minutes: number, seconds: number) {
  banPermanent.value = false;
  banDays.value = days;
  banHours.value = hours;
  banMinutes.value = minutes;
  banSeconds.value = seconds;
}

async function toggleBan(row: AdminUserItem, nextBanned: boolean) {
  if (updatingUserIds.value.has(row.id)) return;
  if (nextBanned) {
    banTarget.value = row;
    banPermanent.value = false;
    banDays.value = 1;
    banHours.value = 0;
    banMinutes.value = 0;
    banSeconds.value = 0;
    banOpen.value = true;
    return;
  }

  const ok = await confirmAction({
    title: '解封用户',
    message: `确定解除「${row.name}」的封禁状态吗？`,
    confirmText: '解封',
    danger: false,
  });
  if (!ok || isUnmounted || updatingUserIds.value.has(row.id)) return;

  setRowUpdating(row.id, true);
  const prev = row.isBanned;
  const prevUntil = row.bannedUntil ?? null;
  row.isBanned = false;
  row.bannedUntil = null;
  try {
    await api.adminUpdateUser({ userId: row.id, isBanned: false });
    if (!isUnmounted) site.notify(`已解封 ${row.name}`, 'success');
  } catch (err) {
    row.isBanned = prev;
    row.bannedUntil = prevUntil;
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '更新封禁状态失败', 'error');
  } finally {
    setRowUpdating(row.id, false);
  }
}

async function confirmBanWithDuration() {
  const target = banTarget.value;
  if (!target || banSaving.value || updatingUserIds.value.has(target.id)) return;
  if (!banPermanent.value && banTotalSeconds.value <= 0) {
    site.notify('请设置大于 0 的封禁时长', 'warning');
    return;
  }

  setRowUpdating(target.id, true);
  banSaving.value = true;
  try {
    const res = await api.adminUpdateUser({
      userId: target.id,
      isBanned: true,
      ...(banPermanent.value
        ? { bannedUntil: null }
        : { banDurationSeconds: banTotalSeconds.value }),
    });
    if (isUnmounted) return;
    if (res.user) {
      target.isBanned = res.user.isBanned;
      target.bannedUntil = res.user.bannedUntil ?? null;
    } else {
      target.isBanned = true;
    }
    site.notify(`已封禁 ${target.name}（${banDurationPreview.value}）`, 'success');
    banOpen.value = false;
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '封禁用户失败', 'error');
  } finally {
    setRowUpdating(target.id, false);
    if (!isUnmounted) banSaving.value = false;
  }
}

function permsFromMask(mask: bigint): PermKey[] {
  return PERM_LABELS.filter((p) => (mask & PERM[p.key]) === PERM[p.key]).map((p) => p.key);
}

function onEditRoleChange(val: unknown) {
  const nextRole = val as UserRole;
  const currentMask = parsePerm(editingUser.value?.permissions);
  if (nextRole === 'user') {
    const stripped = currentMask & ~(ADMIN_CAPABILITY_PERMS | PERM.PIN_POST);
    selectedPerms.value = permsFromMask(stripped);
    if (editSpecialTitle.value === 'Admin' || editSpecialTitle.value === 'dev') {
      editSpecialTitle.value = '';
    }
    permsDirty.value = false;
  } else if (nextRole === 'admin') {
    selectedPerms.value = permsFromMask(currentMask | ADMIN_PERMISSIONS);
    permsDirty.value = false;
  } else if (nextRole === 'super_admin') {
    selectedPerms.value = permsFromMask(ALL_PERMISSIONS);
    permsDirty.value = false;
  }
}

function openEdit(row: AdminUserItem) {
  editingUser.value = row;
  editLevel.value = row.level ?? 1;
  editExp.value = row.exp ?? 0;
  editSpecialTitle.value = row.specialTitle || '';
  editRole.value = row.role;
  editName.value = row.name;
  editVerified.value = Boolean(row.isVerified);

  const mask = parsePerm(row.permissions);
  selectedPerms.value = permsFromMask(mask);
  permsDirty.value = false;
  editOpen.value = true;
}

async function loadTitleLibrary() {
  if (!canManageTitles.value) {
    titleLibrary.value = [];
    return;
  }
  try {
    const res = await api.adminListTitles();
    titleLibrary.value = res.items || [];
  } catch {
    /* 称号库不可用时静默降级，不阻断用户管理 */
  }
}

async function grantTitle() {
  const target = editingUser.value;
  if (!canManageTitles.value || !target || !selectedTitleId.value || granting.value || saving.value) return;
  if (target.canGrantTitle === false) {
    site.notify('仅可授予权限等级低于自己的账号', 'warning');
    return;
  }
  granting.value = true;
  try {
    const res = await api.adminGrantTitle({ titleId: selectedTitleId.value, userIds: [target.id] });
    if (isUnmounted) return;
    if (res.granted === 0) {
      site.notify('该用户已持有此称号或已达持有上限', 'warning');
    } else {
      site.notify('已授予称号', 'success');
    }
    await refreshUser(target.id);
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '授予失败', 'error');
  } finally {
    if (!isUnmounted) granting.value = false;
  }
}

async function revokeTitle(titleId: string) {
  const target = editingUser.value;
  if (!canManageTitles.value || !target || granting.value || saving.value) return;
  if (target.canGrantTitle === false) {
    site.notify('仅可收回权限等级低于自己的账号的称号', 'warning');
    return;
  }
  const titleName = target.customTitles?.find((t) => t.id === titleId)?.name || '该称号';
  const ok = await confirmAction({
    title: '收回称号',
    message: `确定收回「${target.name}」的「${titleName}」吗？`,
    confirmText: '收回',
    danger: true,
  });
  if (!ok || isUnmounted || granting.value || saving.value) return;
  granting.value = true;
  try {
    await api.adminRevokeTitle({ titleId, userIds: [target.id] });
    if (isUnmounted) return;
    site.notify('已收回称号', 'success');
    await refreshUser(target.id);
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '收回失败', 'error');
  } finally {
    if (!isUnmounted) granting.value = false;
  }
}

async function refreshUser(userId: string) {
  await loadUsers();
  if (isUnmounted) return;
  const fresh = users.value.find((u) => u.id === userId);
  if (fresh) {
    editingUser.value = fresh;
  } else if (editingUser.value?.id === userId) {
    editingUser.value = null;
    editOpen.value = false;
  }
}

async function saveEdit() {
  if (!editingUser.value || saving.value || granting.value) return;
  const target = editingUser.value;
  const levelVal = Number(editLevel.value);
  const expVal = Number(editExp.value);
  if (levelsEnabled.value) {
    if (!Number.isFinite(levelVal) || levelVal < 1 || levelVal > 6) {
      site.notify('等级须为 1–6', 'warning');
      return;
    }
    if (!Number.isFinite(expVal) || expVal < 0) {
      site.notify('经验值须为非负整数', 'warning');
      return;
    }
  }
  saving.value = true;
  try {
    let nextMask = 0n;
    for (const k of selectedPerms.value) {
      nextMask |= PERM[k];
    }
    const nextName = editName.value.trim();
    const roleChanged = editRole.value !== target.role;
    const levelChanged = levelsEnabled.value && Math.floor(levelVal) !== (target.level ?? 1);
    const expChanged = levelsEnabled.value && Math.floor(expVal) !== (target.exp ?? 0);
    const verifiedChanged = editVerified.value !== Boolean(target.isVerified);
    const shouldSendPerms =
      canManageIdentity.value && (permsDirty.value || (roleChanged && editRole.value === 'super_admin'));

    const res = await api.adminUpdateUser({
      userId: target.id,
      ...(levelChanged ? { level: Math.floor(levelVal) } : {}),
      ...(expChanged ? { exp: Math.floor(expVal) } : {}),
      ...(verifiedChanged ? { isVerified: editVerified.value } : {}),
      ...(nextName && nextName !== target.name ? { name: nextName } : {}),
      ...(canManageIdentity.value
        ? {
            ...(levelsEnabled.value ? { specialTitle: editSpecialTitle.value || null } : {}),
            role: editRole.value,
            ...(shouldSendPerms ? { permissions: nextMask.toString() } : {}),
          }
        : {}),
    });
    if (isUnmounted) return;
    if (res.user && !roleChanged && !shouldSendPerms) {
      const idx = users.value.findIndex((u) => u.id === res.user.id);
      if (idx !== -1) users.value[idx] = { ...users.value[idx], ...res.user };
    } else {
      await loadUsers();
    }
    if (!isUnmounted) {
      site.notify('已更新', 'success');
      editOpen.value = false;
    }
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '更新用户信息失败', 'error');
  } finally {
    if (!isUnmounted) saving.value = false;
  }
}

onMounted(() => {
  void loadUsers();
});
onUnmounted(() => {
  isUnmounted = true;
  ++loadSeq;
});
watch(canManageTitles, loadTitleLibrary, { immediate: true });
</script>

<template>
  <div class="flex flex-col gap-4">
    <t-card :bordered="true">
      <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div class="flex w-full min-w-0 sm:max-w-md items-center gap-2">
          <t-input
            v-model="searchQ"
            :placeholder="canManageIdentity ? '昵称 / 用户名 / 手机号' : '昵称 / 用户名'"
            aria-label="搜索用户"
            class="min-w-0 flex-1"
            clearable
            @enter="searchUsers"
            @clear="searchUsers"
          />
          <t-button theme="primary" :loading="loading" @click="searchUsers">搜索</t-button>
        </div>
        <span v-if="!loadError && !loading" role="status" class="text-sm text-[var(--ds-color-text-3)] tabular-nums">
          共 {{ total }} 人
        </span>
      </div>

      <Transition name="ds-expand">
        <t-alert v-if="loadError" theme="error" :message="loadError" class="mb-3">
          <template #operation>
            <t-button size="small" variant="outline" @click="loadUsers">重试</t-button>
          </template>
        </t-alert>
      </Transition>

      <div class="overflow-x-auto">
        <ResponsiveTable
          :data="users"
          :columns="columns"
          :loading="loading"
          empty="未找到匹配的用户"
        >
          <template #user="{ row }">
            <div class="flex items-center gap-2.5 min-w-0">
              <AvatarBadge :name="row.name" :avatar-url="row.avatarUrl" :role="row.role" :level="row.level" size="sm" />
              <div class="min-w-0 font-normal">
                <div class="flex items-center gap-1">
                  <span class="font-medium truncate" :title="row.name">{{ row.name }}</span>
                  <VerifiedBadges :role="row.role" :is-verified="row.isVerified" size="xs" />
                </div>
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)] wrap-anywhere">
                  <span>@{{ row.username || '—' }}</span>
                  <span v-if="row.phone" class="inline-block ml-1.5 tabular-nums">{{ row.phone }}</span>
                </div>
              </div>
            </div>
          </template>
          <template #role="{ row }">
            <div class="flex items-center gap-1 flex-wrap">
              <t-tag
                size="small"
                :theme="row.role === 'user' ? 'default' : 'primary'"
                variant="light"
              >
                {{ row.role === 'super_admin' ? '站长' : row.role === 'admin' ? '管理员' : '普通用户' }}
              </t-tag>
              <CustomTitleBadges v-if="levelsEnabled" :titles="row.customTitles" size="sm" />
            </div>
          </template>
          <template #level="{ row }">
            <div class="tabular-nums text-[0.8125rem]">
              Lv{{ row.level }}
              <span class="block text-[0.75rem] text-[var(--ds-color-text-3)]">{{ row.exp }} EXP</span>
            </div>
          </template>
          <template #inviter="{ row }">
            <div v-if="row.inviter" class="flex flex-col leading-tight">
              <span class="truncate" :title="row.inviter.name">{{ row.inviter.name }}</span>
              <span class="text-[0.75rem] text-[var(--ds-color-text-3)] wrap-anywhere">
                @{{ row.inviter.username || '—' }}
                <template v-if="row.inviteCode"> · {{ row.inviteCode }}</template>
              </span>
            </div>
            <span v-else-if="row.invitedBy" class="text-[0.8125rem] text-[var(--ds-color-text-3)]">邀请人已注销</span>
            <span v-else class="text-[0.8125rem] text-[var(--ds-color-text-3)]">—</span>
          </template>
          <template #isVerified="{ row }">
            <AdminSwitch
              :model-value="Boolean(row.isVerified)"
              :disabled="row.canEdit === false || updatingUserIds.has(row.id)"
              :aria-label="`${row.isVerified ? '取消用户认证' : '用户认证'} ${row.name}`"
              @update:model-value="(val: unknown) => toggleVerify(row, Boolean(val))"
            />
          </template>
          <template #isMuted="{ row }">
            <AdminSwitch
              :model-value="Boolean(row.isMuted)"
              :disabled="row.canMute === false || updatingUserIds.has(row.id)"
              :aria-label="`${row.isMuted ? '解除禁言' : '禁言'} ${row.name}`"
              @update:model-value="(val: unknown) => toggleMute(row, Boolean(val))"
            />
          </template>
          <template #isBanned="{ row }">
            <div class="flex flex-wrap items-center gap-1.5">
              <AdminSwitch
                :model-value="row.isBanned"
                :disabled="row.canBan === false || updatingUserIds.has(row.id)"
                :aria-label="`${row.isBanned ? '解封' : '封禁'} ${row.name}`"
                @update:model-value="(val: unknown) => toggleBan(row, Boolean(val))"
              />
              <span
                v-if="row.isBanned"
                class="text-[0.75rem] text-[var(--ds-color-danger)] tabular-nums wrap-anywhere"
                :title="formatBannedLabel(row.isBanned, row.bannedUntil) || ''"
              >
                {{ formatBannedLabel(row.isBanned, row.bannedUntil) }}
              </span>
            </div>
          </template>
          <template #ops="{ row }">
            <t-button
              size="small"
              variant="text"
              theme="primary"
              :disabled="row.canEdit === false"
              @click="openEdit(row)"
            >
              编辑
            </t-button>
          </template>
        </ResponsiveTable>
      </div>

      <div
        v-if="total > 0"
        class="mt-3 pt-3 border-t border-[var(--ds-color-border)] flex items-center justify-between gap-2 flex-wrap text-[0.8125rem] text-[var(--ds-color-text-3)]"
      >
        <span class="tabular-nums">第 {{ currentPage }} / {{ totalPages }} 页</span>
        <div class="flex items-center gap-1">
          <t-button size="small" variant="text" :disabled="offset <= 0 || loading" @click="goPrevPage">
            上一页
          </t-button>
          <t-button size="small" variant="text" :disabled="!hasMore || loading" @click="goNextPage">
            下一页
          </t-button>
        </div>
      </div>
    </t-card>

    <!-- User Editor Dialog -->
    <AdminDialog
      v-model:visible="editOpen"
      :header="`编辑用户 · ${editingUser?.name || ''}`"
      width="min(560px, 92vw)"
      confirm-btn="保存变更"
      :confirm-loading="saving"
      @confirm="saveEdit"
    >
      <div class="flex flex-col gap-4">
        <div>
          <div class="admin-field-label">昵称</div>
          <t-input v-model="editName" maxlength="24" />
        </div>

        <div class="flex items-center justify-between py-1">
          <span class="text-[0.8125rem] text-[var(--ds-color-text)]">用户认证</span>
          <AdminSwitch v-model="editVerified" aria-label="用户认证" />
        </div>

        <div v-if="invitesEnabled">
          <div class="admin-field-label">邀请人</div>
          <div class="text-[0.8125rem]">
            <template v-if="editingUser?.inviter">
              {{ editingUser.inviter.name }}
              <span class="text-[var(--ds-color-text-3)]">@{{ editingUser.inviter.username || '—' }}</span>
              <span v-if="editingUser.inviteCode" class="text-[var(--ds-color-text-3)]">
                · 邀请码 {{ editingUser.inviteCode }}
              </span>
            </template>
            <span v-else-if="editingUser?.invitedBy" class="text-[var(--ds-color-text-3)]">邀请人已注销</span>
            <span v-else class="text-[var(--ds-color-text-3)]">无</span>
          </div>
        </div>

        <div v-if="levelsEnabled" class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <div class="admin-field-label">等级（1–6）</div>
            <t-input-number v-model="editLevel" :min="1" :max="6" style="width: 100%" />
          </div>
          <div>
            <div class="admin-field-label">经验值</div>
            <t-input-number v-model="editExp" :min="0" :max="10000000" style="width: 100%" />
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <div class="admin-field-label">角色</div>
            <t-select v-model="editRole" :disabled="!canManageIdentity" @change="onEditRoleChange">
              <t-option value="user" label="普通用户" />
              <t-option value="admin" label="管理员" />
              <t-option value="super_admin" label="站长" />
            </t-select>
          </div>
          <div v-if="levelsEnabled">
            <div class="admin-field-label">特殊称号</div>
            <t-select v-model="editSpecialTitle" :disabled="!canManageIdentity" clearable placeholder="无特殊称号">
              <t-option v-for="t in SPECIAL_TITLE_VALUES" :key="t" :value="t" :label="t" />
            </t-select>
          </div>
        </div>

        <div>
          <div class="admin-field-label">权限</div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label
              v-for="p in visiblePerms"
              :key="p.key"
              class="inline-flex items-center gap-2 text-[0.8125rem] cursor-pointer"
            >
              <input
                v-model="selectedPerms"
                type="checkbox"
                :value="p.key"
                :disabled="!canManageIdentity"
                class="accent-[var(--ds-color-brand)] disabled:opacity-50"
                @change="permsDirty = true"
              />
              <span>{{ p.label }}</span>
            </label>
          </div>
        </div>

        <div v-if="canManageTitles" class="pt-3 border-t border-[var(--ds-color-border)]">
          <div class="admin-field-label">
            自定义称号（{{ (editingUser?.customTitles?.length ?? 0) }}/{{ MAX_CUSTOM_TITLES_PER_USER }}）
          </div>
          <div v-if="editingUser?.customTitles?.length" class="flex flex-wrap gap-1.5 mb-2">
            <span
              v-for="t in editingUser.customTitles"
              :key="t.id"
              class="ds-badge custom-title-badge"
              :style="{ '--title-color': t.color }"
            >
              {{ t.name }}
              <button
                type="button"
                class="border-0 bg-transparent inline-flex items-center justify-center min-w-[24px] min-h-[24px] max-md:min-w-[36px] max-md:min-h-[36px] -my-1 -mr-1.5 ml-0.5 cursor-pointer opacity-60 hover:opacity-100 disabled:opacity-30 disabled:cursor-not-allowed"
                :disabled="granting || saving || editingUser.canGrantTitle === false"
                aria-label="收回称号"
                @click="revokeTitle(t.id)"
              >
                ×
              </button>
            </span>
          </div>
          <p v-else class="text-[0.75rem] text-[var(--ds-color-text-3)] mb-2">暂未持有自定义称号</p>

          <div class="flex items-center gap-2">
            <t-select v-model="selectedTitleId" placeholder="选择称号" class="flex-1" clearable>
              <t-option v-for="t in titleLibrary" :key="t.id" :value="t.id" :label="t.name" />
            </t-select>
            <t-button
              size="small"
              theme="primary"
              variant="outline"
              :loading="granting"
              :disabled="!selectedTitleId || editingUser?.canGrantTitle === false"
              @click="grantTitle"
            >
              授予
            </t-button>
          </div>
          <p v-if="!titleLibrary.length" class="mt-2 text-[0.75rem] text-[var(--ds-color-text-3)]">
            暂无可选称号
          </p>
        </div>
      </div>
    </AdminDialog>

    <!-- Ban Duration Dialog -->
    <AdminDialog
      v-model:visible="banOpen"
      :header="`封禁用户 · ${banTarget?.name || ''}`"
      width="min(460px, 92vw)"
      confirm-btn="确认封禁"
      :confirm-loading="banSaving"
      @confirm="confirmBanWithDuration"
    >
      <div class="flex flex-col gap-4">
        <div class="ds-segment ban-presets" role="group" aria-label="封禁时长">
          <button v-for="preset in banPresets" :key="preset.label" type="button"
            :aria-pressed="!banPermanent && banTotalSeconds === preset.days * 86400 + preset.hours * 3600 + preset.minutes * 60"
            @click="setBanPreset(preset.days, preset.hours, preset.minutes, 0)"
          >{{ preset.label }}</button>
          <button
            type="button"
            :aria-pressed="banPermanent"
            class="ban-permanent"
            @click="banPermanent = !banPermanent"
          >
            永久封禁
          </button>
        </div>

        <div v-if="!banPermanent" class="ban-fields">
          <div>
            <div class="admin-field-label">天</div>
            <t-input-number v-model="banDays" :min="0" :max="3650" style="width: 100%" />
          </div>
          <div>
            <div class="admin-field-label">时</div>
            <t-input-number v-model="banHours" :min="0" :max="23" style="width: 100%" />
          </div>
          <div>
            <div class="admin-field-label">分</div>
            <t-input-number v-model="banMinutes" :min="0" :max="59" style="width: 100%" />
          </div>
          <div>
            <div class="admin-field-label">秒</div>
            <t-input-number v-model="banSeconds" :min="0" :max="59" style="width: 100%" />
          </div>
        </div>

        <div class="text-[0.8125rem] text-[var(--ds-color-danger)] font-medium tabular-nums">
          {{ banDurationPreview }}
        </div>
      </div>
    </AdminDialog>
  </div>
</template>

<style scoped>
.ban-presets {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 110px), 1fr));
}
.ban-presets button.ban-permanent[aria-pressed="true"] {
  background: var(--ds-color-danger-soft);
  color: var(--ds-color-danger);
}
.ban-fields {
  display: grid;
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr));
}
.ban-fields > div {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: center;
  gap: 10px;
}
.ban-fields .admin-field-label { margin-bottom: 0; }
</style>
