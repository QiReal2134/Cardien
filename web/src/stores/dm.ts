import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api } from '@web/api/client';
import { useAuthStore } from './auth';
import { useSiteStore } from './site';
import { usePrefsStore } from './prefs';
import { getNotificationPermission, showSystemNotification } from '@web/utils/system-notification';

export interface DmPopupItem {
  /** 通知 ID（用于去重与标记已读） */
  id: string;
  peerId: string;
  peerName: string;
  content: string;
  link: string;
  createdAt: string;
}

const POLL_MIN_MS = 10_000;
const POLL_MAX_MS = 30_000;
const POLL_HIDDEN_MS = 30_000;
const FIRST_TICK_MS = 1_200;
const POPUP_TTL_MS = 12_000;
const MAX_POPUPS = 3;
const MAX_SEEN = 300;

function parsePeerId(link: string | null): string {
  if (!link) return '';
  const match = /[?&]peer=([^&]+)/.exec(link);
  const raw = match?.[1];
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parsePeerName(title: string): string {
  const text = String(title || '').trim();
  const idx = text.indexOf(' 发来');
  const name = idx > 0 ? text.slice(0, idx) : text;
  return name || '用户';
}

export const useDmStore = defineStore('dm', () => {
  const popups = ref<DmPopupItem[]>([]);
  const running = ref(false);

  let timer: number | null = null;
  let delayMs = POLL_MIN_MS;
  let baselineDone = false;
  let inFlightGen: number | null = null;
  let runGen = 0;
  let suppress: ((peerId: string) => boolean) | null = null;
  const seen = new Set<string>();
  const dismissTimers = new Map<string, number>();

  function rememberSeen(id: string): void {
    seen.add(id);
    if (seen.size > MAX_SEEN) {
      const oldest = seen.values().next().value;
      if (oldest) seen.delete(oldest);
    }
  }

  function clearDismissTimer(id: string): void {
    const t = dismissTimers.get(id);
    if (t !== undefined) {
      window.clearTimeout(t);
      dismissTimers.delete(id);
    }
  }

  function scheduleDismiss(id: string): void {
    clearDismissTimer(id);
    dismissTimers.set(
      id,
      window.setTimeout(() => dismiss(id), POPUP_TTL_MS)
    );
  }

  function dismiss(id: string): void {
    clearDismissTimer(id);
    popups.value = popups.value.filter((p) => p.id !== id);
  }

  function dismissAll(): void {
    for (const id of [...dismissTimers.keys()]) clearDismissTimer(id);
    popups.value = [];
  }

  /** 鼠标悬停 / 聚焦时暂停自动关闭 */
  function hold(id: string): void {
    clearDismissTimer(id);
  }

  function release(id: string): void {
    if (popups.value.some((p) => p.id === id)) scheduleDismiss(id);
  }

  function pushPopup(item: DmPopupItem): void {
    if (popups.value.some((p) => p.id === item.id)) return;
    const next = [...popups.value, item];
    while (next.length > MAX_POPUPS) {
      const dropped = next.shift();
      if (dropped) clearDismissTimer(dropped.id);
    }
    popups.value = next;
    scheduleDismiss(item.id);
  }

  function canPollInBackground(): boolean {
    const prefs = usePrefsStore();
    return prefs.systemNotificationEnabled && getNotificationPermission() === 'granted';
  }

  async function syncDmNotifications(gen: number): Promise<void> {
    const auth = useAuthStore();
    const prefs = usePrefsStore();
    const res = await api.listNotifications();
    if (gen !== runGen || !running.value || !auth.isLoggedIn) return;
    const items = (res.items || []).filter((n) => n.type === 'dm' && !n.isRead);
    const fresh: DmPopupItem[] = [];
    const isHidden = typeof document !== 'undefined' && document.hidden;

    for (const n of items) {
      if (seen.has(n.id)) continue;
      rememberSeen(n.id);
      /* 首轮只建基线：页面打开前就存在的未读私信不补弹，避免刷屏 */
      if (!baselineDone) continue;
      const peerId = parsePeerId(n.link);
      if (!isHidden && peerId && suppress?.(peerId)) continue;
      fresh.push({
        id: n.id,
        peerId,
        peerName: parsePeerName(n.title),
        content: n.body || '',
        link: n.link || '/messages',
        createdAt: n.createdAt,
      });
    }
    baselineDone = true;

    fresh.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const item of fresh) {
      if (!isHidden) {
        pushPopup(item);
      }
      if (prefs.systemNotificationEnabled) {
        void showSystemNotification({
          id: item.id,
          title: `${item.peerName} 发来私信`,
          body: item.content || '发来一条新消息',
          url: item.link || '/messages',
          tag: `cardien-dm-${item.id}`,
        });
      }
    }
  }

  async function tick(): Promise<void> {
    if (!running.value) return;
    const gen = runGen;
    if (inFlightGen === gen) return;
    const auth = useAuthStore();
    if (!auth.isLoggedIn) return;
    const isHidden = typeof document !== 'undefined' && document.hidden;
    if (isHidden && !canPollInBackground()) return;

    const site = useSiteStore();
    if (site.loading) {
      schedule(POLL_MIN_MS);
      return;
    }
    inFlightGen = gen;
    try {
      const prevMessages = site.unreadMessages;
      const prevNotifications = site.unreadNotifications;
      if (!await site.pullUnread(() => gen === runGen && running.value)) return;
      const nextMessages = site.unreadMessages;
      const nextNotifications = site.unreadNotifications;
      const changed = nextMessages !== prevMessages || nextNotifications !== prevNotifications;

      if (!baselineDone) {
        if (nextNotifications > 0) {
          await syncDmNotifications(gen);
          if (gen !== runGen || !running.value || !auth.isLoggedIn) return;
        } else {
          baselineDone = true;
        }
      } else if (nextNotifications > prevNotifications || nextMessages > prevMessages) {
        await syncDmNotifications(gen);
        if (gen !== runGen || !running.value || !auth.isLoggedIn) return;
      }

      delayMs = changed ? POLL_MIN_MS : Math.min(POLL_MAX_MS, Math.round(delayMs * 1.4));
    } catch {
      if (gen === runGen) {
        delayMs = POLL_MAX_MS;
      }
    } finally {
      if (inFlightGen === gen) {
        inFlightGen = null;
      }
      if (gen === runGen && running.value && auth.isLoggedIn) {
        schedule();
      }
    }
  }

  function stopTimer(): void {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function schedule(overrideMs?: number): void {
    stopTimer();
    if (!running.value) return;
    const isHidden = typeof document !== 'undefined' && document.hidden;
    if (isHidden && !canPollInBackground()) return;
    const nextDelay = overrideMs ?? (isHidden ? Math.max(POLL_HIDDEN_MS, delayMs) : delayMs);
    timer = window.setTimeout(() => {
      void tick();
    }, nextDelay);
  }

  function start(): void {
    const auth = useAuthStore();
    if (running.value || !auth.isLoggedIn) return;
    const site = useSiteStore();
    runGen += 1;
    running.value = true;
    delayMs = POLL_MIN_MS;
    baselineDone = false;
    seen.clear();
    schedule(site.bootstrapped ? POLL_MIN_MS : FIRST_TICK_MS);
  }

  function stop(): void {
    runGen += 1;
    inFlightGen = null;
    running.value = false;
    stopTimer();
    baselineDone = false;
    seen.clear();
    dismissAll();
  }

  /** 由布局层注入：正在浏览该会话时不再弹窗 */
  function setSuppress(fn: ((peerId: string) => boolean) | null): void {
    suppress = fn;
  }

  function onVisibilityChange(): void {
    if (!running.value) return;
    if (document.hidden) {
      if (canPollInBackground()) {
        schedule(POLL_HIDDEN_MS);
      } else {
        stopTimer();
      }
    } else {
      delayMs = POLL_MIN_MS;
      schedule(600);
    }
  }

  async function markRead(id: string): Promise<boolean> {
    const auth = useAuthStore();
    if (!auth.isLoggedIn) return false;
    const owner = auth.currentUid;
    const site = useSiteStore();
    const prev = site.unreadNotifications;
    const next = Math.max(0, prev - 1);
    site.syncUnreadCounts(site.unreadMessages, next);
    try {
      await api.markNotificationsRead(id);
      return true;
    } catch {
      if (auth.isLoggedIn && auth.currentUid === owner) {
        if (site.unreadNotifications === next) site.syncUnreadCounts(site.unreadMessages, prev);
        else void site.refreshUnread(true);
      }
      return false;
    }
  }

  return {
    popups,
    running,
    start,
    stop,
    tick,
    dismiss,
    dismissAll,
    hold,
    release,
    setSuppress,
    markRead,
    onVisibilityChange,
  };
});
