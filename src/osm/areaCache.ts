import type { BBox, OsmData, OsmNode, OsmRelation, OsmWay } from './types';

/**
 * Кэш ответов OSM API /map в памяти вкладки (сессии).
 *
 * Зачем: при небольшом сдвиге карты старый bbox почти целиком перекрывает новый,
 * и без кэша заново скачивается вся область. Здесь хранятся уже полученные куски
 * карты (bbox + разобранные данные), а для нового окна:
 *  - полностью покрытые участки берутся из кэша без запросов;
 *  - если видимая часть экрана уже покрыта — запрос не делается вовсе
 *    (расширенный bbox для загрузки может выходить за кэш, но это не видно);
 *  - недостающие полосы догружаются отдельными небольшими /map-запросами
 *    (до 4 частей), а не всей областью целиком.
 *
 * Память ограничена: LRU по числу элементов (узлы+way+отношения) и числу записей,
 * плюс TTL. sessionStorage/localStorage не используется — там строки и лимит 5–10 МБ,
 * а разобранные Map в памяти компактнее и не сериализуются.
 */

export interface OsmAreaCacheOptions {
  ttlMs?: number;
  maxElements?: number;
  maxEntries?: number;
}

export interface AreaCoverage {
  /** Есть ли хоть одна живая запись, пересекающая bbox. */
  hasCoverage: boolean;
  fullyCovered: boolean;
  /** Непокрытые прямоугольники внутри bbox. */
  missing: BBox[];
  /** Доля площади bbox, не покрытая кэшем (0..1). */
  missingFraction: number;
}

