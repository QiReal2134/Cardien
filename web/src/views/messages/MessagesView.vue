<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import { useRoute, useRouter } from 'vue-router';
import { api, ApiError } from '@web/api/client';
import { mergeMessages, pageCursor, type MessageCursor } from '@web/utils/message-page';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { formatRelativeTime, formatShanghaiTime, resolveAdaptiveNameColor } from '@web/utils/format';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import ChatRoomPanel from '@web/components/ChatRoomPanel.vue';
import IconSvg from '@web/components/IconSvg.vue';

interface ConvItem {
  peerId: string;
  peerName: string;
  peerUsername?: string | null;
  peerRole?: string | null;
  peerLevel: number;
  peerNameColor: string | null;
  peerAvatarUrl?: string | null;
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
const initialPeerQuery = typeof route.query.peer === 'string' ? route.query.peer.trim() : '';
const activePeerId = ref<string>(initialPeerQuery);
const desktop = useMediaQuery('(min-width: 768px)');
const activeRoom = computed(() =>
  !activePeerId.value && (route.query.room === '1' || desktop.value)
);
const hasActivePane = computed(() => activeRoom.value || Boolean(activePeerId.value));
const canViewSoftRoom = computed(() => !auth.isLoggedIn && site.config.loginWall === 'soft');
const showGuestWall = computed(() => !auth.isLoggedIn && !canViewSoftRoom.value);
const activePeer = ref<{ id: string; name: string; username?: string | null; role?: string | null; level: number; nameColor: string | null; avatarUrl?: string | null } | null>(null);
const messages = ref<DmItem[]>([]);
const loadingList = ref(false);
const loadingThread = ref(false);
const drafts = ref(new Map<string, string>());
const threadDraft = computed({
  get: () => drafts.value.get(activePeerId.value) ?? '',
  set: (text: string) => {
    if (text) drafts.value.set(activePeerId.value, text);
    else drafts.value.delete(activePeerId.value);
  },
});
const hasOlder = ref(false);
const loadingOlder = ref(false);
let syncCursor: MessageCursor | null = null;
let threadGeneration = 0;
const newMessageDraft = ref('');
const sending = ref(false);
const listError = ref('');
const threadError = ref('');
const threadReady = computed(() =>
  !loadingThread.value && !threadError.value && activePeer.value?.id === activePeerId.value &&
  route.query.peer === activePeerId.value
);

const newPeerAccount = ref('');
const peerCandidates = ref<Array<{ id: string; name: string; username: string }>>([]);
const newModalOpen = ref(false);
const threadEl = ref<HTMLElement | null>(null);
const msgInputEl = ref<HTMLInputElement | null>(null);
const DM_POLL_MIN_MS = 8000;
const DM_POLL_MAX_MS = 30000;
let pollTimer: number | null = null;
let pollDelayMs = DM_POLL_MIN_MS;
let convReqSeq = 0;
let threadReqSeq = 0;
let isUnmounted = false;

async function loadConversations() {
  if (!auth.isLoggedIn) return;
  const seq = ++convReqSeq;
  loadingList.value = true;
  listError.value = '';
  try {
    const res = await api.listConversations();
    if (isUnmounted || seq !== convReqSeq || !auth.isLoggedIn) return;
    conversations.value = res.items || [];
  } catch (err) {
    if (isUnmounted || seq !== convReqSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载私信列表失败';
    listError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === convReqSeq) {
      loadingList.value = false;
    }
  }
}

async function loadThread(peerId: string) {
  if (!auth.isLoggedIn || !peerId) return;
  const seq = ++threadReqSeq;
  stopThreadPoll();
  threadGeneration++;
  activePeer.value = null;
  messages.value = [];
  syncCursor = null;
  hasOlder.value = false;
  loadingOlder.value = false;
  loadingThread.value = true;
  threadError.value = '';
  try {
    const res = await api.getConversationMessages(peerId);
    if (isUnmounted || seq !== threadReqSeq || activePeerId.value !== peerId || !auth.isLoggedIn) return;
    activePeer.value = res.peer;
    messages.value = res.items || [];
    syncCursor = pageCursor(messages.value);
    hasOlder.value = res.hasMore;
    const target = conversations.value.find((c) => c.peerId === peerId);
    if (target) target.unreadCount = res.remainingUnread;
    loadingThread.value = false;
    void site.refreshUnread(true);
    await nextTick();
    if (!isUnmounted && seq === threadReqSeq && threadEl.value) {
      msgInputEl.value?.focus();
      threadEl.value.scrollTop = threadEl.value.scrollHeight;
    }
  } catch (err) {
    if (isUnmounted || seq !== threadReqSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载会话失败';
    threadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === threadReqSeq) {
      loadingThread.value = false;
      if (auth.isLoggedIn && activePeerId.value === peerId && !threadError.value) {
        scheduleThreadPoll();
      }
    }
  }
}

async function loadOlder() {
  const first = messages.value[0];
  if (!first || loadingOlder.value || !hasOlder.value || !threadReady.value) return;
  const peerId = activePeerId.value;
  const gen = threadGeneration;
  loadingOlder.value = true;
  try {
    const res = await api.getConversationMessages(peerId, { before: first.createdAt, beforeId: first.id });
    if (isUnmounted || gen !== threadGeneration || activePeerId.value !== peerId) return;
    const el = threadEl.value;
    const height = el?.scrollHeight ?? 0;
    messages.value = mergeMessages(messages.value, res.items);
    hasOlder.value = res.hasMore;
    const target = conversations.value.find(c => c.peerId === peerId);
    if (target) target.unreadCount = res.remainingUnread;
    void site.refreshUnread(true);
    await nextTick();
    if (el && gen === threadGeneration) el.scrollTop += el.scrollHeight - height;
  } catch {
    if (!isUnmounted && gen === threadGeneration) site.notify('加载历史私信失败', 'error');
  } finally {
    if (gen === threadGeneration) loadingOlder.value = false;
  }
}

function selectRoom() {
  activePeerId.value = '';
  activePeer.value = null;
  messages.value = [];
  threadError.value = '';
  newModalOpen.value = false;
  router.replace({ path: '/messages', query: { room: '1' } });
}

function selectPeer(peerId: string) {
  activePeerId.value = peerId;
  newModalOpen.value = false;
  router.replace({ path: '/messages', query: { peer: peerId } });
}

function backToList() {
  activePeerId.value = '';
  activePeer.value = null;
  messages.value = [];
  router.replace({ path: '/messages', query: {} });
}

function toggleNewDm() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  newModalOpen.value = !newModalOpen.value;
}

