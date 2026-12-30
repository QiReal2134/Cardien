<script setup lang="ts">
defineProps<{ modelValue?: boolean; disabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
</script>

<template>
  <button type="button" role="switch" class="admin-switch" :disabled="disabled"
    :aria-checked="!!modelValue" @click="emit('update:modelValue', !modelValue)">
    <span aria-hidden="true" />
  </button>
</template>

<style scoped>
.admin-switch {
  display: inline-grid;
  place-items: center;
  width: 44px;
  height: 32px;
  vertical-align: middle;
  border: 0;
  padding: 0;
  background: transparent;
  cursor: pointer;
}
.admin-switch > span {
  width: 34px;
  height: 20px;
  padding: 3px;
  border-radius: 12px;
  background: #687281;
}
.admin-switch > span::before {
  content: '';
  display: block;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: white;
}
.admin-switch[aria-checked=true] > span { background: var(--ds-color-brand); }
.admin-switch[aria-checked=true] > span::before {
  background: var(--ds-color-on-brand);
  transform: translateX(14px);
}
.admin-switch:disabled { opacity: .5; cursor: not-allowed; }
@media (pointer: coarse), (max-width: 767px) {
  .admin-switch { height: 44px; }
}
</style>
