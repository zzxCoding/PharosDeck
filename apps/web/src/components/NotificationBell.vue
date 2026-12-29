<script setup lang="ts">
import type { NotificationDto } from '@service-router/contracts';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { apiRequest } from '../api/client';
import { appStore, refreshHealthBadges, showToast } from '../stores/session';
import Icon from './Icon.vue';

const router = useRouter();
const open = ref(false);
const loading = ref(false);
const notifications = ref<NotificationDto[]>([]);
const wrapRef = ref<HTMLElement | null>(null);
let pollTimer: number | undefined;

const totalBadge = computed(() => appStore.unreadNotificationCount + appStore.expiringCount);

async function fetchNotifications(silent = true) {
  const tid = appStore.activeTeamId;
  if (!tid || !appStore.session.authenticated) return;
  if (!silent) loading.value = true;
  try {
    const res = await apiRequest<{ notifications: NotificationDto[]; unreadCount: number }>(
      `/api/teams/${tid}/notifications?limit=25${silent ? '&silent=1' : ''}`,
    );
    if (tid !== appStore.activeTeamId) return;
    notifications.value = res.notifications;
    appStore.unreadNotificationCount = res.unreadCount;
  } catch {
    // 静默轮询失败不影响页面交互
  } finally {
    if (!silent) loading.value = false;
  }
}

function togglePopover() {
  open.value = !open.value;
  if (open.value) {
    void fetchNotifications(false);
  }
}

function closePopover() {
  open.value = false;
}

function onDocMouseDown(e: MouseEvent) {
  if (!open.value) return;
  if (!wrapRef.value?.contains(e.target as Node)) {
    closePopover();
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value) closePopover();
}

async function openNotification(n: NotificationDto) {
  const tid = appStore.activeTeamId;
  if (tid && !n.readAt) {
    n.readAt = Date.now();
    appStore.unreadNotificationCount = Math.max(0, appStore.unreadNotificationCount - 1);
    void apiRequest(`/api/teams/${tid}/notifications/${n.id}/read`, { method: 'POST' }).catch(() => {});
  }
  closePopover();
  if (n.incidentId) {
    await router.push({ name: 'health', query: { incident: n.incidentId } });
  } else if (n.serviceId) {
    await router.push({ name: 'service-detail', params: { serviceId: n.serviceId } });
  } else {
    await router.push({ name: 'health' });
  }
}

async function markAllRead() {
  const tid = appStore.activeTeamId;
  if (!tid) return;
  try {
    await apiRequest(`/api/teams/${tid}/notifications/read-all`, { method: 'POST' });
    const now = Date.now();
    for (const n of notifications.value) {
      if (!n.readAt) n.readAt = now;
    }
    appStore.unreadNotificationCount = 0;
    void refreshHealthBadges(tid);
    showToast('已将全部站内通知标为已读');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '操作失败');
  }
}

function formatAgo(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} 小时前`;
  return `${Math.floor(h / 24)} 天前`;
}

watch(
  () => appStore.activeTeamId,
  (tid) => {
    notifications.value = [];
    if (tid) void fetchNotifications(true);
  },
  { immediate: true },
);

onMounted(() => {
  document.addEventListener('mousedown', onDocMouseDown);
  window.addEventListener('keydown', onKeydown);
  pollTimer = window.setInterval(() => {
    if (!document.hidden && appStore.activeTeamId && appStore.session.authenticated) {
      void fetchNotifications(true);
    }
  }, 45_000);
});

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMouseDown);
  window.removeEventListener('keydown', onKeydown);
  if (pollTimer) window.clearInterval(pollTimer);
});
</script>

<template>
  <div ref="wrapRef" class="notif-wrap">
    <button
      type="button"
      class="hui-icon-btn lf-topbar-bell"
      style="position: relative"
      title="站内告警通知与到期提醒"
      aria-label="站内告警通知与到期提醒"
      :aria-expanded="open"
      @click="togglePopover"
    >
      <Icon name="Bell" :size="17" />
      <span v-if="totalBadge > 0" class="notif-dot-badge">
        {{ totalBadge > 99 ? '99+' : totalBadge }}
      </span>
    </button>

    <Transition name="hui-pop">
      <div v-if="open" class="notif-popover" role="dialog" aria-label="站内通知中心">
        <div class="notif-head">
          <strong>通知中心</strong>
          <span v-if="appStore.unreadNotificationCount > 0" class="notif-unread-pill">
            {{ appStore.unreadNotificationCount }} 条未读
          </span>
          <div class="push" />
          <button
            v-if="appStore.unreadNotificationCount > 0"
            type="button"
            class="text-btn"
            style="font-size: 12px"
            @click="markAllRead"
          >
            全部已读
          </button>
        </div>

        <button
          v-if="appStore.expiringCount > 0"
          type="button"
          class="notif-cred-shortcut"
          @click="
            closePopover();
            router.push({ name: 'vault' });
          "
        >
          <Icon name="KeyRound" :size="14" />
          <span>有 <strong>{{ appStore.expiringCount }}</strong> 条业务凭据将在 7 天内到期</span>
          <Icon name="ChevronRight" :size="13" style="margin-left: auto" />
        </button>

        <div class="notif-list">
          <div v-if="loading && !notifications.length" class="notif-empty">加载通知中…</div>
          <div v-else-if="!notifications.length" class="notif-empty">
            <Icon name="CircleCheck" :size="20" style="color: var(--hui-success)" />
            <span>当前团队暂无故障或证书告警通知</span>
          </div>
          <button
            v-for="n in notifications"
            :key="n.id"
            type="button"
            class="notif-item"
            :class="{ 'is-unread': !n.readAt, [`sev-${n.severity}`]: true }"
            @click="openNotification(n)"
          >
            <span class="notif-sev-dot" />
            <div class="notif-item-body">
              <div class="notif-item-top">
                <b>{{ n.title }}</b>
                <small>{{ formatAgo(n.createdAt) }}</small>
              </div>
              <p>{{ n.body }}</p>
            </div>
          </button>
        </div>

        <div class="notif-foot">
          <button
            type="button"
            class="text-btn"
            @click="
              closePopover();
              router.push({ name: 'health' });
            "
          >
            进入故障与健康中心<Icon name="ChevronRight" :size="13" />
          </button>
        </div>
      </div>
    </Transition>
  </div>
</template>
