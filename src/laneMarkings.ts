import type { Feature, LineString, MultiLineString } from 'geojson';
import type { LonLat, OsmData, OsmNode, OsmWay } from './osm/types';
import { DRIVABLE_ROAD_HIGHWAY_CLASSES, roadOnewayDirection, roadProfileForWay, type RoadProfile } from './roadStyle';
import { offsetLineLonLat } from './osm/geo';

/** Обозначения поворотов полосы (turn:lanes / turn:lanes:forward / turn:lanes:backward). */
export interface LaneTurnFlags {
  left: 'left' | 'slight_left' | 'sharp_left' | null;
  right: 'right' | 'slight_right' | 'sharp_right' | null;
  through: boolean;
  uturn: boolean;
}

const ARROW_LENGTH_M = 5.2;
const ARROW_HALF_LENGTH_M = ARROW_LENGTH_M / 2;
/** На сколько метров до узла (светофора/перекрёстка) ставим ряд стрелок. */
const ARROW_BEFORE_NODE_M = 16;
/** Минимальный запас до узла и до начала way, м. */
const ARROW_NODE_CLEARANCE_M = 0.6;
const ARROW_ROWS_MIN_GAP_M = ARROW_LENGTH_M + 1.2;

const NORMALIZE_TURN: Record<string, string> = {
  left: 'left', sharp_left: 'sharp_left', slight_left: 'slight_left', slide_left: 'slight_left',
  right: 'right', sharp_right: 'sharp_right', slight_right: 'slight_right', slide_right: 'slight_right',
  merge_to_left: 'slight_left', merge_to_right: 'slight_right',
  through: 'through', straight: 'through', none: 'through',
  reverse: 'reverse', uturn: 'reverse', u_turn: 'reverse',
};

/** Разобрать значение turn:lanes в список полос (слева направо) с наборами токенов. */
export function parseTurnLanes(raw: string | undefined): string[][] | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const lanes: string[][] = [];
  for (const laneText of text.split('|')) {
    const tokens: string[] = [];
    for (const part of laneText.split(';')) {
      const token = NORMALIZE_TURN[part.trim().toLowerCase()];
      if (token && !tokens.includes(token)) tokens.push(token);
    }
    if (tokens.length === 0) tokens.push('through');
    lanes.push(tokens);
  }
  return lanes.length > 0 ? lanes : null;
}

export function turnFlags(tokens: string[]): LaneTurnFlags {
  const flags: LaneTurnFlags = { left: null, right: null, through: false, uturn: false };
  for (const token of tokens) {
    if (token === 'left' || token === 'slight_left' || token === 'sharp_left') {
      if (!flags.left || token === 'slight_left' || (token === 'left' && flags.left === 'sharp_left')) flags.left = token as LaneTurnFlags['left'];
    } else if (token === 'right' || token === 'slight_right' || token === 'sharp_right') {
      if (!flags.right || token === 'slight_right' || (token === 'right' && flags.right === 'sharp_right')) flags.right = token as LaneTurnFlags['right'];
    } else if (token === 'through') flags.through = true;
    else if (token === 'reverse') flags.uturn = true;
  }
  return flags;
}

/** Тип стрелки для отладки/свойств. */
export function arrowKindFor(tokens: string[]): string {
  const f = turnFlags(tokens);
  const parts: string[] = [];
  if (f.uturn) parts.push('uturn');
  if (f.left) parts.push(f.left);
  if (f.through) parts.push('through');
  if (f.right) parts.push(f.right);
  return parts.join('+') || 'through';
}

// ── Геометрия стрелок в локальных координатах (x — вперёд, y — вправо), метры ──

interface LocalPoint { x: number; y: number; }

function lerp(a: LocalPoint, b: LocalPoint, t: number): LocalPoint {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

function quadPath(a: LocalPoint, c: LocalPoint, b: LocalPoint, steps = 7): LocalPoint[] {
  const out: LocalPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    out.push({
      x: u * u * a.x + 2 * u * t * c.x + t * t * b.x,
      y: u * u * a.y + 2 * u * t * c.y + t * t * b.y,
    });
  }
  return out;
}

function withArrowHead(tip: LocalPoint, dir: LocalPoint, headLength = 1.15, headHalf = 0.54): LocalPoint[][] {
  const len = Math.hypot(dir.x, dir.y) || 1;
  const dx = dir.x / len;
  const dy = dir.y / len;
  // Перпендикуляр к направлению стрелки.
  const px = -dy;
  const py = dx;
  const wing1: LocalPoint = { x: tip.x - dx * headLength - px * headHalf, y: tip.y - dy * headLength - py * headHalf };
  const wing2: LocalPoint = { x: tip.x - dx * headLength + px * headHalf, y: tip.y - dy * headLength + py * headHalf };
  return [[wing1, tip, wing2]];
}

