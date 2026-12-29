// ============================================================================
// PRODUKSI CETAK & ARSIP: preflight, konversi warna, PDF/A, huruf tertanam, tanda cetak.
//
// Tiga bagian bersama dipakai semua fungsi di sini:
//   - readOperations(): pembaca content stream. Konversi warna hanya mengganti operator warnanya,
//     sehingga teks dan vektor tetap teks dan vektor.
//   - inspectContents(): menelusuri semua yang benar-benar digambar (halaman, form, pola, Type3, komentar)
//     untuk preflight dan pemeriksa PDF/A.
//   - traceFont(): menanyakan ke MuPDF bentuk huruf dan lebar yang sungguh dipakai sebuah font.
// ============================================================================
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const core = require('./pdf-core');
const fontCatalog = require('./font-catalog');

const { destroyQuietly, num } = core;

class ProductionError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

const breathe = () => new Promise(setImmediate);
const has = (o) => Boolean(o) && !o.isNull();
const nameOf = (o) => (has(o) && o.isName() ? o.asName() : '');
const numberOf = (o, fallback = 0) => (has(o) && o.isNumber() ? o.asNumber() : fallback);
const textOf = (o) => (has(o) && o.isString() ? o.asString() : '');
const isTrue = (o) => has(o) && o.isBoolean() && o.asBoolean();
const listOf = (o) => (has(o) && o.isArray() ? Array.from({ length: o.length }, (_, i) => o.get(i)) : []);
const numbersOf = (o) => listOf(o).map((v) => numberOf(v));
/** get() yang aman untuk objek kosong; PDFObject.Null.get() melempar galat. */
const getFrom = (obj, ...keys) => (has(obj) ? obj.get(...keys) : null);
const round3 = (v) => Math.round(v * 1000) / 1000;

function entriesOf(dict) {
  const out = [];
  if (has(dict) && dict.isDictionary()) dict.forEach((v, k) => out.push([String(k), v]));
  return out;
}

function streamBytes(ref) {
  const buf = ref.readStream();
  try {
    return Buffer.from(buf.asUint8Array());
  } finally {
    destroyQuietly(buf);
  }
}

function rawStreamBytes(ref) {
  const buf = ref.readRawStream();
  try {
    return Buffer.from(buf.asUint8Array());
  } finally {
    destroyQuietly(buf);
  }
}

const filtersOf = (ref) => {
  const f = ref.get('Filter');
  return nameOf(f) ? [nameOf(f)] : listOf(f).map(nameOf);
};

/** Pesan kesalahan yang boleh dilihat pengguna; pesan teknis MuPDF/Node diganti kalimat `fallback`. */
function fail(err, fallback) {
  const known = err instanceof ProductionError || err instanceof core.PdfOpenError;
  const message = String(err?.message || '');
  const indonesian = !err?.code && /\b(halaman|file|dokumen|penyimpanan)\b/i.test(message) && !/\b(cannot|failed|error|undefined|not|no|the|is|of|invalid)\b/i.test(message);
  if (known || indonesian) return core.failure(err, fallback);
  core.reportError('pdf-production-engine', err);
  if (core.isOutOfMemory(err) || /memory|out of bounds|unreachable/i.test(message)) return { ok: false, error: `${fallback} Memori tidak cukup untuk dokumen ini.`, code: 'OUT_OF_MEMORY' };
  if (/^E[A-Z]+$/.test(err?.code || '')) return { ok: false, error: `${fallback} Lokasi penyimpanan tidak bisa dibuka; pilih folder lain.`, code: err.code };
  return { ok: false, error: `${fallback} Struktur dokumen mungkin rusak; coba simpan ulang dulu lewat Kompres PDF.`, code: 'ENGINE_ERROR' };
}

function createNotes() {
  const list = [];
  return { list, add: (text) => void (list.includes(text) || list.push(text)) };
}

const sortedPages = (pages) => [...pages].sort((a, b) => a - b);

function previewIndex(payload, pageCount) {
  return core.clamp(Math.trunc(core.finiteOr(payload.previewPageIndex, 0)), 0, pageCount - 1);
}

function renderPageDataUrl(mupdf, pdfDoc, pageIndex, maxEdge = 1200) {
  const page = pdfDoc.loadPage(pageIndex);
  let pix = null;
  try {
    const b = page.getBounds();
    const scale = core.clamp(core.finiteOr(maxEdge, 1200), 64, 4000) / Math.max(1, b[2] - b[0], b[3] - b[1]);
    pix = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
    return `data:image/png;base64,${Buffer.from(pix.asPNG()).toString('base64')}`;
  } finally {
    destroyQuietly(pix, page);
  }
}

function requirePages(pdfDoc) {
  const pageCount = pdfDoc.countPages();
  if (pageCount < 1) throw new ProductionError('Dokumen ini tidak punya halaman.', 'EMPTY_DOCUMENT');
  return pageCount;
}

// ============================================================================
// 1. PEMBACA CONTENT STREAM
// ============================================================================
const SPACE = new Uint8Array(256);
const DELIM = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) SPACE[c] = 1;
for (const c of Buffer.from('()<>[]{}/%', 'latin1')) DELIM[c] = 1;
const hexValue = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

function readString(buf, start) {
  const out = [];
  let pos = start + 1;
  let depth = 1;
  while (pos < buf.length) {
    const c = buf[pos++];
    if (c === 0x5c) {
      const e = buf[pos++];
      const simple = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12 }[e];
      if (simple) out.push(simple);
      else if (e >= 48 && e <= 55) {
        let v = e - 48;
        for (let i = 0; i < 2 && buf[pos] >= 48 && buf[pos] <= 55; i++) v = v * 8 + buf[pos++] - 48;
        out.push(v & 255);
      } else if (e === 13) {
        if (buf[pos] === 10) pos++;
      } else if (e !== 10 && e !== undefined) out.push(e);
      continue;
    }
    if (c === 0x28) depth++;
    else if (c === 0x29 && --depth === 0) break;
    out.push(c);
  }
  return { t: 'str', v: Buffer.from(out), start, end: pos };
}

/** Satu nilai atau kata. t: eof | num | name | str | arr | dict | word | close */
function readValue(buf, pos) {
  const end = buf.length;
  for (;;) {
    while (pos < end && SPACE[buf[pos]]) pos++;
    if (pos >= end) return { t: 'eof', start: end, end };
    if (buf[pos] !== 0x25) break;
    while (pos < end && buf[pos] !== 10 && buf[pos] !== 13) pos++;
  }
  const start = pos;
  const c = buf[pos];
  if (c === 0x2f) {
    let v = '';
    pos++;
    while (pos < end && !SPACE[buf[pos]] && !DELIM[buf[pos]]) {
      if (buf[pos] === 0x23 && hexValue(buf[pos + 1]) >= 0 && hexValue(buf[pos + 2]) >= 0) {
        v += String.fromCharCode(hexValue(buf[pos + 1]) * 16 + hexValue(buf[pos + 2]));
        pos += 3;
      } else v += String.fromCharCode(buf[pos++]);
    }
    return { t: 'name', v: Buffer.from(v, 'latin1').toString('utf8').includes('\ufffd') ? v : Buffer.from(v, 'latin1').toString('utf8'), start, end: pos };
  }
  if (c === 0x28) return readString(buf, start);
  if (c === 0x3c && buf[pos + 1] !== 0x3c) {
    const digits = [];
    for (pos++; pos < end && buf[pos] !== 0x3e; pos++) if (hexValue(buf[pos]) >= 0) digits.push(hexValue(buf[pos]));
    if (digits.length % 2) digits.push(0);
    const v = Buffer.alloc(digits.length / 2);
    for (let i = 0; i < v.length; i++) v[i] = digits[i * 2] * 16 + digits[i * 2 + 1];
    return { t: 'str', v, start, end: Math.min(end, pos + 1) };
  }
  if (c === 0x5b || c === 0x3c) {
    const isDict = c === 0x3c;
    const items = [];
    pos += isDict ? 2 : 1;
    for (;;) {
      const item = readValue(buf, pos);
      pos = item.end;
      if (item.t === 'eof' || item.t === 'close') break;
      items.push(item);
    }
    if (!isDict) return { t: 'arr', v: items, start, end: pos };
    const map = new Map();
    for (let i = 0; i + 1 < items.length; i += 2) if (items[i].t === 'name') map.set(items[i].v, items[i + 1]);
    return { t: 'dict', v: map, start, end: pos };
  }
  if (c === 0x3e || c === 0x5d) return { t: 'close', start, end: pos + (c === 0x3e && buf[pos + 1] === 0x3e ? 2 : 1) };
  if (DELIM[c]) return { t: 'word', v: String.fromCharCode(c), start, end: pos + 1 };
  while (pos < end && !SPACE[buf[pos]] && !DELIM[buf[pos]]) pos++;
  const text = buf.latin1Slice(start, pos);
  if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
    const v = Number(text);
    const lenient = Number.isFinite(v) ? v : parseFloat(text.replace(/^([+-])[+-]+/, '$1'));
    return { t: 'num', v: Number.isFinite(lenient) ? lenient : 0, start, end: pos };
  }
  return { t: 'word', v: text, start, end: pos };
}

const INLINE_KEYS = { BPC: 'BitsPerComponent', CS: 'ColorSpace', D: 'Decode', DP: 'DecodeParms', F: 'Filter', H: 'Height', IM: 'ImageMask', I: 'Interpolate', W: 'Width', L: 'Length' };
const INLINE_FILTERS = { AHx: 'ASCIIHexDecode', A85: 'ASCII85Decode', LZW: 'LZWDecode', Fl: 'FlateDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode' };
const INLINE_SPACES = { G: 'DeviceGray', RGB: 'DeviceRGB', CMYK: 'DeviceCMYK', I: 'Indexed' };

/** Akhir data gambar sebaris: "EI" yang berdiri sendiri dan diikuti teks operator, bukan byte biner yang kebetulan sama. */
function findInlineEnd(buf, from) {
  for (let i = from; i < buf.length - 1; i++) {
    if (buf[i] !== 0x45 || buf[i + 1] !== 0x49) continue;
    if (i > from && !SPACE[buf[i - 1]]) continue;
    if (i + 2 < buf.length && !SPACE[buf[i + 2]]) continue;
    let plain = true;
    for (let j = i + 2; j < Math.min(buf.length, i + 22); j++) if ((buf[j] < 32 && !SPACE[buf[j]]) || buf[j] > 126) plain = false;
    if (plain) return i;
  }
  return buf.length;
}

function readInlineImage(buf, start, pos) {
  const dict = new Map();
  for (;;) {
    const key = readValue(buf, pos);
    if (key.t === 'eof') return { op: 'BI', args: [], dict, data: Buffer.alloc(0), start, end: buf.length };
    if (key.t === 'word' && key.v === 'ID') {
      pos = key.end + 1;
      break;
    }
    const value = readValue(buf, key.end);
    dict.set(INLINE_KEYS[key.v] || key.v, value);
    pos = value.end;
  }
  let dataEnd = -1;
  const val = (k) => dict.get(k)?.v;
  if (!dict.has('Filter')) {
    const space = INLINE_SPACES[val('ColorSpace')] || val('ColorSpace');
    const n = val('ImageMask') === 'true' || space === 'DeviceGray' || Array.isArray(space) ? 1 : { DeviceRGB: 3, DeviceCMYK: 4 }[space];
    const bpc = val('ImageMask') === 'true' ? 1 : val('BitsPerComponent') || 8;
    if (n) dataEnd = pos + Math.ceil((val('Width') * n * bpc) / 8) * val('Height');
    if (!(dataEnd > pos) || !/^\s*EI(\s|$)/.test(buf.latin1Slice(dataEnd, dataEnd + 6))) dataEnd = -1;
  }
  const marker = findInlineEnd(buf, dataEnd < 0 ? pos : dataEnd);
  if (dataEnd < 0) dataEnd = marker > pos && SPACE[buf[marker - 1]] ? marker - 1 : marker;
  return { op: 'BI', args: [], dict, data: buf.subarray(pos, dataEnd), start, end: Math.min(buf.length, marker + 2) };
}

/** Panggil `visit({ op, args, start, end })` untuk tiap operator; gambar sebaris datang sebagai op "BI" dengan `dict` dan `data`. */
function readOperations(buf, visit) {
  let args = [];
  let pos = 0;
  for (;;) {
    const tok = readValue(buf, pos);
    if (tok.t === 'eof') break;
    pos = tok.end;
    if (tok.t === 'close') continue;
    if (tok.t !== 'word' || tok.v === 'true' || tok.v === 'false' || tok.v === 'null') {
      args.push(tok);
      continue;
    }
    if (tok.v === 'BI') {
      const image = readInlineImage(buf, tok.start, pos);
      pos = image.end;
      visit(image);
    } else {
      visit({ op: tok.v, args, start: args.length ? args[0].start : tok.start, end: tok.end });
    }
    args = [];
  }
}

const KNOWN_OPERATORS = new Set(
  ('b B b* B* BDC BI BMC BT BX c cm CS cs d d0 d1 Do DP EI EMC ET EX f F f* G g gs h i ID j J K k l m M MP n q Q re RG rg ri s S SC sc SCN scn sh ' +
    "T* Tc Td TD Tf Tj TJ TL Tm Tr Ts Tw Tz v w W W* y ' \"").split(' ')
);

/** Isi halaman sebagai satu stream. Bagian-bagiannya dipisah baris baru, persis cara pembaca PDF menyambungnya. */
function pageContentBytes(pageObj) {
  const contents = pageObj.get('Contents');
  if (!has(contents)) return Buffer.alloc(0);
  if (!contents.isArray()) return contents.isStream() ? streamBytes(contents) : Buffer.alloc(0);
  return Buffer.concat(listOf(contents).filter((c) => c.isStream()).flatMap((c) => [streamBytes(c), Buffer.from('\n')]));
}

const refKey = (o) => (o.isIndirect() ? o.asIndirect() : 0);

/** Salinan dangkal sebuah kamus; nilai yang berupa rujukan tetap rujukan yang sama. */
function copyDict(pdfDoc, dict, skip = []) {
  const out = pdfDoc.newDictionary();
  for (const [k, v] of entriesOf(dict)) if (!skip.includes(k)) out.put(k, v);
  return out;
}

// ============================================================================
// 2. RUANG WARNA
// ============================================================================
const DEVICE = { DeviceGray: { family: 'gray', n: 1 }, DeviceRGB: { family: 'rgb', n: 3 }, DeviceCMYK: { family: 'cmyk', n: 4 } };
const COLOR_ALIASES = { ...INLINE_SPACES, CalCMYK: 'DeviceCMYK' };

/**
 * Baca ruang warna (nama atau larik) menjadi { kind, family, n, obj, base, names, label }.
 * `family` = keluarga warna akhirnya setelah Indexed/Separation ditelusuri: gray | rgb | cmyk | lab | pattern.
 */
function readSpace(obj, spaces = null, depth = 0) {
  if (!has(obj) || depth > 6) return null;
  let name = nameOf(obj);
  if (name) {
    name = COLOR_ALIASES[name] || name;
    if (DEVICE[name]) return { kind: name, ...DEVICE[name], obj, label: name };
    if (name === 'Pattern') return { kind: 'Pattern', family: 'pattern', n: 0, obj, base: null, label: 'Pattern' };
    const found = spaces?.get(name);
    return has(found) ? readSpace(found, null, depth + 1) : null;
  }
  if (!obj.isArray() || obj.length < 1) return null;
  const kind = COLOR_ALIASES[nameOf(obj.get(0))] || nameOf(obj.get(0));
  if (DEVICE[kind]) return { kind, ...DEVICE[kind], obj: obj.get(0), label: kind };
  if (kind === 'CalGray') return { kind, family: 'gray', n: 1, obj, label: 'CalGray' };
  if (kind === 'CalRGB') return { kind, family: 'rgb', n: 3, obj, label: 'CalRGB' };
  if (kind === 'Lab') return { kind, family: 'lab', n: 3, obj, label: 'Lab' };
  if (kind === 'ICCBased') {
    const n = numberOf(getFrom(obj.get(1), 'N'), 3);
    const alternate = readSpace(getFrom(obj.get(1), 'Alternate'), null, depth + 1);
    const family = alternate?.family === 'lab' ? 'lab' : { 1: 'gray', 3: 'rgb', 4: 'cmyk' }[n] || 'rgb';
    return { kind, family, n, obj, label: `ICCBased (${{ gray: 'Gray', rgb: 'RGB', cmyk: 'CMYK', lab: 'Lab' }[family]})` };
  }
  const base = readSpace(obj.get(kind === 'Indexed' || kind === 'Pattern' ? 1 : 2), spaces, depth + 1);
  if (kind === 'Pattern') return { kind, family: 'pattern', n: base?.n || 0, obj, base, label: 'Pattern' };
  if (!base) return null;
  if (kind === 'Indexed') return { kind, family: base.family, n: 1, obj, base, label: base.label };
  if (kind === 'Separation') {
    const spot = nameOf(obj.get(1));
    return { kind, family: base.family, n: 1, obj, base, names: [spot], label: `Separation (${spot})` };
  }
  if (kind === 'DeviceN') {
    const names = listOf(obj.get(1)).map(nameOf);
    return { kind, family: base.family, n: names.length, obj, base, names, label: `DeviceN (${names.join(', ')})` };
  }
  return null;
}

const isSpot = (space) => space.kind === 'Separation' || space.kind === 'DeviceN';

/** Tinta DeviceN yang tidak dijelaskan di kamus Colorants; PDF/A-2 mewajibkan keterangannya. */
function undescribedInks(space) {
  if (space.kind !== 'DeviceN') return [];
  const colorants = getFrom(space.obj.get(4), 'Colorants');
  return space.names.filter((n) => !['Cyan', 'Magenta', 'Yellow', 'Black', 'None'].includes(n) && !has(getFrom(colorants, n)));
}

/** Ruang warna dari operan gambar sebaris: nama singkat, nama resource, atau larik Indexed langsung. */
function inlineSpace(pdfDoc, token, spaces) {
  const toObject = (tok) => {
    if (tok.t === 'name') return pdfDoc.newName(COLOR_ALIASES[tok.v] || tok.v);
    if (tok.t === 'num') return pdfDoc.newInteger(tok.v);
    if (tok.t === 'str') return pdfDoc.newByteString(tok.v);
    const arr = pdfDoc.newArray();
    tok.v.forEach((t) => {
      const found = t.t === 'name' ? spaces?.get(t.v) : null;
      arr.push(has(found) ? found : toObject(t));
    });
    return arr;
  };
  return token && (token.t === 'name' || token.t === 'arr') ? readSpace(toObject(token), spaces) : null;
}

// ============================================================================
// 3. KONVERSI WARNA
// ============================================================================
const TARGETS = {
  grayscale: { family: 'gray', space: 'DeviceGray', n: 1, fill: 'g', stroke: 'G' },
  rgb: { family: 'rgb', space: 'DeviceRGB', n: 3, fill: 'rg', stroke: 'RG' },
  cmyk: { family: 'cmyk', space: 'DeviceCMYK', n: 4, fill: 'k', stroke: 'K' },
};
const COMPONENTS = { gray: 1, rgb: 3, cmyk: 4 };
const INLINE_SPACE_NAMES = { DeviceGray: 'G', DeviceRGB: 'RGB', DeviceCMYK: 'CMYK' };

/** Penilai warna: menggambar dengan ruang warna asli di dokumen bantu, jadi ICC, Lab, dan fungsi tint dihitung MuPDF sendiri. */
function createColorEvaluator(mupdf) {
  const { ColorSpace, Matrix } = mupdf;
  const device = { gray: ColorSpace.DeviceGray, rgb: ColorSpace.DeviceRGB, cmyk: ColorSpace.DeviceCMYK };
  const nativeFamily = (space) => (device[space.family] ? space.family : 'rgb');
  const cache = new Map();

  function render(width, height, kind, build, content, family) {
    const doc = new mupdf.PDFDocument();
    let page = null;
    let pix = null;
    try {
      const entries = doc.newDictionary();
      entries.put('X', build(doc));
      const resources = doc.newDictionary();
      resources.put(kind, entries);
      doc.insertPage(-1, doc.addPage([0, 0, width, height], 0, resources, content));
      page = doc.loadPage(0);
      pix = page.toPixmap(Matrix.identity, device[family], false, false);
      return Buffer.from(pix.getPixels());
    } finally {
      destroyQuietly(pix, page, doc);
    }
  }

  /** Warna perangkat (0..1) ke keluarga lain. Hitam dan abu-abu netral tetap netral: di CMYK hanya memakai tinta K. */
  function convertDevice(from, comps, to) {
    const c = comps.map((v) => core.clamp(Number(v) || 0, 0, 1));
    if (from === to) return c;
    let gray = null;
    if (from === 'gray') [gray] = c;
    else if (from === 'rgb' && Math.max(...c) - Math.min(...c) < 0.004) [gray] = c;
    else if (from === 'cmyk' && c[0] + c[1] + c[2] < 0.004) gray = 1 - c[3];
    if (gray !== null) return { gray: [gray], rgb: [gray, gray, gray], cmyk: [0, 0, 0, 1 - gray] }[to].map(round3);
    const key = `${from}>${to}:${c.map((v) => Math.round(v * 255))}`;
    if (!cache.has(key)) {
      const src = new mupdf.Pixmap(device[from], [0, 0, 1, 1], false);
      let dst = null;
      try {
        src.getPixels().set(c.map((v) => Math.round(v * 255)));
        dst = src.convertToColorSpace(device[to]);
        cache.set(key, Array.from(dst.getPixels().slice(0, COMPONENTS[to]), (v) => round3(v / 255)));
      } finally {
        destroyQuietly(dst, src);
      }
    }
    return cache.get(key);
  }

  function evaluate(space, comps, to) {
    if (DEVICE[space.kind]) return convertDevice(space.family, comps, to);
    const key = `${refKey(space.obj) || space.obj.toString(true, true)}|${comps}>${to}`;
    if (!cache.has(key)) {
      const native = nativeFamily(space);
      const pixel = render(1, 1, 'ColorSpace', (doc) => doc.graftObject(space.obj), `/X cs ${comps.map(num).join(' ')} scn -1 -1 3 3 re f`, native);
      cache.set(key, convertDevice(native, Array.from(pixel.subarray(0, COMPONENTS[native]), (v) => v / 255), to));
    }
    return cache.get(key);
  }

  /** Deretan warna sebuah shading; `build(doc)` mengembalikan kamus shading yang memenuhi kotak width × height. */
  function sampleShading(space, build, width, height, to) {
    const native = nativeFamily(space);
    const n = COMPONENTS[native];
    const pixels = render(width, height, 'Shading', build, '/X sh', native);
    const out = Buffer.alloc(width * height * COMPONENTS[to]);
    for (let i = 0, o = 0; i < width * height; i++) {
      for (const v of convertDevice(native, Array.from(pixels.subarray(i * n, i * n + n), (b) => b / 255), to)) out[o++] = Math.round(v * 255);
    }
    return out;
  }

  return { evaluate, convertDevice, sampleShading, device };
}

/**
 * Pengonversi warna satu dokumen.
 *  - mode 'grayscale' | 'rgb' | 'cmyk'
 *  - deviceCmykOnly: hanya DeviceCMYK dan turunannya yang diubah (dipakai PDF/A ber-OutputIntent sRGB)
 *  - inPlace: objek asli ditimpa; bila false objek disalin, jadi halaman di luar rentang tidak ikut berubah
 */
