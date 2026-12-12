<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { CHAT_MAX_MESSAGE_LENGTH, DEFAULT_CHAT_ROOM_ID } from '@shared/constants';
import { PERM } from '@shared/permissions';
import { api, ApiError, type ChatMessageItem } from '@web/api/client';
import { mergeMessages, pageCursor, type MessageCursor } from '@web/utils/message-page';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { confirmAction } from '@web/composables/useConfirm';
import { formatShanghaiTime, resolveAdaptiveNameColor } from '@web/utils/format';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import CustomTitleBadges from '@web/components/CustomTitleBadges.vue';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import IconSvg from '@web/components/IconSvg.vue';

const props = withDefaults(defineProps<{
  showBack?: boolean;
}>(), {
  showBack: false,
});

const emit = defineEmits<{
  back: [];
}>();

const ReportModal = defineAsyncComponent(() => import('@web/components/ReportModal.vue'));
const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));

const PUBLIC_ROOM_ID = DEFAULT_CHAT_ROOM_ID;
const MAX_BUFFER_MESSAGES = 300;
const POLL_MIN_MS = 5000;
const POLL_MAX_MS = 20000;

const auth = useAuthStore();
const site = useSiteStore();

const messages = ref<ChatMessageItem[]>([]);
const loading = ref(false);
const loadingOlder = ref(false);
const hasMoreOlder = ref(false);
const browsingHistory = ref(false);
const loadingNewer = ref(false);
const sending = ref(false);

const draftText = ref('');
const replyTarget = ref<ChatMessageItem | null>(null);
const reportMsgId = ref<string | null>(null);
const reportMounted = ref(false);
const profileUserId = ref<string | null>(null);
const profileMounted = ref(false);

function openUserProfile(uid: string | null | undefined) {
  if (!uid) return;
  profileMounted.value = true;
  profileUserId.value = uid;
}
const streamEl = ref<HTMLElement | null>(null);
const chatInputEl = ref<HTMLInputElement | null>(null);
const showJumpBottom = ref(false);

function setReplyTarget(msg: ChatMessageItem) {
  replyTarget.value = msg;
  nextTick(() => chatInputEl.value?.focus());
}

function openReport(msgId: string) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  reportMounted.value = true;
  reportMsgId.value = msgId;
}

function onStreamScroll() {
  showJumpBottom.value = !isNearBottom();
}

const transportMode = ref<'realtime' | 'polling'>('polling');
let pollTimer: number | null = null;
let pollDelayMs = POLL_MIN_MS;
let pollInFlight = false;
let loadSeq = 0;
let transportGen = 0;
let latestCursor: MessageCursor | null = null;
let isUnmounted = false;
type SupabaseClientType = ReturnType<typeof import('@supabase/supabase-js')['createClient']>;
type SupabaseChannelType = ReturnType<SupabaseClientType['channel']>;
let supabaseClient: SupabaseClientType | null = null;
let supabaseChannel: SupabaseChannelType | null = null;

const isReadOnlyGuest = computed(() => !auth.isLoggedIn && site.config.loginWall === 'soft');

function canPollChat(): boolean {
  if (isUnmounted) return false;
  if (isReadOnlyGuest.value) return false;
  return true;
}

const canModerate = computed(() => auth.can(PERM.MODERATE_POST));

function scrollToBottom() {
  nextTick(() => {
    const el = streamEl.value;
    if (el) el.scrollTop = el.scrollHeight;
  });
}

function isNearBottom(): boolean {
  const el = streamEl.value;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 96;
}

function mergeIncomingMessages(incoming: ChatMessageItem[]) {
  if (!incoming.length || browsingHistory.value) return;
  const shouldAutoScroll = isNearBottom();
  const merged = mergeMessages(messages.value, incoming);
  if (merged.length > MAX_BUFFER_MESSAGES) hasMoreOlder.value = true;
  messages.value = merged.slice(-MAX_BUFFER_MESSAGES);
  if (shouldAutoScroll) scrollToBottom();
}

function applyRecalledIds(ids: string[]) {
  if (!ids.length) return;
  const set = new Set(ids);
  for (let i = 0; i < messages.value.length; i += 1) {
    const m = messages.value[i];
    if (m && set.has(m.id) && !m.isDeleted) {
      messages.value[i] = { ...m, isDeleted: true, content: '消息已撤回' };
    }
  }
}

