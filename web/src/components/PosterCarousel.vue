<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import type { PosterSlide } from '@shared/constants';
import { sanitizeUrl } from '@web/utils/text';
import { usePrefsStore } from '@web/stores/prefs';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import IconSvg from './IconSvg.vue';

const props = defineProps<{
  slides: PosterSlide[];
}>();

interface SafeSlide {
  url: string;
  link: string;
  external: boolean;
}

const safeSlides = computed<SafeSlide[]>(() =>
  (props.slides || [])
    .map((s) => {
      const url = sanitizeUrl(s?.url || '', true);
      if (!url) return null;
      const link = sanitizeUrl(s?.link || '', false);
      return {
        url,
        link,
        external: /^https?:\/\//i.test(link),
      };
    })
    .filter((s): s is SafeSlide => s !== null)
);

const activeIndex = ref(0);
const carousel = ref<HTMLElement>();
const prefs = usePrefsStore();
const hovering = ref(false);
const focused = ref(false);
const pausedByUser = ref(false);
const touching = ref(false);
const isPaused = computed(() =>
  pausedByUser.value || prefs.motionReduced || touching.value || hovering.value || focused.value
);
let timerId: number | null = null;
let touchStart: Touch | undefined;

const multi = computed(() => safeSlides.value.length > 1);
const touchControls = useMediaQuery('(pointer: coarse), (max-width: 767px)');
const slidesSignature = computed(() => JSON.stringify(safeSlides.value));

function go(nextIdx: number) {
  const count = safeSlides.value.length;
  if (!count) return;
  activeIndex.value = ((nextIdx % count) + count) % count;
}

function stopTimer() {
  if (timerId !== null) {
    window.clearInterval(timerId);
    timerId = null;
  }
}

function startTimer() {
  stopTimer();
  if (
    safeSlides.value.length > 1 &&
    !isPaused.value &&
    typeof document !== 'undefined' &&
    !document.hidden
  ) {
    timerId = window.setInterval(() => {
      if (!isPaused.value && !document.hidden) go(activeIndex.value + 1);
    }, 5000);
  }
}

function onPrev() {
  go(activeIndex.value - 1);
  if (!isPaused.value) startTimer();
}

function onNext() {
  go(activeIndex.value + 1);
  if (!isPaused.value) startTimer();
}

function onSelectSlide(idx: number) {
  go(idx);
  if (!isPaused.value) startTimer();
}

function onFocusOut(e: FocusEvent) {
  const container = e.currentTarget as HTMLElement | null;
  const nextTarget = e.relatedTarget as Node | null;
  if (container && nextTarget && container.contains(nextTarget)) {
    return;
  }
  focused.value = false;
}

function onTouchStart(e: TouchEvent) {
  touchStart = !touching.value && e.touches.length === 1 ? e.touches[0] : undefined;
  touching.value = true;
}

function onTouchCancel(e: TouchEvent) {
  touchStart = undefined;
  touching.value = e.touches.length > 0;
}

function onTouchEnd(e: TouchEvent) {
  const start = touchStart;
  const end = e.changedTouches[0];
  onTouchCancel(e);
  if (!start || !end || touching.value || end.identifier !== start.identifier) return;
  const dx = end.clientX - start.clientX;
  const dy = end.clientY - start.clientY;
  if (multi.value && Math.abs(dx) > 36 && Math.abs(dx) > Math.abs(dy)) {
    go(dx < 0 ? activeIndex.value + 1 : activeIndex.value - 1);
  }
}

function onVisibilityChange() {
  if (document.hidden) stopTimer();
  else startTimer();
}

watch(isPaused, startTimer);
watch(activeIndex, async () => {
  const root = carousel.value;
  if (!root?.querySelector('.poster-track')?.contains(document.activeElement)) return;
  // Move focus before the old slide becomes hidden. Some slides have no link.
  root.focus({ preventScroll: true });
  await nextTick();
  if (document.activeElement === root) {
    root.querySelector<HTMLAnchorElement>('a[tabindex="0"]')?.focus({ preventScroll: true });
  }
});
watch(slidesSignature, () => {
  activeIndex.value = 0;
  startTimer();
});

onMounted(() => {
  startTimer();
  document.addEventListener('visibilitychange', onVisibilityChange);
});

onUnmounted(() => {
  stopTimer();
  document.removeEventListener('visibilitychange', onVisibilityChange);
});
</script>

