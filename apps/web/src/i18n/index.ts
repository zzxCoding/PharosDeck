import { ref } from 'vue';
import { applyDomLocale, translateZhToEn } from './dom-translator.ts';

export type AppLocale = 'zh-CN' | 'en-US';

const STORAGE_KEY = 'pd_locale';

function detectInitialLocale(): AppLocale {
  if (typeof window === 'undefined') return 'zh-CN';
  const stored = window.localStorage.getItem(STORAGE_KEY);
  if (stored === 'en-US' || stored === 'zh-CN') return stored;
  return 'zh-CN';
}

export const locale = ref<AppLocale>(detectInitialLocale());

export function setLocale(next: AppLocale): void {
  locale.value = next;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // 忽略本地存储配额异常
    }
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = next === 'en-US' ? 'en' : 'zh-CN';
    applyDomLocale(next);
  }
}

export function toggleLocale(): void {
  setLocale(locale.value === 'zh-CN' ? 'en-US' : 'zh-CN');
}

export function initI18n(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale.value === 'en-US' ? 'en' : 'zh-CN';
  applyDomLocale(locale.value);
}

/** 轻量显式翻译函数：传入中文原文，在英文模式下返回英文译文 */
export function t(zhText: string, enOverride?: string): string {
  if (locale.value !== 'en-US') return zhText;
  if (enOverride !== undefined) return enOverride;
  return translateZhToEn(zhText);
}

export { translateZhToEn };
