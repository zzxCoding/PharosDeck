import assert from 'node:assert/strict';
import test from 'node:test';
import { translateZhToEn } from '../src/i18n/dom-translator.ts';

test('离线中英文字典准确翻译核心界面文案并保留前后空白', () => {
  assert.equal(translateZhToEn('服务导航'), 'Services');
  assert.equal(translateZhToEn('登录会话与超时策略'), 'Login Session & Timeout Policy');
  assert.equal(translateZhToEn('  场景工作空间 '), '  Workspaces ');
  assert.equal(translateZhToEn('生产'), 'Prod');
  assert.equal(translateZhToEn('测试'), 'Test');
});

test('结构化模板规则准确翻译计数、耗时、状态与环境混合提示', () => {
  assert.equal(translateZhToEn('共 128 条'), '128 total');
  assert.equal(translateZhToEn('3 个入口'), '3 entries');
  assert.equal(translateZhToEn('1 个入口'), '1 entry');
  assert.equal(translateZhToEn('可达 18 ms'), 'Up 18ms');
  assert.equal(translateZhToEn('绑定 测试'), 'Bound: Test');
  assert.equal(
    translateZhToEn('含 2 个生产入口 · 1 个生产联查模板'),
    '2 prod entries · 1 prod lookups',
  );
  assert.equal(translateZhToEn('3 小时 15 分钟'), '3h 15m');
  assert.equal(translateZhToEn('外观'), 'Appearance');
  assert.equal(translateZhToEn('均响 41ms'), 'Avg 41ms');
  assert.equal(translateZhToEn('故障中 · 连续 225 次'), 'Outage · 225 fails');
  assert.equal(
    translateZhToEn('8 个入口 · 异常 1 · 跳过 7 · 09:21:47'),
    '8 entries · 1 down · 7 skipped · 09:21:47',
  );
});

test('用户自定义服务名、URL 与密钥明文不会被误翻译破坏', () => {
  assert.equal(translateZhToEn('订单中心'), '订单中心');
  assert.equal(translateZhToEn('https://orders.intra.example/detail/1001'), 'https://orders.intra.example/detail/1001');
  assert.equal(translateZhToEn('SecRet!2026#Pass'), 'SecRet!2026#Pass');
});
