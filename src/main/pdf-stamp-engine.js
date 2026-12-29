// ============================================================================
// PDF STAMP ENGINE — watermark, latar, nomor halaman, header & footer, nomor Bates,
// tanda tangan gambar, kode QR, dan pemotongan halaman.
//
// Setiap stempel disimpan sebagai satu Form XObject. Isi halaman hanya memanggilnya dari
// dalam blok bertanda:
//
//   /Artifact <</Type/Pagination/Subtype/Watermark/PSPKind/watermark/PSPId/s1a2b3c4d>> BDC
//   /PSPStamp1 Do
//   EMC
//
// Tanda itu ikut tersimpan di file. Berkat itu removeStamps() mencabut tepat apa yang dipasang
// aplikasi ini (bukan isi asli atau watermark buatan aplikasi lain), dan pembaca layar tahu
// bahwa stempel bukan bagian dari naskah.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const JSZip = require('jszip');
const core = require('./pdf-core');
const fontCatalog = require('./font-catalog');
const qrCodes = require('./qr-codes');

const { destroyQuietly, clamp, finiteOr, num, hexToRgb01 } = core;

const KIND_NAMES = {
  watermark: 'watermark',
  background: 'latar',
  pageNumber: 'nomor halaman',
  headerFooter: 'header/footer',
  bates: 'nomor Bates',
  qrCode: 'kode QR',
  signature: 'tanda tangan',
};
// Tanda tangan sengaja tidak termasuk: menghapusnya harus diminta secara eksplisit.
const DEFAULT_REMOVABLE_KINDS = ['watermark', 'headerFooter', 'pageNumber', 'bates', 'background', 'qrCode'];

// ============================================================================
// 1. KESALAHAN, PERINGATAN, SATUAN
// ============================================================================
class StampError extends Error {
  constructor(message, code = null) {
    super(message);
    this.name = 'StampError';
    if (code) this.code = code;
  }
}

/** Hanya pesan yang memang ditulis untuk pengguna yang diteruskan; pesan teknis diganti kalimat `fallback`. */
function fail(err, fallback) {
  if (err instanceof StampError || err instanceof core.PdfOpenError) return core.failure(err, fallback);
  core.reportError('pdf-stamp-engine', err);
  if (/memory|alloc|out of bounds/i.test(String(err?.message || err))) {
    return core.failure(
      new StampError('Memori tidak cukup untuk memproses dokumen ini. Tutup dokumen lain, atau proses per bagian halaman.', 'OUT_OF_MEMORY')
    );
  }
  return { ok: false, error: fallback };
}

function asWriteError(err) {
  if (err instanceof StampError) return err;
  const message = String(err?.message || '');
  if (/tidak bisa ditulis|Ruang penyimpanan penuh/.test(message)) return new StampError(message, 'WRITE_FAILED');
  if (['ENOENT', 'ENOTDIR', 'EROFS', 'EINVAL', 'EPERM', 'EACCES', 'EEXIST', 'ENAMETOOLONG', 'EIO', 'EBUSY', 'UNKNOWN'].includes(err?.code)) {
    return new StampError('File hasil tidak bisa ditulis ke folder tujuan. Pastikan foldernya ada dan boleh ditulisi, atau pilih folder lain.', 'WRITE_FAILED');
  }
  return err;
}

/** "halaman 1–3, 7" dari daftar indeks halaman. */
function describePages(indices) {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (sorted[j + 1] === sorted[j] + 1) j++;
    if (j - i >= 2) parts.push(`${sorted[i] + 1}–${sorted[j] + 1}`);
    else for (let k = i; k <= j; k++) parts.push(String(sorted[k] + 1));
    i = j + 1;
  }
  return parts.length > 8 ? `halaman ${parts.slice(0, 8).join(', ')}, … (${sorted.length} halaman)` : `halaman ${parts.join(', ')}`;
}

/** Kumpulan peringatan. Masalah yang sama di banyak halaman menjadi satu kalimat, bukan satu per halaman. */
function createNotes() {
  const entries = new Map();
  const group = (key, item, toText) => {
    if (!entries.has(key)) entries.set(key, { items: new Set(), toText });
    entries.get(key).items.add(item);
  };
  return {
    add: (text) => {
      if (text && !entries.has(text)) entries.set(text, null);
    },
    group,
    page: (key, pageIndex, toText) => group(key, pageIndex, (pages) => toText(describePages(pages))),
    list: () => [...entries].map(([text, entry]) => (entry ? entry.toText([...entry.items]) : text)),
  };
}

const POINTS_PER_UNIT = { pt: 1, mm: 72 / 25.4, cm: 72 / 2.54, in: 72 };

/** Ukuran dari pengguna → titik PDF. Menerima angka, "12,5", atau "12,5 mm"; kosong berarti `fallback` (dalam pt). */
function toPoints(value, units = 'pt', fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  let amount = value;
  let unit = String(units || 'pt').toLowerCase();
  if (typeof value !== 'number') {
    const m = /^\s*([+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+))\s*(pt|mm|cm|in)?\s*$/i.exec(String(value));
    if (!m) throw new StampError(`Ukuran "${value}" tidak dikenali. Contoh yang benar: 12 atau 12,5.`, 'BAD_VALUE');
    amount = Number(m[1].replace(',', '.'));
    if (m[2]) unit = m[2].toLowerCase();
  }
  if (!Number.isFinite(amount)) throw new StampError('Ukuran harus berupa angka.', 'BAD_VALUE');
  if (!POINTS_PER_UNIT[unit]) throw new StampError(`Satuan "${units}" tidak dikenal. Pakai pt, mm, cm, atau in.`, 'BAD_VALUE');
  return amount * POINTS_PER_UNIT[unit];
}

/** Margin dan jarak. Nilai negatif ditolak, bukan diam-diam dijadikan 0. */
function distance(value, units, fallback, label) {
  const pt = toPoints(value, units, fallback);
  if (pt < 0) throw new StampError(`${label} tidak boleh negatif.`, 'BAD_VALUE');
  return pt;
}

/** Angka yang dibatasi ke rentang wajar. Kalau masukan terpaksa diubah, pengguna diberi tahu. */
function bounded(value, fallback, lo, hi, label, notes) {
  const wanted = finiteOr(value, fallback);
  const used = clamp(wanted, lo, hi);
  if (used !== wanted) notes.add(`${label} ${wanted} di luar batas ${lo}–${hi}, jadi dipakai ${used}.`);
  return used;
}

function readOpacity(value, fallback, label, notes) {
  const opacity = bounded(value, fallback, 0, 1, `Opasitas ${label}`, notes);
  if (opacity === 0) notes.add(`Opasitas ${label} 0%, jadi tidak akan terlihat.`);
  return opacity;
}

/** Warna #RRGGBB atau #RGB. Nilai lain ditolak, supaya teks tidak diam-diam tercetak dengan warna berbeda. */
function readColor(value, fallback, label) {
  if (value === null || value === undefined || value === '') return fallback;
  if (!/^#?(?:[0-9a-f]{3}|[0-9a-f]{6}(?:[0-9a-f]{2})?)$/i.test(String(value).trim())) {
    throw new StampError(`Warna "${value}" untuk ${label} tidak dikenali. Tulis dengan format #RRGGBB, misalnya #dc2626.`, 'BAD_VALUE');
  }
  return value;
}

function wholeNumber(value, fallback, label) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new StampError(`${label} harus bilangan bulat.`, 'BAD_VALUE');
  return n;
}

function pagesFromRange(range, pageCount) {
  try {
    return core.parsePageRange(range, pageCount).sort((a, b) => a - b);
  } catch (err) {
    throw new StampError(err.message, 'BAD_RANGE');
  }
}

function readVisibility(value) {
  const v = value || 'both';
  if (!['both', 'screen', 'print'].includes(v)) {
    throw new StampError(`Pilihan tampilan "${v}" tidak dikenal. Pakai both (layar dan cetak), screen, atau print.`, 'BAD_VALUE');
  }
  return v;
}

const firstLine = (text) => text.split(/\r\n|\r|\n/)[0];

const newStampId = () => `s${crypto.randomBytes(4).toString('hex')}`;

/** Matriks butuh lebih banyak desimal daripada koordinat: galat 0,0001 pada skala bergeser 0,06 pt di lebar 600 pt. */
const matrixText = (m) => m.map((v) => String(+Number(v).toFixed(6))).join(' ');

// Jeda supaya pesan progres terkirim di tengah pekerjaan panjang.
const breathe = () => new Promise(setImmediate);

// ============================================================================
// 2. ISI HALAMAN (CONTENT STREAM)
// ============================================================================
const SPACE = 1;
const DELIMITER = 2;
const BYTE_CLASS = new Uint8Array(256);
for (const b of [0, 9, 10, 12, 13, 32]) BYTE_CLASS[b] = SPACE;
for (const ch of '()<>[]{}/%') BYTE_CLASS[ch.charCodeAt(0)] = DELIMITER;

