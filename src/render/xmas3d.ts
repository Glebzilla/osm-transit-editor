import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { distanceMeters, type LonLat, type OsmData, type OsmRelation, type OsmWay } from '../osm/types';
import { getLang, t } from '../i18n';
import { getMapLang, localizedName } from '../maplang';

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
  rings?: LonLat[][];
  /** Линейные объекты (лыжные трассы): расстояние считается до полилиний. */
  lines?: LonLat[][];
}

type SkiStyle = 'classic' | 'skating' | 'both' | 'downhill' | 'skitour' | 'snowshoe' | 'sled' | 'snowmobile' | 'ski';

interface SkiItem {
  key: string;
  kind: 'way' | 'relation';
  style: SkiStyle;
  /** Для горнолыжных трасс: green | blue | black | orange. */
  difficulty: string;
  name: string;
  location: string;
  seed: number;
  /** Полилинии трассы (lon/lat); замкнутые содержат первую точку в конце. */
  paths: LonLat[][];
}

interface RinkItem {
  key: string;
  kind: 'node' | 'way' | 'relation';
  hockey: boolean;
  /** Есть ли катание (фигуристы) — например sport=ice_hockey;ice_skating. */
  skating: boolean;
  name: string;
  location: string;
  seed: number;
  lon: number;
  lat: number;
  /** Внешние кольца полигона (lon/lat); пусто для катка-точки. */
  rings: LonLat[][];
  /** Овальная площадка для ноды/отношения без контура. */
  circle: { rx: number; rz: number } | null;
}

type LiftStyle =
  | 'chair_lift'
  | 'drag_lift'
  | 'platter'
  | 't-bar'
  | 'j-bar'
  | 'rope_tow'
  | 'magic_carpet'
  | 'gondola'
  | 'cable_car'
  | 'mixed_lift'
  | 'goods';

const LIFT_STYLES: Record<string, LiftStyle> = {
  chair_lift: 'chair_lift',
  drag_lift: 'drag_lift',
  platter: 'platter',
  't-bar': 't-bar',
  'j-bar': 'j-bar',
  rope_tow: 'rope_tow',
  magic_carpet: 'magic_carpet',
  gondola: 'gondola',
  cable_car: 'cable_car',
  mixed_lift: 'mixed_lift',
  goods: 'goods',
};

interface LiftItem {
  key: string;
  kind: 'way' | 'relation';
  style: LiftStyle;
  name: string;
  location: string;
  seed: number;
  /** Полилинии линии подъёмника (lon/lat); замкнутая содержит первую точку в конце. */
  paths: LonLat[][];
  /** Ноды aerialway=pylon / aerialway=station рядом с линией. */
  pylons: LonLat[];
  stations: LonLat[];
}

interface IceItem {
  key: string;
  kind: 'way' | 'relation';
  name: string;
  location: string;
  seed: number;
  paths: LonLat[][];
}

type ParkStyle = 'snow_park' | 'playground' | 'tubing';

interface ParkItem {
  key: string;
  kind: 'way' | 'relation';
  style: ParkStyle;
  name: string;
  location: string;
  seed: number;
  paths: LonLat[][];
}

interface JumpItem {
  key: string;
  kind: 'way' | 'relation' | 'node';
  name: string;
  location: string;
  seed: number;
  paths: LonLat[][];
}

