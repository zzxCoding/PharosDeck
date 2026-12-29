<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ICONS } from './icons';

const props = withDefaults(
  defineProps<{
    name: string;
    size?: number;
  }>(),
  { size: 18 },
);

const imgFailed = ref(false);

const faviconUrl = computed(() => {
  if (!props.name.startsWith('favicon:')) return null;
  const file = props.name.slice('favicon:'.length);
  if (!/^[a-f0-9]{24}\.(png|ico|svg|webp|jpg|jpeg|gif)$/.test(file)) return null;
  return `/api/favicons/${file}`;
});

watch(faviconUrl, () => {
  imgFailed.value = false;
});

const svgHtml = computed(() => ICONS[props.name] ?? ICONS.Globe ?? '');
</script>

<template>
  <i v-if="faviconUrl && !imgFailed" class="ico ico-favicon" :style="{ fontSize: `${size}px` }">
    <img :src="faviconUrl" alt="" loading="lazy" @error="imgFailed = true" />
  </i>
  <i v-else class="ico" :data-glyph="name" :style="{ fontSize: `${size}px` }" v-html="svgHtml" />
</template>
