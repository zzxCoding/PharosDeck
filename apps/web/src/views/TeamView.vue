<script setup lang="ts">
import type {
  CredentialSummaryDto,
  GrantAction,
  GrantDto,
  HandoverChecklistDto,
  ServiceAccessMode,
  ServiceSummaryDto,
  TeamMemberDto,
  TeamRole,
} from '@service-router/contracts';
import { CREDENTIAL_KIND_LABELS } from '@service-router/contracts';
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { apiRequest } from '../api/client';
import HuiBadge from '../components/HuiBadge.vue';
import HuiPagination from '../components/HuiPagination.vue';
import Icon from '../components/Icon.vue';
import SlidingTabs from '../components/SlidingTabs.vue';
import {
  activeTeam,
  appStore,
  canEditDirectory,
  clearAllTeamDirectoryCache,
  envBadgeTone,
  formatDate,
  getGroupColor,
  isAuditor,
  isGrantManager,
  requestConfirm,
  requestStepUp,
  showToast,
} from '../stores/session';
import { useDialogLayer } from '../utils/dialog-layer';

const ROLE_LABELS: Record<TeamRole, string> = {
  member: '团队成员',
  directory_maintainer: '目录维护者',
  grant_manager: '授权负责人',
  auditor: '审计员',
};

const route = useRoute();
const activeTab = ref<'members' | 'handovers'>('members');

watch(
  () => route.query.tab,
  (val) => {
    if (val === 'handovers' && (isGrantManager.value || isAuditor.value)) {
      activeTab.value = 'handovers';
    } else if (val === 'members') {
      activeTab.value = 'members';
    }
  },
  { immediate: true },
);
const members = ref<TeamMemberDto[]>([]);
const memberPage = ref(1);
const memberPageSize = ref(15);
const teamServices = ref<ServiceSummaryDto[]>([]);
const credentials = ref<CredentialSummaryDto[]>([]);
const grants = ref<GrantDto[]>([]);
const handovers = ref<HandoverChecklistDto[]>([]);
const candidateUsers = ref<
  Array<{ userId: string; username: string; displayName: string; jobTitle: string }>
>([]);

const teamQ = ref('');
const selectedMembershipId = ref('');
let teamLoadSeq = 0;

const grantModalOpen = ref(false);
const grantModalRef = ref<HTMLElement | null>(null);
const grantTargetMember = ref<TeamMemberDto | null>(null);
const grantCredSearch = ref('');
const grantForm = ref({
  credentialIds: [] as string[],
  action: 'reveal' as GrantAction,
  durationDays: '1',
});
const grantSubmitting = ref(false);
const grantError = ref('');

const serviceAccessModalOpen = ref(false);
const serviceAccessModalRef = ref<HTMLElement | null>(null);
const serviceAccessTargetMember = ref<TeamMemberDto | null>(null);
const serviceAccessSearch = ref('');
const serviceAccessGroup = ref('');
const serviceAccessForm = ref<{ mode: ServiceAccessMode; serviceIds: string[] }>({
  mode: 'all',
  serviceIds: [],
});
const serviceAccessSubmitting = ref(false);
const serviceAccessError = ref('');

const addMemberOpen = ref(false);
const addMemberModalRef = ref<HTMLElement | null>(null);
const addMemberSvcSearch = ref('');
const addMemberForm = ref<{
  userId: string;
  roles: TeamRole[];
  serviceAccessMode: ServiceAccessMode;
  serviceIds: string[];
}>({
  userId: '',
  roles: ['member'],
  serviceAccessMode: 'all',
  serviceIds: [],
});
const addMemberError = ref('');

const editRolesOpen = ref(false);
const editRolesModalRef = ref<HTMLElement | null>(null);
const editRolesTargetMember = ref<TeamMemberDto | null>(null);
const editRolesList = ref<TeamRole[]>(['member']);

useDialogLayer(grantModalOpen, grantModalRef, () => {
  grantModalOpen.value = false;
  grantTargetMember.value = null;
});
useDialogLayer(serviceAccessModalOpen, serviceAccessModalRef, () => {
  serviceAccessModalOpen.value = false;
  serviceAccessTargetMember.value = null;
});
useDialogLayer(addMemberOpen, addMemberModalRef, () => {
  addMemberOpen.value = false;
});
useDialogLayer(editRolesOpen, editRolesModalRef, () => {
  editRolesOpen.value = false;
  editRolesTargetMember.value = null;
});

const teamTabs = computed(() => [
  { value: 'members', label: '成员与权限授权', count: members.value.length },
  {
    value: 'handovers',
    label: '离组交接清单',
    count: handovers.value.filter((h) => h.status === 'open').length,
  },
]);

function isMemberManager(m: TeamMemberDto | null | undefined): boolean {
  if (!m) return false;
  return m.roles.includes('grant_manager') || m.roles.includes('directory_maintainer');
}

async function loadAll() {
  if (!appStore.activeTeamId) return;
  const tid = appStore.activeTeamId;
  const seq = ++teamLoadSeq;
  const [memRes, svcRes, credRes, grantRes] = await Promise.all([
    apiRequest<{ members: TeamMemberDto[] }>(`/api/teams/${tid}/members`),
    apiRequest<{ services: ServiceSummaryDto[] }>(`/api/teams/${tid}/services`).catch(() => ({
      services: [],
    })),
    apiRequest<{ credentials: CredentialSummaryDto[] }>(`/api/teams/${tid}/credentials`).catch(
      () => ({ credentials: [] }),
    ),
    apiRequest<{ grants: GrantDto[] }>(`/api/teams/${tid}/grants`).catch(() => ({ grants: [] })),
  ]);
  if (seq !== teamLoadSeq || appStore.activeTeamId !== tid) return;
  members.value = memRes.members;
  teamServices.value = svcRes.services;
  credentials.value = credRes.credentials;
  grants.value = grantRes.grants;

  if (!teamQ.value.trim() && !members.value.some((m) => m.membershipId === selectedMembershipId.value)) {
    const firstOther = members.value.find((m) => m.userId !== appStore.session.user?.id);
    selectedMembershipId.value =
      (canEditDirectory.value ? firstOther?.membershipId : activeTeam.value?.membershipId) ??
      members.value[0]?.membershipId ??
      '';
  }

  if (isGrantManager.value || isAuditor.value) {
    const hRes = await apiRequest<{ handovers: HandoverChecklistDto[] }>(
      `/api/teams/${tid}/handovers`,
    ).catch(() => ({ handovers: [] }));
    if (seq !== teamLoadSeq || appStore.activeTeamId !== tid) return;
    handovers.value = hRes.handovers;
  } else {
    handovers.value = [];
  }
}

