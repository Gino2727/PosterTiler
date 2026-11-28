// Generación del PDF y del ZIP con PNG. Usa las bibliotecas de /vendor (variables globales).
import { MODE_CUT, MODE_FRAME, pageMarks, tileName } from './core.js';
import { applyColor, canvasToBytes, renderPage, renderPoster, resizeCanvas, tileBitmap } from './render.js';

const PT = 72 / 25.4;

export class Cancelled extends Error {}

const nextFrame = () => new Promise(resolve => setTimeout(resolve, 0));

function hexColor(hex) {
  const n = parseInt(hex.slice(1), 16);
  return window.PDFLib.rgb((n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

async function drawGuide(doc, fonts, img, lay, pages, mean, t) {
  const { rgb } = window.PDFLib;
  const W = lay.pageW, H = lay.pageH;
  const page = doc.addPage([W * PT, H * PT]);
  const pad = Math.max(10, lay.margin);
  const base = Math.min(1, Math.min(W, H) / 210);
  const black = rgb(0, 0, 0);
  const text = (x, y, value, size = 10, font = fonts.regular) => {
    const max = (W - x - pad) * PT;
    const fitted = Math.min(size * base, size * base * max / font.widthOfTextAtSize(value, size * base));
    page.drawText(value, { x: x * PT, y: (H - y) * PT, size: fitted, font, color: black });
  };
  const line = (x1, y1, x2, y2, thickness = 0.8) => page.drawLine({
    start: { x: x1 * PT, y: (H - y1) * PT }, end: { x: x2 * PT, y: (H - y2) * PT }, thickness, color: black });

  text(pad, pad + 6 * base, t('guide.title'), 18, fonts.bold);
  const [pw, ph] = lay.physicalSize();
  text(pad, pad + 13 * base, t('guide.summary', {
    w: (pw / 10).toFixed(1), h: (ph / 10).toFixed(1), n: pages.length,
    paper: t(`paper.${lay.s.paper}`), orientation: t(`orientation.${lay.s.orientation}`).toLowerCase(),
    mode: t(`mode.${lay.s.mode}`),
  }));

  const top = pad + 18 * base;
  const availW = W - 2 * pad, availH = H - top - pad - 48 * base;
  const k = Math.min(availW / lay.width, availH / lay.height);
  const mw = lay.width * k, mh = lay.height * k, left = (W - mw) / 2;
  const colored = applyColor(resizeCanvas(img, 1000), lay.s, mean);
  const thumb = await doc.embedJpg(await canvasToBytes(renderPoster(colored, lay, 1000), 'image/jpeg', 0.85));
  page.drawImage(thumb, { x: left * PT, y: (H - top - mh) * PT, width: mw * PT, height: mh * PT });

  const numbers = new Map(pages.map(([r, c], i) => [`${r},${c}`, i + 1]));
  for (let r = 0; r < lay.s.rows; r++) {
    for (let c = 0; c < lay.s.cols; c++) {
      const cw = c < lay.s.cols - 1 ? lay.stepX : lay.tileW;
      const ch = r < lay.s.rows - 1 ? lay.stepY : lay.tileH;
      const x = left + c * lay.stepX * k, y = top + r * lay.stepY * k, w = cw * k, h = ch * k;
      page.drawRectangle({ x: x * PT, y: (H - y - h) * PT, width: w * PT, height: h * PT,
        borderColor: rgb(0.15, 0.15, 0.15), borderWidth: 0.5 });
      const n = numbers.get(`${r},${c}`);
      const label = `${tileName(r, c)} (${n ?? '-'})`;
      const size = Math.max(2, Math.min(10, w * PT / 5));
      const tw = fonts.bold.widthOfTextAtSize(label, size);
      const cx = (x + w / 2) * PT, cy = (H - y - h / 2) * PT;
      page.drawRectangle({ x: cx - tw / 2 - 2, y: cy - size / 2 - 1, width: tw + 4, height: size + 2, color: rgb(1, 1, 1) });
      page.drawText(label, { x: cx - tw / 2, y: cy - size / 3, size, font: fonts.bold, color: black });
    }
  }

  const kind = lay.s.mode === MODE_CUT ? 'cut' : lay.s.mode === MODE_FRAME ? 'frame' : 'bleed';
  const y = H - pad - 40 * base;
  [t('guide.print'), t(`guide.${kind}1`), t(`guide.${kind}2`)]
    .forEach((step, i) => text(pad, y + i * 6 * base, step, 9.5));

  const length = W - 2 * pad >= 100 ? 100 : 50;
  const ry = H - pad - 8 * base;
  line(pad, ry, pad + length, ry);
  for (let i = 0; i <= length; i += 10) line(pad + i, ry, pad + i, ry - (i % 50 === 0 ? 3 : 1.8));
  text(pad, ry + 5 * base, t('guide.ruler', { n: length }), 8.5);
}

/** Devuelve {bytes, count}. */
export async function buildPdf({ img, lay, mean, t, onProgress, isCancelled }) {
  const { PDFDocument, StandardFonts, PrintScaling, rgb } = window.PDFLib;
  const s = lay.s, pages = lay.pages();
  if (!pages.length) throw new Error(t('error.noPages'));
  const doc = await PDFDocument.create();
  doc.setTitle(t('guide.docTitle'));
  doc.setCreator('PosterTiler');
  // Pide al visor que no reescale al imprimir
  doc.catalog.getOrCreateViewerPreferences().setPrintScaling(PrintScaling.None);
  const fonts = {
    regular: await doc.embedFont(StandardFonts.Helvetica),
    bold: await doc.embedFont(StandardFonts.HelveticaBold),
  };
  if (s.guide === 'Al principio') await drawGuide(doc, fonts, img, lay, pages, mean, t);
  const m = lay.margin, H = lay.pageH;
  for (let i = 0; i < pages.length; i++) {
    if (isCancelled?.()) throw new Cancelled();
    const [r, c] = pages[i];
    const page = doc.addPage([lay.pageW * PT, H * PT]);
    if (s.background.toLowerCase() !== '#ffffff') {
      page.drawRectangle({ x: m * PT, y: m * PT, width: lay.tileW * PT, height: lay.tileH * PT, color: hexColor(s.background) });
    }
    const tile = tileBitmap(img, lay, r, c, s.dpi, mean);
    if (tile) {
      const bytes = await canvasToBytes(tile.canvas, s.lossless ? 'image/png' : 'image/jpeg', s.quality / 100);
      const embedded = s.lossless ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
      page.drawImage(embedded, { x: (m + tile.x) * PT, y: (H - m - tile.y - tile.h) * PT, width: tile.w * PT, height: tile.h * PT });
      tile.canvas.width = tile.canvas.height = 0;
    }
    const label = t('page.label', { name: tileName(r, c), n: i + 1, total: pages.length, row: r + 1, col: c + 1 });
    const marks = pageMarks(lay, r, c, label);
    for (const l of marks.lines) {
      page.drawLine({ start: { x: l.x1 * PT, y: (H - l.y1) * PT }, end: { x: l.x2 * PT, y: (H - l.y2) * PT },
        thickness: 0.5, color: rgb(0, 0, 0), dashArray: l.dashed ? [3, 2] : undefined });
    }
    for (const x of marks.texts) {
      const size = x.size * PT;
      page.drawText(x.text, { x: x.x * PT - fonts.regular.widthOfTextAtSize(x.text, size) / 2,
        y: (H - x.y) * PT - size / 3, size, font: fonts.regular, color: rgb(0.25, 0.25, 0.25) });
    }
    onProgress?.((i + 1) / pages.length);
    await nextFrame();
  }
  if (s.guide === 'Al final') await drawGuide(doc, fonts, img, lay, pages, mean, t);
  return { bytes: await doc.save(), count: pages.length };
}

/** ZIP con una imagen PNG por hoja. Devuelve {bytes, count}. */
export async function buildPngZip({ img, lay, mean, t, onProgress, isCancelled }) {
  const pages = lay.pages();
  if (!pages.length) throw new Error(t('error.noPages'));
  const files = {};
  for (let i = 0; i < pages.length; i++) {
    if (isCancelled?.()) throw new Cancelled();
    const [r, c] = pages[i];
    const label = t('page.label', { name: tileName(r, c), n: i + 1, total: pages.length, row: r + 1, col: c + 1 });
    const canvas = renderPage(img, lay, r, c, label, lay.s.dpi, mean);
    files[`${t('file.sheet')}_${String(i + 1).padStart(3, '0')}_${tileName(r, c)}.png`] =
      await canvasToBytes(canvas, 'image/png');
    canvas.width = canvas.height = 0;
    onProgress?.((i + 1) / pages.length);
    await nextFrame();
  }
  return { bytes: window.fflate.zipSync(files, { level: 0 }), count: pages.length };
}
