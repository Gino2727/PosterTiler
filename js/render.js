// Procesado de imagen y dibujo en <canvas>.
import { pageMarks } from './core.js';

const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// Los navegadores limitan el tamaño de un canvas (iOS es el más estricto)
export const maxCanvasPixels = () => (isIOS() ? 16e6 : 40e6);

export function makeCanvas(w, h) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w));
  canvas.height = Math.max(1, Math.round(h));
  return canvas;
}

function context(canvas, options) {
  const ctx = canvas.getContext('2d', options);
  if (!ctx) throw new Error('canvas');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

/** Copia de la imagen con giro y espejos aplicados, limitada a `maxPixels`. */
export function orientImage(source, sw, sh, s, maxPixels = maxCanvasPixels()) {
  const scale = Math.min(1, Math.sqrt(maxPixels / (sw * sh)));
  const w = sw * scale, h = sh * scale;
  const turned = s.rotation % 180 !== 0;
  const canvas = makeCanvas(turned ? h : w, turned ? w : h);
  const ctx = context(canvas);
  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.scale(s.flip_h ? -1 : 1, s.flip_v ? -1 : 1);
  ctx.rotate(s.rotation * Math.PI / 180);
  const dw = turned ? canvas.height : canvas.width, dh = turned ? canvas.width : canvas.height;
  ctx.drawImage(source, -dw / 2, -dh / 2, dw, dh);
  return canvas;
}

export function resizeCanvas(source, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(source.width, source.height));
  const canvas = makeCanvas(source.width * scale, source.height * scale);
  context(canvas).drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export const needsColor = s => s.grayscale || [s.brightness, s.contrast, s.saturation, s.sharpness]
  .some(v => Math.abs(v - 1) > 0.001);

const luma = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

/** Gris medio de toda la imagen. Se calcula una sola vez para que el contraste no cree costuras. */
export function meanLuma(canvas, s) {
  const small = resizeCanvas(canvas, 256);
  const d = context(small, { willReadFrequently: true }).getImageData(0, 0, small.width, small.height).data;
  let sum = 0, n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    sum += luma(d[i], d[i + 1], d[i + 2]); n++;
  }
  return Math.min(255, (n ? sum / n : 128) * s.brightness);
}

/** Aplica los ajustes de color sobre el propio canvas (el canal alfa no cambia). */
export function applyColor(canvas, s, mean) {
  if (!needsColor(s)) return canvas;
  const ctx = context(canvas, { willReadFrequently: true });
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = image.data;
  const clip = v => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i], g = d[i + 1], b = d[i + 2];
    if (s.grayscale) r = g = b = luma(r, g, b);
    r = clip(r * s.brightness); g = clip(g * s.brightness); b = clip(b * s.brightness);
    r = clip(mean + (r - mean) * s.contrast);
    g = clip(mean + (g - mean) * s.contrast);
    b = clip(mean + (b - mean) * s.contrast);
    const y = luma(r, g, b);
    d[i] = y + (r - y) * s.saturation;
    d[i + 1] = y + (g - y) * s.saturation;
    d[i + 2] = y + (b - y) * s.saturation;
  }
  if (Math.abs(s.sharpness - 1) > 0.001) sharpen(d, canvas.width, canvas.height, s.sharpness);
  ctx.putImageData(image, 0, 0);
  return canvas;
}

function sharpen(d, w, h, amount) {
  const src = new Uint8ClampedArray(d);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      for (let k = 0; k < 3; k++) {
        const p = i + k, row = w * 4;
        const smooth = (src[p - row - 4] + src[p - row] + src[p - row + 4] + src[p - 4] +
          5 * src[p] + src[p + 4] + src[p + row - 4] + src[p + row] + src[p + row + 4]) / 13;
        d[p] = smooth + (src[p] - smooth) * amount;
      }
    }
  }
}

/**
 * Recorta la porción de una hoja. Devuelve {canvas, x, y, w, h} (mm relativos al área
 * imprimible). El canvas ya tiene fondo y color. No amplía sobre la resolución original.
 */
