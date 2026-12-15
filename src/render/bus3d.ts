import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';

const ORIGIN: [number, number] = [49.105, 55.774];

/** Тип транспорта: от него зависят «рога», токоприёмник и надпись. */
export type VehicleKind = 'bus' | 'trolleybus' | 'tram' | 'rail' | 'ebus';

function rod(a: THREE.Vector3, b: THREE.Vector3, radius: number, material: THREE.Material): THREE.Mesh {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(0.01, dir.length());
  const geometry = new THREE.CylinderGeometry(radius, radius, len, 6);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
  return mesh;
}

function labelTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 160;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 640, 160);
    // тёмная плашка с жёлтой рамкой
    const r = 34;
    ctx.beginPath();
    ctx.moveTo(20 + r, 15);
    ctx.lineTo(620 - r, 15);
    ctx.quadraticCurveTo(620, 15, 620, 15 + r);
    ctx.lineTo(620, 145 - r);
    ctx.quadraticCurveTo(620, 145, 620 - r, 145);
    ctx.lineTo(20 + r, 145);
    ctx.quadraticCurveTo(20, 145, 20, 145 - r);
    ctx.lineTo(20, 15 + r);
    ctx.quadraticCurveTo(20, 15, 20 + r, 15);
    ctx.closePath();
    ctx.fillStyle = 'rgba(16, 20, 28, 0.92)';
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = '#ffd166';
    ctx.stroke();
    ctx.font = 'bold 62px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffe08a';
    ctx.fillText('это электробус', 320, 84);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Объёмные детали поверх жёлтого автобуса: рога троллейбуса, токоприёмник трамвая,
 * табличка «это электробус» над электробусом. Рисуются в three.js, как маршруты.
 */
export class BusExtrasLayer implements CustomLayerInterface {
  readonly id = 'bus-extras-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private root = new THREE.Group();
  private body = new THREE.Group();
  private holder = new THREE.Group();
  private trolley = new THREE.Group();
  private tram = new THREE.Group();
  private label: THREE.Mesh;
  private labelTex: THREE.CanvasTexture;
  private labelUnit = 1;
  /** Цветные шарики-фонари спереди (если у маршрута есть теги цветов). */
  private ballRims: THREE.Mesh[] = [];
  private ballOrbs: THREE.Mesh[] = [];

