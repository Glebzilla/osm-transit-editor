import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import type { LonLat, OsmData } from '../osm/types';
import { distanceMeters } from '../osm/types';
import { routeLines, type RouteGroup } from '../osm/geo';

/**
 * Слой «Транспорт» для режима «Просмотр»: вместо линий по каждому видимому
 * маршруту по кругу едут 3D-модельки транспорта. Спереди у модельки —
 * один или два цветных шарика цветов из тегов маршрута (colour / colour:route_bulb).
 * Если тегов цвета нет (osmColors пуст), шариков нет вообще.
 * Рисуется в three.js поверх MapLibre, как Routes3DLayer.
 */

const ORIGIN: [number, number] = [49.105, 55.774];
/** Скорость движения в масштабе визуала, м/с. */
const SPEED_ROAD = 16;
const SPEED_TRAM = 15;
const SPEED_RAIL = 20;
/** Шаг расстановки моделек по длине маршрута, м: 1 — короткий, 2 — средний, 3 — длинный. */
const COUNT_STEP = 1500;
const MAX_VEHICLES_PER_ROUTE = 3;
const MIN_PATH_METERS = 25;
const BALL_RADIUS = 0.55;
/** Длина кузова, м (от -6 до +6 по Z). */
const BODY_HALF_LENGTH = 6;

type VehicleKind = 'bus' | 'trolleybus' | 'tram' | 'rail';

const BODY_COLORS: Record<VehicleKind, string> = {
  bus: '#f2c14b',
  trolleybus: '#e8eef5',
  tram: '#e0483e',
  rail: '#6f8fb0',
};
const WINDOW_COLOR = '#18212b';
const WHEEL_COLOR = '#14181e';
const POLE_COLOR = '#242932';
const METAL_COLOR = '#4d5563';
const SHOE_COLOR = '#11141a';

function vehicleKindForGroup(group: RouteGroup): VehicleKind {
  if (group.mode === 'tram') return 'tram';
  if (group.mode === 'trolleybus') return 'trolleybus';
  if (group.mode === 'rail') return 'rail';
  return 'bus';
}

function speedForKind(kind: VehicleKind): number {
  if (kind === 'rail') return SPEED_RAIL;
  if (kind === 'tram') return SPEED_TRAM;
  return SPEED_ROAD;
}

function paint(geo: THREE.BufferGeometry, color: THREE.ColorRepresentation): THREE.BufferGeometry {
  const c = new THREE.Color(color);
  const count = geo.attributes.position.count;
  const data = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    data[i * 3] = c.r;
    data[i * 3 + 1] = c.g;
    data[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(data, 3));
  return geo;
}

function box(
  w: number, h: number, d: number,
  x: number, y: number, z: number,
  color: THREE.ColorRepresentation,
): THREE.BufferGeometry {
  return paint(new THREE.BoxGeometry(w, h, d).translate(x, y, z), color);
}

function rod(
  a: THREE.Vector3, b: THREE.Vector3, radius: number,
  color: THREE.ColorRepresentation,
): THREE.BufferGeometry {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(0.01, dir.length());
  const geo = new THREE.CylinderGeometry(radius, radius, len, 6);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
  const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);
  geo.applyQuaternion(q);
  geo.translate(mid.x, mid.y, mid.z);
  return paint(geo, color);
}

