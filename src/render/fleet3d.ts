import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import type { LonLat, OsmData } from '../osm/types';
import { distanceMeters } from '../osm/types';
import { isRailMode, railTrainKind, routeLinesDetailed, type RailTrainKind, type RouteGroup, type RouteLineDetailed } from '../osm/geo';
import { elevateRouteLine } from './routeElevation';
import { getVehicleProjection, normalizeProjectionKind, PROJECTION_SURFACE_LIFT, projectionOpacityForDepth } from './vehicleProjection';
import { liveryForGroup, type VehicleLivery } from './livery';
import { createEbusSideMaterial, createEbusSideTexture, createRoofLabelMaterial, createRoofLabelTexture, EBUS_SIDE_HEIGHT, EBUS_SIDE_WIDTH, EBUS_SIDE_X, EBUS_SIDE_Y, ROOF_LABEL_HEIGHT, ROOF_LABEL_WIDTH } from './ebus';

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
/** Скорости фигурок в масштабе визуала (при viewSpeed ×10), м/с. */
const SPEED_BICYCLE = 11;
const SPEED_FOOT = 4.2;
const SPEED_HORSE = 8;
const SPEED_SKI = 6;
/** Шаг расстановки наземного транспорта по длине маршрута, м (в 2 раза реже прежнего). */
const COUNT_STEP = 700;
/** ЖД-поезда: длинные составы заметно реже, чтобы не сливались в пробку на путях. */
const COUNT_STEP_RAIL = 2500;
const MAX_RAIL_PER_ROUTE = 2;
/** Метро: поездов на линии больше и они чаще, чтобы их было видно в обзоре транспорта. */
const COUNT_STEP_SUBWAY = 300;
/** Для пеших маршрутов шаг меньше — фигурок на маршруте больше. */
const COUNT_STEP_FOOT = 200;
const COUNT_STEP_BICYCLE = 350;
const COUNT_STEP_HORSE = 450;
const COUNT_STEP_SKI = 500;
const MAX_VEHICLES_PER_ROUTE = 9;
const MAX_SUBWAY_PER_ROUTE = 18;
/** Для вело/пеших/конных — побольше, чтобы фигурки были видны на маршруте. */
const MAX_FIGURES_PER_ROUTE = 14;
const MIN_PATH_METERS = 25;
const BALL_RADIUS = 0.62;
/** Смещение модельки вправо (или влево при левостороннем движении) от оси двухсторонней улицы, м. */
const LANE_OFFSET_M = 1.75;
/** Длина кузова, м (от -6 до +6 по Z). */
const BODY_HALF_LENGTH = 6;
/** Подъём ступней/колёс фигурки над землёй, м (чтобы не тонули в подложке). */
const SPRITE_LIFT = 0.25;

export type TransitKind = 'bus' | 'trolleybus' | 'tram' | 'rail' | 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam';
export function isTrainKind(kind: VehicleKind): kind is 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam' {
  return kind === 'subway' || kind === 'electric-train' || kind === 'train-electric' || kind === 'train-diesel' || kind === 'train-steam';
}

/** Наземный ЖД-состав (не метро): для него отдельная, сильно уменьшенная плотность. */
function isRailTrainKind(kind: VehicleKind): boolean {
  return kind === 'rail' || (isTrainKind(kind) && kind !== 'subway');
}
type FigureKind =
  | 'bike-road' | 'bike-mtb' | 'bike-city' | 'bike-courier'
  | 'foot-hiker' | 'foot-walker' | 'foot-dog'
  | 'horse-bay' | 'horse-grey' | 'horse-black'
  | 'ski-classic';
type VehicleKind = TransitKind | FigureKind;

const WINDOW_COLOR = '#18212b';
const POLE_COLOR = '#242932';
const METAL_COLOR = '#4d5563';
const SHOE_COLOR = '#11141a';

function hashString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function isFigureKind(kind: VehicleKind): kind is FigureKind {
  return !(kind === 'bus' || kind === 'trolleybus' || kind === 'tram' || kind === 'rail' || isTrainKind(kind));
}

const BIKE_KINDS: FigureKind[] = ['bike-road', 'bike-city', 'bike-courier'];
const FOOT_KINDS: FigureKind[] = ['foot-walker', 'foot-dog'];
const HORSE_KINDS: FigureKind[] = ['horse-bay', 'horse-grey', 'horse-black'];

/** Вид плоской фигурки: детерминированно от ключа маршрута и номера модельки. */
function figureKindFor(group: RouteGroup, index: number): FigureKind {
  const raw = (group.relation.tags.route ?? '').toLowerCase();
  const tags = raw.split(';').map((part) => part.trim());
  const seed = hashString(group.key);
  if (group.mode === 'bicycle') {
    if (tags.includes('mtb')) return 'bike-mtb';
    return BIKE_KINDS[(seed + index) % BIKE_KINDS.length];
  }
  if (group.mode === 'foot') {
    if (tags.includes('hiking')) return 'foot-hiker';
    return FOOT_KINDS[(seed + index) % FOOT_KINDS.length];
  }
  if (group.mode === 'horse') {
    return HORSE_KINDS[(seed + index) % HORSE_KINDS.length];
  }
  if (group.mode === 'ski') return 'ski-classic';
  return 'foot-walker';
}

function vehicleKindForGroup(group: RouteGroup, index: number, railKind?: RailTrainKind | null): VehicleKind {
  if (group.mode === 'tram') return 'tram';
  if (group.mode === 'trolleybus') return 'trolleybus';
  if (isRailMode(group.mode)) return railKind ?? 'rail';
  if (group.mode === 'subway') return 'subway';
  if (group.mode === 'bicycle' || group.mode === 'foot' || group.mode === 'horse' || group.mode === 'ski') {
    return figureKindFor(group, index);
  }
  return 'bus';
}

/** Электробус определяется по тем же тегам, что и в одиночном просмотре. */
function isElectricBusGroup(group: RouteGroup): boolean {
  if (group.mode !== 'bus') return false;
  const tags = group.relation.tags;
  if (tags.electric_bus === 'yes' || tags.bus === 'electric') return true;
  const text = (tags.name ?? '') + ' ' + (tags.ref ?? '') + ' ' + (tags.from ?? '') + ' ' + (tags.to ?? '');
  return /электробус/i.test(text);
}

function speedForKind(kind: VehicleKind): number {
  if (kind === 'rail' || isTrainKind(kind)) return SPEED_RAIL;
  if (kind === 'tram') return SPEED_TRAM;
  if (kind.startsWith('bike-')) return SPEED_BICYCLE;
  if (kind.startsWith('foot-')) return SPEED_FOOT;
  if (kind.startsWith('horse-')) return SPEED_HORSE;
  if (kind.startsWith('ski-')) return SPEED_SKI;
  return SPEED_ROAD;
}

/** Шаг расстановки фигурок по длине маршрута, м. */
function countStepForKind(kind: VehicleKind): number {
  if (kind === 'subway') return COUNT_STEP_SUBWAY;
  if (kind.startsWith('foot-')) return COUNT_STEP_FOOT;
  if (kind.startsWith('bike-')) return COUNT_STEP_BICYCLE;
  if (kind.startsWith('horse-')) return COUNT_STEP_HORSE;
  if (kind.startsWith('ski-')) return COUNT_STEP_SKI;
  return COUNT_STEP;
}

interface FigureSpec {
  /** Логический размер canvas (рисуется в 2×). */
  cw: number;
  ch: number;
  /** Высота фигурки в метрах. */
  height: number;
  /** Y ступней/колёс на canvas (от верха), в логических пикселях. */
  foot: number;
  /** Половина длины для зоны захвата, м. */
  halfLength: number;
}

const FIGURE_SPEC: Record<FigureKind, FigureSpec> = {
  'bike-road': { cw: 200, ch: 200, height: 1.92, foot: 190, halfLength: 1.7 },
  'bike-mtb': { cw: 200, ch: 200, height: 1.95, foot: 190, halfLength: 1.7 },
  'bike-city': { cw: 200, ch: 200, height: 1.95, foot: 190, halfLength: 1.7 },
  'bike-courier': { cw: 200, ch: 200, height: 1.95, foot: 190, halfLength: 1.7 },
  'foot-hiker': { cw: 160, ch: 200, height: 1.95, foot: 190, halfLength: 0.9 },
  'foot-walker': { cw: 130, ch: 200, height: 1.86, foot: 190, halfLength: 0.85 },
  'foot-dog': { cw: 200, ch: 200, height: 1.86, foot: 190, halfLength: 1.1 },
  'horse-bay': { cw: 250, ch: 200, height: 2.4, foot: 192, halfLength: 2.1 },
  'horse-grey': { cw: 250, ch: 200, height: 2.4, foot: 192, halfLength: 2.1 },
  'horse-black': { cw: 250, ch: 200, height: 2.4, foot: 192, halfLength: 2.1 },
  'ski-classic': { cw: 220, ch: 200, height: 1.9, foot: 190, halfLength: 1.9 },
};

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

const TRAIN_CAR_LEN_3D = 10;
const TRAIN_CAR_GAP_3D = 0.8;
export function trainCarCount3D(kind: 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam'): number {
  return kind === 'electric-train' || kind === 'subway' ? 5 : 10;
}
export function trainTotalLength3D(kind: 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam'): number {
  const n = trainCarCount3D(kind);
  return n * TRAIN_CAR_LEN_3D + (n - 1) * TRAIN_CAR_GAP_3D;
}
export function trainCarCenterZ3D(kind: 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam', index: number): number {
  return trainTotalLength3D(kind) / 2 - TRAIN_CAR_LEN_3D / 2 - index * (TRAIN_CAR_LEN_3D + TRAIN_CAR_GAP_3D);
}

/** 3D-состав из примитивных «кирпичей»: 5 вагонов электрички или 10 вагонов поезда. */
function buildTrainConsistGeometry(
  kind: 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam',
  bodyColor: string,
): { body: THREE.BufferGeometry; details: THREE.BufferGeometry } {
  const n = trainCarCount3D(kind);
  const bodyParts: THREE.BufferGeometry[] = [];
  const detailParts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < n; i++) {
    const z = trainCarCenterZ3D(kind, i);
    const loco = kind !== 'electric-train' && kind !== 'subway' && i === 0;
    const steam = kind === 'train-steam' && i === 0;
    const diesel = kind === 'train-diesel' && i === 0;
    // Тепловоз — тёмно-зелёный/бирюзово-зелёный локомотив; электровоз — красновато-коричневый; паровоз — чёрный.
    const color = steam ? '#2f343c' : diesel ? '#3b6a58' : loco ? '#b44935' : bodyColor;
    bodyParts.push(box(2.45, 2.5, TRAIN_CAR_LEN_3D - TRAIN_CAR_GAP_3D, 0, 1.6, z, color));
    // Примитивные детали: тонкие полосы-токоприёмники / труба паровоза (у метро деталей нет).
    if (kind === 'electric-train' && i !== 1) {
      detailParts.push(box(1.3, 0.12, 1.6, 0, 2.92, z, '#515b69'));
    } else if (kind === 'train-electric' && loco) {
      detailParts.push(box(1.1, 0.12, 1.2, 0, 2.92, z + 1.9, '#515b69'));
      detailParts.push(box(1.1, 0.12, 1.2, 0, 2.92, z - 1.9, '#515b69'));
    } else if (diesel) {
      // Тепловоз: глушитель/выхлопная труба на крыше и светлая полоса на борту.
      detailParts.push(box(0.55, 0.24, 0.9, 0, 2.96, z + 2.3, '#3d444c'));
      detailParts.push(box(0.7, 0.16, 0.7, 0, 2.96, z - 2.2, '#3d444c'));
      detailParts.push(box(2.48, 0.32, 5.2, 0, 2.0, z, '#d9dde3'));
    } else if (steam) {
      detailParts.push(box(0.9, 0.8, 0.9, 0, 3.25, z + 2.8, '#d9a441'));
    }
  }
  const body = mergeGeometries(bodyParts, false);
  for (const part of bodyParts) part.dispose();
  // У метро нет деталей — mergeGeometries([]) не принимает пустой массив.
  const details = detailParts.length > 0
    ? mergeGeometries(detailParts, false)
    : mergeGeometries([box(0.01, 0.01, 0.01, 0, 0.5, 0, bodyColor)], false);
  for (const part of detailParts) part.dispose();
  if (!body || !details) throw new Error('Fleet3DLayer: не удалось собрать геометрию ' + kind);
  return { body, details };
}

