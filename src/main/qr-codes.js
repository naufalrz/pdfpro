// ============================================================================
// KODE QR — membaca kode dari gambar, membuat kode baru, dan menjelaskan isinya.
//
// Pustakanya (zxing-wasm) berjalan di proses mesin, bukan di jendela. Bawaannya mengambil file WebAssembly dari internet;
// di sini isinya selalu dibaca dari dalam aplikasi dan diserahkan langsung, jadi jaringan tidak pernah dipakai.
// Pembaca dan pembuatnya dua file terpisah, dan yang dimuat hanya yang diperlukan.
// ============================================================================
const fs = require('node:fs');
const { domainToUnicode } = require('node:url');

/** Isi filenya diserahkan sebagai `wasmBinary`: pustaka lalu tidak punya alasan mencari filenya sendiri. */
function supply(library, wasmFile) {
  const bytes = fs.readFileSync(wasmFile);
  library.prepareZXingModule({ overrides: { wasmBinary: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) } });
  return library;
}

let reader = null;
let writer = null;
const getReader = () => (reader ||= supply(require('zxing-wasm/reader'), require.resolve('zxing-wasm/reader/zxing_reader.wasm')));
const getWriter = () => (writer ||= supply(require('zxing-wasm/writer'), require.resolve('zxing-wasm/writer/zxing_writer.wasm')));

// ============================================================================
// 1. MEMBACA
// ============================================================================
/** Jenis yang tidak pernah ditemukan di halaman teks, tabel, atau arsiran biasa. Jenis batang lain terlalu mudah salah kira. */
const FORMAT_NAMES = {
  QRCode: 'Kode QR',
  DataMatrix: 'Data Matrix',
  Aztec: 'Kode Aztec',
  PDF417: 'Kode PDF417',
  Code128: 'Kode batang',
  EAN13: 'Kode batang produk',
};

/** GS1 dan ISO 15434 memisahkan isinya dengan karakter kendali; bentuk ini menuliskannya dengan kurung, seperti di label. */
const STRUCTURED = new Set(['GS1', 'ISO15434']);

/**
 * Semua kode di sebuah gambar RGBA.
 * @returns {Promise<Array<{ text, format, box:{x,y,w,h}, part:{index,size,id}|null }>>} `box` dalam piksel gambar
 */
async function readCodes({ data, width, height }) {
  const { readBarcodes } = getReader();
  const image = { data: data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), width, height };
  const options = { formats: Object.keys(FORMAT_NAMES), textMode: 'Plain' };
  const found = (await readBarcodes(image, options)).filter((r) => r.isValid && r.text);
  const items = found.map((r) => ({ text: r.text, format: r.format, structured: STRUCTURED.has(r.contentType), box: boxOf(r.position), part: r.sequenceSize > 1 ? { index: r.sequenceIndex, size: r.sequenceSize, id: r.sequenceId } : null }));
  if (items.some((item) => item.structured)) {
    const labelled = (await readBarcodes(image, { ...options, textMode: 'HRI' })).filter((r) => r.isValid).map((r) => ({ text: r.text, format: r.format, box: boxOf(r.position) }));
    for (const item of items) if (item.structured) item.text = labelled.find((other) => samePlace(other, item))?.text || item.text;
  }
  return items;
}

