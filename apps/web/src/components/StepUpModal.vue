<script setup lang="ts">
import type { SessionInfo } from '@service-router/contracts';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/client';
import { applySession, appStore, resolveStepUp, showToast } from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';
import Icon from './Icon.vue';

const dialogRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => appStore.stepUpOpen);
useDialogLayer(isOpen, dialogRef, cancel, { initialFocusSelector: 'input[type="password"]' });

const password = ref('');
const totpCode = ref('');
const error = ref('');
const submitting = ref(false);

const requireTotpInStepUp = computed(
  () =>
    Boolean(appStore.session.user?.totpEnabled) &&
    appStore.session.securityPolicy?.requireTotpForSensitiveActions !== false,
);

async function submit() {
  error.value = '';
  submitting.value = true;
  try {
    const info = await apiRequest<SessionInfo>('/api/session/verify', {
      method: 'POST',
      body: {
        password: password.value,
        ...(requireTotpInStepUp.value ? { totpCode: totpCode.value.trim() } : {}),
      },
    });
    password.value = '';
    totpCode.value = '';
    applySession(info);
    showToast('强验证已通过，5 分钟内有效');
    resolveStepUp(true);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '验证失败';
  } finally {
    submitting.value = false;
  }
}

function cancel() {
  password.value = '';
  totpCode.value = '';
  error.value = '';
  resolveStepUp(false);
}
</script>

<template>
  <Transition name="hui-modal">
    <div v-if="appStore.stepUpOpen" class="modal-backdrop" @click.self="cancel">
      <div ref="dialogRef" class="modal-card" role="dialog" aria-modal="true" aria-labelledby="stepup-title">
      <div class="modal-title">
        <h2 id="stepup-title">二次验证</h2>
        <button type="button" class="hui-icon-btn" aria-label="关闭" @click="cancel">
          <Icon name="X" :size="17" />
        </button>
      </div>
      <div class="modal-body">
        <div style="text-align: center; margin-bottom: 16px">
          <Icon name="ShieldCheck" :size="36" style="color: var(--hui-accent)" />
          <h3 style="margin-top: 8px">{{ appStore.stepUpTitle }}</h3>
          <p style="margin-top: 4px">
            敏感操作要求最近 5 分钟内完成本人验证。验证不会增加任何额外权限。
          </p>
        </div>

        <form @submit.prevent="submit">
          <label class="form-group">
            <span>当前登录密码</span>
            <input
              v-model="password"
              class="form-input"
              type="password"
              autocomplete="current-password"
              required
              autofocus
            />
          </label>

          <label v-if="requireTotpInStepUp" class="form-group">
            <span>离线动态口令（6 位 TOTP）</span>
            <input
              v-model="totpCode"
              class="form-input"
              type="text"
              inputmode="numeric"
              maxlength="6"
              placeholder="输入 6 位数字验证码"
              autocomplete="one-time-code"
              required
              style="text-align: center; font-size: 18px; letter-spacing: 5px"
            />
          </label>

          <p v-if="error" class="form-error" role="alert">{{ error }}</p>

          <div class="form-footer">
            <button type="button" class="btn" @click="cancel">取消</button>
            <button type="submit" class="btn primary" :disabled="submitting">
              {{ submitting ? '验证中…' : '验证并继续' }}
            </button>
          </div>
        </form>
      </div>
    </div>
    </div>
  </Transition>
</template>