/** Собирает модель целиком в одну геометрию с вершинными цветами (1 draw call на корпус). */
function buildVehicleGeometry(kind: VehicleKind): THREE.BufferGeometry {
  const bodyColor = BODY_COLORS[kind];
  const roofColor = new THREE.Color(bodyColor).multiplyScalar(0.78);
  const parts: THREE.BufferGeometry[] = [
    // корпус ~12 × 2.5 × 3 м
    box(2.5, 2.4, 12, 0, 1.55, 0, bodyColor),
    // тёмная полоса окон по бокам
    box(2.56, 0.62, 10.4, 0, 2.2, 0, WINDOW_COLOR),
    // лобовое и заднее стекло
    box(2.2, 0.72, 0.1, 0, 2.2, BODY_HALF_LENGTH, WINDOW_COLOR),
    box(2.0, 0.6, 0.08, 0, 2.2, -BODY_HALF_LENGTH, WINDOW_COLOR),
    // крыша
    box(2.3, 0.15, 11.4, 0, 2.82, 0, roofColor),
    // колёсные балки (тёмные полосы снизу)
    box(2.56, 0.6, 1.1, 0, 0.58, 3.7, WHEEL_COLOR),
    box(2.56, 0.6, 1.1, 0, 0.58, -3.6, WHEEL_COLOR),
  ];

  if (kind === 'trolleybus') {
    // Два «рога» сзади на крыше, наклонены назад-вверх, с башмаками и подкосами.
    for (const side of [-1, 1]) {
      const x = side * 0.55;
      const base = new THREE.Vector3(x, 2.95, -2.4);
      const tip = new THREE.Vector3(x, 5.8, -5.4);
      parts.push(rod(base, tip, 0.065, POLE_COLOR));
      parts.push(rod(new THREE.Vector3(x, 5.8, -5.72), new THREE.Vector3(x, 5.8, -5.08), 0.1, SHOE_COLOR));
      parts.push(rod(new THREE.Vector3(x, 2.95, -1.4), new THREE.Vector3(x, 3.95, -3.5), 0.04, METAL_COLOR));
    }
  } else if (kind === 'tram' || kind === 'rail') {
    // Токоприёмник-«бабочка» на крыше с контактной штангой поперёк.
    // Развёрнут назад: основание ближе к передней части крыши, бугель уходит к задней.
    for (const side of [-1, 1]) {
      const x = side * 0.42;
      parts.push(rod(new THREE.Vector3(x, 2.95, 0.9), new THREE.Vector3(x, 4.25, -0.15), 0.055, METAL_COLOR));
      parts.push(rod(new THREE.Vector3(x, 4.25, -0.15), new THREE.Vector3(x, 5.2, -1.05), 0.055, METAL_COLOR));
    }
    parts.push(rod(new THREE.Vector3(-0.62, 2.95, 0.9), new THREE.Vector3(0.62, 2.95, 0.9), 0.07, POLE_COLOR));
    parts.push(rod(new THREE.Vector3(-1.02, 5.22, -1.05), new THREE.Vector3(1.02, 5.22, -1.05), 0.09, POLE_COLOR));
    parts.push(rod(new THREE.Vector3(-1.02, 5.22, -1.05), new THREE.Vector3(-0.9, 4.95, -1.3), 0.07, SHOE_COLOR));
    parts.push(rod(new THREE.Vector3(1.02, 5.22, -1.05), new THREE.Vector3(0.9, 4.95, -1.3), 0.07, SHOE_COLOR));
  }

  const merged = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  if (!merged) throw new Error('Fleet3DLayer: не удалось собрать геометрию ' + kind);
  return merged;
}

/** Линия маршрута в локальных координатах Mercator относительно ORIGIN. */
interface FleetPath {
  xs: Float64Array;
  ys: Float64Array;
  cum: Float64Array;
  total: number;
  /** Сколько единиц Mercator приходится на 1 метр на широте маршрута. */
  unit: number;
}

interface FleetVehicle {
  root: THREE.Group;
  holder: THREE.Group;
  path: FleetPath;
  /** Начальное смещение по маршруту, м. */
  offset: number;
  speed: number;
}

function longestLine(lines: LonLat[][]): { coords: LonLat[]; length: number } | null {
  let best: LonLat[] | null = null;
  let bestLen = 0;
  for (const coords of lines) {
    if (coords.length < 2) continue;
    let len = 0;
    for (let i = 1; i < coords.length; i++) len += distanceMeters(coords[i - 1], coords[i]);
    if (len > bestLen) {
      bestLen = len;
      best = coords;
    }
  }
  return best ? { coords: best, length: bestLen } : null;
}

/**
 * Транспорт едет по кругу вдоль линии своего маршрута; спереди — цветные шарики
 * только если у маршрута есть теги цвета в OSM.
 */
export class Fleet3DLayer implements CustomLayerInterface {
  readonly id = 'fleet-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private vehicles: FleetVehicle[] = [];
  private active = false;
  private visible = false;
  private rafId: number | null = null;
  private lastRepaint = 0;
  private startTime = 0;
  private signature = '';

