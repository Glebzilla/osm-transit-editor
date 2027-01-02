import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { LonLat, OsmData } from '../osm/types';
import { distanceMeters } from '../osm/types';
import { assignRouteLanes, offsetLineLonLatPerSegment, routeLaneOffsetMeters, routeLinesDetailed, type RouteGroup, type RouteLineDetailed } from '../osm/geo';
import { elevateRouteLine } from './routeElevation';

const ORIGIN: [number, number] = [49.105, 55.774];
// Линии маршрутов лежат почти на полотне (6 см), а не парят над дорогой: на близком
// зуме и крутом наклоне подъём 0,5 м давал заметный параллакс относительно разметки.
const BASE_ALTITUDE = 0.06;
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
const GPX_TRACK_WIDTH = 5;
const GPX_TRACK_CASING_WIDTH = 8.5;
const GPX_TRACK_OPACITY = 0.98;
/** «Червь» черновика: самый низкий уровень (ниже маршрутов), толще линий маршрутов. */
const WORM_ALTITUDE = 0.12;
const WORM_SOLID_WIDTH = 16;
const WORM_COLOR = '#ffd166';

/** Режет линию на куски с чередующимися цветами (соседние куски делят точку стыка). */
function splitColoredLine(
  coords: LonLat[],
  elevations: number[],
  colors: string[],
  chunkMeters = COLOR_CHUNK_METERS,
): { coords: LonLat[]; elevations: number[]; color: string }[] {
  const out: { coords: LonLat[]; elevations: number[]; color: string }[] = [];
  let idx = 0;
  let current: LonLat[] = [coords[0]];
  let currentElevations: number[] = [elevations[0] ?? 0];
  let walked = 0;
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const segLen = distanceMeters(a, b);
    let pos = 0;
    if (segLen <= 0) continue;
    const ea = elevations[i - 1] ?? 0;
    const eb = elevations[i] ?? 0;
    while (segLen - pos > 1e-6) {
      const take = Math.min(chunkMeters - walked, segLen - pos);
      const t = (pos + take) / segLen;
      const point: LonLat = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const elevation = ea + (eb - ea) * t;
      current.push(point);
      currentElevations.push(elevation);
      walked += take;
      pos += take;
      if (walked >= chunkMeters - 1e-6) {
        out.push({ coords: current, elevations: currentElevations, color: colors[idx % colors.length] });
        idx++;
        current = [point];
        currentElevations = [elevation];
        walked = 0;
      }
    }
  }
  if (current.length > 1) out.push({ coords: current, elevations: currentElevations, color: colors[idx % colors.length] });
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
  private root = new THREE.Group();
  private refOrigin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private origin = this.refOrigin;
  private resolution = new THREE.Vector2(1, 1);
  private lines: RouteLine[] = [];
  private visible = true;
  private selectedKey: string | null = null;
  private referenceKeys = new Set<string>();
  private dimOthers = false;
  private strongDim = false;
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
  /** Полосы маршрутов на общих дорогах (relation id → индекс полосы). */
  private laneByRelation = new Map<number, number>();
  /** Смещённые по полосам линии маршрутов последнего setData (relation id → линии). */
  private shiftedLinesByRelation = new Map<number, LonLat[][]>();
  private leftHandTraffic = false;
  private lastData: OsmData | null = null;
  private lastGroups: RouteGroup[] = [];

  constructor() {
    this.scene.add(this.root);
  }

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

  /** Левостороннее движение в стране: полосы маршрутов зеркально меняют сторону. */
  setLeftHandTraffic(on: boolean): void {
    if (this.leftHandTraffic === on) return;
    this.leftHandTraffic = on;
    if (this.lastData) this.setData(this.lastData, this.lastGroups);
    else this.map?.triggerRepaint();
  }

  /** Горизонтально смещённые линии маршрута (как нарисованы в 3D) — для точного hit-test. */
  getRouteShiftedLines(relationId: number): LonLat[][] {
    return this.shiftedLinesByRelation.get(relationId) ?? [];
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

  setSelected(key: string | null, dimOthers = false, strongDim = false): void {
    this.selectedKey = key;
    this.dimOthers = dimOthers;
    this.strongDim = strongDim;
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

  private wormMaterial(color: string, width: number): LineMaterial {
    const key = color + ':' + width;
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
      material.resolution.copy(this.resolution);
      this.wormMaterials.set(key, material);
    }
    return material;
  }

  private clearWormLines(): void {
    const geometries = new Set<THREE.BufferGeometry>();
    for (const entry of this.wormLines) {
      this.root.remove(entry.line);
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
    // Простая толстая одноцветная линия: один Line2, один draw-call, без dashed-шейдера.
    const positions: number[] = [];
    for (const coord of this.draftPath) {
      const m = MercatorCoordinate.fromLngLat(coord as [number, number], WORM_ALTITUDE);
      positions.push(m.x - this.refOrigin.x, m.y - this.refOrigin.y, m.z - this.refOrigin.z);
    }
    const geometry = new LineGeometry();
    geometry.setPositions(positions);
    const material = this.wormMaterial(WORM_COLOR, WORM_SOLID_WIDTH);
    material.resolution.copy(this.resolution);
    const line = new Line2(geometry, material);
    line.renderOrder = 99;
    this.root.add(line);
    this.wormLines.push({
      key: '__draft_worm__',
      line,
      material,
      baseWidth: WORM_SOLID_WIDTH,
      baseOpacity: 0.98,
    });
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
      this.root.remove(entry.line);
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
          positions.push(m.x - this.refOrigin.x, m.y - this.refOrigin.y, m.z - this.refOrigin.z);
        }
        const addGpxLine = (color: number | string, linewidth: number, opacity: number, renderOrder: number): void => {
          const geometry = new LineGeometry();
          geometry.setPositions(positions);
          const material = new LineMaterial({
            color: typeof color === 'number' ? color : new THREE.Color(color).getHex(),
            linewidth,
            worldUnits: false,
            depthTest: true,
            depthWrite: false,
            transparent: true,
            opacity,
          });
          material.resolution.copy(this.resolution);
          const line = new Line2(geometry, material);
          line.renderOrder = renderOrder;
          line.computeLineDistances();
          this.root.add(line);
          this.gpxLines.push({
            key: '__gpx_track_' + trackIndex + '__',
            line,
            material,
            baseWidth: linewidth,
            baseOpacity: opacity,
          });
        };
        // Тёмная окантовка + яркая цветная линия поверх всех маршрутов, чтобы трек
        // читался и на светлой подложке, и на спутнике, и не сливался с маршрутами.
        addGpxLine(0x0b0f16, GPX_TRACK_CASING_WIDTH, 0.88, 103 + trackIndex * 2);
        addGpxLine(track.color, GPX_TRACK_WIDTH, GPX_TRACK_OPACITY, 104 + trackIndex * 2);
        pointTotal += coords.length;
      }
    });
    this.gpxBuiltAltitude = baseAltitude;
    this.scene.visible = this.visible;
    if (pointTotal === 0) this.map?.triggerRepaint();
    else this.map?.triggerRepaint();
  }

  setData(data: OsmData, groups: RouteGroup[]): void {
    this.lastData = data;
    this.lastGroups = groups.slice();
    // Держим локальный origin рядом с текущим городом: иначе вдали от Казани
    // float32-координаты линий теряют точность и «ломаются» зигзагами.
    let originChanged = false;
    const center = this.map?.getCenter();
    if (center) {
      const next = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
      if (Math.abs(next.x - this.refOrigin.x) > 1e-7 || Math.abs(next.y - this.refOrigin.y) > 1e-7) {
        originChanged = true;
        this.refOrigin = next;
        this.origin = next;
      }
    }
    this.clearRoutes();
    this.maxRouteAltitude = BASE_ALTITUDE;
    this.groupAltitudes.clear();
    this.shiftedLinesByRelation.clear();
    // Логика полос как в 2D: маршруты одного направления на общих дорогах
    // разводятся по горизонтальным полосам; высота у всех базовая + мосты.
    this.laneByRelation = assignRouteLanes(groups, data);
    const detailedByGroup = new Map<number, RouteLineDetailed[]>();
    // Для каждой пары way+направление собираем все маршруты, которые по нему идут:
    // так каждый отрезок получает локальный номер линии (0 — у края) и общее количество
    // линий, чтобы уместить на полотне ВСЕ маршруты, а не только первые 4.
    const usersByWayDirection = new Map<string, Set<number>>();
    for (const group of groups) {
      const lines = routeLinesDetailed(group.relation, data);
      detailedByGroup.set(group.relation.id, lines);
      for (const detailed of lines) {
        for (let i = 0; i < detailed.segmentWayIds.length; i++) {
          const wayId = detailed.segmentWayIds[i];
          const direction = detailed.segmentDirections[i] ?? 1;
          const key = wayId + ':' + direction;
          let users = usersByWayDirection.get(key);
          if (!users) { users = new Set(); usersByWayDirection.set(key, users); }
          users.add(group.relation.id);
        }
      }
    }
    const colorOf = (relationId: number): number => this.laneByRelation.get(relationId) ?? 0;
    groups.forEach((group) => {
      const altitude = BASE_ALTITUDE;
      this.groupAltitudes.set(group.key, altitude);
      const palette = group.colors && group.colors.length > 0 ? group.colors : [group.color];
      for (const detailed of detailedByGroup.get(group.relation.id) ?? []) {
        if (detailed.coords.length < 2) continue;
        // Мосты (layer>0) поднимаем, до/после моста — плавный подъём/спуск.
        // Подземные участки (layer<0) на 2D-подложке не опускаем под землю: линия
        // остаётся на базовой высоте, а транспорт над ней рисуется плоской проекцией.
        const elevated = elevateRouteLine(detailed.coords, detailed.segmentLevels);
        // Горизонтальная полоса маршрута: на широком полотне дороги линии укладываются
        // от правого края (левого при левостороннем движении) внутрь, по ширине полос
        // конкретного отрезка (ширина меняется на разных way маршрута).
        const segmentOffsets = elevated.segmentSources.map((src) => {
          const wayId = detailed.segmentWayIds[src];
          const direction = detailed.segmentDirections[src] ?? 1;
          const users = wayId !== undefined ? usersByWayDirection.get(wayId + ':' + direction) : undefined;
          let laneIndex = 0;
          let laneCount = 1;
          if (users && users.size > 0) {
            laneCount = users.size;
            const myColor = colorOf(group.relation.id);
            for (const otherId of users) {
              const otherColor = colorOf(otherId);
              if (otherColor < myColor || (otherColor === myColor && otherId < group.relation.id)) laneIndex++;
            }
          }
          return routeLaneOffsetMeters(
            detailed.segmentRoadWidthM[src] ?? 0,
            detailed.segmentLaneWidthM[src] ?? 0,
            detailed.segmentOneway[src] ?? false,
            laneIndex,
            this.leftHandTraffic,
            laneCount,
          );
        });
        const shiftedCoords = offsetLineLonLatPerSegment(elevated.coords, segmentOffsets);
        let relationLines = this.shiftedLinesByRelation.get(group.relation.id);
        if (!relationLines) {
          relationLines = [];
          this.shiftedLinesByRelation.set(group.relation.id, relationLines);
        }
        relationLines.push(shiftedCoords.map((c) => [c[0], c[1]] as LonLat));
        const chunks = palette.length > 1
          ? splitColoredLine(shiftedCoords, elevated.elevations, palette)
          : [{ coords: shiftedCoords, elevations: elevated.elevations, color: palette[0] }];
        for (const chunk of chunks) {
          if (chunk.coords.length < 2) continue;
          const positions: number[] = [];
          for (let i = 0; i < chunk.coords.length; i++) {
            const coord = chunk.coords[i];
            const m = MercatorCoordinate.fromLngLat(coord as [number, number], altitude + Math.max(0, chunk.elevations[i] ?? 0));
            positions.push(m.x - this.refOrigin.x, m.y - this.refOrigin.y, m.z - this.refOrigin.z);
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
          this.root.add(line);
          this.lines.push({ key: group.key, line, material, baseWidth, baseOpacity });
        }
      }
    });
    const gpxAltitude = this.maxRouteAltitude + STEP_ALTITUDE;
    if (originChanged || gpxAltitude !== this.gpxBuiltAltitude) this.rebuildGpxLines();
    if (originChanged && this.draftPath.length >= 2) this.rebuildWormLines();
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
        const strongOthers = dimmed && this.strongDim;
        entry.material.linewidth = selected
          ? (base >= 4 ? base * 1.625 : base * 1.6)
          : strongOthers ? Math.max(1.8, base * 0.75) : base;
        entry.material.opacity = selected ? 1 : dimmed ? (this.strongDim ? 0.04 : 0.1) : entry.baseOpacity;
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
      this.root.remove(entry.line);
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
    if (this.map) {
      const center = this.map.getCenter();
      this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    }
    this.root.position.set(
      this.refOrigin.x - this.origin.x,
      this.refOrigin.y - this.origin.y,
      this.refOrigin.z - this.origin.z,
    );
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(
      this.origin.x, this.origin.y, this.origin.z,
    );
    this.camera.projectionMatrix = projection.multiply(translation);
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
