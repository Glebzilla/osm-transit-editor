import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { OsmData } from '../osm/types';
import { routeLines, type RouteGroup } from '../osm/geo';

const ORIGIN: [number, number] = [49.105, 55.774];
const BASE_ALTITUDE = 2.5;
const STEP_ALTITUDE = 1.2;

interface RouteLine {
  key: string;
  line: Line2;
  material: LineMaterial;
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
  private dimOthers = false;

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

  setData(data: OsmData, groups: RouteGroup[]): void {
    this.clear();
    groups.forEach((group) => {
      const altitude = BASE_ALTITUDE + group.slot * STEP_ALTITUDE;
      for (const coords of routeLines(group.relation, data)) {
        if (coords.length < 2) continue;
        const positions: number[] = [];
        for (const coord of coords) {
          const m = MercatorCoordinate.fromLngLat(coord as [number, number], altitude);
          positions.push(m.x - this.origin.x, m.y - this.origin.y, m.z - this.origin.z);
        }
        const geometry = new LineGeometry();
        geometry.setPositions(positions);
        const material = new LineMaterial({
          color: group.color,
          linewidth: 4,
          worldUnits: false,
          depthTest: true,
          depthWrite: false,
          transparent: true,
          opacity: 0.96,
        });
        material.resolution.copy(this.resolution);
        const line = new Line2(geometry, material);
        line.renderOrder = 100;
        line.computeLineDistances();
        this.scene.add(line);
        this.lines.push({ key: group.key, line, material });
      }
    });
    this.scene.visible = this.visible;
    this.applyStyle();
    this.map?.triggerRepaint();
  }

  private applyStyle(): void {
    for (const entry of this.lines) {
      const selected = entry.key === this.selectedKey;
      const dimmed = this.dimOthers && this.selectedKey !== null && !selected;
      entry.material.linewidth = selected ? 6.5 : 4;
      entry.material.opacity = selected ? 1 : dimmed ? 0.18 : 0.9;
      entry.material.transparent = true;
    }
  }

  private resize = (): void => {
    const canvas = this.map?.getCanvas();
    if (!canvas) return;
    this.resolution.set(canvas.clientWidth || canvas.width, canvas.clientHeight || canvas.height);
    for (const entry of this.lines) entry.material.resolution.copy(this.resolution);
    this.map?.triggerRepaint();
  };

  private clear(): void {
    for (const entry of this.lines) {
      this.scene.remove(entry.line);
      entry.line.geometry.dispose();
      entry.material.dispose();
    }
    this.lines = [];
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
