const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-editor-test-'));
process.env.PDFPRO_CACHE_DIR = path.join(tmpDir, 'cache');

const core = require('../src/main/pdf-core');
const editor = require('../src/main/pdf-editor-engine');
const { writeScan, LETTER, LETTER_RULES } = require('./scan-page');

let mupdf = null;
const file = (name) => path.join(tmpDir, name);

/** Dokumen buatan: pages = [{ops, box, crop, rotate, userUnit, images, forms, extra}] */
function makePdf(name, pages, { save = 'compress', after = null } = {}) {
  const doc = new mupdf.PDFDocument();
  const fonts = { F1: doc.addSimpleFont(new mupdf.Font('Helvetica')), F2: doc.addSimpleFont(new mupdf.Font('Helvetica-Bold')) };
  const fontDict = () => {
    const d = doc.newDictionary();
    for (const [k, v] of Object.entries(fonts)) d.put(k, v);
    return d;
  };
  for (const p of pages) {
    const res = doc.newDictionary();
    res.put('Font', fontDict());
    const xo = doc.newDictionary();
    for (const [k, v] of Object.entries(p.xobjects || {})) xo.put(k, typeof v === 'function' ? v(doc, fontDict) : v);
    res.put('XObject', xo);
    const page = doc.addPage(p.box || [0, 0, 595, 842], p.rotate || 0, res, p.ops || '');
    if (p.crop) page.put('CropBox', p.crop);
    if (p.userUnit) page.put('UserUnit', p.userUnit);
    doc.insertPage(-1, page);
  }
  after?.(doc);
  const buf = doc.saveToBuffer(save);
  fs.writeFileSync(file(name), Buffer.from(buf.asUint8Array()));
  buf.destroy();
  doc.destroy();
  return file(name);
}

/** Gambar 2×2: merah, hijau / biru, kuning — cukup untuk memeriksa arah dan pencerminan. */
function tinyImage(doc) {
  const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 40], false);
  const s = px.getPixels();
  const stride = px.getStride();
  for (let y = 0; y < 40; y++) {
    for (let x = 0; x < 40; x++) {
      const c = y < 20 ? (x < 20 ? [255, 0, 0] : [0, 160, 0]) : x < 20 ? [0, 0, 255] : [255, 220, 0];
      s.set(c, y * stride + x * 3);
    }
  }
  const png = Buffer.from(px.asPNG());
  px.destroy();
  if (!doc) return png;
  const img = new mupdf.Image(png);
  const ref = doc.addImage(img);
  img.destroy();
  return ref;
}

