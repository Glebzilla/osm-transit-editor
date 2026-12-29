import type { Feature, FeatureCollection, LineString, MultiLineString, Point, Polygon } from 'geojson';
import type { BBox, LonLat, OsmData, OsmNode, OsmRelation, OsmWay } from './types';
import { distanceMeters, wayCoords } from './types';
import { hasDrivableRoadProfile, roadProfileForWay } from '../roadStyle';

export interface RouteInfo {
  id: number;
  name: string;
  ref: string;
  route: string;
  color: string;
  slot: number;
}

function hash(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0; let g = 0; let b = 0;
  if (hp < 1) { r = c; g = x; }
  else if (hp < 2) { r = x; g = c; }
  else if (hp < 3) { g = c; b = x; }
  else if (hp < 4) { g = x; b = c; }
  else if (hp < 5) { r = x; b = c; }
  else { r = c; b = x; }
  const m = l - c / 2;
  const to = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return '#' + to(r) + to(g) + to(b);
}

export function routeColor(key: string): string {
  const hue = hash(key) % 360;
  return hslToHex(hue, 0.78, 0.62);
}

export function routeInfo(relation: OsmRelation, slot: number): RouteInfo {
  const ref = relation.tags.ref ?? '';
  const name = relation.tags.name ?? ('Маршрут ' + (ref || relation.id));
  const key = ref || name || String(relation.id);
  return {
    id: relation.id,
    name,
    ref,
    route: relation.tags.route ?? '',
    color: routeColor(key),
    slot,
  };
}

/**
 * Уровень OSM layer для 3D-высоты: -4…-1 — подземные уровни (тоннели/метро),
 * 1…3 — мосты и эстакады. Без layer: bridge=* → +1, tunnel=* → -1.
 * Наземные линии без явных тегов остаются на 0.
 */
function wayElevationLevel(tags: Record<string, string>): number {
  const raw = (tags.layer ?? '').trim().replace(',', '.');
  if (raw !== '' && Number.isFinite(Number(raw))) {
    const value = Math.round(Number(raw));
    return Math.max(-4, Math.min(3, value));
  }
  const bridge = (tags.bridge ?? '').trim().toLowerCase();
  if (bridge && bridge !== 'no') return 1;
  const tunnel = (tags.tunnel ?? '').trim().toLowerCase();
  if (tunnel && tunnel !== 'no') return -1;
  return 0;
}

export interface RouteLineDetailed {
  coords: LonLat[];
  /** Уровень OSM layer для каждого отрезка coords[i] → coords[i+1] (длина = coords.length - 1). */
  segmentLevels: number[];
  /** Односторонний ли way у каждого отрезка (true — oneway, смещать модельки не нужно). */
  segmentOneway: boolean[];
  /** Ширина проезжей части (м) и ширина полосы (м) для каждого отрезка — для правой крайней полосы. */
  segmentRoadWidthM: number[];
  segmentLaneWidthM: number[];
  /** id way и направление движения по нему (+1 вдоль way.nodes, -1 против) для каждого отрезка. */
  segmentWayIds: number[];
  segmentDirections: number[];
}

/** Является ли way односторонним по тегам OSM (включая неявные oneway). */
export function isOneWayRoadTags(tags: Record<string, string>): boolean {
  const raw = (tags.oneway ?? '').trim().toLowerCase();
  if (raw === 'no' || raw === 'false' || raw === '0') return false;
  if (raw === 'yes' || raw === '1' || raw === 'true' || raw === '-1' || raw === 'reverse') return true;
  if ((tags.junction ?? '').trim().toLowerCase() === 'roundabout') return true;
  if (tags.highway === 'motorway' || tags.highway === 'motorway_link') return true;
  return false;
}