function straightArrowPaths(): LocalPoint[][] {
  const tail: LocalPoint = { x: -ARROW_HALF_LENGTH_M, y: 0 };
  const tip: LocalPoint = { x: ARROW_HALF_LENGTH_M, y: 0 };
  return [[tail, tip], ...withArrowHead(tip, { x: 1, y: 0 })];
}

function turnOnlyArrowPaths(side: -1 | 1, bend: 'slight' | 'normal' | 'sharp'): LocalPoint[][] {
  const lat = bend === 'slight' ? 0.55 : bend === 'sharp' ? 1.28 : 0.98;
  const start: LocalPoint = { x: -ARROW_HALF_LENGTH_M, y: 0 };
  const stemEnd: LocalPoint = { x: -0.35, y: 0 };
  const control: LocalPoint = { x: 0.55, y: side * lat * 0.25 };
  const tip: LocalPoint = { x: 1.95, y: side * lat };
  const curve = quadPath(stemEnd, control, tip, 8);
  const beforeTip = curve[curve.length - 2] ?? stemEnd;
  return [[start, stemEnd], curve, ...withArrowHead(tip, { x: tip.x - beforeTip.x, y: tip.y - beforeTip.y })];
}

function branchPath(side: -1 | 1, bend: 'slight' | 'normal' | 'sharp'): LocalPoint[][] {
  const lat = bend === 'slight' ? 0.55 : bend === 'sharp' ? 1.28 : 0.98;
  const start: LocalPoint = { x: -0.75, y: 0 };
  const control: LocalPoint = { x: -0.25, y: side * lat * 0.75 };
  const tip: LocalPoint = { x: 1.35, y: side * lat };
  const curve = quadPath(start, control, tip, 7);
  const beforeTip = curve[curve.length - 2] ?? start;
  return [curve, ...withArrowHead(tip, { x: tip.x - beforeTip.x, y: tip.y - beforeTip.y })];
}

function uturnPaths(): LocalPoint[][] {
  const start: LocalPoint = { x: -ARROW_HALF_LENGTH_M, y: 0 };
  const stemEnd: LocalPoint = { x: 0.75, y: 0 };
  const control: LocalPoint = { x: 0.6, y: -1.35 };
  const tip: LocalPoint = { x: -0.7, y: -1.0 };
  const curve = quadPath(stemEnd, control, tip, 9);
  const beforeTip = curve[curve.length - 2] ?? stemEnd;
  return [[start, stemEnd], curve, ...withArrowHead(tip, { x: tip.x - beforeTip.x, y: tip.y - beforeTip.y })];
}

/**
 * Строгий поворот на 90° (для restriction=only_right_turn / only_left_turn):
 * стержень вперёд и перпендикулярная ветвь с наконечником строго вправо/влево.
 */
function strictTurn90Paths(side: -1 | 1): LocalPoint[][] {
  const start: LocalPoint = { x: -2.2, y: 0 };
  const corner: LocalPoint = { x: 1.0, y: 0 };
  const tip: LocalPoint = { x: 1.0, y: side * 0.66 };
  return [[start, corner, tip], ...withArrowHead(tip, { x: 0, y: side }, 0.56, 0.38)];
}

export type RestrictionArrowKind = 'right90' | 'left90' | 'straight' | 'uturn';

export function restrictionArrowPaths(kind: RestrictionArrowKind): LocalPoint[][] {
  if (kind === 'right90') return strictTurn90Paths(1);
  if (kind === 'left90') return strictTurn90Paths(-1);
  if (kind === 'straight') return straightArrowPaths();
  return uturnPaths();
}

function restrictionArrowFromValue(raw: string | undefined): RestrictionArrowKind | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === 'only_right_turn') return 'right90';
  if (v === 'only_left_turn') return 'left90';
  if (v === 'only_straight_on') return 'straight';
  if (v === 'only_u_turn') return 'uturn';
  return null;
}

/** only_*-рестрикшен отношения: from-way → via-node → to-way. */
function collectOnlyRestrictions(data: OsmData): Map<number, Array<{ nodeId: number; arrow: RestrictionArrowKind }>> {
  const out = new Map<number, Array<{ nodeId: number; arrow: RestrictionArrowKind }>>();
  for (const rel of data.relations.values()) {
    const type = (rel.tags.type ?? '').trim().toLowerCase();
    if (type !== 'restriction' && !type.startsWith('restriction:')) continue;
    let value: RestrictionArrowKind | null = restrictionArrowFromValue(rel.tags.restriction);
    if (!value) {
      for (const [key, raw] of Object.entries(rel.tags)) {
        if (!key.startsWith('restriction:')) continue;
        const found = restrictionArrowFromValue(raw);
        if (found) { value = found; break; }
      }
    }
    if (!value) continue;
    const from = rel.members.find((m) => m.type === 'way' && m.role === 'from');
    const viaNodes = rel.members.filter((m) => m.type === 'node' && m.role === 'via');
    const hasTo = rel.members.some((m) => m.type === 'way' && m.role === 'to');
    if (!from || viaNodes.length !== 1 || !hasTo) continue;
    const nodeId = viaNodes[0].ref;
    let list = out.get(from.ref);
    if (!list) { list = []; out.set(from.ref, list); }
    if (!list.some((item) => item.nodeId === nodeId && item.arrow === value)) list.push({ nodeId, arrow: value });
  }
  return out;
}

