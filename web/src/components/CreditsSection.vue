<script setup lang="ts">
import { computed } from 'vue';
import type { CreditEntry } from '@shared/constants';
import { sanitizeUrl } from '@web/utils/text';

const props = defineProps<{
  title: string;
  entries: CreditEntry[];
}>();

interface SafeCredit {
  name: string;
  lines: string[];
  avatarUrl: string;
}

const safeEntries = computed<SafeCredit[]>(() =>
  (props.entries || [])
    .map((entry) => ({
      name: String(entry?.name || '').trim(),
      lines: String(entry?.description || '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      avatarUrl: sanitizeUrl(entry?.avatarUrl || '', true),
    }))
    .filter((entry) => entry.name.length > 0)
);
</script>

<template>
  <section v-if="safeEntries.length" class="ds-card p-5 sm:p-6 flex flex-col gap-6">
    <h2 class="text-[1.125rem] font-semibold tracking-[-0.02em] text-[var(--ds-color-text)]">
      {{ title || '鸣谢' }}
    </h2>

    <div class="flex flex-col gap-8">
      <article
        v-for="(credit, idx) in safeEntries"
        :key="`${credit.name}-${idx}`"
        class="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_180px] gap-5 sm:gap-8 items-center"
      >
        <div class="min-w-0 flex flex-col gap-4">
          <div class="flex flex-col items-center gap-2">
            <h3 class="text-[0.9375rem] font-semibold tracking-[0.08em] text-[var(--ds-color-text)]">
              {{ credit.name }}
            </h3>
            <span
              aria-hidden="true"
              class="block w-full max-w-[280px] h-[2px] rounded-full"
              style="background: var(--ds-color-text)"
            />
          </div>

          <div v-if="credit.lines.length" class="flex flex-col gap-2">
            <p
              v-for="(line, lineIdx) in credit.lines"
              :key="lineIdx"
              class="text-[0.875rem] leading-[1.7] text-[var(--ds-color-text-2)] break-words"
            >
              {{ line }}
            </p>
          </div>
        </div>

        <div
          class="w-[180px] max-w-full aspect-square mx-auto sm:mx-0 rounded-[var(--ds-radius-lg)] border border-[var(--ds-color-border)] overflow-hidden flex items-center justify-center"
          style="background: var(--ds-color-surface-soft)"
        >
          <img
            v-if="credit.avatarUrl"
            :src="credit.avatarUrl"
            :alt="credit.name"
            loading="lazy"
            decoding="async"
            class="w-full h-full object-cover block"
          />
          <svg
            v-else
            viewBox="0 0 48 48"
            class="w-3/5 h-3/5 text-[var(--ds-color-muted)]"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="24" cy="18" r="8" />
            <path d="M8 44a16 16 0 0 1 32 0" />
          </svg>
        </div>
      </article>
    </div>
  </section>
</template>
