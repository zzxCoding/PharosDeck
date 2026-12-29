import assert from 'node:assert/strict';
import test from 'node:test';
import type { CommandIndexResponse } from '@service-router/contracts';
import {
  buildEntryQuickActions,
  searchCommandPalette,
  type CommandPaletteContext,
} from '../src/utils/command-palette.ts';
import { buildTextSearchIndex, scoreTextMatch } from '../src/utils/pinyin.ts';

function buildFixtureIndex(): CommandIndexResponse {
  const now = Date.now();
  return {
    entries: [
      {
        id: 'ent_orders_prod',
        serviceEnvId: 'se_orders_prod',
        serviceId: 'svc_orders',
        serviceName: '订单中心',
        serviceGroup: '业务系统',
        serviceIcon: 'ShoppingBag',
        serviceColor: '#366be6',
        serviceDesc: '核心交易下单与履约控制台',
        ownerDisplayName: '周航',
        ownerColor: '#2563eb',
        envId: 'env_prod',
        envName: '生产',
        isProduction: true,
        label: '管理后台',
        url: 'https://orders.intra.example',
        host: 'orders.intra.example',
        icon: 'Globe',
        isLegacyHttp: false,
        isFavorite: false,
        linkedCredentialCount: 1,
        archivedAt: null,
        serviceAliases: ['OMS', '交易订单'],
        serviceTags: ['核心交易'],
        hasRunbook: true,
        allEnvNames: ['生产', '测试'],
        recentOpenedAt: null,
      },
      {
        id: 'ent_orders_test_main',
        serviceEnvId: 'se_orders_test',
        serviceId: 'svc_orders',
        serviceName: '订单中心',
        serviceGroup: '业务系统',
        serviceIcon: 'ShoppingBag',
        serviceColor: '#366be6',
        serviceDesc: '核心交易下单与履约控制台',
        ownerDisplayName: '周航',
        ownerColor: '#2563eb',
        envId: 'env_test',
        envName: '测试',
        isProduction: false,
        label: '测试环境',
        url: 'https://test.orders.intra.example',
        host: 'test.orders.intra.example',
        icon: 'Globe',
        isLegacyHttp: false,
        isFavorite: true,
        linkedCredentialCount: 2,
        archivedAt: null,
        serviceAliases: ['OMS', '交易订单'],
        serviceTags: ['核心交易'],
        hasRunbook: true,
        allEnvNames: ['生产', '测试'],
        recentOpenedAt: now - 60_000,
      },
      {
        id: 'ent_orders_test_log',
        serviceEnvId: 'se_orders_test',
        serviceId: 'svc_orders',
        serviceName: '订单中心',
        serviceGroup: '业务系统',
        serviceIcon: 'ShoppingBag',
        serviceColor: '#366be6',
        serviceDesc: '核心交易下单与履约控制台',
        ownerDisplayName: '周航',
        ownerColor: '#2563eb',
        envId: 'env_test',
        envName: '测试',
        isProduction: false,
        label: '测试日志',
        url: 'https://log.orders.intra.example',
        host: 'log.orders.intra.example',
        icon: 'FileText',
        isLegacyHttp: false,
        isFavorite: false,
        linkedCredentialCount: 2,
        archivedAt: null,
        serviceAliases: ['OMS', '交易订单'],
        serviceTags: ['核心交易', '日志排障'],
        hasRunbook: true,
        allEnvNames: ['生产', '测试'],
        recentOpenedAt: null,
      },
      {
        id: 'ent_pay_prod',
        serviceEnvId: 'se_pay_prod',
        serviceId: 'svc_pay',
        serviceName: '支付网关',
        serviceGroup: '业务系统',
        serviceIcon: 'Landmark',
        serviceColor: '#0ea5e9',
        serviceDesc: '支付渠道路由与清结算核查',
        ownerDisplayName: '林知远',
        ownerColor: '#187d70',
        envId: 'env_prod',
        envName: '生产',
        isProduction: true,
        label: '主入口',
        url: 'https://pay.intra.example',
        host: 'pay.intra.example',
        icon: 'Globe',
        isLegacyHttp: false,
        isFavorite: false,
        linkedCredentialCount: 0,
        archivedAt: null,
        serviceAliases: ['PayGW'],
        serviceTags: ['资金'],
        hasRunbook: false,
        allEnvNames: ['生产'],
        recentOpenedAt: null,
      },
    ],
    credentials: [
      {
        id: 'crd_expiring',
        name: '订单测试只读令牌',
        kind: 'token',
        envId: 'env_test',
        envName: '测试',
        isProduction: false,
        purpose: '联调查询',
        daysRemaining: 3,
        isExpired: false,
        canReveal: true,
        canUpdate: false,
      },
      {
        id: 'crd_longterm',
        name: '支付对账账号',
        kind: 'password',
        envId: 'env_prod',
        envName: '生产',
        isProduction: true,
        purpose: '日常巡检',
        daysRemaining: 60,
        isExpired: false,
        canReveal: true,
        canUpdate: false,
      },
    ],
    workspaces: [
      {
        id: 'ws_release',
        name: '生产发布',
        description: '发版窗口组合工作空间',
        scope: 'team',
        icon: 'Play',
        color: '#e11d48',
        envName: '生产',
        isProduction: true,
        entryCount: 2,
        abnormalCount: 1,
        serviceNames: ['订单中心', '支付网关'],
      },
    ],
    statuses: {
      ent_orders_test_main: { state: 'reachable', checkedAt: now, latencyMs: 18, httpStatus: 200 },
      ent_orders_test_log: { state: 'reachable', checkedAt: now, latencyMs: 25, httpStatus: 200 },
      ent_pay_prod: { state: 'unreachable', checkedAt: now, latencyMs: null, httpStatus: null },
    },
    todo: {
      expiringCredentials: 1,
      pendingProposals: 2,
      openHandovers: 1,
      abnormalEntries: 1,
    },
  };
}