watch(
  () => appStore.activeTeamId,
  () => {
    teamQ.value = '';
    selectedMembershipId.value = '';
    grantModalOpen.value = false;
    grantTargetMember.value = null;
    serviceAccessModalOpen.value = false;
    serviceAccessTargetMember.value = null;
    editRolesOpen.value = false;
    editRolesTargetMember.value = null;
    members.value = [];
    teamServices.value = [];
    credentials.value = [];
    grants.value = [];
    handovers.value = [];
    void loadAll();
  },
  { immediate: true },
);

const filteredMembers = computed(() => {
  const q = teamQ.value.trim().toLowerCase();
  return members.value.filter(
    (m) =>
      !q ||
      [m.displayName, m.username, m.jobTitle, ...m.roles.map((r) => ROLE_LABELS[r])]
        .join(' ')
        .toLowerCase()
        .includes(q),
  );
});

// Clear selection immediately whenever filtering excludes the previously selected member (prevents misgranting!)
watch(filteredMembers, (list) => {
  if (
    selectedMembershipId.value &&
    !list.some((m) => m.membershipId === selectedMembershipId.value)
  ) {
    selectedMembershipId.value = '';
  }
});

// Selected member is strictly constrained to currently visible filteredMembers
const selectedMember = computed(
  () => filteredMembers.value.find((m) => m.membershipId === selectedMembershipId.value) ?? null,
);

const filteredGrantCredentials = computed(() => {
  const q = grantCredSearch.value.trim().toLowerCase();
  if (!q) return credentials.value;
  return credentials.value.filter((c) =>
    `${c.name} ${c.envName} ${CREDENTIAL_KIND_LABELS[c.kind] ?? c.kind} ${c.purpose}`
      .toLowerCase()
      .includes(q),
  );
});

const existingGrantKeySet = computed(() => {
  const target = grantTargetMember.value;
  if (!target) return new Set<string>();
  return new Set(
    grants.value
      .filter((g) => g.membershipId === target.membershipId && !g.revokedAt)
      .map((g) => `${g.credentialId}:${g.action}`),
  );
});

function toggleGrantCredential(credId: string) {
  const idx = grantForm.value.credentialIds.indexOf(credId);
  if (idx >= 0) {
    grantForm.value.credentialIds.splice(idx, 1);
  } else {
    grantForm.value.credentialIds.push(credId);
  }
}

function selectAllFilteredCredentials() {
  const next = new Set(grantForm.value.credentialIds);
  for (const c of filteredGrantCredentials.value) {
    next.add(c.id);
  }
  grantForm.value.credentialIds = Array.from(next);
}

function clearSelectedCredentials() {
  grantForm.value.credentialIds = [];
}

const isSelectedSelf = computed(
  () => Boolean(selectedMember.value && selectedMember.value.userId === appStore.session.user?.id),
);

const isSelectedManager = computed(() => isMemberManager(selectedMember.value));

const pagedMembers = computed(() => {
  const maxPage = Math.max(1, Math.ceil(filteredMembers.value.length / memberPageSize.value));
  const safe = Math.min(memberPage.value, maxPage);
  const start = (safe - 1) * memberPageSize.value;
  return filteredMembers.value.slice(start, start + memberPageSize.value);
});

watch(
  () => [appStore.activeTeamId, teamQ.value],
  () => {
    memberPage.value = 1;
  },
);

const serviceById = computed(() => {
  const map = new Map<string, ServiceSummaryDto>();
  for (const s of teamServices.value) map.set(s.id, s);
  return map;
});

const selectedMemberAllowedServices = computed(() => {
  if (!selectedMember.value) return [];
  return selectedMember.value.allowedServiceIds
    .map((id) => serviceById.value.get(id))
    .filter((s): s is ServiceSummaryDto => Boolean(s));
});

const availableServiceGroups = computed(() => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of appStore.serviceGroups) {
    if (teamServices.value.some((s) => s.groupName === g.name) && !seen.has(g.name)) {
      seen.add(g.name);
      out.push(g.name);
    }
  }
  for (const s of teamServices.value) {
    if (!seen.has(s.groupName)) {
      seen.add(s.groupName);
      out.push(s.groupName);
    }
  }
  return out;
});

function filterServicesList(query: string, groupName = ''): ServiceSummaryDto[] {
  const q = query.trim().toLowerCase();
  return teamServices.value.filter((s) => {
    if (groupName && s.groupName !== groupName) return false;
    if (!q) return true;
    const hosts = s.environments.map((e) => e.primaryEntry?.host ?? '').join(' ');
    const envs = s.environments.map((e) => e.envName).join(' ');
    return `${s.name} ${s.groupName} ${s.description} ${s.aliases.join(' ')} ${s.tags.join(' ')} ${hosts} ${envs}`
      .toLowerCase()
      .includes(q);
  });
}

const filteredAccessServices = computed(() =>
  filterServicesList(serviceAccessSearch.value, serviceAccessGroup.value),
);

const filteredAddMemberServices = computed(() => filterServicesList(addMemberSvcSearch.value));

function toggleServiceAccessId(serviceId: string) {
  const idx = serviceAccessForm.value.serviceIds.indexOf(serviceId);
  if (idx >= 0) serviceAccessForm.value.serviceIds.splice(idx, 1);
  else serviceAccessForm.value.serviceIds.push(serviceId);
}

function selectAllFilteredAccessServices() {
  const next = new Set(serviceAccessForm.value.serviceIds);
  for (const s of filteredAccessServices.value) next.add(s.id);
  serviceAccessForm.value.serviceIds = Array.from(next);
}

function clearSelectedAccessServices() {
  serviceAccessForm.value.serviceIds = [];
}

function toggleAddMemberServiceId(serviceId: string) {
  const idx = addMemberForm.value.serviceIds.indexOf(serviceId);
  if (idx >= 0) addMemberForm.value.serviceIds.splice(idx, 1);
  else addMemberForm.value.serviceIds.push(serviceId);
}

function selectAllAddMemberServices() {
  const next = new Set(addMemberForm.value.serviceIds);
  for (const s of filteredAddMemberServices.value) next.add(s.id);
  addMemberForm.value.serviceIds = Array.from(next);
}

