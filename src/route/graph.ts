import type { LonLat, OsmData } from '../osm/types';
import { distanceMeters, wayCoords } from '../osm/types';

export type GraphMode = 'road' | 'rail';

export interface GraphNode {
  id: string;
  lon: number;
  lat: number;
  edges: GraphEdge[];
}

export interface GraphEdge {
  id: string;
  wayId: number;
  /** Узлы исходного сегмента way (соседние nd), между которыми вставляется остановка. */
  wayNodeA: number;
  wayNodeB: number;
  from: GraphNode;
  to: GraphNode;
  coords: LonLat[];
  length: number;
  heading: number;
  mode: GraphMode;
  tags: Record<string, string>;
  /** Ребро ведёт против oneway — ехать можно, но с предупреждением. */
  contra?: boolean;
}

export interface TurnOption {
  edge: GraphEdge;
  delta: number;
}

const ROAD_HIGHWAYS = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'unclassified', 'residential', 'living_street', 'service',
  'busway', 'bus_guideway',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]);
const RAILWAYS = new Set(['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge']);

function bearing(a: LonLat, b: LonLat): number {
  const lat1 = a[1] * Math.PI / 180;
  const lat2 = b[1] * Math.PI / 180;
  const dLon = (b[0] - a[0]) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

export function angleDelta(from: number, to: number): number {
  return ((to - from + 540) % 360) - 180;
}

// ── Геометрические пересечения way без общей ноды ─────────────────────────
// В OSM перекрёсток/сервисное ответвление часто нарисованы без разрезания way:
// геометрия пересекается, но общей ноды нет. Для графа вождения такие места
// соединяем виртуальными узлами, иначе повороты и ответвления пропускаются.
const VIRTUAL_TOUCH_M = 1.2;
const VIRTUAL_EPS = 1e-6;

/** Точка на отрезке a-b в параметре t (0..1) в географических координатах. */
function lerpLonLat(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}
function distPointToSegMeters(p: LonLat, a: LonLat, b: LonLat): { dist: number; t: number; point: LonLat } {
  const latRad = ((a[1] + b[1]) / 2) * Math.PI / 180;
  const kx = 111320 * Math.cos(latRad);
  const ky = 110540;
  const ax = a[0] * kx, ay = a[1] * ky;
  const bx = b[0] * kx, by = b[1] * ky;
  const px = p[0] * kx, py = p[1] * ky;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const qx = ax + dx * t, qy = ay + dy * t;
  const dist = Math.hypot(px - qx, py - qy);
  return { dist, t, point: lerpLonLat(a, b, t) };
}
/** Пересечение двух отрезков (внутреннее или касание концом). */
function segmentIntersection(a: LonLat, b: LonLat, c: LonLat, d: LonLat): { t: number; u: number; point: LonLat } | null {
  const latRad = ((a[1] + b[1] + c[1] + d[1]) / 4) * Math.PI / 180;
  const kx = 111320 * Math.cos(latRad);
  const ky = 110540;
  const ax = a[0] * kx, ay = a[1] * ky;
  const bx = b[0] * kx, by = b[1] * ky;
  const cx = c[0] * kx, cy = c[1] * ky;
  const dx = d[0] * kx, dy = d[1] * ky;
  const rx = bx - ax, ry = by - ay;
  const sx = dx - cx, sy = dy - cy;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-9) return null;
  const qx = cx - ax, qy = cy - ay;
  const t = (qx * sy - qy * sx) / denom;
  const u = (qx * ry - qy * rx) / denom;
  if (t < -VIRTUAL_EPS || t > 1 + VIRTUAL_EPS || u < -VIRTUAL_EPS || u > 1 + VIRTUAL_EPS) return null;
  const tc = Math.max(0, Math.min(1, t));
  return { t: tc, u: Math.max(0, Math.min(1, u)), point: lerpLonLat(a, b, tc) };
}

interface GraphSegment {
  id: number;
  wayId: number;
  wayNodeA: number;
  wayNodeB: number;
  mode: GraphMode;
  tags: Record<string, string>;
  oneway: boolean;
  reverseOnly: boolean;
  from: GraphNode;
  to: GraphNode;
  coords: [LonLat, LonLat];
  edges: GraphEdge[];
}

export class RoadGraph {
  readonly nodes = new Map<string, GraphNode>();
  readonly edges: GraphEdge[] = [];
  private readonly seenWays = new Set<number>();
  private edgeSeq = 0;
  private segSeq = 0;
  private readonly segments = new Map<number, GraphSegment>();
  private readonly grid = new Map<string, Set<number>>();
  private static readonly GRID_LON = 0.002;
  private static readonly GRID_LAT = 0.0025;

