import type { Feature, FeatureCollection, Geometry } from 'geojson';
import type { LonLat, OsmData } from '../osm/types';
import { distanceMeters } from '../osm/types';
import { t } from '../i18n';
import { TOPO_RELIEF_STYLES, type TopoReliefKind } from './topoRelief';
import { offsetScreenLine } from './pixel2d';
import { DEFAULT_SATELLITE_PROVIDER, satelliteProvider, type SatelliteProviderId } from '../satellite';

export interface LngLat {
  lng: number;
  lat: number;
  toArray?: () => [number, number];
}

export interface Map2DEvent {
  type: string;
  point: { x: number; y: number };
  lngLat: LngLat;
  originalEvent?: Event;
  defaultPrevented?: boolean;
  preventDefault?: () => void;
}

/** Лёгкий DOM-маркер для 2D-режима (совместим с MapLibre Marker по нужным методам). */
export class Map2DMarker {
  private map: Map2D;
  private readonly el: HTMLElement;
  private point: [number, number] | null = null;
  private readonly onMove = (): void => this.update();

  constructor(map: Map2D, options: { element: HTMLElement; anchor?: string }) {
    this.map = map;
    this.el = options.element;
  }
  setLngLat(value: unknown): this {
    const pair = lngLatTuple(value);
    if (pair) this.point = [pair[0], pair[1]];
    this.update();
    return this;
  }
  addTo(_map?: unknown): this {
    this.el.style.position = 'absolute';
    this.el.style.left = '0';
    this.el.style.top = '0';
    this.el.style.pointerEvents = 'auto';
    this.el.style.zIndex = '7';
    this.map.getContainer().appendChild(this.el);
    this.map.on('move', this.onMove);
    this.map.on('zoom', this.onMove);
    this.map.on('resize', this.onMove);
    this.update();
    return this;
  }
  remove(): this {
    this.el.remove();
    this.map.off('move', this.onMove);
    this.map.off('zoom', this.onMove);
    this.map.off('resize', this.onMove);
    return this;
  }
  private update(): void {
    if (!this.point) return;
    const pt = this.map.project(this.point);
    this.el.style.transform = 'translate(' + Math.round(pt.x) + 'px,' + Math.round(pt.y) + 'px) translate(-50%,-50%)';
  }
}

export interface PixelOverlay {
  readonly order: number;
  draw(ctx: CanvasRenderingContext2D, map: Map2D, now: number): void;
  update?(dt: number, now: number): boolean;
}

interface FakeSource {
  id: string;
  type: string;
  data: FeatureCollection;
  setData(data: FeatureCollection | Feature[]): void;
}

interface LayerState {
  id: string;
  type: string;
  source?: string;
  layout: Record<string, unknown>;
  paint: Record<string, unknown>;
  minzoom?: number;
  maxzoom?: number;
  filter?: unknown;
  visibility: 'visible' | 'none';
}

interface TileEntry {
  img?: HTMLImageElement;
  state: 'loading' | 'ready' | 'error';
}

interface CameraTarget {
  center?: [number, number];
  zoom?: number;
  bearing?: number;
}

const MODE2D_KEY = 'otc.render2d';
const ROTATE_MODE_KEY = 'otc.rotate2d';
const MIN_ZOOM = 0;
const MAX_ZOOM = 22;
const TILE_SIZE = 256;
// Иконка входа в метро: mdi-subway-variant (Material Design Icons, Apache 2.0).
const SUBWAY_ICON_PATH = 'M18,11H13V6H18M16.5,17A1.5,1.5 0 0,1 15,15.5A1.5,1.5 0 0,1 16.5,14A1.5,1.5 0 0,1 18,15.5A1.5,1.5 0 0,1 16.5,17M11,11H6V6H11M7.5,17A1.5,1.5 0 0,1 6,15.5A1.5,1.5 0 0,1 7.5,14A1.5,1.5 0 0,1 9,15.5A1.5,1.5 0 0,1 7.5,17M12,2C7.58,2 4,2.5 4,6V15.5A3.5,3.5 0 0,0 7.5,19L6,20.5V21H18V20.5L16.5,19A3.5,3.5 0 0,0 20,15.5V6C20,2.5 16.42,2 12,2Z';
let subwayIcon2d: Path2D | null = null;
/** Проверка, что картинка — серая заглушка Esri «Map data not yet available». */
function isGreyPlaceholderImage(img: HTMLImageElement): boolean {
  try {
    const c = document.createElement('canvas');
    c.width = 24; c.height = 24;
    const ctx = c.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(img, 0, 0, 24, 24);
    const d = ctx.getImageData(0, 0, 24, 24).data;
    let grey = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i]; const g = d[i + 1]; const b = d[i + 2];
      const mx = Math.max(r, g, b); const mn = Math.min(r, g, b);
      if (mx - mn <= 16 && r >= 180 && r <= 235) grey++;
    }
    return grey / (24 * 24) >= 0.62;
  } catch {
    return false;
  }
}

const tileCache = new Map<string, TileEntry>();

export function is2DPreferred(): boolean {
  try {
    const url = new URL(window.location.href);
    const param = url.searchParams.get('2d');
    if (param === '1' || param === 'true') return true;
    if (param === '0' || param === 'false') return false;
  } catch { /* ignore */ }
  try {
    return localStorage.getItem(MODE2D_KEY) === '1';
  } catch {
    return false;
  }
}

