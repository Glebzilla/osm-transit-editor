import type { Feature, FeatureCollection } from 'geojson';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { LonLat, OsmData } from '../osm/types';
import { wayCoords } from '../osm/types';
import { CURRENT_SEASON, type Season } from '../season';

/**
 * Плоские вертикальные фигурки (билборды) для высоких объектов и растительности.
 * Рисуются в 3D как MapLibre symbol-слои с иконками (вертикальные спрайты-«фигурки»),
 * в 2D — теми же иконками на canvas (Map2D.drawFlatSymbolLayer). Всё плоское, без анимации.
 * Высота иконки в пикселях подбирается по реальной высоте объекта в метрах (тег height
 * или типовое значение) через масштаб 2^zoom / cos(широта).
 */

export type FlatSymbolGroup = 'high' | 'veg';

const PIXEL_RATIO = 2;
const LOGICAL_H = 64;

export interface FlatIcon {
  id: string;
  image: ImageData;
  canvas: HTMLCanvasElement;
}

type DrawFn = (ctx: CanvasRenderingContext2D, w: number, h: number) => void;

function makeIcon(id: string, width: number, draw: DrawFn): FlatIcon {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(width * PIXEL_RATIO));
  canvas.height = LOGICAL_H * PIXEL_RATIO;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Не удалось создать canvas для фигурки');
  ctx.scale(PIXEL_RATIO, PIXEL_RATIO);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  draw(ctx, width, LOGICAL_H);
  return { id, image: ctx.getImageData(0, 0, canvas.width, canvas.height), canvas };
}

function strokeLine(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, width: number, color: string): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

function fillCircle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
  ctx.lineTo(x + rr, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rr);
  ctx.lineTo(x, y + rr);
  ctx.quadraticCurveTo(x, y, x + rr, y);
  ctx.closePath();
}

function fillRoundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, color: string): void {
  roundRect(ctx, x, y, w, h, r);
  ctx.fillStyle = color;
  ctx.fill();
}

// ── Цвета ────────────────────────────────────────────────────────────────────

const LAMP_BULB = {
  led: '#eef5ff',
  sodium: '#ffb04a',
  default: '#f7e8c8',
};

const BROADLEAF_COLORS = [
  { spring: '#a6d264', summer: '#5aa548', autumn: '#e2b93b', evergreen: '#4e8f4e' },
  { spring: '#b6dc74', summer: '#4c9643', autumn: '#e28a34', evergreen: '#548a45' },
  { spring: '#9ccb5c', summer: '#66ad54', autumn: '#c85a36', evergreen: '#3f7f4d' },
];

const CONIFER_COLORS = [
  { spring: '#3f8355', summer: '#2f6c46', autumn: '#347049', winter: '#2a6040' },
  { spring: '#468a5b', summer: '#397a50', autumn: '#3a7750', winter: '#306848' },
];

const BUSH_COLORS: Record<Season, string> = {
  spring: '#9cc85f',
  summer: '#5a9a45',
  autumn: '#c98a3a',
  winter: '#8a7560',
};

// ── Иконки ───────────────────────────────────────────────────────────────────

function drawLamp(ctx: CanvasRenderingContext2D, w: number, h: number, bulb: string): void {
  const cx = 8;
  ctx.fillStyle = '#2f343c';
  ctx.fillRect(cx - 2.2, h - 4, 4.4, 4);
  strokeLine(ctx, cx, h - 4, cx, 11, 2.6, '#3a4049');
  ctx.strokeStyle = '#3a4049';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(cx, 11);
  ctx.quadraticCurveTo(cx + 2, 6.5, cx + 12, 6.5);
  ctx.stroke();
  fillRoundRect(ctx, cx + 10, 4.2, 10, 5.2, 2, '#2c3139');
  fillCircle(ctx, cx + 15, 10.2, 2.7, bulb);
  ctx.strokeStyle = 'rgba(20,22,26,0.55)';
  ctx.lineWidth = 0.7;
  ctx.beginPath();
  ctx.arc(cx + 15, 10.2, 2.7, 0, Math.PI * 2);
  ctx.stroke();
  void w;
}

function drawAntenna(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w / 2;
  strokeLine(ctx, cx, h - 1, cx, 8, 2.1, '#2f353d');
  strokeLine(ctx, cx - 8, 36, cx + 8, 36, 1.5, '#3d4652');
  strokeLine(ctx, cx - 7, 27, cx + 7, 27, 1.5, '#3d4652');
  strokeLine(ctx, cx - 5, 18, cx + 5, 18, 1.5, '#3d4652');
  // Антенные панели по бокам
  fillRoundRect(ctx, 2, 18, 4.2, 14, 1.2, '#4b5561');
  fillRoundRect(ctx, w - 6.2, 18, 4.2, 14, 1.2, '#4b5561');
  fillRoundRect(ctx, cx - 1.2, 8, 2.4, 6, 0.8, '#4b5561');
  fillCircle(ctx, cx, 6.6, 1.5, '#c94b3c');
}

function drawMast(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  // Тонкая решётчатая мачта связи (без красно-белых полос): лёгкий серо-стальной силуэт.
  const cx = w / 2;
  const leg = '#3d4754';
  const thin = '#596575';
  const topY = 9;
  const bottomY = h - 1;
  const halfBottom = 4.6;
  const halfTop = 1.4;
  ctx.strokeStyle = leg;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cx - halfBottom, bottomY);
  ctx.lineTo(cx - halfTop, topY);
  ctx.moveTo(cx + halfBottom, bottomY);
  ctx.lineTo(cx + halfTop, topY);
  ctx.stroke();
  // Поперечины и раскосы
  const levels = 7;
  let prevL = cx - halfBottom; let prevR = cx + halfBottom; let prevY = bottomY;
  for (let i = 1; i <= levels; i++) {
    const t = i / levels;
    const y = bottomY - (bottomY - topY) * t;
    const half = halfBottom - (halfBottom - halfTop) * t;
    const l = cx - half; const r = cx + half;
    strokeLine(ctx, l, y, r, y, 0.9, thin);
    if (i < levels) {
      strokeLine(ctx, prevL, prevY, r, y, 0.75, thin);
      strokeLine(ctx, prevR, prevY, l, y, 0.75, thin);
    }
    prevL = l; prevR = r; prevY = y;
  }
  // Небольшие панели антенн у верха
  fillRoundRect(ctx, cx - 7.2, 14, 3, 9, 0.9, '#4b5664');
  fillRoundRect(ctx, cx + 4.2, 14, 3, 9, 0.9, '#4b5664');
  fillRoundRect(ctx, cx - 1.2, 4.5, 2.4, 8, 0.8, '#4b5664');
  // Тонкая игла и крошечный маячок
  strokeLine(ctx, cx, topY, cx, 2.2, 1, '#4a5562');
  fillCircle(ctx, cx, 2, 1.15, '#c94b3c');
  void w;
}

