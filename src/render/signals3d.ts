import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import type { OsmData, OsmNode } from '../osm/types';
import { ROAD_CLASSES } from './layers';

/**
 * Дорожная инфраструктура из OSM: светофоры (highway=traffic_signals,
 * пешеходные переходы со светофором), знаки «Уступите дорогу» / STOP и
 * железнодорожные/трамвайные светофоры (railway=signal) с белыми стоп-линиями.
 * Один статичный custom layer поверх карты: всё собирается в InstancedMesh
 * и пересобирается только при смене данных (по сигнатуре).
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
/** Смещение столба от края проезжей части, м. */
const EDGE_OFFSET = 0.85;
/** Насколько стоп-линия ближе к водителю, чем светофор, м. */
const STOP_LINE_BEFORE = 1.8;
const STOP_LINE_THICK = 0.45;
const STOP_LINE_Y = 0.07;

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

type FixtureKind = 'light' | 'rail' | 'stop' | 'give';

interface StopLine {
  x: number;
  z: number;
  /** Поворот вокруг Y: локальный X (длина полосы) смотрит поперёк дороги. */
  angle: number;
  length: number;
  thick: number;
}

interface Fixture {
  kind: FixtureKind;
  x: number;
  z: number;
  /** Поворот вокруг Y: локальная +Z — лицевая сторона (в лицо водителю). */
  facing: number;
  doubleSided: boolean;
  stopLine?: StopLine;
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
        width: widths[cls],
        rank: ranks[cls] ?? 50,
        oneway: parseOneway(way.tags),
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

/** Раскладка «по направлению»: столб справа от оси, лицом к водителю. */
function makeDirectional(
  kind: FixtureKind,
  hit: WayHit,
  dir: number,
  fullWidthLane: boolean,
  withStopLine: boolean,
): Fixture {
  const tx = hit.tx * dir;
  const tz = hit.tz * dir;
  // Правый край по ходу движения (X — восток, Z — север).
  const rx = tz;
  const rz = -tx;
  const lateral = hit.way.width / 2 + (kind === 'rail' ? 0.7 : EDGE_OFFSET);
  const x = hit.qx + rx * lateral;
  const z = hit.qz + rz * lateral;
  // Локальная +Z смотрит навстречу водителю.
  const facing = Math.atan2(-tx, -tz);
  const fixture: Fixture = { kind, x, z, facing, doubleSided: false };
  if (withStopLine) {
    const width = hit.way.width;
    const length = fullWidthLane ? width : width / 2;
    const latCenter = fullWidthLane ? 0 : width / 4;
    fixture.stopLine = {
      x: hit.qx - tx * STOP_LINE_BEFORE + rx * latCenter,
      z: hit.qz - tz * STOP_LINE_BEFORE + rz * latCenter,
      angle: Math.atan2(-rz, rx),
      length,
      thick: STOP_LINE_THICK,
    };
  }
  return fixture;
}

/** Центральный светофор/знак на перекрёстке или без привязки к дороге. */
function makeCentered(kind: FixtureKind, px: number, pz: number, faceAlong?: WayHit): Fixture {
  return {
    kind,
    x: px,
    z: pz,
    facing: faceAlong ? Math.atan2(-faceAlong.tx, -faceAlong.tz) : 0,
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
  kind: 'light' | 'stop' | 'give',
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
    kind === 'light' ? ['traffic_signals:direction', 'direction'] : ['direction'],
  );
  const withStopLine = kind === 'light';

  if (junction) {
    if (explicitDir === 0) return [makeCentered(kind, px, pz, primary)];
    const base = sortByRank(pool)[0];
    const full = base.way.oneway !== 0;
    return [makeDirectional(kind, base, explicitDir, full, withStopLine)];
  }

  const way = primary.way;
  if (way.oneway !== 0) {
    // Односторонняя дорога: один светофор/знак, теги направления самого объекта игнорируются.
    return [makeDirectional(kind, primary, way.oneway, true, withStopLine)];
  }
  if (explicitDir !== 0) {
    return [makeDirectional(kind, primary, explicitDir, false, withStopLine)];
  }
  return [
    makeDirectional(kind, primary, 1, false, withStopLine),
    makeDirectional(kind, primary, -1, false, withStopLine),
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
    return [makeDirectional('rail', base, explicitDir, true, false)];
  }
  if (junction) return [makeCentered('rail', px, pz, primary)];
  const way = primary.way;
  if (way.oneway !== 0) return [makeDirectional('rail', primary, way.oneway, true, false)];
  // Двусторонний путь без тега направления: по светофору на каждое направление.
  return [
    makeDirectional('rail', primary, 1, true, false),
    makeDirectional('rail', primary, -1, true, false),
  ];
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

function collectFixtures(data: OsmData): { fixtures: Fixture[]; stats: SignalsStats } {
  const roads = buildGrid(data, 'road');
  const rails = buildGrid(data, 'rail');

  // Приоритет при упоре в лимит: светофоры, STOP, ж/д светофоры, «Уступите дорогу».
  const carSignals: OsmNode[] = [];
  const pedSignals: OsmNode[] = [];
  const stops: OsmNode[] = [];
  const railSignals: OsmNode[] = [];
  const giveWays: OsmNode[] = [];
  for (const node of data.nodes.values()) {
    const tags = node.tags;
    const highway = tags.highway;
    if (highway === 'traffic_signals') {
      // Автомобильный светофор (в т. ч. с дополнительным crossing=traffic_signals) — приоритетный.
      carSignals.push(node);
    } else if (highway === 'crossing' && tags.crossing === 'traffic_signals') {
      pedSignals.push(node);
    } else if (highway === 'stop') {
      stops.push(node);
    } else if (tags.railway === 'signal') {
      railSignals.push(node);
    } else if (highway === 'give_way') {
      giveWays.push(node);
    }
  }
  for (const list of [carSignals, pedSignals, stops, railSignals, giveWays]) {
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
  run(pedKept, (node) => resolveRoadNode(node, 'light', roads));
  run(stops, (node) => resolveRoadNode(node, 'stop', roads));
  run(railsUnique.kept, (node) => resolveRailNode(node, rails));
  run(giveWays, (node) => resolveRoadNode(node, 'give', roads));

  for (const fixture of fixtures) {
    stats.fixtures++;
    if (fixture.kind === 'light') stats.trafficLights++;
    else if (fixture.kind === 'rail') stats.railSignals++;
    else if (fixture.kind === 'stop') stats.stopSigns++;
    else stats.giveWaySigns++;
    if (fixture.stopLine) stats.stopLines++;
    if (fixture.doubleSided) stats.centered++;
  }
  return { fixtures, stats };
}

function fixtureSignature(fixtures: Fixture[]): string {
  const parts: string[] = [];
  for (const f of fixtures) {
    parts.push([
      f.kind,
      f.x.toFixed(2),
      f.z.toFixed(2),
      f.facing.toFixed(3),
      f.doubleSided ? 'd' : 's',
      f.stopLine
        ? [f.stopLine.x.toFixed(2), f.stopLine.z.toFixed(2), f.stopLine.angle.toFixed(3), f.stopLine.length.toFixed(2)].join(',')
        : '',
    ].join(':'));
  }
  return parts.join('|');
}

const UP = new THREE.Vector3(0, 1, 0);

function matrixAt(x: number, y: number, z: number, ry: number, sx: number, sy: number, sz: number): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromAxisAngle(UP, ry),
    new THREE.Vector3(sx, sy, sz),
  );
}

interface LightSpec {
  poleH: number;
  poleR: number;
  headY: number;
  headW: number;
  headH: number;
  headD: number;
  lensR: number;
  lensGap: number;
  backW: number;
  backH: number;
}

const LIGHT_SPEC: LightSpec = {
  poleH: 3.55,
  poleR: 0.095,
  headY: 3.2,
  headW: 0.5,
  headH: 1.25,
  headD: 0.28,
  lensR: 0.155,
  lensGap: 0.385,
  backW: 0.66,
  backH: 1.42,
};

const RAIL_SPEC: LightSpec = {
  poleH: 3.4,
  poleR: 0.09,
  headY: 3.08,
  headW: 0.46,
  headH: 1.12,
  headD: 0.24,
  lensR: 0.135,
  lensGap: 0.345,
  backW: 0.6,
  backH: 1.28,
};

const SIGN_POLE_H = 2.4;
const SIGN_POLE_R = 0.048;
const SIGN_CARD_Y = 2.02;
const SIGN_CARD_Z = 0.066;

function drawStopCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  // Локальная система слоя (X восток, Y вверх, Z север) левовинтовая,
  // поэтому текстуры знаков с надписями готовим зеркально по горизонтали.
  ctx.translate(canvas.width, 0);
  ctx.scale(-1, 1);
  // Красный восьмиугольник с белой каймой и надписью STOP.
  const cx = 128;
  const cy = 128;
  const outer = 124;
  const inner = 103;
  const octagon = (radius: number): void => {
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const a = Math.PI / 8 + (i * Math.PI) / 4;
      const x = cx + Math.cos(a) * radius;
      const y = cy + Math.sin(a) * radius;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  };
  octagon(outer);
  ctx.fillStyle = '#d21f2b';
  ctx.fill();
  octagon(inner);
  ctx.lineWidth = 9;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '900 64px Arial, Helvetica, sans-serif';
  ctx.fillText('STOP', cx, cy + 4, 168);
  return canvas;
}

function drawGiveWayCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  // Перевёрнутый треугольник: белое поле, красная кайма (знак 2.4).
  ctx.lineJoin = 'round';
  ctx.lineWidth = 14;
  ctx.strokeStyle = '#d21f2b';
  ctx.fillStyle = '#d21f2b';
  ctx.beginPath();
  ctx.moveTo(128, 36);
  ctx.lineTo(234, 216);
  ctx.lineTo(22, 216);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#fbfaf2';
  ctx.beginPath();
  ctx.moveTo(128, 76);
  ctx.lineTo(208, 203);
  ctx.lineTo(48, 203);
  ctx.closePath();
  ctx.fill();
  return canvas;
}

/** Серая изнанка знака «Уступите дорогу» (тот же силуэт треугольника). */
function drawGiveWayBackCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  ctx.lineJoin = 'round';
  ctx.lineWidth = 14;
  ctx.strokeStyle = '#7c848f';
  ctx.fillStyle = '#7c848f';
  ctx.beginPath();
  ctx.moveTo(128, 34);
  ctx.lineTo(236, 217);
  ctx.lineTo(20, 217);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.lineWidth = 6;
  ctx.strokeStyle = '#6a727d';
  ctx.beginPath();
  ctx.moveTo(128, 68);
  ctx.lineTo(212, 206);
  ctx.lineTo(44, 206);
  ctx.closePath();
  ctx.stroke();
  return canvas;
}

