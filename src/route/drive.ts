import type { LonLat, OsmNode } from '../osm/types';
import { distanceMeters } from '../osm/types';
import { angleDelta } from './graph';
import type { GraphEdge, GraphMode, GraphNode, RoadGraph, TurnOption } from './graph';
import { nearestPointOnPlatformCandidate, type PlatformCandidate, type PlatformRef, type StopCandidate, type StopSnapMode } from './stops';

export interface CreatedPlatform {
  tempId: number;
  lon: number;
  lat: number;
  /** Правленые теги в редакторе: полный набор вместо значений по умолчанию. */
  tags?: Record<string, string>;
}

export interface CreatedStop {
  tempId: number;
  lon: number;
  lat: number;
  name: string;
  mode: StopSnapMode;
  platform?: CreatedPlatform;
  areaId?: number;
  /** Правленые теги в редакторе: полный набор вместо значений по умолчанию. */
  tags?: Record<string, string>;
  /** Автосозданный stop_position на дороге: вставить узел в этот way между nodeA и nodeB. */
  attachWay?: { wayId: number; nodeA: number; nodeB: number };
}

export type StopRole = 'stop' | 'platform';
/** Только вход / только выход: роль stop_entry_only и т. п. */
export type StopAccess = 'entry' | 'exit';

export interface RouteStop {
  stopId: number;
  role?: StopRole;
  access?: StopAccess;
  /** Роль входа/выхода выставлена автоматически (первая/последняя остановка), а не вручную. */
  accessAuto?: boolean;
  platform?: PlatformRef;
  label: string;
  created?: CreatedStop;
}

/** Ближайший объект у автобуса: остановка или платформа. */
export interface NearStop {
  kind: StopRole;
  label: string;
  lon: number;
  lat: number;
  platform?: PlatformRef;
  node?: OsmNode;
  ref?: PlatformRef;
  /** Новый объект черновика (для стартовой остановки, ещё не записанной в OSM). */
  created?: CreatedStop;
}

function stopKey(id: number): string {
  return 'stop:node:' + id;
}

function platformKey(ref: PlatformRef): string {
  return 'platform:' + ref.type + ':' + ref.id;
}

function memberKey(member: RouteStop): string {
  if ((member.role ?? 'stop') === 'platform') {
    return platformKey(member.platform ?? { type: 'node', id: member.stopId });
  }
  return stopKey(member.stopId);
}

/** Член отношения для остановки или платформы. */
export function routeMemberFor(near: NearStop): RouteStop {
  if (near.kind === 'platform') {
    const ref = near.ref ?? { type: 'node' as const, id: 0 };
    return { stopId: ref.id, role: 'platform', platform: ref, label: near.label };
  }
  return {
    stopId: near.node?.id ?? 0,
    role: 'stop',
    label: near.label,
    ...(near.created ? { created: near.created } : {}),
  };
}

function nearKey(near: NearStop): string {
  if (near.kind === 'platform' && near.ref) return platformKey(near.ref);
  return stopKey(near.node?.id ?? 0);
}

export interface RouteDraft {
  mode: GraphMode;
  ways: number[];
  stops: RouteStop[];
  path: LonLat[];
}

export interface DriveCallbacks {
  onPose(position: LonLat, heading: number, speed: number): void;
  onJunction(options: TurnOption[] | null): void;
  onStop(stop: NearStop | null): void;
  onDraft(draft: RouteDraft): void;
  onEdge(edge: GraphEdge | null): void;
  ensureRoads(node: GraphNode): Promise<void>;
  onFinished(): void;
  /** Вернулись в начало продолженного черновика — снова показываем выбор направления. */
  onStart?(): void;
}

export type TurnChoice = 'straight' | 'left' | 'right';

interface SegmentRecord {
  edge: GraphEdge;
  wayAdded: boolean;
  pathStart: number;
  stopsStart: number;
  /** Направление прохождения сегмента (1 — вдоль ребра, -1 — против). */
  direction?: 1 | -1;
  /** Прогресс на ребре в начале и конце сегмента (для Continue/обрезки посередине way). */
  startProgress?: number;
  endProgress?: number;
}

/** Максимальный угол поворота на рельсах: круче — уже не продолжение пути, а другая линия. */
const RAIL_MAX_TURN_DEG = 15;
const STOP_RADIUS = 28;
/** Платформы часто стоят в стороне от полосы — берём шире. */
const PLATFORM_RADIUS = 45;
/** Базовая скорость ×1, м/с — общая шкала с просмотром маршрута (×1=8, ×4=32, ×10=80 м/с). */
export const ROUTE_SPEED_BASE = 8;
const SEGMENT_SPEED = ROUTE_SPEED_BASE;

function interpolate(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

function ease(t: number): number {
  return t * t * (3 - 2 * t);
}

function segmentDuration(length: number, factor: number): number {
  // Без тесных ограничений: скорость должна совпадать с просмотром на том же множителе.
  return Math.max(0.05, Math.min(60, length / (SEGMENT_SPEED * factor)));
}

function pointAlongCoords(coords: LonLat[], meters: number): LonLat {
  let acc = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = distanceMeters(coords[i - 1], coords[i]);
    if (acc + d >= meters) {
      return interpolate(coords[i - 1], coords[i], (meters - acc) / (d || 1));
    }
    acc += d;
  }
  return coords[coords.length - 1];
}

function projectOnEndpoints(a: LonLat, b: LonLat, point: LonLat): number {
  const latRad = (point[1] * Math.PI) / 180;
  const mx = (lon: number): number => lon * 111320 * Math.cos(latRad);
  const my = (lat: number): number => lat * 110540;
  const ax = mx(a[0]);
  const ay = my(a[1]);
  const bx = mx(b[0]);
  const by = my(b[1]);
  const px = mx(point[0]);
  const py = my(point[1]);
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return 0;
  const t = ((px - ax) * dx + (py - ay) * dy) / len2;
  return Math.max(0, Math.min(1, t));
}

/** Параметр t проекции точки на прямую ребра без ограничения [0,1]. */
function rawProjectionT(a: LonLat, b: LonLat, point: LonLat): number {
  const latRad = (point[1] * Math.PI) / 180;
  const mx = (lon: number): number => lon * 111320 * Math.cos(latRad);
  const my = (lat: number): number => lat * 110540;
  const ax = mx(a[0]);
  const ay = my(a[1]);
  const bx = mx(b[0]);
  const by = my(b[1]);
  const px = mx(point[0]);
  const py = my(point[1]);
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return 0;
  return ((px - ax) * dx + (py - ay) * dy) / len2;
}

function nearestPointOnSegment(point: LonLat, a: LonLat, b: LonLat): { point: LonLat; dist: number } {
  const latRad = point[1] * Math.PI / 180;
  const kx = 111320 * Math.cos(latRad);
  const ky = 110540;
  const ax = a[0] * kx; const ay = a[1] * ky;
  const bx = b[0] * kx; const by = b[1] * ky;
  const px = point[0] * kx; const py = point[1] * ky;
  const dx = bx - ax; const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  const q: LonLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  return { point: q, dist: distanceMeters(point, q) };
}