function openServiceAccessModal() {
  if (!selectedMember.value || isMemberManager(selectedMember.value)) return;
  serviceAccessError.value = '';
  serviceAccessSearch.value = '';
  serviceAccessGroup.value = '';
  // 锁定打开弹窗时的目标成员快照，防止搜索变更引发误配置
  serviceAccessTargetMember.value = { ...selectedMember.value };
  serviceAccessForm.value = {
    mode: selectedMember.value.serviceAccessMode,
    serviceIds: [...selectedMember.value.allowedServiceIds],
  };
  serviceAccessModalOpen.value = true;
}

async function submitServiceAccess() {
  const target = serviceAccessTargetMember.value;
  if (!target || !appStore.activeTeamId) return;
  const ok = await requestStepUp(`修改 ${target.displayName} 的可访问服务前请完成二次验证`);
  if (!ok) return;
  serviceAccessError.value = '';
  serviceAccessSubmitting.value = true;
  try {
    const payload = {
      mode: serviceAccessForm.value.mode,
      serviceIds:
        serviceAccessForm.value.mode === 'selected' ? serviceAccessForm.value.serviceIds : [],
    };
    await apiRequest(
      `/api/teams/${appStore.activeTeamId}/members/${target.membershipId}/service-access`,
      {
        method: 'PUT',
        body: payload,
      },
    );
    serviceAccessModalOpen.value = false;
    serviceAccessTargetMember.value = null;
    clearAllTeamDirectoryCache();
    showToast(
      payload.mode === 'all'
        ? `已恢复 ${target.displayName} 访问全部团队服务`
        : `已保存 ${target.displayName} 的可访问服务（共 ${payload.serviceIds.length} 个）`,
    );
    await loadAll();
  } catch (err) {
    serviceAccessError.value = err instanceof Error ? err.message : '保存服务访问权限失败';
  } finally {
    serviceAccessSubmitting.value = false;
  }
}

async function removeSingleServiceAccess(svc: ServiceSummaryDto) {
  const target = selectedMember.value;
  if (!target || !appStore.activeTeamId || isMemberManager(target)) return;
  const ok = await requestStepUp(`移除 ${target.displayName} 对「${svc.name}」的访问权前请完成二次验证`);
  if (!ok) return;
  const nextIds = target.allowedServiceIds.filter((id) => id !== svc.id);
  try {
    await apiRequest(
      `/api/teams/${appStore.activeTeamId}/members/${target.membershipId}/service-access`,
      {
        method: 'PUT',
        body: {
          mode: 'selected',
          serviceIds: nextIds,
        },
      },
    );
    clearAllTeamDirectoryCache();
    showToast(`已移除 ${target.displayName} 对「${svc.name}」的访问权`);
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '移除服务访问权失败');
  }
}

const memberGrants = computed(() => {
  if (!selectedMember.value) return [];
  return grants.value.filter((g) => g.membershipId === selectedMember.value!.membershipId);
});

function openGrantModal() {
  if (!selectedMember.value || isSelectedSelf.value) return;
  grantError.value = '';
  grantCredSearch.value = '';
  // Pin recipient identity on modal open and require explicit credential selection (no silent pre-selection)
  grantTargetMember.value = { ...selectedMember.value };
  grantForm.value = {
    credentialIds: [],
    action: 'reveal',
    durationDays: '1',
  };
  grantModalOpen.value = true;
}

async function submitGrant() {
  const target = grantTargetMember.value;
  const selectedIds = grantForm.value.credentialIds;
  if (!target || !selectedIds.length || !appStore.activeTeamId) {
    grantError.value = '请至少勾选一条要授权的凭据';
    return;
  }
  grantError.value = '';
  const selectedNames = credentials.value
    .filter((c) => selectedIds.includes(c.id))
    .map((c) => c.name);
  const summaryLabel =
    selectedNames.length === 1
      ? `「${selectedNames[0]}」`
      : `「${selectedNames[0]}」等 ${selectedIds.length} 条凭据`;
  const ok = await requestStepUp(
    `向「${target.displayName} (${target.username})」授予${summaryLabel}的${grantForm.value.action === 'reveal' ? '取用权' : '更新权'}`,
  );
  if (!ok) return;

  const days = Number(grantForm.value.durationDays);
  const expiresAt = days > 0 ? Date.now() + days * 86_400_000 : null;
  grantSubmitting.value = true;
  try {
    const res = await apiRequest<{ count: number }>(
      `/api/teams/${appStore.activeTeamId}/grants/batch`,
      {
        method: 'POST',
        body: {
          membershipId: target.membershipId,
          credentialIds: selectedIds,
          action: grantForm.value.action,
          expiresAt,
        },
      },
    );
    grantModalOpen.value = false;
    grantTargetMember.value = null;
    showToast(`已向 ${target.displayName} 授予 ${res.count} 条凭据权限`);
    await loadAll();
  } catch (err) {
    grantError.value = err instanceof Error ? err.message : '授权失败';
  } finally {
    grantSubmitting.value = false;
  }
}

async function revokeGrant(g: GrantDto) {
  const ok = await requestStepUp(`撤销 ${g.memberDisplayName} 对「${g.credentialName}」的授权`);
  if (!ok) return;
  try {
    await apiRequest(`/api/grants/${g.id}`, { method: 'DELETE' });
    showToast('授权已撤销');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '撤销失败');
  }
}

async function openAddMember() {
  if (!appStore.activeTeamId) return;
  addMemberError.value = '';
  addMemberSvcSearch.value = '';
  const res = await apiRequest<{ users: typeof candidateUsers.value }>(
    `/api/teams/${appStore.activeTeamId}/candidate-users`,
  );
  candidateUsers.value = res.users;
  addMemberForm.value = {
    userId: res.users[0]?.userId ?? '',
    roles: ['member'],
    serviceAccessMode: 'all',
    serviceIds: [],
  };
  addMemberOpen.value = true;
}

