import * as THREE from 'three';

/** Размеры и положение декали «Это электробус.» на борту (метры, локально X вбок, Y вверх, Z вперёд). */
export const EBUS_SIDE_WIDTH = 8.2;
export const EBUS_SIDE_HEIGHT = 1.28;
export const EBUS_SIDE_X = 1.43;
export const EBUS_SIDE_Y = 1.75;

/**
 * Белая надпись «Это электробус.» как на московских электробусах: тонкий шрифт,
 * строчные буквы, точка в конце, поверх окон и кузова. Прозрачный фон + мягкая тень.
 */
export function createEbusSideTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 160;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 1024, 160);
    ctx.font = '300 144px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const spaced = ctx as CanvasRenderingContext2D & { letterSpacing?: string };
    if ('letterSpacing' in spaced) spaced.letterSpacing = '2px';
    ctx.shadowColor = 'rgba(8, 12, 18, 0.5)';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = '#ffffff';
    ctx.fillText('Это электробус.', 512, 84, 992);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Материал боковой декали: прозрачный, поверх кузова/окон, без записи в глубину. */
export function createEbusSideMaterial(tex: THREE.CanvasTexture): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    alphaTest: 0.01,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    toneMapped: false,
    side: THREE.DoubleSide,
  });
}

/** Размеры таблички с номером маршрута на крыше (метры). */
export const ROOF_LABEL_WIDTH = 2.1;
export const ROOF_LABEL_HEIGHT = 0.72;

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Тёмная табличка с номером маршрута для крыши транспорта. */
export function createRoofLabelTexture(text: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 160;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 512, 160);
    ctx.fillStyle = 'rgba(10, 16, 26, 0.86)';
    roundRectPath(ctx, 16, 18, 480, 124, 22);
    ctx.fill();
    ctx.lineWidth = 6;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.stroke();
    ctx.font = 'bold 102px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 10;
    ctx.strokeStyle = 'rgba(6, 10, 18, 0.85)';
    ctx.strokeText(text, 256, 84, 448);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, 256, 84, 448);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

export function createRoofLabelMaterial(tex: THREE.CanvasTexture): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    depthTest: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    toneMapped: false,
    side: THREE.DoubleSide,
  });
}
