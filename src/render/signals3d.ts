import type { Feature, FeatureCollection } from 'geojson';
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl';
import type { OsmData, OsmNode } from '../osm/types';
import { ROAD_CLASSES } from './layers';
import { roadProfileForWay } from '../roadStyle';

/**
 * Дорожная инфраструктура из OSM: светофоры (highway=traffic_signals,
 * пешеходные переходы со светофором), знаки «Уступите дорогу» / STOP и
 * железнодорожные/трамвайные светофоры (railway=signal) с белыми стоп-линиями.
 * Светофоры и знаки — плоские canvas-иконки в symbol-слое MapLibre (всегда
 * развёрнуты к экрану), стоп-линии — плоские полигоны на земле.
 * Геометрия пересобирается только при смене данных (по сигнатуре).
 */

const ORIGIN: [number, number] = [49.105, 55.774];
const MAX_FIXTURES = 1500;
/** Радиус поиска ближайшего подходящего way от ноды, м. */
const SEARCH_RADIUS = 18;
/** Пешеходный светофор ближе этого расстояния к автомобильному не рисуется, м. */
const PEDESTRIAN_DEDUP_RADIUS = 18;
/** Однотипные светофоры ближе этого расстояния считаются точным дублем, м. */
const DUPLICATE_RADIUS = 2.5;
/** Две дороги ближе этого расстояния с разными направлениями — перекрёсток. */
const JUNCTION_DIST = 2.5;
/** Смещение столба светофора от края проезжей части, м. */
const EDGE_OFFSET = 0.85;
/** Знаки STOP / «Уступите дорогу» стоят правее края дороги на полметра. */
const SIGN_EDGE_OFFSET = 0.5;
/** Насколько стоп-линия ближе к водителю, чем светофор, м. */
const STOP_LINE_BEFORE = 1.8;
const STOP_LINE_THICK = 0.45;
/** «Акульи зубы» у знаков «Уступите дорогу»: основание зуба, высота и шаг поперёк дороги, м. */
const TOOTH_BASE_WIDTH = 0.55;
const TOOTH_HEIGHT = 0.75;
const TOOTH_STEP = 0.75;
/** Если нода уже сбоку справа, доверяем ей в пределах этого запаса от края, м. */
const NODE_SIDE_MARGIN = 15;
/** Пешеходный светофор стоит перед зеброй: сдвиг назад от центра зебры по ходу движения, м. */
const PED_SIGNAL_BACK = 2.8;
/** Длина полосы зебры вдоль направления движения автомобилей, м. */
const ZEBRA_STRIPE_LENGTH = 3.8;
/** Ширина полосы зебры поперёк дороги, м. */
const ZEBRA_STRIPE_WIDTH = 0.5;
/** Шаг полос зебры поперёк дороги (полоса + промежуток), м. */
const ZEBRA_STRIPE_STEP = 1.0;
/** Разумный лимит зебр: сначала переходы со светофором, затем обычные переходы. */
const MAX_ZEBRAS = 3000;
/** Шахматная разметка «лежачего полицейского» (traffic_calming): сторона клетки, м. */
const CALMING_CELL = 0.65;
/** Длина разметки вдоль оси дороги по типу неровности, м. */
const CALMING_LENGTHS: Record<string, number> = { bump: 1.2, hump: 2.4, table: 3.6 };
const MAX_CALMINGS = 2000;

const KX = 111320 * Math.cos((ORIGIN[1] * Math.PI) / 180);
const KY = 110540;
const COS_20 = Math.cos((20 * Math.PI) / 180);

/** Ширина проезжей части по классу дороги (как в layers.ts / ROAD_CLASSES), м. */
const ROAD_WIDTHS: Record<string, number> = {
  motorway: 6,
  trunk: 6,
  primary: 5,
  secondary: 4.5,
  tertiary: 4,
  unclassified: 2.5,
  residential: 3.2,
  living_street: 3.0,
  service: 2.5,
  busway: 3.2,
  bus_guideway: 3.0,
  motorway_link: 5,
  trunk_link: 5,
  primary_link: 4.5,
  secondary_link: 4,
  tertiary_link: 3.5,
};

const ROAD_RANK: Record<string, number> = {};
ROAD_CLASSES.forEach((cls, index) => {
  ROAD_RANK[cls] = index;
});

const RAIL_WIDTHS: Record<string, number> = {
  rail: 3.0,
  light_rail: 2.8,
  subway: 2.8,
  tram: 2.6,
  narrow_gauge: 2.4,
};

const RAIL_RANK: Record<string, number> = {
  rail: 0,
  light_rail: 1,
  subway: 2,
  narrow_gauge: 3,
  tram: 4,
};

type FixtureKind = 'light' | 'ped' | 'rail' | 'stop' | 'give';

interface StopLine {
  x: number;
  z: number;
  /** Единичный вектор поперёк дороги (вдоль стоп-линии): X — восток, Z — север. */
  ux: number;
  uz: number;
  length: number;
  thick: number;
}

interface YieldTeeth {
  /** Центр ряда зубов (посередине полосы/проезжей части). */
  x: number;
  z: number;
  /** Направление движения (куда едет транспорт): вершина зуба смотрит навстречу ему. */
  tx: number;
  tz: number;
  /** Правый вектор поперёк дороги. */
  rx: number;
  rz: number;
  /** Ширина полосы/проезжей части, которую перекрывает ряд зубов, м. */
  length: number;
}

interface Fixture {
  kind: FixtureKind;
  x: number;
  z: number;
  doubleSided: boolean;
  /** Направление движения, к которому развёрнут знак/светофор (X — восток, Z — север). */
  tx?: number;
  tz?: number;
  stopLine?: StopLine;
  yieldTeeth?: YieldTeeth;
}

export interface TrafficFurnitureObject {
  kind: FixtureKind;
  lon: number;
  lat: number;
  tx?: number;
  tz?: number;
  doubleSided: boolean;
}

/** Зебра через дорогу: центр на проекции ноды перехода на ось way. */
interface Zebra {
  x: number;
  z: number;
  /** Единичный тангенс way (вдоль него вытянуты полосы зебры). */
  tx: number;
  tz: number;
  /** Ширина проезжей части по классу дороги, м. */
  width: number;
  /** Переход размечен старой схемой crossing=* без новых ключей. */
  legacy: boolean;
  /** Приподнятая зебра (traffic_calming=table на узле перехода): шахматные полосы идут по бокам. */
  raisedTable?: boolean;
}

/** Лежачий полицейский / приподнятая площадка (traffic_calming): шахматная разметка поперёк дороги. */
interface Calming {
  x: number;
  z: number;
  /** Единичный тангенс way (вдоль него вытянуты клетки). */
  tx: number;
  tz: number;
  /** Ширина проезжей части по классу дороги, м. */
  width: number;
  kind: 'bump' | 'hump' | 'table';
}

