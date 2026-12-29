// ============================================================================
// RAPIKAN HASIL SCAN — kertas putih, halaman lurus, tepi bersih, tanpa halaman kosong.
//
//   inspectScan        halaman mana yang hasil pindai, dan mana yang kosong
//   findPaperCorners   usulan sudut kertas di halaman yang difoto dari samping
//   tidyScan           PDF yang sudah dirapikan, atau pratinjau satu halaman
//
// Yang diubah hanya gambar pindaian di dalam halaman, di tempatnya. Teks tersembunyi hasil OCR, tautan, komentar, dan
// kolom formulir tetap ada; saat halaman diluruskan semuanya ikut berputar. Halaman berisi teks asli tidak disentuh.
// Perhitungan pikselnya ada di scan-pixels.js dan scan-corners.js.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const core = require('./pdf-core');
const ocr = require('./pdf-ocr-engine');
const pictures = require('./pdf-optimize-engine');
const pages = require('./pdf-pages-engine');
const pixels = require('./scan-pixels');
const corners = require('./scan-corners');

const { clamp, destroyQuietly, finiteOr } = core;
const { describePages, sizeText } = pictures;

const FULL_PAGE = 0.5; // bagian halaman yang harus tertutup sebuah gambar supaya halamannya dianggap hasil pindai
const SKEW = { least: 0.3, most: 7.5, agree: 0.45 }; // derajat
const breathe = () => new Promise(setImmediate);
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const hullOf = (points) => [0, 1].map((k) => Math.min(...points.map((p) => p[k]))).concat([0, 1].map((k) => Math.max(...points.map((p) => p[k]))));
const cornersOf = ([x0, y0, x1, y1]) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const numbersOf = (list) => (list.isArray() ? Array.from({ length: list.length }, (_, i) => (list.get(i).isNumber() ? list.get(i).asNumber() : 0)) : []);
const nameOf = (obj) => (obj.isName() ? obj.asName() : '');
const itemsOf = (list) => (list.isArray() ? Array.from({ length: list.length }, (_, i) => list.get(i)) : []);

/**
 * Banyak PDF dari foto berukuran 1 titik per piksel, jadi kertasnya semeter. Lembar yang dipindai jarang lebih panjang dari A3.
 * Sebaliknya, kerapatan yang mustahil berarti ukuran halamannya yang salah; lembar itu dianggap sebesar A4.
 */
const sheetDpi = (longPixels, dpi) => (dpi > 1250 ? longPixels / 11.7 : Math.max(dpi, longPixels / 17));

// ============================================================================
// 1. MENEMUKAN LEMBARNYA
// ============================================================================
/**
 * Gambar pindaian yang memenuhi halaman, atau beberapa jalur gambar yang bersambung dari atas ke bawah.
 * @returns {{ pieces: [{ ref, info }], width, height, matrix, dpi }|null}
 *   matrix: gambar (0..1, y ke bawah) → ruang tampilan halaman
 */
function findSheet(mupdf, doc, index, findImages) {
  const held = new Map();
  const drawn = [];
  let page = null;
  let device = null;
  try {
    for (const num of findImages(doc.findPage(index))) {
      const image = doc.loadImage(doc.newIndirect(num));
      held.set(image.pointer, { num, image });
    }
    page = doc.loadPage(index);
    const bounds = page.getBounds();
    const area = Math.max(1, (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]));
    const note = (image, m) => {
      const num = held.get(image.pointer)?.num;
      destroyQuietly(image);
      if (!num) return;
      const box = hullOf([[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => apply(m, x, y)));
      const [w, h] = [Math.min(box[2], bounds[2]) - Math.max(box[0], bounds[0]), Math.min(box[3], bounds[3]) - Math.max(box[1], bounds[1])];
      if (w > 0 && h > 0) drawn.push({ num, m: [...m], share: (w * h) / area });
    };
    device = new mupdf.Device({ fillImage: note, fillImageMask: note });
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
  } finally {
    destroyQuietly(device, page);
    for (const { image } of held.values()) pictures.releaseImage(mupdf, image);
  }
  const one = drawn.reduce((best, d) => (!best || d.share > best.share ? d : best), null);
  const parts = one && one.share >= FULL_PAGE ? [one] : joinStrips(drawn);
  if (!parts.length) return null;
  const pieces = parts.map(({ num }) => ({ ref: doc.newIndirect(num), info: pictures.describeImage(doc.newIndirect(num)) }));
  const { width } = pieces[0].info;
  if (pieces.some(({ info }) => info.width !== width || info.width < 1 || info.height < 1)) return null;
  const height = pieces.reduce((sum, { info }) => sum + info.height, 0);
  const last = parts[parts.length - 1].m;
  const [a, b, , , e, f] = parts[0].m;
  const matrix = [a, b, last[2] + last[4] - e, last[3] + last[5] - f, e, f];
  const dpi = Math.min((width * 72) / Math.max(1, Math.hypot(a, b)), (height * 72) / Math.max(1, Math.hypot(matrix[2], matrix[3])));
  return { pieces, width, height, matrix, dpi: sheetDpi(Math.max(width, height), dpi) };
}

/** Sebagian pemindai menyimpan selembar kertas sebagai jalur-jalur mendatar. Hanya jalur yang selebar dan persis bersambung. */
function joinStrips(drawn) {
  if (drawn.length < 2 || drawn.length > 200) return [];
  const [a, b] = drawn[0].m;
  const length = Math.hypot(a, b);
  const down = ({ m }) => (m[4] * -b + m[5] * a) / length; // letak sepanjang arah turun gambar
  const along = ({ m }) => (m[4] * a + m[5] * b) / length;
  const strips = [...drawn].sort((p, q) => down(p) - down(q));
  const fits = strips.every((s, i) => {
    if (Math.abs(s.m[0] - a) > 1 || Math.abs(s.m[1] - b) > 1 || Math.abs(along(s) - along(strips[0])) > 1) return false;
    const before = strips[i - 1];
    return !before || Math.abs(down(s) - down(before) - Math.hypot(before.m[2], before.m[3])) <= 1;
  });
  const share = strips.reduce((sum, s) => sum + s.share, 0);
  return fits && share >= FULL_PAGE && new Set(strips.map((s) => s.num)).size === strips.length ? strips : [];
}

