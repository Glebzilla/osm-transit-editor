import * as THREE from 'three';

/** Размеры и положение декали «Это электробус.» на борту (метры, локально X вбок, Y вверх, Z вперёд). */
export const EBUS_SIDE_WIDTH = 8.2;
export const EBUS_SIDE_HEIGHT = 1.28;
export const EBUS_SIDE_X = 1.37;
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
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: false,
    side: THREE.DoubleSide,
  });
}
