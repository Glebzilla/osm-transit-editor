import type { Feature, FeatureCollection, LineString } from 'geojson';
import type { GeoJSONSource, Map as MapLibreMap, StyleSpecification } from 'maplibre-gl';
import type { OsmData, OsmWay, LonLat } from '../osm/types';
import { distanceMeters, wayCoords } from '../osm/types';
import type { TurnOption } from '../route/graph';
import { isClosed, offsetLineLonLat, platformFeature, pointFeature, routeLines, sampleLine, wayFeature, type RouteGroup } from '../osm/geo';
import { isUndergroundRoadTags, pixelsPerMeterAtZoom18, roadProfileForWay } from '../roadStyle';
import { computeRoadEndAdjustments, roadRenderCoords } from '../roadEndSmoothing';
import { buildRoadMarkings, buildTurnLaneArrows } from '../laneMarkings';
import { getMapLang, localizedName, mapText } from '../maplang';
import { elevateRouteLine, BRIDGE_RAMP_METERS } from './routeElevation';
import { CURRENT_SEASON, type Season } from '../season';
import { samplePatternInRing } from './flatSymbols';
import { TOPO_RELIEF_STYLES, reliefTeethSegments, topoReliefKindFromTags } from './topoRelief';
import type { ElevatedBridgeLine, ElevatedKind } from './bridges3d';
import { DEFAULT_SATELLITE_PROVIDER, isSatelliteProviderId, satelliteProvider, type SatelliteProviderId } from '../satellite';

const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };

const ALT_NAME_PRIORITY = ['name:tt', 'name:tt-lat', 'name:cv', 'name:ba', 'name:kk', 'name:uk', 'name:en'];

/** Название на другом языке для второй строки подписи (name:tt и т. п.). */
function altNameOf(tags: Record<string, string> | undefined | null): string {
  if (!tags) return '';
  const main = (tags.name ?? '').trim();
  const differs = (value: string | undefined): boolean => !!value && value.trim() !== '' && value.trim() !== main;
  for (const key of ALT_NAME_PRIORITY) if (differs(tags[key])) return tags[key];
  for (const [key, value] of Object.entries(tags)) {
    if (differs(value) && /^name:(?!etymology)(?!ru($|:))/.test(key)) return value;
  }
  return '';
}

/**
 * Подпись на карте с учётом выбранного языка карты: name:<язык> из OSM, иначе транслит названия.
 * originalName — запасной вариант, если тегов с названием нет вовсе.
 */
function labelName(tags: Record<string, string> | undefined | null, originalName = ''): string {
  return localizedName(tags) || mapText(originalName);
}

/** Вторая строка подписи: если название переведено/транслитерировано — показываем оригинал, иначе — другое название из OSM. */
function labelAlt(tags: Record<string, string> | undefined | null): string {
  const main = localizedName(tags);
  const orig = (tags?.name ?? '').trim();
  if (getMapLang() !== 'ru' && orig && orig !== main) return orig;
  return altNameOf(tags);
}

/** Название маршрута для подписи на карте: на языке карты (name:<язык> / транслит), иначе обычная подпись. */
function routeLabelForMap(group: RouteGroup): string {
  if (getMapLang() === 'ru') return group.label;
  return localizedName(group.relation.tags) || group.label;
}

/** Двухстрочная подпись: основное название + название на другом языке (если есть). */
function twoLineTextField(nameExpr: unknown, altExpr: unknown = ['get', 'alt']): unknown {
  return [
    'format',
    nameExpr, {},
    ['case', ['!=', ['coalesce', altExpr, ''], ''], '\n', ''], {},
    ['coalesce', altExpr, ''], { 'font-scale': 0.84 },
  ];
}


export const ROAD_CLASSES = [
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'unclassified', 'residential', 'living_street', 'service', 'busway', 'bus_guideway',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
];

/** Сервисные дороги (дворы, парковки, проезды) показываем только при приближении. */
export const SERVICE_ROAD_MIN_ZOOM = 16;

/** Пешеходные, велосипедные и прочие немоторизованные пути (отдельный выключаемый слой). */
export const PEDESTRIAN_CLASSES: Record<string, { width: number; dashed: boolean }> = {
  footway: { width: 1.25, dashed: false },
  pedestrian: { width: 2.2, dashed: false },
  cycleway: { width: 1.35, dashed: false },
  bridleway: { width: 1.15, dashed: false },
  corridor: { width: 1.1, dashed: false },
  path: { width: 1.05, dashed: true },
  steps: { width: 1.25, dashed: true },
  track: { width: 1.35, dashed: false },
};

/**
 * Спутниковые снимки (Esri, Esri Clarity, Bing, Mapbox): на больших зумах
 * провайдер может не иметь плитки или отдавать серую заглушку — тогда берём
 * родительскую плитку с меньшего зума и вырезаем из неё нужный кусок.
 */
interface EsriTile {
  buf: ArrayBuffer;
  placeholder: boolean;
  bitmap?: ImageBitmap;
}
const esriTileCache = new Map<string, Promise<EsriTile | null>>();

function makeCanvas(w: number, h: number): { ctx: CanvasRenderingContext2D; blob: (type: string) => Promise<ArrayBuffer> } {
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d') as OffscreenCanvasRenderingContext2D;
    return {
      ctx: ctx as unknown as CanvasRenderingContext2D,
      blob: async (type: string) => (await c.convertToBlob({ type, quality: 0.92 })).arrayBuffer(),
    };
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  return {
    ctx,
    blob: (type: string) => new Promise((resolve) => c.toBlob((b) => resolve(b ? b.arrayBuffer() : new ArrayBuffer(0)), type, 0.92)),
  };
}

async function looksLikePlaceholder(bitmap: ImageBitmap): Promise<boolean> {
  try {
    const { ctx } = makeCanvas(24, 24);
    ctx.drawImage(bitmap, 0, 0, 24, 24);
    const d = ctx.getImageData(0, 0, 24, 24).data;
    let grey = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i];
      const g = d[i + 1];
      const b = d[i + 2];
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      if (mx - mn <= 16 && r >= 180 && r <= 235) grey++;
    }
    return grey / (24 * 24) >= 0.62;
  } catch {
    return false;
  }
}

/** Слушатель плохой скорости спутниковых тайлов (для авто-переключения на вектор). */
let esriHealthListener: ((slow: boolean) => void) | null = null;
export function setEsriTileHealthListener(listener: ((slow: boolean) => void) | null): void {
  esriHealthListener = listener;
}
// Терпимость к плохой связи: переключаемся на вектор только если подряд набралось
// много действительно медленных/упавших тайлов; отменённые при панорамировании
// запросы (AbortError) ошибками не считаются.
const ESRI_SLOW_MS = 9000;
const ESRI_BAD_NEEDED = 5;
const ESRI_BAD_WINDOW_MS = 20000;
let esriBadStreak = 0;
let esriLastBadAt = 0;
let esriCooldownUntil = 0;
function reportEsriSpeed(ok: boolean, ms: number): void {
  const now = Date.now();
  if (!ok || ms > ESRI_SLOW_MS) {
    if (now - esriLastBadAt > ESRI_BAD_WINDOW_MS) esriBadStreak = 0;
    esriBadStreak += 1;
    esriLastBadAt = now;
    if (esriBadStreak >= ESRI_BAD_NEEDED && now >= esriCooldownUntil) {
      esriBadStreak = 0;
      esriCooldownUntil = now + 30000;
      esriHealthListener?.(true);
    }
  } else {
    esriBadStreak = Math.max(0, esriBadStreak - 1);
  }
}

const ESRI_FETCH_ATTEMPTS = 3;
const ESRI_FETCH_TIMEOUT_MS = 15000;
const ESRI_RETRY_DELAY_MS = [350, 1000];

/** Слушатель окончательных сбоев загрузки спутникового тайла (после всех попыток и фолбэков). */
let esriTileIssueListener: ((z: number, x: number, y: number) => void) | null = null;
export function setEsriTileIssueListener(listener: ((z: number, x: number, y: number) => void) | null): void {
  esriTileIssueListener = listener;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function fetchEsriTileOnce(url: string): Promise<{ buf: ArrayBuffer; type: string } | null> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), ESRI_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    if ((res.headers.get('x-ve-tile-info') ?? '').toLowerCase().includes('no-tile')) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength === 0) return null;
    return { buf, type: res.headers.get('content-type') || 'image/jpeg' };
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function satelliteTile(providerId: SatelliteProviderId, z: number, x: number, y: number): Promise<EsriTile | null> {
  const provider = satelliteProvider(providerId);
  const key = provider.id + ':' + z + '/' + x + '/' + y;
  let pending = esriTileCache.get(key);
  if (!pending) {
    pending = (async (): Promise<EsriTile | null> => {
      const started = performance.now();
      let fetched: { buf: ArrayBuffer; type: string } | null = null;
      const url = provider.tileUrl(z, x, y);
      // Несколько попыток с короткой паузой: одиночный обрыв/429 не должен оставлять дыру.
      for (let attempt = 0; attempt < ESRI_FETCH_ATTEMPTS; attempt++) {
        if (attempt > 0) await delay(ESRI_RETRY_DELAY_MS[attempt - 1] ?? 1200);
        fetched = await fetchEsriTileOnce(url);
        if (fetched) break;
      }
      if (!fetched) {
        reportEsriSpeed(false, 0);
        return null;
      }
      const { buf, type } = fetched;
      // У Esri маленькие ответы могут быть серой заглушкой — проверяем по цвету.
      if (provider.checkPlaceholder && buf.byteLength <= 6000) {
        let bitmap: ImageBitmap;
        try {
          bitmap = await createImageBitmap(new Blob([buf], { type }));
        } catch {
          reportEsriSpeed(false, 0);
          return null;
        }
        const placeholder = await looksLikePlaceholder(bitmap);
        if (!placeholder) {
          reportEsriSpeed(true, performance.now() - started);
          return { buf, placeholder: false, bitmap };
        }
        // Заглушка — не медленная связь: не штрафуем спутник за отсутствие снимка на этом зуме.
        reportEsriSpeed(true, 0);
        bitmap.close();
        return { buf, placeholder: true };
      }
      reportEsriSpeed(true, performance.now() - started);
      return { buf, placeholder: false };
    })();
    esriTileCache.set(key, pending);
    // Неудачные загрузки не кэшируем: иначе один обрыв навсегда оставляет синий квадрат.
    pending.then(
      (tile) => { if (!tile && esriTileCache.get(key) === pending) esriTileCache.delete(key); },
      () => { if (esriTileCache.get(key) === pending) esriTileCache.delete(key); },
    );
    if (esriTileCache.size > 600) {
      const first = esriTileCache.keys().next().value;
      if (first !== undefined) esriTileCache.delete(first);
    }
  }
  return pending;
}

async function loadSatelliteTile(providerId: SatelliteProviderId, z: number, y: number, x: number): Promise<ArrayBuffer> {
  const provider = satelliteProvider(providerId);
  // Если провайдер не отдаёт плитки такого крупного зума — сразу берём родительскую
  // плитку его максимального зума и вырезаем нужный кусок.
  if (z > provider.maxZoom) {
    const dz = z - provider.maxZoom;
    const scale = 1 << dz;
    const parentX = Math.floor(x / scale);
    const parentY = Math.floor(y / scale);
    const parentBuf = await loadSatelliteTile(provider.id, provider.maxZoom, parentY, parentX);
    if (parentBuf.byteLength > 0) {
      try {
        const bitmap = await createImageBitmap(new Blob([parentBuf], { type: 'image/jpeg' }));
        const crop = 256 / scale;
        const sx = (x - parentX * scale) * crop;
        const sy = (y - parentY * scale) * crop;
        const { ctx, blob } = makeCanvas(256, 256);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(bitmap, sx, sy, crop, crop, 0, 0, 256, 256);
        bitmap.close();
        return await blob('image/jpeg');
      } catch {
        // пробуем обычный путь ниже
      }
    }
  }
  // Запросы не привязываем к abort-сигналу конкретного тайла MapLibre: иначе
  // сдвиг/зум во время загрузки отменяет fetch и тайл остаётся пустым навсегда.
  const own = await satelliteTile(provider.id, z, x, y);
  if (own && !own.placeholder) return own.buf;
  // заглушка или ошибка — ищем ближайшего предка со снимком (до 6 уровней вверх)
  for (let dz = 1; dz <= 6 && z - dz >= 0; dz++) {
    const pz = z - dz;
    if (pz > provider.maxZoom) continue;
    const px = Math.floor(x / (1 << dz));
    const py = Math.floor(y / (1 << dz));
    const parent = await satelliteTile(provider.id, pz, px, py);
    if (!parent || parent.placeholder) {
      parent?.bitmap?.close();
      continue;
    }
    try {
      const bitmap = parent.bitmap ?? await createImageBitmap(new Blob([parent.buf], { type: 'image/jpeg' }));
      const crop = 256 / (1 << dz);
      const sx = (x - px * (1 << dz)) * crop;
      const sy = (y - py * (1 << dz)) * crop;
      const { ctx, blob } = makeCanvas(256, 256);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(bitmap, sx, sy, crop, crop, 0, 0, 256, 256);
      const out = await blob('image/jpeg');
      if (!parent.bitmap) bitmap.close();
      return out;
    } catch {
      // пробуем уровень выше
    }
  }
  if (own) return own.buf;
  // Все попытки и родители не удались — сообщаем наверх, чтобы перезагрузить плитку позже.
  esriTileIssueListener?.(z, x, y);
  return new ArrayBuffer(0);
}

/** Перезагрузить растровые тайлы активной подложки (спутник/OSM), например после сбоев. */
export function reloadBasemapTiles(
  map: MapLibreMap,
  mode: 'satellite' | 'osm',
  satelliteId: SatelliteProviderId = DEFAULT_SATELLITE_PROVIDER,
): void {
  if ((map as unknown as { is2D?: boolean }).is2D) return;
  const source = map.getSource(mode) as unknown as { setTiles?: (tiles: string[]) => void } | undefined;
  if (!source || typeof source.setTiles !== 'function') return;
  const token = Date.now();
  if (mode === 'satellite') {
    source.setTiles(['esri-fallback://tile/' + satelliteProvider(satelliteId).id + '/{z}/{y}/{x}?reload=' + token]);
  } else {
    source.setTiles(['https://tile.openstreetmap.org/{z}/{x}/{y}.png?reload=' + token]);
  }
  map.triggerRepaint();
}

/** Переключить источник спутниковых снимков (в 3D — протокол/тайлы, в 2D — URL загрузчика). */
export function setSatelliteProvider(map: MapLibreMap, providerId: SatelliteProviderId): void {
  if ((map as unknown as { is2D?: boolean }).is2D) {
    (map as unknown as { setSatelliteProvider?: (id: SatelliteProviderId) => void }).setSatelliteProvider?.(providerId);
    return;
  }
  reloadBasemapTiles(map, 'satellite', providerId);
}

let esriProtocolReady = false;

/** Регистрирует схему esri-fallback:// для растровых плиток (вызвать до создания карты). */
export async function initEsriImageryProtocol(): Promise<void> {
  if (esriProtocolReady) return;
  esriProtocolReady = true;
  // maplibre-gl загружается лениво только в 3D-режиме (в 2D этот модуль не тянет WebGL-движок).
  const { addProtocol } = await import('maplibre-gl');
  addProtocol('esri-fallback', async (params, abortController) => {
    const m = /esri-fallback:\/\/tile\/([a-z0-9-]+)\/(\d+)\/(\d+)\/(\d+)/.exec(params.url);
    if (!m) throw new Error('esri-fallback: bad tile url ' + params.url);
    const providerId: SatelliteProviderId = isSatelliteProviderId(m[1]) ? m[1] : DEFAULT_SATELLITE_PROVIDER;
    const z = Number(m[2]);
    const y = Number(m[3]);
    const x = Number(m[4]);
    void abortController;
    const data = await loadSatelliteTile(providerId, z, y, x);
    return { data };
  });
}