const loadError = ref('');

async function loadInitialMessages() {
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = '';
  messages.value = [];
  latestCursor = null;
  hasMoreOlder.value = false;
  browsingHistory.value = false;
  loadingNewer.value = false;
  loadingOlder.value = false;
  replyTarget.value = null;
  try {
    const res = await api.getChatMessages({ room: PUBLIC_ROOM_ID, limit: 50 });
    if (isUnmounted || seq !== loadSeq) return;
    const list = res.items || res.messages || [];
    const sliced = list.slice(-MAX_BUFFER_MESSAGES);
    messages.value = sliced;
    latestCursor = pageCursor(sliced);
    hasMoreOlder.value = Boolean(res.hasMore && list.length > 0);
    scrollToBottom();
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) loading.value = false;
  }
}

async function loadOlderMessages() {
  if (loadingNewer.value || loadingOlder.value || !hasMoreOlder.value || !messages.value.length) return;
  if (isReadOnlyGuest.value) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const first = messages.value[0];
  if (!first) return;
  loadingOlder.value = true;
  const seq = loadSeq;
  try {
    const res = await api.getChatMessages({
      room: PUBLIC_ROOM_ID,
      before: first.createdAt,
      beforeId: first.id,
      limit: 40,
    });
    if (isUnmounted || seq !== loadSeq) return;
    const list = res.items || res.messages || [];
    const el = streamEl.value;
    const anchor = el?.querySelector<HTMLElement>('[data-chat-row]');
    const oldTop = anchor?.offsetTop ?? 0;
    const merged = mergeMessages(list, messages.value);
    if (merged.length > MAX_BUFFER_MESSAGES) browsingHistory.value = true;
    messages.value = merged.slice(0, MAX_BUFFER_MESSAGES);
    hasMoreOlder.value = Boolean(res.hasMore && list.length);
    await nextTick();
    if (el && anchor && seq === loadSeq) el.scrollTop += anchor.offsetTop - oldTop;
  } catch (err) {
    if (isUnmounted) return;
    if (err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
      auth.openAuthModal('login', '请先登录');
    } else {
      site.notify(err instanceof ApiError ? err.message : '加载失败', 'error');
    }
  } finally {
    if (!isUnmounted && seq === loadSeq) loadingOlder.value = false;
  }
}

async function loadNewerMessages() {
  const last = pageCursor(messages.value);
  if (!last || !browsingHistory.value || loadingOlder.value || loadingNewer.value) return;
  const seq = loadSeq;
  loadingNewer.value = true;
  try {
    const res = await api.getChatMessages({
      room: PUBLIC_ROOM_ID, after: last.createdAt, afterId: last.id, limit: 40,
    });
    if (isUnmounted || seq !== loadSeq) return;
    const list = res.items || res.messages || [];
    const el = streamEl.value;
    const anchor = el?.querySelectorAll<HTMLElement>('[data-chat-row]');
    const tail = anchor?.[anchor.length - 1];
    const oldTop = tail?.offsetTop ?? 0;
    const merged = mergeMessages(messages.value, list);
    if (merged.length > MAX_BUFFER_MESSAGES) hasMoreOlder.value = true;
    messages.value = merged.slice(-MAX_BUFFER_MESSAGES);
    applyRecalledIds(res.deletedIds ?? []);
    browsingHistory.value = Boolean(res.hasMore && list.length);
    if (!browsingHistory.value) latestCursor = pageCursor(list) ?? last;
    await nextTick();
    if (el && tail && seq === loadSeq) el.scrollTop += tail.offsetTop - oldTop;
  } catch {
    if (!isUnmounted && seq === loadSeq) site.notify('加载消息失败', 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) loadingNewer.value = false;
  }
}