/**
 * Piksel sebuah gambar pindaian: { data, width, height, n }, ditambah `bits` (nilai bit asli) bila hitam-putih.
 * Mengembalikan alasan ('special', 'broken', 'large') bila gambarnya lebih baik tidak diubah.
 */
function readPiece(mupdf, doc, { ref, info }) {
  const space = info.cs?.family === 'Indexed' ? info.cs.base : info.cs;
  const isJpx = info.filters.at(-1) === 'JPXDecode';
  // Lapisan bertopeng dan warna cetak (CMYK, Lab, warna khusus) punya arti sendiri di luar pikselnya.
  if (info.colorKey || info.maskNum || info.softMaskNum || info.alphaInside || info.filters.includes('Crypt')) return 'special';
  if (!space ? !isJpx : ![1, 3].includes(space.n) || ['Lab', 'Separation', 'DeviceN'].includes(space.family)) return 'special';
  if (info.width * info.height * (space?.n || 3) > pictures.MAX_DECODED_IMAGE / 2) return 'large';
  if (info.filters[0] === 'FlateDecode' && !pictures.inflateStrict(pictures.readRaw(ref))) return 'broken';
  if (info.bpc === 1 && info.cs?.n === 1) return readBits(mupdf, doc, ref, info);
  let quality = 0;
  if (info.filters.at(-1) === 'DCTDecode') {
    const head = pictures.parseJpeg(pictures.readJpeg(doc, ref, info.filters) || Buffer.alloc(0));
    if (!head?.complete) return 'broken';
    quality = head.lumaQuality || 85;
  }
  const photo = pictures.decodePhoto(mupdf, doc, ref, info, false);
  if (!photo || photo.n === 4) return 'special';
  if (info.cs?.family === 'Indexed' && photo.n === 3 && isNeutral(photo.data)) return { ...photo, data: firstOfThree(photo.data), n: 1, quality, neutral: true };
  return { ...photo, quality };
}

/** Palet abu-abu yang ditulis sebagai RGB; disimpan sebagai abu-abu lagi supaya filenya tidak membengkak. */
const isNeutral = (data) => {
  for (let i = 0; i < data.length; i += 3) if (Math.abs(data[i] - data[i + 1]) > 2 || Math.abs(data[i] - data[i + 2]) > 2) return false;
  return true;
};
const firstOfThree = (data) => {
  const out = Buffer.allocUnsafe(data.length / 3);
  for (let i = 0; i < out.length; i++) out[i] = data[i * 3];
  return out;
};

function readBits(mupdf, doc, ref, info) {
  const { width, height } = info;
  const packed = pictures.readDecoded(ref);
  if (packed.length < Math.ceil(width / 8) * height) return 'broken';
  const bits = pictures.unpackBits(packed, width, height, 1);
  let white = info.inverted ? 0 : 1;
  if (info.cs.family === 'Indexed') {
    const looks = pictures.decodePhoto(mupdf, doc, ref, info, true);
    const shown = [bits.indexOf(0), bits.indexOf(1)].map((at) => (looks && at >= 0 ? looks.data[at] : -1));
    if (Math.max(...shown) < 200) return 'special';
    white = shown[1] >= shown[0] ? 1 : 0;
  }
  const data = Buffer.allocUnsafe(bits.length);
  for (let i = 0; i < bits.length; i++) data[i] = bits[i] === white ? 255 : 0;
  return { data, width, height, n: 1, bits, white };
}

// ============================================================================
// 2. MEMBERSIHKAN GAMBARNYA
// ============================================================================
/** Piksel seluruh lembar beserta potongan-potongannya, atau alasannya bila tidak bisa diolah. */
function readSheet(mupdf, doc, sheet) {
  const parts = [];
  for (const piece of sheet.pieces) {
    const part = readPiece(mupdf, doc, piece);
    if (typeof part === 'string') return part;
    parts.push(part);
  }
  const { n } = parts[0];
  if (parts.some((p) => p.n !== n || Boolean(p.bits) !== Boolean(parts[0].bits))) return 'special';
  return { parts, image: { data: parts.length > 1 ? Buffer.concat(parts.map((p) => p.data)) : parts[0].data, width: sheet.width, height: sheet.height, n } };
}

/**
 * Putihkan dan bersihkan tepi selembar pindaian, lalu tulis kembali ke objek gambarnya.
 * @returns {Promise<{ changed: boolean, left: string|null, sides: number[][][]|null }>}
 *   left: alasan dibiarkan; sides: titik-titik batas kertas di keempat sisi (ruang tampilan), bila ada tepi gelapnya
 */
async function cleanSheet(mupdf, doc, sheet, { whiten, edges: wantEdges, flattened }) {
  const read = readSheet(mupdf, doc, sheet);
  if (typeof read === 'string') return { changed: false, left: read, sides: null };
  const { parts, image } = read;
  const { n } = image;
  const study = pixels.studySheet(image, sheet.dpi);
  if (study.kind === 'photo') return { changed: false, left: 'photo', sides: null };
  const edges = wantEdges ? pixels.findEdges(study, sheet.dpi, flattened) : null;
  const sides = edges?.any ? sidesOf(edges, study, sheet) : null;

  let changed = false;
  if (parts[0].bits) {
    if (edges?.any) {
      changed = true;
      pixels.paintEdges(image, study, edges, (at) => (image.data[at] = 255));
    }
  } else changed = pixels.cleanSheet(image, study, { whiten, edges });
  if (!changed) return { changed, left: null, sides };

  const made = [];
  let at = 0;
  for (const [i, part] of parts.entries()) {
    const data = image.data.subarray(at, at + part.width * part.height * n);
    at += data.length;
    made.push(part.bits ? await packBitonal(data, part) : await packTone(doc, { ...part, data }, sheet.pieces[i]));
  }
  // Gambar hitam-putih dari pemindai (JBIG2) kadang sudah lebih padat daripada yang bisa ditulis ulang di sini.
  const sizeOf = (list) => list.reduce((sum, v) => sum + v, 0);
  if (parts[0].bits && sizeOf(made.map((m) => m.raw.length)) > sizeOf(sheet.pieces.map(({ ref }) => pictures.readRaw(ref).length)) * 1.02) return { changed: false, left: 'dense', sides: null };
  sheet.pieces.forEach(({ ref }, i) => pictures.writeImage(doc, ref, made[i]));
  return { changed, left: null, sides };
}

