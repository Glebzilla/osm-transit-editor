import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import type { OsmData } from '../osm/types';
import { collectTrafficFurniture, type TrafficFurnitureObject } from './signals3d';

const ORIGIN: [number, number] = [49.105, 55.774];
const MIN_ZOOM = 16.4;

interface PartBucket {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  matrices: THREE.Matrix4[];
}

function signTexture(kind: 'stop' | 'give'): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 128, 128);
    if (kind === 'stop') {
      const oct = (r: number): void => {
        ctx.beginPath();
        for (let i = 0; i < 8; i++) {
          const a = Math.PI / 8 + (i * Math.PI) / 4;
          const x = 64 + Math.cos(a) * r;
          const y = 64 + Math.sin(a) * r;
          if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.closePath();
      };
      oct(62);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      oct(55);
      ctx.fillStyle = '#c9202c';
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 38px Arial, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('STOP', 64, 67);
    } else {
      ctx.beginPath();
      ctx.moveTo(6, 18);
      ctx.lineTo(122, 18);
      ctx.lineTo(64, 116);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 16;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#c9202c';
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 3D-объекты дорожной инфраструктуры: светофоры, STOP, «Уступите дорогу» и
 * железнодорожные светофоры в тех же точках, где в 2D стоят их плоские иконки.
 * Инстансинг по частям: столбы/корпуса/линзы/таблички рисуются несколькими draw-call'ами.
 */
export class TrafficFurniture3DLayer implements CustomLayerInterface {
  readonly id = 'traffic-furniture-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private root = new THREE.Group();
  private renderer?: THREE.WebGLRenderer;
  private refOrigin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private origin = this.refOrigin;
  private visible = true;
  private signature = '';
  private buckets = new Map<string, PartBucket>();
  private instanced: THREE.InstancedMesh[] = [];

  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly unitCylinder = new THREE.CylinderGeometry(1, 1, 1, 8);
  private readonly unitSphere = new THREE.SphereGeometry(1, 10, 8);
  private readonly unitPlane = new THREE.PlaneGeometry(1, 1);
  private readonly poleMat = new THREE.MeshLambertMaterial({ color: 0x4f5661, toneMapped: false });
  private readonly darkMat = new THREE.MeshLambertMaterial({ color: 0x23272e, toneMapped: false });
  private readonly lensRedMat = new THREE.MeshBasicMaterial({ color: 0xff3b30, toneMapped: false });
  private readonly lensAmberMat = new THREE.MeshBasicMaterial({ color: 0xffb020, toneMapped: false });
  private readonly lensGreenMat = new THREE.MeshBasicMaterial({ color: 0x30d158, toneMapped: false });
  private readonly stopMat: THREE.MeshBasicMaterial;
  private readonly giveMat: THREE.MeshBasicMaterial;

  constructor() {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x4b5565, 1.35));
    const sun = new THREE.DirectionalLight(0xffffff, 0.85);
    sun.position.set(0.35, -0.45, 1.0);
    this.scene.add(sun);
    this.scene.add(this.root);
    const stopTex = signTexture('stop');
    const giveTex = signTexture('give');
    this.stopMat = new THREE.MeshBasicMaterial({
      map: stopTex, transparent: true, alphaTest: 0.35, side: THREE.DoubleSide, toneMapped: false, depthWrite: false,
    });
    this.giveMat = new THREE.MeshBasicMaterial({
      map: giveTex, transparent: true, alphaTest: 0.35, side: THREE.DoubleSide, toneMapped: false, depthWrite: false,
    });
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    map.on('resize', this.resize);
  }

  onRemove(): void {
    this.map?.off('resize', this.resize);
    this.clearInstances();
    this.root.clear();
    this.unitBox.dispose();
    this.unitCylinder.dispose();
    this.unitSphere.dispose();
    this.unitPlane.dispose();
    this.poleMat.dispose();
    this.darkMat.dispose();
    this.lensRedMat.dispose();
    this.lensAmberMat.dispose();
    this.lensGreenMat.dispose();
    this.stopMat.map?.dispose();
    this.stopMat.dispose();
    this.giveMat.map?.dispose();
    this.giveMat.dispose();
    this.renderer?.dispose();
  }

  private resize = (): void => {
    this.map?.triggerRepaint();
  };

  setVisible(on: boolean): void {
    if (this.visible === on) return;
    this.visible = on;
    this.map?.triggerRepaint();
  }

  setData(data: OsmData): void {
    const objects = collectTrafficFurniture(data);
    const sig = objects.map((o) =>
      o.kind + '@' + o.lon.toFixed(6) + ',' + o.lat.toFixed(6)
      + (o.tx !== undefined && o.tz !== undefined ? ':' + Math.round(o.tx * 100) + ',' + Math.round(o.tz * 100) : '')
      + (o.doubleSided ? 'D' : ''),
    ).join(';');
    if (sig === this.signature) return;
    this.signature = sig;
    let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
    for (const object of objects) {
      if (object.lon < minLon) minLon = object.lon;
      if (object.lon > maxLon) maxLon = object.lon;
      if (object.lat < minLat) minLat = object.lat;
      if (object.lat > maxLat) maxLat = object.lat;
    }
    if (Number.isFinite(minLon) && Number.isFinite(minLat)) {
      this.refOrigin = MercatorCoordinate.fromLngLat([(minLon + maxLon) / 2, (minLat + maxLat) / 2], 0);
    } else if (this.map) {
      const center = this.map.getCenter();
      this.refOrigin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    }
    this.origin = this.refOrigin;
    this.clearInstances();
    this.buckets.clear();
    for (const object of objects) this.addFixture(object);
    this.flushInstances();
    this.map?.triggerRepaint();
  }

  private clearInstances(): void {
    for (const mesh of this.instanced) {
      this.root.remove(mesh);
      mesh.dispose();
    }
    this.instanced = [];
  }

  private addPart(key: string, geometry: THREE.BufferGeometry, material: THREE.Material, matrix: THREE.Matrix4): void {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { geometry, material, matrices: [] };
      this.buckets.set(key, bucket);
    }
    bucket.matrices.push(matrix);
  }

  private flushInstances(): void {
    for (const bucket of this.buckets.values()) {
      if (bucket.matrices.length === 0) continue;
      const mesh = new THREE.InstancedMesh(bucket.geometry, bucket.material, bucket.matrices.length);
      for (let i = 0; i < bucket.matrices.length; i++) mesh.setMatrixAt(i, bucket.matrices[i]);
      mesh.instanceMatrix.needsUpdate = true;
      mesh.frustumCulled = false;
      this.instanced.push(mesh);
      this.root.add(mesh);
    }
  }

  /** Матрица: mercator-позиция * Rx(90°) * unit * Ry(yaw) * T(posMeters) * S(dimsMeters). */
  private partMatrix(
    relX: number, relY: number, unit: number, yaw: number,
    px: number, py: number, pz: number,
    sx: number, sy: number, sz: number,
  ): THREE.Matrix4 {
    return new THREE.Matrix4()
      .makeTranslation(relX, relY, 0)
      .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2))
      .multiply(new THREE.Matrix4().makeScale(unit, unit, unit))
      .multiply(new THREE.Matrix4().makeRotationY(yaw))
      .multiply(new THREE.Matrix4().makeTranslation(px, py, pz))
      .multiply(new THREE.Matrix4().makeScale(sx, sy, sz));
  }

  private addFixture(object: TrafficFurnitureObject): void {
    const merc = MercatorCoordinate.fromLngLat([object.lon, object.lat], 0);
    const relX = merc.x - this.refOrigin.x;
    const relY = merc.y - this.refOrigin.y;
    const unit = merc.meterInMercatorCoordinateUnits();
    const hasDir = object.tx !== undefined && object.tz !== undefined;
    // Плоскость знака (нормаль +Z в локальных координатах = север до поворота) должна смотреть
    // навстречу потоку, который едет вдоль (tx,tz).
    const baseYaw = hasDir ? Math.atan2(-object.tx!, -object.tz!) : 0;
    const yaws = object.doubleSided || !hasDir ? [baseYaw, baseYaw + Math.PI] : [baseYaw];

    // Столб и основание — один раз на точку.
    const poleHeight = object.kind === 'light' ? 3.25
      : object.kind === 'ped' ? 2.8
        : object.kind === 'rail' ? 2.45 : 2.65;
    const poleYaw = baseYaw;
    this.addPart('pole', this.unitCylinder, this.poleMat,
      this.partMatrix(relX, relY, unit, poleYaw, 0, poleHeight / 2, 0, 0.07, poleHeight, 0.07));
    this.addPart('base', this.unitBox, this.darkMat,
      this.partMatrix(relX, relY, unit, poleYaw, 0, 0.04, 0, 0.28, 0.08, 0.28));

    const addBox = (key: string, mat: THREE.Material, yaw: number, x: number, y: number, z: number, sx: number, sy: number, sz: number): void => {
      this.addPart(key, this.unitBox, mat, this.partMatrix(relX, relY, unit, yaw, x, y, z, sx, sy, sz));
    };
    const addLens = (key: string, mat: THREE.Material, yaw: number, x: number, y: number, z: number, r: number): void => {
      this.addPart(key, this.unitSphere, mat, this.partMatrix(relX, relY, unit, yaw, x, y, z, r, r, r * 0.55));
    };
    const addPlate = (key: string, mat: THREE.Material, yaw: number, y: number, size: number): void => {
      this.addPart(key, this.unitPlane, mat, this.partMatrix(relX, relY, unit, yaw, 0, y, 0.055, size, size, 1));
    };

    for (const yaw of yaws) {
      if (object.kind === 'light') {
        addBox('housing', this.darkMat, yaw, 0, 2.82, 0.17, 0.36, 1.02, 0.24);
        addLens('lens-red', this.lensRedMat, yaw, 0, 3.13, 0.3, 0.095);
        addLens('lens-amber', this.lensAmberMat, yaw, 0, 2.82, 0.3, 0.095);
        addLens('lens-green', this.lensGreenMat, yaw, 0, 2.51, 0.3, 0.095);
        addBox('visor', this.darkMat, yaw, 0, 3.24, 0.36, 0.3, 0.035, 0.18);
        addBox('visor', this.darkMat, yaw, 0, 2.93, 0.36, 0.3, 0.035, 0.18);
        addBox('visor', this.darkMat, yaw, 0, 2.62, 0.36, 0.3, 0.035, 0.18);
      } else if (object.kind === 'ped') {
        addBox('ped-housing', this.darkMat, yaw, 0, 2.46, 0.15, 0.3, 0.66, 0.2);
        addLens('lens-red', this.lensRedMat, yaw, 0, 2.61, 0.26, 0.085);
        addLens('lens-green', this.lensGreenMat, yaw, 0, 2.31, 0.26, 0.085);
      } else if (object.kind === 'rail') {
        addBox('rail-housing', this.darkMat, yaw, 0, 2.12, 0.14, 0.24, 0.64, 0.2);
        addLens('lens-red', this.lensRedMat, yaw, 0, 2.26, 0.25, 0.075);
        addLens('lens-green', this.lensGreenMat, yaw, 0, 1.98, 0.25, 0.075);
      } else if (object.kind === 'stop') {
        addPlate('plate-stop', this.stopMat, yaw, 2.36, 0.78);
      } else {
        addPlate('plate-give', this.giveMat, yaw, 2.36, 0.82);
      }
    }
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible || !this.map || this.instanced.length === 0) return;
    if (this.map.getZoom() < MIN_ZOOM) return;
    const center = this.map.getCenter();
    this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    this.root.position.set(this.refOrigin.x - this.origin.x, this.refOrigin.y - this.origin.y, 0);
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