/** Линии стрелки в локальных координатах для данного набора указаний поворотов. */
export function arrowPathsForTokens(tokens: string[]): LocalPoint[][] {
  const flags = turnFlags(tokens);
  const paths: LocalPoint[][] = [];
  if (flags.uturn) {
    paths.push(...uturnPaths());
    if (!flags.through && !flags.left && !flags.right) return paths;
  }
  const hasBranch = !!(flags.left || flags.right);
  if (flags.through || (!hasBranch && !flags.uturn)) {
    paths.push(...straightArrowPaths());
    if (flags.left) paths.push(...branchPath(-1, flags.left === 'slight_left' ? 'slight' : flags.left === 'sharp_left' ? 'sharp' : 'normal'));
    if (flags.right) paths.push(...branchPath(1, flags.right === 'slight_right' ? 'slight' : flags.right === 'sharp_right' ? 'sharp' : 'normal'));
    return paths;
  }
  if (flags.left && flags.right) {
    // Только налево и направо: общий короткий стержень и две ветви.
    const start: LocalPoint = { x: -ARROW_HALF_LENGTH_M, y: 0 };
    const fork: LocalPoint = { x: -0.55, y: 0 };
    paths.push([start, fork]);
    const leftTip: LocalPoint = { x: 1.45, y: -1.0 };
    const rightTip: LocalPoint = { x: 1.45, y: 1.0 };
    const lc = quadPath(fork, { x: -0.2, y: -1.0 }, leftTip, 7);
    const rc = quadPath(fork, { x: -0.2, y: 1.0 }, rightTip, 7);
    paths.push(lc, ...withArrowHead(leftTip, { x: leftTip.x - lc[lc.length - 2].x, y: leftTip.y - lc[lc.length - 2].y }));
    paths.push(rc, ...withArrowHead(rightTip, { x: rightTip.x - rc[rc.length - 2].x, y: rightTip.y - rc[rc.length - 2].y }));
    return paths;
  }
  if (flags.left) {
    const bend = flags.left === 'slight_left' ? 'slight' : flags.left === 'sharp_left' ? 'sharp' : 'normal';
    paths.push(...turnOnlyArrowPaths(-1, bend));
  }
  if (flags.right) {
    const bend = flags.right === 'slight_right' ? 'slight' : flags.right === 'sharp_right' ? 'sharp' : 'normal';
    paths.push(...turnOnlyArrowPaths(1, bend));
  }
  return paths;
}

// ── Геометрия дорог и перекрёстков ──

function isArrowRoad(way: OsmWay): boolean {
  const hw = (way.tags.highway ?? '').trim().toLowerCase();
  return DRIVABLE_ROAD_HIGHWAY_CLASSES.has(hw) && hw !== 'service';
}

function hasTurnTags(tags: Record<string, string>): boolean {
  return !!((tags['turn:lanes'] ?? '').trim() || (tags['turn:lanes:forward'] ?? '').trim() || (tags['turn:lanes:backward'] ?? '').trim());
}

function dirEastNorth(a: OsmNode, b: OsmNode, kx: number, ky: number): { x: number; y: number } | null {
  const dx = (b.lon - a.lon) * kx;
  const dy = (b.lat - a.lat) * ky;
  const len = Math.hypot(dx, dy);
  if (len < 0.05) return null;
  return { x: dx / len, y: dy / len };
}

interface WayNodeRef { way: OsmWay; index: number; }

function isIntersectionWithNonServiceStreet(
  way: OsmWay,
  index: number,
  nodeId: number,
  node: OsmNode,
  waysAtNode: Map<number, WayNodeRef[]>,
  data: OsmData,
  kx: number,
  ky: number,
): boolean {
  const refs = waysAtNode.get(nodeId);
  if (!refs || refs.length <= 1) return false;
  const awayDirs = (ref: WayNodeRef): Array<{ x: number; y: number }> => {
    const out: Array<{ x: number; y: number }> = [];
    for (const off of [-1, 1]) {
      const ni = ref.index + off;
      const neighborId = ref.way.nodes[ni];
      if (neighborId === undefined) continue;
      const neighbor = data.nodes.get(neighborId);
      if (!neighbor) continue;
      const dir = dirEastNorth(node, neighbor, kx, ky);
      if (dir) out.push(dir);
    }
    return out;
  };
  const curDirs = awayDirs({ way, index });
  if (curDirs.length === 0) return false;
  // Продолжение той же улицы (другой way почти по прямой) перекрёстком не считаем.
  const COLLINEAR_DOT = -0.82; // угол отклонения от прямой < ~35°
  for (const ref of refs) {
    if (ref.way.id === way.id) continue;
    const otherDirs = awayDirs(ref);
    for (const od of otherDirs) {
      let collinear = false;
      for (const cd of curDirs) {
        if (od.x * cd.x + od.y * cd.y <= COLLINEAR_DOT) { collinear = true; break; }
      }
      if (!collinear) return true;
    }
  }
  return false;
}

