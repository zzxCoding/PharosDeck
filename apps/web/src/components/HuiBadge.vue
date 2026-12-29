<script setup lang="ts">
import Icon from './Icon.vue';

withDefaults(
  defineProps<{
    tone?: 'neutral' | 'info' | 'success' | 'error' | 'warn' | 'accent' | 'muted';
    size?: 'md' | 'sm';
    lamp?: boolean;
    pulse?: boolean;
    icon?: string;
  }>(),
  {
    tone: 'neutral',
    size: 'md',
    lamp: false,
    pulse: false,
    icon: '',
  },
);
</script>

<template>
  <span class="hui-badge" :data-tone="tone" :data-size="size">
    <span v-if="lamp" class="hui-lamp" :class="{ 'is-pulse': pulse }"><i /></span>
    <Icon v-else-if="icon" :name="icon" :size="size === 'sm' ? 12 : 13" />
    <slot />
  </span>
</template>