  static build(data: OsmData): RoadGraph {
    const graph = new RoadGraph();
    graph.addData(data);
    return graph;
  }

  private gridKey(ix: number, iy: number): string {
    return ix + ',' + iy;
  }
  private addSegmentToGrid(seg: GraphSegment): void {
    const [a, b] = seg.coords;
    const minIx = Math.floor(Math.min(a[0], b[0]) / RoadGraph.GRID_LON);
    const maxIx = Math.floor(Math.max(a[0], b[0]) / RoadGraph.GRID_LON);
    const minIy = Math.floor(Math.min(a[1], b[1]) / RoadGraph.GRID_LAT);
    const maxIy = Math.floor(Math.max(a[1], b[1]) / RoadGraph.GRID_LAT);
    for (let ix = minIx; ix <= maxIx; ix++) {
      for (let iy = minIy; iy <= maxIy; iy++) {
        const key = this.gridKey(ix, iy);
        let set = this.grid.get(key);
        if (!set) { set = new Set<number>(); this.grid.set(key, set); }
        set.add(seg.id);
      }
    }
  }
  private removeSegmentFromGrid(seg: GraphSegment): void {
    const [a, b] = seg.coords;
    const minIx = Math.floor(Math.min(a[0], b[0]) / RoadGraph.GRID_LON);
    const maxIx = Math.floor(Math.max(a[0], b[0]) / RoadGraph.GRID_LON);
    const minIy = Math.floor(Math.min(a[1], b[1]) / RoadGraph.GRID_LAT);
    const maxIy = Math.floor(Math.max(a[1], b[1]) / RoadGraph.GRID_LAT);
    for (let ix = minIx; ix <= maxIx; ix++) {
      for (let iy = minIy; iy <= maxIy; iy++) {
        const key = this.gridKey(ix, iy);
        const set = this.grid.get(key);
        if (!set) continue;
        set.delete(seg.id);
        if (set.size === 0) this.grid.delete(key);
      }
    }
  }
  private candidateSegments(a: LonLat, b: LonLat, mode: GraphMode, excludeWayId: number): GraphSegment[] {
    const minIx = Math.floor(Math.min(a[0], b[0]) / RoadGraph.GRID_LON);
    const maxIx = Math.floor(Math.max(a[0], b[0]) / RoadGraph.GRID_LON);
    const minIy = Math.floor(Math.min(a[1], b[1]) / RoadGraph.GRID_LAT);
    const maxIy = Math.floor(Math.max(a[1], b[1]) / RoadGraph.GRID_LAT);
    const ids = new Set<number>();
    for (let ix = minIx; ix <= maxIx; ix++) {
      for (let iy = minIy; iy <= maxIy; iy++) {
        const set = this.grid.get(this.gridKey(ix, iy));
        if (set) for (const id of set) ids.add(id);
      }
    }
    const out: GraphSegment[] = [];
    for (const id of ids) {
      const seg = this.segments.get(id);
      if (!seg || seg.mode !== mode || seg.wayId === excludeWayId) continue;
      out.push(seg);
    }
    return out;
  }
  private removeSegmentEdges(seg: GraphSegment): void {
    for (const edge of seg.edges) {
      const fromList = edge.from.edges;
      const i = fromList.indexOf(edge);
      if (i >= 0) fromList.splice(i, 1);
      const j = this.edges.indexOf(edge);
      if (j >= 0) this.edges.splice(j, 1);
    }
    seg.edges.length = 0;
  }
  private createSegment(
    wayId: number,
    tags: Record<string, string>,
    mode: GraphMode,
    oneway: boolean,
    reverseOnly: boolean,
    from: GraphNode,
    to: GraphNode,
    a: LonLat,
    b: LonLat,
    wayNodeA: number,
    wayNodeB: number,
  ): { seg: GraphSegment; added: number } {
    const length = distanceMeters(a, b);
    const heading = bearing(a, b);
    const baseId = this.edgeSeq++;
    const id = 'e' + baseId;
    const forward: GraphEdge = {
      id: id + 'f', wayId, wayNodeA, wayNodeB, from, to, coords: [a, b], length, heading, mode,
      tags, contra: reverseOnly,
    };
    const reverse: GraphEdge = {
      id: id + 'r', wayId, wayNodeA, wayNodeB, from: to, to: from, coords: [b, a],
      length, heading: (heading + 180) % 360, mode, tags, contra: oneway,
    };
    let added = 0;
    const edgeList: GraphEdge[] = [];
    // обе стороны добавляем всегда: редактор должен уметь записать
    // движение против oneway (автобусам иногда разрешено), но с флагом contra
    if (!reverseOnly) {
      from.edges.push(forward);
      this.edges.push(forward);
      edgeList.push(forward);
      added++;
    }
    to.edges.push(reverse);
    this.edges.push(reverse);
    edgeList.push(reverse);
    added++;
    const seg: GraphSegment = {
      id: this.segSeq++, wayId, wayNodeA, wayNodeB, mode, tags, oneway, reverseOnly, from, to, coords: [a, b], edges: edgeList,
    };
    this.segments.set(seg.id, seg);
    this.addSegmentToGrid(seg);
    return { seg, added };
  }
  private splitSegment(seg: GraphSegment, node: GraphNode): void {
    if (seg.from.id === node.id || seg.to.id === node.id) return;
    const [a, b] = seg.coords;
    this.removeSegmentFromGrid(seg);
    this.removeSegmentEdges(seg);
    this.segments.delete(seg.id);
    const nc: LonLat = [node.lon, node.lat];
    this.createSegment(seg.wayId, seg.tags, seg.mode, seg.oneway, seg.reverseOnly, seg.from, node, a, nc, seg.wayNodeA, seg.wayNodeB);
    this.createSegment(seg.wayId, seg.tags, seg.mode, seg.oneway, seg.reverseOnly, node, seg.to, nc, b, seg.wayNodeA, seg.wayNodeB);
  }
  private virtualNode(point: LonLat): GraphNode {
    const lon = Math.round(point[0] * 1e7) / 1e7;
    const lat = Math.round(point[1] * 1e7) / 1e7;
    return this.node('v:' + lon.toFixed(7) + ':' + lat.toFixed(7), lon, lat);
  }

