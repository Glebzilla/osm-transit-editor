import type { LonLat } from '../osm/types';
import { distanceMeters } from '../osm/types';

/** Высота полотна моста layer=1 над землёй, м: выше любого транспорта (трамвай/троллейбус ~5.8 м). */
export const BRIDGE_DECK_HEIGHT = 6;
/** На сколько метров поднимается каждый следующий уровень layer (2, 3…). */
const BRIDGE_LEVEL_STEP = 3.5;
/** Глубина первого подземного уровня layer=-1 (м) и шаг для -2, -3, -4. */
export const TUNNEL_DEPTH = 6;
const TUNNEL_LEVEL_STEP = 3.5;
/** Длина плавного подъёма до моста и спуска после него, м. */
export const BRIDGE_RAMP_METERS = 36;
/** Длина плавного спуска в тоннель и подъёма из него, м. */
export const TUNNEL_RAMP_METERS = 36;
/** Шаг точек на рампе, м (чтобы линия/транспорт поднимались/опускались плавно, а не ступенькой). */
const RAMP_SAMPLE_STEP = 3;

export interface ElevatedRouteLine {
  coords: LonLat[];
  /**
   * Высота над обычным уровнем, м: 0 — земля, >0 — мост/эстакада,
   * <0 — тоннель/подземный уровень (layer<0). Длина = coords.length.
   */
  elevations: number[];
  maxElevation: number;
  /** Самая глубокая точка профиля (отрицательная или 0). */
  minElevation: number;
  /** Для каждого отрезка coords[k]→coords[k+1] — индекс исходного отрезка маршрута. */
  segmentSources: number[];
}

function smoothstep(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

export function bridgeHeightForLevel(level: number): number {
  if (level <= 0) return 0;
  return BRIDGE_DECK_HEIGHT + (level - 1) * BRIDGE_LEVEL_STEP;
}

/** Отрицательная высота для подземного уровня layer=-1…-4 (м). */
export function tunnelDepthForLevel(level: number): number {
  if (level >= 0) return 0;
  return -(TUNNEL_DEPTH + (Math.abs(level) - 1) * TUNNEL_LEVEL_STEP);
}

function interpolateCoord(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

interface HeightInterval {
  a: number;
  b: number;
  /** Высота на самом участке: >0 мост, <0 тоннель. */
  h: number;
  ramp: number;
}

/**
 * Плавный профиль маршрута: мосты (layer>0) поднимаются на BRIDGE_DECK_HEIGHT,
 * тоннели/подземные участки (layer<0) опускаются на TUNNEL_DEPTH, до и после
 * каждого участка — плавная рампа. Линия дополнительно разбивается на рампе,
 * чтобы изгиб/спуск был виден в 3D-геометрии.
 */
export function elevateRouteLine(coords: LonLat[], segmentLevels: number[]): ElevatedRouteLine {
  const n = coords.length;
  const flat = (): ElevatedRouteLine => ({
    coords: coords.map((c) => [c[0], c[1]] as LonLat),
    elevations: new Array(n).fill(0),
    maxElevation: 0,
    minElevation: 0,
    segmentSources: Array.from({ length: Math.max(0, n - 1) }, (_, i) => i),
  });
  if (n < 2) return flat();
  const cum = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + distanceMeters(coords[i - 1], coords[i]);
  const total = cum[n - 1];
  if (total <= 0) return flat();

  const intervals: HeightInterval[] = [];
  for (let i = 0; i < n - 1; i++) {
    const level = segmentLevels[i] ?? 0;
    const len = cum[i + 1] - cum[i];
    if (level === 0 || len <= 1e-6) continue;
    const h = level > 0 ? bridgeHeightForLevel(level) : tunnelDepthForLevel(level);
    const ramp = level > 0 ? BRIDGE_RAMP_METERS : TUNNEL_RAMP_METERS;
    const last = intervals[intervals.length - 1];
    if (last && Math.abs(last.b - cum[i]) < 1e-6 && Math.abs(last.h - h) < 1e-6 && last.ramp === ramp) {
      last.b = cum[i + 1];
    } else {
      intervals.push({ a: cum[i], b: cum[i + 1], h, ramp });
    }
  }
  if (intervals.length === 0) return flat();

  const heightAt = (s: number): number => {
    let best = 0;
    for (const item of intervals) {
      let value = 0;
      if (s >= item.a && s <= item.b) {
        value = item.h;
      } else {
        const d = s < item.a ? item.a - s : s - item.b;
        if (d < item.ramp) value = item.h * smoothstep(1 - d / item.ramp);
      }
      if (Math.abs(value) > Math.abs(best)) best = value;
    }
    return best;
  };

  const rampZones = intervals.map((item) => ({
    a: Math.max(0, item.a - item.ramp),
    b: Math.min(total, item.b + item.ramp),
  }));
  const overlapsRamp = (s0: number, s1: number): boolean => {
    for (const zone of rampZones) {
      if (Math.max(s0, zone.a) < Math.min(s1, zone.b) - 1e-6) return true;
    }
    return false;
  };

  const outCoords: LonLat[] = [];
  const outElevations: number[] = [];
  const outSegmentSources: number[] = [];
  let maxElevation = 0;
  let minElevation = 0;
  const pushPoint = (coord: LonLat, elevation: number, sourceSegment?: number): void => {
    const last = outCoords[outCoords.length - 1];
    if (last && distanceMeters(last, coord) < 1e-4) {
      outElevations[outElevations.length - 1] = elevation;
      if (elevation > maxElevation) maxElevation = elevation;
      if (elevation < minElevation) minElevation = elevation;
      return;
    }
    if (sourceSegment !== undefined && outCoords.length > 0) outSegmentSources.push(sourceSegment);
    outCoords.push(coord);
    outElevations.push(elevation);
    if (elevation > maxElevation) maxElevation = elevation;
    if (elevation < minElevation) minElevation = elevation;
  };

  for (let i = 0; i < n - 1; i++) {
    const s0 = cum[i];
    const s1 = cum[i + 1];
    const len = s1 - s0;
    const a = coords[i];
    const b = coords[i + 1];
    if (i === 0) pushPoint([a[0], a[1]], heightAt(0));
    if (len < 1e-6) {
      pushPoint([b[0], b[1]], heightAt(s1), i);
      continue;
    }
    const level = segmentLevels[i] ?? 0;
    const isStructure = level !== 0;
    if (!isStructure && overlapsRamp(s0, s1)) {
      const cuts = new Set<number>([s0, s1]);
      for (const zone of rampZones) {
        const za = Math.max(s0, zone.a);
        const zb = Math.min(s1, zone.b);
        if (za >= zb - 1e-6) continue;
        cuts.add(za);
        cuts.add(zb);
        for (let p = za + RAMP_SAMPLE_STEP; p < zb - 1e-6; p += RAMP_SAMPLE_STEP) cuts.add(p);
      }
      const sorted = [...cuts].sort((left, right) => left - right);
      for (const s of sorted) {
        if (s <= s0 + 1e-6) continue;
        const t = (s - s0) / len;
        pushPoint(interpolateCoord(a, b, t), heightAt(s), i);
      }
    } else {
      const elevation = isStructure ? heightAt(s1) : 0;
      pushPoint([b[0], b[1]], elevation, i);
    }
  }
  return { coords: outCoords, elevations: outElevations, maxElevation, minElevation, segmentSources: outSegmentSources };
}