interface WayGeometry {
  nodes: OsmNode[];
  cum: number[];
  total: number;
  kx: number;
  ky: number;
}

function buildWayGeometry(way: OsmWay, data: OsmData): WayGeometry | null {
  const nodes: OsmNode[] = [];
  for (const id of way.nodes) {
    const node = data.nodes.get(id);
    if (!node) return null; // индексы geom.nodes должны совпадать с way.nodes
    nodes.push(node);
  }
  if (nodes.length < 2) return null;
  const lat0 = nodes.reduce((s, n) => s + n.lat, 0) / nodes.length;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  const cum = [0];
  for (let i = 1; i < nodes.length; i++) {
    const dx = (nodes[i].lon - nodes[i - 1].lon) * kx;
    const dy = (nodes[i].lat - nodes[i - 1].lat) * ky;
    cum.push(cum[i - 1] + Math.hypot(dx, dy));
  }
  const total = cum[cum.length - 1];
  if (total <= 0.01) return null;
  return { nodes, cum, total, kx, ky };
}

/** Точка и единичное направление (вперёд по возрастанию индекса) на расстоянии s от начала way. */
function pointAlong(geom: WayGeometry, s: number): { node: OsmNode; dirX: number; dirY: number; lat: number; lon: number } {
  const clamped = Math.max(0, Math.min(geom.total, s));
  let k = 0;
  while (k < geom.cum.length - 2 && geom.cum[k + 1] < clamped) k++;
  const a = geom.nodes[k];
  const b = geom.nodes[k + 1];
  const segLen = Math.max(1e-9, geom.cum[k + 1] - geom.cum[k]);
  const t = Math.max(0, Math.min(1, (clamped - geom.cum[k]) / segLen));
  const dx = (b.lon - a.lon) * geom.kx;
  const dy = (b.lat - a.lat) * geom.ky;
  const len = Math.hypot(dx, dy) || 1;
  return {
    node: a,
    dirX: dx / len,
    dirY: dy / len,
    lon: a.lon + (b.lon - a.lon) * t,
    lat: a.lat + (b.lat - a.lat) * t,
  };
}

interface DirectionTurnPlan {
  laneDir: 1 | -1;
  turns: string[][];
}

function fitArrowRails(
  geom: WayGeometry,
  centerS: number,
  laneDir: 1 | -1,
  turns: string[][],
  profile: RoadProfile,
  leftHandTraffic: boolean,
  wayId: number,
): Array<{ lane: number; turn: string; feature: Feature<MultiLineString> }> | null {
  if (centerS < ARROW_HALF_LENGTH_M + 0.05 || centerS > geom.total - ARROW_HALF_LENGTH_M - 0.05) return null;
  const p = pointAlong(geom, centerS);
  const travelX = laneDir * p.dirX;
  const travelY = laneDir * p.dirY;
  const rightX = travelY; // правая нормаль к (восток, север): (север, -восток)
  const rightY = -travelX;
  const m = turns.length;
  const halfWidth = profile.widthM / 2;
  // Полосы одинаковой ширины; полоса маршрута/стрелки отсчитывается от правого края
  // проезжей части, поэтому при несимметричных полосах лишние уходят за ось.
  const spacing = Math.min(profile.laneWidthM, profile.widthM / Math.max(1, m));
  const laneOffsetAlongRight = (j: number): number => halfWidth - spacing / 2 - (m - 1 - j) * spacing;
  const out: Array<{ lane: number; turn: string; feature: Feature<MultiLineString> }> = [];
  for (let j = 0; j < m; j++) {
    const tokens = turns[j];
    const paths = arrowPathsForTokens(tokens);
    if (paths.length === 0) continue;
    const lateral = laneOffsetAlongRight(j);
    // На левостороннем движении полоса маршрута/стрелки зеркальна: крайняя полоса у левого края.
    const lateralSide = leftHandTraffic ? -lateral : lateral;
    const toLonLat = (pt: LocalPoint): LonLat => [
      p.lon + (pt.x * travelX + (lateralSide + pt.y) * rightX) / geom.kx,
      p.lat + (pt.x * travelY + (lateralSide + pt.y) * rightY) / geom.ky,
    ];
    const lines = paths.map((path) => path.map(toLonLat));
    if (lines.length === 0) continue;
    out.push({
      lane: j,
      turn: tokens.join(';'),
      feature: {
        type: 'Feature',
        geometry: { type: 'MultiLineString', coordinates: lines },
        properties: { kind: 'arrow', wayId, lane: j, turn: tokens.join(';'), arrow: arrowKindFor(tokens) },
      },
    });
  }
  return out.length > 0 ? out : null;
}