  /** Добавляет в существующий граф только новые way из загруженного куска. */
  addData(data: OsmData): number {
    let added = 0;
    for (const way of data.ways.values()) {
      if (this.seenWays.has(way.id)) continue;
      this.seenWays.add(way.id);
      const highway = way.tags.highway ?? '';
      const railway = way.tags.railway ?? '';
      const mode: GraphMode | null = ROAD_HIGHWAYS.has(highway) ? 'road'
        : RAILWAYS.has(railway) ? 'rail' : null;
      if (!mode) continue;

      const coords = wayCoords(way, data);
      if (coords.length < 2) continue;
      const oneway = way.tags.oneway === 'yes' || way.tags.oneway === '1' || way.tags.oneway === 'true';
      const reverseOnly = way.tags.oneway === '-1';

      for (let i = 1; i < coords.length; i++) {
        const a = coords[i - 1];
        const b = coords[i];
        if (a[0] === b[0] && a[1] === b[1]) continue;
        const fromNode = this.node('n' + way.nodes[i - 1], a[0], a[1]);
        const toNode = this.node('n' + way.nodes[i], b[0], b[1]);

        // Собираем точки пересечения нового отрезка с уже загруженными way.
        interface Piece { t: number; node: GraphNode; }
        const pieces: Piece[] = [
          { t: 0, node: fromNode },
          { t: 1, node: toNode },
        ];
        const candidates = this.candidateSegments(a, b, mode, way.id);
        for (const other of candidates) {
          // other мог быть разрезан раньше в этом же цикле — это нормально, берём актуальный сегмент.
          const seg = this.segments.get(other.id);
          if (!seg) continue;
          const c = seg.coords[0];
          const d = seg.coords[1];
          const hit = segmentIntersection(a, b, c, d);
          let tNew: number | null = null;
          let node: GraphNode | null = null;
          let doSplitOther = false;
          if (hit) {
            const newEndpointA = hit.t <= 0.002 ? fromNode : null;
            const newEndpointB = hit.t >= 0.998 ? toNode : null;
            const oldEndpointC = hit.u <= 0.002 ? seg.from : null;
            const oldEndpointD = hit.u >= 0.998 ? seg.to : null;
            if (hit.t > 0.002 && hit.t < 0.998 && hit.u > 0.002 && hit.u < 0.998) {
              // Пересечение в серединах обоих отрезков — виртуальная нода.
              node = this.virtualNode(hit.point);
              tNew = hit.t;
              doSplitOther = true;
            } else if (newEndpointA || newEndpointB) {
              node = newEndpointA ?? newEndpointB;
              tNew = newEndpointA ? 0 : 1;
              if (!oldEndpointC && !oldEndpointD) doSplitOther = true;
            } else if (oldEndpointC || oldEndpointD) {
              node = oldEndpointC ?? oldEndpointD;
              tNew = hit.t;
            }
          }
          // T-образное примыкание с небольшим зазором: конец нового отрезка рядом с серединой чужого.
          if (!node) {
            for (const [endNode, endPoint, endT] of [
              [fromNode, a, 0] as [GraphNode, LonLat, number],
              [toNode, b, 1] as [GraphNode, LonLat, number],
            ]) {
              const near = distPointToSegMeters(endPoint, c, d);
              if (near.dist <= VIRTUAL_TOUCH_M && near.t > 0.002 && near.t < 0.998) {
                node = endNode;
                tNew = endT;
                doSplitOther = true;
                break;
              }
            }
          }
          if (!node) {
            const cNear = distPointToSegMeters(c, a, b);
            const dNear = distPointToSegMeters(d, a, b);
            if (cNear.dist <= VIRTUAL_TOUCH_M && cNear.t > 0.002 && cNear.t < 0.998) {
              node = seg.from;
              tNew = cNear.t;
            } else if (dNear.dist <= VIRTUAL_TOUCH_M && dNear.t > 0.002 && dNear.t < 0.998) {
              node = seg.to;
              tNew = dNear.t;
            }
          }
          if (!node || tNew === null) continue;
          if (doSplitOther) {
            // Если нода-конец нового отрезка чуть в стороне от чужой линии, разрезаем чужой
            // отрезок по этой же ноде — получаем общую вершину и связность.
            const splitSeg = this.segments.get(seg.id);
            if (splitSeg) this.splitSegment(splitSeg, node);
          }
          if (node.id === fromNode.id || node.id === toNode.id) {
            if (tNew > 0.001 && tNew < 0.999) pieces.push({ t: tNew, node });
            continue;
          }
          if (tNew > 0.001 && tNew < 0.999) pieces.push({ t: tNew, node });
        }
        pieces.sort((x, y) => x.t - y.t);
        const merged: Piece[] = [];
        for (const piece of pieces) {
          const last = merged[merged.length - 1];
          if (last && Math.abs(last.t - piece.t) < 0.002) continue;
          merged.push(piece);
        }
        for (let k = 1; k < merged.length; k++) {
          const prev = merged[k - 1];
          const next = merged[k];
          if (prev.node.id === next.node.id) continue;
          const pA: LonLat = [prev.node.lon, prev.node.lat];
          const pB: LonLat = [next.node.lon, next.node.lat];
          if (pA[0] === pB[0] && pA[1] === pB[1]) continue;
          const res = this.createSegment(way.id, way.tags, mode, oneway, reverseOnly, prev.node, next.node, pA, pB, way.nodes[i - 1], way.nodes[i]);
          added += res.added;
        }
      }
    }
    return added;
  }