function createColorConverter({ mupdf, pdfDoc, mode, inPlace = false, deviceCmykOnly = false, notes }) {
  const target = TARGETS[mode];
  const colors = createColorEvaluator(mupdf);
  const done = new Map();
  const stats = { images: 0, colors: 0, spots: new Set() };
  const name = (v) => pdfDoc.newName(v);
  const arrayOf = (items) => {
    const arr = pdfDoc.newArray();
    items.forEach((v) => arr.push(v));
    return arr;
  };

  const needs = (space) => {
    if (!space || space.family === 'pattern') return false;
    const root = space.kind === 'Indexed' ? space.base : space;
    if (deviceCmykOnly) return root.kind === 'DeviceCMYK' || (root.kind === 'DeviceN' && (root.base.kind === 'DeviceCMYK' || undescribedInks(root).length > 0));
    const fits = root.family === 'gray' || root.family === target.family;
    if (!isSpot(root)) return !fits;
    return mode !== 'cmyk' || (root.kind === 'DeviceN' && !fits);
  };

  function sampledFunction(dims, bytes, domain) {
    const fn = pdfDoc.newDictionary();
    fn.put('FunctionType', 0);
    fn.put('Domain', domain);
    fn.put('Range', Array.from({ length: target.n * 2 }, (_, i) => i % 2));
    fn.put('Size', dims);
    fn.put('Encode', dims.flatMap((n) => [-0.5, n - 0.5]));
    fn.put('BitsPerSample', 8);
    return pdfDoc.addStream(bytes, fn);
  }

  /** Fungsi satu masukan (pewarnaan gradasi atau tint) yang keluarannya sudah dalam warna tujuan. */
  function convertFunction(space, fn, [t0, t1]) {
    const build = (doc) => {
      const sh = doc.newDictionary();
      sh.put('ShadingType', 2);
      sh.put('ColorSpace', doc.graftObject(space.obj));
      sh.put('Coords', [0, 0, 256, 0]);
      sh.put('Domain', [t0, t1]);
      if (fn) sh.put('Function', doc.graftObject(fn));
      else {
        const ramp = doc.newDictionary();
        ramp.put('FunctionType', 2);
        ramp.put('Domain', [0, 1]);
        ramp.put('C0', [0]);
        ramp.put('C1', [1]);
        ramp.put('N', 1);
        sh.put('Function', ramp);
      }
      sh.put('Extend', [true, true]);
      return sh;
    };
    return sampledFunction([256], colors.sampleShading(space, build, 256, 1, target.family), [t0, t1]);
  }

  /** Ruang warna yang dipertahankan. Warna spot tetap spot, tetapi warna penggantinya disesuaikan dengan tujuan. */
  function keptSpace(space) {
    if (space.kind === 'Indexed') {
      const base = keptSpace(space.base);
      return base === space.base.obj ? space.obj : arrayOf([name('Indexed'), base, space.obj.get(2), space.obj.get(3)]);
    }
    if (isSpot(space)) space.names.forEach((n) => stats.spots.add(n));
    if (space.kind !== 'Separation') return space.obj;
    const rewrite = deviceCmykOnly ? space.base.kind === 'DeviceCMYK' : space.base.family !== 'gray' && space.base.family !== target.family;
    if (!rewrite) return space.obj;
    const key = `spot:${space.obj.toString(true, true)}`;
    if (!done.has(key)) done.set(key, pdfDoc.addObject(arrayOf([name('Separation'), space.obj.get(1), name(target.space), convertFunction(space, null, [0, 1])])));
    return done.get(key);
  }

  const paint = (comps, stroke) => `${comps.map(num).join(' ')} ${stroke ? target.stroke : target.fill}`;

  /** Simpan isi baru ke objek yang sama, atau ke salinannya. */
  function store(ref, bytes, { set = {}, drop = [], filter = null } = {}) {
    const out = inPlace ? ref : copyDict(pdfDoc, ref, [...drop, 'Filter', 'DecodeParms', 'Length']);
    if (inPlace) [...drop, 'DecodeParms', 'Filter'].forEach((k) => ref.delete(k));
    for (const [k, v] of Object.entries(set)) out.put(k, v);
    if (filter) out.put('Filter', name(filter));
    if (!inPlace) return filter ? pdfDoc.addRawStream(bytes, out) : pdfDoc.addStream(bytes, out);
    if (filter) ref.writeRawStream(bytes);
    else ref.writeStream(bytes);
    return ref;
  }

  /** Ubah beberapa kunci saja; data aliran tetap byte aslinya. */
  function withEntries(ref, set) {
    const out = inPlace ? ref : copyDict(pdfDoc, ref, ['Length']);
    for (const [k, v] of Object.entries(set)) out.put(k, v);
    if (inPlace) return ref;
    return ref.isStream() ? pdfDoc.addRawStream(rawStreamBytes(ref), out) : pdfDoc.addObject(out);
  }

  /** Hasil konversi per objek disimpan, jadi gambar atau form yang dipakai berulang hanya diproses sekali. */
  function once(ref, convert) {
    const key = refKey(ref);
    if (!key) return convert();
    if (!done.has(key)) {
      done.set(key, ref);
      const result = convert();
      done.set(key, result);
      if (refKey(result)) done.set(refKey(result), result);
    }
    return done.get(key);
  }
  const same = (a, b) => a === b || (refKey(a) > 0 && refKey(a) === refKey(b));

  // --- gambar -------------------------------------------------------------
  function convertPalette(space) {
    const lookup = space.obj.get(3);
    const bytes = lookup.isStream() ? streamBytes(lookup) : Buffer.from(lookup.asByteString());
    const { base } = space;
    const count = Math.min(numberOf(space.obj.get(2)) + 1, Math.floor(bytes.length / base.n));
    const labRange = base.kind === 'Lab' ? numbersOf(getFrom(base.obj.get(1), 'Range')) : [];
    const range = base.kind === 'Lab' ? [0, 100, ...(labRange.length === 4 ? labRange : [-100, 100, -100, 100])] : null;
    const out = [];
    for (let i = 0; i < count; i++) {
      const comps = Array.from(bytes.subarray(i * base.n, (i + 1) * base.n), (v, j) => (range ? range[j * 2] + (v / 255) * (range[j * 2 + 1] - range[j * 2]) : v / 255));
      out.push(...colors.evaluate(base, comps, target.family).map((v) => Math.round(v * 255)));
    }
    return arrayOf([name('Indexed'), name(target.space), pdfDoc.newInteger(Math.max(0, count - 1)), pdfDoc.newByteString(out)]);
  }

  /** Pisahkan kanal alfa (hasil mask berbasis warna) dari pikselnya. */
  function splitAlpha(pix) {
    const [width, height, n, stride] = [pix.getWidth(), pix.getHeight(), pix.getNumberOfComponents(), pix.getStride()];
    const src = Buffer.from(pix.getPixels());
    const plain = Buffer.alloc(width * height * (n - 1));
    const mask = Buffer.alloc(width * height);
    for (let y = 0, o = 0, m = 0; y < height; y++) {
      for (let x = 0, i = y * stride; x < width; x++, i += n) {
        const a = src[i + n - 1];
        mask[m++] = a;
        for (let c = 0; c < n - 1; c++) plain[o++] = a ? Math.min(255, Math.round((src[i + c] * 255) / a)) : 0;
      }
    }
    const solid = new mupdf.Pixmap(pix.getColorSpace(), [0, 0, width, height], false);
    solid.getPixels().set(plain);
    return { solid, mask };
  }

  function isNeutral(pix) {
    if (pix.getColorSpace().isGray()) return true;
    if (!pix.getColorSpace().isRGB()) return false;
    const px = Buffer.from(pix.getPixels());
    for (let i = 0; i < px.length; i += 3) if (Math.max(px[i], px[i + 1], px[i + 2]) - Math.min(px[i], px[i + 1], px[i + 2]) > 3) return false;
    return true;
  }

  /** Foto tetap JPEG, gambar lain disimpan tanpa kehilangan mutu. Gambar RGB yang ternyata abu-abu cukup satu kanal. */
  function convertPixels(source, lossy) {
    const owned = [];
    let pix = source;
    const swap = (next) => {
      owned.push(next);
      pix = next;
    };
    try {
      let mask = null;
      if (pix.getAlpha()) {
        const parts = splitAlpha(pix);
        ({ mask } = parts);
        swap(parts.solid);
      }
      const type = pix.getColorSpace();
      if (!type.isGray() && !type.isRGB() && !type.isCMYK()) swap(pix.convertToColorSpace(colors.device.rgb));
      const space = isNeutral(pix) ? TARGETS.grayscale : target;
      const current = pix.getColorSpace();
      if (!{ gray: current.isGray(), rgb: current.isRGB(), cmyk: current.isCMYK() }[space.family]) swap(pix.convertToColorSpace(colors.device[space.family]));
      const [width, height, stride] = [pix.getWidth(), pix.getHeight(), pix.getStride()];
      const row = width * space.n;
      let bytes;
      if (lossy) bytes = Buffer.from(pix.asJPEG(92, false));
      else {
        bytes = Buffer.from(pix.getPixels());
        if (stride !== row) bytes = Buffer.concat(Array.from({ length: height }, (_, y) => bytes.subarray(y * stride, y * stride + row)));
      }
      return { bytes, filter: lossy ? 'DCTDecode' : null, space, mask, width, height };
    } finally {
      destroyQuietly(...owned);
    }
  }

  function grayImage(bytes, width, height) {
    const dict = pdfDoc.newDictionary();
    for (const [k, v] of Object.entries({ Type: name('XObject'), Subtype: name('Image'), Width: width, Height: height, ColorSpace: name('DeviceGray'), BitsPerComponent: 8 })) dict.put(k, v);
    return pdfDoc.addStream(bytes, dict);
  }

  function convertImageObject(ref, spaces) {
    if (isTrue(ref.get('ImageMask'))) return ref;
    const space = readSpace(ref.get('ColorSpace'), spaces);
    if (space && !needs(space)) {
      const kept = keptSpace(space);
      return kept === space.obj ? ref : withEntries(ref, { ColorSpace: kept });
    }
    if (space?.kind === 'Indexed' && !ref.get('Mask').isArray()) {
      stats.images++;
      return withEntries(ref, { ColorSpace: convertPalette(space) });
    }
    let image = null;
    let pixmap = null;
    try {
      image = pdfDoc.loadImage(ref);
      pixmap = image.toPixmap();
      const own = pixmap.getColorSpace();
      if (!space) {
        // JPEG 2000 menyimpan ruang warnanya di dalam data gambar.
        const fits = own?.isGray() || (target.family === 'rgb' && own?.isRGB()) || (target.family === 'cmyk' && own?.isCMYK());
        if (!own || fits || (deviceCmykOnly && !own.isCMYK())) return ref;
      }
      const result = convertPixels(pixmap, /^(DCT|JPX)Decode$/.test(filtersOf(ref).at(-1) || ''));
      const set = { ColorSpace: name(result.space.space), BitsPerComponent: 8 };
      const drop = ['Decode', 'SMaskInData', 'Alternates'];
      const smask = ref.get('SMask');
      if (result.mask) {
        drop.push('Mask');
        if (!has(smask)) set.SMask = grayImage(result.mask, result.width, result.height);
      }
      // MuPDF sudah melepas warna campuran (/Matte) saat membaca piksel, jadi kuncinya tidak berlaku lagi.
      if (has(smask) && has(smask.get('Matte'))) set.SMask = pdfDoc.addRawStream(rawStreamBytes(smask), copyDict(pdfDoc, smask, ['Length', 'Matte']));
      stats.images++;
      return store(ref, result.bytes, { set, drop, filter: result.filter });
    } catch (err) {
      if (core.isOutOfMemory(err) || /memory/i.test(err?.message || '')) throw err;
      notes.add('Ada gambar yang tidak bisa dibaca, jadi warnanya dibiarkan seperti aslinya.');
      return ref;
    } finally {
      destroyQuietly(pixmap, image);
    }
  }
  const convertImage = (ref, spaces) => once(ref, () => convertImageObject(ref, spaces));

  /** Gambar sebaris dikonversi lewat objek gambar sementara, lalu ditulis lagi sebagai heksadesimal (tidak mungkin memuat "EI" palsu). */
  function convertInlineImage(op, spaces) {
    const { dict } = op;
    const space = inlineSpace(pdfDoc, dict.get('ColorSpace'), spaces);
    if (!space || dict.get('ImageMask')?.v === 'true' || !needs(space)) return null;
    const ref = inlineImageObject(pdfDoc, op, space);
    const converted = convertImageObject(ref, spaces);
    const result = readSpace(converted.get('ColorSpace'));
    if (!result || needs(result)) return null;
    const common = `BI /W ${numberOf(converted.get('Width'))} /H ${numberOf(converted.get('Height'))}${dict.get('Interpolate')?.v === 'true' ? ' /I true' : ''}`;
    if (result.kind === 'Indexed') {
      const lookup = Buffer.from(result.obj.get(3).asByteString()).toString('hex');
      const decode = has(converted.get('Decode')) ? ` /D [${numbersOf(converted.get('Decode')).map(num).join(' ')}]` : '';
      return `${common} /BPC ${numberOf(converted.get('BitsPerComponent'), 8)} /CS [/I /${INLINE_SPACE_NAMES[result.base.kind]} ${numberOf(result.obj.get(2))} <${lookup}>]${decode} /F /AHx ID ${streamBytes(converted).toString('hex')}> EI`;
    }
    const jpeg = filtersOf(converted)[0] === 'DCTDecode';
    const data = (jpeg ? rawStreamBytes(converted) : streamBytes(converted)).toString('hex');
    return `${common} /BPC 8 /CS /${INLINE_SPACE_NAMES[result.kind]} /F ${jpeg ? '[/AHx /DCT]' : '/AHx'} ID ${data}> EI`;
  }

  // --- gradasi & pola -----------------------------------------------------
  /** Jaring gradasi menyimpan warna di tiap titik; komponennya ditulis ulang, koordinatnya disalin bit demi bit. */
  function convertMesh(shading, space, type) {
    const src = streamBytes(shading);
    const coordBits = numberOf(shading.get('BitsPerCoordinate'));
    const compBits = numberOf(shading.get('BitsPerComponent'));
    const flagBits = type === 5 ? 0 : numberOf(shading.get('BitsPerFlag'));
    const decode = numbersOf(shading.get('Decode'));
    const out = [];
    let inPos = 0;
    let acc = 0;
    let filled = 0;
    const read = (n) => {
      let v = 0;
      for (let i = 0; i < n; i++, inPos++) v = v * 2 + ((src[inPos >> 3] >> (7 - (inPos & 7))) & 1);
      return v;
    };
    const write = (v, n) => {
      for (let i = n - 1; i >= 0; i--) {
        acc = (acc << 1) | (Math.floor(v / 2 ** i) & 1);
        if (++filled < 8) continue;
        out.push(acc);
        acc = 0;
        filled = 0;
      }
    };
    const color = () => {
      const comps = [];
      for (let c = 0; c < space.n; c++) comps.push(round3(decode[4 + c * 2] + (read(compBits) / (2 ** compBits - 1)) * (decode[5 + c * 2] - decode[4 + c * 2])));
      colors.evaluate(space, comps, target.family).forEach((v) => write(Math.round(v * 255), 8));
    };
    const total = src.length * 8;
    const vertexBits = coordBits * 2 + compBits * space.n;
    while (total - inPos >= flagBits + vertexBits) {
      const flag = flagBits ? read(flagBits) : 0;
      const joined = (flag & 3) !== 0;
      const points = type < 6 ? 1 : (type === 6 ? 12 : 16) - (joined ? 4 : 0);
      const corners = type < 6 ? 1 : joined ? 2 : 4;
      if (total - inPos < points * 2 * coordBits + corners * space.n * compBits) break;
      if (flagBits) write(flag, flagBits);
      for (let i = 0; i < points * 2; i++) write(read(coordBits), coordBits);
      for (let i = 0; i < corners; i++) color();
      inPos = Math.ceil(inPos / 8) * 8;
      if (filled) write(0, 8 - filled);
    }
    return { bytes: Buffer.from(out), set: { BitsPerComponent: 8, Decode: [...decode.slice(0, 4), ...Array.from({ length: target.n * 2 }, (_, i) => i % 2)] } };
  }

  function convertShadingObject(shading, spaces) {
    const space = readSpace(shading.get('ColorSpace'), spaces);
    if (!space) return shading;
    if (!needs(space)) {
      const kept = keptSpace(space);
      return kept === space.obj ? shading : withEntries(shading, { ColorSpace: kept });
    }
    stats.colors++;
    const type = numberOf(shading.get('ShadingType'));
    const fn = shading.get('Function');
    const background = numbersOf(shading.get('Background'));
    const domain = numbersOf(shading.get('Domain'));
    const set = { ColorSpace: name(target.space) };
    if (background.length) set.Background = colors.evaluate(space, background, target.family);
    if (type === 1) {
      const size = 128;
      const box = domain.length === 4 ? domain : [0, 1, 0, 1];
      const [x0, x1, y0, y1] = box;
      const build = (doc) => {
        const sh = doc.newDictionary();
        const [sx, sy] = [size / (x1 - x0), size / (y1 - y0)];
        sh.put('ShadingType', 1);
        sh.put('ColorSpace', doc.graftObject(space.obj));
        sh.put('Domain', box);
        sh.put('Matrix', [sx, 0, 0, -sy, -x0 * sx, y1 * sy]); // baris pertama piksel = y terkecil
        sh.put('Function', doc.graftObject(fn));
        return sh;
      };
      set.Function = sampledFunction([size, size], colors.sampleShading(space, build, size, size, target.family), box);
      return withEntries(shading, set);
    }
    if (has(fn)) {
      const decode = numbersOf(shading.get('Decode'));
      set.Function = convertFunction(space, fn, type >= 4 ? decode.slice(4, 6) : domain.length === 2 ? domain : [0, 1]);
      return withEntries(shading, set);
    }
    const mesh = convertMesh(shading, space, type);
    return store(shading, mesh.bytes, { set: { ...set, ...mesh.set } });
  }
  const convertShading = (shading, spaces) => once(shading, () => convertShadingObject(shading, spaces));

  const convertPattern = (pattern, parentRes) =>
    once(pattern, () => {
      if (numberOf(pattern.get('PatternType')) !== 2) return convertContentObject(pattern, parentRes);
      const shading = pattern.get('Shading');
      const next = convertShading(shading, null);
      return same(next, shading) ? pattern : withEntries(pattern, { Shading: next });
    });

  // --- content stream -----------------------------------------------------
  function spaceMap(resources) {
    return new Map(has(resources) ? entriesOf(resources.get('ColorSpace')) : []);
  }

  /** Ganti operator warna. Byte lain disalin apa adanya. `used` = ruang warna bernama yang masih dirujuk hasilnya. */
  function convertOperators(bytes, resources) {
    const spaces = spaceMap(resources);
    const used = new Map();
    const out = [];
    const stack = [];
    let copied = 0;
    let changed = false;
    let state = { fill: null, stroke: null };
    const replace = (op, text) => {
      out.push(bytes.subarray(copied, op.start), Buffer.from(text, 'latin1'));
      copied = op.end;
      changed = true;
    };
    const setColor = (op, space, comps, stroke) => {
      replace(op, paint(colors.evaluate(space, comps, target.family), stroke));
      stats.colors++;
    };
    readOperations(bytes, (op) => {
      const { args } = op;
      const last = args.at(-1);
      const comps = args.filter((a) => a.t === 'num').map((a) => a.v);
      const stroke = /^(G|RG|K|CS|SC|SCN)$/.test(op.op);
      const side = stroke ? 'stroke' : 'fill';
      const device = { g: 'DeviceGray', rg: 'DeviceRGB', k: 'DeviceCMYK' }[op.op.toLowerCase()];
      if (op.op === 'q') stack.push({ ...state });
      else if (op.op === 'Q') state = stack.pop() || state;
      else if (device) {
        const space = { kind: device, ...DEVICE[device] };
        state[side] = space;
        if (needs(space) && comps.length === space.n) setColor(op, space, comps, stroke);
      } else if (op.op === 'cs' || op.op === 'CS') {
        const label = last?.v;
        const space = readSpace(DEVICE[label] || label === 'Pattern' ? name(label) : spaces.get(label), spaces);
        state[side] = space;
        if (!space) return;
        if (needs(space)) {
          const initial = isSpot(space) ? Array(space.n).fill(1) : space.family === 'cmyk' && space.n === 4 ? [0, 0, 0, 1] : Array(space.n).fill(0);
          setColor(op, space, initial, stroke);
        } else if (space.base && space.kind === 'Pattern' && needs(space.base)) used.set(label, arrayOf([name('Pattern'), name(target.space)]));
        else if (spaces.has(label)) used.set(label, keptSpace(space));
      } else if (/^(sc|scn)$/i.test(op.op)) {
        const uncolored = last?.t === 'name';
        const guessed = uncolored ? null : name({ 3: 'DeviceRGB', 4: 'DeviceCMYK' }[comps.length] || 'DeviceGray');
        const space = state[side] || (guessed && readSpace(guessed));
        if (!space) return;
        if (uncolored) {
          if (space.base && comps.length && needs(space.base)) replace(op, `${colors.evaluate(space.base, comps, target.family).map(num).join(' ')} ${bytes.latin1Slice(last.start, last.end)} ${op.op}`);
        } else if (needs(space) && comps.length >= space.n) setColor(op, space, comps.slice(0, space.n), stroke);
      } else if (op.op === 'BI') {
        const text = convertInlineImage(op, spaces);
        const label = op.dict.get('ColorSpace')?.v;
        if (text) replace(op, text);
        else if (spaces.has(label)) {
          const space = readSpace(spaces.get(label), spaces);
          if (space) used.set(label, keptSpace(space));
        }
      }
    });
    out.push(bytes.subarray(copied));
    return { bytes: changed ? Buffer.concat(out) : bytes, changed, used };
  }

  /** Resources dengan isi yang sudah dikonversi. Kamus asli tidak diubah karena bisa dipakai halaman lain. */
  function convertResources(resources, used) {
    if (!has(resources)) return { resources, changed: false };
    const out = copyDict(pdfDoc, resources);
    let changed = false;
    const part = (key, convert) => {
      const entries = entriesOf(resources.get(key));
      const next = entries.map(([k, v]) => [k, convert(v)]);
      if (next.every(([, v], i) => same(v, entries[i][1]))) return;
      const dict = pdfDoc.newDictionary();
      next.forEach(([k, v]) => dict.put(k, v));
      out.put(key, dict);
      changed = true;
    };
    const spaces = spaceMap(resources);
    part('XObject', (v) => ({ Image: () => convertImage(v, spaces), Form: () => convertForm(v, resources) })[nameOf(v.get('Subtype'))]?.() || v);
    part('Pattern', (v) => convertPattern(v, resources));
    part('Shading', (v) => convertShading(v, spaces));
    part('Font', (v) => (nameOf(v.get('Subtype')) === 'Type3' ? convertType3(v, resources) : v));
    if (deviceCmykOnly) {
      for (const [, gs] of entriesOf(resources.get('ExtGState'))) if (has(gs.get('SMask', 'G'))) gs.get('SMask').put('G', convertForm(gs.get('SMask', 'G'), resources));
    }
    if (spaces.size) {
      const keepDefault = { gray: ['DefaultGray'], rgb: ['DefaultGray', 'DefaultRGB'], cmyk: ['DefaultGray', 'DefaultCMYK'] }[target.family];
      const dict = pdfDoc.newDictionary();
      let untouched = 0;
      for (const [k, v] of spaces) {
        const next = used.get(k) || (keepDefault.includes(k) ? v : null);
        if (next) dict.put(k, next);
        if (next && (same(next, v) || next.toString(true, true) === v.resolve().toString(true, true))) untouched++;
      }
      if (untouched !== spaces.size) {
        out.put('ColorSpace', dict);
        changed = true;
      }
    }
    return { resources: changed ? out : resources, changed };
  }

  /** Grup transparansi dicampur dalam ruang warna tujuan; tanpa ini hasilnya kembali menjadi RGB di alat cetak. */
  function retargetGroup(ref) {
    const group = ref.get('Group');
    const space = has(group) ? readSpace(group.get('CS')) : null;
    if (!space || !needs(space)) return null;
    const out = copyDict(pdfDoc, group);
    out.put('CS', name(target.space));
    return out;
  }

  function convertContentObject(ref, parentRes) {
    if (!ref.isStream()) return ref;
    const resources = has(ref.get('Resources')) ? ref.get('Resources') : parentRes;
    const content = convertOperators(streamBytes(ref), resources);
    const next = convertResources(resources, content.used);
    const group = retargetGroup(ref);
    if (!content.changed && !next.changed && !group) return ref;
    return store(ref, content.bytes, { set: { ...(has(next.resources) ? { Resources: next.resources } : {}), ...(group ? { Group: group } : {}) } });
  }

  function convertForm(ref, parentRes) {
    return once(ref, () => convertContentObject(ref, parentRes));
  }

  function convertType3(font, parentRes) {
    return once(font, () => {
      const resources = has(font.get('Resources')) ? font.get('Resources') : parentRes;
      const procs = pdfDoc.newDictionary();
      const used = new Map();
      let changed = false;
      for (const [k, v] of entriesOf(font.get('CharProcs'))) {
        const content = v.isStream() ? convertOperators(streamBytes(v), resources) : null;
        content?.used.forEach((space, key) => used.set(key, space));
        procs.put(k, content?.changed ? pdfDoc.addStream(content.bytes, {}) : v);
        changed ||= Boolean(content?.changed);
      }
      const next = convertResources(resources, used);
      if (!changed && !next.changed) return font;
      return withEntries(font, { CharProcs: procs, ...(has(next.resources) ? { Resources: next.resources } : {}) });
    });
  }

  // --- halaman & komentar ---------------------------------------------------
  function convertColorArray(dict, key) {
    const c = numbersOf(dict.get(key));
    const kind = { 3: 'DeviceRGB', 4: 'DeviceCMYK' }[c.length];
    if (kind && needs({ kind, ...DEVICE[kind] })) dict.put(key, colors.convertDevice(DEVICE[kind].family, c, target.family));
  }

  function convertDefaultAppearance(dict) {
    const da = dict.get('DA');
    if (!has(da) || !da.isString()) return;
    const content = convertOperators(Buffer.from(da.asByteString()), null);
    if (content.changed) dict.put('DA', pdfDoc.newByteString(content.bytes));
  }

  function convertAnnotation(annot, parentRes) {
    ['C', 'IC'].forEach((key) => convertColorArray(annot, key));
    if (has(annot.get('MK'))) ['BC', 'BG'].forEach((key) => convertColorArray(annot.get('MK'), key));
    convertDefaultAppearance(annot);
    const ap = annot.get('AP');
    if (!has(ap)) return;
    const out = copyDict(pdfDoc, ap);
    for (const [key, value] of entriesOf(ap)) {
      if (value.isStream()) out.put(key, convertForm(value, parentRes));
      else if (value.isDictionary()) {
        const states = pdfDoc.newDictionary();
        entriesOf(value).forEach(([k, v]) => states.put(k, v.isStream() ? convertForm(v, parentRes) : v));
        out.put(key, states);
      }
    }
    annot.put('AP', out);
  }

  function convertPage(pageIndex) {
    const pageObj = pdfDoc.findPage(pageIndex);
    const resources = pageObj.getInheritable('Resources');
    const content = convertOperators(pageContentBytes(pageObj), resources);
    const next = convertResources(resources, content.used);
    if (content.changed) pageObj.put('Contents', pdfDoc.addStream(content.bytes, {}));
    if (next.changed) pageObj.put('Resources', next.resources);
    const group = retargetGroup(pageObj);
    if (group) pageObj.put('Group', group);
    if (has(pageObj.get('Thumb'))) pageObj.put('Thumb', convertImage(pageObj.get('Thumb'), null));
    listOf(pageObj.get('Annots')).forEach((a) => a.isDictionary() && convertAnnotation(a, resources));
  }

  function convertFormDefaults() {
    const form = core.getCatalog(pdfDoc).get('AcroForm');
    if (!has(form)) return;
    convertDefaultAppearance(form);
    const visit = (field, depth) => {
      if (depth > 30 || !field.isDictionary()) return;
      convertDefaultAppearance(field);
      listOf(field.get('Kids')).forEach((kid) => visit(kid, depth + 1));
    };
    listOf(form.get('Fields')).forEach((f) => visit(f, 0));
  }

  return { convertPage, convertFormDefaults, stats };
}