const operatorCode = (name) => [...name].reduce((code, ch) => code * 256 + ch.charCodeAt(0), 0);
const OP = Object.fromEntries(['q', 'Q', 'cm', 'BT', 'ET', 'BMC', 'BDC', 'EMC', 'Do', 'Tf', 'Tr', 'gs', 'scn', 'SCN', 'BI', "'", '"'].map((name) => [name, operatorCode(name)]));
const operatorSet = (...names) => new Set(names.map(operatorCode));
const SHOWS_TEXT = operatorSet('Tj', 'TJ', "'", '"');
const PAINTS_PATH = operatorSet('f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'S', 's', 'sh');
const FILLS_PATH = operatorSet('f', 'F', 'f*', 'B', 'B*', 'b', 'b*');
const STROKES_PATH = operatorSet('B', 'B*', 'b', 'b*', 'S', 's');
const SETS_FILL = operatorSet('cs', 'sc', 'scn', 'g', 'rg', 'k');
const SETS_STROKE = operatorSet('CS', 'SC', 'SCN', 'G', 'RG', 'K');

// Nama resource stempel buatan versi ≤ 3.0.0, supaya file lama juga bisa dibersihkan.
const LEGACY_FONTS = { PDFProWmF: 'watermark', PDFProPnF: 'pageNumber', PDFHFF: 'headerFooter', PDFBatesF: 'bates', PDFProSigFont: 'signature' };
const LEGACY_SIGNATURE = /^PDFProSig\d+$/;
const OWN_RESOURCE = /^(PSPStamp\d+|PDFPro(WmF|PnF|GSWm|GSFull|SigFont|Sig\d+)|PDFHFF|PDFBatesF)$/;

function endOfRegular(data, i) {
  while (i < data.length && BYTE_CLASS[data[i]] === 0) i++;
  return i;
}

function skipComment(data, i) {
  while (i < data.length && data[i] !== 10 && data[i] !== 13) i++;
  return i;
}

function skipString(data, i) {
  let depth = 0;
  for (; i < data.length; i++) {
    const c = data[i];
    if (c === 0x5c) i++;
    else if (c === 0x28) depth++;
    else if (c === 0x29 && --depth === 0) return i + 1;
  }
  return data.length;
}

function skipHexString(data, i) {
  while (i < data.length && data[i] !== 0x3e) i++;
  return Math.min(data.length, i + 1);
}

/** Lewati larik [...] atau kamus <<...>> beserta isinya. */
function skipComposite(data, i) {
  let depth = 0;
  while (i < data.length) {
    const c = data[i];
    const pair = data[i + 1] === c;
    if (c === 0x28) i = skipString(data, i);
    else if (c === 0x25) i = skipComment(data, i);
    else if (c === 0x3c && !pair) i = skipHexString(data, i);
    else if (c === 0x5b || c === 0x3c) {
      depth++;
      i += c === 0x3c ? 2 : 1;
    } else if (c === 0x5d || (c === 0x3e && pair)) {
      depth--;
      i += c === 0x3e ? 2 : 1;
      if (depth <= 0) return i;
    } else i++;
  }
  return data.length;
}

/** Lewati satu nilai: nama, teks, larik, kamus, atau angka. */
function skipValue(data, i) {
  const c = data[i];
  if (c === 0x2f) return endOfRegular(data, i + 1);
  if (c === 0x28) return skipString(data, i);
  if (c === 0x5b || (c === 0x3c && data[i + 1] === 0x3c)) return skipComposite(data, i);
  if (c === 0x3c) return skipHexString(data, i);
  return Math.max(i + 1, endOfRegular(data, i));
}

const INLINE_COMPONENTS = {
  '/G': 1, '/DeviceGray': 1, '/CalGray': 1, '/RGB': 3, '/DeviceRGB': 3, '/CalRGB': 3, '/CMYK': 4, '/DeviceCMYK': 4,
};

/** Lewati gambar sebaris (BI … ID … EI). Datanya biner dan bisa kebetulan berisi huruf yang mirip operator. */
function skipInlineImage(data, i) {
  const dict = {};
  let key = null;
  while (i < data.length) {
    if (BYTE_CLASS[data[i]] === SPACE) {
      i++;
      continue;
    }
    const start = i;
    i = skipValue(data, i);
    const token = data.latin1Slice(start, i);
    if (token === 'ID') break;
    if (key === null) key = token.replace(/^\//, '');
    else {
      dict[key] = token;
      key = null;
    }
  }
  i++; // satu spasi pemisah setelah ID

  if ((dict.F ?? dict.Filter) === undefined) {
    const mask = (dict.IM ?? dict.ImageMask) === 'true';
    const space = dict.CS ?? dict.ColorSpace ?? '';
    const components = mask ? 1 : INLINE_COMPONENTS[space] || (/^\[\s*\/(I|Indexed)\b/.test(space) ? 1 : 0);
    const bits = mask ? 1 : Number(dict.BPC ?? dict.BitsPerComponent) || 8;
    let end = i + Number(dict.H ?? dict.Height) * Math.ceil((Number(dict.W ?? dict.Width) * components * bits) / 8);
    while (BYTE_CLASS[data[end]] === SPACE) end++;
    if (components && data[end] === 0x45 && data[end + 1] === 0x49) return end + 2;
  }
  // Data terkompresi tidak diketahui panjangnya: EI yang asli diikuti spasi lalu teks biasa, bukan biner.
  const isEnd = (k, strict) => {
    if (data[k] !== 0x45 || data[k + 1] !== 0x49) return false;
    if (strict && k > i && BYTE_CLASS[data[k - 1]] !== SPACE) return false;
    if (k + 2 < data.length && BYTE_CLASS[data[k + 2]] !== SPACE) return false;
    for (let n = k + 2; n < Math.min(data.length, k + 18); n++) {
      const b = data[n];
      if (!(BYTE_CLASS[b] === SPACE || (b >= 0x20 && b < 0x7f))) return false;
    }
    return true;
  };
  for (const strict of [true, false]) {
    for (let k = i; k + 1 < data.length; k++) if (isEnd(k, strict)) return k + 2;
  }
  return data.length;
}

/**
 * Baca operator isi halaman satu per satu. `visit(code, at)` menerima letak operator serta operand, nama, dan
 * kamus terakhir sebelum operator itu. Objek `at` dipakai ulang di setiap panggilan.
 */
function scanOperators(data, visit) {
  const at = { start: 0, end: 0, operands: -1, nameStart: -1, nameEnd: -1, dictStart: -1, dictEnd: -1 };
  let i = 0;
  while (i < data.length) {
    const c = data[i];
    const cls = BYTE_CLASS[c];
    if (cls === SPACE) {
      i++;
      continue;
    }
    if (c === 0x25) {
      i = skipComment(data, i);
      continue;
    }
    const start = i;
    if (cls === DELIMITER) {
      if (c === 0x2f) {
        i = endOfRegular(data, i + 1);
        at.nameStart = start + 1;
        at.nameEnd = i;
      } else if (c === 0x28) i = skipString(data, i);
      else if (c === 0x5b) i = skipComposite(data, i);
      else if (c === 0x3c && data[i + 1] === 0x3c) {
        i = skipComposite(data, i);
        at.dictStart = start;
        at.dictEnd = i;
      } else if (c === 0x3c) i = skipHexString(data, i);
      else i++;
      if (at.operands < 0) at.operands = start;
      continue;
    }
    i = endOfRegular(data, i);
    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) {
      if (at.operands < 0) at.operands = start;
      continue;
    }

    let code = 0;
    if (i - start <= 3) for (let k = start; k < i; k++) code = code * 256 + data[k];
    if (code === OP.BI) i = skipInlineImage(data, i);
    at.start = start;
    at.end = i;
    visit(code, at);
    at.operands = -1;
    at.nameStart = -1;
    at.dictStart = -1;
  }
}

/**
 * Baca isi halaman sekali jalan dan kembalikan hal-hal yang dibutuhkan mesin stempel:
 *  - sections       : blok milik aplikasi ini { kind, id, legacy, start, end, patch }
 *  - names          : nama resource yang dipakai operator Do, Tf, dan gs
 *  - missingOpeners : jumlah Q tanpa q
 *  - closers        : penutup yang kurang di akhir (mis. "ET Q")
 *  - backgroundEnd  : akhir blok latar milik aplikasi (0 bila tidak ada)
 *
 * `patch` pada section berisi q/Q yang harus ditaruh kembali saat blok dipotong, karena
 * sebagian alat pembersih PDF menggeser q ke dalam blok bertanda dan meninggalkan Q di luar.
 */
function analyzeContent(data, propertyList = () => '') {
  const open = [];
  const sections = [];
  const names = new Set();
  let missingOpeners = 0;
  let backgroundEnd = 0;
  let own = null;

  const nearest = (type) => {
    for (let k = open.length - 1; k >= 0; k--) if (open[k].type === type) return k;
    return -1;
  };
  const close = (type) => {
    const k = nearest(type);
    return k < 0 ? null : open.splice(k, 1)[0];
  };

  scanOperators(data, (code, at) => {
    switch (code) {
      case OP.q:
        open.push({ type: 'Q', start: at.start });
        if (own) own.openQ++;
        break;
      case OP.Q: {
        if (own) {
          if (own.openQ > 0) own.openQ--;
          else own.loneQ++;
        }
        const entry = close('Q');
        if (!entry) missingOpeners++;
        else {
          if (entry.legacy) sections.push({ kind: entry.legacy, id: null, legacy: true, start: entry.start, end: at.end, patch: '' });
          if (entry.holdsBackground) backgroundEnd = at.end;
        }
        break;
      }
      case OP.BT:
        open.push({ type: 'ET', start: at.start });
        break;
      case OP.ET:
        close('ET');
        break;
      case OP.BMC:
        open.push({ type: 'EMC', start: at.start });
        break;
      case OP.BDC: {
        const entry = { type: 'EMC', start: at.operands < 0 ? at.start : at.operands };
        const props = at.dictStart >= 0 ? data.latin1Slice(at.dictStart, at.dictEnd) : at.nameStart >= 0 ? propertyList(data.latin1Slice(at.nameStart, at.nameEnd)) : '';
        const kind = /\/PSPKind\s*\/([A-Za-z]+)/.exec(props)?.[1];
        if (kind && !own) {
          own = { kind, id: /\/PSPId\s*\/(\w+)/.exec(props)?.[1] || null, openQ: 0, loneQ: 0 };
          entry.own = own;
        }
        open.push(entry);
        break;
      }
      case OP.EMC: {
        const entry = close('EMC');
        if (!entry?.own) break;
        const patch = 'Q '.repeat(own.loneQ) + 'q '.repeat(own.openQ);
        sections.push({ kind: own.kind, id: own.id, legacy: false, start: entry.start, end: at.end, patch });
        if (own.kind === 'background') {
          const k = nearest('Q');
          if (k >= 0) open[k].holdsBackground = true;
          else backgroundEnd = at.end;
        }
        own = null;
        break;
      }
      case OP.Do:
      case OP.Tf:
      case OP.gs: {
        if (at.nameStart < 0) break;
        const name = data.latin1Slice(at.nameStart, at.nameEnd);
        names.add(name);
        const legacy = code === OP.Tf ? LEGACY_FONTS[name] : code === OP.Do && LEGACY_SIGNATURE.test(name) ? 'signature' : null;
        const k = legacy ? nearest('Q') : -1;
        if (k >= 0) open[k].legacy = legacy;
        break;
      }
      default:
    }
  });
  return { sections, names, missingOpeners, closers: open.map((entry) => entry.type).reverse().join(' '), backgroundEnd };
}

const NEWLINE = Buffer.from('\n');

/** Nama resource terakhir sebelum operator, misalnya Im1 pada "/Im1 Do". */
const nameBefore = (bytes, at) => bytes.toString('utf8', at.nameStart, at.nameEnd).replace(/#([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

/** Isi stream yang sudah didekompresi, atau null bila rusak. Disalin karena memori WASM bisa pindah kapan saja. */
function streamBytes(ref) {
  let stream = null;
  try {
    stream = ref.readStream();
    return Buffer.from(stream.asUint8Array());
  } catch {
    return null;
  } finally {
    destroyQuietly(stream);
  }
}

/** Isi halaman yang sudah didekompresi, beserta letak tiap stream di dalamnya. */
function readContent(pageObj) {
  const contents = pageObj.get('Contents');
  const refs = [];
  if (contents && !contents.isNull()) {
    if (contents.isArray()) contents.forEach((ref) => refs.push(ref));
    else refs.push(contents);
  }
  const segments = [];
  const chunks = [];
  let offset = 0;
  for (const ref of refs) {
    const read = streamBytes(ref);
    const bytes = read || Buffer.alloc(0);
    segments.push({ ref, start: offset, end: offset + bytes.length, readable: read !== null });
    chunks.push(bytes, NEWLINE);
    offset += bytes.length + 1;
  }
  return { segments, data: Buffer.concat(chunks), readable: segments.every((s) => s.readable) };
}

/** Pembaca kamus /Properties halaman, untuk blok bertanda yang ditulis sebagai "/Artifact /MC0 BDC". */
function propertyListOf(pageObj) {
  return (name) => {
    try {
      const props = pageObj.getInheritable('Resources').get('Properties', name);
      return props && !props.isNull() ? props.resolve().toString() : '';
    } catch {
      return '';
    }
  };
}

const analyzePage = (pageObj, content) => analyzeContent(content.data, propertyListOf(pageObj));

function setContents(pdfDoc, pageObj, refs) {
  if (refs.length === 0) {
    pageObj.delete('Contents');
    return;
  }
  if (refs.length === 1) {
    pageObj.put('Contents', refs[0]);
    return;
  }
  const arr = pdfDoc.newArray();
  refs.forEach((ref) => arr.push(ref));
  pageObj.put('Contents', arr);
}

/**
 * Daftar stream halaman dengan `bodies` disisipkan pada posisi `offset`. Stream lama tidak pernah
 * diubah di tempat karena bisa dipakai bersama halaman lain; yang terbelah ditulis ulang sebagai stream baru.
 */
function withInserted(pdfDoc, content, offset, bodies) {
  const fresh = bodies.map((body) => pdfDoc.addStream(body, {}));
  const refs = [];
  let placed = false;
  for (const seg of content.segments) {
    if (!placed && offset <= seg.start) {
      refs.push(...fresh);
      placed = true;
    }
    if (!placed && offset < seg.end && content.data.subarray(offset, seg.end).some((b) => BYTE_CLASS[b] !== SPACE)) {
      refs.push(pdfDoc.addStream(Buffer.from(content.data.subarray(seg.start, offset)), {}), ...fresh);
      refs.push(pdfDoc.addStream(Buffer.from(content.data.subarray(offset, seg.end)), {}));
      placed = true;
      continue;
    }
    refs.push(seg.ref);
  }
  if (!placed) refs.push(...fresh);
  return refs;
}

const EMPTY_GROUP = /^\s*q\s+(?:[-+.\d]+\s+){6}cm\s*Q\s*$/;
const EMPTY_TAIL = /^\s*Q\s+q\s+(?:[-+.\d]+\s+){6}cm\s*Q\s*$/;

/** Potong blok stempel dari isi halaman, lalu buang pembungkus q/Q yang menjadi kosong. */
function cutSections(pdfDoc, pageObj, content, sections) {
  const cuts = [...sections].sort((a, b) => a.start - b.start);
  let parts = content.segments.map((seg) => {
    const hits = cuts.filter((s) => s.start < seg.end && s.end > seg.start);
    if (!hits.length) return { ref: seg.ref, bytes: content.data.subarray(seg.start, seg.end) };
    const pieces = [];
    let pos = seg.start;
    for (const s of hits) {
      pieces.push(content.data.subarray(pos, Math.max(pos, s.start)));
      if (s.start >= seg.start && s.patch) pieces.push(Buffer.from(` ${s.patch}`));
      pos = Math.min(seg.end, s.end);
    }
    pieces.push(content.data.subarray(pos, seg.end));
    return { ref: null, bytes: Buffer.concat(pieces) };
  });

  parts = parts.filter((part) => part.ref || !(part.bytes.length < 400 && EMPTY_GROUP.test(part.bytes.toString('latin1'))));
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k];
    if (part.ref || part.bytes.length > 400 || !EMPTY_TAIL.test(part.bytes.toString('latin1'))) continue;
    let opener = k - 1;
    while (opener >= 0 && parts[opener].bytes.toString('latin1', 0, 8).trim() !== 'q') opener--;
    if (opener < 0) continue;
    const between = analyzeContent(Buffer.concat(parts.slice(opener + 1, k).flatMap((p) => [p.bytes, NEWLINE])));
    if (between.missingOpeners || between.closers) continue;
    parts.splice(k, 1);
    parts.splice(opener, 1);
    k -= 2;
  }
  setContents(pdfDoc, pageObj, parts.map((part) => part.ref || pdfDoc.addStream(Buffer.from(part.bytes), {})));
}

// ============================================================================
// 3. OBJEK HALAMAN
// ============================================================================
const idOf = (obj) => (obj.isIndirect() ? obj.asIndirect() : 0);

/** Pengganti gambar atau form yang isinya harus hilang, supaya pemanggilnya tetap sah. */
function emptyForm(pdfDoc) {
  const form = pdfDoc.addStream('', {});
  form.put('Type', pdfDoc.newName('XObject'));
  form.put('Subtype', pdfDoc.newName('Form'));
  form.put('BBox', [0, 0, 1, 1]);
  return form;
}

/**
 * Halaman hasil duplikasi sering menunjuk objek yang sama. Tanpa dipisah, stempel untuk satu
 * halaman (mis. nomor 1 dan nomor 2) muncul bertumpuk di semua salinannya.
 */
function separateSharedPages(pdfDoc) {
  const seen = new Set();
  const visit = (node, depth) => {
    const kids = node.get('Kids');
    if (!kids.isArray() || depth > 60) return;
    for (let i = 0; i < kids.length; i++) {
      const ref = kids.get(i);
      if (!ref.isDictionary()) continue;
      if (ref.get('Kids').isArray()) {
        visit(ref, depth + 1);
        continue;
      }
      const id = ref.isIndirect() ? ref.asIndirect() : 0;
      if (id && seen.has(id)) {
        const copy = pdfDoc.newDictionary();
        ref.forEach((value, key) => copy.put(key, value));
        kids.put(i, pdfDoc.addObject(copy));
      }
      seen.add(id);
    }
  };
  visit(core.getCatalog(pdfDoc).get('Pages'), 0);
}

/**
 * Beri halaman kamus Resources miliknya sendiri. Kamus yang sama sering dipakai banyak halaman,
 * jadi menambah atau menghapus nama di sana akan ikut mengubah halaman lain.
 */
function ownResources(pdfDoc, pageObj, kinds = ['XObject']) {
  const copyOf = (obj) => {
    const copy = pdfDoc.newDictionary();
    if (obj?.isDictionary()) obj.forEach((value, key) => copy.put(key, value));
    return copy;
  };
  const own = copyOf(pageObj.getInheritable('Resources'));
  for (const kind of kinds) {
    if (!own.get(kind).isNull()) own.put(kind, copyOf(own.get(kind)));
  }
  pageObj.put('Resources', own);
  return own;
}

/**
 * Apakah isi ini masih menggambar sesuatu, langsung atau lewat form di dalamnya?
 * `known` menyimpan jawaban per form, supaya halaman PDF yang dijadikan watermark tidak dibaca ulang di tiap halaman.
 */
function drawsAnything(bytes, resources, known) {
  let drawn = false;
  scanOperators(bytes, (code, at) => {
    if (drawn) return;
    if (SHOWS_TEXT.has(code) || PAINTS_PATH.has(code) || code === OP.BI) drawn = true;
    if (code !== OP.Do || at.nameStart < 0 || !resources.isDictionary()) return;
    const ref = resources.get('XObject', nameBefore(bytes, at));
    if (!ref.isStream()) return;
    const id = idOf(ref);
    if (!known.has(id)) {
      known.set(id, true); // juga menghentikan form yang memanggil dirinya sendiri
      const inner = String(ref.get('Subtype')) === '/Form' ? streamBytes(ref) : null;
      const own = ref.get('Resources');
      if (inner) known.set(id, drawsAnything(inner, own.isDictionary() ? own : resources, known));
    }
    drawn = known.get(id);
  });
  return drawn;
}

/**
 * Penyaring blok stempel yang benar-benar masih ada. Sensor, sanitasi, dan potong permanen bisa mengosongkan stempel
 * tetapi meninggalkan penandanya, dan penanda kosong tidak boleh dilaporkan sebagai stempel.
 */
const stillDraws = (pageObj, content, known) => (section) =>
  drawsAnything(content.data.subarray(section.start, section.end), pageObj.getInheritable('Resources'), known);

/** Hapus stempel yang cocok dari satu halaman beserta penanda kosongnya. Mengembalikan daftar stempel yang dihapus. */
function removeFromPage(pdfDoc, pageObj, matches, known) {
  const content = readContent(pageObj);
  const sections = analyzePage(pageObj, content).sections.filter(matches);
  if (!sections.length) return [];
  const visible = sections.filter(stillDraws(pageObj, content, known));
  // Isi blok stempel sendiri pasti milik aplikasi ini, apa pun namanya: alat redaksi mengganti PSPStamp1 menjadi Fm1.
  const gone = new Set();
  for (const s of sections) {
    for (const name of analyzeContent(content.data.subarray(s.start, s.end)).names) if (!s.legacy || OWN_RESOURCE.test(name)) gone.add(name);
  }
  cutSections(pdfDoc, pageObj, content, sections);
  if (content.readable) {
    // Nama yang sudah tidak dipakai dilepas supaya form dan font stempel ikut hilang dari file.
    const used = analyzePage(pageObj, readContent(pageObj)).names;
    const own = ownResources(pdfDoc, pageObj, ['XObject', 'Font', 'ExtGState']);
    for (const kind of ['XObject', 'Font', 'ExtGState']) {
      const dict = own.get(kind);
      if (!dict || dict.isNull()) continue;
      for (const name of gone) if (!used.has(name)) dict.delete(name);
    }
  }
  return visible;
}

// ============================================================================
// 4. VERSI PDF, LAYER LAYAR/CETAK
// ============================================================================
function requirePdfVersion(pdfDoc, needed) {
  const current = Number(/PDF (\d\.\d)/.exec(pdfDoc.getMetaData('format') || '')?.[1] || 0);
  if (current && current < needed) core.getCatalog(pdfDoc).put('Version', pdfDoc.newName(needed.toFixed(1)));
}

const PRIVATE_LAYER_KEY = 'PSPVisibility';

function eachLayer(pdfDoc, fn) {
  core.getCatalog(pdfDoc).get('OCProperties', 'OCGs').forEach((group) => {
    const mark = group.isDictionary() ? group.get(PRIVATE_LAYER_KEY) : null;
    if (mark?.isName()) fn(group, mark.asName());
  });
}

/**
 * Layer "hanya layar" / "hanya cetak". Statusnya diatur lewat /Usage dan /AS sehingga pembaca PDF
 * menggantinya sendiri saat mencetak; layernya tidak dimasukkan ke panel Layer agar tidak termatikan tanpa sengaja.
 */
function visibilityLayer(pdfDoc, visibility) {
  let found = null;
  eachLayer(pdfDoc, (ref, mark) => {
    if (mark === visibility) found = ref;
  });
  if (found) return found;

  const name = (s) => pdfDoc.newName(s);
  const dict = (entries) => {
    const d = pdfDoc.newDictionary();
    for (const [key, value] of Object.entries(entries)) d.put(key, value);
    return d;
  };
  const array = (...items) => {
    const a = pdfDoc.newArray();
    items.forEach((item) => a.push(item));
    return a;
  };
  const onScreen = name(visibility === 'screen' ? 'ON' : 'OFF');
  const onPaper = name(visibility === 'print' ? 'ON' : 'OFF');
  const group = pdfDoc.addObject(
    dict({
      Type: name('OCG'),
      Name: pdfDoc.newString(visibility === 'print' ? 'Stempel hanya saat dicetak' : 'Stempel hanya di layar'),
      [PRIVATE_LAYER_KEY]: name(visibility),
      Usage: dict({ View: dict({ ViewState: onScreen }), Print: dict({ PrintState: onPaper }), Export: dict({ ExportState: onScreen }) }),
    })
  );

  const root = core.getCatalog(pdfDoc);
  if (!root.get('OCProperties').isDictionary()) root.put('OCProperties', dict({}));
  const props = root.get('OCProperties');
  if (!props.get('OCGs').isArray()) props.put('OCGs', array());
  if (!props.get('D').isDictionary()) props.put('D', dict({}));
  const config = props.get('D');
  if (!config.get('AS').isArray()) config.put('AS', array());
  props.get('OCGs').push(group);
  for (const event of ['View', 'Print', 'Export']) {
    config.get('AS').push(dict({ Event: name(event), Category: array(name(event)), OCGs: array(group) }));
  }
  // Sebagian dokumen mematikan semua layer secara bawaan. Pembaca PDF yang mengabaikan /AS akan ikut menyembunyikan stempel.
  if (String(config.get('BaseState')) === '/OFF') {
    if (!config.get('ON').isArray()) config.put('ON', array());
    config.get('ON').push(group);
  }
  requirePdfVersion(pdfDoc, 1.5);
  return group;
}

/** Buang layer buatan aplikasi yang tidak lagi dipakai stempel mana pun. */
function dropUnusedLayers(pdfDoc) {
  const ours = new Map();
  eachLayer(pdfDoc, (ref) => ours.set(ref.asIndirect(), false));
  if (!ours.size) return;
  core.forEachPageObject(pdfDoc, (pageObj) => {
    const resources = pageObj.getInheritable('Resources');
    if (!resources.isDictionary()) return;
    resources.get('XObject').forEach((form) => {
      const oc = form.isDictionary() ? form.get('OC') : null;
      if (oc?.isIndirect() && ours.has(oc.asIndirect())) ours.set(oc.asIndirect(), true);
    });
  });
  const unused = new Set([...ours].filter(([, used]) => !used).map(([id]) => id));
  if (!unused.size) return;
  const prune = (obj) => {
    if (!obj.isArray()) return 0;
    for (let i = obj.length - 1; i >= 0; i--) {
      const item = obj.get(i);
      if (item.isIndirect() && unused.has(item.asIndirect())) obj.delete(i);
      else if (item.isArray()) prune(item);
    }
    return obj.length;
  };
  const root = core.getCatalog(pdfDoc);
  const props = root.get('OCProperties');
  if (prune(props.get('OCGs')) === 0) {
    root.delete('OCProperties');
    return;
  }
  const config = props.get('D');
  if (!config.isDictionary()) return;
  ['ON', 'OFF', 'Order', 'Locked'].forEach((key) => prune(config.get(key)));
  const rules = config.get('AS');
  for (let i = rules.length - 1; i >= 0; i--) if (rules.get(i).isDictionary() && prune(rules.get(i).get('OCGs')) === 0) rules.delete(i);
}

// ============================================================================
// 5. TEKS
// ============================================================================
const CAP_HEIGHT = 0.72; // tinggi huruf kapital terhadap ukuran font
const DESCENT = 0.22;
const LEADING = 1.2;

// Aksara yang bentuk hurufnya bergantung pada huruf di sebelahnya (Arab, Ibrani, India, Thai, Khmer, Bali, Jawa, …).
const COMPLEX_SCRIPT = /[\u0590-\u109f\u1780-\u18af\u1a00-\u1bff\ua8e0-\ua8ff\ua980-\ua9df\uaa60-\uaa7f\ufb1d-\ufdff\ufe70-\ufefc]/;
// Aksara yang menggambar sebagian vokal di sebelah kiri konsonannya, misalnya हि dan கொ.
const REORDERED_SCRIPT = /[\u0900-\u109f\u1780-\u17ff\u1a00-\u1bff\ua8e0-\ua8ff\ua980-\ua9df\uaa60-\uaa7f]/;
const RTL_FIRST = /^[^A-Za-z\u00c0-\u058f]*[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const SCRIPT_FONTS = {
  Arabic: ['Arial', 'Segoe UI', 'Tahoma'],
  Hebrew: ['Arial', 'Segoe UI', 'Tahoma'],
  Syriac: ['Segoe UI Historic', 'Estrangelo Edessa'],
  Thaana: ['MV Boli'],
  Thai: ['Leelawadee UI', 'Tahoma'],
  Lao: ['Leelawadee UI', 'Lao UI'],
  Khmer: ['Leelawadee UI', 'Khmer UI'],
  Myanmar: ['Myanmar Text'],
  Tibetan: ['Microsoft Himalaya'],
  Ethiopic: ['Ebrima'],
  Mongolian: ['Mongolian Baiti'],
  Javanese: ['Javanese Text'],
  Han: ['Microsoft YaHei', 'SimSun'],
  Hiragana: ['Yu Gothic', 'MS Gothic'],
  Katakana: ['Yu Gothic', 'MS Gothic'],
  Hangul: ['Malgun Gothic'],
};
const INDIC_SCRIPTS = ['Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala'];
const PRIMARY_FAMILY = 'PSPUtama';
// Pengatur arah, penyambung, dan pemilih ragam emoji: tidak bergambar, tetapi tercetak sebagai kotak kosong.
const INVISIBLE = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufe00-\ufe0f\ufeff]/g;

const sameFamily = (a, b) => String(a).toLowerCase().replace(/[^a-z0-9]/g, '') === String(b).toLowerCase().replace(/[^a-z0-9]/g, '');
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const hex16 = (n) => n.toString(16).padStart(4, '0');
const utf16Hex = (codes) => Buffer.from(String.fromCodePoint(...codes), 'utf16le').swap16().toString('hex');

/**
 * CMap ToUnicode. Bawaan MuPDF menebak huruf dari nomor glyph, padahal satu glyph sering dipakai beberapa karakter:
 * "-" terbaca sebagai tanda hubung lunak (U+00AD) sehingga "DOC-000001" tidak bisa dicari, dan huruf Arab terbaca
 * sebagai bentuk sambungnya.
 */
function toUnicodeCMap(glyphs) {
  const rows = [...glyphs].filter(([, { characters }]) => characters.length).map(([gid, { characters }]) => `<${hex16(gid)}> <${utf16Hex(characters)}>`);
  const blocks = [];
  for (let i = 0; i < rows.length; i += 100) blocks.push(`${Math.min(100, rows.length - i)} beginbfchar\n${rows.slice(i, i + 100).join('\n')}\nendbfchar`);
  return [
    '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '/CIDSystemInfo <</Registry(Adobe)/Ordering(UCS)/Supplement 0>> def', '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
    '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange', ...blocks,
    'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end',
  ].join('\n');
}

/**
 * Satu anggota koleksi font (.ttc) sebagai font berdiri sendiri. MuPDF mengenali font tertanam dari isi berkasnya, jadi
 * "Nirmala UI" biasa dan tebal yang dipakai bersama dianggap satu font, dan keduanya tercetak sama tebal.
 */
function singleFont(bytes, index) {
  if (!index || bytes.toString('latin1', 0, 4) !== 'ttcf') return bytes;
  const start = bytes.readUInt32BE(12 + 4 * index);
  const tables = bytes.readUInt16BE(start + 4);
  const header = Buffer.from(bytes.subarray(start, start + 12 + 16 * tables));
  const parts = [header];
  let offset = header.length;
  for (let entry = 12; entry < header.length; entry += 16) {
    const from = header.readUInt32BE(entry + 8);
    const length = header.readUInt32BE(entry + 12);
    const padding = -length & 3; // setiap tabel mulai di kelipatan 4
    parts.push(bytes.subarray(from, from + length), Buffer.alloc(padding));
    header.writeUInt32BE(offset, entry + 8);
    offset += length + padding;
  }
  return Buffer.concat(parts);
}

/**
 * Bengkel teks: semua tulisan stempel dibuat di dokumen sementara, fontnya disusutkan di sana, lalu
 * hasilnya dipindahkan ke dokumen pengguna. subsetFonts() tidak boleh dijalankan pada dokumen pengguna
 * karena ikut memangkas font formulir, sehingga kolom isian tidak bisa lagi mengetik huruf lain.
 */
function createTextForge(mupdf, notes) {
  const scratch = new mupdf.PDFDocument();
  const painter = core.createTextPainter(mupdf, scratch);
  // Satu kamus Resources untuk semua form, supaya ratusan nomor halaman tidak membawa ratusan kamus font.
  const resources = scratch.addObject(scratch.newDictionary());
  const holder = scratch.newDictionary();
  holder.put('Resources', resources);
  const forms = [];
  const formIndex = new Map();
  const checkedFonts = new Set();
  const shapingFonts = new Map(); // font yang dimuat sendiri untuk mesin HTML
  const shapedFaces = new Map(); // font yang benar-benar dipakai hasil susunan, menurut pointer-nya
  const writtenGlyphs = new Map(); // nomor objek font → lebar dan huruf asli tiap glyph yang tergambar

  const openFont = (desc) => new mupdf.Font(desc.postScript || desc.family, singleFont(fs.readFileSync(desc.filePath), desc.subfontIndex || 0), 0);

  /** Pelukis teks bersama membuka koleksi font apa adanya, jadi fontnya ditukar dengan anggota yang benar; lihat singleFont(). */
  const checkedFaces = new Set();
  const separateFace = (face, { bold, italic }) => {
    if (face.builtin || checkedFaces.has(face)) return;
    checkedFaces.add(face);
    const desc = fontCatalog.resolveFontDescriptor(face.family, bold, italic);
    if (!desc.subfontIndex) return;
    const shared = face.font;
    face.font = openFont(desc);
    destroyQuietly(shared);
  };

  const checkFont = ({ family, bold, italic }) => {
    const key = `${family}|${bold}|${italic}`;
    if (checkedFonts.has(key)) return;
    checkedFonts.add(key);
    const used = fontCatalog.resolveFontDescriptor(family, bold, italic).family;
    if (family && !sameFamily(family, used) && !(/^times$/i.test(family) && /^times/i.test(used))) {
      notes.add(`Font "${family}" tidak terpasang di komputer ini, jadi dipakai ${used}.`);
    }
  };

  const noteMissing = (ch) =>
    notes.group('glyph', ch, (chars) => `Karakter ${chars.slice(0, 12).join(' ')} tidak ada di font yang dipilih maupun font penggantinya, jadi tercetak sebagai kotak kosong.`);

  /** Font simbol dan emoji Windows. Katalog font sengaja tidak menawarkannya untuk naskah, jadi dibuka lewat nama filenya. */
  let symbols;
  const symbolFace = () => {
    if (symbols === undefined) {
      try {
        const font = new mupdf.Font('SegoeUISymbol', fs.readFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts', 'seguisym.ttf')), 0);
        symbols = { key: 'simbol', family: 'Segoe UI Symbol', font, ref: null, builtin: false, synthBold: false, synthItalic: false, isBold: true, isItalic: true };
      } catch {
        symbols = null;
      }
    }
    return symbols;
  };
  const canDraw = (face, ch) => (face.builtin ? ch === '?' || core.winAnsiLiteral(ch) !== '(?)' : face.font.encodeCharacter(ch.codePointAt(0)) > 0);

  /** Pindahkan karakter yang tidak dikenal font teks ke font simbol; yang tetap tidak ada dilaporkan. */
  const withSymbols = (run, size) => {
    if ([...run.text].every((ch) => canDraw(run.face, ch))) return [run];
    const pieces = [];
    for (const ch of run.text) {
      let face = run.face;
      if (!canDraw(face, ch)) {
        if (symbolFace() && canDraw(symbolFace(), ch)) face = symbolFace();
        else noteMissing(ch);
      }
      const width = face.font.advanceGlyph(face.font.encodeCharacter(ch.codePointAt(0))) * size;
      const last = pieces[pieces.length - 1];
      if (last?.face === face) {
        last.text += ch;
        last.width += width;
      } else pieces.push({ face, text: ch, width });
    }
    return pieces;
  };

  /** Catat glyph yang tergambar. Mengembalikan false bila glyph itu sudah tercatat sebagai huruf lain. */
  const recordGlyph = ({ ref, font }, gid, characters) => {
    const id = ref.asIndirect();
    if (!writtenGlyphs.has(id)) writtenGlyphs.set(id, { ref, glyphs: new Map() });
    const { glyphs } = writtenGlyphs.get(id);
    if (!glyphs.get(gid)?.characters.length) glyphs.set(gid, { characters, width: Math.round(font.advanceGlyph(gid) * 1000) });
    return glyphs.get(gid).characters.join() === characters.join();
  };

  const loadShapingFont = (families, bold, italic) => {
    for (const family of families) {
      const desc = fontCatalog.resolveFontDescriptor(family, bold, italic);
      if (desc.kind !== 'truetype') continue;
      const key = `${desc.filePath}|${desc.subfontIndex || 0}`;
      if (!shapingFonts.has(key)) {
        try {
          shapingFonts.set(key, openFont(desc));
        } catch {
          shapingFonts.set(key, null);
        }
      }
      if (shapingFonts.get(key)) return shapingFonts.get(key);
    }
    return null;
  };

  /** Font cadangan disimpan MuPDF antar-dokumen, jadi bisa datang dari pekerjaan sebelumnya; pegang rujukannya sendiri. */
  const shapedFace = (pointer) => {
    if (!shapedFaces.has(pointer)) {
      const font = new mupdf.Font(pointer);
      shapedFaces.set(pointer, { font, ref: null, isBold: font.isBold(), isItalic: font.isItalic() });
    }
    return shapedFaces.get(pointer);
  };

  /**
   * Susun satu baris aksara kompleks lewat mesin HTML MuPDF, yang menyambung huruf (HarfBuzz) dan
   * mengatur arah kanan-ke-kiri. Yang diambil hanya nomor glyph dan posisinya.
   */
  const shape = (text, { family, bold, italic, size }) => {
    const embeddable = { Helvetica: 'Arial', 'Times Roman': 'Times New Roman', Courier: 'Courier New' };
    const resolved = fontCatalog.resolveFontDescriptor(family, bold, italic).family;
    const primary = loadShapingFont([embeddable[resolved] || resolved], bold, italic);
    const EM = 100;
    const glyphs = [];
    let doc = null;
    let page = null;
    let device = null;
    // Untuk font cadangan MuPDF mengirim nama kosong sebagai teks "undefined" dan hanya mengingat satu
    // font per aksara, jadi selalu berikan yang tegak biasa; tebalnya ditiru saat digambar.
    mupdf.installLoadFontFunction((name, script) => {
      if (name === PRIMARY_FAMILY) return primary;
      if (name && name !== 'undefined') return null;
      return loadShapingFont(SCRIPT_FONTS[script] || (INDIC_SCRIPTS.includes(script) ? ['Nirmala UI'] : ['Segoe UI', 'Segoe UI Symbol', 'Segoe UI Historic']), false, false);
    });
    try {
      const html =
        `<html><head><style>@page{margin:0}body{margin:0}p{margin:0;white-space:pre;font-family:${PRIMARY_FAMILY};font-size:${EM}pt;line-height:2}</style></head>` +
        `<body><p dir="${RTL_FIRST.test(text) ? 'rtl' : 'ltr'}">${escapeHtml(text)}</p></body></html>`;
      doc = mupdf.Document.openDocument(Buffer.from(html, 'utf8'), 'text/html');
      doc.layout(EM * 2 * ([...text].length + 2), EM * 4, EM);
      page = doc.loadPage(0);
      device = new mupdf.Device({
        fillText(textObject) {
          textObject.walk({
            showGlyph(font, trm, gid, unicode) {
              // unicode < 0: pecahan kedua dari huruf sebelumnya; gid < 0: huruf yang melebur ke glyph sebelumnya (ligatur).
              if (gid >= 0) glyphs.push({ face: shapedFace(font.pointer), gid, characters: unicode < 0 ? [] : [unicode], x: trm[4] / EM, y: trm[5] / EM });
              else if (unicode >= 0) glyphs[glyphs.length - 1]?.characters.push(unicode);
            },
          });
        },
      });
      page.run(device, mupdf.Matrix.identity);
      device.close();
    } finally {
      mupdf.installLoadFontFunction(null);
      destroyQuietly(device, page, doc);
    }
    if (!glyphs.length) return null;

    const advanceOf = (g) => g.face.font.advanceGlyph(g.gid);
    for (const g of glyphs) {
      if (g.gid !== 0 || !(g.characters[0] > 32)) continue;
      const ch = String.fromCodePoint(g.characters[0]);
      if (!symbolFace() || !canDraw(symbolFace(), ch)) {
        noteMissing(ch);
        continue;
      }
      const gid = symbolFace().font.encodeCharacter(g.characters[0]);
      const extra = symbolFace().font.advanceGlyph(gid) - advanceOf(g); // lebarnya beda dengan kotak kosong yang digantikannya
      for (const other of glyphs) if (other.x > g.x) other.x += extra;
      Object.assign(g, { face: symbolFace(), gid });
    }
    const baseline = (glyphs.find((g) => advanceOf(g) > 0) || glyphs[0]).y; // harakat punya lebar 0 dan letaknya naik-turun
    let left = Infinity;
    let right = -Infinity;
    for (const g of glyphs) {
      g.y = baseline - g.y;
      left = Math.min(left, g.x);
      right = Math.max(right, g.x + advanceOf(g));
    }
    glyphs.forEach((g) => (g.x -= left));

    // Glyph tanpa huruf sendiri, atau yang mundur ke kiri huruf sebelumnya, disatukan dengan huruf itu. Tanpa ini hasil
    // salinnya berisi huruf berlebih dan terputus di tengah kata, sehingga katanya tidak bisa dicari.
    const clusters = [];
    for (const g of glyphs) {
      clusters.push({ glyphs: [g], characters: [...g.characters], left: g.x });
      while (clusters.length > 1) {
        const last = clusters[clusters.length - 1];
        const previous = clusters[clusters.length - 2];
        const isReordered = last.left < previous.left && REORDERED_SCRIPT.test(String.fromCodePoint(...last.characters));
        if (last.characters.length && !isReordered) break;
        previous.glyphs.push(...last.glyphs);
        previous.characters.push(...last.characters);
        previous.left = Math.min(previous.left, last.left);
        clusters.pop();
      }
    }
    // Digambar dari kiri ke kanan; urutan bacanya sudah dipegang `characters`.
    clusters.forEach((cluster) => cluster.glyphs.sort((a, b) => a.x - b.x));
    return { size, bold, italic: italic ? primary?.pointer : null, width: (right - left) * size, clusters };
  };

  const drawShaped = (line, { x, y, color }) => {
    const rgb = hexToRgb01(color).map(num).join(' ');
    const out = ['q', `${rgb} rg ${rgb} RG`, 'BT'];
    let current = null;
    let skew = 0;
    for (const { glyphs, characters } of line.clusters) {
      const shown = [];
      let readable = glyphs.length === 1;
      for (const g of glyphs) {
        if (g.face !== current) {
          current = g.face;
          if (!current.ref) current.ref = scratch.addFont(current.font);
          skew = line.italic === current.font.pointer && !current.isItalic ? 0.2126 : 0;
          const name = core.addPageResource(scratch, holder, 'Font', current.ref, 'PSFont');
          shown.push(`/${name} ${num(line.size)} Tf ${line.bold && !current.isBold ? `2 Tr ${num(line.size * 0.028)} w 1 j` : '0 Tr'}`);
        }
        if (!recordGlyph(current, g.gid, g.characters)) readable = false;
        shown.push(`1 0 ${skew} 1 ${num(x + g.x * line.size)} ${num(y + g.y * line.size)} Tm <${hex16(g.gid)}> Tj`);
      }
      // Yang tidak bisa dibaca balik dari nomor glyph-nya diberi teks asli.
      out.push(...(readable ? shown : [`/Span <</ActualText <feff${utf16Hex(characters)}>>> BDC`, ...shown, 'EMC']));
    }
    out.push('ET', 'Q');
    return out.join('\n');
  };

  /** Ukur satu baris. Hasilnya punya `width` dan `draw({x, y, color})` yang mengembalikan operator PDF. */
  const layout = (text, style) => {
    checkFont(style);
    if (COMPLEX_SCRIPT.test(text)) {
      let shaped = null;
      try {
        shaped = shape(String(text).replace(/[\r\n\u0000-\u001f]/g, ' ').normalize('NFC'), style);
      } catch {
        shaped = null;
      }
      if (shaped) return { width: shaped.width, draw: (at) => drawShaped(shaped, at) };
      notes.add('Teks beraksara Arab, Ibrani, India, atau Jawa tidak bisa disambung hurufnya di komputer ini, jadi tercetak huruf demi huruf.');
    }
    const line = painter.layout(String(text).replace(INVISIBLE, ''), style);
    line.runs.forEach((run) => separateFace(run.face, style));
    line.runs = line.runs.flatMap((run) => withSymbols(run, style.size));
    line.width = line.runs.reduce((sum, run) => sum + run.width, 0);
    return {
      width: line.width,
      draw: (at) => {
        const ops = painter.ops(holder, line, at);
        for (const run of line.runs) {
          if (run.face.builtin) continue;
          for (const ch of run.text) recordGlyph(run.face, run.face.font.encodeCharacter(ch.codePointAt(0)), [ch.codePointAt(0)]);
        }
        return ops;
      },
    };
  };

  /**
   * Daftarkan operator sebagai form; isi yang sama untuk stempel yang sama hanya disimpan sekali.
   * `group` membuat form dicampur sebagai satu kesatuan, sehingga huruf yang bertumpuk tidak tampak lebih gelap.
   */
  const addForm = (scope, bbox, ops, { group = false, opacity = 1 } = {}) => {
    const key = `${scope}|${bbox.map(num).join(' ')}|${opacity}|${ops}`;
    if (formIndex.has(key)) return formIndex.get(key);
    const state = opacity < 1 ? `/${core.addOpacityState(scratch, holder, opacity)} gs\n` : '';
    const form = scratch.addStream(`${state}${ops}`, {});
    form.put('Type', scratch.newName('XObject'));
    form.put('Subtype', scratch.newName('Form'));
    form.put('BBox', bbox.map((v) => +v.toFixed(3)));
    form.put('Resources', resources);
    if (group) form.put('Group', transparencyGroup(scratch));
    forms.push(form);
    formIndex.set(key, forms.length - 1);
    return forms.length - 1;
  };

  /** Pindahkan semua form ke dokumen pengguna sekali jalan. Hasilnya rujukan sesuai urutan addForm(). */
  const graftInto = (pdfDoc) => {
    if (!forms.length) return [];
    // Teks biasa dan teks bersambung bisa memakai objek font yang sama, jadi petanya memuat keduanya.
    for (const { ref, glyphs } of writtenGlyphs.values()) {
      ref.put('ToUnicode', scratch.addStream(toUnicodeCMap(glyphs), {}));
      // MuPDF menulis lebar semua glyph di font (18 KB teks polos untuk Arial), padahal yang terpakai hanya belasan.
      const widths = scratch.newArray();
      for (const [gid, { width }] of [...glyphs].sort(([a], [b]) => a - b)) [gid, gid, width].forEach((v) => widths.push(v));
      ref.get('DescendantFonts', 0).put('W', widths);
    }
    // subsetFonts() hanya melihat glyph yang tergambar di halaman, jadi semua form dipanggil dari satu halaman sementara.
    const xobjects = scratch.newDictionary();
    const list = scratch.newArray();
    forms.forEach((form, i) => {
      xobjects.put(`F${i}`, form);
      list.push(form);
    });
    const pageResources = scratch.newDictionary();
    pageResources.put('XObject', xobjects);
    scratch.insertPage(-1, scratch.addPage([0, 0, 10, 10], 0, pageResources, forms.map((_, i) => `/F${i} Do`).join('\n')));
    try {
      scratch.subsetFonts();
    } catch {
      notes.add('Font tidak bisa diringkas, jadi tersimpan utuh dan ukuran file lebih besar dari biasanya. Tampilannya tidak berbeda.');
    }
    const map = pdfDoc.newGraftMap();
    try {
      const grafted = map.graftObject(list);
      return forms.map((_, i) => grafted.get(i));
    } finally {
      destroyQuietly(map);
    }
  };

  return {
    layout,
    addForm,
    graftInto,
    destroy: () => {
      painter.destroy();
      for (const face of shapedFaces.values()) destroyQuietly(face.font);
      destroyQuietly(...shapingFonts.values(), symbols?.font, scratch);
    },
  };
}

function transparencyGroup(pdfDoc) {
  const group = pdfDoc.newDictionary();
  group.put('Type', pdfDoc.newName('Group'));
  group.put('S', pdfDoc.newName('Transparency'));
  group.put('I', pdfDoc.newBoolean(true));
  return group;
}

// ============================================================================
// 6. TOKEN & GAYA NOMOR
// ============================================================================
const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const DAYS = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const two = (n) => String(n).padStart(2, '0');

function formatDate(date, pattern) {
  return pattern.replace(/'([^']*)'|y{4}|y{2}|m{1,4}|d{1,4}/gi, (part, literal) => {
    if (literal !== undefined) return literal;
    switch (part.toLowerCase()) {
      case 'yyyy': return String(date.getFullYear());
      case 'yy': return two(date.getFullYear() % 100);
      case 'mmmm': return MONTHS[date.getMonth()];
      case 'mmm': return MONTHS_SHORT[date.getMonth()];
      case 'mm': return two(date.getMonth() + 1);
      case 'm': return String(date.getMonth() + 1);
      case 'dddd': return DAYS[date.getDay()];
      case 'ddd': return DAYS[date.getDay()].slice(0, 3);
      case 'dd': return two(date.getDate());
      default: return String(date.getDate());
    }
  });
}