/**
 * Собирает модель двумя геометриями с вершинными цветами: кузов и детали (окна,
 * крыша, колёса, рога/токоприёмник). Детали рисуются отдельным материалом поверх
 * кузова (у кузова polygonOffset), поэтому на любом устройстве и ракурсе нет
 * z-fighting — чёрные окна/крыша не «моргают» сквозь цветной кузов.
 */
export function buildVehicleGeometry(kind: TransitKind, bodyColor: string, roofHex?: string): { body: THREE.BufferGeometry; details: THREE.BufferGeometry } {
  if (kind === 'electric-train' || kind === 'train-electric' || kind === 'train-diesel' || kind === 'train-steam' || kind === 'subway') {
    return buildTrainConsistGeometry(kind, bodyColor);
  }
  const roofColor: THREE.ColorRepresentation = roofHex ?? new THREE.Color(bodyColor).multiplyScalar(0.78);
  const bodyParts: THREE.BufferGeometry[] = [
    // корпус ~12 × 2.5 × 3 м
    box(2.5, 2.4, 12, 0, 1.55, 0, bodyColor),
  ];
  const parts: THREE.BufferGeometry[] = [
    // Окна опущены ниже (верх ~2.3–2.4 м при крыше на 2.82 м), чтобы у крыши не было
    // даже малейшего пересечения/просвечивания; детали рисуются отдельным мешем.
    // тёмная полоса окон по бокам
    box(2.7, 0.62, 10.4, 0, 2.0, 0, WINDOW_COLOR),
    // лобовое и заднее стекло (до +6.1 — софиты начинаются с +6.28)
    box(2.2, 0.72, 0.2, 0, 2.0, BODY_HALF_LENGTH, WINDOW_COLOR),
    box(2.0, 0.6, 0.2, 0, 2.0, -BODY_HALF_LENGTH, WINDOW_COLOR),
    // крыша
    box(2.3, 0.15, 11.4, 0, 2.82, 0, roofColor),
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

  const body = mergeGeometries(bodyParts, false);
  for (const part of bodyParts) part.dispose();
  const details = mergeGeometries(parts, false);
  for (const part of parts) part.dispose();
  if (!body || !details) throw new Error('Fleet3DLayer: не удалось собрать геометрию ' + kind);
  return { body, details };
}

/**
 * Табличка над транспортом в общем просмотре: «А 6», «Тб 12» и т. п.
 * Белые буквы с тёмной обводкой на прозрачном фоне; ширина ~1.7 ширины крыши.
 */
function routeLabelTexture(text: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 160;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 512, 160);
    ctx.font = 'bold 92px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 16;
    ctx.strokeStyle = '#11151c';
    ctx.strokeText(text, 256, 84, 470);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, 256, 84, 470);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.anisotropy = 4;
  return tex;
}

// ===== Плоские фигурки-спрайты: велосипедисты, пешеходы, всадники =====

type Ctx = CanvasRenderingContext2D;
const FIGURE_OUTLINE = 'rgba(10,14,22,0.78)';

function rrPath(ctx: Ctx, x: number, y: number, w: number, h: number, r: number): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function fillStroke(ctx: Ctx, fill: string | null, stroke: string | null = FIGURE_OUTLINE, lw = 1.8): void {
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lw;
    ctx.stroke();
  }
}

function dot(ctx: Ctx, x: number, y: number, r: number, fill: string, stroke: string | null = FIGURE_OUTLINE, lw = 1.5): void {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  fillStroke(ctx, fill, stroke, lw);
}

function oval(
  ctx: Ctx, x: number, y: number, rx: number, ry: number, rot: number,
  fill: string, stroke: string | null = FIGURE_OUTLINE, lw = 1.8,
): void {
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
  fillStroke(ctx, fill, stroke, lw);
}

function limb(
  ctx: Ctx, pts: number[][], width: number, color: string,
  outline: string | null = FIGURE_OUTLINE, outlineExtra = 3.2,
): void {
  const trace = (): void => {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  };
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (outline) {
    ctx.strokeStyle = outline;
    ctx.lineWidth = width + outlineExtra;
    trace();
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  trace();
}

function groundShadow(ctx: Ctx, cx: number, cy: number, rx: number, ry: number): void {
  oval(ctx, cx, cy, rx, ry, 0, 'rgba(0,0,0,0.30)', null);
}

function drawWheel(ctx: Ctx, cx: number, cy: number, r: number, tire = 6, rim = '#e8eef5', spokes = 8): void {
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.lineWidth = tire;
  ctx.strokeStyle = '#0f131b';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, r - tire * 0.55, 0, Math.PI * 2);
  ctx.lineWidth = 2;
  ctx.strokeStyle = rim;
  ctx.stroke();
  ctx.save();
  ctx.lineWidth = 1.1;
  ctx.strokeStyle = 'rgba(225,235,245,0.8)';
  for (let i = 0; i < spokes; i++) {
    const a = (i / spokes) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(a) * (r - tire * 0.8), cy + Math.sin(a) * (r - tire * 0.8));
    ctx.stroke();
  }
  ctx.restore();
  dot(ctx, cx, cy, 3, '#c3cfdd', '#0f131b', 1.2);
}

function drawBoot(ctx: Ctx, x: number, y: number, color = '#5a3a22', dir = 1): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(dir, 1);
  const path = new Path2D();
  path.moveTo(-8, -8);
  path.lineTo(6, -8);
  path.quadraticCurveTo(14, -5, 17, 0);
  path.lineTo(17, 4);
  path.lineTo(-8, 4);
  path.closePath();
  ctx.fillStyle = color;
  ctx.fill(path);
  ctx.strokeStyle = FIGURE_OUTLINE;
  ctx.lineWidth = 1.6;
  ctx.stroke(path);
  ctx.fillStyle = '#15181f';
  ctx.fillRect(-9, 4, 27, 3.5);
  ctx.restore();
}

function drawBikeRoad(ctx: Ctx): void {
  groundShadow(ctx, 100, 188, 74, 6.5);
  drawWheel(ctx, 54, 150, 36, 5.5, '#eef3f8', 10);
  drawWheel(ctx, 146, 150, 36, 5.5, '#eef3f8', 10);
  const frame = '#ff2d7a';
  limb(ctx, [[54, 150], [102, 150], [88, 104], [54, 150]], 4.6, frame);
  limb(ctx, [[102, 150], [127, 108], [88, 104]], 4.6, frame);
  limb(ctx, [[127, 100], [146, 150]], 5.2, frame);
  limb(ctx, [[124, 108], [127, 92]], 3.6, '#d7dee8');
  // руль-«баран»
  limb(ctx, [[127, 92], [141, 92], [146, 101], [139, 107]], 4.6, '#1a1f2b');
  oval(ctx, 86, 101, 11, 4.2, -0.08, '#161b24');
  dot(ctx, 102, 150, 5, '#cfd8e3', '#10141c', 1.5);

  // дальняя нога
  limb(ctx, [[88, 102], [102, 129]], 11, '#1b2130');
  limb(ctx, [[102, 129], [94, 155]], 8, '#d9a47a');
  drawBoot(ctx, 92, 157, '#f4f6fa');
  // ближняя нога
  limb(ctx, [[90, 104], [115, 125]], 12, '#232a3a');
  limb(ctx, [[115, 125], [110, 146]], 9, '#f2c9a5');
  drawBoot(ctx, 112, 148, '#f4f6fa');

  // туловище в наклоне, яркая джерси
  limb(ctx, [[89, 100], [118, 74]], 24, '#ff2d7a');
  limb(ctx, [[98, 93], [112, 82]], 4, '#ffffff', null);
  // дальняя рука
  limb(ctx, [[117, 78], [130, 94], [138, 102]], 7, '#d9a47a');
  // ближняя рука
  limb(ctx, [[118, 80], [134, 96], [140, 103]], 8, '#f2c9a5');
  dot(ctx, 140, 103, 3.8, '#1f2430', FIGURE_OUTLINE, 1.2);
  // голова и аэродинамический шлем
  dot(ctx, 132, 64, 10, '#f2c9a5');
  oval(ctx, 131, 56, 13.5, 7.5, -0.28, '#00e5ff');
  limb(ctx, [[138, 54], [148, 58]], 3.4, '#ffffff');
  dot(ctx, 137, 65, 1.5, '#1b1f2a', null);
}

function drawBikeMtb(ctx: Ctx): void {
  groundShadow(ctx, 100, 188, 74, 6.5);
  drawWheel(ctx, 52, 150, 36, 8.2, '#cfd8e3', 8);
  drawWheel(ctx, 148, 150, 36, 8.2, '#cfd8e3', 8);
  const frame = '#1ad17a';
  limb(ctx, [[52, 150], [102, 150], [90, 102], [52, 150]], 5, frame);
  limb(ctx, [[102, 150], [128, 106], [90, 102]], 5, frame);
  // амортизационная вилка
  limb(ctx, [[128, 100], [136, 124]], 6.5, '#e8eef5');
  limb(ctx, [[136, 122], [148, 150]], 5.5, '#1a1f2b');
  limb(ctx, [[127, 106], [130, 92]], 3.8, '#1a1f2b');
  // широкий прямой руль
  limb(ctx, [[118, 92], [162, 92]], 5.6, '#1a1f2b');
  dot(ctx, 120, 92, 3.4, '#ff7a1a', FIGURE_OUTLINE, 1.2);
  dot(ctx, 160, 92, 3.4, '#ff7a1a', FIGURE_OUTLINE, 1.2);
  oval(ctx, 88, 100, 10.5, 4.2, -0.05, '#161b24');
  dot(ctx, 102, 150, 6, '#cfd8e3', '#10141c', 1.5);

  // ноги
  limb(ctx, [[88, 102], [100, 128]], 11, '#3a3324');
  limb(ctx, [[100, 128], [92, 154]], 8.5, '#d9a47a');
  drawBoot(ctx, 90, 157, '#22262e');
  limb(ctx, [[90, 104], [112, 124]], 12, '#4a4130');
  limb(ctx, [[112, 124], [108, 146]], 9.5, '#f2c9a5');
  oval(ctx, 111, 128, 8, 6, 0.3, '#1b1f2b');
  drawBoot(ctx, 110, 149, '#22262e');

  // туловище чуть более вертикально
  limb(ctx, [[89, 100], [111, 72]], 25, '#ff7a1a');
  limb(ctx, [[96, 88], [106, 80]], 4, '#1b1f2b', null);
  // руки
  limb(ctx, [[110, 76], [122, 86], [132, 92]], 7.5, '#d9a47a');
  limb(ctx, [[112, 78], [126, 88], [138, 92]], 8.5, '#f2c9a5');
  dot(ctx, 138, 92, 4, '#1b1f2b', FIGURE_OUTLINE, 1.2);
  // голова в круглом шлеме
  dot(ctx, 123, 58, 10.5, '#f2c9a5');
  oval(ctx, 122, 51, 13, 9, -0.1, '#1f6fff');
  oval(ctx, 133, 59, 5, 4, 0.2, '#e8f1fb');
  dot(ctx, 134, 60, 1.4, '#1b1f2a', null);
  dot(ctx, 128, 60, 1.4, '#1b1f2a', null);
}