/** Линии маршрута вместе с уровнями (мосты/тоннели) по каждому отрезку. */
export function routeLinesDetailed(relation: OsmRelation, data: OsmData): RouteLineDetailed[] {
  const lines: RouteLineDetailed[] = [];
  let currentCoords: LonLat[] = [];
  let currentLevels: number[] = [];
  let currentOneway: boolean[] = [];
  let currentRoadWidthM: number[] = [];
  let currentLaneWidthM: number[] = [];
  let currentWayIds: number[] = [];
  let currentDirections: number[] = [];

  const flush = () => {
    if (currentCoords.length > 1) {
      lines.push({
        coords: currentCoords, segmentLevels: currentLevels, segmentOneway: currentOneway,
        segmentRoadWidthM: currentRoadWidthM, segmentLaneWidthM: currentLaneWidthM,
        segmentWayIds: currentWayIds, segmentDirections: currentDirections,
      });
    }
    currentCoords = [];
    currentLevels = [];
    currentOneway = [];
    currentRoadWidthM = [];
    currentLaneWidthM = [];
    currentWayIds = [];
    currentDirections = [];
  };

  const firstStop = relation.members.find((member) =>
    member.type === 'node' && (member.role === 'stop' || member.role.startsWith('stop_')));
  const firstStopNode = firstStop ? data.nodes.get(firstStop.ref) : undefined;
  const firstAnchor: LonLat | null = firstStopNode ? [firstStopNode.lon, firstStopNode.lat] : null;
  let firstWay = true;
  for (const member of relation.members) {
    if (member.type !== 'way') continue;
    // платформы-линии (role=platform) — не путь маршрута, а объект остановки
    if (member.role === 'platform') continue;
    const way = data.ways.get(member.ref);
    if (!way) continue;
    let coords = wayCoords(way, data);
    if (coords.length < 2) continue;

    let reversed = false;
    if (firstWay && firstAnchor) {
      const dStart = distanceMeters(firstAnchor, coords[0]);
      const dEnd = distanceMeters(firstAnchor, coords[coords.length - 1]);
      if (dEnd < dStart) { coords = [...coords].reverse(); reversed = !reversed; }
    }
    firstWay = false;
    if (currentCoords.length > 0) {
      const last: LonLat = currentCoords[currentCoords.length - 1];
      const first = coords[0];
      const end = coords[coords.length - 1];
      if (distanceMeters(last, end) < distanceMeters(last, first)) {
        coords = [...coords].reverse();
        reversed = !reversed;
      }
      if (distanceMeters(last, coords[0]) > 2) flush();
    }
    const directionSign = reversed ? -1 : 1;

    const level = wayElevationLevel(way.tags);
    const oneway = isOneWayRoadTags(way.tags);
    // Ширину реального полотна (и правую крайнюю полосу) знаем только для автомобильных дорог;
    // у пешеходных/вело путей оно другое, туда смещение по полосам не применяем.
    const roadProfile = hasDrivableRoadProfile(way.tags) ? roadProfileForWay(way.tags) : null;
    const roadWidthM = roadProfile ? roadProfile.widthM : 0;
    const laneWidthM = roadProfile ? roadProfile.laneWidthM : 0;
    for (const coord of coords) {
      if (currentCoords.length === 0) {
        currentCoords.push(coord);
      } else {
        currentCoords.push(coord);
        currentLevels.push(level);
        currentOneway.push(oneway);
        currentRoadWidthM.push(roadWidthM);
        currentLaneWidthM.push(laneWidthM);
        currentWayIds.push(way.id);
        currentDirections.push(directionSign);
      }
    }
  }
  flush();
  return lines;
}

export function routeLines(relation: OsmRelation, data: OsmData): LonLat[][] {
  return routeLinesDetailed(relation, data).map((line) => line.coords);
}

/** Максимум параллельных линий маршрутов на общей дороге (как в 2D). */
export const MAX_ROUTE_LANES = 4;

/** Направления прохождения way в маршруте: 1 — вдоль way.nodes, -1 — против, 2 — встречается в обе стороны. */
export function relationWayDirections(relation: OsmRelation, data: OsmData): Map<number, number> {
  const dirs = new Map<number, number>();
  const firstStop = relation.members.find((member) =>
    member.type === 'node' && (member.role === 'stop' || member.role.startsWith('stop_')));
  const firstStopNode = firstStop ? data.nodes.get(firstStop.ref) : undefined;
  const firstAnchor: LonLat | null = firstStopNode ? [firstStopNode.lon, firstStopNode.lat] : null;
  let firstWay = true;
  let prevLast: LonLat | null = null;
  for (const member of relation.members) {
    if (member.type !== 'way' || member.role === 'platform') continue;
    const way = data.ways.get(member.ref);
    if (!way) continue;
    let coords = wayCoords(way, data);
    if (coords.length < 2) continue;
    let reversed = false;
    if (firstWay && firstAnchor) {
      if (distanceMeters(firstAnchor, coords[coords.length - 1]) < distanceMeters(firstAnchor, coords[0])) reversed = true;
    }
    firstWay = false;
    if (prevLast) {
      if (distanceMeters(prevLast, coords[coords.length - 1]) < distanceMeters(prevLast, coords[0])) reversed = !reversed;
    }
    if (reversed) coords = [...coords].reverse();
    prevLast = coords[coords.length - 1];
    const sign = reversed ? -1 : 1;
    const existing = dirs.get(way.id);
    if (existing === undefined) dirs.set(way.id, sign);
    else if (existing !== sign) dirs.set(way.id, 2);
  }
  return dirs;
}