export function baseStyle(): StyleSpecification {
  return {
    version: 8,
    glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
    sources: {
      satellite: {
        type: 'raster',
        tiles: ['esri-fallback://tile/esri/{z}/{y}/{x}'],
        tileSize: 256,
        maxzoom: 19,
        attribution: satelliteProvider(DEFAULT_SATELLITE_PROVIDER).attribution,
      },
      'osm-raster': {
        type: 'raster',
        tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
        tileSize: 256,
        maxzoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors',
      },
    },
    layers: [
      { id: 'satellite', type: 'raster', source: 'satellite', paint: { 'raster-opacity': 0.92 } },
      { id: 'osm-raster', type: 'raster', source: 'osm-raster', layout: { visibility: 'none' } },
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

function cleanStreetName(value: string): string {
  let s = value.trim();
  const prefix = /^(улица|ул\.?|переулок|пер\.?|шоссе|ш\.?|проспект|пр-т|пр\.?|бульвар|б-р\.?|набережная|наб\.?|площадь|пл\.?|проезд|тупик|туп\.?|микрорайон|мкр\.?)\s+/iu;
  const suffix = /\s+(улица|переулок|шоссе|проспект|бульвар|набережная|площадь|проезд|тупик|микрорайон)$/iu;
  s = s.replace(prefix, '').replace(suffix, '').trim();
  return s;
}

/** Уровень OSM layer (с учётом bridge/tunnel, если тег не задан), ограниченный -2…2. */
function osmLayerLevel(tags: Record<string, string>): number {
  const underground = isUndergroundRoadTags(tags);
  const raw = (tags.layer ?? '').trim().replace(',', '.');
  if (raw !== '' && Number.isFinite(Number(raw))) {
    const level = Math.max(-2, Math.min(2, Math.round(Number(raw))));
    return underground && level >= 0 ? -1 : level;
  }
  if (underground) return -1;
  const bridge = (tags.bridge ?? '').trim().toLowerCase();
  if (bridge && bridge !== 'no') return 1;
  return 0;
}

/** Уровни отрисовки линейных объектов: ниже 0 — тоннели/подземные, выше — мосты. */
const LINEAR_LEVELS = [-2, -1, 0, 1, 2] as const;

/** Белая стрелка с тёмным контуром (указывает вверх) для слоя oneway-стрелок. */
function addOnewayArrowImage(map: MapLibreMap): void {
  if (map.hasImage('road-oneway-arrow')) return;
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, size, size);
  ctx.beginPath();
  ctx.moveTo(16, 3);
  ctx.lineTo(28, 17);
  ctx.lineTo(21.5, 17);
  ctx.lineTo(21.5, 28);
  ctx.lineTo(10.5, 28);
  ctx.lineTo(10.5, 17);
  ctx.lineTo(4, 17);
  ctx.closePath();
  ctx.fillStyle = 'rgba(255, 255, 255, 0.96)';
  ctx.strokeStyle = 'rgba(17, 21, 28, 0.9)';
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.fill();
  ctx.stroke();
  map.addImage('road-oneway-arrow', ctx.getImageData(0, 0, size, size));
}

/** Большая стрелка направления движения по существующему маршруту (при изменении). */
function addRouteDirectionArrowImage(map: MapLibreMap): void {
  if (map.hasImage('route-direction-arrow')) return;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, size, size);
  ctx.beginPath();
  ctx.moveTo(32, 3);
  ctx.lineTo(60, 30);
  ctx.lineTo(43.5, 30);
  ctx.lineTo(43.5, 60);
  ctx.lineTo(20.5, 60);
  ctx.lineTo(20.5, 30);
  ctx.lineTo(4, 30);
  ctx.closePath();
  ctx.fillStyle = 'rgba(255, 244, 170, 0.97)';
  ctx.strokeStyle = 'rgba(17, 21, 28, 0.95)';
  ctx.lineWidth = 5;
  ctx.lineJoin = 'round';
  ctx.fill();
  ctx.stroke();
  map.addImage('route-direction-arrow', ctx.getImageData(0, 0, size, size));
}

/** Направление односторонней дороги: 1 — по порядку точек way, -1 — против, 0 — не односторонняя. */
function onewayDirection(tags: Record<string, string>): number {
  const value = (tags.oneway ?? '').trim().toLowerCase();
  if (value === 'yes' || value === '1' || value === 'true') return 1;
  if (value === '-1' || value === 'reverse') return -1;
  if (value === 'no' || value === '0' || value === 'false') return 0;
  // Развязки и кольца по умолчанию односторонние (если oneway=no не указан выше).
  if (tags.junction === 'roundabout' || tags.junction === 'circular') return 1;
  if (tags.highway === 'motorway' || tags.highway === 'motorway_link') return 1;
  return 0;
}

/** Точки-стрелки вдоль односторонней линии дороги с курсом (градусы по часовой от севера). */
function onewayArrowFeatures(coords: LonLat[], direction: number): Feature[] {
  const out: Feature[] = [];
  if (coords.length < 2) return out;
  const seg: { a: LonLat; b: LonLat; len: number; start: number; bearing: number }[] = [];
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const len = distanceMeters(a, b);
    if (len < 0.01) continue;
    const latMid = ((a[1] + b[1]) / 2) * Math.PI / 180;
    const dx = (b[0] - a[0]) * Math.cos(latMid);
    const dy = b[1] - a[1];
    let bearing = (Math.atan2(dx, dy) * 180) / Math.PI;
    if (direction < 0) bearing += 180;
    bearing = ((bearing % 360) + 360) % 360;
    seg.push({ a, b, len, start: total, bearing });
    total += len;
  }
  if (total < 12) return out;
  const SPACING = 60;
  const positions: number[] = [];
  if (total <= SPACING) {
    positions.push(total / 2);
  } else {
    for (let d = SPACING / 2; d < total; d += SPACING) positions.push(d);
  }
  for (const d of positions) {
    const s = seg.find((entry) => d >= entry.start && d <= entry.start + entry.len) ?? seg[seg.length - 1];
    if (!s) continue;
    const t = s.len > 0 ? (d - s.start) / s.len : 0;
    const lon = s.a[0] + (s.b[0] - s.a[0]) * t;
    const lat = s.a[1] + (s.b[1] - s.a[1]) * t;
    out.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: { bearing: Math.round(s.bearing * 10) / 10 },
    });
  }
  return out;
}

/** Выражение MapLibre для названия места из векторных тайлов OpenFreeMap на языке карты. */
function placeNameExpr(): any {
  const lang = getMapLang();
  if (lang === 'ru') return ['coalesce', ['get', 'name:ru'], ['get', 'name']];
  return ['coalesce', ['get', 'name:' + lang], ['get', 'name']];
}

const PLACE_LABEL_LAYER_IDS = [
  'place-country-labels', 'place-state-labels', 'place-city-capital-labels', 'place-city-labels', 'place-town-village-labels',
];

/** Обновляет подписи городов/стран из глобальных тайлов при смене языка карты (свои подписи перерисовывает updateData). */
export function refreshMapLanguage(map: MapLibreMap): void {
  const field = placeNameExpr();
  for (const id of PLACE_LABEL_LAYER_IDS) {
    if (!map.getLayer(id)) continue;
    try { map.setLayoutProperty(id, 'text-field', field as never); } catch { /* ignore */ }
  }
}


// ── Стиль «Топокарта» ────────────────────────────────────────────────────────
// В 3D дороги серенько-чёрные, независимо от класса.
const DARK_ROAD_COLOR = ['match', ['get', 'class'],
  'motorway', '#4b4f56', 'trunk', '#464a50', 'primary', '#41454b',
  'secondary', '#3c4046', 'tertiary', '#373b41',
  'residential', '#32363b', 'unclassified', '#32363b',
  'service', '#2b2e33', '#33373c'] as unknown as any;

/** Широкие дороги (реальная ширина полотна + разметка); при выключении — обычные линии ×2. */
let wideRoadsEnabled = true;
/** Контуры/заливка домов (отдельный чип в Pro-режиме). */
let buildingsLayerEnabled = true;
/** Включён режим объёмных 3D-домов: плоские контуры домов на время скрываются. */
let buildings3DHousesActive = false;
function buildingsFlatVisible(): boolean {
  return buildingsLayerEnabled && !buildings3DHousesActive;
}
/** Последний применённый стиль подложки (нужен при переключении широких дорог). */
let lastTopoPaint = false;
/** Видимость группы «Дороги и рельсы» (чтобы разметка не всплывала при скрытых дорогах). */
let roadsGroupVisible = true;
const WIDE_ROAD_ONLY_LAYERS = ['road-marking-solid', 'road-marking-dashed', 'road-marking-edge', 'road-lane-arrows'];

/** Ширина в пикселях: широкая — по реальной ширине дороги (w18 — px на zoom 18),
 *  обычная — исходная ширина линии по классу, увеличенная в 2 раза. */
function scaledRoadWidthExpr(extraPx = 0, minPx = 0.7, topo = false): any {
  if (!wideRoadsEnabled) {
    const factor = topo ? 3.1 : 3.4; // 1.55 / 1.7 (исходные линии) × 2
    const base: unknown[] = ['*', ['get', 'width'], factor];
    const withExtra: unknown = extraPx ? ['+', base, extraPx] : base;
    return minPx > 0 ? ['max', minPx, withExtra] : withExtra;
  }
  const at = (z: number): unknown => {
    const factor = Number(Math.pow(2, z - 18).toFixed(8));
    const base: unknown[] = ['*', ['get', 'w18'], factor];
    const withExtra: unknown = extraPx ? ['+', base, extraPx] : base;
    return minPx > 0 ? ['max', minPx, withExtra] : withExtra;
  };
  return ['interpolate', ['exponential', 2], ['zoom'], 10, at(10), 14, at(14), 17, at(17), 18, at(18), 20, at(20), 22, at(22)];
}
const ROAD_MARKING_WIDTH = ['interpolate', ['linear'], ['zoom'], 13, 0.5, 16, 0.8, 18, 1.25, 20, 1.8, 22, 2.5] as unknown as any;
const DARK_PEDESTRIAN_COLOR = ['match', ['get', 'class'],
  'footway', '#9fe8ff',
  'pedestrian', '#ffd166',
  'cycleway', '#78e08f',
  'bridleway', '#d9b38c',
  'steps', '#ffb86b',
  'path', '#c8f7c5',
  'track', '#d8c08f',
  'corridor', '#d7dfe9',
  '#b8c4d4'] as unknown as any;
const DARK_TUNNEL_ROAD_COLOR = '#6f7a8c';
const TOPO_TUNNEL_ROAD_COLOR = '#d8cfbd';
const TOPO_ROAD_COLOR = ['match', ['get', 'class'],
  'motorway', '#f2b265', 'trunk', '#f2b265', 'motorway_link', '#f4bd7c', 'trunk_link', '#f4bd7c',
  'primary', '#f4c17a', 'primary_link', '#f4c17a',
  'secondary', '#f7d79c', 'secondary_link', '#f7d79c',
  'tertiary', '#fbe6bd', 'tertiary_link', '#fbe6bd',
  'residential', '#ffffff', 'unclassified', '#ffffff', 'living_street', '#ffffff',
  'service', '#f7f2e6', 'busway', '#fbe6bd', 'bus_guideway', '#fbe6bd',
  '#ffffff'] as unknown as any;
const TOPO_PEDESTRIAN_COLOR = ['match', ['get', 'class'],
  'cycleway', '#6a9a5e', 'bridleway', '#9a7a55', 'steps', '#7a5a3c', '#8a6a45'] as unknown as any;

const TOPO_LABEL_DARK: Record<string, { font: string; color: string; halo: string; haloWidth: number }> = {
  'road-labels': { font: 'Noto Sans Italic', color: '#3f2f1e', halo: '#fbf4df', haloWidth: 1.4 },
  'road-service-labels': { font: 'Noto Sans Italic', color: '#4a3a2a', halo: '#fbf4df', haloWidth: 1.3 },
  'place-country-labels': { font: 'Noto Sans Bold', color: '#6b3f2a', halo: '#fbf4df', haloWidth: 1.8 },
  'place-state-labels': { font: 'Noto Sans Italic', color: '#7a5232', halo: '#fbf4df', haloWidth: 1.6 },
  'place-city-capital-labels': { font: 'Noto Sans Bold', color: '#2c2118', halo: '#fbf4df', haloWidth: 1.8 },
  'place-city-labels': { font: 'Noto Sans Regular', color: '#2c2118', halo: '#fbf4df', haloWidth: 1.6 },
  'place-town-village-labels': { font: 'Noto Sans Regular', color: '#3a2c1f', halo: '#fbf4df', haloWidth: 1.6 },
  'address-labels': { font: 'Noto Sans Italic', color: '#4a3a2a', halo: '#fbf4df', haloWidth: 1.5 },
  'stop-labels': { font: 'Noto Sans Regular', color: '#2c2118', halo: '#fff7e0', haloWidth: 1.5 },
  'platform-labels': { font: 'Noto Sans Regular', color: '#1f4a38', halo: '#fbf4df', haloWidth: 1.5 },
  'route-labels': { font: 'Noto Sans Bold', color: '#2c2118', halo: '#fff7e0', haloWidth: 1.7 },
};
const DARK_LABEL_STYLE: Record<string, { font: string; color: string; halo: string; haloWidth: number }> = {
  'road-labels': { font: 'Noto Sans Regular', color: '#f2f4f8', halo: '#11151c', haloWidth: 1.5 },
  'road-service-labels': { font: 'Noto Sans Regular', color: '#f2f4f8', halo: '#11151c', haloWidth: 1.5 },
  'place-country-labels': { font: 'Noto Sans Bold', color: '#ffe9b8', halo: '#0b1320', haloWidth: 2 },
  'place-state-labels': { font: 'Noto Sans Italic', color: '#dbe7ff', halo: '#0b1320', haloWidth: 1.8 },
  'place-city-capital-labels': { font: 'Noto Sans Bold', color: '#f4f8ff', halo: '#0d1624', haloWidth: 1.9 },
  'place-city-labels': { font: 'Noto Sans Regular', color: '#f4f8ff', halo: '#0d1624', haloWidth: 1.8 },
  'place-town-village-labels': { font: 'Noto Sans Regular', color: '#f4f8ff', halo: '#0d1624', haloWidth: 1.8 },
  'address-labels': { font: 'Noto Sans Regular', color: '#ffffff', halo: '#11151c', haloWidth: 1.7 },
  'stop-labels': { font: 'Noto Sans Regular', color: '#ffffff', halo: '#11151c', haloWidth: 1.5 },
  'platform-labels': { font: 'Noto Sans Regular', color: '#a9f7d6', halo: '#11151c', haloWidth: 1.8 },
  'route-labels': { font: 'Noto Sans Regular', color: '#ffffff', halo: '#11151c', haloWidth: 2 },
};

/** Топографическая окраска участка по OSM-тегам и сезону (для стиля «Топокарта»). */
function topoLandInfo(tags: Record<string, string>, season: Season = CURRENT_SEASON): { topo: string; topoFill: string } | null {
  const natural = tags.natural ?? '';
  const water = tags.water ?? '';
  const landuse = tags.landuse ?? '';
  const leisure = tags.leisure ?? '';
  if (natural === 'water' || water || landuse === 'reservoir' || tags.waterway === 'riverbank') return { topo: 'water', topoFill: '#a9d6ea' };
  if (natural === 'wetland' || tags.wetland) return { topo: 'wetland', topoFill: '#b9dcec' };
  if (natural === 'wood' || landuse === 'forest') {
    const leaf = (tags.leaf_type ?? '').toLowerCase();
    const cycle = (tags.leaf_cycle ?? '').toLowerCase();
    let fill: string;
    if (leaf === 'needleleaved' || cycle === 'evergreen') {
      fill = season === 'spring' ? '#a3cba6' : season === 'winter' ? '#8fbf9a' : '#8fbf9a';
    } else if (leaf === 'broadleaved') {
      fill = season === 'winter' ? '#e6dfcf' : season === 'autumn' ? '#e6c66c' : season === 'spring' ? '#c8e2a4' : '#a9d18a';
    } else {
      // смешанный / неизвестно: летом и весной зелёный, осенью жёлто-зелёный, зимой светлый с хвойными
      fill = season === 'winter' ? '#c3cbb0' : season === 'autumn' ? '#cdc888' : season === 'spring' ? '#b7d6a6' : '#9cc98c';
    }
    return { topo: 'wood', topoFill: fill };
  }
  if (natural === 'scrub' || natural === 'shrubbery') {
    const fill = season === 'winter' ? '#d3c9b8' : season === 'autumn' ? '#dcbf8a' : season === 'spring' ? '#d6e6b4' : '#c5dca0';
    return { topo: 'scrub', topoFill: fill };
  }
  if (natural === 'sand' || natural === 'beach' || natural === 'shoal') return { topo: 'sand', topoFill: '#f2e5b8' };
  if (natural === 'grassland' || natural === 'heath' || natural === 'fell' || landuse === 'meadow' || landuse === 'grass' || landuse === 'recreation_ground' || landuse === 'village_green') {
    const fill = season === 'winter' ? '#ece7da' : season === 'autumn' ? '#ece3bd' : season === 'spring' ? '#edf3d6' : '#e6efc9';
    return { topo: 'grass', topoFill: fill };
  }
  if (leisure === 'park' || leisure === 'garden' || leisure === 'nature_reserve' || leisure === 'common' || leisure === 'golf_course') {
    return { topo: 'park', topoFill: season === 'winter' ? '#e3e3d2' : season === 'autumn' ? '#e7dca8' : '#cfe3b0' };
  }
  if (landuse === 'orchard' || landuse === 'allotments') return { topo: 'orchard', topoFill: season === 'winter' ? '#dcd8ca' : '#d8e6b8' };
  if (landuse === 'cemetery') return { topo: 'cemetery', topoFill: '#dbe0cc' };
  if (leisure === 'pitch' || leisure === 'stadium') return { topo: 'pitch', topoFill: '#d6e8c6' };
  if (landuse === 'residential' || landuse === 'commercial' || landuse === 'industrial' || landuse === 'retail' || landuse === 'construction' || landuse === 'military') {
    return { topo: 'urban', topoFill: '#efe6d2' };
  }
  return null;
}

/** Простые точечные объекты для топокарты (церкви, трубы, АЗС, родники и т. п.). */
function topoPoiFromTags(tags: Record<string, string>): Record<string, unknown> | null {
  if (!tags) return null;
  const po = (tags.power ?? '').toLowerCase();
  const man = (tags.man_made ?? '').toLowerCase();
  if (tags.amenity === 'place_of_worship' || tags.building === 'church' || tags.building === 'chapel' || tags.historic === 'church') {
    return { kind: 'church', ...(tags.religion ? { rel: tags.religion.toLowerCase() } : {}) };
  }
  if (man === 'chimney') return { kind: 'chimney' };
  if (man === 'works' || man === 'factory' || tags.landuse === 'industrial') return { kind: 'factory' };
  if (po === 'substation' || po === 'transformer') return { kind: 'substation' };
  if (man === 'wind_turbine' || (po === 'generator' && (tags['generator:source'] ?? '').toLowerCase() === 'wind')) return { kind: 'wind' };
  if (tags.waterway === 'dam') return { kind: 'dam' };
  if (tags.natural === 'spring') return { kind: 'spring' };
  if (man === 'water_well' || tags.waterway === 'water_point') return { kind: 'well' };
  if (tags.historic === 'monument' || tags.historic === 'memorial') return { kind: 'monument' };
  if (tags.amenity === 'fuel') return { kind: 'fuel' };
  if (tags.leisure === 'marina' || tags.amenity === 'ferry_terminal') return { kind: 'anchor' };
  if (tags.natural === 'peak') {
    const eleRaw = (tags.ele ?? '').replace(',', '.').trim();
    const ele = eleRaw ? Math.round(parseFloat(eleRaw)) : NaN;
    return { kind: 'peak', ...(Number.isFinite(ele) ? { label: String(ele) } : {}) };
  }
  return null;
}

function addTopoPatternImages(map: MapLibreMap): void {
  if (map.hasImage('topo-swamp-pattern')) return;
  const canvas = document.createElement('canvas');
  canvas.width = 24;
  canvas.height = 16;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, 24, 16);
  ctx.strokeStyle = '#3f86b5';
  ctx.lineWidth = 1.6;
  ctx.lineCap = 'butt';
  const row = (y: number, x0: number, x1: number): void => {
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    ctx.stroke();
  };
  row(4, 0, 9);
  row(4, 13, 19);
  row(12, 5, 11);
  row(12, 15, 24);
  // Рисуем как ImageData с pixelRatio 1
  const img = ctx.getImageData(0, 0, 24, 16);
  map.addImage('topo-swamp-pattern', img, { pixelRatio: 1 });
}

