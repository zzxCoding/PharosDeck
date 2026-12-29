<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

export interface SlidingTabItem {
  value: string;
  label: string;
  count?: number;
  disabled?: boolean;
}

const props = defineProps<{
  modelValue: string;
  items: SlidingTabItem[];
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const rootRef = ref<HTMLElement | null>(null);
const ready = ref(false);
const indicatorStyle = ref<{ transform: string; width: string; opacity: string }>({
  transform: 'translateX(0px)',
  width: '0px',
  opacity: '0',
});

let resizeObserver: ResizeObserver | null = null;
let frame = 0;

function moveFocus(event: KeyboardEvent) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(rootRef.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  event.stopPropagation();
  event.preventDefault();
  const step = event.key === 'ArrowLeft' ? -1 : 1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
    : (index + step + buttons.length) % buttons.length;
  buttons[next]?.focus({ preventScroll: true });
  buttons[next]?.click();
}

function syncIndicator() {
  const root = rootRef.value;
  if (!root) return;
  const activeBtn = root.querySelector<HTMLButtonElement>(
    `button[data-tab-value="${CSS.escape(props.modelValue)}"]`,
  );
  if (!activeBtn) {
    indicatorStyle.value = { transform: 'translateX(0px)', width: '0px', opacity: '0' };
    return;
  }
  // 使用小数像素，避免缩放和字体加载时指示条在相邻像素间跳动。
  const rect = activeBtn.getBoundingClientRect();
  const x = rect.left - root.getBoundingClientRect().left + root.scrollLeft - root.clientLeft;
  indicatorStyle.value = {
    transform: `translate3d(${x}px, 0, 0)`,
    width: `${rect.width}px`,
    opacity: '1',
  };
}

watch(
  () => [props.modelValue, props.items.map((i) => `${i.value}:${i.label}:${i.count ?? ''}`).join('|')],
  async () => {
    await nextTick();
    syncIndicator();
  },
);

onMounted(async () => {
  await nextTick();
  syncIndicator();
  frame = requestAnimationFrame(() => {
    ready.value = true;
  });
  if (rootRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => syncIndicator());
    resizeObserver.observe(rootRef.value);
  }
});

onBeforeUnmount(() => {
  cancelAnimationFrame(frame);
  resizeObserver?.disconnect();
});
</script>

<template>
  <div ref="rootRef" class="sliding-tabs" :class="{ 'is-ready': ready }" role="tablist" @keydown="moveFocus">
    <span class="sliding-tabs-indicator" :style="indicatorStyle" aria-hidden="true" />
    <button
      v-for="item in items"
      :key="item.value"
      type="button"
      role="tab"
      class="sliding-tab"
      :class="{ 'is-active': item.value === modelValue }"
      :aria-selected="item.value === modelValue"
      :tabindex="item.value === modelValue || !items.some(i => i.value === modelValue) ? 0 : -1"
      :disabled="item.disabled"
      :data-tab-value="item.value"
      @click="emit('update:modelValue', item.value)"
    >
      <span>{{ item.label }}</span>
      <span v-if="item.count !== undefined" class="sliding-tab-count">{{ item.count }}</span>
    </button>
  </div>
</template>
