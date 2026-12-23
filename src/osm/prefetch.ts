import { fetchBBox, isOsmRateLimitError, osmApiBlockedMs } from './api';
import type { BBox, LonLat, OsmData } from './types';
import { distanceMeters } from './types';

/**
 * Размер тайла подгрузки окружения в градусах: примерно 125×280 м на широте Казани.
 * Большой bbox OSM API обрабатывает очень долго (минуты), мелкие тайлы отвечают
 * за секунду и позволяют показывать окружение постепенно, по мере прихода.
 * Ширина уже высоты: в городе объектов на единицу длины по долготе столько же,
 * поэтому узкий тайл легче для API, а по коридору вперёд их всё равно нужно немного.
 */
export const PREFETCH_TILE_LON = 0.002;
export const PREFETCH_TILE_LAT = 0.0025;
const TILE_TIMEOUT_MS = 15000;
const REQUEST_INTERVAL_MS = 1200;

export interface PrefetchTile {
  ix: number;
  iy: number;
  key: string;
  bbox: BBox;
}

export function prefetchTile(ix: number, iy: number): PrefetchTile {
  const west = ix * PREFETCH_TILE_LON;
  const east = (ix + 1) * PREFETCH_TILE_LON;
  const south = iy * PREFETCH_TILE_LAT;
  const north = (iy + 1) * PREFETCH_TILE_LAT;
  return { ix, iy, key: ix + ',' + iy, bbox: { west, south, east, north } };
}

/** Все тайлы, пересекающие bbox. */
export function prefetchTilesInBBox(bbox: BBox): PrefetchTile[] {
  const tiles: PrefetchTile[] = [];
  const minIx = Math.floor(bbox.west / PREFETCH_TILE_LON);
  const maxIx = Math.floor((bbox.east - 1e-12) / PREFETCH_TILE_LON);
  const minIy = Math.floor(bbox.south / PREFETCH_TILE_LAT);
  const maxIy = Math.floor((bbox.north - 1e-12) / PREFETCH_TILE_LAT);
  for (let iy = minIy; iy <= maxIy; iy++) {
    for (let ix = minIx; ix <= maxIx; ix++) tiles.push(prefetchTile(ix, iy));
  }
  return tiles;
}

export function movePointMeters(point: LonLat, heading: number, meters: number): LonLat {
  const rad = (heading * Math.PI) / 180;
  const dLon = (Math.sin(rad) * meters) / (111320 * Math.cos((point[1] * Math.PI) / 180));
  const dLat = (Math.cos(rad) * meters) / 110540;
  return [point[0] + dLon, point[1] + dLat];
}

/** Коридор вокруг позиции: немного позади, далеко вперёд по курсу и с запасом по бокам. */
export function lookaheadBBox(position: LonLat, heading: number): BBox {
  const rad = (heading * Math.PI) / 180;
  const fx = Math.sin(rad);
  const fy = Math.cos(rad);
  // «вправо» от курса: при heading=0 (север) это восток
  const rx = Math.cos(rad);
  const ry = -Math.sin(rad);
  const mLon = 111320 * Math.cos((position[1] * Math.PI) / 180);
  const mLat = 110540;
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  // вперёд от -150 м (чуть позади) до 700 м, по бокам ±260 м (меньше запросов к OSM API)
  for (const fwd of [-150, 700]) {
    for (const right of [-260, 260]) {
      const eastM = fx * fwd + rx * right;
      const northM = fy * fwd + ry * right;
      const lon = position[0] + eastM / mLon;
      const lat = position[1] + northM / mLat;
      if (lon < west) west = lon;
      if (lon > east) east = lon;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
    }
  }
  return { west, south, east, north };
}

/** Расстояние от точки до отрезка в метрах (локальная равнопромежуточная проекция). */
function distanceToSegmentMeters(p: LonLat, a: LonLat, b: LonLat): number {
  const latRad = ((a[1] + b[1]) / 2) * Math.PI / 180;
  const mx = 111320 * Math.cos(latRad);
  const my = 110540;
  const px = (p[0] - a[0]) * mx;
  const py = (p[1] - a[1]) * my;
  const bx = (b[0] - a[0]) * mx;
  const by = (b[1] - a[1]) * my;
  const len2 = bx * bx + by * by;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
  return Math.hypot(px - bx * t, py - by * t);
}