function applyTopoPaint(map: MapLibreMap, topo: boolean): void {
  lastTopoPaint = topo;
  const setPaint = (id: string, name: string, value: unknown): void => {
    if (map.getLayer(id)) {
      try { (map as unknown as { setPaintProperty(a: string, b: string, c: unknown): void }).setPaintProperty(id, name, value); } catch { /* ignore */ }
    }
  };
  const setLayout = (id: string, name: string, value: unknown): void => {
    if (map.getLayer(id)) {
      try { (map as unknown as { setLayoutProperty(a: string, b: string, c: unknown): void }).setLayoutProperty(id, name, value); } catch { /* ignore */ }
    }
  };
  // Фон и земля
  setPaint('vector-bg', 'background-color', topo ? '#f6f0de' : '#101722');
  if (map.getLayer('vector-land')) {
    setPaint('vector-land', 'fill-color', topo
      ? ['coalesce', ['get', 'topoFill'],
        ['match', ['get', 'kind'], 'water', '#a9d6ea', 'green', '#cfe3b0', 'pitch', '#d6e8c6', 'urban', '#efe6d2', '#f1ead6']]
      : ['match', ['get', 'kind'], 'water', '#163a55', 'green', '#1c3a2a', 'pitch', '#2c4d36', 'urban', '#1b2433', '#1a2130']);
    setPaint('vector-land', 'fill-opacity', topo ? 1 : 0.95);
  }
  setPaint('global-water', 'fill-color', topo ? '#a9d6ea' : '#163a55');
  setPaint('global-water', 'fill-opacity', topo ? 1 : 0.92);
  // В «Топокарте» глобальные тайлы OpenFreeMap работают до zoom 14 (в векторе — только на отдалении).
  const setZoomRange = (id: string, minzoom: number, maxzoom: number): void => {
    if (map.getLayer(id)) {
      try { map.setLayerZoomRange(id, minzoom, maxzoom); } catch { /* ignore */ }
    }
  };
  setZoomRange('global-boundary', 0, topo ? 14 : 10);
  setZoomRange('global-water', 0, topo ? 14 : 11);
  setZoomRange('place-city-capital-labels', 1, topo ? 14 : 11);
  setZoomRange('place-city-labels', 2, topo ? 14 : 12);
  setZoomRange('place-town-village-labels', 5, topo ? 14 : 12);
  if (map.getLayer('global-boundary')) {
    setPaint('global-boundary', 'line-color', topo
      ? ['match', ['to-number', ['coalesce', ['get', 'admin_level'], 0]], 2, '#b08a6a', '#c9b79a']
      : ['match', ['to-number', ['coalesce', ['get', 'admin_level'], 0]], 2, '#8aa2c8', '#4b5f82']);
  }
  // Дома
  setPaint('road-marking-solid', 'line-color', topo ? '#6b5138' : '#ededed');
  setPaint('road-marking-solid', 'line-opacity', topo ? 0.8 : 0.92);
  setPaint('road-marking-dashed', 'line-color', topo ? '#6b5138' : '#ededed');
  setPaint('road-marking-dashed', 'line-opacity', topo ? 0.75 : 0.88);
  setPaint('road-marking-edge', 'line-color', topo ? '#6b5138' : '#ededed');
  setPaint('road-marking-edge', 'line-opacity', topo ? 0.68 : 0.8);
  setPaint('road-lane-arrows', 'line-color', topo ? '#6b5138' : '#ededed');
  setPaint('road-lane-arrows', 'line-opacity', topo ? 0.8 : 0.94);
  setPaint('buildings-fill', 'fill-color', topo ? '#ead5ae' : '#2a3548');
  setPaint('buildings-fill', 'fill-opacity', topo ? 0.92 : 0.92);
  setPaint('buildings-line', 'line-color', topo ? '#5a4630' : '#5b73a0');
  setPaint('buildings-line', 'line-width', topo ? 1.1 : 1.1);
  setPaint('buildings-line', 'line-opacity', topo ? 0.85 : 0.9);
  // Линейные слои по уровням
  for (const level of LINEAR_LEVELS) {
    const tunnel = level < 0;
    setPaint('road-casing-' + level, 'line-color', tunnel ? (topo ? '#b8ad9b' : '#aab5c6') : (topo ? '#3d3126' : '#101216'));
    setPaint('road-casing-' + level, 'line-width', scaledRoadWidthExpr(topo ? 1.4 : 2.2, 0.8, topo));
    setPaint('road-casing-' + level, 'line-opacity', tunnel ? (topo ? 0.45 : 0.3) : (topo ? 0.85 : 0.82));
    setPaint('roads-' + level, 'line-color', tunnel ? (topo ? TOPO_TUNNEL_ROAD_COLOR : DARK_TUNNEL_ROAD_COLOR) : (topo ? TOPO_ROAD_COLOR : DARK_ROAD_COLOR));
    setPaint('roads-' + level, 'line-width', scaledRoadWidthExpr(0, 0.6, topo));
    setPaint('roads-' + level, 'line-opacity', tunnel ? (topo ? 0.55 : 0.52) : (topo ? 0.97 : 0.97));
    setPaint('road-service-casing-' + level, 'line-color', tunnel ? (topo ? '#b8ad9b' : '#aab5c6') : (topo ? '#4a3a2a' : '#101216'));
    setPaint('road-service-casing-' + level, 'line-width', scaledRoadWidthExpr(topo ? 1.2 : 1.8, 0.7, topo));
    setPaint('road-service-casing-' + level, 'line-opacity', tunnel ? (topo ? 0.45 : 0.3) : (topo ? 0.8 : 0.82));
    setPaint('road-service-' + level, 'line-color', tunnel ? (topo ? TOPO_TUNNEL_ROAD_COLOR : DARK_TUNNEL_ROAD_COLOR) : (topo ? TOPO_ROAD_COLOR : DARK_ROAD_COLOR));
    setPaint('road-service-' + level, 'line-width', scaledRoadWidthExpr(0, 0.5, topo));
    setPaint('road-service-' + level, 'line-opacity', tunnel ? (topo ? 0.55 : 0.52) : (topo ? 0.97 : 0.97));

    setPaint('pedestrian-casing-' + level, 'line-color', topo ? '#7a5a3c' : '#0b0e13');
    setPaint('pedestrian-casing-' + level, 'line-width', topo ? ['+', ['*', ['get', 'width'], 1.4], 0.8] : ['+', ['*', ['get', 'width'], 1.55], 1.3]);
    setPaint('pedestrian-casing-' + level, 'line-opacity', tunnel ? 0.25 : (topo ? 0.5 : 0.5));
    setPaint('pedestrian-paths-' + level, 'line-color', topo ? TOPO_PEDESTRIAN_COLOR : DARK_PEDESTRIAN_COLOR);
    setPaint('pedestrian-paths-' + level, 'line-width', topo ? ['*', ['get', 'width'], 1.5] : ['*', ['get', 'width'], 1.6]);
    setPaint('pedestrian-paths-' + level, 'line-opacity', tunnel ? 0.42 : (topo ? 0.95 : 0.95));
    setPaint('pedestrian-dashed-' + level, 'line-color', topo ? TOPO_PEDESTRIAN_COLOR : DARK_PEDESTRIAN_COLOR);
    setPaint('pedestrian-dashed-' + level, 'line-width', topo ? ['*', ['get', 'width'], 1.5] : ['*', ['get', 'width'], 1.6]);
    setPaint('pedestrian-dashed-' + level, 'line-opacity', tunnel ? 0.42 : (topo ? 0.95 : 0.95));

    setPaint('rail-casing-' + level, 'line-color', topo ? '#f6f0de' : '#0b0e13');
    setPaint('rail-casing-' + level, 'line-width', topo ? 5.5 : 6);
    setPaint('rail-casing-' + level, 'line-opacity', tunnel ? 0.3 : (topo ? 0.9 : 0.85));
    setPaint('rail-' + level, 'line-color', topo ? '#3f3428' : '#7df9ff');
    setPaint('rail-' + level, 'line-width', topo ? 2.2 : 3.5);
    setPaint('rail-' + level, 'line-dasharray', topo ? [1.2, 1.8] : [3, 2]);
  }
  // Подписи
  for (const [id, style] of Object.entries(topo ? TOPO_LABEL_DARK : DARK_LABEL_STYLE)) {
    setLayout(id, 'text-font', [style.font]);
    setPaint(id, 'text-color', style.color);
    setPaint(id, 'text-halo-color', style.halo);
    setPaint(id, 'text-halo-width', style.haloWidth);
  }
  // Дополнительные объекты топокарты
  const setVis = (id: string, visible: boolean): void => {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
  };
  setVis('global-landcover', topo);
  setVis('global-landuse', topo);
  setVis('global-park', topo);
  setVis('topo-boundary-detail', topo);
  setVis('vector-land-lines', topo);
  setVis('topo-swamp-pattern', topo);
  setVis('topo-waterlines', topo);
  setVis('topo-powerlines', topo);
  setVis('topo-relief-lines', topo);
  setVis('topo-relief-teeth', topo);
  setVis('topo-relief-kerb-lines', topo);
  setVis('topo-relief-kerb-teeth', topo);
}

/**
 * Включить/выключить широкие дороги (реальная ширина полотна и разметка).
 * Выключено — дороги рисуются исходными линиями по классу, но в 2 раза шире;
 * разметка (осевая, пунктир, краевые, стрелки) при этом скрывается.
 */
/** Включить/выключить объёмные 3D-дома (плоские контуры домов на это время скрываются). */
let driverNativeRoadsSnapshot: Map<string, string> | null = null;
/** В виде «За рулём» скрыть нативные линейные слои дорог: их заменяют 3D-ленты зданий/дорог. */
export function setNativeRoadsHidden(map: MapLibreMap, hidden: boolean): void {
  if ((map as unknown as { is2D?: boolean }).is2D) return;
  if (hidden) {
    if (driverNativeRoadsSnapshot) return;
    driverNativeRoadsSnapshot = new Map();
    for (const layer of map.getStyle().layers ?? []) {
      const id = layer.id;
      const isRoad = id.startsWith('road-casing-') || id.startsWith('roads-') || id.startsWith('road-service-')
        || id === 'road-marking-solid' || id === 'road-marking-dashed' || id === 'road-marking-edge'
        || id === 'road-lane-arrows' || id === 'road-oneway-arrows' || id === 'road-labels' || id === 'road-service-labels';
      if (!isRoad) continue;
      try {
        const prev = (map.getLayoutProperty(id, 'visibility') as string | undefined) ?? 'visible';
        driverNativeRoadsSnapshot.set(id, prev);
        map.setLayoutProperty(id, 'visibility', 'none');
      } catch { /* ignore */ }
    }
  } else {
    if (!driverNativeRoadsSnapshot) return;
    for (const [id, vis] of driverNativeRoadsSnapshot) {
      if (!map.getLayer(id)) continue;
      try { map.setLayoutProperty(id, 'visibility', vis as 'visible' | 'none'); } catch { /* ignore */ }
    }
    driverNativeRoadsSnapshot = null;
  }
  map.triggerRepaint();
}

export function setBuildings3DHousesActive(map: MapLibreMap, active: boolean): void {
  if ((map as unknown as { is2D?: boolean }).is2D) return;
  if (buildings3DHousesActive === active) return;
  buildings3DHousesActive = active;
  const show = buildingsFlatVisible();
  for (const id of ['buildings-fill', 'buildings-line']) {
    if (!map.getLayer(id)) continue;
    try { map.setLayoutProperty(id, 'visibility', show ? 'visible' : 'none'); } catch { /* ignore */ }
  }
  map.triggerRepaint();
}

export function setWideRoadsMode(map: MapLibreMap, enabled: boolean): void {
  if ((map as unknown as { is2D?: boolean }).is2D) {
    (map as unknown as { setWideRoads(on: boolean): void }).setWideRoads(enabled);
    return;
  }
  wideRoadsEnabled = enabled;
  const topo = lastTopoPaint;
  const setPaint = (id: string, name: string, value: unknown): void => {
    if (!map.getLayer(id)) return;
    try { (map as unknown as { setPaintProperty(a: string, b: string, c: unknown): void }).setPaintProperty(id, name, value); } catch { /* ignore */ }
  };
  for (const level of LINEAR_LEVELS) {
    setPaint('road-casing-' + level, 'line-width', scaledRoadWidthExpr(topo ? 1.4 : 2.2, 0.8, topo));
    setPaint('roads-' + level, 'line-width', scaledRoadWidthExpr(0, 0.6, topo));
    setPaint('road-service-casing-' + level, 'line-width', scaledRoadWidthExpr(topo ? 1.2 : 1.8, 0.7, topo));
    setPaint('road-service-' + level, 'line-width', scaledRoadWidthExpr(0, 0.5, topo));
  }
  for (const id of WIDE_ROAD_ONLY_LAYERS) {
    if (!map.getLayer(id)) continue;
    try { map.setLayoutProperty(id, 'visibility', enabled && roadsGroupVisible ? 'visible' : 'none'); } catch { /* ignore */ }
  }
  map.triggerRepaint();
}

// Иконка входа в метро: mdi-subway-variant (Material Design Icons, Apache 2.0) — силуэт вагона метро.
const SUBWAY_ICON_PATH = 'M18,11H13V6H18M16.5,17A1.5,1.5 0 0,1 15,15.5A1.5,1.5 0 0,1 16.5,14A1.5,1.5 0 0,1 18,15.5A1.5,1.5 0 0,1 16.5,17M11,11H6V6H11M7.5,17A1.5,1.5 0 0,1 6,15.5A1.5,1.5 0 0,1 7.5,14A1.5,1.5 0 0,1 9,15.5A1.5,1.5 0 0,1 7.5,17M12,2C7.58,2 4,2.5 4,6V15.5A3.5,3.5 0 0,0 7.5,19L6,20.5V21H18V20.5L16.5,19A3.5,3.5 0 0,0 20,15.5V6C20,2.5 16.42,2 12,2Z';
function addSubwayEntranceIcon(map: MapLibreMap): void {
  if (map.hasImage('subway-entrance-icon')) return;
  const canvas = document.createElement('canvas');
  canvas.width = 48;
  canvas.height = 48;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(2, 2);
  // Рисуем белую пиктограмму вагона метро по центру 24×24.
  const p2d = new Path2D(SUBWAY_ICON_PATH);
  ctx.translate(12, 11.5);
  ctx.scale(0.92, 0.92);
  ctx.translate(-12, -11.5);
  ctx.fillStyle = '#ffffff';
  ctx.fill(p2d, 'evenodd');
  map.addImage('subway-entrance-icon', ctx.getImageData(0, 0, 48, 48), { pixelRatio: 2 });
}

