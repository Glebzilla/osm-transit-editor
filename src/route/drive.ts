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
  onFinished(): void;
}

export type TurnChoice = 'straight' | 'left' | 'right' | 'uturn';

const STOP_RADIUS = 28;

function interpolate(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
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

export class DriveController {
  private readonly graph: RoadGraph;
  private readonly stops: StopCandidate[];
  private readonly callbacks: DriveCallbacks;

  private edge: GraphEdge;
  private distance = 0;
  private speed = 0;
  private forward = false;
  private backward = false;
  private junction: TurnOption[] | null = null;
  private near: StopCandidate | null = null;
  private readonly passed = new Set<number>();
  private readonly draft: RouteDraft;

  active = true;

  constructor(graph: RoadGraph, stops: StopCandidate[], start: LonLat, mode: GraphMode, callbacks: DriveCallbacks) {
    this.graph = graph;
    this.stops = stops;
    this.callbacks = callbacks;
    const first = nearestEdge(graph, start, mode);
    if (!first) throw new Error('Нет подходящей дороги для старта');
    this.edge = first;
    this.draft = {
      mode,
      ways: [first.wayId],
      stops: [],
      path: [...first.coords],
    };
    this.callbacks.onPose(this.position(), this.edge.heading, 0);
    this.callbacks.onDraft(this.snapshot());
  }

  setInput(forward: boolean, backward: boolean): void {
    this.forward = forward;
    this.backward = backward;
  }

  hasJunction(): boolean {
    return this.junction !== null;
  }

  choose(choice: TurnChoice): void {
    if (!this.junction || this.junction.length === 0) return;
    let selected: GraphEdge | null = null;
    if (choice === 'straight') {
      selected = this.junction.reduce((best, option) =>
        Math.abs(option.delta) < Math.abs(best.delta) ? option : best).edge;
    } else if (choice === 'left') {
      selected = this.junction[0].edge;
    } else if (choice === 'right') {
      selected = this.junction[this.junction.length - 1].edge;
    } else {
      selected = this.edge.to.edges.find((edge) =>
        edge.to.id === this.edge.from.id && edge.wayId === this.edge.wayId) ?? null;
    }
    if (!selected) return;
    this.junction = null;
    this.callbacks.onJunction(null);
    this.enter(selected);
  }

  includeStop(): void {
    if (!this.near) return;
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
    this.callbacks.onJunction(null);
    this.callbacks.onStop(null);
  }

  update(dt: number): void {
    if (!this.active || this.junction) return;

    const acceleration = (this.forward ? 5.5 : 0) - (this.backward ? 9 : 0);
    this.speed += acceleration * dt;
    const drag = 1.2 * dt;
    if (this.speed > 0) this.speed = Math.max(0, this.speed - drag);
    else if (this.speed < 0) this.speed = Math.min(0, this.speed + drag);
    this.speed = Math.max(-2, Math.min(13, this.speed));

    this.distance += this.speed * dt;

    if (this.distance >= this.edge.length) {
      this.distance = this.edge.length;
      this.speed = 0;
      this.arrive();
      return;
    }
    if (this.distance <= 0) {
      this.distance = 0;
      this.speed = 0;
    }

    const pos = this.position();
    const heading = this.speed < 0 ? (this.edge.heading + 180) % 360 : this.edge.heading;
    this.callbacks.onPose(pos, heading, this.speed);
    this.checkStops(pos);
  }

  private arrive(): void {
    const node = this.edge.to;
    const options = this.graph.options(node, this.edge);
    if (options.length === 0) {
      this.active = false;
      this.callbacks.onJunction(null);
      this.callbacks.onFinished();
      return;
    }
    if (options.length === 1) {
      this.enter(options[0].edge);
      return;
    }
    this.junction = options;
    this.callbacks.onJunction(options);
    this.callbacks.onPose(this.position(), this.edge.heading, 0);
  }

  private enter(edge: GraphEdge): void {
    this.edge = edge;
    this.distance = 0;
    this.speed = 0;
    if (this.draft.ways[this.draft.ways.length - 1] !== edge.wayId) {
      this.draft.ways.push(edge.wayId);
    }
    for (const coord of edge.coords) {
      const last = this.draft.path[this.draft.path.length - 1];
      if (!last || distanceMeters(last, coord) > 0.5) this.draft.path.push(coord);
    }
    this.callbacks.onDraft(this.snapshot());
  }

  private position(): LonLat {
    const a = this.edge.coords[0];
    const b = this.edge.coords[this.edge.coords.length - 1];
    const t = this.edge.length === 0 ? 0 : Math.min(1, Math.max(0, this.distance / this.edge.length));
    return interpolate(a, b, t);
  }

  private checkStops(position: LonLat): void {
    const candidates = this.stops.filter((stop) => !this.passed.has(stop.node.id));
    const found = nearestStop(candidates, position[0], position[1], STOP_RADIUS);
    if (found === this.near) return;
    if (this.near) this.passed.add(this.near.node.id);
    this.near = found;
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