export interface PrefetcherOptions {
  concurrency?: number;
  onTile: (loaded: OsmData, tile: PrefetchTile) => void;
  onError?: (tile: PrefetchTile, error: unknown) => void;
  onProgress?: () => void;
}

interface QueueEntry {
  tile: PrefetchTile;
  priority: number;
}

/**
 * Очередь тайлов окружения: качает несколько тайлов параллельно, не запрашивает
 * уже загруженное, сначала берёт тайлы ближе к автобусу/впереди по курсу.
 * При смене основной области (loadArea) reset() отбрасывает старые результаты.
 */
export class SurroundingsPrefetcher {
  private readonly concurrency: number;
  private readonly onTile: PrefetcherOptions['onTile'];
  private readonly onError: PrefetcherOptions['onError'];
  private readonly onProgress: PrefetcherOptions['onProgress'];
  private generation = 0;
  private covered = new Set<string>();
  private queued = new Map<string, QueueEntry>();
  private inFlight = new Set<string>();
  private failedUntil = new Map<string, number>();
  private failures = new Map<string, number>();
  private active = 0;
  private lastRequestAt = 0;
  private rateLimitedUntil = 0;
  private resumeTimer: number | undefined;
  private corridorTimer: number | undefined;
  private pendingCorridor: { position: LonLat; heading: number } | null = null;

  constructor(options: PrefetcherOptions) {
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.onTile = options.onTile;
    this.onError = options.onError;
    this.onProgress = options.onProgress;
    this.lastRequestAt = 0;
  }