/** Жадная раскладка маршрутов по параллельным полосам на общих дорогах (та же логика, что в 2D). */
export function assignRouteLanes(groups: RouteGroup[], data: OsmData): Map<number, number> {
  const lanes = new Map<number, number>();
  const sorted = [...groups].sort((a, b) =>
    String(a.label ?? '').localeCompare(String(b.label ?? ''), 'ru', { numeric: true })
    || String(a.name ?? '').localeCompare(String(b.name ?? ''), 'ru')
    || a.relation.id - b.relation.id);
  const entries: Array<{ dirs: Map<number, number>; color: number }> = [];
  for (const group of sorted) {
    const dirs = relationWayDirections(group.relation, data);
    const forbidden = new Set<number>();
    for (const prev of entries) {
      let conflict = false;
      const small = dirs.size <= prev.dirs.size ? dirs : prev.dirs;
      const big = small === dirs ? prev.dirs : dirs;
      for (const [wayId, sign] of small) {
        const other = big.get(wayId);
        if (other !== undefined && (other === sign || other === 2 || sign === 2)) {
          conflict = true;
          break;
        }
      }
      if (conflict) forbidden.add(prev.color);
    }
    // Не ограничиваем число параллельных линий: все маршруты на общей дороге
    // получают свои номера, иначе 5-й и следующие накладывались бы на 4-й.
    let color = 0;
    while (forbidden.has(color)) color++;
    entries.push({ dirs, color });
    lanes.set(group.relation.id, color);
  }
  return lanes;
}

/**
 * Горизонтальное смещение ломаной на offsetMeters вправо от направления движения
 * (отрицательное — влево). Возвращает столько же точек; на поворотах miter
 * ограничен, чтобы линия не выворачивалась.
 */
export function offsetLineLonLat(coords: LonLat[], offsetMeters: number): LonLat[] {
  if (Math.abs(offsetMeters) < 0.01 || coords.length < 2) return coords.map((c) => [c[0], c[1]] as LonLat);
  const n = coords.length;
  const lat0 = coords.reduce((sum, c) => sum + c[1], 0) / n;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  const segNormals: Array<{ x: number; y: number }> = new Array(Math.max(0, n - 1));
  let lastNormal = { x: 0, y: 1 };
  for (let i = 0; i < n - 1; i++) {
    const dx = (coords[i + 1][0] - coords[i][0]) * kx;
    const dy = (coords[i + 1][1] - coords[i][1]) * ky;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) { segNormals[i] = { ...lastNormal }; continue; }
    // В координатах (X восток, Y север) правая нормаль к курсу (dx,dy) — (dy, -dx).
    const nx = dy / len;
    const ny = -dx / len;
    segNormals[i] = { x: nx, y: ny };
    lastNormal = segNormals[i];
  }
  // Заполняем нулевые сегменты нормалью следующего ненулевого.
  for (let i = n - 2; i >= 0; i--) {
    const sm = segNormals[i];
    if (Math.abs(sm.x) < 1e-9 && Math.abs(sm.y) < 1e-9) segNormals[i] = i + 1 < n - 1 ? segNormals[i + 1] : lastNormal;
  }
  const closed = n >= 3 && distanceMeters(coords[0], coords[n - 1]) <= 0.6;
  const vertexNormal = (i: number): { x: number; y: number; scale: number } => {
    if (!closed && i === 0) return { ...segNormals[0], scale: 1 };
    if (!closed && i === n - 1) return { ...segNormals[n - 2], scale: 1 };
    const prev = closed && i === 0 ? segNormals[n - 2] : segNormals[i - 1];
    const next = closed && i === n - 1 ? segNormals[0] : segNormals[i];
    const sx = prev.x + next.x;
    const sy = prev.y + next.y;
    const sl = Math.hypot(sx, sy);
    if (sl < 1e-4) return { ...next, scale: 1 };
    const nx = sx / sl;
    const ny = sy / sl;
    const dot = nx * next.x + ny * next.y;
    const scale = dot > 0.05 ? Math.min(2, 1 / Math.max(0.5, dot)) : 1;
    return { x: nx, y: ny, scale };
  };
  const out: LonLat[] = [];
  for (let i = 0; i < n; i++) {
    const vn = vertexNormal(i);
    const shift = offsetMeters * vn.scale;
    out.push([
      coords[i][0] + (vn.x * shift) / kx,
      coords[i][1] + (vn.y * shift) / ky,
    ]);
  }
  return out;
}

/**
 * Смещение линии маршрута от оси дороги (м; + вправо по ходу, − влево) для номера полосы
 * laneIndex (0 — ближайшая к правому краю полосы при правостороннем движении).
 * Линии укладываются внутрь полотна дороги, начиная от правого края (левого для
 * левостороннего движения): первая — по центру крайней полосы, следующие — левее/правее
 * к центру, с поджатием шага, если полос маршрутов больше, чем помещается в свою половину.
 * Для не-дорог (railway, footway и т.п.) сохраняется прежнее фиксированное смещение.
 */
