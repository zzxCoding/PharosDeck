<script setup lang="ts">
import { MIN_PASSWORD_LENGTH, type PasswordPolicy, type SessionInfo } from '@service-router/contracts';
import { onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ApiClientError, apiRequest } from '../api/client';
import Icon from '../components/Icon.vue';
import SlidingTabs from '../components/SlidingTabs.vue';
import { locale, setLocale } from '../i18n';
import {
  activeTeam,
  applySession,
  applyTheme,
  appStore,
  loadTeamContext,
  showToast,
  showWelcomeBanner,
} from '../stores/session';

const router = useRouter();
const mode = ref<'login' | 'activate' | 'recover'>('login');

const username = ref('');
const password = ref('');
const totpCode = ref('');
const needTotp = ref(false);
const activationCode = ref('');
const recoveryCode = ref('');
const newPassword = ref('');
const error = ref('');
const infoMsg = ref('');
const submitting = ref(false);
const minimum = ref(MIN_PASSWORD_LENGTH);

async function loadPasswordPolicy() {
  const policy = await apiRequest<PasswordPolicy>('/api/auth/password-policy').catch(() => null);
  if (policy) minimum.value = policy.minLength;
}

onMounted(loadPasswordPolicy);
watch(mode, (next) => {
  error.value = '';
  if (next !== 'login') {
    infoMsg.value = '';
    void loadPasswordPolicy();
  }
});

const authTabs = [
  { value: 'login', label: '账号登录' },
  { value: 'activate', label: '账号激活' },
  { value: 'recover', label: '个人恢复码' },
];

async function handleLogin() {
  error.value = '';
  infoMsg.value = '';
  submitting.value = true;
  try {
    const res = await apiRequest<SessionInfo>('/api/auth/login', {
      method: 'POST',
      body: {
        username: username.value.trim(),
        password: password.value,
        ...(totpCode.value.trim() ? { totpCode: totpCode.value.trim() } : {}),
      },
    });
    password.value = '';
    totpCode.value = '';
    applySession(res);
    if (appStore.activeTeamId) {
      await loadTeamContext(appStore.activeTeamId);
    }
    const currentTeam = activeTeam.value ?? res.teams[0] ?? null;
    const roleLabel = currentTeam?.roles.includes('grant_manager')
      ? '授权负责人'
      : currentTeam?.roles.includes('directory_maintainer')
        ? '目录维护者'
        : currentTeam?.roles.includes('auditor')
          ? '审计员'
          : currentTeam
            ? '团队成员'
            : res.user?.isPlatformAdmin
              ? '平台管理员'
              : undefined;
    await router.replace(res.teams.length > 0 ? { name: 'home' } : { name: 'admin' });
    // 待工作台页面完成切换与首次绘制后再滑出欢迎卡片，避免在路由切换瞬间被跳过。
    window.setTimeout(() => {
      if (!appStore.session.authenticated) return;
      showWelcomeBanner({
        displayName: res.user?.displayName ?? '',
        avatarColor: res.user?.avatarColor,
        teamName: currentTeam?.name,
        roleLabel,
      });
    }, 180);
  } catch (err) {
    if (err instanceof ApiClientError && err.code === 'TOTP_REQUIRED') {
      needTotp.value = true;
    }
    error.value = err instanceof Error ? err.message : '登录失败';
  } finally {
    submitting.value = false;
  }
}

async function handleActivate() {
  error.value = '';
  infoMsg.value = '';
  submitting.value = true;
  try {
    await apiRequest('/api/auth/activate', {
      method: 'POST',
      body: {
        username: username.value.trim(),
        activationCode: activationCode.value.trim(),
        password: newPassword.value,
      },
    });
    activationCode.value = '';
    password.value = '';
    totpCode.value = '';
    needTotp.value = false;
    newPassword.value = '';
    mode.value = 'login';
    infoMsg.value = '账号已激活，请使用新密码登录。';
    showToast('账号激活成功');
  } catch (err) {
    void loadPasswordPolicy();
    error.value = err instanceof Error ? err.message : '激活失败';
  } finally {
    submitting.value = false;
  }
}

