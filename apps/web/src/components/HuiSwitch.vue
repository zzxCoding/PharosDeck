<script setup lang="ts">
defineProps<{
  modelValue: boolean;
  label?: string;
  ariaLabel?: string;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();
</script>

<template>
  <button
    type="button"
    role="switch"
    class="hui-switch-btn"
    :class="{ 'is-on': modelValue }"
    :aria-checked="modelValue"
    :aria-label="ariaLabel || label"
    :disabled="disabled"
    @click="emit('update:modelValue', !modelValue)"
  >
    <span v-if="label">{{ label }}</span>
    <span class="hui-switch-track" aria-hidden="true" />
  </button>
</template>
