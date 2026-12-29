<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { PlatformUserDto } from '@service-router/contracts';
import { apiRequest } from '../api/client';
import { requestStepUp, showToast } from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';
import Icon from './Icon.vue';

const props = defineProps<{
  target: { user: PlatformUserDto; action: 'password' | 'remove' } | null;
  minimum: number;
}>();
const emit = defineEmits<{ close: []; saved: [] }>();
const dialog = ref<HTMLElement | null>(null);
const open = computed(() => Boolean(props.target));
const removing = computed(() => props.target?.action === 'remove');
const title = computed(() => removing.value ? '移除账号' : '重置密码');
const password = ref('');
const confirmation = ref('');
const busy = ref(false);
const error = ref('');

function close() {
  if (!busy.value) emit('close');
}
useDialogLayer(open, dialog, close, { initialFocusSelector: 'input' });
watch(() => props.target, () => {
  password.value = '';
  confirmation.value = '';
  error.value = '';
});

async function submit() {
  if (!props.target || busy.value) return;
  const { user, action } = props.target;
  const remove = action === 'remove';
  error.value = '';
  if (remove && confirmation.value.trim() !== user.username) {
    error.value = '请输入与该账号完全一致的用户名。';
    return;
  }
  if (!remove && password.value !== confirmation.value) {
    error.value = '两次输入的密码不一致。';
    return;
  }
  busy.value = true;
  try {
    if (!(await requestStepUp(`${title.value} · ${user.username}`))) return;
    const url = '/api/admin/users/' + user.id;
    if (remove) {
      await apiRequest(url, { method: 'DELETE', body: { username: confirmation.value.trim() } });
      showToast(`已移除 ${user.username}，用户名可重新使用`);
    } else {
      await apiRequest(url + '/password', { method: 'POST', body: { newPassword: password.value } });
      showToast(`已重置 ${user.username} 的密码，成员可直接登录`);
    }
    emit('saved');
  } catch (err) {
    error.value = err instanceof Error ? err.message : title.value + '失败';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Transition name="hui-modal">
    <div v-if="target" class="modal-backdrop" @click.self="close">
      <form ref="dialog" role="dialog" aria-modal="true" :aria-label="title" class="modal-card" @submit.prevent="submit">
        <div class="modal-title">
          <h2>{{ title }}</h2>
          <button type="button" class="hui-icon-btn" aria-label="关闭" :disabled="busy" @click="close"><Icon name="X" :size="17" /></button>
        </div>
        <div class="modal-body">
          <div class="person" style="margin-bottom: 16px">
            <span class="avatar" :style="{ '--person': target.user.avatarColor }">{{ target.user.displayName[0] }}</span>
            <span class="title-block"><b>{{ target.user.displayName }}</b><small>{{ target.user.username }}</small></span>
          </div>
          <template v-if="removing">
            <div class="danger-banner">
              <span>
                <template v-if="target.user.teamCount">此账号将退出 {{ target.user.teamCount }} 个团队。</template>
                移除后无法登录，所有授权和 MCP 连接失效。用户名可重新使用，历史审计和业务数据保留。此操作无法撤销。
              </span>
            </div>
            <label class="form-group">
              <span>输入用户名 {{ target.user.username }} 确认移除</span>
              <input v-model="confirmation" class="form-input" autocomplete="off" autocapitalize="none" required />
            </label>
          </template>
          <template v-else>
            <div class="alert">
              <Icon name="ShieldCheck" :size="16" />
              <span>设置后即可使用新密码登录，无需激活。已绑定的动态口令保留。旧会话、激活码、恢复码、凭据授权和 MCP 连接将失效。</span>
            </div>
            <label class="form-group">
              <span>新密码（至少 {{ minimum }} 位）</span>
              <input v-model="password" type="password" class="form-input" autocomplete="new-password" :minlength="minimum" maxlength="256" required />
            </label>
            <label class="form-group">
              <span>再次输入新密码</span>
              <input v-model="confirmation" type="password" class="form-input" autocomplete="new-password" maxlength="256" required />
            </label>
          </template>
          <p v-if="error" role="alert" class="form-error">{{ error }}</p>
          <div class="form-footer">
            <button type="button" class="btn" :disabled="busy" @click="close">取消</button>
            <button type="submit" class="btn" :class="removing ? 'danger' : 'primary'" :disabled="busy">
              {{ busy ? '处理中…' : removing ? '确认移除账号' : '确认重置密码' }}
            </button>
          </div>
        </div>
      </form>
    </div>
  </Transition>
</template>
