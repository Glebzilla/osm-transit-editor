import * as THREE from 'three';
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MapLibreMap } from 'maplibre-gl';
import { buildVehicleGeometry, trainCarCenterZ3D, trainTotalLength3D, type TransitKind } from './fleet3d';
import { getVehicleProjection, normalizeProjectionKind, PROJECTION_SURFACE_LIFT, projectionOpacityForDepth } from './vehicleProjection';
import { createEbusSideMaterial, createEbusSideTexture, createRoofLabelMaterial, createRoofLabelTexture, EBUS_SIDE_HEIGHT, EBUS_SIDE_WIDTH, EBUS_SIDE_X, EBUS_SIDE_Y, ROOF_LABEL_HEIGHT, ROOF_LABEL_WIDTH } from './ebus';

const ORIGIN: [number, number] = [49.105, 55.774];

/** Тип транспорта: от него зависят «рога», токоприёмник, надпись или 3D-фигурка. */
export type VehicleKind = 'bus' | 'trolleybus' | 'tram' | 'rail' | 'subway' | 'ebus' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam' | 'bike' | 'walker' | 'hiker' | 'horse' | 'skier';

/** Не-ОТ маршрут: в одиночном просмотре рисуем объёмную фигурку из палочек. */
export function isFigureVehicle(kind: VehicleKind | null | undefined): boolean {
  return kind === 'bike' || kind === 'walker' || kind === 'hiker' || kind === 'horse' || kind === 'skier';
}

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

// ===== 3D-фигурки из палочек для вело/пеших/конных маршрутов =====
interface FigureLimb {
  group: THREE.Group;
  phase: number;
  amp: number;
}

function stickRod(a: [number, number, number], b: [number, number, number], radius: number, color: string): THREE.Mesh {
  return rod(new THREE.Vector3(a[0], a[1], a[2]), new THREE.Vector3(b[0], b[1], b[2]), radius, new THREE.MeshLambertMaterial({ color }));
}

function stickSphere(
  radius: number,
  pos: [number, number, number],
  color: string,
  scale?: [number, number, number],
): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 10), new THREE.MeshLambertMaterial({ color }));
  mesh.position.set(pos[0], pos[1], pos[2]);
  if (scale) mesh.scale.set(scale[0], scale[1], scale[2]);
  return mesh;
}

function stickBox(w: number, h: number, d: number, pos: [number, number, number], color: string): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color }));
  mesh.position.set(pos[0], pos[1], pos[2]);
  return mesh;
}

/** Велосипед с велосипедистом (колёса крутятся в render). */
function buildBikeFigure(): { group: THREE.Group; wheels: THREE.Group[] } {
  const group = new THREE.Group();
  const tire = '#151920';
  const frame = '#e8483f';
  const metal = '#cfd6e0';
  const jersey = '#f08c00';
  const pants = '#24344d';
  const skin = '#f1c27d';
  const wheels: THREE.Group[] = [];
  for (const z of [0.56, -0.56]) {
    const wheel = new THREE.Group();
    wheel.position.set(0, 0.375, z);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.33, 0.045, 8, 20), new THREE.MeshLambertMaterial({ color: tire }));
    ring.rotation.y = Math.PI / 2;
    wheel.add(ring);
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 4;
      const dy = Math.cos(a) * 0.3;
      const dz = Math.sin(a) * 0.3;
      wheel.add(stickRod([0, -dy, -dz], [0, dy, dz], 0.015, metal));
    }
    wheel.add(stickSphere(0.055, [0, 0, 0], metal));
    group.add(wheel);
    wheels.push(wheel);
  }
  const rearHub: [number, number, number] = [0, 0.375, -0.56];
  const frontHub: [number, number, number] = [0, 0.375, 0.56];
  const bb: [number, number, number] = [0, 0.42, -0.05];
  const seatTop: [number, number, number] = [0, 1.04, -0.27];
  const headTop: [number, number, number] = [0, 1.06, 0.36];
  const frameRods: Array<[[number, number, number], [number, number, number]]> = [
    [rearHub, bb], [rearHub, seatTop], [bb, seatTop], [seatTop, headTop], [bb, headTop], [headTop, frontHub],
  ];
  for (const [a, c] of frameRods) group.add(stickRod(a, c, 0.035, frame));
  group.add(stickRod([0, 1.04, -0.27], [0, 1.13, -0.3], 0.03, metal));
  group.add(stickBox(0.24, 0.07, 0.34, [0, 1.15, -0.3], '#20242c'));
  group.add(stickRod([0, 1.06, 0.36], [0, 1.18, 0.43], 0.03, metal));
  group.add(stickRod([-0.27, 1.18, 0.43], [0.27, 1.18, 0.43], 0.028, '#20242c'));
  // велосипедист
  group.add(stickRod([0, 1.15, -0.24], [0, 1.55, 0.02], 0.085, jersey));
  group.add(stickSphere(0.115, [0, 1.74, 0.13], skin));
  const helmet = new THREE.Mesh(
    new THREE.SphereGeometry(0.135, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55),
    new THREE.MeshLambertMaterial({ color: '#1f2937' }),
  );
  helmet.position.set(0, 1.75, 0.12);
  group.add(helmet);
  for (const side of [-1, 1]) {
    group.add(stickRod([side * 0.14, 1.52, 0.02], [side * 0.22, 1.18, 0.44], 0.045, jersey));
    group.add(stickSphere(0.05, [side * 0.22, 1.18, 0.44], skin));
    const knee: [number, number, number] = [side * 0.14, 0.8, side > 0 ? 0.18 : 0.02];
    const foot: [number, number, number] = [side * 0.14, side > 0 ? 0.44 : 0.52, side > 0 ? 0.05 : -0.05];
    group.add(stickRod([side * 0.09, 1.12, -0.22], knee, 0.055, pants));
    group.add(stickRod(knee, foot, 0.05, pants));
    group.add(stickBox(0.12, 0.07, 0.24, [foot[0], foot[1] - 0.02, foot[2] + 0.06], '#20242c'));
  }
  return { group, wheels };
}

