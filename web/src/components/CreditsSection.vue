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
  /** 无头像时的首字占位（取姓名首个字符，兼容中英文） */
  initial: string;
}

const safeEntries = computed<SafeCredit[]>(() =>
  (props.entries || [])
    .map((entry) => {
      const name = String(entry?.name || '').trim();
      return {
        name,
        lines: String(entry?.description || '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
        avatarUrl: sanitizeUrl(entry?.avatarUrl || '', true),
        initial: Array.from(name)[0] || '',
      };
    })
    .filter((entry) => entry.name.length > 0),
);
</script>

<template>
  <section v-if="safeEntries.length" class="flex flex-col gap-4">
    <header class="px-1">
      <h2
        class="text-[1.375rem] leading-[1.2] font-semibold tracking-[-0.02em] text-[var(--ds-color-text)]"
      >
        {{ title || '鸣谢' }}
      </h2>
    </header>

    <ul class="ds-card ds-mobile-flat flex flex-col px-4 md:px-8 divide-y divide-[var(--ds-color-border)]">
      <li
        v-for="(credit, idx) in safeEntries"
        :key="`${credit.name}-${idx}`"
        class="py-5 md:py-6 flex items-start md:items-center gap-4 md:gap-8"
      >
        <!-- 文本块：姓名与说明共用同一条左对齐轴 -->
        <div class="min-w-0 flex-1">
          <h3
            class="text-[1.0625rem] leading-[1.3] font-semibold tracking-[-0.01em] text-[var(--ds-color-text)]"
          >
            {{ credit.name }}
          </h3>

          <div v-if="credit.lines.length" class="mt-2 flex flex-col gap-1">
            <p
              v-for="(line, lineIdx) in credit.lines"
              :key="lineIdx"
              class="text-[0.9375rem] leading-[1.6] text-[var(--ds-color-text-2)] break-words"
            >
              {{ line }}
            </p>
          </div>
        </div>

        <!-- 头像：圆角方形；与卡片同底色，靠白/黑描边区分（亮色白边、暗色黑边） -->
        <div
          class="order-first size-14 md:size-20 shrink-0 rounded-[var(--ds-radius-xl)] overflow-hidden border-2 border-[var(--ds-color-surface)]"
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
          <div
            v-else
            aria-hidden="true"
            class="w-full h-full flex items-center justify-center text-xl md:text-2xl font-semibold leading-none text-[var(--ds-color-text-3)] select-none"
          >
            {{ credit.initial }}
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>