export function initLayers(map: MapLibreMap): void {
  addSubwayEntranceIcon(map);
  addTopoPatternImages(map);
  addOnewayArrowImage(map);
  addRouteDirectionArrowImage(map);
  for (const id of ['basemap-land', 'roads', 'road-markings', 'road-oneway-arrows', 'pedestrian', 'rail', 'buildings', 'addresses', 'stops', 'platforms', 'route-labels', 'route-hit', 'draft', 'junction-arrows', 'route-direction-arrows', 'bus', 'start', 'current-road', 'active-stop', 'reference-route-stops', 'new-stops', 'new-platforms', 'stop-area-outline', 'subway-entrances', 'draft-stop-rings', 'hover-road', 'road-vertices', 'topo-waterlines', 'topo-powerlines', 'topo-relief', 'topo-pois']) addSource(map, id);
  // Названия городов/сёл из глобальных OSM-векторных тайлов (OpenFreeMap) — видны
  // на отдалённых масштабах, где наши данные ещё не загружены.
  if (!map.getSource('place-labels')) {
    map.addSource('place-labels', { type: 'vector', url: 'https://tiles.openfreemap.org/planet' });
  }

  // Векторная подложка из уже загруженных данных OSM (включается кнопкой/автоматически при медленном спутнике).
  map.addLayer({
    id: 'vector-bg',
    type: 'background',
    layout: { visibility: 'none' },
    paint: { 'background-color': '#101722' },
  });
  // Глобальный топографический фон из тайлов OpenFreeMap (видны только в «Топокарте»):
  // те же сезонные цвета, что у локальных заливок, — визуал топостиля не меняется,
  // просто вне загруженного куска OSM больше не остаётся пустой бумаги.
  const season = CURRENT_SEASON;
  const globalWood = season === 'winter' ? '#c3cbb0' : season === 'autumn' ? '#cdc888' : season === 'spring' ? '#b7d6a6' : '#9cc98c';
  const globalGrass = season === 'winter' ? '#ece7da' : season === 'autumn' ? '#ece3bd' : season === 'spring' ? '#edf3d6' : '#e6efc9';
  const globalPark = season === 'winter' ? '#e3e3d2' : season === 'autumn' ? '#e7dca8' : '#cfe3b0';
  map.addLayer({
    id: 'global-landcover',
    type: 'fill',
    source: 'place-labels',
    'source-layer': 'landcover',
    maxzoom: 14,
    layout: { visibility: 'none' },
    paint: {
      'fill-color': ['match', ['get', 'class'],
        'wood', globalWood,
        'grass', globalGrass,
        'farmland', '#f1ead6',
        'wetland', '#b9dcec',
        'sand', '#f2e5b8',
        'ice', '#eef3f5',
        'rock', '#e8e4dc',
        '#f1ead6'] as unknown as any,
      'fill-opacity': 1,
    },
  });
  map.addLayer({
    id: 'global-landuse',
    type: 'fill',
    source: 'place-labels',
    'source-layer': 'landuse',
    maxzoom: 14,
    layout: { visibility: 'none' },
    paint: {
      'fill-color': ['match', ['get', 'class'],
        'cemetery', '#dbe0cc',
        'pitch', '#d6e8c6',
        'stadium', '#d6e8c6',
        'hospital', '#f3ead8',
        'school', '#f3ead8',
        'residential', '#efe6d2',
        'commercial', '#efe6d2',
        'industrial', '#efe6d2',
        'retail', '#efe6d2',
        'construction', '#efe6d2',
        'military', '#efe6d2',
        '#efe6d2'] as unknown as any,
      'fill-opacity': 0.85,
    },
  });
  map.addLayer({
    id: 'global-park',
    type: 'fill',
    source: 'place-labels',
    'source-layer': 'park',
    maxzoom: 14,
    layout: { visibility: 'none' },
    filter: ['match', ['geometry-type'], ['MultiPolygon', 'Polygon'], true, false] as unknown as any,
    paint: { 'fill-color': globalPark, 'fill-opacity': 1 },
  });
  map.addLayer({
    id: 'vector-land',
    type: 'fill',
    source: 'basemap-land',
    layout: { visibility: 'none' },
    paint: {
      'fill-color': ['match', ['get', 'kind'],
        'water', '#163a55',
        'green', '#1c3a2a',
        'pitch', '#2c4d36',
        'urban', '#1b2433',
        '#1a2130'] as unknown as any,
      'fill-opacity': 0.95,
    },
  });
  // Стиль «Топокарта»: контуры леса/кустарника, штриховка болот, реки и ЛЭП (видны только в топостиле).
  map.addLayer({
    id: 'topo-swamp-pattern',
    type: 'fill',
    source: 'basemap-land',
    filter: ['==', ['get', 'topo'], 'wetland'] as unknown as any,
    layout: { visibility: 'none' },
    paint: { 'fill-pattern': 'topo-swamp-pattern', 'fill-opacity': 0.95 },
  });
  map.addLayer({
    id: 'vector-land-lines',
    type: 'line',
    source: 'basemap-land',
    layout: { visibility: 'none' },
    paint: { 'line-color': '#6f5f45', 'line-width': 1, 'line-dasharray': [2, 2], 'line-opacity': 0.55 },
  });
  map.addLayer({
    id: 'topo-waterlines',
    type: 'line',
    source: 'topo-waterlines',
    layout: { visibility: 'none' },
    paint: {
      'line-color': '#4f93bd',
      'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.7, 16, 1.8, 20, 3.2] as unknown as any,
      'line-opacity': 0.95,
    },
  });
  map.addLayer({
    id: 'topo-powerlines',
    type: 'line',
    source: 'topo-powerlines',
    layout: { visibility: 'none' },
    paint: { 'line-color': '#6b5b4a', 'line-width': 1.1, 'line-dasharray': [5, 2], 'line-opacity': 0.75 },
  });
  // Стиль «Топокарта»: направленные перепады высот с зубцами в сторону понижения (справа от линии).
  const reliefColorExpr = ['match', ['get', 'kind'],
    'earth_bank', TOPO_RELIEF_STYLES.earth_bank.color,
    'cliff', TOPO_RELIEF_STYLES.cliff.color,
    'embankment', TOPO_RELIEF_STYLES.embankment.color,
    'retaining_wall', TOPO_RELIEF_STYLES.retaining_wall.color,
    'haha', TOPO_RELIEF_STYLES.haha.color,
    'kerb', TOPO_RELIEF_STYLES.kerb.color,
    '#6b5b4a'] as unknown as any;
  const reliefBaseWidthExpr = ['match', ['get', 'kind'],
    'earth_bank', TOPO_RELIEF_STYLES.earth_bank.baseWidth,
    'cliff', TOPO_RELIEF_STYLES.cliff.baseWidth,
    'embankment', TOPO_RELIEF_STYLES.embankment.baseWidth,
    'retaining_wall', TOPO_RELIEF_STYLES.retaining_wall.baseWidth,
    'haha', TOPO_RELIEF_STYLES.haha.baseWidth,
    1.4] as unknown as any;
  const reliefTeethWidthExpr = ['match', ['get', 'kind'],
    'earth_bank', TOPO_RELIEF_STYLES.earth_bank.teethWidth,
    'cliff', TOPO_RELIEF_STYLES.cliff.teethWidth,
    'embankment', TOPO_RELIEF_STYLES.embankment.teethWidth,
    'retaining_wall', TOPO_RELIEF_STYLES.retaining_wall.teethWidth,
    'haha', TOPO_RELIEF_STYLES.haha.teethWidth,
    1.2] as unknown as any;
  map.addLayer({
    id: 'topo-relief-lines',
    type: 'line',
    source: 'topo-relief',
    minzoom: 12,
    filter: ['all', ['==', ['get', 'part'], 'base'], ['!=', ['get', 'kind'], 'kerb']] as unknown as any,
    layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': reliefColorExpr, 'line-width': reliefBaseWidthExpr, 'line-opacity': 0.95 },
  });
  map.addLayer({
    id: 'topo-relief-teeth',
    type: 'line',
    source: 'topo-relief',
    minzoom: 12,
    filter: ['all', ['==', ['get', 'part'], 'teeth'], ['!=', ['get', 'kind'], 'kerb']] as unknown as any,
    layout: { visibility: 'none', 'line-cap': 'butt', 'line-join': 'round' },
    paint: { 'line-color': reliefColorExpr, 'line-width': reliefTeethWidthExpr, 'line-opacity': 0.95 },
  });
  map.addLayer({
    id: 'topo-relief-kerb-lines',
    type: 'line',
    source: 'topo-relief',
    minzoom: 17,
    filter: ['all', ['==', ['get', 'part'], 'base'], ['==', ['get', 'kind'], 'kerb']] as unknown as any,
    layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': TOPO_RELIEF_STYLES.kerb.color, 'line-width': TOPO_RELIEF_STYLES.kerb.baseWidth, 'line-opacity': 0.8 },
  });
  map.addLayer({
    id: 'topo-relief-kerb-teeth',
    type: 'line',
    source: 'topo-relief',
    minzoom: 17,
    filter: ['all', ['==', ['get', 'part'], 'teeth'], ['==', ['get', 'kind'], 'kerb']] as unknown as any,
    layout: { visibility: 'none', 'line-cap': 'butt', 'line-join': 'round' },
    paint: { 'line-color': TOPO_RELIEF_STYLES.kerb.color, 'line-width': TOPO_RELIEF_STYLES.kerb.teethWidth, 'line-opacity': 0.8 },
  });
  // Глобальный контекст для векторной подложки на отдалённых масштабах (океаны, страны):
  // без него вне загруженного куска OSM оставался только тёмный фон.
  map.addLayer({
    id: 'global-water',
    type: 'fill',
    source: 'place-labels',
    'source-layer': 'water',
    maxzoom: 11,
    layout: { visibility: 'none' },
    paint: {
      'fill-color': '#163a55',
      'fill-opacity': 0.92,
    },
  });
  map.addLayer({
    id: 'global-boundary',
    type: 'line',
    source: 'place-labels',
    'source-layer': 'boundary',
    maxzoom: 10,
    layout: { visibility: 'none' },
    filter: ['all',
      ['has', 'admin_level'],
      ['<=', ['to-number', ['coalesce', ['get', 'admin_level'], 0]], 4],
      ['!=', ['to-number', ['coalesce', ['get', 'maritime'], 0]], 1],
    ] as unknown as any,
    paint: {
      'line-color': ['match', ['to-number', ['coalesce', ['get', 'admin_level'], 0]],
        2, '#8aa2c8',
        '#4b5f82'] as unknown as any,
      'line-width': ['interpolate', ['linear'], ['zoom'],
        0, 0.5,
        3, 1,
        6, 1.6] as unknown as any,
      'line-opacity': 0.8,
    },
  });
  // Границы районов и сельских поселений (admin_level 5–8) для «Топокарты» на отдалении.
  map.addLayer({
    id: 'topo-boundary-detail',
    type: 'line',
    source: 'place-labels',
    'source-layer': 'boundary',
    minzoom: 8,
    maxzoom: 14,
    layout: { visibility: 'none', 'line-join': 'round' },
    filter: ['all',
      ['has', 'admin_level'],
      ['>=', ['to-number', ['coalesce', ['get', 'admin_level'], 0]], 5],
      ['<=', ['to-number', ['coalesce', ['get', 'admin_level'], 0]], 8],
      ['!=', ['to-number', ['coalesce', ['get', 'maritime'], 0]], 1],
    ] as unknown as any,
    paint: {
      'line-color': '#b6a184',
      'line-width': ['interpolate', ['linear'], ['zoom'],
        8, 0.5,
        12, 1,
        14, 1.4] as unknown as any,
      'line-dasharray': [4, 3],
      'line-opacity': 0.75,
    },
  });
  map.addLayer({
    id: 'buildings-fill',
    type: 'fill',
    source: 'buildings',
    minzoom: 14,
    paint: {
      'fill-color': '#d7d2c4',
      'fill-opacity': 0.12,
    },
  });
  map.addLayer({
    id: 'buildings-line',
    type: 'line',
    source: 'buildings',
    minzoom: 14,
    paint: {
      'line-color': '#ffcf6a',
      'line-width': 1.7,
      'line-opacity': 0.95,
    },
  });

  const roadColor = DARK_ROAD_COLOR;
  const pedestrianColor = DARK_PEDESTRIAN_COLOR;
  // Линейные слои рисуются по уровням OSM layer: сначала подземные/тоннели,
  // затем обычные, затем мосты и эстакады; так пешеходный мост (layer=1)
  // оказывается поверх железной дороги, а тоннель — под дорогами.
  for (const level of LINEAR_LEVELS) {
    const tunnel = level < 0;
    const onlyLevel = ['==', ['get', 'level'], level] as unknown as any;
    const notService = ['!=', ['get', 'class'], 'service'] as unknown as any;
    const onlyService = ['==', ['get', 'class'], 'service'] as unknown as any;
    map.addLayer({
      id: 'road-casing-' + level,
      type: 'line',
      source: 'roads',
      filter: ['all', onlyLevel, notService] as unknown as any,
      paint: { 'line-color': tunnel ? '#aab5c6' : '#101216', 'line-width': scaledRoadWidthExpr(2.2, 0.8), 'line-opacity': tunnel ? 0.3 : 0.82 },
    });
    map.addLayer({
      id: 'roads-' + level,
      type: 'line',
      source: 'roads',
      filter: ['all', onlyLevel, notService] as unknown as any,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': tunnel ? DARK_TUNNEL_ROAD_COLOR : roadColor,
        'line-width': scaledRoadWidthExpr(0, 0.6),
        'line-opacity': tunnel ? 0.52 : 0.97,
      },
    });
    // Сервисные дороги (дворы, парковки, проезды) — только начиная с zoom 16.
    map.addLayer({
      id: 'road-service-casing-' + level,
      type: 'line',
      source: 'roads',
      minzoom: SERVICE_ROAD_MIN_ZOOM,
      filter: ['all', onlyLevel, onlyService] as unknown as any,
      paint: { 'line-color': tunnel ? '#aab5c6' : '#101216', 'line-width': scaledRoadWidthExpr(1.8, 0.7), 'line-opacity': tunnel ? 0.3 : 0.82 },
    });
    map.addLayer({
      id: 'road-service-' + level,
      type: 'line',
      source: 'roads',
      minzoom: SERVICE_ROAD_MIN_ZOOM,
      filter: ['all', onlyLevel, onlyService] as unknown as any,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': tunnel ? DARK_TUNNEL_ROAD_COLOR : roadColor,
        'line-width': scaledRoadWidthExpr(0, 0.5),
        'line-opacity': tunnel ? 0.52 : 0.97,
      },
    });
    map.addLayer({
      id: 'pedestrian-casing-' + level,
      type: 'line',
      source: 'pedestrian',
      filter: onlyLevel,
      layout: { visibility: 'none' },
      paint: {
        'line-color': '#0b0e13',
        'line-width': ['+', ['*', ['get', 'width'], 1.55], 1.3],
        'line-opacity': 0.5,
      },
    });
    map.addLayer({
      id: 'pedestrian-paths-' + level,
      type: 'line',
      source: 'pedestrian',
      filter: ['all', onlyLevel, ['==', ['get', 'dashed'], 0]] as unknown as any,
      layout: { visibility: 'none' },
      paint: {
        'line-color': pedestrianColor,
        'line-width': ['*', ['get', 'width'], 1.6],
        'line-opacity': 0.95,
      },
    });
    map.addLayer({
      id: 'pedestrian-dashed-' + level,
      type: 'line',
      source: 'pedestrian',
      filter: ['all', onlyLevel, ['==', ['get', 'dashed'], 1]] as unknown as any,
      layout: { visibility: 'none' },
      paint: {
        'line-color': pedestrianColor,
        'line-width': ['*', ['get', 'width'], 1.6],
        'line-dasharray': [2.2, 1.8],
        'line-opacity': 0.95,
      },
    });
    map.addLayer({
      id: 'rail-casing-' + level,
      type: 'line',
      source: 'rail',
      filter: onlyLevel,
      paint: {
        'line-color': '#0b0e13',
        'line-width': 6,
        'line-opacity': 0.85,
      },
    });
    map.addLayer({
      id: 'rail-' + level,
      type: 'line',
      source: 'rail',
      filter: onlyLevel,
      paint: {
        'line-color': '#7df9ff',
        'line-width': 3.5,
        'line-dasharray': [3, 2],
      },
    });
  }
  // Разметка дорог (3D-режим): двойная/одинарная сплошная по оси и пунктир между полосами.
  map.addLayer({
    id: 'road-marking-solid',
    type: 'line',
    source: 'road-markings',
    minzoom: 14,
    filter: ['==', ['get', 'kind'], 'solid'] as unknown as any,
    layout: { 'line-join': 'round', 'line-cap': 'butt' },
    paint: {
      'line-color': '#ededed',
      'line-width': ROAD_MARKING_WIDTH,
      'line-opacity': 0.92,
      'line-offset': ['interpolate', ['linear'], ['zoom'],
        13, ['*', ['get', 'lineOffset'], 0.9],
        16, ['*', ['get', 'lineOffset'], 1.2],
        18, ['*', ['get', 'lineOffset'], 1.7],
        20, ['*', ['get', 'lineOffset'], 2.1],
        22, ['*', ['get', 'lineOffset'], 3.0]] as unknown as any,
    },
  });
  map.addLayer({
    id: 'road-marking-dashed',
    type: 'line',
    source: 'road-markings',
    minzoom: 15,
    filter: ['==', ['get', 'kind'], 'dashed'] as unknown as any,
    layout: { 'line-join': 'round', 'line-cap': 'butt' },
    paint: {
      'line-color': '#ededed',
      'line-width': ROAD_MARKING_WIDTH,
      'line-opacity': 0.88,
      'line-dasharray': [3, 3],
    },
  });
  map.addLayer({
    id: 'road-marking-edge',
    type: 'line',
    source: 'road-markings',
    minzoom: 15,
    filter: ['==', ['get', 'kind'], 'edge'] as unknown as any,
    layout: { 'line-join': 'round', 'line-cap': 'butt' },
    paint: {
      'line-color': '#ededed',
      'line-width': ['interpolate', ['linear'], ['zoom'], 15, 0.45, 17, 0.75, 18, 1.0, 20, 1.4, 22, 1.9] as unknown as any,
      'line-opacity': 0.8,
    },
  });
  map.addLayer({
    id: 'road-lane-arrows',
    type: 'line',
    source: 'road-markings',
    minzoom: 15,
    filter: ['==', ['get', 'kind'], 'arrow'] as unknown as any,
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': '#ededed',
      'line-width': ['interpolate', ['linear'], ['zoom'], 15, 0.8, 17, 1.4, 18, 1.9, 20, 2.6, 22, 3.4] as unknown as any,
      'line-opacity': 0.94,
    },
  });
  map.addLayer({
    id: 'road-oneway-arrows',
    type: 'symbol',
    source: 'road-oneway-arrows',
    minzoom: 16,
    layout: {
      'icon-image': 'road-oneway-arrow',
      'icon-size': ['interpolate', ['linear'], ['zoom'], 16, 0.46, 18, 0.74, 20, 0.86],
      'icon-rotate': ['get', 'bearing'],
      'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-placement': 'point',
    },
    paint: {
      'icon-opacity': 0.95,
    },
  });

  const roadLabelLayout = {
    'text-field': ['get', 'name'] as unknown as any,
    'text-font': ['Noto Sans Regular'],
    'text-size': ['interpolate', ['linear'], ['zoom'], 14, 8, 17, 11] as unknown as any,
    'symbol-placement': 'line' as const,
    'text-rotation-alignment': 'map' as const,
    'text-allow-overlap': false,
    'text-padding': 2,
  };
  const roadLabelPaint = {
    'text-color': '#f2f4f8',
    'text-halo-color': '#11151c',
    'text-halo-width': 1.5,
  };
  map.addLayer({
    id: 'road-labels',
    type: 'symbol',
    source: 'roads',
    minzoom: 14,
    filter: ['all', ['has', 'name'], ['!=', ['get', 'class'], 'service']] as unknown as any,
    layout: roadLabelLayout,
    paint: roadLabelPaint,
  });
  map.addLayer({
    id: 'road-service-labels',
    type: 'symbol',
    source: 'roads',
    minzoom: SERVICE_ROAD_MIN_ZOOM,
    filter: ['all', ['has', 'name'], ['==', ['get', 'class'], 'service']] as unknown as any,
    layout: roadLabelLayout,
    paint: roadLabelPaint,
  });

  map.addLayer({
    id: 'platform-fill',
    type: 'fill',
    source: 'platforms',
    filter: ['==', ['geometry-type'], 'Polygon'],
    paint: {
      'fill-color': '#40c9b0',
      'fill-opacity': ['case', ['==', ['get', 'routeDim'], true], 0.04, ['==', ['get', 'dim'], true], 0.12, 0.35],
    },
  });
  map.addLayer({
    id: 'platform-points',
    type: 'circle',
    source: 'platforms',
    filter: ['==', ['geometry-type'], 'Point'],
    paint: {
      'circle-radius': ['case', ['==', ['get', 'active'], true], 9, 5],
      'circle-color': ['case', ['==', ['get', 'active'], true], '#8cf5bd', '#40c9b0'],
      'circle-opacity': ['case',
        ['==', ['get', 'deleted'], true], 0.4,
        ['==', ['get', 'routeDim'], true], 0.07,
        ['==', ['get', 'offRoute'], true], 0.12,
        ['==', ['get', 'dim'], true], 0.55,
        1],
      'circle-stroke-color': ['case',
        ['==', ['get', 'deleted'], true], '#ff3b3b',
        ['==', ['get', 'active'], true], '#ffffff',
        '#0d1016'],
      'circle-stroke-width': ['case', ['==', ['get', 'active'], true], 3, 1.5],
    },
  });
  map.addLayer({
    id: 'platform-labels',
    type: 'symbol',
    source: 'platforms',
    filter: ['all',
      ['==', ['geometry-type'], 'Point'],
      ['==', ['get', 'active'], true]],
    layout: {
      'text-field': twoLineTextField(['get', 'name']) as any,
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      'text-offset': [0, 1.3],
      'text-anchor': 'top',
      'text-allow-overlap': true,
    },
    paint: {
      'text-color': '#a9f7d6',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.8,
    },
  });
  map.addLayer({
    id: 'platform-line',
    type: 'line',
    source: 'platforms',
    paint: {
      'line-color': ['case', ['==', ['get', 'active'], true], '#7ef0dc', '#40c9b0'],
      'line-width': ['case', ['==', ['get', 'active'], true], 4, 2.5],
      'line-opacity': ['case', ['==', ['get', 'routeDim'], true], 0.07, ['==', ['get', 'dim'], true], 0.25, 0.95],
    },
  });

  map.addLayer({
    id: 'current-road',
    type: 'line',
    source: 'current-road',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': '#7df9ff',
      'line-width': 9,
      'line-opacity': 0.9,
    },
  });
  map.addLayer({
    id: 'active-stop',
    type: 'circle',
    source: 'active-stop',
    layout: { visibility: 'none' },
    paint: {
      'circle-radius': 11,
      'circle-color': ['case', ['==', ['get', 'kind'], 'platform'], '#8cf5bd', '#ffd166'],
      'circle-opacity': 0.35,
      'circle-stroke-color': ['case', ['==', ['get', 'kind'], 'platform'], '#8cf5bd', '#ffd166'],
      'circle-stroke-width': 3,
    },
  });
  map.addLayer({
    id: 'reference-route-stops',
    type: 'circle',
    source: 'reference-route-stops',
    layout: { visibility: 'none' },
    paint: {
      'circle-radius': ['case', ['==', ['get', 'kind'], 'platform'], 8, 9],
      'circle-color': ['case', ['==', ['get', 'kind'], 'platform'], '#8cf5bd', '#ffd166'],
      'circle-opacity': 0.2,
      'circle-stroke-color': ['case', ['==', ['get', 'kind'], 'platform'], '#8cf5bd', '#ffd166'],
      'circle-stroke-width': 2.5,
    },
  });

  map.addLayer({
    id: 'new-stops-dot',
    type: 'circle',
    source: 'new-stops',
    paint: {
      'circle-radius': 7,
      'circle-color': '#c14dff',
      'circle-stroke-color': '#ffffff',
      'circle-stroke-width': 2.5,
    },
  });
  map.addLayer({
    id: 'new-stops-label',
    type: 'symbol',
    source: 'new-stops',
    layout: {
      'text-field': twoLineTextField(['get', 'label']) as any,
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      'text-offset': [0, -1.1],
      'text-anchor': 'bottom',
      'text-allow-overlap': true,
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.8,
    },
  });

  map.addLayer({
    id: 'new-platforms-dot',
    type: 'circle',
    source: 'new-platforms',
    paint: {
      'circle-radius': 7,
      'circle-color': '#ffa94d',
      'circle-stroke-color': '#ffffff',
      'circle-stroke-width': 2.5,
    },
  });

  map.addLayer({
    id: 'new-platforms-label',
    type: 'symbol',
    source: 'new-platforms',
    layout: {
      'text-field': twoLineTextField(['get', 'label']) as any,
      'text-font': ['Noto Sans Regular'],
      'text-size': 10,
      'text-offset': [0, 1.2],
      'text-anchor': 'top',
      'text-allow-overlap': true,
    },
    paint: {
      'text-color': '#ffd9b0',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.6,
    },
  });

  map.addLayer({
    id: 'stop-area-fill',
    type: 'fill',
    source: 'stop-area-outline',
    paint: {
      'fill-color': ['case',
        ['==', ['get', 'active'], true], '#ffe27a',
        ['==', ['get', 'kind'], 'new'], '#6ee7a8',
        ['==', ['get', 'kind'], 'pair'], '#9aa4b5',
        '#8fb8ff'],
      'fill-opacity': ['case', ['==', ['get', 'active'], true], 0.22, 0.05],
    },
  });
  const outline = (id: string, kind: string, color: string, width: number, dash: number[]): void => {
    map.addLayer({
      id,
      type: 'line',
      source: 'stop-area-outline',
      filter: ['==', ['get', 'kind'], kind],
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['case', ['==', ['get', 'active'], true], '#ffe27a', color] as unknown as any,
        'line-width': ['case', ['==', ['get', 'active'], true], 5, width],
        'line-opacity': ['case', ['==', ['get', 'active'], true], 1, 0.75],
        'line-dasharray': dash,
      },
    });
  };
  outline('stop-area-line-existing', 'existing', '#a9c9ff', 3.2, [3, 1.5]);
  outline('stop-area-line-new', 'new', '#8cf5bd', 3.4, [2, 1]);
  outline('stop-area-line-pair', 'pair', '#c3cbd8', 2.4, [1, 2]);

  map.addLayer({
    id: 'stop-area-label',
    type: 'symbol',
    source: 'stop-area-outline',
    minzoom: 16,
    filter: ['==', ['get', 'kind'], 'existing'],
    layout: {
      'text-field': ['get', 'name'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 10,
      'text-allow-overlap': true,
      'text-ignore-placement': true,
      'text-padding': 2,
    },
    paint: {
      'text-color': '#cfe0ff',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.6,
    },
  });

  map.addLayer({
    id: 'hover-road-casing',
    type: 'line',
    source: 'hover-road',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#0b1220', 'line-width': 17, 'line-opacity': 0.9 },
  });
  map.addLayer({
    id: 'hover-road',
    type: 'line',
    source: 'hover-road',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#7df9ff', 'line-width': 10, 'line-opacity': 1 },
  });
  map.addLayer({
    id: 'draft-route-casing',
    type: 'line',
    source: 'draft',
    layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: {
      'line-color': '#141414',
      'line-width': 19,
      'line-opacity': 0.95,
    },
  });
  map.addLayer({
    id: 'draft-route',
    type: 'line',
    source: 'draft',
    layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: {
      'line-color': '#ffd166',
      'line-width': 11,
      'line-dasharray': [2, 1.5],
      'line-opacity': 1,
    },
  });
  map.addLayer({
    id: 'draft-stop-ring-black',
    type: 'line',
    source: 'draft-stop-rings',
    layout: { visibility: 'none' },
    paint: {
      'line-color': '#111111',
      'line-width': 5,
      'line-opacity': 0.95,
    },
  });
  map.addLayer({
    id: 'draft-stop-ring-white',
    type: 'line',
    source: 'draft-stop-rings',
    layout: { visibility: 'none' },
    paint: {
      'line-color': '#ffffff',
      'line-width': 3,
      'line-dasharray': [2, 1.5],
    },
  });

  // Названия на всех масштабах, вплоть до планетарного: страны, регионы,
  // столицы и города из глобальных OSM-тайлов OpenFreeMap. Раньше слой
  // начинался только с zoom 3 и не показывал страны/столицы на масштабе планеты.
  const placeAnchor = map.getLayer('addresses') ? 'addresses' : undefined;
  // Подписи городов/стран из тайлов OpenFreeMap — на выбранном языке карты (name:<язык>, иначе name).
  const placeName = placeNameExpr();
  map.addLayer({
    id: 'place-country-labels',
    type: 'symbol',
    source: 'place-labels',
    'source-layer': 'place',
    maxzoom: 9,
    filter: ['match', ['get', 'class'], ['country', 'continent'], true, false] as unknown as any,
    layout: {
      'text-field': placeNameExpr(),
      'text-font': ['Noto Sans Bold'],
      'text-size': ['interpolate', ['linear'], ['zoom'],
        0, 11,
        1, 12,
        2, 13,
        3, 15,
        5, 17,
        8, 21] as unknown as any,
      'text-max-width': 6.5,
      'text-padding': 6,
      'text-allow-overlap': false,
      'text-optional': true,
      'symbol-sort-key': ['coalesce', ['get', 'rank'], 10] as unknown as any,
    },
    paint: {
      'text-color': '#ffe9b8',
      'text-halo-color': '#0b1320',
      'text-halo-width': 2,
      'text-halo-blur': 0.6,
      'text-opacity': 0.96,
    },
  }, placeAnchor);
  map.addLayer({
    id: 'place-state-labels',
    type: 'symbol',
    source: 'place-labels',
    'source-layer': 'place',
    minzoom: 3,
    maxzoom: 9,
    filter: ['==', ['get', 'class'], 'state'] as unknown as any,
    layout: {
      'text-field': placeNameExpr(),
      'text-font': ['Noto Sans Italic'],
      'text-size': ['interpolate', ['linear'], ['zoom'],
        3, 9,
        5, 11,
        8, 14] as unknown as any,
      'text-transform': 'uppercase',
      'text-letter-spacing': 0.15,
      'text-max-width': 9,
      'text-padding': 5,
      'text-allow-overlap': false,
      'text-optional': true,
      'symbol-sort-key': ['coalesce', ['get', 'rank'], 10] as unknown as any,
    },
    paint: {
      'text-color': '#dbe7ff',
      'text-halo-color': '#0b1320',
      'text-halo-width': 1.8,
      'text-halo-blur': 0.5,
      'text-opacity': 0.94,
    },
  }, placeAnchor);
  map.addLayer({
    id: 'place-city-capital-labels',
    type: 'symbol',
    source: 'place-labels',
    'source-layer': 'place',
    minzoom: 1,
    maxzoom: 11,
    filter: ['all',
      ['==', ['get', 'class'], 'city'],
      ['==', ['to-number', ['coalesce', ['get', 'capital'], 0]], 2],
    ] as unknown as any,
    layout: {
      'text-field': placeNameExpr(),
      'text-font': ['Noto Sans Bold'],
      'text-size': ['interpolate', ['linear'], ['zoom'],
        1, 10,
        2, 11,
        3, 12,
        5, 14,
        8, 17,
        10, 19] as unknown as any,
      'text-max-width': 8,
      'text-padding': 4,
      'text-allow-overlap': false,
      'text-optional': true,
      'symbol-sort-key': ['coalesce', ['get', 'rank'], 10] as unknown as any,
    },
    paint: {
      'text-color': '#f4f8ff',
      'text-halo-color': '#0d1624',
      'text-halo-width': 1.9,
      'text-halo-blur': 0.5,
      'text-opacity': 0.96,
    },
  }, placeAnchor);
  map.addLayer({
    id: 'place-city-labels',
    type: 'symbol',
    source: 'place-labels',
    'source-layer': 'place',
    minzoom: 2,
    maxzoom: 12,
    filter: ['all',
      ['==', ['get', 'class'], 'city'],
      ['!=', ['to-number', ['coalesce', ['get', 'capital'], 0]], 2],
    ] as unknown as any,
    layout: {
      'text-field': placeNameExpr(),
      'text-font': ['Noto Sans Regular'],
      'text-size': ['interpolate', ['linear'], ['zoom'],
        2, 9,
        4, 11,
        8, 14,
        11, 18] as unknown as any,
      'text-max-width': 8,
      'text-padding': 4,
      'text-allow-overlap': false,
      'text-optional': true,
      'symbol-sort-key': ['coalesce', ['get', 'rank'], 10] as unknown as any,
    },
    paint: {
      'text-color': '#f4f8ff',
      'text-halo-color': '#0d1624',
      'text-halo-width': 1.8,
      'text-halo-blur': 0.5,
      'text-opacity': 0.96,
    },
  }, placeAnchor);
  map.addLayer({
    id: 'place-town-village-labels',
    type: 'symbol',
    source: 'place-labels',
    'source-layer': 'place',
    minzoom: 5,
    maxzoom: 12,
    filter: ['match', ['get', 'class'], ['town', 'village', 'hamlet'], true, false] as unknown as any,
    layout: {
      'text-field': placeNameExpr(),
      'text-font': ['Noto Sans Regular'],
      'text-size': ['interpolate', ['linear'], ['zoom'],
        5, ['match', ['get', 'class'], 'town', 10, 'village', 8, 'hamlet', 7, 8],
        8, ['match', ['get', 'class'], 'town', 12, 'village', 10, 'hamlet', 9, 10],
        12, ['match', ['get', 'class'], 'town', 16, 'village', 13, 'hamlet', 11, 12]] as unknown as any,
      'text-max-width': 8,
      'text-padding': 4,
      'text-allow-overlap': false,
      'text-optional': true,
      'symbol-sort-key': ['coalesce', ['get', 'rank'], 10] as unknown as any,
    },
    paint: {
      'text-color': '#f4f8ff',
      'text-halo-color': '#0d1624',
      'text-halo-width': 1.8,
      'text-halo-blur': 0.5,
      'text-opacity': 0.96,
    },
  }, placeAnchor);
  map.addLayer({
    id: 'road-vertices',
    type: 'circle',
    source: 'road-vertices',
    minzoom: 13,
    layout: { visibility: 'none' },
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 2, 17, 3.5],
      'circle-color': ['case', ['==', ['get', 'legacy'], 1], '#ff9f43', '#ffd45c'] as unknown as any,
      'circle-stroke-color': '#11151c',
      'circle-stroke-width': 1,
      'circle-opacity': 0.75,
    },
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
      'text-field': ['case',
        ['==', ['get', 'street'], ''],
        ['get', 'housenumber'],
        ['concat', ['get', 'street'], '\n', ['get', 'housenumber']]],
      'text-font': ['Noto Sans Regular'],
      'text-size': 10,
      'text-line-height': 1.0,
      'text-offset': [0, -0.15],
      'text-anchor': 'bottom',
      'text-allow-overlap': false,
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.7,
    },
  });

  map.addLayer({
    id: 'stops',
    type: 'circle',
    source: 'stops',
    paint: {
      'circle-radius': ['case',
        ['==', ['get', 'selected'], true], 9,
        ['==', ['get', 'kind'], 'stop_position'], 6, 5],
      'circle-color': ['case',
        ['==', ['get', 'deleted'], true], '#7a7f8c',
        ['==', ['get', 'selected'], true], '#ffe27a',
        ['==', ['get', 'kind'], 'stop_position'], '#ff4d5e',
        '#ffb02e'],
      'circle-opacity': ['case',
        ['==', ['get', 'deleted'], true], 0.45,
        ['==', ['get', 'routeDim'], true], 0.07,
        ['==', ['get', 'offRoute'], true], 0.12,
        ['==', ['get', 'dim'], true], 0.55,
        1],
      'circle-stroke-color': ['case', ['==', ['get', 'deleted'], true], '#ff3b3b', ['==', ['get', 'selected'], true], '#ffe27a', '#5a2d82'],
      'circle-stroke-width': ['case', ['==', ['get', 'selected'], true], 3, 2],
    },
  });
  map.addLayer({
    id: 'stop-labels',
    type: 'symbol',
    source: 'stops',
    minzoom: 15,
    layout: {
      'text-field': twoLineTextField(['coalesce', ['get', 'name'], ['get', 'ref'], '']) as any,
      'text-font': ['Noto Sans Regular'],
      'text-size': 13,
      'text-offset': [0, 1.2],
      'text-anchor': 'top',
      'text-allow-overlap': false,
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.5,
      'text-opacity': ['case', ['==', ['get', 'routeDim'], true], 0.12, 0.96] as unknown as any,
    },
  });

  // Входы в метро (railway=subway_entrance): цветная точка по colour линии, «М» и название с номером входа.
  // Входы в метро видны только начиная с zoom 18 и плавно проявляются к 18.5.
  const entranceFade = ['interpolate', ['linear'], ['zoom'], 18, 0, 18.5, 1] as unknown as any;
  map.addLayer({
    id: 'subway-entrance-dots',
    type: 'circle',
    source: 'subway-entrances',
    minzoom: 18,
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 18, 8, 20, 10.5] as unknown as any,
      'circle-color': ['get', 'color'],
      'circle-opacity': ['interpolate', ['linear'], ['zoom'], 18, 0, 18.5, 0.95] as unknown as any,
      'circle-stroke-color': '#ffffff',
      'circle-stroke-width': 1.8,
      'circle-stroke-opacity': ['interpolate', ['linear'], ['zoom'], 18, 0, 18.5, 0.95] as unknown as any,
    },
  });
  map.addLayer({
    id: 'subway-entrance-m',
    type: 'symbol',
    source: 'subway-entrances',
    minzoom: 18,
    layout: {
      'icon-image': 'subway-entrance-icon',
      'icon-size': ['interpolate', ['linear'], ['zoom'], 18, 0.6, 20, 0.75] as unknown as any,
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
    },
    paint: {
      'icon-opacity': entranceFade,
    },
  });
  map.addLayer({
    id: 'subway-entrance-labels',
    type: 'symbol',
    source: 'subway-entrances',
    minzoom: 18,
    layout: {
      'text-field': ['get', 'label'],
      'text-font': ['Noto Sans Regular'],
      'text-size': ['interpolate', ['linear'], ['zoom'], 18, 11, 20, 12.5] as unknown as any,
      'text-offset': [0, 1.25],
      'text-anchor': 'top',
      'text-max-width': 9,
      'text-allow-overlap': false,
      'text-padding': 2,
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': '#11151c',
      'text-halo-width': 1.6,
      'text-opacity': entranceFade,
    },
  });

  map.addLayer({
    id: 'start-marker',
    type: 'circle',
    source: 'start',
    paint: {
      'circle-radius': 9,
      'circle-color': '#7aa7ff',
      'circle-stroke-color': '#ffffff',
      'circle-stroke-width': 3,
    },
  });
  map.addLayer({
    id: 'start-label',
    type: 'symbol',
    source: 'start',
    layout: {
      'text-field': ['get', 'label'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      'text-offset': [0, 1.2],
      'text-anchor': 'top',
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': '#11151c',
      'text-halo-width': 2,
    },
  });

  map.addLayer({
    id: 'bus-3d',
    type: 'fill-extrusion',
    source: 'bus',
    paint: {
      'fill-extrusion-color': ['coalesce', ['get', 'color'], '#f2c14b'],
      'fill-extrusion-height': 3,
      'fill-extrusion-base': 0,
      'fill-extrusion-opacity': 0.95,
    },
  });

  map.addLayer({
    id: 'junction-arrows',
    type: 'symbol',
    source: 'junction-arrows',
    layout: {
      'text-field': ['get', 'label'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 15,
      'text-allow-overlap': true,
      'text-ignore-placement': true,
      'text-padding': 2,
    },
    paint: {
      'text-color': '#ffe08a',
      'text-halo-color': '#11151c',
      'text-halo-width': 2.5,
    },
  });

  map.addLayer({
    id: 'route-direction-arrows',
    type: 'symbol',
    source: 'route-direction-arrows',
    layout: {
      'icon-image': 'route-direction-arrow',
      'icon-size': ['interpolate', ['linear'], ['zoom'], 15, 0.5, 17, 0.72, 19, 0.92, 21, 1.02] as unknown as any,
      'icon-rotate': ['get', 'bearing'],
      'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
      'symbol-placement': 'point',
    },
    paint: {
      'icon-opacity': 0.98,
    },
  });

  map.addLayer({
    id: 'route-hit',
    type: 'line',
    source: 'route-hit',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': '#000000',
      'line-width': 16,
      'line-opacity': 0.01,
    },
  });

  map.addLayer({
    id: 'route-labels',
    type: 'symbol',
    source: 'route-labels',
    layout: {
      'text-field': ['get', 'label'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      'text-allow-overlap': false,
      'text-padding': 3,
    },
    paint: {
      'text-color': '#ffffff',
      'text-halo-color': '#11151c',
      'text-halo-width': 2,
    },
  });

}

/** Замкнутые кольца из кусков way (мультиполигон-здание). */
function stitchClosedRings(chains: LonLat[][]): LonLat[][] {
  const pending = chains.filter((c) => c.length >= 2).map((c) => c.map((p) => [p[0], p[1]] as LonLat));
  const rings: LonLat[][] = [];
  while (pending.length > 0) {
    const ring = pending.shift()!;
    for (let guard = 0; guard < 2000; guard++) {
      const last = ring[ring.length - 1];
      const first = ring[0];
      if (last[0] === first[0] && last[1] === first[1]) break;
      const idx = pending.findIndex((c) => {
        const a = c[0];
        const b = c[c.length - 1];
        return (a[0] === last[0] && a[1] === last[1]) || (b[0] === last[0] && b[1] === last[1]);
      });
      if (idx < 0) break;
      const next = pending.splice(idx, 1)[0];
      if (next[0][0] !== last[0] || next[0][1] !== last[1]) next.reverse();
      for (let i = 1; i < next.length; i++) ring.push(next[i]);
    }
    if (ring.length >= 4) rings.push(ring);
  }
  return rings;
}

/** Точка внутри кольца (для «дырок» мультиполигона). */
function pointInRing(lon: number, lat: number, ring: LonLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function ringCenter(ring: LonLat[]): LonLat | null {
  let lon = 0;
  let lat = 0;
  let n = 0;
  for (const pt of ring) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    lon += pt[0];
    lat += pt[1];
    n++;
  }
  return n > 0 ? [lon / n, lat / n] : null;
}

const SUBWAY_COLOURS: Record<string, string> = {
  red: '#e53935', darkred: '#b71c1c', blue: '#1e88e5', darkblue: '#1565c0', lightblue: '#4fc3f7',
  green: '#43a047', darkgreen: '#2e7d32', lightgreen: '#7cb342', yellow: '#fdd835', orange: '#fb8c00',
  brown: '#6d4c41', purple: '#8e24aa', violet: '#8e24aa', pink: '#ec407a', grey: '#757575',
  gray: '#9e9e9e', black: '#212121', white: '#f5f5f5', turquoise: '#00acc1', cyan: '#00acc1', magenta: '#d81b60',
  maroon: '#8e24aa', navy: '#1a237e', lime: '#7cb342', olive: '#827717',
};
function subwayEntranceColor(raw: string | undefined): string {
  const first = (raw ?? '').split(';')[0].trim().toLowerCase();
  if (!first) return '#d32f2f';
  if (/^#[0-9a-f]{3}([0-9a-f]{3})?$/.test(first)) return first;
  return SUBWAY_COLOURS[first] ?? SUBWAY_COLOURS[first.replace(/[\s_-]+/g, '')] ?? '#d32f2f';
}
function subwayEntranceLabel(name: string, ref: string): string {
  const n = name.trim();
  const r = ref.trim();
  if (n && r) return n + ' · ' + r;
  if (n) return n;
  return r ? 'Вход ' + r : 'Метро';
}

export interface DataEdits {
  hidden?: Set<number>;
  routeStops?: Set<number> | null;
  /** Пути-платформы выбранного маршрута (type=way, role=platform). */
  routePlatformWays?: Set<number> | null;
  /** В обзоре выбран конкретный маршрут: чужие маршруты и их остановки сильно приглушаются. */
  routeFocus?: boolean;
  moved?: Map<number, { lat: number; lon: number }>;
  selected?: number | null;
  selectedPlatform?: { type: 'node' | 'way'; id: number } | null;
}

function landKindForTags(tags: Record<string, string>): 'water' | 'green' | 'pitch' | 'urban' | null {
  const natural = tags.natural ?? '';
  const water = tags.water ?? '';
  const landuse = tags.landuse ?? '';
  const leisure = tags.leisure ?? '';
  if (natural === 'water' || water || landuse === 'reservoir' || tags.waterway === 'riverbank') return 'water';
  if (leisure === 'pitch' || leisure === 'stadium') return 'pitch';
  if (leisure === 'park' || leisure === 'garden' || leisure === 'nature_reserve' || leisure === 'recreation_ground'
    || leisure === 'village_green' || leisure === 'common' || leisure === 'golf_course'
    || landuse === 'grass' || landuse === 'forest' || landuse === 'meadow' || landuse === 'recreation_ground'
    || landuse === 'village_green' || landuse === 'cemetery' || landuse === 'orchard' || landuse === 'allotments'
    || natural === 'wood' || natural === 'scrub' || natural === 'grassland' || natural === 'wetland' || natural === 'heath') return 'green';
  if (landuse === 'residential' || landuse === 'commercial' || landuse === 'industrial' || landuse === 'retail'
    || landuse === 'construction' || landuse === 'military') return 'urban';
  return null;
}

/**
 * Детали подложки в простом режиме: дома — только залитыми площадками без ярких
 * контуров (на спутнике скрыты, кроме режима «Остановки»), адреса — только в
 * режиме «Остановки». В Pro режиме ничего не меняет: там работают чипы слоёв.
 */
export function applyMapDetailStyle(
  map: MapLibreMap,
  options: { simple: boolean; stopsMode: boolean; drawing?: boolean; vector: boolean; topo?: boolean },
): void {
  if ((map as unknown as { is2D?: boolean }).is2D) {
    (map as unknown as { setDetailStyle(o: { simple: boolean; stopsMode: boolean; drawing?: boolean; vector: boolean; topo: boolean }): void }).setDetailStyle({
      simple: options.simple, stopsMode: options.stopsMode, drawing: !!options.drawing,
      vector: options.vector, topo: !!options.topo,
    });
    return;
  }
  const setVis = (id: string, visible: boolean): void => {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
  };
  if (options.topo) {
    // «Топокарта»: меньше фильтров объектов — показываем дороги, тропы, дома и адреса
    // независимо от простого/Pro режима (фильтры маршрутов остаются как есть).
    for (const level of LINEAR_LEVELS) {
      for (const prefix of ['road-casing-', 'roads-', 'road-service-casing-', 'road-service-', 'rail-casing-', 'rail-', 'pedestrian-casing-', 'pedestrian-paths-', 'pedestrian-dashed-']) {
        setVis(prefix + level, true);
      }
    }
    for (const id of WIDE_ROAD_ONLY_LAYERS) setVis(id, wideRoadsEnabled && roadsGroupVisible);
    for (const id of ['road-oneway-arrows', 'road-labels', 'road-service-labels', 'addresses', 'address-labels']) {
      setVis(id, true);
    }
    // В простом режиме — только залитые фундаменты без контуров, даже в «Топокарте».
    setVis('buildings-fill', options.simple ? true : buildingsFlatVisible());
    setVis('buildings-line', options.simple ? false : buildingsFlatVisible());
    if (map.getLayer('buildings-fill')) {
      map.setPaintProperty('buildings-fill', 'fill-color', '#ead5ae');
      map.setPaintProperty('buildings-fill', 'fill-opacity', 0.92);
    }
    if (map.getLayer('buildings-line')) {
      map.setPaintProperty('buildings-line', 'line-color', '#5a4630');
      map.setPaintProperty('buildings-line', 'line-width', 1.1);
      map.setPaintProperty('buildings-line', 'line-opacity', 0.85);
    }
    map.triggerRepaint();
    return;
  }
  if (!options.simple) return;
  // Простой режим — фиксированный набор: залитые фундаменты домов без контуров
  // и номера домов видны всегда, независимо от чипов Pro-режима.
  setVis('addresses', true);
  setVis('address-labels', true);
  setVis('buildings-fill', true);
  setVis('buildings-line', false);
  if (options.vector) {
    if (map.getLayer('buildings-fill')) {
      map.setPaintProperty('buildings-fill', 'fill-color', '#2a3548');
      map.setPaintProperty('buildings-fill', 'fill-opacity', 0.92);
    }
  } else {
    // Спутник / растровый OSM: полупрозрачные светлые фундаменты, чтобы читались номера домов.
    if (map.getLayer('buildings-fill')) {
      map.setPaintProperty('buildings-fill', 'fill-color', '#f1ead8');
      map.setPaintProperty('buildings-fill', 'fill-opacity', options.stopsMode || options.drawing ? 0.18 : 0.24);
    }
  }
  map.triggerRepaint();
}

/** Показать/скрыть узлы дорог для Pro-редактора точек. */
export function setRoadVerticesVisible(map: MapLibreMap, visible: boolean): void {
  if ((map as unknown as { is2D?: boolean }).is2D) {
    (map as unknown as { setRoadVerticesVisible(v: boolean): void }).setRoadVerticesVisible(visible);
    return;
  }
  if (map.getLayer('road-vertices')) {
    map.setLayoutProperty('road-vertices', 'visibility', visible ? 'visible' : 'none');
  }
}

/** Переключить подложку: спутник Esri, растровая карта OSM или векторная из загруженных данных OSM. */
export function setBasemapMode(map: MapLibreMap, mode: 'satellite' | 'vector' | 'osm' | 'topo'): void {
  if ((map as unknown as { is2D?: boolean }).is2D) {
    (map as unknown as { setBasemap(m: 'satellite' | 'vector' | 'osm' | 'topo'): void }).setBasemap(mode);
    return;
  }
  const setVis = (id: string, visible: boolean): void => {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
  };
  const topo = mode === 'topo';
  const vector = mode === 'vector' || topo;
  setVis('satellite', mode === 'satellite');
  setVis('osm-raster', mode === 'osm');
  setVis('vector-bg', vector);
  setVis('vector-land', vector);
  setVis('global-water', vector);
  setVis('global-boundary', vector);
  applyTopoPaint(map, topo);
  // Фон векторной и топографической подложки всегда непрозрачный: в пустых местах
  // (вне загруженных полигонов/тайлов) не должно просвечивать небо.
  if (map.getLayer('vector-bg')) {
    try { map.setPaintProperty('vector-bg', 'background-opacity', 1); } catch { /* ignore */ }
  }
  if (!topo) {
    if (map.getLayer('buildings-fill')) {
      map.setPaintProperty('buildings-fill', 'fill-color', mode === 'vector' ? '#2a3548' : '#d7d2c4');
      map.setPaintProperty('buildings-fill', 'fill-opacity', mode === 'vector' ? 0.92 : 0.12);
    }
    if (map.getLayer('buildings-line')) {
      map.setPaintProperty('buildings-line', 'line-color', mode === 'vector' ? '#5b73a0' : '#ffcf6a');
      map.setPaintProperty('buildings-line', 'line-width', mode === 'vector' ? 1.1 : 1.7);
      map.setPaintProperty('buildings-line', 'line-opacity', mode === 'vector' ? 0.9 : 0.95);
    }
  }
  map.triggerRepaint();
}

/** Рельсовые пути (те же, что рисует слой rail). */
const RAIL_LINE_CLASSES = new Set(['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge']);

/** Уровень для 3D-высоты: layer>0 или bridge=yes → этаж; тоннели и подземные не поднимаем. */
function wayElevation3DLevel(tags: Record<string, string>): number {
  const raw = (tags.layer ?? '').trim().replace(',', '.');
  if (raw !== '' && Number.isFinite(Number(raw))) {
    const value = Math.round(Number(raw));
    return value > 0 ? Math.min(5, value) : 0;
  }
  const bridge = (tags.bridge ?? '').trim().toLowerCase();
  if (bridge && bridge !== 'no') return 1;
  return 0;
}

function elevatedKindOfWay(way: OsmWay): ElevatedKind | null {
  const highway = way.tags.highway;
  if (highway && ROAD_CLASSES.includes(highway)) return 'road';
  if (highway && PEDESTRIAN_CLASSES[highway]) return 'pedestrian';
  if (way.tags.railway && RAIL_LINE_CLASSES.has(way.tags.railway)) return 'rail';
  return null;
}

function roadWidthForClass(highway: string): number {
  return highway === 'motorway' || highway === 'trunk' ? 6
    : highway === 'motorway_link' || highway === 'trunk_link' ? 5
      : highway === 'primary' ? 5
        : highway === 'primary_link' ? 4.5
          : highway === 'secondary' ? 4.5
            : highway === 'secondary_link' ? 4
              : highway === 'tertiary' ? 4
                : highway === 'tertiary_link' ? 3.5
                  : highway === 'residential' ? 3.2
                    : 2.5;
}

function roadColorForClass(highway: string): string {
  if (highway === 'motorway') return '#f2b34b';
  if (highway === 'trunk') return '#f2c14b';
  if (highway === 'primary') return '#f0d060';
  if (highway === 'secondary') return '#e8e8e8';
  if (highway === 'tertiary') return '#d8dde6';
  return '#b9c0cc';
}

/** Единый средний цвет полотна всех дорожных мостов: перекрытия и повороты не дают контрастных швов. */
function bridgeRoadColorForClass(_highway: string, topo: boolean): string {
  return topo ? '#ead4a4' : '#464c55';
}

function pedestrianColorForClass(highway: string): string {
  switch (highway) {
    case 'footway': return '#9fe8ff';
    case 'pedestrian': return '#ffd166';
    case 'cycleway': return '#78e08f';
    case 'bridleway': return '#d9b38c';
    case 'steps': return '#ffb86b';
    case 'path': return '#c8f7c5';
    case 'track': return '#d8c08f';
    case 'corridor': return '#d7dfe9';
    default: return '#b8c4d4';
  }
}

function orient2D(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsCross2D(a: LonLat, b: LonLat, c: LonLat, d: LonLat): boolean {
  const o1 = orient2D(a[0], a[1], b[0], b[1], c[0], c[1]);
  const o2 = orient2D(a[0], a[1], b[0], b[1], d[0], d[1]);
  const o3 = orient2D(c[0], c[1], d[0], d[1], a[0], a[1]);
  const o4 = orient2D(c[0], c[1], d[0], d[1], b[0], b[1]);
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
}

function polylinesCross2D(a: LonLat[], b: LonLat[]): boolean {
  if (a.length < 2 || b.length < 2) return false;
  let aMinX = Infinity; let aMaxX = -Infinity; let aMinY = Infinity; let aMaxY = -Infinity;
  for (const p of a) { if (p[0] < aMinX) aMinX = p[0]; if (p[0] > aMaxX) aMaxX = p[0]; if (p[1] < aMinY) aMinY = p[1]; if (p[1] > aMaxY) aMaxY = p[1]; }
  let bMinX = Infinity; let bMaxX = -Infinity; let bMinY = Infinity; let bMaxY = -Infinity;
  for (const p of b) { if (p[0] < bMinX) bMinX = p[0]; if (p[0] > bMaxX) bMaxX = p[0]; if (p[1] < bMinY) bMinY = p[1]; if (p[1] > bMaxY) bMaxY = p[1]; }
  if (aMaxX < bMinX || bMaxX < aMinX || aMaxY < bMinY || bMaxY < aMinY) return false;
  for (let i = 1; i < a.length; i++) {
    for (let j = 1; j < b.length; j++) {
      if (segmentsCross2D(a[i - 1], a[i], b[j - 1], b[j])) return true;
    }
  }
  return false;
}

interface ElevatedWayInfo { way: OsmWay; kind: ElevatedKind; level: number; }

/**
 * Собирает объёмные линии мостов/эстакад (дороги, пешеходные пути, рельсы) по OSM layer:
 * level 1 — 6 м, каждый следующий уровень выше; подъём и спуск — плавные рампы.
 * Если надземная дорога пересекает надземную ж/д с тем же layer (оба моста над рекой),
 * дорога считается уровнем выше (road.level + 1), чтобы проходить над поездом.
 */
function buildElevatedBridgeLines(data: OsmData): { lines: ElevatedBridgeLine[]; elevatedWayIds: Set<number> } {
  const infos: ElevatedWayInfo[] = [];
  const railInfos: ElevatedWayInfo[] = [];
  for (const way of data.ways.values()) {
    const kind = elevatedKindOfWay(way);
    if (!kind) continue;
    const level = wayElevation3DLevel(way.tags);
    if (level <= 0) continue;
    const info: ElevatedWayInfo = { way, kind, level };
    infos.push(info);
    if (kind === 'rail') railInfos.push(info);
  }
  const elevatedWayIds = new Set<number>();
  for (const info of infos) elevatedWayIds.add(info.way.id);
  if (infos.length === 0) return { lines: [], elevatedWayIds };

  const coordCache = new Map<number, LonLat[]>();
  const coordsOf = (way: OsmWay): LonLat[] => {
    let cached = coordCache.get(way.id);
    if (!cached) { cached = wayCoords(way, data); coordCache.set(way.id, cached); }
    return cached;
  };

  // Конфликт одинаковых уровней: автомобильная дорога поверх железной дороги.
  const roadInfos = infos.filter((info) => info.kind === 'road');
  if (railInfos.length > 0 && roadInfos.length > 0) {
    for (let pass = 0; pass < 4; pass++) {
      let bumped = false;
      for (const road of roadInfos) {
        for (const rail of railInfos) {
          if (rail.level !== road.level) continue;
          if (polylinesCross2D(coordsOf(road.way), coordsOf(rail.way))) {
            road.level = rail.level + 1;
            bumped = true;
          }
        }
      }
      if (!bumped) break;
    }
  }

  // Связность: узел → примыкающие линейные way (для рампов на подходах к мосту).
  const kindCache = new Map<number, ElevatedKind | null>();
  const kindOf = (way: OsmWay): ElevatedKind | null => {
    if (kindCache.has(way.id)) return kindCache.get(way.id) ?? null;
    const kind = elevatedKindOfWay(way);
    kindCache.set(way.id, kind);
    return kind;
  };
  const nodeWays = new Map<number, number[]>();
  for (const way of data.ways.values()) {
    const kind = kindOf(way);
    if (!kind) continue;
    for (const nodeId of way.nodes) {
      let list = nodeWays.get(nodeId);
      if (!list) { list = []; nodeWays.set(nodeId, list); }
      list.push(way.id);
    }
  }
  const coordOfNode = (nodeId: number): LonLat | null => {
    const node = data.nodes.get(nodeId);
    return node ? [node.lon, node.lat] : null;
  };
  const nextNodeIndex = (way: OsmWay, idx: number, dir: 1 | -1): number => {
    const len = way.nodes.length;
    if (len < 2) return -1;
    const closed = way.nodes[0] === way.nodes[len - 1];
    const last = closed ? len - 2 : len - 1;
    if (idx > last) return -1;
    if (dir > 0) return idx < last ? idx + 1 : (closed && idx === last ? 0 : -1);
    return idx > 0 ? idx - 1 : (closed && idx === 0 ? last : -1);
  };

  const RAMP_TARGET = BRIDGE_RAMP_METERS + 6;
  /** Продолжение линии от узла моста наружу по обычным (не мостовым) way — для плавного рампa. */
  const collectApproach = (nodeId: number, fromCoord: LonLat, towardCoord: LonLat, kind: ElevatedKind, bridgeWayId: number): LonLat[] => {
    const result: LonLat[] = [fromCoord];
    const used = new Set<number>([bridgeWayId]);
    let currentNode = nodeId;
    let total = 0;
    const latScale = Math.cos((fromCoord[1] * Math.PI) / 180);
    while (total < RAMP_TARGET) {
      const prev = result[result.length - 1];
      const before = result.length >= 2 ? result[result.length - 2] : towardCoord;
      let dx = (prev[0] - before[0]) * latScale;
      let dy = prev[1] - before[1];
      const dl = Math.hypot(dx, dy);
      if (dl < 1e-12) break;
      dx /= dl; dy /= dl;
      let best: { way: OsmWay; idx: number; dir: 1 | -1; score: number } | null = null;
      for (const wayId of nodeWays.get(currentNode) ?? []) {
        if (used.has(wayId)) continue;
        const way = data.ways.get(wayId);
        if (!way || kindOf(way) !== kind || wayElevation3DLevel(way.tags) > 0) continue;
        const idx = way.nodes.indexOf(currentNode);
        if (idx < 0) continue;
        for (const dir of [1, -1] as const) {
          const ni = nextNodeIndex(way, idx, dir);
          if (ni < 0) continue;
          const np = coordOfNode(way.nodes[ni]);
          if (!np) continue;
          let vx = (np[0] - prev[0]) * latScale;
          let vy = np[1] - prev[1];
          const vl = Math.hypot(vx, vy);
          if (vl < 1e-9) continue;
          vx /= vl; vy /= vl;
          const score = vx * dx + vy * dy;
          if (score <= 0.15) continue;
          if (!best || score > best.score) best = { way, idx, dir, score };
        }
      }
      if (!best) break;
      const { way, dir } = best;
      used.add(way.id);
      let idx = best.idx;
      let lastNodeId = way.nodes[idx];
      let moved = false;
      while (total < RAMP_TARGET) {
        const ni = nextNodeIndex(way, idx, dir);
        if (ni < 0 || ni === best.idx) break;
        const np = coordOfNode(way.nodes[ni]);
        if (!np) break;
        const seg = distanceMeters(result[result.length - 1], np);
        result.push(np);
        total += seg;
        idx = ni;
        lastNodeId = way.nodes[ni];
        moved = true;
      }
      if (!moved) break;
      currentNode = lastNodeId;
    }
    return result;
  };

  const lines: ElevatedBridgeLine[] = [];
  for (const info of infos) {
    const way = info.way;
    const coords = coordsOf(way);
    const n = coords.length;
    if (n < 2) continue;
    const closed = way.nodes[0] === way.nodes[way.nodes.length - 1] || (n >= 3 && distanceMeters(coords[0], coords[n - 1]) < 1);
    let chainCoords: LonLat[];
    let chainLevels: number[];
    if (closed) {
      chainCoords = coords;
      chainLevels = new Array(n - 1).fill(info.level);
    } else {
      const startNode = way.nodes[0];
      const endNode = way.nodes[way.nodes.length - 1];
      const startOut = startNode !== undefined ? collectApproach(startNode, coords[0], coords[1], info.kind, way.id) : [coords[0]];
      const endOut = endNode !== undefined ? collectApproach(endNode, coords[n - 1], coords[n - 2], info.kind, way.id) : [coords[n - 1]];
      const startPrep = startOut.slice(1).reverse();
      const endAppend = endOut.slice(1);
      chainCoords = [...startPrep, ...coords, ...endAppend];
      chainLevels = [
        ...new Array(startPrep.length).fill(0),
        ...new Array(n - 1).fill(info.level),
        ...new Array(endAppend.length).fill(0),
      ];
    }
    const elevated = elevateRouteLine(chainCoords, chainLevels);
    let i0 = -1; let i1 = -1;
    for (let i = 0; i < elevated.elevations.length; i++) {
      if (elevated.elevations[i] > 1e-4) {
        if (i0 < 0) i0 = i;
        i1 = i;
      }
    }
    if (i0 < 0) continue;
    const from = Math.max(0, i0 - 1);
    const to = Math.min(elevated.coords.length - 1, i1 + 1);
    const lineCoords = elevated.coords.slice(from, to + 1);
    const lineElevations = elevated.elevations.slice(from, to + 1);
    if (lineCoords.length < 2) continue;

    let widthPx: number;
    let color: string;
    let casingColor: string;
    let casingWidthPx: number;
    let casingOpacity: number;
    let opacity: number;
    let minzoom: number | undefined;
    let widthM: number | undefined;
    let centerMarking: 'none' | 'single' | 'double' | undefined;
    let centerOffsetM: number | undefined;
    let dashedOffsetsM: number[] | undefined;
    let edgeLine: boolean | undefined;
    let markingColor: string | undefined;
    if (info.kind === 'road') {
      const highway = way.tags.highway ?? '';
      const profile = roadProfileForWay(way.tags);
      const topo = lastTopoPaint;
      const w = roadWidthForClass(highway);
      widthPx = 0;
      casingWidthPx = 0;
      widthM = profile.widthM;
      centerMarking = profile.centerMarking;
      centerOffsetM = profile.centerOffsetM;
      dashedOffsetsM = profile.dashedOffsetsM;
      edgeLine = highway !== 'service';
      markingColor = topo ? '#6b5138' : '#ededed';
      color = bridgeRoadColorForClass(highway, topo);
      casingColor = color;
      casingOpacity = 1;
      opacity = 0.97;
      minzoom = highway === 'service' ? SERVICE_ROAD_MIN_ZOOM : undefined;
      void w;
    } else if (info.kind === 'pedestrian') {
      const highway = way.tags.highway ?? '';
      const spec = PEDESTRIAN_CLASSES[highway] ?? { width: 1.05, dashed: true };
      widthPx = spec.width * 1.6;
      casingWidthPx = spec.width * 1.55 + 1.3;
      color = pedestrianColorForClass(highway);
      casingColor = '#0b0e13';
      casingOpacity = 0.5;
      opacity = 0.95;
      minzoom = undefined;
    } else {
      widthPx = 3.5;
      casingWidthPx = 6;
      color = '#7df9ff';
      casingColor = '#0b0e13';
      casingOpacity = 0.85;
      opacity = 0.95;
      minzoom = undefined;
    }
    lines.push({
      id: info.kind + ':' + way.id,
      kind: info.kind,
      coords: lineCoords,
      elevations: lineElevations,
      widthPx, color, casingColor, casingWidthPx, casingOpacity, opacity, minzoom,
      widthM, centerMarking, centerOffsetM, dashedOffsetsM, edgeLine, markingColor,
    });
  }
  return { lines, elevatedWayIds };
}

let bridgeLinesSink: ((lines: ElevatedBridgeLine[]) => void) | null = null;
/** Получатель объёмных линий мостов/эстакад (3D-слой Bridges3DLayer). В 2D-режиме не задан. */
export function setBridgeLinesSink(sink: ((lines: ElevatedBridgeLine[]) => void) | null): void {
  bridgeLinesSink = sink;
}

export function updateData(
  map: MapLibreMap,
  data: OsmData,
  edits?: DataEdits,
  options?: { skipBuildings?: boolean; skipRoadVertices?: boolean; extraRoadVertexIds?: Iterable<number>; leftHandTraffic?: boolean },
): void {
  const skipBuildings = !!options?.skipBuildings;
  const skipRoadVertices = !!options?.skipRoadVertices;
  // В 3D-режиме мосты/эстакады рисуются объёмным слоем, а их плоские 2D-линии убираем из источников.
  const bridgeSinkActive = bridgeLinesSink !== null && !(map as unknown as { is2D?: boolean }).is2D;
  const bridgeData = bridgeSinkActive ? buildElevatedBridgeLines(data) : null;
  const elevatedWayIds = bridgeData?.elevatedWayIds;
  const selectedId = edits?.selected ?? null;
  const selectedPlatform = edits?.selectedPlatform ?? null;
  const routeFocus = !!edits?.routeFocus;
  const routeStops = edits?.routeStops ?? null;
  const routePlatformWays = edits?.routePlatformWays ?? null;
  const onSelectedRouteNode = (id: number): boolean => !!routeStops && routeStops.has(id);
  const onSelectedRoutePlatformWay = (id: number): boolean => !!routePlatformWays && routePlatformWays.has(id);
  const isSelectedPlatform = (type: 'node' | 'way', id: number): boolean =>
    !!selectedPlatform && selectedPlatform.type === type && selectedPlatform.id === id;
  const roads: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const roadMarkings: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const arrows: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const pedestrian: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const buildings: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const rail: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const addresses: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const stops: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const platforms: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const subwayEntrances: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const basemapLand: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const roadVertices: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const topoWaterlines: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const topoPowerlines: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const topoRelief: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const topoPois: FeatureCollection = { type: 'FeatureCollection', features: [] };
  const roadVertexIds = new Set<number>();
  const roadEndAdjustments = computeRoadEndAdjustments(data);

  if (!skipRoadVertices && options?.extraRoadVertexIds) {
    for (const id of options.extraRoadVertexIds) roadVertexIds.add(id);
  }
  // Названия станций для входов метро: из stop_area-отношений (если сам вход без name).
  const entranceStationNames = new Map<number, string>();
  for (const rel of data.relations.values()) {
    if (rel.tags.type !== 'public_transport' && rel.tags.public_transport !== 'stop_area') continue;
    const names: string[] = [];
    const entranceIds: number[] = [];
    for (const member of rel.members) {
      if (member.type !== 'node') continue;
      const node = data.nodes.get(member.ref);
      if (!node) continue;
      if (node.tags.railway === 'station' || node.tags.public_transport === 'station' || member.role === 'station') {
        const nm = labelName(node.tags).trim();
        if (nm) names.push(nm);
      }
      if (node.tags.railway === 'subway_entrance' || member.role === 'subway_entrance' || member.role === 'entrance') {
        entranceIds.push(member.ref);
      }
    }
    if (names.length === 0) continue;
    const joined = [...new Set(names)].join(' / ');
    for (const id of entranceIds) if (!entranceStationNames.has(id)) entranceStationNames.set(id, joined);
  }
  for (const way of data.ways.values()) {
    const highway = way.tags.highway;
    const railway = way.tags.railway;
    if (!skipRoadVertices && (highway || railway)) {
      for (const id of way.nodes) roadVertexIds.add(id);
    }
    if (highway && ROAD_CLASSES.includes(highway) && !elevatedWayIds?.has(way.id)) {
      const coords = roadRenderCoords(way, data, roadEndAdjustments);
      const feature: Feature<LineString> | null = coords.length >= 2
        ? { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { id: way.id, ...way.tags } }
        : null;
      if (feature) {
        const profile = roadProfileForWay(way.tags);
        let latSum = 0;
        let latCount = 0;
        for (const nodeId of way.nodes) {
          const node = data.nodes.get(nodeId);
          if (node && Number.isFinite(node.lat)) { latSum += node.lat; latCount++; }
        }
        const wayLat = latCount > 0 ? latSum / latCount : 48;
        const w18 = profile.widthM * pixelsPerMeterAtZoom18(wayLat);
        feature.properties = {
          ...feature.properties,
          ...(way.tags.name ? { name: labelName(way.tags) } : {}),
          class: highway, width: roadWidthForClass(highway), w18,
          widthM: profile.widthM, lanes: profile.lanes, laneWidthM: profile.laneWidthM,
          level: osmLayerLevel(way.tags),
        };
        roads.features.push(feature);
        const dir = onewayDirection(way.tags);
        if (dir !== 0 && feature.geometry.type === 'LineString' && !isUndergroundRoadTags(way.tags)) {
          arrows.features.push(...onewayArrowFeatures(feature.geometry.coordinates as LonLat[], dir));
        }
      }
    }
    const pedSpec = highway ? PEDESTRIAN_CLASSES[highway] : undefined;
    if (pedSpec && !elevatedWayIds?.has(way.id)) {
      const feature = wayFeature(way, data);
      if (feature) {
        feature.properties = {
          ...feature.properties,
          ...(way.tags.name ? { name: labelName(way.tags) } : {}),
          class: highway,
          width: pedSpec.width,
          dashed: pedSpec.dashed ? 1 : 0,
          level: osmLayerLevel(way.tags),
        };
        pedestrian.features.push(feature);
      }
    }
    if (railway && ['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge'].includes(railway) && !elevatedWayIds?.has(way.id)) {
      const feature = wayFeature(way, data);
      if (feature) {
        feature.properties = {
          ...feature.properties,
          ...(way.tags.name ? { name: labelName(way.tags) } : {}),
          class: railway, level: osmLayerLevel(way.tags),
        };
        rail.features.push(feature);
      }
    }

    // Векторная подложка: вода, зелень, площадки и кварталы из обычных замкнутых way.
    const landKind = landKindForTags(way.tags);
    if (landKind) {
      const coords = wayCoords(way, data);
      if (coords.length >= 4 && isClosed(coords)) {
        const topo = topoLandInfo(way.tags);
        basemapLand.features.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [coords] },
          properties: { id: way.id, kind: landKind, ...(topo ?? {}) },
        });
        // Символические значки внутри угодий: трава/луг, сады, крестики кладбищ.
        if (topo && (topo.topo === 'grass' || topo.topo === 'park' || topo.topo === 'orchard' || topo.topo === 'cemetery')) {
          const patternKind = topo.topo === 'orchard' ? 'orchard' : topo.topo === 'cemetery' ? 'cemetery_cross' : 'grass';
          const areaPer = patternKind === 'orchard' ? 280 : 480;
          const maxCount = patternKind === 'grass' ? 16 : 20;
          for (const pt of samplePatternInRing(coords, areaPer, maxCount, 'p' + way.id)) {
            topoPois.features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [pt[0], pt[1]] }, properties: { kind: patternKind } });
          }
        }
      }
    }
    // Топокарта: реки/ручьи/канавы и линии электропередачи (линейные объекты).
    const waterway = way.tags.waterway;
    if (waterway && ['river', 'canal', 'stream', 'drain', 'ditch', 'brook'].includes(waterway)) {
      const feature = wayFeature(way, data);
      if (feature) {
        feature.properties = { class: waterway };
        topoWaterlines.features.push(feature);
      }
    }
    const powerLine = way.tags.power;
    if (powerLine === 'line' || powerLine === 'minor_line') {
      const feature = wayFeature(way, data);
      if (feature) {
        feature.properties = { class: powerLine };
        topoPowerlines.features.push(feature);
      }
    }
    // Топокарта: направленные перепады высот (овраги, обрывы, склоны, стены, бордюры, ха-ха).
    // Зубцы направлены вправо от направления линии OSM — в сторону понижения.
    const reliefKind = topoReliefKindFromTags(way.tags);
    if (reliefKind) {
      const coords = wayCoords(way, data);
      if (coords.length >= 2) {
        topoRelief.features.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: coords },
          properties: { kind: reliefKind, part: 'base' },
        });
        const style = TOPO_RELIEF_STYLES[reliefKind];
        const teeth = reliefTeethSegments(coords, style.spacingM, style.toothM);
        if (teeth.length > 0) {
          topoRelief.features.push({
            type: 'Feature',
            geometry: { type: 'MultiLineString', coordinates: teeth },
            properties: { kind: reliefKind, part: 'teeth' },
          });
        }
      }
    }
    // Точечные топографические объекты, заданные полигоном/линией (церковь-здание, подстанция, плотина, памятник…).
    const wayPoi = topoPoiFromTags(way.tags);
    if (wayPoi) {
      const coords = wayCoords(way, data);
      if (coords.length >= 2) {
        let lon = 0; let lat = 0;
        for (const c of coords) { lon += c[0]; lat += c[1]; }
        topoPois.features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon / coords.length, lat / coords.length] }, properties: wayPoi });
      }
    }

    if (!skipBuildings && (way.tags.building || way.tags['building:part'])) {
      const feature = wayFeature(way, data);
      if (feature && isClosed(feature.geometry.coordinates as [number, number][])) {
        buildings.features.push({
          type: 'Feature',
          geometry: { type: 'Polygon', coordinates: [feature.geometry.coordinates] },
          properties: { id: way.id, ...way.tags },
        });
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
          properties: { housenumber, street: mapText(cleanStreetName(way.tags['addr:street'] ?? way.tags['addr:place'] ?? '')) },
        });
      }
    }

    if (way.tags['public_transport'] === 'platform' || way.tags.railway === 'platform') {
      const feature = platformFeature(way, data);
      if (feature) {
        const active = isSelectedPlatform('way', way.id);
        const routeDim = routeFocus && !onSelectedRoutePlatformWay(way.id) && !active;
        feature.properties = { ...feature.properties, name: labelName(way.tags, String((feature.properties as { name?: string } | null)?.name ?? '')), alt: labelAlt(way.tags), active, routeDim, dim: selectedId !== null && !active };
        platforms.features.push(feature);
      }
    }
  }

  for (const node of data.nodes.values()) {
    const nodePoi = topoPoiFromTags(node.tags);
    if (nodePoi) {
      topoPois.features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [node.lon, node.lat] }, properties: nodePoi });
    }
    const housenumber = node.tags['addr:housenumber'];
    if (housenumber) {
      addresses.features.push(pointFeature(node, {
        housenumber,
        street: mapText(cleanStreetName(node.tags['addr:street'] ?? node.tags['addr:place'] ?? '')),
      }));
    }

    if (node.tags.railway === 'subway_entrance') {
      const ref = (node.tags.ref ?? '').trim();
      const noteName = (node.tags.note ?? '').split(';').map((s) => s.trim()).filter(Boolean).join(' / ');
      const station = (labelName(node.tags) || entranceStationNames.get(node.id) || noteName).trim();
      subwayEntrances.features.push(pointFeature(node, {
        kind: 'subway_entrance',
        id: node.id,
        ref,
        name: station,
        label: subwayEntranceLabel(station, ref),
        color: subwayEntranceColor(node.tags.colour),
      }));
    }
    const isStop = node.tags['public_transport'] === 'stop_position';
    const isOldBus = node.tags.highway === 'bus_stop';
    const isTram = node.tags.railway === 'tram_stop';
    if (isStop || isOldBus || isTram) {
      const kind = isStop ? 'stop_position' : isOldBus ? 'bus_stop' : 'tram_stop';
      const moved = edits?.moved?.get(node.id);
      const offRoute = !!edits?.routeStops && !edits.routeStops.has(node.id);
      const routeDim = routeFocus && !onSelectedRouteNode(node.id) && !(selectedId !== null && node.id === selectedId);
      stops.features.push(pointFeature(node, {
        kind,
        name: labelName(node.tags),
        alt: labelAlt(node.tags),
        ref: node.tags.ref ?? '',
        id: node.id,
        deleted: edits?.hidden?.has(node.id) ?? false,
        selected: selectedId !== null && node.id === selectedId,
        dim: (selectedId !== null && node.id !== selectedId) || offRoute,
        routeDim,
        offRoute,
      }, moved ? [moved.lon, moved.lat] : undefined));
    }

    if (node.tags['public_transport'] === 'platform' || node.tags.railway === 'platform') {
      const active = isSelectedPlatform('node', node.id);
      const moved = edits?.moved?.get(node.id);
      const offRoute = !!edits?.routeStops && !edits.routeStops.has(node.id);
      const routeDim = routeFocus && !onSelectedRouteNode(node.id) && !active;
      platforms.features.push(pointFeature(node, {
        kind: 'platform',
        name: labelName(node.tags),
        alt: labelAlt(node.tags),
        id: node.id,
        active,
        dim: (selectedId !== null && !active) || offRoute,
        routeDim,
        offRoute,
        deleted: edits?.hidden?.has(node.id) ?? false,
      }, moved ? [moved.lon, moved.lat] : undefined));
    }
  }


  // Здания-мультиполигоны (type=multipolygon + building=*): контур задан отношением, а не way.
  if (!skipBuildings) for (const rel of data.relations.values()) {
    if (rel.tags.type !== 'multipolygon') continue;
    if (!rel.tags.building && !rel.tags['building:part']) continue;
    const outers: LonLat[][] = [];
    const inners: LonLat[][] = [];
    for (const member of rel.members) {
      if (member.type !== 'way' || member.role === 'subarea') continue;
      const way = data.ways.get(member.ref);
      if (!way) continue;
      const coords = wayCoords(way, data);
      if (coords.length < 2) continue;
      if (member.role === 'inner') inners.push(coords);
      else outers.push(coords);
    }
    const outerRings = stitchClosedRings(outers);
    if (outerRings.length === 0) continue;
    const innerRings = stitchClosedRings(inners);
    for (const outer of outerRings) {
      const holes: LonLat[][] = [];
      for (const inner of innerRings) {
        const c = ringCenter(inner);
        if (c && pointInRing(c[0], c[1], outer)) holes.push(inner);
      }
      buildings.features.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [outer, ...holes] },
        properties: { id: rel.id, ...rel.tags },
      });
    }
  }

  // Стрелки по полосам (turn:lanes) перед светофорами и перекрёстками с не-service улицами.
  for (const arrow of buildTurnLaneArrows(data, { skipWayIds: elevatedWayIds, leftHandTraffic: !!options?.leftHandTraffic })) {
    roadMarkings.features.push(arrow);
  }
  // Продольная разметка (осевая, пунктир полос, краевые линии) — с разрывами на перекрёстках.
  for (const marking of buildRoadMarkings(data, { skipWayIds: elevatedWayIds })) {
    roadMarkings.features.push(marking);
  }
  setData(map, 'road-markings', roadMarkings);
  setData(map, 'roads', roads);
  setData(map, 'road-oneway-arrows', arrows);
  setData(map, 'pedestrian', pedestrian);
  setData(map, 'basemap-land', basemapLand);
  if (!skipBuildings) setData(map, 'buildings', buildings);
  if (!skipRoadVertices) {
    for (const id of roadVertexIds) {
      const node = data.nodes.get(id);
      if (!node) continue;
      const oldCrossing = (node.tags.crossing ?? '').trim().toLowerCase();
      const legacyCrossing = node.tags.highway === 'crossing'
        && !!oldCrossing && oldCrossing !== 'no' && oldCrossing !== 'informal';
      roadVertices.features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [node.lon, node.lat] },
        properties: { id, legacy: legacyCrossing ? 1 : 0 },
      });
    }
  }
  setData(map, 'rail', rail);
  if (!skipRoadVertices) setData(map, 'road-vertices', roadVertices);
  setData(map, 'addresses', addresses);
  setData(map, 'stops', stops);
  setData(map, 'platforms', platforms);
  setData(map, 'subway-entrances', subwayEntrances);
  setData(map, 'topo-waterlines', topoWaterlines);
  setData(map, 'topo-powerlines', topoPowerlines);
  setData(map, 'topo-relief', topoRelief);
  setData(map, 'topo-pois', topoPois);
  if (bridgeSinkActive) {
    try {
      bridgeLinesSink?.(bridgeData?.lines ?? []);
    } catch (error) {
      console.warn('Объёмные мосты:', error);
    }
  }
}


