import { createRouter, createWebHistory } from 'vue-router';
import { appStore } from './stores/session';
import AdminView from './views/AdminView.vue';
import AuditView from './views/AuditView.vue';
import AuthView from './views/AuthView.vue';
import DirectoryView from './views/DirectoryView.vue';
import HealthCenterView from './views/HealthCenterView.vue';
import McpView from './views/McpView.vue';
import ServiceDetailView from './views/ServiceDetailView.vue';
import TeamView from './views/TeamView.vue';
import VaultView from './views/VaultView.vue';
import WorkspacesView from './views/WorkspacesView.vue';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/login', name: 'login', component: AuthView, meta: { public: true } },
    { path: '/', name: 'home', component: DirectoryView },
    { path: '/stars', name: 'stars', component: DirectoryView },
    { path: '/recent', name: 'recent', component: DirectoryView },
    { path: '/workspaces', name: 'workspaces', component: WorkspacesView },
    { path: '/health', name: 'health', component: HealthCenterView },
    { path: '/services/:serviceId', name: 'service-detail', component: ServiceDetailView },
    { path: '/vault', name: 'vault', component: VaultView },
    { path: '/team', name: 'team', component: TeamView },
    { path: '/mcp', name: 'mcp', component: McpView },
    { path: '/audit', name: 'audit', component: AuditView },
    { path: '/admin', name: 'admin', component: AdminView, meta: { adminOnly: true } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});

router.beforeEach((to) => {
  if (appStore.loading) return true;
  if (!to.meta.public && !appStore.session.authenticated) {
    return { name: 'login' };
  }
  if (to.meta.public && appStore.session.authenticated) {
    return appStore.session.teams.length > 0 ? { name: 'home' } : { name: 'admin' };
  }
  if (to.meta.adminOnly && !appStore.session.user?.isPlatformAdmin) {
    return { name: 'home' };
  }
  return true;
});