function drawCommTower(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  // Башня связи (lattice): решётчатая конструкция, но уже, чем раньше.
  const cx = w / 2;
  const legColor = '#414b57';
  const thin = '#5b6776';
  const leftBottom = cx - 6.2; const rightBottom = cx + 6.2;
  const leftTop = cx - 2.2; const rightTop = cx + 2.2;
  const topY = 17;
  strokeLine(ctx, leftBottom, h - 1, leftTop, topY, 1.7, legColor);
  strokeLine(ctx, rightBottom, h - 1, rightTop, topY, 1.7, legColor);
  const levels = 6;
  let prevL = leftBottom; let prevR = rightBottom; let prevY = h - 1;
  for (let i = 1; i <= levels; i++) {
    const t = i / levels;
    const y = h - 1 - (h - 1 - topY) * t;
    const l = leftBottom + (leftTop - leftBottom) * t;
    const r = rightBottom + (rightTop - rightBottom) * t;
    strokeLine(ctx, l, y, r, y, 0.9, thin);
    if (i < levels) {
      strokeLine(ctx, prevL, prevY, r, y, 0.75, thin);
      strokeLine(ctx, prevR, prevY, l, y, 0.75, thin);
    }
    prevL = l; prevR = r; prevY = y;
  }
  // Узкая площадка и три тонкие антенны
  fillRoundRect(ctx, cx - 5.4, 11.5, 10.8, 2.2, 0.8, '#3d4550');
  fillRoundRect(ctx, cx - 6.8, 8.5, 2.2, 10, 0.7, '#4f5a67');
  fillRoundRect(ctx, cx - 1.1, 6.5, 2.2, 10, 0.7, '#4f5a67');
  fillRoundRect(ctx, cx + 4.6, 8.5, 2.2, 10, 0.7, '#4f5a67');
  fillCircle(ctx, cx, 4.5, 1.15, '#c94b3c');
}

/** Мачта связи freestanding: высокий тонкий столб с антеннами и маячком. */
function drawCommMastFreestanding(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w / 2;
  const topY = 12;
  const bottomY = h - 1;
  // Слегка сужающийся столб
  ctx.fillStyle = '#59636f';
  ctx.beginPath();
  ctx.moveTo(cx - 2.2, bottomY);
  ctx.lineTo(cx - 1.25, topY);
  ctx.lineTo(cx + 1.25, topY);
  ctx.lineTo(cx + 2.2, bottomY);
  ctx.closePath();
  ctx.fill();
  // Небольшая площадка с панельными антеннами у верха
  fillRoundRect(ctx, cx - 5.6, 17, 11.2, 1.8, 0.6, '#3d4550');
  fillRoundRect(ctx, cx - 6.9, 13.5, 2.2, 10, 0.6, '#4f5a67');
  fillRoundRect(ctx, cx + 4.7, 13.5, 2.2, 10, 0.6, '#4f5a67');
  fillRoundRect(ctx, cx + 1.2, 15, 1.8, 8, 0.5, '#4f5a67');
  fillRoundRect(ctx, cx - 3.0, 15, 1.8, 8, 0.5, '#4f5a67');
  // Игла и маячок
  strokeLine(ctx, cx, topY, cx, 2.4, 1, '#4a5562');
  fillCircle(ctx, cx, 2.2, 1.1, '#c94b3c');
  void w;
}

function drawPowerTower(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w / 2;
  const color = '#2f343c';
  const thin = '#4b5561';
  const topY = 14;
  strokeLine(ctx, cx - 12, h - 1, cx - 4.5, topY, 2, color);
  strokeLine(ctx, cx + 12, h - 1, cx + 4.5, topY, 2, color);
  strokeLine(ctx, cx, 4, cx - 4.5, topY, 1.8, color);
  strokeLine(ctx, cx, 4, cx + 4.5, topY, 1.8, color);
  // траверсы
  strokeLine(ctx, 4, 25, w - 4, 25, 2, color);
  strokeLine(ctx, 9, 37, w - 9, 37, 1.8, color);
  strokeLine(ctx, cx - 10, 52, cx + 10, 52, 1.4, thin);
  // изоляторы
  for (const x of [5, w - 5]) {
    strokeLine(ctx, x, 25, x, 29.5, 1.3, '#3d4652');
  }
  for (const x of [10, w - 10]) {
    strokeLine(ctx, x, 37, x, 41, 1.1, '#3d4652');
  }
  // решётка
  const levels = [25, 37, 52, h - 1];
  for (let i = 0; i < levels.length - 1; i++) {
    const y0 = levels[i]; const y1 = levels[i + 1];
    const t0 = (h - 1 - y0) / (h - 1 - topY); const t1 = (h - 1 - y1) / (h - 1 - topY);
    const l0 = cx - 4.5 - (7.5) * t0; const r0 = cx + 4.5 + 7.5 * t0;
    const l1 = cx - 4.5 - 7.5 * t1; const r1 = cx + 4.5 + 7.5 * t1;
    strokeLine(ctx, l0, y0, r1, y1, 0.9, thin);
    strokeLine(ctx, r0, y0, l1, y1, 0.9, thin);
  }
}