/** Серая изнанка STOP (восьмиугольник). */
function drawStopBackCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const cx = 128;
  const cy = 128;
  const octagon = (radius: number): void => {
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const a = Math.PI / 8 + (i * Math.PI) / 4;
      const x = cx + Math.cos(a) * radius;
      const y = cy + Math.sin(a) * radius;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  };
  octagon(126);
  ctx.fillStyle = '#7c848f';
  ctx.fill();
  octagon(108);
  ctx.lineWidth = 5;
  ctx.strokeStyle = '#6a727d';
  ctx.stroke();
  return canvas;
}

function drawGlowCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const gradient = ctx.createRadialGradient(32, 32, 2, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255,255,255,0.95)');
  gradient.addColorStop(0.32, 'rgba(255,255,255,0.55)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);
  return canvas;
}

function canvasTexture(canvas: HTMLCanvasElement): THREE.CanvasTexture {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

export class Signals3DLayer implements CustomLayerInterface {
  readonly id = 'signals-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private root = new THREE.Group();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private signature: string | null = null;
  private visible = true;
  private dynamic: THREE.InstancedMesh[] = [];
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
    centered: 0,
    fixtures: 0,
  };

  private readonly geos: Record<string, THREE.BufferGeometry>;
  private readonly mats: Record<string, THREE.MeshBasicMaterial>;
  private readonly textures: THREE.CanvasTexture[];

  constructor() {
    const unit = this.origin.meterInMercatorCoordinateUnits();
    // Локально внутри root: X — восток, Y — вверх, Z — север (в метрах).
    this.root.rotation.x = Math.PI / 2;
    this.root.scale.setScalar(unit);
    this.scene.add(this.root);

    this.geos = {
      cyl: new THREE.CylinderGeometry(1, 1, 1, 10),
      box: new THREE.BoxGeometry(1, 1, 1),
      circle: new THREE.CircleGeometry(1, 24),
      plane: new THREE.PlaneGeometry(1, 1),
      ground: new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    };

    const stopTex = canvasTexture(drawStopCanvas());
    const giveTex = canvasTexture(drawGiveWayCanvas());
    const stopBackTex = canvasTexture(drawStopBackCanvas());
    const giveBackTex = canvasTexture(drawGiveWayBackCanvas());
    const glowTex = canvasTexture(drawGlowCanvas());
    this.textures = [stopTex, giveTex, stopBackTex, giveBackTex, glowTex];

    // Проекция MapLibre переворачивает обход вершин, поэтому все материалы двусторонние:
    // так грани и плоскости видны с той стороны, куда смотрит водитель.
    const basic = (params: THREE.MeshBasicMaterialParameters): THREE.MeshBasicMaterial =>
      new THREE.MeshBasicMaterial({ toneMapped: false, side: THREE.DoubleSide, ...params });
    const glow = (color: number): THREE.MeshBasicMaterial => basic({
      color,
      map: glowTex,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    this.mats = {
      pole: basic({ color: 0x0d1014 }),
      signPole: basic({ color: 0x5c6470 }),
      backplate: basic({ color: 0x0b0e13 }),
      head: basic({ color: 0x1b2029 }),
      visor: basic({ color: 0x05070a }),
      red: basic({ color: 0xff3545 }),
      yellow: basic({ color: 0xffd21f }),
      green: basic({ color: 0x35f07a }),
      glowRed: glow(0xff3545),
      glowYellow: glow(0xffd21f),
      glowGreen: glow(0x35f07a),
      stopLine: basic({ color: 0xf5f8fb }),
      stopSign: basic({ map: stopTex, alphaTest: 0.5 }),
      giveSign: basic({ map: giveTex, alphaTest: 0.5 }),
      stopBack: basic({ map: stopBackTex, alphaTest: 0.5 }),
      giveBack: basic({ map: giveBackTex, alphaTest: 0.5 }),
    };
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
  }

  onRemove(): void {
    this.clearDynamic();
    this.root.clear();
    if (this.renderer) this.renderer.dispose();
    for (const geo of Object.values(this.geos)) geo.dispose();
    for (const mat of Object.values(this.mats)) mat.dispose();
    for (const tex of this.textures) tex.dispose();
    this.signature = null;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.scene.visible = visible;
    this.map?.triggerRepaint();
  }

  getStats(): SignalsStats {
    return { ...this.statsValue };
  }

  setData(data: OsmData): void {
    const { fixtures, stats } = collectFixtures(data);
    this.statsValue = stats;
    const signature = fixtureSignature(fixtures);
    if (signature === this.signature) return;
    this.signature = signature;
    this.clearDynamic();
    this.root.clear();
    this.build(fixtures);
    this.map?.triggerRepaint();
  }

  private clearDynamic(): void {
    for (const mesh of this.dynamic) {
      this.root.remove(mesh);
      mesh.dispose();
    }
    this.dynamic = [];
  }

  private addInstanced(geo: THREE.BufferGeometry, mat: THREE.Material, matrices: THREE.Matrix4[], renderOrder = 0): void {
    if (matrices.length === 0) return;
    const mesh = new THREE.InstancedMesh(geo, mat, matrices.length);
    for (let i = 0; i < matrices.length; i++) mesh.setMatrixAt(i, matrices[i]);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    this.dynamic.push(mesh);
    this.root.add(mesh);
  }

  private build(fixtures: Fixture[]): void {
    const poles: THREE.Matrix4[] = [];
    const signPoles: THREE.Matrix4[] = [];
    const backplates: THREE.Matrix4[] = [];
    const heads: THREE.Matrix4[] = [];
    const visors: THREE.Matrix4[] = [];
    const red: THREE.Matrix4[] = [];
    const yellow: THREE.Matrix4[] = [];
    const green: THREE.Matrix4[] = [];
    const glowRed: THREE.Matrix4[] = [];
    const glowYellow: THREE.Matrix4[] = [];
    const glowGreen: THREE.Matrix4[] = [];
    const stopFront: THREE.Matrix4[] = [];
    const stopBackText: THREE.Matrix4[] = [];
    const giveFront: THREE.Matrix4[] = [];
    const giveBackText: THREE.Matrix4[] = [];
    const stopBackGray: THREE.Matrix4[] = [];
    const giveBackGray: THREE.Matrix4[] = [];
    const stopLines: THREE.Matrix4[] = [];

    for (const f of fixtures) {
      const base = matrixAt(f.x, 0, f.z, f.facing, 1, 1, 1);
      const put = (
        list: THREE.Matrix4[],
        lx: number,
        ly: number,
        lz: number,
        ry: number,
        sx: number,
        sy: number,
        sz: number,
      ): void => {
        list.push(base.clone().multiply(matrixAt(lx, ly, lz, ry, sx, sy, sz)));
      };

      if (f.kind === 'light' || f.kind === 'rail') {
        const spec = f.kind === 'rail' ? RAIL_SPEC : LIGHT_SPEC;
        put(poles, 0, spec.poleH / 2, 0, 0, spec.poleR, spec.poleH, spec.poleR);
        put(backplates, 0, spec.headY, 0, 0, spec.backW, spec.backH, 0.04);
        put(heads, 0, spec.headY, 0, 0, spec.headW, spec.headH, spec.headD);
        const sides = f.doubleSided ? [1, -1] : [1];
        const lensLists = [red, yellow, green];
        const glowLists = [glowRed, glowYellow, glowGreen];
        const offsets = [spec.lensGap, 0, -spec.lensGap];
        for (const side of sides) {
          const ry = side === 1 ? 0 : Math.PI;
          const lensZ = side * (spec.headD / 2 + 0.014);
          const glowZ = side * (spec.headD / 2 + 0.006);
          const visorZ = side * (spec.headD / 2 + 0.1);
          for (let k = 0; k < 3; k++) {
            const y = spec.headY + offsets[k];
            put(lensLists[k], 0, y, lensZ, ry, spec.lensR, spec.lensR, 1);
            put(glowLists[k], 0, y, glowZ, ry, spec.lensR * 1.8, spec.lensR * 1.8, 1);
            put(visors, 0, y + spec.lensR + 0.075, visorZ, 0, spec.lensR * 2.6, 0.03, 0.18);
          }
        }
      } else {
        const give = f.kind === 'give';
        const size = give ? 1.14 : 1.0;
        put(signPoles, 0, SIGN_POLE_H / 2, 0, 0, SIGN_POLE_R, SIGN_POLE_H, SIGN_POLE_R);
        const frontList = give ? giveFront : stopFront;
        put(frontList, 0, SIGN_CARD_Y, SIGN_CARD_Z, 0, size, size, 1);
        if (f.doubleSided) {
          put(give ? giveBackText : stopBackText, 0, SIGN_CARD_Y, -SIGN_CARD_Z, Math.PI, size, size, 1);
        } else {
          put(give ? giveBackGray : stopBackGray, 0, SIGN_CARD_Y, -SIGN_CARD_Z, Math.PI, size, size, 1);
        }
      }
      if (f.stopLine) {
        const sl = f.stopLine;
        stopLines.push(
          new THREE.Matrix4().compose(
            new THREE.Vector3(sl.x, STOP_LINE_Y, sl.z),
            new THREE.Quaternion().setFromAxisAngle(UP, sl.angle),
            new THREE.Vector3(sl.length, 1, sl.thick),
          ),
        );
      }
    }

    this.addInstanced(this.geos.cyl, this.mats.pole, poles);
    this.addInstanced(this.geos.cyl, this.mats.signPole, signPoles);
    this.addInstanced(this.geos.box, this.mats.backplate, backplates);
    this.addInstanced(this.geos.box, this.mats.head, heads);
    this.addInstanced(this.geos.box, this.mats.visor, visors);
    this.addInstanced(this.geos.circle, this.mats.red, red);
    this.addInstanced(this.geos.circle, this.mats.yellow, yellow);
    this.addInstanced(this.geos.circle, this.mats.green, green);
    this.addInstanced(this.geos.circle, this.mats.glowRed, glowRed, 2);
    this.addInstanced(this.geos.circle, this.mats.glowYellow, glowYellow, 2);
    this.addInstanced(this.geos.circle, this.mats.glowGreen, glowGreen, 2);
    this.addInstanced(this.geos.plane, this.mats.stopSign, stopFront);
    this.addInstanced(this.geos.plane, this.mats.stopSign, stopBackText);
    this.addInstanced(this.geos.plane, this.mats.stopBack, stopBackGray);
    this.addInstanced(this.geos.plane, this.mats.giveSign, giveFront);
    this.addInstanced(this.geos.plane, this.mats.giveSign, giveBackText);
    this.addInstanced(this.geos.plane, this.mats.giveBack, giveBackGray);
    this.addInstanced(this.geos.ground, this.mats.stopLine, stopLines);
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible) return;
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