/** Batas kertas di dalam tepi gelapnya, sebagai titik di ruang tampilan: [kiri, atas, kanan, bawah] menurut gambarnya. */
function sidesOf(edges, { small, factor }, { width, height, matrix }) {
  const place = (x, y) => apply(matrix, clamp((x * factor) / width, 0, 1), clamp((y * factor) / height, 0, 1));
  return [
    Array.from(edges.left, (d, y) => place(d, y)),
    Array.from(edges.top, (d, x) => place(x, d)),
    Array.from(edges.right, (d, y) => place(small.width - d, y)),
    Array.from(edges.bottom, (d, x) => place(x, small.height - d)),
  ];
}

function packBitonal(data, { bits, white, width, height }) {
  for (let i = 0; i < bits.length; i++) if (data[i]) bits[i] = white;
  return pictures.packSamples({ data: pictures.packBits(bits, width, height, 1), width, height, colors: 1, bpc: 1 });
}

/**
 * Bentuk tersimpan untuk gambar abu-abu atau warna. Jumlah salurannya tetap: abu-abu tidak pernah menjadi berwarna.
 * Kertas yang bersih jauh lebih mudah dipadatkan, jadi mutunya dimulai sedikit di atas aslinya, lalu diturunkan hanya bila
 * ukurannya melebihi `before`, ukuran gambar aslinya.
 */
async function packTone(doc, { data, width, height, n, quality: source, neutral }, { ref, info }, before = pictures.readRaw(ref).length) {
  const lowest = source ? Math.min(source, 50) : 60;
  let quality = source ? clamp(source + 6, lowest, 90) : 86;
  let raw = null;
  let made = null;
  for (;;) {
    raw = pictures.encodeJpeg({ data, width, height, components: n, quality });
    made = await pictures.packJpeg(raw);
    if (made.raw.length <= before || quality <= lowest) break;
    quality = Math.max(lowest, quality - 9);
  }
  let colorSpace = null; // ruang warna aslinya (termasuk profil ICC) tetap berlaku karena pikselnya tidak dikonversi
  if (neutral || (!info.cs && n === 1)) colorSpace = doc.newName('DeviceGray');
  else if (!info.cs) colorSpace = doc.newName('DeviceRGB');
  else if (info.cs.family === 'Indexed') colorSpace = ref.get('ColorSpace').get(1);
  const shape = { colorSpace, dropDecode: true, width, height };
  if (!source && pictures.chooseDeflate(data, width * n, n).size < raw.length * 1.6) {
    const exact = await pictures.packSamples({ data, width, height, colors: n, bpc: 8, usePalette: true });
    const size = exact.raw.length + (exact.overhead || 0);
    if (size <= made.raw.length * 1.4 && (size <= before || size <= made.raw.length)) return { ...exact, ...shape };
  }
  return { ...made, bpc: 8, ...shape };
}

// ============================================================================
// 3. MELURUSKAN & MEMOTONG
// ============================================================================
/**
 * Kemiringan yang bisa dipercaya, atau 0. Paruh atas dan paruh bawah tulisannya harus miring sama besar: foto kertas dari
 * samping, coretan, dan gambar teknik tidak memenuhinya.
 */
function certainAngle({ width, height, gray }) {
  const angle = ocr.estimateSkew({ width, height, gray });
  if (Math.abs(angle) < SKEW.least || Math.abs(angle) > SKEW.most) return 0;
  const ink = new Uint32Array(height);
  let total = 0;
  for (let y = 0; y < height; y++) {
    for (let at = y * width; at < (y + 1) * width; at++) if (gray[at] < 160) ink[y]++;
    total += ink[y];
  }
  let middle = 0;
  for (let sum = 0; middle < height && sum < total / 2; middle++) sum += ink[middle];
  if (middle < 20 || height - middle < 20) return 0;
  const halves = [[0, middle], [middle, height]].map(([from, to]) => ocr.estimateSkew({ width, height: to - from, gray: gray.subarray(from * width, to * width) }));
  return halves.every((half) => half && Math.abs(half - angle) <= SKEW.agree) ? angle : 0;
}

/** Salinan yang fotonya diputihkan: garis-garis di dalam foto tidak menunjukkan arah tulisannya. */
function withoutPhotos({ width, height, gray }, { keep, factor, cell, cols, rows }) {
  if (!keep.includes(1)) return gray;
  const out = Buffer.from(gray);
  const size = factor * cell;
  for (let y = 0; y < height; y++) {
    const row = Math.min(rows - 1, (y / size) | 0) * cols;
    for (let x = 0; x < width; x++) if (keep[row + Math.min(cols - 1, (x / size) | 0)]) out[y * width + x] = 255;
  }
  return out;
}

/** Putaran dalam ruang halaman yang meluruskan halaman ini; null bila sudah lurus atau tidak pasti, `tight` bila ada isi yang akan keluar. */
function findTurn(mupdf, page) {
  const bounds = page.getBounds();
  const scale = core.boundedScale(page, 100 / 72, 4e6);
  const image = ocr.renderGray(mupdf, page, { area: bounds, scale });
  const { width, height, gray } = image;
  const dpi = sheetDpi(Math.max(width, height), scale * 72);
  const study = pixels.studySheet({ data: gray, width, height, n: 1 }, dpi);
  if (study.kind === 'photo') return null;
  const edges = pixels.findEdges(study, dpi);
  if (edges.any) pixels.paintEdges(image, study, edges, (at) => (gray[at] = 255)); // tepi hitam bukan isi, dan sudutnya menyesatkan
  const angle = certainAngle({ width, height, gray: withoutPhotos(image, study) });
  if (!angle) return null;
  const turn = ocr.uprightMatrix(angle, width / 2, height / 2);
  const { field, keep, cell, cols, rows } = study;
  let lost = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [u, v] = apply(turn, x, y);
      const out = Math.max(-u, -v, u - width, v - height);
      if (out <= 0) continue;
      const c = Math.min(rows - 1, (y / cell) | 0) * cols + Math.min(cols - 1, (x / cell) | 0);
      // Catatan pensil di pojok ikut terhitung; bayangan samar di sepanjang tepi kertasnya hanya bergeser keluar sedikit.
      if (gray[y * width + x] < 160 || (out > dpi * 0.06 && (keep[c] === 1 || gray[y * width + x] < field[c] * 0.9))) lost++;
    }
  if (lost > 12) return { tight: true };
  const { Matrix } = mupdf;
  const toDisplay = page.getTransform();
  const shown = ocr.uprightMatrix(angle, (bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2);
  return { angle, shown, user: Matrix.concat(Matrix.concat(toDisplay, shown), Matrix.invert(toDisplay)) };
}