export interface SignalsStats {
  sourceLightNodes: number;
  sourceStopNodes: number;
  sourceGiveWayNodes: number;
  sourceRailNodes: number;
  /** Убрано пешеходных светофоров рядом с автомобильными. */
  dedupedPedestrianSignals: number;
  /** Убрано светофоров как близкие дубли того же типа. */
  dedupedDuplicateSignals: number;
  trafficLights: number;
  railSignals: number;
  stopSigns: number;
  giveWaySigns: number;
  stopLines: number;
  /** Построено зебр (по одной на подходящую ноду перехода, включая дедуплицированные). */
  zebras: number;
  zebraStripes: number;
  centered: number;
  fixtures: number;
}

interface IndexedWay {
  id: number;
  width: number;
  rank: number;
  /** +1 — вдоль way, -1 — против, 0 — двусторонняя. */
  oneway: number;
  pts: Array<[number, number]>;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

interface WayHit {
  way: IndexedWay;
  dist: number;
  qx: number;
  qz: number;
  tx: number;
  tz: number;
}

function toLocal(lon: number, lat: number): [number, number] {
  return [(lon - ORIGIN[0]) * KX, (lat - ORIGIN[1]) * KY];
}

function toGeo(x: number, z: number): [number, number] {
  return [ORIGIN[0] + x / KX, ORIGIN[1] + z / KY];
}

function parseOneway(tags: Record<string, string>): number {
  const value = (tags.oneway ?? '').trim().toLowerCase();
  if (value === 'yes' || value === '1' || value === 'true') return 1;
  if (value === '-1' || value === 'reverse') return -1;
  return 0;
}

/** forward/backward из тега направления; 0 — тега нет (или both). */
function parseDirection(raw: string | undefined): number {
  if (!raw) return 0;
  for (const part of raw.toLowerCase().split(/[;,\s]+/)) {
    if (part === 'forward') return 1;
    if (part === 'backward') return -1;
  }
  return 0;
}

function directionFromTags(tags: Record<string, string>, keys: string[]): number {
  for (const key of keys) {
    const dir = parseDirection(tags[key]);
    if (dir !== 0) return dir;
  }
  return 0;
}

function nearestOnWay(way: IndexedWay, x: number, z: number): WayHit {
  let bestD2 = Infinity;
  let qx = x;
  let qz = z;
  let tx = 1;
  let tz = 0;
  const pts = way.pts;
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][0];
    const az = pts[i - 1][1];
    const bx = pts[i][0];
    const bz = pts[i][1];
    const dx = bx - ax;
    const dz = bz - az;
    const len2 = dx * dx + dz * dz;
    if (len2 < 1e-9) continue;
    let t = ((x - ax) * dx + (z - az) * dz) / len2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = ax + dx * t;
    const pz = az + dz * t;
    const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (d2 < bestD2 - 1e-9) {
      bestD2 = d2;
      qx = px;
      qz = pz;
      const len = Math.sqrt(len2);
      tx = dx / len;
      tz = dz / len;
    }
  }
  return { way, dist: Math.sqrt(Math.max(0, bestD2)), qx, qz, tx, tz };
}

/** Пространственный индекс ways (сетка ~32 м) + обратная связь нода → ways. */
class WayGrid {
  private readonly cell = 32;
  private readonly ways: IndexedWay[] = [];
  private readonly cells = new Map<string, number[]>();
  private readonly incident = new Map<number, IndexedWay[]>();

  constructor(private readonly radius: number) {}

  add(way: IndexedWay, nodeIds: number[]): void {
    const index = this.ways.length;
    this.ways.push(way);
    for (const nodeId of nodeIds) {
      let list = this.incident.get(nodeId);
      if (!list) {
        list = [];
        this.incident.set(nodeId, list);
      }
      if (list[list.length - 1] !== way) list.push(way);
    }
    const x0 = Math.floor((way.minX - this.radius) / this.cell);
    const x1 = Math.floor((way.maxX + this.radius) / this.cell);
    const z0 = Math.floor((way.minZ - this.radius) / this.cell);
    const z1 = Math.floor((way.maxZ + this.radius) / this.cell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const key = cx + ',' + cz;
        let list = this.cells.get(key);
        if (!list) {
          list = [];
          this.cells.set(key, list);
        }
        list.push(index);
      }
    }
  }

  incidentWays(nodeId: number): IndexedWay[] {
    return this.incident.get(nodeId) ?? [];
  }

  near(x: number, z: number, radius: number): WayHit[] {
    const x0 = Math.floor((x - radius) / this.cell);
    const x1 = Math.floor((x + radius) / this.cell);
    const z0 = Math.floor((z - radius) / this.cell);
    const z1 = Math.floor((z + radius) / this.cell);
    const seen = new Set<number>();
    const hits: WayHit[] = [];
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this.cells.get(cx + ',' + cz);
        if (!list) continue;
        for (const index of list) {
          if (seen.has(index)) continue;
          seen.add(index);
          const hit = nearestOnWay(this.ways[index], x, z);
          if (hit.dist <= radius) hits.push(hit);
        }
      }
    }
    return hits;
  }
}

function buildGrid(data: OsmData, kind: 'road' | 'rail'): WayGrid {
  const grid = new WayGrid(SEARCH_RADIUS);
  const widths = kind === 'road' ? ROAD_WIDTHS : RAIL_WIDTHS;
  const ranks = kind === 'road' ? ROAD_RANK : RAIL_RANK;
  for (const way of data.ways.values()) {
    const cls = kind === 'road' ? way.tags.highway : way.tags.railway;
    if (!cls || !Object.prototype.hasOwnProperty.call(widths, cls)) continue;
    const profile = kind === 'road' ? roadProfileForWay(way.tags) : null;
    const pts: Array<[number, number]> = [];
    const nodeIds: number[] = [];
    for (const nodeId of way.nodes) {
      const node = data.nodes.get(nodeId);
      if (!node) continue;
      pts.push(toLocal(node.lon, node.lat));
      nodeIds.push(nodeId);
    }
    if (pts.length < 2) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [px, pz] of pts) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (pz < minZ) minZ = pz;
      if (pz > maxZ) maxZ = pz;
    }
    grid.add(
      {
        id: way.id,
        width: profile ? profile.widthM : widths[cls],
        rank: ranks[cls] ?? 50,
        oneway: profile && kind === 'road' ? profile.oneway : parseOneway(way.tags),
        pts,
        minX,
        maxX,
        minZ,
        maxZ,
      },
      nodeIds,
    );
  }
  return grid;
}

function hittingIncident(hits: WayHit[], incident: IndexedWay[]): WayHit[] {
  if (incident.length === 0) return [];
  return hits.filter((hit) => incident.some((way) => way.id === hit.way.id));
}

/** Продолжение той же дороги (разрез way на ноде), а не перекрёсток. */
function isContinuation(a: WayHit, b: WayHit): boolean {
  const dot = a.tx * b.tx + a.tz * b.tz;
  if (Math.abs(dot) < COS_20) return false;
  const oa = a.way.oneway;
  const ob = b.way.oneway;
  if (oa === 0 && ob === 0) return true;
  if (oa === 0 || ob === 0) return false;
  return dot * oa * ob > COS_20;
}