function distanceToSegment(point: LonLat, a: LonLat, b: LonLat): number {
  const latRad = (point[1] * Math.PI) / 180;
  const mx = (lon: number): number => lon * 111320 * Math.cos(latRad);
  const my = (lat: number): number => lat * 110540;
  const ax = mx(a[0]); const ay = my(a[1]);
  const bx = mx(b[0]); const by = my(b[1]);
  const px = mx(point[0]); const py = my(point[1]);
  const dx = bx - ax; const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function nearestEdge(graph: RoadGraph, point: LonLat, mode: GraphMode): GraphEdge | null {
  let best: GraphEdge | null = null;
  let bestDistance = Infinity;
  for (const edge of graph.edges) {
    if (edge.mode !== mode) continue;
    // расстояние до линии, а не до первой вершины: иначе старт цепляется за соседнюю дорогу
    const d = distanceToSegment(point, edge.coords[0], edge.coords[edge.coords.length - 1]);
    if (d < bestDistance) {
      bestDistance = d;
      best = edge;
    }
  }
  return best;
}

/**
 * Движение по одному ребру графа между развилками.
 * Автобус едет сам, на развилке останавливается и ждёт W/A/D.
 * S откатывает текущий сегмент и возвращает к предыдущей развилке.
 */
export class DriveController {
  private readonly graph: RoadGraph;
  private stops: StopCandidate[];
  private platforms: PlatformCandidate[];
  private readonly callbacks: DriveCallbacks;

  private edge: GraphEdge;
  private progress = 0;
  private duration = 1;
  private state: 'start' | 'moving' | 'junction' | 'stop' | 'waiting' | 'checking' | 'rollback' | 'idle' = 'start';
  private speedFactor = 10;
  /** Бесконечная скорость: не плавно ехать, а сразу прыгать к концу ребра/следующей развилке. */
  private teleport = false;
  /** Кэш продолжения текущей дороги и ближайших расстояний до дорог (иначе перебор всех рёбер на каждый кадр). */
  private continuationCacheKey = '';
  private continuationCacheEdges: GraphEdge[] = [];
  private nearestRoadCache = new Map<string, number>();
  private nearestRoadCacheGraphSize = -1;
  private junction: TurnOption[] | null = null;
  private near: NearStop | null = null;
  private wrongWay = false;
  private doubleStep = false;
  private pendingDouble = false;
  private pendingTarget: string | null = null;
  private pendingEdge: GraphEdge | null = null;
  private direction: 1 | -1 = 1;
  private rollbackTarget = 0;
  private readonly passed = new Map<string, LonLat>();
  /** Все доступные объекты у текущей остановки: стоп-позиция и ближайшие платформы. */
  private visitNear: NearStop[] = [];
  /** Что уже включено в маршрут на текущей остановке (для кнопки «вернуть»). */
  private visitIncluded = new Map<NearStop, RouteStop>();
  /** Автоматически созданные stop_position для платформ без стопа (на текущей остановке). */
  private visitCompanionStops = new Map<NearStop, RouteStop>();
  /** Пропущенные вручную объекты у текущей остановки (чтобы можно было сбросить решение). */
  private visitSkipped = new Set<NearStop>();
  private readonly draft: RouteDraft;
  private manualMode = false;
  private holdForward = false;
  private holdLeft = false;
  private holdRight = false;
  private readonly history: SegmentRecord[] = [];
  /** Продолжаем существующий черновик, а не начинаем с нуля. */
  private readonly resumedFromDraft: boolean;
  /** Старт выбран на остановке/платформе: показываем тот же выбор объектов, что и на обычной остановке. */
  private startVisit = false;
  private startHadVisit = false;
  private startSeeds: NearStop[] = [];
  private readonly initialEdge: GraphEdge;
  private readonly initialProgress: number;
  private initialDirection: 1 | -1;

  active = true;

  constructor(
    graph: RoadGraph,
    stops: StopCandidate[],
    platforms: PlatformCandidate[],
    start: LonLat,
    mode: GraphMode,
    callbacks: DriveCallbacks,
    initialDraft?: RouteDraft,
    startOptions?: { heading?: number | null; wayIds?: Iterable<number> | null },
  ) {
    this.graph = graph;
    this.stops = stops;
    this.platforms = platforms;
    this.callbacks = callbacks;
    // При изменении существующего маршрута стартуем с его же дороги и разворачиваем
    // автобус по направлению движения исходного маршрута (а не как легло первое ребро).
    const preferredWays = startOptions?.wayIds ? new Set(startOptions.wayIds) : null;
    let first: GraphEdge | null = null;
    if (preferredWays && preferredWays.size > 0) {
      let bestDist = Infinity;
      for (const edge of graph.edges) {
        if (edge.mode !== mode || !preferredWays.has(edge.wayId)) continue;
        const d = distanceToSegment(start, edge.coords[0], edge.coords[1]);
        if (d < bestDist) { bestDist = d; first = edge; }
      }
    }
    if (!first) first = nearestEdge(graph, start, mode);
    if (!first) throw new Error('Нет подходящей дороги для старта');
    this.edge = first;
    this.initialEdge = first;
    if (startOptions?.heading !== undefined && startOptions.heading !== null && Number.isFinite(startOptions.heading)) {
      const delta = angleDelta(first.heading, startOptions.heading);
      this.direction = Math.abs(delta) <= 90 ? 1 : -1;
    }
    this.initialDirection = this.direction;
    this.progress = projectOnEndpoints(
      first.coords[0],
      first.coords[first.coords.length - 1],
      start,
    );
    this.initialProgress = this.progress;
    this.resumedFromDraft = !!initialDraft && initialDraft.path.length > 0;
    this.duration = segmentDuration(first.length, this.speedFactor);
    this.draft = initialDraft
      ? {
        mode: initialDraft.mode,
        ways: [...initialDraft.ways],
        stops: initialDraft.stops.map((stop) => ({ ...stop })),
        path: initialDraft.path.map((coord) => [coord[0], coord[1]] as LonLat),
      }
      : { mode, ways: [], stops: [], path: [] };
    this.callbacks.onEdge(first);
    this.callbacks.onPose(this.position(), this.heading(), 0);
    this.callbacks.onDraft(this.snapshot());
  }

  /** Переключить ручной режим: движение только пока зажат W/A/D, отпустил — остановился. */
  setManualMode(on: boolean): void {
    this.manualMode = on;
    if (!on) {
      this.holdForward = false;
      this.holdLeft = false;
      this.holdRight = false;
    }
  }
  isManualMode(): boolean { return this.manualMode; }
  setManualForward(held: boolean): void { this.holdForward = held; }
  setManualTurn(direction: 'left' | 'right' | null): void {
    this.holdLeft = direction === 'left';
    this.holdRight = direction === 'right';
  }
  /** Стоит ли автобус (можно добавлять остановку мышкой). */
  isStandingForAddStop(): boolean {
    if (!this.active) return false;
    if (this.state === 'start') return true;
    if (this.manualMode) {
      if (this.state === 'moving') return !this.holdForward;
      return this.state === 'junction' || this.state === 'stop' || this.state === 'waiting';
    }
    return this.state === 'junction' || this.state === 'stop' || this.state === 'waiting';
  }
  appendStops(members: RouteStop[]): void {
    for (const member of members) this.draft.stops.push({ ...member });
    this.callbacks.onDraft(this.snapshot());
  }
  replaceDraftStops(stops: RouteStop[]): void {
    this.draft.stops = stops.map((stop) => ({ ...stop }));
    this.callbacks.onDraft(this.snapshot());
  }

  /** Обновить списки остановок/платформ на ходу: prefetch может догрузить новые объекты уже после старта. */
  updateCandidates(stops: StopCandidate[], platforms: PlatformCandidate[]): void {
    this.stops = stops;
    this.platforms = platforms;
  }

  /** На остановке догрузились новые stop_position/платформы — обновить список выбора, сохранив решения. */
  refreshNearAtStop(): void {
    if (this.state !== 'stop') return;
    // На стартовом выборе показываем только выбранную пару стоп/платформа,
    // а не соседние объекты, догруженные prefetch'ем.
    if (this.startVisit) return;
    const found = this.collectNear(this.position());
    if (found.length === 0) return;
    const byKey = new Map<string, NearStop>();
    for (const item of this.visitNear) byKey.set(nearKey(item), item);
    for (const item of this.startVisit ? this.startSeeds : []) {
      if (!byKey.has(nearKey(item))) byKey.set(nearKey(item), item);
    }
    const merged = found.map((item) => byKey.get(nearKey(item)) ?? item);
    if (this.startVisit) {
      for (const item of this.visitNear) {
        if (!merged.some((entry) => nearKey(entry) === nearKey(item))) merged.push(item);
      }
      for (const item of merged) {
        if (this.visitIncluded.has(item)) continue;
        const existing = this.draft.stops.find((member) => memberKey(member) === nearKey(item));
        if (existing) this.visitIncluded.set(item, existing);
      }
    }
    this.visitNear = merged;
    // Автосозданный stop_position (companion платформы) уже включён в маршрут:
    // не показываем его как отдельный невыбранный объект, иначе его включат второй раз.
    for (const item of merged) {
      if (item.kind !== 'stop' || this.visitIncluded.has(item)) continue;
      const companion = this.companionStopMemberForStopNear(item);
      if (companion) this.visitIncluded.set(item, companion);
    }
    if (!this.near || !merged.includes(this.near)) this.near = merged[0] ?? this.near;
  }

  setSpeedFactor(factor: number): void {
    this.teleport = !Number.isFinite(factor);
    this.speedFactor = this.teleport ? 1 : Math.max(0.5, Math.min(200, factor));
    // Скорость меняется сразу, а не только на следующем сегменте: пересчитываем
    // длительность текущего движения с сохранением уже пройденной позиции.
    if (this.state === 'moving') {
      this.duration = segmentDuration(this.edge.length, this.speedFactor);
    } else if (this.state === 'rollback') {
      this.duration = Math.max(0.05, Math.min(20,
        (this.edge.length * Math.abs(this.progress - this.rollbackTarget)) / (SEGMENT_SPEED * this.speedFactor)));
    }
  }

  awaitingStart(): boolean {
    return this.state === 'start';
  }

  /** Два конца стартового ребра — по ним выбираем, куда ехать. */
  isWrongWay(): boolean {
    return this.wrongWay;
  }

  /** Старт попал в середину way — при загрузке в OSM его пришлось бы резать. */
  startInsideWay(): boolean {
    return this.progress > 0.02 && this.progress < 0.98;
  }

  startPosition(): LonLat {
    return this.position();
  }

  /** way, на котором выбран старт — для проверки, придётся ли его резать. */
  startWayId(): number {
    return this.edge.wayId;
  }

  /** Точки на дороге в ~45 м в обе стороны от старта — куда можно поехать. */
  startTargets(): { point: LonLat; reverse: boolean }[] {
    if (this.state !== 'start') return [];
    const start = this.position();
    return [
      { point: this.walkTarget(start, 1, 45), reverse: false },
      { point: this.walkTarget(start, -1, 45), reverse: true },
    ];
  }

  /** Идёт по дороге от старта в выбранную сторону, пока не наберёт нужное расстояние. */
  private walkTarget(start: LonLat, dir: 1 | -1, meters: number): LonLat {
    const coords = this.edge.coords;
    const end = dir === 1 ? coords[coords.length - 1] : coords[0];
    let left = meters - distanceMeters(start, end);
    if (left <= 0) {
      const ray = dir === 1 ? [start, ...coords.slice(1)] : [start, ...coords.slice(0, -1).reverse()];
      return pointAlongCoords(ray, meters);
    }
    let node = dir === 1 ? this.edge.to : this.edge.from;
    let heading = dir === 1 ? this.edge.heading : (this.edge.heading + 180) % 360;
    let wayId = this.edge.wayId;
    let last = end;
    const seen = new Set<string>([this.edge.id]);
    while (left > 0) {
      const candidates = node.edges
        .filter((edge) => !seen.has(edge.id) && edge.mode === this.edge.mode)
        .map((edge) => ({
          edge,
          delta: Math.abs(angleDelta(heading, edge.heading)),
          other: edge.wayId === wayId ? 0 : 1,
        }))
        .filter((item) => item.delta < 70)
        .sort((a, b) => a.other - b.other || a.delta - b.delta);
      if (candidates.length === 0) break;
      const next = candidates[0].edge;
      seen.add(next.id);
      if (left <= next.length) {
        return interpolate(next.coords[0], next.coords[1], left / Math.max(1, next.length));
      }
      left -= next.length;
      node = next.to;
      heading = next.heading;
      wayId = next.wayId;
      last = next.coords[next.coords.length - 1];
    }
    return last;
  }

  startEnds(): { a: LonLat; b: LonLat } | null {
    if (this.state !== 'start') return null;
    const coords = this.edge.coords;
    if (coords.length < 2) return null;
    return { a: coords[0], b: coords[coords.length - 1] };
  }

  /** Текущая выбранная сторона старта (1 — к концу ребра, -1 — к началу). */
  startDirection(): 1 | -1 {
    return this.direction;
  }

  /** Явно выбрать сторону старта: 1 — к концу ребра, -1 — к началу. */
  setStartDirection(direction: 1 | -1): void {
    if (this.state !== 'start') return;
    this.direction = direction;
    const tags = this.edge.tags;
    const oneway = tags.oneway === 'yes' || tags.oneway === '1' || tags.oneway === 'true';
    const reverseOnly = tags.oneway === '-1';
    this.wrongWay = direction === -1 ? oneway : reverseOnly;
    if (this.history.length === 0 && this.draft.path.length === 0) {
      this.initialDirection = direction;
    }
    this.callbacks.onPose(this.position(), this.heading(), 0);
  }

  /**
   * Старт выбран на остановке/платформе: показываем те же варианты включения
   * stop_position/платформ, что и при обычной остановке по ходу маршрута.
   */
  beginStartVisit(seeds: NearStop[] = []): boolean {
    if (this.state !== 'start') return false;
    this.startSeeds = seeds.map((item) => ({ ...item }));
    const opened = this.openStartVisit(false);
    if (opened) this.startHadVisit = true;
    return opened;
  }

  /** Открыть выбор объектов у старта (в т.ч. после отката в самое начало). */
  private openStartVisit(preserveDraft: boolean): boolean {
    this.startVisit = true;
    // На старте берём именно выбранную остановку/платформу и её пару, а не все
    // объекты в радиусе: иначе платформа следующей остановки попала бы в список
    // старта и после «Продолжить» считалась бы уже пройденной.
    const found = this.startSeeds.length > 0 ? [] : this.collectNear(this.position());
    const merged: NearStop[] = [];
    const seen = new Set<string>();
    for (const item of [...this.startSeeds, ...found]) {
      const key = nearKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    if (merged.length === 0) {
      this.startVisit = false;
      return false;
    }
    this.visitNear = merged;
    this.visitIncluded.clear();
    this.visitCompanionStops.clear();
    this.visitSkipped.clear();
    if (preserveDraft) {
      for (const item of merged) {
        const existing = this.draft.stops.find((member) => memberKey(member) === nearKey(item));
        if (existing) this.visitIncluded.set(item, existing);
      }
    }
    this.near = merged.find((item) => !this.visitIncluded.has(item)) ?? merged[0];
    this.state = 'stop';
    this.callbacks.onStop(this.near);
    return true;
  }

  /** После отката первого участка возвращаемся на старт, не завершая запись и не теряя стартовые остановки. */
  private restoreStartAfterRollback(): void {
    this.state = 'start';
    this.edge = this.initialEdge;
    this.progress = this.initialProgress;
    this.direction = this.initialDirection;
    const tags = this.edge.tags;
    const oneway = tags.oneway === 'yes' || tags.oneway === '1' || tags.oneway === 'true';
    const reverseOnly = tags.oneway === '-1';
    this.wrongWay = this.direction === -1 ? oneway : reverseOnly;
    this.pendingEdge = null;
    this.pendingTarget = null;
    this.pendingDouble = false;
    this.junction = null;
    this.near = null;
    this.visitNear = [];
    this.visitIncluded.clear();
    this.visitCompanionStops.clear();
    this.visitSkipped.clear();
    this.startVisit = false;
    this.callbacks.onJunction(null);
    this.callbacks.onStop(null);
    this.callbacks.onEdge(this.edge);
    this.callbacks.onPose(this.position(), this.heading(), 0);
    this.callbacks.onDraft(this.snapshot());
    if (this.startHadVisit && this.openStartVisit(true)) return;
    this.callbacks.onStart?.();
  }

  /** Остановки, уже оставшиеся в черновике, не предлагаем повторно сразу после отката. */
  private markDraftStopsPassed(): void {
    for (const stop of this.draft.stops) {
      const point = this.stopDraftPoint(stop);
      if (!point) continue;
      if ((stop.role ?? 'stop') === 'platform') {
        const ref = stop.platform ?? { type: 'node' as const, id: stop.stopId };
        this.passed.set(platformKey(ref), point);
      } else {
        this.passed.set(stopKey(stop.stopId), point);
      }
    }
  }

  beginMove(): void {
    if (this.state !== 'start') return;
    this.state = 'moving';
    const tags = this.edge.tags;
    const oneway = tags.oneway === 'yes' || tags.oneway === '1' || tags.oneway === 'true';
    const reverseOnly = tags.oneway === '-1';
    this.wrongWay = this.direction === -1 ? oneway : reverseOnly;
    const endProgress = this.direction === 1 ? 1 : 0;
    if (!this.resumedFromDraft) {
      // Стартовые остановки/платформы, выбранные до движения, не должны исчезать при откате.
      const baseStops = this.draft.stops.length;
      this.draft.ways = [this.edge.wayId];
      // Путь начинается ровно в точке старта (она может быть в середине ребра)
      // и идёт к тому концу ребра, куда выбрано направление — без заезда
      // назад к противоположному концу.
      const coords = this.edge.coords;
      const end = this.direction === 1 ? coords[coords.length - 1] : coords[0];
      const position = this.position();
      this.draft.path = this.manualMode
        ? [position]
        : (distanceMeters(position, end) > 0.05 ? [position, end] : [position]);
      this.history.push({
        edge: this.edge, wayAdded: true, pathStart: 0, stopsStart: baseStops,
        direction: this.direction, startProgress: this.progress, endProgress,
      });
    } else {
      // Продолжение черновика: дописываем новый участок и кладём сегмент в историю,
      // чтобы S откатывал именно его (а затем и хвост черновика), не теряя старую линию.
      const pathStart = this.draft.path.length;
      const stopsStart = this.draft.stops.length;
      const wayAdded = this.draft.ways.length === 0 || this.draft.ways[this.draft.ways.length - 1] !== this.edge.wayId;
      if (wayAdded) this.draft.ways.push(this.edge.wayId);
      const coords = this.edge.coords;
      const end = this.direction === 1 ? coords[coords.length - 1] : coords[0];
      const position = this.position();
      const appended = !this.manualMode && distanceMeters(position, end) > 0.5;
      if (appended) this.draft.path.push(end);
      else if (this.manualMode) {
        const lastPoint = this.draft.path[this.draft.path.length - 1];
        if (!lastPoint || distanceMeters(lastPoint, position) > 0.5) this.draft.path.push(position);
      }
      // Старт ровно в конце последнего way без нового пути — не плодим пустой
      // сегмент: задний ход сразу начнёт стирать хвост черновика.
      const noopStart = !appended && !wayAdded && this.direction === 1 && this.progress >= 0.999;
      if (!noopStart) {
        this.history.push({
          edge: this.edge, wayAdded, pathStart, stopsStart,
          direction: this.direction, startProgress: this.progress, endProgress,
        });
      }
    }
    this.callbacks.onDraft(this.snapshot());
  }

  hasJunction(): boolean {
    return this.state === 'junction' && !!this.junction;
  }

  setDoubleStep(on: boolean): void {
    this.doubleStep = on;
    this.pendingDouble = false;
  }

  junctionOptions(): TurnOption[] {
    return this.junction ?? [];
  }

  /** Выбрать ветку по клику на карте. */
  chooseEdge(edgeId: string, targetId?: string): boolean {
    if (this.state !== 'junction' || !this.junction) return false;
    const option = this.junction.find((item) => item.edge.id === edgeId);
    if (!option) return false;
    this.junction = null;
    this.callbacks.onJunction(null);
    this.pendingDouble = this.doubleStep || !!targetId;
    this.pendingTarget = targetId ?? null;
    this.enter(option.edge);
    return true;
  }

  stoppedAtStop(): boolean {
    return this.state === 'stop' && !!this.near;
  }

  /** Варианты продолжения с учётом ограничения угла поворота для рельсов. */
  private optionsAt(node: GraphNode, edge: GraphEdge, heading: number, prevNodeId: string): TurnOption[] {
    const options = this.graph.options(node, edge, heading, prevNodeId);
    if (edge.mode !== 'rail') return options;
    return options.filter((option) => Math.abs(option.delta) <= RAIL_MAX_TURN_DEG + 1e-6);
  }

  /** Пересчитать варианты после подгрузки новых дорог. */
  refreshJunction(): void {
    const forward = this.direction === 1;
    const travelHeading = forward ? this.edge.heading : (this.edge.heading + 180) % 360;
    const prevNodeId = forward ? this.edge.from.id : this.edge.to.id;
    if (this.state === 'waiting' && this.pendingEdge) {
      // Мы уже встали на границе way, когда в графе была только одна ветка.
      // Если новые дороги подгрузились позже, здесь может появиться развилка
      // (например, боковая улица, которую не успели загрузить при телепортации).
      const node = this.pendingEdge.from;
      const options = this.optionsAt(node, this.edge, travelHeading, prevNodeId);
      if (options.length > 1) {
        this.state = 'junction';
        this.junction = options;
        this.pendingEdge = null;
        this.callbacks.onJunction(options);
        this.callbacks.onPose(this.position(), this.heading(), 0);
        this.checkStops(this.position());
        return;
      }
      if (options.length === 1 && options[0].edge.id !== this.pendingEdge.id) {
        this.pendingEdge = options[0].edge;
        this.callbacks.onPose(this.position(), this.heading(), 0);
      }
      return;
    }
    if (this.state !== 'junction') return;
    const node = forward ? this.edge.to : this.edge.from;
    const options = this.optionsAt(node, this.edge, travelHeading, prevNodeId);
    if (options.length > 0) {
      this.junction = options;
      this.callbacks.onJunction(options);
    }
  }

  choose(choice: TurnChoice): void {
    if (this.state !== 'junction' || !this.junction || this.junction.length === 0) return;
    let selected: GraphEdge;
    if (choice === 'straight') {
      selected = this.junction.reduce((best, option) =>
        Math.abs(option.delta) < Math.abs(best.delta) ? option : best).edge;
    } else if (choice === 'left') {
      selected = this.junction[0].edge;
    } else {
      selected = this.junction[this.junction.length - 1].edge;
    }
    this.junction = null;
    this.callbacks.onJunction(null);
    this.pendingDouble = this.doubleStep;
    this.enter(selected);
  }

  /** В самом начале маршрута разворачивает автобус в обратную сторону. */
  flipStart(): boolean {
    if (this.state !== 'start') return false;
    this.setStartDirection(this.direction === 1 ? -1 : 1);
    return true;
  }

  /** Отменить текущую линию и уехать назад к предыдущей развилке. */
  rollback(): boolean {
    if (this.state === 'rollback') return false;
    // На стартовом выборе остановок ещё нечего откатывать.
    if (this.startVisit) return false;
    this.state = 'rollback';
    // при возврате назад пройденные остановки снова доступны
    this.passed.clear();
    this.pendingEdge = null;
    this.junction = null;
    this.callbacks.onJunction(null);
    this.callbacks.onStop(null);
    this.near = null;
    this.visitNear = [];
    this.visitIncluded.clear();
    this.visitCompanionStops.clear();
    this.visitSkipped.clear();
    if (this.history.length === 0 && this.draft.path.length > 1) {
      const tail = this.findLastDraftSegment();
      if (tail) {
        this.edge = tail.edge;
        this.direction = tail.direction === -1 ? -1 : 1;
        this.progress = tail.endProgress !== undefined ? tail.endProgress : 1;
        this.history.push(tail);
      }
    }
    const top = this.history[this.history.length - 1];
    const startProgress = top?.startProgress;
    this.rollbackTarget = startProgress !== undefined ? startProgress : (this.direction === 1 ? 0 : 1);
    this.duration = Math.max(0.05, Math.min(20,
      (this.edge.length * Math.abs(this.progress - this.rollbackTarget)) / (SEGMENT_SPEED * this.speedFactor)));
    return true;
  }

  /** Пропустить текущую остановку и остаться на месте (ждём «ехать»). */
  skipStop(): void {
    if (!this.near) return;
    this.passed.set(nearKey(this.near), [this.near.lon, this.near.lat]);
    this.holdAtStop();
  }

  /** Все объекты, доступные сейчас у остановки (стоп и платформы). */
  nearbyStops(): NearStop[] {
    return this.visitNear;
  }

  isNearIncluded(near: NearStop): boolean {
    return this.visitIncluded.has(near) || !!this.companionStopMemberForStopNear(near);
  }

  /** ID уже включённых в черновик stop_position (для согласованного выбора пары стоп+платформа). */
  includedStopIds(): Set<number> {
    const ids = new Set<number>();
    for (const member of this.draft.stops) {
      if ((member.role ?? 'stop') !== 'platform') ids.add(member.stopId);
    }
    return ids;
  }

  /** stop_position, автоматически добавленный на этой стоянке к платформе. */
  private companionStopMemberForStopNear(near: NearStop): RouteStop | null {
    if (near.kind !== 'stop' || !near.node) return null;
    for (const member of this.visitCompanionStops.values()) {
      if (member.stopId === near.node.id) return member;
    }
    return null;
  }

  /** В начале изменения маршрута: объекты у стартовой остановки уже учтены в маршруте. */
  markStartNearPassed(): void {
    for (const near of this.collectNear(this.position())) {
      this.passed.set(nearKey(near), [near.lon, near.lat]);
    }
  }

  isNearSkipped(near: NearStop): boolean {
    return this.visitSkipped.has(near);
  }

  private removeIncludedNear(near: NearStop): boolean {
    const existing = this.visitIncluded.get(near);
    const companionOfPlatform = this.visitCompanionStops.get(near);
    const companionForStop = this.companionStopMemberForStopNear(near);
    const targets = new Set<RouteStop>();
    if (existing) targets.add(existing);
    if (companionOfPlatform) targets.add(companionOfPlatform);
    if (companionForStop) targets.add(companionForStop);
    if (targets.size === 0) return false;
    for (const member of targets) {
      const index = this.draft.stops.indexOf(member);
      if (index >= 0) this.draft.stops.splice(index, 1);
    }
    for (const [key, member] of [...this.visitIncluded]) {
      if (targets.has(member)) this.visitIncluded.delete(key);
    }
    this.visitIncluded.delete(near);
    for (const [key, member] of [...this.visitCompanionStops]) {
      if (targets.has(member)) this.visitCompanionStops.delete(key);
    }
    return true;
  }

  /** ✔: включить объект в маршрут на этом цикле. */
  includeNear(near: NearStop): void {
    if (this.state !== 'stop' || this.isNearIncluded(near)) return;
    this.visitSkipped.delete(near);
    // Тот же stop_position уже добавлен на этой стоянке как companion платформы —
    // не дублируем его в маршруте.
    const companion = this.companionStopMemberForStopNear(near);
    if (companion) {
      this.visitIncluded.set(near, companion);
      return;
    }
    const member = this.memberFor(near);
    const key = memberKey(member);
    for (const existing of [...this.visitIncluded.values(), ...this.visitCompanionStops.values()]) {
      if (memberKey(existing) === key) {
        this.visitIncluded.set(near, existing);
        return;
      }
    }
    this.draft.stops.push(member);
    this.visitIncluded.set(near, member);
    this.callbacks.onDraft(this.snapshot());
  }

  /** ✖: пропустить объект на этом цикле (решение можно сбросить через ↩). */
  skipNear(near: NearStop): void {
    if (this.state !== 'stop' || this.visitSkipped.has(near)) return;
    this.visitSkipped.add(near);
    if (this.removeIncludedNear(near)) this.callbacks.onDraft(this.snapshot());
  }

  /** ↩: сбросить решение по объекту до выбора ✔/✖ (и исключить его из маршрута, если был выбран). */
  resetNear(near: NearStop): void {
    if (this.state !== 'stop') return;
    this.visitSkipped.delete(near);
    if (this.removeIncludedNear(near)) this.callbacks.onDraft(this.snapshot());
  }


  /** Включить/вернуть объект у текущей остановки: добавляет член в маршрут или убирает его. */
  toggleNear(near: NearStop): void {
    if (this.state !== 'stop') return;
    if (this.isNearIncluded(near) || this.visitSkipped.has(near)) this.resetNear(near);
    else this.includeNear(near);
  }

  companionStopFor(near: NearStop): RouteStop | null {
    return this.visitCompanionStops.get(near) ?? null;
  }

  /** Добавить авто-созданный stop_position перед включённой платформой. */
  addCompanionStop(platformNear: NearStop, stopMember: RouteStop): void {
    if (this.state !== 'stop') return;
    const platformMember = this.visitIncluded.get(platformNear);
    if (!platformMember || this.visitCompanionStops.has(platformNear)) return;
    const index = this.draft.stops.indexOf(platformMember);
    if (index < 0) return;
    const key = memberKey(stopMember);
    // На этой стоянке такой stop_position уже выбран (например, вручную) — не дублируем.
    for (const existing of [...this.visitIncluded.values(), ...this.visitCompanionStops.values()]) {
      if (memberKey(existing) === key) return;
    }
    this.draft.stops.splice(index, 0, stopMember);
    this.visitCompanionStops.set(platformNear, stopMember);
    const stopNear = this.visitNear.find((item) => item.kind === 'stop' && item.node?.id === stopMember.stopId);
    if (stopNear) this.visitIncluded.set(stopNear, stopMember);
    this.callbacks.onDraft(this.snapshot());
  }

  /** way и два соседних узла текущего ребра — куда вставить автосозданную остановку. */
  currentEdgeAttachInfo(): { wayId: number; nodeA: number; nodeB: number } {
    return { wayId: this.edge.wayId, nodeA: this.edge.wayNodeA, nodeB: this.edge.wayNodeB };
  }

  /** Нормальная проекция точки на текущее ребро дороги, по которому едем. */
  projectOnCurrentEdge(point: LonLat): { point: LonLat; dist: number } | null {
    let best: { point: LonLat; dist: number } | null = null;
    const coords = this.edge.coords;
    for (let i = 1; i < coords.length; i++) {
      const hit = nearestPointOnSegment(point, coords[i - 1], coords[i]);
      if (!best || hit.dist < best.dist) best = hit;
    }
    return best;
  }

  /**
   * Проекция на текущее ребро или на продолжение той же проезжей части (следующее
   * ребро, соединённое с текущим и с тем же направлением). Нужна у перекрёстка, когда
   * платформа/остановка фактически лежит на следующем way, а автобус ещё на предыдущем.
   */
  /**
   * Текущее ребро и следующие рёбра той же проезжей части ПО ХОДУ движения:
   * общий узел, тот же режим и небольшой угол поворота. Крутой поворот на другую
   * улицу сюда не попадает — иначе остановки/платформы с соседней улицы
   * подсвечивались бы ещё до поворота.
   */
  private continuationEdges(): GraphEdge[] {
    const cacheKey = this.edge.id + '|' + this.direction + '|' + this.graph.edges.length;
    if (cacheKey === this.continuationCacheKey) return this.continuationCacheEdges;
    const out: GraphEdge[] = [];
    const seen = new Set<string>();
    const mode = this.edge.mode;
    const startNode = this.direction === 1 ? this.edge.to : this.edge.from;
    const queue: Array<{ edge: GraphEdge; node: GraphNode; heading: number; depth: number }> = [
      { edge: this.edge, node: startNode, heading: this.heading(), depth: 0 },
    ];
    while (queue.length > 0) {
      const item = queue.shift()!;
      if (seen.has(item.edge.id)) continue;
      seen.add(item.edge.id);
      out.push(item.edge);
      if (item.depth >= 4) continue;
      for (const next of item.node.edges) {
        if (next.mode !== mode || seen.has(next.id)) continue;
        if (Math.abs(angleDelta(item.heading, next.heading)) > 55) continue;
        queue.push({ edge: next, node: next.to, heading: next.heading, depth: item.depth + 1 });
      }
    }
    this.continuationCacheKey = cacheKey;
    this.continuationCacheEdges = out;
    return out;
  }

  /** Расстояние до ближайшей дороги вообще (с кэшем по точке и размеру графа). */
  private nearestRoadEdgeDistance(point: LonLat): number {
    const graphSize = this.graph.edges.length;
    if (graphSize !== this.nearestRoadCacheGraphSize) {
      this.nearestRoadCache.clear();
      this.nearestRoadCacheGraphSize = graphSize;
    }
    const key = Math.round(point[0] * 1e7) + ',' + Math.round(point[1] * 1e7);
    const cached = this.nearestRoadCache.get(key);
    if (cached !== undefined) return cached;
    let nearest = Infinity;
    for (const edge of this.graph.edges) {
      if (edge.mode !== this.edge.mode) continue;
      const d = distanceToSegment(point, edge.coords[0], edge.coords[edge.coords.length - 1]);
      if (d < nearest) nearest = d;
    }
    this.nearestRoadCache.set(key, nearest);
    return nearest;
  }

  /** Расстояние от точки до ближайшего ребра из набора (в метрах). */
  private distanceToEdges(point: LonLat, edges: GraphEdge[]): number {
    let best = Infinity;
    for (const edge of edges) {
      const d = distanceToSegment(point, edge.coords[0], edge.coords[edge.coords.length - 1]);
      if (d < best) best = d;
    }
    return best;
  }

  /**
   * Принадлежит ли точка (остановка/центр платформы) именно текущей проезжей части,
   * а не соседней улице, даже если та проходит рядом с перекрёстком.
   * Сравниваем расстояние до текущей дороги с расстоянием до ближайшей дороги вообще:
   * у остановки на боковой улице ближайшая дорога — эта боковая улица, поэтому не наша.
   * tolerance — запас на платформу, стоящую в стороне от своей проезжей части.
   */
  private pointBelongsToCurrentRoad(point: LonLat, tolerance: number): boolean {
    const roads = this.continuationEdges();
    const own = this.distanceToEdges(point, roads);
    if (!Number.isFinite(own)) return false;
    const nearest = this.nearestRoadEdgeDistance(point);
    return own <= nearest + tolerance;
  }

  projectOnCurrentOrContinuation(point: LonLat): { point: LonLat; dist: number; wayId: number; nodeA: number; nodeB: number } | null {
    let best: { point: LonLat; dist: number; wayId: number; nodeA: number; nodeB: number } | null = null;
    for (const edge of this.continuationEdges()) {
      for (let i = 1; i < edge.coords.length; i++) {
        const hit = nearestPointOnSegment(point, edge.coords[i - 1], edge.coords[i]);
        if (!best || hit.dist < best.dist) {
          best = { point: hit.point, dist: hit.dist, wayId: edge.wayId, nodeA: edge.wayNodeA, nodeB: edge.wayNodeB };
        }
      }
    }
    return best;
  }

  /**
   * Стоит ли существующий stop_position на текущей дороге, а не на старой/соседней
   * половине. В пределах 2 м от ребра — да. Если дальше (криво нарисованная остановка
   * в стороне от дороги), считаем своей только когда текущее ребро — ближайшая к точке
   * дорога того же типа; иначе стоп остался на старой проезжей части.
   */
  isStopOnCurrentRoad(point: LonLat): boolean {
    // Недостаточно «в пределах 2 м от линии»: на перекрёстке остановка с боковой
    // улицы может быть в метре от нашей проезжей части. Проверяем, что ближайшая
    // к ней дорога — именно текущая (или её прямое продолжение).
    return this.pointBelongsToCurrentRoad(point, 0.75);
  }

  /** Закончить выбор у остановки («Ехать далее»): все объекты считаются пройденными, едем. */
  leaveStop(): boolean {
    if (this.state !== 'stop' || !this.near) return false;
    for (const near of this.visitNear) this.passed.set(nearKey(near), [near.lon, near.lat]);
    this.passed.set(nearKey(this.near), [this.near.lon, this.near.lat]);
    const wasStartVisit = this.startVisit;
    this.startVisit = false;
    this.visitNear = [];
    this.visitIncluded.clear();
    this.visitCompanionStops.clear();
    this.visitSkipped.clear();
    this.near = null;
    if (wasStartVisit) {
      // Выбор остановок/платформ на старте сделан — теперь выбираем направление движения.
      this.state = 'start';
      this.callbacks.onStop(null);
      this.callbacks.onDraft(this.snapshot());
      this.callbacks.onStart?.();
      this.callbacks.onPose(this.position(), this.heading(), 0);
      return true;
    }
    this.state = 'moving';
    this.callbacks.onStop(null);
    return true;
  }

  /** Стоим после ✔/✖: движение только по явной команде (W, кружок, клик по дороге). */
  expectingGo(): boolean {
    return this.state === 'waiting';
  }

  /** Стоим на стыке way: следующая дорога ждёт команды «ехать». */
  atWayBoundary(): boolean {
    return this.state === 'waiting' && !!this.pendingEdge;
  }

  /** Продолжить движение со стоянки. */
  resume(): boolean {
    if (this.state !== 'waiting') return false;
    const next = this.pendingEdge;
    if (next) {
      this.pendingEdge = null;
      this.enter(next);
      return true;
    }
    this.state = 'moving';
    return true;
  }

  /** Кружок «ехать» — точка на дороге чуть впереди автобуса. */
  resumePoint(): LonLat | null {
    if (this.state !== 'waiting') return null;
    if (this.pendingEdge) return pointAlongCoords(this.pendingEdge.coords, 28);
    const coords = this.edge.coords;
    const a = coords[0];
    const b = coords[coords.length - 1];
    const step = 28 / Math.max(1, this.edge.length);
    const t = this.direction === 1
      ? Math.min(1, this.progress + step)
      : Math.max(0, this.progress - step);
    return interpolate(a, b, t);
  }

  /** Участок текущего ребра от автобуса до узла впереди — для клика «ехать». */
  roadAhead(): LonLat[] {
    if (this.pendingEdge) {
      const next = this.pendingEdge.coords;
      return [next[0], pointAlongCoords(next, 30)];
    }
    const coords = this.edge.coords;
    const a = coords[0];
    const b = coords[coords.length - 1];
    const t = Math.min(1, Math.max(0, this.progress));
    return [interpolate(a, b, t), this.direction === 1 ? b : a];
  }

  /** Закрыть стоянку у остановки и перейти в ожидание «ехать». */
  private holdAtStop(): void {
    this.near = null;
    this.visitNear = [];
    this.visitIncluded.clear();
    this.visitCompanionStops.clear();
    this.visitSkipped.clear();
    this.state = 'waiting';
    this.callbacks.onStop(null);
    this.callbacks.onDraft(this.snapshot());
  }

  /** Поменять порядок членов маршрута. */
  moveMember(from: number, to: number): void {
    const list = this.draft.stops;
    if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return;
    const [item] = list.splice(from, 1);
    list.splice(to, 0, item);
    this.callbacks.onDraft(this.snapshot());
  }

  removeStop(index: number): void {
    if (index < 0 || index >= this.draft.stops.length) return;
    this.draft.stops.splice(index, 1);
    this.callbacks.onDraft(this.snapshot());
  }

  /** Ручное добавление члена отношения (кнопка «+ член»). */
  insertMember(index: number, member: RouteStop): void {
    const at = Math.max(0, Math.min(this.draft.stops.length, index));
    this.draft.stops.splice(at, 0, { ...member });
    this.callbacks.onDraft(this.snapshot());
  }

  /** Роль члена маршрута: обычная, только вход или только выход. */
  setMemberAccess(index: number, access?: StopAccess): void {
    const member = this.draft.stops[index];
    if (!member) return;
    member.access = access;
    member.accessAuto = false;
    this.callbacks.onDraft(this.snapshot());
  }

  /** Синхронизировать авто-роли входа/выхода из нормализованного снимка обратно в черновик. */
  syncStopAccess(stops: RouteStop[]): void {
    this.draft.stops.forEach((member, index) => {
      const source = stops[index];
      if (!source) return;
      member.access = source.access;
      member.accessAuto = source.accessAuto;
    });
  }

  /** Space на остановке: включить или вернуть ближайший объект у остановки. */
  toggleStop(): void {
    if (!this.near) return;
    this.toggleNear(this.near);
  }

  /** Старт выбран на остановке — сразу включаем её в маршрут. */
  addInitialStop(stop: StopCandidate, created?: CreatedStop): void {
    const key = stopKey(stop.node.id);
    if (this.draft.stops.some((item) => memberKey(item) === key)) return;
    this.draft.stops.push({
      stopId: stop.node.id,
      role: 'stop',
      label: stop.label,
      created,
    });
    this.passed.set(key, [stop.lon, stop.lat]);
    // Парная платформа стартовой остановки тоже не должна сразу спрашиваться повторно.
    if (stop.platform) {
      const linked = this.platforms.find((item) => platformKey(item.ref) === platformKey(stop.platform!));
      if (linked) this.passed.set(platformKey(linked.ref), [linked.lon, linked.lat]);
    }
    this.callbacks.onDraft(this.snapshot());
  }

  /** Старт выбран на платформе — сразу включаем её в маршрут и не спрашиваем про неё снова. */
  addInitialPlatform(platform: PlatformCandidate): void {
    const key = platformKey(platform.ref);
    if (!this.draft.stops.some((item) => memberKey(item) === key)) {
      this.draft.stops.push({
        stopId: platform.ref.id,
        role: 'platform',
        platform: platform.ref,
        label: platform.label,
      });
    }
    this.passed.set(key, [platform.lon, platform.lat]);
    this.callbacks.onDraft(this.snapshot());
  }

  includeStop(): void {
    if (!this.near) return;
    this.toggleNear(this.near);
  }

  stop(): void {
    this.active = false;
    this.state = 'idle';
    this.startVisit = false;
    this.visitNear = [];
    this.visitIncluded.clear();
    this.visitCompanionStops.clear();
    this.visitSkipped.clear();
    this.near = null;
    this.callbacks.onJunction(null);
    this.callbacks.onStop(null);
  }

  update(dt: number): void {
    if (!this.active || this.state === 'start' || this.state === 'idle'
        || this.state === 'waiting' || this.state === 'checking') return;
    if (this.state === 'junction') {
      if (this.manualMode) {
        if (this.holdLeft) this.choose('left');
        else if (this.holdRight) this.choose('right');
        else if (this.holdForward) this.choose('straight');
      }
      return;
    }
    if (this.state === 'stop') return;

    if (this.state === 'moving' && this.manualMode) {
      if (!this.holdForward) return;
      const metersPerSec = ROUTE_SPEED_BASE * this.speedFactor;
      const delta = (dt * metersPerSec) / Math.max(0.5, this.edge.length);
      const from = this.progress;
      const to = this.teleport
        ? (this.direction === 1 ? 1 : 0)
        : Math.max(0, Math.min(1, from + delta * this.direction));
      const travelMeters = Math.abs(to - from) * Math.max(1, this.edge.length);
      const steps = Math.min(32, Math.max(1, Math.ceil(travelMeters / 4)));
      const appendPoint = (point: LonLat): void => {
        const last = this.draft.path[this.draft.path.length - 1];
        if (!last || distanceMeters(last, point) > 0.5) this.draft.path.push(point);
      };
      for (let k = 1; k <= steps; k++) {
        this.progress = from + (to - from) * (k / steps);
        const stepPos = this.position();
        appendPoint(stepPos);
        this.checkStops(stepPos);
        if (this.state !== 'moving') {
          this.snapToNear();
          appendPoint(this.position());
          this.callbacks.onDraft(this.snapshot());
          this.pose();
          return;
        }
      }
      this.progress = to;
      this.callbacks.onDraft(this.snapshot());
      this.pose();
      if (to >= 1 || to <= 0) this.arrive();
      return;
    }

    if (this.state === 'moving') {
      const from = this.progress;
      const to = this.teleport
        ? (this.direction === 1 ? 1 : 0)
        : from + (dt / this.duration) * this.direction;
      const clamped = Math.max(0, Math.min(1, to));
      // Остановку ищем на всём отрезке кадра: на большой скорости автобус
      // проскакивал её между кадрами и «улетал» дальше по дороге.
      // Шаг считаем по метрам, а не по 2% длины way: иначе на коротких way
      // при ×25/×100 получались десятки лишних проверок collectNear за кадр.
      const travelMeters = Math.abs(clamped - from) * Math.max(1, this.edge.length);
      const steps = Math.min(32, Math.max(1, Math.ceil(travelMeters / 4)));
      for (let k = 1; k <= steps; k++) {
        this.progress = from + (clamped - from) * (k / steps);
        this.checkStops(this.position());
        if (this.state !== 'moving') {
          // Встаём ровно у остановки, а не там, где кончился шаг кадра.
          this.snapToNear();
          this.pose();
          return;
        }
      }
      this.progress = clamped;
      this.pose();
      if (to >= 1 || to <= 0) this.arrive();
      return;
    }

    if (this.teleport) {
      this.progress = this.rollbackTarget;
      this.pose();
      this.finishRollback();
      return;
    }
    const step = dt / this.duration;
    if (this.progress < this.rollbackTarget) {
      this.progress = Math.min(this.rollbackTarget, this.progress + step);
    } else {
      this.progress = Math.max(this.rollbackTarget, this.progress - step);
    }
    this.pose();
    if (Math.abs(this.progress - this.rollbackTarget) < 1e-6) this.finishRollback();
  }

  private arrive(): void {
    const forward = this.direction === 1;
    const node = forward ? this.edge.to : this.edge.from;
    const travelHeading = forward ? this.edge.heading : (this.edge.heading + 180) % 360;
    const prevNodeId = forward ? this.edge.from.id : this.edge.to.id;
    const options = this.optionsAt(node, this.edge, travelHeading, prevNodeId);
    if (this.manualMode && !this.pendingTarget && !this.pendingDouble) {
      if (options.length > 0) {
        const choice = this.holdLeft ? 'left' : this.holdRight ? 'right' : this.holdForward ? 'straight' : null;
        if (choice) {
          let selected: GraphEdge;
          if (choice === 'straight') {
            selected = options.reduce((best, option) => Math.abs(option.delta) < Math.abs(best.delta) ? option : best).edge;
          } else if (choice === 'left') {
            selected = options[0].edge;
          } else {
            selected = options[options.length - 1].edge;
          }
          this.enter(selected);
          return;
        }
        if (options.length > 1) {
          this.state = 'junction';
          this.junction = options;
          this.callbacks.onJunction(options);
          this.callbacks.onPose(this.position(), this.heading(), 0);
          this.checkStops(this.position());
          return;
        }
        this.pendingEdge = options[0].edge;
        this.state = 'waiting';
        this.callbacks.onJunction(null);
        this.callbacks.onPose(this.position(), this.heading(), 0);
        this.checkStops(this.position());
        // Если в графе была загружена только одна ветка, догружаем окрестность узла:
        // после ответа refreshJunction покажет появившиеся варианты поворота.
        void this.callbacks.ensureRoads(node).then(() => {
          if (this.active && this.state === 'waiting') this.refreshJunction();
        });
        return;
      }
    }
    if (this.pendingTarget && options.length > 0) {
      const target = this.pendingTarget;
      this.pendingTarget = null;
      this.pendingDouble = false;
      const match = options.find((option) => option.edge.id === target)
        ?? options.reduce((best, option) => Math.abs(option.delta) < Math.abs(best.delta) ? option : best);
      this.enter(match.edge);
      return;
    }
    if (this.pendingDouble && options.length > 0) {
      this.pendingDouble = false;
      const straight = options.reduce((best, option) =>
        Math.abs(option.delta) < Math.abs(best.delta) ? option : best);
      this.enter(straight.edge);
      return;
    }
    if (options.length > 1) {
      this.state = 'junction';
      this.junction = options;
      this.callbacks.onJunction(options);
      this.callbacks.onPose(this.position(), this.heading(), 0);
      this.checkStops(this.position());
      return;
    }

    // Перед развилкой догружаем окрестность узла: иначе новый поворот
    // мог не попасть в граф и был бы пропущен.
    this.state = 'checking';
    this.callbacks.onJunction(null);
    void this.callbacks.ensureRoads(node).then(() => {
      if (!this.active || this.state !== 'checking') return;
      const refreshed = this.optionsAt(node, this.edge, travelHeading, prevNodeId);
      if (refreshed.length > 1) {
        this.state = 'junction';
        this.junction = refreshed;
        this.callbacks.onJunction(refreshed);
        this.callbacks.onPose(this.position(), this.heading(), 0);
        this.checkStops(this.position());
        return;
      }
      // Один вариант: если это тот же way — продолжаем сами; если way
      // закончился и начался другой, встаём и ждём «ехать».
      if (refreshed.length === 1) {
        const next = refreshed[0].edge;
        if (next.wayId !== this.edge.wayId) {
          this.pendingEdge = next;
          this.state = 'waiting';
          this.callbacks.onPose(this.position(), this.heading(), 0);
          return;
        }
        this.enter(next);
        return;
      }
      this.active = false;
      this.state = 'idle';
      this.callbacks.onFinished();
    });
  }

  private enter(edge: GraphEdge): void {
    this.wrongWay = edge.contra === true;
    this.direction = 1;
    this.edge = edge;
    this.progress = 0;
    this.duration = segmentDuration(edge.length, this.speedFactor);
    this.state = 'moving';
    this.near = null;
    this.visitNear = [];
    this.visitIncluded.clear();
    this.visitCompanionStops.clear();
    this.visitSkipped.clear();
    this.callbacks.onEdge(edge);

    const wayAdded = this.draft.ways[this.draft.ways.length - 1] !== edge.wayId;
    if (wayAdded) this.draft.ways.push(edge.wayId);
    const pathStart = this.draft.path.length;
    const stopsStart = this.draft.stops.length;
    if (this.manualMode) {
      const pos = this.position();
      const last = this.draft.path[this.draft.path.length - 1];
      if (!last || distanceMeters(last, pos) > 0.5) this.draft.path.push(pos);
    } else {
      for (const coord of edge.coords) {
        const last = this.draft.path[this.draft.path.length - 1];
        if (!last || distanceMeters(last, coord) > 0.5) this.draft.path.push(coord);
      }
    }
    this.history.push({ edge, wayAdded, pathStart, stopsStart, direction: 1, startProgress: 0, endProgress: 1 });
    this.callbacks.onDraft(this.snapshot());
  }

  private finishRollback(): void {
    const record = this.history.pop();
    if (!record) {
      this.state = 'moving';
      return;
    }
    this.draft.stops.length = Math.min(this.draft.stops.length, record.stopsStart);
    this.draft.path.length = Math.min(this.draft.path.length, record.pathStart);
    if (record.wayAdded && this.draft.ways.length > 0) this.draft.ways.pop();

    if (this.history.length === 0 && !this.resumedFromDraft) {
      // Откатились к самому началу новой записи: остаёмся в режиме вождения,
      // сохраняем стартовые остановки/платформы и снова даём выбрать направление
      // (или стартовые объекты), а не завершаем маршрут с очисткой выбора.
      this.draft.ways.length = 0;
      this.draft.path.length = 0;
      this.restoreStartAfterRollback();
      return;
    }

    // История могла закончиться на стыке нового участка и старого черновика:
    // подхватываем последний сегмент черновика, чтобы задний ход продолжал стирать
    // линию маршрута, а не останавливался на границе.
    if (this.history.length === 0 && this.draft.path.length > 1) {
      const tail = this.findLastDraftSegment();
      if (tail) this.history.push(tail);
    }
    if (this.history.length === 0) {
      this.active = false;
      this.state = 'idle';
      this.callbacks.onDraft(this.snapshot());
      this.callbacks.onFinished();
      return;
    }
    this.markDraftStopsPassed();
    this.restoreAtRecord(this.history[this.history.length - 1]);
  }

  /** Вернуть автобус к концу сегмента record (развилка/точка продолжения). */
  private restoreAtRecord(record: SegmentRecord): void {
    const direction: 1 | -1 = record.direction === -1 ? -1 : 1;
    this.edge = record.edge;
    this.direction = direction;
    this.progress = record.endProgress !== undefined
      ? record.endProgress
      : (direction === 1 ? 1 : 0);
    this.wrongWay = false;
    this.pendingEdge = null;
    this.pendingTarget = null;
    this.pendingDouble = false;
    const atEnd = Math.abs(this.progress - 1) <= 0.02 || Math.abs(this.progress) <= 0.02;
    if (!atEnd) {
      // Черновик обрезан/остановлен посередине way — продолжаем с этой точки.
      this.state = 'start';
      this.junction = null;
      this.callbacks.onJunction(null);
      this.callbacks.onEdge(record.edge);
      this.callbacks.onPose(this.position(), record.edge.heading, 0);
      this.callbacks.onDraft(this.snapshot());
      this.callbacks.onStart?.();
      return;
    }
    const atTo = this.progress > 0.5;
    const prevNode = atTo ? record.edge.to : record.edge.from;
    const prevNodeId = atTo ? record.edge.from.id : record.edge.to.id;
    const prevHeading = atTo ? record.edge.heading : (record.edge.heading + 180) % 360;
    this.state = 'junction';
    this.junction = this.optionsAt(prevNode, record.edge, prevHeading, prevNodeId);
    this.callbacks.onJunction(this.junction.length > 0 ? this.junction : null);
    this.callbacks.onEdge(record.edge);
    this.callbacks.onPose(this.position(), prevHeading, 0);
    this.callbacks.onDraft(this.snapshot());
  }

  /** Найти в графе ребро, соответствующее участку полилинии черновика a→b. */
  private edgeForSegment(a: LonLat, b: LonLat, requiredWayId?: number): GraphEdge | null {
    if (distanceMeters(a, b) <= 0.5) return null;
    const mode = this.draft.mode;
    const allowedWays = new Set(this.draft.ways);
    let best: { edge: GraphEdge; score: number } | null = null;
    for (const edge of this.graph.edges) {
      if (edge.mode !== mode) continue;
      if (requiredWayId !== undefined) {
        if (edge.wayId !== requiredWayId) continue;
      } else if (allowedWays.size > 0 && !allowedWays.has(edge.wayId)) {
        continue;
      }
      const c0 = edge.coords[0];
      const c1 = edge.coords[edge.coords.length - 1];
      const distA = distanceToSegment(a, c0, c1);
      const distB = distanceToSegment(b, c0, c1);
      if (distA > 2.5 || distB > 2.5) continue;
      const ta = projectOnEndpoints(c0, c1, a);
      const tb = projectOnEndpoints(c0, c1, b);
      if (tb < ta - 0.02) continue;
      const score = (distA + distB) * 100
        + (Math.abs(ta) + Math.abs(tb - 1)) * edge.length;
      if (!best || score < best.score) best = { edge, score };
    }
    return best?.edge ?? null;
  }

  /** Расстояние вдоль текущей полилинии черновика до точки с индексом index. */
  private pathDistanceToIndex(index: number): number {
    const path = this.draft.path;
    let acc = 0;
    for (let i = 1; i <= index && i < path.length; i++) {
      acc += distanceMeters(path[i - 1], path[i]);
    }
    return acc;
  }

  /** Расстояние вдоль полилинии до ближайшей к point точки (или null, если далеко). */
  private pathAlong(point: LonLat): number | null {
    const path = this.draft.path;
    let acc = 0;
    let best = Infinity;
    let bestAlong = 0;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1];
      const b = path[i];
      const segLen = distanceMeters(a, b);
      const hit = nearestPointOnSegment(point, a, b);
      if (hit.dist < best) {
        best = hit.dist;
        bestAlong = acc + projectOnEndpoints(a, b, point) * segLen;
      }
      acc += segLen;
    }
    return best <= 150 ? bestAlong : null;
  }

  private stopDraftPoint(stop: RouteStop): LonLat | null {
    if (stop.created) return [stop.created.lon, stop.created.lat];
    if ((stop.role ?? 'stop') === 'platform' && stop.platform) {
      const ref = stop.platform;
      const found = this.platforms.find((item) => item.ref.type === ref.type && item.ref.id === ref.id)
        ?? this.platforms.find((item) => item.ref.id === ref.id);
      if (found) return [found.lon, found.lat];
    }
    const candidate = this.stops.find((item) => item.node.id === stop.stopId);
    if (candidate) return [candidate.lon, candidate.lat];
    return null;
  }

  /**
   * Восстановить по полилинии последний сегмент старого черновика:
   * нужен, чтобы «назад» стирал и ранее нарисованную часть маршрута.
   */
  private findLastDraftSegment(): SegmentRecord | null {
    const path = this.draft.path;
    const n = path.length;
    if (n < 2) return null;
    const a = path[n - 2];
    const b = path[n - 1];
    const edge = this.edgeForSegment(a, b);
    if (!edge) return null;
    let wayAdded = true;
    if (n > 2) {
      const prevEdge = this.edgeForSegment(path[n - 3], path[n - 2], edge.wayId);
      if (prevEdge) wayAdded = false;
    }
    const pathStart = n > 2 ? n - 1 : 0;
    const startAlong = this.pathDistanceToIndex(n - 2);
    let stopsStart = 0;
    for (const stop of this.draft.stops) {
      const pt = this.stopDraftPoint(stop);
      const along = pt ? this.pathAlong(pt) : null;
      if (along === null || along <= startAlong + 1) stopsStart += 1;
    }
    const startProgress = projectOnEndpoints(edge.coords[0], edge.coords[1], a);
    const endProgress = projectOnEndpoints(edge.coords[0], edge.coords[1], b);
    return {
      edge,
      wayAdded,
      pathStart,
      stopsStart,
      direction: 1,
      startProgress,
      endProgress,
    };
  }

  /** Ставит автобус в точку остановки на текущем ребре. */
  private snapToNear(): void {
    if (!this.near) return;
    const coords = this.edge.coords;
    const t = projectOnEndpoints(coords[0], coords[coords.length - 1], [this.near.lon, this.near.lat]);
    if (Number.isFinite(t)) this.progress = Math.max(0, Math.min(1, t));
  }

  private heading(): number {
    return this.direction === 1 ? this.edge.heading : (this.edge.heading + 180) % 360;
  }

  private pose(): void {
    this.callbacks.onPose(this.position(), this.heading(), 0);
  }

  private position(): LonLat {
    const a = this.edge.coords[0];
    const b = this.edge.coords[this.edge.coords.length - 1];
    const t = this.state === 'moving' ? ease(this.progress) : this.progress;
    return interpolate(a, b, Math.min(1, Math.max(0, t)));
  }

  private memberFor(near: NearStop): RouteStop {
    return routeMemberFor(near);
  }

  /** Все доступные остановки и платформы в радиусе стоянки на текущем ребре. */
  /**
   * Платформа стоит у текущей дороги, даже если ближе к ней проходит параллельный
   * проезд/сервисная дорога или она сдвинута на тротуар в 10–25 м от оси.
   * Разрешаем такую платформу, только если её проекция на продолжение текущей
   * дороги приходится на середину ребра (платформы боковых улиц у перекрёстка
   * проецируются в конец/начало ребра и по-прежнему отсекаются).
   */
  private platformBesideCurrentRoad(platform: PlatformCandidate): boolean {
    const center: LonLat = [platform.lon, platform.lat];
    if (this.pointBelongsToCurrentRoad(center, 2.5)) return true;
    // Платформа в стороне от оси (тротуар/карман), но рядом со stop_position на текущей
    // дороге (обычно из того же stop_area): у перекрёстка её проекция попадает на конец
    // ребра и раньше отсекалась проверкой «не ближе 4 м к концу сегмента». Если стоп на
    // текущей дороге, такую платформу нужно предлагать вместе с ним.
    for (const stop of this.stops) {
      if (this.passed.has(stopKey(stop.node.id))) continue;
      if (distanceMeters(center, [stop.lon, stop.lat]) > 35) continue;
      if (this.isStopOnCurrentRoad([stop.lon, stop.lat])) return true;
    }
    const edges = this.continuationEdges();
    const own = this.distanceToEdges(center, edges);
    if (!Number.isFinite(own) || own > 30) return false;
    for (const edge of edges) {
      const coords = edge.coords;
      for (let i = 1; i < coords.length; i++) {
        const a = coords[i - 1];
        const b = coords[i];
        const hit = nearestPointOnSegment(center, a, b);
        if (hit.dist > own + 0.5) continue;
        if (distanceMeters(a, b) < 1) continue;
        if (distanceMeters(a, hit.point) >= 4 && distanceMeters(b, hit.point) >= 4) return true;
      }
    }
    return false;
  }

  private collectNear(position: LonLat): NearStop[] {
    const found: Array<{ near: NearStop; dist: number }> = [];
    const edgeA = this.edge.coords[0];
    const edgeB = this.edge.coords[this.edge.coords.length - 1];
    // Остановка должна проецироваться на текущее ребро (с небольшим запасом у концов,
    // иначе платформа у перекрёстка, чуть выходящая за конец way, терялась).
    const onCurrentEdge = (point: LonLat): boolean => {
      const t = rawProjectionT(edgeA, edgeB, point);
      return t >= -0.06 && t <= 1.06;
    };
    const seen = new Set<string>();
    // Дешёвый плоский префильтр: отсекает далёкие остановки без sin/cos в distanceMeters.
    const px = 111320 * Math.cos(position[1] * Math.PI / 180);
    const py = 110540;
    const quickDist = (point: LonLat): number => {
      const dx = (point[0] - position[0]) * px;
      const dy = (point[1] - position[1]) * py;
      return Math.hypot(dx, dy);
    };
    const addNear = (near: NearStop, dist: number): void => {
      const key = nearKey(near);
      if (seen.has(key)) return;
      seen.add(key);
      found.push({ near, dist });
    };
    const nearStopByKey = new Map<string, StopCandidate>();
    for (const stop of this.stops) {
      if (this.passed.has(stopKey(stop.node.id))) continue;
      const stopPoint: LonLat = [stop.lon, stop.lat];
      if (quickDist(stopPoint) > STOP_RADIUS + 4) continue;
      const dist = distanceMeters(position, stopPoint);
      // stop_position может быть отдельной нодой не в составе way (просто лежит на дороге)
      // или на следующем way той же проезжей части — проверяем по геометрии дороги, а не по way.nodes.
      if (dist <= STOP_RADIUS && this.isStopOnCurrentRoad(stopPoint)) {
        nearStopByKey.set(stopKey(stop.node.id), stop);
        addNear({
          kind: 'stop',
          label: stop.label,
          lon: stop.lon,
          lat: stop.lat,
          node: stop.node,
          platform: stop.platform,
        }, dist);
      }
    }
    for (const platform of this.platforms) {
      if (this.passed.has(platformKey(platform.ref))) continue;
      // Дешёвый префильтр по расстоянию до платформы: не проверяем принадлежность
      // дороге для сотен платформ по всему городу на каждом шаге движения.
      if (quickDist([platform.lon, platform.lat]) > PLATFORM_RADIUS + 120) continue;
      // Для линейной/площадной платформы берём ближайшую к автобусу точку на её геометрии.
      const platformPoint = nearestPointOnPlatformCandidate(platform, position);
      const dist = distanceMeters(position, platformPoint);
      if (dist > PLATFORM_RADIUS || !onCurrentEdge(platformPoint)) continue;
      // Платформа должна относиться к текущей проезжей части: проверяем по её
      // центру/ноде, а не только по проекции на продолжение нашего ребра.
      // Иначе платформа с боковой улицы за перекрёстком подсвечивается до поворота.
      if (!this.platformBesideCurrentRoad(platform)) continue;
      addNear({
        kind: 'platform',
        label: platform.label,
        lon: platformPoint[0],
        lat: platformPoint[1],
        ref: platform.ref,
      }, dist);
    }
    // Пара stop_position + платформа всегда предлагаются вместе, даже если платформа
    // оказалась чуть за концом текущего ребра/на следующем way у перекрёстка.
    for (const stop of [...nearStopByKey.values()]) {
      const ref = stop.platform;
      if (!ref) continue;
      if (this.passed.has(platformKey(ref))) continue;
      const platform = this.platforms.find((item) =>
        item.ref.type === ref.type && item.ref.id === ref.id);
      if (!platform) continue;
      const platformPoint = nearestPointOnPlatformCandidate(platform, position);
      const dist = distanceMeters(position, platformPoint);
      if (dist <= 80) {
        addNear({
          kind: 'platform',
          label: platform.label,
          lon: platformPoint[0],
          lat: platformPoint[1],
          ref: platform.ref,
        }, dist);
      }
    }
    // Обратная связь: если на ребре нашлась платформа, а её stop_position не попал
    // в проверку (стоит на предыдущем way у перекрёстка) — добавляем и стоп.
    for (const item of found.slice()) {
      if (item.near.kind !== 'platform' || !item.near.ref) continue;
      const ref = item.near.ref;
      const linkedStop = this.stops.find((stop) =>
        !this.passed.has(stopKey(stop.node.id))
        && stop.platform && stop.platform.type === ref.type && stop.platform.id === ref.id);
      if (!linkedStop) continue;
      const dist = distanceMeters(position, [linkedStop.lon, linkedStop.lat]);
      if (dist <= 80 && this.isStopOnCurrentRoad([linkedStop.lon, linkedStop.lat])) {
        addNear({
          kind: 'stop',
          label: linkedStop.label,
          lon: linkedStop.lon,
          lat: linkedStop.lat,
          node: linkedStop.node,
          platform: linkedStop.platform,
        }, dist);
      }
    }
    // Сначала ближайшие; при равенстве — остановка раньше платформы.
    found.sort((a, b) => a.dist - b.dist || (a.near.kind === 'stop' ? -1 : 1));
    return found.slice(0, 12).map((item) => item.near);
  }
  private checkStops(position: LonLat): void {
    // остановку можно встретить снова (кольцевой маршрут): метка снимается, когда автобус отъехал
    for (const [key, point] of this.passed) {
      if (distanceMeters(position, point) > 50) this.passed.delete(key);
    }
    if (this.state !== 'moving') return;
    const foundList = this.collectNear(position);
    if (foundList.length === 0) return;
    this.visitNear = foundList;
    this.visitIncluded.clear();
    this.visitCompanionStops.clear();
    this.visitSkipped.clear();
    this.near = foundList[0];
    this.state = 'stop';
    this.callbacks.onStop(this.near);
  }

  private snapshot(): RouteDraft {
    // Путь может быть очень длинным: не копируем его целиком на каждом кадре.
    // Наружу отдаём тот же массив (он обновляется вместе с внутренним состоянием),
    // а снимок для сохранения/экспорта при необходимости копируется отдельно.
    return {
      mode: this.draft.mode,
      ways: [...this.draft.ways],
      stops: this.draft.stops.map((stop) => ({ ...stop })),
      path: this.draft.path,
    };
  }
}
