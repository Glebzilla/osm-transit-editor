import type { LonLat, OsmData, OsmMember, OsmNode, OsmRelation, OsmWay } from '../osm/types';
import { distanceMeters, wayCoords } from '../osm/types';

/**
 * Резка OSM way на старте и финише маршрута.
 *
 * Точка маршрута может попасть в середину way. В changes.osm такой way
 * приходится делить на два: исходный (A, id и version как в OSM) и новый
 * (B, отрицательный id, version 0). Отношения, где way состоит членом,
 * переписываются: A и B встают на место way, роли сохраняются; в
 * ограничениях (restriction) остаётся только половина у via-узла, а way
 * в роли via — повод вообще отменить резку, чтобы не сломать OSM.
 */

/** Новые id не пересекаются с остановками (-1001) и платформами (-2001). */
const FIRST_NODE_ID = -4001;
const FIRST_WAY_ID = -6001;

/** Параметр у самого конца сегмента считается вершиной. */
const T_EPS = 1e-6;
/** Проекция ближе этого к существующему узлу — резка не нужна. */
const VERTEX_TOL = 0.5;

export interface WayProjection {
  /** Индекс сегмента: между way.nodes[segment] и way.nodes[segment + 1]. */
  segment: number;
  /** Положение на сегменте, 0..1. */
  t: number;
  lon: number;
  lat: number;
  /** Удаление исходной точки от проекции, м. */
  distance: number;
}

/** Готовая нода (например, остановка), которую нужно вставить в way как точку разреза. */
export interface SplitCutNode {
  id: number;
  lon: number;
  lat: number;
  version?: number;
  tags?: Record<string, string>;
}

export interface SplitRequest {
  wayId: number;
  point: LonLat;
  end: 'start' | 'finish' | 'way';
  /** Если разрез приходится на остановку — используем её же узел, а не создаём новый. */
  cutNode?: SplitCutNode;
}

export interface AffectedRelation {
  id: number;
  /** type отношения: route, boundary, restriction… */
  type: string;
  name: string;
  /** Роли, в которых way выступает в отношении. */
  roles: string[];
  /** Отношения не было в загруженных данных — догружено из API. */
  loaded: boolean;
}

export interface SplitCut {
  end: 'start' | 'finish' | 'way';
  originalWayId: number;
  /** Какой именно кусок резали: исходный way или уже полученная половина. */
  cutWayId: number;
  node: OsmNode;
}

export interface SplitPlan {
  /** Клон данных: новый узел, урезанный исходный way и новые way. */
  data: OsmData;
  /** Изменённые отношения — выгружать целиком. */
  relations: OsmRelation[];
  affected: AffectedRelation[];
  cuts: SplitCut[];
  /** Исходный way → id его кусков по порядку узлов. */
  replacements: Map<number, number[]>;
  warnings: string[];
}

export interface SplitFailure {
  error: string;
}

export interface RelationLoader {
  wayRelations(wayId: number): Promise<OsmRelation[]>;
  relationFull(id: number): Promise<OsmData>;
}

export function isSplitFailure(value: SplitPlan | SplitFailure): value is SplitFailure {
  return typeof (value as SplitFailure).error === 'string';
}

/**
 * Площадной way: area=yes, area:highway или замкнутый полигон (landuse/natural/…).
 * Такие way нельзя разрезать как линию — замкнутая площадь превратится в незамкнутые куски.
 */
export function isAreaWay(way: OsmWay): boolean {
  const tags = way.tags ?? {};
  const area = (tags.area ?? '').trim().toLowerCase();
  if (area === 'yes' || area === 'true' || area === '1') return true;
  if ((tags['area:highway'] ?? '').trim()) return true;
  const nodes = way.nodes ?? [];
  const closed = nodes.length >= 4 && nodes[0] === nodes[nodes.length - 1];
  if (!closed) return false;
  // Замкнутый highway без area=yes — обычно кольцевая дорога/разворот; её резать можно.
  if (tags.highway && !tags.landuse && !tags.natural && !tags.leisure && !tags.building && !tags.amenity) return false;
  const polygonKeys = ['landuse', 'natural', 'leisure', 'building', 'amenity', 'shop', 'tourism', 'historic', 'place', 'man_made', 'water', 'landcover', 'office', 'healthcare', 'military', 'aeroway', 'boundary'];
  return polygonKeys.some((key) => !!tags[key]);
}