export function routeLaneOffsetMeters(
  roadWidthM: number,
  laneWidthM: number,
  oneway: boolean,
  laneIndex: number,
  leftHandTraffic: boolean,
  laneCount?: number,
): number {
  const lane = Math.max(0, Number.isFinite(laneIndex) ? Math.floor(laneIndex) : 0);
  const total = Math.max(lane + 1, Number.isFinite(laneCount) ? Math.floor(laneCount!) : lane + 1);
  const side = leftHandTraffic ? -1 : 1;
  if (!(roadWidthM > 0) || !(laneWidthM > 0)) {
    // Не-дороги (рельсы, тропы) без ширины полотна: компактный симметричный пучок
    // вокруг оси, а не разнесение на десятки метров при большом числе маршрутов.
    const count = Math.max(1, Number.isFinite(laneCount) ? Math.floor(laneCount!) : lane + 1);
    if (count <= 1) return 0;
    const step = Math.min(0.8, 4.2 / Math.max(1, count - 1));
    const centered = lane - (count - 1) / 2;
    return side * centered * step;
  }
  // Линии лежат плотной группой от самого края проезжей части (правого, либо левого
  // при левостороннем движении), а не по центрам полос. Шаг — четверть полосы,
  // чтобы в одну полосу помещались 3–4 линии рядом друг с другом.
  const halfWidth = roadWidthM / 2;
  const minFromCenter = oneway ? -halfWidth + 0.05 : Math.min(halfWidth * 0.08, 0.25);
  const edgeToEdgeSpan = oneway ? halfWidth - minFromCenter : halfWidth - minFromCenter;
  // Крайняя линия стоит в половине шага от края; k-я линия — (k + 0.5) шага от края.
  // Шаг — не больше четверти полосы (3–4 линии на полосу), но если машин/маршрутов
  // на дороге больше, чем помещается, шаг поджимается, чтобы все уместились на полотне.
  const maxStepToFit = Math.max(0.001, edgeToEdgeSpan / Math.max(0.5, total - 0.5));
  const step = Math.min(laneWidthM / 4, maxStepToFit);
  const offsetFromCenter = Math.max(minFromCenter, halfWidth - (lane + 0.5) * step);
  return side * offsetFromCenter;
}

/**
 * Горизонтальное смещение ломаной с разным offset (м, + вправо по ходу) на каждом отрезке.
 * На стыках отрезков с разной шириной дороги точка ставится на пересечение смещённых
 * линий соседних отрезков (miter ограничен, чтобы не выворачиваться на острых углах).
 */
export function offsetLineLonLatPerSegment(coords: LonLat[], segmentOffsetsM: number[]): LonLat[] {
  const n = coords.length;
  if (n < 2) return coords.map((c) => [c[0], c[1]] as LonLat);
  const first = segmentOffsetsM[0] ?? 0;
  let constant = true;
  for (let i = 1; i < n - 1; i++) {
    if (Math.abs((segmentOffsetsM[i] ?? 0) - first) > 0.005) { constant = false; break; }
  }
  if (constant) return offsetLineLonLat(coords, first);
  const nSeg = n - 1;
  let latSum = 0;
  for (const c of coords) latSum += c[1];
  const lat0 = latSum / n;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  const segNormals: Array<{ x: number; y: number }> = new Array(nSeg);
  let lastNormal = { x: 0, y: 1 };
  for (let i = 0; i < nSeg; i++) {
    const dx = (coords[i + 1][0] - coords[i][0]) * kx;
    const dy = (coords[i + 1][1] - coords[i][1]) * ky;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) { segNormals[i] = { ...lastNormal }; continue; }
    const normal = { x: dy / len, y: -dx / len };
    segNormals[i] = normal;
    lastNormal = normal;
  }
  const closed = n >= 3 && distanceMeters(coords[0], coords[n - 1]) <= 0.6;
  const out: LonLat[] = [];
  for (let i = 0; i < n; i++) {
    if (!closed && i === 0) {
      const normal = segNormals[0];
      const off = segmentOffsetsM[0] ?? 0;
      out.push([coords[0][0] + (normal.x * off) / kx, coords[0][1] + (normal.y * off) / ky]);
      continue;
    }
    if (!closed && i === n - 1) {
      const normal = segNormals[n - 2];
      const off = segmentOffsetsM[n - 2] ?? 0;
      out.push([coords[i][0] + (normal.x * off) / kx, coords[i][1] + (normal.y * off) / ky]);
      continue;
    }
    const prevIdx = closed && i === 0 ? n - 2 : i - 1;
    const nextIdx = closed && i === n - 1 ? 0 : i;
    const n1 = segNormals[prevIdx];
    const n2 = segNormals[nextIdx];
    const o1 = segmentOffsetsM[prevIdx] ?? 0;
    const o2 = segmentOffsetsM[nextIdx] ?? 0;
    const det = n1.x * n2.y - n1.y * n2.x;
    let vx = 0;
    let vy = 0;
    if (Math.abs(det) > 1e-4) {
      // Точка пересечения двух смещённых прямых: v·n1 = o1, v·n2 = o2.
      vx = (o1 * n2.y - o2 * n1.y) / det;
      vy = (o2 * n1.x - o1 * n2.x) / det;
      const maxOff = Math.max(Math.abs(o1), Math.abs(o2), 1e-6);
      const vlen = Math.hypot(vx, vy);
      if (vlen > maxOff * 2) {
        vx *= (maxOff * 2) / vlen;
        vy *= (maxOff * 2) / vlen;
      }
    } else {
      const sx = n1.x + n2.x;
      const sy = n1.y + n2.y;
      const sl = Math.hypot(sx, sy);
      if (sl < 1e-4) {
        const off = o2;
        vx = n2.x * off;
        vy = n2.y * off;
      } else {
        const nx = sx / sl;
        const ny = sy / sl;
        const dot = nx * n2.x + ny * n2.y;
        const scale = dot > 0.05 ? Math.min(2, 1 / Math.max(0.5, dot)) : 1;
        const off = (o1 + o2) / 2;
        vx = nx * off * scale;
        vy = ny * off * scale;
      }
    }
    out.push([coords[i][0] + vx / kx, coords[i][1] + vy / ky]);
  }
  return out;
}