function open(pathName, password = '') {
  return core.openAuthenticatedPdf(mupdf, pathName, password);
}
function textOf(pathName, page = 0, password = '') {
  const doc = open(pathName, password);
  try {
    return doc.loadPage(page).toStructuredText('preserve-whitespace').asText();
  } finally {
    doc.destroy();
  }
}
function render(pathName, page = 0, scale = 1, password = '') {
  const doc = open(pathName, password);
  const p = doc.loadPage(page);
  const px = core.pagePixmap(mupdf, p, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
  const out = { w: px.getWidth(), h: px.getHeight(), stride: px.getStride(), data: px.getPixels().slice() };
  px.destroy();
  doc.destroy();
  return out;
}
const pixel = (img, xNorm, yNorm) => {
  const x = Math.min(img.w - 1, Math.floor(xNorm * img.w));
  const y = Math.min(img.h - 1, Math.floor(yNorm * img.h));
  const i = y * img.stride + x * 3;
  return [...img.data.slice(i, i + 3)];
};
const isColor = (px, want, tol = 40) => px.every((v, i) => Math.abs(v - want[i]) <= tol);
/** Kotak pembatas piksel yang memenuhi syarat, dalam norm. */
function extent(img, test) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -1, -1];
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const i = y * img.stride + x * 3;
      if (!test(img.data[i], img.data[i + 1], img.data[i + 2])) continue;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x + 1);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y + 1);
    }
  }
  return x1 < 0 ? null : { x0: x0 / img.w, y0: y0 / img.h, x1: x1 / img.w, y1: y1 / img.h };
}
const close = (a, b, tol, label) => assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} seharusnya ${b} (±${tol})`);
const textRuns = (p) => p.runs.map((r) => r.text).join('');
const extract = async (filePath, pageIndex = 0, password = '') => {
  const r = await editor.extractEditableTextLines({ filePath, pageIndex, password });
  assert.equal(r.ok, true, r.error);
  return r;
};
const find = (r, text) => {
  const p = r.paragraphs.find((x) => textRuns(x).includes(text));
  assert.ok(p, `Paragraf "${text}" harus ada`);
  return p;
};
const save = async (payload) => {
  const r = await editor.applyCanvasEdits(payload);
  assert.equal(r.ok, true, r.error);
  return r;
};
/** Posisi sebuah kata (kotak norm) menurut MuPDF. */
function where(pathName, word, page = 0) {
  const doc = open(pathName);
  const p = doc.loadPage(page);
  const b = p.getBounds();
  const hit = p.search(word)[0];
  doc.destroy();
  if (!hit) return null;
  const q = hit[0];
  return { x: (q[0] - b[0]) / (b[2] - b[0]), y: (q[1] - b[1]) / (b[3] - b[1]) };
}
/** Baris yang tercetak, dari atas ke bawah: { y, x0, x1, text, gaps } dalam titik; celah antarkata menjadi spasi. */
function rowsOf(pathName, page = 0) {
  const doc = open(pathName);
  const rows = [];
  doc.loadPage(page).toStructuredText('preserve-whitespace').walk({
    onChar(c, [, y], font, size, q) {
      if (!c.trim()) return;
      let row = rows.find((r) => Math.abs(r.y - y) < 1.5);
      if (!row) rows.push((row = { y, chars: [] }));
      row.chars.push({ c, size, x0: Math.min(q[0], q[4]), x1: Math.max(q[2], q[6]) });
    },
  });
  doc.destroy();
  return rows.sort((a, b) => a.y - b.y).map(({ y, chars }) => {
    chars.sort((a, b) => a.x0 - b.x0);
    const gaps = [];
    const text = chars.map(({ c, size, x0 }, i) => {
      const gap = i ? x0 - chars[i - 1].x1 : 0;
      if (gap <= 0.15 * size) return c;
      gaps.push(gap);
      return ` ${c}`;
    }).join('');
    return { y, x0: chars[0].x0, x1: chars[chars.length - 1].x1, text, gaps };
  });
}

/** Lebar sebaris teks menurut font bawaan PDF. */
function widthOf(text, size = 12, font = 'Helvetica') {
  const face = new mupdf.Font(font);
  return [...text].reduce((a, c) => a + face.advanceGlyph(face.encodeCharacter(c.codePointAt(0))) * size, 0);
}
/** Baris-baris berurutan ke bawah: x adalah tepi kiri, titik tengah, atau tepi kanannya. */
const stack = (lines, { x = 60, y = 700, gap = 15, align = 'left', f = 'F1' } = {}) => lines.map((s, i) => {
  const w = widthOf(s, 12, f === 'F2' ? 'Helvetica-Bold' : 'Helvetica');
  return `BT /${f} 12 Tf ${(x - (align === 'center' ? w / 2 : align === 'right' ? w : 0)).toFixed(2)} ${y - i * gap} Td (${s.replace(/[()\\]/g, '\\$&')}) Tj ET`;
}).join('\n');

/** Kotak (dalam titik) yang tampak berbeda di antara dua gambar halaman, bukan sekadar butiran kertasnya; `rows`: hanya di pita mendatar itu. */
function changedBox(a, b, scale, rows = [0, Infinity]) {
  let box = null;
  const tolerance = 16;
  for (let y = Math.round(rows[0] * scale); y < Math.min(a.h, rows[1] * scale); y++) {
    for (let x = 0; x < a.w; x++) {
      const i = y * a.stride + x * 3;
      if (Math.abs(a.data[i] - b.data[i]) <= tolerance && Math.abs(a.data[i + 1] - b.data[i + 1]) <= tolerance && Math.abs(a.data[i + 2] - b.data[i + 2]) <= tolerance) continue;
      box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x + 1), Math.max(box[3], y + 1)] : [x, y, x + 1, y + 1];
    }
  }
  return box && box.map((v) => v / scale);
}
/** Piksel gelap di sebuah kotak (titik). */
function inkIn(img, scale, [x0, y0, x1, y1], limit = 140) {
  let n = 0;
  for (let y = Math.round(y0 * scale); y < y1 * scale; y++) for (let x = Math.round(x0 * scale); x < x1 * scale; x++) if (img.data[y * img.stride + x * 3] < limit) n++;
  return n;
}
const makeScan = (name, texts, options) => writeScan(mupdf, file(name), texts, options);
const replaceIn = (p, from, to, more = {}) => ({ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: p.runs.map((r) => ({ ...r, text: r.text.replace(from, to) })), ...more });
const flat = (pathName, page = 0) => textOf(pathName, page).replace(/\s+/g, ' ').trim();

const LONG = [
  'BT /F1 12 Tf 14 TL 60 700 Td (Kalimat pertama paragraf ini cukup panjang untuk mengisi satu baris penuh) Tj',
  'T* (lalu kalimat kedua menyambung di baris berikutnya dengan kata lain juga,) Tj',
  'T* (dan baris ketiga menutup paragraf.) Tj ET',
  'BT /F1 12 Tf 60 620 Td (Paragraf tetangga tetap.) Tj ET',
].join('\n');

async function main() {
  mupdf = await core.getMuPDF();
  let passed = 0;
  let failed = 0;
  const test = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      failed++;
      process.exitCode = 1;
      console.error(`  [FAIL] ${name}`);
      console.error(err);
    }
  };
  console.log('\nMenjalankan pengujian Editor PDF...\n');

  await test('1. Paragraf: baris tersambung, sel tabel, kolom, dan butir daftar terpisah; id tetap', async () => {
    const f = makePdf('struktur.pdf', [{
      ops: [
        LONG,
        'BT /F2 16 Tf 60 760 Td (Judul Bab) Tj ET',
        'BT /F1 11 Tf 60 560 Td (Kode) Tj 60 0 Td (Nama) Tj ET BT /F1 11 Tf 60 545 Td (A1) Tj 60 0 Td (Pupuk) Tj ET',
        '0.5 w 55 572 m 300 572 l S 55 556 m 300 556 l S 55 540 m 300 540 l S 115 572 m 115 540 l S',
        'BT /F1 11 Tf 60 500 Td (1.) Tj 18 0 Td (Butir satu) Tj ET BT /F1 11 Tf 60 486 Td (2.) Tj 18 0 Td (Butir dua) Tj ET',
      ].join('\n'),
    }]);
    const r = await extract(f);
    const texts = r.paragraphs.map(textRuns);
    assert.ok(texts.includes('Kalimat pertama paragraf ini cukup panjang untuk mengisi satu baris penuh lalu kalimat kedua menyambung di baris berikutnya dengan kata lain juga, dan baris ketiga menutup paragraf.'), texts.join('\n'));
    for (const t of ['Judul Bab', 'Kode', 'Nama', 'A1', 'Pupuk', 'Butir satu', 'Butir dua', 'Paragraf tetangga tetap.']) assert.ok(texts.includes(t), `${t} harus berdiri sendiri: ${texts.join(' | ')}`);
    assert.equal(find(r, 'Butir dua').listMarker, '2.');
    assert.equal(find(r, 'Judul').runs[0].bold, true);
    close(find(r, 'Kalimat').lineHeight, 14 / 12, 0.01, 'jarak baris');
    const again = await editor.extractEditableTextLines({ filePath: f, pageIndexes: [0] });
    assert.deepEqual(again.pages[0].paragraphs.map((p) => p.id), r.paragraphs.map((p) => p.id));
    assert.equal(again.pages[0].isLikelyScanned, false);
  });

  await test('2. Teks pengganti yang lebih panjang turun baris, tidak menimpa, dan tetap di urutan baca (bug lama)', async () => {
    const f = makePdf('panjang.pdf', [{ ops: LONG }]);
    const p = find(await extract(f), 'Kalimat');
    const before = render(f);
    const out = file('panjang-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [{ id: 'a', type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: textRuns(p).replace('menyambung', 'yang kini jauh lebih panjang menyambung') }] }] });
    const t = textOf(out).replace(/\s+/g, ' ').trim();
    assert.equal(t, 'Kalimat pertama paragraf ini cukup panjang untuk mengisi satu baris penuh lalu kalimat kedua yang kini jauh lebih panjang menyambung di baris berikutnya dengan kata lain juga, dan baris ketiga menutup paragraf. Paragraf tetangga tetap.');
    const after = render(out);
    // Baris pertama tidak berubah: pikselnya harus sama persis.
    const top = Math.floor(before.h * 0.172) * before.stride;
    assert.ok(Buffer.from(before.data.slice(0, top)).equals(Buffer.from(after.data.slice(0, top))), 'baris pertama harus tetap memakai huruf asli');
    const ink = extent(after, (r) => r < 120);
    assert.ok(ink.x1 < p.xNorm + p.wNorm + 0.01, 'teks tidak boleh keluar dari kotaknya');
  });

  await test('3. Hanya huruf paragraf itu yang dicabut: tetangga yang menumpuk dan satu operator tetap utuh', async () => {
    const f = makePdf('tumpuk.pdf', [{ ops: 'BT /F1 12 Tf 60 700 Td [(Rahasia) -6000 (Umum)] TJ ET\nBT /F1 12 Tf 62 696 Td (Menumpuk) Tj ET' }]);
    const r = await extract(f);
    const p = find(r, 'Rahasia');
    const out = file('tumpuk-out.pdf');
    const umum = where(f, 'Umum');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [] }] });
    const t = textOf(out);
    assert.doesNotMatch(t, /Rahasia/);
    assert.match(t, /Umum/);
    assert.match(t, /Menumpuk/);
    close(where(out, 'Umum').x, umum.x, 1e-4, 'posisi Umum');
    const bytes = open(out).findPage(0).get('Contents').readStream().asString();
    assert.ok(!bytes.includes('Rahasia') && !bytes.toLowerCase().includes(Buffer.from('Rahasia').toString('hex')), 'teks lama tidak boleh tersisa di aliran isi');
  });

  await test('4. Garis bawah milik teks ikut terhapus; garis tabel tidak', async () => {
    const f = makePdf('garis.pdf', [{ ops: 'BT /F1 12 Tf 60 700 Td (Teks bergaris) Tj ET 60 698 71 0.6 re f\n1 w 50 660 m 400 660 l S BT /F1 12 Tf 60 664 Td (Sel tabel) Tj ET' }]);
    const r = await extract(f);
    assert.equal(find(r, 'bergaris').runs[0].underline, true);
    assert.equal(find(r, 'Sel tabel').runs[0].underline, false);
    const out = file('garis-out.pdf');
    const a = find(r, 'bergaris');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: a.id, runs: [] }, { type: 'text-edit', pageIndex: 0, paragraphId: find(r, 'Sel tabel').id, runs: [] }] });
    const ink = extent(render(out, 0, 2), (v) => v < 140);
    close(ink.y0, (842 - 660.5) / 842, 0.003, 'yang tersisa hanya garis tabel');
    assert.ok(ink.x1 - ink.x0 > 0.55);
  });

  await test('5. Posisi dan ukuran 0 adalah nilai sah (bug lama: melompat ke nilai bawaan)', async () => {
    const f = makePdf('nol.pdf', [{ ops: '' }]);
    const out = file('nol-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'rect', pageIndex: 0, xNorm: 0, yNorm: 0, wNorm: 0.2, hNorm: 0.1, strokeColor: null, fillColor: '#ff0000' }, { type: 'text', pageIndex: 0, xNorm: 0, yNorm: 0.5, text: 'Pojok', fontFamily: 'Helvetica', fontSize: 12 }] });
    const e = extent(render(out), (r, g) => r > 200 && g < 60);
    close(e.x0, 0, 0.003, 'kiri');
    close(e.y0, 0, 0.003, 'atas');
    close(e.x1, 0.2, 0.004, 'kanan');
    assert.ok(where(out, 'Pojok').x < 0.01);
  });

  await test('6. Sesi sunting kedua tidak mengubah hasil sesi pertama (bug lama: nama resource sama)', async () => {
    const f = makePdf('sesi.pdf', [{ ops: '' }]);
    const red = { type: 'rect', pageIndex: 0, xNorm: 0.1, yNorm: 0.1, wNorm: 0.2, hNorm: 0.1, strokeColor: null, fillColor: '#ff0000', opacity: 0.5 };
    const img = { type: 'image', pageIndex: 0, xNorm: 0.1, yNorm: 0.5, wNorm: 0.2, hNorm: 0.14, imageDataUrl: `data:image/png;base64,${tinyImage().toString('base64')}` };
    await save({ filePath: f, outputPath: file('s1.pdf'), edits: [red, img] });
    const white = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 10, 10], false);
    white.clear(128);
    const grey = Buffer.from(white.asPNG()).toString('base64');
    await save({ filePath: file('s1.pdf'), outputPath: file('s2.pdf'), edits: [{ ...red, xNorm: 0.6, opacity: 0.1 }, { ...img, xNorm: 0.6, imageDataUrl: `data:image/png;base64,${grey}` }] });
    const [a, b] = [render(file('s1.pdf')), render(file('s2.pdf'))];
    for (const [x, y] of [[0.2, 0.15], [0.13, 0.52], [0.27, 0.62]]) assert.deepEqual(pixel(b, x, y), pixel(a, x, y));
    assert.ok(isColor(pixel(b, 0.7, 0.57), [128, 128, 128], 8));
  });

  await test('7. Proteksi password tetap ada, dan dokumen rusak/bukan PDF memberi pesan jelas', async () => {
    const f = makePdf('kunci.pdf', [{ ops: LONG }], { save: 'compress,encrypt=aes-256,user-password=buka,owner-password=pemilik,permissions=-4' });
    const r = await extract(f, 0, 'buka');
    const p = find(r, 'tetangga');
    const out = file('kunci-out.pdf');
    await save({ filePath: f, password: 'buka', outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: 'Sudah disunting' }] }] });
    assert.throws(() => open(out), /password/);
    assert.match(textOf(out, 0, 'buka'), /Sudah disunting/);
    const wrong = await editor.applyCanvasEdits({ filePath: f, password: 'salah', edits: [{ type: 'rect', pageIndex: 0 }] });
    assert.equal(wrong.code, 'PASSWORD_WRONG');
    fs.writeFileSync(file('sampah.pdf'), 'ini bukan pdf');
    for (const fn of ['extractEditableTextLines', 'applyCanvasEdits', 'findAndReplaceText', 'listPageImages']) {
      const bad = await editor[fn]({ filePath: file('sampah.pdf'), edits: [{ type: 'rect', pageIndex: 0 }], findText: 'x' });
      assert.equal(bad.ok, false);
      assert.match(bad.error, /PDF/);
    }
    const far = await editor.applyCanvasEdits({ filePath: f, password: 'buka', edits: [{ type: 'rect', pageIndex: 9, xNorm: 0, yNorm: 0, wNorm: 0.1, hNorm: 0.1 }] });
    assert.match(far.error, /Halaman 10 tidak ada/);
  });

  await test('8. Bentuk berukuran dan berarah benar di halaman 0/90/180/270 dengan CropBox bergeser dan UserUnit', async () => {
    const pages = [0, 90, 180, 270].map((rotate, i) => ({ rotate, box: [0, 0, 400, 500], crop: [50, 80, 350, 480], ops: '', userUnit: i === 3 ? 2 : 0 }));
    const f = makePdf('rotasi.pdf', pages);
    const box = { xNorm: 0.1, yNorm: 0.2, wNorm: 0.5, hNorm: 0.1 };
    const shapes = {
      rect: { type: 'rect', ...box, strokeColor: null, fillColor: '#ff0000' },
      ellipse: { type: 'ellipse', ...box, strokeColor: null, fillColor: '#ff0000' },
      whiteout: { type: 'whiteout', ...box, fillColor: '#ff0000' },
      highlight: { type: 'highlight', ...box, color: '#ff0000', opacity: 1 },
      polygon: { type: 'polygon', points: [{ xNorm: 0.1, yNorm: 0.2 }, { xNorm: 0.6, yNorm: 0.2 }, { xNorm: 0.6, yNorm: 0.3 }, { xNorm: 0.1, yNorm: 0.3 }], strokeColor: null, fillColor: '#ff0000' },
      polyline: { type: 'polyline', points: [{ xNorm: 0.1, yNorm: 0.2 }, { xNorm: 0.6, yNorm: 0.3 }], strokeColor: '#ff0000', strokeWidth: 1 },
      line: { type: 'line', x1Norm: 0.1, y1Norm: 0.2, x2Norm: 0.6, y2Norm: 0.3, strokeColor: '#ff0000', strokeWidth: 1 },
      arrow: { type: 'arrow', x1Norm: 0.1, y1Norm: 0.2, x2Norm: 0.6, y2Norm: 0.3, strokeColor: '#ff0000', strokeWidth: 1 },
      pen: { type: 'pen', points: [{ xNorm: 0.1, yNorm: 0.2 }, { xNorm: 0.35, yNorm: 0.25 }, { xNorm: 0.6, yNorm: 0.3 }], strokeColor: '#ff0000', strokeWidth: 1 },
      stamp: { type: 'stamp', ...box, label: 'OK', color: '#ff0000', opacity: 1 },
    };
    for (const [name, shape] of Object.entries(shapes)) {
      const out = file(`rotasi-${name}.pdf`);
      await save({ filePath: f, outputPath: out, edits: pages.map((_, pageIndex) => ({ ...shape, pageIndex })) });
      for (let i = 0; i < 4; i++) {
        const e = extent(render(out, i), (r, g) => r > 180 && g < 120);
        assert.ok(e, `${name} harus terlihat di halaman ${i + 1}`);
        for (const [k, v] of Object.entries({ x0: 0.1, y0: 0.2, x1: 0.6, y1: 0.3 })) close(e[k], v, name === 'arrow' ? 0.025 : 0.011, `${name} hal ${i + 1} ${k}`);
      }
    }
    // Panah: kepala ada di ujung kedua.
    const tip = render(file('rotasi-arrow.pdf'), 1, 2);
    const width = (from, to) => {
      const e = extent({ ...tip, data: tip.data }, () => false);
      void e;
      let n = 0;
      for (let x = Math.floor(from * tip.w); x < to * tip.w; x++) for (let y = 0; y < tip.h; y++) if (tip.data[y * tip.stride + x * 3 + 1] < 120) n++;
      return n;
    };
    assert.ok(width(0.56, 0.6) > 1.5 * width(0.1, 0.14));
  });

  await test('9. Kotak teks baru: turun baris, rata, garis bawah, rotasi, huruf di luar font pilihan', async () => {
    const f = makePdf('baru.pdf', [{ ops: '' }]);
    const out = file('baru-out.pdf');
    const r = await save({
      filePath: f, outputPath: out,
      edits: [
        { id: 't', type: 'text', pageIndex: 0, xNorm: 0.1, yNorm: 0.1, wNorm: 0.3, align: 'right', lineHeight: 1.5, bgColor: '#00ff00', runs: [{ text: 'Teks baru yang cukup panjang untuk turun ', fontFamily: 'Arial', fontSize: 14 }, { text: 'beberapa baris', bold: true, underline: true, color: '#ff0000', fontFamily: 'Arial', fontSize: 14 }] },
        { id: 'r', type: 'text', pageIndex: 0, xNorm: 0.5, yNorm: 0.5, wNorm: 0.3, rotation: 90, runs: [{ text: 'Tegak', fontFamily: 'Arial', fontSize: 20 }] },
        { id: 'u', type: 'text', pageIndex: 0, xNorm: 0.1, yNorm: 0.8, text: 'Suhu ≥ 5 ☃', fontFamily: 'Arial', fontSize: 12 },
      ],
    });
    assert.match(textOf(out).replace(/\s+/g, ' '), /Teks baru yang cukup panjang untuk turun beberapa baris/);
    assert.ok((r.warnings || []).some((w) => /☃/.test(w)), 'font pengganti harus dilaporkan');
    const back = await extract(out);
    assert.equal(find(back, 'Tegak').rotation, 90);
    const img = render(out, 0, 2);
    const bg = extent(img, (a, g, b) => g > 200 && a < 80 && b < 80);
    close(bg.x1 - bg.x0, 0.3 + 6 / 595, 0.01, 'lebar latar');
    const line = extent(img, (a, g) => a > 180 && g < 100);
    close(line.x1, 0.4, 0.006, 'rata kanan');
    assert.ok(fs.statSync(out).size < 120000, 'font harus dipangkas');
  });

  await test('9b. File yang berubah selagi hasilnya disiapkan tidak ditimpa', async () => {
    const f = makePdf('selagi.pdf', [{ ops: LONG }]);
    const { size, mtimeMs } = fs.statSync(f);
    const edits = [{ type: 'rect', pageIndex: 0, xNorm: 0.5, yNorm: 0.5, wNorm: 0.1, hNorm: 0.1 }];
    for (const expected of [{ size: size + 1, mtimeMs }, { size, mtimeMs: mtimeMs - 5000 }]) {
      const before = fs.readFileSync(f);
      const res = await editor.applyCanvasEdits({ filePath: f, edits, outputPath: f, expected });
      assert.deepEqual([res.ok, res.code], [false, 'FILE_CHANGED'], JSON.stringify(res));
      assert.match(res.error, /^"selagi\.pdf" berubah selagi hasilnya disiapkan, jadi tidak ditimpa/);
      assert.deepEqual(fs.readFileSync(f), before);
    }
    // Disimpan pihak lain tepat selagi file sementaranya ditulis.
    const { writeFileSync } = fs;
    const other = Buffer.concat([fs.readFileSync(f), Buffer.from('\n% disimpan pihak lain\n')]);
    const names = fs.readdirSync(tmpDir);
    fs.writeFileSync = (target, ...rest) => {
      writeFileSync(target, ...rest);
      if (typeof target === 'number') writeFileSync(f, other);
    };
    try {
      const late = await editor.applyCanvasEdits({ filePath: f, edits, outputPath: f, expected: { size, mtimeMs } });
      assert.deepEqual([late.ok, late.code], [false, 'FILE_CHANGED'], JSON.stringify(late));
    } finally {
      fs.writeFileSync = writeFileSync;
    }
    assert.deepEqual(fs.readFileSync(f), other);
    assert.deepEqual(fs.readdirSync(tmpDir), names, 'file sementara tertinggal');
    const now = fs.statSync(f);
    const res = await editor.applyCanvasEdits({ filePath: f, edits, outputPath: f, expected: { size: now.size, mtimeMs: now.mtimeMs } });
    assert.equal(res.ok, true, res.error);
    const gone = path.join(tmpDir, 'belum ada.pdf');
    assert.equal((await editor.applyCanvasEdits({ filePath: f, edits, outputPath: gone, expected: { size, mtimeMs } })).ok, true);
  });

  await test('10. Pratinjau tanpa menulis file: kotak hasil benar, berulang, dan file asal tidak tersentuh', async () => {
    const f = makePdf('pratinjau.pdf', [{ ops: LONG }, { ops: 'BT /F1 12 Tf 60 700 Td (Dua) Tj ET' }]);
    const original = fs.readFileSync(f);
    const files = fs.readdirSync(tmpDir).length;
    const p = find(await extract(f), 'Kalimat');
    const edits = [{ id: 'x', type: 'text-edit', pageIndex: 0, paragraphId: p.id, xNorm: p.xNorm, yNorm: p.yNorm, wNorm: p.wNorm / 2, runs: p.runs }, { id: 'k', type: 'rect', pageIndex: 0, xNorm: 0.5, yNorm: 0.5, wNorm: 0.1, hNorm: 0.1 }, { id: 'lain', type: 'rect', pageIndex: 1, xNorm: 0.5, yNorm: 0.5, wNorm: 0.1, hNorm: 0.1 }];
    const a = await editor.applyCanvasEdits({ filePath: f, edits, previewOnly: true, previewPageIndex: 0, previewMaxEdge: 800 });
    assert.equal(a.ok, true, a.error);
    assert.equal(a.previewPageIndex, 0);
    assert.deepEqual(Object.keys(a.boxes).sort(), ['k', 'x']);
    close(a.boxes.x.wNorm, p.wNorm / 2, 1e-3, 'lebar baru');
    assert.ok(a.boxes.x.hNorm > p.hNorm * 1.6, 'tinggi mengikuti teks');
    const b = await editor.applyCanvasEdits({ filePath: f, edits, previewOnly: true, previewPageIndex: 0, previewMaxEdge: 800 });
    assert.equal(b.previewDataUrl, a.previewDataUrl, 'pratinjau ulang harus sama');
    const clean = await editor.applyCanvasEdits({ filePath: f, edits: [], previewOnly: true, previewPageIndex: 0, previewMaxEdge: 842 });
    const png = new mupdf.Image(Buffer.from(clean.previewDataUrl.split(',')[1], 'base64')).toPixmap();
    assert.equal(png.getHeight(), 842);
    assert.ok(Buffer.from(png.getPixels().slice()).equals(Buffer.from(render(f).data)), 'tanpa suntingan, halaman kembali seperti semula');
    assert.ok(fs.readFileSync(f).equals(original));
    assert.equal(fs.readdirSync(tmpDir).length, files);
  });

  await test('11. Memindah dan memutar paragraf di halaman berotasi', async () => {
    const f = makePdf('pindah.pdf', [{ rotate: 90, box: [0, 0, 500, 700], crop: [20, 30, 480, 650], ops: 'BT /F1 14 Tf 0 1 -1 0 200 100 Tm (Teks tegak) Tj ET' }]);
    const p = find(await extract(f), 'tegak');
    assert.equal(p.rotation, 0);
    const out = file('pindah-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, xNorm: p.xNorm + 0.2, yNorm: p.yNorm + 0.3, runs: p.runs }] });
    const q = find(await extract(out), 'tegak');
    close(q.xNorm, p.xNorm + 0.2, 1e-3, 'x');
    close(q.yNorm, p.yNorm + 0.3, 1e-3, 'y');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, rotation: 30, runs: p.runs }] });
    const s = find(await extract(out), 'tegak');
    close(s.rotation, 30, 0.1, 'sudut');
    close(s.xNorm, p.xNorm, 2e-3, 'titik tengah tetap (x)');
    close(s.yNorm, p.yNorm, 2e-3, 'titik tengah tetap (y)');
  });

  await test('12. Font tertanam sebagian: huruf yang ada memakai font asli, yang tidak ada dilaporkan', async () => {
    const f = makePdf('kosong.pdf', [{ ops: '' }]);
    const src = file('sebagian.pdf');
    await save({ filePath: f, outputPath: src, edits: [{ type: 'text', pageIndex: 0, xNorm: 0.1, yNorm: 0.1, text: 'Harga beras naik', fontFamily: 'Times New Roman', fontSize: 14 }] });
    const p = find(await extract(src), 'Harga');
    assert.match(p.runs[0].originalPdfFont, /Times/i);
    const same = await save({ filePath: src, outputPath: file('sebagian-1.pdf'), edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: 'Harga beras naik segera' }] }] });
    assert.equal(same.warnings, undefined);
    const doc = open(file('sebagian-1.pdf'));
    const names = [];
    doc.findPage(0).get('Resources', 'Font').forEach((v, k) => names.push(k));
    doc.destroy();
    assert.equal(names.length, 3, 'F1, F2, dan font asli saja: tidak perlu font baru');
    const other = await save({ filePath: src, outputPath: file('sebagian-2.pdf'), edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: 'Harga beras WOW' }] }] });
    assert.equal(other.warnings, undefined, 'huruf tambahan diambil dari font yang sama, jadi tidak perlu dilaporkan');
    assert.match(textOf(file('sebagian-2.pdf')), /Harga beras WOW/);

    // Font dokumen tidak terpasang di komputer ini: huruf tambahannya pasti tampak lain, jadi dilaporkan.
    const foreign = open(src);
    foreign.findPage(0).get('Resources', 'Font').forEach((font) => {
      const inner = font.get('DescendantFonts');
      for (const f2 of [font, ...(inner.isNull() ? [] : [inner.get(0)])]) if (!f2.get('BaseFont').isNull()) f2.put('BaseFont', foreign.newName('ABCDEF+KebunSerif'));
    });
    fs.writeFileSync(file('sebagian-asing.pdf'), foreign.saveToBuffer('').asUint8Array());
    foreign.destroy();
    const q = find(await extract(file('sebagian-asing.pdf')), 'Harga');
    const strange = await save({ filePath: file('sebagian-asing.pdf'), outputPath: file('sebagian-3.pdf'), edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: q.id, runs: [{ ...q.runs[0], text: 'Harga beras WOW' }] }] });
    assert.ok(strange.warnings?.some((w) => /KebunSerif/.test(w) && /"W"/.test(w)), String(strange.warnings));
  });

  await test('13. Daftar gambar, pindah/putar/cermin di tempat, hapus, ganti, dan ekstrak', async () => {
    const f = makePdf('gambar.pdf', [{ ops: 'q 100 0 0 100 100 600 cm /Im1 Do Q 0 0 1 rg 150 620 100 20 re f', xobjects: { Im1: (d) => tinyImage(d) } }]);
    const { images } = await editor.listPageImages({ filePath: f, pageIndex: 0 });
    assert.equal(images.length, 1);
    const [im] = images;
    close(im.xNorm, 100 / 595, 1e-3, 'x');
    close(im.yNorm, 142 / 842, 1e-3, 'y');
    assert.equal(im.pixelWidth, 40);
    assert.equal(im.dpi, 29);
    assert.equal(im.inForm, false);
    const out = file('gambar-out.pdf');
    const at = (b, u, v) => [b.xNorm + u * b.wNorm, b.yNorm + v * b.hNorm];
    await save({ filePath: f, outputPath: out, edits: [{ type: 'image-edit', pageIndex: 0, imageId: im.id, action: 'place', xNorm: 0.2, yNorm: 0.2, wNorm: 0.3, hNorm: 0.1, flipH: true }] });
    let px = render(out);
    const b = { xNorm: 0.2, yNorm: 0.2, wNorm: 0.3, hNorm: 0.1 };
    assert.ok(isColor(pixel(px, ...at(b, 0.1, 0.1)), [0, 160, 0]), 'kiri-atas menjadi hijau setelah dicerminkan');
    assert.ok(isColor(pixel(px, ...at(b, 0.9, 0.9)), [0, 0, 255]));
    // Kotak biru digambar setelah gambar: urutan tumpukannya harus tetap di atas.
    assert.ok(isColor(pixel(px, 200 / 595, (842 - 630) / 842), [0, 0, 255]));
    await save({ filePath: f, outputPath: out, edits: [{ type: 'image-edit', pageIndex: 0, imageId: im.id, action: 'place', rotation: 90 }] });
    px = render(out);
    assert.ok(isColor(pixel(px, ...at(im, 0.9, 0.1)), [255, 0, 0]), 'putar 90° searah jarum jam: merah ke kanan-atas');
    assert.equal((await editor.listPageImages({ filePath: out, pageIndex: 0 })).images[0].rotation, 90);
    await save({ filePath: f, outputPath: out, edits: [{ type: 'image-edit', pageIndex: 0, imageId: im.id, action: 'delete' }] });
    assert.ok(isColor(pixel(render(out), ...at(im, 0.1, 0.1)), [255, 255, 255], 2));
    assert.ok(!fs.readFileSync(out).includes('/Subtype/Image'), 'data gambar yang dihapus tidak boleh tertinggal di file');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'image-edit', pageIndex: 0, imageId: im.id, action: 'replace', imageDataUrl: `data:image/png;base64,${tinyImage().toString('base64')}`, crop: { left: 0.5 } }] });
    assert.ok(isColor(pixel(render(out), ...at(im, 0.1, 0.1)), [0, 160, 0]), 'crop kiri 50% menyisakan separuh kanan');
    const ex = await editor.extractPageImage({ filePath: f, pageIndex: 0, imageId: im.id });
    const back = new mupdf.Image(Buffer.from(ex.dataUrl.split(',')[1], 'base64'));
    assert.equal(back.getWidth(), 40);
    const asFile = await editor.extractPageImage({ filePath: f, pageIndex: 0, imageId: im.id, outputPath: file('ekstrak.png') });
    assert.ok(fs.statSync(asFile.outputPath).size > 50);
  });

  await test('14. Gambar terpotong area klip tetap terlihat setelah dipindah; gambar sebaris; pindaian ditandai latar', async () => {
    const f = makePdf('klip.pdf', [
      { ops: 'q 100 600 50 100 re W n q 100 0 0 100 100 600 cm /Im1 Do Q Q', xobjects: { Im1: (d) => tinyImage(d) } },
      { ops: 'q 80 0 0 80 100 600 cm BI /W 2 /H 1 /BPC 8 /CS /RGB /F /AHx ID FF000000FF00> EI Q BT /F1 12 Tf 60 500 Td (Sesudah gambar) Tj ET' },
      { ops: 'q 595 0 0 842 0 0 cm /Im1 Do Q', xobjects: { Im1: (d) => tinyImage(d) } },
    ]);
    const [a] = (await editor.listPageImages({ filePath: f, pageIndex: 0 })).images;
    close(a.wNorm, 50 / 595, 1e-3, 'hanya bagian yang terlihat');
    const out = file('klip-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'image-edit', pageIndex: 0, imageId: a.id, xNorm: 0.6, yNorm: 0.6, wNorm: 0.1, hNorm: 0.1 }] });
    const px = render(out);
    assert.ok(isColor(pixel(px, 0.61, 0.61), [255, 0, 0]) && isColor(pixel(px, 0.69, 0.69), [0, 0, 255]), 'potongan bawaan dipertahankan');
    assert.ok(isColor(pixel(px, 120 / 595, (842 - 690) / 842), [255, 255, 255], 2));
    const inl = (await editor.listPageImages({ filePath: f, pageIndex: 1 })).images[0];
    assert.equal(inl.pixelWidth, 2);
    const raw = await editor.extractPageImage({ filePath: f, pageIndex: 1, imageId: inl.id });
    assert.equal(raw.ok, true, raw.error);
    await save({ filePath: f, outputPath: out, edits: [{ type: 'image-edit', pageIndex: 1, imageId: inl.id, xNorm: 0.5, yNorm: 0.1, wNorm: 0.2, hNorm: 0.1 }] });
    assert.ok(isColor(pixel(render(out, 1), 0.52, 0.15), [255, 0, 0]));
    assert.match(textOf(out, 1), /Sesudah gambar/);
    assert.equal((await editor.listPageImages({ filePath: f, pageIndex: 2 })).images[0].background, true);
  });

  await test('15. Form XObject yang dipakai dua halaman: hanya halaman yang disunting berubah', async () => {
    let shared = null;
    const form = (doc, fontDict) => {
      if (shared) return shared;
      const d = doc.newDictionary();
      d.put('Type', doc.newName('XObject'));
      d.put('Subtype', doc.newName('Form'));
      const bb = doc.newArray();
      [0, 0, 400, 100].forEach((v) => bb.push(v));
      d.put('BBox', bb);
      const res = doc.newDictionary();
      res.put('Font', fontDict());
      const xo = doc.newDictionary();
      xo.put('Im1', tinyImage(doc));
      res.put('XObject', xo);
      d.put('Resources', res);
      shared = doc.addStream('BT /F1 12 Tf 10 50 Td (Kop surat lama) Tj ET q 40 0 0 40 300 30 cm /Im1 Do Q', d);
      return shared;
    };
    const ops = 'q 1 0 0 1 60 700 cm /Fm1 Do Q BT /F1 12 Tf 60 600 Td (Isi) Tj ET';
    const f = makePdf('form.pdf', [{ ops, xobjects: { Fm1: form } }, { ops, xobjects: { Fm1: form } }]);
    const r = await extract(f);
    const p = find(r, 'Kop surat');
    const im = (await editor.listPageImages({ filePath: f, pageIndex: 0 })).images[0];
    assert.equal(im.inForm, true);
    const out = file('form-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: 'Kop surat BARU' }] }, { type: 'image-edit', pageIndex: 0, imageId: im.id, xNorm: 0.1, yNorm: 0.6, wNorm: 0.2, hNorm: 0.1 }] });
    assert.match(textOf(out, 0), /Kop surat BARU/);
    assert.doesNotMatch(textOf(out, 0), /lama/);
    assert.match(textOf(out, 1), /Kop surat lama/);
    assert.ok(isColor(pixel(render(out, 0), 0.12, 0.62), [255, 0, 0]), 'gambar keluar dari batas form');
    assert.ok(isColor(pixel(render(out, 1), 370 / 595, (842 - 765) / 842), [255, 0, 0]), 'halaman lain tetap');
  });

  await test('16. Cari & ganti: teks sesudahnya ikut bergeser, per temuan, regex, kata utuh, rentang halaman', async () => {
    const f = makePdf('cari.pdf', [
      { ops: 'BT /F1 12 Tf 60 700 Td (Kepada PT Lama di tempat, dari PT Lama.) Tj ET' },
      { ops: 'BT /F1 12 Tf 60 700 Td (Nomor 2025-01 dan PT Lamanya) Tj ET' },
    ]);
    const pre = await editor.findAndReplaceText({ filePath: f, findText: 'pt lama', previewOnly: true });
    assert.equal(pre.totalMatches, 3);
    assert.equal(pre.matches[0].match, 'PT Lama');
    assert.equal(pre.matches[0].before, 'Kepada ');
    close(pre.matches[0].xNorm, where(f, 'PT Lama').x, 2e-3, 'kotak temuan');
    const out = file('cari-out.pdf');
    let r = await editor.findAndReplaceText({ filePath: f, findText: 'PT Lama', replaceText: 'PT Perkebunan Nusantara Baru', outputPath: out });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.totalReplaced, 3);
    assert.deepEqual(r.perPage, [{ pageNumber: 1, count: 2 }, { pageNumber: 2, count: 1 }]);
    assert.equal(textOf(out).replace(/\s+/g, ' ').trim(), 'Kepada PT Perkebunan Nusantara Baru di tempat, dari PT Perkebunan Nusantara Baru.');
    assert.ok(where(out, 'di tempat').x > where(f, 'di tempat').x + 0.1, 'teks sesudahnya harus bergeser');
    r = await editor.findAndReplaceText({ filePath: f, findText: 'PT Lama', replaceText: 'CV X', matchIds: [pre.matches[1].id], outputPath: out });
    assert.equal(r.totalReplaced, 1);
    assert.match(textOf(out), /Kepada PT Lama di tempat, dari CV X\./);
    r = await editor.findAndReplaceText({ filePath: f, findText: 'PT Lama', replaceText: 'CV', wholeWord: true, previewOnly: true });
    assert.equal(r.totalMatches, 2);
    r = await editor.findAndReplaceText({ filePath: f, findText: '(\\d{4})-(\\d+)', replaceText: '$2/$1', regex: true, pageRange: '2', outputPath: out });
    assert.match(textOf(out, 1), /Nomor 01\/2025 dan/);
    assert.match((await editor.findAndReplaceText({ filePath: f, findText: '(', regex: true })).error, /regex/);
    assert.match((await editor.findAndReplaceText({ filePath: f, findText: 'tidak ada' })).error, /tidak ditemukan/);
    assert.equal((await editor.findAndReplaceText({ filePath: f, findText: '$1 (', previewOnly: true })).totalMatches, 0);
  });

  await test('17. Teks tersembunyi (hasil OCR) tidak diganti diam-diam', async () => {
    const f = makePdf('ocr.pdf', [{ ops: 'q 595 0 0 842 0 0 cm /Im1 Do Q BT 3 Tr /F1 12 Tf 60 700 Td (Teks pindaian) Tj ET', xobjects: { Im1: (d) => tinyImage(d) } }]);
    const r = await editor.findAndReplaceText({ filePath: f, findText: 'pindaian', replaceText: 'x', outputPath: file('ocr-out.pdf') });
    assert.equal(r.ok, false);
    assert.match(r.error, /hasil pindai/);
    assert.equal(fs.existsSync(file('ocr-out.pdf')), false);
    assert.equal((await editor.extractEditableTextLines({ filePath: f, pageIndexes: [0] })).pages[0].isLikelyScanned, true);
  });

  await test('18. Teks pengganti lama (ActualText) dan potongan sempit (gaya Excel) tidak merusak hasil', async () => {
    const f = makePdf('excel.pdf', [{
      ops: '/Span <</ActualText (Rahasia lama)/MCID 3>> BDC q 60 690 60 20 re W n BT /F1 12 Tf 62 695 Td (Sel A) Tj ET Q EMC\nq 60 640 60 20 re W n BT /F1 12 Tf 62 645 Td (Sel B) Tj ET Q',
    }]);
    const p = find(await extract(f), 'Sel A');
    const out = file('excel-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: 'Sel A yang isinya jauh lebih panjang' }] }] });
    assert.doesNotMatch(textOf(out), /Rahasia lama/);
    const ink = extent({ ...render(out, 0, 2) }, (r) => r < 120);
    assert.ok(ink.x1 > 0.4, `teks baru tidak boleh terpotong area sel (${ink.x1})`);
  });

  await test('19. Dokumen bertanda tangan digital: byte lama tetap utuh (revisi baru)', async () => {
    const f = makePdf('ttd.pdf', [{ ops: LONG }], {
      after(doc) {
        const sig = doc.newDictionary();
        sig.put('FT', doc.newName('Sig'));
        sig.put('T', doc.newString('Tanda1'));
        const v = doc.newDictionary();
        v.put('Type', doc.newName('Sig'));
        sig.put('V', doc.addObject(v));
        const fields = doc.newArray();
        fields.push(doc.addObject(sig));
        const form = doc.newDictionary();
        form.put('Fields', fields);
        core.getCatalog(doc).put('AcroForm', doc.addObject(form));
      },
    });
    const p = find(await extract(f), 'tetangga');
    const out = file('ttd-out.pdf');
    const r = await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: 'Paragraf diubah.' }] }] });
    assert.ok(r.warnings.some((w) => /tanda tangan/i.test(w)));
    const [a, b] = [fs.readFileSync(f), fs.readFileSync(out)];
    assert.ok(b.subarray(0, a.length).equals(a), 'byte asli harus menjadi awal file hasil');
    assert.match(textOf(out), /Paragraf diubah\./);
  });

  await test('20. Suntingan yang tidak bisa dikerjakan ditolak dengan jelas, bukan dilewati diam-diam', async () => {
    const f = makePdf('tolak.pdf', [{ ops: LONG }]);
    for (const [ed, pola] of [
      [{ type: 'text-edit', paragraphId: 'p0-t9-xxxx', runs: [] }, /tidak ditemukan lagi/],
      [{ type: 'image', imageDataUrl: 'data:image/png;base64,AAAA' }, /Gambar tidak bisa dibaca/],
      [{ type: 'image', imagePath: file('hilang.png') }, /tidak ditemukan/],
      [{ type: 'segitiga' }, /tidak dikenal/],
      [{ type: 'pen', points: [] }, /titik/],
    ]) {
      const r = await editor.applyCanvasEdits({ filePath: f, outputPath: file('tolak-out.pdf'), edits: [{ pageIndex: 0, ...ed }] });
      assert.equal(r.ok, false);
      assert.match(r.error, pola);
      const pv = await editor.applyCanvasEdits({ filePath: f, previewOnly: true, previewPageIndex: 0, edits: [{ pageIndex: 0, ...ed }] });
      assert.equal(pv.ok, true);
      assert.match(pv.warnings[0], pola);
    }
    assert.equal(fs.existsSync(file('tolak-out.pdf')), false);
  });

  await test('21. Foto dengan orientasi EXIF tampil tegak', async () => {
    const f = makePdf('exif.pdf', [{ ops: '' }]);
    const px = new mupdf.Image(tinyImage()).toPixmap();
    const jpg = Buffer.from(px.asJPEG(95));
    px.destroy();
    const exif = Buffer.from([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]);
    const turned = Buffer.concat([jpg.subarray(0, 2), exif, jpg.subarray(2)]);
    const out = file('exif-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'image', pageIndex: 0, xNorm: 0.1, yNorm: 0.1, wNorm: 0.2, hNorm: 0.14, imageDataUrl: `data:image/jpeg;base64,${turned.toString('base64')}` }] });
    const img = render(out);
    // Orientasi 6: gambar mentah diputar 90° searah jarum jam → merah di kanan-atas, biru di kiri-atas.
    assert.ok(isColor(pixel(img, 0.28, 0.12), [255, 0, 0]), String(pixel(img, 0.28, 0.12)));
    assert.ok(isColor(pixel(img, 0.12, 0.12), [0, 0, 255]));
  });

  await test('22. Katalog font: tersimpan di disk, tahan file font rusak dan cache rusak', async () => {
    const { execFileSync } = require('node:child_process');
    const cache = path.join(process.env.PDFPRO_CACHE_DIR, 'pdfpro-font-catalog.json');
    const fonts = editor.getAvailableFonts();
    assert.equal(fonts.ok, true);
    assert.ok(fs.existsSync(cache), 'cache harus ditulis ke PDFPRO_CACHE_DIR');
    assert.equal(fonts.totalCount, fonts.popular.length + fonts.system.length + fonts.standard.length);
    const ask = (env) => JSON.parse(execFileSync(process.execPath, ['-e', `const f=require(${JSON.stringify(path.join(__dirname, '../src/main/font-catalog.js'))}).getAvailableFontsForUI();console.log(JSON.stringify({n:f.totalCount,names:f.system.concat(f.popular).map(x=>x.name)}))`], { env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' } }).toString());
    fs.writeFileSync(cache, '{"key":"rusak');
    assert.equal(ask({}).n, fonts.totalCount);
    const userFonts = path.join(tmpDir, 'lokal', 'Microsoft', 'Windows', 'Fonts');
    fs.mkdirSync(userFonts, { recursive: true });
    for (const [n, size] of [['rusak.ttf', 300], ['kosong.otf', 0], ['potong.ttc', 14]]) fs.writeFileSync(path.join(userFonts, n), Buffer.alloc(size, 0x41));
    if (process.platform === 'win32') assert.ok(ask({ LOCALAPPDATA: path.join(tmpDir, 'lokal') }).n > 3, 'font rusak tidak boleh menjatuhkan katalog');
  });

  await test('23. Pemenggalan kata disambung, kata ulang tidak; baris pendek menjadi ganti baris', async () => {
    const f = makePdf('penggal.pdf', [{
      ops: [
        'BT /F1 12 Tf 14 TL 60 700 Td (Perusahaan melakukan pembung-) Tj T* (kusan ulang seluruh buku-) Tj T* (buku lama di gudang pusat Medan) Tj T* (lalu selesai.) Tj ET',
        'BT /F1 12 Tf 14 TL 60 600 Td (PT Contoh) Tj T* (Jalan Merdeka 1) Tj T* (Medan) Tj ET',
      ].join('\n'),
    }]);
    const r = await extract(f);
    const p = find(r, 'Perusahaan');
    assert.equal(textRuns(p), 'Perusahaan melakukan pembungkusan ulang seluruh buku-buku lama di gudang pusat Medan lalu selesai.');
    assert.equal(textRuns(find(r, 'PT Contoh')), 'PT Contoh\nJalan Merdeka 1\nMedan');
    const out = file('penggal-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: textRuns(p).replace('Perusahaan', 'Kantor') }] }] });
    const t = textOf(out).replace(/\s+/g, ' ');
    assert.match(t, /Kantor melakukan pembungkusan ulang seluruh buku-/);
    assert.doesNotMatch(t, /pembung-/);
  });

  await test('24. Isi halaman yang tidak menutup q tidak menggeser objek baru; spasi ganda di kata miring & teks dua warna aman', async () => {
    const f = makePdf('terbuka.pdf', [{ ops: 'q 0.5 0 0 0.5 0 0 cm 0 0 200 200 re W n BT /F1 12 Tf 20 20 Td 1 0 0 rg (Merah) Tj 0 0 1 rg ( biru) Tj ET' }]);
    const out = file('terbuka-out.pdf');
    const p = find(await extract(f), 'Merah');
    assert.deepEqual(p.runs.map((x) => [x.text.trim(), x.color]), [['Merah', '#ff0000'], ['biru', '#0000ff']]);
    close(p.runs[0].fontSize, 6, 0.01, 'ukuran seperti yang tampil');
    const rect = { type: 'rect', pageIndex: 0, xNorm: 0.5, yNorm: 0.5, wNorm: 0.2, hNorm: 0.1, strokeColor: null, fillColor: '#00ff00' };
    for (const edits of [[rect], [rect, { type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [p.runs[0], { ...p.runs[1], text: ' biru muda' }] }]]) {
      await save({ filePath: f, outputPath: out, edits });
      const img = render(out);
      const e = extent(img, (r, g, b) => g > 200 && r < 80 && b < 80);
      close(e.x0, 0.5, 0.004, 'x');
      close(e.y1, 0.6, 0.004, 'y');
      assert.ok(extent(img, (r, g, b) => r > 180 && g < 120 && b < 120) && extent(img, (r, g, b) => b > 180 && g < 120 && r < 120), 'kedua warna teks tetap');
    }
    assert.match(textOf(out), /Merah biru muda/);
  });

  await test('25. Jarak huruf, lebar, dan naik-turun teks lama tidak menular ke teks baru', async () => {
    const sizes = [];
    for (const state of ['', '3 Tc', '150 Tz', '10 Ts', '8 Tw']) {
      const f = makePdf('keadaan.pdf', [{ ops: `BT ${state} /F1 20 Tf 72 700 Td (Kontrak kerja) Tj ET` }]);
      const p = (await extract(f)).paragraphs[0];
      const out = file('keadaan-out.pdf');
      await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], text: 'Kontrak kerja', fontFamily: 'Times New Roman' }] }] });
      const doc = open(out);
      const [word] = doc.loadPage(0).search('Kontrak');
      doc.destroy();
      assert.ok(word, `teks harus tetap bisa dicari (${state})`);
      sizes.push([word[0][2] - word[0][0], word[0][1] + (state === '10 Ts' ? 10 : 0)]);
    }
    for (const [width, top] of sizes) {
      close(width, sizes[0][0], 0.2, 'lebar kata');
      close(top, sizes[0][1], 0.2, 'tinggi kata');
    }
  });

  await test('26. Hasil pindai: gaya tulisan dikenali dari gambarnya, dan hanya kata yang diganti yang berubah', async () => {
    const f = makeScan('pindai.pdf', LETTER, { rules: LETTER_RULES });
    const r = await extract(f);
    const look = (text) => {
      const p = find(r, text);
      assert.equal(p.scan, true);
      const { fontFamily, bold, italic, fontSize } = p.runs[0];
      return [fontFamily, bold, italic, fontSize];
    };
    assert.deepEqual(look('SURAT'), ['Times New Roman', true, false, 14]);
    assert.deepEqual(look('Nilai'), ['Times New Roman', false, false, 12]);
    assert.deepEqual(look('DISETUJUI'), ['Arial', true, false, 12]);
    const [red, , blue] = [1, 3, 5].map((i) => parseInt(find(r, 'DISETUJUI').runs[0].color.slice(i, i + 2), 16));
    assert.ok(blue > 130 && red < 70, find(r, 'DISETUJUI').runs[0].color);
    assert.equal(textRuns(find(r, 'Pelaksana')), 'Pelaksana wajib menyerahkan laporan kepada asisten kepala setiap minggu di kantor kebun.');
    assert.equal(find(r, 'Budi').runs[0].underline, true);

    const out = file('pindai-out.pdf');
    const before = render(f, 0, 3);
    const x0 = 87; // letak "kontrak" di gambarnya
    await save({ filePath: f, outputPath: out, edits: [replaceIn(find(r, 'Nilai'), 'kontrak', 'proyek')] });
    let after = render(out, 0, 3);
    const box = changedBox(before, after, 3);
    assert.ok(box[0] > x0 - 2 && box[2] < x0 + 39 && box[1] > 88 && box[3] < 105.5, `hanya kata itu yang berubah: ${box}`);
    assert.ok(inkIn(after, 3, [x0, 90, x0 + 33, 103]) > 150, 'kata baru tertulis');
    // "proyek" lebih pendek daripada "kontrak": kelebihan tempatnya dibagi rata ke kiri dan kanannya.
    for (const [a, b] of [[x0 - 2.3, x0 + 0.7], [x0 + 36, x0 + 38.2]]) assert.equal(inkIn(after, 3, [a, 90, b, 103], 200), 0, 'sisa kata lama harus hilang');
    assert.match(flat(out), /Nilai proyek sebesar 750\.000\.000 termasuk pajak Pelaksana wajib/);
    assert.doesNotMatch(flat(out), /kontrak/);
    // Suntingan berikutnya mengenali kata yang sudah diganti sebagai teks biasa dan sisanya tetap sebagai pindaian.
    const again = await extract(out);
    const joined = again.paragraphs.find((p) => textRuns(p).includes('proyek'));
    assert.ok(joined.scan && textRuns(joined) === 'Nilai proyek sebesar 750.000.000 termasuk pajak' && joined.runs.length === 1, 'kata pengganti tetap bagian dari paragrafnya');
    // Kata yang jauh lebih pendek: sisa barisnya merapat, spasinya sewajarnya.
    await save({ filePath: f, outputPath: out, edits: [replaceIn(find(r, 'Nilai'), 'kontrak', 'SPK')] });
    after = render(out, 0, 3);
    assert.equal(inkIn(after, 3, [290, 88, 400, 104], 200), 0, 'ujung kanan baris ikut bergeser');
    const doc = open(out);
    const [a, b] = ['SPK', 'sebesar'].map((word) => doc.loadPage(0).search(word)[0][0]);
    doc.destroy();
    close(b[0] - a[2], 3, 0.5, 'jarak antarkata');
  });

  await test('27. Hasil pindai: baris yang tidak muat disusun ulang; garis bawah, hapus, pindah, dan putar', async () => {
    const f = makeScan('pindai2.pdf', LETTER, { rules: LETTER_RULES });
    const r = await extract(f);
    const before = render(f, 0, 3);
    const out = file('pindai2-out.pdf');
    await save({ filePath: f, outputPath: out, edits: [replaceIn(find(r, 'Pelaksana'), 'laporan', 'laporan mingguan beserta seluruh lampirannya')] });
    assert.match(flat(out), /Pelaksana wajib menyerahkan laporan mingguan beserta seluruh lampirannya kepada asisten kepala setiap minggu di kantor kebun\. DISETUJUI/);
    let after = render(out, 0, 3);
    assert.ok(changedBox(before, after, 3, [128, 145])[0] > 230, 'awal baris pertama tetap gambar aslinya');
    assert.ok(inkIn(before, 3, [200, 145, 300, 158]) === 0 && inkIn(after, 3, [200, 145, 300, 158]) > 200, 'kata yang tidak muat turun ke baris kedua');

    await save({ filePath: f, outputPath: out, edits: [replaceIn(find(r, 'Budi'), 'Budi Santoso Wijaya', 'Siti')] });
    after = render(out, 0, 3);
    assert.equal(inkIn(after, 3, [330, 288, 420, 310], 200), 0, 'nama lama beserta garis bawahnya hilang');
    assert.ok(inkIn(after, 3, [300, 301.5, 318, 304.5]) > 60, 'garis bawah mengikuti nama baru');

    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: find(r, 'Nilai').id, runs: [] }] });
    after = render(out, 0, 3);
    assert.equal(inkIn(after, 3, [58, 88, 400, 104], 200), 0, 'paragraf terhapus dari gambar');
    assert.ok(inkIn(after, 3, [58, 104.5, 398, 107.5]) >= inkIn(before, 3, [58, 104.5, 398, 107.5]) - 40, 'garis tabel tetap');
    assert.doesNotMatch(flat(out), /750/);
    for (const zoom of [0.4, 0.5, 0.7, 1]) assert.equal(inkIn(render(out, 0, zoom), zoom, [58, 88, 400, 101], 225), 0, `tidak ada bayangan tulisan lama pada zoom ${zoom}`);

    const stamp = find(r, 'DISETUJUI');
    await save({ filePath: f, outputPath: out, edits: [replaceIn(stamp, '', '', { yNorm: stamp.yNorm + 0.2 })] });
    after = render(out, 0, 3);
    const blue = extent(after, (a, b, c) => c > 120 && a < 90);
    close(blue.y0 * 420, 211 + 84, 2, 'cap pindah ke bawah');
    assert.equal(flat(out).match(/DISETUJUI MANAJER/g).length, 1);
    await save({ filePath: f, outputPath: out, edits: [replaceIn(stamp, '', '', { rotation: 90 })] });
    const turned = extent(render(out, 0, 3), (a, b, c) => c > 120 && a < 90);
    assert.ok((turned.y1 - turned.y0) * 420 > 100 && (turned.x1 - turned.x0) * 595 < 14, 'cap diputar tegak');
  });

  await test('28. Hasil pindai dari program lain, di halaman berputar, dan bila gambarnya menutupi lapisan teksnya', async () => {
    for (const [label, options] of [['satu operator per baris', { layer: 'baris' }], ['halaman berputar', { turned: true }], ['gambar terakhir', { last: true }]]) {
      const f = makeScan('lain.pdf', LETTER, { rules: LETTER_RULES, ...options });
      const r = await extract(f);
      const p = find(r, 'Nilai');
      assert.deepEqual([p.scan, p.runs[0].fontFamily, p.runs[0].fontSize, p.rotation], [true, 'Times New Roman', 12, 0], label);
      const out = file('lain-out.pdf');
      await save({ filePath: f, outputPath: out, edits: [replaceIn(p, 'kontrak', 'proyek')] });
      const [before, after] = [render(f, 0, 3), render(out, 0, 3)];
      const box = changedBox(before, after, 3);
      const x0 = 87; // letak "kontrak" di gambarnya
      assert.ok(box[0] > x0 - 2 && box[2] < x0 + 39 && box[3] < 105.5, `${label}: ${box}`);
      assert.ok(inkIn(after, 3, [x0, 90, x0 + 33, 103]) > 150, `${label}: kata baru harus tampak`);
      assert.ok(flat(out).includes('proyek') && !flat(out).includes('kontrak'), label);
      if (!options.last) assert.match(flat(out), /Nilai proyek sebesar/, label);
    }
  });

  await test('29. Cari & ganti menjangkau tulisan hasil pindai', async () => {
    const f = makeScan('ganti.pdf', LETTER, { rules: LETTER_RULES });
    const out = file('ganti-out.pdf');
    const r = await editor.findAndReplaceText({ filePath: f, findText: 'asisten kepala', replaceText: 'manajer kebun', outputPath: out });
    assert.equal(r.ok, true, r.error);
    assert.match(flat(out), /kepada manajer kebun setiap/);
    const found = await extract(out);
    assert.equal(textRuns(find(found, 'manajer kebun')), 'Pelaksana wajib menyerahkan laporan kepada manajer kebun setiap minggu di kantor kebun.');
  });

  await test('30. Hasil pindai yang sudah disunting bisa disunting lagi seperti paragraf utuh', async () => {
    const f = makeScan('ulang.pdf', LETTER, { rules: LETTER_RULES });
    const [one, two, direct] = [file('ulang-1.pdf'), file('ulang-2.pdf'), file('ulang-langsung.pdf')];
    const edit = async (from, to, list) => {
      const r = await extract(from);
      await save({ filePath: from, outputPath: to, edits: list.map(([text, a, b, more]) => replaceIn(find(r, text), a, b, more)) });
    };
    await edit(f, one, [['Pelaksana', 'laporan', 'berkas'], ['Budi', 'Budi Santoso Wijaya', 'Siti Aminah'], ['DISETUJUI', 'MANAJER', 'DIREKTUR']]);
    const first = await extract(one);
    const whole = find(first, 'berkas');
    assert.deepEqual([whole.scan, textRuns(whole)], [true, 'Pelaksana wajib menyerahkan berkas kepada asisten kepala setiap minggu di kantor kebun.']);
    assert.deepEqual([whole.runs.length, whole.runs[0].fontFamily, whole.runs[0].fontSize], [1, 'Times New Roman', 12]);
    assert.equal(find(first, 'DIREKTUR').scan, true, 'cap masih memuat tulisan asli');
    const name = find(first, 'Siti');
    assert.ok(!name.scan && name.runs[0].underline && name.runs[0].bold, 'yang seluruhnya ditulis ulang menjadi teks biasa');
    const images = await editor.listPageImages({ filePath: one, pageIndex: 0 });
    assert.equal(images.images.length, 1, 'tambalan bukan gambar milik pengguna');

    // Kata baru diganti lagi, kata asli di baris lain juga diganti, dan nama bergaris bawah ditulis ulang.
    await edit(one, two, [['berkas', /berkas(.*)kantor/s, 'dokumen$1rumah'], ['Siti', 'Siti Aminah', 'Rahmat'], ['DIREKTUR', 'DIREKTUR', 'KEPALA']]);
    const want = 'Pelaksana wajib menyerahkan dokumen kepada asisten kepala setiap minggu di rumah kebun.';
    assert.equal(textRuns(find(await extract(two), 'dokumen')), want);
    assert.ok(flat(two).includes(want) && !/berkas|laporan|kantor|Siti|Budi|DIREKTUR|MANAJER/.test(flat(two)), flat(two));
    await edit(f, direct, [['Pelaksana', /laporan(.*)kantor/s, 'dokumen$1rumah'], ['Budi', 'Budi Santoso Wijaya', 'Rahmat'], ['DISETUJUI', 'MANAJER', 'KEPALA']]);
    const [a, b] = [render(two, 0, 2), render(direct, 0, 2)];
    let far = 0;
    for (let i = 0; i < 250 * 2 * a.stride; i++) if (Math.abs(a.data[i] - b.data[i]) > 60) far++;
    assert.ok(far < 60, `dua kali menyunting harus tampak sama dengan sekali menyunting (${far})`);
    assert.equal(inkIn(a, 2, [342, 288, 420, 310], 200), 0, 'garis bawah nama lama tidak tertinggal');

    // Mengganti kata yang sama berulang-ulang tidak menumpuk tambalan atau tanda.
    let [from, to] = [two, file('ulang-3.pdf')];
    for (const [old, next] of [['dokumen', 'surat'], ['surat', 'formulir'], ['formulir', 'dokumen']]) {
      await edit(from, to, [['Pelaksana', old, next]]);
      [from, to] = [to, to === file('ulang-3.pdf') ? file('ulang-4.pdf') : file('ulang-3.pdf')];
    }
    const count = (pathName) => {
      const doc = open(pathName);
      const stream = doc.findPage(0).get('Contents').readStream().asString();
      doc.destroy();
      return [stream.match(/\/PSPTulis/g).length, stream.match(/\/PSIm\d+ Do/g).length];
    };
    assert.deepEqual(count(from), count(two));
    assert.ok(flat(from).includes(want));
  });

  await test('31. Baris yang berdiri sendiri tetap di tempatnya saat tetangganya disunting; kalimat yang bersambung tetap mengalir', async () => {
    const alone = {
      'tanda tangan di tengah': [stack(['Drs. Budi Santoso, M.Si.', 'NIP 196501012010011001'], { x: 420, align: 'center' }), 'Drs. Budi Santoso, M.Si.', 'Siti Aminah'],
      'tanda tangan di kiri': [stack(['Drs. Budi Santoso, M.Si.', 'NIP 196501012010011001']), 'Budi', 'Andi'],
      'nama dan jabatan': [stack(['Hormat kami,', 'Prof. Dr. Ahmad Rahman, S.H.', 'Kepala Dinas Pendidikan'], { x: 320 }), 'Ahmad Rahman', 'Budi'],
      'baris berlabel': [stack(['nama : Andi', 'alamat : Bandung']), 'Andi', 'Rina'],
      'label dan isi di segmen berbeda': [`${stack(['Nomor', 'Lampiran : satu berkas'])}\n${stack([': 045/123/2026'], { x: 125 })}`, '045/123/2026', '1/2026'],
      'judul dua baris': [stack(['SURAT PERINTAH KERJA', 'NOMOR: 12/2026'], { x: 297, align: 'center' }), 'SURAT PERINTAH KERJA', 'SPK'],
      'alamat': [stack(['Kepada Yth.', 'Kepala Sekolah SMP Negeri 1', 'di Tempat']), 'Sekolah', 'Kantor'],
      'rata kanan': [stack(['Nomor: INV-2026-001', 'Tanggal: 5 Mei 2026'], { x: 535, align: 'right' }), 'INV-2026-001', 'INV-2'],
      'daftar tanda hubung': [stack(['- Fotokopi KTP', '- Fotokopi KK', '- Pas foto 3x4']), 'Fotokopi KTP', 'KTP asli'],
      'daftar dua butir': [stack(['- ijazah terakhir', '- surat keterangan sehat']), 'ijazah terakhir', 'ijazah'],
      'daftar huruf': [stack(['a) pendaftaran peserta', 'b) pemeriksaan berkas', 'c) pengumuman hasil']), 'pendaftaran peserta', 'daftar'],
      'daftar angka sama lebar': [stack(['1. Satu', '2. Dua', '3. Tiga']), 'Satu', 'Nol'],
      'nomor induk': [stack(['1271010101800001', '1271010101800002']), '1271010101800001', '12'],
      'kalimat berpola sama': [stack([11, 12, 13, 14].map((n) => `Baris ${n} berisi uraian pekerjaan untuk kontrak nomor 10${n}`)), 'uraian pekerjaan untuk kontrak nomor 1011', 'uraian'],
    };
    for (const [name, [ops, from, to]] of Object.entries(alone)) {
      const [f, out] = [makePdf('mandiri.pdf', [{ ops }]), file('mandiri-out.pdf')];
      const r = await editor.findAndReplaceText({ filePath: f, outputPath: out, findText: from, replaceText: to });
      assert.equal(r.ok, true, `${name}: ${r.error}`);
      const after = rowsOf(out);
      assert.ok(after.some((row) => row.text.includes(to)), `${name}: ${after.map((row) => row.text).join(' / ')}`);
      for (const row of rowsOf(f).filter((v) => !v.text.includes(from))) {
        assert.ok(after.some((v) => v.text === row.text && Math.abs(v.x0 - row.x0) < 0.1 && Math.abs(v.y - row.y) < 0.1), `${name}: "${row.text}" harus tetap: ${after.map((v) => v.text).join(' / ')}`);
      }
    }

    const flowing = {
      'dua baris': stack(['Pembayaran dilakukan paling lambat empat belas hari kerja setelah berita acara', 'serah terima ditandatangani.']),
      'dua baris, lanjutannya berhuruf besar': stack(['Sehubungan dengan surat Saudara Nomor 12/SK/2026 yang kami terima pada tanggal 3', 'Maret 2026, kami sampaikan hal berikut.']),
      'banyak nama': stack(['Laporan ini disusun oleh Tim Audit Internal bersama Bagian Keuangan Kantor Direksi', 'Medan berdasarkan data tahun lalu.']),
      'kolom sempit': stack(['Seluruh biaya yang timbul', 'akibat keterlambatan', 'menjadi tanggungan PT Maju', 'Jaya selaku pemasok.']),
      'kalimat yang diulang': stack(Array(4).fill('Kalimat pengisi ini diulang beberapa kali untuk menguji apakah isinya tetap mengalir.')),
      'di tengah': stack(['Grafik pertumbuhan produksi kelapa sawit pada tahun 2020 sampai dengan', 'tahun 2025 menurut wilayah kerja'], { x: 297, align: 'center' }),
      'butir yang turun baris': stack(['- menyerahkan laporan bulanan kepada manajer unit paling lambat tanggal 5 bulan', 'berikutnya beserta bukti pengeluaran;', '- menjaga kerahasiaan data.']),
    };
    for (const [name, ops] of Object.entries(flowing)) {
      const f = makePdf('mengalir.pdf', [{ ops }]);
      const p = (await extract(f)).paragraphs[0];
      const whole = rowsOf(f).filter((row) => name !== 'butir yang turun baris' || !row.text.includes('menjaga')).map((row) => row.text).join(' ');
      assert.equal(textRuns(p), whole, name);
      const out = file('mengalir-out.pdf');
      await save({ filePath: f, outputPath: out, edits: [replaceIn(p, / /, ' kata tambahan yang cukup panjang di sini ')] });
      assert.ok(flat(out).includes(whole.replace(' ', ' kata tambahan yang cukup panjang di sini ')), `${name}: ${flat(out)}`);
    }
  });

  await test('32. Judul yang diwarnai lewat bentuk hurufnya tetap terpotong rapi sesudah disunting; yang tidak bisa dijaga ditolak', async () => {
    const shading = (doc) => doc.findPage(0).get('Resources').put('Shading', {
      Sh1: doc.addObject({ ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [60, 0, 400, 0], Extend: [true, true], Function: { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 } }),
    });
    const below = 'BT /F1 12 Tf 60 640 Td (Isi laporan di bawah judul.) Tj ET';
    const make = (name, ops) => makePdf(name, [{ ops: `${below}\n${ops}`, xobjects: { Im1: (doc) => tinyImage(doc) } }], { after: shading });
    const same = (a, b, label) => assert.equal(changedBox(render(a, 0, 2), render(b, 0, 2), 2), null, label);
    const paints = { gradasi: '/Sh1 sh', gambar: 'q 500 0 0 60 50 690 cm /Im1 Do Q', kotak: '0 0.5 0 rg 50 690 500 60 re f' };
    const heading = (text, paint, mode = 7) => `q 0.5 0 0 0.5 0 0 cm BT /F2 72 Tf 2 Tc 110 Tz ${mode} Tr 120 1400 Td (${text}) Tj ET 2 0 0 2 0 0 cm ${paint} Q`;
    const out = file('klip-out.pdf');
    for (const [name, paint] of Object.entries(paints)) {
      for (const mode of [4, 5, 6, 7]) {
        const f = make('klip.pdf', heading('Laporan Kinerja', paint, mode));
        const r = await editor.findAndReplaceText({ filePath: f, outputPath: out, findText: 'Kinerja', replaceText: 'Tahun' });
        assert.deepEqual([r.ok, r.warnings || []], [true, []], `${name} ${mode}: ${r.error}`);
        same(out, make('klip-mau.pdf', heading('Laporan Tahun', paint, mode)), `${name} dengan mode ${mode}`);
      }
      // Tanpa huruf, area potong menurut PDF tidak memotong apa pun; isinya tidak boleh memenuhi halaman.
      const f = make('klip.pdf', heading('Laporan Kinerja', paint));
      await save({ filePath: f, outputPath: out, edits: [{ ...replaceIn(find(await extract(f), 'Laporan'), /.*/, ''), runs: [] }] });
      same(out, make('klip-mau.pdf', ''), `${name}: judul dihapus`);
    }

    // Dua judul di satu objek teks: bila yang satu dihapus, yang lain tetap memotong.
    const pair = (first) => `q BT /F2 30 Tf 7 Tr 60 720 Td ${first} Tj 260 0 Td (Kedua) Tj ET /Sh1 sh Q`;
    let f = make('klip-dua.pdf', pair('(Pertama)'));
    const gone = (r, text) => ({ type: 'text-edit', pageIndex: 0, paragraphId: find(r, text).id, runs: [] });
    let r = await extract(f);
    await save({ filePath: f, outputPath: out, edits: [gone(r, 'Pertama')] });
    same(out, make('klip-mau.pdf', pair('( )')), 'satu dari dua judul dihapus');
    await save({ filePath: f, outputPath: out, edits: [gone(r, 'Pertama'), gone(r, 'Kedua')] });
    same(out, make('klip-mau.pdf', ''), 'kedua judul dihapus');

    // Huruf pengganti dari font lain juga memotong, dan garis bawahnya digambar di luar objek teks.
    f = make('klip.pdf', heading('Laporan Kinerja', paints.gradasi));
    let p = find(await extract(f), 'Laporan');
    await save({ filePath: f, outputPath: out, edits: [{ ...replaceIn(p, 'Kinerja', 'Maret'), runs: [{ ...p.runs[0], text: 'Laporan Maret', fontFamily: 'Times New Roman', underline: true }] }] });
    const shot = render(out, 0, 2);
    assert.ok(isColor(pixel(shot, 0.9, 0.5), [255, 255, 255]) && extent(shot, (a, b, c) => a > 150 && b < 90 && c < 90), 'judul berfont lain tetap bergradasi');
    assert.ok(inkIn(shot, 2, [60, 144, 200, 150], 60) > 200, 'garis bawahnya ada');

    // Gambar di belakangnya terbatas: tulisan yang lebih panjang diberi tahu.
    f = make('klip.pdf', heading('Laporan', '0 0.5 0 rg 50 690 200 60 re f'));
    assert.match((await editor.findAndReplaceText({ filePath: f, outputPath: out, findText: 'Laporan', replaceText: 'Laporan Tahunan' })).warnings.join(), /kurang lebar/);

    f = make('klip.pdf', heading('Laporan Kinerja', paints.gradasi));
    p = find(await extract(f), 'Laporan');
    for (const more of [{ xNorm: p.xNorm + 0.1 }, { rotation: 20 }, { opacity: 0.5 }, { runs: [{ ...p.runs[0], color: '#ff0000' }] }]) {
      const no = await editor.applyCanvasEdits({ filePath: f, outputPath: out, edits: [{ ...replaceIn(p, 'Kinerja', 'Baru'), ...more }] });
      assert.equal(no.ok, false, JSON.stringify(more));
      assert.match(no.error, /Kata-katanya bisa diubah/);
    }
    f = make('klip-potong.pdf', 'q BT /F2 36 Tf 7 Tr 60 700 Td (Lapo) Tj ET /Sh1 sh Q q BT /F2 36 Tf 7 Tr 144 700 Td (ran) Tj ET /Sh1 sh Q');
    p = find(await extract(f), 'Laporan');
    assert.match(p.locked, /sepotong-sepotong/);
    r = await editor.findAndReplaceText({ filePath: f, outputPath: out, findText: 'Laporan', replaceText: 'Surat', caseSensitive: true });
    assert.ok(!r.ok && /sepotong-sepotong/.test(r.error), r.error);

    // Mode potong tanpa apa pun yang digambar lewat hurufnya: tulisan biasa, warna dan letaknya boleh diubah.
    const plain = (mode, x, color) => `q BT /F2 36 Tf ${color} ${mode} Tr ${x} 700 Td (Laporan) Tj ET Q`;
    for (const mode of [4, 6]) {
      f = make('klip-kosong.pdf', plain(mode, 60, '0 0 1 rg'));
      p = find(await extract(f), 'Laporan');
      assert.equal(p.locked || null, null, `mode ${mode}`);
      r = await editor.applyCanvasEdits({ filePath: f, outputPath: out, edits: [{ ...replaceIn(p, 'Laporan', 'Laporan'), xNorm: p.xNorm + 100 / 595, runs: [{ ...p.runs[0], color: '#ff0000' }] }] });
      assert.equal(r.ok, true, `mode ${mode}: ${r.error}`);
      const moved = render(out, 0, 2);
      // Koordinat dari atas halaman: garis dasar tulisan di 842 - 700 = 142.
      const count = ([x0, y0, x1, y1], hit) => {
        let n = 0;
        for (let y = y0 * 2; y < y1 * 2; y++) for (let x = x0 * 2; x < x1 * 2; x++) {
          const i = y * moved.stride + x * 3;
          if (hit(moved.data[i], moved.data[i + 1], moved.data[i + 2])) n++;
        }
        return n;
      };
      assert.ok(count([160, 110, 330, 150], (a, b, c) => a > 200 && b < 60 && c < 60) > 200, `mode ${mode}: merah di tempat baru`);
      assert.equal(count([50, 110, 158, 150], (a, b, c) => a + b + c < 600), 0, `mode ${mode}: tempat lama kosong`);
    }
    // Garis yang digambar lewat hurufnya tetap menjadikannya tulisan berpotongan.
    f = make('klip-garis.pdf', 'q BT /F2 36 Tf 7 Tr 60 700 Td (Laporan) Tj ET 1 0 0 RG 8 w 50 712 m 300 712 l S Q');
    p = find(await extract(f), 'Laporan');
    r = await editor.applyCanvasEdits({ filePath: f, outputPath: out, edits: [{ ...replaceIn(p, 'Laporan', 'Laporan'), runs: [{ ...p.runs[0], color: '#00ff00' }] }] });
    assert.ok(!r.ok && /Kata-katanya bisa diubah/.test(r.error), r.error);
  });

  await test('33. Baris yang berdiri sendiri melebar ke ruang kosong sebelum turun baris; kata tidak terpotong di tengah', async () => {
    const out = file('lebar-out.pdf');
    const swap = async (ops, from, to, more = {}) => {
      const f = makePdf('lebar.pdf', [{ ops, ...more }]);
      const r = await editor.findAndReplaceText({ filePath: f, outputPath: out, findText: from, replaceText: to });
      assert.equal(r.ok, true, r.error);
      return { rows: rowsOf(out).map((row) => row.text), before: rowsOf(f), after: rowsOf(out), warnings: r.warnings || [] };
    };
    const totals = `${stack(['Subtotal', 'PPN 11%', 'Jumlah'])}\n${stack(['Rp 1.000.000', 'Rp 110.000', 'Rp 1.110.000'], { x: 400, align: 'right' })}`;
    let r = await swap(totals, 'PPN 11%', 'Pajak Pertambahan Nilai (PPN) 12%');
    assert.deepEqual([r.rows, r.warnings], [['Subtotal Rp 1.000.000', 'Pajak Pertambahan Nilai (PPN) 12% Rp 110.000', 'Jumlah Rp 1.110.000'], []]);

    // Baris alamat, di tengah, dan rata kanan: hanya baris yang diubah yang melebar, dari tepi atau titik tengah yang sama.
    r = await swap(stack(['Kepada Yth.', 'Bapak Budi', 'di Medan']), 'Bapak Budi', 'Bapak Kepala Sekolah Menengah Pertama');
    assert.deepEqual([r.rows, r.warnings], [['Kepada Yth.', 'Bapak Kepala Sekolah Menengah Pertama', 'di Medan'], []]);
    r = await swap(stack(['SURAT PERINTAH KERJA', 'NOMOR: 12/2026', 'TAHUN 2026'], { x: 297, align: 'center', f: 'F2' }), 'NOMOR: 12/2026', 'NOMOR: 045/SPK/DISDIK/XII/2026');
    assert.deepEqual(r.rows, ['SURAT PERINTAH KERJA', 'NOMOR: 045/SPK/DISDIK/XII/2026', 'TAHUN 2026']);
    close((r.after[1].x0 + r.after[1].x1) / 2, 297, 0.5, 'tetap di tengah');

    // Ruangnya berakhir di benda berikutnya: garis tegak, gambar, atau kolom di sebelahnya. Lewat dari situ teksnya turun baris.
    const label = stack(['Nama', 'Umur', 'Kota']);
    for (const [name, ops, more] of [['garis', `${label}\n0.5 w 160 660 m 160 712 l S`], ['gambar', `${label}\nq 80 0 0 60 160 655 cm /Im1 Do Q`, { xobjects: { Im1: (doc) => tinyImage(doc) } }], ['kolom', `${label}\n${stack(['Isi kolom kedua'], { x: 160, y: 685 })}`]]) {
      r = await swap(ops, 'Umur', 'Umur pada saat mendaftar', more);
      assert.ok(where(out, 'Umur pada').y < where(out, 'mendaftar').y && where(out, 'saat').x < 160 / 595, `${name}: ${r.rows.join(' / ')}`);
      close(where(out, 'mendaftar').x, 60 / 595, 2e-3, `${name}: kata yang tidak muat turun ke awal baris`);
    }

    // Di kolom yang mengalir hanya kata yang lebih panjang dari kolomnya yang melebar, dan lebar pilihan pengguna tetap dipakai.
    const column = stack(['Seluruh biaya', 'yang timbul akan', 'menjadi beban', 'pihak kedua.']);
    r = await swap(column, 'beban', 'pertanggungjawaban pribadi');
    assert.deepEqual(r.rows, ['Seluruh biaya', 'yang timbul akan', 'menjadi', 'pertanggungjawaban', 'pribadi pihak', 'kedua.']);
    const f = makePdf('lebar.pdf', [{ ops: column }]);
    const p = find(await extract(f), 'biaya');
    await save({ filePath: f, outputPath: out, edits: [replaceIn(p, 'beban', 'pertanggungjawaban pribadi', { wNorm: 60 / 595 })] });
    assert.ok(rowsOf(out).every((row) => row.x1 < 121), rowsOf(out).map((row) => row.text).join(' / '));
  });

  await test('34. Teks yang dicetak berlapis (bayangan, garis luar, tebal buatan) tetap berlapis, dan warnanya warna cetakan teratas', async () => {
    const out = file('lapis-out.pdf');
    const at = (text, x, y, pre) => `${pre} BT /F2 24 Tf ${x} ${y} Td (${text}) Tj ET`;
    const layers = {
      bayangan: (t) => `${at(t, 61, 699, '0.75 g')}\n${at(t, 60, 700, '0 g')}`,
      'bayangan tembus pandang': (t) => `q /GS1 gs ${at(t, 61.5, 698.5, '1 0 0 rg')} Q\n${at(t, 60, 700, '0 0 1 rg')}`,
      'garis luar di bawah': (t) => `q 1 0 0 RG 3 w 1 j 1 Tr ${at(t, 60, 700, '')} Q\n${at(t, 60, 700, '1 1 0 rg')}`,
      'garis luar di atas': (t) => `${at(t, 60, 700, '1 1 0 rg')}\nq 1 0 0 RG 0.5 w 1 Tr ${at(t, 60, 700, '')} Q`,
      'tebal buatan': (t) => `${at(t, 60, 700, '0 g')}\n${at(t, 60.4, 700, '')}\n${at(t, 60.8, 700, '')}`,
      'gradasi di atas bayangan': (t) => `${at(t, 61.5, 698.5, '0.6 g')}\nq 7 Tr ${at(t, 60, 700, '')} 0 0.5 0 rg 40 690 500 40 re f Q`,
    };
    const make = (name, ops) => makePdf(name, [{ ops }], { after: (doc) => doc.findPage(0).get('Resources').put('ExtGState', { GS1: doc.addObject({ Type: 'ExtGState', ca: 0.4 }) }) });
    const same = (want, label) => assert.equal(changedBox(render(out, 0, 2), render(make('lapis-mau.pdf', want), 0, 2), 2), null, label);
    for (const [name, draw] of Object.entries(layers)) {
      const f = make('lapis.pdf', draw('Harga barang naik'));
      const r = await editor.findAndReplaceText({ filePath: f, outputPath: out, findText: 'barang', replaceText: 'produk' });
      assert.deepEqual([r.ok, r.totalReplaced, r.warnings || []], [true, 1, []], `${name}: ${r.error}`);
      same(draw('Harga produk naik'), name);
      const p = find(await extract(f), 'Harga');
      await save({ filePath: f, outputPath: out, edits: [{ ...replaceIn(p, 'Harga barang naik', ''), runs: [{ ...p.runs[0], text: 'Judul lain' }] }] });
      same(draw('Judul lain'), `${name}: seluruh tulisannya diganti`);
      await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [] }] });
      same('', `${name}: dihapus`);
    }

    // Warna yang dipilih pengguna untuk tulisannya tidak mewarnai bayangannya, dan bayangan ikut pindah.
    const f = make('lapis.pdf', layers.bayangan('Harga barang naik'));
    const p = find(await extract(f), 'Harga');
    assert.equal(p.runs[0].color, '#000000');
    await save({ filePath: f, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: [{ ...p.runs[0], color: '#ff0000' }], yNorm: p.yNorm + 100 / 842 }] });
    same(`${at('Harga barang naik', 61, 599, '0.75 g')}\n${at('Harga barang naik', 60, 600, '1 0 0 rg')}`, 'pindah dan berganti warna');

    // Hanya sebagian barisnya yang berlapis: yang lain tetap sekali cetak.
    const part = (t) => `BT /F2 24 Tf 60 700 Td (Harga ) Tj (${t}) Tj ( naik) Tj ET\nBT /F2 24 Tf 60.5 700 Td 0 g 3 Tr (Harga ) Tj 0 Tr (${t}) Tj ET`;
    const half = make('lapis.pdf', part('barang'));
    assert.equal((await editor.findAndReplaceText({ filePath: half, outputPath: out, findText: 'naik', replaceText: 'turun' })).ok, true);
    same(part('barang').replace('naik', 'turun'), 'sebagian baris');
  });

  await test('35. Huruf rangkap (ligatur) ditemukan dan diganti seperti huruf biasa, juga bila hanya sebagian yang diganti', async () => {
    const ligatures = (doc) => doc.findPage(0).get('Resources').get('Font').put('F9', doc.addObject({
      Type: 'Font', Subtype: 'Type1', BaseFont: 'Times-Roman', Encoding: { Type: 'Encoding', Differences: [1, 'ff', 2, 'fi', 3, 'fl', 4, 'ffi', 5, 'ffl'] },
    }));
    const text = 'Rapat \\002nal sta\\001 o\\004ce membahas \\003uida dan sou\\005e di kota Medan.';
    const f = makePdf('ligatur.pdf', [{ ops: `BT /F9 12 Tf 60 700 Td (${text}) Tj ET` }], { after: ligatures });
    const plain = 'Rapat final staff office membahas fluida dan souffle di kota Medan.';
    const out = file('ligatur-out.pdf');
    assert.equal(textRuns(find(await extract(f), 'Rapat')), plain);
    const swap = async (findText, replaceText, more = {}) => {
      const r = await editor.findAndReplaceText({ filePath: f, outputPath: out, findText, replaceText, ...more });
      assert.equal(r.ok, true, `${findText}: ${r.error}`);
      return flat(out).normalize('NFKC');
    };
    for (const [from, to] of [['final', 'akhir'], ['staff', 'pegawai'], ['office', 'kantor'], ['fluida', 'cairan'], ['souffle', 'kue'], ['Rapat final', 'Rapat'], ['inal', 'okus'], ['of', 'su'], ['uf', 'r']]) {
      assert.equal(await swap(from, to, { caseSensitive: true }), plain.replace(from, to), from);
      const pre = await editor.findAndReplaceText({ filePath: f, findText: from, previewOnly: true, caseSensitive: true });
      assert.deepEqual([pre.totalMatches, pre.matches[0].match, pre.matches[0].before], [1, from, plain.slice(0, plain.indexOf(from)).slice(-40)], from);
    }
    assert.equal(await swap('\ufb01nal', 'akhir'), plain.replace('final', 'akhir'), 'ligatur di kotak pencarian');
    assert.equal(await swap('(f+)(i|l)', '[$1-$2]', { regex: true }), plain.replace(/(f+)(i|l)/g, '[$1-$2]'));
    assert.equal(await swap('fi', 'X', { wholeWord: true }).catch((err) => /tidak ditemukan/.test(err.message)), true, 'kata utuh tidak cocok di tengah kata');

    // Huruf rangkap yang tidak disentuh tetap huruf aslinya di tempatnya.
    await swap('Medan', 'Binjai');
    assert.ok(changedBox(render(out, 0, 2), render(f, 0, 2), 2)[0] > where(f, 'kota').x * 595, 'bagian sebelum kata yang diganti tidak berubah');
  });

  await test('36. Celah antarkata paragraf rata kanan-kiri tetap sama lebar di setiap baris sesudah disunting', async () => {
    const out = file('rata-out.pdf');
    const words = 'Panitia pengadaan barang mengumumkan bahwa seluruh penyedia yang memenuhi persyaratan administrasi dan teknis diundang untuk mengambil dokumen pemilihan di sekretariat panitia pada hari kerja'.split(' ');
    const wrap = (width) => words.reduce((lines, w) => {
      const last = lines[lines.length - 1];
      if (last && widthOf(`${last} ${w}`) <= width) lines[lines.length - 1] = `${last} ${w}`;
      else lines.push(w);
      return lines;
    }, []);
    // Tiga cara pembuat PDF meregangkan baris: Tw, angka di TJ, dan letak tiap kata tanpa huruf spasi.
    const ways = {
      Tw: (l, extra, y) => `BT /F1 12 Tf ${extra.toFixed(3)} Tw 60 ${y} Td (${l}) Tj ET`,
      TJ: (l, extra, y) => `BT /F1 12 Tf 60 ${y} Td [(${l.split(' ').join(` ) ${(-extra / 0.012).toFixed(1)} (`)})] TJ ET`,
      'tanpa spasi': (l, extra, y) => `BT /F1 12 Tf 60 ${y} Td [(${l.split(' ').join(`) ${(-(extra + 3.336) / 0.012).toFixed(1)} (`)})] TJ ET`,
    };
    for (const [name, draw] of Object.entries(ways)) {
      for (const [width, count] of [[240, 99], [270, 99], [320, 2]]) {
        const lines = wrap(width).slice(0, count);
        const ops = lines.map((l, i) => {
          const gaps = l.split(' ').length - 1;
          return draw(l, i < lines.length - 1 && gaps ? (width - widthOf(l)) / gaps : 0, 700 - i * 15);
        }).join('\n');
        const f = makePdf('rata.pdf', [{ ops }]);
        for (const [from, to] of [['barang', 'perlengkapan kantor dan barang elektronik'], ['pengadaan barang', 'lelang'], ['seluruh', 'setiap']]) {
          const r = await editor.findAndReplaceText({ filePath: f, outputPath: out, findText: from, replaceText: to });
          assert.equal(r.ok, true, `${name} ${width} "${from}": ${r.error} ${rowsOf(f).map((row) => row.text).join(' / ')}`);
          assert.ok(flat(out).startsWith(lines.join(' ').replace(from, to)), `${name} ${width}: ${flat(out)}`);
          for (const row of rowsOf(out)) {
            if (row.gaps.length > 1) assert.ok(Math.max(...row.gaps) - Math.min(...row.gaps) < 0.5, `${name} ${width} "${to}": ${row.text} [${row.gaps.map((g) => g.toFixed(1)).join(' ')}]`);
          }
        }
      }
    }
  });

  /** Kalimat yang turun baris sendiri selebar `width`, seperti di pengolah kata. */
  const wrapTo = (text, width, size = 12) => text.split(' ').reduce((lines, w) => {
    const last = lines[lines.length - 1];
    if (last !== undefined && widthOf(`${last} ${w}`, size) <= width) lines[lines.length - 1] = `${last} ${w}`;
    else lines.push(w);
    return lines;
  }, []);
  const put = (text, x, y, { align = 'left', size = 12, pre = '' } = {}) =>
    `BT ${pre} /F1 ${size} Tf ${(x - (align === 'right' ? widthOf(text, size) : align === 'center' ? widthOf(text, size) / 2 : 0)).toFixed(3)} ${y} Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`;
  /** Ganti sebuah kata; hasilnya baris-baris yang tercetak. */
  const swapIn = async (f, findText, replaceText) => {
    const out = file('ganti-out.pdf');
    const r = await editor.findAndReplaceText({ filePath: f, outputPath: out, findText, replaceText, caseSensitive: true });
    assert.equal(r.ok, true, `${findText}: ${r.error}`);
    return rowsOf(out);
  };
  const untouched = (before, after, changed, label) => {
    for (const row of before.filter((v) => !v.text.includes(changed))) {
      assert.ok(after.some((v) => v.text === row.text && Math.abs(v.x0 - row.x0) < 0.2 && Math.abs(v.x1 - row.x1) < 0.2 && Math.abs(v.y - row.y) < 0.2), `${label}: "${row.text}" harus tetap: ${after.map((v) => v.text).join(' / ')}`);
    }
  };

  await test('37. Baris faktur tanpa garis, kop surat, dan judul laporan tidak terseret saat baris di atasnya disunting', async () => {
    const goods = [['semen tiga roda 50 kg', '10 sak', '650.000'], ['cat tembok putih 5 kg', '4 kaleng', '480.000'], ['paku beton ukuran 5 cm', '3 dus', '54.000'], ['ongkos kirim', '1 kali', '75.000']];
    const invoice = makePdf('faktur.pdf', [{ ops: goods.flatMap(([a, b, c], i) => [put(a, 60, 690 - i * 14, { size: 10 }), put(b, 300, 690 - i * 14, { size: 10 }), put(c, 500, 690 - i * 14, { size: 10, align: 'right' })]).join('\n') }]);
    for (const [from, to] of [['semen tiga roda 50 kg', 'semen 40 kg'], ['cat tembok putih 5 kg', 'cat tembok putih ukuran 25 kg']]) {
      const after = await swapIn(invoice, from, to);
      untouched(rowsOf(invoice), after, from, 'faktur');
      assert.ok(after.some((v) => v.text.startsWith(to)), after.map((v) => v.text).join(' / '));
    }
    const pages = {
      'kop surat': [[['Jalan Ahmad Yani Nomor 239 Bandung 40113 Telepon (022) 7106568', 297, 'center'], ['pos-el: surat@contoh.go.id, laman: www.contoh.go.id', 297, 'center']], 'Ahmad Yani Nomor 239', 'Braga 10'],
      'alamat surat': [[['Yth. Bapak dan Ibu wali murid kelas tujuh', 60], ['di tempat', 60]], 'kelas tujuh', 'kelas'],
      'nama dan jabatan': [[['Bambang Irawan', 360], ['ketua komite sekolah', 360]], 'Bambang Irawan', 'Siti Aminah Rahmawati'],
      'judul laporan': [[['LAPORAN POSISI KEUANGAN', 297, 'center'], ['per 31 Desember 2025 dan 2024', 297, 'center'], ['(dalam ribuan rupiah)', 297, 'center']], 'POSISI KEUANGAN', 'LABA RUGI'],
      'telepon dan pos-el': [[['(022) 7654321', 60], ['kantor@contoh.co.id', 60], ['www.contoh.co.id', 60]], '7654321', '1234'],
    };
    for (const [name, [lines, from, to]] of Object.entries(pages)) {
      const f = makePdf('surat.pdf', [{ ops: lines.map(([s, x, align], i) => put(s, x, 700 - i * 14, { align })).join('\n') }]);
      untouched(rowsOf(f), await swapIn(f, from, to), from, name);
    }
  });

  await test('38. Daftar isi: titik-titiknya menyesuaikan, nomor halamannya tetap di tepi kanan, dan entri lain tidak bergeser', async () => {
    const entries = [['Pendahuluan', '1'], ['Latar belakang', '1'], ['Rumusan masalah', '4'], ['Tujuan dan manfaat penelitian', '12'], ['Tinjauan pustaka', '17']];
    const dot = widthOf('.');
    const ways = {
      'tiga potong': (a, b, y) => {
        const n = Math.floor((473 - widthOf(a) - widthOf(b)) / dot);
        return [put(a, 60, y), put('.'.repeat(n), 534 - widthOf(b), y, { align: 'right' }), put(b, 535, y, { align: 'right' })];
      },
      'sekali gambar': (a, b, y) => [put(`${a} ${'.'.repeat(Math.floor((468 - widthOf(a) - widthOf(b)) / dot))} ${b}`, 60, y)],
      'titik berjarak': (a, b, y) => {
        const n = Math.floor((469 - widthOf(a) - widthOf(b)) / 7.5);
        const start = 535 - widthOf(b) - n * 7.5;
        return [put(a, 60, y), `BT /F1 12 Tf ${start.toFixed(3)} ${y} Td [${`(.) ${(-(7.5 - dot) / 0.012).toFixed(2)} `.repeat(n)}(${b})] TJ ET`];
      },
    };
    const length = (row) => row.text.replace(/[^.]/g, '').length;
    for (const [name, draw] of Object.entries(ways)) {
      const f = makePdf('isi.pdf', [{ ops: entries.flatMap(([a, b], i) => draw(a, b, 700 - i * 18)).join('\n') }]);
      const before = rowsOf(f);
      for (const [from, to] of [['Latar belakang', 'Latar belakang dan ruang lingkup masalah'], ['Tujuan dan manfaat penelitian', 'Tujuan']]) {
        const after = await swapIn(f, from, to);
        untouched(before, after, from, name);
        assert.equal(after.length, before.length, `${name}: ${after.map((v) => v.text).join(' / ')}`);
        const k = before.findIndex((v) => v.text.includes(from));
        const [old, now] = [before[k], after[k]];
        assert.ok(now.text.startsWith(to) && now.text.endsWith(entries[k][1]), `${name}: ${now.text}`);
        close(now.x1, old.x1, 0.2, `${name}: tepi kanan nomor halaman`);
        close(length(now) - length(old), (widthOf(from) - widthOf(to)) / (name === 'titik berjarak' ? 7.5 : dot), 1.1, `${name}: banyak titik`);
        // Tidak ada titik yang bertumpuk dan tidak ada lubang di antaranya.
        assert.ok(Math.max(0, ...now.gaps) < 10.5, `${name}: ${now.gaps.map((g) => g.toFixed(1)).join(' ')}`);
      }
    }
    // Judul yang terlalu panjang tetap turun baris, bukan melebar keluar halaman.
    const f = makePdf('isi.pdf', [{ ops: entries.flatMap(([a, b], i) => ways['tiga potong'](a, b, 700 - i * 40)).join('\n') }]);
    const after = await swapIn(f, 'Latar belakang', 'Latar belakang '.repeat(8).trim());
    assert.ok(Math.max(...after.map((v) => v.x1)) < 540, after.map((v) => `${v.x1.toFixed(0)} ${v.text}`).join(' / '));
  });

  await test('39. Surat keputusan: isi di belakang "Menimbang :", "Mengingat : 1.", dan "Alamat :" mengalir, labelnya tetap di tempat', async () => {
    const items = {
      'Menimbang|a.': 'bahwa untuk meningkatkan mutu pelayanan kepada masyarakat, perlu dibentuk panitia penerimaan barang di lingkungan kantor;',
      '|b.': 'bahwa pegawai yang namanya tercantum dalam lampiran keputusan ini dipandang cakap dan mampu;',
      'Mengingat|1.': 'Peraturan Daerah Kota Bandung Nomor 3 Tahun 2023 tentang Pajak Daerah dan Retribusi Daerah;',
      '|2.': 'Peraturan Menteri Dalam Negeri Nomor 77 Tahun 2020 tentang Pedoman Teknis Pengelolaan Keuangan Daerah;',
      'KESATU|': 'Membentuk panitia penerimaan barang dengan susunan keanggotaan sebagaimana tercantum dalam lampiran keputusan ini.',
      'Alamat|': 'Jalan Merdeka Nomor 10, Kelurahan Sukamaju, Kecamatan Cicendo, Kota Bandung, Provinsi Jawa Barat, kode pos 40171',
    };
    for (const [colon, gap, justified] of [[128, 12, false], [128, 12, true], [142, 9, false], [142, 16, true]]) {
      const ops = [];
      let y = 760;
      for (const [key, text] of Object.entries(items)) {
        const [label, mark] = key.split('|');
        if (label) ops.push(put(label, 60, y), put(':', colon, y));
        if (mark) ops.push(put(mark, colon + gap, y));
        const x = colon + gap + (mark ? 18 : 0);
        const lines = wrapTo(text, 535 - x);
        assert.ok(lines.length > 1, text);
        lines.forEach((l, i) => {
          const extra = justified && i < lines.length - 1 ? (535 - x - widthOf(l)) / (l.split(' ').length - 1) : 0;
          ops.push(put(l, x, y, { pre: `${extra.toFixed(4)} Tw` }));
          y -= 14;
        });
        y -= 4;
      }
      const f = makePdf('sk.pdf', [{ ops: ops.join('\n') }]);
      const { paragraphs } = await extract(f);
      for (const [key, text] of Object.entries(items)) {
        const p = paragraphs.find((q) => textRuns(q) === text);
        assert.ok(p, `titik dua ${colon}+${gap}: ${key} harus satu paragraf: ${paragraphs.map(textRuns).join(' | ')}`);
        assert.equal(p.listMarker || '', key.split('|')[1]);
        if (justified) assert.equal(p.align, 'justify', key);
      }
      // Butir pertamanya disunting: kalimatnya mengalir ke baris berikutnya, label dan titik duanya tidak bergerak.
      const before = rowsOf(f);
      const after = await swapIn(f, 'mutu pelayanan', 'pelayanan');
      untouched(before.slice(2), after, 'mutu pelayanan', 'butir lain');
      assert.equal(after.length, before.length);
      assert.ok(after[0].text.startsWith('Menimbang : a. bahwa untuk meningkatkan pelayanan kepada'), after[0].text);
      assert.equal(after.slice(0, 2).map((v) => v.text).join(' '), before.slice(0, 2).map((v) => v.text).join(' ').replace('mutu pelayanan', 'pelayanan'));
      close(after[0].x0, 60, 0.2, 'label');
    }

    // Daftar di bawah satu label tetap baris-baris sendiri.
    const lists = [['Anggota', ['Budi Santoso, S.E.', 'Siti Rahmawati, M.Si.', 'Andi Wijaya']], ['Telepon', ['(022) 1234567', '(022) 7654321']], ['Tempat', ['Ruang Rapat Lantai 2', 'Jalan Merdeka Nomor 10 Bandung']], ['Biaya', ['Rp 1.500.000', 'Rp 2.750.000']]];
    for (const [colon, gap] of [[120, 8], [140, 12]]) {
      let y = 760;
      const ops = lists.flatMap(([label, values]) => [put(label, 60, y), put(':', colon, y), ...values.map((v) => put(v, colon + gap, (y -= 14) + 14))]);
      const texts = (await extract(makePdf('daftar.pdf', [{ ops: ops.join('\n') }]))).paragraphs.flatMap((p) => textRuns(p).split('\n')).map((t) => t.replace(/^\w*\s*:\s*/, ''));
      for (const v of lists.flatMap(([, values]) => values)) assert.ok(texts.includes(v), `${colon}: "${v}" harus berdiri sendiri: ${texts.join(' | ')}`);
    }
  });

  await test('40. Paragraf di kolom sempit dan ayat yang merujuk "(1)" tetap satu kalimat utuh', async () => {
    const column = ['Lahan gambut memiliki tingkat kemasaman tinggi sehingga ketersediaan unsur hara bagi tanaman menjadi rendah.', 'Percobaan disusun menurut Rancangan Acak Kelompok dengan empat perlakuan dan lima ulangan. Pengamatan dilakukan selama dua belas bulan pada blok yang seragam.'];
    const beside = ['Data dianalisis dengan sidik ragam, kemudian dilanjutkan uji Duncan pada taraf lima persen.', 'Hasil menunjukkan bahwa dosis ketiga memberikan kenaikan produksi paling nyata dibandingkan kontrol.'];
    for (const justified of [true, false]) {
      const draw = (texts, x, top) => {
        let y = top;
        return texts.flatMap((text) => {
          const lines = wrapTo(text, 225, 10);
          const ops = lines.map((l, i) => put(l, x, y - i * 12, { size: 10, pre: `${(justified && i < lines.length - 1 ? (225 - widthOf(l, 10)) / (l.split(' ').length - 1) : 0).toFixed(4)} Tw` }));
          y -= lines.length * 12 + 6;
          return ops;
        });
      };
      const f = makePdf('kolom.pdf', [{ ops: [...draw(column, 60, 700), ...draw(beside, 310, 695)].join('\n') }]);
      const texts = (await extract(f)).paragraphs.map(textRuns);
      for (const text of [...column, ...beside]) assert.ok(texts.includes(text), `${justified}: ${texts.join(' | ')}`);
      await swapIn(f, 'lima ulangan', 'dua belas ulangan');
      assert.ok((await extract(file('ganti-out.pdf'))).paragraphs.map(textRuns).includes(column[1].replace('lima ulangan', 'dua belas ulangan')));
    }

    const clauses = ['Penyerahan dilakukan setiap akhir bulan.', 'Keterlambatan atas penyerahan hasil pekerjaan sebagaimana yang dimaksud pada ayat (1) dikenakan denda sebesar satu permil per hari kalender.', 'Denda dipotong langsung dari tagihan berikutnya.'];
    const width = widthOf(clauses[1].slice(0, clauses[1].indexOf(' (1)'))) + 8;
    let y = 700;
    const ops = clauses.flatMap((s, i) => {
      const lines = wrapTo(s, width);
      const out = [put(`(${i + 1})`, 60, y), ...lines.map((l, k) => put(l, 86, y - k * 14))];
      y -= lines.length * 14 + 4;
      return out;
    });
    const f = makePdf('ayat.pdf', [{ ops: ops.join('\n') }]);
    assert.ok(rowsOf(f)[2].text.startsWith('(1) dikenakan'));
    assert.ok((await extract(f)).paragraphs.map(textRuns).includes(clauses[1]));
  });

  await test('41. Label yang diganti seluruhnya berhenti di depan angka di sampingnya; tebal buatan ikut berganti warna', async () => {
    const labels = ['Rincian pembayaran', 'Ongkir', 'Lunas tunai', 'Terima kasih'];
    const f = makePdf('rincian.pdf', [{ ops: [...labels.map((s, i) => put(s, 60, 700 - i * 14)), put('Rp 125.000', 190, 686)].join('\n') }]);
    const doc = () => open(file('ganti-out.pdf'));
    await swapIn(f, 'Ongkir', 'Biaya pengiriman dan asuransi');
    const opened = doc();
    const ink = [];
    opened.loadPage(0).toStructuredText('preserve-whitespace').walk({ onChar: (c, [x, y], font, size, q) => c.trim() && Math.abs(y - 156) < 1.5 && ink.push({ c, x, x1: Math.max(q[2], q[6]) }) });
    opened.destroy();
    const price = ink.filter((h) => h.x > 189.5 && h.x < 250).map((h) => h.c).join('');
    assert.equal(price, 'Rp125.000', 'angkanya tidak tertimpa');
    assert.ok(Math.max(...ink.filter((h) => h.x < 189.5).map((h) => h.x1)) < 190, 'label berhenti sebelum angkanya');

    const at = (text, x, pre = '') => `${pre} BT /F2 24 Tf ${x} 700 Td (${text}) Tj ET`;
    const bold = makePdf('tebal.pdf', [{ ops: `${at('Harga barang naik', 60, '0 g')}\n${at('Harga barang naik', 60.6)}` }]);
    const p = find(await extract(bold), 'Harga');
    const out = file('tebal-out.pdf');
    await save({ filePath: bold, outputPath: out, edits: [{ type: 'text-edit', pageIndex: 0, paragraphId: p.id, runs: p.runs.map((r) => ({ ...r, color: '#ff0000' })) }] });
    const want = makePdf('tebal-mau.pdf', [{ ops: `${at('Harga barang naik', 60, '1 0 0 rg')}\n${at('Harga barang naik', 60.6)}` }]);
    assert.equal(changedBox(render(out, 0, 2), render(want, 0, 2), 2), null, 'kedua cetakannya merah');

    // Kata yang ditimpa dengan warna lain tetap berwarna itu saat kata lain di barisnya diganti.
    const x = 60 + widthOf('Harga ', 24, 'Helvetica-Bold');
    const over = (last) => `${at(`Harga barang naik ${last}`, 60, '0 g')}\n${at('barang', x, '1 0 0 rg')}`;
    const g = makePdf('timpa.pdf', [{ ops: over('tahun') }]);
    assert.equal((await editor.findAndReplaceText({ filePath: g, outputPath: out, findText: 'tahun', replaceText: 'bulan' })).ok, true);
    assert.equal(changedBox(render(out, 0, 2), render(makePdf('timpa-mau.pdf', [{ ops: over('bulan') }]), 0, 2), 2), null, 'kata merah tetap merah');
  });

  console.log(`\nHasil: ${passed}/${passed + failed} pengujian Editor PDF lulus!\n`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
