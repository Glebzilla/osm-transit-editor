import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';

export interface StopDomePoint {
  lon: number;
  lat: number;
  /** Цвет полусферы (0xRRGGBB). */
  color: number;
  /** Радиус полусферы на земле, м. */
  radius?: number;
  opacity?: number;
}

const ORIGIN: [number, number] = [49.105, 55.774];
const DEFAULT_RADIUS_M = 5;

/** Полупрозрачные 3D-полусферы на месте выбранных остановок/платформ. */
export class StopDomes3DLayer implements CustomLayerInterface {
  readonly id = 'stop-domes-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private root = new THREE.Group();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private geometry = new THREE.SphereGeometry(1, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2);
  private mats = new Map<string, THREE.Material>();

  constructor() {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    this.scene.add(this.root);
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    map.on('resize', this.resize);
  }

  onRemove(): void {
    this.map?.off('resize', this.resize);
    this.root.clear();
    this.geometry.dispose();
    for (const mat of this.mats.values()) mat.dispose();
    this.mats.clear();
    this.renderer?.dispose();
  }

  private material(color: number, opacity: number): THREE.Material {
    const key = color + ':' + opacity;
    let mat = this.mats.get(key);
    if (!mat) {
      mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      this.mats.set(key, mat);
    }
    return mat;
  }

  setPoints(points: StopDomePoint[]): void {
    this.root.clear();
    for (const point of points) {
      const merc = MercatorCoordinate.fromLngLat([point.lon, point.lat], 0);
      const unit = merc.meterInMercatorCoordinateUnits();
      const outer = new THREE.Group();
      outer.position.set(merc.x - this.origin.x, merc.y - this.origin.y, 0.12 * unit);
      const model = new THREE.Group();
      // Локальная полусфера поднята по +Y; поворачиваем, чтобы +Y стал высотой (Z) в Mercator.
      model.rotation.x = Math.PI / 2;
      model.scale.setScalar(unit * (point.radius ?? DEFAULT_RADIUS_M));
      model.add(new THREE.Mesh(this.geometry, this.material(point.color, point.opacity ?? 0.4)));
      outer.add(model);
      this.root.add(outer);
    }
    this.map?.triggerRepaint();
  }

  private resize = (): void => {
    this.map?.triggerRepaint();
  };

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.map || this.root.children.length === 0) return;
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    const viewProjection = projection.multiply(translation);
    this.camera.projectionMatrix.copy(viewProjection);
    this.camera.projectionMatrixInverse.copy(viewProjection).invert();
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
