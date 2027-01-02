import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import type { OsmData } from '../osm/types';
import { localizedName } from '../maplang';

/**
 * 3D-указатели названий улиц на перекрёстках: навигационный столб (квадратная
 * опора на основании с болтами) с флажковыми табличками-лопастями в виде стрелок.
 * Белые таблички с синей рамкой и синим текстом развёрнуты вдоль соответствующих
 * улиц; модель — custom layer three.js поверх MapLibre (как ёлки/маршруты).
 * Размер модели адаптивный (в экранных пикселях), поэтому названия читаются
 * на любом зуме; перекрывающиеся указатели скрываются по приоритету улиц.
 */

const ORIGIN: [number, number] = [49.105, 55.774];
const MIN_ZOOM = 14.6;
const MAX_SIGNS = 900;
const MAX_BLADES = 3;

/** Допустимые классы улиц (как раньше: без service и пешеходных). */
const STREET_SIGN_CLASSES: Record<string, number> = {
  motorway: 9, trunk: 8, primary: 7, secondary: 6, tertiary: 5,
  unclassified: 4, residential: 4, living_street: 3,
  motorway_link: 8, trunk_link: 7, primary_link: 6, secondary_link: 5, tertiary_link: 4,
};

const POLE_HEIGHT = 3.0;
const POLE_TOP = 3.15;
const POLE_WIDTH = 0.12;
const BLADE_HEIGHT = 0.72;
const BLADE_ROOT_X = 0.085;
const BLADE_YS = [2.46, 1.62, 0.80];

const COLORS = {
  post: 0x344961,
  postDark: 0x283b52,
  bolt: 0xc3cedd,
  bladeEdge: 0x1c5fae,
  bladeFill: '#f6f9fc',
  bladeBorder: '#1c5fb0',
  bladeText: '#1a4f99',
};

interface StreetInfo {
  name: string;
  rank: number;
  highway: string;
  /** Единичный тангенс улицы в точке перекрёстка: X — восток, Z — север. */
  tx: number;
  tz: number;
}

export interface StreetIntersection {
  nodeId: number;
  lon: number;
  lat: number;
  rank: number;
  streets: StreetInfo[];
}

/** Перекрёстки, где сходятся минимум две именованные автомобильные улицы. */
export function collectStreetSigns(data: OsmData): StreetIntersection[] {
  const byNode = new Map<number, Map<string, StreetInfo>>();
  for (const way of data.ways.values()) {
    const highway = way.tags.highway ?? '';
    const rank = STREET_SIGN_CLASSES[highway];
    if (!rank) continue;
    const name = localizedName(way.tags); // с учётом языка карты: name:<язык> или транслит
    if (!name || way.nodes.length < 2) continue;
    const count = way.nodes.length;
    for (let i = 0; i < count; i++) {
      const nodeId = way.nodes[i];
      const node = data.nodes.get(nodeId);
      if (!node) continue;
      let nn = i < count - 1 ? data.nodes.get(way.nodes[i + 1]) : undefined;
      let fromPrev = false;
      if (!nn) {
        nn = i > 0 ? data.nodes.get(way.nodes[i - 1]) : undefined;
        fromPrev = true;
      }
      if (!nn) continue;
      const kx = 111320 * Math.cos((node.lat * Math.PI) / 180);
      let dx = (nn.lon - node.lon) * kx;
      let dy = (nn.lat - node.lat) * 110540;
      if (fromPrev) { dx = -dx; dy = -dy; }
      const len = Math.hypot(dx, dy);
      if (len < 0.01) continue;
      let bucket = byNode.get(nodeId);
      if (!bucket) { bucket = new Map(); byNode.set(nodeId, bucket); }
      const prev = bucket.get(name);
      if (!prev || rank > prev.rank) {
        bucket.set(name, { name, rank, highway, tx: dx / len, tz: dy / len });
      }
    }
  }
  const out: StreetIntersection[] = [];
  for (const [nodeId, bucket] of byNode) {
    if (bucket.size < 2) continue;
    const node = data.nodes.get(nodeId);
    if (!node) continue;
    const streets = [...bucket.values()]
      .sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name, 'ru'))
      .slice(0, MAX_BLADES);
    if (streets.length < 2) continue;
    out.push({ nodeId, lon: node.lon, lat: node.lat, rank: streets[0].rank, streets });
  }
  out.sort((a, b) => b.rank - a.rank || a.nodeId - b.nodeId);
  return out.slice(0, MAX_SIGNS);
}