function drawPowerPole(ctx: CanvasRenderingContext2D, w: number, h: number, poleColor: string): void {
  const cx = w / 2;
  strokeLine(ctx, cx, h - 1, cx, 6, 2.7, poleColor);
  strokeLine(ctx, cx - 12, 13, cx + 12, 13, 2.1, '#4a4038');
  strokeLine(ctx, cx - 8, 22, cx + 8, 22, 1.6, '#4a4038');
  // изоляторы
  for (const x of [cx - 11, cx, cx + 11]) fillRoundRect(ctx, x - 1.2, 8.8, 2.4, 4.2, 0.8, '#e6ebf0');
  for (const x of [cx - 7, cx + 7]) fillRoundRect(ctx, x - 1, 18.4, 2, 3.6, 0.7, '#dbe2e9');
  ctx.strokeStyle = 'rgba(25,28,32,0.35)';
  ctx.lineWidth = 0.6;
  ctx.strokeRect(cx - 12, 13, 24, 0.1);
}

function drawWaterTower(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const cx = w / 2;
  const leg = '#4a5360';
  strokeLine(ctx, cx - 12, h - 1, cx - 5, 30, 1.9, leg);
  strokeLine(ctx, cx + 12, h - 1, cx + 5, 30, 1.9, leg);
  strokeLine(ctx, cx - 4, h - 1, cx - 2, 30, 1.4, leg);
  strokeLine(ctx, cx + 4, h - 1, cx + 2, 30, 1.4, leg);
  strokeLine(ctx, cx - 9, 46, cx + 9, 46, 1.1, leg);
  strokeLine(ctx, cx - 8, 46, cx + 5, 56, 1, leg);
  strokeLine(ctx, cx + 8, 46, cx - 5, 56, 1, leg);
  // бак
  fillRoundRect(ctx, cx - 12, 9, 24, 22, 3, '#7c99b0');
  ctx.fillStyle = 'rgba(40,60,80,0.35)';
  ctx.fillRect(cx - 12, 15, 24, 1.5);
  ctx.fillRect(cx - 12, 24, 24, 1.5);
  ctx.strokeStyle = '#4f677d';
  ctx.lineWidth = 1.1;
  roundRect(ctx, cx - 12, 9, 24, 22, 3);
  ctx.stroke();
  // крыша
  ctx.fillStyle = '#5d7b94';
  ctx.beginPath();
  ctx.moveTo(cx - 13.5, 9.5);
  ctx.lineTo(cx, 2.5);
  ctx.lineTo(cx + 13.5, 9.5);
  ctx.closePath();
  ctx.fill();
  strokeLine(ctx, cx, 2.5, cx, 0.6, 1.2, '#4a5360');
}

function drawBroadleaf(ctx: CanvasRenderingContext2D, w: number, h: number, color: string): void {
  const cx = w / 2;
  ctx.fillStyle = '#6b4c30';
  ctx.fillRect(cx - 2.3, 41, 4.6, 23);
  const parts: Array<[number, number, number]> = [
    [cx, 26, 15], [cx - 10, 33, 9], [cx + 10, 33, 9], [cx, 15, 9], [cx - 6, 22, 8], [cx + 7, 23, 8],
  ];
  ctx.fillStyle = color;
  for (const [x, y, r] of parts) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = 'rgba(25,40,20,0.35)';
  ctx.lineWidth = 1;
  for (const [x, y, r] of [[cx, 26, 15], [cx - 10, 33, 9], [cx + 10, 33, 9]]) {
    ctx.beginPath();
    ctx.arc(x, y, r, Math.PI * 0.15, Math.PI * 0.85);
    ctx.stroke();
  }
  void h;
}

function drawBareTree(ctx: CanvasRenderingContext2D, w: number, h: number, variant: number): void {
  const cx = w / 2;
  const color = '#6d5945';
  strokeLine(ctx, cx, h - 1, cx, 31, 3.2, color);
  const branches: Array<[number, number, number, number, number]> = variant === 0
    ? [[cx, 36, cx - 12, 17, 2], [cx, 36, cx + 13, 15, 2], [cx, 30, cx + 1, 7, 1.8], [cx - 6, 27, cx - 15, 24, 1.3], [cx + 7, 26, cx + 16, 23, 1.3]]
    : [[cx, 37, cx - 13, 21, 2], [cx, 35, cx + 11, 12, 2], [cx, 29, cx - 2, 6, 1.8], [cx - 8, 29, cx - 16, 12, 1.3], [cx + 5, 21, cx + 14, 22, 1.3]];
  for (const [x1, y1, x2, y2, lw] of branches) strokeLine(ctx, x1, y1, x2, y2, lw, color);
  // мелкие веточки
  strokeLine(ctx, cx - 12, 17, cx - 15, 10, 1.1, color);
  strokeLine(ctx, cx + 13, 15, cx + 16, 9, 1.1, color);
  strokeLine(ctx, cx + 1, 7, cx - 3, 3, 1, color);
  void w; void h;
}

function drawConifer(ctx: CanvasRenderingContext2D, w: number, h: number, color: string): void {
  const cx = w / 2;
  ctx.fillStyle = '#5c4030';
  ctx.fillRect(cx - 2.3, 55, 4.6, 9);
  ctx.fillStyle = color;
  const tiers: Array<[number, number, number]> = [[3, 20, 8], [15, 39, 12.5], [29, 59, 15.5]];
  for (const [topY, botY, half] of tiers) {
    ctx.beginPath();
    ctx.moveTo(cx, topY);
    ctx.lineTo(cx + half, botY);
    ctx.lineTo(cx - half, botY);
    ctx.closePath();
    ctx.fill();
  }
  ctx.strokeStyle = 'rgba(15,35,20,0.4)';
  ctx.lineWidth = 0.9;
  for (const [topY, botY, half] of tiers) {
    ctx.beginPath();
    ctx.moveTo(cx, topY);
    ctx.lineTo(cx + half, botY);
    ctx.lineTo(cx - half, botY);
    ctx.closePath();
    ctx.stroke();
  }
  void h;
}