/** Пешеход (мужчина с собакой на поводке) / турист (с рюкзаком и палками). */
function buildWalkerFigure(hiker: boolean, withDog = !hiker): { group: THREE.Group; limbs: FigureLimb[]; tail?: THREE.Group } {
  const group = new THREE.Group();
  const shirt = hiker ? '#2f9e44' : '#1971c2';
  const pants = hiker ? '#5c4b37' : '#2b3140';
  const skin = '#f1c27d';
  const shoe = '#20242c';
  const hipY = 0.98;
  const shoulderY = 1.5;
  const limbs: FigureLimb[] = [];
  group.add(stickRod([0, hipY, 0], [0, shoulderY, 0], 0.115, shirt));
  group.add(stickSphere(0.135, [0, 1.7, 0.02], skin));
  group.add(stickSphere(0.142, [0, 1.74, -0.01], hiker ? '#2b6e35' : '#3b2f2a', [1, 0.72, 1]));
  for (const side of [-1, 1]) {
    const leg = new THREE.Group();
    leg.position.set(side * 0.1, hipY, 0);
    leg.add(stickRod([0, 0, 0], [0, -0.45, 0], 0.06, pants));
    leg.add(stickRod([0, -0.45, 0], [0, -0.88, 0.02], 0.05, pants));
    leg.add(stickBox(0.12, 0.08, 0.26, [0, -0.9, 0.08], shoe));
    group.add(leg);
    limbs.push({ group: leg, phase: side > 0 ? 0 : Math.PI, amp: 0.5 });
  }
  for (const side of [-1, 1]) {
    const arm = new THREE.Group();
    arm.position.set(side * 0.19, shoulderY - 0.02, 0);
    if (hiker) {
      const hand: [number, number, number] = [side * 0.05, -0.38, 0.22];
      arm.add(stickRod([0, 0, 0.02], hand, 0.05, shirt));
      arm.add(stickSphere(0.05, hand, skin));
      arm.add(stickRod(hand, [side * 0.09, -1.46, 0.56], 0.022, '#3a3f47'));
      group.add(arm);
    } else if (withDog && side > 0) {
      // Правая рука держит поводок собаки (не машет).
      const hand: [number, number, number] = [0.07, -0.36, 0.3];
      arm.add(stickRod([0, 0, 0], hand, 0.05, shirt));
      arm.add(stickSphere(0.05, hand, skin));
      // Поводок к ошейнику собаки (координаты относительно плеча).
      arm.add(stickRod(hand, [0.29, -0.8, 0.4], 0.014, '#2b2f36'));
      group.add(arm);
    } else {
      arm.add(stickRod([0, 0, 0], [0, -0.58, 0], 0.05, shirt));
      arm.add(stickSphere(0.055, [0, -0.62, 0], skin));
      group.add(arm);
      limbs.push({ group: arm, phase: side > 0 ? Math.PI : 0, amp: 0.22 });
    }
  }
  if (hiker) {
    group.add(stickBox(0.34, 0.48, 0.22, [0, 1.27, -0.22], '#ff7a1a'));
    group.add(stickBox(0.3, 0.1, 0.2, [0, 1.54, -0.21], '#e8590c'));
    const roll = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.44, 10), new THREE.MeshLambertMaterial({ color: '#40c057' }));
    roll.rotation.z = Math.PI / 2;
    roll.position.set(0, 1.64, -0.24);
    group.add(roll);
  } else if (withDog) {
    // Собака рядом на поводке: корпус, голова с мордой и ушами, четыре лапы, хвост.
    const dogX = 0.48;
    const coat = '#b07a4a';
    const dark = '#5a3a22';
    group.add(stickSphere(1, [dogX, 0.47, 0.2], coat, [0.16, 0.17, 0.34]));
    group.add(stickSphere(0.12, [dogX, 0.66, 0.5], coat, [1, 0.95, 1.05]));
    group.add(stickSphere(0.065, [dogX, 0.61, 0.62], dark, [1, 0.85, 1.1]));
    group.add(stickSphere(0.03, [dogX, 0.62, 0.7], '#111318'));
    for (const dx of [-0.075, 0.075]) {
      group.add(stickRod([dogX + dx, 0.74, 0.46], [dogX + dx * 1.25, 0.88, 0.44], 0.028, dark));
    }
    for (const dx of [-0.085, 0.085]) {
      for (const z of [0.02, 0.38]) {
        group.add(stickRod([dogX + dx, 0.4, z], [dogX + dx, 0.05, z], 0.035, coat));
        group.add(stickBox(0.09, 0.06, 0.12, [dogX + dx, 0.04, z + 0.02], dark));
      }
    }
    // Ошейник.
    group.add(stickRod([dogX - 0.085, 0.6, 0.37], [dogX + 0.085, 0.6, 0.37], 0.02, '#d9480f'));
    // Хвост — отдельная группа, чтобы вилять в render.
    const tail = new THREE.Group();
    tail.position.set(dogX, 0.52, -0.12);
    tail.add(stickRod([0, 0, 0], [0, 0.18, -0.2], 0.03, coat));
    tail.add(stickSphere(0.04, [0, 0.18, -0.2], dark));
    group.add(tail);
    return { group, limbs, tail };
  }
  return { group, limbs };
}

