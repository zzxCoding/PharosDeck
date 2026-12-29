<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from './Icon.vue';

export interface SelectOption {
  value: string;
  label: string;
  meta?: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: SelectOption[];
    prefix?: string;
    placeholder?: string;
    topbar?: boolean;
    alignLeft?: boolean;
    highlightFiltered?: boolean;
  }>(),
  {
    prefix: '',
    placeholder: '请选择',
    topbar: false,
    alignLeft: false,
    highlightFiltered: false,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();

const open = ref(false);
const rootRef = ref<HTMLElement | null>(null);

const selected = computed(() => props.options.find((o) => o.value === props.modelValue));
const isFiltered = computed(
  () => props.highlightFiltered && Boolean(props.modelValue) && props.modelValue !== 'all',
);

function select(val: string) {
  emit('update:modelValue', val);
  open.value = false;
}

function handleDocClick(e: MouseEvent) {
  if (!open.value || !rootRef.value) return;
  if (!rootRef.value.contains(e.target as Node)) {
    open.value = false;
  }
}

function handleEsc(e: KeyboardEvent) {
  if (e.key === 'Escape') open.value = false;
}

onMounted(() => {
  document.addEventListener('click', handleDocClick);
  document.addEventListener('keydown', handleEsc);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', handleDocClick);
  document.removeEventListener('keydown', handleEsc);
});
</script>

<template>
  <div ref="rootRef" class="hui-select">
    <button
      type="button"
      class="hui-select-trigger"
      :class="{ 'is-topbar': topbar, 'is-filtered': isFiltered }"
      :aria-expanded="open"
      @click="open = !open"
    >
      <span v-if="prefix" class="hui-select-prefix">{{ prefix }}</span>
      <span class="hui-select-value">{{ selected?.label ?? placeholder }}</span>
      <Icon name="ChevronDown" :size="14" class="hui-select-chevron" />
    </button>

    <Transition name="hui-options">
    <div v-if="open" class="hui-select-panel" :class="{ 'align-left': alignLeft }" role="listbox">
      <button
        v-for="opt in options"
        :key="opt.value"
        type="button"
        role="option"
        class="hui-select-option"
        :class="{ 'is-selected': opt.value === modelValue }"
        :aria-selected="opt.value === modelValue"
        @click="select(opt.value)"
      >
        <span style="flex: 1; overflow: hidden; text-overflow: ellipsis">{{ opt.label }}</span>
        <small v-if="opt.meta">{{ opt.meta }}</small>
        <Icon v-if="opt.value === modelValue" name="Check" :size="14" style="color: var(--hui-accent)" />
      </button>
    </div>
    </Transition>
  </div>
</template>
