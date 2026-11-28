// Interfaz de usuario.
import { DEFAULTS, LIMITS, Layout, MODE_FRAME, clamp, planTargetSize, sanitizeSettings, tileName } from './core.js';
import { applyColor, maxCanvasPixels, meanLuma, needsColor, orientImage, renderPage, renderPoster, resizeCanvas } from './render.js';
import { Cancelled, buildPdf, buildPngZip } from './export.js';
import { translator } from './i18n.js';

const $ = id => document.getElementById(id);
const $$ = selector => [...document.querySelectorAll(selector)];
const UNITS = { mm: 1, cm: 10, in: 25.4 };
const MAX_FILE = 80 * 1024 * 1024;
// Preferencias que se recuerdan entre visitas (lo propio de cada imagen no)
const PREFS = ['paper', 'custom_w', 'custom_h', 'mode', 'margin', 'overlap', 'order', 'cut_marks', 'glue_marks',
  'labels', 'guide', 'skip_blank', 'dpi', 'quality', 'lossless', 'wall_w', 'wall_h', 'wall_color'];

// El almacenamiento puede estar bloqueado (modo privado, etc.)
const store = {
  get(key) { try { return localStorage.getItem(`postertiler.${key}`); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(`postertiler.${key}`, value); } catch { /* sin memoria */ } },
};

function loadPrefs() {
  try {
    const saved = sanitizeSettings(JSON.parse(store.get('prefs') || '{}'));
    return { ...DEFAULTS, excluded: [], ...Object.fromEntries(PREFS.map(k => [k, saved[k]])) };
  } catch {
    return sanitizeSettings({});
  }
}

const state = {
  s: loadPrefs(),
  source: null,        // {image, width, height, blob, name}
  oriented: null, orientedKey: '', sheetSource: null, preview: null, previewKey: '', mean: 128,
  history: [], hindex: 0, commitTimer: 0,
  view: 'poster', viewZoom: 1, pan: { x: 0, y: 0 }, page: 0, geom: null,
  busy: false, cancel: false, pendingProject: false, redrawQueued: false,
};

let lang = store.get('lang') || (navigator.language?.startsWith('es') ? 'es' : 'en');
let t = translator(lang);
let lastStatus = { key: 'status.start' };

const canvas = $('preview');
const ctx = canvas.getContext('2d');

// ───────────── Estado, historial y controles ─────────────
const snapshot = () => JSON.stringify(state.s);

function resetHistory() {
  state.history = [snapshot()];
  state.hindex = 0;
  updateButtons();
}

function commit() {
  clearTimeout(state.commitTimer);
  state.commitTimer = 0;
  const snap = snapshot();
  if (snap !== state.history[state.hindex]) {
    state.history = [...state.history.slice(0, state.hindex + 1), snap].slice(-100);
    state.hindex = state.history.length - 1;
  }
  store.set('prefs', JSON.stringify(Object.fromEntries(PREFS.map(k => [k, state.s[k]]))));
  updateButtons();
}

function changed() {
  requestDraw();
  clearTimeout(state.commitTimer);
  state.commitTimer = setTimeout(commit, 450);
}

function step(delta) {
  commit();
  const next = state.hindex + delta;
  if (next < 0 || next >= state.history.length) return;
  state.hindex = next;
  state.s = sanitizeSettings(JSON.parse(state.history[next]));
  syncControls();
  updateButtons();
  requestDraw();
}

function updateButtons() {
  $('btnUndo').disabled = state.hindex <= 0;
  $('btnRedo').disabled = state.hindex >= state.history.length - 1;
  $('btnPdf').disabled = $('btnPng').disabled = state.busy || !state.source;
}

function syncControls() {
  for (const el of $$('[data-setting]')) {
    const value = state.s[el.dataset.setting];
    if (el.type === 'checkbox') el.checked = value;
    else el.value = String(value);
  }
  for (const el of $$('[data-output]')) {
    const key = el.dataset.output, value = state.s[key];
    el.textContent = key === 'quality' ? String(value) : `${Math.round(value * 100)} %`;
  }
  $('customPaper').hidden = state.s.paper !== 'Personalizado';
  $('modeHelp').textContent = t(`modeHelp.${state.s.mode}`);
}

function setValue(key, value) {
  state.s[key] = value;
  if (key === 'fit') Object.assign(state.s, { zoom: 1, off_x: 0, off_y: 0 });
  if (key === 'rows' || key === 'cols') state.s.excluded = []; // las posiciones antiguas ya no valen
  syncControls();
  changed();
}

function update(patch) {
  Object.assign(state.s, patch);
  syncControls();
  changed();
}