function hasCrossing(hits: WayHit[]): boolean {
  const close = hits.filter((hit) => hit.dist <= JUNCTION_DIST);
  for (let i = 0; i < close.length; i++) {
    for (let j = i + 1; j < close.length; j++) {
      const dot = close[i].tx * close[j].tx + close[i].tz * close[j].tz;
      if (Math.abs(dot) < COS_20) return true;
    }
  }
  return false;
}

function isJunction(hits: WayHit[], incident: IndexedWay[]): boolean {
  const inc = hittingIncident(hits, incident);
  if (inc.length > 2) return true;
  if (inc.length === 2 && !isContinuation(inc[0], inc[1])) return true;
  return hasCrossing(hits);
}

/** Раскладка «по направлению»: столб справа от оси (с учётом уже смещённой ноды). */
function makeDirectional(
  kind: FixtureKind,
  hit: WayHit,
  px: number,
  pz: number,
  dir: number,
  fullWidthLane: boolean,
  withStopLine: boolean,
): Fixture {
  const tx = hit.tx * dir;
  const tz = hit.tz * dir;
  // Правый вектор по ходу движения (X — восток, Z — север).
  const rx = tz;
  const rz = -tx;
  const width = hit.way.width;
  const edgeOffset = kind === 'stop' || kind === 'give' ? SIGN_EDGE_OFFSET : EDGE_OFFSET;
  const defaultLateral = width / 2 + (kind === 'rail' ? 0.7 : edgeOffset);
  const side = (px - hit.qx) * rx + (pz - hit.qz) * rz;
  const onRightSide = side >= width / 2 && side <= width / 2 + NODE_SIDE_MARGIN;
  let x: number;
  let z: number;
  if (kind === 'ped') {
    // Пешеходный светофор стоит на подходе ПЕРЕД зеброй: центр зебры — проекция ноды
    // на ось дороги, сам светофор сдвинут назад по ходу движения (для двусторонней
    // дороги два светофора оказываются по разные стороны от зебры).
    const lateral = onRightSide ? Math.max(side, defaultLateral) : defaultLateral;
    x = hit.qx - tx * PED_SIGNAL_BACK + rx * lateral;
    z = hit.qz - tz * PED_SIGNAL_BACK + rz * lateral;
  } else if (onRightSide) {
    // Нода уже стоит справа от оси (у реального столба/на обочине): не сдвигаем
    // её ещё раз, лишь при необходимости чуть отодвигаем от края проезжей части.
    const lateral = Math.max(side, defaultLateral);
    x = px + rx * (lateral - side);
    z = pz + rz * (lateral - side);
  } else {
    // Нода на оси или слева/неточно: ставим справа от оси на стандартный отступ.
    x = hit.qx + rx * defaultLateral;
    z = hit.qz + rz * defaultLateral;
  }
  const fixture: Fixture = { kind, x, z, doubleSided: false, tx, tz };
  if (withStopLine || kind === 'give') {
    const length = fullWidthLane ? width : width / 2;
    const latCenter = fullWidthLane ? 0 : width / 4;
    const along = (x - hit.qx) * tx + (z - hit.qz) * tz;
    const lineAlong = along - STOP_LINE_BEFORE;
    if (withStopLine) {
      fixture.stopLine = {
        x: hit.qx + tx * lineAlong + rx * latCenter,
        z: hit.qz + tz * lineAlong + rz * latCenter,
        ux: rx,
        uz: rz,
        length,
        thick: STOP_LINE_THICK,
      };
    }
    if (kind === 'give') {
      // «Акульи зубы» — ряд белых треугольников поперёк полосы прямо перед знаком.
      fixture.yieldTeeth = {
        x: hit.qx + tx * lineAlong + rx * latCenter,
        z: hit.qz + tz * lineAlong + rz * latCenter,
        tx,
        tz,
        rx,
        rz,
        length,
      };
    }
  }
  return fixture;
}

/** Центральный светофор/знак на перекрёстке или без привязки к дороге. */
function makeCentered(kind: FixtureKind, px: number, pz: number): Fixture {
  return {
    kind,
    x: px,
    z: pz,
    doubleSided: true,
  };
}

/** Выбор основной дороги: ближайшая, при равенстве — более крупная. */
function sortByDistance(hits: WayHit[]): WayHit[] {
  return hits.slice().sort((a, b) => a.dist - b.dist || a.way.rank - b.way.rank || a.way.id - b.way.id);
}

/** Выбор основной дороги для перекрёстка: более крупный класс, затем ближайшая. */
function sortByRank(hits: WayHit[]): WayHit[] {
  return hits.slice().sort((a, b) => a.way.rank - b.way.rank || a.dist - b.dist || a.way.id - b.way.id);
}

function resolveRoadNode(
  node: OsmNode,
  kind: 'light' | 'ped' | 'stop' | 'give',
  grid: WayGrid,
): Fixture[] {
  const [px, pz] = toLocal(node.lon, node.lat);
  const hits = grid.near(px, pz, SEARCH_RADIUS);
  const incident = grid.incidentWays(node.id);
  if (hits.length === 0) return [makeCentered(kind, px, pz)];
  const incHits = hittingIncident(hits, incident);
  const pool = incHits.length > 0 ? incHits : hits;
  const byDistance = sortByDistance(pool);
  const primary = byDistance[0];
  const junction = isJunction(hits, incident);
  const explicitDir = directionFromTags(
    node.tags,
    kind === 'light' || kind === 'ped' ? ['traffic_signals:direction', 'direction'] : ['direction'],
  );
  // Стоп-линия — только у автомобильных светофоров; у пешеходных переходов её нет.
  const withStopLine = kind === 'light';

  if (junction) {
    if (explicitDir === 0) return [makeCentered(kind, px, pz)];
    const base = sortByRank(pool)[0];
    const full = base.way.oneway !== 0;
    return [makeDirectional(kind, base, px, pz, explicitDir, full, withStopLine)];
  }

  const way = primary.way;
  if (way.oneway !== 0) {
    // Односторонняя дорога: один светофор/знак, теги направления самого объекта игнорируются.
    return [makeDirectional(kind, primary, px, pz, way.oneway, true, withStopLine)];
  }
  if (explicitDir !== 0) {
    return [makeDirectional(kind, primary, px, pz, explicitDir, false, withStopLine)];
  }
  return [
    makeDirectional(kind, primary, px, pz, 1, false, withStopLine),
    makeDirectional(kind, primary, px, pz, -1, false, withStopLine),
  ];
}

function resolveRailNode(node: OsmNode, grid: WayGrid): Fixture[] {
  const [px, pz] = toLocal(node.lon, node.lat);
  const hits = grid.near(px, pz, SEARCH_RADIUS);
  if (hits.length === 0) return [];
  const incident = grid.incidentWays(node.id);
  const incHits = hittingIncident(hits, incident);
  const pool = incHits.length > 0 ? incHits : hits;
  const primary = sortByDistance(pool)[0];
  const junction = isJunction(hits, incident);
  const explicitDir = parseDirection(node.tags['railway:signal:direction']);

  if (explicitDir !== 0) {
    const base = junction ? sortByRank(pool)[0] : primary;
    return [makeDirectional('rail', base, px, pz, explicitDir, true, false)];
  }
  if (junction) return [makeCentered('rail', px, pz)];
  const way = primary.way;
  if (way.oneway !== 0) return [makeDirectional('rail', primary, px, pz, way.oneway, true, false)];
  // Двусторонний путь без тега направления: по светофору на каждое направление.
  return [
    makeDirectional('rail', primary, px, pz, 1, true, false),
    makeDirectional('rail', primary, px, pz, -1, true, false),
  ];
}

