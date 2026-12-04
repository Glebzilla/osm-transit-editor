import type { FeatureCollection, Geometry } from 'geojson';
import type { GeoJSONSource, Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import type { OsmData, OsmRelation } from '../osm/types';
import { collection, platformFeature, pointFeature, routeFeature, wayFeature } from '../osm/geo';

const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };

const ROAD_CLASSES = [
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'unclassified', 'residential', 'living_street', 'service', 'busway', 'bus_guideway',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
];

export function baseStyle(): StyleSpecification {
  return {
    version: 8,
    glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
    sources: {
      satellite: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
      },
    },
    layers: [
      { id: 'satellite', type: 'raster', source: 'satellite', paint: { 'raster-opacity': 0.92 } },
    ],
  };
}

function addSource(map: MapLibreMap, id: string): void {
  if (!map.getSource(id)) map.addSource(id, { type: 'geojson', data: EMPTY });
}

function setData(map: MapLibreMap, id: string, data: FeatureCollection): void {
  const source = map.getSource(id);
  if (source) (source as GeoJSONSource).setData(data);
}

export function initLayers(map: MapLibreMap): void {
  for (const id of ['roads', 'rail', 'addresses', 'stops', 'platforms', 'routes']) addSource(map, id);

  map.addLayer({
    id: 'road-casing',
    type: 'line',
    source: 'roads',
    paint: { 'line-color': '#11151c', 'line-width': ['+', ['get', 'width'], 2], 'line-opacity': 0.7 },
  });
  map.addLayer({
    id: 'roads',
    type: 'line',
    source: 'roads',
    paint: {
      'line-color': ['match', ['get', 'class'],
        'motorway', '#f2b34b', 'trunk', '#f2c14b', 'primary', '#f0d060',
        'secondary', '#e8e8e8', 'tertiary', '#d8dde6', '#b9c0cc'],
      'line-width': ['get', 'width'],
      'line-opacity': 0.9,
    },
  });
  map.addLayer({
    id: 'rail',
    type: 'line',
    source: 'rail',
    paint: {
      'line-color': '#1e232c',
      'line-width': 2.5,
      'line-dasharray': [2, 1.5],
    },
  });

  map.addLayer({
    id: 'platform-fill',
    type: 'fill',
    source: 'platforms',
    filter: ['==', ['geometry-type'], 'Polygon'],
    paint: { 'fill-color': '#40c9b0', 'fill-opacity': 0.35 },
  });
  map.addLayer({
    id: 'platform-line',
    type: 'line',
    source: 'platforms',
    paint: { 'line-color': '#40c9b0', 'line-width': 2.5, 'line-opacity': 0.95 },
  });

  map.addLayer({
    id: 'addresses',
    type: 'circle',
    source: 'addresses',
    minzoom: 15,
    paint: {
      'circle-radius': 3,
      'circle-color': '#ffffff',
      'circle-stroke-color': '#141820',
      'circle-stroke-width': 1.5,
      'circle-opacity': 0.9,
    },
  });
  map.addLayer({
    id: 'address-labels',
    type: 'symbol',
    source: 'addresses',
    minzoom: 15,
    layout: {
      'text-field': ['get', 'housenumber'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 10,
      'text-offset': [0, -0.9],
      'text-anchor': 'bottom',
      'text-allow-overlap': false,
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.5,
    },
  });

  map.addLayer({
    id: 'stops',
    type: 'circle',
    source: 'stops',
    paint: {
      'circle-radius': ['case', ['==', ['get', 'kind'], 'stop_position'], 6, 5],
      'circle-color': ['case', ['==', ['get', 'kind'], 'stop_position'], '#ff4d5e', '#ffb02e'],
      'circle-stroke-color': '#ffffff',
      'circle-stroke-width': 2,
    },
  });
  map.addLayer({
    id: 'stop-labels',
    type: 'symbol',
    source: 'stops',
    minzoom: 16,
    layout: {
      'text-field': ['coalesce', ['get', 'name'], ['get', 'ref'], ''],
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      'text-offset': [0, 1.2],
      'text-anchor': 'top',
      'text-allow-overlap': false,
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.5,
    },
  });

  map.addLayer({
    id: 'routes-casing',
    type: 'line',
    source: 'routes',
    paint: {
      'line-color': '#0b0e13',
      'line-width': 5,
      'line-opacity': 0.8,
      'line-offset': ['*', ['get', 'slot'], 2.5],
    },
  });
  map.addLayer({
    id: 'routes',
    type: 'line',
    source: 'routes',
    paint: {
      'line-color': ['get', 'color'],
      'line-width': 3,
      'line-opacity': 0.95,
      'line-offset': ['*', ['get', 'slot'], 2.5],
    },
  });
}

export function updateData(map: MapLibreMap, data: OsmData, routeRelations: OsmRelation[]): void {
  const roads: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const rail: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const addresses: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const stops: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const platforms: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const routes: FeatureCollection = { type: 'FeatureCollection', features: [] };

  for (const way of data.ways.values()) {
    const highway = way.tags.highway;
    const railway = way.tags.railway;
    if (highway && ROAD_CLASSES.includes(highway)) {
      const feature = wayFeature(way, data);
      if (feature) {
        const width = highway === 'motorway' || highway === 'trunk' ? 6
          : highway === 'motorway_link' || highway === 'trunk_link' ? 5
          : highway === 'primary' ? 5
          : highway === 'primary_link' ? 4.5
          : highway === 'secondary' ? 4.5
          : highway === 'secondary_link' ? 4
          : highway === 'tertiary' ? 4
          : highway === 'tertiary_link' ? 3.5
          : highway === 'residential' ? 3.2
          : 2.5;
        feature.properties = { ...feature.properties, class: highway, width };
        roads.features.push(feature);
      }
    }
    if (railway && ['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge'].includes(railway)) {
      const feature = wayFeature(way, data);
      if (feature) {
        feature.properties = { ...feature.properties, class: railway };
        rail.features.push(feature);
      }
    }

    const housenumber = way.tags['addr:housenumber'];
    if (housenumber) {
      const feature = wayFeature(way, data);
      if (feature) {
        const coords = feature.geometry.coordinates;
        let lon = 0; let lat = 0;
        for (const c of coords) { lon += c[0]; lat += c[1]; }
        addresses.features.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [lon / coords.length, lat / coords.length] },
          properties: { housenumber, street: way.tags['addr:street'] ?? '' },
        });
      }
    }

    if (way.tags['public_transport'] === 'platform' || way.tags.railway === 'platform') {
      const feature = platformFeature(way, data);
      if (feature) platforms.features.push(feature);
    }
  }

  for (const node of data.nodes.values()) {
    const housenumber = node.tags['addr:housenumber'];
    if (housenumber) {
      addresses.features.push(pointFeature(node, {
        housenumber,
        street: node.tags['addr:street'] ?? '',
      }));
    }

    const isStop = node.tags['public_transport'] === 'stop_position';
    const isOldBus = node.tags.highway === 'bus_stop';
    const isTram = node.tags.railway === 'tram_stop';
    if (isStop || isOldBus || isTram) {
      const kind = isStop ? 'stop_position' : isOldBus ? 'bus_stop' : 'tram_stop';
      stops.features.push(pointFeature(node, {
        kind,
        name: node.tags.name ?? '',
        ref: node.tags.ref ?? '',
        id: node.id,
      }));
    }

    if (node.tags['public_transport'] === 'platform' || node.tags.railway === 'platform') {
      platforms.features.push(pointFeature(node, {
        kind: 'platform',
        name: node.tags.name ?? '',
        id: node.id,
      }));
    }
  }

  routeRelations.forEach((relation, index) => {
    const feature = routeFeature(relation, data, index);
    if (feature) routes.features.push(feature);
  });

  setData(map, 'roads', roads);
  setData(map, 'rail', rail);
  setData(map, 'addresses', addresses);
  setData(map, 'stops', stops);
  setData(map, 'platforms', platforms);
  setData(map, 'routes', routes);
}

export function setGroupVisibility(map: MapLibreMap, group: string, visible: boolean): void {
  const ids: Record<string, string[]> = {
    roads: ['road-casing', 'roads', 'rail'],
    addresses: ['addresses', 'address-labels'],
    stops: ['platform-fill', 'platform-line', 'stops', 'stop-labels'],
    routes: ['routes-casing', 'routes'],
  };
  for (const id of ids[group] ?? []) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
  }
}
