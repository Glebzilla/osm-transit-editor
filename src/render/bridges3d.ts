import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { LonLat } from '../osm/types';
import { distanceMeters } from '../osm/types';
import { offsetLineLonLat } from '../osm/geo';

const ORIGIN: [number, number] = [49.105, 55.774];

export type ElevatedKind = 'road' | 'pedestrian' | 'rail';

/** Объёмный «этаж» линейного объекта (дорога, пешеходный путь, рельсы) на мосту/эстакаде. */
export interface ElevatedBridgeLine {
  id: string;
  kind: ElevatedKind;
  /** Координаты линии с учётом рампов (подъём/спуск). */
  coords: LonLat[];
  /** Высота над землёй, м (длина = coords.length). */
  elevations: number[];
  /** Ширина полотна, px (для линий без реальной ширины). */
  widthPx: number;
  color: string;
  casingColor: string;
  casingWidthPx: number;
  casingOpacity?: number;
  opacity?: number;
  /** Для сервисных дорог — минимальный зум, как у 2D-слоя. */
  minzoom?: number;
  /** Реальная ширина полотна дороги (м) — если задана, мост рисуется лентой-дорогой. */
  widthM?: number;
  centerMarking?: 'none' | 'single' | 'double';
  centerOffsetM?: number;
  dashedOffsetsM?: number[];
  edgeLine?: boolean;
  markingColor?: string;
}

interface BridgeEntry {
  kind: ElevatedKind;
  minzoom?: number;
  objects: THREE.Object3D[];
  dispose: () => void;
}

/**
 * Мосты и эстакады дорог/рельсов в 3D: линии подняты на высоту своего OSM layer
 * (level 1 — 6 м, level 2 — 9.5 м и т. д.) с плавными рампами. Рисуются в three.js
 * поверх подложки; полотно пишет глубину, поэтому поезд/маршрут под дорогой
 * (эстакадой более высокого уровня) корректно перекрывается дорогой.
 */
export class Bridges3DLayer implements CustomLayerInterface {
  readonly id = 'bridges-3d';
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
  private entries: BridgeEntry[] = [];
  private lineMaterials: LineMaterial[] = [];
  private signature: string | null = null;
  private groupVisible: Record<ElevatedKind, boolean> = { road: true, pedestrian: false, rail: true };
  private visible = true;

  constructor() {
    this.scene.add(this.root);
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    this.resize();
    map.on('resize', this.resize);
    map.on('zoom', this.applyVisibility);
    map.on('moveend', this.applyVisibility);
    this.applyVisibility();
  }

  onRemove(): void {
    this.map?.off('resize', this.resize);
    this.map?.off('zoom', this.applyVisibility);
    this.map?.off('moveend', this.applyVisibility);
    this.clear();
    this.renderer?.dispose();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.scene.visible = visible;
    this.map?.triggerRepaint();
  }

  /** Видимость по чипам слоёв: 'roads' — дороги и рельсы, 'foot' — пешеходные пути. */
  setGroupVisible(group: string, on: boolean): void {
    if (group === 'roads') {
      this.groupVisible.road = on;
      this.groupVisible.rail = on;
    } else if (group === 'foot') {
      this.groupVisible.pedestrian = on;
    } else {
      return;
    }
    this.applyVisibility();
  }

  private applyVisibility = (): void => {
    const zoom = this.map?.getZoom() ?? 20;
    let changed = false;
    for (const entry of this.entries) {
      const on = this.visible && this.groupVisible[entry.kind] && (!entry.minzoom || zoom >= entry.minzoom);
      for (const obj of entry.objects) {
        if (obj.visible !== on) { obj.visible = on; changed = true; }
      }
    }
    if (changed) this.map?.triggerRepaint();
  };

