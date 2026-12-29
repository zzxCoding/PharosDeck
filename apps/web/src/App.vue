<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import ChangePasswordModal from './components/ChangePasswordModal.vue';
import HuiConfirmModal from './components/HuiConfirmModal.vue';
import HuiSelect from './components/HuiSelect.vue';
import Icon from './components/Icon.vue';
import NotificationBell from './components/NotificationBell.vue';
import SearchModal from './components/SearchModal.vue';
import ServiceGroupManagerModal from './components/ServiceGroupManagerModal.vue';
import StepUpModal from './components/StepUpModal.vue';
import TotpModal from './components/TotpModal.vue';
import {
  appStore,
  applyTheme,
  canEditDirectory,
  dismissWelcomeBanner,
  getTeamDirectoryState,
  isPlatformAdmin,
  logout,
  pauseWelcomeBanner,
  refreshSession,
  resumeWelcomeBanner,
  setSidebarCompact,
  switchTeam,
  toggleTheme,
} from './stores/session';
import { hasOpenDialog, useDialogLayer } from './utils/dialog-layer';
import { useCardPointer } from './utils/surface-motion';

const route = useRoute();
const router = useRouter();
const trackCardPointer = useCardPointer();
type UserMenuAnchor = 'none' | 'topbar' | 'rail' | 'sidebar';
const userMenuAnchor = ref<UserMenuAnchor>('none');
const userDropdownRef = ref<HTMLElement | null>(null);
const railUserBtnRef = ref<HTMLElement | null>(null);
const sidebarUserBtnRef = ref<HTMLElement | null>(null);
const sidebarUserMenuRef = ref<HTMLElement | null>(null);
const mobileDrawerRef = ref<HTMLElement | null>(null);

function toggleUserMenu(anchor: Exclude<UserMenuAnchor, 'none'>) {
  userMenuAnchor.value = userMenuAnchor.value === anchor ? 'none' : anchor;
}

function closeUserMenu() {
  userMenuAnchor.value = 'none';
}

function handleSetSidebarCompact(compact: boolean) {
  closeUserMenu();
  setSidebarCompact(compact);
}
const mobileViewport = window.matchMedia('(max-width: 820px)');
function syncViewport() {
  // 横屏或窗口放大时解除移动抽屉的焦点限制。
  if (!mobileViewport.matches) appStore.mobileMenuOpen = false;
}
const mobileMenuOpenRef = computed(() => appStore.mobileMenuOpen);
useDialogLayer(mobileMenuOpenRef, mobileDrawerRef, () => {
  appStore.mobileMenuOpen = false;
});

const isDirectoryRoute = computed(() =>
  ['home', 'stars', 'recent', 'service-detail'].includes(String(route.name)),
);

const teamOptions = computed(() =>
  appStore.session.teams.map((t) => ({
    value: t.id,
    label: `${(t.slug.split('-')[0] || t.slug).toUpperCase()} · ${t.name}`,
    meta: t.roles.includes('grant_manager') ? '负责人' : undefined,
  })),
);

const activeGroup = computed(() =>
  appStore.activeTeamId ? getTeamDirectoryState(appStore.activeTeamId).selectedGroup : '',
);

function handleGlobalKeydown(e: KeyboardEvent) {
  if (e.isComposing) return;
  if (e.key === 'Escape') {
    // LIFO modal/drawer stack handles Escape when any dialog/drawer is open
    if (hasOpenDialog()) return;
    if (userMenuAnchor.value !== 'none') {
      closeUserMenu();
      return;
    }
    if (appStore.mobileMenuOpen) {
      appStore.mobileMenuOpen = false;
      return;
    }
    if (e.target instanceof Element && e.target.closest('.lf-sidebar-expanded')) {
      setSidebarCompact(true);
    }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && appStore.session.authenticated) {
    e.preventDefault();
    appStore.searchOpen = true;
  }
}