/** Есть ли на переходе светофор: новая схема crossing:signals, старая crossing=traffic_signals. */
function hasCrossingSignals(tags: Record<string, string>): boolean {
  const modern = (tags['crossing:signals'] ?? '').trim().toLowerCase();
  if (modern) return modern === 'yes' || modern === 'dedicated' || modern === 'shared';
  return (tags.crossing ?? '').trim().toLowerCase() === 'traffic_signals';
}

/** Нужна ли зебра: новая схема crossing:markings, старая crossing=unmarked/no. */
function isZebraCrossing(tags: Record<string, string>): boolean {
  const markings = (tags['crossing:markings'] ?? '').trim().toLowerCase();
  if (markings) return markings !== 'no' && markings !== 'none';
  const crossing = (tags.crossing ?? '').trim().toLowerCase();
  // Явно немаркированный переход зеброй не размечаем; остальные (в т. ч. без тега) — да.
  return crossing !== 'unmarked' && crossing !== 'no';
}

/** Зебра по ближайшему road-way: центр — проекция ноды перехода на ось дороги. */
function resolveZebra(node: OsmNode, grid: WayGrid): Zebra | null {
  const [px, pz] = toLocal(node.lon, node.lat);
  const hits = grid.near(px, pz, SEARCH_RADIUS);
  if (hits.length === 0) return null;
  const incident = grid.incidentWays(node.id);
  const incHits = hittingIncident(hits, incident);
  const pool = incHits.length > 0 ? incHits : hits;
  const primary = sortByDistance(pool)[0];
  const oldCrossing = (node.tags.crossing ?? '').trim().toLowerCase();
  const legacy = !!oldCrossing && oldCrossing !== 'no' && oldCrossing !== 'informal'
    && (!node.tags['crossing:signals'] || !node.tags['crossing:markings']);
  const raisedTable = (node.tags.traffic_calming ?? '').trim().toLowerCase() === 'table';
  return {
    x: primary.qx, z: primary.qz, tx: primary.tx, tz: primary.tz, width: primary.way.width, legacy,
    ...(raisedTable ? { raisedTable: true } : {}),
  };
}

/** Шахматная разметка неровности по ближайшему road-way: центр — проекция ноды на ось дороги. */
function resolveCalming(node: OsmNode, grid: WayGrid): Calming | null {
  const kind = (node.tags.traffic_calming ?? '').trim().toLowerCase();
  if (kind !== 'bump' && kind !== 'hump' && kind !== 'table') return null;
  const [px, pz] = toLocal(node.lon, node.lat);
  const hits = grid.near(px, pz, SEARCH_RADIUS);
  if (hits.length === 0) return null;
  const incident = grid.incidentWays(node.id);
  const incHits = hittingIncident(hits, incident);
  const pool = incHits.length > 0 ? incHits : hits;
  const primary = sortByDistance(pool)[0];
  return { x: primary.qx, z: primary.qz, tx: primary.tx, tz: primary.tz, width: primary.way.width, kind };
}

/** Сколько белых полос зебры помещается поперёк дороги (симметрично относительно оси). */
function zebraStripeCount(width: number): number {
  return Math.max(1, Math.floor((width - ZEBRA_STRIPE_WIDTH) / ZEBRA_STRIPE_STEP + 1e-6) + 1);
}

interface LocalPoint {
  x: number;
  z: number;
}

/** Сетка локальных точек для быстрой проверки «есть ли рядом точка в радиусе». */
class NearNodeSet {
  private readonly cells = new Map<string, LocalPoint[]>();

  constructor(private readonly cellSize: number) {}

  add(x: number, z: number): void {
    const key = Math.floor(x / this.cellSize) + ',' + Math.floor(z / this.cellSize);
    const list = this.cells.get(key);
    if (list) list.push({ x, z });
    else this.cells.set(key, [{ x, z }]);
  }

  anyWithin(x: number, z: number, radius: number): boolean {
    const range = Math.max(1, Math.ceil(radius / this.cellSize));
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    for (let dx = -range; dx <= range; dx++) {
      for (let dz = -range; dz <= range; dz++) {
        const list = this.cells.get((cx + dx) + ',' + (cz + dz));
        if (!list) continue;
        for (const point of list) {
          if (Math.hypot(x - point.x, z - point.z) <= radius) return true;
        }
      }
    }
    return false;
  }
}

/** Убирает близкие дубли однотипных нод: из пары в радиусе остаётся нода с меньшим id. */
function dedupeNearNodes(nodes: OsmNode[], radius: number): { kept: OsmNode[]; removed: number } {
  const near = new NearNodeSet(radius);
  const kept: OsmNode[] = [];
  let removed = 0;
  for (const node of nodes) {
    const [x, z] = toLocal(node.lon, node.lat);
    if (near.anyWithin(x, z, radius)) {
      removed++;
      continue;
    }
    near.add(x, z);
    kept.push(node);
  }
  return { kept, removed };
}