function drawBush(ctx: CanvasRenderingContext2D, w: number, h: number, color: string, winter: boolean): void {
  const cx = w / 2;
  if (winter) {
    const twig = color;
    strokeLine(ctx, cx - 7, h - 2, cx - 10, 42, 1.4, twig);
    strokeLine(ctx, cx + 7, h - 2, cx + 10, 42, 1.4, twig);
    strokeLine(ctx, cx, h - 2, cx, 39, 1.6, twig);
    strokeLine(ctx, cx - 3, 47, cx - 13, 41, 1.1, twig);
    strokeLine(ctx, cx + 3, 47, cx + 13, 41, 1.1, twig);
    strokeLine(ctx, cx - 1, 41, cx - 8, 35, 1, twig);
    strokeLine(ctx, cx + 1, 41, cx + 8, 35, 1, twig);
    return;
  }
  ctx.fillStyle = '#6b4c30';
  ctx.fillRect(cx - 1.5, 54, 3, 9);
  const parts: Array<[number, number, number]> = [[cx - 7, 49, 7.5], [cx + 7, 49, 7.5], [cx, 44, 9.5], [cx, 51, 9]];
  ctx.fillStyle = color;
  for (const [x, y, r] of parts) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = 'rgba(25,40,20,0.3)';
  ctx.lineWidth = 0.9;
  ctx.beginPath();
  ctx.arc(cx, 44, 9.5, Math.PI * 0.2, Math.PI * 0.8);
  ctx.stroke();
}

function drawBushCluster(ctx: CanvasRenderingContext2D, w: number, h: number, color: string, winter: boolean): void {
  const centers = [8, 20, 31];
  for (let i = 0; i < centers.length; i++) {
    const cx = centers[i];
    const top = 42 + (i % 2) * 4;
    if (winter) {
      strokeLine(ctx, cx, h - 1, cx, top, 1.3, color);
      strokeLine(ctx, cx - 1, top + 8, cx - 7, top - 2, 1, color);
      strokeLine(ctx, cx + 1, top + 8, cx + 7, top - 2, 1, color);
    } else {
      fillCircle(ctx, cx, top + 10, 6.2, color);
      fillCircle(ctx, cx - 4.5, top + 14, 4.8, color);
      fillCircle(ctx, cx + 4.5, top + 14, 4.8, color);
    }
  }
  void w;
}

/** Все иконки для текущего сезона. id — значение свойства icon у фич. */
export function createFlatSymbolImages(season: Season): FlatIcon[] {
  const icons: FlatIcon[] = [];
  icons.push(makeIcon('flat-lamp-led', 28, (c, w, h) => drawLamp(c, w, h, LAMP_BULB.led)));
  icons.push(makeIcon('flat-lamp-sodium', 28, (c, w, h) => drawLamp(c, w, h, LAMP_BULB.sodium)));
  icons.push(makeIcon('flat-lamp-default', 28, (c, w, h) => drawLamp(c, w, h, LAMP_BULB.default)));
  icons.push(makeIcon('flat-antenna', 26, drawAntenna));
  icons.push(makeIcon('flat-mast', 16, drawMast));
  icons.push(makeIcon('flat-comm-tower', 21, drawCommTower));
  icons.push(makeIcon('flat-comm-mast-freestanding', 15, drawCommMastFreestanding));
  icons.push(makeIcon('flat-power-tower', 50, drawPowerTower));
  icons.push(makeIcon('flat-power-pole', 30, (c, w, h) => drawPowerPole(c, w, h, '#7a8998')));
  icons.push(makeIcon('flat-power-pole-wood', 30, (c, w, h) => drawPowerPole(c, w, h, '#7a5a3d')));
  icons.push(makeIcon('flat-water-tower', 38, drawWaterTower));

  for (let i = 0; i < BROADLEAF_COLORS.length; i++) {
    const pal = BROADLEAF_COLORS[i];
    const color = season === 'winter' ? pal.evergreen : pal[season];
    icons.push(makeIcon('flat-tree-broad-' + i, 42, (c, w, h) => drawBroadleaf(c, w, h, color)));
  }
  for (let i = 0; i < 2; i++) {
    icons.push(makeIcon('flat-tree-bare-' + i, 42, (c, w, h) => drawBareTree(c, w, h, i)));
  }
  for (let i = 0; i < 2; i++) {
    icons.push(makeIcon('flat-tree-conifer-' + i, 36, (c, w, h) => drawConifer(c, w, h, CONIFER_COLORS[i][season])));
  }
  icons.push(makeIcon('flat-bush', 32, (c, w, h) => drawBush(c, w, h, BUSH_COLORS[season], season === 'winter')));
  icons.push(makeIcon('flat-bush-cluster', 40, (c, w, h) => drawBushCluster(c, w, h, BUSH_COLORS[season], season === 'winter')));
  return icons;
}

// ── Данные ───────────────────────────────────────────────────────────────────

interface FlatProps extends Record<string, unknown> {
  icon: string;
  h: number;
  cat: string;
  /** Направление фонаря/стрелы в градусах от севера (0–360), если задано тегом. */
  dir?: number;
}

/** Направление из тегов light:direction / lamp:direction / direction (градусы или румб). */
function parseLampDirection(tags: Record<string, string>): number | undefined {
  const raw = (tags['light:direction'] ?? tags['lamp:direction'] ?? tags.direction ?? '').trim().toLowerCase();
  if (!raw) return undefined;
  const num = parseFloat(raw.replace(',', '.'));
  if (Number.isFinite(num)) return ((num % 360) + 360) % 360;
  const compass: Record<string, number> = {
    n: 0, ne: 45, e: 90, se: 135, s: 180, sw: 225, w: 270, nw: 315,
    'с': 0, 'св': 45, 'в': 90, 'юв': 135, 'ю': 180, 'юз': 225, 'з': 270, 'сз': 315,
  };
  return compass[raw];
}

