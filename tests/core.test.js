import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, Layout, MODE_BLEED, MODE_FRAME, pageMarks, planTargetSize, sanitizeSettings, tileName } from '../js/core.js';
import { MESSAGES } from '../js/i18n.js';

const make = (extra = {}) => ({ ...DEFAULTS, excluded: [], ...extra });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test('tamaño del póster con solape', () => {
  const lay = new Layout(make({ rows: 2, cols: 3 }));
  near(lay.tileW, 196); near(lay.tileH, 283);
  near(lay.width, 3 * 196 - 2 * 10); near(lay.height, 2 * 283 - 10);
});

test('cada modo fuerza margen o solape', () => {
  assert.equal(new Layout(make({ mode: MODE_FRAME })).overlap, 0);
  assert.equal(new Layout(make({ mode: MODE_BLEED })).margin, 0);
});

test('las hojas cubren todo el póster sin huecos', () => {
  const lay = new Layout(make({ rows: 4, cols: 5, overlap: 12 }));
  const last = lay.tileRect(3, 4);
  near(last.x + last.w, lay.width); near(last.y + last.h, lay.height);
  near(lay.tileRect(0, 0).w - lay.tileRect(0, 1).x, 12);
});

test('ajustar, rellenar y estirar', () => {
  const size = [3000, 1000];
  const contain = new Layout(make(), size).imgRect, cover = new Layout(make({ fit: 'Rellenar' }), size);
  const stretch = new Layout(make({ fit: 'Estirar' }), size);
  near(contain.w / contain.h, 3);
  assert.ok(cover.imgRect.h >= cover.height - 1e-6 && cover.imgRect.w >= cover.width - 1e-6);
  near(stretch.imgRect.w, stretch.width); near(stretch.imgRect.h, stretch.height);
});

test('orden, exclusiones y hojas en blanco', () => {
  const names = lay => lay.pages().map(([r, c]) => tileName(r, c));
  assert.deepEqual(names(new Layout(make({ order: 'Por columnas', cols: 3, excluded: ['0,1'] }))), ['A1', 'B1', 'B2', 'A3', 'B3']);
  assert.equal(new Layout(make({ rows: 4, cols: 1 }), [2400, 1600]).pages().length, 2);
  assert.equal(new Layout(make({ rows: 4, cols: 1, skip_blank: false }), [2400, 1600]).pages().length, 4);
});

test('nombres de hoja', () => {
  assert.deepEqual([tileName(0, 0), tileName(25, 1), tileName(26, 0)], ['A1', 'Z2', 'AA1']);
});

test('solo se marcan los bordes que hay que cortar', () => {
  const lay = new Layout(make({ glue_marks: false }));
  assert.equal(pageMarks(lay, 0, 0, '').lines.length, 0);
  assert.equal(pageMarks(lay, 0, 1, '').lines.length, 2);
  assert.equal(pageMarks(lay, 1, 1, '').lines.length, 4);
});

test('el tamaño final pedido se respeta', () => {
  const plan = planTargetSize(make(), [2000, 3000], 1000, 'width');
  const lay = new Layout(plan, [2000, 3000]);
  near(lay.imgRect.w, 1000); near(lay.imgRect.h, 1500); near(lay.imgRect.x, 0); near(lay.imgRect.y, 0);
  assert.ok(lay.width >= 1000 - 1e-6 && lay.height >= 1500 - 1e-6);
  assert.equal(planTargetSize(make(), [100, 100], 100000, 'width'), null);
});

test('los datos externos no válidos se descartan', () => {
  const s = sanitizeSettings({ rows: 999999, cols: 'x', paper: '__proto__', background: 'url(x)',
    excluded: ['1,1', 5, '<b>'], zoom: Infinity, extra: 1 });
  assert.equal(s.rows, 30); assert.equal(s.cols, 2); assert.equal(s.paper, 'A4');
  assert.equal(s.background, '#ffffff'); assert.deepEqual(s.excluded, ['1,1']);
  assert.equal(s.zoom, 1); assert.equal('extra' in s, false);
  assert.deepEqual(sanitizeSettings(null), sanitizeSettings({}));
});

test('los idiomas tienen las mismas claves', () => {
  assert.deepEqual(Object.keys(MESSAGES.en).sort(), Object.keys(MESSAGES.es).sort());
});
