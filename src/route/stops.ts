import type { LonLat, OsmData, OsmNode } from '../osm/types';
import { distanceMeters, wayCoords } from '../osm/types';

export interface PlatformRef {
  type: 'node' | 'way';
  id: number;
}

export interface StopCandidate {
  node: OsmNode;
  platform?: PlatformRef;
  label: string;
  lon: number;
  lat: number;
}

export interface PlatformCandidate {
  ref: PlatformRef;
  label: string;
  /** Условная точка платформы (для way — среднее вершин; для точных задач есть nearestPointOnPlatformCandidate). */
  lon: number;
  lat: number;
  /** Геометрия way-платформы (линия или замкнутый полигон). */
  geom?: LonLat[];
  /** way-платформа замкнута (площадь). */
  closed?: boolean;
}

/** Резолвер актуальной позиции узла: учитывает перенесённые и новые точки. */
export type NodePointResolver = (id: number) => LonLat | null;

function privatePoint(data: OsmData, id: number, resolve?: NodePointResolver): LonLat | null {
  const custom = resolve?.(id);
  if (custom) return custom;
  const node = data.nodes.get(id);
  return node ? [node.lon, node.lat] : null;
}

interface PlatformLookupIndex {
  nodes: Array<{ id: number; lon: number; lat: number }>;
  ways: Array<{ id: number; coords: LonLat[]; closed: boolean }>;
}

/** Один раз собрать платформы области, чтобы не перебирать все nodes/ways для каждой остановки. */
function buildPlatformLookupIndex(data: OsmData, resolve?: NodePointResolver): PlatformLookupIndex {
  const nodes: PlatformLookupIndex['nodes'] = [];
  for (const node of data.nodes.values()) {
    if (node.tags['public_transport'] !== 'platform' && node.tags.railway !== 'platform') continue;
    const point = privatePoint(data, node.id, resolve) ?? [node.lon, node.lat];
    nodes.push({ id: node.id, lon: point[0], lat: point[1] });
  }
  const ways: PlatformLookupIndex['ways'] = [];
  for (const way of data.ways.values()) {
    if (way.tags['public_transport'] !== 'platform' && way.tags.railway !== 'platform') continue;
    const coords = wayCoords(way, data);
    if (coords.length === 0) continue;
    ways.push({ id: way.id, coords, closed: isClosedCoords(coords) });
  }
  return { nodes, ways };
}

function platformForIndexed(
  node: OsmNode,
  nodePoint: LonLat,
  index: PlatformLookupIndex,
): PlatformRef | undefined {
  let best: PlatformRef | undefined;
  let bestDistance = 80;
  for (const other of index.nodes) {
    if (other.id === node.id) continue;
    const d = distanceMeters(nodePoint, [other.lon, other.lat]);
    if (d < bestDistance) {
      bestDistance = d;
      best = { type: 'node', id: other.id };
    }
  }
  for (const way of index.ways) {
    // Для линии/полигона ищем ближайшую к остановке точку на геометрии, а не среднее вершин.
    const nearest = nearestPointOnPlatformGeom(way.coords, nodePoint, way.closed);
    const d = distanceMeters(nodePoint, nearest);
    if (d < bestDistance) {
      bestDistance = d;
      best = { type: 'way', id: way.id };
    }
  }
  return best;
}

function isClosedCoords(coords: LonLat[]): boolean {
  return coords.length >= 4 && distanceMeters(coords[0], coords[coords.length - 1]) <= 1;
}

