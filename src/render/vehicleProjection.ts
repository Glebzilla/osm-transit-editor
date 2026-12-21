import * as THREE from 'three';

/** Виды транспорта, для которых на земле рисуется плоская проекция (подземные участки). */
export type ProjectionVehicleKind =
  | 'bus' | 'trolleybus' | 'tram' | 'rail'
  | 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam';

/** Насколько поднять плоскую проекцию над землёй (м), чтобы не сливалась с подложкой. */
export const PROJECTION_SURFACE_LIFT = 0.22;

export interface VehicleProjection {
  /** Полный ключ текстуры: вид + цвет кузова/крыши + софиты. */
  key: string;
  texture: THREE.CanvasTexture;
  /** Ширина и длина проекции в метрах (как у 3D-модели). */
  width: number;
  length: number;
}

export function normalizeProjectionKind(kind: string): ProjectionVehicleKind | null {
  if (kind === 'ebus') return 'bus';
  if (kind === 'bus' || kind === 'trolleybus' || kind === 'tram' || kind === 'rail'
    || kind === 'subway' || kind === 'electric-train' || kind === 'train-electric'
    || kind === 'train-diesel' || kind === 'train-steam') {
    return kind;
  }
  return null;
}

const TRAIN_CAR_LEN = 10;
const TRAIN_CAR_GAP = 0.8;
const ROAD_LEN = 12;
const ROAD_WIDTH = 2.5;
const TRAIN_WIDTH = 2.45;

function isTrainProjection(kind: ProjectionVehicleKind): kind is 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam' {
  return kind === 'subway' || kind === 'electric-train' || kind === 'train-electric' || kind === 'train-diesel' || kind === 'train-steam';
}

function projectionDimensions(kind: ProjectionVehicleKind): { width: number; length: number } {
  if (isTrainProjection(kind)) {
    const cars = kind === 'electric-train' || kind === 'subway' ? 5 : 10;
    const length = cars * TRAIN_CAR_LEN + (cars - 1) * TRAIN_CAR_GAP;
    return { width: TRAIN_WIDTH + 0.2, length: length + 0.2 };
  }
  return { width: ROAD_WIDTH + 0.2, length: ROAD_LEN + 0.3 };
}

function shade(color: string, factor: number): string {
  try {
    const c = new THREE.Color(color);
    c.multiplyScalar(factor);
    return '#' + c.getHexString();
  } catch {
    return color;
  }
}

function rgba(color: string, alpha: number): string {
  try {
    const c = new THREE.Color(color);
    return 'rgba(' + Math.round(c.r * 255) + ',' + Math.round(c.g * 255) + ',' + Math.round(c.b * 255) + ',' + alpha + ')';
  } catch {
    return color;
  }
}

type Ctx = CanvasRenderingContext2D;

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

function fillBody(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, color: string, glow: number): void {
  ctx.save();
  ctx.shadowColor = 'rgba(190,225,255,0.55)';
  ctx.shadowBlur = glow;
  rrPath(ctx, x, y, w, h, r);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
  rrPath(ctx, x, y, w, h, r);
  ctx.strokeStyle = 'rgba(8,12,20,0.58)';
  ctx.lineWidth = 0.085;
  ctx.stroke();
  rrPath(ctx, x, y, w, h, r);
  ctx.strokeStyle = 'rgba(255,255,255,0.5)';
  ctx.lineWidth = 0.032;
  ctx.stroke();
}

