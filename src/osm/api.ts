import { parseOsmXml } from './parse';
import type { BBox, OsmData } from './types';

const API = 'https://api.openstreetmap.org/api/0.6';

/** Сколько ждать ответа OSM API, прежде чем сдаться (медленный интернет). */
const REQUEST_TIMEOUT_MS = 60000;

async function getXml(url: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<string> {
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
export async function fetchRelation(id: number): Promise<OsmData> {
  const url = API + '/relation/' + id;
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