function formatTime(date, pattern) {
  return pattern.replace(/'([^']*)'|h{1,2}|m{1,2}|s{1,2}/gi, (part, literal) => {
    if (literal !== undefined) return literal;
    const value = { h: date.getHours(), m: date.getMinutes(), s: date.getSeconds() }[part[0].toLowerCase()];
    return part.length === 2 ? two(value) : String(value);
  });
}

const TOKENS = {
  n: 'n', page: 'n', total: 'total', tanggal: 'tanggal', date: 'tanggal', jam: 'jam', time: 'jam',
  nama_file: 'nama_file', filename: 'nama_file', file: 'nama_file', judul: 'judul', title: 'judul', bates: 'bates',
};

function createTokens({ pdfDoc, filePath, notes }, { now, dateFormat, timeFormat } = {}) {
  const given = now === undefined || now === null || now === '' ? new Date() : new Date(now);
  const when = Number.isNaN(given.getTime()) ? new Date() : given;
  const fileName = path.basename(filePath, path.extname(filePath));
  const title = () => {
    const value = String(pdfDoc.getMetaData('info:Title') || '').trim();
    if (!value) notes.add('Dokumen ini tidak punya judul di propertinya, jadi {judul} diisi nama file.');
    return value || fileName;
  };
  // `values` = { n, total, bates }; `bates` berupa fungsi karena pengaturannya hanya diperiksa bila tokennya dipakai.
  return (template, values) =>
    String(template ?? '').replace(/\{([a-z_]+)(?::([^{}]*))?\}/gi, (whole, name, format) => {
      switch (TOKENS[name.toLowerCase()]) {
        case 'n': return String(values.n);
        case 'total': return String(values.total);
        case 'bates': return values.bates();
        case 'tanggal': return formatDate(when, format || dateFormat || 'dd/mm/yyyy');
        case 'jam': return formatTime(when, format || timeFormat || 'HH.mm');
        case 'nama_file': return fileName;
        case 'judul': return title();
        default:
          notes.add(`Kode ${whole} tidak dikenal, jadi dicetak apa adanya. Yang tersedia: {n}, {total}, {tanggal}, {jam}, {nama_file}, {judul}, {bates}.`);
          return whole;
      }
    });
}

const NUMBER_STYLES = {
  decimal: 'D', D: 'D', 1: 'D', roman: 'r', r: 'r', i: 'r', ROMAN: 'R', R: 'R', I: 'R', alpha: 'a', a: 'a', ALPHA: 'A', A: 'A',
};

function toRoman(n) {
  const table = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let out = '';
  for (const [value, letters] of table) {
    while (n >= value) {
      out += letters;
      n -= value;
    }
  }
  return out;
}

function formatNumber(n, style, digits, notes) {
  const lower = style.toLowerCase();
  if (lower === 'r' || lower === 'a') {
    const limit = lower === 'r' ? 3999 : 26 * 20;
    if (n < 1 || n > limit) {
      notes.add(`Nomor ${n} tidak bisa ditulis dengan angka Romawi atau huruf, jadi ditulis sebagai angka biasa.`);
    } else {
      // Seperti label halaman PDF: a…z, lalu aa, bb, cc.
      const text = lower === 'r' ? toRoman(n) : String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.ceil(n / 26));
      return style === lower ? text : text.toUpperCase();
    }
  }
  return `${n < 0 ? '-' : ''}${String(Math.abs(n)).padStart(digits, '0')}`;
}

/**
 * Penomoran halaman.
 *  - countFrom 'range'    : `start` adalah nomor halaman PERTAMA yang distempel.
 *  - countFrom 'document' : nomor mengikuti letak halaman di dokumen (halaman 5 tetap bernomor start+4).
 * {total} selalu nomor terakhir pada hitungan yang sama, sehingga "3 dari 10" tidak pernah menjadi "12 dari 10".
 */
function createNumbering({ start, countFrom, style = 'decimal', digits = 1 }, pages, pageCount, notes) {
  const code = NUMBER_STYLES[style];
  if (!code) throw new StampError(`Gaya nomor "${style}" tidak dikenal.`, 'BAD_VALUE');
  const byDocument = countFrom === 'document';
  const order = new Map(pages.map((pageIndex, k) => [pageIndex, k]));
  const write = (n) => formatNumber(n, code, clamp(digits, 1, 15), notes);
  return {
    at: (pageIndex) => write(start + (byDocument ? pageIndex : order.get(pageIndex))),
    orderOf: (pageIndex) => order.get(pageIndex),
    total: write(start + (byDocument ? pageCount : pages.length) - 1),
  };
}

function formatBates(value, { prefix = '', suffix = '', digits = 6 }) {
  return `${prefix}${String(value).padStart(digits, '0')}${suffix}`;
}

function readBatesOptions(o = {}, defaults = {}) {
  const digits = wholeNumber(o.digits, 6, 'Jumlah digit');
  if (digits < 1 || digits > 15) throw new StampError('Jumlah digit harus antara 1 dan 15.', 'BAD_VALUE');
  const start = wholeNumber(o.startNumber, 1, 'Nomor awal');
  if (start < 0) throw new StampError('Nomor awal harus 0 atau lebih.', 'BAD_VALUE');
  return { prefix: String(o.prefix ?? defaults.prefix ?? ''), suffix: String(o.suffix ?? ''), digits, start };
}

// ============================================================================
// 7. GAMBAR & HALAMAN PDF SEBAGAI BAHAN STEMPEL
// ============================================================================
/**
 * Orientasi EXIF (1–8). Foto ponsel sering tersimpan miring dan hanya ditandai lewat nilai ini; layar
 * menampilkannya tegak, tetapi PDF tidak mengenal EXIF sehingga harus diputar lewat matriks.
 */
function imageOrientation(bytes) {
  try {
    let tiff = -1;
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      for (let p = 2; p + 4 <= bytes.length && bytes[p] === 0xff; ) {
        const marker = bytes[p + 1];
        if (marker === 0xff) {
          p++;
          continue;
        }
        if (marker === 0xda || marker === 0xd9) break;
        if (marker === 0xe1 && bytes.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
          tiff = p + 10;
          break;
        }
        p += 2 + bytes.readUInt16BE(p + 2);
      }
    } else if (['II*\0', 'MM\0*'].includes(bytes.toString('latin1', 0, 4))) tiff = 0;
    if (tiff < 0) return 1;
    const little = bytes[tiff] === 0x49;
    const u16 = (o) => (little ? bytes.readUInt16LE(o) : bytes.readUInt16BE(o));
    const ifd = tiff + (little ? bytes.readUInt32LE(tiff + 4) : bytes.readUInt32BE(tiff + 4));
    for (let i = 0; i < u16(ifd); i++) {
      const entry = ifd + 2 + i * 12;
      if (u16(entry) === 0x0112) return clamp(u16(entry + 8), 1, 8);
    }
  } catch {
    // blok EXIF rusak: perlakukan gambar apa adanya
  }
  return 1;
}

/** Matriks dari bujur sangkar satuan gambar ke kotak w × h, sudah tegak menurut orientasi EXIF. */
function orientationMatrix(orientation, w, h) {
  return [
    [w, 0, 0, h, 0, 0],
    [-w, 0, 0, h, w, 0],
    [-w, 0, 0, -h, w, h],
    [w, 0, 0, -h, 0, h],
    [0, -h, -w, 0, w, h],
    [0, -h, w, 0, 0, h],
    [0, h, w, 0, 0, 0],
    [0, h, -w, 0, w, 0],
  ][orientation - 1];
}

function readImageBytes({ imageDataUrl, imagePath }, label) {
  if (imageDataUrl) {
    const decoded = core.decodeDataUrl(imageDataUrl);
    if (!decoded) throw new StampError(`Gambar ${label} tidak bisa dibaca. Pilih ulang file gambarnya.`, 'BAD_IMAGE');
    return decoded.bytes;
  }
  if (!imagePath) throw new StampError(`Pilih gambar untuk ${label} terlebih dahulu.`, 'NO_IMAGE');
  if (!fs.existsSync(imagePath)) throw new StampError(`File gambar "${path.basename(imagePath)}" tidak ditemukan.`, 'BAD_IMAGE');
  try {
    return fs.readFileSync(imagePath);
  } catch {
    throw new StampError(`File gambar "${path.basename(imagePath)}" tidak bisa dibaca. Tutup aplikasi yang sedang memakainya, lalu coba lagi.`, 'BAD_IMAGE');
  }
}

/** Gambar → bahan stempel { ref(), width, height, matrix } dengan ukuran alami dalam titik. */
function imageArt(mupdf, pdfDoc, bytes, label) {
  let image = null;
  try {
    image = new mupdf.Image(bytes);
    const dpi = (value) => (value >= 30 ? value : 96); // banyak gambar menyimpan resolusi 0 atau 1 yang tidak berarti
    const rawW = (image.getWidth() * 72) / dpi(image.getXResolution());
    const rawH = (image.getHeight() * 72) / dpi(image.getYResolution());
    if (!(rawW > 0 && rawH > 0)) throw new Error('kosong');
    const orientation = imageOrientation(bytes);
    const [width, height] = orientation >= 5 ? [rawH, rawW] : [rawW, rawH];
    const ref = pdfDoc.addImage(image);
    return { key: `img${ref.asIndirect()}`, ref: () => ref, width, height, matrix: orientationMatrix(orientation, width, height) };
  } catch {
    throw new StampError(`Gambar ${label} rusak atau formatnya tidak didukung. Pakai PNG, JPG, BMP, GIF, atau TIFF.`, 'BAD_IMAGE');
  } finally {
    destroyQuietly(image);
  }
}

/** Yang harus tersisa dari operator teks yang dibuang: ' dan " juga pindah baris, dan " mengatur spasi untuk teks sesudahnya. */
function textStateLeft(bytes, at, code) {
  if (code !== OP["'"] && code !== OP['"']) return '';
  const spacing = code === OP['"'] ? /^([-+.\d]+)\s+([-+.\d]+)/.exec(bytes.latin1Slice(at.operands, at.start)) : null;
  return spacing ? `${spacing[1]} Tw ${spacing[2]} Tc T*` : 'T*';
}

/**
 * Isi tanpa pembungkus layer: yang tampil menjadi isi biasa, yang dimatikan dibuang. Hanya operator penggambarnya yang
 * dibuang, karena matriks, warna, dan klip di dalam layer mati tetap berlaku bagi isi sesudahnya.
 * Mengembalikan null bila tidak ada layer di dalamnya.
 */
function withoutLayerBlocks(bytes, isShown) {
  const pieces = [];
  const open = [];
  let pos = 0;
  let hidden = 0;
  const replace = (at, text) => {
    pieces.push(bytes.subarray(pos, at.operands < 0 ? at.start : at.operands), Buffer.from(text));
    pos = at.end;
  };
  scanOperators(bytes, (code, at) => {
    if (code === OP.BMC || code === OP.BDC) {
      const isLayer = code === OP.BDC && at.nameStart > at.operands + 1 && bytes.latin1Slice(at.operands, at.operands + 3) === '/OC';
      const isOff = isLayer && !isShown(nameBefore(bytes, at));
      open.push({ isLayer, isOff });
      if (isOff) hidden++;
      if (isLayer) replace(at, '');
    } else if (code === OP.EMC) {
      const block = open.pop();
      if (block?.isOff) hidden--;
      if (block?.isLayer) replace(at, '');
    } else if (hidden && PAINTS_PATH.has(code)) replace(at, 'n');
    else if (hidden && SHOWS_TEXT.has(code)) replace(at, textStateLeft(bytes, at, code));
    else if (hidden && (code === OP.Do || code === OP.BI)) replace(at, '');
  });
  if (!pieces.length) return null;
  pieces.push(bytes.subarray(pos));
  return Buffer.concat(pieces);
}

/**
 * Penilai layer: apakah isi yang memakai `layer` sedang tampil di layar? Status setiap layer ditanyakan ke MuPDF,
 * tetapi syarat gabungan (OCMD) dihitung sendiri karena MuPDF keliru menilai AllOn, AnyOff, dan VE.
 */
function createLayerJudge(mupdf, src) {
  const answers = new Map();
  const listOf = (array, from = 0) => Array.from({ length: array.length - from }, (_, k) => array.get(from + k));
  const ask = (layer) => {
    const resources = src.newDictionary();
    resources.put('Properties', src.newDictionary());
    resources.get('Properties').put('L', layer);
    const last = src.countPages();
    src.insertPage(-1, src.addPage([0, 0, 4, 4], 0, resources, '/OC /L BDC 0 0 4 4 re f EMC'));
    const shown = snapshot(mupdf, src, last).pixels[0] < 128;
    src.deletePage(last);
    return shown;
  };
  const holds = (rule) => {
    if (!rule.isArray()) return isShown(rule);
    const parts = listOf(rule, 1);
    const operator = String(rule.get(0));
    if (operator === '/Not') return !holds(parts[0]);
    return operator === '/And' ? parts.every(holds) : parts.some(holds);
  };
  const judge = (membership) => {
    if (membership.get('VE').isArray()) return holds(membership.get('VE'));
    const groups = membership.get('OCGs');
    const states = (groups.isArray() ? listOf(groups) : [groups]).filter((group) => group.isDictionary()).map(isShown);
    if (!states.length) return true;
    switch (String(membership.get('P'))) {
      case '/AllOn': return states.every(Boolean);
      case '/AnyOff': return !states.every(Boolean);
      case '/AllOff': return !states.some(Boolean);
      default: return states.some(Boolean);
    }
  };
  function isShown(layer) {
    if (!layer.isDictionary()) return true;
    const key = idOf(layer) || layer.toString();
    if (!answers.has(key)) answers.set(key, String(layer.get('Type')) === '/OCMD' ? judge(layer) : ask(layer));
    return answers.get(key);
  }
  return isShown;
}

/**
 * Jadikan halaman pertama `src` persis seperti tampilannya di layar, tanpa layer dan tanpa komentar terpisah. Layer yang
 * tercangkok ke dokumen lain kehilangan statusnya, sehingga isi yang dimatikan di sumbernya akan muncul di stempel.
 * @returns {{dropped:boolean, faithful:boolean}} ada isi tak tampak yang dibuang; tampilannya tetap sama
 */
function flattenToVisible(mupdf, src) {
  const pageObj = src.findPage(0).resolve();
  const judge = createLayerJudge(mupdf, src);
  let dropped = false;
  const isShown = (layer) => {
    const shown = judge(layer);
    dropped = dropped || !shown;
    return shown;
  };

  const annots = pageObj.get('Annots');
  if (annots.isArray()) {
    const visible = src.newArray();
    annots.forEach((annot) => {
      const flags = annot.get('F').isNumber() ? annot.get('F').asNumber() : 0;
      // 32 = tidak tampil di layar, 4 = ikut tercetak. bake() mengabaikan keduanya dan tetap menggambarnya.
      if (flags & 32) dropped = dropped || Boolean(flags & 4);
      else if (isShown(annot.get('OC'))) visible.push(annot);
    });
    pageObj.put('Annots', visible);
  }
  src.bake(true, true);
  if (!core.getCatalog(src).get('OCProperties').isDictionary()) return { dropped, faithful: true };

  // Syarat gabungan ditulis ulang menjadi bentuk yang dinilai benar oleh MuPDF, supaya gambar pembandingnya juga benar.
  const never = src.addObject(src.newDictionary());
  never.put('Type', src.newName('OCG'));
  never.put('Usage', { View: { ViewState: src.newName('OFF') } });
  for (const rule of findLayers(src).filter((layer) => String(layer.get('Type')) === '/OCMD')) {
    const shown = judge(rule);
    rule.delete('VE');
    rule.put('P', src.newName(shown ? 'AllOff' : 'AnyOn'));
    rule.put('OCGs', shown ? src.newArray() : never);
  }
  const before = snapshot(mupdf, src, 0);
  const visited = new Set();
  const propertyLists = [];
  const flatten = (bytes, resources) => bytes && withoutLayerBlocks(bytes, (name) => isShown(resources.get('Properties', name)));
  const visit = (resources) => {
    if (!resources.isDictionary()) return;
    if (resources.get('Properties').isDictionary()) propertyLists.push(resources.get('Properties'));
    for (const kind of ['XObject', 'Pattern']) {
      const entries = [];
      resources.get(kind).forEach((ref, name) => ref.isStream() && entries.push([name, ref]));
      for (const [name, ref] of entries) {
        if (!isShown(ref.get('OC'))) {
          resources.get(kind).put(name, emptyForm(src));
          continue;
        }
        ref.delete('OC');
        if (visited.has(idOf(ref)) || String(ref.get('Subtype')) === '/Image') continue;
        visited.add(idOf(ref));
        const own = ref.get('Resources');
        const rewritten = flatten(streamBytes(ref), own.isDictionary() ? own : resources);
        if (rewritten) ref.writeStream(rewritten);
        visit(own);
      }
    }
  };
  const resources = pageObj.getInheritable('Resources');
  const rewritten = flatten(readContent(pageObj).data, resources);
  if (rewritten) setContents(src, pageObj, [src.addStream(rewritten, {})]);
  visit(resources);
  // Nama layer dilepas terakhir, karena form tanpa Resources sendiri masih memakai daftar milik halaman.
  for (const list of propertyLists) {
    const layers = [];
    list.forEach((entry, name) => ['/OCG', '/OCMD'].includes(String(entry.get('Type'))) && layers.push(name));
    layers.forEach((name) => list.delete(name));
  }
  return { dropped, faithful: changedPixels(before, snapshot(mupdf, src, 0)) <= MAX_CHANGED_PIXELS };
}

/** Satu halaman PDF lain → bahan stempel, lengkap dengan komentar dan isian formulir yang terlihat di sana. */
function pdfPageArt(mupdf, pdfDoc, { pdfPath, pdfPassword = '', pdfPageIndex = 0 }, label, notes) {
  if (!pdfPath) throw new StampError(`Pilih file PDF untuk ${label} terlebih dahulu.`, 'NO_PDF');
  let src = null;
  let map = null;
  try {
    try {
      src = core.openAuthenticatedPdf(mupdf, pdfPath, pdfPassword);
    } catch (err) {
      if (!(err instanceof core.PdfOpenError)) throw err;
      // Kode dibedakan supaya UI tidak meminta password dokumen utama.
      throw new StampError(`PDF untuk ${label} ("${path.basename(pdfPath)}"): ${err.message}`, `ART_${err.code}`);
    }
    const total = src.countPages();
    const index = wholeNumber(pdfPageIndex, 0, 'Nomor halaman PDF watermark');
    if (index < 0 || index >= total) throw new StampError(`Halaman ${index + 1} tidak ada di "${path.basename(pdfPath)}" (${total} halaman).`, 'BAD_PAGE');
    if (total > 1) src.rearrangePages([index]);
    const pageObj = src.findPage(0).resolve();
    if (!readContent(pageObj).readable) throw new StampError(`Halaman ${index + 1} di "${path.basename(pdfPath)}" rusak, jadi tidak bisa dipakai sebagai ${label}.`, 'BAD_PAGE');
    const { dropped, faithful } = flattenToVisible(mupdf, src);
    if (!faithful) {
      throw new StampError(`Layer di "${path.basename(pdfPath)}" tidak bisa diratakan untuk dijadikan ${label}. Simpan ulang PDF itu tanpa layer, misalnya dengan mencetaknya ke PDF.`, 'ART_LAYERS');
    }
    if (dropped) notes.add(`Bagian "${path.basename(pdfPath)}" yang tidak tampil di layar (layer yang dimatikan atau khusus cetak) tidak ikut ditempel.`);
    const page = src.loadPage(0);
    let frame;
    try {
      frame = core.getPageFrame(mupdf, page);
    } finally {
      destroyQuietly(page);
    }
    const content = readContent(pageObj);
    const info = analyzeContent(content.data);
    const form = src.addStream(Buffer.concat([Buffer.from('q\n'.repeat(info.missingOpeners)), content.data, Buffer.from(`\n${info.closers}\n`)]), {});
    form.put('Type', src.newName('XObject'));
    form.put('Subtype', src.newName('Form'));
    form.put('BBox', frame.userRect({ x: 0, y: 0, w: frame.width, h: frame.height }));
    form.put('Matrix', mupdf.Matrix.invert(frame.toUser));
    const resources = pageObj.getInheritable('Resources');
    form.put('Resources', resources && !resources.isNull() ? resources : src.newDictionary());
    const group = transparencyGroup(src);
    const space = pageObj.get('Group').isNull() ? null : pageObj.get('Group', 'CS');
    if (space && !space.isNull()) group.put('CS', space);
    form.put('Group', group);
    map = pdfDoc.newGraftMap();
    const ref = map.graftObject(form);
    return { key: `pdf${ref.asIndirect()}`, ref: () => ref, width: frame.width, height: frame.height, matrix: null };
  } finally {
    destroyQuietly(map, src);
  }
}

// ============================================================================
// 8. MERENCANAKAN & MENEMPEL STEMPEL
// ============================================================================
// Latar dilebihkan sedikit dari halaman; pas di tepi, penghalusan piksel menyisakan garis putih tipis.
const BLEED = 2;

/** Indeks yang tersebar merata, dipakai bila memeriksa semua halaman terlalu lama. */
function sample(list, limit) {
  if (list.length <= limit) return list;
  return Array.from({ length: limit }, (_, k) => list[Math.round((k * (list.length - 1)) / (limit - 1))]);
}

/**
 * Satu pengerjaan stempel pada satu dokumen. Semua stempel direncanakan dulu, baru font disusutkan
 * dan dipindahkan sekali, lalu ditempel halaman demi halaman.
 */
