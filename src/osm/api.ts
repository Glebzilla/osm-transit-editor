import { parseOsmXml } from './parse';
import type { BBox, OsmData } from './types';

const API = 'https://api.openstreetmap.org/api/0.6';

async function getXml(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { Accept: 'application/xml' },
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error('OSM API ' + response.status + ': ' + text.slice(0, 200));
  }
  return response.text();
}

export async function fetchBBox(bbox: BBox): Promise<OsmData> {
  const { west, south, east, north } = bbox;
  const url = API + '/map?bbox=' + [west, south, east, north].join(',');
  return parseOsmXml(await getXml(url));
}

export async function fetchRelationFull(id: number): Promise<OsmData> {
  const url = API + '/relation/' + id + '/full';
  return parseOsmXml(await getXml(url));
}

/** Все отношения, где way состоит членом (нужно перед резкой way). */
export async function fetchWayRelations(wayId: number): Promise<OsmData> {
  const url = API + '/way/' + wayId + '/relations';
  return parseOsmXml(await getXml(url));
}