export function updateDraft(map: MapLibreMap, path: number[][]): void {
  const source = map.getSource('draft');
  if (!source) return;
  const features: Feature[] = path.length > 1 ? [{
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: path },
    properties: {},
  }] : [];
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

export function updateCurrentRoad(map: MapLibreMap, path: number[][] | null): void {
  const source = map.getSource('current-road');
  if (!source) return;
  const features: Feature[] = path && path.length > 1 ? [{
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: path },
    properties: {},
  }] : [];
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

export interface ActiveStopDomePoint {
  lon: number;
  lat: number;
  kind: 'stop' | 'platform';
}
let activeStopDomeSink: ((points: ActiveStopDomePoint[]) => void) | null = null;
export function setActiveStopDomeSink(sink: ((points: ActiveStopDomePoint[]) => void) | null): void {
  activeStopDomeSink = sink;
}

export function updateActiveStop(
  map: MapLibreMap,
  point: [number, number] | null,
  platformPoint: [number, number] | null = null,
): void {
  const source = map.getSource('active-stop');
  if (!source) return;
  const features: Feature[] = [];
  if (point) {
    features.push({ type: 'Feature', geometry: { type: 'Point', coordinates: point }, properties: { kind: 'stop' } });
  }
  if (platformPoint) {
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: platformPoint },
      properties: { kind: 'platform' },
    });
  }
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
  const domes: ActiveStopDomePoint[] = [];
  if (point) domes.push({ lon: point[0], lat: point[1], kind: 'stop' });
  if (platformPoint) domes.push({ lon: platformPoint[0], lat: platformPoint[1], kind: 'platform' });
  activeStopDomeSink?.(domes);
}

