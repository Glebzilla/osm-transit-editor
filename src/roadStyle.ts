/** Профиль автомобильной дороги для 3D-отрисовки: полосы, ширина, разметка. */

export type CenterMarking = 'none' | 'single' | 'double';

export interface RoadProfile {
  highway: string;
  base: string;
  isLink: boolean;
  isService: boolean;
  rank: number;
  /** Всего полос (с учётом тега lanes, если он есть). */
  lanes: number;
  laneWidthM: number;
  /** Ширина проезжей части, м: lanes * laneWidthM. */
  widthM: number;
  /** Полосы в направлении way / против way (для двусторонних). */
  lanesForward: number;
  lanesBackward: number;
  /** +1 вдоль way, -1 против way, 0 двусторонняя. */
  oneway: -1 | 0 | 1;
  centerMarking: CenterMarking;
  /** Смещение осевой линии от геометрии way (м, + вправо): при несимметричных полосах
   *  (например, 3 вперёд / 2 назад) ось сдвигается в сторону, где полос меньше. */
  centerOffsetM: number;
  /** Смещения (м, + вправо от way) сплошных линий оси. */
  centerOffsetsM: number[];
  /** Смещения (м, + вправо от way) прерывистых разделителей полос одного направления. */
  dashedOffsetsM: number[];
  hasMarkings: boolean;
}

/** Классы дорог, для которых в 3D-режиме рисуется реальное полотно по ширине полос. */
export const DRIVABLE_ROAD_HIGHWAY_CLASSES: ReadonlySet<string> = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'unclassified', 'residential', 'living_street', 'service', 'busway', 'bus_guideway',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]);

export function hasDrivableRoadProfile(tags: Record<string, string>): boolean {
  return DRIVABLE_ROAD_HIGHWAY_CLASSES.has((tags.highway ?? '').trim().toLowerCase());
}

const RANKS: Record<string, number> = {
  service: 0,
  unclassified: 1,
  residential: 1,
  living_street: 1,
  busway: 1,
  bus_guideway: 1,
  tertiary: 2,
  secondary: 3,
  primary: 4,
  trunk: 5,
  motorway: 6,
};

/** Переход не на современной схеме: у highway=crossing нет crossing:signals и/или crossing:markings. */
export function isLegacyCrossingTags(tags: Record<string, string> | undefined | null): boolean {
  if (!tags) return false;
  if ((tags.highway ?? '').trim().toLowerCase() !== 'crossing') return false;
  const signals = (tags['crossing:signals'] ?? '').trim();
  const markings = (tags['crossing:markings'] ?? '').trim();
  return !signals || !markings;
}

/** Подземный/тоннельный/крытый участок дороги: рисуется бледнее обычных дорог. */
export function isUndergroundRoadTags(tags: Record<string, string> | undefined | null): boolean {
  if (!tags) return false;
  const rawLayer = (tags.layer ?? '').trim().replace(',', '.');
  if (rawLayer !== '' && Number.isFinite(Number(rawLayer)) && Number(rawLayer) < 0) return true;
  const tunnel = (tags.tunnel ?? '').trim().toLowerCase();
  if (tunnel && tunnel !== 'no') return true;
  const covered = (tags.covered ?? '').trim().toLowerCase();
  if (covered === 'yes' || covered === 'true' || covered === '1') return true;
  const indoor = (tags.indoor ?? '').trim().toLowerCase();
  if (indoor === 'yes' || indoor === 'room' || indoor === 'corridor' || indoor === 'area') return true;
  const location = (tags.location ?? '').trim().toLowerCase();
  if (location === 'underground' || location === 'indoor') return true;
  return false;
}

/** Направление oneway: +1 вдоль way, -1 против, 0 двусторонняя. */
export function roadOnewayDirection(tags: Record<string, string>): -1 | 0 | 1 {
  const raw = (tags.oneway ?? '').trim().toLowerCase();
  if (raw === 'no' || raw === 'false' || raw === '0') return 0;
  if (raw === '-1' || raw === 'reverse') return -1;
  if (raw === 'yes' || raw === '1' || raw === 'true') return 1;
  if ((tags.junction ?? '').trim().toLowerCase() === 'roundabout') return 1;
  const highway = (tags.highway ?? '').trim().toLowerCase();
  if (highway === 'motorway' || highway === 'motorway_link') return 1;
  return 0;
}

function parseLaneCount(raw: string | undefined): number {
  const m = String(raw ?? '').trim().match(/^(\d+)/);
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(12, Math.max(1, Math.round(n)));
}

/** Минимум полос по классу дороги, если тег lanes не указан. */
function minLanesFor(base: string, isLink: boolean, oneway: -1 | 0 | 1): number {
  if (isLink) return 1;
  const rank = RANKS[base] ?? 1;
  if (base === 'service') return 1;
  if (rank >= 3) return oneway !== 0 ? 3 : 6; // secondary и выше: 3+3 (или 3 в одну сторону)
  if (rank === 2) return oneway !== 0 ? 2 : 4; // tertiary: 2+2 (или 2 в одну сторону)
  // residential / unclassified / living_street / busway: по одной в каждом направлении
  return oneway !== 0 ? 1 : 2;
}