async function pollDelta() {
  if (pollInFlight) return;
  if (!canPollChat()) {
    stopPolling();
    return;
  }
  if (typeof document !== 'undefined' && document.hidden) {
    stopPolling();
    return;
  }
  if (browsingHistory.value || loading.value || loadingOlder.value) {
    schedulePoll();
    return;
  }
  const seq = loadSeq;
  const latest = latestCursor;
  const oldest = messages.value[0];
  let hitUnauthorized = false;
  pollInFlight = true;
  try {
    const res = await api.getChatMessages({
      room: PUBLIC_ROOM_ID,
      ...(latest ? { after: latest.createdAt, afterId: latest.id } : {}),
      ...(oldest ? { recallAfter: oldest.createdAt } : {}),
      limit: 50,
    });
    if (isUnmounted || seq !== loadSeq || browsingHistory.value || loadingOlder.value) return;
    const list = res.items || res.messages || [];
    if (list.length > 0) {
      latestCursor = pageCursor(list);
      if (!latest && res.hasMore) hasMoreOlder.value = true;
      mergeIncomingMessages(list);
      pollDelayMs = POLL_MIN_MS;
    } else {
      pollDelayMs = Math.min(POLL_MAX_MS, Math.round(pollDelayMs * 1.45));
    }
    if (res.deletedIds?.length) {
      applyRecalledIds(res.deletedIds);
    }
  } catch (err) {
    if (isUnmounted) return;
    if (err instanceof ApiError && err.status === 401) {
      hitUnauthorized = true;
      stopPolling();
      return;
    }
    pollDelayMs = POLL_MAX_MS;
  } finally {
    pollInFlight = false;
    if (!hitUnauthorized && !isUnmounted) {
      schedulePoll();
    }
  }
}

function stopPolling() {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePoll() {
  stopPolling();
  if (!canPollChat()) return;
  if (transportMode.value !== 'polling') return;
  if (typeof document !== 'undefined' && document.hidden) return;
  pollTimer = window.setTimeout(() => {
    void pollDelta();
  }, pollDelayMs);
}

async function disconnectRealtime() {
  const client = supabaseClient;
  const channel = supabaseChannel;
  supabaseChannel = null;
  supabaseClient = null;
  if (client && channel) {
    try {
      await client.removeChannel(channel);
    } catch {
      // ignore
    }
  } else if (channel) {
    try {
      await channel.unsubscribe();
    } catch {
      // ignore
    }
  }
  if (client) {
    try {
      await client.realtime.disconnect();
    } catch {
      // ignore
    }
  }
}

async function startTransport() {
  const gen = ++transportGen;
  stopPolling();
  await disconnectRealtime();
  if (isUnmounted || gen !== transportGen) return;
  pollDelayMs = POLL_MIN_MS;

  if (!canPollChat()) {
    transportMode.value = 'polling';
    return;
  }

  const supaUrl = import.meta.env.VITE_SUPABASE_URL;
  const supaKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

  if (!supaUrl || !supaKey) {
    transportMode.value = 'polling';
    schedulePoll();
    return;
  }

  try {
    const { createClient } = await import('@supabase/supabase-js');
    if (isUnmounted || gen !== transportGen) return;
    const client = createClient(supaUrl, supaKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const channel = client.channel(`chat:${PUBLIC_ROOM_ID}`, {
      config: { broadcast: { self: false } },
    });

    if (isUnmounted || gen !== transportGen) {
      try {
        await client.removeChannel(channel);
        await client.realtime.disconnect();
      } catch {
        // ignore
      }
      return;
    }

    supabaseClient = client;
    supabaseChannel = channel;

    channel
      .on(
        'broadcast',
        { event: 'new_message' },
        (payload: { payload?: { message?: ChatMessageItem } }) => {
          if (isUnmounted || gen !== transportGen) return;
          const msg = payload?.payload?.message;
          if (msg?.id) {
            mergeIncomingMessages([msg]);
          }
        }
      )
      .on(
        'broadcast',
        { event: 'recall_message' },
        (payload: { payload?: { id?: string } }) => {
          if (isUnmounted || gen !== transportGen) return;
          if (payload?.payload?.id) {
            applyRecalledIds([payload.payload.id]);
          }
        }
      )
      .subscribe((status: string) => {
        if (isUnmounted || gen !== transportGen) return;
        if (status === 'SUBSCRIBED') {
          transportMode.value = 'realtime';
          stopPolling();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          transportMode.value = 'polling';
          schedulePoll();
        }
      });
  } catch {
    if (isUnmounted || gen !== transportGen) return;
    transportMode.value = 'polling';
    schedulePoll();
  }
}

async function sendMessage() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  const text = draftText.value.trim();
  if (!text || sending.value) return;

  sending.value = true;
  try {
    const res = await api.sendChatMessage({
      room: PUBLIC_ROOM_ID,
      content: text,
      replyToId: replyTarget.value?.id || null,
    });
    if (isUnmounted) return;
    draftText.value = '';
    replyTarget.value = null;
    if (res.message) {
      if (browsingHistory.value) await loadInitialMessages();
      else {
        mergeIncomingMessages([res.message]);
        scrollToBottom();
      }
    }
  } catch (err) {
    if (isUnmounted) return;
    site.notify(err instanceof ApiError ? err.message : '发送失败', 'error');
  } finally {
    if (!isUnmounted) sending.value = false;
  }
}

async function recallMessage(msg: ChatMessageItem) {
  const ok = await confirmAction({
    title: '撤回消息',
    message: '确定撤回这条消息吗？',
    confirmText: '撤回',
    danger: true,
  });
  if (!ok || isUnmounted) return;
  try {
    await api.recallChatMessage(msg.id);
    if (isUnmounted) return;
    applyRecalledIds([msg.id]);
  } catch (err) {
    if (isUnmounted) return;
    site.notify(err instanceof ApiError ? err.message : '撤回失败', 'error');
  }
}

function canRecall(msg: ChatMessageItem): boolean {
  if (msg.isDeleted || !auth.isLoggedIn) return false;
  return msg.authorId === auth.currentUid || canModerate.value;
}

function onVisibilityChange() {
  if (isUnmounted) return;
  if (document.hidden) {
    stopPolling();
  } else if (transportMode.value === 'polling' && canPollChat()) {
    pollDelayMs = POLL_MIN_MS;
    void pollDelta();
  }
}

watch(
  () => auth.isLoggedIn,
  (loggedIn) => {
    if (isUnmounted) return;
    if (loggedIn) {
      void (async () => {
        await loadInitialMessages();
        if (isUnmounted) return;
        await startTransport();
      })();
    } else if (!canPollChat()) {
      stopPolling();
    }
  }
);

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange);
  void (async () => {
    await loadInitialMessages();
    if (isUnmounted) return;
    await startTransport();
  })();
});

