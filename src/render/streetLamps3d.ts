import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import type { OsmData } from '../osm/types';

const ORIGIN: [number, number] = [49.105, 55.774];
const MIN_ZOOM = 15.8;

type LampColorKind = 'led' | 'sodium' | 'default';

interface LampObject {
  lon: number;
  lat: number;
  heightM: number;
  armAzimuthRad: number;
  kind: LampColorKind;
}

interface PartBucket {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  matrices: THREE.Matrix4[];
}

function parseHeight(tags: Record<string, string>, fallback: number): number {
  const raw = (tags.height ?? tags['height:m'] ?? '').trim();
  if (raw) {
    const n = parseFloat(raw.replace(',', '.').replace(/[^\d.].*$/, ''));
    if (Number.isFinite(n) && n > 0) return Math.max(2, Math.min(80, n));
  }
  return fallback;
}

function parseDirection(tags: Record<string, string>): number | undefined {
  const raw = (tags['light:direction'] ?? tags['lamp:direction'] ?? tags.direction ?? '').trim().toLowerCase();
  if (!raw) return undefined;
  const num = parseFloat(raw.replace(',', '.'));
  if (Number.isFinite(num)) return ((num % 360) + 360) % 360;
  const compass: Record<string, number> = {
    n: 0, ne: 45, e: 90, se: 135, s: 180, sw: 225, w: 270, nw: 315,
    'с': 0, 'св': 45, 'в': 90, 'юв': 135, 'ю': 180, 'юз': 225, 'з': 270, 'сз': 315,
  };
  return compass[raw];
}

function lampColorKind(tags: Record<string, string>): LampColorKind {
  const src = ((tags.lamp_type ?? '') + ' ' + (tags['light:method'] ?? '') + ' ' + (tags['light:source'] ?? '') + ' ' + (tags.lamp ?? '')).toLowerCase();
  const colour = (tags['light:colour'] ?? '').toLowerCase();
  if (src.includes('led') || colour === 'white') return 'led';
  if (src.includes('sodium') || colour === 'orange' || colour === 'yellow') return 'sodium';
  return 'default';
}

/** Собрать фонари и направить кронштейны: по тегу направления, иначе — к ближайшей дороге. */
function collectLamps(data: OsmData): LampObject[] {
  const raw: Array<{ nodeId: number; lon: number; lat: number; heightM: number; dir?: number; kind: LampColorKind }> = [];
  for (const node of data.nodes.values()) {
    if (node.tags.highway !== 'street_lamp') continue;
    const tags = node.tags;
    const mount = (tags.lamp_mount ?? tags.support ?? '').toLowerCase();
    const heightM = parseHeight(tags, mount === 'high_mast' ? 30 : 9);
    raw.push({
      nodeId: node.id, lon: node.lon, lat: node.lat, heightM,
      dir: parseDirection(tags), kind: lampColorKind(tags),
    });
  }
  if (raw.length === 0) return [];
  // Отрезки дорог в локальных метрах вокруг среднего фонаря — для направления кронштейна к дороге.
  let latSum = 0;
  for (const r of raw) latSum += r.lat;
  const lat0 = latSum / raw.length;
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  const project = (lon: number, lat: number): [number, number] => [(lon - raw[0].lon) * kx, (lat - raw[0].lat) * ky];
  const skip = new Set(['footway', 'path', 'steps', 'pedestrian', 'cycleway', 'bridleway', 'construction', 'proposed']);
  const segs: Array<[number, number, number, number]> = [];
  for (const way of data.ways.values()) {
    const hw = (way.tags.highway ?? '').trim().toLowerCase();
    if (!hw || skip.has(hw)) continue;
    let prev: [number, number] | null = null;
    for (const nid of way.nodes) {
      const node = data.nodes.get(nid);
      if (!node) continue;
      const p = project(node.lon, node.lat);
      if (prev) segs.push([prev[0], prev[1], p[0], p[1]]);
      prev = p;
    }
  }
  const nearestRoadAzimuth = (x: number, z: number): number => {
    let best = Infinity;
    let bx = 0;
    let bz = 0;
    for (const [ax, az, cx, cz] of segs) {
      const dx = cx - ax;
      const dz = cz - az;
      const l2 = dx * dx + dz * dz;
      let t = l2 > 1e-9 ? ((x - ax) * dx + (z - az) * dz) / l2 : 0;
      t = Math.max(0, Math.min(1, t));
      const px = ax + dx * t;
      const pz = az + dz * t;
      const d2 = (px - x) * (px - x) + (pz - z) * (pz - z);
      if (d2 < best) { best = d2; bx = px; bz = pz; }
    }
    if (!Number.isFinite(best) || best > 80 * 80) return 90;
    return (Math.atan2(bx - x, bz - z) * 180) / Math.PI;
  };
  return raw.map((r) => {
    const [x, z] = project(r.lon, r.lat);
    const azDeg = r.dir !== undefined ? r.dir : nearestRoadAzimuth(x, z);
    return { lon: r.lon, lat: r.lat, heightM: r.heightM, armAzimuthRad: (azDeg * Math.PI) / 180, kind: r.kind };
  });
}

