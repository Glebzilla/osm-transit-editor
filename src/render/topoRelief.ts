import type { LonLat } from '../osm/types';

/** Направленные перепады высот для стиля «Топокарта» (зубцы смотрят в сторону понижения). */
export type TopoReliefKind =
  | 'earth_bank'   // natural=earth_bank (и natural=gully) — овраг/земляной обрыв
  | 'cliff'        // natural=cliff — скальный обрыв
  | 'embankment'   // man_made=embankment — насыпь/склон
  | 'retaining_wall' // barrier=retaining_wall — подпорная стена
  | 'haha'         // barrier=haha — ха-ха / заглублённая стена
  | 'kerb';        // barrier=kerb — бордюр

export interface TopoReliefStyle {
  color: string;
  /** Толщина основной линии, px (2D). */
  baseWidth: number;
  /** Толщина зубца, px (2D). */
  teethWidth: number;
  /** Длина зубца на экране, px (2D). */
  toothPx: number;
  /** Шаг зубцов на экране, px (2D). */
  spacingPx: number;
  /** Шаг зубцов в метрах (для геометрии 3D-стиля MapLibre). */
  spacingM: number;
  /** Длина зубца в метрах (для геометрии 3D-стиля MapLibre). */
  toothM: number;
  /** Минимальный зум для показа. */
  minZoom: number;
}

export const TOPO_RELIEF_STYLES: Record<TopoReliefKind, TopoReliefStyle> = {
  earth_bank: {
    color: '#8b5a2b', baseWidth: 1.5, teethWidth: 1.35, toothPx: 4.6, spacingPx: 5.8,
    spacingM: 10, toothM: 5.5, minZoom: 12,
  },
  cliff: {
    color: '#2f2a24', baseWidth: 1.9, teethWidth: 1.7, toothPx: 5.4, spacingPx: 5.2,
    spacingM: 9, toothM: 6.5, minZoom: 12,
  },
  embankment: {
    color: '#7c5a36', baseWidth: 1.4, teethWidth: 1.15, toothPx: 3.4, spacingPx: 4.6,
    spacingM: 8, toothM: 4.0, minZoom: 13,
  },
  retaining_wall: {
    color: '#4a4238', baseWidth: 1.6, teethWidth: 1.25, toothPx: 3.0, spacingPx: 5.0,
    spacingM: 8, toothM: 3.5, minZoom: 14,
  },
  haha: {
    color: '#4a4238', baseWidth: 1.6, teethWidth: 1.25, toothPx: 3.6, spacingPx: 5.0,
    spacingM: 8, toothM: 4.5, minZoom: 14,
  },
  kerb: {
    color: '#6f6656', baseWidth: 1.0, teethWidth: 0.9, toothPx: 2.0, spacingPx: 4.0,
    spacingM: 5, toothM: 2.5, minZoom: 17,
  },
};

/** Тип направленного перепада высот по тегам линии OSM. */
export function topoReliefKindFromTags(tags: Record<string, string>): TopoReliefKind | null {
  const natural = (tags.natural ?? '').trim().toLowerCase();
  if (natural === 'cliff') return 'cliff';
  if (natural === 'earth_bank' || natural === 'gully') return 'earth_bank';
  const man = (tags.man_made ?? '').trim().toLowerCase();
  if (man === 'embankment') return 'embankment';
  const barrier = (tags.barrier ?? '').trim().toLowerCase();
  if (barrier === 'retaining_wall') return 'retaining_wall';
  if (barrier === 'kerb') return 'kerb';
  if (barrier === 'haha') return 'haha';
  const earthBank = (tags.earth_bank ?? '').trim().toLowerCase();
  if (earthBank && earthBank !== 'no') return 'earth_bank';
  return null;
}

/**
 * Короткие отрезки-зубцы для 3D-стиля MapLibre: от линии вправо от направления
 * её отрисовки (в OSM понижение/низ — справа от направления линии).
 */
export function reliefTeethSegments(coords: LonLat[], spacingM: number, toothM: number): LonLat[][] {
  const out: LonLat[][] = [];
  if (coords.length < 2 || !(spacingM > 0) || !(toothM > 0)) return out;
  let walked = 0;
  let nextAt = spacingM * 0.5;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const latRad = ((a[1] + b[1]) / 2) * Math.PI / 180;
    const kx = 111320 * Math.cos(latRad);
    const ky = 110540;
    const dx = (b[0] - a[0]) * kx;
    const dy = (b[1] - a[1]) * ky;
    const len = Math.hypot(dx, dy);
    if (len <= 1e-6) continue;
    const ux = dx / len;
    const uy = dy / len;
    // Понижение справа от направления линии: в координатах восток/север это (uy, -ux).
    const nx = uy;
    const ny = -ux;
    while (nextAt <= walked + len + 1e-6) {
      const t = Math.max(0, Math.min(1, (nextAt - walked) / len));
      const lon = a[0] + (b[0] - a[0]) * t;
      const lat = a[1] + (b[1] - a[1]) * t;
      const dLon = (nx * toothM) / kx;
      const dLat = (ny * toothM) / ky;
      out.push([[lon, lat], [lon + dLon, lat + dLat]]);
      nextAt += spacingM;
    }
    walked += len;
  }
  return out;
}
