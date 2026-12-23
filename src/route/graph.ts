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

export class RoadGraph {
  readonly nodes = new Map<string, GraphNode>();
  readonly edges: GraphEdge[] = [];
  private readonly seenWays = new Set<number>();
  private edgeSeq = 0;

  static build(data: OsmData): RoadGraph {
    const graph = new RoadGraph();
    graph.addData(data);
    return graph;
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
        const fromId = 'n' + way.nodes[i - 1];
        const toId = 'n' + way.nodes[i];
        const from = this.node(fromId, a[0], a[1]);
        const to = this.node(toId, b[0], b[1]);
        if (from === to) continue;
        const length = distanceMeters(a, b);
        const heading = bearing(a, b);
        const id = 'e' + (this.edgeSeq++);
        const wayNodeA = way.nodes[i - 1];
        const wayNodeB = way.nodes[i];
        const forward: GraphEdge = {
          id: id + 'f', wayId: way.id, wayNodeA, wayNodeB, from, to, coords: [a, b], length, heading, mode,
          tags: way.tags, contra: reverseOnly,
        };
        const reverse: GraphEdge = {
          id: id + 'r', wayId: way.id, wayNodeA, wayNodeB, from: to, to: from, coords: [b, a],
          length, heading: (heading + 180) % 360, mode, tags: way.tags, contra: oneway,
        };
        // обе стороны добавляем всегда: редактор должен уметь записать
        // движение против oneway (автобусам иногда разрешено), но с флагом contra
        if (!reverseOnly) {
          from.edges.push(forward);
          this.edges.push(forward);
          added++;
        }
        to.edges.push(reverse);
        this.edges.push(reverse);
        added++;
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
