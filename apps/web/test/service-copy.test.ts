import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatServiceDetailCardText,
  formatServiceDetailMarkdown,
  formatServiceEntryCardText,
  formatServiceEntryMarkdown,
  resolveServiceDetailEnv,
} from '../src/utils/service-copy.ts';

function extractDetailUrl(text: string): URL {
  const match = text.match(/https?:\/\/[^\s)]+/g);
  const last = match?.[match.length - 1];
  assert.ok(last, `未在复制文本中提取到详情链接：${text}`);
  return new URL(last);
}

test('首页卡片与详情页复制测试环境链接，经详情页环境解析后精确定位测试环境（生产排首位也不误进生产）', () => {
  const environments = [
    { envId: 'env_prod' },
    { envId: 'env_test' },
    { envId: 'env_dev' },
  ];

  // 1. 首页卡片复制测试环境
  const cardText = formatServiceEntryCardText({
    teamId: 'team_trading',
    serviceId: 'svc_orders',
    serviceName: '订单中心',
    envId: 'env_test',
    envName: '测试',
    entryLabel: '管理后台',
    entryUrl: 'https://test.orders.intra.example',
    groupName: '业务系统',
    ownerDisplayName: '周航',
    description: '订单管理、售后与履约查询。',
    allEnvNames: ['生产', '测试', '开发'],
    origin: 'http://127.0.0.1:18443',
  });

  assert.equal(
    cardText,
    [
      '【订单中心 · 测试环境】',
      '管理后台：https://test.orders.intra.example',
      '分组：业务系统 ｜ 负责人：周航',
      '已登记环境：生产 / 测试 / 开发',
      '说明：订单管理、售后与履约查询。',
      '详情：http://127.0.0.1:18443/services/svc_orders?teamId=team_trading&envId=env_test',
    ].join('\n'),
  );

  const cardUrl = extractDetailUrl(cardText);
  assert.equal(cardUrl.searchParams.get('teamId'), 'team_trading');
  assert.equal(cardUrl.searchParams.get('envId'), 'env_test');
  assert.equal(cardUrl.searchParams.get('env'), null);

  const cardResolved = resolveServiceDetailEnv(environments, cardUrl.searchParams.get('envId'));
  assert.equal(cardResolved.selectedEnvId, 'env_test');
  assert.equal(cardResolved.invalidEnvId, '');

  // 2. 详情页复制测试环境（多入口）
  const detailText = formatServiceDetailCardText({
    teamId: 'team_trading',
    serviceId: 'svc_orders',
    serviceName: '订单中心',
    groupName: '业务系统',
    ownerDisplayName: '周航',
    description: '核心交易系统',
    tags: ['核心交易', '订单'],
    envId: 'env_test',
    envName: '测试',
    entries: [
      { label: '管理后台', url: 'https://test.orders.intra.example' },
      { label: '运行日志', url: 'https://test.logs.intra.example/orders' },
    ],
    allEnvNames: ['生产', '测试', '开发'],
    origin: 'https://router.intra.example',
  });

  const detailUrl = extractDetailUrl(detailText);
  assert.equal(detailUrl.searchParams.get('teamId'), 'team_trading');
  assert.equal(detailUrl.searchParams.get('envId'), 'env_test');
  const detailResolved = resolveServiceDetailEnv(environments, detailUrl.searchParams.get('envId'));
  assert.equal(detailResolved.selectedEnvId, 'env_test');
  assert.equal(detailResolved.invalidEnvId, '');
});

test('无效 envId 参数不会静默回退到生产环境', () => {
  const environments = [{ envId: 'env_prod' }, { envId: 'env_test' }];
  const resolved = resolveServiceDetailEnv(environments, 'env_removed');
  assert.equal(resolved.selectedEnvId, '');
  assert.equal(resolved.invalidEnvId, 'env_removed');
  assert.equal(resolved.shouldReplaceQuery, false);
});

test('通用环境与可选字段为空时不输出冗余空行', () => {
  const text = formatServiceEntryCardText({
    serviceId: 'svc_git',
    serviceName: 'GitLab',
    envId: 'env_gen',
    envName: '通用',
    entryLabel: '主入口',
    entryUrl: 'https://gitlab.intra.example',
    groupName: '研发工具',
    ownerDisplayName: '未指派',
    description: '   ',
    allEnvNames: ['通用'],
    origin: 'http://127.0.0.1:18443/',
  });

  assert.equal(
    text,
    [
      '【GitLab · 通用】',
      '主入口：https://gitlab.intra.example',
      '分组：研发工具',
      '详情：http://127.0.0.1:18443/services/svc_git?envId=env_gen',
    ].join('\n'),
  );
});

test('Markdown 复制格式规范且同样携带 teamId 与 envId', () => {
  const cardMd = formatServiceEntryMarkdown({
    teamId: 'team_trading',
    serviceId: 'svc_orders',
    serviceName: '订单中心',
    envId: 'env_test',
    envName: '测试',
    entryLabel: '管理后台',
    entryUrl: 'https://test.orders.intra.example',
    groupName: '业务系统',
    ownerDisplayName: '周航',
    description: '交易排查系统',
    origin: 'https://router.intra.example',
  });
  assert.match(cardMd, /^### 订单中心（测试环境）/m);
  assert.match(cardMd, /\*\*详情\*\*：\[查看服务详情\]\(https:\/\/router\.intra\.example\/services\/svc_orders\?teamId=team_trading&envId=env_test\)/);

  const detailMd = formatServiceDetailMarkdown({
    teamId: 'team_trading',
    serviceId: 'svc_orders',
    serviceName: '订单中心',
    envId: 'env_test',
    envName: '测试',
    groupName: '业务系统',
    ownerDisplayName: '周航',
    tags: ['核心交易'],
    entries: [
      { label: '管理后台', url: 'https://test.orders.intra.example' },
      { label: '接口文档', url: 'https://test.orders.intra.example/api-docs' },
    ],
    origin: 'https://router.intra.example',
  });
  assert.match(detailMd, /- \*\*管理后台\*\*：https:\/\/test\.orders\.intra\.example/);
  assert.match(detailMd, /- \*\*接口文档\*\*：https:\/\/test\.orders\.intra\.example\/api-docs/);
  assert.match(detailMd, /teamId=team_trading&envId=env_test/);
});
