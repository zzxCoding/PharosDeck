<script setup lang="ts">
import type { SessionInfo, TotpEnrollResponse } from '@service-router/contracts';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/client';
import { applySession, appStore, showToast } from '../stores/session';
import { copyToClipboard } from '../utils/clipboard';
import { useDialogLayer } from '../utils/dialog-layer';
import Icon from './Icon.vue';

const dialogRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => appStore.totpModalOpen);
useDialogLayer(isOpen, dialogRef, close);

const step = ref<'password' | 'confirm' | 'done'>('password');
const password = ref('');
const totpCode = ref('');
const enrollData = ref<TotpEnrollResponse | null>(null);
const recoveryCodes = ref<string[]>([]);
const error = ref('');
const loading = ref(false);

async function startEnroll() {
  error.value = '';
  loading.value = true;
  try {
    enrollData.value = await apiRequest<TotpEnrollResponse>('/api/auth/totp/enroll', {
      method: 'POST',
      body: { password: password.value },
    });
    step.value = 'confirm';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '发起绑定失败';
  } finally {
    loading.value = false;
  }
}

async function confirmEnroll() {
  error.value = '';
  loading.value = true;
  try {
    const res = await apiRequest<{
      totpEnabled: true;
      recoveryCodes: string[];
      session: SessionInfo;
    }>('/api/auth/totp/confirm', {
      method: 'POST',
      body: { password: password.value, totpCode: totpCode.value.trim() },
    });
    recoveryCodes.value = res.recoveryCodes;
    password.value = '';
    totpCode.value = '';
    applySession(res.session);
    step.value = 'done';
    showToast('离线动态口令绑定成功');
  } catch (err) {
    error.value = err instanceof Error ? err.message : '验证失败';
  } finally {
    loading.value = false;
  }
}

async function copyText(text: string) {
  const ok = await copyToClipboard(text);
  if (ok) {
    showToast('已复制到剪贴板，请妥善离线保存');
  } else {
    showToast('无法写入剪贴板，请手动选中复制');
  }
}

function close() {
  step.value = 'password';
  password.value = '';
  totpCode.value = '';
  enrollData.value = null;
  recoveryCodes.value = [];
  error.value = '';
  appStore.totpModalOpen = false;
}
</script>

<template>
  <Transition name="hui-modal">
    <div v-if="appStore.totpModalOpen" class="modal-backdrop" @click.self="close">
      <div ref="dialogRef" class="modal-card" role="dialog" aria-modal="true" aria-label="绑定离线动态口令">
      <div class="modal-title">
        <h2>绑定离线动态口令（TOTP）</h2>
        <button type="button" class="hui-icon-btn" aria-label="关闭" @click="close">
          <Icon name="X" :size="17" />
        </button>
      </div>
      <div class="modal-body">
        <template v-if="step === 'password'">
          <div class="hint" style="margin-bottom: 16px">
            <Icon name="ShieldCheck" :size="17" />
            <span>
              管理角色、审计员与有凭据授权的成员必须绑定离线 TOTP 验证器（如 FreeOTP / Aegis / 硬件令牌）后才能激活敏感权限。
            </span>
          </div>
          <form @submit.prevent="startEnroll">
            <label class="form-group">
              <span>请先验证当前平台密码</span>
              <input v-model="password" class="form-input" type="password" required autofocus />
            </label>
            <p v-if="error" class="form-error">{{ error }}</p>
            <div class="form-footer">
              <button type="button" class="btn" @click="close">取消</button>
              <button type="submit" class="btn primary" :disabled="loading">下一步</button>
            </div>
          </form>
        </template>

        <template v-else-if="step === 'confirm' && enrollData">
          <p style="margin-bottom: 12px">
            请在离线验证器应用中手动录入下方 Base32 密钥或导入 `otpauth://` URI（SHA1 · 6位 · 30秒）：
          </p>
          <div class="code-block" style="margin-bottom: 10px">
            <div><strong>密钥（Base32）：</strong>{{ enrollData.secretBase32 }}</div>
            <div style="margin-top: 6px; font-size: 11.5px; color: var(--sub)">
              {{ enrollData.otpauthUrl }}
            </div>
          </div>
          <div style="margin-bottom: 16px">
            <button
              type="button"
              class="btn sm"
              @click="copyText(enrollData.secretBase32)"
            >
              <Icon name="Copy" :size="14" />复制密钥
            </button>
          </div>
          <form @submit.prevent="confirmEnroll">
            <label class="form-group">
              <span>输入验证器生成的 6 位动态口令以确认绑定</span>
              <input
                v-model="totpCode"
                class="form-input"
                inputmode="numeric"
                maxlength="6"
                placeholder="000000"
                required
                style="text-align: center; font-size: 18px; letter-spacing: 5px"
              />
            </label>
            <p v-if="error" class="form-error">{{ error }}</p>
            <div class="form-footer">
              <button type="button" class="btn" @click="close">取消</button>
              <button type="submit" class="btn primary" :disabled="loading">确认并启用 TOTP</button>
            </div>
          </form>
        </template>

        <template v-else-if="step === 'done'">
          <div class="alert">
            <Icon name="TriangleAlert" :size="18" />
            <span>
              以下一次性恢复码<strong>仅此一次展示</strong>。请抄录或离线妥善保管；使用恢复码重置时会撤销全部旧会话与凭据授权。
            </span>
          </div>
          <div class="code-block" style="display: grid; grid-template-columns: 1fr 1fr; gap: 6px">
            <div v-for="code in recoveryCodes" :key="code">{{ code }}</div>
          </div>
          <div class="form-footer">
            <button
              type="button"
              class="btn"
              @click="copyText(recoveryCodes.join('\n'))"
            >
              <Icon name="Copy" :size="15" />复制全部恢复码
            </button>
            <button type="button" class="btn primary" @click="close">我已妥善保存</button>
          </div>
        </template>
      </div>
    </div>
    </div>
  </Transition>
</template>