function createStampJob({ mupdf, pdfDoc, notes }) {
  const forge = createTextForge(mupdf, notes);
  const frames = new Map();
  const plan = new Map();
  const images = new Map();
  const made = new Map();
  const known = new Map();
  const marks = new Map();
  let grafted = [];

  const frameOf = (pageIndex) => {
    if (!frames.has(pageIndex)) {
      let page = null;
      try {
        page = pdfDoc.loadPage(pageIndex);
        frames.set(pageIndex, core.getPageFrame(mupdf, page));
      } catch (err) {
        if (core.isOutOfMemory(err)) throw err;
        throw new StampError(`Halaman ${pageIndex + 1} rusak dan tidak bisa dibaca.`, 'BAD_PAGE');
      } finally {
        destroyQuietly(page);
      }
    }
    return frames.get(pageIndex);
  };

  /** Bahan gambar yang isinya sama hanya ditanam sekali walau dipakai banyak stempel. */
  const loadImage = (source, label) => {
    const bytes = readImageBytes(source, label);
    const hash = crypto.createHash('sha1').update(bytes).digest('hex');
    if (!images.has(hash)) images.set(hash, imageArt(mupdf, pdfDoc, bytes, label));
    return images.get(hash);
  };

  const loadPdfPage = (source, label) => pdfPageArt(mupdf, pdfDoc, source, label, notes);

  /** Bahan stempel dari form teks milik bengkel; rujukannya baru ada setelah form dipindahkan. */
  const textArt = (formNumber, width, height) => ({ key: `txt${formNumber}`, ref: () => grafted[formNumber], width, height, matrix: null });

  /**
   * Form pembungkus seukuran halaman: menaruh bahan dengan matriks dan transparansi. Warna tidak boleh
   * diatur sebelum `Do`, karena isi halaman PDF yang dijadikan stempel akan mewarisinya.
   */
  const wrap = ({ width, height, opacity = 1, fill = null, draws = [] }) => {
    const resources = pdfDoc.newDictionary();
    const ops = [];
    if (opacity < 1) {
      const state = pdfDoc.newDictionary();
      state.put('Type', pdfDoc.newName('ExtGState'));
      state.put('ca', opacity);
      state.put('CA', opacity);
      const states = pdfDoc.newDictionary();
      states.put('G', state);
      resources.put('ExtGState', states);
      ops.push('/G gs');
      requirePdfVersion(pdfDoc, 1.4);
    }
    if (fill) ops.push(`q ${hexToRgb01(fill, '#ffffff').map(num).join(' ')} rg ${[-BLEED, -BLEED, width + 2 * BLEED, height + 2 * BLEED].map(num).join(' ')} re f Q`);
    const names = new Map();
    const xobjects = pdfDoc.newDictionary();
    for (const { art, matrix } of draws) {
      if (!names.has(art.key)) {
        names.set(art.key, `A${names.size}`);
        xobjects.put(names.get(art.key), art.ref());
      }
      ops.push(`q ${matrixText(art.matrix ? mupdf.Matrix.concat(art.matrix, matrix) : matrix)} cm /${names.get(art.key)} Do Q`);
    }
    if (names.size) resources.put('XObject', xobjects);
    const form = pdfDoc.addStream(ops.join('\n'), {});
    form.put('Type', pdfDoc.newName('XObject'));
    form.put('Subtype', pdfDoc.newName('Form'));
    form.put('BBox', [-BLEED, -BLEED, +(width + BLEED).toFixed(3), +(height + BLEED).toFixed(3)]);
    form.put('Resources', resources);
    return form;
  };

  /** Catatan privat di form (PieceInfo): dipakai listStamps() untuk menampilkan nama dan waktu pemasangan. */
  const markOf = (stamp) => {
    if (!marks.has(stamp.id)) {
      const date = pdfDoc.newString(core.pdfDate());
      const own = pdfDoc.newDictionary();
      own.put('Kind', pdfDoc.newName(stamp.kind));
      own.put('Id', pdfDoc.newName(stamp.id));
      own.put('Label', pdfDoc.newString(String(stamp.label || '').slice(0, 80)));
      const app = pdfDoc.newDictionary();
      app.put('LastModified', date);
      app.put('Private', own);
      const piece = pdfDoc.newDictionary();
      piece.put('PDFStudioPro', app);
      marks.set(stamp.id, { piece: pdfDoc.addObject(piece), date });
    }
    return marks.get(stamp.id);
  };

  const formOf = (stamp) => {
    const key = stamp.form !== undefined ? `${stamp.id}|t${stamp.form}` : `${stamp.id}|${stamp.key}`;
    if (!made.has(key)) {
      const ref = stamp.form !== undefined ? grafted[stamp.form] : stamp.build();
      const { piece, date } = markOf(stamp);
      ref.put('PieceInfo', piece);
      ref.put('LastModified', date);
      if (stamp.visibility && stamp.visibility !== 'both') ref.put('OC', visibilityLayer(pdfDoc, stamp.visibility));
      made.set(key, ref);
    }
    return made.get(key);
  };

  const put = (pageIndex, stamp) => {
    if (!plan.has(pageIndex)) plan.set(pageIndex, []);
    plan.get(pageIndex).push(stamp);
  };

  const writePage = (pageIndex, stamps, replaceExisting) => {
    const pageObj = pdfDoc.findPage(pageIndex).resolve();
    const kinds = new Set(stamps.map((s) => s.kind));
    kinds.delete('signature'); // beberapa tanda tangan di satu halaman memang wajar
    if (replaceExisting) removeFromPage(pdfDoc, pageObj, (s) => kinds.has(s.kind), known);
    ownResources(pdfDoc, pageObj);
    const content = readContent(pageObj);
    const info = analyzePage(pageObj, content);
    for (const section of info.sections.filter(stillDraws(pageObj, content, known))) {
      if (!kinds.has(section.kind)) continue;
      const name = KIND_NAMES[section.kind];
      notes.page(
        `sudah-ada-${section.kind}`,
        pageIndex,
        (where) => `Sudah ada ${name} dari aplikasi ini di ${where}, dan yang baru ditambahkan tanpa menghapus yang lama. Pilih "ganti yang lama" atau hapus dulu bila tidak ingin bertumpuk.`
      );
    }

    const { cm } = frameOf(pageIndex);
    const call = (stamp) => {
      const name = core.addPageResource(pdfDoc, pageObj, 'XObject', formOf(stamp), 'PSPStamp');
      return `/Artifact <<${stamp.artifact}/PSPKind/${stamp.kind}/PSPId/${stamp.id}>> BDC\n/${name} Do\nEMC`;
    };
    const over = stamps.filter((s) => !s.under);
    // Latar selalu paling bawah; watermark di bawah isi harus tetap di atas latar, termasuk latar yang sudah ada.
    const under = stamps.filter((s) => s.under).sort((a, b) => (b.kind === 'background') - (a.kind === 'background'));
    const unbalanced = over.length > 0 && (info.missingOpeners > 0 || info.closers !== '');
    if (under.length || unbalanced) {
      let refs = withInserted(pdfDoc, content, info.backgroundEnd, under.map((s) => `q\n${cm}\n${call(s)}\nQ\n`));
      // q atau Q yang tidak berpasangan membuat matriks isi asli bocor ke stempel (salah tempat, salah ukuran).
      if (unbalanced) {
        refs = [pdfDoc.addStream('q\n'.repeat(info.missingOpeners), {}), ...refs, pdfDoc.addStream(`\n${info.closers}\n`, {})];
      }
      setContents(pdfDoc, pageObj, refs);
    }
    if (over.length) core.appendOverlayStream(pdfDoc, pageObj, over.map(call).join('\n'), { frame: frameOf(pageIndex) });
  };

  /** Seberapa banyak bidang `hull` yang tertutup isi asli halaman (0..1). */
  const coverage = (pageIndex, hull) => {
    const { width, height } = frameOf(pageIndex);
    const scale = 120 / Math.max(width, height);
    let page = null;
    let pixmap = null;
    try {
      page = pdfDoc.loadPage(pageIndex);
      pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, true, false);
      const w = pixmap.getWidth();
      const h = pixmap.getHeight();
      const stride = pixmap.getStride();
      const pixels = pixmap.getPixels().slice();
      const x0 = clamp(Math.floor(hull[0] * scale), 0, w - 1);
      const x1 = clamp(Math.ceil(hull[2] * scale), x0 + 1, w);
      const y0 = clamp(Math.floor((height - hull[3]) * scale), 0, h - 1);
      const y1 = clamp(Math.ceil((height - hull[1]) * scale), y0 + 1, h);
      let opaque = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (pixels[y * stride + x * 4 + 3] >= 250) opaque++;
      return opaque / ((x1 - x0) * (y1 - y0));
    } catch {
      return 0;
    } finally {
      destroyQuietly(pixmap, page);
    }
  };

  /** Hasil scan dan salindia biasanya menutupi seluruh halaman, sehingga stempel di bawah isi tidak akan terlihat. */
  const warnIfCovered = () => {
    for (const kind of ['watermark', 'background']) {
      const pages = [...plan].filter(([, stamps]) => stamps.some((s) => s.under && s.kind === kind)).map(([i]) => i).sort((a, b) => a - b);
      for (const pageIndex of sample(pages, 8)) {
        const stamp = plan.get(pageIndex).find((s) => s.under && s.kind === kind);
        if (coverage(pageIndex, stamp.hull) < 0.97) continue;
        const name = KIND_NAMES[kind][0].toUpperCase() + KIND_NAMES[kind].slice(1);
        const advice = kind === 'watermark' ? ' Pilih posisi "di atas isi" agar tampak.' : '';
        notes.page(`tertutup-${kind}`, pageIndex, (where) => `${name} berada di bawah isi dan tidak terlihat karena tertutup gambar atau latar asli di ${where}.${advice}`);
      }
    }
  };

  /**
   * Jalankan semua bagian (watermark, nomor halaman, …).
   * @param {Array<{pages:number[], place:(pageIndex:number)=>void}>} parts urut dari yang paling bawah
   * @returns {{pages:number[], previewPageIndex:number, previewUsage:string}}
   */
  const run = async (parts, { pageCount, previewOnly = false, previewPageIndex = null, replaceExisting = false, onPage = null } = {}) => {
    const sets = parts.map((part) => new Set(part.pages));
    const all = [...new Set(parts.flatMap((part) => part.pages))].sort((a, b) => a - b);
    let shown = all[0] ?? 0;
    if (previewOnly && previewPageIndex !== null && previewPageIndex !== undefined && previewPageIndex !== '') {
      shown = clamp(Math.trunc(finiteOr(previewPageIndex, shown)), 0, pageCount - 1);
      if (all.length && !all.includes(shown)) notes.add(`Halaman ${shown + 1} tidak termasuk rentang yang dipilih, jadi pratinjaunya tampil tanpa stempel.`);
    }
    const pages = previewOnly ? all.filter((i) => i === shown) : all;
    for (const pageIndex of pages) {
      parts.forEach((part, k) => {
        if (sets[k].has(pageIndex)) part.place(pageIndex);
      });
      await breathe();
    }
    warnIfCovered();
    grafted = forge.graftInto(pdfDoc);
    let done = 0;
    for (const pageIndex of pages) {
      if (plan.has(pageIndex)) writePage(pageIndex, plan.get(pageIndex), replaceExisting);
      onPage?.(++done, pages.length, pageIndex);
      await breathe();
    }
    if (replaceExisting) dropUnusedLayers(pdfDoc);
    const printOnly = [...plan.values()].some((stamps) => stamps.some((s) => s.visibility === 'print'));
    return { pages, previewPageIndex: shown, previewUsage: printOnly ? 'Print' : 'View' };
  };

  return { forge, frameOf, loadImage, loadPdfPage, textArt, wrap, put, run, destroy: () => forge.destroy() };
}

// ============================================================================
// 9. RENDER, PRATINJAU, SIMPAN
// ============================================================================
/** Hasil render satu halaman sebagai piksel RGB, untuk dibandingkan lewat changedPixels(). */
function snapshot(mupdf, pdfDoc, pageIndex) {
  let page = null;
  let pixmap = null;
  try {
    page = pdfDoc.loadPage(pageIndex);
    const b = page.getBounds();
    const scale = Math.min(1.5, 2400 / Math.max(b[2] - b[0], b[3] - b[1]));
    pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, false);
    return { pixels: Buffer.copyBytesFrom(pixmap.getPixels()), width: pixmap.getWidth(), height: pixmap.getHeight() };
  } finally {
    destroyQuietly(pixmap, page);
  }
}

const CHANGED_PIXEL = 72; // selisih terang yang bukan lagi beda penghalusan tepi
const MAX_CHANGED_PIXELS = 12; // kira-kira setengah huruf kecil

/** Banyaknya piksel yang berbeda nyata di antara dua hasil render, di luar bingkai 2 piksel yang memang bercampur dengan tepi. */
function changedPixels(a, b) {
  const p = a.pixels;
  const q = b.pixels;
  if (p.equals(q)) return 0;
  let count = 0;
  for (let y = 2; y < a.height - 2; y++) {
    for (let i = (y * a.width + 2) * 3; i < (y * a.width + a.width - 2) * 3; i += 3) {
      if (Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2])) > CHANGED_PIXEL) count++;
    }
  }
  return count;
}

function renderPageDataUrl(mupdf, pdfDoc, pageIndex, { maxEdge = 900, usage = 'View' } = {}) {
  let page = null;
  let pixmap = null;
  try {
    page = pdfDoc.loadPage(pageIndex);
    const b = page.getBounds();
    const scale = clamp(finiteOr(maxEdge, 900), 120, 3000) / Math.max(1, b[2] - b[0], b[3] - b[1]);
    pixmap = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, { usage });
    return `data:image/png;base64,${Buffer.from(pixmap.asPNG()).toString('base64')}`;
  } finally {
    destroyQuietly(pixmap, page);
  }
}

/** File yang sudah memakai object stream membengkak ±8% bila disimpan tanpa itu. */
function keepObjectStreams(pdfDoc) {
  const trailer = pdfDoc.getTrailer();
  const type = trailer.get('Type');
  return (type.isName() && type.asName() === 'XRef') || !trailer.get('XRefStm').isNull() ? 'objstms=yes' : '';
}

function claimsPdfA(pdfDoc) {
  const metadata = core.getCatalog(pdfDoc).get('Metadata');
  return Boolean(metadata?.isStream()) && /pdfaid:part/.test(String(streamBytes(metadata)));
}

function noteDocumentState(pdfDoc, notes) {
  if (pdfDoc.wasRepaired()) notes.add('Struktur file sumber rusak dan diperbaiki otomatis. Pastikan semua halaman masih lengkap pada hasilnya.');
  if (claimsPdfA(pdfDoc)) notes.add('Dokumen ini berlabel PDF/A. Setelah diubah, periksa ulang kepatuhannya sebelum diarsipkan.');
}

/**
 * Kerangka bersama fungsi satu dokumen: buka → `work` → simpan atau pratinjau → bentuk hasil.
 * `work` mengembalikan { result, previewPageIndex, previewUsage?, previewOnSave?, saveOptions? }.
 */
async function runOnDocument(payload, { suffix, fallback }, work) {
  const { filePath, password = '', previewOnly = false, outputPath = null, previewMaxEdge } = payload;
  const notes = createNotes();
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    const pageCount = pdfDoc.countPages();
    if (pageCount < 1) throw new StampError('Dokumen ini tidak punya halaman.', 'EMPTY_DOCUMENT');
    const extraOptions = keepObjectStreams(pdfDoc);
    if (!previewOnly) noteDocumentState(pdfDoc, notes);
    separateSharedPages(pdfDoc);

    const outcome = await work({ mupdf, pdfDoc, filePath, pageCount, notes, previewOnly: Boolean(previewOnly) });
    const result = { ok: true };
    let saveWarnings = [];
    if (!previewOnly) {
      const { warnings = [], ...saved } = saveDocument(pdfDoc, {
        outputPath,
        fallbackPath: core.siblingPath(filePath, suffix),
        extraOptions,
        ...outcome.saveOptions,
      });
      Object.assign(result, saved);
      saveWarnings = warnings;
    }
    Object.assign(result, outcome.result);
    if (previewOnly || outcome.previewOnSave) {
      try {
        result.previewDataUrl = renderPageDataUrl(mupdf, pdfDoc, outcome.previewPageIndex, { maxEdge: previewMaxEdge, usage: outcome.previewUsage });
        result.previewPageIndex = outcome.previewPageIndex;
        if (outcome.previewUsage) result.previewUsage = outcome.previewUsage;
      } catch (err) {
        if (previewOnly) throw err;
        notes.add('File tersimpan, tetapi pratinjaunya tidak bisa dibuat.');
      }
    }
    const warnings = [...notes.list(), ...saveWarnings];
    if (warnings.length) result.warnings = warnings;
    return result;
  } catch (err) {
    return fail(err, fallback);
  } finally {
    destroyQuietly(pdfDoc);
  }
}

function saveDocument(pdfDoc, options) {
  try {
    return core.savePdfDocument(pdfDoc, options);
  } catch (err) {
    throw asWriteError(err);
  }
}

const progressReporter = (onProgress, verb) => (current, total, pageIndex) =>
  onProgress?.({ current, total, stage: 'halaman', message: `${verb} halaman ${pageIndex + 1}…` });

// ============================================================================
// 10. WATERMARK, LATAR, NOMOR HALAMAN
// ============================================================================
const ANCHORS = {
  'top-left': [0, 1], 'top-center': [0.5, 1], 'top-right': [1, 1],
  'middle-left': [0, 0.5], center: [0.5, 0.5], 'middle-right': [1, 0.5],
  'bottom-left': [0, 0], 'bottom-center': [0.5, 0], 'bottom-right': [1, 0],
};
const ANCHOR_ALIASES = { 'middle-center': 'center', 'center-center': 'center', middle: 'center', 'center-left': 'middle-left', left: 'middle-left', 'center-right': 'middle-right', right: 'middle-right' };

/** Kotak pembatas bahan setelah diperbesar `k` dan diputar. */
function rotatedSize(art, k, radians) {
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  return [k * (art.width * cos + art.height * sin), k * (art.width * sin + art.height * cos)];
}

/** Matriks yang menaruh titik tengah bahan di (cx, cy) dengan skala dan putaran. */
function centeredMatrix(art, k, radians, cx, cy) {
  const a = k * Math.cos(radians);
  const b = k * Math.sin(radians);
  return [a, b, -b, a, cx - (a * art.width - b * art.height) / 2, cy - (b * art.width + a * art.height) / 2];
}

function readPlacement(o, notes, { angle, scale, label }) {
  const units = o.units || 'pt';
  const layer = o.layer || 'over';
  if (!['over', 'under'].includes(layer)) throw new StampError(`Lapisan "${layer}" tidak dikenal. Pakai over (di atas isi) atau under (di bawah isi).`, 'BAD_VALUE');
  const given = o.position || 'center';
  const position = ANCHOR_ALIASES[given] || given;
  if (!ANCHORS[position] && !['tile', 'top', 'bottom'].includes(position)) throw new StampError(`Posisi watermark "${given}" tidak dikenal.`, 'BAD_VALUE');
  const opacity = readOpacity(o.opacity, 0.22, label, notes);
  const wantedScale = o.scale === null || o.scale === undefined || o.scale === '' ? scale : Number(o.scale);
  if (wantedScale !== null && !(wantedScale > 0 && wantedScale <= 20)) throw new StampError('Skala watermark harus lebih dari 0%.', 'BAD_VALUE');
  return {
    position,
    opacity,
    scale: wantedScale,
    radians: (finiteOr(o.angle, angle) * Math.PI) / 180,
    margin: distance(o.margin, units, 24, 'Margin watermark'),
    offsetX: toPoints(o.offsetX, units, 0),
    offsetY: toPoints(o.offsetY, units, 0),
    gapX: distance(o.tileGapX, units, null, 'Jarak antar-watermark'), // null = otomatis
    gapY: distance(o.tileGapY, units, null, 'Jarak antar-watermark'),
    under: layer === 'under',
    visibility: readVisibility(o.visibility),
  };
}

const MAX_TILES = 1500;

/** Kisi berselang-seling seperti susunan bata, searah putaran teks, sehingga memotong satu salinan tidak menghapus semuanya. */
function tileCenters(art, k, { radians, gapX, gapY, offsetX, offsetY }, width, height, notes) {
  const w = art.width * k;
  const h = art.height * k;
  let du = w + (gapX ?? Math.max(48, w * 0.3));
  let dv = h + (gapY ?? Math.max(60, h * 1.6));
  const wanted = (width * height) / (du * dv);
  if (wanted > MAX_TILES) {
    const stretch = Math.sqrt(wanted / MAX_TILES);
    du *= stretch;
    dv *= stretch;
    notes.add('Watermark berulang terlalu rapat, jadi jaraknya dilonggarkan agar file tidak lambat dibuka.');
  }
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const [hullW, hullH] = rotatedSize(art, k, radians);
  const reach = Math.hypot(width, height) / 2;
  const centers = [];
  for (let row = -Math.ceil(reach / dv) - 1; row <= Math.ceil(reach / dv) + 1; row++) {
    for (let col = -Math.ceil(reach / du) - 1; col <= Math.ceil(reach / du) + 1; col++) {
      const u = (col + (row % 2 ? 0.5 : 0)) * du;
      const v = row * dv;
      const cx = width / 2 + offsetX + u * cos - v * sin;
      const cy = height / 2 - offsetY + u * sin + v * cos;
      if (cx + hullW / 2 > 0 && cx - hullW / 2 < width && cy + hullH / 2 > 0 && cy - hullH / 2 < height) centers.push([cx, cy]);
    }
  }
  return centers;
}

function arrangeArt(art, o, width, height, notes) {
  const [unitW, unitH] = rotatedSize(art, 1, o.radians);
  const k = o.scale === null ? 1 : Math.min((o.scale * width) / unitW, (o.scale * height) / unitH);
  const hullW = unitW * k;
  const hullH = unitH * k;
  if (o.position === 'tile') {
    const centers = tileCenters(art, k, o, width, height, notes);
    return { matrices: centers.map(([cx, cy]) => centeredMatrix(art, k, o.radians, cx, cy)), hull: [0, 0, width, height], overflow: false };
  }
  let cx;
  let cy;
  if (o.position === 'top' || o.position === 'bottom') {
    // Posisi lama: pusat teks di 16% tinggi halaman, digeser bila ujungnya keluar halaman.
    cx = width / 2;
    cy = height * (o.position === 'top' ? 0.84 : 0.16);
    if (hullH <= height) cy = clamp(cy, hullH / 2, height - hullH / 2);
  } else {
    const [ax, ay] = ANCHORS[o.position];
    const m = ax === 0.5 && ay === 0.5 ? 0 : o.margin;
    cx = m + hullW / 2 + ax * (width - 2 * m - hullW);
    cy = m + hullH / 2 + ay * (height - 2 * m - hullH);
  }
  cx += o.offsetX;
  cy -= o.offsetY; // di layar, geser ke bawah berarti nilai bertambah
  const hull = [cx - hullW / 2, cy - hullH / 2, cx + hullW / 2, cy + hullH / 2];
  const visible = hull[2] > 0 && hull[0] < width && hull[3] > 0 && hull[1] < height;
  return {
    matrices: [centeredMatrix(art, k, o.radians, cx, cy)],
    hull,
    outside: !visible,
    overflow: visible && (hull[0] < -1 || hull[1] < -1 || hull[2] > width + 1 || hull[3] > height + 1),
  };
}

function readTextStyle(o, defaults, label, notes) {
  return {
    family: o.fontFamily || defaults.family || 'Arial',
    bold: Boolean(o.bold ?? defaults.bold ?? false),
    italic: Boolean(o.italic ?? false),
    size: bounded(o.fontSize, defaults.size, 4, 1000, `Ukuran huruf ${label}`, notes),
    color: readColor(o.color, defaults.color, label),
  };
}

/** Teks (boleh beberapa baris) sebagai satu bahan yang ukurannya pas dengan hurufnya. */
function textBlockArt(job, scope, text, style, { align = 'center', lineSpacing = LEADING }) {
  const rows = text.split(/\r\n|\r|\n/);
  const lines = rows.map((row) => job.forge.layout(row, style));
  const width = Math.max(1, ...lines.map((line) => line.width));
  const leading = style.size * lineSpacing;
  const descent = /[^\s\dA-Z.:+=*'"-]/.test(rows[rows.length - 1]) ? DESCENT * style.size : 0;
  const height = CAP_HEIGHT * style.size + (lines.length - 1) * leading + descent;
  const ops = lines.map((line, k) => {
    const x = align === 'left' ? 0 : align === 'right' ? width - line.width : (width - line.width) / 2;
    return line.draw({ x, y: height - CAP_HEIGHT * style.size - k * leading, color: style.color });
  });
  const pad = style.size; // ruang untuk aksen dan huruf miring yang keluar dari kotak ukur
  const form = job.forge.addForm(scope, [-pad, -pad, width + pad, height + pad], ops.join('\n'), { group: true });
  return job.textArt(form, width, height);
}

function planWatermark(job, o, { expand, pageCount, notes, bates }) {
  const type = o.type || 'text';
  if (!['text', 'image', 'pdf'].includes(type)) throw new StampError(`Jenis watermark "${type}" tidak dikenal. Pakai text, image, atau pdf.`, 'BAD_VALUE');
  const pages = pagesFromRange(o.pageRange, pageCount);
  const place = readPlacement(o, notes, { label: 'watermark', angle: type === 'text' ? 45 : 0, scale: { text: null, image: 0.5, pdf: 1 }[type] });
  const id = newStampId();
  const numbering = createNumbering({ start: 1, countFrom: 'document' }, pages, pageCount, notes);

  let artFor;
  let label;
  if (type === 'text') {
    const template = String(o.text ?? '').replace(/^\s*\n|\s+$/g, '');
    const style = readTextStyle(o, { bold: true, size: 54, color: '#dc2626' }, 'watermark', notes);
    const lineSpacing = bounded(o.lineSpacing, LEADING, 0.6, 4, 'Jarak baris watermark', notes);
    const align = o.align || 'center';
    if (!['left', 'center', 'right'].includes(align)) throw new StampError(`Perataan "${align}" tidak dikenal. Pakai left, center, atau right.`, 'BAD_VALUE');
    const arts = new Map();
    artFor = (i) => {
      const text = expand(template, { n: numbering.at(i), total: numbering.total, bates: () => bates(numbering.orderOf(i)) });
      if (!arts.has(text)) arts.set(text, textBlockArt(job, id, text, style, { align, lineSpacing }));
      return arts.get(text);
    };
    label = firstLine(template);
  } else {
    const art = type === 'image' ? job.loadImage(o, 'watermark') : job.loadPdfPage(o, 'watermark');
    artFor = () => art;
    label = type === 'image' ? 'Gambar' : `Halaman PDF ${path.basename(o.pdfPath)}`;
  }

  return {
    pages,
    place: (i) => {
      const { width, height } = job.frameOf(i);
      const art = artFor(i);
      const arranged = arrangeArt(art, place, width, height, notes);
      if (arranged.outside) notes.page(`luar-${id}`, i, (where) => `Watermark jatuh di luar ${where}. Kurangi geserannya.`);
      if (arranged.overflow) notes.page(`potong-${id}`, i, (where) => `Watermark lebih besar daripada ruang di ${where}, jadi tepinya terpotong. Perkecil ukuran atau skalanya.`);
      job.put(i, {
        kind: 'watermark',
        id,
        label,
        artifact: '/Type/Pagination/Subtype/Watermark',
        under: place.under,
        visibility: place.visibility,
        hull: arranged.hull,
        key: `${num(width)}x${num(height)}|${art.key}`,
        build: () => job.wrap({ width, height, opacity: place.opacity, draws: arranged.matrices.map((matrix) => ({ art, matrix })) }),
      });
    },
  };
}

function planBackground(job, o, { pageCount, notes }) {
  const type = o.type || (o.pdfPath ? 'pdf' : o.imagePath || o.imageDataUrl ? 'image' : 'color');
  if (!['color', 'image', 'pdf'].includes(type)) throw new StampError(`Jenis latar "${type}" tidak dikenal. Pakai color, image, atau pdf.`, 'BAD_VALUE');
  const color = type === 'color' ? readColor(o.color, '#ffffff', 'latar') : null;
  const fit = o.fit || (type === 'pdf' ? 'contain' : 'cover');
  if (!['cover', 'contain', 'stretch', 'tile'].includes(fit)) throw new StampError(`Cara penyesuaian latar "${fit}" tidak dikenal.`, 'BAD_VALUE');
  const pages = pagesFromRange(o.pageRange, pageCount);
  const opacity = readOpacity(o.opacity, 1, 'latar', notes);
  const visibility = readVisibility(o.visibility);
  const scale = bounded(o.scale, 1, 0.02, 20, 'Skala latar', notes);
  const id = newStampId();
  const art = type === 'image' ? job.loadImage(o, 'latar') : type === 'pdf' ? job.loadPdfPage(o, 'latar') : null;

  const drawsFor = (width, height) => {
    if (!art) return [];
    const edge = fit === 'contain' ? 0 : BLEED;
    const sx = (width + 2 * edge) / art.width;
    const sy = (height + 2 * edge) / art.height;
    if (fit === 'stretch') return [{ art, matrix: [sx, 0, 0, sy, -edge, -edge] }];
    if (fit !== 'tile') return [{ art, matrix: centeredMatrix(art, (fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy)) * scale, 0, width / 2, height / 2) }];
    let k = scale;
    if ((width * height) / (art.width * art.height * k * k) > MAX_TILES) {
      k = Math.sqrt((width * height) / (art.width * art.height * MAX_TILES));
      notes.add('Gambar latar terlalu kecil untuk diulang sebanyak itu, jadi diperbesar.');
    }
    const draws = [];
    for (let y = height; y > 0; y -= art.height * k) {
      for (let x = 0; x < width; x += art.width * k) draws.push({ art, matrix: [k, 0, 0, k, x, y - art.height * k] });
    }
    return draws;
  };

  return {
    pages,
    place: (i) => {
      const { width, height } = job.frameOf(i);
      job.put(i, {
        kind: 'background',
        id,
        label: type === 'color' ? `Warna ${color}` : type === 'image' ? 'Gambar' : `Halaman PDF ${path.basename(o.pdfPath)}`,
        artifact: '/Type/Background',
        under: true,
        visibility,
        hull: [0, 0, width, height],
        key: `${num(width)}x${num(height)}`,
        build: () => job.wrap({ width, height, opacity, fill: type === 'color' ? color : null, draws: drawsFor(width, height) }),
      });
    },
  };
}

const SLOTS = ['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right'];
const SIDE_NAMES = { left: 'kiri', center: 'tengah', right: 'kanan' };
const BAND_NAMES = { top: 'atas', bottom: 'bawah' };

function readSlot(position, fallback) {
  const slot = position || fallback;
  if (!SLOTS.includes(slot)) throw new StampError(`Posisi "${slot}" tidak dikenal. Pilih kiri, tengah, atau kanan di bagian atas atau bawah.`, 'BAD_VALUE');
  return slot;
}

function readMargins(o, defaults) {
  const units = o.units || 'pt';
  const x = o.marginX ?? o.margin;
  const y = o.marginY ?? o.margin;
  const side = (value, shared, fallback) => distance(value ?? shared, units, fallback, 'Margin');
  return {
    left: side(o.marginLeft, x, defaults.x),
    right: side(o.marginRight, x, defaults.x),
    top: side(o.marginTop, y, defaults.y),
    bottom: side(o.marginBottom, y, defaults.y),
  };
}

const MIN_SHRUNK_SIZE = 4;

/**
 * Enam posisi teks di tepi halaman, dipakai bersama oleh nomor halaman, header/footer, dan Bates.
 * `textsFor(pageIndex)` mengembalikan { 'top-left': '…', … } yang tokennya sudah diisi.
 */
