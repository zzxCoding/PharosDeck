/**
 * 安全打开外部标签页并准确检测浏览器弹窗拦截：
 *
 * HTML 规范规定 window.open(url, '_blank', 'noopener,noreferrer') 即使成功打开也会返回 null，
 * 直接按返回值判断会把已成功打开的标签误报为“被拦截”，进而导致用户点重试重复打开。
 *
 * 此处先打开 about:blank（被拦截时准确返回 null，放行时返回 Window 引用），
 * 随后立即同步断开 win.opener = null，再通过 location.replace 跳转目标地址；
 * 配合全局 Referrer-Policy: no-referrer 与 <meta name="referrer" content="no-referrer">，
 * 既保持严格的页面隔离（noopener / noreferrer），又彻底消除误报与重复打开。
 */

export interface OpenableWindowLike {
  opener: unknown;
  location: { replace(url: string): void };
}

export type WindowOpenFn = (
  url?: string,
  target?: string,
  features?: string,
) => OpenableWindowLike | null;

export function openExternalSafely(
  url: string,
  openFn: WindowOpenFn = (u, t, f) => window.open(u, t, f),
): boolean {
  const win = openFn('about:blank', '_blank');
  if (!win) return false;
  try {
    win.opener = null;
  } catch {
    // 部分受限环境 opener 只读，继续安全跳转
  }
  win.location.replace(url);
  return true;
}

/**
 * 面向人工单次点击（如兜底清单中的单个“打开”按钮），直接通过 rel="noopener noreferrer" 锚点打开，
 * 避免依赖 window.open 返回值。
 */
export function openExternalViaAnchor(url: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
  }
}
