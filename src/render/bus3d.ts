import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';

const ORIGIN: [number, number] = [49.105, 55.774];

/** Простая коробка автобуса, привязанная к координате и курсу. */
export class Bus3DLayer implements CustomLayerInterface {
  readonly id = 'bus-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private meter = this.origin.meterInMercatorCoordinateUnits();
  private mesh?: THREE.Mesh;
  private visible = false;

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;

    const width = 2.5 * this.meter;
    const length = 12 * this.meter;
    const height = 3 * this.meter;
    const geometry = new THREE.BoxGeometry(width, length, height);
    const material = new THREE.MeshLambertMaterial({ color: 0xf2c14b });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.z = height / 2;
    mesh.renderOrder = 200;
    this.mesh = mesh;
    this.scene.add(mesh);

    const light = new THREE.DirectionalLight(0xffffff, 1.2);
    light.position.set(0, 0, 1);
    this.scene.add(light);
    this.scene.add(new THREE.AmbientLight(0xffffff, 0.8));
    this.scene.visible = false;
  }

  onRemove(): void {
    this.renderer?.dispose();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.scene.visible = visible;
    this.map?.triggerRepaint();
  }

  setPose(lon: number, lat: number, heading: number): void {
    if (!this.mesh) return;
    const c = MercatorCoordinate.fromLngLat([lon, lat], 0);
    this.mesh.position.x = c.x - this.origin.x;
    this.mesh.position.y = c.y - this.origin.y;
    this.mesh.rotation.z = -heading * Math.PI / 180;
    this.scene.visible = this.visible;
    this.map?.triggerRepaint();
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