/** Лыжник классическим ходом на лыжах с палками. */
function buildSkierFigure(): THREE.Group {
  const group = new THREE.Group();
  const suit = '#ff8a2a';
  const pants = '#233a6b';
  const skin = '#f1c27d';
  const dark = '#1b1f2a';
  const skiA = '#1f6fd0';
  const skiB = '#f05a3c';
  for (const side of [-1, 1]) {
    const skiColor = side > 0 ? skiB : skiA;
    group.add(stickBox(0.12, 0.035, 1.9, [side * 0.16, 0.045, -0.05], skiColor));
    group.add(stickRod([side * 0.16, 0.055, 0.86], [side * 0.16, 0.17, 1.16], 0.022, skiColor));
    group.add(stickBox(0.14, 0.14, 0.3, [side * 0.16, 0.15, 0.0], dark));
    const knee: [number, number, number] = [side * 0.16, 0.55, side > 0 ? 0.12 : 0.0];
    const hip: [number, number, number] = [side * 0.1, 0.96, -0.03];
    group.add(stickRod([side * 0.16, 0.18, 0.0], knee, 0.06, pants));
    group.add(stickRod(knee, hip, 0.065, pants));
  }
  // корпус с наклоном вперёд
  group.add(stickRod([0, 0.98, -0.04], [0, 1.42, 0.2], 0.1, suit));
  group.add(stickBox(0.26, 0.1, 0.16, [0, 1.12, 0.02], '#f2f4f8'));
  const pack = stickBox(0.3, 0.38, 0.18, [0, 1.27, -0.08], '#1971c2');
  group.add(pack);
  // голова, шапка с помпоном, очки
  group.add(stickSphere(0.12, [0, 1.6, 0.28], skin));
  group.add(stickSphere(0.13, [0, 1.67, 0.27], '#d9383a', [1, 0.8, 1]));
  group.add(stickSphere(0.04, [0, 1.78, 0.26], '#f2f4f8'));
  group.add(stickBox(0.2, 0.045, 0.04, [0, 1.61, 0.378], dark));
  // руки и палки: левая впереди, правая сзади
  const shoulderL: [number, number, number] = [-0.18, 1.4, 0.2];
  const elbowL: [number, number, number] = [-0.25, 1.22, 0.36];
  const handL: [number, number, number] = [-0.28, 1.1, 0.46];
  group.add(stickRod(shoulderL, elbowL, 0.05, suit));
  group.add(stickRod(elbowL, handL, 0.045, suit));
  group.add(stickSphere(0.05, handL, skin));
  group.add(stickRod(handL, [-0.32, 0.03, 0.74], 0.02, '#3a3f47'));
  group.add(stickBox(0.1, 0.03, 0.1, [-0.32, 0.08, 0.74], '#3a3f47'));
  const shoulderR: [number, number, number] = [0.18, 1.4, 0.2];
  const elbowR: [number, number, number] = [0.25, 1.2, 0.08];
  const handR: [number, number, number] = [0.28, 1.06, -0.02];
  group.add(stickRod(shoulderR, elbowR, 0.05, suit));
  group.add(stickRod(elbowR, handR, 0.045, suit));
  group.add(stickSphere(0.05, handR, skin));
  group.add(stickRod(handR, [0.32, 0.03, -0.56], 0.02, '#3a3f47'));
  group.add(stickBox(0.1, 0.03, 0.1, [0.32, 0.08, -0.56], '#3a3f47'));
  return group;
}

