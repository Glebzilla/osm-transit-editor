import type { OsmData } from '../osm/types';
import type { CreatedStop, RouteDraft } from './drive';

export interface RouteMeta {
  ref: string;
  name: string;
  from: string;
  to: string;
  route: string;
  operator: string;
  network: string;
}

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const MODE_TAG: Record<string, string> = { bus: 'bus', tram: 'tram', trolleybus: 'trolleybus', rail: 'rail' };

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
  for (const stop of draft.stops) {
    if (stop.created) createdStops.push(stop.created);
    else nodeIds.add(stop.stopId);
    if (stop.platform) {
      if (stop.platform.type === 'node') nodeIds.add(stop.platform.id);
      else {
        wayIds.add(stop.platform.id);
        const way = data.ways.get(stop.platform.id);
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
  for (const stop of draft.stops) {
    const stopRef = stop.created ? stop.created.tempId : stop.stopId;
    xml += '    <member type="node" ref="' + stopRef + '" role="stop"/>\n';
    if (stop.platform) {
      xml += '    <member type="' + stop.platform.type + '" ref="' + stop.platform.id + '" role="platform"/>\n';
    }
  }
  for (const wayId of draft.ways) {
    if (data.ways.has(wayId)) xml += '    <member type="way" ref="' + wayId + '" role=""/>\n';
  }
  const tags: Record<string, string> = {
    type: 'route',
    route: meta.route || 'bus',
    ref: meta.ref,
    name: meta.name || ((meta.route === 'tram' ? 'Трамвай ' : 'Автобус ') + meta.ref
      + (meta.from || meta.to ? ': ' + meta.from + ' → ' + meta.to : '')),
    from: meta.from,
    to: meta.to,
    operator: meta.operator,
    network: meta.network,
    'public_transport:version': '2',
  };
  xml += tagsXml(tags, '    ');
  xml += '  </relation>\n</osm>\n';
  return xml;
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

export function buildStopsOsm(stops: CreatedStop[]): string {
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';

  for (const stop of stops) {
    xml += '  <node id="' + stop.tempId + '" version="0" lat="'
      + stop.lat.toFixed(7) + '" lon="' + stop.lon.toFixed(7) + '">\n';
    xml += tagsXml(stopTags(stop));
    xml += '  </node>\n';
    if (stop.platform) {
      xml += '  <node id="' + stop.platform.tempId + '" version="0" lat="'
        + stop.platform.lat.toFixed(7) + '" lon="' + stop.platform.lon.toFixed(7) + '">\n';
      xml += tagsXml({
        public_transport: 'platform',
        name: stop.name,
        [MODE_TAG[stop.mode] ?? 'bus']: 'yes',
      });
      xml += '  </node>\n';
    }
  }

  for (const stop of stops) {
    if (!stop.platform || !stop.areaId) continue;
    xml += '  <relation id="' + stop.areaId + '" version="0">\n';
    xml += '    <member type="node" ref="' + stop.tempId + '" role="stop"/>\n';
    xml += '    <member type="node" ref="' + stop.platform.tempId + '" role="platform"/>\n';
    xml += tagsXml({
      type: 'public_transport',
      public_transport: 'stop_area',
      name: stop.name,
    }, '    ');
    xml += '  </relation>\n';
  }

  xml += '</osm>\n';
  return xml;
}