interface CacheEntry {
  bbox: BBox;
  data: OsmData;
  fetchedAt: number;
  lastUsed: number;
  weight: number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ELEMENTS = 250_000;
const DEFAULT_MAX_ENTRIES = 24;
/** Прямоугольник тоньше этого размера при догрузке расширяем: OSM API /map
 *  возвращает только way с узлом внутри bbox, и в слишком узкую полосу они не попадают. */
const MIN_PART_SPAN_DEG = 0.002;
const MAX_FETCH_PARTS = 4;
const MAX_MISSING_FRACTION = 0.6;
const EPS = 1e-9;

function rectArea(r: BBox): number {
  return Math.max(0, r.east - r.west) * Math.max(0, r.north - r.south);
}

function intersects(a: BBox, b: BBox): boolean {
  return Math.min(a.east, b.east) - Math.max(a.west, b.west) > EPS
    && Math.min(a.north, b.north) - Math.max(a.south, b.south) > EPS;
}

function contains(outer: BBox, inner: BBox): boolean {
  return inner.west >= outer.west - EPS && inner.east <= outer.east + EPS
    && inner.south >= outer.south - EPS && inner.north <= outer.north + EPS;
}

/** rect \ cut: до четырёх прямоугольников, покрывающих rect вне cut. */
function subtractRect(rect: BBox, cut: BBox): BBox[] {
  const iw = Math.min(rect.east, cut.east) - Math.max(rect.west, cut.west);
  const ih = Math.min(rect.north, cut.north) - Math.max(rect.south, cut.south);
  if (iw <= EPS || ih <= EPS) return [rect];
  const out: BBox[] = [];
  if (cut.south > rect.south + EPS) {
    out.push({ west: rect.west, east: rect.east, south: rect.south, north: Math.min(cut.south, rect.north) });
  }
  if (cut.north < rect.north - EPS) {
    out.push({ west: rect.west, east: rect.east, south: Math.max(cut.north, rect.south), north: rect.north });
  }
  const s = Math.max(rect.south, cut.south);
  const n = Math.min(rect.north, cut.north);
  if (n > s + EPS) {
    if (cut.west > rect.west + EPS) {
      out.push({ west: rect.west, east: Math.min(cut.west, rect.east), south: s, north: n });
    }
    if (cut.east < rect.east - EPS) {
      out.push({ west: Math.max(cut.east, rect.west), east: rect.east, south: s, north: n });
    }
  }
  return out.filter((r) => rectArea(r) > 0);
}

function elementsWeight(data: OsmData): number {
  return data.nodes.size + data.ways.size + data.relations.size;
}

function cloneNode(node: OsmNode): OsmNode {
  return { type: 'node', id: node.id, version: node.version, lat: node.lat, lon: node.lon, tags: { ...node.tags } };
}

function cloneWay(way: OsmWay): OsmWay {
  return { type: 'way', id: way.id, version: way.version, nodes: [...way.nodes], tags: { ...way.tags } };
}

function cloneRelation(rel: OsmRelation): OsmRelation {
  return {
    type: 'relation',
    id: rel.id,
    version: rel.version,
    members: rel.members.map((m) => ({ type: m.type, ref: m.ref, role: m.role })),
    tags: { ...rel.tags },
  };
}

export function cloneOsmData(source: OsmData): OsmData {
  const out: OsmData = { nodes: new Map(), ways: new Map(), relations: new Map() };
  for (const [id, node] of source.nodes) out.nodes.set(id, cloneNode(node));
  for (const [id, way] of source.ways) out.ways.set(id, cloneWay(way));
  for (const [id, rel] of source.relations) out.relations.set(id, cloneRelation(rel));
  return out;
}

/** Оставить в объединённых данных только то, что вернул бы OSM API /map для bbox:
 *  узлы внутри bbox, way с хотя бы одним узлом внутри bbox (со всеми их узлами),
 *  отношения, ссылающиеся на попавшие узлы/way/отношения. Возвращаются копии,
 *  чтобы правки редактора не портили кэш. */
function clipToBBox(
  nodes: Map<number, OsmNode>,
  ways: Map<number, OsmWay>,
  relations: Map<number, OsmRelation>,
  bbox: BBox,
): OsmData {
  const out: OsmData = { nodes: new Map(), ways: new Map(), relations: new Map() };
  const insideIds = new Set<number>();
  for (const [id, node] of nodes) {
    if (node.lon >= bbox.west - EPS && node.lon <= bbox.east + EPS
      && node.lat >= bbox.south - EPS && node.lat <= bbox.north + EPS) {
      insideIds.add(id);
    }
  }
  for (const id of insideIds) {
    const node = nodes.get(id);
    if (node) out.nodes.set(id, cloneNode(node));
  }
  const addNode = (id: number): void => {
    if (out.nodes.has(id)) return;
    const node = nodes.get(id);
    if (node) out.nodes.set(id, cloneNode(node));
  };
  for (const way of ways.values()) {
    let touches = false;
    for (const nid of way.nodes) {
      if (insideIds.has(nid)) { touches = true; break; }
    }
    if (!touches) continue;
    out.ways.set(way.id, cloneWay(way));
    for (const nid of way.nodes) addNode(nid);
  }
  // Отношения: прямо ссылающиеся на узлы внутри bbox / попавшие way, затем
  // транзитивно — на уже попавшие отношения (как в /map).
  let changed = true;
  while (changed) {
    changed = false;
    for (const rel of relations.values()) {
      if (out.relations.has(rel.id)) continue;
      let refsIncluded = false;
      for (const m of rel.members) {
        if (m.type === 'node' && insideIds.has(m.ref)) { refsIncluded = true; break; }
        if (m.type === 'way' && out.ways.has(m.ref)) { refsIncluded = true; break; }
        if (m.type === 'relation' && out.relations.has(m.ref)) { refsIncluded = true; break; }
      }
      if (!refsIncluded) continue;
      out.relations.set(rel.id, cloneRelation(rel));
      changed = true;
    }
  }
  return out;
}

function padPartForFetch(rect: BBox): BBox {
  let west = rect.west;
  let east = rect.east;
  let south = rect.south;
  let north = rect.north;
  if (east - west < MIN_PART_SPAN_DEG) {
    const cx = (west + east) / 2;
    west = cx - MIN_PART_SPAN_DEG / 2;
    east = cx + MIN_PART_SPAN_DEG / 2;
  }
  if (north - south < MIN_PART_SPAN_DEG) {
    const cy = (south + north) / 2;
    south = cy - MIN_PART_SPAN_DEG / 2;
    north = cy + MIN_PART_SPAN_DEG / 2;
  }
  // Небольшой запас внахлёст с уже загруженным: пути на границе не рвутся.
  const mx = Math.min(0.0004, (east - west) * 0.08);
  const my = Math.min(0.0004, (north - south) * 0.08);
  return { west: west - mx, east: east + mx, south: south - my, north: north + my };
}

export class OsmAreaCache {
  private readonly ttlMs: number;
  private readonly maxElements: number;
  private readonly maxEntries: number;
  private entries: CacheEntry[] = [];
  private totalWeight = 0;