async function sendThreadMessage() {
  const text = threadDraft.value.trim();
  const targetPeerId = activePeerId.value;
  if (!text || sending.value || !targetPeerId || !threadReady.value) return;
  const draft = threadDraft.value;
  const owner = auth.currentUid;

  sending.value = true;
  try {
    const res = await api.sendDirectMessage({ toUserId: targetPeerId, content: text });
    if (isUnmounted || !auth.isLoggedIn) return;
    if (auth.currentUid !== owner) return;
    if (drafts.value.get(targetPeerId) === draft) drafts.value.delete(targetPeerId);
    if (res.message && activePeerId.value === targetPeerId) {
      messages.value = mergeMessages(messages.value, [res.message]);
      await nextTick();
      if (!isUnmounted && activePeerId.value === targetPeerId && threadEl.value) {
        threadEl.value.scrollTop = threadEl.value.scrollHeight;
      }
    }
    void loadConversations();
  } catch (err) {
    if (!isUnmounted) {
      site.notify(err instanceof ApiError ? err.message : '发送失败', 'error');
    }
  } finally {
    if (!isUnmounted) sending.value = false;
  }
}

async function sendNewMessage(forcedUserId?: string) {
  const account = (forcedUserId ?? newPeerAccount.value).trim();
  const text = newMessageDraft.value.trim();
  if (!account || !text || sending.value) return;

  sending.value = true;
  try {
    const res = await api.sendDirectMessage(
      forcedUserId
        ? { toUserId: forcedUserId, content: text }
        : { toAccount: account, content: text }
    );
    if (isUnmounted || !auth.isLoggedIn) return;
    peerCandidates.value = [];
    newMessageDraft.value = '';
    newModalOpen.value = false;
    newPeerAccount.value = '';
    if (res.peerId) {
      if (res.peerId === activePeerId.value && res.message) {
        messages.value = mergeMessages(messages.value, [res.message]);
        await nextTick();
        if (!isUnmounted && activePeerId.value === res.peerId && threadEl.value) {
          threadEl.value.scrollTop = threadEl.value.scrollHeight;
        }
      } else {
        selectPeer(res.peerId);
      }
    }
    void loadConversations();
  } catch (err) {
    if (isUnmounted) return;
    if (err instanceof ApiError && err.status === 409) {
      const details = err.details as { candidates?: Array<{ id: string; name: string; username: string }> } | undefined;
      if (details?.candidates?.length) {
        peerCandidates.value = details.candidates;
        return;
      }
    }
    site.notify(err instanceof ApiError ? err.message : '发送失败', 'error');
  } finally {
    if (!isUnmounted) sending.value = false;
  }
}

