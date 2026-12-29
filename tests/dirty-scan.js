// Hasil pindai buatan yang kotor: kertas kelabu atau kuning, bayangan, lipatan, miring, tepi hitam, tembus dari balik
// kertas, bekas pembolong. Isinya diketahui persis, jadi bisa diukur apa yang bertahan sesudah dirapikan.
const fs = require('node:fs');
const zlib = require('node:zlib');
const core = require('../src/main/pdf-core');

const A4 = [595, 842];

/** Derau yang selalu sama setiap kali dijalankan, kira-kira berdistribusi normal. */
function noiseMaker(seed = 7) {
  let s = seed;
  const next = () => ((s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  return () => next() + next() + next();
}

/** Foto buatan: langit, bukit, dan benda-benda dengan gradasi dan tekstur. */
function photoPixels(mupdf, w, h) {
  const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
  const a = px.getPixels();
  const noise = noiseMaker(3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [u, v] = [x / w, y / h];
      const hill = 0.45 + 0.12 * Math.sin(u * 7) + 0.05 * Math.sin(u * 23);
      const sun = Math.exp(-((u - 0.75) ** 2 + (v - 0.2) ** 2) * 60);
      let c = v < hill ? [110 + 90 * v + 90 * sun, 150 + 70 * v + 60 * sun, 205 + 30 * v] : [60 + 70 * (v - hill) + 25 * Math.sin(u * 60 + v * 40), 95 + 40 * (v - hill) + 25 * Math.sin(u * 45 - v * 70), 45];
      if (Math.hypot(u - 0.3, (v - 0.7) * (h / w)) < 0.12) c = [190 - 120 * v, 70, 50];
      for (let k = 0; k < 3; k++) a[(y * w + x) * 3 + k] = core.clamp(c[k] + noise() * 6, 0, 255);
    }
  return px;
}

/**
 * Gambar isi selembar kertas pada kertas putih.
 * items: { text, x, y (dari atas), size, family, bold, color } | { ops } operator PDF dari kiri-bawah | { photo: [x, y, w, h] } dari atas
 * tilt: derajat searah jarum jam di layar.
 */
function drawSheet(mupdf, items, { size = A4, dpi = 150, tilt = 0, mirror = false } = {}) {
  const [W, H] = size;
  const doc = new mupdf.PDFDocument();
  doc.insertPage(-1, doc.addPage([0, 0, W, H], 0, doc.newDictionary(), ''));
  const page = doc.findPage(0);
  const painter = core.createTextPainter(mupdf, doc);
  for (const item of items) {
    if (item.photo) {
      const [x, y, w, h] = item.photo;
      const name = core.addPageResource(doc, page, 'XObject', doc.addImage(new mupdf.Image(photoPixels(mupdf, Math.round((w * dpi) / 72), Math.round((h * dpi) / 72)))));
      core.appendOverlayStream(doc, page, `${w} 0 0 ${h} ${x} ${H - y - h} cm /${name} Do`);
    } else if (item.ops) core.appendOverlayStream(doc, page, item.ops);
    else core.appendOverlayStream(doc, page, painter.ops(page, painter.layout(item.text, { family: item.family || 'Times New Roman', bold: Boolean(item.bold), size: item.size || 12 }), { x: item.x, y: H - item.y, color: item.color || '#141414' }));
  }
  const k = dpi / 72;
  const [w, h] = [Math.round(W * k), Math.round(H * k)];
  const { Matrix } = mupdf;
  let m = Matrix.concat(Matrix.concat(Matrix.translate(-W / 2, -H / 2), Matrix.rotate(tilt)), Matrix.translate(W / 2, H / 2));
  if (mirror) m = Matrix.concat(m, [-1, 0, 0, 1, W, 0]);
  const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
  px.clear(255);
  const dev = new mupdf.DrawDevice(Matrix.concat(m, Matrix.scale(k, k)), px);
  doc.loadPage(0).run(dev, Matrix.identity);
  dev.close();
  const data = Buffer.from(px.getPixels());
  core.destroyQuietly(dev, px);
  painter.destroy();
  doc.destroy();
  return { data, width: w, height: h, n: 3 };
}

/** Kaburkan dengan rata-rata kotak, beberapa kali. */
function blur({ data, width, height, n }, radius, passes = 2) {
  const src = Float32Array.from(data);
  const out = new Float32Array(src.length);
  const run = (from, to, length, count, stepIn, stepOut) => {
    for (let line = 0; line < count; line++)
      for (let k = 0; k < n; k++) {
        const base = line * stepOut + k;
        let sum = 0;
        for (let i = -radius; i <= radius; i++) sum += from[base + core.clamp(i, 0, length - 1) * stepIn];
        for (let i = 0; i < length; i++) {
          to[base + i * stepIn] = sum / (2 * radius + 1);
          sum += from[base + Math.min(length - 1, i + radius + 1) * stepIn] - from[base + Math.max(0, i - radius) * stepIn];
        }
      }
  };
  for (let p = 0; p < passes; p++) {
    run(src, out, width, height, n, width * n);
    run(out, src, height, width, width * n, n);
  }
  return src;
}

/**
 * Lembar yang dipindai atau difoto.
 *   paper  warna kertas; shade(u, v) terang 0..1 di titik itu (bayangan, lipatan)
 *   back   isi di balik kertas yang tembus, `through` kuatnya
 *   edges  { left, top, right, bottom } tebal tepi hitam dalam titik; angka atau fungsi (0..1 sepanjang sisi)
 *   holes  [[x, y, diameter]] titik dari kiri atas; specks jumlah bintik; noise simpangan derau
 */
function scanSheet(mupdf, items, { size = A4, dpi = 150, tilt = 0, paper = [255, 255, 255], shade = null, back = null, through = 0.1, edges = {}, holes = [], specks = 0, noise = 2.5, gray = false } = {}) {
  const sheet = drawSheet(mupdf, items, { size, dpi, tilt });
  const { data, width: w, height: h } = sheet;
  const behind = back ? blur(drawSheet(mupdf, back, { size, dpi, tilt, mirror: true }), Math.max(1, Math.round(dpi / 100))) : null;
  const jitter = noiseMaker();
  const k = dpi / 72;
  const depth = (side, length) => (edges[side] ? Float32Array.from({ length }, (_, i) => (typeof edges[side] === 'function' ? edges[side](i / length) : edges[side]) * k) : null);
  const lids = { left: depth('left', h), right: depth('right', h), top: depth('top', w), bottom: depth('bottom', w) };
  const hasLid = Object.values(lids).some(Boolean);
  const spots = Array.from({ length: specks }, (_, i) => [((i * 7919 + 131) % 997) / 997 * w, ((i * 5021 + 77) % 991) / 991 * h, (0.25 + (i % 3) * 0.2) * k]);
  for (let y = 0, at = 0; y < h; y++)
    for (let x = 0; x < w; x++, at += 3) {
      const light = shade ? shade(x / w, y / h) / 255 : 1 / 255;
      let lid = 9; // jarak ke tepi hitam terdekat, dalam piksel; negatif di dalamnya
      if (hasLid) {
        if (lids.left?.[y]) lid = Math.min(lid, x - lids.left[y]);
        if (lids.top?.[x]) lid = Math.min(lid, y - lids.top[x]);
        if (lids.right?.[y]) lid = Math.min(lid, w - 1 - x - lids.right[y]);
        if (lids.bottom?.[x]) lid = Math.min(lid, h - 1 - y - lids.bottom[x]);
      }
      for (let c = 0; c < 3; c++) {
        let value = paper[c] * light * data[at + c];
        if (behind) value *= 1 - through * (1 - behind[at + c] / 255);
        if (lid < 0) value = 26;
        else if (lid < 2) value = (value * (lid + 1) + 26 * (2 - lid)) / 3;
        value += jitter() * noise;
        data[at + c] = value < 0 ? 0 : value > 255 ? 255 : value;
      }
    }
  for (const [hx, hy, d] of holes) {
    const r = (d * k) / 2;
    for (let y = Math.floor(hy * k - r); y <= hy * k + r; y++) for (let x = Math.floor(hx * k - r); x <= hx * k + r; x++) if (Math.hypot(x - hx * k, y - hy * k) < r) data.fill(40, (y * w + x) * 3, (y * w + x) * 3 + 3);
  }
  for (const [sx, sy, r] of spots)
    for (let y = Math.max(0, Math.floor(sy - r)); y <= Math.min(h - 1, sy + r); y++)
      for (let x = Math.max(0, Math.floor(sx - r)); x <= Math.min(w - 1, sx + r); x++) if (Math.hypot(x - sx, y - sy) <= r) data.fill(60, (y * w + x) * 3, (y * w + x) * 3 + 3);
  if (!gray) return sheet;
  const flat = Buffer.allocUnsafe(w * h);
  for (let i = 0; i < flat.length; i++) flat[i] = Math.round(data[i * 3] * 0.3 + data[i * 3 + 1] * 0.59 + data[i * 3 + 2] * 0.11);
  return { data: flat, width: w, height: h, n: 1 };
}

/**
 * Foto kertas di atas meja, dihitung dari kamera lubang jarum. yaw dan pitch: derajat kamera ke samping dan ke atas;
 * lens: jarak fokus dibanding sisi panjang foto; distance: jarak kamera dalam milimeter.
 * @returns {{ photo, points }}  points: letak sudut kertas yang sebenarnya, 0..1
 */
function photograph(sheet, { width = 1200, height = 1600, yaw = 0, pitch = 0, lens = 0.75, distance = 330, paperMm = [210, 297], desk = [92, 70, 52] } = {}) {
  const [a, b] = [yaw, pitch].map((v) => (v * Math.PI) / 180);
  const right = [Math.cos(a), 0, Math.sin(a)];
  const down = [Math.sin(a) * Math.sin(b), Math.cos(b), -Math.cos(a) * Math.sin(b)];
  const out = [-Math.sin(a) * Math.cos(b), Math.sin(b), Math.cos(a) * Math.cos(b)];
  const focus = lens * Math.max(width, height);
  const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
  const points = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => {
    const [x, y, z] = [0, 1, 2].map((k) => (right[k] * i * paperMm[0]) / 2 + (down[k] * j * paperMm[1]) / 2 + (k === 2 ? distance : 0));
    return [(x * focus) / z / width + 0.5, (y * focus) / z / height + 0.5];
  });
  const data = Buffer.allocUnsafe(width * height * 3);
  const random = noiseMaker(11);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const ray = [x + 0.5 - width / 2, y + 0.5 - height / 2, focus];
      const t = (out[2] * distance) / dot(out, ray);
      const hit = [t * ray[0], t * ray[1], t * ray[2] - distance];
      const u = dot(hit, right) / paperMm[0] + 0.5;
      const v = dot(hit, down) / paperMm[1] + 0.5;
      const at = (y * width + x) * 3;
      const inside = u >= 0 && u < 1 && v >= 0 && v < 1;
      const from = inside ? (((v * sheet.height) | 0) * sheet.width + ((u * sheet.width) | 0)) * 3 : 0;
      const grain = inside ? 0 : Math.sin(y * 0.09 + Math.sin(x * 0.01) * 3) * 9;
      for (let k = 0; k < 3; k++) data[at + k] = Math.max(0, Math.min(255, (inside ? sheet.data[from + k] : desk[k] + grain) + random() * 2));
    }
  return { photo: { data, width, height, n: 3 }, points };
}