const MAINTAINER_CTX: CommandPaletteContext = {
  canEditDirectory: true,
  isGrantManager: true,
  isAuditor: false,
  isPlatformAdmin: false,
  theme: 'light',
};

const MEMBER_CTX: CommandPaletteContext = {
  canEditDirectory: false,
  isGrantManager: false,
  isAuditor: false,
  isPlatformAdmin: false,
  theme: 'dark',
};

test('离线中文拼音引擎准确支持首字母、全拼与多音字匹配', () => {
  const idx = buildTextSearchIndex('订单中心');
  assert.ok(idx.initialVariants.includes('ddzx'));
  assert.ok(idx.fullVariants.includes('dingdanzhongxin'));
  assert.ok(scoreTextMatch('订单中心', 'ddzx') > 80);
  assert.ok(scoreTextMatch('订单中心', 'dingdan') > 70);
  assert.ok(scoreTextMatch('支付网关', 'zfwg') > 80);
  assert.ok(scoreTextMatch('重置密码', 'chongzhi') > 70);
  assert.ok(scoreTextMatch('重置密码', 'czmm') > 80);
});

test('智能命令搜索支持 ddzx、订单 测试、订单 日志 与别名精准排序', () => {
  const index = buildFixtureIndex();

  const resPinyin = searchCommandPalette('ddzx', index, MEMBER_CTX);
  assert.equal(resPinyin.isCommandMode, false);
  assert.equal(resPinyin.entries[0]?.serviceId, 'svc_orders');

  const resOrderTest = searchCommandPalette('订单 测试', index, MEMBER_CTX);
  assert.equal(resOrderTest.entries.length, 2);
  assert.equal(resOrderTest.entries[0]?.id, 'ent_orders_test_main');
  assert.equal(resOrderTest.entries[1]?.id, 'ent_orders_test_log');

  const resOrderLog = searchCommandPalette('订单 日志', index, MEMBER_CTX);
  assert.equal(resOrderLog.entries[0]?.id, 'ent_orders_test_log');

  const resAlias = searchCommandPalette('oms cs', index, MEMBER_CTX);
  assert.equal(resAlias.entries[0]?.id, 'ent_orders_test_main');

  // 场景工作空间支持拼音首字母与全拼检索
  const resWs = searchCommandPalette('scfb', index, MEMBER_CTX);
  assert.equal(resWs.workspaces[0]?.id, 'ws_release');

  const resWsCmd = searchCommandPalette('> xjgzkj', index, MEMBER_CTX);
  assert.equal(resWsCmd.commands[0]?.id, 'create_workspace');
});