function stopThreadPoll() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function scheduleThreadPoll() {
  stopThreadPoll();
  if (isUnmounted || !auth.isLoggedIn || !activePeerId.value) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  pollTimer = window.setTimeout(() => {
    void pollActiveThread();
  }, pollDelayMs);
}

async function pollActiveThread() {
  if (isUnmounted || !auth.isLoggedIn || !activePeerId.value) return;
  if (typeof document !== 'undefined' && document.hidden) {
    stopThreadPoll();
    return;
  }
  if (threadError.value) return;
  if (sending.value || loadingThread.value || loadingOlder.value) {
    scheduleThreadPoll();
    return;
  }
  const peerId = activePeerId.value;
  const seq = ++threadReqSeq;
  const last = syncCursor;
  try {
    /* 增量拉取新消息，避免每次轮询重复传输全部 100 条历史私信 */
    const res = await api.getConversationMessages(
      peerId,
      last ? { after: last.createdAt, afterId: last.id } : undefined
    );
    if (isUnmounted || seq !== threadReqSeq || activePeerId.value !== peerId || !auth.isLoggedIn) return;
    const incoming = res.items || [];
    syncCursor = pageCursor(incoming) ?? last;
    if (!last) hasOlder.value = res.hasMore;
    if (incoming.length > 0) {
      const seen = new Set(messages.value.map((m) => m.id));
      const fresh = incoming.filter((m) => !seen.has(m.id));
      if (fresh.length > 0) {
        const el = threadEl.value;
        const nearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        messages.value = mergeMessages(messages.value, fresh);
        if (nearBottom) {
          await nextTick();
          if (!isUnmounted && seq === threadReqSeq && threadEl.value) {
            threadEl.value.scrollTop = threadEl.value.scrollHeight;
          }
        }
        const target = conversations.value.find((c) => c.peerId === peerId);
        if (target) {
          target.unreadCount = res.remainingUnread;
          const newest = messages.value[messages.value.length - 1]!;
          target.lastMessage = newest.content;
          target.lastAt = newest.createdAt;
        }
        void site.refreshUnread(true);
        pollDelayMs = DM_POLL_MIN_MS;
      } else {
        pollDelayMs = Math.min(DM_POLL_MAX_MS, Math.round(pollDelayMs * 1.5));
      }
    } else {
      pollDelayMs = Math.min(DM_POLL_MAX_MS, Math.round(pollDelayMs * 1.5));
    }
  } catch {
    if (isUnmounted || seq !== threadReqSeq) return;
    pollDelayMs = DM_POLL_MAX_MS;
  } finally {
    if (!isUnmounted && seq === threadReqSeq && auth.isLoggedIn && activePeerId.value === peerId) {
      scheduleThreadPoll();
    }
  }
}

function onVisibilityChange() {
  if (isUnmounted) return;
  if (document.hidden) {
    stopThreadPoll();
  } else if (auth.isLoggedIn && activePeerId.value) {
    pollDelayMs = DM_POLL_MIN_MS;
    void pollActiveThread();
  }
}

function bootstrapMessagesView() {
  const initialPeerId = activePeerId.value;
  if (initialPeerId) {
    void loadThread(initialPeerId);
  }
  void loadConversations();
}

watch(
  () => route.query.peer,
  (peerVal) => {
    const nextPeer = typeof peerVal === 'string' ? peerVal.trim() : '';
    if (nextPeer) {
      if (nextPeer !== activePeerId.value || activeRoom.value) {
        activePeerId.value = nextPeer;
      }
      return;
    }
    if (activePeerId.value) {
      activePeerId.value = '';
      activePeer.value = null;
      messages.value = [];
      threadError.value = '';
    }
  }
);