/** Gambar yang disimpan di PDF: 'jpeg', 'flate', atau 'bit' (hitam-putih). */
function addScanImage(mupdf, doc, { data, width, height, n }, { as = 'jpeg', quality = 82 } = {}) {
  const dict = { Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ColorSpace: n === 1 ? 'DeviceGray' : 'DeviceRGB', BitsPerComponent: 8, Filter: 'FlateDecode' };
  if (as === 'flate') return doc.addRawStream(zlib.deflateSync(data), dict);
  if (as === 'bit') {
    const row = (width + 7) >> 3;
    const bits = Buffer.alloc(row * height, 255);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * n] < 128) bits[y * row + (x >> 3)] &= ~(0x80 >> (x & 7));
    return doc.addRawStream(zlib.deflateSync(bits), { ...dict, ColorSpace: 'DeviceGray', BitsPerComponent: 1 });
  }
  const px = new mupdf.Pixmap(n === 1 ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  const [to, stride] = [px.getPixels(), px.getStride()];
  for (let y = 0; y < height; y++) to.set(data.subarray(y * width * n, (y + 1) * width * n), y * stride);
  const image = new mupdf.Image(Buffer.from(px.asJPEG(quality)));
  const ref = doc.addImage(image);
  core.destroyQuietly(image, px);
  return ref;
}