  setData(lines: ElevatedBridgeLine[]): void {
    const signature = lines
      .map((line) => [
        line.id, line.kind, line.coords.length, line.elevations.length,
        line.widthPx.toFixed(2), line.casingWidthPx.toFixed(2), line.color, line.casingColor,
        line.minzoom ?? '', line.opacity ?? '', line.casingOpacity ?? '',
        line.widthM ?? '', line.centerMarking ?? '', line.centerOffsetM ?? '', (line.dashedOffsetsM ?? []).join(','),
        line.edgeLine ? 1 : 0, line.markingColor ?? '',
        line.coords.length > 0 ? line.coords[0][0].toFixed(6) + ',' + line.coords[0][1].toFixed(6) : '',
        line.coords.length > 0 ? line.coords[line.coords.length - 1][0].toFixed(6) + ',' + line.coords[line.coords.length - 1][1].toFixed(6) : '',
      ].join('~'))
      .join('|');
    if (signature === this.signature) return;
    this.signature = signature;
    // Локальный origin выбираем в центре загруженных мостов/эстакад, чтобы
    // float32-геометрия не теряла точность в других городах (не только в Казани).
    let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
    for (const line of lines) {
      for (const c of line.coords) {
        if (c[0] < minLon) minLon = c[0];
        if (c[0] > maxLon) maxLon = c[0];
        if (c[1] < minLat) minLat = c[1];
        if (c[1] > maxLat) maxLat = c[1];
      }
    }
    if (Number.isFinite(minLon) && Number.isFinite(minLat)) {
      this.refOrigin = MercatorCoordinate.fromLngLat([(minLon + maxLon) / 2, (minLat + maxLat) / 2], 0);
    } else if (this.map) {
      const center = this.map.getCenter();
      this.refOrigin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    }
    this.origin = this.refOrigin;
    this.clear();

    // Дороги на мостах — полноценные ленты реальной ширины с разметкой;
    // пешеходные пути/рельсы и линии без ширины — как раньше, Line2.
    const lineLines = lines.filter((line) => !(line.kind === 'road' && (line.widthM ?? 0) > 0));
    let deckIndex = 0;
    for (const line of lines) {
      if (line.kind === 'road' && (line.widthM ?? 0) > 0) this.addRoadDeck(line, deckIndex++);
    }

    interface Group {
      kind: ElevatedKind;
      minzoom?: number;
      positions: number[];
      style: ElevatedBridgeLine;
    }
    const groups = new Map<string, Group>();
    for (const line of lineLines) {
      if (line.coords.length < 2) continue;
      const styleKey = [
        line.kind, line.color, line.widthPx.toFixed(2),
        line.casingColor, line.casingWidthPx.toFixed(2), line.opacity ?? '', line.casingOpacity ?? '', line.minzoom ?? '',
      ].join('|');
      let group = groups.get(styleKey);
      if (!group) {
        group = { kind: line.kind, minzoom: line.minzoom, positions: [], style: line };
        groups.set(styleKey, group);
      }
      let prevX = 0; let prevY = 0; let prevZ = 0;
      for (let i = 0; i < line.coords.length; i++) {
        const coord = line.coords[i];
        const m = MercatorCoordinate.fromLngLat(coord as [number, number], line.elevations[i] ?? 0);
        const x = m.x - this.refOrigin.x;
        const y = m.y - this.refOrigin.y;
        const z = m.z - this.refOrigin.z;
        if (i > 0) group.positions.push(prevX, prevY, prevZ, x, y, z);
        prevX = x; prevY = y; prevZ = z;
      }
    }
    for (const group of groups.values()) {
      if (group.positions.length < 6) continue;
      const style = group.style;
      const casingMat = new LineMaterial({
        color: style.casingColor,
        linewidth: Math.max(1, style.casingWidthPx),
        worldUnits: false,
        depthTest: true,
        depthWrite: false,
        transparent: true,
        opacity: style.casingOpacity ?? 0.85,
      });
      casingMat.resolution.copy(this.resolution);
      const casingGeo = new LineSegmentsGeometry();
      casingGeo.setPositions(group.positions);
      const casing = new Line2(casingGeo as never, casingMat);
      casing.frustumCulled = false;
      casing.renderOrder = 86;
      this.root.add(casing);
      const objects: THREE.Object3D[] = [casing];
      this.lineMaterials.push(casingMat);

      let deck: Line2 | null = null;
      let deckMat: LineMaterial | null = null;
      if (style.widthPx > 0) {
        deckMat = new LineMaterial({
          color: style.color,
          linewidth: style.widthPx,
          worldUnits: false,
          depthTest: true,
          depthWrite: true,
          transparent: true,
          opacity: style.opacity ?? 0.95,
        });
        deckMat.resolution.copy(this.resolution);
        const deckGeo = new LineSegmentsGeometry();
        deckGeo.setPositions(group.positions);
        deck = new Line2(deckGeo as never, deckMat);
        deck.frustumCulled = false;
        deck.renderOrder = 87;
        this.root.add(deck);
        objects.push(deck);
        this.lineMaterials.push(deckMat);
      }
      this.entries.push({
        kind: group.kind,
        minzoom: group.minzoom,
        objects,
        dispose: () => {
          casing.geometry.dispose();
          casingMat.dispose();
          if (deck) deck.geometry.dispose();
          deckMat?.dispose();
        },
      });
    }
    this.scene.visible = this.visible;
    this.applyVisibility();
    this.map?.triggerRepaint();
  }