export function routeFeature(relation: OsmRelation, data: OsmData, slot: number): Feature<MultiLineString | LineString> | null {
  const lines = routeLines(relation, data);
  if (lines.length === 0) return null;
  const info = routeInfo(relation, slot);
  const properties = {
    id: info.id,
    name: info.name,
    ref: info.ref,
    route: info.route,
    color: info.color,
    slot,
  };
  if (lines.length === 1) {
    return { type: 'Feature', geometry: { type: 'LineString', coordinates: lines[0] }, properties };
  }
  return { type: 'Feature', geometry: { type: 'MultiLineString', coordinates: lines }, properties };
}

export function pointFeature(node: OsmNode, properties: Record<string, unknown>, coords?: LonLat): Feature<Point> {
  const point = coords ?? [node.lon, node.lat];
  return { type: 'Feature', geometry: { type: 'Point', coordinates: point }, properties };
}

export function centroid(coords: LonLat[]): LonLat | null {
  if (coords.length === 0) return null;
  let lon = 0;
  let lat = 0;
  for (const c of coords) { lon += c[0]; lat += c[1]; }
  return [lon / coords.length, lat / coords.length];
}

export function wayFeature(way: OsmWay, data: OsmData): Feature<LineString> | null {
  const coords = wayCoords(way, data);
  if (coords.length < 2) return null;
  return {
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: coords },
    properties: { id: way.id, ...way.tags },
  };
}

export function isClosed(coords: LonLat[]): boolean {
  if (coords.length < 4) return false;
  return distanceMeters([coords[0][0], coords[0][1]], [coords[coords.length - 1][0], coords[coords.length - 1][1]]) < 1;
}

export function platformFeature(way: OsmWay, data: OsmData): Feature<Polygon | LineString> | null {
  const coords = wayCoords(way, data);
  if (coords.length < 2) return null;
  const properties = { id: way.id, ...way.tags };
  if (isClosed(coords)) {
    return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [coords] }, properties };
  }
  return { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties };
}

export function bboxOf(coords: LonLat[]): BBox | null {
  if (coords.length === 0) return null;
  let west = coords[0][0];
  let east = coords[0][0];
  let south = coords[0][1];
  let north = coords[0][1];
  for (const c of coords) {
    west = Math.min(west, c[0]); east = Math.max(east, c[0]);
    south = Math.min(south, c[1]); north = Math.max(north, c[1]);
  }
  return { west, south, east, north };
}

export function routeBounds(relations: OsmRelation[], data: OsmData): BBox | null {
  const all: LonLat[] = [];
  for (const relation of relations) {
    const lines = routeLines(relation, data);
    for (const line of lines) all.push(...line);
    // Если у маршрута нет way (например, повреждённое отношение) или остановки
    // выходят за линию — границы всё равно считаем по остановкам/платформам,
    // чтобы приближение к маршруту работало.
    for (const member of relation.members) {
      if (member.type === 'node') {
        const node = data.nodes.get(member.ref);
        if (node) all.push([node.lon, node.lat]);
      } else if (member.type === 'way' && member.role === 'platform') {
        const way = data.ways.get(member.ref);
        if (way) all.push(...wayCoords(way, data));
      }
    }
  }
  return bboxOf(all);
}

export function collection(features: Feature[]): FeatureCollection {
  return { type: 'FeatureCollection', features };
}