export interface ReferenceStopPoint {
  lon: number;
  lat: number;
  kind: 'stop' | 'platform';
}
let referenceStopSink: ((points: ReferenceStopPoint[]) => void) | null = null;
export function setReferenceStopSink(sink: ((points: ReferenceStopPoint[]) => void) | null): void {
  referenceStopSink = sink;
}

/** Остановки/платформы всех маршрутов-ориентиров: отдаём вниз в 3D-слой (конусы). */
export function updateReferenceRouteStops(
  _map: MapLibreMap,
  relations: Array<{ members: Array<{ type: string; ref: number; role: string }> }> | null,
  data: { nodes: Map<number, { lon: number; lat: number }> },
): void {
  const points: ReferenceStopPoint[] = [];
  const seen = new Set<string>();
  for (const relation of relations ?? []) {
    for (const member of relation.members) {
      if (member.type !== 'node') continue;
      const node = data.nodes.get(member.ref);
      if (!node) continue;
      const isPlatform = member.role === 'platform' || member.role.startsWith('platform_');
      if (!isPlatform && !(member.role === 'stop' || member.role.startsWith('stop_'))) continue;
      const key = member.ref + ':' + (isPlatform ? 'platform' : 'stop');
      if (seen.has(key)) continue;
      seen.add(key);
      points.push({ lon: node.lon, lat: node.lat, kind: isPlatform ? 'platform' : 'stop' });
    }
  }
  referenceStopSink?.(points);
}

