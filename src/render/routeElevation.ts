import type { LonLat } from '../osm/types';
import { distanceMeters } from '../osm/types';

/** Высота полотна моста layer=1 над землёй, м: выше любого транспорта (трамвай/троллейбус ~5.8 м). */
export const BRIDGE_DECK_HEIGHT = 6;
/** На сколько метров поднимается каждый следующий уровень layer (2, 3…). */
const BRIDGE_LEVEL_STEP = 3.5;
/** Длина плавного подъёма до моста и спуска после него, м. */
export const BRIDGE_RAMP_METERS = 36;
/** Шаг точек на рампе, м (чтобы линия/транспорт поднимались плавно, а не ступенькой). */
const RAMP_SAMPLE_STEP = 3;

export interface ElevatedRouteLine {
  coords: LonLat[];
  /** Высота над обычным уровнем (0 — земля, >0 — мост), м; длина = coords.length. */
  elevations: number[];
  maxElevation: number;
}

function smoothstep(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

export function bridgeHeightForLevel(level: number): number {
  if (level <= 0) return 0;
  return BRIDGE_DECK_HEIGHT + (level - 1) * BRIDGE_LEVEL_STEP;
}

function interpolateCoord(a: LonLat, b: LonLat, t: number): LonLat {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/**
 * Плавный профиль подъёма маршрута на мосты (layer>0): на самом мосту высота
 * BRIDGE_DECK_HEIGHT (+ уровни), а до и после моста — плавная рампа длиной
 * BRIDGE_RAMP_METERS. Линия дополнительно разбивается на рампе, чтобы изгиб
 * был виден в 3D-геометрии.
 */
export function elevateRouteLine(coords: LonLat[], segmentLevels: number[]): ElevatedRouteLine {
  const n = coords.length;
  if (n < 2) {
    return { coords: coords.map((c) => [c[0], c[1]] as LonLat), elevations: new Array(n).fill(0), maxElevation: 0 };
  }
  const cum = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + distanceMeters(coords[i - 1], coords[i]);
  const total = cum[n - 1];
  if (total <= 0) {
    return { coords: coords.map((c) => [c[0], c[1]] as LonLat), elevations: new Array(n).fill(0), maxElevation: 0 };
  }

  interface BridgeInterval { a: number; b: number; h: number }
  const intervals: BridgeInterval[] = [];
  for (let i = 0; i < n - 1; i++) {
    const level = segmentLevels[i] ?? 0;
    const len = cum[i + 1] - cum[i];
    if (level <= 0 || len <= 1e-6) continue;
    const h = bridgeHeightForLevel(level);
    const last = intervals[intervals.length - 1];
    if (last && Math.abs(last.b - cum[i]) < 1e-6 && Math.abs(last.h - h) < 1e-6) {
      last.b = cum[i + 1];
    } else {
      intervals.push({ a: cum[i], b: cum[i + 1], h });
    }
  }
  if (intervals.length === 0) {
    return { coords: coords.map((c) => [c[0], c[1]] as LonLat), elevations: new Array(n).fill(0), maxElevation: 0 };
  }

  const heightAt = (s: number): number => {
    let best = 0;
    for (const item of intervals) {
      if (s >= item.a && s <= item.b) {
        if (item.h > best) best = item.h;
        continue;
      }
      const d = s < item.a ? item.a - s : s - item.b;
      if (d < BRIDGE_RAMP_METERS) {
        const value = item.h * smoothstep(1 - d / BRIDGE_RAMP_METERS);
        if (value > best) best = value;
      }
    }
    return best;
  };

  const rampZones = intervals.map((item) => ({
    a: Math.max(0, item.a - BRIDGE_RAMP_METERS),
    b: Math.min(total, item.b + BRIDGE_RAMP_METERS),
  }));
  const overlapsRamp = (s0: number, s1: number): boolean => {
    for (const zone of rampZones) {
      if (Math.max(s0, zone.a) < Math.min(s1, zone.b) - 1e-6) return true;
    }
    return false;
  };

  const outCoords: LonLat[] = [];
  const outElevations: number[] = [];
  let maxElevation = 0;
  const pushPoint = (coord: LonLat, elevation: number): void => {
    const last = outCoords[outCoords.length - 1];
    if (last && distanceMeters(last, coord) < 1e-4) {
      outElevations[outElevations.length - 1] = elevation;
      return;
    }
    outCoords.push(coord);
    outElevations.push(elevation);
    if (elevation > maxElevation) maxElevation = elevation;
  };

  for (let i = 0; i < n - 1; i++) {
    const s0 = cum[i];
    const s1 = cum[i + 1];
    const len = s1 - s0;
    const a = coords[i];
    const b = coords[i + 1];
    if (i === 0) pushPoint([a[0], a[1]], heightAt(0));
    if (len < 1e-6) {
      pushPoint([b[0], b[1]], heightAt(s1));
      continue;
    }
    const isBridge = (segmentLevels[i] ?? 0) > 0;
    if (!isBridge && overlapsRamp(s0, s1)) {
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
        pushPoint(interpolateCoord(a, b, t), heightAt(s));
      }
    } else {
      const elevation = isBridge ? heightAt(s1) : 0;
      pushPoint([b[0], b[1]], elevation);
    }
  }
  return { coords: outCoords, elevations: outElevations, maxElevation };
}