  constructor(options: OsmAreaCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxElements = options.maxElements ?? DEFAULT_MAX_ELEMENTS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  get entryCount(): number {
    return this.entries.length;
  }

  get cachedElements(): number {
    return this.totalWeight;
  }

  clear(): void {
    this.entries = [];
    this.totalWeight = 0;
  }

  /** Убрать устаревшие записи. */
  private prune(now: number): void {
    const kept: CacheEntry[] = [];
    let weight = 0;
    for (const entry of this.entries) {
      if (now - entry.fetchedAt > this.ttlMs) continue;
      kept.push(entry);
      weight += entry.weight;
    }
    this.entries = kept;
    this.totalWeight = weight;
  }

  private dropEntry(entry: CacheEntry): void {
    const idx = this.entries.indexOf(entry);
    if (idx < 0) return;
    this.entries.splice(idx, 1);
    this.totalWeight -= entry.weight;
  }

  /** Положить свежий ответ /map в кэш (копия, чтобы вызывающий код не менял кэш). */
  add(bbox: BBox, data: OsmData, now = Date.now()): void {
    this.prune(now);
    const weight = elementsWeight(data);
    if (weight > this.maxElements) return; // одна огромная область не помещается — не кэшируем
    // Новая область содержит старые записи целиком — они устарели, заменяем.
    for (const entry of [...this.entries]) {
      if (contains(bbox, entry.bbox)) this.dropEntry(entry);
    }
    const entry: CacheEntry = {
      bbox: { ...bbox },
      data: cloneOsmData(data),
      fetchedAt: now,
      lastUsed: now,
      weight,
    };
    this.entries.push(entry);
    this.totalWeight += weight;
    while (this.entries.length > this.maxEntries || this.totalWeight > this.maxElements) {
      let victim: CacheEntry | null = null;
      for (const candidate of this.entries) {
        if (candidate === entry) continue;
        if (!victim || candidate.lastUsed < victim.lastUsed) victim = candidate;
      }
      if (!victim) break;
      this.dropEntry(victim);
    }
  }

  /** Какие части bbox уже покрыты живыми записями кэша. */
  analyze(bbox: BBox, now = Date.now()): AreaCoverage {
    this.prune(now);
    const covering = this.entries.filter((entry) => intersects(entry.bbox, bbox));
    if (covering.length === 0) {
      const area = rectArea(bbox);
      return { hasCoverage: false, fullyCovered: false, missing: [{ ...bbox }], missingFraction: area > 0 ? 1 : 0 };
    }
    let missing: BBox[] = [{ ...bbox }];
    for (const entry of covering) {
      const next: BBox[] = [];
      for (const rect of missing) next.push(...subtractRect(rect, entry.bbox));
      missing = next;
      if (missing.length === 0) break;
    }
    const area = rectArea(bbox);
    const missingArea = missing.reduce((sum, rect) => sum + rectArea(rect), 0);
    return {
      hasCoverage: true,
      fullyCovered: missing.length === 0,
      missing,
      missingFraction: area > 0 ? Math.min(1, missingArea / area) : 0,
    };
  }

  /** Собрать данные для bbox из всех пересекающих его записей (копии, обрезано по bbox). */
  getClipped(bbox: BBox, now = Date.now()): OsmData | null {
    this.prune(now);
    const relevant = this.entries
      .filter((entry) => intersects(entry.bbox, bbox))
      .sort((a, b) => a.fetchedAt - b.fetchedAt);
    if (relevant.length === 0) return null;
    for (const entry of relevant) entry.lastUsed = now;
    // Свежие записи идут последними и перекрывают старые версии тех же объектов.
    const nodes = new Map<number, OsmNode>();
    const ways = new Map<number, OsmWay>();
    const relations = new Map<number, OsmRelation>();
    for (const entry of relevant) {
      for (const [id, node] of entry.data.nodes) nodes.set(id, node);
      for (const [id, way] of entry.data.ways) ways.set(id, way);
      for (const [id, rel] of entry.data.relations) relations.set(id, rel);
    }
    return clipToBBox(nodes, ways, relations, bbox);
  }
}

export interface CachedFetchOptions {
  /** Принудительно скачать область заново (кнопка «Загрузить»), обновив кэш. */
  force?: boolean;
  timeoutMs?: number;
  /** Реально видимая область экрана: если она уже покрыта кэшем, сеть не трогаем,
   *  даже если расширенный bbox загрузки выходит за пределы кэша. */
  visibleBBox?: BBox;
}

export type BBoxFetcher = (bbox: BBox, options?: { timeoutMs?: number }) => Promise<OsmData>;

export async function fetchBBoxThroughCache(
  bbox: BBox,
  fetcher: BBoxFetcher,
  cache: OsmAreaCache,
  options: CachedFetchOptions = {},
): Promise<OsmData> {
  const timeoutOptions = options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;
  if (options.force) {
    const loaded = await fetcher(bbox, timeoutOptions);
    cache.add(bbox, loaded, Date.now());
    return loaded;
  }
  const now = Date.now();
  const coverage = cache.analyze(bbox, now);
  if (coverage.fullyCovered) {
    const cached = cache.getClipped(bbox, now);
    if (cached) return cached;
  }
  if (coverage.hasCoverage && options.visibleBBox) {
    // Экран уже обеспечен данными; непокрытый «хвост» расширенного bbox не виден.
    if (cache.analyze(options.visibleBBox, now).fullyCovered) {
      const cached = cache.getClipped(bbox, now);
      if (cached) return cached;
    }
  }
  let parts: BBox[] = [bbox];
  if (coverage.hasCoverage && coverage.missing.length > 0
    && coverage.missing.length <= MAX_FETCH_PARTS && coverage.missingFraction <= MAX_MISSING_FRACTION) {
    parts = coverage.missing.map(padPartForFetch);
  }
  for (const part of parts) {
    const loaded = await fetcher(part, timeoutOptions);
    cache.add(part, loaded, Date.now());
  }
  const built = cache.getClipped(bbox, Date.now());
  if (built) return built;
  return { nodes: new Map(), ways: new Map(), relations: new Map() };
}
