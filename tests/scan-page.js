// Halaman hasil pindai buatan untuk pengujian: isinya diketahui persis, gambarnya berderau seperti keluaran pemindai,
// dan di atasnya ada lapisan teks tak tampak seperti buatan mesin OCR.
const fs = require('node:fs');
const zlib = require('node:zlib');
const core = require('../src/main/pdf-core');

/**
 * texts: [{ text, x, y (dari atas), size, family, bold, color }]; rules: [[x0, x1, y]]
 * layer  'kata' seperti OCR aplikasi ini, 'baris' satu operator per baris seperti program lain, 'tanpa' belum pernah dikenali
 * kind   'foto' JPEG berwarna, 'bit' hitam-putih 1 bit, 'lapis' kertas JPEG dengan tulisan sebagai topeng di atasnya
 * turned halaman tegak yang diputar 90°; last gambar digambar sesudah teksnya
 */
function writeScan(mupdf, filePath, texts, { rules = [], layer = 'kata', kind = 'foto', turned = false, last = false } = {}) {
  const [W, H, k] = [595, 420, 200 / 72];
  const styleOf = (l) => ({ family: l.family || 'Times New Roman', bold: Boolean(l.bold), size: l.size || 12 });
  const draft = new mupdf.PDFDocument();
  draft.insertPage(-1, draft.addPage([0, 0, W, H], 0, draft.newDictionary(), ''));
  const painter = core.createTextPainter(mupdf, draft);
  const pageObj = draft.findPage(0);
  core.appendOverlayStream(draft, pageObj, [
    ...rules.map(([a, b, y]) => `1 w ${a} ${H - y} m ${b} ${H - y} l S`),
    ...texts.map((l) => painter.ops(pageObj, painter.layout(l.text, styleOf(l)), { x: l.x, y: H - l.y, color: l.color || '#101010' })),
  ].join('\n'));

  const [w, h] = [Math.round(W * k), Math.round(H * k)];
  const paint = (space) => {
    const px = new mupdf.Pixmap(space, [0, 0, w, h], false);
    px.clear(255);
    const dev = new mupdf.DrawDevice([k, 0, 0, k, 0, 0], px);
    draft.loadPage(0).run(dev, mupdf.Matrix.identity);
    dev.close();
    return px;
  };
  const noisy = (px) => {
    const a = px.getPixels();
    for (let i = 0; i < a.length; i++) a[i] = Math.max(0, a[i] * 0.95 - ((i * 7919) % 9));
    return Buffer.from(px.asJPEG(88));
  };
  /** Tinta 1 bit: 0 = hitam. */
  const bits = () => {
    const px = paint(mupdf.ColorSpace.DeviceGray);
    const [a, stride, row] = [px.getPixels(), px.getStride(), (w + 7) >> 3];
    const out = Buffer.alloc(row * h, 255);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (a[y * stride + x] < 128) out[y * row + (x >> 3)] &= ~(0x80 >> (x & 7));
    return out;
  };

  const quote = (s) => s.replace(/[()\\]/g, '\\$&');
  const layerOps = (layer === 'tanpa' ? [] : texts).map((l) => {
    const size = l.size || 12;
    const wide = (s, st) => painter.measure(s, st) || 1;
    const stretch = (s) => (100 * wide(s, styleOf(l))) / wide(s, { family: 'Arial', size });
    const put = (s, before) => `1 0 0 1 ${(l.x + (before ? wide(before, styleOf(l)) : 0)).toFixed(2)} ${H - l.y} Tm ${stretch(s).toFixed(2)} Tz (${quote(s)}) Tj`;
    if (layer === 'baris') return `BT 3 Tr /F1 ${size} Tf ${put(l.text, '')} ET`;
    const words = l.text.split(' ');
    return `BT 3 Tr /F1 ${size} Tf ${words.map((word, i) => `/PSPOcrW BMC ${put(word, words.slice(0, i).map((x) => `${x} `).join(''))}${i < words.length - 1 ? ' 100 Tz ( ) Tj' : ''} EMC`).join(' ')} ET`;
  }).join('\n');

  const doc = new mupdf.PDFDocument();
  const photo = (px) => doc.addImage(new mupdf.Image(noisy(px)));
  const bilevel = (extra) => doc.addRawStream(zlib.deflateSync(bits()), { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, BitsPerComponent: 1, Filter: 'FlateDecode', ...extra });
  const blank = () => {
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 42], false);
    px.clear(255);
    return px;
  };
  const images = {
    foto: () => [photo(paint(mupdf.ColorSpace.DeviceRGB))],
    bit: () => [bilevel({ ColorSpace: 'DeviceGray' })],
    lapis: () => [photo(blank()), bilevel({ ImageMask: true })],
  }[kind]();
  painter.destroy();
  draft.destroy();

  const resources = doc.newDictionary();
  const fonts = doc.newDictionary();
  fonts.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica')));
  resources.put('Font', fonts);
  const xobjects = doc.newDictionary();
  images.forEach((image, i) => xobjects.put(`Im${i + 1}`, image));
  resources.put('XObject', xobjects);
  const picture = images.map((_, i) => `q ${W} 0 0 ${H} 0 0 cm /Im${i + 1} Do Q`).join('\n');
  const body = last ? `${layerOps}\n${picture}` : `${picture}\n${layerOps}`;
  doc.insertPage(-1, doc.addPage(turned ? [0, 0, H, W] : [0, 0, W, H], turned ? 90 : 0, resources, turned ? `q 0 1 -1 0 ${H} 0 cm\n${body}\nQ` : body));
  fs.writeFileSync(filePath, Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
  doc.destroy();
  return filePath;
}

/** Surat contoh yang dipakai beberapa pengujian. */
const LETTER = [
  { text: 'SURAT PERJANJIAN KERJA', x: 200, y: 50, size: 14, bold: true },
  { text: 'Nilai kontrak sebesar 750.000.000 termasuk pajak', x: 60, y: 100 },
  { text: 'Pelaksana wajib menyerahkan laporan kepada asisten kepala setiap', x: 60, y: 140 },
  { text: 'minggu di kantor kebun.', x: 60, y: 155 },
  { text: 'DISETUJUI MANAJER', x: 60, y: 220, family: 'Arial', bold: true, color: '#1a3fb0' },
  { text: 'Budi Santoso Wijaya', x: 300, y: 300, bold: true },
];
const LETTER_RULES = [[56, 400, 106], [300, 412, 303]];

module.exports = { writeScan, LETTER, LETTER_RULES };
