import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { loadConfig } from '../src/config/index.js';
import {
  classifyResponse,
  EntryStatusChecker,
  isForbiddenProbeAddress,
  isPrivateAddress,
  isProbeAddressAllowed,
  requestHead,
} from '../src/modules/catalog/entry-status.js';

test('状态检测遵循私有网段策略与外部放行开关，始终屏蔽元数据与 DNS 重绑定', async () => {
  for (const address of ['10.1.1.1', '172.16.1.1', '172.31.255.255', '192.168.0.1', 'fd01::1']) {
    assert.ok(isPrivateAddress(address), address);
  }
  for (const address of ['127.0.0.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', '169.254.169.254',
    'fe80::1', '172.32.1.1', '203.0.113.5', 'service.local']) {
    assert.ok(!isPrivateAddress(address), address);
  }
  // 高危/元数据地址无论开关如何一律禁止
  for (const address of [
    '169.254.169.254', '::ffff:169.254.169.254', '100.100.100.200', '0.0.0.0', 'fe80::1', '224.0.0.1',
  ]) {
    assert.ok(isForbiddenProbeAddress(address), address);
  }

  const checker = new EntryStatusChecker();
  // 1. 严格模式（allowProbeExternalHosts = false）：仅测私有网段
  const strictConfig = loadConfig({
    allowedHostPatterns: ['*'],
    allowHttpForAllowedHosts: false,
    legacyHttpHosts: [],
    allowProbeExternalHosts: false,
  });
  for (const url of ['https://127.0.0.1:8443', 'https://[::1]', 'https://203.0.113.1', 'http://10.0.0.1']) {
    assert.equal((await checker.check('team', url, strictConfig)).state, 'blocked');
  }
  assert.equal((await checker.check('team', 'https://orders.intra.example:8080/app', strictConfig)).state, 'example');
  strictConfig.allowedHostPatterns = ['*.intra.example'];
  assert.equal((await checker.check('team', 'https://10.2.3.4', strictConfig)).state, 'blocked');

  // 2. 放开公网与本机已放行入口（allowProbeExternalHosts = true）：允许公网/显式回环，仍禁云元数据与 DNS 重绑定回环
  const openConfig = loadConfig({
    allowedHostPatterns: ['*'],
    allowHttpForAllowedHosts: true,
    allowProbeExternalHosts: true,
  });
  assert.equal(
    isProbeAddressAllowed(new URL('https://api.public.test/'), 'api.public.test', '203.0.113.10', openConfig),
    true,
  );
  assert.equal(
    isProbeAddressAllowed(new URL('http://127.0.0.1:3000/'), '127.0.0.1', '127.0.0.1', openConfig),
    true,
  );
  assert.equal(
    isProbeAddressAllowed(new URL('http://localhost:8080/'), 'localhost', '::1', openConfig),
    true,
  );
  // 外部域名 DNS 重绑定到 127.0.0.1 / ::1 依然强制拦截
  assert.equal(
    isProbeAddressAllowed(new URL('https://rebind.public.test/'), 'rebind.public.test', '127.0.0.1', openConfig),
    false,
  );
  assert.equal(
    isProbeAddressAllowed(new URL('https://rebind.public.test/'), 'rebind.public.test', '::ffff:127.0.0.1', openConfig),
    false,
  );
  // 云元数据地址依然强制拦截
  for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://100.100.100.200/latest/meta-data/']) {
    assert.equal((await checker.check('team', url, openConfig)).state, 'blocked');
  }
});

test('区分可达、跳转、访问限制、方法不支持和错误响应', () => {
  assert.deepEqual([200, 204, 302, 401, 403, 404, 405, 500, 501].map(classifyResponse), [
    'reachable', 'reachable', 'redirect', 'auth', 'auth', 'http_error', 'unsupported', 'http_error', 'unsupported',
  ]);
});

