import type { OsmData, OsmElement, OsmMember, OsmNode, OsmRelation, OsmWay } from './types';
import { emptyData } from './types';

function tagsOf(el: Element): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const child of Array.from(el.children)) {
    if (child.tagName === 'tag') {
      const k = child.getAttribute('k');
      const v = child.getAttribute('v');
      if (k && v !== null) tags[k] = v;
    }
  }
  return tags;
}

function numberAttr(el: Element, name: string): number | null {
  const raw = el.getAttribute(name);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function parseOsmXml(xml: string): OsmData {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const error = doc.querySelector('parsererror');
  if (error) throw new Error('OSM XML: ' + error.textContent);
  const root = doc.documentElement;
  if (root.tagName !== 'osm') throw new Error('OSM XML: ожидался элемент <osm>');

  const data = emptyData();

  for (const el of Array.from(root.children)) {
    if (el.getAttribute('visible') === 'false') continue;

    if (el.tagName === 'node') {
      const id = numberAttr(el, 'id');
      const lat = numberAttr(el, 'lat');
      const lon = numberAttr(el, 'lon');
      if (id === null || lat === null || lon === null) continue;
      const node: OsmNode = { type: 'node', id, version: numberAttr(el, 'version') ?? 1, lat, lon, tags: tagsOf(el) };
      data.nodes.set(id, node);
    } else if (el.tagName === 'way') {
      const id = numberAttr(el, 'id');
      if (id === null) continue;
      const nodes: number[] = [];
      for (const child of Array.from(el.children)) {
        if (child.tagName === 'nd') {
          const ref = numberAttr(child, 'ref');
          if (ref !== null) nodes.push(ref);
        }
      }
      const way: OsmWay = { type: 'way', id, version: numberAttr(el, 'version') ?? 1, nodes, tags: tagsOf(el) };
      data.ways.set(id, way);
    } else if (el.tagName === 'relation') {
      const id = numberAttr(el, 'id');
      if (id === null) continue;
      const members: OsmMember[] = [];
      for (const child of Array.from(el.children)) {
        if (child.tagName !== 'member') continue;
        const type = child.getAttribute('type');
        const ref = numberAttr(child, 'ref');
        if (!type || ref === null) continue;
        if (type !== 'node' && type !== 'way' && type !== 'relation') continue;
        members.push({ type, ref, role: child.getAttribute('role') ?? '' });
      }
      const relation: OsmRelation = { type: 'relation', id, version: numberAttr(el, 'version') ?? 1, members, tags: tagsOf(el) };
      data.relations.set(id, relation);
    }
  }

  return data;
}

export function mergeElements(data: OsmData, elements: OsmElement[]): void {
  for (const el of elements) {
    if (el.type === 'node') data.nodes.set(el.id, el);
    else if (el.type === 'way') data.ways.set(el.id, el);
    else data.relations.set(el.id, el);
  }
}