export function updateStart(map: MapLibreMap, point: [number, number] | null, label = 'старт'): void {
  const source = map.getSource('start');
  if (!source) return;
  const features: Feature[] = point ? [{
    type: 'Feature',
    geometry: { type: 'Point', coordinates: point },
    properties: { label },
  }] : [];
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

export function updateBus(map: MapLibreMap, lon: number | null, lat: number | null, heading: number, color?: string): void {
  const source = map.getSource('bus');
  if (!source) return;
  const features: Feature[] = [];
  if (lon !== null && lat !== null) {
    const length = 6;
    const width = 1.25;
    const rad = heading * Math.PI / 180;
    const dLat = 1 / 110540;
    const dLon = 1 / (111320 * Math.cos(lat * Math.PI / 180));
    const fx = Math.sin(rad) * dLon;
    const fy = Math.cos(rad) * dLat;
    const sx = Math.cos(rad) * dLon;
    const sy = -Math.sin(rad) * dLat;
    const corner = (f: number, s: number): [number, number] => [
      lon + fx * length * f + sx * width * s,
      lat + fy * length * f + sy * width * s,
    ];
    features.push({
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [[corner(1, -1), corner(1, 1), corner(-1, 1), corner(-1, -1), corner(1, -1)]],
      },
      properties: color ? { color } : {},
    });
  }
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

export function showJunctionArrows(map: MapLibreMap, options: TurnOption[] | null): void {
  const source = map.getSource('junction-arrows');
  if (!source) return;
  if (!options || options.length === 0) {
    (source as GeoJSONSource).setData({ type: 'FeatureCollection', features: [] });
    return;
  }
  const features: Feature[] = options.map((option) => {
    const a = option.edge.coords[0];
    const b = option.edge.coords[Math.min(1, option.edge.coords.length - 1)];
    const length = Math.max(0.1, distanceMeters(a, b));
    const t = Math.min(1, 16 / length);
    const point: LonLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const label = option.delta < -15 ? '← A' : option.delta > 15 ? '→ D' : '↑ W';
    return {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: point },
      properties: { label },
    };
  });
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

/** Показать/скрыть большие стрелки направления существующего маршрута при его изменении. */
export function updateRouteDirectionArrows(
  map: MapLibreMap,
  arrows: Array<{ lon: number; lat: number; bearing: number }> | null,
): void {
  const source = map.getSource('route-direction-arrows');
  if (!source) return;
  const features: Feature[] = (arrows ?? []).map((arrow) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [arrow.lon, arrow.lat] },
    properties: { bearing: Math.round(arrow.bearing * 10) / 10 },
  }));
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

