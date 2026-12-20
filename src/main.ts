import './style.css';
import busFaceUrl from './assets/faces/bus.png';
import ebusFaceUrl from './assets/faces/ebus.png';
import trolleybusFaceUrl from './assets/faces/trolleybus.png';
import tramFaceUrl from './assets/faces/tram.png';
import stopAccessEntryUrl from './assets/stops/stop-access-entry.png';
import stopAccessExitUrl from './assets/stops/stop-access-exit.png';
import stopAccessBothUrl from './assets/stops/stop-access-both.png';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { BBox, LonLat, OsmData, OsmMember, OsmNode, OsmRelation, OsmWay } from './osm/types';
import { distanceMeters, emptyData, mergeData, wayCoords } from './osm/types';
import { fetchBBox, fetchElement, fetchElementVersion, fetchRelation, fetchRelationFull, fetchRelationsByIds, fetchRelationParents, fetchWayRelations, isOsmRateLimitError, osmApiBlockedMs } from './osm/api';
import { SurroundingsPrefetcher } from './osm/prefetch';
import { applyMapDetailStyle, baseStyle, initEsriImageryProtocol, initLayers, setActiveStopDomeSink, setBasemapMode, setEsriTileHealthListener, setGroupVisibility, setReferenceStopSink, setRoadVerticesVisible, showJunctionArrows, updateActiveStop, updateCurrentRoad, updateData, updateDraft, updateDraftStops, updateHoverRoad, updateNewPlatforms, updateNewStops, updateReferenceRouteStops, updateRouteDirectionArrows, updateRouteHit, updateRouteLabels, updateStart, updateStopAreas } from './render/layers';
import type { Routes3DLayer } from './render/routes3d';
import type { Fleet3DLayer, FleetPick } from './render/fleet3d';
import type { Xmas3DLayer } from './render/xmas3d';
import type { BusExtrasLayer, VehicleKind } from './render/bus3d';
import { Signals3DLayer } from './render/signals3d';
import type { StreetSigns3DLayer } from './render/streetsigns3d';
import type { StopAmenities3DLayer, AmenityPlatform } from './render/amenities3d';
import type { StopDomes3DLayer, StopDomePoint } from './render/stopDomes3d';
import { liveryForGroup, liveryForKind } from './render/livery';
import { RoadGraph, type GraphMode, type GraphNode, type TurnOption } from './route/graph';
import { gpxTrackBounds, parseGpxTrack, type GpxTrack } from './route/gpx';
import { DriveController, ROUTE_SPEED_BASE, routeMemberFor, type CreatedStop, type NearStop, type RouteDraft, type RouteStop, type StopAccess } from './route/drive';
import { collectPlatforms, collectStops, nearestPointOnPlatform, nearestPointOnPlatformCandidate, nearestStop, platformPoint, snapToWay, type PlatformCandidate, type PlatformRef, type SnapResult, type StopCandidate } from './route/stops';
import { buildDisabledRoutesOsm, buildMastersOsm, buildRouteDraftMembers, buildRouteModificationOsm, buildRouteOsm, buildStopsOsm, defaultAreaTags, defaultPlatformTags, defaultRouteName, defaultStopTags, attachCreatedStopsToWays, buildCreatedNodesOsm, downloadOsm, mergeOsm, orderRouteStops, refinedPlatformTags, refinedStopTags, routeNameLanguageForCountry, type RouteMeta, type StopAreaDraft } from './route/export';
import {
  buildSplitOsm,
  buildSplitPlan,
  cutNeeded,
  isSplitFailure,
  replaceDraftWays,
  type AffectedRelation,
  type RelationLoader,
  type SplitPlan,
  type SplitRequest,
} from './route/split';
import { groupRoutes, isStopRole, parseOsmBulbColors, routeBounds, routeColor, routeLines, routeMode, routeModeLabel, type RouteGroup, type RouteMode } from './osm/geo';
import { FEEDBACK_ENDPOINT, downloadFeedbackReport, submitFeedback, type FeedbackFilePayload, type FeedbackPayload } from './feedback';
import { beginOsmLogin, completeOsmLogin, getStoredOsmUser, getOsmToken, logoutOsm, osmClientId, type OsmUser } from './oauth';
import { OsmVersionConflictError, osmChangeFromOsm, parseOsmDiffResult, uploadOsmChange, type OsmUploadResult, type OsmVersionConflict } from './changeset';
import { initI18n, t, tFormat } from './i18n';
import { Map2D, Map2DMarker, is2DPreferred, save2DPreference } from './render/map2d';
import { createPixelLayers, isLeftHandTrafficCountry } from './render/pixel2d';

initI18n();

// Локальный/тестовый запуск (dev-сервер, localhost, ?test=1) помечаем в заголовке,
// чтобы не путать вкладку теста с рабочим сайтом GitHub Pages.
{
  const host = window.location.hostname;
  const isTestSite = Boolean(import.meta.env.DEV)
    || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
    || new URLSearchParams(window.location.search).has('test');
  if (isTestSite) {
    const testTitle = 'OSM Transit Editor — ТЕСТ';
    document.title = testTitle;
    const rename = (): void => {
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('#panel > header h1, #splash h1'))) {
        if (!el.textContent?.includes('ТЕСТ')) el.textContent = testTitle;
      }
    };
    rename();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', rename, { once: true });
  }
}

const KAZAN: BBox = { west: 49.100, south: 55.770, east: 49.110, north: 55.778 };
const MAX_AUTO_AREA = 0.006;
const GPX_TRACK_COLORS = ['#ff2bd6', '#00e5ff', '#ffb347', '#7cff3a', '#ff5d5d', '#b388ff', '#ffe14d'];
const isFigureVehicle = (kind: VehicleKind | null | undefined): boolean =>
  kind === 'bike' || kind === 'walker' || kind === 'hiker' || kind === 'horse' || kind === 'skier';

// MapLibre с hash:true сам дописывает #zoom/lat/lon при создании карты — запоминаем,
// был ли хэш в исходной ссылке, иначе ?rel=ID без хэша считался «с видом из ссылки»
// и маршрут не приближался.
const hadInitialUrlHash = /^#\d/.test(window.location.hash);

/** Плоский 2D-режим (лёгкий Canvas 2D для слабых ПК и телефонов). */
const use2D = is2DPreferred();
if (use2D) document.body.classList.add('render-2d');

/**
 * Тяжёлые 3D-модули (MapLibre, Three.js, 3D-слои) загружаются лениво и только
 * когда сайт открыт в 3D-режиме: плоская 2D-версия не скачивает и не парсит их.
 */
interface Modules3D {
  maplibre: typeof import('maplibre-gl');
  routes: typeof import('./render/routes3d');
  fleet: typeof import('./render/fleet3d');
  xmas: typeof import('./render/xmas3d');
  bus: typeof import('./render/bus3d');
  streetSigns: typeof import('./render/streetsigns3d');
  amenities: typeof import('./render/amenities3d');
  domes: typeof import('./render/stopDomes3d');
}
let modules3d: Modules3D | null = null;
if (!use2D) {
  const [maplibre, routes, fleet, xmas, bus, streetSigns, amenities, domes] = await Promise.all([
    import('maplibre-gl'),
    import('./render/routes3d'),
    import('./render/fleet3d'),
    import('./render/xmas3d'),
    import('./render/bus3d'),
    import('./render/streetsigns3d'),
    import('./render/amenities3d'),
    import('./render/stopDomes3d'),
  ]);
  await import('maplibre-gl/dist/maplibre-gl.css');
  const workerUrl = (await import('maplibre-gl/dist/maplibre-gl-worker.mjs?url')).default;
  modules3d = { maplibre, routes, fleet, xmas, bus, streetSigns, amenities, domes };
  modules3d.maplibre.setWorkerUrl(workerUrl);
  await initEsriImageryProtocol();
}

const map = (use2D
  ? new Map2D({
    container: 'map',
    center: [49.105, 55.774],
    zoom: 15.2,
    pitch: 0,
    bearing: 0,
    hash: true,
  })
  : new modules3d!.maplibre.Map({
    container: 'map',
    style: baseStyle(),
    center: [49.105, 55.774],
    zoom: 15.2,
    pitch: 55,
    bearing: -24,
    attributionControl: false,
    // координаты, зум и углы вида в адресе: #zoom/lat/lon/bearing/pitch
    hash: true,
  })) as unknown as MapLibreMap;
const map2d = use2D ? (map as unknown as Map2D) : null;

if (!use2D) {
  map.addControl(new modules3d!.maplibre.NavigationControl({ visualizePitch: true }), 'bottom-right');
  map.addControl(new modules3d!.maplibre.AttributionControl({ compact: false }), 'bottom-right');
}

// Кнопка переключения 2D/3D чуть правее левой панели; в 2D — отдельная кнопка поворота карты.
{
  const mode2dBtn = document.getElementById('mode-2d-toggle') as HTMLButtonElement | null;
  if (mode2dBtn) {
    mode2dBtn.textContent = use2D ? '3D' : '2D';
    mode2dBtn.title = use2D ? t('Переключить на 3D-версию') : t('Переключить на плоскую 2D-версию (для слабых ПК)');
    mode2dBtn.classList.toggle('active', use2D);
    mode2dBtn.setAttribute('aria-pressed', String(use2D));
    mode2dBtn.addEventListener('click', () => {
      save2DPreference(!use2D);
      window.location.reload();
    });
  }
  // Кнопка 2D/3D и 2D-контролы всегда чуть правее левой панели (в т.ч. когда она свёрнута).
  const position2dToggle = (): void => {
    const panel = document.getElementById('panel');
    if (!panel) return;
    if (window.innerWidth <= 700) {
      document.documentElement.style.removeProperty('--map2d-toggle-left');
      return;
    }
    const right = panel.getBoundingClientRect().right;
    const left = Math.min(window.innerWidth - 112, Math.max(12, right + 12));
    document.documentElement.style.setProperty('--map2d-toggle-left', Math.round(left) + 'px');
  };
  position2dToggle();
  window.addEventListener('resize', position2dToggle);
  if (typeof ResizeObserver !== 'undefined') {
    const panel = document.getElementById('panel');
    if (panel) new ResizeObserver(position2dToggle).observe(panel);
  }
}
map.on('error', (event) => {
  console.error('MapLibre error', event && event.error ? event.error : event);
});
// Во время перетаскивания/движения карты не считаем hover-попадания по всем маршрутам:
// это самая тяжёлая операция mousemove и именно она вешала панорамирование.
let mapPointerDragging = false;
map.on('dragstart', () => { mapPointerDragging = true; });
map.on('dragend', () => { mapPointerDragging = false; });

const pixelLayers = map2d ? createPixelLayers(map2d) : null;
const routes3d = (pixelLayers ? pixelLayers.routes : new modules3d!.routes.Routes3DLayer()) as unknown as Routes3DLayer;
const fleet3d = (pixelLayers ? pixelLayers.fleet : new modules3d!.fleet.Fleet3DLayer()) as unknown as Fleet3DLayer;
const xmas3d = (pixelLayers ? pixelLayers.xmas : new modules3d!.xmas.Xmas3DLayer()) as unknown as Xmas3DLayer;
const bus3d = (pixelLayers ? pixelLayers.bus : new modules3d!.bus.BusExtrasLayer()) as unknown as BusExtrasLayer;
const signals3d = new Signals3DLayer();
const streetSigns3d = (pixelLayers ? pixelLayers.streetSigns : new modules3d!.streetSigns.StreetSigns3DLayer()) as unknown as StreetSigns3DLayer;
const stopAmenities3d = (pixelLayers ? pixelLayers.amenities : new modules3d!.amenities.StopAmenities3DLayer()) as unknown as StopAmenities3DLayer;
const stopDomes3d = (pixelLayers ? pixelLayers.domes : new modules3d!.domes.StopDomes3DLayer()) as unknown as StopDomes3DLayer;
// В 2D-режиме полосы маршрутов зеркальны для стран с левосторонним движением.
if (pixelLayers) {
  let storedCountry = '';
  try { storedCountry = (localStorage.getItem('otc.countryCode') ?? '').trim().toLowerCase(); } catch { /* ignore */ }
  pixelLayers.routes.setLeftHandTraffic(isLeftHandTrafficCountry(storedCountry));
}
let activeDomePoints: StopDomePoint[] = [];
let draftDomePoints: StopDomePoint[] = [];
let referenceConePoints: StopDomePoint[] = [];
function syncStopDomes(): void {
  stopDomes3d.setPoints([...referenceConePoints, ...draftDomePoints, ...activeDomePoints]);
}
function updateDraftLine(path: number[][]): void {
  updateDraft(map, path);
  routes3d.setDraftPath(path.length > 1 ? path.map((p) => [p[0], p[1]] as LonLat) : null);
}
/** 3D-обустройство остановок показываем только в режиме «Остановки» (и по чипу слоя). */
function syncStopAmenitiesVisibility(): void {
  const chip = document.querySelector<HTMLButtonElement>('.layer-chip[data-layer="stops"]');
  const layerOn = !chip || chip.classList.contains('active');
  stopAmenities3d.setVisible(uiMode === 'stops' && layerOn);
}

/** Светофоры/знаки привязаны к чипу «Дороги и рельсы» (видимость слоёв signals-3d). */
function setSignalsVisible(on: boolean): void {
  signals3d.setVisible(on);
}

/** Указатели улиц: отдельный чип в «Данные», показываются только при записи/изменении маршрута. */
let streetSignsEnabled = true;
function applyStreetSignsVisibility(): void {
  streetSigns3d.setVisible(driving && streetSignsEnabled);
}
function setStreetSignsEnabled(on: boolean): void {
  streetSignsEnabled = on;
  const button = document.getElementById('street-signs-toggle') as HTMLButtonElement | null;
  button?.classList.toggle('active', on);
  button?.setAttribute('aria-pressed', String(on));
  applyStreetSignsVisibility();
}

// Экспериментальный режим Refined Public Transport (в обиходе PTv3): кнопка PTv3 в шапке.
const RPT_ENABLED_KEY = 'otc.rpt';
let rptEnabled = false;
try { rptEnabled = localStorage.getItem(RPT_ENABLED_KEY) === '1'; } catch { /* приватный режим */ }
function syncRptToggle(): void {
  const button = document.getElementById('rpt-toggle');
  button?.classList.toggle('active', rptEnabled);
  button?.setAttribute('aria-pressed', String(rptEnabled));
  if (button) {
    button.title = rptEnabled
      ? 'Экспериментально: PTv3 / Refined Public Transport включён (остановки — главные ноды highway=bus_stop/railway=tram_stop, маршрут без дублей)'
      : 'Экспериментально: PTv3 (Refined Public Transport) — одна остановка = одна нода, без дублей stop_position/platform';
  }
}
function setRptEnabled(on: boolean): void {
  rptEnabled = on;
  try { localStorage.setItem(RPT_ENABLED_KEY, on ? '1' : '0'); } catch { /* не критично */ }
  syncRptToggle();
  setDriveStatus(on
    ? 'Экспериментально: PTv3 (Refined Public Transport) включён — новые остановки создаются одной нодой, маршрут экспортируется без дублей stop_position/platform'
    : 'Экспериментальный режим PTv3 (Refined Public Transport) выключен');
}
// Подложка карты: спутник Esri, растровая карта OSM (tile.openstreetmap.org) или вектор из загруженных данных OSM.
type BasemapMode = 'satellite' | 'vector' | 'osm';
const BASEMAP_KEY = 'otc.basemap';
/** При отдалении (zoom меньше этого) векторная подложка автоматически уступает растровой карте OSM. */
const VECTOR_AUTO_OFF_ZOOM = 13;
let basemapPref: BasemapMode = 'satellite';
try {
  const saved = localStorage.getItem(BASEMAP_KEY);
  if (saved === 'vector' || saved === 'osm' || saved === 'satellite') basemapPref = saved;
} catch { /* приватный режим */ }
let basemapEffective: BasemapMode = basemapPref;
let basemapAutoSwitched = false;
let basemapEsriFallback = false;
let basemapVectorAutoOff = false;
function computeBasemapEffective(): BasemapMode {
  let mode: BasemapMode = basemapEsriFallback ? 'vector' : basemapPref;
  if (mode === 'vector' && map.getZoom() < VECTOR_AUTO_OFF_ZOOM) mode = 'osm';
  return mode;
}
function applyDetailStyle(): void {
  applyMapDetailStyle(map, {
    simple: !proUi,
    stopsMode: uiMode === 'stops',
    vector: basemapEffective === 'vector',
  });
}
function basemapHintText(mode: BasemapMode): string {
  if (mode === 'satellite') {
    return use2D
      ? 'Данные © участники OpenStreetMap. Подложка и подписи © Esri.'
      : 'Данные © участники OpenStreetMap. Подложка © Esri. Подписи © OpenFreeMap.';
  }
  if (mode === 'vector') return 'Данные и подложка © участники OpenStreetMap. Подписи © OpenFreeMap.';
  return 'Данные и подложка © участники OpenStreetMap (openstreetmap.org/copyright).';
}
function applyBasemapUi(silent = false): void {
  const next = computeBasemapEffective();
  const vectorAutoOffNow = basemapPref === 'vector' && !basemapEsriFallback && next === 'osm';
  if (!silent) {
    if (vectorAutoOffNow && !basemapVectorAutoOff) {
      setStatus('На отдалении векторная подложка отключена автоматически — показана растровая карта OSM (приблизьте для возврата к вектору)');
    } else if (!vectorAutoOffNow && basemapVectorAutoOff && basemapPref === 'vector') {
      setStatus('Векторная подложка из данных OSM снова включена');
    }
  }
  basemapEffective = next;
  basemapVectorAutoOff = vectorAutoOffNow;
  setBasemapMode(map, basemapEffective);
  applyDetailStyle();
  const buttons: Array<[string, BasemapMode]> = [
    ['basemap-sat', 'satellite'],
    ['basemap-osm', 'osm'],
    ['basemap-vec', 'vector'],
  ];
  for (const [id, mode] of buttons) {
    const button = document.getElementById(id);
    const active = basemapEffective === mode;
    button?.classList.toggle('active', active);
    button?.setAttribute('aria-pressed', String(active));
  }
  const hint = document.getElementById('basemap-hint');
  if (hint) hint.textContent = basemapHintText(basemapEffective);
}
function setBasemapPreference(mode: BasemapMode): void {
  basemapAutoSwitched = true;
  basemapEsriFallback = false;
  basemapPref = mode;
  try { localStorage.setItem(BASEMAP_KEY, mode); } catch { /* не критично */ }
  basemapVectorAutoOff = false;
  applyBasemapUi(true);
  const messages: Record<BasemapMode, string> = {
    satellite: 'Спутниковая подложка Esri',
    osm: 'Растровая карта OpenStreetMap (tile.openstreetmap.org)',
    vector: 'Векторная подложка из данных OSM',
  };
  if (mode === 'vector' && basemapEffective === 'osm') {
    setStatus('На этом отдалении векторная подложка отключена автоматически — показана растровая карта OSM; приблизьте карту, чтобы вернуться к вектору');
  } else {
    setStatus(messages[mode]);
  }
}

function stopModeForRpt(tags: Record<string, string>): string {
  const railway = (tags.railway ?? '').toLowerCase();
  if (railway === 'tram' || tags.tram === 'yes' || railway === 'tram_stop') return 'tram';
  if (railway || tags.train === 'yes' || tags.subway === 'yes') return 'rail';
  if (tags.trolleybus === 'yes') return 'trolleybus';
  return 'bus';
}

// Режим интерфейса: простой игровой (минимум кнопок, по умолчанию) и Pro (все поля/теги/слои/история).
const PRO_UI_KEY = 'otc.uiPro';
let proUi = false;
try { proUi = localStorage.getItem(PRO_UI_KEY) === '1'; } catch { /* приватный режим */ }
function syncProToggle(): void {
  document.body.classList.toggle('pro-ui', proUi);
  const welcomePro = document.getElementById('welcome-pro-switch') as HTMLInputElement | null;
  if (welcomePro) welcomePro.checked = proUi;
  const button = document.getElementById('pro-toggle');
  button?.classList.toggle('active', proUi);
  button?.setAttribute('aria-pressed', String(proUi));
  if (button) {
    button.title = proUi
      ? 'Pro-режим включён: все поля, теги, слои и история'
      : 'Простой режим: минимум кнопок. Включите Pro для полей тегов, слоёв и истории';
  }
}
function setProUi(on: boolean): void {
  proUi = on;
  try { localStorage.setItem(PRO_UI_KEY, on ? '1' : '0'); } catch { /* не критично */ }
  syncProToggle();
  if (!on) {
    resetRoadNodeEditor();
    if (xmasAddMode) setXmasAddMode(false);
  }
  updateProTip();
  // В Pro возвращаем видимость слоёв по чипам; в простом — свои правила для
  // домов и адресов (сразу, без перезагрузки).
  if (on) restoreLayerChips();
  applyBasemapUi();
  updateRoadNodeUi();
  layoutPanels();
  // Кнопки +/− и добавление по номеру relation зависят от Pro-режима:
  // перерисовываем окошко мастера сразу, не дожидаясь перевыбора маршрута.
  updateMasterDock();
  setDriveStatus(on ? 'Pro-режим включён — все поля, теги, слои и история' : 'Простой режим — минимум кнопок');
}

// Обучающие всплывающие подсказки (показываются один раз каждую).
const TIPS_KEY = 'otc.tips';
const shownTips = new Set<string>();
try {
  const saved = JSON.parse(localStorage.getItem(TIPS_KEY) ?? '[]');
  if (Array.isArray(saved)) for (const item of saved) if (typeof item === 'string') shownTips.add(item);
} catch { /* приватный режим */ }
let tipTimer: number | undefined;
function hideTip(): void {
  document.getElementById('tip-toast')?.classList.add('hidden');
  if (tipTimer !== undefined) {
    window.clearTimeout(tipTimer);
    tipTimer = undefined;
  }
}
function showTip(id: string, title: string, text: string): void {
  if (shownTips.has(id)) return;
  shownTips.add(id);
  try { localStorage.setItem(TIPS_KEY, JSON.stringify([...shownTips])); } catch { /* не критично */ }
  const toast = document.getElementById('tip-toast');
  if (!toast) return;
  const titleEl = document.getElementById('tip-title');
  const textEl = document.getElementById('tip-text');
  if (titleEl) titleEl.textContent = t(title);
  if (textEl) textEl.textContent = t(text);
  toast.classList.remove('hidden');
  if (tipTimer !== undefined) window.clearTimeout(tipTimer);
  tipTimer = window.setTimeout(hideTip, 9000);
}

// Новогодний слой (ёлки, катки, лыжни): включён по умолчанию, кнопка 🎄 в шапке панели.
const XMAS_ENABLED_KEY = 'otc.xmas';
/** Зимний сезон (декабрь–февраль): новогодний слой доступен только в это время. */
function isWinterSeason(date = new Date()): boolean {
  const month = date.getMonth();
  return month === 11 || month === 0 || month === 1;
}
const xmasSeason = isWinterSeason();
let xmasPref = true;
try { xmasPref = localStorage.getItem(XMAS_ENABLED_KEY) !== '0'; } catch { /* приватный режим */ }
let xmasEnabled = xmasSeason && xmasPref;
function applyXmasVisible(on: boolean, persist: boolean): void {
  xmasEnabled = on;
  if (persist) {
    try { localStorage.setItem(XMAS_ENABLED_KEY, on ? '1' : '0'); } catch { /* не критично */ }
  }
  const button = document.getElementById('xmas-toggle') as HTMLButtonElement | null;
  button?.classList.toggle('active', on);
  button?.classList.toggle('season-off', !xmasSeason);
  button?.setAttribute('aria-pressed', String(on));
  if (button) {
    button.disabled = !xmasSeason;
    button.title = xmasSeason
      ? 'Зимний слой: ёлки, катки, лыжни — выключить/включить'
      : 'Зимний слой: показывается только зимой (декабрь–февраль)';
  }
  xmas3d.setVisible(on);
  if (map.getLayer('xmas-3d')) {
    map.setLayoutProperty('xmas-3d', 'visibility', on ? 'visible' : 'none');
  }
}
function setXmasEnabled(on: boolean): void {
  // Не зимой слой всегда выключен, кнопка неактивна; сохранённую зимнюю настройку не трогаем.
  if (!xmasSeason) {
    applyXmasVisible(false, false);
    return;
  }
  applyXmasVisible(on, true);
}
const statusEl = document.getElementById('status') as HTMLDivElement;
const followEl = document.getElementById('follow') as HTMLInputElement;
const driveStatusEl = document.getElementById('drive-status') as HTMLDivElement;
const junctionEl = document.getElementById('junction') as HTMLDivElement;
const stopPromptEl = document.getElementById('stop-prompt') as HTMLDivElement;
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
let pendingAutoLoad = false;
let suppressFollowUntil = 0;
let lastLoadedBBox: BBox | null = null;
const OUTDOOR_MODES: RouteMode[] = ['bicycle', 'foot', 'horse', 'ski'];
const activeModes = new Set<RouteMode>(['bus', 'tram', 'trolleybus', ...OUTDOOR_MODES]);
let selectedRouteKey: string | null = null;
/** id выбранного отношения: ключ группы может измениться после правки тегов ref/name. */
let selectedRouteRelationId: number | null = null;
/** Маршруты, выбранные для одновременного показа на карте в режиме «Просмотр». */
const viewPinnedRoutes = new Set<string>();
const fullRelations = new Set<number>();
/** Неполная загрузка маршрутов (Pro): видимая часть + начало и конец, без /full. */
let partialRelationsPref = false;
try { partialRelationsPref = localStorage.getItem('otc.partialRelations') === '1'; } catch { /* ignore */ }
const partialRelations = new Set<number>();
const partialRelationLoads = new Map<number, Promise<void>>();
function partialLoadingActive(): boolean {
  return proUi && partialRelationsPref;
}
function syncPartialRelationsToggle(): void {
  const btn = document.getElementById('partial-relations-toggle') as HTMLButtonElement | null;
  if (!btn) return;
  btn.classList.toggle('active', partialRelationsPref);
  btn.setAttribute('aria-pressed', String(partialRelationsPref));
  btn.title = partialRelationsPref
    ? 'Неполная загрузка маршрутов включена: при выборе загружаются только видимые дороги + начало и конец'
    : 'Неполная загрузка маршрутов: при выборе маршрута подгружаются только видимые дороги плюс начало и конец, без полной выгрузки всего отношения';
}
const loadedAreas: BBox[] = [];
let graph: RoadGraph | null = null;
let stopCandidates: StopCandidate[] = [];
let platformCandidates: PlatformCandidate[] = [];
let drive: DriveController | null = null;
let driving = false;
let wirePromptPause = false;
const trolleyChecked = new Set<number>();
/** Стартовая остановка без платформы: ждём клик по карте, где поставить новую платформу. */
let pickingStartPlatformFor: StopCandidate | null = null;
/** Платформа, созданная/выбранная для старта: добавим её в маршрут при запуске. */
let preparedStartPlatform: PlatformCandidate | null = null;
let startPairPlatformToAdd: PlatformCandidate | null = null;
let draft: RouteDraft | null = null;

/**
 * Единый список ориентиров: несколько маршрутов и несколько GPX-треков одновременно.
 *
 * Ориентиры — только визуальная подсказка при рисовании/изменении маршрута:
 * они не попадают в черновик, экспорт и OSM. Маршруты рисуются яркими линиями,
 * их остановки — конусами; GPX-треки — объёмными цветными линиями.
 */
const GPX_TRACK_KEY_OLD = 'otc.gpxTrack.v1';
const REFERENCE_TRACKS_KEY = 'otc.referenceTracks.v1';
const DRAFT_REFERENCE_KEY_OLD = 'otc.draftReferenceRoute.v1';
const REFERENCE_ROUTES_KEY = 'otc.referenceRoutes.v1';

function normalizeGpxTrack(raw: unknown): GpxTrack | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.name !== 'string' || !Array.isArray(record.segments)) return null;
  const segments: LonLat[][] = [];
  for (const rawSegment of record.segments) {
    if (!Array.isArray(rawSegment)) continue;
    const segment: LonLat[] = [];
    for (const rawPoint of rawSegment) {
      if (!Array.isArray(rawPoint) || rawPoint.length < 2) continue;
      const lon = Number(rawPoint[0]);
      const lat = Number(rawPoint[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      if (Math.abs(lon) > 180 || Math.abs(lat) > 90) continue;
      segment.push([lon, lat]);
    }
    if (segment.length >= 2) segments.push(segment);
  }
  if (segments.length === 0) return null;
  const pointCount = Number(record.pointCount);
  const lengthM = Number(record.lengthM);
  return {
    name: record.name.trim() || 'GPX-трек',
    segments,
    pointCount: Number.isFinite(pointCount) && pointCount > 0
      ? pointCount
      : segments.reduce((sum, segment) => sum + segment.length, 0),
    lengthM: Number.isFinite(lengthM) && lengthM > 0 ? lengthM : 0,
  };
}

function loadStoredReferenceTracks(): GpxTrack[] {
  try {
    const raw = JSON.parse(localStorage.getItem(REFERENCE_TRACKS_KEY) ?? 'null');
    if (Array.isArray(raw)) {
      return raw.map(normalizeGpxTrack).filter((track): track is GpxTrack => !!track);
    }
  } catch { /* приватный режим или битый JSON */ }
  try {
    const old = normalizeGpxTrack(JSON.parse(localStorage.getItem(GPX_TRACK_KEY_OLD) ?? 'null'));
    if (old) return [old];
  } catch { /* приватный режим */ }
  return [];
}

function loadStoredReferenceRouteIds(): number[] {
  try {
    const raw = JSON.parse(localStorage.getItem(REFERENCE_ROUTES_KEY) ?? 'null');
    if (Array.isArray(raw)) {
      const ids = raw.map((value) => Number(value)).filter((id) => Number.isInteger(id) && id > 0);
      return [...new Set(ids)];
    }
  } catch { /* приватный режим или битый JSON */ }
  try {
    const old = Number(localStorage.getItem(DRAFT_REFERENCE_KEY_OLD));
    if (Number.isInteger(old) && old > 0) return [old];
  } catch { /* приватный режим */ }
  return [];
}

let referenceGpxTracks: GpxTrack[] = loadStoredReferenceTracks();
let referenceRouteIds: number[] = loadStoredReferenceRouteIds();
let pendingReferenceGpxFiles: File[] = [];

function persistReferences(): void {
  try {
    if (referenceGpxTracks.length > 0) localStorage.setItem(REFERENCE_TRACKS_KEY, JSON.stringify(referenceGpxTracks));
    else localStorage.removeItem(REFERENCE_TRACKS_KEY);
    if (referenceRouteIds.length > 0) localStorage.setItem(REFERENCE_ROUTES_KEY, JSON.stringify(referenceRouteIds));
    else localStorage.removeItem(REFERENCE_ROUTES_KEY);
    localStorage.removeItem(GPX_TRACK_KEY_OLD);
    localStorage.removeItem(DRAFT_REFERENCE_KEY_OLD);
  } catch { /* переполнение хранилища — ориентиры останутся только в памяти */ }
}

function gpxTrackSummary(track: GpxTrack): string {
  const length = track.lengthM >= 1000
    ? (track.lengthM / 1000).toFixed(track.lengthM >= 10000 ? 0 : 1) + ' км'
    : Math.round(track.lengthM) + ' м';
  return '«' + track.name + '» · ' + track.pointCount + ' точек · ' + length;
}

function referenceRouteRelation(id: number): OsmRelation | null {
  if (deletedRelations.has(id)) return null;
  return data.relations.get(id) ?? null;
}

function referenceRouteGroup(id: number): RouteGroup | null {
  if (deletedRelations.has(id)) return null;
  return groupRoutes(routeRelations()).find((group) => group.relation.id === id) ?? null;
}

function referenceGroupsList(): RouteGroup[] {
  return referenceRouteIds
    .map((id) => referenceRouteGroup(id))
    .filter((group): group is RouteGroup => !!group);
}

function referenceRelationsList(): OsmRelation[] {
  const out: OsmRelation[] = [];
  const seen = new Set<number>();
  for (const id of referenceRouteIds) {
    const relation = referenceRouteGroup(id)?.relation ?? referenceRouteRelation(id);
    if (!relation || seen.has(relation.id)) continue;
    seen.add(relation.id);
    out.push(relation);
  }
  return out;
}

function referenceCountsText(): string {
  const parts: string[] = [];
  if (referenceRouteIds.length > 0) parts.push('маршрутов: ' + referenceRouteIds.length);
  if (referenceGpxTracks.length > 0) parts.push('GPX-треков: ' + referenceGpxTracks.length);
  return parts.join(', ');
}

function updateGpxUi(): void {
  const counts = referenceCountsText();
  const startStatus = document.getElementById('start-gpx-status');
  if (startStatus) {
    startStatus.classList.remove('error');
    startStatus.textContent = counts
      ? 'Ориентиры: ' + counts + '. Выберите старт — ориентиры будут видны при вождении (яркие линии/конусы на карте).'
      : '';
  }
  const modifyInfo = document.getElementById('modify-gpx-info');
  if (modifyInfo) {
    modifyInfo.textContent = counts
      ? 'Ориентиры: ' + counts + ' — показаны на карте'
      : 'Ориентир: маршруты и GPX-треки (необязательно)';
  }
  document.getElementById('modify-gpx-clear')?.classList.toggle('hidden', referenceRouteIds.length === 0 && referenceGpxTracks.length === 0);
}

function syncGpxTrackLayer(): void {
  routes3d.setGpxTracks(referenceGpxTracks.map((track, index) => ({
    segments: track.segments,
    color: GPX_TRACK_COLORS[index % GPX_TRACK_COLORS.length],
  })));
}

function fitGpxTracks(tracks: GpxTrack[]): void {
  if (tracks.length === 0) return;
  const bounds = gpxTrackBounds({
    name: '',
    segments: tracks.flatMap((track) => track.segments),
    pointCount: 0,
    lengthM: 0,
  });
  if (!bounds) return;
  const spanLon = bounds.east - bounds.west;
  const spanLat = bounds.north - bounds.south;
  if (spanLon < 0.0002 && spanLat < 0.0002) {
    map.flyTo({
      center: [(bounds.west + bounds.east) / 2, (bounds.south + bounds.north) / 2],
      zoom: Math.max(map.getZoom(), 16),
      duration: 600,
    });
    return;
  }
  const padLon = Math.max(0.0005, spanLon * 0.08);
  const padLat = Math.max(0.0005, spanLat * 0.08);
  suppressFollowUntil = Date.now() + 1200;
  map.fitBounds([
    [bounds.west - padLon, bounds.south - padLat],
    [bounds.east + padLon, bounds.north + padLat],
  ], { padding: 70, pitch: 45, bearing: 0, duration: 700 });
}

function updateDraftReferenceUi(): void {
  const list = document.getElementById('reference-list');
  const empty = document.getElementById('reference-empty');
  if (list) {
    list.textContent = '';
    for (const id of referenceRouteIds.slice()) {
      const group = referenceRouteGroup(id);
      const relation = group?.relation ?? referenceRouteRelation(id);
      const row = document.createElement('div');
      row.className = 'reference-item';
      const text = document.createElement('span');
      text.className = 'reference-item-text';
      if (relation) {
        const label = group?.label ?? ((relation.tags.ref || relation.tags.name || ('#' + id)).trim());
        const name = relation.tags.name ?? group?.name ?? '';
        const wayCount = relation.members.filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role)).length;
        const stopCount = relation.members.filter((member) => member.type === 'node'
          && (isStopRole(member.role) || isPlatformMemberRole(member.role))).length;
        text.textContent = '🧭 ' + label + (name && name !== label ? ' · ' + name : '')
          + ' · дорог: ' + wayCount + ', остановок: ' + stopCount
          + (wayCount === 0 ? ' (только остановки)' : '');
      } else {
        text.textContent = '🧭 Маршрут #' + id + ' — не загружен или удалён';
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'reference-remove';
      remove.textContent = '×';
      remove.title = 'Убрать маршрут из ориентиров';
      remove.addEventListener('click', () => removeReferenceRoute(id));
      row.append(text, remove);
      list.appendChild(row);
    }
    referenceGpxTracks.forEach((track, index) => {
      const row = document.createElement('div');
      row.className = 'reference-item';
      const text = document.createElement('span');
      text.className = 'reference-item-text';
      text.textContent = '📁 GPX: ' + gpxTrackSummary(track);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'reference-remove';
      remove.textContent = '×';
      remove.title = 'Убрать GPX-трек из ориентиров';
      remove.addEventListener('click', () => removeReferenceTrack(index));
      row.append(text, remove);
      list.appendChild(row);
    });
    empty?.classList.toggle('hidden', list.childElementCount > 0);
  }
  updateGpxUi();
}

function removeReferenceRoute(id: number): void {
  referenceRouteIds = referenceRouteIds.filter((entry) => entry !== id);
  persistReferences();
  updateDraftReferenceUi();
  render();
  updateRoutePanel();
  setDriveStatus('Маршрут убран из ориентиров');
}

function removeReferenceTrack(index: number): void {
  if (index < 0 || index >= referenceGpxTracks.length) return;
  const [removed] = referenceGpxTracks.splice(index, 1);
  persistReferences();
  syncGpxTrackLayer();
  updateDraftReferenceUi();
  setDriveStatus('GPX-трек «' + removed.name + '» убран из ориентиров');
}

function clearAllReferences(): void {
  if (referenceRouteIds.length === 0 && referenceGpxTracks.length === 0) return;
  referenceRouteIds = [];
  referenceGpxTracks = [];
  persistReferences();
  syncGpxTrackLayer();
  updateDraftReferenceUi();
  render();
  updateRoutePanel();
  setDriveStatus('Все ориентиры убраны с карты');
}

function addReferenceRouteIds(ids: number[]): number {
  let added = 0;
  for (const id of ids) {
    if (!Number.isInteger(id) || id <= 0 || referenceRouteIds.includes(id)) continue;
    referenceRouteIds.push(id);
    added++;
  }
  if (added > 0) {
    persistReferences();
    updateDraftReferenceUi();
    void ensureReferenceRouteLoaded();
    render();
    updateRoutePanel();
  }
  return added;
}

async function loadGpxTrackFiles(files: File[], opts: { fit?: boolean; quiet?: boolean } = {}): Promise<{ added: GpxTrack[]; errors: string[] }> {
  const added: GpxTrack[] = [];
  const errors: string[] = [];
  for (const file of files) {
    if (file.size > 25 * 1024 * 1024) {
      errors.push(file.name + ': файл больше 25 МБ');
      continue;
    }
    try {
      const text = await file.text();
      const track = parseGpxTrack(text, file.name);
      referenceGpxTracks.push(track);
      added.push(track);
    } catch (error) {
      errors.push(file.name + ': ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (added.length > 0) {
    persistReferences();
    syncGpxTrackLayer();
    updateDraftReferenceUi();
    if (opts.fit !== false && !driving) fitGpxTracks(added);
  }
  if (!opts.quiet) {
    const okText = added.length > 0
      ? 'Добавлено GPX-треков: ' + added.length + ' (' + added.map((track) => '«' + track.name + '»').join(', ') + ')'
      : 'GPX-треки не добавлены';
    const errText = errors.length > 0 ? ' · ошибки: ' + errors.join('; ') : '';
    setDriveStatus(okText + errText);
    if (errors.length > 0) setStatus('GPX: ' + errText.replace(/^ · /, ''), 'error');
    else if (added.length > 0) setStatus(okText);
  }
  return { added, errors };
}

function triggerGpxFilePicker(): void {
  const input = document.getElementById('gpx-file') as HTMLInputElement | null;
  if (!input) return;
  input.value = '';
  input.click();
}

function updatePickedReferenceGpxFiles(): void {
  const box = document.getElementById('reference-picked-gpx');
  if (!box) return;
  box.textContent = pendingReferenceGpxFiles.length > 0
    ? 'Выбрано файлов: ' + pendingReferenceGpxFiles.length + ' — ' + pendingReferenceGpxFiles.map((file) => file.name).join(', ')
    : 'Файлы не выбраны';
}

function openReferenceAddModal(): void {
  pendingReferenceGpxFiles = [];
  updatePickedReferenceGpxFiles();
  const box = document.getElementById('reference-route-options');
  if (box) {
    box.textContent = '';
    const selected = selectedGroup();
    const transit = visibleGroups()
      .filter(isTransitGroup)
      .slice()
      .sort((a, b) => routeCollator.compare(a.label || a.name, b.label || b.name));
    const available = transit.filter((group) => !referenceRouteIds.includes(group.relation.id));
    if (available.length === 0) {
      const muted = document.createElement('div');
      muted.className = 'reference-empty';
      muted.textContent = 'Все загруженные маршруты уже добавлены в ориентиры';
      box.appendChild(muted);
    } else {
      for (const group of available) {
        const label = document.createElement('label');
        label.className = 'reference-route-option';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.value = String(group.relation.id);
        if (selected && selected.relation.id === group.relation.id) check.checked = true;
        const span = document.createElement('span');
        span.textContent = group.label + ' · ' + group.name;
        label.append(check, span);
        box.appendChild(label);
      }
    }
  }
  document.getElementById('reference-add-modal')?.classList.remove('hidden');
  (document.getElementById('reference-add-confirm') as HTMLButtonElement | null)?.focus();
}

function closeReferenceAddModal(): void {
  document.getElementById('reference-add-modal')?.classList.add('hidden');
  pendingReferenceGpxFiles = [];
  updatePickedReferenceGpxFiles();
}

async function confirmReferenceAdd(): Promise<void> {
  const ids = Array.from(document.querySelectorAll<HTMLInputElement>('#reference-route-options input[type="checkbox"]:checked'))
    .map((input) => Number(input.value))
    .filter((id) => Number.isInteger(id) && id > 0);
  const files = pendingReferenceGpxFiles.slice();
  closeReferenceAddModal();
  const addedRoutes = addReferenceRouteIds(ids);
  const trackResult = files.length > 0
    ? await loadGpxTrackFiles(files, { quiet: true })
    : { added: [] as GpxTrack[], errors: [] as string[] };
  if (addedRoutes > 0 || trackResult.added.length > 0) {
    updateDraftReferenceUi();
    render();
    updateRoutePanel();
  }
  const bits: string[] = [];
  if (addedRoutes > 0) bits.push('маршрутов: ' + addedRoutes);
  if (trackResult.added.length > 0) bits.push('GPX-треков: ' + trackResult.added.length);
  const msg = bits.length > 0
    ? 'Добавлены ориентиры: ' + bits.join(', ') + (trackResult.errors.length > 0 ? ' · ошибки: ' + trackResult.errors.join('; ') : '')
    : 'Ничего не добавлено' + (trackResult.errors.length > 0 ? ': ' + trackResult.errors.join('; ') : '');
  setDriveStatus(msg);
  setStatus(msg, trackResult.errors.length > 0 && bits.length === 0 ? 'error' : 'info');
}

let referenceRoutesLoading = false;
async function ensureReferenceRouteLoaded(): Promise<void> {
  const partialActive = partialLoadingActive();
  const ids = referenceRouteIds.filter((id) => id > 0 && !(data.relations.has(id)
    && (fullRelations.has(id) || (partialActive && partialRelations.has(id)))));
  if (ids.length === 0) {
    updateDraftReferenceUi();
    return;
  }
  if (referenceRoutesLoading) return;
  referenceRoutesLoading = true;
  try {
    let changed = false;
    for (const id of ids) {
      try {
        if (partialActive) {
          // Ориентиры подчиняются тому же режиму неполной загрузки: видимая часть + начало и конец.
          let localChanged = false;
          if (!data.relations.has(id)) {
            const meta = await fetchRelation(id);
            mergeData(data, meta);
            applyLocalDataModifications(data);
            localChanged = true;
          }
          if (!routeIds.includes(id)) {
            routeIds.push(id);
            localChanged = true;
          }
          if (localChanged) {
            reapplyRoadEdits();
            refreshGraph(false);
          }
          await ensurePartialRelationById(id, { silent: true });
          changed = true;
        } else {
          const loaded = await fetchRelationFull(id);
          fullCache.set(id, loaded);
          mergeData(data, loaded);
          applyLocalDataModifications(data);
          reapplyRoadEdits();
          refreshGraph(false);
          fullRelations.add(id);
          partialRelations.delete(id);
          if (!routeIds.includes(id)) routeIds.push(id);
          changed = true;
        }
      } catch (error) {
        if (isOsmGoneError(error)) {
          removeReferenceRoute(id);
          continue;
        }
        console.warn('reference route load failed #' + id, error);
      }
    }
    if (changed) {
      render();
      updateRoutePanel();
    }
    updateDraftReferenceUi();
  } finally {
    referenceRoutesLoading = false;
  }
}
let frameId = 0;
let lastFrame = 0;
let savedCamera: { center: [number, number]; bearing: number; pitch: number; zoom: number } | null = null;
let startPoint: [number, number] | null = null;
let startLabel = 'старт';
let startStopCandidate: StopCandidate | null = null;
/** Старт выбран на платформе (существующей или свежесозданной), а не на остановке. */
let startPlatformCandidate: PlatformCandidate | null = null;
let pickingStart = false;
/** Режим «Обрезать черновик по карте»: клик по линии черновика убирает всё после точки. */
let pickingDraftCut = false;
type StartPickKind = 'existing' | 'road' | 'new';
let startPickKind: StartPickKind = 'road';
let pendingNewStartStop: SnapResult | null = null;
/** Как в прошлый раз выбирали старт — чтобы не спрашивать заново «существующая или новая». */
let lastStartPickMode: 'existing' | 'new' = 'existing';

type NewRouteKind = 'bus' | 'ebus' | 'trolleybus' | 'tram';
/** Тип транспорта нового маршрута, выбранный в стартовом визарде. */
let newRouteKind: NewRouteKind | null = null;
let wizardKind: NewRouteKind = 'bus';
let wizardRef = '';
let wizardBulbCount: 0 | 1 | 2 = 0;
let wizardBulbs: string[] = [];
let wizardStep: 0 | 1 | 2 = 0;
let wizardAfter: (() => void) | null = null;
/** В мастере копии не перезаписываем общие настройки нового маршрута. */
let wizardApplyConfig = true;
/** Кольцевой маршрут (roundtrip=yes), выбирается в мастере нового маршрута. */
let wizardRoundtrip = false;
/** Страна текущей области (ISO-код из Nominatim) — для языка автоназвания маршрута. */
const COUNTRY_KEY = 'otc.countryCode';
let detectedCountryCode = '';
try { detectedCountryCode = (localStorage.getItem(COUNTRY_KEY) ?? '').trim().toLowerCase(); } catch { /* приватный режим */ }
const CITY_KEY = 'otc.city';
let detectedCity = '';
try { detectedCity = (localStorage.getItem(CITY_KEY) ?? '').trim(); } catch { /* приватный режим */ }
function cityFromAddress(addr: Record<string, string> | undefined): string {
  if (!addr) return '';
  return (addr.city || addr.town || addr.village || addr.municipality || addr.county || '').trim();
}
function setDetectedCity(city: string | null | undefined): void {
  const value = (city ?? '').trim();
  if (!value || value === detectedCity) return;
  detectedCity = value;
  try { localStorage.setItem(CITY_KEY, value); } catch { /* не критично */ }
}
function routeNameLanguage(): string {
  return routeNameLanguageForCountry(detectedCountryCode);
}
function setDetectedCountry(code: string | null | undefined): void {
  const cc = (code ?? '').trim().toLowerCase();
  if (!/^[a-z]{2}$/.test(cc) || cc === detectedCountryCode) return;
  detectedCountryCode = cc;
  try { localStorage.setItem(COUNTRY_KEY, cc); } catch { /* не критично */ }
  pixelLayers?.routes.setLeftHandTraffic(isLeftHandTrafficCountry(cc));
  refreshRouteTagPlaceholders();
  drawRouteFace();
  const nameBox = document.getElementById('finish-name');
  if (nameBox) nameBox.textContent = routeTagValue('name') || routeTagDefaultName();
}
async function resolveCountryForPoint(lat: number, lon: number): Promise<void> {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 6000);
    const url = 'https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&addressdetails=1&accept-language=ru&lat='
      + lat.toFixed(6) + '&lon=' + lon.toFixed(6);
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    window.clearTimeout(timer);
    if (!res.ok) return;
    const data = await res.json() as { address?: Record<string, string> };
    setDetectedCountry(data.address?.country_code);
    setDetectedCity(cityFromAddress(data.address));
  } catch { /* не критично */ }
}
let welcomeJumpStandalone = false;
let wizardShowTitle = false;
let wizardEbusType = 'OC';
let wizardWireType = 'IMC';
const EBUS_TYPE_INFO: Record<string, string> = {
  IMC: 'IMC (In-Motion Charging) — динамическая подзарядка в движении под контактной сетью; на участках без проводов едет на батарее (ТУАХ).',
  OC: 'OC (Opportunity Charging) — ультрабыстрая подзарядка на маршруте: 5–20 минут на конечных или узловых остановках.',
  ONC: 'ONC (Overnight Charging) — ночная зарядка в парке 4–12 часов; тяжёлая батарея на всю смену.',
  'OC;ONC': 'OC;ONC — сочетание подзарядки на маршруте и ночной зарядки в парке.',
};
let resumeDraftDirectly = false;
let pendingStart = false;
let addStopMode = false;
let pendingStop: {
  lon: number; lat: number; mode: CreatedStop['mode']; wayId: number;
  platform: CreatedPlatformNode; defaultName: string;
} | null = null;
let stopFormApplyTimer: number | undefined;
const createdStops: CreatedStop[] = [];
let nextTempId = -1001;
let nextPlatformId = -2001;
interface CreatedPlatformNode {
  tempId: number;
  lon: number;
  lat: number;
  name: string;
  stopId: number;
  /** Вид транспорта владельца — нужен только чтобы выбрать highway=bus_stop или railway=platform. */
  mode?: CreatedStop['mode'];
  /** Правленые теги: полный набор вместо defaultPlatformTags. */
  tags?: Record<string, string>;
}
const createdPlatforms: CreatedPlatformNode[] = [];
/** Новые новогодние 3D-объекты (Pro): узлы xmas:feature, которые сразу видны в 3D-слое. */
const createdXmas: OsmNode[] = [];
let nextXmasId = -40001;
let xmasAddMode = false;
/** Pro-редактор точек дорог (только режим «Остановки»). */
let roadNodeEdit = false;
let roadInsertMode = false;
let selectedRoadNodeId: number | null = null;
let selectedRoadWayId: number | null = null;
let moveTargetRoadNode: number | null = null;
let nextRoadNodeId = -8001;
const createdRoadNodes: OsmNode[] = [];
const editedWayNodes = new Map<number, number[]>();
const originalWayNodes = new Map<number, number[]>();
const deletedRoadNodes = new Set<number>();
const deletedRelations = new Set<number>();
interface MapMarkerLike { setLngLat(value: unknown): MapMarkerLike; addTo(map: unknown): MapMarkerLike; remove(): void; }
function createMapMarker(options: { element: HTMLElement; anchor?: string }): MapMarkerLike {
  if (map2d) return new Map2DMarker(map2d, options) as unknown as MapMarkerLike;
  return new modules3d!.maplibre.Marker(options as never) as unknown as MapMarkerLike;
}
let roadNodeMarker: MapMarkerLike | null = null;
/** Исходные координаты узлов, которые были перенесены (для отмены и повторного применения). */
const nodeOriginalCoords = new Map<number, { lon: number; lat: number }>();
interface ExistingPlatformSel { id: number; type: 'node' | 'way'; name: string; lon: number; lat: number }
let selectedExistingPlatform: ExistingPlatformSel | null = null;
let selectedArea: { id: number; name: string; points: [number, number][]; kind: string } | null = null;
let outlineCache: OutlineGroup[] = [];
let lastPick: { x: number; y: number; index: number; time: number } | null = null;
let draftSnapshot: { ways: number; stops: number } | null = null;
let doubleStep = false;
let addMemberMode = false;
/** Ручная правка состава через контроллер — историю пишет вызывающий код. */
let manualMemberEdit = false;
let activeStopPoint: [number, number] | null = null;
let activeNear: NearStop | null = null;

function positionJunctionActions(): void {
  const el = document.getElementById('junction-actions');
  if (!el || el.classList.contains('hidden')) return;
  for (const button of Array.from(el.querySelectorAll<HTMLButtonElement>('button'))) {
    const lon = Number(button.dataset.lng);
    const lat = Number(button.dataset.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const pt = map.project([lon, lat]);
    button.style.left = pt.x + 'px';
    button.style.top = pt.y + 'px';
  }
}

function pointAlong(coords: [number, number][], meters: number): [number, number] {
  let acc = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = distanceMeters(coords[i - 1], coords[i]);
    if (acc + d >= meters) {
      const t = (meters - acc) / (d || 1);
      return [
        coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t,
        coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t,
      ];
    }
    acc += d;
  }
  return coords[coords.length - 1];
}

function positionStopActions(): void {
  const el = document.getElementById('stop-actions');
  if (!el) return;
  el.querySelectorAll<HTMLElement>('.stop-point-controls').forEach((box) => {
    const lng = Number(box.dataset.lng);
    const lat = Number(box.dataset.lat);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
    const pt = map.project([lng, lat]);
    box.style.left = pt.x + 'px';
    box.style.top = (pt.y + 34) + 'px';
  });
}
type UiMode = 'view' | 'route' | 'stops';
let uiMode: UiMode = 'view';

/** Ссылка на отношение в адресе: ?rel=15678293&mode=edit (или ?edit=… / ?view=…). */
function relationLinkFromUrl(): { id: number; mode: UiMode } | null {
  const params = new URLSearchParams(window.location.search);
  const editAlias = params.get('edit');
  const viewAlias = params.get('view');
  const relParam = params.get('rel');
  let raw: string | null = null;
  let mode: UiMode = 'view';
  if (editAlias && /^\d+$/.test(editAlias)) {
    raw = editAlias;
    mode = 'route';
  } else if (viewAlias && /^\d+$/.test(viewAlias)) {
    raw = viewAlias;
    mode = 'view';
  } else if (relParam && /^-?\d+$/.test(relParam)) {
    raw = relParam;
    const explicit = (params.get('mode') ?? '').toLowerCase();
    mode = explicit === 'edit' || explicit === 'route' ? 'route' : explicit === 'stops' ? 'stops' : 'view';
  }
  return raw === null ? null : { id: Number(raw), mode };
}
const initialRelationLink = relationLinkFromUrl();
/** Несохранённый маршрут из ссылки (?rel=-1): выбрать после восстановления черновика. */
let pendingSelectRelationId: number | null = null;
let syncUrlReady = false;

/** Держать в адресной строке ?rel=<id>&mode=view|edit|stops для выбранного маршрута. */
function syncRelationUrl(): void {
  if (!syncUrlReady) return;
  const url = new URL(window.location.href);
  url.searchParams.delete('view');
  url.searchParams.delete('edit');
  const group = selectedRouteKey ? visibleGroups().find((entry) => entry.key === selectedRouteKey) ?? null : null;
  if (group) {
    url.searchParams.set('rel', String(group.relation.id));
    url.searchParams.set('mode', uiMode === 'route' ? 'edit' : uiMode);
  } else {
    url.searchParams.delete('rel');
    url.searchParams.delete('mode');
  }
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
}
let routeFilterAll = false;
let routeQuery = '';
const routeCollator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });
let pendingPlatformForStop: StopCandidate | null = null;
let pendingStopForPlatform: ExistingPlatformSel | null = null;
let pickingExistingPlatformFor: { created?: CreatedStop; stop?: StopCandidate } | null = null;
let moveTargetExistingPlatform: ExistingPlatformSel | null = null;
let nextAreaId = -3001;
let platformTarget: CreatedStop | null = null;
const movedStops = new Map<number, { lon: number; lat: number }>();
const deletedStops = new Set<number>();
const newAreas: StopAreaDraft[] = [];
/** Новые stop_position, добавленные в существующее stop_area: id отношения → tempId стопов. */
const addedAreaStops = new Map<number, number[]>();
/**
 * Правленые теги существующих объектов: полный набор, только при отличии
 * от исходного. Попадают в экспорт (StopChanges.edited*).
 */
const editedNodes = new Map<number, Record<string, string>>();
const editedWays = new Map<number, Record<string, string>>();
const editedRelations = new Map<number, Record<string, string>>();
/** Теги stop_area, созданного вместе с платформой новой остановки (нет в newAreas). */
const createdAreaTags = new Map<number, Record<string, string>>();
let selectedStop: StopCandidate | null = null;
let selectedCreated: CreatedStop | null = null;
let selectedNewPlatform: CreatedStop | null = null;
let moveTarget: StopCandidate | null = null;
let moveTargetCreated: CreatedStop | null = null;
let moveTargetNewPlatform: CreatedStop | null = null;
/** Выбранная черновая платформа из createdPlatforms. */
let selectedDraftPlatform: CreatedPlatformNode | null = null;
let moveTargetDraftPlatform: CreatedPlatformNode | null = null;

interface HistoryEntry {
  label: string;
  undo: () => void;
  redo?: () => void;
}
const history: HistoryEntry[] = [];
const undone: HistoryEntry[] = [];

function refreshAfterChange(): void {
  render();
  renderCreatedStops();
  renderStopEdit();
}

function renderHistory(): void {
  const list = document.getElementById('history-list') as HTMLDivElement;
  const button = document.getElementById('history-undo') as HTMLButtonElement;
  if (!list || !button) return;
  list.textContent = '';
  if (history.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.textContent = 'Пока пусто';
    list.appendChild(empty);
  } else {
    for (let i = history.length - 1; i >= 0; i--) {
      const row = document.createElement('div');
      row.className = 'row';
      row.textContent = (i + 1) + '. ' + history[i].label;
      list.appendChild(row);
    }
  }
  button.disabled = history.length === 0;
  const redoButton = document.getElementById('history-redo') as HTMLButtonElement;
  if (redoButton) redoButton.disabled = !undone.some((entry) => !!entry.redo);
  renderPendingRouteDeletions();
  renderPendingRouteEdits();
  renderLocalDraftStatus();
  layoutPanels();
}

/** Всегда видимая строка о локальном черновике (он сохраняется в localStorage и после перезагрузки). */
function renderLocalDraftStatus(): void {
  const box = document.getElementById('local-draft-status');
  if (!box) return;
  const active = localDraftHasContent();
  box.classList.toggle('hidden', !active);
  box.textContent = '';
  if (!active) return;
  const bits: string[] = [];
  if (draft) bits.push('маршрут: ' + draft.ways.length + ' way');
  if (createdStops.length) bits.push('новых остановок: ' + createdStops.length);
  if (createdPlatforms.length) bits.push('новых платформ: ' + createdPlatforms.length);
  if (newAreas.length) bits.push('stop_area: ' + newAreas.length);
  if (pendingModifiedRouteXmlParts.length) bits.push('изменённых маршрутов: ' + pendingModifiedRouteXmlParts.length);
  if (importedOsmParts.length) bits.push('импортированный .osm');
  if (movedStops.size) bits.push('перенесено остановок: ' + movedStops.size);
  const extra = createdXmas.length + editedNodes.size + editedWays.size + editedRelations.size + disabledRoutes.size
    + locallyModifiedNodes.size + locallyModifiedWays.size + locallyModifiedRelations.size;
  if (extra) bits.push('прочих правок: ' + extra);
  const label = document.createElement('span');
  label.textContent = 'Локальный черновик: ' + (bits.length ? bits.join(' · ') : 'есть несохранённые правки');
  label.title = 'Хранится в браузере (localStorage) и восстанавливается после перезагрузки. В OSM ещё не отправлено.';
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.textContent = 'Очистить';
  clear.title = 'Убрать локальный черновик и все несохранённые правки (в OSM ничего не отправляется)';
  wireClearLocalEditsButton(clear, 'Очистить');
  box.append(label, clear);
}

/** Кнопка очистки локального черновика: первый клик — подтверждение, второй — очистка. */
function wireClearLocalEditsButton(button: HTMLButtonElement, idleText: string): void {
  let armed = false;
  let timer: number | undefined;
  button.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      button.textContent = 'Точно очистить?';
      timer = window.setTimeout(() => {
        armed = false;
        if (button.isConnected) button.textContent = idleText;
      }, 4000);
      return;
    }
    if (timer !== undefined) window.clearTimeout(timer);
    armed = false;
    button.textContent = idleText;
    resetPendingStateAfterUpload();
    saveLocalDraftNow();
    const msg = 'Локальные несохранённые правки очищены (в OSM ничего не отправлялось)';
    setStatus(msg);
    setDriveStatus(msg);
  });
}

/** Удалённые, но ещё не загруженные в OSM маршруты: показываем в истории с кнопкой возврата. */
function renderPendingRouteDeletions(): void {
  const box = document.getElementById('pending-deletions');
  if (!box) return;
  const deleted = [...deletedRelations]
    .map((id) => data.relations.get(id))
    .filter((rel): rel is OsmRelation => !!rel
      && (rel.tags.type === 'route' || rel.tags.type === 'route_master' || !!rel.tags.route || !!rel.tags.route_master));
  box.textContent = '';
  box.classList.toggle('hidden', deleted.length === 0);
  if (deleted.length === 0) return;
  const title = document.createElement('div');
  title.className = 'pending-deletions-title';
  title.textContent = 'Удалённые маршруты (ещё не загружены в OSM) — можно вернуть:';
  box.appendChild(title);
  for (const rel of deleted) {
    const row = document.createElement('div');
    row.className = 'pending-deletion-row';
    const label = document.createElement('span');
    const name = rel.tags.name || rel.tags.ref || ('#' + rel.id);
    label.textContent = name + ' · relation #' + rel.id;
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.textContent = '↩ Вернуть';
    restore.title = 'Отменить удаление этого маршрута и вернуть его на карту и в список';
    restore.addEventListener('click', () => restoreDeletedRoute(rel.id));
    row.append(label, restore);
    box.appendChild(row);
  }
}

/** Название и владелец pending-XML части (для списка несохранённых изменений маршрутов). */
function pendingRouteEditInfo(part: string): { ownerId: number | null; label: string; isNew: boolean } {
  const ownerId = pendingXmlPartOwnerId(part);
  const relBlocks = [...part.matchAll(/<relation\b[^>]*\bid="(-?\d+)"[^>]*>([\s\S]*?)<\/relation>/g)];
  const owner = relBlocks.find((match) => Number(match[1]) === ownerId) ?? relBlocks[relBlocks.length - 1];
  const body = owner?.[2] ?? '';
  const name = decodeXmlText(/<tag k="name" v="([^"]*)"/.exec(body)?.[1] ?? '');
  const ref = decodeXmlText(/<tag k="ref" v="([^"]*)"/.exec(body)?.[1] ?? '');
  return {
    ownerId,
    label: name || (ref ? '№ ' + ref : '') || ('#' + String(ownerId ?? '?')),
    isNew: ownerId !== null && ownerId < 0,
  };
}

/** Показать несохранённые изменения маршрутов из очереди с возможностью убрать их из экспорта/загрузки. */
function renderPendingRouteEdits(): void {
  const box = document.getElementById('pending-route-edits');
  if (!box) return;
  box.textContent = '';
  const count = pendingModifiedRouteXmlParts.length;
  box.classList.toggle('hidden', count === 0);
  if (count === 0) return;
  const head = document.createElement('div');
  head.className = 'pending-route-edits-head';
  const title = document.createElement('div');
  title.className = 'pending-route-edits-title';
  title.textContent = 'Несохранённые изменения маршрутов (ещё не в OSM): ' + count;
  head.appendChild(title);
  if (count > 1) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = 'Убрать все';
    clear.title = 'Убрать все несохранённые изменения маршрутов из очереди. Текущий черновик нового маршрута и правки остановок не затрагиваются';
    let armed = false;
    let timer: number | undefined;
    clear.addEventListener('click', () => {
      if (!armed) {
        armed = true;
        clear.textContent = 'Точно убрать все?';
        timer = window.setTimeout(() => {
          armed = false;
          if (clear.isConnected) clear.textContent = 'Убрать все';
        }, 4000);
        return;
      }
      if (timer !== undefined) window.clearTimeout(timer);
      const parts = pendingModifiedRouteXmlParts.slice();
      const names = [...new Set(parts.map((part) => pendingRouteEditInfo(part).label))];
      discardPendingRouteEdits(parts, 'несохранённые изменения маршрутов (' + parts.length + ')'
        + (names.length ? ': ' + names.slice(0, 5).join(', ') + (names.length > 5 ? ' …' : '') : ''));
    });
    head.appendChild(clear);
  }
  box.appendChild(head);
  for (const part of pendingModifiedRouteXmlParts) {
    const info = pendingRouteEditInfo(part);
    const row = document.createElement('div');
    row.className = 'pending-route-edit-row';
    const label = document.createElement('span');
    const idText = info.ownerId !== null && info.ownerId > 0 ? ' · #' + info.ownerId : '';
    label.textContent = (info.isNew ? 'новый маршрут' : 'изменён маршрут') + ' «' + info.label + '»' + idText;
    label.title = 'Эти несохранённые правки войдут в экспорт и загрузку, пока не убраны из очереди';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = 'Убрать несохранённые правки этого маршрута из очереди (не отправлять в OSM)';
    remove.addEventListener('click', () => discardPendingRouteEdits([part], info.label));
    row.append(label, remove);
    box.appendChild(row);
  }
}

/** Убрать pending-XML части маршрутов из очереди и локальных правок (в OSM ничего не отправляется). */
function discardPendingRouteEdits(parts: string[], label: string): void {
  if (parts.length === 0) return;
  const removeSet = new Set(parts);
  for (let i = pendingModifiedRouteXmlParts.length - 1; i >= 0; i--) {
    if (removeSet.has(pendingModifiedRouteXmlParts[i])) pendingModifiedRouteXmlParts.splice(i, 1);
  }
  const ownerIds = new Set<number>();
  for (const part of parts) {
    const id = pendingXmlPartOwnerId(part);
    if (id !== null) ownerIds.add(id);
  }
  let removedLoaded = 0;
  for (const id of ownerIds) {
    const wasLocal = locallyModifiedRelations.has(id);
    locallyModifiedRelations.delete(id);
    editedRelations.delete(id);
    disabledRoutes.delete(id);
    if (wasLocal && data.relations.has(id)) {
      data.relations.delete(id);
      fullRelations.delete(id);
      routeIds = routeIds.filter((entry) => entry !== id);
      removedLoaded++;
      if (selectedGroup()?.relation.id === id) {
        selectedRouteKey = null;
        selectedRouteRelationId = null;
        routes3d.setSelected(null, false);
      }
    }
  }
  refreshGraph(false);
  render();
  updateRoutePanel();
  updateRunButtons();
  updateExportButton();
  renderHistory();
  syncRelationUrl();
  scheduleLocalDraftSave();
  const message = 'Убрано из очереди несохранённых изменений: ' + label
    + (removedLoaded > 0 ? ' · исходные данные этих маршрутов подгрузятся из OSM заново' : '');
  setStatus(message);
  setDriveStatus(message);
}

function restoreDeletedRoute(id: number): void {
  const rel = data.relations.get(id);
  if (!rel || !deletedRelations.has(id)) return;
  deletedRelations.delete(id);
  for (const [masterId, set] of [...pendingMasterRemovals]) {
    if (!set.has(id)) continue;
    const next = new Set(set);
    next.delete(id);
    if (next.size === 0) pendingMasterRemovals.delete(masterId);
    else pendingMasterRemovals.set(masterId, next);
  }
  render();
  updateRoutePanel();
  updateRunButtons();
  updateExportButton();
  renderHistory();
  scheduleLocalDraftSave();
  const label = rel.tags.name || rel.tags.ref || ('#' + id);
  const message = 'Маршрут «' + label + '» возвращён — удаление отменено';
  setStatus(message);
  setDriveStatus(message);
}

function pushHistory(label: string, undo: () => void, redo?: () => void): void {
  history.push({ label, undo, redo });
  undone.length = 0;
  renderHistory();
  scheduleLocalDraftSave();
}

function undoLast(): void {
  const entry = history.pop();
  if (!entry) return;
  entry.undo();
  undone.push(entry);
  renderHistory();
  refreshAfterChange();
  setDriveStatus('Отменено: ' + entry.label);
}

function redoLast(): void {
  const entry = undone.pop();
  if (!entry || !entry.redo) return;
  entry.redo();
  history.push(entry);
  renderHistory();
  refreshAfterChange();
  setDriveStatus('Повторено: ' + entry.label);
}
let driveSpeed = 4;
let drivePaused = false;
let fleetPaused = false;
let prefetchBaseTimer: number | undefined;
let prefetchMediumTimer: number | undefined;
let prefetchFullTimer: number | undefined;
/** Тяжёлые 3D-слои отложены до остановки/паузы записи, чтобы не подвешивать рисование. */
let prefetchHeavyPending = false;
const surroundingsPrefetcher = new SurroundingsPrefetcher({
  concurrency: 2,
  onTile: (loaded, tile) => applyDrivePrefetch(loaded, tile.bbox),
  onError: (tile, error) => {
    if (isOsmRateLimitError(error)) {
      const sec = Math.max(1, Math.ceil((error.retryAfterMs || 60000) / 1000));
      console.warn('OSM API 429: загрузка окружения на паузе ' + sec + ' с (дальше продолжится автоматически)');
      if (driving) setDriveStatus('OSM API временно ограничил загрузку — ждём ' + sec + ' с и продолжаем автоматически…');
      return;
    }
    console.warn('surroundings prefetch failed', tile.key, error);
  },
});

interface GeoPoint { lat: number; lon: number; }

function validLatLon(lat: number, lon: number): GeoPoint | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat, lon };
}

function latLonFromPair(a: number, b: number): GeoPoint | null {
  if (Math.abs(a) <= 90 && Math.abs(b) <= 180) return validLatLon(a, b);
  if (Math.abs(a) <= 180 && Math.abs(b) <= 90) return validLatLon(b, a);
  return null;
}

function dmsToDecimal(deg: number, min: number, sec: number, hemi: string): number {
  let value = Math.abs(deg) + (min || 0) / 60 + (sec || 0) / 3600;
  if (deg < 0) value = -value;
  if (hemi === 'S' || hemi === 'W' || hemi === 'Ю' || hemi === 'З') value = -Math.abs(value);
  return value;
}

/** Разбор координат из строки: десятичные, DMS, ссылки OSM/Google/Яндекс, полушария. */
function parseGeoInput(raw: string): GeoPoint | null {
  const text = raw.trim();
  if (!text) return null;
  // Ссылки: наш/OSM хеш #zoom/lat/lon или #map=zoom/lat/lon
  let m = text.match(/#(?:map=)?[\d.]+\/(-?\d+(?:[.,]\d+)?)\/(-?\d+(?:[.,]\d+)?)/);
  if (m) return validLatLon(+m[1].replace(',', '.'), +m[2].replace(',', '.'));
  // OSM ?mlat=..&mlon=..
  const mlat = text.match(/[?&]mlat=(-?\d+(?:\.\d+)?)/);
  const mlon = text.match(/[?&]mlon=(-?\d+(?:\.\d+)?)/);
  if (mlat && mlon) return validLatLon(+mlat[1], +mlon[1]);
  // Google Maps @lat,lon
  m = text.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (m) return validLatLon(+m[1], +m[2]);
  // Google: ?q=lat,lon / query=lat,lon
  m = text.match(/[?&](?:q|query)=(-?\d+(?:\.\d+)?)(?:%2C|,)(-?\d+(?:\.\d+)?)/i);
  if (m) return latLonFromPair(+m[1], +m[2]);
  // Google data-блоб: !3dlat!4dlon (например, из ссылки на место)
  m = text.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (m) return validLatLon(+m[1], +m[2]);
  m = text.match(/!2d(-?\d+(?:\.\d+)?)!3d(-?\d+(?:\.\d+)?)/);
  if (m) return validLatLon(+m[2], +m[1]);
  // Яндекс: ll=lon,lat / pt=lon,lat / whatshere[point]=lon,lat
  m = text.match(/(?:[?&](?:ll|pt)=)(-?\d+(?:\.\d+)?)(?:%2C|,)(-?\d+(?:\.\d+)?)/i);
  if (m) return validLatLon(+m[2], +m[1]);
  m = text.match(/whatshere(?:\[|%5B)point(?:\]|%5D)=(-?\d+(?:\.\d+)?)(?:%2C|,)(-?\d+(?:\.\d+)?)/i);
  if (m) return validLatLon(+m[2], +m[1]);
  // Градусы-минуты-секунды: 55°45'23.8"N 49°11'19.7"E (в т.ч. С/Ю/В/З)
  const dms = text.match(/(\d{1,3})\s*°\s*(?:(\d{1,2})\s*['′’]?\s*)?(?:(\d{1,2}(?:[.,]\d+)?)\s*["″”]?\s*)?([NSEWСЮВЗ])?[\s,;]*(\d{1,3})\s*°\s*(?:(\d{1,2})\s*['′’]?\s*)?(?:(\d{1,2}(?:[.,]\d+)?)\s*["″”]?\s*)?([NSEWСЮВЗ])?/i);
  if (dms) {
    const ha = (dms[4] || '').toUpperCase();
    const hb = (dms[8] || '').toUpperCase();
    const a = dmsToDecimal(+dms[1], +(dms[2] || 0), +(String(dms[3] || '0').replace(',', '.')), ha);
    const b = dmsToDecimal(+dms[5], +(dms[6] || 0), +(String(dms[7] || '0').replace(',', '.')), hb);
    const aLon = ['E', 'W', 'В', 'З'].includes(ha);
    const bLon = ['E', 'W', 'В', 'З'].includes(hb);
    if (aLon && !bLon) return validLatLon(b, a);
    if (bLon && !aLon) return validLatLon(a, b);
    return latLonFromPair(a, b);
  }
  // Градусы с буквами полушарий: 55.7566N 49.1888E
  m = text.match(/^(-?\d+(?:\.\d+)?)\s*([NSСЮ])\s*[,;\s]+\s*(-?\d+(?:\.\d+)?)\s*([EWВЗ])$/i);
  if (m) return validLatLon(
    dmsToDecimal(+m[1], 0, 0, m[2].toUpperCase()),
    dmsToDecimal(+m[3], 0, 0, m[4].toUpperCase()),
  );
  // Пара чисел с точкой: "55.7566, 49.1888" / "55.7566 49.1888"
  m = text.match(/^(-?\d+(?:\.\d+)?)\s*[,;\s]+\s*(-?\d+(?:\.\d+)?)$/);
  if (m) return latLonFromPair(+m[1], +m[2]);
  // Пара чисел с десятичной запятой: "55,7566 49,1888" / "55,7566; 49,1888"
  m = text.match(/^(-?\d{1,3},\d+)\s*[;\s]+\s*(-?\d{1,3},\d+)$/);
  if (m) return latLonFromPair(+m[1].replace(',', '.'), +m[2].replace(',', '.'));
  return null;
}

/** Быстрый переход: координаты в любом формате или поиск по названию (Nominatim). */
async function quickJump(): Promise<void> {
  const input = document.getElementById('quick-jump-input') as HTMLInputElement | null;
  const statusEl = document.getElementById('quick-jump-status');
  if (!input || !statusEl) return;
  const text = input.value.trim();
  if (!text) {
    statusEl.textContent = '';
    statusEl.classList.remove('error');
    return;
  }
  const setMsg = (msg: string, error = false): void => {
    statusEl.textContent = msg;
    statusEl.classList.toggle('error', error);
  };
  const geo = parseGeoInput(text);
  if (geo) {
    const zoom = Math.max(map.getZoom(), 17);
    suppressFollowUntil = Date.now() + 1500;
    map.flyTo({ center: [geo.lon, geo.lat], zoom, duration: 900 });
    void resolveCountryForPoint(geo.lat, geo.lon);
    setMsg(tFormat('Переход: {lat}, {lon}', { lat: geo.lat.toFixed(5), lon: geo.lon.toFixed(5) }));
    input.blur();
    return;
  }
  setMsg(tFormat('Поиск «{text}»…', { text }));
  try {
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&accept-language=ru&q='
      + encodeURIComponent(text);
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const list = await res.json() as Array<{ display_name?: string; lat?: string; lon?: string; boundingbox?: string[]; address?: Record<string, string> }>;
    const hit = Array.isArray(list) ? list[0] : null;
    if (!hit || !hit.lat || !hit.lon) {
      setMsg(tFormat('Не найдено: {text}', { text }), true);
      return;
    }
    const lat = Number(hit.lat);
    const lon = Number(hit.lon);
    suppressFollowUntil = Date.now() + 1500;
    if (hit.address?.country_code) setDetectedCountry(hit.address.country_code);
    const hitCity = cityFromAddress(hit.address);
    if (hitCity) setDetectedCity(hitCity);
    if (!hit.address?.country_code || !hitCity) void resolveCountryForPoint(lat, lon);
    const bb = hit.boundingbox;
    if (bb && bb.length === 4) {
      const south = Number(bb[0]);
      const north = Number(bb[1]);
      const west = Number(bb[2]);
      const east = Number(bb[3]);
      if ([south, north, west, east].every(Number.isFinite) && north > south && east > west) {
        map.fitBounds([[west, south], [east, north]], { padding: 40, maxZoom: 15.5, duration: 900 });
      } else {
        map.flyTo({ center: [lon, lat], zoom: 14, duration: 900 });
      }
    } else {
      map.flyTo({ center: [lon, lat], zoom: 14, duration: 900 });
    }
    setMsg(tFormat('Найдено: {result}', { result: hit.display_name || text }));
    input.blur();
  } catch (error) {
    setMsg(tFormat('Ошибка поиска: {error}', { error: error instanceof Error ? error.message : String(error) }), true);
  }
}

interface JunctionCandidate {
  id: string;
  parent?: string;
  coords: [number, number][];
}

function junctionCandidates(): JunctionCandidate[] {
  if (!drive?.hasJunction()) return [];
  const list: JunctionCandidate[] = [];
  for (const option of drive.junctionOptions()) {
    list.push({ id: option.edge.id, coords: option.edge.coords });
    for (const next of option.edge.to.edges) {
      if (next.to.id === option.edge.from.id) continue;
      list.push({ id: next.id, parent: option.edge.id, coords: next.coords });
    }
  }
  return list;
}

function distanceToLine(point: [number, number], coords: [number, number][]): number {
  const latRad = (point[1] * Math.PI) / 180;
  const mx = (lon: number): number => lon * 111320 * Math.cos(latRad);
  const my = (lat: number): number => lat * 110540;
  const px = mx(point[0]);
  const py = my(point[1]);
  let best = Infinity;
  for (let i = 1; i < coords.length; i++) {
    const ax = mx(coords[i - 1][0]);
    const ay = my(coords[i - 1][1]);
    const bx = mx(coords[i][0]);
    const by = my(coords[i][1]);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    best = Math.min(best, Math.hypot(px - (ax + dx * t), py - (ay + dy * t)));
  }
  return best;
}

function nearestJunctionCandidate(point: [number, number]): { candidate: JunctionCandidate; distance: number } | null {
  let best: { candidate: JunctionCandidate; distance: number } | null = null;
  for (const candidate of junctionCandidates()) {
    const raw = distanceToLine(point, candidate.coords);
    // ближний уровень предпочтительнее: дальние варианты получают штраф
    const distance = raw + (candidate.parent ? 8 : 0);
    if (!best || distance < best.distance) best = { candidate, distance };
  }
  return best;
}

function setMode(mode: UiMode): void {
  const wasFollowing = !!fleetFollow;
  uiMode = mode;
  if (mode === 'view' && selectedRouteKey && !viewPinnedRoutes.has(selectedRouteKey)) {
    viewPinnedRoutes.clear();
    viewPinnedRoutes.add(selectedRouteKey);
  }
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn'))) {
    button.classList.toggle('active', button.dataset.mode === mode);
  }
  for (const section of Array.from(document.querySelectorAll<HTMLElement>('[data-modes]'))) {
    const modes = (section.dataset.modes ?? '').split(' ');
    section.classList.toggle('hidden', !modes.includes(mode));
  }
  if (mode !== 'stops') {
    selectStop(null);
    selectedArea = null;
    selectedCreated = null;
    selectedNewPlatform = null;
    selectedExistingPlatform = null;
    pendingPlatformForStop = null;
    pendingStopForPlatform = null;
    pickingExistingPlatformFor = null;
    if (addStopMode) setAddStopMode(false);
    if (xmasAddMode) setXmasAddMode(false);
    if (isMoving()) endMoveMode();
    updateActiveStop(map, null, null);
    renderStopEdit();
  }
  if (mode !== 'route') {
    if (addMemberMode) setAddMemberMode(false);
    if (routeStopsEdit) stopRouteStopsEdit(true);
    if (pickingDraftCut) discardDraftCutPick();
    if (driving) stopDrive();
  }
  if (mode !== 'stops') resetRoadNodeEditor();
  // Секции с data-modes="stops" снова показываются при входе в «Остановки»;
  // блок «Выбранная остановка» должен оставаться скрытым, пока ничего не выбрано.
  renderStopEdit();
  renderDraftMembers();
  applyDetailStyle();
  if (map.getLayer(routes3d.id)) {
    render();
    applyViewLayers();
  }
  if (wasFollowing && !fleetFollow) setDriveStatus('Слежение за моделью отпущено');
  try { localStorage.setItem('otc.mode', mode); } catch { /* ignore */ }
  syncRelationUrl();
  syncPlaybackBar();
  syncStopAmenitiesVisibility();
}

// Вид в режиме «Просмотр»: цветные линии всех маршрутов или модели транспорта.
const VIEW_SPEED_KEY = 'otc.viewSpeed';
let viewSpeed = 4;
try {
  const stored = Number(localStorage.getItem(VIEW_SPEED_KEY));
  if (stored === 1 || stored === 4 || stored === 10) viewSpeed = stored;
} catch { /* приватный режим */ }

/** Скорость просмотра: ×1 — медленно, ×4 — средне (по умолчанию), ×10 — быстро. */
function applyViewSpeed(): void {
  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.view-speed-chip'))) {
    chip.classList.toggle('active', Number(chip.dataset.speed) === viewSpeed);
  }
  driveSpeed = viewSpeed;
  if (routeRun) routeRun.speed = ROUTE_SPEED_BASE * viewSpeed;
  fleet3d.setSpeedFactor(viewSpeed / 10);
  drive?.setSpeedFactor(viewSpeed);
  syncPlaybackBar();
}

function syncPlaybackBar(): void {
  const pause = document.getElementById('pb-pause') as HTMLButtonElement | null;
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('.playback-bar .pb-speed'));
  const speed = driving ? driveSpeed : viewSpeed;
  for (const btn of buttons) btn.classList.toggle('active', Number(btn.dataset.speed) === speed);
  if (!pause) return;
  const canPause = driving || !!routeRun || fleetActive();
  const paused = driving
    ? drivePaused
    : routeRun
      ? (!!routeRun.manualPaused || routeRun.paused)
      : fleetActive() ? fleetPaused : false;
  pause.disabled = !canPause;
  pause.textContent = paused ? '▶' : '⏸';
  pause.classList.toggle('active', paused);
  pause.title = !canPause ? 'Пауза (доступна во время движения/просмотра)' : paused ? 'Продолжить' : 'Пауза';
  const stopBtn = document.getElementById('pb-stop') as HTMLButtonElement | null;
  if (stopBtn) {
    const canStop = driving || !!routeRun;
    stopBtn.disabled = !canStop;
    stopBtn.textContent = driving ? '⏹ Стоп' : '⏹';
    stopBtn.title = driving ? 'Закончить запись маршрута' : routeRun ? 'Остановить просмотр' : 'Закончить (во время записи/просмотра)';
  }
}

function setPlaybackSpeed(value: number): void {
  viewSpeed = value;
  try { localStorage.setItem(VIEW_SPEED_KEY, String(value)); } catch { /* не критично */ }
  applyViewSpeed();
}

function togglePlaybackPause(): void {
  if (driving) {
    drivePaused = !drivePaused;
    setDriveStatus(drivePaused ? 'Пауза · ▶ или W/A/D/S — продолжить' : 'Едем дальше…');
    syncPlaybackBar();
    return;
  }
  if (routeRun) {
    toggleRunPause();
    syncPlaybackBar();
    return;
  }
  if (fleetActive()) {
    fleetPaused = !fleetPaused;
    fleet3d.setPaused(fleetPaused);
    syncPlaybackBar();
  }
}

const VIEW_FLEET_KEY = 'otc.viewFleet';
type ViewFleet = 'lines' | 'fleet';
let viewFleet: ViewFleet = 'lines';
try { viewFleet = localStorage.getItem(VIEW_FLEET_KEY) === 'fleet' ? 'fleet' : 'lines'; } catch { /* приватный режим */ }
/** Чип слоя «Маршруты» в панели «Данные»: выключен — не показываем ни линии, ни транспорт. */
let routesLayerOn = true;

function syncViewFleetButtons(): void {
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.view-fleet-btn'))) {
    const on = button.dataset.viewFleet === viewFleet;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', String(on));
  }
}

function fleetActive(): boolean {
  return uiMode === 'view' && viewFleet === 'fleet' && routesLayerOn;
}

/** В «Просмотре» показывает либо линии, либо транспорт; в остальных режимах — всегда линии. */
function applyViewLayers(): void {
  const fleetOn = fleetActive();
  // Слежение за моделькой живёт только в режиме «Транспорт»: ушли с него — отпускаем.
  if (!fleetOn) releaseFleetFollow(false);
  fleet3d.setVisible(fleetOn);
  routes3d.setVisible(routesLayerOn && !fleetOn);
  if (!fleetOn && fleetPaused) {
    fleetPaused = false;
    fleet3d.setPaused(false);
  }
  syncPlaybackBar();
  map.triggerRepaint();
}

function setViewFleet(mode: ViewFleet): void {
  if (viewFleet === mode) {
    syncViewFleetButtons();
    return;
  }
  const wasFollowing = !!fleetFollow;
  viewFleet = mode;
  try { localStorage.setItem(VIEW_FLEET_KEY, mode); } catch { /* не критично */ }
  syncViewFleetButtons();
  if (map.getLayer(routes3d.id)) {
    render();
    map.triggerRepaint();
  }
  if (wasFollowing && !fleetFollow) setDriveStatus('Слежение за моделью отпущено');
}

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

function refreshStopCandidates(): void {
  const freshStops = collectStops(data, (id) => liveNodePoint(id), rptEnabled)
    .filter((stop) => !deletedRoadNodes.has(stop.node.id));
  stopCandidates.length = 0;
  stopCandidates.push(...freshStops);
  const freshPlatforms = collectPlatforms(data, (id) => liveNodePoint(id), rptEnabled)
    .filter((platform) => platform.ref.type !== 'node' || !deletedRoadNodes.has(platform.ref.id));
  platformCandidates.length = 0;
  platformCandidates.push(...freshPlatforms);
  // созданные объекты живут в тех же списках: контроллер держит их по ссылке
  for (const created of createdStops) {
    stopCandidates.push({
      node: { type: 'node', id: created.tempId, version: 0, lon: created.lon, lat: created.lat, tags: {} } as OsmNode,
      label: created.name,
      lon: created.lon,
      lat: created.lat,
    });
    if (created.platform) {
      platformCandidates.push({
        ref: { type: 'node', id: created.platform.tempId },
        label: created.name,
        lon: created.platform.lon,
        lat: created.platform.lat,
      });
    }
  }
  for (const platform of createdPlatforms) {
    platformCandidates.push({
      ref: { type: 'node', id: platform.tempId },
      label: platform.name,
      lon: platform.lon,
      lat: platform.lat,
    });
  }
  // Контроллер вождения держит свой список остановок: обновляем его, иначе
  // догруженные prefetch'ем stop_position (например, 1570864027) не предлагаются.
  if (drive) {
    drive.updateCandidates(
      stopCandidates.filter((stop) => stopAllowedForKind(stop, recordingKind())),
      platformCandidates,
    );
    if (drive.stoppedAtStop()) {
      const before = drive.nearbyStops().length;
      drive.refreshNearAtStop();
      const after = drive.nearbyStops();
      if (after.length !== before) showStop(activeNear ?? after[0] ?? null);
    }
  }
}

function refreshGraph(reset = false): void {
  if (!graph || reset) graph = RoadGraph.build(data);
  else graph.addData(data);
  refreshStopCandidates();
}

function routeRelations(): OsmRelation[] {
  // Отношения, помеченные на удаление, остаются в data для выгрузки action="delete",
  // но на карте и в списке маршрутов больше не показываются.
  return routeIds.map((id) => data.relations.get(id))
    .filter((r): r is OsmRelation => !!r && !deletedRelations.has(r.id));
}

function visibleGroups(): RouteGroup[] {
  return groupRoutes(routeRelations()).filter((group) => activeModes.has(group.mode));
}

/** Маршруты ОТ (автобус/трамвай/троллейбус/ЖД) — только они попадают в список маршрутов. */
const TRANSIT_MODES: ReadonlySet<RouteMode> = new Set<RouteMode>(['bus', 'tram', 'trolleybus', 'rail']);
function isTransitGroup(group: RouteGroup): boolean {
  return TRANSIT_MODES.has(group.mode);
}
/** Старый маршрут ОТ (PTv1 / без public_transport:version=2): type=route + route=bus/tram/...; пешие и вело сюда не входят. */
function isOldSchemeTransitRoute(relation: OsmRelation): boolean {
  const mode = routeMode(relation);
  if (!mode || !TRANSIT_MODES.has(mode)) return false;
  const type = (relation.tags.type ?? '').trim().toLowerCase();
  if (type !== 'route') return false;
  return (relation.tags['public_transport:version'] ?? '').trim() !== '2';
}

function selectedGroup(): RouteGroup | null {
  return visibleGroups().find((group) => group.key === selectedRouteKey) ?? null;
}

function kindForGroupLike(group: RouteGroup | null): NewRouteKind {
  if (!group) return newRouteKind ?? 'bus';
  if (group.mode === 'trolleybus') return 'trolleybus';
  if (group.mode === 'tram' || group.mode === 'rail') return 'tram';
  const tags = group.relation.tags;
  const text = (tags.name ?? '') + ' ' + (tags.ref ?? '') + ' ' + (tags.from ?? '') + ' ' + (tags.to ?? '');
  if (tags.electric_bus === 'yes' || tags.bus === 'electric' || /электробус/i.test(text)) return 'ebus';
  return 'bus';
}
/** Тип транспорта, для которого сейчас идёт выбор остановок/запись. */
function recordingKind(): NewRouteKind {
  if (newRouteKind) return newRouteKind;
  return kindForGroupLike(selectedGroup());
}
/** Можно ли выбирать эту остановку для данного типа транспорта (платформы разрешены все). */
function stopAllowedForKind(stop: StopCandidate, kind: NewRouteKind): boolean {
  const t = stop.node.tags;
  const railStop = t.railway === 'tram_stop' || t.railway === 'halt' || t.railway === 'station'
    || t.railway === 'tram' || t.train === 'yes' || t.tram === 'yes' || t.subway === 'yes';
  return kind === 'tram' ? railStop : !railStop;
}

function driveModeForSelection(): GraphMode {
  const group = selectedGroup();
  if (newRouteKind) return newRouteKind === 'tram' ? 'rail' : 'road';
  return group && (group.mode === 'tram' || group.mode === 'rail') ? 'rail' : 'road';
}


const relationLoads = new Map<number, Promise<void>>();
const fullCache = new Map<number, OsmData>();
/** Сохранённые отношения маршрутов (только relation, без геометрии): не даём маршрутам
 *  пропасть из списка/поиска после смены области или загрузки в OSM. */
const KNOWN_ROUTES_KEY = 'otc.knownRoutes.v1';
const knownRoutes = new Map<number, OsmRelation>();
try {
  const raw = JSON.parse(localStorage.getItem(KNOWN_ROUTES_KEY) ?? 'null');
  if (Array.isArray(raw)) {
    for (const rel of raw) {
      if (rel && rel.type === 'relation' && typeof rel.id === 'number' && rel.tags && Array.isArray(rel.members)) {
        knownRoutes.set(rel.id, rel as OsmRelation);
      }
    }
  }
} catch { /* приватный режим или битый JSON */ }
let knownRoutesSaveTimer: number | undefined;
function saveKnownRoutesSoon(): void {
  if (knownRoutesSaveTimer !== undefined) return;
  knownRoutesSaveTimer = window.setTimeout(() => {
    knownRoutesSaveTimer = undefined;
    // Не даём «блокнотику» разрастаться бесконечно (старые маршруты давно не открывались).
    const MAX_KNOWN_ROUTES = 800;
    if (knownRoutes.size > MAX_KNOWN_ROUTES) {
      for (const key of [...knownRoutes.keys()].slice(0, knownRoutes.size - MAX_KNOWN_ROUTES)) {
        knownRoutes.delete(key);
      }
    }
    try {
      localStorage.setItem(KNOWN_ROUTES_KEY, JSON.stringify([...knownRoutes.values()]));
    } catch { /* переполнение хранилища — не критично */ }
  }, 300);
}
function rememberKnownRoutes(source: OsmData = data): void {
  let changed = false;
  for (const rel of source.relations.values()) {
    if (rel.tags.type !== 'route' && rel.tags.type !== 'route_master') continue;
    const prev = knownRoutes.get(rel.id);
    if (!prev || (rel.version || 0) >= (prev.version || 0)) {
      if (!prev || JSON.stringify(prev) !== JSON.stringify(rel)) {
        knownRoutes.set(rel.id, rel);
        changed = true;
      }
    }
  }
  if (changed) saveKnownRoutesSoon();
}
function mergeKnownRoutesInto(target: OsmData): void {
  for (const [id, rel] of knownRoutes) {
    const current = target.relations.get(id);
    if (!current) target.relations.set(id, rel);
    else if ((rel.version || 0) > (current.version || 0)) target.relations.set(id, rel);
  }
  rememberKnownRoutes(target);
}

/** OSM API сообщает, что объект удалён (410 Gone) или отсутствует (404). */
function isOsmGoneError(error: unknown): boolean {
  return error instanceof Error && /\bOSM API (404|410)\b/.test(error.message);
}

/** Убрать маршрут, которого больше нет в OSM, из «блокнотика», локальных данных и списка. */
function forgetDeletedKnownRoute(id: number): boolean {
  if (id <= 0) return false;
  const hadKnown = knownRoutes.delete(id);
  const hadData = data.relations.delete(id);
  fullCache.delete(id);
  fullRelations.delete(id);
  partialRelations.delete(id);
  deletedRelations.delete(id);
  routeIds = routeIds.filter((entry) => entry !== id);
  if (referenceRouteIds.includes(id)) {
    referenceRouteIds = referenceRouteIds.filter((entry) => entry !== id);
  }
  if (!hadKnown && !hadData) return false;
  saveKnownRoutesSoon();
  if (selectedRouteRelationId === id) {
    selectRoute(null);
  } else {
    render();
    updateRoutePanel();
    updateMasterDock();
    updateRunButtons();
    syncRelationUrl();
  }
  return true;
}

let knownRoutesCheckedThisSession = false;
let knownRoutesCheckRunning = false;
/** Фоновая сверка «блокнотика» с OSM: удалённые внешними правками маршруты убираются. */
async function validateKnownRoutesAgainstOsm(candidateIds: number[]): Promise<void> {
  if (knownRoutesCheckRunning) return;
  const ids = [...new Set(candidateIds)].filter((id) => id > 0 && knownRoutes.has(id));
  if (ids.length === 0) return;
  knownRoutesCheckRunning = true;
  try {
    for (const batch of chunkIdList(ids, 50)) {
      let found: OsmData;
      try {
        found = await fetchRelationsByIds(batch);
      } catch (error) {
        console.warn('known routes validation failed', error);
        return;
      }
      const alive = new Set(found.relations.keys());
      for (const id of batch) {
        if (knownRoutes.has(id) && !alive.has(id)) forgetDeletedKnownRoute(id);
      }
    }
  } finally {
    knownRoutesCheckRunning = false;
  }
}



/** Частичная загрузка отношения: метаданные + уже загруженная видимая геометрия + первый/последний way и крайние остановки. */
async function ensurePartialRelationById(id: number, options?: { silent?: boolean }): Promise<void> {
  if (id < 0) return;
  const inFlight = partialRelationLoads.get(id) ?? relationLoads.get(id);
  if (inFlight) return inFlight;
  if (fullRelations.has(id)) return;
  const task = (async () => {
    try {
      if (!data.relations.has(id)) {
        const meta = await fetchRelation(id);
        mergeData(data, meta);
        applyLocalDataModifications(data);
      }
      let relation = data.relations.get(id);
      if (!relation) return;
      const wayMembers = relation.members.filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role));
      const stopMembers = relation.members.filter((member) => member.type === 'node' && isStopRole(member.role));
      const platformMembers = relation.members.filter((member) => member.type === 'node' && isPlatformMemberRole(member.role));
      const missingWays = new Set<number>();
      const addWay = (wayId: number): void => {
        if (wayId > 0 && !data.ways.has(wayId)) missingWays.add(wayId);
      };
      // Начало и конец маршрута
      if (wayMembers.length > 0) {
        addWay(wayMembers[0].ref);
        if (wayMembers.length > 1) addWay(wayMembers[wayMembers.length - 1].ref);
      }
      const missingNodes = new Set<number>();
      let changed = false;
      for (const batch of chunkIdList([...missingWays], 500)) {
        await fetchOsmElementsBatched('ways', batch, (doc) => {
          for (const el of Array.from(doc.getElementsByTagName('way'))) {
            const wid = Number(el.getAttribute('id'));
            if (!Number.isFinite(wid) || data.ways.has(wid)) continue;
            const nodes: number[] = [];
            for (const child of Array.from(el.children)) {
              if (child.tagName !== 'nd') continue;
              const ref = Number(child.getAttribute('ref'));
              if (!Number.isFinite(ref)) continue;
              nodes.push(ref);
              if (ref > 0 && !data.nodes.has(ref)) missingNodes.add(ref);
            }
            const version = Number(el.getAttribute('version') ?? '0');
            data.ways.set(wid, {
              type: 'way', id: wid, version: Number.isFinite(version) ? version : 0,
              nodes, tags: osmElementTagsOf(el),
            });
            changed = true;
          }
        });
      }
      // Крайние остановки/платформы
      const endpointNodes: number[] = [];
      const firstStop = stopMembers[0];
      const lastStop = stopMembers[stopMembers.length - 1];
      if (firstStop) endpointNodes.push(firstStop.ref);
      if (lastStop && lastStop.ref !== firstStop?.ref) endpointNodes.push(lastStop.ref);
      const firstPlatform = platformMembers[0];
      const lastPlatform = platformMembers[platformMembers.length - 1];
      if (firstPlatform) endpointNodes.push(firstPlatform.ref);
      if (lastPlatform && lastPlatform.ref !== firstPlatform?.ref) endpointNodes.push(lastPlatform.ref);
      for (const nodeId of endpointNodes) {
        if (nodeId > 0 && (!data.nodes.has(nodeId) || Object.keys(data.nodes.get(nodeId)?.tags ?? {}).length === 0)) {
          missingNodes.add(nodeId);
        }
      }
      for (const batch of chunkIdList([...missingNodes], 500)) {
        await fetchOsmElementsBatched('nodes', batch, (doc) => {
          for (const el of Array.from(doc.getElementsByTagName('node'))) {
            const nid = Number(el.getAttribute('id'));
            if (!Number.isFinite(nid)) continue;
            const existing = data.nodes.get(nid);
            if (existing && Object.keys(existing.tags).length > 0) continue;
            const lon = Number(el.getAttribute('lon'));
            const lat = Number(el.getAttribute('lat'));
            if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
            const version = Number(el.getAttribute('version') ?? '0');
            data.nodes.set(nid, {
              type: 'node', id: nid, version: Number.isFinite(version) ? version : 0,
              lon, lat, tags: osmElementTagsOf(el),
            });
            changed = true;
          }
        });
      }
      if (changed) {
        applyLocalDataModifications(data);
        reapplyRoadEdits();
        refreshGraph(false);
      }
      partialRelations.add(id);
      fullRelations.delete(id);
      render();
      updateRoutePanel();
      if (!options?.silent) setStatus('Маршрут загружен частично: видимая часть + начало и конец');
    } catch (error) {
      if (isOsmGoneError(error)) {
        if (forgetDeletedKnownRoute(id) && !options?.silent) setStatus('Маршрут #' + id + ' удалён в OSM — убран из списка');
        return;
      }
      console.warn('partial relation load failed', error);
      if (!options?.silent) setStatus('Не удалось частично загрузить маршрут: ' + (error instanceof Error ? error.message : String(error)), 'error');
    } finally {
      partialRelationLoads.delete(id);
    }
  })();
  partialRelationLoads.set(id, task);
  return task;
}

function ensurePartialRelation(key: string): Promise<void> {
  const group = visibleGroups().find((entry) => entry.key === key);
  if (!group) return Promise.resolve();
  return ensurePartialRelationById(group.relation.id);
}

function ensureRelationLoaded(key: string): Promise<void> {
  return partialLoadingActive() ? ensurePartialRelation(key) : ensureFullRelation(key);
}

async function ensureFullRelationById(id: number): Promise<void> {
  // Копия маршрута до загрузки имеет временный отрицательный id — её не нужно тянуть из OSM API.
  if (id < 0) return;
  const inFlight = relationLoads.get(id);
  if (inFlight) return inFlight;
  if (fullRelations.has(id)) return;
  const task = (async () => {
    try {
      const loaded = await fetchRelationFull(id);
      fullCache.set(id, loaded);
      mergeData(data, loaded);
      applyLocalDataModifications(data);
      reapplyRoadEdits();
      refreshGraph(false);
      fullRelations.add(id);
      partialRelations.delete(id);
      render();
    } catch (error) {
      if (isOsmGoneError(error)) {
        if (forgetDeletedKnownRoute(id)) setStatus('Маршрут #' + id + ' удалён в OSM — убран из списка');
        return;
      }
      console.warn('relation load failed', error);
    } finally {
      relationLoads.delete(id);
    }
  })();
  relationLoads.set(id, task);
  return task;
}

function ensureFullRelation(key: string): Promise<void> {
  const group = visibleGroups().find((entry) => entry.key === key);
  if (!group) return Promise.resolve();
  return ensureFullRelationById(group.relation.id);
}


function segmentDistance(point: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq === 0) return Math.hypot(point.x - a.x, point.y - a.y);
  let t = ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

let routeAtLinesCache = new Map<number, LonLat[][]>();
function cachedRouteLines(relation: OsmRelation): LonLat[][] {
  let lines = routeAtLinesCache.get(relation.id);
  if (!lines) {
    lines = routeLines(relation, data);
    routeAtLinesCache.set(relation.id, lines);
  }
  return lines;
}
// Проекции линий в экранные координаты кэшируются для текущего положения камеры:
// при простом движении мыши камера не меняется, и hover больше не пересчитывает
// проекцию тысяч точек каждый mousemove.
let routeAtScreenCache = new Map<number, Array<Array<{ x: number; y: number }>>>();
let routeAtScreenKey = '';
function routeAtCameraKey(): string {
  const c = map.getCenter();
  const canvas = map.getCanvas();
  return c.lng + ',' + c.lat + ',' + map.getZoom() + ',' + map.getBearing() + ',' + map.getPitch()
    + ',' + canvas.clientWidth + 'x' + canvas.clientHeight
    + ',' + (pixelLayers ? pixelLayers.routes.laneVersion : 0);
}
function cachedProjectedLines(relation: OsmRelation, altitude: number): Array<Array<{ x: number; y: number }>> {
  let projected = routeAtScreenCache.get(relation.id);
  if (projected) return projected;
  if (pixelLayers) {
    projected = pixelLayers.routes.projectLines(relation);
    routeAtScreenCache.set(relation.id, projected);
    return projected;
  }
  projected = [];
  for (const line of cachedRouteLines(relation)) {
    const pts: Array<{ x: number; y: number }> = [];
    for (const coord of line) {
      const p = routes3d.projectPoint(coord[0], coord[1], altitude);
      if (p) pts.push(p);
    }
    if (pts.length > 1) projected.push(pts);
  }
  routeAtScreenCache.set(relation.id, projected);
  return projected;
}

/** Поиск ближайшей цветной 3D-линии в экранных координатах. */
function routeAt(point: { x: number; y: number }): RouteGroup | null {
  // Во время записи или изменения маршрута чужие маршруты остаются видны
  // (приглушёнными) как ориентир, но не должны перехватывать клик/наведение:
  // иначе легко случайно ткнуть в почти прозрачный чужой маршрут.
  if (driving || routeModification) return null;
  // При панорамировании/движении камеры hover не нужен — не тратим кадр на перебор линий.
  if (mapPointerDragging || map.isMoving()) return null;
  let best: RouteGroup | null = null;
  let bestDistance = 14;
  let bestAltitude = -Infinity;
  let bestSelected = false;
  const cameraKey = routeAtCameraKey();
  if (cameraKey !== routeAtScreenKey) {
    routeAtScreenCache = new Map();
    routeAtScreenKey = cameraKey;
  }
  // Когда в просмотре выбраны маршруты, остальные невидимые не должны ловить клик.
  const hitGroups = uiMode === 'view' && viewPinnedRoutes.size > 0
    ? visibleGroups().filter((group) => viewPinnedRoutes.has(group.key))
    : visibleGroups();
  for (const group of hitGroups) {
    if (disabledRoutes.has(group.relation.id)) continue;
    const altitude = routes3d.getGroupAltitude(group.key, group.slot);
    const selected = group.key === selectedRouteKey;
    for (const line of cachedProjectedLines(group.relation, altitude)) {
      let previous: { x: number; y: number } | null = null;
      for (const current of line) {
        if (previous) {
          const d = segmentDistance(point, previous, current);
          if (d < bestDistance) {
            const nearTie = !!best && d >= bestDistance - 1.25;
            if (nearTie) {
              // На почти совпадающих линиях (например, копия поверх исходного маршрута)
              // выбираем выбранную/верхнюю линию, а не первую по порядку списка.
              const take = (selected && !bestSelected)
                || (selected === bestSelected && altitude > bestAltitude + 0.01)
                || (selected === bestSelected && altitude === bestAltitude && d < bestDistance);
              if (!take) continue;
            }
            best = group;
            bestDistance = d;
            bestAltitude = altitude;
            bestSelected = selected;
          }
        }
        previous = current;
      }
    }
  }
  return best;
}



// ── Мастер маршрута ────────────────────────────────────────────────────────
// Анализ route_master для маршрутов из списка: подсветка маршрутов без мастера,
// предложение создать мастер или присоединиться к подходящему, фантомные
// соседние маршруты для добавления в мастер (мастер может содержать 2, 3 и больше
// маршрутов; кольцевые не исключаются — у них тоже может быть мастер).
const masterParents = new Map<number, Set<number>>();
const masterRelations = new Map<number, OsmRelation>();
const masterChildRelations = new Map<number, OsmRelation>();
const masterLoads = new Map<number, Promise<void>>();
const masterFailed = new Map<number, number>();
const masterChildrenLoaded = new Set<number>();
const masterChildrenLoading = new Set<number>();
const masterQueue: number[] = [];
const masterQueued = new Set<number>();
let masterQueueActive = 0;
const MASTER_QUEUE_CONCURRENCY = 6;
let masterUiTimer: number | undefined;

interface PendingMasterCreate {
  tempId: number;
  mode: RouteMode;
  routeMaster: string;
  ref: string;
  name: string;
  routeIds: number[];
}
const pendingMasterCreates: PendingMasterCreate[] = [];
const pendingMasterJoins = new Map<number, Set<number>>();
/** Маршруты, которые в Pro-режиме убраны из существующего мастера (черновик до экспорта). */
const pendingMasterRemovals = new Map<number, Set<number>>();
let nextMasterTempId = -7001;
/** Открытая форма «добавить по номеру relation» переживает перерисовку окошка. */
let masterAddFormOpenKey: string | null = null;
let masterAddFormValue = '';

function isRouteMaster(rel: OsmRelation): boolean {
  return rel.tags.type === 'route_master' || !!rel.tags.route_master;
}
/** Кольцевой маршрут: roundtrip=yes или совпадающие from/to. */
function isCircularRouteRelation(rel: OsmRelation): boolean {
  const roundtrip = (rel.tags.roundtrip ?? '').trim().toLowerCase();
  if (roundtrip === 'yes' || roundtrip === 'true' || roundtrip === '1') return true;
  const norm = (value: string): string => value.trim().toLowerCase().replace(/ё/g, 'е');
  const from = norm(rel.tags.from ?? '');
  const to = norm(rel.tags.to ?? '');
  return !!from && from === to;
}
let oldRouteDismissedId: number | null = null;

function oldRoutePromptInfo(group: RouteGroup): string {
  const relation = group.relation;
  const stopCount = relation.members.filter((member) =>
    (member.type === 'node' && (isStopRole(member.role) || isPlatformMemberRole(member.role)))
    || (member.type === 'way' && isPlatformMemberRole(member.role))).length;
  const wayCount = relation.members.filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role)).length;
  return group.label + ' · ' + group.name
    + (relation.tags.from || relation.tags.to ? ' · ' + (relation.tags.from ?? '') + ' → ' + (relation.tags.to ?? '') : '')
    + ' · relation #' + relation.id
    + ' · остановок/платформ: ' + stopCount + ' · дорог (way): ' + wayCount;
}

function closeOldRoutePrompt(): void {
  document.getElementById('old-route-modal')?.classList.add('hidden');
}

function openOldRoutePrompt(group: RouteGroup): void {
  const modal = document.getElementById('old-route-modal');
  if (!modal) return;
  const info = document.getElementById('old-route-info');
  if (info) info.textContent = oldRoutePromptInfo(group);
  modal.dataset.relationId = String(group.relation.id);
  modal.classList.remove('hidden');
}

/** Предложить действия для старого маршрута (не PTv2) при его выборе в режиме редактирования. */
function maybeOfferOldRoutePrompt(key: string): void {
  if (uiMode !== 'route' || driving || routeModification || routeRedraw) return;
  const group = visibleGroups().find((entry) => entry.key === key);
  if (!group || !isTransitGroup(group)) return;
  if (!isOldSchemeTransitRoute(group.relation)) {
    oldRouteDismissedId = null;
    return;
  }
  if (oldRouteDismissedId === group.relation.id) return;
  openOldRoutePrompt(group);
}

/** Конвертировать старый маршрут в PTv2 без изменения геометрии: тег версии, роли и порядок остановок. */
function convertOldRouteToPtv2(relationId: number): void {
  const relation = data.relations.get(relationId);
  if (!relation) return;
  const prevTags = { ...relation.tags };
  const prevMembers = relation.members.map((member) => ({ ...member }));
  const prevRelation: OsmRelation = { ...relation, tags: { ...prevTags }, members: prevMembers.map((member) => ({ ...member })) };
  const tags: Record<string, string> = { ...relation.tags, type: 'route', 'public_transport:version': '2' };
  const normalized: OsmMember[] = relation.members.map((member) => {
    let role = member.role ?? '';
    if (member.type === 'way' && (role === 'forward' || role === 'backward')) role = '';
    if (member.type === 'node' && /^stop_(forward|backward)$/i.test(role)) role = 'stop';
    if (member.type === 'node' && /^platform_(forward|backward)$/i.test(role)) role = 'platform';
    return { ...member, role };
  });
  const isHaltMember = (member: OsmMember): boolean =>
    isPlatformMemberRole(member.role) || (member.type === 'node' && isStopRole(member.role));
  const front = normalized.filter(isHaltMember);
  const back = normalized.filter((member) => !isHaltMember(member));
  const nextMembers: OsmMember[] = [...front, ...back];
  const apply = (nextTags: Record<string, string>, members: OsmMember[]): void => {
    const rel = data.relations.get(relationId);
    if (!rel) return;
    rel.tags = { ...nextTags };
    rel.members = members.map((member) => ({ ...member }));
    locallyModifiedRelations.set(relationId, rel);
    updatePendingRouteXmlForRelation(rel);
    render();
    updateRoutePanel();
    renderDraftMembers();
    updateExportButton();
    scheduleLocalDraftSave();
  };
  const label = relation.tags.name || relation.tags.ref || ('#' + relationId);
  apply(tags, nextMembers);
  pushHistory('конвертация маршрута «' + label + '» в PTv2',
    () => apply(prevTags, prevMembers),
    () => apply(tags, nextMembers));
  const msg = 'Маршрут «' + label + '» конвертирован в PTv2: добавлен public_transport:version=2, роли и порядок остановок нормализованы; геометрия не менялась';
  setStatus(msg);
  setDriveStatus(msg);
  openEditResultWizard(relationId, {
    oldRelation: prevRelation,
    oldData: data,
    title: 'Маршрут конвертирован в PTv2',
  });
}

function masterMode(rel: OsmRelation): RouteMode | null {
  if (!rel.tags.route_master) return null;
  return routeMode({ ...rel, tags: { ...rel.tags, route: rel.tags.route_master } });
}
function shortRelationLabel(rel: OsmRelation): string {
  const mode = routeMode(rel) ?? masterMode(rel);
  const ref = (rel.tags.ref ?? '').trim();
  const name = (rel.tags.name ?? '').trim();
  if (mode) return (routeModeLabel(mode) + (ref ? ' ' + ref : '')).trim();
  return name || ('relation ' + rel.id);
}
function routeDirection(rel: OsmRelation): string {
  const from = (rel.tags.from ?? '').trim();
  const to = (rel.tags.to ?? '').trim();
  if (from || to) return (from + ' → ' + to).trim();
  return (rel.tags.name ?? '').trim();
}
function sameRouteFamily(a: OsmRelation, b: OsmRelation): boolean {
  const modeA = routeMode(a);
  if (!modeA || modeA !== routeMode(b)) return false;
  const refA = (a.tags.ref ?? '').trim().toLowerCase();
  const refB = (b.tags.ref ?? '').trim().toLowerCase();
  if (refA && refB) return refA === refB;
  const nameA = (a.tags.name ?? '').trim().toLowerCase();
  const nameB = (b.tags.name ?? '').trim().toLowerCase();
  return !!nameA && nameA === nameB;
}
function mastersForRoute(routeId: number): OsmRelation[] {
  const ids = new Set<number>(masterParents.get(routeId) ?? []);
  for (const rel of data.relations.values()) {
    if (!isRouteMaster(rel)) continue;
    if (rel.members.some((member) => member.type === 'relation' && member.ref === routeId)) {
      ids.add(rel.id);
      masterRelations.set(rel.id, rel);
    }
  }
  for (const [id, rel] of masterRelations) {
    if (rel.members.some((member) => member.type === 'relation' && member.ref === routeId)) ids.add(id);
  }
  return [...ids]
    .map((id) => masterRelations.get(id) ?? data.relations.get(id))
    .filter((rel): rel is OsmRelation => !!rel && isRouteMaster(rel));
}
async function loadMasterChildrenForRoute(routeId: number): Promise<void> {
  if (masterChildrenLoaded.has(routeId) || masterChildrenLoading.has(routeId)) return;
  masterChildrenLoading.add(routeId);
  try {
    const ids = masterParents.get(routeId) ?? new Set<number>();
    const childIds = new Set<number>();
    for (const mid of ids) {
      for (const member of masterRelations.get(mid)?.members ?? []) {
        if (member.type === 'relation') childIds.add(member.ref);
      }
    }
    await Promise.all([...childIds].map(async (cid) => {
      if (data.relations.has(cid) || masterChildRelations.has(cid)) return;
      try {
        const parsed = await fetchRelation(cid);
        const rel = parsed.relations.get(cid);
        if (rel) masterChildRelations.set(cid, rel);
      } catch { /* маршрут мог быть удалён/недоступен — не критично */ }
    }));
    masterChildrenLoaded.add(routeId);
  } finally {
    masterChildrenLoading.delete(routeId);
  }
}
function ensureMastersForRoute(route: OsmRelation, force = false): void {
  const id = route.id;
  if (masterLoads.has(id)) return;
  if (masterParents.has(id)) {
    if (!masterChildrenLoaded.has(id) && !masterChildrenLoading.has(id)) {
      void loadMasterChildrenForRoute(id).then(() => updateMasterDock());
    }
    return;
  }
  const failedAt = masterFailed.get(id) ?? 0;
  if (!force && Date.now() - failedAt < 20000) return;
  masterFailed.delete(id);
  const task = (async () => {
    try {
      const parents = await fetchRelationParents(id);
      const ids = new Set<number>();
      for (const rel of parents.relations.values()) {
        if (isRouteMaster(rel)) {
          masterRelations.set(rel.id, rel);
          ids.add(rel.id);
        }
      }
      masterParents.set(id, ids);
      await loadMasterChildrenForRoute(id);
    } catch (error) {
      console.warn('route_master load failed', error);
      masterFailed.set(id, Date.now());
    } finally {
      masterLoads.delete(id);
      updateMasterDock();
    }
  })();
  masterLoads.set(id, task);
}
function scheduleMasterUiRefresh(): void {
  if (masterUiTimer !== undefined) return;
  masterUiTimer = window.setTimeout(() => {
    masterUiTimer = undefined;
    updateRoutePanel();
    updateMasterDock();
  }, 140);
}
function requestMasterStatus(routeId: number): void {
  if (masterParents.has(routeId) || masterLoads.has(routeId) || masterQueued.has(routeId)) return;
  const failedAt = masterFailed.get(routeId) ?? 0;
  if (Date.now() - failedAt < 20000) return;
  masterQueue.push(routeId);
  masterQueued.add(routeId);
  pumpMasterQueue();
}
function pumpMasterQueue(): void {
  while (masterQueueActive < MASTER_QUEUE_CONCURRENCY && masterQueue.length > 0) {
    const id = masterQueue.shift()!;
    masterQueued.delete(id);
    masterQueueActive += 1;
    void (async () => {
      try {
        if (!masterParents.has(id) && !masterLoads.has(id)) {
          const parents = await fetchRelationParents(id);
          const ids = new Set<number>();
          for (const rel of parents.relations.values()) {
            if (isRouteMaster(rel)) {
              masterRelations.set(rel.id, rel);
              ids.add(rel.id);
            }
          }
          masterParents.set(id, ids);
          masterFailed.delete(id);
        }
      } catch {
        masterFailed.set(id, Date.now());
      } finally {
        masterQueueActive -= 1;
        pumpMasterQueue();
        scheduleMasterUiRefresh();
      }
    })();
  }
}
function pendingMasterCreateForRoute(routeId: number): PendingMasterCreate | undefined {
  return pendingMasterCreates.find((create) => create.routeIds.includes(routeId));
}
function pendingJoinMasterIdsForRoute(routeId: number): number[] {
  const out: number[] = [];
  for (const [mid, adds] of pendingMasterJoins) if (adds.has(routeId)) out.push(mid);
  return out;
}
function routeInPendingMaster(routeId: number): boolean {
  return !!pendingMasterCreateForRoute(routeId) || pendingJoinMasterIdsForRoute(routeId).length > 0;
}
function activeMastersForRoute(routeId: number): OsmRelation[] {
  return mastersForRoute(routeId).filter((master) => !pendingMasterRemovals.get(master.id)?.has(routeId));
}
function hasActualMaster(routeId: number): boolean {
  const ids = masterParents.get(routeId);
  if (ids && ids.size > 0) {
    for (const id of ids) {
      if (!pendingMasterRemovals.get(id)?.has(routeId)) return true;
    }
    // Все известные мастера помечены на удаление — проверяем ещё данные.
  }
  return activeMastersForRoute(routeId).length > 0;
}
function isRouteCoveredByMaster(routeId: number): boolean {
  return hasActualMaster(routeId) || routeInPendingMaster(routeId);
}
function masterNameForGroup(group: RouteGroup): string {
  const t = group.relation.tags;
  const ref = (group.ref || t.ref || '').trim();
  let typeName = 'Автобус';
  if (group.mode === 'tram') typeName = 'Трамвай';
  else if (group.mode === 'trolleybus') typeName = 'Троллейбус';
  else if (group.mode === 'rail') typeName = 'Поезд';
  else if (t.electric_bus === 'yes' || t.bus === 'electric' || /электробус/i.test(t.name ?? '')) typeName = 'Электробус';
  return (typeName + (ref ? ' ' + ref : '')).trim();
}
function removeRouteFromPendingMasters(routeId: number): void {
  for (let i = pendingMasterCreates.length - 1; i >= 0; i--) {
    const create = pendingMasterCreates[i];
    const idx = create.routeIds.indexOf(routeId);
    if (idx >= 0) create.routeIds.splice(idx, 1);
    if (create.routeIds.length === 0) pendingMasterCreates.splice(i, 1);
  }
  for (const [mid, adds] of pendingMasterJoins) {
    adds.delete(routeId);
    if (adds.size === 0) pendingMasterJoins.delete(mid);
  }
}
function createMasterForGroup(group: RouteGroup): void {
  const routeId = group.relation.id;
  if (hasActualMaster(routeId) || pendingMasterCreateForRoute(routeId)) return;
  removeRouteFromPendingMasters(routeId);
  const routeTag = ((group.relation.tags.route || group.mode || 'bus').split(';')[0] ?? 'bus').trim() || 'bus';
  const name = masterNameForGroup(group);
  pendingMasterCreates.push({
    tempId: nextMasterTempId--,
    mode: group.mode,
    routeMaster: routeTag,
    ref: (group.ref || group.relation.tags.ref || '').trim(),
    name,
    routeIds: [routeId],
  });
  setDriveStatus('Черновик мастера «' + name + '» · уйдёт в экспорт');
  updateRoutePanel();
  updateMasterDock();
}
function cancelPendingMasterForRoute(routeId: number): void {
  removeRouteFromPendingMasters(routeId);
  setDriveStatus('Изменения мастера отменены');
  updateRoutePanel();
  updateMasterDock();
}
function joinMaster(masterId: number, routeId: number, silent = false): void {
  const master = masterRelations.get(masterId) ?? data.relations.get(masterId);
  if (!master || !isRouteMaster(master)) return;
  const isActual = master.members.some((member) => member.type === 'relation' && member.ref === routeId);
  // Если маршрут ранее был помечен на удаление из этого мастера — просто возвращаем его.
  const removals = pendingMasterRemovals.get(masterId);
  if (removals?.has(routeId)) {
    removals.delete(routeId);
    if (removals.size === 0) pendingMasterRemovals.delete(masterId);
    if (isActual) {
      if (!silent) setDriveStatus('Маршрут возвращён в мастер «' + (master.tags.name || shortRelationLabel(master)) + '»');
      updateRoutePanel();
      updateMasterDock();
      return;
    }
  }
  if (isActual) return;
  // Убираем маршрут из черновика нового мастера или другого pending-присоединения.
  for (let i = pendingMasterCreates.length - 1; i >= 0; i--) {
    const create = pendingMasterCreates[i];
    const idx = create.routeIds.indexOf(routeId);
    if (idx >= 0) create.routeIds.splice(idx, 1);
    if (create.routeIds.length === 0) pendingMasterCreates.splice(i, 1);
  }
  for (const [otherId, adds] of pendingMasterJoins) {
    if (otherId === masterId) continue;
    adds.delete(routeId);
    if (adds.size === 0) pendingMasterJoins.delete(otherId);
  }
  let adds = pendingMasterJoins.get(masterId);
  if (!adds) {
    adds = new Set<number>();
    pendingMasterJoins.set(masterId, adds);
  }
  adds.add(routeId);
  if (!silent) setDriveStatus('Маршрут будет добавлен в мастер «' + (master.tags.name || shortRelationLabel(master)) + '» при экспорте');
  updateRoutePanel();
  updateMasterDock();
}
function removeRouteFromMasterDraft(masterId: number | null, createSpec: PendingMasterCreate | null, routeId: number): void {
  if (createSpec) {
    const idx = createSpec.routeIds.indexOf(routeId);
    if (idx < 0) return;
    createSpec.routeIds.splice(idx, 1);
    if (createSpec.routeIds.length === 0) {
      const ci = pendingMasterCreates.indexOf(createSpec);
      if (ci >= 0) pendingMasterCreates.splice(ci, 1);
    }
    setDriveStatus('Маршрут убран из черновика мастера');
    updateRoutePanel();
    updateMasterDock();
    return;
  }
  if (masterId === null) return;
  const master = masterRelations.get(masterId) ?? data.relations.get(masterId);
  if (!master || !isRouteMaster(master)) return;
  // Если маршрут ещё не в мастере, а только присоединён черновиком — отменяем присоединение.
  const adds = pendingMasterJoins.get(masterId);
  if (adds?.has(routeId) && !master.members.some((member) => member.type === 'relation' && member.ref === routeId)) {
    adds.delete(routeId);
    if (adds.size === 0) pendingMasterJoins.delete(masterId);
    setDriveStatus('Присоединение к мастеру отменено');
    updateRoutePanel();
    updateMasterDock();
    return;
  }
  const removals = pendingMasterRemovals.get(masterId) ?? new Set<number>();
  const actualMembers = master.members
    .filter((member) => member.type === 'relation')
    .map((member) => member.ref);
  const visibleCount = actualMembers.filter((id) => !removals.has(id)).length;
  if (visibleCount <= 1) {
    setDriveStatus('В мастере должен остаться хотя бы один маршрут');
    return;
  }
  let set = pendingMasterRemovals.get(masterId);
  if (!set) {
    set = new Set<number>();
    pendingMasterRemovals.set(masterId, set);
  }
  set.add(routeId);
  const rel = data.relations.get(routeId) ?? masterChildRelations.get(routeId);
  setDriveStatus('Маршрут ' + (rel ? shortRelationLabel(rel) : 'relation ' + routeId) + ' будет удалён из мастера при экспорте');
  updateRoutePanel();
  updateMasterDock();
}
function addRouteToPendingCreate(create: PendingMasterCreate, routeId: number): void {
  if (create.routeIds.includes(routeId)) return;
  // Убираем возможное прежнее pending-членство этого маршрута в другом мастере.
  for (let i = pendingMasterCreates.length - 1; i >= 0; i--) {
    const other = pendingMasterCreates[i];
    if (other === create) continue;
    const idx = other.routeIds.indexOf(routeId);
    if (idx >= 0) other.routeIds.splice(idx, 1);
    if (other.routeIds.length === 0) pendingMasterCreates.splice(i, 1);
  }
  for (const [mid, adds] of pendingMasterJoins) {
    adds.delete(routeId);
    if (adds.size === 0) pendingMasterJoins.delete(mid);
  }
  if (!pendingMasterCreates.includes(create)) pendingMasterCreates.push(create);
  create.routeIds.push(routeId);
  const rel = data.relations.get(routeId) ?? masterChildRelations.get(routeId);
  setDriveStatus('В черновик мастера добавлен маршрут ' + (rel ? shortRelationLabel(rel) : 'relation ' + routeId));
  updateRoutePanel();
  updateMasterDock();
}
function selectRelationById(id: number): void {
  const group = visibleGroups().find((entry) => entry.relation.id === id);
  if (group) {
    selectRoute(group.key, false);
    void ensureRelationLoaded(group.key);
    return;
  }
  void loadRoute(id, false);
}
type MasterCardKind = 'current' | 'master' | 'missing' | 'phantom' | 'warn';
function masterDockCard(
  kind: MasterCardKind,
  title: string,
  relationId: number | null,
  sub: string,
  color: string | null,
  onClick?: () => void,
): HTMLDivElement {
  const card = document.createElement('div');
  card.className = 'master-card ' + kind;
  if (color) card.style.setProperty('--dot', color);
  const head = document.createElement('div');
  head.className = 'master-card-head';
  if (color) {
    const dot = document.createElement('span');
    dot.className = 'master-card-dot';
    head.appendChild(dot);
  }
  const kindEl = document.createElement('span');
  kindEl.className = 'master-card-kind';
  kindEl.textContent = kind === 'current' ? 'маршрут' : kind === 'master' ? 'мастер' : kind === 'phantom' ? 'фантом' : kind === 'warn' ? '⚠ нет мастера' : 'мастер';
  head.appendChild(kindEl);
  const titleEl = document.createElement('span');
  titleEl.className = 'master-card-title';
  titleEl.textContent = title;
  head.appendChild(titleEl);
  if (relationId !== null) {
    const idEl = document.createElement('span');
    idEl.className = 'master-card-id';
    idEl.textContent = '#' + relationId;
    idEl.title = 'relation ' + relationId;
    head.appendChild(idEl);
  }
  card.appendChild(head);
  if (sub) {
    const subEl = document.createElement('div');
    subEl.className = 'master-card-sub';
    subEl.textContent = sub;
    card.appendChild(subEl);
  }
  if (onClick) {
    card.title = 'Выбрать маршрут';
    card.addEventListener('click', onClick);
  }
  return card;
}
/** На телефоне окошко мастера поднимаем над нижней панелью маршрута, чтобы не перекрывать «Сброс» и другие кнопки. */
function positionMasterDock(): void {
  const dock = document.getElementById('master-dock');
  if (!dock) return;
  if (window.innerWidth > 700) {
    dock.style.bottom = '';
    return;
  }
  const panel = document.getElementById('route-panel');
  const rect = panel?.getBoundingClientRect();
  if (rect && rect.height > 0) {
    dock.style.bottom = Math.max(10, Math.round(window.innerHeight - rect.top + 8)) + 'px';
  } else {
    dock.style.bottom = '10px';
  }
}
function updateMasterDock(): void {
  scheduleLocalDraftSave();
  const dock = document.getElementById('master-dock');
  const body = document.getElementById('master-dock-body');
  if (!dock || !body) return;
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) {
    // Окошко мастера появляется только при выбранном маршруте ОТ и исчезает при снятии выбора.
    dock.classList.add('hidden');
    body.textContent = '';
    return;
  }
  const selected = group.relation;
  const selectedId = selected.id;
  if (isCircularRouteRelation(selected)) {
    // Для кольцевых маршрутов проверку мастера не показываем и не запрашиваем:
    // одиночный кольцевой маршрут без route_master — норма, предупреждение вводило в заблуждение.
    if (!masterParents.has(selectedId)) {
      const localIds = new Set<number>();
      for (const rel of data.relations.values()) {
        if (isRouteMaster(rel) && rel.members.some((member) => member.type === 'relation' && member.ref === selectedId)) {
          masterRelations.set(rel.id, rel);
          localIds.add(rel.id);
        }
      }
      masterParents.set(selectedId, localIds);
    }
    const hasMasterOrPending = activeMastersForRoute(selectedId).length > 0
      || !!pendingMasterCreateForRoute(selectedId)
      || pendingJoinMasterIdsForRoute(selectedId).length > 0;
    if (!hasMasterOrPending) {
      dock.classList.add('hidden');
      body.textContent = '';
      return;
    }
  } else {
    ensureMastersForRoute(selected);
  }
  const masters = activeMastersForRoute(selectedId);
  const failed = masterFailed.get(selectedId) ?? 0;
  const loading = masterLoads.has(selectedId);
  const uncertain = !masterParents.has(selectedId) && !loading && Date.now() - failed >= 20000;

  // «Соседи» — все известные маршруты того же вида и номера: из списка,
  // из мастеров и из загруженных отношений (даже если их геометрия не загружена).
  const siblings: Array<{ relation: OsmRelation; group: RouteGroup | null }> = [];
  const siblingSeen = new Set<number>([selectedId]);
  const addSibling = (relation: OsmRelation, group: RouteGroup | null): void => {
    if (siblingSeen.has(relation.id)) return;
    const mode = routeMode(relation);
    if (!mode || !TRANSIT_MODES.has(mode)) return;
    if (!sameRouteFamily(selected, relation)) return;
    siblingSeen.add(relation.id);
    siblings.push({ relation, group });
  };
  for (const entry of visibleGroups()) addSibling(entry.relation, entry);
  for (const rel of masterChildRelations.values()) addSibling(rel, null);
  for (const rel of data.relations.values()) addSibling(rel, null);
  let siblingsLoading = false;
  for (const sibling of siblings) {
    if (!masterParents.has(sibling.relation.id)) {
      requestMasterStatus(sibling.relation.id);
      if (!masterLoads.has(sibling.relation.id)) siblingsLoading = true;
    }
  }

  const pendingCreate = pendingMasterCreateForRoute(selectedId);
  const pendingJoinIds = pendingJoinMasterIdsForRoute(selectedId);
  const pendingJoinMasters = pendingJoinIds
    .map((id) => masterRelations.get(id) ?? data.relations.get(id))
    .filter((rel): rel is OsmRelation => !!rel && isRouteMaster(rel));

  dock.classList.remove('hidden');
  dock.classList.toggle('no-master', masters.length === 0 && !pendingCreate && pendingJoinMasters.length === 0);
  body.textContent = '';
  positionMasterDock();

  const cardForMaster = (
    master: OsmRelation | null,
    createSpec: PendingMasterCreate | null,
  ): HTMLDivElement => {
    const memberIds = createSpec
      ? createSpec.routeIds.slice()
      : (master?.members
        .filter((member) => member.type === 'relation')
        .map((member) => member.ref)
        .filter((id) => !pendingMasterRemovals.get(master!.id)?.has(id)) ?? []);
    const pendingAdds = !createSpec && master ? pendingMasterJoins.get(master.id) : undefined;
    const shownIds = memberIds.slice();
    if (pendingAdds) {
      for (const id of pendingAdds) if (!shownIds.includes(id)) shownIds.push(id);
    }
    const title = createSpec
      ? (createSpec.name + ' · черновик')
      : (master!.tags.name || shortRelationLabel(master!));
    const kindMode = createSpec ? createSpec.mode : masterMode(master!) ?? group.mode;
    const refValue = createSpec ? createSpec.ref : (master!.tags.ref ?? '');
    const sub = (createSpec ? 'новый route_master · будет создан при экспорте · ' : '')
      + 'направлений: ' + shownIds.length
      + (refValue || kindMode ? ' · ' + (routeModeLabel(kindMode) + ' ' + refValue).trim() : '');
    const card = masterDockCard(
      'master',
      title,
      createSpec ? null : master!.id,
      sub,
      '#7fd6a0',
    );
    const list = document.createElement('div');
    list.className = 'master-members';
    for (const id of shownIds) {
      const rel = data.relations.get(id) ?? masterChildRelations.get(id);
      const memberGroup = visibleGroups().find((entry) => entry.relation.id === id);
      const row = document.createElement('div');
      const isPendingAdd = !!pendingAdds?.has(id) || (!!createSpec && id !== selectedId);
      row.className = 'master-member' + (id === selectedId ? ' active' : '') + (isPendingAdd ? ' pending' : '');
      const dot = document.createElement('span');
      dot.className = 'master-card-dot';
      dot.style.setProperty('--dot', memberGroup?.color ?? (rel ? routeColor('route:' + id) : '#7f8aa0'));
      row.appendChild(dot);
      const name = document.createElement('span');
      name.className = 'master-member-name';
      name.textContent = rel
        ? (shortRelationLabel(rel) + (routeDirection(rel) ? ' · ' + routeDirection(rel) : ''))
        : 'relation ' + id;
      row.appendChild(name);
      if (isPendingAdd) {
        const mark = document.createElement('span');
        mark.className = 'master-pending-mark';
        mark.textContent = 'черновик';
        row.appendChild(mark);
      }
      const idEl = document.createElement('span');
      idEl.className = 'master-member-id';
      idEl.textContent = 'relation ' + id;
      row.appendChild(idEl);
      if (proUi) {
        const minus = document.createElement('button');
        minus.type = 'button';
        minus.className = 'master-member-btn minus';
        minus.textContent = '−';
        minus.title = 'Убрать маршрут из мастера (черновик, уйдёт в экспорт)';
        const onlyOne = shownIds.length <= 1;
        if (onlyOne && master) minus.disabled = true;
        minus.addEventListener('click', (event) => {
          event.stopPropagation();
          removeRouteFromMasterDraft(createSpec ? null : master!.id, createSpec, id);
        });
        row.appendChild(minus);
      }
      row.title = 'Выбрать маршрут relation ' + id;
      row.addEventListener('click', () => selectRelationById(id));
      list.appendChild(row);
    }
    if (shownIds.length > 0) card.appendChild(list);

    // Фантомные соседние маршруты, которые подходят к этому мастеру.
    const candidateRoutes = siblings.filter((entry) =>
      !shownIds.includes(entry.relation.id)
      && !routeInPendingMaster(entry.relation.id)
      && !hasActualMaster(entry.relation.id));
    if (candidateRoutes.length > 0) {
      const label = document.createElement('div');
      label.className = 'master-section-label';
      label.textContent = 'Фантом · можно добавить в мастер';
      card.appendChild(label);
      const chips = document.createElement('div');
      chips.className = 'master-phantoms';
      for (const entry of candidateRoutes) {
        const chip = document.createElement('div');
        chip.className = 'master-phantom-chip';
        const dot = document.createElement('span');
        dot.className = 'master-card-dot';
        dot.style.setProperty('--dot', entry.group?.color ?? routeColor('route:' + entry.relation.id));
        chip.appendChild(dot);
        const text = document.createElement('span');
        text.className = 'master-phantom-text';
        text.textContent = (entry.group?.label ?? shortRelationLabel(entry.relation)) + ' '
          + (routeDirection(entry.relation) || entry.group?.name || entry.relation.tags.name || '')
          + ' · relation ' + entry.relation.id;
        chip.appendChild(text);
        const addPhantom = (): void => {
          if (createSpec) addRouteToPendingCreate(createSpec, entry.relation.id);
          else if (master) joinMaster(master.id, entry.relation.id);
        };
        // В простом режиме фантом добавляется в мастер простым нажатием; в Pro есть
        // ещё и явная кнопка «+». Удаление из мастера — только в Pro.
        if (proUi) {
          const plus = document.createElement('button');
          plus.type = 'button';
          plus.className = 'master-member-btn plus';
          plus.textContent = '+';
          plus.title = 'Добавить подходящий маршрут в мастер (черновик, уйдёт в экспорт)';
          plus.addEventListener('click', (event) => {
            event.stopPropagation();
            addPhantom();
          });
          chip.appendChild(plus);
        }
        chip.title = 'Нажмите, чтобы добавить подходящий маршрут в мастер (черновик, уйдёт в экспорт)';
        chip.addEventListener('click', addPhantom);
        chips.appendChild(chip);
      }
      card.appendChild(chips);
    }
    if (proUi) {
      const addWrap = document.createElement('div');
      addWrap.className = 'master-add-id';
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'master-member-btn plus master-add-id-toggle';
      toggle.textContent = '+';
      toggle.title = 'Добавить маршрут в мастер по номеру relation';
      const addKey = createSpec ? 'create:' + createSpec.tempId : 'master:' + (master?.id ?? 0);
      const form = document.createElement('div');
      form.className = 'master-add-id-form' + (masterAddFormOpenKey === addKey ? '' : ' hidden');
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'master-relation-input';
      input.placeholder = 'номер relation';
      input.inputMode = 'numeric';
      input.autocomplete = 'off';
      if (masterAddFormOpenKey === addKey) input.value = masterAddFormValue;
      input.addEventListener('input', () => {
        if (masterAddFormOpenKey === addKey) masterAddFormValue = input.value;
      });
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'master-action-btn add-id-ok';
      ok.textContent = 'Добавить';
      const err = document.createElement('div');
      err.className = 'master-note master-add-id-error';
      const submit = async (): Promise<void> => {
        const raw = input.value.trim().replace(/^#/, '').replace(/^relation\s*/i, '');
        const id = Number(raw);
        if (!Number.isInteger(id) || id <= 0) {
          err.textContent = 'Введите номер relation (например, 14285758)';
          return;
        }
        if (shownIds.includes(id)) {
          err.textContent = 'Этот маршрут уже в мастере';
          return;
        }
        err.textContent = '';
        let rel = data.relations.get(id) ?? masterChildRelations.get(id) ?? null;
        if (!rel) {
          try {
            const parsed = await fetchRelation(id);
            rel = parsed.relations.get(id) ?? null;
            if (rel) masterChildRelations.set(id, rel);
          } catch {
            err.textContent = 'Не удалось загрузить relation ' + id;
            return;
          }
        }
        if (!rel || !routeMode(rel)) {
          err.textContent = 'relation ' + id + ' — не отношение маршрута';
          return;
        }
        const mode = routeMode(rel);
        if (!mode || !TRANSIT_MODES.has(mode)) {
          err.textContent = 'relation ' + id + ' — не маршрут общественного транспорта';
          return;
        }
        masterAddFormOpenKey = null;
        masterAddFormValue = '';
        if (createSpec) addRouteToPendingCreate(createSpec, id);
        else if (master) joinMaster(master.id, id);
      };
      toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        const opening = form.classList.contains('hidden');
        if (opening) {
          masterAddFormOpenKey = addKey;
          masterAddFormValue = '';
          form.classList.remove('hidden');
          input.focus();
        } else {
          masterAddFormOpenKey = null;
          masterAddFormValue = '';
          form.classList.add('hidden');
        }
        err.textContent = '';
      });
      ok.addEventListener('click', (event) => {
        event.stopPropagation();
        void submit();
      });
      input.addEventListener('click', (event) => event.stopPropagation());
      input.addEventListener('keydown', (event) => {
        if ((event as KeyboardEvent).key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          void submit();
        }
      });
      form.append(input, ok);
      addWrap.append(toggle, form, err);
      card.appendChild(addWrap);
    }
    return card;
  };

  if (masters.length > 0 || pendingCreate || pendingJoinMasters.length > 0) {
    for (const master of masters) body.appendChild(cardForMaster(master, null));
    for (const master of pendingJoinMasters) {
      if (!masters.some((existing) => existing.id === master.id)) body.appendChild(cardForMaster(master, null));
    }
    if (pendingCreate) body.appendChild(cardForMaster(null, pendingCreate));

    if (pendingCreate || pendingJoinMasters.some((master) => pendingMasterJoins.get(master.id)?.has(selectedId))) {
      const actions = document.createElement('div');
      actions.className = 'master-actions';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'master-action-btn cancel';
      cancel.textContent = pendingCreate ? 'Отменить новый мастер' : 'Отменить присоединение';
      cancel.addEventListener('click', () => cancelPendingMasterForRoute(selectedId));
      actions.appendChild(cancel);
      body.appendChild(actions);
    }
    return;
  }

  if (loading || uncertain) {
    body.appendChild(masterDockCard('missing', 'Мастер маршрута', null, 'Проверяем…', null));
    return;
  }
  if (failed && Date.now() - failed < 20000) {
    body.appendChild(masterDockCard('missing', 'Мастер маршрута', null, 'Не удалось проверить · выберите маршрут ещё раз', null));
    return;
  }

  // Мастера нет: подсвечиваем окошко и предлагаем создать мастер или присоединиться к подходящему.
  body.appendChild(masterDockCard(
    'warn',
    'Мастера нет',
    null,
    'У маршрута нет route_master · для одиночного/кольцевого это нормально',
    null,
  ));

  const candidateMasters = new Map<number, OsmRelation>();
  for (const sibling of siblings) {
    for (const master of activeMastersForRoute(sibling.relation.id)) candidateMasters.set(master.id, master);
  }
  const actions = document.createElement('div');
  actions.className = 'master-actions';
  for (const master of candidateMasters.values()) {
    const isActualMember = master.members.some((member) => member.type === 'relation' && member.ref === selectedId);
    const removedPending = !!pendingMasterRemovals.get(master.id)?.has(selectedId);
    if (isActualMember && !removedPending) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'master-action-btn join';
    const masterLabel = master.tags.name || shortRelationLabel(master);
    btn.textContent = (isActualMember ? 'Вернуть в мастер «' : 'Присоединиться к «') + masterLabel + '» #' + master.id;
    btn.title = isActualMember
      ? 'Отменить удаление маршрута из мастера'
      : 'Добавить этот маршрут в существующий route_master (черновик, уйдёт в экспорт)';
    btn.addEventListener('click', () => joinMaster(master.id, selectedId));
    actions.appendChild(btn);
  }
  const createBtn = document.createElement('button');
  createBtn.type = 'button';
  createBtn.className = 'master-action-btn create';
  createBtn.textContent = '＋ Создать мастер';
  createBtn.title = 'Создать новый route_master для этого маршрута (черновик, уйдёт в экспорт)';
  createBtn.addEventListener('click', () => createMasterForGroup(group));
  actions.appendChild(createBtn);
  body.appendChild(actions);
  if (siblingsLoading && candidateMasters.size === 0) {
    const note = document.createElement('div');
    note.className = 'master-note';
    note.textContent = 'Ищем подходящий существующий мастер у соседних маршрутов…';
    body.appendChild(note);
  }
}

/** Режим просмотра: включить/выключить маршрут в наборе показываемых на карте. */
function toggleViewPinnedRoute(key: string, fit = false): void {
  if (viewPinnedRoutes.has(key)) {
    viewPinnedRoutes.delete(key);
    if (selectedRouteKey === key) {
      const next = [...viewPinnedRoutes][viewPinnedRoutes.size - 1] ?? null;
      selectRoute(next, false);
    } else {
      render();
      updateRoutePanel();
    }
    return;
  }
  viewPinnedRoutes.add(key);
  selectRoute(key, fit);
  void ensureRelationLoaded(key);
}

function selectRoute(key: string | null, fit = false): void {
  // Выбрали другой маршрут (или сняли выбор) — слежение за прежней моделькой отпускаем.
  if (fleetFollow && fleetFollow.key !== key) releaseFleetFollow(false);
  selectedRouteKey = key;
  selectedRouteRelationId = key
    ? visibleGroups().find((entry) => entry.key === key)?.relation.id ?? null
    : null;
  if (key === null) {
    viewPinnedRoutes.clear();
  } else if (uiMode === 'view' && !viewPinnedRoutes.has(key)) {
    // Выбор из поиска/ссылки/карты заменяет набор выбранных маршрутов одним,
    // а добавление второго кликом по списку сохраняет уже выбранные.
    viewPinnedRoutes.clear();
    viewPinnedRoutes.add(key);
  }
  if (key) {
    const chosen = visibleGroups().find((group) => group.key === key);
    if (chosen) {
      inputs.route.value = String(chosen.relation.id);
      const stopMember = chosen.relation.members.find((member) => member.type === 'node' && isStopRole(member.role));
      const stopNode = stopMember ? data.nodes.get(stopMember.ref) : null;
      const stopPoint = stopMember ? liveNodePoint(stopMember.ref) : null;
      if (stopPoint) setStart(stopPoint, stopNode?.tags.name || 'первая остановка');
    }
  }
  routes3d.setSelected(key, key !== null);
  if (key) {
    void ensureRelationLoaded(key);
    const chosenForMaster = visibleGroups().find((entry) => entry.key === key);
    if (chosenForMaster && isTransitGroup(chosenForMaster)) {
      ensureMastersForRoute(chosenForMaster.relation, true);
      void ensureRouteStopMemberNamesLoaded(chosenForMaster.relation.id);
    }
  }
  render();
  updateRoutePanel();
  updateMasterDock();
  updateRunButtons();
  syncRelationUrl();
  if (fit && key) {
    const group = visibleGroups().find((entry) => entry.key === key);
    if (group) {
      const bounds = routeBounds([group.relation], data);
      if (bounds) {
        suppressFollowUntil = Date.now() + 1200;
        map.fitBounds([[bounds.west, bounds.south], [bounds.east, bounds.north]], {
          padding: 80, pitch: 55, bearing: -24, duration: 500,
        });
      }
    }
  }
}

function groupsInView(): RouteGroup[] {
  const bounds = map.getBounds();
  const west = bounds.getWest();
  const east = bounds.getEast();
  const south = bounds.getSouth();
  const north = bounds.getNorth();
  return visibleGroups().filter((group) => {
    const box = routeBounds([group.relation], data);
    if (!box) return false;
    return !(box.east < west || box.west > east || box.north < south || box.south > north);
  });
}

/** Ключ для поиска по номеру/ref: нижний регистр, ё→е, латиница-двойники и кириллица в одном виде. */
function routeSearchKey(value: string): string {
  const map: Record<string, string> = {
    а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x',
    к: 'k', м: 'm', т: 't', н: 'h', в: 'b', і: 'i', ј: 'j',
  };
  return value.toLowerCase().replace(/ё/g, 'е').replace(/[аеорсухкмтнвіј]/g, (ch) => map[ch] ?? ch);
}
/** То же без пробелов и тире: «А 6» и «а6», «10 а» и «10а» ищутся одинаково. */
function routeSearchCompact(value: string): string {
  return routeSearchKey(value).replace(/[\s\-–—]+/g, '');
}


// ── Проверка геометрии маршрута на разрывы ────────────────────────────────
// Анализируем только полностью загруженные отношения (иначе часть way ещё не
// подгружена и можно получить ложный разрыв).
interface RouteGap {
  kind: 'between' | 'closure';
  afterWay: number | null;
  beforeWay: number;
  meters: number;
  from: LonLat;
  to: LonLat;
  mid: LonLat;
}
function routeGapsFor(relation: OsmRelation): RouteGap[] {
  const gaps: RouteGap[] = [];
  const wayMembers = relation.members.filter((member) => member.type === 'way' && member.role !== 'platform');
  let prevEnd: LonLat | null = null;
  let prevWayId: number | null = null;
  let chainStart: LonLat | null = null;
  let allWaysLoaded = true;
  const firstStopMember = relation.members.find((member) => member.type === 'node' && isStopRole(member.role));
  const firstStopAnchor = firstStopMember ? liveNodePoint(firstStopMember.ref) : null;
  for (const member of wayMembers) {
    const way = data.ways.get(member.ref);
    if (!way) {
      // При неполной загрузке часть way отсутствует — не рисуем ложный разрыв через пропуск.
      allWaysLoaded = false;
      prevEnd = null;
      prevWayId = member.ref;
      continue;
    }
    let coords = wayCoords(way, data);
    if (coords.length < 2) continue;
    if (!prevEnd && firstStopAnchor) {
      const dStart = distanceMeters(firstStopAnchor, coords[0]);
      const dEnd = distanceMeters(firstStopAnchor, coords[coords.length - 1]);
      if (dEnd < dStart) coords = [...coords].reverse();
    }
    if (prevEnd) {
      const dStart = distanceMeters(prevEnd, coords[0]);
      const dEnd = distanceMeters(prevEnd, coords[coords.length - 1]);
      if (dEnd < dStart) coords = [...coords].reverse();
      const gap = distanceMeters(prevEnd, coords[0]);
      if (gap > 2) {
        const from = prevEnd;
        const to = coords[0];
        gaps.push({
          kind: 'between',
          afterWay: prevWayId,
          beforeWay: member.ref,
          meters: gap,
          from,
          to,
          mid: [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2],
        });
      }
    } else if (!chainStart) {
      chainStart = coords[0];
    }
    prevEnd = coords[coords.length - 1];
    prevWayId = member.ref;
  }
  const isLoop = isCircularRouteRelation(relation);
  if (isLoop && allWaysLoaded && chainStart && prevEnd) {
    const gap = distanceMeters(prevEnd, chainStart);
    if (gap > 2) {
      gaps.push({
        kind: 'closure',
        afterWay: prevWayId,
        beforeWay: wayMembers[0]?.ref ?? 0,
        meters: gap,
        from: prevEnd,
        to: chainStart,
        mid: [(prevEnd[0] + chainStart[0]) / 2, (prevEnd[1] + chainStart[1]) / 2],
      });
    }
  }
  return gaps;
}
let routeGapMarkers: MapMarkerLike[] = [];
function updateGapMarkers(gaps: RouteGap[]): void {
  for (const marker of routeGapMarkers) marker.remove();
  routeGapMarkers = [];
  if (gaps.length === 0) return;
  for (const gap of gaps) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'map-gap-marker';
    el.textContent = '⚠';
    el.title = 'Разрыв линии маршрута: ' + Math.round(gap.meters) + ' м';
    el.addEventListener('click', (event) => {
      event.stopPropagation();
      map.flyTo({ center: gap.mid, zoom: Math.max(map.getZoom(), 18), pitch: 55 });
    });
    const marker = createMapMarker({ element: el, anchor: 'center' })
      .setLngLat(gap.mid)
      .addTo(map);
    routeGapMarkers.push(marker);
  }
}


// ── Pro-редактор точек дорог (только режим «Остановки») ───────────────────
interface RoadSegmentHit {
  wayId: number;
  index: number;
  lon: number;
  lat: number;
  distance: number;
}
function projectOnSegmentLonLat(lon: number, lat: number, a: LonLat, b: LonLat): LonLat {
  const latRad = (lat * Math.PI) / 180;
  const mx = (v: number): number => v * 111320 * Math.cos(latRad);
  const my = (v: number): number => v * 110540;
  const ax = mx(a[0]);
  const ay = my(a[1]);
  const bx = mx(b[0]);
  const by = my(b[1]);
  const px = mx(lon);
  const py = my(lat);
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}
function roadWayPoint(way: OsmWay, nodeId: number): LonLat | null {
  const node = data.nodes.get(nodeId);
  return node ? [node.lon, node.lat] : null;
}
function nearestRoadSegment(lon: number, lat: number, maxMeters: number): RoadSegmentHit | null {
  let best: RoadSegmentHit | null = null;
  for (const way of data.ways.values()) {
    if (!way.tags.highway && !way.tags.railway) continue;
    const nodes = way.nodes;
    for (let i = 0; i < nodes.length - 1; i++) {
      const a = roadWayPoint(way, nodes[i]);
      const b = roadWayPoint(way, nodes[i + 1]);
      if (!a || !b) continue;
      const p = projectOnSegmentLonLat(lon, lat, a, b);
      const d = distanceMeters([lon, lat], p);
      if (d <= maxMeters && (!best || d < best.distance)) {
        best = { wayId: way.id, index: i, lon: p[0], lat: p[1], distance: d };
      }
    }
  }
  return best;
}
function nodeWaysWithId(id: number): OsmWay[] {
  const out: OsmWay[] = [];
  for (const way of data.ways.values()) if (way.nodes.includes(id)) out.push(way);
  return out;
}
function roadNodeInRelation(id: number): boolean {
  for (const relation of data.relations.values()) {
    if (relation.members.some((member) => member.type === 'node' && member.ref === id)) return true;
  }
  return false;
}
/**
 * Причина, по которой точку дороги нельзя удалить (пустая строка — можно).
 * Наличие тегов не блокирует: их сначала предлагается снести отдельным окном.
 */
function roadNodeDeleteBlockReason(id: number): string {
  const node = data.nodes.get(id);
  if (!node) return 'точка не найдена';
  const ways = nodeWaysWithId(id);
  if (ways.length === 0) return 'точка не принадлежит ни одной линии';
  if (ways.length > 1) return 'точка является участником другой линии (пересечение нескольких линий)';
  const way = ways[0];
  const index = way.nodes.indexOf(id);
  if (index <= 0 || index >= way.nodes.length - 1) return 'точка является концом линии — её удаление разорвёт линию';
  if (roadNodeInRelation(id)) return 'точка является участником отношения';
  return '';
}
function roadNodeTagEntries(id: number): Array<[string, string]> {
  const node = data.nodes.get(id);
  if (!node) return [];
  return Object.entries(node.tags)
    .filter(([key]) => key !== 'type')
    .sort(([a], [b]) => a.localeCompare(b));
}
function canDeleteRoadNode(id: number): boolean {
  return roadNodeDeleteBlockReason(id) === '' && roadNodeTagEntries(id).length === 0;
}

let roadTagsDeleteResolve: ((ok: boolean) => void) | null = null;
/** Окно «удалить все теги с точки?»: Enter — да, Esc / ❌ — отмена. */
function askRoadTagsDelete(id: number, tags: Array<[string, string]>): Promise<boolean> {
  const modal = document.getElementById('road-tags-delete-modal');
  const list = document.getElementById('road-tags-delete-list');
  const text = document.getElementById('road-tags-delete-text');
  if (!modal || !list) return Promise.resolve(true);
  if (text) {
    text.textContent = 'У точки #' + id + ' есть теги. Чтобы удалить саму точку, сначала нужно снести все теги. '
      + 'Точка останется на линии; после очистки тегов нажмите Delete ещё раз.';
  }
  list.textContent = '';
  for (const [key, value] of tags) {
    const row = document.createElement('div');
    row.className = 'split-row';
    const keyEl = document.createElement('b');
    keyEl.textContent = key;
    row.append(keyEl, document.createTextNode(' = ' + value));
    list.appendChild(row);
  }
  modal.classList.remove('hidden');
  (document.getElementById('road-tags-delete-ok') as HTMLButtonElement | null)?.focus();
  return new Promise((resolve) => { roadTagsDeleteResolve = resolve; });
}
function closeRoadTagsDeleteModal(ok: boolean): void {
  document.getElementById('road-tags-delete-modal')?.classList.add('hidden');
  const resolve = roadTagsDeleteResolve;
  roadTagsDeleteResolve = null;
  resolve?.(ok);
}
function clearRoadNodeTags(id: number): void {
  const node = data.nodes.get(id);
  if (!node) return;
  const prevTags = { ...node.tags };
  const prevEdited = id > 0 ? editedNodes.get(id) : undefined;
  const apply = (tags: Record<string, string>, edited: Record<string, string> | undefined): void => {
    node.tags = { ...tags };
    if (id > 0) {
      if (edited) editedNodes.set(id, { ...edited });
      else editedNodes.delete(id);
    }
    roadTagsTargetId = null;
  };
  apply({}, id > 0 ? {} : undefined);
  pushHistory('удаление всех тегов с точки #' + id, () => {
    apply(prevTags, prevEdited);
    render();
    updateRoadNodeUi();
  }, () => {
    apply({}, id > 0 ? {} : undefined);
    render();
    updateRoadNodeUi();
  });
  render();
  updateRoadNodeUi();
  setDriveStatus('Все теги с точки #' + id + ' удалены · нажмите Delete ещё раз, чтобы удалить точку');
}
/** Delete или кнопка «Удалить» у точки дороги. */
async function requestDeleteRoadNode(): Promise<void> {
  if (!roadNodeEdit || selectedRoadNodeId === null) return;
  const id = selectedRoadNodeId;
  const node = data.nodes.get(id);
  if (!node) return;
  const block = roadNodeDeleteBlockReason(id);
  if (block) {
    setDriveStatus('Удалить точку нельзя: ' + block);
    updateRoadNodeUi();
    return;
  }
  const tags = roadNodeTagEntries(id);
  if (tags.length > 0) {
    const ok = await askRoadTagsDelete(id, tags);
    if (!ok) {
      setDriveStatus('Удаление тегов отменено');
      return;
    }
    clearRoadNodeTags(id);
    return;
  }
  deleteRoadNode(id);
}
function setWayNodesEdited(wayId: number, nodes: number[]): void {
  const way = data.ways.get(wayId);
  if (!way) return;
  if (!originalWayNodes.has(wayId)) originalWayNodes.set(wayId, way.nodes.slice());
  const orig = originalWayNodes.get(wayId)!;
  way.nodes = nodes.slice();
  if (nodes.length === orig.length && nodes.every((id, idx) => id === orig[idx])) {
    editedWayNodes.delete(wayId);
    originalWayNodes.delete(wayId);
  } else {
    editedWayNodes.set(wayId, nodes.slice());
  }
}
const ROAD_NODE_SPECIAL_KEYS = [
  'public_transport', 'bus', 'tram', 'train', 'subway', 'direction',
  'traffic_calming', 'crossing', 'crossing:signals', 'crossing:markings',
  'traffic_signals', 'traffic_signals:direction',
];
const ROAD_NODE_SPECIAL_HIGHWAY = new Set(['crossing', 'traffic_signals', 'stop', 'give_way']);
function isLegacyCrossing(tags: Record<string, string>): boolean {
  const old = (tags.crossing ?? '').trim().toLowerCase();
  if (tags.highway !== 'crossing' || !old || old === 'no' || old === 'informal') return false;
  // Старый тег crossing=* теперь остаётся для совместимости; переход считается
  // непереведённым, пока не добавлены новые ключи crossing:signals/crossing:markings.
  return !tags['crossing:signals'] || !tags['crossing:markings'];
}
function crossingOptions(tags: Record<string, string>): { marked: boolean; signals: boolean; markings: string } {
  const modernMarkings = (tags['crossing:markings'] ?? '').trim().toLowerCase();
  const modernSignals = (tags['crossing:signals'] ?? '').trim().toLowerCase();
  const oldCrossing = (tags.crossing ?? '').trim().toLowerCase();
  const marked = modernMarkings
    ? modernMarkings !== 'no' && modernMarkings !== 'none'
    : oldCrossing !== 'unmarked' && oldCrossing !== 'no';
  const signals = modernSignals
    ? modernSignals === 'yes' || modernSignals === 'dedicated' || modernSignals === 'shared'
    : oldCrossing === 'traffic_signals';
  const markings = modernMarkings && modernMarkings !== 'no' && modernMarkings !== 'none'
    ? tags['crossing:markings']
    : (marked ? 'yes' : 'no');
  return { marked, signals, markings };
}
function roadNodeKind(tags: Record<string, string>): string {
  if ((tags.public_transport ?? '') === 'stop_position') return 'stop_position';
  if (tags.highway === 'traffic_signals') return 'traffic_signals';
  if (tags.highway === 'crossing') return 'crossing';
  if (tags.highway === 'give_way') return 'give_way';
  if (tags.highway === 'stop') return 'stop';
  if (['bump', 'hump', 'table'].includes(tags.traffic_calming ?? '')) return 'calming';
  return 'normal';
}
function cleanedRoadNodeTags(tags: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = { ...tags };
  for (const key of ROAD_NODE_SPECIAL_KEYS) delete out[key];
  if (out.highway && ROAD_NODE_SPECIAL_HIGHWAY.has(out.highway)) delete out.highway;
  return out;
}
function commitRoadNodeTags(label: string, tags: Record<string, string>): void {
  if (selectedRoadNodeId === null) return;
  const id = selectedRoadNodeId;
  const node = data.nodes.get(id);
  if (!node) return;
  const prevTags = { ...node.tags };
  const prevEdited = id > 0 ? editedNodes.get(id) : undefined;
  const nextTags = { ...tags };
  roadTagsTargetId = null;
  const apply = (value: Record<string, string>): void => {
    node.tags = value;
    if (id > 0) editedNodes.set(id, value);
  };
  pushHistory(label, () => {
    node.tags = prevTags;
    if (id > 0) {
      if (prevEdited) editedNodes.set(id, prevEdited);
      else editedNodes.delete(id);
    }
  }, () => {
    apply({ ...nextTags });
  });
  apply(nextTags);
  render();
  renderStopEdit();
  updateRoadNodeUi();
}

// Ручное редактирование тегов выбранной точки дороги
let roadTagRows: Array<{ key: string; value: string }> = [];
let roadTagsTargetId: number | null = null;
let roadTagsBaseline: Record<string, string> = {};
let roadTagsEditedBaseline: Record<string, string> | undefined;
function roadTagsFromRows(): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const row of roadTagRows) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (!key || !value) continue;
    tags[key] = value;
  }
  return tags;
}
function applyRoadTagsLive(): void {
  if (selectedRoadNodeId === null) return;
  const node = data.nodes.get(selectedRoadNodeId);
  if (!node) return;
  const tags = roadTagsFromRows();
  node.tags = tags;
  if (node.id > 0) editedNodes.set(node.id, { ...tags });
}
function initRoadTagEditor(node: OsmNode): void {
  roadTagsTargetId = node.id;
  roadTagsBaseline = { ...node.tags };
  roadTagsEditedBaseline = node.id > 0 && editedNodes.has(node.id) ? { ...editedNodes.get(node.id)! } : undefined;
  roadTagRows = Object.entries(node.tags).map(([key, value]) => ({ key, value }));
  if (roadTagRows.length === 0) roadTagRows.push({ key: '', value: '' });
  renderRoadTagRows();
}
function clearRoadTagEditor(): void {
  roadTagsTargetId = null;
  roadTagsBaseline = {};
  roadTagsEditedBaseline = undefined;
  roadTagRows = [];
  const list = document.getElementById('road-node-tag-table');
  if (list) list.textContent = '';
}
function commitRoadTagEdit(field: string): void {
  if (selectedRoadNodeId === null) return;
  const id = selectedRoadNodeId;
  const node = data.nodes.get(id);
  if (!node) return;
  const afterTags = { ...node.tags };
  const beforeTags = { ...roadTagsBaseline };
  if (sameTags(beforeTags, afterTags)) return;
  const beforeEdited = roadTagsEditedBaseline ? { ...roadTagsEditedBaseline } : undefined;
  const afterEdited = id > 0 && editedNodes.has(id) ? { ...editedNodes.get(id)! } : undefined;
  roadTagsBaseline = afterTags;
  roadTagsEditedBaseline = afterEdited;
  const applyState = (tags: Record<string, string>, edited: Record<string, string> | undefined): void => {
    node.tags = { ...tags };
    if (id > 0) {
      if (edited) editedNodes.set(id, { ...edited });
      else editedNodes.delete(id);
    }
    roadTagsTargetId = null;
  };
  pushHistory('тег ' + field + ' у точки #' + id, () => {
    applyState(beforeTags, beforeEdited);
  }, () => {
    applyState(afterTags, afterEdited);
  });
  render();
  updateRoadNodeUi();
}
function renderRoadTagRows(): void {
  const list = document.getElementById('road-node-tag-table');
  if (!list) return;
  list.textContent = '';
  for (const row of roadTagRows) {
    const line = document.createElement('div');
    line.className = 'tag-row';
    const key = document.createElement('input');
    key.className = 'tag-key';
    key.value = row.key;
    key.placeholder = 'ключ';
    key.spellcheck = false;
    key.setAttribute('list', 'stop-tag-keys');
    key.title = row.key;
    const value = document.createElement('input');
    value.className = 'tag-value';
    value.value = row.value;
    value.placeholder = stopTagPlaceholder(row.key);
    value.spellcheck = false;
    value.title = row.value;
    key.addEventListener('input', () => {
      row.key = key.value;
      key.title = key.value;
      value.placeholder = stopTagPlaceholder(row.key);
      applyRoadTagsLive();
    });
    key.addEventListener('change', () => commitRoadTagEdit(row.key.trim() || 'ключ'));
    value.addEventListener('input', () => {
      row.value = value.value;
      value.title = value.value;
      applyRoadTagsLive();
    });
    value.addEventListener('change', () => commitRoadTagEdit(row.key.trim() || 'значение'));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'stop-remove';
    remove.textContent = '×';
    remove.title = 'Удалить тег';
    remove.addEventListener('click', () => {
      const index = roadTagRows.indexOf(row);
      if (index >= 0) roadTagRows.splice(index, 1);
      applyRoadTagsLive();
      commitRoadTagEdit(row.key.trim() || 'значение');
      renderRoadTagRows();
      updateRoadNodeUi();
    });
    line.append(key, value, remove);
    list.appendChild(line);
  }
}
function addRoadNodeTag(): void {
  if (selectedRoadNodeId === null) return;
  roadTagRows.push({ key: '', value: '' });
  renderRoadTagRows();
  const inputs = document.querySelectorAll<HTMLInputElement>('#road-node-tag-table .tag-key');
  inputs[inputs.length - 1]?.focus();
}

function setRoadNodeKind(kind: string): void {
  if (selectedRoadNodeId === null) return;
  const node = data.nodes.get(selectedRoadNodeId);
  if (!node) return;
  const tags = cleanedRoadNodeTags(node.tags);
  const oldKind = roadNodeKind(node.tags);
  const oldRaised = node.tags.traffic_calming === 'table';
  const oldCalming = ['bump', 'hump', 'table'].includes(node.tags.traffic_calming ?? '') ? node.tags.traffic_calming : 'bump';
  const oldDirection = node.tags.direction === 'backward' ? 'backward' : 'forward';
  const oldCrossingOptions = crossingOptions(node.tags);
  const oldSignals = oldCrossingOptions.signals ? 'yes' : 'no';
  const oldMarkings = oldCrossingOptions.marked ? oldCrossingOptions.markings : 'no';
  const oldTrafficDirection = (node.tags['traffic_signals:direction'] ?? node.tags.direction ?? '').trim().toLowerCase() === 'backward'
    ? 'backward' : 'forward';
  if (kind === 'stop_position') {
    tags.public_transport = 'stop_position';
    const way = selectedRoadWayId ? data.ways.get(selectedRoadWayId) : nodeWaysWithId(node.id)[0];
    if (way?.tags.railway === 'tram') tags.tram = 'yes';
    else if (way?.tags.railway) tags.train = 'yes';
    else tags.bus = 'yes';
  } else if (kind === 'crossing') {
    tags.highway = 'crossing';
    tags['crossing:signals'] = oldKind === 'crossing' ? oldSignals : 'no';
    tags['crossing:markings'] = oldKind === 'crossing' ? oldMarkings : 'yes';
    if (oldKind === 'crossing' && oldRaised) tags.traffic_calming = 'table';
  } else if (kind === 'give_way' || kind === 'stop') {
    tags.highway = kind;
    tags.direction = oldKind === 'give_way' || oldKind === 'stop' ? oldDirection : 'forward';
  } else if (kind === 'traffic_signals') {
    tags.highway = 'traffic_signals';
    tags.traffic_signals = 'signal';
    tags['traffic_signals:direction'] = oldTrafficDirection;
  } else if (kind === 'calming') {
    tags.traffic_calming = oldKind === 'calming' ? oldCalming : (oldRaised ? 'table' : 'bump');
  }
  commitRoadNodeTags('тип точки #' + node.id + ': ' + kind, tags);
}
function migrateLegacyCrossing(): void {
  if (selectedRoadNodeId === null) return;
  const node = data.nodes.get(selectedRoadNodeId);
  if (!node || !isLegacyCrossing(node.tags)) return;
  const oldCrossing = (node.tags.crossing ?? '').trim().toLowerCase();
  const options = crossingOptions(node.tags);
  const tags = { ...node.tags };
  // Старый тег crossing=* оставляем (для старой схемы рендеринга), новые теги добавляем.
  tags['crossing:signals'] = options.signals ? 'yes' : 'no';
  const zebraValues = ['zebra', 'zebra:double', 'zebra:bicolour', 'zebra:paired'];
  tags['crossing:markings'] = options.marked
    ? (zebraValues.includes(oldCrossing) ? oldCrossing : (tags['crossing:markings'] && tags['crossing:markings'] !== 'no' && tags['crossing:markings'] !== 'none' ? tags['crossing:markings'] : 'yes'))
    : 'no';
  commitRoadNodeTags('перевод перехода #' + node.id + ' на новую схему', tags);
}
function setRoadNodeOption(option: 'direction' | 'calming' | 'marked' | 'signals' | 'raised', value: string | boolean): void {
  if (selectedRoadNodeId === null) return;
  const node = data.nodes.get(selectedRoadNodeId);
  if (!node) return;
  const kind = roadNodeKind(node.tags);
  const tags = { ...node.tags };
  let label = '';
  if ((option === 'marked' || option === 'signals' || option === 'raised') && kind === 'crossing') {
    // Переводим значения в новую схему и убираем старый тег crossing=*.
    const current = crossingOptions(tags);
    // Старый crossing=* не удаляем — новые значения пишем в crossing:signals/crossing:markings.
    tags['crossing:signals'] = current.signals ? 'yes' : 'no';
    tags['crossing:markings'] = current.marked ? current.markings : 'no';
    if (option === 'marked') {
      const marked = !!value;
      tags['crossing:markings'] = marked ? (current.marked ? current.markings : 'yes') : 'no';
      label = 'разметка перехода';
    } else if (option === 'signals') {
      tags['crossing:signals'] = value ? 'yes' : 'no';
      label = 'светофор на переходе';
    } else {
      if (value) tags.traffic_calming = 'table';
      else if (tags.traffic_calming === 'table') delete tags.traffic_calming;
      label = 'приподнятый переход';
    }
  } else if (option === 'direction' && (kind === 'give_way' || kind === 'stop' || kind === 'traffic_signals')) {
    const dirValue = value === 'backward' ? 'backward' : 'forward';
    if (kind === 'traffic_signals') {
      tags['traffic_signals:direction'] = dirValue;
      delete tags.direction;
    } else {
      tags.direction = dirValue;
    }
    label = 'направление';
  } else if (option === 'calming' && kind === 'calming') {
    tags.traffic_calming = ['bump', 'hump', 'table'].includes(String(value)) ? String(value) : 'bump';
    label = 'вид полицейского';
  } else {
    return;
  }
  commitRoadNodeTags(label + ' #' + node.id, tags);
}

// Пиксельная иллюстрация для выбранного типа точки дороги
function drawRoadNodeArt(canvas: HTMLCanvasElement, tags: Record<string, string> | null): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, W, H);
  const px = (x: number, y: number, w: number, h: number, color: string): void => {
    ctx.fillStyle = color;
    ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
  };
  // фон: ночное небо и земля
  px(0, 0, W, H, '#0d1524');
  px(0, 0, W, 22, '#111d33');
  for (let i = 0; i < 14; i++) px((i * 37 + 11) % W, (i * 13 + 3) % 18, 1, 1, '#2a4269');
  // обочина и дорога (вид сверху)
  px(0, 20, W, 44, '#1d2a3d');
  px(0, 24, W, 36, '#343c4a');
  px(0, 24, W, 2, '#4a566a');
  px(0, 58, W, 2, '#232b38');
  // прерывистая осевая
  for (let x = 6; x < W; x += 20) px(x, 41, 9, 2, '#c8d2e2');

  const kind = tags ? roadNodeKind(tags) : 'normal';
  const raised = !!tags && tags.traffic_calming === 'table' && kind !== 'calming';

  // приподнятая площадка (стол) — рисуем до разметки/светофора
  if (kind === 'calming' || raised) {
    const calm = tags?.traffic_calming ?? (raised ? 'table' : 'bump');
    if (calm === 'bump' || calm === 'hump') {
      const w = calm === 'hump' ? 34 : 14;
      const x = 80 - w / 2;
      // тень/скосы
      px(x - 2, 25, w + 4, 34, '#1f2733');
      px(x, 24, w, 36, '#d9a92f');
      // чёрно-жёлтые полосы поперёк
      for (let y = 26; y < 59; y += 8) px(x + 1, y, w - 2, 4, '#1b1f27');
      px(x + 1, 24, w - 2, 2, '#ffe27a');
      px(x, 56, w, 4, '#8f6d1f');
    } else {
      // приподнятый стол / приподнятый переход
      px(46, 20, 68, 44, '#1a222f');
      px(49, 22, 62, 40, '#46536a');
      px(49, 22, 62, 2, '#8292ab');
      px(49, 60, 62, 2, '#222b39');
      // скосы по краям
      px(49, 24, 5, 36, '#39475b');
      px(106, 24, 5, 36, '#39475b');
      px(54, 24, 2, 36, '#d9a92f');
      px(104, 24, 2, 36, '#d9a92f');
      if (kind === 'calming') {
        px(78, 24, 4, 36, '#d9a92f');
        px(84, 24, 4, 36, '#1b1f27');
      }
    }
  }

  if (kind === 'crossing') {
    const marked = (tags?.['crossing:markings'] ?? 'yes') !== 'no';
    if (marked) {
      // зебра: белые полосы поперёк дороги
      for (let x = 58; x <= 100; x += 8) px(x, 26, 4, 32, '#f2f5fa');
      px(58, 26, 4, 32, '#ffffff');
    } else {
      // неразмеченный переход: пунктир по краям
      for (let x = 58; x <= 100; x += 8) px(x, 25, 4, 2, '#b8c3d6');
      for (let x = 58; x <= 100; x += 8) px(x, 57, 4, 2, '#b8c3d6');
    }
  }

  if (kind === 'stop_position') {
    // маленький автобус слева и знак остановки
    px(14, 34, 38, 16, '#d7dde8');
    px(14, 40, 38, 4, '#3a7bd5');
    px(18, 36, 10, 6, '#9fd3ff');
    px(31, 36, 10, 6, '#9fd3ff');
    px(48, 36, 6, 11, '#2570d8');
    px(17, 49, 7, 4, '#10151d');
    px(41, 49, 7, 4, '#10151d');
    px(13, 33, 40, 2, '#ffffff');
  }

  // указатель направления для «уступить»/STOP
  if (kind === 'give_way' || kind === 'stop' || kind === 'traffic_signals') {
    const backward = kind === 'traffic_signals'
      ? (tags?.['traffic_signals:direction'] ?? tags?.direction) === 'backward'
      : tags?.direction === 'backward';
    const ax = backward ? 56 : 12;
    const dir = backward ? -1 : 1;
    // стрелка
    px(ax, 12, 24, 4, '#8fe4ff');
    if (dir > 0) {
      px(ax + 20, 8, 4, 12, '#8fe4ff');
      px(ax + 24, 10, 3, 8, '#8fe4ff');
      px(ax + 27, 12, 3, 4, '#8fe4ff');
    } else {
      px(ax - 4, 8, 4, 12, '#8fe4ff');
      px(ax - 7, 10, 3, 8, '#8fe4ff');
      px(ax - 10, 12, 3, 4, '#8fe4ff');
    }
  }

  // знак справа
  const pole = (x: number, color = '#8b97a8'): void => {
    px(x, 18, 2, 42, color);
    px(x - 3, 58, 8, 2, '#3a4658');
  };
  if (kind === 'give_way') {
    pole(134);
    const cx = 135;
    for (let i = 0; i < 10; i++) {
      const w = 20 - i * 2;
      px(cx - w / 2, 10 + i * 2, w, 2, '#e33b3b');
      if (w > 4) px(cx - w / 2 + 2, 10 + i * 2, w - 4, 2, '#f8fafc');
    }
  } else if (kind === 'stop') {
    pole(134);
    // красный восьмиугольник
    px(126, 10, 18, 18, '#d92f2f');
    px(128, 8, 14, 22, '#d92f2f');
    px(125, 12, 20, 14, '#d92f2f');
    px(130, 15, 10, 8, '#ffffff');
    px(132, 17, 6, 4, '#d92f2f');
  } else if (kind === 'traffic_signals') {
    // Автомобильный светофор: стойка и три секции
    pole(138, '#6f7b8c');
    px(125, 7, 18, 36, '#0a0e14');
    px(127, 9, 14, 32, '#151b25');
    px(130, 11, 8, 7, '#ff5454');
    px(130, 20, 8, 7, '#b08a20');
    px(130, 29, 8, 7, '#1f5a38');
    px(132, 12, 3, 2, '#ffd1d1');
    px(132, 31, 3, 2, '#9af0b5');
  } else if (kind === 'crossing') {
    const signals = tags?.['crossing:signals'] === 'yes';
    pole(138, signals ? '#6f7b8c' : '#8b97a8');
    if (signals) {
      // светофор
      px(131, 8, 12, 24, '#0a0e14');
      px(132, 9, 10, 22, '#151b25');
      px(134, 11, 6, 5, '#ff5454');
      px(134, 18, 6, 5, '#5a4b1c');
      px(134, 25, 6, 5, '#1f3a2a');
      px(135, 12, 2, 2, '#ffd1d1');
    } else {
      // знак пешеходного перехода
      px(132, 14, 14, 14, '#2466c7');
      px(133, 15, 12, 12, '#2f7adf');
      px(138, 17, 2, 5, '#ffffff');
      px(137, 19, 4, 2, '#ffffff');
      px(136, 22, 5, 2, '#ffffff');
    }
  } else if (kind === 'stop_position') {
    pole(122, '#8b97a8');
    px(116, 14, 14, 12, '#2f7adf');
    px(118, 16, 10, 8, '#17345f');
    px(120, 20, 6, 2, '#ffd45c');
  }

  // жёлтая точка-вершина в обычном режиме
  if (!tags || kind === 'normal') {
    px(78, 35, 6, 6, '#0b0f16');
    px(79, 36, 4, 4, '#ffd45c');
    px(80, 36, 2, 2, '#fff6c2');
  }
  // рамка
  ctx.strokeStyle = '#2b3b55';
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, W - 1, H - 1);
}

function updateRoadNodeUi(): void {
  const section = document.getElementById('road-node-edit');
  if (!section) return;
  const active = proUi && uiMode === 'stops' && roadNodeEdit;
  // Старые переходы подсвечиваются оранжевым во всём режиме «Остановки» (Pro), не только при редактировании точек.
  signals3d.setCrossingHighlight(proUi && uiMode === 'stops');
  const toggle = document.getElementById('road-edit-toggle') as HTMLButtonElement | null;
  const insertBtn = document.getElementById('road-insert-toggle') as HTMLButtonElement | null;
  if (toggle) {
    toggle.classList.toggle('active', active);
    toggle.textContent = active ? 'Выйти из режима точек' : 'Редактировать точки';
  }
  if (insertBtn) {
    insertBtn.disabled = !active;
    insertBtn.classList.toggle('active', active && roadInsertMode);
    insertBtn.textContent = roadInsertMode ? 'Отменить вставку' : '+ Точка';
    insertBtn.title = active
      ? (roadInsertMode
        ? 'Отменить вставку точки (N или Esc)'
        : 'Вставить новую точку в way (N) · затем кликните по дороге')
      : 'Сначала включите «Редактировать точки»';
  }
  // маркер выбранной точки
  if (roadNodeMarker) {
    roadNodeMarker.remove();
    roadNodeMarker = null;
  }
  const node = active && selectedRoadNodeId !== null ? data.nodes.get(selectedRoadNodeId) : undefined;
  if (node) {
    const point = liveNodePoint(node.id) ?? [node.lon, node.lat];
    const el = document.createElement('div');
    el.className = 'road-node-marker';
    roadNodeMarker = createMapMarker({ element: el, anchor: 'center' }).setLngLat(point).addTo(map);
  }
  const panel = document.getElementById('road-node-panel');
  if (!panel) return;
  panel.classList.toggle('hidden', !active);
  const artCanvas = document.getElementById('road-node-art') as HTMLCanvasElement | null;
  if (!active) return;
  const nodeForArt = selectedRoadNodeId !== null ? data.nodes.get(selectedRoadNodeId) : undefined;
  if (artCanvas) drawRoadNodeArt(artCanvas, nodeForArt ? nodeForArt.tags : null);
  const title = document.getElementById('road-node-title');
  const meta = document.getElementById('road-node-meta');
  const moveBtn = document.getElementById('road-node-move') as HTMLButtonElement | null;
  const deleteBtn = document.getElementById('road-node-delete') as HTMLButtonElement | null;
  const status = document.getElementById('road-node-status');
  if (!node) {
    if (title) title.textContent = roadInsertMode ? 'Вставка точки' : 'Точка не выбрана';
    if (meta) meta.textContent = roadInsertMode
      ? 'Кликните по дороге — вставим новую вершину в way'
      : 'Кликните по жёлтой вершине дороги';
    if (moveBtn) {
      moveBtn.disabled = true;
      moveBtn.classList.remove('active');
      moveBtn.textContent = 'Переместить';
      moveBtn.title = 'Переместить точку (M) — сначала выберите точку';
    }
    if (deleteBtn) {
      deleteBtn.disabled = true;
      deleteBtn.title = 'Удалить точку (Delete) — сначала выберите точку';
    }
    if (status) {
      status.textContent = '';
      status.classList.remove('warn');
    }
    for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('#road-preset-table button'))) {
      btn.classList.remove('active');
    }
    clearRoadTagEditor();
    document.getElementById('road-legacy-hint')?.classList.add('hidden');
    return;
  }
  const isNew = createdRoadNodes.includes(node);
  if (title) title.textContent = 'Точка #' + node.id + (isNew ? ' · новая' : '');
  const way = selectedRoadWayId ? data.ways.get(selectedRoadWayId) : nodeWaysWithId(node.id)[0];
  const tagPairs = Object.entries(node.tags).filter(([k]) => k !== 'type');
  const deleteBlock = roadNodeDeleteBlockReason(node.id);
  const nodeTagCount = roadNodeTagEntries(node.id).length;
  if (meta) {
    meta.textContent = (way ? 'way #' + way.id + (way.tags.name ? ' «' + way.tags.name + '»' : '') : 'вне way')
      + (tagPairs.length ? ' · ' + tagPairs.map(([k, v]) => k + '=' + v).join(' ') : ' · без тегов')
      + (deleteBlock
        ? ' · удаление запрещено: ' + deleteBlock
        : nodeTagCount > 0
          ? ' · есть теги: Delete сначала снесёт все теги'
          : '');
  }
  if (moveBtn) {
    const moving = moveTargetRoadNode === node.id;
    moveBtn.disabled = false;
    moveBtn.classList.toggle('active', moving);
    moveBtn.textContent = moving ? 'Кликните по карте…' : 'Переместить';
    moveBtn.title = moving
      ? 'Отменить перемещение (M или Esc)'
      : 'Переместить точку (M) · затем кликните новое место на карте; отмена — M или Esc';
  }
  if (deleteBtn) {
    deleteBtn.disabled = !!deleteBlock;
    deleteBtn.classList.remove('active');
    deleteBtn.title = deleteBlock
      ? 'Удалить нельзя: ' + deleteBlock
      : nodeTagCount > 0
        ? 'Удалить точку (Delete): сначала предложит удалить все теги (' + nodeTagCount + ')'
        : 'Удалить точку (Delete) — пустая точка удаляется без подтверждения';
  }
  const kind = roadNodeKind(node.tags);
  const setRow = (rowKey: string, visible: boolean): void => {
    const row = document.querySelector<HTMLElement>('#road-preset-table tr[data-road-row="' + rowKey + '"]');
    if (row) row.classList.toggle('hidden', !visible);
  };
  setRow('crossing', kind === 'crossing');
  setRow('direction', kind === 'give_way' || kind === 'stop' || kind === 'traffic_signals');
  setRow('calming', kind === 'calming');
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-road-group="kind"] button'))) {
    btn.classList.toggle('active', btn.dataset.roadKind === kind);
  }
  const activeDirection = (node.tags['traffic_signals:direction'] ?? node.tags.direction ?? '').trim().toLowerCase() === 'backward' ? 'backward' : 'forward';
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-road-group="direction"] button'))) {
    btn.classList.toggle('active', btn.dataset.roadDir === activeDirection);
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-road-group="calming"] button'))) {
    btn.classList.toggle('active', btn.dataset.roadCalming === (node.tags.traffic_calming || 'bump'));
  }
  const legacyHint = document.getElementById('road-legacy-hint');
  if (legacyHint) legacyHint.classList.toggle('hidden', !isLegacyCrossing(node.tags));
  const markedBox = document.getElementById('road-crossing-marked') as HTMLInputElement | null;
  const signalsBox = document.getElementById('road-crossing-signals') as HTMLInputElement | null;
  const raisedBox = document.getElementById('road-crossing-raised') as HTMLInputElement | null;
  const crossingNow = crossingOptions(node.tags);
  if (markedBox) markedBox.checked = crossingNow.marked;
  if (signalsBox) signalsBox.checked = crossingNow.signals;
  if (raisedBox) raisedBox.checked = node.tags.traffic_calming === 'table';
  if (roadTagsTargetId !== node.id) initRoadTagEditor(node);
  if (status) {
    status.textContent = moveTargetRoadNode === node.id
      ? 'Кликните по карте — точка переедет'
      : deleteBlock
        ? 'Удаление запрещено: ' + deleteBlock
        : nodeTagCount > 0
          ? 'Есть теги (' + nodeTagCount + '): Delete сначала предложит удалить их все, затем точку можно удалить'
          : '';
    status.classList.toggle('warn', moveTargetRoadNode !== node.id && (!!deleteBlock || nodeTagCount > 0));
  }
}
function resetRoadNodeEditor(): void {
  roadNodeEdit = false;
  roadInsertMode = false;
  moveTargetRoadNode = null;
  selectedRoadNodeId = null;
  selectedRoadWayId = null;
  map.getCanvas().style.cursor = '';
}
function selectRoadNode(id: number, wayId?: number | null, clickPoint?: LonLat): void {
  selectedRoadNodeId = id;
  const ways = nodeWaysWithId(id);
  if (ways.length === 1) selectedRoadWayId = ways[0].id;
  else if (wayId && ways.some((w) => w.id === wayId)) selectedRoadWayId = wayId;
  else if (ways.length > 0) {
    let best = ways[0];
    let bestD = Infinity;
    if (clickPoint) {
      for (const way of ways) {
        const coords = way.nodes.map((n) => roadWayPoint(way, n)).filter((p): p is LonLat => !!p);
        if (coords.length < 2) continue;
        // расстояние до ломаной way
        let d = Infinity;
        for (let i = 1; i < coords.length; i++) {
          const p = projectOnSegmentLonLat(clickPoint[0], clickPoint[1], coords[i - 1], coords[i]);
          d = Math.min(d, distanceMeters(clickPoint, p));
        }
        if (d < bestD) { bestD = d; best = way; }
      }
    }
    selectedRoadWayId = best.id;
  } else selectedRoadWayId = null;
  selectedStop = null;
  selectedArea = null;
  selectedCreated = null;
  selectedNewPlatform = null;
  selectedExistingPlatform = null;
  selectedDraftPlatform = null;
  moveTarget = null;
  render();
  renderStopEdit();
  updateRoadNodeUi();
}
function insertRoadNodeAt(hit: RoadSegmentHit): void {
  const way = data.ways.get(hit.wayId);
  if (!way) return;
  const oldNodes = way.nodes.slice();
  const id = nextRoadNodeId--;
  const node: OsmNode = { type: 'node', id, version: 0, lat: hit.lat, lon: hit.lon, tags: {} };
  const nextNodes = oldNodes.slice();
  nextNodes.splice(hit.index + 1, 0, id);
  const apply: () => void = () => {
    data.nodes.set(id, node);
    if (!createdRoadNodes.includes(node)) createdRoadNodes.push(node);
    setWayNodesEdited(hit.wayId, nextNodes);
  };
  const revert: () => void = () => {
    setWayNodesEdited(hit.wayId, oldNodes);
    const idx = createdRoadNodes.indexOf(node);
    if (idx >= 0) createdRoadNodes.splice(idx, 1);
    data.nodes.delete(id);
  };
  apply();
  pushHistory('новая точка на way #' + hit.wayId, () => {
    revert();
    if (selectedRoadNodeId === id) { selectedRoadNodeId = null; selectedRoadWayId = null; }
    refreshGraph(true);
  }, () => {
    apply();
    refreshGraph(true);
  });
  roadInsertMode = false;
  moveTargetRoadNode = null;
  selectedRoadNodeId = id;
  selectedRoadWayId = hit.wayId;
  refreshGraph(true);
  render();
  updateRoadNodeUi();
  setDriveStatus('Точка #' + id + ' вставлена в way #' + hit.wayId);
}
function moveRoadNodeTo(id: number, lon: number, lat: number): void {
  const node = data.nodes.get(id);
  if (!node) return;
  const isNew = createdRoadNodes.includes(node);
  const prevPoint = { lon: node.lon, lat: node.lat };
  const prevMoved = movedStops.get(id);
  const point = { lon, lat };
  const apply = (): void => {
    if (isNew) { node.lon = point.lon; node.lat = point.lat; }
    else setNodeMovedPoint(id, point);
  };
  const revert = (): void => {
    if (isNew) { node.lon = prevPoint.lon; node.lat = prevPoint.lat; }
    else setNodeMovedPoint(id, prevMoved ?? null);
  };
  apply();
  pushHistory('перенос точки #' + id, () => {
    revert();
    refreshGraph(true);
  }, () => {
    apply();
    refreshGraph(true);
  });
  // Режим перемещения остаётся включённым: можно кликать по карте и ставить точку дальше.
  moveTargetRoadNode = id;
  refreshGraph(true);
  render();
  updateRoadNodeUi();
  setDriveStatus('Точка #' + id + ' на новом месте · кликайте дальше · M или Esc — выключить');
}
function toggleRoadNodeMoveMode(): void {
  if (!roadNodeEdit || selectedRoadNodeId === null) return;
  moveTargetRoadNode = moveTargetRoadNode === selectedRoadNodeId ? null : selectedRoadNodeId;
  roadInsertMode = false;
  map.getCanvas().style.cursor = moveTargetRoadNode !== null ? 'crosshair' : '';
  updateRoadNodeUi();
}
/** N / Insert в режиме точек: включить/сбросить вставку новой точки (сама точка ставится кликом). */
function toggleRoadInsertMode(): void {
  if (!roadNodeEdit || !proUi || uiMode !== 'stops') return;
  roadInsertMode = !roadInsertMode;
  moveTargetRoadNode = null;
  map.getCanvas().style.cursor = roadNodeEdit ? 'crosshair' : '';
  updateRoadNodeUi();
  setDriveStatus(roadInsertMode
    ? 'Кликните по дороге — вставим новую вершину · N или Esc — отмена'
    : 'Вставка точки отменена');
}
function deleteRoadNode(id: number): void {
  if (roadNodeDeleteBlockReason(id)) return;
  const node = data.nodes.get(id);
  if (!node) return;
  // Теги должны быть снесены заранее (через окно подтверждения), пустая точка удаляется сразу.
  if (roadNodeTagEntries(id).length > 0) return;
  const ways = nodeWaysWithId(id);
  const way = ways[0];
  if (!way) return;
  const oldNodes = way.nodes.slice();
  const nextNodes = oldNodes.filter((n) => n !== id);
  const isNew = createdRoadNodes.includes(node);
  const prevMoved = movedStops.get(id);
  const prevDeletedRoad = deletedRoadNodes.has(id);
  const apply = (): void => {
    setWayNodesEdited(way.id, nextNodes);
    if (isNew) {
      const idx = createdRoadNodes.indexOf(node);
      if (idx >= 0) createdRoadNodes.splice(idx, 1);
      data.nodes.delete(id);
    } else {
      deletedRoadNodes.add(id);
      setNodeMovedPoint(id, null);
    }
  };
  const revert = (): void => {
    setWayNodesEdited(way.id, oldNodes);
    if (isNew) {
      data.nodes.set(id, node);
      if (!createdRoadNodes.includes(node)) createdRoadNodes.push(node);
    } else {
      if (!prevDeletedRoad) deletedRoadNodes.delete(id);
      if (prevMoved) setNodeMovedPoint(id, prevMoved);
    }
  };
  apply();
  pushHistory('удаление точки #' + id, () => {
    revert();
    refreshGraph(true);
  }, () => {
    apply();
    refreshGraph(true);
  });
  if (selectedRoadNodeId === id) selectedRoadNodeId = null;
  selectedRoadWayId = null;
  moveTargetRoadNode = null;
  refreshGraph(true);
  render();
  updateRoadNodeUi();
  setDriveStatus('Точка #' + id + ' удалена');
}
function handleRoadNodeMapClick(event: any): boolean {
  if (!(proUi && uiMode === 'stops' && roadNodeEdit)) return false;
  if (moveTargetRoadNode !== null) {
    moveRoadNodeTo(moveTargetRoadNode, event.lngLat.lng, event.lngLat.lat);
    return true;
  }
  if (roadInsertMode) {
    const hit = nearestRoadSegment(event.lngLat.lng, event.lngLat.lat, 30);
    if (hit) insertRoadNodeAt(hit);
    return true;
  }
  const R = 12;
  const box: [[number, number], [number, number]] = [
    [event.point.x - R, event.point.y - R],
    [event.point.x + R, event.point.y + R],
  ];
  let bestId: number | null = null;
  let bestD = R;
  for (const feature of map.queryRenderedFeatures(box, { layers: ['road-vertices'] })) {
    const geom = feature.geometry;
    if (!geom || geom.type !== 'Point') continue;
    const pt = map.project(geom.coordinates as [number, number]);
    const d = Math.hypot(pt.x - event.point.x, pt.y - event.point.y);
    if (d < bestD) {
      bestD = d;
      bestId = Number(feature.properties?.id);
    }
  }
  if (bestId !== null && Number.isFinite(bestId)) {
    selectRoadNode(bestId, null, [event.lngLat.lng, event.lngLat.lat]);
    return true;
  }
  // Клик в стороне (не в режиме перемещения/вставки) сбрасывает выделение точки.
  if (selectedRoadNodeId !== null) {
    selectedRoadNodeId = null;
    selectedRoadWayId = null;
    moveTargetRoadNode = null;
    updateRoadNodeUi();
  }
  return false;
}



// ── Авторизация OpenStreetMap (OAuth 2.0 + PKCE) ───────────────────────────
let osmUser: OsmUser | null = getStoredOsmUser();
function refreshOsmAuthUi(): void {
  const button = document.getElementById('osm-auth-btn');
  const text = document.getElementById('osm-auth-text');
  if (!button || !text) return;
  const loggedIn = !!osmUser && !!getOsmToken();
  button.classList.toggle('logged-in', loggedIn);
  text.textContent = loggedIn ? osmUser!.displayName : 'OSM';
  button.title = loggedIn
    ? 'Вы вошли в OpenStreetMap как ' + osmUser!.displayName + ' · нажмите, чтобы выйти'
    : (osmClientId() ? 'Войти через OpenStreetMap' : 'Вход через OSM не настроен: укажите OSM_CLIENT_ID');
}
async function initOsmAuth(): Promise<void> {
  try {
    const user = await completeOsmLogin();
    if (user) {
      osmUser = user;
      setStatus('OpenStreetMap: выполнен вход как ' + user.displayName);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus('Ошибка входа OSM: ' + message, 'error');
  }
  refreshOsmAuthUi();
}

// ── Обратная связь ─────────────────────────────────────────────────────────
const FEEDBACK_FILE_LIMIT = 2 * 1024 * 1024;
function setFeedbackStatus(text: string, kind: 'info' | 'error' | 'ok' = 'info'): void {
  const el = document.getElementById('feedback-status');
  if (!el) return;
  el.textContent = text;
  el.className = 'feedback-status' + (kind === 'error' ? ' error' : kind === 'ok' ? ' ok' : '');
}
function openFeedbackModal(): void {
  document.getElementById('feedback-modal')?.classList.remove('hidden');
  setFeedbackStatus('');
  (document.getElementById('feedback-happened') as HTMLTextAreaElement | null)?.focus();
}
function closeFeedbackModal(): void {
  document.getElementById('feedback-modal')?.classList.add('hidden');
}
async function readFeedbackFile(file: File): Promise<FeedbackFilePayload> {
  const dataBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      resolve(result.includes(',') ? result.slice(result.indexOf(',') + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Не удалось прочитать файл'));
    reader.readAsDataURL(file);
  });
  return { name: file.name, type: file.type || 'application/octet-stream', size: file.size, dataBase64 };
}
async function buildFeedbackPayload(): Promise<FeedbackPayload> {
  const topic = (document.getElementById('feedback-topic') as HTMLSelectElement | null)?.value ?? 'other';
  const what = (document.getElementById('feedback-what') as HTMLTextAreaElement | null)?.value.trim() ?? '';
  const happened = (document.getElementById('feedback-happened') as HTMLTextAreaElement | null)?.value.trim() ?? '';
  const contact = (document.getElementById('feedback-contact') as HTMLInputElement | null)?.value.trim() ?? '';
  const website = (document.getElementById('feedback-website') as HTMLInputElement | null)?.value.trim() ?? '';
  const fileInput = document.getElementById('feedback-file') as HTMLInputElement | null;
  const file = fileInput?.files?.[0] ?? null;
  if (file && file.size > FEEDBACK_FILE_LIMIT) {
    throw new Error('Файл больше 2 МБ — прикрепите файл поменьше');
  }
  if (file && fileInput) {
    const fileError = validateFeedbackFile(file);
    if (fileError) throw new Error(fileError);
  }
  const payload: FeedbackPayload = {
    topic,
    what,
    happened,
    contact,
    website,
    context: {
      url: window.location.href,
      time: new Date().toISOString(),
      mode: uiMode,
      proUi,
      viewport: window.innerWidth + 'x' + window.innerHeight,
      userAgent: navigator.userAgent,
      basemap: basemapEffective,
      selectedRoute: selectedGroup()?.relation.id ?? null,
      selectedStop: selectedStop?.node.id ?? null,
      draft: draft ? { ways: draft.ways.length, stops: draft.stops.length } : null,
      roadNodeEdit,
    },
    file: file ? await readFeedbackFile(file) : null,
  };
  return payload;
}
function validateFeedbackFile(file: File): string | null {
  if (file.size > FEEDBACK_FILE_LIMIT) return 'Файл больше 2 МБ — прикрепите файл поменьше';
  const name = file.name.toLowerCase();
  const allowed = ['.osm', '.xml', '.txt', '.png', '.jpg', '.jpeg', '.zip'];
  if (!allowed.some((ext) => name.endsWith(ext))) return 'Можно прикрепить .osm, .xml, .txt, .png, .jpg или .zip';
  return null;
}
async function sendFeedback(): Promise<void> {
  const sendBtn = document.getElementById('feedback-send') as HTMLButtonElement | null;
  const happened = (document.getElementById('feedback-happened') as HTMLTextAreaElement | null)?.value.trim() ?? '';
  const what = (document.getElementById('feedback-what') as HTMLTextAreaElement | null)?.value.trim() ?? '';
  if (!happened && !what) {
    setFeedbackStatus('Опишите, что произошло', 'error');
    return;
  }
  const honeypot = (document.getElementById('feedback-website') as HTMLInputElement | null)?.value.trim() ?? '';
  if (honeypot) return;
  if (!FEEDBACK_ENDPOINT) {
    setFeedbackStatus('Сервер обратной связи пока не подключён — нажмите «Скачать отчёт», чтобы сохранить его.', 'error');
    return;
  }
  let payload: FeedbackPayload;
  try {
    payload = await buildFeedbackPayload();
  } catch (error) {
    setFeedbackStatus(error instanceof Error ? error.message : String(error), 'error');
    return;
  }
  if (sendBtn) sendBtn.disabled = true;
  setFeedbackStatus('Отправляем…');
  try {
    await submitFeedback(FEEDBACK_ENDPOINT, payload);
    setFeedbackStatus('Спасибо! Отзыв отправлен.', 'ok');
    const happenedEl = document.getElementById('feedback-happened') as HTMLTextAreaElement | null;
    const whatEl = document.getElementById('feedback-what') as HTMLTextAreaElement | null;
    if (happenedEl) happenedEl.value = '';
    if (whatEl) whatEl.value = '';
    const fileInput = document.getElementById('feedback-file') as HTMLInputElement | null;
    if (fileInput) fileInput.value = '';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setFeedbackStatus(message === 'ENDPOINT_NOT_CONFIGURED'
      ? 'Сервер обратной связи пока не подключён — скачайте отчёт.'
      : 'Не удалось отправить: ' + message + ' · можно скачать отчёт', 'error');
  } finally {
    if (sendBtn) sendBtn.disabled = false;
  }
}
async function downloadFeedbackReportClick(): Promise<void> {
  try {
    const payload = await buildFeedbackPayload();
    downloadFeedbackReport(payload);
    setFeedbackStatus('Отчёт сохранён в файл.', 'ok');
  } catch (error) {
    setFeedbackStatus(error instanceof Error ? error.message : String(error), 'error');
  }
}


// ── Изменение существующего маршрута ──────────────────────────────────────
interface RouteModificationState {
  group: RouteGroup;
  relationId: number;
  startStopIndex: number;
  startNodeId: number;
  startPoint: LonLat;
  startLabel: string;
  /** Изменённые свойства маршрута из окна «Изменение маршрута». */
  props?: RoutePropEdits;
  /** Продление маршрута: start — новый участок до первой остановки, end — после последней. */
  extension?: 'start' | 'end';
  /** true — результат сохраняется как новый маршрут-копия, исходное отношение не заменяется. */
  copy?: boolean;
  /** Тип электробуса из мастера нового маршрута для копии. */
  copyEbusType?: string;
}
/** Выбранная копия маршрута: открыто окно настроек/редактирования, но изменение ещё не начато. */
interface RouteCopyContext {
  group: RouteGroup;
  relationId: number;
  props: RoutePropEdits;
  ebusType?: string;
}
let routeModification: RouteModificationState | null = null;
let routeCopy: RouteCopyContext | null = null;
/** Полная перерисовка существующего маршрута: запись с нуля, замена всех членов отношения. */
interface RouteRedrawState {
  group: RouteGroup;
  relationId: number;
  props?: RoutePropEdits;
  copy?: boolean;
  copyEbusType?: string;
}
let routeRedraw: RouteRedrawState | null = null;
/** Визуальный режим остановок: только добавление/удаление остановок у линии, без изменения геометрии. */
interface RouteStopsEditState {
  groupKey: string;
  relationId: number;
}
let routeStopsEdit: RouteStopsEditState | null = null;
/** В визуальном режиме ожидаем клик по карте для создания новой остановки. */
let routeStopsEditAddPending = false;
/** Название, введённое для новой остановки в визуальном режиме. */
let routeStopsNewStopName = '';
/** id отношения, для которого сейчас догружаются названия остановок/платформ. */
let routeStopsNamesLoading: number | null = null;
interface RouteNewStopDraft {
  relationId: number;
  click: LonLat;
  stopPoint: LonLat;
  attachWay?: CreatedStop['attachWay'];
  /** Окно открыто для создания платформы к сиротливому stop_position. */
  forStopId?: number;
  forStopLabel?: string;
}
let routeNewStopDraft: RouteNewStopDraft | null = null;
let routeNewStopBoard = '';
/** Допустимое расстояние от добавляемой остановки до линии маршрута, м. */
const ROUTE_STOPS_EDIT_CORRIDOR_M = 50;
const pendingModifiedRouteXmlParts: string[] = [];
/** Внешние .osm/.osmChange файлы, импортированные в редактор (готовая очередь правок). */
const importedOsmParts: string[] = [];
/** Изменённые в этом сеансе отношения/узлы/way: поздние догрузки из OSM не должны их затирать. */
const locallyModifiedRelations = new Map<number, OsmRelation>();
const locallyModifiedNodes = new Map<number, OsmNode>();
const locallyModifiedWays = new Map<number, OsmWay>();

function rememberLocalDataChanges(before: OsmData, after: OsmData): void {
  for (const [id, node] of after.nodes) {
    if (before.nodes.get(id) !== node) locallyModifiedNodes.set(id, node);
  }
  for (const [id, way] of after.ways) {
    if (before.ways.get(id) !== way) locallyModifiedWays.set(id, way);
  }
}

/** Догруженные теги остановок/платформ маршрута: не терять при перезагрузке области (data = loaded). */
const routeMemberCacheNodes = new Map<number, OsmNode>();
const routeMemberCacheWays = new Map<number, OsmWay>();
function applyLocalDataModifications(target: OsmData): void {
  for (const [id, node] of locallyModifiedNodes) target.nodes.set(id, node);
  for (const [id, way] of locallyModifiedWays) target.ways.set(id, way);
  for (const [id, relation] of locallyModifiedRelations) target.relations.set(id, relation);
  // Восстанавливаем только отсутствующие/пустые узлы и way, не затирая свежие данные области.
  for (const [id, node] of routeMemberCacheNodes) {
    const existing = target.nodes.get(id);
    if (!existing || Object.keys(existing.tags ?? {}).length === 0) target.nodes.set(id, node);
  }
  for (const [id, way] of routeMemberCacheWays) {
    if (!target.ways.has(id)) target.ways.set(id, way);
  }
}

function routeStopEntries(relation: OsmRelation): Array<{ groupIndex: number; nodeId: number; label: string; point: LonLat | null }> {
  const out: Array<{ groupIndex: number; nodeId: number; label: string; point: LonLat | null }> = [];
  const groups = extractStopGroupsForModify(relation);
  groups.forEach((item, groupIndex) => {
    if (item.stopId === null) return;
    const stopId = item.stopId;
    out.push({
      groupIndex,
      nodeId: stopId,
      label: stopLabelForModify(stopId),
      point: liveNodePoint(stopId),
    });
  });
  return out;
}
let stopsCheckResolve: ((ok: boolean) => void) | null = null;
/** Настойчивая рекомендация проверить остановки перед рисованием/изменением маршрута. */
function askStopsChecklist(): Promise<boolean> {
  const modal = document.getElementById('stops-check-modal');
  if (!modal) return Promise.resolve(true);
  modal.classList.remove('hidden');
  (document.getElementById('stops-check-ok') as HTMLButtonElement | null)?.focus();
  return new Promise((resolve) => { stopsCheckResolve = resolve; });
}
function closeStopsChecklist(ok: boolean): void {
  document.getElementById('stops-check-modal')?.classList.add('hidden');
  const resolve = stopsCheckResolve;
  stopsCheckResolve = null;
  resolve?.(ok);
}
async function beginNewRouteWithCheck(): Promise<void> {
  if (!(await askStopsChecklist())) return;
  hideWelcome();
  setMode('route');
  selectRoute(null);
  setStart(null);
  newRouteKind = null;
  openRouteWizard(() => openStartChoice(true));
}
async function openModifyModalChecked(): Promise<void> {
  if (!(await askStopsChecklist())) return;
  await openModifyModal();
}

function hideEditChoiceModal(): void {
  document.getElementById('edit-choice-modal')?.classList.add('hidden');
}
function openEditRouteChoice(): void {
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  const reason = modificationBlockReason(group);
  if (reason) {
    updateRouteEditHint(reason);
    setStatus(reason, 'error');
    setDriveStatus(reason);
    return;
  }
  // Новый несохранённый маршрут/копия (relation < 0): это тот же самый маршрут, который
  // ещё не в OSM — копировать его нельзя, кнопки копии нет, сразу редактируем его.
  if (group.relation.id < 0) {
    void openModifyModalChecked();
    return;
  }
  const copyLocked = routeIsPendingNewOrModified(group.relation.id);
  const copyBlockReason = 'Сначала сохраните изменения этого маршрута (Экспорт .osm или ⬆ В OSM) — после этого можно создать копию';
  const routeEl = document.getElementById('edit-choice-route');
  if (routeEl) {
    routeEl.textContent = group.label + ' · ' + group.name
      + (copyLocked
        ? ' — маршрут уже изменён и не сохранён в OSM: можно изменить его дальше'
        : ' — изменить этот маршрут или создать на его основе новый?');
  }
  const copyBtn = document.getElementById('edit-choice-copy') as HTMLButtonElement | null;
  if (copyBtn) {
    copyBtn.disabled = copyLocked;
    copyBtn.classList.toggle('blocked', copyLocked);
    copyBtn.title = copyLocked ? copyBlockReason : '';
  }
  const copySub = document.getElementById('edit-choice-copy-sub');
  if (copySub) {
    copySub.textContent = copyLocked
      ? 'Недоступно: маршрут уже изменён и не сохранён в OSM — сначала сохраните изменения'
      : 'новый маршрут с теми же линиями и остановками: задать тип, номер, софиты, затем при желании поправить';
  }
  const copyNote = document.getElementById('edit-choice-copy-note');
  if (copyNote) {
    copyNote.textContent = copyLocked ? '⚠ ' + copyBlockReason : '';
    copyNote.classList.toggle('hidden', !copyLocked);
  }
  document.getElementById('edit-choice-modal')?.classList.remove('hidden');
  (document.getElementById('edit-choice-modify') as HTMLButtonElement | null)?.focus();
}
async function chooseModifyExisting(): Promise<void> {
  hideEditChoiceModal();
  await openModifyModalChecked();
}
async function chooseCopyRoute(): Promise<void> {
  hideEditChoiceModal();
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  if (group.relation.id < 0) {
    await openModifyModalChecked();
    return;
  }
  if (group.relation.id > 0 && routeIsPendingNewOrModified(group.relation.id)) {
    const msg = 'Сначала сохраните изменения этого маршрута (Экспорт .osm или ⬆ В OSM) — после этого можно создать копию';
    setStatus(msg, 'error');
    setDriveStatus(msg);
    return;
  }
  const reason = modificationBlockReason(group);
  if (reason) {
    updateRouteEditHint(reason);
    setStatus(reason, 'error');
    setDriveStatus(reason);
    return;
  }
  if (!(await askStopsChecklist())) return;
  const needsFullLoad = group.relation.id > 0 && !fullRelations.has(group.relation.id);
  if (needsFullLoad) {
    setStatus('Загружаем полный маршрут…');
    await ensureFullRelation(group.key);
  }
  const freshGroup = visibleGroups().find((entry) => entry.relation.id === group.relation.id) ?? null;
  if (!freshGroup || (needsFullLoad && !fullRelations.has(freshGroup.relation.id))) {
    setStatus('Не удалось загрузить полный маршрут', 'error');
    return;
  }
  const relation = freshGroup.relation;
  const tokens = bulbTokensFromTags(relation.tags);
  const ref = (relation.tags.ref ?? freshGroup.ref ?? '').trim();
  const kind = routeKindFromTags(relation.tags);
  if (kind === 'rail') {
    const props: RoutePropEdits = {
      kind,
      ref,
      bulbs: tokens.slice(0, 2),
      roundtrip: isRoundtripTags(relation.tags),
    };
    await openModifyModal({ copyProps: props });
    return;
  }
  const wizardKindValue = kind as NewRouteKind;
  const prefill: RouteWizardPrefill = {
    kind: wizardKindValue,
    ref,
    bulbs: tokens.slice(0, 2),
    ebusType: (relation.tags['electric_bus:type'] ?? '').trim() || 'OC',
    roundtrip: isRoundtripTags(relation.tags),
  };
  openRouteWizard(() => {
    const chosenKind = wizardKind as RoutePropKind;
    const props: RoutePropEdits = {
      kind: chosenKind,
      ref: wizardRef.trim(),
      bulbs: wizardBulbCount > 0 ? wizardBulbs.slice(0, wizardBulbCount) : [],
      roundtrip: wizardRoundtrip,
      ...(chosenKind === 'ebus' ? { ebusType: wizardEbusType } : {}),
    };
    void openModifyModal({
      copyProps: props,
      copyEbusType: chosenKind === 'ebus' ? wizardEbusType : undefined,
    });
  }, prefill, false);
}

let controlsTutorialResolve: (() => void) | null = null;
let controlsTutorialSeen = false;
try { controlsTutorialSeen = localStorage.getItem('otc.controlsTutorialSeen') === '1'; } catch { /* приватный режим */ }
function showControlsTutorial(): Promise<void> {
  const modal = document.getElementById('controls-modal');
  if (!modal) return Promise.resolve();
  modal.classList.remove('hidden');
  (document.getElementById('controls-ok') as HTMLButtonElement | null)?.focus();
  return new Promise((resolve) => { controlsTutorialResolve = resolve; });
}
function closeControlsTutorial(): void {
  document.getElementById('controls-modal')?.classList.add('hidden');
  controlsTutorialSeen = true;
  try { localStorage.setItem('otc.controlsTutorialSeen', '1'); } catch { /* не критично */ }
  const resolve = controlsTutorialResolve;
  controlsTutorialResolve = null;
  resolve?.();
}

async function openModifyModal(options?: { copyProps?: RoutePropEdits; copyEbusType?: string }): Promise<void> {
  const copyProps = options?.copyProps ?? null;
  if (!copyProps) routeCopy = null;
  const initialGroup = selectedGroup();
  if (!initialGroup || !isTransitGroup(initialGroup)) return;
  const initialReason = modificationBlockReason(initialGroup);
  if (initialReason) {
    updateRouteEditHint(initialReason);
    setStatus(initialReason, 'error');
    setDriveStatus(initialReason);
    return;
  }
  if (initialGroup.relation.id > 0 && !fullRelations.has(initialGroup.relation.id) && !partialLoadingActive()) {
    setStatus('Загружаем полный маршрут…');
    await ensureFullRelation(initialGroup.key);
    if (!fullRelations.has(initialGroup.relation.id)) {
      setStatus('Не удалось загрузить полный маршрут', 'error');
      return;
    }
  }
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  const reasonAfterLoad = modificationBlockReason(group);
  if (reasonAfterLoad) {
    updateRouteEditHint(reasonAfterLoad);
    setStatus(reasonAfterLoad, 'error');
    setDriveStatus(reasonAfterLoad);
    return;
  }
  const relation = group.relation;
  const entries = routeStopEntries(relation);
  if (entries.length < 2) {
    setStatus('В маршруте меньше двух остановок — менять нечего', 'error');
    return;
  }
  const modal = document.getElementById('modify-modal');
  if (!modal) return;
  if (routeStopsEdit) stopRouteStopsEdit(true);
  const copyMode = !!copyProps;
  if (copyMode) {
    routeCopy = {
      group,
      relationId: relation.id,
      props: { ...copyProps! },
      ebusType: options?.copyEbusType ?? copyProps!.ebusType,
    };
  } else {
    routeCopy = null;
  }
  const title = document.getElementById('modify-title');
  if (title) title.textContent = copyMode ? 'Копия маршрута на базе существующего' : 'Изменение маршрута';
  const kind = kindForGroupLike(group);
  const from = relation.tags.from ?? '';
  const to = relation.tags.to ?? '';
  drawRouteFace(document.getElementById('modify-face') as HTMLCanvasElement | null, {
    kind,
    ref: group.ref,
    showTitle: true,
    from,
    to,
    name: relation.tags.name ?? group.name,
    bulbCount: Math.min(2, (group.bulbColors ?? []).length),
    bulbs: (group.bulbColors ?? []).slice(0, 2),
  });
  const info = document.getElementById('modify-route-info');
  if (info) {
    info.textContent = copyMode
      ? 'Копия: ' + group.label + ' · ' + group.name + (from || to ? ' · ' + from + ' → ' + to : '')
        + ' → новый маршрут (исходный не изменится) · остановок: ' + entries.length
      : group.label + ' · ' + group.name + (from || to ? ' · ' + from + ' → ' + to : '')
        + ' · остановок: ' + entries.length;
  }
  setupModifyProps(relation, copyMode ? {
    kind: copyProps!.kind,
    ref: copyProps!.ref,
    bulbs: copyProps!.bulbs,
    roundtrip: copyProps!.roundtrip,
  } : undefined);
  const copySave = document.getElementById('modify-copy-save') as HTMLButtonElement | null;
  if (copySave) copySave.classList.toggle('hidden', !copyMode);
  const startBtn = document.getElementById('modify-start') as HTMLButtonElement | null;
  if (startBtn) startBtn.textContent = copyMode ? 'Изменить участок копии' : 'Начать изменение';
  const select = document.getElementById('modify-start-stop') as HTMLSelectElement | null;
  if (select) {
    select.textContent = '';
    entries.forEach((entry, idx) => {
      const option = document.createElement('option');
      option.value = String(entry.groupIndex);
      option.textContent = (idx + 1) + '. ' + entry.label;
      select.appendChild(option);
    });
  }
  const trimSelect = document.getElementById('modify-trim-stop') as HTMLSelectElement | null;
  if (trimSelect) {
    trimSelect.textContent = '';
    entries.forEach((entry, idx) => {
      const option = document.createElement('option');
      option.value = String(entry.groupIndex);
      option.textContent = (idx + 1) + '. ' + entry.label;
      trimSelect.appendChild(option);
    });
    trimSelect.selectedIndex = Math.min(entries.length - 1, Math.max(0, entries.length - 2));
  }
  const error = document.getElementById('modify-error');
  if (error) error.textContent = '';
  modal.classList.remove('hidden');
}
function closeModifyModal(): void {
  document.getElementById('modify-modal')?.classList.add('hidden');
  modifyPropsRelation = null;
}
function cancelModifyModal(): void {
  closeModifyModal();
  if (routeCopy) {
    routeCopy = null;
    setDriveStatus('Создание копии отменено');
  }
}
function startModificationFromModal(): void {
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  const select = document.getElementById('modify-start-stop') as HTMLSelectElement | null;
  const idx = Number(select?.value ?? '-1');
  const groups = extractStopGroupsForModify(group.relation);
  const error = document.getElementById('modify-error');
  if (!Number.isInteger(idx) || idx < 0 || idx >= groups.length || groups[idx].stopId === null) {
    if (error) error.textContent = 'Выберите остановку';
    return;
  }
  const startStopId = groups[idx].stopId!;
  const startPointCoord = liveNodePoint(startStopId);
  if (!startPointCoord) {
    if (error) error.textContent = 'Не найдена точка остановки';
    return;
  }
  // Хотя бы одна остановка после стартовой должна остаться для возврата.
  if (!groups.slice(idx + 1).some((item) => item.stopId !== null)) {
    if (error) error.textContent = 'Выберите остановку, после которой есть куда вернуться на маршрут';
    return;
  }
  const copyInfo = routeCopy;
  const modalProps = readModifyProps();
  const finalProps: RoutePropEdits = copyInfo
    ? { ...modalProps, ...(copyInfo.ebusType ? { ebusType: copyInfo.ebusType } : {}) }
    : modalProps;
  routeModification = {
    group,
    relationId: group.relation.id,
    startStopIndex: idx,
    startNodeId: startStopId,
    startPoint: [startPointCoord[0], startPointCoord[1]],
    startLabel: stopLabelForModify(startStopId),
    props: finalProps,
    ...(copyInfo ? { copy: true, copyEbusType: copyInfo.ebusType } : {}),
  };
  routeCopy = null;
  closeModifyModal();
  draft = null;
  updateDraftLine([]);
  startStopCandidate = null;
  startPlatformCandidate = null;
  startPoint = [startPointCoord[0], startPointCoord[1]];
  startLabel = stopLabelForModify(startStopId);
  newRouteKind = null;
  resumeDraftDirectly = false;
  selectedRouteKey = routeModification.group.key;
  if (uiMode !== 'route') setMode('route');
  render();
  void startDrive();
}
/** Запуск продления маршрута: в начало (со стартом вне маршрута) или в конец (с последней остановки). */
function startExtensionModification(mode: 'start' | 'end'): void {
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  const error = document.getElementById('modify-error');
  const groups = extractStopGroupsForModify(group.relation);
  if (mode === 'start') {
    const firstIdx = groups.findIndex((item) => item.stopId !== null);
    if (firstIdx < 0) {
      if (error) error.textContent = 'В маршруте нет остановок';
      return;
    }
    const stopId = groups[firstIdx].stopId!;
    const point = liveNodePoint(stopId);
    if (!point) {
      if (error) error.textContent = 'Не найдена точка первой остановки';
      return;
    }
    const copyInfoStart = routeCopy;
    const modalPropsStart = readModifyProps();
    routeModification = {
      group,
      relationId: group.relation.id,
      startStopIndex: firstIdx,
      startNodeId: stopId,
      startPoint: [point[0], point[1]],
      startLabel: stopLabelForModify(stopId),
      props: copyInfoStart
        ? { ...modalPropsStart, ...(copyInfoStart.ebusType ? { ebusType: copyInfoStart.ebusType } : {}) }
        : modalPropsStart,
      extension: 'start',
      ...(copyInfoStart ? { copy: true, copyEbusType: copyInfoStart.ebusType } : {}),
    };
    routeCopy = null;
    closeModifyModal();
    draft = null;
    updateDraftLine([]);
    startStopCandidate = null;
    startPlatformCandidate = null;
    startPoint = null;
    startLabel = 'старт';
    newRouteKind = null;
    resumeDraftDirectly = false;
    selectedRouteKey = group.key;
    if (uiMode !== 'route') setMode('route');
    render();
    openStartChoice(true);
    setDriveStatus('Продление в начало: выберите остановку вне маршрута или новую точку и поезжайте до «'
      + routeModification.startLabel + '»');
    return;
  }
  let lastIdx = -1;
  for (let i = groups.length - 1; i >= 0; i--) {
    if (groups[i].stopId !== null) { lastIdx = i; break; }
  }
  if (lastIdx < 0) {
    if (error) error.textContent = 'В маршруте нет остановок';
    return;
  }
  const lastStopId = groups[lastIdx].stopId!;
  const lastPoint = liveNodePoint(lastStopId);
  if (!lastPoint) {
    if (error) error.textContent = 'Не найдена точка последней остановки';
    return;
  }
  const copyInfoEnd = routeCopy;
  const modalPropsEnd = readModifyProps();
  routeModification = {
    group,
    relationId: group.relation.id,
    startStopIndex: lastIdx,
    startNodeId: lastStopId,
    startPoint: [lastPoint[0], lastPoint[1]],
    startLabel: stopLabelForModify(lastStopId),
    props: copyInfoEnd
      ? { ...modalPropsEnd, ...(copyInfoEnd.ebusType ? { ebusType: copyInfoEnd.ebusType } : {}) }
      : modalPropsEnd,
    extension: 'end',
    ...(copyInfoEnd ? { copy: true, copyEbusType: copyInfoEnd.ebusType } : {}),
  };
  routeCopy = null;
  closeModifyModal();
  draft = null;
  updateDraftLine([]);
  startStopCandidate = null;
  startPlatformCandidate = null;
  startPoint = [lastPoint[0], lastPoint[1]];
  startLabel = routeModification.startLabel;
  newRouteKind = null;
  resumeDraftDirectly = false;
  selectedRouteKey = group.key;
  if (uiMode !== 'route') setMode('route');
  render();
  void startDrive();
}

/** Начать полную перерисовку выбранного маршрута: запись с нуля как нового маршрута. */
function startFullRouteRedraw(): void {
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  if (driving || routeModification || routeRedraw) return;
  const error = document.getElementById('modify-error');
  if (error) error.textContent = '';
  const copyInfo = routeCopy;
  const modalProps = readModifyProps();
  const finalProps: RoutePropEdits = copyInfo
    ? { ...modalProps, ...(copyInfo.ebusType ? { ebusType: copyInfo.ebusType } : {}) }
    : modalProps;
  routeRedraw = {
    group,
    relationId: group.relation.id,
    props: finalProps,
    ...(copyInfo ? { copy: true, copyEbusType: copyInfo.ebusType } : {}),
  };
  routeCopy = null;
  if (routeStopsEdit) stopRouteStopsEdit(true);
  closeModifyModal();
  draft = null;
  draftSnapshot = null;
  updateDraftLine([]);
  stopPickingStart();
  startStopCandidate = null;
  startPlatformCandidate = null;
  preparedStartPlatform = null;
  startPairPlatformToAdd = null;
  setStart(null);
  startPoint = null;
  startLabel = 'старт';
  newRouteKind = finalProps.kind === 'rail' ? 'tram' : finalProps.kind;
  resumeDraftDirectly = false;
  selectedRouteKey = group.key;
  if (uiMode !== 'route') setMode('route');
  refreshStopCandidates();
  render();
  updateRoutePanel();
  openStartChoice(true);
  setDriveStatus('Полная перерисовка «' + group.label + '»: выберите стартовую остановку или точку и проедьте весь маршрут заново · Esc — отмена');
  scheduleLocalDraftSave();
}

/** Окно завершения полной перерисовки: применяем замену всех членов отношения. */
function openRedrawFinishModal(): void {
  const redraw = routeRedraw;
  if (!redraw || !draft || draft.path.length < 2) {
    if (redraw) setStatus('Черновик полной перерисовки пуст — проедьте маршрут', 'error');
    return;
  }
  if (alignNewRouteToStops(draft)) {
    updateDraftLine(draft.path);
    refreshDraftStops();
  }
  const relation = data.relations.get(redraw.relationId) ?? redraw.group.relation;
  const isCopy = !!redraw.copy;
  const titleEl = document.getElementById('modify-finish-title');
  if (titleEl) titleEl.textContent = isCopy ? 'Копия маршрута перерисована' : 'Полная перерисовка записана';
  const applyBtn = document.getElementById('modify-apply') as HTMLButtonElement | null;
  if (applyBtn) applyBtn.textContent = isCopy ? 'Создать копию' : 'Заменить всех членов';
  document.getElementById('modify-return-label')?.classList.add('hidden');
  document.getElementById('modify-return-stop')?.classList.add('hidden');
  drawRouteFace(document.getElementById('modify-finish-face') as HTMLCanvasElement | null,
    faceOverrideFromProps(relation, redraw.props));
  const summary = document.getElementById('modify-finish-summary');
  if (summary) {
    summary.textContent = 'Записано: way ' + draft.ways.length + ' · остановок/платформ: ' + draft.stops.length
      + ' · старых членов отношения: ' + relation.members.length + ' — все будут заменены'
      + (isCopy ? ' · будет создан новый маршрут, исходный не изменится' : '');
  }
  const error = document.getElementById('modify-finish-error');
  if (error) error.textContent = '';
  document.getElementById('modify-finish-modal')?.classList.remove('hidden');
}

/** Применить полную перерисовку: заменить всех членов отношения маршрута (или создать копию). */
async function applyFullRouteRedraw(): Promise<void> {
  const redraw = routeRedraw;
  if (!redraw || !draft || draft.path.length < 2) return;
  const isCopy = !!redraw.copy;
  const relation = data.relations.get(redraw.relationId);
  if (!relation) return;
  const errorEl = document.getElementById('modify-finish-error');
  const applyBtn = document.getElementById('modify-apply') as HTMLButtonElement | null;
  if (applyBtn) applyBtn.disabled = true;
  if (errorEl) errorEl.textContent = '';
  try {
    if (draft.ways.length === 0) throw new Error('В черновике нет дорог — проедьте маршрут заново');
    const oldData = data;
    const requests = splitRequestsForDraft(draft);
    let plan: SplitPlan | null = null;
    if (requests.length > 0) {
      const built = await buildSplitPlan(requests, oldData, splitLoader);
      if (isSplitFailure(built)) throw new Error('Резка граничных way: ' + built.error);
      plan = built;
    }
    const workData: OsmData = plan
      ? plan.data
      : { nodes: new Map(oldData.nodes), ways: new Map(oldData.ways), relations: new Map(oldData.relations) };
    const routeDraft = plan ? replaceDraftWays(draft, plan) : draft;
    const createdInRoute = routeDraft.stops
      .map((member) => member.created ?? createdStops.find((item) => item.tempId === member.stopId))
      .filter((item): item is CreatedStop => !!item && !!item.attachWay);
    if (createdInRoute.length > 0) attachCreatedStopsToWays(workData, createdInRoute);
    const members = buildRouteDraftMembers(routeDraft, workData, rptEnabled);
    const newWayIds = new Set(members.filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role)).map((member) => member.ref));
    if (newWayIds.size === 0) throw new Error('В новом маршруте нет дорог — проедьте его заново');
    const oldWayIds = new Set(relation.members.filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role)).map((member) => member.ref));
    const oldStopCount = relation.members.filter((member) => member.type === 'node' && (isStopRole(member.role) || isPlatformMemberRole(member.role))).length;
    const newStopCount = members.filter((member) => member.type === 'node' && (isStopRole(member.role) || isPlatformMemberRole(member.role))).length;
    const tags: Record<string, string> = isCopy ? buildCopyTags(relation, redraw.props) : { ...relation.tags };
    if (!isCopy) applyRoutePropEdits(tags, relation, redraw.props);
    if (rptEnabled) delete tags['public_transport:version'];
    else tags['public_transport:version'] = '2';
    const stopMembersFinal = members.filter((member) => member.type === 'node' && isStopRole(member.role));
    const firstLabel = stopMembersFinal.length ? stopLabelForModify(stopMembersFinal[0].ref) : '';
    const lastLabel = stopMembersFinal.length ? stopLabelForModify(stopMembersFinal[stopMembersFinal.length - 1].ref) : '';
    if (firstLabel) tags.from = firstLabel;
    if (lastLabel) tags.to = lastLabel;
    tags.name = routeTagsNameAfterModify(tags.name ?? '', tags.from ?? '', tags.to ?? '');
    const newRelation: OsmRelation = isCopy
      ? { ...relation, id: nextTempCopyRelationId(), version: 0, members, tags }
      : { ...relation, members, tags };
    const otherRelations: OsmRelation[] = [];
    if (plan) {
      for (const rel of plan.relations) {
        if (!isCopy && rel.id === relation.id) continue;
        const before = oldData.relations.get(rel.id);
        const changed = before
          ? before.members.length !== rel.members.length
            || before.members.some((bm, i) => bm.type !== rel.members[i].type || bm.ref !== rel.members[i].ref || bm.role !== rel.members[i].role)
            || JSON.stringify(before.tags) !== JSON.stringify(rel.tags)
          : true;
        if (changed) otherRelations.push(rel);
      }
    }
    queuePendingRouteXml(buildRouteModificationOsm(newRelation, workData, oldData, otherRelations), newRelation.id);
    if (newRelation.id < 0) fullRelations.add(newRelation.id);
    for (const other of otherRelations) {
      workData.relations.set(other.id, other);
      locallyModifiedRelations.set(other.id, other);
    }
    data = workData;
    rememberLocalDataChanges(oldData, workData);
    data.relations.set(newRelation.id, newRelation);
    locallyModifiedRelations.set(newRelation.id, newRelation);
    if (isCopy && !routeIds.includes(newRelation.id)) routeIds.push(newRelation.id);
    if (routeStopsEdit) routeStopsEdit = null;
    map.getCanvas().style.cursor = '';
    document.getElementById('modify-finish-modal')?.classList.add('hidden');
    document.getElementById('modify-minimap')?.classList.add('hidden');
    routeRedraw = null;
    routeCopy = null;
    newRouteKind = null;
    draft = null;
    draftSnapshot = null;
    updateDraftLine([]);
    updateStart(map, null);
    setStart(null);
    startPoint = null;
    startLabel = 'старт';
    refreshGraph(true);
    render();
    updateRoutePanel();
    renderDraftMembers();
    const removedLines: LonLat[][] = [];
    for (const id of oldWayIds) {
      if (newWayIds.has(id)) continue;
      const way = oldData.ways.get(id);
      if (!way) continue;
      const line = wayCoords(way, oldData);
      if (line.length > 1) removedLines.push(line);
    }
    const addedLines: LonLat[][] = [];
    for (const id of newWayIds) {
      if (oldWayIds.has(id)) continue;
      const way = data.ways.get(id);
      if (!way) continue;
      const line = wayCoords(way, data);
      if (line.length > 1) addedLines.push(line);
    }
    openEditResultWizard(newRelation.id, {
      oldRelation: relation,
      oldData,
      title: isCopy ? 'Новый маршрут-копия' : 'Маршрут перерисован',
      copy: isCopy,
      compareData: {
        oldRelLines: routeLines(relation, oldData),
        newRelLines: routeLines(newRelation, data),
        removedLines,
        addedLines,
        oldStops: routeStopPoints(relation),
        newStops: routeStopPoints(newRelation),
      },
    });
    const msg = isCopy
      ? 'Создан новый маршрут-копия полной перерисовкой: ' + (tags.name ?? redraw.group.name)
      : 'Маршрут перерисован: все члены заменены (way ' + oldWayIds.size + ' → ' + newWayIds.size
        + ', остановок/платформ ' + oldStopCount + ' → ' + newStopCount + ')';
    setStatus(msg);
    setDriveStatus(msg);
    scheduleLocalDraftSave();
  } catch (error) {
    if (errorEl) errorEl.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    if (applyBtn) applyBtn.disabled = false;
  }
}

interface ModifyMinimapViewState {
  lon: number;
  lat: number;
  scale: number;
  ready: boolean;
  lastT: number;
  lastDraw: number;
  sourceKey: string;
}
const modifyMinimapView: ModifyMinimapViewState = { lon: 0, lat: 0, scale: 0, ready: false, lastT: 0, lastDraw: 0, sourceKey: '' };
let modifyMinimapOldCache: { relation: OsmRelation; data: OsmData; lines: LonLat[][] } | null = null;

/** Поставить круглую миникарту к левому краю правых панелей (касается их), ближе к центру экрана. */
function positionModifyMinimap(canvas: HTMLCanvasElement): void {
  const size = canvas.offsetWidth || 150;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const visibleRect = (id: string): DOMRect | null => {
    const el = document.getElementById(id);
    if (!el || el.classList.contains('hidden')) return null;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 ? r : null;
  };
  if (vw <= 700) {
    const routeRect = visibleRect('route-panel');
    const top = routeRect ? routeRect.top : vh - 180;
    canvas.style.left = Math.max(8, vw - 8 - size) + 'px';
    canvas.style.top = Math.max(8, top - size + 1) + 'px';
    canvas.style.right = 'auto';
    canvas.style.bottom = 'auto';
    return;
  }
  const leftRect = visibleRect('panel');
  const rightRects = [visibleRect('route-panel'), visibleRect('history-panel')]
    .filter((r): r is DOMRect => !!r);
  const rightBoundary = rightRects.length > 0
    ? Math.min(...rightRects.map((r) => r.left))
    : vw - 12 - 300;
  const histRect = visibleRect('history-panel');
  const bottom = histRect ? Math.max(8, vh - histRect.bottom) : 12;
  let left = rightBoundary - size + 1; // правый край кружка касается левой границы панелей
  if (leftRect) left = Math.max(left, leftRect.right + 8);
  left = Math.max(8, Math.min(left, vw - size - 8));
  let top = vh - bottom - size;
  top = Math.max(8, Math.min(top, vh - size - 8));
  canvas.style.left = Math.round(left) + 'px';
  canvas.style.top = Math.round(top) + 'px';
  canvas.style.right = 'auto';
  canvas.style.bottom = 'auto';
}

function drawModifyMinimap(): void {
  const canvas = document.getElementById('modify-minimap') as HTMLCanvasElement | null;
  if (!canvas) return;
  const mod = routeModification;
  const finishOpen = !document.getElementById('modify-finish-modal')?.classList.contains('hidden');
  const draftPath = draft?.path ?? [];
  // Круг показываем только на вкладке «Редактирование» (во время вождения режим тоже route).
  const inRouteTab = uiMode === 'route' || driving;
  const draftMode = !mod && inRouteTab && !!draft
    && (driving || draftPath.length > 1 || draft.ways.length > 0 || draft.stops.length > 0);
  const modActive = !!mod && inRouteTab && (driving || !!draft || finishOpen);
  const active = modActive || draftMode;
  if (!active || (!mod && !draftMode)) {
    canvas.classList.add('hidden');
    modifyMinimapView.ready = false;
    modifyMinimapView.lastT = 0;
    modifyMinimapView.sourceKey = '';
    modifyMinimapOldCache = null;
    return;
  }
  const sourceKey = mod
    ? 'mod:' + mod.relationId + ':' + mod.startPoint[0] + ',' + mod.startPoint[1]
    : 'draft';
  if (modifyMinimapView.sourceKey !== sourceKey) {
    modifyMinimapView.ready = false;
    modifyMinimapView.lastT = 0;
    modifyMinimapView.sourceKey = sourceKey;
  }
  // Во время движения перерисовываем кружок не чаще ~30 раз в секунду: остальные
  // кадры тратятся на карту/3D, а миллисекундные вызовы getBoundingClientRect
  // в positionModifyMinimap дороги при каждом кадре.
  const drawNow = performance.now();
  if (driving && modifyMinimapView.ready && drawNow - modifyMinimapView.lastDraw < 33) return;
  modifyMinimapView.lastDraw = drawNow;
  canvas.classList.remove('hidden');
  canvas.setAttribute('aria-label', mod ? 'Схема старого и нового маршрута' : 'Схема черновика маршрута');
  positionModifyMinimap(canvas);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  const cx = W / 2;
  const cy = H / 2;
  const radius = W / 2 - 3;
  const usable = Math.max(12, radius - 11);

  const relation = mod ? (data.relations.get(mod.relationId) ?? mod.group.relation) : null;
  const oldLines = !relation ? []
    : modifyMinimapOldCache
      && modifyMinimapOldCache.relation === relation
      && modifyMinimapOldCache.data === data
      ? modifyMinimapOldCache.lines
      : (modifyMinimapOldCache = { relation, data, lines: routeLines(relation, data) }).lines;
  const newPath = draftPath;

  // Что должно помещаться в кружке: новый трек + куски старого маршрута рядом с ним.
  const fitPts: LonLat[] = [];
  if (newPath.length > 0) fitPts.push(...newPath);
  if (newPath.length > 1 && oldLines.length > 0) {
    let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
    for (const [lon, lat] of newPath) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    const lat0 = (minLat + maxLat) / 2;
    const mLon = 111320 * Math.cos(lat0 * Math.PI / 180);
    const mLat = 110540;
    const marginDegLon = 90 / mLon;
    const marginDegLat = 90 / mLat;
    for (const line of oldLines) {
      for (const p of line) {
        if (p[0] >= minLon - marginDegLon && p[0] <= maxLon + marginDegLon
            && p[1] >= minLat - marginDegLat && p[1] <= maxLat + marginDegLat) {
          fitPts.push(p);
        }
      }
    }
  }

  // Стартовый масштаб — крупный, вокруг текущей точки; дальше плавно уменьшаем,
  // ровно настолько, чтобы новый трек (и соседние куски старого) помещался в кружок.
  const INITIAL_RADIUS_M = 120;
  const initialScale = usable / (INITIAL_RADIUS_M / 111320);
  const anchorPoint: LonLat | null = mod
    ? mod.startPoint
    : (newPath[0] ?? startPoint);
  let targetLon = anchorPoint ? anchorPoint[0] : 49.105;
  let targetLat = anchorPoint ? anchorPoint[1] : 55.774;
  let targetScale = initialScale;
  if (fitPts.length > 0) {
    let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
    for (const [lon, lat] of fitPts) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    targetLon = (minLon + maxLon) / 2;
    targetLat = (minLat + maxLat) / 2;
    const cosLat = Math.cos(targetLat * Math.PI / 180);
    const wDeg = (maxLon - minLon) * cosLat;
    const hDeg = maxLat - minLat;
    const corner = Math.hypot(wDeg / 2, hDeg / 2);
    const fitScale = corner > 1e-9 ? usable / corner : initialScale;
    targetScale = Math.min(initialScale, Math.max(120, fitScale));
  }

  const now = performance.now();
  if (!modifyMinimapView.ready) {
    modifyMinimapView.lon = targetLon;
    modifyMinimapView.lat = targetLat;
    modifyMinimapView.scale = targetScale;
    modifyMinimapView.ready = true;
    modifyMinimapView.lastT = now;
  } else {
    const rawDt = modifyMinimapView.lastT > 0 ? now - modifyMinimapView.lastT : 16;
    const dt = Math.min(300, Math.max(8, rawDt));
    modifyMinimapView.lastT = now;
    const k = 1 - Math.exp(-dt / 260);
    modifyMinimapView.lon += (targetLon - modifyMinimapView.lon) * k;
    modifyMinimapView.lat += (targetLat - modifyMinimapView.lat) * k;
    const curScale = modifyMinimapView.scale > 0 ? modifyMinimapView.scale : targetScale;
    modifyMinimapView.scale = Math.exp(Math.log(curScale) + (Math.log(targetScale) - Math.log(curScale)) * k);
  }
  const view = modifyMinimapView;
  const cosLat = Math.cos(view.lat * Math.PI / 180);
  const tx = (lon: number): number => cx + (lon - view.lon) * cosLat * view.scale;
  const ty = (lat: number): number => cy - (lat - view.lat) * view.scale;

  ctx.clearRect(0, 0, W, H);
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = 'rgba(10, 16, 28, 0.94)';
  ctx.fillRect(0, 0, W, H);
  const strokeLine = (coords: LonLat[], color: string, width: number): void => {
    if (coords.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    coords.forEach((c, i) => {
      const x = tx(c[0]);
      const y = ty(c[1]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  };
  // Цвета как на итоговой карте маршрута: старый маршрут — синий, свежий трек — зелёный.
  for (const line of oldLines) strokeLine(line, '#3f6fb5', 2.4);
  if (newPath.length > 1) {
    ctx.save();
    ctx.shadowColor = 'rgba(78, 224, 138, 0.55)';
    ctx.shadowBlur = 5;
    strokeLine(newPath, '#4ee08a', 3.1);
    ctx.restore();
  }
  const sp = anchorPoint;
  if (!sp) {
    ctx.restore();
    return;
  }
  const sx = tx(sp[0]);
  const sy = ty(sp[1]);
  if (sx >= 0 && sx <= W && sy >= 0 && sy <= H) {
    ctx.fillStyle = '#f3f7ff';
    ctx.strokeStyle = '#0d1522';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(sx, sy, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}
function orientedRouteWaysFromIds(ids: number[], source: OsmData, startAnchor?: LonLat | null): Array<{ id: number; coords: LonLat[]; start: number; end: number }> {
  const out: Array<{ id: number; coords: LonLat[]; start: number; end: number }> = [];
  let prevEnd: LonLat | null = null;
  let total = 0;
  for (const id of ids) {
    const way = source.ways.get(id);
    if (!way) continue;
    let coords = wayCoords(way, source);
    if (coords.length < 2) continue;
    if (!prevEnd && startAnchor) {
      // Первый way ориентируем к первой остановке маршрута: в OSM направление way
      // не всегда совпадает с направлением движения маршрута.
      const dStart = distanceMeters(startAnchor, coords[0]);
      const dEnd = distanceMeters(startAnchor, coords[coords.length - 1]);
      if (dEnd < dStart) coords = [...coords].reverse();
    } else if (prevEnd) {
      const dStart = distanceMeters(prevEnd, coords[0]);
      const dEnd = distanceMeters(prevEnd, coords[coords.length - 1]);
      if (dEnd < dStart) coords = [...coords].reverse();
    }
    let len = 0;
    for (let i = 1; i < coords.length; i++) len += distanceMeters(coords[i - 1], coords[i]);
    out.push({ id, coords, start: total, end: total + len });
    total += len;
    prevEnd = coords[coords.length - 1];
  }
  return out;
}
type RouteWayChainEntry = { id: number; coords: LonLat[]; start: number; end: number };

function projectPointOnChainDetailed(entries: RouteWayChainEntry[], point: LonLat): { distance: number; wayId: number; dist: number; nearest: LonLat; entryIndex: number } | null {
  let best: { distance: number; wayId: number; dist: number; nearest: LonLat; entryIndex: number } | null = null;
  entries.forEach((entry, entryIndex) => {
    let along = entry.start;
    for (let i = 1; i < entry.coords.length; i++) {
      const a = entry.coords[i - 1];
      const b = entry.coords[i];
      const segLen = distanceMeters(a, b);
      const p = projectOnSegmentLonLat(point[0], point[1], a, b);
      const d = distanceMeters(point, p);
      const alongPoint = along + distanceMeters(a, p);
      if (!best || d < best.dist) best = { distance: alongPoint, wayId: entry.id, dist: d, nearest: p, entryIndex };
      along += segLen;
    }
  });
  return best;
}

function projectPointOnChain(entries: RouteWayChainEntry[], point: LonLat): { distance: number; wayId: number } | null {
  const detailed = projectPointOnChainDetailed(entries, point);
  return detailed ? { distance: detailed.distance, wayId: detailed.wayId } : null;
}

function bearingBetween(a: LonLat, b: LonLat): number {
  const lat1 = a[1] * Math.PI / 180;
  const lat2 = b[1] * Math.PI / 180;
  const dLon = (b[0] - a[0]) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

/** Цепочка way существующего маршрута в порядке движения (от первой остановки к последней). */
function orientedRelationChain(relation: OsmRelation): RouteWayChainEntry[] {
  const wayIds = relation.members
    .filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role))
    .map((member) => member.ref);
  const firstStopId = extractStopGroupsForModify(relation).find((group) => group.stopId !== null)?.stopId ?? null;
  const firstPoint = firstStopId !== null ? liveNodePoint(firstStopId) : null;
  return orientedRouteWaysFromIds(wayIds, data, firstPoint ?? undefined);
}

/** Точка и направление движения по цепочке маршрута на расстоянии dist от её начала. */
function chainPointAt(entries: RouteWayChainEntry[], dist: number): { point: LonLat; bearing: number } | null {
  if (entries.length === 0) return null;
  const total = entries[entries.length - 1].end;
  const d = Math.max(0, Math.min(total, dist));
  for (const entry of entries) {
    if (d < entry.start - 0.01 || d > entry.end + 0.01) continue;
    let along = entry.start;
    for (let i = 1; i < entry.coords.length; i++) {
      const a = entry.coords[i - 1];
      const b = entry.coords[i];
      const segLen = distanceMeters(a, b);
      if (segLen < 0.01) continue;
      const lastSeg = entry === entries[entries.length - 1] && i === entry.coords.length - 1;
      if (d <= along + segLen + 0.01 || lastSeg) {
        const t = Math.max(0, Math.min(1, segLen > 0 ? (d - along) / segLen : 0));
        return { point: lerpLonLat(a, b, t), bearing: bearingBetween(a, b) };
      }
      along += segLen;
    }
  }
  return null;
}

/**
 * Куда шёл существующий маршрут в точке старта изменения:
 * 'forward' — от старта к следующим остановкам, 'into' — как маршрут приходил в конечную точку.
 */
function routeTravelHeadingAt(relation: OsmRelation, point: LonLat, mode: 'forward' | 'into'): number | null {
  const entries = orientedRelationChain(relation);
  const proj = projectPointOnChainDetailed(entries, point);
  if (!proj) return null;
  const total = entries[entries.length - 1].end;
  const delta = 8;
  let a = mode === 'into' ? proj.distance - delta : proj.distance;
  let b = mode === 'into' ? proj.distance : proj.distance + delta;
  a = Math.max(0, Math.min(total, a));
  b = Math.max(0, Math.min(total, b));
  if (b - a < 1) return null;
  const pa = chainPointAt(entries, a)?.point;
  const pb = chainPointAt(entries, b)?.point;
  if (!pa || !pb || distanceMeters(pa, pb) < 0.3) return null;
  return bearingBetween(pa, pb);
}

/** Большие стрелки вдоль исходного маршрута при его изменении: показывают, куда он шёл. */
function updateModifyDirectionArrows(): void {
  if (!routeModification) {
    updateRouteDirectionArrows(map, null);
    return;
  }
  const mod = routeModification;
  const relation = data.relations.get(mod.relationId) ?? mod.group.relation;
  const entries = orientedRelationChain(relation);
  if (entries.length === 0) {
    updateRouteDirectionArrows(map, null);
    return;
  }
  const total = entries[entries.length - 1].end;
  const proj = projectPointOnChainDetailed(entries, mod.startPoint);
  const startDist = proj ? proj.distance : 0;
  const arrows: Array<{ lon: number; lat: number; bearing: number }> = [];
  const addArrow = (dist: number): void => {
    if (dist < 4 || dist > total - 4) return;
    const hit = chainPointAt(entries, dist);
    if (hit) arrows.push({ lon: hit.point[0], lat: hit.point[1], bearing: hit.bearing });
  };
  for (let dist = startDist + 32; dist <= total - 4; dist += 95) addArrow(dist);
  for (let dist = startDist - 58; dist >= 4; dist -= 95) addArrow(dist);
  if (arrows.length === 0) addArrow(Math.min(total - 6, startDist + 20));
  updateRouteDirectionArrows(map, arrows);
}

/** Ориентация цепочки way по реальному записанному пути (первый way — от его начала). */
function orientedRouteWaysAlongPath(ids: number[], source: OsmData, path: LonLat[]): RouteWayChainEntry[] {
  const out: RouteWayChainEntry[] = [];
  let prevEnd: LonLat | null = null;
  let total = 0;
  for (const id of ids) {
    const way = source.ways.get(id);
    if (!way) continue;
    let coords = wayCoords(way, source);
    if (coords.length < 2) continue;
    if (!prevEnd) {
      if (path.length > 0) {
        // Смотрим на точку пути впереди старта (через ~12 м), а не на сам старт:
        // старт может быть в середине way, и тогда ближайший конец ничего не говорит о направлении.
        let ahead = path[path.length - 1];
        let acc = 0;
        for (let i = 1; i < path.length; i++) {
          acc += distanceMeters(path[i - 1], path[i]);
          if (acc >= 12) { ahead = path[i]; break; }
        }
        const dStart = distanceMeters(ahead, coords[0]);
        const dEnd = distanceMeters(ahead, coords[coords.length - 1]);
        if (dStart < dEnd) coords = [...coords].reverse();
      }
    } else {
      const dStart = distanceMeters(prevEnd, coords[0]);
      const dEnd = distanceMeters(prevEnd, coords[coords.length - 1]);
      if (dEnd < dStart) coords = [...coords].reverse();
    }
    let len = 0;
    for (let i = 1; i < coords.length; i++) len += distanceMeters(coords[i - 1], coords[i]);
    out.push({ id, coords, start: total, end: total + len });
    total += len;
    prevEnd = coords[coords.length - 1];
  }
  return out;
}

function lerpLonLat(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** Координаты вдоль цепочки way между расстояниями fromDist и toDist. */
function coordsAlongChain(entries: RouteWayChainEntry[], fromDist: number, toDist: number, includeStart?: LonLat, includeEnd?: LonLat): LonLat[] {
  const out: LonLat[] = [];
  const push = (p: LonLat): void => { if (!out.length || distanceMeters(out[out.length - 1], p) > 0.4) out.push(p); };
  if (includeStart) push(includeStart);
  for (const entry of entries) {
    if (entry.end < fromDist - 0.01 || entry.start > toDist + 0.01) continue;
    let along = entry.start;
    for (let i = 1; i < entry.coords.length; i++) {
      const a = entry.coords[i - 1];
      const b = entry.coords[i];
      const segLen = distanceMeters(a, b);
      const segStart = along;
      const segEnd = along + segLen;
      const lo = Math.max(fromDist, segStart);
      const hi = Math.min(toDist, segEnd);
      if (hi >= lo - 0.01 && segEnd >= fromDist - 0.01 && segStart <= toDist + 0.01) {
        const t0 = segLen > 0 ? (lo - segStart) / segLen : 0;
        const t1 = segLen > 0 ? (hi - segStart) / segLen : 0;
        push(lerpLonLat(a, b, Math.max(0, Math.min(1, t0))));
        push(lerpLonLat(a, b, Math.max(0, Math.min(1, t1))));
      }
      along = segEnd;
    }
  }
  if (includeEnd) push(includeEnd);
  return out;
}

function distancePointToPath(point: LonLat, path: LonLat[]): number {
  let best = Infinity;
  for (let i = 1; i < path.length; i++) {
    const p = projectOnSegmentLonLat(point[0], point[1], path[i - 1], path[i]);
    const d = distanceMeters(point, p);
    if (d < best) best = d;
  }
  return best;
}

/** Сколько метров way реально покрыто записанным путём (с допуском на смещение дороги). */
function wayCoverageByPath(coords: LonLat[], path: LonLat[], tol = 2): { covered: number; length: number } {
  let covered = 0;
  let length = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const segLen = distanceMeters(a, b);
    if (segLen < 0.05) continue;
    length += segLen;
    const samples = segLen > 12 ? [0.25, 0.5, 0.75] : [0.5];
    let near = 0;
    for (const t of samples) {
      if (distancePointToPath(lerpLonLat(a, b, t), path) <= tol) near++;
    }
    if (near >= Math.ceil(samples.length / 2)) covered += segLen;
  }
  return { covered, length };
}

/** Новый way-соединитель по координатам (для автодорисовки недоезда до остановки). */
function createPathWay(source: OsmData, coords: LonLat[], preferredEndNodeId: number | null, tagSourceWayId: number | null): number | null {
  const clean: LonLat[] = [];
  for (const c of coords) {
    if (!clean.length || distanceMeters(clean[clean.length - 1], c) > 0.35) clean.push(c);
  }
  if (clean.length < 2) return null;
  let nextNode = -7001;
  for (const id of source.nodes.keys()) if (id < nextNode) nextNode = id - 1;
  const nodeIds: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    if (i === clean.length - 1 && preferredEndNodeId !== null && source.nodes.has(preferredEndNodeId)) {
      nodeIds.push(preferredEndNodeId);
      continue;
    }
    if (i === 0) {
      let found: number | null = null;
      let bestD = 0.6;
      for (const node of source.nodes.values()) {
        const d = distanceMeters([node.lon, node.lat], clean[i]);
        if (d <= bestD) { bestD = d; found = node.id; }
      }
      if (found !== null && !nodeIds.includes(found)) { nodeIds.push(found); continue; }
    }
    const id = nextNode--;
    source.nodes.set(id, { type: 'node', id, version: 0, lat: clean[i][1], lon: clean[i][0], tags: {} });
    nodeIds.push(id);
  }
  if (nodeIds.length < 2) return null;
  // Если точки совпали с уже добавленной последней — не создаём вырожденный way.
  if (nodeIds[0] === nodeIds[nodeIds.length - 1]) return null;
  let nextWay = -8001;
  for (const id of source.ways.keys()) if (id < nextWay) nextWay = id - 1;
  const tags = { ...(tagSourceWayId !== null ? source.ways.get(tagSourceWayId)?.tags ?? {} : {}) };
  source.ways.set(nextWay, { type: 'way', id: nextWay, version: 0, nodes: nodeIds, tags });
  return nextWay;
}
function memberDisplayNameForModify(member: OsmMember): string {
  if (member.type === 'node') {
    const tags = editedNodes.get(member.ref) ?? data.nodes.get(member.ref)?.tags;
    return tags?.name?.trim() || '';
  }
  if (member.type === 'way') {
    const tags = editedWays.get(member.ref) ?? data.ways.get(member.ref)?.tags;
    return tags?.name?.trim() || '';
  }
  return '';
}

function memberPointForModify(member: OsmMember): LonLat | null {
  if (member.type === 'node') return liveNodePoint(member.ref);
  if (member.type === 'way') return platformPoint(data, { type: 'way', id: member.ref });
  return null;
}

/**
 * Группы остановок отношения: stop_position + его платформа(ы) по имени/близости.
 * Платформа без stop_position (старая схема) становится отдельной группой,
 * чтобы её можно было пропустить/заменить при изменении маршрута и она не
 * приклеивалась к предыдущей остановке.
 */
type StopGroupForModify = { stop: OsmMember | null; platforms: OsmMember[]; stopId: number | null };
type StopGroupIssue = 'only-platform' | 'only-stop';

function extractStopGroupsForModify(relation: OsmRelation): StopGroupForModify[] {
  const groups: StopGroupForModify[] = [];
  let current: StopGroupForModify | null = null;
  const norm = (value: string): string => value.trim().toLowerCase().replace(/ё/g, 'е');
  for (const member of relation.members) {
    if (member.type === 'node' && isStopRole(member.role)) {
      current = { stop: member, platforms: [], stopId: member.ref };
      groups.push(current);
      continue;
    }
    if (!isPlatformMemberRole(member.role)) continue;
    let belongs = false;
    if (current && current.stopId !== null) {
      const stopName = norm(stopLabelForModify(current.stopId));
      const platformName = norm(memberDisplayNameForModify(member));
      if (stopName && platformName) {
        belongs = stopName === platformName;
      } else {
        const stopPoint = liveNodePoint(current.stopId);
        const platformPoint = memberPointForModify(member);
        belongs = !!(stopPoint && platformPoint && distanceMeters(stopPoint, platformPoint) <= 100);
      }
    }
    if (belongs && current) {
      current.platforms.push(member);
    } else {
      groups.push({ stop: null, platforms: [member], stopId: null });
      current = null;
    }
  }
  return groups;
}
function stopLabelForModify(ref: number): string {
  const created = createdStops.find((item) => item.tempId === ref);
  if (created) return created.tags?.name || created.name;
  const tags = editedNodes.get(ref) ?? data.nodes.get(ref)?.tags;
  return tags?.name?.trim() || tags?.ref?.trim() || ('остановка ' + ref);
}

/** Проблема пары: платформа без stop_position или stop_position без платформы. */
function stopGroupIssue(group: StopGroupForModify): StopGroupIssue | null {
  if (group.stop === null && group.platforms.length > 0) return 'only-platform';
  if (group.stop !== null && group.platforms.length === 0) return 'only-stop';
  return null;
}
function stopGroupIssueText(issue: StopGroupIssue): string {
  return issue === 'only-platform' ? 'только платформа' : 'только место остановки';
}
/**
 * Группы остановок для валидатора списка маршрутов: если данных о точке/названии
 * члена ещё нет (маршрут загружен не полностью), считаем платформу парной, чтобы
 * не показывать ложную проблему.
 */
function extractStopGroupsForValidation(relation: OsmRelation): StopGroupForModify[] {
  const groups: StopGroupForModify[] = [];
  let current: StopGroupForModify | null = null;
  const norm = (value: string): string => value.trim().toLowerCase().replace(/ё/g, 'е');
  for (const member of relation.members) {
    if (member.type === 'node' && isStopRole(member.role)) {
      current = { stop: member, platforms: [], stopId: member.ref };
      groups.push(current);
      continue;
    }
    if (!isPlatformMemberRole(member.role)) continue;
    let belongs = false;
    if (current && current.stopId !== null) {
      const stopName = norm(stopLabelForModify(current.stopId));
      const platformName = norm(memberDisplayNameForModify(member));
      if (stopName && platformName) {
        belongs = stopName === platformName;
      } else {
        const stopPoint = liveNodePoint(current.stopId);
        const platformPoint = memberPointForModify(member);
        if (stopPoint && platformPoint) {
          belongs = distanceMeters(stopPoint, platformPoint) <= 100;
        } else {
          belongs = true;
        }
      }
    }
    if (belongs && current) {
      current.platforms.push(member);
    } else {
      groups.push({ stop: null, platforms: [member], stopId: null });
      current = null;
    }
  }
  return groups;
}
function routeStopProblemsForList(relation: OsmRelation): Array<{ group: StopGroupForModify; index: number; issue: StopGroupIssue }> {
  const out: Array<{ group: StopGroupForModify; index: number; issue: StopGroupIssue }> = [];
  const groups = extractStopGroupsForValidation(relation).filter((group) => group.stop !== null || group.platforms.length > 0);
  groups.forEach((group, index) => {
    const issue = stopGroupIssue(group);
    if (issue) out.push({ group, index, issue });
  });
  return out;
}
function routeStopProblemGroups(relation: OsmRelation): Array<{ group: StopGroupForModify; index: number; issue: StopGroupIssue }> {
  const out: Array<{ group: StopGroupForModify; index: number; issue: StopGroupIssue }> = [];
  const groups = extractStopGroupsForModify(relation).filter((group) => group.stop !== null || group.platforms.length > 0);
  groups.forEach((group, index) => {
    const issue = stopGroupIssue(group);
    if (issue) out.push({ group, index, issue });
  });
  return out;
}
function stopGroupDisplayInfo(group: StopGroupForModify): { title: string; extra: string; issue: StopGroupIssue | null } {
  const stopLabel = group.stopId !== null ? stopLabelForModify(group.stopId) : '';
  const platformLabels = group.platforms.map((member) => memberDisplayNameForModify(member)).filter(Boolean);
  const normLabel = (value: string): string => value.trim().toLowerCase().replace(/ё/g, 'е');
  const extraPlatformLabels = stopLabel
    ? platformLabels.filter((value) => normLabel(value) !== normLabel(stopLabel))
    : [];
  const title = stopLabel || platformLabels[0] || (group.platforms.length > 0 ? 'платформа' : 'остановка');
  const extra = stopLabel && extraPlatformLabels.length > 0 ? ' · платформа: ' + extraPlatformLabels.join(', ') : '';
  return { title, extra, issue: stopGroupIssue(group) };
}
/** Заполнить подпись строки остановки: название + комментарий проблемы (одинаково в режиме правки и при выборе маршрута). */
function fillStopGroupLabel(label: HTMLElement, group: StopGroupForModify, prefix = ''): void {
  const info = stopGroupDisplayInfo(group);
  label.textContent = '';
  label.appendChild(document.createTextNode(prefix + info.title + info.extra));
  if (info.issue) {
    const note = document.createElement('span');
    note.className = 'stop-problem-note';
    note.textContent = ' · ' + t(stopGroupIssueText(info.issue));
    label.appendChild(note);
  }
}
function stopGroupPlainText(group: StopGroupForModify, prefix = ''): string {
  const info = stopGroupDisplayInfo(group);
  return prefix + info.title + info.extra + (info.issue ? ' · ' + stopGroupIssueText(info.issue) : '');
}

function platformRefOfMember(member: OsmMember): PlatformRef {
  return { type: member.type === 'way' ? 'way' : 'node', id: member.ref };
}
function platformRefLabelForVisual(ref: PlatformRef): string {
  if (ref.type === 'node' && ref.id < 0) {
    const created = createdPlatforms.find((item) => item.tempId === ref.id);
    if (created) return created.name;
    const owner = createdStops.find((item) => item.platform?.tempId === ref.id);
    if (owner) return owner.name;
  }
  const candidate = platformCandidates.find((item) => item.ref.type === ref.type && item.ref.id === ref.id);
  if (candidate?.label) return candidate.label;
  const tags = ref.type === 'node'
    ? (editedNodes.get(ref.id) ?? data.nodes.get(ref.id)?.tags)
    : (editedWays.get(ref.id) ?? data.ways.get(ref.id)?.tags);
  return tags?.name?.trim() || (ref.type === 'way' ? 'платформа way ' + ref.id : 'платформа #' + ref.id);
}
/** Создать черновик stop_area для выбранной вручную пары, если ни у платформы, ни у остановки отношения ещё нет. */
function ensureStopAreaForResolvedPair(stopId: number, platformRef: PlatformRef, name: string): void {
  for (const rel of data.relations.values()) {
    if (rel.tags['public_transport'] !== 'stop_area' || deletedRelations.has(rel.id)) continue;
    const hasStop = rel.members.some((member) => member.type === 'node' && member.ref === stopId);
    const hasPlatform = rel.members.some((member) => member.type === platformRef.type && member.ref === platformRef.id);
    if (hasStop && hasPlatform) return;
  }
  const hasDraft = (a: StopAreaDraft): boolean =>
    (a.stopId === stopId || !!a.extraStopIds?.includes(stopId))
    && a.platformType === platformRef.type && a.platformId === platformRef.id;
  if (newAreas.some(hasDraft)) return;
  if (stopAreaRelationsForPlatform(platformRef).length > 0 || stopAreaDraftsForPlatform(platformRef).length > 0) return;
  const stopHasArea = !!stopAreaRelationFor(stopId) || !!draftAreaForStop(stopId)
    || [...addedAreaStops.values()].some((ids) => ids.includes(stopId));
  if (stopHasArea) return;
  newAreas.push({
    id: nextAreaId--,
    name,
    stopId,
    platformType: platformRef.type,
    platformId: platformRef.id,
  });
}
function visualPlatformDistanceToPoint(platform: PlatformCandidate, point: LonLat): number {
  if (platform.geom && platform.geom.length > 0) {
    return distanceMeters(point, nearestPointOnPlatformCandidate(platform, point));
  }
  return distanceMeters(point, [platform.lon, platform.lat]);
}
/** Ближайшие существующие stop_position для платформы без пары (кликом выбрать, без автоматики). */
function nearbyStopsForPlatformGroup(
  relation: OsmRelation,
  group: StopGroupForModify,
): Array<{ stop: StopCandidate; dist: number; inArea: boolean }> {
  if (group.platforms.length === 0) return [];
  const platformRefs = group.platforms.map(platformRefOfMember);
  const anchors = group.platforms
    .map((member) => ({ ref: platformRefOfMember(member), point: memberPointForModify(member) }))
    .filter((item): item is { ref: PlatformRef; point: LonLat } => !!item.point);
  if (anchors.length === 0) return [];
  const inRelationStops = new Set(relation.members
    .filter((member) => member.type === 'node' && isStopRole(member.role))
    .map((member) => member.ref));
  const orphanStops = new Set(extractStopGroupsForModify(relation)
    .filter((item) => item.stop !== null && item.platforms.length === 0)
    .map((item) => item.stopId));
  const areaStopIds = new Set<number>();
  for (const ref of platformRefs) {
    for (const id of stopIdsInAreaWithPlatform(ref)) areaStopIds.add(id);
    for (const area of newAreas) {
      if (area.platformType !== ref.type || area.platformId !== ref.id) continue;
      areaStopIds.add(area.stopId);
      for (const extra of area.extraStopIds ?? []) areaStopIds.add(extra);
    }
  }
  const out: Array<{ stop: StopCandidate; dist: number; inArea: boolean }> = [];
  const seen = new Set<number>();
  for (const stop of stopCandidates) {
    const id = stop.node.id;
    if (seen.has(id)) continue;
    if (inRelationStops.has(id) && !orphanStops.has(id)) continue;
    seen.add(id);
    const point: LonLat = [stop.lon, stop.lat];
    let dist = Infinity;
    for (const anchor of anchors) {
      const plat = platformCandidates.find((item) => item.ref.type === anchor.ref.type && item.ref.id === anchor.ref.id);
      const d = plat ? visualPlatformDistanceToPoint(plat, point) : distanceMeters(anchor.point, point);
      if (d < dist) dist = d;
    }
    const inArea = areaStopIds.has(id);
    if (dist <= 120 || inArea) out.push({ stop, dist, inArea });
  }
  out.sort((a, b) => (a.inArea === b.inArea ? a.dist - b.dist : a.inArea ? -1 : 1));
  return out.slice(0, 6);
}
/** Ближайшие существующие платформы для stop_position без пары. */
function nearbyPlatformsForStopGroup(
  relation: OsmRelation,
  group: StopGroupForModify,
): Array<{ platform: PlatformCandidate; dist: number; inArea: boolean }> {
  const stopId = group.stopId;
  if (stopId === null) return [];
  let stopPoint = liveNodePoint(stopId);
  if (!stopPoint) {
    const candidate = stopCandidates.find((item) => item.node.id === stopId);
    if (candidate) stopPoint = [candidate.lon, candidate.lat];
  }
  if (!stopPoint) return [];
  const inRelationPlatforms = new Set(relation.members
    .filter((member) => isPlatformMemberRole(member.role))
    .map((member) => member.type + ':' + member.ref));
  const orphanPlatforms = new Set(extractStopGroupsForModify(relation)
    .filter((item) => item.stop === null)
    .flatMap((item) => item.platforms.map((member) => member.type + ':' + member.ref)));
  const areaRelationIds = new Set(stopAreaRelationIdsForStop(stopId));
  const out: Array<{ platform: PlatformCandidate; dist: number; inArea: boolean }> = [];
  const seen = new Set<string>();
  for (const platform of platformCandidates) {
    const key = platform.ref.type + ':' + platform.ref.id;
    if (seen.has(key)) continue;
    if (inRelationPlatforms.has(key) && !orphanPlatforms.has(key)) continue;
    seen.add(key);
    const dist = visualPlatformDistanceToPoint(platform, stopPoint);
    let inArea = newAreas.some((area) =>
      (area.stopId === stopId || !!area.extraStopIds?.includes(stopId))
      && area.platformType === platform.ref.type && area.platformId === platform.ref.id);
    if (!inArea) {
      for (const relId of areaRelationIds) {
        const rel = data.relations.get(relId);
        if (rel?.members.some((member) => member.type === platform.ref.type && member.ref === platform.ref.id)) {
          inArea = true;
          break;
        }
      }
    }
    if (!inArea) {
      for (const rel of stopAreaRelationsForPlatform(platform.ref)) {
        if (rel.members.some((member) => member.type === 'node' && member.ref === stopId)) {
          inArea = true;
          break;
        }
      }
    }
    if (dist <= 120 || inArea) out.push({ platform, dist, inArea });
  }
  out.sort((a, b) => (a.inArea === b.inArea ? a.dist - b.dist : a.inArea ? -1 : 1));
  return out.slice(0, 6);
}
/** Добавить член в отношение рядом с группой (stop перед платформой или платформа после stop). */
function addMemberNearGroup(
  relation: OsmRelation,
  group: StopGroupForModify,
  member: OsmMember,
  where: 'before-platform' | 'after-stop',
): OsmMember[] {
  let role = member.role;
  const addingStop = member.type === 'node' && isStopRole(member.role);
  const members = relation.members
    .filter((item) => {
      if (addingStop && item.type === 'node' && isStopRole(item.role) && item.ref === member.ref) {
        role = item.role;
        return false;
      }
      if (!addingStop && isPlatformMemberRole(member.role)
          && isPlatformMemberRole(item.role) && item.type === member.type && item.ref === member.ref) {
        role = item.role;
        return false;
      }
      return true;
    })
    .map((item) => ({ ...item }));
  const inserted: OsmMember = { ...member, role };
  if (where === 'before-platform') {
    let index = -1;
    for (const platform of group.platforms) {
      index = members.findIndex((item) => item.type === platform.type && item.ref === platform.ref && isPlatformMemberRole(item.role));
      if (index >= 0) break;
    }
    if (index < 0) index = members.length;
    members.splice(index, 0, inserted);
  } else {
    let index = -1;
    if (group.stop) {
      index = members.findIndex((item) => item.type === group.stop!.type && item.ref === group.stop!.ref && isStopRole(item.role));
    }
    let insertAt = index >= 0 ? index + 1 : members.length;
    for (const platform of group.platforms) {
      const platformIndex = members.findIndex((item) => item.type === platform.type && item.ref === platform.ref && isPlatformMemberRole(item.role));
      if (platformIndex >= insertAt) insertAt = platformIndex + 1;
    }
    members.splice(Math.min(members.length, insertAt), 0, inserted);
  }
  return members;
}
/** Платформа без пары: выбрали существующий stop_position рядом. */
function resolvePlatformGroupWithStop(relationId: number, group: StopGroupForModify, stopId: number): void {
  const relation = data.relations.get(relationId);
  const platformMember = group.platforms[0];
  if (!relation || !platformMember) return;
  const platformRef = platformRefOfMember(platformMember);
  const platformLabel = memberDisplayNameForModify(platformMember) || platformRefLabelForVisual(platformRef);
  const stopLabel = stopLabelForModify(stopId);
  ensureStopAreaForResolvedPair(stopId, platformRef, stopLabel || platformLabel);
  const next = addMemberNearGroup(relation, group, { type: 'node', ref: stopId, role: 'stop' }, 'before-platform');
  editRouteRelationMembers(relationId, next, 'платформа «' + platformLabel + '» соединена со stop_position #' + stopId);
  if (platformRef.type === 'node') {
    const created = createdPlatforms.find((item) => item.tempId === platformRef.id);
    if (created) created.stopId = stopId;
  }
  const msg = 'Платформа «' + platformLabel + '» соединена со stop_position #' + stopId + ' «' + stopLabel + '»';
  setDriveStatus(msg);
  setStatus(msg);
}
/** stop_position без пары: выбрали существующую платформу рядом. */
function resolveStopGroupWithPlatform(relationId: number, group: StopGroupForModify, platformRef: PlatformRef): void {
  const relation = data.relations.get(relationId);
  const stopId = group.stopId;
  if (!relation || stopId === null || !group.stop) return;
  const stopLabel = stopLabelForModify(stopId);
  const platformLabel = platformRefLabelForVisual(platformRef);
  ensureStopAreaForResolvedPair(stopId, platformRef, stopLabel);
  const next = addMemberNearGroup(relation, group, { type: platformRef.type, ref: platformRef.id, role: 'platform' }, 'after-stop');
  editRouteRelationMembers(relationId, next, 'stop_position #' + stopId + ' «' + stopLabel + '» соединён с платформой «' + platformLabel + '»');
  if (platformRef.type === 'node') {
    const created = createdPlatforms.find((item) => item.tempId === platformRef.id);
    if (created) created.stopId = stopId;
  }
  const msg = 'stop_position #' + stopId + ' «' + stopLabel + '» соединён с платформой «' + platformLabel + '»';
  setDriveStatus(msg);
  setStatus(msg);
}
/** Платформа без пары: автоматически создать stop_position на линии маршрута. */
function autoCreateStopForPlatformGroup(relationId: number, group: StopGroupForModify): void {
  const relation = data.relations.get(relationId);
  const platformMember = group.platforms[0];
  if (!relation || !platformMember) return;
  const platformRef = platformRefOfMember(platformMember);
  const label = memberDisplayNameForModify(platformMember) || platformRefLabelForVisual(platformRef);
  const anchor = memberPointForModify(platformMember);
  const chain = orientedRelationChain(relation);
  if (!anchor || chain.length === 0) {
    const msg = 'Не удалось привязать платформу к линии маршрута';
    setDriveStatus(msg);
    setStatus(msg, 'error');
    return;
  }
  const proj = projectPointOnChainDetailed(chain, anchor);
  if (!proj || proj.dist > ROUTE_STOPS_EDIT_CORRIDOR_M) {
    const msg = 'Платформа «' + label + '» далеко от линии маршрута'
      + (proj ? ' (' + Math.round(proj.dist) + ' м > ' + ROUTE_STOPS_EDIT_CORRIDOR_M + ' м)' : '')
      + ' — stop_position не создан';
    setDriveStatus(msg);
    setStatus(msg, 'error');
    return;
  }
  const stopPoint: LonLat = [proj.nearest[0], proj.nearest[1]];
  const attachWay = wayAttachInfo(proj.wayId, stopPoint);
  const record = createAutoStopForPlatform(platformRef, label, stopPoint, attachWay);
  if (!record) {
    setDriveStatus('Не удалось создать stop_position для платформы');
    return;
  }
  if (platformRef.type === 'node') {
    const created = createdPlatforms.find((item) => item.tempId === platformRef.id);
    if (created) created.stopId = record.created.tempId;
  }
  const next = addMemberNearGroup(relation, group, { type: 'node', ref: record.created.tempId, role: 'stop' }, 'before-platform');
  editRouteRelationMembers(relationId, next, 'создан stop_position для платформы «' + label + '»');
  const msg = 'Для платформы «' + label + '» создан stop_position #' + record.created.tempId
    + ' на линии маршрута и добавлен в отношение'
    + (record.areaId !== undefined || record.existingAreaId !== undefined ? ' (stop_area обновлён)' : '');
  setDriveStatus(msg);
  setStatus(msg);
}
/** stop_position без пары: открыть окно новой платформы для него. */
function createPlatformForStopGroup(relationId: number, group: StopGroupForModify): void {
  if (!routeStopsEdit) return;
  const relation = data.relations.get(relationId);
  const stopId = group.stopId;
  if (!relation || stopId === null || !group.stop) return;
  let point = liveNodePoint(stopId);
  if (!point) {
    const created = createdStops.find((item) => item.tempId === stopId);
    if (created) point = [created.lon, created.lat];
  }
  if (!point) {
    setDriveStatus('Не найдена точка stop_position');
    return;
  }
  const stopLabel = stopLabelForModify(stopId);
  routeNewStopDraft = { relationId, click: point, stopPoint: point, forStopId: stopId, forStopLabel: stopLabel };
  routeStopsEditAddPending = false;
  map.getCanvas().style.cursor = '';
  renderRouteStopsEdit();
  openRouteNewStopModal(point[0], point[1], { name: stopLabel, forStopId: stopId, forStopLabel: stopLabel });
}
function openModifyFinishModal(): void {
  const mod = routeModification;
  if (!mod || !draft || draft.path.length < 2) {
    if (routeModification) setStatus('Новый участок пуст — проедьте его до возврата на маршрут', 'error');
    return;
  }
  const relation = data.relations.get(mod.relationId) ?? mod.group.relation;
  const groups = extractStopGroupsForModify(relation);
  const extension = mod.extension ?? null;
  const isCopy = !!mod.copy;
  const titleEl = document.getElementById('modify-finish-title');
  if (titleEl) {
    titleEl.textContent = isCopy
      ? (extension === 'start' ? 'Начало копии записано' : extension === 'end' ? 'Конец копии записан' : 'Участок копии записан')
      : (extension === 'start' ? 'Продление в начало записано'
        : extension === 'end' ? 'Продление в конец записано' : 'Изменение записано');
  }
  const applyBtn = document.getElementById('modify-apply') as HTMLButtonElement | null;
  if (applyBtn) applyBtn.textContent = isCopy ? 'Создать копию' : 'Применить изменение';
  const returnLabel = document.getElementById('modify-return-label');
  const select = document.getElementById('modify-return-stop') as HTMLSelectElement | null;
  if (extension) {
    returnLabel?.classList.add('hidden');
    select?.classList.add('hidden');
  } else {
    returnLabel?.classList.remove('hidden');
    select?.classList.remove('hidden');
    if (!select) return;
    select.textContent = '';
    for (let i = mod.startStopIndex + 1; i < groups.length; i++) {
      const id = groups[i].stopId;
      if (id === null) continue;
      const option = document.createElement('option');
      option.value = String(i);
      option.textContent = (i + 1) + '. ' + stopLabelForModify(id);
      select.appendChild(option);
    }
    if (select.options.length === 0) {
      setDriveStatus('После стартовой остановки нет остановок для возврата');
      return;
    }
    // По умолчанию — ближайшая к концу записанного пути остановка возврата.
    const endPoint = draft.path[draft.path.length - 1];
    let bestIdx = Number(select.options[0].value);
    let bestD = Infinity;
    for (const option of Array.from(select.options)) {
      const gi = Number(option.value);
      const stopId = groups[gi]?.stopId;
      const p = stopId !== null ? liveNodePoint(stopId) : null;
      if (!p) continue;
      const d = distanceMeters(endPoint, p);
      if (d < bestD) { bestD = d; bestIdx = gi; }
    }
    select.value = String(bestIdx);
  }
  drawRouteFace(document.getElementById('modify-finish-face') as HTMLCanvasElement | null, faceOverrideFromProps(relation, mod.props));
  const summary = document.getElementById('modify-finish-summary');
  if (summary) {
    summary.textContent = extension === 'start'
      ? 'Записано: way ' + draft.ways.length + ' · остановок в новом участке: ' + draft.stops.length
        + ' · до остановки «' + mod.startLabel + '» (продление в начало)'
      : extension === 'end'
        ? 'Записано: way ' + draft.ways.length + ' · остановок в новом участке: ' + draft.stops.length
          + ' · от остановки «' + mod.startLabel + '» (продление в конец)'
        : 'Записано: way ' + draft.ways.length + ' · остановок в новом участке: ' + draft.stops.length
          + ' · старт: ' + mod.startLabel;
    if (isCopy) summary.textContent += ' · будет создан новый маршрут, исходный не изменится';
  }
  const error = document.getElementById('modify-finish-error');
  if (error) error.textContent = '';
  document.getElementById('modify-finish-modal')?.classList.remove('hidden');
  drawModifyMinimap();
}
function routeTagsNameAfterModify(oldName: string, from: string, to: string): string {
  const colon = oldName.indexOf(': ');
  if (colon >= 0 && from && to) return oldName.slice(0, colon + 2) + from + ' → ' + to;
  return oldName;
}
interface ModifyCompareData {
  oldRelLines: LonLat[][];
  newRelLines: LonLat[][];
  removedLines: LonLat[][];
  addedLines: LonLat[][];
  oldStops: LonLat[];
  newStops: LonLat[];
}
let modifyCompareData: ModifyCompareData | null = null;
const modifyCompareView = { zoom: 1, panX: 0, panY: 0 };

/** Отрисовка схемы «было/стало» в размере контейнера (с учётом DPR), чтобы не была мелкой/мыльной. */
function drawModifyCompareCanvas(canvasId = 'modify-compare-canvas'): void {
  const compareData = modifyCompareData;
  const canvas = document.getElementById(canvasId) as HTMLCanvasElement | null;
  if (!compareData || !canvas) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(300, Math.round(rect.width || canvas.clientWidth || 900));
  const cssH = Math.max(220, Math.round(rect.height || canvas.clientHeight || 600));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.min(2800, Math.round(cssW * dpr));
  const H = Math.min(2000, Math.round(cssH * dpr));
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const k = Math.max(0.6, Math.min(W, H) / 600);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0d1522';
  ctx.fillRect(0, 0, W, H);
  const allPts = [...compareData.oldRelLines.flat(), ...compareData.newRelLines.flat(), ...compareData.removedLines.flat(), ...compareData.addedLines.flat()];
  let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
  for (const [lon, lat] of allPts) {
    minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
    minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
  }
  const pad = 28 * k;
  const baseScale = Math.min((W - pad * 2) / Math.max(1e-7, maxLon - minLon), (H - pad * 2) / Math.max(1e-7, maxLat - minLat));
  const ox = (W - (maxLon - minLon) * baseScale) / 2;
  const oy = (H - (maxLat - minLat) * baseScale) / 2;
  const v = modifyCompareView;
  const tx = (lon: number): number => (ox + (lon - minLon) * baseScale - W / 2) * v.zoom + W / 2 + v.panX;
  const ty = (lat: number): number => (H - oy - (lat - minLat) * baseScale - H / 2) * v.zoom + H / 2 + v.panY;
  const zoomLine = Math.max(1, Math.min(2.4, Math.sqrt(v.zoom)));
  const strokeLine = (coords: LonLat[], color: string, width: number): void => {
    if (coords.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width * k * zoomLine;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    coords.forEach((c, i) => { if (i === 0) ctx.moveTo(tx(c[0]), ty(c[1])); else ctx.lineTo(tx(c[0]), ty(c[1])); });
    ctx.stroke();
    ctx.restore();
  };
  for (const line of compareData.oldRelLines) strokeLine(line, '#3f6fb5', 4);
  for (const line of compareData.newRelLines) strokeLine(line, '#2f6f8f', 5);
  for (const line of compareData.removedLines) strokeLine(line, '#ff5d5d', 5);
  for (const line of compareData.addedLines) strokeLine(line, '#4ee08a', 5);
  for (const p of compareData.oldStops) {
    ctx.fillStyle = '#ffb347';
    ctx.beginPath(); ctx.arc(tx(p[0]), ty(p[1]), 4.5 * k * zoomLine, 0, Math.PI * 2); ctx.fill();
  }
  for (const p of compareData.newStops) {
    ctx.fillStyle = '#f3f7ff';
    ctx.strokeStyle = '#0d1522';
    ctx.lineWidth = 1.5 * k;
    ctx.beginPath(); ctx.arc(tx(p[0]), ty(p[1]), 3.7 * k * zoomLine, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
}

function nextTempCopyRelationId(): number {
  let min = 0;
  for (const id of data.relations.keys()) if (id < min) min = id;
  return min - 1;
}

/** Теги новой копии маршрута: старые теги + выбранные в мастере/окне свойства. */
function buildCopyTags(relation: OsmRelation, props: RoutePropEdits | undefined): Record<string, string> {
  const tags = { ...relation.tags };
  applyRoutePropEdits(tags, relation, props);
  if (props) {
    const ref = props.ref.trim();
    if (ref) tags.ref = ref;
    else delete tags.ref;
    if (props.kind === 'ebus') {
      tags.route = 'bus';
      tags.electric_bus = 'yes';
      tags['electric_bus:type'] = props.ebusType || tags['electric_bus:type'] || 'OC';
    } else {
      tags.route = props.kind;
      delete tags.electric_bus;
      delete tags['electric_bus:type'];
    }
    if (props.roundtrip) tags.roundtrip = 'yes';
    else delete tags.roundtrip;
    const name = tags.name ?? '';
    if (name.includes(': ')) {
      tags.name = ROUTE_PROP_KIND_LABELS[props.kind] + (ref ? ' ' + ref : '') + name.slice(name.indexOf(': '));
    } else if (!name && ref) {
      tags.name = defaultRouteName({
        ref,
        name: '',
        from: tags.from ?? '',
        to: tags.to ?? '',
        route: tags.route,
        operator: '',
        network: '',
        tags: { roundtrip: tags.roundtrip ?? '' },
      }, routeNameLanguage());
    }
  }
  return tags;
}

function routeStopPoints(relation: OsmRelation): LonLat[] {
  const out: LonLat[] = [];
  for (const member of relation.members) {
    if (member.type !== 'node' || !isStopRole(member.role)) continue;
    const point = liveNodePoint(member.ref);
    if (point) out.push(point);
  }
  return out;
}

/** Экран результата копии: схема исходного маршрута и новой копии + экспорт/загрузка. */
function showRouteCopyCompareModal(original: OsmRelation, created: OsmRelation, oldData: OsmData): void {
  const compareModal = document.getElementById('modify-compare-modal');
  if (!compareModal) return;
  const title = document.getElementById('modify-compare-title');
  if (title) title.textContent = 'Новый маршрут на базе существующего';
  drawRouteFace(document.getElementById('modify-compare-face') as HTMLCanvasElement | null, faceOverrideFromProps(created, undefined));
  modifyCompareData = {
    oldRelLines: routeLines(original, oldData),
    newRelLines: routeLines(created, data),
    removedLines: [],
    addedLines: [],
    oldStops: routeStopPoints(original),
    newStops: routeStopPoints(created),
  };
  modifyCompareView.zoom = 1;
  modifyCompareView.panX = 0;
  modifyCompareView.panY = 0;
  const legend = document.getElementById('modify-compare-legend');
  if (legend) {
    legend.innerHTML = '<span><i style="background:#3f6fb5"></i>исходный маршрут</span><span><i style="background:#2f6f8f"></i>новая копия</span><span>● остановки (без названий)</span><span style="opacity:.65">колесо мыши — масштаб · перетаскивание — сдвиг · двойной клик — сброс</span>';
  }
  const summary = document.getElementById('modify-compare-summary');
  if (summary) {
    const createdLabel = String(created.tags.name || created.tags.ref || ('#' + created.id)).trim();
    const originalLabel = String(original.tags.name || original.tags.ref || ('#' + original.id)).trim();
    summary.textContent = 'Создан новый маршрут: ' + createdLabel
      + (created.tags.from || created.tags.to ? ' · ' + (created.tags.from ?? '') + ' → ' + (created.tags.to ?? '') : '')
      + ' · на базе «' + originalLabel + '» (исходный маршрут не изменён)';
  }
  compareModal.classList.remove('hidden');
  requestAnimationFrame(() => drawModifyCompareCanvas());
}

/** Создать копию без изменения геометрии (кнопка «Создать копию» в окне копии). */
async function applyRouteCopyDirect(): Promise<void> {
  const ctx = routeCopy;
  if (!ctx) return;
  const relation = data.relations.get(ctx.relationId);
  if (!relation) return;
  const oldData = data;
  const workData: OsmData = {
    nodes: new Map(oldData.nodes),
    ways: new Map(oldData.ways),
    relations: new Map(oldData.relations),
  };
  const newRelation: OsmRelation = {
    ...relation,
    id: nextTempCopyRelationId(),
    version: 0,
    members: relation.members.map((member) => ({ ...member })),
    tags: buildCopyTags(relation, ctx.props),
  };
  queuePendingRouteXml(buildRouteModificationOsm(newRelation, workData, oldData, []), newRelation.id);
  fullRelations.add(newRelation.id);
  data.relations.set(newRelation.id, newRelation);
  locallyModifiedRelations.set(newRelation.id, newRelation);
  rememberLocalDataChanges(oldData, workData);
  if (!routeIds.includes(newRelation.id)) routeIds.push(newRelation.id);
  routeCopy = null;
  closeModifyModal();
  refreshGraph(false);
  render();
  updateRoutePanel();
  setDriveStatus('Создан новый маршрут-копия: ' + String(newRelation.tags.name || newRelation.tags.ref || '').trim());
  openEditResultWizard(newRelation.id, {
    oldRelation: relation,
    oldData,
    title: 'Новый маршрут-копия',
    copy: true,
  });
}

async function applyRouteModification(): Promise<void> {
  const mod = routeModification;
  if (!mod || !draft || draft.path.length < 2) return;
  const isCopy = !!mod.copy;
  const relation = data.relations.get(mod.relationId);
  if (!relation) return;
  const errorEl = document.getElementById('modify-finish-error');
  const applyBtn = document.getElementById('modify-apply') as HTMLButtonElement | null;
  if (applyBtn) applyBtn.disabled = true;
  if (errorEl) errorEl.textContent = '';
  try {
    const extension = mod.extension ?? null;
    const select = document.getElementById('modify-return-stop') as HTMLSelectElement | null;
    const groups = extractStopGroupsForModify(relation);
    let returnIdx: number;
    let returnNodeId: number | null = null;
    let returnPoint: LonLat | null = null;
    if (extension === 'end') {
      returnIdx = groups.length;
    } else if (extension === 'start') {
      returnIdx = 0;
    } else {
      returnIdx = Number(select?.value ?? '-1');
      if (!Number.isInteger(returnIdx) || returnIdx <= mod.startStopIndex || returnIdx >= groups.length) {
        throw new Error('Выберите остановку возврата после стартовой');
      }
      returnNodeId = groups[returnIdx].stopId;
      returnPoint = returnNodeId !== null ? liveNodePoint(returnNodeId) : null;
      if (returnNodeId === null || !returnPoint) throw new Error('Не найдена точка остановки возврата');
    }
    const modStartPoint = mod.startPoint;
    const oldData = data;
    const originalWayIds = relation.members.filter((m) => m.type === 'way' && !isPlatformMemberRole(m.role)).map((m) => m.ref);
    const firstStopIdForOrient = groups[0].stopId;
    const firstStopPointForOrient = firstStopIdForOrient !== null ? liveNodePoint(firstStopIdForOrient) : null;
    const originalEntries = orientedRouteWaysFromIds(originalWayIds, oldData, firstStopPointForOrient);
    const startProj = projectPointOnChain(originalEntries, modStartPoint);
    if (!startProj) throw new Error('Не удалось привязаться к линии маршрута');
    let returnProj: { distance: number; wayId: number } | null = null;
    if (!extension) {
      returnProj = projectPointOnChain(originalEntries, returnPoint!);
      if (!returnProj) throw new Error('Не удалось привязаться к линии маршрута');
      if (returnProj.distance <= startProj.distance + 0.5) {
        throw new Error('Остановка возврата должна быть дальше по маршруту');
      }
    }
    const requests: SplitRequest[] = [];
    const addCut = (wayId: number, point: LonLat, nodeId: number): void => {
      const way = oldData.ways.get(wayId);
      const node = oldData.nodes.get(nodeId);
      if (!way || !node) return;
      if (requests.some((r) => r.wayId === wayId && r.cutNode?.id === node.id)) return;
      if (cutNeeded(way, oldData, point)) {
        requests.push({ wayId, point, end: 'way', cutNode: { id: node.id, lon: point[0], lat: point[1], version: node.version, tags: node.tags } });
      }
    };
    addCut(startProj.wayId, modStartPoint, mod.startNodeId);
    if (!extension && returnProj && returnPoint && returnNodeId !== null) {
      addCut(returnProj.wayId, returnPoint, returnNodeId);
    }
    const draftPath = draft.path;
    const draftEndPoint = draftPath[draftPath.length - 1];
    const draftEntriesRaw = orientedRouteWaysAlongPath(draft.ways, oldData, draftPath);
    // В списке draft.ways может остаться way, по которому автобус фактически не проехал
    // (стартовое ребро у перекрёстка). Оставляем только реально покрытые записанным путём.
    const draftEntriesCovered = draftEntriesRaw.filter((entry) => wayCoverageByPath(entry.coords, draftPath).covered >= 4);
    const draftEntries0 = draftEntriesCovered.length > 0 ? draftEntriesCovered : draftEntriesRaw;
    let overshoot = false;
    let rejoinPoint: LonLat | null = null;
    if (!extension) {
      const draftProjT0 = projectPointOnChainDetailed(draftEntries0, returnPoint!);
      // Переехали остановку возврата: точка возврата лежит внутри записанного пути (а не в его конце).
      // Считаем по реальному draft.path, а не по полной геометрии way (way может продолжаться за точкой остановки).
      const pathProjT = projectPointOnPathDetailed(draftPath, returnPoint!);
      overshoot = !!pathProjT
        && pathProjT.distance <= 30
        && pathProjT.s < pathProjT.total - 0.5
        && distanceMeters(returnPoint!, draftEndPoint) > 0.5;
      if (overshoot && draftProjT0) addCut(draftProjT0.wayId, returnPoint!, returnNodeId!);
      // При переезде T записанный хвост сохраняем; ищем, куда он возвращается на старую линию,
      // чтобы продолжить старый маршрут именно с этой точки (а не отбрасывать хвост).
      if (overshoot) {
        const oldEndProj = projectPointOnChainDetailed(originalEntries, draftEndPoint);
        if (oldEndProj && oldEndProj.dist <= 35 && oldEndProj.distance > returnProj!.distance + 0.5) {
          const rp: LonLat = oldEndProj.nearest;
          rejoinPoint = rp;
          const rejoinWay = oldData.ways.get(oldEndProj.wayId);
          if (rejoinWay && cutNeeded(rejoinWay, oldData, rp)) {
            if (!requests.some((r) => r.wayId === oldEndProj.wayId && distanceMeters(r.point, rp) < 1)) {
              requests.push({ wayId: oldEndProj.wayId, point: rp, end: 'way' });
            }
          }
        }
      }
    }
    // Way черновика, использованные частично (старт/финиш записи в середине way,
    // поворот с way на середине) — режем по тем же правилам, что и при экспорте нового маршрута.
    for (const req of splitRequestsForDraft(draft)) {
      if (requests.some((r) => r.wayId === req.wayId && distanceMeters(r.point, req.point) < 2)) continue;
      requests.push(req);
    }
    let plan: SplitPlan | null = null;
    if (requests.length > 0) {
      const built = await buildSplitPlan(requests, oldData, splitLoader);
      if (isSplitFailure(built)) throw new Error('Резка граничных way: ' + built.error);
      plan = built;
    }
    const workData: OsmData = plan
      ? plan.data
      : { nodes: new Map(oldData.nodes), ways: new Map(oldData.ways), relations: new Map(oldData.relations) };
    // Цепочка старого маршрута: куски разрезанных way встают в направлении движения маршрута.
    const chainEntries: RouteWayChainEntry[] = [];
    let chainTotal = 0;
    // Повторное прохождение того же way (A→B→A) сохраняем: не схлопываем повторы.
    for (const origEntry of originalEntries) {
      const rawWay = oldData.ways.get(origEntry.id);
      const rawCoords = rawWay ? wayCoords(rawWay, oldData) : [];
      const reversedFlag = rawCoords.length > 1
        && distanceMeters(origEntry.coords[0], rawCoords[0]) > distanceMeters(origEntry.coords[0], rawCoords[rawCoords.length - 1]);
      const parts = plan?.replacements.get(origEntry.id) ?? [origEntry.id];
      const orderedParts = reversedFlag ? [...parts].reverse() : parts;
      for (const partId of orderedParts) {
        const partWay = workData.ways.get(partId);
        if (!partWay) continue;
        let coords = wayCoords(partWay, workData);
        if (coords.length < 2) continue;
        if (reversedFlag) coords = [...coords].reverse();
        if (chainEntries.length > 0) {
          const prevEnd = chainEntries[chainEntries.length - 1].coords[chainEntries[chainEntries.length - 1].coords.length - 1];
          const dStart = distanceMeters(prevEnd, coords[0]);
          const dEnd = distanceMeters(prevEnd, coords[coords.length - 1]);
          if (dEnd < dStart) coords = [...coords].reverse();
        }
        let len = 0;
        for (let i = 1; i < coords.length; i++) len += distanceMeters(coords[i - 1], coords[i]);
        chainEntries.push({ id: partId, coords, start: chainTotal, end: chainTotal + len });
        chainTotal += len;
      }
    }
    const startChain = projectPointOnChain(chainEntries, modStartPoint);
    if (!startChain) throw new Error('Не удалось построить участок замены');
    let returnChain: { distance: number; wayId: number } | null = null;
    if (!extension) {
      returnChain = projectPointOnChain(chainEntries, returnPoint!);
      if (!returnChain || returnChain.distance <= startChain.distance + 0.5) {
        throw new Error('Не удалось построить участок замены');
      }
    }
    // Если меняем маршрут с самой первой остановки, перед ней нет старых way маршрута:
    // даже если в сломанном отношении перед стартом стояли лишние/закольцованные way
    // (например, 970910828/85479315 у маршрута 33), они должны уйти из маршрута.
    // При продлении в начало перед новой частью старых way тоже нет.
    const prefixWays = extension === 'start' || mod.startStopIndex === 0
      ? []
      : chainEntries.filter((entry) => entry.end <= startChain.distance + 1).map((entry) => entry.id);
    const rejoinChain = rejoinPoint ? projectPointOnChainDetailed(chainEntries, rejoinPoint) : null;
    let suffixWays: number[];
    if (extension === 'end') {
      // Продление в конец: старые way после последней остановки не сохраняем.
      suffixWays = [];
    } else if (extension === 'start') {
      // Продление в начало: сохраняем старый маршрут от первой остановки до конца.
      suffixWays = chainEntries.filter((entry) => entry.end > startChain.distance + 0.5).map((entry) => entry.id);
    } else {
      const suffixStartDist = overshoot && rejoinChain && rejoinChain.distance > returnChain!.distance + 0.5
        ? rejoinChain.distance
        : returnChain!.distance;
      suffixWays = chainEntries.filter((entry) => entry.start >= suffixStartDist - 1).map((entry) => entry.id);
    }
    const newWays: number[] = [];
    const addWay = (id: number | null): void => {
      // Повтор way в отношении допустим (например, разворот и движение обратно по той же улице).
      if (id === null || !workData.ways.has(id)) return;
      newWays.push(id);
    };
    prefixWays.forEach(addWay);
    // Если запись началась не точно на линии старой остановки (соседняя полоса/смещение),
    // дорисовываем короткий соединитель от остановки к началу записанного участка.
    if (extension !== 'start' && draft.path.length > 0 && distanceMeters(modStartPoint, draft.path[0]) > 1.0) {
      const startConnector = createPathWay(workData, [modStartPoint, draft.path[0]], null, null);
      if (startConnector !== null) addWay(startConnector);
    }

    // Ways черновика с учётом разрезов граничных way и направления движения.
    const expandedDraftIds: number[] = [];
    // Если маршрут дважды проезжает одну и ту же улицу (A→B→A или туда-обратно),
    // сохраняем обе записи way в relation, а не только первую.
    draftEntries0.forEach((entry, entryIndex) => {
      const raw = oldData.ways.get(entry.id);
      if (!raw) return;
      const rawCoords = wayCoords(raw, oldData);
      const reversed = rawCoords.length > 1
        && distanceMeters(entry.coords[0], rawCoords[0]) > distanceMeters(entry.coords[0], rawCoords[rawCoords.length - 1]);
      const parts = plan?.replacements.get(entry.id) ?? [entry.id];
      const ordered = reversed ? [...parts].reverse() : parts;
      for (const part of ordered) {
        const partWay = workData.ways.get(part);
        if (!partWay) continue;
        const partCoords = wayCoords(partWay, workData);
        if (partCoords.length < 2) continue;
        // Отсекаем куски разрезанного way, которых нет в записанном пути (до старта / после
        // возврата / непроеханные куски при разрывном использовании той же улицы).
        const coverage = wayCoverageByPath(partCoords, draftPath, 2);
        if (coverage.length > 0 && coverage.covered < coverage.length * 0.5) continue;
        expandedDraftIds.push(part);
      }
    });
    const draftEntries = orientedRouteWaysAlongPath(expandedDraftIds, workData, draft.path);
    let keptDraftStops = draft.stops.slice();
    if (extension === 'start') {
      // Продление в начало: записанный путь от новой стартовой точки до первой остановки маршрута.
      for (const entry of draftEntries) addWay(entry.id);
      const lastDraftEntry = draftEntries.length ? draftEntries[draftEntries.length - 1] : null;
      const connectorStart = lastDraftEntry
        ? lastDraftEntry.coords[lastDraftEntry.coords.length - 1]
        : draftEndPoint;
      if (distanceMeters(connectorStart, modStartPoint) > 1.0) {
        const connector = createPathWay(workData, [connectorStart, modStartPoint], mod.startNodeId, lastDraftEntry ? lastDraftEntry.id : null);
        if (connector !== null) addWay(connector);
      }
    } else if (extension === 'end') {
      // Продление в конец: старый маршрут до последней остановки + записанный новый хвост.
      for (const entry of draftEntries) addWay(entry.id);
    } else if (overshoot) {
      // Переехали остановку возврата: записанный хвост после неё сохраняем целиком.
      // Все остановки, которые пользователь явно включил в черновике, тоже сохраняем.
      for (const entry of draftEntries) addWay(entry.id);
      keptDraftStops = draft.stops.slice();
    } else {
      // Не доехали до остановки возврата: автоматически дорисовываем до неё.
      for (const entry of draftEntries) addWay(entry.id);
      const lastDraftEntry = draftEntries.length ? draftEntries[draftEntries.length - 1] : null;
      const connectorStart = lastDraftEntry
        ? lastDraftEntry.coords[lastDraftEntry.coords.length - 1]
        : draftEndPoint;
      const oldEnd = projectPointOnChainDetailed(chainEntries, connectorStart);
      const prevDraftWay = lastDraftEntry ? lastDraftEntry.id : null;
      let extCoords: LonLat[];
      if (oldEnd && oldEnd.dist <= 35 && oldEnd.distance > startChain.distance - 1 && oldEnd.distance < returnChain!.distance - 0.5) {
        extCoords = [connectorStart, ...coordsAlongChain(chainEntries, oldEnd.distance, returnChain!.distance, oldEnd.nearest, returnPoint!)];
      } else {
        extCoords = [connectorStart, returnPoint!];
      }
      const connector = createPathWay(workData, extCoords, returnNodeId!, prevDraftWay);
      if (connector !== null) addWay(connector);
    }
    if (!extension && overshoot) {
      const lastDraftEntry = draftEntries.length ? draftEntries[draftEntries.length - 1] : null;
      const tailEnd = lastDraftEntry ? lastDraftEntry.coords[lastDraftEntry.coords.length - 1] : draftEndPoint;
      const targetPoint = rejoinChain ? rejoinChain.nearest : returnPoint!;
      const targetNodeId = rejoinChain ? null : returnNodeId!;
      if (distanceMeters(tailEnd, targetPoint) > 1.0) {
        const connector = createPathWay(workData, [tailEnd, targetPoint], targetNodeId, lastDraftEntry ? lastDraftEntry.id : null);
        if (connector !== null) addWay(connector);
      }
    }
    suffixWays.forEach(addWay);

    // Схлопываем избыточные разрезы: если маршрут в итоге использует все куски
    // исходного way подряд, возвращаем исходный way целиком (меньше правок в OSM
    // и в других маршрутах, использующих эту улицу).
    const collapsedSet = new Set<number>();
    const collapsedPiecesMap = new Map<number, number[]>();
    if (plan) {
      for (const [origId, pieces] of plan.replacements) {
        if (pieces.length < 2 || !oldData.ways.has(origId)) continue;
        const findSeq = (seq: number[]): number => {
          for (let i = 0; i + seq.length <= newWays.length; i++) {
            if (seq.every((p, k) => newWays[i + k] === p)) return i;
          }
          return -1;
        };
        let seq = pieces;
        let idx = findSeq(seq);
        if (idx < 0) { seq = [...pieces].reverse(); idx = findSeq(seq); }
        if (idx < 0) continue;
        newWays.splice(idx, seq.length, origId);
        collapsedSet.add(origId);
        collapsedPiecesMap.set(origId, pieces);
      }
      for (const origId of collapsedSet) {
        const origWay = oldData.ways.get(origId);
        if (origWay) workData.ways.set(origId, origWay);
        for (const pieceId of collapsedPiecesMap.get(origId) ?? []) {
          if (pieceId !== origId && workData.ways.has(pieceId) && !newWays.includes(pieceId)) {
            workData.ways.delete(pieceId);
          }
        }
      }
    }
    // Переписанные чужие отношения: возвращаем схлопнутые way обратно в исходный id,
    // а отношения, которые после этого не изменились, вообще не трогаем.
    const keptCutPieces = new Set<number>();
    if (plan) {
      for (const [origId, pieces] of plan.replacements) {
        if (collapsedSet.has(origId)) continue;
        for (const p of pieces) keptCutPieces.add(p);
      }
    }
    const otherRelationsFinal: OsmRelation[] = [];
    if (plan) {
      for (const rel of plan.relations) {
        if (!isCopy && rel.id === relation.id) continue;
        let relMembers = rel.members.slice();
        if (collapsedPiecesMap.size > 0) {
          const out: OsmMember[] = [];
          let mi = 0;
          while (mi < relMembers.length) {
            const mem = relMembers[mi];
            let collapsedOrig: number | null = null;
            if (mem.type === 'way') {
              for (const [origId, pieces] of collapsedPiecesMap) {
                if (pieces.includes(mem.ref)) { collapsedOrig = origId; break; }
              }
            }
            if (collapsedOrig !== null) {
              const pieceSet = new Set(collapsedPiecesMap.get(collapsedOrig)!);
              const role = mem.role;
              let mj = mi + 1;
              while (mj < relMembers.length && relMembers[mj].type === 'way'
                && relMembers[mj].role === role && pieceSet.has(relMembers[mj].ref)) mj++;
              out.push({ type: 'way', ref: collapsedOrig, role });
              mi = mj;
              continue;
            }
            out.push(mem);
            mi++;
          }
          relMembers = out;
        }
        const before = oldData.relations.get(rel.id);
        const changed = before
          ? before.members.length !== relMembers.length
            || before.members.some((bm, idx) => bm.type !== relMembers[idx].type || bm.ref !== relMembers[idx].ref || bm.role !== relMembers[idx].role)
            || JSON.stringify(before.tags) !== JSON.stringify(rel.tags)
          : relMembers.some((mem) => mem.type === 'way' && keptCutPieces.has(mem.ref));
        if (!changed) continue;
        otherRelationsFinal.push({ ...rel, members: relMembers });
      }
    }

    // Остановки и платформы: сохраняем старые (кроме заменяемого участка) и вставляем новые.
    const prefixEndIndex = extension === 'start' ? -1 : extension === 'end' ? groups.length - 1 : mod.startStopIndex;
    const suffixStartIndex = extension === 'start' ? 0 : extension === 'end' ? groups.length : returnIdx;
    const skipIds = new Set<number>();
    for (let gi = 0; gi <= prefixEndIndex; gi++) {
      if (groups[gi].stopId !== null) skipIds.add(groups[gi].stopId!);
      for (const platform of groups[gi].platforms) skipIds.add(platform.ref);
    }
    for (let gi = suffixStartIndex; gi < groups.length; gi++) {
      if (groups[gi].stopId !== null) skipIds.add(groups[gi].stopId!);
      for (const platform of groups[gi].platforms) skipIds.add(platform.ref);
    }
    const members: OsmMember[] = [];
    const pushGroup = (group: { stop: OsmMember | null; platforms: OsmMember[] }): void => {
      if (group.stop) members.push({ ...group.stop });
      for (const platform of group.platforms) members.push({ ...platform });
    };
    for (let i = 0; i <= prefixEndIndex; i++) pushGroup(groups[i]);
    for (const stop of orderRouteStops(keptDraftStops)) {
      const isPlatform = (stop.role ?? 'stop') === 'platform';
      if (isPlatform) {
        const ref = stop.platform ?? { type: 'node' as const, id: stop.stopId };
        if (!skipIds.has(ref.id)) members.push({ type: ref.type, ref: ref.id, role: 'platform' });
        continue;
      }
      if (skipIds.has(stop.stopId)) continue;
      members.push({ type: 'node', ref: stop.stopId, role: 'stop' });
      if (stop.platform && !skipIds.has(stop.platform.id)) {
        members.push({ type: stop.platform.type, ref: stop.platform.id, role: 'platform' });
      }
    }
    for (let i = suffixStartIndex; i < groups.length; i++) pushGroup(groups[i]);
    for (const id of newWays) members.push({ type: 'way', ref: id, role: '' });

    // Удаляем новые узлы, созданные только для схлопнутых разрезов.
    if (plan && collapsedSet.size > 0) {
      const usedNodeIds = new Set<number>();
      for (const way of workData.ways.values()) for (const nodeId of way.nodes) usedNodeIds.add(nodeId);
      for (const mem of members) if (mem.type === 'node') usedNodeIds.add(mem.ref);
      for (const cut of plan.cuts) {
        if (!collapsedSet.has(cut.originalWayId)) continue;
        if (cut.node && !oldData.nodes.has(cut.node.id) && !usedNodeIds.has(cut.node.id)) {
          workData.nodes.delete(cut.node.id);
        }
      }
    }

    const tags = isCopy
      ? buildCopyTags(relation, mod.props)
      : { ...relation.tags };
    if (!isCopy) applyRoutePropEdits(tags, relation, mod.props);
    const stopMembersFinal = members.filter((mem) => mem.type === 'node' && isStopRole(mem.role));
    const stopLabelByIdFinal = (id: number): string => {
      const created = createdStops.find((item) => item.tempId === id);
      if (created) return created.tags?.name?.trim() || created.name;
      const nodeTags = liveTagsFor('node', id) ?? data.nodes.get(id)?.tags;
      return nodeTags?.name?.trim() || stopLabelForModify(id);
    };
    const firstLabel = stopMembersFinal.length ? stopLabelByIdFinal(stopMembersFinal[0].ref) : '';
    const lastLabel = stopMembersFinal.length ? stopLabelByIdFinal(stopMembersFinal[stopMembersFinal.length - 1].ref) : '';
    if (firstLabel) tags.from = firstLabel;
    if (lastLabel) tags.to = lastLabel;
    tags.name = routeTagsNameAfterModify(tags.name ?? '', tags.from ?? '', tags.to ?? '');
    const newRelation: OsmRelation = isCopy
      ? { ...relation, id: nextTempCopyRelationId(), version: 0, members, tags }
      : { ...relation, members, tags };

    // Сравнение «было / стало» собираем до подмены данных.
    const oldStops = groups.map((g) => g.stopId).filter((id): id is number => id !== null)
      .map((id) => liveNodePoint(id)).filter((p): p is LonLat => !!p);
    const newStopIds = members.filter((mem) => mem.type === 'node' && isStopRole(mem.role)).map((mem) => mem.ref);
    const newStops = newStopIds.map((id) => liveNodePoint(id)).filter((p): p is LonLat => !!p);

    // Автосозданные остановки вставляем узлами в их дорожные way, чтобы в JOSM они были привязаны к дороге.
    const createdInRoute = members
      .filter((mem) => mem.type === 'node')
      .map((mem) => createdStops.find((item) => item.tempId === mem.ref))
      .filter((item): item is CreatedStop => !!item);
    if (createdInRoute.length > 0) attachCreatedStopsToWays(workData, createdInRoute);
    queuePendingRouteXml(buildRouteModificationOsm(newRelation, workData, oldData, otherRelationsFinal), newRelation.id);
    if (newRelation.id < 0) fullRelations.add(newRelation.id);
    // Сохраняем в локальных данных и переписанные при резке чужие отношения,
    // чтобы повторное изменение без перезагрузки работало с актуальной картиной.
    for (const other of otherRelationsFinal) {
      if (other.id !== newRelation.id) {
        workData.relations.set(other.id, other);
        locallyModifiedRelations.set(other.id, other);
      }
    }
    data = workData;
    rememberLocalDataChanges(oldData, workData);
    data.relations.set(newRelation.id, newRelation);
    locallyModifiedRelations.set(newRelation.id, newRelation);
    if (isCopy) {
      if (!routeIds.includes(newRelation.id)) routeIds.push(newRelation.id);
    }
    routeCopy = null;

    // Закрываем режим изменения и чистим черновик.
    document.getElementById('modify-finish-modal')?.classList.add('hidden');
    document.getElementById('modify-minimap')?.classList.add('hidden');
    routeModification = null;
    draft = null;
    updateDraftLine([]);
    updateStart(map, null);
    setStart(null);
    startPoint = null;
    startLabel = 'старт';
    refreshGraph(true);
    render();
    updateRoutePanel();

    // Итоговый мастер: остановки (вход/выход) → теги → сравнение «было/стало».
    const oldRelLines = routeLines(relation, oldData);
    const newRelLines = routeLines(newRelation, data);
    const newWaySet = new Set(newWays);
    const oldPieceIds = new Set<number>(originalWayIds);
    for (const id of originalWayIds) {
      for (const part of plan?.replacements.get(id) ?? []) oldPieceIds.add(part);
    }
    const removedLines: LonLat[][] = [];
    for (const id of originalWayIds) {
      if (collapsedSet.has(id)) continue;
      const parts = plan?.replacements.get(id) ?? [id];
      for (const part of parts) {
        if (newWaySet.has(part)) continue;
        const w = data.ways.get(part) ?? oldData.ways.get(part);
        if (!w) continue;
        const src = data.ways.has(part) ? data : oldData;
        const line = wayCoords(w, src);
        if (line.length > 1) removedLines.push(line);
      }
    }
    const addedLines = newRelation.members
      .filter((mem) => mem.type === 'way' && !isPlatformMemberRole(mem.role) && !oldPieceIds.has(mem.ref))
      .map((mem) => data.ways.get(mem.ref)).filter((w): w is OsmWay => !!w)
      .map((w) => wayCoords(w, data)).filter((line) => line.length > 1);
    openEditResultWizard(newRelation.id, {
      oldRelation: relation,
      oldData,
      title: isCopy ? 'Новый маршрут-копия' : 'Маршрут изменён',
      copy: isCopy,
      compareData: { oldRelLines, newRelLines, removedLines, addedLines, oldStops, newStops },
    });
  } catch (error) {
    if (errorEl) errorEl.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    if (applyBtn) applyBtn.disabled = false;
  }
}

async function applyRouteTrim(mode: 'start' | 'finish'): Promise<void> {
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  const copyInfo = routeCopy;
  const modalProps = readModifyProps();
  const propEdits: RoutePropEdits = copyInfo
    ? { ...modalProps, ...(copyInfo.ebusType ? { ebusType: copyInfo.ebusType } : {}) }
    : modalProps;
  const errorEl = document.getElementById('modify-error');
  if (errorEl) errorEl.textContent = '';
  if (driving || routeModification) {
    if (errorEl) errorEl.textContent = modificationBlockReason(group) || 'Сейчас идёт другое действие';
    return;
  }
  const relation = data.relations.get(group.relation.id);
  if (!relation) return;
  const groups = extractStopGroupsForModify(relation);
  const trimSelect = document.getElementById('modify-trim-stop') as HTMLSelectElement | null;
  const idx = Number(trimSelect?.value ?? '-1');
  if (!Number.isInteger(idx) || idx < 0 || idx >= groups.length) return;
  const stopGroupIndices = groups.map((item, gi) => (item.stopId !== null ? gi : -1)).filter((gi) => gi >= 0);
  if (mode === 'start' && idx === stopGroupIndices[0]) {
    if (errorEl) errorEl.textContent = 'Маршрут уже начинается с этой остановки';
    return;
  }
  if (mode === 'finish' && idx === stopGroupIndices[stopGroupIndices.length - 1]) {
    if (errorEl) errorEl.textContent = 'Маршрут уже заканчивается на этой остановке';
    return;
  }
  const stopId = groups[idx].stopId;
  const stopPoint = stopId !== null ? liveNodePoint(stopId) : null;
  if (stopId === null || !stopPoint) {
    if (errorEl) errorEl.textContent = 'Не найдена точка остановки';
    return;
  }
  try {
    const oldData = data;
    const originalWayIds = relation.members
      .filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role))
      .map((member) => member.ref);
    const firstStopGroup = groups.find((g) => g.stopId !== null);
    const firstStopId = firstStopGroup?.stopId ?? null;
    const firstStopPoint = firstStopId !== null ? liveNodePoint(firstStopId) : null;
    const originalEntries = orientedRouteWaysFromIds(originalWayIds, oldData, firstStopPoint);
    const targetProj = projectPointOnChainDetailed(originalEntries, stopPoint);
    if (!targetProj || targetProj.dist > 35) {
      throw new Error('Остановка далеко от линии маршрута — обрезка невозможна');
    }
    const requests: SplitRequest[] = [];
    const way = oldData.ways.get(targetProj.wayId);
    const node = oldData.nodes.get(stopId);
    if (way && node && cutNeeded(way, oldData, stopPoint)) {
      requests.push({
        wayId: targetProj.wayId,
        point: stopPoint,
        end: 'way',
        cutNode: { id: node.id, lon: stopPoint[0], lat: stopPoint[1], version: node.version, tags: node.tags },
      });
    }
    let plan: SplitPlan | null = null;
    if (requests.length > 0) {
      const built = await buildSplitPlan(requests, oldData, splitLoader);
      if (isSplitFailure(built)) throw new Error('Резка граничного way: ' + built.error);
      plan = built;
    }
    const workData: OsmData = plan
      ? plan.data
      : { nodes: new Map(oldData.nodes), ways: new Map(oldData.ways), relations: new Map(oldData.relations) };
    const chainEntries: RouteWayChainEntry[] = [];
    let chainTotal = 0;
    const seen = new Set<number>();
    for (const origEntry of originalEntries) {
      const rawWay = oldData.ways.get(origEntry.id);
      const rawCoords = rawWay ? wayCoords(rawWay, oldData) : [];
      const reversedFlag = rawCoords.length > 1
        && distanceMeters(origEntry.coords[0], rawCoords[0]) > distanceMeters(origEntry.coords[0], rawCoords[rawCoords.length - 1]);
      const parts = plan?.replacements.get(origEntry.id) ?? [origEntry.id];
      const orderedParts = reversedFlag ? [...parts].reverse() : parts;
      for (const partId of orderedParts) {
        if (seen.has(partId)) continue;
        const partWay = workData.ways.get(partId);
        if (!partWay) continue;
        let coords = wayCoords(partWay, workData);
        if (coords.length < 2) continue;
        if (reversedFlag) coords = [...coords].reverse();
        if (chainEntries.length > 0) {
          const prevEnd = chainEntries[chainEntries.length - 1].coords[chainEntries[chainEntries.length - 1].coords.length - 1];
          if (distanceMeters(prevEnd, coords[coords.length - 1]) < distanceMeters(prevEnd, coords[0])) {
            coords = [...coords].reverse();
          }
        }
        let len = 0;
        for (let i = 1; i < coords.length; i++) len += distanceMeters(coords[i - 1], coords[i]);
        chainEntries.push({ id: partId, coords, start: chainTotal, end: chainTotal + len });
        chainTotal += len;
        seen.add(partId);
      }
    }
    const trimProj = projectPointOnChainDetailed(chainEntries, stopPoint);
    if (!trimProj) throw new Error('Не удалось привязаться к линии маршрута');
    const keptEntries = mode === 'start'
      ? chainEntries.filter((entry) => entry.start >= trimProj.distance - 1.0)
      : chainEntries.filter((entry) => entry.end <= trimProj.distance + 1.0);
    if (keptEntries.length === 0) throw new Error('После обрезки не осталось линии маршрута');
    const keptWayIds = keptEntries.map((entry) => entry.id);
    const members: OsmMember[] = [];
    const pushGroup = (groupItem: { stop: OsmMember | null; platforms: OsmMember[] }): void => {
      if (groupItem.stop) members.push({ ...groupItem.stop });
      for (const platform of groupItem.platforms) members.push({ ...platform });
    };
    if (mode === 'start') {
      for (let i = idx; i < groups.length; i++) pushGroup(groups[i]);
    } else {
      for (let i = 0; i <= idx; i++) pushGroup(groups[i]);
    }
    for (const wayId of keptWayIds) members.push({ type: 'way', ref: wayId, role: '' });
    const tags = copyInfo ? buildCopyTags(relation, propEdits) : { ...relation.tags };
    if (!copyInfo) applyRoutePropEdits(tags, relation, propEdits);
    const keptGroups = mode === 'start' ? groups.slice(idx) : groups.slice(0, idx + 1);
    const firstId = keptGroups.find((g) => g.stopId !== null)?.stopId ?? null;
    const lastId = [...keptGroups].reverse().find((g) => g.stopId !== null)?.stopId ?? null;
    const firstLabel = firstId !== null ? stopLabelForModify(firstId) : '';
    const lastLabel = lastId !== null ? stopLabelForModify(lastId) : '';
    if (firstLabel) tags.from = firstLabel;
    if (lastLabel) tags.to = lastLabel;
    tags.name = routeTagsNameAfterModify(tags.name ?? '', tags.from ?? '', tags.to ?? '');
    const newRelation: OsmRelation = copyInfo
      ? { ...relation, id: nextTempCopyRelationId(), version: 0, members, tags }
      : { ...relation, members, tags };
    const otherRelations: OsmRelation[] = [];
    if (plan) {
      for (const rel of plan.relations) {
        if (!copyInfo && rel.id === relation.id) continue;
        const before = oldData.relations.get(rel.id);
        const changed = before
          ? before.members.length !== rel.members.length
            || before.members.some((bm, i) => bm.type !== rel.members[i].type || bm.ref !== rel.members[i].ref || bm.role !== rel.members[i].role)
            || JSON.stringify(before.tags) !== JSON.stringify(rel.tags)
          : true;
        if (changed) otherRelations.push(rel);
      }
    }
    queuePendingRouteXml(buildRouteModificationOsm(newRelation, workData, oldData, otherRelations), newRelation.id);
    if (newRelation.id < 0) fullRelations.add(newRelation.id);
    for (const other of otherRelations) {
      workData.relations.set(other.id, other);
      locallyModifiedRelations.set(other.id, other);
    }
    data = workData;
    rememberLocalDataChanges(oldData, workData);
    data.relations.set(newRelation.id, newRelation);
    locallyModifiedRelations.set(newRelation.id, newRelation);
    if (copyInfo) {
      if (!routeIds.includes(newRelation.id)) routeIds.push(newRelation.id);
      routeCopy = null;
    }
    closeModifyModal();
    refreshGraph(true);
    render();
    updateRoutePanel();
    const label = stopLabelForModify(stopId);
    const message = copyInfo
      ? 'Создан новый маршрут-копия'
        + (mode === 'start' ? ' (начало с «' + label + '»)' : ' (конец на «' + label + '»)')
      : mode === 'start'
        ? 'Начало маршрута обрезано: теперь начинается с «' + label + '»'
        : 'Конец маршрута обрезан: теперь заканчивается на «' + label + '»';
    setStatus(message);
    setDriveStatus(message);
    openEditResultWizard(newRelation.id, {
      oldRelation: relation,
      oldData,
      title: copyInfo ? 'Новый маршрут-копия' : 'Маршрут обрезан',
      copy: !!copyInfo,
    });
  } catch (error) {
    if (errorEl) errorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function cancelModification(): void {
  document.getElementById('modify-finish-modal')?.classList.add('hidden');
  document.getElementById('modify-return-btn')?.classList.add('hidden');
  document.getElementById('modify-minimap')?.classList.add('hidden');
  const wasRedraw = !!routeRedraw;
  routeModification = null;
  routeCopy = null;
  routeRedraw = null;
  if (routeStopsEdit) {
    routeStopsEdit = null;
    map.getCanvas().style.cursor = '';
  }
  if (driving) stopDrive(wasRedraw ? 'Полная перерисовка отменена' : 'Изменение отменено');
  draft = null;
  draftSnapshot = null;
  newRouteKind = null;
  updateDraftLine([]);
  updateStart(map, null);
  setStart(null);
  startPoint = null;
  startLabel = 'старт';
  refreshGraph(true);
  render();
  updateRoutePanel();
  const msg = wasRedraw ? 'Полная перерисовка отменена — исходный маршрут не изменён' : 'Изменение маршрута отменено';
  setDriveStatus(msg);
  if (wasRedraw) setStatus(msg);
  scheduleLocalDraftSave();
}

function decodeXmlText(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
/** Названия маршрутов с несохранёнными изменениями/копиями (без учёта удалений). */
function pendingRouteEditNames(): string {
  const names: string[] = [];
  for (const part of pendingModifiedRouteXmlParts) {
    // Берём теги именно отношения маршрута, а не встреченных по пути дорог/остановок.
    const relBlock = /<relation\b[^>]*>([\s\S]*?)<\/relation>/.exec(part)?.[1] ?? part;
    const name = /<tag k="name" v="([^"]*)"/.exec(relBlock)?.[1];
    const ref = /<tag k="ref" v="([^"]*)"/.exec(relBlock)?.[1];
    if (name) names.push(decodeXmlText(name));
    else if (ref) names.push('№ ' + decodeXmlText(ref));
    else names.push('изменённый маршрут');
  }
  for (const [id, tags] of editedRelations) {
    if (deletedRelations.has(id)) continue;
    const rel = data.relations.get(id);
    const merged = { ...(rel?.tags ?? {}), ...tags };
    const isRoute = merged.type === 'route' || merged.type === 'route_master' || !!merged.route || !!merged.route_master;
    if (!isRoute) continue;
    names.push((merged.name || merged.ref || ('#' + id)).trim());
  }
  return [...new Set(names)].join(', ');
}
/** Названия маршрутов/мастеров, помеченных на удаление (но ещё не загруженных в OSM). */
function pendingDeletedRouteNames(): string {
  const names: string[] = [];
  for (const id of deletedRelations) {
    const rel = data.relations.get(id);
    if (!rel) continue;
    const isRoute = rel.tags.type === 'route' || rel.tags.type === 'route_master' || !!rel.tags.route || !!rel.tags.route_master;
    if (!isRoute) continue;
    names.push((rel.tags.name || rel.tags.ref || ('#' + id)).trim());
  }
  return [...new Set(names)].join(', ');
}
/** Названия маршрутов с несохранёнными (не загруженными в OSM) изменениями. */
function pendingRouteSaveNames(): string {
  return [pendingRouteEditNames(), pendingDeletedRouteNames()].filter(Boolean).join(', ');
}

/** Причина, по которой сейчас нельзя менять/выключать выбранный маршрут (пустая строка — можно). */
function modificationBlockReason(group: RouteGroup | null): string {
  if (!group || !isTransitGroup(group)) return 'Выберите маршрут общественного транспорта';
  if (driving) return 'Идёт вождение/запись — сначала завершите запись или удалите черновик';
  if (routeRedraw) {
    if (routeRedraw.relationId !== group.relation.id) {
      return 'Сейчас идёт полная перерисовка маршрута ' + routeRedraw.group.label + ' — завершите её или отмените';
    }
    return 'Идёт полная перерисовка этого маршрута — завершите её или отмените';
  }
  if (routeModification) {
    if (routeModification.relationId !== group.relation.id) {
      return 'Сейчас изменяется маршрут ' + routeModification.group.label + ' — сохраните изменение или отмените его';
    }
    return 'Изменение этого маршрута уже идёт — сохраните изменение (экспорт/загрузка) или отмените его';
  }
  if (routeCopy) {
    return 'Сейчас создаётся копия маршрута ' + routeCopy.group.label + ' — сохраните или отмените создание копии';
  }
  const pendingRoutes = pendingRouteSaveNames();
  if (pendingRoutes && pendingRouteEditsForOther(group.relation.id)) {
    return 'Сначала сохраните или отмените изменения: ' + pendingRoutes
      + ' — загрузите в OSM или экспортируйте .osm; после этого можно менять другой маршрут';
  }
  if (draft && (draft.ways.length > 0 || draft.stops.length > 0 || draft.path.length > 0)) {
    return 'Есть незавершённый черновик маршрута: он будет резать улицы при экспорте и может изменить другие маршруты — сначала завершите/сохраните черновик или удалите его';
  }
  return '';
}

/** Причина, по которой нельзя удалить маршрут (удаление нескольких маршрутов подряд разрешено). */
function routeDeleteBlockReason(group: RouteGroup | null): string {
  if (!group || !isTransitGroup(group)) return 'Выберите маршрут общественного транспорта';
  if (driving) return 'Идёт вождение/запись — сначала завершите запись или удалите черновик';
  if (routeRedraw) {
    return 'Сейчас идёт полная перерисовка маршрута ' + routeRedraw.group.label + ' — завершите её или отмените';
  }
  if (routeModification) {
    return 'Сейчас изменяется маршрут ' + routeModification.group.label
      + ' — сначала сохраните изменение (экспорт .osm / загрузка в OSM) или отмените его';
  }
  if (routeCopy) {
    return 'Сейчас создаётся копия маршрута ' + routeCopy.group.label
      + ' — сначала сохраните или отмените создание копии';
  }
  if (draft && (draft.ways.length > 0 || draft.stops.length > 0 || draft.path.length > 0)) {
    return 'Есть незавершённый черновик маршрута: он будет резать улицы при экспорте и может изменить другие маршруты — сначала завершите/сохраните черновик или удалите его';
  }
  const pendingEdits = pendingRouteEditNames();
  if (pendingEdits && pendingRouteEditConflictFor(group.relation.id)) {
    return 'Внесены несохранённые изменения/копия других маршрутов: ' + pendingEdits
      + ' — сначала сохраните их (экспорт .osm / загрузка в OSM) или отмените изменение;'
      + ' удалить или выключить можно только тот же самый несохранённый маршрут';
  }
  return '';
}

function updateRouteEditHint(reason: string): void {
  const hint = document.getElementById('route-edit-hint') as HTMLDivElement | null;
  if (!hint) return;
  hint.textContent = '';
  hint.classList.toggle('hidden', !reason);
  if (!reason) return;
  const text = document.createElement('span');
  text.textContent = '⚠ ' + reason;
  hint.appendChild(text);
  const actions = document.createElement('div');
  actions.className = 'route-edit-hint-actions';
  const addBtn = (label: string, title: string, action: () => void): void => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener('click', action);
    actions.appendChild(btn);
  };
  if (routeModification && !driving) {
    addBtn('Отменить изменение маршрута', 'Отменить текущее изменение маршрута', () => cancelModification());
  } else if (routeCopy) {
    addBtn('Отменить создание копии', 'Отменить создание копии маршрута', () => cancelModifyModal());
  } else if (!routeModification && !routeCopy) {
    if (pendingRouteSaveNames()) {
      addBtn('Экспорт .osm', 'Скачать накопленные изменения одним файлом .osm для JOSM', () => void exportAll());
      addBtn('⬆ В OSM', 'Загрузить изменения в OpenStreetMap (нужен вход через OSM)', () => void openUploadModal());
    }
    if (draft && (draft.ways.length > 0 || draft.stops.length > 0 || draft.path.length > 0)) {
      addBtn('Удалить черновик', 'Убрать черновик маршрута, чтобы он не резал улицы', () => deleteDraftFromRepair());
    }
  }
  if (actions.childElementCount > 0) hint.appendChild(actions);
}
function updateRoutePanel(): void {
  syncRouteTagsView();
  // Вело/пешие/конные маршруты видны на карте и выбираются кликом, но в список
  // маршрутов (и счётчик у заголовка) не попадают — только ОТ.
  const allGroups = visibleGroups();
  const transitOpts = allGroups.filter(isTransitGroup);
  const inView = groupsInView().filter(isTransitGroup);
  const selectedInView = selectedRouteKey;
  const query = routeSearchKey(routeQuery.trim());
  const queryCompact = routeSearchCompact(routeQuery);
  // При поиске ищем по всем загруженным маршрутам ОТ, даже если включён фильтр
  // «только видимые»: иначе номер маршрута за пределами экрана не находится.
  const source = query ? transitOpts : (routeFilterAll ? transitOpts : inView);
  const rankOf = (group: RouteGroup): number => {
    const ref = routeSearchKey(group.ref ?? '');
    const label = routeSearchKey(group.label ?? '');
    const refC = routeSearchCompact(group.ref ?? '');
    const labelC = routeSearchCompact(group.label ?? '');
    if (String(group.relation.id) === query) return 0;
    if (ref === query || label === query || refC === queryCompact || labelC === queryCompact) return 0;
    if (ref.startsWith(query) || label.startsWith(query) || refC.startsWith(queryCompact) || labelC.startsWith(queryCompact)) return 1;
    return 2;
  };
  const base = source.filter((group) => {
    if (!query) return true;
    return [group.label, group.name, group.ref, group.relation.tags.from, group.relation.tags.to, String(group.relation.id)]
      .some((value) => routeSearchKey(value ?? '').includes(query) || routeSearchCompact(value ?? '').includes(queryCompact));
  });
  base.sort((left, right) => {
    if (query) {
      const diff = rankOf(left) - rankOf(right);
      if (diff !== 0) return diff;
    }
    return routeCollator.compare(left.label || left.name, right.label || right.name);
  });
  const groups = base.slice();
  const selectedGroupItem = selectedRouteKey
    ? allGroups.find((group) => group.key === selectedRouteKey) ?? null
    : null;
  if (!query && selectedGroupItem && isTransitGroup(selectedGroupItem)
    && !groups.some((group) => group.key === selectedGroupItem.key)) {
    groups.unshift(selectedGroupItem);
  }
  if (selectedInView && !allGroups.some((group) => group.key === selectedRouteKey)) {
    selectedRouteKey = null;
    selectedRouteRelationId = null;
    routes3d.setSelected(null, false);
  }
  const list = document.getElementById('route-list') as HTMLDivElement;
  const count = document.getElementById('route-count') as HTMLSpanElement;
  count.textContent = String(groups.length);
  list.textContent = '';
  if (groups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'list-item muted';
    empty.textContent = 'Нет видимых маршрутов';
    list.appendChild(empty);
  }
  const pinsBar = document.getElementById('route-pins-bar');
  if (pinsBar) {
    const showPins = uiMode === 'view' && groups.length > 0;
    pinsBar.classList.toggle('hidden', !showPins);
    const info = document.getElementById('route-pins-info');
    if (info) {
      info.textContent = viewPinnedRoutes.size > 0
        ? 'На карте: ' + viewPinnedRoutes.size + ' / ' + groups.length + ' · клик добавляет/убирает'
        : 'Клик по маршруту — показать на карте (можно 2–3)';
    }
    const clearBtn = document.getElementById('route-pins-clear');
    if (clearBtn) clearBtn.classList.toggle('hidden', viewPinnedRoutes.size === 0);
  }
  for (const group of groups) {
    const row = document.createElement('div');
    const isOff = disabledRoutes.has(group.relation.id);
    const transitGroup = isTransitGroup(group);
    const oldScheme = transitGroup && isOldSchemeTransitRoute(group.relation);
    const circularRoute = transitGroup && isCircularRouteRelation(group.relation);
    if (transitGroup && !circularRoute) requestMasterStatus(group.relation.id);
    const noMasterKnown = transitGroup && !circularRoute
      && masterParents.has(group.relation.id) && !isRouteCoveredByMaster(group.relation.id);
    const geometryGaps = transitGroup && fullRelations.has(group.relation.id)
      ? routeGapsFor(group.relation)
      : [];
    const isBroken = geometryGaps.length > 0;
    const stopProblems = transitGroup ? routeStopProblemsForList(group.relation) : [];
    const hasStopProblems = stopProblems.length > 0;
    row.className = 'route-item' + (group.key === selectedRouteKey ? ' active' : '')
      + (uiMode === 'view' && viewPinnedRoutes.has(group.key) ? ' pinned' : '')
      + (noMasterKnown ? ' no-master' : '')
      + (isBroken ? ' broken-route' : '')
      + (oldScheme ? ' old-scheme-route' : '')
      + (hasStopProblems ? ' stop-issues-route' : '')
      + (isOff ? ' disabled' : '');
    row.dataset.key = group.key;
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.setProperty('--dot', group.color);
    const ref = document.createElement('span');
    ref.className = 'ref';
    ref.textContent = group.label;
    ref.title = group.label;
    const info = document.createElement('span');
    info.className = 'name';
    const nameRow = document.createElement('div');
    nameRow.className = 'route-name-row';
    const dir = document.createElement('div');
    dir.className = 'dir';
    const from = group.relation.tags.from ?? '';
    const to = group.relation.tags.to ?? '';
    const infoText = group.name
      + (!routeFilterAll && !inView.some((item) => item.key === group.key) ? ' · вне экрана' : '');
    if (oldScheme) {
      const oldIcon = document.createElement('span');
      oldIcon.className = 'warn-old-scheme';
      oldIcon.textContent = '⛔ ';
      oldIcon.title = 'Старый формат маршрута (не PTv2): нет public_transport:version=2 — выберите маршрут, чтобы конвертировать в PTv2, перерисовать или удалить';
      nameRow.appendChild(oldIcon);
    }
    if (hasStopProblems) {
      const stopIcon = document.createElement('span');
      stopIcon.className = 'warn-stops';
      stopIcon.textContent = '⚠ ';
      stopIcon.title = 'Проблемные остановки (' + stopProblems.length + '): '
        + stopProblems.map((item) => '#' + (item.index + 1) + ' '
          + (item.issue === 'only-platform' ? 'только платформа (нет stop_position)' : 'только место остановки (нет платформы)')).join('; ');
      nameRow.appendChild(stopIcon);
    }
    if (isBroken) {
      const brokenIcon = document.createElement('span');
      brokenIcon.className = 'warn-geometry';
      brokenIcon.textContent = '⚠ ';
      brokenIcon.title = 'Линия маршрута разорвана: ' + geometryGaps.map((gap) => Math.round(gap.meters) + ' м').join(', ');
      nameRow.appendChild(brokenIcon);
    }
    if (noMasterKnown) {
      const warn = document.createElement('span');
      warn.className = 'warn-master';
      warn.textContent = '⚠ ';
      warn.title = 'У маршрута нет route_master (для одиночного или кольцевого маршрута это нормально)';
      nameRow.appendChild(warn);
    }
    const nameText = document.createElement('span');
    nameText.className = 'route-name-text';
    nameText.textContent = infoText;
    nameRow.appendChild(nameText);
    info.appendChild(nameRow);
    dir.textContent = (from || to ? from + ' → ' + to : '') + (isOff ? ' · выключен' : '');
    info.appendChild(dir);
    row.append(dot, ref, info);
    row.addEventListener('click', () => {
      if (uiMode === 'view') {
        toggleViewPinnedRoute(group.key, true);
      } else {
        // Первый клик — выбрать и загрузить маршрут без приближения; повторный клик по уже
        // выбранному маршруту — приблизить к нему карту.
        const alreadySelected = selectedRouteKey === group.key;
        selectRoute(group.key, alreadySelected);
        void ensureRelationLoaded(group.key);
        maybeOfferOldRoutePrompt(group.key);
      }
    });
    list.appendChild(row);
  }

  const disableBtn = document.getElementById('route-disable');
  if (disableBtn) disableBtn.classList.toggle('active', !!selectedRouteKey && disabledRoutes.has(selectedGroupItem?.relation.id ?? -1));
  const title = document.getElementById('route-title') as HTMLHeadingElement;
  const meta = document.getElementById('route-meta') as HTMLDivElement;
  const routeStopsEl = document.getElementById('route-stops') as HTMLDivElement;
  const subtitle = document.getElementById('route-subtitle') as HTMLDivElement | null;
  meta.textContent = '';
  routeStopsEl.textContent = '';
  if (subtitle) subtitle.textContent = '';
  const gapsEl = document.getElementById('route-gaps') as HTMLDivElement | null;
  const selectedGroupForGaps = selectedInView ? allGroups.find((group) => group.key === selectedRouteKey) ?? null : null;
  const selectedGaps = selectedGroupForGaps
    && isTransitGroup(selectedGroupForGaps)
    && (fullRelations.has(selectedGroupForGaps.relation.id) || partialRelations.has(selectedGroupForGaps.relation.id))
    ? routeGapsFor(selectedGroupForGaps.relation)
    : [];
  updateGapMarkers(selectedGaps);
  if (gapsEl) {
    gapsEl.textContent = '';
    if (selectedGaps.length === 0 || !selectedGroupForGaps) {
      gapsEl.classList.add('hidden');
    } else {
      gapsEl.classList.remove('hidden');
      const head = document.createElement('div');
      head.className = 'route-gaps-head';
      head.textContent = '⚠ Линия маршрута разорвана (' + selectedGaps.length + ')';
      gapsEl.appendChild(head);
      for (const gap of selectedGaps) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'route-gap-row';
        row.textContent = gap.kind === 'closure'
          ? 'Кольцо не смыкается: ' + Math.round(gap.meters) + ' м (way ' + gap.afterWay + ' → way ' + gap.beforeWay + ')'
          : 'Разрыв ' + Math.round(gap.meters) + ' м: way ' + gap.afterWay + ' → way ' + gap.beforeWay;
        row.title = 'Показать разрыв на карте';
        row.addEventListener('click', () => {
          map.flyTo({ center: gap.mid, zoom: Math.max(map.getZoom(), 18), pitch: 55 });
        });
        gapsEl.appendChild(row);
      }
      const note = document.createElement('div');
      note.className = 'route-gaps-note';
      note.textContent = 'Возможно, в отношении пропущен соединительный way.';
      gapsEl.appendChild(note);
    }
  }
  // Выбранный не-ОТ маршрут (клик по фигурке/тонкой линии) показываем в панели деталей,
  // даже если его нет в списке.
  const selected = groups.find((group) => group.key === selectedRouteKey)
    ?? (selectedGroupItem && !isTransitGroup(selectedGroupItem) && selectedGroupItem.key === selectedRouteKey
      ? selectedGroupItem
      : undefined);
  document.getElementById('route-clear')?.classList.toggle('hidden', !selected);
  const oldSchemeBox = document.getElementById('route-old-scheme');
  if (oldSchemeBox) {
    oldSchemeBox.textContent = '';
    const showOld = !!selected && isTransitGroup(selected) && isOldSchemeTransitRoute(selected.relation);
    oldSchemeBox.classList.toggle('hidden', !showOld);
    if (showOld && selected) {
      const text = document.createElement('span');
      text.textContent = '⛔ Старый формат (не PTv2): нет public_transport:version=2';
      const actions = document.createElement('button');
      actions.type = 'button';
      actions.textContent = 'Действия…';
      actions.title = 'Конвертировать в PTv2, перерисовать маршрут или удалить';
      actions.addEventListener('click', () => openOldRoutePrompt(selected));
      oldSchemeBox.append(text, actions);
    }
  }
  const editBlock = selected ? modificationBlockReason(selected) : '';
  updateRouteEditHint(selected ? editBlock : '');
  const deleteAdvice = document.getElementById('route-delete-advice');
  if (deleteAdvice) deleteAdvice.classList.toggle('hidden', !selected || !isTransitGroup(selected));
  const disableButtonForAdvice = document.getElementById('route-disable') as HTMLButtonElement | null;
  if (disableButtonForAdvice) {
    const disableBlock = selected ? routeDeleteBlockReason(selected) : '';
    disableButtonForAdvice.title = selected && disableBlock
      ? 'Выключение заблокировано: ' + disableBlock
      : selected && disabledRoutes.has(selected.relation.id)
        ? 'Включить маршрут обратно (снять disused:-префикс)'
        : 'Осторожно: чаще всего маршрут лучше просто удалить. Выключение (disused) — только для временно приостановленных: префикс disused: на type и route/route_master';
  }
  const deleteButtonForAdvice = document.getElementById('route-delete') as HTMLButtonElement | null;
  if (deleteButtonForAdvice) {
    const deleteBlock = selected ? routeDeleteBlockReason(selected) : '';
    deleteButtonForAdvice.title = deleteBlock
      ? 'Удаление заблокировано: ' + deleteBlock
      : 'Удалить маршрут из OSM (несколько подтверждений; уйдёт при экспорте/загрузке изменений)';
  }
  const changeBtn = document.getElementById('route-change') as HTMLButtonElement | null;
  if (changeBtn) {
    const showChange = !!selected && isTransitGroup(selected) && !proUi && !driving && !routeModification;
    changeBtn.classList.toggle('hidden', !showChange);
    changeBtn.disabled = !!editBlock;
    const changeTitle = selected && routeIsPendingNewOrModified(selected.relation.id)
      ? 'Изменить этот несохранённый маршрут'
      : 'Изменить маршрут или создать копию на его базе';
    changeBtn.title = editBlock || changeTitle;
  }
  const editBtn = document.getElementById('route-edit') as HTMLButtonElement | null;
  if (editBtn) {
    editBtn.disabled = !selected || !isTransitGroup(selected) || !!editBlock;
    editBtn.classList.toggle('blocked', !!editBlock);
    const editTitle = selected && routeIsPendingNewOrModified(selected.relation.id)
      ? 'Изменить этот несохранённый маршрут'
      : 'Изменить маршрут или создать копию на его базе';
    editBtn.title = editBlock || editTitle;
  }
  if (!selected) {
    title.textContent = 'Маршрут не выбран';
    const hint = document.createElement('div');
    hint.textContent = 'Выберите маршрут в списке или кликните по цветной линии.';
    meta.appendChild(hint);
  } else {
    title.textContent = selected.label;
    if (subtitle) subtitle.textContent = selected.name !== selected.label ? selected.name : '';
    const rows: Array<[string, string]> = [
      ['Название', selected.name],
      ['Направление', (selected.relation.tags.from ?? '') + ' → ' + (selected.relation.tags.to ?? '')],
      ['Relation', String(selected.relation.id)],
      ['Тип', selected.relation.tags.route ?? ''],
      ['Оператор', selected.relation.tags.operator ?? ''],
      ['Сеть', selected.relation.tags.network ?? ''],
      ['Way', String(selected.relation.members.filter((member) => member.type === 'way').length)],
    ];
    if (disabledRoutes.has(selected.relation.id)) {
      rows.push(['Статус', 'выключен — при экспорте type → disused:type, route → disused:route (route_master → disused:route_master)']);
    }
    if (partialRelations.has(selected.relation.id) && !fullRelations.has(selected.relation.id)) {
      rows.push(['Загрузка', 'частичная — видимая часть + начало и конец']);
    }
    for (const [key, value] of rows) {
      if (!value) continue;
      const row = document.createElement('div');
      row.className = 'row';
      const b = document.createElement('b');
      b.textContent = key + ': ';
      row.append(b, document.createTextNode(value));
      meta.appendChild(row);
    }
    if (!isTransitGroup(selected)) {
      // Не-ОТ маршруты (вело, пешие, конные) без остановок: кнопка просмотра как у ОТ.
      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'route-play';
      playBtn.textContent = '▶ Просмотр отсюда';
      playBtn.title = 'Запустить просмотр маршрута с ближайшей к центру камеры точки';
      playBtn.addEventListener('click', () => void startRouteRun(0, true));
      routeStopsEl.appendChild(playBtn);
    }
    const stopGroups = extractStopGroupsForModify(selected.relation)
      .filter((group) => group.stop !== null || group.platforms.length > 0);
    if (stopGroups.length > 0) {
      const heading = document.createElement('div');
      heading.className = 'row';
      heading.textContent = 'Остановки маршрута: ' + stopGroups.length;
      routeStopsEl.appendChild(heading);
      for (const group of stopGroups) {
        const issue = stopGroupIssue(group);
        const point = group.stopId !== null
          ? liveNodePoint(group.stopId)
          : (group.platforms[0] ? memberPointForModify(group.platforms[0]) : null);
        const row = document.createElement('div');
        row.className = 'row route-stop-row' + (issue ? ' problem' : '') + (point ? ' clickable' : '');
        if (group.stopId !== null) row.dataset.stopNode = String(group.stopId);
        const label = document.createElement('span');
        fillStopGroupLabel(label, group, '• ');
        row.appendChild(label);
        if (point) {
          row.title = issue
            ? 'Проблемная остановка: ' + stopGroupIssueText(issue) + ' — нажмите, чтобы показать на карте'
            : 'Показать остановку на карте';
          row.addEventListener('click', () => {
            if (driving) return;
            if (group.stopId !== null) {
              const stopPoint = liveNodePoint(group.stopId);
              if (!stopPoint) return;
              updateActiveStop(map, stopPoint);
              map.flyTo({ center: stopPoint, zoom: 18.5, pitch: 65 });
              window.setTimeout(() => {
                if (!driving) updateActiveStop(map, null);
              }, 2500);
            } else {
              const member = group.platforms[0];
              if (member) focusExistingMember(member);
            }
          });
          if (group.stopId !== null) {
            const stopId = group.stopId;
            const play = document.createElement('button');
            play.className = 'stop-run';
            play.textContent = '▶';
            play.title = 'Запустить маршрут от этой остановки';
            play.addEventListener('click', (event) => {
              event.stopPropagation();
              startRunFromStop(stopId);
            });
            row.appendChild(play);
          }
        }
        routeStopsEl.appendChild(row);
      }
    }
  }

  stopHighlightKey = '';
  syncBoardStopList();
  renderRouteStopsEdit();
  updateMasterDock();
}

/** Данные для 3D-слоя Xmas с учётом только что добавленных объектов. */
function xmasPreviewData(): OsmData {
  if (createdXmas.length === 0) return data;
  const nodes = new Map(data.nodes);
  for (const node of createdXmas) nodes.set(node.id, node);
  return { nodes, ways: data.ways, relations: data.relations };
}

/** Ближайшая к платформе парная stop_position (из stop_area, черновика или авто-стопа). */
function pairedStopPointForPlatform(refKey: string, platformLon: number, platformLat: number): { lon: number; lat: number } | null {
  const candidates: LonLat[] = [];
  const addPoint = (point: LonLat | null): void => {
    if (point && Number.isFinite(point[0]) && Number.isFinite(point[1])) candidates.push(point);
  };
  const stopIdPoint = (id: number): LonLat | null => {
    if (id < 0) {
      const created = createdStops.find((item) => item.tempId === id);
      return created ? [created.lon, created.lat] : null;
    }
    const moved = movedStops.get(id);
    if (moved) return [moved.lon, moved.lat];
    const node = data.nodes.get(id);
    return node ? [node.lon, node.lat] : null;
  };
  const isStopNode = (id: number): boolean => {
    const tags = liveTagsFor('node', id);
    if (!tags) return false;
    if (tags.public_transport === 'platform' || tags.railway === 'platform') return false;
    return tags.public_transport === 'stop_position' || tags.highway === 'bus_stop' || tags.railway === 'tram_stop';
  };
  for (const rel of data.relations.values()) {
    if (rel.tags['public_transport'] !== 'stop_area' || deletedRelations.has(rel.id)) continue;
    if (!rel.members.some((member) => (member.type === 'node' || member.type === 'way') && member.type + ':' + member.ref === refKey)) continue;
    for (const member of rel.members) {
      if (member.type === 'node' && isStopNode(member.ref)) addPoint(stopIdPoint(member.ref));
    }
    for (const sid of addedAreaStops.get(rel.id) ?? []) addPoint(stopIdPoint(sid));
  }
  for (const area of newAreas) {
    if (area.platformType + ':' + area.platformId !== refKey) continue;
    addPoint(stopIdPoint(area.stopId));
    for (const extra of area.extraStopIds ?? []) addPoint(stopIdPoint(extra));
  }
  const auto = autoStopsByPlatform.get(refKey);
  if (auto) addPoint([auto.created.lon, auto.created.lat]);
  const createdId = refKey.startsWith('node:') ? Number(refKey.slice(5)) : NaN;
  if (Number.isFinite(createdId)) {
    const cp = createdPlatforms.find((item) => item.tempId === createdId);
    if (cp && cp.stopId) addPoint(stopIdPoint(cp.stopId));
    for (const stop of createdStops) {
      if (stop.platform && stop.platform.tempId === createdId) addPoint([stop.lon, stop.lat]);
    }
  }
  // Убираем дубли (один и тот же стоп из stop_area и черновика).
  const unique: LonLat[] = [];
  for (const point of candidates) {
    if (!unique.some((other) => distanceMeters(other, point) < 1)) unique.push(point);
  }
  if (unique.length === 0) return null;
  if (unique.length === 1) return { lon: unique[0][0], lat: unique[0][1] };
  // Несколько кандидатов: если ближайший явно ближе остальных — это пара; если расстояния
  // почти равны (например, одна stop_area на две платформы/две полосы без ясной пары) —
  // считаем пару неоднозначной и возвращаем null (тогда модели смотрят к дороге).
  const sorted = unique
    .map((point) => ({ point, dist: distanceMeters(point, [platformLon, platformLat]) }))
    .sort((a, b) => a.dist - b.dist);
  const best = sorted[0];
  const second = sorted[1];
  if (best.dist <= second.dist * 0.75) return { lon: best.point[0], lat: best.point[1] };
  return null;
}

/** Платформы (существующие, правленые и новые) с тегами для 3D-слоя обустройства. */
function collectAmenityPlatforms(): AmenityPlatform[] {
  const out: AmenityPlatform[] = [];
  const isPlatformTags = (tags: Record<string, string>): boolean =>
    tags.public_transport === 'platform' || tags.railway === 'platform';
  for (const node of data.nodes.values()) {
    if (!isPlatformTags(node.tags)) continue;
    if (deletedStops.has(node.id) || deletedRoadNodes.has(node.id)) continue;
    const tags = editedNodes.get(node.id) ?? node.tags;
    const moved = movedStops.get(node.id);
    const lon = moved ? moved.lon : node.lon;
    const lat = moved ? moved.lat : node.lat;
    const pairedStop = pairedStopPointForPlatform('node:' + node.id, lon, lat) ?? undefined;
    out.push({
      key: 'node:' + node.id,
      lon,
      lat,
      tags,
      ...(pairedStop ? { pairedStop } : {}),
    });
  }
  for (const way of data.ways.values()) {
    if (!isPlatformTags(way.tags)) continue;
    const tags = editedWays.get(way.id) ?? way.tags;
    const center = platformPoint(data, { type: 'way', id: way.id });
    if (!center) continue;
    const pairedStop = pairedStopPointForPlatform('way:' + way.id, center[0], center[1]) ?? undefined;
    out.push({ key: 'way:' + way.id, lon: center[0], lat: center[1], tags, ...(pairedStop ? { pairedStop } : {}) });
  }
  for (const platform of createdPlatforms) {
    const pairedStop = pairedStopPointForPlatform('node:' + platform.tempId, platform.lon, platform.lat) ?? undefined;
    out.push({
      key: 'new-platform:' + platform.tempId,
      lon: platform.lon,
      lat: platform.lat,
      tags: platform.tags ?? defaultPlatformTags(platform.name, platform.mode),
      ...(pairedStop ? { pairedStop } : {}),
    });
  }
  for (const stop of createdStops) {
    if (!stop.platform) continue;
    out.push({
      key: 'stop-platform:' + stop.platform.tempId,
      lon: stop.platform.lon,
      lat: stop.platform.lat,
      tags: stop.platform.tags ?? defaultPlatformTags(stop.name, stop.mode),
      pairedStop: { lon: stop.lon, lat: stop.lat },
    });
  }
  return out;
}

function render(): void {
  routeAtLinesCache.clear();
  routeAtScreenCache.clear();
  routeAtScreenKey = '';
  refreshStopCandidates();
  const groups = visibleGroups();
  // После правки тегов ref/name ключ группы может измениться — держим выбор по relation id.
  if (selectedRouteKey && selectedRouteRelationId !== null && !groups.some((group) => group.key === selectedRouteKey)) {
    const sameRelation = groups.find((group) => group.relation.id === selectedRouteRelationId);
    if (sameRelation) selectedRouteKey = sameRelation.key;
  }
  // Убираем из выбранных для показа маршруты, которых больше нет среди видимых
  // (сменили область/фильтр/режим): иначе они вечно «оставались» в наборе и резали карту.
  if (viewPinnedRoutes.size > 0) {
    const keys = new Set(groups.map((group) => group.key));
    for (const key of [...viewPinnedRoutes]) if (!keys.has(key)) viewPinnedRoutes.delete(key);
  }
  const allDrawGroups = groups.filter((group) => !disabledRoutes.has(group.relation.id));
  // В режиме просмотра рисуем только выбранные (можно несколько) маршруты;
  // если ничего не выбрано — все. В редактировании все видны приглушённо.
  const isolateSelected = uiMode === 'view' && viewPinnedRoutes.size > 0;
  let drawGroups = isolateSelected
    ? allDrawGroups.filter((group) => viewPinnedRoutes.has(group.key))
    : allDrawGroups;
  if (routeModification) {
    const modId = routeModification.relationId;
    const modKey = routeModification.group.key;
    drawGroups = allDrawGroups.filter((group) => group.relation.id === modId || group.key === modKey);
  }
  // подсвечиваем ровно один объект: либо выбранную платформу, либо ничего
  const activePlatform = selectedExistingPlatform
    ? { type: selectedExistingPlatform.type, id: selectedExistingPlatform.id }
    : null;
  const selectedGroup = selectedRouteKey
    ? visibleGroups().find((group) => group.key === selectedRouteKey) ?? null
    : null;
  // Подсветка остановок выбранного маршрута — только для маршрутов ОТ.
  const routeStops = selectedGroup && isTransitGroup(selectedGroup)
    ? new Set(selectedGroup.relation.members
      .filter((member) => member.type === 'node')
      .map((member) => member.ref))
    : null;
  refreshDraftStops();
  updateData(map, data, {
    hidden: new Set([...deletedStops, ...deletedRoadNodes]),
    moved: movedStops,
    selected: selectedStop?.node.id ?? null,
    selectedPlatform: activePlatform,
    routeStops,
  }, { skipRoadVertices: !roadNodeEdit });
  updateNewStops(map, createdStops);
  renderOutlines();
  // Если маршрут выбран, подписи остальных не засоряют карту (линии остаются приглушёнными).
  const referenceGroups = referenceGroupsList();
  const labelKeys = new Set<string>();
  if (selectedGroup) labelKeys.add(selectedGroup.key);
  for (const group of referenceGroups) labelKeys.add(group.key);
  if (uiMode === 'view') for (const key of viewPinnedRoutes) labelKeys.add(key);
  const labelGroups = labelKeys.size > 0
    ? drawGroups.filter((group) => labelKeys.has(group.key))
    : drawGroups;
  updateRouteLabels(map, data, labelGroups);
  routes3d.setReferences(referenceGroups.map((group) => group.key));
  updateReferenceRouteStops(map, referenceRelationsList(), data);
  updateDraftReferenceUi();
  updateModifyDirectionArrows();
  drawModifyMinimap();
  updateRouteHit(map, data, drawGroups);
  xmas3d.setData(xmasPreviewData());
  signals3d.setData(data);
  streetSigns3d.setData(data);
  stopAmenities3d.setData(data, collectAmenityPlatforms());
  routes3d.setData(data, drawGroups);
  routes3d.setSelected(selectedRouteKey, selectedRouteKey !== null);
  fleet3d.setData(data, drawGroups);
  updateDraftRepairUi();
  applyViewLayers();
  const roads = [...data.ways.values()].filter((w) => !!w.tags.highway).length;
  const rails = [...data.ways.values()].filter((w) =>
    ['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge'].includes(w.tags.railway ?? '')).length;
  const addresses = [...data.nodes.values()].filter((n) => !!n.tags['addr:housenumber']).length
    + [...data.ways.values()].filter((w) => !!w.tags['addr:housenumber']).length;
  const stops = [...data.nodes.values()].filter((n) =>
    n.tags['public_transport'] === 'stop_position' || n.tags.highway === 'bus_stop' || n.tags.railway === 'tram_stop').length;
  const transitCount = groups.filter(isTransitGroup).length;
  setStatus(proUi
    ? 'Дорог: ' + roads + ' · рельсов: ' + rails + ' · адресов: ' + addresses
      + ' · остановок: ' + stops + ' · маршрутов: ' + transitCount
    : 'На карте маршрутов: ' + transitCount + ' · остановок: ' + stops);
  updateRoutePanel();
  renderDraftMembers();
  if (uiMode === 'stops') renderStopRoutes();
  setRoadVerticesVisible(map, proUi && uiMode === 'stops' && roadNodeEdit);
  // В Pro-режиме «Остановки» старые переходы подсвечиваются оранжевым по всей карте,
  // даже без включённого редактирования точек.
  signals3d.setCrossingHighlight(proUi && uiMode === 'stops');
  updateRoadNodeUi();
  updateExportButton();
  scheduleLocalDraftSave();
}

async function loadArea(bbox: BBox, auto = false): Promise<void> {
  const seq = ++loadSeq;
  loading = true;
  setStatus(auto ? 'Авто-загрузка области…' : 'Загрузка области из OSM…', 'loading');
  try {
    const loaded = await fetchBBox(bbox);
    if (seq !== loadSeq) return;
    data = loaded;
    const loadedRelationIds = new Set(loaded.relations.keys());
    // загруженные целиком отношения не должны теряться при смене области
    for (const cached of fullCache.values()) mergeData(data, cached);
    mergeKnownRoutesInto(data);
    if (!knownRoutesCheckedThisSession) {
      knownRoutesCheckedThisSession = true;
      const toValidate = [...knownRoutes.keys()].filter((id) => !loadedRelationIds.has(id));
      if (toValidate.length > 0) void validateKnownRoutesAgainstOsm(toValidate);
    }
    restoreLocalDraftIfNeeded();
    applyLocalDataModifications(data);
    // Геометрия несохранённых маршрутов (копий) лежит в pending-XML: после каждой загрузки
    // области data заменяется, поэтому заново восстанавливаем её way/узлы и отношения.
    hydratePendingRouteGeometry();
    for (const rel of locallyModifiedRelations.values()) {
      if (rel.id < 0 && (rel.tags.type === 'route' || rel.tags.type === 'route_master')) fullRelations.add(rel.id);
    }
    reapplyRoadEdits();
    lastLoadedBBox = bbox;
    loadedAreas.length = 0;
    loadedAreas.push(bbox);
    // Старые тайлы окружения отменяем: они от предыдущей области.
    surroundingsPrefetcher.reset();
    surroundingsPrefetcher.markAreaCovered(bbox);
    cancelPrefetchRender();
    // partialRelations не сбрасываем: иначе после авто-загрузки области выключение
    // «неполной загрузки» не знало бы, какие маршруты нужно догрузить полностью.
    setStart(null);
    routeIds = [...data.relations.values()]
      .filter((r) => r.tags.type === 'route' && routeMode(r) !== null)
      .map((r) => r.id);
    refreshGraph(true);
    refreshAltLangInputs();
    render();
    if (pendingSelectRelationId !== null) {
      const pendingId = pendingSelectRelationId;
      pendingSelectRelationId = null;
      const pendingGroup = visibleGroups().find((entry) => entry.relation.id === pendingId);
      if (pendingGroup) selectRoute(pendingGroup.key, false);
    }
    void ensurePendingRouteGeometryLoaded();
    void ensureDraftRouteGeometryLoaded();
    void ensureReferenceRouteLoaded();
    if (localDraftRestoreNotice) {
      setStatus(localDraftRestoreNotice);
      localDraftRestoreNotice = '';
    }
  } catch (error) {
    if (seq !== loadSeq) return;
    if (isOsmRateLimitError(error)) {
      const wait = Math.max(1000, error.retryAfterMs + 500);
      setStatus('OSM API временно ограничил загрузку — пауза ' + Math.ceil(wait / 1000) + ' с, затем повторим автоматически…', 'loading');
      window.setTimeout(() => {
        if (seq !== loadSeq) return;
        if (!driving && followEl.checked) void loadArea(bbox, auto);
      }, wait);
      return;
    }
    console.error(error);
    const message = error instanceof Error ? error.message : String(error);
    setStatus(message.includes('too many nodes')
      ? 'Область слишком большая для OSM API — приблизьте карту'
      : 'Ошибка загрузки: ' + message, 'error');
  } finally {
    if (seq === loadSeq) {
      loading = false;
      if (pendingAutoLoad) {
        pendingAutoLoad = false;
        scheduleAutoLoad();
      }
    }
  }
}

async function loadRoute(id: number, fitView = true): Promise<void> {
  setStatus('Загрузка relation ' + id + '…', 'loading');
  try {
    const partialLoad = partialLoadingActive();
    const loaded = partialLoad ? await fetchRelation(id) : await fetchRelationFull(id);
    if (!partialLoad) fullCache.set(id, loaded);
    mergeData(data, loaded);
    rememberKnownRoutes({ nodes: loaded.nodes, ways: loaded.ways, relations: data.relations });
    restoreLocalDraftIfNeeded();
    applyLocalDataModifications(data);
    hydratePendingRouteGeometry();
    for (const rel of locallyModifiedRelations.values()) {
      if (rel.id < 0 && (rel.tags.type === 'route' || rel.tags.type === 'route_master')) fullRelations.add(rel.id);
      if (rel.tags.type === 'route' && routeMode(rel) !== null && !routeIds.includes(rel.id)) routeIds.push(rel.id);
    }
    reapplyRoadEdits();
    if (!routeIds.includes(id)) routeIds.push(id);
    if (!partialLoad) fullRelations.add(id);
    refreshGraph(false);
    refreshAltLangInputs();
    render();
    void ensurePendingRouteGeometryLoaded();
    void ensureDraftRouteGeometryLoaded();
    void ensureReferenceRouteLoaded();
    if (localDraftRestoreNotice) {
      setStatus(localDraftRestoreNotice);
      localDraftRestoreNotice = '';
    }
    const relation = data.relations.get(id);
    if (relation) {
      // Если тип маршрута был выключен чипом — включаем, чтобы маршрут был виден/выбираем.
      const mode = routeMode(relation);
      if (mode && !activeModes.has(mode)) {
        // Вело/пешие/конные/лыжи объединены одной кнопкой — включаем группу целиком.
        for (const item of OUTDOOR_MODES.includes(mode) ? OUTDOOR_MODES : [mode]) activeModes.add(item);
        syncModeChips();
        saveModeChips();
      }
      const group = visibleGroups().find((entry) => entry.relation.id === id);
      if (group) {
        selectRoute(group.key, false);
        maybeOfferOldRoutePrompt(group.key);
      }
      const stopMember = relation.members.find((member) => member.type === 'node' && isStopRole(member.role));
      const stopNode = stopMember ? data.nodes.get(stopMember.ref) : null;
      const stopPoint = stopMember ? liveNodePoint(stopMember.ref) : null;
      if (stopPoint) {
        setStart(stopPoint, stopNode?.tags.name || 'первая остановка');
      }
      const bounds = routeBounds([relation], data);
      if (fitView && bounds) {
        suppressFollowUntil = Date.now() + 1800;
        map.fitBounds([[bounds.west, bounds.south], [bounds.east, bounds.north]], {
          padding: 80, pitch: 55, bearing: -24, duration: 600,
        });
      }
    }
  } catch (error) {
    if (isOsmGoneError(error)) {
      if (forgetDeletedKnownRoute(id)) setStatus('Маршрут #' + id + ' удалён в OSM — убран из списка');
      else setStatus('Маршрут #' + id + ' не найден в OSM', 'error');
      return;
    }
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
  if (!followEl.checked) return;
  // пока идёт загрузка (на медленном интернете это долго) — не теряем запрос,
  // а повторим его сразу после завершения текущего
  if (loading) {
    pendingAutoLoad = true;
    return;
  }
  if (autoTimer !== undefined) window.clearTimeout(autoTimer);
  autoTimer = window.setTimeout(() => {
    autoTimer = undefined;
    if (!followEl.checked) return;
    const bbox = bboxFromInputs();
    if (lastLoadedBBox && sameBBox(bbox, lastLoadedBBox)) return;
    const area = (bbox.east - bbox.west) * (bbox.north - bbox.south);
    if (map.getZoom() < 12.5 || area > MAX_AUTO_AREA) {
      setStatus('Приблизьте карту: область слишком большая для OSM API');
      return;
    }
    void loadArea(bbox, true);
  }, 700);
}


function setDriveStatus(text: string): void {
  driveStatusEl.textContent = text;
}

function rollbackDrive(): void {
  if (!drive || !driving) return;
  if (drive.flipStart()) {
    setDriveStatus('Развернулись в обратную сторону');
    return;
  }
  drive.rollback();
  setDriveStatus('Откат назад…');
}

function setStart(point: [number, number] | null, label = 'старт'): void {
  if (!point) {
    startStopCandidate = null;
    startPlatformCandidate = null;
  }
  startPoint = point;
  startLabel = label;
  updateStart(map, point, label);
  renderDraftMembers();
  if (point) setDriveStatus('Старт: ' + label + ' · нажмите «Поехали»');
}

function setAddStopMode(on: boolean): void {
  addStopMode = on;
  if (!on) {
    hideStopForm();
    updateActiveStop(map, null, null);
  }
  const button = document.getElementById('add-stop') as HTMLButtonElement;
  button?.classList.toggle('active', on);
  map.getCanvas().style.cursor = on ? 'crosshair' : '';
  setDriveStatus(on
    ? 'Кликните по карте — где находится платформа (не обязательно у дороги)'
    : 'Режим платформы выключен');
}

const ALT_NAME_KEY_RE = /^name:(?!etymology)/;

/** Теги названий на других языках: name:tt, name:tt-lat, name:en, … */
function altNameTags(tags: Record<string, string> | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!tags) return out;
  for (const [key, value] of Object.entries(tags)) {
    if (value && ALT_NAME_KEY_RE.test(key)) out[key] = value;
  }
  return out;
}

function withAltNames(base: Record<string, string>, extra: Record<string, string> | undefined | null): Record<string, string> {
  return { ...base, ...altNameTags(extra) };
}

/** Теги нового stop_area с названиями на других языках с остановки/платформы. */
function areaTagsFromSources(name: string, ...sources: Array<Record<string, string> | undefined | null>): Record<string, string> | undefined {
  const alt: Record<string, string> = {};
  for (const source of sources) {
    for (const [key, value] of Object.entries(altNameTags(source))) {
      if (!(key in alt)) alt[key] = value;
    }
  }
  if (Object.keys(alt).length === 0) return undefined;
  return { ...defaultAreaTags(name), ...alt };
}

/** Актуальные теги объекта, включая ещё не экспортированные новые остановки/платформы. */
function liveTagsFor(type: 'node' | 'way', id: number): Record<string, string> | undefined {
  if (type === 'node') {
    const createdPlatform = createdPlatforms.find((item) => item.tempId === id);
    if (createdPlatform) return createdPlatform.tags ?? defaultPlatformTags(createdPlatform.name, createdPlatform.mode);
    const createdStop = createdStops.find((item) => item.tempId === id);
    if (createdStop) return createdStop.tags ?? defaultStopTags(createdStop);
    return editedNodes.get(id) ?? data.nodes.get(id)?.tags;
  }
  return editedWays.get(id) ?? data.ways.get(id)?.tags;
}

/** Добор тегов названий на других языках в stop_area, если их ещё нет в черновике. */
function stopAreaWithTags(area: StopAreaDraft): StopAreaDraft {
  if (area.tags) return area;
  const tags = areaTagsFromSources(area.name, liveTagsFor('node', area.stopId), liveTagsFor(area.platformType, area.platformId));
  return tags ? { ...area, tags } : area;
}

/** Язык дополнительных названий (name:<lang>) запоминается между формами и сессиями. */
const ALT_LANG_KEY = 'otc.altLang';
let detectedAltLang = '';
function normalizeLangCode(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 12);
}
function getStoredAltLang(): string {
  try { return normalizeLangCode(localStorage.getItem(ALT_LANG_KEY) ?? ''); } catch { return ''; }
}
function setAltLangInputs(lang: string): void {
  if (!lang) return;
  for (const id of ['stop-name-alt-lang', 'start-new-alt-lang']) {
    const input = document.getElementById(id) as HTMLInputElement | null;
    if (input && input.value !== lang) input.value = lang;
  }
}
function isStopLikeTags(tags: Record<string, string> | undefined | null): boolean {
  if (!tags) return false;
  return tags.public_transport === 'platform' || tags.public_transport === 'stop_position'
    || tags.highway === 'bus_stop' || tags.highway === 'platform'
    || tags.railway === 'platform' || tags.railway === 'tram_stop' || tags.railway === 'halt'
    || tags.railway === 'station' || tags.amenity === 'bus_station';
}
/** Наиболее частый дополнительный язык среди остановок/платформ загруженной области. */
function detectAltLangFromData(): string {
  const scan = (onlyStops: boolean): string => {
    const counts = new Map<string, number>();
    const consider = (lon: number, lat: number, tags?: Record<string, string>): void => {
      if (!tags || (onlyStops && !isStopLikeTags(tags))) return;
      for (const [key, value] of Object.entries(tags)) {
        const match = /^name:([a-z]{2,3})$/.exec(key);
        if (match && value && value.trim()) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
      }
    };
    for (const node of data.nodes.values()) {
      consider(node.lon, node.lat, editedNodes.get(node.id) ?? node.tags);
    }
    for (const platform of createdPlatforms) consider(platform.lon, platform.lat, platform.tags);
    for (const stop of createdStops) consider(stop.lon, stop.lat, stop.tags);
    let best = '';
    let bestCount = 0;
    for (const [lang, count] of counts) {
      if (count > bestCount) { best = lang; bestCount = count; }
    }
    return best;
  };
  return scan(true) || scan(false);
}
/** Обновить поля языка: сохранённый выбор пользователя важнее автоопределения по области. */
function refreshAltLangInputs(): void {
  const stored = getStoredAltLang();
  if (stored) { setAltLangInputs(stored); return; }
  detectedAltLang = detectAltLangFromData();
  if (detectedAltLang) setAltLangInputs(detectedAltLang);
}
function effectiveAltLang(): string {
  const stored = getStoredAltLang();
  if (stored) return stored;
  const input = document.getElementById('stop-name-alt-lang') as HTMLInputElement | null;
  const current = normalizeLangCode(input?.value ?? '');
  return current || detectedAltLang || 'tt';
}
/** Доп. название выбранного языка из ближайшей остановки/платформы (в радиусе 120 м). */
function neighborAltName(lon: number, lat: number, lang: string): string {
  const key = 'name:' + lang;
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  let best: { dist: number; value: string } | null = null;
  const consider = (nlon: number, nlat: number, tags?: Record<string, string>): void => {
    if (!tags || !isStopLikeTags(tags)) return;
    const value = (tags[key] ?? '').trim();
    if (!value) return;
    const dist = Math.hypot((nlon - lon) * kx, (nlat - lat) * ky);
    if (dist > 0.5 && dist <= 120 && (!best || dist < best.dist)) best = { dist, value };
  };
  for (const node of data.nodes.values()) consider(node.lon, node.lat, editedNodes.get(node.id) ?? node.tags);
  for (const platform of createdPlatforms) consider(platform.lon, platform.lat, platform.tags);
  for (const stop of createdStops) consider(stop.lon, stop.lat, stop.tags);
  return best ? (best as { dist: number; value: string }).value : '';
}
function suggestAltNameFromNeighbors(lon: number, lat: number, lang: string, inputId: string): void {
  const input = document.getElementById(inputId) as HTMLInputElement | null;
  if (!input || input.value.trim() || !lang) return;
  const value = neighborAltName(lon, lat, lang);
  if (!value) return;
  input.value = value;
  input.dataset.auto = '1';
  input.title = 'Подхвачено из ближайшей остановки/платформы (name:' + lang + ')';
}
const COMMON_ALT_LANGS = ['tt', 'en', 'ru', 'cv', 'ba', 'udm', 'mr', 'uk', 'kk', 'uz', 'tg', 'az', 'hy', 'ka', 'zh', 'ar', 'fr', 'es', 'de', 'tr'];
let altRowSeq = 0;
/** Язык новой строки доп. названия: первый из популярных, которого ещё нет в контейнере. */
function nextAltLangFor(container: HTMLElement): string {
  const used = new Set(Array.from(container.querySelectorAll<HTMLInputElement>('.alt-name-lang'))
    .map((input) => normalizeLangCode(input.value)));
  return COMMON_ALT_LANGS.find((lang) => !used.has(lang)) ?? 'en';
}
/** Одна строка «код языка + название на другом языке» с удалением; можно добавить сколько угодно строк. */
function createAltNameRow(
  container: HTMLElement,
  lang: string,
  options: { value?: string; coords?: LonLat | null; firstIds?: boolean; onChange?: () => void } = {},
): { row: HTMLDivElement; lang: HTMLInputElement; value: HTMLInputElement } {
  const row = document.createElement('div');
  row.className = 'name-alt-row alt-name-row';
  const langInput = document.createElement('input');
  langInput.className = 'alt-name-lang';
  if (options.firstIds) langInput.id = 'stop-name-alt-lang';
  langInput.value = lang;
  langInput.maxLength = 12;
  langInput.setAttribute('list', 'alt-lang-list');
  langInput.title = 'Код языка дополнительного названия (tt — татарский, cv — чувашский, en — английский…). Выбор запоминается для всех форм';
  langInput.setAttribute('aria-label', 'Код языка названия');
  const valueInput = document.createElement('input');
  valueInput.className = 'alt-name-value';
  valueInput.id = options.firstIds ? 'stop-name-alt' : 'alt-name-value-' + (++altRowSeq);
  valueInput.placeholder = 'Название на другом языке (необязательно)';
  valueInput.autocomplete = 'off';
  valueInput.setAttribute('aria-label', 'Название на другом языке');
  if (options.value) valueInput.value = options.value;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'alt-row-remove';
  remove.textContent = '×';
  remove.title = 'Убрать язык';
  remove.addEventListener('click', () => {
    if (container.querySelectorAll('.alt-name-row').length <= 1) {
      langInput.value = '';
      valueInput.value = '';
      delete valueInput.dataset.auto;
      valueInput.title = '';
    } else {
      row.remove();
    }
    options.onChange?.();
  });
  const syncLang = (): void => {
    const code = normalizeLangCode(langInput.value);
    if (langInput.value !== code) langInput.value = code;
    if (/^[a-z]{2,3}(-[a-z0-9]+)?$/.test(code)) {
      detectedAltLang = code;
      try { localStorage.setItem(ALT_LANG_KEY, code); } catch { /* ignore */ }
    }
    if (valueInput.dataset.auto === '1') {
      valueInput.value = '';
      delete valueInput.dataset.auto;
      valueInput.removeAttribute('title');
    }
    if (code && options.coords && !valueInput.value.trim()) {
      suggestAltNameFromNeighbors(options.coords[0], options.coords[1], code, valueInput.id);
    }
    options.onChange?.();
  };
  langInput.addEventListener('input', syncLang);
  langInput.addEventListener('change', syncLang);
  valueInput.addEventListener('input', () => {
    delete valueInput.dataset.auto;
    valueInput.removeAttribute('title');
    options.onChange?.();
  });
  if (options.coords && !valueInput.value.trim()) {
    suggestAltNameFromNeighbors(options.coords[0], options.coords[1], normalizeLangCode(langInput.value) || effectiveAltLang(), valueInput.id);
  }
  row.append(langInput, valueInput, remove);
  container.appendChild(row);
  return { row, lang: langInput, value: valueInput };
}

/** Собрать все name:<lang> из строк контейнера. */
function readAltNamesFromRows(container: HTMLElement | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!container) return out;
  for (const row of Array.from(container.querySelectorAll<HTMLElement>('.alt-name-row'))) {
    const lang = normalizeLangCode((row.querySelector('.alt-name-lang') as HTMLInputElement | null)?.value ?? '');
    const value = (row.querySelector('.alt-name-value') as HTMLInputElement | null)?.value.trim() ?? '';
    if (lang && value) out['name:' + lang] = value;
  }
  return out;
}

/** Пересоздать строки доп. названий в форме новой платформы (Stops). */
function resetStopAltRows(lon: number, lat: number): void {
  const box = document.getElementById('stop-alt-rows');
  if (!box) return;
  const lang = effectiveAltLang();
  box.textContent = '';
  createAltNameRow(box, lang, {
    coords: [lon, lat],
    firstIds: true,
    onChange: () => applyStopFormToPlatformSoon(),
  });
}

function handleAltLangEdited(sourceId: string): void {
  const source = document.getElementById(sourceId) as HTMLInputElement | null;
  if (!source) return;
  const code = normalizeLangCode(source.value);
  if (source.value !== code) source.value = code;
  const otherId = sourceId === 'stop-name-alt-lang' ? 'start-new-alt-lang' : 'stop-name-alt-lang';
  const other = document.getElementById(otherId) as HTMLInputElement | null;
  if (other && code && other.value !== code) other.value = code;
  if (/^[a-z]{2,3}(-[a-z0-9]+)?$/.test(code)) {
    detectedAltLang = code;
    try { localStorage.setItem(ALT_LANG_KEY, code); } catch { /* не критично */ }
  }
  const forms: Array<{ altId: string; coords: [number, number] | null }> = [
    { altId: 'stop-name-alt', coords: pendingStop ? [pendingStop.lon, pendingStop.lat] : null },
    { altId: 'start-new-alt', coords: pendingNewStartStop ? [pendingNewStartStop.lon, pendingNewStartStop.lat] : null },
  ];
  for (const form of forms) {
    const alt = document.getElementById(form.altId) as HTMLInputElement | null;
    if (!alt) continue;
    if (alt.dataset.auto === '1') {
      alt.value = '';
      delete alt.dataset.auto;
      alt.title = '';
    }
    if (!alt.value.trim() && form.coords) {
      suggestAltNameFromNeighbors(form.coords[0], form.coords[1], code || effectiveAltLang(), form.altId);
    }
  }
}

function altNameLangCode(id: string): string {
  const input = document.getElementById(id) as HTMLInputElement | null;
  return normalizeLangCode(input?.value ?? '') || getStoredAltLang() || detectedAltLang || 'tt';
}

function altNameInputValue(id: string): string {
  const input = document.getElementById(id) as HTMLInputElement | null;
  return input?.value.trim() ?? '';
}

/** Привязка новой остановки к way: соседние узлы way, между которыми лежит точка проекции. */
function wayAttachInfo(wayId: number, point: LonLat): CreatedStop['attachWay'] | undefined {
  const way = data.ways.get(wayId);
  if (!way || way.nodes.length < 2) return undefined;
  const kx = 111320 * Math.cos((point[1] * Math.PI) / 180);
  const ky = 110540;
  let best: { nodeA: number; nodeB: number; dist: number } | null = null;
  for (let i = 1; i < way.nodes.length; i++) {
    const a = data.nodes.get(way.nodes[i - 1]);
    const b = data.nodes.get(way.nodes[i]);
    if (!a || !b) continue;
    const ax = (a.lon - point[0]) * kx;
    const ay = (a.lat - point[1]) * ky;
    const bx = (b.lon - point[0]) * kx;
    const by = (b.lat - point[1]) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    const dist = Math.hypot(ax + t * dx, ay + t * dy);
    if (!best || dist < best.dist) best = { nodeA: way.nodes[i - 1], nodeB: way.nodes[i], dist };
  }
  return best ? { wayId, nodeA: best.nodeA, nodeB: best.nodeB } : undefined;
}

const PRO_TIPS = [
  '💡 Pro: в «Остановках» выберите вершину дороги — пешеходный переход можно перевести на новую схему (crossing:signals + crossing:markings, приподнятый переход).',
  '🎄 Pro: в «Остановках» есть раздел xmas:feature — ставьте новогодние объекты (ёлки, ярмарки, катки) кликом по карте, 3D-фигурка появляется сразу.',
  '✏️ В окне «Изменение маршрута» можно поправить тип, номер, софиты, кольцевой и свойства маршрута.',
  '🚏 Новые платформы создаются в «Остановках» (сразу по клику, без «Сохранить»); в Pro при выборе платформы на маршруте приложение всегда спросит про stop_position, в простом — создаст автоматически.',
  '🔄 «Полная перерисовка маршрута» в окне изменения: запись с нуля с заменой всех членов отношения (way, остановки, платформы), id и теги сохраняются.',
  '🚏 Визуальный режим «Добавить / убрать остановки»: клик по остановке у линии (до 50 м) добавляет её по порядку, клик по остановке маршрута — убирает; геометрия не меняется. Новую остановку можно создать прямо в этом режиме.',
  '⛔ Старые маршруты без public_transport:version=2 помечаются в списке; при выборе предлагается конвертировать в PTv2, перерисовать целиком или удалить.',
  '🧭 Ориентиры: в блоке «Ориентир» можно добавить несколько маршрутов и GPX-треков — они ярко подсвечиваются на карте и помогают при вождении.',
  '⚡ Неполная загрузка маршрутов (Pro → «Данные» → «Слои карты»): грузятся только видимая геометрия + начало и конец, без полного /full.',
  '📂 «Импорт .osm» в панели «Правки» вернёт сохранённый changes.osm / .osmChange обратно в редактор, даже если локальный черновик потерян.',
  '☁️ Загрузка в OSM: при конфликте версий приложение само получает свежие и исходные версии объектов, сливает правки и повторяет загрузку в новый changeset.',
  '↩️ Отмена и повтор действий: Ctrl+Z, Ctrl+Shift+Z или Ctrl+Y (в полях ввода работает обычная отмена текста).',
  '🚌 Вождение: W — ехать вперёд и пропустить остановку, Space — включить остановку, A — налево, D — направо, S — назад / сбросить, Esc — остановить запись.',
  '🛑 Esc отменяет текущее действие: размещение платформы или остановки, выбор старта, визуальный режим, окно или запись маршрута.',
  '🚏 В «Остановках» клавиша M включает перемещение выбранной остановки/платформы, Esc — выключает.',
  '📍 Pro-редактор точек дорог: M — двигать выбранную вершину, N или Insert — вставить точку, Delete — удалить нетэгированную вершину, Esc — выход.',
  '🏷️ Визуальный редактор тегов остановки/платформы доступен и в простом, и в Pro-режиме; сырые теги — в сворачиваемом блоке «Все теги».',
  '📟 Табло на платформе различается по departures_board: realtime — зелёный экран с LIVE, delay — оранжевый, timetable — светлый с сеткой, no — без табло.',
  '🪑 На каждой платформе есть 3D-человечки (1–3 с обустройством, минимум один на «голой»), цвета и вид детерминированы ключом платформы.',
  '🛰 Подложки: «Спутник» (Esri), «OSM» (растровые тайлы tile.openstreetmap.org) и «Вектор» (из загруженных данных OSM). На отдалении (zoom < 13) вектор автоматически заменяется картой OSM.',
  '🔗 Ссылка на выбранный маршрут и режим сохраняется в адресе: ?rel=ID&mode=view|edit|stops (также ?view=ID, ?edit=ID).',
  '🌐 Язык интерфейса переключается в окне «О программе» (6 официальных языков ООН) или параметром ?lang=en; выбор запоминается.',
  '🧩 Отношение stop_area: кнопка «отношение» работает и от платформы; «разрушить» удаляет stop_area с возможностью отмены.',
  '🔍 Поиск маршрута справа понимает номер, название, relation id и похожие латинские/кириллические буквы; при поиске ищет по всем загруженным маршрутам.',
  '🛠️ Если маршрут стал «сломанным» после вставки остановки или разрезания way — откройте «Изменить маршрут» или визуальный режим остановок; проверка разрывов подскажет проблемные way.',
  '💬 Отзыв и предложения можно отправить через форму «Отзыв» или напрямую в Telegram @Glebzilla_M.',
];
let proTipIndex = 0;
function updateProTip(): void {
  const el = document.getElementById('pro-tip');
  if (!el) return;
  // Панель подсказок показывается в обоих режимах — и в простом, и в Pro.
  el.textContent = t(PRO_TIPS[proTipIndex % PRO_TIPS.length] ?? '');
}
window.setInterval(() => {
  proTipIndex = (proTipIndex + 1) % PRO_TIPS.length;
  updateProTip();
}, 15000);

function renderCreatedXmasList(): void {
  const box = document.getElementById('xmas-created-list');
  if (!box) return;
  box.textContent = '';
  for (const node of createdXmas) {
    const row = document.createElement('div');
    row.className = 'xmas-created-row';
    const label = document.createElement('span');
    const kind = node.tags['xmas:feature'] ?? 'xmas';
    label.textContent = (node.tags.name ? node.tags.name + ' · ' : '') + kind;
    row.appendChild(label);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = 'Удалить новый новогодний объект';
    remove.addEventListener('click', () => {
      const idx = createdXmas.indexOf(node);
      if (idx < 0) return;
      createdXmas.splice(idx, 1);
      pushHistory('удаление новогоднего объекта', () => { createdXmas.splice(idx, 0, node); }, () => {
        const i = createdXmas.indexOf(node);
        if (i >= 0) createdXmas.splice(i, 1);
      });
      renderCreatedXmasList();
      render();
    });
    row.appendChild(remove);
    box.appendChild(row);
  }
}

function setXmasAddMode(on: boolean): void {
  if (on && !proUi) return;
  xmasAddMode = on;
  const button = document.getElementById('xmas-add');
  button?.classList.toggle('active', on);
  if (map.getCanvas) map.getCanvas().style.cursor = on ? 'crosshair' : '';
  if (on) {
    if (!xmasEnabled) applyXmasVisible(true, false);
    setStatus('Кликните по карте — куда поставить новогодний объект; Esc — закончить');
    setDriveStatus('Кликните по карте — 3D-объект появится сразу');
  } else {
    setStatus('Режим добавления новогодних объектов выключен');
  }
}

function platformPointForValue(value: string): [number, number] | null {
  if (!value) return null;
  const chosen = platformCandidates.find((platform) =>
    platform.ref.type + ':' + platform.ref.id === value);
  return chosen ? livePlatformPoint(chosen.ref, pendingStop ? [pendingStop.lon, pendingStop.lat] : undefined) : null;
}

/** Подсветить на карте платформу из списка (при наведении или выборе). */
function highlightPlatformValue(value: string): void {
  if (!pendingStop) return;
  updateActiveStop(map, [pendingStop.lon, pendingStop.lat], platformPointForValue(value));
}

function setPlatformPickerValue(value: string): void {
  const hidden = document.getElementById('stop-platform-select') as HTMLInputElement | null;
  if (hidden) hidden.value = value;
  const btn = document.getElementById('stop-platform-btn') as HTMLButtonElement | null;
  const list = document.getElementById('stop-platform-list');
  let chosenText = '';
  if (list) {
    for (const row of Array.from(list.querySelectorAll<HTMLButtonElement>('.platform-option'))) {
      const selected = (row.dataset.value ?? '') === value;
      row.classList.toggle('selected', selected);
      row.setAttribute('aria-selected', String(selected));
      if (selected) chosenText = row.textContent ?? '';
    }
  }
  if (btn) {
    btn.textContent = chosenText || 'Без платформы (создать позже)';
    btn.title = chosenText || 'Существующая платформа рядом (необязательно)';
  }
  highlightPlatformValue(value);
}

function positionPlatformList(): void {
  const btn = document.getElementById('stop-platform-btn');
  const list = document.getElementById('stop-platform-list');
  if (!btn || !list || list.classList.contains('hidden')) return;
  const r = btn.getBoundingClientRect();
  const listW = list.offsetWidth;
  const listH = list.offsetHeight;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - listW - 8));
  let top = r.bottom + 4;
  if (top + listH > window.innerHeight - 8) top = Math.max(8, r.top - listH - 4);
  list.style.left = left + 'px';
  list.style.top = top + 'px';
}

function openPlatformList(): void {
  const list = document.getElementById('stop-platform-list');
  const btn = document.getElementById('stop-platform-btn');
  if (!list || !btn) return;
  list.classList.remove('hidden');
  btn.setAttribute('aria-expanded', 'true');
  positionPlatformList();
}

function closePlatformList(): void {
  const list = document.getElementById('stop-platform-list');
  const btn = document.getElementById('stop-platform-btn');
  if (!list || list.classList.contains('hidden')) return;
  list.classList.add('hidden');
  btn?.setAttribute('aria-expanded', 'false');
  const hidden = document.getElementById('stop-platform-select') as HTMLInputElement | null;
  highlightPlatformValue(hidden?.value ?? '');
}

function showStopForm(lon: number, lat: number, mode: CreatedStop['mode'], wayId: number): void {
  closePlatformList();
  // Если уже редактировали другую новую платформу — сохраняем её последние введённые значения.
  if (pendingStop) {
    if (stopFormApplyTimer !== undefined) { window.clearTimeout(stopFormApplyTimer); stopFormApplyTimer = undefined; }
    applyStopFormToPlatform(false);
  }
  const defaultName = 'Платформа ' + (createdPlatforms.length + 1);
  const platform: CreatedPlatformNode = {
    tempId: nextPlatformId--,
    lon, lat, name: defaultName, stopId: 0, mode,
  };
  createdPlatforms.push(platform);
  pendingStop = { lon, lat, mode, wayId, platform, defaultName };
  pushHistory('платформа «' + defaultName + '»', () => {
    const i = createdPlatforms.indexOf(platform);
    if (i >= 0) createdPlatforms.splice(i, 1);
    if (selectedDraftPlatform === platform) selectedDraftPlatform = null;
    refreshStopCandidates();
    renderCreatedStops();
    render();
    renderStopEdit();
  }, () => {
    if (!createdPlatforms.includes(platform)) createdPlatforms.push(platform);
    refreshStopCandidates();
    renderCreatedStops();
    render();
    renderStopEdit();
  });
  updateActiveStop(map, null, null);
  const form = document.getElementById('stop-form') as HTMLDivElement;
  const input = document.getElementById('stop-name') as HTMLInputElement;
  input.value = '';
  const lang = effectiveAltLang();
  setAltLangInputs(lang);
  resetStopAltRows(lon, lat);
  for (const id of ['stop-shelter', 'stop-bench', 'stop-bin', 'stop-lit']) {
    const box = document.getElementById(id) as HTMLInputElement | null;
    if (box) box.checked = false;
  }
  const board = document.getElementById('stop-board') as HTMLSelectElement | null;
  if (board) board.value = '';
  syncStopBoardChoice('');
  form.classList.remove('hidden');
  applyStopFormToPlatform(true);
  input.focus();
  setDriveStatus('Платформа добавлена сразу — меняйте название и обустройство, изменения рисуются сразу');
}

/** Синхронизировать большие кнопки выбора табло со скрытым select. */
function syncStopBoardChoice(value?: string): void {
  const board = document.getElementById('stop-board') as HTMLSelectElement | null;
  if (board && value !== undefined) board.value = value;
  const current = board?.value ?? '';
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.board-choice[data-stop-board-value]'))) {
    const on = (btn.dataset.stopBoardValue ?? '') === current;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  }
}

/** Живое применение полей формы «Новая платформа» к уже добавленной платформе. */
function applyStopFormToPlatform(renderNow = true): void {
  if (!pendingStop) return;
  const platform = pendingStop.platform;
  if (!createdPlatforms.includes(platform)) return;
  const input = document.getElementById('stop-name') as HTMLInputElement | null;
  const name = (input?.value ?? '').trim() || pendingStop.defaultName;
  const altTags = readAltNamesFromRows(document.getElementById('stop-alt-rows'));
  const base = rptEnabled ? refinedPlatformTags(name, pendingStop.mode) : defaultPlatformTags(name, pendingStop.mode);
  const tags: Record<string, string> = withAltNames(base, altTags);
  const checked = (id: string): boolean => !!(document.getElementById(id) as HTMLInputElement | null)?.checked;
  if (checked('stop-shelter')) tags.shelter = 'yes';
  if (checked('stop-bench')) tags.bench = 'yes';
  if (checked('stop-bin')) tags.bin = 'yes';
  if (checked('stop-lit')) tags.lit = 'yes';
  const board = (document.getElementById('stop-board') as HTMLSelectElement | null)?.value ?? '';
  if (board) tags.departures_board = board;
  platform.name = name;
  platform.tags = tags;
  refreshStopCandidates();
  renderCreatedStops();
  if (renderNow) render();
  scheduleLocalDraftSave();
}

function applyStopFormToPlatformSoon(): void {
  if (stopFormApplyTimer !== undefined) window.clearTimeout(stopFormApplyTimer);
  stopFormApplyTimer = window.setTimeout(() => {
    stopFormApplyTimer = undefined;
    applyStopFormToPlatform(true);
  }, 160);
}

function hideStopForm(): void {
  closePlatformList();
  if (stopFormApplyTimer !== undefined) {
    window.clearTimeout(stopFormApplyTimer);
    stopFormApplyTimer = undefined;
    applyStopFormToPlatform(false);
  }
  pendingStop = null;
  (document.getElementById('stop-form') as HTMLDivElement).classList.add('hidden');
}

/** «Убрать» в форме новой платформы: удаляет уже добавленную live-платформу. */
function cancelStopForm(): void {
  if (stopFormApplyTimer !== undefined) {
    window.clearTimeout(stopFormApplyTimer);
    stopFormApplyTimer = undefined;
  }
  if (pendingStop) {
    const platform = pendingStop.platform;
    const idx = createdPlatforms.indexOf(platform);
    if (idx >= 0) createdPlatforms.splice(idx, 1);
    if (selectedDraftPlatform === platform) selectedDraftPlatform = null;
    const last = history[history.length - 1];
    if (last && last.label === 'платформа «' + pendingStop.defaultName + '»') history.pop();
    pendingStop = null;
  }
  hideStopForm();
  updateActiveStop(map, null, null);
  refreshStopCandidates();
  renderCreatedStops();
  render();
  renderStopEdit();
  renderHistory();
  setDriveStatus('Новая платформа убрана');
}

function renderCreatedStops(): void {
  const box = document.getElementById('new-stops') as HTMLDivElement;
  updateExportButton();
  box.textContent = '';
  for (const stop of createdStops) {
    const row = document.createElement('div');
    row.className = 'row created-stop';
    row.style.cursor = 'pointer';
    row.title = 'Выбрать остановку';
    row.addEventListener('click', (event) => {
      if (event.target instanceof HTMLButtonElement) return;
      selectCreated(stop);
    });
    const label = document.createElement('span');
    label.textContent = '• ' + stop.name;
    label.title = stop.mode + ' · ' + stop.lat.toFixed(5) + ', ' + stop.lon.toFixed(5);
    row.appendChild(label);

    if (stop.platform) {
      const mark = document.createElement('span');
      mark.className = 'platform-mark';
      mark.textContent = '▭ платформа';
      mark.title = 'Платформа добавлена, отношение остановки создано';
      row.appendChild(mark);
    } else {
      const addPlatform = document.createElement('button');
      addPlatform.className = 'stop-remove';
      addPlatform.textContent = '▭';
      addPlatform.title = 'Добавить платформу и отношение остановки';
      addPlatform.addEventListener('click', () => beginPlatform(stop));
      row.appendChild(addPlatform);
    }

    const remove = document.createElement('button');
    remove.className = 'stop-remove';
    remove.textContent = '×';
    remove.title = 'Удалить новую остановку';
    remove.addEventListener('click', () => {
      const index = createdStops.indexOf(stop);
      if (index >= 0) createdStops.splice(index, 1);
      renderCreatedStops();
      updateNewStops(map, createdStops);
    });
    row.append(remove);
    box.appendChild(row);
  }
  for (const platform of createdPlatforms) {
    const row = document.createElement('div');
    row.className = 'row created-stop';
    row.style.cursor = 'pointer';
    row.title = 'Выбрать платформу';
    row.addEventListener('click', (event) => {
      if (event.target instanceof HTMLButtonElement) return;
      selectDraftPlatform(platform);
    });
    const label = document.createElement('span');
    label.textContent = '▭ ' + platform.name;
    const amenity = ['shelter', 'bench', 'bin', 'lit', 'departures_board']
      .filter((key) => platform.tags?.[key] && platform.tags[key] !== 'no')
      .map((key) => ({ shelter: 'навес', bench: 'скамейка', bin: 'мусорка', lit: 'свет', departures_board: 'табло' }[key] ?? key));
    label.title = 'Новая платформа' + (amenity.length ? ' · ' + amenity.join(', ') : '');
    row.appendChild(label);
    const remove = document.createElement('button');
    remove.className = 'stop-remove';
    remove.textContent = '×';
    remove.title = 'Удалить новую платформу';
    remove.addEventListener('click', () => {
      const index = createdPlatforms.indexOf(platform);
      if (index >= 0) createdPlatforms.splice(index, 1);
      if (selectedDraftPlatform === platform) selectedDraftPlatform = null;
      renderCreatedStops();
      refreshStopCandidates();
      render();
      renderStopEdit();
    });
    row.appendChild(remove);
    box.appendChild(row);
  }
  updateNewPlatforms(map, [
    ...createdStops
      .filter((stop) => stop.platform)
      .map((stop) => ({ ...stop.platform!, name: stop.name, tags: stop.platform?.tags })),
    ...createdPlatforms.map((platform) => ({
      lon: platform.lon,
      lat: platform.lat,
      name: platform.name,
      tempId: platform.tempId,
      tags: platform.tags,
    })),
  ]);
}

function platformLinkedStop(platform: ExistingPlatformSel): StopCandidate | null {
  for (const relation of data.relations.values()) {
    if (relation.tags['public_transport'] !== 'stop_area' || deletedRelations.has(relation.id)) continue;
    const hasPlatform = relation.members.some(
      (member) => member.type === platform.type && member.ref === platform.id,
    );
    if (!hasPlatform) continue;
    for (const member of relation.members) {
      if (member.type !== 'node') continue;
      const stop = stopCandidates.find((item) => item.node.id === member.ref);
      if (stop) return stop;
    }
  }
  // Связь, созданная в черновике (ещё не в OSM).
  const draftArea = newAreas.find((area) => area.platformType === platform.type && area.platformId === platform.id);
  if (draftArea) {
    const stop = stopCandidates.find((item) => item.node.id === draftArea.stopId);
    if (stop) return stop;
  }
  // Нет stop_area (например, старая пара stop_position + platform в маршруте):
  // считаем парной ближайшую stop_position, для которой эта платформа — ближайшая.
  const byPair = stopCandidates.find((stop) =>
    stop.platform && stop.platform.type === platform.type && stop.platform.id === platform.id);
  if (byPair) return byPair;
  return nearbyStopFor(platform);
}

function nearbyStopFor(platform: ExistingPlatformSel): StopCandidate | null {
  let best: StopCandidate | null = null;
  let bestDist = 30;
  for (const stop of stopCandidates) {
    const d = distanceMeters([stop.lon, stop.lat], [platform.lon, platform.lat]);
    if (d <= bestDist) {
      bestDist = d;
      best = stop;
    }
  }
  return best;
}

function draftPlatformFor(stopId: number): CreatedPlatformNode | undefined {
  return createdPlatforms.find((platform) => platform.stopId === stopId);
}

function platformRelationExists(stopId: number): boolean {
  return coveredStops().has(stopId);
}

function stopAreaRelationFor(stopId: number): OsmRelation | null {
  for (const relation of data.relations.values()) {
    if (relation.tags['public_transport'] !== 'stop_area' || deletedRelations.has(relation.id)) continue;
    if (relation.members.some((member) => member.type === 'node' && member.ref === stopId)) return relation;
  }
  return null;
}
/** Все существующие stop_area, содержащие платформу (кроме помеченных к удалению). */
function stopAreaRelationsForPlatform(platform: { type: 'node' | 'way'; id: number }): OsmRelation[] {
  const out: OsmRelation[] = [];
  for (const relation of data.relations.values()) {
    if (relation.tags['public_transport'] !== 'stop_area' || deletedRelations.has(relation.id)) continue;
    if (relation.members.some((member) => member.type === platform.type && member.ref === platform.id)) out.push(relation);
  }
  return out;
}
function stopAreaDraftsForPlatform(platform: { type: 'node' | 'way'; id: number }): StopAreaDraft[] {
  return newAreas.filter((area) => area.platformType === platform.type && area.platformId === platform.id);
}
/** Все существующие stop_area, содержащие stop_position (или куда он добавлен черновиком). */
function stopAreaRelationIdsForStop(stopId: number): number[] {
  const ids = new Set<number>();
  for (const relation of data.relations.values()) {
    if (relation.tags['public_transport'] !== 'stop_area' || deletedRelations.has(relation.id)) continue;
    if (relation.members.some((member) => member.type === 'node' && member.ref === stopId)) ids.add(relation.id);
  }
  for (const [areaId, stopIds] of addedAreaStops) {
    if (stopIds.includes(stopId) && data.relations.has(areaId) && !deletedRelations.has(areaId)) ids.add(areaId);
  }
  return [...ids];
}
function stopAreaDraftsForStop(stopId: number): StopAreaDraft[] {
  return newAreas.filter((area) => area.stopId === stopId || area.extraStopIds?.includes(stopId));
}

function stopAreaStatusText(stopId: number): string {
  const relation = stopAreaRelationFor(stopId);
  if (relation) return 'есть · #' + relation.id + (relation.tags.name ? ' «' + relation.tags.name + '»' : '');
  for (const [areaId, stopIds] of addedAreaStops) {
    if (!stopIds.includes(stopId)) continue;
    const area = data.relations.get(areaId);
    if (area) return 'есть · #' + area.id + (area.tags.name ? ' «' + area.tags.name + '»' : '');
  }
  const draft = newAreas.find((area) => area.stopId === stopId);
  if (draft) return 'есть · новый черновик';
  return 'нет';
}
function draftAreaForStop(stopId: number): StopAreaDraft | undefined {
  return newAreas.find((area) => area.stopId === stopId);
}
/** Существующее stop_area, в которое автосозданный стоп был добавлен через addedAreaStops. */
function addedAreaForStop(stopId: number): { relation: OsmRelation; platform?: PlatformRef } | null {
  for (const [areaId, stopIds] of addedAreaStops) {
    if (!stopIds.includes(stopId)) continue;
    const relation = data.relations.get(areaId);
    if (!relation) continue;
    const platformMember = relation.members.find((member) =>
      (member.type === 'node' || member.type === 'way') && member.role.startsWith('platform'));
    return {
      relation,
      platform: platformMember
        ? { type: platformMember.type as 'node' | 'way', id: platformMember.ref }
        : undefined,
    };
  }
  return null;
}
function platformRefText(ref: { type: 'node' | 'way'; id: number }): string {
  const tags = ref.type === 'node' ? data.nodes.get(ref.id)?.tags : data.ways.get(ref.id)?.tags;
  const name = tags?.name?.trim();
  return (ref.type === 'way' ? 'линия #' : 'точка #') + ref.id + (name ? ' «' + name + '»' : '');
}

function coveredStops(): Set<number> {
  const covered = new Set<number>();
  for (const relation of data.relations.values()) {
    if (relation.tags['public_transport'] !== 'stop_area' || deletedRelations.has(relation.id)) continue;
    for (const member of relation.members) {
      if (member.type === 'node') covered.add(member.ref);
    }
  }
  for (const area of newAreas) covered.add(area.stopId);
  for (const stopIds of addedAreaStops.values()) {
    for (const stopId of stopIds) covered.add(stopId);
  }
  return covered;
}

/**
 * Единая живая точка для любого узла: существующие OSM-точки, перенесённые
 * (movedStops) и новые (createdStops/createdPlatforms, отрицательные id)
 * читаются через один резолвер — геометрия всегда актуальна.
 */
function liveNodePoint(id: number): LonLat | null {
  const moved = movedStops.get(id);
  if (moved) return [moved.lon, moved.lat];
  const created = createdStops.find((item) => item.tempId === id);
  if (created) return [created.lon, created.lat];
  const ownPlatform = createdStops.find((item) => item.platform?.tempId === id)?.platform;
  if (ownPlatform) return [ownPlatform.lon, ownPlatform.lat];
  const draftPlatform = createdPlatforms.find((item) => item.tempId === id);
  if (draftPlatform) return [draftPlatform.lon, draftPlatform.lat];
  const node = data.nodes.get(id);
  return node ? [node.lon, node.lat] : null;
}
function livePlatformPoint(ref: PlatformRef, target?: LonLat): LonLat | null {
  if (ref.type === 'node') return liveNodePoint(ref.id);
  if (target) {
    const nearest = nearestPointOnPlatform(data, ref, target);
    if (nearest) return nearest;
  }
  return platformPoint(data, ref);
}
function stopCoords(stop: StopCandidate): [number, number] {
  return liveNodePoint(stop.node.id) ?? [stop.lon, stop.lat];
}
/** Перенести узел (существующий): обновляем и movedStops, и координаты в data.nodes,
 *  чтобы геометрия way и все читатели data.nodes видели новое положение. */
function setNodeMovedPoint(id: number, point: { lon: number; lat: number } | null): void {
  const node = data.nodes.get(id);
  if (point) {
    if (node && !nodeOriginalCoords.has(id)) nodeOriginalCoords.set(id, { lon: node.lon, lat: node.lat });
    movedStops.set(id, point);
    if (node) { node.lon = point.lon; node.lat = point.lat; }
  } else {
    movedStops.delete(id);
    const orig = nodeOriginalCoords.get(id);
    if (node && orig) { node.lon = orig.lon; node.lat = orig.lat; }
    nodeOriginalCoords.delete(id);
  }
}
/** После перезагрузки/слияния данных вернуть перенесённым узлам их локальные координаты. */
function reapplyMovedNodes(): void {
  for (const [id, point] of movedStops) {
    const node = data.nodes.get(id);
    if (!node) continue;
    if (!nodeOriginalCoords.has(id)) nodeOriginalCoords.set(id, { lon: node.lon, lat: node.lat });
    node.lon = point.lon;
    node.lat = point.lat;
  }
}
/** После перезагрузки/слияния данных вернуть все локальные правки дорог: новые узлы и изменённые way. */
function reapplyRoadEdits(): void {
  reapplyMovedNodes();
  for (const node of createdRoadNodes) data.nodes.set(node.id, node);
  // Правленые теги существующих узлов (например, перевод перехода на новую схему)
  // тоже могли быть перезаписаны свежими данными при догрузке области.
  for (const [id, tags] of editedNodes) {
    const node = data.nodes.get(id);
    if (node) node.tags = { ...tags };
  }
  for (const [id, tags] of editedRelations) {
    const relation = data.relations.get(id);
    if (relation) relation.tags = { ...tags };
  }
  for (const [wayId, nodes] of editedWayNodes) {
    const way = data.ways.get(wayId);
    if (way) way.nodes = nodes.slice();
  }
}

function wayCenter(wayId: number): [number, number] | null {
  const way = data.ways.get(wayId);
  if (!way) return null;
  const coords = wayCoords(way, data);
  if (coords.length === 0) return null;
  let lon = 0;
  let lat = 0;
  for (const c of coords) { lon += c[0]; lat += c[1]; }
  return [lon / coords.length, lat / coords.length];
}

interface OutlineGroup {
  points: [number, number][];
  active: boolean;
  kind: 'existing' | 'new' | 'pair';
  id?: number;
  name?: string;
}

function collectOutlineGroups(): OutlineGroup[] {
  const groups: OutlineGroup[] = [];
  const covered = coveredStops();
  const selectedNodeIds = new Set<number>();
  let selectedPlatform: { type: 'node' | 'way'; id: number } | null = null;
  if (selectedStop) {
    selectedNodeIds.add(selectedStop.node.id);
    if (selectedStop.platform) selectedPlatform = selectedStop.platform;
  }
  if (selectedExistingPlatform) {
    if (selectedExistingPlatform.type === 'node') selectedNodeIds.add(selectedExistingPlatform.id);
    selectedPlatform = { type: selectedExistingPlatform.type, id: selectedExistingPlatform.id };
  }
  if (selectedCreated) selectedNodeIds.add(selectedCreated.tempId);
  if (selectedNewPlatform?.platform) selectedNodeIds.add(selectedNewPlatform.platform.tempId);
  if (selectedDraftPlatform) selectedNodeIds.add(selectedDraftPlatform.tempId);
  const isAreaActive = (stopId: number | null, platformType?: string, platformId?: number): boolean => {
    if (stopId !== null && selectedNodeIds.has(stopId)) return true;
    if (selectedPlatform && platformType && platformId !== undefined) {
      return selectedPlatform.type === platformType && selectedPlatform.id === platformId;
    }
    return false;
  };

  for (const relation of data.relations.values()) {
    if (relation.tags['public_transport'] !== 'stop_area' || deletedRelations.has(relation.id)) continue;
    const points: [number, number][] = [];
    let active = false;
    for (const member of relation.members) {
      if (member.type === 'node') {
        const node = data.nodes.get(member.ref);
        if (!node || deletedStops.has(node.id)) continue;
        if (selectedNodeIds.has(node.id)) active = true;
        const moved = movedStops.get(node.id);
        points.push(moved ? [moved.lon, moved.lat] : [node.lon, node.lat]);
      } else if (member.type === 'way') {
        const center = wayCenter(member.ref);
        if (center) points.push(center);
        if (selectedPlatform && selectedPlatform.type === 'way' && selectedPlatform.id === member.ref) {
          active = true;
        }
      }
    }
    if (points.length >= 2) {
      groups.push({
        points,
        active,
        kind: 'existing',
        id: relation.id,
        name: relation.tags.name ?? '',
      });
    }
  }

  for (const platform of createdPlatforms) {
    const node = data.nodes.get(platform.stopId);
    if (!node || deletedStops.has(node.id)) continue;
    const moved = movedStops.get(node.id);
    groups.push({
      points: [moved ? [moved.lon, moved.lat] : [node.lon, node.lat], [platform.lon, platform.lat]],
      active: isAreaActive(node.id, 'node', platform.tempId) || isAreaActive(platform.stopId),
      kind: 'new',
      id: undefined,
      name: platform.name,
    });
  }

  for (const stop of createdStops) {
    if (stop.platform) {
      groups.push({
        points: [[stop.lon, stop.lat], [stop.platform.lon, stop.platform.lat]],
        active: isAreaActive(stop.tempId, 'node', stop.platform.tempId),
        kind: 'new',
        id: stop.areaId,
        name: stop.name,
      });
    }
  }

  // черновики stop_area живут только в newAreas: остановка и платформа могут быть и новыми
  for (const area of newAreas) {
    let stopPoint: [number, number] | null = null;
    const node = data.nodes.get(area.stopId);
    if (node) {
      if (deletedStops.has(node.id)) continue;
      const moved = movedStops.get(node.id);
      stopPoint = moved ? [moved.lon, moved.lat] : [node.lon, node.lat];
    } else {
      const created = createdStops.find((item) => item.tempId === area.stopId);
      if (created) stopPoint = [created.lon, created.lat];
    }
    if (!stopPoint) continue;

    let platformPointValue: [number, number] | null = null;
    platformPointValue = livePlatformPoint({ type: area.platformType, id: area.platformId });
    if (!platformPointValue) continue;

    groups.push({
      points: [stopPoint, platformPointValue],
      active: isAreaActive(area.stopId, area.platformType, area.platformId),
      kind: 'new',
      id: area.id,
      name: area.name,
    });
  }

  for (const stop of stopCandidates) {
    if (!stop.platform || covered.has(stop.node.id) || deletedStops.has(stop.node.id)) continue;
    const point = livePlatformPoint(stop.platform);
    if (point) {
      groups.push({
        points: [stopCoords(stop), point],
        active: isAreaActive(stop.node.id, stop.platform.type, stop.platform.id),
        kind: 'pair',
        id: undefined,
        name: stop.label,
      });
    }
  }
  return groups;
}

function renderOutlines(): void {
  outlineCache = collectOutlineGroups();
  updateStopAreas(map, outlineCache);
}

/** Один и тот же набор тегов (порядок ключей не важен). */
function sameTags(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}

/** Запомнить правку полного набора; совпало с исходным — правки нет. */
function rememberTags(
  edited: Map<number, Record<string, string>>,
  id: number,
  tags: Record<string, string>,
  original: Record<string, string>,
): void {
  if (sameTags(tags, original)) edited.delete(id);
  else edited.set(id, { ...tags });
}

interface StopTagTarget {
  /** ключ объекта: при смене выбора строки тегов перерисовываются */
  key: string;
  /** подпись блока: «Теги остановки», «Теги платформы», «Теги отношения остановки» */
  title: string;
  /** имя объекта для истории правок */
  name: string;
  getTags: () => Record<string, string>;
  setTags: (tags: Record<string, string>) => void;
}

/** Объект, теги которого показывает панель: остановка, платформа или stop_area. */
function resolveStopTagTarget(): StopTagTarget | null {
  if (selectedArea) {
    if (selectedArea.kind === 'pair') return null;
    const id = selectedArea.id;
    if (!Number.isFinite(id)) return null;
    const relation = data.relations.get(id);
    if (relation) {
      return {
        key: 'relation:' + id,
        title: 'Теги отношения остановки',
        name: relation.tags.name || selectedArea.name || ('#' + id),
        getTags: () => ({ ...(editedRelations.get(id) ?? relation.tags) }),
        setTags: (tags) => rememberTags(editedRelations, id, tags, relation.tags),
      };
    }
    const area = newAreas.find((item) => item.id === id);
    if (area) {
      return {
        key: 'draft-area:' + id,
        title: 'Теги отношения остановки',
        name: area.name,
        getTags: () => ({ ...(area.tags ?? defaultAreaTags(area.name)) }),
        setTags: (tags) => { area.tags = { ...tags }; },
      };
    }
    const owner = createdStops.find((stop) => stop.areaId === id && !!stop.platform);
    if (owner) {
      return {
        key: 'created-area:' + id,
        title: 'Теги отношения остановки',
        name: owner.name,
        getTags: () => ({ ...(createdAreaTags.get(id) ?? defaultAreaTags(owner.name)) }),
        setTags: (tags) => { createdAreaTags.set(id, { ...tags }); },
      };
    }
    return null;
  }

  if (selectedExistingPlatform) {
    const id = selectedExistingPlatform.id;
    const name = selectedExistingPlatform.name;
    if (selectedExistingPlatform.type === 'node') {
      const node = data.nodes.get(id);
      if (!node) return null;
      return {
        key: 'platform-node:' + id,
        title: 'Теги платформы',
        name,
        getTags: () => ({ ...(editedNodes.get(id) ?? node.tags) }),
        setTags: (tags) => rememberTags(editedNodes, id, tags, node.tags),
      };
    }
    const way = data.ways.get(id);
    if (!way) return null;
    return {
      key: 'platform-way:' + id,
      title: 'Теги платформы',
      name,
      getTags: () => ({ ...(editedWays.get(id) ?? way.tags) }),
      setTags: (tags) => rememberTags(editedWays, id, tags, way.tags),
    };
  }

  if (selectedNewPlatform?.platform) {
    const owner = selectedNewPlatform;
    const platform = selectedNewPlatform.platform;
    return {
      key: 'created-platform:' + platform.tempId,
      title: 'Теги платформы',
      name: owner.name,
      getTags: () => ({ ...(platform.tags ?? defaultPlatformTags(owner.name, owner.mode)) }),
      setTags: (tags) => { platform.tags = { ...tags }; },
    };
  }

  if (selectedDraftPlatform) {
    const platform = selectedDraftPlatform;
    return {
      key: 'draft-platform:' + platform.tempId,
      title: 'Теги платформы',
      name: platform.name,
      getTags: () => ({ ...(platform.tags ?? defaultPlatformTags(platform.name, platform.mode)) }),
      setTags: (tags) => { platform.tags = { ...tags }; },
    };
  }

  if (selectedCreated) {
    const created = selectedCreated;
    return {
      key: 'created-stop:' + created.tempId,
      title: 'Теги остановки',
      name: created.name,
      getTags: () => ({ ...(created.tags ?? defaultStopTags(created)) }),
      setTags: (tags) => { created.tags = { ...tags }; },
    };
  }

  if (selectedStop) {
    const node = selectedStop.node;
    return {
      key: 'stop-node:' + node.id,
      title: 'Теги остановки',
      name: selectedStop.label,
      getTags: () => ({ ...(editedNodes.get(node.id) ?? node.tags) }),
      setTags: (tags) => rememberTags(editedNodes, node.id, tags, node.tags),
    };
  }
  return null;
}

const STOP_TAG_HINTS: Record<string, string> = {
  name: 'название',
  'name:ru': 'название',
  'name:tt': 'исем',
  ref: 'номер',
  local_ref: '1',
  route_ref: '5;12',
  shelter: 'yes/no',
  bench: 'yes/no',
  lit: 'yes/no',
  bin: 'yes/no',
  tactile_paving: 'yes/no',
  wheelchair: 'yes/no',
  covered: 'yes/no',
  indoor: 'yes/no',
  network: 'city',
  operator: 'МУП «Метроэлектротранс»',
  zone: '1',
  seats: '12',
  departure_board: 'yes',
  layer: '0',
  area: 'no',
  public_transport: 'platform',
  railway: 'tram_stop',
  highway: 'bus_stop',
  amenity: 'shelter',
  'opening_hours': '24/7',
  'payment:cash': 'yes',
  departures_board: 'realtime',
};

function stopTagPlaceholder(key: string): string {
  return STOP_TAG_HINTS[key.trim()] ?? '';
}

/** Строки тегов выбранного объекта; живут, пока не сменился выбор. */
let stopTagRows: RouteTagRow[] = [];
let stopTagsTargetKey: string | null = null;
/** Полный набор тегов на момент последней записи в историю. */
let stopTagsBaseline: Record<string, string> = {};

function stopTagsFromRows(): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const row of stopTagRows) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (!key || !value) continue;
    tags[key] = value;
  }
  return tags;
}

function applyStopTags(): void {
  const target = resolveStopTagTarget();
  if (!target) return;
  target.setTags(stopTagsFromRows());
  syncSelectedStopNamesFromTags();
  updateExportButton();
  // Если у остановки/платформы поменяли имя, авто-теги from/to маршрута должны обновиться.
  updateAutoRouteTags();
}

/** Правка одного поля: в историю попадает весь набор тегов до/после. */
function commitStopTags(field: string): void {
  const target = resolveStopTagTarget();
  if (!target) return;
  const after = target.getTags();
  const before = stopTagsBaseline;
  if (sameTags(before, after)) return;
  stopTagsBaseline = after;
  const name = target.name;
  const label = 'тег ' + field + ' у «' + name + '»';
  pushHistory(label, () => {
    target.setTags({ ...before });
    stopTagsTargetKey = null;
    updateExportButton();
    updateAutoRouteTags();
    renderStopTags();
  }, () => {
    target.setTags({ ...after });
    stopTagsTargetKey = null;
    updateExportButton();
    updateAutoRouteTags();
    renderStopTags();
  });
  renderStopVisualEditor();
}

const STOP_VISUAL_BOOL_FIELDS: Array<{ key: string; label: string }> = [
  { key: 'shelter', label: '⛱ Навес' },
  { key: 'bench', label: '🪑 Скамейка' },
  { key: 'bin', label: '🗑 Мусорка' },
  { key: 'lit', label: '💡 Освещение' },
  { key: 'tactile_paving', label: '🦯 Тактильная плитка' },
  { key: 'wheelchair', label: '♿ Доступно для колясок' },
];
const STOP_VISUAL_MODE_FIELDS: Array<{ key: string; label: string }> = [
  { key: 'bus', label: '🚌 Автобус' },
  { key: 'tram', label: '🚋 Трамвай' },
  { key: 'trolleybus', label: '🚎 Троллейбус' },
  { key: 'train', label: '🚆 Поезд' },
  { key: 'subway', label: '🚇 Метро' },
];
const STOP_BOARD_VALUES: Array<{ value: string; label: string }> = [
  { value: '', label: '— не указано —' },
  { value: 'realtime', label: '📟 Онлайн-табло (realtime)' },
  { value: 'delay', label: '⏱ Задержки (delay)' },
  { value: 'timetable', label: '📋 Расписание (timetable)' },
  { value: 'no', label: '🚫 Нет (no)' },
];

function stopTagRowsFromTags(tags: Record<string, string>): RouteTagRow[] {
  const rows = Object.entries(tags).map(([key, value]) => ({ key, value }));
  if (rows.length === 0) rows.push({ key: '', value: '' });
  return rows;
}

function stopVisualKind(target: StopTagTarget): 'platform' | 'stop' | 'area' {
  if (target.key.startsWith('platform') || target.key.includes('platform')) return 'platform';
  if (target.key.includes('stop-node') || target.key.includes('created-stop')) return 'stop';
  return 'area';
}

function pruneEmptyStopTags(tags: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    const k = key.trim();
    const v = String(value ?? '').trim();
    if (k && v) out[k] = v;
  }
  return out;
}

/** Живое обновление текстового поля визуального редактора (история — по change). */
function applyStopVisualLive(mutate: (tags: Record<string, string>) => void): void {
  const target = resolveStopTagTarget();
  if (!target) return;
  const next = { ...target.getTags() };
  mutate(next);
  target.setTags(pruneEmptyStopTags(next));
  syncSelectedStopNamesFromTags();
  stopTagRows = stopTagRowsFromTags(target.getTags());
  updateExportButton();
  updateAutoRouteTags();
}

/** Дискретный визуальный элемент (тумблер/селект): сразу в историю. */
function applyStopVisualDiscrete(field: string, mutate: (tags: Record<string, string>) => void): void {
  const target = resolveStopTagTarget();
  if (!target) return;
  const next = { ...target.getTags() };
  mutate(next);
  const cleaned = pruneEmptyStopTags(next);
  if (sameTags(target.getTags(), cleaned)) return;
  target.setTags(cleaned);
  syncSelectedStopNamesFromTags();
  stopTagRows = stopTagRowsFromTags(cleaned);
  updateExportButton();
  updateAutoRouteTags();
  commitStopTags(field);
  renderStopTagRows();
  renderStopVisualEditor();
  render();
}

function commitStopVisualTextField(field: string): void {
  const target = resolveStopTagTarget();
  if (!target) return;
  const cleaned = pruneEmptyStopTags(target.getTags());
  if (!sameTags(target.getTags(), cleaned)) target.setTags(cleaned);
  stopTagRows = stopTagRowsFromTags(target.getTags());
  updateExportButton();
  updateAutoRouteTags();
  commitStopTags(field);
  renderStopTagRows();
  render();
}

/** Визуальный редактор общих тегов выбранной остановки/платформы/stop_area. */
function renderStopVisualEditor(): void {
  const box = document.getElementById('stop-visual-tags');
  if (!box) return;
  box.textContent = '';
  const target = resolveStopTagTarget();
  if (!target) return;
  const tags = target.getTags();
  const kind = stopVisualKind(target);
  const addRow = (labelText: string, control: HTMLElement): void => {
    const row = document.createElement('div');
    row.className = 'stop-visual-row';
    const label = document.createElement('span');
    label.textContent = labelText;
    row.append(label, control);
    box.appendChild(row);
  };
  const makeTextInput = (value: string, placeholder: string, field: string, mutate: (tags: Record<string, string>, value: string) => void): HTMLInputElement => {
    const input = document.createElement('input');
    input.type = 'text';
    input.value = value;
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.addEventListener('input', () => applyStopVisualLive((t) => mutate(t, input.value)));
    input.addEventListener('change', () => commitStopVisualTextField(field));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
    });
    return input;
  };

  // Название
  addRow('Название', makeTextInput(tags.name ?? '', 'название', 'name', (t, value) => {
    if (value.trim()) t.name = value;
    else delete t.name;
  }));

  // Дополнительное название name:<lang>
  const altKeys = Object.keys(tags).filter((key) => /^name:[a-z]{2,3}(?:-[a-z0-9]+)?$/i.test(key));
  const preferredLang = effectiveAltLang();
  let altLang = altKeys.includes('name:' + preferredLang) ? preferredLang : (altKeys[0] ? altKeys[0].slice(5) : preferredLang);
  const altWrap = document.createElement('div');
  altWrap.className = 'stop-visual-alt';
  const langInput = document.createElement('input');
  langInput.type = 'text';
  langInput.value = altLang;
  langInput.maxLength = 12;
  langInput.setAttribute('list', 'alt-lang-list');
  langInput.title = 'Код языка дополнительного названия (tt, cv, en…); выбор запоминается';
  langInput.setAttribute('aria-label', 'Язык дополнительного названия');
  const altInput = document.createElement('input');
  altInput.type = 'text';
  altInput.placeholder = 'название на другом языке';
  altInput.autocomplete = 'off';
  altInput.value = tags['name:' + altLang] ?? '';
  altInput.addEventListener('input', () => {
    const code = normalizeLangCode(langInput.value) || 'tt';
    applyStopVisualLive((t) => {
      const key = 'name:' + code;
      if (altInput.value.trim()) t[key] = altInput.value;
      else delete t[key];
    });
  });
  altInput.addEventListener('change', () => {
    const code = normalizeLangCode(langInput.value) || 'tt';
    commitStopVisualTextField('name:' + code);
  });
  langInput.addEventListener('change', () => {
    const code = normalizeLangCode(langInput.value) || 'tt';
    langInput.value = code;
    setAltLangInputs(code);
    try { localStorage.setItem('otc.altLang', code); } catch { /* не критично */ }
    const current = resolveStopTagTarget()?.getTags() ?? {};
    altInput.value = current['name:' + code] ?? '';
  });
  altWrap.append(langInput, altInput);
  addRow('Доп. название', altWrap);

  if (kind === 'platform') {
    // Тип совместимости платформы
    const compat = tags.railway === 'platform' ? 'rail'
      : tags.highway === 'platform' ? 'platform'
        : tags.highway === 'bus_stop' ? 'bus'
          : 'none';
    const typeSelect = document.createElement('select');
    typeSelect.title = 'Тег совместимости платформы';
    for (const [value, label] of [
      ['none', 'только public_transport=platform'],
      ['bus', 'автобус/троллейбус (highway=bus_stop)'],
      ['rail', 'трамвай/ЖД (railway=platform)'],
      ['platform', 'универсальная (highway=platform, PTv3)'],
    ] as Array<[string, string]>) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      typeSelect.appendChild(option);
    }
    typeSelect.value = compat;
    typeSelect.addEventListener('change', () => applyStopVisualDiscrete('тип платформы', (t) => {
      delete t.highway;
      delete t.railway;
      if (typeSelect.value === 'rail') t.railway = 'platform';
      else if (typeSelect.value === 'platform') t.highway = 'platform';
      else if (typeSelect.value === 'bus') t.highway = 'bus_stop';
      // none — только public_transport=platform, без highway/railway
    }));
    addRow('Тип', typeSelect);

    const toggles = document.createElement('div');
    toggles.className = 'stop-visual-toggles';
    for (const item of STOP_VISUAL_BOOL_FIELDS) {
      const raw = (tags[item.key] ?? '').trim().toLowerCase();
      const state = raw === 'yes' ? 'yes' : raw === 'no' ? 'no' : 'unset';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'visual-tag-toggle state-' + state;
      btn.textContent = (state === 'yes' ? '✓ ' : state === 'no' ? '✕ ' : '· ') + item.label;
      btn.title = state === 'yes' ? 'Да (yes) — клик: нет → не указано' : state === 'no' ? 'Нет (no) — клик: не указано' : 'Не указано — клик: да';
      btn.addEventListener('click', () => applyStopVisualDiscrete(item.key, (t) => {
        if (state === 'yes') t[item.key] = 'no';
        else if (state === 'no') delete t[item.key];
        else t[item.key] = 'yes';
      }));
      toggles.appendChild(btn);
    }
    box.appendChild(toggles);

    const boardSelect = document.createElement('select');
    boardSelect.title = 'Тип табло на остановке';
    for (const opt of STOP_BOARD_VALUES) {
      const option = document.createElement('option');
      option.value = opt.value;
      option.textContent = opt.label;
      boardSelect.appendChild(option);
    }
    boardSelect.value = STOP_BOARD_VALUES.some((opt) => opt.value === (tags.departures_board ?? '')) ? (tags.departures_board ?? '') : '';
    boardSelect.addEventListener('change', () => applyStopVisualDiscrete('departures_board', (t) => {
      if (boardSelect.value) t.departures_board = boardSelect.value;
      else delete t.departures_board;
    }));
    addRow('Табло', boardSelect);
  } else if (kind === 'stop') {
    addRow('Номер (ref)', makeTextInput(tags.ref ?? '', 'номер', 'ref', (t, value) => {
      if (value.trim()) t.ref = value;
      else delete t.ref;
    }));
    const toggles = document.createElement('div');
    toggles.className = 'stop-visual-toggles';
    for (const item of STOP_VISUAL_MODE_FIELDS) {
      const raw = (tags[item.key] ?? '').trim().toLowerCase();
      const state = raw === 'yes' ? 'yes' : raw === 'no' ? 'no' : 'unset';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'visual-tag-toggle state-' + state;
      btn.textContent = (state === 'yes' ? '✓ ' : state === 'no' ? '✕ ' : '· ') + item.label;
      btn.title = 'Вид транспорта останова: ' + item.label;
      btn.addEventListener('click', () => applyStopVisualDiscrete(item.key, (t) => {
        if (state === 'yes') t[item.key] = 'no';
        else if (state === 'no') delete t[item.key];
        else t[item.key] = 'yes';
      }));
      toggles.appendChild(btn);
    }
    box.appendChild(toggles);
  }
}

function renderStopTagRows(): void {
  const list = document.getElementById('stop-tags');
  if (!list) return;
  list.textContent = '';
  for (const row of stopTagRows) {
    const line = document.createElement('div');
    line.className = 'tag-row';

    const key = document.createElement('input');
    key.className = 'tag-key';
    key.value = row.key;
    key.placeholder = 'ключ';
    key.spellcheck = false;
    key.setAttribute('list', 'stop-tag-keys');
    key.title = row.key;

    const value = document.createElement('input');
    value.className = 'tag-value';
    value.value = row.value;
    value.placeholder = stopTagPlaceholder(row.key);
    value.spellcheck = false;
    value.title = row.value;

    key.addEventListener('input', () => {
      row.key = key.value;
      key.title = key.value;
      value.placeholder = stopTagPlaceholder(row.key);
      applyStopTags();
    });
    key.addEventListener('change', () => commitStopTags(row.key.trim() || 'ключ'));
    value.addEventListener('input', () => {
      row.value = value.value;
      value.title = value.value;
      applyStopTags();
    });
    value.addEventListener('change', () => commitStopTags(row.key.trim() || 'значение'));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'stop-remove';
    remove.textContent = '×';
    remove.title = 'Удалить тег';
    remove.addEventListener('click', () => {
      const index = stopTagRows.indexOf(row);
      if (index >= 0) stopTagRows.splice(index, 1);
      applyStopTags();
      commitStopTags(row.key.trim() || 'значение');
      renderStopTagRows();
      renderStopVisualEditor();
    });

    line.append(key, value, remove);
    list.appendChild(line);
  }
}

/** Показывает теги того объекта, который сейчас выбран в панели «Остановки». */
function renderStopTags(): void {
  const block = document.getElementById('stop-tags-block');
  if (!block) return;
  const target = resolveStopTagTarget();
  if (!target) {
    block.classList.add('hidden');
    stopTagRows = [];
    stopTagsTargetKey = null;
    const visualBox = document.getElementById('stop-visual-tags');
    if (visualBox) visualBox.textContent = '';
    return;
  }
  block.classList.remove('hidden');
  const title = document.getElementById('stop-tags-label');
  if (title) {
    if (proUi) title.textContent = target.title;
    else if (target.title === 'Теги платформы') title.textContent = 'Платформа: что здесь есть?';
    else if (target.title === 'Теги остановки') title.textContent = 'Остановка: что здесь есть?';
    else title.textContent = 'Что здесь есть?';
  }
  if (stopTagsTargetKey === target.key) return;
  stopTagsTargetKey = target.key;
  stopTagsBaseline = target.getTags();
  stopTagRows = stopTagRowsFromTags(stopTagsBaseline);
  renderStopTagRows();
  renderStopVisualEditor();
}

function addStopTag(): void {
  const details = document.getElementById('stop-tags-raw') as HTMLDetailsElement | null;
  if (details) details.open = true;
  stopTagRows.push({ key: '', value: '' });
  renderStopTagRows();
  const inputs = document.querySelectorAll<HTMLInputElement>('#stop-tags .tag-key');
  inputs[inputs.length - 1]?.focus();
}

function renderStopEdit(): void {
  renderStopEditFields();
  renderStopTags();
  renderStopRoutes();
}

/** Транспортные маршруты, в члены которых входит выбранная остановка или платформа. */
function stopServingGroups(ids: Set<string>): RouteGroup[] {
  if (ids.size === 0) return [];
  const relations = [...data.relations.values()];
  // Сопоставляем по id отношения, а не по mode:ref — у маршрута может быть
  // два направления с одинаковым ref (и разными ключами групп).
  const byRelationId = new Map(groupRoutes(relations).map((group) => [group.relation.id, group]));
  const found = new Map<string, RouteGroup>();
  for (const rel of relations) {
    const group = byRelationId.get(rel.id);
    if (!group || !TRANSIT_MODES.has(group.mode)) continue;
    if (!rel.members.some((member) => ids.has(member.type + ':' + member.ref))) continue;
    found.set(group.key, group);
  }
  return [...found.values()].sort((a, b) => routeCollator.compare(a.label || a.name, b.label || b.name));
}

/** Список маршрутов у выбранной остановки/платформы (клик — выбрать маршрут). */
function renderStopRoutes(): void {
  const block = document.getElementById('stop-routes-block');
  const list = document.getElementById('stop-routes');
  if (!block || !list) return;
  // Показываем только маршруты, в которых реально состоит выбранный объект.
  // Не добавляем сюда соседнюю по расстоянию платформу/остановку: иначе у разных
  // точек возникает одинаковый «чужой» список маршрутов.
  const ids = new Set<string>();
  if (selectedStop) {
    ids.add('node:' + selectedStop.node.id);
  } else if (selectedExistingPlatform) {
    ids.add(selectedExistingPlatform.type + ':' + selectedExistingPlatform.id);
  } else {
    block.classList.add('hidden');
    list.textContent = '';
    return;
  }
  const groups = stopServingGroups(ids);
  block.classList.remove('hidden');
  const title = document.getElementById('stop-routes-title');
  if (title) title.textContent = 'Маршруты остановки' + (groups.length > 0 ? ' · ' + groups.length : '');
  block.querySelector('.stop-usage-warning')?.remove();
  if (groups.length > 0) {
    const warning = document.createElement('div');
    warning.className = 'stop-usage-warning';
    warning.textContent = '⚠ Объект входит в маршрутов: ' + groups.length + ' — правка его тегов или удаление затронет все эти маршруты.';
    block.insertBefore(warning, list);
  }
  list.textContent = '';
  if (groups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'stop-routes-empty';
    empty.textContent = 'Среди загруженных маршрутов у этой остановки маршрутов нет';
    list.appendChild(empty);
    return;
  }
  for (const group of groups) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'stop-route-item' + (selectedRouteKey === group.key ? ' active' : '');
    row.title = 'Выбрать маршрут ' + group.label;
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.setProperty('--dot', group.color);
    const ref = document.createElement('span');
    ref.className = 'ref';
    ref.textContent = group.label;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = group.name;
    row.append(dot, ref, name);
    row.addEventListener('click', () => {
      selectRoute(group.key, false);
      setDriveStatus('Выбран маршрут «' + group.label + '»');
      renderStopRoutes();
    });
    list.appendChild(row);
  }
}

function closeStopCard(): void {
  document.getElementById('stop-card-modal')?.classList.add('hidden');
}
function openStopCard(titleText: string, kindLabel: string, ids: Set<string>): void {
  const modal = document.getElementById('stop-card-modal');
  if (!modal) return;
  const title = document.getElementById('stop-card-title');
  const sub = document.getElementById('stop-card-sub');
  const list = document.getElementById('stop-card-routes');
  if (!title || !sub || !list) return;
  title.textContent = titleText;
  sub.textContent = kindLabel + ' · маршруты, которые здесь останавливаются';
  list.textContent = '';
  const groups = stopServingGroups(ids);
  if (groups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'stop-routes-empty';
    empty.textContent = 'Среди загруженных маршрутов эта остановка не найдена';
    list.appendChild(empty);
  } else {
    for (const group of groups) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'stop-route-item';
      row.title = 'Выбрать маршрут ' + group.label;
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.setProperty('--dot', group.color);
      const ref = document.createElement('span');
      ref.className = 'ref';
      ref.textContent = group.label;
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = group.name;
      row.append(dot, ref, name);
      row.addEventListener('click', () => {
        closeStopCard();
        selectRoute(group.key, false);
        void ensureRelationLoaded(group.key);
        setDriveStatus('Выбран маршрут «' + group.label + '»');
      });
      list.appendChild(row);
    }
  }
  modal.classList.remove('hidden');
}
/** Клик по остановке/платформе в режиме просмотра: минимальная карточка со списком маршрутов. */
function openStopCardAt(point: { x: number; y: number }): boolean {
  const box: [[number, number], [number, number]] = [
    [point.x - 16, point.y - 16],
    [point.x + 16, point.y + 16],
  ];
  const pointLayers = ['stops', 'platform-points', 'new-stops-dot', 'new-platforms-dot'];
  const candidates: { layer: string; feature: any; distance: number }[] = [];
  for (const feature of map.queryRenderedFeatures(box, { layers: pointLayers })) {
    const geom = feature.geometry;
    if (!geom || geom.type !== 'Point') continue;
    const pt = map.project(geom.coordinates as [number, number]);
    const distance = Math.hypot(pt.x - point.x, pt.y - point.y);
    if (distance <= 16) candidates.push({ layer: feature.layer.id, feature, distance });
  }
  candidates.sort((a, b) => a.distance - b.distance);
  const best = candidates[0];
  if (best) {
    const id = Number(best.feature.properties?.id);
    if (best.layer === 'stops') {
      const stop = stopCandidates.find((item) => item.node.id === id) ?? null;
      if (stop) {
        openStopCard((stop.label || 'Остановка'), 'Остановка', new Set<string>(['node:' + stop.node.id]));
        return true;
      }
    } else if (best.layer === 'platform-points') {
      const geom = best.feature.geometry;
      const name = String(best.feature.properties?.name ?? '') || ('Платформа ' + id);
      openStopCard(name, 'Платформа', new Set<string>(['node:' + id]));
      return true;
    } else if (best.layer === 'new-stops-dot') {
      const created = createdStops.find((item) => item.tempId === id);
      if (created) {
        const ids = new Set<string>(['node:' + created.tempId]);
        if (created.platform) ids.add('node:' + created.platform.tempId);
        openStopCard(created.name, 'Новая остановка', ids);
        return true;
      }
    } else if (best.layer === 'new-platforms-dot') {
      const owner = createdStops.find((item) => item.platform && item.platform.tempId === id);
      if (owner) {
        openStopCard(owner.name, 'Новая платформа', new Set<string>(['node:' + owner.tempId, 'node:' + id]));
        return true;
      }
      const draft = createdPlatforms.find((item) => item.tempId === id);
      if (draft) {
        openStopCard(draft.name, 'Новая платформа', new Set<string>(['node:' + draft.tempId, 'node:' + draft.stopId]));
        return true;
      }
    }
  }
  // Платформа-линия / полигон.
  const areaFeature = map.queryRenderedFeatures(box, { layers: ['platform-fill', 'platform-line'] })
    .find((item) => Number.isFinite(Number(item.properties?.id)));
  if (areaFeature) {
    const id = Number(areaFeature.properties?.id);
    const platform = platformCandidates.find((item) => item.ref.id === id) ?? null;
    if (platform) {
      const ids = new Set<string>([platform.ref.type + ':' + platform.ref.id]);
      const linked = platformLinkedStop({
        id: platform.ref.id,
        type: platform.ref.type,
        name: platform.label,
        lon: platform.lon,
        lat: platform.lat,
      });
      if (linked) {
        ids.add('node:' + linked.node.id);
        if (linked.platform) ids.add(linked.platform.type + ':' + linked.platform.id);
      }
      openStopCard(platform.label, 'Платформа', ids);
      return true;
    }
  }
  return false;
}

/** Подсказка для кнопки «Переместить» с клавишами M / Esc. */
function moveButtonTooltip(moving: boolean, disabledReason = ''): string {
  if (disabledReason) return disabledReason;
  return moving
    ? 'Отменить перемещение (M или Esc)'
    : 'Переместить (M) · затем кликните новое место на карте; отмена — M или Esc';
}

/** Подсказка для кнопки «Удалить» с клавишей Delete. */
function deleteButtonTooltip(deleted: boolean, disabledReason = '', draftObject = false): string {
  if (disabledReason) return disabledReason;
  if (draftObject) return 'Удалить из черновика (Delete) — в OSM не попадёт';
  return deleted
    ? 'Вернуть (Delete) — снять пометку на удаление'
    : 'Удалить (Delete) — пометка в черновике; в OSM уйдёт только после загрузки, повторное нажатие вернёт';
}

function renderStopEditFields(): void {
  const section = document.getElementById('stop-edit') as HTMLElement;
  const moveButton = document.getElementById('stop-move') as HTMLButtonElement;
  const deleteButton = document.getElementById('stop-delete') as HTMLButtonElement;
  const areaButton = document.getElementById('stop-area') as HTMLButtonElement;
  const makeExistingBtn = document.getElementById('make-platform-existing') as HTMLButtonElement | null;
  if (makeExistingBtn) { makeExistingBtn.classList.add('hidden'); makeExistingBtn.disabled = true; }
  const removeAreaBtn = document.getElementById('stop-area-remove') as HTMLButtonElement | null;
  const setRemoveArea = (visible: boolean, label = 'разрушить', title = 'Удалить отношение остановки (stop_area)'): void => {
    if (!removeAreaBtn) return;
    removeAreaBtn.classList.toggle('hidden', !visible);
    removeAreaBtn.disabled = !visible;
    removeAreaBtn.textContent = label;
    removeAreaBtn.title = title;
  };
  setRemoveArea(false);
  section.classList.toggle('area-mode', !!selectedArea);

  if (selectedArea) {
    section.classList.remove('hidden');
    const titleEl = document.getElementById('stop-edit-title') as HTMLElement;
    const metaEl = document.getElementById('stop-edit-meta') as HTMLElement;
    const prefix = selectedArea.kind === 'existing'
      ? 'Отношение остановки «'
      : selectedArea.kind === 'pair' ? 'Пара «' : 'Новое отношение «';
    titleEl.textContent = prefix + (selectedArea.name || 'без названия') + '»'
      + (selectedArea.id ? ' · #' + selectedArea.id : '');
    metaEl.textContent = selectedArea.kind === 'pair'
      ? 'отношения остановки ещё нет'
      : selectedArea.kind === 'existing'
        ? (Number.isFinite(selectedArea.id) && deletedRelations.has(Number(selectedArea.id))
          ? 'будет удалено при экспорте'
          : 'отношение из OSM')
        : 'черновик, ещё не залит';
    const areaDeleteButton = document.getElementById('area-delete') as HTMLButtonElement | null;
    if (areaDeleteButton) {
      const id = Number(selectedArea.id ?? NaN);
      areaDeleteButton.disabled = selectedArea.kind === 'pair'
        || (selectedArea.kind === 'existing' && Number.isFinite(id) && deletedRelations.has(id));
      areaDeleteButton.textContent = selectedArea.kind === 'existing' ? 'Удалить отношение' : 'Удалить черновик';
    }
    updateExportButton();
    return;
  }

  if (selectedExistingPlatform) {
    const platform = selectedExistingPlatform;
    const linkedStop = platformLinkedStop(platform);
    const nearby = nearbyStopFor(platform);
    section.classList.remove('hidden');
    (document.getElementById('stop-edit-title') as HTMLElement).textContent =
      'Платформа «' + platform.name + '» · #' + platform.id;
    const metaElPlatform = document.getElementById('stop-edit-meta') as HTMLElement;
    metaElPlatform.textContent =
      'остановка: ' + (linkedStop ? linkedStop.label + ' #' + linkedStop.node.id : 'нет')
      + ' · отношение остановки: ' + (linkedStop ? stopAreaStatusText(linkedStop.node.id) : 'нет')
      + (!linkedStop && nearby ? ' · рядом «' + nearby.label + '» без отношения остановки' : '');
    if (linkedStop) {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'link-btn';
      link.textContent = 'выбрать остановку';
      link.title = 'Открыть панель остановки #' + linkedStop.node.id;
      link.addEventListener('click', () => selectStop(linkedStop));
      metaElPlatform.append(' · ', link);
    }
    const makeStopButton = document.getElementById('make-stop') as HTMLButtonElement;
    makeStopButton.title = linkedStop
      ? 'Добавить ещё одну stop_position для платформы «' + platform.name + '»'
      : 'Поставить stop_position для этой платформы';
    const canEdit = platform.type === 'node';
    const platformAreas = stopAreaRelationsForPlatform(platform);
    const platformDrafts = stopAreaDraftsForPlatform(platform);
    setRemoveArea(
      platformAreas.length > 0 || platformDrafts.length > 0,
      platformAreas.length === 0 && platformDrafts.length > 0 ? 'удалить черновик' : 'разрушить',
      platformAreas.length > 0
        ? 'Удалить отношение остановки #' + platformAreas.map((rel) => rel.id).join(', #') + ' — уйдёт при экспорте/загрузке'
        : 'Удалить черновик отношения остановки',
    );
    const platformMoving = !!moveTargetExistingPlatform && moveTargetExistingPlatform.id === platform.id;
    moveButton.textContent = 'Переместить';
    moveButton.disabled = !canEdit;
    moveButton.classList.toggle('active', platformMoving && canEdit);
    moveButton.title = moveButtonTooltip(platformMoving && canEdit, canEdit ? '' : 'Перенос платформы-линии пока не поддержан');
    const platformDeleted = deletedStops.has(platform.id);
    deleteButton.textContent = 'Удалить';
    deleteButton.disabled = !canEdit;
    deleteButton.classList.toggle('active', canEdit && platformDeleted);
    deleteButton.title = deleteButtonTooltip(platformDeleted, canEdit ? '' : 'Удаление платформы-линии пока не поддержано');
    areaButton.textContent = 'отношение';
    const hasPlatformArea = platformAreas.length > 0 || platformDrafts.length > 0;
    areaButton.disabled = !linkedStop || hasPlatformArea;
    areaButton.title = hasPlatformArea
      ? 'Отношение остановки для этой платформы уже есть'
      : linkedStop
        ? 'Создать отношение остановки (stop_area) для платформы и stop_position #' + linkedStop.node.id
        : 'Сначала нужна stop_position — нажмите «+ Остановка»';
    (document.getElementById('make-platform') as HTMLButtonElement).disabled = true;
    makeStopButton.disabled = false;
    if (makeExistingBtn) { makeExistingBtn.classList.add('hidden'); makeExistingBtn.disabled = true; }
    updateExportButton();
    return;
  }

  if (selectedNewPlatform && selectedNewPlatform.platform) {
    const owner = selectedNewPlatform;
    section.classList.remove('hidden');
    (document.getElementById('stop-edit-title') as HTMLElement).textContent = 'Платформа «' + owner.name + '» · новая';
    (document.getElementById('stop-edit-meta') as HTMLElement).textContent =
      'остановка: #' + owner.tempId + ' · отношение остановки: есть'
      + (moveTargetNewPlatform === owner ? ' · режим перемещения: кликайте по карте, M или Esc — выключить' : '');
    const platformMoving = moveTargetNewPlatform === owner;
    moveButton.textContent = 'Переместить';
    moveButton.classList.toggle('active', platformMoving);
    moveButton.disabled = false;
    moveButton.title = moveButtonTooltip(platformMoving);
    deleteButton.textContent = 'Удалить';
    deleteButton.classList.remove('active');
    deleteButton.title = deleteButtonTooltip(false, '', true);
    areaButton.disabled = true;
    areaButton.textContent = 'отношение';
    areaButton.title = 'Остановку и платформу можно двигать по отдельности';
    (document.getElementById('make-platform') as HTMLButtonElement).disabled = true;
    (document.getElementById('make-stop') as HTMLButtonElement).disabled = true;
    if (makeExistingBtn) { makeExistingBtn.classList.add('hidden'); makeExistingBtn.disabled = true; }
    updateExportButton();
    return;
  }

  if (selectedCreated) {
    const created = selectedCreated;
    section.classList.remove('hidden');
    (document.getElementById('stop-edit-title') as HTMLElement).textContent =
      'Новая остановка «' + created.name + '»';
    const createdArea = draftAreaForStop(created.tempId);
    const addedArea = addedAreaForStop(created.tempId);
    const linkedPlatform = createdArea
      ? { type: createdArea.platformType, id: createdArea.platformId }
      : addedArea?.platform;
    const metaCreated = document.getElementById('stop-edit-meta') as HTMLElement;
    metaCreated.textContent =
      'платформа: ' + (created.platform
        ? 'новая (черновик)'
        : linkedPlatform ? platformRefText(linkedPlatform) : 'нет')
      + ' · отношение остановки: ' + (created.platform
        ? 'создастся вместе с платформой'
        : createdArea ? 'есть · новый черновик'
          : addedArea ? 'есть · #' + addedArea.relation.id
            + (addedArea.relation.tags.name ? ' «' + addedArea.relation.tags.name + '»' : '') : 'нет')
      + (moveTargetCreated === created ? ' · режим перемещения: кликайте по карте, M или Esc — выключить' : '');
    if (created.platform) {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'link-btn';
      link.textContent = 'выбрать платформу';
      link.addEventListener('click', () => selectCreatedPlatform(created));
      metaCreated.append(' · ', link);
    } else if (createdArea) {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'link-btn';
      link.textContent = 'выбрать платформу';
      link.addEventListener('click', () => selectExistingPlatform({
        id: createdArea.platformId,
        type: createdArea.platformType,
        name: platformRefText({ type: createdArea.platformType, id: createdArea.platformId }).replace(/^.*«|»$/g, ''),
        lon: livePlatformPoint({ type: createdArea.platformType, id: createdArea.platformId })?.[0] ?? created.lon,
        lat: livePlatformPoint({ type: createdArea.platformType, id: createdArea.platformId })?.[1] ?? created.lat,
      }));
      metaCreated.append(' · ', link);
    }
    const createdMoving = moveTargetCreated === created;
    moveButton.textContent = 'Переместить';
    moveButton.classList.toggle('active', createdMoving);
    moveButton.disabled = false;
    moveButton.title = moveButtonTooltip(createdMoving);
    deleteButton.textContent = 'Удалить';
    deleteButton.classList.remove('active');
    deleteButton.title = deleteButtonTooltip(false, '', true);
    areaButton.disabled = true;
    areaButton.textContent = 'отношение';
    areaButton.title = 'У новых остановок отношение остановки создаётся вместе с платформой';
    const createdRelations = stopAreaRelationIdsForStop(created.tempId);
    const createdDrafts = stopAreaDraftsForStop(created.tempId);
    setRemoveArea(
      createdRelations.length > 0 || createdDrafts.length > 0,
      createdRelations.length === 0 && createdDrafts.length > 0 ? 'удалить черновик' : 'разрушить',
      createdRelations.length > 0 ? 'Удалить отношение остановки #' + createdRelations.join(', #') : 'Удалить черновик отношения остановки',
    );
    (document.getElementById('make-platform') as HTMLButtonElement).disabled = !!created.platform
      || !!draftAreaForStop(created.tempId) || !!addedAreaForStop(created.tempId);
    (document.getElementById('make-stop') as HTMLButtonElement).disabled = true;
    if (makeExistingBtn) {
      const canPick = !created.platform && !draftAreaForStop(created.tempId) && !addedAreaForStop(created.tempId);
      makeExistingBtn.classList.toggle('hidden', !canPick);
      makeExistingBtn.disabled = !canPick;
    }
    updateExportButton();
    return;
  }

  if (selectedDraftPlatform) {
    const platform = selectedDraftPlatform;
    section.classList.remove('hidden');
    (document.getElementById('stop-edit-title') as HTMLElement).textContent =
      'Платформа «' + platform.name + '» · новая';
    const amenity = Object.entries(platform.tags ?? {})
      .filter(([key, value]) => ['shelter', 'bench', 'bin', 'lit', 'departures_board'].includes(key) && value && value !== 'no')
      .map(([key, value]) => key + '=' + value).join(', ');
    (document.getElementById('stop-edit-meta') as HTMLElement).textContent =
      (platform.stopId > 0 ? 'остановка: #' + platform.stopId : 'stop_position создастся автоматически при выборе платформы на маршруте')
      + (amenity ? ' · ' + amenity : '')
      + (moveTargetDraftPlatform === platform ? ' · режим перемещения: кликайте по карте, M или Esc — выключить' : '');
    const draftPlatformMoving = moveTargetDraftPlatform === platform;
    moveButton.textContent = 'Переместить';
    moveButton.classList.toggle('active', draftPlatformMoving);
    moveButton.disabled = false;
    moveButton.title = moveButtonTooltip(draftPlatformMoving);
    deleteButton.textContent = 'Удалить';
    deleteButton.disabled = false;
    deleteButton.classList.remove('active');
    deleteButton.title = deleteButtonTooltip(false, '', true);
    areaButton.disabled = true;
    areaButton.textContent = 'отношение';
    areaButton.title = 'Отношение остановки уже создано вместе с платформой';
    (document.getElementById('make-platform') as HTMLButtonElement).disabled = true;
    (document.getElementById('make-stop') as HTMLButtonElement).disabled = true;
    if (makeExistingBtn) { makeExistingBtn.classList.add('hidden'); makeExistingBtn.disabled = true; }
    updateExportButton();
    return;
  }

  if (!selectedStop) {
    section.classList.add('hidden');
    return;
  }
  section.classList.remove('hidden');
  const stop = selectedStop;
  const id = stop.node.id;
  const isDeleted = deletedStops.has(id);
  const isMoved = movedStops.has(id);
  const draftArea = draftAreaForStop(id);
  const area = coveredStops().has(id);
  const stopMoving = moveTarget === stop;

  (document.getElementById('stop-edit-title') as HTMLElement).textContent =
    'Остановка «' + stop.label + '» · #' + id;
  const draftPlatform = draftPlatformFor(stop.node.id);
  const platformRef = stop.platform ?? (draftArea ? { type: draftArea.platformType, id: draftArea.platformId } : null);
  const parts: string[] = [
    'платформа: ' + (stop.platform
      ? platformRefText(stop.platform)
      : draftPlatform ? 'новая (черновик)' : platformRef ? platformRefText(platformRef) + ' (выбрана, черновик)' : 'нет'),
    'отношение остановки: ' + stopAreaStatusText(id),
  ];
  if (isMoved) parts.push('перемещена');
  if (isDeleted) parts.push('будет удалена');
  if (stopMoving) parts.push('режим перемещения: кликайте по карте, M или Esc — выключить');
  const metaEl = document.getElementById('stop-edit-meta') as HTMLElement;
  metaEl.textContent = parts.join(' · ');
  if (stop.platform) {
    const point = livePlatformPoint(stop.platform);
    if (point) {
      const name = stop.platform.type === 'node'
        ? (data.nodes.get(stop.platform.id)?.tags.name ?? stop.label)
        : (data.ways.get(stop.platform.id)?.tags.name ?? stop.label);
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'link-btn';
      link.textContent = 'выбрать платформу';
      link.title = 'Открыть панель платформы #' + stop.platform.id;
      link.addEventListener('click', () => selectExistingPlatform({
        id: stop.platform!.id,
        type: stop.platform!.type,
        name,
        lon: point[0],
        lat: point[1],
      }));
      metaEl.append(' · ', link);
    }
  }

  moveButton.textContent = 'Переместить';
  moveButton.classList.toggle('active', stopMoving);
  moveButton.disabled = isDeleted;
  moveButton.title = moveButtonTooltip(stopMoving, isDeleted ? 'Остановка помечена на удаление' : '');
  deleteButton.textContent = 'Удалить';
  deleteButton.classList.toggle('active', isDeleted);
  deleteButton.title = deleteButtonTooltip(isDeleted);
  areaButton.disabled = area || (!stop.platform && !draftPlatform) || isDeleted;
  areaButton.textContent = 'отношение';
  (document.getElementById('make-platform') as HTMLButtonElement).disabled =
    !!stop.platform || !!draftPlatform || !!draftArea || isDeleted;
  const makeStopButton = document.getElementById('make-stop') as HTMLButtonElement;
  makeStopButton.disabled = true;
  makeStopButton.title = 'Остановку создают для платформы: выберите платформу на карте';
  const stopRelations = stopAreaRelationIdsForStop(id);
  const stopDrafts = stopAreaDraftsForStop(id);
  setRemoveArea(
    !isDeleted && (stopRelations.length > 0 || stopDrafts.length > 0),
    stopRelations.length === 0 && stopDrafts.length > 0 ? 'удалить черновик' : 'разрушить',
    stopRelations.length > 0 ? 'Удалить отношение остановки #' + stopRelations.join(', #') : 'Удалить черновик отношения остановки',
  );
  areaButton.title = stop.platform || draftArea ? '' : 'Сначала нужна платформа или выберите существующую';
  if (makeExistingBtn) {
    const canPick = !stop.platform && !draftPlatform && !draftArea && !isDeleted;
    makeExistingBtn.classList.toggle('hidden', !canPick);
    makeExistingBtn.disabled = !canPick;
  }
  updateExportButton();
}

function selectStop(stop: StopCandidate | null): void {
  selectedStop = stop;
  selectedArea = null;
  selectedCreated = null;
  selectedNewPlatform = null;
  selectedExistingPlatform = null;
  selectedDraftPlatform = null;
  if (!stop) moveTarget = null;
  if (stop) {
    const stopPoint = stopCoords(stop);
    const platformPt = stop.platform ? livePlatformPoint(stop.platform, stopPoint) : null;
    updateActiveStop(map, stopPoint, platformPt);
  } else {
    updateActiveStop(map, null, null);
  }
  render();
  renderStopEdit();
}

function selectCreated(created: CreatedStop): void {
  selectedArea = null;
  selectedCreated = created;
  selectedNewPlatform = null;
  selectedExistingPlatform = null;
  selectedDraftPlatform = null;
  selectedStop = null;
  moveTarget = null;
  updateActiveStop(map, [created.lon, created.lat], null);
  render();
  renderStopEdit();
}

function selectArea(feature: { geometry: { coordinates: number[][][] }; properties: Record<string, unknown> }): void {
  selectedArea = {
    id: Number(feature.properties?.id),
    name: String(feature.properties?.name ?? ''),
    points: feature.geometry.coordinates[0] as [number, number][],
    kind: String(feature.properties?.kind ?? 'existing'),
  };
  selectedStop = null;
  selectedCreated = null;
  selectedNewPlatform = null;
  selectedExistingPlatform = null;
  selectedDraftPlatform = null;
  moveTarget = null;
  render();
  renderStopEdit();
}

function selectAreaGroup(group: OutlineGroup): void {
  if (!Number.isFinite(Number(group.id))) return;
  selectedArea = {
    id: Number(group.id),
    name: group.name ?? '',
    points: group.points,
    kind: group.kind,
  };
  selectedStop = null;
  selectedCreated = null;
  selectedNewPlatform = null;
  selectedExistingPlatform = null;
  selectedDraftPlatform = null;
  moveTarget = null;
  render();
  renderStopEdit();
}

function areaGroupFor(memberId: number): OutlineGroup | null {
  for (const group of outlineCache) {
    if (!Number.isFinite(Number(group.id))) continue;
    if (hasMember(group, memberId)) return group;
  }
  return null;
}

function hasMember(group: OutlineGroup, memberId: number): boolean {
  const relation = group.id ? data.relations.get(group.id) : null;
  if (relation) return relation.members.some((member) => member.ref === memberId);
  const draft = group.id ? newAreas.find((area) => area.id === group.id) : null;
  if (draft) return draft.stopId === memberId || draft.platformId === memberId;
  return false;
}

function selectExistingPlatform(platform: ExistingPlatformSel): void {
  selectedArea = null;
  selectedExistingPlatform = platform;
  selectedStop = null;
  selectedCreated = null;
  selectedNewPlatform = null;
  selectedDraftPlatform = null;
  moveTarget = null;
  const linked = platformLinkedStop(platform);
  updateActiveStop(map, null, livePlatformPoint({ type: platform.type, id: platform.id }, linked ? stopCoords(linked) : undefined));
  render();
  renderStopEdit();
}

function cancelPendingStopPlacement(): boolean {
  if (!pendingStopForPlatform && !pendingPlatformForStop && !pickingExistingPlatformFor) return false;
  pendingStopForPlatform = null;
  pendingPlatformForStop = null;
  pickingExistingPlatformFor = null;
  updateActiveStop(map, null, null);
  map.getCanvas().style.cursor = '';
  setDriveStatus('Размещение остановки/платформы отменено');
  return true;
}

function beginPlatformForStop(): void {
  if (!selectedStop || selectedStop.platform) return;
  pendingPlatformForStop = selectedStop;
  pendingStopForPlatform = null;
  map.getCanvas().style.cursor = 'crosshair';
  setDriveStatus('Кликните рядом с «' + selectedStop.label + '» — где платформа · Esc — отмена');
}

function beginStopForPlatform(): void {
  if (!selectedExistingPlatform) return;
  pendingStopForPlatform = selectedExistingPlatform;
  pendingPlatformForStop = null;
  map.getCanvas().style.cursor = 'crosshair';
  setDriveStatus('Кликните, где поставить остановку для платформы «' + selectedExistingPlatform.name + '» · Esc — отмена');
}

function beginPickExistingPlatformForStop(): void {
  if (selectedCreated) {
    pickingExistingPlatformFor = { created: selectedCreated };
  } else if (selectedStop) {
    pickingExistingPlatformFor = { stop: selectedStop };
  } else return;
  pendingPlatformForStop = null;
  pendingStopForPlatform = null;
  map.getCanvas().style.cursor = 'crosshair';
  setDriveStatus('Кликните по существующей платформе рядом с остановкой · Esc — отмена');
}

function attachExistingPlatformToStop(target: { created?: CreatedStop; stop?: StopCandidate }, platform: PlatformCandidate): void {
  const stopId = target.created ? target.created.tempId : target.stop ? target.stop.node.id : null;
  if (stopId === null) return;
  const name = target.created ? target.created.name : target.stop!.label;
  const area: StopAreaDraft = {
    id: nextAreaId--,
    name,
    stopId,
    platformType: platform.ref.type,
    platformId: platform.ref.id,
  };
  newAreas.push(area);
  pushHistory('отношение остановки «' + name + '» с платформой #' + platform.ref.id, () => {
    const ai = newAreas.indexOf(area);
    if (ai >= 0) newAreas.splice(ai, 1);
  }, () => {
    newAreas.push(area);
  });
  pickingExistingPlatformFor = null;
  updateActiveStop(map, null, null);
  map.getCanvas().style.cursor = '';
  refreshStopCandidates();
  render();
  renderStopEdit();
  renderOutlines();
  updateExportButton();
  setDriveStatus('Платформа «' + platform.label + '» привязана к остановке «' + name + '» · отношение остановки создано');
}

function selectCreatedPlatform(owner: CreatedStop): void {
  selectedArea = null;
  selectedNewPlatform = owner;
  selectedCreated = null;
  selectedExistingPlatform = null;
  selectedDraftPlatform = null;
  selectedStop = null;
  moveTarget = null;
  render();
  renderStopEdit();
}

function selectDraftPlatform(platform: CreatedPlatformNode): void {
  selectedArea = null;
  selectedDraftPlatform = platform;
  selectedNewPlatform = null;
  selectedCreated = null;
  selectedExistingPlatform = null;
  selectedStop = null;
  moveTarget = null;
  render();
  renderStopEdit();
}

function isMoving(): boolean {
  return !!(moveTarget || moveTargetCreated || moveTargetNewPlatform
    || moveTargetExistingPlatform || moveTargetDraftPlatform);
}

function endMoveMode(): void {
  moveTarget = null;
  moveTargetCreated = null;
  moveTargetNewPlatform = null;
  moveTargetExistingPlatform = null;
  moveTargetDraftPlatform = null;
  map.getCanvas().style.cursor = '';
  renderStopEdit();
}

/** Есть ли выбранный объект, который можно двигать в режиме «Остановки». */
function hasStopMoveSelection(): boolean {
  return !!(selectedExistingPlatform || selectedDraftPlatform || selectedNewPlatform || selectedCreated || selectedStop);
}

/** Есть ли выбранный объект, который можно удалить/вернуть клавишей Delete. */
function hasDeletableStopSelection(): boolean {
  if (selectedExistingPlatform) return selectedExistingPlatform.type === 'node';
  if (selectedNewPlatform) return !!selectedNewPlatform.platform;
  return !!(selectedDraftPlatform || selectedCreated || selectedStop);
}

/** M в режиме «Остановки»: включить перемещение выбранного объекта или сбросить его. */
function toggleStopMoveMode(): void {
  if (isMoving()) {
    endMoveMode();
    setDriveStatus('Режим перемещения выключен');
    return;
  }
  if (!hasStopMoveSelection()) return;
  beginMove();
}

function beginMove(): void {
  if (selectedExistingPlatform) {
    if (selectedExistingPlatform.type !== 'node') {
      setDriveStatus('Платформу-линию пока нельзя переносить');
      return;
    }
    if (moveTargetExistingPlatform && moveTargetExistingPlatform.id === selectedExistingPlatform.id) {
      endMoveMode();
      setDriveStatus('Режим перемещения выключен');
      return;
    }
    moveTargetExistingPlatform = selectedExistingPlatform;
    moveTargetNewPlatform = null;
    moveTargetCreated = null;
    moveTarget = null;
    map.getCanvas().style.cursor = 'crosshair';
    setDriveStatus('Кликните новое место для платформы «' + selectedExistingPlatform.name + '»');
    renderStopEdit();
    return;
  }
  if (selectedDraftPlatform) {
    const platform = selectedDraftPlatform;
    if (moveTargetDraftPlatform === platform) {
      endMoveMode();
      setDriveStatus('Режим перемещения выключен');
      return;
    }
    moveTargetDraftPlatform = platform;
    moveTarget = null;
    moveTargetCreated = null;
    moveTargetNewPlatform = null;
    moveTargetExistingPlatform = null;
    map.getCanvas().style.cursor = 'crosshair';
    setDriveStatus('Кликните новое место для платформы «' + platform.name + '»');
    renderStopEdit();
    return;
  }
  if (isMoving()) {
    endMoveMode();
    setDriveStatus('Режим перемещения выключен');
    return;
  }
  if (selectedNewPlatform && selectedNewPlatform.platform) {
    moveTargetNewPlatform = selectedNewPlatform;
    moveTarget = null;
    moveTargetCreated = null;
    map.getCanvas().style.cursor = 'crosshair';
    setDriveStatus('Кликните новое место для платформы «' + selectedNewPlatform.name + '»');
    renderStopEdit();
    return;
  }
  if (selectedCreated) {
    moveTarget = null;
    moveTargetCreated = selectedCreated;
    map.getCanvas().style.cursor = 'crosshair';
    setDriveStatus('Кликните новое место для «' + selectedCreated.name + '»');
    renderStopEdit();
    return;
  }
  if (!selectedStop) return;
  if (deletedStops.has(selectedStop.node.id)) {
    setDriveStatus('Остановка помечена на удаление — перемещать нельзя');
    return;
  }
  const stopToMove = selectedStop;
  moveTarget = stopToMove;
  map.getCanvas().style.cursor = 'crosshair';
  // Если нода остановки — вершина way, перенос изогнёт дорогу: предупреждаем.
  const hostWays = [...data.ways.values()].filter((way) => way.nodes.includes(stopToMove.node.id));
  setDriveStatus(hostWays.length > 0
    ? '⚠ «' + selectedStop.label + '» — вершина way '
      + hostWays.map((way) => way.tags.name || ('#' + way.id)).join(', ')
      + ': дорога изогнётся · кликните новое место'
    : 'Кликните новое место для «' + selectedStop.label + '»');
  renderStopEdit();
}

function toggleDelete(): void {
  if (selectedExistingPlatform) {
    if (selectedExistingPlatform.type !== 'node') {
      setDriveStatus('Платформу-линию пока нельзя удалить');
      return;
    }
    const id = selectedExistingPlatform.id;
    const name = selectedExistingPlatform.name;
    const wasDeleted = deletedStops.has(id);
    if (wasDeleted) deletedStops.delete(id);
    else {
      deletedStops.add(id);
      setNodeMovedPoint(id, null);
    }
    pushHistory((wasDeleted ? 'возврат платформы «' : 'удаление платформы «') + name + '»', () => {
      if (wasDeleted) deletedStops.add(id);
      else deletedStops.delete(id);
    });
    render();
    renderStopEdit();
    return;
  }
  if (selectedDraftPlatform) {
    const platform = selectedDraftPlatform;
    const index = createdPlatforms.indexOf(platform);
    if (index >= 0) createdPlatforms.splice(index, 1);
    const areas = newAreas.filter((area) =>
      area.platformType === 'node' && area.platformId === platform.tempId);
    for (const area of areas) {
      const j = newAreas.indexOf(area);
      if (j >= 0) newAreas.splice(j, 1);
    }
    const removeAgain = (): void => {
      const i = createdPlatforms.indexOf(platform);
      if (i >= 0) createdPlatforms.splice(i, 1);
      for (const area of areas) {
        const j = newAreas.indexOf(area);
        if (j >= 0) newAreas.splice(j, 1);
      }
    };
    pushHistory('удаление платформы «' + platform.name + '»', () => {
      createdPlatforms.push(platform);
      for (const area of areas) if (!newAreas.includes(area)) newAreas.push(area);
    }, removeAgain);
    selectedDraftPlatform = null;
    moveTargetDraftPlatform = null;
    renderCreatedStops();
    render();
    renderStopEdit();
    renderOutlines();
    setDriveStatus('Платформа «' + platform.name + '» удалена');
    return;
  }
  if (selectedNewPlatform) {
    const owner = selectedNewPlatform;
    const platform = owner.platform;
    const areaId = owner.areaId;
    owner.platform = undefined;
    owner.areaId = undefined;
    pushHistory('удаление платформы «' + owner.name + '»', () => {
      owner.platform = platform;
      owner.areaId = areaId;
    });
    selectedNewPlatform = null;
    renderCreatedStops();
    render();
    renderStopEdit();
    setDriveStatus('Платформа «' + owner.name + '» удалена');
    return;
  }
  if (selectedCreated) {
    const created = selectedCreated;
    const index = createdStops.indexOf(created);
    if (index >= 0) createdStops.splice(index, 1);
    pushHistory('удаление «' + created.name + '»', () => { createdStops.push(created); });
    selectedCreated = null;
    renderCreatedStops();
    render();
    renderStopEdit();
    setDriveStatus('Новая остановка «' + created.name + '» удалена');
    return;
  }
  if (!selectedStop) return;
  const id = selectedStop.node.id;
  const wasDeleted = deletedStops.has(id);
  const prevMoved = movedStops.get(id);
  if (wasDeleted) {
    deletedStops.delete(id);
  } else {
    deletedStops.add(id);
    setNodeMovedPoint(id, null);
  }
  pushHistory((wasDeleted ? 'возврат «' : 'удаление «') + selectedStop.label + '»', () => {
    if (wasDeleted) {
      deletedStops.add(id);
    } else {
      deletedStops.delete(id);
      if (prevMoved) setNodeMovedPoint(id, prevMoved);
    }
  });
  render();
  renderStopEdit();
}

/** Актуальное имя остановки/платформы из живых тегов (с учётом только что введённого переименования). */
function liveStopDisplayName(stopId: number, fallback: string): string {
  const tags = editedNodes.get(stopId) ?? data.nodes.get(stopId)?.tags;
  return (tags?.name ?? '').trim() || (tags?.ref ?? '').trim() || fallback;
}
function livePlatformDisplayName(platform: { id: number; type: 'node' | 'way' }, fallback: string): string {
  const tags = platform.type === 'node'
    ? (editedNodes.get(platform.id) ?? data.nodes.get(platform.id)?.tags)
    : (editedWays.get(platform.id) ?? data.ways.get(platform.id)?.tags);
  return (tags?.name ?? '').trim() || fallback;
}
/** Обновить закэшированные подписи выбранных объектов после правки их тегов/названия. */
function syncSelectedStopNamesFromTags(): void {
  if (selectedExistingPlatform) {
    const live = livePlatformDisplayName(selectedExistingPlatform, '');
    if (live) selectedExistingPlatform.name = live;
  }
  if (selectedStop) {
    const live = liveStopDisplayName(selectedStop.node.id, '');
    if (live) selectedStop.label = live;
  }
}

function createArea(): void {
  // Платформа без stop_area: создаём отношение от платформы через её парную stop_position.
  if (selectedExistingPlatform) {
    const platform = selectedExistingPlatform;
    if (stopAreaRelationsForPlatform(platform).length > 0 || stopAreaDraftsForPlatform(platform).length > 0) return;
    const linked = platformLinkedStop(platform);
    if (!linked) return;
    const areaName = livePlatformDisplayName(platform, platform.name)
      || liveStopDisplayName(linked.node.id, linked.label)
      || platform.name;
    const area: StopAreaDraft = {
      id: nextAreaId--,
      name: areaName,
      stopId: linked.node.id,
      platformType: platform.type,
      platformId: platform.id,
    };
    newAreas.push(area);
    pushHistory('отношение остановки для платформы «' + areaName + '»', () => {
      const index = newAreas.indexOf(area);
      if (index >= 0) newAreas.splice(index, 1);
    }, () => {
      newAreas.push(area);
    });
    renderStopEdit();
    renderOutlines();
    setDriveStatus('отношение остановки для платформы «' + areaName + '» и stop_position #' + linked.node.id + ' добавлено в черновик');
    return;
  }
  if (!selectedStop) return;
  if (coveredStops().has(selectedStop.node.id)) return;
  const draft = draftPlatformFor(selectedStop.node.id);
  const platformRef = selectedStop.platform
    ? { type: selectedStop.platform.type, id: selectedStop.platform.id }
    : draft ? { type: 'node' as const, id: draft.tempId } : null;
  if (!platformRef) return;
  const stopName = liveStopDisplayName(selectedStop.node.id, selectedStop.label);
  const area: StopAreaDraft = {
    id: nextAreaId--,
    name: stopName,
    stopId: selectedStop.node.id,
    platformType: platformRef.type,
    platformId: platformRef.id,
  };
  newAreas.push(area);
  pushHistory('отношение остановки для «' + stopName + '»', () => {
    const index = newAreas.indexOf(area);
    if (index >= 0) newAreas.splice(index, 1);
  }, () => {
    newAreas.push(area);
  });
  renderStopEdit();
  renderOutlines();
  setDriveStatus('отношение остановки для «' + stopName + '» добавлено в черновик');
}
/** Разрушить stop_area (удалить существующие отношения и/или черновики) для выбранной платформы/остановки. */
function destroySelectedStopArea(): void {
  const relationIds = new Set<number>();
  const drafts: StopAreaDraft[] = [];
  if (selectedExistingPlatform) {
    for (const rel of stopAreaRelationsForPlatform(selectedExistingPlatform)) relationIds.add(rel.id);
    drafts.push(...stopAreaDraftsForPlatform(selectedExistingPlatform));
  }
  const areaSel = selectedArea;
  if (areaSel && Number.isFinite(Number(areaSel.id))) {
    if (areaSel.kind === 'existing') relationIds.add(Number(areaSel.id));
    else {
      const areaId = Number(areaSel.id);
      const draft = newAreas.find((area) => area.id === areaId);
      if (draft) drafts.push(draft);
    }
  }
  const stopIds: number[] = [];
  if (selectedStop) stopIds.push(selectedStop.node.id);
  if (selectedCreated) stopIds.push(selectedCreated.tempId);
  for (const stopId of stopIds) {
    for (const id of stopAreaRelationIdsForStop(stopId)) relationIds.add(id);
    drafts.push(...stopAreaDraftsForStop(stopId));
  }
  const freshRelations = [...relationIds].filter((id) => id > 0 && data.relations.has(id) && !deletedRelations.has(id));
  const uniqueDrafts = [...new Set(drafts)].filter((area) => newAreas.includes(area));
  if (freshRelations.length === 0 && uniqueDrafts.length === 0) return;
  // Снимок добавлений в существующие stop_area, которые тоже затрагиваем.
  const addedBefore = new Map<number, number[]>();
  for (const [areaId, ids] of addedAreaStops) {
    if (freshRelations.includes(areaId) || ids.some((id) => stopIds.includes(id))) addedBefore.set(areaId, ids.slice());
  }
  const applyDelete = (): void => {
    for (const id of freshRelations) {
      deletedRelations.add(id);
      addedAreaStops.delete(id);
    }
    for (const [areaId, ids] of [...addedAreaStops]) {
      const rest = ids.filter((id) => !stopIds.includes(id));
      if (rest.length === ids.length) continue;
      if (rest.length > 0) addedAreaStops.set(areaId, rest);
      else addedAreaStops.delete(areaId);
    }
    for (const area of uniqueDrafts) {
      const index = newAreas.indexOf(area);
      if (index >= 0) newAreas.splice(index, 1);
    }
  };
  const restore = (): void => {
    for (const id of freshRelations) deletedRelations.delete(id);
    for (const area of uniqueDrafts) if (!newAreas.includes(area)) newAreas.push(area);
    for (const [areaId, ids] of addedBefore) addedAreaStops.set(areaId, ids.slice());
  };
  applyDelete();
  const label = freshRelations.length > 0
    ? 'удаление отношения остановки' + (freshRelations.length === 1 ? ' #' + freshRelations[0] : ' #' + freshRelations.join(', #'))
    : 'удаление черновика отношения остановки';
  pushHistory(label, restore, applyDelete);
  selectedArea = null;
  render();
  renderStopEdit();
  renderOutlines();
  updateExportButton();
  setDriveStatus(freshRelations.length > 0
    ? 'Отношение остановки #' + freshRelations.join(', #') + ' будет удалено при экспорте'
    : 'Черновик отношения остановки удалён');
}

function deleteSelectedArea(): void {
  if (!selectedArea) return;
  const id = selectedArea.id;
  if (selectedArea.kind === 'existing' && id > 0 && data.relations.has(id)) {
    if (deletedRelations.has(id)) return;
    if (editedRelations.has(id)) editedRelations.delete(id);
    deletedRelations.add(id);
    pushHistory('удаление отношения остановки #' + id, () => {
      deletedRelations.delete(id);
    }, () => {
      deletedRelations.add(id);
    });
    selectedArea = null;
    render();
    renderStopEdit();
    updateExportButton();
    setDriveStatus('Отношение остановки #' + id + ' будет удалено при экспорте');
    return;
  }
  if (Number.isFinite(id)) {
    const index = newAreas.findIndex((area) => area.id === id);
    if (index >= 0) {
      const area = newAreas.splice(index, 1)[0];
      pushHistory('удаление черновика отношения #' + id, () => {
        if (!newAreas.includes(area)) newAreas.push(area);
      }, () => {
        const idx = newAreas.indexOf(area);
        if (idx >= 0) newAreas.splice(idx, 1);
      });
      selectedArea = null;
      render();
      renderStopEdit();
      updateExportButton();
    }
  }
}

function beginPlatform(stop: CreatedStop): void {
  platformTarget = stop;
  map.getCanvas().style.cursor = 'crosshair';
  setDriveStatus('Кликните рядом с остановкой «' + stop.name + '» — где платформа');
}

function stopChangeCount(): number {
  return createdStops.length + createdPlatforms.length + movedStops.size + deletedStops.size
    + newAreas.length + editedNodes.size + editedWays.size + editedRelations.size
    + addedAreaStops.size + createdRoadNodes.length + editedWayNodes.size + deletedRoadNodes.size
    + deletedRelations.size;
}

function totalPendingChangeCount(): number {
  const draftChanges = draft && draft.ways.length > 0 ? 1 : 0;
  return stopChangeCount() + draftChanges + createdXmas.length + pendingModifiedRouteXmlParts.length
    + importedOsmParts.length
    + pendingMasterCreates.filter((create) => create.routeIds.length > 0).length
    + pendingMasterJoins.size + pendingMasterRemovals.size + disabledRoutes.size;
}

function updateExportButton(): void {
  const count = totalPendingChangeCount();
  const button = document.getElementById('export-route') as HTMLButtonElement | null;
  if (button) {
    button.disabled = count === 0;
    button.title = count ? 'Скачать все накопленные изменения одним файлом .osm для JOSM' : 'Пока нечего экспортировать';
  }
  for (const uploadButton of Array.from(document.querySelectorAll<HTMLButtonElement>('.upload-osm-btn'))) {
    uploadButton.disabled = count === 0;
    uploadButton.title = count
      ? 'Загрузить накопленные изменения в OpenStreetMap (нужен вход через OSM)'
      : 'Нет изменений для загрузки в OSM';
  }
}

function saveStop(): void {
  if (!pendingStop) return;
  if (stopFormApplyTimer !== undefined) {
    window.clearTimeout(stopFormApplyTimer);
    stopFormApplyTimer = undefined;
  }
  applyStopFormToPlatform(false);
  const platform = pendingStop.platform;
  const name = platform.name;
  hideStopForm();
  updateActiveStop(map, null, null);
  refreshStopCandidates();
  renderCreatedStops();
  render();
  selectDraftPlatform(platform);
  setDriveStatus('Платформа «' + name + '» добавлена в черновик · stop_position создастся автоматически при выборе платформы на маршруте');
}

interface StartPick {
  kind: 'stop' | 'platform';
  label: string;
  lon: number;
  lat: number;
  stop?: StopCandidate;
  platform?: PlatformCandidate;
}

/** Ближайшая остановка или платформа (существующая/свежесозданная) для выбора старта. */
function startPickAt(lon: number, lat: number): StartPick | null {
  const point: [number, number] = [lon, lat];
  let best: StartPick | null = null;
  let bestDistance = 45;
  const seenStops = new Set<number>();
  const seenPlatforms = new Set<string>();
  const considerStop = (stop: StopCandidate): void => {
    const d = distanceMeters(point, [stop.lon, stop.lat]);
    if (d < bestDistance) {
      bestDistance = d;
      best = { kind: 'stop', label: stop.label, lon: stop.lon, lat: stop.lat, stop };
    }
  };
  const considerPlatform = (platform: PlatformCandidate): void => {
    const anchor = nearestPointOnPlatformCandidate(platform, point);
    const d = distanceMeters(point, anchor);
    if (d < bestDistance) {
      bestDistance = d;
      best = { kind: 'platform', label: platform.label, lon: anchor[0], lat: anchor[1], platform };
    }
  };
  const kind = recordingKind();
  for (const created of createdStops) {
    seenStops.add(created.tempId);
    const stop: StopCandidate = {
      node: { type: 'node', id: created.tempId, version: 0, lon: created.lon, lat: created.lat, tags: created.tags ?? {} } as OsmNode,
      platform: created.platform ? { type: 'node', id: created.platform.tempId } : undefined,
      label: created.name,
      lon: created.lon,
      lat: created.lat,
    };
    if (stopAllowedForKind(stop, kind)) considerStop(stop);
  }
  for (const stop of stopCandidates) {
    if (!seenStops.has(stop.node.id) && stopAllowedForKind(stop, kind)) considerStop(stop);
  }
  for (const created of createdPlatforms) {
    seenPlatforms.add('node:' + created.tempId);
    considerPlatform({ ref: { type: 'node', id: created.tempId }, label: created.name, lon: created.lon, lat: created.lat });
  }
  for (const platform of platformCandidates) {
    if (!seenPlatforms.has(platform.ref.type + ':' + platform.ref.id)) considerPlatform(platform);
  }
  return best;
}

function hideStartModal(): void {
  document.getElementById('start-modal')?.classList.add('hidden');
  document.getElementById('start-choice-view')?.classList.remove('hidden');
  document.getElementById('start-new-view')?.classList.add('hidden');
}
function backToStartChoice(): void {
  pendingNewStartStop = null;
  document.getElementById('start-new-view')?.classList.add('hidden');
  document.getElementById('start-choice-view')?.classList.remove('hidden');
}
/** Спросить, с чего начать новый маршрут: существующая остановка или новая. */
function openStartChoice(autoStart: boolean): void {
  if (driving) return;
  stopPickingStart();
  pendingStart = autoStart;
  pendingNewStartStop = null;
  // Старт уже выбран — не спрашиваем снова «существующая или новая»,
  // а сразу даём перевыбрать его в том же режиме.
  if (!autoStart && startPoint) {
    beginPickStart(lastStartPickMode);
    return;
  }
  const modal = document.getElementById('start-modal');
  if (!modal) {
    beginPickStart('existing');
    return;
  }
  document.getElementById('start-choice-view')?.classList.remove('hidden');
  document.getElementById('start-new-view')?.classList.add('hidden');
  modal.classList.remove('hidden');
  (document.getElementById('start-existing') as HTMLButtonElement | null)?.focus();
}
function stopPickingStart(): void {
  pickingStart = false;
  startPickKind = 'road';
  pendingNewStartStop = null;
  updateActiveStop(map, null);
  map.getCanvas().style.cursor = '';
}
function cancelStartModal(): void {
  pendingStart = false;
  stopPickingStart();
  hideStartModal();
  if (routeModification && routeModification.extension === 'start' && !driving) {
    cancelModification();
    return;
  }
  if (routeRedraw && !driving) {
    cancelModification();
    return;
  }
  setDriveStatus(startPoint ? 'Старт: ' + startLabel : 'Выбор старта отменён');
}
function beginPickStart(kind: StartPickKind): void {
  if (driving) return;
  pickingStart = true;
  startPickKind = kind;
  setDriveStatus(kind === 'new'
    ? 'Кликните по дороге или рельсам — поставим новую остановку и начнём с неё'
    : kind === 'existing'
      ? 'Кликните по существующей остановке или платформе на карте'
      : 'Кликните по остановке, платформе или дороге — откуда начать');
  map.getCanvas().style.cursor = 'crosshair';
}
function finishStartPick(): void {
  pickingStart = false;
  startPickKind = 'road';
  updateActiveStop(map, null);
  map.getCanvas().style.cursor = '';
  if (pendingStart) {
    pendingStart = false;
    void startDrive();
  }
}
function openNewStartStopForm(snap: SnapResult): void {
  pendingNewStartStop = snap;
  document.getElementById('start-modal')?.classList.remove('hidden');
  document.getElementById('start-choice-view')?.classList.add('hidden');
  document.getElementById('start-new-view')?.classList.remove('hidden');
  const coords = document.getElementById('start-new-coords');
  if (coords) {
    const modeLabel = snap.mode === 'tram' ? 'трамвай' : snap.mode === 'rail' ? 'ЖД' : snap.mode === 'trolleybus' ? 'троллейбус' : 'автобус';
    coords.textContent = 'Место на дороге: ' + snap.lat.toFixed(5) + ', ' + snap.lon.toFixed(5) + ' · ' + modeLabel;
  }
  const input = document.getElementById('start-new-name') as HTMLInputElement | null;
  if (input) {
    input.value = '';
    input.focus();
  }
  const lang = effectiveAltLang();
  setAltLangInputs(lang);
  const altInput = document.getElementById('start-new-alt') as HTMLInputElement | null;
  if (altInput) {
    altInput.value = '';
    delete altInput.dataset.auto;
    altInput.title = '';
    suggestAltNameFromNeighbors(snap.lon, snap.lat, normalizeLangCode((document.getElementById('start-new-alt-lang') as HTMLInputElement | null)?.value ?? '') || lang, 'start-new-alt');
  }
}
function createNewStartStop(): void {
  const snap = pendingNewStartStop;
  if (!snap) return;
  const input = document.getElementById('start-new-name') as HTMLInputElement | null;
  const name = (input?.value.trim()) || ('Новая остановка ' + (createdStops.length + 1));
  const attachWay = wayAttachInfo(snap.wayId, [snap.lon, snap.lat]);
  const created: CreatedStop = {
    tempId: nextTempId--,
    lon: snap.lon,
    lat: snap.lat,
    name,
    mode: snap.mode,
    ...(attachWay ? { attachWay } : {}),
  };
  const altName = altNameInputValue('start-new-alt');
  const altKey = 'name:' + altNameLangCode('start-new-alt-lang');
  if (rptEnabled || altName) {
    created.tags = withAltNames(
      rptEnabled ? refinedStopTags(name, snap.mode) : defaultStopTags(created),
      altName ? { [altKey]: altName } : null,
    );
  }
  createdStops.push(created);
  pushHistory('остановка «' + name + '»', () => {
    const index = createdStops.indexOf(created);
    if (index >= 0) createdStops.splice(index, 1);
  }, () => {
    createdStops.push(created);
  });
  hideStartModal();
  pendingNewStartStop = null;
  renderCreatedStops();
  updateNewStops(map, createdStops);
  refreshStopCandidates();
  startStopCandidate = {
    node: { type: 'node', id: created.tempId, version: 0, lon: created.lon, lat: created.lat, tags: created.tags ?? {} } as OsmNode,
    label: created.name,
    lon: created.lon,
    lat: created.lat,
  };
  startPlatformCandidate = null;
  lastStartPickMode = 'new';
  setStart([created.lon, created.lat], created.name);
  if (pendingStart) {
    pendingStart = false;
    void startDrive();
  }
}

const WIZARD_BULB_PALETTE = [
  { token: 'yellow', label: 'жёлтый', hex: '#ffd43b' },
  { token: 'white', label: 'белый', hex: '#f2f5fa' },
  { token: 'blue', label: 'синий', hex: '#4dabf7' },
  { token: 'red', label: 'красный', hex: '#ff4d4f' },
  { token: 'green', label: 'зелёный', hex: '#51cf66' },
  { token: 'orange', label: 'оранжевый', hex: '#ff922b' },
];

function normalizeWizardBulbs(): void {
  if (wizardBulbCount === 0) {
    wizardBulbs = [];
    return;
  }
  const first = wizardBulbs[0] ?? 'yellow';
  if (wizardBulbCount === 1) {
    wizardBulbs = [first];
    return;
  }
  const second = wizardBulbs[1] ?? (['blue', 'red', 'green', 'white', 'orange'].find((token) => token !== first) ?? 'blue');
  wizardBulbs = [first, second];
}

// ── Свойства существующего маршрута (окно «Изменение маршрута») ─────────────
type RoutePropKind = 'bus' | 'ebus' | 'trolleybus' | 'tram' | 'rail';
interface RoutePropEdits {
  kind: RoutePropKind;
  ref: string;
  bulbs: string[];
  roundtrip: boolean;
  /** Для копии: выбранный в мастере тип электробуса (IMC/OC/ONC/...). */
  ebusType?: string;
}
const ROUTE_PROP_KIND_LABELS: Record<RoutePropKind, string> = {
  bus: 'Автобус',
  ebus: 'Электробус',
  trolleybus: 'Троллейбус',
  tram: 'Трамвай',
  rail: 'Поезд',
};
let modifyPropsRelation: OsmRelation | null = null;
let modifyPropsKind: RoutePropKind = 'bus';
let modifyPropsBulbCount: 0 | 1 | 2 = 0;
let modifyPropsBulbs: string[] = [];

function routeKindFromTags(tags: Record<string, string>): RoutePropKind {
  const route = (tags.route ?? '').trim().toLowerCase();
  if (route === 'trolleybus' || route === 'tram') return route;
  if (route === 'rail' || route === 'train' || route === 'light_rail' || route === 'subway' || route === 'narrow_gauge') return 'rail';
  if (route === 'bus' || route === '') {
    const eb = (tags.electric_bus ?? '').trim().toLowerCase();
    const text = (tags.name ?? '') + ' ' + (tags.ref ?? '');
    if (eb === 'yes' || (tags.bus ?? '').trim().toLowerCase() === 'electric' || /электробус/i.test(text)) return 'ebus';
    return 'bus';
  }
  return 'bus';
}

function isRoundtripTags(tags: Record<string, string>): boolean {
  const v = (tags.roundtrip ?? '').trim().toLowerCase();
  return v === 'yes' || v === 'true' || v === '1';
}

function bulbTokensFromTags(tags: Record<string, string>): string[] {
  const rawBulbs = parseOsmBulbColors(tags['colour:route_bulb']);
  const raw = rawBulbs.length > 0 ? rawBulbs : parseOsmBulbColors(tags.colour);
  return raw.slice(0, 2).map((hex, index) => {
    const found = WIZARD_BULB_PALETTE.find((item) => item.hex.toLowerCase() === hex.toLowerCase());
    return found ? found.token : (index === 0 ? 'yellow' : 'blue');
  });
}

function normalizeModifyBulbs(): void {
  if (modifyPropsBulbCount === 0) {
    modifyPropsBulbs = [];
    return;
  }
  const tokens = WIZARD_BULB_PALETTE.map((item) => item.token);
  const first = modifyPropsBulbs[0] && tokens.includes(modifyPropsBulbs[0]) ? modifyPropsBulbs[0] : 'yellow';
  if (modifyPropsBulbCount === 1) {
    modifyPropsBulbs = [first];
    return;
  }
  const second = modifyPropsBulbs[1] && tokens.includes(modifyPropsBulbs[1])
    ? modifyPropsBulbs[1]
    : (tokens.find((token) => token !== first) ?? 'blue');
  modifyPropsBulbs = [first, second];
}

function buildModifyPalette(container: HTMLElement): void {
  container.textContent = '';
  for (const color of WIZARD_BULB_PALETTE) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wizard-bulb-swatch modify-bulb-swatch';
    btn.dataset.token = color.token;
    btn.title = color.label;
    btn.style.background = color.hex;
    container.appendChild(btn);
  }
}

function ensureModifyPalette(): void {
  const single = document.getElementById('modify-bulb-single');
  if (single && !single.dataset.built) {
    buildModifyPalette(single);
    single.dataset.built = '1';
  }
  const pair = document.getElementById('modify-bulb-pair');
  if (pair && !pair.dataset.built) {
    pair.textContent = '';
    for (const slot of [0, 1]) {
      const side = document.createElement('div');
      side.className = 'wizard-bulb-side';
      side.dataset.modifySlot = String(slot);
      const caption = document.createElement('span');
      caption.className = 'wizard-bulb-caption';
      caption.textContent = slot === 0 ? 'Левый софит' : 'Правый софит';
      side.appendChild(caption);
      const palette = document.createElement('div');
      palette.className = 'wizard-palette';
      buildModifyPalette(palette);
      side.appendChild(palette);
      pair.appendChild(side);
    }
    pair.dataset.built = '1';
  }
}

function faceOverrideFromProps(relation: OsmRelation, props?: RoutePropEdits): RouteFaceOverride {
  const origKind = routeKindFromTags(relation.tags);
  const origRef = (relation.tags.ref ?? '').trim();
  const kind = props?.kind ?? origKind;
  const ref = props ? props.ref.trim() : origRef;
  const tokens = props ? props.bulbs : bulbTokensFromTags(relation.tags);
  let name = relation.tags.name ?? '';
  if ((kind !== origKind || ref !== origRef) && name.includes(': ')) {
    const colon = name.indexOf(': ');
    name = ROUTE_PROP_KIND_LABELS[kind] + (ref ? ' ' + ref : '') + name.slice(colon);
  }
  return {
    kind: kind === 'rail' ? 'tram' : kind,
    ref,
    showTitle: true,
    from: relation.tags.from ?? '',
    to: relation.tags.to ?? '',
    name,
    bulbCount: Math.min(2, tokens.length),
    bulbs: tokens.slice(0, 2),
  };
}

function renderModifyProps(): void {
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.modify-bulb-count-btn'))) {
    btn.classList.toggle('active', Number(btn.dataset.modifyBulbCount) === modifyPropsBulbCount);
  }
  document.getElementById('modify-bulb-single')?.classList.toggle('hidden', modifyPropsBulbCount !== 1);
  document.getElementById('modify-bulb-pair')?.classList.toggle('hidden', modifyPropsBulbCount !== 2);
  for (const sw of Array.from(document.querySelectorAll<HTMLButtonElement>('.modify-bulb-swatch'))) {
    const token = sw.dataset.token ?? '';
    const slotEl = sw.closest<HTMLElement>('[data-modify-slot]');
    const slot = slotEl ? Number(slotEl.dataset.modifySlot) : 0;
    sw.classList.toggle('picked', modifyPropsBulbCount > 0 && modifyPropsBulbs[slot] === token);
  }
  const relation = modifyPropsRelation;
  const canvas = document.getElementById('modify-face') as HTMLCanvasElement | null;
  if (!relation || !canvas) return;
  drawRouteFace(canvas, faceOverrideFromProps(relation, readModifyProps()));
}

function setupModifyProps(
  relation: OsmRelation,
  override?: { kind: RoutePropKind; ref: string; bulbs: string[]; roundtrip: boolean },
): void {
  modifyPropsRelation = relation;
  modifyPropsKind = override?.kind ?? routeKindFromTags(relation.tags);
  const kindSelect = document.getElementById('modify-prop-kind') as HTMLSelectElement | null;
  if (kindSelect) kindSelect.value = modifyPropsKind;
  const refInput = document.getElementById('modify-prop-ref') as HTMLInputElement | null;
  if (refInput) refInput.value = override ? override.ref : (relation.tags.ref ?? '');
  const roundtrip = document.getElementById('modify-prop-roundtrip') as HTMLInputElement | null;
  if (roundtrip) roundtrip.checked = override ? override.roundtrip : isRoundtripTags(relation.tags);
  const tokens = override ? override.bulbs.slice(0, 2) : bulbTokensFromTags(relation.tags);
  modifyPropsBulbCount = tokens.length >= 2 ? 2 : tokens.length === 1 ? 1 : 0;
  modifyPropsBulbs = tokens.slice(0, 2);
  normalizeModifyBulbs();
  ensureModifyPalette();
  renderModifyProps();
}

function readModifyProps(): RoutePropEdits {
  const kindSelect = document.getElementById('modify-prop-kind') as HTMLSelectElement | null;
  const kind = (kindSelect?.value as RoutePropKind | undefined) ?? modifyPropsKind ?? 'bus';
  const ref = ((document.getElementById('modify-prop-ref') as HTMLInputElement | null)?.value ?? '').trim();
  const roundtrip = !!(document.getElementById('modify-prop-roundtrip') as HTMLInputElement | null)?.checked;
  const bulbs = modifyPropsBulbCount > 0 ? modifyPropsBulbs.slice(0, modifyPropsBulbCount) : [];
  return { kind: kind || 'bus', ref, bulbs, roundtrip };
}

function applyRoutePropEdits(tags: Record<string, string>, relation: OsmRelation, props: RoutePropEdits | undefined): void {
  if (!props) return;
  const origKind = routeKindFromTags(relation.tags);
  const origRef = (relation.tags.ref ?? '').trim();
  const origBulbs = bulbTokensFromTags(relation.tags);
  const origRoundtrip = isRoundtripTags(relation.tags);
  const ref = props.ref.trim();
  if (props.kind !== origKind) {
    if (props.kind === 'ebus') {
      tags.route = 'bus';
      tags.electric_bus = 'yes';
      tags['electric_bus:type'] = relation.tags['electric_bus:type'] || 'OC';
    } else {
      tags.route = props.kind;
      delete tags.electric_bus;
      delete tags['electric_bus:type'];
    }
  }
  if (ref !== origRef) {
    if (ref) tags.ref = ref;
    else delete tags.ref;
  }
  if (props.bulbs.join(';') !== origBulbs.join(';')) {
    if (props.bulbs.length > 0) tags['colour:route_bulb'] = props.bulbs.join(';');
    else delete tags['colour:route_bulb'];
  }
  if (props.roundtrip !== origRoundtrip) {
    if (props.roundtrip) tags.roundtrip = 'yes';
    else delete tags.roundtrip;
  }
  const name = tags.name ?? '';
  if ((props.kind !== origKind || ref !== origRef) && name.includes(': ')) {
    const colon = name.indexOf(': ');
    tags.name = ROUTE_PROP_KIND_LABELS[props.kind] + (ref ? ' ' + ref : '') + name.slice(colon);
  }
}

/** Спрайты морд из пиксельного парка; координаты табло и софитов — в пикселях исходного спрайта. */
const ROUTE_FACE_SPECS: Record<NewRouteKind, {
  url: string;
  w: number;
  h: number;
  board: [number, number, number, number];
  lamps: [[number, number], [number, number]];
}> = {
  bus: { url: busFaceUrl, w: 475, h: 490, board: [113, 40, 360, 160], lamps: [[102, 82], [370, 82]] },
  ebus: { url: ebusFaceUrl, w: 471, h: 516, board: [105, 68, 363, 178], lamps: [[95, 117], [375, 116]] },
  trolleybus: { url: trolleybusFaceUrl, w: 480, h: 607, board: [119, 165, 361, 287], lamps: [[108, 214], [372, 214]] },
  tram: { url: tramFaceUrl, w: 432, h: 634, board: [123, 180, 308, 302], lamps: [[113, 229], [318, 229]] },
};
const routeFaceImages = new Map<NewRouteKind, HTMLImageElement>();
function getRouteFaceImage(kind: NewRouteKind): HTMLImageElement {
  let img = routeFaceImages.get(kind);
  if (!img) {
    img = new Image();
    img.onload = () => {
      const modal = document.getElementById('route-wizard');
      if (modal && !modal.classList.contains('hidden')) drawRouteFace();
      const finishModal = document.getElementById('finish-modal');
      if (finishModal && !finishModal.classList.contains('hidden')) {
        drawRouteFace(document.getElementById('finish-face') as HTMLCanvasElement | null);
      }
    };
    img.src = ROUTE_FACE_SPECS[kind].url;
    routeFaceImages.set(kind, img);
  }
  return img;
}
function pixelPanel(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, cut: number): void {
  const c = Math.max(1, Math.round(cut));
  ctx.fillRect(x + c, y, w - 2 * c, h);
  ctx.fillRect(x, y + c, w, h - 2 * c);
}

/**
 * Морда транспорта из пиксельного спрайта + крупное динамическое LED-табло:
 * на нём горит тип и ref, а по бокам светятся выбранные цвета софитов.
 */
interface RouteFaceOverride {
  kind?: NewRouteKind;
  ref?: string;
  showTitle?: boolean;
  from?: string;
  to?: string;
  name?: string;
  bulbCount?: number;
  bulbs?: string[];
}
function drawRouteFace(target?: HTMLCanvasElement | null, override?: RouteFaceOverride): void {
  const faceKind = override?.kind ?? wizardKind;
  const faceRef = override?.ref ?? wizardRef;
  const faceShowTitle = override?.showTitle ?? wizardShowTitle;
  const faceFrom = override?.from ?? routeFieldValue('from');
  const faceTo = override?.to ?? routeFieldValue('to');
  const faceName = override?.name ?? (routeTagValue('name') || routeTagDefaultName());
  const faceBulbCount = override?.bulbCount ?? wizardBulbCount;
  const faceBulbs = override?.bulbs ?? wizardBulbs;
  const canvas = target ?? (document.getElementById('route-face') as HTMLCanvasElement | null);
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = '#0b0f16';
  ctx.fillRect(0, 0, W, H);
  for (let y = 0; y < H; y += 8) {
    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    ctx.fillRect(0, y, W, 1);
  }
  const spec = ROUTE_FACE_SPECS[faceKind];
  const img = getRouteFaceImage(faceKind);
  const scale = Math.min((W - 16) / spec.w, (H - 12) / spec.h);
  const dw = spec.w * scale;
  const dh = spec.h * scale;
  const dx = (W - dw) / 2;
  const dy = H - dh - 4;
  if (img.complete && img.naturalWidth > 0) {
    ctx.drawImage(img, dx, dy, dw, dh);
  }
  const mapX = (v: number): number => dx + v * scale;
  const mapY = (v: number): number => dy + v * scale;
  const [bx0, by0, bx1, by1] = spec.board;
  // Электробус: пиксельная молния по центру радиаторной решётки (без букв).
  if (faceKind === 'ebus') {
    const plateW = 44 * scale;
    const plateH = 38 * scale;
    const px = mapX(235) - plateW / 2;
    const py = mapY(404) - plateH / 2;
    ctx.save();
    ctx.fillStyle = '#05080c';
    pixelPanel(ctx, Math.round(px - 2), Math.round(py - 2), Math.round(plateW + 4), Math.round(plateH + 4), 2);
    ctx.fillStyle = '#0d171d';
    pixelPanel(ctx, Math.round(px), Math.round(py), Math.round(plateW), Math.round(plateH), 2);
    ctx.fillStyle = 'rgba(255, 216, 74, 0.45)';
    ctx.fillRect(Math.round(px + 2), Math.round(py), Math.round(plateW - 4), 1);
    // Молния рисуется в маленьком буфере и растягивается без сглаживания — как пиксель-арт.
    const bolt = document.createElement('canvas');
    bolt.width = 12;
    bolt.height = 18;
    const bc = bolt.getContext('2d');
    if (bc) {
      bc.clearRect(0, 0, 12, 18);
      bc.fillStyle = '#ffe15a';
      bc.beginPath();
      const pts: Array<[number, number]> = [
        [7.5, 0], [1, 9.5], [5, 9.5], [2, 18], [11, 6.5], [6.7, 6.5], [9.5, 0],
      ];
      pts.forEach(([x, y], idx) => { if (idx === 0) bc.moveTo(x, y); else bc.lineTo(x, y); });
      bc.closePath();
      bc.fill();
      // блик по левой грани
      bc.fillStyle = '#fff6b0';
      bc.beginPath();
      bc.moveTo(7.2, 1); bc.lineTo(2.5, 9); bc.lineTo(3.4, 9); bc.lineTo(8, 1);
      bc.closePath();
      bc.fill();
      ctx.imageSmoothingEnabled = false;
      const boltW = 22 * scale;
      const boltH = 33 * scale;
      ctx.shadowColor = 'rgba(255, 220, 80, 0.75)';
      ctx.shadowBlur = 4;
      ctx.drawImage(bolt, Math.round(mapX(235) - boltW / 2), Math.round(mapY(404) - boltH / 2), Math.round(boltW), Math.round(boltH));
    }
    ctx.restore();
  }

  // Табло не привязываем к ширине кузова (особенно узкого трамвая): задаём
  // минимальный читаемый размер на холсте, центрируя по исходному табло.
  const boardCx = mapX((bx0 + bx1) / 2);
  const boardCy = mapY((by0 + by1) / 2);
  const bw = Math.max((bx1 - bx0) * scale, Math.min(faceShowTitle ? 322 : 284, W - 40));
  const bh = Math.max((by1 - by0) * scale, faceShowTitle ? 98 : 86);
  const bx = boardCx - bw / 2;
  const by = boardCy - bh / 2;
  // Крупное табло: тёмная рамка, внутренний экран.
  ctx.fillStyle = '#05080c';
  pixelPanel(ctx, Math.round(bx - 4), Math.round(by - 4), Math.round(bw + 8), Math.round(bh + 8), 5);
  ctx.fillStyle = '#0e1711';
  pixelPanel(ctx, Math.round(bx), Math.round(by), Math.round(bw), Math.round(bh), 4);
  ctx.fillStyle = '#152112';
  pixelPanel(ctx, Math.round(bx + 3), Math.round(by + 3), Math.round(bw - 6), Math.round(bh - 6), 3);
  // Пиксельный LED-текст: рисуем в маленьком буфере и растягиваем без сглаживания.
  // Букву типа транспорта на табло не выводим — тип виден по самой морде,
  // а номеру и направлению остаётся больше места.
  const refLabel = faceRef.trim() || faceRef || '—';
  const small = document.createElement('canvas');
  if (faceShowTitle) {
    // Как на реальном табло: слева номер, справа — направление, разбитое на строки.
    const lw = Math.max(80, Math.round(bw / 1.15));
    const lh = Math.max(32, Math.round(bh / 1.15));
    small.width = lw;
    small.height = lh;
    const sc = small.getContext('2d');
    if (sc) {
      sc.fillStyle = '#152112';
      sc.fillRect(0, 0, lw, lh);
      sc.textBaseline = 'middle';
      sc.fillStyle = '#ffd45c';
      // Левая часть: только номер маршрута (без буквы типа) — компактно,
      // чтобы правой части с направлением досталось больше ширины.
      let refSize = Math.max(10, Math.floor(lh * 0.56));
      sc.font = 'bold ' + refSize + 'px "Courier New", monospace';
      const maxRef = Math.max(24, Math.round(lw * 0.22));
      let refWidth = sc.measureText(refLabel).width;
      if (refWidth > maxRef && refWidth > 0) {
        refSize = Math.max(8, Math.floor(refSize * maxRef / refWidth));
        sc.font = 'bold ' + refSize + 'px "Courier New", monospace';
        refWidth = sc.measureText(refLabel).width;
      }
      sc.textAlign = 'left';
      sc.fillText(refLabel, 2, lh / 2 + 1, maxRef);
      const splitX = Math.round(Math.min(maxRef, sc.measureText(refLabel).width) + 4);
      sc.fillStyle = 'rgba(255,212,92,0.45)';
      sc.fillRect(splitX - 3, 4, 1, lh - 8);
      // Правая часть: откуда → куда (или полное название), с переносами по словам.
      const from = faceFrom;
      const to = faceTo;
      const fullName = faceName;
      const sources = from && to ? [from, '→ ' + to] : [from || to || fullName];
      const wrap = (text: string, maxChars: number): string[] => {
        const words = text.split(/\s+/).filter(Boolean);
        const out: string[] = [];
        let current = '';
        for (const word of words) {
          const next = current ? current + ' ' + word : word;
          if (next.length > maxChars && current) {
            out.push(current);
            current = word;
          } else {
            current = next;
          }
        }
        if (current) out.push(current);
        return out.length > 0 ? out : [''];
      };
      let maxChars = 14;
      let lines = sources.flatMap((source) => wrap(source, maxChars));
      while (lines.length > 3 && maxChars < 30) {
        maxChars += 2;
        lines = sources.flatMap((source) => wrap(source, maxChars));
      }
      const rightW = Math.max(12, lw - splitX - 2);
      const lineH = lh / Math.max(1, lines.length);
      let destSize = Math.max(9, Math.floor(lineH * 0.62));
      sc.font = 'bold ' + destSize + 'px "Courier New", monospace';
      let widest = 0;
      for (const line of lines) widest = Math.max(widest, sc.measureText(line).width);
      if (widest > rightW && widest > 0) {
        destSize = Math.max(8, Math.floor(destSize * rightW / widest));
        sc.font = 'bold ' + destSize + 'px "Courier New", monospace';
      }
      sc.textAlign = 'left';
      sc.fillStyle = '#ffd45c';
      lines.forEach((line, index) => {
        sc.fillText(line, splitX, lineH * (index + 0.5) + 1, rightW);
      });
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(small, Math.round(bx + 4), Math.round(by + 4), Math.round(bw - 8), Math.round(bh - 8));
    }
  } else {
    const display = refLabel;
    const lw = Math.max(24, Math.round(bw / 2.1));
    const lh = Math.max(12, Math.round(bh / 2.1));
    small.width = lw;
    small.height = lh;
    const sc = small.getContext('2d');
    if (sc) {
      sc.imageSmoothingEnabled = false;
      sc.fillStyle = '#152112';
      sc.fillRect(0, 0, lw, lh);
      let fs = Math.max(8, Math.floor(lh * 0.62));
      sc.font = 'bold ' + fs + 'px "Courier New", monospace';
      const measured = sc.measureText(display).width;
      if (measured > lw - 4 && measured > 0) {
        fs = Math.max(7, Math.floor(fs * (lw - 4) / measured));
        sc.font = 'bold ' + fs + 'px "Courier New", monospace';
      }
      sc.textAlign = 'center';
      sc.textBaseline = 'middle';
      sc.fillStyle = '#ffd45c';
      sc.fillText(display, lw / 2, lh / 2 + 1, lw - 4);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(small, Math.round(bx + 4), Math.round(by + 4), Math.round(bw - 8), Math.round(bh - 8));
    }
  }
  // Лёгкие строки развёртки, как у диодного табло.
  ctx.fillStyle = 'rgba(0,0,0,0.28)';
  for (let ly = by + 6; ly < by + bh - 4; ly += 4) ctx.fillRect(bx + 4, Math.round(ly), bw - 8, 1);
  // Цветные софиты по бокам табло (на месте родных фар спрайта).
  const chosen = faceBulbs.slice(0, faceBulbCount);
  if (faceBulbCount > 0 && chosen.length > 0) {
    const hexFor = (token: string): string => WIZARD_BULB_PALETTE.find((item) => item.token === token)?.hex ?? '#ffd43b';
    const leftColor = hexFor(chosen[0]);
    const rightColor = hexFor(chosen[faceBulbCount >= 2 && chosen[1] ? 1 : 0]);
    const size = Math.max(9, Math.round(21 * scale));
    const lampY = by + Math.min(bh * 0.3, size + 6);
    const drawLamp = (lx: number, color: string): void => {
      const ly = lampY;
      ctx.save();
      ctx.shadowColor = color;
      ctx.shadowBlur = 9;
      ctx.fillStyle = '#070b11';
      ctx.fillRect(Math.round(lx - size / 2 - 2), Math.round(ly - size / 2 - 2), size + 4, size + 4);
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(lx - size / 2), Math.round(ly - size / 2), size, size);
      ctx.fillStyle = 'rgba(255,255,255,0.7)';
      const glint = Math.max(2, Math.round(size / 3));
      ctx.fillRect(Math.round(lx - size / 2 + 1), Math.round(ly - size / 2 + 1), glint, glint);
      ctx.restore();
    };
    // Софиты вплотную к бокам табло, чтобы цвет был хорошо виден.
    drawLamp(bx - size / 2 - 4, leftColor);
    drawLamp(bx + bw + size / 2 + 4, rightColor);
  }
  // Мягкое свечение табло.
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  const glow = ctx.createRadialGradient(bx + bw / 2, by + bh / 2, 4, bx + bw / 2, by + bh / 2, Math.max(bw, bh) * 0.75);
  glow.addColorStop(0, 'rgba(255,205,90,0.14)');
  glow.addColorStop(1, 'rgba(255,205,90,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(bx - 20, by - 20, bw + 40, bh + 40);
  ctx.restore();
}

function ensureWizardPalette(): void {
  const containers = [
    document.getElementById('wizard-bulb-palette'),
    ...Array.from(document.querySelectorAll<HTMLElement>('#wizard-bulb-pair .wizard-palette')),
  ].filter((item): item is HTMLElement => !!item);
  for (const palette of containers) {
    if (palette.children.length > 0) continue;
    for (const color of WIZARD_BULB_PALETTE) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wizard-bulb-swatch';
      btn.dataset.token = color.token;
      btn.title = color.label;
      btn.style.background = color.hex;
      palette.appendChild(btn);
    }
  }
}

function renderWizard(): void {
  document.getElementById('wizard-step-type')?.classList.toggle('hidden', wizardStep !== 0);
  document.getElementById('wizard-step-ref')?.classList.toggle('hidden', wizardStep !== 1);
  document.getElementById('wizard-step-bulbs')?.classList.toggle('hidden', wizardStep !== 2);
  const stepLabel = document.getElementById('wizard-step-label');
  if (stepLabel) {
    stepLabel.textContent = wizardStep === 0 ? 'Шаг 1 из 3 · Тип транспорта'
      : wizardStep === 1 ? 'Шаг 2 из 3 · Номер маршрута'
        : 'Шаг 3 из 3 · Софиты и кольцевой';
  }
  const fill = document.getElementById('wizard-progress-fill');
  if (fill) fill.style.width = ((wizardStep + 1) / 3 * 100).toFixed(1) + '%';
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.wizard-kind'))) {
    btn.classList.toggle('active', btn.dataset.routeKind === wizardKind);
  }
  document.getElementById('wizard-ebus-type')?.classList.toggle('hidden', wizardKind !== 'ebus');
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-ebus-type]'))) {
    btn.classList.toggle('active', btn.dataset.ebusType === wizardEbusType);
  }
  const ebusHint = document.getElementById('wizard-ebus-type-hint');
  if (ebusHint) ebusHint.textContent = EBUS_TYPE_INFO[wizardEbusType] ?? '';
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.wizard-bulb-count-btn'))) {
    btn.classList.toggle('active', Number(btn.dataset.bulbCount) === wizardBulbCount);
  }
  const single = document.getElementById('wizard-bulb-palette');
  if (single) single.classList.toggle('hidden', wizardBulbCount !== 1);
  const pair = document.getElementById('wizard-bulb-pair');
  if (pair) pair.classList.toggle('hidden', wizardBulbCount !== 2);
  for (const swatch of Array.from(document.querySelectorAll<HTMLButtonElement>('.wizard-bulb-swatch'))) {
    const token = swatch.dataset.token ?? '';
    const slotEl = swatch.closest<HTMLElement>('[data-bulb-slot]');
    const slot = slotEl ? Number(slotEl.dataset.bulbSlot) : 0;
    swatch.classList.toggle('picked', wizardBulbCount > 0 && wizardBulbs[slot] === token);
  }
  const input = document.getElementById('wizard-ref') as HTMLInputElement | null;
  if (input && input.value !== wizardRef) input.value = wizardRef;
  const roundtripBox = document.getElementById('wizard-roundtrip') as HTMLInputElement | null;
  if (roundtripBox) roundtripBox.checked = wizardRoundtrip;
  document.getElementById('wizard-back')?.classList.toggle('hidden', wizardStep === 0);
  const next = document.getElementById('wizard-next');
  if (next) next.textContent = wizardStep === 2 ? 'Готово' : 'Далее';
  drawRouteFace();
}

interface RouteWizardPrefill {
  kind: NewRouteKind;
  ref: string;
  bulbs: string[];
  ebusType?: string;
  roundtrip?: boolean;
}
function openRouteWizard(after?: () => void, prefill?: RouteWizardPrefill, applyConfig = true): void {
  wizardAfter = after ?? null;
  wizardApplyConfig = applyConfig;
  wizardKind = prefill?.kind ?? 'bus';
  wizardRef = prefill?.ref ?? '';
  wizardEbusType = prefill?.ebusType && prefill.ebusType in EBUS_TYPE_INFO ? prefill.ebusType : 'OC';
  wizardWireType = 'IMC';
  const tokens = prefill?.bulbs ?? [];
  wizardBulbCount = tokens.length >= 2 ? 2 : tokens.length === 1 ? 1 : 0;
  wizardBulbs = tokens.slice(0, 2);
  wizardRoundtrip = !!prefill?.roundtrip;
  normalizeWizardBulbs();
  wizardStep = 0;
  wizardShowTitle = false;
  ensureWizardPalette();
  document.getElementById('route-wizard')?.classList.remove('hidden');
  renderWizard();
}

function closeRouteWizard(): void {
  document.getElementById('route-wizard')?.classList.add('hidden');
  wizardAfter = null;
}

function pickWizardBulb(token: string, slot = 0): void {
  if (wizardBulbCount === 0) return;
  if (wizardBulbCount === 1) {
    wizardBulbs = [token];
  } else {
    normalizeWizardBulbs();
    wizardBulbs[slot === 1 ? 1 : 0] = token;
  }
  renderWizard();
}

function wizardNext(): void {
  if (wizardStep === 0) {
    wizardStep = 1;
    renderWizard();
    (document.getElementById('wizard-ref') as HTMLInputElement | null)?.focus();
    return;
  }
  if (wizardStep === 1) {
    const input = document.getElementById('wizard-ref') as HTMLInputElement | null;
    wizardRef = (input?.value ?? wizardRef).trim();
    if (!wizardRef) {
      input?.focus();
      return;
    }
    wizardStep = 2;
    normalizeWizardBulbs();
    renderWizard();
    return;
  }
  finishRouteWizard();
}

function wizardBack(): void {
  if (wizardStep === 0) return;
  wizardStep = (wizardStep - 1) as 0 | 1 | 2;
  renderWizard();
}

function applyNewRouteConfig(): void {
  newRouteKind = wizardKind;
  routeTagAuto = false;
  const routeValue = wizardKind === 'trolleybus' ? 'trolleybus' : wizardKind === 'tram' ? 'tram' : 'bus';
  setRouteTagValue('route', routeValue);
  const ref = wizardRef.trim();
  setRouteTagValue('ref', ref);
  const field = routeFieldInput('ref');
  if (field) field.value = ref;
  setRouteTagValue('electric_bus', wizardKind === 'ebus' ? 'yes' : '');
  setRouteTagValue('electric_bus:type', wizardKind === 'ebus' ? wizardEbusType : '');
  const bulbs = wizardBulbCount > 0 ? wizardBulbs.slice(0, wizardBulbCount) : [];
  setRouteTagValue('colour:route_bulb', bulbs.join(';'));
  setRouteTagValue('roundtrip', wizardRoundtrip ? 'yes' : '');
  refreshRouteTagPlaceholders();
}

function finishRouteWizard(): void {
  const after = wizardAfter;
  document.getElementById('route-wizard')?.classList.add('hidden');
  wizardAfter = null;
  const applyConfig = wizardApplyConfig;
  wizardApplyConfig = true;
  if (applyConfig) applyNewRouteConfig();
  after?.();
}

let geoBusy = false;
function setGeolocationStatus(text: string, error = false): void {
  for (const id of ['welcome-geo-status', 'welcome-jump-status']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.textContent = text;
    el.classList.toggle('error', error);
  }
}
function setGeoButtonsDisabled(disabled: boolean): void {
  for (const id of ['welcome-geo', 'welcome-jump-geo']) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (btn) btn.disabled = disabled;
  }
}
function findMyLocation(): void {
  if (geoBusy) return;
  if (!('geolocation' in navigator)) {
    setGeolocationStatus(t('Браузер не поддерживает геолокацию'), true);
    return;
  }
  geoBusy = true;
  setGeoButtonsDisabled(true);
  setGeolocationStatus(t('Определяем ваше местоположение…'));
  try {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        geoBusy = false;
        setGeoButtonsDisabled(false);
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        suppressFollowUntil = Date.now() + 1500;
        map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 16), duration: 900, essential: true });
        const hereText = tFormat('Вы здесь: {lat}, {lon}', { lat: lat.toFixed(5), lon: lon.toFixed(5) });
        setGeolocationStatus(hereText);
        setStatus(hereText);
        setDriveStatus(t('Телепорт к вашему местоположению'));
        void resolveCountryForPoint(lat, lon);
        hideWelcome();
      },
      (error) => {
        geoBusy = false;
        setGeoButtonsDisabled(false);
        const message = error.code === 1
          ? t('Доступ к геолокации запрещён — разрешите его в браузере')
          : error.code === 2
            ? t('Не удалось определить местоположение')
            : t('Время ожидания геолокации истекло');
        setGeolocationStatus(message, true);
        setStatus(message, 'error');
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  } catch {
    geoBusy = false;
    setGeoButtonsDisabled(false);
    setGeolocationStatus(t('Не удалось запросить геолокацию'), true);
  }
}

function setWelcomeView(view: 'location' | 'jump' | 'actions'): void {
  document.getElementById('welcome-location-view')?.classList.toggle('hidden', view !== 'location');
  document.getElementById('welcome-jump-view')?.classList.toggle('hidden', view !== 'jump');
  document.getElementById('welcome-actions-view')?.classList.toggle('hidden', view !== 'actions');
}
function showWelcomeActions(): void {
  setWelcomeView('actions');
}
async function updateWelcomeLocation(): Promise<void> {
  const textEl = document.getElementById('welcome-location-text');
  if (!textEl) return;
  const center = map.getCenter();
  const lat = center.lat;
  const lon = center.lng;
  textEl.textContent = t('Определяем город…');
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 6000);
    const url = 'https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&addressdetails=1&accept-language=ru&lat='
      + lat.toFixed(6) + '&lon=' + lon.toFixed(6);
    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    window.clearTimeout(timer);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json() as {
      address?: Record<string, string>;
      display_name?: string;
    };
    const addr = data.address ?? {};
    setDetectedCountry(addr.country_code);
    const city = addr.city || addr.town || addr.village || addr.municipality || addr.county || '';
    setDetectedCity(city);
    const rawRegion = addr.state || addr.region || addr.county || '';
    // Nominatim для Татарстана отдаёт просто «Татарстан» — добавляем «Республика».
    const region = rawRegion === 'Татарстан' ? 'Республика Татарстан' : rawRegion;
    if (city) {
      const hasRegion = !!region && region !== city;
      textEl.textContent = tFormat(
        hasRegion
          ? 'Вы находитесь в городе {city}, {region}. Остаться здесь или перейти в другую локацию?'
          : 'Вы находитесь в городе {city}. Остаться здесь или перейти в другую локацию?',
        { city, region },
      );
    } else {
      textEl.textContent = tFormat('Вы находитесь в точке {lat}, {lon}. Остаться здесь или перейти в другую локацию?', {
        lat: lat.toFixed(5), lon: lon.toFixed(5),
      });
    }
  } catch {
    textEl.textContent = tFormat('Вы находитесь в точке {lat}, {lon}. Остаться здесь или перейти в другую локацию?', {
      lat: lat.toFixed(5), lon: lon.toFixed(5),
    });
  }
}
// Приветствие «Что будем делать?» показываем не на каждом обновлении страницы, а с паузой:
// если страницу перезагрузили в течение 90 минут — не показываем; если прошло больше — показываем снова.
// (типичный компромисс между «раз за сессию» и «раз в сутки» для повторно используемого инструмента).
// Вопрос «Где вы находитесь?» при входе убран — локацию можно сменить кнопкой 📍 «Место» в шапке.
const WELCOME_LAST_KEY = 'otc.welcomeLastShown.v1';
const WELCOME_INTERVAL_MS = 90 * 60 * 1000;
function shouldShowWelcomeActions(): boolean {
  try {
    const last = Number(localStorage.getItem(WELCOME_LAST_KEY) ?? '0');
    if (!Number.isFinite(last) || last <= 0) return true;
    return Date.now() - last >= WELCOME_INTERVAL_MS;
  } catch {
    return true;
  }
}
function markWelcomeActionsShown(): void {
  try { localStorage.setItem(WELCOME_LAST_KEY, String(Date.now())); } catch { /* не критично */ }
}
function showWelcome(): void {
  welcomeJumpStandalone = false;
  // Страну/город для автоназвания маршрута по-прежнему определяем тихо, без вопроса пользователю.
  if (!detectedCountryCode || !detectedCity) {
    const center = map.getCenter();
    void resolveCountryForPoint(center.lat, center.lng);
  }
  if (!shouldShowWelcomeActions()) {
    document.getElementById('welcome-modal')?.classList.add('hidden');
    return;
  }
  markWelcomeActionsShown();
  setWelcomeView('actions');
  document.getElementById('welcome-modal')?.classList.remove('hidden');
}
function hideWelcome(): void {
  welcomeJumpStandalone = false;
  document.getElementById('welcome-modal')?.classList.add('hidden');
}
function hideSplash(): void {
  document.getElementById('splash')?.classList.add('hidden');
}
function showSplash(): void {
  document.getElementById('splash')?.classList.remove('hidden');
}
window.setTimeout(hideSplash, 15000);
async function welcomeJump(): Promise<void> {
  const input = document.getElementById('welcome-jump-input') as HTMLInputElement | null;
  const statusEl = document.getElementById('welcome-jump-status');
  if (!input || !statusEl) return;
  const text = input.value.trim();
  if (!text) {
    statusEl.textContent = t('Введите город, адрес или координаты');
    statusEl.classList.add('error');
    return;
  }
  const setMsg = (msg: string, error = false): void => {
    statusEl.textContent = msg;
    statusEl.classList.toggle('error', error);
  };
  const geo = parseGeoInput(text);
  if (geo) {
    suppressFollowUntil = Date.now() + 1500;
    map.flyTo({ center: [geo.lon, geo.lat], zoom: Math.max(map.getZoom(), 17), duration: 900 });
    void resolveCountryForPoint(geo.lat, geo.lon);
    setMsg(tFormat('Переход: {lat}, {lon}', { lat: geo.lat.toFixed(5), lon: geo.lon.toFixed(5) }));
    if (welcomeJumpStandalone) { hideWelcome(); welcomeJumpStandalone = false; }
    else setWelcomeView('actions');
    return;
  }
  setMsg(tFormat('Поиск «{text}»…', { text }));
  try {
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&accept-language=ru&q='
      + encodeURIComponent(text);
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const list = await res.json() as Array<{ display_name?: string; lat?: string; lon?: string; boundingbox?: string[]; address?: Record<string, string> }>;
    const hit = Array.isArray(list) ? list[0] : null;
    if (!hit || !hit.lat || !hit.lon) {
      setMsg(tFormat('Не найдено: {text}', { text }), true);
      return;
    }
    const lat = Number(hit.lat);
    const lon = Number(hit.lon);
    suppressFollowUntil = Date.now() + 1500;
    if (hit.address?.country_code) setDetectedCountry(hit.address.country_code);
    const hitCity = cityFromAddress(hit.address);
    if (hitCity) setDetectedCity(hitCity);
    if (!hit.address?.country_code || !hitCity) void resolveCountryForPoint(lat, lon);
    const bb = hit.boundingbox;
    if (bb && bb.length === 4) {
      const south = Number(bb[0]);
      const north = Number(bb[1]);
      const west = Number(bb[2]);
      const east = Number(bb[3]);
      if ([south, north, west, east].every(Number.isFinite) && north > south && east > west) {
        map.fitBounds([[west, south], [east, north]], { padding: 40, maxZoom: 15.5, duration: 900 });
      } else {
        map.flyTo({ center: [lon, lat], zoom: 14, duration: 900 });
      }
    } else {
      map.flyTo({ center: [lon, lat], zoom: 14, duration: 900 });
    }
    setMsg(tFormat('Найдено: {result}', { result: hit.display_name || text }));
    if (welcomeJumpStandalone) { hideWelcome(); welcomeJumpStandalone = false; }
    else setWelcomeView('actions');
  } catch (error) {
    setMsg(tFormat('Ошибка поиска: {error}', { error: error instanceof Error ? error.message : String(error) }), true);
  }
}

function syncFaceFromRoute(): void {
  wizardKind = newRouteKind ?? recordingKind();
  const ref = routeFieldValue('ref') || routeTagValue('ref');
  if (ref) wizardRef = ref;
  const raw = routeTagValue('colour:route_bulb');
  const tokens = raw.split(/[;|,]/).map((part) => part.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0) {
    wizardBulbCount = 0;
    wizardBulbs = [];
    return;
  }
  wizardBulbCount = tokens.length >= 2 ? 2 : 1;
  wizardBulbs = tokens.slice(0, 2).map((token, index) => {
    if (WIZARD_BULB_PALETTE.some((item) => item.token === token)) return token;
    const match = WIZARD_BULB_PALETTE.find((item) => item.hex.toLowerCase() === token);
    return match ? match.token : index === 0 ? 'yellow' : 'blue';
  });
}

const finishSchematicView = { zoom: 1, panX: 0, panY: 0 };

function finishSchematicGeometry(): { lines: LonLat[][]; stops: LonLat[]; platforms: LonLat[] } {
  const lines: LonLat[][] = [];
  const stops: LonLat[] = [];
  const platforms: LonLat[] = [];
  if (!draft) return { lines, stops, platforms };
  if (draft.path.length > 1) {
    lines.push(draft.path.map((p) => [p[0], p[1]] as LonLat));
  } else if (draft.ways.length > 0) {
    const chain: LonLat[] = [];
    for (const wayId of draft.ways) {
      const way = data.ways.get(wayId);
      if (!way) continue;
      let coords = wayCoords(way, data);
      if (coords.length < 2) continue;
      if (chain.length > 0) {
        const last = chain[chain.length - 1];
        const dStart = distanceMeters(last, coords[0]);
        const dEnd = distanceMeters(last, coords[coords.length - 1]);
        if (dEnd < dStart) coords = [...coords].reverse();
      }
      for (const c of coords) {
        const prev = chain[chain.length - 1];
        if (!prev || distanceMeters(prev, c) > 0.2) chain.push(c);
      }
    }
    if (chain.length > 1) lines.push(chain);
  }
  for (const member of draft.stops) {
    if ((member.role ?? 'stop') === 'platform') {
      const p = livePlatformPoint(member.platform ?? { type: 'node', id: member.stopId });
      if (p) platforms.push(p);
      continue;
    }
    const p = liveNodePoint(member.stopId);
    if (p) stops.push(p);
    if (member.platform) {
      const pp = livePlatformPoint(member.platform);
      if (pp) platforms.push(pp);
    }
  }
  return { lines, stops, platforms };
}

function drawFinishSchematic(): void {
  const canvas = document.getElementById('finish-schematic') as HTMLCanvasElement | null;
  if (!canvas || !draft) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(280, Math.round(rect.width || canvas.clientWidth || 520));
  const cssH = Math.max(180, Math.round(rect.height || canvas.clientHeight || 260));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.min(2800, Math.round(cssW * dpr));
  const H = Math.min(2000, Math.round(cssH * dpr));
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const k = Math.max(0.6, Math.min(W, H) / 600);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0d1522';
  ctx.fillRect(0, 0, W, H);
  const geo = finishSchematicGeometry();
  const allPts = [...geo.lines.flat(), ...geo.stops, ...geo.platforms];
  if (allPts.length === 0) return;
  let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
  for (const [lon, lat] of allPts) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  const pad = 28 * k;
  const baseScale = Math.min((W - pad * 2) / Math.max(1e-7, maxLon - minLon), (H - pad * 2) / Math.max(1e-7, maxLat - minLat));
  const ox = (W - (maxLon - minLon) * baseScale) / 2;
  const oy = (H - (maxLat - minLat) * baseScale) / 2;
  const v = finishSchematicView;
  const tx = (lon: number): number => (ox + (lon - minLon) * baseScale - W / 2) * v.zoom + W / 2 + v.panX;
  const ty = (lat: number): number => (H - oy - (lat - minLat) * baseScale - H / 2) * v.zoom + H / 2 + v.panY;
  const zoomLine = Math.max(1, Math.min(2.4, Math.sqrt(v.zoom)));
  const strokeLine = (coords: LonLat[], color: string, width: number): void => {
    if (coords.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = width * k * zoomLine;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    coords.forEach((c, i) => { if (i === 0) ctx.moveTo(tx(c[0]), ty(c[1])); else ctx.lineTo(tx(c[0]), ty(c[1])); });
    ctx.stroke();
    ctx.restore();
  };
  for (const line of geo.lines) strokeLine(line, '#2f6f8f', 5);
  for (const p of geo.platforms) {
    ctx.fillStyle = '#ffa94d';
    ctx.strokeStyle = '#0d1522';
    ctx.lineWidth = 1.5 * k;
    ctx.beginPath(); ctx.arc(tx(p[0]), ty(p[1]), 4.2 * k * zoomLine, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
  for (const p of geo.stops) {
    ctx.fillStyle = '#f3f7ff';
    ctx.strokeStyle = '#0d1522';
    ctx.lineWidth = 1.5 * k;
    ctx.beginPath(); ctx.arc(tx(p[0]), ty(p[1]), 4.2 * k * zoomLine, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
}

function updateFinishHeader(): void {
  if (finishContext.mode === 'edit') {
    const relation = data.relations.get(finishContext.relationId);
    if (!relation) return;
    const nameBox = document.getElementById('finish-name');
    const title = String(relation.tags.name || relation.tags.ref || ('#' + relation.id)).trim();
    if (nameBox) nameBox.textContent = title;
    const summary = document.getElementById('finish-summary');
    if (summary) {
      const kindLabel = ROUTE_PROP_KIND_LABELS[routeKindFromTags(relation.tags)] ?? 'Автобус';
      const from = relation.tags.from ?? '';
      const to = relation.tags.to ?? '';
      const stopCount = relation.members.filter((member) => member.type === 'node' && (isStopRole(member.role) || isPlatformMemberRole(member.role))).length;
      const wayCount = relation.members.filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role)).length;
      summary.textContent = kindLabel + (relation.tags.ref ? ' · № ' + relation.tags.ref : '')
        + ' · остановок/платформ: ' + stopCount + ' · ways: ' + wayCount
        + (from || to ? ' · ' + from + ' → ' + to : '');
    }
    drawRouteFace(document.getElementById('finish-face') as HTMLCanvasElement | null, faceOverrideFromProps(relation, undefined));
    return;
  }
  if (!draft) return;
  const nameBox = document.getElementById('finish-name');
  if (nameBox) nameBox.textContent = routeTagValue('name') || routeTagDefaultName();
  const summary = document.getElementById('finish-summary');
  if (summary) {
    const kindLabel = wizardKind === 'trolleybus' ? 'Троллейбус' : wizardKind === 'tram' ? 'Трамвай' : wizardKind === 'ebus' ? 'Электробус' : 'Автобус';
    const from = routeFieldValue('from');
    const to = routeFieldValue('to');
    summary.textContent = kindLabel + ' · № ' + (wizardRef || routeFieldValue('ref') || 'без номера')
      + ' · членов маршрута: ' + draft.stops.length + ' · ways: ' + draft.ways.length
      + (from || to ? ' · ' + from + ' → ' + to : '');
  }
  syncFaceFromRoute();
  drawRouteFace(document.getElementById('finish-face') as HTMLCanvasElement | null);
}

function syncFinishTagToLeftPanel(row: RouteTagRow): void {
  const left = tagInputs.get(row);
  if (!left) return;
  if (document.activeElement !== left.key) left.key.value = row.key;
  if (document.activeElement !== left.value) left.value.value = row.value;
  left.key.title = row.key;
  left.value.title = row.value;
  left.value.placeholder = routeTagPlaceholder(row.key.trim());
}

/** Применить правки таблицы тегов в режиме редактирования существующего маршрута. */
function applyFinishEditRelationTags(): void {
  if (finishContext.mode !== 'edit') return;
  const relation = data.relations.get(finishContext.relationId);
  if (!relation) return;
  const tags: Record<string, string> = {};
  for (const row of editFinishTagRows) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (key && value) tags[key] = value;
  }
  relation.tags = tags;
  locallyModifiedRelations.set(relation.id, relation);
  if (editedRelations.has(relation.id)) editedRelations.set(relation.id, { ...tags });
  updatePendingRouteXmlForRelation(relation);
  updateExportButton();
  scheduleLocalDraftSave();
}

function renderFinishEditTags(focusRow?: RouteTagRow): void {
  const list = document.getElementById('finish-tags');
  if (!list) return;
  list.textContent = '';
  let focusTarget: HTMLInputElement | null = null;
  for (const row of editFinishTagRows) {
    const line = document.createElement('div');
    line.className = 'tag-row';
    const key = document.createElement('input');
    key.className = 'tag-key';
    key.value = row.key;
    key.placeholder = 'ключ';
    key.spellcheck = false;
    key.setAttribute('list', 'route-tag-keys');
    key.title = row.key;
    const value = document.createElement('input');
    value.className = 'tag-value';
    value.value = row.value;
    value.placeholder = routeTagPlaceholder(row.key.trim());
    value.spellcheck = false;
    value.title = row.value;
    key.addEventListener('input', () => {
      row.key = key.value;
      key.title = key.value;
      value.placeholder = routeTagPlaceholder(row.key.trim());
      applyFinishEditRelationTags();
    });
    value.addEventListener('input', () => {
      row.value = value.value;
      value.title = value.value;
      applyFinishEditRelationTags();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'stop-remove';
    remove.textContent = '×';
    remove.title = 'Удалить тег';
    remove.addEventListener('click', () => {
      const index = editFinishTagRows.indexOf(row);
      if (index >= 0) editFinishTagRows.splice(index, 1);
      applyFinishEditRelationTags();
      renderFinishEditTags();
    });
    applyLockedTagRow(line, key, value, remove, isLockedRouteTag(row));
    line.append(key, value, remove);
    list.appendChild(line);
    if (focusRow === row) focusTarget = key;
  }
  if (focusTarget) focusTarget.focus();
}

/** Похож ли черновик на кольцевой: совпадают начало/конец пути или первая и последняя остановки. */
function isDraftCircularRoute(): boolean {
  if (!draft) return false;
  const stops = draft.stops.filter((member) => (member.role ?? 'stop') !== 'platform');
  if (stops.length >= 2) {
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (first.stopId === last.stopId) return true;
    const pointOf = (member: RouteStop): LonLat | null => {
      if (member.created) return [member.created.lon, member.created.lat];
      const created = createdStops.find((item) => item.tempId === member.stopId);
      if (created) return [created.lon, created.lat];
      const node = data.nodes.get(member.stopId);
      return node ? [node.lon, node.lat] : null;
    };
    const a = pointOf(first);
    const b = pointOf(last);
    if (a && b && distanceMeters(a, b) <= 25) return true;
  }
  if (draft.path.length >= 3) {
    const a = draft.path[0];
    const b = draft.path[draft.path.length - 1];
    if (distanceMeters(a, b) <= 25) {
      let total = 0;
      for (let i = 1; i < draft.path.length; i++) total += distanceMeters(draft.path[i - 1], draft.path[i]);
      if (total >= 80) return true;
    }
  }
  return false;
}

function updateFinishRoundtripSuggestion(): void {
  const box = document.getElementById('finish-roundtrip-suggest');
  const toggle = document.getElementById('finish-roundtrip-toggle') as HTMLInputElement | null;
  if (!box || !toggle) return;
  const show = finishContext.mode === 'new' && isDraftCircularRoute();
  box.classList.toggle('hidden', !show);
  if (show) toggle.checked = isRoundtripTags({ roundtrip: routeTagValue('roundtrip') });
}

function renderFinishTags(focusRow?: RouteTagRow): void {
  const list = document.getElementById('finish-tags');
  if (!list) return;
  list.textContent = '';
  updateFinishRoundtripSuggestion();
  if (finishContext.mode === 'edit') {
    renderFinishEditTags(focusRow);
    return;
  }
  let focusTarget: HTMLInputElement | null = null;
  for (const row of routeTags) {
    const line = document.createElement('div');
    line.className = 'tag-row';
    const key = document.createElement('input');
    key.className = 'tag-key';
    key.value = row.key;
    key.placeholder = 'ключ';
    key.spellcheck = false;
    key.setAttribute('list', 'route-tag-keys');
    key.title = row.key;
    const value = document.createElement('input');
    value.className = 'tag-value';
    value.value = row.value;
    value.placeholder = routeTagPlaceholder(row.key.trim());
    value.spellcheck = false;
    value.title = row.value;
    key.addEventListener('input', () => {
      row.key = key.value;
      key.title = key.value;
      value.placeholder = routeTagPlaceholder(row.key.trim());
      if (row.key.trim() === 'route') routeTagAuto = false;
      const field = routeFieldInput(row.key.trim());
      if (field && row.value.trim() && field.value !== row.value) field.value = row.value;
      syncFinishTagToLeftPanel(row);
      updateFinishHeader();
      scheduleLocalDraftSave();
    });
    value.addEventListener('input', () => {
      row.value = value.value;
      value.title = value.value;
      const tagKey = row.key.trim();
      if (tagKey === 'route') routeTagAuto = false;
      if (tagKey === 'from') autoFromTag = false;
      if (tagKey === 'to') autoToTag = false;
      const field = routeFieldInput(tagKey);
      if (field && field.value !== row.value) field.value = row.value;
      refreshRouteTagPlaceholders();
      syncFinishTagToLeftPanel(row);
      updateFinishHeader();
      scheduleLocalDraftSave();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'stop-remove';
    remove.textContent = '×';
    remove.title = 'Удалить тег';
    remove.addEventListener('click', () => {
      const index = routeTags.indexOf(row);
      if (index >= 0) routeTags.splice(index, 1);
      renderFinishTags();
      renderRouteTags();
      updateFinishHeader();
      scheduleLocalDraftSave();
    });
    applyLockedTagRow(line, key, value, remove, isLockedRouteTag(row));
    line.append(key, value, remove);
    list.appendChild(line);
    if (focusRow === row) focusTarget = key;
  }
  if (focusTarget) focusTarget.focus();
}

function renderFinishMembers(): void {
  const box = document.getElementById('finish-members');
  const title = document.getElementById('finish-members-title');
  if (!box) return;
  box.textContent = '';
  if (!draft) return;
  const stopMembers = draft.stops;
  if (title) {
    title.textContent = 'Члены маршрута: остановок/платформ ' + stopMembers.length + ' · дорог ' + draft.ways.length;
  }
  const addRow = (text: string, muted = false): void => {
    const row = document.createElement('div');
    row.className = 'row' + (muted ? ' muted' : '');
    row.textContent = text;
    box.appendChild(row);
  };
  if (stopMembers.length === 0) {
    addRow('Остановок и платформ пока нет', true);
  } else {
    stopMembers.forEach((member, index) => {
      const isPlatform = (member.role ?? 'stop') === 'platform';
      const access = member.access === 'entry' ? ' · только вход' : member.access === 'exit' ? ' · только выход' : '';
      addRow((index + 1) + '. ' + liveDraftMemberLabel(member)
        + ' · ' + (isPlatform ? 'платформа' : 'остановка') + access);
    });
  }
  if (draft.ways.length > 0) {
    addRow('Дороги (way): ' + draft.ways.length, true);
    draft.ways.forEach((wayId, index) => {
      const way = data.ways.get(wayId);
      const name = way?.tags.name?.trim() || way?.tags.ref?.trim() || '';
      addRow((index + 1) + '. way ' + wayId + (name ? ' · ' + name : ''));
    });
  }
}

type FinishStep = 1 | 2 | 3;
let finishStep: FinishStep = 1;
type FinishContext =
  | { mode: 'new' }
  | { mode: 'edit'; relationId: number; title: string; copy?: boolean };
let finishContext: FinishContext = { mode: 'new' };
let editFinishTagRows: RouteTagRow[] = [];

interface FinishAccessGroup {
  members: RouteStop[];
  label: string;
  access?: StopAccess;
}

function finishAccessFromRole(role: string): StopAccess | undefined {
  return role.endsWith('_entry_only') ? 'entry' : role.endsWith('_exit_only') ? 'exit' : undefined;
}

interface FinishEditAccessGroup {
  stop: OsmMember | null;
  platforms: OsmMember[];
  label: string;
  access?: StopAccess;
}

/** Группы остановок существующего (или изменённого) отношения для таблицы вход/выход. */
function finishEditAccessGroups(relation: OsmRelation): FinishEditAccessGroup[] {
  const groups = extractStopGroupsForModify(relation).filter((group) => group.stop !== null || group.platforms.length > 0);
  const norm = (value: string): string => value.trim().toLowerCase().replace(/ё/g, 'е');
  return groups.map((group) => {
    const stopLabel = group.stopId !== null ? stopLabelForModify(group.stopId) : '';
    const platformLabels = group.platforms.map((member) => memberDisplayNameForModify(member)).filter(Boolean);
    const extraPlatforms = stopLabel
      ? platformLabels.filter((value) => norm(value) !== norm(stopLabel))
      : platformLabels;
    const label = (stopLabel || platformLabels[0] || 'остановка')
      + (stopLabel && extraPlatforms.length > 0 ? ' · платформа: ' + extraPlatforms.join(', ') : '')
      + (group.stop === null ? ' · только платформа' : '');
    const access = group.stop ? finishAccessFromRole(group.stop.role) : finishAccessFromRole(group.platforms[0]?.role ?? '');
    return { stop: group.stop, platforms: group.platforms, label, access };
  });
}

function setFinishEditGroupAccess(group: FinishEditAccessGroup, access?: StopAccess): void {
  if (finishContext.mode !== 'edit') return;
  const relation = data.relations.get(finishContext.relationId);
  if (!relation) return;
  const keys = new Set<string>();
  if (group.stop) keys.add(group.stop.type + ':' + group.stop.ref);
  for (const platform of group.platforms) keys.add(platform.type + ':' + platform.ref);
  const suffix = access === 'entry' ? '_entry_only' : access === 'exit' ? '_exit_only' : '';
  const next = relation.members.map((member) => {
    if (!keys.has(member.type + ':' + member.ref)) return { ...member };
    const base = isPlatformMemberRole(member.role) ? 'platform' : 'stop';
    return { ...member, role: base + suffix };
  });
  editRouteRelationMembers(relation.id, next, 'роль «' + group.label + '»: ' + memberAccessLabel(access));
  renderFinishAccessTable();
}

const FINISH_ACCESS_OPTIONS: Array<{ value: StopAccess | undefined; label: string; icon: string }> = [
  { value: 'entry', label: 'Только вход', icon: stopAccessEntryUrl },
  { value: undefined, label: 'Вход и выход', icon: stopAccessBothUrl },
  { value: 'exit', label: 'Только выход', icon: stopAccessExitUrl },
];

/** Кнопка выбора типа остановки: только пиктограмма двери (подпись — в заголовке столбца). */
function fillFinishAccessButton(btn: HTMLButtonElement, option: { label: string; icon: string }): void {
  const img = document.createElement('img');
  img.className = 'finish-access-icon';
  img.src = option.icon;
  img.alt = '';
  img.draggable = false;
  btn.title = option.label;
  btn.setAttribute('aria-label', option.label);
  btn.append(img);
}

/** Одинаковая ширина трёх колонок с дверьми: по самому длинному заголовку текущего языка. */
function setEqualFinishAccessColumns(table: HTMLTableElement, headerCells: HTMLTableCellElement[], labels: string[]): void {
  let maxText = 0;
  const ctx = document.createElement('canvas').getContext('2d');
  if (ctx && headerCells[0]) {
    const cs = getComputedStyle(headerCells[0]);
    ctx.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
    const ls = parseFloat(cs.letterSpacing) || 0;
    for (const label of labels) {
      const text = t(label).toLocaleUpperCase();
      const width = ctx.measureText(text).width + Math.max(0, text.length - 1) * ls;
      if (width > maxText) maxText = width;
    }
  }
  // 16px — горизонтальные отступы ячейки заголовка, 6px — небольшой запас.
  const colWidth = Math.ceil(Math.max(76, maxText + 22));
  table.style.setProperty('--finish-access-col-w', colWidth + 'px');
}

function renderFinishEditAccessTable(table: HTMLTableElement): void {
  if (finishContext.mode !== 'edit') return;
  const relation = data.relations.get(finishContext.relationId);
  const groups = relation ? finishEditAccessGroups(relation) : [];
  const accessLabels = ['Только вход', 'Вход и выход', 'Только выход'];
  const colgroup = document.createElement('colgroup');
  colgroup.appendChild(document.createElement('col'));
  for (let i = 0; i < accessLabels.length; i++) {
    const col = document.createElement('col');
    col.className = 'finish-access-col';
    colgroup.appendChild(col);
  }
  table.appendChild(colgroup);
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const headerCells: HTMLTableCellElement[] = [];
  for (const text of ['Остановка', ...accessLabels]) {
    const th = document.createElement('th');
    th.textContent = text;
    headRow.appendChild(th);
    headerCells.push(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  setEqualFinishAccessColumns(table, headerCells.slice(1), accessLabels);
  const tbody = document.createElement('tbody');
  if (groups.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'finish-stops-empty';
    td.textContent = 'Остановок и платформ пока нет';
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  const options = FINISH_ACCESS_OPTIONS;
  groups.forEach((group, index) => {
    const tr = document.createElement('tr');
    const nameTd = document.createElement('td');
    nameTd.className = 'finish-stop-name';
    nameTd.textContent = (index + 1) + '. ' + group.label;
    tr.appendChild(nameTd);
    for (const option of options) {
      const td = document.createElement('td');
      td.className = 'finish-access-cell';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'finish-access-btn' + (group.access === option.value ? ' active' : '');
      fillFinishAccessButton(btn, option);
      btn.setAttribute('aria-pressed', String(group.access === option.value));
      btn.addEventListener('click', () => setFinishEditGroupAccess(group, option.value));
      td.appendChild(btn);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
}
/** Группы остановок черновика (stop_position + его платформа) для таблицы вход/выход. */
function finishAccessGroups(): FinishAccessGroup[] {
  const groups: Array<{ members: RouteStop[] }> = [];
  if (!draft) return [];
  for (const member of draft.stops) {
    const isPlatform = (member.role ?? 'stop') === 'platform';
    if (isPlatform) {
      const last = groups[groups.length - 1];
      if (last && last.members.some((item) => (item.role ?? 'stop') !== 'platform')) {
        last.members.push(member);
        continue;
      }
    }
    groups.push({ members: [member] });
  }
  const norm = (value: string): string => value.trim().toLowerCase().replace(/ё/g, 'е');
  return groups.map(({ members }) => {
    const stopMember = members.find((item) => (item.role ?? 'stop') !== 'platform') ?? null;
    const platformMembers = members.filter((item) => (item.role ?? 'stop') === 'platform');
    const stopLabel = stopMember ? liveDraftMemberLabel(stopMember) : '';
    const platformLabels = platformMembers.map((item) => liveDraftMemberLabel(item)).filter(Boolean);
    const extraPlatforms = stopLabel
      ? platformLabels.filter((value) => norm(value) !== norm(stopLabel))
      : platformLabels;
    const label = (stopLabel || platformLabels[0] || 'остановка')
      + (stopLabel && extraPlatforms.length > 0 ? ' · платформа: ' + extraPlatforms.join(', ') : '')
      + (!stopMember ? ' · только платформа' : '');
    const primary = stopMember ?? members[0];
    return { members, label, access: primary?.access };
  });
}

function setFinishGroupAccess(group: FinishAccessGroup, access?: StopAccess): void {
  if (group.members.every((member) => member.access === access)) return;
  const prev: Array<StopAccess | undefined> = group.members.map((member) => member.access);
  const apply = (value: StopAccess | undefined, restore?: Array<StopAccess | undefined>): void => {
    group.members.forEach((member, index) => {
      member.access = restore ? restore[index] : value;
    });
    refreshAfterDraftStops();
    renderFinishAccessTable();
    scheduleLocalDraftSave();
  };
  apply(access);
  pushHistory('роль «' + group.label + '»: ' + memberAccessLabel(access),
    () => apply(undefined, prev),
    () => apply(access));
}

function renderFinishAccessTable(): void {
  const table = document.getElementById('finish-stops-table') as HTMLTableElement | null;
  if (!table) return;
  table.textContent = '';
  if (finishContext.mode === 'edit') {
    renderFinishEditAccessTable(table);
    return;
  }
  const groups = finishAccessGroups();
  const accessLabels = ['Только вход', 'Вход и выход', 'Только выход'];
  const colgroup = document.createElement('colgroup');
  colgroup.appendChild(document.createElement('col'));
  for (let i = 0; i < accessLabels.length; i++) {
    const col = document.createElement('col');
    col.className = 'finish-access-col';
    colgroup.appendChild(col);
  }
  table.appendChild(colgroup);
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const headerCells: HTMLTableCellElement[] = [];
  for (const text of ['Остановка', ...accessLabels]) {
    const th = document.createElement('th');
    th.textContent = text;
    headRow.appendChild(th);
    headerCells.push(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  setEqualFinishAccessColumns(table, headerCells.slice(1), accessLabels);
  const tbody = document.createElement('tbody');
  if (groups.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'finish-stops-empty';
    td.textContent = 'Остановок и платформ пока нет';
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  const options = FINISH_ACCESS_OPTIONS;
  groups.forEach((group, index) => {
    const tr = document.createElement('tr');
    const nameTd = document.createElement('td');
    nameTd.className = 'finish-stop-name';
    nameTd.textContent = (index + 1) + '. ' + group.label;
    tr.appendChild(nameTd);
    for (const option of options) {
      const td = document.createElement('td');
      td.className = 'finish-access-cell';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'finish-access-btn' + (group.access === option.value ? ' active' : '');
      fillFinishAccessButton(btn, option);
      btn.setAttribute('aria-pressed', String(group.access === option.value));
      btn.addEventListener('click', () => setFinishGroupAccess(group, option.value));
      td.appendChild(btn);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
}

const FINISH_NEW_SCHEMATIC_LEGEND = '<span><i style="background:#2f6f8f"></i>линия маршрута</span><span><i style="background:#f3f7ff"></i>остановки</span><span><i style="background:#ffa94d"></i>платформы</span><span style="opacity:.65">колесо — масштаб · перетаскивание — сдвиг · двойной клик — сброс</span>';

function updateFinishPreviewLayout(): void {
  const edit = finishContext.mode === 'edit';
  const copy = finishContext.mode === 'edit' && !!finishContext.copy;
  document.getElementById('finish-schematic')?.classList.toggle('hidden', edit);
  document.getElementById('finish-edit-compare')?.classList.toggle('hidden', !edit);
  document.getElementById('finish-continue')?.classList.toggle('hidden', edit);
  document.getElementById('finish-repair')?.classList.toggle('hidden', edit);
  document.querySelector('.finish-preview-actions')?.classList.toggle('edit-mode', edit);
  const legend = document.getElementById('finish-schematic-legend');
  if (legend) {
    if (edit) {
      legend.innerHTML = copy
        ? '<span><i style="background:#3f6fb5"></i>исходный маршрут</span><span><i style="background:#2f6f8f"></i>новая копия</span><span><i style="background:#f3f7ff"></i>остановки (без названий)</span>'
        : '<span><i style="background:#3f6fb5"></i>было</span><span><i style="background:#2f6f8f"></i>стало</span><span><i style="background:#ff5d5d"></i>убрано</span><span><i style="background:#4ee08a"></i>добавлено</span><span><i style="background:#f3f7ff"></i>остановки (без названий)</span>';
    } else {
      legend.innerHTML = FINISH_NEW_SCHEMATIC_LEGEND;
    }
  }
}

function setFinishStep(step: FinishStep): void {
  finishStep = step;
  const steps = ['finish-step-stops', 'finish-step-tags', 'finish-step-preview'];
  steps.forEach((id, index) => {
    document.getElementById(id)?.classList.toggle('hidden', index + 1 !== step);
  });
  const stepLabel = document.getElementById('finish-step-label');
  if (stepLabel) stepLabel.textContent = 'Шаг ' + step + ' из 3';
  const title = document.getElementById('finish-title');
  if (title) {
    title.textContent = step === 1 ? 'Остановки: вход и выход'
      : step === 2 ? 'Теги маршрута'
        : (finishContext.mode === 'edit' ? finishContext.title : 'Маршрут записан');
  }
  const prev = document.getElementById('finish-prev') as HTMLButtonElement | null;
  if (prev) {
    prev.disabled = step === 1;
    prev.style.visibility = step === 1 ? 'hidden' : 'visible';
  }
  const next = document.getElementById('finish-next') as HTMLButtonElement | null;
  if (next) {
    next.textContent = step === 1 ? 'Далее: теги маршрута →'
      : step === 2 ? 'Далее: морда и карта →' : '💾 Экспортировать .osm';
    next.title = step === 3 ? 'Скачать все накопленные изменения одним файлом .osm для JOSM' : '';
  }
  if (step === 1) renderFinishAccessTable();
  else if (step === 2) renderFinishTags();
  else {
    updateFinishHeader();
    requestAnimationFrame(() => {
      if (finishContext.mode === 'edit') drawModifyCompareCanvas('finish-edit-compare');
      else drawFinishSchematic();
    });
  }
}

/** Открыть итоговый мастер для действия с существующим маршрутом (изменение/обрезка/копия/перерисовка). */
function openEditResultWizard(relationId: number, options: {
  oldRelation?: OsmRelation | null;
  oldData?: OsmData | null;
  title?: string;
  copy?: boolean;
  compareData?: ModifyCompareData;
} = {}): void {
  const relation = data.relations.get(relationId);
  if (!relation) return;
  const oldRel = options.oldRelation ?? null;
  const oldData = options.oldData ?? data;
  const oldWayIds = new Set<number>();
  const newWayIds = new Set<number>();
  if (oldRel) {
    for (const member of oldRel.members) if (member.type === 'way' && !isPlatformMemberRole(member.role)) oldWayIds.add(member.ref);
  }
  for (const member of relation.members) if (member.type === 'way' && !isPlatformMemberRole(member.role)) newWayIds.add(member.ref);
  const removedLines: LonLat[][] = [];
  const addedLines: LonLat[][] = [];
  for (const id of oldWayIds) {
    if (newWayIds.has(id)) continue;
    const way = oldData.ways.get(id) ?? data.ways.get(id);
    const src = oldData.ways.has(id) ? oldData : data;
    if (!way) continue;
    const line = wayCoords(way, src);
    if (line.length > 1) removedLines.push(line);
  }
  for (const id of newWayIds) {
    if (oldWayIds.has(id)) continue;
    const way = data.ways.get(id);
    if (!way) continue;
    const line = wayCoords(way, data);
    if (line.length > 1) addedLines.push(line);
  }
  modifyCompareData = options.compareData ?? {
    oldRelLines: oldRel ? routeLines(oldRel, oldData) : [],
    newRelLines: routeLines(relation, data),
    removedLines,
    addedLines,
    oldStops: oldRel ? routeStopPoints(oldRel) : [],
    newStops: routeStopPoints(relation),
  };
  modifyCompareView.zoom = 1;
  modifyCompareView.panX = 0;
  modifyCompareView.panY = 0;
  finishContext = { mode: 'edit', relationId, title: options.title ?? 'Маршрут изменён', copy: !!options.copy };
  editFinishTagRows = Object.entries(relation.tags).map(([key, value]) => ({ key, value }));
  finishStep = 1;
  finishSchematicView.zoom = 1;
  finishSchematicView.panX = 0;
  finishSchematicView.panY = 0;
  updateFinishPreviewLayout();
  updateFinishHeader();
  renderFinishAccessTable();
  renderFinishTags();
  hideTip();
  document.getElementById('finish-modal')?.classList.remove('hidden');
  setFinishStep(1);
}

function openFinishModal(): void {
  if (!draft || (draft.ways.length === 0 && draft.stops.length === 0)) return;
  if (!routeModification && alignNewRouteToStops(draft)) {
    updateDraftLine(draft.path);
    refreshDraftStops();
  }
  syncFaceFromRoute();
  wizardShowTitle = true;
  finishContext = { mode: 'new' };
  editFinishTagRows = [];
  finishStep = 1;
  updateFinishPreviewLayout();
  updateFinishHeader();
  renderFinishAccessTable();
  renderFinishTags();
  renderFinishMembers();
  finishSchematicView.zoom = 1;
  finishSchematicView.panX = 0;
  finishSchematicView.panY = 0;
  hideTip();
  document.getElementById('finish-modal')?.classList.remove('hidden');
  setFinishStep(1);
}
function closeFinishModal(): void {
  document.getElementById('finish-modal')?.classList.add('hidden');
}

let pairModalResolve: ((choice: 'primary' | 'skip' | 'cancel') => void) | null = null;
function closePairModal(choice: 'primary' | 'skip' | 'cancel'): void {
  document.getElementById('pair-modal')?.classList.add('hidden');
  const resolve = pairModalResolve;
  pairModalResolve = null;
  resolve?.(choice);
}
function askPairModal(opts: {
  title: string; text: string;
  primaryLabel: string; primarySub: string;
  skipLabel: string; skipSub: string;
}): Promise<'primary' | 'skip' | 'cancel'> {
  const modal = document.getElementById('pair-modal');
  if (!modal) return Promise.resolve('skip');
  (document.getElementById('pair-title') as HTMLElement).textContent = opts.title;
  (document.getElementById('pair-text') as HTMLElement).textContent = opts.text;
  const primary = document.getElementById('pair-primary') as HTMLButtonElement;
  const skip = document.getElementById('pair-skip') as HTMLButtonElement;
  primary.querySelector('b')!.textContent = opts.primaryLabel;
  primary.querySelector('span')!.textContent = opts.primarySub;
  skip.querySelector('b')!.textContent = opts.skipLabel;
  skip.querySelector('span')!.textContent = opts.skipSub;
  modal.classList.remove('hidden');
  primary.focus();
  return new Promise((resolve) => { pairModalResolve = resolve; });
}
function stopInStopArea(stopId: number): boolean {
  for (const rel of data.relations.values()) {
    if (rel.tags.public_transport !== 'stop_area' || deletedRelations.has(rel.id)) continue;
    if (rel.members.some((member) => member.type === 'node' && member.ref === stopId)) return true;
  }
  return newAreas.some((area) => area.stopId === stopId);
}
function createStartArea(name: string, stopId: number, platform: PlatformRef): void {
  const area: StopAreaDraft = {
    id: nextAreaId--,
    name,
    stopId,
    platformType: platform.type,
    platformId: platform.id,
  };
  newAreas.push(area);
  pushHistory('отношение остановки «' + name + '»', () => {
    const index = newAreas.indexOf(area);
    if (index >= 0) newAreas.splice(index, 1);
  }, () => {
    newAreas.push(area);
  });
}
function findStartPlatform(stop: StopCandidate): PlatformCandidate | null {
  const ref = stop.platform;
  if (!ref) return null;
  if (ref.type === 'node' && ref.id < 0) {
    const created = createdPlatforms.find((item) => item.tempId === ref.id);
    return created ? { ref: { type: 'node', id: created.tempId }, label: created.name, lon: created.lon, lat: created.lat } : null;
  }
  return platformCandidates.find((item) => item.ref.type === ref.type && item.ref.id === ref.id) ?? null;
}
/** Перед стартом: предложить добавить/создать платформу и stop_area для стартовой остановки. */
async function resolveStartPair(): Promise<'cancel' | { platform: PlatformCandidate | null }> {
  if (preparedStartPlatform) {
    const platform = preparedStartPlatform;
    preparedStartPlatform = null;
    return { platform };
  }
  const stop = startStopCandidate;
  if (!stop) return { platform: null };
  const pair = findStartPlatform(stop);
  if (pair) {
    const choice = await askPairModal({
      title: 'Добавить платформу?',
      text: 'У остановки «' + stop.label + '» есть платформа «' + pair.label + '». Добавить её в маршрут вместе с остановкой?',
      primaryLabel: '▭ Добавить платформу',
      primarySub: 'в маршрут попадут остановка и платформа',
      skipLabel: 'Только остановка',
      skipSub: 'без платформы',
    });
    if (choice === 'cancel') return 'cancel';
    if (choice === 'skip') return { platform: null };
    if (!stopInStopArea(stop.node.id)) {
      const areaChoice = await askPairModal({
        title: 'Создать отношение остановки?',
        text: 'Остановка «' + stop.label + '» и её платформа не входят в stop_area. Создать отношение остановки?',
        primaryLabel: 'Создать stop_area',
        primarySub: 'связать остановку и платформу',
        skipLabel: 'Без отношения',
        skipSub: 'оставить как есть',
      });
      if (areaChoice === 'cancel') return 'cancel';
      if (areaChoice === 'primary') createStartArea(stop.label, stop.node.id, pair.ref);
    }
    return { platform: pair };
  }
  const choice = await askPairModal({
    title: 'У остановки нет платформы',
    text: 'У остановки «' + stop.label + '» не нашлось пары-платформы. Создать платформу и поставить её на карте?',
    primaryLabel: '➕ Создать платформу',
    primarySub: 'кликните на карте, где она находится',
    skipLabel: 'Без платформы',
    skipSub: 'продолжить только с остановкой',
  });
  if (choice === 'cancel') return 'cancel';
  if (choice === 'skip') return { platform: null };
  pickingStartPlatformFor = stop;
  startPairPlatformToAdd = null;
  updateActiveStop(map, null, null);
  map.getCanvas().style.cursor = 'crosshair';
  setDriveStatus('Кликните на карте, где поставить платформу для «' + stop.label + '»');
  return 'cancel';
}

let wireModalResolve: ((add: boolean) => void) | null = null;
function closeWireModal(add: boolean): void {
  document.getElementById('wire-modal')?.classList.add('hidden');
  wirePromptPause = false;
  const resolve = wireModalResolve;
  wireModalResolve = null;
  resolve?.(add);
}
function applyWayTag(wayId: number, key: string, value: string): void {
  const way = data.ways.get(wayId);
  if (!way) return;
  const prev = editedWays.get(wayId);
  const nextTags = { ...(prev ?? way.tags), [key]: value };
  rememberTags(editedWays, wayId, nextTags, way.tags);
  pushHistory('тег ' + key + '=' + value + ' на way ' + wayId, () => {
    if (prev) editedWays.set(wayId, prev);
    else editedWays.delete(wayId);
  }, () => {
    editedWays.set(wayId, { ...nextTags });
  });
}
/** Спецтеги маршрута-троллейбуса с увеличенным автономным ходом (как у маршрута 11 в Казани). */
function applyWirelessTrolleybusTags(): void {
  setRouteTagValue('electric_bus', 'yes');
  setRouteTagValue('electric_bus:type', wizardWireType);
  if (!routeTagValue('description')) {
    setRouteTagValue('description', 'Маршрут обслуживается троллейбусами с увеличенным автономным ходом');
  }
  refreshRouteTagPlaceholders();
}

async function askTrolleyWire(wayId: number): Promise<boolean> {
  const modal = document.getElementById('wire-modal');
  if (!modal) return false;
  const way = data.ways.get(wayId);
  const title = document.getElementById('wire-text');
  if (title) {
    const name = way?.tags.name || way?.tags.ref || ('way ' + wayId);
    title.textContent = 'Улица «' + name + '» (way ' + wayId + ') без контактной сети. Добавить троллейбусные провода?';
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wire-type]'))) {
    btn.classList.toggle('active', btn.dataset.wireType === wizardWireType);
  }
  const wireHint = document.getElementById('wire-type-hint');
  if (wireHint) wireHint.textContent = EBUS_TYPE_INFO[wizardWireType] ?? '';
  wirePromptPause = true;
  modal.classList.remove('hidden');
  (document.getElementById('wire-add') as HTMLButtonElement | null)?.focus();
  return new Promise((resolve) => {
    wireModalResolve = resolve;
  });
}
function maybeCheckTrolleyWires(wayId: number): void {
  if (recordingKind() !== 'trolleybus') return;
  if (trolleyChecked.has(wayId)) return;
  const way = data.ways.get(wayId);
  if (!way) return;
  const tags = editedWays.get(wayId) ?? way.tags;
  const wire = (tags.trolley_wire ?? '').toLowerCase();
  if (wire === 'yes' || wire === 'forward' || wire === 'backward' || wire === 'both' || tags.trolleybus === 'yes') {
    trolleyChecked.add(wayId);
    return;
  }
  trolleyChecked.add(wayId);
  void askTrolleyWire(wayId).then((add) => {
    if (add) {
      applyWayTag(wayId, 'trolley_wire', 'yes');
      setDriveStatus('Провода добавлены: way ' + wayId + ' · trolley_wire=yes');
    } else {
      // Участок без контактной сети (троллейбус на аккумуляторах, как в Казани у зоопарка).
      applyWayTag(wayId, 'trolley_wire', 'no');
      applyWirelessTrolleybusTags();
      setDriveStatus('Участок без проводов: way ' + wayId + ' · маршрут помечен electric_bus=yes, electric_bus:type=IMC');
    }
  });
}

let draftModalResolve: ((choice: 'continue' | 'new' | 'cancel') => void) | null = null;
function closeDraftModal(choice: 'continue' | 'new' | 'cancel'): void {
  document.getElementById('continue-modal')?.classList.add('hidden');
  const resolve = draftModalResolve;
  draftModalResolve = null;
  resolve?.(choice);
}
/** Свой вопрос вместо системного confirm: продолжить черновик или начать новый. */
function askDraftChoice(wayCount: number, stopCount: number): Promise<'continue' | 'new' | 'cancel'> {
  const modal = document.getElementById('continue-modal');
  const text = document.getElementById('continue-draft-text');
  if (!modal) return Promise.resolve('new');
  if (text) {
    text.textContent = 'У вас уже есть черновик маршрута: ways — ' + wayCount + ', членов маршрута — ' + stopCount
      + '. Продолжить с последней точки или начать новый?';
  }
  modal.classList.remove('hidden');
  (document.getElementById('continue-continue') as HTMLButtonElement | null)?.focus();
  return new Promise((resolve) => {
    draftModalResolve = resolve;
  });
}

function updateDriveControls(): void {
  const on = !!drive && driving;
  const junction = drive?.hasJunction() ?? false;
  (document.getElementById('turn-w') as HTMLButtonElement).disabled = !on || !junction;
  (document.getElementById('turn-a') as HTMLButtonElement).disabled = !on || !junction;
  (document.getElementById('turn-d') as HTMLButtonElement).disabled = !on || !junction;
  (document.getElementById('turn-s') as HTMLButtonElement).disabled = !on;
  const stopInc = document.getElementById('stop-include') as HTMLButtonElement | null;
  if (stopInc) stopInc.disabled = !on;
  const stopSkip = document.getElementById('stop-skip') as HTMLButtonElement | null;
  if (stopSkip) stopSkip.disabled = !on;
  // Нижняя кнопка «⏹» должна становиться активной сразу после старта/продолжения записи.
  syncPlaybackBar();
}

function memberRole(member: RouteStop): string {
  return (member.role ?? 'stop') === 'platform' ? 'платформа' : 'остановка';
}

function memberAccessLabel(access?: StopAccess): string {
  if (access === 'entry') return 'только вход';
  if (access === 'exit') return 'только выход';
  return 'обычная роль';
}

/** Сравнить состав остановок черновика (без создания временных подписей/строк). */
function draftStopsSame(a: RouteStop[], b: RouteStop[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.stopId !== y.stopId || (x.role ?? 'stop') !== (y.role ?? 'stop')
        || (x.access ?? '') !== (y.access ?? '') || x.label !== y.label) return false;
    if ((x.platform?.type ?? '') !== (y.platform?.type ?? '') || (x.platform?.id ?? 0) !== (y.platform?.id ?? 0)) return false;
    if ((x.created?.tempId ?? 0) !== (y.created?.tempId ?? 0)) return false;
  }
  return true;
}

function refreshDraftStops(): void {
  const points: StopDomePoint[] = [];
  for (const stop of draft?.stops ?? []) {
    if ((stop.role ?? 'stop') === 'platform') {
      const platformPt = livePlatformPoint(stop.platform ?? { type: 'node', id: stop.stopId });
      if (platformPt) points.push({ lon: platformPt[0], lat: platformPt[1], color: 0xffa94d, radius: 3.7, opacity: 0.38 });
      continue;
    }
    const point = liveNodePoint(stop.stopId);
    if (point) points.push({ lon: point[0], lat: point[1], color: 0xf5f7fb, radius: 4, opacity: 0.4 });
    if (stop.platform) {
      const platformPt = livePlatformPoint(stop.platform);
      if (platformPt) points.push({ lon: platformPt[0], lat: platformPt[1], color: 0xffa94d, radius: 3.7, opacity: 0.38 });
    }
  }
  draftDomePoints = points;
  syncStopDomes();
  updateDraftStops(map, []);
}


function isPlatformMemberRole(role: string): boolean {
  return role === 'platform' || role === 'platform_entry_only' || role === 'platform_exit_only';
}
function existingMemberRoleLabel(role: string): string {
  const base = isPlatformMemberRole(role) ? 'платформа' : 'остановка';
  if (role.endsWith('_entry_only')) return base + ' · вход';
  if (role.endsWith('_exit_only')) return base + ' · выход';
  return base;
}
function existingMemberLabel(member: { type: string; ref: number }): string {
  if (member.type === 'node') {
    const tags = editedNodes.get(member.ref) ?? data.nodes.get(member.ref)?.tags;
    return tags?.name?.trim() || tags?.ref?.trim() || ('node ' + member.ref);
  }
  const tags = editedWays.get(member.ref) ?? data.ways.get(member.ref)?.tags;
  return tags?.name?.trim() || ('way ' + member.ref);
}
function focusExistingMember(member: { type: string; ref: number }): void {
  if (member.type === 'node') {
    const point = liveNodePoint(member.ref);
    if (point) map.flyTo({ center: point, zoom: 18.5, pitch: 55 });
    return;
  }
  const way = data.ways.get(member.ref);
  if (!way) return;
  const coords = way.nodes.map((id) => liveNodePoint(id)).filter((p): p is LonLat => !!p);
  if (coords.length === 0) return;
  const lons = coords.map((p) => p[0]);
  const lats = coords.map((p) => p[1]);
  map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], {
    padding: 80, pitch: 45, duration: 500,
  });
}
/** Это новый (копия) или уже изменённый несохранённый маршрут? Копию с него не предлагаем. */
function routeIsPendingNewOrModified(relationId: number): boolean {
  if (relationId < 0) return true;
  const relRe = new RegExp('<relation\\b[^>]*\\bid="' + relationId + '"');
  for (const part of pendingModifiedRouteXmlParts) if (relRe.test(part)) return true;
  if (editedRelations.has(relationId)) {
    const rel = data.relations.get(relationId);
    const merged = { ...(rel?.tags ?? {}), ...editedRelations.get(relationId) };
    const isRoute = merged.type === 'route' || merged.type === 'route_master' || !!merged.route || !!merged.route_master;
    if (isRoute) return true;
  }
  return false;
}

/** Какой маршрут — владелец pending-XML части (последний <relation> в части). */
function pendingXmlPartOwnerId(part: string): number | null {
  const ids = [...part.matchAll(/<relation\b[^>]*\bid="(-?\d+)"/g)].map((match) => Number(match[1]));
  return ids.length > 0 ? ids[ids.length - 1] : null;
}

/** Есть ли несохранённые правки/копии ДРУГИХ маршрутов (удаления сюда не входят). */
function pendingRouteEditConflictFor(relationId: number): boolean {
  for (const part of pendingModifiedRouteXmlParts) {
    const owner = pendingXmlPartOwnerId(part);
    if (owner !== null && owner !== relationId) return true;
  }
  for (const [id, tags] of editedRelations) {
    if (id === relationId) continue;
    const rel = data.relations.get(id);
    const merged = { ...(rel?.tags ?? {}), ...tags };
    const isRoute = merged.type === 'route' || merged.type === 'route_master' || !!merged.route || !!merged.route_master;
    if (isRoute) return true;
  }
  return false;
}

/** Есть ли несохранённые правки ДРУГИХ маршрутов (кроме relationId), включая удаления. */
function pendingRouteEditsForOther(relationId: number): boolean {
  // Часть очереди, относящаяся к тому же маршруту (в т.ч. копии с отрицательным id), не мешает
  // редактировать этот же маршрут дальше; мешают только правки/удаления ДРУГИХ маршрутов.
  if (pendingRouteEditConflictFor(relationId)) return true;
  if (pendingDeletedRouteNames()) return true;
  return false;
}

function existingMembersBlockReason(relation: OsmRelation): string {
  if (driving) return 'Идёт вождение/запись';
  if (routeModification) return 'Сейчас идёт изменение маршрута';
  if (routeCopy) return 'Сейчас открыто создание копии';
  if (draft && (draft.ways.length > 0 || draft.stops.length > 0 || draft.path.length > 0)) {
    return 'Есть незавершённый черновик маршрута';
  }
  if (pendingRouteEditsForOther(relation.id)) {
    return 'Сначала сохраните или отмените изменения другого маршрута';
  }
  return '';
}

/** Слить новую XML-часть в уже существующую часть очереди для того же маршрута. */
function mergePendingRouteXmlPart(existingPart: string, newPart: string, relationId: number): string {
  const elemRe = /<(node|way|relation)\b[^>]*?(?:\/>|>[\s\S]*?<\/\1>)/g;
  const keyOf = (block: string): string | null => {
    const openEnd = block.indexOf('>');
    const openTag = openEnd >= 0 ? block.slice(0, openEnd + 1) : block;
    const tag = /^<(node|way|relation)\b/.exec(block)?.[1];
    const id = /\bid="(-?\d+)"/.exec(openTag)?.[1];
    return tag && id !== undefined ? tag + ':' + id : null;
  };
  const hasAction = (block: string): boolean => /\baction="[^"]+"/.test(block.slice(0, block.indexOf('>') + 1));
  const map = new Map<string, string>();
  const order: string[] = [];
  const add = (block: string): void => {
    const key = keyOf(block);
    if (!key) return;
    if (!map.has(key)) order.push(key);
    map.set(key, block);
  };
  for (const match of existingPart.matchAll(elemRe)) add(match[0]);
  for (const match of newPart.matchAll(elemRe)) {
    const block = match[0];
    const key = keyOf(block);
    if (!key) continue;
    const existing = map.get(key);
    if (!existing) {
      order.push(key);
      map.set(key, block);
      continue;
    }
    const [tag, idStr] = key.split(':');
    const id = Number(idStr);
    if (tag === 'relation' && id === relationId) {
      map.set(key, block);
      continue;
    }
    // Старый изменённый способ/узел не затираем контекстным (без action) блоком.
    if (hasAction(block) || id < 0) map.set(key, block);
  }
  const body = order.map((key) => map.get(key)!).join('\n');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="osm-transit-editor">\n' + body + '\n</osm>\n';
}

function queuePendingRouteXml(newXml: string, relationId: number): void {
  const relRe = new RegExp('<relation\\b[^>]*\\bid="' + relationId + '"[^>]*>');
  for (let i = 0; i < pendingModifiedRouteXmlParts.length; i++) {
    if (!relRe.test(pendingModifiedRouteXmlParts[i])) continue;
    pendingModifiedRouteXmlParts[i] = mergePendingRouteXmlPart(pendingModifiedRouteXmlParts[i], newXml, relationId);
    return;
  }
  pendingModifiedRouteXmlParts.push(newXml);
}

/** Обновить XML-часть очереди для отношения после правки его состава. */
function updatePendingRouteXmlForRelation(relation: OsmRelation): void {
  const xml = buildRouteModificationOsm(relation, null, null, []);
  const block = /<relation\b[^>]*>[\s\S]*?<\/relation>/.exec(xml)?.[0];
  if (!block) return;
  const re = new RegExp('<relation\\b[^>]*\\bid="' + relation.id + '"[^>]*>[\\s\\S]*?<\\/relation>');
  for (let i = 0; i < pendingModifiedRouteXmlParts.length; i++) {
    const part = pendingModifiedRouteXmlParts[i];
    if (!re.test(part)) continue;
    pendingModifiedRouteXmlParts[i] = part.replace(re, block);
    return;
  }
  pendingModifiedRouteXmlParts.push('<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="osm-transit-editor">\n' + block + '\n</osm>\n');
}

/** Изменить состав отношения выбранного маршрута (роль входа/выхода, удаление члена). */
function editRouteRelationMembers(relationId: number, nextMembers: OsmMember[], historyLabel: string): void {
  const relation = data.relations.get(relationId);
  if (!relation) return;
  const prevMembers = relation.members.map((member) => ({ ...member }));
  const apply = (members: OsmMember[]): void => {
    const rel = data.relations.get(relationId);
    if (!rel) return;
    rel.members = members.map((member) => ({ ...member }));
    locallyModifiedRelations.set(relationId, rel);
    updatePendingRouteXmlForRelation(rel);
    render();
    updateRoutePanel();
    renderDraftMembers();
    updateExportButton();
    scheduleLocalDraftSave();
  };
  apply(nextMembers);
  pushHistory(historyLabel, () => apply(prevMembers), () => apply(nextMembers));
}

function sameOsmMember(a: OsmMember, b: OsmMember): boolean {
  return a.type === b.type && a.ref === b.ref && a.role === b.role;
}

/** Парный stop_position для платформы (через stop_area или геометрическую пару). */
function pairedStopForPlatformVisual(platformRef: PlatformRef): number | null {
  for (const rel of data.relations.values()) {
    if (deletedRelations.has(rel.id) || rel.tags.public_transport !== 'stop_area') continue;
    const hasPlatform = rel.members.some((member) => member.type === platformRef.type && member.ref === platformRef.id);
    if (!hasPlatform) continue;
    for (const member of rel.members) {
      if (member.type !== 'node' || !isStopRole(member.role)) continue;
      if (stopCandidates.some((candidate) => candidate.node.id === member.ref)) return member.ref;
    }
  }
  for (const candidate of stopCandidates) {
    if (candidate.platform && candidate.platform.type === platformRef.type && candidate.platform.id === platformRef.id) {
      return candidate.node.id;
    }
  }
  for (const area of newAreas) {
    if (area.platformType === platformRef.type && area.platformId === platformRef.id) {
      if (createdStops.some((stop) => stop.tempId === area.stopId) || stopCandidates.some((candidate) => candidate.node.id === area.stopId)) {
        return area.stopId;
      }
    }
  }
  if (platformRef.type === 'node') {
    const createdPlatform = createdPlatforms.find((item) => item.tempId === platformRef.id);
    if (createdPlatform && createdPlatform.stopId && createdPlatform.stopId !== 0) return createdPlatform.stopId;
    const pairedCreatedStop = createdStops.find((stop) => stop.platform && stop.platform.tempId === platformRef.id);
    if (pairedCreatedStop) return pairedCreatedStop.tempId;
  }
  return null;
}

/** Вставить новые члены-остановки в отношение по порядку вдоль линии маршрута. */
function visualInsertMembers(
  relation: OsmRelation,
  additions: OsmMember[],
  anchor: LonLat,
): { ok: true; next: OsmMember[]; dist: number } | { ok: false; reason: 'no-chain' | 'no-proj' | 'far'; dist?: number } {
  if (additions.length === 0) return { ok: true, next: relation.members.map((member) => ({ ...member })), dist: 0 };
  const chain = orientedRelationChain(relation);
  if (chain.length === 0) return { ok: false, reason: 'no-chain' };
  const proj = projectPointOnChainDetailed(chain, anchor);
  if (!proj) return { ok: false, reason: 'no-proj' };
  if (proj.dist > ROUTE_STOPS_EDIT_CORRIDOR_M) return { ok: false, reason: 'far', dist: proj.dist };
  const groups = extractStopGroupsForModify(relation);
  const memberIndex = (member: OsmMember): number => relation.members.findIndex((item) => sameOsmMember(item, member));
  let insertBefore = -1;
  let lastGroupLastIndex = -1;
  for (const group of groups) {
    const groupMembers = [...(group.stop ? [group.stop] : []), ...group.platforms];
    const indices = groupMembers.map(memberIndex).filter((idx) => idx >= 0);
    if (indices.length === 0) continue;
    const firstIdx = Math.min(...indices);
    const lastIdx = Math.max(...indices);
    let groupPoint: LonLat | null = group.stopId !== null ? liveNodePoint(group.stopId) : null;
    if (!groupPoint && group.platforms[0]) groupPoint = memberPointForModify(group.platforms[0]);
    const groupProj = groupPoint ? projectPointOnChain(chain, groupPoint) : null;
    if (groupProj && groupProj.distance > proj.distance + 0.5) {
      insertBefore = firstIdx;
      break;
    }
    lastGroupLastIndex = Math.max(lastGroupLastIndex, lastIdx);
  }
  let insertAt: number;
  if (insertBefore >= 0) insertAt = insertBefore;
  else if (lastGroupLastIndex >= 0) insertAt = lastGroupLastIndex + 1;
  else insertAt = 0;
  const next = relation.members.map((member) => ({ ...member }));
  next.splice(insertAt, 0, ...additions.map((member) => ({ ...member })));
  return { ok: true, next, dist: proj.dist };
}

interface VisualStopPick {
  stopId: number | null;
  platformRef: PlatformRef | null;
  label: string;
  anchor: LonLat;
}

/** Ближайшая к клику остановка/платформа в радиусе ~45 м. */
function visualStopPickAt(lon: number, lat: number): VisualStopPick | null {
  const click: LonLat = [lon, lat];
  let best: { pick: VisualStopPick; dist: number } | null = null;
  for (const stop of stopCandidates) {
    const point = liveNodePoint(stop.node.id) ?? [stop.lon, stop.lat];
    const dist = distanceMeters(click, point);
    if (dist <= 45 && (!best || dist < best.dist)) {
      best = {
        dist,
        pick: {
          stopId: stop.node.id,
          platformRef: stop.platform ?? null,
          label: stop.label,
          anchor: point,
        },
      };
    }
  }
  for (const platform of platformCandidates) {
    const point = platform.geom && platform.geom.length > 0
      ? nearestPointOnPlatformCandidate(platform, click)
      : [platform.lon, platform.lat] as LonLat;
    const dist = distanceMeters(click, point);
    if (dist <= 45 && (!best || dist < best.dist)) {
      best = {
        dist,
        pick: {
          stopId: pairedStopForPlatformVisual(platform.ref),
          platformRef: platform.ref,
          label: platform.label,
          anchor: point,
        },
      };
    }
  }
  return best ? best.pick : null;
}

/** Полусферы действующих остановок/платформ маршрута в визуальном режиме остановок. */
function updateRouteStopsEditDomes(): void {
  if (!routeStopsEdit) return;
  const relation = data.relations.get(routeStopsEdit.relationId);
  const points: StopDomePoint[] = [];
  if (relation) {
    const seen = new Set<string>();
    for (const member of relation.members) {
      if (member.type === 'node' && isStopRole(member.role)) {
        const key = 'node:' + member.ref;
        if (seen.has(key)) continue;
        seen.add(key);
        const point = liveNodePoint(member.ref);
        if (point) points.push({ lon: point[0], lat: point[1], color: 0xf5f7fb, radius: 4, opacity: 0.4 });
      } else if (isPlatformMemberRole(member.role)) {
        const key = member.type + ':' + member.ref;
        if (seen.has(key)) continue;
        seen.add(key);
        const point = member.type === 'node'
          ? liveNodePoint(member.ref)
          : (member.type === 'way' ? platformPoint(data, { type: 'way', id: member.ref }) : null);
        if (point) points.push({ lon: point[0], lat: point[1], color: 0xffa94d, radius: 3.7, opacity: 0.38 });
      }
    }
  }
  draftDomePoints = points;
  syncStopDomes();
}

function clearRouteStopsEditDomes(): void {
  if (draft) refreshDraftStops();
  else {
    draftDomePoints = [];
    syncStopDomes();
  }
}

function renderRouteStopsEdit(): void {
  const box = document.getElementById('route-stops-edit');
  if (!box) return;
  if (routeStopsEdit) {
    const current = selectedGroup();
    if (!current || current.relation.id !== routeStopsEdit.relationId) {
      routeStopsEdit = null;
      routeStopsEditAddPending = false;
      map.getCanvas().style.cursor = '';
      clearRouteStopsEditDomes();
    }
  }
  const active = !!routeStopsEdit;
  box.classList.toggle('hidden', !active);
  box.textContent = '';
  if (!active || !routeStopsEdit) return;
  const relation = data.relations.get(routeStopsEdit.relationId);
  if (!relation) {
    routeStopsEdit = null;
    routeStopsEditAddPending = false;
    box.classList.add('hidden');
    clearRouteStopsEditDomes();
    return;
  }
  updateRouteStopsEditDomes();
  const groups = extractStopGroupsForModify(relation).filter((group) => group.stop !== null || group.platforms.length > 0);
  const head = document.createElement('div');
  head.className = 'route-stops-edit-head';
  const title = document.createElement('span');
  title.textContent = '🚏 Остановки маршрута · визуально (без геометрии)';
  const done = document.createElement('button');
  done.type = 'button';
  done.textContent = 'Готово';
  done.title = 'Выйти из визуального режима остановок (Esc)';
  done.addEventListener('click', () => stopRouteStopsEdit());
  head.append(title, done);
  box.appendChild(head);
  const hint = document.createElement('div');
  hint.className = 'route-stops-edit-hint';
  hint.textContent = 'Клик по остановке/платформе в пределах ' + ROUTE_STOPS_EDIT_CORRIDOR_M
    + ' м от линии маршрута — добавить (встроится по порядку); клик по остановке маршрута — убрать из отношения. Дороги и линия не меняются.';
  box.appendChild(hint);
  const newRow = document.createElement('div');
  newRow.className = 'route-stops-new';
  const newName = document.createElement('input');
  newName.type = 'text';
  newName.id = 'route-stops-new-name';
  newName.placeholder = 'Название новой платформы';
  newName.autocomplete = 'off';
  newName.value = routeStopsNewStopName;
  newName.addEventListener('input', () => { routeStopsNewStopName = newName.value; });
  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.id = 'route-stops-new-add';
  newBtn.className = routeStopsEditAddPending ? 'active' : '';
  newBtn.textContent = routeStopsEditAddPending ? '✖ Отмена' : '➕ Создать';
  newBtn.title = routeStopsEditAddPending
    ? 'Отменить создание новой платформы (Esc)'
    : 'Создать новую платформу: нажмите и кликните в месте платформы (навес/остановочная площадка) рядом с линией маршрута';
  newBtn.addEventListener('click', () => {
    routeStopsEditAddPending = !routeStopsEditAddPending;
    map.getCanvas().style.cursor = 'crosshair';
    renderRouteStopsEdit();
    if (routeStopsEditAddPending) {
      const msg = 'Кликните в месте расположения платформы (навес/остановочная площадка) рядом с линией маршрута (до '
        + ROUTE_STOPS_EDIT_CORRIDOR_M + ' м) — платформа встанет туда, а stop_position родится автоматически на линии маршрута';
      setDriveStatus(msg);
      setStatus(msg);
      (document.getElementById('route-stops-new-name') as HTMLInputElement | null)?.focus();
    } else {
      setDriveStatus('Создание новой платформы отменено');
    }
  });
  newRow.append(newName, newBtn);
  box.appendChild(newRow);
  const newHint = document.createElement('div');
  newHint.className = 'route-stops-edit-hint';
  newHint.textContent = routeStopsNamesLoading === routeStopsEdit.relationId
    ? 'Загружаем названия остановок и платформ из OSM…'
    : routeStopsEditAddPending
      ? 'Кликните в месте расположения платформы (навес/остановочная площадка) рядом с линией маршрута — откроется окно новой платформы: название, другие языки, обустройство и табло; stop_position создастся автоматически на линии маршрута (Esc — отмена).'
      : 'Нет нужной платформы? Введите название и нажмите «➕ Создать», затем кликните в месте платформы/навеса/остановочной площадки рядом с линией маршрута — откроется окно с названием, другими языками, обустройством и табло, а stop_position родится автоматически на линии маршрута.';
  box.appendChild(newHint);
  if (groups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'route-stops-edit-hint';
    empty.textContent = 'В маршруте пока нет остановок — кликните по остановке/платформе у линии на карте или создайте новую платформу.';
    box.appendChild(empty);
  }
  groups.forEach((group, index) => {
    const issue = stopGroupIssue(group);
    const row = document.createElement('div');
    row.className = 'route-stops-edit-row' + (issue ? ' problem' : '');
    const main = document.createElement('div');
    main.className = 'route-stops-edit-row-main';
    const label = document.createElement('span');
    fillStopGroupLabel(label, group, (index + 1) + '. ');
    label.title = 'Кликните — показать на карте';
    label.style.cursor = 'pointer';
    label.addEventListener('click', () => {
      const member = group.stop ?? group.platforms[0];
      if (member) focusExistingMember(member);
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = 'Убрать остановку из отношения маршрута (объект в OSM остаётся)';
    remove.addEventListener('click', () => {
      const currentRelation = data.relations.get(routeStopsEdit?.relationId ?? -1);
      if (!currentRelation) return;
      const currentGroups = extractStopGroupsForModify(currentRelation);
      const target = group.stopId !== null
        ? currentGroups.find((item) => item.stopId === group.stopId)
        : currentGroups.find((item) => item.platforms.some((p) => group.platforms.some((gp) => gp.type === p.type && gp.ref === p.ref)));
      if (!target) return;
      const removeMembers = [...(target.stop ? [target.stop] : []), ...target.platforms];
      const next = currentRelation.members
        .filter((member) => !removeMembers.some((targetMember) => sameOsmMember(member, targetMember)))
        .map((member) => ({ ...member }));
      if (next.length === currentRelation.members.length) return;
      const name = target.stopId !== null ? stopLabelForModify(target.stopId) : stopGroupPlainText(group);
      editRouteRelationMembers(currentRelation.id, next, 'убрана остановка «' + name + '» из маршрута');
      const msg = 'Остановка «' + name + '» убрана из маршрута — объект в OSM остался, геометрия не менялась';
      setDriveStatus(msg);
      setStatus(msg);
      renderRouteStopsEdit();
    });
    main.append(label, remove);
    row.appendChild(main);
    if (issue) {
      const fix = document.createElement('div');
      fix.className = 'route-stops-fix';
      const fixHead = document.createElement('div');
      fixHead.className = 'route-stops-fix-head';
      fixHead.textContent = issue === 'only-platform'
        ? 'Платформа без stop_position — выберите существующий рядом или создайте на линии маршрута:'
        : 'stop_position без платформы — выберите существующую рядом или создайте новую:';
      fix.appendChild(fixHead);
      const candidates = document.createElement('div');
      candidates.className = 'route-stops-fix-candidates';
      if (issue === 'only-platform') {
        const nearby = nearbyStopsForPlatformGroup(relation, group);
        for (const item of nearby) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'route-stops-fix-candidate';
          btn.textContent = t('использовать stop_position') + ' #' + item.stop.node.id
            + (item.stop.label ? ' «' + item.stop.label + '»' : '')
            + ' · ' + Math.round(item.dist) + ' м' + (item.inArea ? ' · stop_area' : '');
          btn.title = 'Соединить эту платформу с существующей stop_position #' + item.stop.node.id + ' — по вашему выбору, не автоматически';
          btn.addEventListener('click', () => {
            resolvePlatformGroupWithStop(routeStopsEdit?.relationId ?? relation.id, group, item.stop.node.id);
          });
          candidates.appendChild(btn);
        }
        if (nearby.length === 0) {
          const none = document.createElement('span');
          none.className = 'route-stops-fix-empty';
          none.textContent = 'Рядом подходящих stop_position не найдено';
          candidates.appendChild(none);
        }
        const auto = document.createElement('button');
        auto.type = 'button';
        auto.className = 'route-stops-fix-auto primary';
        auto.textContent = '➕ Создать stop_position на линии маршрута';
        auto.title = 'Создать новую stop_position автоматически в ближайшей точке линии маршрута и связать с платформой';
        auto.addEventListener('click', () => autoCreateStopForPlatformGroup(routeStopsEdit?.relationId ?? relation.id, group));
        candidates.appendChild(auto);
      } else {
        const nearby = nearbyPlatformsForStopGroup(relation, group);
        for (const item of nearby) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'route-stops-fix-candidate';
          btn.textContent = t('использовать платформу') + ' «' + platformRefLabelForVisual(item.platform.ref) + '» ('
            + item.platform.ref.type + ' #' + item.platform.ref.id + ') · ' + Math.round(item.dist) + ' м'
            + (item.inArea ? ' · stop_area' : '');
          btn.title = 'Соединить эту stop_position с существующей платформой — по вашему выбору';
          btn.addEventListener('click', () => {
            resolveStopGroupWithPlatform(routeStopsEdit?.relationId ?? relation.id, group, item.platform.ref);
          });
          candidates.appendChild(btn);
        }
        if (nearby.length === 0) {
          const none = document.createElement('span');
          none.className = 'route-stops-fix-empty';
          none.textContent = 'Рядом подходящих платформ не найдено';
          candidates.appendChild(none);
        }
        const create = document.createElement('button');
        create.type = 'button';
        create.className = 'route-stops-fix-auto primary';
        create.textContent = '➕ Создать платформу';
        create.title = 'Открыть окно новой платформы (название, языки, обустройство, табло) для этой stop_position';
        create.addEventListener('click', () => createPlatformForStopGroup(routeStopsEdit?.relationId ?? relation.id, group));
        candidates.appendChild(create);
      }
      fix.appendChild(candidates);
      row.appendChild(fix);
    }
    box.appendChild(row);
  });
  const bottomActions = document.createElement('div');
  bottomActions.className = 'route-stops-edit-actions';
  const finish = document.createElement('button');
  finish.type = 'button';
  finish.className = 'primary';
  finish.textContent = '✅ Готово — завершить';
  finish.title = 'Завершить визуальное редактирование остановок (Esc)';
  finish.addEventListener('click', () => stopRouteStopsEdit());
  bottomActions.appendChild(finish);
  box.appendChild(bottomActions);
}

/** Догрузить теги/названия остановок и платформ отношения (нужно при неполной загрузке маршрута). */
async function ensureRouteStopMemberNamesLoaded(relationId: number): Promise<void> {
  const relation = data.relations.get(relationId);
  if (!relation) return;
  const missingNodes = new Set<number>();
  const missingWays = new Set<number>();
  for (const member of relation.members) {
    if (member.ref <= 0) continue;
    if (member.type === 'node' && (isStopRole(member.role) || isPlatformMemberRole(member.role))) {
      const node = data.nodes.get(member.ref);
      if ((!node || Object.keys(node.tags ?? {}).length === 0)
        && !locallyModifiedNodes.has(member.ref) && !editedNodes.has(member.ref)) {
        missingNodes.add(member.ref);
      }
    } else if (member.type === 'way' && isPlatformMemberRole(member.role)) {
      if (!data.ways.has(member.ref) && !locallyModifiedWays.has(member.ref)) missingWays.add(member.ref);
    }
  }
  if (missingNodes.size === 0 && missingWays.size === 0) return;
  routeStopsNamesLoading = relationId;
  if (routeStopsEdit?.relationId === relationId) renderRouteStopsEdit();
  try {
    for (const batch of chunkIdList([...missingWays], 500)) {
      await fetchOsmElementsBatched('ways', batch, (doc) => {
        for (const el of Array.from(doc.getElementsByTagName('way'))) {
          const id = Number(el.getAttribute('id'));
          if (!Number.isFinite(id) || data.ways.has(id) || locallyModifiedWays.has(id)) continue;
          const nodes: number[] = [];
          for (const child of Array.from(el.children)) {
            if (child.tagName !== 'nd') continue;
            const ref = Number(child.getAttribute('ref'));
            if (Number.isFinite(ref)) nodes.push(ref);
          }
          const version = Number(el.getAttribute('version') ?? '0');
          const way: OsmWay = {
            type: 'way', id, version: Number.isFinite(version) ? version : 0,
            nodes, tags: osmElementTagsOf(el),
          };
          data.ways.set(id, way);
          routeMemberCacheWays.set(id, way);
        }
      });
    }
    for (const batch of chunkIdList([...missingNodes], 500)) {
      await fetchOsmElementsBatched('nodes', batch, (doc) => {
        for (const el of Array.from(doc.getElementsByTagName('node'))) {
          const id = Number(el.getAttribute('id'));
          if (!Number.isFinite(id) || locallyModifiedNodes.has(id) || editedNodes.has(id)) continue;
          const existing = data.nodes.get(id);
          if (existing && Object.keys(existing.tags ?? {}).length > 0) continue;
          const lon = Number(el.getAttribute('lon'));
          const lat = Number(el.getAttribute('lat'));
          if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
          const version = Number(el.getAttribute('version') ?? '0');
          const node: OsmNode = {
            type: 'node', id, version: Number.isFinite(version) ? version : 0,
            lon, lat, tags: osmElementTagsOf(el),
          };
          data.nodes.set(id, node);
          routeMemberCacheNodes.set(id, node);
        }
      });
    }
  } catch (error) {
    console.warn('route stop member names load failed', error);
  } finally {
    if (routeStopsNamesLoading === relationId) routeStopsNamesLoading = null;
  }
  if (routeStopsEdit?.relationId === relationId) {
    refreshStopCandidates();
    render();
    updateRoutePanel();
    renderRouteStopsEdit();
  }
}

function startRouteStopsEdit(): void {
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  if (driving || routeModification || routeRedraw) return;
  routeCopy = null;
  if (routeStopsEdit) {
    routeStopsEdit = null;
    map.getCanvas().style.cursor = '';
  }
  closeModifyModal();
  routeStopsEdit = { groupKey: group.key, relationId: group.relation.id };
  routeStopsEditAddPending = false;
  routeStopsNewStopName = '';
  map.getCanvas().style.cursor = 'crosshair';
  updateRoutePanel();
  renderRouteStopsEdit();
  const msg = 'Визуальный режим остановок: кликайте по остановкам/платформам у линии маршрута (до '
    + ROUTE_STOPS_EDIT_CORRIDOR_M + ' м) — добавить или убрать · Esc — выход';
  setDriveStatus(msg);
  setStatus(msg);
  scheduleLocalDraftSave();
  void ensureRouteStopMemberNamesLoaded(group.relation.id);
}

function stopRouteStopsEdit(silent = false): void {
  if (!routeStopsEdit) return;
  routeStopsEdit = null;
  routeStopsEditAddPending = false;
  if (routeNewStopDraft) {
    routeNewStopDraft = null;
    document.getElementById('route-new-stop-modal')?.classList.add('hidden');
  }
  map.getCanvas().style.cursor = '';
  clearRouteStopsEditDomes();
  renderRouteStopsEdit();
  updateRoutePanel();
  if (!silent) {
    const msg = 'Визуальное редактирование остановок завершено';
    setDriveStatus(msg);
    setStatus(msg);
  }
}

/** Клик в визуальном режиме остановок: убрать остановку маршрута или добавить остановку рядом с линией. */
function toggleVisualRouteStop(lon: number, lat: number): void {
  if (!routeStopsEdit) return;
  const relation = data.relations.get(routeStopsEdit.relationId);
  if (!relation) {
    stopRouteStopsEdit(true);
    return;
  }
  const pick = visualStopPickAt(lon, lat);
  if (!pick) {
    setDriveStatus('Кликните ближе к остановке или платформе (в радиусе ~45 м)');
    return;
  }
  const groups = extractStopGroupsForModify(relation);
  let groupIndex = -1;
  if (pick.stopId !== null) groupIndex = groups.findIndex((group) => group.stopId === pick.stopId);
  if (groupIndex < 0 && pick.platformRef) {
    const ref = pick.platformRef;
    groupIndex = groups.findIndex((group) => group.platforms.some((member) => member.type === ref.type && member.ref === ref.id));
  }
  if (groupIndex >= 0) {
    const group = groups[groupIndex];
    const removeMembers = [...(group.stop ? [group.stop] : []), ...group.platforms];
    const next = relation.members
      .filter((member) => !removeMembers.some((target) => sameOsmMember(member, target)))
      .map((member) => ({ ...member }));
    if (next.length === relation.members.length) return;
    const label = group.stopId !== null
      ? stopLabelForModify(group.stopId)
      : (group.platforms[0] ? memberDisplayNameForModify(group.platforms[0]) : pick.label);
    editRouteRelationMembers(relation.id, next, 'убрана остановка «' + label + '» из маршрута');
    const msg = 'Остановка «' + label + '» убрана из маршрута — объект в OSM остался, геометрия не менялась';
    setDriveStatus(msg);
    setStatus(msg);
    renderRouteStopsEdit();
    return;
  }
  // Добавление: остановка должна лежать в непосредственной близости от линии маршрута.
  const chain = orientedRelationChain(relation);
  if (chain.length === 0) {
    setDriveStatus('У маршрута нет линии — добавление остановок недоступно');
    setStatus('У маршрута нет загруженной линии — визуально встроить остановку нельзя', 'error');
    return;
  }
  const proj = projectPointOnChainDetailed(chain, pick.anchor);
  if (!proj) {
    setDriveStatus('Не удалось привязаться к линии маршрута');
    return;
  }
  if (proj.dist > ROUTE_STOPS_EDIT_CORRIDOR_M) {
    const msg = 'Остановка «' + pick.label + '» далеко от линии маршрута (' + Math.round(proj.dist)
      + ' м > ' + ROUTE_STOPS_EDIT_CORRIDOR_M + ' м) — встроить нельзя';
    setDriveStatus(msg);
    setStatus(msg, 'error');
    return;
  }
  let stopId = pick.stopId;
  // Платформа без остановки (в т.ч. только что созданная в «Остановках») получает
  // автоматически созданный stop_position на линии маршрута в ближайшей точке.
  if (stopId === null && pick.platformRef) {
    const stopPoint: LonLat = [proj.nearest[0], proj.nearest[1]];
    const attachWay = wayAttachInfo(proj.wayId, stopPoint);
    const record = createAutoStopForPlatform(pick.platformRef, pick.label, stopPoint, attachWay);
    if (record) {
      stopId = record.created.tempId;
      if (pick.platformRef.type === 'node') {
        const createdPlatform = createdPlatforms.find((item) => item.tempId === pick.platformRef!.id);
        if (createdPlatform) createdPlatform.stopId = stopId;
      }
    }
  }
  const hasStop = stopId !== null && relation.members.some((member) =>
    member.type === 'node' && isStopRole(member.role) && member.ref === stopId);
  const hasPlatform = !!pick.platformRef && relation.members.some((member) =>
    member.type === pick.platformRef!.type && isPlatformMemberRole(member.role) && member.ref === pick.platformRef!.id);
  const additions: OsmMember[] = [];
  if (stopId !== null && !hasStop) additions.push({ type: 'node', ref: stopId, role: 'stop' });
  if (pick.platformRef && !hasPlatform) {
    additions.push({ type: pick.platformRef.type, ref: pick.platformRef.id, role: 'platform' });
  }
  if (additions.length === 0) {
    setDriveStatus('Остановка «' + pick.label + '» уже в маршруте');
    return;
  }
  const inserted = visualInsertMembers(relation, additions, pick.anchor);
  if (!inserted.ok) {
    const reason = inserted.reason === 'far'
      ? 'Остановка далеко от линии маршрута (' + Math.round(inserted.dist ?? 0) + ' м) — встроить нельзя'
      : 'Не удалось встроить остановку в линию маршрута';
    setDriveStatus(reason);
    setStatus(reason, 'error');
    return;
  }
  editRouteRelationMembers(relation.id, inserted.next, 'добавлена остановка «' + pick.label + '» в маршрут');
  const updated = data.relations.get(relation.id) ?? relation;
  const newGroups = extractStopGroupsForModify(updated).filter((group) => group.stop !== null || group.platforms.length > 0);
  const newIndex = newGroups.findIndex((group) =>
    (stopId !== null && group.stopId === stopId)
    || (!!pick.platformRef && group.platforms.some((member) => member.type === pick.platformRef!.type && member.ref === pick.platformRef!.id)));
  const autoNote = pick.stopId === null && stopId !== null ? ' · stop_position #' + stopId + ' создан автоматически' : '';
  const msg = 'Остановка «' + pick.label + '» добавлена в маршрут'
    + (newIndex >= 0 ? ' (позиция ' + (newIndex + 1) + ' из ' + newGroups.length + ')' : '')
    + ' — встроена по линии' + autoNote + ', геометрия не менялась';
  setDriveStatus(msg);
  setStatus(msg);
  renderRouteStopsEdit();
}

/** Создать новую остановку: клик у линии маршрута открывает диалог с названием, языками и обустройством. */
function createRouteStopInVisualMode(lon: number, lat: number): void {
  if (!routeStopsEdit) return;
  const relation = data.relations.get(routeStopsEdit.relationId);
  if (!relation) {
    stopRouteStopsEdit(true);
    return;
  }
  const chain = orientedRelationChain(relation);
  if (chain.length === 0) {
    const msg = 'У маршрута нет загруженной линии — создать остановку у линии нельзя';
    setDriveStatus(msg);
    setStatus(msg, 'error');
    return;
  }
  const click: LonLat = [lon, lat];
  const proj = projectPointOnChainDetailed(chain, click);
  if (!proj) {
    setDriveStatus('Не удалось привязаться к линии маршрута');
    return;
  }
  if (proj.dist > ROUTE_STOPS_EDIT_CORRIDOR_M) {
    const msg = 'Клик далеко от линии маршрута (' + Math.round(proj.dist) + ' м > '
      + ROUTE_STOPS_EDIT_CORRIDOR_M + ' м) — платформа должна быть рядом с линией маршрута, кликните ближе';
    setDriveStatus(msg);
    setStatus(msg, 'error');
    return;
  }
  const stopPoint: LonLat = [proj.nearest[0], proj.nearest[1]];
  const attachWay = wayAttachInfo(proj.wayId, stopPoint);
  routeNewStopDraft = { relationId: routeStopsEdit.relationId, click, stopPoint, attachWay };
  routeStopsEditAddPending = false;
  map.getCanvas().style.cursor = '';
  renderRouteStopsEdit();
  openRouteNewStopModal(lon, lat, { name: routeStopsNewStopName.trim() || undefined });
}

/** Открыть окно новой платформы (обычное создание в визуальном режиме или платформа для stop_position). */
function openRouteNewStopModal(lon: number, lat: number, options: { name?: string; forStopId?: number; forStopLabel?: string } = {}): void {
  const modal = document.getElementById('route-new-stop-modal');
  if (!modal) return;
  const forStopId = options.forStopId;
  const titleEl = document.getElementById('route-new-stop-title');
  if (titleEl) titleEl.textContent = forStopId !== undefined ? 'Новая платформа для stop_position' : 'Новая платформа';
  const labelEl = document.querySelector<HTMLLabelElement>('label[for="route-new-stop-name"]');
  if (labelEl) labelEl.textContent = 'Название платформы';
  const nameInput = document.getElementById('route-new-stop-name') as HTMLInputElement | null;
  if (nameInput) {
    nameInput.placeholder = 'Название платформы';
    nameInput.value = options.name?.trim()
      || (forStopId !== undefined
        ? (options.forStopLabel || 'Платформа')
        : (routeStopsNewStopName.trim() || ('Новая платформа ' + (createdPlatforms.length + 1))));
  }
  const coordsEl = document.getElementById('route-new-stop-coords');
  if (coordsEl) {
    coordsEl.textContent = forStopId !== undefined
      ? 'stop_position #' + forStopId + ' · ' + lat.toFixed(5) + ', ' + lon.toFixed(5) + ' · платформа будет привязана к этой остановке'
      : 'Место платформы: ' + lat.toFixed(5) + ', ' + lon.toFixed(5) + ' · stop_position создастся автоматически на линии маршрута';
  }
  const createBtn = document.getElementById('route-new-stop-create') as HTMLButtonElement | null;
  if (createBtn) {
    createBtn.textContent = forStopId !== undefined ? 'Создать платформу для этой остановки' : 'Создать платформу и добавить в маршрут';
  }
  resetRouteNewStopAltRows(lon, lat);
  for (const id of ['route-new-stop-shelter', 'route-new-stop-bench', 'route-new-stop-bin', 'route-new-stop-lit']) {
    const box = document.getElementById(id) as HTMLInputElement | null;
    if (box) box.checked = false;
  }
  routeNewStopBoard = '';
  syncRouteNewStopBoardButtons();
  const errorEl = document.getElementById('route-new-stop-error');
  if (errorEl) errorEl.textContent = '';
  modal.classList.remove('hidden');
  nameInput?.focus();
  nameInput?.select();
}

function resetRouteNewStopAltRows(lon: number, lat: number): void {
  const box = document.getElementById('route-new-stop-alts');
  if (!box) return;
  box.textContent = '';
  const lang = getStoredAltLang() || detectedAltLang || effectiveAltLang();
  createAltNameRow(box, lang, { coords: [lon, lat] });
}

function syncRouteNewStopBoardButtons(): void {
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.board-choice[data-route-new-stop-board]'))) {
    const on = (btn.dataset.routeNewStopBoard ?? '') === routeNewStopBoard;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  }
}

function cancelRouteNewStopModal(): void {
  const wasOpen = !!routeNewStopDraft || !document.getElementById('route-new-stop-modal')?.classList.contains('hidden');
  const forStop = routeNewStopDraft?.forStopId !== undefined;
  routeNewStopDraft = null;
  routeNewStopBoard = '';
  document.getElementById('route-new-stop-modal')?.classList.add('hidden');
  if (routeStopsEdit) {
    map.getCanvas().style.cursor = 'crosshair';
    renderRouteStopsEdit();
  }
  if (wasOpen) setDriveStatus(forStop ? 'Создание платформы отменено' : 'Создание новой платформы отменено');
}

function confirmRouteNewStopModal(): void {
  const draftData = routeNewStopDraft;
  if (!draftData) return;
  const relation = data.relations.get(draftData.relationId);
  if (!relation) {
    cancelRouteNewStopModal();
    return;
  }
  const errorEl = document.getElementById('route-new-stop-error');
  if (errorEl) errorEl.textContent = '';
  const nameInput = document.getElementById('route-new-stop-name') as HTMLInputElement | null;
  const fallbackName = draftData.forStopLabel || ('Новая платформа ' + (createdPlatforms.length + 1));
  const name = nameInput?.value.trim() || draftData.forStopLabel || routeStopsNewStopName.trim() || fallbackName;
  const relMode = routeMode(relation);
  const mode: CreatedStop['mode'] = relMode === 'tram' || relMode === 'trolleybus' || relMode === 'rail' ? relMode : 'bus';
  const base = rptEnabled ? refinedPlatformTags(name, mode) : defaultPlatformTags(name, mode);
  const altTags = readAltNamesFromRows(document.getElementById('route-new-stop-alts'));
  const tags: Record<string, string> = withAltNames(base, altTags);
  const checked = (id: string): boolean => !!(document.getElementById(id) as HTMLInputElement | null)?.checked;
  if (checked('route-new-stop-shelter')) tags.shelter = 'yes';
  if (checked('route-new-stop-bench')) tags.bench = 'yes';
  if (checked('route-new-stop-bin')) tags.bin = 'yes';
  if (checked('route-new-stop-lit')) tags.lit = 'yes';
  if (routeNewStopBoard) tags.departures_board = routeNewStopBoard;

  const platformRef: PlatformRef = { type: 'node', id: nextPlatformId-- };
  if (draftData.forStopId !== undefined) {
    const stopId = draftData.forStopId;
    const platform: CreatedPlatformNode = {
      tempId: platformRef.id,
      lon: draftData.click[0],
      lat: draftData.click[1],
      name,
      stopId,
      mode,
      tags,
    };
    createdPlatforms.push(platform);
    refreshStopCandidates();
    ensureStopAreaForResolvedPair(stopId, platformRef, draftData.forStopLabel || name);
    const currentGroup = extractStopGroupsForModify(relation).find((item) => item.stopId === stopId)
      ?? {
        stop: relation.members.find((member) => member.type === 'node' && isStopRole(member.role) && member.ref === stopId)
          ?? { type: 'node' as const, ref: stopId, role: 'stop' },
        platforms: [],
        stopId,
      };
    const next = addMemberNearGroup(relation, currentGroup, { type: 'node', ref: platformRef.id, role: 'platform' }, 'after-stop');
    renderCreatedStops();
    editRouteRelationMembers(relation.id, next, 'создана платформа «' + name + '» для stop_position #' + stopId);
    routeNewStopDraft = null;
    routeNewStopBoard = '';
    routeStopsNewStopName = '';
    routeStopsEditAddPending = false;
    document.getElementById('route-new-stop-modal')?.classList.add('hidden');
    if (routeStopsEdit) map.getCanvas().style.cursor = 'crosshair';
    const msg = 'Платформа «' + name + '» создана для stop_position #' + stopId + ' и добавлена в маршрут'
      + ' · геометрия не менялась';
    setDriveStatus(msg);
    setStatus(msg);
    renderRouteStopsEdit();
    return;
  }

  const platform: CreatedPlatformNode = {
    tempId: platformRef.id,
    lon: draftData.click[0],
    lat: draftData.click[1],
    name,
    stopId: 0,
    mode,
    tags,
  };
  createdPlatforms.push(platform);
  const record = createAutoStopForPlatform(platformRef, name, draftData.stopPoint, draftData.attachWay);
  if (!record) {
    const idx = createdPlatforms.indexOf(platform);
    if (idx >= 0) createdPlatforms.splice(idx, 1);
    if (errorEl) errorEl.textContent = 'Не удалось создать stop_position для новой платформы';
    return;
  }
  platform.stopId = record.created.tempId;
  const additions: OsmMember[] = [
    { type: 'node', ref: record.created.tempId, role: 'stop' },
    { type: 'node', ref: platformRef.id, role: 'platform' },
  ];
  const inserted = visualInsertMembers(relation, additions, draftData.click);
  if (!inserted.ok) {
    cleanupAutoStopForPlatform(platformRef);
    const idx = createdPlatforms.indexOf(platform);
    if (idx >= 0) createdPlatforms.splice(idx, 1);
    refreshStopCandidates();
    renderCreatedStops();
    render();
    if (errorEl) errorEl.textContent = 'Не удалось встроить новую платформу в линию маршрута';
    return;
  }
  renderCreatedStops();
  editRouteRelationMembers(relation.id, inserted.next, 'добавлена новая платформа «' + name + '» в маршрут');
  const updated = data.relations.get(relation.id) ?? relation;
  const newGroups = extractStopGroupsForModify(updated).filter((group) => group.stop !== null || group.platforms.length > 0);
  const newIndex = newGroups.findIndex((group) => group.stopId === record.created.tempId);
  routeNewStopDraft = null;
  routeNewStopBoard = '';
  routeStopsNewStopName = '';
  routeStopsEditAddPending = false;
  document.getElementById('route-new-stop-modal')?.classList.add('hidden');
  if (routeStopsEdit) map.getCanvas().style.cursor = 'crosshair';
  const msg = 'Платформа «' + name + '» создана и добавлена в маршрут'
    + (newIndex >= 0 ? ' (позиция ' + (newIndex + 1) + ' из ' + newGroups.length + ')' : '')
    + ': платформа в месте клика, stop_position #' + record.created.tempId + ' создан автоматически на линии маршрута'
    + (record.areaId !== undefined || record.existingAreaId !== undefined ? ', stop_area' : '')
    + ' · геометрия не менялась';
  setDriveStatus(msg);
  setStatus(msg);
  renderRouteStopsEdit();
}

function existingMemberAccessSelect(member: OsmMember, onChange: (access: StopAccess | undefined) => void): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'member-role';
  select.title = 'Роль в отношении';
  const isPlatform = isPlatformMemberRole(member.role);
  const access: StopAccess | undefined = member.role.endsWith('_entry_only') ? 'entry'
    : member.role.endsWith('_exit_only') ? 'exit' : undefined;
  const options: Array<[string, StopAccess | undefined]> = [
    [isPlatform ? 'платформа' : 'остановка', undefined],
    ['только вход', 'entry'],
    ['только выход', 'exit'],
  ];
  for (const [text, value] of options) {
    const option = document.createElement('option');
    option.textContent = text;
    option.value = value ?? '';
    option.selected = access === value;
    select.appendChild(option);
  }
  select.addEventListener('change', () => {
    onChange(select.value === 'entry' ? 'entry' : select.value === 'exit' ? 'exit' : undefined);
  });
  return select;
}

function renderExistingRouteMembers(box: HTMLElement, group: RouteGroup): void {
  const relation = group.relation;
  const stopMembers = relation.members.filter((member) =>
    (member.type === 'node' && (isStopRole(member.role) || isPlatformMemberRole(member.role)))
    || (member.type === 'way' && isPlatformMemberRole(member.role)));
  const routeWays = relation.members.filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role));
  if (!proUi) {
    const state = document.createElement('div');
    state.className = 'row muted';
    state.textContent = 'relation ' + relation.id;
    box.appendChild(state);
    const heading = document.createElement('div');
    heading.className = 'row muted';
    heading.textContent = 'Остановки маршрута: ' + stopMembers.length;
    box.appendChild(heading);
    stopMembers.forEach((member, index) => {
      const row = document.createElement('div');
      row.className = 'row';
      row.textContent = (index + 1) + '. ' + existingMemberLabel(member) + ' · ' + existingMemberRoleLabel(member.role);
      box.appendChild(row);
    });
    return;
  }
  const blockReason = existingMembersBlockReason(relation);
  const state = document.createElement('div');
  state.className = 'row muted';
  state.textContent = relation.id < 0
    ? 'новый маршрут (копия/черновик) · relation ' + relation.id
    : 'маршрут из OSM · relation ' + relation.id;
  box.appendChild(state);
  if (blockReason) {
    const note = document.createElement('div');
    note.className = 'row muted';
    note.textContent = 'Редактирование состава заблокировано: ' + blockReason;
    box.appendChild(note);
  }
  const stopsHeading = document.createElement('div');
  stopsHeading.className = 'row muted';
  stopsHeading.textContent = 'Члены маршрута: ' + stopMembers.length;
  box.appendChild(stopsHeading);
  stopMembers.forEach((member, index) => {
    const row = document.createElement('div');
    row.className = 'row member-row';
    const num = document.createElement('span');
    num.className = 'member-num';
    num.textContent = (index + 1) + '.';
    const label = document.createElement('span');
    label.className = 'member-label';
    label.textContent = existingMemberLabel(member);
    label.title = existingMemberRoleLabel(member.role) + ': ' + member.type + '/' + member.ref;
    row.title = 'Кликните — приблизить';
    row.style.cursor = 'pointer';
    row.addEventListener('click', (event) => {
      if ((event.target as HTMLElement).closest('button, select, input, option, label, a')) return;
      focusExistingMember(member);
    });
    if (!blockReason) {
      const role = existingMemberAccessSelect(member, (access) => {
        const current = data.relations.get(relation.id);
        if (!current) return;
        const base = isPlatformMemberRole(member.role) ? 'platform' : 'stop';
        const nextRole = base + (access === 'entry' ? '_entry_only' : access === 'exit' ? '_exit_only' : '');
        const next = current.members.map((item) => item === member ? { ...item, role: nextRole } : { ...item });
        editRouteRelationMembers(relation.id, next,
          'роль «' + existingMemberLabel(member) + '»: ' + (access === 'entry' ? 'только вход' : access === 'exit' ? 'только выход' : 'обычная'));
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'member-remove';
      remove.textContent = '×';
      remove.title = 'Убрать из отношения маршрута';
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        const current = data.relations.get(relation.id);
        if (!current) return;
        const next = current.members.filter((item) => item !== member).map((item) => ({ ...item }));
        const roleWord = isPlatformMemberRole(member.role) ? 'платформа' : 'остановка';
        editRouteRelationMembers(relation.id, next, 'убрана ' + roleWord + ' «' + existingMemberLabel(member) + '» из маршрута');
      });
      row.append(num, label, role, remove);
    } else {
      const role = document.createElement('span');
      role.className = 'member-role-badge';
      role.textContent = existingMemberRoleLabel(member.role);
      row.append(num, label, role);
    }
    box.appendChild(row);
  });
  const waysHeading = document.createElement('div');
  waysHeading.className = 'row muted';
  waysHeading.textContent = 'Дороги: ' + routeWays.length;
  box.appendChild(waysHeading);
  routeWays.forEach((member, index) => {
    const way = data.ways.get(member.ref);
    const name = existingMemberLabel(member);
    const kind = way?.tags.highway || way?.tags.railway || '';
    const row = document.createElement('div');
    row.className = 'row';
    row.textContent = (index + 1) + '. ' + name + (kind ? ' (' + kind + ')' : '');
    row.title = 'Кликните — приблизить';
    row.style.cursor = 'pointer';
    row.addEventListener('click', () => focusExistingMember(member));
    box.appendChild(row);
  });
}

let draftMembersRenderAt = 0;
/** Список членов маршрута: во время движения не пересобираем DOM на каждый way. */
function renderDraftMembers(force = false): void {
  const drawNow = performance.now();
  if (driving && !force && drawNow - draftMembersRenderAt < 350) return;
  draftMembersRenderAt = drawNow;
  updateDraftRepairUi();
  const box = document.getElementById('draft-members');
  if (!box) return;
  box.textContent = '';
  if (!draft || (draft.ways.length === 0 && draft.stops.length === 0)) {
    const existingRoute = selectedGroup();
    if (existingRoute) {
      renderExistingRouteMembers(box, existingRoute);
      return;
    }
    if (startStopCandidate || startPlatformCandidate) {
      const row = document.createElement('div');
      row.className = 'row';
      row.textContent = 'Старт: ' + (startStopCandidate?.label ?? startPlatformCandidate?.label ?? '');
      box.appendChild(row);
      const hint = document.createElement('div');
      hint.className = 'row muted';
      hint.textContent = 'нажмите «Поехали», чтобы начать';
      box.appendChild(hint);
      return;
    }
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Пока пусто: выберите старт и проедьте маршрут.';
    box.appendChild(empty);
    return;
  }
  if (!proUi) {
    // Простой режим: только понятный список остановок без технических кнопок и списка way.
    const state = document.createElement('div');
    state.className = 'row muted';
    state.textContent = driving ? 'Запись идёт' : 'Запись остановлена';
    box.appendChild(state);
    const heading = document.createElement('div');
    heading.className = 'row muted';
    heading.textContent = 'Остановки маршрута: ' + draft.stops.length;
    box.appendChild(heading);
    draft.stops.forEach((stop, index) => {
      const row = document.createElement('div');
      row.className = 'row';
      const role = (stop.role ?? 'stop') === 'platform' ? 'платформа' : 'остановка';
      row.textContent = (index + 1) + '. ' + liveDraftMemberLabel(stop) + ' · ' + role;
      box.appendChild(row);
    });
    return;
  }
  const state = document.createElement('div');
  state.className = 'row muted';
  state.textContent = driving ? 'черновик, запись идёт' : 'черновик, запись остановлена';
  box.appendChild(state);

  const stopsHeading = document.createElement('div');
  stopsHeading.className = 'row muted';
  stopsHeading.textContent = 'Члены маршрута: ' + draft.stops.length;
  box.appendChild(stopsHeading);
  draft.stops.forEach((stop, index) => {
    const row = document.createElement('div');
    row.className = 'row member-row';
    const num = document.createElement('span');
    num.className = 'member-num';
    num.textContent = (index + 1) + '.';
    const label = document.createElement('span');
    label.className = 'member-label';
    label.textContent = liveDraftMemberLabel(stop);
    const ref = stop.created
      ? { type: 'node' as const, id: stop.created.tempId }
      : ((stop.role ?? 'stop') === 'platform'
        ? (stop.platform ?? { type: 'node' as const, id: stop.stopId })
        : { type: 'node' as const, id: stop.stopId });
    label.title = memberRole(stop) + ': ' + stop.label + ' · ' + ref.type + '/' + ref.id;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'member-remove';
    remove.textContent = '×';
    remove.title = 'Убрать из отношения маршрута';
    remove.addEventListener('click', () => removeDraftMember(index));
    row.title = 'Кликните — приблизить';
    row.style.cursor = 'pointer';
    row.addEventListener('click', (event) => {
      if ((event.target as HTMLElement).closest('button, select, input, option, label, a')) return;
      focusMember(stop);
    });
    const move = document.createElement('span');
    move.className = 'member-move';
    const up = document.createElement('button');
    up.type = 'button';
    up.textContent = '↑';
    up.title = 'Раньше по маршруту';
    up.disabled = index === 0;
    up.addEventListener('click', () => moveDraftMember(index, -1));
    const down = document.createElement('button');
    down.type = 'button';
    down.textContent = '↓';
    down.title = 'Позже по маршруту';
    down.disabled = index === (draft?.stops.length ?? 1) - 1;
    down.addEventListener('click', () => moveDraftMember(index, 1));
    move.append(up, down);
    row.append(num, label, move, memberAccessSelect(stop, index), remove);
    box.appendChild(row);
  });

  const waysHeading = document.createElement('div');
  waysHeading.className = 'row muted';
  waysHeading.textContent = 'Дороги: ' + draft.ways.length;
  box.appendChild(waysHeading);
  draft.ways.forEach((id, index) => {
    const way = data.ways.get(id);
    const name = way?.tags.name || ('way ' + id);
    const kind = way?.tags.highway || way?.tags.railway || '';
    const row = document.createElement('div');
    row.className = 'row';
    row.textContent = (index + 1) + '. ' + name + (kind ? ' (' + kind + ')' : '');
    row.title = 'Кликните — приблизить';
    row.style.cursor = 'pointer';
    row.addEventListener('click', () => focusWay(id));
    box.appendChild(row);
  });

}

/** Роль члена в select: '' — обычная, entry/exit — только вход/выход. */
function memberAccessSelect(member: RouteStop, index: number): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'member-role';
  select.title = 'Роль в отношении';
  const isPlatform = (member.role ?? 'stop') === 'platform';
  const options: Array<[string, StopAccess | undefined]> = [
    [isPlatform ? 'платформа' : 'остановка', undefined],
    ['только вход', 'entry'],
    ['только выход', 'exit'],
  ];
  for (const [text, access] of options) {
    const option = document.createElement('option');
    option.textContent = text;
    option.value = access ?? '';
    option.selected = (member.access ?? undefined) === access;
    select.appendChild(option);
  }
  select.addEventListener('change', () => {
    setMemberAccess(index, select.value === 'entry' ? 'entry' : select.value === 'exit' ? 'exit' : undefined);
  });
  return select;
}

/** Всё, что нужно обновить после правки состава, когда контроллера уже нет. */
function refreshAfterDraftStops(): void {
  if (!draft) return;
  updateDraftLine(draft.path);
  refreshDraftStops();
  renderDraftMembers();
  updateRoutePanel();
  updateAutoRouteTags();
}

function insertMemberAt(index: number, member: RouteStop): void {
  if (drive) {
    manualMemberEdit = true;
    try { drive.insertMember(index, member); } finally { manualMemberEdit = false; }
    return;
  }
  if (!draft) return;
  draft.stops.splice(Math.max(0, Math.min(index, draft.stops.length)), 0, { ...member });
  refreshAfterDraftStops();
}

function removeMemberAt(index: number): void {
  if (drive) {
    manualMemberEdit = true;
    try { drive.removeStop(index); } finally { manualMemberEdit = false; }
    return;
  }
  if (!draft || index < 0 || index >= draft.stops.length) return;
  draft.stops.splice(index, 1);
  refreshAfterDraftStops();
}

/** Точка члена маршрута на карте. */
function memberPoint(member: RouteStop): [number, number] | null {
  if (member.created) return [member.created.lon, member.created.lat];
  if ((member.role ?? 'stop') === 'platform') {
    const ref = member.platform ?? { type: 'node' as const, id: member.stopId };
    return livePlatformPoint(ref);
  }
  return liveNodePoint(member.stopId);
}

/** Расстояние вдоль записанного пути и удаление от него до ближайшей точки. */
function pathProjection(path: [number, number][], point: [number, number]): { s: number; distance: number } | null {
  if (path.length < 2) return null;
  const latRad = (point[1] * Math.PI) / 180;
  const mx = (lon: number): number => lon * 111320 * Math.cos(latRad);
  const my = (lat: number): number => lat * 110540;
  const px = mx(point[0]);
  const py = my(point[1]);
  let best = Infinity;
  let bestS = 0;
  let s = 0;
  for (let i = 1; i < path.length; i++) {
    const ax = mx(path[i - 1][0]);
    const ay = my(path[i - 1][1]);
    const bx = mx(path[i][0]);
    const by = my(path[i][1]);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const len = Math.sqrt(len2);
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const dist = Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
    if (dist < best) {
      best = dist;
      bestS = s + len * t;
    }
    s += len;
  }
  return { s: bestS, distance: best };
}

/** Проекция точки на ломаную пути: расстояние вдоль пути, удаление и сама точка проекции. */
function projectPointOnPathDetailed(path: LonLat[], point: LonLat): { s: number; distance: number; point: LonLat; total: number } | null {
  if (path.length < 2) return null;
  let bestDist = Infinity;
  let bestS = 0;
  let bestPoint = path[0];
  let s = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const segLen = distanceMeters(a, b);
    const p = projectOnSegmentLonLat(point[0], point[1], a, b);
    const d = distanceMeters(point, p);
    if (d < bestDist) {
      bestDist = d;
      bestS = s + distanceMeters(a, p);
      bestPoint = p;
    }
    s += segLen;
  }
  return { s: bestS, distance: bestDist, point: bestPoint, total: s };
}

function draftStopMemberPoint(member: RouteStop): LonLat | null {
  if ((member.role ?? 'stop') === 'platform') {
    return livePlatformPoint(member.platform ?? { type: 'node', id: member.stopId });
  }
  if (member.created) return [member.created.lon, member.created.lat];
  const created = createdStops.find((item) => item.tempId === member.stopId);
  if (created) return [created.lon, created.lat];
  return liveNodePoint(member.stopId);
}

/** Первая/последняя остановка черновика (stop_position предпочтительнее платформы). */
function draftEndpointStop(next: RouteDraft, which: 'first' | 'last'): { point: LonLat; label: string } | null {
  if (next.stops.length === 0) return null;
  const stopMembers = next.stops.filter((member) => (member.role ?? 'stop') !== 'platform');
  const edgeMember = which === 'first' ? next.stops[0] : next.stops[next.stops.length - 1];
  let member = edgeMember;
  // Если крайний член — платформа, берём её stop_position, только если он рядом
  // (иначе на маршруте «стоп на старте + платформа на финише» финишем стал бы старт).
  if ((edgeMember.role ?? 'stop') === 'platform') {
    const edgePoint = draftStopMemberPoint(edgeMember);
    const paired = [...stopMembers].reverse().find((stop) => {
      const sp = draftStopMemberPoint(stop);
      return edgePoint && sp && distanceMeters(edgePoint, sp) <= 60;
    });
    if (paired) member = paired;
  }
  const point = draftStopMemberPoint(member);
  return point ? { point, label: member.label } : null;
}

/**
 * Выровнять начало и конец записанного маршрута по самим остановкам:
 * проекция остановки по нормали на проеханную линию, без привязки к концу way.
 */
function alignNewRouteToStops(next: RouteDraft): boolean {
  if (next.ways.length === 0 || next.path.length < 2) return false;
  if (!next.path[0] || !next.path[next.path.length - 1]) return false;
  const entries = orientedRouteWaysAlongPath(next.ways, data, next.path);
  if (entries.length === 0) return false;
  let changed = false;
  // Старт: нормальная проекция первой остановки на первый way.
  const first = draftEndpointStop(next, 'first');
  if (first) {
    const projS = projectPointOnChainDetailed([entries[0]], first.point);
    if (projS && projS.dist <= 35) {
      const nearStart = distanceMeters(next.path[0], projS.nearest) <= 45;
      if (nearStart && distanceMeters(next.path[0], projS.nearest) > 0.25) {
        next.path[0] = projS.nearest;
        changed = true;
      }
    }
  }
  // Финиш: если последняя остановка на пути раньше конца записи — обрезаем,
  // если дальше по последнему way — дорисовываем до её нормальной проекции.
  const last = draftEndpointStop(next, 'last');
  if (last) {
    const chainProj = projectPointOnChainDetailed(entries, last.point);
    if (chainProj && chainProj.dist <= 35) {
      const pathProj = projectPointOnPathDetailed(next.path, last.point);
      if (pathProj && pathProj.distance <= 35 && pathProj.s < pathProj.total - 0.5) {
        // Переехали последнюю остановку — обрезаем запись по нормальной проекции на путь.
        const newPath: LonLat[] = [next.path[0]];
        let acc = 0;
        for (let i = 1; i < next.path.length; i++) {
          const segLen = distanceMeters(next.path[i - 1], next.path[i]);
          if (acc + segLen >= pathProj.s - 0.01) {
            if (distanceMeters(newPath[newPath.length - 1], pathProj.point) > 0.05) newPath.push(pathProj.point);
            break;
          }
          newPath.push(next.path[i]);
          acc += segLen;
        }
        if (newPath.length >= 2) {
          next.path = newPath;
          let keepCount = 0;
          for (let i = 0; i < entries.length; i++) {
            if (entries[i].start < chainProj.distance - 0.2) keepCount = i + 1;
          }
          if (keepCount === 0) keepCount = 1;
          const kept = entries.slice(0, keepCount);
          next.ways = kept.map((entry) => entry.id);
          changed = true;
        }
      } else {
        // Не доехали до последней остановки (или она в конце way) — дорисовываем по линии way.
        const endPoint = next.path[next.path.length - 1];
        const endProj = projectPointOnChainDetailed(entries, endPoint);
        if (endProj && chainProj.distance > endProj.distance + 0.3) {
          const ext = coordsAlongChain(entries, endProj.distance, chainProj.distance, undefined, chainProj.nearest);
          const merged = next.path.slice();
          for (const p of ext) {
            if (!merged.length || distanceMeters(merged[merged.length - 1], p) > 0.2) merged.push(p);
          }
          if (merged.length > next.path.length) {
            next.path = merged;
            changed = true;
          }
        }
      }
    }
  }
  return changed;
}

/** Куда вставить члена: по порядку вдоль записанного маршрута, а не в конец. */
function memberInsertIndex(member: RouteStop): number {
  if (!draft) return 0;
  const point = memberPoint(member);
  if (!point) return draft.stops.length;
  const target = pathProjection(draft.path, point);
  if (!target) return draft.stops.length;
  // Остановка далеко от записанного маршрута — ставим в конец.
  if (target.distance > 80) return draft.stops.length;
  let index = 0;
  for (const other of draft.stops) {
    const otherPoint = memberPoint(other);
    if (!otherPoint) break;
    const projection = pathProjection(draft.path, otherPoint);
    if (!projection || projection.s > target.s) break;
    index++;
  }
  return index;
}

/** Двойной щелчок по члену — приблизить к нему карту. */
function focusMember(member: RouteStop): void {
  const point = memberPoint(member);
  if (!point) return;
  updateActiveStop(map, point, null);
  map.flyTo({ center: point, zoom: Math.max(map.getZoom(), 18.5), duration: 600 });
}

/** Двойной щелчок по дороге — показать её целиком и подсветить. */
function focusWay(id: number): void {
  const way = data.ways.get(id);
  if (!way) return;
  const coords = wayCoords(way, data);
  if (coords.length === 0) return;
  updateHoverRoad(map, coords);
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const [lon, lat] of coords) {
    if (lon < west) west = lon;
    if (lon > east) east = lon;
    if (lat < south) south = lat;
    if (lat > north) north = lat;
  }
  map.fitBounds([[west, south], [east, north]], { padding: 90, maxZoom: 18.5, duration: 600 });
}

/** Ручное добавление члена отношения в место по ходу маршрута. */
function addDraftMember(member: RouteStop): void {
  if (!draft) {
    setDriveStatus('Сначала начните маршрут');
    return;
  }
  const index = memberInsertIndex(member);
  const copy: RouteStop = { ...member };
  insertMemberAt(index, copy);
  pushHistory('добавлена ' + memberRole(copy) + ' «' + copy.label + '»',
    () => removeMemberAt(index),
    () => insertMemberAt(index, copy));
  setDriveStatus('Добавлена ' + memberRole(copy) + ' «' + copy.label + '»');
}

/** Убрать члена из отношения: остановка в OSM остаётся. */
function removeDraftMember(index: number): void {
  const member = draft?.stops[index];
  if (!member) return;
  const copy: RouteStop = { ...member };
  removeMemberAt(index);
  pushHistory('убрана ' + memberRole(copy) + ' «' + copy.label + '»',
    () => insertMemberAt(index, copy),
    () => removeMemberAt(index));
  setDriveStatus('Убрана ' + memberRole(copy) + ' «' + copy.label + '»');
}

function moveMemberAt(from: number, to: number): void {
  if (!drive) {
    const list = draft?.stops;
    if (!list || to < 0 || to >= list.length || from < 0 || from >= list.length || from === to) return;
    const [item] = list.splice(from, 1);
    list.splice(to, 0, item);
    refreshAfterDraftStops();
    return;
  }
  manualMemberEdit = true;
  try { drive.moveMember(from, to); } finally { manualMemberEdit = false; }
}

function moveDraftMember(index: number, delta: number): void {
  const list = draft?.stops;
  if (!list) return;
  const to = index + delta;
  if (to < 0 || to >= list.length) return;
  const label = list[index].label;
  moveMemberAt(index, to);
  pushHistory('порядок: «' + label + '» ' + (delta < 0 ? 'раньше' : 'позже'),
    () => moveMemberAt(to, index),
    () => moveMemberAt(index, to));
  setDriveStatus('Порядок членов обновлён');
}

function applyMemberAccess(index: number, access?: StopAccess): void {
  const member = draft?.stops[index];
  if (!member || member.access === access) return;
  if (drive) {
    manualMemberEdit = true;
    try { drive.setMemberAccess(index, access); } finally { manualMemberEdit = false; }
    return;
  }
  member.access = access;
  refreshAfterDraftStops();
}

/** Смена роли члена: обычная, только вход, только выход. */
function setMemberAccess(index: number, access?: StopAccess): void {
  const member = draft?.stops[index];
  if (!member || member.access === access) return;
  const prev = member.access;
  const label = member.label;
  applyMemberAccess(index, access);
  pushHistory('роль «' + label + '»: ' + memberAccessLabel(access),
    () => applyMemberAccess(index, prev),
    () => applyMemberAccess(index, access));
  setDriveStatus('Роль «' + label + '»: ' + memberAccessLabel(access));
}

const MEMBER_PICK_RADIUS = 40;

/** Ближайшая к клику остановка или платформа для «+ член». */
function memberAtClick(lon: number, lat: number): RouteStop | null {
  const point: [number, number] = [lon, lat];
  let best: RouteStop | null = null;
  let bestDistance = MEMBER_PICK_RADIUS;
  for (const stop of stopCandidates) {
    const d = distanceMeters(point, [stop.lon, stop.lat]);
    if (d < bestDistance) {
      bestDistance = d;
      best = routeMemberFor({
        kind: 'stop', label: stop.label, lon: stop.lon, lat: stop.lat, node: stop.node,
      });
    }
  }
  for (const platform of platformCandidates) {
    const d = distanceMeters(point, [platform.lon, platform.lat]);
    if (d < bestDistance) {
      bestDistance = d;
      best = routeMemberFor({
        kind: 'platform', label: platform.label, lon: platform.lon, lat: platform.lat, ref: platform.ref,
      });
    }
  }
  for (const created of createdStops) {
    const d = distanceMeters(point, [created.lon, created.lat]);
    if (d < bestDistance) {
      bestDistance = d;
      best = { stopId: created.tempId, role: 'stop', label: created.name, created };
    }
  }
  for (const platform of createdPlatforms) {
    const d = distanceMeters(point, [platform.lon, platform.lat]);
    if (d < bestDistance) {
      bestDistance = d;
      best = {
        stopId: platform.tempId, role: 'platform', label: platform.name,
        platform: { type: 'node', id: platform.tempId },
      };
    }
  }
  return best;
}

function setAddMemberMode(on: boolean): void {
  addMemberMode = on;
  document.getElementById('member-add')?.classList.toggle('active', on);
  map.getCanvas().style.cursor = on ? 'crosshair' : '';
  if (on) setDriveStatus('Кликните по остановке или платформе на карте · Esc — отмена');
}

function updateDriveStatus(forceMembers = false): void {
  renderDraftMembers(forceMembers);
  if (drive?.awaitingStart()) {
    setDriveStatus('Куда едем: кликните по дороге в нужную сторону');
    return;
  }
  if (drive?.expectingGo()) {
    setDriveStatus('Стоим · W или клик по дороге — ехать');
    return;
  }
  if (!draft) {
    setDriveStatus(driving ? 'Маршрут записывается…' : 'Маршрут не начат');
    return;
  }
  setDriveStatus(proUi
    ? 'Маршрут: way ' + draft.ways.length + ' · членов ' + draft.stops.length + (driving ? ' · в пути' : '')
    : (driving ? 'Запись идёт' : 'Запись остановлена') + ' · остановок в маршруте: ' + draft.stops.length);
}


/** Снимок черновика для отмены обрезки/удаления. */
function cloneDraftState(value: RouteDraft): RouteDraft {
  return JSON.parse(JSON.stringify(value)) as RouteDraft;
}

function refreshAfterDraftTrim(): void {
  draftSnapshot = draft ? { ways: draft.ways.length, stops: draft.stops.length } : null;
  updateDraftLine(draft?.path ?? []);
  refreshDraftStops();
  updateSplitWarning();
  updateDriveStatus();
  updateRoutePanel();
  updateAutoRouteTags();
  updateDraftRepairUi();
  scheduleLocalDraftSave();
}

function discardDraftCutPick(): void {
  if (!pickingDraftCut) return;
  pickingDraftCut = false;
  updateActiveStop(map, null, null);
  map.getCanvas().style.cursor = '';
  updateDraftRepairUi();
}

/** Применить снимок черновика (для отмены/повтора обрезки или удаления). */
function restoreDraftSnapshot(snapshot: RouteDraft | null): void {
  discardDraftCutPick();
  draft = snapshot ? cloneDraftState(snapshot) : null;
  if (draft) {
    for (const member of draft.stops) {
      if (!member.created) continue;
      const same = createdStops.find((item) => item.tempId === member.created!.tempId);
      if (same) member.created = same;
    }
  }
  refreshAfterDraftTrim();
}

/** Есть ли у way сегмент, на котором лежат обе точки a-b (для сопоставления пути с way). */
function draftWayHasSegment(wayId: number, a: LonLat, b: LonLat, source: OsmData): boolean {
  const way = source.ways.get(wayId);
  if (!way) return false;
  const coords = wayCoords(way, source);
  for (let i = 1; i < coords.length; i++) {
    const c0 = coords[i - 1];
    const c1 = coords[i];
    const pa = projectOnSegmentLonLat(a[0], a[1], c0, c1);
    if (distanceMeters(a, pa) > 1.8) continue;
    const pb = projectOnSegmentLonLat(b[0], b[1], c0, c1);
    if (distanceMeters(b, pb) > 1.8) continue;
    return true;
  }
  return false;
}

/** Расстояние вдоль пути, где начинается последний way черновика. */
function lastDraftWayStartDistance(next: RouteDraft, source: OsmData): number | null {
  if (next.ways.length < 2 || next.path.length < 2) return null;
  let cursor = 0;
  let currentOccurrence = -1;
  let lastStart: number | null = null;
  let s = 0;
  for (let i = 1; i < next.path.length; i++) {
    const a = next.path[i - 1];
    const b = next.path[i];
    const segLen = distanceMeters(a, b);
    let matched = -1;
    for (let j = cursor; j < next.ways.length; j++) {
      if (draftWayHasSegment(next.ways[j], a, b, source)) { matched = j; break; }
    }
    if (matched < 0) {
      for (let j = 0; j < next.ways.length; j++) {
        if (draftWayHasSegment(next.ways[j], a, b, source)) { matched = j; break; }
      }
    }
    if (matched >= 0) {
      cursor = matched;
      if (matched !== currentOccurrence) {
        currentOccurrence = matched;
        if (matched === next.ways.length - 1) lastStart = s;
      }
    }
    s += segLen;
  }
  return lastStart;
}

/**
 * Обрезать черновик: оставить только путь до расстояния maxS от начала.
 * Сопоставляет сегменты пути с way черновика, сохраняет порядок (включая повторные
 * заезды на ту же улицу) и убирает остановки, оставшиеся за точкой обрезки.
 */
function trimDraftPathAtDistance(maxS: number): boolean {
  if (!draft || draft.ways.length === 0 || draft.path.length < 2) return false;
  const before = cloneDraftState(draft);
  const fullPath = draft.path;
  let total = 0;
  for (let i = 1; i < fullPath.length; i++) total += distanceMeters(fullPath[i - 1], fullPath[i]);
  const cutS = Math.max(0, Math.min(total, maxS));
  if (cutS < 0.5 || total - cutS < 0.5) return false;
  const prefix: LonLat[] = [[fullPath[0][0], fullPath[0][1]]];
  let acc = 0;
  for (let i = 1; i < fullPath.length; i++) {
    const a = fullPath[i - 1];
    const b = fullPath[i];
    const segLen = distanceMeters(a, b);
    if (acc + segLen >= cutS - 1e-6) {
      const t = segLen > 0 ? Math.max(0, Math.min(1, (cutS - acc) / segLen)) : 0;
      const p = lerpLonLat(a, b, t);
      if (distanceMeters(prefix[prefix.length - 1], p) > 0.05) prefix.push(p);
      break;
    }
    if (distanceMeters(prefix[prefix.length - 1], b) > 0.05) prefix.push(b);
    acc += segLen;
  }
  if (prefix.length < 2) return false;
  const usedWays: number[] = [];
  let cursor = 0;
  let segStart = 0;
  for (let i = 1; i < fullPath.length; i++) {
    const a = fullPath[i - 1];
    const b = fullPath[i];
    const segLen = distanceMeters(a, b);
    if (segStart >= cutS - 0.01) break;
    let end = b;
    if (segStart + segLen > cutS) {
      const t = segLen > 0 ? Math.max(0, Math.min(1, (cutS - segStart) / segLen)) : 0;
      end = lerpLonLat(a, b, t);
    }
    let matched = -1;
    for (let j = cursor; j < draft.ways.length; j++) {
      if (draftWayHasSegment(draft.ways[j], a, end, data)) { matched = j; break; }
    }
    if (matched < 0) {
      for (let j = 0; j < draft.ways.length; j++) {
        if (draftWayHasSegment(draft.ways[j], a, end, data)) { matched = j; break; }
      }
    }
    if (matched >= 0) {
      cursor = matched;
      const wayId = draft.ways[matched];
      if (usedWays.length === 0 || usedWays[usedWays.length - 1] !== wayId) usedWays.push(wayId);
    }
    segStart += segLen;
  }
  if (usedWays.length === 0) return false;
  const keptStops = draft.stops.filter((member) => {
    const point = draftStopMemberPoint(member);
    if (!point) return true;
    const proj = projectPointOnPathDetailed(fullPath, point);
    if (!proj) return true;
    return proj.s <= cutS + 1.5;
  });
  draft = { mode: draft.mode, ways: usedWays, stops: keptStops, path: prefix };
  refreshAfterDraftTrim();
  const after = cloneDraftState(draft);
  pushHistory('черновик обрезан', () => restoreDraftSnapshot(before), () => restoreDraftSnapshot(after));
  return true;
}

/** Проекция клика на линию черновика для режима обрезки. */
function draftCutPreviewAt(point: LonLat): { s: number; distance: number; point: LonLat } | null {
  if (!draft || draft.path.length < 2) return null;
  const proj = projectPointOnPathDetailed(draft.path, point);
  if (!proj || proj.distance > 50) return null;
  return proj;
}

function beginDraftCutPick(): void {
  if (!draft || draft.path.length < 2 || driving) return;
  if (pickingDraftCut) {
    discardDraftCutPick();
    setDriveStatus('Обрезка черновика отменена');
    return;
  }
  pickingDraftCut = true;
  stopPickingStart();
  updateActiveStop(map, null, null);
  map.getCanvas().style.cursor = 'crosshair';
  updateDraftRepairUi();
  setDriveStatus('Кликните по линии черновика там, где закончить маршрут — всё после этой точки будет убрано · Esc — отмена');
}

function cutLastDraftTurn(): void {
  if (!draft || driving) return;
  if (draft.ways.length < 2) {
    setDriveStatus('В черновике один участок дороги — используйте «Обрезать по карте» или «Удалить»');
    return;
  }
  const cutS = lastDraftWayStartDistance(draft, data);
  if (cutS === null || cutS < 0.5) {
    setDriveStatus('Не удалось определить последний поворот — используйте «Обрезать по карте»');
    return;
  }
  discardDraftCutPick();
  if (trimDraftPathAtDistance(cutS)) {
    setDriveStatus('Последний поворот убран · можно продолжить запись');
  } else {
    setDriveStatus('Убрать последний поворот не удалось — используйте «Обрезать по карте»');
  }
}

function deleteDraftFromRepair(): void {
  if (!draft || driving) return;
  const before = cloneDraftState(draft);
  discardDraftCutPick();
  draft = null;
  draftSnapshot = null;
  updateDraftLine([]);
  refreshDraftStops();
  updateSplitWarning();
  updateRoutePanel();
  updateAutoRouteTags();
  updateDriveStatus();
  updateDraftRepairUi();
  scheduleLocalDraftSave();
  pushHistory('черновик удалён', () => restoreDraftSnapshot(before));
  setDriveStatus('Черновик удалён');
}

function resumeDraftEditing(): void {
  if (!draft || draft.path.length === 0 || driving) return;
  discardDraftCutPick();
  stopPickingStart();
  pendingStart = false;
  hideStartModal();
  const end = draft.path[draft.path.length - 1];
  startPoint = [end[0], end[1]];
  startLabel = 'конец черновика';
  startStopCandidate = null;
  startPlatformCandidate = null;
  resumeDraftDirectly = true;
  void startDrive();
}

function updateDraftRepairUi(): void {
  const box = document.getElementById('draft-repair');
  if (!box) return;
  // Черновик может содержать только остановки/члены без дорог (например, после правок
  // или восстановления) — блок исправления и удаления должен быть виден в любом случае.
  const active = !!draft && (draft.ways.length > 0 || draft.stops.length > 0 || draft.path.length > 0) && !driving;
  box.classList.toggle('hidden', !active);
  if (!active) {
    if (pickingDraftCut) {
      pickingDraftCut = false;
      updateActiveStop(map, null, null);
      map.getCanvas().style.cursor = '';
    }
    return;
  }
  const info = document.getElementById('draft-repair-info');
  if (info) {
    const parts: string[] = [];
    if (draft!.ways.length > 0) parts.push('way ' + draft!.ways.length);
    if (draft!.stops.length > 0) parts.push('остановок ' + draft!.stops.length);
    info.textContent = (routeModification ? 'Записан новый участок' : 'Черновик маршрута')
      + (parts.length > 0 ? ': ' + parts.join(' · ') : '')
      + (draft!.path.length >= 2 ? ' — можно исправить и продолжить запись' : ' — можно удалить');
  }
  const resume = document.getElementById('draft-resume') as HTMLButtonElement | null;
  if (resume) {
    const canResume = draft!.path.length > 0;
    resume.disabled = !canResume;
    resume.title = canResume
      ? 'Продолжить запись с последней точки черновика — даже если вы уже выходили из режима создания'
      : 'В черновике нет записанной линии, продолжать нечего — можно удалить черновик';
  }
  const cutLast = document.getElementById('draft-cut-last') as HTMLButtonElement | null;
  if (cutLast) {
    cutLast.disabled = draft!.ways.length < 2;
    cutLast.title = draft!.ways.length < 2
      ? 'Последний way убрать нельзя — используйте «Обрезать по карте» или «Удалить»'
      : 'Убрать последний поворот (последний участок дороги) — если случайно повернули не туда';
  }
  const cutPoint = document.getElementById('draft-cut-point') as HTMLButtonElement | null;
  if (cutPoint) {
    cutPoint.disabled = draft!.path.length < 2;
    cutPoint.classList.toggle('active', pickingDraftCut);
    cutPoint.textContent = pickingDraftCut ? '✂ Кликните по линии…' : '✂ Обрезать по карте';
    cutPoint.title = draft!.path.length < 2
      ? 'В черновике нет линии, которую можно обрезать'
      : 'Кликните по линии черновика в месте, где должен закончиться маршрут; всё после этой точки будет убрано';
  }
}

function showJunction(options: TurnOption[] | null): void {
  showJunctionArrows(map, null);
  updateDriveControls();
  if (!options || options.length === 0) {
    updateHoverRoad(map, null);
    document.getElementById('junction-actions')?.classList.add('hidden');
    junctionEl.classList.add('hidden');
    junctionEl.textContent = '';
    if (driving) setDriveStatus('Едем до следующей развилки…');
    return;
  }
  junctionEl.classList.add('hidden');
  junctionEl.textContent = '';

  const actions = document.getElementById('junction-actions') as HTMLDivElement;
  actions.textContent = '';
  const sorted = options.slice().sort((left, right) => left.delta - right.delta);
  for (const option of sorted) {
    const button = document.createElement('button');
    button.textContent = Math.abs(option.delta) < 25 ? 'W' : option.delta < 0 ? 'A' : 'D';
    const point = pointAlong(option.edge.coords, 28);
    button.dataset.lng = String(point[0]);
    button.dataset.lat = String(point[1]);
    button.title = 'ехать этой улицей';
    button.addEventListener('mouseenter', () => updateHoverRoad(map, option.edge.coords));
    button.addEventListener('mouseleave', () => updateHoverRoad(map, null));
    button.addEventListener('click', () => {
      updateHoverRoad(map, null);
      drive?.chooseEdge(option.edge.id);
    });
    actions.appendChild(button);
  }
  actions.classList.remove('hidden');
  positionJunctionActions();
  setDriveStatus(sorted.length === 1
    ? 'Дальше одна дорога · нажмите W или кликните по ней'
    : 'Развилка · наведите на кнопку или кликните по дороге');
}

interface AutoStopRecord {
  created: CreatedStop;
  areaId?: number;
  /** Существующее stop_area, в которое добавлен новый стоп. */
  existingAreaId?: number;
}
const autoStopsByPlatform = new Map<string, AutoStopRecord>();

function platformRefKey(ref: PlatformRef): string {
  return ref.type + ':' + ref.id;
}

/** Все stop_position (id узлов), входящие в одно stop_area с платформой. */
function stopIdsInAreaWithPlatform(ref: PlatformRef): Set<number> {
  const ids = new Set<number>();
  for (const relation of data.relations.values()) {
    if (relation.tags['public_transport'] !== 'stop_area' || deletedRelations.has(relation.id)) continue;
    if (!relation.members.some((member) => member.type === ref.type && member.ref === ref.id)) continue;
    for (const member of relation.members) {
      if (member.type === 'node') ids.add(member.ref);
    }
  }
  return ids;
}

/** Существующее отношение stop_area, в котором уже состоит платформа. */
function stopAreaRelationWithPlatform(ref: PlatformRef): OsmRelation | null {
  for (const relation of data.relations.values()) {
    if (relation.tags['public_transport'] !== 'stop_area' || deletedRelations.has(relation.id)) continue;
    if (relation.members.some((member) => member.type === ref.type && member.ref === ref.id)) return relation;
  }
  return null;
}

/**
 * Есть ли у платформы подходящий stop_position на текущей дороге.
 * Учитываем и связь через stop_area (даже если платформа и стоп нарисованы далеко
 * друг от друга), и геометрическую близость. Стоп на старой/соседней половине
 * (не на текущей дороге) подходящим не считается — вместо него создаётся новый.
 */
function platformHasStopNear(ref: PlatformRef, projectedPoint: LonLat, drive: DriveController): boolean {
  const areaStopIds = stopIdsInAreaWithPlatform(ref);
  for (const stop of stopCandidates) {
    const linked = (stop.platform && stop.platform.type === ref.type && stop.platform.id === ref.id)
      || areaStopIds.has(stop.node.id)
      || distanceMeters([stop.lon, stop.lat], projectedPoint) <= 12;
    if (!linked) continue;
    if (drive.isStopOnCurrentRoad([stop.lon, stop.lat])) return true;
  }
  return false;
}

/** Авто-создание stop_position под платформой без стопа (простой режим). */
function createAutoStopForPlatform(ref: PlatformRef, label: string, point: LonLat, attachWay?: CreatedStop['attachWay']): AutoStopRecord | null {
  if (autoStopsByPlatform.has(platformRefKey(ref))) return autoStopsByPlatform.get(platformRefKey(ref))!;
  const createdPlatform = ref.type === 'node' ? createdPlatforms.find((item) => item.tempId === ref.id) : undefined;
  const srcTags = createdPlatform?.tags ?? (ref.type === 'node'
    ? (editedNodes.get(ref.id) ?? data.nodes.get(ref.id)?.tags ?? {})
    : (editedWays.get(ref.id) ?? data.ways.get(ref.id)?.tags ?? {}));
  const kind = recordingKind();
  const mode: CreatedStop['mode'] = kind === 'tram' ? 'tram' : kind === 'trolleybus' ? 'trolleybus' : 'bus';
  const created: CreatedStop = {
    tempId: nextTempId--,
    lon: point[0],
    lat: point[1],
    name: srcTags.name || label,
    mode,
    ...(attachWay ? { attachWay: { ...attachWay } } : {}),
  };
  const tags: Record<string, string> = { ...defaultStopTags(created) };
  for (const key of ['name', 'ref', 'operator', 'network']) {
    if (srcTags[key]) tags[key] = srcTags[key];
  }
  Object.assign(tags, altNameTags(srcTags));
  created.tags = tags;
  createdStops.push(created);
  const record: AutoStopRecord = { created };
  const existingArea = stopAreaRelationWithPlatform(ref);
  if (existingArea) {
    // Платформа уже в stop_area (например, старый стоп остался на старой дороге):
    // не плодим второе отношение, а добавляем новый стоп в существующее.
    const list = addedAreaStops.get(existingArea.id) ?? [];
    if (!list.includes(created.tempId)) list.push(created.tempId);
    addedAreaStops.set(existingArea.id, list);
    record.existingAreaId = existingArea.id;
  } else {
    const areaTags = areaTagsFromSources(created.name, tags);
    const area: StopAreaDraft = {
      id: nextAreaId--,
      name: created.name,
      stopId: created.tempId,
      platformType: ref.type,
      platformId: ref.id,
      ...(areaTags ? { tags: areaTags } : {}),
    };
    newAreas.push(area);
    record.areaId = area.id;
  }
  autoStopsByPlatform.set(platformRefKey(ref), record);
  refreshStopCandidates();
  updateNewStops(map, createdStops);
  renderCreatedStops();
  updateExportButton();
  return record;
}

function cleanupAutoStopForPlatform(ref: PlatformRef): void {
  const key = platformRefKey(ref);
  const record = autoStopsByPlatform.get(key);
  if (!record) return;
  autoStopsByPlatform.delete(key);
  const idx = createdStops.indexOf(record.created);
  if (idx >= 0) createdStops.splice(idx, 1);
  if (record.areaId !== undefined) {
    const ai = newAreas.findIndex((area) => area.id === record.areaId);
    if (ai >= 0) newAreas.splice(ai, 1);
  }
  if (record.existingAreaId !== undefined) {
    const list = addedAreaStops.get(record.existingAreaId);
    if (list) {
      const idx = list.indexOf(record.created.tempId);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) addedAreaStops.delete(record.existingAreaId);
    }
  }
  refreshStopCandidates();
  updateNewStops(map, createdStops);
  refreshDraftStops();
  renderCreatedStops();
  updateExportButton();
}

function ensureAutoStopForPlatformVisit(item: NearStop): void {
  if (!drive || item.kind !== 'platform' || !item.ref) return;
  const key = platformRefKey(item.ref);
  if (autoStopsByPlatform.has(key)) return;
  const proj = drive.projectOnCurrentOrContinuation([item.lon, item.lat]);
  if (!proj || proj.dist > 35) {
    setDriveStatus('Платформа «' + item.label + '» далеко от дороги — stop_position не создан');
    return;
  }
  if (platformHasStopNear(item.ref, proj.point, drive)) return;
  const record = createAutoStopForPlatform(item.ref, item.label, proj.point, { wayId: proj.wayId, nodeA: proj.nodeA, nodeB: proj.nodeB });
  if (!record) return;
  const stopMember: RouteStop = {
    stopId: record.created.tempId,
    role: 'stop',
    label: record.created.name,
    created: record.created,
  };
  drive.addCompanionStop(item, stopMember);
  // Старый stop_position на другой дороге оставляем в выборе (✔/✖) — пользователь сам решит,
  // включать ли его; автоматически он не выбирается. Подсвечиваем созданный стоп и платформу.
  const platformPt = livePlatformPoint(item.ref, [record.created.lon, record.created.lat]);
  updateActiveStop(map, [record.created.lon, record.created.lat], platformPt);
  setDriveStatus('Стоп «' + record.created.name + '» создан на дороге у платформы');
}

type AutoStopChoice = 'create' | 'existing' | 'without' | 'cancel';
let autoStopResolve: ((choice: AutoStopChoice) => void) | null = null;
let autoStopCanCancel = true;
let autoStopHasExisting = false;

function askAutoStopCreation(text: string, opts: { secondaryLabel?: string; cancelLabel?: string | null; existingLabel?: string | null } = {}): Promise<AutoStopChoice> {
  const modal = document.getElementById('auto-stop-modal');
  if (!modal) return Promise.resolve(opts.existingLabel ? 'existing' : 'create');
  const textEl = document.getElementById('auto-stop-text');
  if (textEl) textEl.textContent = text;
  const withoutBtn = document.getElementById('auto-stop-without') as HTMLButtonElement | null;
  if (withoutBtn) withoutBtn.textContent = opts.secondaryLabel ?? 'Без stop_position';
  const cancelBtn = document.getElementById('auto-stop-cancel') as HTMLButtonElement | null;
  autoStopCanCancel = opts.cancelLabel !== null;
  if (cancelBtn) {
    cancelBtn.classList.toggle('hidden', !autoStopCanCancel);
    cancelBtn.textContent = opts.cancelLabel ?? 'Не включать';
  }
  const existingBtn = document.getElementById('auto-stop-existing') as HTMLButtonElement | null;
  autoStopHasExisting = !!opts.existingLabel;
  if (existingBtn) {
    existingBtn.classList.toggle('hidden', !autoStopHasExisting);
    existingBtn.textContent = opts.existingLabel ?? 'Использовать существующий stop_position';
    existingBtn.classList.toggle('primary', autoStopHasExisting);
  }
  const createBtn = document.getElementById('auto-stop-create') as HTMLButtonElement | null;
  if (createBtn) createBtn.classList.toggle('primary', !autoStopHasExisting);
  modal.classList.remove('hidden');
  (autoStopHasExisting ? existingBtn : createBtn)?.focus();
  return new Promise((resolve) => { autoStopResolve = resolve; });
}
function closeAutoStopModal(choice: AutoStopChoice): void {
  document.getElementById('auto-stop-modal')?.classList.add('hidden');
  const resolve = autoStopResolve;
  autoStopResolve = null;
  resolve?.(choice);
}

interface AutoStopPlan {
  point: LonLat;
  attachWay: { wayId: number; nodeA: number; nodeB: number };
  existingStop: StopCandidate | null;
  areaRelation: OsmRelation | null;
}
/** Что произойдёт при автосоздании stop_position для платформы (без самого создания). */
function planAutoStopForPlatform(ref: PlatformRef, anchor: LonLat): AutoStopPlan | null {
  if (!drive) return null;
  const proj = drive.projectOnCurrentOrContinuation(anchor);
  if (!proj || proj.dist > 35) return null;
  // В Pro-режиме спрашиваем про stop_position всегда, когда платформа у дороги,
  // даже если подходящая stop_position уже есть на текущей дороге: тогда в окне
  // можно выбрать «Использовать #id», «Создать новый», «Без stop_position» или «Не включать».
  const areaStopIds = stopIdsInAreaWithPlatform(ref);
  let existingStop: StopCandidate | null = null;
  let bestDist = Infinity;
  for (const stop of stopCandidates) {
    const linked = (stop.platform && stop.platform.type === ref.type && stop.platform.id === ref.id)
      || areaStopIds.has(stop.node.id)
      || distanceMeters([stop.lon, stop.lat], proj.point) <= 12;
    if (!linked) continue;
    const dist = distanceMeters([stop.lon, stop.lat], proj.point);
    if (dist < bestDist) { bestDist = dist; existingStop = stop; }
  }
  return {
    point: proj.point,
    attachWay: { wayId: proj.wayId, nodeA: proj.nodeA, nodeB: proj.nodeB },
    existingStop,
    areaRelation: stopAreaRelationWithPlatform(ref),
  };
}
function autoStopPromptText(platformName: string, plan: AutoStopPlan): string {
  const onCurrentRoad = !!plan.existingStop && !!drive?.isStopOnCurrentRoad([plan.existingStop.lon, plan.existingStop.lat]);
  const reason = plan.existingStop
    ? 'У платформы «' + platformName + '» уже есть stop_position #' + plan.existingStop.node.id
      + (plan.existingStop.label ? ' «' + plan.existingStop.label + '»' : '')
      + (onCurrentRoad
        ? ' на текущей дороге маршрута.'
        : ', но она не на текущей дороге маршрута (другая полоса или проезжая часть).')
    : 'У платформы «' + platformName + '» нет stop_position на текущей дороге маршрута.';
  const area = plan.areaRelation
    ? ' и будет добавлена в stop_area #' + plan.areaRelation.id
    : '; stop_area будет создан';
  if (plan.existingStop) {
    return reason + '\n\nМожно использовать существующий stop_position #' + plan.existingStop.node.id
      + ' или создать новый на текущей дороге (его место отмечено на карте; он скопирует name и name:* с платформы' + area + ').';
  }
  return reason + '\n\nСоздать новую stop_position на текущей дороге (её место отмечено на карте)?\nОна скопирует name и name:* с платформы' + area + '.';
}

let stopDecisionHistory: NearStop[] = [];

function recordStopDecision(item: NearStop): void {
  stopDecisionHistory = stopDecisionHistory.filter((entry) => entry !== item);
  stopDecisionHistory.push(item);
}

function forgetStopDecision(item: NearStop): void {
  stopDecisionHistory = stopDecisionHistory.filter((entry) => entry !== item);
}

async function decideNear(item: NearStop, decision: 'include' | 'skip' | 'reset'): Promise<void> {
  if (!drive) return;
  const wasIncluded = drive.isNearIncluded(item);
  const wasSkipped = drive.isNearSkipped(item);
  if (decision === 'include') {
    if (item.kind === 'platform' && item.ref) {
      const anchor: LonLat = [item.lon, item.lat];
      const plan = planAutoStopForPlatform(item.ref, anchor);
      if (plan) {
        // В простом режиме не плодим новый stop, если рядом есть существующий.
        if (!proUi) {
          drive.includeNear(item);
          if (!wasIncluded) recordStopDecision(item);
          if (plan.existingStop) {
            drive.addCompanionStop(item, {
              stopId: plan.existingStop.node.id,
              role: 'stop',
              label: plan.existingStop.label,
            });
            setDriveStatus('Использован существующий stop_position #' + plan.existingStop.node.id + ' «' + plan.existingStop.label + '»');
          } else {
            const record = createAutoStopForPlatform(item.ref, item.label, plan.point, plan.attachWay);
            if (record) {
              drive.addCompanionStop(item, { stopId: record.created.tempId, role: 'stop', label: record.created.name, created: record.created });
              const platformPt = livePlatformPoint(item.ref, [record.created.lon, record.created.lat]);
              updateActiveStop(map, [record.created.lon, record.created.lat], platformPt);
              setDriveStatus('Стоп «' + record.created.name + '» создан на дороге у платформы');
            }
          }
          if (activeNear) showStop(activeNear);
          return;
        }
        // Заранее показываем на карте, где появится новая stop_position.
        updateActiveStop(map, plan.point, livePlatformPoint(item.ref, anchor));
        const existingLabel = plan.existingStop
          ? 'Использовать #' + plan.existingStop.node.id + (plan.existingStop.label ? ' «' + plan.existingStop.label + '»' : '')
          : null;
        const choice = await askAutoStopCreation(autoStopPromptText(item.label, plan), {
          secondaryLabel: 'Без stop_position',
          cancelLabel: 'Не включать',
          existingLabel,
        });
        if (!drive) return;
        if (choice === 'cancel') {
          if (activeNear) showStop(activeNear);
          return;
        }
        drive.includeNear(item);
        if (!wasIncluded) recordStopDecision(item);
        if (choice === 'existing' && plan.existingStop) {
          drive.addCompanionStop(item, {
            stopId: plan.existingStop.node.id,
            role: 'stop',
            label: plan.existingStop.label,
          });
          setDriveStatus('Использован существующий stop_position #' + plan.existingStop.node.id + ' «' + plan.existingStop.label + '»');
        } else if (choice === 'create') {
          ensureAutoStopForPlatformVisit(item);
        }
        if (activeNear) showStop(activeNear);
        return;
      }
    }
    drive.includeNear(item);
    if (!wasIncluded) recordStopDecision(item);
    if (item.kind === 'platform') ensureAutoStopForPlatformVisit(item);
  } else if (decision === 'skip') {
    drive.skipNear(item);
    if (!wasSkipped) recordStopDecision(item);
  } else {
    drive.resetNear(item);
    forgetStopDecision(item);
    if (item.kind === 'platform' && item.ref) cleanupAutoStopForPlatform(item.ref);
  }
}

function toggleNearForVisit(item: NearStop): void {
  if (!drive) return;
  const included = drive.isNearIncluded(item);
  void decideNear(item, included ? 'reset' : 'include');
}

/** Space: включить выделенный объект и сразу выделить следующий невыбранный. */
async function chooseActiveNearByKeyboard(): Promise<void> {
  if (!drive || !drive.stoppedAtStop() || !activeNear) return;
  const item = activeNear;
  const included = drive.isNearIncluded(item);
  await decideNear(item, included ? 'reset' : 'include');
  if (!drive || !drive.stoppedAtStop()) return;
  showStop(item);
}

/** W: пропустить выделенный объект (не включать); если больше нечего выбирать — ехать дальше. */
async function skipActiveNearByKeyboard(): Promise<void> {
  if (!drive || !drive.stoppedAtStop()) return;
  const item = activeNear;
  if (!item) {
    leaveStopVisit();
    return;
  }
  await decideNear(item, 'skip');
  if (!drive || !drive.stoppedAtStop()) return;
  const hasPending = drive.nearbyStops().some((entry) =>
    !drive!.isNearIncluded(entry) && !drive!.isNearSkipped(entry));
  if (hasPending) showStop(item);
  else leaveStopVisit();
}

/** S: сбросить последний выбор; когда сбрасывать нечего — задний ход, как и раньше. */
async function undoLastStopDecision(): Promise<void> {
  if (!drive || !drive.stoppedAtStop()) return;
  const item = stopDecisionHistory[stopDecisionHistory.length - 1];
  if (!item) {
    rollbackDrive();
    return;
  }
  await decideNear(item, 'reset');
  if (!drive || !drive.stoppedAtStop()) return;
  showStop(item, item);
}

function showStop(near: NearStop | null, preferredActive?: NearStop | null): void {
  const actions = document.getElementById('stop-actions');
  stopPromptEl.classList.add('hidden');
  stopPromptEl.textContent = '';
  if (!near || !actions || !drive) {
    activeNear = null;
    stopDecisionHistory = [];
    actions?.classList.add('hidden');
    if (actions) actions.textContent = '';
    activeStopPoint = null;
    if (!driving) updateActiveStop(map, null, null);
    return;
  }
  const list = drive.nearbyStops();
  if (list.length === 0) list.push(near);
  const isPending = (item: NearStop | null): boolean => !!item && !!drive
    && !drive.isNearIncluded(item) && !drive.isNearSkipped(item);
  // Активен выделенный объект; после выбора он переходит к следующему невыбранному.
  let current: NearStop | null;
  if (preferredActive !== undefined) {
    current = preferredActive && list.includes(preferredActive) ? preferredActive : null;
  } else if (near && list.includes(near) && isPending(near)) {
    current = near;
  } else {
    current = list.find((item) => isPending(item)) ?? null;
  }
  activeNear = current;
  if (current) {
    activeStopPoint = [current.lon, current.lat];
    if (current.kind === 'platform') updateActiveStop(map, null, [current.lon, current.lat]);
    else updateActiveStop(map, [current.lon, current.lat], null);
  } else {
    activeStopPoint = null;
    updateActiveStop(map, null, null);
  }
  // Пометка для старого stop_position на другой проезжей части: выбор остаётся (✔/✖),
  // но видно, что это не та дорога и stop_position для платформы создаётся автоматически.
  const otherRoadNote = (item: NearStop): string => {
    if (item.kind !== 'stop' || !item.node || !drive) return '';
    if (drive.isStopOnCurrentRoad([item.lon, item.lat])) return '';
    let linkedPlatform: NearStop | null = null;
    for (const other of list) {
      if (other.kind !== 'platform' || !other.ref) continue;
      const ref = other.ref;
      const linked = (item.platform && item.platform.type === ref.type && item.platform.id === ref.id)
        || stopIdsInAreaWithPlatform(ref).has(item.node.id);
      if (linked) { linkedPlatform = other; break; }
    }
    if (!linkedPlatform || !linkedPlatform.ref) return 'не та дорога';
    if (autoStopsByPlatform.has(platformRefKey(linkedPlatform.ref))) {
    return 'не та дорога · новая stop_position создана автоматически';
  }
  return proUi
    ? 'не та дорога · при выборе платформы спросим, создавать ли новую stop_position'
    : 'не та дорога · при выборе платформы новая stop_position создастся автоматически';
  };
  actions.textContent = '';
  for (const item of list) {
    const included = drive.isNearIncluded(item);
    const skipped = drive.isNearSkipped(item);
    const note = otherRoadNote(item);
    const box = document.createElement('div');
    box.className = 'stop-point-controls' + (item === current ? ' active' : '')
      + (included ? ' included' : skipped ? ' skipped' : '') + (note ? ' has-note' : '');
    box.dataset.lng = String(item.lon);
    box.dataset.lat = String(item.lat);
    box.title = (item.kind === 'platform' ? 'Платформа «' : 'Остановка «') + item.label + '»' + (note ? ' · ' + note : '');
    const buttons = document.createElement('div');
    buttons.className = 'stop-point-buttons';
    if (!included && !skipped) {
      const yes = document.createElement('button');
      yes.type = 'button';
      yes.className = 'stop-decision-btn stop-decision-yes';
      yes.textContent = '✔';
      yes.title = 'Включить в маршрут';
      yes.setAttribute('aria-label', 'Включить в маршрут: ' + item.label);
      yes.addEventListener('click', (event) => {
        event.stopPropagation();
        void decideNear(item, 'include');
        showStop(near);
      });
      const no = document.createElement('button');
      no.type = 'button';
      no.className = 'stop-decision-btn stop-decision-no';
      no.textContent = '✖';
      no.title = 'Пропустить';
      no.setAttribute('aria-label', 'Пропустить: ' + item.label);
      no.addEventListener('click', (event) => {
        event.stopPropagation();
        void decideNear(item, 'skip');
        showStop(near);
      });
      buttons.append(yes, no);
    } else {
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'stop-decision-btn stop-decision-reset';
      reset.textContent = '↩';
      reset.title = included ? 'Сбросить: исключить из маршрута и выбрать заново' : 'Сбросить пропуск и выбрать заново';
      reset.setAttribute('aria-label', 'Сбросить решение: ' + item.label);
      reset.addEventListener('click', (event) => {
        event.stopPropagation();
        void decideNear(item, 'reset');
        showStop(near);
      });
      buttons.appendChild(reset);
    }
    box.appendChild(buttons);
    if (note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'stop-road-note';
      noteEl.textContent = note;
      box.appendChild(noteEl);
    }
    actions.appendChild(box);
  }
  actions.classList.remove('hidden');
  positionStopActions();
  const includedCount = list.filter((item) => drive!.isNearIncluded(item)).length;
  const skippedCount = list.filter((item) => drive!.isNearSkipped(item)).length;
  const pendingCount = list.length - includedCount - skippedCount;
  if (current) {
    setDriveStatus((current.kind === 'platform' ? 'Платформа' : 'Остановка') + ' «' + current.label + '»'
      + ' · ✔ ' + includedCount + ' · ✖ ' + skippedCount + ' · не выбрано ' + pendingCount
      + ' · Space — выбрать · W — пропустить · S — сбросить');
  } else {
    setDriveStatus('Объекты у остановки выбраны: ✔ ' + includedCount + ' · ✖ ' + skippedCount
      + ' · W — ехать дальше · S — сбросить последний выбор');
  }
  showTip('stop', 'Остановка на пути', 'Клавиатура: Space — включить выделенный объект и перейти к следующему; W — пропустить выделенный лишний объект (когда всё выбрано — ехать дальше); S — сбросить последний выбор (когда сбрасывать нечего — задним ходом). Мышкой можно прощёлкать ✔/✖/↩ у любого объекта.');
}

/** Закончить выбор у остановки и поехать дальше. */
function leaveStopVisit(): void {
  const kind = activeNear?.kind;
  if (!drive?.leaveStop()) return;
  updateActiveStop(map, null);
  showStop(null);
  setDriveStatus(kind === 'platform' ? 'Едем дальше…' : 'Едем дальше…');
}

/** После ✔/✖ стоим на месте: кружок W на дороге впереди начинает движение. */
function showResume(): void {
  const actions = document.getElementById('junction-actions') as HTMLDivElement | null;
  const point = drive?.resumePoint();
  if (!actions || !point) return;
  actions.textContent = '';
  const button = document.createElement('button');
  button.textContent = 'W';
  button.dataset.lng = String(point[0]);
  button.dataset.lat = String(point[1]);
  button.title = 'ехать дальше';
  button.addEventListener('click', () => resumeDrive());
  actions.appendChild(button);
  actions.classList.remove('hidden');
  positionJunctionActions();
}

function resumeDrive(): void {
  if (!drive?.resume()) return;
  document.getElementById('junction-actions')?.classList.add('hidden');
  setDriveStatus('Едем до следующей развилки…');
}

function driveLoop(time: number): void {
  if (!driving || !drive) return;
  const dt = Math.min(0.05, Math.max(0, (time - lastFrame) / 1000));
  lastFrame = time;
  if (!wirePromptPause && !drivePaused) drive.update(dt);
  // Контроллер сам встал на стыке way — показываем кружок «ехать».
  if (drive.expectingGo()) {
    const actions = document.getElementById('junction-actions');
    if (actions && actions.classList.contains('hidden')) {
      showResume();
      setDriveStatus(drive.atWayBoundary()
        ? 'Way закончился · W или клик по дороге — ехать дальше'
        : 'Стоим · W или клик по дороге — ехать');
    }
  }
  const badge = document.getElementById('wrong-way');
  if (badge) badge.classList.toggle('hidden', !drive!.isWrongWay());
  if (driving) drawModifyMinimap();
  frameId = requestAnimationFrame(driveLoop);
}



function bboxContains(bbox: BBox, lon: number, lat: number): boolean {
  return lon >= bbox.west && lon <= bbox.east && lat >= bbox.south && lat <= bbox.north;
}

async function fetchBBoxWithRateLimitRetry(bbox: BBox, timeoutMs: number, maxWaits = 2): Promise<OsmData> {
  let attempt = 0;
  for (;;) {
    try {
      return await fetchBBox(bbox, { timeoutMs });
    } catch (error) {
      if (!isOsmRateLimitError(error) || attempt >= maxWaits) throw error;
      attempt++;
      const wait = Math.max(1000, error.retryAfterMs + 500);
      if (driving) setDriveStatus('OSM API временно ограничил загрузку — ждём ' + Math.ceil(wait / 1000) + ' с и продолжаем…');
      await new Promise<void>((resolve) => window.setTimeout(resolve, wait));
      if (driving && !drive) throw error;
    }
  }
}

async function ensureNodeRoads(node: GraphNode): Promise<void> {
  if (loadedAreas.some((bbox) => bboxContains(bbox, node.lon, node.lat))) return;
  // Небольшой bbox вокруг узла: OSM API отдаёт большие области десятки секунд,
  // а для развилки достаточно соседних way (они приходят целиком со всеми нодами).
  const halfLon = 0.0015;
  const halfLat = 0.00125;
  const bbox: BBox = {
    west: node.lon - halfLon,
    south: node.lat - halfLat,
    east: node.lon + halfLon,
    north: node.lat + halfLat,
  };
  if (driving) setDriveStatus('Подгружаем дороги у развилки…');
  try {
    const loaded = await fetchBBoxWithRateLimitRetry(bbox, 15000);
    mergeData(data, loaded);
    applyLocalDataModifications(data);
    reapplyRoadEdits();
    graph?.addData(loaded);
    loadedAreas.push(bbox);
    surroundingsPrefetcher.markAreaCovered(bbox);
    refreshStopCandidates();
    render();
  } catch (error) {
    console.warn('junction area load failed', error);
    if (isOsmRateLimitError(error)) {
      const sec = Math.max(1, Math.ceil((error.retryAfterMs || 60000) / 1000));
      setDriveStatus('OSM API временно ограничил загрузку — дороги у развилки не загрузились; повторите через ' + sec + ' с');
    }
  }
}

function movePoint(point: [number, number], heading: number, meters: number): [number, number] {
  const rad = heading * Math.PI / 180;
  const dLon = Math.sin(rad) * meters / (111320 * Math.cos(point[1] * Math.PI / 180));
  const dLat = Math.cos(rad) * meters / 110540;
  return [point[0] + dLon, point[1] + dLat];
}

function cancelPrefetchRender(): void {
  if (prefetchBaseTimer !== undefined) {
    window.clearTimeout(prefetchBaseTimer);
    prefetchBaseTimer = undefined;
  }
  if (prefetchMediumTimer !== undefined) {
    window.clearTimeout(prefetchMediumTimer);
    prefetchMediumTimer = undefined;
  }
  if (prefetchFullTimer !== undefined) {
    window.clearTimeout(prefetchFullTimer);
    prefetchFullTimer = undefined;
  }
}

/**
 * Лёгкое обновление 2D-карты без тяжёлых 3D-слоёв.
 * skipBuildings: во время движения дома не пересобираем — они в самом низком приоритете.
 */
function renderBaseLayers(skipBuildings = false, skipDraftStops = false, skipOutlines = false): void {
  const activePlatform = selectedExistingPlatform
    ? { type: selectedExistingPlatform.type, id: selectedExistingPlatform.id }
    : null;
  const selectedGroup = selectedRouteKey
    ? visibleGroups().find((group) => group.key === selectedRouteKey) ?? null
    : null;
  const routeStops = selectedGroup && isTransitGroup(selectedGroup)
    ? new Set(selectedGroup.relation.members
      .filter((member) => member.type === 'node')
      .map((member) => member.ref))
    : null;
  if (!skipDraftStops) refreshDraftStops();
  updateData(map, data, {
    hidden: new Set([...deletedStops, ...deletedRoadNodes]),
    moved: movedStops,
    selected: selectedStop?.node.id ?? null,
    selectedPlatform: activePlatform,
    routeStops,
  }, { skipBuildings, skipRoadVertices: !roadNodeEdit });
  updateNewStops(map, createdStops);
  if (!skipOutlines) renderOutlines();
}

function flushPrefetchBase(): void {
  prefetchBaseTimer = undefined;
  refreshStopCandidates();
  // Дороги/остановки — сразу; дома, контуры и 3D-слои дождёмся полного обновления на паузе.
  renderBaseLayers(true, true, true);
}

/** Средний приоритет: ёлки/катки/лыжни обновляем реже дорог, но ещё в движении. */
function flushPrefetchMedium(): void {
  prefetchMediumTimer = undefined;
  if (driving) {
    // Указатели улиц на перекрёстках и светофоры нужны в движении — обновляем их
    // без полного render() (он пересобирает ещё маршруты/ёлку/парк и подвешивал кадр).
    streetSigns3d.setData(data);
    signals3d.setData(data);
    prefetchHeavyPending = true;
    return;
  }
  xmas3d.setData(xmasPreviewData());
}

function flushPrefetchFull(): void {
  prefetchFullTimer = undefined;
  if (prefetchBaseTimer !== undefined) {
    window.clearTimeout(prefetchBaseTimer);
    prefetchBaseTimer = undefined;
  }
  if (prefetchMediumTimer !== undefined) {
    window.clearTimeout(prefetchMediumTimer);
    prefetchMediumTimer = undefined;
  }
  refreshStopCandidates();
  if (driving) {
    // Во время записи не пересобираем все 3D-маршруты/светофоры/указатели/ёлку:
    // на остановках и развилках это давало заметный фриз. Только база + отложенный full render.
    renderBaseLayers(true, true, true);
    prefetchHeavyPending = true;
    return;
  }
  render();
}

function applyDrivePrefetch(loaded: OsmData, bbox: BBox): void {
  mergeData(data, loaded);
  applyLocalDataModifications(data);
  reapplyRoadEdits();
  graph?.addData(loaded);
  loadedAreas.push(bbox);
  drive?.refreshJunction();
  // Тайлы приходят пачками: 2D-карту обновляем с небольшим скоплением,
  // а тяжёлые 3D-слои (светофоры, ёлки, маршруты, транспорт, подписи) —
  // только когда тайлы перестали приходить (остановка, пауза, развилка),
  // чтобы не подвешивать анимацию во время движения.
  if (prefetchBaseTimer === undefined) {
    prefetchBaseTimer = window.setTimeout(flushPrefetchBase, driving ? 300 : 120);
  }
  if (prefetchMediumTimer === undefined) {
    prefetchMediumTimer = window.setTimeout(flushPrefetchMedium, 1000);
  }
  if (prefetchFullTimer !== undefined) window.clearTimeout(prefetchFullTimer);
  prefetchFullTimer = window.setTimeout(flushPrefetchFull, 1400);
}

/**
 * Подгружает окружение вокруг автобуса/модельки: тайлы впереди по курсу качаются
 * параллельно и применяются по мере прихода (см. SurroundingsPrefetcher).
 * Большой bbox OSM API отдаёт десятки секунд, поэтому только маленькие тайлы.
 */
function prefetchDriveArea(position: [number, number], heading: number): void {
  surroundingsPrefetcher.requestCorridor(position, heading);
}

function showStartChoice(): void {
  junctionEl.classList.remove('hidden');
  const startWayId = drive?.startWayId();
  const startWay = startWayId !== undefined && startWayId !== null ? data.ways.get(startWayId) : undefined;
  const startWhere = startWay
    ? ' · старт на: ' + (startWay.tags.name || ('way ' + startWayId)) + ' (' + (startWay.tags.highway || startWay.tags.railway || '?') + ')'
    : '';
  const modNote = routeModification
    ? ' · старт «' + routeModification.startLabel + '» уже в маршруте · большие жёлтые стрелки показывают, куда шёл исходный маршрут · заканчивайте участок ПОСЛЕ места внесения изменений'
    : '';
  junctionEl.textContent = 'Кликните по дороге в ту сторону, куда ехать' + startWhere + modNote + ' · Esc — отмена';
  setDriveStatus('Куда едем: кликните по дороге или нажмите стрелку' + modNote);

  const actions = document.getElementById('junction-actions') as HTMLDivElement | null;
  const targets = drive?.startTargets() ?? [];
  if (!actions || targets.length === 0) return;
  actions.textContent = '';

  for (const target of targets) {
    const button = document.createElement('button');
    button.textContent = target.reverse ? 'S' : 'W';
    button.dataset.lng = String(target.point[0]);
    button.dataset.lat = String(target.point[1]);
    button.title = routeModification
      ? (target.reverse
        ? 'развернуться и ехать против направления исходного маршрута'
        : 'ехать по направлению исходного маршрута (по большим стрелкам)')
      : 'ехать в эту сторону';
    button.addEventListener('click', () => {
      if (!drive) return;
      if (target.reverse) drive.flipStart();
      drive.beginMove();
      actions.classList.add('hidden');
      junctionEl.classList.add('hidden');
      setDriveStatus('Едем до первой развилки…');
    });
    actions.appendChild(button);
  }
  actions.classList.remove('hidden');
  positionJunctionActions();
}

async function startDrive(): Promise<void> {
  if (driving || draftModalResolve) return;
  if (pickingDraftCut) discardDraftCutPick();
  if (!graph) refreshGraph();
  if (!graph || graph.edges.length === 0) {
    setDriveStatus('Нет дорог для вождения — загрузите область');
    return;
  }
  // «Поехали» без активного черновика/изменения/мастера — это создание нового маршрута:
  // открываем мастер, даже если в списке просто выбран существующий маршрут (его правка — через «Изменить маршрут»).
  const hasDraftContent = !!draft && (draft.ways.length > 0 || draft.stops.length > 0 || draft.path.length > 0);
  if (!routeModification && !resumeDraftDirectly && !newRouteKind) {
    if (hasDraftContent) {
      if (!(draft!.ways.length > 0 && draft!.path.length > 0)) {
        setDriveStatus('В черновике нет записанной линии — удалите его кнопкой «🗑 Удалить» или начните новый маршрут через «▶ Поехали»');
        return;
      }
    } else {
      await beginNewRouteWithCheck();
      return;
    }
  }
  if (!startPoint) {
    if (pickingStart) {
      // Уже выбираем старт — не открываем вопрос заново, только напоминаем, что кликнуть.
      setDriveStatus(startPickKind === 'new'
        ? 'Кликните по дороге или рельсам — поставим новую остановку'
        : startPickKind === 'existing'
          ? 'Кликните по существующей остановке или платформе на карте'
          : 'Кликните по остановке, платформе или дороге — откуда начать');
      return;
    }
    if (!draft && !selectedGroup() && !newRouteKind) {
      openRouteWizard(() => openStartChoice(true));
      return;
    }
    openStartChoice(true);
    return;
  }
  const canContinue = !driving && !!draft && draft.ways.length > 0 && draft.path.length > 0;
  let continueDraft = false;
  if (canContinue) {
    if (resumeDraftDirectly) {
      resumeDraftDirectly = false;
      continueDraft = true;
    } else {
      const choice = await askDraftChoice(draft!.ways.length, draft!.stops.length);
      if (choice === 'cancel') return;
      if (choice === 'new') {
        // «Начать новый маршрут» из вопроса о черновике — через мастер нового маршрута.
        draft = null;
        draftSnapshot = null;
        updateDraftLine([]);
        refreshDraftStops();
        renderDraftMembers();
        updateRoutePanel();
        scheduleLocalDraftSave();
        await beginNewRouteWithCheck();
        return;
      }
      continueDraft = choice === 'continue';
    }
  }
  let initialDraft: RouteDraft | undefined;
  let start = startPoint;
  if (continueDraft && draft && draft.path.length > 0) {
    initialDraft = draft;
    start = draft.path[draft.path.length - 1];
  }
  const isModification = !!routeModification;
  const extensionStart = routeModification?.extension === 'start';
  startPairPlatformToAdd = null;
  if (!continueDraft && !isModification) {
    const pairResult = await resolveStartPair();
    if (pairResult === 'cancel') return;
    startPairPlatformToAdd = pairResult.platform;
  }
  const center = map.getCenter();
  savedCamera = {
    center: [center.lng, center.lat],
    bearing: map.getBearing(),
    pitch: map.getPitch(),
    zoom: map.getZoom(),
  };
  if (!continueDraft && !isModification) {
    draft = null;
    updateDraftLine([]);
  }
  if (!controlsTutorialSeen && !continueDraft) await showControlsTutorial();
  updateStart(map, null);
  driving = true;
  applyStreetSignsVisibility();
  drivePaused = false;
  trolleyChecked.clear();
  wirePromptPause = false;
  routes3d.setRecordDim(true);
  draftSnapshot = null;

  try {
    const driveMode = driveModeForSelection();
    // новая запись: from/to снова следуют за составом маршрута
    if (isModification) {
      autoFromTag = false;
      autoToTag = false;
    } else {
      autoFromTag = true;
      autoToTag = true;
      prepareRouteTags(driveMode);
    }
    refreshStopCandidates();
    const kind = recordingKind();
    const stopsForDrive = stopCandidates.filter((stop) => stopAllowedForKind(stop, kind));
    let modStartOptions: { heading?: number | null; wayIds?: number[] } | undefined;
    if (isModification && routeModification) {
      const relation = data.relations.get(routeModification.relationId) ?? routeModification.group.relation;
      const wayIds = relation.members
        .filter((member) => member.type === 'way' && !isPlatformMemberRole(member.role))
        .map((member) => member.ref);
      let heading: number | null = null;
      if (!continueDraft && routeModification.extension !== 'start') {
        heading = routeTravelHeadingAt(
          relation,
          start,
          routeModification.extension === 'end' ? 'into' : 'forward',
        );
      }
      modStartOptions = { heading, wayIds };
    }
    drive = new DriveController(graph, stopsForDrive, platformCandidates, start, driveMode, {
      onPose: (position, heading) => {
        const kind = recordingKind();
        const vehicle: VehicleKind = kind === 'tram' ? 'tram'
          : kind === 'trolleybus' ? 'trolleybus'
            : kind === 'ebus' ? 'ebus' : 'bus';
        // Ливрея по городу: Москва — синие, Казань — красные автобусы и т. д.
        const liveryMode = kind === 'trolleybus' ? 'trolleybus' : kind === 'tram' ? 'tram' : 'bus';
        const cityTags = selectedGroup()?.relation.tags ?? routeTagsObject();
        const livery = liveryForKind(liveryMode, [position[0], position[1]], cityTags);
        const roofNumber = routeTagValue('ref') || routeFieldValue('ref') || wizardRef || '';
        bus3d.setBus(position[0], position[1], heading, vehicle, [], livery.body, livery.roof, false, roofNumber);
        prefetchDriveArea([position[0], position[1]], heading);
        if (driving) {
          map.jumpTo({ center: [position[0], position[1]], bearing: heading });
        }
      },
      onJunction: (options) => showJunction(options),
      onStop: (near) => {
        if (near) stopDecisionHistory = [];
        showStop(near);
        const isPlatform = near?.kind === 'platform';
        const platformRef = near?.ref ?? near?.platform ?? null;
        const platformPt = platformRef ? livePlatformPoint(platformRef, near ? [near.lon, near.lat] : undefined) : null;
        updateActiveStop(map, near && !isPlatform ? [near.lon, near.lat] : null, platformPt);
      },
      onEdge: (edge) => {
      updateCurrentRoad(map, edge ? edge.coords : null);
      if (edge) maybeCheckTrolleyWires(edge.wayId);
    },
      ensureRoads: (node) => ensureNodeRoads(node),
      onDraft: (next) => {
        const prevDraft = draft;
        const stopsChanged = !prevDraft || !draftStopsSame(prevDraft.stops, next.stops);
        draft = next;
        updateDraftLine(next.path);
        if (stopsChanged) refreshDraftStops();
        updateDriveStatus(stopsChanged);
        // Список маршрутов и правая панель от черновика не зависят: не перестраиваем
        // их DOM на каждый добавленный way (на высокой скорости это было каждый кадр).
        if (!driving) updateRoutePanel();
        scheduleLocalDraftSave();
        drawModifyMinimap();
        if (!routeModification && stopsChanged) updateAutoRouteTags();
        if (manualMemberEdit) {
          draftSnapshot = { ways: next.ways.length, stops: next.stops.length };
          return;
        }
        if (!draftSnapshot) {
          draftSnapshot = { ways: next.ways.length, stops: next.stops.length };
        } else {
          if (next.stops.length > draftSnapshot.stops) {
            const added = next.stops[next.stops.length - 1];
            pushHistory('в маршрут: ' + memberRole(added) + ' «' + added.label + '»', () => { drive?.rollback(); });
          } else if (next.ways.length > draftSnapshot.ways) {
            pushHistory('в маршрут: way ' + next.ways[next.ways.length - 1], () => { drive?.rollback(); });
          }
          draftSnapshot = { ways: next.ways.length, stops: next.stops.length };
        }
      },
      onFinished: () => stopDrive('Маршрут завершён', true),
      onStart: () => {
        if (!driving) return;
        showStartChoice();
      },
    }, initialDraft, modStartOptions);
    drive.setDoubleStep(doubleStep);
    if (isModification) {
      drive.markStartNearPassed();
      const startCand = stopCandidates.find((stop) => stop.node.id === routeModification!.startNodeId);
      const startPlatformPt = startCand?.platform ? livePlatformPoint(startCand.platform, routeModification!.startPoint) : null;
      updateActiveStop(map, routeModification!.startPoint, startPlatformPt);
    }
    if (!continueDraft && (!isModification || extensionStart) && startStopCandidate) {
      const createdRef = createdStops.find((item) => item.tempId === startStopCandidate!.node.id);
      drive.addInitialStop(startStopCandidate, createdRef);
      if (startPairPlatformToAdd) {
        drive.addInitialPlatform(startPairPlatformToAdd);
        startPairPlatformToAdd = null;
      }
    } else if (!continueDraft && (!isModification || extensionStart) && startPlatformCandidate) {
      const startPlatform = startPlatformCandidate;
      const startAnchor: LonLat = startPoint ? nearestPointOnPlatformCandidate(startPlatform, startPoint) : [startPlatform.lon, startPlatform.lat];
      const plan = planAutoStopForPlatform(startPlatform.ref, startAnchor);
      if (plan) {
        let createStop = !plan.existingStop;
        let useExistingStop: StopCandidate | null = plan.existingStop;
        if (proUi) {
          updateActiveStop(map, plan.point, livePlatformPoint(startPlatform.ref, startAnchor));
          const existingLabel = plan.existingStop
            ? 'Использовать #' + plan.existingStop.node.id + (plan.existingStop.label ? ' «' + plan.existingStop.label + '»' : '')
            : null;
          const choice = await askAutoStopCreation(autoStopPromptText(startPlatform.label, plan), {
            secondaryLabel: 'Без stop_position',
            cancelLabel: null,
            existingLabel,
          });
          updateActiveStop(map, null, null);
          createStop = choice === 'create';
          useExistingStop = choice === 'existing' ? plan.existingStop : null;
        }
        if (useExistingStop) {
          drive.addInitialStop(useExistingStop);
        } else if (createStop) {
          const record = createAutoStopForPlatform(startPlatform.ref, startPlatform.label, plan.point, plan.attachWay);
          if (record) {
            const created = record.created;
            drive.addInitialStop({
              node: { type: 'node', id: created.tempId, version: 0, lon: created.lon, lat: created.lat, tags: created.tags ?? {} } as OsmNode,
              label: created.name,
              lon: created.lon,
              lat: created.lat,
            }, created);
          }
        }
      }
      drive.addInitialPlatform(startPlatformCandidate);
    }
    const startWay = data.ways.get(drive.startWayId());
    if (!isModification && startWay && cutNeeded(startWay, data, drive.startPosition())) {
      showSplitNotice('⚠ Старт в середине way — при экспорте будет разрезано');
    } else {
      hideSplitNotice();
    }
    drive.setSpeedFactor(driveSpeed);
    updateDriveControls();
    if (routeModification) {
      document.getElementById('modify-return-btn')?.classList.remove('hidden');
    }
    drawModifyMinimap();
    map.jumpTo({ pitch: 65, zoom: 18.8 });
    // Кружки выбора направления — после создания контроллера: до него
    // startEnds() ещё пуст и кнопки не появлялись.
    showStartChoice();
    showTip('drive', 'Вы за рулём', 'Автобус едет сам до перекрёстка. W — прямо, A — налево, D — направо, S — назад. На остановке Space — включить или пропустить. Закончить запись — ⏹ внизу или «⏹ Закончить».');
    lastFrame = performance.now();
    frameId = requestAnimationFrame(driveLoop);
  } catch (error) {
    driving = false;
    applyStreetSignsVisibility();
    routes3d.setRecordDim(false);
    bus3d.setBus(null, null, 0, null);
    setDriveStatus('Не удалось начать: ' + (error instanceof Error ? error.message : String(error)));
  }
}

function stopDrive(message = 'Маршрут остановлен', offerFinish = false): void {
  if (!driving && !drive) return;
  driving = false;
  applyStreetSignsVisibility();
  drivePaused = false;
  routes3d.setRecordDim(false);
  cancelAnimationFrame(frameId);
  drive?.stop();
  drive = null;
  if (wireModalResolve) closeWireModal(false);
  wirePromptPause = false;
  trolleyChecked.clear();
  bus3d.setBus(null, null, 0, null);
  updateCurrentRoad(map, null);
  updateActiveStop(map, null);
  updateHoverRoad(map, null);
  showJunction(null);
  showStop(null);
  updateDraftLine(draft?.path ?? []);
  updateStart(map, startPoint, startLabel);
  updateDriveControls();
  document.getElementById('wrong-way')?.classList.add('hidden');
  document.getElementById('modify-return-btn')?.classList.add('hidden');
  updateSplitWarning();
  updateDriveStatus();
  updateRoutePanel();
  if (savedCamera) {
    suppressFollowUntil = Date.now() + 1200;
    map.easeTo({ ...savedCamera, duration: 600 });
    savedCamera = null;
  }
  setDriveStatus(message);
  syncPlaybackBar();
  if (routeModification) {
    if (offerFinish || (draft && draft.path.length >= 2)) openModifyFinishModal();
  } else if (routeRedraw) {
    if (offerFinish || (draft && draft.path.length >= 2)) openRedrawFinishModal();
  } else if (offerFinish) {
    openFinishModal();
  }
  drawModifyMinimap();
  if (prefetchHeavyPending) {
    window.setTimeout(() => {
      if (driving || !prefetchHeavyPending) return;
      prefetchHeavyPending = false;
      render();
    }, 60);
  }
}

interface RouteTagRow {
  key: string;
  value: string;
}
/** Обязательные теги маршрута, которые нельзя менять/удалять в таблицах тегов. */
function isLockedRouteTag(row: RouteTagRow): boolean {
  const key = row.key.trim();
  const value = row.value.trim();
  return (key === 'type' && value === 'route') || (key === 'public_transport:version' && value === '2');
}
function applyLockedTagRow(
  line: HTMLElement,
  key: HTMLInputElement,
  value: HTMLInputElement,
  remove: HTMLButtonElement,
  locked: boolean,
): void {
  if (!locked) return;
  line.classList.add('tag-locked');
  key.disabled = true;
  value.disabled = true;
  remove.disabled = true;
  const title = 'Обязательный тег маршрута — изменить нельзя';
  key.title = title;
  value.title = title;
  remove.title = title;
}

const ROUTE_TAG_DEFAULTS: RouteTagRow[] = [
  { key: 'type', value: 'route' },
  { key: 'route', value: 'bus' },
  { key: 'ref', value: '' },
  { key: 'name', value: '' },
  { key: 'from', value: '' },
  { key: 'to', value: '' },
  { key: 'operator', value: '' },
  { key: 'network', value: '' },
  { key: 'public_transport:version', value: '2' },
];

/** Порядок строк — порядок в списке; пустые ключи и значения в XML не пишутся. */
const routeTags: RouteTagRow[] = ROUTE_TAG_DEFAULTS.map((row) => ({ ...row }));
const tagInputs = new Map<RouteTagRow, { key: HTMLInputElement; value: HTMLInputElement }>();
/** Что сейчас показывают «Теги маршрута»: теги выбранного отношения или редактируемый черновик нового. */
let routeTagsViewState = '';
let selectedRouteTagRows: RouteTagRow[] = [];
let selectedRouteTagTargetId: number | null = null;
let selectedRouteTagBaseline: Record<string, string> = {};
let selectedRouteTagEditedBaseline: Record<string, string> | undefined;
/** route следует за режимом записи, пока тег не поправили руками. */
let routeTagAuto = true;
/** from/to следуют за первым и последним членом маршрута, пока их не поправили руками. */
let autoFromTag = true;
let autoToTag = true;

const ROUTE_FIELD_IDS: Record<string, string> = { ref: 'route-ref', from: 'route-from', to: 'route-to' };

function routeFieldInput(key: string): HTMLInputElement | null {
  const id = ROUTE_FIELD_IDS[key];
  return id ? (document.getElementById(id) as HTMLInputElement | null) : null;
}

function routeFieldValue(key: string): string {
  return routeFieldInput(key)?.value.trim() ?? '';
}

function routeTagRow(key: string): RouteTagRow | undefined {
  return routeTags.find((row) => row.key.trim() === key);
}

function routeTagValue(key: string): string {
  return routeTagRow(key)?.value.trim() ?? '';
}

function routeTagDefaultName(): string {
  return defaultRouteName({
    ref: routeTagValue('ref') || routeFieldValue('ref'),
    name: '',
    from: routeTagValue('from') || routeFieldValue('from'),
    to: routeTagValue('to') || routeFieldValue('to'),
    route: routeTagValue('route') || 'bus',
    operator: '',
    network: '',
    tags: { roundtrip: routeTagValue('roundtrip') },
  }, routeNameLanguage());
}

const ROUTE_TAG_HINTS: Record<string, string> = {
  name: '',
  ref: 'номер маршрута',
  operator: 'МУП «Метроэлектротранс»',
  network: 'city',
  service: 'city',
  interval: '10',
  colour: 'red',
  'colour:route_bulb': 'blue|yellow',
  wikidata: 'Q110315656',
  website: 'https://transport.mos.ru/…',
  source: 'Реестр маршрутов города Москвы',
  note: 'примечание',
  check_date: '2026-04-12',
  wheelchair: 'yes',
  air_conditioning: 'yes',
  bicycle: 'yes',
  fee: 'yes',
  covered: 'yes',
  'tram_class:length': '4;5',
  'charge:all-in-one': '90 RUB',
  'charge:troika': '75 RUB',
  'fine:ticketless': '5000 RUB',
  'payment:cash': 'no',
  'payment:cards': 'yes',
  'payment:troika': 'yes',
  'public_transport:version': '2',
};

function routeTagPlaceholder(key: string): string {
  if (key === 'name') return routeTagDefaultName();
  return ROUTE_TAG_HINTS[key] ?? '';
}

/** Теги для экспорта: пустые значения пропускаются, повтор ключа — последним значением. */
function routeTagsObject(): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const row of routeTags) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (!key || !value) continue;
    tags[key] = value;
  }
  return tags;
}

function setRouteTagValue(key: string, value: string): void {
  const row = routeTagRow(key);
  if (!row) {
    routeTags.push({ key, value });
    renderRouteTags();
    return;
  }
  row.value = value;
  const inputs = tagInputs.get(row);
  if (inputs && inputs.value.value !== value) inputs.value.value = value;
  refreshRouteTagPlaceholders();
}

function refreshRouteTagPlaceholders(): void {
  for (const [row, inputs] of tagInputs) {
    const placeholder = routeTagPlaceholder(row.key.trim());
    if (inputs.value.placeholder !== placeholder) inputs.value.placeholder = placeholder;
  }
}

function renderRouteTags(): void {
  const list = document.getElementById('route-tags');
  if (!list) return;
  list.textContent = '';
  tagInputs.clear();
  for (const row of routeTags) {
    const line = document.createElement('div');
    line.className = 'tag-row';

    const key = document.createElement('input');
    key.className = 'tag-key';
    key.value = row.key;
    key.placeholder = 'ключ';
    key.spellcheck = false;
    key.setAttribute('list', 'route-tag-keys');

    const value = document.createElement('input');
    value.className = 'tag-value';
    value.value = row.value;
    value.placeholder = routeTagPlaceholder(row.key.trim());
    value.spellcheck = false;

    key.title = row.key;
    value.title = row.value;
    key.addEventListener('input', () => {
      row.key = key.value;
      key.title = key.value;
      value.placeholder = routeTagPlaceholder(row.key.trim());
      if (row.key.trim() === 'route') routeTagAuto = false;
      const field = routeFieldInput(row.key.trim());
      if (field && row.value.trim() && field.value !== row.value) field.value = row.value;
      scheduleLocalDraftSave();
    });
    value.addEventListener('input', () => {
      row.value = value.value;
      value.title = value.value;
      const tagKey = row.key.trim();
      if (tagKey === 'route') routeTagAuto = false;
      if (tagKey === 'from') autoFromTag = false;
      if (tagKey === 'to') autoToTag = false;
      const field = routeFieldInput(tagKey);
      if (field && field.value !== row.value) field.value = row.value;
      refreshRouteTagPlaceholders();
      scheduleLocalDraftSave();
    });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'stop-remove';
    remove.textContent = '×';
    remove.title = 'Удалить тег';
    remove.addEventListener('click', () => {
      const index = routeTags.indexOf(row);
      if (index >= 0) routeTags.splice(index, 1);
      renderRouteTags();
    });

    applyLockedTagRow(line, key, value, remove, isLockedRouteTag(row));
    tagInputs.set(row, { key, value });
    line.append(key, value, remove);
    list.appendChild(line);
  }
}


function selectedRouteTagsFromRows(): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const row of selectedRouteTagRows) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (!key || !value) continue;
    tags[key] = value;
  }
  return tags;
}
function applySelectedRouteTagsLive(): void {
  if (selectedRouteTagTargetId === null) return;
  const relation = data.relations.get(selectedRouteTagTargetId);
  if (!relation) return;
  const tags = selectedRouteTagsFromRows();
  relation.tags = { ...tags };
  editedRelations.set(relation.id, { ...tags });
}
function initSelectedRouteTagEditor(relation: OsmRelation): void {
  selectedRouteTagTargetId = relation.id;
  selectedRouteTagBaseline = { ...relation.tags };
  selectedRouteTagEditedBaseline = editedRelations.has(relation.id) ? { ...editedRelations.get(relation.id)! } : undefined;
  selectedRouteTagRows = Object.entries(relation.tags).map(([key, value]) => ({ key, value }));
  renderSelectedRouteTagRows();
}
function renderSelectedRouteTagRows(): void {
  const list = document.getElementById('route-tags');
  if (!list) return;
  list.textContent = '';
  for (const row of selectedRouteTagRows) {
    const line = document.createElement('div');
    line.className = 'tag-row';
    const key = document.createElement('input');
    key.className = 'tag-key';
    key.value = row.key;
    key.placeholder = 'ключ';
    key.spellcheck = false;
    key.setAttribute('list', 'route-tag-keys');
    key.title = row.key;
    const value = document.createElement('input');
    value.className = 'tag-value';
    value.value = row.value;
    value.placeholder = routeTagPlaceholder(row.key.trim());
    value.spellcheck = false;
    value.title = row.value;
    key.addEventListener('input', () => {
      row.key = key.value;
      key.title = key.value;
      value.placeholder = routeTagPlaceholder(row.key.trim());
      applySelectedRouteTagsLive();
      scheduleLocalDraftSave();
    });
    key.addEventListener('change', () => commitSelectedRouteTagEdit(row.key.trim() || 'ключ'));
    value.addEventListener('input', () => {
      row.value = value.value;
      value.title = value.value;
      applySelectedRouteTagsLive();
      scheduleLocalDraftSave();
    });
    value.addEventListener('change', () => commitSelectedRouteTagEdit(row.key.trim() || 'значение'));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'stop-remove';
    remove.textContent = '×';
    remove.title = 'Удалить тег';
    remove.addEventListener('click', () => {
      const index = selectedRouteTagRows.indexOf(row);
      if (index >= 0) selectedRouteTagRows.splice(index, 1);
      applySelectedRouteTagsLive();
      commitSelectedRouteTagEdit(row.key.trim() || 'значение');
      renderSelectedRouteTagRows();
      updateRoutePanel();
    });
    applyLockedTagRow(line, key, value, remove, isLockedRouteTag(row));
    line.append(key, value, remove);
    list.appendChild(line);
  }
}
function commitSelectedRouteTagEdit(field: string): void {
  if (selectedRouteTagTargetId === null) return;
  const id = selectedRouteTagTargetId;
  const relation = data.relations.get(id);
  if (!relation) return;
  const afterTags = { ...relation.tags };
  const beforeTags = { ...selectedRouteTagBaseline };
  if (sameTags(beforeTags, afterTags)) return;
  const beforeEdited = selectedRouteTagEditedBaseline ? { ...selectedRouteTagEditedBaseline } : undefined;
  const afterEdited = editedRelations.has(id) ? { ...editedRelations.get(id)! } : undefined;
  selectedRouteTagBaseline = afterTags;
  selectedRouteTagEditedBaseline = afterEdited;
  const applyState = (tags: Record<string, string>, edited: Record<string, string> | undefined): void => {
    const rel = data.relations.get(id);
    if (rel) rel.tags = { ...tags };
    if (edited) editedRelations.set(id, { ...edited });
    else editedRelations.delete(id);
    selectedRouteTagTargetId = null;
  };
  pushHistory('тег ' + field + ' у маршрута #' + id, () => {
    applyState(beforeTags, beforeEdited);
  }, () => {
    applyState(afterTags, afterEdited);
  });
  render();
  updateRoutePanel();
}
function addSelectedRouteTag(): void {
  selectedRouteTagRows.push({ key: '', value: '' });
  renderSelectedRouteTagRows();
  const inputs = document.querySelectorAll<HTMLInputElement>('#route-tags .tag-key');
  inputs[inputs.length - 1]?.focus();
}

/** Если выбран маршрут и черновика нет — показываем редактируемые теги его отношения. */
function syncRouteTagsView(force = false): void {
  const selected = selectedGroup();
  const hasDraft = !!draft && (draft.ways.length > 0 || draft.stops.length > 0);
  const selectedMode = !!selected && !hasDraft && !driving;
  const state = selectedMode ? 'sel:' + selected!.relation.id : 'edit';
  const list = document.getElementById('route-tags');
  const addBtn = document.getElementById('route-tag-add') as HTMLButtonElement | null;
  if (!list) return;
  if (selectedMode) {
    routeTagsViewState = state;
    addBtn?.classList.remove('hidden');
    if (force || selectedRouteTagTargetId !== selected!.relation.id) {
      initSelectedRouteTagEditor(selected!.relation);
    }
    return;
  }
  if (!force && state === routeTagsViewState) return;
  routeTagsViewState = state;
  selectedRouteTagTargetId = null;
  selectedRouteTagRows = [];
  addBtn?.classList.remove('hidden');
  renderRouteTags();
}
function addRouteTag(): void {
  const row: RouteTagRow = { key: '', value: '' };
  routeTags.push(row);
  renderRouteTags();
  tagInputs.get(row)?.key.focus();
}

/** Перед записью подтягиваем поля «Вождение» и режим, не затирая ручные правки тегов. */
function prepareRouteTags(mode: GraphMode): void {
  setRouteTagValue('ref', routeFieldValue('ref'));
  setRouteTagValue('from', routeFieldValue('from'));
  setRouteTagValue('to', routeFieldValue('to'));
  if (routeTagAuto) setRouteTagValue('route', mode === 'rail' ? 'tram' : 'bus');
  refreshRouteTagPlaceholders();
}

/** Подставляет значение в поле «Вождение» и в тег, не включая ручной ввод. */
function applyAutoRouteField(key: 'from' | 'to', value: string): void {
  const field = routeFieldInput(key);
  if (field && field.value !== value) field.value = value;
  setRouteTagValue(key, value);
}

/** Актуальное имя члена маршрута: с учётом правки тегов name/ref остановки или платформы. */
function liveDraftMemberLabel(member: RouteStop): string {
  if (member.created) {
    return member.created.tags?.name?.trim() || member.created.name || member.label;
  }
  const role = member.role ?? 'stop';
  if (role === 'platform') {
    const ref = member.platform ?? { type: 'node' as const, id: member.stopId };
    if (ref.id < 0) {
      const cp = createdPlatforms.find((item) => item.tempId === ref.id);
      if (cp) return cp.tags?.name?.trim() || cp.name || member.label;
    }
    const tags = ref.type === 'node'
      ? (editedNodes.get(ref.id) ?? data.nodes.get(ref.id)?.tags)
      : (editedWays.get(ref.id) ?? data.ways.get(ref.id)?.tags);
    return tags?.name?.trim() || tags?.ref?.trim() || member.label;
  }
  if (member.stopId < 0) {
    const cs = createdStops.find((item) => item.tempId === member.stopId);
    if (cs) return cs.tags?.name?.trim() || cs.name || member.label;
  }
  const tags = editedNodes.get(member.stopId) ?? data.nodes.get(member.stopId)?.tags;
  return tags?.name?.trim() || tags?.ref?.trim() || member.label;
}

/** from/to по первому и последнему члену маршрута, если их не вводили руками. */
function updateAutoRouteTags(): void {
  if (!draft) return;
  if (draft.stops.length === 0) {
    if (autoFromTag) applyAutoRouteField('from', '');
    if (autoToTag) applyAutoRouteField('to', '');
    return;
  }
  if (autoFromTag) applyAutoRouteField('from', liveDraftMemberLabel(draft.stops[0]));
  if (autoToTag) applyAutoRouteField('to', liveDraftMemberLabel(draft.stops[draft.stops.length - 1]));
}

function routeExportMeta(mode: GraphMode): RouteMeta {
  return {
    ref: routeFieldValue('ref'),
    name: '',
    from: routeFieldValue('from'),
    to: routeFieldValue('to'),
    route: routeTagValue('route') || (mode === 'rail' ? 'tram' : 'bus'),
    operator: '',
    network: '',
    nameLanguage: routeNameLanguage(),
    tags: routeTagsObject(),
  };
}

const splitLoader: RelationLoader = {
  wayRelations: async (wayId) => [...(await fetchWayRelations(wayId)).relations.values()],
  relationFull: (id) => fetchRelationFull(id),
};

/**
 * Где way из черновика придётся резать: старт/финиш в середине way, а также
 * любые way, от которых маршрут использует только часть (вход/выход на
 * промежуточной вершине или поворот на другую дорогу).
 */
function nearestDraftStopCutNode(point: LonLat): SplitRequest['cutNode'] {
  if (!draft) return undefined;
  let best: SplitRequest['cutNode'] = undefined;
  // Только если остановка реально стоит на линии way; иначе режем way в проекции новым узлом,
  // чтобы не изгибать дорогу к остановке, стоящей в стороне.
  let bestDist = 0.5;
  for (const member of draft.stops) {
    if ((member.role ?? 'stop') === 'platform') continue;
    let id: number;
    let lon: number;
    let lat: number;
    let version = 0;
    let tags: Record<string, string> = {};
    if (member.created) {
      id = member.created.tempId;
      lon = member.created.lon;
      lat = member.created.lat;
      tags = member.created.tags ?? defaultStopTags(member.created);
    } else {
      const created = createdStops.find((item) => item.tempId === member.stopId);
      const node = data.nodes.get(member.stopId);
      if (created) {
        id = created.tempId;
        lon = created.lon;
        lat = created.lat;
        tags = created.tags ?? defaultStopTags(created);
      } else if (node) {
        id = node.id;
        lon = node.lon;
        lat = node.lat;
        version = node.version;
        tags = node.tags;
      } else continue;
    }
    const dist = distanceMeters(point, [lon, lat]);
    if (dist <= bestDist) {
      bestDist = dist;
      best = { id, lon, lat, version, tags: { ...tags } };
    }
  }
  return best;
}

function splitRequestsForDraft(next: RouteDraft): SplitRequest[] {
  const requests: SplitRequest[] = [];
  if (next.path.length === 0 || next.ways.length === 0) return requests;
  const addRequest = (wayId: number, point: LonLat, end: SplitRequest['end']): void => {
    if (requests.some((req) => req.wayId === wayId && distanceMeters(req.point, point) < 0.75)) return;
    const cutNode = nearestDraftStopCutNode(point);
    requests.push({ wayId, point, end, ...(cutNode ? { cutNode } : {}) });
  };
  const startWay = data.ways.get(next.ways[0]);
  const startPoint = next.path[0];
  const startProjection = startWay ? cutNeeded(startWay, data, startPoint) : null;
  if (startWay && startProjection) {
    addRequest(startWay.id, startPoint, 'start');
  }
  const finishWay = data.ways.get(next.ways[next.ways.length - 1]);
  const finishPoint = next.path[next.path.length - 1];
  const finishProjection = finishWay ? cutNeeded(finishWay, data, finishPoint) : null;
  if (finishWay && finishProjection) {
    addRequest(finishWay.id, finishPoint, 'finish');
  }

  // Какие вершины каждого way реально пройдены записанным путём: сопоставляем
  // отрезки пути с последовательными узлами way (в любом направлении).
  const usedNodes = new Map<number, Set<number>>();
  const markUsed = (wayId: number, indices: number[]): void => {
    let set = usedNodes.get(wayId);
    if (!set) { set = new Set<number>(); usedNodes.set(wayId, set); }
    for (const index of indices) set.add(index);
  };
  // Пройденные рёбра way (между node[k] и node[k+1]) — нужны, чтобы резать way и при
  // разрывном использовании (свернули с улицы и вернулись на неё в другом месте).
  const usedEdges = new Map<number, Set<number>>();
  const markEdge = (wayId: number, edgeIndex: number): void => {
    let set = usedEdges.get(wayId);
    if (!set) { set = new Set<number>(); usedEdges.set(wayId, set); }
    set.add(edgeIndex);
  };
  // Если старт/финиш в середине сегмента way — отмечаем только ту вершину,
  // к которой реально едем (а не оба конца сегмента, иначе лишний разрез).
  const markPartialVertex = (way: OsmWay, point: LonLat, neighbor: LonLat | null): void => {
    if (!neighbor) return;
    const nodeAt = (id: number): OsmNode | undefined => data.nodes.get(id);
    // Если точка старта/финиша совпадает с вершиной way — её покроют обычные сегменты.
    for (const id of way.nodes) {
      const node = nodeAt(id);
      if (node && distanceMeters(point, [node.lon, node.lat]) <= 1.0) return;
    }
    let bestIndex = -1;
    let bestDist = 1.5;
    for (let i = 0; i < way.nodes.length; i++) {
      const node = nodeAt(way.nodes[i]);
      if (!node) continue;
      const d = distanceMeters(neighbor, [node.lon, node.lat]);
      if (d <= bestDist) { bestDist = d; bestIndex = i; }
    }
    if (bestIndex >= 0) markUsed(way.id, [bestIndex]);
  };
  if (startWay && startProjection) {
    let neighbor: LonLat | null = null;
    for (let i = 1; i < next.path.length; i++) {
      if (distanceMeters(startPoint, next.path[i]) > 0.5) { neighbor = next.path[i]; break; }
    }
    markPartialVertex(startWay, startPoint, neighbor);
  }
  if (finishWay && finishProjection) {
    let neighbor: LonLat | null = null;
    for (let i = next.path.length - 2; i >= 0; i--) {
      if (distanceMeters(finishPoint, next.path[i]) > 0.5) { neighbor = next.path[i]; break; }
    }
    markPartialVertex(finishWay, finishPoint, neighbor);
  }
  for (const wayId of next.ways) {
    const way = data.ways.get(wayId);
    if (!way || way.nodes.length < 3) continue;
    const coords = way.nodes.map((id) => {
      const node = data.nodes.get(id);
      return node ? [node.lon, node.lat] as LonLat : null;
    });
    let used = usedNodes.get(wayId);
    for (let i = 1; i < next.path.length; i++) {
      const a = next.path[i - 1];
      const b = next.path[i];
      for (let k = 1; k < coords.length; k++) {
        const c0 = coords[k - 1];
        const c1 = coords[k];
        if (!c0 || !c1) continue;
        const forward = distanceMeters(a, c0) <= 1.0 && distanceMeters(b, c1) <= 1.0;
        const backward = distanceMeters(a, c1) <= 1.0 && distanceMeters(b, c0) <= 1.0;
        if (!forward && !backward) continue;
        if (!used) { used = new Set<number>(); usedNodes.set(wayId, used); }
        used.add(k - 1);
        used.add(k);
        markEdge(wayId, k - 1);
      }
    }
  }
  for (const [wayId, used] of usedNodes) {
    const way = data.ways.get(wayId);
    if (!way || used.size === 0) continue;
    const min = Math.min(...used);
    const max = Math.max(...used);
    const last = way.nodes.length - 1;
    const cutAt = (index: number): void => {
      const node = data.nodes.get(way.nodes[index]);
      if (node) addRequest(wayId, [node.lon, node.lat], 'way');
    };
    const nodeDist = (index: number, point: LonLat | null): number => {
      if (!point) return Infinity;
      const node = data.nodes.get(way.nodes[index]);
      return node ? distanceMeters(point, [node.lon, node.lat]) : Infinity;
    };
    // На стартовом/финишном way не режем ту границу, где уже стоит старт/финиш,
    // но если с этого way свернули/вышли на нём посреди него — вторую границу режем.
    let skipIndex: number | null = null;
    if (wayId === startWay?.id && startPoint) {
      skipIndex = nodeDist(min, startPoint) <= nodeDist(max, startPoint) ? min : max;
    }
    if (wayId === finishWay?.id && finishPoint) {
      const finishSkip = nodeDist(min, finishPoint) <= nodeDist(max, finishPoint) ? min : max;
      if (skipIndex === null || finishSkip === skipIndex) skipIndex = finishSkip;
    }
    if (min > 0 && min < last && min !== skipIndex) cutAt(min);
    if (max > 0 && max < last && max !== skipIndex) cutAt(max);
    // Дополнительно режем на каждой границе «ребро пройдено / не пройдено»: так из
    // way вырезаются все непроеханные куски, даже если на неё возвращались несколько раз.
    const edges = usedEdges.get(wayId);
    if (edges && edges.size > 0) {
      for (let k = 1; k < way.nodes.length - 1; k++) {
        const prevUsed = edges.has(k - 1);
        const nextUsed = edges.has(k);
        if (prevUsed === nextUsed) continue;
        if (k === skipIndex) continue;
        cutAt(k);
      }
    }
  }
  return requests;
}

/** Посчитать резку; null — резать нечего, строка — понятная ошибка. */
async function prepareSplit(): Promise<SplitPlan | string | null> {
  if (!draft || draft.ways.length === 0) return null;
  if (alignNewRouteToStops(draft)) {
    updateDraftLine(draft.path);
    refreshDraftStops();
  }
  const requests = splitRequestsForDraft(draft);
  if (requests.length === 0) return null;
  setDriveStatus('Проверяем отношения, где состоит way…');
  const plan = await buildSplitPlan(requests, data, splitLoader);
  if (isSplitFailure(plan)) return plan.error;
  if (plan.cuts.length === 0) return null;
  return plan;
}

let splitModalResolve: ((ok: boolean) => void) | null = null;

function closeSplitModal(ok: boolean): void {
  document.getElementById('split-modal')?.classList.add('hidden');
  const resolve = splitModalResolve;
  splitModalResolve = null;
  resolve?.(ok);
}

function roleLabel(role: string): string {
  return role ? '«' + role + '»' : 'без роли';
}

function splitRelationRow(relation: AffectedRelation): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'split-row';
  const type = document.createElement('b');
  type.textContent = relation.type;
  row.appendChild(type);
  const name = relation.name ? ' «' + relation.name + '»' : '';
  const roles = relation.roles.map(roleLabel).join(', ');
  row.appendChild(document.createTextNode(' #' + relation.id + name + ' · way: ' + roles
    + (relation.loaded ? ' · догружено из OSM' : '')));
  return row;
}

/** Подтверждение резки: свой overlay, без window.confirm. */
function askSplitConfirm(plan: SplitPlan): Promise<boolean> {
  const modal = document.getElementById('split-modal') as HTMLDivElement | null;
  const text = document.getElementById('split-modal-text') as HTMLParagraphElement | null;
  const list = document.getElementById('split-modal-list') as HTMLDivElement | null;
  if (!modal || !text || !list) return Promise.resolve(true);
  const wayList = [...new Set(plan.cuts.map((cut) => cut.originalWayId))].join(', ');
  text.textContent = 'Маршрут использует только часть way ' + wayList + '. '
    + 'Чтобы маршрут был связным, при экспорте way будет разрезан (теги сохранятся), '
    + 'а отношения, где он состоит членом, — переписаны на получившиеся куски. '
    + 'Затронуто отношений: ' + plan.affected.length + '.';
  list.textContent = '';
  if (plan.affected.length === 0) {
    const row = document.createElement('div');
    row.className = 'split-row muted';
    row.textContent = 'Этот way не входит ни в одно отношение — переписывать нечего.';
    list.appendChild(row);
  }
  for (const relation of plan.affected) list.appendChild(splitRelationRow(relation));
  for (const warning of plan.warnings) {
    const row = document.createElement('div');
    row.className = 'split-row muted';
    row.textContent = '⚠ ' + warning;
    list.appendChild(row);
  }
  modal.classList.remove('hidden');
  (document.getElementById('split-modal-ok') as HTMLButtonElement | null)?.focus();
  return new Promise((resolve) => { splitModalResolve = resolve; });
}

let splitProbe = 0;

function showSplitNotice(text: string, error = false): void {
  const el = document.getElementById('split-warning');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('info', !error);
  el.classList.remove('hidden');
}

function hideSplitNotice(): void {
  const el = document.getElementById('split-warning');
  if (!el) return;
  el.classList.add('hidden');
  el.textContent = '';
}

/** «Старт/финиш в середине way — при экспорте будет разрезано, затронуто N отношений». */
function updateSplitWarning(): void {
  if (!draft || draft.ways.length === 0) {
    hideSplitNotice();
    return;
  }
  const requests = splitRequestsForDraft(draft);
  if (requests.length === 0) {
    hideSplitNotice();
    return;
  }
  const wayCount = new Set(requests.map((request) => request.wayId)).size;
  const base = '⚠ Маршрут использует только часть way (' + wayCount + ') — при экспорте будет разрезано';
  showSplitNotice(base);
  const seq = ++splitProbe;
  void (async () => {
    try {
      const plan = await buildSplitPlan(requests, data, splitLoader);
      if (seq !== splitProbe) return;
      if (isSplitFailure(plan)) {
        showSplitNotice('⚠ Резка невозможна: ' + plan.error, true);
        return;
      }
      showSplitNotice(base + (plan.affected.length > 0
        ? ', затронуто отношений: ' + plan.affected.length
        : '; этот way не входит в отношения'));
    } catch (error) {
      if (seq !== splitProbe) return;
      showSplitNotice(base + ' (отношения проверить не удалось: '
        + (error instanceof Error ? error.message : String(error)) + ')');
    }
  })();
}

let exporting = false;

async function collectChangesXml(options?: { assumeSplitConfirmed?: boolean }): Promise<string | null> {
  const parts: string[] = [];
  const hasStopChanges = createdStops.length + createdPlatforms.length
    + movedStops.size + deletedStops.size + newAreas.length
    + editedNodes.size + editedWays.size + editedRelations.size + addedAreaStops.size
    + createdRoadNodes.length + editedWayNodes.size + deletedRoadNodes.size + deletedRelations.size > 0;
  // Новый маршрут без дорог загружать/экспортировать нельзя: сначала убеждаемся,
  // что все way черновика есть в data (догружаем недостающие из OSM API после перезагрузки).
  if (draft) {
    if (draft.ways.length === 0 && (draft.stops.length > 0 || draft.path.length > 1)) {
      const msg = 'В черновике нет дорог (way) — маршрут без дорог создать нельзя. Прокатитесь по маршруту заново или удалите черновик.';
      setStatus(msg, 'error');
      setDriveStatus(msg);
      return null;
    }
    if (draft.ways.length > 0) {
      const waysReady = await ensureDraftRouteGeometryLoaded();
      if (!waysReady) {
        const missing = draft.ways.filter((id) => !data.ways.has(id));
        const sample = missing.slice(0, 8).map((id) => 'way ' + id).join(', ') + (missing.length > 8 ? ' …' : '');
        const msg = 'Не удалось загрузить дороги черновика (' + sample + ') — экспорт и загрузка остановлены, '
          + 'чтобы не создать маршрут без дорог. Проверьте интернет/область карты и повторите.';
        setStatus(msg, 'error');
        setDriveStatus(msg);
        return null;
      }
    }
  }
  let split: SplitPlan | null = null;
  if (draft && draft.ways.length > 0) {
    const prepared = await prepareSplit();
    if (typeof prepared === 'string') {
      setDriveStatus('Резка невозможна: ' + prepared);
      showSplitNotice('⚠ Резка невозможна: ' + prepared, true);
      return null;
    }
    split = prepared;
    if (split && !options?.assumeSplitConfirmed && !(await askSplitConfirm(split))) {
      setDriveStatus('Экспорт отменён: way не разрезан');
      return null;
    }
  }
  const routeData = split ? split.data : data;
  // Часть с остановками должна собираться уже по данным после резки: иначе
  // вставка узла остановки в исходный way (buildStopsOsm) даст полную версию way
  // без обрезанного хвоста, и mergeOsm (первый дубль побеждает) перекроет
  // правильный разрезанный way из buildRouteOsm.
  if (hasStopChanges) {
    const areas: StopAreaDraft[] = newAreas.map(stopAreaWithTags);
    for (const stop of createdStops) {
      if (stop.platform && stop.areaId) {
        areas.push({
          id: stop.areaId,
          name: stop.name,
          stopId: stop.tempId,
          platformType: 'node',
          platformId: stop.platform.tempId,
          tags: createdAreaTags.get(stop.areaId) ?? areaTagsFromSources(stop.name, stop.tags, stop.platform.tags),
        });
      }
    }
    const moved = [...movedStops].map(([id, point]) => ({ id, lat: point.lat, lon: point.lon }));
    parts.push(buildStopsOsm({
      created: createdStops,
      platforms: createdPlatforms.map((platform) => ({
        tempId: platform.tempId,
        lon: platform.lon,
        lat: platform.lat,
        name: platform.name,
        mode: platform.mode,
        tags: platform.tags,
      })),
      areas,
      moved,
      deleted: [...deletedStops],
      editedNodes,
      editedWays,
      editedRelations,
      areaAddedStops: addedAreaStops,
      createdRoadNodes: createdRoadNodes.filter((node) => data.nodes.has(node.id)),
      deletedRoadNodes: [...deletedRoadNodes],
      editedWayNodes,
      deletedRelations: [...deletedRelations],
    }, routeData));
  }
  if (draft && draft.ways.length > 0) {
    const routeDraft = split ? replaceDraftWays(draft, split) : draft;
    let extraWays: number[] | undefined;
    if (split) {
      const used = new Set(routeDraft.ways);
      extraWays = [];
      for (const pieces of split.replacements.values()) {
        for (const id of pieces) if (!used.has(id)) extraWays.push(id);
      }
    }
    const missingAfterSplit = routeDraft.ways.filter((id) => !routeData.ways.has(id));
    if (missingAfterSplit.length > 0) {
      const msg = 'В черновике не хватает дорог (' + missingAfterSplit.slice(0, 8).map((id) => 'way ' + id).join(', ')
        + ') — экспорт и загрузка остановлены, чтобы не создать маршрут без дорог.';
      setStatus(msg, 'error');
      setDriveStatus(msg);
      return null;
    }
    parts.push(buildRouteOsm(routeDraft, routeData, routeExportMeta(draft.mode), extraWays, {
      refined: rptEnabled,
      modifiedWayIds: split ? split.replacements.keys() : undefined,
    }));
  }
  if (split) {
    const relationXml = buildSplitOsm(split);
    if (relationXml) parts.push(relationXml);
  }
  if (createdXmas.length > 0) parts.push(buildCreatedNodesOsm(createdXmas));
  // Выключенные маршруты ставим ДО pending-частей изменённых маршрутов: если маршрут
  // одновременно изменён и выключен, в mergeOsm побеждает отношение с disused:-префиксом
  // (type → disused:type, route → disused:route, route_master → disused:route_master),
  // а way/узлы из pending-части всё равно попадут в экспорт.
  if (disabledRoutes.size > 0) {
    const allGroups = groupRoutes(routeRelations());
    const relations: OsmRelation[] = [];
    for (const id of disabledRoutes) {
      const group = allGroups.find((item) => item.relation.id === id);
      if (!group) continue;
      await ensureFullRelation(group.key);
      const relation = data.relations.get(id);
      if (relation) relations.push(relation);
    }
    const disabledXml = buildDisabledRoutesOsm(relations);
    if (disabledXml) parts.push(disabledXml);
  }
  for (const xml of pendingModifiedRouteXmlParts) parts.push(xml);
  for (const xml of importedOsmParts) parts.push(xml);
  // Черновики мастеров: новые route_master и добавление маршрутов в существующие.
  if (pendingMasterCreates.length > 0 || pendingMasterJoins.size > 0 || pendingMasterRemovals.size > 0) {
    const creates = pendingMasterCreates
      .filter((create) => create.routeIds.length > 0)
      .map((create) => ({
        tempId: create.tempId,
        routeMaster: create.routeMaster,
        ref: create.ref,
        name: create.name,
        routeIds: create.routeIds.slice(),
      }));
    const updateIds = new Set<number>([...pendingMasterJoins.keys(), ...pendingMasterRemovals.keys()]);
    const updates: Array<{ relation: OsmRelation; addRouteIds: number[]; removeRouteIds: number[] }> = [];
    for (const mid of updateIds) {
      const relation = masterRelations.get(mid) ?? data.relations.get(mid);
      if (!relation || !isRouteMaster(relation)) continue;
      const adds = pendingMasterJoins.get(mid) ?? new Set<number>();
      const removes = pendingMasterRemovals.get(mid) ?? new Set<number>();
      const memberIds = new Set(relation.members.filter((member) => member.type === 'relation').map((member) => member.ref));
      const addRouteIds = [...adds].filter((id) => !memberIds.has(id) && !removes.has(id));
      const removeRouteIds = [...removes].filter((id) => memberIds.has(id) && !adds.has(id));
      if (addRouteIds.length > 0 || removeRouteIds.length > 0) updates.push({ relation, addRouteIds, removeRouteIds });
    }
    const masterXml = buildMastersOsm(creates, updates);
    if (masterXml) parts.push(masterXml);
  }
  if (parts.length === 0) {
    setDriveStatus('Нечего экспортировать');
    return null;
  }
  if (split) setDriveStatus('Way разрезан при подготовке экспорта');
  return mergeOsm(parts);
}

async function exportAll(): Promise<void> {
  if (exporting) return;
  exporting = true;
  try {
    const xml = await collectChangesXml();
    if (!xml) return;
    downloadOsm(xml, 'changes.osm');
    setDriveStatus('Экспортировано: changes.osm');
  } finally {
    exporting = false;
  }
}

/** Применить загруженный в OSM osmChange к локальным данным (с учётом new_id/new_version из diffResult). */
interface UploadEffects {
  nodes: Set<number>;
  ways: Set<number>;
  relations: Set<number>;
  createdRelations: Set<number>;
  deletedNodes: Set<number>;
  deletedWays: Set<number>;
  deletedRelations: Set<number>;
}
function applyUploadedOsmChange(osmChangeXml: string, diffResultXml: string): UploadEffects {
  const diff = parseOsmDiffResult(diffResultXml);
  const doc = new DOMParser().parseFromString(osmChangeXml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) throw new Error('OSM вернул некорректный osmChange');
  const effects: UploadEffects = {
    nodes: new Set(), ways: new Set(), relations: new Set(),
    createdRelations: new Set(), deletedNodes: new Set(), deletedWays: new Set(), deletedRelations: new Set(),
  };
  const createdIds: Record<'node' | 'way' | 'relation', Map<number, number>> = {
    node: new Map(), way: new Map(), relation: new Map(),
  };
  const tagsOf = (el: Element): Record<string, string> => {
    const tags: Record<string, string> = {};
    for (const child of Array.from(el.children)) {
      if (child.tagName !== 'tag') continue;
      const k = child.getAttribute('k');
      const v = child.getAttribute('v');
      if (k !== null && v !== null) tags[k] = v;
    }
    return tags;
  };
  const createdEls = Array.from(doc.querySelectorAll('create > node, create > way, create > relation'));
  for (const el of createdEls) {
    const type = el.tagName as 'node' | 'way' | 'relation';
    const oldId = Number(el.getAttribute('id'));
    if (!Number.isFinite(oldId)) continue;
    const entry = diff.get(type + ':' + oldId);
    if (entry) createdIds[type].set(oldId, entry.newId);
  }
  const resolveId = (type: 'node' | 'way' | 'relation', id: number): number => createdIds[type].get(id) ?? id;
  const versionOf = (el: Element, type: 'node' | 'way' | 'relation', oldId: number, isCreate: boolean): number => {
    const entry = diff.get(type + ':' + oldId);
    if (entry && entry.newVersion > 0) return entry.newVersion;
    const raw = Number(el.getAttribute('version') ?? '0');
    const version = Number.isFinite(raw) ? raw : 0;
    return isCreate ? (version > 0 ? version : 1) : version + 1;
  };
  const applyElement = (el: Element, isCreate: boolean): void => {
    const type = el.tagName;
    if (type !== 'node' && type !== 'way' && type !== 'relation') return;
    const oldId = Number(el.getAttribute('id'));
    if (!Number.isFinite(oldId)) return;
    const id = isCreate ? resolveId(type, oldId) : oldId;
    if (type === 'node') effects.nodes.add(id);
    else if (type === 'way') effects.ways.add(id);
    else {
      effects.relations.add(id);
      if (isCreate) effects.createdRelations.add(id);
    }
    if (type === 'node') {
      const node: OsmNode = {
        type: 'node',
        id,
        version: versionOf(el, 'node', oldId, isCreate),
        lon: Number(el.getAttribute('lon')),
        lat: Number(el.getAttribute('lat')),
        tags: tagsOf(el),
      };
      if (Number.isFinite(node.lon) && Number.isFinite(node.lat)) data.nodes.set(id, node);
    } else if (type === 'way') {
      const nodes: number[] = [];
      for (const child of Array.from(el.children)) {
        if (child.tagName !== 'nd') continue;
        const ref = Number(child.getAttribute('ref'));
        if (Number.isFinite(ref)) nodes.push(resolveId('node', ref));
      }
      const way: OsmWay = {
        type: 'way',
        id,
        version: versionOf(el, 'way', oldId, isCreate),
        nodes,
        tags: tagsOf(el),
      };
      data.ways.set(id, way);
    } else {
      const members: OsmMember[] = [];
      for (const child of Array.from(el.children)) {
        if (child.tagName !== 'member') continue;
        const memberType = child.getAttribute('type');
        const ref = Number(child.getAttribute('ref'));
        if ((memberType === 'node' || memberType === 'way' || memberType === 'relation') && Number.isFinite(ref)) {
          members.push({ type: memberType, ref: resolveId(memberType, ref), role: child.getAttribute('role') ?? '' });
        }
      }
      const relation: OsmRelation = {
        type: 'relation',
        id,
        version: versionOf(el, 'relation', oldId, isCreate),
        members,
        tags: tagsOf(el),
      };
      data.relations.set(id, relation);
    }
  };
  for (const el of createdEls) applyElement(el, true);
  for (const el of Array.from(doc.querySelectorAll('modify > node, modify > way, modify > relation'))) applyElement(el, false);
  for (const el of Array.from(doc.querySelectorAll('delete > node, delete > way, delete > relation'))) {
    const type = el.tagName;
    const id = Number(el.getAttribute('id'));
    if (!Number.isFinite(id)) continue;
    if (type === 'node') { data.nodes.delete(id); effects.deletedNodes.add(id); effects.nodes.add(id); }
    else if (type === 'way') { data.ways.delete(id); effects.deletedWays.add(id); effects.ways.add(id); }
    else if (type === 'relation') { data.relations.delete(id); effects.deletedRelations.add(id); effects.relations.add(id); }
  }
  // Временные отрицательные id после создания заменяем на настоящие — старые «теневые» записи убираем.
  for (const [oldId, newId] of createdIds.node) if (oldId < 0 && oldId !== newId) data.nodes.delete(oldId);
  for (const [oldId, newId] of createdIds.way) if (oldId < 0 && oldId !== newId) data.ways.delete(oldId);
  for (const [oldId, newId] of createdIds.relation) if (oldId < 0 && oldId !== newId) data.relations.delete(oldId);
  routeIds = [...data.relations.values()]
    .filter((relation) => relation.tags.type === 'route' && routeMode(relation) !== null)
    .map((relation) => relation.id);
  return effects;
}

/** Обновить/пересобрать только затронутые загрузкой записи fullCache, не теряя остальные маршруты. */
function refreshFullCacheAfterUpload(effects: UploadEffects): void {
  const updateCached = (cached: OsmData): void => {
    for (const id of effects.nodes) {
      if (!cached.nodes.has(id)) continue;
      const node = data.nodes.get(id);
      if (node) cached.nodes.set(id, node); else cached.nodes.delete(id);
    }
    for (const id of effects.ways) {
      if (!cached.ways.has(id)) continue;
      const way = data.ways.get(id);
      if (way) cached.ways.set(id, way); else cached.ways.delete(id);
    }
    for (const id of effects.relations) {
      if (!cached.relations.has(id)) continue;
      const rel = data.relations.get(id);
      if (rel) cached.relations.set(id, rel); else cached.relations.delete(id);
    }
    // Добавляем в кэш свежие недостающие узлы/way/отношения (например, вставленный
    // stop_position или разрезанный way, общие с другими маршрутами).
    const addNode = (id: number): void => {
      if (cached.nodes.has(id)) return;
      const node = data.nodes.get(id);
      if (node) cached.nodes.set(id, node);
    };
    const addWay = (id: number): void => {
      const way = data.ways.get(id);
      if (!way) return;
      cached.ways.set(way.id, way);
      for (const nid of way.nodes) addNode(nid);
    };
    const seenRel = new Set<number>();
    const addRel = (id: number): void => {
      if (seenRel.has(id)) return;
      seenRel.add(id);
      const rel = data.relations.get(id);
      if (!rel) return;
      cached.relations.set(rel.id, rel);
      for (const mem of rel.members) {
        if (mem.type === 'node') addNode(mem.ref);
        else if (mem.type === 'way') addWay(mem.ref);
        else addRel(mem.ref);
      }
    };
    for (const rel of [...cached.relations.values()]) addRel(rel.id);
    for (const way of [...cached.ways.values()]) for (const nid of way.nodes) addNode(nid);
  };
  for (const cached of fullCache.values()) updateCached(cached);
  const rebuild = new Set<number>();
  for (const id of effects.relations) {
    if (fullCache.has(id) || effects.createdRelations.has(id)) rebuild.add(id);
  }
  for (const id of rebuild) {
    const rel = data.relations.get(id);
    if (!rel) { fullCache.delete(id); fullRelations.delete(id); continue; }
    const isRouteLike = rel.tags.type === 'route' || rel.tags.type === 'route_master';
    if (!fullCache.has(id) && !isRouteLike) continue;
    const cached: OsmData = { nodes: new Map(), ways: new Map(), relations: new Map() };
    const seenRel = new Set<number>();
    const addRel = (r: OsmRelation): void => {
      if (seenRel.has(r.id)) return;
      seenRel.add(r.id);
      cached.relations.set(r.id, r);
      for (const mem of r.members) {
        if (mem.type === 'node') {
          const node = data.nodes.get(mem.ref);
          if (node) cached.nodes.set(node.id, node);
        } else if (mem.type === 'way') {
          const way = data.ways.get(mem.ref);
          if (way) {
            cached.ways.set(way.id, way);
            for (const nid of way.nodes) {
              const node = data.nodes.get(nid);
              if (node) cached.nodes.set(node.id, node);
            }
          }
        } else {
          const child = data.relations.get(mem.ref);
          if (child) addRel(child);
        }
      }
    };
    addRel(rel);
    fullCache.set(id, cached);
    fullRelations.add(id);
  }
  for (const id of effects.deletedRelations) {
    fullCache.delete(id);
    fullRelations.delete(id);
  }
}

/** После успешной загрузки в OSM сбрасываем черновики и кэши, чтобы не загрузить те же правки повторно и не ждать F5. */
function resetPendingStateAfterUpload(effects?: UploadEffects): void {
  if (driving || drive) stopDrive('Загружено в OSM');
  stopRouteRun(false);
  releaseFleetFollow(false);
  document.getElementById('finish-modal')?.classList.add('hidden');
  document.getElementById('modify-finish-modal')?.classList.add('hidden');
  document.getElementById('modify-compare-modal')?.classList.add('hidden');
  document.getElementById('modify-return-btn')?.classList.add('hidden');
  document.getElementById('modify-minimap')?.classList.add('hidden');
  routeModification = null;
  routeRedraw = null;
  routeStopsEdit = null;
  routeNewStopDraft = null;
  routeNewStopBoard = '';
  document.getElementById('route-new-stop-modal')?.classList.add('hidden');
  map.getCanvas().style.cursor = '';
  draftDomePoints = [];
  syncStopDomes();
  draft = null;
  draftSnapshot = null;
  updateDraftLine([]);
  updateStart(map, null);
  setStart(null);
  startPoint = null;
  startLabel = 'старт';
  startStopCandidate = null;
  startPlatformCandidate = null;
  pendingStart = false;
  pendingNewStartStop = null;
  pendingStop = null;
  pendingPlatformForStop = null;
  pendingStopForPlatform = null;
  pickingExistingPlatformFor = null;
  pickingStart = false;
  addMemberMode = false;
  if (addStopMode) setAddStopMode(false);
  if (xmasAddMode) setXmasAddMode(false);
  resetRoadNodeEditor();
  hideStopForm();
  // Накопленные правки уже в OSM и применены к data — очищаем очереди.
  createdStops.length = 0;
  createdPlatforms.length = 0;
  createdXmas.length = 0;
  createdRoadNodes.length = 0;
  editedWayNodes.clear();
  originalWayNodes.clear();
  deletedRoadNodes.clear();
  deletedRelations.clear();
  nodeOriginalCoords.clear();
  movedStops.clear();
  deletedStops.clear();
  newAreas.length = 0;
  addedAreaStops.clear();
  editedNodes.clear();
  editedWays.clear();
  editedRelations.clear();
  createdAreaTags.clear();
  pendingModifiedRouteXmlParts.length = 0;
  importedOsmParts.length = 0;
  // Кэш мастеров не сбрасываем целиком (иначе панель маршрутов заново запрашивает всех),
  // а точечно обновляем затронутые маршруты и подменяем известные отношения свежими из data.
  const affectedMasterRoutes = new Set<number>();
  for (const create of pendingMasterCreates) for (const id of create.routeIds) affectedMasterRoutes.add(id);
  for (const ids of pendingMasterJoins.values()) for (const id of ids) affectedMasterRoutes.add(id);
  for (const ids of pendingMasterRemovals.values()) for (const id of ids) affectedMasterRoutes.add(id);
  pendingMasterCreates.length = 0;
  pendingMasterJoins.clear();
  pendingMasterRemovals.clear();
  for (const id of affectedMasterRoutes) {
    masterParents.delete(id);
    masterChildrenLoaded.delete(id);
    masterChildrenLoading.delete(id);
    masterFailed.delete(id);
  }
  for (const id of [...masterRelations.keys()]) if (id < 0) masterRelations.delete(id);
  for (const rel of data.relations.values()) if (isRouteMaster(rel)) masterRelations.set(rel.id, rel);
  for (const id of [...masterChildRelations.keys()]) {
    const rel = data.relations.get(id);
    if (rel) masterChildRelations.set(id, rel);
    else if (id < 0) masterChildRelations.delete(id);
  }
  disabledRoutes.clear();
  locallyModifiedRelations.clear();
  locallyModifiedNodes.clear();
  locallyModifiedWays.clear();
  if (effects) {
    refreshFullCacheAfterUpload(effects);
    // Удалённые при загрузке отношения убираем и из «блокнотика», иначе они
    // воскреснут из localStorage после следующей загрузки области.
    let knownChanged = false;
    for (const id of effects.deletedRelations) {
      if (knownRoutes.delete(id)) knownChanged = true;
    }
    if (knownChanged) saveKnownRoutesSoon();
  }
  rememberKnownRoutes(data);
  relationLoads.clear();
  // Выделение и история: старые ссылки на временные id больше не актуальны.
  selectedStop = null;
  selectedCreated = null;
  selectedNewPlatform = null;
  selectedExistingPlatform = null;
  selectedArea = null;
  selectedDraftPlatform = null;
  moveTarget = null;
  moveTargetCreated = null;
  moveTargetNewPlatform = null;
  moveTargetExistingPlatform = null;
  moveTargetDraftPlatform = null;
  moveTargetRoadNode = null;
  selectedRoadNodeId = null;
  selectedRoadWayId = null;
  activeNear = null;
  activeStopPoint = null;
  history.length = 0;
  undone.length = 0;
  renderHistory();
  selectRoute(null);
  routeTagsViewState = '';
  refreshAltLangInputs();
  refreshGraph(true);
  render();
  renderCreatedStops();
  renderCreatedXmasList();
  renderStopEdit();
  renderDraftMembers();
  updateRoutePanel();
  updateMasterDock();
  updateExportButton();
  applyStreetSignsVisibility();
  updateDriveControls();
  syncPlaybackBar();
  syncRelationUrl();
  // Сразу убираем локальный черновик из localStorage: иначе после перезагрузки
  // (или в другой вкладке) старые правки могут восстановиться и уйти в OSM повторно.
  savedLocalDraft = null;
  saveLocalDraftNow();
}

let uploadPendingXml: string | null = null;
let uploading = false;

function setUploadStatus(text: string, kind: 'info' | 'error' | 'ok' = 'info'): void {
  const el = document.getElementById('upload-status');
  if (!el) return;
  el.className = 'feedback-status' + (kind === 'error' ? ' error' : kind === 'ok' ? ' ok' : '');
  el.textContent = text;
}

/** Человекочитаемый комментарий changeset по накопленным правкам. */
function isStopChangeTags(tags: Record<string, string> | undefined): boolean {
  if (!tags) return false;
  return tags.public_transport === 'platform' || tags.public_transport === 'stop_position' || tags.public_transport === 'stop_area'
    || tags.highway === 'bus_stop' || tags.highway === 'platform'
    || tags.railway === 'platform' || tags.railway === 'tram_stop' || tags.railway === 'halt' || tags.railway === 'station';
}
function routeKindWord(route: string | undefined, mode?: string): string {
  const r = (route ?? '').toLowerCase();
  const md = (mode ?? '').toLowerCase();
  if (md === 'ebus') return 'электробус';
  if (r === 'tram' || md === 'tram') return 'трамвай';
  if (r === 'trolleybus' || md === 'trolleybus') return 'троллейбус';
  if (r === 'train' || r === 'rail' || md === 'train' || md === 'rail') return 'поезд';
  return 'автобус';
}
function pendingRouteCommentText(): string {
  if (draft && draft.ways.length > 0) {
    const ref = routeTagValue('ref') || routeFieldValue('ref') || '';
    const route = routeTagValue('route') || (draft.mode === 'rail' ? 'tram' : 'bus');
    const mode = routeModification ? undefined : (newRouteKind ?? undefined);
    const word = routeKindWord(route, mode === 'ebus' ? 'ebus' : mode);
    return (routeModification ? 'изменён маршрут: ' : 'новый маршрут: ') + word + (ref ? ' ' + ref : '');
  }
  if (routeModification) {
    const relTags = routeModification.group.relation.tags;
    const ref = relTags.ref || routeModification.group.ref || '';
    const word = routeKindWord(relTags.route, routeModification.group.mode);
    return 'изменён маршрут: ' + word + (ref ? ' ' + ref : '');
  }
  for (const part of pendingModifiedRouteXmlParts) {
    const route = /<tag k="route" v="([^"]*)"/.exec(part)?.[1];
    if (!route) continue;
    const ref = /<tag k="ref" v="([^"]*)"/.exec(part)?.[1] || '';
    return 'изменён маршрут: ' + routeKindWord(route) + (ref ? ' ' + ref : '');
  }
  for (const [id, tags] of editedRelations) {
    const original = data.relations.get(id)?.tags;
    if ((tags.type === 'route' || original?.type === 'route') && tags.public_transport !== 'stop_area') {
      const merged = { ...(original ?? {}), ...tags };
      const route = merged.route || 'bus';
      const ref = merged.ref || '';
      return 'изменены теги маршрута: ' + routeKindWord(route) + (ref ? ' ' + ref : '');
    }
  }
  return '';
}

function buildAutoUploadComment(): string {
  const bits: string[] = [];
  const routeText = pendingRouteCommentText();
  if (routeText) bits.push(routeText);
  const deletedRouteText = pendingDeletedRouteNames();
  if (deletedRouteText) bits.push('удалён маршрут: ' + deletedRouteText);
  let stopEditedNodes = 0;
  let otherEditedNodes = 0;
  for (const [id, tags] of editedNodes) {
    if (isStopChangeTags(tags) || isStopChangeTags(data.nodes.get(id)?.tags)) stopEditedNodes++;
    else otherEditedNodes++;
  }
  let stopEditedWays = 0;
  let otherEditedWays = 0;
  for (const [id, tags] of editedWays) {
    if (isStopChangeTags(tags) || isStopChangeTags(data.ways.get(id)?.tags)) stopEditedWays++;
    else otherEditedWays++;
  }
  let stopAreasEdited = 0;
  let otherRelations = 0;
  for (const [id, tags] of editedRelations) {
    const original = data.relations.get(id)?.tags;
    if (tags.public_transport === 'stop_area' || original?.public_transport === 'stop_area') stopAreasEdited++;
    else otherRelations++;
  }
  const stopBits: string[] = [];
  if (createdPlatforms.length) stopBits.push('платформ +' + createdPlatforms.length);
  if (createdStops.length) stopBits.push('stop_position +' + createdStops.length);
  if (movedStops.size) stopBits.push('перенесено ' + movedStops.size);
  if (deletedStops.size) stopBits.push('удалено ' + deletedStops.size);
  const editedStops = stopEditedNodes + stopEditedWays + stopAreasEdited;
  if (editedStops) stopBits.push('изменено ' + editedStops);
  if (newAreas.length) stopBits.push('stop_area +' + newAreas.length);
  const addedToAreas = [...addedAreaStops.values()].reduce((sum, ids) => sum + ids.length, 0);
  if (addedToAreas) stopBits.push('в stop_area +' + addedToAreas);
  if (stopBits.length) bits.push('остановки: ' + stopBits.join(', '));

  const otherBits: string[] = [];
  const otherTagEdits = otherEditedNodes + otherEditedWays;
  if (otherTagEdits) otherBits.push('изменено тегов: ' + otherTagEdits);
  if (otherRelations) otherBits.push('изменено отношений: ' + otherRelations);
  if (deletedRelations.size) otherBits.push('удалено отношений: ' + deletedRelations.size);
  const roadEdits = createdRoadNodes.length + editedWayNodes.size + deletedRoadNodes.size;
  if (roadEdits) otherBits.push('точек дорог: ' + roadEdits);
  if (createdXmas.length) otherBits.push('xmas: ' + createdXmas.length);
  const masterEdits = pendingMasterCreates.filter((item) => item.routeIds.length > 0).length
    + pendingMasterJoins.size + pendingMasterRemovals.size;
  if (masterEdits) otherBits.push('мастера маршрутов: ' + masterEdits);
  if (disabledRoutes.size) otherBits.push('выключено маршрутов: ' + disabledRoutes.size);
  if (otherBits.length) bits.push(otherBits.join(', '));

  const cityPart = detectedCity ? detectedCity + ' — ' : '';
  let text = 'OSM Transit Editor: ' + cityPart + (bits.length ? bits.join('; ') : 'правки остановок и маршрутов');
  if (text.length > 240) text = text.slice(0, 237).trimEnd() + '…';
  return text;
}

/** Показать окно загрузки с сообщением (ошибка подготовки или нужно войти в OSM). */
function showUploadMessageModal(message: string, withLogin = false): void {
  const modal = document.getElementById('upload-modal');
  if (!modal) return;
  const summary = document.getElementById('upload-summary');
  if (summary) summary.textContent = withLogin ? 'Чтобы отправить правки в OpenStreetMap, нужно войти через OSM.' : 'Загрузка не начата';
  const extra = document.getElementById('upload-extra-warning');
  if (extra) { extra.textContent = ''; extra.classList.add('hidden'); }
  const login = document.getElementById('upload-login-btn');
  if (login) login.classList.toggle('hidden', !withLogin);
  const confirm = document.getElementById('upload-confirm') as HTMLButtonElement | null;
  if (confirm) { confirm.classList.add('hidden'); confirm.disabled = true; }
  const close = document.getElementById('upload-close');
  if (close) close.textContent = 'Закрыть';
  setUploadStatus(message, withLogin ? 'info' : 'error');
  modal.classList.remove('hidden');
}

async function openUploadModal(): Promise<void> {
  if (uploading) return;
  const token = getOsmToken();
  if (!token) {
    showUploadMessageModal('Войдите через OSM — черновик сохранён локально в браузере и не потеряется после входа.', true);
    return;
  }
  if (exporting) return;
  exporting = true;
  try {
    const xml = await collectChangesXml();
    if (!xml) {
      showUploadMessageModal('Не удалось подготовить изменения к загрузке. Проверьте черновик и сообщение в панели «Данные», затем повторите.');
      return;
    }
    const converted = osmChangeFromOsm(xml);
    if (converted.total === 0) {
      showUploadMessageModal('В подготовленном пакете нет изменяемых объектов (нет действий modify/create/delete). Проверьте, что правка сохранена и объект есть в загруженной области.');
      return;
    }
    uploadPendingXml = converted.xml;
    const summary = document.getElementById('upload-summary');
    if (summary) {
      summary.textContent = 'Будет создано: ' + converted.created
        + ' · изменено: ' + converted.modified
        + ' · удалено: ' + converted.deleted
        + ' · всего объектов: ' + converted.total;
    }
    const extraWarning = document.getElementById('upload-extra-warning');
    if (extraWarning) {
      const extraNames: string[] = [];
      for (const part of pendingModifiedRouteXmlParts) {
        const info = pendingRouteEditInfo(part);
        const text = (info.isNew ? 'новый' : 'изменён') + ' «' + info.label + '»'
          + (info.ownerId !== null && info.ownerId > 0 ? ' #' + info.ownerId : '');
        if (!extraNames.includes(text)) extraNames.push(text);
      }
      for (const id of disabledRoutes) {
        const rel = data.relations.get(id);
        const label = rel ? (rel.tags.name || rel.tags.ref || ('#' + id)) : ('#' + id);
        const text = 'выключен «' + label + '» #' + id;
        if (!extraNames.includes(text)) extraNames.push(text);
      }
      if (extraNames.length > 0) {
        extraWarning.textContent = '⚠ Кроме текущего черновика/остановок, в пакет войдут несохранённые изменения маршрутов: '
          + extraNames.join(', ')
          + '. Если они не нужны, закройте окно и уберите их в панели «Правки» (кнопка «×» или «Убрать все»).';
        extraWarning.classList.remove('hidden');
      } else {
        extraWarning.textContent = '';
        extraWarning.classList.add('hidden');
      }
    }
    const comment = document.getElementById('upload-comment') as HTMLInputElement | null;
    if (comment) {
      comment.value = buildAutoUploadComment();
    }
    const review = document.getElementById('upload-review') as HTMLInputElement | null;
    if (review) review.checked = false;
    setUploadStatus('');
    const login = document.getElementById('upload-login-btn');
    if (login) login.classList.add('hidden');
    const confirm = document.getElementById('upload-confirm') as HTMLButtonElement | null;
    if (confirm) { confirm.classList.remove('hidden'); confirm.disabled = false; }
    const close = document.getElementById('upload-close');
    if (close) close.textContent = 'Отмена';
    document.getElementById('upload-modal')?.classList.remove('hidden');
  } catch (error) {
    console.error('openUploadModal failed', error);
    showUploadMessageModal('Ошибка подготовки загрузки: ' + (error instanceof Error ? error.message : String(error)));
  } finally {
    exporting = false;
  }
}

function closeUploadModal(): void {
  if (uploading) return;
  document.getElementById('upload-modal')?.classList.add('hidden');
  uploadPendingXml = null;
}

/** 3-way слияние тегов: локальные изменения применяются поверх свежих тегов OSM. */
function mergeTags3Way(
  base: Record<string, string>,
  local: Record<string, string>,
  remote: Record<string, string>,
): { tags: Record<string, string>; conflicts: number } {
  const out: Record<string, string> = { ...remote };
  let conflicts = 0;
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  for (const key of keys) {
    const b = base[key];
    const l = local[key];
    const r = remote[key];
    if (l === b) continue; // локально не менялось — остаётся значение из OSM (включая удаление)
    if (r === b || l === r) {
      if (l === undefined) delete out[key];
      else out[key] = l;
    } else {
      conflicts++;
      if (l === undefined) delete out[key];
      else out[key] = l;
    }
  }
  return { tags: out, conflicts };
}

function sameMembers(a: OsmMember[], b: OsmMember[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].type !== b[i].type || a[i].ref !== b[i].ref || a[i].role !== b[i].role) return false;
  }
  return true;
}

/** 3-way слияние состава отношения: удаления/добавления/роли из OSM сочетаются с локальными правками. */
function mergeRelationMembers3Way(
  base: OsmMember[],
  local: OsmMember[],
  remote: OsmMember[],
): { members: OsmMember[]; conflicts: number } {
  if (sameMembers(remote, base)) return { members: local.map((m) => ({ ...m })), conflicts: 0 };
  if (sameMembers(local, base)) return { members: remote.map((m) => ({ ...m })), conflicts: 0 };
  const keyOf = (m: OsmMember): string => m.type + ':' + m.ref;
  const baseRole = new Map(base.map((m) => [keyOf(m), m.role] as const));
  const localRole = new Map(local.map((m) => [keyOf(m), m.role] as const));
  const remoteRole = new Map(remote.map((m) => [keyOf(m), m.role] as const));
  let conflicts = 0;
  const result: OsmMember[] = local.map((m) => ({ ...m }));
  for (const bm of base) {
    const key = keyOf(bm);
    const lr = localRole.get(key);
    const rr = remoteRole.get(key);
    if (rr === undefined) {
      // Член удалён в OSM: убираем и у нас, если мы не меняли его роль.
      if (lr === bm.role) {
        for (let i = result.length - 1; i >= 0; i--) if (keyOf(result[i]) === key) result.splice(i, 1);
      } else if (lr !== undefined) {
        conflicts++;
      }
    } else if (rr !== bm.role) {
      // Роль изменена в OSM: применяем, если локально роль не меняли.
      if (lr === bm.role) {
        for (const m of result) if (keyOf(m) === key) m.role = rr;
      } else if (lr !== undefined && lr !== rr) {
        conflicts++;
      }
    }
  }
  const present = new Set(result.map(keyOf));
  for (let ri = 0; ri < remote.length; ri++) {
    const rm = remote[ri];
    const key = keyOf(rm);
    if (baseRole.has(key) || present.has(key)) continue;
    // Новый член из OSM — вставляем рядом с его соседом из OSM, если он уже есть в списке.
    let insertAt = -1;
    for (let pj = ri - 1; pj >= 0; pj--) {
      const pos = result.findIndex((m) => keyOf(m) === keyOf(remote[pj]));
      if (pos >= 0) { insertAt = pos + 1; break; }
    }
    if (insertAt < 0) {
      for (let nj = ri + 1; nj < remote.length; nj++) {
        const pos = result.findIndex((m) => keyOf(m) === keyOf(remote[nj]));
        if (pos >= 0) { insertAt = pos; break; }
      }
    }
    if (insertAt < 0) insertAt = result.length;
    result.splice(insertAt, 0, { ...rm });
    present.add(key);
  }
  return { members: result, conflicts };
}

/** Заменить блок <relation id=...> в pending-XML частях (если он там есть) на актуальный. */
function replacePendingRelationBlockIfPresent(relation: OsmRelation): boolean {
  const xml = buildRouteModificationOsm(relation, null, null, []);
  const block = /<relation\b[^>]*>[\s\S]*?<\/relation>/.exec(xml)?.[0];
  if (!block) return false;
  const re = new RegExp('<relation\\b[^>]*\\bid="' + relation.id + '"[^>]*>[\\s\\S]*?<\\/relation>');
  let changed = false;
  for (const list of [pendingModifiedRouteXmlParts, importedOsmParts]) {
    for (let i = 0; i < list.length; i++) {
      const part = list[i];
      if (!re.test(part)) continue;
      list[i] = part.replace(re, block);
      changed = true;
    }
  }
  return changed;
}

/** Обновить version="..." у элемента во всех pending-XML частях. */
function patchPendingPartsVersion(type: 'node' | 'way' | 'relation', id: number, version: number): void {
  const openRe = new RegExp('<' + type + '\\b[^>]*>', 'g');
  const idRe = new RegExp('\\bid="' + id + '"');
  for (const list of [pendingModifiedRouteXmlParts, importedOsmParts]) {
    for (let i = 0; i < list.length; i++) {
      list[i] = list[i].replace(openRe, (tag) => {
        if (!idRe.test(tag)) return tag;
        if (/\bversion="[^"]*"/.test(tag)) return tag.replace(/\bversion="[^"]*"/, 'version="' + version + '"');
        return tag;
      });
    }
  }
}

/** После конфликта версий: взять свежие и исходные (provided) версии из OSM, слить правки и обновить локальные данные. */
async function resolveOsmUploadConflicts(conflicts: OsmVersionConflict[]): Promise<{ notices: string[]; warnings: string[] }> {
  const notices: string[] = [];
  const warnings: string[] = [];
  interface FetchedConflict {
    conflict: OsmVersionConflict;
    remote: OsmData;
    base: OsmData | null;
  }
  const fetched: FetchedConflict[] = [];
  for (const conflict of conflicts) {
    let remote: OsmData;
    try {
      remote = await fetchElement(conflict.type, conflict.id);
    } catch (error) {
      throw new Error('Не удалось получить актуальную версию ' + conflict.type + ' ' + conflict.id
        + ' из OSM: ' + (error instanceof Error ? error.message : String(error))
        + '. Если объект удалён в OSM — обновите страницу (F5) и проверьте правки.');
    }
    // Исходную версию всегда берём из истории OSM API: локальные объекты могли быть
    // изменены на месте, поэтому кэш не гарантирует неизменную базу для 3-way слияния.
    let base: OsmData | null = null;
    try {
      base = await fetchElementVersion(conflict.type, conflict.id, conflict.providedVersion);
    } catch (error) {
      console.warn('base version fetch failed', conflict, error);
    }
    fetched.push({ conflict, remote, base });
  }

  for (const item of fetched) {
    const { conflict, remote, base } = item;
    const label = conflict.type.charAt(0).toUpperCase() + conflict.type.slice(1) + ' ' + conflict.id;
    if (conflict.type === 'relation') {
      const remoteRel = remote.relations.get(conflict.id);
      if (!remoteRel) throw new Error('В OSM не найден relation ' + conflict.id + ' (возможно, удалён) — обновите страницу (F5).');
      const localRel = data.relations.get(conflict.id);
      let mergeConflicts = 0;
      let localWins = false;
      if (localRel) {
        const baseRel = base?.relations.get(conflict.id) ?? null;
        const localDesiredTags = editedRelations.get(conflict.id) ?? localRel.tags;
        let tags = localDesiredTags;
        let members = localRel.members;
        if (baseRel) {
          const mergedTags = mergeTags3Way(baseRel.tags, localDesiredTags, remoteRel.tags);
          const mergedMembers = mergeRelationMembers3Way(baseRel.members, localRel.members, remoteRel.members);
          tags = mergedTags.tags;
          members = mergedMembers.members;
          mergeConflicts = mergedTags.conflicts + mergedMembers.conflicts;
        } else {
          localWins = true;
        }
        const updated: OsmRelation = { ...localRel, version: remoteRel.version, tags, members };
        data.relations.set(conflict.id, updated);
        if (locallyModifiedRelations.has(conflict.id)) locallyModifiedRelations.set(conflict.id, updated);
        if (masterRelations.has(conflict.id)) masterRelations.set(conflict.id, updated);
        replacePendingRelationBlockIfPresent(updated);
        // Правка тегов через редактор тегов маршрута хранит копию в editedRelations.
        if (editedRelations.has(conflict.id)) editedRelations.set(conflict.id, { ...updated.tags });
      } else {
        data.relations.set(conflict.id, remoteRel);
      }
      patchPendingPartsVersion('relation', conflict.id, remoteRel.version);
      notices.push(label + ': версия ' + conflict.providedVersion + ' → ' + remoteRel.version);
      if (localWins) warnings.push(label + ': исходная версия ' + conflict.providedVersion + ' недоступна — оставлены ваши правки');
      if (mergeConflicts > 0) warnings.push(label + ': ваши и чужие правки пересеклись (' + mergeConflicts + ') — оставлены ваши, проверьте результат');
    } else if (conflict.type === 'node') {
      const remoteNode = remote.nodes.get(conflict.id);
      if (!remoteNode) throw new Error('В OSM не найден node ' + conflict.id + ' (возможно, удалён) — обновите страницу (F5).');
      const localNode = data.nodes.get(conflict.id);
      let mergeConflicts = 0;
      let localWins = false;
      if (localNode) {
        const baseNode = base?.nodes.get(conflict.id) ?? null;
        const localDesiredTags = editedNodes.get(conflict.id) ?? localNode.tags;
        let tags = localDesiredTags;
        let lat = localNode.lat;
        let lon = localNode.lon;
        if (baseNode) {
          const mergedTags = mergeTags3Way(baseNode.tags, localDesiredTags, remoteNode.tags);
          tags = mergedTags.tags;
          mergeConflicts += mergedTags.conflicts;
          const moved = localNode.lat !== baseNode.lat || localNode.lon !== baseNode.lon;
          if (!moved) {
            lat = remoteNode.lat;
            lon = remoteNode.lon;
            movedStops.delete(conflict.id);
            nodeOriginalCoords.delete(conflict.id);
          }
        } else {
          localWins = true;
        }
        const updated: OsmNode = { ...localNode, version: remoteNode.version, lat, lon, tags };
        data.nodes.set(conflict.id, updated);
        if (locallyModifiedNodes.has(conflict.id)) locallyModifiedNodes.set(conflict.id, updated);
        if (editedNodes.has(conflict.id)) editedNodes.set(conflict.id, { ...tags });
      } else {
        data.nodes.set(conflict.id, remoteNode);
      }
      patchPendingPartsVersion('node', conflict.id, remoteNode.version);
      notices.push(label + ': версия ' + conflict.providedVersion + ' → ' + remoteNode.version);
      if (localWins) warnings.push(label + ': исходная версия ' + conflict.providedVersion + ' недоступна — оставлены ваши правки');
      if (mergeConflicts > 0) warnings.push(label + ': ваши и чужие правки пересеклись (' + mergeConflicts + ') — оставлены ваши, проверьте результат');
    } else {
      const remoteWay = remote.ways.get(conflict.id);
      if (!remoteWay) throw new Error('В OSM не найден way ' + conflict.id + ' (возможно, удалён) — обновите страницу (F5).');
      const localWay = data.ways.get(conflict.id);
      let mergeConflicts = 0;
      let localWins = false;
      if (localWay) {
        const baseWay = base?.ways.get(conflict.id) ?? null;
        const localDesiredTags = editedWays.get(conflict.id) ?? localWay.tags;
        let tags = localDesiredTags;
        let nodes = localWay.nodes;
        if (baseWay) {
          const mergedTags = mergeTags3Way(baseWay.tags, localDesiredTags, remoteWay.tags);
          tags = mergedTags.tags;
          mergeConflicts += mergedTags.conflicts;
          const sameNodes = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
          const localChangedNodes = !sameNodes(localWay.nodes, baseWay.nodes);
          const remoteChangedNodes = !sameNodes(remoteWay.nodes, baseWay.nodes);
          if (!localChangedNodes) nodes = remoteWay.nodes.slice();
          else if (remoteChangedNodes && !sameNodes(localWay.nodes, remoteWay.nodes)) mergeConflicts++;
        } else {
          localWins = true;
        }
        const updated: OsmWay = { ...localWay, version: remoteWay.version, nodes, tags };
        data.ways.set(conflict.id, updated);
        if (locallyModifiedWays.has(conflict.id)) locallyModifiedWays.set(conflict.id, updated);
        if (editedWays.has(conflict.id)) editedWays.set(conflict.id, { ...tags });
        if (editedWayNodes.has(conflict.id)) editedWayNodes.set(conflict.id, nodes.slice());
      } else {
        data.ways.set(conflict.id, remoteWay);
      }
      patchPendingPartsVersion('way', conflict.id, remoteWay.version);
      notices.push(label + ': версия ' + conflict.providedVersion + ' → ' + remoteWay.version);
      if (localWins) warnings.push(label + ': исходная версия ' + conflict.providedVersion + ' недоступна — оставлены ваши правки');
      if (mergeConflicts > 0) warnings.push(label + ': ваши и чужие правки пересеклись (' + mergeConflicts + ') — оставлены ваши, проверьте результат');
    }
  }
  scheduleLocalDraftSave();
  return { notices, warnings };
}

/** Разобрать внешний .osm / .osmChange и привести к формату .osm с action="modify"/"delete" и id<0. */
function normalizeImportedOsmText(text: string): { xml: string; created: number; modified: number; deleted: number; total: number } {
  if (!text.trim()) throw new Error('Файл пуст');
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0 || !doc.documentElement) {
    throw new Error('Не удалось разобрать XML файла .osm');
  }
  const root = doc.documentElement;
  const serializer = new XMLSerializer();
  const elements: string[] = [];
  let created = 0;
  let modified = 0;
  let deleted = 0;
  const pushEl = (el: Element, sectionAction?: 'create' | 'modify' | 'delete'): void => {
    if (el.tagName !== 'node' && el.tagName !== 'way' && el.tagName !== 'relation') return;
    const clone = el.cloneNode(true) as Element;
    const id = Number(clone.getAttribute('id'));
    if (!Number.isFinite(id)) return;
    let action = sectionAction ?? (clone.getAttribute('action') ?? '');
    if (action === 'create') {
      if (id >= 0) throw new Error('В секции create ожидаются новые объекты с отрицательным id');
      clone.removeAttribute('action');
      created++;
    } else if (action === 'delete') {
      if (id <= 0) throw new Error('Удаляемый объект должен иметь положительный id');
      clone.setAttribute('action', 'delete');
      deleted++;
    } else if (action === 'modify') {
      if (id <= 0) throw new Error('Изменяемый объект должен иметь положительный id');
      clone.setAttribute('action', 'modify');
      modified++;
    } else if (action) {
      throw new Error('Неизвестное действие action="' + action + '"');
    } else if (id < 0) {
      // Новый объект в JOSM-формате .osm — отрицательный id без action.
      created++;
    }
    // Положительные id без action — контекст для геометрии, в загрузку не идут.
    elements.push(serializer.serializeToString(clone));
  };
  if (root.tagName === 'osmChange') {
    for (const section of Array.from(root.children)) {
      if (section.tagName !== 'create' && section.tagName !== 'modify' && section.tagName !== 'delete') continue;
      for (const el of Array.from(section.children)) pushEl(el, section.tagName);
    }
  } else if (root.tagName === 'osm') {
    for (const el of Array.from(root.children)) pushEl(el);
  } else {
    throw new Error('Неизвестный формат: ожидается .osm или .osmChange (корневой тег <osm> или <osmChange>)');
  }
  const total = created + modified + deleted;
  if (total === 0) {
    throw new Error('В файле нет правок: нужны новые объекты (id<0) или action="modify"/"delete"');
  }
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<osm version="0.6" generator="osm-transit-editor">\n  '
    + elements.join('\n  ') + '\n</osm>\n';
  return { xml, created, modified, deleted, total };
}

/** Перенести содержимое импортированного .osm в локальные данные, чтобы маршруты/остановки были видны на карте. */
function applyImportedOsmToData(partXml: string): void {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(partXml, 'application/xml');
  } catch { return; }
  if (doc.getElementsByTagName('parsererror').length > 0 || !doc.documentElement) return;
  const tagsOf = (el: Element): Record<string, string> => {
    const tags: Record<string, string> = {};
    for (const child of Array.from(el.children)) {
      if (child.tagName !== 'tag') continue;
      const k = child.getAttribute('k');
      const v = child.getAttribute('v');
      if (k !== null && v !== null) tags[k] = v;
    }
    return tags;
  };
  for (const el of Array.from(doc.documentElement.children)) {
    const id = Number(el.getAttribute('id'));
    if (!Number.isFinite(id)) continue;
    const action = el.getAttribute('action') ?? '';
    const isActionable = action === 'modify' || action === 'delete' || id < 0;
    if (el.tagName === 'node') {
      if (action === 'delete') {
        data.nodes.delete(id);
        locallyModifiedNodes.delete(id);
        continue;
      }
      const lon = Number(el.getAttribute('lon'));
      const lat = Number(el.getAttribute('lat'));
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const rawVersion = Number(el.getAttribute('version') ?? '0');
      const node: OsmNode = {
        type: 'node', id, version: Number.isFinite(rawVersion) ? rawVersion : 0,
        lon, lat, tags: tagsOf(el),
      };
      data.nodes.set(id, node);
      if (isActionable) locallyModifiedNodes.set(id, node);
    } else if (el.tagName === 'way') {
      if (action === 'delete') {
        data.ways.delete(id);
        locallyModifiedWays.delete(id);
        continue;
      }
      const nodes: number[] = [];
      for (const child of Array.from(el.children)) {
        if (child.tagName !== 'nd') continue;
        const ref = Number(child.getAttribute('ref'));
        if (Number.isFinite(ref)) nodes.push(ref);
      }
      const rawVersion = Number(el.getAttribute('version') ?? '0');
      const way: OsmWay = {
        type: 'way', id, version: Number.isFinite(rawVersion) ? rawVersion : 0,
        nodes, tags: tagsOf(el),
      };
      data.ways.set(id, way);
      if (isActionable) locallyModifiedWays.set(id, way);
    } else if (el.tagName === 'relation') {
      if (action === 'delete') {
        data.relations.delete(id);
        locallyModifiedRelations.delete(id);
        deletedRelations.add(id);
        masterRelations.delete(id);
        continue;
      }
      const members: OsmMember[] = [];
      for (const child of Array.from(el.children)) {
        if (child.tagName !== 'member') continue;
        const memberType = child.getAttribute('type');
        const ref = Number(child.getAttribute('ref'));
        if ((memberType === 'node' || memberType === 'way' || memberType === 'relation') && Number.isFinite(ref)) {
          members.push({ type: memberType, ref, role: child.getAttribute('role') ?? '' });
        }
      }
      const rawVersion = Number(el.getAttribute('version') ?? '0');
      const relation: OsmRelation = {
        type: 'relation', id, version: Number.isFinite(rawVersion) ? rawVersion : 0,
        members, tags: tagsOf(el),
      };
      data.relations.set(id, relation);
      if (isActionable) locallyModifiedRelations.set(id, relation);
      if (relation.tags.type === 'route' && routeMode(relation) !== null && !routeIds.includes(id)) routeIds.push(id);
      if (isRouteMaster(relation)) masterRelations.set(id, relation);
      if (id < 0) fullRelations.add(id);
    }
  }
}

/** Импорт ранее сохранённого .osm / .osmChange: возвращает правки в редактор как готовую очередь. */
async function importOsmFile(file: File): Promise<void> {
  try {
    if (file.size > 40 * 1024 * 1024) throw new Error('файл слишком большой (больше 40 МБ)');
    const normalized = normalizeImportedOsmText(await file.text());
    if (localDraftHasContent()) {
      const ok = window.confirm(
        'В локальном черновике уже есть несохранённые правки.\nЗаменить их содержимым файла «' + file.name + '»?'
      );
      if (!ok) return;
      resetPendingStateAfterUpload();
    }
    importedOsmParts.length = 0;
    importedOsmParts.push(normalized.xml);
    // Сдвигаем временные id ниже импортированных отрицательных, чтобы новые объекты не совпали.
    let minNeg = 0;
    for (const match of normalized.xml.matchAll(/<(?:node|way|relation)\b[^>]*\bid="(-\d+)"/g)) {
      minNeg = Math.min(minNeg, Number(match[1]));
    }
    if (minNeg < 0) {
      const safe = minNeg - 1;
      nextTempId = Math.min(nextTempId, safe);
      nextPlatformId = Math.min(nextPlatformId, safe);
      nextXmasId = Math.min(nextXmasId, safe);
      nextRoadNodeId = Math.min(nextRoadNodeId, safe);
      nextAreaId = Math.min(nextAreaId, safe);
      nextMasterTempId = Math.min(nextMasterTempId, safe);
    }
    applyImportedOsmToData(normalized.xml);
    refreshGraph(false);
    render();
    updateRoutePanel();
    renderHistory();
    updateExportButton();
    saveLocalDraftNow();
    const msg = 'Импортировано из «' + file.name + '»: создано ' + normalized.created
      + ' · изменено ' + normalized.modified + ' · удалено ' + normalized.deleted
      + ' — изменения на карте, войдут в «Экспорт .osm» и «⬆ В OSM»';
    setStatus(msg);
    setDriveStatus(msg);
  } catch (error) {
    const msg = 'Не удалось импортировать .osm: ' + (error instanceof Error ? error.message : String(error));
    setStatus(msg, 'error');
    setDriveStatus(msg);
  }
}

/** Старые id целевых маршрутов (созданных/изменённых пользователем) в отправляемом пакете. */
function uploadTargetRouteOldIds(xml: string): number[] {
  const candidates = new Set<number>();
  for (const part of pendingModifiedRouteXmlParts) {
    const owner = pendingXmlPartOwnerId(part);
    if (owner !== null) candidates.add(owner);
  }
  if (draft && draft.ways.length > 0) candidates.add(-1);
  if (routeModification) candidates.add(routeModification.relationId);
  if (routeRedraw) candidates.add(routeRedraw.relationId);
  if (routeStopsEdit) candidates.add(routeStopsEdit.relationId);
  for (const id of disabledRoutes) candidates.add(id);
  const blocks = new Map<number, string[]>();
  for (const match of xml.matchAll(/<relation\b[^>]*\bid="(-?\d+)"[^>]*>([\s\S]*?)<\/relation>/g)) {
    const id = Number(match[1]);
    if (!Number.isFinite(id)) continue;
    const list = blocks.get(id) ?? [];
    list.push(match[2]);
    blocks.set(id, list);
  }
  return [...candidates].filter((id) => (blocks.get(id) ?? []).some((body) => /<tag\s+k="type"\s+v="route"\s*\/>/.test(body)));
}

async function confirmUpload(): Promise<void> {
  const token = getOsmToken();
  if (!token) {
    setUploadStatus('Нужно войти через OSM (кнопка 👤 OSM).', 'error');
    return;
  }
  if (!uploadPendingXml || uploading) return;
  let sentXml = uploadPendingXml;
  uploading = true;
  const confirm = document.getElementById('upload-confirm') as HTMLButtonElement | null;
  if (confirm) confirm.disabled = true;
  setUploadStatus('Загрузка…');
  try {
    const comment = ((document.getElementById('upload-comment') as HTMLInputElement | null)?.value ?? '').trim()
      || 'OSM Transit Editor: правки маршрутов и остановок';
    const review = !!(document.getElementById('upload-review') as HTMLInputElement | null)?.checked;
    const extraTags = review ? { review_requested: 'yes' } : undefined;
    const conflictNotices: string[] = [];
    let result: OsmUploadResult | null = null;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await uploadOsmChange(
          token,
          comment,
          sentXml,
          extraTags,
          (step) => setUploadStatus(step),
        );
        break;
      } catch (error) {
        if (!(error instanceof OsmVersionConflictError) || attempt >= 2) throw error;
        setUploadStatus('Объекты изменились в OSM — обновляем версии и сливаем правки…');
        const resolution = await resolveOsmUploadConflicts(error.conflicts);
        conflictNotices.push(...resolution.notices, ...resolution.warnings);
        // Пакет правок пересобираем из уже обновлённых локальных данных и pending-частей.
        const xml = await collectChangesXml({ assumeSplitConfirmed: true });
        if (!xml) throw new Error('Не удалось пересобрать пакет правок после обновления версий');
        const converted = osmChangeFromOsm(xml);
        if (converted.total === 0) throw new Error('После обновления версий в пакете не осталось изменений');
        uploadPendingXml = converted.xml;
        sentXml = converted.xml;
        const summary = document.getElementById('upload-summary');
        if (summary) {
          summary.textContent = 'Будет создано: ' + converted.created
            + ' · изменено: ' + converted.modified
            + ' · удалено: ' + converted.deleted
            + ' · всего объектов: ' + converted.total;
        }
        setUploadStatus('Версии обновлены (' + resolution.notices.join('; ') + ') — повторяем загрузку…');
      }
    }
    if (!result) throw new Error('Загрузка не выполнена');
    uploadPendingXml = null;
    // Запоминаем целевые маршруты до сброса черновика и очередей.
    const targetOldRouteIds = uploadTargetRouteOldIds(sentXml);
    let syncOk = true;
    let syncError = '';
    try {
      const uploadEffects = applyUploadedOsmChange(sentXml, result.diffResult);
      resetPendingStateAfterUpload(uploadEffects);
    } catch (error) {
      syncOk = false;
      syncError = error instanceof Error ? error.message : String(error);
      console.error('upload sync failed', error);
    }
    const diffEntries = parseOsmDiffResult(result.diffResult);
    const targetRouteIds: number[] = [];
    for (const oldId of targetOldRouteIds) {
      const newId = diffEntries.get('relation:' + oldId)?.newId ?? oldId;
      if (newId > 0 && !targetRouteIds.includes(newId)) targetRouteIds.push(newId);
    }
    const statusEl = document.getElementById('upload-status');
    if (statusEl) {
      statusEl.className = 'feedback-status ok';
      statusEl.textContent = 'Загружено! Пакет правок #' + result.changesetId + ': ';
      const links: Array<{ text: string; href: string }> = [{ text: 'открыть правку', href: result.url }];
      for (const id of targetRouteIds) {
        const ref = data.relations.get(id)?.tags.ref?.trim();
        links.push({ text: ref ? 'маршрут ' + ref : 'маршрут', href: 'https://www.openstreetmap.org/relation/' + id });
      }
      links.push({ text: 'ревертер', href: 'https://revert.monicz.dev/?changesets=' + result.changesetId });
      links.forEach((item, index) => {
        if (index > 0) statusEl.appendChild(document.createTextNode(' · '));
        const link = document.createElement('a');
        link.href = item.href;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = item.text;
        statusEl.appendChild(link);
      });
      const hint = document.createElement('div');
      hint.textContent = syncOk
        ? 'Данные в приложении обновлены (новые id подставлены автоматически) — перезагрузка не нужна, можно продолжать.'
        : 'Загружено, но не удалось обновить локальные данные (' + syncError + '). Обновите страницу (F5).';
      statusEl.appendChild(hint);
      if (conflictNotices.length > 0) {
        const note = document.createElement('div');
        note.textContent = '⚠ Во время загрузки объекты уже были изменены в OSM — версии и данные обновлены, правки слиты: '
          + conflictNotices.join('; ');
        statusEl.appendChild(note);
      }
    }
    const close = document.getElementById('upload-close');
    if (close) close.textContent = 'Закрыть';
    setDriveStatus(syncOk ? 'Загружено в OSM: changeset #' + result.changesetId + ' · данные обновлены' : 'Загружено в OSM: changeset #' + result.changesetId + ' · обновите страницу (F5)');
    setStatus(syncOk ? 'Загружено в OSM: changeset #' + result.changesetId : 'Загружено в OSM: changeset #' + result.changesetId + ' · обновите страницу (F5)');
  } catch (error) {
    setUploadStatus(error instanceof Error ? error.message : String(error), 'error');
    if (confirm) confirm.disabled = false;
  } finally {
    uploading = false;
  }
}

function exportDraft(): void {
  if (!draft || draft.ways.length === 0) {
    setDriveStatus('Сначала проедьте маршрут');
    return;
  }
  const meta = routeExportMeta(draft.mode);
  const xml = buildRouteOsm(draft, data, meta);
  downloadOsm(xml, 'route-' + (meta.ref || 'draft') + '.osm');
  setDriveStatus('Экспортировано: route-' + (meta.ref || 'draft') + '.osm');
}

const COLLAPSED_KEY = 'otc.collapsed';

function loadCollapsed(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    return new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set<string>();
  }
}

const collapsedKeys = loadCollapsed();

function saveCollapsed(): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedKeys]));
  } catch {
    // localStorage может быть недоступен — не критично
  }
}

function layoutPanels(): void {
  const info = document.getElementById('info-panel');
  const panel = document.getElementById('panel');
  if (!info || !panel) return;
  const height = info.getBoundingClientRect().height;
  // На телефоне верхняя панель не должна занимать весь экран — ограничиваем 46vh,
  // чтобы карта и нижняя панель маршрута оставались доступны.
  panel.style.maxHeight = window.innerWidth <= 700
    ? Math.max(160, Math.round(window.innerHeight * 0.46)) + 'px'
    : Math.max(180, window.innerHeight - height - 36) + 'px';
  const routePanel = document.getElementById('route-panel');
  const historyPanel = document.getElementById('history-panel');
  const historyRect = historyPanel ? historyPanel.getBoundingClientRect() : null;
  const historyHeight = historyRect && historyRect.height > 0 ? Math.round(historyRect.height) : 0;
  const controls = document.querySelector('.maplibregl-ctrl-bottom-right') as HTMLElement | null;
  if (window.innerWidth > 700) {
    // История правок — отдельная панель внизу справа; панель маршрутов и кнопки карты
    // поднимаются/укорачиваются, чтобы не перекрываться с ней.
    if (routePanel) {
      routePanel.style.maxHeight = historyHeight > 0
        ? Math.max(200, window.innerHeight - 12 - 12 - historyHeight - 8) + 'px'
        : '';
    }
    if (controls) controls.style.bottom = historyHeight > 0 ? Math.round(historyHeight + 24) + 'px' : '';
  } else {
    if (routePanel) routePanel.style.maxHeight = '';
    if (controls) controls.style.bottom = Math.max(0, Math.round(height) + 18) + 'px';
  }
  positionMasterDock();
}

function attachToggle(
  target: HTMLElement,
  key: string,
  button: HTMLButtonElement,
  mode: 'section' | 'panel' = 'section',
): void {
  const apply = (): void => {
    const isCollapsed = collapsedKeys.has(key);
    if (mode === 'panel') target.classList.toggle('minimized', isCollapsed);
    else target.classList.toggle('collapsed', isCollapsed);
    button.textContent = isCollapsed ? (mode === 'panel' ? '▣' : '+') : '−';
    button.title = isCollapsed ? 'Развернуть' : 'Свернуть в квадратик';
  };
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (collapsedKeys.has(key)) collapsedKeys.delete(key);
    else collapsedKeys.add(key);
    saveCollapsed();
    apply();
    layoutPanels();
  });
  apply();
}

function makeSectionCollapsible(section: HTMLElement, key: string, fallbackTitle: string): void {
  if (section.querySelector(':scope > .sec-toggle')) return;
  const source = section.querySelector(':scope > label, :scope > h3, :scope > h2');
  const title = document.createElement('div');
  title.className = 'sec-title';
  title.textContent = (source?.textContent || fallbackTitle).trim();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sec-toggle';
  section.append(title, button);
  section.classList.add('collapsible');
  attachToggle(section, key, button);
}

function makePanelCollapsible(panel: HTMLElement, header: HTMLElement, key: string): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'panel-toggle';
  header.appendChild(button);
  attachToggle(panel, key, button, 'panel');
}

function makeInfoCollapsible(panel: HTMLElement, key: string): void {
  const header = panel.querySelector('header');
  if (!header) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sec-toggle';
  header.appendChild(button);
  attachToggle(panel, key, button, 'section');
}

function setupCollapse(): void {
  const left = document.getElementById('panel');
  const right = document.getElementById('route-panel');
  const info = document.getElementById('info-panel');
  if (info) makeInfoCollapsible(info, 'panel.info');
  if (left) {
    const header = left.querySelector('header');
    if (header) makePanelCollapsible(left, header as HTMLElement, 'panel.left');
    left.querySelectorAll<HTMLElement>(':scope > section').forEach((section, index) => {
      const key = 'left.' + (section.id || section.className.split(' ')[0] || String(index));
      makeSectionCollapsible(section, key, 'Раздел');
    });
  }
  if (right) {
    const header = right.querySelector('header');
    if (header) makePanelCollapsible(right, header as HTMLElement, 'panel.right');
    right.querySelectorAll<HTMLElement>(':scope > section, :scope > .route-list').forEach((section, index) => {
      const key = 'right.' + (section.id || section.className.split(' ')[0] || String(index));
      makeSectionCollapsible(section, key, 'Список маршрутов');
    });
  }
  const history = document.getElementById('history-panel');
  if (history) {
    const header = history.querySelector('header');
    if (header) makePanelCollapsible(history, header as HTMLElement, 'panel.history');
  }
  const tipPanel = document.getElementById('tip-panel');
  const tipToggle = document.getElementById('tip-toggle') as HTMLButtonElement | null;
  if (tipPanel && tipToggle) attachToggle(tipPanel, 'panel.tip', tipToggle, 'section');
}


interface RunStop {
  distance: number;
  name: string;
  nodeId: number;
}

interface RouteRun {
  coords: [number, number][];
  cum: number[];
  total: number;
  stops: RunStop[];
  distance: number;
  paused: boolean;
  atStop: boolean;
  next: number;
  raf: number;
  last: number;
  speed: number;
  /** Автопросмотр: до какого времени стоим на остановке. */
  holdUntil?: number;
  /** Ручная пауза (кнопка «Пауза»). */
  manualPaused?: boolean;
  /** Тип транспорта для деталей (рога, токоприёмник, электробус). */
  vehicle?: VehicleKind;
  /** Номер маршрута на крыше транспорта. */
  roofLabel?: string;
  /** Цвета софитов из тегов маршрута. */
  colors?: string[];
  /** Цвет кузова по ливрее города/вида транспорта. */
  liveryBody?: string;
  /** Цвет крыши по ливрее (если задан). */
  liveryRoof?: string;
  /** roundtrip=yes: после конца маршрута продолжаем с начала бесконечно. */
  loop?: boolean;
  /** Круглый маршрут: стоянка на конечной уже отработана (водитель размялся). */
  terminalLayover?: boolean;
  /** Линейный маршрут: когда закончить разминку на конечной и убрать транспорт с карты. */
  terminalHideAt?: number;
  /** Транспорт уже скрыт после разминки на конечной (вернётся при «назад»). */
  vehicleHidden?: boolean;
  /** Дистанции-границы между связными кусками: там «телепорт» на следующий кусок. */
  teleports?: number[];
  teleportIndex?: number;
  teleportHoldUntil?: number;
}

/** Тип транспорта по группе маршрута: троллейбус, трамвай, электробус или автобус. */
function vehicleForGroup(group: RouteGroup): VehicleKind {
  if (group.mode === 'bicycle') return 'bike';
  if (group.mode === 'horse') return 'horse';
  if (group.mode === 'ski') return 'skier';
  if (group.mode === 'foot') {
    const raw = (group.relation.tags.route ?? '').toLowerCase();
    if (raw.split(';').some((part) => part.trim() === 'hiking')) return 'hiker';
    return 'walker';
  }
  if (group.mode === 'tram' || group.mode === 'rail') return 'tram';
  if (group.mode === 'trolleybus') return 'trolleybus';
  const tags = group.relation.tags;
  const text = (tags.name ?? '') + ' ' + (tags.ref ?? '') + ' ' + (tags.from ?? '') + ' ' + (tags.to ?? '');
  if (tags.electric_bus === 'yes' || tags.bus === 'electric' || /электробус/i.test(text)) return 'ebus';
  return 'bus';
}

let routeRun: RouteRun | null = null;
const ROUTE_AUTO_KEY = 'otc.routeAuto';
let routeAuto = false;
try { routeAuto = localStorage.getItem(ROUTE_AUTO_KEY) === '1'; } catch { /* приватный режим */ }

function setRouteAuto(on: boolean): void {
  routeAuto = on;
  try { localStorage.setItem(ROUTE_AUTO_KEY, on ? '1' : '0'); } catch { /* не критично */ }
  const button = document.getElementById('route-auto');
  button?.classList.toggle('active', on);
  button?.setAttribute('aria-pressed', String(on));
  if (on && routeRun?.atStop) runForward();
}
const disabledRoutes = new Set<number>();

function projectDistance(coords: [number, number][], cum: number[], point: [number, number]): number {
  let best = Infinity;
  let bestDistance = 0;
  const latRad = (point[1] * Math.PI) / 180;
  const mx = (lon: number): number => lon * 111320 * Math.cos(latRad);
  const my = (lat: number): number => lat * 110540;
  const px = mx(point[0]);
  const py = my(point[1]);
  for (let i = 1; i < coords.length; i++) {
    const ax = mx(coords[i - 1][0]);
    const ay = my(coords[i - 1][1]);
    const bx = mx(coords[i][0]);
    const by = my(coords[i][1]);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const qx = ax + dx * t;
    const qy = ay + dy * t;
    const d = Math.hypot(px - qx, py - qy);
    if (d < best) {
      best = d;
      bestDistance = cum[i - 1] + Math.sqrt(len2) * t;
    }
  }
  return bestDistance;
}

function distancePointToLineMeters(point: LonLat, line: LonLat[]): number {
  const latRad = (point[1] * Math.PI) / 180;
  const kx = 111320 * Math.cos(latRad);
  const ky = 110540;
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][0] - point[0]) * kx;
    const ay = (line[i - 1][1] - point[1]) * ky;
    const bx = (line[i][0] - point[0]) * kx;
    const by = (line[i][1] - point[1]) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(ax + dx * t, ay + dy * t);
    if (d < best) best = d;
  }
  return best;
}

/**
 * Маршрут для одиночного просмотра. Если отношение состоит из нескольких
 * несвязных кусков (дырки/разрывы в OSM), берём ОДИН связный кусок — ближайший
 * к точке старта, иначе самый длинный; иначе моделька «срезала бы углы»,
 * прыгая по прямой между концами разных кусков.
 */
function buildRun(group: RouteGroup, preferPoint?: LonLat | null): RouteRun | null {
  const rawLines = routeLines(group.relation, data).filter((line) => line.length >= 2);
  if (rawLines.length === 0) return null;
  const transit = group.mode === 'bus' || group.mode === 'tram' || group.mode === 'trolleybus' || group.mode === 'rail';
  let ordered: LonLat[][];
  if (transit) {
    // Общественный транспорт: никаких телепортов между несвязными кусками
    // (иначе после конечной можно «прыгнуть» в начало маршрута из-за короткого
    // обрывка-заглушки в OSM). Берём один самый длинный связный кусок.
    let best = rawLines[0];
    let bestLen = -1;
    for (const line of rawLines) {
      let len = 0;
      for (let i = 1; i < line.length; i++) len += distanceMeters(line[i - 1], line[i]);
      if (len > bestLen) {
        bestLen = len;
        best = line;
      }
    }
    ordered = [best];
  } else {
    // Тропы/вело/конные: можно пройти все куски по очереди; если задана точка
    // старта — начинаем с ближайшего куска, иначе с самого длинного.
    let startIndex = 0;
    if (rawLines.length > 1) {
      if (preferPoint) {
        let bestDist = Infinity;
        for (let index = 0; index < rawLines.length; index++) {
          const d = distancePointToLineMeters(preferPoint, rawLines[index]);
          if (d < bestDist) {
            bestDist = d;
            startIndex = index;
          }
        }
      } else {
        let bestLen = -1;
        for (let index = 0; index < rawLines.length; index++) {
          let len = 0;
          for (let i = 1; i < rawLines[index].length; i++) len += distanceMeters(rawLines[index][i - 1], rawLines[index][i]);
          if (len > bestLen) {
            bestLen = len;
            startIndex = index;
          }
        }
      }
    }
    // Куски идут по порядку, начиная с выбранного; между несвязными кусками —
    // нулевая дистанция-граница (телепорт), без прямой линии-перемычки.
    ordered = [...rawLines.slice(startIndex), ...rawLines.slice(0, startIndex)];
  }
  const coords: [number, number][] = [];
  const cum: number[] = [];
  const teleports: number[] = [];
  let total = 0;
  for (let li = 0; li < ordered.length; li++) {
    const line = ordered[li];
    for (let p = 0; p < line.length; p++) {
      if (p === 0 && li > 0) teleports.push(total);
      if (p > 0) total += distanceMeters(line[p - 1], line[p]);
      coords.push([line[p][0], line[p][1]]);
      cum.push(total);
    }
  }
  if (coords.length < 2) return null;
  const stops: RunStop[] = [];
  for (const member of group.relation.members) {
    if (member.type !== 'node' || !isStopRole(member.role)) continue;
    const node = data.nodes.get(member.ref);
    const point = liveNodePoint(member.ref);
    if (!node || !point) continue;
    stops.push({
      distance: projectDistance(coords, cum, point),
      name: node.tags.name ?? ('Остановка ' + node.id),
      nodeId: node.id,
    });
  }
  stops.sort((left, right) => left.distance - right.distance);
  const unique: RunStop[] = [];
  for (const stop of stops) {
    if (!unique.length || stop.distance - unique[unique.length - 1].distance > 5) unique.push(stop);
  }
  return {
    coords,
    cum,
    total,
    teleports,
    teleportIndex: 0,
    stops: unique,
    distance: 0,
    paused: false,
    atStop: false,
    next: 0,
    raf: 0,
    last: 0,
    speed: 80,
  };
}

/** Сбросить курсор следующей границы-телепорта по текущей дистанции. */
function resetTeleportCursor(run: RouteRun): void {
  const teleports = run.teleports ?? [];
  const index = teleports.findIndex((boundary) => boundary > run.distance + 0.01);
  run.teleportIndex = index < 0 ? teleports.length : index;
  run.teleportHoldUntil = 0;
}

let teleportFlashTimer: number | undefined;
function flashTeleport(): void {
  let el = document.getElementById('teleport-flash');
  if (!el) {
    el = document.createElement('div');
    el.id = 'teleport-flash';
    el.className = 'teleport-flash';
    el.textContent = '⚡';
    document.body.appendChild(el);
  }
  el.classList.remove('show');
  void (el as HTMLElement).offsetWidth;
  el.classList.add('show');
  window.clearTimeout(teleportFlashTimer);
  teleportFlashTimer = window.setTimeout(() => el?.classList.remove('show'), 480);
}

function pointOnRun(run: RouteRun, distance: number): { lon: number; lat: number; heading: number } {
  let i = 1;
  while (i < run.cum.length - 1 && run.cum[i] < distance) i++;
  const segLength = run.cum[i] - run.cum[i - 1] || 1;
  const t = Math.max(0, Math.min(1, (distance - run.cum[i - 1]) / segLength));
  const a = run.coords[i - 1];
  const b = run.coords[i];
  const lon = a[0] + (b[0] - a[0]) * t;
  const lat = a[1] + (b[1] - a[1]) * t;
  const heading = Math.atan2(
    (b[0] - a[0]) * Math.cos((lat * Math.PI) / 180),
    b[1] - a[1],
  ) * 180 / Math.PI;
  return { lon, lat, heading: (heading + 360) % 360 };
}

/** Кнопка «ехать» на карте, когда запуск маршрута ждёт на остановке. */
function showRunGo(): void {
  const run = routeRun;
  const actions = document.getElementById('junction-actions') as HTMLDivElement | null;
  if (!run || !actions) return;
  const pose = pointOnRun(run, Math.min(run.total, run.distance + 22));
  actions.textContent = '';
  const button = document.createElement('button');
  button.textContent = '▶';
  button.title = 'ехать дальше';
  button.dataset.lng = String(pose.lon);
  button.dataset.lat = String(pose.lat);
  button.addEventListener('click', () => runForward());
  actions.appendChild(button);
  actions.classList.remove('hidden');
  positionJunctionActions();
}

function hideRunGo(): void {
  document.getElementById('junction-actions')?.classList.add('hidden');
}

let runBoardKey = '';
/** Узел остановки, которую сейчас показывает табло (для подсветки в списке остановок). */
let boardStopNodeId: number | null = null;
let stopHighlightKey = '';
let followJumping = false;

/** Слежение за едущей моделькой в режиме «Транспорт» (захват кликом). */
interface FleetFollow {
  /** Стабильный ключ модельки: group.key + '#' + индекс. */
  id: string;
  /** Ключ маршрута, к которому относится моделька. */
  key: string;
  /** Остановки, спроецированные на ту же линию (самую длинную), по которой едет моделька. */
  stops: RunStop[];
  total: number;
  lastHeading: number;
  cur: RunStop | null;
  next: RunStop | null;
  /** Остановка после следующей (для второй строки табло, как в одиночном просмотре). */
  next2: RunStop | null;
  raf: number;
  misses: number;
}
let fleetFollow: FleetFollow | null = null;

/** Остановки маршрута на его самой длинной линии — так же, как едет моделька в Fleet3DLayer. */
function buildFollowStops(group: RouteGroup): { stops: RunStop[]; total: number } {
  let best: LonLat[] | null = null;
  let bestLen = 0;
  for (const line of routeLines(group.relation, data)) {
    if (line.length < 2) continue;
    let len = 0;
    for (let i = 1; i < line.length; i++) len += distanceMeters(line[i - 1], line[i]);
    if (len > bestLen) { bestLen = len; best = line; }
  }
  const coords: [number, number][] = best ? best.map((point) => [point[0], point[1]]) : [];
  if (coords.length < 2) return { stops: [], total: 0 };
  const cum: number[] = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distanceMeters(coords[i - 1], coords[i]));
  const stops: RunStop[] = [];
  for (const member of group.relation.members) {
    if (member.type !== 'node' || !isStopRole(member.role)) continue;
    const node = data.nodes.get(member.ref);
    const point = liveNodePoint(member.ref);
    if (!node || !point) continue;
    stops.push({
      distance: projectDistance(coords, cum, point),
      name: node.tags.name ?? ('Остановка ' + node.id),
      nodeId: node.id,
    });
  }
  stops.sort((left, right) => left.distance - right.distance);
  const unique: RunStop[] = [];
  for (const stop of stops) {
    if (!unique.length || stop.distance - unique[unique.length - 1].distance > 5) unique.push(stop);
  }
  return { stops: unique, total: cum[cum.length - 1] };
}

/** Отпустить слежение за моделькой: снять подсветку, скрыть табло, остановить камеру. */
function releaseFleetFollow(message = false): void {
  if (!fleetFollow) return;
  cancelAnimationFrame(fleetFollow.raf);
  fleetFollow = null;
  fleet3d.setFollowed(null);
  updateRunBoard();
  if (message) setDriveStatus('Слежение отпущено');
}

/** Схватить модельку: выбрать её маршрут, подсветить её и повести за ней камеру и табло. */
function startFleetFollow(pick: FleetPick): void {
  if (!fleetActive()) return;
  const group = visibleGroups().find((entry) => entry.key === pick.key);
  if (!group) return;
  if (fleetFollow) cancelAnimationFrame(fleetFollow.raf);
  const built = buildFollowStops(group);
  fleetFollow = {
    id: pick.id,
    key: pick.key,
    stops: built.stops,
    total: built.total,
    lastHeading: fleet3d.followState()?.heading ?? 0,
    cur: null,
    next: null,
    next2: null,
    raf: 0,
    misses: 0,
  };
  fleet3d.setFollowed(pick.id);
  // Панель маршрута и его остановки — как при ручном выборе; ensureFullRelation вызовется внутри.
  selectRoute(group.key);
  setDriveStatus('Следим за «' + group.label + '» (' + group.name + ') · Esc или клик по пустому месту — отпустить');
  followFrame();
}

function followFrame(): void {
  const follow = fleetFollow;
  if (!follow) return;
  if (!fleetActive() || routeRun || uiMode !== 'view') {
    releaseFleetFollow(false);
    return;
  }
  const state = fleet3d.followState();
  if (!state || state.id !== follow.id) {
    // Пересборка слоя идёт синхронно в setData, но если модельку убрали (выключили маршрут) — отпускаем.
    follow.misses += 1;
    if (follow.misses > 30) {
      releaseFleetFollow();
      setDriveStatus('Моделька пропала с карты — слежение отпущено');
      return;
    }
    follow.raf = requestAnimationFrame(followFrame);
    return;
  }
  follow.misses = 0;
  const group = visibleGroups().find((entry) => entry.key === follow.key) ?? null;
  if (!group) {
    releaseFleetFollow(false);
    return;
  }
  // После догрузки полного отношения линия могла удлиниться — пересчитываем остановки под неё.
  if (Math.abs(state.total - follow.total) > 1) {
    const built = buildFollowStops(group);
    follow.stops = built.stops;
    follow.total = built.total;
  }
  const d = state.distance;
  let cur: RunStop | null = null;
  let next: RunStop | null = null;
  let next2: RunStop | null = null;
  for (const stop of follow.stops) {
    if (stop.distance <= d + 0.5) cur = stop;
  }
  for (let i = 0; i < follow.stops.length; i++) {
    if (follow.stops[i].distance > d + 4) {
      next = follow.stops[i];
      // Маршрут замкнут (моделька едет по кругу): после последней — первая следующего круга.
      next2 = follow.stops.length > 1 ? follow.stops[(i + 1) % follow.stops.length] : null;
      break;
    }
  }
  if (!cur) cur = follow.stops[follow.stops.length - 1] ?? null;
  if (!next) {
    next = follow.stops[0] ?? null;
    next2 = follow.stops.length > 1 ? follow.stops[1] : null;
  }
  follow.cur = cur;
  follow.next = next;
  follow.next2 = next2;
  // Курс берём по кратчайшей дуге, чтобы на замыкании петли (0° ↔ 360°) камера не крутилась впустую.
  let delta = (((state.heading - follow.lastHeading) % 360) + 540) % 360 - 180;
  if (!Number.isFinite(delta)) delta = 0;
  follow.lastHeading += delta;
  followJumping = true;
  try {
    // Зум и наклон не трогаем — пользователь может приближать/отдалять во время слежения.
    map.jumpTo({ center: [state.lon, state.lat], bearing: follow.lastHeading });
  } finally {
    followJumping = false;
  }
  if (!routeRun) prefetchDriveArea([state.lon, state.lat], follow.lastHeading);
  updateRunBoard();
  follow.raf = requestAnimationFrame(followFrame);
}

/** Табло сверху по центру: [номер маршрута] текущая остановка / следующая. */
function updateRunBoard(): void {
  const board = document.getElementById('run-board');
  if (!board) return;
  const run = routeRun;
  const follow = run ? null : fleetFollow;
  if (!run && !follow) {
    boardStopNodeId = null;
    if (runBoardKey !== '') {
      runBoardKey = '';
      board.classList.add('hidden');
      board.textContent = '';
    }
    syncBoardStopList();
    return;
  }
  let atEnd = false;
  let stateTag = 'f';
  let curName = '';
  let nextName = '';
  if (run) {
    const holding = (run.holdUntil ?? 0) > performance.now();
    const atStopNow = run.atStop || holding;
    atEnd = !atStopNow && run.distance >= run.total - 0.5;
    let curIdx: number;
    let nextIdx: number;
    if (atStopNow) {
      curIdx = run.atStop ? run.next : run.next - 1;
      nextIdx = curIdx + 1;
    } else if (atEnd) {
      curIdx = run.stops.length - 1;
      nextIdx = -1;
    } else {
      curIdx = run.next;
      nextIdx = run.next + 1;
    }
    curName = run.stops[curIdx]?.name ?? '';
    nextName = nextIdx >= 0 ? run.stops[nextIdx]?.name ?? '' : '';
    if (!nextName && atEnd) nextName = 'конец маршрута';
    stateTag = atStopNow ? 's' : 'm';
    boardStopNodeId = run.stops[curIdx]?.nodeId ?? null;
  } else if (follow) {
    // Как в одиночном просмотре маршрута: главная строка — следующая (предстоящая) остановка,
    // вторая — та, что после неё, а не уже проеханная.
    curName = follow.next?.name ?? '';
    nextName = follow.next2?.name ?? '';
    boardStopNodeId = follow.next?.nodeId ?? null;
  }
  const group = selectedGroup() ?? (follow ? visibleGroups().find((entry) => entry.key === follow.key) ?? null : null);
  const key = [run ? 'r' : 'f', group?.key ?? follow?.key ?? '', group?.label ?? '', group?.color ?? '', (group?.colors ?? []).join(','), curName, nextName, atEnd ? '1' : '0', stateTag].join('\u0001');
  if (key === runBoardKey) {
    syncBoardStopList();
    return;
  }
  runBoardKey = key;
  board.textContent = '';
  board.classList.remove('hidden');
  const box = document.createElement('div');
  box.className = 'rb-stops';
  const now = document.createElement('div');
  now.className = 'rb-now';
  now.textContent = curName || (group?.name ?? '');
  const nxt = document.createElement('div');
  nxt.className = 'rb-next';
  nxt.textContent = nextName;
  box.append(now, nxt);
  // Цветные точки — только по реальным цветам из OSM (colour / colour:route_bulb),
  // даже если цвет один; если тега цвета нет — точки нет (фон плашки — просто палитра).
  const palette = group?.osmColors ?? [];
  if (palette.length > 0) {
    const dots = document.createElement('span');
    dots.className = 'rb-dots';
    for (const color of palette.slice(0, 6)) {
      const dot = document.createElement('i');
      dot.style.background = color;
      dots.appendChild(dot);
    }
    board.append(dots);
  }
  board.append(box);
  syncBoardStopList();
}

/** Подсветить в списке остановок ту, что показывает табло, и прокрутить список к ней. */
function syncBoardStopList(): void {
  const box = document.getElementById('route-stops');
  if (!box) return;
  const key = (selectedRouteKey ?? '') + '|' + (boardStopNodeId ?? '');
  if (key === stopHighlightKey) return;
  stopHighlightKey = key;
  let current: HTMLElement | null = null;
  for (const row of Array.from(box.querySelectorAll<HTMLElement>('.row[data-stop-node]'))) {
    const active = boardStopNodeId !== null && row.dataset.stopNode === String(boardStopNodeId);
    row.classList.toggle('current', active);
    if (active) current = row;
  }
  if (!current) return;
  const boxRect = box.getBoundingClientRect();
  const rowRect = current.getBoundingClientRect();
  if (rowRect.top < boxRect.top + 2 || rowRect.bottom > boxRect.bottom - 2) {
    const target = box.scrollTop + (rowRect.top - boxRect.top) - (boxRect.height - rowRect.height) / 2;
    if (typeof box.scrollTo === 'function') box.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
    else box.scrollTop = Math.max(0, target);
  }
}

function runFrame(now: number): void {
  const run = routeRun;
  if (!run) return;
  const dt = run.last ? Math.min(0.1, (now - run.last) / 1000) : 0;
  run.last = now;
  if (!run.paused && !run.manualPaused) {
    if (run.teleportHoldUntil) {
      if (now < run.teleportHoldUntil) {
        updateRunBoard();
        run.raf = requestAnimationFrame(runFrame);
        return;
      }
      run.teleportHoldUntil = 0;
      // Появляемся уже в начале следующего связного куска.
      run.distance += 0.2;
      run.atStop = false;
      const ni = run.stops.findIndex((stop) => stop.distance > run.distance + 1);
      run.next = ni < 0 ? run.stops.length : ni;
      setDriveStatus('⚡ Телепорт · едем дальше');
    }
    const nextStop = run.stops[run.next];
    let speed = run.speed;
    // автопросмотр: перед остановкой притормаживаем, у остановки — короткая пауза
    if (routeAuto && nextStop) {
      const left = nextStop.distance - run.distance;
      if (left > 0 && left < 45) speed *= 0.3;
    }
    if (run.holdUntil) {
      if (now < run.holdUntil) speed = 0;
      else { run.holdUntil = 0; setDriveStatus('Автопросмотр · едем по маршруту'); }
    }
    run.distance += speed * dt;
    const teleports = run.teleports ?? [];
    const teleportIndex = run.teleportIndex ?? 0;
    if (teleportIndex < teleports.length && run.distance > teleports[teleportIndex]) {
      // Дошли до конца связного куска — эффект телепорта на следующий кусок.
      run.distance = teleports[teleportIndex];
      run.teleportIndex = teleportIndex + 1;
      run.teleportHoldUntil = now + 450;
      run.atStop = false;
      hideRunGo();
      flashTeleport();
      bus3d.setBus(null, null, 0, null);
      setDriveStatus('⚡ Телепорт на следующий участок…');
      updateRunBoard();
      run.raf = requestAnimationFrame(runFrame);
      return;
    }
    if (nextStop && run.distance >= nextStop.distance) {
      run.distance = nextStop.distance;
      if (routeAuto) {
        run.next += 1;
        run.holdUntil = now + 1400;
        setDriveStatus('Остановка «' + nextStop.name + '» · пауза · автопросмотр');
      } else {
        run.paused = true;
        run.atStop = true;
        showRunGo();
        setDriveStatus('Остановка «' + nextStop.name + '» · ▶ на карте или «вперёд» — ехать дальше');
      }
    } else if (run.distance >= run.total) {
      if (run.loop && run.total > 0) {
        if (!run.terminalLayover) {
          // Круговой маршрут: на конечной тоже делаем стоянку — водитель выходит размяться.
          run.distance = run.total;
          run.next = run.stops.length;
          run.atStop = false;
          run.terminalLayover = true;
          run.holdUntil = now + 5000;
          hideRunGo();
          setDriveStatus('Конечная · водитель разминается');
          updateRunBoard();
          // Не выходим: ниже выставим позу и покажем водителя на разминке.
        } else if ((run.holdUntil ?? 0) > now) {
          // Ещё стоим на конечной — оставляем distance=total и ждём конца стоянки.
        } else {
          // Стоянка закончилась — едем следующий круг.
          run.distance %= run.total;
          run.next = 0;
          run.atStop = false;
          run.terminalLayover = false;
          resetTeleportCursor(run);
          hideRunGo();
          setDriveStatus('Круг завершён · едем дальше');
        }
      } else {
        run.distance = run.total;
        run.paused = true;
        run.atStop = false;
        hideRunGo();
        setDriveStatus('Конец маршрута');
      }
    }
  }
  if (run.vehicleHidden) {
    updateRunBoard();
    run.raf = requestAnimationFrame(runFrame);
    return;
  }
  const pose = pointOnRun(run, run.distance);
  const figureRun = isFigureVehicle(run.vehicle);
  // Конечная: на паузе/в конце маршрута водитель выходит из машины и разминается рядом.
  const atTerminalStop = run.atStop && run.next >= run.stops.length - 1;
  const atTerminalHold = (run.holdUntil ?? 0) > now && run.next >= run.stops.length;
  const atRouteEnd = run.distance >= run.total - 0.5;
  const terminalBreak = (run.paused || (run.holdUntil ?? 0) > now)
    && (atTerminalStop || atTerminalHold || atRouteEnd);
  if (terminalBreak && !run.loop) {
    if (!run.terminalHideAt) run.terminalHideAt = now + 5000;
    if (now >= run.terminalHideAt) {
      // Линейный маршрут: водитель размялся — транспорт уезжает с карты (как будто в депо).
      run.vehicleHidden = true;
      run.paused = true;
      run.atStop = false;
      run.holdUntil = 0;
      run.distance = run.total;
      run.next = run.stops.length;
      hideRunGo();
      bus3d.setBus(null, null, 0, null);
      setDriveStatus('Конец маршрута');
      updateRunBoard();
      run.raf = requestAnimationFrame(runFrame);
      return;
    }
  } else if (!terminalBreak) {
    run.terminalHideAt = 0;
  }
  bus3d.setBus(pose.lon, pose.lat, pose.heading, run.vehicle ?? 'bus', figureRun ? [] : (run.colors ?? []), run.liveryBody, run.liveryRoof, terminalBreak, figureRun ? '' : (run.roofLabel ?? ''));
  if (!driving) map.jumpTo({ center: [pose.lon, pose.lat] });
  if (!run.paused && !run.manualPaused) prefetchDriveArea([pose.lon, pose.lat], pose.heading);
  updateRunBoard();
  run.raf = requestAnimationFrame(runFrame);
}

function stopRouteRun(message = true): void {
  if (!routeRun) return;
  cancelAnimationFrame(routeRun.raf);
  routeRun = null;
  document.getElementById('route-stop')?.classList.remove('active');
  hideRunGo();
  updateRunBoard();
  bus3d.setBus(null, null, 0, null);
  if (message) setDriveStatus('Запуск остановлен');
  updateRunButtons();
}

async function startRouteRun(fromDistance = 0, fromCamera = false, hintPoint?: LonLat | null): Promise<void> {
  const group = selectedGroup();
  if (!group) {
    setDriveStatus('Сначала выберите маршрут');
    return;
  }
  stopRouteRun(false);
  releaseFleetFollow(false);
  // Одиночный автобус-просмотр не смешиваем с общим слоем транспорта.
  if (uiMode === 'view' && viewFleet !== 'lines') setViewFleet('lines');
  setDriveStatus('Загружаем линию маршрута…');
  await ensureFullRelation(group.key);
  const fresh = selectedGroup() ?? group;
  const preferPoint: LonLat | null = fromCamera
    ? [map.getCenter().lng, map.getCenter().lat]
    : (hintPoint ?? null);
  const run = buildRun(fresh, preferPoint);
  if (!run) {
    setDriveStatus('Не удалось построить линию маршрута');
    return;
  }
  run.vehicle = vehicleForGroup(fresh);
  run.roofLabel = (fresh.ref || fresh.label || '').trim();
  const roundtrip = (fresh.relation.tags.roundtrip ?? '').trim().toLowerCase();
  run.loop = roundtrip === 'yes' || roundtrip === 'true' || roundtrip === '1';
  const livery = liveryForGroup(fresh, run.coords[0] ?? null);
  run.liveryBody = livery.body;
  run.liveryRoof = livery.roof;
  const figureRun = isFigureVehicle(run.vehicle);
  // У не-ОТ фигурок нет софитов; для ОТ — colour:route_bulb (или colour) по порядку тега.
  run.colors = figureRun ? [] : (fresh.bulbColors ?? []).slice(0, 2);
  run.speed = ROUTE_SPEED_BASE * viewSpeed;
  if (fromCamera) {
    // Старт с ближайшей к центру экрана точки маршрута — не обязательно с начала.
    const center = map.getCenter();
    fromDistance = projectDistance(run.coords, run.cum, [center.lng, center.lat]);
  }
  run.distance = Math.max(0, Math.min(run.total, fromDistance));
  resetTeleportCursor(run);
  if (figureRun && map.getZoom() < 21.4) {
    // Фигурка ~1.8–2.5 м: приближаем камеру, чтобы её было видно.
    const startPose = pointOnRun(run, run.distance);
    map.jumpTo({ center: [startPose.lon, startPose.lat], zoom: 21.6, pitch: 55 });
  }
  const nextIndex = run.stops.findIndex((stop) => stop.distance > run.distance + 1);
  run.next = nextIndex < 0 ? run.stops.length : nextIndex;
  routeRun = run;
  updateRunButtons();
  document.getElementById('route-stop')?.classList.remove('active');
  setDriveStatus('Едем по маршруту «' + fresh.label + '» · «Пауза» или Esc — пауза/выход');
  showTip('viewer', 'Просмотр маршрута', 'Табло сверху показывает текущую и следующую остановку. Кнопки в панели справа — назад, вперёд, пауза и сброс.');
  run.raf = requestAnimationFrame(runFrame);
}

/** Кнопка «Пауза»: поставить/снять паузу; на остановке — поехать дальше. */
function toggleRunPause(): void {
  const run = routeRun;
  if (!run) return;
  if (run.paused) {
    runForward();
    return;
  }
  run.manualPaused = !run.manualPaused;
  document.getElementById('route-stop')?.classList.toggle('active', !!run.manualPaused);
  if (run.manualPaused) {
    setDriveStatus('Пауза · «Пауза» или «вперёд ▶» — продолжить');
  } else {
    if (run.holdUntil && run.holdUntil <= performance.now()) run.holdUntil = 0;
    setDriveStatus('Едем дальше');
  }
  syncPlaybackBar();
}

function runForward(): void {
  const run = routeRun;
  if (!run) return;
  if (run.distance >= run.total - 0.5) {
    setDriveStatus('Конец маршрута');
    return;
  }
  if (run.atStop) {
    run.atStop = false;
    run.next += 1;
  }
  run.paused = false;
  run.manualPaused = false;
  document.getElementById('route-stop')?.classList.remove('active');
  hideRunGo();
  setDriveStatus('Едем дальше');
  syncPlaybackBar();
}

function runBack(): void {
  const run = routeRun;
  if (!run) return;
  let previous: RunStop | null = null;
  for (let i = run.stops.length - 1; i >= 0; i--) {
    if (run.stops[i].distance < run.distance - 5) { previous = run.stops[i]; break; }
  }
  run.distance = previous ? previous.distance : Math.max(0, run.distance - 100);
  const nextIndex = run.stops.findIndex((stop) => stop.distance > run.distance + 1);
  run.next = nextIndex < 0 ? run.stops.length : nextIndex;
  run.paused = false;
  run.atStop = false;
  run.manualPaused = false;
  run.vehicleHidden = false;
  run.terminalHideAt = 0;
  resetTeleportCursor(run);
  document.getElementById('route-stop')?.classList.remove('active');
  setDriveStatus('Назад');
}

async function startRunFromStop(nodeId: number): Promise<void> {
  const group = selectedGroup();
  if (!group) return;
  await ensureFullRelation(group.key);
  const fresh = selectedGroup() ?? group;
  const hint: LonLat | null = liveNodePoint(nodeId);
  const run = buildRun(fresh, hint);
  if (!run) return;
  const stop = run.stops.find((item) => item.nodeId === nodeId);
  void startRouteRun(stop ? stop.distance : 0, false, hint);
}

function updateRunButtons(): void {
  const hasRoute = !!selectedGroup();
  const running = !!routeRun;
  const set = (id: string, disabled: boolean): void => {
    const el = document.getElementById(id) as HTMLButtonElement | null;
    if (el) el.disabled = disabled;
  };
  set('route-back', !running);
  set('route-forward', !running);
  set('route-stop', !running);
  set('route-reset', !hasRoute);
  set('route-delete', !hasRoute);
  set('route-disable', !hasRoute);
  syncPlaybackBar();
}

// ── Удаление маршрута из OSM: 3 шага подтверждения ─────────────────────────
interface RouteDeleteContext {
  group: RouteGroup;
  relation: OsmRelation;
  relationId: number;
}
let routeDeleteContext: RouteDeleteContext | null = null;

function setRouteDeleteStep(step: 1 | 2 | 3 | 'blocked'): void {
  for (const [id, value] of [
    ['route-delete-step-1', 1],
    ['route-delete-step-2', 2],
    ['route-delete-step-3', 3],
    ['route-delete-step-blocked', 'blocked'],
  ] as const) {
    document.getElementById(id)?.classList.toggle('hidden', value !== step);
  }
}

function closeRouteDeleteModal(): void {
  document.getElementById('route-delete-modal')?.classList.add('hidden');
  routeDeleteContext = null;
}

function clearBlockedActions(): void {
  const actions = document.getElementById('route-delete-blocked-actions');
  if (actions) actions.textContent = '';
}

/** Окно «действие/удаление заблокировано» с причиной и рекомендацией сохранить/отменить. */
function openRouteActionBlocked(titleText: string, reason: string): void {
  routeDeleteContext = null;
  const title = document.querySelector<HTMLElement>('#route-delete-step-blocked h3');
  if (title) title.textContent = titleText;
  const reasonEl = document.getElementById('route-delete-blocked-reason');
  if (reasonEl) reasonEl.textContent = reason;
  const advice = document.getElementById('route-delete-blocked-advice');
  if (advice) {
    advice.textContent = 'Рекомендация: сохраните изменения (экспорт .osm или загрузка в OSM) либо отмените их'
      + ' (черновик можно удалить). После этого действие станет доступно.';
  }
  const actions = document.getElementById('route-delete-blocked-actions');
  if (actions) {
    actions.textContent = '';
    const addBtn = (label: string, primary: boolean, action: () => void): void => {
      const btn = document.createElement('button');
      btn.type = 'button';
      if (primary) btn.className = 'primary';
      btn.textContent = label;
      btn.addEventListener('click', action);
      actions.appendChild(btn);
    };
    if (routeModification && !driving) {
      addBtn('Отменить изменение маршрута', true, () => { closeRouteDeleteModal(); cancelModification(); });
    }
    if (routeCopy) {
      addBtn('Отменить создание копии', true, () => { closeRouteDeleteModal(); cancelModifyModal(); });
    }
    if (draft && (draft.ways.length > 0 || draft.stops.length > 0 || draft.path.length > 0)) {
      addBtn('Удалить черновик', true, () => { closeRouteDeleteModal(); deleteDraftFromRepair(); });
    }
    if (pendingRouteSaveNames()) {
      addBtn('Экспорт .osm', true, () => { closeRouteDeleteModal(); void exportAll(); });
      addBtn('⬆ В OSM', true, () => { closeRouteDeleteModal(); void openUploadModal(); });
    }
    addBtn('Закрыть', false, () => closeRouteDeleteModal());
  }
  setRouteDeleteStep('blocked');
  document.getElementById('route-delete-modal')?.classList.remove('hidden');
}

function drawRouteDeletePreview(): void {
  const ctx = routeDeleteContext;
  if (!ctx) return;
  const face = document.getElementById('route-delete-face') as HTMLCanvasElement | null;
  if (face) drawRouteFace(face, faceOverrideFromProps(ctx.relation, undefined));
  const canvas = document.getElementById('route-delete-canvas') as HTMLCanvasElement | null;
  if (!canvas) return;
  const lines = routeLines(ctx.relation, data);
  const stops = routeStopPoints(ctx.relation);
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(300, Math.round(rect.width || canvas.clientWidth || 900));
  const cssH = Math.max(180, Math.round(rect.height || canvas.clientHeight || 600));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.min(2800, Math.round(cssW * dpr));
  const H = Math.min(2000, Math.round(cssH * dpr));
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const g = canvas.getContext('2d');
  if (!g) return;
  g.clearRect(0, 0, W, H);
  g.fillStyle = '#0d1522';
  g.fillRect(0, 0, W, H);
  const allPts = lines.flat();
  if (allPts.length === 0 && stops.length === 0) return;
  let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
  for (const [lon, lat] of [...allPts, ...stops]) {
    minLon = Math.min(minLon, lon); maxLon = Math.max(maxLon, lon);
    minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
  }
  const k = Math.max(0.6, Math.min(W, H) / 600);
  const pad = 28 * k;
  const scale = Math.min((W - pad * 2) / Math.max(1e-7, maxLon - minLon), (H - pad * 2) / Math.max(1e-7, maxLat - minLat));
  const ox = (W - (maxLon - minLon) * scale) / 2;
  const oy = (H - (maxLat - minLat) * scale) / 2;
  const tx = (lon: number): number => ox + (lon - minLon) * scale;
  const ty = (lat: number): number => H - oy - (lat - minLat) * scale;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.strokeStyle = '#2f6f8f';
  g.lineWidth = 5 * k;
  for (const line of lines) {
    if (line.length < 2) continue;
    g.beginPath();
    line.forEach((c, i) => { if (i === 0) g.moveTo(tx(c[0]), ty(c[1])); else g.lineTo(tx(c[0]), ty(c[1])); });
    g.stroke();
  }
  for (const p of stops) {
    g.fillStyle = '#f3f7ff';
    g.strokeStyle = '#0d1522';
    g.lineWidth = 1.5 * k;
    g.beginPath();
    g.arc(tx(p[0]), ty(p[1]), 4 * k, 0, Math.PI * 2);
    g.fill();
    g.stroke();
  }
}

function fillRouteDeleteStops(relation: OsmRelation): void {
  const list = document.getElementById('route-delete-stops-list');
  const count = document.getElementById('route-delete-stops-count');
  if (!list) return;
  list.textContent = '';
  const groups = extractStopGroupsForModify(relation);
  const memberLabel = (member: OsmMember): string => {
    if (member.type === 'node') {
      const created = createdStops.find((item) => item.tempId === member.ref);
      const tags = created?.tags ?? liveTagsFor('node', member.ref) ?? data.nodes.get(member.ref)?.tags;
      return created?.name || tags?.name?.trim() || tags?.ref?.trim() || ('node #' + member.ref);
    }
    if (member.type === 'way') {
      const tags = editedWays.get(member.ref) ?? data.ways.get(member.ref)?.tags;
      return tags?.name?.trim() || tags?.ref?.trim() || ('way #' + member.ref);
    }
    return '#' + member.ref;
  };
  if (count) {
    count.textContent = 'Остановок в маршруте: ' + groups.length
      + '. Они останутся в OSM и в других маршрутах.';
  }
  if (groups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'split-row muted';
    empty.textContent = 'В отношении маршрута нет остановок';
    list.appendChild(empty);
    return;
  }
  groups.forEach((group, index) => {
    const stopName = group.stop ? memberLabel(group.stop) : '';
    const platformNames = group.platforms.map(memberLabel);
    let text: string;
    if (stopName && platformNames.length > 0) {
      const platforms = platformNames.filter((name) => name !== stopName);
      text = stopName + ' — остановка + платформа'
        + (platforms.length > 0 ? ' (' + platforms.join(', ') + ')' : '');
    } else if (stopName) {
      text = stopName + ' — остановка';
    } else if (platformNames.length > 0) {
      text = platformNames.join(', ') + ' — платформа';
    } else {
      text = 'объект без названия';
    }
    const row = document.createElement('div');
    row.className = 'split-row';
    const num = document.createElement('b');
    num.textContent = (index + 1) + '. ';
    row.append(num, document.createTextNode(text));
    list.appendChild(row);
  });
}

async function openRouteDeleteFlow(): Promise<void> {
  if (routeStopsEdit) stopRouteStopsEdit(true);
  let group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  const block = routeDeleteBlockReason(group);
  if (block) {
    openRouteActionBlocked('Удаление заблокировано', block);
    return;
  }
  if (!fullRelations.has(group.relation.id)) {
    setStatus('Загружаем полный маршрут…');
    await ensureFullRelation(group.key);
  }
  group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  // Подгружаем возможные route_master, чтобы при удалении убрать маршрут из них.
  ensureMastersForRoute(group.relation, true);
  const masterTask = masterLoads.get(group.relation.id);
  if (masterTask) {
    await Promise.race([
      masterTask,
      new Promise<void>((resolve) => window.setTimeout(resolve, 3500)),
    ]);
  }
  const blockAfter = routeDeleteBlockReason(group);
  if (blockAfter) {
    openRouteActionBlocked('Удаление заблокировано', blockAfter);
    return;
  }
  const relation = data.relations.get(group.relation.id) ?? group.relation;
  routeDeleteContext = { group, relation, relationId: relation.id };
  const stopsCount = extractStopGroupsForModify(relation).length;
  const info = document.getElementById('route-delete-info');
  if (info) {
    const from = relation.tags.from ?? group.relation.tags.from ?? '';
    const to = relation.tags.to ?? group.relation.tags.to ?? '';
    info.textContent = 'Маршрут: ' + group.label + ' · ' + group.name
      + (from || to ? ' · ' + from + ' → ' + to : '')
      + ' · остановок/платформ: ' + stopsCount + ' · relation #' + relation.id;
  }
  fillRouteDeleteStops(relation);
  const finalText = document.getElementById('route-delete-final-text');
  if (finalText) {
    finalText.textContent = relation.id < 0
      ? 'Удалить несохранённый новый маршрут «' + group.name + '»? Он ещё не загружен в OSM — будет убран только из редактора, в базу ничего не отправится.'
      : 'Удалить маршрут «' + group.name + '» (#' + relation.id + ') из OpenStreetMap? '
        + 'Остановки и платформы останутся, удаляется только отношение маршрута.';
  }
  setRouteDeleteStep(1);
  document.getElementById('route-delete-modal')?.classList.remove('hidden');
  requestAnimationFrame(() => drawRouteDeletePreview());
}

function confirmRouteDeletion(): void {
  const ctx = routeDeleteContext;
  if (!ctx) return;
  const freshGroup = visibleGroups().find((entry) => entry.relation.id === ctx.relationId)
    ?? groupRoutes(routeRelations()).find((entry) => entry.relation.id === ctx.relationId)
    ?? null;
  const block = freshGroup ? routeDeleteBlockReason(freshGroup) : '';
  if (block) {
    openRouteActionBlocked('Удаление заблокировано', block);
    return;
  }
  const relation = data.relations.get(ctx.relationId) ?? ctx.relation;
  stopRouteRun(false);
  releaseFleetFollow(false);
  if (relation.id < 0) {
    // Несохранённый новый маршрут/копия: удаляем локально, в OSM ничего не отправляем.
    const id = relation.id;
    const label = relation.tags.name || relation.tags.ref || ('#' + id);
    const removedParts = pendingModifiedRouteXmlParts
      .filter((xml) => pendingXmlPartOwnerId(xml) === id);
    const wasLocal = locallyModifiedRelations.get(id) ?? null;
    const wasInRouteIds = routeIds.includes(id);
    const wasFull = fullRelations.has(id);
    const setCopyDeleted = (deleted: boolean): void => {
      if (deleted) {
        for (let i = pendingModifiedRouteXmlParts.length - 1; i >= 0; i--) {
          if (pendingXmlPartOwnerId(pendingModifiedRouteXmlParts[i]) === id) pendingModifiedRouteXmlParts.splice(i, 1);
        }
        data.relations.delete(id);
        locallyModifiedRelations.delete(id);
        routeIds = routeIds.filter((entry) => entry !== id);
        fullRelations.delete(id);
        if (selectedRouteKey && selectedGroup()?.relation.id === id) {
          selectedRouteKey = null;
          selectedRouteRelationId = null;
          routes3d.setSelected(null, false);
        }
      } else {
        data.relations.set(id, relation);
        locallyModifiedRelations.set(id, wasLocal ?? relation);
        if (wasInRouteIds && !routeIds.includes(id)) routeIds.push(id);
        if (wasFull) fullRelations.add(id);
        for (const xml of removedParts) pendingModifiedRouteXmlParts.push(xml);
      }
      render();
      updateRoutePanel();
      updateRunButtons();
      updateExportButton();
      renderHistory();
      syncRelationUrl();
      scheduleLocalDraftSave();
    };
    closeRouteDeleteModal();
    selectRoute(null);
    setCopyDeleted(true);
    pushHistory('удаление нового маршрута «' + label + '»', () => setCopyDeleted(false), () => setCopyDeleted(true));
    const message = 'Новый несохранённый маршрут «' + label + '» удалён из редактора (в OSM ничего не отправлено)';
    setStatus(message);
    setDriveStatus(message);
    return;
  }
  // Если маршрут входит в route_master — убираем его оттуда, иначе OSM не даст удалить отношение.
  const parentMasterIds = new Set<number>(masterParents.get(relation.id) ?? []);
  for (const master of data.relations.values()) {
    if (isRouteMaster(master) && master.members.some((member) => member.type === 'relation' && member.ref === relation.id)) {
      parentMasterIds.add(master.id);
    }
  }
  const masterChanges: Array<{ masterId: number; before: number[] | undefined }> = [];
  for (const masterId of parentMasterIds) {
    const master = masterRelations.get(masterId) ?? data.relations.get(masterId);
    if (!master || !isRouteMaster(master)) continue;
    const prev = pendingMasterRemovals.get(masterId);
    masterChanges.push({ masterId, before: prev ? [...prev] : undefined });
    const set = new Set(prev ?? []);
    set.add(relation.id);
    pendingMasterRemovals.set(masterId, set);
  }
  const label = relation.tags.name || relation.tags.ref || ('#' + relation.id);
  const wasDisabled = disabledRoutes.has(relation.id);
  const setDeleted = (deleted: boolean): void => {
    if (deleted) {
      deletedRelations.add(relation.id);
      disabledRoutes.delete(relation.id);
    } else {
      deletedRelations.delete(relation.id);
      if (wasDisabled) disabledRoutes.add(relation.id);
    }
    for (const change of masterChanges) {
      if (deleted) {
        const set = new Set(change.before ?? []);
        set.add(relation.id);
        pendingMasterRemovals.set(change.masterId, set);
      } else if (change.before === undefined) {
        pendingMasterRemovals.delete(change.masterId);
      } else {
        pendingMasterRemovals.set(change.masterId, new Set(change.before));
      }
    }
    if (deleted) {
      selectedRouteKey = null;
      selectedRouteRelationId = null;
      routes3d.setSelected(null, false);
    }
    render();
    updateRoutePanel();
    updateRunButtons();
    updateExportButton();
    syncRelationUrl();
  };
  closeRouteDeleteModal();
  selectRoute(null);
  setDeleted(true);
  pushHistory('удаление маршрута «' + label + '»', () => setDeleted(false), () => setDeleted(true));
  const message = 'Маршрут «' + label + '» помечен на удаление — уйдёт из OSM при экспорте или загрузке (⬆ В OSM)';
  setStatus(message);
  setDriveStatus(message);
}

function closeRouteDisableModal(): void {
  document.getElementById('route-disable-modal')?.classList.add('hidden');
}

function setRouteDisabled(id: number, on: boolean): void {
  if (on) disabledRoutes.add(id);
  else disabledRoutes.delete(id);
  updateRoutePanel();
  render();
  updateRunButtons();
  updateExportButton();
  scheduleLocalDraftSave();
}

/** Кнопка «Выключить»: для включённого маршрута — окно с предупреждением и выбором (disused / отмена / удалить). */
function openRouteDisableFlow(): void {
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  const block = routeDeleteBlockReason(group);
  if (block) {
    openRouteActionBlocked('Нельзя выключить маршрут', block);
    return;
  }
  const id = group.relation.id;
  if (disabledRoutes.has(id)) {
    setRouteDisabled(id, false);
    setDriveStatus('Маршрут снова включён');
    return;
  }
  const relation = data.relations.get(id) ?? group.relation;
  const routeEl = document.getElementById('route-disable-route');
  if (routeEl) {
    routeEl.textContent = group.label + ' · ' + group.name
      + (relation.tags.from || relation.tags.to ? ' · ' + (relation.tags.from ?? '') + ' → ' + (relation.tags.to ?? '') : '')
      + ' · relation #' + id;
  }
  const warning = document.getElementById('route-disable-warning');
  if (warning) {
    warning.textContent = 'В OpenStreetMap принято: если маршрут закрыт насовсем, его отношения route и route_master удаляют (остановки и платформы при этом остаются). '
      + 'disused: имеет смысл только для временно приостановленного маршрута, который планируют вернуть — иначе устаревшая линия в базе мешает. '
      + 'Чаще всего лучше просто удалить маршрут.';
  }
  const prefix = document.getElementById('route-disable-prefix');
  if (prefix) {
    const isMaster = relation.tags.type === 'route_master' || !!relation.tags.route_master;
    const routeKey = isMaster ? 'route_master' : 'route';
    const routeVal = relation.tags[routeKey] ?? (isMaster ? 'bus' : 'bus');
    const typeVal = relation.tags.type ?? (isMaster ? 'route_master' : 'route');
    prefix.innerHTML = '';
    prefix.append('Кнопка disused добавит lifecycle-префикс: ');
    const c1 = document.createElement('code');
    c1.textContent = 'type=' + typeVal + ' → disused:type=' + typeVal;
    prefix.append(c1, ', ');
    const c2 = document.createElement('code');
    c2.textContent = routeKey + '=' + routeVal + ' → disused:' + routeKey + '=' + routeVal;
    prefix.append(c2, '. Остальные теги и состав маршрута сохраняются.');
  }
  document.getElementById('route-disable-modal')?.classList.remove('hidden');
  (document.getElementById('route-disable-apply') as HTMLButtonElement | null)?.focus();
}

/** Подтвердить disused: добавить префикс disused: к type и route/route_master. */
function applyDisusedToSelectedRoute(): void {
  const group = selectedGroup();
  if (!group || !isTransitGroup(group)) return;
  const block = routeDeleteBlockReason(group);
  if (block) {
    closeRouteDisableModal();
    openRouteActionBlocked('Нельзя выключить маршрут', block);
    return;
  }
  const id = group.relation.id;
  const label = group.relation.tags.name || group.relation.tags.ref || ('#' + id);
  closeRouteDisableModal();
  setRouteDisabled(id, true);
  pushHistory('выключение маршрута «' + label + '» (disused)', () => {
    setRouteDisabled(id, false);
    setDriveStatus('Маршрут снова включён');
  }, () => {
    setRouteDisabled(id, true);
    setDriveStatus('Маршрут помечен выключенным (disused:*) — уйдёт в экспорт изменений');
  });
  const message = 'Маршрут помечен выключенным: при экспорте type станет disused:type, route → disused:route (route_master → disused:route_master)';
  setStatus(message);
  setDriveStatus(message);
}

function clearRouteSelection(): void {
  stopRouteRun(false);
  releaseFleetFollow(false);
  selectRoute(null);
  setDriveStatus('Выбор маршрута снят');
}

const LAYER_CHIPS_KEY = 'otc.layers';
const MODE_CHIPS_KEY = 'otc.modes';
const FOLLOW_KEY = 'otc.follow';

function saveLayerChips(): void {
  const state: Record<string, boolean> = {};
  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.layer-chip'))) {
    const group = chip.dataset.layer;
    if (group) state[group] = chip.classList.contains('active');
  }
  try { localStorage.setItem(LAYER_CHIPS_KEY, JSON.stringify(state)); } catch { /* ignore */ }
}

/** Восстановить чипы слоёв карты и применить их видимость к уже созданным слоям. */
function restoreLayerChips(): void {
  let saved: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(localStorage.getItem(LAYER_CHIPS_KEY) ?? '{}');
    if (parsed && typeof parsed === 'object') saved = parsed as Record<string, unknown>;
  } catch { /* ignore */ }
  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.layer-chip'))) {
    const group = chip.dataset.layer;
    if (!group) continue;
    const defaultOn = chip.classList.contains('active');
    const stored = saved[group];
    const on = typeof stored === 'boolean' ? stored : defaultOn;
    chip.classList.toggle('active', on);
    chip.setAttribute('aria-pressed', String(on));
    if (group === 'routes') {
      routesLayerOn = on;
      applyViewLayers();
      setGroupVisibility(map, 'routes', on);
    } else if (group === 'signs') {
      setStreetSignsEnabled(on);
    } else {
      setGroupVisibility(map, group, on);
      if (group === 'roads') setSignalsVisible(on);
      if (group === 'stops') syncStopAmenitiesVisibility();
    }
  }
}

const CHIP_ROUTE_MODES: ReadonlySet<string> = new Set(['bus', 'tram', 'trolleybus', 'rail', 'bicycle', 'foot', 'horse', 'ski']);

function saveModeChips(): void {
  try { localStorage.setItem(MODE_CHIPS_KEY, JSON.stringify([...activeModes])); } catch { /* ignore */ }
}

function modeChipModes(chip: HTMLButtonElement): RouteMode[] {
  const group = (chip.dataset.routeModes ?? '').split(/\s+/).filter(Boolean);
  const modes = group.length > 0 ? group : (chip.dataset.mode ? [chip.dataset.mode] : []);
  return modes.filter((mode): mode is RouteMode => CHIP_ROUTE_MODES.has(mode));
}

/** Синхронизировать активный вид кнопок фильтра с activeModes. */
function syncModeChips(): void {
  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-chip'))) {
    const modes = modeChipModes(chip);
    if (modes.length === 0) continue;
    const on = modes.some((mode) => activeModes.has(mode));
    chip.classList.toggle('active', on);
    chip.setAttribute('aria-pressed', String(on));
  }
}

function restoreModeChips(): void {
  let saved: string[] | null = null;
  try {
    const parsed = JSON.parse(localStorage.getItem(MODE_CHIPS_KEY) ?? 'null');
    if (Array.isArray(parsed)) saved = parsed.map(String);
  } catch { /* ignore */ }
  if (!saved) return;
  activeModes.clear();
  for (const mode of saved) if (CHIP_ROUTE_MODES.has(mode)) activeModes.add(mode as RouteMode);
  // Группа «Вело/пешие/конные/лыжи» — единая кнопка: старое частичное состояние
  // приводим к «вся группа включена / вся выключена».
  const anyOutdoor = OUTDOOR_MODES.some((mode) => activeModes.has(mode));
  for (const mode of OUTDOOR_MODES) {
    if (anyOutdoor) activeModes.add(mode); else activeModes.delete(mode);
  }
  syncModeChips();
}

function bindUi(): void {
  syncRptToggle();
  syncProToggle();
  document.getElementById('pro-toggle')?.addEventListener('click', () => setProUi(!proUi));
  document.getElementById('rpt-toggle')?.addEventListener('click', () => setRptEnabled(!rptEnabled));
  restoreLayerChips();
  restoreModeChips();
  try {
    const savedFollow = localStorage.getItem(FOLLOW_KEY);
    if (savedFollow === '0') followEl.checked = false;
    else if (savedFollow === '1') followEl.checked = true;
  } catch { /* ignore */ }
  setupCollapse();
  refreshAltLangInputs();
  for (const id of ['stop-name-alt-lang', 'start-new-alt-lang']) {
    const langInput = document.getElementById(id) as HTMLInputElement | null;
    langInput?.addEventListener('input', () => handleAltLangEdited(id));
    langInput?.addEventListener('change', () => handleAltLangEdited(id));
  }
  for (const id of ['stop-name-alt', 'start-new-alt']) {
    document.getElementById(id)?.addEventListener('input', (event) => {
      const input = event.currentTarget as HTMLInputElement;
      delete input.dataset.auto;
      input.title = '';
    });
  }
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
    void resolveCountryForPoint((bbox.south + bbox.north) / 2, (bbox.west + bbox.east) / 2);
    void loadArea(bbox);
  });

  kazanButton.addEventListener('click', () => {
    setDetectedCountry('ru');
    writeBBox(KAZAN);
    suppressFollowUntil = Date.now() + 1200;
    map.fitBounds([[KAZAN.west, KAZAN.south], [KAZAN.east, KAZAN.north]], { padding: 40 });
    void loadArea(KAZAN);
  });

  followEl.addEventListener('change', () => {
    try { localStorage.setItem(FOLLOW_KEY, followEl.checked ? '1' : '0'); } catch { /* ignore */ }
    if (followEl.checked) {
      writeBBoxFromMap();
      scheduleAutoLoad();
    }
  });

  const findRoute = (): void => {
    const raw = inputs.route.value.trim();
    if (!raw) {
      routeQuery = '';
      updateRoutePanel();
      return;
    }
    const needle = routeSearchKey(raw);
    const needleCompact = routeSearchCompact(raw);
    const groups = visibleGroups().filter(isTransitGroup);
    // Номер отношения, который уже загружен, — просто выбираем, без запроса в OSM.
    if (/^\d+$/.test(raw)) {
      const loaded = groups.find((group) => String(group.relation.id) === raw);
      if (loaded) {
        selectRoute(loaded.key, true);
        return;
      }
      if (/^\d{5,}$/.test(raw)) {
        void loadRoute(Number(raw));
        return;
      }
    }
    const exact = groups.find((group) => {
      const ref = routeSearchKey(group.ref ?? '');
      const label = routeSearchKey(group.label ?? '');
      return ref === needle || label === needle
        || routeSearchCompact(group.ref ?? '') === needleCompact
        || routeSearchCompact(group.label ?? '') === needleCompact;
    });
    const partial = groups.find((group) => [group.label, group.ref, group.name, String(group.relation.id)]
      .some((value) => routeSearchKey(value ?? '').includes(needle)
        || routeSearchCompact(value ?? '').includes(needleCompact)));
    const match = exact ?? partial;
    if (!match) {
      setStatus('Маршрут «' + raw + '» не найден среди загруженных', 'error');
      return;
    }
    selectRoute(match.key, true);
  };

  routeButton.addEventListener('click', findRoute);
  inputs.route.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') findRoute();
  });
  inputs.route.addEventListener('input', () => {
    routeQuery = inputs.route.value;
    updateRoutePanel();
  });

  syncPartialRelationsToggle();
  document.getElementById('partial-relations-toggle')?.addEventListener('click', async (event) => {
    event.stopPropagation();
    partialRelationsPref = !partialRelationsPref;
    try { localStorage.setItem('otc.partialRelations', partialRelationsPref ? '1' : '0'); } catch { /* ignore */ }
    syncPartialRelationsToggle();
    if (partialRelationsPref) {
      const group = selectedGroup();
      if (group && group.relation.id > 0 && !fullRelations.has(group.relation.id)) void ensurePartialRelation(group.key);
      void ensureReferenceRouteLoaded();
      setStatus('Неполная загрузка маршрутов включена: видимая часть + начало и конец');
      render();
      updateRoutePanel();
      return;
    }
    // Выключили режим: догружаем полностью выбранный маршрут, все ранее частично
    // загруженные отношения и маршруты-ориентиры.
    const ids = new Set<number>(partialRelations);
    const sel = selectedGroup();
    if (sel && sel.relation.id > 0 && !fullRelations.has(sel.relation.id)) ids.add(sel.relation.id);
    for (const id of referenceRouteIds) if (id > 0 && !fullRelations.has(id)) ids.add(id);
    const targets = [...ids].filter((id) => id > 0 && !fullRelations.has(id) && data.relations.has(id));
    render();
    updateRoutePanel();
    if (targets.length === 0) {
      setStatus('Неполная загрузка маршрутов выключена — все маршруты уже загружены полностью');
      return;
    }
    setStatus('Неполная загрузка маршрутов выключена — загружаем маршруты полностью из OSM…', 'loading');
    const completed = await Promise.all(targets.map(async (id) => {
      await ensureFullRelationById(id);
      return fullRelations.has(id);
    }));
    render();
    updateRoutePanel();
    const ok = completed.filter(Boolean).length;
    if (ok > 0) {
      setStatus(ok === targets.length
        ? 'Маршрут загружен полностью из OSM'
        : 'Загружено полностью маршрутов: ' + ok + ' из ' + targets.length);
    } else {
      setStatus('Не удалось загрузить маршрут полностью — проверьте связь и повторите', 'error');
    }
  });
  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.layer-chip'))) {
    if (chip.id === 'partial-relations-toggle') continue;
    chip.addEventListener('click', () => {
      const on = !chip.classList.contains('active');
      chip.classList.toggle('active', on);
      chip.setAttribute('aria-pressed', String(on));
      const group = chip.dataset.layer;
      if (!group) return;
      if (group === 'routes') {
        const wasFollowing = !!fleetFollow;
        routesLayerOn = on;
        applyViewLayers();
        setGroupVisibility(map, 'routes', on);
        if (wasFollowing && !fleetFollow) setDriveStatus('Слежение за моделью отпущено');
      } else if (group === 'signs') {
        setStreetSignsEnabled(on);
      } else {
        setGroupVisibility(map, group, on);
        if (group === 'roads') setSignalsVisible(on);
        if (group === 'stops') syncStopAmenitiesVisibility();
      }
      saveLayerChips();
    });
  }

  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-chip'))) {
    chip.addEventListener('click', () => {
      const modes = modeChipModes(chip);
      if (modes.length === 0) return;
      const on = !modes.some((mode) => activeModes.has(mode));
      for (const mode of modes) {
        if (on) activeModes.add(mode); else activeModes.delete(mode);
      }
      syncModeChips();
      saveModeChips();
      render();
    });
  }

  document.getElementById('start-existing')?.addEventListener('click', () => {
    hideStartModal();
    beginPickStart('existing');
  });
  document.getElementById('start-new')?.addEventListener('click', () => {
    hideStartModal();
    beginPickStart('new');
  });
  document.getElementById('start-road')?.addEventListener('click', () => {
    hideStartModal();
    beginPickStart('road');
  });
  document.getElementById('route-pins-clear')?.addEventListener('click', () => {
    viewPinnedRoutes.clear();
    selectRoute(null);
    setDriveStatus('Показаны все маршруты');
  });
  document.getElementById('basemap-sat')?.addEventListener('click', () => setBasemapPreference('satellite'));
  document.getElementById('basemap-osm')?.addEventListener('click', () => setBasemapPreference('osm'));
  document.getElementById('basemap-vec')?.addEventListener('click', () => setBasemapPreference('vector'));
  map.on('zoom', () => {
    if (computeBasemapEffective() !== basemapEffective) applyBasemapUi();
  });
  applyBasemapUi(true);
  setEsriTileHealthListener((slow) => {
    if (!slow || basemapEffective === 'vector' || basemapAutoSwitched || basemapPref === 'osm') return;
    basemapAutoSwitched = true;
    basemapEsriFallback = true;
    applyBasemapUi();
    showTip('vector-fallback', 'Медленный спутник', 'Спутниковые тайлы долго не загружаются — временно включена векторная карта из уже загруженных данных OSM. Вернуть спутник можно кнопкой «Спутник».');
  });
  document.getElementById('tip-close')?.addEventListener('click', () => hideTip());
  document.getElementById('stop-card-close')?.addEventListener('click', () => closeStopCard());
  document.getElementById('stop-card-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeStopCard();
  });
  document.getElementById('pair-primary')?.addEventListener('click', () => closePairModal('primary'));
  document.getElementById('pair-skip')?.addEventListener('click', () => closePairModal('skip'));
  document.getElementById('pair-cancel')?.addEventListener('click', () => closePairModal('cancel'));
  document.getElementById('pair-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closePairModal('cancel');
  });
  document.getElementById('wire-add')?.addEventListener('click', () => closeWireModal(true));
  document.getElementById('wire-skip')?.addEventListener('click', () => closeWireModal(false));
  document.getElementById('welcome-stay')?.addEventListener('click', () => showWelcomeActions());
  document.getElementById('welcome-geo')?.addEventListener('click', () => findMyLocation());
  document.getElementById('welcome-jump-geo')?.addEventListener('click', () => findMyLocation());
  document.getElementById('welcome-other')?.addEventListener('click', () => {
    setWelcomeView('jump');
    (document.getElementById('welcome-jump-input') as HTMLInputElement | null)?.focus();
  });
  document.getElementById('location-btn')?.addEventListener('click', () => {
    welcomeJumpStandalone = true;
    setWelcomeView('jump');
    document.getElementById('welcome-modal')?.classList.remove('hidden');
    const statusEl = document.getElementById('welcome-jump-status');
    if (statusEl) { statusEl.textContent = ''; statusEl.classList.remove('error'); }
    const input = document.getElementById('welcome-jump-input') as HTMLInputElement | null;
    if (input) { input.value = ''; input.focus(); }
  });
  document.getElementById('welcome-jump-back')?.addEventListener('click', () => {
    if (welcomeJumpStandalone) {
      hideWelcome();
      welcomeJumpStandalone = false;
    } else {
      setWelcomeView('location');
    }
  });
  document.getElementById('welcome-jump-go')?.addEventListener('click', () => void welcomeJump());
  (document.getElementById('welcome-jump-input') as HTMLInputElement | null)?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void welcomeJump();
    }
  });
  document.getElementById('welcome-close-actions')?.addEventListener('click', () => hideWelcome());
  (document.getElementById('welcome-pro-switch') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    setProUi((event.target as HTMLInputElement).checked);
  });
  document.getElementById('welcome-view')?.addEventListener('click', () => {
    hideWelcome();
    setMode('view');
    showTip('view', 'Просмотр', 'Кликните по линии маршрута или по остановке на карте — откроется карточка с информацией.');
  });
  document.getElementById('welcome-stops')?.addEventListener('click', () => {
    hideWelcome();
    setMode('stops');
    showTip('stops', 'Остановки', 'Кликните по остановке или платформе на карте, чтобы изменить её или создать отношение.');
  });
  document.getElementById('welcome-new')?.addEventListener('click', () => void beginNewRouteWithCheck());
  document.getElementById('welcome-edit-route')?.addEventListener('click', () => {
    hideWelcome();
    setMode('route');
    selectRoute(null);
    const searchInput = document.getElementById('route-id') as HTMLInputElement | null;
    searchInput?.focus();
    showTip('edit-route', 'Изменение маршрута', 'Выберите маршрут в списке справа (или найдите по номеру) — под списком появится кнопка «✏️ Изменить маршрут».');
    setDriveStatus('Выберите маршрут в списке справа — появится кнопка «✏️ Изменить маршрут»');
  });
  document.getElementById('welcome-close')?.addEventListener('click', () => hideWelcome());
  document.getElementById('welcome-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) hideWelcome();
  });
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-ebus-type]'))) {
    btn.addEventListener('click', () => {
      wizardEbusType = btn.dataset.ebusType ?? 'OC';
      renderWizard();
    });
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wire-type]'))) {
    btn.addEventListener('click', () => {
      wizardWireType = btn.dataset.wireType ?? 'IMC';
      for (const other of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-wire-type]'))) {
        other.classList.toggle('active', other === btn);
      }
      const hint = document.getElementById('wire-type-hint');
      if (hint) hint.textContent = EBUS_TYPE_INFO[wizardWireType] ?? '';
    });
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.wizard-kind'))) {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.routeKind as NewRouteKind | undefined;
      if (!kind) return;
      wizardKind = kind;
      renderWizard();
    });
  }
  (document.getElementById('wizard-ref') as HTMLInputElement | null)?.addEventListener('input', (event) => {
    wizardRef = (event.target as HTMLInputElement).value;
    drawRouteFace();
  });
  (document.getElementById('wizard-roundtrip') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    wizardRoundtrip = (event.target as HTMLInputElement).checked;
  });
  (document.getElementById('wizard-ref') as HTMLInputElement | null)?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      wizardNext();
    }
  });
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.wizard-bulb-count-btn'))) {
    btn.addEventListener('click', () => {
      const count = Number(btn.dataset.bulbCount);
      wizardBulbCount = count === 1 ? 1 : count === 2 ? 2 : 0;
      normalizeWizardBulbs();
      renderWizard();
    });
  }
  const onBulbSwatch = (event: Event): void => {
    const btn = (event.target as HTMLElement).closest('.wizard-bulb-swatch') as HTMLButtonElement | null;
    if (!btn?.dataset.token) return;
    const slotEl = btn.closest<HTMLElement>('[data-bulb-slot]');
    const slot = slotEl ? Number(slotEl.dataset.bulbSlot) : 0;
    pickWizardBulb(btn.dataset.token, slot);
  };
  document.getElementById('wizard-bulb-palette')?.addEventListener('click', onBulbSwatch);
  document.getElementById('wizard-bulb-pair')?.addEventListener('click', onBulbSwatch);
  document.getElementById('wizard-next')?.addEventListener('click', () => wizardNext());
  document.getElementById('wizard-back')?.addEventListener('click', () => wizardBack());
  document.getElementById('wizard-cancel')?.addEventListener('click', () => closeRouteWizard());
  // Ориентиры: «+» открывает окно добавления нескольких маршрутов и/или GPX-треков.
  document.getElementById('reference-add')?.addEventListener('click', () => openReferenceAddModal());
  document.getElementById('reference-add-cancel')?.addEventListener('click', () => closeReferenceAddModal());
  document.getElementById('reference-add-confirm')?.addEventListener('click', () => void confirmReferenceAdd());
  document.getElementById('reference-add-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeReferenceAddModal();
  });
  document.getElementById('reference-pick-gpx')?.addEventListener('click', () => {
    const input = document.getElementById('reference-modal-gpx-file') as HTMLInputElement | null;
    if (!input) return;
    input.value = '';
    input.click();
  });
  (document.getElementById('reference-modal-gpx-file') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    pendingReferenceGpxFiles = Array.from(input.files ?? []);
    updatePickedReferenceGpxFiles();
  });
  document.getElementById('start-gpx')?.addEventListener('click', () => triggerGpxFilePicker());
  document.getElementById('modify-gpx-load')?.addEventListener('click', () => triggerGpxFilePicker());
  document.getElementById('modify-gpx-clear')?.addEventListener('click', () => clearAllReferences());
  (document.getElementById('gpx-file') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) void loadGpxTrackFiles(files);
  });
  document.getElementById('route-wizard')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeRouteWizard();
  });
  document.getElementById('continue-continue')?.addEventListener('click', () => closeDraftModal('continue'));
  document.getElementById('continue-new')?.addEventListener('click', () => closeDraftModal('new'));
  document.getElementById('continue-cancel')?.addEventListener('click', () => closeDraftModal('cancel'));
  document.getElementById('continue-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeDraftModal('cancel');
  });
  document.getElementById('start-modal-cancel')?.addEventListener('click', () => cancelStartModal());
  document.getElementById('start-new-cancel')?.addEventListener('click', () => backToStartChoice());
  document.getElementById('start-new-save')?.addEventListener('click', () => createNewStartStop());
  document.getElementById('start-new-name')?.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Enter') {
      event.preventDefault();
      createNewStartStop();
    }
  });
  for (const id of ['start-new-alt-lang', 'start-new-alt']) {
    document.getElementById(id)?.addEventListener('keydown', (event) => {
      if ((event as KeyboardEvent).key === 'Enter') {
        event.preventDefault();
        createNewStartStop();
      }
    });
  }
  document.getElementById('start-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) cancelStartModal();
  });
  (document.getElementById('drive-start') as HTMLButtonElement)
    .addEventListener('click', () => void startDrive());
  (document.getElementById('drive-stop') as HTMLButtonElement)
    .addEventListener('click', () => stopDrive('Маршрут остановлен', true));
  document.getElementById('draft-resume')?.addEventListener('click', () => resumeDraftEditing());
  document.getElementById('draft-cut-last')?.addEventListener('click', () => cutLastDraftTurn());
  document.getElementById('draft-cut-point')?.addEventListener('click', () => beginDraftCutPick());
  document.getElementById('draft-delete')?.addEventListener('click', () => deleteDraftFromRepair());
  {
    const clearLocal = document.getElementById('clear-local-edits') as HTMLButtonElement | null;
    if (clearLocal) wireClearLocalEditsButton(clearLocal, 'Очистить всё');
  }
  document.getElementById('route-new-stop-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) cancelRouteNewStopModal();
  });
  document.getElementById('route-new-stop-create')?.addEventListener('click', () => confirmRouteNewStopModal());
  document.getElementById('route-new-stop-cancel')?.addEventListener('click', () => cancelRouteNewStopModal());
  document.getElementById('route-new-stop-alt-add')?.addEventListener('click', () => {
    const box = document.getElementById('route-new-stop-alts');
    if (!box) return;
    createAltNameRow(box, nextAltLangFor(box), { coords: routeNewStopDraft?.click ?? null });
  });
  document.getElementById('route-new-stop-board-choices')?.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('.board-choice[data-route-new-stop-board]');
    if (!btn) return;
    routeNewStopBoard = btn.dataset.routeNewStopBoard ?? '';
    syncRouteNewStopBoardButtons();
  });
  document.getElementById('finish-close')?.addEventListener('click', () => closeFinishModal());
  document.getElementById('finish-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeFinishModal();
  });
  document.getElementById('finish-continue')?.addEventListener('click', () => {
    closeFinishModal();
    resumeDraftDirectly = true;
    void startDrive();
  });
  document.getElementById('finish-prev')?.addEventListener('click', () => {
    if (finishStep > 1) setFinishStep((finishStep - 1) as FinishStep);
  });
  (document.getElementById('finish-roundtrip-toggle') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    const checked = (event.target as HTMLInputElement).checked;
    setRouteTagValue('roundtrip', checked ? 'yes' : '');
    refreshRouteTagPlaceholders();
    renderFinishTags();
    updateFinishHeader();
    scheduleLocalDraftSave();
  });
  document.getElementById('finish-next')?.addEventListener('click', () => {
    if (finishStep < 3) {
      setFinishStep((finishStep + 1) as FinishStep);
      return;
    }
    closeFinishModal();
    void exportAll();
  });
  document.getElementById('finish-upload')?.addEventListener('click', () => void openUploadModal());
  document.getElementById('finish-repair')?.addEventListener('click', () => {
    closeFinishModal();
    updateDraftRepairUi();
    const box = document.getElementById('draft-repair');
    box?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    setDriveStatus('Исправьте черновик: «Убрать поворот», «Обрезать по карте» или «Продолжить»');
  });
  document.getElementById('finish-tag-add')?.addEventListener('click', () => {
    const row: RouteTagRow = { key: '', value: '' };
    if (finishContext.mode === 'edit') {
      editFinishTagRows.push(row);
      renderFinishTags(row);
      return;
    }
    routeTags.push(row);
    renderFinishTags(row);
    renderRouteTags();
    updateFinishHeader();
    scheduleLocalDraftSave();
  });
  {
    const canvas = document.getElementById('finish-schematic') as HTMLCanvasElement | null;
    if (canvas) {
      const reset = (): void => {
        finishSchematicView.zoom = 1;
        finishSchematicView.panX = 0;
        finishSchematicView.panY = 0;
        drawFinishSchematic();
      };
      const pointOf = (event: MouseEvent | WheelEvent): { x: number; y: number; sx: number; sy: number } => {
        const rect = canvas.getBoundingClientRect();
        const sx = canvas.width / Math.max(1, rect.width);
        const sy = canvas.height / Math.max(1, rect.height);
        return { x: (event.clientX - rect.left) * sx, y: (event.clientY - rect.top) * sy, sx, sy };
      };
      canvas.addEventListener('wheel', (event) => {
        event.preventDefault();
        const pt = pointOf(event);
        const W = canvas.width;
        const H = canvas.height;
        const oldZoom = finishSchematicView.zoom;
        const factor = Math.exp(-event.deltaY * 0.0015);
        const nextZoom = Math.max(0.5, Math.min(25, oldZoom * factor));
        if (nextZoom === oldZoom) return;
        const wx = (pt.x - W / 2 - finishSchematicView.panX) / oldZoom;
        const wy = (pt.y - H / 2 - finishSchematicView.panY) / oldZoom;
        finishSchematicView.zoom = nextZoom;
        finishSchematicView.panX = pt.x - W / 2 - wx * nextZoom;
        finishSchematicView.panY = pt.y - H / 2 - wy * nextZoom;
        drawFinishSchematic();
      }, { passive: false });
      let drag: { id: number; x: number; y: number; sx: number; sy: number } | null = null;
      canvas.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        const pt = pointOf(event);
        drag = { id: event.pointerId, x: event.clientX, y: event.clientY, sx: pt.sx, sy: pt.sy };
        canvas.setPointerCapture(event.pointerId);
        canvas.classList.add('dragging');
        event.preventDefault();
      });
      canvas.addEventListener('pointermove', (event) => {
        if (!drag || event.pointerId !== drag.id) return;
        finishSchematicView.panX += (event.clientX - drag.x) * drag.sx;
        finishSchematicView.panY += (event.clientY - drag.y) * drag.sy;
        drag.x = event.clientX;
        drag.y = event.clientY;
        drawFinishSchematic();
      });
      const endDrag = (event: PointerEvent): void => {
        if (!drag || event.pointerId !== drag.id) return;
        drag = null;
        canvas.classList.remove('dragging');
      };
      canvas.addEventListener('pointerup', endDrag);
      canvas.addEventListener('pointercancel', endDrag);
      canvas.addEventListener('dblclick', (event) => {
        event.preventDefault();
        reset();
      });
    }
  }
  document.getElementById('modify-compare-upload')?.addEventListener('click', () => void openUploadModal());
  (document.getElementById('export-route') as HTMLButtonElement)
    .addEventListener('click', () => void exportAll());
  document.getElementById('import-osm-button')?.addEventListener('click', () => {
    const input = document.getElementById('import-osm-file') as HTMLInputElement | null;
    if (!input) return;
    input.value = '';
    input.click();
  });
  (document.getElementById('import-osm-file') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) void importOsmFile(file);
  });
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.upload-osm-btn'))) {
    btn.addEventListener('click', () => void openUploadModal());
  }
  document.getElementById('upload-confirm')?.addEventListener('click', () => void confirmUpload());
  document.getElementById('upload-login-btn')?.addEventListener('click', () => {
    saveLocalDraftNow();
    setUploadStatus('Переход в OpenStreetMap…');
    void beginOsmLogin().catch((error) => {
      setUploadStatus(error instanceof Error ? error.message : String(error), 'error');
    });
  });
  document.getElementById('upload-close')?.addEventListener('click', () => closeUploadModal());
  document.getElementById('upload-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeUploadModal();
  });
  document.getElementById('route-change')?.addEventListener('click', () => openEditRouteChoice());
  (document.getElementById('route-edit') as HTMLButtonElement | null)
    ?.addEventListener('click', () => openEditRouteChoice());
  document.getElementById('edit-choice-modify')?.addEventListener('click', () => void chooseModifyExisting());
  document.getElementById('edit-choice-copy')?.addEventListener('click', () => void chooseCopyRoute());
  document.getElementById('edit-choice-cancel')?.addEventListener('click', () => hideEditChoiceModal());
  document.getElementById('edit-choice-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) hideEditChoiceModal();
  });
  document.getElementById('modify-cancel')?.addEventListener('click', () => cancelModifyModal());
  document.getElementById('modify-copy-save')?.addEventListener('click', () => void applyRouteCopyDirect());
  const modifyKindSelect = document.getElementById('modify-prop-kind') as HTMLSelectElement | null;
  modifyKindSelect?.addEventListener('change', () => {
    modifyPropsKind = (modifyKindSelect.value as RoutePropKind) || 'bus';
    renderModifyProps();
  });
  (document.getElementById('modify-prop-ref') as HTMLInputElement | null)?.addEventListener('input', () => renderModifyProps());
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.modify-bulb-count-btn'))) {
    btn.addEventListener('click', () => {
      const count = Number(btn.dataset.modifyBulbCount);
      modifyPropsBulbCount = count === 1 ? 1 : count === 2 ? 2 : 0;
      normalizeModifyBulbs();
      renderModifyProps();
    });
  }
  const onModifyBulbClick = (event: Event): void => {
    const btn = (event.target as HTMLElement).closest('.modify-bulb-swatch') as HTMLButtonElement | null;
    if (!btn?.dataset.token) return;
    const slotEl = btn.closest<HTMLElement>('[data-modify-slot]');
    const slot = slotEl ? Number(slotEl.dataset.modifySlot) : 0;
    if (modifyPropsBulbCount === 0) return;
    if (modifyPropsBulbCount === 1) {
      modifyPropsBulbs = [btn.dataset.token];
    } else {
      normalizeModifyBulbs();
      modifyPropsBulbs[slot === 1 ? 1 : 0] = btn.dataset.token;
    }
    renderModifyProps();
  };
  document.getElementById('modify-bulb-single')?.addEventListener('click', onModifyBulbClick);
  document.getElementById('modify-bulb-pair')?.addEventListener('click', onModifyBulbClick);
  document.getElementById('modify-trim-start')?.addEventListener('click', () => void applyRouteTrim('start'));
  document.getElementById('modify-trim-end')?.addEventListener('click', () => void applyRouteTrim('finish'));
  document.getElementById('modify-start')?.addEventListener('click', () => startModificationFromModal());
  document.getElementById('modify-extend-start')?.addEventListener('click', () => startExtensionModification('start'));
  document.getElementById('modify-extend-end')?.addEventListener('click', () => startExtensionModification('end'));
  document.getElementById('modify-redraw')?.addEventListener('click', () => startFullRouteRedraw());
  document.getElementById('modify-stops-edit')?.addEventListener('click', () => startRouteStopsEdit());
  document.getElementById('old-route-convert')?.addEventListener('click', () => {
    const modal = document.getElementById('old-route-modal');
    const relationId = Number(modal?.dataset.relationId ?? 'NaN');
    closeOldRoutePrompt();
    if (Number.isFinite(relationId)) convertOldRouteToPtv2(relationId);
  });
  document.getElementById('old-route-redraw')?.addEventListener('click', () => {
    closeOldRoutePrompt();
    void openModifyModal().then(() => {
      const btn = document.getElementById('modify-redraw') as HTMLButtonElement | null;
      if (btn && !document.getElementById('modify-modal')?.classList.contains('hidden')) {
        btn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        btn.focus();
      }
    });
  });
  document.getElementById('old-route-delete')?.addEventListener('click', () => {
    closeOldRoutePrompt();
    void openRouteDeleteFlow();
  });
  document.getElementById('old-route-cancel')?.addEventListener('click', () => {
    const modal = document.getElementById('old-route-modal');
    const relationId = Number(modal?.dataset.relationId ?? 'NaN');
    if (Number.isFinite(relationId)) oldRouteDismissedId = relationId;
    closeOldRoutePrompt();
  });
  document.getElementById('old-route-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) {
      const modal = document.getElementById('old-route-modal');
      const relationId = Number(modal?.dataset.relationId ?? 'NaN');
      if (Number.isFinite(relationId)) oldRouteDismissedId = relationId;
      closeOldRoutePrompt();
    }
  });
  document.getElementById('modify-return-btn')?.addEventListener('click', () => {
    if (!routeModification) return;
    stopDrive('Участок записан', false);
    openModifyFinishModal();
  });
  document.getElementById('modify-apply')?.addEventListener('click', () => void (routeRedraw ? applyFullRouteRedraw() : applyRouteModification()));
  document.getElementById('modify-continue')?.addEventListener('click', () => {
    document.getElementById('modify-finish-modal')?.classList.add('hidden');
    resumeDraftDirectly = true;
    void startDrive();
  });
  document.getElementById('modify-finish-cancel')?.addEventListener('click', () => cancelModification());
  document.getElementById('modify-finish-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) cancelModification();
  });
  document.getElementById('modify-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) cancelModifyModal();
  });
  const resetCompareView = (): void => {
    modifyCompareView.zoom = 1;
    modifyCompareView.panX = 0;
    modifyCompareView.panY = 0;
    drawModifyCompareCanvas();
  };
  document.getElementById('modify-compare-zoom')?.addEventListener('click', resetCompareView);
  const compareCanvas = document.getElementById('modify-compare-canvas') as HTMLCanvasElement | null;
  if (compareCanvas) {
    const canvasPoint = (event: MouseEvent | WheelEvent): { x: number; y: number; sx: number; sy: number } => {
      const rect = compareCanvas.getBoundingClientRect();
      const sx = (event.clientX - rect.left) * (compareCanvas.width / Math.max(1, rect.width));
      const sy = (event.clientY - rect.top) * (compareCanvas.height / Math.max(1, rect.height));
      return { x: sx, y: sy, sx: compareCanvas.width / Math.max(1, rect.width), sy: compareCanvas.height / Math.max(1, rect.height) };
    };
    compareCanvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      const pt = canvasPoint(event);
      const W = compareCanvas.width;
      const H = compareCanvas.height;
      const oldZoom = modifyCompareView.zoom;
      const factor = Math.exp(-event.deltaY * 0.0015);
      const nextZoom = Math.max(0.5, Math.min(25, oldZoom * factor));
      if (nextZoom === oldZoom) return;
      const wx = (pt.x - W / 2 - modifyCompareView.panX) / oldZoom;
      const wy = (pt.y - H / 2 - modifyCompareView.panY) / oldZoom;
      modifyCompareView.zoom = nextZoom;
      modifyCompareView.panX = pt.x - W / 2 - wx * nextZoom;
      modifyCompareView.panY = pt.y - H / 2 - wy * nextZoom;
      drawModifyCompareCanvas();
    }, { passive: false });
    let drag: { id: number; x: number; y: number; sx: number; sy: number } | null = null;
    compareCanvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      const pt = canvasPoint(event);
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, sx: pt.sx, sy: pt.sy };
      compareCanvas.setPointerCapture(event.pointerId);
      compareCanvas.classList.add('dragging');
      event.preventDefault();
    });
    compareCanvas.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      modifyCompareView.panX += (event.clientX - drag.x) * drag.sx;
      modifyCompareView.panY += (event.clientY - drag.y) * drag.sy;
      drag.x = event.clientX;
      drag.y = event.clientY;
      drawModifyCompareCanvas();
    });
    const endDrag = (event: PointerEvent): void => {
      if (!drag || event.pointerId !== drag.id) return;
      drag = null;
      compareCanvas.classList.remove('dragging');
    };
    compareCanvas.addEventListener('pointerup', endDrag);
    compareCanvas.addEventListener('pointercancel', endDrag);
    compareCanvas.addEventListener('dblclick', (event) => {
      event.preventDefault();
      resetCompareView();
    });
  }
  window.addEventListener('resize', () => {
    if (!document.getElementById('modify-compare-modal')?.classList.contains('hidden')) {
      requestAnimationFrame(() => drawModifyCompareCanvas());
    }
    if (!document.getElementById('finish-modal')?.classList.contains('hidden')) {
      requestAnimationFrame(() => drawFinishSchematic());
    }
  });
  document.getElementById('modify-compare-close')?.addEventListener('click', () => {
    resetCompareView();
    document.getElementById('modify-compare-modal')?.classList.add('hidden');
  });
  document.getElementById('modify-compare-export')?.addEventListener('click', () => {
    document.getElementById('modify-compare-modal')?.classList.add('hidden');
    void exportAll();
  });
  (document.getElementById('split-modal-ok') as HTMLButtonElement)
    .addEventListener('click', () => closeSplitModal(true));
  (document.getElementById('split-modal-cancel') as HTMLButtonElement)
    .addEventListener('click', () => closeSplitModal(false));
  document.getElementById('split-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeSplitModal(false);
  });
  (document.getElementById('route-tag-add') as HTMLButtonElement)
    .addEventListener('click', () => {
      if (routeTagsViewState.startsWith('sel:')) addSelectedRouteTag();
      else addRouteTag();
    });
  (document.getElementById('member-add') as HTMLButtonElement)
    .addEventListener('click', () => setAddMemberMode(!addMemberMode));
  for (const key of Object.keys(ROUTE_FIELD_IDS)) {
    const field = routeFieldInput(key);
    if (!field) continue;
    field.addEventListener('input', () => {
      // ручной ввод отключает автозаполнение from/to по составу маршрута
      if (key === 'from') autoFromTag = false;
      if (key === 'to') autoToTag = false;
      setRouteTagValue(key, field.value);
      scheduleLocalDraftSave();
    });
  }
  syncRouteTagsView(true);
  (document.getElementById('turn-w') as HTMLButtonElement)
    .addEventListener('click', () => drive?.choose('straight'));
  (document.getElementById('turn-a') as HTMLButtonElement)
    .addEventListener('click', () => drive?.choose('left'));
  (document.getElementById('turn-d') as HTMLButtonElement)
    .addEventListener('click', () => drive?.choose('right'));
  (document.getElementById('turn-s') as HTMLButtonElement)
    .addEventListener('click', () => rollbackDrive());
  document.getElementById('stop-include')?.addEventListener('click', () => {
    if (drive?.stoppedAtStop() && activeNear) toggleNearForVisit(activeNear);
    if (activeNear) showStop(activeNear);
  });
  document.getElementById('stop-skip')?.addEventListener('click', () => {
    if (drive?.stoppedAtStop()) leaveStopVisit();
  });

  for (const chip of Array.from(document.querySelectorAll<HTMLButtonElement>('.view-speed-chip'))) {
    chip.addEventListener('click', () => {
      const value = Number(chip.dataset.speed) || 10;
      viewSpeed = value;
      try { localStorage.setItem(VIEW_SPEED_KEY, String(value)); } catch { /* не критично */ }
      applyViewSpeed();
    });
  }
  applyViewSpeed();
  const quickInput = document.getElementById('quick-jump-input') as HTMLInputElement | null;
  quickInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void quickJump();
    }
  });
  (document.getElementById('quick-jump-go') as HTMLButtonElement | null)
    ?.addEventListener('click', () => void quickJump());
  // Нижняя панель управления: пауза и скорость для всех режимов.
  document.getElementById('pb-pause')?.addEventListener('click', () => togglePlaybackPause());
  document.getElementById('pb-stop')?.addEventListener('click', () => {
    if (driving) {
      stopDrive('Маршрут остановлен', true);
    } else if (routeRun) {
      stopRouteRun();
    }
  });
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.playback-bar .pb-speed'))) {
    btn.addEventListener('click', () => {
      const value = Number(btn.dataset.speed) || 4;
      setPlaybackSpeed(value);
    });
  }
  syncPlaybackBar();

  const addStopButton = document.getElementById('add-stop') as HTMLButtonElement;
  addStopButton?.addEventListener('click', () => setAddStopMode(!addStopMode));
  document.getElementById('xmas-add')?.addEventListener('click', () => setXmasAddMode(!xmasAddMode));
  updateProTip();
  document.getElementById('pro-tip')?.addEventListener('click', () => {
    proTipIndex = (proTipIndex + 1) % PRO_TIPS.length;
    updateProTip();
  });
  renderCreatedXmasList();
  (document.getElementById('stop-save') as HTMLButtonElement)
    .addEventListener('click', () => saveStop());
  (document.getElementById('stop-cancel') as HTMLButtonElement)
    .addEventListener('click', () => cancelStopForm());
  const newPlatformNameInput = document.getElementById('stop-name') as HTMLInputElement | null;
  newPlatformNameInput?.addEventListener('input', () => applyStopFormToPlatformSoon());
  newPlatformNameInput?.addEventListener('change', () => {
    if (stopFormApplyTimer !== undefined) { window.clearTimeout(stopFormApplyTimer); stopFormApplyTimer = undefined; }
    applyStopFormToPlatform(true);
  });
  document.getElementById('stop-alt-add')?.addEventListener('click', () => {
    const box = document.getElementById('stop-alt-rows');
    if (!box) return;
    const coords: LonLat | null = pendingStop ? [pendingStop.lon, pendingStop.lat] : null;
    createAltNameRow(box, nextAltLangFor(box), {
      coords,
      onChange: () => applyStopFormToPlatformSoon(),
    });
  });
  for (const id of ['stop-shelter', 'stop-bench', 'stop-bin', 'stop-lit']) {
    document.getElementById(id)?.addEventListener('change', () => applyStopFormToPlatform(true));
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.board-choice[data-stop-board-value]'))) {
    btn.addEventListener('click', () => {
      const value = btn.dataset.stopBoardValue ?? '';
      const board = document.getElementById('stop-board') as HTMLSelectElement | null;
      if (board) board.value = value;
      syncStopBoardChoice(value);
      applyStopFormToPlatform(true);
    });
  }
  (document.getElementById('stop-tag-add') as HTMLButtonElement)
    .addEventListener('click', () => addStopTag());
  (document.getElementById('stop-move') as HTMLButtonElement)
    .addEventListener('click', () => beginMove());
  (document.getElementById('stop-delete') as HTMLButtonElement)
    .addEventListener('click', () => toggleDelete());
  (document.getElementById('stop-area') as HTMLButtonElement)
    .addEventListener('click', () => createArea());
  document.getElementById('stop-area-remove')?.addEventListener('click', () => destroySelectedStopArea());
  (document.getElementById('make-platform') as HTMLButtonElement)
    .addEventListener('click', () => {
      if (selectedCreated) {
        if (!selectedCreated.platform) beginPlatform(selectedCreated);
      } else {
        beginPlatformForStop();
      }
    });
  (document.getElementById('make-stop') as HTMLButtonElement)
    .addEventListener('click', () => beginStopForPlatform());
  document.getElementById('make-platform-existing')?.addEventListener('click', () => beginPickExistingPlatformForStop());

  map.on('move', positionStopActions);
  map.on('move', positionJunctionActions);
  (document.getElementById('history-undo') as HTMLButtonElement)
    .addEventListener('click', () => undoLast());
  (document.getElementById('history-redo') as HTMLButtonElement)
    .addEventListener('click', () => redoLast());
  (document.getElementById('route-back') as HTMLButtonElement).addEventListener('click', () => runBack());
  (document.getElementById('route-forward') as HTMLButtonElement).addEventListener('click', () => runForward());
  (document.getElementById('route-auto') as HTMLButtonElement).addEventListener('click', () => {
    setRouteAuto(!routeAuto);
    setDriveStatus(routeAuto ? 'Автопросмотр включён' : 'Автопросмотр выключен');
  });
  setRouteAuto(routeAuto);
  (document.getElementById('route-stop') as HTMLButtonElement).addEventListener('click', () => toggleRunPause());
  (document.getElementById('route-reset') as HTMLButtonElement).addEventListener('click', () => {
    // Сначала — остановить просмотр/слежение, если оно идёт; ещё раз (без них) — снять выделение
    if (routeRun) {
      stopRouteRun(false);
      setDriveStatus('Просмотр остановлен · «Сброс» ещё раз — снять выделение маршрута');
      return;
    }
    if (fleetFollow) {
      releaseFleetFollow();
      setDriveStatus('Слежение отпущено · маршрут остаётся выбранным · «Сброс» ещё раз — снять выделение');
      return;
    }
    clearRouteSelection();
  });
  (document.getElementById('route-clear') as HTMLButtonElement).addEventListener('click', () => clearRouteSelection());
  document.getElementById('xmas-toggle')?.addEventListener('click', () => setXmasEnabled(!xmasEnabled));
  (document.getElementById('route-delete') as HTMLButtonElement).addEventListener('click', () => void openRouteDeleteFlow());
  (document.getElementById('route-disable') as HTMLButtonElement).addEventListener('click', () => openRouteDisableFlow());
  document.getElementById('route-disable-apply')?.addEventListener('click', () => applyDisusedToSelectedRoute());
  document.getElementById('route-disable-cancel')?.addEventListener('click', () => closeRouteDisableModal());
  document.getElementById('route-disable-delete')?.addEventListener('click', () => {
    closeRouteDisableModal();
    void openRouteDeleteFlow();
  });
  document.getElementById('route-disable-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeRouteDisableModal();
  });
  document.getElementById('route-delete-cancel-1')?.addEventListener('click', () => closeRouteDeleteModal());
  document.getElementById('route-delete-next-1')?.addEventListener('click', () => setRouteDeleteStep(2));
  document.getElementById('route-delete-back-2')?.addEventListener('click', () => setRouteDeleteStep(1));
  document.getElementById('route-delete-cancel-2')?.addEventListener('click', () => closeRouteDeleteModal());
  document.getElementById('route-delete-next-2')?.addEventListener('click', () => setRouteDeleteStep(3));
  document.getElementById('route-delete-back-3')?.addEventListener('click', () => setRouteDeleteStep(2));
  document.getElementById('route-delete-cancel-3')?.addEventListener('click', () => closeRouteDeleteModal());
  document.getElementById('route-delete-confirm')?.addEventListener('click', () => confirmRouteDeletion());
  document.getElementById('route-delete-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeRouteDeleteModal();
  });
  const filterButton = document.getElementById('route-filter') as HTMLButtonElement;
  const applyFilter = (all: boolean): void => {
    routeFilterAll = all;
    // подсвечен, когда включён фильтр «только видимые»
    filterButton.classList.toggle('active', !all);
    filterButton.setAttribute('aria-pressed', String(!all));
    filterButton.title = all ? 'Показать только видимые' : 'Показать все загруженные';
    try { localStorage.setItem('otc.routeFilter', all ? 'all' : 'visible'); } catch { /* ignore */ }
    updateRoutePanel();
  };
  filterButton.addEventListener('click', () => applyFilter(!routeFilterAll));
  try { applyFilter(localStorage.getItem('otc.routeFilter') === 'all'); } catch { applyFilter(false); }

  layoutPanels();
  window.addEventListener('resize', layoutPanels);
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn'))) {
    button.addEventListener('click', () => setMode((button.dataset.mode ?? 'view') as UiMode));
  }
  syncViewFleetButtons();
  for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.view-fleet-btn'))) {
    button.addEventListener('click', () => setViewFleet(button.dataset.viewFleet === 'fleet' ? 'fleet' : 'lines'));
  }
  try {
    const saved = localStorage.getItem('otc.mode');
    setMode(saved === 'route' || saved === 'stops' ? saved : 'view');
  } catch {
    setMode('view');
  }
  (document.getElementById('area-delete') as HTMLButtonElement).addEventListener('click', () => deleteSelectedArea());
  document.getElementById('osm-auth-btn')?.addEventListener('click', () => {
    if (osmUser && getOsmToken()) {
      logoutOsm();
      osmUser = null;
      refreshOsmAuthUi();
      setStatus('Вы вышли из OpenStreetMap');
      return;
    }
    if (!osmClientId()) {
      setStatus('Вход через OSM не настроен: зарегистрируйте OAuth-приложение и впишите OSM_CLIENT_ID (см. OSM_AUTH.md)', 'error');
      return;
    }
    if (localDraftReady) saveLocalDraftNow();
    void beginOsmLogin().catch((error) => {
      setStatus('Не удалось начать вход OSM: ' + (error instanceof Error ? error.message : String(error)), 'error');
    });
  });
  refreshOsmAuthUi();
  void initOsmAuth();
  // Ссылка «Поддержать разработку»: константа или переопределение через localStorage 'otc.donateUrl'.
  const DEFAULT_DONATE_URL = 'https://boosty.to/glebzilla';
  const resolveDonateUrl = (): string => {
    try {
      const override = localStorage.getItem('otc.donateUrl')?.trim() ?? '';
      if (/^https?:\/\//i.test(override)) return override;
    } catch { /* ignore */ }
    return DEFAULT_DONATE_URL;
  };
  const syncAboutDonate = (): void => {
    const box = document.getElementById('about-donate');
    const link = document.getElementById('about-donate-link') as HTMLAnchorElement | null;
    const url = resolveDonateUrl();
    if (!box || !link) return;
    box.classList.toggle('hidden', !url);
    if (url) link.href = url;
  };
  syncAboutDonate();
  const openAbout = (): void => {
    syncAboutDonate();
    document.getElementById('about-modal')?.classList.remove('hidden');
  };
  const closeAbout = (): void => document.getElementById('about-modal')?.classList.add('hidden');
  document.getElementById('about-btn')?.addEventListener('click', openAbout);
  document.getElementById('about-close')?.addEventListener('click', closeAbout);
  document.getElementById('about-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeAbout();
  });
  document.getElementById('auto-stop-create')?.addEventListener('click', () => closeAutoStopModal('create'));
  document.getElementById('auto-stop-existing')?.addEventListener('click', () => closeAutoStopModal('existing'));
  document.getElementById('auto-stop-without')?.addEventListener('click', () => closeAutoStopModal('without'));
  document.getElementById('auto-stop-cancel')?.addEventListener('click', () => closeAutoStopModal('cancel'));
  document.getElementById('auto-stop-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeAutoStopModal(autoStopCanCancel ? 'cancel' : 'without');
  });
  document.getElementById('stops-check-ok')?.addEventListener('click', () => closeStopsChecklist(true));
  document.getElementById('stops-check-cancel')?.addEventListener('click', () => closeStopsChecklist(false));
  document.getElementById('stops-check-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeStopsChecklist(false);
  });
  document.getElementById('stops-check-open')?.addEventListener('click', () => {
    closeStopsChecklist(false);
    hideWelcome();
    setMode('stops');
    setAddStopMode(true);
  });
  document.getElementById('controls-ok')?.addEventListener('click', () => closeControlsTutorial());
  document.getElementById('controls-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeControlsTutorial();
  });
  document.getElementById('feedback-toggle')?.addEventListener('click', () => openFeedbackModal());
  document.getElementById('feedback-cancel')?.addEventListener('click', () => closeFeedbackModal());
  document.getElementById('feedback-open')?.addEventListener('click', () => {
    window.open('https://forms.yandex.ru/u/6b24ec57de8ec346c56d23d6', '_blank', 'noopener');
  });
  document.getElementById('feedback-send')?.addEventListener('click', () => void sendFeedback());
  document.getElementById('feedback-download')?.addEventListener('click', () => void downloadFeedbackReportClick());
  document.getElementById('feedback-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeFeedbackModal();
  });
  document.getElementById('feedback-file')?.addEventListener('change', () => {
    const input = document.getElementById('feedback-file') as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file) { setFeedbackStatus(''); return; }
    const error = validateFeedbackFile(file);
    setFeedbackStatus(error ?? ('Выбран файл: ' + file.name + ' (' + Math.round(file.size / 1024) + ' КБ)'), error ? 'error' : 'info');
  });
  document.getElementById('feedback-modal')?.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Escape') closeFeedbackModal();
  });
  (document.getElementById('road-edit-toggle') as HTMLButtonElement).addEventListener('click', () => {
    if (!proUi || uiMode !== 'stops') return;
    if (roadNodeEdit) {
      resetRoadNodeEditor();
      render();
      updateRoadNodeUi();
      return;
    }
    roadNodeEdit = true;
    selectedRoadNodeId = null;
    selectedRoadWayId = null;
    map.getCanvas().style.cursor = 'crosshair';
    render();
    updateRoadNodeUi();
  });
  (document.getElementById('road-insert-toggle') as HTMLButtonElement).addEventListener('click', () => toggleRoadInsertMode());
  (document.getElementById('road-node-move') as HTMLButtonElement).addEventListener('click', () => toggleRoadNodeMoveMode());
  (document.getElementById('road-node-delete') as HTMLButtonElement).addEventListener('click', () => void requestDeleteRoadNode());
  document.getElementById('road-tags-delete-ok')?.addEventListener('click', () => closeRoadTagsDeleteModal(true));
  document.getElementById('road-tags-delete-cancel')?.addEventListener('click', () => closeRoadTagsDeleteModal(false));
  document.getElementById('road-tags-delete-modal')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeRoadTagsDeleteModal(false);
  });
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-road-group="kind"] button'))) {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.roadKind;
      if (kind) setRoadNodeKind(kind);
    });
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-road-group="direction"] button'))) {
    btn.addEventListener('click', () => {
      if (btn.dataset.roadDir) setRoadNodeOption('direction', btn.dataset.roadDir);
    });
  }
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-road-group="calming"] button'))) {
    btn.addEventListener('click', () => {
      if (btn.dataset.roadCalming) setRoadNodeOption('calming', btn.dataset.roadCalming);
    });
  }
  document.getElementById('road-migrate-crossing')?.addEventListener('click', () => migrateLegacyCrossing());
  document.getElementById('road-node-tag-add')?.addEventListener('click', () => addRoadNodeTag());
  (document.getElementById('road-crossing-marked') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    setRoadNodeOption('marked', (event.target as HTMLInputElement).checked);
  });
  (document.getElementById('road-crossing-signals') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    setRoadNodeOption('signals', (event.target as HTMLInputElement).checked);
  });
  (document.getElementById('road-crossing-raised') as HTMLInputElement | null)?.addEventListener('change', (event) => {
    setRoadNodeOption('raised', (event.target as HTMLInputElement).checked);
  });
  (document.getElementById('area-show') as HTMLButtonElement).addEventListener('click', () => {
    if (!selectedArea) return;
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    for (const [lon, lat] of selectedArea.points) {
      minLon = Math.min(minLon, lon);
      minLat = Math.min(minLat, lat);
      maxLon = Math.max(maxLon, lon);
      maxLat = Math.max(maxLat, lat);
    }
    map.fitBounds([[minLon, minLat], [maxLon, maxLat]], { padding: 100, duration: 600 });
  });
  renderHistory();
  const stopNameInput = document.getElementById('stop-name') as HTMLInputElement;
  stopNameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveStop();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      hideStopForm();
    }
  });
  for (const id of ['stop-name-alt-lang', 'stop-name-alt']) {
    document.getElementById(id)?.addEventListener('keydown', (event) => {
      const key = (event as KeyboardEvent).key;
      if (key === 'Enter') {
        event.preventDefault();
        saveStop();
      } else if (key === 'Escape') {
        event.preventDefault();
        hideStopForm();
      }
    });
  }
  const platformPickerBtn = document.getElementById('stop-platform-btn');
  const platformPickerList = document.getElementById('stop-platform-list');
  platformPickerBtn?.addEventListener('click', () => {
    if (!pendingStop) return;
    const list = document.getElementById('stop-platform-list');
    if (!list) return;
    if (list.classList.contains('hidden')) openPlatformList();
    else closePlatformList();
  });
  platformPickerBtn?.addEventListener('keydown', (event) => {
    const key = (event as KeyboardEvent).key;
    if (key === 'Escape') {
      closePlatformList();
    } else if (key === 'ArrowDown') {
      event.preventDefault();
      openPlatformList();
      platformPickerList?.querySelector<HTMLElement>('.platform-option')?.focus();
    }
  });
  platformPickerList?.addEventListener('mouseleave', () => {
    const hidden = document.getElementById('stop-platform-select') as HTMLInputElement | null;
    highlightPlatformValue(hidden?.value ?? '');
  });
  platformPickerList?.addEventListener('keydown', (event) => {
    const key = (event as KeyboardEvent).key;
    if (key === 'Escape') {
      event.preventDefault();
      closePlatformList();
      platformPickerBtn?.focus();
      return;
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
    event.preventDefault();
    const rows = Array.from(platformPickerList?.querySelectorAll<HTMLButtonElement>('.platform-option') ?? []);
    const idx = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = key === 'ArrowDown' ? Math.min(rows.length - 1, idx + 1) : Math.max(0, idx - 1);
    rows[next]?.focus();
  });
  document.addEventListener('pointerdown', (event) => {
    const listEl = document.getElementById('stop-platform-list');
    if (!listEl || listEl.classList.contains('hidden')) return;
    const target = event.target as Node | null;
    if (target && (listEl.contains(target) || document.getElementById('stop-platform-btn')?.contains(target))) return;
    closePlatformList();
  });
  window.addEventListener('resize', () => positionPlatformList());
  window.addEventListener('scroll', () => positionPlatformList(), true);

  // Правый клик по карте: открыть это место в iD на osm.org или в JOSM
  const mapMenuEl = document.getElementById('map-menu') as HTMLDivElement;
  const hideMapMenu = (): void => {
    mapMenuEl.classList.add('hidden');
    mapMenuEl.textContent = '';
  };
  const mapMenuItem = (text: string, title: string, action: () => void): void => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.title = title;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      hideMapMenu();
      action();
    });
    mapMenuEl.appendChild(button);
  };
  map.on('contextmenu', (event) => {
    const oe = event.originalEvent;
    if (!oe || !window.matchMedia('(pointer: fine)').matches) return;
    oe.preventDefault();
    const lng = event.lngLat.lng;
    const lat = event.lngLat.lat;
    const zoom = Math.max(15, Number(map.getZoom().toFixed(2)));
    mapMenuEl.textContent = '';
    mapMenuItem('Открыть в iD', 'Редактор iD на openstreetmap.org', () => {
      window.open('https://www.openstreetmap.org/edit#map=' + zoom + '/'
        + lat.toFixed(7) + '/' + lng.toFixed(7), '_blank', 'noopener');
    });
    mapMenuItem('Открыть в JOSM', 'Загрузить окрестность в JOSM (включите Remote control в настройках JOSM)', () => {
      // видимая область, но не больше ~1 км вокруг точки клика
      const b = map.getBounds();
      const half = 0.01;
      const left = Math.max(b.getWest(), lng - half);
      const right = Math.min(b.getEast(), lng + half);
      const bottom = Math.max(b.getSouth(), lat - half);
      const top = Math.min(b.getNorth(), lat + half);
      const url = 'http://127.0.0.1:8111/load_and_zoom?left=' + left.toFixed(7)
        + '&right=' + right.toFixed(7) + '&bottom=' + bottom.toFixed(7) + '&top=' + top.toFixed(7);
      setStatus('Открываю JOSM… (нужен включённый Remote control в JOSM)', 'loading');
      window.open(url, '_blank', 'noopener');
    });
    mapMenuItem('Открыть Яндекс Панорамы здесь', 'Открыть панорамы Яндекса в этой точке карты', () => {
      const point = lng.toFixed(6) + ',' + lat.toFixed(6);
      const bearing = ((map.getBearing() % 360) + 360) % 360;
      const params = 'll=' + point + '&z=18&l=stv%2Csta&panorama%5Bpoint%5D=' + point
        + '&panorama%5Bdirection%5D=' + bearing.toFixed(1) + '%2C0&panorama%5Bspan%5D=120%2C60';
      window.open('https://yandex.ru/maps/?' + params, '_blank', 'noopener');
    });
    mapMenuEl.classList.remove('hidden');
    const rect = mapMenuEl.getBoundingClientRect();
    mapMenuEl.style.left = Math.max(8, Math.min(oe.clientX, window.innerWidth - rect.width - 8)) + 'px';
    mapMenuEl.style.top = Math.max(8, Math.min(oe.clientY, window.innerHeight - rect.height - 8)) + 'px';
  });
  map.on('click', hideMapMenu);
  map.on('movestart', hideMapMenu);
  // Пользователь тянет карту — не боремся с ним за камеру, отпускаем модельку.
  map.on('dragstart', () => {
    if (!fleetFollow) return;
    releaseFleetFollow();
    setDriveStatus('Слежение отпущено · карта снова под вами');
  });
  document.addEventListener('pointerdown', (event) => {
    if (!mapMenuEl.contains(event.target as Node)) hideMapMenu();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideMapMenu();
  });

  map.on('click', (event) => {
    if (routeStopsEdit) {
      if (routeStopsEditAddPending) createRouteStopInVisualMode(event.lngLat.lng, event.lngLat.lat);
      else toggleVisualRouteStop(event.lngLat.lng, event.lngLat.lat);
      return;
    }
    if (xmasAddMode) {
      const kind = (document.getElementById('xmas-kind') as HTMLSelectElement | null)?.value || 'tree';
      const name = ((document.getElementById('xmas-name') as HTMLInputElement | null)?.value ?? '').trim();
      const tags: Record<string, string> = { 'xmas:feature': kind };
      if (name) tags.name = name;
      const node: OsmNode = {
        type: 'node',
        id: nextXmasId--,
        version: 0,
        lon: event.lngLat.lng,
        lat: event.lngLat.lat,
        tags,
      } as OsmNode;
      createdXmas.push(node);
      pushHistory('новогодний объект ' + kind, () => {
        const idx = createdXmas.indexOf(node);
        if (idx >= 0) createdXmas.splice(idx, 1);
        renderCreatedXmasList();
        render();
      }, () => {
        createdXmas.push(node);
        renderCreatedXmasList();
        render();
      });
      renderCreatedXmasList();
      render();
      setDriveStatus('Новогодний объект добавлен: ' + (name || kind) + ' · кликайте дальше или Esc');
      setStatus('Новый объект xmas:feature=' + kind + ' добавлен в черновик');
      return;
    }
    if (pickingStartPlatformFor) {
      const stop = pickingStartPlatformFor;
      const lon = event.lngLat.lng;
      const lat = event.lngLat.lat;
      const stopTags = liveTagsFor('node', stop.node.id) ?? stop.node.tags;
      const stopMode = stopModeForRpt(stopTags) as CreatedStop['mode'];
      const platform: CreatedPlatformNode = {
        tempId: nextPlatformId--,
        lon,
        lat,
        name: stop.label,
        stopId: stop.node.id,
        mode: stopMode,
      };
      const stopNameTags = altNameTags(stopTags);
      if (rptEnabled || Object.keys(stopNameTags).length > 0) {
        platform.tags = withAltNames(
          rptEnabled ? refinedPlatformTags(stop.label, stopMode) : defaultPlatformTags(stop.label, stopMode),
          stopNameTags,
        );
      }
      createdPlatforms.push(platform);
      const area: StopAreaDraft = {
        id: nextAreaId--,
        name: stop.label,
        stopId: stop.node.id,
        platformType: 'node',
        platformId: platform.tempId,
      };
      newAreas.push(area);
      pushHistory('платформа для «' + stop.label + '»', () => {
        const i = createdPlatforms.indexOf(platform);
        if (i >= 0) createdPlatforms.splice(i, 1);
        const j = newAreas.indexOf(area);
        if (j >= 0) newAreas.splice(j, 1);
      });
      pickingStartPlatformFor = null;
      updateActiveStop(map, null, null);
      map.getCanvas().style.cursor = '';
      renderCreatedStops();
      refreshStopCandidates();
      render();
      preparedStartPlatform = { ref: { type: 'node', id: platform.tempId }, label: platform.name, lon, lat };
      setDriveStatus('Платформа для «' + stop.label + '» создана');
      void startDrive();
      return;
    }
    if (addMemberMode) {
      const member = memberAtClick(event.lngLat.lng, event.lngLat.lat);
      setAddMemberMode(false);
      if (!member) {
        setDriveStatus('Рядом нет остановки или платформы · кликните ближе к точке');
        return;
      }
      addDraftMember(member);
      return;
    }
    if (pickingDraftCut && !driving) {
      const cut = draftCutPreviewAt([event.lngLat.lng, event.lngLat.lat]);
      if (!cut) {
        setDriveStatus('Кликните ближе к линии черновика');
        return;
      }
      const ok = trimDraftPathAtDistance(cut.s);
      discardDraftCutPick();
      setDriveStatus(ok
        ? 'Черновик обрезан — можно продолжить запись с этой точки'
        : 'Не удалось обрезать черновик в этой точке — выберите место подальше от начала и конца');
      return;
    }
    if (driving && drive?.hasJunction()) {
      const pick = nearestJunctionCandidate([event.lngLat.lng, event.lngLat.lat]);
      if (pick && pick.distance < 60) {
        const target = pick.candidate;
        const ok = target.parent
          ? drive.chooseEdge(target.parent, target.id)
          : drive.chooseEdge(target.id);
        if (ok) {
          updateHoverRoad(map, null);
          setDriveStatus(target.parent ? 'Едем через узел к выбранной улице' : 'Едем по выбранной улице');
          return;
        }
      }
    }

    if (driving && drive?.stoppedAtStop()) {
      const road = drive.roadAhead();
      if (road.length > 0
          && distanceToLine([event.lngLat.lng, event.lngLat.lat], road) < 60) {
        leaveStopVisit();
        return;
      }
    }

    if (driving && drive?.expectingGo()) {
      const road = drive.roadAhead();
      if (road.length > 0
          && distanceToLine([event.lngLat.lng, event.lngLat.lat], road) < 60) {
        resumeDrive();
        return;
      }
    }

    if (driving && drive?.awaitingStart()) {
      const ends = drive.startEnds();
      if (ends) {
        const clickPoint: [number, number] = [event.lngLat.lng, event.lngLat.lat];
        if (distanceMeters(clickPoint, ends.a) < distanceMeters(clickPoint, ends.b)) {
          drive.flipStart();
        }
        drive.beginMove();
        junctionEl.classList.add('hidden');
        document.getElementById('junction-actions')?.classList.add('hidden');
        setDriveStatus('Едем до первой развилки…');
      }
      return;
    }

    if (moveTargetExistingPlatform) {
      const platform = moveTargetExistingPlatform;
      const id = platform.id;
      const prev = movedStops.get(id);
      setNodeMovedPoint(id, { lon: event.lngLat.lng, lat: event.lngLat.lat });
      pushHistory('перенос платформы «' + platform.name + '»', () => {
        setNodeMovedPoint(id, prev ?? null);
      }, () => {
        setNodeMovedPoint(id, { lon: event.lngLat.lng, lat: event.lngLat.lat });
      });
      render();
      renderStopEdit();
      setDriveStatus('Платформа «' + platform.name + '» на новом месте · кликайте дальше · M или Esc — выключить');
      return;
    }
    if (moveTargetDraftPlatform) {
      const platform = moveTargetDraftPlatform;
      const lon = event.lngLat.lng;
      const lat = event.lngLat.lat;
      const prev = { lon: platform.lon, lat: platform.lat };
      platform.lon = lon;
      platform.lat = lat;
      pushHistory('перенос платформы «' + platform.name + '»', () => {
        platform.lon = prev.lon;
        platform.lat = prev.lat;
        renderCreatedStops();
        render();
        renderStopEdit();
      }, () => {
        platform.lon = lon;
        platform.lat = lat;
        renderCreatedStops();
        render();
        renderStopEdit();
      });
      renderCreatedStops();
      render();
      renderStopEdit();
      setDriveStatus('Платформа «' + platform.name + '» на новом месте · кликайте дальше · M или Esc — выключить');
      return;
    }
    if (pendingPlatformForStop) {
      const stop = pendingPlatformForStop;
      const stopTags = liveTagsFor('node', stop.node.id) ?? stop.node.tags;
      const stopMode = stopModeForRpt(stopTags) as CreatedStop['mode'];
      const platform: CreatedPlatformNode = {
        tempId: nextPlatformId--,
        lon: event.lngLat.lng,
        lat: event.lngLat.lat,
        name: stop.label,
        stopId: stop.node.id,
        mode: stopMode,
      };
      const stopNameTags = altNameTags(stopTags);
      if (rptEnabled || Object.keys(stopNameTags).length > 0) {
        platform.tags = withAltNames(
          rptEnabled ? refinedPlatformTags(stop.label, stopMode) : defaultPlatformTags(stop.label, stopMode),
          stopNameTags,
        );
      }
      createdPlatforms.push(platform);
      const area: StopAreaDraft = {
        id: nextAreaId--,
        name: stop.label,
        stopId: stop.node.id,
        platformType: 'node',
        platformId: platform.tempId,
      };
      newAreas.push(area);
      pushHistory('платформа для «' + stop.label + '»', () => {
        const i = createdPlatforms.indexOf(platform);
        if (i >= 0) createdPlatforms.splice(i, 1);
        const j = newAreas.indexOf(area);
        if (j >= 0) newAreas.splice(j, 1);
      });
      pendingPlatformForStop = null;
      updateActiveStop(map, null, null);
      map.getCanvas().style.cursor = '';
      renderCreatedStops();
      render();
      renderStopEdit();
      renderOutlines();
      setDriveStatus('Платформа и отношение остановки для «' + stop.label + '» добавлены');
      return;
    }
    if (pendingStopForPlatform) {
      const target = pendingStopForPlatform;
      const snap = snapToWay(data, event.lngLat.lng, event.lngLat.lat, 60);
      const targetTags = target.type === 'node'
        ? (liveTagsFor('node', target.id) ?? data.nodes.get(target.id)?.tags ?? {})
        : (liveTagsFor('way', target.id) ?? data.ways.get(target.id)?.tags ?? {});
      // Ручная остановка от платформы тоже привязывается к дороге: при экспорте её узел
      // вставляется в way (а не остаётся отдельной точкой рядом с линией).
      const attachWay = snap ? wayAttachInfo(snap.wayId, [snap.lon, snap.lat]) : undefined;
      const created: CreatedStop = {
        tempId: nextTempId--,
        lon: snap ? snap.lon : event.lngLat.lng,
        lat: snap ? snap.lat : event.lngLat.lat,
        name: target.name,
        mode: snap?.mode ?? ((stopModeForRpt(targetTags) as CreatedStop['mode']) || 'bus'),
        ...(attachWay ? { attachWay } : {}),
      };
      createdStops.push(created);
      const existingArea = stopAreaRelationsForPlatform(target)[0] ?? null;
      const draftArea = existingArea ? undefined : stopAreaDraftsForPlatform(target)[0];
      const area: StopAreaDraft | null = existingArea || draftArea ? null : {
        id: nextAreaId--,
        name: target.name,
        stopId: created.tempId,
        platformType: target.type,
        platformId: target.id,
      };
      if (existingArea) {
        const list = addedAreaStops.get(existingArea.id) ?? [];
        list.push(created.tempId);
        addedAreaStops.set(existingArea.id, list);
        pushHistory('остановка для платформы «' + target.name + '»', () => {
          const i = createdStops.indexOf(created);
          if (i >= 0) createdStops.splice(i, 1);
          const ids = addedAreaStops.get(existingArea.id);
          if (ids) {
            const k = ids.indexOf(created.tempId);
            if (k >= 0) ids.splice(k, 1);
            if (ids.length === 0) addedAreaStops.delete(existingArea.id);
          }
        });
      } else if (draftArea) {
        if (!draftArea.extraStopIds) draftArea.extraStopIds = [];
        draftArea.extraStopIds.push(created.tempId);
        pushHistory('остановка для платформы «' + target.name + '»', () => {
          const i = createdStops.indexOf(created);
          if (i >= 0) createdStops.splice(i, 1);
          const k = draftArea.extraStopIds?.indexOf(created.tempId) ?? -1;
          if (k >= 0) draftArea.extraStopIds!.splice(k, 1);
        });
      } else if (area) {
        newAreas.push(area);
        pushHistory('остановка для платформы «' + target.name + '»', () => {
          const i = createdStops.indexOf(created);
          if (i >= 0) createdStops.splice(i, 1);
          const j = newAreas.indexOf(area);
          if (j >= 0) newAreas.splice(j, 1);
        });
      }
      pendingStopForPlatform = null;
      updateActiveStop(map, null, null);
      map.getCanvas().style.cursor = '';
      renderCreatedStops();
      render();
      renderStopEdit();
      renderOutlines();
      setDriveStatus(existingArea || draftArea
        ? 'Stop_position «' + target.name + '» добавлена в отношение остановки платформы'
        : 'Остановка и отношение остановки для платформы «' + target.name + '» добавлены');
      return;
    }
    if (moveTargetNewPlatform && moveTargetNewPlatform.platform) {
      const owner = moveTargetNewPlatform;
      const platform = owner.platform!;
      const prev = { lon: platform.lon, lat: platform.lat };
      platform.lon = event.lngLat.lng;
      platform.lat = event.lngLat.lat;
      pushHistory('перенос платформы «' + owner.name + '»', () => {
        platform.lon = prev.lon;
        platform.lat = prev.lat;
      });
      renderCreatedStops();
      render();
      renderStopEdit();
      setDriveStatus('Платформа «' + owner.name + '» на новом месте · кликайте дальше · M или Esc — выключить');
      return;
    }
    if (moveTargetCreated) {
      const created = moveTargetCreated;
      const prev = {
        lon: created.lon,
        lat: created.lat,
        platform: created.platform ? { ...created.platform } : undefined,
      };
      created.lon = event.lngLat.lng;
      created.lat = event.lngLat.lat;
      pushHistory('перенос «' + created.name + '»', () => {
        created.lon = prev.lon;
        created.lat = prev.lat;
      });
      renderCreatedStops();
      render();
      renderStopEdit();
      setDriveStatus('Остановка «' + created.name + '» на новом месте · кликайте дальше · M или Esc — выключить');
      return;
    }
    if (moveTarget) {
      const movedId = moveTarget.node.id;
      const prevMove = movedStops.get(movedId);
      const movedPoint = { lon: event.lngLat.lng, lat: event.lngLat.lat };
      setNodeMovedPoint(movedId, movedPoint);
      const name = moveTarget.label;
      pushHistory('перенос «' + name + '»', () => {
        setNodeMovedPoint(movedId, prevMove ?? null);
      }, () => {
        setNodeMovedPoint(movedId, movedPoint);
      });
      render();
      renderStopEdit();
      setDriveStatus('Остановка «' + name + '» на новом месте · кликайте дальше · M или Esc — выключить');
      return;
    }
    if (platformTarget) {
      const targetNameTags = altNameTags(platformTarget.tags);
      const targetHasAlt = Object.keys(targetNameTags).length > 0;
      platformTarget.platform = {
        tempId: nextPlatformId--,
        lon: event.lngLat.lng,
        lat: event.lngLat.lat,
        ...(rptEnabled || targetHasAlt ? {
          tags: withAltNames(
            rptEnabled ? refinedPlatformTags(platformTarget.name, platformTarget.mode) : defaultPlatformTags(platformTarget.name, platformTarget.mode),
            targetNameTags,
          ),
        } : {}),
      };
      platformTarget.areaId = nextAreaId--;
      const name = platformTarget.name;
      const owner = platformTarget;
      const createdPlatformRef = owner.platform;
      const createdAreaId = owner.areaId;
      pushHistory('платформа для «' + name + '»', () => {
        owner.platform = undefined;
        owner.areaId = undefined;
      }, () => {
        owner.platform = createdPlatformRef;
        owner.areaId = createdAreaId;
      });
      platformTarget = null;
      updateActiveStop(map, null, null);
      map.getCanvas().style.cursor = '';
      renderCreatedStops();
      render();
      renderStopEdit();
      renderOutlines();
      setDriveStatus('Платформа и отношение остановки для «' + name + '» готовы');
      return;
    }
    if (handleRoadNodeMapClick(event)) return;
    if (addStopMode) {
      // Платформу ставим в реальной точке клика (не притягиваем к оси дороги);
      // ветка должна идти раньше выбора существующих объектов, иначе клик рядом
      // с существующей остановкой выбирал её вместо создания новой платформы.
      const lng = event.lngLat.lng;
      const lat = event.lngLat.lat;
      const near = snapToWay(data, lng, lat, 60);
      showStopForm(lng, lat, near?.mode ?? 'bus', near?.wayId ?? 0);
      return;
    }
    if (uiMode === 'stops') {
    // точки-кандидаты: ближайшие к курсору
    const R = 16;
    const box: [[number, number], [number, number]] = [
      [event.point.x - R, event.point.y - R],
      [event.point.x + R, event.point.y + R],
    ];
    const pointLayers = ['stops', 'platform-points', 'new-stops-dot', 'new-platforms-dot'];
    const candidates: { layer: string; feature: any; distance: number }[] = [];
    for (const feature of map.queryRenderedFeatures(box, { layers: pointLayers })) {
      const geom = feature.geometry;
      if (!geom || geom.type !== 'Point') continue;
      const pt = map.project(geom.coordinates as [number, number]);
      const distance = Math.hypot(pt.x - event.point.x, pt.y - event.point.y);
      if (distance > 16) continue;
      candidates.push({ layer: feature.layer.id, feature, distance });
    }
    candidates.sort((left, right) => left.distance - right.distance);

    // цикл по пользователю: объект → его отношение → объект → …
    const steps: any[] = [];
    if (candidates.length > 0) {
      const first = candidates[0];
      steps.push({ type: 'point', pick: first });
      const group = areaGroupFor(Number(first.feature.properties?.id));
      if (group) steps.push({ type: 'area', group });
    }

    if (steps.length > 0) {
      const now = performance.now();
      const sameSpot = lastPick !== null
        && Math.hypot(event.point.x - lastPick.x, event.point.y - lastPick.y) < 4
        && now - lastPick.time < 2500;
      const index = sameSpot ? (lastPick!.index + 1) % steps.length : 0;
      lastPick = { x: event.point.x, y: event.point.y, index, time: now };
      const step = steps[index];

      if (step.type === 'area') {
        selectAreaGroup(step.group);
        return;
      }

      const best = step.pick;
      const id = Number(best.feature.properties?.id);
      if (best.layer === 'stops') {
        const stop = stopCandidates.find((item) => item.node.id === id) ?? null;
        if (stop) {
          selectStop(stop);
          return;
        }
      } else if (best.layer === 'platform-points') {
        const geom = best.feature.geometry;
        const name = String(best.feature.properties?.name ?? '') || ('Платформа ' + id);
        selectExistingPlatform({ id, type: 'node', name, lon: geom.coordinates[0], lat: geom.coordinates[1] });
        return;
      } else if (best.layer === 'new-stops-dot') {
        const created = createdStops.find((item) => item.tempId === id);
        if (created) {
          selectCreated(created);
          return;
        }
      } else if (best.layer === 'new-platforms-dot') {
        const owner = createdStops.find((item) => item.platform && item.platform.tempId === id);
        if (owner) {
          selectCreatedPlatform(owner);
          return;
        }
        const draft = createdPlatforms.find((item) => item.tempId === id);
        if (draft) {
          selectDraftPlatform(draft);
          return;
        }
      }
    }

    const existingPlatformFeature = map.queryRenderedFeatures(event.point, {
      layers: ['platform-points', 'platform-fill', 'platform-line'],
    })[0];
    if (existingPlatformFeature) {
      const id = Number(existingPlatformFeature.properties?.id);
      const name = String(existingPlatformFeature.properties?.name ?? '') || ('Платформа ' + id);
      const geom = existingPlatformFeature.geometry;
      let lon = 0;
      let lat = 0;
      if (geom.type === 'Point') {
        lon = geom.coordinates[0];
        lat = geom.coordinates[1];
      } else if (geom.type === 'Polygon') {
        const ring = geom.coordinates[0];
        for (const c of ring) { lon += c[0]; lat += c[1]; }
        lon /= ring.length;
        lat /= ring.length;
      } else if (geom.type === 'LineString') {
        for (const c of geom.coordinates) { lon += c[0]; lat += c[1]; }
        lon /= geom.coordinates.length;
        lat /= geom.coordinates.length;
      }
      if (Number.isFinite(id) && Number.isFinite(lon)) {
        const isWay = geom.type !== 'Point';
        selectExistingPlatform({ id, type: isWay ? 'way' : 'node', name, lon, lat });
        return;
      }
    }

    const newPlatformFeature = map.queryRenderedFeatures(event.point, { layers: ['new-platforms-dot'] })[0];
    if (newPlatformFeature) {
      const platformId = Number(newPlatformFeature.properties?.id);
      const owner = createdStops.find((item) => item.platform && item.platform.tempId === platformId);
      if (owner) {
        selectCreatedPlatform(owner);
        return;
      }
      const draft = createdPlatforms.find((item) => item.tempId === platformId);
      if (draft) {
        selectDraftPlatform(draft);
        return;
      }
    }

    }

    if (pickingExistingPlatformFor) {
      const point: LonLat = [event.lngLat.lng, event.lngLat.lat];
      let bestPlatform: PlatformCandidate | null = null;
      let bestDist = 80;
      for (const platform of platformCandidates) {
        if (platform.ref.id <= 0) continue;
        const d = distanceMeters(point, [platform.lon, platform.lat]);
        if (d < bestDist) { bestDist = d; bestPlatform = platform; }
      }
      if (!bestPlatform) {
        setDriveStatus('Рядом нет существующей платформы — кликните ближе к платформе · Esc — отмена');
        return;
      }
      attachExistingPlatformToStop(pickingExistingPlatformFor, bestPlatform);
      return;
    }
    if (pickingStart) {
      const lng = event.lngLat.lng;
      const lat = event.lngLat.lat;
      if (startPickKind === 'new') {
        const snap = snapToWay(data, lng, lat, 60);
        if (!snap) {
          setDriveStatus('Рядом нет дороги или рельсов — кликните ближе к линии');
          return;
        }
        pickingStart = false;
        updateActiveStop(map, null);
        map.getCanvas().style.cursor = '';
        openNewStartStopForm(snap);
        return;
      }
      const pick = startPickAt(lng, lat);
      if (pick?.kind === 'stop' && pick.stop) {
        startStopCandidate = pick.stop;
        startPlatformCandidate = null;
        lastStartPickMode = 'existing';
        setStart([pick.lon, pick.lat], pick.label);
        finishStartPick();
        return;
      }
      if (pick?.kind === 'platform' && pick.platform) {
        startStopCandidate = null;
        startPlatformCandidate = pick.platform;
        lastStartPickMode = 'existing';
        setStart([pick.lon, pick.lat], pick.label);
        finishStartPick();
        return;
      }
      if (startPickKind === 'road') {
        startStopCandidate = null;
        startPlatformCandidate = null;
        const snap = snapToWay(data, lng, lat, 60);
        if (snap) setStart([snap.lon, snap.lat], 'точка на дороге');
        else setStart([lng, lat], 'точка на дороге');
        finishStartPick();
        return;
      }
      setDriveStatus('Кликните по существующей остановке или платформе');
      return;
    }

    lastPick = null;

    // «Транспорт» в просмотре: клик по едущей модельке — схватить и вести её.
    if (fleetActive() && !driving && !routeRun && !addMemberMode && !addStopMode && !pickingStart) {
      const native = event.originalEvent as MouseEvent | undefined;
      const rect = map.getCanvas().getBoundingClientRect();
      const pick = fleet3d.pickVehicle(
        native ? native.clientX : event.point.x + rect.left,
        native ? native.clientY : event.point.y + rect.top,
      );
      if (pick) {
        startFleetFollow(pick);
        return;
      }
      if (fleetFollow) {
        // Первый клик по пустому месту отпускает слежение, но оставляет маршрут выбранным.
        releaseFleetFollow();
        setDriveStatus('Слежение отпущено · маршрут остаётся выбранным · ещё раз по пустому месту — снять выделение');
        return;
      }
      // Следующий клик по пустому месту (уже без слежения) снимает выделение маршрута.
      if (selectedRouteKey) {
        selectStop(null);
        selectRoute(null);
        setDriveStatus('Выбор маршрута снят');
        return;
      }
    }

    if (uiMode === 'stops') {
      const areaFeatures = map.queryRenderedFeatures(event.point, { layers: ['stop-area-fill'] });
      const areaFeature = areaFeatures.find((item) => Number.isFinite(Number(item.properties?.id)));
      if (areaFeature) {
        selectArea(areaFeature as unknown as { geometry: { coordinates: number[][][] }; properties: Record<string, unknown> });
        return;
      }
    }

    // В обычном просмотре клик по остановке/платформе открывает список её маршрутов
    // (без редактирования — для правок есть раздел «Остановки»).
    if (uiMode === 'view' && !driving && !routeRun && !fleetActive() && openStopCardAt(event.point)) {
      return;
    }
    // выбор маршрута кликом по линии: в просмотре всегда,
    // в редактировании — когда не идёт запись и не выбираем старт
    // в «Транспорте» линии скрыты: маршрут там выбирается кликом по модельке, а не по невидимой линии
    const canSelectRoute = uiMode !== 'stops' && !fleetActive() && !driving && !routeModification && !routeRedraw;
    if (canSelectRoute) {
      const route = routeAt({ x: event.point.x, y: event.point.y });
      if (route) {
        const alreadySelected = selectedRouteKey === route.key;
        selectRoute(route.key, alreadySelected);
        void ensureRelationLoaded(route.key);
        maybeOfferOldRoutePrompt(route.key);
        return;
      }
    }
    selectStop(null);
    // клик по пустому месту снимает выделение маршрута (но не во время просмотра-запуска)
    if (canSelectRoute && selectedRouteKey && !routeRun) selectRoute(null);
  });

  const tooltip = document.getElementById('route-tooltip') as HTMLDivElement;
  const hideTooltip = (): void => {
    tooltip.classList.add('hidden');
    if (!pickingStart) map.getCanvas().style.cursor = '';
  };
  /** Подсказка маршрута: номер, название и направление «откуда → куда». */
  const showRouteTooltip = (group: RouteGroup, x: number, y: number): void => {
    tooltip.textContent = '';
    const head = document.createElement('b');
    head.textContent = group.label;
    tooltip.appendChild(head);
    const name = document.createElement('div');
    name.textContent = group.name;
    tooltip.appendChild(name);
    const from = group.relation.tags.from ?? '';
    const to = group.relation.tags.to ?? '';
    if (from || to) {
      const dir = document.createElement('div');
      dir.textContent = from + ' → ' + to;
      tooltip.appendChild(dir);
    }
    tooltip.style.left = Math.min(window.innerWidth - 280, x + 16) + 'px';
    tooltip.style.top = Math.min(window.innerHeight - 90, y + 16) + 'px';
    tooltip.classList.remove('hidden');
    map.getCanvas().style.cursor = 'pointer';
  };
  /** Поиск едущей модельки под курсором (режим «Транспорт»). */
  const fleetPickAtEvent = (event: { point: { x: number; y: number }; originalEvent?: unknown }): FleetPick | null => {
    if (!fleetActive() || driving || routeRun) return null;
    const native = event.originalEvent as MouseEvent | undefined;
    const rect = map.getCanvas().getBoundingClientRect();
    return fleet3d.pickVehicle(
      native ? native.clientX : event.point.x + rect.left,
      native ? native.clientY : event.point.y + rect.top,
    );
  };
  map.on('mousemove', (event) => {
    if (pickingStartPlatformFor) {
      updateActiveStop(map, null, [event.lngLat.lng, event.lngLat.lat]);
      map.getCanvas().style.cursor = 'crosshair';
      return;
    }
    if (uiMode === 'stops' && !driving) {
      if (addStopMode) {
        // Платформа — первичный объект и ставится в реальной точке клика (не на оси дороги).
        // Пока форма выбора точки открыта, не перетираем поставленную точку движением мыши.
        if (!pendingStop) updateActiveStop(map, null, [event.lngLat.lng, event.lngLat.lat]);
        map.getCanvas().style.cursor = 'crosshair';
        return;
      }
      if (pendingPlatformForStop || platformTarget) {
        // Призрак платформы — зелёный шарик под курсором.
        updateActiveStop(map, null, [event.lngLat.lng, event.lngLat.lat]);
        map.getCanvas().style.cursor = 'crosshair';
        return;
      }
      if (pendingStopForPlatform) {
        const snap = snapToWay(data, event.lngLat.lng, event.lngLat.lat, 60);
        updateActiveStop(map, [snap ? snap.lon : event.lngLat.lng, snap ? snap.lat : event.lngLat.lat], null);
        map.getCanvas().style.cursor = 'crosshair';
        return;
      }
      updateActiveStop(map, null, null);
      return;
    }
    if (driving && drive?.hasJunction()) {
      const pick = nearestJunctionCandidate([event.lngLat.lng, event.lngLat.lat]);
      updateHoverRoad(map, pick && pick.distance < 60 ? pick.candidate.coords : null);
      map.getCanvas().style.cursor = pick && pick.distance < 60 ? 'pointer' : '';
      return;
    }
    if (pickingStart) {
      const lng = event.lngLat.lng;
      const lat = event.lngLat.lat;
      if (startPickKind === 'new') {
        // Новый старт: жёлтый шарик прилипает к дороге/рельсам, где встанет новая остановка.
        const snap = snapToWay(data, lng, lat, 60);
        updateActiveStop(map, snap ? [snap.lon, snap.lat] : null, null);
        map.getCanvas().style.cursor = snap ? 'pointer' : 'crosshair';
        return;
      }
      const pick = startPickAt(lng, lat);
      if (pick?.kind === 'stop' && pick.stop) {
        // Остановка: жёлтый шарик (и зелёный у её платформы, если есть).
        const ref = pick.stop.platform;
        const createdPlatform = ref && ref.type === 'node' ? createdPlatforms.find((item) => item.tempId === ref.id) : undefined;
        const platformPt = ref
          ? (createdPlatform ? [createdPlatform.lon, createdPlatform.lat] as [number, number] : livePlatformPoint(ref))
          : null;
        updateActiveStop(map, [pick.lon, pick.lat], platformPt);
        map.getCanvas().style.cursor = 'pointer';
        return;
      }
      if (pick?.kind === 'platform') {
        // Платформа (существующая или свежесозданная): зелёный шарик.
        updateActiveStop(map, null, [pick.lon, pick.lat]);
        map.getCanvas().style.cursor = 'pointer';
        return;
      }
      if (startPickKind === 'existing') {
        updateActiveStop(map, null, null);
        map.getCanvas().style.cursor = 'crosshair';
        return;
      }
      // Иначе — жёлтый шарик-призрак, прилипающий к ближайшей дороге (или прямо под курсором).
      const snap = snapToWay(data, lng, lat, 60);
      updateActiveStop(map, snap ? [snap.lon, snap.lat] : [lng, lat], null);
      map.getCanvas().style.cursor = 'crosshair';
      return;
    }
    if (pickingDraftCut) {
      const cut = draftCutPreviewAt([event.lngLat.lng, event.lngLat.lat]);
      updateActiveStop(map, cut ? cut.point : null, null);
      map.getCanvas().style.cursor = cut ? 'pointer' : 'crosshair';
      return;
    }
    // Режим «Транспорт»: при наведении на модельку показываем её маршрут.
    if (fleetActive() && !driving && !routeRun) {
      const vehicle = fleetPickAtEvent(event);
      if (vehicle) {
        const group = visibleGroups().find((entry) => entry.key === vehicle.key) ?? null;
        if (group) {
          showRouteTooltip(group, event.point.x, event.point.y);
          return;
        }
      }
    }
    // В «Транспорте» линии скрыты — невидимые route-hit не должны ловить курсор,
    // подсказка только у моделилек (и отдельно у ёлок ниже).
    const route = fleetActive() && !driving && !routeRun ? null : routeAt({ x: event.point.x, y: event.point.y });
    if (!route) {
      const xmas = xmasEnabled ? xmas3d.pick(event.lngLat.lng, event.lngLat.lat) : null;
      if (!xmas) {
        hideTooltip();
        return;
      }
      tooltip.textContent = '';
      const xmasHead = document.createElement('b');
      xmasHead.textContent = xmas.icon + ' ' + xmas.label;
      tooltip.appendChild(xmasHead);
      if (xmas.name) {
        const xmasName = document.createElement('div');
        xmasName.textContent = xmas.name;
        tooltip.appendChild(xmasName);
      }
      if (xmas.location) {
        const xmasPlace = document.createElement('div');
        xmasPlace.textContent = xmas.location;
        tooltip.appendChild(xmasPlace);
      }
      tooltip.style.left = Math.min(window.innerWidth - 280, event.point.x + 16) + 'px';
      tooltip.style.top = Math.min(window.innerHeight - 90, event.point.y + 16) + 'px';
      tooltip.classList.remove('hidden');
      map.getCanvas().style.cursor = '';
      return;
    }
    showRouteTooltip(route, event.point.x, event.point.y);
  });
  map.on('mouseout', hideTooltip);

  window.addEventListener('keydown', (event) => {
    if (roadTagsDeleteResolve) {
      if (event.key === 'Enter') { event.preventDefault(); closeRoadTagsDeleteModal(true); }
      else if (event.key === 'Escape') { event.preventDefault(); closeRoadTagsDeleteModal(false); }
      return;
    }
    if (autoStopResolve) {
      if (event.key === 'Escape') { event.preventDefault(); closeAutoStopModal(autoStopCanCancel ? 'cancel' : 'without'); }
      else if (event.key === 'Enter') { event.preventDefault(); closeAutoStopModal(autoStopHasExisting ? 'existing' : 'create'); }
      return;
    }
    if (stopsCheckResolve) {
      if (event.key === 'Escape') { event.preventDefault(); closeStopsChecklist(false); }
      return;
    }
    if (controlsTutorialResolve) {
      if (event.key === 'Escape' || event.key === 'Enter') { event.preventDefault(); closeControlsTutorial(); }
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('reference-add-modal')?.classList.contains('hidden')) {
      event.preventDefault();
      closeReferenceAddModal();
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('route-disable-modal')?.classList.contains('hidden')) {
      event.preventDefault();
      closeRouteDisableModal();
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('route-delete-modal')?.classList.contains('hidden')) {
      event.preventDefault();
      closeRouteDeleteModal();
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('edit-choice-modal')?.classList.contains('hidden')) {
      event.preventDefault();
      hideEditChoiceModal();
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('modify-modal')?.classList.contains('hidden')) {
      event.preventDefault();
      cancelModifyModal();
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('about-modal')?.classList.contains('hidden')) {
      event.preventDefault();
      document.getElementById('about-modal')?.classList.add('hidden');
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('upload-modal')?.classList.contains('hidden')) {
      event.preventDefault();
      closeUploadModal();
      return;
    }
    if (event.key === 'Escape' && xmasAddMode) {
      event.preventDefault();
      setXmasAddMode(false);
      return;
    }
    if (event.key === 'Escape' && addStopMode) {
      event.preventDefault();
      const hadPending = !!pendingStop;
      if (hadPending) cancelStopForm();
      setAddStopMode(false);
      setDriveStatus(hadPending ? 'Добавление платформы отменено' : 'Режим добавления платформы выключен');
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('stop-card-modal')?.classList.contains('hidden')) {
      closeStopCard();
      event.preventDefault();
      return;
    }
    if (pairModalResolve) {
      if (event.key === 'Escape') closePairModal('cancel');
      return;
    }
    if (event.key === 'Escape' && pickingStartPlatformFor) {
      pickingStartPlatformFor = null;
      updateActiveStop(map, null, null);
      map.getCanvas().style.cursor = '';
      setDriveStatus('Создание платформы отменено');
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && (pendingStopForPlatform || pendingPlatformForStop || pickingExistingPlatformFor)) {
      if (cancelPendingStopPlacement()) event.preventDefault();
      return;
    }
    if (wireModalResolve) {
      if (event.key === 'Escape') closeWireModal(false);
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('modify-finish-modal')?.classList.contains('hidden')) {
      event.preventDefault();
      cancelModification();
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('finish-modal')?.classList.contains('hidden')) {
      closeFinishModal();
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('route-wizard')?.classList.contains('hidden')) {
      closeRouteWizard();
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && !document.getElementById('welcome-modal')?.classList.contains('hidden')) {
      if (welcomeJumpStandalone) {
        welcomeJumpStandalone = false;
        hideWelcome();
      } else if (!document.getElementById('welcome-jump-view')?.classList.contains('hidden')) {
        setWelcomeView('location');
      } else {
        hideWelcome();
      }
      event.preventDefault();
      return;
    }
    if (draftModalResolve) {
      if (event.key === 'Escape') closeDraftModal('cancel');
      return;
    }
    // Пока открыто подтверждение резки, остальные горячие клавиши молчат.
    if (splitModalResolve) {
      if (event.key === 'Escape') closeSplitModal(false);
      return;
    }
    const startModal = document.getElementById('start-modal');
    if (event.key === 'Escape' && startModal && !startModal.classList.contains('hidden')) {
      if (!document.getElementById('start-new-view')?.classList.contains('hidden')) backToStartChoice();
      else cancelStartModal();
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && pickingDraftCut) {
      discardDraftCutPick();
      setDriveStatus('Обрезка черновика отменена');
      event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && pickingStart) {
      cancelStartModal();
      event.preventDefault();
      return;
    }
    if (event.target instanceof HTMLInputElement) return;
    if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement
        || (event.target instanceof HTMLElement && event.target.isContentEditable)) return;
    // Ctrl+Z / Ctrl+Shift+Z (и Ctrl+Y) — отменить/повторить действие в приложении.
    // В полях ввода не перехватываем: там работает обычная отмена текста.
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && event.code === 'KeyZ') {
      if (event.shiftKey) {
        if (undone.some((entry) => !!entry.redo)) {
          event.preventDefault();
          redoLast();
        }
      } else if (history.length > 0) {
        event.preventDefault();
        undoLast();
      }
      return;
    }
    if (mod && !event.altKey && !event.shiftKey && (event.code === 'KeyY' || event.key.toLowerCase() === 'y')) {
      if (undone.some((entry) => !!entry.redo)) {
        event.preventDefault();
        redoLast();
      }
      return;
    }
    const isMoveKey = event.code === 'KeyM' || event.key.toLowerCase() === 'm';
    if (roadNodeEdit && selectedRoadNodeId !== null && isMoveKey
        && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      toggleRoadNodeMoveMode();
      return;
    }
    if (isMoveKey && !event.ctrlKey && !event.metaKey && !event.altKey
        && uiMode === 'stops' && (isMoving() || hasStopMoveSelection())) {
      event.preventDefault();
      toggleStopMoveMode();
      return;
    }
    const isInsertKey = event.code === 'KeyN' || event.code === 'Insert'
      || event.key.toLowerCase() === 'n' || event.key === 'Insert';
    if (isInsertKey && !event.ctrlKey && !event.metaKey && !event.altKey
        && roadNodeEdit && proUi && uiMode === 'stops'
        && !document.querySelector('.split-modal:not(.hidden)')) {
      event.preventDefault();
      toggleRoadInsertMode();
      return;
    }
    const isDeleteKey = event.key === 'Delete' || event.code === 'Delete';
    if (isDeleteKey && !event.ctrlKey && !event.metaKey && !event.altKey
        && uiMode === 'stops' && !driving && !isMoving()
        && !document.querySelector('.split-modal:not(.hidden)')) {
      if (roadNodeEdit && proUi && selectedRoadNodeId !== null) {
        event.preventDefault();
        void requestDeleteRoadNode();
        return;
      }
      if (!roadNodeEdit && hasDeletableStopSelection()) {
        event.preventDefault();
        toggleDelete();
        return;
      }
    }
    if (event.code === 'Escape' || event.key === 'Escape') {
      if (!document.getElementById('route-new-stop-modal')?.classList.contains('hidden')) {
        event.preventDefault();
        cancelRouteNewStopModal();
        return;
      }
      if (!document.getElementById('old-route-modal')?.classList.contains('hidden')) {
        event.preventDefault();
        const modal = document.getElementById('old-route-modal');
        const relationId = Number(modal?.dataset.relationId ?? 'NaN');
        if (Number.isFinite(relationId)) oldRouteDismissedId = relationId;
        closeOldRoutePrompt();
        return;
      }
      // Во время вождения/изменения Esc сначала останавливает запись, а не снимает
      // выбор маршрута (иначе изменение оставалось «висеть» без автобуса и с блокировкой).
      if (driving && drive) {
        event.preventDefault();
        if (routeModification) {
          if (draft && draft.path.length >= 2) stopDrive('Участок записан', true);
          else cancelModification();
        } else if (routeRedraw) {
          if (draft && draft.path.length >= 2) stopDrive('Черновик перерисовки записан', true);
          else cancelModification();
        } else {
          stopDrive();
        }
        return;
      }
      if (routeStopsEdit) {
        event.preventDefault();
        if (routeStopsEditAddPending) {
          routeStopsEditAddPending = false;
          map.getCanvas().style.cursor = 'crosshair';
          renderRouteStopsEdit();
          setDriveStatus('Создание новой платформы отменено');
        } else {
          stopRouteStopsEdit();
        }
        return;
      }
      if (routeModification || routeRedraw) {
        event.preventDefault();
        cancelModification();
        return;
      }
      if (addMemberMode) {
        setAddMemberMode(false);
        setDriveStatus('Выбор члена отменён');
        event.preventDefault();
        return;
      }
      if (fleetFollow) {
        releaseFleetFollow();
        setDriveStatus('Слежение отпущено · Esc ещё раз — снять выделение маршрута');
        event.preventDefault();
        return;
      }
      if (routeRun) {
        stopRouteRun();
        event.preventDefault();
        return;
      }
      if (roadNodeEdit && (moveTargetRoadNode !== null || roadInsertMode)) {
        moveTargetRoadNode = null;
        roadInsertMode = false;
        updateRoadNodeUi();
        event.preventDefault();
        return;
      }
      if (isMoving()) {
        endMoveMode();
        setDriveStatus('Режим перемещения выключен');
        event.preventDefault();
        return;
      }
      if (selectedRouteKey) {
        clearRouteSelection();
        event.preventDefault();
        return;
      }
    }
    if (routeRun) {
      const runCode = event.code;
      const runKey = event.key.toLowerCase();
      if (runCode === 'KeyW' || runKey === 'w' || runCode === 'ArrowRight') {
        runForward();
        event.preventDefault();
        return;
      }
      if (runCode === 'KeyS' || runKey === 's' || runCode === 'ArrowLeft') {
        runBack();
        event.preventDefault();
        return;
      }
    }
    if (!driving || !drive) return;
    if (event.target instanceof HTMLInputElement) return;
    // event.code не зависит от раскладки: WASD работает и в русской.
    const code = event.code;
    const key = event.key.toLowerCase();
    if (!['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'Enter', 'Escape'].includes(code)
        && !['w', 'a', 's', 'd', ' ', 'enter', 'escape'].includes(key)) return;
    event.preventDefault();
    if (code === 'Escape' || key === 'escape') {
      stopDrive();
      return;
    }
    const forward = code === 'KeyW' || key === 'w';
    const left = code === 'KeyA' || key === 'a';
    const back = code === 'KeyS' || key === 's';
    const right = code === 'KeyD' || key === 'd';
    const space = code === 'Space' || key === ' ';
    const enter = code === 'Enter' || key === 'enter';
    if (drive.awaitingStart()) {
      if (forward) {
        drive.beginMove();
        junctionEl.classList.add('hidden');
        document.getElementById('junction-actions')?.classList.add('hidden');
        setDriveStatus('Едем до первой развилки…');
      } else if (back) {
        if (drive.flipStart()) setDriveStatus('Развернулись. W — ехать в эту сторону');
      }
      return;
    }
    if (drive.hasJunction()) {
      if (forward) drive.choose('straight');
      else if (left) drive.choose('left');
      else if (right) drive.choose('right');
      else if (back) rollbackDrive();
      return;
    }
    if (drive.stoppedAtStop()) {
      if (space || enter) {
        // Space — включить выделенный объект и перейти к следующему.
        void chooseActiveNearByKeyboard();
      } else if (forward) {
        // W — пропустить выделенный лишний объект; если выбора больше нет — ехать дальше.
        if (activeNear) void skipActiveNearByKeyboard();
        else leaveStopVisit();
      } else if (back) {
        // S — сбросить последний выбор; когда сбрасывать нечего — задний ход.
        void undoLastStopDecision();
      }
      return;
    }
    if (drive.expectingGo()) {
      if (forward || enter) resumeDrive();
      else if (back) rollbackDrive();
      return;
    }
    if (back) rollbackDrive();
  });


}

map.on('moveend', () => {
  // Кадры слежения за моделькой сами двигают камеру — это не повод перестраивать панель и грузить область.
  if (followJumping) return;
  updateRoutePanel();
  if (driving) return;
  if (!followEl.checked) return;
  writeBBoxFromMap();
  if (Date.now() < suppressFollowUntil) {
    // пауза после программного перелёта камеры: догрузим, когда она закончится
    window.setTimeout(scheduleAutoLoad, suppressFollowUntil - Date.now() + 50);
    return;
  }
  scheduleAutoLoad();
});

// ── Локальный черновик: автосохранение незагруженных правок ─────────────────
const LOCAL_DRAFT_KEY = 'otc.localDraft.v1';
interface LocalDraftV1 {
  version: 1;
  savedAt: number;
  view?: { center: [number, number]; zoom: number; bearing: number; pitch: number };
  createdStops: CreatedStop[];
  createdPlatforms: CreatedPlatformNode[];
  createdXmas: OsmNode[];
  createdRoadNodes: OsmNode[];
  editedWayNodes: Array<[number, number[]]>;
  originalWayNodes: Array<[number, number[]]>;
  deletedRoadNodes: number[];
  deletedRelations: number[];
  movedStops: Array<[number, { lon: number; lat: number }]>;
  deletedStops: number[];
  newAreas: StopAreaDraft[];
  addedAreaStops: Array<[number, number[]]>;
  editedNodes: Array<[number, Record<string, string>]>;
  editedWays: Array<[number, Record<string, string>]>;
  editedRelations: Array<[number, Record<string, string>]>;
  createdAreaTags: Array<[number, Record<string, string>]>;
  nodeOriginalCoords: Array<[number, { lon: number; lat: number }]>;
  autoStopsByPlatform: Array<[string, { tempId: number; areaId?: number; existingAreaId?: number }]>;
  counters: { nextTempId: number; nextPlatformId: number; nextXmasId: number; nextRoadNodeId: number; nextAreaId: number; nextMasterTempId: number };
  draft: RouteDraft | null;
  draftSnapshot: { ways: number; stops: number } | null;
  routeModification: null | { relationId: number; startStopIndex: number; startNodeId: number; startPoint: [number, number]; startLabel: string; props?: RoutePropEdits; extension?: 'start' | 'end' };
  routeRedraw?: null | { relationId: number; props?: RoutePropEdits; copy?: boolean; copyEbusType?: string };
  pendingModifiedRouteXmlParts: string[];
  importedOsmParts?: string[];
  locallyModifiedNodes: OsmNode[];
  locallyModifiedWays: OsmWay[];
  locallyModifiedRelations: OsmRelation[];
  pendingMasterCreates: PendingMasterCreate[];
  pendingMasterJoins: Array<[number, number[]]>;
  pendingMasterRemovals: Array<[number, number[]]>;
  disabledRoutes: number[];
  routeTags: RouteTagRow[];
  routeFields: { ref: string; from: string; to: string };
  routeTagAuto: boolean;
  autoFromTag: boolean;
  autoToTag: boolean;
  newRouteKind: NewRouteKind | null;
  wizardKind: NewRouteKind;
  wizardRef: string;
}
let savedLocalDraft: LocalDraftV1 | null = null;
try {
  const raw = localStorage.getItem(LOCAL_DRAFT_KEY);
  if (raw) {
    const parsed = JSON.parse(raw) as LocalDraftV1;
    if (parsed && parsed.version === 1) savedLocalDraft = parsed;
    else localStorage.removeItem(LOCAL_DRAFT_KEY);
  }
} catch { /* приватный режим или битый JSON */ }
let localDraftReady = false;
let localDraftTimer: number | undefined;
let localDraftRestoreNotice = '';
let localDraftQuotaWarned = false;

/** Есть ли что сохранять в локальный черновик. */
function localDraftHasContent(): boolean {
  if (draft && (draft.ways.length > 0 || draft.stops.length > 0)) return true;
  return stopChangeCount() + createdXmas.length + pendingModifiedRouteXmlParts.length + importedOsmParts.length
    + pendingMasterCreates.length + pendingMasterJoins.size + pendingMasterRemovals.size
    + disabledRoutes.size + locallyModifiedNodes.size + locallyModifiedWays.size + locallyModifiedRelations.size > 0
    || routeModification !== null || routeRedraw !== null;
}

function buildLocalDraftSnapshot(): LocalDraftV1 | null {
  if (!localDraftHasContent()) return null;
  const center = map.getCenter();
  return {
    version: 1,
    savedAt: Date.now(),
    view: {
      center: [center.lng, center.lat],
      zoom: map.getZoom(),
      bearing: map.getBearing(),
      pitch: map.getPitch(),
    },
    createdStops: createdStops.map((item) => JSON.parse(JSON.stringify(item)) as CreatedStop),
    createdPlatforms: createdPlatforms.map((item) => JSON.parse(JSON.stringify(item)) as CreatedPlatformNode),
    createdXmas: createdXmas.map((item) => JSON.parse(JSON.stringify(item)) as OsmNode),
    createdRoadNodes: createdRoadNodes.map((item) => JSON.parse(JSON.stringify(item)) as OsmNode),
    editedWayNodes: [...editedWayNodes.entries()].map(([id, nodes]) => [id, nodes.slice()]),
    originalWayNodes: [...originalWayNodes.entries()].map(([id, nodes]) => [id, nodes.slice()]),
    deletedRoadNodes: [...deletedRoadNodes],
    deletedRelations: [...deletedRelations],
    movedStops: [...movedStops.entries()].map(([id, point]) => [id, { lon: point.lon, lat: point.lat }]),
    deletedStops: [...deletedStops],
    newAreas: newAreas.map((item) => JSON.parse(JSON.stringify(item)) as StopAreaDraft),
    addedAreaStops: [...addedAreaStops.entries()].map(([id, ids]) => [id, ids.slice()]),
    editedNodes: [...editedNodes.entries()].map(([id, tags]) => [id, { ...tags }]),
    editedWays: [...editedWays.entries()].map(([id, tags]) => [id, { ...tags }]),
    editedRelations: [...editedRelations.entries()].map(([id, tags]) => [id, { ...tags }]),
    createdAreaTags: [...createdAreaTags.entries()].map(([id, tags]) => [id, { ...tags }]),
    nodeOriginalCoords: [...nodeOriginalCoords.entries()].map(([id, point]) => [id, { lon: point.lon, lat: point.lat }]),
    autoStopsByPlatform: [...autoStopsByPlatform.entries()].map(([key, rec]) => [key, {
      tempId: rec.created.tempId,
      ...(rec.areaId !== undefined ? { areaId: rec.areaId } : {}),
      ...(rec.existingAreaId !== undefined ? { existingAreaId: rec.existingAreaId } : {}),
    }]),
    counters: { nextTempId, nextPlatformId, nextXmasId, nextRoadNodeId, nextAreaId, nextMasterTempId },
    draft: draft ? JSON.parse(JSON.stringify(draft)) as RouteDraft : null,
    draftSnapshot: draftSnapshot ? { ...draftSnapshot } : null,
    routeModification: routeModification ? {
      relationId: routeModification.relationId,
      startStopIndex: routeModification.startStopIndex,
      startNodeId: routeModification.startNodeId,
      startPoint: [routeModification.startPoint[0], routeModification.startPoint[1]],
      startLabel: routeModification.startLabel,
      ...(routeModification.props ? { props: JSON.parse(JSON.stringify(routeModification.props)) as RoutePropEdits } : {}),
      ...(routeModification.extension ? { extension: routeModification.extension } : {}),
    } : null,
    routeRedraw: routeRedraw ? {
      relationId: routeRedraw.relationId,
      ...(routeRedraw.props ? { props: JSON.parse(JSON.stringify(routeRedraw.props)) as RoutePropEdits } : {}),
      ...(routeRedraw.copy ? { copy: true } : {}),
      ...(routeRedraw.copyEbusType ? { copyEbusType: routeRedraw.copyEbusType } : {}),
    } : null,
    pendingModifiedRouteXmlParts: pendingModifiedRouteXmlParts.slice(),
    importedOsmParts: importedOsmParts.slice(),
    locallyModifiedNodes: [...locallyModifiedNodes.values()].map((item) => JSON.parse(JSON.stringify(item)) as OsmNode),
    locallyModifiedWays: [...locallyModifiedWays.values()].map((item) => JSON.parse(JSON.stringify(item)) as OsmWay),
    locallyModifiedRelations: [...locallyModifiedRelations.values()].map((item) => JSON.parse(JSON.stringify(item)) as OsmRelation),
    pendingMasterCreates: pendingMasterCreates.map((item) => JSON.parse(JSON.stringify(item)) as PendingMasterCreate),
    pendingMasterJoins: [...pendingMasterJoins.entries()].map(([id, set]) => [id, [...set]]),
    pendingMasterRemovals: [...pendingMasterRemovals.entries()].map(([id, set]) => [id, [...set]]),
    disabledRoutes: [...disabledRoutes],
    routeTags: routeTags.map((row) => ({ key: row.key, value: row.value })),
    routeFields: { ref: routeFieldValue('ref'), from: routeFieldValue('from'), to: routeFieldValue('to') },
    routeTagAuto,
    autoFromTag,
    autoToTag,
    newRouteKind,
    wizardKind,
    wizardRef,
  };
}

function saveLocalDraftNow(): void {
  if (!localDraftReady) return;
  if (localDraftTimer !== undefined) {
    window.clearTimeout(localDraftTimer);
    localDraftTimer = undefined;
  }
  try {
    const snapshot = buildLocalDraftSnapshot();
    if (!snapshot) {
      localStorage.removeItem(LOCAL_DRAFT_KEY);
      return;
    }
    localStorage.setItem(LOCAL_DRAFT_KEY, JSON.stringify(snapshot));
    localDraftQuotaWarned = false;
  } catch (error) {
    console.warn('local draft save failed', error);
    if (!localDraftQuotaWarned) {
      localDraftQuotaWarned = true;
      setStatus('Не удалось сохранить локальный черновик (переполнено хранилище браузера)', 'error');
    }
  }
}

function scheduleLocalDraftSave(): void {
  if (!localDraftReady) return;
  if (localDraftTimer !== undefined) return;
  localDraftTimer = window.setTimeout(() => {
    localDraftTimer = undefined;
    saveLocalDraftNow();
  }, 350);
}

/**
 * Геометрия несохранённого маршрута (копии/изменения) хранится в XML-частях очереди:
 * после перезагрузки в data может не быть его way/узлов (вне загруженной области),
 * поэтому восстанавливаем недостающие объекты из pending-XML.
 */
function hydratePendingRouteGeometry(): void {
  const tagsOf = (el: Element): Record<string, string> => {
    const tags: Record<string, string> = {};
    for (const child of Array.from(el.children)) {
      if (child.tagName !== 'tag') continue;
      const k = child.getAttribute('k');
      const v = child.getAttribute('v');
      if (k !== null && v !== null) tags[k] = v;
    }
    return tags;
  };
  for (const part of pendingModifiedRouteXmlParts) {
    let doc: Document;
    try {
      doc = new DOMParser().parseFromString(part, 'application/xml');
    } catch { continue; }
    if (doc.getElementsByTagName('parsererror').length > 0) continue;
    for (const el of Array.from(doc.getElementsByTagName('node'))) {
      const id = Number(el.getAttribute('id'));
      if (!Number.isFinite(id) || data.nodes.has(id)) continue;
      const lon = Number(el.getAttribute('lon'));
      const lat = Number(el.getAttribute('lat'));
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const version = Number(el.getAttribute('version') ?? '0');
      data.nodes.set(id, {
        type: 'node',
        id,
        version: Number.isFinite(version) ? version : 0,
        lon,
        lat,
        tags: tagsOf(el),
      });
    }
    for (const el of Array.from(doc.getElementsByTagName('way'))) {
      const id = Number(el.getAttribute('id'));
      if (!Number.isFinite(id) || data.ways.has(id)) continue;
      const refs: number[] = [];
      for (const child of Array.from(el.children)) {
        if (child.tagName !== 'nd') continue;
        const ref = Number(child.getAttribute('ref'));
        if (Number.isFinite(ref)) refs.push(ref);
      }
      const version = Number(el.getAttribute('version') ?? '0');
      data.ways.set(id, {
        type: 'way',
        id,
        version: Number.isFinite(version) ? version : 0,
        nodes: refs,
        tags: tagsOf(el),
      });
    }
  }
}

let pendingRouteGeometryLoading = false;

function parseOsmXmlDocSafe(text: string): Document | null {
  try {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length > 0) return null;
    return doc;
  } catch {
    return null;
  }
}

function osmElementTagsOf(el: Element): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const child of Array.from(el.children)) {
    if (child.tagName !== 'tag') continue;
    const k = child.getAttribute('k');
    const v = child.getAttribute('v');
    if (k !== null && v !== null) tags[k] = v;
  }
  return tags;
}

function chunkIdList<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Загрузить элементы OSM пачками; при 404 из-за отсутствующего id делим пакет пополам. */
async function fetchOsmElementsBatched(
  kind: 'ways' | 'nodes',
  ids: number[],
  consume: (doc: Document) => void,
): Promise<void> {
  if (ids.length === 0) return;
  let res: Response;
  try {
    res = await fetch('https://api.openstreetmap.org/api/0.6/' + kind + '?' + kind + '=' + ids.join(','));
  } catch {
    return;
  }
  if (res.ok) {
    const doc = parseOsmXmlDocSafe(await res.text());
    if (doc) consume(doc);
    return;
  }
  if (ids.length === 1 || (res.status !== 400 && res.status !== 404 && res.status !== 410)) return;
  const mid = Math.ceil(ids.length / 2);
  await fetchOsmElementsBatched(kind, ids.slice(0, mid), consume);
  await fetchOsmElementsBatched(kind, ids.slice(mid), consume);
}

let draftGeometryPromise: Promise<boolean> | null = null;

/**
 * Дороги черновика нового маршрута (draft.ways) должны быть в data перед экспортом/загрузкой:
 * после перезагрузки или смены области часть way могла не попасть в загруженный кусок карты.
 * Без этого buildRouteOsm молча создал бы отношение маршрута без единого way.
 */
function ensureDraftRouteGeometryLoaded(): Promise<boolean> {
  const currentDraft = draft;
  if (!currentDraft || currentDraft.ways.length === 0) return Promise.resolve(true);
  if (draftGeometryPromise) return draftGeometryPromise;
  const run = (async (): Promise<boolean> => {
    const missingWays = new Set<number>();
    const missingNodes = new Set<number>();
    const addWayNodes = (way: OsmWay | undefined): void => {
      if (!way) return;
      for (const nodeId of way.nodes) {
        if (nodeId > 0 && !data.nodes.has(nodeId)) missingNodes.add(nodeId);
      }
    };
    for (const wayId of currentDraft.ways) {
      const way = data.ways.get(wayId);
      if (way) addWayNodes(way);
      else if (wayId > 0) missingWays.add(wayId);
    }
    for (const stop of currentDraft.stops) {
      if (stop.created) continue;
      if (stop.stopId > 0 && !data.nodes.has(stop.stopId)) missingNodes.add(stop.stopId);
      if (stop.platform?.type === 'node' && stop.platform.id > 0 && !data.nodes.has(stop.platform.id)) missingNodes.add(stop.platform.id);
    }
    let changed = false;
    try {
      for (const batch of chunkIdList([...missingWays], 500)) {
        await fetchOsmElementsBatched('ways', batch, (doc) => {
          for (const el of Array.from(doc.getElementsByTagName('way'))) {
            const id = Number(el.getAttribute('id'));
            if (!Number.isFinite(id) || data.ways.has(id)) continue;
            const nodes: number[] = [];
            for (const child of Array.from(el.children)) {
              if (child.tagName !== 'nd') continue;
              const ref = Number(child.getAttribute('ref'));
              if (!Number.isFinite(ref)) continue;
              nodes.push(ref);
              if (ref > 0 && !data.nodes.has(ref)) missingNodes.add(ref);
            }
            const version = Number(el.getAttribute('version') ?? '0');
            data.ways.set(id, {
              type: 'way',
              id,
              version: Number.isFinite(version) ? version : 0,
              nodes,
              tags: osmElementTagsOf(el),
            });
            changed = true;
          }
        });
      }
      const nodeIds = [...missingNodes].filter((id) => {
        const existing = data.nodes.get(id);
        return !existing || Object.keys(existing.tags).length === 0;
      });
      for (const batch of chunkIdList(nodeIds, 500)) {
        await fetchOsmElementsBatched('nodes', batch, (doc) => {
          for (const el of Array.from(doc.getElementsByTagName('node'))) {
            const id = Number(el.getAttribute('id'));
            if (!Number.isFinite(id)) continue;
            const existing = data.nodes.get(id);
            if (existing && Object.keys(existing.tags).length > 0) continue;
            const lon = Number(el.getAttribute('lon'));
            const lat = Number(el.getAttribute('lat'));
            if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
            const version = Number(el.getAttribute('version') ?? '0');
            data.nodes.set(id, {
              type: 'node',
              id,
              version: Number.isFinite(version) ? version : 0,
              lon,
              lat,
              tags: osmElementTagsOf(el),
            });
            changed = true;
          }
        });
      }
    } catch (error) {
      console.warn('draft route geometry load failed', error);
    }
    if (changed) {
      refreshGraph(false);
      render();
      updateRoutePanel();
      renderDraftMembers();
      updateExportButton();
    }
    const stillMissing = currentDraft.ways.filter((id) => !data.ways.has(id));
    if (stillMissing.length > 0) {
      console.warn('draft route ways still missing', stillMissing.slice(0, 20));
    }
    return stillMissing.length === 0;
  })();
  draftGeometryPromise = run.finally(() => { draftGeometryPromise = null; });
  return draftGeometryPromise;
}

/**
 * После перезагрузки часть членов несохранённого маршрута может быть вне загруженной
 * области (его way/узлы не пришли с /map). Догружаем недостающие реальные way/узлы из OSM API.
 */
async function ensurePendingRouteGeometryLoaded(): Promise<void> {
  if (pendingRouteGeometryLoading) return;
  const missingWays = new Set<number>();
  const missingNodes = new Set<number>();
  const relIds = new Set<number>();
  for (const part of pendingModifiedRouteXmlParts) {
    for (const match of part.matchAll(/<relation\b[^>]*\bid="(-?\d+)"/g)) relIds.add(Number(match[1]));
  }
  for (const rel of locallyModifiedRelations.values()) relIds.add(rel.id);
  for (const rel of data.relations.values()) if (rel.id < 0) relIds.add(rel.id);
  for (const id of deletedRelations) relIds.add(id);
  const seenRel = new Set<number>();
  const visitRelation = (rel: OsmRelation): void => {
    if (seenRel.has(rel.id)) return;
    seenRel.add(rel.id);
    const isRouteLike = rel.id < 0 || rel.tags.type === 'route' || rel.tags.type === 'route_master' || !!rel.tags.route || !!rel.tags.route_master;
    if (!isRouteLike) return;
    for (const member of rel.members) {
      if (member.type === 'way' && member.ref > 0) {
        if (!data.ways.has(member.ref)) missingWays.add(member.ref);
        else {
          const way = data.ways.get(member.ref);
          if (way) for (const nodeId of way.nodes) if (nodeId > 0 && !data.nodes.has(nodeId)) missingNodes.add(nodeId);
        }
      } else if (member.type === 'node' && member.ref > 0 && !data.nodes.has(member.ref)) {
        missingNodes.add(member.ref);
      } else if (member.type === 'relation') {
        const child = data.relations.get(member.ref) ?? locallyModifiedRelations.get(member.ref);
        if (child) visitRelation(child);
      }
    }
  };
  for (const id of relIds) {
    const rel = data.relations.get(id) ?? locallyModifiedRelations.get(id);
    if (rel) visitRelation(rel);
  }
  if (missingWays.size === 0 && missingNodes.size === 0) return;
  pendingRouteGeometryLoading = true;
  const parseDoc = (text: string): Document | null => {
    try {
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length > 0) return null;
      return doc;
    } catch { return null; }
  };
  const tagsOf = (el: Element): Record<string, string> => {
    const tags: Record<string, string> = {};
    for (const child of Array.from(el.children)) {
      if (child.tagName !== 'tag') continue;
      const k = child.getAttribute('k');
      const v = child.getAttribute('v');
      if (k !== null && v !== null) tags[k] = v;
    }
    return tags;
  };
  const batches = <T,>(items: T[], size: number): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
  };
  try {
    let changed = false;
    // OSM API отвечает 404 на весь пакет, если хотя бы один id отсутствует/удалён.
    // Тогда делим пакет пополам и доходим до отдельных id — остальные узлы всё равно загрузятся.
    const loadBatched = async (
      kind: 'ways' | 'nodes',
      ids: number[],
      consume: (doc: Document) => void,
    ): Promise<void> => {
      if (ids.length === 0) return;
      let res: Response;
      try {
        res = await fetch('https://api.openstreetmap.org/api/0.6/' + kind + '?' + kind + '=' + ids.join(','));
      } catch {
        return;
      }
      if (res.ok) {
        const doc = parseDoc(await res.text());
        if (doc) consume(doc);
        return;
      }
      if (ids.length === 1 || (res.status !== 400 && res.status !== 404 && res.status !== 410)) return;
      const mid = Math.ceil(ids.length / 2);
      await loadBatched(kind, ids.slice(0, mid), consume);
      await loadBatched(kind, ids.slice(mid), consume);
    };
    for (const batch of batches([...missingWays], 500)) {
      await loadBatched('ways', batch, (doc) => {
        for (const el of Array.from(doc.getElementsByTagName('way'))) {
          const id = Number(el.getAttribute('id'));
          if (!Number.isFinite(id) || data.ways.has(id)) continue;
          const nodes: number[] = [];
          for (const child of Array.from(el.children)) {
            if (child.tagName !== 'nd') continue;
            const ref = Number(child.getAttribute('ref'));
            if (Number.isFinite(ref)) {
              nodes.push(ref);
              if (ref > 0 && !data.nodes.has(ref)) missingNodes.add(ref);
            }
          }
          const version = Number(el.getAttribute('version') ?? '0');
          data.ways.set(id, { type: 'way', id, version: Number.isFinite(version) ? version : 0, nodes, tags: tagsOf(el) });
          changed = true;
        }
      });
    }
    const nodeBatches = batches([...missingNodes].filter((id) => {
      const existing = data.nodes.get(id);
      return !existing || Object.keys(existing.tags).length === 0;
    }), 500);
    for (const batch of nodeBatches) {
      if (batch.length === 0) continue;
      await loadBatched('nodes', batch, (doc) => {
        for (const el of Array.from(doc.getElementsByTagName('node'))) {
          const id = Number(el.getAttribute('id'));
          if (!Number.isFinite(id)) continue;
          const existing = data.nodes.get(id);
          if (existing && Object.keys(existing.tags).length > 0) continue;
          const lon = Number(el.getAttribute('lon'));
          const lat = Number(el.getAttribute('lat'));
          if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
          const version = Number(el.getAttribute('version') ?? '0');
          data.nodes.set(id, { type: 'node', id, version: Number.isFinite(version) ? version : 0, lon, lat, tags: tagsOf(el) });
          changed = true;
        }
      });
    }
    if (changed) {
      refreshGraph(false);
      render();
      updateRoutePanel();
      renderDraftMembers();
      updateExportButton();
      syncRelationUrl();
    }
  } catch (error) {
    console.warn('pending route geometry load failed', error);
  } finally {
    pendingRouteGeometryLoading = false;
  }
}

function restoreLocalDraftIfNeeded(): void {
  if (localDraftReady) return;
  localDraftReady = true;
  const snap = savedLocalDraft;
  if (!snap) return;
  try {
    createdStops.splice(0, createdStops.length, ...(snap.createdStops ?? []));
    createdPlatforms.splice(0, createdPlatforms.length, ...(snap.createdPlatforms ?? []));
    createdXmas.splice(0, createdXmas.length, ...(snap.createdXmas ?? []));
    createdRoadNodes.splice(0, createdRoadNodes.length, ...(snap.createdRoadNodes ?? []));
    editedWayNodes.clear();
    for (const [id, nodes] of snap.editedWayNodes ?? []) editedWayNodes.set(id, nodes.slice());
    originalWayNodes.clear();
    for (const [id, nodes] of snap.originalWayNodes ?? []) originalWayNodes.set(id, nodes.slice());
    deletedRoadNodes.clear();
    for (const id of snap.deletedRoadNodes ?? []) deletedRoadNodes.add(id);
    deletedRelations.clear();
    for (const id of snap.deletedRelations ?? []) deletedRelations.add(id);
    movedStops.clear();
    for (const [id, point] of snap.movedStops ?? []) movedStops.set(id, { lon: point.lon, lat: point.lat });
    deletedStops.clear();
    for (const id of snap.deletedStops ?? []) deletedStops.add(id);
    newAreas.splice(0, newAreas.length, ...(snap.newAreas ?? []));
    addedAreaStops.clear();
    for (const [id, ids] of snap.addedAreaStops ?? []) addedAreaStops.set(id, ids.slice());
    editedNodes.clear();
    for (const [id, tags] of snap.editedNodes ?? []) editedNodes.set(id, { ...tags });
    editedWays.clear();
    for (const [id, tags] of snap.editedWays ?? []) editedWays.set(id, { ...tags });
    editedRelations.clear();
    for (const [id, tags] of snap.editedRelations ?? []) editedRelations.set(id, { ...tags });
    createdAreaTags.clear();
    for (const [id, tags] of snap.createdAreaTags ?? []) createdAreaTags.set(id, { ...tags });
    nodeOriginalCoords.clear();
    for (const [id, point] of snap.nodeOriginalCoords ?? []) nodeOriginalCoords.set(id, { lon: point.lon, lat: point.lat });
    if (snap.counters) {
      nextTempId = snap.counters.nextTempId;
      nextPlatformId = snap.counters.nextPlatformId;
      nextXmasId = snap.counters.nextXmasId;
      nextRoadNodeId = snap.counters.nextRoadNodeId;
      nextAreaId = snap.counters.nextAreaId;
      nextMasterTempId = snap.counters.nextMasterTempId;
    }
    locallyModifiedNodes.clear();
    for (const node of snap.locallyModifiedNodes ?? []) locallyModifiedNodes.set(node.id, node);
    locallyModifiedWays.clear();
    for (const way of snap.locallyModifiedWays ?? []) locallyModifiedWays.set(way.id, way);
    locallyModifiedRelations.clear();
    for (const relation of snap.locallyModifiedRelations ?? []) locallyModifiedRelations.set(relation.id, relation);
    pendingModifiedRouteXmlParts.splice(0, pendingModifiedRouteXmlParts.length, ...(snap.pendingModifiedRouteXmlParts ?? []));
    importedOsmParts.splice(0, importedOsmParts.length, ...(snap.importedOsmParts ?? []));
    pendingMasterCreates.splice(0, pendingMasterCreates.length, ...(snap.pendingMasterCreates ?? []));
    pendingMasterJoins.clear();
    for (const [id, ids] of snap.pendingMasterJoins ?? []) pendingMasterJoins.set(id, new Set(ids));
    pendingMasterRemovals.clear();
    for (const [id, ids] of snap.pendingMasterRemovals ?? []) pendingMasterRemovals.set(id, new Set(ids));
    disabledRoutes.clear();
    for (const id of snap.disabledRoutes ?? []) disabledRoutes.add(id);
    autoStopsByPlatform.clear();
    for (const [key, rec] of snap.autoStopsByPlatform ?? []) {
      const created = createdStops.find((item) => item.tempId === rec.tempId);
      if (!created) continue;
      autoStopsByPlatform.set(key, {
        created,
        ...(rec.areaId !== undefined ? { areaId: rec.areaId } : {}),
        ...(rec.existingAreaId !== undefined ? { existingAreaId: rec.existingAreaId } : {}),
      });
    }
    if (snap.routeFields) {
      for (const key of Object.keys(ROUTE_FIELD_IDS) as Array<'ref' | 'from' | 'to'>) {
        const input = routeFieldInput(key);
        if (input) input.value = snap.routeFields[key] ?? '';
      }
    }
    if (snap.routeTags && snap.routeTags.length > 0) {
      routeTags.splice(0, routeTags.length, ...snap.routeTags.map((row) => ({ key: row.key ?? '', value: row.value ?? '' })));
    }
    routeTagAuto = snap.routeTagAuto ?? true;
    autoFromTag = snap.autoFromTag ?? true;
    autoToTag = snap.autoToTag ?? true;
    newRouteKind = snap.newRouteKind ?? null;
    if (snap.wizardKind) wizardKind = snap.wizardKind;
    if (snap.wizardRef !== undefined) wizardRef = snap.wizardRef;
    draft = snap.draft ? JSON.parse(JSON.stringify(snap.draft)) as RouteDraft : null;
    if (draft) {
      for (const member of draft.stops) {
        if (member.created) {
          const same = createdStops.find((item) => item.tempId === member.created!.tempId);
          if (same) member.created = same;
        }
      }
    }
    draftSnapshot = snap.draftSnapshot ? { ...snap.draftSnapshot } : null;
    routeModification = null;
    if (snap.routeModification) {
      const mod = snap.routeModification;
      const group = groupRoutes(routeRelations()).find((entry) => entry.relation.id === mod.relationId) ?? null;
      if (group) {
        routeModification = {
          group,
          relationId: mod.relationId,
          startStopIndex: mod.startStopIndex,
          startNodeId: mod.startNodeId,
          startPoint: [mod.startPoint[0], mod.startPoint[1]],
          startLabel: mod.startLabel,
          ...(mod.props ? { props: JSON.parse(JSON.stringify(mod.props)) as RoutePropEdits } : {}),
          ...(mod.extension ? { extension: mod.extension } : {}),
        };
      }
    }
    routeRedraw = null;
    if (snap.routeRedraw) {
      const red = snap.routeRedraw;
      const redRelation = data.relations.get(red.relationId) ?? locallyModifiedRelations.get(red.relationId);
      const redGroup = (redRelation ? groupRoutes([redRelation])[0] : undefined)
        ?? groupRoutes(routeRelations()).find((entry) => entry.relation.id === red.relationId) ?? null;
      if (redGroup) {
        routeRedraw = {
          group: redGroup,
          relationId: red.relationId,
          ...(red.props ? { props: JSON.parse(JSON.stringify(red.props)) as RoutePropEdits } : {}),
          ...(red.copy ? { copy: true } : {}),
          ...(red.copyEbusType ? { copyEbusType: red.copyEbusType } : {}),
        };
      }
    }
    // Применяем сохранённые правки поверх свежих данных области.
    applyLocalDataModifications(data);
    for (const part of importedOsmParts) applyImportedOsmToData(part);
    hydratePendingRouteGeometry();
    for (const rel of locallyModifiedRelations.values()) {
      if (rel.id < 0 && (rel.tags.type === 'route' || rel.tags.type === 'route_master')) fullRelations.add(rel.id);
      if (rel.tags.type === 'route' && routeMode(rel) !== null && !routeIds.includes(rel.id)) routeIds.push(rel.id);
    }
    reapplyRoadEdits();
    routeTagsViewState = '';
    updateDraftLine(draft?.path ?? []);
    refreshStopCandidates();
    renderCreatedStops();
    renderCreatedXmasList();
    renderStopEdit();
    renderHistory();
    const count = totalPendingChangeCount() + (routeModification ? 1 : 0);
    localDraftRestoreNotice = 'Восстановлен локальный черновик' + (count > 0 ? ' · изменений: ' + count : '');
    setDriveStatus(localDraftRestoreNotice);
    savedLocalDraft = null;
  } catch (error) {
    console.warn('local draft restore failed', error);
    setStatus('Не удалось восстановить локальный черновик: ' + (error instanceof Error ? error.message : String(error)), 'error');
  }
}

window.addEventListener('pagehide', () => { if (localDraftReady) saveLocalDraftNow(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && localDraftReady) saveLocalDraftNow();
});

map.on('load', () => {
  initLayers(map);
  setActiveStopDomeSink((points) => {
    activeDomePoints = points.map((p) => ({
      lon: p.lon,
      lat: p.lat,
      color: p.kind === 'platform' ? 0x8cf5bd : 0xffd166,
      radius: p.kind === 'platform' ? 3.1 : 3.5,
      opacity: 0.38,
    }));
    syncStopDomes();
  });
  // Остановки/платформы ориентира — объёмные полупрозрачные конусы (жёлтые stop, зелёные platform).
  setReferenceStopSink((points) => {
    referenceConePoints = points.map((p) => ({
      lon: p.lon,
      lat: p.lat,
      color: p.kind === 'platform' ? 0x8cf5bd : 0xffd166,
      radius: 2.6,
      height: 8,
      opacity: 0.34,
      shape: 'cone' as const,
    }));
    syncStopDomes();
  });
  // Светофоры, знаки, зебры и стоп-линии — обычные слои MapLibre. Добавляем их
  // ДО 3D-слоёв (транспорт, маршруты, ёлки), чтобы разметка не рисовалась поверх машин.
  signals3d.attach(map);
  map.addLayer(xmas3d);
  setXmasEnabled(xmasEnabled);
  map.addLayer(routes3d);
  map.addLayer(fleet3d);
  map.addLayer(streetSigns3d);
  map.addLayer(stopAmenities3d);
  map.addLayer(stopDomes3d);
  if (map.getLayer('platform-points')) map.moveLayer('platform-points');
  if (map.getLayer('platform-labels')) map.moveLayer('platform-labels');
  if (map.getLayer('new-stops-dot')) map.moveLayer('new-stops-dot');
  if (map.getLayer('new-stops-label')) map.moveLayer('new-stops-label');
  if (map.getLayer('new-platforms-dot')) map.moveLayer('new-platforms-dot');
  if (map.getLayer('new-platforms-label')) map.moveLayer('new-platforms-label');
  if (map.getLayer('route-labels')) map.moveLayer('route-labels');
  if (map.getLayer('bus-3d')) map.moveLayer('bus-3d');
  map.addLayer(bus3d);
  // Подсветка улицы на развилке — поверх 3D-маршрутов и моделей, чтобы выбор был чётким.
  if (map.getLayer('hover-road')) map.moveLayer('hover-road');
  if (map.getLayer('hover-road-casing')) map.moveLayer('hover-road-casing', 'hover-road');
  // Вершины дорог — поверх 3D-переходов/светофоров, иначе шарики прячутся под зеброй;
  // но под маркерами остановок и платформ.
  if (map.getLayer('road-vertices')) map.moveLayer('road-vertices', 'platform-points');
  const roadsChip = document.querySelector<HTMLButtonElement>('.layer-chip[data-layer="roads"]');
  setSignalsVisible(roadsChip ? roadsChip.classList.contains('active') : true);
  syncStopAmenitiesVisibility();
  bindUi();
  updateGpxUi();
  syncGpxTrackLayer();
  updateDraftReferenceUi();
  void ensureReferenceRouteLoaded();
  syncUrlReady = true;
  const hadHash = hadInitialUrlHash;
  if (initialRelationLink) {
    // Ссылка на отношение: ?rel=ID&mode=edit / ?edit=ID / ?view=ID
    setMode(initialRelationLink.mode);
    if (initialRelationLink.id < 0) {
      // Несохранённый маршрут/копия: не запрашиваем его из OSM API, а восстанавливаем
      // локальный черновик и выбираем это отношение после загрузки области.
      pendingSelectRelationId = initialRelationLink.id;
      const view = savedLocalDraft?.view;
      if (view) {
        map.jumpTo({ center: view.center, zoom: view.zoom, bearing: view.bearing, pitch: view.pitch });
      }
      writeBBoxFromMap();
      const pendingBBox = bboxFromInputs();
      if ([pendingBBox.west, pendingBBox.south, pendingBBox.east, pendingBBox.north].every(Number.isFinite)) {
        void loadArea(pendingBBox);
      } else {
        writeBBox(KAZAN);
        void loadArea(KAZAN);
      }
    } else {
      if (hadHash) {
        writeBBoxFromMap();
        scheduleAutoLoad();
      }
      void loadRoute(initialRelationLink.id, !hadHash);
    }
  } else if (hadHash) {
    // вид задан ссылкой — грузим то, что видно, а не Казань по умолчанию
    writeBBoxFromMap();
    scheduleAutoLoad();
  } else if (savedLocalDraft?.view) {
    // возвращаемся туда, где был локальный черновик (например, после входа через OSM)
    const view = savedLocalDraft.view;
    map.jumpTo({ center: view.center, zoom: view.zoom, bearing: view.bearing, pitch: view.pitch });
    writeBBoxFromMap();
    const draftBBox = bboxFromInputs();
    if ([draftBBox.west, draftBBox.south, draftBBox.east, draftBBox.north].every(Number.isFinite)) {
      void loadArea(draftBBox);
    } else {
      writeBBox(KAZAN);
      void loadArea(KAZAN);
    }
  } else {
    writeBBox(KAZAN);
    void loadArea(KAZAN);
  }
  showWelcome();
  hideSplash();
});

// ── Единые всплывающие подсказки для кнопок ─────────────────────────────────
{
  const tip = document.getElementById('ui-tooltip');
  let current: HTMLElement | null = null;
  let savedTitle: string | null = null;
  let lastText = '';
  const place = (x: number, y: number): void => {
    if (!tip) return;
    const rect = tip.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - rect.width - 8, x + 14));
    const top = y + 18 + rect.height > window.innerHeight - 8 ? y - rect.height - 10 : y + 18;
    tip.style.left = left + 'px';
    tip.style.top = Math.max(8, top) + 'px';
  };
  const showFor = (el: Element, clientX?: number, clientY?: number): void => {
    if (!tip) return;
    const text = el.getAttribute('data-tip') || el.getAttribute('title') || el.getAttribute('aria-label') || '';
    if (!text.trim()) return;
    if (current !== el) hideTip();
    current = el as HTMLElement;
    if (el.hasAttribute('title')) {
      savedTitle = el.getAttribute('title');
      el.removeAttribute('title');
    }
    if (lastText !== text) {
      tip.textContent = text;
      lastText = text;
    }
    tip.classList.remove('hidden');
    if (clientX !== undefined && clientY !== undefined) {
      place(clientX, clientY);
    } else {
      const r = el.getBoundingClientRect();
      place(r.left + r.width / 2, r.bottom);
    }
  };
  const hideTip = (): void => {
    if (!tip) return;
    tip.classList.add('hidden');
    if (current && savedTitle !== null) {
      current.setAttribute('title', savedTitle);
    }
    current = null;
    savedTitle = null;
    lastText = '';
  };
  const targetFrom = (event: Event): Element | null => {
    const target = event.target as Element | null;
    return target?.closest('button, [role="button"], .layer-chip, .mode-btn, select, label.amenity-toggle, .board-choice, label.amenity-check, .route-item') ?? null;
  };
  document.addEventListener('pointerover', (event) => {
    const el = targetFrom(event);
    if (!el) return;
    const pe = event as PointerEvent;
    showFor(el, pe.clientX, pe.clientY);
  });
  document.addEventListener('pointermove', (event) => {
    if (!current) return;
    const pe = event as PointerEvent;
    place(pe.clientX, pe.clientY);
  });
  document.addEventListener('pointerout', (event) => {
    if (!current) return;
    const related = (event as PointerEvent).relatedTarget as Node | null;
    if (related && current.contains(related)) return;
    hideTip();
  });
  document.addEventListener('focusin', (event) => {
    const el = targetFrom(event);
    if (el) showFor(el);
  });
  document.addEventListener('focusout', () => hideTip());
}

// Отладочный доступ только в dev-сборке.
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__editor = {
    map,
    fleet3d,
    routes3d,
    signals3d,
    streetSigns3d,
    stopAmenities3d,
    bus3d,
    get data() { return data; },
    get drive() { return drive; },
    get draft() { return draft; },
    get routeModification() { return routeModification; },
    get routeIds() { return routeIds; },
    get stops() { return stopCandidates; },
    get viewFleet() { return viewFleet; },
    get fleetFollow() { return fleetFollow; },
    startFleetFollow,
    selectStop,
    selectExistingPlatform,
    stopCoords,
    render,
  };
}