function collectFixtures(data: OsmData): { fixtures: Fixture[]; zebras: Zebra[]; calmings: Calming[]; stats: SignalsStats } {
  const roads = buildGrid(data, 'road');
  const rails = buildGrid(data, 'rail');

  // Приоритет при упоре в лимит: светофоры, STOP, ж/д светофоры, «Уступите дорогу».
  const carSignals: OsmNode[] = [];
  const pedSignals: OsmNode[] = [];
  const otherCrossings: OsmNode[] = [];
  const stops: OsmNode[] = [];
  const railSignals: OsmNode[] = [];
  const giveWays: OsmNode[] = [];
  const calmingNodes: OsmNode[] = [];
  for (const node of data.nodes.values()) {
    const tags = node.tags;
    const highway = tags.highway;
    const calmTag = (tags.traffic_calming ?? '').trim().toLowerCase();
    if ((calmTag === 'bump' || calmTag === 'hump' || calmTag === 'table') && calmingNodes.length < MAX_CALMINGS) {
      calmingNodes.push(node);
    }
    if (highway === 'traffic_signals') {
      // Автомобильный светофор (в т. ч. с дополнительным crossing=traffic_signals) — приоритетный.
      carSignals.push(node);
    } else if (highway === 'crossing') {
      // Поддерживаем обе схемы: новую (crossing:signals / crossing:markings) и старую (crossing=*).
      if (hasCrossingSignals(tags)) pedSignals.push(node);
      if (isZebraCrossing(tags)) otherCrossings.push(node);
    } else if (highway === 'stop') {
      stops.push(node);
    } else if (tags.railway === 'signal') {
      railSignals.push(node);
    } else if (highway === 'give_way') {
      giveWays.push(node);
    }
  }
  for (const list of [carSignals, pedSignals, otherCrossings, stops, railSignals, giveWays]) {
    list.sort((a, b) => a.id - b.id);
  }

  // Точные дубли однотипных светофоров (две ноды в паре метров) — оставляем одну.
  const carsUnique = dedupeNearNodes(carSignals, DUPLICATE_RADIUS);
  const pedsUnique = dedupeNearNodes(pedSignals, DUPLICATE_RADIUS);
  const railsUnique = dedupeNearNodes(railSignals, DUPLICATE_RADIUS);

  // Пешеходный светофор рядом с автомобильным — дубль одного перекрёстка/перехода, не рисуем.
  const carNear = new NearNodeSet(PEDESTRIAN_DEDUP_RADIUS);
  for (const car of carsUnique.kept) {
    const [x, z] = toLocal(car.lon, car.lat);
    carNear.add(x, z);
  }
  let dedupedPedestrian = 0;
  const pedKept: OsmNode[] = [];
  for (const ped of pedsUnique.kept) {
    const [x, z] = toLocal(ped.lon, ped.lat);
    if (carNear.anyWithin(x, z, PEDESTRIAN_DEDUP_RADIUS)) {
      dedupedPedestrian++;
      continue;
    }
    pedKept.push(ped);
  }

  // Зебры строим для всех переходов с разметкой (включая переходы со светофором;
  // нода попадает сюда один раз, даже если у неё есть и светофор, и разметка).
  const zebras: Zebra[] = [];
  const zebraByNodeId = new Map<number, Zebra>();
  for (const node of otherCrossings) {
    if (zebras.length >= MAX_ZEBRAS) break;
    const zebra = resolveZebra(node, roads);
    if (!zebra) continue;
    zebras.push(zebra);
    zebraByNodeId.set(node.id, zebra);
  }
  let zebraStripes = 0;
  for (const zebra of zebras) zebraStripes += zebraStripeCount(zebra.width);

  // Шахматная разметка «лежачих полицейских» и приподнятых площадок.
  calmingNodes.sort((a, b) => a.id - b.id);
  const calmings: Calming[] = [];
  for (const node of calmingNodes) {
    // У приподнятой зебры (traffic_calming=table на том же узле) шахматные полосы
    // строятся не под зеброй, а по обе стороны от неё вдоль оси дороги.
    if (zebraByNodeId.get(node.id)?.raisedTable) continue;
    const calming = resolveCalming(node, roads);
    if (calming) calmings.push(calming);
  }

  const stats: SignalsStats = {
    sourceLightNodes: carSignals.length + pedSignals.length,
    sourceStopNodes: stops.length,
    sourceRailNodes: railSignals.length,
    sourceGiveWayNodes: giveWays.length,
    dedupedPedestrianSignals: dedupedPedestrian,
    dedupedDuplicateSignals: carsUnique.removed + pedsUnique.removed + railsUnique.removed,
    trafficLights: 0,
    railSignals: 0,
    stopSigns: 0,
    giveWaySigns: 0,
    stopLines: 0,
    zebras: zebras.length,
    zebraStripes,
    centered: 0,
    fixtures: 0,
  };
  const fixtures: Fixture[] = [];
  const push = (items: Fixture[]): void => {
    for (const item of items) {
      if (fixtures.length >= MAX_FIXTURES) return;
      fixtures.push(item);
    }
  };
  const run = (nodes: OsmNode[], resolve: (node: OsmNode) => Fixture[]): void => {
    for (const node of nodes) {
      if (fixtures.length >= MAX_FIXTURES) return;
      push(resolve(node));
    }
  };
  run(carsUnique.kept, (node) => resolveRoadNode(node, 'light', roads));
  run(pedKept, (node) => resolveRoadNode(node, 'ped', roads));
  run(stops, (node) => resolveRoadNode(node, 'stop', roads));
  run(railsUnique.kept, (node) => resolveRailNode(node, rails));
  run(giveWays, (node) => resolveRoadNode(node, 'give', roads));

  for (const fixture of fixtures) {
    stats.fixtures++;
    if (fixture.kind === 'light' || fixture.kind === 'ped') stats.trafficLights++;
    else if (fixture.kind === 'rail') stats.railSignals++;
    else if (fixture.kind === 'stop') stats.stopSigns++;
    else stats.giveWaySigns++;
    if (fixture.stopLine) stats.stopLines++;
    if (fixture.doubleSided) stats.centered++;
  }
  return { fixtures, zebras, calmings, stats };
}

/** 3D-объекты светофоров и знаков в тех же точках, где стоят их плоские иконки. */
export function collectTrafficFurniture(data: OsmData): TrafficFurnitureObject[] {
  const { fixtures } = collectFixtures(data);
  return fixtures.map((fixture) => {
    const [lon, lat] = toGeo(fixture.x, fixture.z);
    return {
      kind: fixture.kind,
      lon,
      lat,
      ...(fixture.tx !== undefined && fixture.tz !== undefined ? { tx: fixture.tx, tz: fixture.tz } : {}),
      doubleSided: fixture.doubleSided,
    };
  });
}

function fixtureSignature(fixtures: Fixture[], zebras: Zebra[], calmings: Calming[]): string {
  const parts: string[] = [];
  for (const f of fixtures) {
    parts.push([
      f.kind,
      f.x.toFixed(2),
      f.z.toFixed(2),
      f.doubleSided ? 'd' : 's',
      f.stopLine
        ? [f.stopLine.x.toFixed(2), f.stopLine.z.toFixed(2), f.stopLine.ux.toFixed(3), f.stopLine.uz.toFixed(3), f.stopLine.length.toFixed(2)].join(',')
        : '',
      f.yieldTeeth
        ? [f.yieldTeeth.x.toFixed(2), f.yieldTeeth.z.toFixed(2), f.yieldTeeth.tx.toFixed(3), f.yieldTeeth.tz.toFixed(3), f.yieldTeeth.length.toFixed(2)].join(',')
        : '',
    ].join(':'));
  }
  const zebraParts = zebras.map((z) =>
    [z.x.toFixed(2), z.z.toFixed(2), z.tx.toFixed(3), z.tz.toFixed(3), z.width.toFixed(2), z.legacy ? 'old' : 'new', z.raisedTable ? 'table' : 'flat'].join(','),
  );
  const calmingParts = calmings.map((c) =>
    [c.kind, c.x.toFixed(2), c.z.toFixed(2), c.tx.toFixed(3), c.tz.toFixed(3), c.width.toFixed(2)].join(','),
  );
  return parts.join('|') + '#' + zebraParts.join('|') + '#' + calmingParts.join('|');
}

const EMPTY_COLLECTION: FeatureCollection = { type: 'FeatureCollection', features: [] };

/** Пиксельное соотношение canvas-иконок (2x для чёткости на HiDPI). */
const ICON_SCALE = 2;

const ICON_BY_KIND: Record<FixtureKind, string> = {
  light: 'signals-car',
  ped: 'signals-car',
  rail: 'signals-rail',
  stop: 'signals-stop',
  give: 'signals-give',
};

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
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