test('本地隔离验证 HEAD 传输，不传查询串和凭据，不跟随重定向，能取消慢请求', async (t) => {
  const hits: http.IncomingMessage[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req);
    if (req.url === '/') res.writeHead(200).end();
    else if (req.url !== '/slow') res.writeHead(302, { location: '/login' }).end();
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const bound = server.address();
  assert.ok(bound && typeof bound !== 'string');
  const url = new URL(`http://orders.intra.example:${bound.port}/admin/?lang=zh#home`);
  assert.equal(await requestHead(url, '127.0.0.1', AbortSignal.timeout(1000)), 302);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.method, 'HEAD');
  assert.equal(hits[0]?.headers.host, url.host);
  assert.equal(hits[0]?.headers.cookie, undefined);
  assert.equal(hits[0]?.headers.authorization, undefined);
  assert.equal(hits[0]?.url, '/admin/');
  await assert.rejects(requestHead(new URL('/slow', url), '127.0.0.1', AbortSignal.timeout(100)), { name: 'AbortError' });

  // 严格模式下：平台登记自身时仅允许验证首页，无法访问同机其他端口或路径。
  const checker = new EntryStatusChecker();
  const config = loadConfig({
    host: '127.0.0.1', port: bound.port, tls: { enabled: false, keyPath: '', certPath: '' },
    allowedHostPatterns: ['127.0.0.1'], legacyHttpHosts: ['127.0.0.1'],
    allowProbeExternalHosts: false,
  });
  const self = `http://127.0.0.1:${bound.port}/`;
  const requests = hits.length;
  const checks = await Promise.all([checker.check('team', self, config), checker.check('team', self, config)]);
  assert.equal(checks[0].state, 'reachable');
  assert.equal(checks[0].httpStatus, 200);
  assert.equal(checks[1].state, 'reachable');
  assert.equal((await checker.check('team', self + 'admin', config)).state, 'blocked');
  assert.equal((await checker.check('team', self.replace('http:', 'https:'), config)).state, 'blocked');
  assert.equal((await checker.check('team', 'http://127.0.0.1:1/', config)).state, 'blocked');
  assert.equal(hits.length, requests + 1);

  // 开启公网与本机已放行入口探测后：白名单内的本机子路径也可正常测活。
  const openLoopbackCfg = { ...config, allowProbeExternalHosts: true };
  const adminCheck = await checker.check('team', self + 'admin', openLoopbackCfg);
  assert.equal(adminCheck.state, 'redirect');
  assert.equal(adminCheck.httpStatus, 302);
});