/** Лошадь с всадником. */
function buildHorseFigure(): THREE.Group {
  const group = new THREE.Group();
  const coat = '#8b5a2b';
  const mane = '#2b1d14';
  const rider = '#1971c2';
  const pants = '#2b3140';
  const skin = '#f1c27d';
  const saddle = '#4a2a1a';
  group.add(stickSphere(1, [0, 1.18, -0.05], coat, [0.36, 0.4, 0.92]));
  group.add(stickSphere(0.2, [0, 1.36, 0.5], coat, [1, 1.05, 1]));
  group.add(stickRod([0, 1.32, 0.5], [0, 1.78, 0.86], 0.17, coat));
  group.add(stickRod([0, 1.78, 0.86], [0, 1.62, 1.18], 0.14, coat));
  group.add(stickSphere(0.14, [0, 1.6, 1.2], coat, [1, 0.9, 1.1]));
  group.add(stickRod([-0.07, 1.9, 0.86], [-0.09, 2.04, 0.84], 0.03, coat));
  group.add(stickRod([0.07, 1.9, 0.86], [0.09, 2.04, 0.84], 0.03, coat));
  group.add(stickRod([0, 1.86, 0.8], [0, 1.44, 0.47], 0.055, mane));
  group.add(stickRod([0, 1.25, -0.95], [0, 0.72, -1.24], 0.055, mane));
  for (const side of [-1, 1]) {
    for (const z of [-0.62, 0.58]) {
      group.add(stickRod([side * 0.2, 1.02, z], [side * 0.2, 0.06, z], 0.065, coat));
      group.add(stickBox(0.14, 0.1, 0.16, [side * 0.2, 0.04, z], '#1d1712'));
    }
  }
  group.add(stickBox(0.46, 0.1, 0.5, [0, 1.59, 0], saddle));
  // всадник
  group.add(stickRod([0, 1.64, -0.02], [0, 2.08, 0.05], 0.09, rider));
  group.add(stickSphere(0.125, [0, 2.28, 0.12], skin));
  group.add(stickSphere(0.14, [0, 2.32, 0.1], '#1f2937', [1, 0.75, 1]));
  for (const side of [-1, 1]) {
    group.add(stickRod([side * 0.13, 2.04, 0.05], [side * 0.17, 1.82, 0.5], 0.045, rider));
    group.add(stickSphere(0.05, [side * 0.17, 1.82, 0.5], skin));
    group.add(stickRod([side * 0.12, 1.62, 0], [side * 0.34, 1.42, 0.18], 0.055, pants));
    group.add(stickRod([side * 0.34, 1.42, 0.18], [side * 0.36, 1.05, 0.1], 0.05, pants));
    group.add(stickBox(0.12, 0.08, 0.24, [side * 0.36, 1.03, 0.16], '#20242c'));
  }
  return group;
}

interface DriverFigure {
  group: THREE.Group;
  torso: THREE.Group;
  arms: THREE.Group[];
  legs: THREE.Group[];
}

/** Человечек-палочка: спина-жилет, тонкие палочки-руки/ноги; голова-колечко с кепкой рисуется билбордом. */
function buildDriverFigure(): DriverFigure {
  const limb = '#232b38';
  const vest = '#d7e64a';
  const mats = new Map<string, THREE.MeshLambertMaterial>();
  const mat = (color: string): THREE.MeshLambertMaterial => {
    let m = mats.get(color);
    if (!m) {
      m = new THREE.MeshLambertMaterial({ color });
      mats.set(color, m);
    }
    return m;
  };
  const stick = (
    a: [number, number, number], c: [number, number, number],
    radius: number, color: string,
  ): THREE.Mesh => {
    const va = new THREE.Vector3(...a);
    const vb = new THREE.Vector3(...c);
    const dir = new THREE.Vector3().subVectors(vb, va);
    const len = Math.max(0.01, dir.length());
    const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, len, 8), mat(color));
    mesh.position.copy(va).addScaledVector(dir, 0.5);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    return mesh;
  };

  const group = new THREE.Group();
  const legs: THREE.Group[] = [];
  for (const side of [-1, 1]) {
    const leg = new THREE.Group();
    leg.position.set(side * 0.075, 0.92, 0);
    leg.add(stick([0, 0, 0], [0, -0.90, 0], 0.037, limb));
    leg.add(stick([0, -0.90, -0.01], [0, -0.90, 0.15], 0.032, limb));
    group.add(leg);
    legs.push(leg);
  }

  const torso = new THREE.Group();
  torso.position.set(0, 0.92, 0);
  // Спина — одна палочка цвета жилета; чуть толще конечностей.
  torso.add(stick([0, 0, 0], [0, 0.54, 0], 0.045, vest));
  torso.add(stick([0, 0.54, 0], [0, 0.64, 0], 0.028, limb));
  const arms: THREE.Group[] = [];
  for (const side of [-1, 1]) {
    const arm = new THREE.Group();
    arm.position.set(side * 0.025, 0.48, 0);
    arm.add(stick([0, 0, 0], [0, -0.52, 0], 0.035, limb));
    torso.add(arm);
    arms.push(arm);
  }
  group.add(torso);
  return { group, torso, arms, legs };
}

/** Голова-колечко с кепкой для человечка-палочки (билборд к камере). */
function buildDriverHead(): THREE.Group {
  const group = new THREE.Group();
  const dark = new THREE.MeshLambertMaterial({ color: '#1f2a3a' });
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.115, 0.022, 8, 20), dark);
  group.add(ring);
  // Кепка: дуга-полукольцо сверху и козырёк-палочка.
  const cap = new THREE.Mesh(new THREE.TorusGeometry(0.14, 0.028, 8, 14, Math.PI * 0.72), dark);
  cap.rotation.z = Math.PI * 0.14;
  cap.position.y = 0.015;
  group.add(cap);
  const brim = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.19, 8), dark);
  brim.position.set(0.19, 0.065, 0);
  brim.rotation.z = Math.PI / 2 - 0.08;
  group.add(brim);
  return group;
}