function planSlots(job, { kind, label, pages, style, margins, mirror = false, opacity = 1, visibility = 'both', artifactFor, textsFor, notes }) {
  const id = newStampId();
  const name = KIND_NAMES[kind];
  const place = (i) => {
    const { width, height } = job.frameOf(i);
    const texts = textsFor(i);
    const room = width - margins.left - margins.right;
    for (const band of ['top', 'bottom']) {
      const ops = [];
      const boxes = [];
      for (const side of ['left', 'center', 'right']) {
        // Cetak bolak-balik: di halaman genap kiri dan kanan ditukar supaya posisi luar tetap di luar.
        const source = mirror && i % 2 === 1 ? { left: 'right', right: 'left', center: 'center' }[side] : side;
        const rows = String(texts[`${band}-${source}`] ?? '').split(/\r\n|\r|\n/).map((row) => row.trim());
        while (rows.length && !rows[rows.length - 1]) rows.pop();
        while (rows.length && !rows[0]) rows.shift();
        if (!rows.length) continue;

        let size = style.size;
        let lines = rows.map((row) => job.forge.layout(row, style));
        const widest = Math.max(...lines.map((line) => line.width));
        if (room > 0 && widest > room) {
          size = Math.max(Math.min(MIN_SHRUNK_SIZE, style.size), Math.floor(((style.size * room) / widest) * 20) / 20);
          lines = rows.map((row) => job.forge.layout(row, { ...style, size }));
          notes.page(`susut-${id}`, i, (where) => `Teks ${name} terlalu panjang untuk lebar ${where}, jadi hurufnya diperkecil agar muat.`);
        }
        const leading = size * LEADING;
        let x0 = Infinity;
        let x1 = -Infinity;
        lines.forEach((line, k) => {
          const x = side === 'left' ? margins.left : side === 'right' ? width - margins.right - line.width : margins.left + (room - line.width) / 2;
          const y = band === 'top' ? height - margins.top - size * CAP_HEIGHT - k * leading : margins.bottom + (lines.length - 1 - k) * leading;
          ops.push(line.draw({ x, y, color: style.color }));
          x0 = Math.min(x0, x);
          x1 = Math.max(x1, x + line.width);
          if (x < -0.5 || x + line.width > width + 0.5 || y < -0.5 || y + size * CAP_HEIGHT > height + 0.5) {
            notes.page(`luar-${id}`, i, (where) => `Sebagian teks ${name} keluar dari tepi ${where}. Kurangi margin atau ukuran hurufnya.`);
          }
        });
        boxes.push({ side, x0, x1 });
      }
      if (!ops.length) continue;
      boxes.forEach((a, k) =>
        boxes.slice(k + 1).forEach((b) => {
          if (a.x1 + 1 > b.x0) {
            notes.page(
              `tumpuk-${id}-${band}-${a.side}-${b.side}`,
              i,
              (where) => `Teks ${BAND_NAMES[band]} ${SIDE_NAMES[a.side]} dan ${SIDE_NAMES[b.side]} bertumpuk di ${where}. Pendekkan teksnya atau perkecil hurufnya.`
            );
          }
        })
      );
      job.put(i, {
        kind,
        id,
        label,
        artifact: artifactFor(band),
        under: false,
        visibility,
        form: job.forge.addForm(id, [0, 0, width, height], ops.join('\n'), { opacity }),
      });
    }
  };
  return { pages, place };
}

function planPageNumbers(job, o, { expand, pageCount, notes, bates }) {
  const pages = pagesFromRange(o.pageRange, pageCount);
  const slot = readSlot(o.position, 'bottom-center');
  const format = o.format || 'Halaman {n} dari {total}';
  const numbering = createNumbering(
    { start: wholeNumber(o.startNumber, 1, 'Nomor awal'), countFrom: o.countFrom || 'range', style: o.numberStyle || 'decimal', digits: wholeNumber(o.digits, 1, 'Jumlah digit') },
    pages,
    pageCount,
    notes
  );
  return planSlots(job, {
    kind: 'pageNumber',
    label: format,
    pages,
    style: readTextStyle(o, { size: 11, color: '#334155' }, 'nomor halaman', notes),
    margins: readMargins(o, { x: 26, y: 26 }),
    mirror: Boolean(o.mirror),
    opacity: readOpacity(o.opacity, 1, 'nomor halaman', notes),
    visibility: readVisibility(o.visibility),
    artifactFor: () => '/Type/Pagination/Subtype/PageNum',
    textsFor: (i) => ({ [slot]: expand(format, { n: numbering.at(i), total: numbering.total, bates: () => bates(numbering.orderOf(i)) }) }),
    notes,
  });
}

/** Nomor Bates untuk token {bates} di luar penomoran Bates massal. */
function batesCounter(options) {
  let settings = null;
  return (order) => {
    settings = settings || readBatesOptions(options || {});
    return formatBates(settings.start + order, settings);
  };
}

/**
 * Pasang watermark, latar, dan/atau nomor halaman. Suffix nama otomatis: "_stamped".
 * `watermark.enabled`, `background.enabled`, `pageNumbers.enabled` menentukan bagian yang dipakai;
 * `watermarks: []` menerima beberapa watermark sekaligus.
 */
async function applyWatermarkAndPageNumbers(payload = {}, onProgress = null) {
  const request = payload || {};
  return runOnDocument(request, { suffix: '_stamped', fallback: 'Gagal memasang watermark atau nomor halaman.' }, async (doc) => {
    const { notes, pageCount, previewOnly } = doc;
    const context = { ...doc, expand: createTokens(doc, request), bates: batesCounter(request.bates) };
    const wanted = [request.watermark?.enabled ? request.watermark : null, ...(request.watermarks || []).filter((w) => w && w.enabled !== false)].filter(Boolean);
    const isBlank = (w) => (w.type || 'text') === 'text' && !String(w.text ?? '').trim();
    const watermarks = wanted.filter((w) => !isBlank(w));
    if (watermarks.length < wanted.length) {
      if (!previewOnly) throw new StampError('Teks watermark masih kosong. Isi teksnya atau matikan watermark.', 'EMPTY_TEXT');
      notes.add('Teks watermark masih kosong.');
    }

    const job = createStampJob(doc);
    try {
      const parts = [];
      if (request.background?.enabled) parts.push(planBackground(job, request.background, context));
      watermarks.forEach((w) => parts.push(planWatermark(job, w, context)));
      if (request.pageNumbers?.enabled) parts.push(planPageNumbers(job, request.pageNumbers, context));
      if (!parts.length && !previewOnly) throw new StampError('Aktifkan watermark, latar, atau nomor halaman terlebih dahulu.', 'NOTHING_TO_APPLY');
      const done = await job.run(parts, {
        pageCount,
        previewOnly,
        previewPageIndex: request.previewPageIndex,
        replaceExisting: Boolean(request.replaceExisting),
        onPage: progressReporter(onProgress, 'Menempel stempel di'),
      });
      return { result: { pageCount, pagesModified: done.pages.length }, previewPageIndex: done.previewPageIndex, previewUsage: done.previewUsage };
    } finally {
      job.destroy();
    }
  });
}

// ============================================================================
// 11. HEADER & FOOTER
// ============================================================================
/**
 * Header & footer enam posisi. Suffix nama otomatis: "_headerfooter".
 * `startNumber` = nomor halaman pertama dalam rentang. `startPage` (kunci lama) = nomor halaman
 * pertama DOKUMEN, sehingga rentang "3-" tetap dimulai dari nomor 3.
 */
async function applyHeaderFooter(payload = {}, onProgress = null) {
  const request = payload || {};
  return runOnDocument(request, { suffix: '_headerfooter', fallback: 'Gagal memasang header & footer.' }, async (doc) => {
    const { notes, pageCount, previewOnly } = doc;
    const templates = {};
    for (const [band, texts] of [['top', request.header], ['bottom', request.footer]]) {
      for (const side of ['left', 'center', 'right']) templates[`${band}-${side}`] = String(texts?.[side] ?? '');
    }
    const empty = Object.values(templates).every((t) => !t.trim());
    if (empty) {
      if (!previewOnly) throw new StampError('Isi minimal satu teks header atau footer.', 'EMPTY_TEXT');
      notes.add('Semua teks header dan footer masih kosong.');
    }

    const pages = pagesFromRange(request.pageRange, pageCount);
    const ranged = request.startNumber !== undefined && request.startNumber !== null && request.startNumber !== '';
    const numbering = createNumbering(
      {
        start: wholeNumber(ranged ? request.startNumber : request.startPage, 1, 'Nomor awal'),
        countFrom: request.countFrom || (ranged ? 'range' : 'document'),
        style: request.numberStyle || 'decimal',
        digits: wholeNumber(request.digits, 1, 'Jumlah digit'),
      },
      pages,
      pageCount,
      notes
    );
    const expand = createTokens(doc, request);
    const bates = batesCounter(request.bates);
    const job = createStampJob(doc);
    try {
      const part = planSlots(job, {
        kind: 'headerFooter',
        label: Object.values(templates).find((t) => t.trim()) || '',
        pages: empty ? [] : pages,
        style: readTextStyle(request, { size: 10, color: '#334155' }, 'header & footer', notes),
        margins: readMargins(request, { x: 36, y: 24 }),
        mirror: Boolean(request.mirror),
        opacity: readOpacity(request.opacity, 1, 'header & footer', notes),
        visibility: readVisibility(request.visibility),
        artifactFor: (band) => (band === 'top' ? '/Type/Pagination/Subtype/Header/Attached[/Top]' : '/Type/Pagination/Subtype/Footer/Attached[/Bottom]'),
        textsFor: (i) => {
          const values = { n: numbering.at(i), total: numbering.total, bates: () => bates(numbering.orderOf(i)) };
          return Object.fromEntries(Object.entries(templates).map(([slot, t]) => [slot, expand(t, values)]));
        },
        notes,
      });
      const done = await job.run([part], {
        pageCount,
        previewOnly,
        previewPageIndex: request.previewPageIndex ?? pages[0],
        replaceExisting: Boolean(request.replaceExisting),
        onPage: progressReporter(onProgress, 'Menulis header & footer di'),
      });
      return {
        result: { pageCount, pagesModified: done.pages.length },
        previewPageIndex: done.previewPageIndex,
        previewUsage: done.previewUsage,
        previewOnSave: true,
      };
    } finally {
      job.destroy();
    }
  });
}

// ============================================================================
// 12. PENOMORAN BATES
// ============================================================================
let cachedSeparator = null;

/** Pemisah kolom CSV yang dipakai Excel di komputer ini (pengaturan wilayah Windows; di Indonesia umumnya ";"). */
function systemListSeparator() {
  if (cachedSeparator) return cachedSeparator;
  let found = '';
  if (process.platform === 'win32') {
    try {
      const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
      const out = execFileSync(reg, ['query', 'HKCU\\Control Panel\\International', '/v', 'sList'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      found = /sList\s+REG_SZ\s+(\S)/.exec(out)?.[1] || '';
    } catch {
      found = '';
    }
  }
  if (![',', ';', '|'].includes(found)) found = new Intl.NumberFormat().format(1.5).includes(',') ? ';' : ',';
  cachedSeparator = found;
  return found;
}

const DATE_LIKE = /^(jan|feb|mar|apr|mei|may|jun|jul|agu|aug|sep|okt|oct|nov|des|dec)[a-z]*[-/ ]?\d{1,4}$|^\d{1,4}[-/ ](jan|feb|mar|apr|mei|may|jun|jul|agu|aug|sep|okt|oct|nov|des|dec)/i;

/**
 * Kolom CSV. Excel menebak tipe data: "000123" menjadi 123, "JAN-01" menjadi tanggal, dan nama
 * berawalan "=" dijalankan sebagai rumus. Nilai seperti itu ditulis ="…" supaya tetap terbaca apa adanya.
 */
function csvCell(value, separator) {
  let text = String(value ?? '');
  if (typeof value === 'string' && (/^[=+\-@\t]/.test(text) || /^[\d\s.,:/()+-]+$/.test(text) || /^\d+(\.\d+)?e\d+$/i.test(text) || DATE_LIKE.test(text))) {
    text = `="${text.replace(/"/g, '""')}"`;
  }
  return /["\r\n]/.test(text) || text.includes(separator) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildBatesIndex(files, separator) {
  const rows = [['No', 'Nama File Asal', 'Nama File Hasil', 'Jumlah Halaman', 'Bates Awal', 'Bates Akhir']];
  files.forEach((f, k) => rows.push([k + 1, f.sourceName, f.fileName, f.pageCount, f.batesStart, f.batesEnd]));
  // BOM membuat Excel membaca file sebagai UTF-8; tanpanya nama beraksen menjadi "CafÃ©".
  return Buffer.from(`\ufeff${rows.map((row) => row.map((cell) => csvCell(cell, separator)).join(separator)).join('\r\n')}\r\n`, 'utf8');
}

/** Nama yang belum dipakai di dalam ZIP (tanpa membedakan huruf besar/kecil, karena Windows juga begitu). */
function uniqueName(name, taken) {
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${base} (${n})${ext}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Nomor Bates berkelanjutan untuk satu atau banyak file.
 *
 * Semua file diperiksa dulu; bila ada yang tidak bisa dibuka, tidak satu pun file ditulis, karena
 * rangkaian nomor yang bolong tidak bisa dipakai sebagai bukti. `skipInvalid: true` melewati file
 * bermasalah dan melaporkannya di `warnings`.
 */
async function applyBatesNumbering(payload = {}, onProgress = null) {
  const request = payload || {};
  const fallback = 'Gagal memasang nomor Bates.';
  const {
    filePaths = [],
    password = '',
    passwords = {},
    position,
    template = '{bates}',
    outputMode = 'folder',
    outputDir = null,
    zipPath = null,
    previewOnly = false,
    previewFileIndex = 0,
    previewPageIndex = 0,
    skipInvalid = false,
    csvSeparator = 'auto',
  } = request;
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return core.failure(new StampError('Tambahkan minimal satu file PDF untuk penomoran Bates.', 'NO_FILES'));
  }

  const written = [];
  const warnings = [];
  const many = filePaths.length > 1;
  try {
    const options = readBatesOptions(request, { prefix: 'DOC-' });
    const slot = readSlot(position, 'bottom-right');
    // `marginPt` (kunci lama) selalu dalam titik, apa pun `units`-nya.
    const margins = readMargins({ ...request, margin: (request.marginPt ?? '') === '' ? request.margin : `${toPoints(request.marginPt)} pt` }, { x: 28, y: 28 });
    if (!/\{bates\}/i.test(template)) throw new StampError('Format Bates harus memuat {bates}.', 'BAD_VALUE');
    if (!['folder', 'zip'].includes(outputMode)) throw new StampError(`Cara simpan "${outputMode}" tidak dikenal. Pakai folder atau zip.`, 'BAD_VALUE');

    const mupdf = await core.getMuPDF();
    const passwordOf = (file) => passwords?.[file] ?? password;

    // Periksa semua sumber sebelum menulis apa pun.
    const sources = [];
    const failedFiles = [];
    for (let k = 0; k < filePaths.length; k++) {
      let doc = null;
      try {
        doc = core.openAuthenticatedPdf(mupdf, filePaths[k], passwordOf(filePaths[k]));
        const pageCount = doc.countPages();
        if (pageCount < 1) throw new StampError('Dokumen ini tidak punya halaman.', 'EMPTY_DOCUMENT');
        sources.push({ filePath: filePaths[k], inputIndex: k, pageCount });
      } catch (err) {
        const { error, code } = fail(err, 'File tidak bisa dibuka.');
        failedFiles.push({ filePath: filePaths[k], fileName: path.basename(String(filePaths[k])), error, ...(code ? { code } : {}) });
      } finally {
        destroyQuietly(doc);
      }
      if (!previewOnly) onProgress?.({ current: k + 1, total: filePaths.length, stage: 'periksa', message: `Memeriksa ${path.basename(String(filePaths[k]))}…` });
      await breathe();
    }
    if (failedFiles.length && (!skipInvalid || !sources.length)) {
      const [first] = failedFiles;
      const more = failedFiles.length > 1 ? ` (${failedFiles.length} file bermasalah)` : '';
      const note = many ? ' Tidak ada file yang ditulis supaya nomor Bates tidak terputus.' : '';
      return { ok: false, error: `"${first.fileName}": ${first.error}${more}${note}`, ...(first.code ? { code: first.code } : {}), failedFiles };
    }
    failedFiles.forEach((f) => warnings.push(`"${f.fileName}" dilewati: ${f.error}`));

    const totalPages = sources.reduce((sum, s) => sum + s.pageCount, 0);
    let cursor = options.start;
    sources.forEach((s) => {
      s.first = cursor;
      cursor += s.pageCount;
    });
    const lastNumber = cursor - 1;
    if (!Number.isSafeInteger(lastNumber)) throw new StampError('Nomor Bates terlalu besar.', 'BAD_VALUE');
    if (String(lastNumber).length > options.digits) {
      warnings.push(`Nomor terakhir (${lastNumber}) lebih panjang daripada ${options.digits} digit, jadi lebar nomor tidak seragam. Tambah jumlah digit bila perlu rata.`);
    }

    const stampFile = async (source, notes, { onlyPage = null, onPage = null } = {}, finish) => {
      const pdfDoc = core.openAuthenticatedPdf(mupdf, source.filePath, passwordOf(source.filePath));
      let job = null;
      try {
        const extraOptions = keepObjectStreams(pdfDoc);
        noteDocumentState(pdfDoc, notes);
        separateSharedPages(pdfDoc);
        const doc = { mupdf, pdfDoc, filePath: source.filePath, pageCount: source.pageCount, notes };
        const expand = createTokens(doc, request);
        const pages = Array.from({ length: source.pageCount }, (_, i) => i);
        job = createStampJob(doc);
        const part = planSlots(job, {
          kind: 'bates',
          label: `${formatBates(source.first, options)} – ${formatBates(source.first + source.pageCount - 1, options)}`,
          pages,
          style: readTextStyle(request, { family: 'Courier New', size: 10, color: '#0f172a' }, 'nomor Bates', notes),
          margins,
          mirror: Boolean(request.mirror),
          opacity: readOpacity(request.opacity, 1, 'nomor Bates', notes),
          visibility: readVisibility(request.visibility),
          artifactFor: () => '/Type/Pagination/Subtype/Bates',
          textsFor: (i) => ({ [slot]: expand(template, { bates: () => formatBates(source.first + i, options), n: i + 1, total: source.pageCount }) }),
          notes,
        });
        const done = await job.run([part], {
          pageCount: source.pageCount,
          previewOnly: onlyPage !== null,
          previewPageIndex: onlyPage,
          replaceExisting: Boolean(request.replaceExisting),
          onPage,
        });
        return finish(pdfDoc, done, extraOptions);
      } finally {
        job?.destroy();
        destroyQuietly(pdfDoc);
      }
    };
    const collect = (source, notes, extra = []) => {
      const prefix = many ? `"${path.basename(source.filePath)}": ` : '';
      [...notes.list(), ...extra].forEach((text) => warnings.push(`${prefix}${text}`));
    };
    const closing = { firstBates: formatBates(options.start, options), lastBates: formatBates(lastNumber, options) };

    if (previewOnly) {
      const source = sources.find((s) => s.inputIndex === clamp(Math.trunc(finiteOr(previewFileIndex, 0)), 0, filePaths.length - 1)) || sources[0];
      const notes = createNotes();
      const onlyPage = clamp(Math.trunc(finiteOr(previewPageIndex, 0)), 0, source.pageCount - 1);
      const previewDataUrl = await stampFile(source, notes, { onlyPage }, (pdfDoc, done) =>
        renderPageDataUrl(mupdf, pdfDoc, done.previewPageIndex, { maxEdge: request.previewMaxEdge, usage: done.previewUsage })
      );
      collect(source, notes);
      return {
        ok: true,
        previewDataUrl,
        pageCount: source.pageCount,
        previewFileIndex: source.inputIndex,
        previewPageIndex: onlyPage,
        previewBates: formatBates(source.first + onlyPage, options),
        totalPagesNumbered: totalPages,
        ...closing,
        ...(warnings.length ? { warnings } : {}),
      };
    }

    const separator = csvSeparator === 'auto' || !csvSeparator ? systemListSeparator() : csvSeparator === 'tab' ? '\t' : String(csvSeparator)[0];
    const zip = outputMode === 'zip' ? new JSZip() : null;
    const taken = new Set(zip ? ['bates_index.csv'] : []);
    const files = [];
    let pagesDone = 0;
    for (const source of sources) {
      const sourceName = path.basename(source.filePath);
      const notes = createNotes();
      const { bytes, warnings: saveWarnings } = await stampFile(
        source,
        notes,
        {
          onPage: (_, __, pageIndex) =>
            onProgress?.({ current: ++pagesDone, total: totalPages, stage: 'halaman', message: `Menomori ${sourceName}, halaman ${pageIndex + 1}…` }),
        },
        (pdfDoc, _, extraOptions) => core.serializePdf(pdfDoc, { extraOptions })
      );
      collect(source, notes, saveWarnings);
      const outName = `${path.basename(source.filePath, path.extname(source.filePath))}_bates.pdf`;
      const entry = {
        fileName: outName,
        sourceName,
        batesStart: formatBates(source.first, options),
        batesEnd: formatBates(source.first + source.pageCount - 1, options),
        pageCount: source.pageCount,
        size: bytes.length,
      };
      if (zip) {
        entry.fileName = uniqueName(outName, taken);
        zip.file(entry.fileName, bytes);
      } else {
        const dest = core.buildUniquePath(path.join(outputDir || path.dirname(source.filePath), outName), taken);
        core.writeFileAtomically(dest, bytes);
        written.push(dest);
        entry.fileName = path.basename(dest);
        entry.outputPath = dest;
      }
      files.push(entry);
    }

    const index = buildBatesIndex(files, separator);
    let finalPath;
    let indexPath = null;
    let outputSize;
    onProgress?.({ current: totalPages, total: totalPages, stage: 'simpan', message: zip ? 'Menyusun file ZIP…' : 'Menulis indeks Bates…' });
    if (zip) {
      zip.file('bates_index.csv', index);
      // PDF sudah terkompresi; level rendah jauh lebih cepat dengan ukuran yang praktis sama.
      const zipBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 3 } });
      finalPath = core.resolveSavePath(zipPath, path.join(path.dirname(sources[0].filePath), 'bates_numbered.zip'));
      core.writeFileAtomically(finalPath, zipBytes);
      outputSize = zipBytes.length;
    } else {
      indexPath = core.buildUniquePath(path.join(outputDir || path.dirname(sources[0].filePath), 'bates_index.csv'), taken);
      core.writeFileAtomically(indexPath, index);
      written.push(indexPath);
      finalPath = files[0].outputPath;
      outputSize = files.reduce((sum, f) => sum + f.size, 0);
    }
    return {
      ok: true,
      outputMode,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize,
      fileCount: files.length,
      totalPagesNumbered: totalPages,
      ...closing,
      files,
      ...(indexPath ? { indexPath } : {}),
      ...(failedFiles.length ? { failedFiles } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (err) {
    // Sebagian file bernomor lebih berbahaya daripada tidak ada: hapus yang sudah ditulis proses ini.
    const left = written.filter((file) => {
      try {
        fs.unlinkSync(file);
        return false;
      } catch {
        return fs.existsSync(file);
      }
    });
    const result = fail(asWriteError(err), fallback);
    if (written.length) {
      result.error += left.length ? ` File yang sempat dibuat tidak bisa dihapus: ${left.map((f) => path.basename(f)).join(', ')}.` : ' File yang sempat dibuat sudah dihapus.';
    }
    return result;
  }
}

// ============================================================================
// 13. TANDA TANGAN GAMBAR
// ============================================================================
/**
 * Tempel gambar tanda tangan. Suffix nama otomatis: "_signed". Ini gambar biasa, bukan tanda tangan digital.
 *
 * placements: [{ pageIndex | pageRange | allPages, imageDataUrl | imagePath, xNorm, yNorm, wNorm, hNorm,
 *                opacity, keepAspect, caption, captionSize, captionColor, captionFont }]
 * Jumlah tempelan per halaman tidak dibatasi.
 */
async function signPdf(payload = {}, onProgress = null) {
  const request = payload || {};
  const placements = Array.isArray(request.placements) ? request.placements : [];
  if (placements.length === 0) {
    return core.failure(new StampError('Tambahkan minimal 1 posisi tanda tangan pada halaman PDF.', 'NO_PLACEMENTS'));
  }
  return runOnDocument(request, { suffix: '_signed', fallback: 'Gagal menempelkan tanda tangan ke PDF.' }, async (doc) => {
    const { notes, pageCount, previewOnly } = doc;
    const context = { expand: createTokens(doc, request), bates: batesCounter(request.bates), pageCount, notes };
    const job = createStampJob(doc);
    try {
      const parts = placements.map((pl, k) => planSignature(job, pl || {}, k, context));
      const done = await job.run(parts, {
        pageCount,
        previewOnly,
        previewPageIndex: request.previewPageIndex ?? parts[0].pages[0],
        onPage: progressReporter(onProgress, 'Menempel tanda tangan di'),
      });
      return {
        result: {
          pageCount,
          placementCount: placements.length,
          stampCount: parts.reduce((sum, part) => sum + part.pages.length, 0),
          pagesModified: done.pages.length,
        },
        previewPageIndex: done.previewPageIndex,
        previewOnSave: true,
      };
    } finally {
      job.destroy();
    }
  });
}

function planSignature(job, pl, k, { expand, pageCount, notes, bates }) {
  const label = placementLabel(k);
  let pages;
  if (pl.allPages) pages = pagesFromRange('', pageCount);
  else if (String(pl.pageRange ?? '').trim()) pages = pagesFromRange(pl.pageRange, pageCount);
  else {
    const index = wholeNumber(pl.pageIndex, 0, `Nomor halaman ${label}`);
    if (index < 0 || index >= pageCount) throw new StampError(`Halaman ${index + 1} untuk ${label} tidak ada. Dokumen ini hanya punya ${pageCount} halaman.`, 'BAD_PAGE');
    pages = [index];
  }
  const art = job.loadImage(pl, label);
  const xNorm = finiteOr(pl.xNorm, 0.65);
  const yNorm = finiteOr(pl.yNorm, 0.78);
  const opacity = readOpacity(pl.opacity, 1, label, notes);
  const caption = String(pl.caption ?? '').trim();
  const style = { family: pl.captionFont || 'Arial', bold: false, italic: false, size: bounded(pl.captionSize, 9, 4, 72, 'Ukuran huruf keterangan', notes) };
  const color = readColor(pl.captionColor, '#262e40', 'keterangan tanda tangan');
  const id = newStampId();

  return {
    pages,
    place: (i) => {
      const { width, height } = job.frameOf(i);
      const wNorm = finiteOr(pl.wNorm, 0.24);
      const hNorm = finiteOr(pl.hNorm, pl.wNorm === undefined || pl.wNorm === null ? 0.1 : (wNorm * width * art.height) / art.width / height);
      const box = { x: xNorm * width, y: height - (yNorm + hNorm) * height, w: wNorm * width, h: hNorm * height };
      if (!(box.w >= 2 && box.h >= 2)) throw new StampError(`Ukuran ${label} terlalu kecil. Besarkan kotaknya.`, 'BAD_VALUE');
      if (box.x > width || box.y > height || box.x + box.w < 0 || box.y + box.h < 0) throw new StampError(`${label[0].toUpperCase()}${label.slice(1)} berada di luar halaman ${i + 1}.`, 'BAD_VALUE');
      if (box.x < -1 || box.y < -1 || box.x + box.w > width + 1 || box.y + box.h > height + 1) {
        notes.page(`tepi-${id}`, i, (where) => `Bagian dari ${label} melewati tepi ${where}, jadi terpotong.`);
      }
      // Perbandingan sisi gambar dijaga: kotak hanya menentukan ruang, gambar berada di tengahnya.
      const fit = pl.keepAspect === false ? null : Math.min(box.w / art.width, box.h / art.height);
      const w = fit ? art.width * fit : box.w;
      const h = fit ? art.height * fit : box.h;
      const matrix = [w / art.width, 0, 0, h / art.height, box.x + (box.w - w) / 2, box.y + (box.h - h) / 2];

      let captionForm = null;
      if (caption) {
        const text = expand(caption, { n: i + 1, total: pageCount, bates: () => bates(pages.indexOf(i)) });
        const lines = text.split(/\r\n|\r|\n/).map((row) => job.forge.layout(row, style));
        const leading = style.size * LEADING;
        const below = box.y - 12 - (lines.length - 1) * leading;
        // Di dasar halaman tidak ada ruang di bawah gambar, jadi keterangan pindah ke atasnya.
        const first = below >= 4 ? box.y - 12 : Math.min(height - style.size, box.y + box.h + 4 + (lines.length - 1) * leading);
        const ops = lines.map((line, n) => line.draw({ x: clamp(box.x, 2, Math.max(2, width - line.width - 2)), y: first - n * leading, color }));
        captionForm = job.textArt(job.forge.addForm(id, [0, 0, width, height], ops.join('\n')), width, height);
      }
      job.put(i, {
        kind: 'signature',
        id,
        label: firstLine(caption) || 'Tanda tangan',
        artifact: '/Type/Layout',
        under: false,
        visibility: 'both',
        key: `${num(width)}x${num(height)}`,
        build: () => {
          const signature = { key: 'ttd', ref: () => job.wrap({ width, height, opacity, draws: [{ art, matrix }] }), matrix: null };
          if (!captionForm) return signature.ref();
          const identity = [1, 0, 0, 1, 0, 0];
          return job.wrap({ width, height, draws: [{ art: signature, matrix: identity }, { art: captionForm, matrix: identity }] });
        },
      });
    },
  };
}

const placementLabel = (k) => `tanda tangan ke-${k + 1}`;

// ============================================================================
// 14. POTONG HALAMAN
// ============================================================================
const MIN_CROP_POINTS = 9;

/**
 * Kotak isi halaman dalam piksel hasil render, mengabaikan kertas putih dan bintik debu pada hasil scan.
 * Mengembalikan null bila halaman kosong.
 */
function contentBox(pixels, width, height, stride) {
  const histogram = new Uint32Array(256);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) histogram[pixels[y * stride + x]]++;

  // Warna kertas = tingkat terang yang paling sering muncul. Halaman yang didominasi warna gelap tidak punya margin putih.
  let paper = 255;
  for (let level = 254; level >= 176; level--) if (histogram[level] > histogram[paper]) paper = level;
  if (histogram[paper] < width * height * 0.01) paper = 255;

  // Dokumen digital punya satu warna kertas yang persis sama; kertas hasil scan tersebar di banyak tingkat.
  const neighbours = (histogram[paper - 1] + (paper < 255 ? histogram[paper + 1] : 0)) / Math.max(1, histogram[paper]);
  const scanned = neighbours > 0.12;
  let threshold = paper - 8;
  if (scanned) {
    let low = paper;
    while (low > 0 && histogram[low] > histogram[paper] * 0.5) low--;
    threshold = paper - Math.max(28, (paper - low) * 4);
  }

  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  const include = (left, top, right, bottom) => {
    x0 = Math.min(x0, left);
    y0 = Math.min(y0, top);
    x1 = Math.max(x1, right);
    y1 = Math.max(y1, bottom);
  };
  if (!scanned) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) if (pixels[y * stride + x] < threshold) include(x, y, x, y);
    }
    return x1 < 0 ? null : [x0, y0, x1 + 1, y1 + 1];
  }

  // Hasil scan: kelompokkan piksel yang bersentuhan. Kelompok kecil yang jauh dari isi dianggap debu.
  const visited = new Uint8Array(width * height);
  const stack = [];
  const specks = [];
  for (let start = 0; start < visited.length; start++) {
    if (visited[start] || pixels[Math.floor(start / width) * stride + (start % width)] >= threshold) continue;
    let area = 0;
    let left = width;
    let top = height;
    let right = 0;
    let bottom = 0;
    visited[start] = 1;
    stack.push(start);
    while (stack.length) {
      const at = stack.pop();
      const x = at % width;
      const y = (at - x) / width;
      area++;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (!visited[next] && pixels[ny * stride + nx] < threshold) {
            visited[next] = 1;
            stack.push(next);
          }
        }
      }
    }
    if (area >= 12 || right - left >= 8 || bottom - top >= 8) include(left, top, right, bottom);
    else specks.push([left, top, right, bottom]);
  }
  if (x1 < 0) return null;
  // Titik di akhir kalimat juga kecil, tetapi letaknya menempel pada isi.
  for (let changed = true; changed; ) {
    changed = false;
    for (let k = specks.length - 1; k >= 0; k--) {
      const [left, top, right, bottom] = specks[k];
      if (left > x1 + 12 || right < x0 - 12 || top > y1 + 12 || bottom < y0 - 12) continue;
      include(left, top, right, bottom);
      specks.splice(k, 1);
      changed = true;
    }
  }
  return [x0, y0, x1 + 1, y1 + 1];
}