function makeIcon(
  logicalW: number,
  logicalH: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
): ImageData {
  const canvas = document.createElement('canvas');
  canvas.width = logicalW * ICON_SCALE;
  canvas.height = logicalH * ICON_SCALE;
  const ctx = canvas.getContext('2d');
  if (!ctx) return new ImageData(canvas.width, canvas.height);
  ctx.scale(ICON_SCALE, ICON_SCALE);
  draw(ctx, logicalW, logicalH);
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/** Столб с тонким светлым контуром, чтобы читался на тёмном снимке. */
function drawIconPole(ctx: CanvasRenderingContext2D, cx: number, topY: number, bottomY: number, width: number): void {
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(245, 248, 252, 0.9)';
  ctx.lineWidth = width + 1.6;
  ctx.beginPath();
  ctx.moveTo(cx, topY);
  ctx.lineTo(cx, bottomY);
  ctx.stroke();
  ctx.strokeStyle = '#202734';
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(cx, topY);
  ctx.lineTo(cx, bottomY);
  ctx.stroke();
}

function drawLens(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, color: string): void {
  ctx.beginPath();
  ctx.arc(cx, cy, r + 0.9, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(cx - r * 0.32, cy - r * 0.34, r * 0.3, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
  ctx.fill();
}

function drawCarSignalIcon(): ImageData {
  return makeIcon(34, 58, (ctx) => {
    drawIconPole(ctx, 17, 34, 56, 3.6);
    roundedRect(ctx, 6, 2, 22, 41, 5.5);
    ctx.fillStyle = '#10141b';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = 'rgba(245, 248, 252, 0.95)';
    ctx.stroke();
    drawLens(ctx, 17, 11.5, 5, '#ff3b4a');
    drawLens(ctx, 17, 22.5, 5, '#ffd12e');
    drawLens(ctx, 17, 33.5, 5, '#35e97a');
  });
}

function drawRailSignalIcon(): ImageData {
  return makeIcon(34, 54, (ctx) => {
    drawIconPole(ctx, 17, 30, 52, 3.4);
    roundedRect(ctx, 6.5, 2.5, 21, 31, 5);
    ctx.fillStyle = '#131a24';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = 'rgba(226, 236, 248, 0.95)';
    ctx.stroke();
    drawLens(ctx, 17, 11.5, 5, '#ff3b4a');
    drawLens(ctx, 17, 24.5, 5, '#35e97a');
    // Небольшая жёлтая полоска снизу отличает ж/д головку от автомобильной.
    roundedRect(ctx, 11, 31.5, 12, 3.2, 1.2);
    ctx.fillStyle = '#ffd12e';
    ctx.fill();
  });
}

function drawStopSignIcon(): ImageData {
  return makeIcon(44, 64, (ctx) => {
    drawIconPole(ctx, 22, 34, 61, 3.8);
    const cx = 22;
    const cy = 23;
    const outer = 19.8;
    const octagon = (r: number): void => {
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = Math.PI / 8 + (i * Math.PI) / 4;
        const x = cx + Math.cos(a) * r;
        const y = cy + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
    };
    octagon(outer);
    ctx.fillStyle = '#d21f2b';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.35)';
    ctx.stroke();
    octagon(outer - 3.2);
    ctx.lineWidth = 1.8;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 12px Arial, Helvetica, sans-serif';
    ctx.fillText('STOP', cx, cy + 0.8, 30.5);
  });
}

function drawGiveWayIcon(): ImageData {
  return makeIcon(44, 64, (ctx) => {
    drawIconPole(ctx, 22, 32, 61, 3.8);
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(6, 5);
    ctx.lineTo(38, 5);
    ctx.lineTo(22, 38);
    ctx.closePath();
    ctx.fillStyle = '#fbfaf2';
    ctx.fill();
    ctx.lineWidth = 5.5;
    ctx.strokeStyle = '#d21f2b';
    ctx.stroke();
    // Тонкий тёмный контур снаружи, чтобы белое поле не сливалось со снимком.
    ctx.lineWidth = 1.3;
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.42)';
    ctx.beginPath();
    ctx.moveTo(3, 3);
    ctx.lineTo(41, 3);
    ctx.lineTo(22, 41);
    ctx.closePath();
    ctx.stroke();
  });
}

function rectRing(x: number, z: number, ux: number, uz: number, length: number, thick: number): [number, number][] {
  const vx = -uz;
  const vz = ux;
  const hl = length / 2;
  const ht = thick / 2;
  const corners: Array<[number, number]> = [
    [x - ux * hl - vx * ht, z - uz * hl - vz * ht],
    [x + ux * hl - vx * ht, z + uz * hl - vz * ht],
    [x + ux * hl + vx * ht, z + uz * hl + vz * ht],
    [x - ux * hl + vx * ht, z - uz * hl + vz * ht],
  ];
  const ring = corners.map(([px, pz]) => toGeo(px, pz));
  ring.push([ring[0][0], ring[0][1]]);
  return ring;
}

function stopLineRing(sl: StopLine): [number, number][] {
  return rectRing(sl.x, sl.z, sl.ux, sl.uz, sl.length, sl.thick);
}

/** Полигоны зебры: белые полосы вдоль дороги, симметрично поперёк всей проезжей части. */
function zebraFeatures(zebras: Zebra[]): Feature[] {
  const features: Feature[] = [];
  for (const zebra of zebras) {
    const count = zebraStripeCount(zebra.width);
    // Поперечный вектор (вправо от way).
    const rx = zebra.tz;
    const rz = -zebra.tx;
    for (let i = 0; i < count; i++) {
      const lateral = (i - (count - 1) / 2) * ZEBRA_STRIPE_STEP;
      const cx = zebra.x + rx * lateral;
      const cz = zebra.z + rz * lateral;
      features.push({
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [rectRing(cx, cz, zebra.tx, zebra.tz, ZEBRA_STRIPE_LENGTH, ZEBRA_STRIPE_WIDTH)],
        },
        properties: { zebra: 1, legacy: zebra.legacy ? 1 : 0 },
      });
    }
  }
  return features;
}

/**
 * Две шахматные полосы (по 2 ряда клеток 0,5 м вдоль оси дороги) по обе стороны
 * от центральной части стола или приподнятой зебры. Между центром и полосами —
 * просвет 0,5 м; ближний к центру ряд белый в промежутках, внешний — под полосами.
 */
function checkerBandsFeatures(
  center: { x: number; z: number; tx: number; tz: number },
  centerLength: number,
  cols: number,
  cellAcross: number,
): Feature[] {
  const features: Feature[] = [];
  const cellAlong = ZEBRA_STRIPE_WIDTH;
  const gap = cellAlong;
  const rows = 2;
  const rx = center.tz;
  const rz = -center.tx;
  const nearEdge = centerLength / 2 + gap;
  // Тёмно-серая поверхность стола между двумя шахматными полосами — от внутреннего
  // края одной полосы до другой (включая просветы 0,5 м у центральной части).
  features.push({
    type: 'Feature',
    geometry: {
      type: 'Polygon',
      coordinates: [rectRing(center.x, center.z, center.tx, center.tz, centerLength + 2 * gap, cols * cellAcross)],
    },
    properties: { calm: 1, surface: 1, dark: 1 },
  });
  for (const sign of [-1, 1]) {
    for (let r = 0; r < rows; r++) {
      const along = sign * (nearEdge + (r + 0.5) * cellAlong);
      for (let k = 0; k < cols; k++) {
        const lateral = (k - (cols - 1) / 2) * cellAcross;
        const cx = center.x + center.tx * along + rx * lateral;
        const cz = center.z + center.tz * along + rz * lateral;
        features.push({
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [rectRing(cx, cz, center.tx, center.tz, cellAlong, cellAcross)],
          },
          properties: { calm: 1, dark: (r + k) % 2 === 0 ? 1 : 0 },
        });
      }
    }
  }
  return features;
}

