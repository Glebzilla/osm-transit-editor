import type { LonLat, OsmData, OsmRelation } from '../osm/types';
import { localizedName } from '../maplang';
import { distanceMeters, wayCoords } from '../osm/types';
import { railTrainKind, routeLines, routeLinesDetailed, type RailTrainKind, type RouteGroup, type RouteLineDetailed } from '../osm/geo';
import { liveryForGroup } from './livery';
import type { Map2D } from './map2d';

function clamp(v: number, min: number, max: number): number { return Math.max(min, Math.min(max, v)); }
/** Смещение модельки от оси двухсторонней улицы к своей стороне движения, м. */
const LANE_OFFSET_M = 1.75;
function hexColor(value: number): string {
  return '#' + (value & 0xffffff).toString(16).padStart(6, '0');
}
function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
function bearingBetween(a: LonLat, b: LonLat): number {
  const lat = ((a[1] + b[1]) / 2) * Math.PI / 180;
  const dx = (b[0] - a[0]) * Math.cos(lat);
  const dy = b[1] - a[1];
  return ((Math.atan2(dx, dy) * 180 / Math.PI) % 360 + 360) % 360;
}
function pointOnPolyline(coords: LonLat[], cum: number[], distance: number): { lon: number; lat: number; heading: number } {
  if (coords.length === 0) return { lon: 0, lat: 0, heading: 0 };
  if (coords.length === 1) return { lon: coords[0][0], lat: coords[0][1], heading: 0 };
  const total = cum[cum.length - 1];
  const d = total > 0 ? ((distance % total) + total) % total : 0;
  let lo = 0; let hi = cum.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= d) lo = mid; else hi = mid;
  }
  const segLen = Math.max(1e-6, cum[hi] - cum[lo]);
  const t = clamp((d - cum[lo]) / segLen, 0, 1);
  const a = coords[lo]; const b = coords[hi];
  return {
    lon: a[0] + (b[0] - a[0]) * t,
    lat: a[1] + (b[1] - a[1]) * t,
    heading: bearingBetween(a, b),
  };
}
function cumulative(coords: LonLat[]): { cum: number[]; total: number } {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distanceMeters(coords[i - 1], coords[i]));
  return { cum, total: cum[cum.length - 1] ?? 0 };
}
function longestLine(lines: LonLat[][]): LonLat[] | null {
  let best: LonLat[] | null = null; let bestLen = -1;
  for (const line of lines) {
    if (!line || line.length < 2) continue;
    const { total } = cumulative(line);
    if (total > bestLen) { bestLen = total; best = line; }
  }
  return best;
}
function longestDetailedLine(lines: RouteLineDetailed[]): RouteLineDetailed | null {
  let best: RouteLineDetailed | null = null; let bestLen = -1;
  for (const line of lines) {
    if (!line || line.coords.length < 2) continue;
    const { total } = cumulative(line.coords);
    if (total > bestLen) { bestLen = total; best = line; }
  }
  return best;
}

/** Страны с левосторонним движением (правило зеркально для 2D-линий маршрутов). */
const LEFT_HAND_TRAFFIC_COUNTRIES = new Set([
  'gb', 'uk', 'ie', 'im', 'je', 'gg', 'mt', 'cy', 'au', 'nz', 'jp', 'in', 'pk', 'bd', 'lk', 'np', 'bt',
  'th', 'id', 'my', 'sg', 'bn', 'hk', 'mo', 'za', 'na', 'bw', 'zw', 'zm', 'mw', 'tz', 'ke', 'ug', 'ls', 'sz', 'mz',
  'mu', 'sc', 'sr', 'gy', 'jm', 'tt', 'bs', 'bb', 'bz', 'ag', 'dm', 'gd', 'kn', 'lc', 'vc', 'ky', 'bm', 'fk', 'sh',
  'to', 'ws', 'tv', 'ki', 'nr', 'sb', 'vu', 'pg', 'fj', 'cx', 'cc', 'nf',
]);
export function isLeftHandTrafficCountry(code: string | null | undefined): boolean {
  return LEFT_HAND_TRAFFIC_COUNTRIES.has((code ?? '').trim().toLowerCase());
}

/** Направления прохождения way в маршруте: 1 — вдоль way.nodes, -1 — против, 2 — встречается в обе стороны. */
function relationWayDirections(relation: OsmRelation, data: OsmData): Map<number, number> {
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

/**
 * Смещение экранной полилинии на offsetPx вправо от направления движения
 * (отрицательное — влево). На внутренней стороне крутых поворотов/петель
 * смещение локально ограничивается радиусом кривизны, чтобы линия не
 * выворачивалась и не образовывала петли.
 */
export function offsetScreenLine(points: Array<{ x: number; y: number }>, offsetPx: number): Array<{ x: number; y: number }> {
  if (Math.abs(offsetPx) < 0.01 || points.length < 2) return points;
  // Убираем повторяющиеся подряд точки (стыки way и т. п.)
  const pts: Array<{ x: number; y: number }> = [];
  for (const p of points) {
    const last = pts[pts.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 0.3) pts.push({ x: p.x, y: p.y });
  }
  if (pts.length < 2) return points;
  const closed = pts.length >= 3 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) <= 0.6;
  if (closed) pts.pop();
  const n = pts.length;
  if (n < 2) return points;
  const segCount = closed ? n : n - 1;
  const dirs: Array<{ x: number; y: number }> = [];
  const normals: Array<{ x: number; y: number }> = [];
  const lens: number[] = [];
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const dx = b.x - a.x; const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    lens.push(len);
    if (len < 1e-6) {
      dirs.push(dirs[dirs.length - 1] ?? { x: 1, y: 0 });
      normals.push(normals[normals.length - 1] ?? { x: 0, y: 1 });
    } else {
      const ux = dx / len; const uy = dy / len;
      dirs.push({ x: ux, y: uy });
      // Правая сторона по ходу движения в экранных координатах (ось Y вниз)
      normals.push({ x: -uy, y: ux });
    }
  }
  const vertexNormal = (i: number): { x: number; y: number; scale: number } => {
    if (!closed && i === 0) return { x: normals[0].x, y: normals[0].y, scale: 1 };
    if (!closed && i === n - 1) return { x: normals[segCount - 1].x, y: normals[segCount - 1].y, scale: 1 };
    const prevIndex = closed ? (i - 1 + segCount) % segCount : i - 1;
    const nextIndex = closed ? i : i;
    const a = normals[prevIndex]; const b = normals[nextIndex];
    const sx = a.x + b.x; const sy = a.y + b.y;
    const sl = Math.hypot(sx, sy);
    if (sl < 1e-4) return { x: a.x, y: a.y, scale: 1 };
    const nx = sx / sl; const ny = sy / sl;
    // Miter-пересечение соседних смещённых сегментов (с ограничением, чтобы не было длинных «шипов»).
    const dot = nx * b.x + ny * b.y;
    const scale = dot > 0.05 ? Math.min(2, 1 / Math.max(0.5, dot)) : 1;
    return { x: nx, y: ny, scale };
  };
  const edgeTurn = (i: number): { prev: number; next: number; cross: number; sinHalf: number; minLen: number } | null => {
    if (!closed && (i === 0 || i === n - 1)) return null;
    const prevIndex = closed ? (i - 1 + segCount) % segCount : i - 1;
    const nextIndex = closed ? i : i;
    const d1 = dirs[prevIndex]; const d2 = dirs[nextIndex];
    const dot = clamp(d1.x * d2.x + d1.y * d2.y, -1, 1);
    const cross = d1.x * d2.y - d1.y * d2.x;
    const sinHalf = Math.sin(Math.acos(dot) / 2);
    return { prev: prevIndex, next: nextIndex, cross, sinHalf, minLen: Math.min(lens[prevIndex], lens[nextIndex]) };
  };
  // Предел смещения на каждой вершине: на внутренней стороне поворота не больше 0.7 радиуса кривизны.
  const limits: number[] = new Array(n).fill(Infinity);
  for (let i = 0; i < n; i++) {
    const turn = edgeTurn(i);
    if (!turn) continue;
    if (offsetPx * turn.cross > 0.001 && turn.sinHalf > 0.015) {
      const radius = turn.minLen / (2 * turn.sinHalf);
      limits[i] = Math.max(0, radius * 0.7);
    }
  }
  if (!closed) {
    // На концах открытой линии берём ограничение соседней вершины, чтобы не было резкого скачка в дугу.
    limits[0] = Math.min(limits[0], limits[1] ?? Infinity);
    limits[n - 1] = Math.min(limits[n - 1], limits[n - 2] ?? Infinity);
  }
  // Слегка сглаживаем ограничение по соседним вершинам, чтобы линия не ломалась на стыках.
  const smoothLimits = limits.slice();
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(limits[i])) {
      if (i > 0 && Number.isFinite(limits[i - 1])) smoothLimits[i] = Math.min(smoothLimits[i], limits[i - 1]);
      if (i + 1 < n && Number.isFinite(limits[i + 1])) smoothLimits[i] = Math.min(smoothLimits[i], limits[i + 1]);
    }
  }
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < n; i++) {
    const vn = vertexNormal(i);
    const magnitude = Math.min(Math.abs(offsetPx), smoothLimits[i]);
    const localOffset = Math.sign(offsetPx) * magnitude * vn.scale;
    out.push({ x: pts[i].x + vn.x * localOffset, y: pts[i].y + vn.y * localOffset });
  }
  if (closed && out.length > 1) out.push({ x: out[0].x, y: out[0].y });
  return out;
}