function hash32(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function parseHeightTag(tags: Record<string, string>, fallback: number, min: number, max: number): number {
  const raw = (tags.height ?? tags['height:m'] ?? '').trim();
  if (raw) {
    const n = parseFloat(raw.replace(',', '.').replace(/[^d.].*$/, ''));
    if (Number.isFinite(n) && n > 0) return Math.max(min, Math.min(max, n));
  }
  return fallback;
}

function pointInRing(lon: number, lat: number, ring: LonLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0]; const yi = ring[i][1];
    const xj = ring[j][0]; const yj = ring[j][1];
    const intersect = ((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function ringAreaM2(ring: LonLat[]): number {
  if (ring.length < 4) return 0;
  const lat0 = ring[0][1] * Math.PI / 180;
  const kx = 111320 * Math.cos(lat0);
  const ky = 110540;
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += (ring[j][0] * kx) * (ring[i][1] * ky) - (ring[i][0] * kx) * (ring[j][1] * ky);
  }
  return Math.abs(area) / 2;
}

function sampleInsideRing(ring: LonLat[], target: number, seed: string | number): LonLat[] {
  const out: LonLat[] = [];
  if (target <= 0) return out;
  let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
  for (const p of ring) {
    if (p[0] < minLon) minLon = p[0];
    if (p[0] > maxLon) maxLon = p[0];
    if (p[1] < minLat) minLat = p[1];
    if (p[1] > maxLat) maxLat = p[1];
  }
  const area = ringAreaM2(ring);
  if (area < 150) return out;
  const cellArea = area / Math.max(1, target);
  // Шаг сетки: немного меньше «квадратного корня из площади на символ», чтобы после отбора внутри контура хватало.
  const step = Math.max(6, Math.sqrt(cellArea) * 0.82);
  const lat0 = (minLat + maxLat) / 2;
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180);
  const ky = 110540;
  const dLon = step / kx; const dLat = step / ky;
  const cols = Math.min(40, Math.max(1, Math.ceil((maxLon - minLon) / dLon) + 1));
  const rows = Math.min(40, Math.max(1, Math.ceil((maxLat - minLat) / dLat) + 1));
  for (let r = 0; r < rows && out.length < target; r++) {
    for (let c = 0; c < cols && out.length < target; c++) {
      const h = hash32(seed + ':' + r + ':' + c);
      const jx = ((h % 1000) / 1000 - 0.5) * 0.55;
      const jy = (((h >>> 10) % 1000) / 1000 - 0.5) * 0.55;
      const lon = minLon + (c + 0.5 + jx) * dLon;
      const lat = minLat + (r + 0.5 + jy) * dLat;
      if (pointInRing(lon, lat, ring)) out.push([lon, lat]);
    }
  }
  // Если сетка не попала внутрь (узкий/фигурный контур) — пробуем центр и точки вдоль рёбер ближе к центру.
  if (out.length === 0) {
    let sx = 0; let sy = 0; for (const p of ring) { sx += p[0]; sy += p[1]; }
    const center: LonLat = [sx / ring.length, sy / ring.length];
    if (pointInRing(center[0], center[1], ring)) out.push(center);
  }
  return out;
}

/** Сетка точек-образцов внутри контура (для топографических значков лугов, садов, кладбищ). */
export function samplePatternInRing(ring: LonLat[], areaPerPoint: number, maxCount: number, seed: string | number): LonLat[] {
  const area = ringAreaM2(ring);
  if (area < 120) return [];
  const target = Math.max(1, Math.min(maxCount, Math.round(area / Math.max(50, areaPerPoint))));
  return sampleInsideRing(ring, target, seed);
}

type TreeKind = 'broad' | 'conifer' | 'bare';

function treeIconFor(tags: Record<string, string>, hash: number, season: Season, fallback: 'broad' | 'mixed' | 'conifer' = 'mixed'): { icon: string; h: number; kind: TreeKind } {
  const leafType = (tags.leaf_type ?? '').toLowerCase();
  const leafCycle = (tags.leaf_cycle ?? '').toLowerCase();
  const species = ((tags.species ?? '') + ' ' + (tags.genus ?? '') + ' ' + (tags['species:ru'] ?? '')).toLowerCase();
  const coniferSpecies = /ель|сосн|пихт|кедр|spruce|pine|fir|cedar|picea|pinus|abies|thuja|туя|можжевельник|juniper/.test(species);
  const larch = /лиственниц|larix/.test(species);
  let kind: 'broad' | 'conifer';
  if (leafType === 'needleleaved') kind = 'conifer';
  else if (leafType === 'broadleaved' || leafType === 'leafless') kind = 'broad';
  else if (coniferSpecies && !larch) kind = 'conifer';
  else if (leafCycle === 'evergreen') kind = coniferSpecies ? 'conifer' : 'broad';
  else if (leafType === 'mixed') kind = hash % 2 === 0 ? 'conifer' : 'broad';
  else if (fallback === 'conifer') kind = 'conifer';
  else if (fallback === 'broad') kind = 'broad';
  else kind = hash % 4 === 0 ? 'conifer' : 'broad';

  let bare = false;
  if (season === 'winter') {
    if (kind === 'conifer') bare = larch;
    else bare = leafCycle !== 'evergreen';
  }
  const defaultH = kind === 'conifer' ? 14 : 10;
  const variance = 0.85 + ((hash >>> 8) % 100) / 100 * 0.3;
  const h = parseHeightTag(tags, defaultH * variance, 2, 45);
  let icon: string;
  if (bare) icon = 'flat-tree-bare-' + (hash % 2);
  else if (kind === 'conifer') icon = 'flat-tree-conifer-' + (hash % 2);
  else icon = 'flat-tree-broad-' + (hash % 3);
  return { icon, h, kind: bare ? 'bare' : kind };
}

export interface FlatSymbolData {
  high: FeatureCollection;
  veg: FeatureCollection;
}

function emptyFC(): FeatureCollection {
  return { type: 'FeatureCollection', features: [] };
}

export function buildFlatSymbolData(data: OsmData, season: Season, options?: { denseForest?: boolean }): FlatSymbolData {
  const denseForest = !!options?.denseForest;
  const high: Feature[] = [];
  const veg: Feature[] = [];
  const pushPoint = (arr: Feature[], lon: number, lat: number, props: FlatProps): void => {
    arr.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: props });
  };

  for (const node of data.nodes.values()) {
    const t = node.tags;
    if (!t) continue;
    const baseHash = hash32('n' + node.id);
    // Высокие объекты
    if (t.highway === 'street_lamp') {
      const src = ((t.lamp_type ?? '') + ' ' + (t['light:method'] ?? '') + ' ' + (t['light:source'] ?? '') + ' ' + (t.lamp ?? '')).toLowerCase();
      const colour = (t['light:colour'] ?? '').toLowerCase();
      let icon = 'flat-lamp-default';
      if (src.includes('led') || colour === 'white') icon = 'flat-lamp-led';
      else if (src.includes('sodium') || colour === 'orange' || colour === 'yellow') icon = 'flat-lamp-sodium';
      const mount = (t.lamp_mount ?? t.support ?? '').toLowerCase();
      const defaultH = mount === 'high_mast' ? 30 : 9;
      const lampDir = parseLampDirection(t);
      pushPoint(high, node.lon, node.lat, {
        icon, h: parseHeightTag(t, defaultH, 2, 80), cat: 'lamp',
        ...(lampDir !== undefined ? { dir: lampDir } : {}),
      });
    } else if (t.man_made === 'antenna') {
      pushPoint(high, node.lon, node.lat, { icon: 'flat-antenna', h: parseHeightTag(t, 8, 1.5, 80), cat: 'tall' });
    } else if (t.man_made === 'mast' || t.man_made === 'communication_mast') {
      const kindText = ((t['tower:type'] ?? '') + ' ' + (t['tower:construction'] ?? '') + ' ' + (t.construction ?? '') + ' ' + (t.support ?? '')).toLowerCase();
      const isLattice = /lattice|truss/.test(kindText);
      const isFreestanding = /freestanding|monopole|pole/.test(kindText) || !isLattice;
      pushPoint(high, node.lon, node.lat, {
        icon: isFreestanding ? 'flat-comm-mast-freestanding' : 'flat-mast',
        h: parseHeightTag(t, 35, 4, 200), cat: 'tall',
      });
    } else if (t.man_made === 'communications_tower'
      || (t.man_made === 'tower' && /communication|telecom|transmit|radio|antenna/.test((t['tower:type'] ?? '').toLowerCase()))) {
      const kindText = ((t['tower:type'] ?? '') + ' ' + (t['tower:construction'] ?? '') + ' ' + (t.construction ?? '') + ' ' + (t.support ?? '')).toLowerCase();
      const isFreestanding = /freestanding|monopole|pole/.test(kindText);
      pushPoint(high, node.lon, node.lat, {
        icon: isFreestanding ? 'flat-comm-mast-freestanding' : 'flat-comm-tower',
        h: parseHeightTag(t, isFreestanding ? 35 : 45, 8, 250), cat: 'tall',
      });
    } else if (t.power === 'tower') {
      pushPoint(high, node.lon, node.lat, { icon: 'flat-power-tower', h: parseHeightTag(t, 30, 8, 120), cat: 'tall' });
    } else if (t.power === 'pole') {
      const icon = (t.material ?? '').toLowerCase() === 'wood' ? 'flat-power-pole-wood' : 'flat-power-pole';
      pushPoint(high, node.lon, node.lat, { icon, h: parseHeightTag(t, 9, 3, 30), cat: 'tall' });
    } else if (t.man_made === 'water_tower') {
      // Водонапорные башни — вместе с вышками/ЛЭП в группе «Фонари и вышки» (по умолчанию выключена).
      pushPoint(high, node.lon, node.lat, { icon: 'flat-water-tower', h: parseHeightTag(t, 22, 6, 100), cat: 'tower' });
    }

    // Растительность (точечные объекты)
    if (t.natural === 'tree') {
      const tree = treeIconFor(t, baseHash, season, 'broad');
      pushPoint(veg, node.lon, node.lat, { icon: tree.icon, h: tree.h, cat: 'tree' });
    } else if (t.natural === 'shrub' || t.natural === 'shrubbery' || (t.natural === 'scrub' && t.area !== 'no')) {
      pushPoint(veg, node.lon, node.lat, { icon: 'flat-bush', h: parseHeightTag(t, 1.4, 0.5, 6), cat: 'bush' });
    }
  }

  // В виде из кабины лес/аллеи/кусты рисуются заметно гуще (больше деревьев на ту же площадь).
  // В кабине лес умеренной густоты: ~10–15 м между деревьями (≈200 м² на дерево; шаг сетки ≈11–12 м).
  let forestBudget = denseForest ? 12000 : 600;
  let scrubBudget = denseForest ? 1400 : 500;
  let rowBudget = denseForest ? 3200 : 750;

  for (const way of data.ways.values()) {
    const t = way.tags;
    if (!t) continue;
    const natural = t.natural ?? '';
    const landuse = t.landuse ?? '';
    const wayHash = hash32('w' + way.id);

    if (natural === 'tree_row') {
      if (rowBudget <= 0) continue;
      const coords = wayCoords(way, data);
      if (coords.length < 2) continue;
      let acc = 0;
      let nextAt = denseForest ? 5 : 6;
      let count = 0;
      const rowStepBase = denseForest ? 5 : 12;
      const rowStepVar = denseForest ? 5 : 6;
      const rowMax = denseForest ? 420 : 140;
      for (let i = 1; i < coords.length && rowBudget > 0; i++) {
        const a = coords[i - 1]; const b = coords[i];
        const segLen = Math.hypot((b[0] - a[0]) * 111320 * Math.cos(a[1] * Math.PI / 180), (b[1] - a[1]) * 110540);
        if (segLen <= 0.01) continue;
        while (nextAt <= acc + segLen && rowBudget > 0 && count < rowMax) {
          const frac = (nextAt - acc) / segLen;
          const lon = a[0] + (b[0] - a[0]) * frac;
          const lat = a[1] + (b[1] - a[1]) * frac;
          const tree = treeIconFor(t, wayHash + count * 31, season, 'broad');
          pushPoint(veg, lon, lat, { icon: tree.icon, h: tree.h, cat: 'tree_row' });
          rowBudget--;
          count++;
          nextAt += rowStepBase + ((wayHash + count * 7) % rowStepVar);
        }
        acc += segLen;
      }
      continue;
    }

    if (natural === 'wood' || landuse === 'forest') {
      if (forestBudget <= 0) continue;
      const coords = wayCoords(way, data);
      if (coords.length < 4) continue;
      const first = coords[0]; const last = coords[coords.length - 1];
      if (Math.hypot((last[0] - first[0]) * 111320 * Math.cos(first[1] * Math.PI / 180), (last[1] - first[1]) * 110540) > 2) continue;
      const area = ringAreaM2(coords);
      // Плотнее примерно на треть (+31%): 5100 / 1.31 ≈ 3900; потолок и общий запас тоже ×1.31–1.33.
      const target = Math.max(1, Math.min(denseForest ? 650 : 20, Math.round(area / (denseForest ? 200 : 3900))));
      const points = sampleInsideRing(coords, Math.min(target, forestBudget), 'f' + way.id);
      const leafType = (t.leaf_type ?? '').toLowerCase();
      const fallback: 'broad' | 'mixed' | 'conifer' = leafType === 'needleleaved' ? 'conifer' : leafType === 'broadleaved' ? 'broad' : 'mixed';
      for (let i = 0; i < points.length && forestBudget > 0; i++) {
        const tree = treeIconFor(t, wayHash + i * 17, season, fallback);
        pushPoint(veg, points[i][0], points[i][1], { icon: tree.icon, h: tree.h, cat: 'forest' });
        forestBudget--;
      }
      continue;
    }

    if (natural === 'scrub' || natural === 'shrubbery') {
      if (scrubBudget <= 0) continue;
      const coords = wayCoords(way, data);
      if (coords.length < 4) continue;
      const first = coords[0]; const last = coords[coords.length - 1];
      if (Math.hypot((last[0] - first[0]) * 111320 * Math.cos(first[1] * Math.PI / 180), (last[1] - first[1]) * 110540) > 2) continue;
      const area = ringAreaM2(coords);
      const target = Math.max(1, Math.min(10, Math.round(area / 420)));
      const points = sampleInsideRing(coords, Math.min(target, scrubBudget), 's' + way.id);
      for (let i = 0; i < points.length && scrubBudget > 0; i++) {
        pushPoint(veg, points[i][0], points[i][1], { icon: 'flat-bush-cluster', h: parseHeightTag(t, 1.3, 0.5, 5), cat: 'scrub' });
        scrubBudget--;
      }
    }
  }

  return {
    high: { type: 'FeatureCollection', features: high },
    veg: { type: 'FeatureCollection', features: veg },
  };
}

