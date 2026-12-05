<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, ApiError } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { formatRelativeTime, formatShanghaiTime, resolveAdaptiveNameColor } from '@web/utils/format';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import IconSvg from '@web/components/IconSvg.vue';

interface ConvItem {
  peerId: string;
  peerName: string;
  peerStudentId: string;
  peerRole: string;
  peerLevel: number;
  peerNameColor: string | null;
  lastMessage: string;
  lastAt: string;
  unreadCount: number;
}

interface DmItem {
  id: string;
  senderId: string;
  recipientId: string;
  content: string;
  isRead: boolean;
  createdAt: string;
}

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();

const conversations = ref<ConvItem[]>([]);
const activePeerId = ref<string>(typeof route.query.peer === 'string' ? route.query.peer : '');
const activePeer = ref<{ id: string; name: string; studentId: string; role: string; level: number; nameColor: string | null } | null>(null);
const messages = ref<DmItem[]>([]);
const loadingList = ref(false);
const loadingThread = ref(false);
const draft = ref('');
const sending = ref(false);

const newPeerAccount = ref('');
const newModalOpen = ref(false);
const threadEl = ref<HTMLElement | null>(null);
const msgInputEl = ref<HTMLInputElement | null>(null);

async function loadConversations() {
  if (!auth.isLoggedIn) return;
  loadingList.value = true;
  try {
    const res = await api.listConversations();
    conversations.value = res.items || [];
    if (!activePeerId.value && conversations.value.length > 0) {
      activePeerId.value = conversations.value[0]!.peerId;
    }
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '加载私信列表失败', 'error');
  } finally {
    loadingList.value = false;
  }
}

async function loadThread(peerId: string) {
  if (!auth.isLoggedIn || !peerId) return;
  loadingThread.value = true;
  try {
    const res = await api.getConversationMessages(peerId);
    activePeer.value = res.peer;
    messages.value = res.items || [];
    const target = conversations.value.find((c) => c.peerId === peerId);
    if (target) target.unreadCount = 0;
    await nextTick();
    if (threadEl.value) {
      threadEl.value.scrollTop = threadEl.value.scrollHeight;
    }
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '加载会话失败', 'error');
  } finally {
    loadingThread.value = false;
  }
}

function selectPeer(peerId: string) {
  activePeerId.value = peerId;
  newModalOpen.value = false;
  router.replace({ path: '/messages', query: { peer: peerId } });
  nextTick(() => msgInputEl.value?.focus());
}

async function sendMessage() {
  const text = draft.value.trim();
  if (!text || sending.value) return;
  if (!activePeerId.value && !newPeerAccount.value.trim()) return;

  sending.value = true;
  try {
    const res = await api.sendDirectMessage(
      activePeerId.value
        ? { toUserId: activePeerId.value, content: text }
        : { toAccount: newPeerAccount.value.trim(), content: text }
    );
    draft.value = '';
    newModalOpen.value = false;
    newPeerAccount.value = '';
    if (res.peerId && res.peerId !== activePeerId.value) {
      activePeerId.value = res.peerId;
    } else if (res.message) {
      messages.value.push(res.message);
      await nextTick();
      if (threadEl.value) threadEl.value.scrollTop = threadEl.value.scrollHeight;
    }
    void loadConversations();
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '发送失败', 'error');
  } finally {
    sending.value = false;
  }
}

watch(
  () => route.query.peer,
  (val) => {
    if (typeof val === 'string' && val && val !== activePeerId.value) {
      activePeerId.value = val;
    }
  }
);

watch(activePeerId, (id) => {
  if (id) void loadThread(id);
});

watch(
  () => auth.isLoggedIn,
  (loggedIn) => {
    if (loggedIn) {
      void loadConversations().then(() => {
        if (activePeerId.value) void loadThread(activePeerId.value);
      });
    }
  }
);

onMounted(() => {
  if (auth.isLoggedIn) {
    void loadConversations().then(() => {
      if (activePeerId.value) void loadThread(activePeerId.value);
    });
  }
});
</script>