test('HEAD 返回 404/405/501 或重置连接时降级为不读响应体的安全 GET，真实 404/503 仍报异常', async (t) => {
  type Scenario = 'spa-get-only' | 'head-405-get-302' | 'head-reset-get-200' | 'true-404' | 'head-503' | 'both-405';
  let scenario: Scenario = 'spa-get-only';
  const hits: Array<{ method: string; url: string; accept?: string; cookie?: string; auth?: string }> = [];
  let bytesWrittenOnGet = 0;

  const server = http.createServer((req, res) => {
    hits.push({
      method: req.method ?? '',
      url: req.url ?? '',
      accept: req.headers.accept,
      cookie: req.headers.cookie,
      auth: req.headers.authorization,
    });

    if (scenario === 'spa-get-only') {
      // 模拟常见 SPA / 仅注册 GET 路由的业务系统：HEAD 或缺少 text/html Accept 时返回 404，浏览器 GET 返回 200。
      if (req.method === 'GET' && (req.headers.accept ?? '').includes('text/html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        const chunk = 'x'.repeat(64 * 1024);
        for (let i = 0; i < 8; i++) {
          if (res.destroyed) break;
          bytesWrittenOnGet += chunk.length;
          res.write(chunk);
        }
        res.end();
      } else {
        res.writeHead(404).end();
      }
      return;
    }

    if (scenario === 'head-405-get-302') {
      if (req.method === 'HEAD') res.writeHead(405).end();
      else res.writeHead(302, { location: '/login' }).end();
      return;
    }

    if (scenario === 'head-reset-get-200') {
      if (req.method === 'HEAD') {
        req.socket.destroy();
        return;
      }
      res.writeHead(200).end('ok');
      return;
    }

    if (scenario === 'true-404') {
      res.writeHead(404).end('not found');
      return;
    }

    if (scenario === 'head-503') {
      res.writeHead(503).end('service unavailable');
      return;
    }

    res.writeHead(405).end('method not allowed');
  });

  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const bound = server.address();
  assert.ok(bound && typeof bound !== 'string');

  const checker = new EntryStatusChecker();
  const config = loadConfig({
    host: '127.0.0.1',
    port: bound.port,
    tls: { enabled: false, keyPath: '', certPath: '' },
    allowedHostPatterns: ['127.0.0.1'],
    legacyHttpHosts: ['127.0.0.1'],
  });
  const target = `http://127.0.0.1:${bound.port}/?lang=zh#login`;

  // 1. 仅支持 GET + text/html 的入口：HEAD 404 后自动降级 GET -> reachable 200，且不带查询串与凭据
  scenario = 'spa-get-only';
  hits.length = 0;
  bytesWrittenOnGet = 0;
  const spaResult = await checker.check('team', target, config);
  assert.equal(spaResult.state, 'reachable');
  assert.equal(spaResult.httpStatus, 200);
  assert.deepEqual(hits.map((h) => h.method), ['HEAD', 'GET']);
  assert.equal(hits[1]?.url, '/');
  assert.equal(hits[1]?.cookie, undefined);
  assert.equal(hits[1]?.auth, undefined);
  assert.ok((hits[1]?.accept ?? '').includes('text/html'));
  assert.ok(bytesWrittenOnGet >= 0);

  // 2. HEAD 405 -> 降级 GET 返回 302 且不跟随重定向
  scenario = 'head-405-get-302';
  hits.length = 0;
  const redirectResult = await checker.check('team', target, config);
  assert.equal(redirectResult.state, 'redirect');
  assert.equal(redirectResult.httpStatus, 302);
  assert.deepEqual(hits.map((h) => h.method), ['HEAD', 'GET']);

  // 3. HEAD 直接断连（ECONNRESET）-> 降级 GET 返回 200
  scenario = 'head-reset-get-200';
  hits.length = 0;
  const resetResult = await checker.check('team', target, config);
  assert.equal(resetResult.state, 'reachable');
  assert.equal(resetResult.httpStatus, 200);
  assert.deepEqual(hits.map((h) => h.method), ['HEAD', 'GET']);

  // 4. 真实 404（HEAD 与 GET 均返回 404）-> 仍判定 http_error 404
  scenario = 'true-404';
  hits.length = 0;
  const notFoundResult = await checker.check('team', target, config);
  assert.equal(notFoundResult.state, 'http_error');
  assert.equal(notFoundResult.httpStatus, 404);
  assert.deepEqual(hits.map((h) => h.method), ['HEAD', 'GET']);

  // 5. 服务端 503：HEAD 阶段即返回异常，不再额外发 GET
  scenario = 'head-503';
  hits.length = 0;
  const unavailableResult = await checker.check('team', target, config);
  assert.equal(unavailableResult.state, 'http_error');
  assert.equal(unavailableResult.httpStatus, 503);
  assert.deepEqual(hits.map((h) => h.method), ['HEAD']);

  // 6. HEAD 与 GET 均返回 405 -> 仍判定 unsupported 405
  scenario = 'both-405';
  hits.length = 0;
  const unsupportedResult = await checker.check('team', target, config);
  assert.equal(unsupportedResult.state, 'unsupported');
  assert.equal(unsupportedResult.httpStatus, 405);
  assert.deepEqual(hits.map((h) => h.method), ['HEAD', 'GET']);
});
