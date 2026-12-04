import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { AttributionControl, Map as MapLibreMap, NavigationControl, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { BBox, OsmData, OsmRelation } from './osm/types';
import { emptyData, mergeData } from './osm/types';
import { fetchBBox, fetchRelationFull } from './osm/api';
import { baseStyle, initLayers, setGroupVisibility, updateData } from './render/layers';
import { routeBounds } from './osm/geo';

setWorkerUrl(workerUrl);

const KAZAN: BBox = { west: 49.170, south: 55.735, east: 49.185, north: 55.745 };

const map = new MapLibreMap({
  container: 'map',
  style: baseStyle(),
  center: [49.178, 55.740],
  zoom: 15.3,
  pitch: 55,
  bearing: -24,
  attributionControl: false,
});

map.addControl(new NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new AttributionControl({ compact: true }), 'bottom-right');
map.on('error', (event) => {
  console.error('MapLibre error', event && event.error ? event.error : event);
});

const statusEl = document.getElementById('status') as HTMLDivElement;
const inputs = {
  west: document.getElementById('west') as HTMLInputElement,
  south: document.getElementById('south') as HTMLInputElement,
  east: document.getElementById('east') as HTMLInputElement,
  north: document.getElementById('north') as HTMLInputElement,
  route: document.getElementById('route-id') as HTMLInputElement,
};

let data: OsmData = emptyData();
let routeIds: number[] = [];

function setStatus(text: string, kind: 'info' | 'loading' | 'error' = 'info'): void {
  statusEl.textContent = text;
  statusEl.className = kind === 'info' ? '' : kind;
}

function bboxFromInputs(): BBox {
  return {
    west: Number(inputs.west.value),
    south: Number(inputs.south.value),
    east: Number(inputs.east.value),
    north: Number(inputs.north.value),
  };
}

function writeBBox(bbox: BBox): void {
  inputs.west.value = bbox.west.toFixed(5);
  inputs.south.value = bbox.south.toFixed(5);
  inputs.east.value = bbox.east.toFixed(5);
  inputs.north.value = bbox.north.toFixed(5);
}

function routeRelations(): OsmRelation[] {
  return routeIds.map((id) => data.relations.get(id)).filter((r): r is OsmRelation => !!r);
}

function render(): void {
  updateData(map, data, routeRelations());
  const roads = [...data.ways.values()].filter((w) => !!w.tags.highway).length;
  const addresses = [...data.nodes.values()].filter((n) => !!n.tags['addr:housenumber']).length
    + [...data.ways.values()].filter((w) => !!w.tags['addr:housenumber']).length;
  const stops = [...data.nodes.values()].filter((n) =>
    n.tags['public_transport'] === 'stop_position' || n.tags.highway === 'bus_stop' || n.tags.railway === 'tram_stop').length;
  const routes = routeRelations().length;
  setStatus('Дорог: ' + roads + ' · адресов: ' + addresses + ' · остановок: ' + stops + ' · маршрутов: ' + routes);
}

async function loadArea(bbox: BBox): Promise<void> {
  setStatus('Загрузка области из OSM…', 'loading');
  try {
    const loaded = await fetchBBox(bbox);
    data = loaded;
    routeIds = [...data.relations.values()]
      .filter((r) => r.tags.type === 'route' && !!r.tags.route)
      .map((r) => r.id);
    render();
  } catch (error) {
    console.error(error);
    setStatus('Ошибка загрузки: ' + (error instanceof Error ? error.message : String(error)), 'error');
  }
}

async function loadRoute(id: number): Promise<void> {
  setStatus('Загрузка relation ' + id + '…', 'loading');
  try {
    const loaded = await fetchRelationFull(id);
    mergeData(data, loaded);
    if (!routeIds.includes(id)) routeIds.push(id);
    render();
    const relation = data.relations.get(id);
    if (relation) {
      const bounds = routeBounds([relation], data);
      if (bounds) map.fitBounds([[bounds.west, bounds.south], [bounds.east, bounds.north]], { padding: 80, pitch: 55, bearing: -24, duration: 600 });
    }
  } catch (error) {
    console.error(error);
    setStatus('Ошибка загрузки relation: ' + (error instanceof Error ? error.message : String(error)), 'error');
  }
}

function bindUi(): void {
  const loadButton = document.getElementById('load') as HTMLButtonElement;
  const kazanButton = document.getElementById('kazan') as HTMLButtonElement;
  const routeButton = document.getElementById('load-route') as HTMLButtonElement;

  loadButton.addEventListener('click', () => {
    const bbox = bboxFromInputs();
    if (![bbox.west, bbox.south, bbox.east, bbox.north].every(Number.isFinite)) {
      setStatus('bbox: нужны четыре числа', 'error');
      return;
    }
    void loadArea(bbox);
  });

  kazanButton.addEventListener('click', () => {
    writeBBox(KAZAN);
    void loadArea(KAZAN);
  });

  routeButton.addEventListener('click', () => {
    const id = Number(inputs.route.value);
    if (!Number.isInteger(id) || id <= 0) {
      setStatus('relation id: нужно целое число', 'error');
      return;
    }
    void loadRoute(id);
  });

  const groups: Array<[string, string]> = [
    ['layer-roads', 'roads'],
    ['layer-addresses', 'addresses'],
    ['layer-stops', 'stops'],
    ['layer-routes', 'routes'],
  ];
  for (const [inputId, group] of groups) {
    const input = document.getElementById(inputId) as HTMLInputElement;
    input.addEventListener('change', () => setGroupVisibility(map, group, input.checked));
  }
}

map.on('load', () => {
  initLayers(map);
  bindUi();
  writeBBox(KAZAN);
  void loadArea(KAZAN);
});
