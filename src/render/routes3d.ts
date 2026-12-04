import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { OsmData, OsmRelation } from '../osm/types';
import { routeInfo, routeLines } from '../osm/geo';

const ORIGIN: [number, number] = [49.105, 55.774];
const BASE_ALTITUDE = 2.5;
const STEP_ALTITUDE = 1.2;

interface RouteLine {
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

  setData(data: OsmData, relations: OsmRelation[]): void {
    this.clear();
    relations.forEach((relation, index) => {
      const info = routeInfo(relation, index);
      const altitude = BASE_ALTITUDE + index * STEP_ALTITUDE;
      for (const coords of routeLines(relation, data)) {
        if (coords.length < 2) continue;
        const positions: number[] = [];
        for (const coord of coords) {
          const m = MercatorCoordinate.fromLngLat(coord as [number, number], altitude);
          positions.push(m.x - this.origin.x, m.y - this.origin.y, m.z - this.origin.z);
        }
        const geometry = new LineGeometry();
        geometry.setPositions(positions);
        const material = new LineMaterial({
          color: info.color,
          linewidth: 2.5,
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
        this.lines.push({ line, material });
      }
    });
    this.scene.visible = this.visible;
    this.map?.triggerRepaint();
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