function bindControls() {
  for (const el of $$('[data-setting]')) {
    const key = el.dataset.setting;
    const numeric = el.type === 'number' || el.type === 'range' || 'number' in el.dataset;
    const event = el.type === 'range' || el.type === 'color' ? 'input' : 'change';
    el.addEventListener(event, () => {
      if (el.type === 'checkbox') return setValue(key, el.checked);
      if (!numeric) return setValue(key, el.value);
      let value = Number(el.value);
      if (el.value === '' || !Number.isFinite(value)) return syncControls();
      if (LIMITS[key]) value = clamp(value, ...LIMITS[key]);
      if (key === 'rows' || key === 'cols') value = Math.round(value);
      return setValue(key, value);
    });
  }
  for (const el of $$('[data-step]')) {
    const [key, delta] = el.dataset.step.split(':');
    el.addEventListener('click', () => {
      const value = clamp(state.s[key] + Number(delta), ...LIMITS[key]);
      if (value !== state.s[key]) setValue(key, value);
    });
  }
  for (const el of $$('[data-action]')) el.addEventListener('click', () => actions[el.dataset.action]());
}

function applyLanguage() {
  t = translator(lang);
  document.documentElement.lang = lang;
  $('lang').value = lang;
  for (const el of $$('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of $$('[data-i18n-title]')) {
    el.title = t(el.dataset.i18nTitle);
    el.setAttribute('aria-label', el.title);
  }
  for (const el of $$('[data-i18n-label]')) el.setAttribute('aria-label', t(el.dataset.i18nLabel));
  for (const select of $$('[data-options]')) {
    const [prefix, list] = select.dataset.options.split(':');
    select.replaceChildren(...list.split(',').map(value => new Option(t(`${prefix}.${value}`), value)));
  }
  setStatus(lastStatus.key, lastStatus.vars, lastStatus.error);
  updateImageInfo();
  syncControls();
  requestDraw();
}

function setStatus(key, vars, error = false) {
  lastStatus = { key, vars, error };
  $('status').textContent = t(key, vars);
  $('status').classList.toggle('error', error);
}

// ───────────── Imagen ─────────────
function loadElement(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('image'));
    image.src = url;
  });
}