/** Margin kosong satu halaman dalam titik { left, top, right, bottom, width, height, empty }. */
function measureMargins(mupdf, pdfDoc, pageIndex) {
  let page = null;
  let pixmap = null;
  try {
    page = pdfDoc.loadPage(pageIndex);
    const b = page.getBounds();
    const width = b[2] - b[0];
    const height = b[3] - b[1];
    const scale = Math.min(120 / 72, 2400 / Math.max(width, height));
    pixmap = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceGray);
    const w = pixmap.getWidth();
    const h = pixmap.getHeight();
    const box = contentBox(pixmap.getPixels().slice(), w, h, pixmap.getStride());
    if (!box) return { left: 0, top: 0, right: 0, bottom: 0, width, height, empty: true };
    return {
      left: clamp(box[0] / scale, 0, width),
      top: clamp(box[1] / scale, 0, height),
      right: clamp(width - box[2] / scale, 0, width),
      bottom: clamp(height - box[3] / scale, 0, height),
      width,
      height,
      empty: false,
    };
  } catch (err) {
    if (core.isOutOfMemory(err)) throw err;
    core.confirmRead(pdfDoc); // bukan halamannya yang rusak bila filenya tidak terbaca
    throw new StampError(`Halaman ${pageIndex + 1} rusak dan tidak bisa dibaca.`, 'BAD_PAGE');
  } finally {
    destroyQuietly(pixmap, page);
  }
}

const SIDES = ['left', 'top', 'right', 'bottom'];
const mapSides = (fn) => Object.fromEntries(SIDES.map((side) => [side, fn(side)]));

/** Margin terkecil dari semua halaman berisi, sehingga satu ukuran potong aman untuk semuanya. */
function uniformMargins(list) {
  const filled = list.filter((m) => !m.empty);
  return filled.length ? mapSides((side) => Math.min(...filled.map((m) => m[side]))) : null;
}

function pagesFromScope({ pageScope, currentPageIndex, pageRange }, pageCount) {
  const scope = pageScope || (String(pageRange ?? '').trim() ? 'custom' : 'all');
  switch (scope) {
    case 'all': return pagesFromRange('', pageCount);
    case 'odd': return pagesFromRange('ganjil', pageCount);
    case 'even':
      if (pageCount < 2) throw new StampError('Dokumen ini hanya punya 1 halaman, jadi tidak ada halaman genap.', 'BAD_RANGE');
      return pagesFromRange('genap', pageCount);
    case 'current': {
      const index = wholeNumber(currentPageIndex, 0, 'Nomor halaman');
      if (index < 0 || index >= pageCount) throw new StampError(`Halaman ${index + 1} tidak ada. Dokumen ini hanya punya ${pageCount} halaman.`, 'BAD_RANGE');
      return [index];
    }
    case 'custom':
      if (!String(pageRange ?? '').trim()) throw new StampError('Isi rentang halaman yang ingin diproses, misalnya 1-3, 5.', 'BAD_RANGE');
      return pagesFromRange(pageRange, pageCount);
    default: throw new StampError(`Pilihan halaman "${scope}" tidak dikenal.`, 'BAD_RANGE');
  }
}

/**
 * Deteksi "margin putih". Tidak mengubah file.
 * @returns {{ ok:true, pageCount, pages:[{pageIndex,pageNumber,empty,cropNorm,marginsPt,marginsMm}], uniform }}
 */
async function detectContentMargins(payload = {}, onProgress = null) {
  const request = payload || {};
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, request.filePath, request.password || '', { fromDisk: true });
    const pageCount = pdfDoc.countPages();
    const padding = distance(request.padding, request.units, 0, 'Jarak sisa di tepi');
    const targets = pagesFromScope(request, pageCount);
    const toMm = (pt) => +((pt * 25.4) / 72).toFixed(2);
    const measured = [];
    const pages = [];
    for (const pageIndex of targets) {
      const raw = measureMargins(mupdf, pdfDoc, pageIndex);
      const margins = { ...raw, ...mapSides((side) => Math.max(0, raw[side] - padding)) };
      measured.push(margins);
      pages.push({
        pageIndex,
        pageNumber: pageIndex + 1,
        empty: margins.empty,
        cropNorm: {
          left: margins.left / margins.width,
          top: margins.top / margins.height,
          right: 1 - margins.right / margins.width,
          bottom: 1 - margins.bottom / margins.height,
        },
        marginsPt: mapSides((side) => +margins[side].toFixed(2)),
        marginsMm: mapSides((side) => toMm(margins[side])),
      });
      onProgress?.({ current: pages.length, total: targets.length, stage: 'halaman', message: `Memeriksa margin halaman ${pageIndex + 1}…` });
      await breathe();
    }
    core.confirmRead(pdfDoc);
    const shared = uniformMargins(measured);
    const result = {
      ok: true,
      pageCount,
      pages,
      uniform: shared ? { marginsPt: mapSides((side) => +shared[side].toFixed(2)), marginsMm: mapSides((side) => toMm(shared[side])) } : null,
    };
    const empty = pages.filter((p) => p.empty).map((p) => p.pageIndex);
    if (empty.length) result.warnings = [`Tidak ada isi yang terdeteksi di ${describePages(empty)}, jadi tidak ada margin yang bisa dibuang di sana.`];
    return result;
  } catch (err) {
    return fail(err, 'Gagal mendeteksi margin halaman.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

/** Kotak potong dari UI → { left, top, right, bottom } ternormalisasi, atau StampError bila tidak masuk akal. */
function readCropNorm(request) {
  const c = request.cropNorm || {};
  const hasBox = c.wNorm !== undefined || c.hNorm !== undefined;
  const left = core.normOr(hasBox ? c.xNorm : c.left, 0);
  const top = core.normOr(hasBox ? c.yNorm : c.top, 0);
  const right = hasBox ? clamp(left + finiteOr(c.wNorm, 1), 0, 1) : core.normOr(c.right, 1);
  const bottom = hasBox ? clamp(top + finiteOr(c.hNorm, 1), 0, 1) : core.normOr(c.bottom, 1);
  if (right <= left || bottom <= top) throw new StampError('Area potong tidak valid. Tarik ulang kotak potongnya di halaman.', 'BAD_CROP');
  return { left, top, right, bottom };
}

function rectOf(pageObj, key) {
  const box = pageObj.getInheritable(key);
  if (!box || !box.isArray() || box.length < 4) return null;
  const v = [0, 1, 2, 3].map((i) => box.get(i).asNumber());
  return [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])];
}

const intersectRect = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];

/**
 * Potong halaman dengan CropBox: isi di luar area hanya disembunyikan dan bisa dikembalikan
 * (`reset: true`). `permanent: true` membuang isinya dari file. Suffix nama otomatis: "_cropped".
 *
 * Area ditentukan oleh salah satu dari: `cropNorm` (tepi atau xNorm/yNorm/wNorm/hNorm),
 * `margins` {top,right,bottom,left} dalam `units`, atau `autoMargins` ('page' | 'uniform') + `padding`.
 */
async function cropPdfPages(payload = {}, onProgress = null) {
  const request = payload || {};
  return runOnDocument(request, { suffix: '_cropped', fallback: 'Gagal memotong halaman PDF.' }, async (doc) => {
    const { mupdf, pdfDoc, pageCount, notes, previewOnly } = doc;
    const targets = pagesFromScope(request, pageCount);
    const permanent = Boolean(request.permanent);
    const units = request.units || 'pt';
    const auto = request.autoMargins ? (request.autoMargins === 'uniform' ? 'uniform' : 'page') : null;
    const fixed = request.margins !== undefined && request.margins !== null && !auto;
    const padding = distance(request.padding, units, 0, 'Jarak sisa di tepi');
    const marginOf = (side) => distance(typeof request.margins === 'object' ? request.margins[side] : request.margins, units, 0, 'Margin');
    const fixedMargins = fixed ? mapSides(marginOf) : null;
    const norm = !auto && !fixed && !request.reset ? readCropNorm(request.cropNorm ? request : { cropNorm: { left: 0.05, top: 0.05, right: 0.95, bottom: 0.95 } }) : null;

    let shown = targets[0];
    if (previewOnly && request.previewPageIndex !== undefined && request.previewPageIndex !== null) {
      shown = clamp(Math.trunc(finiteOr(request.previewPageIndex, shown)), 0, pageCount - 1);
      if (!targets.includes(shown)) notes.add(`Halaman ${shown + 1} tidak termasuk halaman yang dipotong, jadi pratinjaunya tampil utuh.`);
    }
    const work = previewOnly ? targets.filter((i) => i === shown) : targets;

    let shared = null;
    if (auto === 'uniform') {
      const measured = [];
      for (const i of targets) {
        measured.push(measureMargins(mupdf, pdfDoc, i));
        await breathe();
      }
      shared = uniformMargins(measured);
      if (!shared) throw new StampError('Semua halaman yang dipilih kosong, jadi tidak ada margin yang bisa dibuang.', 'NOTHING_TO_CROP');
    }

    const report = progressReporter(onProgress, 'Memotong');
    const pages = [];
    let outsideKept = !permanent;
    const job = { trimmed: new Map(), annotUses: null, layers: permanent ? findLayers(pdfDoc) : [] };
    for (const [k, pageIndex] of work.entries()) {
      const pageObj = pdfDoc.findPage(pageIndex).resolve();
      const media = rectOf(pageObj, 'MediaBox') || [0, 0, 612, 792];
      if (request.reset) {
        const crop = rectOf(pageObj, 'CropBox');
        if (!crop || crop.every((v, side) => Math.abs(v - media[side]) < 0.01)) {
          report(k + 1, work.length, pageIndex);
          continue;
        }
        pageObj.put('CropBox', media);
      } else {
        const page = pdfDoc.loadPage(pageIndex);
        let frame;
        try {
          frame = core.getPageFrame(mupdf, page);
        } finally {
          destroyQuietly(page);
        }
        const { width, height } = frame;
        let box;
        if (norm) {
          box = { x: norm.left * width, y: (1 - norm.bottom) * height, w: (norm.right - norm.left) * width, h: (norm.bottom - norm.top) * height };
        } else {
          let m = fixedMargins;
          if (auto) {
            const found = shared || measureMargins(mupdf, pdfDoc, pageIndex);
            if (found.empty) {
              notes.page('kosong', pageIndex, (where) => `Tidak ada isi di ${where}, jadi halaman itu dibiarkan utuh.`);
              report(k + 1, work.length, pageIndex);
              continue;
            }
            m = mapSides((side) => Math.max(0, found[side] - padding));
          }
          box = { x: m.left, y: m.bottom, w: width - m.left - m.right, h: height - m.top - m.bottom };
        }
        if (box.w < MIN_CROP_POINTS || box.h < MIN_CROP_POINTS) {
          throw new StampError(
            fixed ? `Margin yang diisi lebih besar daripada halaman ${pageIndex + 1}. Kurangi nilainya.` : `Area potong di halaman ${pageIndex + 1} terlalu kecil (minimal 3 mm).`,
            'BAD_CROP'
          );
        }
        const rect = intersectRect(frame.userRect(box), media).map((v) => +v.toFixed(3));
        pageObj.put('CropBox', rect);
        verifyCrop(pdfDoc, pageIndex, box);
        if (permanent && discardOutside(mupdf, pdfDoc, pageIndex, notes, job)) outsideKept = true;
      }
      const after = pdfDoc.loadPage(pageIndex);
      try {
        const b = after.getBounds();
        pages.push({ pageIndex, widthPt: +(b[2] - b[0]).toFixed(2), heightPt: +(b[3] - b[1]).toFixed(2) });
      } finally {
        destroyQuietly(after);
      }
      report(k + 1, work.length, pageIndex);
      await breathe();
    }
    if (permanent && pages.length) reviewDocumentCopies(pdfDoc, notes);
    if (!previewOnly && !pages.length) {
      throw new StampError(
        request.reset ? 'Tidak ada potongan yang bisa dikembalikan di halaman yang dipilih. Potongan permanen memang tidak bisa dikembalikan.' : 'Tidak ada halaman yang bisa dipotong.',
        'NOTHING_TO_CROP'
      );
    }
    return {
      result: { pageCount, totalPages: pageCount, croppedPages: pages.length, pages, contentOutsideKept: outsideKept },
      previewPageIndex: shown,
      previewOnSave: true,
      // Revisi lama di dalam file masih memuat isi yang dibuang, jadi potong permanen selalu menulis ulang seluruh file.
      saveOptions: permanent ? { allowIncremental: false } : {},
    };
  });
}

/** Ukuran halaman setelah dipotong harus sama dengan area yang dipilih pengguna. */
function verifyCrop(pdfDoc, pageIndex, box) {
  const page = pdfDoc.loadPage(pageIndex);
  try {
    const b = page.getBounds();
    if (Math.abs(b[2] - b[0] - box.w) > 0.5 || Math.abs(b[3] - b[1] - box.h) > 0.5) {
      throw new StampError(`Ukuran potongan di halaman ${pageIndex + 1} tidak bisa diterapkan dengan tepat, jadi file tidak disimpan.`, 'CROP_MISMATCH');
    }
  } finally {
    destroyQuietly(page);
  }
}

// ============================================================================
// 15. POTONG PERMANEN: MEMBUANG ISI DI LUAR AREA
// ============================================================================
const FAR = 100000;
// Pembaca PDF mencampur piksel bertetangga saat memperbesar dan memperkecil, jadi secuil di luar tepi tetap disimpan;
// tanpa itu gambar gelap mendapat garis pucat di tepi potongan.
const PIXEL_MARGIN = 1.5;
const EDGE_MARGIN = 0.75; // titik (0,26 mm)
// Pinggiran gambar yang sengaja disimpan itu tidak dilaporkan sebagai sisa selama lebarnya paling banyak segini (titik).
const MAX_FRINGE = 6;
const JPEG_QUALITY = 95;

const COMPONENTS = { DeviceGray: 1, CalGray: 1, DeviceRGB: 3, CalRGB: 3, Lab: 3, DeviceCMYK: 4, Indexed: 1, Separation: 1 };
// Kunci yang tidak berlaku lagi setelah piksel ditulis ulang, atau yang bisa memuat salinan gambar utuh.
const STALE_IMAGE_KEYS = new Set(['Length', 'Filter', 'DecodeParms', 'DL', 'F', 'FFilter', 'FDecodeParms', 'SMask', 'Metadata', 'Alternates', 'OPI', 'PieceInfo', 'AF']);

const STRING_ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '\n': '', '\r': '', '\r\n': '' };

/** Kode huruf pada operand Tj/TJ dalam heksa, sama hasilnya entah aslinya ditulis (abc) atau <616263>. */
function shownCodes(bytes, from, to) {
  let codes = '';
  for (let i = from; i < to; ) {
    const start = i;
    if (bytes[i] === 0x28) {
      i = skipString(bytes, i);
      const text = bytes.latin1Slice(start + 1, i - 1).replace(/\\(\r\n|[0-7]{1,3}|[\s\S])/g, (_, e) => (/[0-7]/.test(e[0]) ? String.fromCharCode(parseInt(e, 8) & 255) : STRING_ESCAPES[e] ?? e));
      codes += Buffer.from(text, 'latin1').toString('hex');
    } else if (bytes[i] === 0x3c) {
      i = skipHexString(bytes, i);
      codes += bytes.latin1Slice(start + 1, i - 1).replace(/\s/g, '').toLowerCase();
    } else i++;
  }
  return codes;
}

/**
 * Semua yang digambar isi halaman, termasuk di dalam form yang dipanggilnya:
 *  - images : gambar beserta matriks setiap pemanggilannya terhadap ruang halaman
 *  - inline : gambar sebaris di halaman
 *  - forms  : setiap pemanggilan form
 *  - looks  : pola warna dan topeng transparansi yang dipilih; `used` = ada yang digambar dengannya
 *  - blocks : blok bertanda (BDC … EMC)
 * `drawn` pada form dan blok merangkum isinya supaya yang berubah bisa dikenali.
 * `trail` = nama resource dari halaman sampai ke gambar atau form tempat blok itu ditulis.
 */
function readDrawing(mupdf, pageObj, data) {
  const images = new Map();
  const inline = [];
  const forms = [];
  const looks = new Map();
  const blocks = [];
  const formBytes = new Map();
  const bytesOf = (ref) => {
    const id = ref.asIndirect();
    if (!formBytes.has(id)) formBytes.set(id, streamBytes(ref) || Buffer.alloc(0));
    return formBytes.get(id);
  };
  let open = [];
  const resourceOf = (scope, kind, name) => (scope.resources.isDictionary() ? scope.resources.get(kind, name) : null);
  const lookOf = (scope, kind, name) => {
    const key = [...scope.trail, kind, name].join('\0');
    if (!looks.has(key)) looks.set(key, { trail: scope.trail, kind, name, used: false });
    return looks.get(key);
  };
  const walk = (bytes, trail, scope, inherited) => {
    const outer = open;
    open = [...outer];
    const saved = [];
    let state = inherited;
    const draw = (mark, { fills = true, strokes = false } = {}) => {
      open.forEach((entry) => (entry.drawn += mark));
      [fills && state.fill, strokes && state.stroke, state.mask].forEach((look) => look && (look.used = true));
    };
    const patternAt = (at) => {
      const name = at.nameStart >= 0 ? nameBefore(bytes, at) : null;
      return name !== null && resourceOf(scope, 'Pattern', name)?.isDictionary() ? lookOf(scope, 'Pattern', name) : null;
    };
    scanOperators(bytes, (code, at) => {
      if (code === OP.q) saved.push(state);
      else if (code === OP.Q) state = saved.pop() || state;
      else if (code === OP.BI) {
        draw('i');
        if (trail.length === 0) inline.push({ start: at.start, end: at.end, matrix: state.matrix });
      } else if (code === OP.cm) {
        const m = at.operands < 0 ? [] : bytes.latin1Slice(at.operands, at.start).trim().split(/\s+/).slice(-6).map(Number);
        if (m.length === 6 && m.every(Number.isFinite)) state = { ...state, matrix: mupdf.Matrix.concat(m, state.matrix) };
      } else if (SETS_FILL.has(code)) state = { ...state, fill: code === OP.scn ? patternAt(at) : null };
      else if (SETS_STROKE.has(code)) state = { ...state, stroke: code === OP.SCN ? patternAt(at) : null };
      else if (code === OP.Tr) state = { ...state, letters: finiteOr(at.operands < 0 ? 0 : bytes.latin1Slice(at.operands, at.start).trim(), 0) % 4 };
      else if (code === OP.gs && at.nameStart >= 0) {
        const name = nameBefore(bytes, at);
        const mask = resourceOf(scope, 'ExtGState', name)?.get('SMask');
        if (mask && !mask.isNull()) state = { ...state, mask: mask.isDictionary() ? lookOf(scope, 'ExtGState', name) : null };
      } else if (code === OP.BDC || code === OP.BMC) {
        const named = at.dictStart < 0 && at.nameStart >= 0 && scope.resources.isDictionary() ? bytes.latin1Slice(at.nameStart, at.nameEnd) : '';
        const tag = at.operands < 0 ? '' : bytes.latin1Slice(at.operands, endOfRegular(bytes, at.operands + 1));
        const block = { trail, scope, tag, start: at.dictStart, end: at.dictEnd, props: at.dictStart < 0 ? '' : bytes.latin1Slice(at.dictStart, at.dictEnd), named: code === OP.BDC ? named : '', drawn: '' };
        open.push(block);
        blocks.push(block);
      } else if (code === OP.EMC) {
        if (open.length > outer.length) open.pop();
      } else if (SHOWS_TEXT.has(code)) draw(shownCodes(bytes, at.operands, at.start), { fills: state.letters === 0 || state.letters === 2, strokes: state.letters === 1 || state.letters === 2 });
      else if (PAINTS_PATH.has(code)) draw('.', { fills: FILLS_PATH.has(code), strokes: STROKES_PATH.has(code) });
      else if (code === OP.Do && at.nameStart >= 0) {
        const name = nameBefore(bytes, at);
        const ref = resourceOf(scope, 'XObject', name);
        if (!ref?.isStream()) return;
        const subtype = ref.get('Subtype');
        if (subtype.isName() && subtype.asName() === 'Image') {
          draw('i');
          const path = [...scope.trail, name];
          const key = path.join('\0');
          if (!images.has(key)) images.set(key, { trail: path, ref, matrices: [] });
          images.get(key).matrices.push(state.matrix);
        } else if (trail.length < 12) {
          const own = ref.get('Resources');
          const place = ref.get('Matrix');
          const inner = place.isArray() && place.length === 6 ? mupdf.Matrix.concat([0, 1, 2, 3, 4, 5].map((i) => place.get(i).asNumber()), state.matrix) : state.matrix;
          const form = { trail: [...trail, name], ref, drawn: '' };
          forms.push(form);
          open.push(form);
          walk(bytesOf(ref), form.trail, own.isDictionary() ? { trail: form.trail, resources: own } : scope, { ...state, matrix: inner });
          open.pop();
        }
      }
    });
    open = outer;
  };
  const initial = { matrix: mupdf.Matrix.identity, fill: null, stroke: null, mask: null, letters: 0 };
  walk(data, [], { trail: [], resources: pageObj.getInheritable('Resources') }, initial);
  return { images: [...images.values()], inline, forms, looks: [...looks.values()], blocks };
}

/** Kolom piksel [dari, sampai) yang terlihat di setiap baris gambar lewat kotak `crop` (ruang halaman), atau null. */
function visibleSpans(mupdf, matrix, crop, width, height) {
  if (Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) < 1e-9) return new Array(height).fill(null);
  const [a, b, c, d, e, f] = mupdf.Matrix.invert(matrix);
  const corner = (x, y) => [(a * x + c * y + e) * width, (1 - (b * x + d * y + f)) * height];
  const [x0, y0, x1, y1] = [crop[0] - EDGE_MARGIN, crop[1] - EDGE_MARGIN, crop[2] + EDGE_MARGIN, crop[3] + EDGE_MARGIN];
  const outline = [corner(x0, y0), corner(x1, y0), corner(x1, y1), corner(x0, y1)];
  return Array.from({ length: height }, (_, row) => {
    const top = row - PIXEL_MARGIN;
    const bottom = row + 1 + PIXEL_MARGIN;
    let lo = Infinity;
    let hi = -Infinity;
    outline.forEach(([ax, ay], k) => {
      const [bx, by] = outline[(k + 1) % 4];
      const xs = ay >= top && ay <= bottom ? [ax] : [];
      for (const y of [top, bottom]) if (ay < y !== by < y) xs.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
      lo = Math.min(lo, ...xs);
      hi = Math.max(hi, ...xs);
    });
    if (lo > hi) return null;
    const from = clamp(Math.floor(lo - PIXEL_MARGIN), 0, width);
    const to = clamp(Math.ceil(hi + PIXEL_MARGIN), 0, width);
    return to > from ? [from, to] : null;
  });
}