/** Gambar sebaris sebagai objek gambar biasa, supaya bisa dibaca MuPDF. */
function inlineImageObject(pdfDoc, op, space) {
  const { dict } = op;
  const name = (v) => pdfDoc.newName(v);
  const obj = pdfDoc.newDictionary();
  obj.put('Type', name('XObject'));
  obj.put('Subtype', name('Image'));
  for (const key of ['Width', 'Height', 'BitsPerComponent']) if (dict.has(key)) obj.put(key, dict.get(key).v);
  if (space) obj.put('ColorSpace', space.obj);
  const many = (tok) => (tok ? (tok.t === 'arr' ? tok.v : [tok]) : []);
  const filters = many(dict.get('Filter')).map((t) => name(INLINE_FILTERS[t.v] || t.v));
  if (filters.length) obj.put('Filter', filters);
  const parms = many(dict.get('DecodeParms')).map((tok) => {
    const d = pdfDoc.newDictionary();
    if (tok.t === 'dict') for (const [k, v] of tok.v) d.put(k, v.t === 'word' ? v.v === 'true' : v.t === 'name' ? name(v.v) : v.v);
    return d;
  });
  if (parms.length) obj.put('DecodeParms', parms);
  if (dict.get('Decode')?.t === 'arr') obj.put('Decode', dict.get('Decode').v.map((v) => v.v));
  return pdfDoc.addRawStream(Buffer.from(op.data), obj);
}

/**
 * Konversi warna seluruh dokumen atau sebagian halaman.
 * Teks, vektor, tautan, komentar, formulir, dan daftar isi tetap seperti aslinya; hanya warnanya yang berubah.
 */
async function convertColorSpace(payload = {}, onProgress) {
  const { filePath, password = '', mode = 'grayscale', pageRange = '', previewOnly = false, outputPath = null } = payload;
  const notes = createNotes();
  let pdfDoc = null;
  let saved = null;
  try {
    if (!TARGETS[mode]) throw new ProductionError('Pilih tujuan konversi warna: Grayscale, CMYK, atau RGB.', 'INVALID_OPTION');
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    const pageCount = requirePages(pdfDoc);
    const pages = core.parsePageRange(pageRange, pageCount);
    const previewPageIndex = previewOnly ? previewIndex(payload, pageCount) : pages[0];
    const wholeDocument = pages.length === pageCount;
    const converter = createColorConverter({ mupdf, pdfDoc, mode, inPlace: !previewOnly && wholeDocument, notes });
    const todo = previewOnly ? pages.filter((i) => i === previewPageIndex) : pages;
    for (let i = 0; i < todo.length; i++) {
      onProgress?.({ current: i + 1, total: todo.length, stage: 'convert', message: `Mengonversi warna halaman ${todo[i] + 1}` });
      converter.convertPage(todo[i]);
      await breathe();
    }
    if (previewOnly) {
      return { ok: true, previewDataUrl: renderPageDataUrl(mupdf, pdfDoc, previewPageIndex, payload.previewMaxEdge), previewPageIndex, ...(notes.list.length ? { warnings: notes.list } : {}) };
    }
    if (wholeDocument) converter.convertFormDefaults();

    const { warnings = [], ...file } = core.savePdfDocument(pdfDoc, { outputPath, fallbackPath: core.siblingPath(filePath, `_${mode}`) });
    const result = {
      ok: true,
      ...file,
      pageCount,
      convertedPages: pages.length,
      mode,
      colorManaged: false,
      convertedImages: converter.stats.images,
      keptSpotColors: [...converter.stats.spots],
      note: 'Warna dihitung dengan profil umum bawaan aplikasi, bukan profil mesin cetak tertentu. Untuk pekerjaan yang menuntut warna tepat, minta contoh cetak dari percetakan.',
    };
    try {
      saved = core.openAuthenticatedPdf(mupdf, file.outputPath, password);
      result.previewDataUrl = renderPageDataUrl(mupdf, saved, previewPageIndex, core.finiteOr(payload.previewMaxEdge, 560));
      result.previewPageIndex = previewPageIndex;
    } catch {
      notes.add('File tersimpan, tetapi pratinjaunya tidak bisa dibuat.');
    }
    const all = [...notes.list, ...warnings];
    if (all.length) result.warnings = all;
    return result;
  } catch (err) {
    return fail(err, 'Gagal mengonversi warna PDF.');
  } finally {
    destroyQuietly(saved, pdfDoc);
  }
}

// ============================================================================
// 4. PENELUSUR ISI
// ============================================================================
const concat = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
const IDENTITY = [1, 0, 0, 1, 0, 0];
const matrixOf = (o) => (numbersOf(o).length === 6 ? numbersOf(o) : IDENTITY);
const objectKey = (o) => refKey(o) || o.toString(true, true);
const FILL_OPS = new Set(['f', 'F', 'f*', 'b', 'b*', 'B', 'B*']);
const STROKE_OPS = new Set(['S', 's', 'b', 'b*', 'B', 'B*']);

/** Tampilan komentar yang sedang berlaku (memperhitungkan /AS), atau null. */
function currentAppearance(annot) {
  const n = annot.get('AP', 'N');
  if (!has(n)) return null;
  if (n.isStream()) return n;
  const state = nameOf(annot.get('AS'));
  const picked = state ? n.get(state) : null;
  return has(picked) && picked.isStream() ? picked : null;
}

/**
 * Telusuri semua yang digambar dan laporkan ke `on` (semua fungsinya opsional; `page` mulai dari 1):
 *   color(space, {page, covered, mask}) · text({font, bytes, invisible, page}) · image({ref|inline, space, matrix, page})
 *   stroke(lebarTitik, page) · extGState(gs, page) · form(ref, page) · shading(ref, page)
 *   missing(jenis, nama, page) · unknown(operator, page) · nesting(kedalaman, page) · noResources(page)
 */
async function inspectContents(pdfDoc, on, onProgress) {
  const pageCount = pdfDoc.countPages();
  const visits = new Map();

  function walk(bytes, resources, ctx, start) {
    const { page } = ctx;
    const part = (kind, label) => {
      const found = has(resources) ? resources.get(kind, label) : null;
      if (has(found)) return found;
      on.missing?.(kind, label, page);
      return null;
    };
    const spaces = new Map(has(resources) ? entriesOf(resources.get('ColorSpace')) : []);
    const deviceSpace = (kind) => ({ kind, ...DEVICE[kind], label: kind });
    const reportSpace = (space) => {
      if (!space || space.family === 'pattern') return;
      const root = space.kind === 'Indexed' ? space.base : space;
      on.color?.(space, { page, mask: ctx.mask, covered: spaces.has({ DeviceGray: 'DefaultGray', DeviceRGB: 'DefaultRGB', DeviceCMYK: 'DefaultCMYK' }[(root.base || root).kind]) });
    };
    const nested = (ref, matrix, extra = {}, look = state) => {
      const key = `${page}:${objectKey(ref)}`;
      const count = visits.get(key) || 0;
      if (ctx.depth > 12 || count > 40 || ctx.path.includes(objectKey(ref))) return;
      visits.set(key, count + 1);
      const own = ref.get('Resources');
      if (!has(own)) on.noResources?.(ref, page);
      walk(streamBytes(ref), has(own) ? own : resources, { ...ctx, depth: ctx.depth + 1, path: [...ctx.path, objectKey(ref)], ...extra }, { ...look, ctm: concat(matrixOf(ref.get('Matrix')), matrix) });
    };
    const paintShading = (shading) => {
      on.shading?.(shading, page);
      reportSpace(readSpace(shading.get('ColorSpace'), spaces));
    };
    const paintPattern = ({ pattern, space, outer }) => {
      const tint = space?.base;
      if (tint) reportSpace(tint);
      if (visits.get(`${page}:${objectKey(pattern)}`)) return;
      if (numberOf(pattern.get('PatternType')) === 2) {
        visits.set(`${page}:${objectKey(pattern)}`, 1);
        if (has(pattern.get('ExtGState'))) on.extGState?.(pattern.get('ExtGState'), page);
        paintShading(pattern.get('Shading'));
      } else if (pattern.isStream()) {
        // Sel tanpa warna memakai warna pemanggilnya; sel lain mulai dari keadaan awal isi yang memilih polanya.
        const ink = { space: tint };
        nested(pattern, ctx.base, {}, tint && numberOf(pattern.get('PaintType')) === 2 ? { ...outer, fill: ink, stroke: ink } : outer);
      }
    };
    const usePaint = (side) => (state[side].pattern ? paintPattern(state[side]) : reportSpace(state[side].space));

    let state = { fill: { space: deviceSpace('DeviceGray') }, stroke: { space: deviceSpace('DeviceGray') }, lineWidth: 1, font: null, mode: 0, ...start };
    const stack = [];
    let deepest = 0;
    readOperations(bytes, (op) => {
      const { args } = op;
      const last = args.at(-1);
      const nums = args.filter((a) => a.t === 'num').map((a) => a.v);
      const stroke = /^(G|RG|K|CS|SC|SCN)$/.test(op.op);
      const side = stroke ? 'stroke' : 'fill';
      const device = { g: 'DeviceGray', rg: 'DeviceRGB', k: 'DeviceCMYK' }[op.op.toLowerCase()];
      if (op.op === 'q') {
        stack.push({ ...state });
        deepest = Math.max(deepest, stack.length);
      } else if (op.op === 'Q') state = stack.pop() || state;
      else if (op.op === 'cm' && nums.length === 6) state.ctm = concat(nums, state.ctm);
      else if (op.op === 'w') state.lineWidth = nums[0] ?? state.lineWidth;
      else if (device) state[side] = { space: deviceSpace(device) };
      else if (op.op === 'cs' || op.op === 'CS') {
        const own = DEVICE[last?.v] || last?.v === 'Pattern' ? pdfDoc.newName(last.v) : part('ColorSpace', last?.v);
        state[side] = { space: own ? readSpace(own, spaces) : null };
      } else if (/^(sc|scn)$/i.test(op.op)) state[side] = { ...state[side], pattern: last?.t === 'name' ? part('Pattern', last.v) : null, outer: start };
      else if (op.op === 'gs') {
        const gs = part('ExtGState', last?.v);
        if (!gs) return;
        on.extGState?.(gs, page);
        if (has(gs.get('LW'))) state.lineWidth = numberOf(gs.get('LW'), 1);
        if (gs.get('Font').isArray()) state.font = gs.get('Font').get(0);
        const mask = gs.get('SMask', 'G');
        if (has(mask) && mask.isStream()) nested(mask, state.ctm, { mask: true });
      } else if (op.op === 'Tf') state.font = part('Font', args[0]?.v);
      else if (op.op === 'Tr') state.mode = nums[0] || 0;
      else if (op.op === 'Tj' || op.op === 'TJ' || op.op === "'" || op.op === '"') {
        const strings = (last?.t === 'arr' ? last.v : [last]).filter((s) => s?.t === 'str' && s.v.length).map((s) => s.v);
        if (!strings.length || !state.font) return;
        const invisible = state.mode === 3 || state.mode === 7;
        on.text?.({ font: state.font, bytes: strings, invisible, page });
        if (nameOf(state.font.get('Subtype')) === 'Type3') {
          const key = `${page}:${objectKey(state.font)}`;
          if (visits.get(key)) return;
          visits.set(key, 1);
          const own = state.font.get('Resources');
          if (!has(own)) on.noResources?.(state.font, page);
          for (const [, proc] of entriesOf(state.font.get('CharProcs'))) {
            if (proc.isStream()) walk(streamBytes(proc), has(own) ? own : resources, { ...ctx, depth: ctx.depth + 1 }, { ...state, ctm: concat(matrixOf(state.font.get('FontMatrix')), state.ctm) });
          }
        } else if (!invisible) {
          if (state.mode % 4 !== 1) usePaint('fill');
          if (state.mode % 4 === 1 || state.mode % 4 === 2) usePaint('stroke');
        }
      } else if (op.op === 'sh') {
        const shading = part('Shading', last?.v);
        if (shading) paintShading(shading);
      } else if (op.op === 'Do') {
        const object = part('XObject', last?.v);
        if (!object) return;
        const type = nameOf(object.get('Subtype'));
        if (type === 'Form') {
          on.form?.(object, page);
          nested(object, state.ctm);
        } else if (type === 'Image') {
          const stencil = isTrue(object.get('ImageMask'));
          const space = stencil ? null : readSpace(object.get('ColorSpace'), spaces);
          if (stencil) usePaint('fill');
          else reportSpace(space);
          on.image?.({ ref: object, space, stencil, matrix: state.ctm, page, mask: ctx.mask });
        } else on.otherXObject?.(object, type, page);
      } else if (op.op === 'BI') {
        const stencil = op.dict.get('ImageMask')?.v === 'true';
        const space = stencil ? null : inlineSpace(pdfDoc, op.dict.get('ColorSpace'), spaces);
        if (stencil) usePaint('fill');
        else reportSpace(space);
        on.image?.({ inline: op, space, stencil, matrix: state.ctm, page, mask: ctx.mask });
      } else if (op.op === 'ri') on.intent?.(last?.v, page);
      else if (!KNOWN_OPERATORS.has(op.op)) on.unknown?.(op.op, page);
      if (FILL_OPS.has(op.op)) usePaint('fill');
      if (STROKE_OPS.has(op.op)) {
        usePaint('stroke');
        on.stroke?.(state.lineWidth * Math.sqrt(Math.abs(state.ctm[0] * state.ctm[3] - state.ctm[1] * state.ctm[2])), page);
      }
    });
    on.nesting?.(deepest, page);
  }

  for (let i = 0; i < pageCount; i++) {
    const pageObj = pdfDoc.findPage(i);
    const page = i + 1;
    visits.clear();
    onProgress?.({ current: page, total: pageCount, stage: 'inspect', message: `Memeriksa halaman ${page}` });
    const unit = numberOf(pageObj.getInheritable('UserUnit'), 1);
    const base = [unit, 0, 0, unit, 0, 0];
    walk(pageContentBytes(pageObj), pageObj.getInheritable('Resources'), { page, depth: 0, path: [], base, mask: false }, { ctm: base });
    for (const annot of listOf(pageObj.get('Annots'))) {
      if (!annot.isDictionary()) continue;
      const ap = currentAppearance(annot);
      if (!ap) continue;
      const box = numbersOf(ap.get('BBox'));
      const rect = numbersOf(annot.get('Rect'));
      const scale = box.length === 4 && rect.length === 4 && box[2] !== box[0] ? Math.abs((rect[2] - rect[0]) / (box[2] - box[0])) || 1 : 1;
      on.form?.(ap, page, annot);
      const own = ap.get('Resources');
      if (!has(own)) on.noResources?.(ap, page);
      walk(streamBytes(ap), own, { page, depth: 1, path: [objectKey(ap)], base, mask: false, annot: true }, { ctm: [scale * unit, 0, 0, scale * unit, 0, 0] });
    }
    if (i % 4 === 3) await breathe();
  }
}

// ============================================================================
// 5. HURUF
// ============================================================================
const SUBSET_PREFIX = /^[A-Z]{6}\+/;

function describeFont(font) {
  const subtype = nameOf(font.get('Subtype'));
  const inner = subtype === 'Type0' ? getFrom(font.get('DescendantFonts'), 0) : font;
  const descriptor = has(inner) ? inner.get('FontDescriptor') : null;
  const programKey = has(descriptor) ? ['FontFile', 'FontFile2', 'FontFile3'].find((k) => has(descriptor.get(k)) && descriptor.get(k).isStream()) : null;
  const baseName = nameOf(font.get('BaseFont')) || (has(inner) ? nameOf(inner.get('BaseFont')) : '') || nameOf(font.get('Name')) || 'Tanpa nama';
  const innerType = subtype === 'Type0' && has(inner) ? nameOf(inner.get('Subtype')) : subtype;
  return {
    font,
    inner,
    descriptor,
    subtype,
    innerType,
    name: baseName.replace(SUBSET_PREFIX, ''),
    subset: SUBSET_PREFIX.test(baseName),
    type: subtype === 'Type0' ? `Type0 (${innerType})` : subtype,
    program: programKey ? descriptor.get(programKey) : null,
    programKey,
    embedded: subtype === 'Type3' || Boolean(programKey),
  };
}

/** Pengumpul pemakaian huruf; hubungkan `text` ke inspectContents(). */
function createFontUsage() {
  const fonts = new Map();
  return {
    fonts,
    text({ font, bytes, invisible, page }) {
      const key = objectKey(font);
      if (!fonts.has(key)) fonts.set(key, { ...describeFont(font), strings: new Map(), visible: false, pages: new Set() });
      const usage = fonts.get(key);
      usage.pages.add(page);
      if (!invisible) usage.visible = true;
      for (const s of bytes) usage.strings.set(s.toString('latin1'), s);
    },
  };
}

/** Berapa byte per kode: 1, 2, atau null bila panjangnya bervariasi. */
function codeLength(info) {
  if (info.subtype !== 'Type0') return 1;
  const encoding = info.font.get('Encoding');
  if (nameOf(encoding)) return /^Identity|UCS2|UTF16/.test(nameOf(encoding)) ? 2 : null;
  if (!encoding.isStream()) return null;
  const ranges = [...streamBytes(encoding).toString('latin1').matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)].flatMap((m) => m[1].match(/<[^>]*>/g) || []);
  const sizes = new Set(ranges.map((r) => Math.ceil(r.replace(/[^0-9a-f]/gi, '').length / 2)));
  return sizes.size === 1 && sizes.has(2) ? 2 : sizes.size === 1 && sizes.has(1) ? 1 : null;
}

function usedCodes(usage) {
  const size = codeLength(usage);
  if (!size) return null;
  const codes = new Set();
  for (const s of usage.strings.values()) for (let i = 0; i + size <= s.length; i += size) codes.add(size === 1 ? s[i] : s.readUInt16BE(i));
  return [...codes].sort((a, b) => a - b);
}

/** Pengodean bawaan ZapfDingbats (Lampiran D.6 spesifikasi PDF); MuPDF tidak memetakannya ke Unicode. */
function dingbatUnicode(code) {
  const single = { 0x25: 0x260e, 0x2a: 0x261b, 0x2b: 0x261e, 0x48: 0x2605, 0x6c: 0x25cf, 0x6e: 0x25a0, 0x73: 0x25b2, 0x74: 0x25bc, 0x75: 0x25c6, 0x77: 0x25d7, 0xa8: 0x2663, 0xa9: 0x2666, 0xaa: 0x2665, 0xab: 0x2660, 0xd5: 0x2192, 0xd6: 0x2194, 0xd7: 0x2195 };
  if (single[code]) return single[code];
  if (code >= 0xac && code <= 0xb5) return 0x2460 + code - 0xac;
  if ((code >= 0x21 && code <= 0x7e) || (code >= 0xa1 && code <= 0xa7)) return code < 0x7f ? 0x26e0 + code : 0x26c0 + code;
  return code >= 0xb6 && code <= 0xfe ? 0x26c0 + code : code === 0x20 ? 0x20 : 0xfffd;
}

/**
 * Tanyakan ke MuPDF hasil tiap kode: nomor glyph, karakter Unicode, lebar menurut PDF (`declared`), dan lebar menurut
 * program hurufnya (`actual`), keduanya per 1000. Dengan ukuran huruf 1000, jarak antar huruf = lebar menurut PDF.
 */
function traceFont(mupdf, font, usage, extraCodes = []) {
  const size = codeLength(usage);
  const codes = size ? [...new Set([...usedCodes(usage), ...extraCodes])].sort((a, b) => a - b) : null;
  const hex = codes ? codes.map((c) => c.toString(16).padStart(size * 2, '0')) : [...usage.strings.values()].map((s) => s.toString('hex'));
  if (!hex.length) return [];
  const doc = new mupdf.PDFDocument();
  let page = null;
  let device = null;
  const glyphs = [];
  try {
    const fonts = doc.newDictionary();
    fonts.put('F', doc.graftObject(font));
    const res = doc.newDictionary();
    res.put('Font', fonts);
    doc.insertPage(-1, doc.addPage([0, 0, 100, 100], 0, res, `BT /F 1000 Tf <${hex.join('')}${hex[0]}> Tj ET`));
    page = doc.loadPage(0);
    device = new mupdf.Device({
      fillText(text) {
        text.walk({
          showGlyph(face, trm, gid, unicode, wmode) {
            const prev = glyphs.at(-1);
            if (gid < 0 && prev && prev.x === trm[4] && prev.y === trm[5]) prev.unicodes.push(unicode);
            else glyphs.push({ gid, unicodes: [unicode], x: trm[4], y: trm[5], vertical: Boolean(wmode), actual: gid >= 0 ? face.advanceGlyph(gid) * 1000 : 0 });
          },
        });
      },
    });
    page.run(device, IDENTITY);
    device.close();
  } finally {
    destroyQuietly(device, page, doc);
  }
  const dingbats = usage.subtype !== 'Type0' && /^(zapf)?dingbats|^zadb/i.test(usage.name);
  // Pada Identity-H kode = nomor glyph. Tanpa ToUnicode, karakter yang disebut MuPDF hanyalah tebakan (kode dibaca sebagai Unicode).
  const guessed = usage.subtype === 'Type0' && /^Identity/.test(nameOf(font.get('Encoding'))) && !has(font.get('ToUnicode')) && !CJK_FAMILIES[textOf(usage.inner?.get('CIDSystemInfo', 'Ordering'))];
  const unicodesOf = (g, i) => (guessed ? [0xfffd] : dingbats ? [dingbatUnicode(codes[i])] : g.unicodes);
  const out = [];
  const count = codes ? Math.min(codes.length, glyphs.length - 1) : glyphs.length - 1;
  for (let i = 0; i < count; i++) {
    const g = glyphs[i];
    out.push({ code: codes ? codes[i] : null, gid: g.gid, unicodes: unicodesOf(g, i), vertical: g.vertical, declared: g.vertical ? null : Math.round((glyphs[i + 1].x - g.x) * 100) / 100, actual: Math.round(g.actual * 100) / 100 });
  }
  return out;
}

// --- TrueType ---------------------------------------------------------------
function parseSfnt(buf, subfont = 0) {
  let at = 0;
  if (buf.toString('latin1', 0, 4) === 'ttcf') at = buf.readUInt32BE(12 + subfont * 4);
  const tables = new Map();
  const count = buf.readUInt16BE(at + 4);
  for (let i = 0; i < count; i++) {
    const r = at + 12 + i * 16;
    const start = buf.readUInt32BE(r + 8);
    tables.set(buf.toString('latin1', r, r + 4), buf.subarray(start, start + buf.readUInt32BE(r + 12)));
  }
  const head = tables.get('head');
  const maxp = tables.get('maxp');
  const hhea = tables.get('hhea');
  if (!head || !maxp || !hhea || !tables.get('hmtx')) throw new Error('sfnt incomplete');
  return {
    tables,
    isTrueType: Boolean(tables.get('glyf') && tables.get('loca')),
    unitsPerEm: head.readUInt16BE(18) || 1000,
    longLoca: head.readInt16BE(50) === 1,
    numGlyphs: maxp.readUInt16BE(4),
    numHMetrics: hhea.readUInt16BE(34),
    fsType: tables.get('OS/2') ? tables.get('OS/2').readUInt16BE(8) : 0,
  };
}

function cmapTables(sfnt) {
  const cmap = sfnt.tables.get('cmap');
  if (!cmap) return [];
  return Array.from({ length: cmap.readUInt16BE(2) }, (_, i) => [cmap.readUInt16BE(4 + i * 8), cmap.readUInt16BE(6 + i * 8)]);
}

/** Nomor glyph dari tabel cmap (3,0) format 4; MuPDF tidak memilih tabel ini untuk huruf simbol Windows. */
function symbolGlyph(sfnt, code) {
  const cmap = sfnt.tables.get('cmap');
  const index = cmapTables(sfnt).findIndex(([platform, encoding]) => platform === 3 && encoding === 0);
  if (index < 0) return 0;
  const sub = cmap.subarray(cmap.readUInt32BE(8 + index * 8));
  if (sub.readUInt16BE(0) !== 4) return 0;
  const n = sub.readUInt16BE(6) / 2;
  for (let i = 0; i < n; i++) {
    if (code > sub.readUInt16BE(14 + i * 2)) continue;
    const start = sub.readUInt16BE(16 + n * 2 + i * 2);
    if (code < start) return 0;
    const delta = sub.readUInt16BE(16 + n * 4 + i * 2);
    const at = 16 + n * 6 + i * 2;
    const range = sub.readUInt16BE(at);
    const gid = range ? sub.readUInt16BE(at + range + (code - start) * 2) : code;
    return gid ? (gid + delta) & 0xffff : 0;
  }
  return 0;
}

function glyphData(sfnt, gid) {
  if (gid < 0 || gid >= sfnt.numGlyphs) return Buffer.alloc(0);
  const loca = sfnt.tables.get('loca');
  const offset = (i) => (sfnt.longLoca ? loca.readUInt32BE(i * 4) : loca.readUInt16BE(i * 2) * 2);
  return sfnt.tables.get('glyf').subarray(offset(gid), offset(gid + 1));
}

/** hmtx lengkap (satu pasang per glyph) dengan lebar tertentu diganti. `widths`: gid → lebar per 1000. */
function buildHmtx(sfnt, widths) {
  const src = sfnt.tables.get('hmtx');
  const out = Buffer.alloc(sfnt.numGlyphs * 4);
  for (let gid = 0; gid < sfnt.numGlyphs; gid++) {
    const own = gid < sfnt.numHMetrics;
    const advance = src.readUInt16BE((own ? gid : sfnt.numHMetrics - 1) * 4);
    const bearingAt = own ? gid * 4 + 2 : sfnt.numHMetrics * 4 + (gid - sfnt.numHMetrics) * 2;
    out.writeUInt16BE(widths.has(gid) ? core.clamp(Math.round((widths.get(gid) * sfnt.unitsPerEm) / 1000), 0, 65535) : advance, gid * 4);
    out.writeInt16BE(bearingAt + 2 <= src.length ? src.readInt16BE(bearingAt) : 0, gid * 4 + 2);
  }
  return out;
}

