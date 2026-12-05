export type LonLat = [number, number];

export interface OsmNode {
  type: 'node';
  id: number;
  version: number;
  lat: number;
  lon: number;
  tags: Record<string, string>;
}

export interface OsmWay {
  type: 'way';
  id: number;
  version: number;
  nodes: number[];
  tags: Record<string, string>;
}

export interface OsmMember {
  type: 'node' | 'way' | 'relation';
  ref: number;
  role: string;
}

export interface OsmRelation {
  type: 'relation';
  id: number;
  version: number;
  members: OsmMember[];
  tags: Record<string, string>;
}

export type OsmElement = OsmNode | OsmWay | OsmRelation;

export interface OsmData {
  nodes: Map<number, OsmNode>;
  ways: Map<number, OsmWay>;
  relations: Map<number, OsmRelation>;
}

export interface BBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

export function emptyData(): OsmData {
  return { nodes: new Map(), ways: new Map(), relations: new Map() };
}

export function mergeData(target: OsmData, source: OsmData): void {
  for (const [id, node] of source.nodes) target.nodes.set(id, node);
  for (const [id, way] of source.ways) target.ways.set(id, way);
  for (const [id, relation] of source.relations) target.relations.set(id, relation);
}

export function nodeLonLat(node: OsmNode): LonLat {
  return [node.lon, node.lat];
}

export function wayCoords(way: OsmWay, data: OsmData): LonLat[] {
  const out: LonLat[] = [];
  for (const id of way.nodes) {
    const node = data.nodes.get(id);
    if (node) out.push(nodeLonLat(node));
  }
  return out;
}

export function distanceMeters(a: LonLat, b: LonLat): number {
  const lat = ((a[1] + b[1]) / 2) * Math.PI / 180;
  const dx = (b[0] - a[0]) * 111320 * Math.cos(lat);
  const dy = (b[1] - a[1]) * 110540;
  return Math.hypot(dx, dy);
}
