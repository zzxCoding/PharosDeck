<script setup lang="ts">
import type {
  CredentialKind,
  CredentialSummaryDto,
  RevealCredentialBundleResponse,
  RevealField,
  RevealIntent,
} from '@service-router/contracts';
import { CREDENTIAL_KIND_LABELS } from '@service-router/contracts';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ApiClientError, apiRequest } from '../api/client';
import {
  appStore,
  envBadgeTone,
  isStepUpFresh,
  refreshSession,
  requestStepUp,
  showToast,
} from '../stores/session';
import { copyToClipboard } from '../utils/clipboard';
import { useDialogLayer } from '../utils/dialog-layer';
import HuiBadge from './HuiBadge.vue';
import Icon from './Icon.vue';

const FIELD_LABELS: Record<RevealField, string> = {
  username: '用户名',
  password: '密码',
  secret: '密钥 / Token',
  privateKey: 'SSH 私钥',
  passphrase: '私钥口令',
};

const SENSITIVE_FIELDS = new Set<RevealField>(['password', 'secret', 'privateKey', 'passphrase']);

const props = defineProps<{
  credential: CredentialSummaryDto | null;
  initialField?: RevealField;
  intent: RevealIntent;
  serviceEnvId?: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

// 明文严格仅驻留当前弹窗内存，关闭、超时或页面切后台立即清空。
const dialogRef = ref<HTMLElement | null>(null);
const isOpen = computed(() => Boolean(props.credential));
useDialogLayer(isOpen, dialogRef, handleClose);

const revealedFields = ref<Partial<Record<RevealField, string>>>({});
const visibleSensitive = reactive(new Set<RevealField>());
const unlocked = ref(false);
const loading = ref(false);
const error = ref('');
const copiedKey = ref<string>('');
const totalSeconds = ref(15);
const secondsLeft = ref(0);
let hideTimer: number | undefined;
let copiedTimer: number | undefined;

const availableFields = computed<RevealField[]>(() => props.credential?.availableFields ?? []);
const sensitiveFieldsInCred = computed<RevealField[]>(() =>
  availableFields.value.filter((f) => SENSITIVE_FIELDS.has(f)),
);
const allPlaintextVisible = computed(
  () =>
    unlocked.value &&
    sensitiveFieldsInCred.value.length > 0 &&
    sensitiveFieldsInCred.value.every((f) => visibleSensitive.has(f)),
);
const countdownPct = computed(() => {
  if (!unlocked.value || totalSeconds.value <= 0) return 0;
  return Math.max(0, Math.min(100, (secondsLeft.value / totalSeconds.value) * 100));
});

function kindIcon(kind: CredentialKind): string {
  return {
    password: 'UserRound',
    api_key: 'KeyRound',
    token: 'Fingerprint',
    ssh_key: 'FileKey2',
  }[kind];
}

function wipeSecret() {
  if (hideTimer) {
    window.clearInterval(hideTimer);
    hideTimer = undefined;
  }
  if (copiedTimer) {
    window.clearTimeout(copiedTimer);
    copiedTimer = undefined;
  }
  revealedFields.value = {};
  visibleSensitive.clear();
  unlocked.value = false;
  secondsLeft.value = 0;
  copiedKey.value = '';
}

function handleClose() {
  wipeSecret();
  emit('close');
}

function handleVisibilityChange() {
  if (document.hidden && unlocked.value) {
    wipeSecret();
    showToast('页面切至后台，已自动清除明文显示');
    emit('close');
  }
}

function startCountdown(seconds: number) {
  if (hideTimer) window.clearInterval(hideTimer);
  totalSeconds.value = Math.max(1, seconds);
  const until = Date.now() + seconds * 1000;
  secondsLeft.value = seconds;
  hideTimer = window.setInterval(() => {
    const remain = Math.ceil((until - Date.now()) / 1000);
    if (remain <= 0) {
      wipeSecret();
      showToast('明文已自动隐藏并清除');
      emit('close');
    } else {
      secondsLeft.value = remain;
    }
  }, 250);
}

function flashCopied(key: string) {
  copiedKey.value = key;
  if (copiedTimer) window.clearTimeout(copiedTimer);
  copiedTimer = window.setTimeout(() => {
    copiedKey.value = '';
  }, 1600);
}

async function ensureUnlocked(intent: RevealIntent): Promise<boolean> {
  if (!props.credential) return false;
  if (unlocked.value) return true;

  error.value = '';
  const requireStepUp = appStore.session.securityPolicy?.requireStepUpForReveal !== false;
  if (requireStepUp && !isStepUpFresh()) {
    const verified = await requestStepUp(
      `${intent === 'copy' ? '复制' : '查看'}「${props.credential.name}」`,
    );
    if (!verified) return false;
  } else if (
    !requireStepUp &&
    appStore.session.user?.totpRequired &&
    !appStore.session.user.totpEnabled
  ) {
    showToast('当前安全策略要求先绑定离线动态口令（TOTP）');
    appStore.totpModalOpen = true;
    return false;
  }

  loading.value = true;
  try {
    const res = await apiRequest<RevealCredentialBundleResponse>(
      `/api/credentials/${props.credential.id}/reveal-bundle`,
      {
        method: 'POST',
        body: {
          intent,
          ...(props.serviceEnvId ? { serviceEnvId: props.serviceEnvId } : {}),
        },
      },
    );
    revealedFields.value = res.fields;
    unlocked.value = true;
    startCountdown(res.autoHideSeconds);
    return true;
  } catch (err) {
    if (err instanceof ApiClientError && err.code === 'STEP_UP_REQUIRED') {
      await refreshSession();
      const ok = await requestStepUp('二次验证已过期或策略已更新，请重新验证');
      if (ok) return ensureUnlocked(intent);
    }
    if (err instanceof ApiClientError && err.code === 'TOTP_ENROLLMENT_REQUIRED') {
      await refreshSession();
      appStore.totpModalOpen = true;
    }
    error.value = err instanceof Error ? err.message : '取用失败';
    return false;
  } finally {
    loading.value = false;
  }
}

async function toggleFieldPlaintext(field: RevealField) {
  if (!unlocked.value) {
    const ok = await ensureUnlocked('view');
    if (!ok) return;
    visibleSensitive.add(field);
    return;
  }
  if (visibleSensitive.has(field)) {
    visibleSensitive.delete(field);
  } else {
    visibleSensitive.add(field);
  }
}

async function toggleAllPlaintext() {
  if (!unlocked.value) {
    const ok = await ensureUnlocked('view');
    if (!ok) return;
    for (const f of sensitiveFieldsInCred.value) visibleSensitive.add(f);
    return;
  }
  if (allPlaintextVisible.value) {
    visibleSensitive.clear();
  } else {
    for (const f of sensitiveFieldsInCred.value) visibleSensitive.add(f);
  }
}

async function copyField(field: RevealField) {
  const ok = await ensureUnlocked('copy');
  if (!ok) return;
  const val = revealedFields.value[field];
  if (typeof val !== 'string') return;
  const copied = await copyToClipboard(val);
  if (copied) {
    flashCopied(field);
    showToast(`已复制${FIELD_LABELS[field]}`);
  } else {
    visibleSensitive.add(field);
    showToast('浏览器禁止写入剪贴板，已展开明文请手动复制');
  }
}

async function copyAllFields() {
  const ok = await ensureUnlocked('copy');
  if (!ok) return;
  const entries = availableFields.value
    .map((f) => [f, revealedFields.value[f]] as const)
    .filter((pair): pair is readonly [RevealField, string] => typeof pair[1] === 'string');
  if (!entries.length) return;
  const text =
    entries.length === 1
      ? entries[0]![1]
      : entries.map(([f, v]) => `${FIELD_LABELS[f]}: ${v}`).join('\n');
  const copied = await copyToClipboard(text);
  if (copied) {
    flashCopied('all');
    showToast(entries.length > 1 ? '已复制全部字段（账号与密码）' : '已复制到剪贴板');
  } else {
    for (const f of sensitiveFieldsInCred.value) visibleSensitive.add(f);
    showToast('浏览器禁止写入剪贴板，已展开明文请手动复制');
  }
}

function isFieldPlaintext(field: RevealField): boolean {
  if (!unlocked.value) return false;
  if (!SENSITIVE_FIELDS.has(field)) return true;
  return visibleSensitive.has(field);
}

function maskedPlaceholder(field: RevealField): string {
  const actual = revealedFields.value[field];
  if (field === 'privateKey') return '•••••••  SSH PRIVATE KEY  •••••••';
  if (actual) return '•'.repeat(Math.min(18, Math.max(10, actual.length)));
  return '••••••••••••';
}

watch(
  () => props.credential,
  async (cred) => {
    wipeSecret();
    error.value = '';
    if (!cred) return;
    // 若无需二次验证或处于 5 分钟免重复验证窗口内，直接静默解锁（敏感字段默认掩码显示，点击查看明文即就地展开）
    const requireStepUp = appStore.session.securityPolicy?.requireStepUpForReveal !== false;
    if (!requireStepUp || isStepUpFresh()) {
      await ensureUnlocked(props.intent);
    }
  },
  { immediate: true },
);

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibilityChange);
});

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  wipeSecret();
});
</script>

