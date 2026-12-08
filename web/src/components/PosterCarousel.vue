<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type { PosterSlide } from '@shared/constants';
import { sanitizeUrl } from '@web/utils/text';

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
const hovering = ref(false);
const focused = ref(false);
const isPaused = computed(() => hovering.value || focused.value);
let timerId: number | null = null;
let touchStartX = 0;

const multi = computed(() => safeSlides.value.length > 1);
const slidesSignature = computed(() => JSON.stringify(safeSlides.value));

function isReducedMotion(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.documentElement.getAttribute('data-motion') === 'reduce') return true;
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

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
    !document.hidden &&
    !isReducedMotion()
  ) {
    timerId = window.setInterval(() => {
      go(activeIndex.value + 1);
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

function onMouseEnter() {
  hovering.value = true;
  stopTimer();
}

function onMouseLeave() {
  hovering.value = false;
  startTimer();
}

function onFocusIn() {
  focused.value = true;
  stopTimer();
}

function onFocusOut(e: FocusEvent) {
  const container = e.currentTarget as HTMLElement | null;
  const nextTarget = e.relatedTarget as Node | null;
  if (container && nextTarget && container.contains(nextTarget)) {
    return;
  }
  focused.value = false;
  startTimer();
}

function onTouchStart(e: TouchEvent) {
  touchStartX = e.touches[0]?.clientX ?? 0;
  stopTimer();
}

function onTouchEnd(e: TouchEvent) {
  const endX = e.changedTouches[0]?.clientX ?? 0;
  const dx = endX - touchStartX;
  if (multi.value && Math.abs(dx) > 36) {
    go(dx < 0 ? activeIndex.value + 1 : activeIndex.value - 1);
  }
  startTimer();
}

function onVisibilityChange() {
  if (document.hidden) stopTimer();
  else startTimer();
}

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
    tabindex="0"
    aria-roledescription="carousel"
    aria-label="校园精选海报"
    class="home-poster flex flex-col outline-none"
    @mouseenter="onMouseEnter"
    @mouseleave="onMouseLeave"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
    @keydown.left.prevent="onPrev"
    @keydown.right.prevent="onNext"
    @touchstart.passive="onTouchStart"
    @touchend.passive="onTouchEnd"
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
          class="flex-[0_0_100%] min-w-0"
        >
          <a
            v-if="slide.link"
            :href="slide.link"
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
              :loading="idx === 0 ? 'eager' : 'lazy'"
              :decoding="idx === 0 ? 'auto' : 'async'"
              :fetchpriority="idx === 0 ? 'high' : 'low'"
              class="poster-img block w-full h-auto aspect-[16/6] object-cover select-none"
            />
          </a>
          <img
            v-else
            :src="slide.url"
            alt=""
            width="1600"
            height="600"
            :loading="idx === 0 ? 'eager' : 'lazy'"
            :decoding="idx === 0 ? 'auto' : 'async'"
            :fetchpriority="idx === 0 ? 'high' : 'low'"
            class="poster-img block w-full h-auto aspect-[16/6] object-cover select-none"
          />
        </div>
      </div>

      <template v-if="multi">
        <button type="button" class="home-poster-nav ds-glass-clear left-3" aria-label="上一张" @click="onPrev">
          <svg viewBox="0 0 24 24" fill="none" width="16" height="16" aria-hidden="true">
            <path stroke="currentColor" stroke-linecap="square" stroke-width="2" d="M14.5 17.5 9 12l5.5-5.5" />
          </svg>
        </button>

        <button type="button" class="home-poster-nav ds-glass-clear right-3" aria-label="下一张" @click="onNext">
          <svg viewBox="0 0 24 24" fill="none" width="16" height="16" aria-hidden="true">
            <path stroke="currentColor" stroke-linecap="square" stroke-width="2" d="M9.5 17.5 15 12 9.5 6.5" />
          </svg>
        </button>
      </template>
    </div>

    <!-- Dots Indicator Centered BELOW the Poster Image (28x28 hit area, 8x8 visual dot) -->
    <div v-if="multi" class="flex items-center justify-center gap-0.5 pt-2">
      <button
        v-for="(_, idx) in safeSlides"
        :key="idx"
        type="button"
        class="group w-7 h-7 p-0 border-0 bg-transparent rounded-full cursor-pointer inline-flex items-center justify-center active:scale-90 transition-transform"
        :aria-label="`切换到第 ${idx + 1} 张海报`"
        :aria-current="idx === activeIndex ? 'true' : 'false'"
        @click="onSelectDot(idx)"
      >
        <span
          class="h-2 rounded-full transition-[width,background-color,opacity] duration-200 ease-out"
          :class="idx === activeIndex ? 'w-5 opacity-100' : 'w-2 opacity-60 group-hover:opacity-90'"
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
  width: 36px;
  height: 36px;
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
:global(:root[data-motion='reduce']) .poster-track {
  transition: none !important;
}
</style>