interface LiftNode {
  lon: number;
  lat: number;
  station: boolean;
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
    name: ((tags['xmas:name'] ?? '').trim() || localizedName(tags)),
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

function collectOuterRings(rel: OsmRelation, data: OsmData): LonLat[][] {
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
  return stitchRings(outerWays.map((w) => ringCoords(w, data)));
}

function ringsCentroid(rings: LonLat[][]): LonLat | null {
  let weight = 0;
  let lon = 0;
  let lat = 0;
  for (const ring of rings) {
    const c = ringCentroid(ring);
    if (!c) continue;
    weight += c.area;
    lon += c.centroid[0] * c.area;
    lat += c.centroid[1] * c.area;
  }
  if (weight <= 0) return null;
  return [lon / weight, lat / weight];
}

/** Хоккейная коробка: sport=hockey/ice_hockey, hockey=yes или «хоккей»/«коробка» в названии. */
function isHockeyRink(tags: Record<string, string>): boolean {
  const sport = (tags.sport ?? '').toLowerCase();
  if (sport.includes('hockey')) return true;
  if ((tags.hockey ?? '').trim().toLowerCase() === 'yes') return true;
  const name = ((tags.name ?? '') + ' ' + (tags['xmas:name'] ?? '')).toLowerCase();
  return name.includes('хоккей') || name.includes('коробка');
}

/** Катание на коньках (фигуристы) как вид использования катка. */
function isSkatingRink(tags: Record<string, string>): boolean {
  const sport = (tags.sport ?? '').toLowerCase();
  if (sport.includes('skating')) return true;
  if ((tags.ice_skating ?? '').trim().toLowerCase() === 'yes') return true;
  return tags.leisure === 'ice_rink';
}

/** piste:type=ice_skate (в т. ч. в составном значении через ;). */
function isPisteIceSkate(tags: Record<string, string>): boolean {
  const raw = (tags['piste:type'] ?? '').toLowerCase();
  return raw.split(/[;,]/).some((part) => part.trim() === 'ice_skate');
}

/**
 * Замкнутый way с piste:type=ice_skate — это зимний каток на площади/участке:
 * по вики OSM тег добавляют к уже намапленному объекту (leisure=pitch,
 * amenity=parking, natural=water и т. п.). Линейные пути (highway/railway без
 * area=yes) остаются ледовой дорожкой, а не заливаемой площадью.
 */
function isIceSkateAreaWay(tags: Record<string, string>, closed: boolean): boolean {
  if (!closed || !isPisteIceSkate(tags)) return false;
  if ((tags.area ?? '').trim().toLowerCase() === 'yes') return true;
  const areaKeys = ['leisure', 'amenity', 'natural', 'landuse', 'building', 'place', 'man_made', 'tourism', 'boundary'];
  if (areaKeys.some((key) => !!tags[key] && tags[key] !== 'no')) return true;
  return !tags.highway && !tags.railway;
}

/** Зимняя площадка-питч: leisure=pitch с хоккеем или коньками. */
function isIcePitch(tags: Record<string, string>): boolean {
  if (tags.leisure !== 'pitch') return false;
  const sport = (tags.sport ?? '').toLowerCase();
  if (sport.includes('hockey') || sport.includes('skating')) return true;
  if ((tags.hockey ?? '').trim().toLowerCase() === 'yes') return true;
  if ((tags.ice_hockey ?? '').trim().toLowerCase() === 'yes') return true;
  if ((tags.ice_skating ?? '').trim().toLowerCase() === 'yes') return true;
  return false;
}

function makeRink(
  key: string,
  kind: RinkItem['kind'],
  lon: number,
  lat: number,
  tags: Record<string, string>,
  rings: LonLat[][],
  circle: { rx: number; rz: number } | null,
): RinkItem {
  return {
    key,
    kind,
    lon,
    lat,
    rings,
    circle,
    hockey: isHockeyRink(tags),
    skating: isSkatingRink(tags),
    name: ((tags['xmas:name'] ?? '').trim() || localizedName(tags)),
    location: (tags['xmas:location'] ?? '').trim(),
    seed: hashString(key),
  };
}

const RINK_PRIORITY = 4;
const SKI_PRIORITY = 5;

function stitchChains(chains: LonLat[][]): LonLat[][] {
  const pending = chains.filter((c) => c.length >= 2).map((c) => c.slice());
  const out: LonLat[][] = [];
  while (pending.length > 0) {
    let chain = pending.pop() as LonLat[];
    let changed = true;
    while (changed) {
      changed = false;
      for (let i = 0; i < pending.length; i++) {
        const c = pending[i];
        const end = chain[chain.length - 1];
        const start = chain[0];
        if (samePoint(end, c[0])) chain = chain.concat(c.slice(1));
        else if (samePoint(end, c[c.length - 1])) chain = chain.concat(c.slice().reverse().slice(1));
        else if (samePoint(start, c[c.length - 1])) chain = c.slice(0, -1).concat(chain);
        else if (samePoint(start, c[0])) chain = c.slice().reverse().slice(0, -1).concat(chain);
        else continue;
        pending.splice(i, 1);
        changed = true;
        break;
      }
    }
    out.push(chain);
  }
  return out;
}

function lonLatPathLength(coords: LonLat[]): number {
  let len = 0;
  for (let i = 1; i < coords.length; i++) len += distanceMeters(coords[i - 1], coords[i]);
  return len;
}

function skiStyleFor(tags: Record<string, string>): { style: SkiStyle; difficulty: string } | null {
  const raw = tags['piste:type'];
  if (!raw) return null;
  const pt = (raw.split(';')[0] ?? '').trim().toLowerCase();
  if (
    !pt || pt === 'no' || pt === 'none' || pt === 'hike' || pt === 'playground' || pt === 'ice_skate'
    || pt === 'snow_park' || pt === 'tubing' || pt === 'ski_jump' || pt === 'ski_jump_landing'
  ) return null;
  if (pt === 'nordic') {
    const g = (tags['piste:grooming'] ?? '').toLowerCase();
    const hasSkating = g.includes('skating');
    const hasClassic = g.includes('classic');
    if (hasSkating && hasClassic) return { style: 'both', difficulty: '' };
    if (hasSkating) return { style: 'skating', difficulty: '' };
    return { style: 'classic', difficulty: '' };
  }
  if (pt === 'downhill') {
    const d = (tags['piste:difficulty'] ?? '').trim().toLowerCase();
    let difficulty = 'blue';
    if (d === 'novice' || d === 'easy') difficulty = 'green';
    else if (d === 'intermediate') difficulty = 'blue';
    else if (d === 'advanced' || d === 'expert' || d === 'extreme') difficulty = 'black';
    else if (d === 'freeride') difficulty = 'orange';
    else if (!d) difficulty = 'blue';
    return { style: 'downhill', difficulty };
  }
  if (pt === 'skitour') return { style: 'skitour', difficulty: '' };
  if (pt === 'snowshoe') return { style: 'snowshoe', difficulty: '' };
  if (pt === 'sled') return { style: 'sled', difficulty: '' };
  if (pt === 'snowmobile') return { style: 'snowmobile', difficulty: '' };
  return { style: 'ski', difficulty: '' };
}

function makeSki(
  key: string,
  kind: SkiItem['kind'],
  tags: Record<string, string>,
  style: SkiStyle,
  difficulty: string,
  paths: LonLat[][],
): SkiItem {
  return {
    key,
    kind,
    style,
    difficulty,
    name: ((tags['piste:name'] ?? '').trim() || localizedName(tags)),
    location: (tags['xmas:location'] ?? '').trim(),
    seed: hashString(key),
    paths,
  };
}

function skiTitle(style: SkiStyle): string {
  switch (style) {
    case 'downhill':
      return t('⛷️ Горнолыжная трасса');
    case 'skitour':
      return t('🎒 Ски-тур');
    case 'snowshoe':
      return t('❄️ Снегоступная тропа');
    case 'sled':
      return t('🛷 Санная трасса');
    case 'snowmobile':
      return t('🏍️ Снегоходная трасса');
    default:
      return t('🎿 Лыжная трасса');
  }
}

function liftStyleFor(tags: Record<string, string>): LiftStyle | null {
  const raw = tags.aerialway;
  if (!raw) return null;
  const first = (raw.split(';')[0] ?? '').trim().toLowerCase();
  return LIFT_STYLES[first] ?? null;
}

function liftTitle(style: LiftStyle): string {
  switch (style) {
    case 'gondola':
    case 'cable_car':
    case 'goods':
      return t('🚠 Гондола');
    case 'drag_lift':
    case 'platter':
    case 't-bar':
    case 'j-bar':
    case 'rope_tow':
      return t('🎿 Бугельный подъёмник');
    case 'magic_carpet':
      return t('🛞 Траволатор');
    default:
      return t('🚡 Подъёмник');
  }
}

function extraPisteKind(tags: Record<string, string>): 'ice' | 'park' | 'jump' | null {
  const raw = tags['piste:type'];
  if (!raw) return null;
  const pt = (raw.split(';')[0] ?? '').trim().toLowerCase();
  if (pt === 'ice_skate') return 'ice';
  if (pt === 'snow_park' || pt === 'playground' || pt === 'tubing') return 'park';
  if (pt === 'ski_jump' || pt === 'ski_jump_landing') return 'jump';
  return null;
}

function parkStyleFor(tags: Record<string, string>): ParkStyle | null {
  const raw = tags['piste:type'];
  if (!raw) return null;
  const pt = (raw.split(';')[0] ?? '').trim().toLowerCase();
  if (pt === 'snow_park' || pt === 'playground' || pt === 'tubing') return pt;
  return null;
}

const JUMP_PRIORITY = 6;
const LIFT_PRIORITY = 6;
const ICE_PRIORITY = 7;
const PARK_PRIORITY = 7;

function collectXmas(data: OsmData): {
  items: XmasItem[];
  rinks: RinkItem[];
  skis: SkiItem[];
  lifts: LiftItem[];
  iceTrails: IceItem[];
  parks: ParkItem[];
  jumps: JumpItem[];
  signature: string;
} {
  const items: XmasItem[] = [];
  const rinks: RinkItem[] = [];
  const skis: SkiItem[] = [];
  const lifts: LiftItem[] = [];
  const iceTrails: IceItem[] = [];
  const parks: ParkItem[] = [];
  const jumps: JumpItem[] = [];
  const relationItems: XmasItem[] = [];
  const relationWays = new Set<number>();
  const skiRelationWays = new Set<number>();
  const liftRelationWays = new Set<number>();
  const liftNodes: LiftNode[] = [];

  const relationPistePaths = (rel: OsmRelation): LonLat[][] => {
    const isAreaRel = rel.tags.type === 'multipolygon' || rel.tags.type === 'boundary';
    if (isAreaRel) return collectOuterRings(rel, data);
    const chains: LonLat[][] = [];
    for (const member of rel.members) {
      if (member.type !== 'way' || member.role === 'inner' || member.role === 'platform') continue;
      const way = data.ways.get(member.ref);
      if (!way) continue;
      skiRelationWays.add(member.ref);
      const coords = wayCoords(way, data);
      if (coords.length >= 2) chains.push(coords);
    }
    return stitchChains(chains);
  };

  for (const rel of data.relations.values()) {
    const ski = skiStyleFor(rel.tags);
    if (ski) {
      const paths = relationPistePaths(rel).filter((path) => path.length >= 2 && lonLatPathLength(path) >= 20);
      if (paths.length > 0) skis.push(makeSki('r' + rel.id, 'relation', rel.tags, ski.style, ski.difficulty, paths));
    }
    const liftStyle = liftStyleFor(rel.tags);
    if (liftStyle) {
      const isAreaRel = rel.tags.type === 'multipolygon' || rel.tags.type === 'boundary';
      let paths: LonLat[][];
      if (isAreaRel) {
        paths = collectOuterRings(rel, data);
      } else {
        const chains: LonLat[][] = [];
        for (const member of rel.members) {
          if (member.type !== 'way' || member.role === 'platform') continue;
          const way = data.ways.get(member.ref);
          if (!way) continue;
          liftRelationWays.add(member.ref);
          const coords = wayCoords(way, data);
          if (coords.length >= 2) chains.push(coords);
        }
        paths = stitchChains(chains);
      }
      paths = paths.filter((path) => path.length >= 2 && lonLatPathLength(path) >= 20);
      if (paths.length > 0) {
        lifts.push({
          key: 'r' + rel.id,
          kind: 'relation',
          style: liftStyle,
          name: localizedName(rel.tags),
          location: (rel.tags['xmas:location'] ?? '').trim(),
          seed: hashString('r' + rel.id),
          paths,
          pylons: [],
          stations: [],
        });
      }
    }
    const extra = extraPisteKind(rel.tags);
    const isPisteIceAreaRel = isPisteIceSkate(rel.tags)
      && (rel.tags.type === 'multipolygon' || rel.tags.type === 'boundary');
    if (extra && !(extra === 'ice' && isPisteIceAreaRel)) {
      const paths = relationPistePaths(rel).filter((path) => path.length >= 2 && lonLatPathLength(path) >= 20);
      if (paths.length > 0) {
        const key = 'r' + rel.id;
        const name = ((rel.tags['piste:name'] ?? '').trim() || localizedName(rel.tags));
        const location = (rel.tags['xmas:location'] ?? '').trim();
        if (extra === 'ice') {
          iceTrails.push({ key, kind: 'relation', name, location, seed: hashString(key), paths });
        } else if (extra === 'park') {
          parks.push({
            key, kind: 'relation', style: parkStyleFor(rel.tags) ?? 'snow_park', name, location, seed: hashString(key), paths,
          });
        } else {
          jumps.push({ key, kind: 'relation', name, location, seed: hashString(key), paths });
        }
      }
    }
  }

  for (const rel of data.relations.values()) {
    const tags = rel.tags;
    const feature = canonicalFeature(tags['xmas:feature']);
    const isAreaRel = tags.type === 'multipolygon' || tags.type === 'boundary';
    const isRinkRel = feature === 'ice_rink' || (tags.leisure === 'ice_rink' && isAreaRel)
      || (isIcePitch(tags) && isAreaRel)
      || (isPisteIceSkate(tags) && isAreaRel);
    if (isRinkRel) {
      for (const member of rel.members) {
        if (member.type === 'way') relationWays.add(member.ref);
      }
      let rings: LonLat[][] = isAreaRel ? collectOuterRings(rel, data) : [];
      rings = rings.filter((ring) => {
        const c = ringCentroid(ring);
        return !!c && c.area >= 1;
      });
      if (rings.length > 0) {
        const center = ringsCentroid(rings);
        if (center) {
          rinks.push(makeRink('r' + rel.id, 'relation', center[0], center[1], tags, rings, null));
          continue;
        }
      }
      const center = relationFallbackCentroid(rel, data);
      if (!center) continue;
      rinks.push(makeRink('r' + rel.id, 'relation', center[0], center[1], tags, [], { rx: 13.5, rz: 10.5 }));
      continue;
    }
    if (!feature) continue;
    const isMultipolygon = tags.type === 'multipolygon';
    const center = isMultipolygon ? multipolygonCentroid(rel, data) : relationFallbackCentroid(rel, data);
    if (!center) continue;
    if (isMultipolygon) {
      for (const member of rel.members) {
        if (member.type === 'way') relationWays.add(member.ref);
      }
    }
    relationItems.push(makeItem('r' + rel.id, feature, center[0], center[1], tags));
  }

  for (const node of data.nodes.values()) {
    const tags = node.tags;
    const feature = canonicalFeature(tags['xmas:feature']);
    const aw = (tags.aerialway ?? '').trim().toLowerCase();
    if (aw === 'pylon' || aw === 'station') {
      liftNodes.push({ lon: node.lon, lat: node.lat, station: aw === 'station' });
    }
    if (!feature && tags.man_made === 'ski_jump' && aw !== 'station' && aw !== 'pylon') {
      const key = 'n' + node.id;
      const seed = hashString(key);
      const ang = ((seed % 360) * Math.PI) / 180;
      const kx = 111320 * Math.cos((node.lat * Math.PI) / 180);
      const ky = 110540;
      const pts: LonLat[] = [];
      for (const [d, bend] of [[0, 0], [30, 2.5], [62, 0], [88, -4]] as Array<[number, number]>) {
        pts.push([
          node.lon + (Math.cos(ang) * d - Math.sin(ang) * bend) / kx,
          node.lat + (Math.sin(ang) * d + Math.cos(ang) * bend) / ky,
        ]);
      }
      jumps.push({
        key,
        kind: 'node',
        name: localizedName(tags),
        location: (tags['xmas:location'] ?? '').trim(),
        seed,
        paths: [pts],
      });
      continue;
    }
    if (feature === 'ice_rink' || tags.leisure === 'ice_rink') {
      const seed = hashString('n' + node.id);
      const rx = 12 + (seed % 4); // 12–15 м
      const rz = rx * (0.76 + (seed % 3) * 0.04);
      rinks.push(makeRink('n' + node.id, 'node', node.lon, node.lat, tags, [], { rx, rz }));
      continue;
    }
    if (!feature) continue;
    items.push(makeItem('n' + node.id, feature, node.lon, node.lat, tags));
  }

  for (const way of data.ways.values()) {
    if (skiRelationWays.has(way.id) || liftRelationWays.has(way.id)) continue;
    if (!relationWays.has(way.id)) {
      const lift = liftStyleFor(way.tags);
      if (lift) {
        const coords = wayCoords(way, data);
        if (coords.length >= 2 && lonLatPathLength(coords) >= 20) {
          lifts.push({
            key: 'w' + way.id,
            kind: 'way',
            style: lift,
            name: localizedName(way.tags),
            location: (way.tags['xmas:location'] ?? '').trim(),
            seed: hashString('w' + way.id),
            paths: [coords],
            pylons: [],
            stations: [],
          });
        }
      }
      const ski = skiStyleFor(way.tags);
      if (ski) {
        const coords = wayCoords(way, data);
        if (coords.length >= 2 && lonLatPathLength(coords) >= 20) {
          skis.push(makeSki('w' + way.id, 'way', way.tags, ski.style, ski.difficulty, [coords]));
        }
      } else {
        const extra = extraPisteKind(way.tags);
        if (extra) {
          const coords = wayCoords(way, data);
          if (coords.length >= 2 && lonLatPathLength(coords) >= 20) {
            const key = 'w' + way.id;
            const name = ((way.tags['piste:name'] ?? '').trim() || localizedName(way.tags));
            const location = (way.tags['xmas:location'] ?? '').trim();
            if (extra === 'ice') {
              const closedWay = coords.length >= 4 && samePoint(coords[0], coords[coords.length - 1]);
              // Замкнутый piste:type=ice_skate на площади/парковке/пруду — каток, а не дорожка.
              if (!isIceSkateAreaWay(way.tags, closedWay)) {
                iceTrails.push({ key, kind: 'way', name, location, seed: hashString(key), paths: [coords] });
              }
            } else if (extra === 'park') {
              parks.push({
                key, kind: 'way', style: parkStyleFor(way.tags) ?? 'snow_park', name, location, seed: hashString(key), paths: [coords],
              });
            } else {
              jumps.push({ key, kind: 'way', name, location, seed: hashString(key), paths: [coords] });
            }
          }
        }
      }
    }
    if (relationWays.has(way.id)) continue;
    const tags = way.tags;
    const feature = canonicalFeature(tags['xmas:feature']);
    const coords = wayCoords(way, data);
    const closed = coords.length >= 4 && samePoint(coords[0], coords[coords.length - 1]);
    const isLeisureRink = tags.leisure === 'ice_rink' || isIcePitch(tags) || isIceSkateAreaWay(tags, closed);
    if (feature === 'ice_rink' || isLeisureRink) {
      if (closed) {
        const c = ringCentroid(coords);
        if (c && c.area >= 1) {
          rinks.push(makeRink('w' + way.id, 'way', c.centroid[0], c.centroid[1], tags, [coords], null));
          continue;
        }
      }
      if (feature === 'ice_rink') {
        const center = coordsCentroid(coords, false);
        if (center) {
          rinks.push(makeRink('w' + way.id, 'way', center[0], center[1], tags, [], { rx: 13.5, rz: 10.5 }));
        }
      }
      continue;
    }
    if (!feature) continue;
    const center = wayCentroid(way, data);
    if (!center) continue;
    items.push(makeItem('w' + way.id, feature, center[0], center[1], tags));
  }

  for (const item of relationItems) items.push(item);

  // Привязка размеченных нод aerialway=pylon / station к ближайшим линиям подъёмников.
  if (liftNodes.length > 0) {
    for (const lift of lifts) {
      for (const n of liftNodes) {
        let best = Infinity;
        for (const path of lift.paths) best = Math.min(best, distToLonLatLine(n.lon, n.lat, path));
        if (n.station) {
          if (best <= 110) lift.stations.push([n.lon, n.lat]);
        } else if (best <= 55) {
          lift.pylons.push([n.lon, n.lat]);
        }
      }
    }
  }

  // Общий лимит объектов слоя: катки, лыжни, подъёмники и трамплины приоритетнее дорожек/парков и билбордов,
  // но ниже ёлок/рынков.
  type Entry = {
    prio: number;
    key: string;
    xmas?: XmasItem;
    rink?: RinkItem;
    ski?: SkiItem;
    lift?: LiftItem;
    ice?: IceItem;
    park?: ParkItem;
    jump?: JumpItem;
  };
  const entries: Entry[] = [];
  for (const item of items) entries.push({ prio: PRIORITY[item.feature] ?? 10, key: item.key, xmas: item });
  for (const rink of rinks) entries.push({ prio: RINK_PRIORITY, key: rink.key, rink });
  for (const ski of skis) entries.push({ prio: SKI_PRIORITY, key: ski.key, ski });
  for (const lift of lifts) entries.push({ prio: LIFT_PRIORITY, key: lift.key, lift });
  for (const jump of jumps) entries.push({ prio: JUMP_PRIORITY, key: jump.key, jump });
  for (const ice of iceTrails) entries.push({ prio: ICE_PRIORITY, key: ice.key, ice });
  for (const park of parks) entries.push({ prio: PARK_PRIORITY, key: park.key, park });
  entries.sort((a, b) => (a.prio !== b.prio ? a.prio - b.prio : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  if (entries.length > MAX_OBJECTS) entries.length = MAX_OBJECTS;
  const keptItems: XmasItem[] = [];
  const keptRinks: RinkItem[] = [];
  const keptSkis: SkiItem[] = [];
  const keptLifts: LiftItem[] = [];
  const keptIce: IceItem[] = [];
  const keptParks: ParkItem[] = [];
  const keptJumps: JumpItem[] = [];
  for (const entry of entries) {
    if (entry.xmas) keptItems.push(entry.xmas);
    else if (entry.rink) keptRinks.push(entry.rink);
    else if (entry.ski) keptSkis.push(entry.ski);
    else if (entry.lift) keptLifts.push(entry.lift);
    else if (entry.ice) keptIce.push(entry.ice);
    else if (entry.park) keptParks.push(entry.park);
    else if (entry.jump) keptJumps.push(entry.jump);
  }
  const pathSig = (paths: LonLat[][]): string => paths
    .map((path) => path.map((pt) => pt[0].toFixed(6) + ',' + pt[1].toFixed(6)).join(';'))
    .join('|');

  const sigParts = keptItems.map((i) =>
    [i.key, i.feature, i.lon.toFixed(7), i.lat.toFixed(7), i.height ?? '', i.shop, i.name, i.location].join('\u0001'),
  );
  for (const rk of keptRinks) {
    const ringSig = rk.rings.length > 0
      ? rk.rings.map((ring) => ring.map((p) => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join(';')).join('|')
      : (rk.circle ? rk.circle.rx.toFixed(2) + 'x' + rk.circle.rz.toFixed(2) : '');
    sigParts.push([
      rk.key, 'ice_rink', rk.hockey ? 'h' : 's', rk.lon.toFixed(7), rk.lat.toFixed(7), rk.name, rk.location, ringSig,
    ].join('\u0001'));
  }
  for (const sk of keptSkis) {
    sigParts.push([
      sk.key, 'piste', sk.style, sk.difficulty, sk.name, sk.location, pathSig(sk.paths),
    ].join('\u0001'));
  }
  for (const lf of keptLifts) {
    const nodeSig = (list: LonLat[]): string => list.map((p) => p[0].toFixed(6) + ',' + p[1].toFixed(6)).join(';');
    sigParts.push([
      lf.key, 'aerialway', lf.style, lf.name, lf.location, pathSig(lf.paths), nodeSig(lf.pylons), nodeSig(lf.stations),
    ].join('\u0001'));
  }
  for (const ic of keptIce) {
    sigParts.push([ic.key, 'ice_skate', ic.name, ic.location, pathSig(ic.paths)].join('\u0001'));
  }
  for (const pk of keptParks) {
    sigParts.push([pk.key, 'park', pk.style, pk.name, pk.location, pathSig(pk.paths)].join('\u0001'));
  }
  for (const jp of keptJumps) {
    sigParts.push([jp.key, 'ski_jump', jp.kind, jp.name, jp.location, pathSig(jp.paths)].join('\u0001'));
  }
  return {
    items: keptItems,
    rinks: keptRinks,
    skis: keptSkis,
    lifts: keptLifts,
    iceTrails: keptIce,
    parks: keptParks,
    jumps: keptJumps,
    signature: sigParts.join('\u0002'),
  };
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

  // Подпись: имя или тип объекта (тип переводится на текущий язык интерфейса).
  const metaLabel = t(meta.label);
  const title = item.name || metaLabel;
  const subtitle = item.name ? (item.location || metaLabel) : item.location;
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

type Pt2 = [number, number];

/** Высота льда над землёй (чуть выше снежных пятен, чтобы не мерцать с картой). */
const ICE_Y = 0.1;

function cleanLocalRing(points: Pt2[]): Pt2[] {
  const out: Pt2[] = [];
  for (const p of points) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const last = out[out.length - 1];
    if (last && Math.hypot(p[0] - last[0], p[1] - last[1]) < 0.05) continue;
    out.push(p);
  }
  if (out.length >= 2) {
    const a = out[0];
    const b = out[out.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.05) out.pop();
  }
  return out;
}

function ringAreaLocal(ring: Pt2[]): number {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

function pointInLocalRing(x: number, z: number, ring: Pt2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function distToLocalRing(x: number, z: number, ring: Pt2[]): number {
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len2 = dx * dx + dz * dz;
    let t = len2 > 0 ? ((x - a[0]) * dx + (z - a[1]) * dz) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(x - (a[0] + dx * t), z - (a[1] + dz * t));
    if (d < best) best = d;
  }
  return best;
}

function pointInLonLatRing(lon: number, lat: number, ring: LonLat[]): boolean {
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

function distToLonLatRing(lon: number, lat: number, ring: LonLat[]): number {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const ax = (a[0] - lon) * kx;
    const az = (a[1] - lat) * ky;
    const bx = (b[0] - lon) * kx;
    const bz = (b[1] - lat) * ky;
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz;
    let t = len2 > 0 ? -(ax * dx + az * dz) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(ax + dx * t, az + dz * t);
    if (d < best) best = d;
  }
  return best;
}

/** Расстояние до открытой полилинии (без замыкающего отрезка). */
function distToLonLatLine(lon: number, lat: number, line: LonLat[]): number {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  let best = Infinity;
  for (let i = 0; i + 1 < line.length; i++) {
    const a = line[i];
    const b = line[i + 1];
    const ax = (a[0] - lon) * kx;
    const az = (a[1] - lat) * ky;
    const bx = (b[0] - lon) * kx;
    const bz = (b[1] - lat) * ky;
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz;
    let t = len2 > 0 ? -(ax * dx + az * dz) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(ax + dx * t, az + dz * t);
    if (d < best) best = d;
  }
  return best;
}

/** Процедурная текстура льда: светлый градиент, царапины коньков, разметка для хоккея. */
function drawIceCanvas(width: number, height: number, hockey: boolean, seed: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const rng = makeRng(seed || 1);
  const W = width;
  const H = height;

  const base = ctx.createLinearGradient(0, 0, W * 0.3, H);
  base.addColorStop(0, '#e9f6ff');
  base.addColorStop(0.5, '#d8eefc');
  base.addColorStop(1, '#cfebfb');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, W, H);
  for (let i = 0; i < 14; i++) {
    const x = rng.next() * W;
    const y = rng.next() * H;
    const r = rng.range(0.08, 0.26) * Math.max(W, H);
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, i % 2 === 0 ? 'rgba(255,255,255,0.28)' : 'rgba(170,215,245,0.22)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }

  // Царапины от коньков.
  const scratches = Math.round(26 + (W * H) / 9000);
  ctx.lineCap = 'round';
  for (let i = 0; i < scratches; i++) {
    const x = rng.next() * W;
    const y = rng.next() * H;
    const len = rng.range(0.08, 0.42) * Math.max(W, H);
    const ang = rng.range(0, Math.PI * 2);
    const bend = rng.range(-0.35, 0.35);
    const x2 = x + Math.cos(ang) * len;
    const y2 = y + Math.sin(ang) * len;
    const mx = (x + x2) / 2 + Math.cos(ang + Math.PI / 2) * len * bend;
    const my = (y + y2) / 2 + Math.sin(ang + Math.PI / 2) * len * bend;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(mx, my, x2, y2);
    ctx.strokeStyle = i % 4 === 0 ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,' + (0.3 + rng.next() * 0.45).toFixed(2) + ')';
    ctx.lineWidth = rng.range(0.7, 2.2);
    ctx.stroke();
  }
  for (let i = 0; i < Math.round(scratches / 4); i++) {
    ctx.beginPath();
    ctx.strokeStyle = 'rgba(130,185,230,0.3)';
    ctx.lineWidth = rng.range(1, 2);
    ctx.arc(rng.next() * W, rng.next() * H, rng.range(0.05, 0.2) * Math.max(W, H), rng.range(0, 6.28), rng.range(0, 6.28));
    ctx.stroke();
  }

  if (hockey) {
    const landscape = W >= H;
    const L = Math.max(W, H);
    const S = Math.min(W, H);
    const along = (f: number): number => f * L;
    const cx = W / 2;
    const cy = H / 2;

    // Красная центральная линия.
    ctx.strokeStyle = 'rgba(214, 40, 57, 0.85)';
    ctx.lineWidth = Math.max(3, S * 0.022);
    ctx.beginPath();
    if (landscape) {
      ctx.moveTo(W / 2, 0);
      ctx.lineTo(W / 2, H);
    } else {
      ctx.moveTo(0, H / 2);
      ctx.lineTo(W, H / 2);
    }
    ctx.stroke();

    // Синие линии.
    ctx.strokeStyle = 'rgba(31, 95, 191, 0.85)';
    ctx.lineWidth = Math.max(4, S * 0.034);
    for (const f of [0.27, 0.73]) {
      ctx.beginPath();
      if (landscape) {
        ctx.moveTo(along(f), 0);
        ctx.lineTo(along(f), H);
      } else {
        ctx.moveTo(0, along(f));
        ctx.lineTo(W, along(f));
      }
      ctx.stroke();
    }

    // Центральный круг и точка.
    ctx.beginPath();
    ctx.arc(cx, cy, S * 0.17, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(31, 95, 191, 0.85)';
    ctx.lineWidth = Math.max(3, S * 0.02);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(2.5, S * 0.018), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(214, 40, 57, 0.9)';
    ctx.fill();

    // Точки вбрасывания.
    const dotR = Math.max(3, S * 0.022);
    const fx = along(0.16);
    const fy = S * 0.24;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        const px = landscape ? cx + sx * fx : cx + sx * fy;
        const py = landscape ? cy + sy * fy : cy + sy * fx;
        ctx.beginPath();
        ctx.arc(px, py, Math.max(dotR * 2.4, S * 0.055), 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(214, 40, 57, 0.55)';
        ctx.lineWidth = Math.max(1.5, S * 0.008);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(px, py, dotR, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(214, 40, 57, 0.95)';
        ctx.fill();
      }
    }

    // Линии ворот и вратарские зоны.
    ctx.strokeStyle = 'rgba(214, 40, 57, 0.7)';
    ctx.lineWidth = Math.max(2.5, S * 0.014);
    ctx.fillStyle = 'rgba(120, 190, 240, 0.35)';
    for (const end of [0, 1]) {
      const goalPos = along(end === 0 ? 0.05 : 0.95);
      const creaseR = S * 0.11;
      if (landscape) {
        ctx.beginPath();
        ctx.moveTo(goalPos, 0);
        ctx.lineTo(goalPos, H);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(goalPos, cy, creaseR, end === 0 ? -Math.PI / 2 : Math.PI / 2, end === 0 ? Math.PI / 2 : Math.PI * 1.5);
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(0, goalPos);
        ctx.lineTo(W, goalPos);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(cx, goalPos, creaseR, end === 0 ? 0 : Math.PI, end === 0 ? Math.PI : Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // Белая окантовка по краю под бортами.
    ctx.strokeStyle = 'rgba(255,255,255,0.8)';
    ctx.lineWidth = Math.max(3, S * 0.02);
    ctx.strokeRect(ctx.lineWidth / 2, ctx.lineWidth / 2, W - ctx.lineWidth, H - ctx.lineWidth);
  } else {
    // Простой каток: только лёгкие дуги и следы, без хоккейной разметки.
    ctx.lineWidth = Math.max(2, Math.min(W, H) * 0.014);
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(150, 200, 240, 0.35)';
      const a0 = rng.range(0, 6.28);
      ctx.ellipse(W * 0.5, H * 0.5, W * (0.16 + i * 0.1), H * (0.14 + i * 0.1), rng.range(-0.3, 0.3), a0, a0 + 2.2);
      ctx.stroke();
    }
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = Math.max(1.5, Math.min(W, H) * 0.01);
      const a0 = rng.range(0, 6.28);
      ctx.arc(rng.next() * W, rng.next() * H, Math.min(W, H) * rng.range(0.12, 0.3), a0, a0 + 1.6);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.75)';
    ctx.lineWidth = Math.max(3, Math.min(W, H) * 0.03);
    ctx.strokeRect(ctx.lineWidth / 2, ctx.lineWidth / 2, W - ctx.lineWidth, H - ctx.lineWidth);
  }

  // Лёгкий блик поверх.
  const sheen = ctx.createLinearGradient(0, 0, W, H);
  sheen.addColorStop(0, 'rgba(255,255,255,0.18)');
  sheen.addColorStop(0.45, 'rgba(255,255,255,0)');
  sheen.addColorStop(1, 'rgba(120,180,230,0.12)');
  ctx.fillStyle = sheen;
  ctx.fillRect(0, 0, W, H);
  return canvas;
}

interface OrientedBox {
  alongX: number;
  alongZ: number;
  acrossX: number;
  acrossZ: number;
  minAlong: number;
  maxAlong: number;
  minAcross: number;
  maxAcross: number;
}

/**
 * Ориентированный (минимальной площади) прямоугольник вокруг кольца катка:
 * длинная сторона задаёт ось «вдоль» — по ней выравниваем разметку, чтобы
 * красная/синие линии шли поперёк коробки, а не по диагонали.
 */
function orientedBounds(ring: Pt2[]): OrientedBox | null {
  if (ring.length < 3) return null;
  let best: { area: number; ux: number; uz: number; aMin: number; aMax: number; bMin: number; bMax: number } | null = null;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-6) continue;
    const ux = dx / len;
    const uz = dz / len;
    const vx = -uz;
    const vz = ux;
    let aMin = Infinity;
    let aMax = -Infinity;
    let bMin = Infinity;
    let bMax = -Infinity;
    for (const [px, pz] of ring) {
      const pa = px * ux + pz * uz;
      const pb = px * vx + pz * vz;
      if (pa < aMin) aMin = pa;
      if (pa > aMax) aMax = pa;
      if (pb < bMin) bMin = pb;
      if (pb > bMax) bMax = pb;
    }
    const area = (aMax - aMin) * (bMax - bMin);
    if (!best || area < best.area - 1e-6) {
      best = { area, ux, uz, aMin, aMax, bMin, bMax };
    }
  }
  if (!best) return null;
  const aLen = best.aMax - best.aMin;
  const bLen = best.bMax - best.bMin;
  // Ось «вдоль» — та сторона ориентированного прямоугольника, что длиннее.
  if (aLen >= bLen) {
    return {
      alongX: best.ux, alongZ: best.uz, acrossX: -best.uz, acrossZ: best.ux,
      minAlong: best.aMin, maxAlong: best.aMax, minAcross: best.bMin, maxAcross: best.bMax,
    };
  }
  return {
    alongX: -best.uz, alongZ: best.ux, acrossX: best.ux, acrossZ: best.uz,
    minAlong: best.bMin, maxAlong: best.bMax, minAcross: best.aMin, maxAcross: best.aMax,
  };
}

function buildIceGeometry(ring: Pt2[], box: OrientedBox): THREE.BufferGeometry {
  let pts = ring.slice();
  if (ringAreaLocal(pts) < 0) pts = pts.reverse();
  const contour = pts.map(([x, z]) => new THREE.Vector2(x, z));
  let faces: number[][] = [];
  try {
    faces = THREE.ShapeUtils.triangulateShape(contour, []);
  } catch {
    faces = [];
  }
  if (faces.length === 0) {
    faces = [];
    for (let i = 1; i < pts.length - 1; i++) faces.push([0, i, i + 1]);
  }
  const positions = new Float32Array(pts.length * 3);
  const uvs = new Float32Array(pts.length * 2);
  for (let i = 0; i < pts.length; i++) {
    const [x, z] = pts[i];
    positions[i * 3] = x;
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = z;
    const alongSpan = Math.max(1e-3, box.maxAlong - box.minAlong);
    const acrossSpan = Math.max(1e-3, box.maxAcross - box.minAcross);
    // u — вдоль длинной стороны (по ней в canvas идёт длина коробки),
    // v — поперёк: красная линия и синие линии встают ровно поперёк катка.
    uvs[i * 2] = (x * box.alongX + z * box.alongZ - box.minAlong) / alongSpan;
    uvs[i * 2 + 1] = (x * box.acrossX + z * box.acrossZ - box.minAcross) / acrossSpan;
  }
  const indices: number[] = [];
  for (const f of faces) indices.push(f[0], f[1], f[2]);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Белые приподнятые борта по периметру хоккейной коробки. */
function addHockeyBoards(
  g: THREE.Group,
  ring: Pt2[],
  topMat: THREE.Material,
  sideMat: THREE.Material,
  store: THREE.BufferGeometry[],
): void {
  const n = ring.length;
  if (n < 3) return;
  const ccw = ringAreaLocal(ring) >= 0;
  const edgeNormals: Pt2[] = [];
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    edgeNormals.push(ccw ? [dz / len, -dx / len] : [-dz / len, dx / len]);
  }
  const width = 0.36;
  const height = 0.82;
  const base = ICE_Y;
  const top = ICE_Y + height;
  const outer: Pt2[] = [];
  for (let i = 0; i < n; i++) {
    const nPrev = edgeNormals[(i - 1 + n) % n];
    const nCur = edgeNormals[i];
    const dot = nPrev[0] * nCur[0] + nPrev[1] * nCur[1];
    const p = ring[i];
    if (1 + dot < 0.2) {
      outer.push([p[0] + nCur[0] * width, p[1] + nCur[1] * width]);
    } else {
      const k = width / (1 + dot);
      let ox = (nPrev[0] + nCur[0]) * k;
      let oz = (nPrev[1] + nCur[1]) * k;
      const len = Math.hypot(ox, oz);
      const maxLen = width * 2.5;
      if (len > maxLen) {
        ox *= maxLen / len;
        oz *= maxLen / len;
      }
      outer.push([p[0] + ox, p[1] + oz]);
    }
  }
  const wallPos: number[] = [];
  const wallIdx: number[] = [];
  const topPos: number[] = [];
  const topIdx: number[] = [];
  const pushQuad = (arrPos: number[], arrIdx: number[], a: number[], b: number[], c: number[], d: number[]): void => {
    const bi = arrPos.length / 3;
    arrPos.push(...a, ...b, ...c, ...d);
    arrIdx.push(bi, bi + 1, bi + 2, bi, bi + 2, bi + 3);
  };
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const a = ring[i];
    const b = ring[j];
    const ao = outer[i];
    const bo = outer[j];
    pushQuad(wallPos, wallIdx, [a[0], base, a[1]], [a[0], top, a[1]], [b[0], top, b[1]], [b[0], base, b[1]]);
    pushQuad(wallPos, wallIdx, [ao[0], base, ao[1]], [bo[0], base, bo[1]], [bo[0], top, bo[1]], [ao[0], top, ao[1]]);
    pushQuad(topPos, topIdx, [a[0], top, a[1]], [ao[0], top, ao[1]], [bo[0], top, bo[1]], [b[0], top, b[1]]);
  }
  const mk = (pos: number[], idx: number[], mat: THREE.Material): void => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    store.push(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 3;
    g.add(mesh);
  };
  mk(wallPos, wallIdx, sideMat);
  mk(topPos, topIdx, topMat);
}

type FigureKind =
  | 'skater'
  | 'figureSkater'
  | 'ballerina'
  | 'snowman'
  | `hockey-${number}`
  | 'ski-classic'
  | 'ski-skating'
  | 'ski-tour'
  | 'snowshoe'
  | 'sled'
  | 'snowmobile'
  | `ski-downhill-${string}`
  | `tubing-${string}`
  | 'freestyle'
  | 'ski-jumper';

interface FigureSpec {
  cw: number;
  ch: number;
  height: number;
  foot: number;
}

const FIGURE_SPEC: Record<string, FigureSpec> = {
  skater: { cw: 120, ch: 200, height: 1.66, foot: 194 },
  figureSkater: { cw: 120, ch: 200, height: 1.68, foot: 193 },
  ballerina: { cw: 160, ch: 200, height: 1.74, foot: 194 },
  snowman: { cw: 130, ch: 200, height: 1.56, foot: 194 },
  'hockey-base': { cw: 160, ch: 200, height: 1.84, foot: 194 },
  'ski-classic': { cw: 160, ch: 200, height: 1.8, foot: 190 },
  'ski-skating': { cw: 180, ch: 200, height: 1.82, foot: 191 },
  'ski-downhill-green': { cw: 190, ch: 200, height: 1.72, foot: 189 },
  'ski-downhill-blue': { cw: 190, ch: 200, height: 1.72, foot: 189 },
  'ski-downhill-black': { cw: 190, ch: 200, height: 1.72, foot: 189 },
  'ski-downhill-orange': { cw: 190, ch: 200, height: 1.72, foot: 189 },
  'ski-tour': { cw: 170, ch: 200, height: 1.8, foot: 190 },
  snowshoe: { cw: 170, ch: 200, height: 1.74, foot: 188 },
  sled: { cw: 200, ch: 200, height: 1.55, foot: 192 },
  snowmobile: { cw: 270, ch: 200, height: 1.95, foot: 196 },
  'tubing-red': { cw: 220, ch: 200, height: 1.32, foot: 192 },
  'tubing-orange': { cw: 220, ch: 200, height: 1.32, foot: 192 },
  'tubing-blue': { cw: 220, ch: 200, height: 1.32, foot: 192 },
  freestyle: { cw: 220, ch: 200, height: 1.78, foot: 192 },
  'ski-jumper': { cw: 230, ch: 200, height: 1.82, foot: 192 },
};

function figureSpec(kind: FigureKind): FigureSpec {
  return FIGURE_SPEC[kind] ?? FIGURE_SPEC['hockey-base'];
}

const HOCKEY_PALETTES = [
  { jersey: '#d62839', dark: '#8f1424', helmet: '#b01e2e', socks: '#d62839', stripe: '#fff3e0', pants: '#1b1f2e' },
  { jersey: '#1f6feb', dark: '#12428f', helmet: '#154a9c', socks: '#1f6feb', stripe: '#ffffff', pants: '#161b2c' },
  { jersey: '#1f9d55', dark: '#0e5f33', helmet: '#12703e', socks: '#1f9d55', stripe: '#f7ffe9', pants: '#1a1f2c' },
  { jersey: '#f28c28', dark: '#a8540c', helmet: '#c26a12', socks: '#f28c28', stripe: '#ffffff', pants: '#20222e' },
  { jersey: '#7c3aed', dark: '#4c1d95', helmet: '#5b21b6', socks: '#7c3aed', stripe: '#f3e8ff', pants: '#1b1b2e' },
  { jersey: '#0e8f8f', dark: '#075b5b', helmet: '#0a6f6f', socks: '#0e8f8f', stripe: '#ffffff', pants: '#18202c' },
];

function strokeLimb(
  ctx: CanvasRenderingContext2D,
  pts: number[][],
  width: number,
  color: string,
  outline = 'rgba(40,32,30,0.35)',
): void {
  const trace = (): void => {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  };
  ctx.strokeStyle = outline;
  ctx.lineWidth = width + 3;
  trace();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  trace();
}

function drawSkate(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  dir: 1 | -1,
  boot: string,
  blade: string,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(dir, 1);
  ctx.fillStyle = boot;
  ctx.beginPath();
  ctx.moveTo(-7, -6);
  ctx.lineTo(4, -6);
  ctx.quadraticCurveTo(11, -5, 13, -1);
  ctx.lineTo(13, 2);
  ctx.lineTo(-7, 2);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(10,16,28,0.55)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.strokeStyle = blade;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(-9, 6);
  ctx.lineTo(15, 6);
  ctx.stroke();
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(-4, 2);
  ctx.lineTo(-4, 6);
  ctx.moveTo(8, 2);
  ctx.lineTo(8, 6);
  ctx.stroke();
  ctx.restore();
}

function drawSkaterFigure(ctx: CanvasRenderingContext2D): void {
  const jacket = '#e53935';
  const jacketDark = '#9c1c1c';
  const hat = '#1f4f9c';
  const scarf = '#ffd23f';
  const pants = '#22304a';
  const skin = '#f2c9a5';

  ctx.strokeStyle = pants;
  ctx.lineWidth = 12;
  ctx.beginPath();
  ctx.moveTo(56, 104);
  ctx.lineTo(45, 146);
  ctx.lineTo(31, 183);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(66, 104);
  ctx.lineTo(76, 146);
  ctx.lineTo(86, 183);
  ctx.stroke();
  drawSkate(ctx, 28, 186, 1, '#172132', '#dbe7f2');
  drawSkate(ctx, 84, 186, 1, '#172132', '#dbe7f2');

  ctx.strokeStyle = jacket;
  ctx.lineWidth = 10;
  ctx.beginPath();
  ctx.moveTo(48, 58);
  ctx.lineTo(26, 78);
  ctx.lineTo(11, 68);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(73, 58);
  ctx.lineTo(95, 92);
  ctx.lineTo(109, 96);
  ctx.stroke();
  ctx.fillStyle = '#263244';
  ctx.beginPath();
  ctx.arc(10, 67, 5.5, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(110, 96, 5.5, 0, 6.3);
  ctx.fill();

  ctx.fillStyle = jacket;
  ctx.beginPath();
  ctx.moveTo(44, 48);
  ctx.quadraticCurveTo(60, 42, 77, 48);
  ctx.lineTo(74, 106);
  ctx.lineTo(50, 106);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = jacketDark;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.85)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(61, 48);
  ctx.lineTo(62, 104);
  ctx.stroke();
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(50, 94);
  ctx.lineTo(74, 94);
  ctx.stroke();

  ctx.fillStyle = scarf;
  roundRectPath(ctx, 46, 41, 30, 10, 5);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(68, 46);
  ctx.lineTo(90, 64);
  ctx.lineTo(82, 68);
  ctx.lineTo(64, 50);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(60, 29, 12, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,55,35,0.35)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = hat;
  ctx.beginPath();
  ctx.arc(60, 26, 13, Math.PI, Math.PI * 2);
  ctx.lineTo(73, 29);
  ctx.lineTo(47, 29);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#3a6fc4';
  roundRectPath(ctx, 46, 24, 28, 6, 3);
  ctx.fill();
  ctx.fillStyle = '#f2f6fb';
  ctx.beginPath();
  ctx.arc(60, 9, 5, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = '#3a2a22';
  ctx.beginPath();
  ctx.arc(65, 32, 1.6, 0, 6.3);
  ctx.fill();
}

function drawFigureSkaterSprite(ctx: CanvasRenderingContext2D): void {
  const dress = '#d81b7a';
  const dressLight = '#ff6fb5';
  const dressDark = '#8e1050';
  const skin = '#f2c9a5';
  const hair = '#5a3320';

  strokeLimb(ctx, [[66, 98], [88, 122], [74, 152]], 8, skin);
  strokeLimb(ctx, [[60, 98], [61, 146], [62, 181]], 8, skin);
  drawSkate(ctx, 62, 185, -1, '#f7fbff', '#3b4a63');
  ctx.save();
  ctx.translate(74, 158);
  ctx.rotate(0.7);
  drawSkate(ctx, 0, 0, 1, '#f7fbff', '#3b4a63');
  ctx.restore();

  strokeLimb(ctx, [[49, 54], [26, 44], [14, 22]], 6.5, skin);
  strokeLimb(ctx, [[71, 54], [94, 44], [106, 24]], 6.5, skin);
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(13, 20, 4, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(107, 22, 4, 0, 6.3);
  ctx.fill();

  const grad = ctx.createLinearGradient(0, 88, 0, 136);
  grad.addColorStop(0, dressLight);
  grad.addColorStop(1, dress);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.moveTo(49, 90);
  ctx.lineTo(71, 90);
  ctx.quadraticCurveTo(96, 108, 104, 130);
  ctx.quadraticCurveTo(88, 122, 78, 134);
  ctx.quadraticCurveTo(66, 122, 56, 135);
  ctx.quadraticCurveTo(42, 122, 20, 130);
  ctx.quadraticCurveTo(28, 106, 49, 90);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.85)';
  ctx.lineWidth = 2.2;
  ctx.stroke();

  ctx.fillStyle = dress;
  ctx.beginPath();
  ctx.moveTo(44, 50);
  ctx.quadraticCurveTo(60, 44, 76, 50);
  ctx.lineTo(71, 92);
  ctx.lineTo(49, 92);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = dressDark;
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.strokeStyle = '#ffe3f1';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(50, 84);
  ctx.lineTo(70, 84);
  ctx.stroke();

  ctx.fillStyle = skin;
  ctx.fillRect(56, 41, 8, 8);
  ctx.beginPath();
  ctx.arc(60, 30, 11.5, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = hair;
  ctx.beginPath();
  ctx.arc(60, 28, 12.5, Math.PI * 0.95, Math.PI * 2.05);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.arc(73, 21, 6.5, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(76, 20);
  ctx.quadraticCurveTo(94, 26, 92, 46);
  ctx.quadraticCurveTo(84, 34, 74, 26);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#fff7c2';
  for (const [sx, sy] of [[12, 12], [108, 10], [100, 140], [24, 148]]) {
    ctx.beginPath();
    ctx.arc(sx, sy, 2, 0, 6.3);
    ctx.fill();
  }
}

function drawBallerinaFigure(ctx: CanvasRenderingContext2D): void {
  const leotardDark = '#163f88';
  const tutu = '#eef6ff';
  const tutuEdge = '#8fb2e0';
  const skin = '#f2c9a5';
  const hair = '#4a2c1a';
  const tights = '#e9dff5';

  strokeLimb(ctx, [[70, 104], [104, 98], [134, 82]], 8.5, tights);
  ctx.save();
  ctx.translate(136, 81);
  ctx.rotate(-0.35);
  drawSkate(ctx, 0, 0, 1, '#f7fbff', '#3b4a63');
  ctx.restore();
  strokeLimb(ctx, [[66, 104], [65, 144], [64, 183]], 8.5, tights);
  drawSkate(ctx, 64, 187, -1, '#f7fbff', '#3b4a63');

  strokeLimb(ctx, [[47, 60], [30, 36], [18, 14]], 6.5, skin);
  strokeLimb(ctx, [[68, 58], [86, 32], [96, 8]], 6.5, skin);
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(17, 12, 4, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(97, 6, 4, 0, 6.3);
  ctx.fill();

  const lg = ctx.createLinearGradient(0, 54, 0, 108);
  lg.addColorStop(0, '#4b8bea');
  lg.addColorStop(1, '#2f6fd0');
  ctx.fillStyle = lg;
  ctx.beginPath();
  ctx.moveTo(43, 56);
  ctx.quadraticCurveTo(56, 50, 71, 54);
  ctx.quadraticCurveTo(78, 80, 82, 106);
  ctx.lineTo(60, 108);
  ctx.quadraticCurveTo(54, 82, 43, 56);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = leotardDark;
  ctx.lineWidth = 1.6;
  ctx.stroke();

  ctx.save();
  ctx.translate(70, 104);
  ctx.rotate(-0.1);
  ctx.fillStyle = tutu;
  ctx.strokeStyle = tutuEdge;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.ellipse(0, 0, 36, 11, 0, 0, 6.3);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.ellipse(0, -2, 27, 7.5, 0, 0, 6.3);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  ctx.fillStyle = skin;
  ctx.fillRect(50, 42, 8, 10);
  ctx.beginPath();
  ctx.arc(54, 31, 11.5, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,55,35,0.3)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = hair;
  ctx.beginPath();
  ctx.arc(54, 29, 12.5, Math.PI * 0.9, Math.PI * 2.05);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.arc(67, 20, 7, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = '#fff2a8';
  ctx.beginPath();
  ctx.moveTo(46, 16);
  ctx.lineTo(50, 10);
  ctx.lineTo(54, 15);
  ctx.lineTo(58, 9);
  ctx.lineTo(62, 16);
  ctx.closePath();
  ctx.fill();
}

function drawSnowmanFigure(ctx: CanvasRenderingContext2D): void {
  const outline = '#6f8ba8';
  ctx.strokeStyle = '#5c3b1e';
  ctx.lineWidth = 4.5;
  ctx.beginPath();
  ctx.moveTo(46, 114);
  ctx.lineTo(20, 94);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(20, 94);
  ctx.lineTo(10, 86);
  ctx.moveTo(20, 94);
  ctx.lineTo(22, 82);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(84, 114);
  ctx.lineTo(112, 96);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(112, 96);
  ctx.lineTo(122, 88);
  ctx.moveTo(112, 96);
  ctx.lineTo(110, 84);
  ctx.stroke();

  drawSkate(ctx, 48, 186, -1, '#1b2638', '#d7e3ef');
  drawSkate(ctx, 84, 186, 1, '#1b2638', '#d7e3ef');

  const ball = (cx: number, cy: number, r: number): void => {
    const g = ctx.createRadialGradient(cx - r * 0.3, cy - r * 0.35, r * 0.15, cx, cy, r);
    g.addColorStop(0, '#ffffff');
    g.addColorStop(0.7, '#eef6fd');
    g.addColorStop(1, '#cfe0f0');
    ctx.fillStyle = g;
    ctx.strokeStyle = outline;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, 6.3);
    ctx.fill();
    ctx.stroke();
  };
  ball(65, 152, 31);
  ball(65, 111, 22);

  ctx.fillStyle = '#2b3038';
  for (const [bx, by] of [[65, 139], [65, 152], [65, 165], [65, 108], [65, 119]]) {
    ctx.beginPath();
    ctx.arc(bx, by, 3, 0, 6.3);
    ctx.fill();
  }

  ctx.fillStyle = '#d62839';
  roundRectPath(ctx, 44, 88, 42, 11, 5);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(76, 96);
  ctx.lineTo(94, 124);
  ctx.lineTo(84, 126);
  ctx.lineTo(68, 100);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#fff0d0';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(87, 120);
  ctx.lineTo(92, 131);
  ctx.stroke();

  ball(65, 76, 16);
  ctx.fillStyle = '#26303c';
  ctx.beginPath();
  ctx.arc(59, 73, 2.4, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(71, 73, 2.4, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = '#f28c28';
  ctx.strokeStyle = '#b85f0e';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(65, 77);
  ctx.lineTo(88, 82);
  ctx.lineTo(65, 86);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#26303c';
  for (const [sx, sy] of [[58, 88], [65, 90], [72, 88]]) {
    ctx.beginPath();
    ctx.arc(sx, sy, 1.6, 0, 6.3);
    ctx.fill();
  }

  ctx.fillStyle = '#2f4b6e';
  ctx.strokeStyle = '#1c3049';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(52, 64);
  ctx.lineTo(78, 64);
  ctx.lineTo(74, 42);
  ctx.lineTo(56, 42);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(65, 64, 21, 5, 0, 0, 6.3);
  ctx.fillStyle = '#3a5b84';
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(58, 46);
  ctx.lineTo(56, 60);
  ctx.stroke();
}

function drawHockeyPlayer(
  ctx: CanvasRenderingContext2D,
  pal: (typeof HOCKEY_PALETTES)[number],
): void {
  const skin = '#f2c9a5';

  strokeLimb(ctx, [[58, 108], [42, 142]], 14, pal.pants, 'rgba(10,14,22,0.5)');
  strokeLimb(ctx, [[42, 142], [34, 183]], 12, pal.socks, 'rgba(10,14,22,0.5)');
  strokeLimb(ctx, [[72, 108], [92, 140]], 14, pal.pants, 'rgba(10,14,22,0.5)');
  strokeLimb(ctx, [[92, 140], [88, 183]], 12, pal.socks, 'rgba(10,14,22,0.5)');
  ctx.strokeStyle = pal.stripe;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(36, 168);
  ctx.lineTo(46, 170);
  ctx.moveTo(86, 168);
  ctx.lineTo(96, 168);
  ctx.stroke();
  drawSkate(ctx, 30, 186, 1, '#141c2b', '#d7e3ef');
  drawSkate(ctx, 84, 186, 1, '#141c2b', '#d7e3ef');

  ctx.fillStyle = pal.pants;
  ctx.strokeStyle = 'rgba(10,14,22,0.5)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(50, 98);
  ctx.lineTo(78, 96);
  ctx.lineTo(84, 114);
  ctx.lineTo(66, 120);
  ctx.lineTo(52, 116);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();

  // Клюшка.
  ctx.strokeStyle = '#3a2a1e';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(86, 80);
  ctx.lineTo(138, 184);
  ctx.stroke();
  ctx.strokeStyle = '#e9edf2';
  ctx.lineWidth = 4.5;
  ctx.beginPath();
  ctx.moveTo(138, 184);
  ctx.lineTo(154, 184);
  ctx.stroke();
  ctx.strokeStyle = '#2b2b2b';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(138, 184);
  ctx.lineTo(154, 184);
  ctx.stroke();

  // Свитер.
  const jg = ctx.createLinearGradient(0, 50, 0, 108);
  jg.addColorStop(0, pal.jersey);
  jg.addColorStop(1, pal.dark);
  ctx.fillStyle = jg;
  ctx.beginPath();
  ctx.moveTo(44, 52);
  ctx.quadraticCurveTo(66, 42, 88, 54);
  ctx.quadraticCurveTo(100, 78, 94, 104);
  ctx.lineTo(56, 108);
  ctx.quadraticCurveTo(42, 82, 44, 52);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(15,18,28,0.65)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.strokeStyle = pal.stripe;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(50, 98);
  ctx.lineTo(92, 94);
  ctx.stroke();
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(46, 60);
  ctx.quadraticCurveTo(66, 52, 86, 62);
  ctx.stroke();
  ctx.fillStyle = pal.stripe;
  ctx.font = '700 22px "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('7', 70, 80);

  strokeLimb(ctx, [[50, 60], [62, 74], [89, 84]], 9, pal.jersey, 'rgba(15,18,28,0.5)');
  strokeLimb(ctx, [[82, 62], [98, 86], [102, 108]], 9, pal.jersey, 'rgba(15,18,28,0.5)');

  ctx.fillStyle = skin;
  ctx.fillRect(60, 40, 9, 12);
  ctx.beginPath();
  ctx.arc(71, 33, 11.5, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = pal.helmet;
  ctx.beginPath();
  ctx.arc(71, 31, 13, Math.PI * 0.82, Math.PI * 2.02);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(10,14,22,0.55)';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(60, 35, 5, 0, 6.3);
  ctx.fillStyle = pal.helmet;
  ctx.fill();
  ctx.strokeStyle = '#e3ebf3';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(65, 27);
  ctx.lineTo(65, 43);
  ctx.moveTo(71, 27);
  ctx.lineTo(71, 43);
  ctx.moveTo(77, 29);
  ctx.lineTo(77, 42);
  ctx.moveTo(64, 31);
  ctx.lineTo(82, 31);
  ctx.moveTo(64, 37);
  ctx.lineTo(82, 37);
  ctx.moveTo(64, 42);
  ctx.lineTo(80, 42);
  ctx.stroke();
  ctx.fillStyle = '#222936';
  ctx.strokeStyle = 'rgba(0,0,0,0.4)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(90, 85, 7, 0, 6.3);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(103, 109, 7, 0, 6.3);
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(71, 31, 9.5, Math.PI * 1.12, Math.PI * 1.55);
  ctx.stroke();
}

function drawPole(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color = '#2b303c',
  basket = '#ffd23f',
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  const bx = x1 + (x2 - x1) * 0.86;
  const by = y1 + (y2 - y1) * 0.86;
  ctx.fillStyle = basket;
  ctx.beginPath();
  ctx.ellipse(bx, by, 5.5, 2.4, Math.atan2(y2 - y1, x2 - x1) - Math.PI / 2, 0, 6.3);
  ctx.fill();
}

function drawSkiBar(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  edge: string,
  curl = 6,
): void {
  ctx.strokeStyle = edge;
  ctx.lineWidth = 6.5;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.quadraticCurveTo(x2 + curl * 0.7, y2 - curl * 0.15, x2 + curl, y2 - curl);
  ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.quadraticCurveTo(x2 + curl * 0.7, y2 - curl * 0.15, x2 + curl, y2 - curl);
  ctx.stroke();
}

function drawBoot(ctx: CanvasRenderingContext2D, x: number, y: number, color = '#232936', len = 20): void {
  ctx.fillStyle = color;
  ctx.strokeStyle = 'rgba(8,12,20,0.45)';
  ctx.lineWidth = 1.6;
  roundRectPath(ctx, x - 7, y - 9, len, 11, 4);
  ctx.fill();
  ctx.stroke();
}

function drawSkiClassicFigure(ctx: CanvasRenderingContext2D): void {
  const jacket = '#e53935';
  const jacketDark = '#9c1c1c';
  const pants = '#1f3a68';
  const hat = '#ffd23f';
  const skin = '#f2c9a5';
  const scarf = '#1fb8a6';
  const ski = '#1e88e5';
  const skiEdge = '#0d3f87';
  const boot = '#232936';

  // Задняя (дальняя) рука и палка, отведённая назад.
  drawPole(ctx, 40, 86, 8, 188);
  strokeLimb(ctx, [[70, 54], [54, 68], [41, 86]], 10, jacket, 'rgba(40,20,20,0.45)');
  ctx.fillStyle = '#263244';
  ctx.beginPath();
  ctx.arc(40, 86, 5.5, 0, 6.3);
  ctx.fill();

  // Дальняя нога в диагональном шаге (отталкивание сзади) и дальняя лыжа.
  strokeLimb(ctx, [[64, 102], [46, 128], [33, 157]], 12, pants, 'rgba(10,16,30,0.5)');
  drawSkiBar(ctx, 2, 170, 82, 165, ski, skiEdge);
  ctx.save();
  ctx.translate(31, 160);
  ctx.rotate(-0.16);
  drawBoot(ctx, 0, 0, boot, 19);
  ctx.restore();

  // Корпус с наклоном вперёд.
  ctx.fillStyle = jacket;
  ctx.strokeStyle = jacketDark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(64, 48);
  ctx.quadraticCurveTo(82, 42, 94, 54);
  ctx.quadraticCurveTo(88, 82, 76, 106);
  ctx.lineTo(54, 104);
  ctx.quadraticCurveTo(58, 74, 64, 48);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.9)';
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.moveTo(66, 56);
  ctx.lineTo(62, 100);
  ctx.stroke();
  ctx.strokeStyle = hat;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(58, 92);
  ctx.lineTo(76, 94);
  ctx.stroke();

  // Ближняя нога (передняя, скольжение) и ближняя лыжа.
  strokeLimb(ctx, [[68, 104], [86, 128], [95, 158]], 12, pants, 'rgba(10,16,30,0.5)');
  drawSkiBar(ctx, 52, 180, 146, 180, ski, skiEdge);
  ctx.save();
  ctx.translate(97, 175);
  drawBoot(ctx, 0, 0, boot, 21);
  ctx.restore();

  // Шея, шарф, голова и шапка.
  ctx.fillStyle = skin;
  ctx.fillRect(72, 38, 9, 12);
  ctx.fillStyle = scarf;
  roundRectPath(ctx, 66, 42, 28, 10, 5);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(68, 48);
  ctx.lineTo(44, 62);
  ctx.lineTo(50, 69);
  ctx.lineTo(74, 52);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(84, 29, 12, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,55,35,0.35)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = hat;
  ctx.beginPath();
  ctx.arc(84, 25, 13, Math.PI, Math.PI * 2);
  ctx.lineTo(97, 28);
  ctx.lineTo(71, 28);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#f2f6fb';
  roundRectPath(ctx, 70, 22, 29, 6, 3);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(84, 9, 5, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = '#2b2b2b';
  ctx.beginPath();
  ctx.arc(90, 32, 1.7, 0, 6.3);
  ctx.fill();

  // Ближняя рука с палкой, выставленной вперёд.
  strokeLimb(ctx, [[84, 56], [100, 72], [112, 86]], 10, jacket, 'rgba(40,20,20,0.45)');
  ctx.fillStyle = '#263244';
  ctx.beginPath();
  ctx.arc(112, 86, 5.5, 0, 6.3);
  ctx.fill();
  drawPole(ctx, 112, 86, 132, 190);
}

function drawSkiSkatingFigure(ctx: CanvasRenderingContext2D): void {
  const jacket = '#1565c0';
  const jacketDark = '#0c3d7c';
  const pants = '#1b2433';
  const hat = '#ff7043';
  const skin = '#f2c9a5';
  const skiF = '#ffb300';
  const skiFEdge = '#9c6a00';
  const skiB = '#ff7043';
  const skiBEdge = '#9c3a1c';
  const boot = '#232936';

  // Палки широко расставлены в стороны (коньковый ход).
  drawPole(ctx, 40, 82, 6, 184);
  drawPole(ctx, 126, 82, 158, 186);

  // Задняя нога, отталкивающаяся в сторону (лыжа под углом).
  strokeLimb(ctx, [[74, 104], [58, 130], [50, 160]], 12, pants, 'rgba(10,16,30,0.5)');
  drawSkiBar(ctx, 2, 188, 86, 162, skiB, skiBEdge, 5);
  ctx.save();
  ctx.translate(50, 168);
  ctx.rotate(-0.34);
  drawBoot(ctx, 0, 0, boot, 20);
  ctx.restore();

  // Корпус, сильно наклонённый вперёд, руки в стороны.
  ctx.fillStyle = jacket;
  ctx.strokeStyle = jacketDark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(74, 48);
  ctx.quadraticCurveTo(94, 42, 106, 54);
  ctx.quadraticCurveTo(100, 82, 86, 108);
  ctx.lineTo(64, 104);
  ctx.quadraticCurveTo(66, 74, 74, 48);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(76, 58);
  ctx.lineTo(70, 100);
  ctx.stroke();

  // Руки в стороны с палками.
  strokeLimb(ctx, [[78, 58], [58, 66], [40, 82]], 10, jacket, 'rgba(10,20,40,0.5)');
  strokeLimb(ctx, [[96, 56], [112, 66], [126, 82]], 10, jacket, 'rgba(10,20,40,0.5)');
  ctx.fillStyle = '#263244';
  ctx.beginPath();
  ctx.arc(40, 82, 5.5, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(126, 82, 5.5, 0, 6.3);
  ctx.fill();

  // Передняя нога, скользящая вперёд.
  strokeLimb(ctx, [[80, 106], [102, 130], [112, 158]], 12, pants, 'rgba(10,16,30,0.5)');
  drawSkiBar(ctx, 88, 186, 170, 186, skiF, skiFEdge, 6);
  ctx.save();
  ctx.translate(114, 180);
  drawBoot(ctx, 0, 0, boot, 21);
  ctx.restore();

  // Голова и шапка.
  ctx.fillStyle = skin;
  ctx.fillRect(86, 38, 9, 12);
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(98, 29, 12, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,55,35,0.35)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = hat;
  ctx.beginPath();
  ctx.arc(98, 25, 13, Math.PI, Math.PI * 2);
  ctx.lineTo(111, 28);
  ctx.lineTo(85, 28);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#263238';
  roundRectPath(ctx, 88, 25, 24, 9, 4.5);
  ctx.fill();
  ctx.fillStyle = 'rgba(140,220,255,0.85)';
  roundRectPath(ctx, 93, 27, 17, 5, 2.5);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(98, 8, 5, 0, 6.3);
  ctx.fill();
}

const DOWNHILL_PALETTES: Record<string, { jacket: string; dark: string; stripe: string; pants: string; helmet: string }> = {
  green: { jacket: '#2fa45a', dark: '#17683a', stripe: '#ffffff', pants: '#16233a', helmet: '#1f8a48' },
  blue: { jacket: '#1f6feb', dark: '#12428f', stripe: '#ffe14d', pants: '#161d30', helmet: '#154a9c' },
  black: { jacket: '#22262f', dark: '#0c0e13', stripe: '#e53935', pants: '#3a4152', helmet: '#15171c' },
  orange: { jacket: '#ff8f1f', dark: '#b8560b', stripe: '#ffffff', pants: '#2a2230', helmet: '#d96f0a' },
};

function drawSkiDownhillFigure(ctx: CanvasRenderingContext2D, pal: (typeof DOWNHILL_PALETTES)[string]): void {
  const skin = '#f2c9a5';
  const ski = '#e53935';
  const skiEdge = '#7c1616';
  const boot = '#1a1f2b';

  // Палки, прижатые назад под руками.
  drawPole(ctx, 112, 78, 30, 88, '#262c38', '#ffffff');
  drawPole(ctx, 108, 88, 22, 102, '#262c38', '#ffffff');

  // Дальняя лыжа и дальняя нога (согнута в колене).
  drawSkiBar(ctx, 30, 172, 168, 172, ski, skiEdge, 8);
  strokeLimb(ctx, [[72, 104], [88, 134], [88, 160]], 12, pal.pants, 'rgba(8,12,22,0.55)');
  ctx.save();
  ctx.translate(90, 166);
  drawBoot(ctx, 0, 2, boot, 22);
  ctx.restore();

  // Корпус в глубоком наклоне вперёд.
  ctx.fillStyle = pal.jacket;
  ctx.strokeStyle = pal.dark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(96, 50);
  ctx.quadraticCurveTo(114, 56, 118, 72);
  ctx.quadraticCurveTo(96, 92, 76, 112);
  ctx.lineTo(58, 100);
  ctx.quadraticCurveTo(72, 70, 96, 50);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = pal.stripe;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(86, 68);
  ctx.lineTo(104, 82);
  ctx.stroke();

  // Ближняя нога (колено вперёд) и ближняя лыжа.
  strokeLimb(ctx, [[68, 106], [106, 126], [106, 158]], 13, pal.pants, 'rgba(8,12,22,0.55)');
  drawSkiBar(ctx, 40, 184, 176, 184, ski, skiEdge, 8);
  ctx.save();
  ctx.translate(108, 176);
  drawBoot(ctx, 0, 2, boot, 24);
  ctx.restore();

  // Рука, прижатая к корпусу.
  strokeLimb(ctx, [[100, 64], [108, 78], [114, 80]], 10, pal.jacket, 'rgba(8,12,22,0.5)');
  ctx.fillStyle = '#1e2430';
  ctx.beginPath();
  ctx.arc(114, 80, 6, 0, 6.3);
  ctx.fill();

  // Голова в шлеме с очками.
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(118, 46, 12, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = pal.helmet;
  ctx.beginPath();
  ctx.arc(118, 44, 14, Math.PI * 0.86, Math.PI * 2.08);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(8,12,22,0.55)';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.fillStyle = '#263244';
  roundRectPath(ctx, 114, 41, 22, 10, 4);
  ctx.fill();
  ctx.fillStyle = '#ffe14d';
  roundRectPath(ctx, 118, 43, 16, 6, 3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.4)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(118, 44, 10, Math.PI * 1.1, Math.PI * 1.5);
  ctx.stroke();
}

function drawSkiTourFigure(ctx: CanvasRenderingContext2D): void {
  const jacket = '#00897b';
  const jacketDark = '#00564d';
  const pack = '#ff8f00';
  const packDark = '#b35f00';
  const pants = '#263238';
  const hat = '#fdd835';
  const skin = '#f2c9a5';
  const ski = '#37474f';
  const skiEdge = '#fdd835';

  // Обе палки воткнуты впереди (подъём в гору).
  drawPole(ctx, 102, 84, 122, 188);
  drawPole(ctx, 112, 74, 140, 186);

  // Дальняя нога и лыжа с камусом (жёлтая полоса).
  strokeLimb(ctx, [[66, 104], [58, 132], [50, 160]], 12, pants, 'rgba(10,14,20,0.5)');
  drawSkiBar(ctx, 18, 170, 112, 164, ski, skiEdge, 6);
  ctx.save();
  ctx.translate(48, 162);
  ctx.rotate(-0.08);
  drawBoot(ctx, 0, 0, '#2b2f3a', 19);
  ctx.restore();

  // Большой рюкзак за спиной.
  ctx.fillStyle = pack;
  ctx.strokeStyle = packDark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(44, 54);
  ctx.quadraticCurveTo(36, 56, 36, 68);
  ctx.lineTo(40, 108);
  ctx.quadraticCurveTo(44, 114, 58, 112);
  ctx.lineTo(76, 100);
  ctx.lineTo(66, 52);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = packDark;
  roundRectPath(ctx, 40, 84, 26, 16, 4);
  ctx.fill();
  ctx.fillStyle = '#26c6da';
  roundRectPath(ctx, 40, 44, 36, 12, 6);
  ctx.fill();

  // Корпус с наклоном вперёд.
  ctx.fillStyle = jacket;
  ctx.strokeStyle = jacketDark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(74, 48);
  ctx.quadraticCurveTo(92, 44, 102, 56);
  ctx.quadraticCurveTo(92, 80, 78, 108);
  ctx.lineTo(58, 104);
  ctx.quadraticCurveTo(64, 74, 74, 48);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#e0f2f1';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(76, 56);
  ctx.lineTo(66, 100);
  ctx.stroke();

  // Ближняя нога и лыжа.
  strokeLimb(ctx, [[70, 106], [88, 132], [94, 158]], 12, pants, 'rgba(10,14,20,0.5)');
  drawSkiBar(ctx, 52, 182, 150, 180, ski, skiEdge, 6);
  ctx.save();
  ctx.translate(96, 174);
  drawBoot(ctx, 0, 0, '#2b2f3a', 20);
  ctx.restore();

  // Руки к палкам.
  strokeLimb(ctx, [[86, 58], [96, 72], [102, 84]], 10, jacket, 'rgba(6,30,26,0.5)');
  strokeLimb(ctx, [[98, 56], [106, 66], [112, 74]], 10, jacket, 'rgba(6,30,26,0.5)');
  ctx.fillStyle = '#2b2f3a';
  ctx.beginPath();
  ctx.arc(102, 84, 5.5, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(112, 74, 5.5, 0, 6.3);
  ctx.fill();

  // Голова, шапка-бини и очки.
  ctx.fillStyle = skin;
  ctx.fillRect(86, 38, 9, 12);
  ctx.beginPath();
  ctx.arc(96, 29, 12, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,55,35,0.35)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = hat;
  ctx.beginPath();
  ctx.arc(96, 26, 13, Math.PI, Math.PI * 2);
  ctx.lineTo(109, 29);
  ctx.lineTo(83, 29);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#ff8f00';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(84, 23);
  ctx.lineTo(108, 23);
  ctx.stroke();
  ctx.fillStyle = '#263238';
  roundRectPath(ctx, 96, 28, 15, 7, 3);
  ctx.fill();
}

function drawSnowshoeFigure(ctx: CanvasRenderingContext2D): void {
  const jacket = '#d81b60';
  const jacketDark = '#8e1040';
  const pants = '#2b3a4a';
  const hat = '#26c6da';
  const skin = '#f2c9a5';
  const shoe = '#f5e6c8';
  const frame = '#c96a1b';

  const snowshoe = (cx: number, cy: number, rot: number): void => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    ctx.fillStyle = frame;
    ctx.strokeStyle = '#5b3a12';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.ellipse(0, 0, 29, 11, 0, 0, 6.3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = shoe;
    ctx.beginPath();
    ctx.ellipse(1, -1, 24, 8, 0, 0, 6.3);
    ctx.fill();
    ctx.strokeStyle = 'rgba(120,80,30,0.7)';
    ctx.lineWidth = 1.4;
    for (const dx of [-12, -4, 4, 12]) {
      ctx.beginPath();
      ctx.moveTo(dx, -6.5);
      ctx.lineTo(dx, 5.5);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(-20, 0);
    ctx.lineTo(22, 0);
    ctx.stroke();
    ctx.restore();
  };

  // Палки расставлены по бокам.
  drawPole(ctx, 44, 84, 14, 186, '#2b303c', '#ff8f00');
  drawPole(ctx, 120, 84, 150, 186, '#2b303c', '#ff8f00');

  // Дальняя нога и снегоступ.
  snowshoe(48, 172, -0.12);
  strokeLimb(ctx, [[76, 102], [62, 130], [54, 158]], 12, pants, 'rgba(10,16,26,0.5)');
  ctx.fillStyle = '#232936';
  roundRectPath(ctx, 46, 154, 20, 12, 5);
  ctx.fill();

  // Небольшой рюкзак.
  ctx.fillStyle = '#ffca28';
  ctx.strokeStyle = '#b88a00';
  ctx.lineWidth = 2;
  roundRectPath(ctx, 44, 56, 26, 44, 8);
  ctx.fill();
  ctx.stroke();

  // Корпус.
  ctx.fillStyle = jacket;
  ctx.strokeStyle = jacketDark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(70, 48);
  ctx.quadraticCurveTo(90, 42, 102, 54);
  ctx.quadraticCurveTo(96, 82, 84, 106);
  ctx.lineTo(62, 104);
  ctx.quadraticCurveTo(66, 74, 70, 48);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#ffe3ee';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(74, 56);
  ctx.lineTo(70, 100);
  ctx.stroke();

  // Руки с палками.
  strokeLimb(ctx, [[74, 58], [58, 68], [44, 84]], 10, jacket, 'rgba(40,8,24,0.5)');
  strokeLimb(ctx, [[96, 56], [108, 68], [120, 84]], 10, jacket, 'rgba(40,8,24,0.5)');
  ctx.fillStyle = '#263244';
  ctx.beginPath();
  ctx.arc(44, 84, 5.5, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(120, 84, 5.5, 0, 6.3);
  ctx.fill();

  // Ближняя нога широкая и снегоступ.
  snowshoe(112, 182, 0.05);
  strokeLimb(ctx, [[80, 104], [98, 132], [108, 160]], 12, pants, 'rgba(10,16,26,0.5)');
  ctx.fillStyle = '#232936';
  roundRectPath(ctx, 98, 158, 20, 14, 5);
  ctx.fill();

  // Голова, шапка с помпоном, шарф.
  ctx.fillStyle = skin;
  ctx.fillRect(78, 38, 9, 12);
  ctx.fillStyle = '#fff3e0';
  roundRectPath(ctx, 74, 43, 28, 9, 4.5);
  ctx.fill();
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(90, 29, 12, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,55,35,0.35)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = hat;
  ctx.beginPath();
  ctx.arc(90, 25, 13, Math.PI, Math.PI * 2);
  ctx.lineTo(103, 28);
  ctx.lineTo(77, 28);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(78, 27);
  ctx.lineTo(102, 27);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(90, 9, 5, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = '#2b2b2b';
  ctx.beginPath();
  ctx.arc(96, 32, 1.7, 0, 6.3);
  ctx.fill();
}

function drawSledFigure(ctx: CanvasRenderingContext2D): void {
  const skin = '#f2c9a5';
  const coat = '#e53935';
  const coatDark = '#9c1c1c';
  const pants = '#1f5fa8';
  const hat = '#ffd23f';
  const scarf = '#26c6da';
  const wood = '#b5651d';
  const woodDark = '#6d3a0e';
  const runner = '#37474f';

  // Полозья с загнутым вверх носом.
  const runnerPath = (dy: number): void => {
    ctx.beginPath();
    ctx.moveTo(14, 182 + dy);
    ctx.lineTo(148, 182 + dy);
    ctx.quadraticCurveTo(168, 180 + dy, 180, 158 + dy);
    ctx.stroke();
  };
  ctx.strokeStyle = runner;
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  runnerPath(7);
  runnerPath(0);
  ctx.strokeStyle = '#90a4ae';
  ctx.lineWidth = 1.5;
  runnerPath(0);
  // Стойки полозьев.
  ctx.strokeStyle = woodDark;
  ctx.lineWidth = 5;
  for (const x of [34, 78, 128]) {
    ctx.beginPath();
    ctx.moveTo(x, 172);
    ctx.lineTo(x, 183);
    ctx.stroke();
  }
  // Настил.
  ctx.fillStyle = wood;
  ctx.strokeStyle = woodDark;
  ctx.lineWidth = 2;
  roundRectPath(ctx, 22, 164, 136, 11, 4);
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,220,160,0.5)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(28, 168);
  ctx.lineTo(152, 168);
  ctx.stroke();
  // Верёвка.
  ctx.strokeStyle = '#8d6e63';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(176, 154);
  ctx.quadraticCurveTo(152, 140, 128, 130);
  ctx.stroke();

  // Ребёнок: ноги вперёд, сидит на санках.
  strokeLimb(ctx, [[88, 152], [112, 150], [132, 158]], 13, pants, 'rgba(8,18,36,0.5)');
  ctx.fillStyle = '#263244';
  roundRectPath(ctx, 124, 152, 24, 13, 5);
  ctx.fill();
  ctx.fillStyle = coat;
  ctx.strokeStyle = coatDark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(72, 104);
  ctx.quadraticCurveTo(90, 98, 104, 106);
  ctx.quadraticCurveTo(110, 132, 104, 156);
  ctx.lineTo(76, 156);
  ctx.quadraticCurveTo(70, 132, 72, 104);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#ffe3e3';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(88, 108);
  ctx.lineTo(90, 152);
  ctx.stroke();

  // Рука вперёд к верёвке.
  strokeLimb(ctx, [[98, 112], [114, 118], [128, 130]], 10, coat, 'rgba(50,10,10,0.5)');
  ctx.fillStyle = '#37474f';
  ctx.beginPath();
  ctx.arc(128, 130, 5.5, 0, 6.3);
  ctx.fill();

  // Шарф, развевающийся сзади.
  ctx.fillStyle = scarf;
  roundRectPath(ctx, 68, 92, 30, 11, 5);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(72, 98);
  ctx.lineTo(40, 92);
  ctx.lineTo(38, 101);
  ctx.lineTo(72, 106);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(74, 102);
  ctx.lineTo(46, 108);
  ctx.lineTo(48, 116);
  ctx.lineTo(76, 108);
  ctx.closePath();
  ctx.fill();

  // Голова, шапка, лицо.
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(88, 80, 14, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,55,35,0.35)';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.fillStyle = hat;
  ctx.beginPath();
  ctx.arc(88, 75, 15, Math.PI, Math.PI * 2);
  ctx.lineTo(103, 79);
  ctx.lineTo(73, 79);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#e53935';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(75, 78);
  ctx.lineTo(101, 78);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(88, 57, 6, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = '#2b2b2b';
  ctx.beginPath();
  ctx.arc(95, 83, 1.9, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = '#b71c1c';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(94, 88, 4, 0.1, Math.PI * 0.85);
  ctx.stroke();
}

function drawSnowmobileFigure(ctx: CanvasRenderingContext2D): void {
  const body = '#ff5722';
  const bodyDark = '#b5300a';
  const bodyLight = '#ff8a50';
  const track = '#20242c';
  const skin = '#f2c9a5';

  // Гусеница.
  ctx.fillStyle = track;
  ctx.strokeStyle = '#0c0e12';
  ctx.lineWidth = 2;
  roundRectPath(ctx, 22, 174, 116, 24, 12);
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#4a5260';
  ctx.lineWidth = 2.2;
  for (let x = 34; x <= 130; x += 11) {
    ctx.beginPath();
    ctx.moveTo(x, 176);
    ctx.lineTo(x, 196);
    ctx.stroke();
  }
  ctx.fillStyle = '#2c313b';
  for (const x of [36, 76, 118]) {
    ctx.beginPath();
    ctx.arc(x, 186, 6, 0, 6.3);
    ctx.fill();
  }

  // Передняя лыжа с загнутым носком и стойка.
  ctx.strokeStyle = '#263238';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(170, 189);
  ctx.lineTo(238, 189);
  ctx.quadraticCurveTo(250, 189, 258, 174);
  ctx.stroke();
  ctx.strokeStyle = '#90a4ae';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(170, 187);
  ctx.lineTo(236, 187);
  ctx.stroke();
  ctx.strokeStyle = '#37474f';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(196, 172);
  ctx.lineTo(204, 188);
  ctx.stroke();

  // Корпус снегохода и сиденье.
  const bg = ctx.createLinearGradient(0, 118, 0, 186);
  bg.addColorStop(0, bodyLight);
  bg.addColorStop(0.45, body);
  bg.addColorStop(1, bodyDark);
  ctx.fillStyle = bg;
  ctx.strokeStyle = '#7a2005';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(114, 124);
  ctx.quadraticCurveTo(172, 122, 208, 142);
  ctx.quadraticCurveTo(232, 150, 240, 168);
  ctx.quadraticCurveTo(234, 182, 210, 180);
  ctx.lineTo(132, 180);
  ctx.quadraticCurveTo(120, 164, 114, 124);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(140, 150);
  ctx.quadraticCurveTo(178, 146, 214, 162);
  ctx.lineTo(212, 170);
  ctx.quadraticCurveTo(176, 156, 140, 160);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#263238';
  roundRectPath(ctx, 42, 128, 92, 22, 10);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.25)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(52, 134);
  ctx.lineTo(124, 134);
  ctx.stroke();
  // Беговая дорожка-подножка.
  ctx.fillStyle = '#37474f';
  roundRectPath(ctx, 120, 176, 62, 7, 3);
  ctx.fill();
  // Фара и бампер.
  ctx.fillStyle = '#ffe14d';
  ctx.beginPath();
  ctx.ellipse(226, 158, 8, 6, -0.3, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = '#21262e';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(232, 176);
  ctx.lineTo(246, 174);
  ctx.stroke();
  // Ветровое стекло.
  ctx.fillStyle = 'rgba(120,215,245,0.75)';
  ctx.strokeStyle = 'rgba(30,80,110,0.8)';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(156, 130);
  ctx.quadraticCurveTo(172, 104, 192, 96);
  ctx.quadraticCurveTo(194, 118, 182, 142);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  // Руль.
  ctx.strokeStyle = '#21262e';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(140, 132);
  ctx.lineTo(152, 108);
  ctx.stroke();

  // Водитель.
  strokeLimb(ctx, [[84, 124], [118, 134], [134, 166]], 15, '#1b3a6b', 'rgba(6,12,24,0.55)');
  ctx.fillStyle = '#1a2634';
  roundRectPath(ctx, 124, 160, 28, 13, 5);
  ctx.fill();
  ctx.fillStyle = '#1565c0';
  ctx.strokeStyle = '#0c3d7c';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(68, 78);
  ctx.quadraticCurveTo(88, 68, 108, 80);
  ctx.quadraticCurveTo(114, 102, 94, 126);
  ctx.lineTo(66, 124);
  ctx.quadraticCurveTo(58, 100, 68, 78);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(74, 88);
  ctx.lineTo(98, 90);
  ctx.stroke();
  strokeLimb(ctx, [[98, 86], [124, 96], [146, 108]], 11, '#1565c0', 'rgba(6,12,24,0.55)');
  ctx.fillStyle = '#1e2430';
  ctx.beginPath();
  ctx.arc(147, 109, 6.5, 0, 6.3);
  ctx.fill();

  // Голова в шлеме с визором.
  ctx.fillStyle = skin;
  ctx.fillRect(80, 58, 10, 12);
  ctx.beginPath();
  ctx.arc(90, 48, 17, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = '#263238';
  ctx.beginPath();
  ctx.arc(90, 46, 19, Math.PI * 0.78, Math.PI * 2.1);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(8,12,22,0.6)';
  ctx.lineWidth = 1.8;
  ctx.stroke();
  ctx.fillStyle = '#ffe14d';
  roundRectPath(ctx, 88, 42, 22, 12, 5);
  ctx.fill();
  ctx.fillStyle = '#1e2430';
  roundRectPath(ctx, 92, 45, 14, 6, 3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.4)';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.arc(90, 46, 13.5, Math.PI * 1.15, Math.PI * 1.5);
  ctx.stroke();
}

const TUBING_PALETTES: Record<string, { ring: string; dark: string; light: string; hole: string; coat: string; coatDark: string; hat: string }> = {
  red: { ring: '#e53935', dark: '#8f1424', light: '#ff8a80', hole: '#4d0f1a', coat: '#1f6feb', coatDark: '#12428f', hat: '#ffd23f' },
  orange: { ring: '#ff8f1f', dark: '#a8540c', light: '#ffc266', hole: '#5c2c05', coat: '#2e7d32', coatDark: '#1b5220', hat: '#ffffff' },
  blue: { ring: '#1f6feb', dark: '#12428f', light: '#7fb0ff', hole: '#0b2249', coat: '#e53935', coatDark: '#9c1c1c', hat: '#ffd23f' },
};

/** Человек (ребёнок) в надувной ватрушке: яркий круг с ручками, ноги вперёд. */
function drawTubingFigure(ctx: CanvasRenderingContext2D, pal: (typeof TUBING_PALETTES)[string]): void {
  const skin = '#f2c9a5';
  const cx = 108;
  const cy = 166;
  const rx = 88;
  const ry = 27;

  // Тень на снегу.
  ctx.fillStyle = 'rgba(48, 82, 130, 0.22)';
  ctx.beginPath();
  ctx.ellipse(cx + 2, cy + 14, rx * 1.02, ry * 0.7, 0, 0, Math.PI * 2);
  ctx.fill();

  // Задняя часть надувного круга.
  ctx.lineWidth = 28;
  ctx.strokeStyle = pal.dark;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.lineWidth = 24;
  ctx.strokeStyle = pal.ring;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  ctx.stroke();

  // Отверстие ватрушки (тёмное нутро).
  ctx.fillStyle = pal.hole;
  ctx.beginPath();
  ctx.ellipse(cx, cy - 2, rx - 26, ry - 12, 0, 0, Math.PI * 2);
  ctx.fill();

  // Ноги вперёд (вправо), ботинки.
  strokeLimb(ctx, [[104, 148], [136, 143], [160, 150]], 14, '#22304a', 'rgba(8,18,36,0.5)');
  strokeLimb(ctx, [[100, 154], [130, 156], [152, 164]], 14, '#1b2840', 'rgba(8,18,36,0.5)');
  ctx.fillStyle = '#263244';
  roundRectPath(ctx, 152, 144, 25, 15, 6);
  ctx.fill();
  roundRectPath(ctx, 142, 158, 25, 15, 6);
  ctx.fill();
  ctx.fillStyle = '#90a4ae';
  ctx.fillRect(152, 157, 25, 2.5);
  ctx.fillRect(142, 171, 25, 2.5);

  // Корпус в тёплой куртке.
  ctx.fillStyle = pal.coat;
  ctx.strokeStyle = pal.coatDark;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(84, 104);
  ctx.quadraticCurveTo(102, 98, 118, 106);
  ctx.quadraticCurveTo(126, 130, 120, 156);
  ctx.lineTo(88, 156);
  ctx.quadraticCurveTo(80, 130, 84, 104);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = 'rgba(255,255,255,0.85)';
  ctx.lineWidth = 3.2;
  ctx.beginPath();
  ctx.moveTo(102, 108);
  ctx.lineTo(104, 152);
  ctx.stroke();

  // Руки держатся за ручки ватрушки.
  ctx.strokeStyle = pal.coatDark;
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.moveTo(60, 150);
  ctx.lineTo(94, 128);
  ctx.moveTo(156, 148);
  ctx.lineTo(118, 126);
  ctx.stroke();
  ctx.strokeStyle = pal.coat;
  ctx.lineWidth = 9;
  ctx.beginPath();
  ctx.moveTo(62, 150);
  ctx.lineTo(94, 129);
  ctx.moveTo(154, 148);
  ctx.lineTo(118, 127);
  ctx.stroke();
  ctx.fillStyle = '#263244';
  ctx.beginPath();
  ctx.arc(60, 151, 6.5, 0, 6.3);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(156, 149, 6.5, 0, 6.3);
  ctx.fill();

  // Шарф.
  ctx.fillStyle = '#26c6da';
  roundRectPath(ctx, 86, 94, 32, 11, 5);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(90, 100);
  ctx.lineTo(62, 108);
  ctx.lineTo(64, 116);
  ctx.lineTo(94, 108);
  ctx.closePath();
  ctx.fill();

  // Голова, шапка с помпоном, лицо.
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(102, 78, 15, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = 'rgba(90,55,35,0.35)';
  ctx.lineWidth = 1.3;
  ctx.stroke();
  ctx.fillStyle = pal.hat;
  ctx.beginPath();
  ctx.arc(102, 72, 16, Math.PI, Math.PI * 2);
  ctx.lineTo(118, 77);
  ctx.lineTo(86, 77);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#ff7043';
  roundRectPath(ctx, 86, 73, 32, 6, 3);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(102, 52, 6.5, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = '#2b2b2b';
  ctx.beginPath();
  ctx.arc(109, 82, 1.9, 0, 6.3);
  ctx.fill();
  ctx.strokeStyle = '#b71c1c';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.arc(107, 87, 4.5, 0.1, Math.PI * 0.85);
  ctx.stroke();

  // Передняя (ближняя) дуга круга поверх ног + блики и ручки.
  ctx.lineWidth = 26;
  ctx.strokeStyle = pal.ring;
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, 0.08, Math.PI - 0.08);
  ctx.stroke();
  ctx.lineWidth = 18;
  ctx.strokeStyle = pal.dark;
  ctx.beginPath();
  ctx.ellipse(cx, cy + 1, rx, ry, 0, 0.55, Math.PI - 0.55);
  ctx.stroke();
  ctx.lineWidth = 7;
  ctx.strokeStyle = pal.light;
  ctx.beginPath();
  ctx.ellipse(cx, cy - 1, rx - 10, ry - 6, 0, 0.35, 1.15);
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(cx, cy - 1, rx - 10, ry - 6, 0, Math.PI - 1.05, Math.PI - 0.3);
  ctx.stroke();
  // Ручки.
  ctx.strokeStyle = '#232936';
  ctx.lineWidth = 6;
  ctx.beginPath();
  ctx.moveTo(44, 160);
  ctx.quadraticCurveTo(56, 152, 68, 158);
  ctx.moveTo(148, 158);
  ctx.quadraticCurveTo(160, 152, 172, 160);
  ctx.stroke();
  ctx.strokeStyle = '#ffd23f';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(46, 159);
  ctx.quadraticCurveTo(56, 153, 66, 157);
  ctx.moveTo(150, 157);
  ctx.quadraticCurveTo(160, 153, 170, 159);
  ctx.stroke();
}

/** Фристайлер-лыжник в прыжке над снежным парком: лыжи врозь, палки отведены назад. */
function drawFreestyleFigure(ctx: CanvasRenderingContext2D): void {
  const jacket = '#7c3aed';
  const jacketDark = '#4c1d95';
  const pants = '#1f2937';
  const helmet = '#22d3ee';
  const skin = '#f2c9a5';

  // Задняя лыжа и дальняя нога.
  drawSkiBar(ctx, 24, 150, 156, 172, '#ffb300', '#8a5a00', 10);
  strokeLimb(ctx, [[96, 104], [80, 128], [72, 152]], 13, pants, 'rgba(8,12,22,0.55)');
  ctx.save();
  ctx.translate(74, 158);
  ctx.rotate(-0.22);
  drawBoot(ctx, 0, 0, '#1a1f2b', 24);
  ctx.restore();

  // Корпус в наклоне, с широкой курткой.
  ctx.fillStyle = jacket;
  ctx.strokeStyle = jacketDark;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(128, 46);
  ctx.quadraticCurveTo(150, 54, 150, 74);
  ctx.quadraticCurveTo(128, 94, 104, 112);
  ctx.lineTo(84, 98);
  ctx.quadraticCurveTo(102, 66, 128, 46);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#f0abfc';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(112, 68);
  ctx.lineTo(134, 84);
  ctx.stroke();

  // Передняя нога.
  strokeLimb(ctx, [[92, 102], [138, 118], [142, 150]], 14, pants, 'rgba(8,12,22,0.55)');
  // Передняя лыжа (нос задран).
  drawSkiBar(ctx, 66, 180, 190, 158, '#ff7043', '#9c3a1c', 12);
  ctx.save();
  ctx.translate(148, 156);
  ctx.rotate(0.14);
  drawBoot(ctx, 0, 0, '#1a1f2b', 26);
  ctx.restore();

  // Рука с палкой, отведённой назад.
  drawPole(ctx, 142, 78, 196, 96, '#262c38', '#ffffff');
  strokeLimb(ctx, [[134, 64], [150, 74], [160, 86]], 11, jacket, 'rgba(8,12,22,0.5)');
  ctx.fillStyle = '#1e2430';
  ctx.beginPath();
  ctx.arc(160, 87, 6.5, 0, 6.3);
  ctx.fill();

  // Голова в шлеме и очки.
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(148, 42, 13, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = helmet;
  ctx.beginPath();
  ctx.arc(148, 39, 15, Math.PI * 0.82, Math.PI * 2.1);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#1f2937';
  roundRectPath(ctx, 148, 37, 22, 11, 5);
  ctx.fill();
  ctx.fillStyle = '#fde047';
  roundRectPath(ctx, 153, 39, 16, 7, 3);
  ctx.fill();
}

/** Лыжник-прыгун в полёте: наклон вперёд, лыжи «домиком» (V), палки вдоль тела. */
function drawSkiJumperFigure(ctx: CanvasRenderingContext2D): void {
  const suit = '#e53935';
  const suitDark = '#8f1424';
  const pants = '#1e293b';
  const helmet = '#ffd23f';
  const skin = '#f2c9a5';
  const ski = '#ffb300';
  const skiEdge = '#8a5a00';

  // Палки, прижатые вдоль корпуса и отведённые назад.
  drawPole(ctx, 136, 80, 194, 104, '#263244', '#ffffff');
  drawPole(ctx, 130, 92, 188, 118, '#263244', '#ffffff');

  // Лыжи «домиком»: расходятся веером от ботинок.
  drawSkiBar(ctx, 118, 150, 26, 178, ski, skiEdge, 14);
  drawSkiBar(ctx, 126, 150, 212, 168, ski, skiEdge, 14);
  ctx.strokeStyle = 'rgba(255,255,255,0.65)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(110, 156);
  ctx.lineTo(38, 178);
  ctx.moveTo(134, 156);
  ctx.lineTo(198, 169);
  ctx.stroke();

  // Ноги и ботинки.
  strokeLimb(ctx, [[118, 112], [108, 132], [112, 148]], 12, pants, 'rgba(8,12,22,0.55)');
  strokeLimb(ctx, [[124, 114], [128, 132], [128, 148]], 12, pants, 'rgba(8,12,22,0.55)');
  ctx.save();
  ctx.translate(112, 152);
  ctx.rotate(0.16);
  drawBoot(ctx, 0, 0, '#1a1f2b', 24);
  ctx.restore();
  ctx.save();
  ctx.translate(130, 152);
  ctx.rotate(-0.1);
  drawBoot(ctx, 0, 0, '#1a1f2b', 24);
  ctx.restore();

  // Корпус, наклонённый вперёд (почти параллельно земле).
  ctx.fillStyle = suit;
  ctx.strokeStyle = suitDark;
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(132, 70);
  ctx.quadraticCurveTo(146, 84, 136, 104);
  ctx.lineTo(114, 120);
  ctx.lineTo(96, 106);
  ctx.quadraticCurveTo(108, 84, 132, 70);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(114, 92);
  ctx.lineTo(128, 102);
  ctx.stroke();

  // Рука вдоль тела.
  strokeLimb(ctx, [[128, 80], [134, 94], [140, 104]], 10, suit, 'rgba(8,12,22,0.5)');
  ctx.fillStyle = '#1e2430';
  ctx.beginPath();
  ctx.arc(141, 105, 6, 0, 6.3);
  ctx.fill();

  // Голова в шлеме с очками.
  ctx.fillStyle = skin;
  ctx.beginPath();
  ctx.arc(144, 60, 13, 0, 6.3);
  ctx.fill();
  ctx.fillStyle = helmet;
  ctx.beginPath();
  ctx.arc(144, 57, 15, Math.PI * 0.8, Math.PI * 2.08);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(8,12,22,0.5)';
  ctx.lineWidth = 1.6;
  ctx.stroke();
  ctx.fillStyle = '#263244';
  roundRectPath(ctx, 142, 55, 22, 11, 5);
  ctx.fill();
  ctx.fillStyle = '#7dd3fc';
  roundRectPath(ctx, 147, 57, 16, 7, 3);
  ctx.fill();
}

function drawFigureCanvas(kind: FigureKind): HTMLCanvasElement {
  const hockeyMatch = /^hockey-(\d+)$/.exec(kind);
  const spec = figureSpec(kind);
  const scale = 2;
  const canvas = document.createElement('canvas');
  canvas.width = spec.cw * scale;
  canvas.height = spec.ch * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.scale(scale, scale);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (hockeyMatch) {
    drawHockeyPlayer(ctx, HOCKEY_PALETTES[Number(hockeyMatch[1]) % HOCKEY_PALETTES.length]);
  } else if (kind === 'skater') {
    drawSkaterFigure(ctx);
  } else if (kind === 'figureSkater') {
    drawFigureSkaterSprite(ctx);
  } else if (kind === 'ballerina') {
    drawBallerinaFigure(ctx);
  } else if (kind === 'ski-classic') {
    drawSkiClassicFigure(ctx);
  } else if (kind === 'ski-skating') {
    drawSkiSkatingFigure(ctx);
  } else if (kind === 'ski-tour') {
    drawSkiTourFigure(ctx);
  } else if (kind === 'snowshoe') {
    drawSnowshoeFigure(ctx);
  } else if (kind === 'sled') {
    drawSledFigure(ctx);
  } else if (kind === 'snowmobile') {
    drawSnowmobileFigure(ctx);
  } else if (kind.startsWith('ski-downhill-')) {
    drawSkiDownhillFigure(ctx, DOWNHILL_PALETTES[kind.slice('ski-downhill-'.length)] ?? DOWNHILL_PALETTES.blue);
  } else if (kind.startsWith('tubing-')) {
    drawTubingFigure(ctx, TUBING_PALETTES[kind.slice('tubing-'.length)] ?? TUBING_PALETTES.red);
  } else if (kind === 'freestyle') {
    drawFreestyleFigure(ctx);
  } else if (kind === 'ski-jumper') {
    drawSkiJumperFigure(ctx);
  } else {
    drawSnowmanFigure(ctx);
  }
  return canvas;
}

interface SkiPath {
  pts: Pt2[];
  cum: number[];
  segCount: number;
  closed: boolean;
  length: number;
}

const TRAIL_Y = 0.055;
const TRAIL_LINE_Y = 0.07;
const TRAIL_FOOT_Y = 0.08;

function buildSkiPath(local: Pt2[], closed: boolean): SkiPath | null {
  const pts: Pt2[] = [];
  for (const p of local) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const last = pts[pts.length - 1];
    if (last && Math.hypot(p[0] - last[0], p[1] - last[1]) < 0.3) continue;
    pts.push([p[0], p[1]]);
  }
  if (closed && pts.length >= 2) {
    const a = pts[0];
    const b = pts[pts.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.3) pts.pop();
  }
  if (pts.length < 2) return null;
  const segCount = closed ? pts.length : pts.length - 1;
  if (segCount < 1) return null;
  const cum: number[] = [0];
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    cum.push(cum[i] + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const length = cum[segCount];
  if (length < 12) return null;
  return { pts, cum, segCount, closed, length };
}

/** Точка и единичная касательная на расстоянии s от начала полилинии. */
function sampleSkiPath(path: SkiPath, s: number): [number, number, number, number] {
  const L = path.length;
  const d = path.closed ? ((s % L) + L) % L : Math.max(0, Math.min(L, s));
  const cum = path.cum;
  let lo = 0;
  let hi = path.segCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  const i = lo;
  const a = path.pts[i];
  const b = path.pts[(i + 1) % path.pts.length];
  const segLen = cum[i + 1] - cum[i];
  const t = segLen > 1e-6 ? (d - cum[i]) / segLen : 0;
  const tx = segLen > 1e-6 ? (b[0] - a[0]) / segLen : 1;
  const tz = segLen > 1e-6 ? (b[1] - a[1]) / segLen : 0;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, tx, tz];
}

/** Снежная лента вдоль полилинии; offset сдвигает ленту поперёк (для двух лыжней/колеи). */
function buildTrailRibbon(path: SkiPath, width: number, offset: number, y: number): THREE.BufferGeometry {
  const pts = path.pts;
  const n = pts.length;
  const segCount = path.segCount;
  const closed = path.closed;
  const segNx: number[] = [];
  const segNz: number[] = [];
  for (let i = 0; i < segCount; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz) || 1;
    segNx.push(-dz / len);
    segNz.push(dx / len);
  }
  const mx: number[] = [];
  const mz: number[] = [];
  for (let i = 0; i < n; i++) {
    const hasPrev = closed || i > 0;
    const hasNext = closed || i < segCount;
    const prev = (i - 1 + segCount) % segCount;
    const next = i % segCount;
    let nx = 0;
    let nz = 0;
    if (hasPrev && hasNext) {
      const px = segNx[prev];
      const pz = segNz[prev];
      const cx = segNx[next];
      const cz = segNz[next];
      const dot = px * cx + pz * cz;
      if (dot > -0.55) {
        const k = 1 / (1 + dot);
        nx = (px + cx) * k;
        nz = (pz + cz) * k;
        const ml = Math.hypot(nx, nz);
        if (ml > 3) {
          nx *= 3 / ml;
          nz *= 3 / ml;
        }
      } else {
        nx = cx;
        nz = cz;
      }
    } else if (hasNext) {
      nx = segNx[next];
      nz = segNz[next];
    } else {
      nx = segNx[prev];
      nz = segNz[prev];
    }
    mx.push(nx);
    mz.push(nz);
  }
  const pos: number[] = [];
  const idx: number[] = [];
  const offL = offset + width / 2;
  const offR = offset - width / 2;
  for (let i = 0; i < n; i++) {
    const [px, pz] = pts[i];
    pos.push(px + mx[i] * offL, y, pz + mz[i] * offL);
    pos.push(px + mx[i] * offR, y, pz + mz[i] * offR);
  }
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n;
    const a = i * 2;
    const b = j * 2;
    idx.push(a, a + 1, b, a + 1, b + 1, b);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  return geo;
}

/** Следы снегоступов: цепочка овальных отпечатков вдоль тропы. */
function buildFootprintGeometry(path: SkiPath, y: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const step = 1.5;
  const count = Math.max(1, Math.floor(path.length / step));
  const sides = 8;
  for (let k = 0; k < count; k++) {
    const s = (k + 0.5) * step;
    const [x, z, tx, tz] = sampleSkiPath(path, s);
    const nx = -tz;
    const nz = tx;
    const side = k % 2 === 0 ? 1 : -1;
    const cx = x + nx * 0.27 * side;
    const cz = z + nz * 0.27 * side;
    const base = pos.length / 3;
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      const along = Math.cos(a) * 0.3;
      const across = Math.sin(a) * 0.15;
      pos.push(cx + tx * along + nx * across, y, cz + tz * along + nz * across);
    }
    for (let j = 1; j < sides - 1; j++) idx.push(base, base + j, base + j + 1);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  return geo;
}

/** Лента вдоль участка пути [s0..s1] с высотой, заданной функцией от дуговой длины. */
function buildPathRibbonRange(
  path: SkiPath,
  s0: number,
  s1: number,
  width: number,
  offset: number,
  yFn: (s: number) => number,
): THREE.BufferGeometry {
  const span = Math.max(0.01, s1 - s0);
  const steps = Math.max(2, Math.ceil(span / 2));
  const pos: number[] = [];
  const idx: number[] = [];
  const offL = offset + width / 2;
  const offR = offset - width / 2;
  for (let i = 0; i <= steps; i++) {
    const s = s0 + (span * i) / steps;
    const [px, pz, tx, tz] = sampleSkiPath(path, s);
    const nx = -tz;
    const nz = tx;
    const y = yFn(s);
    pos.push(px + nx * offL, y, pz + nz * offL);
    pos.push(px + nx * offR, y, pz + nz * offR);
  }
  for (let i = 0; i < steps; i++) {
    const a = i * 2;
    const b = a + 2;
    idx.push(a, a + 1, b, a + 1, b + 1, b);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  return geo;
}

function modValue(a: number, n: number): number {
  return n > 0 ? ((a % n) + n) % n : 0;
}

function skiDifficultyColor(difficulty: string): number {
  switch (difficulty) {
    case 'green':
      return 0x2fa45a;
    case 'black':
      return 0x262a33;
    case 'orange':
      return 0xff9a2e;
    default:
      return 0x2f7fe0;
  }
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
  private active = false;
  private visible = true;
  private rafId: number | null = null;
  private lastRepaint = 0;
  /** Оценка периода кадров дисплея (мс), чтобы не дёргать repaint на высокогерцовых мониторах. */
  private rafFrameMs = 16.7;
  private rafLastTs = 0;
  private rafFrameCount = 0;
  private rinkAnims: Array<(time: number) => void> = [];
  private skiAnims: Array<(time: number) => void> = [];
  /** Анимации подъёмников, ледяных дорожек, снежных парков и трамплинов. */
  private extraAnims: Array<(time: number) => void> = [];
  private rinkGeometries: THREE.BufferGeometry[] = [];
  private trailGeometries: THREE.BufferGeometry[] = [];
  private frameRight = new THREE.Vector3(1, 0, 0);
  private figureMaterials = new Map<string, THREE.MeshBasicMaterial>();
  private figureTextures: THREE.CanvasTexture[] = [];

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
    this.active = true;
    map.on('resize', this.resize);
    this.syncAnimation();
  }

  onRemove(): void {
    this.active = false;
    this.stopAnimation();
    this.rinkAnims = [];
    this.skiAnims = [];
    this.extraAnims = [];
    this.map?.off('resize', this.resize);
    this.clearDynamic();
    this.root.clear();
    this.bbRoot.clear();
    for (const mat of this.figureMaterials.values()) mat.dispose();
    for (const tex of this.figureTextures) tex.dispose();
    this.figureMaterials.clear();
    this.figureTextures = [];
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
    const { items, rinks, skis, lifts, iceTrails, parks, jumps, signature } = collectXmas(data);
    const localizedSignature = signature + '|lang=' + getLang() + '|maplang=' + getMapLang();
    if (localizedSignature === this.signature) return;
    this.signature = localizedSignature;
    if (this.map) {
      const center = this.map.getCenter();
      this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    }
    this.clearDynamic();
    this.root.clear();
    this.bbRoot.clear();
    this.pickEntries = [];
    this.rinkAnims = [];
    this.skiAnims = [];
    this.extraAnims = [];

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
        title: meta.emoji + ' ' + t(meta.label),
        name: item.name,
        location: item.location,
      });
    }

    for (const rink of rinks) {
      const m = MercatorCoordinate.fromLngLat([rink.lon, rink.lat], 0);
      const unit = m.meterInMercatorCoordinateUnits();
      const group = new THREE.Group();
      group.position.set(m.x - this.origin.x, m.y - this.origin.y, 0);
      group.scale.setScalar(unit);
      group.rotation.x = Math.PI / 2;
      this.root.add(group);
      this.buildRink(group, rink);
      let radius = 12;
      let rings: LonLat[][] | undefined;
      if (rink.rings.length > 0) {
        rings = rink.rings;
        radius = 8;
        for (const ring of rink.rings) {
          for (const [lon, lat] of ring) {
            radius = Math.max(radius, distanceMeters([rink.lon, rink.lat], [lon, lat]));
          }
        }
      } else if (rink.circle) {
        radius = Math.max(rink.circle.rx, rink.circle.rz);
      }
      this.pickEntries.push({
        lon: rink.lon,
        lat: rink.lat,
        radius,
        title: t(rink.hockey ? (rink.skating ? '🏒⛸️ Хоккейная коробка и каток' : '🏒 Хоккейная коробка') : '⛸️ Каток'),
        name: rink.name,
        location: rink.location,
        rings,
      });
    }
    for (const ski of skis) this.buildSkiTrail(ski);
    for (const lift of lifts) this.buildLift(lift);
    for (const ice of iceTrails) this.buildIceTrail(ice);
    for (const park of parks) this.buildSnowPark(park);
    for (const jump of jumps) this.buildJump(jump);
    if (!this.hasAnims()) this.stopAnimation();
    else this.syncAnimation();
    this.map?.triggerRepaint();
  }

  /** Ближайший объект под курсором для подсказки. */
  pick(lon: number, lat: number): XmasPick | null {
    let best: PickEntry | null = null;
    let bestScore = 1;
    const point: LonLat = [lon, lat];
    for (const entry of this.pickEntries) {
      const d = distanceMeters(point, [entry.lon, entry.lat]);
      let score: number;
      if (entry.lines) {
        let edge = Infinity;
        for (const line of entry.lines) edge = Math.min(edge, distToLonLatLine(lon, lat, line));
        if (edge > entry.radius) continue;
        score = 0.3 + 0.65 * (edge / entry.radius);
      } else if (entry.rings) {
        const inside = entry.rings.some((ring) => pointInLonLatRing(lon, lat, ring));
        if (inside) {
          score = 0.45 * Math.min(1, d / Math.max(1, entry.radius));
        } else {
          let edge = Infinity;
          for (const ring of entry.rings) edge = Math.min(edge, distToLonLatRing(lon, lat, ring));
          if (edge > 8) continue;
          score = 0.8 + 0.15 * Math.min(1, edge / 8);
        }
      } else {
        if (d > entry.radius) continue;
        score = d / entry.radius;
      }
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

    // Билборды (спрайты-карточки, ореолы и фигурки) сами поворачиваются к камере:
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
    this.frameRight.copy(right);

    // Анимация фигурок, кабинок и прыгунов — чистая функция времени.
    if (this.hasAnims()) {
      const time = performance.now() / 1000;
      for (const update of this.rinkAnims) update(time);
      for (const update of this.skiAnims) update(time);
      for (const update of this.extraAnims) update(time);
    }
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
    for (const geo of this.rinkGeometries) geo.dispose();
    for (const geo of this.trailGeometries) geo.dispose();
    this.dynamicTextures = [];
    this.dynamicMaterials = [];
    this.rinkGeometries = [];
    this.trailGeometries = [];
  }

  /** Кнопка 🎄: скрытый слой не рендерится и не крутит анимацию. */
  setVisible(on: boolean): void {
    if (this.visible === on) return;
    this.visible = on;
    this.syncAnimation();
    if (on) this.map?.triggerRepaint();
  }

  private hasAnims(): boolean {
    return this.rinkAnims.length > 0 || this.skiAnims.length > 0 || this.extraAnims.length > 0;
  }

  private syncAnimation(): void {
    const need = this.active && this.visible && this.hasAnims();
    if (need && this.rafId === null) {
      this.lastRepaint = 0;
      this.rafLastTs = 0;
      this.rafFrameCount = 0;
      const tick = (ts: number): void => {
        if (!this.active || !this.visible || !this.hasAnims()) {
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
        // Кратно кадрам дисплея (~60 fps): на 239 Гц это ровно каждый 4-й кадр.
        const every = Math.max(1, Math.round((1000 / 60) / this.rafFrameMs));
        this.rafFrameCount++;
        if (this.rafFrameCount >= every) {
          this.rafFrameCount = 0;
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
      this.figureTextures.push(tex);
      this.figureMaterials.set(kind, mat);
    }
    return mat;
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

  private buildSkiTrail(ski: SkiItem): void {
    const first = ski.paths[0]?.[0];
    if (!first) return;
    const originLon = first[0];
    const originLat = first[1];
    const kx = 111320 * Math.cos((originLat * Math.PI) / 180);
    const ky = 110540;
    const m = MercatorCoordinate.fromLngLat([originLon, originLat], 0);
    const unit = m.meterInMercatorCoordinateUnits();
    const group = new THREE.Group();
    group.position.set(m.x - this.origin.x, m.y - this.origin.y, 0);
    group.scale.setScalar(unit);
    group.rotation.x = Math.PI / 2;
    this.root.add(group);

    const built: SkiPath[] = [];
    for (const raw of ski.paths) {
      const closed = raw.length >= 4 && samePoint(raw[0], raw[raw.length - 1]);
      const src = closed ? raw.slice(0, -1) : raw;
      const local: Pt2[] = src.map(([lon, lat]) => [(lon - originLon) * kx, (lat - originLat) * ky]);
      const path = buildSkiPath(local, closed);
      if (path) built.push(path);
    }
    if (built.length === 0) {
      this.root.remove(group);
      return;
    }

    const addRibbon = (path: SkiPath, width: number, offset: number, y: number, color: number, opacity: number): void => {
      const geo = buildTrailRibbon(path, width, offset, y);
      this.trailGeometries.push(geo);
      const mesh = new THREE.Mesh(geo, this.solid(color, { transparent: true, opacity, depthWrite: false }));
      mesh.renderOrder = 2;
      group.add(mesh);
    };

    const style = ski.style;
    for (const path of built) {
      if (style === 'classic') {
        addRibbon(path, 2.6, 0, TRAIL_Y, 0xdfefff, 0.6);
        addRibbon(path, 0.22, -0.42, TRAIL_LINE_Y, 0x6a99cc, 0.9);
        addRibbon(path, 0.22, 0.42, TRAIL_LINE_Y, 0x6a99cc, 0.9);
      } else if (style === 'skating') {
        addRibbon(path, 3.4, 0, TRAIL_Y, 0xe6f3ff, 0.78);
        addRibbon(path, 0.13, -1.5, TRAIL_LINE_Y, 0x93c1ec, 0.85);
        addRibbon(path, 0.13, 1.5, TRAIL_LINE_Y, 0x93c1ec, 0.85);
      } else if (style === 'both') {
        addRibbon(path, 3.8, 0, TRAIL_Y, 0xe6f3ff, 0.76);
        addRibbon(path, 0.22, -1.15, TRAIL_LINE_Y, 0x6a99cc, 0.9);
        addRibbon(path, 0.22, -0.75, TRAIL_LINE_Y, 0x6a99cc, 0.9);
        addRibbon(path, 0.13, 1.65, TRAIL_LINE_Y, 0x93c1ec, 0.85);
      } else if (style === 'downhill') {
        addRibbon(path, 4.4, 0, TRAIL_Y, 0xf2f8ff, 0.74);
        const accent = skiDifficultyColor(ski.difficulty);
        addRibbon(path, 0.22, -2.05, TRAIL_LINE_Y, accent, 0.88);
        addRibbon(path, 0.22, 2.05, TRAIL_LINE_Y, accent, 0.88);
      } else if (style === 'skitour') {
        addRibbon(path, 1.5, 0, TRAIL_Y, 0xe3f0ff, 0.5);
        addRibbon(path, 0.2, 0, TRAIL_LINE_Y, 0x8fb8df, 0.82);
      } else if (style === 'snowshoe') {
        addRibbon(path, 2.0, 0, TRAIL_Y, 0xe3f0ff, 0.46);
        const fp = buildFootprintGeometry(path, TRAIL_FOOT_Y);
        if (fp.getAttribute('position').count > 0) {
          this.trailGeometries.push(fp);
          const mesh = new THREE.Mesh(fp, this.solid(0x7fa9d6, { transparent: true, opacity: 0.88, depthWrite: false }));
          mesh.renderOrder = 3;
          group.add(mesh);
        } else {
          fp.dispose();
        }
      } else if (style === 'sled') {
        addRibbon(path, 2.3, 0, TRAIL_Y, 0xeaf4ff, 0.66);
        addRibbon(path, 0.17, -0.38, TRAIL_LINE_Y, 0x7aa7d6, 0.86);
        addRibbon(path, 0.17, 0.38, TRAIL_LINE_Y, 0x7aa7d6, 0.86);
      } else if (style === 'snowmobile') {
        addRibbon(path, 2.7, 0, TRAIL_Y, 0xe4f0fc, 0.66);
        addRibbon(path, 0.24, -0.56, TRAIL_LINE_Y, 0x77899f, 0.86);
        addRibbon(path, 0.24, 0.56, TRAIL_LINE_Y, 0x77899f, 0.86);
      } else {
        addRibbon(path, 1.9, 0, TRAIL_Y, 0xe4f1ff, 0.56);
        addRibbon(path, 0.18, 0, TRAIL_LINE_Y, 0x7fa9d6, 0.86);
      }
    }

    this.pickEntries.push({
      lon: originLon,
      lat: originLat,
      radius: 12,
      title: skiTitle(ski.style),
      name: ski.name,
      location: ski.location,
      lines: ski.paths,
    });

    group.updateMatrixWorld(true);
    const groundMatrix = group.matrixWorld.clone();
    const unitG = group.scale.x;
    const tmp = new THREE.Vector3();
    const makeFigure = (kind: FigureKind): THREE.Mesh => {
      const mesh = new THREE.Mesh(GEO.plane, this.figureMaterial(kind));
      mesh.frustumCulled = false;
      mesh.renderOrder = 8;
      this.bbRoot.add(mesh);
      return mesh;
    };
    const kindFor = (idx: number): FigureKind => {
      switch (style) {
        case 'classic':
          return 'ski-classic';
        case 'skating':
          return 'ski-skating';
        case 'both':
          return idx % 2 === 0 ? 'ski-classic' : 'ski-skating';
        case 'downhill':
          return `ski-downhill-${ski.difficulty}` as FigureKind;
        case 'skitour':
          return 'ski-tour';
        case 'snowshoe':
          return 'snowshoe';
        case 'sled':
          return 'sled';
        case 'snowmobile':
          return 'snowmobile';
        default:
          return 'ski-classic';
      }
    };
    const speedFor = (kind: FigureKind, rng: Rng): number => {
      if (kind === 'ski-classic') return style === 'classic' ? rng.range(3.2, 4.2) : rng.range(3.3, 4.1);
      if (kind === 'ski-skating') return rng.range(4.2, 5.1);
      if (String(kind).startsWith('ski-downhill-')) return rng.range(11, 14.5);
      if (kind === 'ski-tour') return rng.range(1.6, 2.2);
      if (kind === 'snowshoe') return rng.range(3.0, 3.6);
      if (kind === 'sled') return rng.range(5.5, 7.0);
      if (kind === 'snowmobile') return rng.range(12, 15);
      return rng.range(3.4, 4.4);
    };

    let totalLen = 0;
    for (const path of built) totalLen += path.length;
    let totalFigures = totalLen < 120 ? 1 : totalLen < 450 ? 2 : 3;
    if (style === 'both') totalFigures = Math.max(2, totalFigures);

    for (const path of built) {
      const share = path.length / totalLen;
      const count = Math.max(1, Math.min(totalFigures, Math.round(totalFigures * share)));
      const rngPath = makeRng((ski.seed ^ Math.imul(Math.round(path.length * 10) + 7, 0x9e3779b1)) >>> 0);
      for (let i = 0; i < count; i++) {
        const kind = kindFor(i);
        const spec = figureSpec(kind);
        const h = spec.height;
        const w = h * (spec.cw / spec.ch);
        const mesh = makeFigure(kind);
        const rng = makeRng((rngPath.next() * 4294967296) >>> 0 || 1);
        const speed = speedFor(kind, rng);
        const L = path.length;
        const isDownhill = style === 'downhill';
        const pause = isDownhill && !path.closed ? Math.min(3, (L / speed) * 0.3) : 0;
        const cycle = path.closed || isDownhill ? L + pause : 2 * L;
        const phase = ((i + 0.12 + rng.next() * 0.2) / count) * cycle;
        let lateral = 0;
        if (style === 'both') lateral = kind === 'ski-classic' ? -0.6 : 0.6;
        else if (count > 1) lateral = (i % 2 === 0 ? -0.34 : 0.34) * (isDownhill || style === 'snowmobile' ? 1.4 : 1);

        const update = (t: number): void => {
          let s: number;
          let dirSign = 1;
          const raw = t * speed + phase;
          if (path.closed) {
            s = ((raw % L) + L) % L;
          } else if (isDownhill) {
            const u = ((raw % cycle) + cycle) % cycle;
            if (u > L) {
              mesh.visible = false;
              return;
            }
            s = u;
          } else {
            const u = ((raw % (2 * L)) + (2 * L)) % (2 * L);
            if (u <= L) {
              s = u;
              dirSign = 1;
            } else {
              s = 2 * L - u;
              dirSign = -1;
            }
          }
          const [px, pz, tx, tz] = sampleSkiPath(path, s);
          const x = px - tz * lateral;
          const z = pz + tx * lateral;
          const dx = tx * dirSign;
          const dz = tz * dirSign;
          // Мир Mercator: X — восток, Y — юг; локальный Z — север, поэтому dy = -dz.
          const mirror = dx * this.frameRight.x - dz * this.frameRight.y >= 0 ? 1 : -1;
          tmp.set(x, TRAIL_FOOT_Y, z).applyMatrix4(groundMatrix);
          mesh.position.copy(tmp);
          mesh.scale.set(w * unitG * mirror, h * unitG, 1);
          mesh.visible = true;
        };
        update(0);
        this.skiAnims.push(update);
      }
    }
  }

  /** Балка-цилиндр между двумя точками локальной группы (для ферм, траверс и подвесов). */
  private beam(
    parent: THREE.Object3D,
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    radius: number,
    material: THREE.Material,
  ): THREE.Mesh {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const len = Math.hypot(dx, dy, dz) || 0.001;
    const mesh = new THREE.Mesh(GEO.cyl, material);
    mesh.position.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
    mesh.scale.set(radius, len, radius);
    mesh.quaternion.setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(dx / len, dy / len, dz / len),
    );
    parent.add(mesh);
    return mesh;
  }

  /** Опора подъёмника: простая решётчатая башня с траверсой и каретками. */
  private addPylonMesh(
    parent: THREE.Object3D,
    x: number,
    z: number,
    tx: number,
    tz: number,
    h: number,
    armHalf: number,
    steel: THREE.Material,
    dark: THREE.Material,
    snow: THREE.Material,
  ): void {
    const baseHalf = Math.max(0.42, h * 0.06);
    const topHalf = 0.2;
    const corners: Array<[number, number]> = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    for (const [sx, sz] of corners) {
      this.beam(parent, x + sx * baseHalf, 0, z + sz * baseHalf, x + sx * topHalf, h, z + sz * topHalf, 0.075, steel);
    }
    for (const f of [0.3, 0.6, 0.86]) {
      const half = baseHalf + (topHalf - baseHalf) * f;
      const y = h * f;
      for (let i = 0; i < 4; i++) {
        const c0 = corners[i];
        const c1 = corners[(i + 1) % 4];
        this.beam(parent, x + c0[0] * half, y, z + c0[1] * half, x + c1[0] * half, y, z + c1[1] * half, 0.045, dark);
      }
    }
    const px = -tz;
    const pz = tx;
    const arm = Math.max(0.45, armHalf) + 0.55;
    this.beam(parent, x - px * arm, h, z - pz * arm, x + px * arm, h, z + pz * arm, 0.13, dark);
    for (const side of [-1, 1]) {
      const sheave = new THREE.Mesh(GEO.box, dark);
      sheave.position.set(x + px * armHalf * side, h - 0.1, z + pz * armHalf * side);
      sheave.scale.set(0.5, 0.24, 0.5);
      parent.add(sheave);
    }
    const cap = new THREE.Mesh(GEO.box, snow);
    cap.position.set(x, h + 0.05, z);
    cap.scale.set(0.46, 0.12, 0.46);
    parent.add(cap);
    const lamp = new THREE.Mesh(GEO.sphere, this.solid(0xff4040));
    lamp.position.set(x, h + 0.26, z);
    lamp.scale.setScalar(0.12);
    parent.add(lamp);
  }

  /** Подъёмники (aerialway=*): опоры, трос, станции и движущиеся кресла/кабинки/бугели/траволатор. */
  private buildLift(lift: LiftItem): void {
    const first = lift.paths[0]?.[0];
    if (!first) return;
    const originLon = first[0];
    const originLat = first[1];
    const kx = 111320 * Math.cos((originLat * Math.PI) / 180);
    const ky = 110540;
    const m = MercatorCoordinate.fromLngLat([originLon, originLat], 0);
    const unit = m.meterInMercatorCoordinateUnits();
    const group = new THREE.Group();
    group.position.set(m.x - this.origin.x, m.y - this.origin.y, 0);
    group.scale.setScalar(unit);
    group.rotation.x = Math.PI / 2;
    this.root.add(group);

    const style = lift.style;
    const low = style === 'drag_lift' || style === 'platter' || style === 't-bar' || style === 'j-bar' || style === 'rope_tow';
    const steel = this.solid(0x7b8ba0);
    const steelDark = this.solid(0x46566b);
    const snowMat = this.solid(0xf2f9ff);
    const roofRed = this.solid(0xd64545);
    const roofBlue = this.solid(0x2f5d9e);
    const baseMat = this.solid(0xb8c4d2);
    const gripMat = this.solid(0x334155);
    const glassMat = this.solid(0xbfe6ff);
    const lineMat = new THREE.LineBasicMaterial({
      color: 0x263242,
      transparent: true,
      opacity: 0.92,
      toneMapped: false,
    });
    this.dynamicMaterials.push(lineMat);
    const cabinPalette = [0xd64545, 0xf2b134, 0x2f7dd1, 0x2f9e6e, 0xe56a9a];

    // Локальные координаты размеченных нод.
    const pylonLocal: Pt2[] = lift.pylons.map(([lon, lat]) => [(lon - originLon) * kx, (lat - originLat) * ky] as Pt2);
    const stationLocal: Pt2[] = lift.stations.map(([lon, lat]) => [(lon - originLon) * kx, (lat - originLat) * ky] as Pt2);

    const built: SkiPath[] = [];
    for (const raw of lift.paths) {
      const closed = raw.length >= 4 && samePoint(raw[0], raw[raw.length - 1]);
      const src = closed ? raw.slice(0, -1) : raw;
      const local: Pt2[] = src.map(([lon, lat]) => [(lon - originLon) * kx, (lat - originLat) * ky]);
      const b = buildSkiPath(local, closed);
      if (b) built.push(b);
    }
    if (built.length === 0) {
      this.root.remove(group);
      return;
    }

    group.updateMatrixWorld(true);
    const groundMatrix = group.matrixWorld.clone();
    const unitG = unit;
    const tmp = new THREE.Vector3();
    const makeBillboard = (kind: FigureKind): THREE.Mesh => {
      const mesh = new THREE.Mesh(GEO.plane, this.figureMaterial(kind));
      mesh.frustumCulled = false;
      mesh.renderOrder = 8;
      this.bbRoot.add(mesh);
      return mesh;
    };
    const placeBillboard = (mesh: THREE.Mesh, kind: FigureKind, x: number, y: number, z: number, dx: number, dz: number): void => {
      const spec = figureSpec(kind);
      const h = spec.height;
      const w = h * (spec.cw / spec.ch);
      const footFrac = (spec.ch - spec.foot) / spec.ch;
      const mirror = dx * this.frameRight.x - dz * this.frameRight.y >= 0 ? 1 : -1;
      tmp.set(x, y + h * (0.5 - footFrac), z).applyMatrix4(groundMatrix);
      mesh.position.copy(tmp);
      mesh.scale.set(w * unitG * mirror, h * unitG, 1);
      mesh.visible = true;
    };

    // --- Модели движущихся объектов ---
    const makeChair = (colorIdx: number): THREE.Group => {
      const cg = new THREE.Group();
      const seatMat = this.solid(cabinPalette[colorIdx % cabinPalette.length]);
      const rod = new THREE.Mesh(GEO.box, gripMat);
      rod.position.set(0, -1.3, 0);
      rod.scale.set(0.1, 2.6, 0.1);
      cg.add(rod);
      const grip = new THREE.Mesh(GEO.box, gripMat);
      grip.position.set(0, -0.05, 0);
      grip.scale.set(0.42, 0.16, 0.22);
      cg.add(grip);
      const seatY = -2.68;
      const seat = new THREE.Mesh(GEO.box, seatMat);
      seat.position.set(0, seatY, 0.16);
      seat.scale.set(1.9, 0.14, 0.62);
      cg.add(seat);
      const back = new THREE.Mesh(GEO.box, seatMat);
      back.position.set(0, seatY + 0.44, -0.14);
      back.scale.set(1.9, 0.62, 0.12);
      cg.add(back);
      for (const sx of [-0.93, 0.93]) {
        const arm = new THREE.Mesh(GEO.box, gripMat);
        arm.position.set(sx, seatY + 0.12, 0.02);
        arm.scale.set(0.08, 0.32, 0.82);
        cg.add(arm);
      }
      const foot = new THREE.Mesh(GEO.box, gripMat);
      foot.position.set(0, seatY - 0.4, 0.42);
      foot.scale.set(1.5, 0.08, 0.08);
      cg.add(foot);
      return cg;
    };

    const makeCabin = (colorIdx: number, scale: number): THREE.Group => {
      const cg = new THREE.Group();
      const bodyMat = this.solid(cabinPalette[colorIdx % cabinPalette.length]);
      const rod = new THREE.Mesh(GEO.box, gripMat);
      rod.position.set(0, -0.45, 0);
      rod.scale.set(0.12, 0.9, 0.12);
      cg.add(rod);
      const grip = new THREE.Mesh(GEO.box, gripMat);
      grip.position.set(0, -0.05, 0);
      grip.scale.set(0.5, 0.2, 0.26);
      cg.add(grip);
      const w = 1.7 * scale;
      const h = 1.9 * scale;
      const d = 1.7 * scale;
      const top = -0.9;
      const body = new THREE.Mesh(GEO.box, bodyMat);
      body.position.set(0, top - h / 2, 0);
      body.scale.set(w, h, d);
      cg.add(body);
      const win = new THREE.Mesh(GEO.box, glassMat);
      win.position.set(0, top - h / 2, 0);
      win.scale.set(w + 0.05, 0.62 * scale, d + 0.05);
      cg.add(win);
      const roof = new THREE.Mesh(GEO.box, bodyMat);
      roof.position.set(0, top + 0.08 * scale, 0);
      roof.scale.set(w + 0.16, 0.18 * scale, d + 0.16);
      cg.add(roof);
      const snowCap = new THREE.Mesh(GEO.box, snowMat);
      snowCap.position.set(0, top + 0.22 * scale, 0);
      snowCap.scale.set(w * 0.9, 0.12 * scale, d * 0.9);
      cg.add(snowCap);
      return cg;
    };

    const makeGoods = (colorIdx: number): THREE.Group => {
      const cg = new THREE.Group();
      const rod = new THREE.Mesh(GEO.box, gripMat);
      rod.position.set(0, -0.55, 0);
      rod.scale.set(0.09, 1.1, 0.09);
      cg.add(rod);
      const load = new THREE.Mesh(GEO.box, this.solid(colorIdx % 2 === 0 ? 0xb5651d : 0x5d7a99));
      load.position.set(0, -1.5, 0);
      load.scale.set(0.85, 0.8, 0.85);
      cg.add(load);
      const lid = new THREE.Mesh(GEO.box, snowMat);
      lid.position.set(0, -1.06, 0);
      lid.scale.set(0.92, 0.14, 0.92);
      cg.add(lid);
      return cg;
    };

    const buildPath = (path: SkiPath, closed: boolean, pSeed: number): void => {
      const L = path.length;
      const rng = makeRng(pSeed || 1);
      const isCarpet = style === 'magic_carpet';
      const highLift = !low;
      const stationCableH = highLift ? 4.6 : 2.55;
      const pylonMin = highLift ? 7.0 : 3.8;
      const pylonRange = highLift ? 2.5 : 1.3;
      const pathAnims: Array<(time: number) => void> = [];

      let cableAt: (sRaw: number, dir: 1 | -1) => [number, number, number, number, number] = () => [0, 0, 0, 1, 0];
      let branches: Array<{ offset: number; dir: 1 | -1 }> = [];

      if (!isCarpet) {
        const projectToPath = (lx: number, lz: number): { s: number; dist: number } => {
          let best = Infinity;
          let bestS = 0;
          for (let i = 0; i < path.segCount; i++) {
            const a = path.pts[i];
            const b = path.pts[(i + 1) % path.pts.length];
            const dx = b[0] - a[0];
            const dz = b[1] - a[1];
            const len2 = dx * dx + dz * dz;
            if (len2 < 1e-9) continue;
            let t = ((lx - a[0]) * dx + (lz - a[1]) * dz) / len2;
            t = Math.max(0, Math.min(1, t));
            const px = a[0] + dx * t;
            const pz = a[1] + dz * t;
            const d = Math.hypot(lx - px, lz - pz);
            if (d < best) {
              best = d;
              bestS = path.cum[i] + Math.sqrt(len2) * t;
            }
          }
          return { s: bestS, dist: best };
        };

        type Support = { s: number; x: number; z: number; tx: number; tz: number; station: boolean; height: number };
        const supports: Support[] = [];
        const addSupport = (sRaw: number, station: boolean): void => {
          const s = closed ? modValue(sRaw, L) : Math.max(0, Math.min(L, sRaw));
          const near = supports.some((sp) => (closed ? Math.min(Math.abs(sp.s - s), L - Math.abs(sp.s - s)) : Math.abs(sp.s - s)) < 5);
          if (near) return;
          const [x, z, tx, tz] = sampleSkiPath(path, s);
          supports.push({ s, x, z, tx, tz, station, height: station ? stationCableH : pylonMin + rng.next() * pylonRange });
        };

        // Концы линии — станции; сюда же попадают размеченные станции/пилоны.
        addSupport(0, true);
        if (!closed) addSupport(L, true);
        const anchors: Array<{ s: number; station: boolean }> = [];
        for (const [lx, lz] of stationLocal) {
          const p = projectToPath(lx, lz);
          if (p.dist <= 70) anchors.push({ s: p.s, station: true });
        }
        for (const [lx, lz] of pylonLocal) {
          const p = projectToPath(lx, lz);
          if (p.dist <= 35) anchors.push({ s: p.s, station: false });
        }
        anchors.sort((a, b) => a.s - b.s);
        for (const a of anchors) addSupport(a.s, a.station);
        supports.sort((a, b) => a.s - b.s);

        // Автопилоны: шаг ~70–115 м между существующими опорами/станциями.
        const generated: Support[] = [];
        const gaps: Array<[number, number]> = [];
        for (let i = 0; i < supports.length; i++) {
          if (i + 1 < supports.length) gaps.push([supports[i].s, supports[i + 1].s]);
          else if (closed) gaps.push([supports[i].s, supports[i].s + (L - supports[i].s)]);
        }
        for (const [s0, s1] of gaps) {
          const gap = s1 - s0;
          if (gap <= 125) continue;
          const n = Math.ceil(gap / 100);
          for (let k = 1; k < n; k++) {
            const s = closed ? modValue(s0 + (gap * k) / n, L) : s0 + (gap * k) / n;
            if (supports.some((sp) => Math.min(Math.abs(sp.s - s), closed ? L - Math.abs(sp.s - s) : Infinity) < 12)) continue;
            const [x, z, tx, tz] = sampleSkiPath(path, s);
            generated.push({ s, x, z, tx, tz, station: false, height: pylonMin + rng.next() * pylonRange });
          }
        }
        for (const g of generated) supports.push(g);
        supports.sort((a, b) => a.s - b.s);

        const spans: Array<{ a: Support; b: Support; gap: number }> = [];
        for (let i = 0; i < supports.length; i++) {
          if (i + 1 < supports.length) {
            spans.push({ a: supports[i], b: supports[i + 1], gap: supports[i + 1].s - supports[i].s });
          } else if (closed) {
            spans.push({ a: supports[i], b: supports[0], gap: L - supports[i].s });
          }
        }
        const spanSag = (a: Support, b: Support, gap: number): number =>
          Math.max(0.3, Math.min(0.06 * gap, 0.28 * Math.min(a.height, b.height)));

        branches = closed
          ? [{ offset: 0, dir: 1 }]
          : !low
            ? [{ offset: 0.9, dir: 1 }, { offset: -0.9, dir: -1 }]
            : [{ offset: 0.55, dir: 1 }, { offset: -0.55, dir: -1 }];

        // Трос: провисающие параболы между опорами.
        for (const br of branches) {
          const pts: number[] = [];
          for (const sp of spans) {
            const sag = spanSag(sp.a, sp.b, sp.gap);
            const steps = Math.max(6, Math.ceil(sp.gap / 10));
            for (let i = 0; i <= steps; i++) {
              if (pts.length > 0 && i === 0) continue;
              const u = i / steps;
              const [px, pz, tx, tz] = sampleSkiPath(path, sp.a.s + sp.gap * u);
              const y = sp.a.height + (sp.b.height - sp.a.height) * u - sag * 4 * u * (1 - u);
              pts.push(px - tz * br.offset, y, pz + tx * br.offset);
            }
          }
          if (pts.length >= 6) {
            const geo = new THREE.BufferGeometry();
            geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
            this.trailGeometries.push(geo);
            const line = new THREE.Line(geo, lineMat);
            line.frustumCulled = false;
            group.add(line);
          }
        }

        cableAt = (sRaw: number, dir: 1 | -1): [number, number, number, number, number] => {
          const s = closed ? modValue(sRaw, L) : Math.max(0, Math.min(L, sRaw));
          let sp = spans[spans.length - 1];
          for (const cand of spans) {
            if (s >= cand.a.s - 1e-6 && s <= cand.a.s + cand.gap + 1e-6) {
              sp = cand;
              break;
            }
          }
          const u = sp.gap > 1e-6 ? Math.max(0, Math.min(1, (s - sp.a.s) / sp.gap)) : 0;
          const sag = spanSag(sp.a, sp.b, sp.gap);
          const [px, pz, tx, tz] = sampleSkiPath(path, sp.a.s + sp.gap * u);
          const y = sp.a.height + (sp.b.height - sp.a.height) * u - sag * 4 * u * (1 - u);
          return [px, pz, y, tx * dir, tz * dir];
        };

        // Опоры и станционные навесы.
        const armHalf = closed ? 0.3 : Math.abs(branches[0].offset);
        for (const sp of supports) {
          if (sp.station) {
            const sg = new THREE.Group();
            sg.position.set(sp.x, 0, sp.z);
            sg.rotation.y = Math.atan2(-sp.tz, sp.tx);
            group.add(sg);
            const plat = new THREE.Mesh(GEO.box, baseMat);
            plat.position.y = 0.22;
            plat.scale.set(6.0, 0.44, 4.0);
            sg.add(plat);
            const snowPlat = new THREE.Mesh(GEO.box, snowMat);
            snowPlat.position.y = 0.48;
            snowPlat.scale.set(6.2, 0.1, 4.2);
            sg.add(snowPlat);
            const roofY = sp.height + 0.4;
            for (const sx of [-2.6, 2.6]) {
              for (const sz of [-1.75, 1.75]) {
                const post = new THREE.Mesh(GEO.box, steelDark);
                post.position.set(sx, 0.5 + (roofY - 0.5) / 2, sz);
                post.scale.set(0.22, roofY - 0.5, 0.22);
                sg.add(post);
              }
            }
            const roof = new THREE.Mesh(GEO.box, pSeed % 2 === 0 ? roofRed : roofBlue);
            roof.position.y = roofY + 0.1;
            roof.scale.set(6.8, 0.3, 4.8);
            sg.add(roof);
            const snowRoof = new THREE.Mesh(GEO.box, snowMat);
            snowRoof.position.y = roofY + 0.33;
            snowRoof.scale.set(6.6, 0.16, 4.6);
            sg.add(snowRoof);
            const cross = new THREE.Mesh(GEO.box, steelDark);
            cross.position.y = sp.height;
            cross.scale.set(0.32, 0.32, armHalf * 2 + 0.7);
            sg.add(cross);
          } else {
            this.addPylonMesh(group, sp.x, sp.z, sp.tx, sp.tz, sp.height, armHalf, steel, steelDark, snowMat);
          }
        }
      }

      // --- Движущиеся объекты ---
      if (isCarpet) {
        const beltMat = this.solid(0x2b3442);
        const railMat = this.solid(0xffc233);
        const belt = buildPathRibbonRange(path, 0, L, 1.5, 0, () => 0.12);
        this.trailGeometries.push(belt);
        const beltMesh = new THREE.Mesh(belt, beltMat);
        beltMesh.renderOrder = 3;
        group.add(beltMesh);
        for (const side of [-1, 1]) {
          const rail = buildPathRibbonRange(path, 0, L, 0.16, side * 0.86, () => 0.78);
          this.trailGeometries.push(rail);
          const railMesh = new THREE.Mesh(rail, railMat);
          railMesh.renderOrder = 4;
          group.add(railMesh);
        }
        const postCount = Math.max(2, Math.ceil(L / 7));
        for (let i = 0; i <= postCount; i++) {
          const s = closed ? modValue((i / postCount) * L, L) : (i / postCount) * L;
          const [px, pz, tx, tz] = sampleSkiPath(path, s);
          const nx = -tz;
          const nz = tx;
          for (const side of [-1, 1]) {
            this.beam(
              group,
              px + nx * side * 0.86, 0.1, pz + nz * side * 0.86,
              px + nx * side * 0.86, 0.84, pz + nz * side * 0.86,
              0.045, railMat,
            );
          }
        }
        const stripeMat = this.solid(0x8ea3bd);
        const stepSpacing = 3.0;
        const stepCount = Math.max(2, Math.floor(L / stepSpacing));
        const stepSpeed = 1.5;
        const steps: THREE.Mesh[] = [];
        for (let i = 0; i < stepCount; i++) {
          const st = new THREE.Mesh(GEO.box, stripeMat);
          st.scale.set(0.24, 0.05, 1.2);
          st.renderOrder = 4;
          group.add(st);
          steps.push(st);
        }
        const people: Array<{ mesh: THREE.Mesh; kind: FigureKind; phase: number; off: number }> = [];
        const pCount = Math.min(3, Math.max(1, Math.round(L / 24)));
        for (let i = 0; i < pCount; i++) {
          const kind: FigureKind = i % 2 === 0 ? 'ski-classic' : 'ski-skating';
          people.push({
            mesh: makeBillboard(kind),
            kind,
            phase: (i / pCount) * L + rng.next() * 3,
            off: i % 2 === 0 ? -0.28 : 0.28,
          });
        }
        pathAnims.push((t) => {
          for (let i = 0; i < stepCount; i++) {
            const s = modValue((i / stepCount) * L + stepSpeed * t, L);
            const [px, pz, tx, tz] = sampleSkiPath(path, closed ? s : Math.min(L, s));
            const st = steps[i];
            st.position.set(px, 0.155, pz);
            st.rotation.y = Math.atan2(-tz, tx);
            st.visible = true;
          }
          for (const p of people) {
            const s = modValue(p.phase + stepSpeed * t, L);
            const [px, pz, tx, tz] = sampleSkiPath(path, closed ? s : Math.min(L, s));
            const nx = -tz;
            const nz = tx;
            placeBillboard(p.mesh, p.kind, px + nx * p.off, 0.18, pz + nz * p.off, tx, tz);
          }
        });
      } else if (style === 'drag_lift' || style === 'platter' || style === 't-bar' || style === 'j-bar' || style === 'rope_tow') {
        const spacing = style === 'rope_tow' ? 10 : style === 't-bar' ? 15 : 12;
        const speed = style === 'rope_tow' ? 2.3 : 3.0 + rng.next() * 0.5;
        const hangerLen = style === 'rope_tow' ? 1.0 : 2.0;
        const makeHanger = (): THREE.Group => {
          const hg = new THREE.Group();
          const grip = new THREE.Mesh(GEO.box, gripMat);
          grip.position.set(0, -0.04, 0);
          grip.scale.set(0.32, 0.14, 0.18);
          hg.add(grip);
          const rod = new THREE.Mesh(GEO.cyl, steelDark);
          rod.position.set(0, -hangerLen / 2, 0);
          rod.scale.set(0.045, hangerLen, 0.045);
          hg.add(rod);
          if (style === 'platter') {
            const disc = new THREE.Mesh(GEO.cyl, this.solid(0xd62839));
            disc.position.set(0, -hangerLen, 0);
            disc.scale.set(0.34, 0.12, 0.34);
            hg.add(disc);
          } else if (style === 'j-bar') {
            const bar = new THREE.Mesh(GEO.box, this.solid(0xd62839));
            bar.position.set(0, -hangerLen - 0.3, 0.3);
            bar.rotation.x = 0.7;
            bar.scale.set(0.08, 1.1, 0.12);
            hg.add(bar);
          } else {
            const barW = style === 'rope_tow' ? 0.62 : 1.35;
            const bar = new THREE.Mesh(GEO.box, style === 'rope_tow' ? this.solid(0xffb300) : this.solid(0x2b3442));
            bar.position.set(0, -hangerLen, 0);
            bar.scale.set(barW, 0.09, 0.09);
            hg.add(bar);
          }
          return hg;
        };
        const upCount = Math.max(1, Math.floor(L / spacing));
        const upPhase = rng.next() * spacing;
        const carrySkier = style !== 'rope_tow';
        const upOff = branches[0].offset;
        for (let i = 0; i < upCount; i++) {
          const phase = (i / upCount) * L + upPhase;
          const hanger = makeHanger();
          group.add(hanger);
          if (carrySkier) {
            const kind: FigureKind = i % 2 === 0 ? 'ski-classic' : 'ski-skating';
            const skier = makeBillboard(kind);
            pathAnims.push((t) => {
              const s = modValue(phase + speed * t, L);
              const [px, pz, y, tx, tz] = cableAt(s, 1);
              const nx = -tz;
              const nz = tx;
              const hx = px + nx * upOff;
              const hz = pz + nz * upOff;
              hanger.position.set(hx, y, hz);
              hanger.rotation.y = Math.atan2(tx, tz);
              placeBillboard(skier, kind, hx, 0.06, hz, tx, tz);
            });
          } else {
            pathAnims.push((t) => {
              const s = modValue(phase + speed * t, L);
              const [px, pz, y, tx, tz] = cableAt(s, 1);
              const nx = -tz;
              const nz = tx;
              hanger.position.set(px + nx * upOff, y, pz + nz * upOff);
              hanger.rotation.y = Math.atan2(tx, tz);
            });
          }
        }
        if (!closed) {
          const dnCount = Math.max(1, Math.floor(L / spacing));
          const dnPhase = rng.next() * spacing;
          const dnOff = branches[1].offset;
          for (let i = 0; i < dnCount; i++) {
            const phase = (i / dnCount) * L + dnPhase;
            const hanger = makeHanger();
            group.add(hanger);
            pathAnims.push((t) => {
              const s = modValue(phase + speed * t, L);
              const [px, pz, y, tx, tz] = cableAt(s, -1);
              const nx = -tz;
              const nz = tx;
              hanger.position.set(px + nx * dnOff, y, pz + nz * dnOff);
              hanger.rotation.y = Math.atan2(tx, tz);
            });
          }
        }
      } else if (closed) {
        // Кольцевой подъёмник: кресла/кабинки едут по кругу.
        const spacing = style === 'gondola' || style === 'mixed_lift' ? 22 : style === 'cable_car' ? 40 : 18;
        const speed = style === 'cable_car' ? 4.2 : 4.0 + rng.next() * 0.6;
        const count = Math.max(2, Math.round(L / spacing));
        for (let i = 0; i < count; i++) {
          const obj = style === 'chair_lift' || (style === 'mixed_lift' && i % 2 === 0)
            ? makeChair(i)
            : style === 'goods'
              ? makeGoods(i)
              : makeCabin(i, style === 'cable_car' ? 1.4 : 1);
          group.add(obj);
          const phase = (i / count) * L + rng.next() * 2;
          pathAnims.push((t) => {
            const s = modValue(phase + speed * t, L);
            const [px, pz, y, tx, tz] = cableAt(s, 1);
            obj.position.set(px, y, pz);
            obj.rotation.y = Math.atan2(tx, tz);
          });
        }
      } else if (style === 'cable_car') {
        // Две большие кабины: одна вверх, другая вниз, с остановкой на станциях.
        const speed = 4.2;
        const travel = L / speed;
        const pause = 2.0;
        const half = travel + pause;
        const cycle = half * 2;
        branches.forEach((br, idx) => {
          const obj = makeCabin(idx, 1.45);
          group.add(obj);
          pathAnims.push((t) => {
            const tau = modValue(t, cycle);
            const forward = tau <= half;
            const tt = forward ? tau : cycle - tau;
            const u = Math.max(0, Math.min(1, (tt - pause) / travel));
            const sign = forward ? 1 : -1;
            const s = br.dir === 1 ? u * L : (1 - u) * L;
            const [px, pz, y, tx, tz] = cableAt(s, 1);
            obj.position.set(px, y, pz);
            const d = br.dir === 1 ? sign : -sign;
            obj.rotation.y = Math.atan2(tx * d, tz * d);
          });
        });
      } else {
        // Кресла/гондолы на двух ветвях: вверх по одной, вниз по другой.
        const spacing = style === 'goods' ? 17 : style === 'mixed_lift' ? 22 : style === 'gondola' ? 22 : 18;
        const speed = style === 'gondola' || style === 'mixed_lift' ? 4.4 + rng.next() * 0.5 : 3.8 + rng.next() * 0.7;
        for (const br of branches) {
          const count = Math.max(1, Math.floor(L / spacing));
          const offsetPhase = rng.next() * spacing;
          for (let i = 0; i < count; i++) {
            const idx = i + (br.dir < 0 ? 2 : 0);
            const obj = style === 'chair_lift'
              ? makeChair(idx)
              : style === 'gondola'
                ? makeCabin(idx, 1)
                : style === 'mixed_lift'
                  ? (idx % 2 === 0 ? makeChair(idx) : makeCabin(idx, 1))
                  : makeGoods(idx);
            group.add(obj);
            const phase = (i / count) * L + offsetPhase;
            pathAnims.push((t) => {
              const s = modValue(phase + br.dir * speed * t, L);
              const [px, pz, y, tx, tz] = cableAt(s, br.dir);
              obj.position.set(px, y, pz);
              obj.rotation.y = Math.atan2(tx, tz);
            });
          }
        }
      }

      for (const update of pathAnims) this.extraAnims.push(update);
    };

    for (let i = 0; i < built.length; i++) {
      const pSeed = (lift.seed ^ Math.imul(i + 11, 0x9e3779b1)) >>> 0;
      buildPath(built[i], built[i].closed, pSeed);
    }

    this.pickEntries.push({
      lon: originLon,
      lat: originLat,
      radius: low ? 11 : 14,
      title: liftTitle(style),
      name: lift.name,
      location: lift.location,
      lines: lift.paths,
    });
  }

  /** Ледяные дорожки (piste:type=ice_skate): светлая лента льда с конькобежцами. */
  private buildIceTrail(ice: IceItem): void {
    const first = ice.paths[0]?.[0];
    if (!first) return;
    const originLon = first[0];
    const originLat = first[1];
    const kx = 111320 * Math.cos((originLat * Math.PI) / 180);
    const ky = 110540;
    const m = MercatorCoordinate.fromLngLat([originLon, originLat], 0);
    const unit = m.meterInMercatorCoordinateUnits();
    const group = new THREE.Group();
    group.position.set(m.x - this.origin.x, m.y - this.origin.y, 0);
    group.scale.setScalar(unit);
    group.rotation.x = Math.PI / 2;
    this.root.add(group);

    const built: SkiPath[] = [];
    for (const raw of ice.paths) {
      const closed = raw.length >= 4 && samePoint(raw[0], raw[raw.length - 1]);
      const src = closed ? raw.slice(0, -1) : raw;
      const local: Pt2[] = src.map(([lon, lat]) => [(lon - originLon) * kx, (lat - originLat) * ky]);
      const p = buildSkiPath(local, closed);
      if (p) built.push(p);
    }
    if (built.length === 0) {
      this.root.remove(group);
      return;
    }

    const addRibbon = (path: SkiPath, width: number, offset: number, y: number, color: number, opacity: number): void => {
      const geo = buildTrailRibbon(path, width, offset, y);
      this.trailGeometries.push(geo);
      const mesh = new THREE.Mesh(geo, this.solid(color, { transparent: true, opacity, depthWrite: false }));
      mesh.renderOrder = 2;
      group.add(mesh);
    };
    for (const path of built) {
      addRibbon(path, 3.2, 0, 0.05, 0xcfeafc, 0.55);
      addRibbon(path, 2.7, 0, 0.062, 0xdff4ff, 0.72);
      addRibbon(path, 0.16, -1.52, 0.075, 0xffffff, 0.92);
      addRibbon(path, 0.16, 1.52, 0.075, 0xffffff, 0.92);
      // Следы коньков.
      addRibbon(path, 0.08, -0.55, 0.08, 0xffffff, 0.5);
      addRibbon(path, 0.07, 0.45, 0.08, 0xa9d8f5, 0.6);
    }

    this.pickEntries.push({
      lon: originLon,
      lat: originLat,
      radius: 10,
      title: t('⛸️ Ледяная дорожка'),
      name: ice.name,
      location: ice.location,
      lines: ice.paths,
    });

    group.updateMatrixWorld(true);
    const groundMatrix = group.matrixWorld.clone();
    const unitG = unit;
    const tmp = new THREE.Vector3();
    const kinds: FigureKind[] = ['skater', 'figureSkater', 'ballerina'];
    let totalLen = 0;
    for (const p of built) totalLen += p.length;
    const totalFigures = totalLen < 90 ? 1 : totalLen < 230 ? 2 : 3;
    let figIndex = 0;
    for (let pi = 0; pi < built.length; pi++) {
      const path = built[pi];
      const share = path.length / totalLen;
      const count = Math.max(1, Math.min(3, Math.round(totalFigures * share)));
      const rngPath = makeRng((ice.seed ^ Math.imul(pi + 3, 0x9e3779b1)) >>> 0);
      for (let i = 0; i < count; i++, figIndex++) {
        const kind = kinds[(figIndex + ice.seed) % kinds.length];
        const spec = figureSpec(kind);
        const h = spec.height;
        const w = h * (spec.cw / spec.ch);
        const footFrac = (spec.ch - spec.foot) / spec.ch;
        const mesh = new THREE.Mesh(GEO.plane, this.figureMaterial(kind));
        mesh.frustumCulled = false;
        mesh.renderOrder = 8;
        this.bbRoot.add(mesh);
        const rng = makeRng((rngPath.next() * 4294967296) >>> 0 || 1);
        const speed = 3.2 + rng.next() * 2.4;
        const L = path.length;
        const closed = path.closed;
        const cycle = closed ? L : 2 * L;
        const phase = ((i + 0.15 + rng.next() * 0.2) / count) * cycle;
        const lateral = count > 1 ? (i % 2 === 0 ? -0.55 : 0.55) : 0;
        const update = (t: number): void => {
          let s: number;
          let dirSign = 1;
          const raw = t * speed + phase;
          if (closed) {
            s = modValue(raw, L);
          } else {
            const u = modValue(raw, 2 * L);
            if (u <= L) {
              s = u;
              dirSign = 1;
            } else {
              s = 2 * L - u;
              dirSign = -1;
            }
          }
          const [px, pz, tx, tz] = sampleSkiPath(path, s);
          const x = px - tz * lateral;
          const z = pz + tx * lateral;
          const dx = tx * dirSign;
          const dz = tz * dirSign;
          const mirror = dx * this.frameRight.x - dz * this.frameRight.y >= 0 ? 1 : -1;
          tmp.set(x, ICE_Y + h * (0.5 - footFrac), z).applyMatrix4(groundMatrix);
          mesh.position.copy(tmp);
          mesh.scale.set(w * unitG * mirror, h * unitG, 1);
          mesh.visible = true;
        };
        update(0);
        this.extraAnims.push(update);
      }
    }
  }

  /** Снежные парки, детские горки и ватрушки (piste:type=snow_park|playground|tubing). */
  private buildSnowPark(park: ParkItem): void {
    const first = park.paths[0]?.[0];
    if (!first) return;
    const originLon = first[0];
    const originLat = first[1];
    const kx = 111320 * Math.cos((originLat * Math.PI) / 180);
    const ky = 110540;
    const m = MercatorCoordinate.fromLngLat([originLon, originLat], 0);
    const unit = m.meterInMercatorCoordinateUnits();
    const group = new THREE.Group();
    group.position.set(m.x - this.origin.x, m.y - this.origin.y, 0);
    group.scale.setScalar(unit);
    group.rotation.x = Math.PI / 2;
    this.root.add(group);

    const built: SkiPath[] = [];
    for (const raw of park.paths) {
      const closed = raw.length >= 4 && samePoint(raw[0], raw[raw.length - 1]);
      const src = closed ? raw.slice(0, -1) : raw;
      const local: Pt2[] = src.map(([lon, lat]) => [(lon - originLon) * kx, (lat - originLat) * ky]);
      const p = buildSkiPath(local, closed);
      if (p) built.push(p);
    }
    if (built.length === 0) {
      this.root.remove(group);
      return;
    }

    const addRibbon = (path: SkiPath, width: number, offset: number, y: number, color: number, opacity: number): void => {
      const geo = buildTrailRibbon(path, width, offset, y);
      this.trailGeometries.push(geo);
      const mesh = new THREE.Mesh(geo, this.solid(color, { transparent: true, opacity, depthWrite: false }));
      mesh.renderOrder = 2;
      group.add(mesh);
    };
    const railMats = [this.solid(0xe53935), this.solid(0x1f6feb), this.solid(0xffb300)];
    for (let pi = 0; pi < built.length; pi++) {
      const path = built[pi];
      addRibbon(path, 4.2, 0, 0.05, 0xeaf4ff, 0.6);
      addRibbon(path, 3.7, 0, 0.062, 0xf4faff, 0.8);
      addRibbon(path, 0.18, -2.0, 0.075, 0xa9d4ff, 0.88);
      addRibbon(path, 0.18, 2.0, 0.075, 0xa9d4ff, 0.88);
      if (park.style === 'snow_park') {
        // Снежные перила/фигуры для трюков вдоль трассы.
        for (let k = 0; k < 3; k++) {
          const s = path.length * (0.32 + k * 0.17);
          if (s > path.length - 2) continue;
          const [px, pz, tx, tz] = sampleSkiPath(path, s);
          const lateral = k % 2 === 0 ? -0.75 : 0.75;
          const rail = new THREE.Mesh(GEO.box, railMats[(k + park.seed) % railMats.length]);
          rail.position.set(px - tz * lateral, 0.24, pz + tx * lateral);
          rail.rotation.y = Math.atan2(-tz, tx);
          rail.scale.set(4.0, 0.24, 0.32);
          group.add(rail);
          const snowRail = new THREE.Mesh(GEO.box, this.solid(0xffffff));
          snowRail.position.set(0, 0.17, 0);
          snowRail.scale.set(1.0, 0.12, 0.9);
          rail.add(snowRail);
        }
      }
    }

    this.pickEntries.push({
      lon: originLon,
      lat: originLat,
      radius: 12,
      title: t('🛷 Ватрушки/снежный парк'),
      name: park.name,
      location: park.location,
      lines: park.paths,
    });

    group.updateMatrixWorld(true);
    const groundMatrix = group.matrixWorld.clone();
    const unitG = unit;
    const tmp = new THREE.Vector3();
    const kinds: FigureKind[] = park.style === 'snow_park'
      ? ['tubing-red', 'freestyle', 'tubing-blue']
      : park.style === 'playground'
        ? ['tubing-orange', 'sled', 'tubing-blue']
        : ['tubing-red', 'tubing-orange', 'tubing-blue'];
    let totalLen = 0;
    for (const p of built) totalLen += p.length;
    const totalFigures = totalLen < 90 ? 2 : 3;
    let figIndex = 0;
    for (let pi = 0; pi < built.length; pi++) {
      const path = built[pi];
      const share = path.length / totalLen;
      const count = Math.max(1, Math.min(3, Math.round(totalFigures * share)));
      const rngPath = makeRng((park.seed ^ Math.imul(pi + 5, 0x9e3779b1)) >>> 0);
      for (let i = 0; i < count; i++, figIndex++) {
        const kind = kinds[(figIndex + park.seed) % kinds.length];
        const spec = figureSpec(kind);
        const h = spec.height;
        const w = h * (spec.cw / spec.ch);
        const footFrac = (spec.ch - spec.foot) / spec.ch;
        const mesh = new THREE.Mesh(GEO.plane, this.figureMaterial(kind));
        mesh.frustumCulled = false;
        mesh.renderOrder = 8;
        this.bbRoot.add(mesh);
        const rng = makeRng((rngPath.next() * 4294967296) >>> 0 || 1);
        const isTuber = kind.startsWith('tubing-');
        const speed = isTuber ? 6.4 + rng.next() * 3.0 : kind === 'freestyle' ? 8.0 + rng.next() * 2.0 : 6.2 + rng.next() * 1.8;
        const hopH = kind === 'freestyle' ? 2.2 + rng.next() * 1.0 : 0;
        const L = path.length;
        const closed = path.closed;
        const pauseDist = closed ? 0 : Math.min(2.6 * speed, L * 0.4);
        const cycle = L + pauseDist;
        const phase = ((i + 0.12 + rng.next() * 0.22) / count) * cycle;
        const lateral = isTuber ? (count > 1 ? (i % 2 === 0 ? -0.7 : 0.7) : 0) : 0;
        const update = (t: number): void => {
          const raw = t * speed + phase;
          const u = modValue(raw, closed ? L : cycle);
          if (!closed && u > L) {
            mesh.visible = false;
            return;
          }
          const s = u;
          const [px, pz, tx, tz] = sampleSkiPath(path, s);
          let extraY = 0;
          if (hopH > 0) {
            const hopPhase = (s / L) * 2 + 0.15;
            const frac = hopPhase - Math.floor(hopPhase);
            extraY = hopH * Math.pow(Math.sin(Math.PI * frac), 1.25);
          }
          const x = px - tz * lateral;
          const z = pz + tx * lateral;
          const mirror = tx * this.frameRight.x - tz * this.frameRight.y >= 0 ? 1 : -1;
          tmp.set(x, 0.075 + extraY + h * (0.5 - footFrac), z).applyMatrix4(groundMatrix);
          mesh.position.copy(tmp);
          mesh.scale.set(w * unitG * mirror, h * unitG, 1);
          mesh.visible = true;
        };
        update(0);
        this.extraAnims.push(update);
      }
    }
  }

  /** Трамплины (piste:type=ski_jump / ski_jump_landing, man_made=ski_jump): башня, эстакада, склон и прыгун. */
  private buildJump(jump: JumpItem): void {
    const first = jump.paths[0]?.[0];
    if (!first) return;
    const originLon = first[0];
    const originLat = first[1];
    const kx = 111320 * Math.cos((originLat * Math.PI) / 180);
    const ky = 110540;
    const m = MercatorCoordinate.fromLngLat([originLon, originLat], 0);
    const unit = m.meterInMercatorCoordinateUnits();
    const group = new THREE.Group();
    group.position.set(m.x - this.origin.x, m.y - this.origin.y, 0);
    group.scale.setScalar(unit);
    group.rotation.x = Math.PI / 2;
    this.root.add(group);

    const built: SkiPath[] = [];
    for (const raw of jump.paths) {
      const local: Pt2[] = raw.map(([lon, lat]) => [(lon - originLon) * kx, (lat - originLat) * ky]);
      const p = buildSkiPath(local, false);
      if (p) built.push(p);
    }
    if (built.length === 0) {
      this.root.remove(group);
      return;
    }

    this.pickEntries.push({
      lon: originLon,
      lat: originLat,
      radius: 13,
      title: t('⛷️ Трамплин'),
      name: jump.name,
      location: jump.location,
      lines: jump.paths,
    });

    group.updateMatrixWorld(true);
    const groundMatrix = group.matrixWorld.clone();
    const unitG = unit;
    const tmp = new THREE.Vector3();
    const steel = this.solid(0x7b8ba0);
    const dark = this.solid(0x46566b);
    const snow = this.solid(0xf2f9ff);
    const roof = this.solid(0xd64545);
    const blue = this.solid(0x2f7dd1);
    const corners: Array<[number, number]> = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const yG = 0.07;
    const yTake = 2.2;

    for (let pi = 0; pi < built.length; pi++) {
      const path = built[pi];
      const L = path.length;
      const rng = makeRng((jump.seed ^ Math.imul(pi + 7, 0x9e3779b1)) >>> 0);
      const H = 15 + rng.next() * 6; // 15–21 м
      let takeoffS = Math.min(L * 0.32, 26);
      takeoffS = Math.max(6, takeoffS);
      if (takeoffS > L - 6) takeoffS = Math.max(3, L * 0.4);
      const [x0, z0, tx0, tz0] = sampleSkiPath(path, 0);

      // Башня в начале way: 4 наклонные ноги, связи, площадка с перилами и снегом.
      const baseHalf = 1.9;
      const topHalf = 1.05;
      for (const [sx, sz] of corners) {
        this.beam(group, x0 + sx * baseHalf, 0, z0 + sz * baseHalf, x0 + sx * topHalf, H, z0 + sz * topHalf, 0.16, steel);
      }
      for (const f of [0.28, 0.54, 0.8]) {
        const half = baseHalf + (topHalf - baseHalf) * f;
        const y = H * f;
        for (let i = 0; i < 4; i++) {
          const c0 = corners[i];
          const c1 = corners[(i + 1) % 4];
          this.beam(group, x0 + c0[0] * half, y, z0 + c0[1] * half, x0 + c1[0] * half, y, z0 + c1[1] * half, 0.07, dark);
        }
      }
      // Диагональные связи по двум сторонам.
      for (const side of [-1, 1]) {
        this.beam(group, x0 + side * baseHalf, 0, z0 - baseHalf, x0 + side * topHalf, H, z0 - topHalf, 0.06, dark);
        this.beam(group, x0 - baseHalf, 0, z0 + side * baseHalf, x0 - topHalf, H, z0 + side * topHalf, 0.06, dark);
      }
      const platform = new THREE.Mesh(GEO.box, roof);
      platform.position.set(x0, H + 0.12, z0);
      platform.scale.set(2.9, 0.28, 2.9);
      group.add(platform);
      const snowPlat = new THREE.Mesh(GEO.box, snow);
      snowPlat.position.set(x0, H + 0.32, z0);
      snowPlat.scale.set(2.7, 0.12, 2.7);
      group.add(snowPlat);
      // Домик судьи у подножия башни (сбоку от эстакады).
      const hutX = x0 + tz0 * 3.2;
      const hutZ = z0 - tx0 * 3.2;
      const hut = new THREE.Mesh(GEO.box, this.solid(0xf0d9b5));
      hut.position.set(hutX, 1.2, hutZ);
      hut.scale.set(2.4, 2.4, 2.0);
      group.add(hut);
      const hutRoof = new THREE.Mesh(GEO.box, blue);
      hutRoof.position.set(hutX, 2.6, hutZ);
      hutRoof.scale.set(2.8, 0.24, 2.4);
      group.add(hutRoof);
      const hutSnow = new THREE.Mesh(GEO.box, snow);
      hutSnow.position.set(hutX, 2.8, hutZ);
      hutSnow.scale.set(2.7, 0.14, 2.3);
      group.add(hutSnow);

      // Наклонная эстакада разгона от площадки башни к точке отрыва.
      const [xT, zT] = sampleSkiPath(path, takeoffS);
      const ax = x0 + tx0 * 0.7;
      const ay = H + 0.35;
      const az = z0 + tz0 * 0.7;
      const dx = xT - ax;
      const dy = yTake - ay;
      const dz = zT - az;
      const horiz = Math.hypot(dx, dz) || 1;
      const len = Math.hypot(horiz, dy);
      const pivot = new THREE.Group();
      pivot.position.set(ax, ay, az);
      pivot.rotation.y = Math.atan2(-dz, dx);
      group.add(pivot);
      const tilt = new THREE.Group();
      tilt.rotation.z = Math.atan2(dy, horiz);
      pivot.add(tilt);
      const ramp = new THREE.Mesh(GEO.box, snow);
      ramp.position.set(len / 2, -0.1, 0);
      ramp.scale.set(len, 0.22, 2.3);
      tilt.add(ramp);
      for (const side of [-1, 1]) {
        const rail = new THREE.Mesh(GEO.box, side < 0 ? blue : roof);
        rail.position.set(len / 2, 0.1, side * 1.2);
        rail.scale.set(len, 0.18, 0.16);
        tilt.add(rail);
      }
      // Промежуточные опоры эстакады.
      for (const f of [0.36, 0.68]) {
        const sx = ax + dx * f;
        const sz = az + dz * f;
        const sy = ay + dy * f;
        const px = -dz / horiz;
        const pz = dx / horiz;
        for (const side of [-0.8, 0.8]) {
          this.beam(group, sx + px * side, 0, sz + pz * side, sx + px * side, sy - 0.15, sz + pz * side, 0.09, steel);
        }
        this.beam(group, sx - px * 0.8, sy * 0.5, sz - pz * 0.8, sx + px * 0.8, sy * 0.5, sz + pz * 0.8, 0.06, dark);
      }

      // Склон приземления: снежная горка от точки отрыва до конца way.
      const hillY = (s: number): number => {
        const f = Math.max(0, Math.min(1, (s - takeoffS) / Math.max(1, L - takeoffS)));
        return yG + (yTake - yG) * Math.pow(1 - f, 1.6);
      };
      const base = buildPathRibbonRange(path, takeoffS, L, 6.2, 0, () => 0.05);
      this.trailGeometries.push(base);
      const baseMesh = new THREE.Mesh(base, this.solid(0xe6f2ff, { transparent: true, opacity: 0.5, depthWrite: false }));
      baseMesh.renderOrder = 2;
      group.add(baseMesh);
      const hill = buildPathRibbonRange(path, takeoffS, L, 5.2, 0, (s) => hillY(s) + 0.06);
      this.trailGeometries.push(hill);
      const hillMesh = new THREE.Mesh(hill, this.solid(0xf4faff, { transparent: true, opacity: 0.86, depthWrite: false }));
      hillMesh.renderOrder = 3;
      group.add(hillMesh);
      for (const side of [-1, 1]) {
        const edge = buildPathRibbonRange(path, takeoffS, L, 0.22, side * 2.5, (s) => hillY(s) + 0.09);
        this.trailGeometries.push(edge);
        const edgeMesh = new THREE.Mesh(edge, this.solid(0x2f7fe0, { transparent: true, opacity: 0.85, depthWrite: false }));
        edgeMesh.renderOrder = 4;
        group.add(edgeMesh);
      }

      // Лыжник-прыгун: разгон по эстакаде, полёт над склоном, приземление и торможение.
      const kind: FigureKind = 'ski-jumper';
      const spec = figureSpec(kind);
      const hFig = spec.height * 1.12;
      const wFig = hFig * (spec.cw / spec.ch);
      const footFrac = (spec.ch - spec.foot) / spec.ch;
      const jumper = new THREE.Mesh(GEO.plane, this.figureMaterial(kind));
      jumper.frustumCulled = false;
      jumper.renderOrder = 8;
      this.bbRoot.add(jumper);
      const inrunLen = Math.hypot(takeoffS * 0.9, H + 0.35 - yTake);
      const tIn = inrunLen / 9;
      const sLand = Math.min(L, takeoffS + Math.max(18, Math.min(36, (L - takeoffS) * 0.55)));
      const flightLen = Math.max(2, sLand - takeoffS);
      const tFly = Math.max(1.3, flightLen / 12);
      const tRide = Math.max(1.2, (L - sLand) / 8);
      const rest = 1.6;
      const cycle = tIn + tFly + tRide + rest;
      const phase = rng.next() * cycle;
      const update = (t: number): void => {
        const tau = modValue(t + phase, cycle);
        let s: number;
        let y: number;
        if (tau < tIn) {
          const u = tau / tIn;
          s = u * takeoffS;
          y = ay + (yTake - ay) * u + 0.3;
        } else if (tau < tIn + tFly) {
          const v = (tau - tIn) / tFly;
          s = takeoffS + flightLen * v;
          const hill = hillY(s);
          y = Math.max(hill + 1.1, hill + 5.8 * Math.sin(Math.PI * v));
        } else if (tau < tIn + tFly + tRide) {
          const w = (tau - tIn - tFly) / tRide;
          s = sLand + (L - sLand) * w;
          y = hillY(s) + 0.5;
        } else {
          jumper.visible = false;
          return;
        }
        s = Math.max(0, Math.min(L, s));
        const [px, pz, tx, tz] = sampleSkiPath(path, s);
        const mirror = tx * this.frameRight.x - tz * this.frameRight.y >= 0 ? 1 : -1;
        tmp.set(px, y + hFig * (0.5 - footFrac), pz).applyMatrix4(groundMatrix);
        jumper.position.copy(tmp);
        jumper.scale.set(wFig * unitG * mirror, hFig * unitG, 1);
        jumper.visible = true;
      };
      update(0);
      this.extraAnims.push(update);
    }
  }

  private buildRink(g: THREE.Group, rink: RinkItem): void {
    const kx = 111320 * Math.cos((rink.lat * Math.PI) / 180);
    const ky = 110540;
    const localRings: Pt2[][] = [];
    for (const ring of rink.rings) {
      const local = cleanLocalRing(
        ring.map(([lon, lat]) => [(lon - rink.lon) * kx, (lat - rink.lat) * ky] as Pt2),
      );
      if (local.length >= 3 && Math.abs(ringAreaLocal(local)) >= 1) localRings.push(local);
    }
    if (localRings.length === 0) {
      const rx = rink.circle?.rx ?? 13.5;
      const rz = rink.circle?.rz ?? 10.5;
      const pts: Pt2[] = [];
      for (let i = 0; i < 40; i++) {
        const a = (i / 40) * Math.PI * 2;
        pts.push([Math.cos(a) * rx, Math.sin(a) * rz]);
      }
      localRings.push(pts);
    }

    // Лёд и (для хоккея) борта — для каждого внешнего кольца.
    const boardTop = this.solid(0xf9fcff);
    const boardSide = this.solid(0x9fc2df);
    let mainIdx = 0;
    let mainArea = 0;
    for (let ri = 0; ri < localRings.length; ri++) {
      const ring = localRings[ri];
      const area = Math.abs(ringAreaLocal(ring));
      if (area > mainArea) {
        mainArea = area;
        mainIdx = ri;
      }
      const box = orientedBounds(ring);
      if (!box) continue;
      const alongLen = Math.max(0.5, box.maxAlong - box.minAlong);
      const acrossLen = Math.max(0.5, box.maxAcross - box.minAcross);
      const baseDim = Math.max(128, Math.min(512, Math.round(Math.max(alongLen, acrossLen) * 12)));
      // Canvas: горизонталь — длинная сторона катка, вертикаль — короткая.
      const cw = baseDim;
      const ch = Math.max(96, Math.round((baseDim * acrossLen) / alongLen));
      const tex = new THREE.CanvasTexture(drawIceCanvas(cw, ch, rink.hockey, rink.seed + ri * 7919));
      tex.colorSpace = THREE.SRGBColorSpace;
      const mat = new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        opacity: 0.93,
        depthWrite: false,
        toneMapped: false,
        side: THREE.DoubleSide,
      });
      this.dynamicTextures.push(tex);
      this.dynamicMaterials.push(mat);
      const geo = buildIceGeometry(ring, box);
      this.rinkGeometries.push(geo);
      const ice = new THREE.Mesh(geo, mat);
      ice.position.y = ICE_Y;
      ice.renderOrder = 2;
      g.add(ice);
      if (rink.hockey) addHockeyBoards(g, ring, boardTop, boardSide, this.rinkGeometries);
    }

    // Вписанный в главное кольцо овал для движения фигурок.
    const main = localRings[mainIdx];
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of main) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const hx = Math.max(0.5, (maxX - minX) / 2);
    const hz = Math.max(0.5, (maxZ - minZ) / 2);
    const cx = (minX + maxX) / 2;
    const cz = (minZ + maxZ) / 2;
    const fitMargin = rink.hockey ? 1.4 : 0.85;
    let fit = 0.28;
    for (let cand = 0.97; cand >= 0.28; cand -= 0.025) {
      let ok = true;
      for (let k = 0; k < 32; k++) {
        const a = (k / 32) * Math.PI * 2;
        const px = cx + Math.cos(a) * hx * cand;
        const pz = cz + Math.sin(a) * hz * cand;
        if (!pointInLocalRing(px, pz, main) || distToLocalRing(px, pz, main) < fitMargin) {
          ok = false;
          break;
        }
      }
      if (ok) {
        fit = cand;
        break;
      }
    }
    const ax = Math.max(0.35, hx * fit);
    const az = Math.max(0.35, hz * fit);
    const compact = rink.kind === 'node' || Math.min(hx, hz) < 6 || hx * hz < 125;

    g.updateMatrixWorld(true);
    const groundMatrix = g.matrixWorld.clone();
    const unit = g.scale.x;
    const tmp = new THREE.Vector3();
    const place = (mesh: THREE.Mesh, x: number, z: number, kind: FigureKind, sx = 1): void => {
      const spec = figureSpec(kind);
      const h = spec.height;
      const w = h * (spec.cw / spec.ch);
      const footFrac = (spec.ch - spec.foot) / spec.ch;
      tmp.set(x, ICE_Y + h * (0.5 - footFrac), z).applyMatrix4(groundMatrix);
      mesh.position.copy(tmp);
      mesh.scale.set(w * unit * sx, h * unit, 1);
    };
    const makeFigure = (kind: FigureKind): THREE.Mesh => {
      const mesh = new THREE.Mesh(GEO.plane, this.figureMaterial(kind));
      mesh.frustumCulled = false;
      mesh.renderOrder = 8;
      this.bbRoot.add(mesh);
      return mesh;
    };

    const seedPhase = (rink.seed % 6283) / 1000;
    const ph2 = ((rink.seed >>> 7) % 6283) / 1000;
    const ph3 = ((rink.seed >>> 14) % 6283) / 1000;

    // Больше льда — больше народа: ~1 фигурка на 65 м², от 4 (пятачок) до 30.
    const rngR = makeRng((rink.seed ^ 0x51ed270b) >>> 0);
    const baseCount = compact ? 4 : 6;

    if (!rink.hockey) {
      const skater = makeFigure('skater');
      const figSk = makeFigure('figureSkater');
      const ballerina = compact ? null : makeFigure('ballerina');
      const snowman = makeFigure('snowman');
      const totalPeople = Math.max(baseCount, Math.min(30, Math.round(mainArea / 65)));
      interface ExtraSkater {
        mesh: THREE.Mesh;
        kind: FigureKind;
        cx: number;
        cz: number;
        ampX: number;
        ampZ: number;
        speed: number;
        phase: number;
        dir: number;
        spin: number;
      }
      const extras: ExtraSkater[] = [];
      for (let i = 0; i < totalPeople - baseCount; i++) {
        const r = rngR.next();
        const kind: FigureKind = r < 0.5 ? 'skater' : r < 0.85 ? 'figureSkater' : 'ballerina';
        extras.push({
          mesh: makeFigure(kind),
          kind,
          cx: cx + (rngR.next() - 0.5) * ax * 0.8,
          cz: cz + (rngR.next() - 0.5) * az * 0.8,
          ampX: ax * (0.22 + rngR.next() * 0.3),
          ampZ: az * (0.22 + rngR.next() * 0.3),
          speed: kind === 'ballerina' ? 0.18 + rngR.next() * 0.16 : 0.38 + rngR.next() * 0.5,
          phase: rngR.next() * Math.PI * 2,
          dir: rngR.next() < 0.5 ? -1 : 1,
          spin: 3.4 + rngR.next() * 1.6,
        });
      }
      const spinBaseX = cx - ax * 0.16;
      const spinBaseZ = cz - az * 0.05;
      const ballBase = seedPhase + 2.2;
      const wobX = Math.min(0.18, ax * 0.05);
      const wobZ = Math.min(0.18, az * 0.05);
      const up = (t: number): void => {
        // 1. Конькобежцы: восьмёрка по льду.
        const th = t * 0.62 + seedPhase;
        place(
          skater,
          cx + ax * 0.68 * Math.sin(th),
          cz + az * 0.45 * Math.sin(2 * th),
          'skater',
          Math.cos(th) >= 0 ? 1 : -1,
        );
        // 2. Фигуристка: вращение на месте (сжатие/зеркало по косинусу).
        const x2 = spinBaseX + Math.sin(t * 0.85 + ph2) * Math.min(0.5, ax * 0.07);
        const z2 = spinBaseZ + Math.cos(t * 0.7 + ph2) * Math.min(0.4, az * 0.08);
        const spin = Math.cos(t * 4.6 + ph2);
        const spinScale = (spin >= 0 ? 1 : -1) * (0.2 + 0.8 * Math.abs(spin));
        place(figSk, x2, z2, 'figureSkater', spinScale);
        // 3. Балерина-фигуристка: медленно по дуге.
        if (ballerina) {
          const a = ballBase + 0.95 * Math.sin(t * 0.21 + ph3);
          place(
            ballerina,
            cx + ax * 0.6 * Math.cos(a),
            cz + az * 0.54 * Math.sin(a),
            'ballerina',
            Math.cos(t * 0.21 + ph3) >= 0 ? 1 : -1,
          );
        }
        // 4. Снеговик-конькобежец: маленький круг.
        const a2 = -t * 0.36 + seedPhase + 1.4;
        place(
          snowman,
          cx + ax * 0.34 * Math.cos(a2) + wobX * Math.sin(t * 3.1 + ph3),
          cz + az * 0.34 * Math.sin(a2) + wobZ * Math.cos(t * 2.7 + ph3),
          'snowman',
          1 + 0.05 * Math.sin(t * 3.4 + ph3),
        );
        // 5. Дополнительные фигурки на больших катках.
        for (const e of extras) {
          if (e.kind === 'figureSkater') {
            const sx = e.cx + Math.sin(t * 0.5 * e.dir + e.phase) * Math.min(0.5, ax * 0.07);
            const sz = e.cz + Math.cos(t * 0.43 + e.phase) * Math.min(0.4, az * 0.07);
            const spin = Math.cos(t * e.spin + e.phase);
            place(e.mesh, sx, sz, e.kind, (spin >= 0 ? 1 : -1) * (0.2 + 0.8 * Math.abs(spin)));
          } else {
            const th = t * e.speed * e.dir + e.phase;
            place(
              e.mesh,
              e.cx + e.ampX * Math.sin(th),
              e.cz + e.ampZ * Math.sin(2 * th + e.phase * 0.5),
              e.kind,
              Math.cos(th) >= 0 ? 1 : -1,
            );
          }
        }
      };
      up(performance.now() / 1000);
      this.rinkAnims.push(up);
      return;
    }

    // Хоккейная коробка: по правилам на льду по 6 игроков от команды (5 полевых + вратарь),
    // то есть не больше 12; на маленькой дворовой коробке — 6–8.
    const n = Math.max(6, Math.min(12, Math.round(mainArea / 160)));
    const rng = makeRng((rink.seed ^ 0x9e3779b9) >>> 0);
    interface Player {
      mesh: THREE.Mesh;
      kind: FigureKind;
      ampX: number;
      ampZ: number;
      w1: number;
      w2: number;
      p1: number;
      p2: number;
      mirror: number;
    }
    const players: Player[] = [];
    for (let i = 0; i < n; i++) {
      const kind = ('hockey-' + ((i + rink.seed) % 6)) as FigureKind;
      players.push({
        mesh: makeFigure(kind),
        kind,
        // На смешанном катке хоккеисты держатся ближе к центру, чтобы не мешать фигуристам в углу.
        ampX: rink.skating ? 0.34 + rng.next() * 0.12 : 0.48 + rng.next() * 0.16,
        ampZ: rink.skating ? 0.32 + rng.next() * 0.12 : 0.44 + rng.next() * 0.16,
        w1: 0.6 + rng.next() * 0.75,
        w2: 0.7 + rng.next() * 0.85,
        p1: rng.next() * Math.PI * 2,
        p2: rng.next() * Math.PI * 2,
        mirror: rng.next() < 0.5 ? -1 : 1,
      });
    }
    const playerPos = (i: number, t: number): Pt2 => {
      const p = players[i];
      return [cx + ax * p.ampX * Math.sin(p.w1 * t + p.p1), cz + az * p.ampZ * Math.sin(p.w2 * t + p.p2)];
    };
    // Если у катка указано и катание (sport=ice_hockey;ice_skating) — фигуристы
    // катаются отдельной кучкой сбоку/в углу, подальше от хоккеистов в центре.
    interface RinkCrowd {
      mesh: THREE.Mesh;
      kind: FigureKind;
      ox: number;
      oz: number;
      amp: number;
      speed: number;
      phase: number;
      dir: number;
      spin: number;
    }
    const figureCrowd: RinkCrowd[] = [];
    let crowdX = cx;
    let crowdZ = cz;
    if (rink.hockey && rink.skating) {
      const crowdRng = makeRng((rink.seed ^ 0x6c8e9cf5) >>> 0);
      const corner = ((rink.seed % 4) * Math.PI / 2) + 0.45;
      crowdX = cx + ax * 0.78 * Math.cos(corner);
      crowdZ = cz + az * 0.78 * Math.sin(corner);
      const crowdCount = compact ? 2 : 4;
      for (let i = 0; i < crowdCount; i++) {
        const kind: FigureKind = i % 3 === 0 ? 'figureSkater' : i % 3 === 1 ? 'ballerina' : 'skater';
        figureCrowd.push({
          mesh: makeFigure(kind),
          kind,
          ox: (crowdRng.next() - 0.5) * ax * 0.09,
          oz: (crowdRng.next() - 0.5) * az * 0.09,
          amp: 0.03 + crowdRng.next() * 0.035,
          speed: 0.55 + crowdRng.next() * 0.5,
          phase: crowdRng.next() * Math.PI * 2,
          dir: crowdRng.next() < 0.5 ? -1 : 1,
          spin: 3.0 + crowdRng.next() * 1.5,
        });
      }
    }
    const puck = new THREE.Mesh(GEO.disc, this.solid(0x14161c));
    puck.scale.set(0.36, 1, 0.36);
    puck.renderOrder = 4;
    g.add(puck);
    const passPeriod = 1.0 + ((rink.seed >>> 5) % 37) / 100;
    const passDur = 0.34;
    const holderOffset = 1 + ((rink.seed >>> 11) % Math.max(1, n - 1));
    const up = (t: number): void => {
      for (let i = 0; i < n; i++) {
        const p = players[i];
        const x = cx + ax * p.ampX * Math.sin(p.w1 * t + p.p1);
        const z = cz + az * p.ampZ * Math.sin(p.w2 * t + p.p2);
        const stride = 1 + 0.035 * Math.sin(t * 5.2 + p.p1);
        place(p.mesh, x, z, p.kind, p.mirror * stride);
      }
      // Шайба: держится у клюшки игрока, затем быстро передаётся следующему.
      const step = Math.floor(t / passPeriod);
      const u = t - step * passPeriod;
      const holder = ((step % n) + n) % n;
      const next = (holder + holderOffset) % n;
      const from = playerPos(holder, t);
      let px: number;
      let pz: number;
      if (u < passDur) {
        const to = playerPos(next, t);
        const f = u / passDur;
        const e = f * f * (3 - 2 * f);
        px = from[0] + (to[0] - from[0]) * e;
        pz = from[1] + (to[1] - from[1]) * e;
      } else {
        const env = Math.sin(Math.PI * Math.min(1, (u - passDur) / (passPeriod - passDur)));
        const a = t * 2.6 + holder * 2.1;
        px = from[0] + Math.cos(a) * 0.85 * env;
        pz = from[1] + Math.sin(a) * 0.85 * env;
      }
      const nx = (px - cx) / ax;
      const nz = (pz - cz) / az;
      const rr = Math.hypot(nx, nz);
      if (rr > 0.93) {
        px = cx + (px - cx) * (0.93 / rr);
        pz = cz + (pz - cz) * (0.93 / rr);
      }
      puck.position.set(px, ICE_Y + 0.02, pz);
      // Фигуристы отдельной кучкой в стороне от хоккейной игры.
      for (const f of figureCrowd) {
        const a = t * f.speed * f.dir + f.phase;
        const fx = crowdX + f.ox + Math.cos(a) * ax * f.amp;
        const fz = crowdZ + f.oz + Math.sin(a) * az * f.amp;
        if (f.kind === 'figureSkater') {
          const spin = Math.cos(t * f.spin + f.phase);
          place(f.mesh, fx, fz, f.kind, (spin >= 0 ? 1 : -1) * (0.2 + 0.8 * Math.abs(spin)));
        } else {
          place(f.mesh, fx, fz, f.kind, Math.cos(a) >= 0 ? 1 : -1);
        }
      }
    };
    up(performance.now() / 1000);
    this.rinkAnims.push(up);
  }
}

