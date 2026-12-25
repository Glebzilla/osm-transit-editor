import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import type { OsmData, OsmWay } from '../osm/types';
import { computeHeights } from '../vendor/simple3d/heights';
import { buildTriangles, type LocalPolygon } from '../vendor/simple3d/building-geometry';

const NAMED_COLORS: Record<string, string> = {
  white: '#f1efe9', black: '#2b2b2e', gray: '#9a9a9a', grey: '#9a9a9a',
  silver: '#c8c8c8', red: '#a94d3e', darkred: '#7d3a30', brown: '#8a6a55',
  beige: '#d8cfbf', yellow: '#dfc96d', gold: '#d4b24a', green: '#6d8c69',
  darkgreen: '#4f6b52', blue: '#6b86a8', lightblue: '#a9c2d8', orange: '#cf8a4b',
  pink: '#d3a3a8', violet: '#9b83b3', purple: '#7f5b8f', cream: '#e8dfc8',
  maroon: '#6e3b3b', tan: '#cdb89a', terracotta: '#b86c4d',
};

function parseColor(raw: string | undefined): number | null {
  if (!raw) return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  if (NAMED_COLORS[s]) s = NAMED_COLORS[s];
  if (/^#[0-9a-f]{6}$/.test(s)) return parseInt(s.slice(1), 16);
  if (/^#[0-9a-f]{3}$/.test(s)) return parseInt(s[1] + s[1] + s[2] + s[2] + s[3] + s[3], 16);
  return null;
}

const WALL_PALETTE = [0xd9d2c5, 0xcfc6b8, 0xe3ddd2, 0xc9b8a6, 0xd6d0d8, 0xb9c1c9, 0xd8c3a5, 0xc4b5a5];
const ROOF_PALETTE = [0x8b6b58, 0x7a6558, 0x6f6f74, 0x8a5a4a, 0x847d76, 0x5f6b72, 0x7c6a5a];

function hashId(id: number): number {
  let h = (id ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

interface BuildingRecord { way: OsmWay; coords: Array<[number, number]>; }

/** Каркасные 3D-здания из контуров OSM (генератор геометрии — simple3d, ISC). Видны в режиме «За рулём». */
export class Buildings3DLayer implements CustomLayerInterface {
  readonly id = 'buildings-3d-real';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private root = new THREE.Group();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat([49.105, 55.774], 0);
  private refOrigin = MercatorCoordinate.fromLngLat([49.105, 55.774], 0);
  private unit = 1;
  private visible = false;
  private pendingData: OsmData | null = null;
  private lastSignature = '';
  private mesh: THREE.Mesh | null = null;

  constructor() {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    const hemi = new THREE.HemisphereLight(0xffffff, 0x6b7280, 1.55);
    this.scene.add(hemi);
    const sun = new THREE.DirectionalLight(0xfff3df, 1.25);
    sun.position.set(0.45, -0.55, 1.0);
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
    this.disposeMesh();
    this.root.clear();
    this.renderer?.dispose();
  }

  private resize = (): void => { this.map?.triggerRepaint(); };

  setVisible(on: boolean): void {
    if (this.visible === on) return;
    this.visible = on;
    if (on && this.pendingData) this.rebuildIfNeeded(this.pendingData);
    this.map?.triggerRepaint();
  }

  setData(data: OsmData): void {
    this.pendingData = data;
    if (this.visible) this.rebuildIfNeeded(data);
  }

  private signatureOf(data: OsmData): string {
    let sig = data.ways.size + ':' + data.nodes.size;
    let acc = 0;
    for (const way of data.ways.values()) {
      if (!way.tags.building && !way.tags['building:part']) continue;
      acc = (Math.imul(acc, 31) + way.id + way.version * 131 + way.nodes.length * 7) | 0;
    }
    return sig + ':' + acc;
  }

  private disposeMesh(): void {
    if (!this.mesh) return;
    this.root.remove(this.root.children[0]);
    this.mesh.geometry.dispose();
    const mat = this.mesh.material;
    if (Array.isArray(mat)) for (const m of mat) m.dispose(); else mat.dispose();
    this.mesh = null;
  }

  private rebuildIfNeeded(data: OsmData): void {
    const sig = this.signatureOf(data);
    if (sig === this.lastSignature) return;
    this.lastSignature = sig;
    this.rebuild(data);
  }

  private rebuild(data: OsmData): void {
    this.disposeMesh();
    const records: BuildingRecord[] = [];
    let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
    for (const way of data.ways.values()) {
      const tags = way.tags;
      if (!tags.building && !tags['building:part']) continue;
      if ((tags.building ?? '').toLowerCase() === 'no') continue;
      if (tags.building === 'roof' && !tags['building:part']) continue;
      const ids = way.nodes;
      if (ids.length < 4 || ids[0] !== ids[ids.length - 1]) continue;
      const coords: Array<[number, number]> = [];
      for (let i = 0; i < ids.length - 1; i++) {
        const node = data.nodes.get(ids[i]);
        if (!node) { coords.length = 0; break; }
        coords.push([node.lon, node.lat]);
        if (node.lon < minLon) minLon = node.lon;
        if (node.lon > maxLon) maxLon = node.lon;
        if (node.lat < minLat) minLat = node.lat;
        if (node.lat > maxLat) maxLat = node.lat;
      }
      if (coords.length >= 3) records.push({ way, coords });
    }
    if (records.length === 0) {
      this.map?.triggerRepaint();
      return;
    }
    const refLon = (minLon + maxLon) / 2;
    const refLat = (minLat + maxLat) / 2;
    this.refOrigin = MercatorCoordinate.fromLngLat([refLon, refLat], 0);
    this.unit = this.refOrigin.meterInMercatorCoordinateUnits();
    const positions: number[] = [];
    const colors: number[] = [];
    const pushColor = (hex: number, count: number): void => {
      const c = new THREE.Color(hex);
      for (let i = 0; i < count; i++) colors.push(c.r, c.g, c.b);
    };
    for (const rec of records) {
      const { way, coords } = rec;
      const local: Array<[number, number]> = [];
      let signed = 0;
      for (const [lon, lat] of coords) {
        const m = MercatorCoordinate.fromLngLat([lon, lat], 0);
        local.push([(m.x - this.refOrigin.x) / this.unit, -(m.y - this.refOrigin.y) / this.unit]);
      }
      for (let i = 0; i < local.length; i++) {
        const a = local[i], b = local[(i + 1) % local.length];
        signed += a[0] * b[1] - b[0] * a[1];
      }
      if (signed < 0) local.reverse();
      const poly: LocalPolygon = { outer: local, inners: [] };
      const tags = way.tags;
      const h = computeHeights(tags);
      if (h.top - h.min < 0.5) continue;
      let tri;
      try { tri = buildTriangles([poly], h, tags); } catch { continue; }
      const hash = hashId(way.id);
      const wall = parseColor(tags['building:colour'] ?? tags.colour) ?? WALL_PALETTE[hash % WALL_PALETTE.length];
      const roof = parseColor(tags['roof:colour']) ?? (tags['roof:colour'] ? wall : ROOF_PALETTE[(hash >>> 4) % ROOF_PALETTE.length]);
      const append = (arr: number[], hex: number): void => {
        const verts = Math.floor(arr.length / 3);
        if (verts === 0) return;
        for (let i = 0; i < arr.length; i += 3) {
          // Геометрия: x — восток, y — север, z — высота. В локальных осях модели (x, up, north).
          positions.push(arr[i], arr[i + 2], arr[i + 1]);
        }
        pushColor(hex, verts);
      };
      append(tri.walls, wall);
      append(tri.roof, roof);
    }
    if (positions.length === 0) {
      this.map?.triggerRepaint();
      return;
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geom.computeVertexNormals();
    const material = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geom, material);
    mesh.frustumCulled = false;
    const model = new THREE.Group();
    model.rotation.x = Math.PI / 2;
    model.scale.setScalar(this.unit);
    model.add(mesh);
    this.root.add(model);
    this.mesh = mesh;
    this.map?.triggerRepaint();
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible || !this.map || !this.mesh) return;
    const center = this.map.getCenter();
    this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    // Клиппинг по близкой плоскости: далёкие здания не нужны, но камера кабины у земли — near мал.
    this.root.position.set(
      this.refOrigin.x - this.origin.x,
      this.refOrigin.y - this.origin.y,
      0,
    );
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
