import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';

export interface StopDomePoint {
  lon: number;
  lat: number;
  /** Цвет фигуры (0xRRGGBB). */
  color: number;
  /** dome — полусфера (по умолчанию), cone — конус-указатель (для ориентира). */
  shape?: 'dome' | 'cone';
  /** Радиус основания, м. */
  radius?: number;
  /** Высота конуса, м (для dome не используется). */
  height?: number;
  opacity?: number;
}

interface ConeModelEntry {
  model: THREE.Group;
  unit: number;
  radius: number;
  height: number;
}

interface DomeEntry {
  outer: THREE.Group;
  model: THREE.Group;
  mesh: THREE.Mesh;
  isCone: boolean;
  merc: MercatorCoordinate;
  radius: number;
  height: number;
  unit: number;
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
  private coneGeometry = new THREE.ConeGeometry(1, 1, 20, 1, false);
  private coneModels: ConeModelEntry[] = [];
  private entries: DomeEntry[] = [];
  private mats = new Map<string, THREE.Material>();
  /** В виде «За рулём» полусферы-подсветки сжимаются до реального размера (~0.35 м). */
  private driverRealScale = false;
  private visible = true;

  constructor() {
    // Основание конуса на земле (y=0), вершина сверху (y=1).
    this.coneGeometry.translate(0, 0.5, 0);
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
    this.entries = [];
    this.geometry.dispose();
    this.coneGeometry.dispose();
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

  setVisible(on: boolean): void {
    if (this.visible === on) return;
    this.visible = on;
    this.map?.triggerRepaint();
  }

  /** Реальный масштаб маркеров остановок для вида из кабины. */
  setDriverRealScale(on: boolean): void {
    if (this.driverRealScale === on) return;
    this.driverRealScale = on;
    this.applyScales();
    this.map?.triggerRepaint();
  }

  private scaleFor(entry: { isCone: boolean }): number {
    if (!this.driverRealScale) return 1;
    return entry.isCone ? 0.25 : 0.09;
  }

  private applyScales(): void {
    for (const entry of this.entries) {
      const factor = this.scaleFor(entry);
      if (entry.isCone) {
        entry.model.scale.set(entry.unit * entry.radius * factor, entry.unit * entry.height * factor, entry.unit * entry.radius * factor);
      } else {
        entry.model.scale.setScalar(entry.unit * entry.radius * factor);
      }
    }
  }

  setPoints(points: StopDomePoint[]): void {
    // Переиспользуем меши по индексу: при выборе остановок/платформ и обновлении
    // черновика не пересоздаём сотни групп/мешей (и не мигаем reference-конусами).
    while (this.entries.length > points.length) {
      const extra = this.entries.pop();
      if (extra) this.root.remove(extra.outer);
    }
    if (points.length === 0) this.root.clear();
    this.coneModels = [];
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      const merc = MercatorCoordinate.fromLngLat([point.lon, point.lat], 0);
      const unit = merc.meterInMercatorCoordinateUnits();
      const isCone = point.shape === 'cone';
      let entry = this.entries[i];
      if (!entry || entry.isCone !== isCone) {
        if (entry) this.root.remove(entry.outer);
        const outer = new THREE.Group();
        const model = new THREE.Group();
        const mesh = new THREE.Mesh(isCone ? this.coneGeometry : this.geometry);
        model.add(mesh);
        outer.add(model);
        this.root.add(outer);
        entry = { outer, model, mesh, isCone, merc, radius: 0, height: 0, unit };
        this.entries[i] = entry;
      }
      entry.merc = merc;
      entry.unit = unit;
      entry.radius = points[i].radius ?? DEFAULT_RADIUS_M;
      entry.height = points[i].height ?? 8;
      entry.outer.position.set(merc.x - this.origin.x, merc.y - this.origin.y, 0.12 * unit);
      // Локальная фигура поднята по +Y; поворачиваем, чтобы +Y стал высотой (Z) в Mercator.
      entry.model.rotation.x = Math.PI / 2;
      const radius = point.radius ?? DEFAULT_RADIUS_M;
      const height = point.height ?? 8;
      const mat = this.material(point.color, point.opacity ?? (isCone ? 0.34 : 0.4));
      entry.mesh.material = mat;
      const factor = this.scaleFor(entry);
      if (isCone) {
        entry.model.scale.set(unit * radius * factor, unit * height * factor, unit * radius * factor);
        this.coneModels.push({ model: entry.model, unit, radius, height });
      } else {
        entry.model.scale.setScalar(unit * radius * factor);
      }
    }
    this.map?.triggerRepaint();
  }

  private resize = (): void => {
    this.map?.triggerRepaint();
  };

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.visible || !this.renderer || !this.map || this.root.children.length === 0) return;
    // Локальный origin в центре вида — меньше ошибка float32 для мелких полусфер.
    const center = this.map.getCenter();
    this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    for (const entry of this.entries) {
      const zMerc = 0.12 * entry.merc.meterInMercatorCoordinateUnits();
      entry.outer.position.set(entry.merc.x - this.origin.x, entry.merc.y - this.origin.y, zMerc);
    }
    // Конусы-ориентиры держим заметными на любом зуме (на обзорном масштабе они крупнее в метрах).
    const zoom = this.map.getZoom();
    const coneFactor = Math.max(0.8, Math.min(16, Math.pow(2, 16 - zoom)));
    const driverConeFactor = this.driverRealScale ? 0.25 : 1;
    for (const entry of this.coneModels) {
      entry.model.scale.set(
        entry.unit * entry.radius * coneFactor * driverConeFactor,
        entry.unit * entry.height * coneFactor * driverConeFactor,
        entry.unit * entry.radius * coneFactor * driverConeFactor,
      );
    }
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
