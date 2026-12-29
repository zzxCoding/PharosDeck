import assert from 'node:assert/strict';
import test from 'node:test';
import { openExternalSafely, type OpenableWindowLike } from '../src/utils/safe-open.ts';

test('安全打开外部链接：不向 window.open 传 noopener 避免 Chrome 误判拦截，先断开 opener 再跳转', () => {
  const calls: Array<{ url?: string; target?: string; features?: string }> = [];
  const events: string[] = [];
  let openerVal: unknown = { fakeParent: true };
  let navigatedUrl = '';

  const fakeWin: OpenableWindowLike = {
    get opener() {
      return openerVal;
    },
    set opener(v: unknown) {
      openerVal = v;
      events.push(`opener=${String(v)}`);
    },
    location: {
      replace(u: string) {
        navigatedUrl = u;
        events.push(`replace=${u}`);
      },
    },
  };

  const ok = openExternalSafely('https://orders.intra.example/detail/1001', (url, target, features) => {
    calls.push({ url, target, features });
    return fakeWin;
  });

  assert.equal(ok, true);
  assert.deepEqual(calls, [{ url: 'about:blank', target: '_blank', features: undefined }]);
  assert.equal(openerVal, null);
  assert.equal(navigatedUrl, 'https://orders.intra.example/detail/1001');
  // 严格保证先清空 opener 再跳转外部目标
  assert.deepEqual(events, [
    'opener=null',
    'replace=https://orders.intra.example/detail/1001',
  ]);
});

test('浏览器真实拦截弹窗时返回 false 且不抛错', () => {
  const ok = openExternalSafely('https://orders.intra.example/', () => null);
  assert.equal(ok, false);
});