function boxOf(position) {
  const corners = [position.topLeft, position.topRight, position.bottomRight, position.bottomLeft];
  const [xs, ys] = [corners.map((p) => p.x), corners.map((p) => p.y)];
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** Kode yang sama ditemukan lagi: jenisnya sama dan titik tengahnya berimpit. */
function samePlace(a, b) {
  const near = (from, size) => Math.abs(a.box[from] + a.box[size] / 2 - b.box[from] - b.box[size] / 2) < Math.max(a.box.w, a.box.h, b.box.w, b.box.h) / 2;
  return a.format === b.format && near('x', 'w') && near('y', 'h');
}

/** Untuk proses utama: { data, width, height } → { ok, items }. Isi kode tidak pernah ikut tercatat di log. */
async function decodeCodes(image) {
  try {
    return { ok: true, items: await readCodes(image) };
  } catch (err) {
    const core = require('./pdf-core');
    if (!core.isOutOfMemory(err)) core.reportError('qr-codes, membaca', err);
    return core.failure(err, 'Kode QR di halaman ini gagal dibaca.');
  }
}

// ============================================================================
// 2. MENJELASKAN ISINYA
// ============================================================================
const KINDS = [
  [/^WIFI:/i, 'Jaringan Wi-Fi'],
  [/^(BEGIN:VCARD|MECARD:|BIZCARD:)/i, 'Kartu nama'],
  [/^BEGIN:V(CALENDAR|EVENT)/i, 'Acara kalender'],
  [/^(mailto:|MATMSG:)/i, 'Alamat email'],
  [/^(tel|sms|smsto):/i, 'Nomor telepon'],
  [/^geo:/i, 'Lokasi'],
  [/^000201.*5802[A-Z]{2}/s, 'Kode pembayaran (QRIS)'],
];

const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u; // U+2800: huruf Braille tanpa titik, tampak seperti spasi
const LINE_BREAK = /^(\r\n|[\r\n\t])$/;
const EMOJI = /^(\p{Extended_Pictographic}|[\d#*]\ufe0f?\u20e3)/u;
const EMOJI_JOINER = /[\u200d\ufe0e\ufe0f]/;
const TAG = /[\u{e0020}-\u{e007f}]/u;
/** Aksara yang memang memakai penyambung dan pemisah huruf tak terlihat: Arab, India, Khmer, Jawa, dan kerabatnya. */
const JOINING_SCRIPT = /[\u0600-\u109f\u1780-\u18af\ua8e0-\uaa7f]/;

function hiddenName(ch) {
  if (DIRECTION.test(ch)) return 'pengubah arah tulisan';
  if (ch === '\u001d') return 'pemisah data';
  if (/\p{Cc}/u.test(ch)) return 'karakter kendali';
  return 'karakter tak terlihat';
}

/** Karakter tak terlihat yang wajar: penyusun emoji, dan penyambung huruf di aksara yang membutuhkannya. */
function belongs(ch, cluster) {
  if (EMOJI.test(cluster)) return EMOJI_JOINER.test(ch) || (TAG.test(ch) && cluster.startsWith('\u{1f3f4}'));
  return (ch === '\u200c' || ch === '\u200d') && JOINING_SCRIPT.test(cluster);
}

/** Teks menjadi potongan { text } dan { code, name }: karakter yang biasanya tidak terlihat diganti keterangannya. */
function visibleParts(text) {
  const parts = [];
  for (const { segment } of new Intl.Segmenter('id', { granularity: 'grapheme' }).segment(text)) {
    for (const ch of LINE_BREAK.test(segment) ? [segment] : segment) {
      const isHidden = HIDDEN.test(ch) && !LINE_BREAK.test(ch) && !belongs(ch, segment);
      const last = parts[parts.length - 1];
      if (isHidden) parts.push({ code: `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`, name: hiddenName(ch) });
      else if (last?.text !== undefined) last.text += ch;
      else parts.push({ text: ch });
    }
  }
  return parts;
}

/** Alamat http/https yang utuh, atau null. Alamat yang memuat spasi atau karakter tersembunyi tidak ditawarkan untuk dibuka. */
function readLink(text, parts) {
  const address = text.trim();
  if (!/^https?:\/\/\S+$/i.test(address)) return null;
  let url;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  const port = url.port ? `:${url.port}` : '';
  const host = domainToUnicode(url.hostname) || url.hostname;
  return {
    url: parts.some((part) => part.code) ? null : url.href,
    host: `${host}${port}`,
    asciiHost: host === url.hostname ? null : `${url.hostname}${port}`,
    hasUser: Boolean(url.username || url.password),
  };
}

/**
 * Penjelasan isi kode untuk ditampilkan. Tidak ada yang dibuka, dicari, atau diperiksa ke internet.
 * @returns {{ text, format, name, kind, parts, link: { url, host, asciiHost }|null, warnings: string[] }}
 */
function describeCode({ text, format = 'QRCode', structured = false }) {
  const parts = visibleParts(text);
  const link = readLink(text, parts);
  const warnings = [];
  const isDirected = parts.some((part) => part.name === 'pengubah arah tulisan');
  const isHidden = parts.some((part) => part.code && part.name !== 'pemisah data');
  if (isDirected) warnings.push('Isinya memuat karakter yang membalik arah tulisan. Cara ini sering dipakai supaya sebuah alamat terlihat seperti alamat lain.');
  else if (isHidden) warnings.push('Isinya memuat karakter yang biasanya tidak terlihat. Letaknya ditandai di bawah.');
  if (link?.hasUser) warnings.push(`Tulisan sebelum tanda @ bukan nama situs. Situs yang dibuka adalah ${link.host}.`);
  if (link?.asciiHost) warnings.push('Nama situsnya memakai huruf di luar A sampai Z, yang bisa sangat mirip dengan huruf biasa. Periksa juga penulisannya dengan huruf A sampai Z.');
  if (link && !link.url) warnings.push('Alamat ini tidak bisa dibuka dari sini karena memuat karakter tersembunyi.');
  return {
    text,
    format,
    name: FORMAT_NAMES[format] || 'Kode',
    kind: link ? 'Alamat situs' : structured ? 'Data barang (GS1)' : KINDS.find(([pattern]) => pattern.test(text))?.[1] || 'Teks',
    parts,
    link: link && { url: link.url, host: link.host, asciiHost: link.asciiHost },
    warnings,
  };
}

// ============================================================================
// 3. MEMBUAT
// ============================================================================
const QUIET_ZONE = 4; // modul kosong di keempat sisi, sesuai standar kode QR
const MIN_MODULE_MM = 0.35; // empat titik di printer 300 dpi; di bawah ini kotaknya mulai menyatu
const GOOD_MODULE_MM = 0.5;
const GOOD_SIZE_MM = 25;

/** Ketahanan terhadap noda dan lipatan, dengan panjang isi terbesar dalam byte. */
const LEVELS = { L: 2953, M: 2331, Q: 1663, H: 1273 };

class CodeError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'CodeError';
    this.code = code;
  }
}

/**
 * Susunan kotak sebuah kode QR.
 * @returns {Promise<{ modules:number, isDark:(row, column)=>boolean, minMm:number, goodMm:number }>}
 *   `modules` lebar kode tanpa tepi putih; `minMm` dan `goodMm` lebar cetak termasuk tepi putihnya
 */
async function makeCode(text, { level = 'M' } = {}) {
  if (!LEVELS[level]) throw new CodeError(`Tingkat ketahanan "${level}" tidak dikenal. Pakai L, M, Q, atau H.`, 'BAD_VALUE');
  if (!text) throw new CodeError('Isi kode QR masih kosong.', 'EMPTY_TEXT');
  const { error, symbol } = await getWriter().writeBarcode(text, { format: 'QRCode', scale: 1, addQuietZones: false, options: `ecLevel=${level}` });
  if (error || !symbol?.data) {
    const limit = LEVELS[level].toLocaleString('id-ID');
    if (Buffer.byteLength(text) > LEVELS[level] || /too long/i.test(error)) {
      throw new CodeError(`Isinya terlalu panjang untuk satu kode QR. Paling banyak sekitar ${limit} huruf biasa, dan lebih sedikit bila memuat emoji. Pendekkan isinya${level === 'L' ? '.' : ', atau pilih ketahanan yang lebih rendah.'}`, 'TOO_LONG');
    }
    throw new Error('zxing-wasm tidak membuat kode'); // pesan pustakanya bisa memuat isi kodenya
  }
  const { data, width } = symbol;
  const total = width + 2 * QUIET_ZONE;
  return {
    modules: width,
    isDark: (row, column) => data[row * width + column] === 0,
    minMm: Math.ceil(total * MIN_MODULE_MM),
    goodMm: Math.max(GOOD_SIZE_MM, Math.ceil(total * GOOD_MODULE_MM)),
  };
}

/** Operator PDF untuk kode selebar `size` titik termasuk tepi putihnya, dengan sudut kiri bawah di (x, y). Hitam murni, tanpa gambar. */
function drawCode({ modules, isDark }, { x, y, size }) {
  const unit = size / (modules + 2 * QUIET_ZONE);
  const n = (v) => String(+v.toFixed(5));
  const ops = [`q ${n(unit)} 0 0 ${n(-unit)} ${n(x + QUIET_ZONE * unit)} ${n(y + size - QUIET_ZONE * unit)} cm 0 g`];
  for (let row = 0; row < modules; row++) {
    for (let from = 0; from < modules; from++) {
      if (!isDark(row, from)) continue;
      let to = from + 1;
      while (to < modules && isDark(row, to)) to++;
      ops.push(`${from} ${row} ${to - from} 1 re`);
      from = to;
    }
  }
  ops.push('f Q'); // satu bidang sekaligus, jadi tidak ada garis tipis di antara kotak yang bersebelahan
  return ops.join('\n');
}

module.exports = { readCodes, decodeCodes, samePlace, describeCode, makeCode, drawCode, CodeError, LEVELS, FORMAT_NAMES };