function fitRestrictionRails(
  geom: WayGeometry,
  centerS: number,
  laneDir: 1 | -1,
  arrowKind: RestrictionArrowKind,
  laneCount: number,
  profile: RoadProfile,
  leftHandTraffic: boolean,
  wayId: number,
): Feature<MultiLineString>[] {
  if (centerS < ARROW_HALF_LENGTH_M + 0.05 || centerS > geom.total - ARROW_HALF_LENGTH_M - 0.05) return [];
  const p = pointAlong(geom, centerS);
  const travelX = laneDir * p.dirX;
  const travelY = laneDir * p.dirY;
  const rightX = travelY;
  const rightY = -travelX;
  const m = Math.max(1, Math.floor(laneCount));
  const halfWidth = profile.widthM / 2;
  const ownHalf = profile.oneway === 0 ? profile.widthM / 2 : profile.widthM;
  const spacing = Math.min(profile.laneWidthM, ownHalf / m);
  const paths = restrictionArrowPaths(arrowKind);
  const out: Feature<MultiLineString>[] = [];
  for (let j = 0; j < m; j++) {
    const lateral = halfWidth - spacing / 2 - (m - 1 - j) * spacing;
    const lateralSide = leftHandTraffic ? -lateral : lateral;
    const toLonLat = (pt: LocalPoint): LonLat => [
      p.lon + (pt.x * travelX + (lateralSide + pt.y) * rightX) / geom.kx,
      p.lat + (pt.x * travelY + (lateralSide + pt.y) * rightY) / geom.ky,
    ];
    const lines = paths.map((path) => path.map(toLonLat));
    out.push({
      type: 'Feature',
      geometry: { type: 'MultiLineString', coordinates: lines },
      properties: { kind: 'arrow', wayId, lane: j, turn: arrowKind, arrow: arrowKind, restriction: 1 },
    });
  }
  return out;
}

/** Собрать разметку стрелок поворотов перед светофорами и перекрёстками с не-service улицами. */
export function buildTurnLaneArrows(
  data: OsmData,
  options?: { skipWayIds?: ReadonlySet<number>; leftHandTraffic?: boolean },
): Feature<MultiLineString>[] {
  const skip = options?.skipWayIds;
  const leftHand = !!options?.leftHandTraffic;
  const features: Feature<MultiLineString>[] = [];
  const waysAtNode = new Map<number, WayNodeRef[]>();
  const arrowWays: OsmWay[] = [];
  for (const way of data.ways.values()) {
    if (!isArrowRoad(way)) continue;
    arrowWays.push(way);
    const seen = new Set<number>();
    for (let i = 0; i < way.nodes.length; i++) {
      const nodeId = way.nodes[i];
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      let refs = waysAtNode.get(nodeId);
      if (!refs) { refs = []; waysAtNode.set(nodeId, refs); }
      refs.push({ way, index: i });
    }
  }
  for (const way of arrowWays) {
    if (skip?.has(way.id)) continue;
    const tags = way.tags;
    if (!hasTurnTags(tags)) continue;
    const profile = roadProfileForWay(tags);
    if (!(profile.widthM > 0) || !(profile.laneWidthM > 0)) continue;
    const geom = buildWayGeometry(way, data);
    if (!geom) continue;
    const oneway = roadOnewayDirection(tags);
    const fwdRaw = parseTurnLanes(tags['turn:lanes:forward']) ?? (oneway > 0 ? parseTurnLanes(tags['turn:lanes']) : null);
    const bwdRaw = parseTurnLanes(tags['turn:lanes:backward']) ?? (oneway < 0 ? parseTurnLanes(tags['turn:lanes']) : null);
    const plans: DirectionTurnPlan[] = [];
    if (fwdRaw && oneway !== -1) plans.push({ laneDir: 1, turns: fwdRaw });
    if (bwdRaw && oneway !== 1) plans.push({ laneDir: -1, turns: bwdRaw });
    if (plans.length === 0) continue;
    const triggerNodes: number[] = [];
    for (let i = 0; i < geom.nodes.length; i++) {
      const node = geom.nodes[i];
      const isSignal = (node.tags.highway ?? '').trim().toLowerCase() === 'traffic_signals';
      const kx = geom.kx;
      const ky = geom.ky;
      const isCross = !isSignal && isIntersectionWithNonServiceStreet(way, i, node.id, node, waysAtNode, data, kx, ky);
      if (isSignal || isCross) triggerNodes.push(i);
    }
    if (triggerNodes.length === 0) continue;
    for (const plan of plans) {
      const laneDir = plan.laneDir;
      const placedS: number[] = [];
      const ordered = laneDir === 1 ? [...triggerNodes] : [...triggerNodes].reverse();
      for (const trig of ordered) {
        const trigS = geom.cum[trig];
        const approachLen = laneDir === 1 ? trigS : geom.total - trigS;
        if (approachLen < ARROW_LENGTH_M + 0.5) continue;
        const back = Math.min(ARROW_BEFORE_NODE_M, approachLen - ARROW_HALF_LENGTH_M - ARROW_NODE_CLEARANCE_M);
        const centerS = laneDir === 1 ? trigS - back : trigS + back;
        if (placedS.some((s) => Math.abs(s - centerS) < ARROW_ROWS_MIN_GAP_M)) continue;
        const arrows = fitArrowRails(geom, centerS, laneDir, plan.turns, profile, leftHand, way.id);
        if (!arrows) continue;
        placedS.push(centerS);
        for (const item of arrows) features.push(item.feature);
      }
    }
  }
  // Рестрикшены only_* (например, на service-проезде): строгая стрелка 90° перед via-узлом.
  const restrictions = collectOnlyRestrictions(data);
  if (restrictions.size > 0) {
    for (const way of data.ways.values()) {
      const triggers = restrictions.get(way.id);
      if (!triggers || skip?.has(way.id)) continue;
      const hw = (way.tags.highway ?? '').trim().toLowerCase();
      if (!DRIVABLE_ROAD_HIGHWAY_CLASSES.has(hw)) continue;
      // На обычных дорогах с turn:lanes не дублируем; на service рестрикшен рисуем независимо.
      if (hw !== 'service' && hasTurnTags(way.tags)) continue;
      const profile = roadProfileForWay(way.tags);
      if (!(profile.widthM > 0) || !(profile.laneWidthM > 0)) continue;
      const geom = buildWayGeometry(way, data);
      if (!geom) continue;
      const oneway = roadOnewayDirection(way.tags);
      for (const trig of triggers) {
        const idx = way.nodes.indexOf(trig.nodeId);
        if (idx < 0) continue;
        let laneDir: 1 | -1;
        if (idx === way.nodes.length - 1) laneDir = 1;
        else if (idx === 0) laneDir = -1;
        else continue; // via-узел должен быть на конце from-way
        if (oneway === 1 && laneDir !== 1) continue;
        if (oneway === -1 && laneDir !== -1) continue;
        const trigS = geom.cum[idx];
        const approachLen = laneDir === 1 ? trigS : geom.total - trigS;
        if (approachLen < ARROW_LENGTH_M + 0.5) continue;
        const back = Math.min(ARROW_BEFORE_NODE_M, approachLen - ARROW_HALF_LENGTH_M - ARROW_NODE_CLEARANCE_M);
        const centerS = laneDir === 1 ? trigS - back : trigS + back;
        let laneCount = 1;
        if (oneway !== 0) laneCount = Math.max(1, profile.lanes);
        else laneCount = Math.max(1, laneDir === 1 ? profile.lanesForward : profile.lanesBackward);
        for (const feature of fitRestrictionRails(geom, centerS, laneDir, trig.arrow, laneCount, profile, leftHand, way.id)) {
          features.push(feature);
        }
      }
    }
  }
  return features;
}


