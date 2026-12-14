import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { distanceMeters, type LonLat, type OsmData, type OsmRelation, type OsmWay } from '../osm/types';

/**
 * Новогодние украшения из OSM (`xmas:feature`): процедурные ёлки, конусы,
 * гирлянды, ярмарки и билборды с иконками. Один custom layer поверх карты,
 * как Routes3DLayer; всё строится заново только при смене данных.
 */

const ORIGIN: [number, number] = [49.105, 55.774];
const MAX_OBJECTS = 300;

interface FeatureMeta {
  emoji: string;
  label: string;
  accent: string;
  height?: number;
}

const FEATURE_META: Record<string, FeatureMeta> = {
  tree: { emoji: '🎄', label: 'Новогодняя ёлка', accent: '#ffd35a' },
  cone: { emoji: '🎄', label: 'Ёлка-конус', accent: '#7dffc4' },
  lighting: { emoji: '✨', label: 'Праздничная подсветка', accent: '#ffd35a' },
  market: { emoji: '🎪', label: 'Новогодняя ярмарка', accent: '#ff6b6b' },
  crib: { emoji: '🌟', label: 'Вертеп', accent: '#ffd35a', height: 5.2 },
  pyramid: { emoji: '🎄', label: 'Рождественская пирамида', accent: '#ff9d5c', height: 5.6 },
  'santas-grotto': { emoji: '🎅', label: 'Грот Санты', accent: '#ff6b6b', height: 5.6 },
  'santas-letterbox': { emoji: '✉️', label: 'Почта Деда Мороза', accent: '#7fc8ff', height: 4.6 },
  shop: { emoji: '🛍️', label: 'Новогодний магазин', accent: '#ffd35a', height: 5.0 },
  event: { emoji: '🎪', label: 'Новогоднее событие', accent: '#c39bff', height: 5.8 },
  ice_rink: { emoji: '⛸️', label: 'Каток', accent: '#7fd8ff', height: 5.4 },
  schwibbogen: { emoji: '🕯️', label: 'Швиббоген', accent: '#ffb46b', height: 5.0 },
};

const DEFAULT_META: FeatureMeta = { emoji: '✨', label: 'Новогоднее украшение', accent: '#ffd35a', height: 5.0 };

const FEATURE_ALIASES: Record<string, string> = {
  tree: 'tree',
  cone: 'cone',
  lighting: 'lighting',
  market: 'market',
  crib: 'crib',
  pyramid: 'pyramid',
  'santas-grotto': 'santas-grotto',
  'santa-grotto': 'santas-grotto',
  'santas-letterbox': 'santas-letterbox',
  'santas-mailbox': 'santas-letterbox',
  shop: 'shop',
  event: 'event',
  'ice-rink': 'ice_rink',
  schwibbogen: 'schwibbogen',
};

const PRIORITY: Record<string, number> = { tree: 0, cone: 1, lighting: 2, market: 3 };

const ORNAMENT_COLORS = [0xff3347, 0xffd23f, 0x3da5ff, 0xe8f1fb];
const LIGHT_COLORS = [0xff4040, 0xffd23f, 0x4fc3ff, 0x7dff8a, 0xff7ad9];
const TREE_GREENS = [0x0e6b3a, 0x0f7a42, 0x0c5f34, 0x118549];

const GEO = {
  box: new THREE.BoxGeometry(1, 1, 1),
  cyl: new THREE.CylinderGeometry(1, 1, 1, 10),
  cone: new THREE.ConeGeometry(1, 1, 12),
  coneWire: new THREE.ConeGeometry(1, 1, 12, 5, true),
  cone4: new THREE.ConeGeometry(1, 1, 4, 1).rotateY(Math.PI / 4),
  sphere: new THREE.SphereGeometry(1, 10, 8),
  octa: new THREE.OctahedronGeometry(1, 0),
  disc: new THREE.CircleGeometry(1, 40).rotateX(-Math.PI / 2),
  plane: new THREE.PlaneGeometry(1, 1),
};

interface XmasItem {
  key: string;
  feature: string;
  lon: number;
  lat: number;
  name: string;
  location: string;
  shop: string;
  height: number | null;
  seed: number;
}

interface PickEntry {
  lon: number;
  lat: number;
  radius: number;
  title: string;
  name: string;
  location: string;
}

export interface XmasPick {
  icon: string;
  label: string;
  name: string;
  location: string;
}

