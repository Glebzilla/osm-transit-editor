/**
 * Упрощённая заглушка straight-skeleton для вендоренной геометрии зданий
 * (оригинал использует CGAL WebAssembly и Web Worker). Возвращает null —
 * buildTriangles строит крышу упрощённо (flat/axis/quad), без падения.
 */
import type { Pt } from './building-geometry';

export interface Skeleton {
  vertices: [number, number, number][];
  polygons: number[][];
}

export function skeletonOf(
  _outer: Pt[],
  _inners: Pt[][],
  _gabled: boolean,
): Skeleton | 'pending' | null {
  return null;
}
