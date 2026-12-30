<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type { PosterSlide } from '@shared/constants';
import { sanitizeUrl } from '@web/utils/text';
import { usePrefsStore } from '@web/stores/prefs';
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

function onSelectDot(idx: number) {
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
    <!-- Poster Viewport -->
    <div class="relative rounded-[var(--ds-radius-md)] overflow-hidden bg-[var(--ds-color-surface-soft)]">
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
              height="600"
              loading="lazy"
              decoding="async"
              fetchpriority="low"
              referrerpolicy="no-referrer"
              class="poster-img block w-full h-auto aspect-[16/6] object-cover select-none"
            />
          </a>
          <img
            v-else
            :src="slide.url"
            alt=""
            width="1600"
            height="600"
            loading="lazy"
            decoding="async"
            fetchpriority="low"
            referrerpolicy="no-referrer"
            class="poster-img block w-full h-auto aspect-[16/6] object-cover select-none"
          />
        </div>
      </div>

      <template v-if="multi">
        <button type="button" class="home-poster-nav ds-glass-clear left-3" aria-label="上一张" @click="onPrev">
          <IconSvg name="chevron-left" :size="16" />
        </button>

        <button type="button" class="home-poster-nav ds-glass-clear right-3" aria-label="下一张" @click="onNext">
          <IconSvg name="chevron-right" :size="16" />
        </button>
      </template>
    </div>

    <div v-if="multi" class="flex flex-wrap items-center justify-center">
      <button
        v-if="!prefs.motionReduced"
        type="button"
        class="w-11 h-11 inline-flex items-center justify-center cursor-pointer rounded-full text-[var(--ds-color-text-2)]"
        :aria-label="pausedByUser ? '继续轮播' : '暂停轮播'"
        :title="pausedByUser ? '继续轮播' : '暂停轮播'"
        @click="pausedByUser = !pausedByUser"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path :d="pausedByUser ? 'M4 2L14 8L4 14Z' : 'M3 2h3v12H3zM10 2h3v12h-3z'" />
        </svg>
      </button>
      <button
        v-for="(_, idx) in safeSlides"
        :key="idx"
        type="button"
        class="group w-11 h-11 p-0 border-0 bg-transparent rounded-full cursor-pointer inline-flex items-center justify-center active:scale-90 transition-transform"
        :aria-label="`切换到第 ${idx + 1} 张海报`"
        :aria-current="idx === activeIndex ? 'true' : 'false'"
        @click="onSelectDot(idx)"
      >
        <span
          class="w-1.5 h-1.5 rounded-full transition-colors"
          :class="idx === activeIndex ? 'opacity-100' : 'opacity-75 group-hover:opacity-100'"
          :style="{
            background: idx === activeIndex ? 'var(--ds-color-brand)' : 'var(--td-gray-color-5)',
          }"
        />
      </button>
    </div>
  </div>
</template>

<style scoped>
.home-poster-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 44px;
  height: 44px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0.9;
  transition: opacity var(--dur-fast) var(--ds-ease), background-color var(--dur-fast) var(--ds-ease), transform var(--dur-fast) var(--ease-out);
}
.home-poster-nav:active {
  transform: translateY(-50%) scale(0.93);
}
@media (hover: hover) {
  .home-poster-nav:hover {
    opacity: 1;
    background: rgba(0, 0, 0, 0.56);
    transform: translateY(-50%) scale(1.06);
  }
  .home-poster-nav:hover:active {
    transform: translateY(-50%) scale(0.93);
  }
}
@media (prefers-reduced-transparency: reduce) {
  .home-poster-nav {
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
    background: rgba(0, 0, 0, 0.72);
  }
}
@media (prefers-reduced-motion: reduce) {
  .poster-track {
    transition: none !important;
  }
}
:root[data-motion='reduce'] .poster-track {
  transition: none !important;
}
</style>