// ── Слои и менеджер ──────────────────────────────────────────────────────────

interface FlatLayerDef {
  id: string;
  source: 'flat-high' | 'flat-veg';
  group: FlatSymbolGroup;
  minzoom: number;
  filter?: unknown;
}

export const FLAT_LAYER_DEFS: FlatLayerDef[] = [
  { id: 'flat-high-tall', source: 'flat-high', group: 'high', minzoom: 13, filter: ['!=', ['get', 'cat'], 'lamp'] },
  { id: 'flat-high-lamps', source: 'flat-high', group: 'high', minzoom: 16, filter: ['==', ['get', 'cat'], 'lamp'] },
  { id: 'flat-veg-forest', source: 'flat-veg', group: 'veg', minzoom: 13, filter: ['in', ['get', 'cat'], ['literal', ['forest', 'tree_row']]] },
  { id: 'flat-veg-trees', source: 'flat-veg', group: 'veg', minzoom: 15, filter: ['==', ['get', 'cat'], 'tree'] },
  { id: 'flat-veg-bushes', source: 'flat-veg', group: 'veg', minzoom: 15, filter: ['in', ['get', 'cat'], ['literal', ['bush', 'scrub']]] },
];

/** Размер иконки (icon-size) для MapLibre: реальная высота h (м) → пиксели по широте и зуму. */
export function iconSizeExpression(lat: number): unknown {
  const cos = Math.max(0.05, Math.cos(lat * Math.PI / 180));
  const k = 512 / (40075016 * cos * LOGICAL_H);
  const at = (z: number): number => Number((k * Math.pow(2, z)).toFixed(10));
  // Zoom обязан быть входом верхнего interpolate, поэтому ограничение размера — внутри значений остановок.
  const out = (z: number): unknown[] => ['min', 3.8, ['max', 0.05, ['*', ['get', 'h'], at(z)]]];
  return ['interpolate', ['exponential', 2], ['zoom'], 10, out(10), 14, out(14), 18, out(18), 22, out(22)];
}