function handleDocumentPointerDown(e: MouseEvent) {
  if (userMenuAnchor.value === 'none') return;
  const target = e.target as Node;
  const insideKnown =
    userDropdownRef.value?.contains(target) ||
    railUserBtnRef.value?.contains(target) ||
    sidebarUserBtnRef.value?.contains(target) ||
    sidebarUserMenuRef.value?.contains(target);
  if (!insideKnown) {
    closeUserMenu();
  }
}

function goNav(name: string, query?: Record<string, string>) {
  appStore.mobileMenuOpen = false;
  void router.push(query ? { name, query } : { name });
}

function selectSidebarGroup(group: string) {
  appStore.mobileMenuOpen = false;
  if (appStore.activeTeamId) {
    const dir = getTeamDirectoryState(appStore.activeTeamId);
    dir.selectedGroup = dir.selectedGroup === group ? '' : group;
  }
  void router.push({ name: 'home' });
}

async function handleSelectTeam(teamId: string) {
  // 先离开带团队参数的分享页，避免详情页监听器将手动选择切回原团队。
  if (route.name === 'service-detail') {
    await router.push({ name: 'home' });
  }
  await switchTeam(teamId);
}

async function handleLogout() {
  closeUserMenu();
  appStore.mobileMenuOpen = false;
  await logout();
  await router.replace({ name: 'login' });
}

onMounted(async () => {
  applyTheme(appStore.theme);
  mobileViewport.addEventListener('change', syncViewport);
  window.addEventListener('keydown', handleGlobalKeydown);
  document.addEventListener('mousedown', handleDocumentPointerDown);
  await refreshSession();
  if (!appStore.session.authenticated && route.name !== 'login') {
    await router.replace({ name: 'login' });
  } else if (appStore.session.authenticated && route.name === 'login') {
    await router.replace(
      appStore.session.teams.length > 0 || !isPlatformAdmin.value
        ? { name: 'home' }
        : { name: 'admin' },
    );
  } else if (appStore.session.authenticated && route.meta.adminOnly && !isPlatformAdmin.value) {
    await router.replace({ name: 'home' });
  }
});

onBeforeUnmount(() => {
  mobileViewport.removeEventListener('change', syncViewport);
  window.removeEventListener('keydown', handleGlobalKeydown);
  document.removeEventListener('mousedown', handleDocumentPointerDown);
});
</script>

