import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { LonLat, OsmData } from '../osm/types';
import { distanceMeters } from '../osm/types';
import { routeLines, type RouteGroup } from '../osm/geo';

const ORIGIN: [number, number] = [49.105, 55.774];
const BASE_ALTITUDE = 0.5;
const STEP_ALTITUDE = 0.25;
/** Уровней «стопки» достаточно, чтобы линии не сливались, но высота — в пределах пары этажей. */
const MAX_ROUTE_STACK_SLOTS = 32;
/** Резервная высота 3D-линии маршрута по его slot (если группа ещё не отрисована). */
export function routeLineAltitude(slot: number): number {
  const index = Number.isFinite(slot) ? Math.max(0, Math.floor(slot)) : 0;
  return BASE_ALTITUDE + (index % MAX_ROUTE_STACK_SLOTS) * STEP_ALTITUDE;
}
/** Длина куска линии одного цвета при чередовании цветов маршрута, м. */
const COLOR_CHUNK_METERS = 80;
/** GPX-трек-ориентир: яркая линия, чтобы её было видно и на спутнике, и поверх маршрутов. */
export const GPX_TRACK_COLORS = ['#ff2bd6', '#00e5ff', '#ffb347', '#7cff3a', '#ff5d5d', '#b388ff', '#ffe14d'];
const GPX_TRACK_COLOR = GPX_TRACK_COLORS[0];
const GPX_TRACK_WIDTH = 4;
const GPX_TRACK_OPACITY = 0.95;
/** «Червь» черновика: самый низкий уровень (ниже маршрутов), толще линий маршрутов. */
const WORM_ALTITUDE = 0.12;
const WORM_OUTLINE_WIDTH = 12.5;
const WORM_BODY_WIDTH = 9;
const WORM_CHUNK_METERS = 7;
/** Максимум сегментов червя: длинный черновик рисуется более длинными полосами, но не сотнями draw-call'ов. */
const WORM_MAX_CHUNKS = 160;

/** Режет линию на куски с чередующимися цветами (соседние куски делят точку стыка). */
function splitColoredLine(coords: LonLat[], colors: string[], chunkMeters = COLOR_CHUNK_METERS): { coords: LonLat[]; color: string }[] {
  const out: { coords: LonLat[]; color: string }[] = [];
  let idx = 0;
  let current: LonLat[] = [coords[0]];
  let walked = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const segLen = distanceMeters(a, b);
    let pos = 0;
    if (segLen <= 0) continue;
    while (segLen - pos > 1e-6) {
      const take = Math.min(chunkMeters - walked, segLen - pos);
      const t = (pos + take) / segLen;
      const point: LonLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      current.push(point);
      walked += take;
      pos += take;
      if (walked >= chunkMeters - 1e-6) {
        out.push({ coords: current, color: colors[idx % colors.length] });
        idx++;
        current = [point];
        walked = 0;
      }
    }
  }
  if (current.length > 1) out.push({ coords: current, color: colors[idx % colors.length] });
  return out;
}

interface RouteLine {
  key: string;
  line: Line2;
  material: LineMaterial;
  /** Базовая толщина линии (px): у ОТ 4, у вело/пеших/конных — тоньше. */
  baseWidth: number;
  /** Базовая непрозрачность линии без выбора/приглушения. */
  baseOpacity: number;
}

/** Толщина линий: транспорт — 4, нетранспортные маршруты — тонкие. */
function baseLineWidth(mode: RouteGroup['mode']): number {
  return mode === 'bicycle' || mode === 'foot' || mode === 'horse' ? 1.7 : 4;
}

function baseLineOpacity(mode: RouteGroup['mode']): number {
  return mode === 'bicycle' || mode === 'foot' || mode === 'horse' ? 0.82 : 0.9;
}

/**
 * Существующие маршруты объёмными линиями: каждая следующая relation
 * поднята выше предыдущей, поэтому при наклоне камеры видна «стопка».
 * Рисуется в three.js поверх MapLibre.
 */
