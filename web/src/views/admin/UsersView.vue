<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { PERM, parsePerm, type PermKey, type UserRole } from '@shared/permissions';
import { SPECIAL_TITLE_VALUES } from '@shared/levels';
import { api, ApiError, type AdminUserItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { useAuthStore } from '@web/stores/auth';
import { confirmAction } from '@web/composables/useConfirm';
import AvatarBadge from '@web/components/AvatarBadge.vue';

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
const selectedPerms = ref<PermKey[]>([]);
const saving = ref(false);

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

  const mask = parsePerm(row.permissions);
  selectedPerms.value = PERM_LABELS.filter((p) => (mask & PERM[p.key]) === PERM[p.key]).map((p) => p.key);
  editOpen.value = true;
}

async function saveEdit() {
  if (!editingUser.value) return;
  saving.value = true;
  try {
    let nextMask = 0n;
    for (const k of selectedPerms.value) {
      nextMask |= PERM[k];
    }
    const res = await api.adminUpdateUser({
      userId: editingUser.value.id,
      level: editLevel.value,
      exp: editExp.value,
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

onMounted(loadUsers);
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
            </div>
          </template>
          <template #level="{ row }">
            <span class="tabular-nums text-[0.8125rem]">Lv{{ row.level }} · {{ row.exp }} EXP</span>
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
      </div>
    </t-dialog>
  </div>
</template>