// ── Краевые линии проезжей части (тонкая сплошная белая у края, с разрывами на перекрёстках) ──

const EDGE_LINE_INSET_M = 0.22;
const EDGE_LINE_MIN_GAP_M = 3.2;
const EDGE_LINE_MAX_GAP_M = 15;

function subCoordsByDistance(geom: WayGeometry, start: number, end: number): LonLat[] {
  const out: LonLat[] = [];
  const push = (c: LonLat): void => {
    const last = out[out.length - 1];
    if (last && Math.abs(last[0] - c[0]) < 1e-9 && Math.abs(last[1] - c[1]) < 1e-9) return;
    out.push(c);
  };
  const s0 = Math.max(0, start);
  const s1 = Math.min(geom.total, end);
  if (s1 - s0 < 0.05) return out;
  const at = (s: number): LonLat => {
    let k = 0;
    while (k < geom.nodes.length - 2 && geom.cum[k + 1] < s) k++;
    const a = geom.nodes[k];
    const b = geom.nodes[k + 1];
    const seg = Math.max(1e-9, geom.cum[k + 1] - geom.cum[k]);
    const t = Math.max(0, Math.min(1, (s - geom.cum[k]) / seg));
    return [a.lon + (b.lon - a.lon) * t, a.lat + (b.lat - a.lat) * t];
  };
  push(at(s0));
  for (let k = 1; k < geom.nodes.length - 1; k++) {
    if (geom.cum[k] > s0 + 0.02 && geom.cum[k] < s1 - 0.02) push([geom.nodes[k].lon, geom.nodes[k].lat]);
  }
  push(at(s1));
  return out;
}