function writeSfnt(tables) {
  const names = [...tables.keys()].sort();
  const pad = (n) => (n + 3) & ~3;
  const checksum = (buf) => {
    let sum = 0;
    for (let i = 0; i < buf.length; i += 4) sum = (sum + ((buf[i] << 24) | ((buf[i + 1] || 0) << 16) | ((buf[i + 2] || 0) << 8) | (buf[i + 3] || 0))) >>> 0;
    return sum;
  };
  const power = 2 ** Math.floor(Math.log2(names.length));
  const header = Buffer.alloc(12 + names.length * 16);
  header.writeUInt32BE(0x00010000, 0);
  header.writeUInt16BE(names.length, 4);
  header.writeUInt16BE(power * 16, 6);
  header.writeUInt16BE(Math.log2(power), 8);
  header.writeUInt16BE(names.length * 16 - power * 16, 10);
  const head = Buffer.from(tables.get('head'));
  head.writeUInt32BE(0, 8);
  const parts = [header];
  let offset = header.length;
  names.forEach((name, i) => {
    const data = name === 'head' ? head : tables.get(name);
    const padded = Buffer.alloc(pad(data.length));
    data.copy(padded);
    header.write(name, 12 + i * 16, 'latin1');
    header.writeUInt32BE(checksum(padded), 16 + i * 16);
    header.writeUInt32BE(offset, 20 + i * 16);
    header.writeUInt32BE(data.length, 24 + i * 16);
    parts.push(padded);
    offset += padded.length;
  });
  const file = Buffer.concat(parts);
  file.writeUInt32BE((0xb1b0afba - checksum(file)) >>> 0, file.indexOf(head.subarray(0, 8), header.length) + 8);
  return file;
}

function buildCmap(pairs, symbolic) {
  const list = [...new Map(pairs)].sort((a, b) => a[0] - b[0]);
  const segments = [...list.map(([code, gid]) => ({ code, delta: (gid - code) & 0xffff })), { code: 0xffff, delta: 1 }];
  const n = segments.length;
  const power = 2 ** Math.floor(Math.log2(n));
  const sub = Buffer.alloc(16 + n * 8);
  [4, sub.length, 0, n * 2, power * 2, Math.log2(power), (n - power) * 2].forEach((v, i) => sub.writeUInt16BE(v, i * 2));
  segments.forEach((s, i) => {
    sub.writeUInt16BE(s.code, 14 + i * 2);
    sub.writeUInt16BE(s.code, 16 + n * 2 + i * 2);
    sub.writeUInt16BE(s.delta, 16 + n * 4 + i * 2);
  });
  const header = Buffer.alloc(12);
  [0, 1, 3, symbolic ? 0 : 1].forEach((v, i) => header.writeUInt16BE(v, i * 2));
  header.writeUInt32BE(12, 8);
  return Buffer.concat([header, sub]);
}

/** Program huruf yang hanya memuat glyph terpakai. Nomor glyph tidak berubah. */
function subsetTrueType(sfnt, gids, { widths = new Map(), cmap = null, symbolic = false } = {}) {
  const keep = new Set([0, ...gids]);
  for (const gid of keep) {
    const g = glyphData(sfnt, gid);
    if (g.length < 12 || g.readInt16BE(0) >= 0) continue;
    for (let at = 10, more = true; more; ) {
      const flags = g.readUInt16BE(at);
      keep.add(g.readUInt16BE(at + 2)); // komponen glyph gabungan ikut disimpan
      at += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
      more = Boolean(flags & 0x20);
    }
  }
  const loca = Buffer.alloc((sfnt.numGlyphs + 1) * 4);
  const parts = [];
  let offset = 0;
  for (let gid = 0; gid < sfnt.numGlyphs; gid++) {
    loca.writeUInt32BE(offset, gid * 4);
    if (!keep.has(gid)) continue;
    const g = glyphData(sfnt, gid);
    const padded = Buffer.alloc((g.length + 3) & ~3);
    g.copy(padded);
    parts.push(padded);
    offset += padded.length;
  }
  loca.writeUInt32BE(offset, sfnt.numGlyphs * 4);
  const head = Buffer.from(sfnt.tables.get('head'));
  head.writeInt16BE(1, 50);
  const hhea = Buffer.from(sfnt.tables.get('hhea'));
  hhea.writeUInt16BE(sfnt.numGlyphs, 34);
  const tables = new Map([['head', head], ['hhea', hhea], ['maxp', sfnt.tables.get('maxp')], ['hmtx', buildHmtx(sfnt, widths)], ['loca', loca], ['glyf', Buffer.concat(parts)]]);
  for (const name of ['cvt ', 'fpgm', 'prep']) if (sfnt.tables.get(name)) tables.set(name, sfnt.tables.get(name));
  if (cmap) tables.set('cmap', buildCmap(cmap, symbolic));
  return writeSfnt(tables);
}

// --- penggantian huruf --------------------------------------------------------
const hex4 = (n) => n.toString(16).padStart(4, '0').toUpperCase();
const utf16Hex = (codePoints) => [...String.fromCodePoint(...codePoints)].flatMap((ch) => ch.split('')).map((u) => hex4(u.charCodeAt(0))).join('');

function cmapStream(pdfDoc, body, { name, wmode = 0, kind }) {
  const system = kind === 'unicode' ? ['Adobe', 'UCS'] : ['Adobe', 'Identity'];
  const text = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    `/CIDSystemInfo << /Registry (${system[0]}) /Ordering (${system[1]}) /Supplement 0 >> def`,
    `/CMapName /${name} def`,
    `/CMapType ${kind === 'unicode' ? 2 : 1} def`,
    ...(wmode ? [`/WMode ${wmode} def`] : []),
    ...body,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
  const dict = pdfDoc.newDictionary();
  if (kind !== 'unicode') {
    dict.put('Type', pdfDoc.newName('CMap'));
    dict.put('CMapName', pdfDoc.newName(name));
    const info = pdfDoc.newDictionary();
    info.put('Registry', pdfDoc.newString(system[0]));
    info.put('Ordering', pdfDoc.newString(system[1]));
    info.put('Supplement', 0);
    dict.put('CIDSystemInfo', info);
    if (wmode) dict.put('WMode', wmode);
  }
  return pdfDoc.addStream(text, dict);
}

const blocks = (rows, keyword) => {
  const out = [];
  for (let i = 0; i < rows.length; i += 100) out.push(`${Math.min(100, rows.length - i)} begin${keyword}`, ...rows.slice(i, i + 100), `end${keyword}`);
  return out;
};

/** ToUnicode dari pasangan [kode, [titik kode Unicode…]]. */
function toUnicodeStream(pdfDoc, pairs, size) {
  const hex = (c) => c.toString(16).padStart(size * 2, '0');
  const rows = pairs.filter(([, u]) => u.length && u.every((c) => c > 0 && c !== 0xfffd && c !== 0xfeff && c !== 0xfffe && c <= 0x10ffff)).map(([code, u]) => `<${hex(code)}> <${utf16Hex(u)}>`);
  return cmapStream(pdfDoc, ['1 begincodespacerange', size === 1 ? '<00> <ff>' : '<0000> <ffff>', 'endcodespacerange', ...blocks(rows, 'bfchar')], { name: 'Adobe-Identity-UCS', kind: 'unicode' });
}

const CJK_FAMILIES = {
  Japan1: ['MS Gothic', 'Yu Gothic', 'MS Mincho'],
  GB1: ['SimSun', 'Microsoft YaHei'],
  CNS1: ['Microsoft JhengHei', 'MingLiU'],
  Korea1: ['Malgun Gothic', 'Batang'],
};

/** Penanam huruf satu dokumen. Huruf pengganti diambil dari Windows, lebar tiap huruf mengikuti dokumen supaya tata letak tidak bergeser. */
function createFontEmbedder(mupdf, pdfDoc) {
  const faces = new Map();

  function loadFace(family, bold, italic) {
    // Huruf simbol tidak masuk katalog huruf biasa.
    const symbolFile = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', 'symbol.ttf');
    const desc =
      family !== 'Symbol' ? fontCatalog.resolveFontDescriptor(family, bold, italic) : { kind: fs.existsSync(symbolFile) ? 'truetype' : '', filePath: symbolFile, family: 'Symbol', postScript: 'SymbolMT' };
    if (desc.kind !== 'truetype') return null;
    const key = `${desc.filePath}|${desc.subfontIndex}`;
    if (!faces.has(key)) {
      let face = null;
      try {
        const bytes = fs.readFileSync(desc.filePath);
        const sfnt = parseSfnt(bytes, desc.subfontIndex || 0);
        // fsType 2 = pemilik huruf melarang penanaman.
        if (sfnt.isTrueType && (sfnt.fsType & 0x0f) !== 2) face = { sfnt, family: desc.family, postScript: desc.postScript || desc.family.replace(/\s+/g, ''), font: new mupdf.Font(desc.postScript || desc.family, bytes, desc.subfontIndex || 0) };
      } catch {
        face = null;
      }
      faces.set(key, face);
    }
    const face = faces.get(key);
    return face && { ...face, bold, italic, synthetic: Boolean(desc.syntheticBold || desc.syntheticItalic) };
  }

  function candidates(info) {
    const flags = has(info.descriptor) ? numberOf(info.descriptor.get('Flags')) : 0;
    const bold = /bold|black|heavy|demi/i.test(info.name) || Boolean(flags & (1 << 18));
    const italic = /ital|obli/i.test(info.name) || Boolean(flags & 64);
    const serif = Boolean(flags & 2) || /times|serif|roman|georgia|garamond|cambria/i.test(info.name);
    const mono = Boolean(flags & 1) || /courier|mono|consol/i.test(info.name);
    const list = [];
    const add = (family, exact = false) => {
      const face = loadFace(family, bold, italic);
      if (face && !list.some((f) => f.font === face.font)) list.push({ ...face, exact });
    };
    if (/^symbol/i.test(info.name)) add('Symbol', true);
    else if (/^(zapf)?dingbats|^zadb/i.test(info.name)) add('Segoe UI Symbol');
    else if (/^(helvetica|arial)(mt|ps|neue)*([-,_ ]|$)/i.test(info.name) && !/narrow|black|condensed/i.test(info.name)) add('Arial', /^arial/i.test(info.name));
    else if (/^times/i.test(info.name)) add('Times New Roman', /^timesnewroman/i.test(info.name));
    else if (/^courier/i.test(info.name)) add('Courier New', /^couriernew/i.test(info.name));
    else {
      const match = fontCatalog.matchPdfFontToCatalog(info.name, { serif, mono });
      add(match.fontFamily, match.matchedExact);
    }
    const ordering = info.subtype === 'Type0' ? textOf(info.inner?.get('CIDSystemInfo', 'Ordering')) : '';
    (CJK_FAMILIES[ordering] || []).forEach((f) => add(f));
    [mono ? 'Courier New' : serif ? 'Times New Roman' : 'Arial', 'Segoe UI', 'Segoe UI Symbol', 'Cambria Math', 'MS Gothic', 'SimSun', 'Malgun Gothic'].forEach((f) => add(f));
    return list;
  }

  const gidOf = (face, unicode) => {
    if (!(unicode > 0) || unicode === 0xfffd) return 0;
    const direct = face.font.encodeCharacter(unicode);
    if (direct > 0) return direct;
    const twin = { 0xa0: 0x20, 0xad: 0x2d, 0x2010: 0x2d, 0x2011: 0x2d, 0x2126: 0x3a9, 0x3bc: 0xb5, 0x2206: 0x394, 0x2215: 0x2f, 0x2219: 0xb7 }[unicode];
    return twin ? face.font.encodeCharacter(twin) : 0;
  };

  function glyphFor(face, item, info) {
    if (face.family === 'Symbol') return item.code === null ? 0 : symbolGlyph(face.sfnt, 0xf000 + item.code);
    const u = item.unicodes[0];
    if (item.code !== null && info.subtype !== 'Type0' && item.code < 32 && !(u > 32 && u !== 0xfffd)) return gidOf(face, 0x20);
    return gidOf(face, u);
  }

  function pickFace(info, trace, required) {
    const missing = new Set();
    for (const face of candidates(info)) {
      const lost = trace.filter((item) => required(item) && !(glyphFor(face, item, info) > 0));
      if (!lost.length) return { face };
      if (!missing.size) lost.forEach((item) => missing.add(item.unicodes[0] > 32 && item.unicodes[0] !== 0xfffd ? String.fromCodePoint(item.unicodes[0]) : `kode ${item.code ?? '?'}`));
    }
    return { face: null, missing: [...missing] };
  }

  const subsetTag = (text) => [...crypto.createHash('md5').update(text).digest().subarray(0, 6)].map((b) => String.fromCharCode(65 + (b % 26))).join('');

  function newDescriptor(face, program, { symbolic, name }) {
    const { sfnt } = face;
    const head = sfnt.tables.get('head');
    const hhea = sfnt.tables.get('hhea');
    const post = sfnt.tables.get('post');
    const scale = (v) => Math.round((v * 1000) / sfnt.unitsPerEm);
    const angle = post && post.length >= 8 ? post.readInt32BE(4) / 65536 : 0;
    const file = pdfDoc.newDictionary();
    file.put('Length1', program.length);
    const d = pdfDoc.newDictionary();
    d.put('Type', pdfDoc.newName('FontDescriptor'));
    d.put('FontName', pdfDoc.newName(name));
    d.put('FontFamily', pdfDoc.newString(face.family));
    d.put('Flags', (symbolic ? 4 : 32) + (face.font.isMono() ? 1 : 0) + (face.font.isSerif() ? 2 : 0) + (angle ? 64 : 0));
    d.put('FontBBox', [36, 38, 40, 42].map((o) => scale(head.readInt16BE(o))));
    d.put('ItalicAngle', round3(angle));
    d.put('Ascent', scale(hhea.readInt16BE(4)));
    d.put('Descent', scale(hhea.readInt16BE(6)));
    d.put('CapHeight', 716);
    d.put('StemV', face.bold ? 140 : 80);
    d.put('FontFile2', pdfDoc.addStream(program, file));
    return pdfDoc.addObject(d);
  }

  const ansiUnicode = (code) => core.decodeWindows1252([code]).codePointAt(0);

  function embedSimple(info, trace, face, used) {
    // Kode yang sama dengan WinAnsi tetap memakai WinAnsi; selebihnya dipetakan langsung kode → glyph (huruf "simbolik").
    const isAnsi = (t) => t.code >= 32 && ansiUnicode(t.code) === t.unicodes[0];
    const symbolic = face.family === 'Symbol' || /dingbats|^zadb/i.test(info.name) || trace.some((t) => used.has(t.code) && !isAnsi(t));
    const items = trace.map((t) => ({ ...t, newGid: glyphFor(face, t, info) })).filter((t) => t.newGid > 0 && (symbolic || isAnsi(t)));
    const widths = new Map(items.map((t) => [t.newGid, t.declared]));
    const program = subsetTrueType(face.sfnt, items.map((t) => t.newGid), { widths, symbolic, cmap: items.map((t) => [symbolic ? 0xf000 + t.code : t.unicodes[0], t.newGid]) });
    const name = `${subsetTag(info.name + items.map((t) => t.code))}+${face.postScript}`;
    const { font } = info;
    const first = Math.min(...items.map((t) => t.code));
    const lastCode = Math.max(...items.map((t) => t.code));
    const byCode = new Map(items.map((t) => [t.code, t.declared]));
    font.put('Type', pdfDoc.newName('Font'));
    font.put('Subtype', pdfDoc.newName('TrueType'));
    font.put('BaseFont', pdfDoc.newName(name));
    font.put('FirstChar', first);
    font.put('LastChar', lastCode);
    font.put('Widths', Array.from({ length: lastCode - first + 1 }, (_, i) => round3(byCode.get(first + i) ?? 0)));
    font.put('FontDescriptor', newDescriptor(face, program, { symbolic, name }));
    if (symbolic) font.delete('Encoding');
    else font.put('Encoding', pdfDoc.newName('WinAnsiEncoding'));
    font.put('ToUnicode', toUnicodeStream(pdfDoc, items.map((t) => [t.code, t.unicodes]), 1));
  }

  function embedComposite(info, trace, face) {
    const items = trace.map((t) => ({ ...t, newGid: t.newGid ?? glyphFor(face, t, info) })).filter((t) => t.newGid > 0);
    const widths = new Map(items.filter((t) => t.declared !== null).map((t) => [t.newGid, t.declared]));
    const program = subsetTrueType(face.sfnt, items.map((t) => t.newGid), { widths });
    const name = `${subsetTag(info.name + items.map((t) => t.code))}+${face.postScript}`;
    const wmode = /-V$/.test(nameOf(info.font.get('Encoding'))) || numberOf(getFrom(info.font.get('Encoding'), 'WMode')) === 1 ? 1 : 0;
    const rows = items.map((t) => `<${hex4(t.code)}> ${t.newGid}`);
    const { font, inner } = info;
    font.put('BaseFont', pdfDoc.newName(name));
    font.put('Encoding', cmapStream(pdfDoc, ['1 begincodespacerange', '<0000> <ffff>', 'endcodespacerange', ...blocks(rows, 'cidchar')], { name: `PSP-${subsetTag(rows.join())}`, wmode, kind: 'cid' }));
    if (!has(font.get('ToUnicode'))) font.put('ToUnicode', toUnicodeStream(pdfDoc, items.map((t) => [t.code, t.unicodes]), 2));
    const system = pdfDoc.newDictionary();
    system.put('Registry', pdfDoc.newString('Adobe'));
    system.put('Ordering', pdfDoc.newString('Identity'));
    system.put('Supplement', 0);
    inner.put('Subtype', pdfDoc.newName('CIDFontType2'));
    inner.put('BaseFont', pdfDoc.newName(name));
    inner.put('CIDSystemInfo', system);
    inner.put('CIDToGIDMap', pdfDoc.newName('Identity'));
    inner.put('FontDescriptor', newDescriptor(face, program, { symbolic: true, name }));
    ['W2', 'W'].forEach((k) => inner.delete(k));
    const w = pdfDoc.newArray();
    [...widths].sort((a, b) => a[0] - b[0]).forEach(([gid, width]) => {
      w.push(gid);
      w.push([round3(width)]);
    });
    inner.put('W', w);
  }

  /** Tanam satu huruf. Mengembalikan { replacement, exact } atau { reason }. `extraCodes` = kode cadangan untuk isian formulir. */
  function embed(info, extraCodes = []) {
    if (info.subtype === 'Type0' && codeLength(info) !== 2) return { reason: 'pengodean huruf Asia ini (panjang kode bervariasi) belum didukung' };
    if (info.subtype === 'Type0' && has(info.inner.get('W2'))) return { reason: 'huruf vertikal dengan posisi khusus belum didukung' };
    const used = new Set(usedCodes(info));
    const trace = traceFont(mupdf, info.font, info, extraCodes).filter((t) => used.has(t.code) || (t.unicodes[0] > 0 && t.unicodes[0] !== 0xfffd));
    if (!trace.length) return { reason: 'hurufnya tidak terpakai' };
    const identity = info.subtype === 'Type0' && /^Identity/.test(nameOf(info.font.get('Encoding')));
    if (identity && trace.some((t) => !(t.unicodes[0] > 0) || t.unicodes[0] === 0xfffd)) {
      // Tanpa peta Unicode, nomor glyph hanya berarti untuk huruf yang persis sama.
      const face = candidates(info)[0];
      if (!face?.exact || face.synthetic || face.postScript.replace(/mt$/i, '').toLowerCase() !== info.name.replace(/mt$/i, '').toLowerCase()) return { reason: 'kode hurufnya tidak punya peta ke karakter, dan huruf aslinya tidak terpasang di komputer ini' };
      embedComposite(info, trace.map((t) => ({ ...t, newGid: t.code })), face);
      return { replacement: face.postScript, exact: true };
    }
    const { face, missing } = pickFace(info, trace, (t) => used.has(t.code));
    if (!face) return { reason: `tidak ada huruf Windows yang memuat: ${missing.slice(0, 12).join(' ')}` };
    if (info.subtype === 'Type0') embedComposite(info, trace, face);
    else embedSimple(info, trace, face, used);
    return { replacement: face.postScript, exact: face.exact && !face.synthetic };
  }

  return { embed, destroy: () => faces.forEach((f) => f && destroyQuietly(f.font)) };
}

/** Huruf bawaan formulir (AcroForm /DR): dipakai aplikasi PDF saat pengguna mengetik, jadi perlu memuat semua huruf Latin. */
function formFonts(pdfDoc) {
  const dict = core.getCatalog(pdfDoc).get('AcroForm', 'DR', 'Font');
  return entriesOf(dict).map(([, font]) => font).filter((f) => f.isDictionary());
}

/** Tanam semua huruf yang belum tertanam. Dipakai embedMissingFonts() dan convertToPdfA(). */
function embedFonts(mupdf, pdfDoc, usages, { includeForm = true } = {}) {
  const embedder = createFontEmbedder(mupdf, pdfDoc);
  const latin = Array.from({ length: 224 }, (_, i) => i + 32);
  const embedded = [];
  const missing = [];
  try {
    const all = new Map(usages);
    const inForm = new Set();
    if (includeForm) {
      for (const font of formFonts(pdfDoc)) {
        const key = objectKey(font);
        inForm.add(key);
        if (!all.has(key)) all.set(key, { ...describeFont(font), strings: new Map([['A', Buffer.from(' ')]]), visible: false, pages: new Set() });
      }
    }
    for (const [key, info] of all) {
      if (info.embedded) continue;
      let outcome;
      try {
        outcome = embedder.embed(info, inForm.has(key) && info.subtype !== 'Type0' ? latin : []);
      } catch {
        outcome = { reason: 'data huruf di dokumen rusak' };
      }
      const pages = sortedPages(info.pages);
      if (outcome.replacement) embedded.push({ name: info.name, replacement: outcome.replacement, exact: outcome.exact, pages });
      else if (info.visible) missing.push({ name: info.name, reason: outcome.reason, pages });
    }
  } finally {
    embedder.destroy();
  }
  return { embedded, missing };
}