onUnmounted(() => {
  isUnmounted = true;
  transportGen += 1;
  loadSeq += 1;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  stopPolling();
  void disconnectRealtime();
});
</script>

<template>
  <div class="flex flex-col flex-1 min-h-0">
    <div class="px-4 py-3 border-b border-[var(--ds-color-border)] flex items-center justify-between gap-2 min-h-[49px]">
      <div class="flex items-center gap-2 min-w-0">
        <button
          v-if="props.showBack"
          type="button"
          class="md:hidden ds-btn ds-btn--ghost ds-btn--sm !px-1.5"
          aria-label="返回会话列表"
          @click="emit('back')"
        >
          <IconSvg name="back" :size="16" />
        </button>
        <span
          class="w-7 h-7 rounded-full inline-flex items-center justify-center shrink-0"
          style="background: var(--ds-color-brand-soft); color: var(--ds-color-brand-text)"
          aria-hidden="true"
        >
          <IconSvg name="chat" :size="15" />
        </span>
        <h2 class="text-[0.9375rem] font-semibold tracking-[-0.015em] truncate">{{ site.config.chatRoomName }}</h2>
      </div>
      <span class="inline-flex items-center gap-1.5 text-[0.75rem] text-[var(--ds-color-text-3)] shrink-0">
        <span
          class="w-2 h-2 rounded-full shrink-0 transition-colors duration-300"
          :style="{
            background: isReadOnlyGuest
              ? 'var(--ds-color-muted)'
              : transportMode === 'realtime'
                ? 'var(--ds-color-success)'
                : 'var(--ds-color-brand)',
          }"
          aria-hidden="true"
        />
        <Transition name="ds-fade" mode="out-in">
          <span :key="isReadOnlyGuest ? 'readonly' : transportMode">
            {{ isReadOnlyGuest ? '只读' : transportMode === 'realtime' ? '实时连接' : '同步中' }}
          </span>
        </Transition>
      </span>
    </div>

    <div class="relative flex-1 min-h-0 flex flex-col">
      <div ref="streamEl" class="flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-3" @scroll.passive="onStreamScroll">
        <Transition name="ds-fade">
          <div v-if="hasMoreOlder" class="flex justify-center">
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="loadingOlder || loadingNewer" @click="loadOlderMessages">
              {{ loadingOlder ? '加载中…' : '更早消息' }}
            </button>
          </div>
        </Transition>

        <Transition name="ds-fade" mode="out-in">
          <div v-if="loading" key="chat-loading" class="py-12 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
            加载中…
          </div>

          <div v-else-if="loadError && !messages.length" key="chat-error" class="py-12 text-center flex flex-col items-center gap-2.5">
            <span class="text-[0.8125rem] text-[var(--ds-color-danger)]">{{ loadError }}</span>
            <button type="button" class="ds-btn ds-btn--sm" @click="loadInitialMessages">重试</button>
          </div>

          <div v-else-if="!messages.length" key="chat-empty" class="py-12 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
            暂无消息
          </div>

          <TransitionGroup v-else key="chat-list" name="ds-list" tag="div" class="flex flex-col gap-3 relative">
            <div
              v-for="msg in messages"
              :key="msg.id"
              data-chat-row
              v-memo="[msg.id, msg.isDeleted, msg.content, canRecall(msg)]"
              class="group flex items-start gap-2.5"
            >
              <button
                v-if="msg.authorId"
                type="button"
                class="border-0 bg-transparent p-0 cursor-pointer shrink-0"
                aria-label="查看用户资料"
                @click="openUserProfile(msg.authorId)"
              >
                <AvatarBadge
                  :name="msg.authorName"
                  :avatar-url="msg.authorAvatarUrl"
                  :role="msg.authorRole"
                  :level="msg.authorLevel"
                  :name-color="msg.authorNameColor"
                  size="sm"
                  show-level
                />
              </button>
              <AvatarBadge
                v-else
                :name="msg.authorName"
                :avatar-url="msg.authorAvatarUrl"
                :role="msg.authorRole"
                :level="msg.authorLevel"
                :name-color="msg.authorNameColor"
                size="sm"
                show-level
              />

              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <button
                    v-if="msg.authorId"
                    type="button"
                    class="text-[0.8125rem] font-semibold border-0 bg-transparent p-0 cursor-pointer hover:underline"
                    :style="msg.authorNameColor ? { color: resolveAdaptiveNameColor(msg.authorNameColor, msg.authorRole, msg.authorLevel) } : undefined"
                    @click="openUserProfile(msg.authorId)"
                  >
                    {{ msg.authorName || '同学' }}
                  </button>
                  <span
                    v-else
                    class="text-[0.8125rem] font-semibold"
                    :style="msg.authorNameColor ? { color: resolveAdaptiveNameColor(msg.authorNameColor, msg.authorRole, msg.authorLevel) } : undefined"
                  >
                    {{ msg.authorName || '同学' }}
                  </span>
                  <VerifiedBadges :role="msg.authorRole" :is-verified="msg.authorIsVerified" size="xs" />
                  <CustomTitleBadges :titles="msg.authorCustomTitles" size="sm" />
                  <span class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
                    {{ formatShanghaiTime(msg.createdAt) }}
                  </span>

                  <div v-if="!msg.isDeleted" class="opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 flex items-center gap-1 w-full sm:w-auto justify-end sm:justify-start sm:ml-auto transition-opacity">
                    <button
                      type="button"
                      class="text-[0.75rem] min-h-[28px] px-2 py-1 rounded border-0 bg-transparent text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-brand-text)] cursor-pointer inline-flex items-center gap-1"
                      @click="setReplyTarget(msg)"
                    >
                      <IconSvg name="reply" :size="12" /> 引用
                    </button>
                    <button
                      v-if="canRecall(msg)"
                      type="button"
                      class="text-[0.75rem] min-h-[28px] px-2 py-1 rounded border-0 bg-transparent text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-danger)] cursor-pointer inline-flex items-center"
                      @click="recallMessage(msg)"
                    >
                      撤回
                    </button>
                    <button
                      v-else
                      type="button"
                      class="text-[0.75rem] min-h-[28px] px-2 py-1 rounded border-0 bg-transparent text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-danger)] cursor-pointer inline-flex items-center"
                      @click="openReport(msg.id)"
                    >
                      举报
                    </button>
                  </div>
                </div>

                <div
                  v-if="msg.replyPreview && !msg.isDeleted"
                  class="mt-1 mb-1 px-2.5 py-1 rounded-[var(--ds-radius-sm)] border-l-2 text-[0.75rem] text-[var(--ds-color-text-3)] truncate"
                  style="background: var(--ds-color-surface-soft); border-left-color: var(--ds-color-brand)"
                >
                  {{ msg.replyPreview.authorName || '同学' }}：{{ msg.replyPreview.content }}
                </div>

                <p
                  class="text-[0.875rem] leading-relaxed break-words whitespace-pre-wrap mt-0.5"
                  :class="msg.isDeleted ? 'italic text-[var(--ds-color-text-3)] text-[0.8125rem]' : 'text-[var(--ds-color-text-2)]'"
                >
                  {{ msg.isDeleted ? '消息已撤回' : msg.content }}
                </p>
              </div>
            </div>
          </TransitionGroup>
        </Transition>
        <div v-if="browsingHistory" class="flex justify-center gap-2 shrink-0">
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="loadingOlder || loadingNewer" @click="loadNewerMessages">较新消息</button>
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="loadInitialMessages">回到最新</button>
        </div>
      </div>

      <Transition name="ds-pop">
        <button
          v-if="showJumpBottom"
          type="button"
          class="ds-glass absolute right-4 bottom-3 z-10 h-8 px-3 rounded-full text-[0.75rem] font-medium cursor-pointer inline-flex items-center gap-1 transition-all hover:-translate-y-0.5 active:scale-95"
          style="color: var(--ds-color-text-2)"
          @click="scrollToBottom(); showJumpBottom = false"
        >
          ↓ 回到底部
        </button>
      </Transition>
    </div>

    <div class="p-3 border-t border-[var(--ds-color-border)] flex flex-col gap-2" style="background: var(--ds-color-surface-soft)">
      <Transition name="ds-expand">
        <div
          v-if="replyTarget"
          class="pl-3 pr-1.5 py-1.5 rounded-[var(--ds-radius-sm)] flex items-center justify-between gap-2 text-[0.75rem]"
          style="background: var(--ds-color-surface); border: 1px solid var(--ds-color-border)"
        >
          <span class="truncate text-[var(--ds-color-text-3)]">
            <strong class="text-[var(--ds-color-text)]">{{ replyTarget.authorName }}</strong>：{{ replyTarget.content }}
          </span>
          <button
            type="button"
            class="w-8 h-8 rounded-full inline-flex items-center justify-center border-0 bg-transparent cursor-pointer text-[var(--ds-color-text-3)] hover:bg-[var(--ds-color-surface-soft)] hover:text-[var(--ds-color-text)] transition-colors"
            aria-label="取消引用"
            @click="replyTarget = null"
          >
            <IconSvg name="x" :size="13" />
          </button>
        </div>
      </Transition>

      <form class="flex items-center gap-2" @submit.prevent="sendMessage">
        <input
          ref="chatInputEl"
          v-model="draftText"
          type="text"
          :maxlength="CHAT_MAX_MESSAGE_LENGTH"
          class="ds-input flex-1"
          aria-label="聊天消息"
          :placeholder="auth.isLoggedIn ? '说点什么…' : '登录后发言'"
          @keydown.esc="replyTarget = null"
        />
        <Transition name="ds-fade">
          <span
            v-if="draftText.length > CHAT_MAX_MESSAGE_LENGTH * 0.8"
            class="text-[0.75rem] tabular-nums shrink-0"
            :style="{ color: draftText.length >= CHAT_MAX_MESSAGE_LENGTH ? 'var(--ds-color-danger)' : 'var(--ds-color-text-3)' }"
          >
            {{ draftText.length }}/{{ CHAT_MAX_MESSAGE_LENGTH }}
          </span>
        </Transition>
        <button
          type="submit"
          class="ds-btn ds-btn--primary shrink-0"
          :disabled="sending || !draftText.trim()"
          aria-label="发送"
        >
          <IconSvg name="send" :size="15" />
          <span class="hidden sm:inline">发送</span>
        </button>
      </form>
    </div>

    <ReportModal
      v-if="reportMounted"
      :open="Boolean(reportMsgId)"
      target-type="chat_message"
      :target-id="reportMsgId || ''"
      @close="reportMsgId = null"
    />
    <UserProfileModal
      v-if="profileMounted"
      :open="Boolean(profileUserId)"
      :user-id="profileUserId"
      @close="profileUserId = null"
    />
  </div>
</template>