<template>
  <div class="max-w-[1160px] mx-auto px-4 sm:px-6 py-5">
    <div v-if="!auth.isLoggedIn" class="ds-card p-10 text-center flex flex-col items-center gap-3">
      <p class="text-[0.875rem] text-[var(--ds-color-text-3)]">请先登录后查看私信</p>
      <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录</button>
    </div>

    <div v-else class="ds-card overflow-hidden grid grid-cols-1 md:grid-cols-[280px_minmax(0,1fr)] h-[calc(100dvh-160px)] min-h-[520px]">
      <!-- Conversation List -->
      <aside class="border-b md:border-b-0 md:border-r border-[var(--ds-color-border)] flex flex-col min-h-0">
        <div class="px-4 py-3 border-b border-[var(--ds-color-border)] flex items-center justify-between gap-2">
          <h1 class="text-[0.9375rem] font-semibold tracking-[-0.015em]">私信</h1>
          <button type="button" class="ds-btn ds-btn--sm" @click="newModalOpen = !newModalOpen">
            <IconSvg :name="newModalOpen ? 'x' : 'plus'" :size="14" /> {{ newModalOpen ? '取消' : '新私信' }}
          </button>
        </div>

        <form v-if="newModalOpen" class="p-3 border-b border-[var(--ds-color-border)] flex flex-col gap-2" @submit.prevent="activePeerId = ''; sendMessage()">
          <input v-model="newPeerAccount" type="text" class="ds-input !h-8 text-[0.8125rem]" placeholder="对方学号或昵称" required />
          <input v-model="draft" type="text" class="ds-input !h-8 text-[0.8125rem]" placeholder="输入消息…" required />
          <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="sending">发送</button>
        </form>

        <div class="flex-1 overflow-y-auto divide-y divide-[var(--ds-color-border)]">
          <div v-if="loadingList && !conversations.length" class="p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
            加载中…
          </div>
          <div v-else-if="!conversations.length" class="p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
            暂无会话
          </div>
          <button
            v-for="c in conversations"
            :key="c.peerId"
            type="button"
            class="w-full px-3.5 py-3 border-0 text-left flex items-center gap-2.5 cursor-pointer transition-colors hover:bg-[var(--td-bg-color-container-hover)]"
            :style="
              activePeerId === c.peerId
                ? { background: 'var(--ds-color-brand-soft)' }
                : undefined
            "
            @click="selectPeer(c.peerId)"
          >
            <AvatarBadge :name="c.peerName" :role="c.peerRole" :level="c.peerLevel" :name-color="c.peerNameColor" size="sm" />
            <div class="min-w-0 flex-1">
              <div class="flex items-center justify-between gap-2">
                <span
                  class="text-[0.8125rem] font-semibold truncate"
                  :style="{ color: resolveAdaptiveNameColor(c.peerNameColor, c.peerRole, c.peerLevel) }"
                >
                  {{ c.peerName }}
                </span>
                <span class="text-[0.6875rem] text-[var(--ds-color-text-3)] tabular-nums shrink-0">
                  {{ formatRelativeTime(c.lastAt) }}
                </span>
              </div>
              <div class="flex items-center justify-between gap-2 mt-0.5">
                <span class="text-[0.75rem] text-[var(--ds-color-text-3)] truncate">{{ c.lastMessage }}</span>
                <span
                  v-if="c.unreadCount > 0"
                  class="px-1.5 min-w-[18px] h-[18px] rounded-full text-[0.6875rem] font-semibold tabular-nums inline-flex items-center justify-center shrink-0"
                  style="background: var(--ds-color-danger-solid); color: #ffffff"
                >
                  {{ c.unreadCount }}
                </span>
              </div>
            </div>
          </button>
        </div>
      </aside>

      <!-- Active Thread -->
      <section class="flex flex-col min-w-0">
        <div class="px-4 py-3 border-b border-[var(--ds-color-border)] flex items-center gap-2.5 min-h-[49px]">
          <template v-if="activePeer">
            <AvatarBadge :name="activePeer.name" :role="activePeer.role" :level="activePeer.level" :name-color="activePeer.nameColor" size="sm" />
            <span
              class="text-[0.875rem] font-semibold"
              :style="{ color: resolveAdaptiveNameColor(activePeer.nameColor, activePeer.role, activePeer.level) }"
            >
              {{ activePeer.name }}
            </span>
          </template>
          <span v-else class="text-[0.875rem] text-[var(--ds-color-text-3)]">选择会话</span>
        </div>

        <div ref="threadEl" class="flex-1 overflow-y-auto p-4 flex flex-col gap-3 min-h-0">
          <div v-if="loadingThread" class="py-10 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
            加载中…
          </div>
          <div v-else-if="!activePeerId" class="py-10 text-center flex flex-col items-center gap-2.5 text-[0.8125rem] text-[var(--ds-color-text-3)]">
            <span>暂无选中会话</span>
            <button type="button" class="ds-btn ds-btn--sm" @click="newModalOpen = true">
              <IconSvg name="plus" :size="14" /> 新私信
            </button>
          </div>
          <div v-else-if="!messages.length" class="py-10 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
            暂无消息
          </div>
          <div
            v-for="m in messages"
            :key="m.id"
            class="flex flex-col max-w-[78%]"
            :class="m.senderId === auth.user?.id ? 'self-end items-end' : 'self-start items-start'"
          >
            <div
              class="px-3.5 py-2 rounded-[var(--ds-radius-md)] text-[0.875rem] leading-relaxed break-words"
              :style="
                m.senderId === auth.user?.id
                  ? { background: 'var(--ds-color-brand)', color: 'var(--ds-color-on-brand)' }
                  : { background: 'var(--ds-color-surface-soft)', color: 'var(--ds-color-text)' }
              "
            >
              {{ m.content }}
            </div>
            <span class="text-[0.6875rem] text-[var(--ds-color-text-3)] mt-1 tabular-nums">
              {{ formatShanghaiTime(m.createdAt) }}
            </span>
          </div>
        </div>

        <form v-if="activePeerId" class="p-3 border-t border-[var(--ds-color-border)] flex items-center gap-2" @submit.prevent="sendMessage">
          <input
            ref="msgInputEl"
            v-model="draft"
            type="text"
            class="ds-input flex-1"
            placeholder="输入私信内容…（Enter 发送）"
            maxlength="2000"
          />
          <button type="submit" class="ds-btn ds-btn--primary" :disabled="sending || !draft.trim()">
            <IconSvg name="send" :size="15" /> 发送
          </button>
        </form>
      </section>
    </div>
  </div>
</template>