/**
 * Шахматная разметка «лежачих полицейских» (traffic_calming):
 * - bump/hump — одна шахматная полоса поперёк дороги по центру;
 * - table («стол») — как приподнятая зебра, но без белых полос: две шахматные
 *   полосы по обе стороны вдоль оси дороги, между ними ровная центральная часть.
 */
function calmingFeatures(calmings: Calming[]): Feature[] {
  const features: Feature[] = [];
  for (const c of calmings) {
    if (c.kind === 'table') {
      const cols = Math.max(2, Math.round(c.width / ZEBRA_STRIPE_WIDTH));
      features.push(
        ...checkerBandsFeatures(c, CALMING_LENGTHS.table ?? 3.6, cols, c.width / cols),
      );
      continue;
    }
    const rx = c.tz;
    const rz = -c.tx;
    const length = CALMING_LENGTHS[c.kind] ?? 2.4;
    const rows = Math.max(2, Math.round(length / CALMING_CELL));
    const cols = Math.max(2, Math.round(c.width / CALMING_CELL));
    const cellAlong = length / rows;
    const cellAcross = c.width / cols;
    for (let r = 0; r < rows; r++) {
      const along = (r - (rows - 1) / 2) * cellAlong;
      for (let k = 0; k < cols; k++) {
        const lateral = (k - (cols - 1) / 2) * cellAcross;
        const cx = c.x + c.tx * along + rx * lateral;
        const cz = c.z + c.tz * along + rz * lateral;
        features.push({
          type: 'Feature',
          geometry: {
            type: 'Polygon',
            coordinates: [rectRing(cx, cz, c.tx, c.tz, cellAlong, cellAcross)],
          },
          properties: { calm: 1, dark: (r + k) % 2 === 0 ? 1 : 0 },
        });
      }
    }
  }
  return features;
}

/**
 * Шахматная разметка приподнятой зебры: две полосы (по 2 ряда клеток 0,5×0,5 м)
 * по обе стороны от зебры вдоль оси дороги. Сетка клеток совпадает с полосами
 * зебры (0,5 м полоса / 0,5 м промежуток): ближний к зебре ряд белый в промежутках,
 * внешний — под полосами. Между зеброй и шахматной полосой просвет 0,5 м.
 */
function raisedZebraCalmingFeatures(zebras: Zebra[]): Feature[] {
  const features: Feature[] = [];
  for (const zebra of zebras) {
    if (!zebra.raisedTable) continue;
    const count = zebraStripeCount(zebra.width);
    const cols = count * 2 - 1;
    features.push(...checkerBandsFeatures(zebra, ZEBRA_STRIPE_LENGTH, cols, ZEBRA_STRIPE_WIDTH));
  }
  return features;
}

/** Ряд белых треугольников «акульи зубы»: вершины смотрят навстречу движению. */
function toothCount(length: number): number {
  return Math.max(1, Math.floor((length - 0.05) / TOOTH_STEP));
}

function yieldTeethFeatures(teeth: YieldTeeth): Feature[] {
  const features: Feature[] = [];
  const count = toothCount(teeth.length);
  const hb = TOOTH_BASE_WIDTH / 2;
  const hh = TOOTH_HEIGHT / 2;
  for (let i = 0; i < count; i++) {
    const lateral = (i - (count - 1) / 2) * TOOTH_STEP;
    const cx = teeth.x + teeth.rx * lateral;
    const cz = teeth.z + teeth.rz * lateral;
    // Вершина — назад (навстречу водителю), основание — вперёд (к перекрёстку).
    const ax = cx - teeth.tx * hh;
    const az = cz - teeth.tz * hh;
    const bx = cx + teeth.tx * hh;
    const bz = cz + teeth.tz * hh;
    const ring: [number, number][] = [
      toGeo(ax, az),
      toGeo(bx - teeth.rx * hb, bz - teeth.rz * hb),
      toGeo(bx + teeth.rx * hb, bz + teeth.rz * hb),
    ];
    ring.push([ring[0][0], ring[0][1]]);
    features.push({
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [ring] },
      properties: {},
    });
  }
  return features;
}

function buildCollections(
  fixtures: Fixture[],
  zebras: Zebra[],
  calmings: Calming[],
): { points: FeatureCollection; stopLines: FeatureCollection; calming: FeatureCollection } {
  const points: Feature[] = [];
  const stopLines: Feature[] = [...zebraFeatures(zebras)];
  const calming: Feature[] = [...calmingFeatures(calmings), ...raisedZebraCalmingFeatures(zebras)];
  for (const f of fixtures) {
    const [lon, lat] = toGeo(f.x, f.z);
    points.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: { icon: ICON_BY_KIND[f.kind] },
    });
    if (f.stopLine) {
      stopLines.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [stopLineRing(f.stopLine)] },
        properties: { zebra: 0, legacy: 0 },
      });
    }
    if (f.yieldTeeth) {
      stopLines.push(...yieldTeethFeatures(f.yieldTeeth));
    }
  }
  return {
    points: { type: 'FeatureCollection', features: points },
    stopLines: { type: 'FeatureCollection', features: stopLines },
    calming: { type: 'FeatureCollection', features: calming },
  };
}

/** Плоские иконки светофоров/знаков и стоп-линии в стиле MapLibre. */
export class Signals3DLayer {
  readonly id = 'signals-3d';
  readonly iconLayerId = 'signals-3d-icons';
  readonly stopLineLayerId = 'signals-3d-stop-lines';
  readonly calmingLayerId = 'signals-3d-calming';
  private readonly sourceId = 'signals-3d';
  private readonly stopLineSourceId = 'signals-3d-stop-lines';
  private readonly calmingSourceId = 'signals-3d-calming';

  private map?: MapLibreMap;
  private attached = false;
  private signature: string | null = null;
  private visible = true;
  /** Плоские иконки MapLibre (в 2D); в 3D их заменяют объёмные объекты. */
  private flatIconsVisible = true;
  /** Вид «За рулём»: светофоры/знаки крупнее, в масштабе реальной высоты (3–4 м). */
  private driverRealScale = false;
  private crossingHighlight = false;
  /** Шахматная разметка неровностей показывается только в режиме «Остановки». */
  private calmingVisible = false;
  private points: FeatureCollection = EMPTY_COLLECTION;
  private stopLines: FeatureCollection = EMPTY_COLLECTION;
  private calmingData: FeatureCollection = EMPTY_COLLECTION;
  private statsValue: SignalsStats = {
    sourceLightNodes: 0,
    sourceStopNodes: 0,
    sourceGiveWayNodes: 0,
    sourceRailNodes: 0,
    dedupedPedestrianSignals: 0,
    dedupedDuplicateSignals: 0,
    trafficLights: 0,
    railSignals: 0,
    stopSigns: 0,
    giveWaySigns: 0,
    stopLines: 0,
    zebras: 0,
    zebraStripes: 0,
    centered: 0,
    fixtures: 0,
  };

