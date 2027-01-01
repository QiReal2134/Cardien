<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { DESKTOP_QUERY, useMediaQuery } from '@web/composables/useMediaQuery';
import { useRoute, useRouter } from 'vue-router';
import { api, ApiError } from '@web/api/client';
import { isPluginEnabled } from '@shared/plugins';
import { mergeMessages, pageCursor, type MessageCursor } from '@web/utils/message-page';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { formatRelativeTime, formatShanghaiFull, formatShanghaiTime } from '@web/utils/format';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import { ChatRoomPanel } from '@web/installed';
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
const conversationFilter = ref('');
const filteredConversations = computed(() => {
  const q = conversationFilter.value.trim().toLowerCase();
  if (!q) return conversations.value;
  return conversations.value.filter(c =>
    [c.peerName, c.peerUsername ? '@' + c.peerUsername : '', c.lastMessage]
      .some(value => value?.toLowerCase().includes(q))
  );
});
const initialPeerQuery = typeof route.query.peer === 'string' ? route.query.peer.trim() : '';
const activePeerId = ref<string>(initialPeerQuery);
const desktop = useMediaQuery(DESKTOP_QUERY);
const chatEnabled = computed(() => isPluginEnabled(site.config, 'chat'));
const activeRoom = computed(() =>
  chatEnabled.value && !activePeerId.value && (route.query.room === '1' || desktop.value)
);
const hasActivePane = computed(() => activeRoom.value || Boolean(activePeerId.value));
const canViewSoftRoom = computed(() => chatEnabled.value && !auth.isLoggedIn && site.config.loginWall === 'soft');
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

const newMessageButton = ref<HTMLButtonElement | null>(null);
const recipientEl = ref<HTMLInputElement | null>(null);
const newPeerAccount = ref('');
const selectedRecipient = ref('');
const peerCandidates = ref<Array<{ id: string; name: string; username?: string | null }>>([]);
const recipientPrompt = computed(() =>
  auth.user?.role === 'super_admin' ? '对方手机号、用户名或昵称' : '对方用户名或昵称'
);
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

// Opening a thread marks its delivered messages read. The concurrent list
// request may still carry the old count, even when its response arrives last.
const readsDuringList = new Map<string, { unread: number; lastAt: number }>();
function updateUnread(peerId: string, unread: number) {
  const target = conversations.value.find(c => c.peerId === peerId);
  if (target) target.unreadCount = unread;
  const newest = messages.value.at(-1);
  if (loadingList.value && newest) {
    readsDuringList.set(peerId, { unread, lastAt: Date.parse(newest.createdAt) });
  }
}