async function submitAddMember() {
  if (!appStore.activeTeamId || !addMemberForm.value.userId) return;
  addMemberError.value = '';
  const ok = await requestStepUp('向当前团队添加新成员');
  if (!ok) return;
  try {
    const body = {
      userId: addMemberForm.value.userId,
      roles: addMemberForm.value.roles,
      serviceAccessMode: addMemberForm.value.serviceAccessMode,
      serviceIds:
        addMemberForm.value.serviceAccessMode === 'selected'
          ? addMemberForm.value.serviceIds
          : [],
    };
    await apiRequest(`/api/teams/${appStore.activeTeamId}/members`, {
      method: 'POST',
      body,
    });
    addMemberOpen.value = false;
    showToast(
      body.serviceAccessMode === 'selected'
        ? `成员已加入团队（仅限 ${body.serviceIds.length} 个指定服务）`
        : '成员已加入团队（全新成员资格，旧授权不复活）',
    );
    await loadAll();
  } catch (err) {
    addMemberError.value = err instanceof Error ? err.message : '添加失败';
  }
}

function openEditRoles() {
  if (!selectedMember.value) return;
  editRolesTargetMember.value = { ...selectedMember.value };
  editRolesList.value = [...selectedMember.value.roles];
  editRolesOpen.value = true;
}

function toggleRole(role: TeamRole) {
  if (role === 'member') return;
  const idx = editRolesList.value.indexOf(role);
  if (idx >= 0) editRolesList.value.splice(idx, 1);
  else editRolesList.value.push(role);
}

async function submitEditRoles() {
  const target = editRolesTargetMember.value;
  if (!appStore.activeTeamId || !target) return;
  const ok = await requestStepUp(`调整 ${target.displayName} 的团队角色`);
  if (!ok) return;
  try {
    await apiRequest(
      `/api/teams/${appStore.activeTeamId}/members/${target.membershipId}/roles`,
      {
        method: 'PUT',
        body: { roles: editRolesList.value },
      },
    );
    editRolesOpen.value = false;
    editRolesTargetMember.value = null;
    showToast('角色已更新，受影响成员需重新登录生效');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '调整角色失败');
  }
}

async function removeSelectedMember() {
  if (!appStore.activeTeamId || !selectedMember.value) return;
  const confirmed = await requestConfirm({
    title: `移出团队成员「${selectedMember.value.displayName}」`,
    message:
      '此操作将立即撤销该成员的全部会话、凭据授权与 MCP 令牌，并自动生成离组交接清单。再次加入不会恢复旧授权。',
    confirmText: '确认移出',
    tone: 'danger',
  });
  if (!confirmed) return;
  const ok = await requestStepUp(`移出团队成员 ${selectedMember.value.displayName}`);
  if (!ok) return;
  try {
    await apiRequest(
      `/api/teams/${appStore.activeTeamId}/members/${selectedMember.value.membershipId}`,
      { method: 'DELETE' },
    );
    showToast('成员已移出，离组交接清单已生成');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '移出失败');
  }
}

async function toggleHandoverCheck(h: HandoverChecklistDto, credId: string) {
  if (!appStore.activeTeamId) return;
  const current = new Set(h.items.filter((i) => i.checked).map((i) => i.credentialId));
  if (current.has(credId)) current.delete(credId);
  else current.add(credId);
  await apiRequest(`/api/teams/${appStore.activeTeamId}/handovers/${h.id}`, {
    method: 'PATCH',
    body: { checkedCredentialIds: Array.from(current), markCompleted: false },
  });
  await loadAll();
}

async function completeHandover(h: HandoverChecklistDto) {
  if (!appStore.activeTeamId) return;
  try {
    await apiRequest(`/api/teams/${appStore.activeTeamId}/handovers/${h.id}`, {
      method: 'PATCH',
      body: {
        checkedCredentialIds: h.items.map((i) => i.credentialId),
        markCompleted: true,
      },
    });
    showToast('离组交接清单已标记完成');
    await loadAll();
  } catch (err) {
    showToast(err instanceof Error ? err.message : '请先逐项确认后再完成');
  }
}
</script>

