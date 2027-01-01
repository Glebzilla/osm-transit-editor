import type { LonLat, OsmData, OsmRelation } from '../osm/types';
import { distanceMeters } from '../osm/types';
import { isRailMode, routeMode } from '../osm/geo';

const ROAD_HIGHWAYS = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'unclassified', 'residential', 'living_street', 'service',
  'busway', 'bus_guideway',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]);
const RAILWAYS = new Set(['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge']);

/** Направление движения по oneway с учётом послабления для общественного транспорта. */
function onewayFlow(tags: Record<string, string>): 0 | 1 | -1 {
  const psv = (tags['oneway:bus'] ?? tags['oneway:psv'] ?? '').trim().toLowerCase();
  if (psv === 'no' || psv === 'false' || psv === '0') return 0;
  const raw = (tags.oneway ?? '').trim().toLowerCase();
  if (raw === 'no' || raw === 'false' || raw === '0') return 0;
  if (raw === '-1' || raw === 'reverse') return -1;
  if (raw === 'yes' || raw === '1' || raw === 'true') return 1;
  if ((tags.junction ?? '').trim().toLowerCase() === 'roundabout') return 1;
  if (tags.highway === 'motorway' || tags.highway === 'motorway_link') return 1;
  return 0;
}

interface AdjEdge {
  to: number;
  wayId: number;
  length: number;
}

interface HeapItem {
  node: number;
  dist: number;
}

class MinHeap {
  private items: HeapItem[] = [];
  get size(): number { return this.items.length; }
  push(item: HeapItem): void {
    const a = this.items;
    a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].dist <= a[i].dist) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): HeapItem | undefined {
    const a = this.items;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].dist < a[m].dist) m = l;
        if (r < a.length && a[r].dist < a[m].dist) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

export interface GapRepairTarget {
  kind: 'between' | 'closure' | 'tail' | 'head';
  afterWay: number | null;
  beforeWay: number;
  meters: number;
  from: LonLat;
  to: LonLat;
}

export interface GapRepairPath {
  wayIds: number[];
  meters: number;
}

/**
 * Проложить по загруженным данным OSM недостающие way между концом одного way маршрута
 * и началом следующего. Уже входящие в маршрут way не используются (чтобы не плодить
 * дубликаты), односторонние дороги учитываются (кроме мест, где ОТ разрешён встречный
 * проезд через oneway:bus/oneway:psv=no). Возвращает way в порядке движения.
 */