async function embedMissingFonts(payload = {}, onProgress) {
  const { filePath, password = '', outputPath = null } = payload;
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    requirePages(pdfDoc);
    const usage = createFontUsage();
    await inspectContents(pdfDoc, usage, onProgress);
    const { embedded, missing } = embedFonts(mupdf, pdfDoc, usage.fonts);
    const { warnings = [], ...file } = core.savePdfDocument(pdfDoc, { outputPath, fallbackPath: core.siblingPath(filePath, '_huruf-tertanam') });
    const notes = [];
    if (!embedded.length && !missing.length) notes.push('Semua huruf di dokumen ini sudah tertanam. File hasil hanyalah salinan.');
    const replaced = embedded.filter((f) => !f.exact);
    if (replaced.length) notes.push(`Huruf aslinya tidak terpasang di komputer ini, jadi dipakai huruf pengganti: ${replaced.map((f) => `${f.name} → ${f.replacement}`).join(', ')}. Bentuk hurufnya bisa sedikit berbeda, tata letaknya tetap.`);
    missing.forEach((f) => notes.push(`Huruf "${f.name}" tetap tidak tertanam: ${f.reason}.`));
    const all = [...notes, ...warnings];
    return { ok: true, ...file, embedded, missing, unchanged: !embedded.length, ...(all.length ? { warnings: all } : {}) };
  } catch (err) {
    return fail(err, 'Gagal menanamkan huruf ke PDF.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 6. PDF/A: PEMERIKSA
// ============================================================================
const CONFORMANCES = ['1b', '2b', '2u', '3b'];
const CHECKED_GROUPS = [
  'Struktur file: header, penutup, ID, enkripsi, jenis kompresi',
  'Metadata XMP: pernyataan PDF/A, skema, kecocokan dengan properti dokumen (PDF/A-1)',
  'OutputIntent dan profil ICC',
  'Ruang warna semua isi halaman, form, pola, gradasi, gambar, dan komentar',
  'Huruf: tertanam, glyph lengkap, lebar cocok dengan program huruf, pengodean, peta Unicode (2u)',
  'Gambar, XObject, dan status grafis (termasuk JPEG 2000)',
  'Transparansi',
  'Komentar: jenis, tanda cetak/sembunyi, tampilan',
  'Aksi, JavaScript, dan formulir',
  'Layer dan lampiran',
  'Operator dan resource di isi halaman',
];
const UNCHECKED_GROUPS = ['Susunan byte tabel xref dan panjang setiap aliran', 'Struktur tag (level A)', 'Isi tabel CIDSet/CharSet', 'Batas ukuran objek', 'Overprint pada warna ICC CMYK'];

const ALLOWED_ACTIONS = new Set(['GoTo', 'GoToR', 'GoToE', 'Thread', 'URI', 'Named', 'SubmitForm']);
const ALLOWED_NAMED = new Set(['NextPage', 'PrevPage', 'FirstPage', 'LastPage']);
const ANNOTS_PART1 = ['Text', 'Link', 'FreeText', 'Line', 'Square', 'Circle', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Stamp', 'Ink', 'Popup', 'Widget', 'PrinterMark', 'TrapNet'];
const ANNOTS_PART2 = [...ANNOTS_PART1, 'Polygon', 'PolyLine', 'Caret', 'FileAttachment', 'Watermark', 'Redact'];
const BLEND_MODES = new Set(['Normal', 'Compatible', 'Multiply', 'Screen', 'Overlay', 'Darken', 'Lighten', 'ColorDodge', 'ColorBurn', 'HardLight', 'SoftLight', 'Difference', 'Exclusion', 'Hue', 'Saturation', 'Color', 'Luminosity']);
const INTENTS = new Set(['RelativeColorimetric', 'AbsoluteColorimetric', 'Perceptual', 'Saturation']);
const XMP_NAMESPACES = {
  pdfaid: 'http://www.aiim.org/pdfa/ns/id/',
  dc: 'http://purl.org/dc/elements/1.1/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  pdf: 'http://ns.adobe.com/pdf/1.3/',
};
const KNOWN_XMP = new Set([
  ...Object.values(XMP_NAMESPACES),
  'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  'adobe:ns:meta/',
  'http://ns.adobe.com/xap/1.0/rights/',
  'http://ns.adobe.com/xap/1.0/mm/',
  'http://ns.adobe.com/xap/1.0/bj/',
  'http://ns.adobe.com/xap/1.0/t/pg/',
  'http://ns.adobe.com/xap/1.0/g/img/',
  'http://ns.adobe.com/xap/1.0/g/',
  'http://ns.adobe.com/photoshop/1.0/',
  'http://ns.adobe.com/tiff/1.0/',
  'http://ns.adobe.com/exif/1.0/',
  'http://ns.adobe.com/camera-raw-settings/1.0/',
]);

/** Panggil fn(objek, kunci, induk) untuk setiap kamus yang masih terjangkau dari akar dokumen. */
function forEachReachable(pdfDoc, fn) {
  const trailer = pdfDoc.getTrailer();
  const seen = new Set();
  const stack = [[trailer.get('Root'), 'Root', null], [trailer.get('Info'), 'Info', null]];
  while (stack.length) {
    const [node, key, parent] = stack.pop();
    if (!has(node)) continue;
    const id = refKey(node);
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    if (node.isArray()) {
      node.forEach((v) => {
        if (v.isIndirect() || v.isArray() || v.isDictionary()) stack.push([v, key, parent]);
      });
    } else if (node.isDictionary()) {
      fn(node, key, parent);
      node.forEach((v, k) => {
        if (v.isIndirect() || v.isArray() || v.isDictionary()) stack.push([v, String(k), node]);
      });
    }
  }
}

const actionType = (action) => (has(action) && action.isDictionary() ? nameOf(action.get('S')) : '');
const isForbiddenAction = (action) => {
  const type = actionType(action);
  return Boolean(type) && (!ALLOWED_ACTIONS.has(type) || (type === 'Named' && !ALLOWED_NAMED.has(nameOf(action.get('N')))));
};

function iccProblem(bytes, n, part) {
  if (bytes.length < 132 || bytes.toString('latin1', 36, 40) !== 'acsp') return 'profil ICC rusak';
  const version = bytes[8];
  if (version > (part === 1 ? 2 : 4)) return `profil ICC versi ${version} tidak diizinkan`;
  if (!['scnr', 'mntr', 'prtr', 'spac'].includes(bytes.toString('latin1', 12, 16))) return 'kelas profil ICC tidak diizinkan';
  const channels = { 'GRAY': 1, 'RGB ': 3, 'CMYK': 4, 'Lab ': 3 }[bytes.toString('latin1', 16, 20)];
  return channels === n ? null : 'jumlah kanal profil ICC tidak cocok';
}

/** Keterangan JPEG 2000 yang dibatasi PDF/A-2: harus berformat JP2, 1/3/4 kanal, dan menyebut ruang warnanya. */
function jpxProblem(bytes) {
  if (bytes.length < 12 || bytes.toString('latin1', 4, 8) !== 'jP  ') return 'data JPEG 2000 tanpa bungkus JP2';
  let channels = 0;
  let color = false;
  const scan = (from, to) => {
    for (let at = from; at + 8 <= to; ) {
      let size = bytes.readUInt32BE(at);
      const type = bytes.toString('latin1', at + 4, at + 8);
      const body = at + (size === 1 ? 16 : 8);
      if (size === 1) size = Number(bytes.readBigUInt64BE(at + 8));
      const end = size === 0 ? to : Math.min(to, at + size);
      if (type === 'jp2h') scan(body, end);
      else if (type === 'ihdr') channels = bytes.readUInt16BE(body + 8);
      else if (type === 'colr' && [1, 2].includes(bytes[body])) color = true;
      if (end <= at) break;
      at = end;
    }
  };
  scan(0, bytes.length);
  if (![1, 3, 4].includes(channels)) return `JPEG 2000 dengan ${channels} kanal`;
  return color ? null : 'JPEG 2000 tanpa keterangan ruang warna';
}

function readOutputIntent(pdfDoc, part) {
  const list = listOf(core.getCatalog(pdfDoc).get('OutputIntents')).filter((oi) => nameOf(oi.get('S')) === 'GTS_PDFA1');
  if (!list.length) return { found: false, n: 0, problem: null };
  const profile = list[0].get('DestOutputProfile');
  if (!has(profile) || !profile.isStream()) return { found: true, n: 0, problem: 'OutputIntent tidak memuat profil ICC' };
  if (list.some((oi) => refKey(oi.get('DestOutputProfile')) !== refKey(profile))) return { found: true, n: 0, problem: 'beberapa OutputIntent memakai profil berbeda' };
  const n = numberOf(profile.get('N'));
  return { found: true, n, problem: iccProblem(streamBytes(profile), n, part), intent: list[0] };
}

const unescapeXml = (s) => s.replace(/&(lt|gt|quot|apos|amp|#x?[0-9a-f]+);/gi, (_, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[e]));
const escapeXml = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function parseXmp(bytes) {
  const utf16 = bytes.length > 1 && bytes[0] === 0xfe && bytes[1] === 0xff;
  const text = utf16 ? new TextDecoder('utf-16be').decode(bytes) : bytes.toString('utf8');
  const prefixes = new Map([...text.matchAll(/xmlns:([\w-]+)\s*=\s*["']([^"']*)["']/g)].map((m) => [m[1], m[2]]));
  const prefixOf = (uri) => [...prefixes].find(([, u]) => u === uri)?.[0];
  const value = (ns, name) => {
    const prefix = prefixOf(XMP_NAMESPACES[ns]);
    if (!prefix) return null;
    const attribute = new RegExp(`\\b${prefix}:${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(text);
    if (attribute) return unescapeXml(attribute[1] ?? attribute[2]);
    const element = new RegExp(`<${prefix}:${name}\\b[^>]*>([\\s\\S]*?)</${prefix}:${name}>`).exec(text);
    if (!element) return null;
    const items = [...element[1].matchAll(/<rdf:li\b[^>]*>([\s\S]*?)<\/rdf:li>/g)].map((m) => m[1]);
    return unescapeXml((items.length ? items.join(', ') : element[1]).replace(/<[^>]+>/g, '').trim());
  };
  // Susunan elemen harus berpasangan; XML rusak membuat metadata tidak terbaca sama sekali.
  const open = [];
  let wellFormed = /<(\w+:)?RDF\b/.test(text);
  for (const m of text.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '').matchAll(/<(\/?)([\w:.-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g)) {
    if (m[1]) wellFormed &&= open.pop() === m[2];
    else if (!m[4]) open.push(m[2]);
  }
  wellFormed &&= open.length === 0;
  const described = [...text.matchAll(/<pdfaSchema:namespaceURI>\s*([^<]+?)\s*</g)].map((m) => m[1]);
  const unknown = [...prefixes.values()].filter((uri) => !KNOWN_XMP.has(uri) && !/aiim\.org\/pdfa\/ns\//.test(uri) && !/ns\.adobe\.com\/xap\/1\.0\/sType\//.test(uri) && !described.includes(uri));
  return { text, value, wellFormed, unknown: [...new Set(unknown)], part: value('pdfaid', 'part'), conformance: value('pdfaid', 'conformance'), badHeader: /<\?xpacket[^>]*\b(bytes|encoding)\s*=/.test(text) };
}

function readXmp(pdfDoc) {
  const ref = core.getCatalog(pdfDoc).get('Metadata');
  if (!has(ref) || !ref.isStream()) return null;
  try {
    return { ...parseXmp(streamBytes(ref)), filtered: has(ref.get('Filter')) };
  } catch {
    return null;
  }
}

function declaredPdfA(pdfDoc) {
  const xmp = readXmp(pdfDoc);
  return xmp?.part ? `${xmp.part}${String(xmp.conformance || '').toLowerCase()}` : null;
}

/** Keterangan Info yang padanannya wajib sama di XMP pada PDF/A-1. */
const INFO_TO_XMP = [['Title', 'dc', 'title'], ['Author', 'dc', 'creator'], ['Subject', 'dc', 'description'], ['Keywords', 'pdf', 'Keywords'], ['Creator', 'xmp', 'CreatorTool'], ['Producer', 'pdf', 'Producer'], ['CreationDate', 'xmp', 'CreateDate'], ['ModDate', 'xmp', 'ModifyDate']];

function createViolations() {
  const map = new Map();
  return {
    add(rule, message, page = null) {
      const key = `${rule}|${message}`;
      if (!map.has(key)) map.set(key, { rule, message, pages: new Set(), count: 0 });
      const entry = map.get(key);
      entry.count++;
      if (page) entry.pages.add(page);
    },
    list: () => [...map.values()].map((v) => ({ ...v, pages: sortedPages(v.pages) })),
  };
}

const hasTransparentState = (gs) => {
  const mode = gs.get('BM');
  const blend = nameOf(mode) || nameOf(listOf(mode)[0]);
  return numberOf(gs.get('ca'), 1) < 1 || numberOf(gs.get('CA'), 1) < 1 || (has(gs.get('SMask')) && nameOf(gs.get('SMask')) !== 'None') || (Boolean(blend) && !['Normal', 'Compatible'].includes(blend));
};
const isTransparencyGroup = (ref) => nameOf(ref.get('Group', 'S')) === 'Transparency';

/** Aturan huruf PDF/A. Mengembalikan daftar [aturan, pesan] untuk satu huruf. */
function fontProblems(mupdf, info, { part, unicode }) {
  const out = [];
  const label = `Huruf "${info.name}"`;
  if (info.subtype === 'Type3') {
    if (unicode && !has(info.font.get('ToUnicode'))) out.push(['font-unicode', `${label} tidak punya peta ke karakter Unicode`]);
    return out;
  }
  if (!info.embedded) {
    if (info.visible) out.push(['font-embedded', `${label} tidak tertanam`]);
    return out;
  }
  let program = null;
  let sfnt = null;
  try {
    const bytes = streamBytes(info.program);
    program = new mupdf.Font('periksa', bytes);
    if (/^(\0\x01\0\0|true|OTTO)/.test(bytes.toString('latin1', 0, 4))) sfnt = parseSfnt(bytes);
  } catch {
    out.push(['font-broken', `Data ${label.toLowerCase()} rusak`]);
    return out;
  } finally {
    destroyQuietly(program);
  }
  const trace = traceFont(mupdf, info.font, info);
  if (info.visible) {
    if (trace.some((t) => !(t.gid > 0))) out.push(['font-glyph', `${label}: ada karakter yang glyph-nya tidak tersedia`]);
    if (trace.some((t) => t.gid > 0 && t.declared !== null && Math.abs(t.declared - t.actual) > 1.1)) out.push(['font-width', `${label}: lebar huruf di PDF berbeda dari lebar di program huruf`]);
  }
  if (unicode && trace.some((t) => !(t.unicodes[0] > 0) || [0xfffd, 0xfeff, 0xfffe].includes(t.unicodes[0]))) out.push(['font-unicode', `${label}: ada karakter tanpa padanan Unicode`]);
  const flags = has(info.descriptor) ? numberOf(info.descriptor.get('Flags')) : 0;
  const encoding = info.font.get('Encoding');
  if (info.subtype === 'TrueType') {
    const base = nameOf(encoding) || (has(encoding) ? nameOf(encoding.get('BaseEncoding')) : '');
    if (Boolean(flags & 4) === Boolean(flags & 32)) out.push(['font-encoding', `${label}: tanda simbolik/non-simbolik tidak jelas`]);
    else if (flags & 4) {
      if (has(encoding)) out.push(['font-encoding', `${label}: huruf simbolik tidak boleh punya Encoding`]);
      const maps = sfnt ? cmapTables(sfnt) : [];
      if (maps.length !== 1 && (part === 1 || !maps.some(([a, b]) => a === 3 && b === 0))) out.push(['font-encoding', `${label}: tabel cmap huruf simbolik tidak sesuai`]);
    } else if (!['WinAnsiEncoding', 'MacRomanEncoding'].includes(base)) out.push(['font-encoding', `${label}: Encoding harus WinAnsi atau MacRoman`]);
  }
  if (info.subtype !== 'Type0' && !['FirstChar', 'LastChar', 'Widths'].every((k) => has(info.font.get(k)))) out.push(['font-entries', `${label}: daftar lebar huruf tidak lengkap`]);
  if (info.subtype === 'Type0') {
    const map = info.inner.get('CIDToGIDMap');
    if (info.innerType === 'CIDFontType2' && !map.isStream() && nameOf(map) !== 'Identity') out.push(['font-encoding', `${label}: CIDToGIDMap tidak ada`]);
    if (!encoding.isStream() && !/^(Identity-[HV]|(GB|Uni|CNS|HK|ETen|ETHK|B5|KSC|90|83|Add|Ext|EUC|H$|V$|GBK)[\w-]*)$/.test(nameOf(encoding))) out.push(['font-encoding', `${label}: CMap harus tertanam`]);
  }
  if (part === 1 && info.subset) {
    if (info.subtype === 'Type0' && !info.descriptor.get('CIDSet').isStream()) out.push(['font-subset', `${label}: daftar CIDSet untuk huruf sebagian tidak ada`]);
    if (info.subtype === 'Type1' && !has(info.descriptor.get('CharSet'))) out.push(['font-subset', `${label}: daftar CharSet untuk huruf sebagian tidak ada`]);
  }
  return out;
}

/** Periksa dokumen terbuka terhadap PDF/A part 1–3. `bytes` = isi file mentahnya. */
async function checkPdfA({ mupdf, pdfDoc, bytes, conformance, depth = 0 }, onProgress) {
  const part = Number(conformance[0]);
  const unicode = conformance[1] === 'u';
  const found = createViolations();
  const { add } = found;
  const catalog = core.getCatalog(pdfDoc);
  const trailer = pdfDoc.getTrailer();

  // --- file ---
  if (!/^%PDF-1\.[0-7][\r\n]/.test(bytes.toString('latin1', 0, 10))) add('file-header', 'Baris pertama file bukan penanda PDF 1.x yang sah');
  const lineEnd = Math.max(0, bytes.subarray(0, 20).findIndex((b) => b === 10 || b === 13));
  const second = bytes.subarray(bytes[lineEnd] === 13 && bytes[lineEnd + 1] === 10 ? lineEnd + 2 : lineEnd + 1);
  if (second[0] !== 0x25 || second.subarray(1, 5).some((b) => b < 128)) add('file-header', 'Penanda file biner di baris kedua tidak ada');
  if (!/%%EOF(\r\n|\r|\n)?$/.test(bytes.toString('latin1', Math.max(0, bytes.length - 16)))) add('file-trailer', 'Ada data setelah penutup file (%%EOF)');
  if (listOf(trailer.get('ID')).length !== 2) add('file-id', 'File tidak punya ID dokumen');
  if (core.isEncrypted(pdfDoc)) add('encryption', 'Dokumen terenkripsi');
  if (part === 1 && (bytes.includes('/ObjStm') || /\/Type\s*\/XRef/.test(bytes.toString('latin1')))) add('file-compression', 'PDF/A-1 tidak boleh memakai objek terkompresi');

  // --- metadata ---
  const xmp = readXmp(pdfDoc);
  if (!xmp) add('metadata', 'Metadata XMP tidak ada');
  else {
    if (!xmp.wellFormed) add('metadata', 'Metadata XMP bukan XML yang sah');
    if (xmp.badHeader) add('metadata', 'Pembuka metadata XMP memakai atribut usang');
    if (part === 1 && xmp.filtered) add('metadata', 'Metadata XMP tidak boleh dikompres');
    xmp.unknown.forEach((uri) => add('metadata-schema', `Metadata memakai skema yang tidak dijelaskan: ${uri}`));
    if (!xmp.part) add('metadata-pdfa', 'Dokumen tidak menyatakan dirinya sebagai PDF/A');
    else if (Number(xmp.part) !== part || !String(xmp.conformance || '').toLowerCase().match(unicode ? /^[au]$/ : /^[abu]$/)) add('metadata-pdfa', `Dokumen menyatakan PDF/A-${xmp.part}${String(xmp.conformance || '').toLowerCase()}, bukan PDF/A-${conformance}`);
    if (part === 1) {
      const info = trailer.get('Info');
      for (const [key, ns, name] of INFO_TO_XMP) {
        const own = has(info) ? textOf(info.get(key)) : '';
        if (!own) continue;
        const other = xmp.value(ns, name);
        const equal = /Date$/.test(key) ? core.parsePdfDate(own)?.getTime() === Date.parse(other) : own === other;
        if (!equal) add('metadata-info', `Properti "${key}" berbeda dari metadata XMP`);
      }
    }
  }

  // --- warna ---
  const intent = readOutputIntent(pdfDoc, part);
  if (intent.problem) add('output-intent', `OutputIntent: ${intent.problem}`);
  const iccSeen = new Map();
  const checkSpace = (space, page, covered) => {
    const root = space.kind === 'Indexed' ? space.base : space;
    const leaf = root.base || root;
    if (DEVICE[leaf.kind] && !covered) {
      if (leaf.kind === 'DeviceGray' ? !intent.n : intent.n !== leaf.n) add('color-device', `${leaf.kind} dipakai tanpa profil warna yang sesuai`, page);
    }
    for (const s of [root, leaf]) {
      if (s.kind !== 'ICCBased') continue;
      const ref = s.obj.get(1);
      const key = objectKey(ref);
      if (!iccSeen.has(key)) iccSeen.set(key, iccProblem(streamBytes(ref), s.n, part));
      if (iccSeen.get(key)) add('color-icc', `Warna ICC: ${iccSeen.get(key)}`, page);
    }
    if (root.kind === 'DeviceN' && part > 1) {
      const missing = undescribedInks(root);
      if (missing.length) add('color-devicen', `Warna spot DeviceN tanpa keterangan: ${missing.join(', ')}`, page);
    }
  };

  // --- isi halaman ---
  const usage = createFontUsage();
  const checkedObjects = new Set();
  const first = (ref, page) => {
    const key = `${page}:${objectKey(ref)}`;
    if (checkedObjects.has(key)) return false;
    checkedObjects.add(key);
    return true;
  };
  let transparent = false;
  const markTransparent = (message, page) => {
    transparent = true;
    if (part === 1) add('transparency', message, page);
  };
  await inspectContents(
    pdfDoc,
    {
      text: usage.text,
      color: (space, { page, covered }) => checkSpace(space, page, covered),
      missing: (kind, name, page) => add('content-resource', `Isi halaman merujuk ${kind} "${name}" yang tidak ada`, page),
      unknown: (op, page) => add('content-operator', `Operator tidak dikenal di isi halaman: ${op.slice(0, 20)}`, page),
      nesting: (depthUsed, page) => depthUsed > 28 && add('content-nesting', 'Status grafis bertumpuk lebih dari 28 tingkat', page),
      noResources: (ref, page) => {
        if (part === 1 || !first(ref, page)) return;
        const content = ref.isStream() ? streamBytes(ref) : Buffer.alloc(0);
        let needs = false;
        readOperations(content, ({ op, args }) => (needs ||= ['Tf', 'Do', 'gs', 'sh'].includes(op) || (/^cs$/i.test(op) && !DEVICE[args.at(-1)?.v] && args.at(-1)?.v !== 'Pattern')));
        if (needs) add('content-resource', 'Ada form atau pola tanpa daftar Resources sendiri', page);
      },
      intent: (name, page) => !INTENTS.has(name) && add('graphics-intent', `Rendering intent "${name}" tidak sah`, page),
      extGState: (gs, page) => {
        if (has(gs.get('TR')) || (has(gs.get('TR2')) && nameOf(gs.get('TR2')) !== 'Default') || has(gs.get('HTP'))) add('graphics-state', 'Fungsi transfer di status grafis tidak diizinkan', page);
        if (has(gs.get('RI')) && !INTENTS.has(nameOf(gs.get('RI')))) add('graphics-intent', 'Rendering intent tidak sah', page);
        const modes = nameOf(gs.get('BM')) ? [nameOf(gs.get('BM'))] : listOf(gs.get('BM')).map(nameOf);
        if (part > 1 && modes.some((m) => !BLEND_MODES.has(m))) add('transparency', 'Mode campuran warna tidak dikenal', page);
        if (hasTransparentState(gs)) markTransparent('Transparansi (opasitas, mask, atau mode campuran)', page);
      },
      form: (ref, page) => {
        if (isTransparencyGroup(ref)) markTransparent('Grup transparansi di form', page);
        if (!first(ref, page)) return;
        if (['OPI', 'PS', 'Ref'].some((k) => has(ref.get(k))) || nameOf(ref.get('Subtype2')) === 'PS') add('xobject', 'Form memakai OPI, PostScript, atau rujukan ke file lain', page);
      },
      otherXObject: (ref, type, page) => add('xobject', `XObject jenis ${type || 'tidak dikenal'} tidak diizinkan`, page),
      image: ({ ref, inline, page }) => {
        if (inline) {
          if (inline.dict.get('Interpolate')?.v === 'true') add('image', 'Gambar sebaris memakai interpolasi', page);
          const filter = inline.dict.get('Filter');
          if ((filter?.t === 'arr' ? filter.v : [filter]).some((t) => /^LZW/.test(t?.v || ''))) add('file-compression', 'Kompresi LZW tidak diizinkan', page);
          return;
        }
        if (!first(ref, page)) return;
        if (isTrue(ref.get('Interpolate'))) add('image', 'Gambar memakai interpolasi', page);
        if (has(ref.get('Alternates')) || has(ref.get('OPI'))) add('image', 'Gambar memakai versi alternatif atau OPI', page);
        if (has(ref.get('Intent')) && !INTENTS.has(nameOf(ref.get('Intent')))) add('graphics-intent', 'Rendering intent gambar tidak sah', page);
        if (has(ref.get('SMask')) && nameOf(ref.get('SMask')) !== 'None') markTransparent('Gambar dengan transparansi', page);
        if (filtersOf(ref).includes('JPXDecode')) {
          const problem = part === 1 ? 'JPEG 2000 tidak diizinkan di PDF/A-1' : jpxProblem(rawStreamBytes(ref));
          if (problem) add('image-jpx', problem, page);
        }
      },
    },
    onProgress
  );
  for (const info of usage.fonts.values()) {
    let problems;
    try {
      problems = fontProblems(mupdf, info, { part, unicode });
    } catch {
      problems = [['font-broken', `Data huruf "${info.name}" tidak bisa diperiksa`]];
    }
    for (const [rule, message] of problems) sortedPages(info.pages).forEach((page) => add(rule, message, page));
    await breathe();
  }

  // --- halaman & komentar ---
  const allowed = new Set(part === 1 ? ANNOTS_PART1 : ANNOTS_PART2);
  for (let i = 0; i < pdfDoc.countPages(); i++) {
    const pageObj = pdfDoc.findPage(i);
    const page = i + 1;
    if (isTransparencyGroup(pageObj)) {
      if (part === 1) add('transparency', 'Grup transparansi di halaman', page);
      const space = readSpace(pageObj.get('Group', 'CS'));
      if (space) checkSpace(space, page, false);
    } else if (transparent && part > 1 && !intent.n) add('transparency', 'Halaman transparan tanpa ruang warna pencampuran', page);
    if (has(pageObj.get('PresSteps'))) add('page', 'Langkah presentasi di halaman tidak diizinkan', page);
    for (const annot of listOf(pageObj.get('Annots'))) {
      if (!annot.isDictionary()) continue;
      const type = nameOf(annot.get('Subtype'));
      if (!allowed.has(type)) add('annotation-type', `Komentar jenis ${type || 'tidak dikenal'} tidak diizinkan`, page);
      if (type === 'Popup') continue;
      const flags = numberOf(annot.get('F'));
      if (!(flags & 4)) add('annotation-flags', 'Komentar atau tautan tidak ditandai untuk dicetak', page);
      if (flags & (1 | 2 | 32 | 256)) add('annotation-flags', 'Komentar tersembunyi', page);
      if (part === 1 && numberOf(annot.get('CA'), 1) < 1) add('transparency', 'Komentar transparan', page);
      const rect = numbersOf(annot.get('Rect'));
      const ap = annot.get('AP');
      if (has(ap) && entriesOf(ap).some(([k]) => k !== 'N')) add('annotation-appearance', 'Komentar punya tampilan selain tampilan normal', page);
      if (type !== 'Link' && !(rect[0] === rect[2] && rect[1] === rect[3]) && !currentAppearance(annot)) {
        if (!(type === 'Widget' && has(ap) && has(ap.get('N')))) add('annotation-appearance', `Komentar ${type} tidak punya tampilan tersimpan`, page);
      }
      if (type === 'Widget' && (has(annot.get('A')) || has(annot.get('AA')))) add('action', 'Kolom formulir punya aksi', page);
      for (const key of ['C', 'IC']) {
        const n = listOf(annot.get(key)).length;
        if (n && intent.n !== 3 && !(n === 4 && intent.n === 4) && !(n === 1 && intent.n)) add('color-device', 'Warna komentar tanpa profil warna yang sesuai', page);
      }
    }
  }

  // --- objek lain ---
  const embeddedFiles = [];
  forEachReachable(pdfDoc, (dict, key) => {
    if (dict.isStream()) {
      const filters = filtersOf(dict);
      if (filters.includes('LZWDecode')) add('file-compression', 'Kompresi LZW tidak diizinkan');
      if (filters.includes('Crypt')) add('encryption', 'Aliran terenkripsi tersendiri');
      if (has(dict.get('F')) && key !== 'F' && nameOf(dict.get('Type')) !== 'EmbeddedFile') add('file-external', 'Data aliran disimpan di file lain');
    }
    if (has(dict.get('AA')) && key !== 'Info') add('action', 'Aksi otomatis (AA) tidak diizinkan');
    if (['A', 'PA', 'Next', 'OpenAction', 'AA', 'O', 'C'].includes(key) && isForbiddenAction(dict)) add('action', `Aksi ${actionType(dict)} tidak diizinkan`);
    if (has(dict.get('EF')) && dict.get('EF').isDictionary()) embeddedFiles.push(dict);
  });
  if (has(catalog.get('Names', 'JavaScript'))) add('action', 'JavaScript tingkat dokumen tidak diizinkan');
  if (has(catalog.get('Names', 'AlternatePresentations'))) add('page', 'Presentasi alternatif tidak diizinkan');
  if (has(catalog.get('Requirements')) || isTrue(catalog.get('NeedsRendering'))) add('form', 'Dokumen meminta fitur khusus aplikasi');
  const form = catalog.get('AcroForm');
  if (has(form)) {
    if (isTrue(form.get('NeedAppearances'))) add('form', 'Formulir meminta tampilan kolom dibuat ulang oleh aplikasi');
    if (has(form.get('XFA'))) add('form', 'Formulir XFA tidak diizinkan');
  }

  const layers = catalog.get('OCProperties');
  if (has(layers)) {
    if (part === 1) add('layers', 'Layer tidak diizinkan di PDF/A-1');
    else {
      const all = listOf(layers.get('OCGs')).map(refKey);
      for (const config of [layers.get('D'), ...listOf(layers.get('Configs'))]) {
        if (!has(config)) continue;
        if (!textOf(config.get('Name'))) add('layers', 'Susunan layer tidak punya nama');
        if (has(config.get('AS'))) add('layers', 'Layer yang berubah otomatis tidak diizinkan');
        if (has(config.get('Order'))) {
          const listed = new Set();
          const collect = (arr) => listOf(arr).forEach((v) => (v.isArray() ? collect(v) : listed.add(refKey(v))));
          collect(config.get('Order'));
          if (all.some((id) => !listed.has(id))) add('layers', 'Ada layer yang tidak tercantum di daftar layer');
        }
      }
    }
  }

  for (const spec of embeddedFiles) {
    const file = core.readFileSpec(spec);
    if (part === 1) add('attachment', 'Lampiran tidak diizinkan di PDF/A-1');
    else if (part === 2) {
      if (!(await isPdfAFile(mupdf, file.read(), depth))) add('attachment', `Lampiran "${file.fileName}" bukan PDF/A`);
    } else {
      if (!has(spec.get('AFRelationship')) || !has(spec.get('F')) || !has(spec.get('UF'))) add('attachment', `Keterangan lampiran "${file.fileName}" tidak lengkap`);
      if (!file.mimeType) add('attachment', `Jenis file lampiran "${file.fileName}" tidak disebutkan`);
    }
  }
  if (part === 3 && embeddedFiles.length) {
    const linked = new Set();
    forEachReachable(pdfDoc, (dict) => listOf(dict.get('AF')).forEach((v) => linked.add(objectKey(v))));
    if (embeddedFiles.some((spec) => !linked.has(objectKey(spec)))) add('attachment', 'Ada lampiran yang tidak dikaitkan ke dokumen (AF)');
  }
  return found.list();
}

/** PDF/A-2 hanya menerima lampiran yang juga PDF/A-1 atau PDF/A-2. */
async function isPdfAFile(mupdf, bytes, depth = 0) {
  if (!bytes || depth > 1 || bytes.toString('latin1', 0, 5) !== '%PDF-') return false;
  let doc = null;
  try {
    doc = mupdf.Document.openDocument(Buffer.from(bytes), 'application/pdf').asPDF();
    const declared = doc.needsPassword() ? null : declaredPdfA(doc);
    if (!declared || !/^[12]/.test(declared)) return false;
    return (await checkPdfA({ mupdf, pdfDoc: doc, bytes, conformance: declared[0] === '1' ? '1b' : '2b', depth: depth + 1 })).length === 0;
  } catch {
    return false;
  } finally {
    destroyQuietly(doc);
  }
}

async function validatePdfA(payload = {}, onProgress) {
  const { filePath, password = '' } = payload;
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    requirePages(pdfDoc);
    const declared = declaredPdfA(pdfDoc);
    const requested = String(payload.conformance || '').toLowerCase();
    if (requested && !CONFORMANCES.includes(requested)) throw new ProductionError('Tingkat PDF/A yang bisa diperiksa: 1b, 2b, 2u, dan 3b.', 'INVALID_OPTION');
    const warnings = [];
    let conformance = requested;
    if (!conformance) {
      const level = { 1: '1b', 2: declared?.[1] === 'b' ? '2b' : '2u', 3: '3b' }[declared?.[0]];
      conformance = level || '2b';
      if (declared && !level) warnings.push(`Dokumen menyatakan PDF/A-${declared}; aturan versi itu tidak tersedia di sini, jadi dipakai aturan PDF/A-2b.`);
      else if (declared && declared !== conformance) warnings.push(`Dokumen menyatakan PDF/A-${declared}. Yang diperiksa hanya aturan PDF/A-${conformance}; syarat tambahan tingkat itu (misalnya struktur tag) tidak diperiksa.`);
    }
    const violations = await checkPdfA({ mupdf, pdfDoc, bytes: fs.readFileSync(filePath), conformance }, onProgress);
    return { ok: true, declared, conformance, compliant: violations.length === 0, violations, checked: CHECKED_GROUPS, notChecked: UNCHECKED_GROUPS, ...(warnings.length ? { warnings } : {}) };
  } catch (err) {
    return fail(err, 'Gagal memeriksa PDF/A.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 7. PDF/A: PENGONVERSI
// ============================================================================
let srgbProfile = null;

/** Profil ICC sRGB versi 2 (matriks + kurva nada), dibuat dari definisi sRGB. */
function buildSrgbProfile() {
  if (srgbProfile) return srgbProfile;
  const fixed = (v) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(Math.round(v * 65536));
    return b;
  };
  const xyz = (x, y, z) => Buffer.concat([Buffer.from('XYZ \0\0\0\0', 'latin1'), fixed(x), fixed(y), fixed(z)]);
  const text = Buffer.from('text\0\0\0\0Domain publik\0', 'latin1');
  const label = Buffer.from('sRGB IEC61966-2.1\0', 'latin1');
  const desc = Buffer.alloc(12 + label.length + 78);
  desc.write('desc', 0, 'latin1');
  desc.writeUInt32BE(label.length, 8);
  label.copy(desc, 12);
  const curve = Buffer.alloc(12 + 1024 * 2);
  curve.write('curv', 0, 'latin1');
  curve.writeUInt32BE(1024, 8);
  for (let i = 0; i < 1024; i++) {
    const v = i / 1023;
    curve.writeUInt16BE(Math.round((v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * 65535), 12 + i * 2);
  }
  const data = { desc, cprt: text, wtpt: xyz(0.9642, 1, 0.8249), rXYZ: xyz(0.4360747, 0.2225045, 0.0139322), gXYZ: xyz(0.3850649, 0.7168786, 0.0971045), bXYZ: xyz(0.1430804, 0.0606169, 0.7141733), rTRC: curve, gTRC: curve, bTRC: curve };
  const names = Object.keys(data);
  const table = Buffer.alloc(4 + names.length * 12);
  table.writeUInt32BE(names.length, 0);
  const bodies = [];
  const placed = new Map();
  let offset = 128 + table.length;
  names.forEach((name, i) => {
    const body = data[name];
    if (!placed.has(body)) {
      const padded = Buffer.alloc((body.length + 3) & ~3);
      body.copy(padded);
      placed.set(body, offset);
      bodies.push(padded);
      offset += padded.length;
    }
    table.write(name, 4 + i * 12, 'latin1');
    table.writeUInt32BE(placed.get(body), 8 + i * 12);
    table.writeUInt32BE(body.length, 12 + i * 12);
  });
  const header = Buffer.alloc(128);
  header.writeUInt32BE(offset, 0);
  header.writeUInt32BE(0x02100000, 8);
  header.write('mntrRGB XYZ ', 12, 'latin1');
  [2024, 1, 1, 0, 0, 0].forEach((v, i) => header.writeUInt16BE(v, 24 + i * 2));
  header.write('acspMSFT', 36, 'latin1');
  Buffer.concat([fixed(0.9642), fixed(1), fixed(0.8249)]).copy(header, 68);
  srgbProfile = Buffer.concat([header, table, ...bodies]);
  return srgbProfile;
}

const isoDate = (date) => `${date.toISOString().slice(0, 19)}Z`;
const pdfDateUtc = (date) => `D:${isoDate(date).replace(/[-:TZ]/g, '')}Z`;

function buildXmp(info, conformance) {
  const line = (tag, value) => (value ? `<${tag}>${escapeXml(value)}</${tag}>` : '');
  const alt = (tag, value) => (value ? `<${tag}><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(value)}</rdf:li></rdf:Alt></${tag}>` : '');
  const ident = conformance ? `\n<rdf:Description rdf:about="" xmlns:pdfaid="${XMP_NAMESPACES.pdfaid}"><pdfaid:part>${conformance[0]}</pdfaid:part><pdfaid:conformance>${conformance[1].toUpperCase()}</pdfaid:conformance></rdf:Description>` : '';
  return `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${ident}
<rdf:Description rdf:about="" xmlns:dc="${XMP_NAMESPACES.dc}"><dc:format>application/pdf</dc:format>${alt('dc:title', info.Title)}${info.Author ? `<dc:creator><rdf:Seq><rdf:li>${escapeXml(info.Author)}</rdf:li></rdf:Seq></dc:creator>` : ''}${alt('dc:description', info.Subject)}${alt('dc:rights', info.rights)}</rdf:Description>
<rdf:Description rdf:about="" xmlns:xmp="${XMP_NAMESPACES.xmp}">${line('xmp:CreatorTool', info.Creator)}${line('xmp:CreateDate', info.created && isoDate(info.created))}${line('xmp:ModifyDate', isoDate(info.modified))}${line('xmp:MetadataDate', isoDate(info.modified))}</rdf:Description>
<rdf:Description rdf:about="" xmlns:pdf="${XMP_NAMESPACES.pdf}">${line('pdf:Keywords', info.Keywords)}${line('pdf:Producer', info.Producer)}</rdf:Description>
</rdf:RDF></x:xmpmeta>
${' '.repeat(80)}
<?xpacket end="w"?>`;
}

/** Samakan Info dan XMP. Mengembalikan data untuk menulis ulang XMP. */
function writeMetadata(pdfDoc, conformance) {
  const trailer = pdfDoc.getTrailer();
  const xmp = readXmp(pdfDoc);
  let info = trailer.get('Info');
  if (!has(info) || !info.isDictionary()) {
    trailer.put('Info', pdfDoc.addObject(pdfDoc.newDictionary()));
    info = trailer.get('Info');
  }
  const meta = { modified: new Date(Math.floor(Date.now() / 1000) * 1000), rights: xmp?.value('dc', 'rights') || '' };
  for (const [key, ns, name] of INFO_TO_XMP.slice(0, 6)) {
    meta[key] = (textOf(info.get(key)) || xmp?.value(ns, name) || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    if (meta[key]) info.put(key, pdfDoc.newString(meta[key]));
    else info.delete(key);
  }
  const created = core.parsePdfDate(textOf(info.get('CreationDate'))) || (xmp?.value('xmp', 'CreateDate') ? new Date(xmp.value('xmp', 'CreateDate')) : null);
  meta.created = created && !Number.isNaN(created.getTime()) ? created : null;
  if (meta.created) info.put('CreationDate', pdfDoc.newString(pdfDateUtc(meta.created)));
  else info.delete('CreationDate');
  info.put('ModDate', pdfDoc.newString(pdfDateUtc(meta.modified)));
  if (has(info.get('Trapped')) && !info.get('Trapped').isName()) info.delete('Trapped');
  attachXmp(pdfDoc, buildXmp(meta, conformance));
  const lost = xmp ? [...new Set([...xmp.text.matchAll(/xmlns:[\w-]+\s*=\s*["']([^"']*)["']/g)].map((m) => m[1]))].filter((uri) => !Object.values(XMP_NAMESPACES).includes(uri) && !/rdf-syntax|adobe:ns:meta/.test(uri)) : [];
  return { meta, lost };
}

function attachXmp(pdfDoc, text) {
  const dict = pdfDoc.newDictionary();
  dict.put('Type', pdfDoc.newName('Metadata'));
  dict.put('Subtype', pdfDoc.newName('XML'));
  core.getCatalog(pdfDoc).put('Metadata', pdfDoc.addRawStream(Buffer.from(text, 'utf8'), dict));
}

function writeOutputIntent(pdfDoc) {
  const profile = pdfDoc.newDictionary();
  profile.put('N', 3);
  const oi = pdfDoc.newDictionary();
  oi.put('Type', pdfDoc.newName('OutputIntent'));
  oi.put('S', pdfDoc.newName('GTS_PDFA1'));
  oi.put('OutputConditionIdentifier', pdfDoc.newString('sRGB IEC61966-2.1'));
  oi.put('Info', pdfDoc.newString('sRGB IEC61966-2.1'));
  oi.put('RegistryName', pdfDoc.newString('http://www.color.org'));
  oi.put('DestOutputProfile', pdfDoc.addStream(buildSrgbProfile(), profile));
  const list = pdfDoc.newArray();
  list.push(pdfDoc.addObject(oi));
  core.getCatalog(pdfDoc).put('OutputIntents', list);
}

/** Gambar tampilan komentar ke isi halaman (posisinya dihitung seperti pembaca PDF, bagian 12.5.5 spesifikasi). */
function drawAnnotation(pdfDoc, pageObj, annot) {
  const ap = currentAppearance(annot);
  const rect = numbersOf(annot.get('Rect'));
  const box = ap ? numbersOf(ap.get('BBox')) : [];
  if (box.length !== 4 || rect.length !== 4) return false;
  const m = matrixOf(ap.get('Matrix'));
  const corners = [[box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const [x0, y0, w, h] = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
  if (!(w > 0) || !(h > 0)) return false;
  const sx = Math.abs(rect[2] - rect[0]) / w;
  const sy = Math.abs(rect[3] - rect[1]) / h;
  ap.put('Type', pdfDoc.newName('XObject'));
  ap.put('Subtype', pdfDoc.newName('Form'));
  const name = core.addPageResource(pdfDoc, pageObj, 'XObject', ap, 'PSAnnot');
  const opacity = nameOf(annot.get('Subtype')) !== 'Highlight' && numberOf(annot.get('CA'), 1) < 1 && !has(ap.get('Group')) ? `/${core.addOpacityState(pdfDoc, pageObj, numberOf(annot.get('CA'), 1))} gs ` : '';
  core.appendOverlayStream(pdfDoc, pageObj, `${opacity}${[sx, 0, 0, sy, Math.min(rect[0], rect[2]) - x0 * sx, Math.min(rect[1], rect[3]) - y0 * sy].map(num).join(' ')} cm /${name} Do`);
  return true;
}

const removeFromArray = (pdfDoc, owner, key, keep) => {
  const next = pdfDoc.newArray();
  listOf(owner.get(key)).filter(keep).forEach((v) => next.push(v));
  if (next.length) owner.put(key, next);
  else owner.delete(key);
};

/** Versi isi halaman yang hanya berisi teks tak terlihat, supaya halaman yang digambar ulang tetap bisa dicari dan disalin. */
function createTextOnlyWriter(pdfDoc) {
  const KEEP = new Set(['q', 'Q', 'cm', 'ET', 'Tf', 'Td', 'TD', 'Tm', 'T*', 'Tc', 'Tw', 'Tz', 'TL', 'Ts', 'BMC', 'BDC', 'EMC', 'MP', 'DP']);
  const SHOW = new Set(['Tj', 'TJ', "'", '"']);
  const forms = new Map();
  let lostType3 = false;

  function rewrite(bytes, resources) {
    const out = [];
    const used = new Map();
    const stack = [];
    let type3 = false;
    readOperations(bytes, (op) => {
      const raw = () => out.push(bytes.subarray(op.start, op.end), Buffer.from('\n'));
      if (op.op === 'q') stack.push(type3);
      if (op.op === 'Q') type3 = stack.pop() ?? type3;
      if (op.op === 'BT') out.push(Buffer.from('BT 3 Tr\n'));
      else if (op.op === 'Tf') {
        // Huruf Type3 tetap tergambar walau mode teksnya "tak terlihat", jadi tidak bisa ikut disimpan.
        type3 = has(resources) && nameOf(getFrom(resources.get('Font', op.args[0]?.v), 'Subtype')) === 'Type3';
        raw();
      } else if (KEEP.has(op.op)) raw();
      else if (SHOW.has(op.op)) {
        if (type3) lostType3 = true;
        else raw();
      } else if (op.op === 'Do') {
        const name = op.args.at(-1)?.v;
        const object = has(resources) ? resources.get('XObject', name) : null;
        if (!has(object) || nameOf(object.get('Subtype')) !== 'Form') return;
        used.set(name, form(object, resources));
        raw();
      }
    });
    const next = pdfDoc.newDictionary();
    if (has(resources)) for (const key of ['Font', 'Properties']) if (has(resources.get(key))) next.put(key, resources.get(key));
    const objects = pdfDoc.newDictionary();
    used.forEach((v, k) => objects.put(k, v));
    next.put('XObject', objects);
    return { bytes: Buffer.concat(out), resources: next };
  }

  function form(ref, parentRes) {
    const key = objectKey(ref);
    if (forms.has(key)) return forms.get(key);
    const dict = copyDict(pdfDoc, ref, ['Filter', 'DecodeParms', 'Length', 'Group', 'Resources']);
    const out = pdfDoc.addStream('', dict);
    forms.set(key, out);
    const content = rewrite(streamBytes(ref), has(ref.get('Resources')) ? ref.get('Resources') : parentRes);
    out.put('Resources', content.resources);
    out.writeStream(content.bytes);
    return out;
  }

  return { rewrite, lostText: () => lostType3 };
}

/** PDF/A-1 melarang transparansi: gambar ulang halaman sebagai foto 200 dpi, teksnya disimpan sebagai lapisan tak terlihat. */
function flattenTransparentPage(mupdf, pdfDoc, pageIndex, writer) {
  const page = pdfDoc.loadPage(pageIndex);
  let pix = null;
  let picture = null;
  try {
    const pageObj = pdfDoc.findPage(pageIndex);
    const frame = core.getPageFrame(mupdf, page);
    const scale = Math.min(200 / 72, 6000 / Math.max(frame.width, frame.height));
    pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, false);
    picture = new mupdf.Image(pix.asJPEG(92, false));
    const ref = pdfDoc.addImage(picture);
    const text = writer.rewrite(pageContentBytes(pageObj), pageObj.getInheritable('Resources'));
    pageObj.put('Contents', pdfDoc.addStream(text.bytes, {}));
    pageObj.put('Resources', text.resources);
    pageObj.delete('Group');
    const name = core.addPageResource(pdfDoc, pageObj, 'XObject', ref, 'PSPage');
    core.appendOverlayStream(pdfDoc, pageObj, core.imageOps(name, { x: 0, y: 0, w: frame.width, h: frame.height }), { frame, under: true });
  } finally {
    destroyQuietly(picture, pix, page);
  }
}

/** Lebar huruf TrueType tertanam yang tidak cocok dengan PDF diperbaiki di program hurufnya, sehingga tata letak tidak bergeser. */
function repairFonts(mupdf, pdfDoc, usages, { unicode }) {
  let widths = 0;
  let maps = 0;
  for (const info of usages.values()) {
    if (info.subtype === 'Type3' || !info.embedded) continue;
    try {
      const trace = traceFont(mupdf, info.font, info);
      if (info.programKey === 'FontFile2' && trace.some((t) => t.gid > 0 && t.declared !== null && Math.abs(t.declared - t.actual) > 1.1)) {
        const sfnt = parseSfnt(streamBytes(info.program));
        const hhea = Buffer.from(sfnt.tables.get('hhea'));
        hhea.writeUInt16BE(sfnt.numGlyphs, 34);
        const tables = new Map([...sfnt.tables, ['hhea', hhea], ['hmtx', buildHmtx(sfnt, new Map(trace.filter((t) => t.gid > 0 && t.declared !== null).map((t) => [t.gid, t.declared])))]]);
        const program = writeSfnt(tables);
        info.program.put('Length1', program.length);
        info.program.writeStream(program);
        widths++;
      }
      if (unicode && !has(info.font.get('ToUnicode')) && trace.every((t) => t.code !== null)) {
        info.font.put('ToUnicode', toUnicodeStream(pdfDoc, trace.map((t) => [t.code, t.unicodes]), codeLength(info)));
        maps++;
      }
      // Huruf berbendera "simbolik" yang sebenarnya memakai WinAnsi: benderanya yang salah, bukan pengodeannya.
      const flags = numberOf(info.descriptor.get('Flags'));
      const encoding = info.font.get('Encoding');
      const base = nameOf(encoding) || (has(encoding) ? nameOf(encoding.get('BaseEncoding')) : '');
      if (info.subtype === 'TrueType' && (flags & 4 || !(flags & 32)) && ['WinAnsiEncoding', 'MacRomanEncoding'].includes(base)) info.descriptor.put('Flags', (flags & ~4) | 32);
      if (info.subtype === 'Type0' && info.innerType === 'CIDFontType2' && !has(info.inner.get('CIDToGIDMap'))) info.inner.put('CIDToGIDMap', pdfDoc.newName('Identity'));
    } catch {
      // Huruf yang tidak terbaca dilaporkan pemeriksa sebagai pelanggaran.
    }
  }
  return { widths, maps };
}

/** Gambar JPEG 2000 yang tidak memenuhi syarat disimpan ulang tanpa kehilangan piksel. */
function reencodeImage(mupdf, pdfDoc, ref) {
  let image = null;
  let pix = null;
  let rgb = null;
  try {
    image = pdfDoc.loadImage(ref);
    pix = image.toPixmap();
    const gray = pix.getColorSpace()?.isGray();
    const target = gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB;
    rgb = pix.getAlpha() || !(gray || pix.getColorSpace()?.isRGB()) ? pix.convertToColorSpace(target, false) : pix;
    const row = rgb.getWidth() * (gray ? 1 : 3);
    const stride = rgb.getStride();
    const px = Buffer.from(rgb.getPixels());
    const bytes = stride === row ? px : Buffer.concat(Array.from({ length: rgb.getHeight() }, (_, y) => px.subarray(y * stride, y * stride + row)));
    ['Filter', 'DecodeParms', 'Decode', 'SMaskInData'].forEach((k) => ref.delete(k));
    ref.put('ColorSpace', pdfDoc.newName(gray ? 'DeviceGray' : 'DeviceRGB'));
    ref.put('BitsPerComponent', 8);
    ref.writeStream(bytes);
  } finally {
    destroyQuietly(rgb === pix ? null : rgb, pix, image);
  }
}

function layerVisibility(pdfDoc) {
  const layers = core.getCatalog(pdfDoc).get('OCProperties');
  const all = has(layers) ? listOf(layers.get('OCGs')) : [];
  const config = has(layers) ? layers.get('D') : null;
  const offByDefault = has(config) && nameOf(config.get('BaseState')) === 'OFF';
  const on = new Set(has(config) ? listOf(config.get('ON')).map(refKey) : []);
  const off = new Set(has(config) ? listOf(config.get('OFF')).map(refKey) : []);
  return all.map((ocg) => ({ name: textOf(ocg.get('Name')) || 'Tanpa nama', visible: offByDefault ? on.has(refKey(ocg)) : !off.has(refKey(ocg)), ref: ocg }));
}

/**
 * Buat salinan PDF/A. File hasil selalu diperiksa ulang; pernyataan PDF/A hanya ditulis bila tidak ada pelanggaran
 * yang tersisa, sehingga file tidak pernah mengaku patuh padahal tidak.
 */
async function convertToPdfA(payload = {}, onProgress) {
  const { filePath, password = '', outputPath = null } = payload;
  const conformance = String(payload.conformance || '2b').toLowerCase();
  const changes = [];
  const losses = new Set();
  const note = (text) => void (changes.includes(text) || changes.push(text));
  /** Catatan tentang isi, fungsi, atau tampilan yang tidak lagi seperti aslinya. */
  const lose = (text) => {
    note(text);
    losses.add(text);
  };
  let pdfDoc = null;
  let check = null;
  try {
    if (!CONFORMANCES.includes(conformance)) throw new ProductionError('Pilih PDF/A-1b, 2b, 2u, atau 3b. Tingkat lain belum didukung.', 'INVALID_OPTION');
    const part = Number(conformance[0]);
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    const pageCount = requirePages(pdfDoc);
    const catalog = core.getCatalog(pdfDoc);
    const warnings = [];
    const hidden = layerVisibility(pdfDoc).filter((l) => !l.visible);
    if (part === 1 && hidden.length) throw new ProductionError(`PDF/A-1b tidak mengenal layer, sedangkan dokumen ini punya layer tersembunyi (${hidden.map((l) => l.name).slice(0, 4).join(', ')}) yang akan ikut tampil. Pakai PDF/A-2b, atau ratakan layernya dulu.`, 'LAYERS');
    if (core.hasDigitalSignatures(pdfDoc)) warnings.push(core.SIGNED_BROKEN_WARNING);
    if (core.isEncrypted(pdfDoc)) lose('Password dan pembatasan dokumen dilepas, karena PDF/A tidak boleh terenkripsi.');

    // --- formulir & tampilan komentar ---
    onProgress?.({ current: 0, total: pageCount, stage: 'prepare', message: 'Menyiapkan dokumen' });
    let widgetCount = 0;
    let emptySignatures = 0;
    for (let i = 0; i < pageCount; i++) {
      const annots = listOf(pdfDoc.findPage(i).get('Annots')).filter((a) => a.isDictionary());
      if (annots.some((a) => !has(a.get('AP', 'N')) && !['Link', 'Popup'].includes(nameOf(a.get('Subtype')))) || isTrue(catalog.get('AcroForm', 'NeedAppearances'))) {
        const page = pdfDoc.loadPage(i);
        try {
          page.update(); // MuPDF membuatkan tampilan yang belum tersimpan
        } finally {
          destroyQuietly(page);
        }
      }
      const isEmptySignature = (a) => nameOf(a.get('Subtype')) === 'Widget' && nameOf(a.getInheritable('FT')) === 'Sig' && !a.getInheritable('V').isDictionary();
      const empty = annots.filter(isEmptySignature);
      if (empty.length) {
        // Kolom tanda tangan kosong digambar MuPDF sebagai cap "SIGN" yang bukan isi dokumen.
        removeFromArray(pdfDoc, pdfDoc.findPage(i), 'Annots', (a) => !isEmptySignature(a));
        emptySignatures += empty.length;
      }
      widgetCount += annots.filter((a) => nameOf(a.get('Subtype')) === 'Widget').length - empty.length;
    }
    if (widgetCount) {
      pdfDoc.bake(false, true);
      lose(`${widgetCount} kolom formulir diratakan: isinya tetap tampak, tetapi tidak bisa diisi lagi.`);
    }
    if (emptySignatures) lose(`${emptySignatures} kolom tanda tangan yang masih kosong dihapus.`);
    if (has(catalog.get('AcroForm'))) {
      if (has(catalog.get('AcroForm', 'XFA'))) lose('Data formulir dari Adobe LiveCycle dihapus; yang tampil di halaman tetap ada.');
      catalog.delete('AcroForm');
    }

    // --- aksi, objek terlarang ---
    let actions = 0;
    let lzw = 0;
    const specs = [];
    const groups = [];
    const forbidden = (dict, key) => {
      if (isForbiddenAction(dict.get(key))) {
        dict.delete(key);
        actions++;
      }
    };
    if (has(catalog.get('Names', 'JavaScript'))) {
      catalog.get('Names').delete('JavaScript');
      actions++;
    }
    forEachReachable(pdfDoc, (dict) => {
      ['A', 'PA', 'Next', 'OpenAction'].forEach((key) => has(dict.get(key)) && forbidden(dict, key));
      if (has(dict.get('AA')) && dict.get('AA').isDictionary()) {
        dict.delete('AA');
        actions++;
      }
      if (has(dict.get('EF')) && dict.get('EF').isDictionary()) specs.push(dict);
      if (!dict.isStream()) return;
      if (filtersOf(dict).includes('LZWDecode')) {
        dict.writeStream(streamBytes(dict));
        lzw++;
      }
      ['OPI', 'Alternates'].forEach((k) => has(dict.get(k)) && dict.delete(k));
      if (isTrue(dict.get('Interpolate'))) dict.delete('Interpolate');
      if (isTransparencyGroup(dict)) groups.push(dict);
    });
    if (actions) lose(`${actions} aksi otomatis atau JavaScript yang dilarang PDF/A dihapus.`);
    if (lzw) note(`${lzw} data berkompresi LZW disimpan ulang dengan kompresi yang diizinkan.`);
    ['Requirements', 'NeedsRendering', 'Perms', 'Collection'].forEach((k) => catalog.delete(k));
    if (has(catalog.get('Names', 'AlternatePresentations'))) catalog.get('Names').delete('AlternatePresentations');

    // --- lampiran ---
    if (specs.length) await convertAttachments({ mupdf, pdfDoc, specs, part, lose });

    // --- layer ---
    const layers = catalog.get('OCProperties');
    if (has(layers) && part === 1) {
      catalog.delete('OCProperties');
      lose('Pengaturan layer dihapus; semua layer memang sedang tampil.');
    } else if (has(layers)) {
      [layers.get('D'), ...listOf(layers.get('Configs'))].filter(has).forEach((config, i) => {
        if (!textOf(config.get('Name'))) config.put('Name', pdfDoc.newString(`Susunan ${i + 1}`));
        config.delete('AS');
        const order = config.get('Order');
        if (!has(order)) return;
        const listed = new Set();
        const collect = (arr) => listOf(arr).forEach((v) => (v.isArray() ? collect(v) : listed.add(refKey(v))));
        collect(order);
        listOf(layers.get('OCGs')).filter((g) => !listed.has(refKey(g))).forEach((g) => order.push(g));
      });
    }

    // --- telusuri isi ---
    const usage = createFontUsage();
    const seen = { cmyk: false, inks: false, jpx: new Map(), states: new Map(), transparentPages: new Set(), icc: new Map(), noResources: new Map(), transparentAnnots: new Set() };
    const inspect = {
      text: usage.text,
      color(space) {
        const root = space.kind === 'Indexed' ? space.base : space;
        if ((root.base || root).kind === 'DeviceCMYK') seen.cmyk = true;
        if (undescribedInks(root).length) seen.inks = true;
        for (const s of [root, root.base]) if (s?.kind === 'ICCBased') seen.icc.set(objectKey(s.obj.get(1)), { ref: s.obj.get(1), n: s.n });
      },
      extGState(gs, page) {
        seen.states.set(objectKey(gs), gs);
        if (hasTransparentState(gs)) seen.transparentPages.add(page);
      },
      image({ ref, page }) {
        if (!ref) return;
        if (filtersOf(ref).includes('JPXDecode')) seen.jpx.set(objectKey(ref), ref);
        if (has(ref.get('SMask')) && nameOf(ref.get('SMask')) !== 'None') seen.transparentPages.add(page);
      },
      noResources: (ref) => seen.noResources.set(objectKey(ref), ref),
    };
    const pageAnnots = (i) => listOf(pdfDoc.findPage(i).get('Annots')).filter((a) => a.isDictionary());
    const isTransparentAnnot = (annot) => {
      const ap = currentAppearance(annot);
      if (numberOf(annot.get('CA'), 1) < 1) return true;
      return Boolean(ap) && (isTransparencyGroup(ap) || entriesOf(ap.get('Resources', 'ExtGState')).some(([, gs]) => hasTransparentState(gs)));
    };
    const allowed = new Set(part === 1 ? ANNOTS_PART1 : ANNOTS_PART2);
    const counts = { drawn: 0, dropped: 0, hidden: 0, printable: 0 };
    for (let i = 0; i < pageCount; i++) {
      const pageObj = pdfDoc.findPage(i);
      pageObj.delete('PresSteps');
      const remove = new Set();
      for (const annot of pageAnnots(i)) {
        const type = nameOf(annot.get('Subtype'));
        const flags = numberOf(annot.get('F'));
        if (type === 'Popup') continue;
        if (flags & (1 | 2 | 32)) {
          remove.add(objectKey(annot));
          counts.hidden++;
        } else if (!allowed.has(type) || (type !== 'Link' && part === 1 && isTransparentAnnot(annot))) {
          if (type !== 'Link' && drawAnnotation(pdfDoc, pageObj, annot)) counts.drawn++;
          else counts.dropped++;
          remove.add(objectKey(annot));
        } else {
          if (!(flags & 4) && type !== 'Link') counts.printable++;
          annot.put('F', (flags | 4) & ~256);
          const ap = annot.get('AP');
          const normal = currentAppearance(annot);
          if (normal) {
            const only = pdfDoc.newDictionary();
            only.put('N', normal);
            annot.put('AP', only);
            annot.delete('AS');
          } else if (has(ap)) annot.delete('AP');
        }
      }
      if (remove.size) {
        removeFromArray(pdfDoc, pageObj, 'Annots', (a) => !remove.has(objectKey(a)) && !(nameOf(a.get('Subtype')) === 'Popup' && has(a.get('Parent')) && remove.has(objectKey(a.get('Parent')))));
      }
    }
    if (counts.drawn) lose(`${counts.drawn} komentar dijadikan bagian tetap dari halaman karena jenis atau transparansinya tidak diizinkan PDF/A-${part}.`);
    if (counts.dropped) lose(`${counts.dropped} objek interaktif (media, 3D, atau sejenisnya) tanpa tampilan dihapus.`);
    if (counts.hidden) lose(`${counts.hidden} komentar tersembunyi dihapus, karena PDF/A tidak mengizinkan isi tersembunyi.`);
    if (counts.printable) lose(`${counts.printable} komentar yang tadinya tidak ikut dicetak sekarang ikut tercetak.`);
    await inspectContents(pdfDoc, inspect, onProgress);

    // --- gambar, status grafis, warna ---
    for (const gs of seen.states.values()) {
      ['TR', 'HTP'].forEach((k) => gs.delete(k));
      if (has(gs.get('TR2')) && nameOf(gs.get('TR2')) !== 'Default') gs.delete('TR2');
      if (has(gs.get('RI')) && !INTENTS.has(nameOf(gs.get('RI')))) gs.delete('RI');
    }
    let jpx = 0;
    for (const ref of seen.jpx.values()) {
      if (part > 1 && !jpxProblem(rawStreamBytes(ref))) continue;
      try {
        reencodeImage(mupdf, pdfDoc, ref);
        jpx++;
      } catch {
        // Tetap dilaporkan pemeriksa sebagai pelanggaran.
      }
    }
    if (jpx) note(`${jpx} gambar JPEG 2000 disimpan ulang dengan kompresi yang diizinkan, tanpa penurunan mutu.`);
    for (const { ref, n } of seen.icc.values()) {
      if (n !== 3 || !iccProblem(streamBytes(ref), n, part)) continue;
      ref.writeStream(buildSrgbProfile());
      lose('Profil warna yang tidak diizinkan diganti sRGB; warna bisa sedikit bergeser.');
    }
    const oldIntent = readOutputIntent(pdfDoc, part);
    if (!(oldIntent.found && !oldIntent.problem && oldIntent.n === 3)) {
      writeOutputIntent(pdfDoc);
      note(oldIntent.found ? 'Profil keluaran diganti sRGB.' : 'Profil warna sRGB ditambahkan.');
    }
    if (seen.cmyk || seen.inks) {
      const notes = createNotes();
      const converter = createColorConverter({ mupdf, pdfDoc, mode: 'rgb', inPlace: true, deviceCmykOnly: true, notes });
      for (let i = 0; i < pageCount; i++) {
        converter.convertPage(i);
        await breathe();
      }
      warnings.push(...notes.list);
      lose('Warna CMYK tanpa profil atau tinta khusus tanpa keterangan dikonversi ke RGB. Untuk keperluan cetak offset, simpan juga file aslinya.');
    }
    for (const ref of seen.noResources.values()) if (!has(ref.get('Resources'))) ref.put('Resources', pdfDoc.newDictionary());

    // --- transparansi (PDF/A-1) ---
    if (part === 1) {
      const writer = createTextOnlyWriter(pdfDoc);
      const pages = sortedPages(seen.transparentPages);
      for (const page of pages) {
        onProgress?.({ current: page, total: pageCount, stage: 'flatten', message: `Meratakan transparansi halaman ${page}` });
        flattenTransparentPage(mupdf, pdfDoc, page - 1, writer);
        await breathe();
      }
      if (pages.length) lose(`Transparansi di halaman ${pages.slice(0, 20).join(', ')}${pages.length > 20 ? ', …' : ''} diratakan menjadi gambar 200 dpi; teksnya tetap bisa dicari. PDF/A-2b menjaga halaman itu tetap vektor.`);
      if (writer.lostText()) warnings.push('Sebagian teks di halaman yang diratakan memakai huruf Type3, jadi bagian itu tidak bisa dicari lagi.');
      groups.forEach((ref) => ref.delete('Group'));
      for (let i = 0; i < pageCount; i++) if (isTransparencyGroup(pdfDoc.findPage(i))) pdfDoc.findPage(i).delete('Group');
      if (pages.length) {
        usage.fonts.clear();
        await inspectContents(pdfDoc, { text: usage.text });
      }
    }

    // --- huruf ---
    onProgress?.({ current: pageCount, total: pageCount, stage: 'fonts', message: 'Menanamkan huruf' });
    const fonts = embedFonts(mupdf, pdfDoc, [...usage.fonts].filter(([, info]) => info.visible || conformance === '2u'), { includeForm: false });
    // Huruf standar memang selalu digambar dengan padanan Windows-nya, jadi tampilannya tidak berubah.
    const restyled = fonts.embedded.some((f) => !f.exact && !/^(helvetica|arial|times|courier|symbol|zapfdingbats)/i.test(f.name));
    if (fonts.embedded.length) (restyled ? lose : note)(`Huruf ditanamkan: ${fonts.embedded.map((f) => (f.exact ? f.name : `${f.name} (diganti ${f.replacement})`)).join(', ')}.`);
    const refreshed = new Map([...usage.fonts].map(([key, info]) => [key, { ...info, ...describeFont(info.font) }]));
    const repaired = repairFonts(mupdf, pdfDoc, refreshed, { unicode: conformance === '2u' });
    if (repaired.widths) note(`Data lebar ${repaired.widths} huruf tertanam diselaraskan dengan dokumen.`);
    if (repaired.maps) note(`Peta Unicode ditambahkan ke ${repaired.maps} huruf.`);
    if (part === 1) addSubsetLists(mupdf, pdfDoc, refreshed);
    else for (const info of refreshed.values()) if (has(info.descriptor)) ['CIDSet', 'CharSet'].forEach((k) => info.descriptor.delete(k)); // opsional di PDF/A-2 dan sering tidak lengkap

    // --- metadata & simpan ---
    const hadMetadata = has(core.getCatalog(pdfDoc).get('Metadata'));
    const oldId = pdfDoc.getTrailer().get('ID');
    const { meta, lost } = writeMetadata(pdfDoc, conformance);
    if (lost.length) (lost.some((uri) => !KNOWN_XMP.has(uri)) ? lose : note)('Keterangan tambahan yang disimpan aplikasi asal di dalam file ini tidak ikut dibawa.');
    const added = [!hadMetadata && 'metadata XMP', listOf(oldId).length !== 2 && 'ID dokumen'].filter(Boolean).join(' dan ');
    if (added) note(`${added[0].toUpperCase()}${added.slice(1)} ditambahkan.`);
    const id = pdfDoc.newArray();
    id.push(listOf(oldId).length === 2 ? oldId.get(0) : pdfDoc.newByteString(crypto.randomBytes(16)));
    id.push(pdfDoc.newByteString(crypto.randomBytes(16)));
    pdfDoc.getTrailer().put('ID', id);
    let { bytes } = core.serializePdf(pdfDoc, { encryption: 'none', allowIncremental: false });

    onProgress?.({ current: pageCount, total: pageCount, stage: 'verify', message: 'Memeriksa hasil' });
    check = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
    const violations = await checkPdfA({ mupdf, pdfDoc: check, bytes, conformance });
    const compliant = violations.length === 0;
    if (!compliant) {
      attachXmp(check, buildXmp(meta, null));
      ({ bytes } = core.serializePdf(check, { encryption: 'none', allowIncremental: false }));
      warnings.push(`File tersimpan, tetapi BELUM memenuhi PDF/A-${conformance} (${violations.length} pelanggaran tersisa), jadi tidak diberi tanda PDF/A. Pelanggaran pertama: ${violations[0].message}.`);
    }
    const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, compliant ? `_PDFA-${conformance}` : '_belum-PDFA'));
    core.writeFileAtomically(finalPath, bytes);
    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: bytes.length,
      pageCount,
      standard: compliant ? `PDF/A-${conformance}` : null,
      compliant,
      conformance,
      violations,
      changes,
      losses: [...losses],
      checked: CHECKED_GROUPS,
      notChecked: UNCHECKED_GROUPS,
      embeddedFonts: fonts.embedded,
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (err) {
    return fail(err, 'Gagal mengonversi ke PDF/A.');
  } finally {
    destroyQuietly(check, pdfDoc);
  }
}

/** Lampiran: dihapus di 1b, hanya PDF/A yang dipertahankan di 2b/2u, semuanya dipertahankan di 3b. */
async function convertAttachments({ mupdf, pdfDoc, specs, part, lose }) {
  const catalog = core.getCatalog(pdfDoc);
  const removed = [];
  const kept = [];
  for (const spec of specs) {
    const file = core.readFileSpec(spec);
    if (part === 3 || (part === 2 && (await isPdfAFile(mupdf, file.read())))) kept.push({ spec, file });
    else {
      removed.push(file.fileName);
      spec.delete('EF');
    }
  }
  if (removed.length) {
    lose(`Lampiran dihapus: ${removed.join(', ')}. ${part === 1 ? 'PDF/A-1 tidak menerima lampiran' : 'PDF/A-2 hanya menerima lampiran yang juga PDF/A'}; pakai PDF/A-3b untuk mempertahankannya.`);
    const keep = new Set(kept.map(({ spec }) => objectKey(spec)));
    const tree = entriesFromNameTree(catalog.get('Names', 'EmbeddedFiles')).filter(([, spec]) => keep.has(objectKey(spec)));
    if (has(catalog.get('Names', 'EmbeddedFiles'))) {
      if (!tree.length) catalog.get('Names').delete('EmbeddedFiles');
      else {
        const names = pdfDoc.newArray();
        tree.forEach(([key, spec]) => [key, spec].forEach((v) => names.push(v)));
        const root = pdfDoc.newDictionary();
        root.put('Names', names);
        catalog.get('Names').put('EmbeddedFiles', root);
      }
    }
    const dropAnnot = (a) => nameOf(a.get('Subtype')) !== 'FileAttachment' || has(a.get('FS', 'EF'));
    for (let i = 0; i < pdfDoc.countPages(); i++) {
      const pageObj = pdfDoc.findPage(i);
      const lostAnnots = listOf(pageObj.get('Annots')).filter((a) => !dropAnnot(a));
      lostAnnots.forEach((a) => drawAnnotation(pdfDoc, pageObj, a));
      if (lostAnnots.length) removeFromArray(pdfDoc, pageObj, 'Annots', dropAnnot);
    }
  }
  if (part !== 3 || !kept.length) return;
  const linked = pdfDoc.newArray();
  for (const { spec, file } of kept) {
    if (!has(spec.get('AFRelationship'))) spec.put('AFRelationship', pdfDoc.newName('Unspecified'));
    ['F', 'UF'].forEach((k) => has(spec.get(k)) || spec.put(k, pdfDoc.newString(file.fileName)));
    const stream = has(spec.get('EF', 'UF')) ? spec.get('EF', 'UF') : spec.get('EF', 'F');
    if (has(stream)) {
      if (!has(stream.get('Subtype'))) stream.put('Subtype', pdfDoc.newName(core.mimeTypeOf(file.fileName) || 'application/octet-stream'));
      if (!has(stream.get('Params'))) stream.put('Params', pdfDoc.newDictionary());
      if (!has(stream.get('Params', 'ModDate'))) stream.get('Params').put('ModDate', pdfDoc.newString(pdfDateUtc(new Date())));
    }
    linked.push(spec);
  }
  catalog.put('AF', linked);
}

/** Pasangan [kunci, nilai] sebuah pohon nama; kuncinya tetap objek PDF supaya byte-nya tidak berubah. */
function entriesFromNameTree(node, depth = 0) {
  if (!has(node) || depth > 20) return [];
  const names = listOf(node.get('Names'));
  const own = [];
  for (let i = 0; i + 1 < names.length; i += 2) own.push([names[i], names[i + 1]]);
  return [...own, ...listOf(node.get('Kids')).flatMap((kid) => entriesFromNameTree(kid, depth + 1))];
}

/** PDF/A-1 mewajibkan daftar CID yang ada di huruf sebagian (subset). Dibaca dari program hurufnya, bukan ditebak. */
function addSubsetLists(mupdf, pdfDoc, usages) {
  for (const info of usages.values()) {
    if (info.subtype !== 'Type0' || !info.subset || info.programKey !== 'FontFile2') continue;
    try {
      const sfnt = parseSfnt(streamBytes(info.program));
      const mapRef = info.inner.get('CIDToGIDMap');
      const map = mapRef.isStream() ? streamBytes(mapRef) : null;
      const count = map ? map.length >> 1 : sfnt.numGlyphs;
      const used = new Set(traceFont(mupdf, info.font, info).map((t) => t.gid));
      const bits = Buffer.alloc(Math.ceil(count / 8));
      for (let cid = 0; cid < count; cid++) {
        const gid = map ? map.readUInt16BE(cid * 2) : cid;
        if (cid === 0 || (gid > 0 && (used.has(gid) || glyphData(sfnt, gid).length))) bits[cid >> 3] |= 0x80 >> (cid & 7);
      }
      info.descriptor.put('CIDSet', pdfDoc.addStream(bits, {}));
    } catch {
      // Dilaporkan pemeriksa bila daftarnya tetap tidak ada.
    }
  }
}

// ============================================================================
// 8. PREFLIGHT
// ============================================================================
const PAPER_SIZES = [['A3', 297, 420], ['A4', 210, 297], ['A5', 148, 210], ['A6', 105, 148], ['B5', 176, 250], ['Letter', 215.9, 279.4], ['Legal', 215.9, 355.6], ['F4', 215, 330], ['F4', 210, 330]];

function paperLabel(width, height) {
  const size = `${Math.round(width)}×${Math.round(height)} mm`;
  const [short, long] = [Math.min(width, height), Math.max(width, height)];
  const known = PAPER_SIZES.find(([, w, h]) => Math.abs(w - short) <= 1.2 && Math.abs(h - long) <= 1.2);
  return known ? `${known[0]} ${width > height ? 'mendatar' : 'tegak'} (${size})` : size;
}

/** True bila dokumen memuat skrip sungguhan. OpenAction yang hanya membuka halaman tertentu bukan JavaScript. */
function findActions(pdfDoc) {
  const types = new Set();
  if (entriesFromNameTree(core.getCatalog(pdfDoc).get('Names', 'JavaScript')).length) types.add('JavaScript');
  forEachReachable(pdfDoc, (dict) => {
    const type = nameOf(dict.get('S'));
    if (type === 'JavaScript' || type === 'Launch') types.add(type);
  });
  return types;
}

const pageBox = (pageObj, key) => {
  const box = numbersOf(pageObj.getInheritable(key));
  return box.length === 4 ? [Math.min(box[0], box[2]), Math.min(box[1], box[3]), Math.max(box[0], box[2]), Math.max(box[1], box[3])] : null;
};
const intersect = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const mediaBoxOf = (pageObj) => pageBox(pageObj, 'MediaBox') || [0, 0, 612, 792];

async function runPreflightAudit(payload = {}, onProgress) {
  const { filePath, password = '' } = payload;
  let pdfDoc = null;
  try {
    const minImageDpi = core.clamp(core.finiteOr(payload.minImageDpi, 150), 1, 2400);
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
    const pageCount = requirePages(pdfDoc);
    const catalog = core.getCatalog(pdfDoc);
    const encrypted = core.isEncrypted(pdfDoc);
    const issues = new Map();
    const report = (severity, rule, title, message, page = null) => {
      if (!issues.has(rule)) issues.set(rule, { severity, rule, title, message, pages: new Set() });
      if (page) (Array.isArray(page) || page instanceof Set ? [...page] : [page]).forEach((n) => issues.get(rule).pages.add(n));
    };

    // --- isi halaman ---
    const usage = createFontUsage();
    const colorSpaces = new Map();
    const families = { rgb: new Set(), spot: new Set(), names: new Set() };
    const images = new Map();
    const transparentPages = new Set();
    const hairlines = { pages: new Set(), thinnest: Infinity };
    let inlineCount = 0;
    await inspectContents(
      pdfDoc,
      {
        text: usage.text,
        color(space, { page, mask }) {
          if (mask) return; // mask transparansi tidak tercetak sebagai warna
          if (!colorSpaces.has(space.label)) colorSpaces.set(space.label, new Set());
          colorSpaces.get(space.label).add(page);
          const root = space.kind === 'Indexed' ? space.base : space;
          if (isSpot(root)) {
            families.spot.add(page);
            root.names.forEach((n) => families.names.add(n));
          } else if (root.family === 'rgb' || root.family === 'lab') families.rgb.add(page);
        },
        image({ ref, inline, matrix, page, mask }) {
          const width = inline ? inline.dict.get('Width')?.v : numberOf(ref.get('Width'));
          const height = inline ? inline.dict.get('Height')?.v : numberOf(ref.get('Height'));
          if (!mask && ref && has(ref.get('SMask')) && nameOf(ref.get('SMask')) !== 'None') transparentPages.add(page);
          const [w, h] = [Math.hypot(matrix[0], matrix[1]) / 72, Math.hypot(matrix[2], matrix[3]) / 72];
          const dpi = w > 0 && h > 0 && width > 0 && height > 0 ? Math.min(width / w, height / h) : Infinity;
          const key = inline ? `sebaris-${++inlineCount}` : objectKey(ref);
          if (!images.has(key)) images.set(key, { dpi: Infinity, pages: new Set() });
          const entry = images.get(key);
          if (dpi < entry.dpi) entry.dpi = dpi;
          if (dpi < minImageDpi && width * height > 16) entry.pages.add(page);
        },
        stroke(width, page) {
          if (width >= 0.25) return;
          hairlines.pages.add(page);
          hairlines.thinnest = Math.min(hairlines.thinnest, width);
        },
        extGState: (gs, page) => hasTransparentState(gs) && transparentPages.add(page),
        missing: (kind, name, page) => report('error', 'missing-resource', 'Bagian halaman tidak ditemukan', `Isi halaman merujuk ${kind} "${name}" yang tidak ada di file, jadi sebagian isi tidak tampil.`, page),
      },
      onProgress
    );

    // --- halaman ---
    const sizes = new Map();
    const boxes = { outside: new Set(), noTrim: new Set(), thinBleed: new Set() };
    const hiddenAnnots = new Set();
    let totalAnnots = 0;
    let totalWidgets = 0;
    for (let i = 0; i < pageCount; i++) {
      const pageObj = pdfDoc.findPage(i);
      const page = pdfDoc.loadPage(i);
      let bounds;
      try {
        bounds = page.getBounds();
      } finally {
        destroyQuietly(page);
      }
      const [width, height] = [bounds[2] - bounds[0], bounds[3] - bounds[1]].map((v) => (v * 25.4) / 72);
      const label = paperLabel(width, height);
      if (!sizes.has(label)) sizes.set(label, { label, widthMm: Math.round(width * 10) / 10, heightMm: Math.round(height * 10) / 10, pages: [] });
      sizes.get(label).pages.push(i + 1);
      const media = mediaBoxOf(pageObj);
      const [trim, bleed] = [pageBox(pageObj, 'TrimBox'), pageBox(pageObj, 'BleedBox')];
      for (const box of [trim, bleed, pageBox(pageObj, 'CropBox')]) if (box && intersect(box, media).some((v, k) => Math.abs(v - box[k]) > 0.5)) boxes.outside.add(i + 1);
      if (!trim) boxes.noTrim.add(i + 1);
      else {
        const area = bleed || media;
        if (Math.min(trim[0] - area[0], trim[1] - area[1], area[2] - trim[2], area[3] - trim[3]) < 8.4) boxes.thinBleed.add(i + 1);
      }
      for (const annot of listOf(pageObj.get('Annots'))) {
        if (!annot.isDictionary()) continue;
        const type = nameOf(annot.get('Subtype'));
        if (type === 'Link' || type === 'Popup') continue;
        if (type === 'Widget') totalWidgets++;
        else totalAnnots++;
        if (numberOf(annot.get('F')) & (2 | 32)) hiddenAnnots.add(i + 1);
      }
    }

    // --- huruf ---
    const fonts = [];
    for (const info of usage.fonts.values()) {
      const pages = sortedPages(info.pages);
      fonts.push({ name: info.name, type: info.type, embedded: info.embedded, subset: info.subset, pages });
      if (!info.embedded && info.visible) report('error', 'font-embedded', 'Huruf tidak tertanam', '', info.pages);
      if (info.subtype === 'Type3') continue;
      try {
        const trace = traceFont(mupdf, info.font, info);
        if (info.embedded && info.visible && trace.some((t) => !(t.gid > 0) && t.unicodes[0] !== 0x20 && t.unicodes[0] !== 0xa0)) report('error', 'font-glyph', 'Karakter tanpa bentuk huruf', `Huruf "${info.name}" tidak memuat semua karakter yang dipakai, jadi sebagian teks tampil kosong atau berupa kotak.`, info.pages);
        if (trace.some((t) => !(t.unicodes[0] > 0) || t.unicodes[0] === 0xfffd)) report('warning', 'font-unicode', 'Teks tidak bisa disalin dengan benar', `Huruf "${info.name}" tidak punya peta karakter lengkap, jadi teksnya tidak bisa dicari atau disalin dengan benar.`, info.pages);
      } catch {
        report('error', 'font-broken', 'Data huruf rusak', `Data huruf "${info.name}" tidak bisa dibaca.`, info.pages);
      }
    }
    const unembedded = [...new Set(fonts.filter((f) => !f.embedded).map((f) => f.name))];
    const embeddedNames = new Set(fonts.filter((f) => f.embedded).map((f) => f.name));
    if (issues.has('font-embedded')) issues.get('font-embedded').message = `${unembedded.join(', ')}. Huruf bisa berubah di komputer atau mesin cetak lain. Pakai "Tanam huruf" untuk memperbaikinya.`;

    // --- dokumen ---
    const actions = findActions(pdfDoc);
    const hasJavaScript = actions.has('JavaScript');
    const hasOutputIntent = listOf(catalog.get('OutputIntents')).length > 0;
    const hasMetadataStream = has(catalog.get('Metadata'));
    const layers = layerVisibility(pdfDoc).map(({ name, visible }) => ({ name, visible }));
    const version = pdfDoc.getVersion();
    const pageSizes = [...sizes.values()];
    const low = [...images.values()].filter((v) => v.pages.size);
    const lowestDpi = Math.min(Infinity, ...[...images.values()].map((v) => v.dpi));
    if (low.length) report('warning', 'image-resolution', 'Gambar beresolusi rendah', `${low.length} gambar di bawah ${minImageDpi} dpi (terendah ${Math.round(Math.min(...low.map((v) => v.dpi)))} dpi) dan bisa tampak kabur saat dicetak.`, low.flatMap((v) => [...v.pages]));
    if (hairlines.pages.size) report('warning', 'hairline', 'Garis terlalu tipis', `Ada garis setipis ${round3(hairlines.thinnest)} pt. Garis di bawah 0,25 pt bisa hilang di mesin cetak.`, hairlines.pages);
    if (families.rgb.size) report('info', 'color-rgb', 'Warna RGB', 'Percetakan offset biasanya meminta CMYK. Warna RGB akan bergeser saat dikonversi mesin cetak.', families.rgb);
    if (families.spot.size) report('info', 'color-spot', 'Warna spot', `Dokumen memakai tinta khusus: ${[...families.names].slice(0, 8).join(', ')}. Pastikan percetakan menyediakannya.`, families.spot);
    if (transparentPages.size) report('info', 'transparency', 'Transparansi', 'Halaman ini memakai transparansi. Mesin cetak lama dan PDF/A-1 tidak mendukungnya.', transparentPages);
    if (hasJavaScript) report('warning', 'javascript', 'JavaScript', 'Dokumen memuat skrip. Skrip dilarang di PDF/A dan sering diblokir aplikasi lain.');
    if (actions.has('Launch')) report('warning', 'launch', 'Menjalankan program lain', 'Dokumen memuat tautan yang membuka program atau file di komputer.');
    if (encrypted) report('warning', 'encryption', 'Dokumen terenkripsi', 'Percetakan dan sistem arsip umumnya menolak file yang diberi password.');
    if (version >= 20) report('info', 'version', `PDF ${version / 10}`, 'Versi PDF ini belum didukung semua aplikasi dan mesin cetak.');
    if (pageSizes.length > 1) report('info', 'page-size', 'Ukuran halaman berbeda-beda', pageSizes.map((s) => `${s.label}: ${s.pages.length} halaman`).join('; '), pageSizes.slice(1).flatMap((s) => s.pages));
    if (boxes.outside.size) report('warning', 'page-box', 'Kotak halaman tidak wajar', 'TrimBox, BleedBox, atau CropBox keluar dari ukuran lembar (MediaBox).', boxes.outside);
    if (boxes.thinBleed.size) report('warning', 'bleed', 'Bleed kurang dari 3 mm', 'Gambar yang menyentuh tepi bisa meninggalkan garis putih setelah dipotong.', boxes.thinBleed);
    if (boxes.noTrim.size) report('info', 'trim-box', 'Ukuran potong belum ditentukan', 'Halaman ini tidak punya TrimBox, jadi percetakan akan memakai ukuran lembar.', boxes.noTrim);
    if (hiddenAnnots.size) report('warning', 'hidden-annotation', 'Komentar atau kolom tersembunyi', 'Ada komentar atau kolom formulir yang tidak tampak di layar tetapi tetap tersimpan di file.', hiddenAnnots);
    const hiddenLayers = layers.filter((l) => !l.visible);
    if (hiddenLayers.length) report('warning', 'hidden-layer', 'Layer tersembunyi', `Layer yang tidak tampil: ${hiddenLayers.map((l) => l.name).slice(0, 6).join(', ')}. Isinya tetap ada di file.`);
    if (totalAnnots + totalWidgets) report('info', 'annotation', 'Komentar dan formulir', `${totalAnnots} komentar dan ${totalWidgets} kolom formulir. Keduanya bisa ikut tercetak.`);

    core.confirmRead(pdfDoc);
    const order = { error: 0, warning: 1, info: 2 };
    const spaces = [...colorSpaces.keys()];
    const sizeLabels = pageSizes.map((s) => `${Math.round(s.widthMm)}×${Math.round(s.heightMm)} mm`);
    return {
      ok: true,
      fileName: path.basename(filePath),
      fileSize: fs.statSync(filePath).size,
      pageCount,
      isEncrypted: encrypted,
      hasOutputIntent,
      hasMetadataStream,
      hasJavaScript,
      embeddedFontCount: embeddedNames.size,
      unembeddedFontCount: unembedded.length,
      totalImages: images.size,
      lowDpiImages: low.length,
      totalAnnots,
      totalWidgets,
      pageSizes: sizeLabels,
      colorSpaces: spaces,
      checks: [
        { label: 'Bebas Enkripsi (Syarat PDF/A & Cetak Offset)', status: encrypted ? 'warn' : 'pass', detail: encrypted ? 'File masih terenkripsi' : 'Bebas enkripsi' },
        { label: 'Embedding Font', status: unembedded.length ? 'warn' : 'pass', detail: unembedded.length ? `${embeddedNames.size} tertanam, ${unembedded.length} belum tertanam (${unembedded.slice(0, 4).join(', ')})` : `${embeddedNames.size} font tertanam penuh` },
        { label: 'Konsistensi Ukuran Halaman', status: sizeLabels.length > 1 ? 'info' : 'pass', detail: sizeLabels.join(', ') },
        { label: 'Anotasi & Formulir Interaktif', status: totalAnnots + totalWidgets ? 'warn' : 'pass', detail: `${totalAnnots} anotasi, ${totalWidgets} kolom formulir` },
        { label: 'Kualitas Gambar & Ruang Warna', status: low.length ? 'warn' : 'pass', detail: `${images.size} gambar (${low.length} resolusi rendah) • Ruang warna: ${spaces.join(', ') || 'tidak ada'}` },
        {
          label: 'Kepatuhan Arsip PDF/A (OutputIntent + XMP + Bebas Skrip)',
          status: hasOutputIntent && hasMetadataStream && !hasJavaScript && !encrypted ? 'pass' : 'warn',
          detail: `OutputIntent: ${hasOutputIntent ? 'Ya' : 'Belum'} • XMP: ${hasMetadataStream ? 'Ya' : 'Belum'} • JavaScript: ${hasJavaScript ? 'Ada' : 'Bersih'}`,
        },
      ],
      issues: [...issues.values()].map((v) => ({ ...v, pages: sortedPages(v.pages) })).sort((a, b) => order[a.severity] - order[b.severity]),
      facts: {
        pdfVersion: (version / 10).toFixed(1),
        pageCount,
        pageSizes,
        fonts: fonts.sort((a, b) => a.name.localeCompare(b.name)),
        colorSpaces: spaces,
        images: { count: images.size, lowestDpi: Number.isFinite(lowestDpi) ? Math.round(lowestDpi) : null },
        encrypted,
        tagged: isTrue(catalog.get('MarkInfo', 'Marked')) && has(catalog.get('StructTreeRoot')),
        layers,
        producer: pdfDoc.getMetaData('info:Producer') || '',
        declaredPdfA: declaredPdfA(pdfDoc),
      },
      minImageDpi,
    };
  } catch (err) {
    return fail(err, 'Gagal menjalankan audit Preflight.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

/** [1,2,3,7] → "1-3, 7" */
function pageList(pages) {
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    const start = i;
    while (pages[i + 1] === pages[i] + 1) i++;
    out.push(i > start ? `${pages[start]}-${pages[i]}` : `${pages[i]}`);
  }
  return out.length > 40 ? `${out.slice(0, 40).join(', ')}, …` : out.join(', ');
}

async function exportPreflightReport(payload = {}, onProgress) {
  const { filePath, format = 'html', outputPath = null } = payload;
  try {
    if (!['html', 'txt'].includes(format)) throw new ProductionError('Format laporan harus HTML atau TXT.', 'INVALID_OPTION');
    const audit = await runPreflightAudit(payload, onProgress);
    if (!audit.ok) return audit;
    const { facts, issues } = audit;
    const severity = { error: 'Kesalahan', warning: 'Peringatan', info: 'Informasi' };
    const when = new Date().toLocaleString('id-ID', { dateStyle: 'long', timeStyle: 'short' });
    const rows = [
      ['File', audit.fileName],
      ['Diperiksa', when],
      ['Versi PDF', facts.pdfVersion],
      ['Jumlah halaman', facts.pageCount],
      ['Ukuran halaman', facts.pageSizes.map((s) => `${s.label} (hal. ${pageList(s.pages)})`).join('; ')],
      ['Ruang warna', facts.colorSpaces.join(', ') || 'Tidak ada'],
      ['Gambar', facts.images.count ? `${facts.images.count}, resolusi terendah ${facts.images.lowestDpi ?? '?'} dpi (batas ${audit.minImageDpi} dpi)` : 'Tidak ada'],
      ['Terenkripsi', facts.encrypted ? 'Ya' : 'Tidak'],
      ['Bertag (aksesibilitas)', facts.tagged ? 'Ya' : 'Tidak'],
      ['Layer', facts.layers.map((l) => `${l.name}${l.visible ? '' : ' (tersembunyi)'}`).join(', ') || 'Tidak ada'],
      ['Pernyataan PDF/A', facts.declaredPdfA ? `PDF/A-${facts.declaredPdfA} (belum tentu sah; periksa dengan Validasi PDF/A)` : 'Tidak ada'],
      ['Dibuat dengan', facts.producer || 'Tidak diketahui'],
    ];
    const summary = `${issues.filter((i) => i.severity === 'error').length} kesalahan, ${issues.filter((i) => i.severity === 'warning').length} peringatan, ${issues.filter((i) => i.severity === 'info').length} informasi`;
    let text;
    if (format === 'txt') {
      text = [
        'LAPORAN PREFLIGHT',
        '=================',
        ...rows.map(([k, v]) => `${k}: ${v}`),
        '',
        `HASIL: ${summary}`,
        ...issues.map((i) => `- [${severity[i.severity]}] ${i.title}: ${i.message}${i.pages.length ? ` (hal. ${pageList(i.pages)})` : ''}`),
        '',
        'HURUF',
        ...facts.fonts.map((f) => `- ${f.name} | ${f.type} | ${f.embedded ? (f.subset ? 'tertanam sebagian' : 'tertanam') : 'TIDAK TERTANAM'} | hal. ${pageList(f.pages)}`),
        '',
      ].join('\r\n');
      text = `\ufeff${text}`;
    } else {
      const e = escapeXml;
      const table = (head, body) => `<table>${head.length ? `<thead><tr>${head.map((h) => `<th>${e(h)}</th>`).join('')}</tr></thead>` : ''}<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
      text = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><title>Laporan Preflight – ${e(audit.fileName)}</title>
<style>body{font:14px/1.5 "Segoe UI",Arial,sans-serif;color:#1e293b;max-width:960px;margin:32px auto;padding:0 20px}h1{font-size:22px}h2{font-size:16px;margin-top:28px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e2e8f0;padding:6px 10px;text-align:left;vertical-align:top}th{background:#f1f5f9}.error{color:#b91c1c;font-weight:600}.warning{color:#b45309;font-weight:600}.info{color:#1d4ed8;font-weight:600}@media print{body{margin:0}}</style></head><body>
<h1>Laporan Preflight</h1><p>${e(summary)}</p>
${table([], rows.map(([k, v]) => [`<b>${e(k)}</b>`, e(v)]))}
<h2>Temuan</h2>${issues.length ? table(['Tingkat', 'Temuan', 'Halaman'], issues.map((i) => [`<span class="${i.severity}">${severity[i.severity]}</span>`, `<b>${e(i.title)}</b><br>${e(i.message)}`, e(pageList(i.pages) || 'Dokumen')])) : '<p>Tidak ada temuan.</p>'}
<h2>Huruf</h2>${facts.fonts.length ? table(['Nama', 'Jenis', 'Status', 'Halaman'], facts.fonts.map((f) => [e(f.name), e(f.type), f.embedded ? (f.subset ? 'Tertanam sebagian' : 'Tertanam') : '<span class="error">Tidak tertanam</span>', e(pageList(f.pages))])) : '<p>Tidak ada teks.</p>'}
</body></html>
`;
    }
    const bytes = Buffer.from(text, 'utf8');
    const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, '_preflight', `.${format}`));
    core.writeFileAtomically(finalPath, bytes);
    return { ok: true, outputPath: finalPath, outputFileName: path.basename(finalPath), outputSize: bytes.length, format, issueCount: issues.length };
  } catch (err) {
    return fail(err, 'Gagal menyimpan laporan preflight.');
  }
}

// ============================================================================
// 9. TANDA CETAK
// ============================================================================
/** Warna "All" tercetak di semua pelat tinta, sehingga tanda potong dan registrasi muncul di setiap warna. */
function registrationSpace(pdfDoc) {
  const fn = pdfDoc.newDictionary();
  fn.put('FunctionType', 2);
  fn.put('Domain', [0, 1]);
  fn.put('C0', [0, 0, 0, 0]);
  fn.put('C1', [1, 1, 1, 1]);
  fn.put('N', 1);
  const arr = pdfDoc.newArray();
  [pdfDoc.newName('Separation'), pdfDoc.newName('All'), pdfDoc.newName('DeviceCMYK'), fn].forEach((v) => arr.push(v));
  return pdfDoc.addObject(arr);
}

function printerMarkOps(box, { offset, length, bleed, options }) {
  const { x, y, w, h } = box;
  const [x1, y1] = [x + w, y + h];
  const out = [];
  const line = (a, b, c, d) => out.push(`${num(a)} ${num(b)} m ${num(c)} ${num(d)} l S`);
  if (options.cropMarks) {
    for (const px of [x, x1]) {
      line(px, y - offset, px, y - offset - length);
      line(px, y1 + offset, px, y1 + offset + length);
    }
    for (const py of [y, y1]) {
      line(x - offset, py, x - offset - length, py);
      line(x1 + offset, py, x1 + offset + length, py);
    }
  }
  if (options.bleedMarks && bleed > 0) {
    const short = length * 0.5;
    for (const px of [x - bleed, x1 + bleed]) {
      line(px, y - offset, px, y - offset - short);
      line(px, y1 + offset, px, y1 + offset + short);
    }
    for (const py of [y - bleed, y1 + bleed]) {
      line(x - offset, py, x - offset - short, py);
      line(x1 + offset, py, x1 + offset + short, py);
    }
  }
  if (options.registration) {
    const r = 4;
    const k = r * 0.5523;
    const d = offset + length / 2;
    for (const [cx, cy] of [[x + w / 2, y - d], [x + w / 2, y1 + d], [x - d, y + h / 2], [x1 + d, y + h / 2]]) {
      out.push(`${num(cx + r)} ${num(cy)} m ${[cx + r, cy + k, cx + k, cy + r, cx, cy + r].map(num).join(' ')} c ${[cx - k, cy + r, cx - r, cy + k, cx - r, cy].map(num).join(' ')} c ${[cx - r, cy - k, cx - k, cy - r, cx, cy - r].map(num).join(' ')} c ${[cx + k, cy - r, cx + r, cy - k, cx + r, cy].map(num).join(' ')} c S`);
      line(cx - r * 1.8, cy, cx + r * 1.8, cy);
      line(cx, cy - r * 1.8, cx, cy + r * 1.8);
    }
  }
  return out.join('\n');
}

/** Ukuran potong sebuah halaman: TrimBox bila ada, selain itu bagian yang tampak. */
function trimOf(pageObj) {
  const media = mediaBoxOf(pageObj);
  const own = pageBox(pageObj, 'TrimBox');
  return { unit: numberOf(pageObj.getInheritable('UserUnit'), 1) || 1, media, trim: intersect(own || pageBox(pageObj, 'CropBox') || media, media) };
}

const COLOR_BAR = ['1 0 0 0', '0 1 0 0', '0 0 1 0', '0 0 0 1', '1 1 0 0', '0 1 1 0', '1 0 1 0', '0.5 0 0 0', '0 0.5 0 0', '0 0 0.5 0', '0 0 0 0.5', '0 0 0 0.25'];

/**
 * Perbesar lembar dan gambar tanda cetak di luar area potong. Koordinat isi tidak digeser sama sekali: hanya
 * MediaBox yang melebar ke segala arah, sehingga tautan, komentar, dan tujuan daftar isi tetap tepat.
 */
async function addPrinterMarks(payload = {}, onProgress) {
  const { filePath, password = '', pageRange = '', previewOnly = false, outputPath = null } = payload;
  const options = { cropMarks: payload.cropMarks ?? true, bleedMarks: payload.bleedMarks ?? false, registration: payload.registration ?? true, colorBars: payload.colorBars ?? false, pageInfo: payload.pageInfo ?? true };
  let pdfDoc = null;
  let painter = null;
  try {
    if (!Object.values(options).some(Boolean)) throw new ProductionError('Pilih minimal satu jenis tanda cetak.', 'INVALID_OPTION');
    const bleed = core.finiteOr(payload.bleedPt, 8.5);
    if (bleed < 0 || bleed > 144) throw new ProductionError('Lebar bleed harus antara 0 dan 144 pt (sekitar 5 cm).', 'INVALID_OPTION');
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    const pageCount = requirePages(pdfDoc);
    const pages = core.parsePageRange(pageRange, pageCount);
    const previewPageIndex = previewOnly ? previewIndex(payload, pageCount) : pages[0];
    const todo = previewOnly ? pages.filter((i) => i === previewPageIndex) : pages;
    painter = core.createTextPainter(mupdf, pdfDoc);
    const registration = registrationSpace(pdfDoc);
    const date = new Date().toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const offset = Math.max(bleed, 6) + 3;
    const length = 18;
    const margin = offset + length + 4;
    // Ukuran lembar semua halaman, supaya layar bisa menyusunnya sebelum setiap pratinjau selesai digambar.
    const sheets = previewOnly
      ? pages.map((pageIndex) => {
          const pageObj = pdfDoc.findPage(pageIndex);
          const { unit, trim } = trimOf(pageObj);
          const [w, h] = [trim[2] - trim[0], trim[3] - trim[1]].map((v) => round3(v * unit + 2 * margin));
          const turned = Math.round(numberOf(pageObj.getInheritable('Rotate'), 0) / 90) % 2 !== 0;
          return { pageIndex, width: turned ? h : w, height: turned ? w : h };
        })
      : [];
    const noBleed = [];
    const finished = new Set();
    for (let n = 0; n < todo.length; n++) {
      const index = todo[n];
      onProgress?.({ current: n + 1, total: todo.length, stage: 'marks', message: `Menambah tanda cetak halaman ${index + 1}` });
      const pageObj = pdfDoc.findPage(index);
      if (finished.has(refKey(pageObj))) continue; // satu objek halaman yang dipakai dua kali
      finished.add(refKey(pageObj));
      const { unit, media, trim } = trimOf(pageObj);
      if (!(trim[2] - trim[0] > 1) || !(trim[3] - trim[1] > 1)) throw new ProductionError(`Ukuran potong (TrimBox) halaman ${index + 1} tidak wajar.`, 'INVALID_PAGE');
      const grow = (amount) => [trim[0] - amount / unit, trim[1] - amount / unit, trim[2] + amount / unit, trim[3] + amount / unit].map(round3);
      const bleedBox = grow(bleed);
      if (bleed > 0 && intersect(bleedBox, media).some((v, k) => Math.abs(v - bleedBox[k]) > 0.5)) noBleed.push(index + 1);
      // Isi di luar area bleed dulu tidak tampak karena terpotong tepi lembar; tetap disembunyikan agar tidak menimpa tanda cetak.
      const clip = `q ${[bleedBox[0], bleedBox[1], bleedBox[2] - bleedBox[0], bleedBox[3] - bleedBox[1]].map(num).join(' ')} re W n\n`;
      const contents = pdfDoc.newArray();
      const current = pageObj.get('Contents');
      contents.push(pdfDoc.addStream(clip, {}));
      (current.isArray() ? listOf(current) : has(current) ? [current] : []).forEach((c) => contents.push(c));
      contents.push(pdfDoc.addStream('\nQ\n', {}));
      pageObj.put('Contents', contents);
      pageObj.put('MediaBox', grow(margin));
      pageObj.put('CropBox', grow(margin));
      pageObj.put('BleedBox', bleedBox);
      pageObj.put('TrimBox', trim.map(round3));
      pageObj.delete('ArtBox');

      const page = pdfDoc.loadPage(index);
      try {
        const frame = core.getPageFrame(mupdf, page);
        const box = frame.boxFromNorm(frame.normFromUserRect(trim));
        const space = core.addPageResource(pdfDoc, pageObj, 'ColorSpace', registration, 'PSReg');
        const ops = ['/Artifact BMC', 'q', `/${space} CS 1 SCN 0.25 w 0 J [] 0 d`, printerMarkOps(box, { offset, length, bleed, options }), 'Q'];
        const top = box.y + box.h + offset + 2;
        const bottom = box.y - offset - 9;
        if (options.colorBars) {
          const size = core.clamp((box.w / 2 - 20) / COLOR_BAR.length, 2, 12);
          COLOR_BAR.forEach((color, i) => ops.push(`q ${color} k ${num(box.x + 6 + i * size)} ${num(top)} ${num(size)} ${num(Math.min(size, 12))} re f Q`));
        }
        if (options.pageInfo) {
          const tail = `  |  Halaman ${index + 1} dari ${pageCount}  |  ${date}`;
          let title = path.basename(filePath);
          let line = painter.layout(title + tail, { family: 'Arial', size: 6.5 });
          const room = box.w / 2 - 22;
          while (line.width > room && title.length > 4) {
            title = `${title.replace(/…$/, '').slice(0, -2)}…`;
            line = painter.layout(title + tail, { family: 'Arial', size: 6.5 });
          }
          if (line.width > room) line = painter.layout(`Hal. ${index + 1}`, { family: 'Arial', size: 6.5 });
          ops.push(painter.ops(pageObj, line, { x: box.x + 6, y: bottom, color: '#000000' }).replaceAll('0 0 0 rg 0 0 0 RG', '0 g 0 G')); // tinta hitam saja, bukan RGB
        }
        ops.push('EMC');
        core.appendOverlayStream(pdfDoc, pageObj, ops.join('\n'), { frame });
      } finally {
        destroyQuietly(page);
      }
      await breathe();
    }
    const warnings = [];
    if (noBleed.length) warnings.push(`Halaman ${pageList(noBleed)} tidak punya gambar lebihan di luar ukuran potong, jadi area bleed-nya kosong. Bila ada warna yang menyentuh tepi, tambahkan lebihannya dari aplikasi asal.`);
    if (previewOnly) return { ok: true, previewDataUrl: renderPageDataUrl(mupdf, pdfDoc, previewPageIndex, payload.previewMaxEdge), previewPageIndex, sheets, ...(warnings.length ? { warnings } : {}) };
    const { warnings: saveWarnings = [], ...file } = core.savePdfDocument(pdfDoc, { outputPath, fallbackPath: core.siblingPath(filePath, '_tanda-cetak'), subsetFonts: painter.usedEmbeddedFonts() });
    const all = [...warnings, ...saveWarnings];
    return { ok: true, ...file, pageCount, markedPages: finished.size, ...(all.length ? { warnings: all } : {}) };
  } catch (err) {
    return fail(err, 'Gagal menambah tanda cetak.');
  } finally {
    painter?.destroy();
    destroyQuietly(pdfDoc);
  }
}

module.exports = {
  runPreflightAudit,
  exportPreflightReport,
  convertColorSpace,
  convertToPdfA,
  validatePdfA,
  embedMissingFonts,
  addPrinterMarks,
};