<template>
  <div>
    <div v-if="isGrantManager || isAuditor" style="margin-bottom: 18px">
      <SlidingTabs
        :model-value="activeTab"
        :items="teamTabs"
        @update:model-value="activeTab = $event as 'members' | 'handovers'"
      />
    </div>

    <div class="pagebar">
      <div>
        <h1>团队授权</h1>
        <p>管理团队成员与角色分工，按成员配置可访问服务范围与凭据权限，并跟踪成员离组后的凭据交接复核。</p>
      </div>
      <div class="row" style="gap: 8px; flex: none">
        <button v-if="isGrantManager" type="button" class="btn primary" @click="openAddMember">
          <Icon name="UserPlus" :size="15" />添加成员
        </button>
      </div>
    </div>

    <section v-if="activeTab === 'members'" class="sheet team">
      <div class="rail">
        <div class="row" style="padding: 4px 8px 12px">
          <h2>团队成员</h2>
          <HuiBadge tone="muted" size="sm">{{ members.length }}</HuiBadge>
        </div>
        <label class="field" style="width: 100%; margin-bottom: 10px">
          <Icon name="Search" :size="15" />
          <input v-model="teamQ" type="search" placeholder="搜索成员或角色" />
        </label>
        <button
          v-for="m in pagedMembers"
          :key="m.membershipId"
          type="button"
          :class="{ chosen: m.membershipId === selectedMembershipId }"
          @click="selectedMembershipId = m.membershipId"
        >
          <span class="avatar" :style="{ '--person': m.avatarColor }">{{ m.displayName[0] }}</span>
          <span class="title-block">
            <b>{{ m.displayName }}{{ m.userId === appStore.session.user?.id ? '（我）' : '' }}</b>
            <small>
              {{ m.jobTitle || m.username }}
              <span
                v-if="
                  (canEditDirectory || m.userId === appStore.session.user?.id) &&
                  !isMemberManager(m) &&
                  m.serviceAccessMode === 'selected'
                "
                class="rail-access-tag"
              >
                · 限 {{ m.allowedServiceIds.length }} 服务
              </span>
            </small>
          </span>
          <Icon name="ChevronRight" :size="15" />
        </button>
        <div v-if="!filteredMembers.length" class="empty" style="min-height: 120px; padding: 16px 8px">
          <Icon name="UsersRound" :size="24" />
          <b>未找到匹配成员</b>
          <span>请修改或清空搜索关键词</span>
        </div>
        <HuiPagination
          v-if="filteredMembers.length > memberPageSize"
          compact
          :page="memberPage"
          :page-size="memberPageSize"
          :total="filteredMembers.length"
          @update:page="memberPage = $event"
        />
      </div>

      <div v-if="selectedMember" class="grant-body">
        <div class="row" style="flex-wrap: wrap; gap: 12px; margin-bottom: 14px">
          <span
            class="avatar"
            :style="{ '--person': selectedMember.avatarColor, width: '44px', height: '44px', fontSize: '18px' }"
          >
            {{ selectedMember.displayName[0] }}
          </span>
          <div>
            <b style="font-size: 17px">{{ selectedMember.displayName }}</b>
            <div class="row" style="gap: 6px; margin-top: 4px; flex-wrap: wrap">
              <HuiBadge
                v-for="r in selectedMember.roles"
                :key="r"
                :tone="r === 'grant_manager' ? 'accent' : r === 'auditor' ? 'info' : 'neutral'"
                size="sm"
              >
                {{ ROLE_LABELS[r] }}
              </HuiBadge>
              <HuiBadge :tone="selectedMember.totpEnabled ? 'success' : 'warn'" size="sm">
                {{ selectedMember.totpEnabled ? 'TOTP 已绑定' : '未绑 TOTP' }}
              </HuiBadge>
            </div>
          </div>
          <div class="push" />
          <button v-if="isGrantManager" type="button" class="btn sm" @click="openEditRoles">
            调整角色
          </button>
          <button
            v-if="isGrantManager && !isSelectedSelf"
            type="button"
            class="btn primary sm"
            @click="openGrantModal"
          >
            <Icon name="Plus" :size="14" />新增授权
          </button>
          <button
            v-if="isGrantManager && !isSelectedSelf"
            type="button"
            class="btn danger-outline sm"
            @click="removeSelectedMember"
          >
            移出团队
          </button>
        </div>

        <div class="explainer">
          <Icon name="ShieldCheck" :size="17" />
          <span>
            {{
              isSelectedSelf
                ? '只能查看自己的服务访问范围与凭据授权。授权负责人不可给自己授予凭据权限，如需变更请联系另一位授权负责人。'
                : '可按成员配置允许访问的服务目录范围；凭据的「取用」与「更新」仍需按条单独授权并可设定到期时间。'
            }}
          </span>
        </div>

        <!-- 可访问服务范围（目录维护者、授权负责人及成员本人可见） -->
        <section v-if="canEditDirectory || isSelectedSelf" class="access-section">
          <div class="row" style="margin-bottom: 10px; flex-wrap: wrap">
            <h2>可访问服务</h2>
            <HuiBadge v-if="isSelectedManager" tone="accent" size="sm">
              管理角色 · 全部服务
            </HuiBadge>
            <HuiBadge
              v-else-if="selectedMember.serviceAccessMode === 'all'"
              tone="success"
              size="sm"
            >
              全部团队服务（{{ teamServices.length }}）
            </HuiBadge>
            <HuiBadge v-else tone="warn" size="sm">
              仅限 {{ selectedMemberAllowedServices.length }} / {{ teamServices.length }} 个服务
            </HuiBadge>
            <div class="push" />
            <button
              v-if="canEditDirectory && !isSelectedManager"
              type="button"
              class="btn sm"
              @click="openServiceAccessModal"
            >
              <Icon name="SlidersHorizontal" :size="14" />配置服务
            </button>
          </div>

          <p v-if="isSelectedManager" class="access-status-note">
            目录维护者与授权负责人自动拥有当前团队全部服务的访问权；如需收窄范围，请先调整其团队角色。
          </p>
          <p v-else-if="selectedMember.serviceAccessMode === 'all'" class="access-status-note">
            当前未限制，该成员可查看并打开团队内全部 {{ teamServices.length }} 个服务（含后续新增服务）。
          </p>
          <div v-else-if="!selectedMemberAllowedServices.length" class="access-status-note is-warn">
            已启用指定服务模式，但尚未勾选任何服务；该成员登录后将看不到任何服务入口，点击「配置服务」添加授权。
          </div>
          <div v-else class="service-access-list">
            <div v-for="svc in selectedMemberAllowedServices" :key="svc.id" class="service-access-row">
              <span class="service-name row">
                <span class="logo sm" :style="{ '--brand': svc.color }">
                  <Icon :name="svc.icon" :size="15" />
                </span>
                <span class="title-block">
                  <b>{{ svc.name }}</b>
                  <small>
                    <span
                      class="grp-dot"
                      :style="{
                        background: getGroupColor(svc.groupName),
                        display: 'inline-block',
                        verticalAlign: 'middle',
                        marginRight: '4px',
                      }"
                    />{{ svc.groupName }}
                    <template v-if="svc.environments[0]?.primaryEntry?.host">
                      · {{ svc.environments[0].primaryEntry.host }}
                    </template>
                  </small>
                </span>
              </span>
              <div class="row" style="gap: 4px; flex-wrap: wrap">
                <HuiBadge
                  v-for="se in svc.environments"
                  :key="se.serviceEnvId"
                  :tone="envBadgeTone(se.envName, se.isProduction)"
                  size="sm"
                >
                  {{ se.envName }}
                </HuiBadge>
              </div>
              <button
                v-if="canEditDirectory"
                type="button"
                class="danger-link"
                @click="removeSingleServiceAccess(svc)"
              >
                移除
              </button>
            </div>
          </div>
        </section>

        <div
          v-if="!isGrantManager && !isSelectedSelf"
          class="empty"
          :class="{ 'grant-section-divider': canEditDirectory }"
        >
          <Icon name="Lock" :size="28" />
          <b>凭据授权明细仅本人和团队授权负责人可见</b>
        </div>

        <section v-else class="grant-section-divider">
          <div class="row" style="margin-bottom: 6px">
            <h2>有效凭据授权</h2>
            <HuiBadge tone="muted" size="sm">{{ memberGrants.length }}</HuiBadge>
          </div>
          <div v-if="!memberGrants.length" class="empty" style="min-height: 120px">
            <b>暂无有效凭据授权</b>
            <span>
              {{
                !isSelectedManager && selectedMember.serviceAccessMode === 'selected'
                  ? `该成员可按上方配置访问 ${selectedMemberAllowedServices.length} 个服务，但尚未获授任何凭据权限`
                  : '该成员可浏览团队服务目录，尚未获授任何凭据权限'
              }}
            </span>
          </div>
          <div v-for="g in memberGrants" :key="g.id" class="grant-row">
            <span class="secretname row">
              <span class="token" :data-kind="g.credentialKind">
                <Icon name="KeyRound" :size="16" />
              </span>
              <span class="title-block">
                <b>{{ g.credentialName }}</b>
                <small>{{ CREDENTIAL_KIND_LABELS[g.credentialKind] }} · v{{ g.credentialVersion }}</small>
              </span>
            </span>
            <HuiBadge :tone="envBadgeTone(g.envName, g.isProduction)" size="sm">
              {{ g.envName }}
            </HuiBadge>
            <HuiBadge :tone="g.action === 'reveal' ? 'accent' : 'info'" size="sm">
              {{ g.action === 'reveal' ? '取用' : '更新' }}
            </HuiBadge>
            <small>{{ g.expiresAt ? `${formatDate(g.expiresAt)} 到期` : '长期有效' }}</small>
            <button
              v-if="isGrantManager && !isSelectedSelf"
              type="button"
              class="danger-link"
              @click="revokeGrant(g)"
            >
              撤销
            </button>
          </div>
        </section>
      </div>
      <div v-else class="grant-body">
        <div class="empty" style="min-height: 320px">
          <Icon name="UsersRound" :size="32" />
          <b>{{ filteredMembers.length ? '请先在左侧选择目标成员' : '当前筛选无匹配成员' }}</b>
          <span>
            {{
              filteredMembers.length
                ? '为防止误授权，左侧筛选变更后已自动清空原选中状态；请点选要查看或授权的成员。'
                : '清空搜索条件后可重新选择团队成员。'
            }}
          </span>
          <button
            v-if="teamQ.trim()"
            type="button"
            class="btn sm"
            style="margin-top: 8px"
            @click="teamQ = ''"
          >
            清空搜索
          </button>
        </div>
      </div>
    </section>

    <!-- Handover Checklists -->
    <section v-else class="sheet" style="padding: 20px 24px">
      <div v-if="!handovers.length" class="empty">
        <Icon name="CheckCheck" :size="30" />
        <b>暂无离组交接清单</b>
        <span>移出团队成员或冻结平台账号时，系统会自动列出相关凭据供负责人复核轮换。</span>
      </div>
      <div
        v-for="h in handovers"
        :key="h.id"
        class="sheet"
        style="padding: 16px 18px; margin-bottom: 14px; box-shadow: none"
      >
        <div class="row" style="margin-bottom: 10px">
          <h3>{{ h.targetDisplayName }}</h3>
          <HuiBadge :tone="h.status === 'completed' ? 'success' : 'warn'" size="sm">
            {{ h.status === 'completed' ? '已完成交接' : '待复核处理' }}
          </HuiBadge>
          <small>{{ h.reason }} · {{ formatDate(h.createdAt, true) }}</small>
          <div class="push" />
          <button
            v-if="h.status === 'open' && isGrantManager"
            type="button"
            class="btn primary sm"
            @click="completeHandover(h)"
          >
            标记交接完成
          </button>
        </div>

        <p v-if="!h.items.length" style="font-size: 12.5px">该成员未涉及本团队凭据记录。</p>
        <div
          v-for="item in h.items"
          :key="item.credentialId"
          class="row"
          style="padding: 8px 0; border-top: 1px solid var(--hui-border-soft)"
        >
          <input
            type="checkbox"
            :checked="item.checked"
            :disabled="h.status === 'completed' || !isGrantManager"
            @change="toggleHandoverCheck(h, item.credentialId)"
          />
          <b>{{ item.credentialName }}</b>
          <HuiBadge :tone="envBadgeTone(item.envName, item.isProduction)" size="sm">
            {{ item.envName }}
          </HuiBadge>
          <small>关联身份：{{ item.relation }}</small>
        </div>
      </div>
    </section>

    <!-- Grant Modal -->
    <Transition name="hui-modal">
      <div
        v-if="grantModalOpen && grantTargetMember"
        class="modal-backdrop"
        @click.self="
          grantModalOpen = false;
          grantTargetMember = null;
        "
      >
        <div ref="grantModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="新增凭据授权">
          <div class="modal-title">
            <h2>新增凭据授权 · {{ grantTargetMember.displayName }}</h2>
            <button
              type="button"
              class="hui-icon-btn"
              aria-label="关闭"
              @click="
                grantModalOpen = false;
                grantTargetMember = null;
              "
            >
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <div class="hint" style="margin-bottom: 14px">
              <Icon name="ShieldCheck" :size="16" />
              <span>
                正在向 <strong>{{ grantTargetMember.displayName }}</strong>（<code>{{ grantTargetMember.username }}</code>）授权，请核对凭据与操作类型后再确认。
              </span>
            </div>
            <form @submit.prevent="submitGrant">
              <div class="form-group">
                <div class="row" style="margin-bottom: 6px">
                  <span style="margin: 0">选择凭据（支持多选）</span>
                  <div class="push" />
                  <HuiBadge
                    :tone="grantForm.credentialIds.length > 0 ? 'accent' : 'muted'"
                    size="sm"
                  >
                    已选 {{ grantForm.credentialIds.length }} / {{ credentials.length }}
                  </HuiBadge>
                </div>
                <div class="grant-multi-box">
                  <div class="grant-multi-toolbar">
                    <input
                      v-model="grantCredSearch"
                      type="search"
                      placeholder="按凭据名或环境筛选…"
                      autofocus
                    />
                    <button
                      type="button"
                      class="btn sm"
                      :disabled="!filteredGrantCredentials.length"
                      @click="selectAllFilteredCredentials"
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      class="btn sm"
                      :disabled="!grantForm.credentialIds.length"
                      @click="clearSelectedCredentials"
                    >
                      清空
                    </button>
                  </div>
                  <div class="grant-multi-list" role="group" aria-label="可授权凭据列表">
                    <div
                      v-if="!filteredGrantCredentials.length"
                      style="padding: 18px 8px; text-align: center; font-size: 12.5px; color: var(--hui-muted)"
                    >
                      没有匹配的团队凭据
                    </div>
                    <label
                      v-for="c in filteredGrantCredentials"
                      :key="c.id"
                      class="grant-multi-item"
                      :class="{ 'is-checked': grantForm.credentialIds.includes(c.id) }"
                    >
                      <input
                        type="checkbox"
                        :checked="grantForm.credentialIds.includes(c.id)"
                        @change="toggleGrantCredential(c.id)"
                      />
                      <span class="grant-multi-item-main">
                        <b>{{ c.name }}</b>
                        <small>{{ CREDENTIAL_KIND_LABELS[c.kind] ?? c.kind }} · v{{ c.currentVersion }}</small>
                      </span>
                      <HuiBadge
                        v-if="existingGrantKeySet.has(`${c.id}:${grantForm.action}`)"
                        tone="muted"
                        size="sm"
                      >
                        已有
                      </HuiBadge>
                      <HuiBadge :tone="envBadgeTone(c.envName, c.isProduction)" size="sm">
                        {{ c.envName }}
                      </HuiBadge>
                    </label>
                  </div>
                </div>
              </div>
              <div class="form-group">
                <span>授权操作（取用与更新相互独立）</span>
                <div class="form-cols">
                  <label class="radio" :class="{ checked: grantForm.action === 'reveal' }" style="margin-bottom: 0">
                    <input v-model="grantForm.action" type="radio" value="reveal" />
                    <span><b>取用</b><small style="display: block">查看/复制单字段，不可覆盖</small></span>
                  </label>
                  <label class="radio" :class="{ checked: grantForm.action === 'update' }" style="margin-bottom: 0">
                    <input v-model="grantForm.action" type="radio" value="update" />
                    <span><b>更新</b><small style="display: block">提交新值并轮换，不可读旧值</small></span>
                  </label>
                </div>
              </div>
              <label class="form-group">
                <span>有效期</span>
                <select v-model="grantForm.durationDays" class="form-input">
                  <option value="1">24 小时</option>
                  <option value="7">7 天</option>
                  <option value="30">30 天</option>
                  <option value="0">长期有效</option>
                </select>
              </label>
              <p v-if="grantError" class="form-error">{{ grantError }}</p>
              <div class="form-footer">
                <button
                  type="button"
                  class="btn"
                  @click="
                    grantModalOpen = false;
                    grantTargetMember = null;
                  "
                >
                  取消
                </button>
                <button
                  type="submit"
                  class="btn primary"
                  :disabled="!grantForm.credentialIds.length || grantSubmitting"
                >
                  {{
                    grantSubmitting
                      ? '授权中…'
                      : grantForm.credentialIds.length > 0
                        ? `确认授予 ${grantForm.credentialIds.length} 条给 ${grantTargetMember.displayName}`
                        : `确认授权给 ${grantTargetMember.displayName}`
                  }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Service Access Modal -->
    <Transition name="hui-modal">
      <div
        v-if="serviceAccessModalOpen && serviceAccessTargetMember"
        class="modal-backdrop"
        @click.self="
          serviceAccessModalOpen = false;
          serviceAccessTargetMember = null;
        "
      >
        <div
          ref="serviceAccessModalRef"
          class="modal-card"
          role="dialog"
          aria-modal="true"
          aria-label="配置可访问服务"
        >
          <div class="modal-title">
            <h2>配置可访问服务 · {{ serviceAccessTargetMember.displayName }}</h2>
            <button
              type="button"
              class="hui-icon-btn"
              aria-label="关闭"
              @click="
                serviceAccessModalOpen = false;
                serviceAccessTargetMember = null;
              "
            >
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <form @submit.prevent="submitServiceAccess">
              <div class="form-group">
                <span>访问范围策略</span>
                <div class="form-cols">
                  <label
                    class="radio"
                    :class="{ checked: serviceAccessForm.mode === 'all' }"
                    style="margin-bottom: 0"
                  >
                    <input v-model="serviceAccessForm.mode" type="radio" value="all" />
                    <span>
                      <b>全部团队服务</b>
                      <small style="display: block">可访问当前及未来新增服务</small>
                    </span>
                  </label>
                  <label
                    class="radio"
                    :class="{ checked: serviceAccessForm.mode === 'selected' }"
                    style="margin-bottom: 0"
                  >
                    <input v-model="serviceAccessForm.mode" type="radio" value="selected" />
                    <span>
                      <b>仅指定服务</b>
                      <small style="display: block">仅显示与允许打开勾选服务</small>
                    </span>
                  </label>
                </div>
              </div>

              <div v-if="serviceAccessForm.mode === 'selected'" class="form-group">
                <div class="row" style="margin-bottom: 6px">
                  <span style="margin: 0">勾选允许访问的服务</span>
                  <div class="push" />
                  <HuiBadge
                    :tone="serviceAccessForm.serviceIds.length > 0 ? 'accent' : 'warn'"
                    size="sm"
                  >
                    已选 {{ serviceAccessForm.serviceIds.length }} / {{ teamServices.length }}
                  </HuiBadge>
                </div>
                <div class="grant-multi-box">
                  <div class="grant-multi-toolbar">
                    <input
                      v-model="serviceAccessSearch"
                      type="search"
                      placeholder="按服务名、分组或域名筛选…"
                      autofocus
                    />
                    <button
                      type="button"
                      class="btn sm"
                      :disabled="!filteredAccessServices.length"
                      @click="selectAllFilteredAccessServices"
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      class="btn sm"
                      :disabled="!serviceAccessForm.serviceIds.length"
                      @click="clearSelectedAccessServices"
                    >
                      清空
                    </button>
                  </div>
                  <div v-if="availableServiceGroups.length > 1" class="access-group-bar">
                    <button
                      type="button"
                      class="access-group-chip"
                      :class="{ active: serviceAccessGroup === '' }"
                      @click="serviceAccessGroup = ''"
                    >
                      全部分组
                    </button>
                    <button
                      v-for="gName in availableServiceGroups"
                      :key="gName"
                      type="button"
                      class="access-group-chip"
                      :class="{ active: serviceAccessGroup === gName }"
                      @click="serviceAccessGroup = gName"
                    >
                      <span class="grp-dot" :style="{ background: getGroupColor(gName) }" />
                      {{ gName }}
                    </button>
                  </div>
                  <div class="grant-multi-list" role="group" aria-label="团队服务列表">
                    <div
                      v-if="!filteredAccessServices.length"
                      style="padding: 18px 8px; text-align: center; font-size: 12.5px; color: var(--hui-muted)"
                    >
                      没有匹配的团队服务
                    </div>
                    <label
                      v-for="s in filteredAccessServices"
                      :key="s.id"
                      class="grant-multi-item"
                      :class="{ 'is-checked': serviceAccessForm.serviceIds.includes(s.id) }"
                    >
                      <input
                        type="checkbox"
                        :checked="serviceAccessForm.serviceIds.includes(s.id)"
                        @change="toggleServiceAccessId(s.id)"
                      />
                      <span class="logo sm" :style="{ '--brand': s.color }">
                        <Icon :name="s.icon" :size="15" />
                      </span>
                      <span class="grant-multi-item-main">
                        <b>{{ s.name }}</b>
                        <small>
                          {{ s.groupName }}
                          <template v-if="s.environments[0]?.primaryEntry?.host">
                            · {{ s.environments[0].primaryEntry.host }}
                          </template>
                        </small>
                      </span>
                      <HuiBadge tone="muted" size="sm">
                        {{ s.environments.map((e) => e.envName).join('/') || '无入口' }}
                      </HuiBadge>
                    </label>
                  </div>
                </div>
              </div>

              <p v-if="serviceAccessError" class="form-error">{{ serviceAccessError }}</p>
              <div class="form-footer">
                <button
                  type="button"
                  class="btn"
                  @click="
                    serviceAccessModalOpen = false;
                    serviceAccessTargetMember = null;
                  "
                >
                  取消
                </button>
                <button type="submit" class="btn primary" :disabled="serviceAccessSubmitting">
                  {{ serviceAccessSubmitting ? '保存中…' : '保存服务权限' }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Add Member Modal -->
    <Transition name="hui-modal">
      <div v-if="addMemberOpen" class="modal-backdrop" @click.self="addMemberOpen = false">
        <div ref="addMemberModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="添加团队成员">
          <div class="modal-title">
            <h2>添加团队成员</h2>
            <button type="button" class="hui-icon-btn" aria-label="关闭" @click="addMemberOpen = false">
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <div v-if="!candidateUsers.length" class="empty" style="min-height: 110px">
              <b>没有可添加的平台账号</b>
              <span>请联系平台管理员先在系统管理中创建具名平台账号</span>
            </div>
            <form v-else @submit.prevent="submitAddMember">
              <label class="form-group">
                <span>选择平台账号</span>
                <select v-model="addMemberForm.userId" class="form-input" required autofocus>
                  <option v-for="u in candidateUsers" :key="u.userId" :value="u.userId">
                    {{ u.displayName }} ({{ u.username }}) · {{ u.jobTitle }}
                  </option>
                </select>
              </label>
              <div class="form-group">
                <span>初始可访问服务范围</span>
                <div class="form-cols">
                  <label
                    class="radio"
                    :class="{ checked: addMemberForm.serviceAccessMode === 'all' }"
                    style="margin-bottom: 0"
                  >
                    <input v-model="addMemberForm.serviceAccessMode" type="radio" value="all" />
                    <span>
                      <b>全部团队服务</b>
                      <small style="display: block">默认可访问全部目录</small>
                    </span>
                  </label>
                  <label
                    class="radio"
                    :class="{ checked: addMemberForm.serviceAccessMode === 'selected' }"
                    style="margin-bottom: 0"
                  >
                    <input v-model="addMemberForm.serviceAccessMode" type="radio" value="selected" />
                    <span>
                      <b>仅指定服务</b>
                      <small style="display: block">加入即生效白名单</small>
                    </span>
                  </label>
                </div>
              </div>
              <div v-if="addMemberForm.serviceAccessMode === 'selected'" class="form-group">
                <div class="row" style="margin-bottom: 6px">
                  <span style="margin: 0">选择初始可访问服务</span>
                  <div class="push" />
                  <HuiBadge
                    :tone="addMemberForm.serviceIds.length > 0 ? 'accent' : 'warn'"
                    size="sm"
                  >
                    已选 {{ addMemberForm.serviceIds.length }} / {{ teamServices.length }}
                  </HuiBadge>
                </div>
                <div class="grant-multi-box">
                  <div class="grant-multi-toolbar">
                    <input
                      v-model="addMemberSvcSearch"
                      type="search"
                      placeholder="按服务名或分组筛选…"
                    />
                    <button
                      type="button"
                      class="btn sm"
                      :disabled="!filteredAddMemberServices.length"
                      @click="selectAllAddMemberServices"
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      class="btn sm"
                      :disabled="!addMemberForm.serviceIds.length"
                      @click="addMemberForm.serviceIds = []"
                    >
                      清空
                    </button>
                  </div>
                  <div class="grant-multi-list" style="max-height: 176px">
                    <label
                      v-for="s in filteredAddMemberServices"
                      :key="s.id"
                      class="grant-multi-item"
                      :class="{ 'is-checked': addMemberForm.serviceIds.includes(s.id) }"
                    >
                      <input
                        type="checkbox"
                        :checked="addMemberForm.serviceIds.includes(s.id)"
                        @change="toggleAddMemberServiceId(s.id)"
                      />
                      <span class="grant-multi-item-main">
                        <b>{{ s.name }}</b>
                        <small>{{ s.groupName }}</small>
                      </span>
                    </label>
                  </div>
                </div>
              </div>
              <p v-if="addMemberError" class="form-error">{{ addMemberError }}</p>
              <div class="form-footer">
                <button type="button" class="btn" @click="addMemberOpen = false">取消</button>
                <button type="submit" class="btn primary">加入团队</button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </Transition>

    <!-- Edit Roles Modal -->
    <Transition name="hui-modal">
      <div
        v-if="editRolesOpen && editRolesTargetMember"
        class="modal-backdrop"
        @click.self="
          editRolesOpen = false;
          editRolesTargetMember = null;
        "
      >
        <div ref="editRolesModalRef" class="modal-card" role="dialog" aria-modal="true" aria-label="调整成员角色">
          <div class="modal-title">
            <h2>调整成员角色 · {{ editRolesTargetMember.displayName }}</h2>
            <button
              type="button"
              class="hui-icon-btn"
              aria-label="关闭"
              @click="
                editRolesOpen = false;
                editRolesTargetMember = null;
              "
            >
              <Icon name="X" :size="17" />
            </button>
          </div>
          <div class="modal-body">
            <div
              v-for="r in (['member', 'directory_maintainer', 'grant_manager', 'auditor'] as TeamRole[])"
              :key="r"
              class="radio"
              :class="{ checked: editRolesList.includes(r) }"
              @click="toggleRole(r)"
            >
              <input
                type="checkbox"
                :checked="editRolesList.includes(r)"
                :disabled="r === 'member'"
                @click.stop="toggleRole(r)"
              />
              <span><b>{{ ROLE_LABELS[r] }}</b></span>
            </div>
            <div class="form-footer">
              <button
                type="button"
                class="btn"
                @click="
                  editRolesOpen = false;
                  editRolesTargetMember = null;
                "
              >
                取消
              </button>
              <button type="submit" class="btn primary" @click="submitEditRoles">保存角色</button>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>