interface BladeAssets {
  length: number;
  texture: THREE.CanvasTexture;
  backTexture: THREE.CanvasTexture;
  faceMat: THREE.MeshBasicMaterial;
  backFaceMat: THREE.MeshBasicMaterial;
  bodyGeo: THREE.ExtrudeGeometry;
  planeGeo: THREE.PlaneGeometry;
}

interface SignModel {
  outer: THREE.Group;
  model: THREE.Group;
  unit: number;
  maxBladeLength: number;
  shown: boolean;
}

function bladeLengthFor(text: string): number {
  return Math.min(3.9, Math.max(2.5, 2.25 + text.length * 0.062));
}

function drawBladeTexture(text: string, length: number, mirrored: boolean): THREE.CanvasTexture {
  const W = 512;
  const Hpx = Math.max(48, Math.round((W * BLADE_HEIGHT) / length));
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = Hpx;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, W, Hpx);
    const tip = Math.round(Hpx * 0.55);
    const pad = 2;
    const border = Math.max(5, Math.round(Hpx * 0.115));
    const inset = pad + border / 2;
    const arrow = (): void => {
      ctx.beginPath();
      if (!mirrored) {
        // Лицевая сторона: плоский корень слева (у столба), острие справа (от столба).
        ctx.moveTo(inset, inset);
        ctx.lineTo(W - tip, inset);
        ctx.lineTo(W - inset, Hpx / 2);
        ctx.lineTo(W - tip, Hpx - inset);
        ctx.lineTo(inset, Hpx - inset);
      } else {
        // Оборотная сторона (плоскость повёрнута на 180°): острие слева, корень справа.
        ctx.moveTo(W - inset, inset);
        ctx.lineTo(tip, inset);
        ctx.lineTo(inset, Hpx / 2);
        ctx.lineTo(tip, Hpx - inset);
        ctx.lineTo(W - inset, Hpx - inset);
      }
      ctx.closePath();
    };
    arrow();
    ctx.fillStyle = COLORS.bladeFill;
    ctx.fill();
    arrow();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = COLORS.bladeBorder;
    ctx.lineWidth = border;
    ctx.stroke();
    const textLeft = mirrored ? tip + border * 0.5 + 8 : pad + border + 6;
    const textRight = mirrored ? W - pad - border - 6 : W - tip - border * 0.5 - 8;
    const maxTextWidth = Math.max(40, textRight - textLeft);
    let fontPx = Math.round(Hpx * 0.5);
    const fontStack = '"Arial Narrow", "Roboto Condensed", "Segoe UI", Arial, sans-serif';
    for (; fontPx >= 9; fontPx--) {
      ctx.font = '800 ' + fontPx + 'px ' + fontStack;
      if (ctx.measureText(text).width <= maxTextWidth) break;
    }
    ctx.font = '800 ' + fontPx + 'px ' + fontStack;
    ctx.fillStyle = COLORS.bladeText;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, (textLeft + textRight) / 2, Hpx / 2 + fontPx * 0.04);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

function buildBladeAssets(text: string): BladeAssets {
  const length = bladeLengthFor(text);
  const h = BLADE_HEIGHT;
  const tip = 0.55 * h;
  const shape = new THREE.Shape();
  shape.moveTo(0, -h / 2);
  shape.lineTo(length - tip, -h / 2);
  shape.lineTo(length, 0);
  shape.lineTo(length - tip, h / 2);
  shape.lineTo(0, h / 2);
  shape.closePath();
  const bodyGeo = new THREE.ExtrudeGeometry(shape, { depth: 0.04, bevelEnabled: false, curveSegments: 1 });
  bodyGeo.translate(0, 0, -0.02);
  const texture = drawBladeTexture(text, length, false);
  const backTexture = drawBladeTexture(text, length, true);
  const makeFaceMat = (map: THREE.CanvasTexture): THREE.MeshBasicMaterial => new THREE.MeshBasicMaterial({
    map,
    alphaTest: 0.45,
    transparent: false,
    side: THREE.FrontSide,
    toneMapped: false,
  });
  const faceMat = makeFaceMat(texture);
  const backFaceMat = makeFaceMat(backTexture);
  const planeGeo = new THREE.PlaneGeometry(length, h);
  return { length, texture, backTexture, faceMat, backFaceMat, bodyGeo, planeGeo };
}