  /** Точка в локальных Mercator-координатах слоя с учётом высоты (м). */
  private merc(coord: LonLat, altitude: number): [number, number, number] {
    const m = MercatorCoordinate.fromLngLat(coord as [number, number], altitude);
    return [m.x - this.refOrigin.x, m.y - this.refOrigin.y, m.z - this.refOrigin.z];
  }

  /** Лента постоянной ширины (м) вдоль линии на высотах elevations + yOffset. */
  private ribbonGeometry(coords: LonLat[], elevations: number[], widthM: number, centerOffsetM = 0, yOffset = 0): THREE.BufferGeometry {
    const half = Math.max(0.2, widthM / 2);
    const left = centerOffsetM !== 0 ? offsetLineLonLat(coords, centerOffsetM + half) : offsetLineLonLat(coords, half);
    const right = centerOffsetM !== 0 ? offsetLineLonLat(coords, centerOffsetM - half) : offsetLineLonLat(coords, -half);
    const positions: number[] = [];
    for (let i = 0; i < coords.length - 1; i++) {
      const altA = (elevations[i] ?? 0) + yOffset;
      const altB = (elevations[i + 1] ?? 0) + yOffset;
      const lA = this.merc(left[i], altA);
      const rA = this.merc(right[i], altA);
      const lB = this.merc(left[i + 1], altB);
      const rB = this.merc(right[i + 1], altB);
      positions.push(...lA, ...rA, ...lB, ...rA, ...rB, ...lB);
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.computeBoundingSphere();
    return geom;
  }

  /** Полноценная дорога на мосту: тёмное/топо полотно реальной ширины + разметка. */
  private addRoadDeck(line: ElevatedBridgeLine, deckIndex = 0): void {
    const widthM = line.widthM ?? 0;
    if (widthM <= 0 || line.coords.length < 2) return;
    const objects: THREE.Object3D[] = [];
    const materials: THREE.Material[] = [];
    const geometries: THREE.BufferGeometry[] = [];
    const addMesh = (geom: THREE.BufferGeometry, mat: THREE.Material, renderOrder: number): void => {
      const mesh = new THREE.Mesh(geom, mat);
      mesh.frustumCulled = false;
      mesh.renderOrder = renderOrder;
      this.root.add(mesh);
      objects.push(mesh);
      geometries.push(geom);
      materials.push(mat);
    };
    // Одно полотно без отдельного тёмного «бортика»: у изгибов и перекрытий
    // две копии полотна больше не проникают друг в друга разными цветами.
    const deckMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(line.color), side: THREE.DoubleSide, toneMapped: false,
      transparent: false, opacity: 1, depthWrite: true,
      polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -(3 + (deckIndex % 64)),
    });
    addMesh(this.ribbonGeometry(line.coords, line.elevations, widthM, 0, 0), deckMat, 85);