<template>
  <div
    v-if="safeSlides.length"
    ref="carousel"
    :tabindex="multi ? 0 : undefined"
    role="region" aria-roledescription="轮播"
    aria-label="精选海报"
    class="home-poster flex flex-col min-w-0 w-full max-w-md mx-auto"
    @mouseenter="hovering = true"
    @mouseleave="hovering = false"
    @focusin="focused = true"
    @focusout="onFocusOut"
    @keydown.left.prevent="onPrev"
    @keydown.right.prevent="onNext"
    @touchstart.passive="onTouchStart"
    @touchend.passive="onTouchEnd"
    @touchcancel.passive="onTouchCancel"
  >
    <div class="poster-viewport" :class="{ 'has-controls': multi }">
      <div
        class="poster-track flex transition-transform duration-300 ease-out"
        :style="{ transform: `translateX(-${activeIndex * 100}%)` }"
      >
        <div
          v-for="(slide, idx) in safeSlides"
          :key="`${slide.url}-${idx}`"
          :aria-hidden="idx !== activeIndex"
          class="flex-[0_0_100%] min-w-0"
        >
          <a
            v-if="slide.link"
            :href="slide.link"
            :tabindex="idx === activeIndex ? 0 : -1"
            :target="slide.external ? '_blank' : undefined"
            :rel="slide.external ? 'noopener noreferrer' : undefined"
            :aria-label="`查看第 ${idx + 1} 张海报详情`"
            class="block no-underline"
          >
            <img
              :src="slide.url"
              alt=""
              width="1600"
              height="640"
              loading="lazy"
              decoding="async"
              fetchpriority="low"
              referrerpolicy="no-referrer"
              class="poster-img block w-full h-auto aspect-[5/2] object-contain select-none"
            />
          </a>
          <img
            v-else
            :src="slide.url"
            alt=""
            width="1600"
            height="640"
            loading="lazy"
            decoding="async"
            fetchpriority="low"
            referrerpolicy="no-referrer"
            class="poster-img block w-full h-auto aspect-[5/2] object-contain select-none"
          />
        </div>
      </div>
    </div>

    <div v-if="multi" class="poster-controls" :class="{ 'poster-controls--touch': touchControls }">
      <div v-if="safeSlides.length <= (touchControls ? 2 : 4)" class="poster-pages">
        <button
          v-for="(_, idx) in safeSlides"
          :key="idx"
          type="button"
          :aria-label="`切换到第 ${idx + 1} 张海报`"
          :aria-current="idx === activeIndex ? 'true' : 'false'"
          @click="onSelectSlide(idx)"
        >
          <span />
        </button>
      </div>
      <select v-else aria-label="切换海报" :value="activeIndex"
        @keydown.left.stop @keydown.right.stop
        @change="onSelectSlide(($event.target as HTMLSelectElement).selectedIndex)">
        <option v-for="(_, idx) in safeSlides" :key="idx" :value="idx">
          {{ idx + 1 }} / {{ safeSlides.length }}
        </option>
      </select>
      <button type="button" class="ml-auto" aria-label="上一张" @click="onPrev">
        <IconSvg name="chevron-left" :size="16" />
      </button>
      <button
        v-if="!prefs.motionReduced"
        type="button"
        :aria-label="pausedByUser ? '继续轮播' : '暂停轮播'"
        :title="pausedByUser ? '继续轮播' : '暂停轮播'"
        @click="pausedByUser = !pausedByUser"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path :d="pausedByUser ? 'M4 2L14 8L4 14Z' : 'M3 2h3v12H3zM10 2h3v12h-3z'" />
        </svg>
      </button>
      <button type="button" aria-label="下一张" @click="onNext">
        <IconSvg name="chevron-right" :size="16" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.poster-viewport {
  overflow: hidden;
  background: var(--ds-color-surface-soft);
  border-radius: var(--ds-radius-md);
}
.poster-viewport.has-controls { border-radius: var(--ds-radius-lg) var(--ds-radius-lg) 0 0; }
.poster-viewport a:focus-visible { outline-offset: -3px; }
.poster-controls {
  --target: var(--ds-control-sm);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  padding-inline: 6px;
  border-radius: 0 0 var(--ds-radius-lg) var(--ds-radius-lg);
  background: var(--ds-color-surface);
  color: var(--ds-color-muted);
}
.poster-controls :is(button, select) {
  min-height: var(--target);
  border-radius: var(--ds-radius-control);
  cursor: pointer;
  font-size: var(--ds-text-xs);
  font-variant-numeric: tabular-nums;
}
.poster-controls button { display: grid; place-items: center; width: var(--target); }
.poster-controls :is(button, select):is(:hover, :focus-visible) {
  color: var(--ds-color-brand-text);
  background: var(--ds-color-surface-soft);
}
.poster-controls :focus-visible { outline-offset: -2px; }
.poster-pages { display: flex; }
.poster-pages span {
  width: 6px;
  height: 6px;
  border-radius: var(--ds-radius-pill);
  background: currentColor;
}
.poster-pages [aria-current="true"] span {
  width: 18px;
  background: var(--ds-color-brand-text);
}
.poster-controls--touch { --target: var(--ds-control-touch); }
@media (prefers-reduced-motion: reduce) {
  .poster-track { transition: none !important; }
}
:root[data-motion='reduce'] .poster-track { transition: none !important; }
</style>
