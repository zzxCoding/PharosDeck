<script setup lang="ts">
import type { FetchFaviconResponse } from '@service-router/contracts';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/client';
import Icon from './Icon.vue';

const PRESET_ICONS = [
  'Globe',
  'ShoppingBag',
  'Server',
  'Database',
  'Terminal',
  'BookOpen',
  'ChartNoAxesCombined',
  'Cloud',
  'Layers3',
  'Workflow',
  'SiGitlab',
  'SiGrafana',
  'SiJenkins',
  'SiKubernetes',
];

const props = defineProps<{
  modelValue: string;
  targetUrl: string;
  teamId: string;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const fetching = ref(false);
const fetchFeedback = ref<{ tone: 'ok' | 'warn'; text: string } | null>(null);

const isFavicon = computed(() => props.modelValue.startsWith('favicon:'));

async function fetchFavicon() {
  const url = props.targetUrl.trim();
  if (!url || !props.teamId) {
    fetchFeedback.value = { tone: 'warn', text: '请先填写入口地址后再获取网站图标' };
    return;
  }
  fetching.value = true;
  fetchFeedback.value = null;
  try {
    const res = await apiRequest<FetchFaviconResponse>(
      `/api/teams/${props.teamId}/favicons/fetch`,
      {
        method: 'POST',
        body: { url },
      },
    );
    if (res.ok && res.icon) {
      emit('update:modelValue', res.icon);
      fetchFeedback.value = {
        tone: 'ok',
        text: '已抓取站点 Favicon 并缓存到本地离线存储',
      };
    } else {
      fetchFeedback.value = {
        tone: 'warn',
        text: res.reason || '未能获取到有效站点图标，已保留当前图标',
      };
    }
  } catch (err) {
    fetchFeedback.value = {
      tone: 'warn',
      text: err instanceof Error ? err.message : '获取站点图标失败',
    };
  } finally {
    fetching.value = false;
  }
}
</script>

<template>
  <div class="icon-picker-box">
    <div class="row" style="gap: 10px; flex-wrap: wrap">
      <span class="icon-picker-preview">
        <Icon :name="modelValue || 'Globe'" :size="22" />
      </span>
      <div style="flex: 1; min-width: 140px">
        <b style="display: block; font-size: 13px; color: var(--hui-text)">
          {{ isFavicon ? '已缓存目标网站图标' : `内置图标 · ${modelValue || 'Globe'}` }}
        </b>
        <small style="display: block">
          按白名单策略抓取目标站点 favicon 并转存本地，抓取失败自动保留内置图标
        </small>
      </div>
      <button
        type="button"
        class="btn sm"
        :disabled="fetching || !targetUrl.trim()"
        @click="fetchFavicon"
      >
        <Icon name="RefreshCw" :size="13" />
        {{ fetching ? '抓取中…' : '获取网站图标' }}
      </button>
    </div>

    <p
      v-if="fetchFeedback"
      :style="{
        marginTop: '8px',
        fontSize: '12px',
        color: fetchFeedback.tone === 'ok' ? 'var(--hui-success)' : 'var(--hui-warn)',
      }"
    >
      {{ fetchFeedback.text }}
    </p>

    <div class="icon-picker-grid" role="group" aria-label="快捷内置图标">
      <button
        v-for="ic in PRESET_ICONS"
        :key="ic"
        type="button"
        class="icon-choice"
        :class="{ 'is-selected': modelValue === ic }"
        :title="`选择内置图标 ${ic}`"
        :aria-label="`选择内置图标 ${ic}`"
        @click="
          fetchFeedback = null;
          emit('update:modelValue', ic);
        "
      >
        <Icon :name="ic" :size="16" />
      </button>
    </div>
  </div>
</template>
