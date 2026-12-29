import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { isAbnormalStatus, type EntryStatus } from '@service-router/contracts';
import { loadConfig } from '../src/config/index.js';
import { AppDatabase } from '../src/db/database.js';
import { SCHEMA_V1_SQL } from '../src/db/schema.js';
import { EntryMonitor } from '../src/modules/catalog/entry-monitor.js';

function fixture() {
  const db = new AppDatabase(':memory:');
  db.db.exec(SCHEMA_V1_SQL);
  db.db.exec(`
    INSERT INTO install_meta VALUES (1,'i',1,'m','{}',0,0,0);
    INSERT INTO teams (id,name,slug,created_at,updated_at) VALUES ('t','测试','demo',0,0);
    INSERT INTO services (id,team_id,name,created_at,updated_at) VALUES ('s','t','服务',0,0);
    INSERT INTO environments (id,team_id,name,created_at) VALUES ('prod','t','生产',0),('test','t','测试',0);
    INSERT INTO service_environments VALUES ('p','t','s','prod',0),('q','t','s','test',0);
    INSERT INTO entries (id,team_id,service_env_id,label,url,host,protocol,sort_order,created_at,updated_at) VALUES
      ('other','t','p','次要','https://other.example','other.example','https:',20,0,0),
      ('a','t','p','主入口','https://prod.example','prod.example','https:',10,0,0),
      ('b','t','q','主入口','https://test.example','test.example','https:',10,0,0);
  `);
  db.setPlatformSetting(EntryMonitor.settingKey('t'), { enabled: true, intervalMinutes: 1 }, null);
  return db;
}

function reply(status: number): EntryStatus {
  return { state: status === 200 ? 'reachable' : 'http_error', checkedAt: Date.now(), latencyMs: 12, httpStatus: status };
}

test('重启恢复定时计划，每环境只检查默认入口，异常恢复、改址、归档和停用即时生效', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const db = fixture();
  let unhealthy = true;
  const calls: string[] = [];
  const monitor = new EntryMonitor(db, loadConfig(), {
    async check(_, url) {
      calls.push(url);
      return reply(unhealthy && url.includes('test') ? 503 : 200);
    },
  });
  t.after(() => { monitor.stop(); db.close(); });
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
    return monitor.snapshot('t');
  };
  monitor.start();
  const initial = await advance(0);
  assert.deepEqual(calls.sort(), ['https://prod.example', 'https://test.example']);
  assert.deepEqual(initial.results.filter(row => isAbnormalStatus(row.status.state)).map(row => row.entryId), ['b']);
  assert.equal(initial.nextRunAt, Date.now() + 60_000);
  assert.equal(monitor.snapshot('other').results.length, 0);
  unhealthy = false;
  await advance(59_999);
  assert.equal(calls.length, 2);
  assert.equal((await advance(1)).results.some(row => isAbnormalStatus(row.status.state)), false);
  assert.equal(calls.length, 4);
  db.db.exec("UPDATE entries SET url='https://new.example' WHERE id='a'; UPDATE entries SET archived_at=1 WHERE id='b'");
  assert.equal(monitor.snapshot('t').results.length, 0);
  await advance(60_000);
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1), 'https://new.example');
  monitor.configure('t', { enabled: true, intervalMinutes: 15 });
  assert.equal((await advance(0)).nextRunAt, Date.now() + 900_000);
  assert.equal(calls.length, 6);
  monitor.configure('t', { enabled: false, intervalMinutes: 15 });
  assert.equal((await advance(900_000)).results.length, 0);
  assert.equal(calls.length, 6);
});

test('恢复模式暂停检测，慢批次不叠加，关闭后忽略已发出的响应', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const db = fixture();
  db.setRecoveryMode(true);
  let calls = 0;
  const delayed = Promise.withResolvers<EntryStatus>();
  const monitor = new EntryMonitor(db, loadConfig(), {
    async check() {
      calls++;
      return delayed.promise;
    },
  });
  t.after(() => { monitor.stop(); db.close(); });
  monitor.start();
  t.mock.timers.tick(0);
  await setImmediate();
  assert.equal(calls, 0);
  db.setRecoveryMode(false);
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(monitor.snapshot('t').running, true);
  t.mock.timers.tick(120_000);
  assert.equal(calls, 2);
  monitor.configure('t', { enabled: false, intervalMinutes: 1 });
  delayed.resolve(reply(503));
  await setImmediate();
  assert.equal(monitor.snapshot('t').results.length, 0);
  assert.equal(monitor.snapshot('t').nextRunAt, null);
});

test('异常筛选排除需认证、重定向和跳过的结果', () => {
  for (const state of ['timeout', 'unreachable', 'http_error', 'tls_error'] as const) {
    assert.ok(isAbnormalStatus(state));
  }
  for (const state of ['auth', 'redirect', 'unsupported', 'blocked', 'example', 'reachable'] as const) {
    assert.ok(!isAbnormalStatus(state));
  }
});