/**
 * Объёмные детали поверх жёлтого автобуса: рога троллейбуса, токоприёмник трамвая,
 * надписи на бортах электробуса. Рисуются в three.js, как маршруты.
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
  /** Группа модели внутри holder — для наклона на рампах. */
  private modelPivot = new THREE.Group();
  /** Плоская проекция на земле для подземных участков (тоннели/метро). */
  private projectionGroup = new THREE.Group();
  private projectionMesh: THREE.Mesh;
  private projectionMat: THREE.MeshBasicMaterial;
  private projectionKey = '';
  private projectionGeo = new THREE.PlaneGeometry(1, 1);
  private clipPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  private label: THREE.Mesh;
  private labelTex: THREE.CanvasTexture;
  private labelUnit = 1;
  /** Модель транспорта как в «Транспорте»: кузов + окна/крыша/рога/токоприёмник (vertex colors). */
  private modelBody: THREE.Mesh;
  private modelDetails: THREE.Mesh;
  private modelBodyMat = new THREE.MeshBasicMaterial({
    vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  private modelDetailMat = new THREE.MeshBasicMaterial({ vertexColors: true });
  private modelGeometries = new Map<string, { body: THREE.BufferGeometry; details: THREE.BufferGeometry }>();
  private modelKey = '';
  /** Водитель, выходящий размяться на конечной остановке. */
  private driver: THREE.Group;
  /** Голова-колечко с кепкой: отдельный билборд к камере, следует за верхом туловища. */
  private driverHead: THREE.Group;
  private driverTorso: THREE.Group;
  private driverArms: THREE.Group[];
  private driverLegs: THREE.Group[];
  private driverBreak = false;
  private driverPresence = 0;
  private driverLastT = 0;
  /** Белые надписи «это электробус.» на левом и правом бортах (только у электробуса). */
  private sideLettering: THREE.Mesh[] = [];
  private roofLabel: THREE.Mesh;
  private roofLabelMat: THREE.MeshBasicMaterial;
  private roofLabelTex: THREE.CanvasTexture | null = null;
  private roofLabelText = '';
  private sideTex: THREE.CanvasTexture;
  private sideMat: THREE.MeshBasicMaterial;
  /** Цветные софиты спереди (если у маршрута есть теги цветов). */
  private ballOrbs: THREE.Mesh[] = [];
  /** 3D-фигурки не-ОТ маршрутов: велосипед, пешеход, турист, конь. */
  private bikeModel = new THREE.Group();
  private walkerModel = new THREE.Group();
  private walkerPlainModel = new THREE.Group();
  private hikerModel = new THREE.Group();
  private horseModel = new THREE.Group();
  private skierModel = new THREE.Group();
  private bikeWheels: THREE.Group[] = [];
  private walkerLimbs: FigureLimb[] = [];
  private walkerPlainLimbs: FigureLimb[] = [];
  private hikerLimbs: FigureLimb[] = [];
  private walkerTail: THREE.Group | null = null;
  /** Пешеход в одиночном просмотре: случайно чередуем «с собачкой» и «без собачки». */
  private walkerWithDog = true;
  private walkerNextSwitch = 0;

  constructor() {
    // Локально: X — восток, Y — вверх, Z — вперёд (север при heading=0).
    this.body.rotation.x = Math.PI / 2;
    this.root.add(this.body);
    this.body.add(this.holder);
    this.holder.add(this.modelPivot);
    this.scene.add(this.root);
    // Объёмное освещение для 3D-фигурок (Lambert): верх светлее, низ темнее — виден объём.
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x4a5261, 1.25));

    // Модель транспорта (кузов + окна/крыша/рога/токоприёмник) — та же геометрия,
    // что у моделек в общем режиме «Транспорт», в том же three-слое с шариками.
    this.modelBody = new THREE.Mesh(new THREE.BufferGeometry(), this.modelBodyMat);
    this.modelDetails = new THREE.Mesh(new THREE.BufferGeometry(), this.modelDetailMat);
    this.modelBody.visible = false;
    this.modelDetails.visible = false;
    this.modelBody.frustumCulled = false;
    this.modelDetails.frustumCulled = false;
    this.modelPivot.add(this.modelBody, this.modelDetails);

    // Плоская проекция подземного транспорта на поверхности земли (вид сверху).
    this.projectionMat = new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    });
    this.projectionMesh = new THREE.Mesh(this.projectionGeo, this.projectionMat);
    this.projectionMesh.rotation.x = Math.PI;
    this.projectionMesh.renderOrder = 4;
    this.projectionMesh.frustumCulled = false;
    this.projectionGroup.visible = false;
    this.projectionGroup.add(this.projectionMesh);
    this.scene.add(this.projectionGroup);

    const driverModel = buildDriverFigure();
    this.driver = driverModel.group;
    this.driverTorso = driverModel.torso;
    this.driverArms = driverModel.arms;
    this.driverLegs = driverModel.legs;
    this.driver.visible = false;
    this.holder.add(this.driver);
    this.driverHead = buildDriverHead();
    this.driverHead.visible = false;
    this.scene.add(this.driverHead);

    // Надпись на бортах электробуса: два плоских «декаля» чуть снаружи кузова,
    // ниже окон, читаются с обеих сторон (local X — вбок, Z — вперёд).
    this.sideTex = createEbusSideTexture();
    this.sideMat = createEbusSideMaterial(this.sideTex);
    const sideGeo = new THREE.PlaneGeometry(EBUS_SIDE_WIDTH, EBUS_SIDE_HEIGHT);
    for (const side of [-1, 1]) {
      const mesh = new THREE.Mesh(sideGeo, this.sideMat);
      // Надпись крупная, поверх окон и кузова, как на реальных московских электробусах.
      // Боковая полоса окон выступает до |x|=1.35, поэтому декаль чуть снаружи неё,
      // иначе окна перекрывают буквы.
      mesh.position.set(side * EBUS_SIDE_X, EBUS_SIDE_Y, 0);
      // Разворот подобран так, чтобы снаружи с каждой стороны текст читался слева направо.
      mesh.rotation.y = side > 0 ? -Math.PI / 2 : Math.PI / 2;
      mesh.renderOrder = 5;
      mesh.visible = false;
      this.holder.add(mesh);
      this.sideLettering.push(mesh);
    }

    // Номер маршрута на крыше транспорта.
    this.roofLabelTex = createRoofLabelTexture('');
    this.roofLabelMat = createRoofLabelMaterial(this.roofLabelTex);
    this.roofLabel = new THREE.Mesh(new THREE.PlaneGeometry(ROOF_LABEL_WIDTH, ROOF_LABEL_HEIGHT), this.roofLabelMat);
    this.roofLabel.rotation.x = Math.PI / 2;
    this.roofLabel.position.set(0, 3.02, 0);
    this.roofLabel.renderOrder = 10;
    this.roofLabel.visible = false;
    this.modelPivot.add(this.roofLabel);

    // 3D-фигурки из палочек для вело/пеших/конных маршрутов.
    const bike = buildBikeFigure();
    this.bikeModel.add(bike.group);
    this.bikeWheels = bike.wheels;
    const walker = buildWalkerFigure(false, true);
    this.walkerModel.add(walker.group);
    this.walkerLimbs = walker.limbs;
    this.walkerTail = walker.tail ?? null;
    const walkerPlain = buildWalkerFigure(false, false);
    this.walkerPlainModel.add(walkerPlain.group);
    this.walkerPlainLimbs = walkerPlain.limbs;
    const hiker = buildWalkerFigure(true);
    this.hikerModel.add(hiker.group);
    this.hikerLimbs = hiker.limbs;
    this.horseModel.add(buildHorseFigure());
    this.skierModel.add(buildSkierFigure());
    this.bikeModel.visible = false;
    this.walkerModel.visible = false;
    this.walkerPlainModel.visible = false;
    this.hikerModel.visible = false;
    this.horseModel.visible = false;
    this.skierModel.visible = false;
    this.holder.add(this.bikeModel, this.walkerModel, this.walkerPlainModel, this.hikerModel, this.horseModel, this.skierModel);

    // Два цветных шарика спереди без тёмной подложки (как у моделек в режиме «Транспорт»).
    const ballGeo = new THREE.SphereGeometry(1, 14, 10);
    for (let i = 0; i < 2; i++) {
      const orb = new THREE.Mesh(ballGeo, new THREE.MeshBasicMaterial({ color: 0xffffff }));
      orb.scale.setScalar(0.62);
      orb.position.set(0, 2.3, 6.9);
      orb.visible = false;
      this.modelPivot.add(orb);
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
    // 3D-модель на подземном участке отсекается плоскостью чуть ниже земли и плавно
    // уходит в портал; на поверхности остаётся плоская проекция транспорта.
    this.renderer.clippingPlanes = [this.clipPlane];
  }

  onRemove(): void {
    this.renderer?.dispose();
    this.labelTex.dispose();
    (this.label.geometry as THREE.BufferGeometry).dispose();
    for (const geo of this.modelGeometries.values()) {
      geo.body.dispose();
      geo.details.dispose();
    }
    this.modelGeometries.clear();
    this.modelBodyMat.dispose();
    this.modelDetailMat.dispose();
    this.sideTex.dispose();
    this.sideMat.dispose();
    this.sideLettering[0]?.geometry.dispose();
    (this.roofLabel.geometry as THREE.BufferGeometry).dispose();
    this.roofLabelMat.dispose();
    this.roofLabelTex?.dispose();
    this.projectionGeo.dispose();
    this.projectionMat.dispose();
  }

  private updateRoofLabel(text: string): void {
    const clean = text.trim();
    if (clean === this.roofLabelText) return;
    this.roofLabelText = clean;
    const next = createRoofLabelTexture(clean);
    this.roofLabelTex?.dispose();
    this.roofLabelTex = next;
    this.roofLabelMat.map = next;
    this.roofLabelMat.needsUpdate = true;
  }

  /** Показать детали для транспорта в точке; null — убрать. */
  setBus(
    lon: number | null,
    lat: number | null,
    heading: number,
    vehicle: VehicleKind | null = null,
    colors: string[] = [],
    bodyColor?: string,
    roofColor?: string,
    driverOut = false,
    roofText = '',
    altitude = 0,
  ): void {
    if (lon === null || lat === null || vehicle === null) {
      this.root.visible = false;
      this.label.visible = false;
      this.roofLabel.visible = false;
      this.walkerNextSwitch = 0;
      this.driverBreak = false;
      this.driverPresence = 0;
      this.driver.visible = false;
      this.driverHead.visible = false;
      this.modelPivot.rotation.x = 0;
      this.root.position.z = 0;
      this.projectionGroup.visible = false;
      this.projectionMat.opacity = 0;
      this.map?.triggerRepaint();
      return;
    }
    if (this.map) {
      const center = this.map.getCenter();
      this.origin = MercatorCoordinate.fromLngLat([center.lng, center.lat], 0);
    }
    const m = MercatorCoordinate.fromLngLat([lon, lat], 0);
    const unit = m.meterInMercatorCoordinateUnits();
    // Плоскость отсечения — на 1 м ниже поверхности: проекция на земле не отсекается.
    this.clipPlane.constant = unit;
    const figure = isFigureVehicle(vehicle);
    const trainKind = vehicle === 'subway' || vehicle === 'electric-train' || vehicle === 'train-electric' || vehicle === 'train-diesel' || vehicle === 'train-steam';
    const transport = vehicle === 'bus' || vehicle === 'trolleybus' || vehicle === 'tram' || vehicle === 'rail' || vehicle === 'subway' || vehicle === 'ebus' || trainKind;
    const extras = vehicle === 'trolleybus' || vehicle === 'tram' || vehicle === 'rail';
    const bodyPaint = bodyColor || '#f2c14b';
    this.modelPivot.rotation.x = 0;
    this.root.visible = transport || figure;
    this.modelBody.visible = transport;
    this.modelDetails.visible = transport;
    for (const mesh of this.sideLettering) mesh.visible = vehicle === 'ebus';
    this.updateRoofLabel(roofText);
    // У составов (электричка, локомотив с вагонами, метро) номер — на крыше второго вагона.
    const trainModelKind = vehicle === 'subway' || vehicle === 'electric-train' || vehicle === 'train-electric' || vehicle === 'train-diesel' || vehicle === 'train-steam'
      ? vehicle as 'subway' | 'electric-train' | 'train-electric' | 'train-diesel' | 'train-steam'
      : null;
    this.roofLabel.position.set(0, 3.02, trainModelKind ? trainCarCenterZ3D(trainModelKind, 1) : 0);
    this.roofLabel.visible = transport && roofText.trim() !== '';
    this.driverBreak = transport && driverOut;
    if (!this.driverBreak) {
      // Тронулись — водитель уже в кабине (не «едет» рядом с автобусом).
      this.driverPresence = 0;
      this.driver.visible = false;
      this.driverHead.visible = false;
    }
    if (transport) {
      const modelKind: TransitKind = vehicle === 'trolleybus' ? 'trolleybus'
        : trainModelKind ? trainModelKind
          : vehicle === 'tram' || vehicle === 'rail' ? (vehicle === 'rail' ? 'rail' : 'tram')
            : 'bus';
      const color = bodyPaint;
      const key = modelKind + '|' + color + '|' + (roofColor ?? '');
      let geo = this.modelGeometries.get(key);
      if (!geo) {
        geo = buildVehicleGeometry(modelKind, color, roofColor);
        this.modelGeometries.set(key, geo);
      }
      if (this.modelKey !== key) {
        this.modelBody.geometry = geo.body;
        this.modelDetails.geometry = geo.details;
        this.modelKey = key;
      }
    }
    this.bikeModel.visible = vehicle === 'bike';
    if (vehicle === 'walker') {
      const now = performance.now();
      if (this.walkerNextSwitch === 0) {
        this.walkerWithDog = Math.random() < 0.5;
        this.walkerNextSwitch = now + 7000 + Math.random() * 5000;
      } else if (now >= this.walkerNextSwitch) {
        this.walkerWithDog = !this.walkerWithDog;
        this.walkerNextSwitch = now + 7000 + Math.random() * 5000;
      }
      this.walkerModel.visible = this.walkerWithDog;
      this.walkerPlainModel.visible = !this.walkerWithDog;
    } else {
      this.walkerModel.visible = false;
      this.walkerPlainModel.visible = false;
    }
    this.hikerModel.visible = vehicle === 'hiker';
    this.horseModel.visible = vehicle === 'horse';
    this.skierModel.visible = vehicle === 'skier';
    this.root.position.set(m.x - this.origin.x, m.y - this.origin.y, altitude * unit);
    this.root.scale.setScalar(unit);
    this.holder.rotation.y = heading * Math.PI / 180;

    // Билборд над крышей больше не используем: надпись теперь белыми буквами на бортах.
    this.label.visible = false;
    // Софиты: только если у маршрута есть цветовые теги (colour / colour:route_bulb).
    // Один цвет — один шарик по центру; два (включая повторы) — два по краям.
    const palette = (colors ?? []).slice(0, 2);
    // Порядок цветов — слева направо при взгляде в лицо: слева для наблюдателя
    // это локальный +X (машина смотрит на север, наблюдатель — на юг).
    const xs = palette.length === 1 ? [0, 0] : [0.7, -0.7];
    for (let i = 0; i < 2; i++) {
      const show = i < palette.length;
      this.ballOrbs[i].visible = show;
      if (!show) continue;
      const x = xs[i];
      this.ballOrbs[i].position.x = x;
      // У составов — софиты на носу первого вагона (полудлина состава + запас).
      this.ballOrbs[i].position.z = trainModelKind ? trainTotalLength3D(trainModelKind) / 2 + 0.9 : 6.9;
      (this.ballOrbs[i].material as THREE.MeshBasicMaterial).color.set(palette[i]);
    }
    this.root.visible = transport || extras || figure || palette.length > 0;
    // Подземный транспорт (тоннель/метро): 3D-модель уходит под землю и отсекается
    // клип-плоскостью, а на поверхности едет плоская проекция с формой, цветом и софитами.
    const projectionKind = normalizeProjectionKind(vehicle);
    const depth = Math.max(0, -altitude);
    if (projectionKind && depth > 0.05) {
      const proj = getVehicleProjection(projectionKind, bodyPaint, roofColor, colors ?? []);
      if (this.projectionKey !== proj.key) {
        this.projectionKey = proj.key;
        this.projectionMat.map = proj.texture;
        this.projectionMat.needsUpdate = true;
      }
      this.projectionMesh.scale.set(proj.width, proj.length, 1);
      this.projectionGroup.scale.setScalar(unit);
      this.projectionGroup.rotation.z = heading * Math.PI / 180;
      this.projectionGroup.position.set(m.x - this.origin.x, m.y - this.origin.y, PROJECTION_SURFACE_LIFT * unit);
      this.projectionMat.opacity = projectionOpacityForDepth(depth);
      this.projectionGroup.visible = true;
    } else {
      this.projectionGroup.visible = false;
      this.projectionMat.opacity = 0;
    }
    this.map?.triggerRepaint();
  }

  render(_gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.renderer) return;
    const projection = new THREE.Matrix4().fromArray(options.defaultProjectionData.mainMatrix);
    const translation = new THREE.Matrix4().makeTranslation(this.origin.x, this.origin.y, this.origin.z);
    const vp = projection.multiply(translation);
    this.camera.projectionMatrix.copy(vp);
    // Билборд к камере по строкам матрицы проекции (как у фигурок в xmas3d).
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
    if (this.label.visible) this.label.quaternion.copy(facing);
    const t = performance.now() / 1000;
    // Водитель на конечной: выходит из-за борта, разминается (руки вверх, наклоны), затем прячется.
    if (this.root.visible && (this.driverBreak || this.driverPresence > 0)) {
      const dt = this.driverLastT > 0 ? Math.min(0.1, Math.max(0, t - this.driverLastT)) : 0;
      this.driverLastT = t;
      const target = this.driverBreak ? 1 : 0;
      const step = 2.2 * dt;
      this.driverPresence += Math.max(-step, Math.min(step, target - this.driverPresence));
      if (this.driverPresence <= 0.001) {
        this.driverPresence = 0;
        this.driver.visible = false;
        this.driverHead.visible = false;
      } else {
        this.driver.visible = true;
        const p = this.driverPresence;
        const ease = p * p * (3 - 2 * p);
        // Из двери у переднего борта — на площадку рядом с автобусом.
        const doorX = 1.42;
        const doorZ = 3.7;
        const standX = 2.15;
        const standZ = 2.55;
        this.driver.position.set(
          doorX + (standX - doorX) * ease,
          Math.abs(Math.sin(ease * Math.PI)) * 0.05,
          doorZ + (standZ - doorZ) * ease,
        );
        this.driver.rotation.y = -Math.PI / 2;
        const walking = 1 - Math.min(1, Math.max(0, (ease - 0.55) / 0.35));
        const stand = Math.min(1, Math.max(0, (ease - 0.8) / 0.2));
        // Спокойное потягивание: обе руки плавно поднимаются вверх «домиком» и опускаются.
        const breathe = 0.5 - 0.5 * Math.cos(t * 1.05);
        const armLift = stand * (0.12 + 2.35 * breathe);
        const walkSwing = Math.sin(t * 7) * 0.35 * walking;
        this.driverArms[0].rotation.z = -armLift + walkSwing;
        this.driverArms[1].rotation.z = armLift - walkSwing;
        this.driverLegs[0].rotation.x = walkSwing * 0.8;
        this.driverLegs[1].rotation.x = -walkSwing * 0.8;
        this.driverTorso.rotation.z = Math.sin(t * 0.7) * 0.08 * stand;
        this.driverTorso.rotation.x = Math.sin(t * 0.9) * 0.035 * stand;
        // Голова-колечко с кепкой: билборд в точке верха спины, всегда лицом к камере.
        this.driverTorso.updateWorldMatrix(true, false);
        const headPos = this.driverTorso.localToWorld(new THREE.Vector3(0, 0.68, 0));
        this.driverHead.visible = true;
        this.driverHead.position.copy(headPos);
        this.driverHead.scale.setScalar(this.root.scale.x);
        this.driverHead.quaternion.copy(facing);
      }
    } else if (this.driver.visible || this.driverHead.visible) {
      this.driver.visible = false;
      this.driverHead.visible = false;
      this.driverPresence = 0;
      this.driverLastT = 0;
    }
    if (this.bikeModel.visible) {
      for (const wheel of this.bikeWheels) wheel.rotation.x = t * 5;
    }
    if (this.walkerModel.visible) {
      for (const limb of this.walkerLimbs) limb.group.rotation.x = Math.sin(t * 6 + limb.phase) * limb.amp;
      if (this.walkerTail) this.walkerTail.rotation.y = Math.sin(t * 9) * 0.55;
    } else if (this.walkerPlainModel.visible) {
      for (const limb of this.walkerPlainLimbs) limb.group.rotation.x = Math.sin(t * 6 + limb.phase) * limb.amp;
    } else if (this.hikerModel.visible) {
      for (const limb of this.hikerLimbs) limb.group.rotation.x = Math.sin(t * 6 + limb.phase) * limb.amp;
    }
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}
