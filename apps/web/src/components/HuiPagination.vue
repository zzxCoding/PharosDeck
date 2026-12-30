<script setup lang="ts">
import { computed } from 'vue';
import { locale } from '../i18n';
import Icon from './Icon.vue';

const props = withDefaults(
  defineProps<{
    page: number;
    pageSize: number;
    total: number;
    pageSizeOptions?: number[];
    compact?: boolean;
  }>(),
  {
    pageSizeOptions: () => [12, 24, 48, 96],
    compact: false,
  },
);

const emit = defineEmits<{
  (e: 'update:page', value: number): void;
  (e: 'update:pageSize', value: number): void;
}>();

const totalPages = computed(() => Math.max(1, Math.ceil(props.total / Math.max(1, props.pageSize))));
const safePage = computed(() => Math.min(Math.max(1, props.page), totalPages.value));

const pageItems = computed<Array<number | 'ellipsis-l' | 'ellipsis-r'>>(() => {
  const tp = totalPages.value;
  const cur = safePage.value;
  if (tp <= 7) {
    return Array.from({ length: tp }, (_, i) => i + 1);
  }
  const items: Array<number | 'ellipsis-l' | 'ellipsis-r'> = [1];
  const start = Math.max(2, cur - 1);
  const end = Math.min(tp - 1, cur + 1);
  if (start > 2) items.push('ellipsis-l');
  for (let p = start; p <= end; p++) items.push(p);
  if (end < tp - 1) items.push('ellipsis-r');
  items.push(tp);
  return items;
});

function goPage(next: number) {
  const clamped = Math.min(Math.max(1, next), totalPages.value);
  if (clamped !== safePage.value) {
    emit('update:page', clamped);
  }
}

function onPageSizeChange(e: Event) {
  const nextSize = Number((e.target as HTMLSelectElement).value);
  if (!Number.isFinite(nextSize) || nextSize <= 0) return;
  emit('update:pageSize', nextSize);
  emit('update:page', 1);
}

const isEn = computed(() => locale.value === 'en-US');
</script>

<template>
  <nav
    v-if="total > 0"
    class="hui-pagination"
    :class="{ 'is-compact': compact }"
    :aria-label="isEn ? 'Pagination' : '分页导航'"
    data-no-i18n
  >
    <div class="hui-page-summary">
      <template v-if="isEn">
        <span><strong>{{ total }}</strong> items</span>
        <span class="hui-page-sep">·</span>
        <span>Page <strong>{{ safePage }}</strong> / {{ totalPages }}</span>
      </template>
      <template v-else>
        <span>共 <strong>{{ total }}</strong> 条</span>
        <span class="hui-page-sep">·</span>
        <span>第 <strong>{{ safePage }}</strong> / {{ totalPages }} 页</span>
      </template>
    </div>

    <div class="hui-page-controls">
      <label v-if="!compact && pageSizeOptions.length > 1" class="hui-page-size">
        <span>{{ isEn ? 'Per page' : '每页' }}</span>
        <select :value="pageSize" :aria-label="isEn ? 'Items per page' : '每页显示条数'" @change="onPageSizeChange">
          <option v-for="opt in pageSizeOptions" :key="opt" :value="opt">
            {{ opt }}
          </option>
        </select>
      </label>

      <div v-if="totalPages > 1" class="hui-page-btns">
        <button
          type="button"
          class="hui-page-btn"
          :disabled="safePage <= 1"
          :aria-label="isEn ? 'Previous page' : '上一页'"
          :title="isEn ? 'Previous page' : '上一页'"
          @click="goPage(safePage - 1)"
        >
          <Icon name="ChevronLeft" :size="14" />
        </button>

        <template v-if="!compact">
          <template v-for="item in pageItems" :key="String(item)">
            <span v-if="typeof item !== 'number'" class="hui-page-ellipsis">…</span>
            <button
              v-else
              type="button"
              class="hui-page-btn"
              :class="{ 'is-active': item === safePage }"
              :aria-current="item === safePage ? 'page' : undefined"
              @click="goPage(item)"
            >
              {{ item }}
            </button>
          </template>
        </template>
        <span v-else class="hui-page-compact-num">{{ safePage }} / {{ totalPages }}</span>

        <button
          type="button"
          class="hui-page-btn"
          :disabled="safePage >= totalPages"
          :aria-label="isEn ? 'Next page' : '下一页'"
          :title="isEn ? 'Next page' : '下一页'"
          @click="goPage(safePage + 1)"
        >
          <Icon name="ChevronRight" :size="14" />
        </button>
      </div>
    </div>
  </nav>
</template>