/** Точка внутри замкнутого кольца (lon/lat) — ray casting. */
export function pointInLonLatRing(lon: number, lat: number, ring: LonLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const crosses = (yi > lat) !== (yj > lat);
    if (crosses && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Ближайшая точка на геометрии way-платформы (линии или полигона) к target. */
export function nearestPointOnPlatformGeom(coords: LonLat[], target: LonLat, closed = false): LonLat {
  const n = coords.length;
  if (n === 0) return [target[0], target[1]];
  if (n === 1) return [coords[0][0], coords[0][1]];
  const sameEnds = distanceMeters(coords[0], coords[n - 1]) <= 1;
  const isClosed = closed || sameEnds;
  if (isClosed && pointInLonLatRing(target[0], target[1], coords)) return [target[0], target[1]];
  let best: LonLat = [coords[0][0], coords[0][1]];
  let bestDist = Infinity;
  const segCount = isClosed ? (sameEnds ? n - 1 : n) : n - 1;
  for (let i = 0; i < segCount; i++) {
    const a = coords[i];
    const b = coords[(i + 1) % n];
    const point = projectOnSegment(target, a, b);
    const d = distanceMeters(target, point);
    if (d < bestDist) {
      bestDist = d;
      best = point;
    }
  }
  return best;
}

/** Ближайшая к target точка платформы-кандидата (узла или геометрии way). */
export function nearestPointOnPlatformCandidate(platform: PlatformCandidate, target: LonLat): LonLat {
  if (platform.geom && platform.geom.length > 0) {
    return nearestPointOnPlatformGeom(platform.geom, target, !!platform.closed);
  }
  return [platform.lon, platform.lat];
}

/** Ближайшая к target точка платформы по ссылке (с учётом перенесённых/новых узлов). */
export function nearestPointOnPlatform(
  data: OsmData,
  ref: PlatformRef,
  target: LonLat,
  resolve?: NodePointResolver,
): LonLat | null {
  if (ref.type === 'node') {
    return privatePoint(data, ref.id, resolve);
  }
  const way = data.ways.get(ref.id);
  if (!way) return null;
  const coords = wayCoords(way, data);
  if (coords.length === 0) return null;
  return nearestPointOnPlatformGeom(coords, target, isClosedCoords(coords));
}

/**
 * Старая схема: highway=bus_stop без public_transport=stop_position/platform —
 * это платформа/павильон остановки (часто с bench/shelter), а не stop_position на дороге.
 * В обычном PTv2 режиме её считаем платформой и предлагаем создать stop_position на дороге;
 * в экспериментальном PTv3 (Refined) highway=bus_stop — сама остановка, как и раньше.
 */
function isOldSchemeBusStop(tags: Record<string, string>): boolean {
  return tags.highway === 'bus_stop'
    && tags['public_transport'] !== 'stop_position'
    && tags['public_transport'] !== 'platform';
}

export function collectStops(data: OsmData, resolve?: NodePointResolver, refined = false): StopCandidate[] {
  const out: StopCandidate[] = [];
  const platformIndex = buildPlatformLookupIndex(data, resolve);
  for (const node of data.nodes.values()) {
    const pt = node.tags['public_transport'];
    const isPlatform = pt === 'platform' || node.tags.railway === 'platform'
      || (!refined && isOldSchemeBusStop(node.tags));
    if (isPlatform) continue;
    const isStop = pt === 'stop_position';
    const isBus = node.tags.highway === 'bus_stop' && (refined || !isOldSchemeBusStop(node.tags));
    const isTram = node.tags.railway === 'tram_stop';
    if (!isStop && !isBus && !isTram) continue;
    const point = privatePoint(data, node.id, resolve) ?? [node.lon, node.lat];
    out.push({
      node,
      platform: platformForIndexed(node, point, platformIndex),
      label: node.tags.name || node.tags.ref || ('Остановка ' + node.id),
      lon: point[0],
      lat: point[1],
    });
  }
  return out;
}

/** Все платформы области: узлы и линии (для линии — центр). */
export function collectPlatforms(data: OsmData, resolve?: NodePointResolver, refined = false): PlatformCandidate[] {
  const out: PlatformCandidate[] = [];
  for (const node of data.nodes.values()) {
    const isPlatform = node.tags['public_transport'] === 'platform'
      || node.tags.railway === 'platform'
      || (!refined && isOldSchemeBusStop(node.tags));
    if (!isPlatform) continue;
    const point = privatePoint(data, node.id, resolve) ?? [node.lon, node.lat];
    out.push({
      ref: { type: 'node', id: node.id },
      label: node.tags.name || node.tags.ref || ('Платформа ' + node.id),
      lon: point[0],
      lat: point[1],
    });
  }
  for (const way of data.ways.values()) {
    if (way.tags['public_transport'] !== 'platform' && way.tags.railway !== 'platform') continue;
    const coords = wayCoords(way, data);
    if (coords.length === 0) continue;
    let lon = 0; let lat = 0;
    for (const c of coords) { lon += c[0]; lat += c[1]; }
    out.push({
      ref: { type: 'way', id: way.id },
      label: way.tags.name || way.tags.ref || ('Платформа ' + way.id),
      lon: lon / coords.length,
      lat: lat / coords.length,
      geom: coords.map((c) => [c[0], c[1]] as LonLat),
      closed: isClosedCoords(coords),
    });
  }
  return out;
}

export function nearestStop(stops: StopCandidate[], lon: number, lat: number, maxMeters: number): StopCandidate | null {
  let best: StopCandidate | null = null;
  let bestDistance = maxMeters;
  for (const stop of stops) {
    const d = distanceMeters([lon, lat], [stop.lon, stop.lat]);
    if (d < bestDistance) {
      bestDistance = d;
      best = stop;
    }
  }
  return best;
}

export type StopSnapMode = 'bus' | 'tram' | 'trolleybus' | 'rail';

export interface SnapResult {
  lon: number;
  lat: number;
  wayId: number;
  mode: StopSnapMode;
  distance: number;
}

function wayMode(tags: Record<string, string>): StopSnapMode | null {
  const railway = tags.railway ?? '';
  if (railway === 'tram' || railway === 'light_rail' || railway === 'subway') return 'tram';
  if (railway === 'rail' || railway === 'narrow_gauge') return 'rail';
  if (!tags.highway) return null;
  if (tags.trolley_wire === 'yes' || tags.trolleybus === 'yes') return 'trolleybus';
  return 'bus';
}

/** Точка на отрезке a-b, ближайшая к p (в метрах, локальная проекция). */
function projectOnSegment(p: LonLat, a: LonLat, b: LonLat): LonLat {
  const latRad = (p[1] * Math.PI) / 180;
  const mx = (lon: number): number => lon * 111320 * Math.cos(latRad);
  const my = (lat: number): number => lat * 110540;
  const ax = mx(a[0]);
  const ay = my(a[1]);
  const bx = mx(b[0]);
  const by = my(b[1]);
  const px = mx(p[0]);
  const py = my(p[1]);
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** Ближайшая точка на дороге или рельсах в радиусе maxMeters. */
export function snapToWay(data: OsmData, lon: number, lat: number, maxMeters: number): SnapResult | null {
  const p: LonLat = [lon, lat];
  let best: SnapResult | null = null;
  for (const way of data.ways.values()) {
    const mode = wayMode(way.tags);
    if (!mode) continue;
    const coords = wayCoords(way, data);
    for (let i = 1; i < coords.length; i++) {
      const point = projectOnSegment(p, coords[i - 1], coords[i]);
      const distance = distanceMeters(p, point);
      if (distance <= maxMeters && (!best || distance < best.distance)) {
        best = { lon: point[0], lat: point[1], wayId: way.id, mode, distance };
      }
    }
  }
  return best;
}

/** Центр платформы (узла или линии) по ссылке. */
export function platformPoint(data: OsmData, ref: PlatformRef, resolve?: NodePointResolver): LonLat | null {
  if (ref.type === 'node') {
    const node = data.nodes.get(ref.id);
    const point = privatePoint(data, ref.id, resolve);
    return point ?? (node ? [node.lon, node.lat] : null);
  }
  const way = data.ways.get(ref.id);
  if (!way) return null;
  const coords = wayCoords(way, data);
  if (coords.length === 0) return null;
  let lon = 0; let lat = 0;
  for (const c of coords) { lon += c[0]; lat += c[1]; }
  return [lon / coords.length, lat / coords.length];
}