type MapLike = Pick<MapLibreMap, 'getSource' | 'addSource' | 'getLayer' | 'addLayer' | 'setLayoutProperty' | 'hasImage' | 'addImage' | 'getCenter' | 'triggerRepaint'>;

/**
 * Размер иконок в виде «За рулём»: реальная высота h (м) под перспективу кабины
 * (высота глаз 2,35 м). Символьный слой не знает глубину, поэтому считаем экранный
 * размер как у объекта на опорном расстоянии ~35 м: px = focal * h / D.
 */
function driverFlatIconSizeExpression(canvasH: number): unknown {
  const fov = 0.6435011087932844;
  const focal = 0.5 * Math.max(240, canvasH) / Math.tan(fov / 2);
  const k = focal / (35 * LOGICAL_H);
  return ['min', 4.5, ['max', 0.02, ['*', ['get', 'h'], Number(k.toFixed(10))]]];
}

export class FlatSymbolsManager {
  private attached = false;
  private groups: Record<FlatSymbolGroup, boolean> = { high: false, veg: false };
  /** Вид «За рулём»: реальные размеры деревьев/столбов/вышек. */
  private driverRealScale = false;
  /** В 3D-виде из кабины нативные плоские слои скрыты: их рисует Buildings3DLayer с общим z-буфером. */
  private nativeHidden = false;
  /** Общий выключатель дополнительных 3D-объектов. */
  private extrasHidden = false;
  /** В обычном 3D-виде фонари рисуются объёмными моделями — плоские иконки фонарей скрываем. */
  private lampsHidden = false;
  private sizeLat: number | null = null;
  private failed = false;
  private pendingData: OsmData | null = null;
  private iconSeason: Season | null = null;