const POINT_KEYS = ['QuadPoints', 'Vertices', 'L', 'CL'];
/** Komentar yang bentuknya mengikuti isi halaman; ikut diputar. Yang lain (tautan, kolom, catatan, cap) tetap tegak dan hanya digeser. */
const FOLLOWS_CONTENT = new Set(['Highlight', 'Underline', 'StrikeOut', 'Squiggly', 'Ink', 'Line', 'Polygon', 'PolyLine']);

function putNumbers(doc, dict, key, values) {
  const list = doc.newArray();
  values.forEach((v) => list.push(v));
  dict.put(key, list);
}

function mapPoints(doc, annot, move) {
  const moved = (list) => {
    const values = numbersOf(list);
    const out = [];
    for (let i = 0; i + 1 < values.length; i += 2) out.push(...move(values[i], values[i + 1]));
    return out;
  };
  for (const key of POINT_KEYS) if (annot.get(key).isArray()) putNumbers(doc, annot, key, moved(annot.get(key)));
  if (!annot.get('InkList').isArray()) return;
  const strokes = doc.newArray();
  for (const stroke of itemsOf(annot.get('InkList'))) {
    const list = doc.newArray();
    moved(stroke).forEach((v) => list.push(v));
    strokes.push(list);
  }
  annot.put('InkList', strokes);
}

/** Pindahkan sebuah anotasi mengikuti isi halaman yang diputar. */
function turnAnnotation(mupdf, doc, annot, turn) {
  const rect = numbersOf(annot.get('Rect'));
  if (rect.length !== 4) return;
  const box = hullOf([rect.slice(0, 2), rect.slice(2)]);
  if (!FOLLOWS_CONTENT.has(nameOf(annot.get('Subtype')))) {
    const [cx, cy] = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
    const [x, y] = apply(turn, cx, cy);
    putNumbers(doc, annot, 'Rect', [box[0] + x - cx, box[1] + y - cy, box[2] + x - cx, box[3] + y - cy]);
    mapPoints(doc, annot, (px, py) => [px + x - cx, py + y - cy]);
    return;
  }
  mapPoints(doc, annot, (x, y) => apply(turn, x, y));
  let shown = cornersOf(box).map(([x, y]) => apply(turn, x, y));
  const look = annot.get('AP').isDictionary() ? annot.get('AP', 'N') : null;
  const frame = look?.isStream() ? numbersOf(look.get('BBox')) : [];
  if (frame.length === 4) {
    // Pembaca PDF merentangkan kotak tampilan yang sudah dikenai Matrix ke /Rect. Rentangan itu dimasukkan ke Matrix-nya,
    // supaya sesudah diputar tidak ada lagi yang direntangkan.
    const { Matrix } = mupdf;
    const own = look.get('Matrix').isArray() ? numbersOf(look.get('Matrix')) : Matrix.identity;
    const drawn = hullOf(cornersOf(frame).map(([x, y]) => apply(own, x, y)));
    const [sx, sy] = [0, 1].map((k) => (drawn[k + 2] - drawn[k] ? (box[k + 2] - box[k]) / (drawn[k + 2] - drawn[k]) : 1));
    const whole = Matrix.concat(Matrix.concat(own, [sx, 0, 0, sy, box[0] - drawn[0] * sx, box[1] - drawn[1] * sy]), turn);
    const dict = doc.newDictionary();
    look.forEach((v, k) => k !== 'Length' && dict.put(k, v));
    const copy = doc.addRawStream(pictures.readRaw(look), dict); // tampilan bisa dipakai bersama anotasi lain
    putNumbers(doc, copy, 'Matrix', whole);
    const looks = doc.newDictionary();
    looks.put('N', copy);
    annot.put('AP', looks);
    shown = cornersOf(frame).map(([x, y]) => apply(whole, x, y));
  }
  putNumbers(doc, annot, 'Rect', hullOf(shown));
}

function turnPage(mupdf, doc, index, { user }) {
  const pageObj = doc.findPage(index);
  ocr.writeContents(doc, pageObj, ocr.wrapContents(doc, ocr.contentParts(pageObj), user));
  for (const annot of itemsOf(pageObj.get('Annots'))) if (annot.isDictionary()) turnAnnotation(mupdf, doc, annot, user);
}

