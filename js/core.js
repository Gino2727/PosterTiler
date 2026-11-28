// Geometría y reglas del mosaico. Sin DOM: se puede probar con Node.
// Todas las medidas están en mm, con el origen arriba a la izquierda.
// Los nombres y valores de los ajustes coinciden con la versión de escritorio (.ptiler).

export const PAPERS = {
  'A4': [210, 297], 'A3': [297, 420], 'A5': [148, 210], 'A2': [420, 594],
  'Carta': [215.9, 279.4], 'Oficio / Legal': [215.9, 355.6],
  'Tabloide': [279.4, 431.8], 'Personalizado': null,
};

export const MODE_CUT = 'Recortar y pegar';
export const MODE_FRAME = 'Con marco';
export const MODE_BLEED = 'Sin márgenes';

export const DEFAULTS = Object.freeze({
  paper: 'A4', custom_w: 210, custom_h: 297, orientation: 'Vertical',
  rows: 2, cols: 2, mode: MODE_CUT, margin: 7, overlap: 10,
  fit: 'Ajustar', zoom: 1, off_x: 0, off_y: 0, background: '#ffffff',
  rotation: 0, flip_h: false, flip_v: false, grayscale: false,
  brightness: 1, contrast: 1, saturation: 1, sharpness: 1,
  excluded: [], skip_blank: true, order: 'Por filas',
  cut_marks: true, glue_marks: true, labels: true, guide: 'Al final',
  dpi: 300, quality: 92, lossless: false,
  wall_w: 320, wall_h: 250, poster_bottom: 100, poster_pos: 0.5, wall_color: '#e9e3d8',
});

const ENUMS = {
  paper: Object.keys(PAPERS),
  orientation: ['Vertical', 'Horizontal'],
  mode: [MODE_CUT, MODE_FRAME, MODE_BLEED],
  fit: ['Ajustar', 'Rellenar', 'Estirar'],
  order: ['Por filas', 'Por columnas'],
  guide: ['Al final', 'Al principio', 'No incluir'],
  rotation: [0, 90, 180, 270],
};

export const LIMITS = {
  custom_w: [50, 2000], custom_h: [50, 2000], rows: [1, 30], cols: [1, 30],
  margin: [0, 50], overlap: [0, 60], zoom: [0.01, 100], off_x: [-100, 100], off_y: [-100, 100],
  brightness: [0.3, 2], contrast: [0, 2], saturation: [0, 2], sharpness: [0, 2],
  dpi: [72, 600], quality: [60, 100],
  wall_w: [50, 3000], wall_h: [50, 1000], poster_bottom: [0, 900], poster_pos: [0, 1],
};

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Valida datos externos (proyectos, preferencias): lo que no sea válido vuelve al valor inicial. */
export function sanitizeSettings(data) {
  const out = { ...DEFAULTS, excluded: [] };
  if (!data || typeof data !== 'object') return out;
  for (const [key, def] of Object.entries(DEFAULTS)) {
    if (!Object.hasOwn(data, key)) continue;
    const v = data[key];
    if (key === 'excluded') {
      if (Array.isArray(v)) out.excluded = v.filter(k => typeof k === 'string' && /^\d{1,2},\d{1,2}$/.test(k)).slice(0, 900);
    } else if (ENUMS[key]) {
      if (ENUMS[key].includes(v)) out[key] = v;
    } else if (typeof def === 'number') {
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = LIMITS[key] ? clamp(v, ...LIMITS[key]) : v;
    } else if (typeof def === 'boolean') {
      if (typeof v === 'boolean') out[key] = v;
    } else if (key === 'background' || key === 'wall_color') {
      if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) out[key] = v;
    }
  }
  out.rows = Math.round(out.rows);
  out.cols = Math.round(out.cols);
  return out;
}

export class Layout {
  constructor(s, imgSize = null) {
    this.s = s;
    const size = PAPERS[s.paper] || [s.custom_w, s.custom_h];
    const short = Math.min(...size), long = Math.max(...size);
    [this.pageW, this.pageH] = s.orientation === 'Vertical' ? [short, long] : [long, short];
    const limit = Math.min(this.pageW, this.pageH) / 2 - 10;
    this.margin = s.mode === MODE_BLEED ? 0 : clamp(s.margin, 0, limit);
    this.tileW = this.pageW - 2 * this.margin;
    this.tileH = this.pageH - 2 * this.margin;
    const maxOverlap = Math.min(this.tileW, this.tileH) / 2;
    this.overlap = s.mode === MODE_FRAME ? 0 : clamp(s.overlap, 0, maxOverlap);
    this.stepX = this.tileW - this.overlap;
    this.stepY = this.tileH - this.overlap;
    this.width = s.cols * this.tileW - (s.cols - 1) * this.overlap;
    this.height = s.rows * this.tileH - (s.rows - 1) * this.overlap;
    this.imgSize = imgSize;
    this.imgRect = imgSize ? this.#imageRect() : null;
  }