<template>
  <Transition name="hui-modal">
    <div v-if="credential" class="modal-backdrop" @click.self="handleClose">
      <div
        ref="dialogRef"
        class="modal-card reveal-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="取用业务凭据"
      >
        <div class="modal-title">
          <div class="row" style="gap: 10px; min-width: 0">
            <span class="token" :data-kind="credential.kind" style="width: 34px; height: 34px">
              <Icon :name="kindIcon(credential.kind)" :size="17" />
            </span>
            <div style="min-width: 0">
              <div class="row" style="gap: 7px; flex-wrap: wrap">
                <h2 style="font-size: 15px; line-height: 1.25">{{ credential.name }}</h2>
                <HuiBadge
                  :tone="envBadgeTone(credential.envName, credential.isProduction)"
                  size="sm"
                  :lamp="credential.isProduction"
                >
                  {{ credential.envName }}
                </HuiBadge>
                <span class="sop-version-pill" style="margin-left: 0">v{{ credential.currentVersion }}</span>
              </div>
              <small style="display: block; margin-top: 2px; color: var(--hui-muted)">
                {{ CREDENTIAL_KIND_LABELS[credential.kind] }}{{ credential.purpose ? ` · ${credential.purpose}` : '' }}
              </small>
            </div>
          </div>
          <button type="button" class="hui-icon-btn" aria-label="关闭" @click="handleClose">
            <Icon name="X" :size="17" />
          </button>
        </div>

        <div class="modal-body">
          <p v-if="error" class="form-error" role="alert" style="margin: 0 0 12px">{{ error }}</p>

          <!-- All credential fields rendered together in one structured vault card -->
          <div class="vault-fields-card">
            <div
              v-for="field in availableFields"
              :key="field"
              class="vault-field-row"
              :class="{ 'is-multiline': field === 'privateKey' }"
            >
              <div class="vault-field-main">
                <span class="vault-field-label">{{ FIELD_LABELS[field] }}</span>
                <div
                  class="vault-field-val"
                  :class="{
                    'is-masked': !isFieldPlaintext(field),
                    'is-key': field === 'privateKey' && isFieldPlaintext(field),
                  }"
                >
                  <template v-if="loading && !unlocked">
                    <span class="vault-field-loading">正在解密并留痕…</span>
                  </template>
                  <template v-else-if="isFieldPlaintext(field)">
                    <span data-no-i18n>{{ revealedFields[field] }}</span>
                  </template>
                  <template v-else>
                    {{ maskedPlaceholder(field) }}
                  </template>
                </div>
              </div>

              <div class="vault-field-ops">
                <button
                  v-if="SENSITIVE_FIELDS.has(field)"
                  type="button"
                  class="hui-icon-btn"
                  style="width: 30px; height: 30px"
                  :disabled="loading"
                  :title="isFieldPlaintext(field) ? '隐藏明文' : '显示明文'"
                  :aria-label="isFieldPlaintext(field) ? `隐藏${FIELD_LABELS[field]}明文` : `显示${FIELD_LABELS[field]}明文`"
                  @click="toggleFieldPlaintext(field)"
                >
                  <Icon :name="isFieldPlaintext(field) ? 'EyeOff' : 'Eye'" :size="15" />
                </button>
                <button
                  type="button"
                  class="btn sm vault-copy-btn"
                  :class="{ 'is-copied': copiedKey === field }"
                  :disabled="loading"
                  @click="copyField(field)"
                >
                  <Icon :name="copiedKey === field ? 'Check' : 'Copy'" :size="13" />
                  {{ copiedKey === field ? '已复制' : '复制' }}
                </button>
              </div>
            </div>

            <div v-if="unlocked" class="vault-timer-bar" aria-hidden="true">
              <div class="vault-timer-fill" :style="{ width: `${countdownPct}%` }" />
            </div>
          </div>

          <div class="vault-reveal-meta">
            <Icon :name="unlocked ? 'Clock3' : 'ShieldCheck'" :size="14" />
            <span v-if="unlocked">
              已记录取用审计 · <strong>{{ secondsLeft }}</strong> 秒后自动隐藏并清除内存
            </span>
            <span v-else>
              点击下方按钮完成身份验证后即可查看明文或复制，服务端先落盘审计再返回。
            </span>
          </div>

          <div class="form-footer" style="margin-top: 16px">
            <button
              v-if="sensitiveFieldsInCred.length > 0"
              type="button"
              class="btn"
              style="margin-right: auto"
              :disabled="loading"
              @click="toggleAllPlaintext"
            >
              <Icon :name="allPlaintextVisible ? 'EyeOff' : 'Eye'" :size="15" />
              {{ allPlaintextVisible ? '隐藏明文' : '查看明文' }}
            </button>

            <button
              v-if="availableFields.length > 1"
              type="button"
              class="btn primary"
              :disabled="loading"
              @click="copyAllFields"
            >
              <Icon :name="copiedKey === 'all' ? 'Check' : 'Copy'" :size="15" />
              {{ copiedKey === 'all' ? '已复制全部' : '复制全部' }}
            </button>
            <button
              v-else
              type="button"
              class="btn primary"
              :disabled="loading"
              @click="copyField(availableFields[0] || 'secret')"
            >
              <Icon :name="copiedKey === (availableFields[0] || 'secret') ? 'Check' : 'Copy'" :size="15" />
              {{ copiedKey === (availableFields[0] || 'secret') ? '已复制' : '复制密钥' }}
            </button>

            <button type="button" class="btn" @click="handleClose">
              {{ unlocked ? '完成' : '取消' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </Transition>
</template>
