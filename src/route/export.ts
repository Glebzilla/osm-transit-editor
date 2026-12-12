import type { OsmData } from '../osm/types';
import type { CreatedStop, RouteDraft, RouteStop } from './drive';

export interface RouteMeta {
  ref: string;
  name: string;
  from: string;
  to: string;
  route: string;
  operator: string;
  network: string;
  /** Дополнительные теги из редактора: дополняют стандартные и переопределяют их. */
  tags?: Record<string, string>;
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const MODE_TAG: Record<string, string> = { bus: 'bus', tram: 'tram', trolleybus: 'trolleybus', rail: 'rail' };

/** Название по умолчанию: «Трамвай 5: откуда → куда». */
export function defaultRouteName(meta: RouteMeta): string {
  return (meta.route === 'tram' ? 'Трамвай' : meta.route === 'trolleybus' ? 'Троллейбус' : 'Автобус')
    + (meta.ref ? ' ' + meta.ref : '')
    + (meta.from || meta.to ? ': ' + meta.from + ' → ' + meta.to : '');
}

/** Роль члена отношения: stop / platform плюс «_только вход/выход». */
function relationRole(member: RouteStop, base: 'stop' | 'platform'): string {
  const access = member.access;
  return base + (access === 'entry' ? '_entry_only' : access === 'exit' ? '_exit_only' : '');
}

function stopTags(stop: CreatedStop): Record<string, string> {
  return {
    public_transport: 'stop_position',
    name: stop.name,
    [MODE_TAG[stop.mode] ?? 'bus']: 'yes',
  };
}

function tagsXml(tags: Record<string, string>, indent = '   '): string {
  let out = '';
  for (const [key, value] of Object.entries(tags)) {
    if (!value) continue;
    out += indent + '<tag k="' + esc(key) + '" v="' + esc(value) + '"/>\n';
  }
  return out;
}

export function buildRouteOsm(draft: RouteDraft, data: OsmData, meta: RouteMeta): string {
  const nodeIds = new Set<number>();
  const wayIds = new Set<number>();

  for (const wayId of draft.ways) {
    const way = data.ways.get(wayId);
    if (!way) continue;
    wayIds.add(wayId);
    for (const nodeId of way.nodes) nodeIds.add(nodeId);
  }
  const createdStops: CreatedStop[] = [];
  for (const member of draft.stops) {
    if (member.created) {
      createdStops.push(member.created);
      continue;
    }
    const isPlatformMember = (member.role ?? 'stop') === 'platform';
    if (isPlatformMember) {
      const ref = member.platform ?? { type: 'node' as const, id: member.stopId };
      if (ref.type === 'node') nodeIds.add(ref.id);
      else {
        wayIds.add(ref.id);
        const way = data.ways.get(ref.id);
        if (way) for (const nodeId of way.nodes) nodeIds.add(nodeId);
      }
      continue;
    }
    nodeIds.add(member.stopId);
    if (member.platform) {
      if (member.platform.type === 'node') nodeIds.add(member.platform.id);
      else {
        wayIds.add(member.platform.id);
        const way = data.ways.get(member.platform.id);
        if (way) for (const nodeId of way.nodes) nodeIds.add(nodeId);
      }
    }
  }

  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';

  for (const id of nodeIds) {
    const node = data.nodes.get(id);
    if (!node) continue;
    xml += '  <node id="' + id + '" version="' + node.version + '" lat="'
      + node.lat.toFixed(7) + '" lon="' + node.lon.toFixed(7) + '">\n';
    xml += tagsXml(node.tags);
    xml += '  </node>\n';
  }

  for (const stop of createdStops) {
    xml += '  <node id="' + stop.tempId + '" version="0" lat="'
      + stop.lat.toFixed(7) + '" lon="' + stop.lon.toFixed(7) + '">\n';
    xml += tagsXml(stopTags(stop));
    xml += '  </node>\n';
    if (stop.platform) {
      xml += nodeXml(stop.platform.tempId, 0, stop.platform.lat, stop.platform.lon, {
        public_transport: 'platform',
        name: stop.name,
        [MODE_TAG[stop.mode] ?? 'bus']: 'yes',
      });
    }
  }

  for (const id of wayIds) {
    const way = data.ways.get(id);
    if (!way) continue;
    xml += '  <way id="' + id + '" version="' + way.version + '">\n';
    for (const nodeId of way.nodes) xml += '    <nd ref="' + nodeId + '"/>\n';
    xml += tagsXml(way.tags);
    xml += '  </way>\n';
  }

  xml += '  <relation id="-1" version="0">\n';
  for (const member of draft.stops) {
    if ((member.role ?? 'stop') === 'platform') {
      const ref = member.platform ?? { type: 'node' as const, id: member.stopId };
      xml += '    <member type="' + ref.type + '" ref="' + ref.id + '" role="'
        + relationRole(member, 'platform') + '"/>\n';
      continue;
    }
    const stopRef = member.created ? member.created.tempId : member.stopId;
    xml += '    <member type="node" ref="' + stopRef + '" role="' + relationRole(member, 'stop') + '"/>\n';
    if (member.platform) {
      xml += '    <member type="' + member.platform.type + '" ref="' + member.platform.id
        + '" role="' + relationRole(member, 'platform') + '"/>\n';
    }
  }
  for (const wayId of draft.ways) {
    if (data.ways.has(wayId)) xml += '    <member type="way" ref="' + wayId + '" role=""/>\n';
  }
  const tags: Record<string, string> = {
    type: 'route',
    route: meta.route || 'bus',
    ref: meta.ref,
    name: meta.name || defaultRouteName(meta),
    from: meta.from,
    to: meta.to,
    operator: meta.operator,
    network: meta.network,
    'public_transport:version': '2',
  };
  // пользовательские теги идут после стандартных; существующие ключи меняют значение на месте
  for (const [key, value] of Object.entries(meta.tags ?? {})) {
    const name = key.trim();
    if (!name || !value || !value.trim()) continue;
    tags[name] = value;
  }
  xml += tagsXml(tags, '    ');
  xml += '  </relation>\n</osm>\n';
  return xml;
}

const OSM_ELEMENT_RE = /<(node|way|relation)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/g;

/**
 * Склеить части changes.osm. Повторный объект (тот же id) второй раз не
 * пишется: остановки и маршрут могут ссылаться на один узел, а двойные
 * элементы ломают загрузку в JOSM. Побеждает первая часть — она свежее.
 */
export function mergeOsm(parts: string[]): string {
  const seen = new Set<string>();
  let body = '';
  for (const xml of parts) {
    for (const match of xml.matchAll(OSM_ELEMENT_RE)) {
      const block = match[0];
      const id = /\bid="(-?\d+)"/.exec(block);
      const key = match[1] + ':' + (id ? id[1] : block);
      if (seen.has(key)) continue;
      seen.add(key);
      body += '  ' + block + '\n';
    }
  }
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<osm version="0.6" generator="osm-transit-editor">\n'
    + body
    + '</osm>\n';
}

export function downloadOsm(xml: string, filename: string): void {
  const blob = new Blob([xml], { type: 'application/xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export interface StopAreaDraft {
  id: number;
  name: string;
  stopId: number;
  platformType: 'node' | 'way';
  platformId: number;
}

export interface CreatedPlatformNode {
  tempId: number;
  lon: number;
  lat: number;
  name: string;
}

export interface StopChanges {
  created: CreatedStop[];
  platforms: CreatedPlatformNode[];
  areas: StopAreaDraft[];
  moved: { id: number; lat: number; lon: number }[];
  deleted: number[];
}

function nodeXml(
  id: number,
  version: number,
  lat: number,
  lon: number,
  tags: Record<string, string>,
): string {
  let xml = '  <node id="' + id + '" version="' + version + '" lat="'
    + lat.toFixed(7) + '" lon="' + lon.toFixed(7) + '">\n';
  xml += tagsXml(tags);
  xml += '  </node>\n';
  return xml;
}

export function buildStopsOsm(changes: StopChanges, data: OsmData): string {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';

  const deleted = new Set(changes.deleted);
  for (const id of changes.deleted) {
    const node = data.nodes.get(id);
    if (!node) continue;
    xml += '  <node id="' + id + '" version="' + node.version + '" action="delete"/>\n';
  }

  for (const stop of changes.created) {
    xml += nodeXml(stop.tempId, 0, stop.lat, stop.lon, stopTags(stop));
    if (stop.platform) {
      xml += nodeXml(stop.platform.tempId, 0, stop.platform.lat, stop.platform.lon, {
        public_transport: 'platform',
        name: stop.name,
        [MODE_TAG[stop.mode] ?? 'bus']: 'yes',
      });
    }
  }

  for (const platform of changes.platforms) {
    xml += nodeXml(platform.tempId, 0, platform.lat, platform.lon, {
      public_transport: 'platform',
      name: platform.name,
      bus: 'yes',
    });
  }

  for (const move of changes.moved) {
    if (deleted.has(move.id)) continue;
    const node = data.nodes.get(move.id);
    if (!node) continue;
    xml += nodeXml(node.id, node.version, move.lat, move.lon, node.tags);
  }

  for (const area of changes.areas) {
    xml += '  <relation id="' + area.id + '" version="0">\n';
    xml += '    <member type="node" ref="' + area.stopId + '" role="stop"/>\n';
    xml += '    <member type="' + area.platformType + '" ref="' + area.platformId + '" role="platform"/>\n';
    xml += tagsXml({
      type: 'public_transport',
      public_transport: 'stop_area',
      name: area.name,
    }, '    ');
    xml += '  </relation>\n';
  }

  xml += '</osm>\n';
  return xml;
}