test('场景意图识别：异常、即将过期、我的待办与 > 命令模式均严格遵循角色权限', () => {
  const index = buildFixtureIndex();

  // 异常 -> 仅列出当前异常入口 + 置顶查看异常指令
  const abnormalRes = searchCommandPalette('异常', index, MEMBER_CTX);
  assert.equal(abnormalRes.intent, 'abnormal');
  assert.equal(abnormalRes.commands[0]?.id, 'view_abnormal');
  assert.deepEqual(
    abnormalRes.entries.map((e) => e.id),
    ['ent_pay_prod'],
  );

  // 即将过期 -> 仅列出 7 天内到期凭据
  const expiringRes = searchCommandPalette('即将过期', index, MEMBER_CTX);
  assert.equal(expiringRes.intent, 'expiring');
  assert.equal(expiringRes.commands[0]?.id, 'view_expiring');
  assert.deepEqual(
    expiringRes.credentials.map((c) => c.id),
    ['crd_expiring'],
  );

  // 我的待办 -> 维护者可见待审建议与离组交接，普通成员不暴露管理待办
  const todoMaint = searchCommandPalette('我的待办', index, MAINTAINER_CTX);
  assert.equal(todoMaint.intent, 'todo');
  assert.ok(todoMaint.commands.some((c) => c.id === 'view_pending_proposals'));
  assert.ok(todoMaint.commands.some((c) => c.id === 'view_open_handovers'));

  const todoMem = searchCommandPalette('wddb', index, MEMBER_CTX);
  assert.equal(todoMem.intent, 'todo');
  assert.equal(
    todoMem.commands.some((c) => c.id === 'view_pending_proposals'),
    false,
  );
  assert.equal(
    todoMem.commands.some((c) => c.id === 'view_open_handovers'),
    false,
  );

  // > 新增服务：有权限者置顶，普通成员不可见
  const cmdMaint = searchCommandPalette('> 新增服务', index, MAINTAINER_CTX);
  assert.equal(cmdMaint.isCommandMode, true);
  assert.equal(cmdMaint.commands[0]?.id, 'create_service');
  assert.equal(cmdMaint.entries.length, 0);

  const cmdMaintPinyin = searchCommandPalette('> xzfw', index, MAINTAINER_CTX);
  assert.equal(cmdMaintPinyin.commands[0]?.id, 'create_service');

  const cmdMem = searchCommandPalette('> 新增服务', index, MEMBER_CTX);
  assert.equal(cmdMem.commands.length, 0);
});

test('上下文快捷操作面板包含复制地址、操作说明、关联凭据与实时状态探测', () => {
  const index = buildFixtureIndex();
  const entry = index.entries[1]!;
  const actions = buildEntryQuickActions(entry, index.statuses[entry.id]);
  assert.deepEqual(
    actions.map((a) => a.id),
    ['copy_url', 'copy_card', 'view_runbook', 'view_credentials', 'probe_status', 'open_detail'],
  );
  assert.equal(actions[0]?.shortcut, '⌘ C');
  assert.equal(actions[2]?.badgeText, '有文档');
  assert.equal(actions[3]?.badgeText, '2 条');
  assert.equal(actions[4]?.badgeText, '正常 18ms');
});