  reset(): void {
    this.generation += 1;
    if (this.resumeTimer !== undefined) {
      window.clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
    if (this.corridorTimer !== undefined) {
      window.clearTimeout(this.corridorTimer);
      this.corridorTimer = undefined;
    }
    this.pendingCorridor = null;
    this.rateLimitedUntil = 0;
    this.covered.clear();
    this.queued.clear();
    this.inFlight.clear();
    this.failedUntil.clear();
    this.failures.clear();
    this.active = 0;
    this.lastRequestAt = 0;
  }

  /** Отметить тайлы, целиком покрытые уже загруженной областью: их скачивать не нужно. */
  markAreaCovered(bbox: BBox): void {
    for (const tile of prefetchTilesInBBox(bbox)) {
      const b = tile.bbox;
      if (b.west >= bbox.west - 1e-9 && b.east <= bbox.east + 1e-9
        && b.south >= bbox.south - 1e-9 && b.north <= bbox.north + 1e-9) {
        this.covered.add(tile.key);
      }
    }
  }

  private blockedMs(): number {
    const now = Date.now();
    return Math.max(this.rateLimitedUntil - now, osmApiBlockedMs());
  }

  private scheduleResume(delayMs: number): void {
    if (this.resumeTimer !== undefined) return;
    const wait = Math.max(500, Math.min(delayMs + 250, 130000));
    this.resumeTimer = window.setTimeout(() => {
      this.resumeTimer = undefined;
      this.rateLimitedUntil = 0;
      const pending = this.pendingCorridor;
      this.pendingCorridor = null;
      if (pending) this.requestCorridor(pending.position, pending.heading);
      this.pump();
      this.onProgress?.();
    }, wait);
  }

  /** Поставить в очередь тайлы вокруг позиции и впереди по курсу. */
  requestCorridor(position: LonLat, heading: number): void {
    const now = Date.now();
    this.pendingCorridor = { position, heading };
    if (this.blockedMs() > 0) {
      this.scheduleResume(this.blockedMs());
      return;
    }
    const wait = this.lastRequestAt + REQUEST_INTERVAL_MS - now;
    if (wait > 0) {
      // Не теряем последний запрос: при мгновенной телепортации/остановке на
      // развилке новых pose-событий может не быть, и без отложенного запроса
      // дороги впереди так и не догрузятся.
      if (this.corridorTimer === undefined) {
        this.corridorTimer = window.setTimeout(() => {
          this.corridorTimer = undefined;
          const pending = this.pendingCorridor;
          this.pendingCorridor = null;
          if (pending) this.requestCorridor(pending.position, pending.heading);
        }, wait);
      }
      return;
    }
    this.pendingCorridor = null;
    this.lastRequestAt = now;
    const bbox = lookaheadBBox(position, heading);
    // Приоритет — близость к линии движения впереди: сначала тайлы с текущей
    // дорогой, её ответвлениями и ближайшей параллельной дорогой, потом бока.
    const target = movePointMeters(position, heading, 900);
    const tiles = prefetchTilesInBBox(bbox);
    for (const tile of tiles) {
      if (this.covered.has(tile.key) || this.inFlight.has(tile.key)) continue;
      const failedAt = this.failedUntil.get(tile.key);
      if (failedAt !== undefined && failedAt > now) continue;
      const center: LonLat = [(tile.bbox.west + tile.bbox.east) / 2, (tile.bbox.south + tile.bbox.north) / 2];
      const lateral = distanceToSegmentMeters(center, position, target);
      // немного предпочитаем то, что ближе по ходу, при равной боковой удалённости
      const along = distanceMeters(position, center);
      this.queued.set(tile.key, { tile, priority: lateral + along * 0.12 });
    }
    this.pump();
    this.onProgress?.();
  }

  /** Сколько тайлов ещё в очереди или качается. */
  pendingCount(): number {
    return this.queued.size + this.inFlight.size;
  }

  private pump(): void {
    const blocked = this.blockedMs();
    if (blocked > 0) {
      this.scheduleResume(blocked);
      return;
    }
    while (this.active < this.concurrency && this.queued.size > 0) {
      let bestKey = '';
      let best: QueueEntry | null = null;
      for (const [key, entry] of this.queued) {
        if (!best || entry.priority < best.priority) {
          best = entry;
          bestKey = key;
        }
      }
      if (!best) break;
      this.queued.delete(bestKey);
      if (this.covered.has(bestKey) || this.inFlight.has(bestKey)) continue;
      const tile = best.tile;
      const generation = this.generation;
      this.inFlight.add(tile.key);
      this.active += 1;
      fetchBBox(tile.bbox, { timeoutMs: TILE_TIMEOUT_MS }).then((loaded) => {
        if (generation !== this.generation) return;
        this.covered.add(tile.key);
        this.failures.delete(tile.key);
        this.onTile(loaded, tile);
      }).catch((error) => {
        if (generation !== this.generation) return;
        if (isOsmRateLimitError(error)) {
          // 429 общий для всего API: ставим паузу и возвращаем тайл в очередь,
          // чтобы после паузы продолжить, а не долбить API каждые 5 секунд.
          const wasBlocked = this.rateLimitedUntil > Date.now();
          const delay = Math.max(5000, error.retryAfterMs || 60000);
          this.rateLimitedUntil = Math.max(this.rateLimitedUntil, Date.now() + delay);
          this.queued.set(tile.key, { tile, priority: best.priority });
          this.scheduleResume(delay);
          if (!wasBlocked) this.onError?.(tile, error);
          return;
        }
        const attempts = (this.failures.get(tile.key) ?? 0) + 1;
        this.failures.set(tile.key, attempts);
        // Повторяем позже: 5, 10, 20… секунд, чтобы не долбить API при сбоях.
        const cooldown = Math.min(60000, 5000 * 2 ** (attempts - 1));
        this.failedUntil.set(tile.key, Date.now() + cooldown);
        this.onError?.(tile, error);
      }).finally(() => {
        if (generation !== this.generation) return;
        this.inFlight.delete(tile.key);
        this.active -= 1;
        this.onProgress?.();
        this.pump();
      });
    }
  }
}