/** Проекция точки на полилинию way; null, если узлы way не загружены. *//** Проекция точки на полилинию way; null, если узлы way не загружены. */
export function projectOnWay(way: OsmWay, data: OsmData, point: LonLat): WayProjection | null {
  if (way.nodes.length < 2) return null;
  const nodes: OsmNode[] = [];
  for (const id of way.nodes) {
    const node = data.nodes.get(id);
    if (!node) return null;
    nodes.push(node);
  }
  const latRad = point[1] * Math.PI / 180;
  const kx = 111320 * Math.cos(latRad);
  const ky = 110540;
  let best: WayProjection | null = null;
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1];
    const b = nodes[i];
    // координаты относительно точки — тогда проекция ищется в начале координат
    const ax = (a.lon - point[0]) * kx;
    const ay = (a.lat - point[1]) * ky;
    const dx = (b.lon - a.lon) * kx;
    const dy = (b.lat - a.lat) * ky;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : (-ax * dx - ay * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const distance = Math.hypot(ax + dx * t, ay + dy * t);
    if (!best || distance < best.distance) {
      best = {
        segment: i - 1,
        t,
        lon: a.lon + (b.lon - a.lon) * t,
        lat: a.lat + (b.lat - a.lat) * t,
        distance,
      };
    }
  }
  return best;
}

/** Индекс внутренней вершины way (не первого и не последнего узла), совпадающей с точкой; иначе null. */
export function interiorVertexIndex(way: OsmWay, data: OsmData, point: LonLat): number | null {
  for (let i = 1; i < way.nodes.length - 1; i++) {
    const node = data.nodes.get(way.nodes[i]);
    if (!node) continue;
    if (distanceMeters(point, [node.lon, node.lat]) <= VERTEX_TOL) return i;
  }
  return null;
}

/** Нужен ли разрез посреди сегмента (точка не узел way). */
export function needsSegmentCut(way: OsmWay, data: OsmData, projection: WayProjection): boolean {
  if (projection.t <= T_EPS || projection.t >= 1 - T_EPS) return false;
  const from = data.nodes.get(way.nodes[projection.segment]);
  const to = data.nodes.get(way.nodes[projection.segment + 1]);
  const point: LonLat = [projection.lon, projection.lat];
  if (from && distanceMeters(point, [from.lon, from.lat]) <= VERTEX_TOL) return false;
  if (to && distanceMeters(point, [to.lon, to.lat]) <= VERTEX_TOL) return false;
  return true;
}

/** Нужно ли резать way в этой проекции: внутренняя вершина или середина сегмента. */
export function needsCut(way: OsmWay, data: OsmData, projection: WayProjection): boolean {
  if (interiorVertexIndex(way, data, [projection.lon, projection.lat]) !== null) return true;
  return needsSegmentCut(way, data, projection);
}