export class StreetSigns3DLayer implements CustomLayerInterface {
  readonly id = 'street-signs-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map?: MapLibreMap;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private root = new THREE.Group();
  private renderer?: THREE.WebGLRenderer;
  private origin = MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private signature: string | null = null;
  private models: SignModel[] = [];
  private assets = new Map<string, BladeAssets>();
  private visible = true;
  private lastK = 0;

  private unitBox = new THREE.BoxGeometry(1, 1, 1);
  private boltGeo = new THREE.CylinderGeometry(1, 1, 1, 8);
  private postMat = new THREE.MeshLambertMaterial({ color: COLORS.post, toneMapped: false });
  private postDarkMat = new THREE.MeshLambertMaterial({ color: COLORS.postDark, toneMapped: false });
  private boltMat = new THREE.MeshLambertMaterial({ color: COLORS.bolt, toneMapped: false });
  private bladeEdgeMat = new THREE.MeshLambertMaterial({ color: COLORS.bladeEdge, toneMapped: false });
  /** Торцы экструзии не рисуем: лицевые поверхности — только текстурированные плоскости. */
  private hiddenCapMat = new THREE.MeshBasicMaterial({ visible: false });

  constructor() {
    this.camera.matrixAutoUpdate = false;
    this.camera.matrixWorldAutoUpdate = false;
    this.scene.add(this.root);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x48566b, 1.35));
    const sun = new THREE.DirectionalLight(0xffffff, 0.9);
    sun.position.set(0.35, -0.45, 1.0);
    this.scene.add(sun);
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({
      canvas: map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    map.on('resize', this.resize);
  }

  onRemove(): void {
    this.map?.off('resize', this.resize);
    this.clearAssets();
    this.root.clear();
    this.models = [];
    this.unitBox.dispose();
    this.boltGeo.dispose();
    this.postMat.dispose();
    this.postDarkMat.dispose();
    this.boltMat.dispose();
    this.bladeEdgeMat.dispose();
    this.hiddenCapMat.dispose();
    this.signature = null;
    this.renderer?.dispose();
  }

  setData(data: OsmData): void {
    const intersections = collectStreetSigns(data);
    const sig = intersections.map((it) =>
      it.nodeId + '@' + it.lon.toFixed(6) + ',' + it.lat.toFixed(6) + ':'
      + it.streets.map((s) => s.name + '/' + Math.round(Math.atan2(s.tz, s.tx) * 1000)).join('|'),
    ).join(';');
    if (sig === this.signature) return;
    this.signature = sig;
    let minLon = Infinity; let maxLon = -Infinity; let minLat = Infinity; let maxLat = -Infinity;
    for (const inter of intersections) {
      if (inter.lon < minLon) minLon = inter.lon;
      if (inter.lon > maxLon) maxLon = inter.lon;
      if (inter.lat < minLat) minLat = inter.lat;
      if (inter.lat > maxLat) maxLat = inter.lat;
    }
    if (Number.isFinite(minLon) && Number.isFinite(minLat)) {
      this.origin = MercatorCoordinate.fromLngLat([(minLon + maxLon) / 2, (minLat + maxLat) / 2], 0);
    } else if (this.map) {
      const center = this.map.getCenter();
      this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    }
    this.clearAssets();
    this.root.clear();
    this.models = [];
    this.lastK = 0;
    for (const inter of intersections) this.buildSign(inter);
    this.map?.triggerRepaint();
  }

  /** Кнопка «Дороги и рельсы»: скрытый слой не рендерится. */
  setVisible(on: boolean): void {
    if (this.visible === on) return;
    this.visible = on;
    this.map?.triggerRepaint();
  }

  private resize = (): void => {
    this.map?.triggerRepaint();
  };

  private clearAssets(): void {
    for (const asset of this.assets.values()) {
      asset.texture.dispose();
      asset.backTexture.dispose();
      asset.faceMat.dispose();
      asset.backFaceMat.dispose();
      asset.bodyGeo.dispose();
      asset.planeGeo.dispose();
    }
    this.assets.clear();
  }

  private assetsFor(name: string): BladeAssets {
    const text = name.toLocaleUpperCase('ru-RU');
    let asset = this.assets.get(text);
    if (!asset) {
      asset = buildBladeAssets(text);
      this.assets.set(text, asset);
    }
    return asset;
  }

  private addBox(parent: THREE.Object3D, w: number, h: number, d: number, x: number, y: number, z: number, mat: THREE.Material): THREE.Mesh {
    const mesh = new THREE.Mesh(this.unitBox, mat);
    mesh.scale.set(w, h, d);
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  }

  private addBolt(parent: THREE.Object3D, x: number, y: number, z: number): void {
    const mesh = new THREE.Mesh(this.boltGeo, this.boltMat);
    mesh.scale.setScalar(0.024);
    mesh.rotation.x = Math.PI / 2;
    mesh.position.set(x, y, z);
    parent.add(mesh);
  }

  private buildSign(inter: StreetIntersection): void {
    // Опора стоит прямо в точке пересечения осей проезжих частей (нода перекрёстка OSM).
    const merc = MercatorCoordinate.fromLngLat([inter.lon, inter.lat], 0);
    const unit = merc.meterInMercatorCoordinateUnits();

    const outer = new THREE.Group();
    outer.position.set(merc.x - this.origin.x, merc.y - this.origin.y, 0);
    const model = new THREE.Group();
    model.rotation.x = Math.PI / 2;
    model.scale.setScalar(unit);
    outer.add(model);
    this.root.add(outer);

    // Направления лопастей: первая улица — как ориентирован way, следующие — в противоположную сторону от первой,
    // чтобы таблички расходились веером в разные стороны от столба (как на фото указателя).
    const d0x = inter.streets[0].tx;
    const d0z = inter.streets[0].tz;
    const yaw0 = Math.atan2(-d0z, d0x);
    const postGroup = new THREE.Group();
    postGroup.rotation.y = yaw0;
    model.add(postGroup);

    // Основание: квадратная плита с болтами, призма-цоколь и квадратная опора.
    this.addBox(postGroup, 0.34, 0.05, 0.34, 0, 0.025, 0, this.postDarkMat);
    this.addBox(postGroup, 0.17, 0.06, 0.17, 0, 0.08, 0, this.postDarkMat);
    this.addBox(postGroup, POLE_WIDTH, POLE_HEIGHT, POLE_WIDTH, 0, 0.11 + POLE_HEIGHT / 2, 0, this.postMat);
    this.addBox(postGroup, 0.14, 0.03, 0.14, 0, 0.11 + POLE_HEIGHT + 0.015, 0, this.postDarkMat);
    const baseBoltY = 0.06;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const mesh = new THREE.Mesh(this.boltGeo, this.boltMat);
        mesh.scale.set(0.022, 0.024, 0.022);
        mesh.position.set(sx * 0.13, baseBoltY, sz * 0.13);
        postGroup.add(mesh);
      }
    }

    let maxBladeLength = 0;
    for (let i = 0; i < inter.streets.length; i++) {
      const street = inter.streets[i];
      let dirx = street.tx;
      let dirz = street.tz;
      if (i > 0 && dirx * d0x + dirz * d0z > 0) {
        dirx = -dirx;
        dirz = -dirz;
      }
      const yaw = Math.atan2(-dirz, dirx);
      const y = BLADE_YS[i] ?? BLADE_YS[BLADE_YS.length - 1];
      const bladeGroup = new THREE.Group();
      bladeGroup.rotation.y = yaw;
      bladeGroup.position.y = y;
      model.add(bladeGroup);

      // Хомут-кронштейн на опоре с двумя болтами спереди и сзади.
      this.addBox(bladeGroup, 0.17, BLADE_HEIGHT + 0.05, 0.17, 0, 0, 0, this.postDarkMat);
      for (const sz of [-1, 1]) {
        this.addBolt(bladeGroup, 0.016, BLADE_HEIGHT * 0.3, sz * 0.087);
        this.addBolt(bladeGroup, 0.016, -BLADE_HEIGHT * 0.3, sz * 0.087);
      }

      const asset = this.assetsFor(street.name);
      maxBladeLength = Math.max(maxBladeLength, asset.length);
      const centerX = BLADE_ROOT_X + asset.length / 2;

      const body = new THREE.Mesh(asset.bodyGeo, [this.hiddenCapMat, this.bladeEdgeMat]);
      body.position.x = BLADE_ROOT_X;
      bladeGroup.add(body);

      const front = new THREE.Mesh(asset.planeGeo, asset.faceMat);
      front.position.set(centerX, 0, 0.021);
      bladeGroup.add(front);

      const back = new THREE.Mesh(asset.planeGeo, asset.backFaceMat);
      back.position.set(centerX, 0, -0.021);
      back.rotation.y = Math.PI;
      bladeGroup.add(back);
    }

    this.models.push({ outer, model, unit, maxBladeLength: Math.max(2.5, maxBladeLength), shown: false });
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer || !this.visible || !this.map) return;
    const map = this.map;
    const zoom = map.getZoom();
    if (zoom < MIN_ZOOM || this.models.length === 0) return;

    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    const viewProjection = projection.multiply(translation);
    this.camera.projectionMatrix.copy(viewProjection);
    this.camera.projectionMatrixInverse.copy(viewProjection).invert();
    this.camera.matrixWorld.identity();
    this.camera.matrixWorldInverse.identity();

    const canvas = map.getCanvas();
    const cw = canvas.clientWidth || canvas.width;
    const ch = canvas.clientHeight || canvas.height;
    const e = viewProjection.elements;
    const project = (x: number, y: number, z: number): { x: number; y: number } | null => {
      const w = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (w <= 1e-9) return null;
      const nx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w;
      const ny = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
      return { x: (nx * 0.5 + 0.5) * cw, y: (-ny * 0.5 + 0.5) * ch };
    };

    // Масштаб считаем в центре экрана: старая точка привязки ORIGIN может быть уже позади камеры.
    const center = map.getCenter();
    const cm = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    const crx = cm.x - this.origin.x;
    const cry = cm.y - this.origin.y;
    const unit0 = cm.meterInMercatorCoordinateUnits();
    const p0 = project(crx, cry, 0);
    const px = project(crx + unit0, cry, 0);
    const pn = project(crx, cry - unit0, 0);
    if (!p0 || !px || !pn) return;
    const pxPerMeter = Math.max(Math.hypot(px.x - p0.x, px.y - p0.y), Math.hypot(pn.x - p0.x, pn.y - p0.y));
    if (!Number.isFinite(pxPerMeter) || pxPerMeter <= 0) return;

    // Адаптивный масштаб: указатель занимает ~90-120 px по высоте, чтобы название читалось.
    const pxPerM = THREE.MathUtils.clamp(20 + (zoom - 15) * 5, 20, 42);
    const k = pxPerM / pxPerMeter;
    if (Math.abs(k - this.lastK) > 0.0001) {
      for (const m of this.models) m.model.scale.setScalar(m.unit * k);
      this.lastK = k;
    }

    // Скрываем перекрывающиеся указатели: приоритет у более крупных улиц (models уже отсортированы).
    const chosen: Array<{ left: number; right: number; top: number; bottom: number }> = [];
    const pad = 2;
    for (const m of this.models) {
      m.outer.visible = false;
      const x = m.outer.position.x;
      const y = m.outer.position.y;
      const ground = project(x, y, 0);
      const top = project(x, y, m.model.scale.y * POLE_TOP);
      if (!ground || !top) {
        m.shown = false;
        continue;
      }
      const midX = (ground.x + top.x) / 2;
      const halfW = Math.max(22, m.maxBladeLength * 0.42 * pxPerM);
      const rect = {
        left: midX - halfW,
        right: midX + halfW,
        top: Math.min(ground.y, top.y),
        bottom: Math.max(ground.y, top.y),
      };
      if (rect.right < -20 || rect.left > cw + 20 || rect.bottom < -20 || rect.top > ch + 20) {
        m.shown = false;
        continue;
      }
      // Гистерезис: уже показанный указатель уступает место только при заметном перекрытии,
      // чтобы при движении камеры знаки не мигали на границе столкновения.
      const shrink = m.shown ? 0.72 : 1;
      const test = {
        left: midX - halfW * shrink,
        right: midX + halfW * shrink,
        top: (rect.top + rect.bottom) / 2 - ((rect.bottom - rect.top) / 2) * shrink,
        bottom: (rect.top + rect.bottom) / 2 + ((rect.bottom - rect.top) / 2) * shrink,
      };
      let overlaps = false;
      for (const r of chosen) {
        if (test.left < r.right + pad && test.right > r.left - pad
          && test.top < r.bottom + pad && test.bottom > r.top - pad) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) {
        m.shown = false;
        continue;
      }
      chosen.push(rect);
      m.outer.visible = true;
      m.shown = true;
    }

    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