  private node(id: string, lon: number, lat: number): GraphNode {
    let node = this.nodes.get(id);
    if (!node) {
      node = { id, lon, lat, edges: [] };
      this.nodes.set(id, node);
    }
    return node;
  }

  nearestNode(lon: number, lat: number): GraphNode | null {
    let best: GraphNode | null = null;
    let bestDistance = Infinity;
    for (const node of this.nodes.values()) {
      const d = distanceMeters([lon, lat], [node.lon, node.lat]);
      if (d < bestDistance) {
        bestDistance = d;
        best = node;
      }
    }
    return best;
  }

  /**
   * Варианты продолжения из узла. heading — направление фактического движения
   * (для движения против геометрии ребра это heading+180), prevNodeId — узел,
   * откуда мы приехали (чтобы не предлагать разворот обратно по тому же way).
   */
  options(
    node: GraphNode,
    current: GraphEdge,
    heading: number = current.heading,
    prevNodeId: string = current.from.id,
  ): TurnOption[] {
    const sameMode = node.edges.filter((edge) => edge.mode === current.mode);
    const withoutUturn = sameMode.filter((edge) =>
      !(edge.to.id === prevNodeId && edge.wayId === current.wayId));
    const candidates = withoutUturn.length > 0 ? withoutUturn : sameMode;
    return candidates
      .map((edge) => ({ edge, delta: angleDelta(heading, edge.heading) }))
      .sort((a, b) => a.delta - b.delta);
  }
}
