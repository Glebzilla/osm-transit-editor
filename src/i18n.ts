import core from './i18n-core.json';

export type Lang = 'ru' | 'en' | 'ar' | 'zh' | 'fr' | 'es';

export interface LangMeta {
  code: Lang;
  /** Самоназвание языка (как в списке выбора). */
  native: string;
  dir: 'ltr' | 'rtl';
}

/** Официальные языки ООН: русский, английский, французский, испанский, китайский, арабский. */
export const UN_LANGS: LangMeta[] = [
  { code: 'ru', native: 'Русский', dir: 'ltr' },
  { code: 'en', native: 'English', dir: 'ltr' },
  { code: 'fr', native: 'Français', dir: 'ltr' },
  { code: 'es', native: 'Español', dir: 'ltr' },
  { code: 'zh', native: '中文', dir: 'ltr' },
  { code: 'ar', native: 'العربية', dir: 'rtl' },
];

const LANG_STORAGE_KEY = 'otc.lang';
const translations = core.translations as Record<string, Record<string, string>>;

function normalizeKey(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

const maps: Partial<Record<Lang, Map<string, string>>> = {};
for (const meta of UN_LANGS) {
  if (meta.code === 'ru') continue;
  const dict = translations[meta.code];
  if (!dict) continue;
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(dict)) {
    if (typeof value === 'string' && value.trim()) map.set(normalizeKey(key), value);
  }
  maps[meta.code] = map;
}

function normalizeLang(value: string | null | undefined): Lang | null {
  const code = (value ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return UN_LANGS.some((meta) => meta.code === code) ? code as Lang : null;
}

/** Языки из того же культурного круга, для которых по умолчанию показываем русский. */
const RU_RELATED = new Set(['ru', 'uk', 'be', 'kk', 'ky', 'uz', 'tg', 'tk', 'az', 'hy', 'ka', 'mo']);

function detectFromNavigator(): Lang | null {
  if (typeof navigator === 'undefined') return null;
  const list = Array.isArray(navigator.languages) && navigator.languages.length > 0
    ? navigator.languages
    : (navigator.language ? [navigator.language] : []);
  for (const raw of list) {
    const exact = normalizeLang(raw);
    if (exact) return exact;
  }
  for (const raw of list) {
    const base = String(raw ?? '').trim().toLowerCase().split(/[-_]/)[0];
    if (RU_RELATED.has(base)) return 'ru';
  }
  return null;
}

function detectLang(): Lang {
  // 1) явный выбор в ссылке (?lang=...) — всегда главнее
  try {
    const url = new URL(window.location.href);
    const fromUrl = normalizeLang(url.searchParams.get('lang'));
    if (fromUrl) return fromUrl;
  } catch { /* ignore */ }
  // 2) ранее выбранный пользователем язык
  try {
    const stored = normalizeLang(localStorage.getItem(LANG_STORAGE_KEY));
    if (stored) return stored;
  } catch { /* ignore */ }
  // 3) первая загрузка без сохранённого выбора — по языку браузера
  const fromBrowser = detectFromNavigator();
  if (fromBrowser) return fromBrowser;
  // Если браузер на неподдерживаемом языке (de, de-DE и т. п.) — английский;
  // если язык не определился вовсе — русский.
  try {
    const nav = (navigator.language ?? '').toLowerCase();
    if (nav) return nav.startsWith('ru') ? 'ru' : 'en';
  } catch { /* ignore */ }
  return 'ru';
}

let currentLang: Lang = 'ru';

/** Перевод строки по словарю текущего языка; если перевода нет — возвращает исходный русский текст. */
export function t(ruText: string): string {
  if (currentLang === 'ru') return ruText;
  const lead = /^\s*/.exec(ruText)?.[0] ?? '';
  const trail = /\s*$/.exec(ruText)?.[0] ?? '';
  const key = normalizeKey(ruText);
  if (!key) return ruText;
  const translated = maps[currentLang]?.get(key);
  return translated ? lead + translated + trail : ruText;
}

/** Перевод строки-шаблона с подстановкой {name}. */
export function tFormat(ruText: string, vars: Record<string, string | number>): string {
  let out = t(ruText);
  for (const [key, value] of Object.entries(vars)) out = out.split('{' + key + '}').join(String(value));
  return out;
}

export function getLang(): Lang {
  return currentLang;
}

export function langMeta(lang: Lang = currentLang): LangMeta {
  return UN_LANGS.find((meta) => meta.code === lang) ?? UN_LANGS[0];
}

const trackedTexts = new Set<Text>();
const origText = new WeakMap<Text, string>();
const appliedText = new WeakMap<Text, string>();
const trackedAttrs: Array<{ el: Element; attr: string }> = [];
const trackedAttrKeys = new WeakSet<Element>();
const origAttr = new WeakMap<Element, Record<string, string>>();
const appliedAttr = new WeakMap<Element, Record<string, string>>();
const TRANSLATABLE_ATTRS = ['title', 'placeholder', 'aria-label'];
let applying = false;
let observer: MutationObserver | null = null;

function skipElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA' || tag === 'CODE';
}

function applyTextNode(node: Text): void {
  if (skipElement(node.parentElement)) return;
  const cur = node.nodeValue ?? '';
  if (!cur.trim()) return;
  const prevApplied = appliedText.get(node);
  const prevOrig = origText.get(node);
  // Если значение изменило приложение (не наш перевод) — считаем его новым исходником.
  if (!origText.has(node) || (cur !== prevApplied && cur !== prevOrig)) {
    origText.set(node, cur);
    trackedTexts.add(node);
  }
  const source = origText.get(node) ?? cur;
  const next = t(source);
  if (next !== cur) {
    applying = true;
    node.nodeValue = next;
    appliedText.set(node, next);
    applying = false;
  } else {
    appliedText.set(node, cur);
  }
}

