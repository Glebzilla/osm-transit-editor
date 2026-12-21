import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { LonLat } from '../osm/types';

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
  /** Ширина полотна, px (как у 2D-линии). */
  widthPx: number;
  color: string;
  casingColor: string;
  casingWidthPx: number;
  casingOpacity?: number;
  opacity?: number;
  /** Для сервисных дорог — минимальный зум, как у 2D-слоя. */
  minzoom?: number;
}

interface BridgeEntry {
  kind: ElevatedKind;
  casing: Line2;
  casingMat: LineMaterial;
  deck: Line2 | null;
  deckMat: LineMaterial | null;
  minzoom?: number;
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
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private resolution = new THREE.Vector2(1, 1);
  private entries: BridgeEntry[] = [];
  private signature: string | null = null;
  private groupVisible: Record<ElevatedKind, boolean> = { road: true, pedestrian: false, rail: true };
  private visible = true;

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
      if (entry.casing.visible !== on) { entry.casing.visible = on; changed = true; }
      if (entry.deck && entry.deck.visible !== on) { entry.deck.visible = on; changed = true; }
    }
    if (changed) this.map?.triggerRepaint();
  };

  setData(lines: ElevatedBridgeLine[]): void {
    const signature = lines
      .map((line) => [
        line.id, line.kind, line.coords.length, line.elevations.length,
        line.widthPx.toFixed(2), line.casingWidthPx.toFixed(2), line.color, line.casingColor,
        line.minzoom ?? '', line.opacity ?? '', line.casingOpacity ?? '',
        line.coords.length > 0 ? line.coords[0][0].toFixed(6) + ',' + line.coords[0][1].toFixed(6) : '',
        line.coords.length > 0 ? line.coords[line.coords.length - 1][0].toFixed(6) + ',' + line.coords[line.coords.length - 1][1].toFixed(6) : '',
      ].join('~'))
      .join('|');
    if (signature === this.signature) return;
    this.signature = signature;
    this.clear();

    // Объединяем линии с одинаковым стилем в одну геометрию (LineSegmentsGeometry):
    // на карте бывает сотни мостов, а draw-call'ов — единицы.
    interface Group {
      kind: ElevatedKind;
      minzoom?: number;
      positions: number[];
      style: ElevatedBridgeLine;
    }
    const groups = new Map<string, Group>();
    for (const line of lines) {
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
        const x = m.x - this.origin.x;
        const y = m.y - this.origin.y;
        const z = m.z - this.origin.z;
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
      this.scene.add(casing);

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
        this.scene.add(deck);
      }
      this.entries.push({ kind: group.kind, casing, casingMat, deck, deckMat, minzoom: group.minzoom });
    }
    this.scene.visible = this.visible;
    this.applyVisibility();
    this.map?.triggerRepaint();
  }

  private resize = (): void => {
    const canvas = this.map?.getCanvas();
    if (!canvas) return;
    this.resolution.set(canvas.clientWidth || canvas.width, canvas.clientHeight || canvas.height);
    for (const entry of this.entries) {
      entry.casingMat.resolution.copy(this.resolution);
      entry.deckMat?.resolution.copy(this.resolution);
    }
    this.map?.triggerRepaint();
  };

  private clear(): void {
    for (const entry of this.entries) {
      this.scene.remove(entry.casing);
      entry.casing.geometry.dispose();
      entry.casingMat.dispose();
      if (entry.deck) {
        this.scene.remove(entry.deck);
        entry.deck.geometry.dispose();
      }
      entry.deckMat?.dispose();
    }
    this.entries = [];
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible) return;
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    this.camera.projectionMatrix = projection.multiply(translation);
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
