import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue';
import { onBeforeRouteLeave, useRoute } from 'vue-router';
import { useAuthStore } from '@web/stores/auth';

// Only keep an anchor, never a snapshot of another reader's posts.
interface ReadingPosition {
  path: string;
  position: number;
  uid: string | null;
  id: string;
  offset: number;
  count: number;
  controls?: Record<string, string>;
  focusLink?: number;
}
let saved: ReadingPosition | null = null;

interface ReadingList {
  count: Readonly<Ref<number>>;
  busy: Readonly<Ref<boolean>>;
  hasMore: Ref<boolean>;
  moreError: Ref<string>;
  loadMore: () => void;
  /** List-specific controls, e.g. the personal space tab, sort and search. */
  controls?: Record<string, Ref<string>>;
}

export function useReadingPosition({ count, busy, hasMore, moreError, loadMore, controls }: ReadingList) {
  const auth = useAuthStore();
  const route = useRoute();
  const listEl = ref<HTMLElement | null>(null);
  let restore = saved?.path === route.fullPath && saved.position === window.history.state?.position &&
    saved.uid === auth.currentUid ? saved : null;
  saved = null;
  if (controls && restore?.controls) {
    for (const [name, control] of Object.entries(controls)) {
      const value = restore.controls[name];
      if (value != null) control.value = value;
    }
  }

  onBeforeRouteLeave((to, from) => {
    if (to.name !== 'post-detail' || !listEl.value) return;
    const rows = Array.from(listEl.value.querySelectorAll<HTMLElement>('[data-article]'));
    const targetParam = String(to.params.id ?? '');
    const row = rows.find(
      el => el.dataset.article === targetParam || (Boolean(el.dataset.articleSlug) && el.dataset.articleSlug === targetParam)
    );
    if (!row?.dataset.article) return;
    const links = Array.from(row.querySelectorAll('a'));
    saved = {
      path: from.fullPath, position: window.history.state?.position, uid: auth.currentUid,
      id: row.dataset.article, offset: row.getBoundingClientRect().top, count: count.value,
      controls: controls && Object.fromEntries(Object.entries(controls).map(([k, ref]) => [k, ref.value])),
      focusLink: links.findIndex(link => link === document.activeElement && link.matches(':focus-visible')),
    };
  });

  let frame = 0;
  const interrupts = ['pointerdown', 'wheel', 'keydown', 'touchstart'] as const;
  function cancel() {
    restore = null;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    for (const event of interrupts) window.removeEventListener(event, cancel);
  }

  function alignRow() {
    const target = restore;
    if (!target || !listEl.value || busy.value) return;
    if (route.fullPath !== target.path || auth.currentUid !== target.uid) return cancel();
    const row = Array.from(listEl.value.querySelectorAll<HTMLElement>('[data-article]'))
      .find(el => el.dataset.article === target.id || (Boolean(el.dataset.articleSlug) && el.dataset.articleSlug === target.id));
    if (!row && hasMore.value && !moreError.value && count.value < target.count) {
      loadMore();
      return;
    }
    if (!row) return cancel();
    restore = null;
    if (target.focusLink != null && target.focusLink >= 0) {
      row.querySelectorAll('a')[target.focusLink]?.focus({ preventScroll: true });
    }
    // content-visibility measures earlier rows as they enter the viewport.
    const deadline = performance.now() + 450;
    const align = () => {
      frame = 0;
      if (!row.isConnected || route.fullPath !== target.path || auth.currentUid !== target.uid) return cancel();
      const delta = row.getBoundingClientRect().top - target.offset;
      if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: 'auto' });
      if (performance.now() < deadline) frame = requestAnimationFrame(align);
      else cancel();
    };
    align();
  }

  if (restore) {
    watch([listEl, busy, count], alignRow, { flush: 'post' });
    watch([() => route.fullPath, () => auth.currentUid], cancel);
    onMounted(() => {
      for (const event of interrupts) window.addEventListener(event, cancel, { passive: true });
    });
    onUnmounted(cancel);
  }
  return listEl;
}