watch(activePeerId, (id) => {
  pollDelayMs = DM_POLL_MIN_MS;
  if (id) {
    void loadThread(id);
  } else {
    threadReqSeq += 1;
    threadGeneration++;
    hasOlder.value = false;
    loadingThread.value = false;
    stopThreadPoll();
  }
});

watch([newPeerAccount, newModalOpen], () => {
  peerCandidates.value = [];
});

watch(
  () => auth.isLoggedIn,
  (loggedIn) => {
    if (loggedIn) {
      if (!activePeerId.value && typeof route.query.peer === 'string' && route.query.peer.trim()) {
        activePeerId.value = route.query.peer.trim();
      }
      bootstrapMessagesView();
    } else {
      convReqSeq += 1;
      threadReqSeq += 1;
      stopThreadPoll();
      conversations.value = [];
      activePeerId.value = '';
      activePeer.value = null;
      messages.value = [];
      drafts.value.clear();
      newPeerAccount.value = '';
      newMessageDraft.value = '';
      peerCandidates.value = [];
      newModalOpen.value = false;
      listError.value = '';
      threadError.value = '';
    }
  }
);

onMounted(() => {
  if (auth.isLoggedIn) {
    bootstrapMessagesView();
  }
  document.addEventListener('visibilitychange', onVisibilityChange);
});

onUnmounted(() => {
  isUnmounted = true;
  convReqSeq += 1;
  threadReqSeq += 1;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  stopThreadPoll();
});
</script>

