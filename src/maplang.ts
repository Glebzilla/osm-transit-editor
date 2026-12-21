import { UN_LANGS, getLang, t, type Lang } from './i18n';

/**
 * Язык подписей на карте (независимо от языка интерфейса): улицы, остановки, маршруты, города.
 * Для тега name:<язык> берётся перевод из OSM; если его нет — транслитерация (транслит) названия.
 */

export const MAP_LANG_STORAGE_KEY = 'otc.maplang';
export const MAP_LANG_PARAM = 'maplang';

/** Язык подписей на карте: язык из списка или 'orig' — оригинальный тег name как есть, без обработки. */
export type MapLang = Lang | 'orig';

export interface MapLangMeta { code: MapLang; native: string; }

/** Языки для подписей на карте: только письменности слева направо (арабская в MapLibre без RTL-плагина не склеивается) + оригинал. */
export const MAP_LANGS: MapLangMeta[] = [
  ...UN_LANGS.filter((meta) => meta.dir === 'ltr').map((meta) => ({ code: meta.code as MapLang, native: meta.native })),
  { code: 'orig', native: 'Оригинал (name)' },
];

function normalizeLang(value: string | null | undefined): MapLang | null {
  const code = (value ?? '').trim().toLowerCase().split(/[-_]/)[0];
  if (code === 'orig' || code === 'original' || code === 'name' || code === 'local') return 'orig';
  return MAP_LANGS.some((meta) => meta.code === code) ? code as MapLang : null;
}

let currentMapLang: MapLang = 'ru';
let explicitChoice = false;

export function getMapLang(): MapLang {
  return currentMapLang;
}

/** Код языка для accept-language Nominatim: для «оригинала» нейтрально спрашиваем по-русски. */
export function nominatimLang(): string {
  return currentMapLang === 'orig' ? 'ru' : currentMapLang;
}

/** Пользователь явно выбирал язык карты (иначе он следует за языком интерфейса). */
export function hasExplicitMapLang(): boolean {
  return explicitChoice;
}

function readStoredMapLang(): MapLang | null {
  try { return normalizeLang(localStorage.getItem(MAP_LANG_STORAGE_KEY)); } catch { return null; }
}

export function initMapLang(): void {
  let fromUrl: MapLang | null = null;
  try { fromUrl = normalizeLang(new URL(window.location.href).searchParams.get(MAP_LANG_PARAM)); } catch { /* ignore */ }
  const stored = readStoredMapLang();
  if (fromUrl) {
    currentMapLang = fromUrl;
    explicitChoice = true;
  } else if (stored) {
    currentMapLang = stored;
    explicitChoice = true;
  } else {
    // По умолчанию подписи на карте — на языке интерфейса.
    currentMapLang = normalizeLang(getLang()) ?? 'ru';
    explicitChoice = false;
  }
  syncMapLangSelect();
}

export function syncMapLangSelect(): void {
  const select = document.getElementById('maplang-select') as HTMLSelectElement | null;
  if (!select) return;
  // Подпись пункта «Оригинал (name)» переводим вручную: список строится до запуска наблюдателя i18n.
  const orig = select.querySelector('option[value="orig"]');
  if (orig) orig.textContent = t('Оригинал (name)');
  select.value = currentMapLang;
}

export function setMapLang(lang: MapLang, options?: { persist?: boolean }): void {
  const next = normalizeLang(lang) ?? 'ru';
  const persist = options?.persist !== false;
  const changed = next !== currentMapLang;
  currentMapLang = next;
  if (persist) {
    explicitChoice = true;
    try { localStorage.setItem(MAP_LANG_STORAGE_KEY, next); } catch { /* ignore */ }
    try {
      const url = new URL(window.location.href);
      if (next === getLang()) url.searchParams.delete(MAP_LANG_PARAM);
      else url.searchParams.set(MAP_LANG_PARAM, next);
      window.history.replaceState(window.history.state, '', url.toString());
    } catch { /* ignore */ }
  }
  syncMapLangSelect();
  if (changed || persist) window.dispatchEvent(new CustomEvent('otc-maplang', { detail: next }));
}

/** Заполняет список «Язык карты» в настройках (окно «О программе»). */
export function initMapLangSelect(): void {
  const select = document.getElementById('maplang-select') as HTMLSelectElement | null;
  if (select) {
    select.textContent = '';
    for (const meta of MAP_LANGS) {
      const option = document.createElement('option');
      option.value = meta.code;
      option.textContent = meta.code === 'orig' ? t('Оригинал (name)') : meta.native;
      select.appendChild(option);
    }
    select.value = currentMapLang;
    select.addEventListener('change', () => setMapLang(select.value as MapLang));
  }
  syncMapLangSelect();
}

// ── Транслитерация (кириллица → латиница) ────────────────────────────────────
const CYR_TO_LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i', й: 'y',
  к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f',
  х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
  // украинский, белорусский, татарский, казахский и др.
  і: 'i', ї: 'yi', є: 'ye', ґ: 'g', ў: 'u', ә: 'a', ө: 'o', ү: 'u', ң: 'n', һ: 'h', җ: 'zh',
  қ: 'q', ғ: 'gh', ұ: 'u', ҳ: 'h', ҷ: 'j', ӯ: 'u',
};

/** Транслит кириллицы в латиницу; символы других письменностей остаются как есть. */
export function transliterate(text: string): string {
  if (!text) return '';
  let out = '';
  for (const ch of text) {
    const lower = ch.toLowerCase();
    const mapped = CYR_TO_LAT[lower];
    if (mapped === undefined) { out += ch; continue; }
    const upper = ch !== lower;
    out += upper && mapped ? mapped.charAt(0).toUpperCase() + mapped.slice(1) : mapped;
  }
  return out;
}

/** Текст на языке карты: для русского — как есть, для остальных — транслит (если это не латиница, она не меняется). */
export function mapText(text: string | undefined | null, lang: MapLang = currentMapLang): string {
  const value = (text ?? '').trim();
  if (!value) return '';
  return lang === 'ru' || lang === 'orig' ? value : transliterate(value);
}

/**
 * Название объекта на языке карты:
 *  1) name:<язык> из OSM, если есть;
 *  2) для русского — исходный name (если нет — name:ru);
 *  3) для остальных языков — транслит исходного name (если name нет — name:en / name:ru).
 * Если ничего нет — пустая строка.
 */
export function localizedName(tags: Record<string, string> | undefined | null, lang: MapLang = currentMapLang): string {
  if (!tags) return '';
  const name = (tags.name ?? '').trim();
  // «Оригинал» — просто тег name как есть, без переводов и транслитерации.
  if (lang === 'orig') return name;
  const direct = (tags['name:' + lang] ?? '').trim();
  if (direct) return direct;
  if (lang === 'ru') {
    return name || (tags['name:ru'] ?? '').trim();
  }
  if (name) return transliterate(name);
  const en = (tags['name:en'] ?? '').trim();
  if (en) return en;
  const ru = (tags['name:ru'] ?? '').trim();
  return ru ? transliterate(ru) : '';
}
