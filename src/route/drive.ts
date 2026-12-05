import type { LonLat } from '../osm/types';
import { distanceMeters } from '../osm/types';
import type { GraphEdge, GraphMode, RoadGraph, TurnOption } from './graph';
import type { PlatformRef, StopCandidate } from './stops';
import { nearestStop } from './stops';

export interface RouteStop {
  stopId: number;
  platform?: PlatformRef;
  label: string;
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
  onStop(stop: StopCandidate | null): void;
  onDraft(draft: RouteDraft): void;
  onEdge(edge: GraphEdge | null): void;
  onFinished(): void;
}

export type TurnChoice = 'straight' | 'left' | 'right';

interface SegmentRecord {
  edge: GraphEdge;
  wayAdded: boolean;
  pathStart: number;
  stopsStart: number;
}

const STOP_RADIUS = 28;
const STOP_DWELL = 4.0;
const SEGMENT_SPEED = 70;

function interpolate(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

function ease(t: number): number {
  return t * t * (3 - 2 * t);
}

function segmentDuration(length: number, factor: number): number {
  return Math.max(0.35, Math.min(2.5, length / (SEGMENT_SPEED * factor)));
}

function nearestEdge(graph: RoadGraph, point: LonLat, mode: GraphMode): GraphEdge | null {
  let best: GraphEdge | null = null;
  let bestDistance = Infinity;
  for (const edge of graph.edges) {
    if (edge.mode !== mode) continue;
    const d = distanceMeters(point, edge.coords[0]);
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
  private readonly stops: StopCandidate[];
  private readonly callbacks: DriveCallbacks;

  private edge: GraphEdge;
  private progress = 0;
  private duration = 1;
  private state: 'moving' | 'junction' | 'rollback' | 'idle' = 'moving';
  private speedFactor = 10;
  private pause = 0;
  private junction: TurnOption[] | null = null;
  private near: StopCandidate | null = null;
  private readonly passed = new Set<number>();
  private readonly draft: RouteDraft;
  private readonly history: SegmentRecord[] = [];

  active = true;

  constructor(graph: RoadGraph, stops: StopCandidate[], start: LonLat, mode: GraphMode, callbacks: DriveCallbacks) {
    this.graph = graph;
    this.stops = stops;
    this.callbacks = callbacks;
    const first = nearestEdge(graph, start, mode);
    if (!first) throw new Error('Нет подходящей дороги для старта');
    this.edge = first;
    this.duration = segmentDuration(first.length, this.speedFactor);
    this.draft = {
      mode,
      ways: [first.wayId],
      stops: [],
      path: [...first.coords],
    };
    this.history.push({ edge: first, wayAdded: true, pathStart: 0, stopsStart: 0 });
    this.callbacks.onEdge(first);
    this.callbacks.onPose(this.position(), first.heading, 0);
    this.callbacks.onDraft(this.snapshot());
  }

  setSpeedFactor(factor: number): void {
    this.speedFactor = Math.max(0.5, Math.min(20, factor));
  }

  hasJunction(): boolean {
    return this.state === 'junction' && !!this.junction;
  }

  /** Пересчитать варианты после подгрузки новых дорог. */
  refreshJunction(): void {
    if (this.state !== 'junction') return;
    const options = this.graph.options(this.edge.to, this.edge);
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
    this.enter(selected);
  }

  /** Отменить текущую линию и уехать назад к предыдущей развилке. */
  rollback(): void {
    if (this.state === 'rollback') return;
    this.state = 'rollback';
    this.junction = null;
    this.callbacks.onJunction(null);
    this.callbacks.onStop(null);
    this.near = null;
    this.duration = Math.max(0.25, Math.min(1.5, (this.edge.length * this.progress) / (SEGMENT_SPEED * this.speedFactor)));
  }

  /** Закончить стоянку, не включая остановку в маршрут. */
  skipStop(): void {
    if (!this.near) return;
    this.passed.add(this.near.node.id);
    this.near = null;
    this.pause = 0;
    this.callbacks.onStop(null);
  }

  includeStop(): void {
    if (!this.near) return;
    this.pause = 0;
    this.passed.add(this.near.node.id);
    this.draft.stops.push({
      stopId: this.near.node.id,
      platform: this.near.platform,
      label: this.near.label,
    });
    this.near = null;
    this.callbacks.onStop(null);
    this.callbacks.onDraft(this.snapshot());
  }

  stop(): void {
    this.active = false;
    this.state = 'idle';
    this.callbacks.onJunction(null);
    this.callbacks.onStop(null);
  }

  update(dt: number): void {
    if (!this.active || this.state === 'idle' || this.state === 'junction') return;

    if (this.state === 'moving' && this.pause > 0) {
      this.pause -= dt;
      this.pose();
      if (this.pause <= 0 && this.near) {
        this.passed.add(this.near.node.id);
        this.near = null;
        this.callbacks.onStop(null);
      }
      return;
    }

    if (this.state === 'moving') {
      this.progress += dt / this.duration;
      if (this.progress >= 1) {
        this.progress = 1;
        this.pose();
        this.arrive();
        return;
      }
      this.pose();
      this.checkStops(this.position());
      return;
    }

    this.progress -= dt / this.duration;
    if (this.progress <= 0) {
      this.progress = 0;
      this.pose();
      this.finishRollback();
      return;
    }
    this.pose();
  }

  private arrive(): void {
    const node = this.edge.to;
    const options = this.graph.options(node, this.edge);
    if (options.length === 0) {
      this.active = false;
      this.state = 'idle';
      this.callbacks.onJunction(null);
      this.callbacks.onFinished();
      return;
    }
    if (options.length === 1) {
      this.enter(options[0].edge);
      return;
    }
    this.state = 'junction';
    this.junction = options;
    this.callbacks.onJunction(options);
    this.callbacks.onPose(this.position(), this.edge.heading, 0);
    this.checkStops(this.position());
  }

  private enter(edge: GraphEdge): void {
    this.edge = edge;
    this.progress = 0;
    this.duration = segmentDuration(edge.length, this.speedFactor);
    this.state = 'moving';
    this.near = null;
    this.pause = 0;
    this.callbacks.onEdge(edge);

    const wayAdded = this.draft.ways[this.draft.ways.length - 1] !== edge.wayId;
    if (wayAdded) this.draft.ways.push(edge.wayId);
    const pathStart = this.draft.path.length;
    const stopsStart = this.draft.stops.length;
    for (const coord of edge.coords) {
      const last = this.draft.path[this.draft.path.length - 1];
      if (!last || distanceMeters(last, coord) > 0.5) this.draft.path.push(coord);
    }
    this.history.push({ edge, wayAdded, pathStart, stopsStart });
    this.callbacks.onDraft(this.snapshot());
  }

  private finishRollback(): void {
    const record = this.history.pop();
    if (!record) return;
    this.draft.stops.length = Math.min(this.draft.stops.length, record.stopsStart);
    this.draft.path.length = Math.min(this.draft.path.length, record.pathStart);
    if (record.wayAdded && this.draft.ways.length > 0) this.draft.ways.pop();

    if (this.history.length === 0) {
      this.active = false;
      this.state = 'idle';
      this.callbacks.onDraft(this.snapshot());
      this.callbacks.onFinished();
      return;
    }

    const previous = this.history[this.history.length - 1];
    this.edge = previous.edge;
    this.progress = 1;
    this.state = 'junction';
    this.junction = this.graph.options(previous.edge.to, previous.edge);
    this.callbacks.onJunction(this.junction.length > 0 ? this.junction : null);
    this.callbacks.onEdge(previous.edge);
    this.callbacks.onPose(this.position(), previous.edge.heading, 0);
    this.callbacks.onDraft(this.snapshot());
  }

  private pose(): void {
    // При откате камера и коробка не разворачиваются: автобус едет назад.
    this.callbacks.onPose(this.position(), this.edge.heading, 0);
  }

  private position(): LonLat {
    const a = this.edge.coords[0];
    const b = this.edge.coords[this.edge.coords.length - 1];
    const t = this.state === 'moving' ? ease(this.progress) : this.progress;
    return interpolate(a, b, Math.min(1, Math.max(0, t)));
  }

  private checkStops(position: LonLat): void {
    const candidates = this.stops.filter((stop) => !this.passed.has(stop.node.id));
    const found = nearestStop(candidates, position[0], position[1], STOP_RADIUS);
    if (found === this.near) return;
    if (this.near) this.passed.add(this.near.node.id);
    this.near = found;
    if (found) this.pause = STOP_DWELL;
    this.callbacks.onStop(found);
  }

  private snapshot(): RouteDraft {
    return {
      mode: this.draft.mode,
      ways: [...this.draft.ways],
      stops: this.draft.stops.map((stop) => ({ ...stop })),
      path: this.draft.path.map((coord) => [coord[0], coord[1]] as LonLat),
    };
  }
}
