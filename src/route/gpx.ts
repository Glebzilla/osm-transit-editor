import type { LonLat } from '../osm/types';
import { distanceMeters } from '../osm/types';

/**
 * GPX-трек-ориентир при создании маршрута.
 *
 * Важно: это НЕ перенос линии трека в OSM и НЕ импорт геометрии маршрута.
 * Трек не участвует в экспорте и загрузке в OSM и не превращается в way.
 * Он нужен только для вождения: при записи маршрута рисуем его на карте
 * такой же объёмной 3D-линией, как остальные маршруты, чтобы было видно,
 * куда ехать. Сам маршрут, как и раньше, записывается по дорожному графу OSM.
 */
export interface GpxWaypoint {
  name: string;
  lon: number;
  lat: number;
}

export interface GpxTrack {
  name: string;
  /** Непрерывные куски трека (trkseg / rte); между кусками линию не соединяем. */
  segments: LonLat[][];
  /** Путевые точки wpt (обычно остановки маршрута) — показываем конусами с подписями. */
  waypoints: GpxWaypoint[];
  /** Сколько точек было в файле (для подписи). */
  pointCount: number;
  /** Суммарная длина трека в метрах (для подписи). */
  lengthM: number;
}

/** Предел точек на один кусок линии, чтобы очень большой трек не тормозил 3D-рендер. */
const MAX_POINTS_PER_SEGMENT = 20000;
/** Точки ближе этого расстояния подряд схлопываем — они не влияют на форму линии. */
const MIN_POINT_DISTANCE_M = 0.6;

function elementsByLocalName(root: Document | Element, localName: string): Element[] {
  const out: Element[] = [];
  const walk = (element: Element): void => {
    if (element.localName === localName) out.push(element);
    for (const child of Array.from(element.children)) walk(child);
  };
  if (root instanceof Document) {
    for (const child of Array.from(root.children)) walk(child);
  } else {
    walk(root);
  }
  return out;
}

function readPoint(element: Element): LonLat | null {
  const rawLat = element.getAttribute('lat');
  const rawLon = element.getAttribute('lon');
  if (rawLat === null || rawLon === null) return null;
  const lat = Number(rawLat);
  const lon = Number(rawLon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return [lon, lat];
}

function simplifySegment(points: LonLat[]): LonLat[] {
  const kept: LonLat[] = [];
  for (const point of points) {
    const last = kept[kept.length - 1];
    if (last && distanceMeters(last, point) < MIN_POINT_DISTANCE_M) continue;
    kept.push(point);
  }
  if (kept.length <= MAX_POINTS_PER_SEGMENT) return kept;
  // Слишком длинный трек равномерно прореживаем, сохраняя начало и конец.
  const step = (kept.length - 1) / (MAX_POINTS_PER_SEGMENT - 1);
  const sampled: LonLat[] = [];
  let lastIndex = -1;
  for (let i = 0; i < MAX_POINTS_PER_SEGMENT; i++) {
    const index = Math.round(i * step);
    if (index === lastIndex) continue;
    lastIndex = index;
    sampled.push(kept[index]);
  }
  return sampled;
}

function textOfFirst(root: Document, localName: string): string {
  const element = elementsByLocalName(root, localName)[0];
  return (element?.textContent ?? '').trim();
}

function directChildText(root: Element, localName: string): string {
  for (const child of Array.from(root.children)) {
    if (child.localName === localName) return (child.textContent ?? '').trim();
  }
  return '';
}

/**
 * Разобрать GPX (trk/trkseg/trkpt, а также rte/rtept или wpt).
 * Никаких запросов к OSM и изменений данных не делает — только геометрия для показа.
 */
export function parseGpxTrack(xmlText: string, fallbackName = 'GPX-трек'): GpxTrack {
  if (!xmlText.trim()) throw new Error('Файл GPX пуст');
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('Не удалось разобрать GPX: файл повреждён или это не XML');
  }
  const segments: LonLat[][] = [];
  let pointCount = 0;
  let lengthM = 0;

  const addRawSegment = (raw: LonLat[]): void => {
    if (raw.length === 0) return;
    pointCount += raw.length;
    for (let i = 1; i < raw.length; i++) lengthM += distanceMeters(raw[i - 1], raw[i]);
    const simplified = simplifySegment(raw);
    if (simplified.length >= 2) segments.push(simplified);
  };
  const pointsOf = (root: Element, pointTag: string): LonLat[] => {
    const result: LonLat[] = [];
    for (const element of elementsByLocalName(root, pointTag)) {
      const point = readPoint(element);
      if (point) result.push(point);
    }
    return result;
  };

  const tracks = elementsByLocalName(doc, 'trk');
  for (const track of tracks) {
    const trackSegments = elementsByLocalName(track, 'trkseg');
    if (trackSegments.length === 0) {
      addRawSegment(pointsOf(track, 'trkpt'));
    } else {
      for (const segment of trackSegments) addRawSegment(pointsOf(segment, 'trkpt'));
    }
  }
  // Некоторые экспортеры пишут не trk, а маршрут rte — поддерживаем его так же.
  if (pointCount === 0) {
    for (const route of elementsByLocalName(doc, 'rte')) addRawSegment(pointsOf(route, 'rtept'));
  }
  // Путевые точки wpt (остановки): читаем всегда, даже когда есть trk.
  const waypoints: GpxWaypoint[] = [];
  for (const element of elementsByLocalName(doc.documentElement, 'wpt')) {
    const point = readPoint(element);
    if (!point) continue;
    const wpName = directChildText(element, 'name')
      || directChildText(element, 'cmt')
      || directChildText(element, 'desc')
      || ('Остановка ' + (waypoints.length + 1));
    waypoints.push({ name: wpName, lon: point[0], lat: point[1] });
  }
  // Запасной вариант: если в файле только путевые точки wpt, строим из них линию.
  if (pointCount === 0) {
    addRawSegment(pointsOf(doc.documentElement, 'wpt'));
  }
  if (pointCount < 2 || segments.length === 0) {
    throw new Error('В GPX не найдено точек трека (trkpt / rtept)');
  }
  const name = textOfFirst(doc, 'name')
    || fallbackName.replace(/\.gpx$/i, '')
    || 'GPX-трек';
  return { name, segments, waypoints, pointCount, lengthM };
}

/** Габариты трека для начального показа карты. */
export function gpxTrackBounds(track: GpxTrack): { west: number; south: number; east: number; north: number } | null {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const segment of track.segments) {
    for (const [lon, lat] of segment) {
      if (lon < west) west = lon;
      if (lon > east) east = lon;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
    }
  }
  for (const waypoint of track.waypoints ?? []) {
    if (waypoint.lon < west) west = waypoint.lon;
    if (waypoint.lon > east) east = waypoint.lon;
    if (waypoint.lat < south) south = waypoint.lat;
    if (waypoint.lat > north) north = waypoint.lat;
  }
  if (![west, south, east, north].every(Number.isFinite)) return null;
  return { west, south, east, north };
}