  /** Добавляет источники, иконки и слои в уже загруженный стиль карты. */
  attach(map: MapLibreMap): void {
    if (this.attached && this.map === map) return;
    this.map = map;
    this.ensureImages(map);
    if (!map.getSource(this.sourceId)) {
      map.addSource(this.sourceId, { type: 'geojson', data: this.points });
    }
    if (!map.getSource(this.stopLineSourceId)) {
      map.addSource(this.stopLineSourceId, { type: 'geojson', data: this.stopLines });
    }
    if (!map.getSource(this.calmingSourceId)) {
      map.addSource(this.calmingSourceId, { type: 'geojson', data: this.calmingData });
    }
    const visibility = this.visible ? 'visible' : 'none';
    if (!map.getLayer(this.calmingLayerId)) {
      map.addLayer({
        id: this.calmingLayerId,
        type: 'fill',
        source: this.calmingSourceId,
        minzoom: 17,
        layout: { visibility: 'none' },
        paint: {
          'fill-color': ['case',
            ['==', ['get', 'surface'], 1], '#3a4049',
            ['==', ['get', 'dark'], 1], '#1b2028',
            '#f5f8fb'] as unknown as any,
          'fill-opacity': 1,
        },
      });
    }
    if (!map.getLayer(this.stopLineLayerId)) {
      map.addLayer({
        id: this.stopLineLayerId,
        type: 'fill',
        source: this.stopLineSourceId,
        minzoom: 17,
        layout: { visibility },
        paint: {
          'fill-color': '#f5f8fb',
          'fill-opacity': 0.95,
        },
      });
    }
    if (!map.getLayer(this.iconLayerId)) {
      map.addLayer({
        id: this.iconLayerId,
        type: 'symbol',
        source: this.sourceId,
        // На отдалении светофоры и знаки не показываем: иначе они размером с автобус.
        minzoom: 17,
        layout: {
          visibility,
          'icon-image': ['get', 'icon'],
          'icon-anchor': 'bottom',
          'icon-allow-overlap': true,
          'icon-ignore-placement': true,
          'icon-size': ['interpolate', ['linear'], ['zoom'], 17, 0.42, 18, 0.48, 19, 0.56, 20, 0.66, 22, 0.78],
        },
      });
    }
    this.attached = true;
    this.applyIconSize();
    this.applyData();
    this.applyVisibility();
    this.applyCrossingColors();
  }

  /** В виде из кабины иконки светофоров/знаков должны быть реальной высоты, а не 45 px. */
  setDriverRealScale(on: boolean): void {
    if (this.driverRealScale === on) return;
    this.driverRealScale = on;
    this.applyIconSize();
  }

  private applyIconSize(): void {
    if (!this.map?.getLayer(this.iconLayerId)) return;
    const expr = this.driverRealScale
      ? 2.2
      : ['interpolate', ['linear'], ['zoom'], 17, 0.42, 18, 0.48, 19, 0.56, 20, 0.66, 22, 0.78];
    this.map.setLayoutProperty(this.iconLayerId, 'icon-size', expr as never);
  }

  private ensureImages(map: MapLibreMap): void {
    const images: Record<string, ImageData> = {
      'signals-car': drawCarSignalIcon(),
      'signals-rail': drawRailSignalIcon(),
      'signals-stop': drawStopSignIcon(),
      'signals-give': drawGiveWayIcon(),
    };
    for (const [id, image] of Object.entries(images)) {
      if (!map.hasImage(id)) map.addImage(id, image, { pixelRatio: ICON_SCALE });
    }
  }

  private applyData(): void {
    if (!this.map) return;
    const source = this.map.getSource(this.sourceId) as GeoJSONSource | undefined;
    if (source) source.setData(this.points);
    const stopSource = this.map.getSource(this.stopLineSourceId) as GeoJSONSource | undefined;
    if (stopSource) stopSource.setData(this.stopLines);
    const calmingSource = this.map.getSource(this.calmingSourceId) as GeoJSONSource | undefined;
    if (calmingSource) calmingSource.setData(this.calmingData);
  }

  private applyVisibility(): void {
    if (!this.map) return;
    const visibility = this.visible ? 'visible' : 'none';
    if (this.map.getLayer(this.stopLineLayerId)) {
      this.map.setLayoutProperty(this.stopLineLayerId, 'visibility', visibility);
    }
    if (this.map.getLayer(this.iconLayerId)) {
      this.map.setLayoutProperty(this.iconLayerId, 'visibility', this.visible && this.flatIconsVisible ? 'visible' : 'none');
    }
    if (this.map.getLayer(this.calmingLayerId)) {
      this.map.setLayoutProperty(
        this.calmingLayerId,
        'visibility',
        this.visible && this.calmingVisible ? 'visible' : 'none',
      );
    }
  }

  setCalmingVisible(visible: boolean): void {
    if (this.calmingVisible === visible) return;
    this.calmingVisible = visible;
    this.applyVisibility();
  }

  setCrossingHighlight(highlight: boolean): void {
    if (this.crossingHighlight === highlight) return;
    this.crossingHighlight = highlight;
    this.applyCrossingColors();
  }

  private applyCrossingColors(): void {
    if (!this.map?.getLayer(this.stopLineLayerId)) return;
    // В Pro-режиме «Остановки» старые переходы (crossing=* без новых ключей)
    // подсвечиваются оранжевым по всей карте; переведённые и обычные остаются белыми.
    const color = this.crossingHighlight
      ? ['case',
        ['all', ['==', ['get', 'zebra'], 1], ['==', ['get', 'legacy'], 1]],
        '#ff9a3d',
        '#f5f8fb'] as unknown as any
      : '#f5f8fb';
    this.map.setPaintProperty(this.stopLineLayerId, 'fill-color', color);
    this.map.setPaintProperty(this.stopLineLayerId, 'fill-opacity', this.crossingHighlight ? 1 : 0.95);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.applyVisibility();
  }

  /** В 3D плоские иконки скрываем: на их местах стоят объёмные светофоры и знаки. */
  setFlatIconsVisible(visible: boolean): void {
    if (this.flatIconsVisible === visible) return;
    this.flatIconsVisible = visible;
    this.applyVisibility();
  }

  getStats(): SignalsStats {
    return { ...this.statsValue };
  }

  setData(data: OsmData): void {
    const { fixtures, zebras, calmings, stats } = collectFixtures(data);
    this.statsValue = stats;
    const signature = fixtureSignature(fixtures, zebras, calmings);
    if (signature === this.signature) return;
    this.signature = signature;
    const { points, stopLines, calming } = buildCollections(fixtures, zebras, calmings);
    this.points = points;
    this.stopLines = stopLines;
    this.calmingData = calming;
    this.applyData();
  }
}