/** Potong halaman sampai tepi kertasnya. Sudut kertas yang miring sedikit tersisa, supaya isinya tidak ada yang ikut terpotong. */
function trimPage(mupdf, doc, index, sides, turn) {
  const page = doc.loadPage(index);
  try {
    const box = [...page.getBounds()];
    const [width, height] = [box[2] - box[0], box[3] - box[1]];
    const middle = [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
    for (const points of sides) {
      const placed = turn ? points.map(([x, y]) => apply(turn.shown, x, y)) : points;
      const mean = [0, 1].map((k) => placed.reduce((sum, p) => sum + p[k], 0) / placed.length);
      const k = Math.abs(mean[0] - middle[0]) / width >= Math.abs(mean[1] - middle[1]) / height ? 0 : 1; // sisi kiri/kanan atau atas/bawah
      const values = placed.map((p) => p[k]).sort((a, b) => a - b);
      if (mean[k] < middle[k]) box[k] = Math.max(box[k], values[Math.floor(values.length * 0.05)]);
      else box[k + 2] = Math.min(box[k + 2], values[Math.floor(values.length * 0.95)]);
    }
    if (box[2] - box[0] < width * 0.6 || box[3] - box[1] < height * 0.6 || (box[2] - box[0] > width - 1 && box[3] - box[1] > height - 1)) return false;
    const back = mupdf.Matrix.invert(page.getTransform());
    putNumbers(doc, doc.findPage(index), 'CropBox', hullOf(cornersOf(box).map(([x, y]) => apply(back, x, y))));
    return true;
  } finally {
    destroyQuietly(page);
  }
}

/**
 * Tarik kertas yang difoto dari samping menjadi persegi panjang, dan jadikan itu isi halamannya.
 * @returns {Promise<string|null>}  alasan bila halaman ini dibiarkan
 */
async function flattenPage(mupdf, doc, index, points, findImages) {
  const refused = whyNotBent(mupdf, doc, index);
  const sheet = refused ? null : findSheet(mupdf, doc, index, findImages);
  const read = refused || (sheet ? readSheet(mupdf, doc, sheet) : 'special');
  if (typeof read === 'string') return read;
  const { image, parts } = read;
  const [x0, y0, x1, y1] = pageBox(doc, index);
  const back = mupdf.Matrix.invert(sheet.matrix);
  const placed = points.map(([x, y]) => {
    const [u, v] = apply(back, x0 + x * (x1 - x0), y0 + y * (y1 - y0));
    return [clamp(u, 0, 1) * image.width, clamp(v, 0, 1) * image.height];
  });
  const shape = corners.realShape(placed, image);
  const paper = corners.standardPaper(shape);
  const flat = corners.pullFlat(image, placed, corners.flatSize(placed, paper ? paper[1] / paper[0] : shape, image));

  const first = sheet.pieces[0];
  const bits = parts[0].bits && Buffer.alloc(flat.data.length, 1 - parts[0].white);
  if (bits) for (let i = 0; i < bits.length; i++) flat.data[i] = flat.data[i] >= 128 ? 255 : 0;
  const made = bits ? await packBitonal(flat.data, { ...parts[0], ...flat, bits }) : await packTone(doc, { ...parts[0], ...flat }, first, sheet.pieces.reduce((sum, { ref }) => sum + pictures.readRaw(ref).length, 0));
  const dict = doc.newDictionary();
  dict.put('Type', doc.newName('XObject'));
  dict.put('Subtype', doc.newName('Image'));
  if (first.ref.get('ColorSpace').isNull()) dict.put('ColorSpace', doc.newName('DeviceGray'));
  else dict.put('ColorSpace', first.ref.get('ColorSpace'));
  if (bits && first.info.inverted) putNumbers(doc, dict, 'Decode', [1, 0]);
  const picture = doc.addRawStream(Buffer.alloc(0), dict);
  pictures.writeImage(doc, picture, made);

  const long = Math.max(x1 - x0, y1 - y0);
  const [width, height] = paper || (shape > 1 ? [long / shape, long] : [long, long * shape]);
  const pageObj = doc.findPage(index);
  for (const key of ['TrimBox', 'BleedBox', 'ArtBox', 'UserUnit', 'Thumb']) pageObj.delete(key);
  for (const key of ['MediaBox', 'CropBox']) putNumbers(doc, pageObj, key, [0, 0, width, height]);
  pageObj.put('Rotate', 0); // gambarnya sudah tegak seperti yang tampil di layar
  pageObj.put('Resources', doc.addObject({ XObject: { Im0: picture } }));
  pageObj.put('Contents', doc.addStream(`q ${width.toFixed(3)} 0 0 ${height.toFixed(3)} 0 0 cm /Im0 Do Q`, {}));
  return null;
}

/** Teks tersembunyi, tautan, dan komentar tidak bisa mengikuti tarikan sudut, jadi halaman yang memilikinya ditolak. */
function whyNotBent(mupdf, doc, index) {
  const info = ocr.inspectPage(mupdf, doc, index);
  if (!isScanPage(info)) return 'text';
  return info.visible || info.hidden || info.ocr || itemsOf(doc.findPage(index).get('Annots')).length ? 'layered' : null;
}

// ============================================================================
// 4. HALAMAN KOSONG
// ============================================================================
/** MuPDF menampilkan halaman yang datanya rusak sebagai kertas kosong; yang seperti itu tidak boleh disangka kosong. */
function isContentLost(mupdf, doc, pageObj, findImages) {
  if (pictures.pageContent(pageObj) === null || isCutOff(pageObj)) return true;
  for (const num of findImages(pageObj)) {
    const ref = doc.newIndirect(num);
    const info = pictures.describeImage(ref);
    if (info.filters[0] === 'FlateDecode' && !pictures.inflateStrict(pictures.readRaw(ref))) return true;
    if (info.filters.at(-1) === 'DCTDecode' && !pictures.parseJpeg(pictures.readJpeg(doc, ref, info.filters) || Buffer.alloc(0))?.complete) return true;
  }
  return false;
}

/** Isi atau gambar yang disebut halamannya tetapi tidak ada di dalam filenya, misalnya karena unduhannya terputus. */
function isCutOff(pageObj) {
  const contents = pageObj.get('Contents');
  const parts = [contents, ...itemsOf(contents)];
  const resources = pageObj.getInheritable('Resources');
  const drawn = resources.isDictionary() ? resources.get('XObject') : null;
  if (drawn?.isDictionary()) drawn.forEach((image) => parts.push(image));
  return parts.some((part) => part.isIndirect() && !part.isStream() && !part.isArray());
}

/** @returns {{ blank, clean }}  Teks, komentar, atau kolom formulir apa pun membuat halamannya berisi. */
function judgePage(mupdf, doc, index, findImages) {
  const filled = { blank: false, clean: false };
  const info = ocr.inspectPage(mupdf, doc, index);
  if (info.visible || info.hidden > 30) return filled;
  const pageObj = doc.findPage(index);
  const notes = itemsOf(pageObj.get('Annots')).filter((a) => a.isDictionary() && !['Link', 'Popup'].includes(nameOf(a.get('Subtype'))));
  if (notes.length) return filled;
  let verdict = { blank: true, clean: true };
  if (info.kind !== 'blank') {
    const page = doc.loadPage(index);
    let pixmap = null;
    try {
      const [x0, y0, x1, y1] = page.getBounds();
      const long = Math.max(x1 - x0, y1 - y0);
      const tiny = long < 300; // surat di halaman sebesar kartu nama: ukuran halamannya salah, dan nomornya jangan disangka debu
      const scale = tiny ? 1755 / long : Math.min(150 / 72, 2200 / long);
      pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, false);
      const [width, height] = [pixmap.getWidth(), pixmap.getHeight()];
      verdict = pixels.judgeBlank({ data: Buffer.from(pixmap.getPixels()), width, height, n: 3 }, tiny ? 150 : sheetDpi(Math.max(width, height), scale * 72));
    } finally {
      destroyQuietly(pixmap, page);
    }
  }
  return verdict.blank && isContentLost(mupdf, doc, pageObj, findImages) ? filled : verdict;
}

