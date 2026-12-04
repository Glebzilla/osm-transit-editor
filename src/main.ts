import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { AttributionControl, Map as MapLibreMap, NavigationControl, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { BBox, OsmData, OsmRelation } from './osm/types';
import { emptyData, mergeData } from './osm/types';
import { fetchBBox, fetchRelationFull } from './osm/api';
import { baseStyle, initLayers, setGroupVisibility, updateData } from './render/layers';
import { Routes3DLayer } from './render/routes3d';
import { routeBounds } from './osm/geo';

setWorkerUrl(workerUrl);

const KAZAN: BBox = { west: 49.100, south: 55.770, east: 49.110, north: 55.778 };
const MAX_AUTO_AREA = 0.001;

const map = new MapLibreMap({
  container: 'map',
  style: baseStyle(),
  center: [49.105, 55.774],
  zoom: 15.2,
  pitch: 55,
  bearing: -24,
  attributionControl: false,
});

map.addControl(new NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new AttributionControl({ compact: true }), 'bottom-right');
map.on('error', (event) => {
  console.error('MapLibre error', event && event.error ? event.error : event);
});

const routes3d = new Routes3DLayer();
const statusEl = document.getElementById('status') as HTMLDivElement;
const followEl = document.getElementById('follow') as HTMLInputElement;
const inputs = {
  west: document.getElementById('west') as HTMLInputElement,
  south: document.getElementById('south') as HTMLInputElement,
  east: document.getElementById('east') as HTMLInputElement,
  north: document.getElementById('north') as HTMLInputElement,
  route: document.getElementById('route-id') as HTMLInputElement,
};

let data: OsmData = emptyData();
let routeIds: number[] = [];
let loading = false;
let loadSeq = 0;
let autoTimer: number | undefined;
let suppressFollowUntil = 0;
let lastLoadedBBox: BBox | null = null;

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

function writeBBoxFromMap(): void {
  const bounds = map.getBounds();
  writeBBox({
    west: bounds.getWest(),
    south: bounds.getSouth(),
    east: bounds.getEast(),
    north: bounds.getNorth(),
  });
}

function routeRelations(): OsmRelation[] {
  return routeIds.map((id) => data.relations.get(id)).filter((r): r is OsmRelation => !!r);
}

function render(): void {
  const relations = routeRelations();
  updateData(map, data);
  routes3d.setData(data, relations);
  const roads = [...data.ways.values()].filter((w) => !!w.tags.highway).length;
  const rails = [...data.ways.values()].filter((w) =>
    ['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge'].includes(w.tags.railway ?? '')).length;
  const addresses = [...data.nodes.values()].filter((n) => !!n.tags['addr:housenumber']).length
    + [...data.ways.values()].filter((w) => !!w.tags['addr:housenumber']).length;
  const stops = [...data.nodes.values()].filter((n) =>
    n.tags['public_transport'] === 'stop_position' || n.tags.highway === 'bus_stop' || n.tags.railway === 'tram_stop').length;
  setStatus('Дорог: ' + roads + ' · рельсов: ' + rails + ' · адресов: ' + addresses
    + ' · остановок: ' + stops + ' · маршрутов: ' + relations.length);
}

async function loadArea(bbox: BBox, auto = false): Promise<void> {
  const seq = ++loadSeq;
  loading = true;
  setStatus(auto ? 'Авто-загрузка области…' : 'Загрузка области из OSM…', 'loading');
  try {
    const loaded = await fetchBBox(bbox);
    if (seq !== loadSeq) return;
    data = loaded;
    lastLoadedBBox = bbox;
    routeIds = [...data.relations.values()]
      .filter((r) => r.tags.type === 'route' && !!r.tags.route)
      .map((r) => r.id);
    render();
  } catch (error) {
    if (seq !== loadSeq) return;
    console.error(error);
    const message = error instanceof Error ? error.message : String(error);
    setStatus(message.includes('too many nodes')
      ? 'Область слишком большая для OSM API — приблизьте карту'
      : 'Ошибка загрузки: ' + message, 'error');
  } finally {
    if (seq === loadSeq) loading = false;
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
      if (bounds) {
        suppressFollowUntil = Date.now() + 1800;
        map.fitBounds([[bounds.west, bounds.south], [bounds.east, bounds.north]], {
          padding: 80, pitch: 55, bearing: -24, duration: 600,
        });
      }
    }
  } catch (error) {
    console.error(error);
    setStatus('Ошибка загрузки relation: ' + (error instanceof Error ? error.message : String(error)), 'error');
  }
}

function sameBBox(a: BBox, b: BBox): boolean {
  const eps = 0.00002;
  return Math.abs(a.west - b.west) < eps && Math.abs(a.south - b.south) < eps
    && Math.abs(a.east - b.east) < eps && Math.abs(a.north - b.north) < eps;
}

function scheduleAutoLoad(): void {
  if (!followEl.checked || loading) return;
  if (autoTimer !== undefined) window.clearTimeout(autoTimer);
  autoTimer = window.setTimeout(() => {
    autoTimer = undefined;
    if (!followEl.checked) return;
    const bbox = bboxFromInputs();
    if (lastLoadedBBox && sameBBox(bbox, lastLoadedBBox)) return;
    const area = (bbox.east - bbox.west) * (bbox.north - bbox.south);
    if (map.getZoom() < 13.3 || area > MAX_AUTO_AREA) {
      setStatus('Приблизьте карту: область слишком большая для OSM API');
      return;
    }
    void loadArea(bbox, true);
  }, 700);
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
    suppressFollowUntil = Date.now() + 1200;
    map.fitBounds([[bbox.west, bbox.south], [bbox.east, bbox.north]], { padding: 40 });
    void loadArea(bbox);
  });

  kazanButton.addEventListener('click', () => {
    writeBBox(KAZAN);
    suppressFollowUntil = Date.now() + 1200;
    map.fitBounds([[KAZAN.west, KAZAN.south], [KAZAN.east, KAZAN.north]], { padding: 40 });
    void loadArea(KAZAN);
  });

  followEl.addEventListener('change', () => {
    if (followEl.checked) {
      writeBBoxFromMap();
      scheduleAutoLoad();
    }
  });

  routeButton.addEventListener('click', () => {
    const id = Number(inputs.route.value);
    if (!Number.isInteger(id) || id <= 0) {
      setStatus('relation id: нужно целое число', 'error');
      return;
    }
    void loadRoute(id);
  });

  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.layer-chip'))) {
    chip.addEventListener('click', () => {
      const on = !chip.classList.contains('active');
      chip.classList.toggle('active', on);
      chip.setAttribute('aria-pressed', String(on));
      const group = chip.dataset.layer;
      if (!group) return;
      if (group === 'routes') routes3d.setVisible(on);
      else setGroupVisibility(map, group, on);
    });
  }
}

map.on('moveend', () => {
  if (!followEl.checked) return;
  writeBBoxFromMap();
  if (Date.now() < suppressFollowUntil) return;
  scheduleAutoLoad();
});

map.on('load', () => {
  initLayers(map);
  map.addLayer(routes3d);
  bindUi();
  writeBBox(KAZAN);
  void loadArea(KAZAN);
});
