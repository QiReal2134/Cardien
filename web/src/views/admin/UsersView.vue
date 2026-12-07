<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { PERM, parsePerm, type PermKey, type UserRole } from '@shared/permissions';
import { SPECIAL_TITLE_VALUES } from '@shared/levels';
import { MAX_CUSTOM_TITLES_PER_USER } from '@shared/constants';
import { api, ApiError, type AdminUserItem, type CustomTitleItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { useAuthStore } from '@web/stores/auth';
import { confirmAction } from '@web/composables/useConfirm';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import CustomTitleBadges from '@web/components/CustomTitleBadges.vue';

const site = useSiteStore();
const auth = useAuthStore();
const canManageIdentity = computed(() => auth.user?.role === 'super_admin');

const users = ref<AdminUserItem[]>([]);
const loading = ref(false);
const searchQ = ref('');

// Edit user dialog
const editOpen = ref(false);
const editingUser = ref<AdminUserItem | null>(null);
const editLevel = ref(1);
const editExp = ref(0);
const editSpecialTitle = ref<string>('');
const editRole = ref<UserRole>('user');
const editName = ref('');
const selectedPerms = ref<PermKey[]>([]);
const saving = ref(false);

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
  { key: 'ACCESS_ADMIN', label: '进入管理后台' },
  { key: 'MANAGE_CONFIG', label: '修改站点配置' },
];

const columns = computed(() => [
  { colKey: 'user', title: '用户', width: 220 },
  { colKey: 'username', title: canManageIdentity.value ? '用户名 / 手机号' : '用户名', width: 160, ellipsis: true },
  { colKey: 'role', title: '角色与称号', width: 150 },
  { colKey: 'level', title: '等级 / EXP', width: 130 },
  { colKey: 'inviter', title: '邀请人', width: 170, ellipsis: true },
  { colKey: 'isBanned', title: '封禁', width: 90 },
  { colKey: 'ops', title: '操作', width: 100 },
]);

const loadError = ref('');

async function loadUsers() {
  loading.value = true;
  loadError.value = '';
  try {
    const res = await api.adminListUsers({ q: searchQ.value.trim() || undefined, limit: 100 });
    users.value = res.items || res.users || [];
  } catch (err) {
    const msg = err instanceof ApiError ? err.message : '加载用户列表失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    loading.value = false;
  }
}

async function toggleBan(row: AdminUserItem, nextBanned: boolean) {
  const ok = await confirmAction({
    title: nextBanned ? '封禁用户' : '解封用户',
    message: nextBanned
      ? `确定封禁「${row.name}」并立即清空其所有活跃会话吗？`
      : `确定解除「${row.name}」的封禁状态吗？`,
    confirmText: nextBanned ? '封禁' : '解封',
    danger: nextBanned,
  });
  if (!ok) return;

  const prev = row.isBanned;
  row.isBanned = nextBanned;
  try {
    await api.adminUpdateUser({ userId: row.id, isBanned: nextBanned });
    site.notify(nextBanned ? `已封禁 ${row.name} 并清空其活跃会话` : `已解封 ${row.name}`, 'success');
  } catch (err) {
    row.isBanned = prev;
    site.notify(err instanceof ApiError ? err.message : '更新封禁状态失败', 'error');
  }
}

function openEdit(row: AdminUserItem) {
  editingUser.value = row;
  editLevel.value = row.level ?? 1;
  editExp.value = row.exp ?? 0;
  editSpecialTitle.value = row.specialTitle || '';
  editRole.value = row.role;
  editName.value = row.name;

  const mask = parsePerm(row.permissions);
  selectedPerms.value = PERM_LABELS.filter((p) => (mask & PERM[p.key]) === PERM[p.key]).map((p) => p.key);
  editOpen.value = true;
}

async function loadTitleLibrary() {
  try {
    const res = await api.adminListTitles();
    titleLibrary.value = res.items || [];
  } catch {
    /* 称号库不可用时静默降级，不阻断用户管理 */
  }
}

async function grantTitle() {
  const target = editingUser.value;
  if (!target || !selectedTitleId.value || granting.value) return;
  granting.value = true;
  try {
    const res = await api.adminGrantTitle({ titleId: selectedTitleId.value, userIds: [target.id] });
    if (res.granted === 0) {
      site.notify('该用户已持有此称号或已达持有上限', 'warning');
    } else {
      site.notify('已授予称号', 'success');
    }
    await refreshUser(target.id);
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '授予失败', 'error');
  } finally {
    granting.value = false;
  }
}