  constructor(private map: MapLike) {}

  attach(): void {
    if (this.attached || this.failed) return;
    try {
      const map = this.map;
      const season = seasonNow();
      this.iconSeason = season;
      const icons = createFlatSymbolImages(season);
      for (const icon of icons) {
        if (map.hasImage(icon.id)) continue;
        map.addImage(icon.id, icon.image, { pixelRatio: PIXEL_RATIO });
      }
      for (const source of ['flat-high', 'flat-veg'] as const) {
        if (!map.getSource(source)) {
          map.addSource(source, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        }
      }
      const lat = map.getCenter().lat;
      this.sizeLat = lat;
      const sizeExpr = iconSizeExpression(lat);
      const beforeId = map.getLayer('bridges-3d') ? 'bridges-3d' : map.getLayer('routes-3d') ? 'routes-3d' : undefined;
      for (const def of FLAT_LAYER_DEFS) {
        if (map.getLayer(def.id)) continue;
        const layer: Record<string, unknown> = {
          id: def.id,
          type: 'symbol',
          source: def.source,
          minzoom: def.minzoom,
          layout: {
            visibility: 'none',
            'icon-image': ['get', 'icon'],
            'icon-anchor': 'bottom',
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            'icon-size': sizeExpr,
          },
        };
        if (def.filter !== undefined) layer.filter = def.filter;
        if (beforeId) map.addLayer(layer as never, beforeId);
        else map.addLayer(layer as never);
      }
      this.attached = true;
      this.applySizeExpression();
      this.applyVisibility();
      if (this.pendingData) { const ready = this.pendingData; this.pendingData = null; this.setData(ready); }
    } catch (error) {
      this.failed = true;
      console.warn('Плоские фигурки:', error);
    }
  }

  setData(data: OsmData): void {
    if (!this.attached) { this.pendingData = data; return; }
    try {
      const season = seasonNow();
      if (this.iconSeason !== season) {
        // Сменилось полушарие/сезон (например, переехали в южное полушарие) — перекрашиваем иконки.
        this.iconSeason = season;
        const mapAny = this.map as unknown as { hasImage?: (id: string) => boolean; removeImage?: (id: string) => void; addImage: (id: string, image: ImageData, options?: { pixelRatio?: number }) => void };
        for (const icon of createFlatSymbolImages(season)) {
          if (typeof mapAny.removeImage === 'function' && mapAny.hasImage?.(icon.id)) mapAny.removeImage(icon.id);
          mapAny.addImage(icon.id, icon.image, { pixelRatio: PIXEL_RATIO });
        }
      }
      const built = buildFlatSymbolData(data, season);
      const map = this.map;
      for (const [source, fc] of [['flat-high', built.high], ['flat-veg', built.veg]] as const) {
        const src = map.getSource(source) as { setData?: (value: unknown) => void } | undefined;
        src?.setData?.(fc);
      }
      // При переезде в другой город (заметная смена широты) обновляем масштаб иконок.
      const lat = map.getCenter().lat;
      if (this.sizeLat === null || Math.abs(lat - this.sizeLat) > 1) {
        this.sizeLat = lat;
        this.applySizeExpression();
      }
      map.triggerRepaint();
    } catch (error) {
      console.warn('Плоские фигурки (данные):', error);
    }
  }

  setGroupVisible(group: FlatSymbolGroup, on: boolean): void {
    if (this.groups[group] === on) return;
    this.groups[group] = on;
    this.applyVisibility();
  }

  /** Реальные размеры деревьев/столбов/вышек в виде из кабины. */
  setDriverRealScale(on: boolean): void {
    if (this.driverRealScale === on) return;
    this.driverRealScale = on;
    this.applySizeExpression();
    this.map.triggerRepaint();
  }

  setNativeHidden(on: boolean): void {
    if (this.nativeHidden === on) return;
    this.nativeHidden = on;
    this.applyVisibility();
  }

  setExtrasHidden(on: boolean): void {
    if (this.extrasHidden === on) return;
    this.extrasHidden = on;
    this.applyVisibility();
  }

  setLampsHidden(on: boolean): void {
    if (this.lampsHidden === on) return;
    this.lampsHidden = on;
    this.applyVisibility();
  }

  private applySizeExpression(): void {
    if (!this.attached) return;
    const lat = this.sizeLat ?? this.map.getCenter().lat;
    let expr: unknown;
    if (this.driverRealScale) {
      const canvas = (this.map as unknown as { getCanvas?: () => { clientHeight?: number } }).getCanvas?.();
      expr = driverFlatIconSizeExpression(canvas?.clientHeight ?? 800);
    } else {
      expr = iconSizeExpression(lat);
    }
    for (const def of FLAT_LAYER_DEFS) {
      if (this.map.getLayer(def.id)) this.map.setLayoutProperty(def.id, 'icon-size', expr as never);
    }
  }

  private applyVisibility(): void {
    if (!this.attached) return;
    for (const def of FLAT_LAYER_DEFS) {
      if (!this.map.getLayer(def.id)) continue;
      const on = this.groups[def.group] && !this.nativeHidden && !this.extrasHidden
        && !(this.lampsHidden && def.id === 'flat-high-lamps');
      this.map.setLayoutProperty(def.id, 'visibility', on ? 'visible' : 'none');
    }
    this.map.triggerRepaint();
  }
}

function seasonNow(): Season {
  return CURRENT_SEASON;
}