/** Salin bit [from, to) dari satu baris; piksel tetangga dalam bait yang sama tidak ikut tersalin. */
function copyBits(source, target, row, from, to) {
  const first = row + (from >> 3);
  const last = row + ((to - 1) >> 3);
  const head = 0xff >> (from & 7);
  const tail = (0xff << (7 - ((to - 1) & 7))) & 0xff;
  const mix = (i, mask) => (target[i] = (target[i] & ~mask) | (source[i] & mask));
  if (first === last) {
    mix(first, head & tail);
    return;
  }
  mix(first, head);
  mix(last, tail);
  source.copy(target, first + 1, first + 1, last);
}

function encodeJpeg(mupdf, samples, width, height, components) {
  const space = { 1: mupdf.ColorSpace.DeviceGray, 3: mupdf.ColorSpace.DeviceRGB, 4: mupdf.ColorSpace.DeviceCMYK }[components];
  let pixmap = null;
  try {
    pixmap = new mupdf.Pixmap(space, [0, 0, width, height], false);
    pixmap.getPixels().set(samples);
    return Buffer.from(pixmap.asJPEG(JPEG_QUALITY, false));
  } finally {
    destroyQuietly(pixmap);
  }
}

/**
 * Salinan gambar yang hanya memuat piksel di dalam `spansFor(lebar, tinggi)`; sisanya dikosongkan.
 *
 * Bekerja langsung pada sampel hasil dekompresi, sehingga ruang warna, kedalaman bit, dan Decode tetap persis.
 * Redaksi gambar bawaan MuPDF tidak dipakai: pada gambar yang miring sedikit saja ia menghapus piksel yang masih
 * terlihat, dan foto JPEG ditulisnya tanpa kompresi JPEG sehingga hasil scan membengkak puluhan kali.
 * Mengembalikan null bila format gambarnya tidak bisa diolah.
 */
function keepVisiblePixels(mupdf, pdfDoc, ref, spansFor, { transparency = false } = {}) {
  const number = (key) => (ref.get(key).isNumber() ? ref.get(key).asNumber() : 0);
  const filter = ref.get('Filter');
  const lastFilter = filter.isArray() ? filter.get(filter.length - 1) : filter;
  const coding = lastFilter.isName() ? lastFilter.asName() : '';
  if (coding === 'JPXDecode') return null;

  const stencil = ref.get('ImageMask').isBoolean() && ref.get('ImageMask').asBoolean();
  const space = ref.get('ColorSpace');
  const family = space.isName() ? space.asName() : space.isArray() ? space.get(0).asName() : '';
  const components = stencil ? 1 : family === 'ICCBased' ? space.get(1).get('N').asNumber() : family === 'DeviceN' ? space.get(1).length : COMPONENTS[family] || 0;
  const width = number('Width');
  const height = number('Height');
  const depth = stencil ? 1 : number('BitsPerComponent') || 8;
  const bits = components * depth;
  const stride = Math.ceil((width * bits) / 8);
  const samples = streamBytes(ref);
  const isJpeg = coding === 'DCTDecode';
  if (!bits || !samples || samples.length < stride * height || (isJpeg && samples.length !== stride * height)) return null;

  // Kosong berarti putih, atau tembus pandang pada topeng transparansi.
  const decode = ref.get('Decode');
  const inverted = decode.isArray() && decode.length >= 2 && decode.get(0).asNumber() > decode.get(1).asNumber();
  const whiteIsHigh = stencil || (!transparency && components !== 4 && !['Indexed', 'Separation', 'DeviceN'].includes(family));
  const kept = Buffer.alloc(stride * height, whiteIsHigh !== inverted ? 0xff : 0x00);
  for (const spans of spansFor(width, height)) {
    spans.forEach((span, row) => span && copyBits(samples, kept, row * stride, span[0] * bits, span[1] * bits));
  }

  const copy = pdfDoc.newDictionary();
  ref.forEach((value, key) => {
    if (!STALE_IMAGE_KEYS.has(key)) copy.put(key, value);
  });
  for (const key of ['SMask', 'Mask']) {
    if (!ref.get(key).isStream()) continue;
    const mask = keepVisiblePixels(mupdf, pdfDoc, ref.get(key), spansFor, { transparency: key === 'SMask' });
    if (!mask) return null;
    copy.put(key, mask);
  }
  // Mask berupa larik mencocokkan nilai warna persis, jadi gambarnya tidak boleh dikompres ulang dengan rugi.
  if (!isJpeg || depth !== 8 || ![1, 3, 4].includes(components) || ref.get('Mask').isArray()) return pdfDoc.addStream(kept, copy);
  copy.put('Filter', pdfDoc.newName('DCTDecode'));
  return pdfDoc.addRawStream(encodeJpeg(mupdf, kept, width, height, components), copy);
}

function copyForm(pdfDoc, ref) {
  const copy = pdfDoc.newDictionary();
  ref.forEach((value, key) => {
    if (!['Length', 'Filter', 'DecodeParms'].includes(key)) copy.put(key, value);
  });
  return pdfDoc.addStream(streamBytes(ref) || '', copy);
}

/**
 * Pemberi salinan form milik halaman ini saja, menurut jejak namanya. Form dan gambar yang sama bisa dipakai
 * halaman lain, jadi yang diubah tidak pernah aslinya.
 */
function privateForms(pdfDoc, pageObj) {
  const owned = new Map();
  const ownerAt = (trail) => {
    const key = trail.join('\0');
    if (!owned.has(key)) {
      let owner = pageObj;
      if (trail.length) {
        const siblings = ownerAt(trail.slice(0, -1)).getInheritable('Resources').get('XObject');
        const name = trail[trail.length - 1];
        owner = copyForm(pdfDoc, siblings.get(name));
        siblings.put(name, owner);
      }
      if (!trail.length || owner.get('Resources').isDictionary()) ownResources(pdfDoc, owner, ['XObject', 'Properties', 'Pattern', 'ExtGState']);
      owned.set(key, owner);
    }
    return owned.get(key);
  };
  return ownerAt;
}

/**
 * Buang piksel di luar kotak `crop` dari semua gambar halaman; gambar yang seluruhnya di luar dihapus.
 * `trimmed` menyimpan hasil per gambar dan letaknya, supaya kop surat di 300 halaman tidak menjadi 300 gambar.
 * `recompressed` = ada JPEG yang terpaksa dikompres ulang; `fringe` = lebar pinggiran (pt) yang ikut disimpan;
 * `touched` = jejak form yang gambarnya berubah.
 */
function discardHiddenPixels(mupdf, pdfDoc, pageObj, crop, trimmed, ownerAt) {
  const content = readContent(pageObj);
  const { images, inline } = readDrawing(mupdf, pageObj, content.data);

  let recompressed = false;
  let fringe = EDGE_MARGIN;
  const touched = new Set();
  for (const { trail, ref, matrices } of images) {
    const width = ref.get('Width').asNumber();
    const height = ref.get('Height').asNumber();
    const key = `${ref.asIndirect()}|${crop.join(' ')}|${matrices.map(matrixText).join('|')}`;
    const replace = (replacement) => {
      trimmed.set(key, replacement);
      if (!replacement) return;
      ownerAt(trail.slice(0, -1)).get('Resources', 'XObject').put(trail[trail.length - 1], replacement);
      for (let k = 1; k < trail.length; k++) touched.add(trail.slice(0, k).join('\0'));
      if (String(replacement.get('Subtype')) !== '/Image') return;
      if (String(replacement.get('Filter')) === '/DCTDecode') recompressed = true;
      for (const m of matrices) fringe = Math.max(fringe, EDGE_MARGIN + (PIXEL_MARGIN + 1) * Math.max(Math.hypot(m[0], m[1]) / width, Math.hypot(m[2], m[3]) / height));
    };
    if (trimmed.has(key)) {
      replace(trimmed.get(key));
      continue;
    }
    const spansFor = (columns, rows) => matrices.map((matrix) => visibleSpans(mupdf, matrix, crop, columns, rows));
    const views = spansFor(width, height);
    if (views.some((spans) => spans.every((span) => span && span[0] === 0 && span[1] === width))) replace(null);
    else if (views.every((spans) => spans.every((span) => !span))) replace(emptyForm(pdfDoc));
    else replace(keepVisiblePixels(mupdf, pdfDoc, ref, spansFor));
  }

  const hidden = inline.filter((image) => visibleSpans(mupdf, image.matrix, crop, 100, 100).every((span) => !span));
  if (hidden.length) {
    const pieces = hidden.map((image, k) => content.data.subarray(k ? hidden[k - 1].end : 0, image.start));
    pieces.push(content.data.subarray(hidden[hidden.length - 1].end));
    setContents(pdfDoc, pageObj, [pdfDoc.addStream(Buffer.concat(pieces), {})]);
  }
  return { recompressed, fringe: Math.min(fringe, MAX_FRINGE), touched };
}

// Keterangan unsur struktur dokumen yang mengulang isinya dengan kata-kata (teks pengganti, judul, lafal) atau menyimpan
// sumbernya (AF, mis. rumus sebagai MathML).
const RETOLD_KEYS = ['ActualText', 'Alt', 'E', 'T', 'Phoneme', 'AF'];
// Keterangan blok yang boleh tinggal setelah isinya berubah. Kunci lain, resmi maupun buatan aplikasi, bisa memuat salinannya.
const BLOCK_KEYS = new Set(['MCID', 'Type', 'Subtype', 'Attached', 'BBox', 'Lang', 'PSPKind', 'PSPId']);

/** Hapus keterangan dari satu unsur struktur dokumen; true bila ada yang terhapus. */
function silence(element) {
  const retold = RETOLD_KEYS.filter((key) => !element.get(key).isNull());
  retold.forEach((key) => element.delete(key));
  let found = retold.length > 0;
  const trim = (attributes) => {
    if (!attributes.isDictionary()) return;
    // UserProperties berisi data bebas per objek, mis. harga atau nomor suku cadang pada gambar teknik.
    const isCustom = String(attributes.get('O')) === '/UserProperties';
    for (const key of isCustom ? ['P'] : ['Summary', 'Desc']) {
      if (attributes.get(key).isNull()) continue;
      if (isCustom) attributes.put(key, []);
      else attributes.delete(key);
      found = true;
    }
  };
  const attributes = element.get('A');
  if (attributes.isArray()) attributes.forEach(trim);
  else trim(attributes);
  return found;
}

/** Kamus sebaris yang hanya berisi BLOCK_KEYS, atau null bila memang tidak ada kunci lain. */
function plainProps(props) {
  const bytes = Buffer.from(props, 'latin1');
  const kept = [];
  let found = false;
  for (let i = 2; i < bytes.length - 2; ) {
    if (BYTE_CLASS[bytes[i]] === SPACE) {
      i++;
      continue;
    }
    const start = i;
    i = skipValue(bytes, i);
    const key = bytes.latin1Slice(start + 1, i);
    while (BYTE_CLASS[bytes[i]] === SPACE) i++;
    i = skipValue(bytes, i);
    if (BLOCK_KEYS.has(key)) kept.push(bytes.latin1Slice(start, i));
    else found = true;
  }
  return found ? `<<${kept.join(' ')}>>` : null;
}

function fromNumberTree(node, number, depth = 0) {
  if (!node.isDictionary() || depth > 40) return null;
  const nums = node.get('Nums');
  for (let i = 0; nums.isArray() && i + 1 < nums.length; i += 2) if (nums.get(i).asNumber() === number) return nums.get(i + 1);
  const kids = node.get('Kids');
  for (let i = 0; kids.isArray() && i < kids.length; i++) {
    const found = fromNumberTree(kids.get(i), number, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Teks pengganti untuk pembaca layar bisa memuat kalimat atau keterangan foto yang baru saja dibuang. Hapus dari blok
 * yang isinya berubah dan dari unsur struktur dokumen yang menunjuknya. Mengembalikan true bila ada yang dihapus.
 */
function silenceChangedBlocks(pdfDoc, pageObj, content, before, blocks, ownerAt) {
  const changed = blocks.length === before.length ? blocks.filter((block, k) => block.drawn !== before[k].drawn) : blocks;
  const structure = core.getCatalog(pdfDoc).get('StructTreeRoot');
  const edits = new Map();
  let silenced = false;

  for (const block of changed) {
    const { trail, scope } = block;
    if (block.tag === '/OC') continue; // kamusnya layer, bukan keterangan isi
    let mcid = /\/MCID\s+(\d+)/.exec(block.props)?.[1];
    if (block.named) {
      const shared = scope.resources.get('Properties', block.named);
      if (!shared.isDictionary()) continue;
      if (shared.get('MCID').isNumber()) mcid = shared.get('MCID').asNumber();
      const own = pdfDoc.newDictionary();
      let plain = true;
      shared.forEach((value, key) => {
        if (BLOCK_KEYS.has(key)) own.put(key, value);
        else plain = false;
      });
      if (!plain) {
        ownerAt(scope.trail).get('Resources', 'Properties').put(block.named, own);
        silenced = true;
      }
    } else {
      const text = plainProps(block.props);
      const key = trail.join('\0');
      if (text !== null && !edits.has(key)) edits.set(key, { trail, parts: new Map() });
      if (text !== null) edits.get(key).parts.set(block.start, { start: block.start, end: block.end, text });
    }
    if (mcid === undefined || !structure.isDictionary()) continue;
    const owner = trail.length ? ownerAt(trail) : pageObj;
    const elements = owner.get('StructParents').isNumber() ? fromNumberTree(structure.get('ParentTree'), owner.get('StructParents').asNumber()) : null;
    if (!elements?.isArray()) continue;
    let element = elements.get(Number(mcid));
    // Unsur induknya juga: teks pengganti pada paragraf mewakili semua potongan di dalamnya.
    for (let depth = 0; element.isDictionary() && depth < 60; depth++) {
      silenced = silence(element) || silenced;
      element = element.get('P');
    }
  }

  for (const { trail, parts } of edits.values()) {
    const bytes = trail.length ? streamBytes(ownerAt(trail)) : content.data;
    const pieces = [];
    let pos = 0;
    // Form yang dipanggil dua kali menghasilkan blok yang sama dua kali; kuncinya letak blok itu di dalam isinya.
    for (const { start, end, text } of [...parts.values()].sort((a, b) => a.start - b.start)) {
      pieces.push(bytes.subarray(pos, start), Buffer.from(text, 'latin1'));
      pos = end;
    }
    pieces.push(bytes.subarray(pos));
    const rewritten = Buffer.concat(pieces);
    if (trail.length) ownerAt(trail).writeStream(rewritten);
    else setContents(pdfDoc, pageObj, [pdfDoc.addStream(rewritten, {})]);
    silenced = true;
  }
  return silenced;
}

// Tempat aplikasi pembuat menyimpan salinan isi sebuah form: Acrobat menaruh teks header/footer dan watermark di
// PieceInfo, Illustrator seluruh gambarnya, dan aplikasi ini nama stempelnya.
const PRIVATE_FORM_KEYS = ['PieceInfo', 'LastModified', 'Metadata', 'AF'];

/** Buang data pribadi dari form yang isinya berubah, karena di situ bagian yang dipotong masih bisa terbaca utuh. */
function dropPrivateCopies(before, forms, touched, ownerAt) {
  forms.forEach(({ trail, ref, drawn }, k) => {
    const intact = forms.length === before.length && drawn === before[k].drawn && !touched.has(trail.join('\0'));
    if (intact || PRIVATE_FORM_KEYS.every((key) => ref.get(key).isNull())) return;
    PRIVATE_FORM_KEYS.forEach((key) => ownerAt(trail).delete(key));
  });
}

const emptyPattern = (pdfDoc) =>
  pdfDoc.addStream('', { Type: pdfDoc.newName('Pattern'), PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 1, 1], XStep: 1, YStep: 1, Resources: {} });

/**
 * Jalankan `fn` selagi pola warna halaman dikosongkan. MuPDF melaporkan teks di dalam pola pada letak sel asalnya,
 * biasanya sudut kertas, bukan di tempat pola itu tampak, jadi teks itu tidak boleh ikut dinilai menurut letaknya.
 */
function withoutPatterns(pdfDoc, pageObj, looks, fn) {
  const swapped = looks
    .filter(({ kind }) => kind === 'Pattern')
    .map(({ trail, name }) => {
      const owner = trail.reduce((holder, form) => holder.getInheritable('Resources').get('XObject', form), pageObj);
      const entries = owner.getInheritable('Resources').get('Pattern');
      return { entries, name, pattern: entries.get(name) };
    });
  if (!swapped.length) return fn();
  const blank = emptyPattern(pdfDoc);
  swapped.forEach(({ entries, name }) => entries.put(name, blank));
  try {
    return fn();
  } finally {
    swapped.forEach(({ entries, name, pattern }) => entries.put(name, pattern));
  }
}

/**
 * Kosongkan pola dan topeng transparansi yang tidak lagi dipakai menggambar. Penyaring MuPDF membuang bidangnya tetapi
 * membiarkan perintah yang memilih polanya, sehingga teks atau gambar di dalam pola itu ikut tersimpan.
 */
function blankIdleLooks(pdfDoc, looks, ownerAt) {
  for (const { trail, kind, name, used } of looks) {
    if (used) continue;
    const entries = ownerAt(trail).get('Resources', kind);
    const plain = kind === 'Pattern' ? emptyPattern(pdfDoc) : pdfDoc.newDictionary();
    if (kind !== 'Pattern') entries.get(name).forEach((value, key) => key !== 'SMask' && plain.put(key, value));
    entries.put(name, plain);
  }
}

/** Berapa halaman yang memakai tiap anotasi; halaman hasil duplikasi sering berbagi anotasi yang sama. */
function countAnnotUses(pdfDoc) {
  const uses = new Map();
  core.forEachPageObject(pdfDoc, (pageObj) => {
    const annots = pageObj.get('Annots');
    if (annots.isArray()) annots.forEach((annot) => uses.set(idOf(annot), (uses.get(idOf(annot)) || 0) + 1));
  });
  return uses;
}

/**
 * Hapus komentar, tautan, dan kolom formulir yang seluruhnya di luar `crop`. Objeknya dikosongkan, bukan sekadar
 * dilepas dari halaman: jendela popup, balasan, urutan hitung formulir, atau struktur dokumen masih bisa menunjuknya
 * sehingga isinya ikut tersimpan. Mengembalikan jumlah yang dihapus (`count`), jumlah kotak isian di antaranya
 * (`fields`), dan `crossing` = ada komentar atau kotak isian yang melintasi tepi sehingga dibiarkan utuh.
 */
function discardOutsideAnnots(pdfDoc, pageObj, crop, uses) {
  const annots = pageObj.get('Annots');
  const all = [];
  if (annots.isArray()) annots.forEach((annot) => annot.isDictionary() && all.push(annot));
  const isOutside = (annot) => {
    const r = rectOf(annot, 'Rect');
    // Kotak [0 0 0 0] berarti tidak punya letak, mis. tanda tangan digital yang tidak tampak.
    return Boolean(r) && r.some((v) => v !== 0) && (r[2] <= crop[0] || r[3] <= crop[1] || r[0] >= crop[2] || r[1] >= crop[3]);
  };
  const typeOf = (annot) => String(annot.get('Subtype'));
  const isPopup = (annot) => typeOf(annot) === '/Popup' && annot.get('Parent').isDictionary();
  const isCrossing = (annot) => {
    const r = ['/Link', '/Popup'].includes(typeOf(annot)) ? null : rectOf(annot, 'Rect');
    return Boolean(r) && !isOutside(annot) && r.some((v, k) => (k < 2 ? crop[k] - v : v - crop[k]) > 4);
  };
  const crossing = all.some(isCrossing);
  const gone = new Set(all.filter((annot) => !isPopup(annot) && isOutside(annot)));
  const goneIds = new Set([...gone].map(idOf).filter(Boolean));
  all.filter((annot) => isPopup(annot) && goneIds.has(idOf(annot.get('Parent')))).forEach((annot) => gone.add(annot));
  if (!gone.size) return { count: 0, fields: 0, crossing };

  const kept = pdfDoc.newArray();
  for (const annot of all) {
    if (gone.has(annot)) continue;
    if (goneIds.has(idOf(annot.get('IRT')))) ['IRT', 'RT'].forEach((key) => annot.delete(key));
    kept.push(annot);
  }
  pageObj.put('Annots', kept);

  const form = core.getCatalog(pdfDoc).get('AcroForm');
  const spokenTree = core.getCatalog(pdfDoc).get('StructTreeRoot');
  const unlist = (list, id) => {
    for (let i = list.length - 1; id && list.isArray() && i >= 0; i--) if (idOf(list.get(i)) === id) list.delete(i);
  };
  const erase = (dict) => {
    const keys = [];
    dict.forEach((_, key) => keys.push(key));
    keys.forEach((key) => dict.delete(key));
  };
  const eraseField = (field) => {
    const parent = field.get('Parent');
    if (form.isDictionary()) ['Fields', 'CO'].forEach((key) => unlist(form.get(key), idOf(field)));
    erase(field);
    if (!parent.isDictionary()) return;
    const kids = parent.get('Kids');
    unlist(kids, idOf(field));
    // Kolom atau kelompok yang tidak lagi punya kotak isian di halaman mana pun ikut dihapus bersama nilainya.
    if (kids.isArray() && kids.length === 0) eraseField(parent);
  };
  let count = 0;
  let fields = 0;
  for (const annot of gone) {
    const id = idOf(annot);
    if (typeOf(annot) !== '/Popup') count++;
    if (id) uses.set(id, (uses.get(id) || 1) - 1);
    if (id && uses.get(id) > 0) continue; // masih tampil di halaman lain
    const order = annot.get('StructParent');
    const element = spokenTree.isDictionary() && order.isNumber() ? fromNumberTree(spokenTree.get('ParentTree'), order.asNumber()) : null;
    if (element?.isDictionary()) silence(element);
    if (typeOf(annot) === '/Widget') {
      fields++;
      eraseField(annot);
    } else erase(annot);
  }
  return { count, fields, crossing };
}

/** Semua layer (OCG) dan syarat tampilnya (OCMD) dalam dokumen. */
function findLayers(pdfDoc) {
  const layers = [];
  if (!core.getCatalog(pdfDoc).get('OCProperties').isDictionary()) return layers;
  for (let i = 1; i < pdfDoc.countObjects(); i++) {
    const obj = pdfDoc.newIndirect(i);
    if (obj.isDictionary() && ['/OCG', '/OCMD'].includes(String(obj.get('Type')))) layers.push(obj);
  }
  return layers;
}

/**
 * Jalankan `fn` dengan semua layer tampil, juga yang dimatikan atau yang hanya tercetak: isi yang sedang tidak tampak
 * tetap isi dokumen. MuPDF selalu menampilkan layer tanpa Type, dan dengan cara ini status layernya sendiri tidak berubah.
 */
function withEveryLayer(layers, fn) {
  const types = layers.map((layer) => layer.get('Type'));
  layers.forEach((layer) => layer.delete('Type'));
  try {
    return fn();
  } finally {
    layers.forEach((layer, k) => layer.put('Type', types[k]));
  }
}

/**
 * Form lama boleh meminjam Resources halaman. Penyaring isi MuPDF tidak mengenal itu dan menghilangkan gambar
 * serta hurufnya, jadi form seperti itu diberi Resources yang tertulis jelas sebelum halamannya disaring.
 */
function lendPageResources(pdfDoc, pageObj) {
  const borrowers = [];
  const resources = ownResources(pdfDoc, pageObj);
  resources.get('XObject').forEach((form, name) => {
    if (form.isStream() && String(form.get('Subtype')) === '/Form' && !form.get('Resources').isDictionary()) borrowers.push([name, form]);
  });
  if (!borrowers.length) return;
  const shared = pdfDoc.addObject(resources);
  pageObj.put('Resources', shared);
  for (const [name, form] of borrowers) {
    const copy = copyForm(pdfDoc, form);
    copy.put('Resources', shared);
    shared.get('XObject').put(name, copy);
  }
}

/**
 * Baris-baris huruf pada halaman, relatif terhadap sudut area potong: `box` kotak font (patokan redaksi MuPDF) dan
 * `ink` kotak hurufnya sendiri. Baris tepat di atas tepi potongan punya `box` yang masuk ke area, padahal
 * tintanya tidak terlihat.
 */
function listLines(page) {
  const [left, top] = page.getBounds();
  const read = (options, handlers) => {
    let stext = null;
    try {
      // Tanpa ignore-actualtext, blok ber-ActualText dilaporkan dengan huruf penggantinya pada letak yang dikira-kira.
      stext = page.toStructuredText(`preserve-whitespace,clip=no,ignore-actualtext${options}`);
      stext.walk({
        beginLine: handlers.beginLine,
        onChar(c, origin, _font, _size, quad) {
          const xs = [quad[0], quad[2], quad[4], quad[6]].map((x) => x - left);
          const ys = [quad[1], quad[3], quad[5], quad[7]].map((y) => y - top);
          handlers.onChar(c, `${c}|${num(origin[0])}|${num(origin[1])}`, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
        },
      });
    } finally {
      destroyQuietly(stext);
    }
  };
  const ink = new Map();
  const lines = [];
  read(',accurate-bboxes', { beginLine() {}, onChar: (_, key, box) => ink.set(key, box) });
  read('', {
    beginLine: () => lines.push([]),
    onChar: (c, key, box) => lines[lines.length - 1].push({ box, ink: ink.get(key) || box, blank: !c.trim() }),
  });
  return lines;
}

/**
 * Bidang di luar [0,0,w,h] sebagai kotak-kotak redaksi, dengan celah di tempat huruf yang harus dipertahankan.
 * MuPDF menghapus huruf yang tersentuh redaksi sedikit saja; tanpa celah, huruf yang terpotong tepi ikut hilang.
 */
function outsideRects(w, h, keep) {
  const rects = [];
  const bands = (from, to, boxesAt, emit) => {
    const cuts = [...new Set([from, to, ...boxesAt.flatMap((b) => [b.lo, b.hi])])].filter((v) => v >= from && v <= to).sort((a, b) => a - b);
    for (let k = 0; k + 1 < cuts.length; k++) {
      const inBand = boxesAt.filter((b) => b.lo < cuts[k + 1] && b.hi > cuts[k]);
      emit(cuts[k], cuts[k + 1], inBand.map((b) => b.reach));
    }
  };
  bands(-FAR, FAR, keep.filter((b) => b[1] < 0).map((b) => ({ lo: b[0], hi: b[2], reach: b[1] })), (a, b, reach) => rects.push([a, -FAR, b, Math.min(0, ...reach)]));
  bands(-FAR, FAR, keep.filter((b) => b[3] > h).map((b) => ({ lo: b[0], hi: b[2], reach: b[3] })), (a, b, reach) => rects.push([a, Math.max(h, ...reach), b, FAR]));
  bands(0, h, keep.filter((b) => b[0] < 0).map((b) => ({ lo: b[1], hi: b[3], reach: b[0] })), (a, b, reach) => rects.push([-FAR, a, Math.min(0, ...reach), b]));
  bands(0, h, keep.filter((b) => b[2] > w).map((b) => ({ lo: b[1], hi: b[3], reach: b[2] })), (a, b, reach) => rects.push([Math.max(w, ...reach), a, FAR, b]));
  return rects;
}

/**
 * Buang isi di luar area potong untuk selamanya. Dipanggil setelah CropBox baru terpasang, sehingga area
 * potong berada di [0, 0, w, h] ruang tampilan. Mengembalikan true bila masih ada yang tersisa di luar.
 * `job` dipakai bersama semua halaman: { trimmed, annotUses, layers }.
 */
function discardOutside(mupdf, pdfDoc, pageIndex, notes, job) {
  const pageObj = pdfDoc.findPage(pageIndex).resolve();
  const crop = rectOf(pageObj, 'CropBox');
  const withPage = (fn) => {
    const page = pdfDoc.loadPage(pageIndex);
    try {
      return fn(page, page.getBounds());
    } finally {
      destroyQuietly(page);
    }
  };
  // Redaksi MuPDF menghapus tautan yang tersentuh sedikit saja, jadi anotasi disingkirkan dulu dan dipilah sendiri.
  const annots = pageObj.get('Annots');
  const savedAnnots = annots && !annots.isNull() ? annots : null;
  if (savedAnnots) pageObj.delete('Annots');

  const redact = (rects, lineArtMethod, textMethod) =>
    withPage((page, [left, top]) => {
      const annot = page.createAnnotation('Redact');
      annot.setQuadPoints(rects.map(([x0, y0, x1, y1]) => [x0 + left, y0 + top, x1 + left, y0 + top, x0 + left, y1 + top, x1 + left, y1 + top]));
      annot.update();
      page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE, lineArtMethod, textMethod);
    });
  const renderOnce = () => snapshot(mupdf, pdfDoc, pageIndex);
  const everyLayer = (fn) => withEveryLayer(job.layers, fn);
  const render = () => (job.layers.length ? [renderOnce(), everyLayer(renderOnce)] : [renderOnce()]);
  const readLines = (looks = []) => everyLayer(() => withoutPatterns(pdfDoc, pageObj, looks, () => withPage(listLines)));
  const { w, h } = withPage((_, b) => ({ w: b[2] - b[0], h: b[3] - b[1] }));
  const isVisible = ({ ink, blank }) => !blank && ink[2] > 0.3 && ink[3] > 0.3 && ink[0] < w - 0.3 && ink[1] < h - 0.3;
  const hiddenLetters = (chars) => chars.filter((ch) => !ch.blank && !isVisible(ch)).length;

  const before = render();
  lendPageResources(pdfDoc, pageObj);
  const drawnBefore = readDrawing(mupdf, pageObj, readContent(pageObj).data);
  const lines = readLines(drawnBefore.looks);
  // Huruf di tengah baris tidak dihapus walau tertutup tepi: MuPDF salah menggeser kata sesudahnya. Jadi dalam satu
  // baris hanya bagian sebelum huruf terlihat pertama dan sesudah huruf terlihat terakhir yang dibuang.
  const kept = lines.flatMap((line) => {
    const first = line.findIndex(isVisible);
    return first < 0 ? [] : line.slice(first, line.findLastIndex(isVisible) + 1);
  });
  // Dua kali jalan: MuPDF berhenti pada bidang pertama yang tersentuh garis. Garis di bawah area yang juga menjorok ke
  // kirinya tertahan di bidang kiri yang hanya menutupinya sebagian, lalu tidak pernah dicocokkan dengan bidang bawah.
  for (const sides of [[[-FAR, -FAR, FAR, 0], [-FAR, h, FAR, FAR]], [[-FAR, -FAR, 0, FAR], [w, -FAR, FAR, FAR]]]) {
    redact(sides, mupdf.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, mupdf.PDFPage.REDACT_TEXT_NONE);
  }
  if (lines.length) redact(outsideRects(w, h, kept.map((ch) => ch.box)), mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
  const ownerAt = privateForms(pdfDoc, pageObj);
  const { recompressed, fringe, touched } = discardHiddenPixels(mupdf, pdfDoc, pageObj, crop, job.trimmed, ownerAt);
  if (recompressed) {
    notes.page('jpeg-ulang', pageIndex, (where) => `Gambar JPEG yang terbelah tepi potongan di ${where} dikompres ulang (kualitas ${JPEG_QUALITY}), jadi mutunya turun sedikit.`);
  }
  let looks = [];
  if (drawnBefore.forms.length || drawnBefore.looks.length || drawnBefore.blocks.length) {
    const content = readContent(pageObj);
    const drawnAfter = readDrawing(mupdf, pageObj, content.data);
    looks = drawnAfter.looks;
    blankIdleLooks(pdfDoc, looks, ownerAt);
    dropPrivateCopies(drawnBefore.forms, drawnAfter.forms, touched, ownerAt);
    if (silenceChangedBlocks(pdfDoc, pageObj, content, drawnBefore.blocks, drawnAfter.blocks, ownerAt)) {
      notes.page('teks-pengganti', pageIndex, (where) => `Teks alternatif, judul, atau metadata milik bagian yang terpotong di ${where} ikut dihapus.`);
    }
  }

  // Hasilnya diperiksa sendiri: yang terlihat tidak boleh berubah, dan teks di luar area harus benar-benar hilang.
  if (render().some((view, k) => changedPixels(before[k], view) > MAX_CHANGED_PIXELS)) {
    throw new StampError(`Halaman ${pageIndex + 1} tidak bisa dipotong permanen tanpa merusak bagian yang terlihat, jadi file tidak disimpan. Pakai pemotongan biasa.`, 'CROP_CHANGED');
  }
  const linesAfter = lines.length || looks.length ? readLines(looks).flat() : [];
  if (hiddenLetters(linesAfter) > hiddenLetters(kept)) {
    throw new StampError(`Teks di luar area potong tidak bisa dihapus seluruhnya di halaman ${pageIndex + 1}, jadi file tidak disimpan. Pakai pemotongan biasa, atau alat sensor permanen.`, 'CROP_INCOMPLETE');
  }
  // MuPDF selalu memotong hasil render pada CropBox, jadi kotaknya dibuka sebentar untuk melihat sisa di luarnya.
  pageObj.put('CropBox', rectOf(pageObj, 'MediaBox') || crop);
  let leftover = everyLayer(() => withPage((page, b) => {
    const scale = Math.min(1, 1800 / Math.max(b[2] - b[0], b[3] - b[1]));
    const area = mupdf.Rect.transform(crop, page.getTransform()).map((v) => v * scale);
    const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, true, false);
    try {
      const pixels = pixmap.getPixels();
      const stride = pixmap.getStride();
      const width = pixmap.getWidth();
      const height = pixmap.getHeight();
      // Area potong sendiri dan huruf yang sengaja dipertahankan tidak dihitung sebagai sisa.
      const expected = new Uint8Array(width * height);
      const expect = ([x0, y0, x1, y1], slack) => {
        const [from, to] = [x0 - pixmap.getX() - slack, x1 - pixmap.getX() + slack].map((x) => clamp(Math.round(x), 0, width));
        for (let y = Math.max(0, Math.round(y0 - pixmap.getY() - slack)); y < Math.min(height, y1 - pixmap.getY() + slack); y++) expected.fill(1, y * width + from, y * width + to);
      };
      expect(area, Math.max(4, fringe * scale + 1));
      for (const { box } of kept) expect([area[0] + box[0] * scale, area[1] + box[1] * scale, area[0] + box[2] * scale, area[1] + box[3] * scale], 2);
      let colored = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * stride + x * 4;
          if (!expected[y * width + x] && pixels[i + 3] - Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) > 24) colored++;
        }
      }
      return colored > 4;
    } finally {
      destroyQuietly(pixmap);
    }
  }));
  pageObj.put('CropBox', crop);
  if (leftover) {
    notes.page('sisa-luar', pageIndex, (where) => `Garis, bidang warna, atau gambar yang melintasi tepi potongan tidak bisa dipenggal seluruhnya, jadi sambungannya di luar area masih tersimpan di file pada ${where} walau tidak tampak.`);
  }

  if (looks.some(({ kind, used }) => used && kind === 'Pattern') && readLines().flat().length > linesAfter.length) {
    leftover = true;
    notes.page('pola-teks', pageIndex, (where) => `Motif latar (pola) berisi teks yang masih tampak di ${where} dibiarkan utuh, termasuk bagian motif yang mungkin tidak tampak.`);
  }
  if (hiddenLetters(kept) > 0) {
    leftover = true;
    notes.page('baris-tepi', pageIndex, (where) => `Tepi potongan membelah baris teks di ${where}, jadi baris itu masih tersimpan utuh di file walau hanya ujung hurufnya yang tampak. Geser tepinya bila teks itu harus hilang.`);
  }

  if (savedAnnots) {
    pageObj.put('Annots', savedAnnots);
    job.annotUses = job.annotUses || countAnnotUses(pdfDoc);
    const { count, fields, crossing } = discardOutsideAnnots(pdfDoc, pageObj, crop, job.annotUses);
    if (crossing) {
      leftover = true;
      notes.page('anotasi-tepi', pageIndex, (where) => `Komentar atau kolom formulir yang melintasi tepi potongan di ${where} dibiarkan utuh, termasuk bagian yang tidak tampak.`);
    }
    if (count) notes.page('anotasi-luar', pageIndex, (where) => `Komentar, kolom formulir, atau tautan di luar area potong ikut dihapus di ${where}.`);
    const form = core.getCatalog(pdfDoc).get('AcroForm');
    if (fields && form.isDictionary() && !form.get('XFA').isNull()) {
      form.delete('XFA');
      notes.add('Data formulir XFA ikut dihapus karena menyimpan salinan semua isian. Formulirnya tetap bisa diisi sebagai formulir PDF biasa.');
    }
  }

  // Salinan isi halaman lain yang bisa membocorkan bagian yang dibuang.
  if (!pageObj.get('AF').isNull()) {
    notes.page('berkas-halaman', pageIndex, (where) => `Berkas sumber yang ditempelkan pada ${where} ikut dihapus karena bisa memuat isi sebelum dipotong.`);
  }
  ['Thumb', 'PieceInfo', 'Metadata', 'AF'].forEach((key) => pageObj.delete(key));
  pageObj.put('MediaBox', crop);
  for (const key of ['TrimBox', 'BleedBox', 'ArtBox']) {
    const box = rectOf(pageObj, key);
    if (!box) continue;
    const clipped = intersectRect(box, crop);
    if (clipped[2] - clipped[0] > 1 && clipped[3] - clipped[1] > 1) pageObj.put(key, clipped);
    else pageObj.delete(key);
  }
  return leftover;
}