async function revokeTitle(titleId: string) {
  const target = editingUser.value;
  if (!target || granting.value) return;
  granting.value = true;
  try {
    await api.adminRevokeTitle({ titleId, userIds: [target.id] });
    site.notify('已收回称号', 'success');
    await refreshUser(target.id);
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '收回失败', 'error');
  } finally {
    granting.value = false;
  }
}

async function refreshUser(userId: string) {
  await loadUsers();
  const fresh = users.value.find((u) => u.id === userId);
  if (fresh) editingUser.value = fresh;
}

async function saveEdit() {
  if (!editingUser.value) return;
  saving.value = true;
  try {
    let nextMask = 0n;
    for (const k of selectedPerms.value) {
      nextMask |= PERM[k];
    }
    const nextName = editName.value.trim();
    const res = await api.adminUpdateUser({
      userId: editingUser.value.id,
      level: editLevel.value,
      exp: editExp.value,
      ...(nextName && nextName !== editingUser.value.name ? { name: nextName } : {}),
      ...(canManageIdentity.value
        ? {
            specialTitle: editSpecialTitle.value || null,
            role: editRole.value,
            permissions: nextMask.toString(),
          }
        : {}),
    });
    if (res.user) {
      const idx = users.value.findIndex((u) => u.id === res.user.id);
      if (idx !== -1) users.value[idx] = { ...users.value[idx], ...res.user };
    } else {
      await loadUsers();
    }
    site.notify('已更新', 'success');
    editOpen.value = false;
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '更新用户信息失败', 'error');
  } finally {
    saving.value = false;
  }
}