function roundRectFill(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, fill: string): void {
  rrPath(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

/** Квадратный/прямоугольный «прибор» на крыше (кондиционер, люк, токоприёмник). */
function roofBox(ctx: Ctx, cx: number, y: number, w: number, h: number, color: string): void {
  rrPath(ctx, cx - w / 2, y, w, h, Math.min(w, h) * 0.25);
  ctx.fillStyle = color;
  ctx.fill();
}

function drawSingleCar(ctx: Ctx, kind: ProjectionVehicleKind, bodyColor: string, roofColor: string, glow: number): void {
  // Координаты в метрах: x — от центра, y — от носа (0) к хвосту.
  const y0 = 0.15;
  const len = ROAD_LEN;
  const halfW = ROAD_WIDTH / 2;
  fillBody(ctx, -halfW, y0, ROAD_WIDTH, len, 0.52, bodyColor, glow);
  // Тёмные полосы боковых окон вдоль бортов.
  ctx.fillStyle = 'rgba(18,26,38,0.86)';
  for (const side of [-1, 1]) {
    roundRectFill(ctx, side * (halfW - 0.17) - 0.06, y0 + 0.95, 0.12, len - 1.9, 0.05, 'rgba(18,26,38,0.86)');
  }
  // Лобовое и заднее стекло.
  roundRectFill(ctx, -0.86, y0 + 0.34, 1.72, 0.46, 0.15, 'rgba(18,26,38,0.9)');
  roundRectFill(ctx, -0.7, y0 + len - 0.72, 1.4, 0.34, 0.13, 'rgba(18,26,38,0.82)');
  // Крыша.
  roundRectFill(ctx, -halfW + 0.22, y0 + 0.26, ROAD_WIDTH - 0.44, len - 0.55, 0.34, roofColor);
  // Детали на крыше.
  if (kind === 'trolleybus') {
    // Два троллейбусных «рога» назад.
    ctx.strokeStyle = '#242932';
    ctx.lineWidth = 0.075;
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(side * 0.48, y0 + 4.0);
      ctx.lineTo(side * 0.48, y0 + 8.4);
      ctx.stroke();
    }
    roundRectFill(ctx, -0.36, y0 + 2.0, 0.72, 1.45, 0.12, shade(roofColor, 0.86));
  } else if (kind === 'tram' || kind === 'rail') {
    // Токоприёмник-«бабочка» на крыше.
    ctx.strokeStyle = '#4d5563';
    ctx.lineWidth = 0.065;
    ctx.beginPath();
    ctx.moveTo(-0.12, y0 + 4.4);
    ctx.lineTo(-0.58, y0 + 0.8);
    ctx.moveTo(0.12, y0 + 4.4);
    ctx.lineTo(0.58, y0 + 0.8);
    ctx.moveTo(-0.62, y0 + 1.25);
    ctx.lineTo(0.62, y0 + 1.25);
    ctx.stroke();
    ctx.strokeStyle = '#242932';
    ctx.lineWidth = 0.09;
    ctx.beginPath();
    ctx.moveTo(-0.65, y0 + 1.15);
    ctx.lineTo(0.65, y0 + 1.15);
    ctx.stroke();
    roundRectFill(ctx, -0.38, y0 + 5.0, 0.76, 1.2, 0.12, shade(roofColor, 0.85));
  } else {
    // Автобус / электробус: люк и небольшой кондиционер на крыше.
    roundRectFill(ctx, -0.45, y0 + 1.1, 0.9, 0.85, 0.12, shade(roofColor, 0.88));
    roundRectFill(ctx, -0.36, y0 + 5.2, 0.72, 1.45, 0.12, shade(roofColor, 0.9));
    roundRectFill(ctx, -0.36, y0 + 8.4, 0.72, 0.95, 0.12, shade(roofColor, 0.86));
  }
}

function drawTrain(ctx: Ctx, kind: 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam', bodyColor: string, roofColor: string, glow: number): void {
  const cars = kind === 'electric-train' || kind === 'subway' ? 5 : 10;
  const halfW = TRAIN_WIDTH / 2;
  const startY = 0.1;
  // Гармошки между вагонами (рисуем под вагонами).
  for (let i = 0; i < cars - 1; i++) {
    const y = startY + (i + 1) * TRAIN_CAR_LEN + i * TRAIN_CAR_GAP;
    roundRectFill(ctx, -1.0, y - 0.05, 2.0, TRAIN_CAR_GAP + 0.1, 0.12, 'rgba(28,34,44,0.9)');
  }
  for (let i = 0; i < cars; i++) {
    const y0 = startY + i * (TRAIN_CAR_LEN + TRAIN_CAR_GAP);
    const isLoco = kind !== 'electric-train' && kind !== 'subway' && i === 0;
    const carColor = kind === 'train-steam' && i === 0 ? '#2f343c'
      : kind === 'train-diesel' && i === 0 ? '#3b6a58'
        : kind === 'train-electric' && i === 0 ? '#b44935'
          : bodyColor;
    fillBody(ctx, -halfW, y0, TRAIN_WIDTH, TRAIN_CAR_LEN, 0.38, carColor, glow);
    // Боковые окна.
    for (const side of [-1, 1]) {
      roundRectFill(ctx, side * (halfW - 0.13) - 0.055, y0 + 0.55, 0.11, TRAIN_CAR_LEN - 1.1, 0.045, 'rgba(16,24,36,0.88)');
    }
    // Крыша вагона.
    const carRoof = isLoco ? shade(carColor, 0.86) : (roofColor || shade(bodyColor, 0.84));
    roundRectFill(ctx, -halfW + 0.28, y0 + 0.28, TRAIN_WIDTH - 0.56, TRAIN_CAR_LEN - 0.56, 0.26, carRoof);
    // Продольная полоса/блик на крыше.
    roundRectFill(ctx, -0.14, y0 + 0.65, 0.28, TRAIN_CAR_LEN - 1.3, 0.12, shade(carRoof, 1.08));
    if (kind === 'electric-train' && i !== 1) {
      // Токоприёмник на крыше (как у 3D-электрички).
      roofBox(ctx, 0, y0 + 4.05, 1.25, 1.55, '#515b69');
      roofBox(ctx, 0, y0 + 4.5, 0.62, 0.65, shade(carRoof, 0.78));
    } else if (kind === 'train-electric' && isLoco) {
      roofBox(ctx, 0, y0 + 1.65, 1.0, 1.1, '#515b69');
      roofBox(ctx, 0, y0 + 7.25, 1.0, 1.1, '#515b69');
      roundRectFill(ctx, -1.18, y0 + 2.2, 2.36, 5.6, 0.12, '#d9dde3');
    } else if (kind === 'train-diesel' && isLoco) {
      roofBox(ctx, 0, y0 + 2.0, 0.5, 0.85, '#3d444c');
      roofBox(ctx, 0, y0 + 7.1, 0.65, 0.65, '#3d444c');
      roundRectFill(ctx, -1.18, y0 + 2.2, 2.36, 5.6, 0.12, '#d9dde3');
    } else if (kind === 'train-steam' && isLoco) {
      roofBox(ctx, 0, y0 + 2.2, 0.85, 0.85, '#d9a441');
      roofBox(ctx, 0, y0 + 6.4, 0.65, 0.65, '#d9a441');
    }
    // Лобовое стекло первого вагона и заднее последнего.
    if (i === 0) roundRectFill(ctx, -0.82, y0 + 0.33, 1.64, 0.44, 0.14, 'rgba(16,24,36,0.9)');
    if (i === cars - 1) roundRectFill(ctx, -0.68, y0 + TRAIN_CAR_LEN - 0.7, 1.36, 0.32, 0.12, 'rgba(16,24,36,0.82)');
  }
}

function drawBulbs(ctx: Ctx, canvasW: number, pxPerMeter: number, frontY: number, bulbs: string[]): void {
  const palette = bulbs.filter(Boolean).slice(0, 2);
  if (palette.length === 0) return;
  const cx = canvasW / 2;
  // Цвета, как в 3D: один — по центру; два — по краям. Первый цвет тега — правый борт машины.
  const xs = palette.length === 1 ? [cx] : [cx + 0.7 * pxPerMeter, cx - 0.7 * pxPerMeter];
  const cy = frontY * pxPerMeter;
  const glowR = 0.8 * pxPerMeter;
  const coreR = 0.32 * pxPerMeter;
  for (let i = 0; i < palette.length; i++) {
    const color = palette[i];
    const x = xs[i];
    const grad = ctx.createRadialGradient(x, cy, 0, x, cy, glowR);
    grad.addColorStop(0, 'rgba(255,255,255,0.95)');
    grad.addColorStop(0.28, rgba(color, 0.95));
    grad.addColorStop(0.62, rgba(color, 0.45));
    grad.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(x, cy, glowR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, cy, coreR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(x - coreR * 0.15, cy - coreR * 0.15, coreR * 0.45, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawProjectionCanvas(
  kind: ProjectionVehicleKind,
  bodyColor: string,
  roofColor: string | undefined,
  bulbs: string[],
): HTMLCanvasElement {
  const dims = projectionDimensions(kind);
  // Равный масштаб по обеим осям, чтобы круги/софиты не растягивались;
  // длинные составы ограничиваем 1024 px по длине, чтобы не раздувать память текстур.
  const pxPerMeter = Math.min(40, 1024 / dims.length);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(24, Math.round(dims.width * pxPerMeter));
  canvas.height = Math.max(48, Math.round(dims.length * pxPerMeter));
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const roof = roofColor || shade(bodyColor, 0.78);
  const glow = Math.max(3, pxPerMeter * 0.28);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  // Рисуем в метрах: X — поперёк (центр 0), Y — от носа к хвосту.
  ctx.translate(canvas.width / 2, 0);
  ctx.scale(pxPerMeter, pxPerMeter);
  if (isTrainProjection(kind)) drawTrain(ctx, kind, bodyColor, roof, glow);
  else drawSingleCar(ctx, kind, bodyColor, roof, glow);
  ctx.restore();
  drawBulbs(ctx, canvas.width, pxPerMeter, 0.78, bulbs);
  return canvas;
}

const cache = new Map<string, VehicleProjection>();

/** Плоская проекция транспорта (вид сверху, с софитами) на землю. Текстуры кэшируются. */
export function getVehicleProjection(
  kind: ProjectionVehicleKind,
  bodyColor: string,
  roofColor: string | undefined,
  bulbs: string[],
): VehicleProjection {
  const palette = (bulbs ?? []).filter(Boolean).slice(0, 2);
  const key = [kind, bodyColor, roofColor ?? '', palette.join(',')].join('|');
  const hit = cache.get(key);
  if (hit) return hit;
  const dims = projectionDimensions(kind);
  const canvas = drawProjectionCanvas(kind, bodyColor, roofColor, palette);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.anisotropy = 4;
  const entry: VehicleProjection = { key, texture, width: dims.width, length: dims.length };
  cache.set(key, entry);
  return entry;
}

/** Непрозрачность проекции по глубине подземного участка (0 — на поверхности, >0 — под землёй). */
export function projectionOpacityForDepth(depth: number): number {
  if (!(depth > 0)) return 0;
  const appear = Math.max(0, Math.min(1, (depth - 0.15) / 1.5));
  const depthFade = Math.max(0.62, 1 - Math.max(0, depth - 6) * 0.03);
  return 0.86 * appear * depthFade;
}
