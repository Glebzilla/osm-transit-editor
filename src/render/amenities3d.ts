import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import type { LonLat, OsmData } from '../osm/types';
import { wayCoords } from '../osm/types';

/**
 * 3D-объекты обустройства остановок (платформ): навес, скамейка, мусорка,
 * табло и фонарь. Строятся по тегам платформы (shelter, bench, bin, lit,
 * departures_board/departure_board). Объекты яркие, увеличенные и развёрнуты
 * лицом к ближайшей дороге. Перед ними стоят 1–3 человечка-палочки (как
 * водитель в 3D-автобусе), но в ярких цветах; они статичны.
 */

const ORIGIN: [number, number] = [49.105, 55.774];
const MIN_ZOOM = 16.0;
/** Увеличение моделей, чтобы их было видно на карте. */
const SCALE = 2.4;

export interface AmenityPlatform {
  key: string;
  lon: number;
  lat: number;
  tags: Record<string, string>;
  /** Парная stop_position из stop_area (для поворота 3D-объектов к ней). */
  pairedStop?: { lon: number; lat: number };
}

const AMENITY_KEYS = ['shelter', 'bench', 'bin', 'lit', 'departures_board', 'departure_board', 'tactile_paving'];

type TactileKind = 'yes' | 'contrasted' | 'partial' | 'incorrect' | 'primitive';

/** Вид тактильной плитки по tactile_paving (OSM Wiki): правильная, частичная, неправильная и особые виды. */
export function tactilePavingKind(tags: Record<string, string>): TactileKind | null {
  const raw = (tags.tactile_paving ?? '').trim().toLowerCase();
  if (!raw || raw === 'no' || raw === 'none' || raw === 'unknown') return null;
  if (raw === 'partial' || raw === 'half' || raw.includes(';')) return 'partial';
  if (raw === 'incorrect' || raw === 'wrong' || raw === 'bad' || raw === 'limited') return 'incorrect';
  if (raw === 'contrasted' || raw === 'contrast') return 'contrasted';
  if (raw === 'primitive') return 'primitive';
  return 'yes';
}

/** Яркие палитры человечков-палочек перед платформой. */
const PEOPLE_PALETTES = [
  { torso: 0xff3d81, limbs: 0xff8c1a, cap: 0xffe14d },
  { torso: 0x00d9ff, limbs: 0x2979ff, cap: 0xff4fd8 },
  { torso: 0x7cff3a, limbs: 0x00c2a8, cap: 0xffb300 },
  { torso: 0xffd21f, limbs: 0xff6d00, cap: 0x8a4dff },
  { torso: 0xc44dff, limbs: 0x4d7cff, cap: 0x00e5a0 },
  { torso: 0xff5a36, limbs: 0xffe14d, cap: 0x00c8ff },
  { torso: 0x00e676, limbs: 0xff3d81, cap: 0xffd21f },
];

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function hasAmenity(tags: Record<string, string>): boolean {
  if (tags.shelter === 'yes' || tags.shelter === 'shelter' || tags.amenity === 'shelter') return true;
  if (tags.bench === 'yes') return true;
  if (tags.bin === 'yes' || tags.waste_basket === 'yes') return true;
  if (tags.lit === 'yes') return true;
  if (tags.departures_board && tags.departures_board !== 'no') return true;
  if (tags.departure_board && tags.departure_board !== 'no') return true;
  if (tactilePavingKind(tags)) return true;
  return false;
}

function boardValue(tags: Record<string, string>): string {
  const raw = (tags.departures_board || tags.departure_board || '').trim().toLowerCase();
  if (!raw || raw === 'no') return '';
  return raw;
}

type BoardKind = 'realtime' | 'delay' | 'timetable' | 'generic';

function boardKind(value: string): BoardKind {
  const v = value.trim().toLowerCase();
  if (v === 'realtime' || v === 'real-time' || v === 'live') return 'realtime';
  if (v === 'delay' || v === 'delays') return 'delay';
  if (v === 'timetable' || v === 'schedule') return 'timetable';
  return 'generic';
}