function pageBox(doc, index) {
  const page = doc.loadPage(index);
  try {
    return page.getBounds();
  } finally {
    destroyQuietly(page);
  }
}

function drawPicture(mupdf, doc, index, maxEdge) {
  const page = doc.loadPage(index);
  let pixmap = null;
  try {
    const { width, height } = core.getPageFrame(mupdf, page);
    const scale = clamp(finiteOr(maxEdge, 900), 16, 4000) / Math.max(width, height);
    pixmap = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
    return `data:image/png;base64,${Buffer.from(pixmap.asPNG()).toString('base64')}`;
  } finally {
    destroyQuietly(pixmap, page);
  }
}

// ============================================================================
// 5. PANGGILAN
// ============================================================================
/** Halaman pindaian: gambarnya memenuhi halaman, dan teks aslinya tidak ada atau hanya nomor dan cap yang ditambahkan belakangan. */
const isScanPage = (info) => info.imageArea >= FULL_PAGE && (!info.visible || ocr.isStampedScan(info));

const reportPage = (err) => {
  if (core.isOutOfMemory(err)) throw err;
  core.reportError('pdf-scan-engine, satu halaman', err);
};

/**
 * @param {boolean} payload.blanks  cari juga halaman kosong; jauh lebih lama karena setiap halaman harus digambar
 * @returns {{ ok, pageCount, scans: number[], blanks: [{ pageIndex, clean, dataUrl }]|null }}
 *   clean: putih bersih; selain itu ada bintik, bekas lubang, atau tulisan yang tembus dari baliknya
 */
async function inspectScan({ filePath, password = '', blanks = false, thumbMaxEdge = 180 } = {}, onProgress = null) {
  let doc = null;
  try {
    const mupdf = await core.getMuPDF();
    doc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
    const pageCount = doc.countPages();
    if (!pageCount) throw core.noPages();
    const findImages = pictures.createImageFinder();
    const scans = [];
    const found = [];
    for (let i = 0; i < pageCount; i++) {
      try {
        if (isScanPage(ocr.inspectPage(mupdf, doc, i))) scans.push(i);
        if (blanks) {
          const { blank, clean } = judgePage(mupdf, doc, i, findImages);
          if (blank) found.push({ pageIndex: i, clean, dataUrl: drawPicture(mupdf, doc, i, thumbMaxEdge) });
        }
      } catch (err) {
        core.confirmRead(doc); // file yang tidak terbaca lagi bukan halaman yang rusak, dan halaman berikutnya akan gagal juga
        reportPage(err); // halaman rusak tidak pernah dianggap kosong
      }
      if (blanks || i % 25 === 24) {
        onProgress?.({ current: i + 1, total: pageCount, stage: 'inspect', message: `Memeriksa halaman ${i + 1} dari ${pageCount}` });
        await breathe();
      }
    }
    core.confirmRead(doc); // halaman yang gambarnya tidak terbaca tampak kosong, dan yang kosong akan ditawarkan untuk dihapus
    return { ok: true, pageCount, scans, blanks: blanks ? found : null };
  } catch (err) {
    return core.failure(core.readTrouble(doc) || err, 'Gagal memeriksa halaman dokumen.');
  } finally {
    destroyQuietly(doc);
  }
}

/** @returns {{ ok, points: number[][]|null }}  keempat sudut dari kiri atas searah jarum jam, 0..1; null bila kertasnya tidak jelas terpisah dari sekelilingnya */
async function findPaperCorners({ filePath, password = '', pageIndex = 0 } = {}) {
  let doc = null;
  let page = null;
  let pixmap = null;
  try {
    const mupdf = await core.getMuPDF();
    doc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
    const reason = whyNotBent(mupdf, doc, pageIndex);
    core.confirmRead(doc);
    if (reason) return { ok: false, code: 'NOT_A_PHOTO', error: LEFT_NOTES[reason](String(pageIndex + 1)) };
    page = doc.loadPage(pageIndex);
    const [x0, y0, x1, y1] = page.getBounds();
    const scale = 900 / Math.max(x1 - x0, y1 - y0);
    pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, false);
    core.confirmRead(doc);
    return { ok: true, points: corners.findOutline({ data: Buffer.from(pixmap.getPixels()), width: pixmap.getWidth(), height: pixmap.getHeight(), n: 3 }) };
  } catch (err) {
    return core.failure(core.readTrouble(doc) || err, 'Sudut kertasnya tidak bisa dicari.');
  } finally {
    destroyQuietly(pixmap, page, doc);
  }
}

/** Alasan sebuah halaman dibiarkan. Halaman teks dan foto memang sewajarnya begitu, jadi tidak diperingatkan sesudah disimpan. */
const LEFT_NOTES = {
  text: (where) => `Halaman ${where} berisi teks asli, bukan hasil pindai, jadi dibiarkan.`,
  photo: (where) => `Halaman ${where} berupa foto, jadi warnanya tidak diubah.`,
  special: (where) => `Gambar di halaman ${where} tersusun dari beberapa lapisan atau memakai warna cetak, jadi warnanya tidak diubah.`,
  large: (where) => `Gambar di halaman ${where} terlalu besar untuk dibersihkan, jadi warnanya tidak diubah.`,
  broken: (where) => `Halaman ${where} rusak atau tidak bisa dibaca, jadi dibiarkan.`,
  dense: (where) => `Tepi gelap di halaman ${where} dibiarkan, karena menghapusnya membuat file hitam-putih ini lebih besar.`,
  layered: (where) => `Halaman ${where} sudah berisi teks hasil OCR, tautan, atau komentar, jadi sudutnya tidak diubah. Atur sudutnya sebelum teksnya dikenali.`,
  tight: (where) => `Halaman ${where} tetap miring, karena isi di pojoknya akan terpotong bila diluruskan.`,
  printed: (where) => `Halaman ${where} tetap miring, karena nomor, kode, atau tulisan yang ditambahkan di atasnya akan ikut miring. Hapus dulu tambahan itu, atau rapikan dari hasil scan aslinya.`,
  shared: (where) => `Gambar di halaman ${where} dipakai juga oleh halaman lain yang tidak dipilih, jadi tidak diubah.`,
};