  private geometries = new Map<VehicleKind, THREE.BufferGeometry>();
  private ballGeo = new THREE.SphereGeometry(1, 14, 10);
  /** Тёмная подложка-ободок под шариком, чтобы он читался даже на корпусе своего же цвета. */
  private rimGeo = new THREE.CylinderGeometry(0.75, 0.75, 0.12, 16).rotateX(Math.PI / 2);
  private bodyMat = new THREE.MeshBasicMaterial({ vertexColors: true });
  private rimMat = new THREE.MeshBasicMaterial({ color: 0x11151c });
  private ballMats = new Map<string, THREE.MeshBasicMaterial>();

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    this.active = true;
    this.syncAnimation();
  }

  onRemove(): void {
    this.active = false;
    this.stopAnimation();
    this.clearVehicles();
    for (const geo of this.geometries.values()) geo.dispose();
    this.geometries.clear();
    this.ballGeo.dispose();
    this.rimGeo.dispose();
    this.bodyMat.dispose();
    this.rimMat.dispose();
    for (const mat of this.ballMats.values()) mat.dispose();
    this.ballMats.clear();
    this.renderer?.dispose();
  }

  setVisible(on: boolean): void {
    if (this.visible === on) return;
    this.visible = on;
    this.scene.visible = on;
    this.syncAnimation();
    if (on) this.map?.triggerRepaint();
  }

  /** Пересобирает модели только если изменились маршруты, их геометрия или цвета из OSM. */
  setData(data: OsmData, groups: RouteGroup[]): void {
    const sigParts: string[] = [];
    const candidates: { group: RouteGroup; coords: LonLat[]; length: number }[] = [];
    for (const group of groups) {
      const lines = routeLines(group.relation, data);
      let lineCount = 0;
      let points = 0;
      let length = 0;
      for (const coords of lines) {
        if (coords.length < 2) continue;
        lineCount += 1;
        points += coords.length;
        for (let i = 1; i < coords.length; i++) length += distanceMeters(coords[i - 1], coords[i]);
      }
      const osmColors = group.osmColors ?? [];
      sigParts.push([
        group.relation.id, group.mode, group.key, osmColors.join(','), lineCount, points, Math.round(length),
      ].join(':'));
      const best = longestLine(lines);
      if (best && best.length >= MIN_PATH_METERS) {
        candidates.push({ group, coords: best.coords, length: best.length });
      }
    }
    const signature = sigParts.join('|');
    if (signature === this.signature) return;
    this.signature = signature;
    this.rebuild(candidates);
    this.map?.triggerRepaint();
  }

  private buildPath(coords: LonLat[]): FleetPath | null {
    const n = coords.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    const cum = new Float64Array(n);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const m = MercatorCoordinate.fromLngLat(coords[i] as [number, number], 0);
      xs[i] = m.x - this.origin.x;
      ys[i] = m.y - this.origin.y;
      if (i > 0) total += distanceMeters(coords[i - 1], coords[i]);
      cum[i] = total;
    }
    if (total < MIN_PATH_METERS) return null;
    const m0 = MercatorCoordinate.fromLngLat(coords[0] as [number, number], 0);
    return { xs, ys, cum, total, unit: m0.meterInMercatorCoordinateUnits() };
  }

  private rebuild(candidates: { group: RouteGroup; coords: LonLat[]; length: number }[]): void {
    this.clearVehicles();
    const now = performance.now();
    this.startTime = now;
    for (const candidate of candidates) {
      const path = this.buildPath(candidate.coords);
      if (!path) continue;
      const kind = vehicleKindForGroup(candidate.group);
      const geometry = this.geometryFor(kind);
      const speed = speedForKind(kind);
      const count = Math.max(1, Math.min(MAX_VEHICLES_PER_ROUTE, Math.ceil(path.total / COUNT_STEP)));
      const balls = (candidate.group.osmColors ?? []).slice(0, 2);
      for (let k = 0; k < count; k++) {
        const root = new THREE.Group();
        root.scale.setScalar(path.unit);
        // Как в bus3d: tilt поворачивает локальный Y (вверх) в мировой Z, holder крутит по курсу.
        const tilt = new THREE.Group();
        tilt.rotation.x = Math.PI / 2;
        const holder = new THREE.Group();
        root.add(tilt);
        tilt.add(holder);
        holder.add(new THREE.Mesh(geometry, this.bodyMat));
        if (balls.length === 1) {
          holder.add(this.rim(0), this.ball(balls[0], 0));
        } else if (balls.length >= 2) {
          holder.add(this.rim(-0.7), this.ball(balls[0], -0.7));
          holder.add(this.rim(0.7), this.ball(balls[1], 0.7));
        }
        this.scene.add(root);
        this.vehicles.push({
          root,
          holder,
          path,
          offset: (path.total * k) / count,
          speed,
        });
      }
    }
    this.startTime = performance.now();
    this.syncAnimation();
  }

  private geometryFor(kind: VehicleKind): THREE.BufferGeometry {
    let geo = this.geometries.get(kind);
    if (!geo) {
      geo = buildVehicleGeometry(kind);
      this.geometries.set(kind, geo);
    }
    return geo;
  }

  private rim(x: number): THREE.Mesh {
    const mesh = new THREE.Mesh(this.rimGeo, this.rimMat);
    mesh.position.set(x, 2.3, BODY_HALF_LENGTH + 0.06);
    return mesh;
  }

  private ball(color: string, x: number): THREE.Mesh {
    let mat = this.ballMats.get(color);
    if (!mat) {
      // MeshBasicMaterial не зависит от освещения — шарики яркие и хорошо видны.
      mat = new THREE.MeshBasicMaterial({ color });
      this.ballMats.set(color, mat);
    }
    const mesh = new THREE.Mesh(this.ballGeo, mat);
    mesh.position.set(x, 2.3, BODY_HALF_LENGTH + 0.3);
    mesh.scale.setScalar(BALL_RADIUS);
    return mesh;
  }

  private clearVehicles(): void {
    for (const vehicle of this.vehicles) this.scene.remove(vehicle.root);
    this.vehicles = [];
  }

  private updatePoses(now: number): void {
    const t = Math.max(0, (now - this.startTime) / 1000);
    for (const vehicle of this.vehicles) {
      const { path } = vehicle;
      let d = (vehicle.offset + vehicle.speed * t) % path.total;
      if (d < 0) d += path.total;
      // Двоичный поиск сегмента по накопленной длине.
      let lo = 1;
      let hi = path.cum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (path.cum[mid] < d) lo = mid + 1;
        else hi = mid;
      }
      const i = lo;
      const seg = path.cum[i] - path.cum[i - 1];
      const f = seg > 1e-9 ? Math.max(0, Math.min(1, (d - path.cum[i - 1]) / seg)) : 0;
      const dx = path.xs[i] - path.xs[i - 1];
      const dy = path.ys[i] - path.ys[i - 1];
      vehicle.root.position.set(path.xs[i - 1] + dx * f, path.ys[i - 1] + dy * f, 0);
      // В Mercator Y растёт на юг, поэтому север — это -dy; курс по часовой от севера.
      vehicle.holder.rotation.y = Math.atan2(dx, -dy);
    }
  }

  private hasVehicles(): boolean {
    return this.vehicles.length > 0;
  }

  private syncAnimation(): void {
    const need = this.active && this.visible && this.hasVehicles();
    if (need && this.rafId === null) {
      this.lastRepaint = 0;
      const tick = (): void => {
        if (!this.active || !this.visible || !this.hasVehicles()) {
          this.rafId = null;
          return;
        }
        this.rafId = requestAnimationFrame(tick);
        const now = performance.now();
        // ~30 кадров/с достаточно для плавного движения и не грузит процессор.
        if (now - this.lastRepaint >= 33) {
          this.lastRepaint = now;
          this.map?.triggerRepaint();
        }
      };
      this.rafId = requestAnimationFrame(tick);
    } else if (!need && this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private stopAnimation(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible) return;
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    this.camera.projectionMatrix = projection.multiply(translation);
    this.updatePoses(performance.now());
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
