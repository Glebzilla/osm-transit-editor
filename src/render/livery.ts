import { isRailMode, type RouteGroup } from '../osm/geo';
import type { LonLat } from '../osm/types';

/**
 * Ливреи транспорта по городам: цвет кузова (и при необходимости крыши).
 * Город определяется по тегам network/operator, запасной вариант — по координатам
 * маршрута (ближайший известный город в радиусе). Цвет маршрута colour в OSM —
 * это цвет линии/софитов, а не краска кузова, поэтому здесь он не используется.
 */
export interface VehicleLivery {
  /** Основной цвет кузова. */
  body: string;
  /** Цвет крыши; если не задан, крыша — затемнённый основной цвет. */
  roof?: string;
}

type LiveryMode = 'bus' | 'trolleybus' | 'tram' | 'rail' | 'subway';

interface CityLivery {
  id: string;
  /** Подстроки в network/operator (в нижнем регистре). */
  aliases: string[];
  /** Центр города: [широта, долгота]. */
  center: [number, number];
  radiusKm: number;
  colors: Partial<Record<LiveryMode, string>>;
  roofs?: Partial<Record<LiveryMode, string>>;
}

/** Цвета по умолчанию, если город/вид не заданы (как было раньше). */
const DEFAULT_COLORS: Record<LiveryMode, string> = {
  bus: '#f2c14b',
  trolleybus: '#e8eef5',
  tram: '#e0483e',
  rail: '#6f8fb0',
  subway: '#e0483e',
};

const GREEN_BUS: Partial<Record<LiveryMode, string>> = { bus: '#3fa653' };
const WHITE_BUS: Partial<Record<LiveryMode, string>> = { bus: '#f0f2f5' };
const RED_SURFACE: Partial<Record<LiveryMode, string>> = {
  bus: '#d63b32', tram: '#d63b32', trolleybus: '#d63b32',
};
const RED_WHITE_ROOFS: Partial<Record<LiveryMode, string>> = {
  bus: '#f2f4f8', tram: '#f2f4f8', trolleybus: '#f2f4f8',
};

const CITIES: CityLivery[] = [
  {
    id: 'moscow',
    aliases: ['москв', 'московск', 'мосгортранс'],
    center: [55.7558, 37.6173],
    radiusKm: 55,
    // Автобусы, электробусы, трамваи, троллейбусы — синие; метро — красное; электрички — серые.
    colors: {
      bus: '#2f7fd6', trolleybus: '#2f7fd6', tram: '#2f7fd6',
      rail: '#8a95a3', subway: '#d9383a',
    },
  },
  {
    id: 'spb',
    aliases: ['санкт-петербург', 'спб', 'петербург', 'пассажиравтотранс'],
    center: [59.9343, 30.3351],
    radiusKm: 45,
    colors: { bus: '#25b8cb' },
  },
  {
    id: 'kazan',
    aliases: ['казан'],
    center: [55.7963, 49.1064],
    radiusKm: 40,
    // Автобусы красные, троллейбусы бирюзовые.
    colors: { bus: '#d63f36', trolleybus: '#25b8cb' },
  },
  {
    id: 'ekaterinburg',
    aliases: ['екатеринбург', 'екб'],
    center: [56.8389, 60.6057],
    radiusKm: 40,
    colors: GREEN_BUS,
  },
  {
    id: 'tyumen',
    aliases: ['тюмен'],
    center: [57.1522, 65.5272],
    radiusKm: 35,
    colors: GREEN_BUS,
  },
  {
    id: 'pskov',
    aliases: ['псков'],
    center: [57.8194, 28.3318],
    radiusKm: 30,
    colors: GREEN_BUS,
  },
  {
    id: 'chelyabinsk',
    aliases: ['челябинск'],
    center: [55.1644, 61.4368],
    radiusKm: 40,
    colors: GREEN_BUS,
  },
  {
    id: 'kursk',
    aliases: ['курск'],
    center: [51.7304, 36.1926],
    radiusKm: 30,
    colors: GREEN_BUS,
  },
  {
    id: 'orenburg',
    aliases: ['оренбург'],
    center: [51.7727, 55.0988],
    radiusKm: 35,
    colors: GREEN_BUS,
  },
  {
    id: 'murmansk',
    aliases: ['мурманск'],
    center: [68.9585, 33.0827],
    radiusKm: 30,
    colors: { bus: '#8e56c7' },
  },
  {
    id: 'barnaul',
    aliases: ['барнаул'],
    center: [53.3548, 83.7698],
    radiusKm: 35,
    colors: WHITE_BUS,
  },
  {
    id: 'ryazan',
    aliases: ['рязан'],
    center: [54.6269, 39.6916],
    radiusKm: 30,
    colors: WHITE_BUS,
  },
  {
    id: 'chelny',
    aliases: ['набережные челны', 'набережных челнах', 'челны', 'chelny'],
    center: [55.7436, 52.3958],
    radiusKm: 25,
    // RAL 5015 (небесно-синий).
    colors: { bus: '#0b7fb5' },
  },
  {
    id: 'ufa',
    aliases: ['уфа', 'уфимск', 'башавтотранс'],
    center: [54.7388, 55.9721],
    radiusKm: 45,
    // Автобусы, трамваи, троллейбусы — лазурно-голубые.
    colors: { bus: '#39a9dd', tram: '#39a9dd', trolleybus: '#39a9dd' },
  },
  {
    id: 'tula',
    aliases: ['тула', 'тульск'],
    center: [54.1961, 37.6182],
    radiusKm: 30,
    // Красные (основной цвет); полосы на упрощённой модели не рисуем.
    colors: RED_SURFACE,
  },
  {
    id: 'perm',
    aliases: ['пермь', 'пермск'],
    center: [58.0105, 56.2502],
    radiusKm: 45,
    // Красно-белые: красный кузов, белая крыша.
    colors: RED_SURFACE,
    roofs: RED_WHITE_ROOFS,
  },
  {
    id: 'nizhny',
    aliases: ['нижний новгород', 'нижнем новгороде', 'нижегородск'],
    center: [56.3269, 44.0059],
    radiusKm: 40,
    colors: { bus: '#d63b32', trolleybus: '#d63b32' },
  },
  {
    id: 'vladimir',
    aliases: ['владимир'],
    center: [56.1290, 40.4070],
    radiusKm: 30,
    colors: RED_SURFACE,
    roofs: RED_WHITE_ROOFS,
  },
  {
    id: 'izhevsk',
    aliases: ['ижевск'],
    center: [56.8527, 53.2115],
    radiusKm: 35,
    colors: { bus: '#f5c542' },
  },
  {
    id: 'krasnoyarsk',
    aliases: ['красноярск'],
    center: [56.0089, 92.8713],
    radiusKm: 45,
    // С 2025 г. для новых газомоторных автобусов выбран голубой.
    colors: { bus: '#7cc7e8' },
  },
  {
    id: 'minsk',
    aliases: ['минск', 'минсктранс'],
    center: [53.9006, 27.5590],
    radiusKm: 35,
    // Автобусы — ярко-жёлтые, троллейбусы — фисташковые, трамваи — бирюзовые.
    colors: { bus: '#ffd21f', trolleybus: '#b7e05a', tram: '#2ec4c9' },
  },
  {
    id: 'almaty',
    aliases: ['алматы', 'алма-ата', 'almaty'],
    center: [43.2389, 76.8897],
    radiusKm: 40,
    // Исторически зелёные (с 2026 тестируется красный стандарт — базовый оставляем зелёным).
    colors: { bus: '#3fa653' },
  },
];

function distanceKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const lat1 = (aLat * Math.PI) / 180;
  const lat2 = (bLat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function cityByTagRecord(tags: Record<string, string>): CityLivery | null {
  // Только сеть/оператор: в названии маршрута часто встречаются чужие топонимы
  // («Курский вокзал» в Москве и т. п.), по имени города определять нельзя.
  const meta = [tags.network, tags.operator, tags['network:short'], tags['operator:short']]
    .filter(Boolean).join(' ').toLowerCase().replace(/ё/g, 'е');
  if (!meta.trim()) return null;
  for (const city of CITIES) {
    if (city.aliases.some((alias) => meta.includes(alias))) return city;
  }
  return null;
}
function cityByTags(group: RouteGroup): CityLivery | null {
  return cityByTagRecord(group.relation.tags);
}

function cityByPoint(point: LonLat): CityLivery | null {
  const lon = point[0];
  const lat = point[1];
  let best: CityLivery | null = null;
  let bestDist = Infinity;
  for (const city of CITIES) {
    const d = distanceKm(lat, lon, city.center[0], city.center[1]);
    if (d <= city.radiusKm && d < bestDist) {
      best = city;
      bestDist = d;
    }
  }
  return best;
}

function liveryModeFor(group: RouteGroup): LiveryMode | null {
  if (group.mode === 'bus') return 'bus';
  if (group.mode === 'trolleybus') return 'trolleybus';
  if (group.mode === 'tram') return 'tram';
  if (group.mode === 'subway') return 'subway';
  if (isRailMode(group.mode)) {
    const raw = (group.relation.tags.route ?? '').toLowerCase();
    const parts = raw.split(';').map((part) => part.trim());
    return parts.includes('subway') ? 'subway' : 'rail';
  }
  return null;
}

/** Ливрея по виду транспорта и точке/тегам (для записи нового маршрута без готовой группы). */
export function liveryForKind(mode: LiveryMode, point?: LonLat | null, tags?: Record<string, string>): VehicleLivery {
  const city = (tags ? cityByTagRecord(tags) : null) ?? (point ? cityByPoint(point) : null);
  if (!city) return { body: DEFAULT_COLORS[mode] };
  const body = city.colors[mode] ?? DEFAULT_COLORS[mode];
  const roof = city.roofs?.[mode];
  return roof ? { body, roof } : { body };
}

/** Ливрея транспортного средства для маршрута: цвет кузова (и крыши) по городу и виду. */
export function liveryForGroup(group: RouteGroup, point?: LonLat | null): VehicleLivery {
  const mode = liveryModeFor(group);
  if (!mode) return { body: DEFAULT_COLORS.bus };
  // Метро: цвет состава строго равен цвету линии (colour из OSM или вычисленный цвет линии),
  // без приблизительных городских ливрей.
  if (mode === 'subway') {
    const lineColor = (group.color || group.colors?.find((color) => !!color) || '').trim();
    if (lineColor) return { body: lineColor };
    return { body: DEFAULT_COLORS.subway };
  }
  const city = cityByTags(group) ?? (point ? cityByPoint(point) : null);
  if (!city) return { body: DEFAULT_COLORS[mode] };
  const body = city.colors[mode] ?? DEFAULT_COLORS[mode];
  const roof = city.roofs?.[mode];
  return roof ? { body, roof } : { body };
}