function hashString(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

interface Rng {
  next(): number;
  range(a: number, b: number): number;
}

function makeRng(seed: number): Rng {
  let state = (seed >>> 0) || 1;
  const next = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  return { next, range: (a, b) => a + (b - a) * next() };
}

function canonicalFeature(raw: string | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(';')[0].trim().toLowerCase();
  if (!first) return null;
  const key = first.replace(/_/g, '-');
  if (key === 'no' || key === 'none') return null;
  return FEATURE_ALIASES[key] ?? key;
}

function metaFor(item: XmasItem): FeatureMeta {
  if (item.feature === 'shop') {
    const shop = item.shop.toLowerCase();
    if (shop === 'christmas_tree' || shop.includes('tree') || shop.includes('ёлк') || shop.includes('елк')) {
      return { emoji: '🎄', label: 'Ёлочный базар', accent: '#ffd35a', height: 5.0 };
    }
    return FEATURE_META.shop;
  }
  return FEATURE_META[item.feature] ?? DEFAULT_META;
}

function parseHeight(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /-?\d+(?:[.,]\d+)?/.exec(raw);
  if (!m) return null;
  const v = Number.parseFloat(m[0].replace(',', '.'));
  if (!Number.isFinite(v) || v < 2 || v > 80) return null;
  return v;
}

function makeItem(key: string, feature: string, lon: number, lat: number, tags: Record<string, string>): XmasItem {
  return {
    key,
    feature,
    lon,
    lat,
    name: (tags['xmas:name'] ?? tags.name ?? '').trim(),
    location: (tags['xmas:location'] ?? '').trim(),
    shop: (tags['xmas:feature:shop'] ?? '').trim(),
    height: parseHeight(tags.height ?? tags.est_height),
    seed: hashString(key),
  };
}

function samePoint(a: LonLat, b: LonLat): boolean {
  return Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
}

function averageCoords(coords: LonLat[]): LonLat | null {
  if (coords.length === 0) return null;
  let lon = 0;
  let lat = 0;
  for (const c of coords) {
    lon += c[0];
    lat += c[1];
  }
  return [lon / coords.length, lat / coords.length];
}

/** Центроид площади замкнутого кольца (Shoelace) в локальных метрах. */
function ringCentroid(ring: LonLat[]): { centroid: LonLat; area: number } | null {
  let pts = ring;
  if (pts.length >= 2 && samePoint(pts[0], pts[pts.length - 1])) pts = pts.slice(0, -1);
  if (pts.length < 3) return null;
  const lon0 = pts[0][0];
  const lat0 = pts[0][1];
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  let twiceArea = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const ax = (a[0] - lon0) * kx;
    const ay = (a[1] - lat0) * ky;
    const bx = (b[0] - lon0) * kx;
    const by = (b[1] - lat0) * ky;
    const cross = ax * by - bx * ay;
    twiceArea += cross;
    cx += (ax + bx) * cross;
    cy += (ay + by) * cross;
  }
  if (Math.abs(twiceArea) < 1e-6) return null;
  return {
    centroid: [lon0 + cx / (3 * twiceArea) / kx, lat0 + cy / (3 * twiceArea) / ky],
    area: Math.abs(twiceArea) / 2,
  };
}

function coordsCentroid(coords: LonLat[], closed: boolean): LonLat | null {
  if (coords.length === 0) return null;
  if (closed) {
    const c = ringCentroid(coords);
    if (c) return c.centroid;
  }
  return averageCoords(coords);
}

function wayCoords(way: OsmWay, data: OsmData): LonLat[] {
  const out: LonLat[] = [];
  for (const id of way.nodes) {
    const node = data.nodes.get(id);
    if (node) out.push([node.lon, node.lat]);
  }
  return out;
}

function wayCentroid(way: OsmWay, data: OsmData): LonLat | null {
  const coords = wayCoords(way, data);
  if (coords.length === 0) return null;
  const closed = coords.length >= 4 && samePoint(coords[0], coords[coords.length - 1]);
  return coordsCentroid(coords, closed);
}

function stitchRings(chains: LonLat[][]): LonLat[][] {
  const pending = chains.filter((c) => c.length >= 2).map((c) => c.slice());
  const rings: LonLat[][] = [];
  while (pending.length > 0) {
    let ring = pending.pop() as LonLat[];
    let changed = true;
    while (changed && !samePoint(ring[0], ring[ring.length - 1])) {
      changed = false;
      for (let i = 0; i < pending.length; i++) {
        const c = pending[i];
        const end = ring[ring.length - 1];
        if (samePoint(end, c[0])) {
          ring = ring.concat(c.slice(1));
        } else if (samePoint(end, c[c.length - 1])) {
          ring = ring.concat(c.slice().reverse().slice(1));
        } else if (samePoint(ring[0], c[c.length - 1])) {
          ring = c.slice(0, -1).concat(ring);
        } else if (samePoint(ring[0], c[0])) {
          ring = c.slice().reverse().slice(0, -1).concat(ring);
        } else {
          continue;
        }
        pending.splice(i, 1);
        changed = true;
        break;
      }
    }
    rings.push(ring);
  }
  return rings;
}

