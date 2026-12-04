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

function platformFor(node: OsmNode, data: OsmData): PlatformRef | undefined {
  let best: PlatformRef | undefined;
  let bestDistance = 80;

  for (const other of data.nodes.values()) {
    if (other.id === node.id) continue;
    if (other.tags['public_transport'] !== 'platform' && other.tags.railway !== 'platform') continue;
    const d = distanceMeters([node.lon, node.lat], [other.lon, other.lat]);
    if (d < bestDistance) {
      bestDistance = d;
      best = { type: 'node', id: other.id };
    }
  }

  for (const way of data.ways.values()) {
    if (way.tags['public_transport'] !== 'platform' && way.tags.railway !== 'platform') continue;
    const coords = wayCoords(way, data);
    if (coords.length === 0) continue;
    let lon = 0; let lat = 0;
    for (const c of coords) { lon += c[0]; lat += c[1]; }
    const center: LonLat = [lon / coords.length, lat / coords.length];
    const d = distanceMeters([node.lon, node.lat], center);
    if (d < bestDistance) {
      bestDistance = d;
      best = { type: 'way', id: way.id };
    }
  }
  return best;
}

export function collectStops(data: OsmData): StopCandidate[] {
  const out: StopCandidate[] = [];
  for (const node of data.nodes.values()) {
    const isStop = node.tags['public_transport'] === 'stop_position';
    const isBus = node.tags.highway === 'bus_stop';
    const isTram = node.tags.railway === 'tram_stop';
    if (!isStop && !isBus && !isTram) continue;
    out.push({
      node,
      platform: platformFor(node, data),
      label: node.tags.name || node.tags.ref || ('Остановка ' + node.id),
      lon: node.lon,
      lat: node.lat,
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