/** Роль остановки в отношении маршрута: обычная или только вход/выход (PTv2). */
export function isStopRole(role: string): boolean {
  return role === 'stop' || role === 'stop_entry_only' || role === 'stop_exit_only';
}

export type RouteMode = 'bus' | 'tram' | 'trolleybus' | 'rail' | 'suburban' | 'long_distance' | 'subway' | 'bicycle' | 'foot' | 'horse' | 'ski';

/** Рельсовый (ЖД/электричка) режим маршрута в любом из вариантов. */
export function isRailMode(mode: RouteMode | null | undefined): boolean {
  return mode === 'rail' || mode === 'suburban' || mode === 'long_distance';
}

export interface RouteGroup {
  key: string;
  mode: RouteMode;
  ref: string;
  name: string;
  relation: OsmRelation;
  color: string;
  /** Цвета из OSM: colour + colour:route_bulb (если заданы), иначе один цвет из палитры. */
  colors: string[];
  /** Только реальные цвета из тегов colour / colour:route_bulb; пусто, если тегов нет. */
  osmColors: string[];
  /** Цвета софитов спереди: 0, 1 (один по центру) или 2 (слева, справа); повторы сохраняются. */
  bulbColors: string[];
  slot: number;
  label: string;
}

function routeTokenMode(token: string): RouteMode | null {
  switch (token) {
    case 'bus': return 'bus';
    case 'tram': return 'tram';
    case 'trolleybus': return 'trolleybus';
    case 'subway': return 'subway';
    case 'train':
    case 'light_rail':
    case 'monorail':
    case 'narrow_gauge':
    case 'railway': return 'rail';
    case 'bicycle':
    case 'mtb': return 'bicycle';
    case 'foot':
    case 'hiking':
    case 'walking':
    case 'pedestrian': return 'foot';
    case 'horse': return 'horse';
    case 'ski': return 'ski';
    default: return null;
  }
}

/**
 * Разделить ЖД-маршруты на пригородные и дальнего следования по тегам.
 * Основные признаки: service=regional/commuter/suburban/local vs service=long_distance/
 * international/night/sleeper, passenger=..., а также название/оператор/ref (запасной вариант).
 */
function classifyRailRoute(token: string, tags: Record<string, string>): RouteMode {
  if (token === 'light_rail' || token === 'monorail' || token === 'narrow_gauge') return 'suburban';
  const service = (tags.service ?? '').trim().toLowerCase();
  const passenger = (tags.passenger ?? '').trim().toLowerCase();
  const longSet = new Set(['long_distance', 'long-distance', 'international', 'night', 'sleeper', 'car_shuttle', 'charter', 'tourism']);
  const suburbanSet = new Set(['regional', 'commuter', 'suburban', 'local', 'short_distance', 'short-distance']);
  if (longSet.has(service) || longSet.has(passenger)) return 'long_distance';
  if (suburbanSet.has(service) || suburbanSet.has(passenger)) return 'suburban';
  const text = [tags.name, tags.ref, tags.operator, tags.network, tags.description, tags.route]
    .filter(Boolean).join(' ').toLowerCase();
  if (/пригород|электричк|электропоезд|\bмцд\b|цппк|мтппк|рэк|suburban|commuter|regional|s-bahn|sbahn|\brer\b|cercan|pendel|regio/.test(text)) {
    return 'suburban';
  }
  if (/скорый|пассажирск|дальн|международ|поезд\s*№|long[ _-]?distance|intercity|eurostar|\btgv\b|\bice\b|frecciarossa|nightjet|amtrak|railjet|итальянск|сапсан|стрела/.test(text)) {
    return 'long_distance';
  }
  // Российские номера дальних поездов: 001Э, 104В, 380Э (до 3 цифр + буква);
  // пригородные электрички обычно 4 цифры (6336).
  const ref = (tags.ref ?? '').trim();
  if (/^\d{1,3}[a-zа-я]$/i.test(ref)) return 'long_distance';
  if (/^\d{4}$/.test(ref)) return 'suburban';
  return 'suburban';
}

/**
 * Режим маршрута: ОТ (bus, tram, trolleybus, suburban, long_distance, subway) и остальные
 * показываемые маршруты (bicycle, foot, horse, ski); null — неизвестный/непоказываемый тип.
 * Значение route может быть составным через «;» (например, foot;hiking).
 */
export function routeMode(relation: OsmRelation): RouteMode | null {
  const raw = relation.tags.route ?? '';
  for (const part of raw.split(';')) {
    const token = part.trim().toLowerCase();
    const mode = routeTokenMode(token);
    if (!mode) continue;
    if (mode === 'rail') return classifyRailRoute(token, relation.tags ?? {});
    return mode;
  }
  return null;
}