export function updateRouteHit(map: MapLibreMap, data: OsmData, groups: RouteGroup[]): void {
  const source = map.getSource('route-hit');
  if (!source) return;
  const features: Feature[] = [];
  for (const group of groups) {
    const lines = routeLines(group.relation, data);
    if (lines.length === 0) continue;
    const geometry = lines.length === 1
      ? { type: 'LineString' as const, coordinates: lines[0] }
      : { type: 'MultiLineString' as const, coordinates: lines };
    features.push({
      type: 'Feature',
      geometry,
      properties: {
        key: group.key,
        label: group.label,
        ref: group.ref,
        name: group.name,
        from: group.relation.tags.from ?? '',
        to: group.relation.tags.to ?? '',
        color: group.color,
      },
    });
  }
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

export function updateRouteLabels(map: MapLibreMap, data: OsmData, groups: RouteGroup[]): void {
  const features: Feature[] = [];
  for (const group of groups) {
    const offset = 120 + (group.slot * 173) % 1000;
    for (const line of routeLines(group.relation, data)) {
      for (const point of sampleLine(line, 1400, offset)) {
        features.push({
          type: 'Feature',
          geometry: { type: 'Point', coordinates: point },
          properties: { label: routeLabelForMap(group), color: group.color },
        });
      }
    }
  }
  const source = map.getSource('route-labels');
  if (source) (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

export function setGroupVisibility(map: MapLibreMap, group: string, visible: boolean): void {
  if ((map as unknown as { is2D?: boolean }).is2D) {
    (map as unknown as { setGroupVisibility(g: string, v: boolean): void }).setGroupVisibility(group, visible);
    return;
  }
  if (group === 'roads') roadsGroupVisible = visible;
  if (group === 'buildings') buildingsLayerEnabled = visible;
  const ids: Record<string, string[]> = {
    buildings: ['buildings-fill', 'buildings-line'],
    roads: [
      ...LINEAR_LEVELS.flatMap((level) => [
        'road-casing-' + level, 'roads-' + level,
        'road-service-casing-' + level, 'road-service-' + level,
        'rail-casing-' + level, 'rail-' + level,
      ]),
      'road-marking-solid', 'road-marking-dashed', 'road-marking-edge', 'road-lane-arrows',
      'road-oneway-arrows', 'road-labels', 'road-service-labels',
    ],
    foot: LINEAR_LEVELS.flatMap((level) => ['pedestrian-casing-' + level, 'pedestrian-paths-' + level, 'pedestrian-dashed-' + level]),
    addresses: ['addresses', 'address-labels'],
    stops: [
      'platform-fill', 'platform-line', 'platform-points', 'platform-labels', 'stops', 'stop-labels',
      'stop-area-fill', 'stop-area-line-existing', 'stop-area-line-new', 'stop-area-line-pair', 'stop-area-label',
      'subway-entrance-dots', 'subway-entrance-m', 'subway-entrance-labels',
    ],
    routes: ['route-hit', 'route-labels', 'junction-arrows', 'route-direction-arrows', 'reference-route-stops'],
  };
  for (const id of ids[group] ?? []) {
    if (!map.getLayer(id)) continue;
    const on = group === 'roads' && WIDE_ROAD_ONLY_LAYERS.includes(id) ? visible && wideRoadsEnabled
      : group === 'buildings' ? visible && buildingsFlatVisible()
        : visible;
    map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  }
}

export function updateNewStops(
  map: MapLibreMap,
  stops: { lon: number; lat: number; name: string; tempId?: number; tags?: Record<string, string> }[],
): void {
  const source = map.getSource('new-stops');
  if (!source) return;
  const features: Feature[] = stops.map((stop) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [stop.lon, stop.lat] },
    properties: { label: labelName(stop.tags, stop.name), alt: labelAlt(stop.tags), id: stop.tempId ?? null },
  }));
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

export function updateNewPlatforms(
  map: MapLibreMap,
  platforms: { lon: number; lat: number; name?: string; tempId?: number; tags?: Record<string, string> }[],
): void {
  const source = map.getSource('new-platforms');
  if (!source) return;
  const features: Feature[] = platforms.map((platform) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [platform.lon, platform.lat] },
    properties: { label: labelName(platform.tags, platform.name ?? ''), alt: labelAlt(platform.tags), id: platform.tempId ?? null },
  }));
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

type Ring = [number, number][];

function convexHull(points: Ring): Ring {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o: number[], a: number[], b: number[]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Ring = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Ring = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/// Общая обводка вокруг всех точек группы: буфер = выпуклая оболочка окружностей.
function bufferRing(points: Ring, padMeters: number): Ring {
  if (points.length === 0) return [];
  const latRad = (points[0][1] * Math.PI) / 180;
  const mPerLon = 111320 * Math.cos(latRad);
  const mPerLat = 110540;
  const cloud: Ring = [];
  for (const point of points) {
    for (let i = 0; i < 16; i++) {
      const angle = (i / 16) * Math.PI * 2;
      cloud.push([
        point[0] + (Math.cos(angle) * padMeters) / mPerLon,
        point[1] + (Math.sin(angle) * padMeters) / mPerLat,
      ]);
    }
  }
  const hull = convexHull(cloud);
  if (hull.length > 2) hull.push(hull[0]);
  return hull;
}

export type StopAreaKind = 'existing' | 'new' | 'pair';

export interface StopAreaOutline {
  points: Ring;
  active?: boolean;
  kind?: StopAreaKind;
  id?: number;
  name?: string;
}

export function updateStopAreas(map: MapLibreMap, groups: StopAreaOutline[]): void {
  const source = map.getSource('stop-area-outline');
  if (!source) return;
  const features: Feature[] = [];
  for (const group of groups) {
    const ring = bufferRing(group.points, 9);
    if (ring.length < 4) continue;
    features.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [ring] },
      properties: {
        active: group.active === true,
        kind: group.kind ?? 'existing',
        id: group.id ?? null,
        name: mapText(group.name ?? ''),
      },
    });
  }
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

/** Пунктирные чёрно-белые обводки вокруг остановок черновика. */
export function updateDraftStops(map: MapLibreMap, points: [number, number][]): void {
  const source = map.getSource('draft-stop-rings');
  if (!source) return;
  const features: Feature[] = points.map(([lon, lat]) => {
    const latRad = (lat * Math.PI) / 180;
    const dLat = 12 / 110540;
    const dLon = 12 / (111320 * Math.cos(latRad));
    const ring: [number, number][] = [];
    for (let i = 0; i <= 24; i++) {
      const angle = (i / 24) * Math.PI * 2;
      ring.push([lon + Math.cos(angle) * dLon, lat + Math.sin(angle) * dLat]);
    }
    return {
      type: 'Feature' as const,
      geometry: { type: 'Polygon' as const, coordinates: [ring] },
      properties: {},
    };
  });
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}

/** Подсветка дороги, на которую наведён курсор на развилке. */
export function updateHoverRoad(map: MapLibreMap, coords: number[][] | null): void {
  const source = map.getSource('hover-road');
  if (!source) return;
  const features: Feature[] = coords && coords.length > 1 ? [{
    type: 'Feature',
    geometry: { type: 'LineString', coordinates: coords },
    properties: {},
  }] : [];
  (source as GeoJSONSource).setData({ type: 'FeatureCollection', features });
}