function ringCoords(way: OsmWay, data: OsmData): LonLat[] {
  return wayCoords(way, data);
}

function multipolygonCentroid(rel: OsmRelation, data: OsmData): LonLat | null {
  let outerWays: OsmWay[] = [];
  for (const member of rel.members) {
    if (member.type !== 'way' || (member.role !== 'outer' && member.role !== '')) continue;
    const way = data.ways.get(member.ref);
    if (way) outerWays.push(way);
  }
  if (outerWays.length === 0) {
    for (const member of rel.members) {
      if (member.type !== 'way') continue;
      const way = data.ways.get(member.ref);
      if (way) outerWays.push(way);
    }
  }
  outerWays = outerWays.filter((w) => w.nodes.length >= 2);
  const rings = stitchRings(outerWays.map((w) => ringCoords(w, data)));
  let weight = 0;
  let lon = 0;
  let lat = 0;
  const all: LonLat[] = [];
  for (const ring of rings) {
    for (const c of ring) all.push(c);
    const c = ringCentroid(ring);
    if (c) {
      weight += c.area;
      lon += c.centroid[0] * c.area;
      lat += c.centroid[1] * c.area;
    }
  }
  if (weight > 0) return [lon / weight, lat / weight];
  return averageCoords(all);
}

function relationFallbackCentroid(rel: OsmRelation, data: OsmData): LonLat | null {
  const coords: LonLat[] = [];
  for (const member of rel.members) {
    if (member.type === 'node') {
      const node = data.nodes.get(member.ref);
      if (node) coords.push([node.lon, node.lat]);
    } else if (member.type === 'way') {
      const way = data.ways.get(member.ref);
      if (!way) continue;
      const c = wayCentroid(way, data);
      if (c) coords.push(c);
    }
  }
  return averageCoords(coords);
}