/** Номер маршрута из названия, если тег ref не задан (например, «Автобус №29 …» → «29»). */
function routeRefFromName(name: string): string {
  const match = /^\s*(?:(?:пригородный|скорый|пассажирский)\s+)?(?:автобус|троллейбус|трамвай|электробус|электропоезд|электричка|поезд|паровоз|метро|маршрут(?:ное\s+такси)?|bus|trolleybus|tramway|tram|ebus|train|metro|subway)(?![a-zа-яё])[\s.:-]*(?:№|no\.?\s*|n\s*)?([0-9]+[a-zа-яё]*(?:[-–][0-9a-zа-яё]+)?)/i.exec(name);
  return match ? match[1] : '';
}

export function routeModeLabel(mode: RouteMode): string {
  switch (mode) {
    case 'tram': return 'Т';
    case 'trolleybus': return 'Тб';
    case 'suburban': return 'Э';
    case 'rail':
    case 'long_distance': return 'ЖД';
    case 'subway': return 'М';
    case 'bicycle': return 'В';
    case 'foot': return 'П';
    case 'horse': return 'К';
    case 'ski': return 'Л';
    default: return 'А';
  }
}

const OSM_COLOR_NAMES: Record<string, string> = {
  red: '#e53935', darkred: '#b71c1c', orange: '#fb8c00', yellow: '#fdd835', gold: '#d4af37',
  green: '#43a047', darkgreen: '#1b5e20', lightgreen: '#7cb342', lime: '#9ccc65',
  blue: '#1e88e5', darkblue: '#1a3a8f', lightblue: '#4fc3f7', navy: '#1a237e',
  cyan: '#00bcd4', turquoise: '#26c6da', teal: '#00897b',
  purple: '#8e24aa', violet: '#7c4dff', magenta: '#d81b60', pink: '#ec407a',
  brown: '#795548', black: '#212121', white: '#f5f5f5', grey: '#9e9e9e', gray: '#9e9e9e',
  silver: '#c0c0c0', beige: '#d7c4a3',
  // русские названия на всякий случай
  красный: '#e53935', оранжевый: '#fb8c00', жёлтый: '#fdd835', желтый: '#fdd835',
  зелёный: '#43a047', зеленый: '#43a047', голубой: '#4fc3f7', синий: '#1e88e5',
  фиолетовый: '#8e24aa', розовый: '#ec407a', коричневый: '#795548',
  чёрный: '#212121', черный: '#212121', белый: '#f5f5f5', серый: '#9e9e9e',
};

function parseOsmColorTokens(raw: string | undefined, dedupe: boolean): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/[;|,]/)) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    let hex: string | null = null;
    if (/^#[0-9a-f]{6}$/.test(token)) hex = token;
    else if (/^#[0-9a-f]{3}$/.test(token)) {
      hex = '#' + token[1] + token[1] + token[2] + token[2] + token[3] + token[3];
    } else if (/^[0-9a-f]{6}$/.test(token)) hex = '#' + token;
    else if (OSM_COLOR_NAMES[token]) hex = OSM_COLOR_NAMES[token];
    if (hex && (!dedupe || !out.includes(hex))) out.push(hex);
  }
  return out;
}

/** Разбор значения тега colour OSM: имена цветов и hex через ; | , (повторы убираются). */
export function parseOsmColors(raw: string | undefined): string[] {
  return parseOsmColorTokens(raw, true);
}

/** Цвета софитов: повторы важны (yellow;yellow — два жёлтых софита слева и справа). */
export function parseOsmBulbColors(raw: string | undefined): string[] {
  return parseOsmColorTokens(raw, false);
}

/** Цвета маршрута из OSM: colour (основной) и цвета софитов colour:route_bulb. */
export function routeOsmColors(relation: OsmRelation): string[] {
  const out = parseOsmColors(relation.tags.colour);
  for (const hex of parseOsmColors(relation.tags['colour:route_bulb'])) {
    if (!out.includes(hex)) out.push(hex);
  }
  return out;
}

export type RailTrainKind = 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam';

const ELECTRIFIED_RAIL = new Set(['yes', 'contact_line', 'rail', '4th_rail', 'ground-level_power_supply', 'overhead']);

/** Есть ли на путях маршрута электрификация (contact_line/rail/…). */
function relationRailElectrified(relation: OsmRelation, data: OsmData): boolean {
  const relValue = (relation.tags.electrified ?? '').trim().toLowerCase();
  if (ELECTRIFIED_RAIL.has(relValue)) return true;
  for (const member of relation.members) {
    if (member.type !== 'way') continue;
    if ((member.role ?? '').toLowerCase().includes('platform')) continue;
    const way = data.ways.get(member.ref);
    if (!way) continue;
    const value = (way.tags.electrified ?? '').trim().toLowerCase();
    if (ELECTRIFIED_RAIL.has(value)) return true;
  }
  return false;
}

