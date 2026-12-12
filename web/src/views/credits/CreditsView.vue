<script setup lang="ts">
import { computed } from 'vue';
import { useSiteStore } from '@web/stores/site';
import CreditsSection from '@web/components/CreditsSection.vue';

const site = useSiteStore();

const enabled = computed(() => site.config.creditsEnabled === true);
const title = computed(() => site.config.creditsTitle || '鸣谢');
const entries = computed(() => (Array.isArray(site.config.credits) ? site.config.credits : []));
const hasEntries = computed(() => entries.value.some((c) => String(c?.name || '').trim().length > 0));
</script>

<template>
  <div class="max-w-[720px] mx-auto max-md:py-4">
    <CreditsSection v-if="enabled && hasEntries" :title="title" :entries="entries" />
    <div v-else class="ds-card ds-mobile-flat p-10 text-center text-[0.9375rem] text-[var(--ds-color-text-3)]">
      暂无鸣谢
    </div>
  </div>
</template>
