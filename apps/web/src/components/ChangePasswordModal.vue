<script setup lang="ts">
import { MIN_PASSWORD_LENGTH, type PasswordPolicy, type SessionInfo } from '@service-router/contracts';
import { computed, ref, watch } from 'vue';
import { apiRequest } from '../api/client';
import { applySession, appStore, showToast } from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';
import Icon from './Icon.vue';

const dialogRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => appStore.changePasswordModalOpen);
useDialogLayer(isOpen, dialogRef, close);

const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const totpCode = ref('');
const minLength = ref(MIN_PASSWORD_LENGTH);
const error = ref('');
const loading = ref(false);

const requireTotp = computed(
  () =>
    Boolean(appStore.session.user?.totpEnabled) &&
    appStore.session.securityPolicy?.requireTotpForSensitiveActions !== false,
);

watch(isOpen, async (open) => {
  if (!open) return;
  error.value = '';
  try {
    const policy = await apiRequest<PasswordPolicy>('/api/auth/password-policy');
    minLength.value = policy.minLength;
  } catch {
    minLength.value = MIN_PASSWORD_LENGTH;
  }
});

async function submit() {
  error.value = '';
  if (Array.from(newPassword.value).length < minLength.value) {
    error.value = `新密码至少需要 ${minLength.value} 位`;
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    error.value = '两次输入的新密码不一致';
    return;
  }
  if (newPassword.value === currentPassword.value) {
    error.value = '新密码不能与当前密码相同';
    return;
  }

  loading.value = true;
  try {
    const updatedSession = await apiRequest<SessionInfo>('/api/auth/change-password', {
      method: 'POST',
      body: {
        currentPassword: currentPassword.value,
        newPassword: newPassword.value,
        ...(requireTotp.value && totpCode.value.trim()
          ? { totpCode: totpCode.value.trim() }
          : {}),
      },
    });
    applySession(updatedSession);
    close();
    showToast('密码已修改，其他设备会话已自动退出');
  } catch (err) {
    error.value = err instanceof Error ? err.message : '修改密码失败';
  } finally {
    loading.value = false;
  }
}

function close() {
  currentPassword.value = '';
  newPassword.value = '';
  confirmPassword.value = '';
  totpCode.value = '';
  error.value = '';
  appStore.changePasswordModalOpen = false;
}
</script>

<template>
  <Transition name="hui-modal">
    <div v-if="appStore.changePasswordModalOpen" class="modal-backdrop" @click.self="close">
      <div ref="dialogRef" class="modal-card" role="dialog" aria-modal="true" aria-label="修改登录密码">
        <div class="modal-title">
          <h2>修改登录密码</h2>
          <button type="button" class="hui-icon-btn" aria-label="关闭" @click="close">
            <Icon name="X" :size="17" />
          </button>
        </div>
        <div class="modal-body">
          <div class="hint" style="margin-bottom: 14px">
            <Icon name="LockKeyhole" :size="16" />
            <span>
              修改成功后当前会话会安全刷新，其他已登录设备将自动下线；你已有的团队角色、凭据授权与动态口令均不受影响。
            </span>
          </div>
          <form @submit.prevent="submit">
            <label class="form-group">
              <span>当前密码</span>
              <input
                v-model="currentPassword"
                class="form-input"
                type="password"
                autocomplete="current-password"
                required
                autofocus
              />
            </label>
            <label class="form-group">
              <span>新密码（至少 {{ minLength }} 位）</span>
              <input
                v-model="newPassword"
                class="form-input"
                type="password"
                autocomplete="new-password"
                required
              />
            </label>
            <label class="form-group">
              <span>确认新密码</span>
              <input
                v-model="confirmPassword"
                class="form-input"
                type="password"
                autocomplete="new-password"
                required
              />
            </label>
            <label v-if="requireTotp" class="form-group">
              <span>6 位离线动态口令（TOTP）</span>
              <input
                v-model="totpCode"
                class="form-input"
                inputmode="numeric"
                maxlength="6"
                placeholder="输入验证器 6 位数字"
                required
              />
            </label>
            <p v-if="error" class="form-error">{{ error }}</p>
            <div class="form-footer">
              <button type="button" class="btn" @click="close">取消</button>
              <button type="submit" class="btn primary" :disabled="loading">
                {{ loading ? '保存中…' : '保存新密码' }}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  </Transition>
</template>