function collectRoadSegments(data: OsmData): Array<{ a: LonLat; b: LonLat }> {
  const segments: Array<{ a: LonLat; b: LonLat }> = [];
  const ROAD = new Set([
    'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified',
    'residential', 'living_street', 'service', 'busway', 'bus_guideway',
    'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
  ]);
  const RAIL = new Set(['tram', 'light_rail', 'subway', 'rail', 'narrow_gauge']);
  for (const way of data.ways.values()) {
    const highway = way.tags.highway ?? '';
    const railway = way.tags.railway ?? '';
    if (!ROAD.has(highway) && !RAIL.has(railway)) continue;
    const coords = wayCoords(way, data);
    for (let i = 1; i < coords.length; i++) {
      const a = coords[i - 1];
      const b = coords[i];
      if (a[0] === b[0] && a[1] === b[1]) continue;
      segments.push({ a, b });
    }
  }
  return segments;
}

/** Вектор от платформы к ближайшей точке дороги (в локальных метрах: X восток, Z север). */
function towardRoad(platform: AmenityPlatform, segments: Array<{ a: LonLat; b: LonLat }>): { dx: number; dz: number } {
  const lat = platform.lat;
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  let bestDist = Infinity;
  let bestX = 0;
  let bestZ = 1;
  for (const seg of segments) {
    const ax = (seg.a[0] - platform.lon) * kx;
    const ay = (seg.a[1] - platform.lat) * ky;
    const bx = (seg.b[0] - platform.lon) * kx;
    const by = (seg.b[1] - platform.lat) * ky;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    if (len2 < 1e-9) continue;
    let t = -(ax * dx + ay * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const px = ax + t * dx;
    const py = ay + t * dy;
    const d = px * px + py * py;
    if (d < bestDist) {
      bestDist = d;
      bestX = px;
      bestZ = py;
    }
  }
  const len = Math.hypot(bestX, bestZ);
  if (!Number.isFinite(bestDist) || len < 0.01) return { dx: 0, dz: 1 };
  return { dx: bestX / len, dz: bestZ / len };
}

export class StopAmenities3DLayer implements CustomLayerInterface {
  readonly id = 'stop-amenities-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private root = new THREE.Group();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private models: Array<{ outer: THREE.Group; model: THREE.Group; merc: MercatorCoordinate; unit: number }> = [];
  /** Люди на остановках: лёгкое покачивание из стороны в сторону (работает и на паузе). */
  private swaying: Array<{ body: THREE.Group; phase: number; speed: number; amp: number }> = [];
  private swayRaf = 0;
  private lastSwayRepaint = 0;
  /** Вид «За рулём»: реальный масштаб (1:1) вместо увеличенного для обзорной карты. */
  private realScale = false;
  private signature: string | null = null;
  private visible = true;

  private unitBox = new THREE.BoxGeometry(1, 1, 1);
  private unitCyl = new THREE.CylinderGeometry(1, 1, 1, 14);
  private unitSphere = new THREE.SphereGeometry(1, 14, 10);
  /** Верхняя полусфера для волос/кепки — без почти совпадающей с головой сферы (иначе z-fighting). */
  private unitHemi = new THREE.SphereGeometry(1, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2);
  private mats = new Map<string, THREE.Material>();

  constructor() {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    this.scene.add(this.root);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x4a586e, 1.5));
    const sun = new THREE.DirectionalLight(0xffffff, 0.85);
    sun.position.set(0.4, -0.5, 1.0);
    this.scene.add(sun);
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    map.on('resize', this.resize);
    if (this.visible) this.ensureSwayLoop();
  }

  onRemove(): void {
    if (this.swayRaf) { cancelAnimationFrame(this.swayRaf); this.swayRaf = 0; }
    this.map?.off('resize', this.resize);
    this.root.clear();
    this.models = [];
    this.swaying = [];
    this.unitBox.dispose();
    this.unitCyl.dispose();
    this.unitSphere.dispose();
    this.unitHemi.dispose();
    for (const mat of this.mats.values()) mat.dispose();
    this.mats.clear();
    this.signature = null;
    this.renderer?.dispose();
  }

  setVisible(on: boolean): void {
    if (this.visible === on) return;
    this.visible = on;
    if (on) this.ensureSwayLoop();
    else if (this.swayRaf) { cancelAnimationFrame(this.swayRaf); this.swayRaf = 0; }
    this.map?.triggerRepaint();
  }

  private swayTick = (now: number): void => {
    this.swayRaf = 0;
    if (!this.visible || !this.map || this.swaying.length === 0) return;
    const t = now / 1000;
    for (const item of this.swaying) {
      item.body.rotation.z = Math.sin(t * item.speed + item.phase) * item.amp;
    }
    // Перерисовываем карту ~30 раз в секунду, чтобы покачивание было плавным, но не грузило ПК.
    if (now - this.lastSwayRepaint >= 28) {
      this.lastSwayRepaint = now;
      this.map.triggerRepaint();
    }
    this.swayRaf = requestAnimationFrame(this.swayTick);
  };

  private ensureSwayLoop(): void {
    if (this.swayRaf || !this.visible || !this.map || this.swaying.length === 0) return;
    this.swayRaf = requestAnimationFrame(this.swayTick);
  }

  /** Реальные размеры обстановки остановок в виде из кабины (без обзорного множителя SCALE). */
  setDriverRealScale(on: boolean): void {
    if (this.realScale === on) return;
    this.realScale = on;
    this.applyModelScale();
    this.map?.triggerRepaint();
  }

  private applyModelScale(): void {
    const factor = this.realScale ? 1 : SCALE;
    for (const item of this.models) item.model.scale.setScalar(item.unit * factor);
  }

  /** Пересобрать 3D-объекты, если изменились платформы или их теги. */
  setData(data: OsmData, platforms: AmenityPlatform[]): void {
    // Люди должны быть на каждой платформе, даже если навес/скамейка/свет не размечены:
    // обустройство строится по тегам, а человечки — всегда.
    const active = platforms;
    const sig = active.map((p) =>
      p.key + '@' + p.lon.toFixed(6) + ',' + p.lat.toFixed(6) + ':'
      + AMENITY_KEYS.map((k) => k + '=' + (p.tags[k] ?? '')).join(',')
      + (p.pairedStop ? '~' + p.pairedStop.lon.toFixed(6) + ',' + p.pairedStop.lat.toFixed(6) : '~')
    ).join(';') + '|' + data.ways.size + ':' + data.nodes.size;
    if (sig === this.signature) { this.ensureSwayLoop(); return; }
    this.signature = sig;
    this.root.clear();
    this.models = [];
    this.swaying = [];
    if (active.length === 0) {
      if (this.swayRaf) { cancelAnimationFrame(this.swayRaf); this.swayRaf = 0; }
      this.map?.triggerRepaint();
      return;
    }
    const segments = collectRoadSegments(data);
    for (const platform of active) this.buildPlatform(platform, segments);
    this.ensureSwayLoop();
    this.map?.triggerRepaint();
  }

  private resize = (): void => {
    this.map?.triggerRepaint();
  };

  private lambert(color: number, opacity = 1): THREE.Material {
    const key = 'l:' + color + ':' + opacity;
    let mat = this.mats.get(key);
    if (!mat) {
      mat = new THREE.MeshLambertMaterial({
        color,
        emissive: new THREE.Color(color).multiplyScalar(0.22),
        transparent: opacity < 1,
        opacity,
        depthWrite: opacity >= 1,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      this.mats.set(key, mat);
    }
    return mat;
  }

  private glow(color: number, opacity = 1): THREE.Material {
    const key = 'g:' + color + ':' + opacity;
    let mat = this.mats.get(key);
    if (!mat) {
      mat = new THREE.MeshBasicMaterial({
        color,
        transparent: opacity < 1,
        opacity,
        depthWrite: opacity >= 1,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      this.mats.set(key, mat);
    }
    return mat;
  }

  private box(parent: THREE.Object3D, w: number, h: number, d: number, x: number, y: number, z: number, mat: THREE.Material): void {
    const mesh = new THREE.Mesh(this.unitBox, mat);
    mesh.scale.set(w, h, d);
    mesh.position.set(x, y, z);
    parent.add(mesh);
  }

  private cyl(parent: THREE.Object3D, radius: number, height: number, x: number, y: number, z: number, mat: THREE.Material, radiusTop = radius): void {
    const mesh = new THREE.Mesh(this.unitCyl, mat);
    mesh.scale.set(radius, height, radius);
    // unitCyl с радиусами 1/1; для конуса можно scale; оставляем цилиндр
    void radiusTop;
    mesh.position.set(x, y, z);
    parent.add(mesh);
  }

  private sphere(parent: THREE.Object3D, radius: number, x: number, y: number, z: number, mat: THREE.Material): void {
    const mesh = new THREE.Mesh(this.unitSphere, mat);
    mesh.scale.setScalar(radius);
    mesh.position.set(x, y, z);
    parent.add(mesh);
  }

  /** Верхняя полусфера (волосы/кепка) — сидит поверх головы, не создавая z-fighting. */
  private hemi(parent: THREE.Object3D, radius: number, x: number, y: number, z: number, mat: THREE.Material, stretchZ = 1): void {
    const mesh = new THREE.Mesh(this.unitHemi, mat);
    mesh.scale.set(radius, radius, radius * stretchZ);
    mesh.position.set(x, y, z);
    parent.add(mesh);
  }

  /** Палочка-цилиндр между двумя точками (руки, ноги, туловище человечка). */
  private rod(
    parent: THREE.Object3D,
    a: [number, number, number],
    b: [number, number, number],
    radius: number,
    mat: THREE.Material,
  ): void {
    const va = new THREE.Vector3(a[0], a[1], a[2]);
    const vb = new THREE.Vector3(b[0], b[1], b[2]);
    const dir = new THREE.Vector3().subVectors(vb, va);
    const len = Math.max(0.01, dir.length());
    const mesh = new THREE.Mesh(this.unitCyl, mat);
    mesh.position.copy(va).addScaledVector(dir, 0.5);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    mesh.scale.set(radius, len, radius);
    parent.add(mesh);
  }

  /** Статичный человечек-палочка, похожий на водителя из 3D-автобуса, но яркий. */
  private addStickPerson(
    local: THREE.Group,
    x: number,
    z: number,
    yaw: number,
    scale: number,
    palette: { torso: number; limbs: number; cap: number },
    girl = false,
  ): void {
    const person = new THREE.Group();
    person.position.set(x, 0, z);
    person.rotation.y = yaw;
    // Внутренняя группа «тело» — её и наклоняем при покачивании, чтобы не ломать поворот yaw.
    const body = new THREE.Group();
    body.scale.setScalar(scale);
    person.add(body);
    const torso = this.lambert(palette.torso);
    const limbs = this.lambert(palette.limbs);
    const cap = this.lambert(palette.cap);
    const skin = this.lambert(0xffd2b0);
    const hipY = 0.92;
    for (const side of [-1, 1]) {
      const hx = side * 0.075;
      this.rod(body, [hx, hipY, 0], [hx, 0.02, 0], 0.037, limbs);
      this.rod(body, [hx, 0.02, -0.01], [hx, 0.02, 0.15], 0.032, limbs);
    }
    this.rod(body, [0, hipY, 0], [0, 1.46, 0], 0.052, torso);
    this.rod(body, [0, 1.46, 0], [0, 1.56, 0], 0.03, limbs);
    for (const side of [-1, 1]) {
      const shoulder: [number, number, number] = [side * 0.09, 1.38, 0];
      const hand: [number, number, number] = [side * 0.17, 0.88, 0.04];
      this.rod(body, shoulder, hand, 0.035, torso);
      this.sphere(body, 0.045, hand[0], hand[1], hand[2], skin);
    }
    this.sphere(body, 0.12, 0, 1.68, 0, skin);
    // Маленькие глаза, чтобы голова читалась как лицо, а не как «сломанный» шар.
    for (const side of [-1, 1]) {
      this.sphere(body, 0.017, side * 0.04, 1.705, 0.105, this.lambert(0x222833));
    }
    if (girl) {
      // У девочки — аккуратная шапочка-полусфера, два хвостика в стороны и юбка-диск.
      this.hemi(body, 0.128, 0, 1.69, -0.012, cap, 1.06);
      for (const side of [-1, 1]) {
        const base: [number, number, number] = [side * 0.115, 1.74, -0.02];
        const tip: [number, number, number] = [side * 0.30, 1.78, -0.025];
        this.rod(body, base, tip, 0.026, cap);
        this.sphere(body, 0.064, tip[0], tip[1], tip[2], cap);
      }
      this.cyl(body, 0.26, 0.055, 0, 0.88, 0, cap);
    } else {
      // Кепка: полусфера-купол и козырёк вперёд, без пересечения с лицом.
      this.hemi(body, 0.13, 0, 1.69, -0.01, cap, 1.03);
      this.box(body, 0.22, 0.035, 0.14, 0, 1.72, 0.15, cap);
    }
    // Детерминированные фаза/скорость/амплитуда покачивания для каждого человека.
    const seed = Math.abs(Math.sin(x * 12.9898 + z * 78.233 + yaw * 37.719) * 43758.5453);
    const frac = seed - Math.floor(seed);
    const phase = frac * Math.PI * 2;
    const speed = 1.15 + frac * 0.8;
    const amp = 0.035 + (((seed * 7.31) % 1)) * 0.03;
    body.rotation.z = Math.sin(phase) * amp;
    this.swaying.push({ body, phase, speed, amp });
    local.add(person);
  }

  private buildPlatform(platform: AmenityPlatform, segments: Array<{ a: LonLat; b: LonLat }>): void {
    const merc = MercatorCoordinate.fromLngLat([platform.lon, platform.lat], 0);
    const unit = merc.meterInMercatorCoordinateUnits();
    const outer = new THREE.Group();
    outer.position.set(merc.x - this.origin.x, merc.y - this.origin.y, 0);
    const model = new THREE.Group();
    model.rotation.x = Math.PI / 2;
    model.scale.setScalar(unit * (this.realScale ? 1 : SCALE));
    outer.add(model);
    const local = new THREE.Group();
    // По умолчанию — к своей парной stop_position; если пары нет или она неоднозначна,
    // collectAmenityPlatforms не передаёт pairedStop, и модель смотрит к ближайшей дороге.
    let vec = towardRoad(platform, segments);
    if (platform.pairedStop) {
      const kx = 111320 * Math.cos((platform.lat * Math.PI) / 180);
      const ky = 110540;
      const dx = (platform.pairedStop.lon - platform.lon) * kx;
      const dz = (platform.pairedStop.lat - platform.lat) * ky;
      const len = Math.hypot(dx, dz);
      if (len > 0.05) vec = { dx: dx / len, dz: dz / len };
    }
    // Локальный +Z смотрит на парную остановку или на дорогу.
    local.rotation.y = Math.atan2(vec.dx, vec.dz);
    model.add(local);
    const tags = platform.tags;
    /** Передняя кромка объектов по локальному +Z: человечки встанут чуть впереди неё. */
    let frontZ = 0.45;

    // Навес — ярко-синий, открытой стороной к дороге (+Z), задняя стенка от дороги.
    if (tags.shelter === 'yes' || tags.shelter === 'shelter' || tags.amenity === 'shelter') {
      const g = new THREE.Group();
      g.position.set(0, 0, -1.95);
      local.add(g);
      const blue = this.lambert(0x1c9bff);
      const glass = this.lambert(0x8fe4ff, 0.38);
      // крыша и козырёк к дороге
      this.box(g, 4.9, 0.18, 2.5, 0, 3.12, 0.1, blue);
      this.box(g, 4.9, 0.10, 0.35, 0, 3.0, 1.35, this.lambert(0x63c7ff));
      // задняя и боковые стенки
      this.box(g, 4.5, 2.25, 0.07, 0, 1.72, -1.12, glass);
      this.box(g, 0.07, 2.25, 2.15, -2.22, 1.72, -0.05, glass);
      this.box(g, 0.07, 2.25, 2.15, 2.22, 1.72, -0.05, glass);
      // стойки
      for (const sx of [-1, 1]) {
        for (const sz of [-1.12, 1.05]) {
          this.box(g, 0.16, 3.15, 0.16, sx * 2.25, 1.57, sz, blue);
        }
      }
      // верхняя обвязка
      this.box(g, 4.7, 0.14, 0.14, 0, 2.85, -1.12, blue);
      this.box(g, 4.7, 0.14, 0.14, 0, 2.85, 1.05, blue);
      frontZ = Math.max(frontZ, -0.42);
    }

    // Скамейка — ярко-жёлтая, сиденьем и спинкой к дороге.
    if (tags.bench === 'yes') {
      const g = new THREE.Group();
      g.position.set(0, 0, -0.75);
      local.add(g);
      const yellow = this.lambert(0xffd21f);
      this.box(g, 3.1, 0.18, 0.78, 0, 0.68, 0.02, yellow);
      this.box(g, 3.1, 0.72, 0.15, 0, 1.28, -0.37, yellow);
      this.box(g, 0.18, 0.62, 0.62, -1.15, 0.31, -0.02, yellow);
      this.box(g, 0.18, 0.62, 0.62, 1.15, 0.31, -0.02, yellow);
      frontZ = Math.max(frontZ, -0.34);
    }

    // Мусорка — зелёный прямоугольный бак с открытым верхом на двух чёрных ножках-опорах.
    if (tags.bin === 'yes' || tags.waste_basket === 'yes') {
      const g = new THREE.Group();
      g.position.set(2.95, 0, 0.15);
      local.add(g);
      const green = this.lambert(0x22b563);
      const greenDark = this.lambert(0x0e7a43);
      const greenRim = this.lambert(0x2bd27a);
      const black = this.lambert(0x23262b);
      // Корпус: открытый сверху бак (ширина 0.72, глубина 0.62, высота 1.0).
      const w = 0.72;
      const d = 0.62;
      const h = 1.0;
      const bottomY = 0.42;
      const wall = 0.055;
      // дно и внутреннее тёмное дно
      this.box(g, w, wall, d, 0, bottomY + wall / 2, 0, green);
      this.box(g, w - wall * 2, 0.02, d - wall * 2, 0, bottomY + wall + 0.01, 0, greenDark);
      // четыре стенки (передняя/задняя/боковые), верх открыт
      this.box(g, w, h, wall, 0, bottomY + h / 2, d / 2 - wall / 2, green);
      this.box(g, w, h, wall, 0, bottomY + h / 2, -d / 2 + wall / 2, green);
      this.box(g, wall, h, d - wall * 2, w / 2 - wall / 2, bottomY + h / 2, 0, green);
      this.box(g, wall, h, d - wall * 2, -w / 2 + wall / 2, bottomY + h / 2, 0, green);
      // внутренние стенки чуть темнее, чтобы верх читался как открытый бак
      this.box(g, w - wall * 2, h - 0.08, 0.015, 0, bottomY + h / 2, d / 2 - wall - 0.008, greenDark);
      this.box(g, w - wall * 2, h - 0.08, 0.015, 0, bottomY + h / 2, -d / 2 + wall + 0.008, greenDark);
      this.box(g, 0.015, h - 0.08, d - wall * 2, w / 2 - wall - 0.008, bottomY + h / 2, 0, greenDark);
      this.box(g, 0.015, h - 0.08, d - wall * 2, -w / 2 + wall + 0.008, bottomY + h / 2, 0, greenDark);
      // верхний ободок
      const rim = 0.05;
      this.box(g, w + rim * 2, 0.055, rim, 0, bottomY + h + 0.027, d / 2 + rim / 2, greenRim);
      this.box(g, w + rim * 2, 0.055, rim, 0, bottomY + h + 0.027, -d / 2 - rim / 2, greenRim);
      this.box(g, rim, 0.055, d + rim * 2, w / 2 + rim / 2, bottomY + h + 0.027, 0, greenRim);
      this.box(g, rim, 0.055, d + rim * 2, -w / 2 - rim / 2, bottomY + h + 0.027, 0, greenRim);
      // Две чёрные опоры по бокам: вертикальная стойка + Т-образная ножка на земле.
      for (const side of [-1, 1]) {
        const px = side * (w / 2 + 0.055);
        this.box(g, 0.075, 0.86, 0.075, px, 0.47, -0.05, black);
        this.box(g, 0.085, 0.065, d + 0.32, px, 0.045, 0, black);
        // крепление стойки к боку бака
        this.box(g, 0.09, 0.08, 0.13, px - side * 0.025, 0.94, -0.05, black);
      }
      frontZ = Math.max(frontZ, 0.64);
    }

    // Табло — фиолетовая стойка; экран рисуется с обеих сторон (двустороннее).
    // Электронные (realtime/delay) — чёрный фон с цветными LED-строками.
    // Расписание (timetable и старое yes/другое) — светлое табло с сеткой.
    // Все табло повёрнуты на 90° вокруг стойки лицом к людям на платформе и двусторонние.
    const board = boardValue(tags);
    if (board) {
      const kind = boardKind(board);
      const g = new THREE.Group();
      g.position.set(-3.0, 0, 0.3);
      // Люди на платформе стоят правее (к центру остановки, локальный +X), поэтому
      // все табло разворачиваем на 90° вокруг стойки к ним лицом (плоскость табло
      // становится вдоль платформы, экран — к людям; он двусторонний).
      g.rotation.y = Math.PI / 2;
      local.add(g);
      const purple = this.lambert(0xb36bff);
      this.box(g, 0.18, 2.9, 0.18, 0, 1.45, 0, purple);
      this.box(g, 1.75, 1.0, 0.2, 0, 3.15, 0, purple);
      const screenZ = 0.13;
      const rowZ = 0.14;
      const faceZ = 0.15;
      for (const side of [1, -1]) {
        const sz = side * screenZ;
        const rz = side * rowZ;
        const fz = side * faceZ;
        if (kind === 'realtime') {
          // «Реальное время»: чёрный экран, цветные LED-строки и красный LIVE-огонёк.
          this.box(g, 1.48, 0.76, 0.05, 0, 3.15, sz, this.lambert(0x05070a));
          this.box(g, 0.88, 0.11, 0.07, -0.20, 3.36, rz, this.glow(0x35ff7a));
          this.box(g, 1.02, 0.10, 0.07, -0.13, 3.15, rz, this.glow(0xffe14d));
          this.box(g, 0.72, 0.09, 0.07, -0.28, 2.95, rz, this.glow(0x4dd8ff));
          this.box(g, 0.16, 0.16, 0.09, 0.56, 3.36, fz, this.glow(0xff3b30));
        } else if (kind === 'delay') {
          // «Задержки»: чёрный экран с оранжевой, красной и жёлтой строками.
          this.box(g, 1.48, 0.76, 0.05, 0, 3.15, sz, this.lambert(0x05070a));
          this.box(g, 1.04, 0.12, 0.07, -0.14, 3.36, rz, this.glow(0xffa53d));
          this.box(g, 0.90, 0.10, 0.07, -0.21, 3.15, rz, this.glow(0xff5a4d));
          this.box(g, 0.66, 0.09, 0.07, -0.33, 2.95, rz, this.glow(0xffe14d));
          this.box(g, 0.16, 0.24, 0.09, 0.56, 3.04, fz, this.glow(0xff3b30));
        } else if (kind === 'timetable') {
          // «Расписание»: светлое табло с синей сеткой строк/колонок.
          this.box(g, 1.48, 0.76, 0.05, 0, 3.15, sz, this.glow(0xcfe8ff));
          this.box(g, 1.34, 0.12, 0.07, 0, 3.42, rz, this.glow(0x1d5fd0));
          for (let row = 0; row < 3; row++) {
            this.box(g, 1.24, 0.055, 0.07, 0, 3.22 - row * 0.16, rz, this.glow(0x1d5fd0));
          }
          this.box(g, 0.06, 0.54, 0.07, -0.28, 3.12, fz, this.glow(0x1d5fd0));
          this.box(g, 0.06, 0.54, 0.07, 0.28, 3.12, fz, this.glow(0x1d5fd0));
        } else {
          // Старое departure_board=yes / другое: светло-жёлтое табло с синими строками.
          this.box(g, 1.48, 0.76, 0.05, 0, 3.15, sz, this.glow(0xfff06a));
          this.box(g, 1.34, 0.12, 0.07, 0, 3.42, rz, this.glow(0x1a6dff));
          this.box(g, 1.1, 0.08, 0.07, -0.06, 3.20, rz, this.glow(0x1a6dff));
          this.box(g, 0.95, 0.08, 0.07, -0.13, 3.00, rz, this.glow(0x1a6dff));
          this.box(g, 0.06, 0.54, 0.07, -0.28, 3.12, fz, this.glow(0x1a6dff));
          this.box(g, 0.06, 0.54, 0.07, 0.28, 3.12, fz, this.glow(0x1a6dff));
        }
      }
      frontZ = Math.max(frontZ, 0.46);
    }

    // Фонарь — ярко-оранжевый столб со светящимся фонарём.
    if (tags.lit === 'yes') {
      const g = new THREE.Group();
      g.position.set(3.0, 0, 0.75);
      local.add(g);
      const orange = this.lambert(0xff8a1f);
      this.box(g, 0.16, 4.1, 0.16, 0, 2.05, 0, orange);
      this.box(g, 0.9, 0.14, 0.16, 0.35, 4.08, 0, orange);
      this.sphere(g, 0.28, 0.78, 3.92, 0, this.glow(0xfff2a8));
      this.sphere(g, 0.55, 0.78, 3.92, 0, this.glow(0xffc94d, 0.22));
      frontZ = Math.max(frontZ, 0.86);
    }

    // 1–3 человечка-палочки чуть впереди обустройства (локальный +Z — к дороге/парной остановке).
    // Число и цвета детерминированы ключом платформы, чтобы при перерисовке не «прыгали».
    const seed = hashString(platform.key + '|' + platform.lon.toFixed(6) + ',' + platform.lat.toFixed(6));
    const amenity = hasAmenity(platform.tags);
    // На платформе с обустройством — 1–3 человека, на «голой» (без тегов) — хотя бы один.
    const peopleCount = amenity ? 1 + (seed % 3) : 1;
    const baseZ = amenity ? Math.max(0.55, frontZ + 0.55) : 0.35;
    const slots: Array<[number, number]> = peopleCount === 1
      ? [[0.1, 0]]
      : peopleCount === 2
        ? [[-0.65, 0], [0.6, 0.12]]
        : [[-1.15, 0.1], [0.05, 0], [1.15, 0.14]];
    // Ровно один человечек из группы — девочка (с хвостиками и юбкой-диском);
    // у одиночного человечка пол случаен по seed.
    const girlIndex = peopleCount === 1 ? (((seed >>> 20) & 1) ? 0 : -1) : (seed >>> 20) % peopleCount;
    for (let i = 0; i < peopleCount; i++) {
      const jitter = (((seed >>> (8 + i * 3)) % 21) - 10) / 100;
      const [sx, sz] = slots[i];
      const palette = PEOPLE_PALETTES[(seed >>> (4 + i * 5)) % PEOPLE_PALETTES.length];
      const yaw = (((seed >>> (12 + i * 4)) % 41) - 20) / 100;
      const scale = 0.94 + ((seed >>> (16 + i * 3)) % 12) / 100;
      this.addStickPerson(local, sx + jitter, baseZ + sz + Math.abs(jitter) * 0.6, yaw, scale, palette, i === girlIndex);
    }

    // Тактильная плитка — жёлтая полоса с выступами перед платформой (в сторону дороги/парного stop_position).
    // incorrect — красно-оранжевая (уложена неправильно), partial — половина полосы, contrasted — ярче/белые выступы.
    const tactile = tactilePavingKind(tags);
    if (tactile) {
      const stripZ = Math.max(0.55, baseZ + 0.75);
      const g = new THREE.Group();
      g.position.set(0, 0, stripZ);
      local.add(g);
      const baseColor = tactile === 'incorrect' ? 0xff5533
        : tactile === 'primitive' ? 0xd9b23c
          : tactile === 'contrasted' ? 0xffe94a : 0xffd21f;
      const studColor = tactile === 'incorrect' ? 0xffe94a
        : tactile === 'contrasted' ? 0xffffff
          : tactile === 'primitive' ? 0xe8cf87 : 0xfff59a;
      const fullLength = 4.6;
      const stripLength = tactile === 'partial' ? fullLength / 2 : fullLength;
      const startX = tactile === 'partial' ? -fullLength / 2 + stripLength / 2 : 0;
      this.box(g, stripLength + 0.12, 0.04, 0.62, startX, 0.035, 0, this.lambert(0x1b2028));
      this.box(g, stripLength, 0.05, 0.5, startX, 0.045, 0, this.lambert(baseColor));
      const studMat = this.lambert(studColor);
      const studs = Math.max(1, Math.floor(stripLength / 0.3));
      for (let i = 0; i < studs; i++) {
        const sx = startX - stripLength / 2 + (i + 0.5) * (stripLength / studs);
        for (const dz of [-0.12, 0.12]) {
          this.box(g, 0.15, 0.055, 0.15, sx, 0.085, dz, studMat);
        }
      }
    }

    this.root.add(outer);
    this.models.push({ outer, model, merc, unit });
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible || !this.map) return;
    if (this.map.getZoom() < MIN_ZOOM || this.root.children.length === 0) return;
    // Локальный origin — в центре текущего вида: мировые координаты моделей малы,
    // float32-матрицы не теряют мелкие детали (иначе фигурки «дрожат» и z-fighting).
    const center = this.map.getCenter();
    this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    for (const item of this.models) {
      item.outer.position.set(item.merc.x - this.origin.x, item.merc.y - this.origin.y, 0);
    }
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    const viewProjection = projection.multiply(translation);
    this.camera.projectionMatrix.copy(viewProjection);
    this.camera.projectionMatrixInverse.copy(viewProjection).invert();
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