/** Los SVG se rasterizan a buena resolución (muchos no declaran tamaño). */
async function prepareSvg(blob) {
  const doc = new DOMParser().parseFromString(await blob.text(), 'image/svg+xml');
  const svg = doc.documentElement;
  if (svg.localName !== 'svg') throw new Error('svg');
  const box = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const size = attr => (/^\s*[\d.]+(px)?\s*$/.test(svg.getAttribute(attr) || '') ? parseFloat(svg.getAttribute(attr)) : 0);
  let w = size('width'), h = size('height');
  if (!(w > 0 && h > 0)) [w, h] = box.length === 4 && box[2] > 0 && box[3] > 0 ? [box[2], box[3]] : [1000, 1000];
  if (!svg.hasAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  const scale = 5000 / Math.max(w, h);
  svg.setAttribute('width', String(Math.round(w * scale)));
  svg.setAttribute('height', String(Math.round(h * scale)));
  return new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' });
}

async function loadBlob(blob, name, { keepSettings = false } = {}) {
  if (blob.size > MAX_FILE) return setStatus('error.tooLarge', null, true);
  setStatus('status.loading');
  let url = '';
  try {
    const isSvg = blob.type === 'image/svg+xml' || /\.svg$/i.test(name);
    const usable = isSvg ? await prepareSvg(blob) : blob;
    url = URL.createObjectURL(usable);
    const image = await loadElement(url);
    const width = image.naturalWidth, height = image.naturalHeight;
    if (!width || !height) throw new Error('size');
    // Si es enorme, se guarda ya reducida para no agotar la memoria
    const base = orientImage(image, width, height, { rotation: 0, flip_h: false, flip_v: false });
    state.source = { image: base, width: base.width, height: base.height, blob, name };
    state.oriented = state.preview = state.sheetSource = null;
    state.orientedKey = state.previewKey = '';
    const keep = keepSettings || state.pendingProject;
    state.pendingProject = false;
    if (!keep) {
      Object.assign(state.s, { excluded: [], zoom: 1, off_x: 0, off_y: 0, rotation: 0, flip_h: false,
        flip_v: false, orientation: width > height ? 'Horizontal' : 'Vertical' });
    }
    Object.assign(state, { viewZoom: 1, pan: { x: 0, y: 0 }, page: 0 });
    syncControls();
    resetHistory();
    updateImageInfo();
    if (base.width < width) setStatus('status.downscaled', { w: base.width, h: base.height });
    else setStatus('status.loaded', { name });
    requestDraw();
  } catch (error) {
    console.error(error);
    setStatus('error.image', null, true);
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}

function updateImageInfo() {
  $('imageInfo').textContent = state.source
    ? `${state.source.name}\n${state.source.width} × ${state.source.height} px` : t('src.none');
}

/** Imagen con giro y espejos, a resolución completa (en caché). */
function oriented() {
  const s = state.s, key = `${s.rotation}|${s.flip_h}|${s.flip_v}`;
  if (!state.oriented || state.orientedKey !== key) {
    const src = state.source;
    state.oriented = s.rotation || s.flip_h || s.flip_v
      ? orientImage(src.image, src.width, src.height, s, maxCanvasPixels()) : src.image;
    state.orientedKey = key;
    state.preview = state.sheetSource = null;
  }
  return state.oriented;
}

/** Copia reducida con el color aplicado, para la vista previa. */
function previewImage() {
  const s = state.s, full = oriented();
  const key = [state.orientedKey, s.grayscale, s.brightness, s.contrast, s.saturation, s.sharpness].join('|');
  if (!state.preview || state.previewKey !== key) {
    const small = resizeCanvas(full, 1600);
    state.mean = meanLuma(small, s);
    state.preview = needsColor(s) ? applyColor(small, s, state.mean) : small;
    state.previewKey = key;
  }
  return state.preview;
}

function imageSize() {
  if (!state.source) return null;
  const { width, height } = state.source;
  return state.s.rotation % 180 ? [height, width] : [width, height];
}

const layout = () => new Layout(state.s, imageSize());

function sampleImage() {
  const c = document.createElement('canvas');
  c.width = 2400; c.height = 3200;
  const g = c.getContext('2d');
  const sky = g.createLinearGradient(0, 0, 0, 3200);
  sky.addColorStop(0, '#1b2a5c'); sky.addColorStop(0.55, '#e0707a'); sky.addColorStop(1, '#ffd08a');
  g.fillStyle = sky; g.fillRect(0, 0, 2400, 3200);
  g.fillStyle = '#fff3c4'; g.beginPath(); g.arc(1550, 1450, 380, 0, Math.PI * 2); g.fill();
  [['#8a4f7d', 2050, 420], ['#55376b', 2380, 340], ['#2c2350', 2720, 260]].forEach(([color, y, amp], n) => {
    g.fillStyle = color; g.beginPath(); g.moveTo(0, 3200);
    for (let x = 0; x <= 2400; x += 40) g.lineTo(x, y + Math.sin(x / (230 + n * 90) + n * 2) * amp * 0.5);
    g.lineTo(2400, 3200); g.fill();
  });
  c.toBlob(blob => loadBlob(blob, t('name.sample')), 'image/png');
}

async function importUrl() {
  const url = $('url').value.trim();
  if (!/^https:\/\//i.test(url)) return setStatus('error.urlScheme', null, true);
  setStatus('status.loading');
  try {
    const response = await fetch(url, { referrerPolicy: 'no-referrer', credentials: 'omit' });
    if (!response.ok) throw new Error(String(response.status));
    await loadBlob(await response.blob(), t('name.link'));
  } catch {
    setStatus('error.url', null, true);
  }
}

// ───────────── Proyectos ─────────────
function download(bytes, name, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const stem = () => (state.source?.name || 'poster').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'poster';

async function saveProject() {
  let imageData = '';
  if (state.source) {
    imageData = await new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(state.source.blob);
    });
  }
  const project = { app: 'PosterTiler', image: '', imageName: state.source?.name || '', imageData, settings: state.s };
  download(JSON.stringify(project), `${stem()}.ptiler`, 'application/json');
  setStatus('status.saved');
}

async function loadProject(file) {
  try {
    if (file.size > MAX_FILE * 1.5) throw new Error('size');
    const data = JSON.parse(await file.text());
    if (!data || typeof data.settings !== 'object') throw new Error('format');
    state.s = sanitizeSettings(data.settings);
    syncControls();
    // Solo se aceptan imágenes incrustadas: un proyecto nunca hace peticiones a la red
    if (typeof data.imageData === 'string' && data.imageData.startsWith('data:image/')) {
      const blob = await (await fetch(data.imageData)).blob();
      await loadBlob(blob, String(data.imageName || 'proyecto').slice(0, 120), { keepSettings: true });
    } else {
      state.source = null;
      state.pendingProject = true;
      resetHistory();
      updateImageInfo();
      setStatus('status.needProjectImage');
      requestDraw();
    }
  } catch (error) {
    console.error(error);
    setStatus('error.project', null, true);
  }
}

// ───────────── Acciones ─────────────
function needImage() {
  if (state.source) return false;
  setStatus('status.needImage', null, true);
  return true;
}

function align(side) {
  if (needImage()) return;
  const lay = layout();
  const fx = (lay.width - lay.imgRect.w) / 2 / lay.width, fy = (lay.height - lay.imgRect.h) / 2 / lay.height;
  update({ left: { off_x: -fx }, right: { off_x: fx }, top: { off_y: -fy }, bottom: { off_y: fy } }[side]);
}

const rotate = degrees => update({ rotation: (state.s.rotation + degrees + 360) % 360, off_x: 0, off_y: 0 });

const actions = {
  open: () => $('fileImage').click(),
  sample: sampleImage,
  importUrl,
  matchRows() {
    if (needImage()) return;
    const lay = layout(), [iw, ih] = lay.imgSize;
    const rows = clamp(Math.round((lay.width * ih / iw - lay.overlap) / lay.stepY), 1, 30);
    update({ rows, excluded: [], zoom: 1, off_x: 0, off_y: 0 });
  },
  bestOrientation() { // con las mismas filas y columnas, la que deja la imagen más grande
    if (needImage()) return;
    const area = orientation => {
      const probe = { ...state.s, orientation, fit: 'Ajustar', zoom: 1, off_x: 0, off_y: 0 };
      const { w, h } = new Layout(probe, imageSize()).imgRect;
      return w * h;
    };
    update({ orientation: area('Horizontal') > area('Vertical') ? 'Horizontal' : 'Vertical', zoom: 1, off_x: 0, off_y: 0 });
  },
  targetSize() {
    if (needImage()) return;
    const cm = Number($('targetValue').value);
    if (!(cm >= 2 && cm <= 10000)) return setStatus('status.badSize', null, true);
    const side = $('targetSide').value;
    const plan = planTargetSize(state.s, imageSize(), cm * 10, side);
    if (!plan) return setStatus('status.tooBig', null, true);
    update(plan);
    setStatus('status.target', { w: cm, side: t(`target.${side}`).toLowerCase(), n: plan.rows * plan.cols });
  },
  center: () => update({ off_x: 0, off_y: 0 }),
  resetPlacement: () => update({ zoom: 1, off_x: 0, off_y: 0 }),
  alignLeft: () => align('left'),
  alignRight: () => align('right'),
  alignTop: () => align('top'),
  alignBottom: () => align('bottom'),
  rotateLeft: () => rotate(-90),
  rotateRight: () => rotate(90),
  resetColor: () => update({ grayscale: false, brightness: 1, contrast: 1, saturation: 1, sharpness: 1 }),
  includeAll: () => update({ excluded: [] }),
  invert() {
    const every = [];
    for (let r = 0; r < state.s.rows; r++) for (let c = 0; c < state.s.cols; c++) every.push(`${r},${c}`);
    update({ excluded: every.filter(k => !state.s.excluded.includes(k)) });
  },
};

function toggleTile([r, c]) {
  const key = `${r},${c}`, list = state.s.excluded;
  update({ excluded: list.includes(key) ? list.filter(k => k !== key) : [...list, key] });
}

// ───────────── Vista previa ─────────────
function requestDraw() {
  if (state.redrawQueued) return;
  state.redrawQueued = true;
  requestAnimationFrame(() => { state.redrawQueued = false; draw(); });
}

function setView(view) {
  state.view = view;
  for (const b of $$('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  requestDraw();
}

const theme = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function draw() {
  const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  const cw = rect.width, ch = rect.height;
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
    canvas.width = Math.round(cw * dpr);
    canvas.height = Math.round(ch * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  ctx.imageSmoothingQuality = 'high';
  state.geom = null;
  const lay = layout();
  updateSummary(lay);
  updateButtons();
  $('dropzone').hidden = Boolean(state.source);
  $('help').textContent = state.source ? t(`help.${state.view}`) : '';
  if (!state.source) return;
  if (state.view === 'poster') drawPoster(lay, cw, ch);
  else if (state.view === 'sheets') drawSheet(lay, cw, ch, dpr);
  else drawWall(lay, cw, ch);
}

function drawPoster(lay, cw, ch) {
  const pad = cw < 500 ? 34 : 48;
  const k = Math.max(0.01, Math.min((cw - 2 * pad) / lay.width, (ch - 2 * pad) / lay.height) * state.viewZoom);
  const ox = (cw - lay.width * k) / 2 + state.pan.x, oy = (ch - lay.height * k) / 2 + state.pan.y;
  state.geom = { ox, oy, k };
  const img = previewImage();
  ctx.save();
  ctx.beginPath();
  ctx.rect(ox, oy, lay.width * k, lay.height * k);
  ctx.clip();
  ctx.fillStyle = state.s.background;
  ctx.fillRect(ox, oy, lay.width * k, lay.height * k);
  const i = lay.imgRect;
  ctx.drawImage(img, ox + i.x * k, oy + i.y * k, i.w * k, i.h * k);
  ctx.restore();

  const printed = new Map(lay.pages().map(([r, c], n) => [`${r},${c}`, n + 1]));
  const showGrid = $('showGrid').checked;
  const labels = [];
  for (let r = 0; r < state.s.rows; r++) {
    for (let c = 0; c < state.s.cols; c++) {
      const tile = lay.tileRect(r, c);
      const x = ox + tile.x * k, y = oy + tile.y * k, w = tile.w * k, h = tile.h * k;
      const n = printed.get(`${r},${c}`), excluded = lay.isExcluded(r, c);
      if (!n) {
        ctx.fillStyle = 'rgba(40,40,40,.55)';
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = excluded ? '#ff5a60' : '#a0a4ad';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x, y); ctx.lineTo(x + w, y + h);
        ctx.moveTo(x, y + h); ctx.lineTo(x + w, y);
        ctx.stroke();
      }
      if (showGrid) {
        ctx.strokeStyle = '#0f9d6c';
        ctx.lineWidth = 1.5;
        ctx.setLineDash(lay.overlap ? [6, 4] : []);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
      }
      if (Math.min(w, h) > 34) {
        let text = tileName(r, c) + (n ? ` · ${n}` : ` · ${t(excluded ? 'sheet.excluded' : 'sheet.blank')}`);
        ctx.font = '600 11px system-ui, sans-serif';
        if (ctx.measureText(text).width + 14 > w) text = tileName(r, c);
        labels.push({ x: x + 4, y: y + 4, text });
      }
    }
  }
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = '600 11px system-ui, sans-serif';
  for (const l of labels) {
    ctx.fillStyle = '#0b6e4f';
    ctx.fillRect(l.x, l.y, ctx.measureText(l.text).width + 8, 17);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(l.text, l.x + 4, l.y + 9);
  }
  if (showGrid) drawRulers(lay, ox, oy, k);
}

function drawRulers(lay, ox, oy, k) {
  const unit = $('unit').value, factor = UNITS[unit];
  const stepSize = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find(v => v * factor * k >= 45) || 10000;
  ctx.strokeStyle = ctx.fillStyle = theme('--text');
  ctx.lineWidth = 1;
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'center';
  const line = (x1, y1, x2, y2) => { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); };
  line(ox, oy - 7, ox + lay.width * k, oy - 7);
  line(ox - 7, oy, ox - 7, oy + lay.height * k);
  for (let i = 0; i * stepSize * factor <= lay.width + 0.01; i++) {
    const p = i * stepSize * factor * k;
    line(ox + p, oy - 11, ox + p, oy - 7);
    ctx.fillText(String(i * stepSize), ox + p, oy - 18);
  }
  for (let i = 0; i * stepSize * factor <= lay.height + 0.01; i++) {
    const p = i * stepSize * factor * k;
    line(ox - 11, oy + p, ox - 7, oy + p);
    ctx.fillText(String(i * stepSize), ox - 21, oy + p);
  }
  ctx.fillText(unit, ox - 21, oy - 18);
}

function pageLabel(r, c, n, total) {
  return t('page.label', { name: tileName(r, c), n, total, row: r + 1, col: c + 1 });
}

function drawSheet(lay, cw, ch, dpr) {
  const pages = lay.pages();
  ctx.fillStyle = theme('--text');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '600 14px system-ui, sans-serif';
  if (!pages.length) return ctx.fillText(t('sheet.none'), cw / 2, ch / 2);
  state.page = ((state.page % pages.length) + pages.length) % pages.length;
  const [r, c] = pages[state.page];
  ctx.fillText(t('sheet.title', { n: state.page + 1, total: pages.length, name: tileName(r, c) }), cw / 2, 18);
  const k = Math.max(0.05, Math.min((cw - 32) / lay.pageW, (ch - 56) / lay.pageH)) * state.viewZoom;
  previewImage(); // actualiza el gris medio
  state.sheetSource ||= resizeCanvas(oriented(), 2400);
  const page = renderPage(state.sheetSource, lay, r, c,
    pageLabel(r, c, state.page + 1, pages.length), k * dpr * 25.4, state.mean);
  const w = lay.pageW * k, h = lay.pageH * k;
  const x = (cw - w) / 2 + state.pan.x, y = 36 + (ch - 40 - h) / 2 + state.pan.y;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 32, cw, ch - 32);
  ctx.clip();
  ctx.drawImage(page, x, y, w, h);
  ctx.restore();
}

function drawWall(lay, cw, ch) {
  const s = state.s, floor = 25, person = 80;
  const k = Math.min((cw - 24) / (s.wall_w + person), (ch - 56) / (s.wall_h + floor));
  const ox = (cw - (s.wall_w + person) * k) / 2, top = 36 + (ch - 56 - (s.wall_h + floor) * k) / 2;
  const base = top + s.wall_h * k, total = (s.wall_w + person) * k;
  const fill = (color, x, y, w, h) => { ctx.fillStyle = color; ctx.fillRect(x, y, w, h); };
  fill(s.wall_color, ox, top, total, s.wall_h * k);
  fill('#9a7653', ox, base, total, floor * k);
  fill('#f7f5f0', ox, base - 7 * k, total, 7 * k);
  const [pw, ph] = lay.physicalSize().map(v => v / 10);
  const px = ox + (Math.max(0, s.wall_w - pw) * s.poster_pos + Math.min(0, s.wall_w - pw) / 2) * k;
  const py = base - (s.poster_bottom + ph) * k;
  const poster = renderPoster(previewImage(), lay, 900, { omitColor: s.wall_color });
  if (s.mode === MODE_FRAME) { // hojas completas con su borde blanco
    const kp = poster.width / lay.width, unit = k / 10;
    for (const [r, c] of lay.pages()) {
      const x = px + c * lay.pageW * unit, y = py + r * lay.pageH * unit;
      fill('#ffffff', x, y, lay.pageW * unit, lay.pageH * unit);
      ctx.strokeStyle = '#bbbbbb';
      ctx.lineWidth = 0.5;
      ctx.strokeRect(x, y, lay.pageW * unit, lay.pageH * unit);
      const tile = lay.tileRect(r, c);
      ctx.drawImage(poster, tile.x * kp, tile.y * kp, tile.w * kp, tile.h * kp,
        x + lay.margin * unit, y + lay.margin * unit, tile.w * unit, tile.h * unit);
    }
  } else {
    ctx.drawImage(poster, px, py, pw * k, ph * k);
  }
  // Silueta de 170 cm
  const cx = ox + (s.wall_w + person / 2) * k;
  const box = (x0, y0, x1, y1) => fill('#3f4650', cx + x0 * k, base - y1 * k, (x1 - x0) * k, (y1 - y0) * k);
  ctx.fillStyle = '#3f4650';
  ctx.beginPath();
  ctx.ellipse(cx, base - 158 * k, 11 * k, 12 * k, 0, 0, Math.PI * 2);
  ctx.fill();
  box(-21, 82, 21, 143); box(-17, 0, -3, 82); box(3, 0, 17, 82);
  const noFit = pw > s.wall_w || s.poster_bottom + ph > s.wall_h;
  ctx.fillStyle = noFit ? '#d93a40' : theme('--text');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '600 13px system-ui, sans-serif';
  let caption = t('wall.caption', { w: pw.toFixed(1), h: ph.toFixed(1), ww: s.wall_w, wh: s.wall_h });
  if (noFit) caption += ` · ${t('wall.nofit')}`;
  ctx.fillText(caption, cw / 2, 18, cw - 12);
}

function updateSummary(lay) {
  const unit = $('unit').value, f = UNITS[unit], pages = lay.pages();
  const [w, h] = lay.physicalSize();
  let line = t('sum.line', { w: (w / f).toFixed(1), h: (h / f).toFixed(1), unit, n: pages.length,
    total: state.s.rows * state.s.cols, pw: lay.pageW, ph: lay.pageH });
  if (state.s.guide !== 'No incluir') line += ` ${t('sum.guide')}`;
  $('summary').textContent = line;
  const quality = $('qualityInfo');
  if (!state.source) { quality.textContent = ''; return; }
  const dpi = lay.effectiveDpi();
  const level = dpi >= 150 ? 'great' : dpi >= 90 ? 'ok' : 'low';
  quality.className = level;
  quality.textContent = `${t('sum.image', { w: (lay.imgRect.w / f).toFixed(1), h: (lay.imgRect.h / f).toFixed(1),
    unit, dpi: Math.round(dpi) })} · ${t(`q.${level}`)}`;
}

// ───────────── Ratón y táctil ─────────────
const pointers = new Map();
let gesture = null;

function local(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function tileAt({ x, y }) {
  if (!state.geom) return null;
  const { ox, oy, k } = state.geom, lay = layout();
  const mx = (x - ox) / k, my = (y - oy) / k;
  if (mx < 0 || my < 0 || mx > lay.width || my > lay.height) return null;
  return [Math.min(state.s.rows - 1, Math.floor(my / lay.stepY)), Math.min(state.s.cols - 1, Math.floor(mx / lay.stepX))];
}

const zoomView = factor => { state.viewZoom = clamp(state.viewZoom * factor, 0.3, 8); requestDraw(); };

const pinchInfo = () => {
  const [a, b] = [...pointers.values()];
  return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
};

function startDrag(point, { pan = false, moved = false } = {}) {
  gesture = { type: 'drag', start: point, pan: pan || state.view !== 'poster', moved,
    off: [state.s.off_x, state.s.off_y], view: { ...state.pan } };
}

canvas.addEventListener('pointerdown', event => {
  closeMenu();
  document.activeElement?.blur?.();
  if (!state.source || event.button === 2) return;
  canvas.setPointerCapture(event.pointerId);
  pointers.set(event.pointerId, local(event));
  if (pointers.size === 2) gesture = { type: 'pinch', ...pinchInfo() };
  else if (pointers.size === 1) startDrag(local(event), { pan: event.button === 1 });
});

canvas.addEventListener('pointermove', event => {
  if (!pointers.has(event.pointerId) || !gesture) return;
  const point = local(event);
  pointers.set(event.pointerId, point);
  if (gesture.type === 'pinch') {
    if (pointers.size < 2) return;
    const now = pinchInfo();
    state.pan.x += now.x - gesture.x;
    state.pan.y += now.y - gesture.y;
    if (gesture.d > 0) zoomView(now.d / gesture.d);
    Object.assign(gesture, now);
    return;
  }
  const dx = point.x - gesture.start.x, dy = point.y - gesture.start.y;
  if (!gesture.moved && Math.hypot(dx, dy) < 5) return;
  gesture.moved = true;
  if (gesture.pan) {
    state.pan = { x: gesture.view.x + dx, y: gesture.view.y + dy };
    requestDraw();
  } else if (state.geom) {
    const lay = layout(), { k } = state.geom;
    state.s.off_x = clamp(gesture.off[0] + dx / (lay.width * k), -100, 100);
    state.s.off_y = clamp(gesture.off[1] + dy / (lay.height * k), -100, 100);
    changed();
  }
});

function endPointer(event) {
  if (!pointers.delete(event.pointerId) || !gesture) return;
  if (gesture.type === 'drag' && !gesture.moved && !gesture.pan && event.type === 'pointerup') {
    const cell = tileAt(local(event));
    if (cell) toggleTile(cell);
  }
  // Al soltar un dedo del pellizco, el otro no debe contar como clic
  if (pointers.size === 1) startDrag([...pointers.values()][0], { pan: true, moved: true });
  else gesture = null;
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

canvas.addEventListener('wheel', event => {
  if (!state.source) return;
  event.preventDefault();
  const up = event.deltaY < 0;
  if (event.ctrlKey || event.metaKey) zoomView(up ? 1.1 : 1 / 1.1);
  else if (state.view === 'poster') {
    const max = Math.max(4, state.s.zoom);
    state.s.zoom = clamp(state.s.zoom * (up ? 1.06 : 1 / 1.06), 0.1, max);
    syncControls();
    changed();
  } else if (state.view === 'sheets') {
    state.page += up ? -1 : 1;
    requestDraw();
  }
}, { passive: false });

function closeMenu() { $('menu').hidden = true; }

canvas.addEventListener('contextmenu', event => {
  event.preventDefault();
  const cell = state.view === 'poster' ? tileAt(local(event)) : null;
  if (!cell) return;
  pointers.clear();
  gesture = null;
  const [r, c] = cell, name = tileName(r, c), lay = layout(), menu = $('menu');
  const item = (key, action) => {
    const b = document.createElement('button');
    b.textContent = t(key, { name });
    b.addEventListener('click', () => { closeMenu(); action(); });
    return b;
  };
  menu.replaceChildren(
    item(lay.isExcluded(r, c) ? 'menu.include' : 'menu.exclude', () => toggleTile(cell)),
    item('menu.view', () => {
      const n = layout().pages().findIndex(p => p[0] === r && p[1] === c);
      if (n >= 0) { state.page = n; state.viewZoom = 1; state.pan = { x: 0, y: 0 }; setView('sheets'); }
    }),
    item('menu.only', () => {
      const excluded = [];
      for (let y = 0; y < state.s.rows; y++) for (let x = 0; x < state.s.cols; x++) if (y !== r || x !== c) excluded.push(`${y},${x}`);
      update({ excluded });
    }),
    item('btn.includeAll', actions.includeAll));
  menu.hidden = false;
  menu.style.left = `${Math.min(event.clientX, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(event.clientY, innerHeight - menu.offsetHeight - 8)}px`;
});

// ───────────── Exportación ─────────────
async function runExport(builder, extension, type) {
  if (state.busy || needImage()) return;
  commit();
  state.busy = true;
  state.cancel = false;
  updateButtons();
  $('progress').value = 0;
  $('progressBox').hidden = false;
  setStatus('status.exporting');
  try {
    // Copias: así se puede seguir editando mientras se exporta
    const settings = sanitizeSettings(JSON.parse(snapshot()));
    const full = oriented();
    previewImage();
    const mean = state.mean, name = `${stem()}_${settings.cols}x${settings.rows}`;
    const lay = new Layout(settings, [full.width, full.height]);
    const { bytes, count } = await builder({ img: full, lay, mean, t: translator(lang),
      onProgress: p => { $('progress').value = p; }, isCancelled: () => state.cancel });
    download(bytes, `${name}${extension}`, type);
    setStatus('status.done', { n: count });
  } catch (error) {
    if (error instanceof Cancelled) setStatus('status.cancelled');
    else {
      console.error(error);
      setStatus('error.export', { detail: error.message }, true);
    }
  } finally {
    state.busy = false;
    $('progressBox').hidden = true;
    updateButtons();
  }
}

// ───────────── Arranque ─────────────
function setTheme(name) {
  document.documentElement.dataset.theme = name;
  requestDraw();
}

function init() {
  setTheme(store.get('theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  applyLanguage();
  bindControls();
  resetHistory();

  const on = (id, event, fn) => $(id).addEventListener(event, fn);
  on('btnOpen', 'click', actions.open);
  on('dropzone', 'click', actions.open);
  on('btnOpenProject', 'click', () => $('fileProject').click());
  on('btnSaveProject', 'click', saveProject);
  on('btnUndo', 'click', () => step(-1));
  on('btnRedo', 'click', () => step(1));
  on('btnPdf', 'click', () => runExport(buildPdf, '.pdf', 'application/pdf'));
  on('btnPng', 'click', () => runExport(buildPngZip, '_png.zip', 'application/zip'));
  on('btnCancel', 'click', () => { state.cancel = true; });
  on('btnTheme', 'click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    store.set('theme', next);
    setTheme(next);
  });
  on('lang', 'change', () => { lang = $('lang').value; store.set('lang', lang); applyLanguage(); });
  on('fileImage', 'change', e => { const f = e.target.files[0]; if (f) loadBlob(f, f.name); e.target.value = ''; });
  on('fileProject', 'change', e => { const f = e.target.files[0]; if (f) loadProject(f); e.target.value = ''; });
  on('showGrid', 'change', requestDraw);
  on('unit', 'change', requestDraw);
  on('zoomIn', 'click', () => zoomView(1.25));
  on('zoomOut', 'click', () => zoomView(0.8));
  on('fitView', 'click', () => { state.viewZoom = 1; state.pan = { x: 0, y: 0 }; requestDraw(); });
  on('prevPage', 'click', () => { state.page--; setView('sheets'); });
  on('nextPage', 'click', () => { state.page++; setView('sheets'); });

  const dialog = $('donateDialog');
  for (const b of $$('[data-donate]')) {
    b.addEventListener('click', () => { $('donateStatus').textContent = ''; dialog.showModal(); });
  }
  on('donateClose', 'click', () => dialog.close());
  on('donateDialog', 'click', e => { if (e.target === dialog) dialog.close(); }); // clic fuera de la ventana
  for (const b of $$('[data-copy]')) {
    b.addEventListener('click', async () => {
      const alias = $(b.dataset.copy).textContent;
      try {
        await navigator.clipboard.writeText(alias);
        $('donateStatus').textContent = t('donate.copied', { alias });
      } catch {
        $('donateStatus').textContent = t('donate.copyFailed');
      }
    });
  }

  for (const b of $$('[data-view]')) {
    b.addEventListener('click', () => { state.viewZoom = 1; state.pan = { x: 0, y: 0 }; setView(b.dataset.view); });
  }
  for (const tab of $$('[data-tab]')) {
    tab.addEventListener('click', () => {
      for (const other of $$('[data-tab]')) other.setAttribute('aria-selected', String(other === tab));
      for (const panel of $$('[data-panel]')) panel.hidden = panel.dataset.panel !== tab.dataset.tab;
      if (tab.dataset.tab === 'wall') setView('wall');
    });
  }

  const stage = $('stage');
  let depth = 0;
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('dragenter', () => { depth++; stage.classList.add('dragging'); });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; stage.classList.remove('dragging'); } });
  window.addEventListener('drop', e => {
    e.preventDefault();
    depth = 0;
    stage.classList.remove('dragging');
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (/\.ptiler$/i.test(file.name)) loadProject(file);
    else loadBlob(file, file.name);
  });
  window.addEventListener('paste', e => {
    const item = [...(e.clipboardData?.items || [])].find(i => i.kind === 'file' && i.type.startsWith('image/'));
    if (item) { e.preventDefault(); loadBlob(item.getAsFile(), t('name.pasted')); }
  });
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeMenu();
    if ($('donateDialog').open) return;
    if (!(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    const typing = e.target.matches('input:not([type=checkbox]):not([type=range]):not([type=color])');
    const map = {
      o: actions.open, s: saveProject, e: () => runExport(buildPdf, '.pdf', 'application/pdf'),
      ...(typing ? {} : { z: () => step(e.shiftKey ? 1 : -1), y: () => step(1) }),
    };
    if (map[key]) { e.preventDefault(); map[key](); }
  });
  window.addEventListener('pointerdown', e => { if (!$('menu').contains(e.target)) closeMenu(); });
  new ResizeObserver(requestDraw).observe(stage);

  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* funciona igual sin modo sin conexión */ });
  }
}

init();