function findPathWays(
  data: OsmData,
  relation: OsmRelation,
  from: LonLat,
  to: LonLat,
  forbiddenWays: ReadonlySet<number>,
  maxMeters: number,
): GapRepairPath | null {
  const mode = routeMode(relation);
  const railMode = mode === 'tram' || isRailMode(mode) || mode === 'subway';
  const existingWays = forbiddenWays;
  const adjacency = new Map<number, AdjEdge[]>();
  const coordNodeIds = new Map<string, number>();
  const nodeCoord = new Map<number, LonLat>();
  const addEdge = (from: number, to: number, wayId: number, length: number): void => {
    let list = adjacency.get(from);
    if (!list) { list = []; adjacency.set(from, list); }
    list.push({ to, wayId, length });
  };
  for (const way of data.ways.values()) {
    if (existingWays.has(way.id)) continue;
    const tags = way.tags ?? {};
    const highway = (tags.highway ?? '').trim().toLowerCase();
    const railway = (tags.railway ?? '').trim().toLowerCase();
    const allowed = railMode ? RAILWAYS.has(railway) : ROAD_HIGHWAYS.has(highway);
    if (!allowed) continue;
    const flow = onewayFlow(tags);
    // Служебные проезды штрафуем, чтобы связка по возможности шла по обычным улицам.
    const penalty = !railMode && highway === 'service' ? 2.2 : 1;
    for (let i = 1; i < way.nodes.length; i++) {
      const aid = way.nodes[i - 1];
      const bid = way.nodes[i];
      if (aid === bid) continue;
      const na = data.nodes.get(aid);
      const nb = data.nodes.get(bid);
      if (!na || !nb) continue;
      const a: LonLat = [na.lon, na.lat];
      const b: LonLat = [nb.lon, nb.lat];
      const length = distanceMeters(a, b);
      if (length < 1e-6) continue;
      nodeCoord.set(aid, a);
      nodeCoord.set(bid, b);
      coordNodeIds.set(aid + ':' + na.lon.toFixed(7) + ',' + na.lat.toFixed(7), aid);
      // В adjacency попадают только узлы, у которых есть хотя бы одно ребро в разрешённых направлениях.
      if (flow >= 0) {
        addEdge(aid, bid, way.id, length * penalty);
        if (!adjacency.has(bid)) adjacency.set(bid, adjacency.get(bid) ?? []);
      }
      if (flow <= 0) {
        addEdge(bid, aid, way.id, length * penalty);
        if (!adjacency.has(aid)) adjacency.set(aid, adjacency.get(aid) ?? []);
      }
    }
  }
  const nearestAdjNode = (point: LonLat): number | null => {
    let best: number | null = null;
    let bestDist = Infinity;
    const limit = 25;
    for (const [id, coord] of nodeCoord) {
      if (!adjacency.has(id)) continue;
      const d = distanceMeters(point, coord);
      if (d < bestDist) { bestDist = d; best = id; }
      if (d < 0.3) return id;
      if (d > limit) continue;
    }
    if (best !== null && bestDist <= limit) return best;
    return null;
  };
  const start = nearestAdjNode(from);
  const target = nearestAdjNode(to);
  if (start === null || target === null) return null;
  if (start === target) return { wayIds: [], meters: 0 };
  const maxDist = maxMeters;
  const dist = new Map<number, number>();
  const prev = new Map<number, { from: number; wayId: number }>();
  const heap = new MinHeap();
  dist.set(start, 0);
  heap.push({ node: start, dist: 0 });
  let visited = 0;
  while (heap.size > 0) {
    const cur = heap.pop()!;
    if (cur.dist > (dist.get(cur.node) ?? Infinity) + 1e-9) continue;
    if (cur.node === target) break;
    if (++visited > 40000) break;
    for (const edge of adjacency.get(cur.node) ?? []) {
      const next = cur.dist + edge.length;
      if (next > maxDist) continue;
      if (next + 1e-6 < (dist.get(edge.to) ?? Infinity)) {
        dist.set(edge.to, next);
        prev.set(edge.to, { from: cur.node, wayId: edge.wayId });
        heap.push({ node: edge.to, dist: next });
      }
    }
  }
  if (!dist.has(target)) return null;
  const wayIds: number[] = [];
  let cur = target;
  let guard = 0;
  while (cur !== start && guard++ < 10000) {
    const step = prev.get(cur);
    if (!step) return null;
    if (wayIds[0] !== step.wayId) wayIds.unshift(step.wayId);
    cur = step.from;
  }
  if (cur !== start) return null;
  return { wayIds, meters: dist.get(target) ?? 0 };
}

/** Проложить соединительный путь для разрыва: существующие way маршрута не используются. */
export function findGapConnectorWays(data: OsmData, relation: OsmRelation, gap: GapRepairTarget): GapRepairPath | null {
  const existingWays = new Set<number>();
  for (const member of relation.members) {
    if (member.type === 'way') existingWays.add(member.ref);
  }
  return findPathWays(data, relation, gap.from, gap.to, existingWays, Math.max(800, Math.min(10000, gap.meters * 8 + 500)));
}

/**
 * Подобрать объезд для встречного участка маршрута: путь с from на to по дорогам
 * в разрешённых направлениях (oneway), не используя уже входящие в маршрут way
 * и сам встречный way.
 */
export function findWrongWayDetourWays(
  data: OsmData,
  relation: OsmRelation,
  wrongWayId: number,
  from: LonLat,
  to: LonLat,
): GapRepairPath | null {
  const existingWays = new Set<number>();
  for (const member of relation.members) {
    if (member.type === 'way') existingWays.add(member.ref);
  }
  existingWays.add(wrongWayId);
  const direct = distanceMeters(from, to);
  const maxMeters = Math.min(12000, Math.max(1500, direct * 4 + 1000));
  return findPathWays(data, relation, from, to, existingWays, maxMeters);
}
