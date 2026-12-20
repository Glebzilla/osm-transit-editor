import { parseOsmXml } from './parse';
import type { BBox, OsmData } from './types';

const API = 'https://api.openstreetmap.org/api/0.6';

/** Сколько ждать ответа OSM API, прежде чем сдаться (медленный интернет). */
const REQUEST_TIMEOUT_MS = 60000;

/** OSM API вернул 429 (слишком много запросов/данных): глобальная пауза для всех запросов. */
export class OsmRateLimitError extends Error {
  retryAfterMs: number;
  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.name = 'OsmRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

let apiBlockedUntil = 0;

export function isOsmRateLimitError(error: unknown): error is OsmRateLimitError {
  return error instanceof OsmRateLimitError
    || (error instanceof Error && error.name === 'OsmRateLimitError');
}

/** Сколько ещё действует глобальная пауза OSM API, мс. */
export function osmApiBlockedMs(): number {
  return Math.max(0, apiBlockedUntil - Date.now());
}

function rateLimitDelayMs(response: Response, text: string): number {
  const header = Number(response.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return Math.round(header * 1000);
  const match = /try again in\s+(\d+)\s*(?:sec|second)/i.exec(text)
    ?? /через\s+(\d+)\s*сек/i.exec(text);
  if (match) return Math.max(5000, Number(match[1]) * 1000);
  return 60000;
}

async function getXml(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<string> {
  const blocked = apiBlockedUntil - Date.now();
  if (blocked > 0) {
    throw new OsmRateLimitError(
      'OSM API временно ограничил частоту запросов — повторите через ' + Math.ceil(blocked / 1000) + ' с',
      blocked,
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/xml' },
      signal: controller.signal,
      // Всегда свежие теги из OSM: иначе браузерный кэш может отдать старый цвет маршрута,
      // и он «меняется» только после догрузки полного отношения.
      cache: 'no-store',
    });
    if (!response.ok) {
      const text = await response.text();
      if (response.status === 429) {
        const delay = rateLimitDelayMs(response, text);
        apiBlockedUntil = Math.max(apiBlockedUntil, Date.now() + delay + 1000);
        // Не все fetch-ошибки несут русский текст — сохраняем исходный ответ OSM для логов.
        const raw = text.replace(/\s+/g, ' ').slice(0, 160);
        throw new OsmRateLimitError(
          'OSM API 429: слишком много запросов/данных — пауза ' + Math.ceil(delay / 1000) + ' с'
          + (raw ? ' (' + raw + ')' : ''),
          delay,
        );
      }
      throw new Error('OSM API ' + response.status + ': ' + text.slice(0, 200));
    }
    return await response.text();
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('OSM API не ответил за ' + Math.round(timeoutMs / 1000) + ' с — попробуйте ещё раз');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBBox(bbox: BBox, options?: { timeoutMs?: number }): Promise<OsmData> {
  const { west, south, east, north } = bbox;
  const url = API + '/map?bbox=' + [west, south, east, north].join(',');
  return parseOsmXml(await getXml(url, options?.timeoutMs));
}

export async function fetchRelationFull(id: number): Promise<OsmData> {
  const url = API + '/relation/' + id + '/full';
  return parseOsmXml(await getXml(url));
}

/** Только само отношение (теги и состав), без участников — для мастер-маршрутов и их дочерних маршрутов. */
export interface OsmRelationHistoryEntry {
  version: number;
  changeset: number;
  timestamp: string;
  user: string;
  visible: boolean;
}

/** История версий отношения из OSM API (для панели «История изменений»). */
export async function fetchRelationHistory(id: number): Promise<OsmRelationHistoryEntry[]> {
  const xml = await getXml(API + '/relation/' + id + '/history');
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('OSM XML: ошибка разбора истории отношения');
  const out: OsmRelationHistoryEntry[] = [];
  for (const el of Array.from(doc.documentElement.children)) {
    if (el.tagName !== 'relation') continue;
    const version = Number(el.getAttribute('version'));
    if (!Number.isFinite(version)) continue;
    out.push({
      version,
      changeset: Number(el.getAttribute('changeset') ?? 0),
      timestamp: el.getAttribute('timestamp') ?? '',
      user: el.getAttribute('user') ?? '',
      visible: el.getAttribute('visible') !== 'false',
    });
  }
  out.sort((a, b) => a.version - b.version);
  return out;
}

export async function fetchRelation(id: number): Promise<OsmData> {
  const url = API + '/relation/' + id;
  return parseOsmXml(await getXml(url));
}

/** Несколько отношений по id одним запросом; отсутствующие/удалённые просто не попадают в ответ. */
export async function fetchRelationsByIds(ids: number[]): Promise<OsmData> {
  if (ids.length === 0) return { nodes: new Map(), ways: new Map(), relations: new Map() };
  const url = API + '/relations?relations=' + ids.join(',');
  return parseOsmXml(await getXml(url));
}

/** Один элемент OSM (node/way/relation) без участников — для актуализации версии при конфликте загрузки. */
export async function fetchElement(type: 'node' | 'way' | 'relation', id: number): Promise<OsmData> {
  const url = API + '/' + type + '/' + id;
  return parseOsmXml(await getXml(url));
}

/** Конкретная (старая) версия элемента — нужна как база для 3-way слияния при конфликте загрузки. */
export async function fetchElementVersion(type: 'node' | 'way' | 'relation', id: number, version: number): Promise<OsmData> {
  const url = API + '/' + type + '/' + id + '/' + version;
  return parseOsmXml(await getXml(url));
}

/** Родительские отношения, ссылающиеся на данное (например, route_master). */
export async function fetchRelationParents(id: number): Promise<OsmData> {
  const url = API + '/relation/' + id + '/relations';
  return parseOsmXml(await getXml(url));
}

/** Все отношения, где way состоит членом (нужно перед резкой way). */
export async function fetchWayRelations(wayId: number): Promise<OsmData> {
  const url = API + '/way/' + wayId + '/relations';
  return parseOsmXml(await getXml(url));
}