function collectXmas(data: OsmData): { items: XmasItem[]; signature: string } {
  const items: XmasItem[] = [];
  const relationItems: XmasItem[] = [];
  const relationWays = new Set<number>();

  for (const rel of data.relations.values()) {
    const feature = canonicalFeature(rel.tags['xmas:feature']);
    if (!feature) continue;
    const isMultipolygon = rel.tags.type === 'multipolygon';
    const center = isMultipolygon ? multipolygonCentroid(rel, data) : relationFallbackCentroid(rel, data);
    if (!center) continue;
    if (isMultipolygon) {
      for (const member of rel.members) {
        if (member.type === 'way') relationWays.add(member.ref);
      }
    }
    relationItems.push(makeItem('r' + rel.id, feature, center[0], center[1], rel.tags));
  }

  for (const node of data.nodes.values()) {
    const feature = canonicalFeature(node.tags['xmas:feature']);
    if (!feature) continue;
    items.push(makeItem('n' + node.id, feature, node.lon, node.lat, node.tags));
  }

  for (const way of data.ways.values()) {
    if (relationWays.has(way.id)) continue;
    const feature = canonicalFeature(way.tags['xmas:feature']);
    if (!feature) continue;
    const center = wayCentroid(way, data);
    if (!center) continue;
    items.push(makeItem('w' + way.id, feature, center[0], center[1], way.tags));
  }

  for (const item of relationItems) items.push(item);

  items.sort((a, b) => {
    const pa = PRIORITY[a.feature] ?? 10;
    const pb = PRIORITY[b.feature] ?? 10;
    if (pa !== pb) return pa - pb;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  if (items.length > MAX_OBJECTS) items.length = MAX_OBJECTS;

  const signature = items
    .map((i) => [i.key, i.feature, i.lon.toFixed(7), i.lat.toFixed(7), i.height ?? '', i.shop, i.name, i.location].join('\u0001'))
    .join('\u0002');
  return { items, signature };
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + '…' : '…';
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const test = current ? current + ' ' + word : word;
    if (!current || ctx.measureText(test).width <= maxWidth) {
      current = test;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  if (lines.length === 0) return [];
  const kept = lines.slice(0, maxLines).map((line) => fitText(ctx, line, maxWidth));
  if (lines.length > maxLines) {
    const last = kept[maxLines - 1];
    kept[maxLines - 1] = fitText(ctx, last + ' …', maxWidth);
  }
  return kept;
}

function drawBillboardCanvas(item: XmasItem, meta: FeatureMeta): HTMLCanvasElement {
  const size = 512;
  const pixels = 384;
  const canvas = document.createElement('canvas');
  canvas.width = pixels;
  canvas.height = pixels;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(pixels / size, pixels / size);

  // Карточка с градиентом и праздничной рамкой.
  roundRectPath(ctx, 20, 20, size - 40, size - 40, 46);
  const bg = ctx.createLinearGradient(0, 20, 0, size - 20);
  bg.addColorStop(0, 'rgba(28, 46, 96, 0.94)');
  bg.addColorStop(1, 'rgba(12, 20, 48, 0.96)');
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.lineWidth = 10;
  ctx.strokeStyle = meta.accent;
  ctx.stroke();

  // Снежинки-точки по углам.
  ctx.fillStyle = 'rgba(230, 242, 255, 0.65)';
  for (const [sx, sy] of [[72, 76], [440, 80], [76, 436], [438, 440], [256, 52]]) {
    ctx.beginPath();
    ctx.arc(sx, sy, 5, 0, Math.PI * 2);
    ctx.fill();
  }

  // Иконка.
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '210px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(meta.emoji, size / 2, 200);

  // Подпись: имя или тип объекта.
  const title = item.name || meta.label;
  const subtitle = item.name ? (item.location || meta.label) : item.location;
  ctx.fillStyle = '#fff7e0';
  ctx.font = '700 44px "Segoe UI", system-ui, sans-serif';
  const titleMax = size - 104;
  let lines = wrapLines(ctx, title, titleMax, 2);
  if (lines.some((line) => ctx.measureText(line).width > titleMax)) {
    lines = lines.map((line) => fitText(ctx, line, titleMax));
  }
  const lineHeight = 50;
  const baseY = lines.length > 1 ? 350 : 366;
  lines.forEach((line, i) => {
    ctx.fillText(line, size / 2, baseY + i * lineHeight);
  });
  if (subtitle) {
    ctx.fillStyle = '#c8dcff';
    ctx.font = '500 27px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(fitText(ctx, subtitle, size - 100), size / 2, lines.length > 1 ? 458 : 442);
  }
  return canvas;
}

export class Xmas3DLayer implements CustomLayerInterface {
  readonly id = 'xmas-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private root = new THREE.Group();
  private bbRoot = new THREE.Group();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private signature: string | null = null;
  private mats = new Map<string, THREE.MeshBasicMaterial>();
  private dynamicTextures: THREE.Texture[] = [];
  private dynamicMaterials: THREE.Material[] = [];
  private pickEntries: PickEntry[] = [];
  private snowTex?: THREE.CanvasTexture;
  private glowTex?: THREE.CanvasTexture;
  private stripeTex?: THREE.CanvasTexture;
  private snowMat?: THREE.MeshBasicMaterial;
  private glowMat?: THREE.MeshBasicMaterial;

  constructor() {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    this.scene.add(this.root);
    this.scene.add(this.bbRoot);
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({
      canvas: map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    map.on('resize', this.resize);
  }

  onRemove(): void {
    this.map?.off('resize', this.resize);
    this.clearDynamic();
    this.root.clear();
    this.bbRoot.clear();
    for (const mat of this.mats.values()) mat.dispose();
    this.mats.clear();
    this.snowMat?.dispose();
    this.glowMat?.dispose();
    this.snowTex?.dispose();
    this.glowTex?.dispose();
    this.stripeTex?.dispose();
    this.snowMat = undefined;
    this.glowMat = undefined;
    this.snowTex = undefined;
    this.glowTex = undefined;
    this.stripeTex = undefined;
    this.signature = null;
    this.renderer?.dispose();
  }

  setData(data: OsmData): void {
    const { items, signature } = collectXmas(data);
    if (signature === this.signature) return;
    this.signature = signature;
    this.clearDynamic();
    this.root.clear();
    this.bbRoot.clear();
    this.pickEntries = [];

    for (const item of items) {
      const m = MercatorCoordinate.fromLngLat([item.lon, item.lat], 0);
      const unit = m.meterInMercatorCoordinateUnits();
      const group = new THREE.Group();
      group.position.set(m.x - this.origin.x, m.y - this.origin.y, 0);
      group.scale.setScalar(unit);
      // Локально: X — восток, Y — вверх, Z — север. В мире Mercator: X — восток, Y — юг, Z — вверх.
      group.rotation.x = Math.PI / 2;
      this.root.add(group);
      this.buildItem(group, item);
      const meta = metaFor(item);
      this.pickEntries.push({
        lon: item.lon,
        lat: item.lat,
        radius: this.pickRadius(item),
        title: meta.emoji + ' ' + meta.label,
        name: item.name,
        location: item.location,
      });
    }
    this.map?.triggerRepaint();
  }

  /** Ближайший объект под курсором для подсказки. */
  pick(lon: number, lat: number): XmasPick | null {
    let best: PickEntry | null = null;
    let bestScore = 1;
    const point: LonLat = [lon, lat];
    for (const entry of this.pickEntries) {
      const d = distanceMeters(point, [entry.lon, entry.lat]);
      if (d > entry.radius) continue;
      const score = d / entry.radius;
      if (score < bestScore) {
        bestScore = score;
        best = entry;
      }
    }
    if (!best) return null;
    const [icon = '', ...rest] = best.title.split(' ');
    return { icon, label: rest.join(' '), name: best.name, location: best.location };
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer) return;
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    const viewProjection = projection.multiply(translation);

    // Как в routes3d: мир уже в координатах Mercator относительно origin,
    // поэтому видовая матрица единичная, а проекция — mainMatrix * origin.
    this.camera.projectionMatrix.copy(viewProjection);
    this.camera.projectionMatrixInverse.copy(viewProjection).invert();
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();

    // Билборды (спрайты-карточки и ореолы) сами поворачиваются к камере:
    // строки 0 и 1 матрицы проекции задают экранные «вправо» и «вверх» в мире.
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
    for (const quad of this.bbRoot.children) quad.quaternion.copy(facing);

    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }

  private resize = (): void => {
    this.map?.triggerRepaint();
  };

  private clearDynamic(): void {
    for (const texture of this.dynamicTextures) texture.dispose();
    for (const material of this.dynamicMaterials) material.dispose();
    this.dynamicTextures = [];
    this.dynamicMaterials = [];
  }

  private pickRadius(item: XmasItem): number {
    switch (item.feature) {
      case 'market':
        return 11;
      case 'lighting':
        return 9;
      case 'tree': {
        const h = item.height ?? 13;
        return Math.max(10, h * 0.27 * 1.7);
      }
      case 'cone': {
        const h = item.height ?? 9;
        return Math.max(9, h * 0.27 * 1.8);
      }
      default:
        return 8;
    }
  }

  private mat(key: string, make: () => THREE.MeshBasicMaterial): THREE.MeshBasicMaterial {
    let material = this.mats.get(key);
    if (!material) {
      material = make();
      this.mats.set(key, material);
    }
    return material;
  }

  private solid(
    color: number,
    opts: { transparent?: boolean; opacity?: number; wireframe?: boolean; depthWrite?: boolean } = {},
  ): THREE.MeshBasicMaterial {
    const transparent = opts.transparent ? 1 : 0;
    const opacity = opts.opacity ?? 1;
    const wireframe = opts.wireframe ? 1 : 0;
    const depthWrite = opts.depthWrite === false ? 0 : 1;
    const key = `s:${color}:${transparent}:${opacity}:${wireframe}:${depthWrite}`;
    return this.mat(key, () => new THREE.MeshBasicMaterial({
      color,
      transparent: !!opts.transparent,
      opacity,
      wireframe: !!opts.wireframe,
      depthWrite: opts.depthWrite,
      toneMapped: false,
      // Проекция MapLibre отражает мировые оси (X восток, Y юг, Z вверх), поэтому рисуем обе стороны.
      side: THREE.DoubleSide,
    }));
  }

  private snowTexture(): THREE.CanvasTexture {
    if (this.snowTex) return this.snowTex;
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const grad = ctx.createRadialGradient(64, 64, 6, 64, 64, 64);
      grad.addColorStop(0, 'rgba(255,255,255,0.98)');
      grad.addColorStop(0.5, 'rgba(244,250,255,0.86)');
      grad.addColorStop(0.8, 'rgba(232,244,255,0.42)');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 128, 128);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.snowTex = tex;
    return tex;
  }

  private glowTexture(): THREE.CanvasTexture {
    if (this.glowTex) return this.glowTex;
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const grad = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
      grad.addColorStop(0, 'rgba(255,246,190,0.95)');
      grad.addColorStop(0.35, 'rgba(255,214,90,0.55)');
      grad.addColorStop(1, 'rgba(255,200,60,0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 128, 128);
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.glowTex = tex;
    return tex;
  }

  private stripeTexture(): THREE.CanvasTexture {
    if (this.stripeTex) return this.stripeTex;
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      for (let i = 0; i < 8; i++) {
        ctx.fillStyle = i % 2 === 0 ? '#d62839' : '#fff6ea';
        ctx.fillRect(i * 32, 0, 32, 64);
      }
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.stripeTex = tex;
    return tex;
  }

  private snowMaterial(): THREE.MeshBasicMaterial {
    if (this.snowMat) return this.snowMat;
    this.snowMat = new THREE.MeshBasicMaterial({
      map: this.snowTexture(),
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    });
    return this.snowMat;
  }

  private glowMaterial(): THREE.MeshBasicMaterial {
    if (this.glowMat) return this.glowMat;
    this.glowMat = new THREE.MeshBasicMaterial({
      map: this.glowTexture(),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      toneMapped: false,
      side: THREE.DoubleSide,
    });
    return this.glowMat;
  }

  private addSnow(g: THREE.Object3D, rx: number, rz: number, x = 0, z = 0): void {
    const mesh = new THREE.Mesh(GEO.disc, this.snowMaterial());
    mesh.position.set(x, 0.07, z);
    mesh.scale.set(rx, 1, rz);
    mesh.renderOrder = 1;
    g.add(mesh);
  }

  /** Плоский квад, который всегда развёрнут к камере (билборд), координаты — в метрах локальной группы. */
  private addQuad(
    ground: THREE.Group,
    x: number,
    y: number,
    z: number,
    width: number,
    height: number,
    material: THREE.Material,
    renderOrder: number,
  ): void {
    ground.updateMatrixWorld(true);
    const position = new THREE.Vector3(x, y, z).applyMatrix4(ground.matrixWorld);
    const unit = ground.scale.x;
    const mesh = new THREE.Mesh(GEO.plane, material);
    mesh.position.copy(position);
    mesh.scale.set(width * unit, height * unit, 1);
    mesh.renderOrder = renderOrder;
    this.bbRoot.add(mesh);
  }

  private addGlow(g: THREE.Group, x: number, y: number, z: number, size: number): void {
    this.addQuad(g, x, y, z, size, size, this.glowMaterial(), 6);
  }

  private addStar(g: THREE.Object3D, x: number, y: number, z: number, k: number): void {
    const gold = this.solid(0xffd83a);
    const core = this.solid(0xfff3a6);
    const rays: Array<[number, number, number]> = [
      [0.44 * k, 1.05 * k, 0.44 * k],
      [1.05 * k, 0.42 * k, 0.42 * k],
      [0.42 * k, 0.42 * k, 1.05 * k],
    ];
    for (const [sx, sy, sz] of rays) {
      const ray = new THREE.Mesh(GEO.octa, gold);
      ray.position.set(x, y, z);
      ray.scale.set(sx, sy, sz);
      g.add(ray);
    }
    const center = new THREE.Mesh(GEO.sphere, core);
    center.position.set(x, y, z);
    center.scale.setScalar(0.3 * k);
    g.add(center);
  }

  private addBulb(g: THREE.Object3D, x: number, y: number, z: number, r: number, colorIndex: number): void {
    const color = LIGHT_COLORS[colorIndex % LIGHT_COLORS.length];
    const bulb = new THREE.Mesh(GEO.sphere, this.solid(color));
    bulb.position.set(x, y, z);
    bulb.scale.setScalar(r);
    g.add(bulb);
  }

  private buildItem(g: THREE.Group, item: XmasItem): void {
    switch (item.feature) {
      case 'tree':
        this.addTree(g, item);
        break;
      case 'cone':
        this.addCone(g, item);
        break;
      case 'lighting':
        this.addLighting(g, item);
        break;
      case 'market':
        this.addMarket(g, item);
        break;
      default:
        this.addBillboard(g, item);
        break;
    }
  }

  private addTree(g: THREE.Group, item: XmasItem): void {
    const rng = makeRng(item.seed);
    const H = item.height ?? 12 + (item.seed % 5) * 0.45;
    const k = H / 13;
    const trunkH = Math.min(2.6, H * 0.16);
    const trunkR = Math.max(0.2, H * 0.028);
    const trunk = new THREE.Mesh(GEO.cyl, this.solid(0x6b4423));
    trunk.position.y = trunkH / 2;
    trunk.scale.set(trunkR, trunkH, trunkR);
    g.add(trunk);

    const foliageBottom = trunkH * 0.8;
    const foliageTop = H * 0.86;
    const span = foliageTop - foliageBottom;
    const tiers = 4;
    const maxR = H * 0.27;
    const snowMat = this.solid(0xf2f9ff);
    const tierCounts = [4, 4, 3, 2];

    for (let i = 0; i < tiers; i++) {
      const baseY = foliageBottom + span * (i / tiers) * 0.55;
      const topY = foliageBottom + span * ((i + 1) / tiers);
      const h = topY - baseY;
      const r = maxR * (1 - i * 0.21);
      const green = new THREE.Mesh(GEO.cone, this.solid(TREE_GREENS[i % TREE_GREENS.length]));
      green.position.y = baseY + h / 2;
      green.scale.set(r, h, r);
      g.add(green);

      const snowH = h * 0.6;
      const snow = new THREE.Mesh(GEO.cone, snowMat);
      snow.position.y = topY - snowH / 2;
      snow.scale.set(r * 0.66, snowH, r * 0.66);
      g.add(snow);

      const count = tierCounts[i];
      for (let j = 0; j < count; j++) {
        const f = rng.range(0.08, 0.4);
        const ang = i * 1.3 + j * (Math.PI * 2 / count) + rng.range(-0.35, 0.35);
        const ballR = (0.25 + rng.next() * 0.05) * k;
        const rad = r * (1 - f) * 1.02 + ballR * 0.45;
        const y = baseY + f * h;
        const color = ORNAMENT_COLORS[(item.seed + i * 3 + j * 5) % ORNAMENT_COLORS.length];
        const ball = new THREE.Mesh(GEO.sphere, this.solid(color));
        ball.position.set(Math.cos(ang) * rad, y, Math.sin(ang) * rad);
        ball.scale.setScalar(ballR);
        g.add(ball);
      }
    }

    const starY = foliageTop + 0.5 * k;
    this.addStar(g, 0, starY, 0, k);
    this.addGlow(g, 0, starY, 0, 3.4 * k);
    this.addSnow(g, maxR * 1.5, maxR * 1.5);
  }

  private addCone(g: THREE.Group, item: XmasItem): void {
    const H = item.height ?? 8.5 + (item.seed % 4) * 0.4;
    const k = H / 9;
    const R = H * 0.27;
    const base = new THREE.Mesh(GEO.cyl, this.solid(0x51606e));
    base.position.y = 0.08;
    base.scale.set(R * 1.05, 0.16, R * 1.05);
    g.add(base);

    const inner = new THREE.Mesh(GEO.cone, this.solid(0x0d4f33, { transparent: true, opacity: 0.34, depthWrite: false }));
    inner.position.y = H * 0.5;
    inner.scale.set(R * 0.94, H * 0.94, R * 0.94);
    inner.renderOrder = 2;
    g.add(inner);

    const frame = new THREE.Mesh(GEO.coneWire, this.solid(0x86ffc9, { wireframe: true }));
    frame.position.y = H / 2;
    frame.scale.set(R, H, R);
    g.add(frame);

    const bulbs = 32;
    const turns = 3.5;
    const phase = (item.seed % 360) * Math.PI / 180;
    for (let i = 0; i < bulbs; i++) {
      const t = (i + 0.5) / bulbs;
      const ang = phase + t * Math.PI * 2 * turns;
      const y = 0.3 + t * (H - 0.7);
      const rad = R * (1 - y / H) * 1.03 + 0.08;
      const colorIndex = (item.seed + i * 3) % LIGHT_COLORS.length;
      this.addBulb(g, Math.cos(ang) * rad, y, Math.sin(ang) * rad, 0.16 * k, colorIndex);
    }

    const starY = H + 0.3 * k;
    this.addStar(g, 0, starY, 0, 0.55 * k);
    this.addGlow(g, 0, starY, 0, 2.4 * k);
    this.addSnow(g, R * 1.6, R * 1.6);
  }

  private addLighting(g: THREE.Group, item: XmasItem): void {
    const inner = new THREE.Group();
    inner.rotation.y = ((item.seed % 8) / 8) * Math.PI * 2;
    g.add(inner);

    const poleMat = this.solid(0xd0d9e4);
    const poleA = 6.8;
    const poleB = 4.8;
    const half = 3.2;
    const poles: Array<[number, number]> = [[-half, poleA], [half, poleB]];
    for (const [x, h] of poles) {
      const pole = new THREE.Mesh(GEO.cyl, poleMat);
      pole.position.set(x, h / 2, 0);
      pole.scale.set(0.1, h, 0.1);
      inner.add(pole);
      const foot = new THREE.Mesh(GEO.cyl, this.solid(0x6c7a89));
      foot.position.set(x, 0.15, 0);
      foot.scale.set(0.24, 0.3, 0.24);
      inner.add(foot);
    }

    const starY = poleA + 0.45;
    this.addStar(inner, -half, starY, 0, 0.5);
    this.addGlow(inner, -half, starY, 0, 2.2);

    const ball = new THREE.Mesh(GEO.sphere, this.solid(0xff4d5e));
    ball.position.set(half, poleB + 0.42, 0);
    ball.scale.setScalar(0.4);
    inner.add(ball);
    this.addGlow(inner, half, poleB + 0.42, 0, 1.8);

    const bulbs = 19;
    const y0 = poleA - 0.15;
    const y1 = poleB - 0.1;
    const sag = 1.7;
    for (let i = 0; i < bulbs; i++) {
      const t = (i + 0.5) / bulbs;
      const x = -half + t * half * 2;
      const y = y0 + (y1 - y0) * t - sag * 4 * t * (1 - t);
      this.addBulb(inner, x, y, 0, 0.17, (item.seed + i * 2) % LIGHT_COLORS.length);
    }

    // Спираль огоньков вокруг высокого шеста.
    for (let i = 0; i < 10; i++) {
      const t = i / 9;
      const ang = t * Math.PI * 2 * 1.15;
      const y = poleA - 0.5 - t * 3.6;
      const rad = 0.5;
      this.addBulb(inner, -half + Math.cos(ang) * rad, y, Math.sin(ang) * rad, 0.12, (item.seed + i) % LIGHT_COLORS.length);
    }

    this.addSnow(g, 5.8, 3.0, 0, 0);
  }

  private addStall(
    inner: THREE.Group,
    x: number,
    z: number,
    rotY: number,
    w: number,
    d: number,
    h: number,
    roofH: number,
    seed: number,
  ): void {
    const stall = new THREE.Group();
    stall.position.set(x, 0, z);
    stall.rotation.y = rotY;
    inner.add(stall);

    const body = new THREE.Mesh(GEO.box, this.solid(0x7a4a2b));
    body.position.y = h / 2;
    body.scale.set(w, h, d);
    stall.add(body);

    const counter = new THREE.Mesh(GEO.box, this.solid(0xffc266));
    counter.position.set(0, h * 0.52, d / 2 + 0.03);
    counter.scale.set(w * 0.78, h * 0.32, 0.06);
    stall.add(counter);

    const roofMat = this.mat('roof-stripe', () => new THREE.MeshBasicMaterial({
      map: this.stripeTexture(),
      toneMapped: false,
      side: THREE.DoubleSide,
    }));
    const roof = new THREE.Mesh(GEO.cone4, roofMat);
    roof.position.y = h + roofH / 2;
    roof.scale.set(w * 0.8, roofH, d * 0.8);
    stall.add(roof);

    for (let i = 0; i < 3; i++) {
      const color = LIGHT_COLORS[(seed + i * 2) % LIGHT_COLORS.length];
      const bulb = new THREE.Mesh(GEO.sphere, this.solid(color));
      bulb.position.set((i - 1) * w * 0.28, h - 0.08, d / 2 + 0.12);
      bulb.scale.setScalar(0.11);
      stall.add(bulb);
    }
  }

  private addMarket(g: THREE.Group, item: XmasItem): void {
    const inner = new THREE.Group();
    inner.rotation.y = ((item.seed % 4) - 1.5) * 0.12;
    g.add(inner);

    const w = 3.8;
    const d = 2.6;
    const h = 2.2;
    const roofH = 1.1;
    this.addStall(inner, -4.1, 0.9, 0.24, w, d, h, roofH, item.seed);
    this.addStall(inner, 4.1, 0.9, -0.24, w, d, h, roofH, item.seed + 3);
    this.addStall(inner, 0, -3.6, 0, w, d, h, roofH, item.seed + 6);

    // Гирлянда между двумя передними ларьками.
    const topY = h + roofH - 0.05;
    const sag = 0.85;
    const bulbs = 15;
    for (let i = 0; i < bulbs; i++) {
      const t = (i + 0.5) / bulbs;
      const x = -4.1 + t * 8.2;
      const y = topY - sag * 4 * t * (1 - t);
      this.addBulb(inner, x, y, 0.9, 0.13, (item.seed + i * 2) % LIGHT_COLORS.length);
    }

    this.addSnow(g, 9.2, 7.8, 0, -0.6);
  }

  private addBillboard(g: THREE.Group, item: XmasItem): void {
    const meta = metaFor(item);
    const canvas = drawBillboardCanvas(item, meta);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    const mat = new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    });
    this.dynamicTextures.push(tex);
    this.dynamicMaterials.push(mat);

    const h = meta.height ?? 5.2;
    this.addQuad(g, 0, h / 2 + 0.05, 0, h, h, mat, 5);
    this.addSnow(g, 3.4, 3.4);
  }
}