export function save2DPreference(on: boolean): void {
  try { localStorage.setItem(MODE2D_KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
function normalizeBearing(value: number): number {
  return ((value % 360) + 360) % 360;
}
function mercX(lon: number): number {
  return (lon + 180) / 360;
}
function mercY(lat: number): number {
  const clamped = clamp(lat, -85.05112878, 85.05112878) * Math.PI / 180;
  const s = Math.sin(clamped);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}
function invMercX(x: number): number {
  return x * 360 - 180;
}
function invMercY(y: number): number {
  const n = Math.PI * (1 - 2 * y);
  return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
}
function lngLatTuple(value: unknown): [number, number] | null {
  if (!value) return null;
  if (Array.isArray(value) && value.length >= 2 && Number.isFinite(Number(value[0])) && Number.isFinite(Number(value[1]))) {
    return [Number(value[0]), Number(value[1])];
  }
  if (typeof value === 'object') {
    const obj = value as { lng?: unknown; lat?: unknown };
    if (Number.isFinite(Number(obj.lng)) && Number.isFinite(Number(obj.lat))) {
      return [Number(obj.lng), Number(obj.lat)];
    }
  }
  return null;
}
function featureCoordinates(geometry: Geometry | null | undefined): Array<[number, number][]> {
  if (!geometry) return [];
  if (geometry.type === 'Point') {
    const c = geometry.coordinates;
    return [[[c[0], c[1]]]];
  }
  if (geometry.type === 'MultiPoint') {
    return geometry.coordinates.map((c) => [[c[0], c[1]]]);
  }
  if (geometry.type === 'LineString') {
    return [geometry.coordinates.map((c) => [c[0], c[1]] as [number, number])];
  }
  if (geometry.type === 'MultiLineString') {
    return geometry.coordinates.map((line) => line.map((c) => [c[0], c[1]] as [number, number]));
  }
  if (geometry.type === 'Polygon') {
    return geometry.coordinates.map((ring) => ring.map((c) => [c[0], c[1]] as [number, number]));
  }
  if (geometry.type === 'MultiPolygon') {
    const out: Array<[number, number][]> = [];
    for (const poly of geometry.coordinates) for (const ring of poly) out.push(ring.map((c) => [c[0], c[1]] as [number, number]));
    return out;
  }
  return [];
}

export class Map2D {
  readonly is2D = true;
  private readonly container: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private centerLng = 49.105;
  private centerLat = 55.774;
  private zoom = 15.2;
  private bearing = 0;
  private readonly pitch = 0;
  private readonly hashEnabled: boolean;
  private rotationMode: 'north' | 'heading' = 'north';
  private followHeading: number | null = null;
  private moving = false;
  private dragging = false;
  private dragMoved = false;
  private draggingInfo: { pointerId: number; startX: number; startY: number; startLng: number; startLat: number; lastX: number; lastY: number } | null = null;
  private pointers = new Map<number, { x: number; y: number }>();
  private pinchInfo: { dist: number; zoom: number; midX: number; midY: number; anchorLng: number; anchorLat: number } | null = null;
  private listeners = new Map<string, Set<(event: Map2DEvent) => void>>();
  private sources = new Map<string, FakeSource>();
  private layers = new Map<string, LayerState>();
  private images = new Map<string, HTMLCanvasElement>();
  private overlays: PixelOverlay[] = [];
  private dirty = true;
  private rafId = 0;
  private lastFrame = 0;
  private moveEndTimer: number | undefined;
  private hashTimer: number | undefined;
  private anim: { start: number; duration: number; from: CameraTarget; to: CameraTarget } | null = null;
  private followed = new Set<number>();
  private basemap: 'satellite' | 'vector' | 'osm' | 'topo' = 'satellite';
  private satelliteProviderId: SatelliteProviderId = DEFAULT_SATELLITE_PROVIDER;
  private detailStyle = { simple: false, stopsMode: false, drawing: false, vector: false, topo: false };
  private groupVisibility: Record<string, boolean> = { roads: true, addresses: true, stops: true, routes: true, foot: false };
  /** Широкие дороги (реальная ширина полотна + разметка); выкл. — исходные линии ×2. */
  private wideRoads = true;
  private roadVerticesVisible = false;
  private featureBoundsCache = new WeakMap<object, [number, number, number, number]>();
  /** Занятые прямоугольники значков в текущем кадре (чтобы топографические символы не перекрывали друг друга). */
  private symbolOccupancy: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  private ctrlZoomIn!: HTMLButtonElement;
  private ctrlZoomOut!: HTMLButtonElement;
  private ctrlRotate!: HTMLButtonElement;
  private resizeObserver: ResizeObserver | null = null;

  constructor(options: {
    container: string | HTMLElement;
    style?: unknown;
    center?: [number, number];
    zoom?: number;
    pitch?: number;
    bearing?: number;
    attributionControl?: boolean;
    hash?: boolean;
  }) {
    this.container = typeof options.container === 'string'
      ? (document.getElementById(options.container) ?? document.body)
      : options.container;
    this.container.classList.add('map2d-container');
    this.hashEnabled = options.hash === true;
    if (Array.isArray(options.center) && options.center.length >= 2) {
      this.centerLng = Number(options.center[0]);
      this.centerLat = Number(options.center[1]);
    }
    if (Number.isFinite(Number(options.zoom))) this.zoom = clamp(Number(options.zoom), MIN_ZOOM, MAX_ZOOM);
    if (Number.isFinite(Number(options.bearing))) this.bearing = normalizeBearing(Number(options.bearing));
    try {
      if (localStorage.getItem(ROTATE_MODE_KEY) === 'heading') this.rotationMode = 'heading';
    } catch { /* ignore */ }
    // Разбор вида из адресной строки (#zoom/lat/lon/bearing/pitch)
    if (this.hashEnabled) {
      const hash = window.location.hash.replace(/^#/, '');
      const parts = hash.split('/').map((part) => Number(part));
      if (parts.length >= 3 && /^#\d/.test(window.location.hash) && parts.slice(0, 3).every(Number.isFinite)) {
        this.zoom = clamp(parts[0], MIN_ZOOM, MAX_ZOOM);
        this.centerLat = clamp(parts[1], -85.05, 85.05);
        this.centerLng = parts[2];
        if (this.rotationMode === 'heading' && parts.length >= 4 && Number.isFinite(parts[3])) {
          this.bearing = normalizeBearing(parts[3]);
        } else {
          this.bearing = 0;
        }
      }
    }
    this.bearing = this.rotationMode === 'north' ? 0 : normalizeBearing(this.bearing);

    const canvas = document.createElement('canvas');
    canvas.className = 'map2d-canvas';
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.touchAction = 'none';
    canvas.style.imageRendering = 'auto';
    canvas.tabIndex = 0;
    this.container.insertBefore(canvas, this.container.firstChild);
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Canvas 2D недоступен');
    this.ctx = ctx;

    // Базовые растровые слои (видимость переключается через setLayoutProperty/setBasemap)
    this.addLayer({ id: 'satellite', type: 'raster' } as never);
    this.addLayer({ id: 'osm-raster', type: 'raster' } as never);
    this.layers.get('satellite')!.visibility = 'visible';
    this.layers.get('osm-raster')!.visibility = 'none';

    this.setupControls();
    this.bindInteractions();
    this.resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.container);
    }
    window.addEventListener('resize', () => this.resize());
    window.addEventListener('hashchange', () => this.applyHashFromUrl());
    this.writeHash();
    // Эмулируем MapLibre-событие load после того, как основной скрипт успеет повесить обработчики.
    window.setTimeout(() => {
      this.emit('load');
      this.requestRender();
    }, 0);
  }

  private setupControls(): void {
    const wrap = document.createElement('div');
    wrap.className = 'map2d-controls';
    const box = document.createElement('div');
    box.className = 'map2d-control-group';
    const rotate = document.createElement('button');
    rotate.type = 'button';
    rotate.id = 'map-rotate-toggle';
    rotate.className = 'map2d-ctrl-btn map2d-rotate-btn';
    rotate.addEventListener('click', (event) => {
      event.stopPropagation();
      this.setRotationMode(this.rotationMode === 'north' ? 'heading' : 'north');
      rotate.blur();
    });
    this.ctrlRotate = rotate;
    const zin = document.createElement('button');
    zin.type = 'button';
    zin.className = 'map2d-ctrl-btn';
    zin.textContent = '+';
    zin.title = 'Увеличить';
    zin.addEventListener('click', (event) => {
      event.stopPropagation();
      this.zoomTo(this.zoom + 1, 140);
      zin.blur();
    });
    const zout = document.createElement('button');
    zout.type = 'button';
    zout.className = 'map2d-ctrl-btn';
    zout.textContent = '−';
    zout.title = 'Уменьшить';
    zout.addEventListener('click', (event) => {
      event.stopPropagation();
      this.zoomTo(this.zoom - 1, 140);
      zout.blur();
    });
    this.ctrlZoomIn = zin;
    this.ctrlZoomOut = zout;
    box.append(rotate, zin, zout);
    wrap.appendChild(box);
    this.container.appendChild(wrap);
    this.syncRotateButton();
  }

  private syncRotateButton(): void {
    if (!this.ctrlRotate) return;
    const north = this.rotationMode === 'north';
    this.ctrlRotate.textContent = north ? t('🧭 Север') : t('🧭 По ходу');
    this.ctrlRotate.title = north
      ? t('Поворот карты: север сверху (нажмите — по направлению движения)')
      : t('Поворот карты: по направлению движения (нажмите — север сверху)');
    this.ctrlRotate.classList.toggle('active', !north);
    this.ctrlRotate.setAttribute('aria-pressed', String(!north));
  }

  setRotationMode(mode: 'north' | 'heading'): void {
    this.rotationMode = mode;
    try { localStorage.setItem(ROTATE_MODE_KEY, mode); } catch { /* ignore */ }
    if (mode === 'north') {
      this.bearing = 0;
    } else if (this.followHeading !== null) {
      this.bearing = normalizeBearing(this.followHeading);
    }
    this.syncRotateButton();
    this.emitZoomMove();
    this.writeHash();
    this.requestRender();
  }

  /** 2D-режим: карта может поворачиваться по курсу движения. */
  setFollowHeading(heading: number | null): void {
    if (heading === null || !Number.isFinite(heading)) {
      this.followHeading = null;
      return;
    }
    this.followHeading = heading;
    if (this.rotationMode !== 'heading') return;
    const next = normalizeBearing(heading);
    if (Math.abs(((next - this.bearing + 540) % 360) - 180) < 0.15) return;
    this.bearing = next;
    this.emit('move');
    this.requestRender();
    this.scheduleHash();
  }

  // ── Controls / DOM / events ─────────────────────────────────────────────
  addControl(_control: unknown, _position?: string): void { /* управление в 2D своё */ }
  getCanvas(): HTMLCanvasElement { return this.canvas; }
  getContainer(): HTMLElement { return this.container; }
  on(type: string, listener: (event: Map2DEvent) => void): this {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(listener);
    return this;
  }
  off(type: string, listener: (event: Map2DEvent) => void): this {
    this.listeners.get(type)?.delete(listener);
    return this;
  }
  private emit(type: string, payload?: Partial<Map2DEvent>): void {
    const set = this.listeners.get(type);
    if (!set || set.size === 0) return;
    const event: Map2DEvent = {
      type,
      point: payload?.point ?? { x: 0, y: 0 },
      lngLat: payload?.lngLat ?? { lng: this.centerLng, lat: this.centerLat },
      originalEvent: payload?.originalEvent,
      defaultPrevented: false,
    };
    event.preventDefault = () => { event.defaultPrevented = true; };
    for (const listener of [...set]) listener(event);
  }

  private resize(): void {
    const rect = this.container.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    if (w === this.width && h === this.height && dpr === this.dpr) return;
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.dirty = true;
    this.emit('resize');
    this.requestRender();
  }

  private canvasPointFromEvent(event: MouseEvent | PointerEvent | WheelEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private makeEventPayload(event: MouseEvent | PointerEvent | WheelEvent, point?: { x: number; y: number }): Map2DEvent {
    const p = point ?? this.canvasPointFromEvent(event);
    return {
      type: '',
      point: p,
      lngLat: this.unproject(p),
      originalEvent: event,
      defaultPrevented: false,
      preventDefault: () => { /* ignore */ },
    };
  }

  private bindInteractions(): void {
    const canvas = this.canvas;
    canvas.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const p = this.canvasPointFromEvent(event);
      this.emit('contextmenu', { point: p, lngLat: this.unproject(p), originalEvent: event });
    });
    canvas.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 1) return;
      try { canvas.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      const p = this.canvasPointFromEvent(event);
      this.pointers.set(event.pointerId, p);
      if (this.pointers.size === 1) {
        this.draggingInfo = {
          pointerId: event.pointerId,
          startX: p.x,
          startY: p.y,
          lastX: p.x,
          lastY: p.y,
          startLng: this.centerLng,
          startLat: this.centerLat,
        };
        this.dragMoved = false;
        this.dragging = true;
      } else if (this.pointers.size === 2) {
        const pts = [...this.pointers.values()];
        const dx = pts[0].x - pts[1].x;
        const dy = pts[0].y - pts[1].y;
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        // Географическая точка под серединой двух пальцев в момент начала жеста:
        // её и удерживаем под серединой при зуме/сдвиге (иначе карта «улетает»).
        const anchor = this.unproject({ x: midX, y: midY });
        this.pinchInfo = {
          dist: Math.max(1, Math.hypot(dx, dy)),
          zoom: this.zoom,
          midX,
          midY,
          anchorLng: anchor.lng,
          anchorLat: anchor.lat,
        };
        this.dragMoved = true;
        this.moving = true;
      }
    });
    canvas.addEventListener('pointermove', (event) => {
      const p = this.canvasPointFromEvent(event);
      if (this.pointers.has(event.pointerId)) this.pointers.set(event.pointerId, p);
      if (this.pointers.size >= 2 && this.pinchInfo) {
        const pts = [...this.pointers.values()];
        const dx = pts[0].x - pts[1].x;
        const dy = pts[0].y - pts[1].y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        const info = this.pinchInfo;
        const nextZoom = clamp(info.zoom + Math.log2(dist / info.dist), MIN_ZOOM, MAX_ZOOM);
        this.zoom = nextZoom;
        // Держим точку, бывшую под серединой в начале жеста, под текущей серединой пальцев.
        const ws = TILE_SIZE * Math.pow(2, nextZoom);
        const br = this.bearing * Math.PI / 180;
        const cos = Math.cos(br); const sin = Math.sin(br);
        const sx = midX - this.width / 2; const sy = midY - this.height / 2;
        const ux = sx * cos - sy * sin;
        const uy = sx * sin + sy * cos;
        this.centerLng = invMercX(mercX(info.anchorLng) - ux / ws);
        this.centerLat = invMercY(mercY(info.anchorLat) - uy / ws);
        this.emitZoomMove();
        this.requestRender();
        return;
      }
      if (this.dragging && this.draggingInfo && event.pointerId === this.draggingInfo.pointerId) {
        const info = this.draggingInfo;
        const dx = p.x - info.startX;
        const dy = p.y - info.startY;
        if (!this.dragMoved && Math.hypot(dx, dy) > 3) {
          this.dragMoved = true;
          this.moving = true;
          this.emit('dragstart', this.makeEventPayload(event, p));
          this.emit('movestart', this.makeEventPayload(event, p));
        }
        if (this.dragMoved) {
          const ws = TILE_SIZE * Math.pow(2, this.zoom);
          const br = this.bearing * Math.PI / 180;
          const cos = Math.cos(br); const sin = Math.sin(br);
          // Тянем карту: центр должен сдвинуться в сторону, обратную движению пальца
          const ux = dx * cos - dy * sin;
          const uy = dx * sin + dy * cos;
          this.centerLng = invMercX(mercX(info.startLng) - ux / ws);
          this.centerLat = invMercY(mercY(info.startLat) - uy / ws);
          this.emit('move', this.makeEventPayload(event, p));
          this.requestRender();
        }
        return;
      }
      if (!this.dragging) {
        this.emit('mousemove', this.makeEventPayload(event, p));
      }
    });
    const finishPointer = (event: PointerEvent): void => {
      const p = this.canvasPointFromEvent(event);
      const wasDragging = this.dragging;
      const moved = this.dragMoved;
      const wasPinching = this.pinchInfo !== null;
      this.pointers.delete(event.pointerId);
      if (this.pointers.size < 2) this.pinchInfo = null;
      if (wasPinching && this.pointers.size === 1) {
        // Один палец поднят после щипка: продолжаем панорамирование оставшимся пальцем
        // от текущего положения без скачка (иначе старый draggingInfo дёргал карту).
        const remaining = [...this.pointers.entries()][0];
        if (remaining) {
          const [remainingId, rp] = remaining;
          this.dragging = true;
          this.draggingInfo = {
            pointerId: remainingId,
            startX: rp.x, startY: rp.y, lastX: rp.x, lastY: rp.y,
            startLng: this.centerLng, startLat: this.centerLat,
          };
          this.dragMoved = true;
        }
      }
      if (this.pointers.size === 0) {
        this.dragging = false;
        this.draggingInfo = null;
        if (wasDragging && moved) {
          this.dragging = true;
          this.emit('dragend', this.makeEventPayload(event, p));
          this.emit('moveend', this.makeEventPayload(event, p));
          this.dragging = false;
          this.moving = false;
          this.writeHash();
          this.scheduleMoveEnd();
        } else if (wasDragging && event.type === 'pointerup' && event.button === 0) {
          this.dragging = false;
          this.emit('click', this.makeEventPayload(event, p));
        } else {
          this.dragging = false;
        }
        this.dirty = true;
        this.requestRender();
      }
    };
    canvas.addEventListener('pointerup', finishPointer);
    canvas.addEventListener('pointercancel', finishPointer);
    canvas.addEventListener('pointerleave', () => this.emit('mouseout'));
    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      const p = this.canvasPointFromEvent(event);
      const before = this.unproject(p);
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      const nextZoom = clamp(this.zoom - delta * 0.0022, MIN_ZOOM, MAX_ZOOM);
      if (Math.abs(nextZoom - this.zoom) < 0.0001) return;
      this.zoom = nextZoom;
      const ws = TILE_SIZE * Math.pow(2, this.zoom);
      const br = this.bearing * Math.PI / 180;
      const cos = Math.cos(br); const sin = Math.sin(br);
      const sx = p.x - this.width / 2; const sy = p.y - this.height / 2;
      const ux = sx * cos - sy * sin;
      const uy = sx * sin + sy * cos;
      this.centerLng = invMercX(mercX(before.lng) - ux / ws);
      this.centerLat = invMercY(mercY(before.lat) - uy / ws);
      this.emit('zoom');
      this.emit('move', this.makeEventPayload(event, p));
      this.requestRender();
      this.scheduleMoveEnd();
      this.scheduleHash();
    }, { passive: false });
    canvas.addEventListener('dblclick', (event) => {
      event.preventDefault();
      const p = this.canvasPointFromEvent(event);
      const before = this.unproject(p);
      const nextZoom = clamp(this.zoom + 1, MIN_ZOOM, MAX_ZOOM);
      this.zoom = nextZoom;
      const ws = TILE_SIZE * Math.pow(2, this.zoom);
      const br = this.bearing * Math.PI / 180;
      const cos = Math.cos(br); const sin = Math.sin(br);
      const sx = p.x - this.width / 2; const sy = p.y - this.height / 2;
      const ux = sx * cos - sy * sin;
      const uy = sx * sin + sy * cos;
      this.centerLng = invMercX(mercX(before.lng) - ux / ws);
      this.centerLat = invMercY(mercY(before.lat) - uy / ws);
      this.emitZoomMove();
      this.writeHash();
      this.requestRender();
    });
  }

  private emitZoomMove(): void {
    const oldZoom = this.zoom;
    this.emit('zoom');
    this.emit('move');
    if (oldZoom !== this.zoom) this.emit('zoom');
  }

  private scheduleMoveEnd(): void {
    if (this.moveEndTimer !== undefined) window.clearTimeout(this.moveEndTimer);
    this.moveEndTimer = window.setTimeout(() => {
      this.moveEndTimer = undefined;
      this.moving = false;
      this.emit('moveend');
      this.writeHash();
    }, 80);
  }
  private scheduleHash(): void {
    if (!this.hashEnabled) return;
    if (this.hashTimer !== undefined) window.clearTimeout(this.hashTimer);
    this.hashTimer = window.setTimeout(() => { this.hashTimer = undefined; this.writeHash(); }, 120);
  }
  /** Ссылка с другим #zoom/lat/lon в адресной строке открывает то же место карты. */
  private applyHashFromUrl(): void {
    if (!this.hashEnabled) return;
    const raw = window.location.hash;
    if (!/^#\d/.test(raw)) return;
    const parts = raw.replace(/^#/, '').split('/').map((part) => Number(part));
    if (parts.length < 3 || !parts.slice(0, 3).every(Number.isFinite)) return;
    const oldZoom = this.zoom;
    this.zoom = clamp(parts[0], MIN_ZOOM, MAX_ZOOM);
    this.centerLat = clamp(parts[1], -85.05, 85.05);
    this.centerLng = parts[2];
    if (this.rotationMode === 'heading' && parts.length >= 4 && Number.isFinite(parts[3])) {
      this.bearing = normalizeBearing(parts[3]);
    } else if (this.rotationMode === 'north') {
      this.bearing = 0;
    }
    if (oldZoom !== this.zoom) this.emit('zoom');
    this.emit('move');
    this.scheduleMoveEnd();
    this.requestRender();
  }
  private writeHash(): void {
    if (!this.hashEnabled) return;
    // MapLibre принимает азимут только в диапазоне -180…180; внутренний bearing 2D-карты — 0…360.
    let hashBearing = ((this.bearing + 180) % 360 + 360) % 360 - 180;
    if (hashBearing === -180 && this.bearing > 0) hashBearing = 180;
    const hash = '#' + this.zoom.toFixed(2) + '/' + this.centerLat.toFixed(5) + '/' + this.centerLng.toFixed(5)
      + '/' + hashBearing.toFixed(1) + '/0';
    try {
      const url = window.location.pathname + window.location.search + hash;
      window.history.replaceState(window.history.state, '', url);
    } catch { /* ignore */ }
  }

  // ── Projection / view API ───────────────────────────────────────────────
  project(value: unknown): { x: number; y: number } {
    const pair = lngLatTuple(value);
    if (!pair) return { x: 0, y: 0 };
    const ws = TILE_SIZE * Math.pow(2, this.zoom);
    const dx = (mercX(pair[0]) - mercX(this.centerLng)) * ws;
    const dy = (mercY(pair[1]) - mercY(this.centerLat)) * ws;
    const br = this.bearing * Math.PI / 180;
    const cos = Math.cos(br); const sin = Math.sin(br);
    return {
      x: this.width / 2 + dx * cos + dy * sin,
      y: this.height / 2 - dx * sin + dy * cos,
    };
  }
  unproject(value: unknown): LngLat {
    let x = 0; let y = 0;
    if (Array.isArray(value) && value.length >= 2) { x = Number(value[0]); y = Number(value[1]); }
    else if (value && typeof value === 'object') {
      const p = value as { x?: unknown; y?: unknown };
      x = Number(p.x ?? 0); y = Number(p.y ?? 0);
    }
    const sx = x - this.width / 2;
    const sy = y - this.height / 2;
    const br = this.bearing * Math.PI / 180;
    const cos = Math.cos(br); const sin = Math.sin(br);
    const dx = sx * cos - sy * sin;
    const dy = sx * sin + sy * cos;
    const ws = TILE_SIZE * Math.pow(2, this.zoom);
    const lng = invMercX(mercX(this.centerLng) + dx / ws);
    const lat = invMercY(mercY(this.centerLat) + dy / ws);
    return { lng, lat, toArray: () => [lng, lat] };
  }
  getCenter(): LngLat {
    return { lng: this.centerLng, lat: this.centerLat, toArray: () => [this.centerLng, this.centerLat] };
  }
  getZoom(): number { return this.zoom; }
  getBearing(): number { return this.bearing; }
  getPitch(): number { return this.pitch; }
  isMoving(): boolean { return this.moving; }
  getBounds(): { west: number; south: number; east: number; north: number; getWest(): number; getSouth(): number; getEast(): number; getNorth(): number } {
    const corners = [
      this.unproject({ x: 0, y: 0 }),
      this.unproject({ x: this.width, y: 0 }),
      this.unproject({ x: this.width, y: this.height }),
      this.unproject({ x: 0, y: this.height }),
    ];
    const lons = corners.map((c) => c.lng);
    const lats = corners.map((c) => c.lat);
    const west = Math.min(...lons); const east = Math.max(...lons);
    const south = Math.max(-85, Math.min(...lats)); const north = Math.min(85, Math.max(...lats));
    return {
      west, south, east, north,
      getWest: () => west,
      getSouth: () => south,
      getEast: () => east,
      getNorth: () => north,
    };
  }
  private currentTarget(): CameraTarget {
    return { center: [this.centerLng, this.centerLat], zoom: this.zoom, bearing: this.bearing };
  }
  private applyTarget(target: CameraTarget): void {
    if (target.center) { this.centerLng = target.center[0]; this.centerLat = target.center[1]; }
    if (target.zoom !== undefined) this.zoom = clamp(target.zoom, MIN_ZOOM, MAX_ZOOM);
    if (target.bearing !== undefined && this.rotationMode === 'heading') this.bearing = normalizeBearing(target.bearing);
  }
  jumpTo(options: { center?: unknown; zoom?: number; bearing?: number; pitch?: number; [key: string]: unknown }): this {
    this.anim = null;
    const center = lngLatTuple(options.center);
    const oldZoom = this.zoom;
    if (center) { this.centerLng = center[0]; this.centerLat = center[1]; }
    if (options.zoom !== undefined) this.zoom = clamp(options.zoom, MIN_ZOOM, MAX_ZOOM);
    if (options.bearing !== undefined) {
      if (this.rotationMode === 'heading') this.bearing = normalizeBearing(options.bearing);
      else this.bearing = 0;
    } else if (this.rotationMode === 'north') {
      this.bearing = 0;
    }
    if (oldZoom !== this.zoom) this.emit('zoom');
    this.emit('move');
    this.scheduleMoveEnd();
    this.scheduleHash();
    this.requestRender();
    return this;
  }
  easeTo(options: { center?: unknown; zoom?: number; bearing?: number; duration?: number; [key: string]: unknown }): this {
    const duration = Math.max(0, Number(options.duration ?? 0) || 0);
    const center = lngLatTuple(options.center);
    const to: CameraTarget = {
      center: center ?? [this.centerLng, this.centerLat],
      zoom: options.zoom !== undefined ? clamp(options.zoom, MIN_ZOOM, MAX_ZOOM) : this.zoom,
      bearing: options.bearing !== undefined ? options.bearing : this.bearing,
    };
    if (duration <= 0) return this.jumpTo(to as never);
    // Далекие перелёты (например, «Случайный город» через континент) в 2D делаем мгновенно:
    // иначе анимация панорамирует через полмира и запрашивает тысячи тайлов, из-за чего
    // фон в новом городе не успевает загрузиться.
    const fromTarget = this.currentTarget();
    const ws0 = TILE_SIZE * Math.pow(2, fromTarget.zoom ?? this.zoom);
    const dxPx = Math.abs((mercX(to.center![0]) - mercX(fromTarget.center![0])) * ws0);
    const dyPx = Math.abs((mercY(to.center![1]) - mercY(fromTarget.center![1])) * ws0);
    if (Math.hypot(dxPx, dyPx) > Math.max(this.width, this.height) * 2.5) {
      return this.jumpTo({ center: to.center, zoom: to.zoom, bearing: to.bearing } as never);
    }
    this.anim = { start: performance.now(), duration, from: fromTarget, to };
    this.moving = true;
    this.emit('movestart');
    this.requestRender();
    return this;
  }
  flyTo(options: { center?: unknown; zoom?: number; bearing?: number; duration?: number; [key: string]: unknown }): this {
    const duration = options.duration !== undefined ? Number(options.duration) : 800;
    return this.easeTo({ ...options, duration: Number.isFinite(duration) ? duration : 800 });
  }
  fitBounds(bounds: [[number, number], [number, number]] | { west: number; south: number; east: number; north: number }, options: { padding?: number | { top?: number; right?: number; bottom?: number; left?: number }; maxZoom?: number; duration?: number; [key: string]: unknown } = {}): this {
    let west: number; let south: number; let east: number; let north: number;
    if (Array.isArray(bounds)) {
      west = Math.min(bounds[0][0], bounds[1][0]); south = Math.min(bounds[0][1], bounds[1][1]);
      east = Math.max(bounds[0][0], bounds[1][0]); north = Math.max(bounds[0][1], bounds[1][1]);
    } else {
      west = bounds.west; south = bounds.south; east = bounds.east; north = bounds.north;
    }
    const padOpt = options.padding;
    let padX = 40; let padY = 40;
    if (typeof padOpt === 'number') { padX = padOpt; padY = padOpt; }
    else if (padOpt && typeof padOpt === 'object') {
      const left = Number(padOpt.left ?? 0); const right = Number(padOpt.right ?? 0);
      const top = Number(padOpt.top ?? 0); const bottom = Number(padOpt.bottom ?? 0);
      padX = Math.max(left, right); padY = Math.max(top, bottom);
    }
    const centerLng = (west + east) / 2;
    const centerLat = (south + north) / 2;
    const wx = Math.max(1e-12, mercX(east) - mercX(west));
    const wy = Math.max(1e-12, mercY(south) - mercY(north));
    const availW = Math.max(50, this.width - padX * 2);
    const availH = Math.max(50, this.height - padY * 2);
    const zoomX = Math.log2(availW / (TILE_SIZE * wx));
    const zoomY = Math.log2(availH / (TILE_SIZE * wy));
    let zoom = Math.min(zoomX, zoomY);
    if (options.maxZoom !== undefined) zoom = Math.min(zoom, Number(options.maxZoom));
    zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    const duration = options.duration !== undefined ? Number(options.duration) : 500;
    return this.easeTo({ center: [centerLng, centerLat], zoom, bearing: 0, duration });
  }
  zoomTo(zoom: number, duration = 0): void {
    if (duration > 0) this.easeTo({ center: [this.centerLng, this.centerLat], zoom, duration });
    else this.jumpTo({ zoom });
  }

  // ── MapLibre-совместимые источники/слои/картинки ────────────────────────
  addSource(id: string, spec: { type?: string; data?: FeatureCollection; [key: string]: unknown }): FakeSource {
    const existing = this.sources.get(id);
    if (existing) return existing;
    const map = this;
    const source: FakeSource = {
      id,
      type: String(spec?.type ?? 'geojson'),
      data: spec?.data && typeof spec.data === 'object'
        ? spec.data as FeatureCollection
        : { type: 'FeatureCollection', features: [] },
      setData(data: FeatureCollection | Feature[]) {
        if (Array.isArray(data)) source.data = { type: 'FeatureCollection', features: data };
        else if (data && typeof data === 'object') source.data = data;
        map.requestRender();
      },
    };
    this.sources.set(id, source);
    return source;
  }
  getSource(id: string): FakeSource | undefined {
    return this.sources.get(id);
  }
  hasImage(id: string): boolean {
    return this.images.has(id);
  }
  addImage(id: string, image: ImageData | HTMLCanvasElement | { width: number; height: number; data?: Uint8ClampedArray }, options?: { pixelRatio?: number }): void {
    let canvas: HTMLCanvasElement;
    if (image instanceof HTMLCanvasElement) {
      canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      canvas.getContext('2d')?.drawImage(image, 0, 0);
    } else if (typeof ImageData !== 'undefined' && image instanceof ImageData) {
      canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      canvas.getContext('2d')?.putImageData(image, 0, 0);
    } else if (image && typeof (image as { data?: unknown }).data === 'object' && typeof (image as { width?: unknown }).width === 'number') {
      canvas = document.createElement('canvas');
      canvas.width = (image as { width: number }).width;
      canvas.height = (image as { height: number }).height;
      const idata = new ImageData(new Uint8ClampedArray((image as { data: Uint8ClampedArray }).data), canvas.width, canvas.height);
      canvas.getContext('2d')?.putImageData(idata, 0, 0);
    } else {
      return;
    }
    (canvas as HTMLCanvasElement & { _pixelRatio?: number })._pixelRatio = options?.pixelRatio ?? 1;
    this.images.set(id, canvas);
    this.requestRender();
  }
  addLayer(layer: { id?: string; type?: string; source?: string; layout?: Record<string, unknown>; paint?: Record<string, unknown>; minzoom?: number; maxzoom?: number; filter?: unknown; [key: string]: unknown }): void {
    const id = String(layer?.id ?? ('layer-' + this.layers.size));
    const visibility = String(layer?.layout?.visibility ?? 'visible') === 'none' ? 'none' : 'visible';
    this.layers.set(id, {
      id,
      type: String(layer?.type ?? 'custom'),
      source: layer?.source ? String(layer.source) : undefined,
      layout: { ...(layer?.layout ?? {}) },
      paint: { ...(layer?.paint ?? {}) },
      minzoom: layer?.minzoom !== undefined ? Number(layer.minzoom) : undefined,
      maxzoom: layer?.maxzoom !== undefined ? Number(layer.maxzoom) : undefined,
      filter: layer?.filter,
      visibility,
    });
    // Кастомные WebGL-слои (onAdd/render) в 2D не подключаем: их рисуют пиксельные адаптеры.
    this.requestRender();
  }
  getLayer(id: string): LayerState | undefined {
    return this.layers.get(id);
  }
  moveLayer(_id: string, _before?: string): void { /* порядок отрисовки задают оверлеи */ }
  setLayoutProperty(id: string, name: string, value: unknown): void {
    const layer = this.layers.get(id);
    if (!layer) return;
    if (name === 'visibility') layer.visibility = value === 'none' ? 'none' : 'visible';
    else layer.layout[name] = value;
    this.requestRender();
  }
  setPaintProperty(id: string, name: string, value: unknown): void {
    const layer = this.layers.get(id);
    if (!layer) return;
    layer.paint[name] = value;
    this.requestRender();
  }
  setFilter(id: string, filter: unknown): void {
    const layer = this.layers.get(id);
    if (layer) layer.filter = filter;
    this.requestRender();
  }
  private layerVisible(id: string): boolean {
    const layer = this.layers.get(id);
    return !layer || layer.visibility !== 'none';
  }
  private sourceVisibleByLayer(source: string): boolean {
    let found = false;
    for (const layer of this.layers.values()) {
      if (layer.source !== source) continue;
      found = true;
      if (layer.visibility !== 'none') {
        if (layer.minzoom !== undefined && this.zoom < layer.minzoom) continue;
        if (layer.maxzoom !== undefined && this.zoom > layer.maxzoom) continue;
        return true;
      }
    }
    return !found;
  }

  setBasemap(mode: 'satellite' | 'vector' | 'osm' | 'topo'): void {
    this.basemap = mode;
    this.detailStyle.vector = mode === 'vector' || mode === 'topo';
    this.detailStyle.topo = mode === 'topo';
    const sat = this.layers.get('satellite');
    if (sat) sat.visibility = mode === 'satellite' ? 'visible' : 'none';
    const osm = this.layers.get('osm-raster');
    if (osm) osm.visibility = mode === 'osm' ? 'visible' : 'none';
    this.requestRender();
  }
  setSatelliteProvider(providerId: SatelliteProviderId): void {
    if (this.satelliteProviderId === providerId) return;
    this.satelliteProviderId = satelliteProvider(providerId).id;
    this.requestRender();
  }
  setDetailStyle(options: { simple: boolean; stopsMode: boolean; drawing?: boolean; vector: boolean; topo?: boolean }): void {
    this.detailStyle = { ...this.detailStyle, ...options, drawing: !!options.drawing, topo: !!options.topo };
    this.requestRender();
  }
  setGroupVisibility(group: string, visible: boolean): void {
    this.groupVisibility[group] = visible;
    this.requestRender();
  }
  setWideRoads(on: boolean): void {
    if (this.wideRoads === on) return;
    this.wideRoads = on;
    this.requestRender();
  }
  setRoadVerticesVisible(visible: boolean): void {
    this.roadVerticesVisible = visible;
    // Слой road-vertices в MapLibre по умолчанию скрыт; в 2D переключаем его видимость,
    // чтобы queryRenderedFeatures() находил вершины дорог при клике/перемещении.
    const layer = this.layers.get('road-vertices');
    if (layer) layer.visibility = visible ? 'visible' : 'none';
    this.requestRender();
  }

  queryRenderedFeatures(geometry: { x: number; y: number } | [[number, number], [number, number]], options?: { layers?: string[] }): Array<{ layer: { id: string }; geometry: Geometry; properties: Record<string, unknown> }> {
    const layerIds = options?.layers ?? [];
    const result: Array<{ layer: { id: string }; geometry: Geometry; properties: Record<string, unknown> }> = [];
    let testPoint: { x: number; y: number } | null = null;
    let box: [number, number, number, number] | null = null;
    if (Array.isArray(geometry)) {
      const [a, b] = geometry;
      box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
    } else {
      // Точечный запрос: допускаем небольшой радиус, как у MapLibre для точки
      const p = geometry as { x?: number; y?: number };
      if (p && typeof p === 'object' && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) {
        testPoint = { x: Number(p.x), y: Number(p.y) };
      }
    }
    const matchesBoxOrPoint = (lon: number, lat: number): boolean => {
      const pt = this.project([lon, lat]);
      if (box) return pt.x >= box[0] && pt.x <= box[2] && pt.y >= box[1] && pt.y <= box[3];
      if (testPoint) return Math.hypot(pt.x - testPoint.x, pt.y - testPoint.y) <= 10;
      return false;
    };
    for (const layerId of layerIds) {
      const layer = this.layers.get(layerId);
      if (layer?.visibility === 'none') continue;
      const sourceId = layer?.source
        ?? (layerId === 'platform-points' || layerId === 'platform-fill' || layerId === 'platform-line' ? 'platforms'
          : layerId === 'stops' ? 'stops'
            : layerId === 'new-stops-dot' ? 'new-stops'
              : layerId === 'new-platforms-dot' ? 'new-platforms'
                : layerId === 'stop-area-fill' ? 'stop-area-outline'
                  : layerId === 'road-vertices' ? 'road-vertices'
                    : layerId);
      const src = this.sources.get(sourceId);
      if (!src) continue;
      for (const feature of src.data?.features ?? []) {
        const geom = feature.geometry;
        if (!geom) continue;
        const coords = featureCoordinates(geom);
        if (coords.length === 0) continue;
        let hit = false;
        if (geom.type === 'Point') {
          const c = coords[0][0];
          hit = matchesBoxOrPoint(c[0], c[1]);
        } else if (geom.type === 'Polygon' || geom.type === 'MultiPolygon') {
          if (testPoint) {
            hit = this.pointInFeatureGeometry(testPoint, geom, 8);
          } else if (box) {
            let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
            for (const ring of coords) for (const c of ring) {
              const pt = this.project([c[0], c[1]]);
              minX = Math.min(minX, pt.x); minY = Math.min(minY, pt.y);
              maxX = Math.max(maxX, pt.x); maxY = Math.max(maxY, pt.y);
            }
            hit = maxX >= box[0] && minX <= box[2] && maxY >= box[1] && minY <= box[3];
          }
        } else if (geom.type === 'LineString' || geom.type === 'MultiLineString') {
          if (testPoint) {
            hit = this.pointNearFeatureLines(testPoint, coords, 8);
          } else if (box) {
            let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
            for (const line of coords) for (const c of line) {
              const pt = this.project([c[0], c[1]]);
              minX = Math.min(minX, pt.x); minY = Math.min(minY, pt.y);
              maxX = Math.max(maxX, pt.x); maxY = Math.max(maxY, pt.y);
            }
            hit = maxX >= box[0] && minX <= box[2] && maxY >= box[1] && minY <= box[3];
          }
        }
        if (!hit) continue;
        result.push({ layer: { id: layerId }, geometry: geom, properties: (feature.properties ?? {}) as Record<string, unknown> });
      }
    }
    return result;
  }
  private pointInFeatureGeometry(p: { x: number; y: number }, geom: Geometry, tolerance: number): boolean {
    const coords = featureCoordinates(geom);
    for (const ring of coords) {
      if (ring.length < 3) continue;
      const pts = ring.map((c) => this.project([c[0], c[1]]));
      let inside = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const xi = pts[i].x; const yi = pts[i].y; const xj = pts[j].x; const yj = pts[j].y;
        if ((yi > p.y) !== (yj > p.y) && p.x < ((xj - xi) * (p.y - yi)) / ((yj - yi) || 1e-9) + xi) inside = !inside;
      }
      if (inside) return true;
      for (let i = 1; i < pts.length; i++) {
        if (this.distToSegment(p, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= tolerance) return true;
      }
    }
    return false;
  }
  private pointNearFeatureLines(p: { x: number; y: number }, coords: Array<[number, number][]>, tolerance: number): boolean {
    for (const line of coords) {
      const pts = line.map((c) => this.project([c[0], c[1]]));
      for (let i = 1; i < pts.length; i++) {
        if (this.distToSegment(p, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= tolerance) return true;
      }
    }
    return false;
  }
  private distToSegment(p: { x: number; y: number }, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax; const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : clamp(((p.x - ax) * dx + (p.y - ay) * dy) / len2, 0, 1);
    return Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy));
  }

  // ── Оверлеи / отрисовка ────────────────────────────────────────────────
  addOverlay(overlay: PixelOverlay): void {
    this.overlays.push(overlay);
    this.overlays.sort((a, b) => a.order - b.order);
    this.requestRender();
  }
  triggerRepaint(): void { this.requestRender(); }
  requestRender(): void {
    this.dirty = true;
    if (this.rafId) return;
    this.lastFrame = performance.now();
    this.rafId = requestAnimationFrame((now) => this.frame(now));
  }
  private frame(now: number): void {
    this.rafId = 0;
    const dt = Math.min(0.1, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;
    let animate = false;
    for (const overlay of this.overlays) {
      if (overlay.update && overlay.update(dt, now)) animate = true;
    }
    if (this.anim) {
      animate = true;
      const elapsed = now - this.anim.start;
      const t01 = clamp(elapsed / Math.max(1, this.anim.duration), 0, 1);
      const e = t01 * t01 * (3 - 2 * t01);
      const from = this.anim.from; const to = this.anim.to;
      if (from.center && to.center) {
        this.centerLng = from.center[0] + (to.center[0] - from.center[0]) * e;
        this.centerLat = from.center[1] + (to.center[1] - from.center[1]) * e;
      }
      const oldZoom = this.zoom;
      if (from.zoom !== undefined && to.zoom !== undefined) this.zoom = from.zoom + (to.zoom - from.zoom) * e;
      if (from.bearing !== undefined && to.bearing !== undefined && this.rotationMode === 'heading') {
        const delta = ((to.bearing - from.bearing) % 360 + 540) % 360 - 180;
        this.bearing = normalizeBearing(from.bearing + delta * e);
      }
      if (oldZoom !== this.zoom) this.emit('zoom');
      this.emit('move');
      if (t01 >= 1) {
        this.anim = null;
        this.moving = false;
        this.emit('moveend');
        this.writeHash();
      } else {
        this.moving = true;
      }
      this.dirty = true;
    }
    if (this.dirty || animate) {
      this.dirty = false;
      this.draw(now);
    }
    if (animate) {
      this.rafId = requestAnimationFrame((t) => this.frame(t));
    }
  }

  private featureBounds(f: Feature): [number, number, number, number] | null {
    const cached = this.featureBoundsCache.get(f);
    if (cached) return cached;
    let minLon = Infinity; let minLat = Infinity; let maxLon = -Infinity; let maxLat = -Infinity;
    for (const part of featureCoordinates(f.geometry)) {
      for (const c of part) {
        if (c[0] < minLon) minLon = c[0];
        if (c[0] > maxLon) maxLon = c[0];
        if (c[1] < minLat) minLat = c[1];
        if (c[1] > maxLat) maxLat = c[1];
      }
    }
    if (!Number.isFinite(minLon)) return null;
    const bbox: [number, number, number, number] = [minLon, minLat, maxLon, maxLat];
    this.featureBoundsCache.set(f, bbox);
    return bbox;
  }

  /** Мини-вычислитель выражений стиля MapLibre для paint-свойств (get/==/all/case). */
  private evaluateStyleExpression(expr: unknown, props: Record<string, unknown>): unknown {
    if (!Array.isArray(expr)) return expr;
    const op = expr[0];
    const ev = (value: unknown): unknown => this.evaluateStyleExpression(value, props);
    if (op === 'get') return props[String(ev(expr[1]))];
    if (op === '==') return ev(expr[1]) === ev(expr[2]);
    if (op === '!=') return ev(expr[1]) !== ev(expr[2]);
    if (op === 'all') return expr.slice(1).every((part) => !!ev(part));
    if (op === 'any') return expr.slice(1).some((part) => !!ev(part));
    if (op === 'case') {
      for (let i = 1; i + 1 < expr.length; i += 2) {
        if (ev(expr[i])) return ev(expr[i + 1]);
      }
      return expr.length % 2 === 0 ? ev(expr[expr.length - 1]) : undefined;
    }
    if (op === 'literal') return ev(expr[1]);
    if (op === 'in') {
      const needle = ev(expr[1]);
      const hay = ev(expr[2]);
      return Array.isArray(hay) && hay.includes(needle);
    }
    return undefined;
  }

  private draw(now: number): void {
    const ctx = this.ctx;
    const w = this.width; const h = this.height;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = true;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.fillStyle = this.basemap === 'topo' ? '#f6f0de' : this.basemap === 'vector' ? '#f3f1ea' : '#dfe5ea';
    ctx.fillRect(0, 0, w, h);
    const ws = TILE_SIZE * Math.pow(2, this.zoom);
    const cMx = mercX(this.centerLng);
    const cMy = mercY(this.centerLat);
    const br = this.bearing * Math.PI / 180;
    const cos = Math.cos(br); const sin = Math.sin(br);
    const rp = (lon: number, lat: number): [number, number] => [
      (mercX(lon) - cMx) * ws,
      (mercY(lat) - cMy) * ws,
    ];
    const bounds = this.getBounds();
    const padLon = (bounds.east - bounds.west) * 0.08 + 0.0005;
    const padLat = (bounds.north - bounds.south) * 0.08 + 0.0005;
    const viewBox: [number, number, number, number] = [bounds.west - padLon, bounds.south - padLat, bounds.east + padLon, bounds.north + padLat];
    const visibleFeatures = (sourceId: string): Feature[] => {
      const src = this.sources.get(sourceId);
      const feats = src?.data?.features ?? [];
      const out: Feature[] = [];
      for (const f of feats) {
        const b = this.featureBounds(f);
        if (!b) continue;
        if (b[2] < viewBox[0] || b[0] > viewBox[2] || b[3] < viewBox[1] || b[1] > viewBox[3]) continue;
        out.push(f);
      }
      return out;
    };
    const tracePath = (coords: Array<[number, number][]>, closeEach: boolean): void => {
      for (const part of coords) {
        if (part.length === 0) continue;
        const p0 = rp(part[0][0], part[0][1]);
        ctx.moveTo(p0[0], p0[1]);
        for (let i = 1; i < part.length; i++) {
          const p = rp(part[i][0], part[i][1]);
          ctx.lineTo(p[0], p[1]);
        }
        if (closeEach) ctx.closePath();
      }
    };
    // Векторная подложка и линейные слои — в повёрнутой системе координат карты.
    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-br);

    // Растровые тайлы (спутник / OSM)
    if (this.basemap === 'satellite' || this.basemap === 'osm') {
      this.drawRasterTiles(ctx, ws, cMx, cMy);
    }
    // Базовая векторная подложка (светлый стиль) или «Топокарта»
    const topoStyle = this.basemap === 'topo';
    if (this.basemap === 'vector' || topoStyle) {
      const land = this.sources.get('basemap-land')?.data?.features ?? [];
      for (const f of land) {
        const b = this.featureBounds(f);
        if (!b || b[2] < viewBox[0] || b[0] > viewBox[2] || b[3] < viewBox[1] || b[1] > viewBox[3]) continue;
        const props = (f.properties ?? {}) as { kind?: string; topo?: string; topoFill?: string };
        const kind = String(props.kind ?? '');
        const fill = topoStyle
          ? (props.topoFill || (kind === 'water' ? '#a9d6ea' : kind === 'green' ? '#cfe3b0' : kind === 'pitch' ? '#d6e8c6' : kind === 'urban' ? '#efe6d2' : '#f1ead6'))
          : (kind === 'water' ? '#b8dcf5' : kind === 'green' ? '#d7edcf' : kind === 'pitch' ? '#cfe9c4' : '#e9e5db');
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), true);
        ctx.fillStyle = fill;
        ctx.fill('evenodd');
        if (kind === 'water') {
          ctx.strokeStyle = topoStyle ? '#5e9ec4' : '#8fc6ea';
          ctx.lineWidth = 1;
          ctx.stroke();
        } else if (topoStyle && (props.topo === 'wood' || props.topo === 'scrub' || props.topo === 'wetland')) {
          ctx.strokeStyle = topoStyle && props.topo === 'wetland' ? '#4f8fb5' : '#6f5f45';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 2]);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        if (topoStyle && props.topo === 'wetland') {
          // Горизонтальная синяя штриховка болота (как на топокарте)
          const polys = featureCoordinates(f.geometry);
          ctx.save();
          ctx.beginPath();
          tracePath(polys, true);
          ctx.clip();
          let minY = Infinity; let maxY = -Infinity; let minX = Infinity; let maxX = -Infinity;
          for (const part of polys) {
            for (const c of part) {
              const p = rp(c[0], c[1]);
              if (p[1] < minY) minY = p[1];
              if (p[1] > maxY) maxY = p[1];
              if (p[0] < minX) minX = p[0];
              if (p[0] > maxX) maxX = p[0];
            }
          }
          ctx.strokeStyle = 'rgba(63,134,181,0.85)';
          ctx.lineWidth = 1.4;
          ctx.setLineDash([6, 4]);
          for (let y = Math.floor(minY / 6) * 6; y <= maxY + 6; y += 6) {
            ctx.beginPath();
            ctx.moveTo(minX - 4, y);
            ctx.lineTo(maxX + 4, y);
            ctx.stroke();
          }
          ctx.setLineDash([]);
          ctx.restore();
        }
      }
      if (topoStyle) {
        // Реки/ручьи
        const riverColor = '#4f93bd';
        for (const f of visibleFeatures('topo-waterlines')) {
          const props = (f.properties ?? {}) as { class?: string };
          const big = props.class === 'river' || props.class === 'canal';
          ctx.beginPath();
          tracePath(featureCoordinates(f.geometry), false);
          ctx.strokeStyle = riverColor;
          ctx.lineWidth = big ? clamp(1.2 + (this.zoom - 12) * 0.35, 1.2, 4) : 0.9;
          ctx.stroke();
        }
        // Линии электропередачи
        ctx.strokeStyle = '#6b5b4a';
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 2]);
        for (const f of visibleFeatures('topo-powerlines')) {
          ctx.beginPath();
          tracePath(featureCoordinates(f.geometry), false);
          ctx.stroke();
        }
        ctx.setLineDash([]);

        // Направленные перепады высот (овраги, обрывы, склоны, стены, бордюры, ха-ха):
        // зубцы — справа от направления линии OSM, то есть в сторону понижения.
        ctx.save();
        for (const f of visibleFeatures('topo-relief')) {
          const rpProps = (f.properties ?? {}) as { kind?: string; part?: string };
          if (rpProps.part && rpProps.part !== 'base') continue;
          const style = TOPO_RELIEF_STYLES[rpProps.kind as TopoReliefKind];
          if (!style || this.zoom < style.minZoom) continue;
          for (const part of featureCoordinates(f.geometry)) {
            if (part.length < 2) continue;
            const pts = part.map((c) => rp(c[0], c[1]));
            ctx.beginPath();
            ctx.moveTo(pts[0][0], pts[0][1]);
            for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
            ctx.strokeStyle = style.color;
            ctx.lineWidth = style.baseWidth;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.setLineDash([]);
            ctx.stroke();
            // Зубцы в сторону понижения (вправо от направления линии).
            ctx.beginPath();
            ctx.lineCap = 'butt';
            ctx.lineWidth = style.teethWidth;
            let carry = style.spacingPx * 0.5;
            for (let i = 1; i < pts.length; i++) {
              const ax = pts[i - 1][0]; const ay = pts[i - 1][1];
              const bx = pts[i][0]; const by = pts[i][1];
              const dx = bx - ax; const dy = by - ay;
              const len = Math.hypot(dx, dy);
              if (len < 1e-3) continue;
              const ux = dx / len; const uy = dy / len;
              // В локальных координатах карты (x — восток, y — юг) право — (-uy, ux).
              const nx = -uy; const ny = ux;
              let pos = carry;
              while (pos <= len + 1e-6) {
                const t = Math.max(0, Math.min(1, pos / len));
                const px = ax + dx * t; const py = ay + dy * t;
                ctx.moveTo(px, py);
                ctx.lineTo(px + nx * style.toothPx, py + ny * style.toothPx);
                pos += style.spacingPx;
              }
              carry = pos - len;
            }
            ctx.stroke();
          }
        }
        ctx.restore();
      }
    }
    const roadsVisible = this.groupVisibility.roads !== false || topoStyle;
    const footVisible = this.groupVisibility.foot === true || topoStyle;
    const addressesVisible = this.groupVisibility.addresses !== false || topoStyle;
    const stopsVisible = this.groupVisibility.stops !== false;
    // Пешеходные / велодорожки (чип «Тропы и вело»): слой pedestrian в MapLibre по
    // умолчанию скрыт, поэтому в 2D ориентируемся на видимость группы foot.
    if (footVisible) {
      const feats = visibleFeatures('pedestrian');
      for (const level of [-2, -1, 0, 1, 2]) {
        const tunnel = level < 0;
        for (const f of feats) {
          const props = (f.properties ?? {}) as { level?: number; width?: number; dashed?: number; class?: string };
          if ((props.level ?? 0) !== level) continue;
          const width = Math.max(1, Number(props.width ?? 1.2));
          ctx.save();
          if (tunnel) ctx.globalAlpha = topoStyle ? 0.45 : 0.4;
          ctx.beginPath();
          tracePath(featureCoordinates(f.geometry), false);
          if (props.dashed) ctx.setLineDash([4, 3]); else ctx.setLineDash([]);
          ctx.strokeStyle = topoStyle ? 'rgba(122,90,60,0.45)' : 'rgba(255,255,255,0.85)';
          ctx.lineWidth = width + 2;
          ctx.stroke();
          ctx.strokeStyle = topoStyle
            ? (props.class === 'cycleway' ? '#6a9a5e' : props.class === 'bridleway' ? '#9a7a55' : props.class === 'steps' ? '#7a5a3c' : '#8a6a45')
            : '#b79c7a';
          ctx.lineWidth = width;
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      }
    }
    // Дороги: широкие (реальная ширина + разметка) или исходные линии ×2
    if (roadsVisible && (this.sourceVisibleByLayer('roads') || topoStyle)) {
      const feats = visibleFeatures('roads');
      const topoFill: Record<string, string> = {
        motorway: '#f2b265', trunk: '#f2b265', motorway_link: '#f4bd7c', trunk_link: '#f4bd7c',
        primary: '#f4c17a', primary_link: '#f4c17a',
        secondary: '#f7d79c', secondary_link: '#f7d79c',
        tertiary: '#fbe6bd', tertiary_link: '#fbe6bd',
        residential: '#ffffff', unclassified: '#ffffff', living_street: '#ffffff',
        service: '#f7f2e6', busway: '#fbe6bd', bus_guideway: '#fbe6bd',
      };
      const lightFill: Record<string, string> = {
        motorway: '#f7b267', trunk: '#f7b267', motorway_link: '#f7b267', trunk_link: '#f7c58a',
        primary: '#ffd486', primary_link: '#ffd486',
        secondary: '#ffe3a3', secondary_link: '#ffe3a3',
        tertiary: '#fff0bf', tertiary_link: '#fff0bf',
        residential: '#ffffff', unclassified: '#ffffff', living_street: '#ffffff',
        service: '#f4f2ec', busway: '#fff0bf', bus_guideway: '#fff0bf',
      };
      const darkFill: Record<string, string> = {
        motorway: '#4b4f56', trunk: '#464a50', primary: '#41454b',
        secondary: '#3c4046', tertiary: '#373b41',
        residential: '#32363b', unclassified: '#32363b', living_street: '#32363b',
        service: '#2b2e33', busway: '#33373c', bus_guideway: '#33373c',
      };
      const wide = this.wideRoads;
      const roadFill = topoStyle ? topoFill : (wide ? darkFill : lightFill);
      // Ж/д и трамвайные пути рисуем по уровням OSM layer вместе с дорогами:
      // тоннели (level < 0) уходят под поверхность, мосты (level > 0) — поверх неё,
      // а на одном уровне рельсы ложатся поверх полотна дороги.
      const railFeats = roadsVisible && this.sourceVisibleByLayer('rail') ? visibleFeatures('rail') : [];
      const drawRoadsLevel = (level: number): void => {
        const tunnel = level < 0;
        for (const pass of ['casing', 'fill'] as const) {
          for (const f of feats) {
            const props = (f.properties ?? {}) as { level?: number; width?: number; w18?: number; class?: string };
            if ((props.level ?? 0) !== level) continue;
            const cls = String(props.class ?? 'residential');
            if (cls === 'service' && !topoStyle && this.zoom < 16) continue;
            if (cls === 'service' && topoStyle && this.zoom < 15) continue;
            const origWidth = Math.max(1.4, Number(props.width ?? 3));
            const origFill = origWidth * (topoStyle ? 1.25 : 1.3);
            const w18 = Number(props.w18 ?? 0);
            // В 2D-проекции масштаб ширины исторически считается от zoom 19 — так дороги
            // выглядят как раньше; zoom-18 давал вдвое шире и гигантские обочины.
            const realFill = w18 > 0 ? w18 * Math.pow(2, this.zoom - 19) : 0;
            const fillWidth = wide ? Math.max(0.7, realFill > 0 ? realFill : origFill) : origFill * 2;
            ctx.save();
            if (tunnel) ctx.globalAlpha = topoStyle ? 0.55 : 0.5;
            ctx.beginPath();
            tracePath(featureCoordinates(f.geometry), false);
            if (pass === 'casing') {
              ctx.setLineDash([]);
              if (topoStyle) {
                ctx.strokeStyle = tunnel ? '#b8ad9b' : '#3d3126';
                ctx.lineWidth = fillWidth + (wide ? 1.4 : 1.6);
                ctx.stroke();
              } else if (wide) {
                ctx.strokeStyle = tunnel ? '#aab5c6' : '#101216';
                ctx.lineWidth = fillWidth + 2.2;
                ctx.stroke();
              } else {
                ctx.strokeStyle = tunnel ? 'rgba(170,181,198,0.85)' : 'rgba(255,255,255,0.9)';
                ctx.lineWidth = fillWidth + 3.5;
                ctx.stroke();
                ctx.strokeStyle = tunnel ? 'rgba(170,181,198,0.45)' : 'rgba(158,148,134,0.85)';
                ctx.lineWidth = fillWidth + 1.4;
                ctx.stroke();
              }
            } else {
              ctx.strokeStyle = tunnel
                ? (topoStyle ? '#d8cfbd' : (wide ? '#6f7a8c' : '#8a96a8'))
                : (roadFill[cls] ?? (wide && !topoStyle ? '#33373c' : '#ffffff'));
              ctx.lineWidth = fillWidth;
              ctx.stroke();
            }
            ctx.restore();
          }
        }
      };
      const drawRailLevel = (level: number): void => {
        const tunnel = level < 0;
        for (const f of railFeats) {
          const props = (f.properties ?? {}) as { level?: number };
          if ((props.level ?? 0) !== level) continue;
          ctx.save();
          if (tunnel) ctx.globalAlpha = 0.45;
          ctx.beginPath();
          tracePath(featureCoordinates(f.geometry), false);
          ctx.setLineDash([]);
          ctx.strokeStyle = topoStyle ? '#f6f0de' : 'rgba(255,255,255,0.85)';
          ctx.lineWidth = topoStyle ? 5 : 4;
          ctx.stroke();
          ctx.setLineDash(topoStyle ? [4, 3] : [5, 4]);
          ctx.strokeStyle = topoStyle ? '#3f3428' : '#7d8794';
          ctx.lineWidth = topoStyle ? 2.4 : 2.2;
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      };
      for (const level of [-2, -1, 0, 1, 2]) {
        drawRoadsLevel(level);
        drawRailLevel(level);
      }
      // Широкая разметка поверх широких дорог (в 2D): осевая, пунктир, краевые, стрелки.
      if (wide) {
        const marks = this.sources.get('road-markings')?.data?.features ?? [];
        if (marks.length > 0) {
          const markColor = topoStyle ? '#6b5138' : '#ededed';
          const baseW = topoStyle
            ? clamp(0.55 + (this.zoom - 15) * 0.15, 0.55, 2.0)
            : clamp(0.75 + (this.zoom - 15) * 0.17, 0.6, 2.4);

          const drawKind = (kind: string, widthScale: number, opacity: number, dashed = false): void => {
            for (const f of marks) {
              const props = (f.properties ?? {}) as { kind?: string; lineOffset?: number };
              if (props.kind !== kind) continue;
              for (const line of featureCoordinates(f.geometry)) {
                if (line.length < 2) continue;
                // Внутри повёрнутой системы координат (translate + rotate) используем локальные
                // координаты rp(), а не this.project(): иначе разметка получает повторный сдвиг/поворот
                // и уезжает относительно дорог и подложки.
                let pts = line.map((c) => {
                  const q = rp(c[0], c[1]);
                  return { x: q[0], y: q[1] };
                });
                const off = Number(props.lineOffset ?? 0);
                if (kind === 'solid' && off !== 0) {
                  pts = offsetScreenLine(pts, off * clamp(0.7 + (this.zoom - 13) * 0.125, 0.8, 2.5));
                }
                ctx.beginPath();
                ctx.moveTo(pts[0].x, pts[0].y);
                for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
                ctx.strokeStyle = markColor;
                ctx.lineWidth = Math.max(0.45, baseW * widthScale);
                ctx.globalAlpha = opacity;
                ctx.lineJoin = 'round';
                ctx.lineCap = kind === 'arrow' ? 'round' : 'butt';
                ctx.setLineDash(dashed ? [Math.max(4, baseW * 3.2), Math.max(4, baseW * 3.2)] : []);
                ctx.stroke();
              }
            }
          };
          ctx.save();
          drawKind('edge', 0.78, topoStyle ? 0.72 : 0.82);
          drawKind('dashed', 1, topoStyle ? 0.75 : 0.88, true);
          drawKind('solid', 1, topoStyle ? 0.8 : 0.92);
          drawKind('arrow', 1.15, topoStyle ? 0.82 : 0.95);
          ctx.restore();
          ctx.globalAlpha = 1;
          ctx.setLineDash([]);
        }
      }
    }
    // Здания
    if (roadsVisible && this.sourceVisibleByLayer('buildings')) {
      const feats = visibleFeatures('buildings');
      const simple = this.detailStyle.simple;
      const stopsMode = this.detailStyle.stopsMode;
      const drawing = this.detailStyle.drawing;
      const vector = this.basemap === 'vector' || topoStyle;
      if (this.sourceVisibleByLayer('buildings')) {
        for (const f of feats) {
          ctx.beginPath();
          tracePath(featureCoordinates(f.geometry), true);
          if (simple) {
            // Простой режим: только залитые фундаменты без контуров.
            ctx.fillStyle = topoStyle ? '#ead5ae' : (vector ? '#2a3548' : (stopsMode || drawing ? 'rgba(241,234,216,0.18)' : 'rgba(241,234,216,0.24)'));
            ctx.globalAlpha = vector ? 0.92 : 1;
            ctx.fill('evenodd');
            ctx.globalAlpha = 1;
          } else if (topoStyle) {
            ctx.fillStyle = '#ead5ae';
            ctx.fill('evenodd');
            ctx.strokeStyle = '#5a4630';
            ctx.lineWidth = 1.1;
            ctx.stroke();
          } else if (vector) {
            ctx.fillStyle = '#e2d8c6';
            ctx.fill('evenodd');
            ctx.strokeStyle = '#c7bca9';
            ctx.lineWidth = 1;
            ctx.stroke();
          } else if (stopsMode || drawing) {
            ctx.fillStyle = 'rgba(241,234,216,0.18)';
            ctx.fill('evenodd');
          } else {
            ctx.fillStyle = 'rgba(215,210,196,0.14)';
            ctx.fill('evenodd');
          }
        }
      }
    }
    // Шахматная разметка «лежачих полицейских» (traffic_calming) — в режиме «Остановки».
    if (this.sourceVisibleByLayer('signals-3d-calming') && this.zoom >= 17) {
      const feats = visibleFeatures('signals-3d-calming');
      const hi = this.layerVisible('signals-3d-calming');
      const layer = this.layers.get('signals-3d-calming');
      const fillExpr = layer?.paint?.['fill-color'];
      const opacityRaw = layer?.paint?.['fill-opacity'];
      for (const f of feats) {
        if (!hi) break;
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), true);
        const resolved = this.evaluateStyleExpression(fillExpr, (f.properties ?? {}) as Record<string, unknown>);
        ctx.fillStyle = typeof resolved === 'string' && resolved ? resolved : '#f5f8fb';
        const opacity = typeof opacityRaw === 'number' ? opacityRaw : 1;
        ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
        ctx.fill('evenodd');
        ctx.globalAlpha = 1;
      }
    }
    // Сигналы: стоп-линии/зебры (иконки — в экранном слое). Цвет берём из paint
    // слоя, чтобы старые переходы (legacy=1) подсвечивались оранжевым как в 3D.
    if (this.sourceVisibleByLayer('signals-3d-stop-lines') && this.zoom >= 17) {
      const feats = visibleFeatures('signals-3d-stop-lines');
      const hi = this.layerVisible('signals-3d-stop-lines');
      const layer = this.layers.get('signals-3d-stop-lines');
      const fillExpr = layer?.paint?.['fill-color'];
      const opacityRaw = layer?.paint?.['fill-opacity'];
      for (const f of feats) {
        if (!hi) break;
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), true);
        const resolved = this.evaluateStyleExpression(fillExpr, (f.properties ?? {}) as Record<string, unknown>);
        ctx.fillStyle = typeof resolved === 'string' && resolved ? resolved : '#f5f8fb';
        const opacity = typeof opacityRaw === 'number' ? opacityRaw : 0.95;
        ctx.globalAlpha = Math.max(0, Math.min(1, opacity));
        ctx.fill('evenodd');
        ctx.globalAlpha = 1;
      }
    }
    // Области остановок (stop_area) и пунктирные кольца черновика
    if (stopsVisible && this.sourceVisibleByLayer('stop-area-outline')) {
      for (const f of visibleFeatures('stop-area-outline')) {
        const props = (f.properties ?? {}) as { active?: boolean; kind?: string };
        const active = props.active === true;
        const color = active ? '#ffe27a' : (props.kind === 'pair' ? '#f59e0b' : props.kind === 'new' ? '#22c55e' : '#3b82f6');
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), true);
        ctx.fillStyle = color + (active ? '44' : '22');
        ctx.fill('evenodd');
        ctx.strokeStyle = color;
        ctx.lineWidth = active ? 3.5 : 1.5;
        ctx.setLineDash(active ? [] : [6, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    if (this.sourceVisibleByLayer('draft-stop-rings')) {
      for (const f of visibleFeatures('draft-stop-rings')) {
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), true);
        ctx.fillStyle = 'rgba(255,255,255,0.18)';
        ctx.fill('evenodd');
        ctx.strokeStyle = '#111827';
        ctx.lineWidth = 3;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.4;
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    // Платформы-полигоны/линии
    if (stopsVisible && this.sourceVisibleByLayer('platforms')) {
      for (const f of visibleFeatures('platforms')) {
        const geom = f.geometry;
        if (!geom || geom.type === 'Point') continue;
        const props = (f.properties ?? {}) as { active?: boolean; dim?: boolean; routeDim?: boolean };
        const active = props.active === true;
        ctx.beginPath();
        tracePath(featureCoordinates(geom), geom.type === 'Polygon' || geom.type === 'MultiPolygon');
        if (geom.type === 'Polygon' || geom.type === 'MultiPolygon') {
          ctx.globalAlpha = props.routeDim ? 0.14 : 1;
          ctx.fillStyle = active ? 'rgba(245,158,11,0.38)' : 'rgba(59,130,246,0.26)';
          ctx.fill('evenodd');
        }
        ctx.strokeStyle = active ? '#f59e0b' : '#2563eb';
        ctx.lineWidth = active ? 3 : 2;
        ctx.globalAlpha = props.routeDim ? 0.14 : (props.dim ? 0.45 : 1);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }
    // Черновик маршрута, текущая дорога, подсветка дороги
    if (this.sourceVisibleByLayer('draft')) {
      for (const f of visibleFeatures('draft')) {
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), false);
        ctx.strokeStyle = '#111827';
        ctx.lineWidth = 7;
        ctx.stroke();
        ctx.strokeStyle = '#ffd400';
        ctx.lineWidth = 4;
        ctx.stroke();
      }
    }
    if (this.sourceVisibleByLayer('current-road')) {
      for (const f of visibleFeatures('current-road')) {
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), false);
        ctx.strokeStyle = 'rgba(255,212,0,0.75)';
        ctx.lineWidth = 7;
        ctx.stroke();
      }
    }
    if (this.sourceVisibleByLayer('hover-road')) {
      for (const f of visibleFeatures('hover-road')) {
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), false);
        ctx.strokeStyle = 'rgba(255,244,170,0.95)';
        ctx.lineWidth = 7;
        ctx.stroke();
        ctx.strokeStyle = '#111827';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }
    // Заливка/полигон автобуса из старого source 'bus' (если используется)
    if (this.sourceVisibleByLayer('bus')) {
      for (const f of visibleFeatures('bus')) {
        const props = (f.properties ?? {}) as { color?: string };
        ctx.beginPath();
        tracePath(featureCoordinates(f.geometry), true);
        ctx.fillStyle = props.color ?? '#f2c14b';
        ctx.fill();
        ctx.strokeStyle = '#111827';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
    ctx.restore();

    // ── Экранные слои (без поворота системы координат) ────────────────────
    // Сигналы/иконки из MapLibre-подобных слоёв
    this.drawIconLayer(ctx, 'signals-3d', 'signals-3d-icons');
    this.drawDirectionArrows(ctx);
    const before = this.overlays.filter((o) => o.order < 20);
    for (const overlay of before) overlay.draw(ctx, this, now);
    const routesOverlay = this.overlays.filter((o) => o.order >= 20 && o.order < 30);
    for (const overlay of routesOverlay) overlay.draw(ctx, this, now);
    const middle = this.overlays.filter((o) => o.order >= 30 && o.order < 60);
    for (const overlay of middle) overlay.draw(ctx, this, now);

    // Плоские фигурки: вышки/фонари/ЛЭП, растительность, водонапорные башни.
    this.symbolOccupancy = [];
    this.drawFlatSymbols(ctx);
    if (topoStyle) this.drawTopoPois(ctx);
    // Точки остановок/платформ и их подписи (поверх линий маршрутов)
    this.drawStopMarkers(ctx);
    this.drawRoadLabels(ctx);
    this.drawAddresses(ctx);
    this.drawStopLabels(ctx);
    this.drawRouteLabels(ctx);

    const top = this.overlays.filter((o) => o.order >= 60);
    for (const overlay of top) overlay.draw(ctx, this, now);

    // Верхние точечные/линейные источники: стрелки развилки, старт, активная остановка, вершины дорог
    this.drawPointSourceMarkers(ctx);
    this.drawRoadVertices(ctx);
    void now;
  }

  private drawRasterTiles(ctx: CanvasRenderingContext2D, ws: number, cMx: number, cMy: number): void {
    const satProvider = satelliteProvider(this.satelliteProviderId);
    const isSat = this.basemap === 'satellite';
    const kind = isSat ? 'sat:' + satProvider.id : 'osm';
    const maxTileZoom = isSat ? Math.min(19, satProvider.maxZoom) : 19;
    const z = clamp(Math.floor(this.zoom), 0, maxTileZoom);
    const n = Math.pow(2, z);
    // Диапазон тайлов по четырём углам экрана (с учётом поворота)
    let minTx = Infinity; let maxTx = -Infinity; let minTy = Infinity; let maxTy = -Infinity;
    for (const corner of [{ x: 0, y: 0 }, { x: this.width, y: 0 }, { x: this.width, y: this.height }, { x: 0, y: this.height }]) {
      const ll = this.unproject(corner);
      const tx = mercX(ll.lng) * n;
      const ty = mercY(ll.lat) * n;
      minTx = Math.min(minTx, tx); maxTx = Math.max(maxTx, tx);
      minTy = Math.min(minTy, ty); maxTy = Math.max(maxTy, ty);
    }
    const x0 = Math.floor(minTx) - 1; const x1 = Math.floor(maxTx) + 1;
    const y0 = Math.max(0, Math.floor(minTy) - 1); const y1 = Math.min(n - 1, Math.floor(maxTy) + 1);
    const tileWorld = ws / n;
    const wrap = (x: number): number => ((x % n) + n) % n;
    const drawTileLayer = (layerKind: string): void => {
      for (let ty = y0; ty <= y1; ty++) {
        for (let tx = x0; tx <= x1; tx++) {
          const wx = wrap(tx);
          const dx = ((tx / n) - cMx) * ws;
          const dy = ((ty / n) - cMy) * ws;
          const img = this.ensureTile(layerKind, z, wx, ty);
          if (img) {
            ctx.drawImage(img, dx, dy, tileWorld + 0.6, tileWorld + 0.6);
            continue;
          }
          // Обычно плитка просто ещё грузится — не заваливаем сервер запросами родителей:
          // родительские уровни только для уже закэшированных готовых плиток или если целевая
          // плитка вернула ошибку/серую заглушку Esri.
          const targetEntry = tileCache.get(layerKind + ':' + z + '/' + wx + '/' + ty);
          const targetErrored = targetEntry?.state === 'error';
          for (let dz = 1; dz <= 4 && z - dz >= 0; dz++) {
            const pz = z - dz;
            const pn = Math.pow(2, pz);
            const px = Math.floor(tx / (1 << dz));
            const py = Math.floor(ty / (1 << dz));
            const parentX = wrap(px);
            const parentY = Math.max(0, Math.min(pn - 1, py));
            const parentKey = layerKind + ':' + pz + '/' + parentX + '/' + parentY;
            const cachedParent = tileCache.get(parentKey);
            const pimg = cachedParent?.state === 'ready' ? cachedParent.img : (targetErrored ? this.ensureTile(layerKind, pz, parentX, parentY) : null);
            if (!pimg) continue;
            const scale = 1 << dz;
            const sw = pimg.naturalWidth / scale;
            const sh = pimg.naturalHeight / scale;
            const sx = (wx - px * scale) * sw;
            const sy = (ty - py * scale) * sh;
            if (sw > 0 && sh > 0) {
              ctx.drawImage(pimg, sx, sy, sw, sh, dx, dy, tileWorld + 0.6, tileWorld + 0.6);
            }
            break;
          }
        }
      }
    };
    drawTileLayer(kind);
    // В 2D поверх спутника Esri рисуем прозрачные тайлы подписей Esri (страны, города, населённые пункты).
    if (isSat && satProvider.labelsOverlay) drawTileLayer('sat-labels');
  }

  private ensureTile(kind: string, z: number, x: number, y: number): HTMLImageElement | null {
    const key = kind + ':' + z + '/' + x + '/' + y;
    let entry = tileCache.get(key);
    if (!entry) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      entry = { img, state: 'loading' };
      tileCache.set(key, entry);
      const satKind = kind.startsWith('sat:') ? satelliteProvider(kind.slice(4)) : null;
      img.onload = () => {
        if (entry) {
          // Серую заглушку Esri считаем отсутствием плитки — тогда сработает родительская.
          const placeholder = !!satKind?.checkPlaceholder && isGreyPlaceholderImage(img);
          entry.state = placeholder ? 'error' : 'ready';
        }
        this.requestRender();
      };
      img.onerror = () => {
        if (entry) entry.state = 'error';
        this.requestRender();
      };
      if (satKind) {
        img.src = satKind.tileUrl(z, x, y);
      } else if (kind === 'sat-labels') {
        img.src = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/' + z + '/' + y + '/' + x;
      } else {
        img.src = 'https://tile.openstreetmap.org/' + z + '/' + x + '/' + y + '.png';
      }
      if (tileCache.size > 420) {
        let removed = 0;
        for (const [k, v] of tileCache) {
          if (v.state === 'loading') continue;
          tileCache.delete(k);
          if (++removed > 60) break;
        }
      }
    }
    return entry.state === 'ready' && entry.img ? entry.img : null;
  }

  private drawIconLayer(ctx: CanvasRenderingContext2D, sourceId: string, layerId: string): void {
    const layer = this.layers.get(layerId);
    if (layer && layer.visibility === 'none') return;
    if (layer?.minzoom !== undefined && this.zoom < layer.minzoom) return;
    if (this.zoom < 17) return;
    const src = this.sources.get(sourceId);
    const feats = src?.data?.features ?? [];
    if (feats.length === 0) return;
    // Размер как у символов MapLibre (icon-size 0.42…0.78 от логической высоты иконки),
    // с небольшим запасом для читаемости на 2D-карте: светофоры, STOP и «Уступите дорогу».
    const iconSize = clamp(0.42 + (this.zoom - 17) * 0.06, 0.42, 0.9);
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = true;
    for (const f of feats) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      const iconId = String((f.properties as { icon?: string } | null)?.icon ?? '');
      const img = this.images.get(iconId);
      if (!img) continue;
      const ratio = (img as HTMLCanvasElement & { _pixelRatio?: number })._pixelRatio ?? 1;
      const logicalH = img.height / Math.max(0.5, ratio);
      const baseH = logicalH * iconSize * 1.3;
      const w = baseH * (img.width / Math.max(1, img.height));
      if (pt.x < -w || pt.y < -baseH || pt.x > this.width + w || pt.y > this.height + baseH) continue;
      ctx.drawImage(img, pt.x - w / 2, pt.y - baseH, w, baseH);
    }
    ctx.imageSmoothingEnabled = prevSmooth;
  }

  private drawDirectionArrows(ctx: CanvasRenderingContext2D): void {
    const src = this.sources.get('route-direction-arrows');
    const feats = src?.data?.features ?? [];
    if (feats.length === 0) return;
    for (const f of feats) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      if (pt.x < -30 || pt.y < -30 || pt.x > this.width + 30 || pt.y > this.height + 30) continue;
      const bearing = Number((f.properties as { bearing?: number } | null)?.bearing ?? 0);
      const angle = (bearing - this.bearing) * Math.PI / 180;
      ctx.save();
      ctx.translate(pt.x, pt.y);
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(0, -13);
      ctx.lineTo(10, 11);
      ctx.lineTo(0, 6);
      ctx.lineTo(-10, 11);
      ctx.closePath();
      ctx.fillStyle = 'rgba(255,244,170,0.97)';
      ctx.fill();
      ctx.strokeStyle = '#11151c';
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawFlatSymbols(ctx: CanvasRenderingContext2D): void {
    for (const layerId of ['flat-high-tall', 'flat-high-lamps', 'flat-veg-forest', 'flat-veg-trees', 'flat-veg-bushes']) {
      this.drawFlatSymbolLayer(ctx, layerId);
    }
  }

  /** Плоские вертикальные фигурки (иконки symbol-слоёв flat-*): якорь снизу, размер по реальной высоте h (м). */
  private drawFlatSymbolLayer(ctx: CanvasRenderingContext2D, layerId: string): void {
    const layer = this.layers.get(layerId);
    if (!layer || layer.visibility === 'none') return;
    if (layer.minzoom !== undefined && this.zoom < layer.minzoom) return;
    const src = layer.source ? this.sources.get(layer.source) : undefined;
    const feats = src?.data?.features ?? [];
    if (feats.length === 0) return;
    const cosLat = Math.max(0.05, Math.cos(this.centerLat * Math.PI / 180));
    const k = 512 / (40075016 * cosLat * 64);
    const factor = k * Math.pow(2, this.zoom);
    // В стиле «Топокарта» на плоской 2D-карте фигурки — условные знаки, как на настоящих
    // топокартах: размер почти постоянный (слабо растёт с зумом), а не в масштабе объекта.
    const topoStyle = this.basemap === 'topo';
    const topoZoomK = clamp(0.82 + (this.zoom - 15) * 0.12, 0.78, 1.35);
    const topoSize = (icon: string, cat: string): number => {
      if (icon.startsWith('flat-tree-')) return (cat === 'forest' || cat === 'tree_row' ? 9.5 : 15) * topoZoomK;
      if (icon.startsWith('flat-bush')) return 9 * topoZoomK;
      if (icon.startsWith('flat-lamp')) return 10 * topoZoomK;
      if (icon.startsWith('flat-power-pole')) return 12 * topoZoomK;
      if (icon.startsWith('flat-power-tower')) return 16 * topoZoomK;
      if (icon.startsWith('flat-antenna')) return 12 * topoZoomK;
      if (icon.startsWith('flat-mast')) return 15 * topoZoomK;
      if (icon.startsWith('flat-comm-tower')) return 17 * topoZoomK;
      if (icon.startsWith('flat-water-tower')) return 15 * topoZoomK;
      return 14 * topoZoomK;
    };
    const bounds = this.getBounds();
    const padLon = (bounds.east - bounds.west) * 0.12 + 0.002;
    const padLat = (bounds.north - bounds.south) * 0.12 + 0.002;
    const prevSmooth = ctx.imageSmoothingEnabled;
    ctx.imageSmoothingEnabled = true;
    for (const f of feats) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      if (c[0] < bounds.west - padLon || c[0] > bounds.east + padLon || c[1] < bounds.south - padLat || c[1] > bounds.north + padLat) continue;
      const props = (f.properties ?? {}) as Record<string, unknown>;
      if (layer.filter !== undefined && !this.evaluateStyleExpression(layer.filter, props)) continue;
      const iconId = String(props.icon ?? '');
      const img = this.images.get(iconId);
      if (!img) continue;
      const pt = this.project([c[0], c[1]]);
      const ratio = (img as HTMLCanvasElement & { _pixelRatio?: number })._pixelRatio ?? 1;
      const logicalH = img.height / Math.max(0.5, ratio);
      const pxH = topoStyle ? topoSize(iconId, String(props.cat ?? '')) : clamp(Number(props.h ?? 8) * factor, 5, 150);
      const w = pxH * (img.width / ratio) / Math.max(1, logicalH);
      if (pt.x < -w || pt.y < -pxH || pt.x > this.width + w || pt.y > this.height + pxH) continue;
      ctx.drawImage(img, pt.x - w / 2, pt.y - pxH, w, pxH);
      if (topoStyle) {
        this.symbolOccupancy.push({ x0: pt.x - w / 2 - 1, y0: pt.y - pxH - 1, x1: pt.x + w / 2 + 1, y1: pt.y + 1 });
      }
    }
    ctx.imageSmoothingEnabled = prevSmooth;
  }

  /**
   * Дополнительные топографические знаки в 2D-стиле «Топокарта»:
   * церкви, трубы, заводы, подстанции, ветряки, плотины, родники, колодцы, памятники, АЗС,
   * якоря/пристани, вершины с высотой, а также значки травы/садов/кладбищ.
   * Каждый значок появляется/исчезает плавно по зуму и не ставится поверх уже занятого места.
   */
  private drawTopoPois(ctx: CanvasRenderingContext2D): void {
    const src = this.sources.get('topo-pois');
    const feats = src?.data?.features ?? [];
    if (feats.length === 0) return;
    interface Spec { minz: number; prio: number; w: number; h: number; }
    const specs: Record<string, Spec> = {
      peak: { minz: 12, prio: 95, w: 26, h: 14 },
      church: { minz: 14, prio: 85, w: 14, h: 16 },
      dam: { minz: 14, prio: 80, w: 14, h: 10 },
      wind: { minz: 14, prio: 75, w: 16, h: 16 },
      chimney: { minz: 14, prio: 70, w: 10, h: 16 },
      factory: { minz: 14, prio: 65, w: 18, h: 14 },
      substation: { minz: 14, prio: 60, w: 12, h: 12 },
      spring: { minz: 15, prio: 55, w: 12, h: 10 },
      well: { minz: 15, prio: 52, w: 10, h: 10 },
      monument: { minz: 15, prio: 48, w: 10, h: 14 },
      anchor: { minz: 15, prio: 44, w: 12, h: 14 },
      fuel: { minz: 16, prio: 40, w: 12, h: 14 },
      cemetery_cross: { minz: 15, prio: 26, w: 7, h: 8 },
      orchard: { minz: 15, prio: 22, w: 6, h: 6 },
      grass: { minz: 15, prio: 18, w: 8, h: 7 },
    };
    const s = clamp(0.85 + (this.zoom - 15) * 0.1, 0.8, 1.35);
    const bounds = this.getBounds();
    const padLon = (bounds.east - bounds.west) * 0.12 + 0.002;
    const padLat = (bounds.north - bounds.south) * 0.12 + 0.002;
    interface Cand { kind: string; spec: Spec; x: number; y: number; alpha: number; label: string; rel: string; prio: number; idx: number; }
    const cands: Cand[] = [];
    for (let i = 0; i < feats.length; i++) {
      const f = feats[i];
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates as [number, number];
      if (c[0] < bounds.west - padLon || c[0] > bounds.east + padLon || c[1] < bounds.south - padLat || c[1] > bounds.north + padLat) continue;
      const props = (f.properties ?? {}) as { kind?: string; label?: string; rel?: string };
      const kind = String(props.kind ?? '');
      const spec = specs[kind];
      if (!spec) continue;
      const alpha = clamp((this.zoom - (spec.minz - 0.6)) / 0.6, 0, 1);
      if (alpha <= 0.02) continue;
      const pt = this.project([c[0], c[1]]);
      if (pt.x < -30 || pt.y < -30 || pt.x > this.width + 30 || pt.y > this.height + 30) continue;
      cands.push({ kind, spec, x: pt.x, y: pt.y, alpha, label: String(props.label ?? ''), rel: String(props.rel ?? ''), prio: spec.prio, idx: i });
    }
    cands.sort((a, b) => b.prio - a.prio || a.idx - b.idx);
    let placed = 0;
    for (const cand of cands) {
      if (placed >= 240) break;
      const { kind, spec, x, y, label } = cand;
      const extraW = kind === 'peak' && label ? label.length * 5.4 * s + 4 : 0;
      const halfW = (spec.w * s) / 2 + extraW;
      const halfH = (spec.h * s) / 2;
      const rect = { x0: x - halfW - 2, y0: y - halfH - 2, x1: x + halfW + 2, y1: y + halfH + 2 };
      if (this.symbolOccupancy.some((r) => rect.x0 < r.x1 && rect.x1 > r.x0 && rect.y0 < r.y1 && rect.y1 > r.y0)) continue;
      this.symbolOccupancy.push(rect);
      ctx.save();
      ctx.globalAlpha = cand.alpha;
      this.drawTopoPoiSymbol(ctx, kind, x, y, s, label, cand.rel);
      ctx.restore();
      placed++;
    }
  }

  private drawTopoPoiSymbol(ctx: CanvasRenderingContext2D, kind: string, x: number, y: number, s: number, label: string, rel: string): void {
    const ink = '#332d26';
    const blue = '#2f7fc1';
    const green = '#5f8a48';
    const line = (x1: number, y1: number, x2: number, y2: number, w: number, color: string): void => {
      ctx.strokeStyle = color; ctx.lineWidth = w; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    };
    const circle = (cx: number, cy: number, r: number, fill: string | null, stroke: string | null, lw = 1.3): void => {
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
    };
    ctx.lineJoin = 'round';
    if (kind === 'peak') {
      ctx.beginPath();
      ctx.moveTo(x, y - 5.2 * s);
      ctx.lineTo(x - 6 * s, y + 4.2 * s);
      ctx.lineTo(x + 6 * s, y + 4.2 * s);
      ctx.closePath();
      ctx.fillStyle = '#f3ead6'; ctx.fill();
      ctx.strokeStyle = ink; ctx.lineWidth = 1.3 * s; ctx.stroke();
      circle(x, y + 0.6 * s, 1.3 * s, ink, null);
      if (label) {
        ctx.font = 'italic 700 ' + (9.5 * s).toFixed(1) + 'px Georgia, "Times New Roman", serif';
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        ctx.fillStyle = ink;
        ctx.fillText(label, x + 7 * s, y + 0.8 * s);
      }
      return;
    }
    if (kind === 'church') {
      if (/muslim|islam/.test(rel)) {
        circle(x, y, 4.2 * s, ink, null);
        circle(x + 1.9 * s, y - 0.4 * s, 3.4 * s, '#f6f0de', null);
      } else {
        line(x, y - 7.5 * s, x, y + 4.5 * s, 1.8 * s, ink);
        line(x - 4.3 * s, y - 2.2 * s, x + 4.3 * s, y - 2.2 * s, 1.8 * s, ink);
        line(x - 3 * s, y + 2.1 * s, x + 3 * s, y + 1.4 * s, 1.3 * s, ink);
      }
      return;
    }
    if (kind === 'chimney') {
      ctx.fillStyle = '#4a4339';
      ctx.beginPath();
      ctx.moveTo(x - 2.3 * s, y + 5.5 * s);
      ctx.lineTo(x - 1.3 * s, y - 6 * s);
      ctx.lineTo(x + 1.3 * s, y - 6 * s);
      ctx.lineTo(x + 2.3 * s, y + 5.5 * s);
      ctx.closePath(); ctx.fill();
      ctx.fillStyle = ink;
      ctx.fillRect(x - 2.2 * s, y - 7.2 * s, 4.4 * s, 1.5 * s);
      return;
    }
    if (kind === 'factory') {
      ctx.fillStyle = '#5a5247';
      ctx.fillRect(x - 8 * s, y - 1 * s, 16 * s, 6 * s);
      ctx.fillStyle = ink;
      for (let i = 0; i < 3; i++) {
        const tx = x - 7.5 * s + i * 5 * s;
        ctx.beginPath();
        ctx.moveTo(tx, y - 1 * s);
        ctx.lineTo(tx + 2.2 * s, y - 4.6 * s);
        ctx.lineTo(tx + 2.2 * s, y - 1 * s);
        ctx.closePath(); ctx.fill();
      }
      ctx.fillStyle = '#3d3730';
      ctx.fillRect(x + 5 * s, y - 7.5 * s, 2.3 * s, 7 * s);
      return;
    }
    if (kind === 'substation') {
      ctx.strokeStyle = ink; ctx.lineWidth = 1.4 * s;
      ctx.strokeRect(x - 4.6 * s, y - 4.6 * s, 9.2 * s, 9.2 * s);
      ctx.fillStyle = ink;
      ctx.beginPath();
      ctx.moveTo(x + 1.4 * s, y - 4.2 * s);
      ctx.lineTo(x - 2.2 * s, y + 0.4 * s);
      ctx.lineTo(x + 0.2 * s, y + 0.4 * s);
      ctx.lineTo(x - 1.4 * s, y + 4.2 * s);
      ctx.lineTo(x + 2.4 * s, y - 0.5 * s);
      ctx.lineTo(x + 0.1 * s, y - 0.5 * s);
      ctx.closePath(); ctx.fill();
      return;
    }
    if (kind === 'wind') {
      line(x, y, x, y + 5.5 * s, 1.4 * s, ink);
      line(x - 2.2 * s, y + 5.5 * s, x + 2.2 * s, y + 5.5 * s, 1.3 * s, ink);
      for (const a of [-90, 30, 150]) {
        const rad = (a * Math.PI) / 180;
        line(x, y, x + Math.cos(rad) * 6.4 * s, y + Math.sin(rad) * 6.4 * s, 1.4 * s, ink);
      }
      circle(x, y, 1.4 * s, ink, null);
      return;
    }
    if (kind === 'dam') {
      ctx.fillStyle = ink;
      ctx.fillRect(x - 6.5 * s, y - 1.1 * s, 13 * s, 2.2 * s);
      for (const dx of [-4.5, 0, 4.5]) line(x + dx * s, y - 3.4 * s, x + dx * s, y + 3.4 * s, 1.1 * s, ink);
      return;
    }
    if (kind === 'spring') {
      circle(x - 1.5 * s, y, 2.4 * s, blue, null);
      ctx.strokeStyle = blue; ctx.lineWidth = 1.3 * s; ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x + 1 * s, y);
      ctx.quadraticCurveTo(x + 4.5 * s, y - 2 * s, x + 6.5 * s, y + 1.2 * s);
      ctx.stroke();
      return;
    }
    if (kind === 'well') {
      circle(x, y, 3.3 * s, null, blue, 1.5 * s);
      circle(x, y, 1.2 * s, blue, null);
      return;
    }
    if (kind === 'monument') {
      ctx.fillStyle = ink;
      ctx.fillRect(x - 4.2 * s, y + 3.3 * s, 8.4 * s, 2.2 * s);
      ctx.fillStyle = '#4a4339';
      ctx.beginPath();
      ctx.moveTo(x - 2.3 * s, y + 3.3 * s);
      ctx.lineTo(x - 1.1 * s, y - 5.4 * s);
      ctx.lineTo(x + 1.1 * s, y - 5.4 * s);
      ctx.lineTo(x + 2.3 * s, y + 3.3 * s);
      ctx.closePath(); ctx.fill();
      return;
    }
    if (kind === 'anchor') {
      const c = '#2f3d52';
      line(x, y - 5 * s, x, y + 5.2 * s, 1.5 * s, c);
      line(x - 3.6 * s, y - 3.1 * s, x + 3.6 * s, y - 3.1 * s, 1.4 * s, c);
      circle(x, y - 6.3 * s, 1.8 * s, null, c, 1.4 * s);
      ctx.strokeStyle = c; ctx.lineWidth = 1.5 * s; ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(x, y + 0.8 * s, 4.4 * s, Math.PI * 0.16, Math.PI * 0.84);
      ctx.stroke();
      line(x - 4.2 * s, y + 2.2 * s, x - 3 * s, y + 4.1 * s, 1.2 * s, c);
      line(x + 4.2 * s, y + 2.2 * s, x + 3 * s, y + 4.1 * s, 1.2 * s, c);
      return;
    }
    if (kind === 'fuel') {
      ctx.fillStyle = '#f6f0de'; ctx.strokeStyle = ink; ctx.lineWidth = 1.4 * s;
      ctx.fillRect(x - 4.2 * s, y - 4.2 * s, 6 * s, 9.4 * s);
      ctx.strokeRect(x - 4.2 * s, y - 4.2 * s, 6 * s, 9.4 * s);
      ctx.fillStyle = ink; ctx.fillRect(x - 3.2 * s, y - 6.2 * s, 4 * s, 2 * s);
      ctx.strokeStyle = ink; ctx.lineWidth = 1.3 * s;
      ctx.beginPath();
      ctx.moveTo(x + 1.8 * s, y - 2 * s);
      ctx.quadraticCurveTo(x + 5.4 * s, y - 2 * s, x + 5.4 * s, y + 1.2 * s);
      ctx.lineTo(x + 5.4 * s, y + 3.4 * s);
      ctx.stroke();
      ctx.fillStyle = ink; ctx.fillRect(x + 4.2 * s, y + 3.2 * s, 2.4 * s, 1.8 * s);
      return;
    }
    if (kind === 'grass') {
      line(x - 3.2 * s, y + 2.4 * s, x - 3.6 * s, y - 1.8 * s, 1.05 * s, green);
      line(x - 1.4 * s, y + 2.4 * s, x - 1 * s, y - 2.4 * s, 1.05 * s, green);
      line(x + 0.9 * s, y + 2.4 * s, x + 1.3 * s, y - 2 * s, 1.05 * s, green);
      line(x + 2.7 * s, y + 2.4 * s, x + 3.1 * s, y - 1.6 * s, 1.05 * s, green);
      return;
    }
    if (kind === 'orchard') {
      circle(x, y, 1.7 * s, '#f6f0de', green, 1.15 * s);
      circle(x, y, 0.8 * s, green, null);
      return;
    }
    if (kind === 'cemetery_cross') {
      const c = '#5b5347';
      line(x, y - 3.2 * s, x, y + 3.2 * s, 1.25 * s, c);
      line(x - 1.9 * s, y - 0.8 * s, x + 1.9 * s, y - 0.8 * s, 1.25 * s, c);
    }
  }

  private drawStopMarkers(ctx: CanvasRenderingContext2D): void {
    if (this.groupVisibility.stops === false) return;
    const drawSquare = (x: number, y: number, size: number, fill: string, stroke: string, alpha = 1): void => {
      ctx.globalAlpha = alpha;
      ctx.fillStyle = fill;
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.6;
      const h = size / 2;
      ctx.fillRect(Math.round(x - h), Math.round(y - h), size, size);
      ctx.strokeRect(Math.round(x - h) + 0.5, Math.round(y - h) + 0.5, size - 1, size - 1);
      ctx.globalAlpha = 1;
    };
    const drawCircle = (x: number, y: number, r: number, fill: string, stroke: string, alpha = 1): void => {
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.globalAlpha = 1;
    };
    // stop_position / bus_stop / tram_stop
    if (this.sourceVisibleByLayer('stops')) {
      for (const f of this.sources.get('stops')?.data?.features ?? []) {
        if (!f.geometry || f.geometry.type !== 'Point') continue;
        const c = f.geometry.coordinates;
        const pt = this.project([c[0], c[1]]);
        if (pt.x < -12 || pt.y < -12 || pt.x > this.width + 12 || pt.y > this.height + 12) continue;
        const props = (f.properties ?? {}) as { kind?: string; selected?: boolean; dim?: boolean; routeDim?: boolean; deleted?: boolean };
        if (props.deleted) continue;
        const alpha = props.routeDim ? 0.14 : (props.dim ? 0.4 : 1);
        if (props.selected) {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 9, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(255,212,0,0.45)';
          ctx.fill();
        }
        if (props.kind === 'stop_position') drawSquare(pt.x, pt.y, 7, '#ffffff', '#1f2937', alpha);
        else drawCircle(pt.x, pt.y, 4.3, props.kind === 'tram_stop' ? '#e0f2fe' : '#dbeafe', '#1d4ed8', alpha);
      }
    }
    // Платформы-точки
    if (this.sourceVisibleByLayer('platforms')) {
      for (const f of this.sources.get('platforms')?.data?.features ?? []) {
        if (!f.geometry || f.geometry.type !== 'Point') continue;
        const c = f.geometry.coordinates;
        const pt = this.project([c[0], c[1]]);
        if (pt.x < -12 || pt.y < -12 || pt.x > this.width + 12 || pt.y > this.height + 12) continue;
        const props = (f.properties ?? {}) as { active?: boolean; dim?: boolean; routeDim?: boolean; deleted?: boolean };
        if (props.deleted) continue;
        const alpha = props.routeDim ? 0.14 : (props.dim ? 0.4 : 1);
        if (props.active) {
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, 10, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(245,158,11,0.4)';
          ctx.fill();
        }
        drawSquare(pt.x, pt.y, 7.5, props.active ? '#fbbf24' : '#ffb45c', '#7c3a00', alpha);
      }
    }
    // Входы в метро: цветная точка с пиктограммой метро, видны только с zoom 18 (плавно к 18.5).
    const entranceAlpha = Math.max(0, Math.min(1, (this.zoom - 18) / 0.5));
    if (entranceAlpha > 0) {
      const entrances = this.sources.get('subway-entrances')?.data?.features ?? [];
      const radius = Math.max(7, Math.min(10.5, 7.5 + (this.zoom - 18) * 0.8));
      for (const f of entrances) {
        if (!f.geometry || f.geometry.type !== 'Point') continue;
        const c = f.geometry.coordinates;
        const pt = this.project([c[0], c[1]]);
        if (pt.x < -14 || pt.y < -14 || pt.x > this.width + 14 || pt.y > this.height + 14) continue;
        const props = (f.properties ?? {}) as { color?: string };
        ctx.save();
        ctx.globalAlpha = entranceAlpha * 0.95;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = props.color || '#d32f2f';
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
        if (!subwayIcon2d) subwayIcon2d = new Path2D(SUBWAY_ICON_PATH);
        const scale = radius * 0.08;
        ctx.translate(pt.x, pt.y);
        ctx.scale(scale, scale);
        ctx.translate(-12, -11.5);
        ctx.globalAlpha = entranceAlpha;
        ctx.fillStyle = '#ffffff';
        ctx.fill(subwayIcon2d, 'evenodd');
        ctx.restore();
      }
    }
    // Новые остановки/платформы (черновик)
    for (const f of this.sources.get('new-stops')?.data?.features ?? []) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      if (pt.x < -12 || pt.y < -12 || pt.x > this.width + 12 || pt.y > this.height + 12) continue;
      drawSquare(pt.x, pt.y, 8, '#e0f2fe', '#0369a1');
      ctx.fillStyle = '#0369a1';
      ctx.fillRect(Math.round(pt.x) - 1, Math.round(pt.y) - 1, 2, 2);
    }
    for (const f of this.sources.get('new-platforms')?.data?.features ?? []) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      if (pt.x < -12 || pt.y < -12 || pt.x > this.width + 12 || pt.y > this.height + 12) continue;
      drawSquare(pt.x, pt.y, 8, '#fed7aa', '#9a3412');
    }
  }

  private drawLabelText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color = '#1f2937', font = '600 11px Inter, Segoe UI, sans-serif', alpha = 1): void {
    if (!text || alpha <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = font;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(255,255,255,0.92)';
    ctx.lineWidth = 3.5;
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  private drawStopLabels(ctx: CanvasRenderingContext2D): void {
    if (this.groupVisibility.stops === false || this.zoom < 15) return;
    const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
    const overlaps = (x: number, y: number, w: number, h: number): boolean =>
      placed.some((r) => x < r.x + r.w + 5 && x + w + 5 > r.x && y < r.y + r.h + 3 && y + h + 3 > r.y);
    const drawFor = (sourceId: string, nameKey: 'name' | 'label', color: string): void => {
      if (!this.sourceVisibleByLayer(sourceId)) return;
      const feats = this.sources.get(sourceId)?.data?.features ?? [];
      for (const f of feats) {
        if (!f.geometry || f.geometry.type !== 'Point') continue;
        const c = f.geometry.coordinates;
        const pt = this.project([c[0], c[1]]);
        if (pt.x < -30 || pt.y < -30 || pt.x > this.width + 120 || pt.y > this.height + 30) continue;
        const props = (f.properties ?? {}) as { name?: string; label?: string; alt?: string; dim?: boolean; routeDim?: boolean; deleted?: boolean };
        if (props.deleted) continue;
        const text = String(props[nameKey] ?? '').trim();
        if (!text) continue;
        const alt = String(props.alt ?? '').trim();
        ctx.save();
        ctx.font = '600 11px Inter, Segoe UI, sans-serif';
        const wMain = ctx.measureText(text).width;
        ctx.font = '500 9px Inter, Segoe UI, sans-serif';
        const wAlt = alt && alt !== text ? ctx.measureText(alt).width : 0;
        ctx.restore();
        const bw = Math.max(wMain, wAlt);
        const bh = alt && alt !== text ? 22 : 12;
        const bx = pt.x + 8; const by = pt.y - 15;
        if (overlaps(bx, by, bw, bh)) continue;
        placed.push({ x: bx, y: by, w: bw, h: bh });
        this.drawLabelText(ctx, text, pt.x + 8, pt.y - 9, color, '600 11px Inter, Segoe UI, sans-serif', props.routeDim ? 0.12 : (props.dim ? 0.55 : 1));
        if (alt && alt !== text) {
          this.drawLabelText(ctx, alt, pt.x + 8, pt.y + 4, '#475569', '500 9px Inter, Segoe UI, sans-serif', props.routeDim ? 0.1 : (props.dim ? 0.45 : 0.85));
        }
      }
    };
    // Сначала новые/выбранные объекты, чтобы их подписи не терялись
    drawFor('new-stops', 'label', '#075985');
    drawFor('new-platforms', 'label', '#9a3412');
    drawFor('stops', 'name', '#0f172a');
    drawFor('platforms', 'name', '#7c2d12');
    // Входы в метро: подпись «станция · номер входа» рядом с цветной точкой (с zoom 18).
    const entranceLabelAlpha = Math.max(0, Math.min(1, (this.zoom - 18) / 0.5));
    if (entranceLabelAlpha > 0) {
      const entrances = this.sources.get('subway-entrances')?.data?.features ?? [];
      for (const f of entrances) {
        if (!f.geometry || f.geometry.type !== 'Point') continue;
        const c = f.geometry.coordinates;
        const pt = this.project([c[0], c[1]]);
        if (pt.x < -30 || pt.y < -30 || pt.x > this.width + 120 || pt.y > this.height + 30) continue;
        const props = (f.properties ?? {}) as { label?: string; name?: string };
        const text = String(props.label ?? props.name ?? '').trim();
        if (!text) continue;
        ctx.save();
        ctx.font = '600 10px Inter, Segoe UI, sans-serif';
        const w = ctx.measureText(text).width;
        ctx.restore();
        const bx = pt.x + 10;
        const by = pt.y - 8;
        if (overlaps(bx, by, w, 12)) continue;
        placed.push({ x: bx, y: by, w, h: 12 });
        this.drawLabelText(ctx, text, pt.x + 9, pt.y, '#111827', '600 10px Inter, Segoe UI, sans-serif', entranceLabelAlpha);
      }
    }
  }

  private drawRoadLabels(ctx: CanvasRenderingContext2D): void {
    const topoLabels = this.basemap === 'topo';
    if ((this.groupVisibility.roads === false && !topoLabels) || this.zoom < 14) return;
    if (!topoLabels && !this.sourceVisibleByLayer('roads')) return;
    interface LabelObb { cx: number; cy: number; hw: number; hh: number; ux: number; uy: number; vx: number; vy: number }
    const placed: LabelObb[] = [];
    const overlaps = (cx: number, cy: number, hw: number, hh: number, angle: number): boolean => {
      const ux = Math.cos(angle); const uy = Math.sin(angle);
      const vx = -uy; const vy = ux;
      for (const b of placed) {
        const dx = cx - b.cx; const dy = cy - b.cy;
        let separated = false;
        const axes = [[ux, uy], [vx, vy], [b.ux, b.uy], [b.vx, b.vy]] as const;
        for (const [ax, ay] of axes) {
          const dist = Math.abs(dx * ax + dy * ay);
          const r1 = hw * Math.abs(ux * ax + uy * ay) + hh * Math.abs(vx * ax + vy * ay);
          const r2 = b.hw * Math.abs(b.ux * ax + b.uy * ay) + b.hh * Math.abs(b.vx * ax + b.vy * ay);
          if (dist > r1 + r2 + 4) { separated = true; break; }
        }
        if (!separated) return true;
      }
      return false;
    };
    const feats = this.sources.get('roads')?.data?.features ?? [];
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let drawn = 0;
    for (const f of feats) {
      if (!f.geometry || f.geometry.type !== 'LineString') continue;
      const props = (f.properties ?? {}) as { name?: string; class?: string };
      const name = String(props.name ?? '').trim();
      if (!name) continue;
      const service = props.class === 'service';
      if (service && this.zoom < 16) continue;
      const coords = f.geometry.coordinates;
      if (coords.length < 2) continue;
      // Подпись всегда вдоль линии: берём центральный сегмент и его экранный угол.
      let segIndex = Math.min(coords.length - 2, Math.floor((coords.length - 1) / 2));
      let p0 = this.project([coords[segIndex][0], coords[segIndex][1]]);
      let p1 = this.project([coords[segIndex + 1][0], coords[segIndex + 1][1]]);
      let segLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      // Если центральный сегмент слишком короткий на экране — ищем соседний подлиннее.
      if (segLen < 2) {
        let bestLen = segLen;
        for (let step = 1; step < Math.min(6, coords.length - 1); step++) {
          for (const idx of [segIndex - step, segIndex + step]) {
            if (idx < 0 || idx >= coords.length - 1) continue;
            const a = this.project([coords[idx][0], coords[idx][1]]);
            const b = this.project([coords[idx + 1][0], coords[idx + 1][1]]);
            const len = Math.hypot(b.x - a.x, b.y - a.y);
            if (len > bestLen) { bestLen = len; segIndex = idx; p0 = a; p1 = b; segLen = len; }
          }
          if (bestLen >= 2) break;
        }
      }
      if (segLen < 1.5) continue;
      const mx = (p0.x + p1.x) / 2;
      const my = (p0.y + p1.y) / 2;
      if (mx < -40 || my < -30 || mx > this.width + 40 || my > this.height + 30) continue;
      let angle = Math.atan2(p1.y - p0.y, p1.x - p0.x);
      // Текст должен читаться слева направо, не вверх ногами.
      if (angle > Math.PI / 2) angle -= Math.PI;
      else if (angle < -Math.PI / 2) angle += Math.PI;
      const low = service || props.class === 'residential' || props.class === 'living_street' || props.class === 'unclassified';
      const font = topoLabels
        ? (low ? 'italic 600 10px Georgia, "Times New Roman", serif' : 'italic 700 10.5px Georgia, "Times New Roman", serif')
        : (low ? '600 10px Inter, Segoe UI, sans-serif' : '700 10.5px Inter, Segoe UI, sans-serif');
      ctx.font = font;
      const tw = ctx.measureText(name).width;
      if (mx < tw * 0.25 || mx > this.width - tw * 0.25 || my < 12 || my > this.height - 12) continue;
      const hw = tw / 2 + 2; const hh = 6.5;
      if (overlaps(mx, my, hw, hh, angle)) continue;
      const ux = Math.cos(angle); const uy = Math.sin(angle);
      placed.push({ cx: mx, cy: my, hw, hh, ux, uy, vx: -uy, vy: ux });
      ctx.save();
      ctx.translate(mx, my);
      ctx.rotate(angle);
      ctx.font = font;
      ctx.lineJoin = 'round';
      const darkWideLabels = !topoLabels && this.wideRoads;
      ctx.strokeStyle = topoLabels ? 'rgba(251,244,223,0.95)' : darkWideLabels ? 'rgba(17,21,28,0.95)' : 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 3.3;
      ctx.strokeText(name, 0, 0.5);
      ctx.fillStyle = topoLabels ? '#3f2f1e' : darkWideLabels ? '#f2f4f8' : '#334155';
      ctx.fillText(name, 0, 0.5);
      ctx.restore();
      if (++drawn >= 80) break;
    }
    ctx.restore();
    // Стрелки одностороннего движения
    if (this.zoom >= 16.5 && this.sourceVisibleByLayer('road-oneway-arrows')) {
      const arrows = this.sources.get('road-oneway-arrows')?.data?.features ?? [];
      ctx.save();
      for (const f of arrows) {
        if (!f.geometry || f.geometry.type !== 'Point') continue;
        const c = f.geometry.coordinates;
        const pt = this.project([c[0], c[1]]);
        if (pt.x < 0 || pt.y < 0 || pt.x > this.width || pt.y > this.height) continue;
        const angle = ((Number((f.properties as { bearing?: number } | null)?.bearing ?? 0) - this.bearing) * Math.PI) / 180;
        ctx.save();
        ctx.translate(pt.x, pt.y);
        ctx.rotate(angle);
        ctx.strokeStyle = 'rgba(51,65,85,0.78)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        // Стрелка указывает ВВЕРХ до поворота на bearing (как иконка MapLibre).
        ctx.moveTo(0, 4);
        ctx.lineTo(0, -4);
        ctx.moveTo(-3, -1);
        ctx.lineTo(0, -4);
        ctx.lineTo(3, -1);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }
  }

  private drawAddresses(ctx: CanvasRenderingContext2D): void {
    const topoLabels = this.basemap === 'topo';
    const visible = this.groupVisibility.addresses !== false || topoLabels;
    if (!visible || this.zoom < 17.6) return;
    if (!topoLabels && !this.sourceVisibleByLayer('addresses')) return;
    const feats = this.sources.get('addresses')?.data?.features ?? [];
    ctx.save();
    ctx.font = topoLabels ? 'italic 600 10px Georgia, "Times New Roman", serif' : '600 9px Inter, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let drawn = 0;
    for (const f of feats) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      if (pt.x < 8 || pt.y < 8 || pt.x > this.width - 8 || pt.y > this.height - 8) continue;
      const props = (f.properties ?? {}) as { housenumber?: string };
      const num = String(props.housenumber ?? '').trim();
      if (!num) continue;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = topoLabels ? 'rgba(251,244,223,0.9)' : 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 2.6;
      ctx.strokeText(num, pt.x, pt.y);
      ctx.fillStyle = topoLabels ? '#4a3a2a' : '#475569';
      ctx.fillText(num, pt.x, pt.y);
      if (++drawn >= 120) break;
    }
    ctx.restore();
  }

  private drawRouteLabels(ctx: CanvasRenderingContext2D): void {
    if (this.groupVisibility.routes === false || this.zoom < 12.5) return;
    if (!this.sourceVisibleByLayer('route-labels')) return;
    const feats = this.sources.get('route-labels')?.data?.features ?? [];
    const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
    const overlaps = (x: number, y: number, w: number, h: number): boolean =>
      placed.some((r) => x < r.x + r.w + 4 && x + w + 4 > r.x && y < r.y + r.h + 3 && y + h + 3 > r.y);
    ctx.save();
    ctx.font = '700 11px Inter, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    let drawn = 0;
    for (const f of feats) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      if (pt.x < 20 || pt.y < 14 || pt.x > this.width - 20 || pt.y > this.height - 14) continue;
      const props = (f.properties ?? {}) as { label?: string; color?: string };
      const label = String(props.label ?? '').trim();
      if (!label) continue;
      const color = String(props.color ?? '#2563eb');
      const tw = ctx.measureText(label).width;
      const bw = tw + 10;
      const bh = 16;
      const rx = Math.round(pt.x - bw / 2);
      const ry = Math.round(pt.y - bh / 2);
      if (overlaps(rx, ry, bw, bh)) continue;
      placed.push({ x: rx, y: ry, w: bw, h: bh });
      ctx.fillStyle = 'rgba(255,255,255,0.94)';
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      if (typeof (ctx as CanvasRenderingContext2D & { roundRect?: unknown }).roundRect === 'function') {
        (ctx as unknown as { roundRect(x: number, y: number, w: number, h: number, r: number): void }).roundRect(rx, ry, bw, bh, 5);
      } else {
        ctx.rect(rx, ry, bw, bh);
      }
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.fillText(label, pt.x, pt.y + 0.5);
      if (++drawn >= 90) break;
    }
    ctx.restore();
  }

  private drawPointSourceMarkers(ctx: CanvasRenderingContext2D): void {
    // Активная остановка/платформа под курсором
    for (const f of this.sources.get('active-stop')?.data?.features ?? []) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      const kind = String((f.properties as { kind?: string } | null)?.kind ?? 'stop');
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 10, 0, Math.PI * 2);
      ctx.fillStyle = kind === 'platform' ? 'rgba(34,197,94,0.35)' : 'rgba(255,212,0,0.4)';
      ctx.fill();
      ctx.strokeStyle = kind === 'platform' ? '#16a34a' : '#b45309';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    // Старт маршрута
    for (const f of this.sources.get('start')?.data?.features ?? []) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
      ctx.fillStyle = '#22c55e';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.stroke();
      const label = String((f.properties as { label?: string } | null)?.label ?? '');
      if (label) this.drawLabelText(ctx, label, pt.x + 10, pt.y - 10, '#166534', '700 11px Inter, Segoe UI, sans-serif');
    }
    // Стрелки развилки
    for (const f of this.sources.get('junction-arrows')?.data?.features ?? []) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      const label = String((f.properties as { label?: string } | null)?.label ?? '');
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 12, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,244,170,0.97)';
      ctx.fill();
      ctx.strokeStyle = '#111827';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.font = '700 10px Inter, Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#111827';
      ctx.fillText(label, pt.x, pt.y + 0.5);
    }
  }

  private drawRoadVertices(ctx: CanvasRenderingContext2D): void {
    if (!this.roadVerticesVisible || this.zoom < 13) return;
    const feats = this.sources.get('road-vertices')?.data?.features ?? [];
    for (const f of feats) {
      if (!f.geometry || f.geometry.type !== 'Point') continue;
      const c = f.geometry.coordinates;
      const pt = this.project([c[0], c[1]]);
      if (pt.x < -5 || pt.y < -5 || pt.x > this.width + 5 || pt.y > this.height + 5) continue;
      const legacy = Number((f.properties as { legacy?: number } | null)?.legacy ?? 0);
      ctx.fillStyle = legacy ? '#ff9a3d' : '#ffffff';
      ctx.strokeStyle = legacy ? '#7c3a00' : '#334155';
      ctx.lineWidth = 1;
      ctx.fillRect(Math.round(pt.x) - 2.5, Math.round(pt.y) - 2.5, 5, 5);
      ctx.strokeRect(Math.round(pt.x) - 2, Math.round(pt.y) - 2, 4, 4);
    }
  }
}