/** Для линейного маршрута: если кусок линии случайно оказался развёрнут, ориентируем его от первой остановки к последней. */
function orientRouteLinesFromStops(relation: OsmRelation, data: OsmData, lines: LonLat[][]): LonLat[][] {
  if (lines.length === 0) return lines;
  const stopMembers = relation.members.filter((member) =>
    member.type === 'node' && (member.role === 'stop' || member.role.startsWith('stop_')));
  if (stopMembers.length < 2) return lines;
  const firstNode = data.nodes.get(stopMembers[0].ref);
  const lastNode = data.nodes.get(stopMembers[stopMembers.length - 1].ref);
  if (!firstNode || !lastNode) return lines;
  const firstPoint: LonLat = [firstNode.lon, firstNode.lat];
  const lastPoint: LonLat = [lastNode.lon, lastNode.lat];
  if (distanceMeters(firstPoint, lastPoint) < 30) return lines;
  const firstLine = lines[0];
  const lastLine = lines[lines.length - 1];
  const start = firstLine[0];
  const end = lastLine[lastLine.length - 1];
  const forwardScore = distanceMeters(start, firstPoint) + distanceMeters(end, lastPoint);
  const backwardScore = distanceMeters(end, firstPoint) + distanceMeters(start, lastPoint);
  if (backwardScore + 5 < forwardScore) {
    return [...lines].reverse().map((line) => [...line].reverse());
  }
  return lines;
}

/** Выровнять направление разорванных кусков линии маршрута по общему ходу движения. */
function orientLinesConsistently(lines: LonLat[][]): LonLat[][] {
  const out: LonLat[][] = [];
  let prevEnd: LonLat | null = null;
  let prevDir: { x: number; y: number } | null = null;
  for (const raw of lines) {
    if (!raw || raw.length < 2) continue;
    let line = raw.map((c) => [c[0], c[1]] as LonLat);
    if (prevEnd && prevDir) {
      const startDist = distanceMeters(prevEnd, line[0]);
      const endDist = distanceMeters(prevEnd, line[line.length - 1]);
      if (startDist > 2 && endDist > 2) {
        // Разрыв (не загруженный way / пропуск): не даём куску развернуться на 180°.
        const latRad = ((prevEnd[1] + line[0][1]) / 2) * Math.PI / 180;
        const mx = 111320 * Math.cos(latRad); const my = 110540;
        const vx = (line[line.length - 1][0] - line[0][0]) * mx;
        const vy = (line[line.length - 1][1] - line[0][1]) * my;
        const vl = Math.hypot(vx, vy);
        if (vl > 1e-6 && (vx * prevDir.x + vy * prevDir.y) / vl < -0.2) {
          line = line.reverse();
        }
      }
    }
    out.push(line);
    prevEnd = line[line.length - 1];
    const latRad = (line[line.length - 1][1] || 0) * Math.PI / 180;
    const mx = 111320 * Math.cos(latRad); const my = 110540;
    const ax = line[line.length - 2][0] * mx; const ay = line[line.length - 2][1] * my;
    const bx = line[line.length - 1][0] * mx; const by = line[line.length - 1][1] * my;
    const dx = bx - ax; const dy = by - ay;
    const dl = Math.hypot(dx, dy);
    if (dl > 0.01) prevDir = { x: dx / dl, y: dy / dl };
  }
  return out;
}

/** Пиксельные (плоские 2D) версии 3D-слоёв. Сохраняют публичный API 3D-слоёв. */
export class PixelRoutesLayer {
  readonly id = 'routes-3d';
  readonly order = 20;
  readonly type = 'custom';
  private map: Map2D;
  private data: OsmData | null = null;
  private groups: RouteGroup[] = [];
  private lines = new Map<number, LonLat[][]>();
  private visible = true;
  private selectedKey: string | null = null;
  private dimOthers = false;
  private strongDim = false;
  private references = new Set<string>();
  private gpxTracks: Array<{ segments: LonLat[][]; color?: string }> = [];
  private recordDim = false;
  private draftPath: LonLat[] | null = null;
  /** Номер полосы (0 — ближе всего к дороге) для каждого маршрута в 2D. */
  private laneColor = new Map<number, number>();
  private leftHandTraffic = false;
  /** Версия раскладки линий — сбрасывает кэш попаданий на линии в main.ts. */
  laneVersion = 0;
  private static readonly LANE_BASE_PX = 3.5;
  private static readonly LANE_STEP_PX = 5.5;
  /** Максимум параллельных полос в 2D: иначе при сотнях загруженных маршрутов линии уезжают далеко от дорог. */
  private static readonly MAX_LANES = 3;

