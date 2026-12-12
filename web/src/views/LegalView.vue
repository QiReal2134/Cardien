<script setup lang="ts">
import LegalReader from '@web/components/LegalReader.vue';

defineProps<{ doc: 'privacy' | 'guidelines' }>();
</script>

<template>
  <LegalReader :doc="doc" />
</template>
