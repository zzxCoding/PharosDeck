<script setup lang="ts">
import { computed } from 'vue';
import { showToast } from '../stores/session';
import { copyToClipboard } from '../utils/clipboard';
import { renderSafeMarkdown } from '../utils/markdown';

const props = defineProps<{
  content: string;
}>();

const renderedHtml = computed(() => renderSafeMarkdown(props.content));

async function handleProseClick(ev: MouseEvent) {
  const target = ev.target as HTMLElement | null;
  const copyBtn = target?.closest<HTMLButtonElement>('[data-md-copy]');
  if (!copyBtn) return;

  const codeEl = copyBtn.closest('.md-code-block')?.querySelector('code');
  const text = codeEl?.textContent ?? '';
  if (!text) return;

  const ok = await copyToClipboard(text);
  if (ok) {
    const prev = copyBtn.textContent;
    copyBtn.textContent = '已复制';
    copyBtn.classList.add('is-copied');
    window.setTimeout(() => {
      copyBtn.textContent = prev || '复制';
      copyBtn.classList.remove('is-copied');
    }, 1400);
  } else {
    showToast('无法写入剪贴板，请手动选中复制');
  }
}
</script>

<template>
  <div
    class="md-prose"
    data-no-i18n
    @click="handleProseClick"
    v-html="renderedHtml"
  />
</template>