  constructor(map: Map2D) { this.map = map; }
  setVisible(on: boolean): void { this.visible = on; this.map.requestRender(); }
  /** Левостороннее движение в стране: полосы маршрутов зеркально меняют сторону. */
  setLeftHandTraffic(on: boolean): void {
    if (this.leftHandTraffic === on) return;
    this.leftHandTraffic = on;
    this.laneVersion++;
    this.map.requestRender();
  }
  private laneOffsetPx(relationId: number): number {
    const color = Math.min(this.laneColor.get(relationId) ?? 0, PixelRoutesLayer.MAX_LANES - 1);
    // На отдалении смещение в пикселях соответствовало бы десяткам метров — масштабируем.
    const zoomScale = Math.max(0.2, Math.min(1, (this.map.getZoom() - 13) / 5));
    const distance = (PixelRoutesLayer.LANE_BASE_PX + color * PixelRoutesLayer.LANE_STEP_PX) * zoomScale;
    return this.leftHandTraffic ? -distance : distance;
  }
  /**
   * Раскладка линий по полосам: маршруты одного направления на общих дорогах
   * получают разные параллельные смещения (справа по ходу в РФ/большинстве стран,
   * слева — в странах с левосторонним движением). Конфликтующие маршруты
   * раскрашиваются жадным алгоритмом в разные полосы.
   */
  private rebuildLanes(): void {
    this.laneColor.clear();
    this.laneVersion++;
    const data = this.data;
    if (!data || this.groups.length === 0) return;
    const sorted = [...this.groups].sort((a, b) =>
      String(a.label ?? '').localeCompare(String(b.label ?? ''), 'ru', { numeric: true })
      || String(a.name ?? '').localeCompare(String(b.name ?? ''), 'ru')
      || a.relation.id - b.relation.id);
    const entries: Array<{ dirs: Map<number, number>; color: number; id: number }> = [];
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
      let color = 0;
      while (color < PixelRoutesLayer.MAX_LANES - 1 && forbidden.has(color)) color++;
      entries.push({ dirs, color, id: group.relation.id });
      this.laneColor.set(group.relation.id, color);
    }
  }
  /** Экранные полилинии маршрута с учётом полос (для поиска маршрута под курсором в main.ts). */
  projectLines(relation: OsmRelation): Array<Array<{ x: number; y: number }>> {
    const out: Array<Array<{ x: number; y: number }>> = [];
    const offset = this.laneOffsetPx(relation.id);
    const lines = this.lines.get(relation.id) ?? [];
    for (const line of lines) {
      if (line.length < 2) continue;
      const pts = line.map((coord) => this.map.project(coord));
      out.push(offsetScreenLine(pts, offset));
    }
    return out;
  }
  getGroupAltitude(key: string, fallbackSlot = 0): number {
    const group = this.groups.find((g) => g.key === key);
    const slot = Number.isFinite(group?.slot) ? Number(group?.slot) : fallbackSlot;
    return Math.min(4, Math.max(0, slot)) * 0.3;
  }
  projectPoint(lon: number, lat: number, _altitude: number): { x: number; y: number } | null {
    return this.map.project([lon, lat]);
  }
  setSelected(key: string | null, dimOthers = false, strongDim = false): void {
    this.selectedKey = key; this.dimOthers = dimOthers; this.strongDim = strongDim; this.map.requestRender();
  }
  setReferences(keys: string[]): void {
    this.references = new Set(keys); this.map.requestRender();
  }
  setDraftPath(path: LonLat[] | null): void {
    this.draftPath = path && path.length > 1 ? path : null;
    this.map.requestRender();
  }
  setRecordDim(dim: boolean): void { this.recordDim = dim; this.map.requestRender(); }
  setGpxTracks(tracks: Array<{ segments: LonLat[][]; color?: string }> | null): void {
    this.gpxTracks = tracks ?? [];
    this.map.requestRender();
  }
  setData(data: OsmData, groups: RouteGroup[]): void {
    this.data = data;
    this.groups = groups.slice();
    this.lines.clear();
    for (const group of groups) {
      const routed = orientRouteLinesFromStops(group.relation, data, routeLines(group.relation, data));
      this.lines.set(group.relation.id, orientLinesConsistently(routed));
    }
    this.rebuildLanes();
    this.map.requestRender();
  }
  draw(ctx: CanvasRenderingContext2D, map: Map2D, _now: number): void {
    if (!this.visible) return;
    const bearing = map.getBearing();
    // GPX-треки-ориентиры
    if (this.gpxTracks.length > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (const track of this.gpxTracks) {
        for (const segment of track.segments) {
          if (segment.length < 2) continue;
          ctx.beginPath();
          for (let i = 0; i < segment.length; i++) {
            const p = map.project(segment[i]);
            if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
          }
          ctx.strokeStyle = 'rgba(255,255,255,0.85)';
          ctx.lineWidth = 6;
          ctx.stroke();
          ctx.strokeStyle = track.color ?? '#ff2bd6';
          ctx.lineWidth = 3.5;
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    const drawGroupLines = (group: RouteGroup, selected: boolean, reference: boolean): void => {
      const lines = this.lines.get(group.relation.id) ?? [];
      if (lines.length === 0) return;
      let alpha = 1;
      if (reference) alpha = 0.55;
      else if (this.recordDim) alpha = 0.22;
      else if (this.selectedKey && this.dimOthers && !selected) alpha = this.strongDim ? 0.14 : 0.34;
      else if (this.selectedKey && !selected) alpha = this.strongDim ? 0.22 : 0.62;
      const width = selected ? 5 : reference ? 3 : (this.strongDim && this.selectedKey && !selected ? 2.4 : 3.4);
      const offsetPx = this.laneOffsetPx(group.relation.id);
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.globalAlpha = alpha;
      for (const line of lines) {
        if (line.length < 2) continue;
        const basePts = line.map((coord) => map.project(coord));
        const pts = offsetScreenLine(basePts, offsetPx);
        if (pts.length < 2) continue;
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          if (i === 0) ctx.moveTo(pts[i].x, pts[i].y); else ctx.lineTo(pts[i].x, pts[i].y);
        }
        ctx.strokeStyle = reference ? '#0e7490' : 'rgba(17,24,39,0.78)';
        ctx.lineWidth = width + 2.2;
        if (reference) ctx.setLineDash([7, 5]); else ctx.setLineDash([]);
        ctx.stroke();
        ctx.strokeStyle = reference ? '#22d3ee' : group.color;
        ctx.lineWidth = width;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.restore();
      void bearing;
    };
    // Сначала обычные маршруты, выбранный — поверх; затем ориентиры.
    const normalGroups = this.groups.filter((group) => !this.references.has(group.key));
    for (const group of normalGroups) {
      if (group.key === this.selectedKey) continue;
      drawGroupLines(group, false, false);
    }
    const selectedGroup = normalGroups.find((group) => group.key === this.selectedKey);
    if (selectedGroup) drawGroupLines(selectedGroup, true, false);
    for (const group of this.groups) {
      if (!this.references.has(group.key)) continue;
      drawGroupLines(group, group.key === this.selectedKey, true);
    }
    // Черновик (если по какой-то причине не пришёл через source 'draft')
    if (this.draftPath && this.draftPath.length > 1 && !map.getSource('draft')) {
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < this.draftPath.length; i++) {
        const p = map.project(this.draftPath[i]);
        if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = '#111827'; ctx.lineWidth = 7; ctx.stroke();
      ctx.strokeStyle = '#ffd400'; ctx.lineWidth = 4; ctx.stroke();
      ctx.restore();
    }
  }
}

// ── Пиксельные спрайты транспорта (вид сверху: стрелка, номер, софиты, тип) ──
type TransitSpriteKind = 'bus' | 'ebus' | 'trolleybus' | 'tram' | 'rail' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam';
function isTrainSpriteKind(kind: TransitSpriteKind): kind is 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam' {
  return kind === 'electric-train' || kind === 'train-electric' || kind === 'train-diesel' || kind === 'train-steam';
}
// Длина кузова 54 при ширине 12 — реалистичные пропорции автобуса (~4.5:1), плюс место под софиты спереди.
const TRANSIT_SPRITE_W = 66;
const TRANSIT_SPRITE_H = 20;
/** Спрайты рисуются в 2× разрешении: пиксель-арт остаётся чётким, а номера — читаемыми. */
const TRANSIT_SPRITE_SCALE = 2;
const transitSpriteCache = new Map<string, HTMLCanvasElement>();
// Длинные составы (электричка 5 вагонов, поезд 10): компактные сцепленные вагоны.
const TRAIN_CAR_LEN = 30;
const TRAIN_CAR_GAP = 2;
const TRAIN_MARGIN_LEFT = 3;
const TRAIN_MARGIN_RIGHT = 8;
function trainCarCount(kind: 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam'): number {
  return kind === 'electric-train' ? 5 : 10;
}
function trainSpriteWidth(kind: 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam'): number {
  const n = trainCarCount(kind);
  return TRAIN_MARGIN_LEFT + n * TRAIN_CAR_LEN + (n - 1) * TRAIN_CAR_GAP + TRAIN_MARGIN_RIGHT;
}
/** Локальный X центра второго вагона (номер на нём) относительно центра спрайта. */
function trainNumberLocalX(kind: 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam'): number {
  const width = trainSpriteWidth(kind);
  const car0X = width - TRAIN_MARGIN_RIGHT - TRAIN_CAR_LEN;
  const car1Center = car0X - (TRAIN_CAR_LEN + TRAIN_CAR_GAP) + TRAIN_CAR_LEN / 2;
  return car1Center - width / 2;
}

function parseHexColor(color: string | null | undefined): [number, number, number] | null {
  const raw = String(color ?? '').trim();
  if (!raw) return null;
  let hex = raw.startsWith('#') ? raw.slice(1) : raw;
  if (hex.length === 3) hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}
function colorLuminance(color: string | null | undefined): number {
  const rgb = parseHexColor(color);
  if (!rgb) return 0.2;
  const lin = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
function contrastInkFor(bodyColor: string): string {
  return colorLuminance(bodyColor) > 0.5 ? '#111827' : '#ffffff';
}
function shadeHexColor(color: string, amount: number): string {
  const rgb = parseHexColor(color);
  if (!rgb) return amount < 0 ? '#111827' : '#ffffff';
  const target = amount < 0 ? [17, 24, 39] : [255, 255, 255];
  const a = Math.min(1, Math.abs(amount));
  const out = rgb.map((v, i) => Math.round(v * (1 - a) + target[i] * a));
  return '#' + out.map((v) => v.toString(16).padStart(2, '0')).join('');
}
function spritePixel(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string): void {
  ctx.fillStyle = color;
  ctx.fillRect(Math.round(x), Math.round(y), Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
}
function spriteLine(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number, color: string): void {
  let x = Math.round(x0); let y = Math.round(y0);
  const tx = Math.round(x1); const ty = Math.round(y1);
  const dx = Math.abs(tx - x); const dy = Math.abs(ty - y);
  const sx = x < tx ? 1 : -1; const sy = y < ty ? 1 : -1;
  let err = dx - dy;
  ctx.fillStyle = color;
  for (let guard = 0; guard < 200; guard++) {
    ctx.fillRect(x, y, 1, 1);
    if (x === tx && y === ty) break;
    const e2 = err * 2;
    if (e2 > -dy) { err -= dy; x += sx; }
    if (e2 < dx) { err += dx; y += sy; }
  }
}
function drawSpriteBulb(ctx: CanvasRenderingContext2D, cx: number, cy: number, color: string): void {
  const rgb = parseHexColor(color) ?? [253, 224, 71];
  const fill = 'rgb(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ')';
  ctx.fillStyle = '#111827';
  for (let y = -3; y <= 3; y++) {
    for (let x = -3; x <= 3; x++) {
      if (x * x + y * y <= 10) ctx.fillRect(cx + x, cy + y, 1, 1);
    }
  }
  ctx.fillStyle = fill;
  for (let y = -2; y <= 2; y++) {
    for (let x = -2; x <= 2; x++) {
      if (x * x + y * y <= 5.5) ctx.fillRect(cx + x, cy + y, 1, 1);
    }
  }
  ctx.fillStyle = 'rgba(255,255,255,0.82)';
  ctx.fillRect(cx - 1, cy - 1, 1, 1);
}
function drawTrainArc(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, color: string): void {
  for (let a = 90; a <= 270; a += 7) {
    const rad = (a * Math.PI) / 180;
    spritePixel(ctx, Math.round(cx + r * Math.cos(rad)), Math.round(cy + r * Math.sin(rad)), 1, 1, color);
  }
  spritePixel(ctx, cx, cy - r, Math.max(2, r + 1), 1, color);
  spritePixel(ctx, cx, cy + r, Math.max(2, r + 1), 1, color);
}

/** Пиксельный состав: вагоны сцеплены, нос справа; колёс не видно. */
function drawTrainConsist(
  ctx: CanvasRenderingContext2D,
  kind: 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam',
  body: string,
  colorList: string[],
  width: number,
): void {
  const n = trainCarCount(kind);
  const L = TRAIN_CAR_LEN;
  const G = TRAIN_CAR_GAP;
  const car0X = width - TRAIN_MARGIN_RIGHT - L;
  const baseIconInk = colorLuminance(body) > 0.18 ? '#111827' : '#ffffff';
  for (let i = 0; i < n; i++) {
    const x = car0X - i * (L + G);
    const isFirst = i === 0;
    const isSecond = i === 1;
    const loco = kind !== 'electric-train' && isFirst;
    const steam = kind === 'train-steam' && isFirst;
    const diesel = kind === 'train-diesel' && isFirst;
    const carBody = steam ? '#343a44' : diesel ? '#3b6a58' : loco ? shadeHexColor(body, -0.28) : body;
    const carOutline = shadeHexColor(carBody, -0.45);
    const roofShade = shadeHexColor(carBody, -0.12);
    const arcInk = colorLuminance(carBody) > 0.18 ? '#111827' : '#ffffff';
    // Сцепка между этим вагоном и следующим слева.
    if (i < n - 1) spritePixel(ctx, x - G, 9, G + 1, 2, '#1f2937');
    // Кузов со ступенчато скруглёнными углами 30×12.
    spritePixel(ctx, x + 1, 4, L - 2, 12, carOutline);
    spritePixel(ctx, x, 5, L, 10, carOutline);
    spritePixel(ctx, x + 1, 5, L - 2, 10, carBody);
    spritePixel(ctx, x + 3, 7, L - 6, 6, roofShade);
    // Обозначение локомотива/паровоза.
    if (steam) {
      spritePixel(ctx, x + L - 4, 5, 2, 10, '#d9a441');
      spritePixel(ctx, x + L - 13, 7, 4, 6, '#111827');
      spritePixel(ctx, x + L - 12, 8, 2, 4, '#d9a441');
    } else if (loco) {
      spritePixel(ctx, x + L - 4, 5, 2, 10, '#ffd45c');
      if (diesel) {
        // Тепловоз: тёмная выхлопная секция на крыше и светлая полоса вдоль борта.
        spritePixel(ctx, x + 6, 8, 5, 4, '#1f2937');
        spritePixel(ctx, x + 5, 13, L - 9, 1, '#d9dde3');
      }
    }
    // Дуги токоприёмника: у электрички на каждом вагоне, кроме второго (там номер);
    // у электрического локомотива — две дуги на первом вагоне.
    if (kind === 'electric-train') {
      if (!isSecond) drawTrainArc(ctx, x + L / 2, 10, 4, arcInk);
    } else if (kind === 'train-electric' && loco) {
      drawTrainArc(ctx, x + 9, 10, 3, arcInk);
      drawTrainArc(ctx, x + 21, 10, 3, arcInk);
    }
  }
  // Софиты спереди — на первом вагоне (голова справа).
  const bulbX = width - 4;
  if (colorList.length === 1) drawSpriteBulb(ctx, bulbX, 13, colorList[0]);
  else if (colorList.length >= 2) {
    drawSpriteBulb(ctx, bulbX, 13, colorList[0]);
    drawSpriteBulb(ctx, bulbX, 6, colorList[1]);
  }
}

function transitSprite(kind: TransitSpriteKind, body: string, bulbs: string[]): HTMLCanvasElement {
  const colorList = bulbs.filter(Boolean).slice(0, 2);
  const key = [kind, body, colorList.join(',')].join('|');
  const cached = transitSpriteCache.get(key);
  if (cached) return cached;
  const train = isTrainSpriteKind(kind);
  const logicalW = train ? trainSpriteWidth(kind) : TRANSIT_SPRITE_W;
  const canvas = document.createElement('canvas');
  canvas.width = logicalW * TRANSIT_SPRITE_SCALE;
  canvas.height = TRANSIT_SPRITE_H * TRANSIT_SPRITE_SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(TRANSIT_SPRITE_SCALE, TRANSIT_SPRITE_SCALE);
  if (isTrainSpriteKind(kind)) {
    drawTrainConsist(ctx, kind, body, colorList, logicalW);
    if (transitSpriteCache.size > 600) transitSpriteCache.clear();
    transitSpriteCache.set(key, canvas);
    return canvas;
  }
  const ink = contrastInkFor(body);
  const outline = shadeHexColor(body, -0.42);
  const iconInk = colorLuminance(body) > 0.18 ? '#111827' : '#ffffff';

  // Колёса (тёмные пиксельные выступы сверху и снизу кузова).
  // У трамвая колёс не рисуем — он идёт по рельсам, колёсные пары скрыты кузовом.
  if (kind !== 'tram' && kind !== 'rail') {
    spritePixel(ctx, 8, 2, 6, 2, '#111827');
    spritePixel(ctx, 42, 2, 6, 2, '#111827');
    spritePixel(ctx, 8, 16, 6, 2, '#111827');
    spritePixel(ctx, 42, 16, 6, 2, '#111827');
  }

  // Кузов со ступенчатыми (пиксельно скруглёнными) углами: 54×12
  spritePixel(ctx, 3, 4, 52, 12, outline);
  spritePixel(ctx, 2, 5, 54, 10, outline);
  spritePixel(ctx, 3, 5, 52, 10, body);

  // Белая/тёмная стрелка направления движения (контрастная к цвету кузова)
  const acx = 11; const acy = 10;
  spritePixel(ctx, acx - 5, acy - 1, 6, 2, ink);
  for (let dy = -4; dy <= 4; dy++) {
    spritePixel(ctx, acx + 1, acy + dy, Math.max(1, 5 - Math.abs(dy)), 1, ink);
  }

  // Обозначение типа транспорта
  if (kind === 'trolleybus') {
    // Две штанги с токосъёмниками: наклонены назад (к корме слева), а не вперёд.
    spritePixel(ctx, 28, 9, 2, 2, '#111827');
    spritePixel(ctx, 26, 11, 2, 2, '#111827');
    spriteLine(ctx, 30, 9, 23, 0, iconInk);
    spriteLine(ctx, 28, 11, 21, 2, iconInk);
    spritePixel(ctx, 22, 0, 2, 2, iconInk);
    spritePixel(ctx, 20, 2, 2, 2, iconInk);
  } else if (kind === 'tram' || kind === 'rail') {
    // Дуга токоприёмника
    const cx = 24; const cy = 10; const r = 4;
    for (let a = 90; a <= 270; a += 7) {
      const rad = a * Math.PI / 180;
      spritePixel(ctx, Math.round(cx + r * Math.cos(rad)), Math.round(cy + r * Math.sin(rad)), 1, 1, iconInk);
    }
    spritePixel(ctx, cx, cy - r, 5, 1, iconInk);
    spritePixel(ctx, cx, cy + r, 5, 1, iconInk);
  } else if (kind === 'ebus') {
    // Молния электробуса (пиксельная, с тёмной обводкой)
    const rows: Array<[number, number, number]> = [
      [3, 25, 25], [4, 24, 25], [5, 23, 24], [6, 22, 24], [7, 21, 23], [8, 20, 28], [9, 19, 27],
      [10, 23, 26], [11, 23, 25], [12, 23, 24], [13, 22, 23], [14, 22, 22], [15, 21, 21],
    ];
    // Тёмная пиксельная обводка молнии
    for (let y = 2; y <= 16; y++) {
      let minX = Infinity; let maxX = -Infinity;
      for (const [ry, x0, x1] of rows) {
        if (Math.abs(ry - y) <= 1) { minX = Math.min(minX, x0 - 1); maxX = Math.max(maxX, x1 + 1); }
      }
      if (Number.isFinite(minX)) spritePixel(ctx, minX, y, maxX - minX + 1, 1, '#111827');
    }
    for (const [y, x0, x1] of rows) spritePixel(ctx, x0, y, x1 - x0 + 1, 1, '#ff9a3c');
    // жёлтый блик по левому краю
    for (const [y, x0, x1] of rows) {
      if (x1 - x0 >= 1) spritePixel(ctx, x0, y, 1, 1, '#ffd34d');
    }
  }

  // Шарики-софиты спереди: порядок цветов — слева направо при взгляде в лицо
  // транспорту. Спрайт нарисован «носом» вправо, поэтому после поворота по курсу
  // наблюдателю слева соответствует больший Y (нижняя сторона спрайта, y=13).
  // Один софит — на месте первого (слева), место второго остаётся пустым.
  if (colorList.length === 1) drawSpriteBulb(ctx, 61, 13, colorList[0]);
  else if (colorList.length >= 2) {
    drawSpriteBulb(ctx, 61, 13, colorList[0]);
    drawSpriteBulb(ctx, 61, 6, colorList[1]);
  }

  if (transitSpriteCache.size > 600) transitSpriteCache.clear();
  transitSpriteCache.set(key, canvas);
  return canvas;
}
/** Номер маршрута поверх спрайта: всегда читается слева направо (не вверх ногами). */
function drawTransitNumber(
  ctx: CanvasRenderingContext2D,
  tx: number,
  ty: number,
  angleRad: number,
  ref: string,
  body: string,
  scale: number,
  maxFontSize = 11,
  maxWidth = 20,
): void {
  const text = String(ref ?? '').trim();
  if (!text) return;
  const maxW = maxWidth * scale;
  let fontSize = maxFontSize * scale;
  let width = 0;
  ctx.save();
  ctx.translate(tx, ty);
  ctx.rotate(angleRad);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  while (fontSize >= 5 * scale) {
    ctx.font = '800 ' + fontSize.toFixed(2) + 'px Arial, "Segoe UI", sans-serif';
    width = ctx.measureText(text).width;
    if (width <= maxW) break;
    fontSize -= scale;
  }
  ctx.fillStyle = contrastInkFor(body);
  if (width > maxW) {
    ctx.scale(maxW / Math.max(1, width), 1);
    ctx.fillText(text, 0, 0.5);
  } else {
    ctx.fillText(text, 0, 0.5);
  }
  ctx.restore();
}

function isElectricBusGroup2D(group: RouteGroup): boolean {
  if (group.mode !== 'bus') return false;
  const tags = group.relation.tags;
  if (tags.electric_bus === 'yes' || tags.bus === 'electric') return true;
  const text = (tags.name ?? '') + ' ' + (tags.ref ?? '') + ' ' + (tags.from ?? '') + ' ' + (tags.to ?? '');
  return /электробус/i.test(text);
}
function transitKindForBus(rawKind: string): TransitSpriteKind {
  if (rawKind === 'ebus') return 'ebus';
  if (rawKind === 'trolleybus') return 'trolleybus';
  if (rawKind === 'tram') return 'tram';
  if (rawKind === 'rail') return 'rail';
  if (rawKind === 'electric-train' || rawKind === 'train-electric' || rawKind === 'train-diesel' || rawKind === 'train-steam') return rawKind;
  return 'bus';
}
function drawFigurePixel(ctx: CanvasRenderingContext2D, x: number, y: number, headingDeg: number, bearingDeg: number, mode: string, seed: number): void {
  const s = 2;
  const prevSmooth = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = false;
  ctx.save();
  ctx.translate(Math.round(x), Math.round(y));
  if (mode === 'foot') ctx.rotate(((headingDeg - bearingDeg) * Math.PI) / 180);
  else ctx.rotate(((headingDeg - bearingDeg - 90) * Math.PI) / 180);
  const shirt = ['#ff3d81', '#00d9ff', '#7cff3a', '#ffd21f', '#c44dff', '#ff5a36'][seed % 6];
  if (mode === 'bicycle') {
    spritePixel(ctx, -4, 0, 3, 3, '#111827');
    spritePixel(ctx, 2, 0, 3, 3, '#111827');
    spritePixel(ctx, -2, -1, 5, 1, '#64748b');
    spritePixel(ctx, -1, -4, 2, 4, shirt);
    spritePixel(ctx, -1, -6, 2, 2, '#f2c9a5');
  } else if (mode === 'horse') {
    spritePixel(ctx, -4, -1, 8, 3, '#8b5a2b');
    spritePixel(ctx, 2, -3, 3, 2, '#8b5a2b');
    spritePixel(ctx, -2, -5, 2, 3, shirt);
    spritePixel(ctx, -2, -7, 2, 2, '#f2c9a5');
  } else if (mode === 'ski') {
    spritePixel(ctx, -5, 1, 10, 1, '#f8fafc');
    spritePixel(ctx, -1, -5, 2, 5, shirt);
    spritePixel(ctx, -1, -7, 2, 2, '#f2c9a5');
  } else {
    // пешеход (сверху/сбоку — маленькая пиксельная фигурка)
    spritePixel(ctx, -1, 2, 1, 2, '#1e293b');
    spritePixel(ctx, 1, 2, 1, 2, '#1e293b');
    spritePixel(ctx, -1, -1, 3, 3, shirt);
    spritePixel(ctx, -1, -3, 2, 2, '#f2c9a5');
  }
  void s;
  ctx.restore();
  ctx.imageSmoothingEnabled = prevSmooth;
}

interface FleetVehicle2D {
  id: string;
  key: string;
  index: number;
  group: RouteGroup;
  coords: LonLat[];
  cum: number[];
  total: number;
  distance: number;
  speed: number;
  kind: string;
  body: string;
  roof: string;
  ref: string;
  bulbs: string[];
  railKind: RailTrainKind | null;
  segmentOneway: boolean[];
}

export class PixelFleetLayer {
  readonly id = 'fleet-3d';
  readonly order = 30;
  readonly type = 'custom';
  private map: Map2D;
  private visible = false;
  private paused = false;
  private speedFactor = 0.4;
  private vehicles: FleetVehicle2D[] = [];
  private followedId: string | null = null;
  private leftHandTraffic = false;

  constructor(map: Map2D) { this.map = map; }
  setVisible(on: boolean): void { this.visible = on; this.map.requestRender(); }
  setPaused(on: boolean): void { this.paused = on; this.map.requestRender(); }
  setSpeedFactor(factor: number): void { this.speedFactor = clamp(factor, 0.05, 20); }
  setFollowed(id: string | null): void { this.followedId = id; this.map.requestRender(); }
  setLeftHandTraffic(on: boolean): void {
    if (this.leftHandTraffic === on) return;
    this.leftHandTraffic = on;
    this.map.requestRender();
  }
  setData(data: OsmData, groups: RouteGroup[]): void {
    const prevDistances = new Map(this.vehicles.map((v) => [v.id, v.distance]));
    this.vehicles = [];
    for (const group of groups) {
      const detailed = longestDetailedLine(routeLinesDetailed(group.relation, data));
      if (!detailed) continue;
      const line = detailed.coords;
      const segmentOneway = detailed.segmentOneway ?? [];
      const { cum, total } = cumulative(line);
      if (total < 30) continue;
      const count = total > 3500 ? 2 : 1;
      const mode = group.mode;
      const baseSpeed = mode === 'rail' || mode === 'subway' ? 20 : mode === 'tram' ? 15 : 16;
      const livery = liveryForGroup(group, line[Math.floor(line.length / 2)]);
      const roof = livery.roof ?? livery.body;
      const transitKind: TransitSpriteKind = mode === 'trolleybus' ? 'trolleybus'
        : mode === 'tram' ? 'tram'
          : mode === 'rail' ? 'rail'
            : isElectricBusGroup2D(group) ? 'ebus' : 'bus';
      // Метро в 2D — бледная (полупрозрачная) версия электрички; в 3D оно выпрыгивает из-под земли.
      const railKind = group.mode === 'rail' ? railTrainKind(group, data)
        : group.mode === 'subway' ? 'electric-train' : null;
      // Для ЖД-составов на втором вагоне — только настоящий номер (ref), без длинного названия.
      const ref = String(group.ref || (railKind ? '' : group.label) || '').trim();
      const bulbs = (group.bulbColors ?? []).filter(Boolean).slice(0, 2);
      const displayBody = group.mode === 'subway' ? shadeHexColor(livery.body, 0.45) : livery.body;
      for (let i = 0; i < count; i++) {
        const id = group.key + '#' + i;
        this.vehicles.push({
          id,
          key: group.key,
          index: i,
          group,
          coords: line,
          cum,
          total,
          distance: prevDistances.get(id) ?? ((i + 0.5) / count) * total,
          speed: baseSpeed,
          kind: mode,
          body: displayBody,
          roof,
          ref,
          bulbs,
          railKind,
          segmentOneway,
        });
      }
    }
    this.map.requestRender();
  }
  update(dt: number, _now: number): boolean {
    if (!this.visible || this.paused || this.vehicles.length === 0) return false;
    for (const v of this.vehicles) {
      v.distance = (v.distance + v.speed * this.speedFactor * dt) % v.total;
    }
    return true;
  }
  /** Положение модельки с боковым смещением на двухсторонней улице (кроме oneway). */
  private fleetPose(v: FleetVehicle2D): { lon: number; lat: number; heading: number } {
    const base = pointOnPolyline(v.coords, v.cum, v.distance);
    const isRoad = v.kind === 'bus' || v.kind === 'trolleybus';
    if (!isRoad || v.coords.length < 2 || v.total <= 0) return base;
    const d = ((v.distance % v.total) + v.total) % v.total;
    let lo = 0; let hi = v.cum.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (v.cum[mid] <= d) lo = mid; else hi = mid;
    }
    if (v.segmentOneway[lo] === true) return base;
    const a = v.coords[lo]; const b = v.coords[hi];
    if (!a || !b) return base;
    const latRad = ((a[1] + b[1]) / 2) * Math.PI / 180;
    const kx = 111320 * Math.cos(latRad);
    const ky = 110540;
    const dx = (b[0] - a[0]) * kx;
    const dy = (b[1] - a[1]) * ky;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return base;
    const side = this.leftHandTraffic ? -1 : 1;
    // В географических координатах (X восток, Y север) правая нормаль к курсу — (dy, -dx).
    const rx = (dy / len) * side;
    const ry = (-dx / len) * side;
    return {
      lon: base.lon + (rx * LANE_OFFSET_M) / Math.max(1, kx),
      lat: base.lat + (ry * LANE_OFFSET_M) / ky,
      heading: base.heading,
    };
  }
  followState(): { id: string; key: string; index: number; lon: number; lat: number; heading: number; distance: number; total: number } | null {
    if (!this.followedId) return null;
    const v = this.vehicles.find((item) => item.id === this.followedId);
    if (!v) return null;
    const pose = this.fleetPose(v);
    return { id: v.id, key: v.key, index: v.index, lon: pose.lon, lat: pose.lat, heading: pose.heading, distance: v.distance, total: v.total };
  }
  pickVehicle(clientX: number, clientY: number, radiusPx = 24): { id: string; key: string; index: number; distancePx: number } | null {
    if (!this.visible || this.vehicles.length === 0) return null;
    const rect = this.map.getCanvas().getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    let best: { id: string; key: string; index: number; distancePx: number } | null = null;
    for (const v of this.vehicles) {
      const pose = this.fleetPose(v);
      const pt = this.map.project([pose.lon, pose.lat]);
      const d = Math.hypot(pt.x - px, pt.y - py);
      if (d > Math.max(radiusPx, 14)) continue;
      if (!best || d < best.distancePx) best = { id: v.id, key: v.key, index: v.index, distancePx: d };
    }
    return best;
  }
  draw(ctx: CanvasRenderingContext2D, map: Map2D, _now: number): void {
    if (!this.visible || this.vehicles.length === 0) return;
    const bearing = map.getBearing();
    const zoom = map.getZoom();
    const baseScale = clamp((36 + (zoom - 15) * 5) * 1.35, 44, 104) / TRANSIT_SPRITE_W;
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    for (const v of this.vehicles) {
      const pose = this.fleetPose(v);
      const pt = map.project([pose.lon, pose.lat]);
      const transit = v.kind === 'bus' || v.kind === 'trolleybus' || v.kind === 'tram' || v.kind === 'rail' || v.kind === 'subway';
      if (!transit) {
        drawFigurePixel(ctx, pt.x, pt.y, pose.heading, bearing, v.kind, hashString(v.id));
        continue;
      }
      const spriteKind: TransitSpriteKind = v.railKind ?? (v.kind === 'trolleybus' ? 'trolleybus'
        : v.kind === 'tram' ? 'tram'
          : v.kind === 'rail' ? 'rail'
            : isElectricBusGroup2D(v.group) ? 'ebus' : 'bus');
      const logicalW = isTrainSpriteKind(spriteKind) ? trainSpriteWidth(spriteKind) : TRANSIT_SPRITE_W;
      const maxLen = spriteKind === 'electric-train' ? 250 : isTrainSpriteKind(spriteKind) ? 380 : Infinity;
      const scale = isTrainSpriteKind(spriteKind) ? Math.min(baseScale, maxLen / logicalW) : baseScale;
      const drawW = logicalW * scale;
      const drawH = TRANSIT_SPRITE_H * scale;
      const cull = Math.max(drawW, drawH);
      if (pt.x < -cull || pt.y < -cull || pt.x > map.getCanvas().clientWidth + cull || pt.y > map.getCanvas().clientHeight + cull) continue;
      const sprite = transitSprite(spriteKind, v.body, v.bulbs);
      const rotRad = ((pose.heading - bearing - 90) * Math.PI) / 180;
      const paleSubway = v.group.mode === 'subway';
      ctx.save();
      if (paleSubway) ctx.globalAlpha = 0.58;
      ctx.translate(Math.round(pt.x), Math.round(pt.y));
      // Спрайт нарисован «носом» вправо (+X): для курса по часовой от севера поворачиваем на -90°.
      ctx.rotate(rotRad);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(sprite, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.imageSmoothingEnabled = false;
      ctx.restore();
      const numScale = scale;
      const localX = isTrainSpriteKind(spriteKind)
        ? trainNumberLocalX(spriteKind) * numScale
        : (43 - TRANSIT_SPRITE_W / 2) * numScale;
      let textAngle = rotRad;
      if (textAngle > Math.PI / 2) textAngle -= Math.PI;
      else if (textAngle < -Math.PI / 2) textAngle += Math.PI;
      if (paleSubway) ctx.save();
      if (paleSubway) ctx.globalAlpha = 0.58;
      drawTransitNumber(
        ctx,
        pt.x + Math.cos(rotRad) * localX,
        pt.y + Math.sin(rotRad) * localX,
        textAngle,
        v.ref,
        v.body,
        numScale,
        isTrainSpriteKind(spriteKind) ? 9.5 : 11,
        isTrainSpriteKind(spriteKind) ? 20 : 20,
      );
      if (paleSubway) ctx.restore();
    }
    ctx.imageSmoothingEnabled = prevSmooth;
  }
}

export class PixelBusLayer {
  readonly id = 'bus-extras-3d';
  readonly order = 60;
  readonly type = 'custom';
  private map: Map2D;
  private pose: { lon: number; lat: number; heading: number; kind: string; colors: string[]; body: string; roof: string; roofLabel: string; terminalBreak: boolean } | null = null;

  constructor(map: Map2D) { this.map = map; }
  setBus(
    lon: number | null,
    lat: number | null,
    heading: number,
    kind: string | null,
    colors: string[] = [],
    liveryBody?: string,
    liveryRoof?: string,
    terminalBreak = false,
    roofLabel = '',
  ): void {
    if (lon === null || lat === null || !kind) {
      this.pose = null;
      this.map.setFollowHeading(null);
      this.map.requestRender();
      return;
    }
    this.pose = {
      lon, lat, heading, kind,
      colors: colors.slice(),
      body: liveryBody ?? '#2f7fd6',
      roof: liveryRoof ?? liveryBody ?? '#1e4f8f',
      roofLabel,
      terminalBreak,
    };
    this.map.setFollowHeading(heading);
    this.map.requestRender();
  }
  draw(ctx: CanvasRenderingContext2D, map: Map2D, _now: number): void {
    if (!this.pose) return;
    const p = this.pose;
    const pt = map.project([p.lon, p.lat]);
    if (pt.x < -90 || pt.y < -90 || pt.x > map.getCanvas().clientWidth + 90 || pt.y > map.getCanvas().clientHeight + 90) return;
    const zoom = map.getZoom();
    const bearing = map.getBearing();
    const figure = p.kind === 'bike' || p.kind === 'walker' || p.kind === 'hiker' || p.kind === 'horse' || p.kind === 'skier';
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    if (figure) {
      drawFigurePixel(ctx, pt.x, pt.y, p.heading, bearing, p.kind === 'bike' ? 'bicycle' : p.kind === 'horse' ? 'horse' : p.kind === 'skier' ? 'ski' : 'foot', 3);
    } else {
      const spriteKind = transitKindForBus(p.kind);
      const train = isTrainSpriteKind(spriteKind);
      let spriteW: number;
      let spriteH: number;
      let numScale: number;
      let localX: number;
      if (train) {
        // Полноценный состав: электричка 5 вагонов, локомотив с вагонами / тепловоз / паровоз — 10 вагонов.
        const logicalW = trainSpriteWidth(spriteKind);
        const baseScale = clamp((44 + (zoom - 15) * 6) * 1.35, 52, 120) / TRANSIT_SPRITE_W;
        const maxLen = spriteKind === 'electric-train' ? 250 : 380;
        const scale = Math.min(baseScale, maxLen / logicalW);
        spriteW = logicalW * scale;
        spriteH = TRANSIT_SPRITE_H * scale;
        numScale = scale;
        localX = trainNumberLocalX(spriteKind) * scale;
      } else {
        spriteW = clamp((44 + (zoom - 15) * 6) * 1.35, 52, 120);
        spriteH = spriteW * (TRANSIT_SPRITE_H / TRANSIT_SPRITE_W);
        numScale = spriteW / TRANSIT_SPRITE_W;
        localX = (43 - TRANSIT_SPRITE_W / 2) * numScale;
      }
      const sprite = transitSprite(spriteKind, p.body, p.colors);
      const rotRad = ((p.heading - bearing - 90) * Math.PI) / 180;
      ctx.save();
      ctx.translate(Math.round(pt.x), Math.round(pt.y));
      ctx.rotate(rotRad);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(sprite, -spriteW / 2, -spriteH / 2, spriteW, spriteH);
      ctx.imageSmoothingEnabled = false;
      ctx.restore();
      let textAngle = rotRad;
      if (textAngle > Math.PI / 2) textAngle -= Math.PI;
      else if (textAngle < -Math.PI / 2) textAngle += Math.PI;
      drawTransitNumber(ctx, pt.x + Math.cos(rotRad) * localX, pt.y + Math.sin(rotRad) * localX, textAngle, p.roofLabel, p.body, numScale);
    }
    if (p.terminalBreak && !figure) {
      // Водитель вышел размяться рядом с машиной (пиксельная фигурка)
      const dx = 18; const dy = -14;
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(Math.round(pt.x + dx), Math.round(pt.y + dy + 8), 3, 5);
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(Math.round(pt.x + dx), Math.round(pt.y + dy + 4), 3, 4);
      ctx.fillStyle = '#f2c9a5';
      ctx.fillRect(Math.round(pt.x + dx), Math.round(pt.y + dy), 3, 3);
      ctx.restore();
    }
    ctx.imageSmoothingEnabled = prevSmooth;
  }
}

interface Xmas2DItem {
  lon: number; lat: number; kind: string; name: string; location: string; icon: string; label: string;
  seed: number;
}

export class PixelXmasLayer {
  readonly id = 'xmas-3d';
  readonly order = 10;
  readonly type = 'custom';
  private map: Map2D;
  private visible = true;
  private items: Xmas2DItem[] = [];

  constructor(map: Map2D) { this.map = map; }
  setVisible(on: boolean): void { this.visible = on; this.map.requestRender(); }
  setData(data: OsmData): void {
    const items: Xmas2DItem[] = [];
    const add = (lon: number, lat: number, kindRaw: string, tags: Record<string, string>): void => {
      const kind = kindRaw.toLowerCase();
      const name = localizedName(tags);
      const location = tags['addr:street'] ?? tags['addr:place'] ?? '';
      const meta = kind.includes('tree') ? { icon: '🎄', label: 'Ёлка' }
        : kind.includes('cone') ? { icon: '🎄', label: 'Ёлка-конус' }
        : kind.includes('ice') || kind.includes('rink') ? { icon: '⛸️', label: 'Каток' }
        : kind.includes('market') ? { icon: '🎪', label: 'Новогодняя ярмарка' }
        : kind.includes('light') ? { icon: '✨', label: 'Праздничная подсветка' }
        : kind.includes('market') ? { icon: '🎪', label: 'Новогодняя ярмарка' }
        : { icon: '🎄', label: 'Новогоднее украшение' };
      items.push({
        lon, lat, kind, name, location,
        icon: meta.icon, label: meta.label,
        seed: hashString(kind + ':' + Math.round(lon * 1e5) + ':' + Math.round(lat * 1e5)),
      });
    };
    for (const node of data.nodes.values()) {
      const xf = (node.tags['xmas:feature'] ?? '').trim();
      if (xf) add(node.lon, node.lat, xf, node.tags);
      else if (node.tags.leisure === 'ice_rink') add(node.lon, node.lat, 'ice_rink', node.tags);
    }
    for (const way of data.ways.values()) {
      const xf = (way.tags['xmas:feature'] ?? '').trim();
      const isRink = way.tags.leisure === 'ice_rink';
      if (!xf && !isRink) continue;
      const coords = wayCoords(way, data);
      if (coords.length === 0) continue;
      let lon = 0; let lat = 0;
      for (const c of coords) { lon += c[0]; lat += c[1]; }
      add(lon / coords.length, lat / coords.length, xf || 'ice_rink', way.tags);
    }
    this.items = items;
    this.map.requestRender();
  }
  pick(lon: number, lat: number): { icon: string; label: string; name: string; location: string } | null {
    if (!this.visible) return null;
    const p: LonLat = [lon, lat];
    let best: Xmas2DItem | null = null; let bestD = 28;
    for (const item of this.items) {
      const d = distanceMeters(p, [item.lon, item.lat]);
      if (d <= bestD) { bestD = d; best = item; }
    }
    return best ? { icon: best.icon, label: best.label, name: best.name, location: best.location } : null;
  }
  draw(ctx: CanvasRenderingContext2D, map: Map2D, _now: number): void {
    if (!this.visible || this.items.length === 0) return;
    const zoom = map.getZoom();
    const size = clamp(8 + (zoom - 12) * 2, 8, 34);
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    for (const item of this.items) {
      const pt = map.project([item.lon, item.lat]);
      if (pt.x < -size || pt.y < -size || pt.x > map.getCanvas().clientWidth + size || pt.y > map.getCanvas().clientHeight + size) continue;
      const x = Math.round(pt.x); const y = Math.round(pt.y);
      const s = Math.max(2, Math.round(size / 4));
      if (item.kind.includes('ice') || item.kind.includes('rink')) {
        ctx.fillStyle = 'rgba(17,24,39,0.4)';
        ctx.fillRect(x - s * 3 - 1, y - s * 2 - 1, s * 6 + 2, s * 4 + 2);
        ctx.fillStyle = '#bae6fd';
        ctx.fillRect(x - s * 3, y - s * 2, s * 6, s * 4);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x - s * 3, y - s, s * 6, Math.max(1, s * 0.5));
      } else if (item.kind.includes('light')) {
        ctx.fillStyle = '#fde047';
        for (let i = -2; i <= 2; i++) ctx.fillRect(x + i * s, y - s + ((i + item.seed) & 1) * s, s, s);
      } else if (item.kind.includes('market')) {
        ctx.fillStyle = '#7c2d12';
        ctx.fillRect(x - s * 3, y - s, s * 6, s * 2);
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(x - s * 3, y - s * 2, s * 6, s);
        ctx.fillStyle = '#fde68a';
        ctx.fillRect(x - s, y, s * 2, s);
      } else {
        // Ёлка/украшение: ступенчатая пиксельная крона (узкая сверху, широкая снизу) + ствол и звезда
        ctx.fillStyle = 'rgba(17,24,39,0.35)';
        ctx.fillRect(x - s * 2, y + s * 2, s * 4, s);
        ctx.fillStyle = '#78350f';
        ctx.fillRect(x - Math.round(s / 2), y + s, s, s * 2);
        const shades = ['#22c55e', '#16a34a', '#15803d', '#166534'];
        for (let row = 0; row < 4; row++) {
          ctx.fillStyle = shades[row % shades.length];
          const half = row + 1;
          // Верхний ряд — 2s, нижний — 8s: крона расширяется книзу, как у настоящей ёлки.
          ctx.fillRect(x - half * s, y - 3 * s + row * s, half * 2 * s, s);
        }
        ctx.fillStyle = '#fde047';
        ctx.fillRect(x - Math.round(s / 2), y - 4 * s, s, s);
        ctx.fillStyle = '#ef4444';
        ctx.fillRect(x - s, y - 2 * s, s, s);
        ctx.fillRect(x + s, y - s, s, s);
        ctx.fillRect(x - s * 2, y, s, s);
      }
    }
    ctx.imageSmoothingEnabled = prevSmooth;
  }
}

function tactileKindOf(tags: Record<string, string>): 'yes' | 'contrasted' | 'partial' | 'incorrect' | 'primitive' | null {
  const raw = (tags.tactile_paving ?? '').trim().toLowerCase();
  if (!raw || raw === 'no' || raw === 'none' || raw === 'unknown') return null;
  if (raw === 'partial' || raw === 'half' || raw.includes(';')) return 'partial';
  if (raw === 'incorrect' || raw === 'wrong' || raw === 'bad' || raw === 'limited') return 'incorrect';
  if (raw === 'contrasted' || raw === 'contrast') return 'contrasted';
  if (raw === 'primitive') return 'primitive';
  return 'yes';
}

export class PixelAmenitiesLayer {
  readonly id = 'stop-amenities-3d';
  readonly order = 40;
  readonly type = 'custom';
  private map: Map2D;
  private visible = false;
  private platforms: Array<{ key: string; lon: number; lat: number; tags: Record<string, string> }> = [];

  constructor(map: Map2D) { this.map = map; }
  setVisible(on: boolean): void { this.visible = on; this.map.requestRender(); }
  setData(_data: OsmData, platforms: Array<{ key: string; lon: number; lat: number; tags: Record<string, string> }>): void {
    this.platforms = platforms.filter((p) => {
      const tags = p.tags;
      return tags.shelter === 'yes' || tags.shelter === 'shelter' || tags.bench === 'yes'
        || tags.bin === 'yes' || tags.waste_basket === 'yes' || tags.lit === 'yes'
        || (!!tags.departures_board && tags.departures_board !== 'no')
        || (!!tags.departure_board && tags.departure_board !== 'no')
        || tactileKindOf(tags) !== null;
    });
    this.map.requestRender();
  }
  draw(ctx: CanvasRenderingContext2D, map: Map2D, _now: number): void {
    if (!this.visible || this.platforms.length === 0) return;
    const zoom = map.getZoom();
    if (zoom < 14.5) return;
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    const peoplePalette = ['#ff3d81', '#00d9ff', '#7cff3a', '#ffd21f', '#c44dff', '#ff5a36'];
    for (const p of this.platforms) {
      const pt = map.project([p.lon, p.lat]);
      if (pt.x < -40 || pt.y < -40 || pt.x > map.getCanvas().clientWidth + 40 || pt.y > map.getCanvas().clientHeight + 40) continue;
      const x = Math.round(pt.x); const y = Math.round(pt.y);
      const tags = p.tags;
      const seed = hashString(p.key);
      const s = Math.max(2, Math.round(clamp(2 + (zoom - 15) * 0.7, 2, 5)));
      // Навес
      if (tags.shelter === 'yes' || tags.shelter === 'shelter') {
        ctx.fillStyle = '#334155';
        ctx.fillRect(x - s * 4 - 1, y - s * 4 - 1, s * 8 + 2, s * 2 + 2);
        ctx.fillStyle = '#60a5fa';
        ctx.fillRect(x - s * 4, y - s * 4, s * 8, s * 2);
        ctx.fillStyle = '#94a3b8';
        ctx.fillRect(x - s * 4, y - s * 2, s, s * 3);
        ctx.fillRect(x + s * 3, y - s * 2, s, s * 3);
      }
      // Скамейка
      if (tags.bench === 'yes') {
        ctx.fillStyle = '#92400e';
        ctx.fillRect(x - s * 3, y + s, s * 6, s);
        ctx.fillStyle = '#b45309';
        ctx.fillRect(x - s * 3, y + s * 2, s, s);
        ctx.fillRect(x + s * 2, y + s * 2, s, s);
      }
      // Мусорка
      if (tags.bin === 'yes' || tags.waste_basket === 'yes') {
        ctx.fillStyle = '#475569';
        ctx.fillRect(x + s * 5, y - s, s * 2, s * 3);
      }
      // Освещение
      if (tags.lit === 'yes') {
        ctx.fillStyle = '#facc15';
        ctx.fillRect(x - s * 6, y - s * 5, s * 2, s * 2);
        ctx.fillStyle = '#64748b';
        ctx.fillRect(x - s * 5, y - s * 3, s, s * 4);
      }
      // Табло: электронные — чёрный экран с цветными строками; расписание — светлое с сеткой, вертикально.
      const board = (tags.departures_board || tags.departure_board || '').trim().toLowerCase();
      if (board && board !== 'no') {
        const isRealtime = board === 'realtime' || board === 'real-time' || board === 'live';
        const isDelay = board === 'delay' || board === 'delays';
        const isElectronic = isRealtime || isDelay;
        if (!isElectronic) {
          const bw = s * 3;
          const bh = s * 4;
          const bx = x + s * 3;
          const by = y - s * 6;
          ctx.fillStyle = '#111827';
          ctx.fillRect(bx - 1, by - 1, bw + 2, bh + 2);
          ctx.fillStyle = board === 'timetable' || board === 'schedule' ? '#cfe8ff' : '#fff06a';
          ctx.fillRect(bx, by, bw, bh);
          ctx.fillStyle = board === 'timetable' || board === 'schedule' ? '#1d5fd0' : '#1a6dff';
          ctx.fillRect(bx + s / 2, by + s / 2, bw - s, Math.max(1, Math.round(s / 2)));
          for (let r = 1; r < 4; r++) {
            ctx.fillRect(bx + s / 2, by + s / 2 + r * s, bw - s, Math.max(1, Math.round(s / 2)));
          }
          ctx.fillRect(bx + Math.round(bw / 2), by + s / 2, Math.max(1, Math.round(s / 2)), bh - s);
        } else {
          const bw = s * 3;
          const bh = s * 4;
          const bx = x + s * 3;
          const by = y - s * 6;
          ctx.fillStyle = '#111827';
          ctx.fillRect(bx - 1, by - 1, bw + 2, bh + 2);
          ctx.fillStyle = '#05070a';
          ctx.fillRect(bx, by, bw, bh);
          const rows = isRealtime
            ? ['#35ff7a', '#ffe14d', '#4dd8ff']
            : ['#ffa53d', '#ff5a4d', '#ffe14d'];
          const rowH = Math.max(1, Math.round(s * 0.6));
          for (let r = 0; r < rows.length; r++) {
            ctx.fillStyle = rows[r];
            ctx.fillRect(bx + s / 2, by + s / 2 + r * (rowH + Math.max(1, Math.round(s / 2))), bw - s, rowH);
          }
        }
      }
      // Детерминированные пиксельные человечки у платформы
      const count = (tags.shelter === 'yes' || tags.shelter === 'shelter') ? 1 + (seed % 2) : (seed % 2);
      for (let i = 0; i < count; i++) {
        const px = x - s * 3 + ((seed >> (i * 3)) & 7) * s;
        const py = y + s * 3 + ((seed >> (i * 2 + 1)) & 3) * s;
        const color = peoplePalette[(seed >> (i * 4)) % peoplePalette.length];
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(px, py + s, s, s * 2);
        ctx.fillStyle = color;
        ctx.fillRect(px, py - s, s * 2, s * 2);
        ctx.fillStyle = '#f2c9a5';
        ctx.fillRect(px, py - s * 2, s * 2, s);
      }
      // Тактильная плитка — жёлтая полоска с выступами перед остановкой; неправильная — красно-оранжевая, частичная — половина.
      const tactile = tactileKindOf(tags);
      if (tactile) {
        const fullW = s * 10;
        const stripW = tactile === 'partial' ? Math.max(s * 4, Math.round(fullW / 2)) : fullW;
        const stripX = tactile === 'partial' ? x - Math.round(fullW / 2) : x - Math.round(stripW / 2);
        const stripY = y + s * 10;
        const stripH = Math.max(2, s + 1);
        ctx.fillStyle = '#11151c';
        ctx.fillRect(stripX - 1, stripY - 1, stripW + 2, stripH + 2);
        ctx.fillStyle = tactile === 'incorrect' ? '#ff5a36'
          : tactile === 'primitive' ? '#d9b23c'
            : tactile === 'contrasted' ? '#ffe94a' : '#ffd21f';
        ctx.fillRect(stripX, stripY, stripW, stripH);
        ctx.fillStyle = tactile === 'incorrect' ? '#ffe94a' : tactile === 'contrasted' ? '#ffffff' : '#fff59a';
        const step = Math.max(3, Math.round(s * 1.6));
        for (let sx = stripX + 1; sx + 1 < stripX + stripW; sx += step) {
          ctx.fillRect(sx, stripY + 1, Math.max(1, s - 1), Math.max(1, stripH - 2));
        }
      }
    }
    ctx.imageSmoothingEnabled = prevSmooth;
  }
}

export class PixelStreetSignsLayer {
  readonly id = 'street-signs-3d';
  readonly order = 35;
  readonly type = 'custom';
  private map: Map2D;
  private visible = false;
  private signs: Array<{ lon: number; lat: number; name: string }> = [];

  constructor(map: Map2D) { this.map = map; }
  setVisible(on: boolean): void { this.visible = on; this.map.requestRender(); }
  setData(data: OsmData): void {
    const signs: Array<{ lon: number; lat: number; name: string }> = [];
    const rank: Record<string, number> = { motorway: 0, trunk: 0, primary: 1, secondary: 2, tertiary: 3, residential: 4, unclassified: 5, service: 9 };
    const seen = new Set<string>();
    for (const way of data.ways.values()) {
      const highway = way.tags.highway ?? '';
      if (!(highway in rank)) continue;
      const name = localizedName(way.tags);
      if (!name) continue;
      const coords = wayCoords(way, data);
      if (coords.length < 2) continue;
      const mid = coords[Math.floor(coords.length / 2)];
      const key = name + ':' + Math.round(mid[0] * 2000) + ':' + Math.round(mid[1] * 2000);
      if (seen.has(key)) continue;
      seen.add(key);
      signs.push({ lon: mid[0], lat: mid[1], name });
      if (signs.length >= 160) break;
    }
    this.signs = signs;
    this.map.requestRender();
  }
  draw(ctx: CanvasRenderingContext2D, map: Map2D, _now: number): void {
    if (!this.visible || this.signs.length === 0) return;
    const zoom = map.getZoom();
    if (zoom < 16.5) return;
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    ctx.font = '600 10px Inter, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let drawn = 0;
    for (const sign of this.signs) {
      const pt = map.project([sign.lon, sign.lat]);
      if (pt.x < -60 || pt.y < -30 || pt.x > map.getCanvas().clientWidth + 60 || pt.y > map.getCanvas().clientHeight + 30) continue;
      const tw = ctx.measureText(sign.name).width + 10;
      const x = Math.round(pt.x - tw / 2);
      const y = Math.round(pt.y - 22);
      ctx.fillStyle = '#1e3a8a';
      ctx.fillRect(x - 1, y - 1, Math.round(tw) + 2, 16);
      ctx.fillStyle = '#f8fafc';
      ctx.fillRect(x, y, Math.round(tw), 14);
      ctx.fillStyle = '#0f172a';
      ctx.fillText(sign.name, Math.round(pt.x), y + 7.5);
      ctx.fillStyle = '#475569';
      ctx.fillRect(Math.round(pt.x) - 1, y + 15, 2, 9);
      if (++drawn >= 70) break;
    }
    ctx.imageSmoothingEnabled = prevSmooth;
  }
}

export class PixelStopDomesLayer {
  readonly id = 'stop-domes-3d';
  readonly order = 50;
  readonly type = 'custom';
  private map: Map2D;
  private points: Array<{ lon: number; lat: number; color: number; shape?: string; radius?: number; opacity?: number }> = [];

  constructor(map: Map2D) { this.map = map; }
  setPoints(points: Array<{ lon: number; lat: number; color: number; shape?: string; radius?: number; opacity?: number }>): void {
    this.points = points;
    this.map.requestRender();
  }
  draw(ctx: CanvasRenderingContext2D, map: Map2D, _now: number): void {
    if (this.points.length === 0) return;
    const zoom = map.getZoom();
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = false;
    for (const point of this.points) {
      const pt = map.project([point.lon, point.lat]);
      if (pt.x < -20 || pt.y < -20 || pt.x > map.getCanvas().clientWidth + 20 || pt.y > map.getCanvas().clientHeight + 20) continue;
      const x = Math.round(pt.x); const y = Math.round(pt.y);
      const r = Math.max(3, Math.round(clamp((point.radius ?? 5) * (zoom >= 18 ? 1 : 0.7), 3, 9)));
      const color = hexColor(point.color ?? 0xf5f7fb);
      ctx.globalAlpha = point.opacity ?? 0.45;
      if (point.shape === 'cone') {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(x, y - r);
        ctx.lineTo(x + r, y + r);
        ctx.lineTo(x - r, y + r);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.fillStyle = color;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
        ctx.fillStyle = 'rgba(255,255,255,0.7)';
        ctx.fillRect(x - Math.max(1, r / 2), y - Math.max(1, r / 2), Math.max(1, r), Math.max(1, r));
      }
      ctx.globalAlpha = 1;
    }
    ctx.imageSmoothingEnabled = prevSmooth;
  }
}

export function createPixelLayers(map: Map2D) {
  const routes = new PixelRoutesLayer(map);
  const fleet = new PixelFleetLayer(map);
  const xmas = new PixelXmasLayer(map);
  const bus = new PixelBusLayer(map);
  const streetSigns = new PixelStreetSignsLayer(map);
  const amenities = new PixelAmenitiesLayer(map);
  const domes = new PixelStopDomesLayer(map);
  map.addOverlay(xmas);
  map.addOverlay(routes);
  map.addOverlay(fleet);
  map.addOverlay(streetSigns);
  map.addOverlay(amenities);
  map.addOverlay(domes);
  map.addOverlay(bus);
  return { routes, fleet, xmas, bus, streetSigns, amenities, domes };
}