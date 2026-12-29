<script setup lang="ts">
import { computed, ref } from 'vue';
import { appStore, resolveConfirm } from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';
import Icon from './Icon.vue';

const dialogRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => appStore.confirmModal.open);
useDialogLayer(isOpen, dialogRef, () => resolveConfirm(false));
</script>

<template>
  <Transition name="hui-modal">
    <div
      v-if="appStore.confirmModal.open"
      class="modal-backdrop"
      @click.self="resolveConfirm(false)"
    >
      <div
        ref="dialogRef"
        class="modal-card confirm-card"
        role="alertdialog"
        aria-modal="true"
        :aria-label="appStore.confirmModal.title"
      >
        <div class="confirm-head">
          <span class="confirm-icon" :class="appStore.confirmModal.tone">
            <Icon
              :name="
                appStore.confirmModal.tone === 'danger'
                  ? 'ShieldAlert'
                  : appStore.confirmModal.tone === 'info'
                    ? 'Info'
                    : 'TriangleAlert'
              "
              :size="18"
            />
          </span>
          <div>
            <h3 style="margin-bottom: 4px">{{ appStore.confirmModal.title }}</h3>
            <p style="font-size: 13px; white-space: pre-line">{{ appStore.confirmModal.message }}</p>
          </div>
        </div>
        <div class="form-footer" style="margin-top: 18px">
          <button type="button" class="btn" @click="resolveConfirm(false)">取消</button>
          <button
            type="button"
            class="btn"
            :class="appStore.confirmModal.tone === 'danger' ? 'danger' : 'primary'"
            @click="resolveConfirm(true)"
          >
            {{ appStore.confirmModal.confirmText }}
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>