onMounted(() => {
  void loadUsers();
  void loadTitleLibrary();
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <t-card title="用户管理" :bordered="true">
      <template #actions>
        <div class="flex items-center gap-2 flex-wrap">
          <t-input
            v-model="searchQ"
            :placeholder="canManageIdentity ? '昵称 / 用户名 / 手机号' : '昵称 / 用户名'"
            size="small"
            class="!w-[132px] sm:!w-[200px]"
            clearable
            @enter="loadUsers"
          />
          <t-button size="small" theme="primary" :loading="loading" @click="loadUsers">搜索</t-button>
        </div>
      </template>

      <Transition name="ds-expand">
        <t-alert v-if="loadError" theme="error" :message="loadError" class="mb-3">
          <template #operation>
            <t-button size="small" variant="outline" @click="loadUsers">重试</t-button>
          </template>
        </t-alert>
      </Transition>

      <div class="overflow-x-auto">
        <t-table
          row-key="id"
          :data="users"
          :columns="columns"
          :loading="loading"
          size="small"
          stripe
          hover
          empty="未找到匹配的用户"
        >
          <template #user="{ row }">
            <div class="flex items-center gap-2">
              <AvatarBadge :name="row.name" :role="row.role" :level="row.level" size="sm" />
              <span class="font-semibold truncate">{{ row.name }}</span>
            </div>
          </template>
          <template #username="{ row }">
            <div class="flex flex-col leading-tight">
              <span class="truncate">@{{ row.username || '—' }}</span>
              <span v-if="row.phone" class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">{{ row.phone }}</span>
            </div>
          </template>
          <template #role="{ row }">
            <div class="flex items-center gap-1 flex-wrap">
              <t-tag
                size="small"
                :theme="row.role === 'super_admin' ? 'warning' : row.role === 'admin' ? 'danger' : 'default'"
                variant="light"
              >
                {{ row.role === 'super_admin' ? '超级管理员' : row.role === 'admin' ? '管理员' : '普通用户' }}
              </t-tag>
              <t-tag v-if="row.specialTitle" size="small" theme="primary" variant="outline">
                {{ row.specialTitle }}
              </t-tag>
              <CustomTitleBadges :titles="row.customTitles" size="sm" />
            </div>
          </template>
          <template #level="{ row }">
            <span class="tabular-nums text-[0.8125rem]">Lv{{ row.level }} · {{ row.exp }} EXP</span>
          </template>
          <template #inviter="{ row }">
            <div v-if="row.inviter" class="flex flex-col leading-tight">
              <span class="truncate">{{ row.inviter.name }}</span>
              <span class="text-[0.75rem] text-[var(--ds-color-text-3)] truncate">
                @{{ row.inviter.username || '—' }}
                <template v-if="row.inviteCode"> · {{ row.inviteCode }}</template>
              </span>
            </div>
            <span v-else-if="row.invitedBy" class="text-[0.8125rem] text-[var(--ds-color-text-3)]">邀请人已注销</span>
            <span v-else class="text-[0.8125rem] text-[var(--ds-color-text-3)]">—</span>
          </template>
          <template #isBanned="{ row }">
            <t-switch
              :value="row.isBanned"
              :disabled="row.canBan === false"
              @change="(val: unknown) => toggleBan(row, Boolean(val))"
            />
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
        </t-table>
      </div>
    </t-card>

    <!-- User Editor Dialog -->
    <t-dialog
      v-model:visible="editOpen"
      :header="`编辑用户 · ${editingUser?.name || ''}`"
      width="min(560px, 92vw)"
      confirm-btn="保存变更"
      :confirm-loading="saving"
      @confirm="saveEdit"
    >
      <div class="flex flex-col gap-4">
        <div>
          <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">昵称</div>
          <t-input v-model="editName" maxlength="24" placeholder="昵称" />
        </div>

        <div>
          <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">邀请人</div>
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

        <div class="grid grid-cols-2 gap-3">
          <div>
            <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">等级（1–6）</div>
            <t-input-number v-model="editLevel" :min="1" :max="6" style="width: 100%" />
          </div>
          <div>
            <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">经验值</div>
            <t-input-number v-model="editExp" :min="0" :max="10000000" style="width: 100%" />
          </div>
        </div>

        <div class="grid grid-cols-2 gap-3">
          <div>
            <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">角色</div>
            <t-select v-model="editRole" :disabled="!canManageIdentity">
              <t-option value="user" label="普通用户" />
              <t-option value="admin" label="管理员" />
              <t-option value="super_admin" label="超级管理员" />
            </t-select>
          </div>
          <div>
            <div class="text-[0.75rem] mb-1 text-[var(--ds-color-text-3)]">特殊称号</div>
            <t-select v-model="editSpecialTitle" :disabled="!canManageIdentity" clearable placeholder="无特殊称号">
              <t-option v-for="t in SPECIAL_TITLE_VALUES" :key="t" :value="t" :label="t" />
            </t-select>
          </div>
        </div>

        <div>
          <div class="text-[0.75rem] mb-2 text-[var(--ds-color-text-3)]">权限</div>
          <div class="grid grid-cols-2 gap-2">
            <label
              v-for="p in PERM_LABELS"
              :key="p.key"
              class="inline-flex items-center gap-2 text-[0.8125rem] cursor-pointer"
            >
              <input
                v-model="selectedPerms"
                type="checkbox"
                :value="p.key"
                :disabled="!canManageIdentity"
                class="accent-[var(--ds-color-brand)] disabled:opacity-50"
              />
              <span>{{ p.label }}</span>
            </label>
          </div>
        </div>

        <div class="pt-3 border-t border-[var(--ds-color-border)]">
          <div class="text-[0.75rem] mb-2 text-[var(--ds-color-text-3)]">
            自定义称号（{{ (editingUser?.customTitles?.length ?? 0) }}/{{ MAX_CUSTOM_TITLES_PER_USER }}）
          </div>
          <div v-if="editingUser?.customTitles?.length" class="flex flex-wrap gap-1.5 mb-2">
            <span
              v-for="t in editingUser.customTitles"
              :key="t.id"
              class="ds-badge"
              :style="{
                color: t.color,
                backgroundColor: `color-mix(in srgb, ${t.color} 14%, transparent)`,
                borderColor: `color-mix(in srgb, ${t.color} 36%, transparent)`,
              }"
            >
              {{ t.name }}
              <button
                type="button"
                class="border-0 bg-transparent p-0 ml-1 cursor-pointer opacity-60 hover:opacity-100"
                :disabled="granting"
                aria-label="收回称号"
                @click="revokeTitle(t.id)"
              >
                ×
              </button>
            </span>
          </div>
          <p v-else class="text-[0.75rem] text-[var(--ds-color-text-3)] mb-2">暂未持有自定义称号</p>

          <div class="flex items-center gap-2">
            <t-select v-model="selectedTitleId" placeholder="选择要授予的称号" class="flex-1" clearable>
              <t-option v-for="t in titleLibrary" :key="t.id" :value="t.id" :label="t.name" />
            </t-select>
            <t-button
              size="small"
              theme="primary"
              :loading="granting"
              :disabled="!selectedTitleId"
              @click="grantTitle"
            >
              授予
            </t-button>
          </div>
          <p v-if="!titleLibrary.length" class="mt-2 text-[0.75rem] text-[var(--ds-color-text-3)]">
            称号库为空，请先到「称号库」页创建称号。
          </p>
        </div>
      </div>
    </t-dialog>
  </div>
</template>