<template>
  <div class="max-w-[1160px] mx-auto">
    <Transition name="ds-fade" mode="out-in">
      <div v-if="showGuestWall" key="msg-guest" class="ds-card p-10 text-center flex flex-col items-center gap-3">
        <p class="text-[0.875rem] text-[var(--ds-color-text-3)]">请先登录</p>
        <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录</button>
      </div>

      <div v-else key="msg-main" class="ds-card overflow-hidden grid grid-cols-1 md:grid-cols-[280px_minmax(0,1fr)] ds-viewport-card">
      <!-- Conversation List -->
      <aside
        class="border-b md:border-b-0 md:border-r border-[var(--ds-color-border)] flex flex-col min-h-0"
        :class="hasActivePane ? 'hidden md:flex' : 'flex'"
      >
        <div class="px-4 py-3 border-b border-[var(--ds-color-border)] flex items-center justify-between gap-2">
          <h1 class="text-[0.9375rem] font-semibold tracking-[-0.015em]">私信</h1>
          <button type="button" class="ds-btn ds-btn--sm" @click="toggleNewDm">
            <Transition name="ds-icon-swap" mode="out-in">
              <IconSvg :key="newModalOpen ? 'x' : 'plus'" :name="newModalOpen ? 'x' : 'plus'" :size="14" />
            </Transition>
            {{ newModalOpen ? '取消' : '新私信' }}
          </button>
        </div>

        <Transition name="ds-expand">
          <form v-if="newModalOpen && auth.isLoggedIn" class="p-3 border-b border-[var(--ds-color-border)] flex flex-col gap-2" @submit.prevent="sendNewMessage()">
            <input v-model="newPeerAccount" type="text" class="ds-input !h-10 sm:!h-8 text-[0.8125rem]" placeholder="对方手机号或昵称" aria-label="对方手机号或昵称" required />
            <input v-model="newMessageDraft" type="text" class="ds-input !h-10 sm:!h-8 text-[0.8125rem]" placeholder="输入消息…" aria-label="新私信内容" maxlength="2000" required />
            <div v-if="peerCandidates.length" class="flex flex-col gap-1.5">
              <span class="text-[0.75rem] text-[var(--ds-color-text-3)]">选择收件人</span>
              <button
                v-for="candidate in peerCandidates"
                :key="candidate.id"
                type="button"
                class="ds-btn ds-btn--sm justify-start"
                :disabled="sending"
                @click="sendNewMessage(candidate.id)"
              >
                {{ candidate.name }} · @{{ candidate.username }}
              </button>
            </div>
            <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="sending || !newPeerAccount.trim() || !newMessageDraft.trim()">发送</button>
          </form>
        </Transition>

        <div class="flex-1 overflow-y-auto">
          <!-- Pinned Public Chatroom -->
          <div class="border-b border-[var(--ds-color-border)]">
            <button
              type="button"
              class="w-full px-3.5 py-3 border-0 text-left flex items-center gap-2.5 cursor-pointer transition-[background-color,transform] duration-200 ease-out hover:bg-[var(--td-bg-color-container-hover)] active:scale-[0.99]"
              :style="activeRoom ? { background: 'var(--ds-color-brand-soft)' } : undefined"
              @click="selectRoom"
            >
              <span
                class="w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
                style="background: var(--ds-color-brand-soft); color: var(--ds-color-brand-text)"
                aria-hidden="true"
              >
                <IconSvg name="chat" :size="16" />
              </span>
              <div class="min-w-0 flex-1">
                <div class="flex items-center justify-between gap-1.5">
                  <div class="flex items-center gap-1.5 min-w-0">
                    <span class="text-[0.8125rem] font-semibold truncate text-[var(--ds-color-text)]">
                      {{ site.config.chatRoomName }}
                    </span>
                    <span
                      class="px-1.5 py-0.5 rounded text-[0.6875rem] font-medium shrink-0"
                      style="background: var(--ds-color-brand-soft); color: var(--ds-color-brand-text)"
                    >
                      置顶
                    </span>
                  </div>
                  <span class="text-[0.6875rem] font-medium shrink-0" style="color: var(--ds-color-success)">
                    实时公屏
                  </span>
                </div>
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)] truncate mt-0.5">
                  全校实时聊天广场
                </div>
              </div>
            </button>
          </div>

          <div v-if="!auth.isLoggedIn" class="p-6 text-center flex flex-col items-center gap-2.5">
            <span class="text-[0.8125rem] text-[var(--ds-color-text-3)]">登录后查看私信</span>
            <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" @click="auth.openAuthModal('login')">登录</button>
          </div>

          <Transition v-else name="ds-fade" mode="out-in">
            <div v-if="loadingList && !conversations.length" key="conv-loading" class="p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
              加载中…
            </div>
            <div v-else-if="listError && !conversations.length" key="conv-error" class="p-6 text-center flex flex-col items-center gap-2.5">
              <span class="text-[0.8125rem] text-[var(--ds-color-danger)]">{{ listError }}</span>
              <button type="button" class="ds-btn ds-btn--sm" @click="loadConversations">重试</button>
            </div>
            <div v-else-if="!conversations.length" key="conv-empty" class="p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
              暂无私聊会话
            </div>
            <TransitionGroup v-else key="conv-list" name="ds-list" tag="div" class="divide-y divide-[var(--ds-color-border)] relative">
              <button
                v-for="c in conversations"
                :key="c.peerId"
                v-memo="[c.peerId, c.lastMessage, c.lastAt, c.unreadCount, activePeerId === c.peerId]"
                type="button"
                class="w-full px-3.5 py-3 border-0 text-left flex items-center gap-2.5 cursor-pointer transition-[background-color,transform] duration-200 ease-out hover:bg-[var(--td-bg-color-container-hover)] active:scale-[0.99]"
                :style="
                  activePeerId === c.peerId
                    ? { background: 'var(--ds-color-brand-soft)' }
                    : undefined
                "
                @click="selectPeer(c.peerId)"
              >
                <AvatarBadge :name="c.peerName" :avatar-url="c.peerAvatarUrl" :role="c.peerRole" :level="c.peerLevel" :name-color="c.peerNameColor" size="sm" />
                <div class="min-w-0 flex-1">
                  <div class="flex items-center justify-between gap-2">
                    <span
                      class="text-[0.8125rem] font-semibold truncate"
                      :style="{ color: resolveAdaptiveNameColor(c.peerNameColor, c.peerRole, c.peerLevel) }"
                    >
                      {{ c.peerName }}
                    </span>
                    <span class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums shrink-0">
                      {{ formatRelativeTime(c.lastAt) }}
                    </span>
                  </div>
                  <div class="flex items-center justify-between gap-2 mt-0.5">
                    <span class="text-[0.75rem] text-[var(--ds-color-text-3)] truncate">{{ c.lastMessage }}</span>
                    <Transition name="ds-pop">
                      <span
                        v-if="c.unreadCount > 0"
                        class="px-1.5 min-w-[18px] h-[18px] rounded-full text-[0.6875rem] font-semibold tabular-nums inline-flex items-center justify-center shrink-0"
                        style="background: var(--ds-color-danger-solid); color: #ffffff"
                      >
                        {{ c.unreadCount }}
                      </span>
                    </Transition>
                  </div>
                </div>
              </button>
            </TransitionGroup>
          </Transition>
        </div>
      </aside>

      <!-- Active Thread / Public Chatroom -->
      <section
        class="flex flex-col min-w-0 min-h-0"
        :class="hasActivePane ? 'flex' : 'hidden md:flex'"
      >
        <ChatRoomPanel v-if="activeRoom" :show-back="true" @back="backToList" />

        <template v-else>
        <div class="px-4 py-3 border-b border-[var(--ds-color-border)] flex items-center gap-2.5 min-h-[49px]">
          <Transition name="ds-pop">
            <button
              v-if="activePeerId"
              type="button"
              class="md:hidden ds-btn ds-btn--ghost ds-btn--sm !px-1.5"
              aria-label="返回会话列表"
              @click="backToList"
            >
              <IconSvg name="back" :size="16" />
            </button>
          </Transition>
          <Transition name="ds-fade" mode="out-in">
            <div v-if="activePeer" :key="activePeer.id" class="flex items-center gap-2.5 min-w-0">
              <AvatarBadge :name="activePeer.name" :avatar-url="activePeer.avatarUrl" :role="activePeer.role" :level="activePeer.level" :name-color="activePeer.nameColor" size="sm" />
              <span
                class="text-[0.875rem] font-semibold truncate"
                :style="{ color: resolveAdaptiveNameColor(activePeer.nameColor, activePeer.role, activePeer.level) }"
              >
                {{ activePeer.name }}
              </span>
            </div>
            <span v-else key="empty-peer" class="text-[0.875rem] text-[var(--ds-color-text-3)]">选择会话</span>
          </Transition>
        </div>

        <div ref="threadEl" class="flex-1 overflow-y-auto p-4 flex flex-col gap-3 min-h-0">
          <button v-if="hasOlder && threadReady" type="button" class="ds-btn ds-btn--ghost ds-btn--sm self-center shrink-0"
            :disabled="loadingOlder" @click="loadOlder">{{ loadingOlder ? '加载中…' : '更早消息' }}</button>
          <Transition name="ds-fade" mode="out-in">
            <div v-if="loadingThread" key="thread-loading" class="py-10 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
              加载中…
            </div>
            <div v-else-if="threadError" key="thread-error" class="py-10 text-center flex flex-col items-center gap-2.5">
              <span class="text-[0.8125rem] text-[var(--ds-color-danger)]">{{ threadError }}</span>
              <button type="button" class="ds-btn ds-btn--sm" @click="loadThread(activePeerId)">重试</button>
            </div>
            <div v-else-if="!activePeerId" key="thread-none" class="py-10 text-center flex flex-col items-center gap-2.5 text-[0.8125rem] text-[var(--ds-color-text-3)]">
              <span>暂无选中会话</span>
              <button type="button" class="ds-btn ds-btn--sm" @click="newModalOpen = true">
                <IconSvg name="plus" :size="14" /> 新私信
              </button>
            </div>
            <div v-else-if="!messages.length" key="thread-empty" class="py-10 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
              暂无消息
            </div>
            <TransitionGroup v-else key="thread-list" name="ds-list" tag="div" class="flex flex-col gap-3 relative">
              <div
                v-for="m in messages"
                :key="m.id"
                v-memo="[m.id, m.content]"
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
                <span class="text-[0.75rem] text-[var(--ds-color-text-3)] mt-1 tabular-nums">
                  {{ formatShanghaiTime(m.createdAt) }}
                </span>
              </div>
            </TransitionGroup>
          </Transition>
        </div>

        <Transition name="ds-fade">
          <form v-if="activePeerId" class="p-3 border-t border-[var(--ds-color-border)] flex items-center gap-2" @submit.prevent="sendThreadMessage">
            <input
              ref="msgInputEl"
              v-model="threadDraft"
              :disabled="!threadReady"
              type="text"
              class="ds-input flex-1"
              aria-label="私信内容"
              placeholder="输入私信内容…"
              maxlength="2000"
            />
            <button type="submit" class="ds-btn ds-btn--primary shrink-0" :disabled="!threadReady || sending || !threadDraft.trim()" aria-label="发送">
              <IconSvg name="send" :size="15" /> <span class="hidden sm:inline">发送</span>
            </button>
          </form>
        </Transition>
        </template>
      </section>
      </div>
    </Transition>
  </div>
</template>