async function loadConversations() {
  if (!auth.isLoggedIn) return;
  const seq = ++convReqSeq;
  readsDuringList.clear();
  loadingList.value = true;
  listError.value = '';
  try {
    const res = await api.listConversations();
    if (isUnmounted || seq !== convReqSeq || !auth.isLoggedIn) return;
    conversations.value = res.items || [];
    for (const item of conversations.value) {
      const read = readsDuringList.get(item.peerId);
      if (read && Date.parse(item.lastAt) <= read.lastAt) item.unreadCount = read.unread;
    }
  } catch (err) {
    if (isUnmounted || seq !== convReqSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载私信列表失败';
    listError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === convReqSeq) {
      readsDuringList.clear();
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
    updateUnread(peerId, res.remainingUnread);
    loadingThread.value = false;
    void site.refreshUnread(true);
    await nextTick();
    if (!isUnmounted && seq === threadReqSeq && threadEl.value) {
      if (desktop.value) msgInputEl.value?.focus({ preventScroll: true });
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
    updateUnread(peerId, res.remainingUnread);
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
  if (!chatEnabled.value) return;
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
  if (newModalOpen.value) {
    conversationFilter.value = '';
    void nextTick(() => recipientEl.value?.focus());
  } else {
    newMessageButton.value?.focus({ preventScroll: true });
  }
}

const threadRows = computed(() => {
  let previousDay = '';
  let previousTime = 0;
  return messages.value.map((message) => {
    const full = formatShanghaiFull(message.createdAt);
    const day = full.slice(0, 10);
    const time = Date.parse(message.createdAt);
    const label = day !== previousDay
      ? full.slice(5)
      : time - previousTime >= 5 * 60_000 ? formatShanghaiTime(time) : '';
    previousDay = day;
    previousTime = time;
    return { message, full, label };
  });
});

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
    if (!isUnmounted && auth.isLoggedIn && auth.currentUid === owner) {
      site.notify(err instanceof ApiError ? err.message : '发送失败', 'error');
    }
  } finally {
    if (!isUnmounted && auth.currentUid === owner) sending.value = false;
  }
}

async function sendNewMessage() {
  const forcedUserId = selectedRecipient.value || undefined;
  if (peerCandidates.value.length && !forcedUserId) return;
  const account = (forcedUserId ?? newPeerAccount.value).trim();
  const text = newMessageDraft.value.trim();
  if (!account || !text || sending.value) return;
  const owner = auth.currentUid;
  sending.value = true;
  try {
    const res = await api.sendDirectMessage(
      forcedUserId
        ? { toUserId: forcedUserId, content: text }
        : { toAccount: account, content: text }
    );
    if (isUnmounted || !auth.isLoggedIn || auth.currentUid !== owner) return;
    // A late reply must not take the reader back from a different conversation.
    const stillComposing = newModalOpen.value;
    peerCandidates.value = [];
    newMessageDraft.value = '';
    newModalOpen.value = false;
    newPeerAccount.value = '';
    if (stillComposing && res.peerId) {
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
    if (isUnmounted || !auth.isLoggedIn || auth.currentUid !== owner) return;
    if (err instanceof ApiError && err.status === 409) {
      const details = err.details as { candidates?: Array<{ id: string; name: string; username?: string | null }> } | undefined;
      if (details?.candidates?.length) {
        peerCandidates.value = details.candidates;
        return;
      }
    }
    site.notify(err instanceof ApiError ? err.message : '发送失败', 'error');
  } finally {
    if (!isUnmounted && auth.currentUid === owner) sending.value = false;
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
          if (isUnmounted || seq !== threadReqSeq || activePeerId.value !== peerId || !auth.isLoggedIn) return;
          if (threadEl.value) threadEl.value.scrollTop = threadEl.value.scrollHeight;
        }
        updateUnread(peerId, res.remainingUnread);
        const target = conversations.value.find((c) => c.peerId === peerId);
        if (target) {
          const newest = messages.value[messages.value.length - 1]!;
          target.lastMessage = newest.content;
          target.lastAt = newest.createdAt;
          if (conversations.value[0] !== target) {
            conversations.value = [target, ...conversations.value.filter(c => c !== target)];
          }
        } else {
          void loadConversations();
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
  () => [chatEnabled.value, route.query.room] as const,
  ([enabled, room]) => {
    if (!enabled && room) {
      const nextQuery = { ...route.query };
      delete nextQuery.room;
      void router.replace({ path: '/messages', query: nextQuery });
    }
  },
  { immediate: true }
);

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
  selectedRecipient.value = '';
  peerCandidates.value = [];
});

watch(
  () => auth.isLoggedIn ? auth.currentUid : null,
  (uid, previous) => {
    const oldPeer = activePeerId.value;
    if (previous) {
      convReqSeq += 1;
      readsDuringList.clear();
      threadReqSeq += 1;
      stopThreadPoll();
      conversations.value = [];
      conversationFilter.value = '';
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
      loadingList.value = false;
      loadingThread.value = false;
      sending.value = false;
    }
    if (uid) {
      const peer = typeof route.query.peer === 'string' ? route.query.peer.trim() : '';
      // A change to activePeerId already starts loadThread through its watcher.
      activePeerId.value = peer;
      if (peer && peer === oldPeer) void loadThread(peer);
      void loadConversations();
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
  <div class="max-w-[var(--ds-workspace-width)] mx-auto">
    <div v-if="showGuestWall" class="message-workspace flex flex-col">
      <h1 class="sr-only">私信</h1>
      <div class="flex flex-1 flex-col items-center justify-center gap-4 pb-16">
        <IconSvg name="mail" :size="36" class="text-[var(--ds-color-muted)]" />
        <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录后查看私信</button>
      </div>
    </div>

    <div v-else class="message-workspace ds-card overflow-hidden grid grid-cols-1 grid-rows-1 md:grid-cols-[minmax(280px,28%)_minmax(0,1fr)]">
      <aside
        class="md:border-r border-[var(--ds-color-border)] flex-col min-h-0 min-w-0"
        :class="hasActivePane ? 'hidden md:flex' : 'flex'"
      >
        <div class="h-14 shrink-0 px-4 border-b border-[var(--ds-color-border)] flex items-center justify-between">
          <h1 class="text-lg font-semibold">私信</h1>
          <button
            type="button"
            class="ds-btn ds-btn--sm"
            :class="newModalOpen ? 'ds-btn--ghost' : 'ds-btn--soft'"
            ref="newMessageButton" :aria-expanded="newModalOpen"
            @click="toggleNewDm"
          >
            <IconSvg v-if="!newModalOpen" name="pen" :size="16" />
            {{ newModalOpen ? '取消' : '新私信' }}
          </button>
        </div>

        <div v-if="conversations.length && !newModalOpen" class="filter-wrap">
          <label class="conversation-filter">
            <IconSvg name="search" :size="16" />
            <input v-model="conversationFilter" type="search" aria-label="筛选会话" placeholder="筛选会话"
              maxlength="100" @keydown.esc.stop="!$event.isComposing && (conversationFilter = '')" />
          </label>
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <Transition name="ds-expand">
            <form
              v-if="newModalOpen && auth.isLoggedIn"
              class="p-4 border-b border-[var(--ds-color-border)] flex flex-col gap-3"
              @submit.prevent="sendNewMessage()"
              @keydown.esc.stop="!$event.isComposing && toggleNewDm()"
            >
              <input ref="recipientEl" v-model="newPeerAccount" :disabled="sending" type="text" class="ds-input" :placeholder="recipientPrompt" :aria-label="recipientPrompt" required />
              <div v-if="peerCandidates.length" class="flex flex-col gap-1">
                <span class="text-sm text-[var(--ds-color-text-3)]">选择收件人</span>
                <button
                  v-for="candidate in peerCandidates"
                  :key="candidate.id"
                  type="button"
                  class="ds-btn min-h-11 min-w-0"
                  :disabled="sending"
                  :aria-pressed="selectedRecipient === candidate.id"
                  :class="selectedRecipient === candidate.id ? 'ds-btn--soft' : 'ds-btn--ghost'"
                  @click="selectedRecipient = candidate.id"
                >
                  <span class="truncate flex-1 text-left">{{ candidate.username ? `${candidate.name} · @${candidate.username}` : candidate.name }}</span>
                  <IconSvg v-if="selectedRecipient === candidate.id" name="check" :size="16" class="shrink-0" />
                </button>
              </div>
              <input v-model="newMessageDraft" :disabled="sending" type="text" class="ds-input" placeholder="输入消息" aria-label="新私信内容" maxlength="2000" required />
              <button type="submit" class="ds-btn ds-btn--primary min-h-11" :disabled="sending || !newPeerAccount.trim() || !newMessageDraft.trim() || (peerCandidates.length > 0 && !selectedRecipient)">发送</button>
            </form>
          </Transition>

          <button
            v-if="chatEnabled"
            type="button"
            class="conversation"
            :aria-current="activeRoom ? 'true' : undefined"
            @click="selectRoom"
          >
            <span class="w-12 h-12 rounded-full inline-flex items-center justify-center shrink-0 bg-[var(--ds-color-brand-soft)] text-[var(--ds-color-brand-text)]">
              <IconSvg name="chat" :size="23" />
            </span>
            <span class="flex-1 truncate text-base font-medium">{{ site.config.chatRoomName }}</span>
            <IconSvg name="chevron-right" :size="17" class="md:hidden text-[var(--ds-color-text-3)]" />
          </button>

          <div v-if="!auth.isLoggedIn" class="p-6 text-center">
            <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录后查看私信</button>
          </div>
          <div v-else-if="loadingList && !conversations.length" class="p-6 text-center text-sm text-[var(--ds-color-text-3)]">
            加载中…
          </div>
          <div v-else-if="listError && !conversations.length" class="p-6 text-center flex flex-col items-center gap-2.5">
            <span class="text-sm text-[var(--ds-color-danger)]">{{ listError }}</span>
            <button type="button" class="ds-btn ds-btn--sm" @click="loadConversations">重试</button>
          </div>
          <div v-else-if="!filteredConversations.length && !newModalOpen && (conversations.length || !desktop || chatEnabled)"
            class="conversation-empty" role="status">
            <IconSvg :name="conversationFilter.trim() ? 'search' : 'mail'" :size="28" />
            {{ conversationFilter.trim() ? '未找到会话' : '暂无私信' }}
          </div>
          <TransitionGroup v-else name="ds-list" tag="div" class="relative">
            <button
              v-for="c in filteredConversations"
              :key="c.peerId"
              type="button"
              class="conversation"
              :aria-current="activePeerId === c.peerId ? 'true' : undefined"
              @click="selectPeer(c.peerId)"
            >
              <AvatarBadge :name="c.peerName" :avatar-url="c.peerAvatarUrl" size="xl" />
              <span class="min-w-0 flex-1">
                <span class="flex items-center justify-between gap-2">
                  <span class="text-base font-medium truncate">{{ c.peerName }}</span>
                  <time :datetime="c.lastAt" class="text-xs text-[var(--ds-color-text-3)] tabular-nums shrink-0">
                    {{ formatRelativeTime(c.lastAt) }}
                  </time>
                </span>
                <span class="flex items-center justify-between gap-2 mt-1">
                  <span class="text-sm text-[var(--ds-color-text-3)] truncate">{{ c.lastMessage }}</span>
                  <span
                    v-if="c.unreadCount > 0"
                    class="px-1.5 min-w-5 h-5 rounded-full bg-[var(--ds-color-danger-solid)] text-white text-xs font-medium tabular-nums inline-flex items-center justify-center shrink-0"
                    :aria-label="`${c.unreadCount} 条未读`"
                  >
                    {{ c.unreadCount > 99 ? '99+' : c.unreadCount }}
                  </span>
                </span>
              </span>
            </button>
          </TransitionGroup>
        </div>
      </aside>

      <section
        class="flex-col min-w-0 min-h-0"
        :class="hasActivePane ? 'flex' : 'hidden md:flex'"
      >
        <ChatRoomPanel v-if="activeRoom" :show-back="!desktop" @back="backToList" />

        <template v-else-if="activePeerId">
          <div class="h-14 shrink-0 px-4 md:px-5 border-b border-[var(--ds-color-border)] flex items-center gap-2.5">
            <button
              v-if="!desktop"
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--icon shrink-0 -ml-3 -mr-2"
              aria-label="返回会话列表"
              @click="backToList"
            >
              <IconSvg name="chevron-left" :size="23" />
            </button>
            <AvatarBadge v-if="activePeer" :name="activePeer.name" :avatar-url="activePeer.avatarUrl" size="md" />
            <h2 class="text-base font-semibold truncate">{{ activePeer?.name || '私信' }}</h2>
          </div>

          <div ref="threadEl" class="flex-1 overflow-y-auto overscroll-contain p-4 md:p-6 flex flex-col gap-3 min-h-0">
            <button v-if="hasOlder && threadReady" type="button" class="ds-btn ds-btn--ghost ds-btn--sm self-center shrink-0"
              :disabled="loadingOlder" @click="loadOlder">{{ loadingOlder ? '加载中…' : '更早消息' }}</button>
            <div v-if="loadingThread" class="py-10 text-center text-sm text-[var(--ds-color-text-3)]">
              加载中…
            </div>
            <div v-else-if="threadError" class="py-10 text-center flex flex-col items-center gap-2.5">
              <span class="text-sm text-[var(--ds-color-danger)]">{{ threadError }}</span>
              <button type="button" class="ds-btn ds-btn--sm" @click="loadThread(activePeerId)">重试</button>
            </div>
            <div v-else-if="!messages.length" class="py-10 text-center text-sm text-[var(--ds-color-text-3)]">
              暂无消息
            </div>
            <TransitionGroup v-else name="ds-list" tag="div" class="flex flex-col gap-3 relative">
              <div v-for="{ message: m, full, label } in threadRows" :key="m.id" v-memo="[m, label, auth.currentUid]" class="flex flex-col">
                <time
                  v-if="label"
                  :datetime="m.createdAt"
                  class="self-center text-xs text-[var(--ds-color-text-3)] my-2 tabular-nums"
                >
                  {{ label }}
                </time>
                <div
                  class="max-w-[80%] md:max-w-[70%] px-3.5 py-2.5 rounded-[var(--ds-radius-md)] text-base break-words whitespace-pre-wrap"
                  :class="m.senderId === auth.currentUid ? 'self-end bg-[var(--ds-color-brand-soft)]' : 'self-start bg-[var(--ds-color-surface-soft)]'"
                  :title="full"
                >{{ m.content }}</div>
              </div>
            </TransitionGroup>
          </div>

          <form class="p-3 md:px-5 border-t border-[var(--ds-color-border)] flex items-center gap-2" @submit.prevent="sendThreadMessage">
            <input
              ref="msgInputEl"
              v-model="threadDraft"
              :disabled="!threadReady"
              type="text"
              class="ds-input flex-1 min-w-0 min-h-11"
              aria-label="私信内容"
              placeholder="输入消息"
              maxlength="2000"
            />
            <button type="submit" class="ds-btn ds-btn--primary min-h-11 shrink-0" :disabled="!threadReady || sending || !threadDraft.trim()" aria-label="发送">
              发送
            </button>
          </form>
        </template>

        <div v-else class="conversation-empty empty-thread flex-1">
          <IconSvg name="mail" :size="36" />
          <span v-if="conversations.length || newModalOpen">{{ newModalOpen ? '新私信' : '选择会话' }}</span>
          <template v-else-if="!loadingList && !listError">
            <span>暂无私信</span>
            <button type="button" class="ds-btn ds-btn--primary" @click="toggleNewDm">
              <IconSvg name="pen" :size="16" /> 写私信
            </button>
          </template>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.message-workspace {
  height: calc(100vh - var(--ds-topbar) - 40px);
  height: calc(100dvh - var(--ds-topbar) - 40px);
  min-height: 360px;
}

@media (width < 48rem) {
  .message-workspace {
    height: calc(100vh - var(--ds-tabbar) - env(safe-area-inset-bottom));
    height: calc(100dvh - var(--ds-tabbar) - env(safe-area-inset-bottom));
    min-height: 0;
    padding: env(safe-area-inset-top) env(safe-area-inset-right) 0 env(safe-area-inset-left);
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }
}

.conversation-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 48px 16px;
  color: var(--ds-color-text-3);
  font-size: var(--ds-text-sm);
}
.conversation-empty > svg { color: var(--ds-color-muted); }
.empty-thread { background: var(--ds-color-surface-soft); }
.filter-wrap { padding: 12px 16px 4px; }
.conversation-filter {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-inline: 12px;
  color: var(--ds-color-muted);
  background: var(--ds-color-surface-soft);
  border: 1px solid var(--ds-color-border);
  border-radius: var(--ds-radius-sm);
}
.conversation-filter:focus-within {
  border-color: var(--ds-color-focus);
  box-shadow: 0 0 0 2px var(--ds-color-focus-ring);
}
.conversation-filter input {
  min-width: 0;
  width: 100%;
  height: 36px;
  outline: none;
  color: var(--ds-color-text);
  font-size: var(--ds-text-sm);
}
.conversation-filter input::placeholder { color: var(--ds-color-muted); }
@media (width < 48rem) {
  .conversation-filter input { font-size: 16px; height: 44px; }
}
.conversation {
  position: relative;
  display: flex;
  align-items: center;
  width: 100%;
  padding: 12px 16px;
  gap: 12px;
  text-align: left;
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ds-ease);
}
.conversation::after {
  content: '';
  position: absolute;
  inset: auto 0 0 76px;
  height: 1px;
  background: var(--ds-color-border);
}
.conversation:hover,
.conversation:active {
  background: var(--ds-color-surface-soft);
}
.conversation[aria-current] {
  background: var(--ds-color-brand-soft);
}
.conversation[aria-current]::before {
  content: '';
  position: absolute;
  inset: 18% auto 18% 0;
  width: 3px;
  background: var(--ds-color-brand);
  border-radius: 2px;
}
.conversation:focus-visible {
  outline-offset: -2px;
}
</style>