/** Rapikan satu halaman di dokumen yang terbuka. `images`: gambar yang sudah dikerjakan, karena bisa dipakai beberapa halaman. */
async function tidyPage(mupdf, doc, index, options, { findImages, images, outside, bent }) {
  const result = { flattened: false, cleaned: false, straightened: false, trimmed: false, left: null };
  if (bent.has(index)) {
    const refused = await flattenPage(mupdf, doc, index, bent.get(index), findImages);
    if (refused) return { ...result, left: refused };
    result.flattened = true;
  }
  const info = ocr.inspectPage(mupdf, doc, index);
  if (!isScanPage(info)) return { ...result, left: info.kind === 'blank' ? 'empty' : 'text' };
  const sheet = findSheet(mupdf, doc, index, findImages);
  let sides = null;
  if (options.whiten || options.edges) {
    if (!sheet) result.left = 'special';
    else if (sheet.pieces.some(({ info: { num } }) => outside().has(num))) result.left = 'shared';
    else {
      const key = sheet.pieces.map((p) => p.info.num).join();
      if (!images.has(key)) images.set(key, await cleanSheet(mupdf, doc, sheet, { ...options, flattened: result.flattened }));
      const done = images.get(key);
      Object.assign(result, { cleaned: done.changed, left: done.left });
      ({ sides } = done);
    }
  }
  let turn = null;
  let tilted = null; // alasan halaman yang miring tidak diluruskan
  if (options.straighten && result.left !== 'photo') {
    const page = doc.loadPage(index);
    try {
      turn = findTurn(mupdf, page);
    } finally {
      destroyQuietly(page);
    }
    if (turn) tilted = info.visible ? 'printed' : turn.tight ? 'tight' : null;
    if (tilted) turn = null;
    if (turn) turnPage(mupdf, doc, index, turn);
    result.straightened = Boolean(turn);
  }
  if (options.trim && sides) result.trimmed = trimPage(mupdf, doc, index, sides, turn);
  // Warna yang tidak bisa diubah tetap dijelaskan walau halamannya diluruskan; "dibiarkan" hanya untuk yang benar-benar dibiarkan.
  if ((result.flattened || result.straightened || result.trimmed) && ['photo', 'broken'].includes(result.left)) result.left = null;
  if (tilted) result.left ||= tilted;
  return result;
}

function readOptions({ whiten = 'normal', straighten = true, edges = true, trim = false }) {
  if (whiten && !Object.hasOwn(pixels.STRENGTHS, whiten)) throw new Error('Kekuatan pemutihan tidak dikenal. Pilih ringan, sedang, atau kuat.');
  return { whiten: whiten || null, straighten: Boolean(straighten), edges: Boolean(edges), trim: Boolean(edges && trim) };
}

function readCorners(list, pageCount) {
  const bent = new Map();
  for (const { pageIndex, points } of Array.isArray(list) ? list : []) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) continue;
    if (!corners.isUsable(points)) throw new Error(`Sudut kertas di halaman ${pageIndex + 1} saling bersilangan atau terlalu rapat. Atur lagi keempat titiknya.`);
    bent.set(pageIndex, points);
  }
  return bent;
}

const EXPECTED = new Set(['text', 'photo']);
const uniqueWarnings = (list) => [...new Set(list)];

/**
 * @param {object} payload
 *   whiten: 'light' | 'normal' | 'strong' | null; straighten; edges: hapus tepi gelap; trim: potong halaman sampai tepi kertasnya
 *   corners: [{ pageIndex, points }] sudut kertas di halaman yang difoto dari samping, seperti dari findPaperCorners;
 *     halamannya ikut dirapikan walau tidak ada di pageRange
 *   dropPages: halaman (indeks) yang dihapus, sudah disetujui pengguna; dropBlank: hapus semua yang kosong di antara halaman terpilih
 *   previewOnly: tidak ada file yang ditulis; halaman `previewPageIndex` diolah persis seperti saat disimpan, lalu digambar.
 *     Hasilnya `touched` (ada yang berubah), ukuran halamannya, dan `previewDataUrl`
 * @returns  selain kolom baku: originalSize, pageCount, dan indeks halaman di `flattened`, `cleaned`, `straightened`, `trimmed`, `removed`, `left`
 */