/** pages: [{ sheet, as, quality, extra: isi tambahan di atas gambar, under: isi di bawahnya, size, after(pageObj, doc) }] */
function writeSheets(mupdf, filePath, pages, { after = null, options = 'compress' } = {}) {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  for (const { sheet = null, as, quality, extra = '', size = A4, box = null, after: each = null } of pages) {
    const resources = { Font: { F1: font } };
    if (sheet) resources.XObject = { Im0: addScanImage(mupdf, doc, sheet, { as, quality }) };
    const [x, y, w, h] = box || [0, 0, ...size];
    const page = doc.addPage([0, 0, ...size], 0, doc.addObject(resources), `${sheet ? `q ${w} 0 0 ${h} ${x} ${y} cm /Im0 Do Q\n` : ''}${extra}`);
    doc.insertPage(-1, page);
    each?.(doc.findPage(doc.countPages() - 1), doc);
  }
  after?.(doc);
  fs.writeFileSync(filePath, Buffer.from(doc.saveToBuffer(options).asUint8Array()));
  doc.destroy();
  return filePath;
}

const LINES = [
  'Nilai kontrak sebesar 750.000.000 termasuk pajak dan biaya angkut ke gudang.',
  'Pelaksana wajib menyerahkan laporan kepada asisten kepala setiap minggu.',
  'Pembayaran dilakukan paling lambat tujuh hari sesudah laporan diterima.',
  'Bahan yang rusak diganti oleh pelaksana tanpa tambahan biaya apa pun.',
  'Perjanjian ini berlaku sejak ditandatangani oleh kedua belah pihak.',
];
/** Surat dengan segala macam tinta. `spots` = kotak [x, y, w, h] dari atas tempat tiap macam tinta berada. */
function letterItems({ photo = false } = {}) {
  const items = [
    { ops: 'q 1 0.95 0.35 rg 58 586 300 15 re f Q' }, // stabilo
    { text: 'SURAT PERJANJIAN KERJA', x: 190, y: 80, size: 16, bold: true },
    ...LINES.map((text, i) => ({ text, x: 60, y: 130 + i * 20 })),
    { text: 'Kalimat ini distabilo kuning oleh pemeriksanya.', x: 60, y: 252 },
    ...LINES.map((text, i) => ({ text, x: 60, y: 275 + i * 18 })),
    { text: 'catatan pensil: cek lagi angkanya', x: 330, y: 380, size: 13, family: 'Arial', color: '#b4b4b4' },
    { ops: 'q 0.71 G 0.7 w 330 455 m 500 452 l S Q' },
    { ops: 'q 0.82 0.35 0.38 RG 2 w 150 300 m 150 327.6 127.6 350 100 350 c 72.4 350 50 327.6 50 300 c 50 272.4 72.4 250 100 250 c 127.6 250 150 272.4 150 300 c S Q' }, // cap merah tipis
    { text: 'LUNAS', x: 78, y: 546, size: 14, bold: true, family: 'Arial', color: '#d1595f' },
    { ops: 'q 0.12 0.2 0.6 RG 1.3 w 400 290 m 420 340 430 350 436 300 c 440 270 450 330 470 320 c 490 312 480 290 520 306 c S Q' }, // tanda tangan
  ];
  if (photo) items.push({ photo: [330, 580, 200, 150] });
  return items;
}
const SPOTS = {
  tulisan: [58, 120, 400, 105],
  stabilo: [58, 242, 300, 14],
  pensil: [328, 368, 210, 16],
  cap: [48, 490, 104, 104],
  paraf: [398, 490, 124, 90],
  foto: [334, 584, 192, 142],
};

module.exports = { A4, drawSheet, scanSheet, photograph, writeSheets, addScanImage, photoPixels, letterItems, LINES, SPOTS };