/**
 * Объёмные фонари в обычном 3D-виде (раньше они были только в виде из кабины):
 * столб, кронштейн к дороге и светящаяся лампа (белая LED / тёплая натриевая).
 * Инстансинг: все фонари рисуются несколькими draw-call'ами.
 */
export class StreetLamps3DLayer implements CustomLayerInterface {
  readonly id = 'street-lamps-3d';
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
  private readonly unitSphere = new THREE.SphereGeometry(1, 8, 6);
  private readonly poleMat = new THREE.MeshLambertMaterial({ color: 0x3a4049, toneMapped: false });
  private readonly headMat = new THREE.MeshLambertMaterial({ color: 0x2c3139, toneMapped: false });
  private readonly ledMat = new THREE.MeshBasicMaterial({ color: 0xf4f8ff, toneMapped: false });
  private readonly sodiumMat = new THREE.MeshBasicMaterial({ color: 0xffc46b, toneMapped: false });
  private readonly defaultMat = new THREE.MeshBasicMaterial({ color: 0xffe7a6, toneMapped: false });

  constructor() {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x4b5565, 1.35));
    const sun = new THREE.DirectionalLight(0xffffff, 0.8);
    sun.position.set(0.35, -0.45, 1.0);
    this.scene.add(sun);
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
    this.clearInstances();
    this.root.clear();
    this.unitBox.dispose();
    this.unitCylinder.dispose();
    this.unitSphere.dispose();
    this.poleMat.dispose();
    this.headMat.dispose();
    this.ledMat.dispose();
    this.sodiumMat.dispose();
    this.defaultMat.dispose();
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
    const lamps = collectLamps(data);
    const sig = lamps.map((l) =>
      l.lon.toFixed(6) + ',' + l.lat.toFixed(6) + ':' + Math.round(l.heightM * 10) + ':'
      + Math.round(l.armAzimuthRad * 100) + ':' + l.kind,
    ).join(';');
    if (sig === this.signature) return;
    this.signature = sig;
    let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
    for (const lamp of lamps) {
      if (lamp.lon < minLon) minLon = lamp.lon;
      if (lamp.lon > maxLon) maxLon = lamp.lon;
      if (lamp.lat < minLat) minLat = lamp.lat;
      if (lamp.lat > maxLat) maxLat = lamp.lat;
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
    for (const lamp of lamps) this.addLamp(lamp);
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

  /** Та же схема, что у TrafficFurniture3DLayer: mercator-позиция * Rx(90°) * unit * Ry(yaw) * T * S. */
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

  private addLamp(lamp: LampObject): void {
    const merc = MercatorCoordinate.fromLngLat([lamp.lon, lamp.lat], 0);
    const relX = merc.x - this.refOrigin.x;
    const relY = merc.y - this.refOrigin.y;
    const unit = merc.meterInMercatorCoordinateUnits();
    const h = lamp.heightM;
    const poleTop = h * 0.94;
    const armLength = Math.max(0.5, Math.min(5.5, h * 0.18));
    const poleRadius = Math.max(0.05, Math.min(0.22, h * 0.012));
    const bulbRadius = Math.max(0.18, Math.min(0.55, h * 0.032));
    const armThick = Math.max(0.06, poleRadius * 0.6);
    const yaw = lamp.armAzimuthRad;
    // Столб
    this.addPart('pole', this.unitCylinder, this.poleMat,
      this.partMatrix(relX, relY, unit, 0, 0, poleTop / 2, 0, poleRadius, poleTop, poleRadius));
    // Кронштейн от верха столба в сторону дороги (локальная +Z после поворота на yaw).
    this.addPart('arm', this.unitBox, this.poleMat,
      this.partMatrix(relX, relY, unit, yaw, 0, poleTop, armLength / 2, armThick, armThick, armLength));
    // Плафон на конце кронштейна + светящаяся лампа снизу.
    this.addPart('head', this.unitBox, this.headMat,
      this.partMatrix(relX, relY, unit, yaw, 0, poleTop + 0.02, armLength, bulbRadius * 1.5, 0.1, bulbRadius * 2.2));
    const bulbKey = 'bulb-' + lamp.kind;
    const bulbMat = lamp.kind === 'led' ? this.ledMat : lamp.kind === 'sodium' ? this.sodiumMat : this.defaultMat;
    this.addPart(bulbKey, this.unitSphere, bulbMat,
      this.partMatrix(relX, relY, unit, yaw, 0, poleTop - 0.08, armLength, bulbRadius, bulbRadius * 0.62, bulbRadius));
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
