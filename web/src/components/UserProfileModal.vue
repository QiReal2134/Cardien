<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { api, ApiError, type PostItem, type SessionUser } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { useModalA11y } from '@web/composables/useModalA11y';
import { formatRelativeTime, resolveAdaptiveNameColor } from '@web/utils/format';
import { compactPostTitle } from '@web/utils/text';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import { formatBannedLabel } from '@shared/ban';
import { CustomTitleBadges } from '@web/installed';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import IconSvg from '@web/components/IconSvg.vue';

const props = defineProps<{
  open: boolean;
  userId: string | null;
  preview?: boolean;
}>();

const emit = defineEmits<{
  close: [];
}>();

const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();

const dialogRef = ref<HTMLElement | null>(null);
const loading = ref(false);
const errorMsg = ref('');
const profileUser = ref<(SessionUser & { bio?: string | null }) | null>(null);
const postCount = ref(0);
const likeCount = ref(0);
const followerCount = ref(0);
const followingCount = ref(0);
const isFollowing = ref(false);
const followLoading = ref(false);
const recentPosts = ref<PostItem[]>([]);
let loadSeq = 0;

useModalA11y(computed(() => props.open), dialogRef, {
  onClose: () => emit('close'),
});

const isSelf = computed(() => Boolean(auth.currentUid && props.userId && auth.currentUid === props.userId));

const levelsEnabled = computed(() => site.isPluginEnabled('levels'));