export function tileBitmap(img, lay, r, c, dpi, mean) {
  const inter = lay.intersection(r, c);
  if (!inter) return null;
  const { x0, y0, x1, y1 } = inter, rect = lay.imgRect;
  const sx = img.width / rect.w, sy = img.height / rect.h;
  const bx = Math.max(0, (x0 - rect.x) * sx), by = Math.max(0, (y0 - rect.y) * sy);
  const bw = Math.min(img.width, (x1 - rect.x) * sx) - bx;
  const bh = Math.min(img.height, (y1 - rect.y) * sy) - by;
  let w = Math.max(1, Math.min((x1 - x0) / 25.4 * dpi, bw));
  let h = Math.max(1, Math.min((y1 - y0) / 25.4 * dpi, bh));
  const shrink = Math.min(1, Math.sqrt(16e6 / (w * h)));
  const part = makeCanvas(w * shrink, h * shrink);
  context(part, { willReadFrequently: needsColor(lay.s) })
    .drawImage(img, bx, by, bw, bh, 0, 0, part.width, part.height);
  applyColor(part, lay.s, mean);
  const canvas = makeCanvas(part.width, part.height);
  const ctx = context(canvas);
  ctx.fillStyle = lay.s.background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(part, 0, 0);
  part.width = part.height = 0; // libera memoria cuanto antes
  const t = lay.tileRect(r, c);
  return { canvas, x: x0 - t.x, y: y0 - t.y, w: x1 - x0, h: y1 - y0 };
}

/** Hoja completa como canvas (vista previa y exportación PNG). */
export function renderPage(img, lay, r, c, label, dpi, mean) {
  const k = Math.min(dpi / 25.4, Math.sqrt(maxCanvasPixels() / (lay.pageW * lay.pageH)));
  const page = makeCanvas(lay.pageW * k, lay.pageH * k);
  const ctx = context(page);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, page.width, page.height);
  const m = lay.margin;
  ctx.fillStyle = lay.s.background;
  ctx.fillRect(m * k, m * k, lay.tileW * k, lay.tileH * k);
  const tile = tileBitmap(img, lay, r, c, k * 25.4, mean);
  if (tile) ctx.drawImage(tile.canvas, (m + tile.x) * k, (m + tile.y) * k, tile.w * k, tile.h * k);
  const marks = pageMarks(lay, r, c, label);
  ctx.lineWidth = Math.max(1, 0.2 * k);
  for (const line of marks.lines) {
    ctx.strokeStyle = line.dashed ? '#555555' : '#000000';
    ctx.setLineDash(line.dashed ? [1.2 * k, k] : []);
    ctx.beginPath();
    ctx.moveTo(line.x1 * k, line.y1 * k);
    ctx.lineTo(line.x2 * k, line.y2 * k);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.fillStyle = '#444444';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const t of marks.texts) {
    ctx.font = `${t.size * k}px system-ui, sans-serif`;
    ctx.fillText(t.text, t.x * k, t.y * k);
  }
  return page;
}

/** Miniatura del póster completo. `img` ya debe tener el color aplicado. */
export function renderPoster(img, lay, maxSide = 1200, { omitColor = null } = {}) {
  const k = maxSide / Math.max(lay.width, lay.height);
  const out = makeCanvas(lay.width * k, lay.height * k);
  const ctx = context(out);
  const paint = () => {
    ctx.fillStyle = lay.s.background;
    ctx.fillRect(0, 0, out.width, out.height);
    const i = lay.imgRect;
    ctx.drawImage(img, i.x * k, i.y * k, i.w * k, i.h * k);
  };
  paint();
  if (omitColor) { // en la pared: las hojas excluidas dejan ver la pared
    ctx.fillStyle = omitColor;
    for (let r = 0; r < lay.s.rows; r++) {
      for (let c = 0; c < lay.s.cols; c++) {
        if (!lay.isExcluded(r, c)) continue;
        const t = lay.tileRect(r, c);
        ctx.fillRect(t.x * k, t.y * k, t.w * k, t.h * k);
      }
    }
    // Los solapes de las hojas que sí se imprimen vuelven a verse
    ctx.save();
    ctx.beginPath();
    for (const [r, c] of lay.pages()) {
      const t = lay.tileRect(r, c);
      ctx.rect(t.x * k, t.y * k, t.w * k, t.h * k);
    }
    ctx.clip();
    paint();
    ctx.restore();
  }
  return out;
}

export function canvasToBytes(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) reject(new Error('canvas'));
      else blob.arrayBuffer().then(buf => resolve(new Uint8Array(buf)), reject);
    }, type, quality);
  });
}
