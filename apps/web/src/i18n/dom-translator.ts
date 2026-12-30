import { EN_EXACT, EN_PATTERNS } from './en-dict.ts';

const CJK_RE = /[\u4e00-\u9fff]/;
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA', 'NOSCRIPT', 'SVG']);
const TRANSLATABLE_ATTRS = ['placeholder', 'title', 'aria-label'] as const;

interface TrackedText {
  orig: string;
  translated: string;
}

const textMap = new WeakMap<Text, TrackedText>();
const attrMap = new WeakMap<Element, Record<string, TrackedText>>();

let currentLocale: 'zh-CN' | 'en-US' = 'zh-CN';
let observer: MutationObserver | null = null;
let isApplying = false;

export function translateZhToEn(raw: string): string {
  if (!raw || !CJK_RE.test(raw)) return raw;
  const lead = raw.match(/^\s*/)?.[0] ?? '';
  const trail = raw.match(/\s*$/)?.[0] ?? '';
  const core = raw.slice(lead.length, raw.length - trail.length);
  if (!core) return raw;

  const exact = EN_EXACT[core];
  if (exact !== undefined) return `${lead}${exact}${trail}`;

  for (const [re, formatter] of EN_PATTERNS) {
    const match = core.match(re);
    if (match) {
      return `${lead}${formatter(...match)}${trail}`;
    }
  }
  return raw;
}

function shouldSkipElement(el: Element | null): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (SKIP_TAGS.has(cur.tagName)) return true;
    if (cur.hasAttribute('data-no-i18n')) return true;
    cur = cur.parentElement;
  }
  return false;
}

function translateTextNode(node: Text): void {
  if (shouldSkipElement(node.parentElement)) return;
  const cur = node.nodeValue ?? '';
  if (!cur) return;

  const prev = textMap.get(node);
  // 若当前文本就是上次译文，无需重复处理
  if (prev && cur === prev.translated) return;

  const translated = translateZhToEn(cur);
  if (translated !== cur) {
    textMap.set(node, { orig: cur, translated });
    node.nodeValue = translated;
  }
}

function restoreTextNode(node: Text): void {
  const prev = textMap.get(node);
  if (!prev) return;
  if (node.nodeValue === prev.translated) {
    node.nodeValue = prev.orig;
  }
  textMap.delete(node);
}

function translateElementAttrs(el: Element): void {
  if (shouldSkipElement(el)) return;
  let record = attrMap.get(el);
  for (const attr of TRANSLATABLE_ATTRS) {
    const val = el.getAttribute(attr);
    if (!val) continue;
    const prev = record?.[attr];
    if (prev && val === prev.translated) continue;
    const translated = translateZhToEn(val);
    if (translated !== val) {
      if (!record) {
        record = {};
        attrMap.set(el, record);
      }
      record[attr] = { orig: val, translated };
      el.setAttribute(attr, translated);
    }
  }
}

function restoreElementAttrs(el: Element): void {
  const record = attrMap.get(el);
  if (!record) return;
  for (const attr of TRANSLATABLE_ATTRS) {
    const prev = record[attr];
    if (prev && el.getAttribute(attr) === prev.translated) {
      el.setAttribute(attr, prev.orig);
    }
  }
  attrMap.delete(el);
}

function walkSubtree(root: Node, mode: 'translate' | 'restore'): void {
  if (root.nodeType === Node.TEXT_NODE) {
    if (mode === 'translate') translateTextNode(root as Text);
    else restoreTextNode(root as Text);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;

  if (root.nodeType === Node.ELEMENT_NODE) {
    const el = root as Element;
    if (mode === 'translate' && shouldSkipElement(el)) return;
    if (mode === 'translate') translateElementAttrs(el);
    else restoreElementAttrs(el);
  }

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  while (node) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (mode === 'translate') translateTextNode(node as Text);
      else restoreTextNode(node as Text);
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      if (mode === 'translate') translateElementAttrs(el);
      else restoreElementAttrs(el);
    }
    node = walker.nextNode();
  }
}

function ensureObserver(): void {
  if (observer || typeof window === 'undefined' || typeof MutationObserver === 'undefined') return;
  observer = new MutationObserver((mutations) => {
    if (isApplying || currentLocale !== 'en-US') return;
    isApplying = true;
    try {
      for (const m of mutations) {
        if (m.type === 'characterData' && m.target.nodeType === Node.TEXT_NODE) {
          translateTextNode(m.target as Text);
        } else if (m.type === 'attributes' && m.target.nodeType === Node.ELEMENT_NODE) {
          translateElementAttrs(m.target as Element);
        } else if (m.type === 'childList') {
          for (const added of m.addedNodes) {
            walkSubtree(added, 'translate');
          }
        }
      }
    } finally {
      isApplying = false;
    }
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: [...TRANSLATABLE_ATTRS],
  });
}

export function applyDomLocale(nextLocale: 'zh-CN' | 'en-US'): void {
  currentLocale = nextLocale;
  if (typeof document === 'undefined' || !document.body) return;
  isApplying = true;
  try {
    if (nextLocale === 'en-US') {
      ensureObserver();
      walkSubtree(document.body, 'translate');
    } else {
      walkSubtree(document.body, 'restore');
    }
  } finally {
    isApplying = false;
  }
}