/** Максимальная полуширина не-продолжающихся (боковых/пересекающих) дорог в узле — размер разрыва краевой линии. */
function junctionBreakHalfWidth(
  way: OsmWay,
  index: number,
  node: OsmNode,
  waysAtNode: Map<number, WayNodeRef[]>,
  data: OsmData,
  kx: number,
  ky: number,
  widthByWayId: Map<number, number>,
): number {
  const refs = waysAtNode.get(node.id);
  if (!refs || refs.length <= 1) return 0;
  const curDirs: Array<{ x: number; y: number }> = [];
  for (const off of [-1, 1]) {
    const nid = way.nodes[index + off];
    if (nid === undefined) continue;
    const nb = data.nodes.get(nid);
    if (!nb) continue;
    const d = dirEastNorth(node, nb, kx, ky);
    if (d) curDirs.push(d);
  }
  if (curDirs.length === 0) return 0;
  let maxHalf = 0;
  let found = false;
  for (const ref of refs) {
    if (ref.way.id === way.id) continue;
    const otherDirs: Array<{ x: number; y: number }> = [];
    for (const off of [-1, 1]) {
      const nid = ref.way.nodes[ref.index + off];
      if (nid === undefined) continue;
      const nb = data.nodes.get(nid);
      if (!nb) continue;
      const d = dirEastNorth(node, nb, kx, ky);
      if (d) otherDirs.push(d);
    }
    let nonCollinear = false;
    for (const od of otherDirs) {
      let collinear = false;
      for (const cd of curDirs) {
        if (od.x * cd.x + od.y * cd.y <= -0.82) { collinear = true; break; }
      }
      if (!collinear) { nonCollinear = true; break; }
    }
    if (!nonCollinear) continue;
    found = true;
    maxHalf = Math.max(maxHalf, (widthByWayId.get(ref.way.id) ?? 6) / 2);
  }
  if (!found) return 0;
  return Math.max(EDGE_LINE_MIN_GAP_M, Math.min(EDGE_LINE_MAX_GAP_M, maxHalf + 1.2));
}

interface RoadWayPieces {
  way: OsmWay;
  profile: RoadProfile;
  /** Куски вне всех перекрёстков: для краевых линий и пунктира между полосами. */
  pieces: LonLat[][];
  /** Куски для осевой: на перекрёстках с запретом поворота с этого way осевая не рвётся. */
  centerPieces: LonLat[][];
}

function mergeIntervals(breaks: Array<[number, number]>): Array<[number, number]> {
  breaks.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const b of breaks) {
    const last = merged[merged.length - 1];
    if (last && b[0] <= last[1] + 0.01) last[1] = Math.max(last[1], b[1]);
    else merged.push([b[0], b[1]]);
  }
  return merged;
}

function piecesFromBreaks(geom: WayGeometry, breaks: Array<[number, number]>): LonLat[][] {
  const pieces: LonLat[][] = [];
  if (breaks.length === 0) {
    const full = subCoordsByDistance(geom, 0, geom.total);
    return full.length >= 2 ? [full] : [];
  }
  const merged = mergeIntervals(breaks);
  let cursor = 0;
  for (const [b0, b1] of merged) {
    if (b0 - cursor > 1.2) {
      const coords = subCoordsByDistance(geom, cursor, b0);
      if (coords.length >= 2) pieces.push(coords);
    }
    cursor = Math.max(cursor, b1);
  }
  if (geom.total - cursor > 1.2) {
    const coords = subCoordsByDistance(geom, cursor, geom.total);
    if (coords.length >= 2) pieces.push(coords);
  }
  return pieces;
}

/** Узлы via, через которые с данного way действует turn restriction (запрет поворота). */
function collectRestrictionViaNodes(data: OsmData): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  for (const rel of data.relations.values()) {
    const type = (rel.tags.type ?? '').trim().toLowerCase();
    if (type !== 'restriction' && !type.startsWith('restriction:')) continue;
    let hasRestriction = !!(rel.tags.restriction ?? '').trim();
    if (!hasRestriction) {
      for (const key of Object.keys(rel.tags)) {
        if (key.startsWith('restriction:') && (rel.tags[key] ?? '').trim()) { hasRestriction = true; break; }
      }
    }
    if (!hasRestriction) continue;
    const from = rel.members.find((member) => member.type === 'way' && member.role === 'from');
    if (!from) continue;
    const viaNodes = rel.members.filter((member) => member.type === 'node' && member.role === 'via');
    if (viaNodes.length === 0) continue;
    let nodes = out.get(from.ref);
    if (!nodes) { nodes = new Set(); out.set(from.ref, nodes); }
    for (const via of viaNodes) nodes.add(via.ref);
  }
  return out;
}