async function handleRecover() {
  error.value = '';
  infoMsg.value = '';
  submitting.value = true;
  try {
    const res = await apiRequest<{ message: string }>('/api/auth/recover', {
      method: 'POST',
      body: {
        username: username.value.trim(),
        recoveryCode: recoveryCode.value.trim(),
        newPassword: newPassword.value,
      },
    });
    recoveryCode.value = '';
    password.value = '';
    totpCode.value = '';
    needTotp.value = false;
    newPassword.value = '';
    mode.value = 'login';
    infoMsg.value = res.message;
  } catch (err) {
    void loadPasswordPolicy();
    error.value = err instanceof Error ? err.message : '恢复失败';
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="auth-page">
    <div class="auth-card">
      <div class="auth-pref-bar">
        <div class="pref-seg pref-seg-icon" role="radiogroup" aria-label="外观主题">
          <button
            type="button"
            role="radio"
            class="pref-seg-btn"
            :class="{ active: appStore.theme === 'light' }"
            :aria-checked="appStore.theme === 'light'"
            title="浅色主题"
            aria-label="浅色主题"
            @click="applyTheme('light')"
          >
            <Icon name="Sun" :size="14" />
          </button>
          <button
            type="button"
            role="radio"
            class="pref-seg-btn"
            :class="{ active: appStore.theme === 'dark' }"
            :aria-checked="appStore.theme === 'dark'"
            title="深色主题"
            aria-label="深色主题"
            @click="applyTheme('dark')"
          >
            <Icon name="Moon" :size="14" />
          </button>
        </div>

        <div class="pref-seg" role="radiogroup" aria-label="界面语言" data-no-i18n>
          <button
            type="button"
            role="radio"
            class="pref-seg-btn"
            :class="{ active: locale === 'zh-CN' }"
            :aria-checked="locale === 'zh-CN'"
            @click="setLocale('zh-CN')"
          >
            中文
          </button>
          <button
            type="button"
            role="radio"
            class="pref-seg-btn"
            :class="{ active: locale === 'en-US' }"
            :aria-checked="locale === 'en-US'"
            @click="setLocale('en-US')"
          >
            EN
          </button>
        </div>
      </div>
      <div class="auth-brand">
        <span class="auth-brand-icon"><Icon name="Pharos" :size="22" /></span>
        <div>
          <h2 style="line-height: 1.2">{{ appStore.branding.systemName }}</h2>
          <small v-if="appStore.branding.systemSubtitle">
            {{ appStore.branding.systemSubtitle }}
          </small>
        </div>
      </div>

      <div v-if="appStore.session.recoveryMode" class="danger-banner">
        <Icon name="ShieldAlert" :size="18" />
        <span>当前处于备份恢复模式，仅限已核验的平台管理员登录执行恢复检查。</span>
      </div>

      <div style="margin-bottom: 18px">
        <SlidingTabs
          :model-value="mode"
          :items="authTabs"
          style="width: 100%"
          @update:model-value="
            mode = $event as 'login' | 'activate' | 'recover';
            error = '';
          "
        />
      </div>

      <div v-if="infoMsg" class="hint">
        <Icon name="Info" :size="16" />
        <span>{{ infoMsg }}</span>
      </div>

      <form v-if="mode === 'login'" @submit.prevent="handleLogin">
        <label class="form-group">
          <span>平台用户名</span>
          <input
            v-model="username"
            class="form-input"
            autocomplete="username" autocapitalize="none"
            required
            autofocus
            placeholder="请输入用户名"
          />
        </label>
        <label class="form-group">
          <span>登录密码</span>
          <input
            v-model="password"
            class="form-input"
            type="password"
            autocomplete="current-password"
            required
          />
        </label>
        <label class="form-group">
          <span>离线动态口令（若已绑定 TOTP 则必填）</span>
          <input
            v-model="totpCode"
            class="form-input"
            inputmode="numeric"
            maxlength="6"
            placeholder="6 位数字动态码（选填）"
            autocomplete="one-time-code"
            :required="needTotp"
          />
        </label>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        <div class="form-footer" style="margin-top: 18px">
          <button
            type="submit"
            class="btn primary"
            style="width: 100%; height: 36px"
            :disabled="submitting"
          >
            {{ submitting ? '登录中…' : '登录工作台' }}
          </button>
        </div>
      </form>

      <form v-else-if="mode === 'activate'" @submit.prevent="handleActivate">
        <p style="margin-bottom: 14px">
          新账号和管理员重置的账号都在这里激活。请使用最新一次收到的激活码，注意区分大小写。
        </p>
        <label class="form-group">
          <span>平台用户名</span>
          <input v-model="username" class="form-input" autocomplete="username" autocapitalize="none" required />
        </label>
        <label class="form-group">
          <span>一次性激活码</span>
          <input v-model="activationCode" class="form-input" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="粘贴完整激活码" required />
        </label>
        <label class="form-group">
          <span>设置新密码（至少 {{ minimum }} 位）</span>
          <input v-model="newPassword" class="form-input" type="password" autocomplete="new-password" @focus="loadPasswordPolicy" :minlength="minimum" maxlength="256" required />
        </label>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        <div class="form-footer">
          <button type="submit" class="btn primary" style="width: 100%; height: 36px" :disabled="submitting">
            {{ submitting ? '激活中…' : '激活账号' }}
          </button>
        </div>
      </form>

      <form v-else @submit.prevent="handleRecover">
        <div class="alert">
          <Icon name="TriangleAlert" :size="17" />
          <span>使用恢复码重置密码将自动撤销全部旧会话、旧 TOTP 与历史凭据授权，需由负责人复核后再授权。</span>
        </div>
        <label class="form-group">
          <span>平台用户名</span>
          <input v-model="username" class="form-input" autocomplete="username" autocapitalize="none" required />
        </label>
        <label class="form-group">
          <span>单次恢复码</span>
          <input
            v-model="recoveryCode"
            class="form-input"
            placeholder="XXXX-XXXX-XXXX" autocapitalize="none" spellcheck="false"
            autocomplete="off"
            required
          />
        </label>
        <label class="form-group">
          <span>设置新密码（至少 {{ minimum }} 位）</span>
          <input v-model="newPassword" class="form-input" type="password" autocomplete="new-password" @focus="loadPasswordPolicy" :minlength="minimum" maxlength="256" required />
        </label>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        <div class="form-footer">
          <button type="submit" class="btn primary" style="width: 100%; height: 36px" :disabled="submitting">
            {{ submitting ? '提交中…' : '执行受限恢复' }}
          </button>
        </div>
      </form>
    </div>
  </div>
</template>