function drawBikeCity(ctx: Ctx): void {
  groundShadow(ctx, 100, 188, 74, 6.5);
  drawWheel(ctx, 54, 151, 35, 5.5, '#dfe7f0', 8);
  drawWheel(ctx, 146, 151, 35, 5.5, '#dfe7f0', 8);
  const frame = '#0fb5a5';
  // крылья
  ctx.lineCap = 'round';
  ctx.strokeStyle = frame;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(54, 151, 41, Math.PI * 1.05, Math.PI * 1.85);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(146, 151, 41, Math.PI * 1.12, Math.PI * 1.9);
  ctx.stroke();
  // рама-«складень»
  limb(ctx, [[54, 151], [102, 151], [88, 104], [54, 151]], 4.6, frame);
  limb(ctx, [[102, 151], [126, 116], [126, 102]], 5.2, frame);
  limb(ctx, [[126, 102], [146, 151]], 5, frame);
  // багажник сзади
  limb(ctx, [[34, 98], [80, 98]], 4.2, '#2b303a');
  limb(ctx, [[54, 151], [66, 98]], 3, '#2b303a');
  // руль с загибом к седоку
  limb(ctx, [[126, 100], [128, 90]], 3.6, '#cfd8e3');
  limb(ctx, [[128, 90], [114, 86]], 4.6, '#1a1f2b');
  // корзинка спереди
  rrPath(ctx, 134, 80, 32, 26, 5);
  fillStroke(ctx, '#c98a3c');
  ctx.save();
  ctx.strokeStyle = 'rgba(80,48,18,0.75)';
  ctx.lineWidth = 1.5;
  for (let i = 1; i < 4; i++) {
    ctx.beginPath();
    ctx.moveTo(134 + i * 8, 82);
    ctx.lineTo(134 + i * 8, 104);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(136, 93);
  ctx.lineTo(164, 93);
  ctx.stroke();
  ctx.restore();
  oval(ctx, 86, 100, 11, 4.2, -0.05, '#161b24');
  dot(ctx, 102, 151, 5, '#cfd8e3', '#10141c', 1.5);

  // ноги
  limb(ctx, [[88, 102], [98, 128]], 11, '#27375e');
  limb(ctx, [[98, 128], [96, 154]], 8, '#1e2c4e');
  oval(ctx, 99, 156, 8, 4, 0, '#f0f2f6');
  limb(ctx, [[90, 104], [108, 122]], 12, '#2f4373');
  limb(ctx, [[108, 122], [104, 142]], 9, '#27375e');
  oval(ctx, 107, 145, 9, 4.3, 0, '#f0f2f6');

  // прямая посадка
  limb(ctx, [[88, 100], [90, 64]], 25, '#ff5a36');
  limb(ctx, [[86, 88], [92, 88]], 4, '#ffffff', null);
  limb(ctx, [[88, 70], [98, 82], [112, 87]], 7.5, '#ff5a36');
  limb(ctx, [[92, 72], [104, 82], [116, 86]], 8, '#e0482a');
  dot(ctx, 116, 86, 4, '#f2c9a5', FIGURE_OUTLINE, 1.3);
  // голова, шляпка/шлем
  dot(ctx, 92, 47, 10.5, '#f2c9a5');
  oval(ctx, 92, 39, 13, 7, 0, '#ffd23f');
  limb(ctx, [[100, 40], [109, 42]], 4, '#ffd23f');
  dot(ctx, 98, 48, 1.5, '#1b1f2a', null);
}

function drawBikeCourier(ctx: Ctx): void {
  groundShadow(ctx, 100, 188, 74, 6.5);
  drawWheel(ctx, 54, 150, 36, 5.8, '#eef3f8', 10);
  drawWheel(ctx, 146, 150, 36, 5.8, '#eef3f8', 10);
  // большой короб-рюкзак курьера
  rrPath(ctx, 40, 42, 54, 62, 7);
  fillStroke(ctx, '#ffd400', FIGURE_OUTLINE, 2.2);
  rrPath(ctx, 40, 58, 54, 10, 0);
  fillStroke(ctx, '#ffffff', FIGURE_OUTLINE, 1.4);
  limb(ctx, [[50, 48], [68, 48]], 4, '#1b1f2b', null);
  limb(ctx, [[58, 48], [58, 60]], 4, '#ffd400', null);
  limb(ctx, [[52, 84], [82, 84]], 4.5, '#1b1f2b', null);
  limb(ctx, [[52, 94], [78, 94]], 4.5, '#1b1f2b', null);

  const frame = '#1f8fff';
  limb(ctx, [[54, 150], [102, 150], [88, 104], [54, 150]], 4.6, frame);
  limb(ctx, [[102, 150], [127, 108], [88, 104]], 4.6, frame);
  limb(ctx, [[127, 100], [146, 150]], 5.2, frame);
  limb(ctx, [[124, 108], [127, 92]], 3.6, '#d7dee8');
  limb(ctx, [[127, 92], [141, 92], [146, 101], [139, 107]], 4.6, '#1a1f2b');
  oval(ctx, 86, 101, 11, 4.2, -0.08, '#161b24');
  dot(ctx, 102, 150, 5, '#cfd8e3', '#10141c', 1.5);

  limb(ctx, [[88, 102], [102, 129]], 11, '#1b2130');
  limb(ctx, [[102, 129], [94, 155]], 8, '#d9a47a');
  drawBoot(ctx, 92, 157, '#f4f6fa');
  limb(ctx, [[90, 104], [115, 125]], 12, '#232a3a');
  limb(ctx, [[115, 125], [110, 146]], 9, '#f2c9a5');
  drawBoot(ctx, 112, 148, '#f4f6fa');

  limb(ctx, [[90, 100], [117, 77]], 24, '#1f8fff');
  limb(ctx, [[97, 95], [111, 84]], 4, '#ffd400', null);
  // лямка рюкзака
  limb(ctx, [[102, 88], [92, 96]], 5, '#1b1f2b');
  limb(ctx, [[117, 79], [131, 95], [138, 102]], 7, '#d9a47a');
  limb(ctx, [[118, 81], [134, 97], [140, 103]], 8, '#f2c9a5');
  dot(ctx, 140, 103, 3.8, '#1f2430', FIGURE_OUTLINE, 1.2);
  dot(ctx, 132, 65, 10, '#f2c9a5');
  oval(ctx, 132, 58, 12.5, 6.5, -0.15, '#ffffff');
  limb(ctx, [[138, 58], [148, 61]], 3.4, '#1b1f2b');
  dot(ctx, 137, 66, 1.5, '#1b1f2a', null);
}

function drawFootHiker(ctx: Ctx): void {
  groundShadow(ctx, 80, 190, 42, 6);
  // дальняя палка
  limb(ctx, [[70, 106], [62, 186]], 2.6, '#cfd8e3', '#1b2029', 2);
  // ноги
  limb(ctx, [[74, 116], [64, 150]], 13, '#4d5f2f');
  limb(ctx, [[64, 150], [54, 182]], 10, '#3d4d25');
  drawBoot(ctx, 52, 187, '#6b4226');
  limb(ctx, [[82, 114], [94, 148]], 14, '#6b8038');
  limb(ctx, [[94, 148], [103, 180]], 11, '#5a6c30');
  drawBoot(ctx, 104, 186, '#7a4c2c');

  // большой рюкзак
  rrPath(ctx, 34, 48, 50, 70, 10);
  fillStroke(ctx, '#ff6a2b', FIGURE_OUTLINE, 2);
  rrPath(ctx, 34, 86, 15, 26, 5);
  fillStroke(ctx, '#d94d12');
  // коврик сверху
  rrPath(ctx, 38, 36, 48, 15, 7);
  fillStroke(ctx, '#19b3a6');
  ctx.save();
  ctx.strokeStyle = 'rgba(10,40,38,0.6)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(60, 37);
  ctx.lineTo(60, 50);
  ctx.moveTo(68, 37);
  ctx.lineTo(68, 50);
  ctx.stroke();
  ctx.restore();

  // куртка
  limb(ctx, [[80, 112], [86, 72]], 26, '#1fa36b');
  limb(ctx, [[74, 78], [86, 94]], 4.5, '#2b2f3a');
  // голова и жёлтая кепка
  dot(ctx, 94, 53, 11.5, '#f2c9a5');
  oval(ctx, 93, 45, 13, 7.5, -0.08, '#ffd23f');
  limb(ctx, [[102, 46], [112, 46]], 4, '#ffd23f');
  dot(ctx, 100, 54, 1.5, '#1b1f2a', null);

  // руки и треккинговые палки
  limb(ctx, [[80, 82], [72, 98], [70, 106]], 8, '#178556');
  dot(ctx, 70, 107, 3.8, '#f2c9a5', FIGURE_OUTLINE, 1.2);
  limb(ctx, [[88, 80], [102, 98], [108, 110]], 9, '#1fa36b');
  dot(ctx, 108, 111, 4, '#f2c9a5', FIGURE_OUTLINE, 1.2);
  limb(ctx, [[108, 111], [118, 186]], 2.8, '#eef3f8', '#1b2029', 2);
  oval(ctx, 117, 181, 4.5, 2, -0.3, '#1b1f2b', null);
}

/** Лыжник классическим ходом (плоская фигурка для слоя «Транспорт»). */
function drawFootSkier(ctx: Ctx): void {
  groundShadow(ctx, 112, 190, 80, 5.5);
  // лыжи
  limb(ctx, [[18, 186], [128, 184]], 6, '#1f6fd0', '#0d1b33', 1.8);
  limb(ctx, [[30, 190], [178, 188], [196, 178]], 6, '#f05a3c', '#0d1b33', 1.8);
  // дальняя палка
  limb(ctx, [[92, 108], [60, 176]], 2.6, '#cfd8e3', '#1b2029', 1.8);
  // ноги
  limb(ctx, [[108, 120], [112, 150], [112, 178]], 13, '#233a6b');
  oval(ctx, 116, 180, 8, 4.3, 0, '#1b1f2a');
  limb(ctx, [[116, 118], [136, 146], [150, 174]], 14, '#2e4f8f');
  oval(ctx, 154, 176, 8.5, 4.5, 0, '#1b1f2a');
  // куртка (наклон вперёд)
  limb(ctx, [[110, 120], [130, 76]], 26, '#ff8a2a', '#141923', 2);
  limb(ctx, [[118, 98], [132, 98]], 5, '#f2f4f8', null);
  // рюкзак
  rrPath(ctx, 100, 74, 26, 34, 8);
  fillStroke(ctx, '#1971c2');
  // руки и палки
  limb(ctx, [[126, 84], [112, 104], [100, 116]], 8.5, '#e0701a');
  dot(ctx, 99, 117, 4, '#f2c9a5', FIGURE_OUTLINE, 1.2);
  limb(ctx, [[100, 117], [116, 176]], 2.8, '#eef3f8', '#1b2029', 1.8);
  limb(ctx, [[130, 82], [148, 94], [160, 100]], 9, '#ff8a2a');
  dot(ctx, 161, 101, 4.2, '#f2c9a5', FIGURE_OUTLINE, 1.2);
  limb(ctx, [[160, 101], [144, 172]], 2.8, '#eef3f8', '#1b2029', 1.8);
  // голова, шапка и очки
  dot(ctx, 142, 58, 11.5, '#f2c9a5');
  oval(ctx, 140, 51, 12.5, 8, 0.1, '#d9383a');
  dot(ctx, 140, 46, 4.5, '#f2f4f8', null);
  oval(ctx, 148, 58, 7, 2.6, 0.1, '#1b1f2a', null);
}

function drawFootWalker(ctx: Ctx): void {
  groundShadow(ctx, 65, 190, 31, 5.5);
  // рюкзак
  rrPath(ctx, 34, 74, 30, 44, 8);
  fillStroke(ctx, '#ff8f1f');
  rrPath(ctx, 37, 94, 20, 18, 5);
  fillStroke(ctx, '#e06f0a');
  // ноги
  limb(ctx, [[58, 118], [48, 150]], 12, '#244b91');
  limb(ctx, [[48, 150], [42, 182]], 9, '#1d3f7c');
  oval(ctx, 41, 186, 9, 4.3, 0, '#f2f4f8');
  limb(ctx, [[68, 116], [80, 148]], 13, '#2e5aac');
  limb(ctx, [[80, 148], [89, 180]], 10, '#244b91');
  oval(ctx, 91, 185, 9.5, 4.5, 0, '#f2f4f8');
  // куртка
  limb(ctx, [[64, 114], [68, 72]], 24, '#1fb6c9');
  limb(ctx, [[62, 88], [68, 88]], 4, '#ffffff', null);
  // руки
  limb(ctx, [[64, 80], [54, 100], [52, 114]], 8, '#168b99');
  dot(ctx, 52, 115, 3.8, '#f2c9a5', FIGURE_OUTLINE, 1.2);
  limb(ctx, [[70, 80], [84, 98], [95, 111]], 8.5, '#1fb6c9');
  dot(ctx, 96, 112, 4, '#f2c9a5', FIGURE_OUTLINE, 1.2);
  // голова
  dot(ctx, 74, 52, 11.5, '#f2c9a5');
  oval(ctx, 73, 45, 12.5, 8, -0.1, '#3b2a20');
  dot(ctx, 81, 52, 1.5, '#1b1f2a', null);
}

function drawFootDog(ctx: Ctx): void {
  groundShadow(ctx, 62, 190, 32, 5.5);
  groundShadow(ctx, 140, 190, 31, 5.5);
  // собака: хвост
  limb(ctx, [[39, 138], [30, 122], [22, 108]], 6, '#e0a040');
  // дальние лапы
  limb(ctx, [[72, 152], [68, 184]], 6, '#b87d24');
  limb(ctx, [[46, 152], [42, 184]], 6, '#b87d24');
  // туловище
  oval(ctx, 62, 142, 28, 14.5, 0.02, '#e0a040');
  // ближние лапы
  limb(ctx, [[82, 150], [82, 184]], 6.5, '#e0a040');
  limb(ctx, [[52, 150], [50, 184]], 6.5, '#e0a040');
  oval(ctx, 82, 186, 6, 3, 0, '#5b3a18', null);
  oval(ctx, 50, 186, 6, 3, 0, '#5b3a18', null);
  // голова с ухом и мордой
  oval(ctx, 82, 126, 4.5, 8.5, 0.55, '#8a5a22');
  dot(ctx, 88, 128, 10, '#e0a040');
  oval(ctx, 99, 132, 8, 5.5, 0.12, '#e0a040');
  dot(ctx, 106, 131, 2.3, '#1b1f2a', null);
  dot(ctx, 90, 126, 1.6, '#1b1f2a', null);
  // ошейник
  limb(ctx, [[80, 134], [88, 139]], 4, '#e53935', FIGURE_OUTLINE, 2);
  // поводок
  ctx.save();
  ctx.strokeStyle = '#ff4d4d';
  ctx.lineWidth = 2.6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(84, 134);
  ctx.quadraticCurveTo(90, 114, 102, 102);
  ctx.stroke();
  ctx.restore();

  // человек (идёт влево, к собаке)
  limb(ctx, [[136, 116], [128, 150]], 12, '#2b3a67');
  limb(ctx, [[128, 150], [122, 182]], 9, '#23315a');
  oval(ctx, 121, 186, 9, 4.3, 0, '#f2f4f8');
  limb(ctx, [[144, 116], [154, 148]], 13, '#34467a');
  limb(ctx, [[154, 148], [160, 180]], 10, '#2b3a67');
  oval(ctx, 162, 185, 9.5, 4.5, 0, '#f2f4f8');
  // маленький рюкзак сзади
  rrPath(ctx, 148, 80, 20, 32, 7);
  fillStroke(ctx, '#16c7b8');
  // куртка
  limb(ctx, [[138, 114], [136, 72]], 24, '#a14bff');
  limb(ctx, [[148, 90], [136, 90]], 4, '#ffd23f', null);
  // рука с поводком
  limb(ctx, [[132, 80], [116, 92], [102, 102]], 8.5, '#a14bff');
  dot(ctx, 102, 102, 4, '#f2c9a5', FIGURE_OUTLINE, 1.2);
  // голова и шапка
  dot(ctx, 136, 52, 11.5, '#f2c9a5');
  oval(ctx, 136, 44, 12.5, 8, 0, '#ffd23f');
  dot(ctx, 136, 35, 4.5, '#ffd23f');
  dot(ctx, 130, 52, 1.5, '#1b1f2a', null);
}

interface HorsePalette {
  coat: string;
  shade: string;
  mane: string;
  lower: string;
  jersey: string;
  helmet: string;
  pad: string;
}

const HORSE_PALETTES: Record<'horse-bay' | 'horse-grey' | 'horse-black', HorsePalette> = {
  'horse-bay': {
    coat: '#9a5522', shade: '#7a3f15', mane: '#231913', lower: '#2b1c12',
    jersey: '#1e7bff', helmet: '#f5f7fa', pad: '#1f4fa8',
  },
  'horse-grey': {
    coat: '#d4dae0', shade: '#aeb8c2', mane: '#f1f4f7', lower: '#8d98a3',
    jersey: '#e53935', helmet: '#1b1f2b', pad: '#ffd23f',
  },
  'horse-black': {
    coat: '#30323c', shade: '#1f2129', mane: '#0f1015', lower: '#15161b',
    jersey: '#ffd23f', helmet: '#e53935', pad: '#e53935',
  },
};

function drawHorse(ctx: Ctx, pal: HorsePalette): void {
  groundShadow(ctx, 128, 190, 86, 8);
  // хвост
  limb(ctx, [[76, 116], [60, 128], [52, 152], [47, 176]], 9, pal.mane);
  // дальние ноги
  limb(ctx, [[86, 130], [72, 154], [74, 166]], 10, pal.shade);
  limb(ctx, [[74, 164], [76, 184]], 8.5, pal.lower);
  limb(ctx, [[158, 124], [165, 148], [163, 162]], 10, pal.shade);
  limb(ctx, [[163, 160], [162, 184]], 8.5, pal.lower);
  // круп и корпус
  oval(ctx, 120, 118, 52, 26, -0.05, pal.coat, FIGURE_OUTLINE, 2.2);
  // ближние ноги
  limb(ctx, [[92, 132], [80, 156], [82, 166]], 11, pal.coat);
  limb(ctx, [[82, 164], [84, 184]], 9.5, pal.lower);
  limb(ctx, [[152, 126], [156, 152], [167, 168]], 11, pal.coat);
  limb(ctx, [[164, 166], [171, 183]], 9.5, pal.lower);
  // копыта
  rrPath(ctx, 71, 183, 13, 6, 2);
  fillStroke(ctx, '#11141a', null);
  rrPath(ctx, 157, 182, 13, 6, 2);
  fillStroke(ctx, '#11141a', null);
  rrPath(ctx, 79, 183, 14, 6, 2);
  fillStroke(ctx, '#11141a', null);
  rrPath(ctx, 165, 182, 14, 6, 2);
  fillStroke(ctx, '#11141a', null);

  // шея и голова
  limb(ctx, [[160, 112], [190, 72]], 22, pal.coat, FIGURE_OUTLINE, 3);
  // грива вдоль шеи
  limb(ctx, [[156, 106], [167, 90], [180, 71], [190, 58]], 8, pal.mane);
  oval(ctx, 195, 68, 16, 10.5, -0.32, pal.coat, FIGURE_OUTLINE, 2);
  oval(ctx, 211, 79, 9, 6.2, 0.42, pal.coat, FIGURE_OUTLINE, 2);
  // ухо
  ctx.beginPath();
  ctx.moveTo(185, 60);
  ctx.lineTo(189, 47);
  ctx.lineTo(194, 58);
  ctx.closePath();
  fillStroke(ctx, pal.coat, FIGURE_OUTLINE, 1.8);
  dot(ctx, 198, 68, 1.8, '#101218', null);
  dot(ctx, 217, 81, 1.4, '#101218', null);
  // чуть блика на крупе для объёма
  oval(ctx, 112, 108, 30, 10, -0.08, 'rgba(255,255,255,0.12)', null);

  // вальтрап и седло
  oval(ctx, 124, 97, 22, 10, -0.05, pal.pad, FIGURE_OUTLINE, 1.8);
  oval(ctx, 122, 92, 15, 6.5, -0.05, '#2a1c14', FIGURE_OUTLINE, 1.8);

  // всадник
  // нога: бриджи и сапог
  limb(ctx, [[124, 96], [138, 118]], 11, '#f0ead8');
  limb(ctx, [[138, 118], [136, 146]], 9.5, '#15171d');
  oval(ctx, 140, 150, 8, 4, 0.15, '#15171d', FIGURE_OUTLINE, 1.5);
  // корпус
  limb(ctx, [[124, 94], [136, 60]], 21, pal.jersey);
  limb(ctx, [[129, 80], [134, 72]], 4, '#ffffff', null);
  // рука
  limb(ctx, [[134, 66], [146, 78], [157, 86]], 7.8, pal.jersey);
  dot(ctx, 158, 87, 3.4, '#1f2430', FIGURE_OUTLINE, 1.2);
  // поводья
  ctx.save();
  ctx.strokeStyle = '#3a2415';
  ctx.lineWidth = 1.8;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(158, 87);
  ctx.quadraticCurveTo(186, 86, 214, 80);
  ctx.stroke();
  ctx.restore();
  // голова и шлем
  dot(ctx, 147, 48, 9.8, '#f2c9a5');
  oval(ctx, 146, 41, 11.5, 7.2, -0.08, pal.helmet);
  limb(ctx, [[153, 42], [162, 44]], 3.6, pal.helmet);
  dot(ctx, 152, 49, 1.4, '#1b1f2a', null);
}

function drawFigureCanvas(kind: FigureKind): HTMLCanvasElement {
  const spec = FIGURE_SPEC[kind];
  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = spec.cw * scale;
  canvas.height = spec.ch * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(scale, scale);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (kind === 'bike-road') drawBikeRoad(ctx);
  else if (kind === 'bike-mtb') drawBikeMtb(ctx);
  else if (kind === 'bike-city') drawBikeCity(ctx);
  else if (kind === 'bike-courier') drawBikeCourier(ctx);
  else if (kind === 'foot-hiker') drawFootHiker(ctx);
  else if (kind === 'foot-walker') drawFootWalker(ctx);
  else if (kind === 'foot-dog') drawFootDog(ctx);
  else if (kind === 'ski-classic') drawFootSkier(ctx);
  else drawHorse(ctx, HORSE_PALETTES[kind]);
  return canvas;
}

/** Линия маршрута в локальных координатах Mercator относительно ORIGIN. */
interface FleetPath {
  xs: Float64Array;
  ys: Float64Array;
  /** Высота над землёй в точках линии, м: мосты >0, тоннели/подземные уровни <0 (с плавными рампами). */
  alts: Float64Array;
  cum: Float64Array;
  total: number;
  /** Сколько единиц Mercator приходится на 1 метр на широте маршрута. */
  unit: number;
  /** Расстояния вдоль пути до остановок маршрута, м (отсортированы). */
  stops: number[];
  /** 1 — отрезок по двухсторонней улице (модельку нужно смещать к своей стороне), 0 — oneway. */
  segmentTwoWay: Uint8Array;
  /** Ширина проезжей части и полосы (м) для каждого отрезка. */
  segmentRoadWidthM: Float32Array;
  segmentLaneWidthM: Float32Array;
}

interface FleetVehicle {
  /** Стабильный ключ модельки: group.key + '#' + индекс. */
  id: string;
  key: string;
  index: number;
  /** Вид модельки (транспорт или плоская фигурка). */
  kind: VehicleKind;
  root: THREE.Group;
  holder: THREE.Group;
  /** Группа модели внутри holder — для наклона на рампах мостов/спусков. */
  pitchGroup?: THREE.Group;
  /** Плоский спрайт-билборд (только для вело/пеших/конных). */
  sprite?: THREE.Mesh;
  /** Билборд с сокращённым названием маршрута над транспортом. */
  label?: THREE.Mesh;
  /** Половина длины модельки для зоны захвата, м. */
  halfLength: number;
  /** Базовый масштаб кольца-подсветки относительно кольца транспорта. */
  ringScale: number;
  ring: THREE.Mesh;
  path: FleetPath;
  /** Текущее смещение по маршруту, м. */
  offset: number;
  speed: number;
  /** Текущая скорость движения (м/с, с плавным разгоном/торможением). */
  currentSpeed: number;
  /** Оставшееся время стоянки на остановке, с. */
  dwellLeft: number;
  /** Индекс следующей остановки в path.stops. */
  nextStopIndex: number;
  /** Плоская проекция на земле для подземных участков (мосты/тоннели/метро). */
  projection?: THREE.Group;
  projectionMat?: THREE.MeshBasicMaterial;
  /** Базовая локальная высота таблички маршрута (м) и кольца слежения. */
  labelBaseZ?: number;
  ringBaseZ?: number;
  /** Текущее положение вдоль линии (м от начала), курс (градусы от севера), высота (м) и координаты. */
  dist: number;
  heading: number;
  altitude: number;
  lon: number;
  lat: number;
}

/** Ближайшее расстояние вдоль линии (м) от точки в локальных Mercator-координатах. */
function nearestDistanceOnPath(path: FleetPath, x: number, y: number): number | null {
  const n = Math.min(path.xs.length, path.ys.length, path.cum.length);
  if (n < 2) return null;
  let best = Infinity;
  let bestDist = 0;
  for (let i = 1; i < n; i++) {
    const ax = path.xs[i - 1];
    const ay = path.ys[i - 1];
    const bx = path.xs[i];
    const by = path.ys[i];
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = ax + dx * t;
    const py = ay + dy * t;
    const d = Math.hypot(x - px, y - py);
    if (d < best) {
      best = d;
      bestDist = path.cum[i - 1] + (path.cum[i] - path.cum[i - 1]) * t;
    }
  }
  return Number.isFinite(best) ? bestDist : null;
}

/** Ближайшая точка пути к локальной Mercator-точке: расстояние вдоль пути и отклонение в метрах. */
function nearestPointOnPathProjection(path: FleetPath, x: number, y: number): { along: number; distanceMeters: number } | null {
  const n = Math.min(path.xs.length, path.ys.length, path.cum.length);
  if (n < 2) return null;
  let best = Infinity;
  let bestAlong = 0;
  for (let i = 1; i < n; i++) {
    const ax = path.xs[i - 1];
    const ay = path.ys[i - 1];
    const bx = path.xs[i];
    const by = path.ys[i];
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = ax + dx * t;
    const py = ay + dy * t;
    const d = Math.hypot(x - px, y - py);
    if (d < best) {
      best = d;
      bestAlong = path.cum[i - 1] + (path.cum[i] - path.cum[i - 1]) * t;
    }
  }
  if (!Number.isFinite(best)) return null;
  return { along: bestAlong, distanceMeters: best / Math.max(1e-12, path.unit) };
}

export interface FleetPick {
  /** Стабильный ключ модельки (group.key + '#' + индекс). */
  id: string;
  /** Ключ маршрута (RouteGroup.key). */
  key: string;
  index: number;
  distancePx: number;
}

export interface FleetFollowState {
  id: string;
  key: string;
  index: number;
  lon: number;
  lat: number;
  /** Курс по часовой стрелке от севера, градусы 0..360. */
  heading: number;
  /** Высота полотна над землёй (м): мост >0, тоннель <0. */
  altitude: number;
  /** Пройденная дистанция по линии маршрута, м. */
  distance: number;
  total: number;
}

function pointSegmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function longestLine(lines: RouteLineDetailed[]): { coords: LonLat[]; segmentLevels: number[]; segmentOneway: boolean[]; segmentRoadWidthM: number[]; segmentLaneWidthM: number[]; length: number } | null {
  let best: RouteLineDetailed | null = null;
  let bestLen = 0;
  for (const line of lines) {
    const coords = line.coords;
    if (coords.length < 2) continue;
    let len = 0;
    for (let i = 1; i < coords.length; i++) len += distanceMeters(coords[i - 1], coords[i]);
    if (len > bestLen) {
      bestLen = len;
      best = line;
    }
  }
  return best ? {
    coords: best.coords, segmentLevels: best.segmentLevels, segmentOneway: best.segmentOneway ?? [],
    segmentRoadWidthM: best.segmentRoadWidthM ?? [], segmentLaneWidthM: best.segmentLaneWidthM ?? [], length: bestLen,
  } : null;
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
  private pendingOrigin: MercatorCoordinate | null = null;
  private vehicles: FleetVehicle[] = [];
  private active = false;
  private visible = false;
  private rafId: number | null = null;
  private lastRepaint = 0;
  private paused = false;
  /** Оценка периода кадров дисплея (мс), чтобы не дёргать repaint на высокогерцовых мониторах. */
  private rafFrameMs = 16.7;
  private rafLastTs = 0;
  private rafFrameCount = 0;
  private startTime = 0;
  /** Левостороннее движение в стране: на двухсторонних улицах смещаем модельки влево. */
  private leftHandTraffic = false;
  /** Множитель скорости из чипов «Просмотра» (1 = обычная). */
  private speedFactor = 1;
  private lastPoseTime = 0;
  private signature = '';
  private followedId: string | null = null;
  /** Скрыть ведомую модель (вид из-за руля: камера внутри транспорта). */
  private followedHidden = false;
  /** Клип-плоскость подземного слоя: чуть ниже земли (на 1 м в локальных единицах). */
  private clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);

  private geometries = new Map<string, { body: THREE.BufferGeometry; details: THREE.BufferGeometry }>();
  /** Плоские фигурки: общий quad и материалы с canvas-текстурами по видам. */
  private planeGeo = new THREE.PlaneGeometry(1, 1);
  private figureMaterials = new Map<FigureKind, THREE.MeshBasicMaterial>();
  private figureTextures = new Map<FigureKind, THREE.CanvasTexture>();
  /** Кольцо-подсветка под ведомой моделькой (радиус в метрах, масштаб root — метры). */
  private ringGeo = new THREE.RingGeometry(7.6, 9.6, 40);
  private highlightMat = new THREE.MeshBasicMaterial({
    color: 0xffe066, transparent: true, opacity: 0.9, side: THREE.DoubleSide,
  });
  private ballGeo = new THREE.SphereGeometry(1, 14, 10);
  /** Таблички маршрутов над транспортом: геометрия общая, текстуры/материалы кэшируются по надписи. */
  private labelGeo = new THREE.PlaneGeometry(1, 1);
  private labelMats = new Map<string, THREE.MeshBasicMaterial>();
  private labelTextures = new Map<string, THREE.CanvasTexture>();
  /** Боковая надпись «Это электробус.» для электробусов в общем просмотре. */
  private ebusSideTex = createEbusSideTexture();
  private ebusSideMat = createEbusSideMaterial(this.ebusSideTex);
  private ebusSideGeo = new THREE.PlaneGeometry(EBUS_SIDE_WIDTH, EBUS_SIDE_HEIGHT);
  /** Номер маршрута на крыше транспорта. */
  private roofLabelGeo = new THREE.PlaneGeometry(ROOF_LABEL_WIDTH, ROOF_LABEL_HEIGHT);
  private roofLabelMats = new Map<string, THREE.MeshBasicMaterial>();
  private roofLabelTextures = new Map<string, THREE.CanvasTexture>();
  /** Кузов с небольшим сдвигом в глубину: детали (окна/крыша/колёса) всегда поверх него. */
  private roofLabelMaterial(text: string): THREE.MeshBasicMaterial {
    let mat = this.roofLabelMats.get(text);
    if (!mat) {
      const tex = createRoofLabelTexture(text);
      mat = createRoofLabelMaterial(tex);
      this.roofLabelTextures.set(text, tex);
      this.roofLabelMats.set(text, mat);
    }
    return mat;
  }

  private bodyMat = new THREE.MeshBasicMaterial({
    vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  private detailMat = new THREE.MeshBasicMaterial({ vertexColors: true });
  private ballMats = new Map<string, THREE.MeshBasicMaterial>();

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    // 3D-модель под землёй (тоннель/метро) отсекается плоскостью чуть ниже земли:
    // она плавно «уходит» в портал, а на поверхности остаётся её плоская проекция.
    this.renderer.clippingPlanes = [this.clipPlane];
    this.active = true;
    this.syncAnimation();
  }

  onRemove(): void {
    this.active = false;
    this.stopAnimation();
    this.clearVehicles();
    for (const geo of this.geometries.values()) {
      geo.body.dispose();
      geo.details.dispose();
    }
    this.geometries.clear();
    for (const mat of this.figureMaterials.values()) mat.dispose();
    this.figureMaterials.clear();
    for (const tex of this.figureTextures.values()) tex.dispose();
    this.figureTextures.clear();
    this.planeGeo.dispose();
    for (const mat of this.labelMats.values()) mat.dispose();
    this.labelMats.clear();
    for (const tex of this.labelTextures.values()) tex.dispose();
    this.labelTextures.clear();
    this.labelGeo.dispose();
    this.ebusSideGeo.dispose();
    this.ebusSideMat.dispose();
    this.ebusSideTex.dispose();
    this.roofLabelGeo.dispose();
    for (const mat of this.roofLabelMats.values()) mat.dispose();
    this.roofLabelMats.clear();
    for (const tex of this.roofLabelTextures.values()) tex.dispose();
    this.roofLabelTextures.clear();
    this.ballGeo.dispose();
    this.ringGeo.dispose();
    this.highlightMat.dispose();
    this.bodyMat.dispose();
    this.detailMat.dispose();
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
    const candidates: { group: RouteGroup; coords: LonLat[]; elevations: number[]; segmentOneway: boolean[]; segmentRoadWidthM: number[]; segmentLaneWidthM: number[]; length: number; livery: VehicleLivery; railKind: RailTrainKind | null; stops: LonLat[] }[] = [];
    for (const group of groups) {
      const lines = routeLinesDetailed(group.relation, data);
      let lineCount = 0;
      let points = 0;
      let length = 0;
      for (const line of lines) {
        const coords = line.coords;
        if (coords.length < 2) continue;
        lineCount += 1;
        points += coords.length;
        for (let i = 1; i < coords.length; i++) length += distanceMeters(coords[i - 1], coords[i]);
      }
      const osmColors = group.osmColors ?? [];
      const stopPointsAll: LonLat[] = [];
      for (const member of group.relation.members) {
        if (member.type !== 'node') continue;
        if (!/^stop($|_)/.test(member.role)) continue;
        const node = data.nodes.get(member.ref);
        if (!node) continue;
        stopPointsAll.push([node.lon, node.lat]);
      }
      if (stopPointsAll.length === 0) {
        for (const member of group.relation.members) {
          if (member.type !== 'node') continue;
          if (!/^platform($|_)/.test(member.role)) continue;
          const node = data.nodes.get(member.ref);
          if (node) stopPointsAll.push([node.lon, node.lat]);
        }
      }
      const stopHash = stopPointsAll.reduce((acc, point) => {
        let h = acc;
        h = Math.imul(h ^ Math.round(point[0] * 1e5), 16777619) >>> 0;
        h = Math.imul(h ^ Math.round(point[1] * 1e5), 16777619) >>> 0;
        return h;
      }, 2166136261);
      const best = longestLine(lines);
      const livery = liveryForGroup(group, best?.coords[0] ?? lines[0]?.coords[0] ?? null);
      // Мосты (layer>0): транспорт поднимается на высоту моста с плавными рампами.
      let elevatedCoords: LonLat[] | null = null;
      let elevations: number[] | null = null;
      let elevatedOneway: boolean[] = [];
      let elevatedRoadWidthM: number[] = [];
      let elevatedLaneWidthM: number[] = [];
      let elevationKey = '';
      if (best) {
        const elevated = elevateRouteLine(best.coords, best.segmentLevels);
        elevatedCoords = elevated.coords;
        elevations = elevated.elevations;
        elevatedOneway = elevated.segmentSources.map((src) => best.segmentOneway?.[src] === true);
        elevatedRoadWidthM = elevated.segmentSources.map((src) => best.segmentRoadWidthM?.[src] ?? 0);
        elevatedLaneWidthM = elevated.segmentSources.map((src) => best.segmentLaneWidthM?.[src] ?? 0);
        if (elevated.maxElevation > 0 || elevated.minElevation < 0) {
          elevationKey = Math.round(elevated.maxElevation * 10) + ':'
            + Math.round(elevated.minElevation * 10) + ':' + elevated.coords.length;
        }
      }
      sigParts.push([
        group.relation.id, group.mode, group.key, group.relation.tags.route ?? '',
        group.relation.tags.network ?? '', group.relation.tags.operator ?? '',
        osmColors.join(','), (group.bulbColors ?? []).join('|'),
        livery.body, livery.roof ?? '', lineCount, points, Math.round(length),
        isRailMode(group.mode) ? railTrainKind(group, data) ?? '' : '', elevationKey,
        stopPointsAll.length + ':' + stopHash,
        (best?.segmentOneway ?? []).map((flag) => flag ? '1' : '0').join(''),
        (best?.segmentRoadWidthM ?? []).map((w) => Math.round(w * 10)).join(','),
      ].join(':'));
      if (best && best.length >= MIN_PATH_METERS && elevatedCoords && elevations) {
        const railKind = isRailMode(group.mode) ? railTrainKind(group, data) : null;
        candidates.push({ group, coords: elevatedCoords, elevations, segmentOneway: elevatedOneway, segmentRoadWidthM: elevatedRoadWidthM, segmentLaneWidthM: elevatedLaneWidthM, length: best.length, livery, railKind, stops: stopPointsAll });
      }
    }
    const signature = sigParts.join('|');
    if (signature === this.signature) return;
    this.signature = signature;
    // Origin меняем только при переезде в другой город (далеко от текущего),
    // и применяем уже после сохранения старых позиций в rebuild(): иначе старые
    // локальные координаты складывались с новым origin и модельки телепортировались.
    this.pendingOrigin = null;
    if (this.map) {
      const center = this.map.getCenter();
      const next = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
      if (Math.abs(next.x - this.origin.x) > 0.001 || Math.abs(next.y - this.origin.y) > 0.001) {
        this.pendingOrigin = next;
      }
    } else if (candidates.length > 0 && candidates[0].coords.length > 0) {
      const c0 = candidates[0].coords[0];
      const next = MercatorCoordinate.fromLngLat([c0[0], c0[1]], 0);
      if (Math.abs(next.x - this.origin.x) > 0.001 || Math.abs(next.y - this.origin.y) > 0.001) {
        this.pendingOrigin = next;
      }
    }
    this.rebuild(candidates);
    this.map?.triggerRepaint();
  }

  private buildPath(coords: LonLat[], elevations: number[], stops: LonLat[] = [], segmentOneway: boolean[] = [], segmentRoadWidthM: number[] = [], segmentLaneWidthM: number[] = []): FleetPath | null {
    const n = coords.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    const alts = new Float64Array(n);
    const cum = new Float64Array(n);
    const segmentTwoWay = new Uint8Array(Math.max(0, n - 1));
    const roadWidths = new Float32Array(Math.max(0, n - 1));
    const laneWidths = new Float32Array(Math.max(0, n - 1));
    let total = 0;
    for (let i = 0; i < n; i++) {
      const m = MercatorCoordinate.fromLngLat(coords[i] as [number, number], 0);
      xs[i] = m.x - this.origin.x;
      ys[i] = m.y - this.origin.y;
      alts[i] = elevations[i] ?? 0;
      if (i > 0) {
        total += distanceMeters(coords[i - 1], coords[i]);
        segmentTwoWay[i - 1] = segmentOneway[i - 1] === true ? 0 : 1;
        roadWidths[i - 1] = segmentRoadWidthM[i - 1] ?? 0;
        laneWidths[i - 1] = segmentLaneWidthM[i - 1] ?? 0;
      }
      cum[i] = total;
    }
    if (total < MIN_PATH_METERS) return null;
    const m0 = MercatorCoordinate.fromLngLat(coords[0] as [number, number], 0);
    const path: FleetPath = {
      xs, ys, alts, cum, total, unit: m0.meterInMercatorCoordinateUnits(), stops: [],
      segmentTwoWay, segmentRoadWidthM: roadWidths, segmentLaneWidthM: laneWidths,
    };
    // Остановки маршрута проецируем на путь и храним расстояния вдоль него.
    const stopDistances: number[] = [];
    for (const stop of stops) {
      const sm = MercatorCoordinate.fromLngLat(stop as [number, number], 0);
      const nearest = nearestPointOnPathProjection(path, sm.x - this.origin.x, sm.y - this.origin.y);
      if (!nearest) continue;
      if (nearest.distanceMeters > 80) continue;
      let d = nearest.along;
      if (d >= total - 0.5) d = 0;
      if (stopDistances.some((existing) => Math.abs(existing - d) < 3 || Math.abs(existing - d + total) < 3 || Math.abs(existing - d - total) < 3)) continue;
      stopDistances.push(d);
    }
    stopDistances.sort((a, b) => a - b);
    path.stops = stopDistances;
    return path;
  }

  /** Подсветить ведомую модельку кольцом; null — снять подсветку. */
  setFollowed(id: string | null): void {
    if (this.followedId === id) return;
    this.followedId = id;
    this.applyFollowHighlight();
    this.updatePoses(performance.now());
    this.map?.triggerRepaint();
  }

  /** Вид из-за руля: скрыть ведомую модель, остальные остаются на карте. */
  setFollowedHidden(hidden: boolean): void {
    if (this.followedHidden === hidden) return;
    this.followedHidden = hidden;
    this.applyFollowHighlight();
    this.updatePoses(performance.now());
    this.map?.triggerRepaint();
  }

  getFollowed(): string | null {
    return this.followedId;
  }

  private applyFollowHighlight(): void {
    for (const vehicle of this.vehicles) {
      vehicle.ring.visible = vehicle.id === this.followedId;
      if (!vehicle.ring.visible) vehicle.ring.scale.setScalar(vehicle.ringScale);
    }
  }

  /** Текущее положение ведомой модельки (или null, если её нет / слой скрыт). */
  /** Текущая скорость (м/с) в масштабе просмотра: у сопровождаемой модели или средняя по видимым. */
  currentSpeedMps(): number {
    if (this.vehicles.length === 0) return 0;
    const followed = this.followedId ? this.vehicles.find((v) => v.id === this.followedId) : null;
    if (followed) return followed.speed * this.speedFactor;
    let sum = 0; let count = 0;
    for (const v of this.vehicles) {
      if (!v.root.visible) continue;
      sum += v.speed;
      count++;
    }
    return count > 0 ? (sum / count) * this.speedFactor : 0;
  }

  followState(): FleetFollowState | null {
    if (!this.followedId || this.vehicles.length === 0) return null;
    this.updatePoses(performance.now());
    const v = this.vehicles.find((item) => item.id === this.followedId);
    if (!v) return null;
    return {
      id: v.id, key: v.key, index: v.index,
      lon: v.lon, lat: v.lat, heading: v.heading,
      altitude: v.altitude,
      distance: v.dist, total: v.path.total,
    };
  }

  /**
   * Поиск модельки под курсором (координаты окна, clientX/clientY).
   * Проверяет близость к отрезку «зад — центр — перед» модельки в экранных
   * координатах, чтобы попадание было удобным и у крупных (приближённых) моделей.
   */
  pickVehicle(clientX: number, clientY: number, radiusPx = 24): FleetPick | null {
    const map = this.map;
    if (!map || this.vehicles.length === 0) return null;
    const rect = map.getCanvas().getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    this.updatePoses(performance.now());
    let best: FleetPick | null = null;
    const viewW = rect.width;
    const viewH = rect.height;
    for (const v of this.vehicles) {
      if (!v.root.visible) continue;
      if (!Number.isFinite(v.lon) || !Number.isFinite(v.lat)) continue;
      const center = map.project([v.lon, v.lat]);
      if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) continue;
      // Модель за камерой/далеко за экраном при pitch может проецироваться в огромные
      // координаты; её отрезок «перед-зад» растягивался на тысячи пикселей, и клик
      // в любом месте экрана «попадал» в случайный маршрут.
      const margin = 140;
      if (center.x < -margin || center.y < -margin || center.x > viewW + margin || center.y > viewH + margin) continue;
      const h = (v.heading * Math.PI) / 180;
      if (!Number.isFinite(h)) continue;
      const cosLat = Math.cos((v.lat * Math.PI) / 180);
      const half = Math.max(1, Math.min(80, v.halfLength));
      const dLat = (Math.cos(h) * half) / 111320;
      const dLon = (Math.sin(h) * half) / (111320 * Math.max(0.05, cosLat));
      const front = map.project([v.lon + dLon, v.lat + dLat]);
      const back = map.project([v.lon - dLon, v.lat - dLat]);
      let radius = Math.max(radiusPx, 26);
      let d: number;
      if (Number.isFinite(front.x) && Number.isFinite(front.y)
          && Number.isFinite(back.x) && Number.isFinite(back.y)) {
        const halfLen = Math.hypot(front.x - back.x, front.y - back.y) / 2;
        if (Number.isFinite(halfLen) && halfLen <= 120) {
          radius = Math.max(radiusPx, halfLen + 10);
          d = Math.min(
            pointSegmentDistance(px, py, front.x, front.y, back.x, back.y),
            Math.hypot(px - center.x, py - center.y),
          );
        } else {
          d = Math.hypot(px - center.x, py - center.y);
        }
      } else {
        d = Math.hypot(px - center.x, py - center.y);
      }
      if (!Number.isFinite(d) || d > radius) continue;
      if (!best || d < best.distancePx) {
        best = { id: v.id, key: v.key, index: v.index, distancePx: d };
      }
    }
    return best;
  }

  private rebuild(candidates: { group: RouteGroup; coords: LonLat[]; elevations: number[]; segmentOneway: boolean[]; segmentRoadWidthM: number[]; segmentLaneWidthM: number[]; length: number; livery: VehicleLivery; railKind: RailTrainKind | null; stops: LonLat[] }[]): void {
    const now = performance.now();
    // Запоминаем, где были модельки до пересборки: ведомая не должна «прыгать» на старт.
    this.updatePoses(now);
    // Сохраняем не только дистанцию, но и координаты: после догрузки полного отношения
    // линия может удлиниться, и старое distance % total телепортировало бы модельку.
    const prevPositions = new Map<string, { lon: number; lat: number }>();
    for (const vehicle of this.vehicles) {
      if (Number.isFinite(vehicle.lon) && Number.isFinite(vehicle.lat)) {
        prevPositions.set(vehicle.id, { lon: vehicle.lon, lat: vehicle.lat });
      }
    }
    this.clearVehicles();
    if (this.pendingOrigin) {
      this.origin = this.pendingOrigin;
      this.pendingOrigin = null;
    }
    this.startTime = now;
    for (const candidate of candidates) {
      const path = this.buildPath(candidate.coords, candidate.elevations, candidate.stops, candidate.segmentOneway, candidate.segmentRoadWidthM, candidate.segmentLaneWidthM);
      if (!path) continue;
      const firstKind = vehicleKindForGroup(candidate.group, 0, candidate.railKind);
      const railTrain = isRailTrainKind(firstKind);
      const step = railTrain ? COUNT_STEP_RAIL : countStepForKind(firstKind);
      const maxCount = isFigureKind(firstKind) ? MAX_FIGURES_PER_ROUTE
        : firstKind === 'subway' ? MAX_SUBWAY_PER_ROUTE
        : railTrain ? MAX_RAIL_PER_ROUTE
        : MAX_VEHICLES_PER_ROUTE;
      const count = Math.max(1, Math.min(maxCount, Math.ceil(path.total / step)));
      // Детерминированная фаза по ключу маршрута: разные маршруты с общим стартом
      // (или совпадающим путём) не рождают модели в одной и той же точке.
      const phase = (hashString(candidate.group.key) % 10007) / 10007;
      for (let k = 0; k < count; k++) {
        const id = candidate.group.key + '#' + k;
        const kind = vehicleKindForGroup(candidate.group, k, candidate.railKind);
        const speed = speedForKind(kind);
        const root = new THREE.Group();
        root.scale.setScalar(path.unit);
        let holder: THREE.Group;
        let pitchGroup: THREE.Group | undefined;
        let sprite: THREE.Mesh | undefined;
        let projection: THREE.Group | undefined;
        let projectionMat: THREE.MeshBasicMaterial | undefined;
        let labelBaseZ = 0;
        let halfLength = BODY_HALF_LENGTH;
        let ringScale = 1;
        if (isFigureKind(kind)) {
          // Плоская фигурка-билборд: квад с canvas-текстурой, ноги/колёса на земле.
          const spec = FIGURE_SPEC[kind];
          holder = new THREE.Group();
          const mesh = new THREE.Mesh(this.planeGeo, this.figureMaterial(kind));
          mesh.frustumCulled = false;
          mesh.renderOrder = 5;
          const footFrac = (spec.ch - spec.foot) / spec.ch;
          mesh.position.set(0, 0, spec.height * (0.5 - footFrac) + SPRITE_LIFT);
          const width = spec.height * (spec.cw / spec.ch);
          mesh.scale.set(width, spec.height, 1);
          root.add(mesh);
          sprite = mesh;
          halfLength = spec.halfLength;
          ringScale = kind.startsWith('foot-') ? 0.24 : kind.startsWith('bike-') ? 0.28 : 0.36;
        } else {
          // Как в bus3d: tilt поворачивает локальный Y (вверх) в мировой Z, holder крутит по курсу.
          const tilt = new THREE.Group();
          tilt.rotation.x = Math.PI / 2;
          holder = new THREE.Group();
          root.add(tilt);
          tilt.add(holder);
          const model = new THREE.Group();
          holder.add(model);
          pitchGroup = model;
          const geo = this.geometryFor(kind, candidate.livery);
          model.add(new THREE.Mesh(geo.body, this.bodyMat), new THREE.Mesh(geo.details, this.detailMat));
          if (isTrainKind(kind)) {
            halfLength = trainTotalLength3D(kind) / 2;
            ringScale = Math.max(1, Math.min(2.2, halfLength / BODY_HALF_LENGTH));
          }
          const roofText = (isTrainKind(kind)
            ? (candidate.group.ref || '')
            : (candidate.group.ref || candidate.group.label || '')).trim();
          if (roofText) {
            const roofMesh = new THREE.Mesh(this.roofLabelGeo, this.roofLabelMaterial(roofText));
            roofMesh.rotation.x = Math.PI / 2;
            // Номер — на втором вагоне состава; у обычного транспорта — по центру крыши.
            roofMesh.position.set(0, 3.02, isTrainKind(kind) ? trainCarCenterZ3D(kind, 1) : 0);
            roofMesh.renderOrder = 10;
            model.add(roofMesh);
          }
          if (isElectricBusGroup(candidate.group)) {
            for (const side of [-1, 1]) {
              const decal = new THREE.Mesh(this.ebusSideGeo, this.ebusSideMat);
              decal.position.set(side * EBUS_SIDE_X, EBUS_SIDE_Y, 0);
              decal.rotation.y = side > 0 ? -Math.PI / 2 : Math.PI / 2;
              decal.renderOrder = 5;
              model.add(decal);
            }
          }
          // Цветные шарики спереди — только у транспорта ОТ. Порядок цветов в теге —
          // слева направо при взгляде в лицо транспорту: наблюдателю слева соответствует
          // локальный +X (при heading=0 это восток, а смотрящий с севера видит восток слева).
          const bulb = (candidate.group.bulbColors ?? []).slice(0, 2);
          const bulbZ = isTrainKind(kind) ? halfLength + 0.9 : BODY_HALF_LENGTH + 0.9;
          if (bulb.length === 1) {
            // Один цвет — один шарик по центру.
            model.add(this.ball(bulb[0], 0, bulbZ));
          } else if (bulb.length >= 2) {
            // Без тёмной подложки: только цветные шарики, чтобы чёрное не просвечивало.
            model.add(this.ball(bulb[0], 0.7, bulbZ), this.ball(bulb[1], -0.7, bulbZ));
          }
          // Плоская проекция на землю для подземных участков (тоннели/метро):
          // та же форма, цвет и софиты, но вид сверху и без 3D-объёма.
          const projectionKind = normalizeProjectionKind(kind);
          if (projectionKind) {
            const proj = getVehicleProjection(projectionKind, candidate.livery.body, candidate.livery.roof, bulb);
            projectionMat = new THREE.MeshBasicMaterial({
              map: proj.texture,
              transparent: true,
              opacity: 0,
              depthWrite: false,
              toneMapped: false,
              side: THREE.DoubleSide,
            });
            const projMesh = new THREE.Mesh(this.planeGeo, projectionMat);
            projMesh.rotation.x = Math.PI;
            projMesh.scale.set(proj.width, proj.length, 1);
            projMesh.frustumCulled = false;
            projMesh.renderOrder = 4;
            projection = new THREE.Group();
            projection.visible = false;
            projection.scale.setScalar(path.unit);
            projection.add(projMesh);
            this.scene.add(projection);
          }
        }
        // Табличка с номером маршрута над транспортом (не над фигурками).
        let label: THREE.Mesh | undefined;
        if (!isFigureKind(kind)) {
          label = new THREE.Mesh(this.labelGeo, this.labelMaterial(candidate.group.label));
          label.frustumCulled = false;
          label.renderOrder = 6;
          // Ширина 3.9 м — примерно 1.56 ширины крыши (2.5 м), высота по пропорции текстуры.
          label.scale.set(3.9, 1.21875, 1);
          const above = kind === 'trolleybus' || kind === 'tram' || kind === 'rail' || isTrainKind(kind) ? 6.45 : 3.85;
          labelBaseZ = above;
          label.position.set(0, 0, above);
          root.add(label);
        }
        // Кольцо-подсветка лежит на земле (в локальных координатах root Z — вверх).
        const ring = new THREE.Mesh(this.ringGeo, this.highlightMat);
        const ringBaseZ = isFigureKind(kind) ? 0.15 : 0.3;
        ring.position.z = ringBaseZ;
        ring.scale.setScalar(ringScale);
        ring.visible = id === this.followedId;
        root.add(ring);
        this.scene.add(root);
        let offset = path.total * ((k + phase) / count);
        const oldPos = prevPositions.get(id);
        if (oldPos) {
          const pm = MercatorCoordinate.fromLngLat([oldPos.lon, oldPos.lat], 0);
          const projected = nearestDistanceOnPath(path, pm.x - this.origin.x, pm.y - this.origin.y);
          if (projected !== null) offset = projected;
        }
        let nextStopIndex = 0;
        if (path.stops.length > 0) {
          const found = path.stops.findIndex((stopDist) => stopDist > offset + 0.5);
          nextStopIndex = found < 0 ? 0 : found;
        }
        this.vehicles.push({
          id,
          key: candidate.group.key,
          index: k,
          kind,
          root,
          holder,
          pitchGroup,
          sprite,
          label,
          projection,
          projectionMat,
          labelBaseZ,
          ringBaseZ,
          halfLength,
          ringScale,
          ring,
          path,
          offset,
          speed,
          currentSpeed: 0,
          dwellLeft: 0,
          nextStopIndex,
          dist: offset,
          heading: 0,
          altitude: 0,
          lon: 0,
          lat: 0,
        });
      }
    }
    this.startTime = performance.now();
    this.lastPoseTime = 0;
    this.updatePoses(this.startTime);
    this.applyFollowHighlight();
    this.syncAnimation();
  }

  private labelMaterial(text: string): THREE.MeshBasicMaterial {
    let mat = this.labelMats.get(text);
    if (!mat) {
      const tex = routeLabelTexture(text);
      this.labelTextures.set(text, tex);
      mat = new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
        side: THREE.DoubleSide,
      });
      this.labelMats.set(text, mat);
    }
    return mat;
  }

  private geometryFor(kind: TransitKind, livery: VehicleLivery): { body: THREE.BufferGeometry; details: THREE.BufferGeometry } {
    const key = kind + '|' + livery.body + '|' + (livery.roof ?? '');
    let geo = this.geometries.get(key);
    if (!geo) {
      geo = buildVehicleGeometry(kind, livery.body, livery.roof);
      this.geometries.set(key, geo);
    }
    return geo;
  }

  private figureMaterial(kind: FigureKind): THREE.MeshBasicMaterial {
    let mat = this.figureMaterials.get(kind);
    if (!mat) {
      const tex = new THREE.CanvasTexture(drawFigureCanvas(kind));
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      mat = new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        depthTest: true,
        depthWrite: false,
        toneMapped: false,
        side: THREE.DoubleSide,
      });
      this.figureTextures.set(kind, tex);
      this.figureMaterials.set(kind, mat);
    }
    return mat;
  }

  private ball(color: string, x: number, z = BODY_HALF_LENGTH + 0.9): THREE.Mesh {
    let mat = this.ballMats.get(color);
    if (!mat) {
      // MeshBasicMaterial не зависит от освещения — шарики яркие и хорошо видны.
      mat = new THREE.MeshBasicMaterial({ color });
      this.ballMats.set(color, mat);
    }
    const mesh = new THREE.Mesh(this.ballGeo, mat);
    // Центр шарика — перед лобовым стеклом, чтобы оно не перекрывало цвет.
    // Перед лобовым стеклом с запасом: стекло выступает до +6.1, шар начинается с +6.28.
    mesh.position.set(x, 2.3, z);
    mesh.scale.setScalar(BALL_RADIUS);
    return mesh;
  }

  private clearVehicles(): void {
    for (const vehicle of this.vehicles) {
      this.scene.remove(vehicle.root);
      if (vehicle.projection) this.scene.remove(vehicle.projection);
      vehicle.projectionMat?.dispose();
    }
    this.vehicles = [];
  }

  /** Скорость моделек в просмотре: 0.1 — ×1, 0.4 — ×4, 1 — ×10. */
  setSpeedFactor(factor: number): void {
    this.speedFactor = Math.max(0.05, factor);
  }

  /** Страна с левосторонним движением: смещение на двухсторонних улицах влево. */
  setLeftHandTraffic(on: boolean): void {
    if (this.leftHandTraffic === on) return;
    this.leftHandTraffic = on;
    this.lastPoseTime = performance.now();
    this.updatePoses(this.lastPoseTime);
    this.map?.triggerRepaint();
  }

  /** Пауза общего слоя транспорта (кнопка ⏸ внизу). */
  setPaused(on: boolean): void {
    if (this.paused === on) return;
    this.paused = on;
    if (!on) { this.lastPoseTime = performance.now(); this.map?.triggerRepaint(); }
  }

  private updatePoses(now: number): void {
    const t = Math.max(0, (now - this.startTime) / 1000);
    const dt = this.paused ? 0 : (this.lastPoseTime > 0 ? Math.min(0.25, Math.max(0, (now - this.lastPoseTime) / 1000)) : 0);
    this.lastPoseTime = now;
    for (const vehicle of this.vehicles) {
      const { path } = vehicle;
      let d = vehicle.offset;
      const cruise = vehicle.speed * this.speedFactor;
      const accel = 2.2 * Math.max(1, this.speedFactor);
      const decel = 3.0 * Math.max(1, this.speedFactor);
      const stops = path.stops;
      if (dt > 0) {
        if (vehicle.dwellLeft > 0) {
          vehicle.dwellLeft = Math.max(0, vehicle.dwellLeft - dt);
          vehicle.currentSpeed = 0;
        } else {
          let targetIdx = vehicle.nextStopIndex;
          let gap = Infinity;
          if (stops.length > 0) {
            targetIdx = ((targetIdx % stops.length) + stops.length) % stops.length;
            gap = stops[targetIdx] - d;
            if (gap <= 0.05) gap += path.total;
          }
          const brakeSpeed = stops.length > 0 ? Math.sqrt(2 * decel * Math.max(0, gap - 0.8)) : cruise;
          const targetSpeed = Math.min(cruise, brakeSpeed);
          if (vehicle.currentSpeed < targetSpeed) {
            vehicle.currentSpeed = Math.min(targetSpeed, vehicle.currentSpeed + accel * dt);
          } else {
            vehicle.currentSpeed = Math.max(targetSpeed, vehicle.currentSpeed - decel * dt);
          }
          let step = vehicle.currentSpeed * dt;
          // Торможение у остановки плавно снижает скорость до нуля примерно за 0.8 м
          // до неё; в этот момент пора фиксировать прибытие и запускать стоянку, иначе
          // модель навсегда замирает чуть-чуть не доехав до stop-точки.
          if (stops.length > 0 && (gap <= 0.8 || step >= gap - 0.05)) {
            step = Math.max(0, gap);
            d = (d + step) % path.total;
            // Детерминированная стоянка 0.8–1.2 с на каждой остановке.
            const dwellHash = hashString(vehicle.id + '@stop@' + targetIdx);
            vehicle.dwellLeft = 0.8 + ((dwellHash % 401) / 1000);
            vehicle.currentSpeed = 0;
            vehicle.nextStopIndex = (targetIdx + 1) % stops.length;
            if (d > path.total - 0.05) d = 0;
          } else {
            d = (d + step) % path.total;
          }
        }
        vehicle.offset = d;
      }
      // Двоичный поиск сегмента по накопленной длине.
      let lo = 1;
      let hi = path.cum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (path.cum[mid] < d) lo = mid + 1;
        else hi = mid;
      }
      let i = lo;
      let seg = path.cum[i] - path.cum[i - 1];
      if (seg <= 1e-9) {
        // На стыках way в маршруте бывают совпадающие вершины (нулевой сегмент):
        // берём соседний ненулевой сегмент, чтобы курс и полоса не сбрасывались.
        let k = i;
        while (k < path.cum.length - 1 && path.cum[k + 1] - path.cum[k] <= 1e-9) k++;
        if (k < path.cum.length && path.cum[k] - path.cum[k - 1] > 1e-9) {
          i = k;
        } else {
          k = i - 1;
          while (k > 1 && path.cum[k] - path.cum[k - 1] <= 1e-9) k--;
          if (k >= 1) i = k;
        }
        seg = path.cum[i] - path.cum[i - 1];
      }
      const f = seg > 1e-9 ? Math.max(0, Math.min(1, (d - path.cum[i - 1]) / seg)) : 0;
      const dx = path.xs[i] - path.xs[i - 1];
      const dy = path.ys[i] - path.ys[i - 1];
      let gx = path.xs[i - 1] + dx * f;
      let gy = path.ys[i - 1] + dy * f;
      // На двухсторонней улице (не oneway) разводим встречные потоки по своим
      // сторонам: в правостороннем движении — правее курса, в левостороннем — левее.
      const isRoadVehicle = vehicle.kind === 'bus' || vehicle.kind === 'trolleybus';
      if (isRoadVehicle && seg > 1e-9) {
        const len = Math.hypot(dx, dy);
        if (len > 1e-12) {
          const side = this.leftHandTraffic ? -1 : 1;
          // В Mercator Y растёт на юг; правая нормаль к (dx,dy) — (-dy, dx).
          const nx = (-dy / len) * side;
          const ny = (dx / len) * side;
          // Правая крайняя полоса: от оси до центра правой полосы = width/2 - laneWidth/2.
          const segW = path.segmentRoadWidthM[i - 1] || 0;
          const segLane = path.segmentLaneWidthM[i - 1] || 0;
          const laneCenter = segW > 0 && segLane > 0
            ? Math.max(0, segW / 2 - segLane / 2)
            : LANE_OFFSET_M;
          const shift = laneCenter * path.unit;
          gx += nx * shift;
          gy += ny * shift;
        }
      }
      // Высота над землёй: мосты >0, тоннели/подземные уровни <0 (рампа сглажена в профиле пути).
      const alt0 = path.alts[i - 1] ?? 0;
      const alt1 = path.alts[i] ?? 0;
      const altitude = alt0 + (alt1 - alt0) * f;
      const grade = seg > 1e-6 ? (alt1 - alt0) / seg : 0;
      const rampPitch = Math.max(-0.35, Math.min(0.35, -Math.atan(grade)));
      const hideFollowed = this.followedHidden && vehicle.id === this.followedId;
      if (vehicle.root.visible === hideFollowed) vehicle.root.visible = !hideFollowed;
      if (vehicle.pitchGroup) vehicle.pitchGroup.rotation.x = rampPitch;
      const depth = Math.max(0, -altitude);
      // Плоскость отсечения — на 1 м ниже поверхности (в локальных единицах маршрута):
      // так плоская проекция на земле гарантированно не попадает под отсечение.
      this.clipPlane.constant = path.unit;
      if (vehicle.projection) {
        const showProjection = depth > 0.05 && !hideFollowed;
        vehicle.projection.visible = showProjection;
        if (showProjection) {
          if (vehicle.projectionMat) vehicle.projectionMat.opacity = projectionOpacityForDepth(depth);
        } else if (vehicle.projectionMat) {
          vehicle.projectionMat.opacity = 0;
        }
      }
      if (vehicle.label && vehicle.labelBaseZ !== undefined) {
        // Табличка маршрута остаётся над проекцией, даже если транспорт глубоко под землёй.
        vehicle.label.position.z = vehicle.labelBaseZ + Math.max(0, -altitude);
      }
      if (vehicle.ring) {
        // Кольцо слежения тоже остаётся на поверхности над подземной проекцией.
        vehicle.ring.position.z = (vehicle.ringBaseZ ?? 0.3) + Math.max(0, -altitude);
      }
      vehicle.root.position.set(gx, gy, altitude * path.unit);
      vehicle.altitude = altitude;
      // В Mercator Y растёт на юг, поэтому север — это -dy; курс по часовой от севера.
      const course = Math.atan2(dx, -dy);
      if (!vehicle.sprite) vehicle.holder.rotation.y = course;
      if (vehicle.projection) {
        // Проекция лежит на поверхности над подземным транспортом, на любой глубине.
        vehicle.projection.position.set(gx, gy, PROJECTION_SURFACE_LIFT * path.unit);
        vehicle.projection.rotation.z = course;
      }
      vehicle.dist = d;
      vehicle.heading = (((course * 180) / Math.PI) % 360 + 360) % 360;
      const ll = new MercatorCoordinate(this.origin.x + gx, this.origin.y + gy).toLngLat();
      vehicle.lon = ll.lng;
      vehicle.lat = ll.lat;
      if (vehicle.ring.visible) {
        vehicle.ring.scale.setScalar(vehicle.ringScale * (1 + 0.12 * Math.sin(t * 5)));
      }
    }
  }

  private hasVehicles(): boolean {
    return this.vehicles.length > 0;
  }

  private syncAnimation(): void {
    const need = this.active && this.visible && this.hasVehicles();
    if (need && this.rafId === null) {
      this.lastRepaint = 0;
      this.rafLastTs = 0;
      this.rafFrameCount = 0;
      const tick = (ts: number): void => {
        if (!this.active || !this.visible || !this.hasVehicles()) {
          this.rafId = null;
          this.rafLastTs = 0;
          return;
        }
        this.rafId = requestAnimationFrame(tick);
        if (this.rafLastTs > 0) {
          const frame = ts - this.rafLastTs;
          if (frame > 0.5 && frame < 200) this.rafFrameMs = this.rafFrameMs * 0.85 + frame * 0.15;
        }
        this.rafLastTs = ts;
        // Кратно кадрам дисплея (~60 fps): на 239 Гц это ровно каждый 4-й кадр,
        // без чередования кадров и без рывков 30 fps на высокогерцовом мониторе.
        const every = Math.max(1, Math.round((1000 / 60) / this.rafFrameMs));
        this.rafFrameCount++;
        if (this.rafFrameCount >= every) {
          this.rafFrameCount = 0;
          if (!this.paused) this.map?.triggerRepaint();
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
    const viewProjection = projection.multiply(translation);
    this.camera.projectionMatrix.copy(viewProjection);
    this.updatePoses(performance.now());

    // Плоские фигурки — билборды: строки 0 и 1 матрицы проекции задают экранные
    // «вправо» и «вверх» в мире (как в xmas3d), поэтому фигурки всегда к камере.
    const e = viewProjection.elements;
    const row0 = new THREE.Vector3(e[0], e[4], e[8]);
    const row1 = new THREE.Vector3(e[1], e[5], e[9]);
    const row3 = new THREE.Vector3(e[3], e[7], e[11]);
    const forward = row3.clone().normalize();
    const right = row0.clone().addScaledVector(forward, -row0.dot(forward)).normalize();
    const up = row1.clone()
      .addScaledVector(forward, -row1.dot(forward))
      .addScaledVector(right, -row1.dot(right))
      .normalize();
    const back = new THREE.Vector3().crossVectors(right, up);
    const basis = new THREE.Matrix4().makeBasis(right, up, back);
    const facing = new THREE.Quaternion().setFromRotationMatrix(basis);
    for (const vehicle of this.vehicles) {
      if (vehicle.label) vehicle.label.quaternion.copy(facing);
      const sprite = vehicle.sprite;
      if (!sprite) continue;
      sprite.quaternion.copy(facing);
      const spec = FIGURE_SPEC[vehicle.kind as FigureKind];
      const width = spec.height * (spec.cw / spec.ch);
      // Зеркалим силуэт по горизонтали, если фигурка едет по экрану влево.
      const h = (vehicle.heading * Math.PI) / 180;
      const dirX = Math.sin(h);
      const dirY = -Math.cos(h);
      const mirror = dirX * right.x + dirY * right.y >= 0 ? 1 : -1;
      sprite.scale.set(width * mirror, spec.height, 1);
    }

    // Таблички маршрутов над транспортом: прячем те, что перекрыли бы уже
    // показанную табличку (сначала ведомая моделька, затем ближайшие к камере).
    const canvas = this.map?.getCanvas();
    const rect = canvas?.getBoundingClientRect();
    const cw = rect?.width || canvas?.clientWidth || 1;
    const ch = rect?.height || canvas?.clientHeight || 1;
    const tmp = new THREE.Vector4();
    const toScreen = (x: number, y: number, z: number): { x: number; y: number; w: number } | null => {
      tmp.set(x, y, z, 1).applyMatrix4(viewProjection);
      if (tmp.w <= 1e-9) return null;
      return {
        x: (tmp.x / tmp.w * 0.5 + 0.5) * cw,
        y: (1 - (tmp.y / tmp.w * 0.5 + 0.5)) * ch,
        w: tmp.w,
      };
    };
    const labelRects: Array<{ left: number; right: number; top: number; bottom: number }> = [];
    const labelItems: Array<{
      label: THREE.Mesh;
      cx: number; cy: number; w: number;
      halfW: number; halfH: number;
      centerX: number; centerY: number; centerZ: number;
      priority: number;
    }> = [];
    for (const vehicle of this.vehicles) {
      const label = vehicle.label;
      if (!label) continue;
      const unit = vehicle.root.scale.x;
      const cx = vehicle.root.position.x;
      const cy = vehicle.root.position.y;
      const cz = vehicle.root.position.z + label.position.z * unit;
      const center = toScreen(cx, cy, cz);
      if (!center) {
        label.visible = false;
        continue;
      }
      const hw = label.scale.x * unit * 0.5;
      const hh = label.scale.y * unit * 0.5;
      const across = toScreen(cx + right.x * hw, cy + right.y * hw, cz + right.z * hw);
      const upwards = toScreen(cx + up.x * hh, cy + up.y * hh, cz + up.z * hh);
      if (!across || !upwards) {
        label.visible = false;
        continue;
      }
      const halfW = Math.hypot(across.x - center.x, across.y - center.y);
      const halfH = Math.hypot(upwards.x - center.x, upwards.y - center.y);
      labelItems.push({
        label,
        cx: center.x,
        cy: center.y,
        w: center.w,
        halfW,
        halfH,
        centerX: cx,
        centerY: cy,
        centerZ: cz,
        priority: vehicle.id === this.followedId ? -Infinity : center.w,
      });
    }
    labelItems.sort((a, b) => a.priority - b.priority);
    const PAD = 3;
    for (const item of labelItems) {
      const left = item.cx - item.halfW - PAD;
      const rightEdge = item.cx + item.halfW + PAD;
      const top = item.cy - item.halfH - PAD;
      const bottom = item.cy + item.halfH + PAD;
      const offscreen = rightEdge < 0 || left > cw || bottom < 0 || top > ch;
      const overlaps = !offscreen && labelRects.some((other) =>
        left < other.right && rightEdge > other.left && top < other.bottom && bottom > other.top);
      item.label.visible = !offscreen && !overlaps;
      if (item.label.visible) labelRects.push({ left, right: rightEdge, top, bottom });
    }

    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