/**
 * Автоопределение типа ЖД-состава:
 * - электропоезд/электричка (5 вагонов, МВПС) — пригородные электрические маршруты;
 * - тепловоз (10 вагонов, локомотив + вагоны) — дизельные/неэлектрифицированные маршруты;
 * - электровоз (10 вагонов) — электрифицированные не-пригородные маршруты;
 * - паровоз (10 вагонов) — только явные паровозные/ретро-маршруты (паровоз, steam, ретро-поезд, traction=steam/railway=steam).
 */
export function railTrainKind(group: RouteGroup, data: OsmData): RailTrainKind | null {
  if (!isRailMode(group.mode)) return null;
  const tags = group.relation.tags;
  const routeTokens = (tags.route ?? '').toLowerCase().split(';').map((part) => part.trim());
  const text = [tags.name, tags.ref, tags.from, tags.to, tags.operator, tags.network, tags.route, tags.description]
    .filter(Boolean).join(' ').toLowerCase();
  const traction = (tags.traction ?? '').toLowerCase();
  const railway = (tags.railway ?? '').toLowerCase();
  const electrified = relationRailElectrified(group.relation, data);
  if (routeTokens.some((token) => token === 'subway' || token === 'light_rail' || token === 'monorail')) {
    return 'electric-train';
  }
  // Явные признаки паровоза/ретро-поезда.
  const explicitSteam = /паровоз|ретро[ -]?поезд|steam|parovoz|retro[ -]?train/.test(text)
    || tags.steam === 'yes' || traction === 'steam' || railway === 'steam';
  if (explicitSteam) return 'train-steam';
  // Явные признаки дизельного поезда/тепловоза/рельсового автобуса (проверяем раньше «пригородный»).
  const explicitDiesel = /дизел|тепловоз|diesel|рельсовый автобус|railbus|демихов|др1|ра1|ра2|ра3/.test(text)
    || traction === 'diesel' || tags.diesel === 'yes';
  if (explicitDiesel) return 'train-diesel';
  const electricText = group.mode === 'suburban' || /электропоезд|электричк|electric[ -]?train|elektrichka|мцд|s-bahn|s bahn/.test(text);
  const suburban = group.mode === 'suburban' || /suburban|commuter|пригород|пасс.? ?поезд|электричк|электропоезд|elektrichka|electric[ -]?train|мцд|s-bahn|s bahn/.test(text)
    || /suburban|commuter/.test((tags.passenger ?? '').toLowerCase())
    || /suburban|commuter/.test((tags.service ?? '').toLowerCase());
  if (electricText) return 'electric-train';
  if (suburban) return electrified ? 'electric-train' : 'train-diesel';
  return electrified ? 'train-electric' : 'train-diesel';
}

export function groupRoutes(relations: OsmRelation[]): RouteGroup[] {
  const groups = new Map<string, RouteGroup>();
  for (const relation of relations) {
    const mode = routeMode(relation);
    if (!mode) continue;
    const ref = relation.tags.ref ?? '';
    const name = relation.tags.name ?? ('Маршрут ' + (ref || relation.id));
    // Рельсовые/автобусные маршруты часто заданы двумя отношениями (туда и обратно)
    // с одинаковыми mode и ref — оба должны быть видны и выбираемы.
    const baseKey = mode + ':' + (ref || name || relation.id);
    const key = groups.has(baseKey) ? baseKey + '#' + relation.id : baseKey;
    const osmColors = routeOsmColors(relation);
    const colors = osmColors.length > 0 ? osmColors : [routeColor(baseKey)];
    const bulbFromTag = parseOsmBulbColors(relation.tags['colour:route_bulb']);
    const bulbRaw = bulbFromTag.length > 0 ? bulbFromTag : parseOsmBulbColors(relation.tags.colour);
    // Сколько цветов в теге — столько софитов: 1 — один по центру, 2 — два по краям.
    // Повторы сохраняются: yellow;yellow — два жёлтых софита.
    const bulbColors = bulbRaw.slice(0, 2);
    groups.set(key, {
      key,
      mode,
      ref,
      name,
      relation,
      color: colors[0],
      colors,
      osmColors,
      bulbColors,
      slot: groups.size,
      label: routeModeLabel(mode) + ' ' + (ref || routeRefFromName(name) || name),
    });
  }
  return [...groups.values()];
}

function interpolate(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** Точки вдоль линии через заданный интервал; offset сдвигает первую точку. */
export function sampleLine(coords: LonLat[], spacing: number, offset: number): LonLat[] {
  if (coords.length < 2 || spacing <= 0) return [];
  const out: LonLat[] = [];
  let travelled = 0;
  let next = offset % spacing;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const len = distanceMeters(a, b);
    if (len === 0) continue;
    while (next <= travelled + len) {
      out.push(interpolate(a, b, (next - travelled) / len));
      next += spacing;
    }
    travelled += len;
  }
  return out;
}