export class Routes3DLayer implements CustomLayerInterface {
  readonly id = 'routes-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private resolution = new THREE.Vector2(1, 1);
  private lines: RouteLine[] = [];
  private visible = true;
  private selectedKey: string | null = null;
  private referenceKeys = new Set<string>();
  private dimOthers = false;
  /** Идёт запись маршрута: чужие маршруты приглушаются, чтобы не мешать рисовать. */
  private recordDim = false;
  /**
   * GPX-трек-ориентир (не маршрут и не геометрия для OSM). Рисуется такой же
   * объёмной Line2-линией, как маршруты, но поверх стопки и не приглушается
   * при записи — по нему водитель видит, куда ехать.
   */
  private gpxTracks: Array<{ segments: LonLat[][]; color: string }> = [];
  private gpxLines: RouteLine[] = [];
  private draftPath: LonLat[] = [];
  private wormLines: RouteLine[] = [];
  private wormRebuildTimer: number | undefined;
  private lastWormRebuild = 0;
  private wormMaterials = new Map<string, LineMaterial>();
  private maxRouteAltitude = BASE_ALTITUDE;
  /** Фактические высоты линий по ключу группы из последнего setData. */
  private groupAltitudes = new Map<string, number>();
  private gpxBuiltAltitude = Number.NaN;

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({
      canvas: map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    this.resize();
    map.on('resize', this.resize);
  }

  onRemove(): void {
    this.map?.off('resize', this.resize);
    this.clear();
    this.renderer?.dispose();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.scene.visible = visible;
    this.map?.triggerRepaint();
  }

  /** Высота линии конкретного маршрута (для точного hit-test клика). */
  getGroupAltitude(key: string, fallbackSlot = 0): number {
    return this.groupAltitudes.get(key) ?? routeLineAltitude(fallbackSlot);
  }

  /** Экранная точка для координаты на заданной высоте — для hit-test. */
  projectPoint(lon: number, lat: number, altitude: number): { x: number; y: number } | null {
    const canvas = this.map?.getCanvas();
    if (!canvas) return null;
    const m = MercatorCoordinate.fromLngLat([lon, lat], altitude);
    const v = new THREE.Vector4(
      m.x - this.origin.x,
      m.y - this.origin.y,
      m.z - this.origin.z,
      1,
    ).applyMatrix4(this.camera.projectionMatrix);
    if (!Number.isFinite(v.w) || Math.abs(v.w) < 1e-9) return null;
    return {
      x: (v.x / v.w + 1) / 2 * canvas.clientWidth,
      y: (1 - v.y / v.w) / 2 * canvas.clientHeight,
    };
  }

  setSelected(key: string | null, dimOthers = false): void {
    this.selectedKey = key;
    this.dimOthers = dimOthers;
    this.applyStyle();
    this.map?.triggerRepaint();
  }

  /** Маршруты-ориентиры (может быть несколько). */
  setReferences(keys: string[]): void {
    const next = new Set(keys);
    if (next.size === this.referenceKeys.size && [...next].every((key) => this.referenceKeys.has(key))) return;
    this.referenceKeys = next;
    this.applyStyle();
    this.map?.triggerRepaint();
  }

  /** Линия черновика «червь»: чёрно-белая объёмная, на самом низком уровне. */
  setDraftPath(path: LonLat[] | null): void {
    const next = (path ?? []).map((p) => [p[0], p[1]] as LonLat);
    const same = next.length === this.draftPath.length
      && next.every((p, i) => p[0] === this.draftPath[i][0] && p[1] === this.draftPath[i][1]);
    if (same) return;
    this.draftPath = next;
    // При быстрой записи way добавляются почти каждый кадр: не пересобираем геометрию
    // червя чаще ~25 раз в секунду, всегда используя самую свежую точку пути.
    if (next.length < 2 || this.wormRebuildTimer === undefined) {
      const now = performance.now();
      const wait = next.length < 2 ? 0 : Math.max(0, 40 - (now - this.lastWormRebuild));
      if (wait <= 0) {
        if (this.wormRebuildTimer !== undefined) {
          window.clearTimeout(this.wormRebuildTimer);
          this.wormRebuildTimer = undefined;
        }
        this.lastWormRebuild = now;
        this.rebuildWormLines();
      } else {
        this.wormRebuildTimer = window.setTimeout(() => {
          this.wormRebuildTimer = undefined;
          this.lastWormRebuild = performance.now();
          this.rebuildWormLines();
        }, wait);
      }
    }
  }

  /** Во время записи приглушить чужие маршруты (они остаются видны для ориентира). */
  setRecordDim(dim: boolean): void {
    this.recordDim = dim;
    this.applyStyle();
    this.map?.triggerRepaint();
  }

  private wormMaterial(color: string, width: number, dashed = false): LineMaterial {
    const key = color + ':' + width + (dashed ? ':dash' : '');
    let material = this.wormMaterials.get(key);
    if (!material) {
      material = new LineMaterial({
        color,
        linewidth: width,
        worldUnits: false,
        depthTest: true,
        depthWrite: false,
        transparent: true,
        opacity: 0.98,
      });
      if (dashed) {
        material.dashed = true;
        material.dashScale = 1;
        material.dashOffset = 0;
      }
      material.resolution.copy(this.resolution);
      this.wormMaterials.set(key, material);
    }
    return material;
  }

  private clearWormLines(): void {
    const geometries = new Set<THREE.BufferGeometry>();
    for (const entry of this.wormLines) {
      this.scene.remove(entry.line);
      geometries.add(entry.line.geometry);
    }
    for (const geometry of geometries) geometry.dispose();
    this.wormLines = [];
  }

  private rebuildWormLines(): void {
    this.clearWormLines();
    if (this.draftPath.length < 2) {
      this.map?.triggerRepaint();
      return;
    }
    // Геометрия одна на все три Line2; рисунок полосок делает шейдер dashed-материала.
    // Вместо до 160 отдельных Line2 (160 draw-call'ов) — 3 объекта и 3 draw-call'а.
    const positions: number[] = [];
    let totalMeters = 0;
    for (let i = 0; i < this.draftPath.length; i++) {
      const coord = this.draftPath[i];
      const m = MercatorCoordinate.fromLngLat(coord as [number, number], WORM_ALTITUDE);
      positions.push(m.x - this.origin.x, m.y - this.origin.y, m.z - this.origin.z);
      if (i > 0) totalMeters += distanceMeters(this.draftPath[i - 1], coord);
    }
    const geometry = new LineGeometry();
    geometry.setPositions(positions);
    const chunkMeters = Math.max(WORM_CHUNK_METERS, totalMeters / WORM_MAX_CHUNKS);
    const mid = this.draftPath[Math.floor(this.draftPath.length / 2)];
    const unit = MercatorCoordinate.fromLngLat(mid as [number, number], 0).meterInMercatorCoordinateUnits();
    let distancesReady = false;
    const addLine = (material: LineMaterial, width: number, renderOrder: number): void => {
      material.resolution.copy(this.resolution);
      const line = new Line2(geometry, material);
      line.renderOrder = renderOrder;
      if (!distancesReady) {
        line.computeLineDistances();
        distancesReady = true;
      }
      this.scene.add(line);
      this.wormLines.push({ key: '__draft_worm__', line, material, baseWidth: width, baseOpacity: 0.98 });
    };
    addLine(this.wormMaterial('#0b0b0b', WORM_OUTLINE_WIDTH), WORM_OUTLINE_WIDTH, 98);
    addLine(this.wormMaterial('#f8f8f8', WORM_BODY_WIDTH), WORM_BODY_WIDTH, 99);
    // Чёрные полосы поверх белой основы; промежутки дают белые участки.
    const dash = this.wormMaterial('#141414', WORM_BODY_WIDTH, true);
    dash.dashed = true;
    dash.dashScale = 1;
    dash.dashOffset = 0;
    dash.dashSize = chunkMeters * unit;
    dash.gapSize = chunkMeters * unit;
    addLine(dash, WORM_BODY_WIDTH, 99.5);
    this.map?.triggerRepaint();
  }

  /**
   * Задать GPX-треки-ориентиры для показа во время вождения. Это только
   * визуальная подсказка: они не попадают в черновик, экспорт и OSM.
   */
  setGpxTracks(tracks: Array<{ segments: LonLat[][]; color?: string }> | null): void {
    this.gpxTracks = (tracks ?? [])
      .map((track, index) => ({
        segments: (track.segments ?? [])
          .filter((segment) => segment.length >= 2)
          .map((segment) => segment.map((coord) => [coord[0], coord[1]] as LonLat)),
        color: track.color ?? GPX_TRACK_COLORS[index % GPX_TRACK_COLORS.length],
      }))
      .filter((track) => track.segments.length > 0);
    this.rebuildGpxLines();
  }

  private clearGpxLines(): void {
    for (const entry of this.gpxLines) {
      this.scene.remove(entry.line);
      entry.line.geometry.dispose();
      entry.material.dispose();
    }
    this.gpxLines = [];
    this.gpxBuiltAltitude = Number.NaN;
  }

  /** Пересобрать 3D-линии GPX-треков; высота — над всеми маршрутами, чтобы не сливались. */
  private rebuildGpxLines(): void {
    this.clearGpxLines();
    if (this.gpxTracks.length === 0) {
      this.map?.triggerRepaint();
      return;
    }
    const baseAltitude = this.maxRouteAltitude + STEP_ALTITUDE;
    let pointTotal = 0;
    this.gpxTracks.forEach((track, trackIndex) => {
      const altitude = baseAltitude + trackIndex * 0.06;
      for (const coords of track.segments) {
        if (coords.length < 2) continue;
        const positions: number[] = [];
        for (const coord of coords) {
          const m = MercatorCoordinate.fromLngLat(coord as [number, number], altitude);
          positions.push(m.x - this.origin.x, m.y - this.origin.y, m.z - this.origin.z);
        }
        const geometry = new LineGeometry();
        geometry.setPositions(positions);
        const material = new LineMaterial({
          color: track.color,
          linewidth: GPX_TRACK_WIDTH,
          worldUnits: false,
          depthTest: true,
          depthWrite: false,
          transparent: true,
          opacity: GPX_TRACK_OPACITY,
        });
        material.resolution.copy(this.resolution);
        const line = new Line2(geometry, material);
        line.renderOrder = 101 + trackIndex;
        line.computeLineDistances();
        this.scene.add(line);
        this.gpxLines.push({
          key: '__gpx_track_' + trackIndex + '__',
          line,
          material,
          baseWidth: GPX_TRACK_WIDTH,
          baseOpacity: GPX_TRACK_OPACITY,
        });
        pointTotal += coords.length;
      }
    });
    this.gpxBuiltAltitude = baseAltitude;
    this.scene.visible = this.visible;
    if (pointTotal === 0) this.map?.triggerRepaint();
    else this.map?.triggerRepaint();
  }

  setData(data: OsmData, groups: RouteGroup[]): void {
    this.clearRoutes();
    this.maxRouteAltitude = BASE_ALTITUDE;
    this.groupAltitudes.clear();
    groups.forEach((group, groupIndex) => {
      const altitude = BASE_ALTITUDE + (groupIndex % MAX_ROUTE_STACK_SLOTS) * STEP_ALTITUDE;
      this.groupAltitudes.set(group.key, altitude);
      if (altitude > this.maxRouteAltitude) this.maxRouteAltitude = altitude;
      const palette = group.colors && group.colors.length > 0 ? group.colors : [group.color];
      for (const coords of routeLines(group.relation, data)) {
        if (coords.length < 2) continue;
        const chunks = palette.length > 1
          ? splitColoredLine(coords, palette)
          : [{ coords, color: palette[0] }];
        for (const chunk of chunks) {
          if (chunk.coords.length < 2) continue;
          const positions: number[] = [];
          for (const coord of chunk.coords) {
            const m = MercatorCoordinate.fromLngLat(coord as [number, number], altitude);
            positions.push(m.x - this.origin.x, m.y - this.origin.y, m.z - this.origin.z);
          }
          const geometry = new LineGeometry();
          geometry.setPositions(positions);
          const baseWidth = baseLineWidth(group.mode);
          const baseOpacity = baseLineOpacity(group.mode);
          const material = new LineMaterial({
            color: chunk.color,
            linewidth: baseWidth,
            worldUnits: false,
            depthTest: true,
            depthWrite: false,
            transparent: true,
            opacity: baseOpacity,
          });
          material.resolution.copy(this.resolution);
          const line = new Line2(geometry, material);
          line.renderOrder = 100;
          line.computeLineDistances();
          this.scene.add(line);
          this.lines.push({ key: group.key, line, material, baseWidth, baseOpacity });
        }
      }
    });
    const gpxAltitude = this.maxRouteAltitude + STEP_ALTITUDE;
    if (gpxAltitude !== this.gpxBuiltAltitude) this.rebuildGpxLines();
    this.scene.visible = this.visible;
    this.applyStyle();
    this.map?.triggerRepaint();
  }

  private applyStyle(): void {
    for (const entry of this.lines) {
      const selected = entry.key === this.selectedKey;
      const reference = this.referenceKeys.has(entry.key);
      const dimmed = this.dimOthers && this.selectedKey !== null && !selected;
      const base = entry.baseWidth;
      if (reference && !selected) {
        // Маршрут-ориентир при рисовании нового маршрута: ярко и толще обычных линий.
        entry.material.linewidth = base >= 4 ? base * 1.8 : base * 1.6;
        entry.material.opacity = 0.95;
      } else if (this.referenceKeys.size > 0 && !reference && !selected) {
        // Остальные (не ориентиры) маршруты — совсем бледные, чтобы не мешать ориентирам.
        entry.material.linewidth = Math.max(1.4, base * 0.7);
        entry.material.opacity = 0.08;
      } else if (this.recordDim) {
        // Во время рисования чужие маршруты приглушены, но хорошо различимы для ориентира.
        entry.material.linewidth = selected ? (base >= 4 ? base * 1.25 : base * 1.2) : Math.max(1.6, base * 0.8);
        entry.material.opacity = selected ? 0.75 : 0.34;
      } else {
        entry.material.linewidth = selected ? (base >= 4 ? base * 1.625 : base * 1.6) : base;
        entry.material.opacity = selected ? 1 : dimmed ? 0.1 : entry.baseOpacity;
      }
      entry.material.transparent = true;
      // Выбранная линия всегда рисуется поверх остальных (даже если она ниже по высоте).
      entry.line.renderOrder = selected ? 102 : reference ? 101 : 100;
    }
  }

  private resize = (): void => {
    const canvas = this.map?.getCanvas();
    if (!canvas) return;
    this.resolution.set(canvas.clientWidth || canvas.width, canvas.clientHeight || canvas.height);
    for (const entry of this.lines) entry.material.resolution.copy(this.resolution);
    for (const entry of this.gpxLines) entry.material.resolution.copy(this.resolution);
    for (const material of this.wormMaterials.values()) material.resolution.copy(this.resolution);
    this.map?.triggerRepaint();
  };

  private clearRoutes(): void {
    for (const entry of this.lines) {
      this.scene.remove(entry.line);
      entry.line.geometry.dispose();
      entry.material.dispose();
    }
    this.lines = [];
  }

  private clear(): void {
    if (this.wormRebuildTimer !== undefined) {
      window.clearTimeout(this.wormRebuildTimer);
      this.wormRebuildTimer = undefined;
    }
    this.clearRoutes();
    this.clearGpxLines();
    this.clearWormLines();
    for (const material of this.wormMaterials.values()) material.dispose();
    this.wormMaterials.clear();
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible) return;
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(
      this.origin.x, this.origin.y, this.origin.z,
    );
    this.camera.projectionMatrix = projection.multiply(translation);
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