/** Проекция, если в этой точке way придётся резать; иначе null. */
export function cutNeeded(way: OsmWay, data: OsmData, point: LonLat): WayProjection | null {
  const projection = projectOnWay(way, data, point);
  if (!projection) return null;
  return needsCut(way, data, projection) ? projection : null;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function tagsXml(tags: Record<string, string>, indent = '    '): string {
  let out = '';
  for (const [key, value] of Object.entries(tags)) {
    if (!value) continue;
    out += indent + '<tag k="' + escapeXml(key) + '" v="' + escapeXml(value) + '"/>\n';
  }
  return out;
}

/**
 * Переписать одно отношение под разрез way cutId на a и b.
 * Возвращает новое отношение или null, если way в нём не встречается.
 */
function rewriteRelation(
  relation: OsmRelation,
  cutId: number,
  a: OsmWay,
  b: OsmWay,
  warnings: string[],
  ways: Map<number, OsmWay>,
): OsmRelation | null {
  const type = relation.tags.type ?? '';
  // Узлы via: как via-узлы, так и все узлы via-way (в ограничении может быть
  // как узел, так и один/несколько путей via).
  const viaNodes = new Set<number>();
  if (type === 'restriction') {
    for (const member of relation.members) {
      if (member.role !== 'via') continue;
      if (member.type === 'node') viaNodes.add(member.ref);
      if (member.type === 'way') {
        const viaWay = ways.get(member.ref);
        if (viaWay) for (const nodeId of viaWay.nodes) viaNodes.add(nodeId);
      }
    }
  }
  let changed = false;
  const members: OsmMember[] = [];
  for (const member of relation.members) {
    if (member.type !== 'way' || member.ref !== cutId) {
      members.push(member);
      continue;
    }
    changed = true;
    const both = (): void => {
      members.push({ type: 'way', ref: a.id, role: member.role });
      members.push({ type: 'way', ref: b.id, role: member.role });
    };
    // from/to в ограничении: оставляем ту половину, которая примыкает к via
    // (к via-узлу или к via-пути), иначе ограничение перестанет работать.
    if (type === 'restriction' && (member.role === 'from' || member.role === 'to')) {
      if (viaNodes.size > 0) {
        const aTouches = a.nodes.some((id) => viaNodes.has(id));
        const bTouches = b.nodes.some((id) => viaNodes.has(id));
        if (aTouches) members.push({ type: 'way', ref: a.id, role: member.role });
        if (bTouches) members.push({ type: 'way', ref: b.id, role: member.role });
        if (!aTouches && !bTouches) {
          warnings.push('отношение ' + relation.id + ': from/to не примыкает к via — оставлены обе половины');
          both();
        }
      } else {
        warnings.push('отношение ' + relation.id + ': нет via — оставлены обе половины');
        both();
      }
    } else {
      // Для via-пути при резке сохраняем оба куска: цепочка from → via → to
      // остаётся непрерывной (куски встают на место исходного via подряд).
      both();
    }
  }
  return changed ? { ...relation, members } : null;
}

/**
 * Собрать отношения, где way состоит членом. Отношения, которых нет в
 * загруженных данных, догружаются целиком; если что-то не загрузилось,
 * резку надо отменить — лучше не резать, чем сломать отношение.
 */
async function collectRelations(
  wayIds: number[],
  data: OsmData,
  loader: RelationLoader,
): Promise<{ relations: Map<number, OsmRelation>; loaded: Set<number> } | SplitFailure> {
  const listed = new Map<number, OsmRelation>();
  // Локально изменённые отношения уже есть в data — учитываем их сразу и не спрашиваем OSM
  // про отрицательные (новые, ещё не загруженные) way.
  for (const relation of data.relations.values()) {
    if (relation.members.some((member) => member.type === 'way' && wayIds.includes(member.ref))) {
      listed.set(relation.id, relation);
    }
  }
  try {
    const remoteIds = wayIds.filter((id) => id > 0);
    const parts = await Promise.all(remoteIds.map((id) => loader.wayRelations(id)));
    for (const part of parts) {
      for (const relation of part) {
        if (!listed.has(relation.id)) listed.set(relation.id, relation);
      }
    }
  } catch (error) {
    return { error: 'OSM API не отдал отношения way: ' + (error instanceof Error ? error.message : String(error)) };
  }

  const loaded = new Set<number>();
  const missing = [...listed.values()].filter((relation) => !data.relations.has(relation.id));
  try {
    const full = await Promise.all(missing.map((relation) => loader.relationFull(relation.id)));
    for (const part of full) {
      for (const relation of part.relations.values()) {
        if (!listed.has(relation.id)) continue;
        listed.set(relation.id, relation);
        loaded.add(relation.id);
      }
    }
  } catch (error) {
    return { error: 'OSM API не отдал отношение целиком: ' + (error instanceof Error ? error.message : String(error)) };
  }

  const relations = new Map<number, OsmRelation>();
  const broken: number[] = [];
  for (const [id, relation] of listed) {
    const local = data.relations.get(id);
    if (local) {
      relations.set(id, local);
    } else if (loaded.has(id)) {
      relations.set(id, relation);
    } else {
      broken.push(id);
    }
  }
  if (broken.length > 0) {
    return {
      error: 'не удалось загрузить отношение ' + broken.join(', ') + ' — резка отменена, иначе оно сломается',
    };
  }
  return { relations, loaded };
}

/**
 * Посчитать резку way на старте и/или финише. Геометрия считается по уже
 * разрезанным кускам, поэтому старт и финиш на одном way режутся по очереди.
 */
export async function buildSplitPlan(
  requests: SplitRequest[],
  data: OsmData,
  loader: RelationLoader,
): Promise<SplitPlan | SplitFailure> {
  // Защита площадных объектов: area=yes/замкнутые полигоны не режем даже если пришёл запрос.
  const protectedAreaIds = new Set<number>();
  const wanted = requests.filter((request) => {
    const way = data.ways.get(request.wayId);
    if (!way) return false;
    if (isAreaWay(way)) {
      protectedAreaIds.add(way.id);
      return false;
    }
    return true;
  });
  if (wanted.length === 0) {
    if (protectedAreaIds.size > 0) {
      return {
        data: { nodes: new Map(data.nodes), ways: new Map(data.ways), relations: new Map(data.relations) },
        relations: [],
        affected: [],
        cuts: [],
        replacements: new Map(),
        warnings: ['Площадные объекты (area=yes / замкнутые полигоны) не разрезаются: way ' + [...protectedAreaIds].join(', ')],
      };
    }
    return { error: 'way для резки не загружен' };
  }

  const wayIds = [...new Set(wanted.map((request) => request.wayId))];
  const collected = await collectRelations(wayIds, data, loader);
  if ('error' in collected) return collected;

  const relations = collected.relations;
  const loaded = collected.loaded;
  const cutWays = new Set(wayIds);

  const affected = new Map<number, AffectedRelation>();
  for (const relation of relations.values()) {
    const roles = new Set<string>();
    for (const member of relation.members) {
      if (member.type === 'way' && cutWays.has(member.ref)) roles.add(member.role);
    }
    if (roles.size === 0) continue;
    affected.set(relation.id, {
      id: relation.id,
      type: relation.tags.type ?? '—',
      name: relation.tags.name ?? relation.tags.ref ?? '',
      roles: [...roles],
      loaded: loaded.has(relation.id),
    });
  }

  const nodes = new Map(data.nodes);
  const ways = new Map(data.ways);
  const work: OsmData = { nodes, ways, relations: new Map(data.relations) };
  const pieces = new Map<number, OsmWay[]>();
  const cuts: SplitCut[] = [];
  const warnings: string[] = [];
  if (protectedAreaIds.size > 0) {
    warnings.push('Площадные объекты (area=yes / замкнутые полигоны) не разрезаются: way ' + [...protectedAreaIds].join(', '));
  }
  const modified = new Set<number>();
  // Не пересекаемся с отрицательными id, уже созданными в этом сеансе (повторное изменение без перезагрузки).
  let nextNodeId = FIRST_NODE_ID;
  for (const id of nodes.keys()) if (id < nextNodeId) nextNodeId = id - 1;
  let nextWayId = FIRST_WAY_ID;
  for (const id of ways.keys()) if (id < nextWayId) nextWayId = id - 1;

  for (const request of wanted) {
    let list = pieces.get(request.wayId);
    if (!list) {
      const way = data.ways.get(request.wayId);
      if (!way) continue;
      list = [{ ...way, nodes: [...way.nodes], tags: { ...way.tags } }];
      pieces.set(request.wayId, list);
    }

    // Берём именно ближайший кусок, иначе точка у стыка A/B дала бы
    // ложную резку соседней половины.
    let best: { piece: OsmWay; projection: WayProjection } | null = null;
    for (const piece of list) {
      const projection = projectOnWay(piece, work, request.point);
      if (!projection) continue;
      if (!best || projection.distance < best.projection.distance) best = { piece, projection };
    }
    if (!best) continue;

    const piece = best.piece;
    const projection = best.projection;
    let cutNode = request.cutNode;
    // Если нода-остановка уже стоит в этом way (даже если точка запроса промахнулась
    // на метр), режем строго по существующей вершине — не создаём рядом новую ноду
    // и не оставляем метровый огрызок way. Порог offWay ниже нужен только для
    // вставки остановки в way, где её ещё нет.
    const cutNodeAlreadyInWay = cutNode ? piece.nodes.indexOf(cutNode.id) >= 0 : false;
    if (cutNode && !cutNodeAlreadyInWay) {
      // Если остановка стоит в стороне от дороги (или на другой дороге), НЕ вставляем
      // её ноду в way — иначе геометрия улицы изгибается к остановке. Режем в проекции новым узлом.
      const offWay = distanceMeters([cutNode.lon, cutNode.lat], [projection.lon, projection.lat]);
      if (offWay > 0.5) cutNode = undefined;
    }
    if (cutNode) {
      // Убедимся, что нода-остановка есть в рабочей копии данных.
      if (!nodes.has(cutNode.id)) {
        nodes.set(cutNode.id, {
          type: 'node',
          id: cutNode.id,
          version: cutNode.version ?? 0,
          lat: cutNode.lat,
          lon: cutNode.lon,
          tags: { ...(cutNode.tags ?? {}) },
        });
      }
    }
    // Если cutNode уже есть в way — это обычная резка по существующей вершине.
    const cutNodeInWay = cutNode ? piece.nodes.indexOf(cutNode.id) : -1;
    const vertexIndex = cutNodeInWay >= 0
      ? (cutNodeInWay > 0 && cutNodeInWay < piece.nodes.length - 1 ? cutNodeInWay : null)
      : interiorVertexIndex(piece, work, request.point);
    let node: OsmNode;
    let a: OsmWay;
    let b: OsmWay;
    if (cutNode && cutNodeInWay < 0) {
      // Вставляем ноду-остановку прямо в линию way как общую точку разреза.
      const k = Math.max(0, Math.min(piece.nodes.length - 2, projection.segment));
      node = nodes.get(cutNode.id)!;
      a = {
        ...piece,
        nodes: [...piece.nodes.slice(0, k + 1), node.id],
        tags: { ...piece.tags },
      };
      b = {
        type: 'way',
        id: nextWayId--,
        version: 0,
        nodes: [node.id, ...piece.nodes.slice(k + 1)],
        tags: { ...piece.tags },
      };
    } else if (vertexIndex !== null) {
      // Разрез по существующей внутренней вершине way: новый узел не нужен,
      // оба куска используют этот же узел.
      const shared = nodes.get(piece.nodes[vertexIndex]);
      if (!shared) continue;
      node = shared;
      a = {
        ...piece,
        nodes: piece.nodes.slice(0, vertexIndex + 1),
        tags: { ...piece.tags },
      };
      b = {
        type: 'way',
        id: nextWayId--,
        version: 0,
        nodes: piece.nodes.slice(vertexIndex),
        tags: { ...piece.tags },
      };
    } else {
      if (!needsSegmentCut(piece, work, projection)) continue;
      const k = projection.segment;
      node = {
        type: 'node',
        id: nextNodeId--,
        version: 0,
        lat: projection.lat,
        lon: projection.lon,
        tags: {},
      };
      nodes.set(node.id, node);
      a = {
        ...piece,
        nodes: [...piece.nodes.slice(0, k + 1), node.id],
        tags: { ...piece.tags },
      };
      b = {
        type: 'way',
        id: nextWayId--,
        version: 0,
        nodes: [node.id, ...piece.nodes.slice(k + 1)],
        tags: { ...piece.tags },
      };
    }
    const index = list.indexOf(piece);
    list.splice(index, 1, a, b);
    ways.set(a.id, a);
    ways.set(b.id, b);

    // Переписываем отношения, где встречается именно этот кусок: при второй
    // резке это уже половина с отрицательным id, выгруженная в первом шаге.
    for (const [id, relation] of relations) {
      const next = rewriteRelation(relation, piece.id, a, b, warnings, ways);
      if (!next) continue;
      relations.set(id, next);
      modified.add(id);
    }

    cuts.push({ end: request.end, originalWayId: request.wayId, cutWayId: piece.id, node });
  }

  const replacements = new Map<number, number[]>();
  for (const [wayId, list] of pieces) replacements.set(wayId, list.map((piece) => piece.id));

  return {
    data: work,
    relations: [...modified].map((id) => relations.get(id)!).filter(Boolean),
    affected: [...affected.values()].sort((a, b) => a.id - b.id),
    cuts,
    replacements,
    warnings,
  };
}

function pointToSegmentMeters(p: LonLat, a: LonLat, b: LonLat): number {
  const latRad = (p[1] * Math.PI) / 180;
  const mx = (lon: number): number => lon * 111320 * Math.cos(latRad);
  const my = (lat: number): number => lat * 110540;
  const ax = mx(a[0]); const ay = my(a[1]);
  const bx = mx(b[0]); const by = my(b[1]);
  const px = mx(p[0]); const py = my(p[1]);
  const dx = bx - ax; const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

/** Сколько метров куска реально покрыто записанным путём (шаг 4 м, допуск 3 м). */
function pieceCovered(pieceId: number, data: OsmData, path: LonLat[]): { covered: number; length: number } {
  const way = data.ways.get(pieceId);
  if (!way) return { covered: 0, length: 0 };
  const coords = wayCoords(way, data);
  let covered = 0;
  let length = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const segLen = distanceMeters(a, b);
    length += segLen;
    const steps = Math.max(1, Math.ceil(segLen / 4));
    for (let k = 0; k < steps; k++) {
      const t = (k + 0.5) / steps;
      const point: LonLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      let near = false;
      // Сравниваем с отрезками записанного пути (а не только с точками): путь
      // идёт по рёбрам между вершинами way, а длинные сегменты могут не иметь
      // промежуточных точек.
      for (let j = 1; j < path.length; j++) {
        if (pointToSegmentMeters(point, path[j - 1], path[j]) <= 1.0) { near = true; break; }
      }
      if (near) covered += segLen / steps;
    }
  }
  return { covered, length };
}

/** Подменить way в черновике на куски резки: исходный → A, B (только те, по которым ехали). */
export function replaceDraftWays<T extends { ways: number[]; path: LonLat[] }>(draft: T, plan: SplitPlan): T {
  const ways: number[] = [];
  for (const id of draft.ways) {
    const parts = plan.replacements.get(id);
    if (!parts) {
      ways.push(id);
      continue;
    }
    const used = parts.filter((piece) => {
      const { covered, length } = pieceCovered(piece, plan.data, draft.path);
      // обрезок у точки разреза тоже «касается» пути — требуем заметного покрытия
      return covered >= Math.max(1.5, length * 0.5);
    });
    // если путь не задел ни один кусок — не теряем дорогу
    ways.push(...(used.length > 0 ? used : parts));
  }
  return { ...draft, ways } as T;
}

/** Изменённые отношения целиком: id, version, все члены и теги. */
export function buildSplitOsm(plan: SplitPlan): string {
  if (plan.relations.length === 0) return '';
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<osm version="0.6" generator="osm-transit-editor">\n';
  for (const relation of plan.relations) {
    xml += '  <relation id="' + relation.id + '" version="' + relation.version + '"' + (relation.id > 0 ? ' action="modify"' : '') + '>\n';
    for (const member of relation.members) {
      xml += '    <member type="' + member.type + '" ref="' + member.ref + '" role="'
        + escapeXml(member.role) + '"/>\n';
    }
    xml += tagsXml(relation.tags);
    xml += '  </relation>\n';
  }
  xml += '</osm>\n';
  return xml;
}