  constructor() {
    // Локально: X — восток, Y — вверх, Z — вперёд (север при heading=0).
    this.body.rotation.x = Math.PI / 2;
    this.root.add(this.body);
    this.body.add(this.holder);
    this.holder.add(this.trolley, this.tram);
    this.scene.add(this.root);

    const dark = new THREE.MeshBasicMaterial({ color: 0x242932 });
    const metal = new THREE.MeshBasicMaterial({ color: 0x4d5563 });
    const shoe = new THREE.MeshBasicMaterial({ color: 0x11141a });

    // Троллейбус: два «рога» сзади на крыше, наклонены назад-вверх, с башмаками.
    for (const side of [-1, 1]) {
      const x = side * 0.55;
      const base = new THREE.Vector3(x, 3.02, -2.4);
      const tip = new THREE.Vector3(x, 5.85, -5.4);
      this.trolley.add(rod(base, tip, 0.065, dark));
      const shoeDir = new THREE.Vector3(0, 0, 0.32);
      this.trolley.add(rod(tip.clone().sub(shoeDir), tip.clone().add(shoeDir), 0.1, shoe));
      // подкос у основания
      this.trolley.add(rod(new THREE.Vector3(x, 3.02, -1.4), new THREE.Vector3(x, 4.05, -3.5), 0.04, metal));
    }

    // Трамвай: токоприёмник-«бабочка» на крыше с контактной штангой поперёк.
    // Развёрнут назад: основание ближе к передней части крыши, бугель уходит к задней.
    for (const side of [-1, 1]) {
      const x = side * 0.42;
      this.tram.add(rod(new THREE.Vector3(x, 3.04, 0.9), new THREE.Vector3(x, 4.35, -0.15), 0.055, metal));
      this.tram.add(rod(new THREE.Vector3(x, 4.35, -0.15), new THREE.Vector3(x, 5.3, -1.05), 0.055, metal));
    }
    this.tram.add(rod(new THREE.Vector3(-0.62, 3.05, 0.9), new THREE.Vector3(0.62, 3.05, 0.9), 0.07, dark));
    this.tram.add(rod(new THREE.Vector3(-1.02, 5.32, -1.05), new THREE.Vector3(1.02, 5.32, -1.05), 0.09, dark));
    this.tram.add(rod(new THREE.Vector3(-1.02, 5.32, -1.05), new THREE.Vector3(-0.9, 5.05, -1.32), 0.07, shoe));
    this.tram.add(rod(new THREE.Vector3(1.02, 5.32, -1.05), new THREE.Vector3(0.9, 5.05, -1.32), 0.07, shoe));

    this.trolley.visible = false;
    this.tram.visible = false;

    // Два цветных шарика спереди (как у моделек в режиме «Транспорт»).
    const ballGeo = new THREE.SphereGeometry(1, 14, 10);
    const rimMat = new THREE.MeshBasicMaterial({ color: 0x0d1014 });
    for (let i = 0; i < 2; i++) {
      const rim = new THREE.Mesh(ballGeo, rimMat);
      rim.scale.setScalar(0.62);
      rim.position.set(0, 2.25, 6.42);
      const orb = new THREE.Mesh(ballGeo, new THREE.MeshBasicMaterial({ color: 0xffffff }));
      orb.scale.setScalar(0.5);
      orb.position.set(0, 2.25, 6.55);
      rim.visible = false;
      orb.visible = false;
      this.holder.add(rim, orb);
      this.ballRims.push(rim);
      this.ballOrbs.push(orb);
    }

    // Табличка «это электробус» — билборд над крышей.
    this.labelTex = labelTexture();
    const labelMat = new THREE.MeshBasicMaterial({
      map: this.labelTex,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    });
    this.label = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), labelMat);
    this.label.renderOrder = 200;
    this.label.frustumCulled = false;
    this.label.visible = false;
    this.scene.add(this.label);
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
  }

  onRemove(): void {
    this.renderer?.dispose();
    this.labelTex.dispose();
    (this.label.geometry as THREE.BufferGeometry).dispose();
  }

  /** Показать детали для транспорта в точке; null — убрать. */
  setBus(
    lon: number | null,
    lat: number | null,
    heading: number,
    vehicle: VehicleKind | null = null,
    colors: string[] = [],
  ): void {
    if (lon === null || lat === null || vehicle === null) {
      this.root.visible = false;
      this.label.visible = false;
      this.map?.triggerRepaint();
      return;
    }
    const m = MercatorCoordinate.fromLngLat([lon, lat], 0);
    const unit = m.meterInMercatorCoordinateUnits();
    this.root.visible = vehicle === 'trolleybus' || vehicle === 'tram' || vehicle === 'rail';
    this.trolley.visible = vehicle === 'trolleybus';
    this.tram.visible = vehicle === 'tram' || vehicle === 'rail';
    this.root.position.set(m.x - this.origin.x, m.y - this.origin.y, 0);
    this.root.scale.setScalar(unit);
    this.holder.rotation.y = heading * Math.PI / 180;

    this.label.visible = vehicle === 'ebus';
    if (this.label.visible) {
      const p = MercatorCoordinate.fromLngLat([lon, lat], 5.2);
      this.label.position.set(p.x - this.origin.x, p.y - this.origin.y, p.z - this.origin.z);
      this.labelUnit = unit;
      const w = 10.5 * unit;
      const h = w * (160 / 640);
      this.label.scale.set(w, h, 1);
    }
    // Шарики-фонари: только если у маршрута есть цветовые теги (colour / colour:route_bulb).
    // Два фонаря обязательны: один цвет в теге — оба фонаря этого цвета.
    const rawPalette = (colors ?? []).slice(0, 2);
    const palette = rawPalette.length === 1 ? [rawPalette[0], rawPalette[0]] : rawPalette;
    // Порядок цветов — слева направо при взгляде в лицо: слева для наблюдателя
    // это локальный +X (машина смотрит на север, наблюдатель — на юг).
    const xs = [0.62, -0.62];
    for (let i = 0; i < 2; i++) {
      const show = i < palette.length;
      this.ballRims[i].visible = show;
      this.ballOrbs[i].visible = show;
      if (!show) continue;
      const x = xs[i];
      this.ballRims[i].position.x = x;
      this.ballOrbs[i].position.x = x;
      (this.ballOrbs[i].material as THREE.MeshBasicMaterial).color.set(palette[i]);
    }
    this.root.visible = vehicle === 'trolleybus' || vehicle === 'tram' || vehicle === 'rail' || palette.length > 0;
    this.map?.triggerRepaint();
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer) return;
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    const vp = projection.multiply(translation);
    this.camera.projectionMatrix.copy(vp);
    if (this.label.visible) {
      // билборд к камере по строкам матрицы проекции (как у фигурок в xmas3d)
      const e = vp.elements;
      const row0 = new THREE.Vector3(e[0], e[4], e[8]);
      const row1 = new THREE.Vector3(e[1], e[5], e[9]);
      const row3 = new THREE.Vector3(e[3], e[7], e[11]);
      const forward = row3.clone().normalize();
      const right = row0.clone().addScaledVector(forward, -row0.dot(forward)).normalize();
      const up = row1.clone()
        .addScaledVector(forward, -row1.dot(forward))
        .addScaledVector(right, -row1.dot(right))
        .normalize();
      const back = new THREE.Vector3().crossVectors(right, up);
      const facing = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, up, back));
      this.label.quaternion.copy(facing);
    }
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