  #imageRect() {
    const [iw, ih] = this.imgSize, s = this.s;
    let w = this.width, h = this.height;
    if (s.fit !== 'Estirar') {
      const pick = s.fit === 'Rellenar' ? Math.max : Math.min;
      const scale = pick(this.width / iw, this.height / ih);
      w = iw * scale; h = ih * scale;
    }
    w *= s.zoom; h *= s.zoom;
    return {
      x: (this.width - w) / 2 + s.off_x * this.width,
      y: (this.height - h) / 2 + s.off_y * this.height,
      w, h,
    };
  }

  tileRect(r, c) {
    return { x: c * this.stepX, y: r * this.stepY, w: this.tileW, h: this.tileH };
  }

  /** Parte de la imagen visible en la hoja (r, c), en mm del póster. */
  intersection(r, c) {
    if (!this.imgRect) return null;
    const t = this.tileRect(r, c), i = this.imgRect;
    const x0 = Math.max(t.x, i.x), y0 = Math.max(t.y, i.y);
    const x1 = Math.min(t.x + t.w, i.x + i.w), y1 = Math.min(t.y + t.h, i.y + i.h);
    return x1 - x0 > 0.5 && y1 - y0 > 0.5 ? { x0, y0, x1, y1 } : null;
  }

  isExcluded(r, c) { return this.s.excluded.includes(`${r},${c}`); }

  /** Hojas a imprimir como [fila, columna], ya ordenadas. */
  pages() {
    const cells = [];
    const byCols = this.s.order === 'Por columnas';
    const outer = byCols ? this.s.cols : this.s.rows, inner = byCols ? this.s.rows : this.s.cols;
    for (let a = 0; a < outer; a++) {
      for (let b = 0; b < inner; b++) cells.push(byCols ? [b, a] : [a, b]);
    }
    return cells.filter(([r, c]) => !this.isExcluded(r, c) &&
      !(this.s.skip_blank && this.imgRect && !this.intersection(r, c)));
  }

  effectiveDpi() {
    if (!this.imgRect) return 0;
    return Math.min(this.imgSize[0] / (this.imgRect.w / 25.4), this.imgSize[1] / (this.imgRect.h / 25.4));
  }

  /** Tamaño del cartel montado (con marco se juntan las hojas completas). */
  physicalSize() {
    return this.s.mode === MODE_FRAME
      ? [this.s.cols * this.pageW, this.s.rows * this.pageH]
      : [this.width, this.height];
  }
}

export function tileName(r, c) {
  let letters = '', n = r + 1;
  while (n) {
    const rem = (n - 1) % 26;
    n = Math.floor((n - 1) / 26);
    letters = String.fromCharCode(65 + rem) + letters;
  }
  return `${letters}${c + 1}`;
}

/** Marcas de una hoja en mm de página. Las usan el PDF, los PNG y la vista previa. */
export function pageMarks(lay, r, c, label) {
  const s = lay.s, m = lay.margin, lines = [], texts = [];
  const right = m + lay.tileW, bottom = m + lay.tileH;
  if (m >= 2) {
    const end = m - 0.8; // las marcas no invaden la imagen
    const vertical = (x, dashed = false) => lines.push(
      { x1: x, y1: 0, x2: x, y2: end, dashed },
      { x1: x, y1: lay.pageH - end, x2: x, y2: lay.pageH, dashed });
    const horizontal = (y, dashed = false) => lines.push(
      { x1: 0, y1: y, x2: end, y2: y, dashed },
      { x1: lay.pageW - end, y1: y, x2: lay.pageW, y2: y, dashed });
    if (s.mode === MODE_CUT) {
      if (s.cut_marks) { // solo los bordes que hay que cortar
        if (c > 0) vertical(m);
        if (r > 0) horizontal(m);
      }
      if (s.glue_marks && lay.overlap > 0) { // hasta dónde llega la hoja siguiente
        if (c < s.cols - 1) vertical(right - lay.overlap, true);
        if (r < s.rows - 1) horizontal(bottom - lay.overlap, true);
      }
    } else if (s.mode === MODE_FRAME && s.cut_marks) {
      vertical(m); vertical(right); horizontal(m); horizontal(bottom);
    }
  }
  if (s.labels && m >= 4 && label) {
    texts.push({ x: lay.pageW / 2, y: lay.pageH - m / 2, text: label, size: Math.min(3, m * 0.55) });
  }
  return { lines, texts };
}

/** Hojas necesarias para que la imagen mida `target` mm de ancho o alto. */
export function planTargetSize(s, imgSize, target, side) {
  const [iw, ih] = imgSize;
  const [w, h] = side === 'width' ? [target, target * ih / iw] : [target * iw / ih, target];
  let best = null;
  for (const orientation of ['Vertical', 'Horizontal']) {
    const lay = new Layout({ ...s, orientation });
    const cols = Math.max(1, Math.ceil((w - lay.overlap) / lay.stepX - 1e-6));
    const rows = Math.max(1, Math.ceil((h - lay.overlap) / lay.stepY - 1e-6));
    if (!best || rows * cols < best.rows * best.cols) best = { orientation, rows, cols };
  }
  if (best.rows > 30 || best.cols > 30) return null;
  const base = { ...s, ...best, fit: 'Ajustar', zoom: 1, off_x: 0, off_y: 0, excluded: [] };
  const zoom = w / new Layout(base, imgSize).imgRect.w;
  const lay = new Layout({ ...base, zoom }, imgSize);
  // Anclar arriba a la izquierda ahorra recortes
  return {
    ...base, zoom,
    off_x: -(lay.width - lay.imgRect.w) / 2 / lay.width,
    off_y: -(lay.height - lay.imgRect.h) / 2 / lay.height,
  };
}
