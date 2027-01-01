import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { distanceMeters, wayCoords, type LonLat, type OsmData, type OsmWay } from '../osm/types';
import { DRIVABLE_ROAD_HIGHWAY_CLASSES, roadProfileForWay } from '../roadStyle';
import { offsetLineLonLat } from '../osm/geo';
import { buildRoadMarkings } from '../laneMarkings';
import { computeRoadEndAdjustments, roadRenderCoords } from '../roadEndSmoothing';
import { computeHeights } from '../vendor/simple3d/heights';
import { buildTriangles, type LocalPolygon } from '../vendor/simple3d/building-geometry';
import { buildFlatSymbolData, createFlatSymbolImages, type FlatIcon } from './flatSymbols';
import { CURRENT_SEASON, type Season } from '../season';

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

// Ледяные оттенки для 3D-домов в виде из кабины: светлые голубовато-белые стены и более синие крыши.
const WALL_PALETTE = [0xcfefff, 0xbfe7ff, 0xd9f4ff, 0xaedcff, 0xe6f9ff, 0xb6e2fa];
const ROOF_PALETTE = [0x8fd0ee, 0x7cc4e6, 0x9bd8f2, 0x6fb9df, 0xaee2f5];

function hashId(id: number): number {
  let h = (id ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

interface BuildingShape { outer: LonLat[]; inners: LonLat[][]; }
interface BuildingRecord { id: number; tags: Record<string, string>; shapes: BuildingShape[]; }

/** Склеить набор линейных членов мультиполигона в замкнутые кольца. */
function stitchClosedRings(chains: LonLat[][]): LonLat[][] {
  const pending = chains.filter((c) => c.length >= 2).map((c) => c.map((pt) => [pt[0], pt[1]] as LonLat));
  const rings: LonLat[][] = [];
  while (pending.length > 0) {
    const ring = pending.shift()!;
    for (let guard = 0; guard < 2000; guard++) {
      const last = ring[ring.length - 1];
      const first = ring[0];
      if (last[0] === first[0] && last[1] === first[1]) break;
      const idx = pending.findIndex((c) => {
        const a = c[0];
        const b = c[c.length - 1];
        return (a[0] === last[0] && a[1] === last[1]) || (b[0] === last[0] && b[1] === last[1]);
      });
      if (idx < 0) break;
      const next = pending.splice(idx, 1)[0];
      if (next[0][0] !== last[0] || next[0][1] !== last[1]) next.reverse();
      for (let i = 1; i < next.length; i++) ring.push(next[i]);
    }
    if (ring.length >= 4) rings.push(ring);
  }
  return rings;
}
function pointInRing(lon: number, lat: number, ring: LonLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function ringCenter(ring: LonLat[]): LonLat | null {
  let lon = 0; let lat = 0; let n = 0;
  for (const pt of ring) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    lon += pt[0]; lat += pt[1]; n++;
  }
  return n > 0 ? [lon / n, lat / n] : null;
}

function pushGeomColor(colors: number[], hex: number, count: number): void {
  const c = new THREE.Color(hex);
  for (let i = 0; i < count; i++) colors.push(c.r, c.g, c.b);
}

/** Призма (цилиндр) между точками a и b в локальных координатах (восток, высота, север). */
function addGeomPrism(pos: number[], colors: number[], a: [number, number, number], b: [number, number, number], radius: number, sides: number, hex: number): void {
  const dir = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  const len = dir.length();
  if (len < 1e-4) return;
  dir.multiplyScalar(1 / len);
  const helperVec = Math.abs(dir.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const u = new THREE.Vector3().crossVectors(dir, helperVec).normalize();
  const v = new THREE.Vector3().crossVectors(dir, u).normalize();
  const ring = (t: number): Array<[number, number, number]> => {
    const cx = a[0] + (b[0] - a[0]) * t;
    const cy = a[1] + (b[1] - a[1]) * t;
    const cz = a[2] + (b[2] - a[2]) * t;
    const pts: Array<[number, number, number]> = [];
    for (let i = 0; i < sides; i++) {
      const ang = (i / sides) * Math.PI * 2;
      const ca = Math.cos(ang) * radius;
      const sa = Math.sin(ang) * radius;
      pts.push([cx + u.x * ca + v.x * sa, cy + u.y * ca + v.y * sa, cz + u.z * ca + v.z * sa]);
    }
    return pts;
  };
  const r0 = ring(0);
  const r1 = ring(1);
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    const p = r0[i], q = r0[j], s = r1[j], w = r1[i];
    pos.push(...p, ...q, ...s, ...p, ...s, ...w);
    pushGeomColor(colors, hex, 6);
  }
}

/** Октаэдр-лампочка. */
function addGeomOcta(pos: number[], colors: number[], cx: number, cy: number, cz: number, r: number, hex: number): void {
  const px: [number, number, number] = [cx + r, cy, cz];
  const nx: [number, number, number] = [cx - r, cy, cz];
  const py: [number, number, number] = [cx, cy + r, cz];
  const ny: [number, number, number] = [cx, cy - r, cz];
  const pz: [number, number, number] = [cx, cy, cz + r];
  const nz: [number, number, number] = [cx, cy, cz - r];
  const tris: Array<[[number, number, number], [number, number, number], [number, number, number]]> = [
    [px, py, pz], [pz, py, nx], [nx, py, nz], [nz, py, px],
    [pz, ny, px], [nx, ny, pz], [nz, ny, nx], [px, ny, nz],
  ];
  for (const [a, b, c] of tris) {
    pos.push(...a, ...b, ...c);
    pushGeomColor(colors, hex, 3);
  }
}

/**
 * 3D-окружение для вида «За рулём»: дома (геометрия simple3d, ISC) и плоские
 * объекты OSM (деревья, кусты, фонари, столбы, вышки) как вертикальные
 * перекрёстные билборды в ОДНОМ THREE-сцене с общим z-буфером.
 * Благодаря этому фонарь перед домом виден, а фонарь за домом — скрыт домом.
 */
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
  private roadMesh: THREE.Mesh | null = null;
  /** Видимость окружения (дома/деревья/фонари). Полотно дорог в кабине остаётся видимым даже при выключенных 3D-объектах. */
  private environmentVisible = true;
  private flatMeshes: THREE.Mesh[] = [];
  private iconTextures = new Map<string, THREE.CanvasTexture>();
  private iconSeason: Season | null = null;
  private iconInfos: Map<string, FlatIcon> | null = null;
  /** 'driver' — полное окружение кабины (дома + билборды/фонари); 'houses' — только дома для обычного 3D. */
  private mode: 'driver' | 'houses' = 'driver';
  /** Облегчённый режим (авто-качество при слежении): без деревьев/фонарей-билбордов и building:part. */
  private lite = false;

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
    this.disposeContent();
    for (const tex of this.iconTextures.values()) tex.dispose();
    this.iconTextures.clear();
    this.root.clear();
    this.renderer?.dispose();
  }

  private resize = (): void => { this.map?.triggerRepaint(); };

  /** Режим слоя: в кабине — дома + плоские объекты, в обычном 3D — только объёмные дома. */
  setMode(mode: 'driver' | 'houses'): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.lastSignature = '';
    if (this.visible && this.pendingData) this.rebuildIfNeeded(this.pendingData);
    this.map?.triggerRepaint();
  }

  /** Показать/скрыть дома и плоские объекты, не затрагивая дорожное полотно в виде «За рулём». */
  setEnvironmentVisible(on: boolean): void {
    if (this.environmentVisible === on) return;
    this.environmentVisible = on;
    this.applyEnvironmentVisibility();
    this.map?.triggerRepaint();
  }

  private applyEnvironmentVisibility(): void {
    if (this.mesh) this.mesh.visible = this.environmentVisible;
    for (const m of this.flatMeshes) m.visible = this.environmentVisible;
  }

  /** Включить/выключить облегчённую геометрию для повышения FPS (авто-качество слежения). */
  setLite(on: boolean): void {
    if (this.lite === on) return;
    this.lite = on;
    this.lastSignature = '';
    if (this.visible && this.pendingData) this.rebuildIfNeeded(this.pendingData);
    this.map?.triggerRepaint();
  }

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
    return sig + ':' + acc + ':' + CURRENT_SEASON + ':' + this.mode + ':' + (this.lite ? 'lite' : 'full');
  }

  private disposeContent(): void {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    for (const child of [...this.root.children]) this.root.remove(child);
    if (this.mesh) {
      geometries.add(this.mesh.geometry);
      const mat = this.mesh.material;
      if (Array.isArray(mat)) for (const m of mat) materials.add(m); else materials.add(mat);
      this.mesh = null;
    }
    if (this.roadMesh) {
      geometries.add(this.roadMesh.geometry);
      const mat = this.roadMesh.material;
      if (Array.isArray(mat)) for (const m of mat) materials.add(m); else materials.add(mat);
      this.roadMesh = null;
    }
    for (const m of this.flatMeshes) {
      geometries.add(m.geometry);
      const mat = m.material;
      if (Array.isArray(mat)) for (const x of mat) materials.add(x); else materials.add(mat);
    }
    this.flatMeshes = [];
    for (const g of geometries) g.dispose();
    for (const m of materials) m.dispose();
  }

  private rebuildIfNeeded(data: OsmData): void {
    const sig = this.signatureOf(data);
    if (sig === this.lastSignature) return;
    this.lastSignature = sig;
    this.rebuild(data);
  }

  private iconInfoMap(season: Season): Map<string, FlatIcon> {
    if (this.iconInfos && this.iconSeason === season) return this.iconInfos;
    this.iconSeason = season;
    const map = new Map<string, FlatIcon>();
    for (const icon of createFlatSymbolImages(season)) map.set(icon.id, icon);
    this.iconInfos = map;
    for (const tex of this.iconTextures.values()) tex.dispose();
    this.iconTextures.clear();
    return map;
  }

  private iconTexture(icon: FlatIcon): THREE.CanvasTexture {
    let tex = this.iconTextures.get(icon.id);
    if (tex) return tex;
    tex = new THREE.CanvasTexture(icon.canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    this.iconTextures.set(icon.id, tex);
    return tex;
  }

  private rebuild(data: OsmData): void {
    this.disposeContent();
    const records: BuildingRecord[] = [];
    let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
    const track = (coords: LonLat[]): void => {
      for (const [lon, lat] of coords) {
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    };
    for (const way of data.ways.values()) {
      const tags = way.tags;
      if (!tags.building && !tags['building:part']) continue;
      if ((tags.building ?? '').toLowerCase() === 'no') continue;
      if (tags.building === 'roof' && !tags['building:part']) continue;
      const ids = way.nodes;
      if (ids.length < 4 || ids[0] !== ids[ids.length - 1]) continue;
      const coords = wayCoords(way, data);
      if (coords.length >= 3) {
        track(coords);
        records.push({ id: way.id, tags, shapes: [{ outer: coords, inners: [] }] });
      }
    }
    // Здания-мультиполигоны: контур задан отношением type=multipolygon + building=*/building:part=*.
    for (const rel of data.relations.values()) {
      const tags = rel.tags;
      if (tags.type !== 'multipolygon') continue;
      if (!tags.building && !tags['building:part']) continue;
      if ((tags.building ?? '').toLowerCase() === 'no') continue;
      if (tags.building === 'roof' && !tags['building:part']) continue;
      const outers: LonLat[][] = [];
      const inners: LonLat[][] = [];
      for (const member of rel.members) {
        if (member.type !== 'way' || member.role === 'subarea') continue;
        const way = data.ways.get(member.ref);
        if (!way) continue;
        const coords = wayCoords(way, data);
        if (coords.length < 2) continue;
        if (member.role === 'inner') inners.push(coords);
        else outers.push(coords);
      }
      const outerRings = stitchClosedRings(outers);
      if (outerRings.length === 0) continue;
      const innerRings = stitchClosedRings(inners);
      const shapes: BuildingShape[] = [];
      for (const outer of outerRings) {
        const holes = innerRings.filter((inner) => {
          const c = ringCenter(inner);
          return !!c && pointInRing(c[0], c[1], outer);
        });
        track(outer);
        for (const hole of holes) track(hole);
        shapes.push({ outer, inners: holes });
      }
      records.push({ id: rel.id, tags, shapes });
    }
    // building:part внутри контура: если части покрывают большую часть здания, общий
    // контур не рисуем (иначе двойные стены/призрачный объём). Если же части есть только
    // у крыла/пристройки (меньше половины площади), общий контур нужен — иначе основная
    // часть здания без building:part просто исчезает.
    const ringAreaM2 = (ring: LonLat[]): number => {
      if (ring.length < 4) return 0;
      let s = 0;
      let latSum = 0;
      for (let i = 0; i < ring.length - 1; i++) {
        s += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
        latSum += ring[i][1];
      }
      const lat = latSum / Math.max(1, ring.length - 1);
      const kx = 111320 * Math.max(0.05, Math.cos(lat * Math.PI / 180));
      const ky = 110540;
      return Math.abs(s / 2) * kx * ky;
    };
    const partShapes: Array<{ pt: LonLat; area: number }> = [];
    for (const rec of records) {
      if (!rec.tags['building:part']) continue;
      for (const shape of rec.shapes) {
        const center = ringCenter(shape.outer);
        partShapes.push({ pt: center ?? shape.outer[0], area: ringAreaM2(shape.outer) });
      }
    }
    if (partShapes.length > 0) {
      const filteredRecords = records.filter((rec) => {
        if (rec.tags['building:part']) return true;
        let baseArea = 0;
        let coveredArea = 0;
        for (const shape of rec.shapes) {
          baseArea += ringAreaM2(shape.outer);
          for (const part of partShapes) {
            if (pointInRing(part.pt[0], part.pt[1], shape.outer)) coveredArea += part.area;
          }
        }
        // Части покрывают большую часть контура — это разбивка всего здания на части.
        return baseArea > 0 && coveredArea < baseArea * 0.5;
      });
      records.length = 0;
      records.push(...filteredRecords);
    }

    const season = CURRENT_SEASON;
    // В обычном 3D-режиме берём только дома: деревья/фонари там рисуют свои слои.
    const flatFeatures = this.mode === 'driver' && !this.lite
      ? (() => {
          const flatData = buildFlatSymbolData(data, season, { denseForest: true });
          return [...flatData.high.features, ...flatData.veg.features];
        })()
      : [];
    if (records.length === 0 && flatFeatures.length === 0 && this.mode !== 'driver') {
      this.map?.triggerRepaint();
      return;
    }
    if (!Number.isFinite(minLon)) {
      const c = this.map?.getCenter();
      minLon = maxLon = c?.lng ?? 49.105;
      minLat = maxLat = c?.lat ?? 55.774;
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
    const toLocal = (lon: number, lat: number): [number, number] => {
      const m = MercatorCoordinate.fromLngLat([lon, lat], 0);
      return [(m.x - this.refOrigin.x) / this.unit, -(m.y - this.refOrigin.y) / this.unit];
    };
    const signedArea = (ring: Array<[number, number]>): number => {
      let signed = 0;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], b = ring[(i + 1) % ring.length];
        signed += a[0] * b[1] - b[0] * a[1];
      }
      return signed;
    };
    for (const rec of records) {
      const { tags } = rec;
      const h = computeHeights(tags);
      if (h.top - h.min < 0.5) continue;
      const polygons: LocalPolygon[] = [];
      for (const shape of rec.shapes) {
        const outer = shape.outer.map(([lon, lat]) => toLocal(lon, lat));
        if (signedArea(outer) < 0) outer.reverse();
        const inners = shape.inners.map((ring) => {
          const local = ring.map(([lon, lat]) => toLocal(lon, lat));
          // Дырка должна быть противоположно ориентирована относительно внешнего кольца.
          if (signedArea(local) > 0) local.reverse();
          return local;
        });
        polygons.push({ outer, inners });
      }
      if (polygons.length === 0) continue;
      let tri;
      try { tri = buildTriangles(polygons, h, tags); } catch { continue; }
      const hash = hashId(rec.id);
      // В виде из кабины все дома «ледяные», исходные цвета OSM не используем.
      const wall = WALL_PALETTE[hash % WALL_PALETTE.length];
      const roof = ROOF_PALETTE[(hash >>> 4) % ROOF_PALETTE.length];
      void parseColor;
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
    // В виде «За рулём» дороги рисуем в этой же 3D-сцене настоящими лентами реальной
    // ширины: нативные линейные слои MapLibre задают ширину в экранных пикселях и в
    // перспективе кабины выглядят огромными/неправильными.
    const roadPositions: number[] = [];
    const roadColors: number[] = [];
    if (this.mode === 'driver') {
      const pushRoadTri = (a: [number, number], b: [number, number], c: [number, number], z: number, color: THREE.Color): void => {
        for (const p of [a, b, c]) {
          roadPositions.push(p[0], z, p[1]);
          roadColors.push(color.r, color.g, color.b);
        }
      };
      const addRibbon = (coords: LonLat[], widthM: number, offsetM: number, z: number, color: THREE.Color): void => {
        if (coords.length < 2) return;
        const half = Math.max(0.05, widthM / 2);
        const left = offsetLineLonLat(coords, offsetM + half);
        const right = offsetLineLonLat(coords, offsetM - half);
        for (let i = 0; i < coords.length - 1; i++) {
          if (distanceMeters(coords[i], coords[i + 1]) < 0.03) continue;
          const lA = toLocal(left[i][0], left[i][1]);
          const rA = toLocal(right[i][0], right[i][1]);
          const lB = toLocal(left[i + 1][0], left[i + 1][1]);
          const rB = toLocal(right[i + 1][0], right[i + 1][1]);
          pushRoadTri(lA, rA, lB, z, color);
          pushRoadTri(rA, rB, lB, z, color);
        }
      };
      const skipWayIds = new Set<number>();
      const driverRoadAdjustments = computeRoadEndAdjustments(data);
      for (const way of data.ways.values()) {
        const highway = way.tags.highway ?? '';
        if (!DRIVABLE_ROAD_HIGHWAY_CLASSES.has(highway)) continue;
        const rawLayer = (way.tags.layer ?? '').trim().replace(',', '.');
        let level = rawLayer && Number.isFinite(Number(rawLayer)) ? Number(rawLayer) : 0;
        const bridge = (way.tags.bridge ?? '').trim().toLowerCase();
        const tunnel = (way.tags.tunnel ?? '').trim().toLowerCase();
        if (!rawLayer && bridge && bridge !== 'no') level = 1;
        if (!rawLayer && tunnel && tunnel !== 'no') level = -1;
        if (level !== 0) { skipWayIds.add(way.id); continue; }
        if ((way.tags.area ?? '').toLowerCase() === 'yes') continue;
        const coords = roadRenderCoords(way, data, driverRoadAdjustments);
        if (coords.length < 2) continue;
        for (const c of coords) {
          if (c[0] < minLon) minLon = c[0];
          if (c[0] > maxLon) maxLon = c[0];
          if (c[1] < minLat) minLat = c[1];
          if (c[1] > maxLat) maxLat = c[1];
        }
        const profile = roadProfileForWay(way.tags);
        if (profile.widthM <= 0) continue;
        const asphaltHex = highway === 'service' ? '#2c3035'
          : (highway.startsWith('motorway') || highway.startsWith('trunk')) ? '#43474e'
            : highway.startsWith('primary') ? '#3e4248' : '#353940';
        addRibbon(coords, profile.widthM, 0, 0.04, new THREE.Color(asphaltHex));
      }
      // Дорожная разметка: осевая, пунктир полос и краевые линии (тонкими лентами).
      if (roadPositions.length > 0) {
        const markColor = new THREE.Color('#ededed');
        for (const feature of buildRoadMarkings(data, { skipWayIds })) {
          const props = (feature.properties ?? {}) as { kind?: string; lineOffset?: number };
          const kind = props.kind;
          if (kind !== 'solid' && kind !== 'dashed' && kind !== 'edge') continue;
          const coords = feature.geometry.coordinates as LonLat[];
          if (coords.length < 2) continue;
          const extraOffset = kind === 'solid' ? Number(props.lineOffset ?? 0) * 0.18 : 0;
          if (kind === 'dashed') {
            const dash = 3; const gap = 3;
            let carried = 0; let drawing = true;
            for (let i = 0; i < coords.length - 1; i++) {
              const a = coords[i]; const b = coords[i + 1];
              const len = distanceMeters(a, b);
              if (len < 1e-3) continue;
              let pos = 0;
              while (pos < len - 1e-6) {
                const phase = drawing ? dash : gap;
                const leftLen = Math.max(0, phase - carried);
                const take = Math.min(leftLen, len - pos);
                if (drawing && take > 0.1) {
                  const t0 = pos / len; const t1 = (pos + take) / len;
                  const c0: LonLat = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
                  const c1: LonLat = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
                  addRibbon([c0, c1], 0.15, extraOffset, 0.075, markColor);
                }
                pos += take; carried += take;
                if (carried >= phase - 1e-6) { carried = 0; drawing = !drawing; }
              }
            }
          } else {
            addRibbon(coords, kind === 'edge' ? 0.12 : 0.16, extraOffset, 0.075, markColor);
          }
        }
      }
    }
    // Модель (rotation.x = +90° переводит локальные (восток, высота, север) в Mercator).
    const model = new THREE.Group();
    model.rotation.x = Math.PI / 2;
    model.scale.setScalar(this.unit);

    if (roadPositions.length > 0) {
      const roadGeom = new THREE.BufferGeometry();
      roadGeom.setAttribute('position', new THREE.Float32BufferAttribute(roadPositions, 3));
      roadGeom.setAttribute('color', new THREE.Float32BufferAttribute(roadColors, 3));
      const roadMat = new THREE.MeshBasicMaterial({
        vertexColors: true, toneMapped: false, side: THREE.DoubleSide, depthWrite: true,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -2,
      });
      const roadMesh = new THREE.Mesh(roadGeom, roadMat);
      roadMesh.frustumCulled = false;
      roadMesh.renderOrder = 10;
      model.add(roadMesh);
      this.roadMesh = roadMesh;
    }

    if (positions.length > 0) {
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      geom.computeVertexNormals();
      // «Лёд»: полупрозрачный голубоватый материал с бликом, без записи глубины —
      // сквозь стены видны объекты позади, но ближние билборды (фонари/деревья)
      // остаются перед домом, потому что пишут глубину в непрозрачном проходе.
      const material = new THREE.MeshPhongMaterial({
        vertexColors: true,
        transparent: true,
        // В обычном 3D дома чуть плотнее, чем в кабине (0.52), но остаются ледяными.
        opacity: this.mode === 'houses' ? 0.68 : 0.52,
        depthWrite: false,
        side: THREE.DoubleSide,
        shininess: 95,
        specular: 0xe8fbff,
        emissive: 0x2a6f92,
        emissiveIntensity: 0.3,
      });
      const mesh = new THREE.Mesh(geom, material);
      mesh.frustumCulled = false;
      model.add(mesh);
      this.mesh = mesh;
    }

    // Плоские объекты (деревья, кусты, фонари, столбы, вышки) — перекрёстные
    // вертикальные билборды в той же сцене: z-буфер общий с домами.
    const icons = this.iconInfoMap(season);
    const buckets = new Map<string, { pos: number[]; uv: number[] }>();
    const lampPos: number[] = [];
    const lampCol: number[] = [];
    // Отрезки автомобильных дорог в локальных метрах — чтобы фонарям без тега направления
    // по умолчанию направлять кронштейн к ближайшей дороге, а не в случайную сторону.
    let roadSegsCache: Array<[number, number, number, number]> | null = null;
    const roadSegs = (): Array<[number, number, number, number]> => {
      if (roadSegsCache) return roadSegsCache;
      const segs: Array<[number, number, number, number]> = [];
      const skip = new Set(['footway', 'path', 'steps', 'pedestrian', 'cycleway', 'bridleway', 'construction', 'proposed']);
      for (const way of data.ways.values()) {
        const hw = way.tags.highway;
        if (!hw || skip.has(hw)) continue;
        const coords = wayCoords(way, data);
        if (coords.length < 2) continue;
        const pts = coords.map((c) => toLocal(c[0], c[1]));
        for (let i = 1; i < pts.length; i++) segs.push([pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]]);
      }
      roadSegsCache = segs;
      return segs;
    };
    const defaultLampDir = (x: number, z: number): number => {
      let best = Infinity;
      let bx = 0;
      let bz = 0;
      for (const [ax, az, cx, cz] of roadSegs()) {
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
      if (!Number.isFinite(best) || best > 80 * 80) return 90; // по умолчанию на восток
      return (Math.atan2(bx - x, bz - z) * 180) / Math.PI;
    };
    const addQuad = (bucket: { pos: number[]; uv: number[] }, corners: Array<[number, number, number]>): void => {
      // corners: [bottomLeft, bottomRight, topRight, topLeft] в локальных (восток, высота, север)
      const [bl, br, tr, tl] = corners;
      const add = (p: [number, number, number], u: number, v: number): void => {
        bucket.pos.push(p[0], p[1], p[2]);
        bucket.uv.push(u, v);
      };
      add(bl, 0, 0); add(br, 1, 0); add(tr, 1, 1);
      add(bl, 0, 0); add(tr, 1, 1); add(tl, 0, 1);
    };
    for (const feature of flatFeatures) {
      const geom = feature.geometry;
      if (!geom || geom.type !== 'Point') continue;
      const coords = geom.coordinates as number[];
      const lon = Number(coords[0]); const lat = Number(coords[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const props = (feature.properties ?? {}) as { icon?: string; h?: number; dir?: number; cat?: string };
      const iconId = String(props.icon ?? '');
      const info = icons.get(iconId);
      if (!info) continue;
      const h = Math.max(0.3, Number(props.h) || 3);
      const [x, z] = toLocal(lon, lat);
      // Фонари в кабине — всегда объёмный столб с кронштейном и лампой (никаких скрещенных
      // билбордов). Направление берём из тега, а без тега — к ближайшей дороге.
      if (props.cat === 'lamp' || iconId.startsWith('flat-lamp-')) {
        const dirDeg = typeof props.dir === 'number' && Number.isFinite(props.dir)
          ? props.dir
          : defaultLampDir(x, z);
        const az = (dirDeg * Math.PI) / 180;
        const dx = Math.sin(az);
        const dz = Math.cos(az);
        const poleRadius = Math.max(0.05, Math.min(0.22, h * 0.012));
        const armLength = Math.max(0.5, Math.min(5.5, h * 0.18));
        const poleTop = h * 0.94;
        const poleHex = 0x3a4049;
        addGeomPrism(lampPos, lampCol, [x, 0, z], [x, poleTop, z], poleRadius, 6, poleHex);
        const endX = x + dx * armLength;
        const endZ = z + dz * armLength;
        addGeomPrism(lampPos, lampCol, [x, poleTop, z], [endX, poleTop, endZ], Math.max(0.035, poleRadius * 0.55), 5, poleHex);
        const bulbHex = iconId.includes('led') ? 0xf4f8ff : iconId.includes('sodium') ? 0xffc46b : 0xffe7a6;
        addGeomOcta(lampPos, lampCol, endX, poleTop - 0.05, endZ, Math.max(0.16, Math.min(0.5, h * 0.028)), bulbHex);
        continue;
      }
      const aspect = info.canvas.width / Math.max(1, info.canvas.height);
      const w = Math.max(0.25, h * aspect);
      let bucket = buckets.get(iconId);
      if (!bucket) { bucket = { pos: [], uv: [] }; buckets.set(iconId, bucket); }
      // Плоскость 1: вдоль восток–запад; плоскость 2: вдоль север–юг.
      addQuad(bucket, [[x - w / 2, 0, z], [x + w / 2, 0, z], [x + w / 2, h, z], [x - w / 2, h, z]]);
      addQuad(bucket, [[x, 0, z - w / 2], [x, 0, z + w / 2], [x, h, z + w / 2], [x, h, z - w / 2]]);
    }
    for (const [iconId, bucket] of buckets) {
      const info = icons.get(iconId);
      if (!info) continue;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(bucket.pos, 3));
      geom.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uv, 2));
      const mat = new THREE.MeshBasicMaterial({
        map: this.iconTexture(info),
        alphaTest: 0.35,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const mesh = new THREE.Mesh(geom, mat);
      mesh.frustumCulled = false;
      mesh.renderOrder = 2;
      model.add(mesh);
      this.flatMeshes.push(mesh);
    }

    if (lampPos.length > 0) {
      const lampGeom = new THREE.BufferGeometry();
      lampGeom.setAttribute('position', new THREE.Float32BufferAttribute(lampPos, 3));
      lampGeom.setAttribute('color', new THREE.Float32BufferAttribute(lampCol, 3));
      lampGeom.computeVertexNormals();
      const lampMat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
      const lampMesh = new THREE.Mesh(lampGeom, lampMat);
      lampMesh.frustumCulled = false;
      model.add(lampMesh);
      this.flatMeshes.push(lampMesh);
    }
    if (model.children.length > 0) this.root.add(model);
    this.applyEnvironmentVisibility();
    this.map?.triggerRepaint();
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible || !this.map || (!this.mesh && !this.roadMesh && this.flatMeshes.length === 0)) return;
    const center = this.map.getCenter();
    this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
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