async function tidyScan(
  {
    filePath,
    password = '',
    pageRange = '',
    corners: chosenCorners = [],
    dropPages = [],
    dropBlank = false,
    outputPath = null,
    previewOnly = false,
    previewPageIndex = 0,
    previewMaxEdge = 900,
    ...choices
  } = {},
  onProgress = null
) {
  let doc = null;
  let workDir = null;
  try {
    const options = readOptions(choices);
    const mupdf = await core.getMuPDF();
    doc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: previewOnly }); // yang disimpan boleh menimpa file ini
    const originalSize = fs.statSync(filePath).size;
    const pageCount = doc.countPages();
    if (!pageCount) throw core.noPages();
    const bent = readCorners(chosenCorners, pageCount);
    const wanted = [...new Set([...core.parsePageRange(pageRange, pageCount), ...bent.keys()])].sort((a, b) => a - b);
    const findImages = pictures.createImageFinder();
    let others = null;
    const tools = {
      findImages,
      images: new Map(),
      bent,
      /** Gambar di halaman yang tidak dipilih. Baru dicari bila ada halaman yang memang akan diubah. */
      outside() {
        if (others) return others;
        others = new Set();
        const chosen = new Set(wanted);
        if (chosen.size < pageCount) for (let i = 0; i < pageCount; i++) if (!chosen.has(i)) findImages(doc.findPage(i)).forEach((num) => others.add(num));
        return others;
      },
    };

    if (previewOnly) {
      const shown = clamp(Math.trunc(finiteOr(previewPageIndex, 0)), 0, pageCount - 1);
      const done = wanted.includes(shown) ? await tidyPage(mupdf, doc, shown, options, tools) : null;
      const touched = Boolean(done && (done.flattened || done.cleaned || done.straightened || done.trimmed));
      const [x0, y0, x1, y1] = pageBox(doc, shown);
      const note = !done ? `Halaman ${shown + 1} tidak termasuk yang dipilih, jadi dibiarkan.` : LEFT_NOTES[done.left]?.(String(shown + 1)) || (touched ? '' : `Halaman ${shown + 1} sudah rapi, tidak ada yang diubah.`);
      const previewDataUrl = drawPicture(mupdf, doc, shown, previewMaxEdge);
      core.confirmRead(doc);
      return {
        ok: true,
        pageCount,
        previewPageIndex: shown,
        touched,
        width: x1 - x0,
        height: y1 - y0,
        previewDataUrl,
        ...(note ? { warnings: [note] } : {}),
      };
    }

    const gone = new Set((Array.isArray(dropPages) ? dropPages : []).filter((i) => Number.isInteger(i) && i >= 0 && i < pageCount));
    const lists = { flattened: [], cleaned: [], straightened: [], trimmed: [] };
    const left = {};
    const working = options.whiten || options.straighten || options.edges || bent.size > 0;
    const seen = new Set(); // halaman yang sama bisa muncul dua kali di pohon halaman
    for (const [step, index] of wanted.entries()) {
      onProgress?.({ current: step, total: wanted.length + 1, stage: 'tidy', message: `Merapikan halaman ${index + 1} (${step + 1} dari ${wanted.length})` });
      await breathe();
      try {
        if (dropBlank && !gone.has(index) && judgePage(mupdf, doc, index, findImages).blank) gone.add(index);
        const id = doc.findPage(index).asIndirect();
        if (gone.has(index) || !working || (id && seen.has(id))) continue;
        seen.add(id);
        const done = await tidyPage(mupdf, doc, index, options, tools);
        for (const key of Object.keys(lists)) if (done[key]) lists[key].push(index);
        if (done.left) (left[done.left] ||= []).push(index);
      } catch (err) {
        reportPage(err);
        (left.broken ||= []).push(index);
      }
    }

    const reasons = Object.entries(left).filter(([key]) => LEFT_NOTES[key]).map(([key, list]) => [key, LEFT_NOTES[key](describePages(list))]);
    const warnings = reasons.filter(([key]) => !EXPECTED.has(key)).map(([, note]) => note);
    if (gone.size === pageCount) {
      if (!dropBlank) throw Object.assign(new Error('Semua halaman ditandai untuk dihapus. Sisakan paling sedikit satu halaman.'), { code: 'NO_PAGES_LEFT' });
      warnings.push('Semua halaman tampak kosong, jadi tidak ada yang dihapus.');
      gone.clear();
    }
    const changed = Object.values(lists).some((list) => list.length);
    if (!changed && !gone.size) {
      const all = [...reasons.map(([, note]) => note), ...warnings.filter((w) => !reasons.some(([, note]) => note === w))];
      const everything = options.whiten && options.straighten && options.edges;
      const reason = all.length ? all.join(' ') : everything ? 'Kertasnya sudah putih, halamannya lurus, dan tidak ada tepi gelap.' : 'Dengan pilihan ini tidak ada halaman yang berubah.';
      return { ok: false, code: 'NOTHING_TO_TIDY', error: `Tidak ada yang perlu dirapikan. ${reason}`, warnings };
    }

    onProgress?.({ current: wanted.length, total: wanted.length + 1, stage: 'save', message: 'Menyimpan dokumen' });
    await breathe();
    const fallbackPath = core.siblingPath(filePath, '_rapi', '.pdf');
    let saved = null;
    if (changed) {
      if (gone.size) workDir = core.makeWorkDir('rapi');
      saved = core.savePdfDocument(doc, { outputPath: workDir ? path.join(workDir, 'rapi.pdf') : outputPath, fallbackPath, allowIncremental: false });
      warnings.push(...(saved.warnings || []));
    }
    destroyQuietly(doc);
    doc = null;
    if (gone.size) {
      const operations = Array.from({ length: pageCount }, (_, i) => i).filter((i) => !gone.has(i)).map((sourceIndex) => ({ sourceIndex }));
      saved = await pages.organizePages({ filePath: workDir ? saved.outputPath : filePath, password, operations, outputPath: outputPath || core.buildUniquePath(fallbackPath) });
      if (!saved.ok) return saved;
      // Penghapusan halaman menjelaskan sendiri apa yang terjadi pada tanda tangan digitalnya.
      const own = saved.warnings || [];
      if (own.some((w) => w.includes('Tanda tangan digital'))) warnings.splice(0, warnings.length, ...warnings.filter((w) => w !== core.SIGNED_BROKEN_WARNING));
      warnings.push(...own);
    }
    onProgress?.({ current: wanted.length + 1, total: wanted.length + 1, stage: 'save', message: 'Selesai' });
    return {
      ok: true,
      outputPath: saved.outputPath,
      outputFileName: saved.outputFileName,
      outputSize: saved.outputSize,
      originalSize,
      pageCount: pageCount - gone.size,
      ...lists,
      removed: [...gone].sort((a, b) => a - b),
      left,
      warnings: uniqueWarnings(warnings),
    };
  } catch (err) {
    return core.failure(core.readTrouble(doc) || err, previewOnly ? 'Pratinjau gagal dibuat.' : 'Hasil scan gagal dirapikan.');
  } finally {
    destroyQuietly(doc);
    if (workDir) core.removeWorkDir(workDir);
  }
}

/** Kalimat singkat tentang apa yang dikerjakan, dipakai proses massal dan "Buat PDF". */
function describeTidy({ flattened = [], cleaned = [], straightened = [], removed = [], originalSize, outputSize }) {
  const parts = [];
  if (flattened.length) parts.push(`${flattened.length} halaman ditegakkan dari sudutnya`);
  if (cleaned.length) parts.push(`${cleaned.length} halaman dibersihkan`);
  if (straightened.length) parts.push(`${straightened.length} ${cleaned.length ? '' : 'halaman '}diluruskan`);
  if (originalSize && outputSize) parts.push(`${sizeText(originalSize)} menjadi ${sizeText(outputSize)}`);
  if (removed.length) parts.push(`halaman kosong dihapus: ${describePages(removed)}`); // paling akhir, supaya "2, 4, 1 MB" tidak terbaca sebagai nomor halaman
  return parts.join(', ');
}

module.exports = { inspectScan, findPaperCorners, tidyScan, describeTidy };