/** Salinan teks di tingkat dokumen: yang tidak tampak dibuang, yang memang dipakai pengguna hanya diingatkan. */
function reviewDocumentCopies(pdfDoc, notes) {
  const root = core.getCatalog(pdfDoc);
  if (!root.get('PieceInfo', 'SearchIndex').isNull()) {
    root.get('PieceInfo').delete('SearchIndex');
    notes.add('Indeks pencarian yang tertanam di dokumen ikut dihapus karena memuat teks halaman sebelum dipotong.');
  }
  const kept = [root.get('Outlines', 'First').isDictionary() && 'daftar isi (bookmark)', root.get('Names', 'EmbeddedFiles').isDictionary() && 'lampiran'].filter(Boolean).join(' dan ');
  if (kept) notes.add(`${kept[0].toUpperCase()}${kept.slice(1)} dokumen dibiarkan utuh. Periksa sendiri bila bisa menyebut bagian yang dipotong.`);
}

// ============================================================================
// 16. KODE QR
// ============================================================================
const QR_TEXT_SIZE = 8;
const QR_MIN_TEXT_SIZE = 5.5;
const SCAN_SCALE = 200 / 72; // seperti pemindai kantor biasa
const READ_BACK_PAGES = 40;

/** Bagian halaman sebagai piksel RGBA. `hull` dalam titik dari kiri bawah halaman seperti yang terlihat. */
function regionPixels(mupdf, pdfDoc, pageIndex, hull, scale) {
  let page = null;
  let pixmap = null;
  let device = null;
  try {
    page = pdfDoc.loadPage(pageIndex);
    const [x0, y0, x1, y1] = page.getBounds();
    const left = Math.floor(clamp(hull[0], 0, x1 - x0) * scale);
    const top = Math.floor(clamp(y1 - y0 - hull[3], 0, y1 - y0) * scale);
    const box = [left, top, Math.max(left + 1, Math.ceil(clamp(hull[2], 0, x1 - x0) * scale)), Math.max(top + 1, Math.ceil(clamp(y1 - y0 - hull[1], 0, y1 - y0) * scale))];
    pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, true);
    pixmap.clear(255);
    device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
    core.drawPage(mupdf, page, device, mupdf.Matrix.concat(mupdf.Matrix.translate(-x0, -y0), mupdf.Matrix.scale(scale, scale)));
    device.close();
    return { data: pixmap.getPixels().slice(), width: pixmap.getWidth(), height: pixmap.getHeight() };
  } finally {
    destroyQuietly(device, pixmap, page);
  }
}

/** Ada tulisan atau gambar gelap di bidang itu, yang akan tertutup kotak putih kode QR. */
function hasInk(mupdf, pdfDoc, pageIndex, hull) {
  const { data } = regionPixels(mupdf, pdfDoc, pageIndex, hull, 1.5);
  let dark = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11 < 150) dark++;
  return dark > (data.length / 4) * 0.003;
}

/** Kode, kotak putihnya, dan tulisan di bawahnya sebagai satu bahan. Tulisan yang panjang mengecil dulu, baru kotaknya melebar. */
function qrArt(job, scope, code, size, caption) {
  const styleOf = (fontSize) => ({ family: 'Arial', bold: false, italic: false, size: fontSize });
  let fontSize = QR_TEXT_SIZE;
  let line = caption ? job.forge.layout(caption, styleOf(fontSize)) : null;
  if (line?.width > size - 6) {
    fontSize = Math.max(QR_MIN_TEXT_SIZE, Math.floor(((fontSize * (size - 6)) / line.width) * 20) / 20);
    line = job.forge.layout(caption, styleOf(fontSize));
  }
  const band = line ? fontSize * 1.5 : 0;
  const width = Math.max(size, line ? line.width + 6 : 0);
  const height = size + band;
  const ops = [`q 1 g 0 0 ${num(width)} ${num(height)} re f Q`, qrCodes.drawCode(code, { x: (width - size) / 2, y: band, size })];
  if (line) ops.push(line.draw({ x: (width - line.width) / 2, y: fontSize * 0.5, color: '#000000' }));
  return job.textArt(job.forge.addForm(scope, [0, 0, width, height], ops.join('\n')), width, height);
}

/** Di dalam alamat, isi penggantinya ditulis sebagai bagian alamat: spasi atau & di nama file tidak boleh memutus alamatnya. */
function fillCodeText(template, expand) {
  if (!/^https?:\/\//i.test(template)) return expand(template).trim();
  return template.replace(/\{[^{}]+\}/g, (token) => {
    const value = expand(token);
    return value === token ? token : encodeURIComponent(value);
  });
}

const encodeQr = async (text, level) => {
  try {
    return await qrCodes.makeCode(text, { level });
  } catch (err) {
    throw err instanceof qrCodes.CodeError ? new StampError(err.message, err.code) : err;
  }
};

/**
 * Pasang kode QR sebagai bentuk vektor hitam di atas kotak putih. Suffix nama otomatis: "_qr".
 *
 * { text, caption, level: 'L'|'M'|'Q'|'H', sizeMm (kosong = otomatis, termasuk tepi putih), position, margin, offsetX, offsetY,
 *   units, pageRange, replaceExisting }. `text` dan `caption` menerima kode {n}, {total}, {tanggal}, {nama_file}, {judul}, {bates}.
 * Sesudah disimpan kodenya dibaca lagi dari file hasil; halaman yang kodenya tidak terbaca disebut di peringatan.
 */
async function applyQrCode(payload = {}, onProgress = null) {
  const request = payload || {};
  const placed = new Map(); // halaman → { text, hull, isCut }
  const result = await runOnDocument(request, { suffix: '_qr', fallback: 'Gagal memasang kode QR.' }, async (doc) => {
    const { mupdf, pdfDoc, notes, pageCount, previewOnly } = doc;
    const template = String(request.text ?? '').replace(/\r\n?/g, '\n').trim();
    if (!template && !previewOnly) throw new StampError('Isi kode QR masih kosong. Tulis alamat, teks, atau nomor dokumennya.', 'EMPTY_TEXT');
    const position = ANCHOR_ALIASES[request.position] || request.position || 'bottom-right';
    if (!ANCHORS[position]) throw new StampError(`Posisi kode QR "${request.position}" tidak dikenal.`, 'BAD_VALUE');
    const units = request.units || 'mm';
    const place = { position, radians: 0, scale: null, margin: distance(request.margin, units, toPoints(10, 'mm'), 'Jarak dari tepi'), offsetX: toPoints(request.offsetX, units, 0), offsetY: toPoints(request.offsetY, units, 0) };
    const pages = template ? pagesFromRange(request.pageRange, pageCount) : [];
    const shown = Number(request.previewPageIndex ?? pages[0]);
    const drawn = previewOnly ? pages.filter((i) => i === shown) : pages;

    const expand = createTokens(doc, request);
    const bates = batesCounter(request.bates);
    const numbering = createNumbering({ start: 1, countFrom: 'document' }, pages, pageCount, notes);
    const valuesOf = (i) => ({ n: numbering.at(i), total: numbering.total, bates: () => bates(numbering.orderOf(i)) });
    const texts = new Map(pages.map((i) => [i, fillCodeText(template, (token) => expand(token, valuesOf(i)))]));
    const codes = new Map();
    // Ukuran otomatis mengikuti isi terpanjang, supaya kodenya sama besar di semua halaman dan sama dengan pratinjaunya.
    const longest = [...texts.values()].reduce((a, b) => (Buffer.byteLength(b) > Buffer.byteLength(a) ? b : a), '');
    for (const text of new Set(template ? [longest, ...drawn.map((i) => texts.get(i))] : [])) {
      codes.set(text, await encodeQr(text, request.level || 'M'));
      await breathe();
    }
    const most = (key) => Math.max(0, ...[...codes.values()].map((code) => code[key]));
    const isAuto = request.sizeMm === undefined || request.sizeMm === null || request.sizeMm === '';
    const sizeMm = isAuto ? most('goodMm') : bounded(request.sizeMm, most('goodMm'), 5, 500, 'Ukuran kode QR', notes);
    if (codes.size && sizeMm < most('minMm')) {
      notes.add(`Ukuran ${sizeMm.toLocaleString('id-ID')} mm terlalu kecil untuk isi sepanjang ini, jadi kodenya sulit dipindai setelah dicetak. Pakai paling kecil ${most('minMm')} mm, atau pendekkan isinya.`);
    }

    const id = newStampId();
    const caption = firstLine(String(request.caption ?? '').trim());
    const inspected = new Set(sample(drawn, 60));
    const arts = new Map();
    const job = createStampJob(doc);
    try {
      const part = {
        pages: drawn, // halaman di luar pilihan tampil apa adanya di pratinjau
        place: (i) => {
          const { width, height } = job.frameOf(i);
          const text = texts.get(i);
          const below = caption ? expand(caption, valuesOf(i)).trim() : '';
          const key = `${text}\n\n${below}`;
          if (!arts.has(key)) arts.set(key, qrArt(job, id, codes.get(text), toPoints(sizeMm, 'mm'), below));
          const art = arts.get(key);
          const { matrices, hull, outside, overflow } = arrangeArt(art, place, width, height, notes);
          if (outside) notes.page(`luar-${id}`, i, (where) => `Kode QR jatuh di luar ${where}. Kurangi geserannya.`);
          if (overflow) notes.page(`potong-${id}`, i, (where) => `Kode QR melewati tepi ${where}, jadi sebagiannya terpotong. Kecilkan ukurannya atau kurangi geserannya.`);
          // Kode lama yang akan diganti tidak dihitung sebagai isi halaman yang tertutup.
          if (request.replaceExisting) removeFromPage(pdfDoc, pdfDoc.findPage(i).resolve(), (s) => s.kind === 'qrCode', new Map());
          if (!outside && inspected.has(i) && hasInk(mupdf, pdfDoc, i, hull)) {
            notes.page(`menutupi-${id}`, i, (where) => `Kotak putih kode QR menutupi isi yang sudah ada di ${where}. Geser letaknya bila isi itu masih perlu terbaca.`);
          }
          placed.set(i, { text, hull, isCut: outside || overflow });
          job.put(i, {
            kind: 'qrCode',
            id,
            label: firstLine(template),
            artifact: '/Type/Pagination',
            under: false,
            visibility: 'both',
            hull,
            key: `${num(width)}x${num(height)}|${art.key}`,
            build: () => job.wrap({ width, height, draws: matrices.map((matrix) => ({ art, matrix })) }),
          });
        },
      };
      const done = await job.run([part], {
        pageCount,
        previewOnly,
        previewPageIndex: request.previewPageIndex,
        replaceExisting: Boolean(request.replaceExisting),
        onPage: progressReporter(onProgress, 'Memasang kode QR di'),
      });
      return {
        result: { pageCount, pagesModified: done.pages.length, qr: { sizeMm, minMm: most('minMm'), goodMm: most('goodMm') } },
        previewPageIndex: done.previewPageIndex,
      };
    } finally {
      job.destroy();
    }
  });
  if (!result.ok || request.previewOnly) return result;
  const { checked, unreadable, warning } = await readBackCodes(result.outputPath, request.password || '', placed, onProgress);
  Object.assign(result.qr, { checked, unreadable });
  if (warning) result.warnings = [warning, ...(result.warnings || [])];
  return result;
}

/** Baca kodenya dari file yang baru ditulis, digambar seperti hasil pindai biasa. Dokumen panjang diperiksa contohnya. */
async function readBackCodes(filePath, password, placed, onProgress) {
  const pages = sample([...placed.keys()], READ_BACK_PAGES);
  const unreadable = [];
  let checked = 0;
  let pdfDoc = null;
  // `saved`: filenya sudah tertulis, jadi tombol Batal disembunyikan. Membatalkan di sini akan tampak seperti tidak ada yang disimpan.
  const report = (message) => onProgress?.({ current: checked, total: pages.length, message, saved: true });
  try {
    report('Memeriksa hasilnya…');
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    for (const pageIndex of pages) {
      const { text, hull } = placed.get(pageIndex);
      const scale = Math.min(SCAN_SCALE, 3000 / Math.max(hull[2] - hull[0], hull[3] - hull[1]));
      const found = await qrCodes.readCodes(regionPixels(mupdf, pdfDoc, pageIndex, hull, scale));
      if (!found.some((code) => code.text === text)) unreadable.push(pageIndex);
      checked++;
      report(`Membaca ulang kode QR di halaman ${pageIndex + 1}…`);
      await breathe();
    }
  } catch (err) {
    core.reportError('pdf-stamp-engine, membaca ulang kode QR', err);
    return { checked, unreadable, warning: 'File sudah tersimpan, tetapi kode QR-nya tidak bisa diperiksa ulang. Coba pindai dengan ponsel sebelum dokumennya dibagikan.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
  if (!unreadable.length) return { checked, unreadable };
  // Yang terpotong tepi halaman sudah punya peringatan dan sarannya sendiri, dan sarannya justru mengecilkan.
  const advice = unreadable.every((i) => placed.get(i).isCut) ? '' : ' Perbesar ukurannya, atau pindahkan ke tempat yang kosong, lalu simpan lagi.';
  return { checked, unreadable, warning: `Kode QR di ${describePages(unreadable)} tidak terbaca setelah disimpan.${advice}` };
}

// ============================================================================
// 17. MENGHAPUS & MENDAFTAR STEMPEL
// ============================================================================
function readKinds(kinds) {
  const list = Array.isArray(kinds) ? kinds : kinds ? [kinds] : DEFAULT_REMOVABLE_KINDS;
  const unknown = list.find((kind) => !KIND_NAMES[kind]);
  if (unknown) throw new StampError(`Jenis stempel "${unknown}" tidak dikenal.`, 'BAD_VALUE');
  return new Set(list.length ? list : DEFAULT_REMOVABLE_KINDS);
}

/** Stempel versi lama tidak menyimpan id sendiri, jadi dibedakan per jenis agar tetap bisa dipilih lewat `ids`. */
const idOfStamp = (section) => section.id || `lama-${section.kind}`;

/**
 * Cabut stempel yang dipasang aplikasi ini, termasuk yang dibuat versi lama. Suffix: "_tanpa_stempel".
 * `kinds` kosong = semua jenis kecuali tanda tangan; `ids` (dari listStamps) membatasi ke pemasangan tertentu.
 */
async function removeStamps(payload = {}, onProgress = null) {
  const request = payload || {};
  return runOnDocument(request, { suffix: '_tanpa_stempel', fallback: 'Gagal menghapus stempel.' }, async ({ pdfDoc, pageCount, notes, previewOnly }) => {
    const ids = new Set(request.ids || []);
    const kinds = readKinds(request.kinds ?? (ids.size ? Object.keys(KIND_NAMES) : null));
    const targets = pagesFromRange(request.pageRange, pageCount);
    const asked = previewOnly && request.previewPageIndex !== undefined && request.previewPageIndex !== null;
    const shown = asked ? clamp(Math.trunc(finiteOr(request.previewPageIndex, 0)), 0, pageCount - 1) : null;
    const work = asked ? targets.filter((i) => i === shown) : targets;
    const removedByKind = {};
    const touched = [];
    const known = new Map();
    const report = progressReporter(onProgress, 'Memeriksa');
    for (let k = 0; k < work.length; k++) {
      const pageObj = pdfDoc.findPage(work[k]).resolve();
      const removed = removeFromPage(pdfDoc, pageObj, (s) => kinds.has(s.kind) && (!ids.size || ids.has(idOfStamp(s))), known);
      removed.forEach((s) => (removedByKind[s.kind] = (removedByKind[s.kind] || 0) + 1));
      if (removed.length) touched.push(work[k]);
      report(k + 1, work.length, work[k]);
      await breathe();
    }
    const removedCount = Object.values(removedByKind).reduce((a, b) => a + b, 0);
    if (!removedCount) {
      const names = [...kinds].map((kind) => KIND_NAMES[kind]).join(', ');
      const message = `Tidak ada ${names} dari aplikasi ini di halaman yang dipilih. Stempel buatan aplikasi lain tidak bisa dicabut dengan cara ini.`;
      if (!previewOnly) throw new StampError(message, 'NOTHING_TO_REMOVE');
      notes.add(message);
    }
    dropUnusedLayers(pdfDoc);
    return {
      result: { pageCount, removedCount, removedByKind, pagesModified: touched.length },
      previewPageIndex: shown ?? touched[0] ?? targets[0],
      previewOnSave: true,
    };
  });
}

/** Daftar stempel buatan aplikasi ini di dalam file, dikelompokkan per pemasangan. Tidak mengubah file. */
async function listStamps(payload = {}) {
  const request = payload || {};
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, request.filePath, request.password || '', { fromDisk: true });
    const pageCount = pdfDoc.countPages();
    const found = new Map();
    const known = new Map();
    for (let i = 0; i < pageCount; i++) {
      const pageObj = pdfDoc.findPage(i).resolve();
      const content = readContent(pageObj);
      for (const section of analyzePage(pageObj, content).sections.filter(stillDraws(pageObj, content, known))) {
        const key = idOfStamp(section);
        if (!found.has(key)) found.set(key, { id: key, kind: section.kind, legacy: section.legacy, label: '', created: null, pages: [] });
        const stamp = found.get(key);
        // Catatannya bisa sudah dibuang di satu halaman (sensor, potong permanen) tetapi masih ada di halaman lain.
        if (!stamp.label) Object.assign(stamp, readStampNote(pageObj, content, section));
        if (stamp.pages[stamp.pages.length - 1] !== i) stamp.pages.push(i);
      }
      await breathe();
    }
    core.confirmRead(pdfDoc);
    const stamps = [...found.values()].map((s) => ({ ...s, pageCount: s.pages.length }));
    const counts = {};
    stamps.forEach((s) => (counts[s.kind] = (counts[s.kind] || 0) + 1));
    return { ok: true, pageCount, stamps, counts };
  } catch (err) {
    return fail(err, 'Gagal membaca daftar stempel.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

/** Nama dan waktu pemasangan dari catatan privat di form stempel. */
function readStampNote(pageObj, content, section) {
  try {
    const forms = pageObj.getInheritable('Resources').get('XObject');
    const app = [...analyzeContent(content.data.subarray(section.start, section.end)).names]
      .map((name) => forms.get(name, 'PieceInfo', 'PDFStudioPro'))
      .find((note) => note?.isDictionary());
    if (!app) return { label: '', created: null };
    return {
      label: app.get('Private', 'Label').asString(),
      created: core.parsePdfDate(app.get('LastModified').asString())?.toISOString() ?? null,
    };
  } catch {
    return { label: '', created: null };
  }
}

module.exports = {
  scanOperators,
  applyWatermarkAndPageNumbers,
  applyHeaderFooter,
  applyBatesNumbering,
  signPdf,
  applyQrCode,
  cropPdfPages,
  detectContentMargins,
  removeStamps,
  listStamps,
  toPoints,
};
