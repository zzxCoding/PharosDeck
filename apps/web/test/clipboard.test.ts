import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { copyToClipboard } from '../src/utils/clipboard.ts';

// 用一次性替身覆盖浏览器对象，避免接触操作系统的剪贴板。
function browser(t: TestContext, options: { secure: boolean; write?: () => Promise<void>; denied?: boolean }) {
  const calls: string[] = [];
  class Element {
    isConnected = true;
    focus() { calls.push('恢复焦点'); }
  }
  const textarea = {
    value: '', style: {}, setAttribute() {}, select() {}, focus() {},
    setSelectionRange(start: number, end: number) {
      assert.deepEqual([start, end], [0, textarea.value.length]);
    },
    remove() { calls.push('移除'); },
  };
  const dialog = { appendChild() { calls.push('挂载到弹窗'); } };
  const globals = {
    window: { isSecureContext: options.secure },
    navigator: { clipboard: options.write ? { writeText: options.write } : undefined },
    HTMLElement: Element,
    document: {
      activeElement: new Element(),
      createElement: () => textarea,
      querySelectorAll: () => [{}, dialog],
      execCommand(command: string) {
        calls.push(command);
        if (options.denied) throw new Error('拒绝复制');
        return true;
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  return { textarea, calls };
}

test('安全页面优先使用浏览器剪贴板', async (t) => {
  let copied = false;
  const { calls } = browser(t, { secure: true, write: async () => { copied = true; } });
  assert.equal(await copyToClipboard('示例'), true);
  assert.equal(copied, true);
  assert.deepEqual(calls, []);
});

test('内网 HTTP 无剪贴板 API 时在最上层弹窗复制并清除临时文本', async (t) => {
  const { calls, textarea } = browser(t, { secure: false });
  assert.equal(await copyToClipboard('示例\n配置'), true);
  assert.deepEqual(calls, ['挂载到弹窗', 'copy', '移除', '恢复焦点']);
  assert.equal(textarea.value, '');
});

test('两种复制方式都被拒绝时返回失败并恢复焦点', async (t) => {
  const { calls, textarea } = browser(t, {
    secure: true, write: async () => { throw new Error('拒绝访问'); }, denied: true,
  });
  assert.equal(await copyToClipboard('示例'), false);
  assert.deepEqual(calls, ['挂载到弹窗', 'copy', '移除', '恢复焦点']);
  assert.equal(textarea.value, '');
});