/** Разбить way на куски вне перекрёстков; осевая учитывает запреты поворота на узлах. */
function forEachRoadWay(
  data: OsmData,
  options: { skipWayIds?: ReadonlySet<number>; skipService?: boolean } | undefined,
  callback: (wayPieces: RoadWayPieces) => void,
): void {
  const skip = options?.skipWayIds;
  const skipService = options?.skipService !== false;
  const waysAtNode = new Map<number, WayNodeRef[]>();
  const widthByWayId = new Map<number, number>();
  for (const way of data.ways.values()) {
    const hw = (way.tags.highway ?? '').trim().toLowerCase();
    if (!DRIVABLE_ROAD_HIGHWAY_CLASSES.has(hw)) continue;
    widthByWayId.set(way.id, roadProfileForWay(way.tags).widthM);
    const seen = new Set<number>();
    for (let i = 0; i < way.nodes.length; i++) {
      const nid = way.nodes[i];
      if (seen.has(nid)) continue;
      seen.add(nid);
      let refs = waysAtNode.get(nid);
      if (!refs) { refs = []; waysAtNode.set(nid, refs); }
      refs.push({ way, index: i });
    }
  }
  const restrictionViaNodes = collectRestrictionViaNodes(data);
  for (const way of data.ways.values()) {
    const hw = (way.tags.highway ?? '').trim().toLowerCase();
    if (!DRIVABLE_ROAD_HIGHWAY_CLASSES.has(hw) || (skipService && hw === 'service')) continue;
    if (skip?.has(way.id)) continue;
    const profile = roadProfileForWay(way.tags);
    if (!(profile.widthM > 0)) continue;
    const geom = buildWayGeometry(way, data);
    if (!geom) continue;
    const allBreaks: Array<[number, number]> = [];
    const centerBreaks: Array<[number, number]> = [];
    const keepCenterAt = restrictionViaNodes.get(way.id);
    for (let i = 0; i < way.nodes.length; i++) {
      const node = geom.nodes[i];
      if (!node) continue;
      const half = junctionBreakHalfWidth(way, i, node, waysAtNode, data, geom.kx, geom.ky, widthByWayId);
      if (half <= 0) continue;
      const interval: [number, number] = [Math.max(0, geom.cum[i] - half), Math.min(geom.total, geom.cum[i] + half)];
      allBreaks.push(interval);
      if (!keepCenterAt?.has(node.id)) centerBreaks.push(interval);
    }
    callback({
      way,
      profile,
      pieces: piecesFromBreaks(geom, allBreaks),
      centerPieces: piecesFromBreaks(geom, centerBreaks),
    });
  }
}

function edgeFeaturesForPieces(wayId: number, profile: RoadProfile, pieces: LonLat[][]): Feature<LineString>[] {
  const out: Feature<LineString>[] = [];
  const edgeOffset = Math.max(0.15, profile.widthM / 2 - EDGE_LINE_INSET_M);
  for (const coords of pieces) {
    for (const side of [1, -1] as const) {
      const line = offsetLineLonLat(coords, side * edgeOffset);
      if (line.length < 2) continue;
      out.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: line },
        properties: { kind: 'edge', wayId, side },
      });
    }
  }
  return out;
}

/** Тонкие сплошные краевые линии по обоим краям проезжей части, с разрывом на перекрёстках. */
export function buildRoadEdgeLines(
  data: OsmData,
  options?: { skipWayIds?: ReadonlySet<number> },
): Feature<LineString>[] {
  const features: Feature<LineString>[] = [];
  forEachRoadWay(data, options, ({ way, profile, pieces }) => {
    features.push(...edgeFeaturesForPieces(way.id, profile, pieces));
  });
  return features;
}

/**
 * Вся дорожная разметка проезжей части: краевые линии, осевая (одинарная/двойная сплошная)
 * и пунктир между полосами. Двойная сплошная остаётся на дорогах, где она и была
 * (tertiary и выше, двусторонние). Пунктир полос и краевые линии рвутся на всех
 * перекрёстках; осевая сплошная/двойная не рвётся на перекрёстке, если с этого way
 * через узел действует turn restriction (запрет поворота), и рвётся, если запрета нет.
 */
export function buildRoadMarkings(
  data: OsmData,
  options?: { skipWayIds?: ReadonlySet<number> },
): Feature<LineString>[] {
  const features: Feature<LineString>[] = [];
  forEachRoadWay(data, options, ({ way, profile, pieces, centerPieces }) => {
    features.push(...edgeFeaturesForPieces(way.id, profile, pieces));
    if (profile.hasMarkings) {
      for (const offsetM of profile.dashedOffsetsM) {
        for (const coords of pieces) {
          const line = offsetLineLonLat(coords, offsetM);
          if (line.length < 2) continue;
          features.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: line },
            properties: { kind: 'dashed', wayId: way.id },
          });
        }
      }
      for (const coords of centerPieces) {
        const centerCoords = Math.abs(profile.centerOffsetM) > 0.01
          ? offsetLineLonLat(coords, profile.centerOffsetM)
          : coords;
        if (centerCoords.length < 2) continue;
        if (profile.centerMarking === 'double') {
          for (const side of [-1, 1]) {
            features.push({
              type: 'Feature',
              geometry: { type: 'LineString', coordinates: centerCoords.map((c) => [c[0], c[1]] as LonLat) },
              properties: { kind: 'solid', lineOffset: side, wayId: way.id },
            });
          }
        } else if (profile.centerMarking === 'single') {
          features.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: centerCoords.map((c) => [c[0], c[1]] as LonLat) },
            properties: { kind: 'solid', lineOffset: 0, wayId: way.id },
          });
        }
      }
    }
  });
  return features;
}