async function loadProfile() {
  const uid = props.userId?.trim();
  if (!props.open || !uid) return;
  const seq = ++loadSeq;
  loading.value = true;
  errorMsg.value = '';
  profileUser.value = null;
  recentPosts.value = [];
  try {
    const res = await api.getUserProfile(uid);
    if (seq !== loadSeq) return;
    profileUser.value = props.preview
      ? { ...res.user, username: null, role: 'user' }
      : res.user;
    postCount.value = res.stats?.posts ?? 0;
    likeCount.value = res.stats?.likes ?? 0;
    followerCount.value = res.followerCount ?? res.stats?.followerCount ?? 0;
    followingCount.value = res.followingCount ?? res.stats?.followingCount ?? 0;
    isFollowing.value = Boolean(res.isFollowing);
    recentPosts.value = res.recentPosts ?? res.posts ?? [];
  } catch (err) {
    if (seq !== loadSeq) return;
    errorMsg.value = err instanceof ApiError ? err.message : '加载用户资料失败';
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
}

async function toggleFollow() {
  if (!profileUser.value || followLoading.value || isSelf.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const targetId = profileUser.value.id;
  const seq = loadSeq;
  const isCurrent = () => seq === loadSeq && profileUser.value?.id === targetId;
  followLoading.value = true;
  try {
    if (isFollowing.value) {
      const res = await api.unfollowUser(targetId);
      if (!isCurrent()) return;
      isFollowing.value = res.following ?? false;
      if (typeof res.followerCount === 'number') {
        followerCount.value = res.followerCount;
      } else {
        followerCount.value = Math.max(0, followerCount.value - 1);
      }
    } else {
      const res = await api.followUser(targetId);
      if (!isCurrent()) return;
      isFollowing.value = res.following ?? true;
      if (typeof res.followerCount === 'number') {
        followerCount.value = res.followerCount;
      } else {
        followerCount.value += 1;
      }
    }
  } catch (err) {
    if (isCurrent()) {
      site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
    }
  } finally {
    followLoading.value = false;
  }
}

function goDirectMessage() {
  if (!profileUser.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const peerId = profileUser.value.id;
  emit('close');
  void router.push(`/messages?peer=${encodeURIComponent(peerId)}`);
}

function openPost(postId: string) {
  emit('close');
  void router.push(`/post/${encodeURIComponent(postId)}`);
}

watch(
  () => [props.open, props.userId] as const,
  ([open, uid]) => {
    if (!open) return;
    if (uid) {
      void loadProfile();
    } else {
      loading.value = false;
      profileUser.value = null;
      errorMsg.value = '无效的用户信息';
    }
  },
  { immediate: true }
);
</script>

<template>
  <Teleport to="body">
    <Transition name="ds-modal" appear>
      <div
        v-if="open"
        class="ds-modal-backdrop"
        role="dialog"
        aria-modal="true"
        :aria-label="preview ? '访客视角' : '用户资料'"
        @click.self="emit('close')"
      >
        <div ref="dialogRef" tabindex="-1" class="ds-modal outline-none [--ds-modal-width:460px]">
          <div class="flex items-center justify-between gap-3 mb-4">
            <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)]">{{ preview ? '访客视角' : '用户资料' }}</h2>
            <button
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--icon shrink-0"
              aria-label="关闭弹窗"
              @click="emit('close')"
            >
              <IconSvg name="x" :size="18" />
            </button>
          </div>

          <div v-if="loading" class="py-10 flex flex-col items-center gap-3">
            <div class="ds-skeleton h-14 w-14 rounded-full" />
            <div class="ds-skeleton h-4 w-32" />
            <div class="ds-skeleton h-3 w-48" />
          </div>

          <div v-else-if="errorMsg" class="py-6 text-center flex flex-col items-center gap-2.5">
            <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ errorMsg }}</p>
            <button type="button" class="ds-btn ds-btn--sm" @click="loadProfile">重试</button>
          </div>

          <div v-else-if="profileUser" class="flex flex-col gap-4">
            <div class="flex items-start justify-between gap-3">
              <div class="flex items-center gap-3 min-w-0">
                <AvatarBadge
                  :name="profileUser.name"
                  :avatar-url="profileUser.avatarUrl"
                  :role="profileUser.role"
                  :level="profileUser.level"
                  :name-color="profileUser.nameColor"
                  size="xl"
                  :show-level="levelsEnabled"
                />
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span
                      class="text-[1.0625rem] font-semibold truncate"
                      :style="levelsEnabled && profileUser.nameColor ? { color: resolveAdaptiveNameColor(profileUser.nameColor, profileUser.role, profileUser.level) } : undefined"
                    >
                      {{ profileUser.name }}
                    </span>
                    <VerifiedBadges :role="profileUser.role" :is-verified="profileUser.isVerified" size="sm" />
                    <span
                      v-if="profileUser.isBanned"
                      class="ds-badge ds-badge--danger !h-[18px] !text-[0.6875rem]"
                    >
                      {{ formatBannedLabel(profileUser.isBanned, profileUser.bannedUntil) }}
                    </span>
                    <CustomTitleBadges v-if="levelsEnabled" :titles="profileUser.customTitles" size="sm" />
                  </div>
                  <p v-if="profileUser.username" class="text-[0.8125rem] text-[var(--ds-color-text-3)] mt-0.5">
                    @{{ profileUser.username }}
                  </p>
                </div>
              </div>
            </div>

            <p v-if="profileUser.bio" class="text-[0.875rem] text-[var(--ds-color-text-2)] leading-relaxed break-words">
              {{ profileUser.bio }}
            </p>

            <div class="grid grid-cols-4 gap-2 py-3 px-2 rounded-[var(--ds-radius-md)] text-center tabular-nums bg-[var(--ds-color-surface-soft)]">
              <div>
                <div class="text-[0.9375rem] font-semibold">{{ postCount }}</div>
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">帖子</div>
              </div>
              <div>
                <div class="text-[0.9375rem] font-semibold">{{ likeCount }}</div>
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">获赞</div>
              </div>
              <div>
                <div class="text-[0.9375rem] font-semibold">{{ followerCount }}</div>
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">粉丝</div>
              </div>
              <div>
                <div class="text-[0.9375rem] font-semibold">{{ followingCount }}</div>
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">关注</div>
              </div>
            </div>

            <div v-if="!isSelf" class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="ds-btn flex-1 min-w-24"
                :class="isFollowing ? '' : 'ds-btn--primary'"
                :disabled="followLoading"
                @click="toggleFollow"
              >
                {{ followLoading ? '处理中…' : isFollowing ? '已关注' : '关注' }}
              </button>
              <button
                type="button"
                class="ds-btn flex-1 min-w-24"
                :class="isFollowing ? 'ds-btn--primary' : 'ds-btn--soft'"
                @click="goDirectMessage"
              >
                <IconSvg name="mail" :size="16" /> 私信
              </button>
            </div>

            <div class="flex flex-col gap-2 pt-1">
              <h3 class="text-sm font-semibold">近期帖子</h3>
              <div v-if="!recentPosts.length" class="py-3 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
                暂无公开帖子
              </div>
              <div v-else class="flex flex-col gap-2 -mx-2 max-h-[220px] overflow-y-auto">
                <button
                  v-for="p in recentPosts"
                  :key="p.id"
                  type="button"
                  class="w-full text-left p-2 rounded-[var(--ds-radius-sm)] bg-[var(--ds-color-post)] hover:bg-[var(--ds-color-post-hover)] active:bg-[var(--ds-color-surface-sink)] focus-visible:-outline-offset-2 cursor-pointer transition-colors"
                  @click="openPost(p.id)"
                >
                  <div class="text-sm font-medium text-[var(--ds-color-text)] line-clamp-2 [overflow-wrap:anywhere]">
                    {{ compactPostTitle(p, 90) }}
                  </div>
                  <div class="text-xs text-[var(--ds-color-text-3)] mt-0.5 flex flex-wrap items-center gap-2 tabular-nums [overflow-wrap:anywhere]">
                    <span v-if="p.blockName">{{ p.blockName }}</span>
                    <span>{{ formatRelativeTime(p.publishedAt ?? p.createdAt) }}</span>
                    <span>赞 {{ p.likeCount ?? 0 }}</span>
                  </div>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