function applyAttr(el: Element, attr: string): void {
  const value = el.getAttribute(attr);
  if (value === null || !value.trim()) return;
  const orig = origAttr.get(el) ?? {};
  const applied = appliedAttr.get(el) ?? {};
  if (!(attr in orig) || (value !== applied[attr] && value !== orig[attr])) {
    orig[attr] = value;
    if (!trackedAttrKeys.has(el)) {
      trackedAttrKeys.add(el);
      el.setAttribute('data-i18n-tracked', '1');
    }
    if (!trackedAttrs.some((item) => item.el === el && item.attr === attr)) trackedAttrs.push({ el, attr });
  }
  const source = orig[attr];
  const next = t(source);
  if (next !== value) {
    applying = true;
    el.setAttribute(attr, next);
    applied[attr] = next;
    origAttr.set(el, orig);
    appliedAttr.set(el, applied);
    applying = false;
  } else {
    applied[attr] = value;
    origAttr.set(el, orig);
    appliedAttr.set(el, applied);
  }
}

function translateTree(root: Node): void {
  if (root.nodeType === Node.TEXT_NODE) {
    applyTextNode(root as Text);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
  const element = root as Element;
  if (element.nodeType === Node.ELEMENT_NODE && skipElement(element)) return;
  if (element.nodeType === Node.ELEMENT_NODE) {
    for (const attr of TRANSLATABLE_ATTRS) applyAttr(element, attr);
  }
  const doc = element.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => skipElement(node.parentElement) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) applyTextNode(node);
  for (const el of Array.from(element.querySelectorAll('[title], [placeholder], [aria-label]'))) {
    if (skipElement(el)) continue;
    for (const attr of TRANSLATABLE_ATTRS) applyAttr(el, attr);
  }
}

function reapplyAll(): void {
  for (const node of trackedTexts) {
    if (!node.isConnected) continue;
    const source = origText.get(node);
    if (source === undefined) continue;
    const next = t(source);
    applying = true;
    if (node.nodeValue !== next) node.nodeValue = next;
    appliedText.set(node, next);
    applying = false;
  }
  for (const { el, attr } of trackedAttrs) {
    if (!el.isConnected) continue;
    const orig = origAttr.get(el);
    if (!orig || !(attr in orig)) continue;
    const next = t(orig[attr]);
    applying = true;
    if (el.getAttribute(attr) !== next) el.setAttribute(attr, next);
    const applied = appliedAttr.get(el) ?? {};
    applied[attr] = next;
    appliedAttr.set(el, applied);
    applying = false;
  }
}

function ensureObserver(): void {
  if (observer || typeof MutationObserver === 'undefined' || !document.body) return;
  observer = new MutationObserver((records) => {
    if (applying || currentLang === 'ru') return;
    for (const record of records) {
      if (record.type === 'characterData' && record.target.nodeType === Node.TEXT_NODE) {
        const node = record.target as Text;
        if (!node.parentElement || !node.parentElement.closest('[data-i18n-dynamic]')) applyTextNode(node);
      } else if (record.type === 'attributes' && record.target.nodeType === Node.ELEMENT_NODE) {
        const attr = record.attributeName;
        if (attr && TRANSLATABLE_ATTRS.includes(attr)) applyAttr(record.target as Element, attr);
      } else if (record.type === 'childList') {
        for (const added of Array.from(record.addedNodes)) {
          if (added.nodeType === Node.TEXT_NODE) applyTextNode(added as Text);
          else if (added.nodeType === Node.ELEMENT_NODE) translateTree(added);
        }
      }
    }
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: TRANSLATABLE_ATTRS,
  });
}

function syncLangSelect(): void {
  const select = document.getElementById('lang-select') as HTMLSelectElement | null;
  if (select) select.value = currentLang;
}

function applyDocumentLang(): void {
  const meta = langMeta();
  document.documentElement.lang = meta.code;
  document.documentElement.dir = meta.dir;
  document.body?.classList.toggle('lang-rtl', meta.dir === 'rtl');
}

export function setLang(lang: Lang, options?: { persist?: boolean }): void {
  const next = normalizeLang(lang) ?? 'ru';
  currentLang = next;
  if (options?.persist !== false) {
    try { localStorage.setItem(LANG_STORAGE_KEY, next); } catch { /* ignore */ }
    try {
      const url = new URL(window.location.href);
      if (next === 'ru') url.searchParams.delete('lang');
      else url.searchParams.set('lang', next);
      window.history.replaceState(window.history.state, '', url.toString());
    } catch { /* ignore */ }
  }
  applyDocumentLang();
  syncLangSelect();
  reapplyAll();
  translateTree(document.body);
  ensureObserver();
  window.dispatchEvent(new CustomEvent('otc-lang', { detail: next }));
}

/** Инициализация i18n: язык из ?lang= / localStorage, перевод DOM, список языков в «О программе». */
export function initI18n(): void {
  currentLang = detectLang();
  const select = document.getElementById('lang-select') as HTMLSelectElement | null;
  if (select) {
    select.textContent = '';
    for (const meta of UN_LANGS) {
      const option = document.createElement('option');
      option.value = meta.code;
      option.textContent = meta.native;
      select.appendChild(option);
    }
    select.value = currentLang;
    select.addEventListener('change', () => setLang(select.value as Lang));
  }
  applyDocumentLang();
  syncLangSelect();
  translateTree(document.body);
  window.setTimeout(() => {
    ensureObserver();
    if (currentLang !== 'ru') reapplyAll();
  }, 0);
}

export function refreshI18nDom(): void {
  if (currentLang === 'ru') return;
  translateTree(document.body);
}