    // Разметка поверх полотна (чуть выше на 6 см + polygonOffset, чтобы не спорить с полотном).
    const markColor = line.markingColor ?? '#ededed';
    const solidPositions: number[] = [];
    const dashedPositions: number[] = [];
    const pushLineSegments = (target: number[], offsetM: number, dashed: boolean): void => {
      const shifted = Math.abs(offsetM) > 0.01 ? offsetLineLonLat(line.coords, offsetM) : line.coords;
      if (dashed) {
        const dash = 3.0;
        const gap = 3.0;
        let carried = 0;
        let drawing = true;
        for (let i = 0; i < shifted.length - 1; i++) {
          const a = shifted[i];
          const b = shifted[i + 1];
          const segLen = distanceMeters(a, b);
          if (segLen < 1e-4) continue;
          const altA = (line.elevations[i] ?? 0) + 0.06;
          const altB = (line.elevations[i + 1] ?? 0) + 0.06;
          let pos = 0;
          while (pos < segLen - 1e-6) {
            const phase = drawing ? dash : gap;
            const left = Math.max(0, phase - carried);
            const take = Math.min(left, segLen - pos);
            if (drawing && take > 1e-4) {
              const t0 = pos / segLen;
              const t1 = (pos + take) / segLen;
              const c0: LonLat = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
              const c1: LonLat = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
              const alt0 = altA + (altB - altA) * t0;
              const alt1 = altA + (altB - altA) * t1;
              target.push(...this.merc(c0, alt0), ...this.merc(c1, alt1));
            }
            pos += take;
            carried += take;
            if (carried >= phase - 1e-6) { carried = 0; drawing = !drawing; }
          }
        }
      } else {
        for (let i = 0; i < shifted.length - 1; i++) {
          target.push(
            ...this.merc(shifted[i], (line.elevations[i] ?? 0) + 0.06),
            ...this.merc(shifted[i + 1], (line.elevations[i + 1] ?? 0) + 0.06),
          );
        }
      }
    };
    if (line.edgeLine) {
      const edge = Math.max(0.15, widthM / 2 - 0.22);
      pushLineSegments(solidPositions, edge, false);
      pushLineSegments(solidPositions, -edge, false);
    }
    if (line.centerMarking === 'double') {
      const c = line.centerOffsetM ?? 0;
      pushLineSegments(solidPositions, c + 0.18, false);
      pushLineSegments(solidPositions, c - 0.18, false);
    } else if (line.centerMarking === 'single') {
      pushLineSegments(solidPositions, line.centerOffsetM ?? 0, false);
    }
    for (const off of line.dashedOffsetsM ?? []) pushLineSegments(dashedPositions, off, true);
    const addMarkingLine = (positions: number[], opacity: number): void => {
      if (positions.length < 6) return;
      const geom = new LineSegmentsGeometry();
      geom.setPositions(positions);
      const mat = new LineMaterial({
        color: markColor, linewidth: 1.5, worldUnits: false,
        depthTest: true, depthWrite: false, transparent: false, opacity: 1,
      });
      // Маркировка рисуется поверх полотна; лёгкий сдвиг к камере, чтобы не спорить с ним.
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -2;
      mat.polygonOffsetUnits = -4;
      mat.resolution.copy(this.resolution);
      const lineObj = new Line2(geom as never, mat);
      lineObj.frustumCulled = false;
      lineObj.renderOrder = 88;
      this.root.add(lineObj);
      objects.push(lineObj);
      geometries.push(geom);
      materials.push(mat);
      this.lineMaterials.push(mat);
    };
    addMarkingLine(solidPositions, 0.92);
    addMarkingLine(dashedPositions, 0.88);

    this.entries.push({
      kind: line.kind,
      minzoom: line.minzoom,
      objects,
      dispose: () => {
        for (const geom of geometries) geom.dispose();
        for (const mat of materials) mat.dispose();
      },
    });
  }

  private resize = (): void => {
    const canvas = this.map?.getCanvas();
    if (!canvas) return;
    this.resolution.set(canvas.clientWidth || canvas.width, canvas.clientHeight || canvas.height);
    for (const mat of this.lineMaterials) mat.resolution.copy(this.resolution);
    this.map?.triggerRepaint();
  };

  private clear(): void {
    for (const entry of this.entries) {
      for (const obj of entry.objects) this.root.remove(obj);
      entry.dispose();
    }
    this.entries = [];
    this.lineMaterials = [];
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
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    this.camera.projectionMatrix = projection.multiply(translation);
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