function laneWidthFor(base: string, isLink: boolean): number {
  if (base === 'service' || base === 'residential' || base === 'unclassified'
      || base === 'living_street' || base === 'busway' || base === 'bus_guideway') return 3.0;
  if (isLink) return 3.25;
  const rank = RANKS[base] ?? 1;
  if (rank === 2) return 3.25; // tertiary
  return 3.5; // secondary и выше
}

export function roadProfileForWay(tags: Record<string, string>): RoadProfile {
  const highway = (tags.highway ?? '').trim().toLowerCase();
  const isLink = /_link$/.test(highway);
  const base = isLink ? highway.replace(/_link$/, '') : highway;
  const isService = base === 'service';
  const rank = RANKS[base] ?? 1;
  const oneway = roadOnewayDirection(tags);

  const lanesTag = parseLaneCount(tags.lanes);
  const fTag = parseLaneCount(tags['lanes:forward']);
  const bTag = parseLaneCount(tags['lanes:backward']);
  let lanes: number;
  if (lanesTag > 0) lanes = lanesTag;
  else if (fTag > 0 || bTag > 0) lanes = Math.max(1, fTag + bTag);
  else lanes = minLanesFor(base, isLink, oneway);

  let lanesForward = 0;
  let lanesBackward = 0;
  if (oneway > 0) {
    lanesForward = lanes;
  } else if (oneway < 0) {
    lanesBackward = lanes;
  } else if (fTag > 0 && bTag > 0) {
    const total = lanesTag > 0 ? lanesTag : fTag + bTag;
    lanes = total;
    if (fTag + bTag === total) {
      lanesForward = fTag;
      lanesBackward = bTag;
    } else {
      lanesForward = Math.max(1, Math.min(total - 1, fTag));
      lanesBackward = Math.max(1, total - lanesForward);
    }
  } else if (fTag > 0) {
    lanesForward = Math.min(lanes, fTag);
    lanesBackward = Math.max(0, lanes - lanesForward);
  } else if (bTag > 0) {
    lanesBackward = Math.min(lanes, bTag);
    lanesForward = Math.max(0, lanes - lanesBackward);
  } else {
    lanesForward = Math.ceil(lanes / 2);
    lanesBackward = lanes - lanesForward;
  }

  const laneWidthM = laneWidthFor(base, isLink);
  const widthM = Math.max(laneWidthM, lanes * laneWidthM);
  // Полосы одинаковой ширины; если в одну сторону их больше, ось сдвигается к стороне
  // с меньшим числом полос, а не растягивает/сжимает полосы.
  const centerOffsetM = oneway === 0 ? ((lanesBackward - lanesForward) / 2) * laneWidthM : 0;

  let centerMarking: CenterMarking = 'none';
  if (oneway === 0) {
    if (isService) centerMarking = 'none';
    else if (isLink) centerMarking = lanes >= 2 ? 'single' : 'none';
    else if (rank >= 2) centerMarking = 'double';
    else if (rank >= 1) centerMarking = 'single';
  }

  // Двойная сплошная рисуется двумя линиями с пиксельным смещением (line-offset),
  // чтобы зазор не разъезжался на больших зумах.
  const centerOffsetsM: number[] = centerMarking === 'single' ? [centerOffsetM] : [];

  const dashedOffsetsM: number[] = [];
  if (!isService) {
    if (oneway !== 0) {
      // Односторонняя: все полосы одного направления, пунктир между соседними.
      for (let k = 1; k < lanes; k++) dashedOffsetsM.push((k - lanes / 2) * laneWidthM);
    } else {
      // Двусторонняя: пунктир только между полосами одного направления, относительно
      // сдвинутой оси — все полосы получаются одинаковой ширины.
      for (let k = 1; k < lanesForward; k++) dashedOffsetsM.push(centerOffsetM + k * laneWidthM);
      for (let k = 1; k < lanesBackward; k++) dashedOffsetsM.push(centerOffsetM - k * laneWidthM);
    }
  }

  return {
    highway,
    base,
    isLink,
    isService,
    rank,
    lanes,
    laneWidthM,
    widthM,
    lanesForward,
    lanesBackward,
    oneway,
    centerMarking,
    centerOffsetM,
    centerOffsetsM,
    dashedOffsetsM,
    hasMarkings: centerMarking !== 'none' || dashedOffsetsM.length > 0,
  };
}

/** Пикселей на метр на zoom 18 для широты lat (для ширины дорог в мире). */
export function pixelsPerMeterAtZoom18(lat: number): number {
  const cos = Math.max(0.05, Math.cos(lat * Math.PI / 180));
  // 512 px тайлы: мир на zoom 18 = 512 * 2^18 пикселей.
  return 134217728 / (40075016.686 * cos);
}