<template>
  <div v-if="appStore.loading" class="auth-page">
    <div style="color: var(--hui-muted)">正在加载 {{ appStore.branding.systemName }}…</div>
  </div>

  <router-view v-else-if="!appStore.session.authenticated" />

  <div v-else class="app-shell" :class="{ 'is-expanded': !appStore.compactSidebar }">
    <!-- 桌面紧凑图标栏 -->
    <aside class="lf-sidebar lf-rail-desktop" :inert="!appStore.compactSidebar" aria-label="工作空间导航">
      <nav class="lf-nav-list">
        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: isDirectoryRoute && route.name !== 'stars' && route.name !== 'recent' }"
          aria-label="服务导航"
          @click="goNav('home')"
        >
          <Icon name="House" :size="19" />
        </button>

        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'stars' }"
          aria-label="我的收藏"
          @click="goNav('stars')"
        >
          <Icon name="Star" :size="19" />
        </button>

        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'recent' }"
          aria-label="最近访问"
          @click="goNav('recent')"
        >
          <Icon name="History" :size="19" />
        </button>

        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'workspaces' }"
          aria-label="场景工作空间"
          @click="goNav('workspaces')"
        >
          <Icon name="LayoutDashboard" :size="19" />
        </button>

        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'health' }"
          aria-label="健康与故障中心"
          @click="goNav('health')"
        >
          <Icon name="Activity" :size="19" />
          <span v-if="appStore.openIncidentCount > 0" class="lf-nav-badge is-danger">
            {{ appStore.openIncidentCount }}
          </span>
        </button>

        <hr class="lf-nav-sep" />

        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'vault' }"
          aria-label="凭据中心"
          @click="goNav('vault')"
        >
          <Icon name="KeyRound" :size="19" />
          <span v-if="appStore.expiringCount > 0" class="lf-nav-badge">
            {{ appStore.expiringCount }}
          </span>
        </button>

        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'team' }"
          aria-label="团队授权"
          @click="goNav('team')"
        >
          <Icon name="UsersRound" :size="19" />
        </button>

        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'mcp' }"
          aria-label="MCP 接入"
          @click="goNav('mcp')"
        >
          <Icon name="SiModelcontextprotocol" :size="19" />
          <span v-if="appStore.pendingProposalCount > 0" class="lf-nav-badge">
            {{ appStore.pendingProposalCount }}
          </span>
        </button>

        <button
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'audit' }"
          aria-label="操作审计"
          @click="goNav('audit')"
        >
          <Icon name="ScrollText" :size="19" />
        </button>
      </nav>

      <div class="lf-footer">
        <button
          type="button"
          class="lf-nav-item"
          aria-label="展开侧栏"
          @click="handleSetSidebarCompact(false)"
        >
          <Icon name="PanelLeftOpen" :size="18" />
        </button>

        <button
          v-if="isPlatformAdmin"
          type="button"
          class="lf-nav-item"
          :class="{ active: route.name === 'admin' }"
          aria-label="系统管理"
          @click="goNav('admin')"
        >
          <Icon name="Settings" :size="18" />
        </button>

        <button
          ref="railUserBtnRef"
          type="button"
          class="lf-user-btn"
          :title="appStore.session.user?.displayName"
          :aria-label="appStore.session.user?.displayName || '当前账号'"
          :aria-expanded="userMenuAnchor === 'rail'"
          @click="toggleUserMenu('rail')"
        >
          <span class="lf-user-avatar">
            {{ appStore.session.user?.displayName?.[0] }}
          </span>
        </button>
      </div>
    </aside>

    <!-- 展开时为正文保留空间，切换菜单、分组或操作正文均不会自动收起。 -->
    <Transition name="lf-sidebar-card">
      <aside
        v-if="!appStore.compactSidebar"
        class="lf-sidebar lf-sidebar-expanded"
        aria-label="展开的工作空间导航"
      >
        <div class="lf-brand" :title="appStore.branding.systemName">
          <Icon name="Pharos" :size="22" />
          <span>{{ appStore.branding.systemName }}</span>
        </div>

        <nav class="lf-nav-list">
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: isDirectoryRoute && route.name !== 'stars' && route.name !== 'recent' }"
            @click="goNav('home')"
          >
            <Icon name="House" :size="19" />
            <span class="lf-nav-label">服务导航</span>
          </button>

          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'stars' }"
            @click="goNav('stars')"
          >
            <Icon name="Star" :size="19" />
            <span class="lf-nav-label">我的收藏</span>
          </button>

          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'recent' }"
            @click="goNav('recent')"
          >
            <Icon name="History" :size="19" />
            <span class="lf-nav-label">最近访问</span>
          </button>

          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'workspaces' }"
            @click="goNav('workspaces')"
          >
            <Icon name="LayoutDashboard" :size="19" />
            <span class="lf-nav-label">工作空间</span>
          </button>

          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'health' }"
            @click="goNav('health')"
          >
            <Icon name="Activity" :size="19" />
            <span class="lf-nav-label">健康与故障</span>
            <span v-if="appStore.openIncidentCount > 0" class="lf-nav-badge is-danger">
              {{ appStore.openIncidentCount }}
            </span>
          </button>

          <hr class="lf-nav-sep" />

          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'vault' }"
            @click="goNav('vault')"
          >
            <Icon name="KeyRound" :size="19" />
            <span class="lf-nav-label">凭据中心</span>
            <span v-if="appStore.expiringCount > 0" class="lf-nav-badge">
              {{ appStore.expiringCount }}
            </span>
          </button>

          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'team' }"
            @click="goNav('team')"
          >
            <Icon name="UsersRound" :size="19" />
            <span class="lf-nav-label">团队授权</span>
          </button>

          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'mcp' }"
            @click="goNav('mcp')"
          >
            <Icon name="SiModelcontextprotocol" :size="19" />
            <span class="lf-nav-label">MCP 接入</span>
            <span v-if="appStore.pendingProposalCount > 0" class="lf-nav-badge">
              {{ appStore.pendingProposalCount }}
            </span>
          </button>

          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'audit' }"
            @click="goNav('audit')"
          >
            <Icon name="ScrollText" :size="19" />
            <span class="lf-nav-label">操作审计</span>
          </button>
        </nav>

        <div class="lf-side-groups">
          <div class="lf-side-groups-head">
            <h4>服务分组</h4>
            <button
              v-if="canEditDirectory"
              type="button"
              class="lf-side-groups-manage"
              title="新增、编辑或删除服务分组"
              @click="appStore.groupManagerModalOpen = true"
            >
              <Icon name="SlidersHorizontal" :size="12" />管理
            </button>
          </div>
          <button
            v-for="g in appStore.serviceGroups"
            :key="g.id"
            type="button"
            class="lf-nav-item"
            :style="{ height: '34px', '--sweep-tint': g.color }"
            :class="{ active: activeGroup === g.name && route.name === 'home' }"
            @click="selectSidebarGroup(g.name)"
          >
            <i class="dot" :style="{ background: g.color }" />
            <span class="lf-nav-label">{{ g.name }}</span>
          </button>
        </div>

        <div class="lf-footer">
          <button
            type="button"
            class="lf-nav-item"
            aria-label="收起侧栏"
            @click="handleSetSidebarCompact(true)"
          >
            <Icon name="PanelLeftClose" :size="18" />
            <span class="lf-nav-label">收起侧栏</span>
          </button>

          <button
            v-if="isPlatformAdmin"
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'admin' }"
            @click="goNav('admin')"
          >
            <Icon name="Settings" :size="18" />
            <span class="lf-nav-label">系统管理</span>
          </button>

          <button
            ref="sidebarUserBtnRef"
            type="button"
            class="lf-user-btn"
            :title="appStore.session.user?.displayName"
            :aria-expanded="userMenuAnchor === 'sidebar'"
            @click="toggleUserMenu('sidebar')"
          >
            <span class="lf-user-avatar">
              {{ appStore.session.user?.displayName?.[0] }}
            </span>
            <span class="lf-user-meta">
              <b style="display: block; font-size: 13px; color: var(--hui-text)">
                {{ appStore.session.user?.displayName }}
              </b>
              <small style="display: block">
                {{ appStore.session.user?.jobTitle || appStore.session.user?.username }}
              </small>
            </span>
          </button>
        </div>
      </aside>
    </Transition>

    <!-- Sidebar bottom-left anchored user popover (pops beside the clicked sidebar avatar) -->
    <Transition name="hui-pop-side">
      <div
        v-if="userMenuAnchor === 'rail' || userMenuAnchor === 'sidebar'"
        ref="sidebarUserMenuRef"
        class="dropdown-menu dropdown-menu-sidebar"
        :class="{ 'is-expanded': userMenuAnchor === 'sidebar' }"
        role="menu"
      >
        <template v-if="userMenuAnchor === 'rail'">
          <div class="dropdown-user-head">
            <b>{{ appStore.session.user?.displayName }}</b>
            <small>{{ appStore.session.user?.jobTitle || appStore.session.user?.username }}</small>
          </div>
          <hr />
        </template>
        <button
          type="button"
          @click="
            closeUserMenu();
            appStore.changePasswordModalOpen = true;
          "
        >
          <Icon name="LockKeyhole" :size="15" />修改密码
        </button>
        <button
          type="button"
          @click="
            closeUserMenu();
            appStore.totpModalOpen = true;
          "
        >
          <Icon name="ShieldCheck" :size="15" />
          {{ appStore.session.user?.totpEnabled ? '重新绑定离线 TOTP' : '绑定离线 TOTP' }}
        </button>
        <hr />
        <button type="button" class="danger-link" @click="handleLogout">
          <Icon name="Power" :size="15" />退出登录
        </button>
      </div>
    </Transition>

    <!-- Mobile Slide-Over Navigation Drawer (<= 820px) -->
    <Transition name="lf-veil-fade">
      <div
        v-if="appStore.mobileMenuOpen"
        class="mobile-veil"
        @click="appStore.mobileMenuOpen = false"
      />
    </Transition>
    <Transition name="lf-mobile-drawer">
      <aside
        v-if="appStore.mobileMenuOpen"
        ref="mobileDrawerRef"
        class="lf-sidebar lf-mobile-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="移动端导航菜单"
      >
        <div class="lf-brand" :title="appStore.branding.systemName">
          <Icon name="Pharos" :size="22" />
          <span>{{ appStore.branding.systemName }}</span>
          <button
            type="button"
            class="hui-icon-btn"
            style="margin-left: auto"
            aria-label="关闭导航菜单"
            @click="appStore.mobileMenuOpen = false"
          >
            <Icon name="X" :size="17" />
          </button>
        </div>

        <nav class="lf-nav-list">
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: isDirectoryRoute && route.name !== 'stars' && route.name !== 'recent' }"
            @click="goNav('home')"
          >
            <Icon name="House" :size="19" />
            <span class="lf-nav-label">服务导航</span>
          </button>
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'stars' }"
            @click="goNav('stars')"
          >
            <Icon name="Star" :size="19" />
            <span class="lf-nav-label">我的收藏</span>
          </button>
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'recent' }"
            @click="goNav('recent')"
          >
            <Icon name="History" :size="19" />
            <span class="lf-nav-label">最近访问</span>
          </button>
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'workspaces' }"
            @click="goNav('workspaces')"
          >
            <Icon name="LayoutDashboard" :size="19" />
            <span class="lf-nav-label">工作空间</span>
          </button>
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'health' }"
            @click="goNav('health')"
          >
            <Icon name="Activity" :size="19" />
            <span class="lf-nav-label">健康与故障</span>
            <span v-if="appStore.openIncidentCount > 0" class="lf-nav-badge is-danger">
              {{ appStore.openIncidentCount }}
            </span>
          </button>
          <hr class="lf-nav-sep" />
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'vault' }"
            @click="goNav('vault')"
          >
            <Icon name="KeyRound" :size="19" />
            <span class="lf-nav-label">凭据中心</span>
            <span v-if="appStore.expiringCount > 0" class="lf-nav-badge">
              {{ appStore.expiringCount }}
            </span>
          </button>
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'team' }"
            @click="goNav('team')"
          >
            <Icon name="UsersRound" :size="19" />
            <span class="lf-nav-label">团队授权</span>
          </button>
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'mcp' }"
            @click="goNav('mcp')"
          >
            <Icon name="SiModelcontextprotocol" :size="19" />
            <span class="lf-nav-label">MCP 接入</span>
            <span v-if="appStore.pendingProposalCount > 0" class="lf-nav-badge">
              {{ appStore.pendingProposalCount }}
            </span>
          </button>
          <button
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'audit' }"
            @click="goNav('audit')"
          >
            <Icon name="ScrollText" :size="19" />
            <span class="lf-nav-label">操作审计</span>
          </button>
        </nav>

        <div class="lf-side-groups">
          <div class="lf-side-groups-head">
            <h4>服务分组</h4>
            <button
              v-if="canEditDirectory"
              type="button"
              class="lf-side-groups-manage"
              title="新增、编辑或删除服务分组"
              @click="
                appStore.mobileMenuOpen = false;
                appStore.groupManagerModalOpen = true;
              "
            >
              <Icon name="SlidersHorizontal" :size="12" />管理
            </button>
          </div>
          <button
            v-for="g in appStore.serviceGroups"
            :key="g.id"
            type="button"
            class="lf-nav-item"
            :style="{ height: '34px', '--sweep-tint': g.color }"
            :class="{ active: activeGroup === g.name && route.name === 'home' }"
            @click="selectSidebarGroup(g.name)"
          >
            <i class="dot" :style="{ background: g.color }" />
            <span class="lf-nav-label">{{ g.name }}</span>
          </button>
        </div>

        <div class="lf-footer">
          <button
            type="button"
            class="lf-nav-item"
            @click="
              appStore.mobileMenuOpen = false;
              appStore.changePasswordModalOpen = true;
            "
          >
            <Icon name="LockKeyhole" :size="18" />
            <span class="lf-nav-label">修改密码</span>
          </button>
          <button
            type="button"
            class="lf-nav-item"
            @click="toggleTheme"
          >
            <Icon :name="appStore.theme === 'dark' ? 'Sun' : 'Moon'" :size="18" />
            <span class="lf-nav-label">{{ appStore.theme === 'dark' ? '切换浅色主题' : '切换深色主题' }}</span>
          </button>
          <button
            v-if="isPlatformAdmin"
            type="button"
            class="lf-nav-item"
            :class="{ active: route.name === 'admin' }"
            @click="goNav('admin')"
          >
            <Icon name="Settings" :size="18" />
            <span class="lf-nav-label">系统管理</span>
          </button>
          <button type="button" class="lf-nav-item" style="color: var(--hui-error)" @click="handleLogout">
            <Icon name="Power" :size="18" />
            <span class="lf-nav-label">退出登录</span>
          </button>
        </div>
      </aside>
    </Transition>

    <div class="lf-main" @pointermove.passive="trackCardPointer">
      <!-- LoopForge 56px Frosted Topbar (topbar-harness.css) -->
      <header class="lf-topbar">
        <div class="lf-topbar-inner">
          <button
            type="button"
            class="hui-icon-btn mobile-menu-btn"
            aria-label="打开导航菜单"
            @click="appStore.mobileMenuOpen = !appStore.mobileMenuOpen"
          >
            <Icon name="Menu" :size="18" />
          </button>

          <button
            type="button"
            class="command-trigger"
            title="智能命令搜索（Ctrl 或 ⌘ + K）"
            aria-label="智能命令搜索"
            @click="appStore.searchOpen = true"
          >
            <Icon name="Search" :size="15" />
            <span>搜索服务、拼音或输入 &gt; 执行命令</span>
            <kbd>⌘K</kbd>
          </button>

          <div class="push" />

          <HuiSelect
            v-if="teamOptions.length"
            :model-value="appStore.activeTeamId"
            :options="teamOptions"
            topbar
            @update:model-value="handleSelectTeam"
          />

          <NotificationBell />

          <button
            type="button"
            class="hui-icon-btn lf-topbar-theme"
            :title="appStore.theme === 'dark' ? '切换浅色主题' : '切换深色主题'"
            :aria-label="appStore.theme === 'dark' ? '切换浅色主题' : '切换深色主题'"
            @click="toggleTheme"
          >
            <Icon :name="appStore.theme === 'dark' ? 'Sun' : 'Moon'" :size="17" />
          </button>

          <div ref="userDropdownRef" class="dropdown">
            <button
              type="button"
              class="btn lf-topbar-user-btn"
              :aria-label="`当前用户：${appStore.session.user?.displayName || ''}`"
              :aria-expanded="userMenuAnchor === 'topbar'"
              @click="toggleUserMenu('topbar')"
            >
              <span class="lf-topbar-user-avatar">
                {{ appStore.session.user?.displayName?.[0] }}
              </span>
              <span class="lf-topbar-user-name">{{ appStore.session.user?.displayName }}</span>
              <Icon name="ChevronDown" :size="14" class="lf-topbar-user-caret" style="color: var(--hui-tertiary)" />
            </button>
            <Transition name="hui-pop">
              <div v-if="userMenuAnchor === 'topbar'" class="dropdown-menu">
                <button
                  type="button"
                  class="lf-mobile-only-item"
                  @click="
                    closeUserMenu();
                    toggleTheme();
                  "
                >
                  <Icon :name="appStore.theme === 'dark' ? 'Sun' : 'Moon'" :size="15" />
                  {{ appStore.theme === 'dark' ? '切换浅色主题' : '切换深色主题' }}
                </button>
                <button
                  type="button"
                  @click="
                    closeUserMenu();
                    appStore.changePasswordModalOpen = true;
                  "
                >
                  <Icon name="LockKeyhole" :size="15" />修改密码
                </button>
                <button
                  type="button"
                  @click="
                    closeUserMenu();
                    appStore.totpModalOpen = true;
                  "
                >
                  <Icon name="ShieldCheck" :size="15" />
                  {{ appStore.session.user?.totpEnabled ? '重新绑定离线 TOTP' : '绑定离线 TOTP' }}
                </button>
                <button
                  v-if="isPlatformAdmin"
                  type="button"
                  class="lf-mobile-only-item"
                  @click="
                    closeUserMenu();
                    router.push({ name: 'admin' });
                  "
                >
                  <Icon name="Settings" :size="15" />系统管理
                </button>
                <hr />
                <button type="button" class="danger-link" @click="handleLogout">
                  <Icon name="Power" :size="15" />退出登录
                </button>
              </div>
            </Transition>
          </div>
        </div>
      </header>

      <main class="lf-page">
        <div
          v-if="appStore.session.user?.totpRequired && !appStore.session.user.totpEnabled"
          class="alert"
        >
          <Icon name="ShieldAlert" :size="18" />
          <span>你的角色或凭据授权要求先绑定离线动态口令（TOTP），绑定完成前管理与取用权限保持未激活状态。</span>
          <div class="push" />
          <button type="button" class="btn primary sm" @click="appStore.totpModalOpen = true">
            立即绑定 TOTP
          </button>
        </div>

        <div v-if="!appStore.activeTeamId && route.name !== 'admin'" class="empty sheet">
          <Icon name="UsersRound" :size="32" />
          <b>尚未加入任何团队</b>
          <span>
            {{
              isPlatformAdmin
                ? '你可以前往系统管理初始化团队，或等待团队授权负责人添加你为成员。'
                : '请联系团队授权负责人将你的平台账号加入对应团队。'
            }}
          </span>
        </div>
        <router-view v-else v-slot="{ Component, route: viewRoute }">
          <Transition name="hui-page" mode="out-in">
            <component
              :is="Component"
              :key="
                ['home', 'stars', 'recent'].includes(String(viewRoute.name))
                  ? 'directory'
                  : viewRoute.name === 'service-detail'
                    ? `service-detail:${String(viewRoute.params.serviceId)}`
                    : String(viewRoute.name)
              "
            />
          </Transition>
        </router-view>
      </main>
    </div>

    <SearchModal />
    <StepUpModal />
    <TotpModal />
    <ChangePasswordModal />
    <ServiceGroupManagerModal />
    <HuiConfirmModal />
  </div>

  <Transition name="hui-welcome">
    <aside
      v-if="appStore.welcomeBanner.visible"
      :key="appStore.welcomeBanner.seq"
      class="welcome-card"
      :class="{ 'is-paused': appStore.welcomeBanner.paused }"
      role="status"
      aria-live="polite"
      @mouseenter="pauseWelcomeBanner"
      @mouseleave="resumeWelcomeBanner"
    >
      <span
        class="avatar welcome-card-avatar"
        :style="{ '--person': appStore.welcomeBanner.avatarColor }"
      >
        {{ appStore.welcomeBanner.avatarText }}
      </span>
      <div class="welcome-card-body">
        <div class="welcome-card-head">
          <strong>{{ appStore.welcomeBanner.title }}</strong>
          <span class="welcome-card-pill">已登录</span>
        </div>
        <p>{{ appStore.welcomeBanner.subtitle }}</p>
      </div>
      <button
        type="button"
        class="welcome-card-close"
        aria-label="关闭欢迎提示"
        @click="dismissWelcomeBanner"
      >
        <Icon name="X" :size="15" />
      </button>
      <span
        class="welcome-card-progress"
        :style="{ animationDuration: `${appStore.welcomeBanner.durationMs}ms` }"
        aria-hidden="true"
      />
    </aside>
  </Transition>

  <Transition name="hui-toast">
    <div v-if="appStore.toastVisible" class="toast" role="status" aria-live="polite">
      {{ appStore.toastMessage }}
    </div>
  </Transition>
</template>
