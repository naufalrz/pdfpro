// ============================================================================
// PDF SECURITY ENGINE — proteksi, properti dokumen, data tersembunyi, sensor permanen.
//
// Aturan yang dipegang di seluruh modul ini:
//   - hasil selalu dibuka ulang dan diperiksa sebelum dinyatakan berhasil;
//   - sanitasi dan sensor tidak pernah disimpan inkremental, karena data lama akan tertinggal;
//   - yang dilewati atau tidak bisa diperiksa selalu disebut di `warnings`.
// ============================================================================
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');
const JSZip = require('jszip');
const core = require('./pdf-core');
const { DiskSource } = require('./disk-source');
const baseEngine = require('./pdf-engine');
const { skipEmptyMatch } = require('./pdf-text-layer');

const { getMuPDF, destroyQuietly, clamp, finiteOr, getCatalog } = core;
const parsePdfDate = (text) => core.parsePdfDate(String(text || '').trim());

// ============================================================================
// 1. KESALAHAN & UTILITAS
// ============================================================================
/** Kesalahan yang pesannya memang ditulis untuk pengguna. Selain ini, pesan mentah tidak pernah diteruskan. */
class SecurityError extends Error {
  constructor(code, message, extra = null) {
    super(message);
    this.name = 'SecurityError';
    this.code = code;
    this.extra = extra;
  }
}

function fail(err, fallbackMessage) {
  if (err instanceof SecurityError || err instanceof core.PdfOpenError) {
    return { ...core.failure(err, fallbackMessage), ...(err.extra || {}) };
  }
  core.reportError('pdf-security-engine', err);
  const raw = `${err?.code || ''} ${err?.message || err || ''}`;
  if (/ENOSPC/.test(raw)) return { ok: false, code: 'DISK_FULL', error: 'Ruang penyimpanan penuh. File tidak disimpan.' };
  if (/EACCES|EPERM|EBUSY|EROFS/.test(raw)) {
    return { ok: false, code: 'WRITE_FAILED', error: 'Lokasi atau file tujuan tidak bisa ditulis. Tutup file yang sedang terbuka, atau pilih folder lain.' };
  }
  if (/ENOENT|ENOTDIR|EEXIST/.test(raw)) return { ok: false, code: 'WRITE_FAILED', error: 'Folder tujuan tidak ditemukan, atau yang dipilih bukan folder.' };
  if (core.isOutOfMemory(err) || /memory|allocation/i.test(raw)) {
    return { ok: false, code: 'OUT_OF_MEMORY', error: 'Memori tidak cukup untuk memproses dokumen ini. Proses per bagian halaman, atau tutup dokumen lain.' };
  }
  return { ok: false, code: 'FAILED', error: fallbackMessage };
}

/** Fungsi inti melempar Error biasa berbahasa Indonesia; bungkus agar pesannya tetap sampai ke pengguna. */
function withCode(code, fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof SecurityError || err instanceof core.PdfOpenError || typeof err?.code === 'string') throw err;
    throw new SecurityError(code, err.message);
  }
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const plural = (n, unit) => `${Number(n).toLocaleString('id-ID')} ${unit}`;

/** Dokumen MuPDF dari byte di memori; dibuka dengan password bila perlu. */
function openBytes(mupdf, bytes, password = '') {
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
  if (!doc?.isPDF()) {
    destroyQuietly(doc);
    throw new SecurityError('INVALID', 'Hasil tidak terbaca sebagai PDF.');
  }
  const pdfDoc = doc.asPDF();
  if (pdfDoc.needsPassword() && !authenticate(pdfDoc, password)) {
    destroyQuietly(pdfDoc);
    throw new SecurityError('PASSWORD_WRONG', 'Hasil tidak bisa dibuka dengan password yang diberikan.');
  }
  return pdfDoc;
}

/** 0 = salah; bit 2 = password buka, bit 4 = password pemilik. Huruf dari papan ketik tertentu datang terurai, jadi bentuk NFC/NFKC ikut dicoba. */
function authenticate(pdfDoc, password) {
  const raw = String(password ?? '');
  for (const candidate of new Set([raw, raw.normalize('NFC'), raw.normalize('NFKC')])) {
    const code = pdfDoc.authenticatePassword(candidate);
    if (code) return code;
  }
  return 0;
}

/** Buka sumber; password yang diketik terurai (NFD) dicoba juga dalam bentuk gabungan seperti yang disimpan pembuat PDF. */
function openSource(mupdf, filePath, password = '', options = {}) {
  const raw = String(password ?? '');
  try {
    return core.openAuthenticatedPdf(mupdf, filePath, raw, options);
  } catch (err) {
    const composed = raw.normalize('NFKC');
    if (err?.code !== 'PASSWORD_WRONG' || composed === raw) throw err;
    return core.openAuthenticatedPdf(mupdf, filePath, composed, options);
  }
}

/** File yang strukturnya rusak dibangun ulang oleh MuPDF; isinya bisa berkurang, jadi pengguna harus tahu. */
function sourceWarnings(pdfDoc) {
  return pdfDoc.wasRepaired() ? ['Struktur file sumber rusak dan diperbaiki otomatis. Periksa kembali isi hasilnya, karena bagian yang rusak bisa hilang.'] : [];
}

function readDict(obj) {
  if (!obj || obj.isNull()) return null;
  const r = obj.resolve();
  return r.isDictionary() ? r : null;
}

function readArray(obj) {
  if (!obj || obj.isNull()) return null;
  const r = obj.resolve();
  return r.isArray() ? r : null;
}

const nameOf = (obj) => (obj && obj.isName() ? obj.asName() : '');
const stringOf = (obj) => (obj && obj.isString() ? obj.asString() : '');
const refNum = (obj) => (obj && obj.isIndirect() ? obj.asIndirect() : 0);

/** Isi stream yang sudah didekode, atau null bila objek bukan stream atau filternya rusak. */
function streamBytes(obj) {
  let buf = null;
  try {
    if (!obj || !obj.isStream()) return null;
    buf = obj.readStream();
    return Buffer.from(buf.asUint8Array());
  } catch {
    return null;
  } finally {
    destroyQuietly(buf);
  }
}

/** Kunjungi setiap objek tak-langsung. Objek rusak dilewati; objek yatim tidak ikut tersimpan sehingga tidak perlu dijaga di sini. */
function forEachObject(pdfDoc, fn) {
  const total = pdfDoc.countObjects();
  for (let n = 1; n < total; n++) {
    const ref = pdfDoc.newIndirect(n);
    let obj = null;
    try {
      obj = ref.resolve();
      if (obj.isNull()) continue;
    } catch {
      continue;
    }
    fn(obj, n, ref);
  }
}

/** Kunjungi kamus & larik langsung di dalam satu objek, tanpa mengikuti rujukan tak-langsung. */
function walkDirect(obj, fn, depth = 0) {
  if (depth > 60) return;
  if (obj.isDictionary()) {
    fn(obj);
    const children = [];
    obj.forEach((value) => {
      if (!value.isIndirect() && (value.isDictionary() || value.isArray())) children.push(value);
    });
    children.forEach((child) => walkDirect(child, fn, depth + 1));
  } else if (obj.isArray()) {
    fn(obj);
    for (let i = 0; i < obj.length; i++) {
      const value = obj.get(i);
      if (!value.isIndirect() && (value.isDictionary() || value.isArray())) walkDirect(value, fn, depth + 1);
    }
  }
}

// ============================================================================
// 2. PEMBACA SINTAKS PDF
//
// Dipakai dua kali: menulis ulang file saat mengenkripsi, dan menyunting content stream
// (layer tersembunyi, ActualText, garis vektor di bawah sensor).
// ============================================================================
const CHAR_SPACE = 1;
const CHAR_DELIM = 2;
const CHAR_CLASS = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) CHAR_CLASS[c] = CHAR_SPACE;
for (const c of Buffer.from('()<>[]{}/%', 'latin1')) CHAR_CLASS[c] = CHAR_DELIM;
const HEX = new Int8Array(256).fill(-1);
for (let i = 0; i < 10; i++) HEX[48 + i] = i;
for (let i = 0; i < 6; i++) HEX[65 + i] = HEX[97 + i] = 10 + i;

/** Token berikutnya mulai `pos`. type: eof | num | name | str | word | [ | ] | << | >> | { | } */
function readToken(buf, pos) {
  const end = buf.length;
  for (;;) {
    while (pos < end && CHAR_CLASS[buf[pos]] === CHAR_SPACE) pos++;
    if (pos >= end) return { type: 'eof', start: end, end };
    if (buf[pos] !== 0x25) break;
    while (pos < end && buf[pos] !== 10 && buf[pos] !== 13) pos++;
  }
  const start = pos;
  const c = buf[pos];
  if (c === 0x2f) {
    pos++;
    let value = '';
    while (pos < end && CHAR_CLASS[buf[pos]] === 0) {
      if (buf[pos] === 0x23 && HEX[buf[pos + 1]] >= 0 && HEX[buf[pos + 2]] >= 0) {
        value += String.fromCharCode(HEX[buf[pos + 1]] * 16 + HEX[buf[pos + 2]]);
        pos += 3;
      } else {
        value += String.fromCharCode(buf[pos++]);
      }
    }
    return { type: 'name', value, start, end: pos };
  }
  if (c === 0x28) return readLiteralString(buf, start);
  if (c === 0x3c) {
    if (buf[pos + 1] === 0x3c) return { type: '<<', start, end: pos + 2 };
    const digits = [];
    pos++;
    while (pos < end && buf[pos] !== 0x3e) {
      if (HEX[buf[pos]] >= 0) digits.push(HEX[buf[pos]]);
      pos++;
    }
    if (digits.length % 2) digits.push(0);
    const value = Buffer.alloc(digits.length / 2);
    for (let i = 0; i < value.length; i++) value[i] = digits[i * 2] * 16 + digits[i * 2 + 1];
    return { type: 'str', value, start, end: Math.min(end, pos + 1) };
  }
  if (c === 0x3e && buf[pos + 1] === 0x3e) return { type: '>>', start, end: pos + 2 };
  if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) return { type: String.fromCharCode(c), start, end: pos + 1 };
  if (CHAR_CLASS[c] === CHAR_DELIM) return { type: 'word', value: String.fromCharCode(c), start, end: pos + 1 };
  while (pos < end && CHAR_CLASS[buf[pos]] === 0) pos++;
  const text = buf.latin1Slice(start, pos);
  if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
    const value = Number(text);
    if (Number.isFinite(value)) return { type: 'num', value, start, end: pos };
    const lenient = parseFloat(text.replace(/^([+-])[+-]+/, '$1'));
    return { type: 'num', value: Number.isFinite(lenient) ? lenient : 0, start, end: pos };
  }
  return { type: 'word', value: text, start, end: pos };
}

function readLiteralString(buf, start) {
  const out = [];
  let pos = start + 1;
  let depth = 1;
  while (pos < buf.length) {
    const c = buf[pos++];
    if (c === 0x5c) {
      const e = buf[pos++];
      if (e === 0x6e) out.push(10);
      else if (e === 0x72) out.push(13);
      else if (e === 0x74) out.push(9);
      else if (e === 0x62) out.push(8);
      else if (e === 0x66) out.push(12);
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
  return { type: 'str', value: Buffer.from(out), start, end: pos };
}

/**
 * Nilai PDF sebagai data JS: string → Buffer, larik → Array, kamus → Map (kunci = nama mentah tanpa "/"),
 * dan sisanya (angka, nama, rujukan, true/false/null) tetap teks aslinya supaya tidak berubah saat ditulis lagi.
 */
function parsePdfValue(buf, pos) {
  const tok = readToken(buf, pos);
  if (tok.type === 'str') return [tok.value, tok.end];
  if (tok.type === '[') {
    const list = [];
    let at = tok.end;
    for (;;) {
      const next = readToken(buf, at);
      if (next.type === ']' || next.type === 'eof') return [list, next.end];
      const [value, after] = parsePdfValue(buf, at);
      list.push(value);
      at = after;
    }
  }
  if (tok.type === '<<') {
    const map = new Map();
    let at = tok.end;
    for (;;) {
      const key = readToken(buf, at);
      if (key.type === '>>' || key.type === 'eof') return [map, key.end];
      if (key.type !== 'name') throw new SecurityError('INVALID', 'Struktur kamus PDF rusak.');
      const [value, after] = parsePdfValue(buf, key.end);
      map.set(buf.latin1Slice(key.start + 1, key.end), value);
      at = after;
    }
  }
  if (tok.type === 'num' && Number.isInteger(tok.value) && tok.value >= 0) {
    const gen = readToken(buf, tok.end);
    if (gen.type === 'num') {
      const r = readToken(buf, gen.end);
      if (r.type === 'word' && r.value === 'R') return [`${tok.value} ${gen.value} R`, r.end];
    }
  }
  return [buf.latin1Slice(tok.start, tok.end), tok.end];
}

const hexString = (bytes) => `<${bytes.toString('hex')}>`;

function literalString(bytes) {
  for (const b of bytes) if (b < 32 || b > 126) return hexString(bytes);
  return `(${bytes.latin1Slice().replace(/[\\()]/g, '\\$&')})`;
}

/** Kebalikan parsePdfValue(). `encodeString(bytes)` menentukan bentuk string (terenkripsi atau apa adanya). */
function writePdfValue(value, encodeString) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return encodeString(value);
  if (Array.isArray(value)) return `[${value.map((v) => writePdfValue(v, encodeString)).join(' ')}]`;
  // Nilai /Contents pada kamus tanda tangan tidak boleh dienkripsi (ISO 32000-2, 7.6.2).
  const signature = value.has('ByteRange');
  const parts = [];
  for (const [key, v] of value) parts.push(`/${key} ${writePdfValue(v, signature && key === 'Contents' ? hexString : encodeString)}`);
  return `<<${parts.join('\n')}>>`;
}

/** Urai file berstruktur klasik (tabel xref) seperti yang selalu ditulis MuPDF tanpa opsi objstms. */
function parsePlainPdf(bytes) {
  const broken = () => new SecurityError('INVALID', 'Struktur PDF tidak bisa dibaca untuk dienkripsi.');
  const header = /%PDF-(\d\.\d)/.exec(bytes.toString('latin1', 0, 1024));
  const anchor = bytes.lastIndexOf('startxref');
  if (!header || anchor < 0) throw broken();
  const entries = new Map();
  let trailer = null;
  const seen = new Set();
  let at = readToken(bytes, anchor + 9).value;
  while (Number.isInteger(at) && !seen.has(at)) {
    seen.add(at);
    let tok = readToken(bytes, at);
    if (tok.value !== 'xref') throw broken();
    tok = readToken(bytes, tok.end);
    while (tok.type === 'num') {
      const count = readToken(bytes, tok.end);
      let pos = count.end;
      for (let i = 0; i < count.value; i++) {
        const offset = readToken(bytes, pos);
        const gen = readToken(bytes, offset.end);
        const kind = readToken(bytes, gen.end);
        if (kind.value !== 'n' && kind.value !== 'f') throw broken();
        if (!entries.has(tok.value + i)) entries.set(tok.value + i, kind.value === 'n' ? offset.value : null);
        pos = kind.end;
      }
      tok = readToken(bytes, pos);
    }
    if (tok.value !== 'trailer') throw broken();
    const [dict] = parsePdfValue(bytes, tok.end);
    if (!(dict instanceof Map)) throw broken();
    trailer = trailer || dict;
    at = dict.has('Prev') ? Number(dict.get('Prev')) : null;
  }
  const objects = new Map();
  for (const [number, offset] of entries) {
    if (offset === null || number === 0) continue;
    const idTok = readToken(bytes, offset);
    const genTok = readToken(bytes, idTok.end);
    const objTok = readToken(bytes, genTok.end);
    if (idTok.value !== number || objTok.value !== 'obj') throw broken();
    const [value, after] = parsePdfValue(bytes, objTok.end);
    const entry = { gen: genTok.value, value, stream: null };
    const next = readToken(bytes, after);
    if (next.value === 'stream') {
      let start = next.end;
      if (bytes[start] === 13) start++;
      if (bytes[start] === 10) start++;
      entry.stream = { start };
    }
    objects.set(number, entry);
  }
  for (const entry of objects.values()) {
    if (!entry.stream) continue;
    let length = entry.value.get('Length');
    const ref = /^(\d+) \d+ R$/.exec(length || '');
    if (ref) length = objects.get(Number(ref[1]))?.value;
    const size = Number(length);
    if (!Number.isInteger(size) || size < 0) throw broken();
    entry.stream = bytes.subarray(entry.stream.start, entry.stream.start + size);
  }
  return { version: header[1], objects, trailer };
}

// ============================================================================
// 3. ENKRIPSI STANDAR PDF
//
// Enkripsi ditulis sendiri, tidak lewat opsi simpan MuPDF, karena: (1) pembangkit acak MuPDF versi
// WASM hanya bergantung pada jam, sehingga kunci AES-nya bisa ditebak; (2) password di luar Latin
// berubah menjadi password kosong pada AES-128/RC4; (3) koma dan sama-dengan merusak opsi simpannya.
// ============================================================================
const PASSWORD_PAD = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
const ZERO_IV = Buffer.alloc(16);

const digest = (algorithm, ...parts) => {
  const hash = crypto.createHash(algorithm);
  parts.forEach((part) => hash.update(part));
  return hash.digest();
};

function rc4(key, data) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.allocUnsafe(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    const a = s[i];
    j = (j + a) & 255;
    const b = s[j];
    s[i] = b;
    s[j] = a;
    out[n] = data[n] ^ s[(a + b) & 255];
  }
  return out;
}

function aesCbc(key, iv, data, padding) {
  const cipher = crypto.createCipheriv(`aes-${key.length * 8}-cbc`, key, iv);
  cipher.setAutoPadding(padding);
  return Buffer.concat([cipher.update(data), cipher.final()]);
}

/** Hash password revisi 6 (ISO 32000-2, algoritme 2.B). */
function hashRevision6(password, salt, userKey = Buffer.alloc(0)) {
  let k = digest('sha256', password, salt, userKey);
  for (let round = 1; ; round++) {
    const block = Buffer.concat([password, k, userKey]);
    const e = aesCbc(k.subarray(0, 16), k.subarray(16, 32), Buffer.concat(Array(64).fill(block)), false);
    let mod = 0;
    for (let i = 0; i < 16; i++) mod += e[i];
    k = digest(['sha256', 'sha384', 'sha512'][mod % 3], e);
    if (round >= 64 && e[e.length - 1] <= round - 32) return k.subarray(0, 32);
  }
}

// PDFDocEncoding (ISO 32000-2, lampiran D) untuk kode yang berbeda dari Latin-1.
const PDFDOC_SPECIAL = new Map(
  [...'˘ˇˆ˙˝˛˚˜'].map((ch, i) => [ch, 0x18 + i]).concat(
    [...'•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž'].map((ch, i) => [ch, 0x80 + i]),
    [['€', 0xa0]]
  )
);

function encodePdfDoc(text) {
  const out = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (PDFDOC_SPECIAL.has(ch)) out.push(PDFDOC_SPECIAL.get(ch));
    else if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa1 && cp <= 0xff && cp !== 0xad)) out.push(cp);
    else return null;
  }
  return Buffer.from(out);
}

const ENCRYPTION_METHODS = {
  'aes-256': { label: 'AES-256', aes: true, v: 5, r: 6, keyBytes: 32, minVersion: '1.7' },
  'aes-128': { label: 'AES-128', aes: true, v: 4, r: 4, keyBytes: 16, minVersion: '1.6' },
  'rc4-128': { label: 'RC4-128', aes: false, v: 2, r: 3, keyBytes: 16, minVersion: '1.4' },
  'rc4-40': { label: 'RC4-40', aes: false, v: 1, r: 2, keyBytes: 5, minVersion: '1.3' },
};

/**
 * Password menjadi byte seperti yang akan dihitung pembaca PDF lain. Masukan yang dibaca berbeda-beda
 * oleh tiap pembaca ditolak sejak awal: dokumen yang tidak bisa dibuka lagi jauh lebih buruk.
 */
function encodePassword(password, method, label) {
  const raw = String(password ?? '');
  if (!raw) return Buffer.alloc(0);
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) {
    throw new SecurityError('PASSWORD_UNSUPPORTED', `${label} memuat karakter kontrol yang tidak terlihat. Ketik ulang password-nya.`);
  }
  if (method.r >= 6) {
    // Profil SASLprep (RFC 4013) yang diwajibkan PDF 2.0.
    const mapped = raw.replace(/[\u00ad\u034f\u1806\u180b-\u180d\u200b-\u200d\u2060\ufe00-\ufe0f\ufeff]/g, '').replace(/\p{Zs}/gu, ' ');
    const prepared = mapped.normalize('NFKC');
    const odd = [...raw.normalize('NFC')].find((ch) => !prepared.includes(ch));
    if (mapped !== raw || prepared !== raw.normalize('NFC')) {
      throw new SecurityError(
        'PASSWORD_UNSUPPORTED',
        `${label} memuat karakter khusus${odd && odd.trim() ? ` "${odd}"` : ' (mis. spasi khusus)'} yang dibaca berbeda oleh tiap pembaca PDF. Ganti dengan huruf, angka, atau tanda baca biasa.`
      );
    }
    const bytes = Buffer.from(prepared, 'utf8');
    if (bytes.length > 127) throw new SecurityError('PASSWORD_TOO_LONG', `${label} terlalu panjang. Batasnya 127 byte (sekitar 127 huruf Latin).`);
    return bytes;
  }
  const bytes = encodePdfDoc(raw.normalize('NFC'));
  if (!bytes) {
    throw new SecurityError('PASSWORD_UNSUPPORTED', `${label} memuat huruf yang tidak didukung ${method.label}. Pilih AES-256, atau pakai huruf Latin.`);
  }
  if (bytes.length > 32) throw new SecurityError('PASSWORD_TOO_LONG', `${label} terlalu panjang untuk ${method.label} (maksimal 32 karakter). Pilih AES-256 untuk password lebih panjang.`);
  return bytes;
}

/** Kunci file dan isi kamus /Encrypt. */
function createSecurityHandler(method, userPassword, ownerPassword, permissionBits, fileId) {
  const dict = new Map([
    ['Filter', '/Standard'],
    ['V', String(method.v)],
    ['R', String(method.r)],
    ['Length', String(method.keyBytes * 8)],
    ['P', String(permissionBits | 0)],
  ]);
  const cryptFilter = (cfm) => {
    const std = new Map([['AuthEvent', '/DocOpen'], ['CFM', cfm], ['Length', String(method.keyBytes)]]);
    dict.set('CF', new Map([['StdCF', std]]));
    dict.set('StmF', '/StdCF');
    dict.set('StrF', '/StdCF');
  };

  if (method.r >= 6) {
    const fileKey = crypto.randomBytes(32);
    const salts = crypto.randomBytes(32);
    const u = Buffer.concat([hashRevision6(userPassword, salts.subarray(0, 8)), salts.subarray(0, 16)]);
    const ue = aesCbc(hashRevision6(userPassword, salts.subarray(8, 16)), ZERO_IV, fileKey, false);
    const o = Buffer.concat([hashRevision6(ownerPassword, salts.subarray(16, 24), u), salts.subarray(16, 32)]);
    const oe = aesCbc(hashRevision6(ownerPassword, salts.subarray(24, 32), u), ZERO_IV, fileKey, false);
    const perms = Buffer.concat([Buffer.alloc(4), Buffer.from([255, 255, 255, 255]), Buffer.from('Tadb', 'latin1'), crypto.randomBytes(4)]);
    perms.writeInt32LE(permissionBits | 0, 0);
    const ecb = crypto.createCipheriv('aes-256-ecb', fileKey, null);
    ecb.setAutoPadding(false);
    cryptFilter('/AESV3');
    dict.set('U', u);
    dict.set('UE', ue);
    dict.set('O', o);
    dict.set('OE', oe);
    dict.set('Perms', Buffer.concat([ecb.update(perms), ecb.final()]));
    const seal = (data) => {
      const iv = crypto.randomBytes(16);
      return Buffer.concat([iv, aesCbc(fileKey, iv, data, true)]);
    };
    return { dict, seal };
  }

  const n = method.keyBytes;
  const pad = (bytes) => Buffer.concat([bytes, PASSWORD_PAD]).subarray(0, 32);
  const rounds = (key, data) => {
    let out = rc4(key, data);
    if (method.r >= 3) for (let i = 1; i <= 19; i++) out = rc4(key.map((b) => b ^ i), out);
    return out;
  };
  let ownerKey = digest('md5', pad(ownerPassword));
  if (method.r >= 3) for (let i = 0; i < 50; i++) ownerKey = digest('md5', ownerKey);
  const o = rounds(ownerKey.subarray(0, n), pad(userPassword));
  const p = Buffer.alloc(4);
  p.writeInt32LE(permissionBits | 0, 0);
  let fileKey = digest('md5', pad(userPassword), o, p, fileId).subarray(0, n);
  if (method.r >= 3) for (let i = 0; i < 50; i++) fileKey = digest('md5', fileKey).subarray(0, n);
  const u = method.r >= 3 ? Buffer.concat([rounds(fileKey, digest('md5', PASSWORD_PAD, fileId)), crypto.randomBytes(16)]) : rc4(fileKey, PASSWORD_PAD);
  if (method.v === 4) cryptFilter('/AESV2');
  dict.set('O', o);
  dict.set('U', u);
  const seal = (data, number, gen) => {
    const id = Buffer.from([number & 255, (number >> 8) & 255, (number >> 16) & 255, gen & 255, (gen >> 8) & 255]);
    const objectKey = digest('md5', fileKey, id, method.aes ? Buffer.from('sAlT', 'latin1') : Buffer.alloc(0)).subarray(0, Math.min(16, n + 5));
    if (!method.aes) return rc4(objectKey, data);
    const iv = crypto.randomBytes(16);
    return Buffer.concat([iv, aesCbc(objectKey, iv, data, true)]);
  };
  return { dict, seal };
}

/** Filter PNG "Up" membuat tabel xref (angka berurutan) jauh lebih kecil setelah dikompres. */
function deflateRows(rows, width) {
  const out = Buffer.alloc((width + 1) * (rows.length / width));
  for (let r = 0, at = 0; r < rows.length; r += width) {
    out[at++] = 2;
    for (let i = 0; i < width; i++) out[at++] = (rows[r + i] - (r ? rows[r + i - width] : 0)) & 255;
  }
  return zlib.deflateSync(out, { level: 9 });
}

/** File PDF tanpa enkripsi → file terenkripsi. Isi setiap objek tidak berubah. */
function encryptPdfBytes(plain, { method, userPassword, ownerPassword, permissionBits }) {
  const { version, objects, trailer } = parsePlainPdf(plain);
  const ids = Array.isArray(trailer.get('ID')) ? trailer.get('ID') : [];
  const fileId = Buffer.isBuffer(ids[0]) && ids[0].length ? ids[0] : crypto.randomBytes(16);
  const handler = createSecurityHandler(method, userPassword, ownerPassword, permissionBits, fileId);
  const rootNumber = parseInt(trailer.get('Root'), 10);
  const catalog = objects.get(rootNumber)?.value;
  if (!(catalog instanceof Map)) throw new SecurityError('INVALID', 'Katalog dokumen tidak ditemukan.');

  const outVersion = version > method.minVersion ? version : method.minVersion;
  if (method.r >= 6 && outVersion < '2.0') {
    let extensions = catalog.get('Extensions');
    const ref = /^(\d+) \d+ R$/.exec(typeof extensions === 'string' ? extensions : '');
    if (ref) extensions = objects.get(Number(ref[1]))?.value;
    const merged = new Map(extensions instanceof Map ? extensions : []);
    merged.set('ADBE', new Map([['BaseVersion', '/1.7'], ['ExtensionLevel', '8']]));
    catalog.set('Extensions', merged);
  }

  let nextNumber = Math.max(...objects.keys()) + 1;
  const chunks = [Buffer.from(`%PDF-${outVersion}\n%\xe2\xe3\xcf\xd3\n`, 'latin1')];
  let offset = chunks[0].length;
  const xref = new Map(); // nomor → [jenis, a, b]
  const emit = (number, gen, body) => {
    xref.set(number, [1, offset, gen]);
    for (const part of [`${number} ${gen} obj\n`, ...body, '\nendobj\n']) {
      const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part, 'latin1');
      chunks.push(bytes);
      offset += bytes.length;
    }
  };
  const emitStream = (number, gen, dict, data, encodeString) => {
    dict.set('Length', String(data.length));
    emit(number, gen, [writePdfValue(dict, encodeString), '\nstream\n', data, '\nendstream']);
  };

  const packed = [];
  for (const [number, { gen, value, stream }] of objects) {
    const encodeString = (bytes) => hexString(handler.seal(bytes, number, gen));
    if (stream) {
      const filters = [value.get('Filter')].flat();
      const parms = [value.get('DecodeParms')].flat()[0];
      const identity = filters[0] === '/Crypt' && (!(parms instanceof Map) || (parms.get('Name') || '/Identity') === '/Identity');
      emitStream(number, gen, value, identity ? stream : handler.seal(stream, number, gen), encodeString);
    } else if (method.aes && number !== rootNumber && gen === 0 && !(value instanceof Map && value.has('ByteRange'))) {
      // Katalog tidak boleh masuk object stream pada file terenkripsi: Acrobat menolaknya.
      packed.push([number, value]);
    } else {
      emit(number, gen, [writePdfValue(value, encodeString)]);
    }
  }

  for (let i = 0; i < packed.length; i += 100) {
    const group = packed.slice(i, i + 100);
    const container = nextNumber++;
    const heads = [];
    let body = '';
    group.forEach(([number, value], index) => {
      heads.push(`${number} ${body.length}`);
      body += `${writePdfValue(value, literalString)}\n`;
      xref.set(number, [2, container, index]);
    });
    const head = `${heads.join(' ')}\n`;
    const dict = new Map([['Type', '/ObjStm'], ['N', String(group.length)], ['First', String(head.length)], ['Filter', '/FlateDecode']]);
    const data = zlib.deflateSync(Buffer.from(head + body, 'latin1'), { level: 9 });
    emitStream(container, 0, dict, handler.seal(data, container, 0), hexString);
  }

  const encryptNumber = nextNumber++;
  emit(encryptNumber, 0, [writePdfValue(handler.dict, hexString)]);

  const tail = new Map([['Root', trailer.get('Root')]]);
  if (trailer.has('Info')) tail.set('Info', trailer.get('Info'));
  tail.set('Encrypt', `${encryptNumber} 0 R`);
  tail.set('ID', [fileId, crypto.randomBytes(16)]);
  const xrefOffset = offset;
  if (method.aes) {
    const self = nextNumber++;
    const size = nextNumber;
    xref.set(0, [0, 0, 65535]);
    xref.set(self, [1, offset, 0]);
    const wide = Math.max(2, Math.ceil(Math.log2(offset + 1) / 8));
    const width = 1 + wide + 2;
    const rows = Buffer.alloc(size * width);
    for (let n = 0; n < size; n++) {
      const [kind, a, b] = xref.get(n) || [0, 0, 0];
      rows[n * width] = kind;
      rows.writeUIntBE(a, n * width + 1, wide);
      rows.writeUInt16BE(b, n * width + 1 + wide);
    }
    const dict = new Map([
      ['Type', '/XRef'], ['Size', String(size)], ['W', ['1', String(wide), '2']], ...tail,
      ['Filter', '/FlateDecode'], ['DecodeParms', new Map([['Predictor', '12'], ['Columns', String(width)]])],
    ]);
    emitStream(self, 0, dict, deflateRows(rows, width), hexString);
  } else {
    const size = nextNumber;
    let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
    for (let n = 1; n < size; n++) {
      const entry = xref.get(n);
      table += entry ? `${String(entry[1]).padStart(10, '0')} ${String(entry[2]).padStart(5, '0')} n \n` : '0000000000 00000 f \n';
    }
    tail.set('Size', String(size));
    chunks.push(Buffer.from(`${table}trailer\n${writePdfValue(tail, hexString)}\n`, 'latin1'));
  }
  chunks.push(Buffer.from(`startxref\n${xrefOffset}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(chunks);
}

// ============================================================================
// 4. PROTEKSI PASSWORD
// ============================================================================
const PERMISSION_BITS = { print: 4, edit: 8, copy: 16, annotate: 32, fillForms: 256, accessibility: 512, assemble: 1024, printHighQuality: 2048 };
const RESERVED_PERMISSION_BITS = 0xfffff0c0;

/**
 * Bentuk baku izin dari masukan UI. `print`: 'none' | 'low' | 'high' atau boolean (dengan `printHighQuality`);
 * `modify` adalah nama lain `edit`. Tanpa satu pun izin, semuanya diizinkan. Bila hanya sebagian yang
 * disebut, sisanya ditolak; hanya akses pembaca layar yang baru ditolak jika diminta.
 */
function normalizePermissions(input = {}, method = ENCRYPTION_METHODS['aes-256']) {
  const src = input && typeof input === 'object' ? { ...input } : {};
  if (src.modify !== undefined && src.edit === undefined) src.edit = src.modify;
  if (src.forms !== undefined && src.fillForms === undefined) src.fillForms = src.forms;
  if (typeof src.print === 'string') {
    if (!['none', 'low', 'high'].includes(src.print)) throw new SecurityError('INVALID_PERMISSION', 'Pilihan izin cetak tidak dikenali.');
    src.printHighQuality = src.print === 'high';
    src.print = src.print !== 'none';
  }
  const keys = Object.keys(PERMISSION_BITS);
  const given = keys.filter((k) => src[k] !== undefined && src[k] !== null);
  const all = given.length === 0;
  const perms = {};
  for (const k of keys) perms[k] = all || (k === 'accessibility' ? src[k] !== false : Boolean(src[k]));
  const notes = [];
  if (!perms.print) perms.printHighQuality = false;
  else if (src.printHighQuality === undefined && src.print === true && !all) perms.printHighQuality = true;
  // Standar PDF memberi hak turunan; menyembunyikannya membuat pengguna mengira izinnya lebih ketat.
  if (perms.annotate && !perms.fillForms) {
    perms.fillForms = true;
    if (src.fillForms === false) notes.push('Izin komentar otomatis mencakup pengisian formulir (aturan standar PDF).');
  }
  if (perms.edit && !perms.assemble) {
    perms.assemble = true;
    if (src.assemble === false) notes.push('Izin mengubah dokumen otomatis mencakup penyusunan halaman (aturan standar PDF).');
  }
  if (method.r === 2) {
    const lost = ['fillForms', 'accessibility', 'assemble', 'printHighQuality'].filter((k) => !perms[k]);
    const implied = { printHighQuality: perms.print, fillForms: perms.annotate, accessibility: perms.copy, assemble: perms.edit };
    if (lost.some((k) => implied[k])) notes.push('RC4-40 hanya mengenal izin cetak, ubah, salin, dan komentar. Pembatasan lain tidak berlaku.');
    Object.assign(perms, implied);
  }
  return { perms, notes };
}

function permissionMask(perms) {
  let bits = RESERVED_PERMISSION_BITS;
  for (const [key, bit] of Object.entries(PERMISSION_BITS)) if (perms[key]) bits |= bit;
  return bits | 0;
}

const PERMISSION_NAMES = {
  print: 'print', printHighQuality: 'print-hq', copy: 'copy', edit: 'edit',
  annotate: 'annotate', fillForms: 'form', assemble: 'assemble', accessibility: 'accessibility',
};

function readPermissions(pdfDoc) {
  const out = {};
  for (const [key, name] of Object.entries(PERMISSION_NAMES)) {
    try {
      out[key] = Boolean(pdfDoc.hasPermission(name));
    } catch {
      out[key] = false;
    }
  }
  return out;
}

/** Pastikan file terenkripsi benar-benar bisa dibuka, izinnya sesuai, dan isinya sama dengan sumber. */
function verifyProtectedPdf(mupdf, plain, encrypted, { userPassword, ownerPassword, perms, distinctOwner, pageCount }) {
  const problem = (what) => new SecurityError('VERIFY_FAILED', `Pemeriksaan hasil gagal (${what}). File tidak disimpan.`);
  let original = null;
  let check = null;
  try {
    check = mupdf.Document.openDocument(encrypted, 'application/pdf').asPDF();
    if (check.needsPassword() !== Boolean(userPassword)) throw problem('password buka tidak terpasang');
    if (userPassword && check.authenticatePassword('')) throw problem('dokumen terbuka tanpa password');
    if (!(authenticate(check, userPassword) & 2) && userPassword) throw problem('password buka tidak diterima');
    const actual = readPermissions(check);
    for (const key of Object.keys(PERMISSION_BITS)) {
      if (distinctOwner && actual[key] !== perms[key]) throw problem('izin tidak sesuai pilihan');
    }
    destroyQuietly(check);
    check = mupdf.Document.openDocument(encrypted, 'application/pdf').asPDF();
    const access = authenticate(check, ownerPassword || userPassword);
    if (ownerPassword && !(access & 4)) throw problem('password pemilik tidak diterima');
    if (check.countPages() !== pageCount) throw problem('jumlah halaman berubah');

    original = mupdf.Document.openDocument(plain, 'application/pdf').asPDF();
    const root = original.getTrailer().get('Root').asIndirect();
    const textOf = (obj) => obj.toString(true, true).replace(/\/Length \d+/, '');
    const total = original.countObjects();
    for (let n = 1; n < total; n++) {
      const a = original.newIndirect(n).resolve();
      const b = check.newIndirect(n).resolve();
      if (a.isStream() !== b.isStream()) throw problem(`objek ${n} berubah`);
      if (n !== root && textOf(a) !== textOf(b)) throw problem(`objek ${n} berubah`);
      if (!a.isStream()) continue;
      const x = a.readRawStream();
      const y = b.readRawStream();
      const same = Buffer.compare(x.asUint8Array(), y.asUint8Array()) === 0;
      destroyQuietly(x, y);
      if (!same) throw problem(`isi objek ${n} berubah`);
    }
  } finally {
    destroyQuietly(original, check);
  }
}

/**
 * Pasang password dan/atau batasan izin.
 * @param {object} payload
 *   filePath, openPassword (password sumber), userPassword, ownerPassword,
 *   encryption: 'aes-256' | 'aes-128' | 'rc4-128' | 'rc4-40',
 *   permissions: { print:'none'|'low'|'high'|bool, printHighQuality, copy, edit|modify, annotate, fillForms, assemble, accessibility },
 *   outputPath
 */
async function protectPdf(payload = {}, onProgress = null) {
  const { filePath, openPassword = '', password = '', userPassword = '', ownerPassword = '', encryption = 'aes-256', permissions = {}, outputPath = null } = payload;
  let pdfDoc = null;
  try {
    if (!userPassword && !ownerPassword) throw new SecurityError('PASSWORD_NEEDED', 'Isi minimal Password Buka atau Password Izin (Owner).');
    const method = ENCRYPTION_METHODS[encryption || 'aes-256'];
    if (!method) throw new SecurityError('INVALID_METHOD', 'Jenis enkripsi tidak dikenali. Pilih AES-256 atau AES-128.');
    const { perms, notes } = normalizePermissions(permissions, method);
    const user = encodePassword(userPassword, method, 'Password buka');
    const owner = encodePassword(ownerPassword, method, 'Password izin');
    const restricted = Object.values(perms).some((allowed) => !allowed);
    const distinctOwner = owner.length > 0 && !owner.equals(user);
    if (restricted && !distinctOwner) {
      throw new SecurityError(
        'OWNER_PASSWORD_NEEDED',
        owner.length
          ? 'Password izin harus berbeda dari password buka. Bila sama, siapa pun yang membuka dokumen mendapat hak penuh dan batasan izin tidak berlaku.'
          : 'Batasan izin membutuhkan Password Izin (Owner) yang berbeda dari password buka. Tanpa itu, siapa pun yang membuka dokumen mendapat hak penuh.'
      );
    }

    const mupdf = await getMuPDF();
    onProgress?.({ current: 0, total: 3, stage: 'read', message: 'Membaca dokumen…' });
    pdfDoc = openSource(mupdf, filePath, openPassword || password);
    const pageCount = pdfDoc.countPages();
    const warnings = [...notes, ...sourceWarnings(pdfDoc)];
    if (!method.aes) warnings.push(`${method.label} sudah lama bisa dibobol. Pakai hanya bila penerima memakai pembaca PDF yang sangat tua.`);
    const { bytes: plain, warnings: saveWarnings } = serializeSafely(mupdf, pdfDoc, '', { encryption: 'none', allowIncremental: false });
    warnings.push(...saveWarnings);
    destroyQuietly(pdfDoc);
    pdfDoc = null;

    onProgress?.({ current: 1, total: 3, stage: 'encrypt', message: `Mengenkripsi dengan ${method.label}…` });
    await nextTick();
    const encrypted = encryptPdfBytes(plain, { method, userPassword: user, ownerPassword: owner.length ? owner : user, permissionBits: permissionMask(perms) });

    onProgress?.({ current: 2, total: 3, stage: 'verify', message: 'Memeriksa hasil…' });
    await nextTick();
    verifyProtectedPdf(mupdf, plain, encrypted, { userPassword, ownerPassword, perms, distinctOwner, pageCount });

    const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, '_protected', '.pdf'));
    withCode('WRITE_FAILED', () => core.writeFileAtomically(finalPath, encrypted));
    const verification = await baseEngine.verifyPdf(finalPath, userPassword);
    onProgress?.({ current: 3, total: 3, stage: 'done', message: 'Selesai' });
    return finish({
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: encrypted.length,
      encryption: encryption || 'aes-256',
      needsOpenPassword: user.length > 0,
      permissions: perms,
      verified: true,
      verification,
    }, warnings);
  } catch (err) {
    return fail(err, 'Gagal memasang proteksi. File mungkin rusak; coba simpan ulang dari aplikasi asalnya.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 5. MENYIMPAN HASIL
// ============================================================================
/**
 * Seperti core.serializePdf(), tetapi dalam dua tahap. Selama kamus sebuah stream masih dipegang JavaScript (hasil
 * resolve()), MuPDF 1.28 menulis stream itu TANPA ISINYA bila disimpan dengan garbage 2 ke atas: gambar hilang tanpa
 * pesan apa pun. Tahap pertama tidak menomori ulang objek; perapian dilakukan pada dokumen yang baru dibuka.
 */
function serializeSafely(mupdf, pdfDoc, password, { garbage = 2, ...options } = {}) {
  const first = core.serializePdf(pdfDoc, { ...options, garbage: Math.min(garbage, 1) });
  if (first.incremental || garbage < 2) return first;
  const fresh = openBytes(mupdf, first.bytes, password);
  try {
    const { bytes } = core.serializePdf(fresh, { garbage, allowIncremental: false });
    return { ...first, bytes };
  } finally {
    destroyQuietly(fresh);
  }
}

/**
 * Serialkan, buka ulang dari memori, jalankan `verify(dokumenHasil, bytes)`, baru tulis ke disk.
 * File yang gagal diperiksa tidak pernah sampai ke folder pengguna.
 */
function saveVerified(mupdf, pdfDoc, { filePath, outputPath, suffix, password = '', verify = null, ...options }) {
  const { bytes, warnings } = serializeSafely(mupdf, pdfDoc, password, options);
  let check = null;
  let verdict = null;
  try {
    check = openBytes(mupdf, bytes, password);
    verdict = verify ? verify(check, bytes) : null;
  } finally {
    destroyQuietly(check);
  }
  const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, suffix, '.pdf'));
  withCode('WRITE_FAILED', () => core.writeFileAtomically(finalPath, bytes));
  return { saved: { outputPath: finalPath, outputFileName: path.basename(finalPath), outputSize: bytes.length }, warnings, verdict };
}

const finish = (result, warnings) => (warnings.length ? { ...result, warnings: [...new Set(warnings)] } : result);

// ============================================================================
// 6. METADATA: INFO & XMP
//
// Metadata PDF tersimpan di dua tempat. Acrobat membaca XMP lebih dulu, aplikasi lama membaca Info;
// karena itu keduanya selalu ditulis bersamaan dengan nilai yang sama.
// ============================================================================
const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  dc: 'http://purl.org/dc/elements/1.1/',
  pdf: 'http://ns.adobe.com/pdf/1.3/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  xmpMM: 'http://ns.adobe.com/xap/1.0/mm/',
  pdfx: 'http://ns.adobe.com/pdfx/1.3/',
  pdfaid: 'http://www.aiim.org/pdfa/ns/id/',
  pdfuaid: 'http://www.aiim.org/pdfua/ns/id/',
};

const META_FIELDS = [
  { key: 'title', info: 'Title', xmp: [['dc', 'title', 'Alt']] },
  { key: 'author', info: 'Author', xmp: [['dc', 'creator', 'Seq']] },
  { key: 'subject', info: 'Subject', xmp: [['dc', 'description', 'Alt']] },
  { key: 'keywords', info: 'Keywords', xmp: [['pdf', 'Keywords', ''], ['dc', 'subject', 'Bag']] },
  { key: 'creator', info: 'Creator', xmp: [['xmp', 'CreatorTool', '']] },
  { key: 'producer', info: 'Producer', xmp: [['pdf', 'Producer', '']] },
];
const STANDARD_INFO_KEYS = new Set([...META_FIELDS.map((f) => f.info), 'CreationDate', 'ModDate', 'Trapped']);

/** D:20261216223000+07'00' → 2026-12-16T22:30:00+07:00 */
const formatXmpDate = (date) => core.pdfDate(date).replace(/^D:(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)([+-]\d\d)'(\d\d)'$/, '$1-$2-$3T$4:$5:$6$7:$8');

/** Isi kamus Info. Dokumen buatan MuPDF menaruhnya di katalog, tempat yang tidak dibaca aplikasi lain. */
function readInfo(pdfDoc) {
  const merged = {};
  for (const dict of [readDict(getCatalog(pdfDoc).get('Info')), readDict(pdfDoc.getTrailer().get('Info'))]) {
    dict?.forEach((value, key) => {
      const v = value.resolve();
      if (v.isString()) merged[key] = v.asString();
      else if (v.isName()) merged[key] = v.asName();
      else if (v.isNumber()) merged[key] = String(v.asNumber());
    });
  }
  return merged;
}

function decodeXml(bytes) {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2, bytes.length & ~1)).swap16().toString('utf16le');
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  return bytes.toString('utf8').replace(/^\ufeff/, '');
}

/** DOM dari teks XML, atau null bila rusak. */
function parseXml(text) {
  let broken = false;
  const mark = () => {
    broken = true;
  };
  try {
    const doc = new DOMParser({ errorHandler: { warning() {}, error: mark, fatalError: mark } }).parseFromString(text, 'text/xml');
    return broken || !doc?.documentElement ? null : doc;
  } catch {
    return null;
  }
}

const elementsOf = (node) => Array.from(node?.childNodes || []).filter((n) => n.nodeType === 1);
const isRdf = (node, local) => node.namespaceURI === NS.rdf && node.localName === local;

function rdfRoot(doc) {
  const root = doc?.documentElement;
  if (!root) return null;
  return isRdf(root, 'RDF') ? root : root.getElementsByTagNameNS(NS.rdf, 'RDF')[0] || null;
}

/** Semua rdf:Description tingkat atas: di situlah properti dokumen berada. */
const xmpDescriptions = (doc) => elementsOf(rdfRoot(doc)).filter((n) => isRdf(n, 'Description'));

function xmpValue(doc, prefix, local) {
  for (const desc of xmpDescriptions(doc)) {
    if (desc.hasAttributeNS(NS[prefix], local)) return desc.getAttributeNS(NS[prefix], local);
    for (const el of elementsOf(desc)) {
      if (el.namespaceURI !== NS[prefix] || el.localName !== local) continue;
      const container = elementsOf(el).find((n) => ['Alt', 'Seq', 'Bag'].some((t) => isRdf(n, t)));
      if (!container) return el.textContent.trim();
      const items = elementsOf(container).filter((n) => isRdf(n, 'li'));
      if (container.localName === 'Alt') {
        const main = items.find((n) => n.getAttribute('xml:lang') === 'x-default') || items[0];
        return main ? main.textContent : '';
      }
      return items.map((n) => n.textContent.trim()).filter(Boolean).join(container.localName === 'Bag' ? ', ' : '; ');
    }
  }
  return '';
}

/** Hapus properti di semua Description, lalu tulis nilai barunya (bila tidak kosong). */
function setXmpValue(doc, prefix, local, kind, value) {
  const descriptions = xmpDescriptions(doc);
  for (const desc of descriptions) {
    if (desc.hasAttributeNS(NS[prefix], local)) desc.removeAttributeNS(NS[prefix], local);
    for (const el of elementsOf(desc)) if (el.namespaceURI === NS[prefix] && el.localName === local) desc.removeChild(el);
  }
  if (!value) return;
  let target = descriptions.find((d) => d.hasAttribute(`xmlns:${prefix}`)) || descriptions[0];
  if (!target) {
    target = doc.createElementNS(NS.rdf, 'rdf:Description');
    target.setAttributeNS(NS.rdf, 'rdf:about', '');
    rdfRoot(doc).appendChild(target);
  }
  if (!target.hasAttribute(`xmlns:${prefix}`)) target.setAttributeNS('http://www.w3.org/2000/xmlns/', `xmlns:${prefix}`, NS[prefix]);
  const el = doc.createElementNS(NS[prefix], `${prefix}:${local}`);
  if (kind) {
    const container = doc.createElementNS(NS.rdf, `rdf:${kind}`);
    const items = kind === 'Bag' ? splitKeywords(value) : [value];
    for (const item of items) {
      const li = doc.createElementNS(NS.rdf, 'rdf:li');
      if (kind === 'Alt') li.setAttribute('xml:lang', 'x-default');
      li.appendChild(doc.createTextNode(item));
      container.appendChild(li);
    }
    el.appendChild(container);
  } else {
    el.appendChild(doc.createTextNode(value));
  }
  target.appendChild(doc.createTextNode('\n  '));
  target.appendChild(el);
}

const splitKeywords = (text) => String(text || '').split(/[;,]/).map((s) => s.trim()).filter(Boolean);

const EMPTY_XMP = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="${NS.rdf}"><rdf:Description rdf:about=""/></rdf:RDF></x:xmpmeta>`;
const XML_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

/** XMP dokumen. `doc` null berarti tidak ada atau rusak (`broken`). */
function readXmp(pdfDoc) {
  const bytes = streamBytes(getCatalog(pdfDoc).get('Metadata'));
  if (!bytes || !bytes.length) return { doc: null, broken: false };
  const doc = parseXml(decodeXml(bytes));
  return rdfRoot(doc) ? { doc, broken: false } : { doc: null, broken: true };
}

function serializeXmp(doc) {
  const body = new XMLSerializer().serializeToString(doc.documentElement).replace(XML_FORBIDDEN, '');
  return Buffer.from(`<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>\n${body}\n<?xpacket end="w"?>`, 'utf8');
}

function writeXmp(pdfDoc, doc) {
  const dict = pdfDoc.newDictionary();
  dict.put('Type', pdfDoc.newName('Metadata'));
  dict.put('Subtype', pdfDoc.newName('XML'));
  getCatalog(pdfDoc).put('Metadata', pdfDoc.addStream(serializeXmp(doc), dict));
}

/** Nama properti khusus di namespace pdfx; seperti Acrobat, karakter yang tidak sah di XML ditulis ↂ + 4 digit heksa. */
function pdfxName(key) {
  const escape = (ch) => Array.from({ length: ch.length }, (_, u) => `ↂ${ch.charCodeAt(u).toString(16).padStart(4, '0').toUpperCase()}`).join('');
  return [...key].map((ch, i) => (/[\p{L}_]/u.test(ch) || (i > 0 && /[\p{Nd}.-]/u.test(ch)) ? ch : escape(ch))).join('');
}

/** Nilai yang dilihat pengguna: Info bila ada, kalau tidak XMP. */
function readMetadata(pdfDoc) {
  const info = readInfo(pdfDoc);
  const { doc, broken } = readXmp(pdfDoc);
  const meta = {};
  const outOfSync = [];
  for (const field of META_FIELDS) {
    const fromXmp = doc ? xmpValue(doc, field.xmp[0][0], field.xmp[0][1]) : '';
    meta[field.key] = info[field.info] || fromXmp || '';
    if (doc && (info[field.info] || '') !== fromXmp) outOfSync.push(field.key);
  }
  const xmpDate = (local) => {
    const date = doc ? new Date(xmpValue(doc, 'xmp', local) || NaN) : null;
    return date && !Number.isNaN(date.getTime()) ? date : null;
  };
  meta.creationDate = (parsePdfDate(info.CreationDate) || xmpDate('CreateDate'))?.toISOString() || null;
  meta.modDate = (parsePdfDate(info.ModDate) || xmpDate('ModifyDate'))?.toISOString() || null;
  meta.custom = Object.fromEntries(Object.entries(info).filter(([key]) => !STANDARD_INFO_KEYS.has(key)));
  return { meta, info, xmp: { present: Boolean(doc) || broken, broken, doc, outOfSync } };
}

// ---------------------------------------------------------------------------
// Tampilan awal & bahasa
// ---------------------------------------------------------------------------
const PAGE_MODES = { UseNone: 'none', UseOutlines: 'bookmarks', UseThumbs: 'thumbnails', FullScreen: 'fullscreen', UseOC: 'layers', UseAttachments: 'attachments' };
const PAGE_LAYOUTS = ['SinglePage', 'OneColumn', 'TwoColumnLeft', 'TwoColumnRight', 'TwoPageLeft', 'TwoPageRight'];
const VIEWER_FLAGS = { hideToolbar: 'HideToolbar', hideMenubar: 'HideMenubar', hideWindowUI: 'HideWindowUI', fitWindow: 'FitWindow', centerWindow: 'CenterWindow', displayDocTitle: 'DisplayDocTitle' };
const ZOOM_FITS = { 'fit-page': 'Fit', 'fit-width': 'FitH', 'fit-height': 'FitV', 'fit-visible': 'FitBH' };

const isTrue = (obj) => Boolean(obj && obj.isBoolean() && obj.asBoolean());

function pageIndexOf(pdfDoc, ref) {
  if (ref?.isNumber()) return ref.asNumber();
  const n = refNum(ref);
  if (!n) return -1;
  const total = pdfDoc.countPages();
  for (let i = 0; i < total; i++) if (refNum(pdfDoc.findPage(i)) === n) return i;
  return -1;
}

function readInitialView(pdfDoc) {
  const root = getCatalog(pdfDoc);
  const view = { pageMode: nameOf(root.get('PageMode')) || 'default', pageLayout: nameOf(root.get('PageLayout')) || 'default', openPage: 1, zoom: 'default' };
  const prefs = readDict(root.get('ViewerPreferences'));
  for (const [key, pdfKey] of Object.entries(VIEWER_FLAGS)) view[key] = isTrue(prefs?.get(pdfKey));
  let dest = readArray(root.get('OpenAction'));
  const action = readDict(root.get('OpenAction'));
  if (action) {
    view.openAction = nameOf(action.get('S'));
    dest = view.openAction === 'GoTo' ? readArray(action.get('D')) : null;
  }
  if (dest) {
    view.openPage = Math.max(0, pageIndexOf(pdfDoc, dest.get(0))) + 1;
    const kind = nameOf(dest.get(1));
    const zoom = dest.get(4);
    if (kind !== 'XYZ') view.zoom = Object.keys(ZOOM_FITS).find((k) => ZOOM_FITS[k] === kind) || { FitB: 'fit-page', FitBV: 'fit-height' }[kind] || 'default';
    else if (zoom.isNumber() && zoom.asNumber() > 0) view.zoom = Math.round(zoom.asNumber() * 100);
  }
  return view;
}

function applyInitialView(pdfDoc, view, warnings) {
  const root = getCatalog(pdfDoc);
  const setName = (key, value, allowed, label) => {
    if (value === null || value === '' || value === 'default') {
      root.delete(key);
      return;
    }
    const found = allowed.find((name) => name.toLowerCase() === String(value).toLowerCase());
    if (!found) throw new SecurityError('INVALID_VIEW', `${label} "${value}" tidak dikenali.`);
    root.put(key, pdfDoc.newName(found));
  };
  if (view.pageMode !== undefined) {
    const alias = Object.keys(PAGE_MODES).find((k) => PAGE_MODES[k] === String(view.pageMode).toLowerCase());
    setName('PageMode', alias || view.pageMode, Object.keys(PAGE_MODES), 'Panel awal');
  }
  if (view.pageLayout !== undefined) setName('PageLayout', view.pageLayout, PAGE_LAYOUTS, 'Tata letak halaman');

  const flags = Object.entries(VIEWER_FLAGS).filter(([key]) => view[key] !== undefined);
  if (flags.length) {
    let prefs = readDict(root.get('ViewerPreferences'));
    if (!prefs) {
      root.put('ViewerPreferences', pdfDoc.newDictionary());
      prefs = root.get('ViewerPreferences').resolve();
    }
    for (const [key, pdfKey] of flags) {
      if (view[key]) prefs.put(pdfKey, true);
      else prefs.delete(pdfKey);
    }
  }
  if (view.openPage === undefined && view.zoom === undefined) return;

  const before = readInitialView(pdfDoc);
  if (before.openAction && before.openAction !== 'GoTo') {
    warnings.push(`Tindakan otomatis saat dokumen dibuka (${before.openAction}) diganti dengan halaman dan zoom awal yang dipilih.`);
  }
  const total = pdfDoc.countPages();
  const pageNo = finiteOr(view.openPage, before.openPage);
  if (!Number.isInteger(pageNo) || pageNo < 1 || pageNo > total) throw new SecurityError('INVALID_VIEW', `Halaman awal harus antara 1 dan ${total}.`);
  const zoom = view.zoom === undefined ? before.zoom : view.zoom === 'actual-size' ? 100 : view.zoom;
  const isDefault = zoom === null || zoom === '' || zoom === 'default';
  const percent = finiteOr(zoom, 0);
  if (!isDefault && !ZOOM_FITS[zoom] && !(percent >= 1 && percent <= 6400)) {
    throw new SecurityError('INVALID_VIEW', 'Zoom awal tidak dikenali. Pakai persen (1 sampai 6400), "fit-page", atau "fit-width".');
  }
  if (isDefault && pageNo === 1) {
    root.delete('OpenAction');
    return;
  }
  const dest = pdfDoc.newArray();
  dest.push(pdfDoc.findPage(pageNo - 1));
  dest.push(pdfDoc.newName(ZOOM_FITS[zoom] || 'XYZ'));
  if (!ZOOM_FITS[zoom]) {
    dest.push(pdfDoc.newNull());
    dest.push(pdfDoc.newNull());
    dest.push(isDefault ? pdfDoc.newNull() : percent / 100);
  } else if (zoom !== 'fit-page') {
    dest.push(pdfDoc.newNull());
  }
  root.put('OpenAction', dest);
}

/**
 * Ubah metadata, tampilan awal, dan bahasa; atau (mode 'sanitize') bersihkan data tersembunyi.
 * @param {object} payload
 *   filePath, password, outputPath, mode: 'update' | 'sanitize',
 *   metadata: { title, author, subject, keywords, creator, producer, creationDate?, custom?: { Kunci: 'nilai' | null } }
 *     (kunci yang tidak disebut tidak berubah; nilai kosong menghapus)
 *   initialView: { pageMode, pageLayout, openPage, zoom, hideToolbar, hideMenubar, hideWindowUI, fitWindow, centerWindow, displayDocTitle }
 *   language: 'id-ID' (kosong = hapus)
 *   categories: khusus mode 'sanitize', lihat sanitizePdf(); bawaannya semua yang tidak terlihat di halaman
 */
async function editMetadata(payload = {}, onProgress = null) {
  const { filePath, password = '', mode = 'update', outputPath = null, initialView = null, language } = payload;
  if (mode === 'sanitize') {
    const result = await sanitizePdf({ filePath, password, outputPath, categories: payload.categories || 'hidden' }, onProgress);
    return result.ok ? { ...result, metadata: Object.fromEntries(META_FIELDS.map((f) => [f.key, ''])) } : result;
  }
  const metadata = payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {};
  let pdfDoc = null;
  try {
    if (mode !== 'update') throw new SecurityError('INVALID_MODE', 'Pilihan proses metadata tidak dikenali.');
    const mupdf = await getMuPDF();
    onProgress?.({ current: 0, total: 2, stage: 'metadata', message: 'Memperbarui metadata…' });
    pdfDoc = openSource(mupdf, filePath, password);
    const warnings = sourceWarnings(pdfDoc);
    const { meta, info, xmp } = readMetadata(pdfDoc);
    const now = new Date();

    const clean = (value) => String(value ?? '').replace(/\r\n?/g, '\n').replace(XML_FORBIDDEN, '');
    const next = { ...info };
    for (const field of META_FIELDS) next[field.info] = field.key in metadata ? clean(metadata[field.key]) : meta[field.key];
    if (metadata.creationDate !== undefined) {
      const date = metadata.creationDate ? new Date(metadata.creationDate) : null;
      if (date && Number.isNaN(date.getTime())) throw new SecurityError('INVALID_DATE', 'Tanggal pembuatan tidak dikenali.');
      next.CreationDate = date ? core.pdfDate(date) : '';
    }
    next.ModDate = core.pdfDate(now);
    const customChanges = [];
    for (const [rawKey, value] of Object.entries(metadata.custom || {})) {
      const key = rawKey.trim();
      if (!key) continue;
      if (STANDARD_INFO_KEYS.has(key)) throw new SecurityError('INVALID_KEY', `"${key}" adalah kolom standar. Ubah lewat kolomnya, bukan lewat properti khusus.`);
      if (Buffer.byteLength(key) > 120 || clean(key) !== key) throw new SecurityError('INVALID_KEY', `Nama properti khusus "${key.slice(0, 40)}" terlalu panjang atau memuat karakter terlarang.`);
      next[key] = value === null ? '' : clean(value);
      customChanges.push([key, next[key]]);
    }

    const root = getCatalog(pdfDoc);
    let dict = readDict(pdfDoc.getTrailer().get('Info'));
    if (!dict) {
      // Objek dibuat dulu, baru trailer diambil: perubahan pertama membuat MuPDF berganti trailer, dan yang
      // lama tidak ikut tersimpan.
      const added = pdfDoc.addObject(pdfDoc.newDictionary());
      pdfDoc.getTrailer().put('Info', added);
      dict = added.resolve();
    }
    root.delete('Info');
    for (const [key, value] of Object.entries(next)) {
      if (value === info[key] && !dict.get(key).isNull()) continue;
      if (value === '') dict.delete(key);
      else dict.put(key, key === 'Trapped' ? pdfDoc.newName(value) : pdfDoc.newString(value));
    }

    if (xmp.broken) warnings.push('Metadata XMP lama rusak dan tidak bisa dibaca, jadi dibuat ulang dari properti dokumen.');
    const doc = xmp.doc || parseXml(EMPTY_XMP);
    for (const field of META_FIELDS) {
      const wanted = next[field.info];
      for (const [prefix, local, kind] of field.xmp) {
        const current = xmpValue(doc, prefix, local);
        const same = kind === 'Bag' ? splitKeywords(current).join() === splitKeywords(wanted).join() : current === wanted;
        if (!same) setXmpValue(doc, prefix, local, kind, wanted);
      }
    }
    for (const [key, value] of customChanges) setXmpValue(doc, 'pdfx', pdfxName(key), '', value);
    if (customChanges.some(([, value]) => value) && xmpValue(doc, 'pdfaid', 'part')) {
      warnings.push('Dokumen ini berstandar PDF/A. Properti khusus bisa membuatnya tidak lagi memenuhi standar; periksa dengan Validasi PDF/A.');
    }
    const created = parsePdfDate(next.CreationDate);
    if (created || metadata.creationDate !== undefined) setXmpValue(doc, 'xmp', 'CreateDate', '', created ? formatXmpDate(created) : '');
    for (const local of ['ModifyDate', 'MetadataDate']) setXmpValue(doc, 'xmp', local, '', formatXmpDate(now));
    if (xmpValue(doc, 'xmpMM', 'InstanceID')) setXmpValue(doc, 'xmpMM', 'InstanceID', '', `uuid:${crypto.randomUUID()}`);
    writeXmp(pdfDoc, doc);

    if (initialView) applyInitialView(pdfDoc, initialView, warnings);
    if (language !== undefined) {
      const tag = String(language || '').trim();
      if (tag && !/^[a-z]{2,8}(-[a-z0-9]{1,8})*$/i.test(tag)) throw new SecurityError('INVALID_LANGUAGE', `Kode bahasa "${tag}" tidak dikenali. Contoh yang benar: id-ID, en-US.`);
      if (tag) root.put('Lang', pdfDoc.newString(tag));
      else root.delete('Lang');
    }

    const { saved, warnings: saveWarnings, verdict } = saveVerified(mupdf, pdfDoc, {
      filePath, outputPath, password, suffix: '_metadata',
      verify: (check) => {
        const after = readMetadata(check);
        const same = (a, b) => String(a || '').trim() === String(b || '').trim();
        const synced = (f) => same(after.info[f.info], next[f.info]) && same(xmpValue(after.xmp.doc, f.xmp[0][0], f.xmp[0][1]), next[f.info]);
        if (!META_FIELDS.every(synced) || !customChanges.every(([key, value]) => same(after.info[key], value))) {
          throw new SecurityError('VERIFY_FAILED', 'Metadata tidak tersimpan dengan benar. File tidak ditulis.');
        }
        return { metadata: after.meta, initialView: readInitialView(check), language: stringOf(getCatalog(check).get('Lang')) };
      },
    });
    onProgress?.({ current: 2, total: 2, stage: 'done', message: 'Selesai' });
    return finish({ ok: true, ...saved, ...verdict }, [...warnings, ...saveWarnings]);
  } catch (err) {
    return fail(err, 'Gagal memperbarui metadata PDF. File mungkin rusak.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 7. PROPERTI DOKUMEN
// ============================================================================
const PAPER_SIZES = [
  ['A0', 841, 1189], ['A1', 594, 841], ['A2', 420, 594], ['A3', 297, 420], ['A4', 210, 297], ['A5', 148, 210], ['A6', 105, 148],
  ['B4', 250, 353], ['B5', 176, 250], ['F4 / Folio', 215, 330], ['Letter', 215.9, 279.4], ['Legal', 215.9, 355.6], ['Tabloid', 279.4, 431.8],
];

function describePaper(widthMm, heightMm) {
  const [short, long] = [Math.min(widthMm, heightMm), Math.max(widthMm, heightMm)];
  const hit = PAPER_SIZES.find(([, a, b]) => Math.abs(a - short) <= 1.5 && Math.abs(b - long) <= 1.5);
  const orientation = Math.abs(widthMm - heightMm) < 1 ? '' : widthMm > heightMm ? ' lanskap' : ' potret';
  return `${hit ? hit[0] : 'Khusus'}${orientation}`;
}

/** [0,1,2,5] → "1-3, 6" */
function compactPages(indices) {
  const parts = [];
  for (let i = 0; i < indices.length; i++) {
    const start = indices[i];
    while (i + 1 < indices.length && indices[i + 1] === indices[i] + 1) i++;
    parts.push(start === indices[i] ? `${start + 1}` : `${start + 1}-${indices[i] + 1}`);
  }
  return parts.join(', ');
}

function readNumbers(obj) {
  const arr = readArray(obj);
  if (!arr) return null;
  const out = [];
  for (let i = 0; i < arr.length; i++) out.push(arr.get(i).isNumber() ? arr.get(i).asNumber() : NaN);
  return out.every(Number.isFinite) ? out : null;
}

/** Ukuran halaman seperti yang tampil (CropBox, rotasi, UserUnit) langsung dari kamus, tanpa memuat halaman. */
function pageDisplaySize(pageObj) {
  const media = readNumbers(pageObj.getInheritable('MediaBox')) || [0, 0, 612, 792];
  const crop = readNumbers(pageObj.getInheritable('CropBox')) || media;
  const span = (box, i) => [Math.min(box[i], box[i + 2]), Math.max(box[i], box[i + 2])];
  const overlap = (i) => Math.min(span(crop, i)[1], span(media, i)[1]) - Math.max(span(crop, i)[0], span(media, i)[0]);
  let [w, h] = [overlap(0), overlap(1)];
  if (!(w > 0 && h > 0)) [w, h] = [span(media, 0)[1] - span(media, 0)[0], span(media, 1)[1] - span(media, 1)[0]];
  const unit = pageObj.get('UserUnit').isNumber() ? pageObj.get('UserUnit').asNumber() : 1;
  const rotate = pageObj.getInheritable('Rotate');
  const turned = rotate.isNumber() && Math.abs(rotate.asNumber() / 90) % 2 === 1;
  return turned ? [h * unit, w * unit] : [w * unit, h * unit];
}

function describeFont(font) {
  const subtype = nameOf(font.get('Subtype'));
  let dict = font;
  let type = { Type1: 'Type 1', MMType1: 'Type 1 (MM)', TrueType: 'TrueType', Type3: 'Type 3' }[subtype] || subtype || 'Tidak dikenal';
  if (subtype === 'Type0') {
    dict = readDict(readArray(font.get('DescendantFonts'))?.get(0)) || font;
    type = nameOf(dict.get('Subtype')) === 'CIDFontType2' ? 'TrueType (CID)' : 'Type 1 (CID)';
  }
  const descriptor = readDict(dict.get('FontDescriptor'));
  const file3 = descriptor?.get('FontFile3');
  if (file3 && !file3.isNull() && nameOf(file3.resolve().get('Subtype')) === 'OpenType') type = type.replace(/^(TrueType|Type 1)/, 'OpenType');
  const rawName = nameOf(font.get('BaseFont')) || nameOf(descriptor?.get('FontName')) || nameOf(font.get('Name')) || 'Tanpa nama';
  const enc = font.get('Encoding');
  const encodingName = nameOf(enc) || (enc.isNull() ? 'none' : 'custom');
  return {
    name: rawName.replace(/^[A-Z]{6}\+/, ''),
    type,
    embedded: subtype === 'Type3' || Boolean(descriptor && ['FontFile', 'FontFile2', 'FontFile3'].some((k) => !descriptor.get(k).isNull())),
    subset: /^[A-Z]{6}\+/.test(rawName),
    encoding: { WinAnsiEncoding: 'Ansi', MacRomanEncoding: 'Mac Roman', custom: 'Khusus', none: 'Bawaan font' }[encodingName] || encodingName,
  };
}

/** Font yang dipakai tiap halaman, termasuk di dalam form XObject, pola, anotasi, dan Type 3. */
function listFonts(pdfDoc) {
  const fonts = new Map(); // kunci font → { info, pages }
  const cache = new Map(); // nomor objek pemilik Resources → Set kunci font
  let inline = 0;
  const inResources = (res, trail) => {
    const found = new Set();
    const visitOwner = (ref) => {
      const id = refNum(ref);
      if (!ref || ref.isNull() || (id && trail.has(id))) return;
      if (!cache.has(id)) {
        const sub = readDict(ref.resolve().get('Resources'));
        const inner = sub ? inResources(sub, id ? new Set(trail).add(id) : trail) : new Set();
        if (!id) {
          inner.forEach((k) => found.add(k));
          return;
        }
        cache.set(id, inner);
      }
      cache.get(id).forEach((k) => found.add(k));
    };
    readDict(res.get('Font'))?.forEach((ref) => {
      const font = readDict(ref);
      if (!font) return;
      const key = refNum(ref) || `langsung-${++inline}`;
      if (!fonts.has(key)) fonts.set(key, { info: describeFont(font), pages: new Set() });
      found.add(key);
      if (nameOf(font.get('Subtype')) === 'Type3') visitOwner(ref);
    });
    for (const kind of ['XObject', 'Pattern']) readDict(res.get(kind))?.forEach((ref) => visitOwner(ref));
    return found;
  };
  const shared = new Map();
  core.forEachPageObject(pdfDoc, (page, index) => {
    const used = new Set();
    const resRef = page.getInheritable('Resources');
    const res = readDict(resRef);
    if (res) {
      const id = refNum(resRef);
      if (!id || !shared.has(id)) {
        const set = inResources(res, new Set());
        if (id) shared.set(id, set);
        set.forEach((k) => used.add(k));
      } else {
        shared.get(id).forEach((k) => used.add(k));
      }
    }
    forEachAppearance(page, (stream) => {
      const sub = readDict(stream.resolve().get('Resources'));
      if (sub) inResources(sub, new Set()).forEach((k) => used.add(k));
    });
    used.forEach((k) => fonts.get(k).pages.add(index));
  });
  const merged = new Map();
  for (const { info, pages } of fonts.values()) {
    const key = JSON.stringify(info);
    if (!merged.has(key)) merged.set(key, { ...info, pages: new Set() });
    pages.forEach((p) => merged.get(key).pages.add(p));
  }
  return [...merged.values()]
    .map((f) => ({ ...f, pages: compactPages([...f.pages].sort((a, b) => a - b)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Kunjungi anotasi halaman sebagai kamus PDF (tidak memuat halaman, jadi tidak mengubah apa pun). */
function forEachAnnot(pageObj, fn) {
  const annots = readArray(pageObj.get('Annots'));
  for (let i = 0; annots && i < annots.length; i++) {
    const ref = annots.get(i);
    const annot = readDict(ref);
    if (annot) fn(annot, ref, i);
  }
}

/** Setiap stream tampilan (AP N/R/D beserta variasi keadaannya): fn(stream, pemilik, kunci, anotasi). */
function forEachAppearance(pageObj, fn) {
  forEachAnnot(pageObj, (annot) => forEachAnnotAppearance(annot, fn));
}

function forEachAnnotAppearance(annot, fn) {
  const ap = readDict(annot.get('AP'));
  for (const key of ['N', 'R', 'D']) {
    const entry = ap?.get(key);
    if (!entry || entry.isNull()) continue;
    if (entry.isStream()) {
      fn(entry, ap, key, annot);
      continue;
    }
    const states = readDict(entry);
    const names = [];
    states?.forEach((v, k) => names.push([k, v]));
    for (const [k, v] of names) if (v.isStream()) fn(v, states, k, annot);
  }
}

/** Semua kolom formulir (simpul daun) beserta jenis warisannya. Mengembalikan kamus AcroForm. */
function forEachField(pdfDoc, fn) {
  const form = readDict(getCatalog(pdfDoc).get('AcroForm'));
  const seen = new Set();
  const visit = (ref, inherited, depth) => {
    const id = refNum(ref);
    if (depth > 40 || (id && seen.has(id))) return;
    if (id) seen.add(id);
    const field = readDict(ref);
    if (!field) return;
    const type = nameOf(field.get('FT')) || inherited;
    const kids = readArray(field.get('Kids'));
    const children = [];
    for (let i = 0; kids && i < kids.length; i++) {
      const kid = readDict(kids.get(i));
      if (kid && !kid.get('T').isNull()) children.push(kids.get(i));
    }
    if (children.length) children.forEach((k) => visit(k, type, depth + 1));
    else fn(field, type, ref);
  };
  const fields = readArray(form?.get('Fields'));
  for (let i = 0; fields && i < fields.length; i++) visit(fields.get(i), '', 0);
  return form;
}

const COMMENT_TYPES = new Set([
  'Text', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Stamp', 'Caret', 'Ink', 'Popup', 'Redact',
]);

function isLinearized(head, size) {
  const at = head.indexOf('/Linearized');
  const length = at < 0 ? null : /\/L\s+(\d+)/.exec(head.slice(Math.max(0, at - 200), at + 400));
  return Boolean(length) && Number(length[1]) === size; // file yang ditambahi setelahnya bukan lagi "tampilan web cepat"
}

function countOutline(pdfDoc) {
  const seen = new Set();
  const count = (first, depth) => {
    let total = 0;
    for (let item = first; item && !item.isNull() && depth < 100; ) {
      const id = refNum(item);
      const dict = readDict(item);
      if (!dict || (id && seen.has(id))) break;
      if (id) seen.add(id);
      total += 1 + count(dict.get('First'), depth + 1);
      item = dict.get('Next');
    }
    return total;
  };
  return count(readDict(getCatalog(pdfDoc).get('Outlines'))?.get('First'), 0);
}

const actionType = (obj) => nameOf(readDict(obj)?.get('S'));

function hasScript(owner) {
  let hit = actionType(owner.get('A')) === 'JavaScript';
  readDict(owner.get('AA'))?.forEach((a) => {
    hit = hit || actionType(a) === 'JavaScript';
  });
  return hit;
}

/**
 * Semua yang ditampilkan Acrobat di File > Properties.
 * @param {{filePath:string, password?:string}} payload
 */
async function getDocumentProperties(payload = {}) {
  const { filePath, password = '' } = payload;
  let pdfDoc = null;
  let probe = null;
  let source = null;
  let stream = null;
  try {
    const mupdf = await getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password, { fromDisk: true });
    source = new DiskSource(filePath);
    stream = new mupdf.Stream(source);
    const stat = fs.statSync(filePath);
    const root = getCatalog(pdfDoc);
    const { meta, xmp } = readMetadata(pdfDoc);
    const { custom, ...basic } = meta;

    const sizes = new Map();
    const counts = { comments: 0, links: 0, scripts: 0 };
    const files = new Map(); // berkas lampiran → nama; satu berkas bisa dirujuk dari beberapa tempat
    const addFile = (ref) => {
      const spec = readDict(ref);
      if (readDict(spec?.get('EF'))) files.set(refNum(ref) || `langsung ${files.size}`, path.win32.basename(stringOf(spec.get('UF')) || stringOf(spec.get('F')) || 'lampiran'));
    };
    core.forEachPageObject(pdfDoc, (page, index) => {
      const [w, h] = pageDisplaySize(page);
      const key = `${w.toFixed(1)}x${h.toFixed(1)}`;
      if (!sizes.has(key)) sizes.set(key, { w, h, pages: [] });
      sizes.get(key).pages.push(index);
      if (hasScript(page)) counts.scripts++;
      forEachAnnot(page, (annot) => {
        const subtype = nameOf(annot.get('Subtype'));
        if (subtype === 'Link') counts.links++;
        else if (subtype === 'FileAttachment') addFile(annot.get('FS'));
        else if (COMMENT_TYPES.has(subtype) && subtype !== 'Popup') counts.comments++;
        if (hasScript(annot)) counts.scripts++;
      });
    });
    const mm = (pt) => +((pt * 25.4) / 72).toFixed(1);
    const pageSizes = [...sizes.values()].map(({ w, h, pages }) => ({
      label: describePaper(mm(w), mm(h)), widthPt: +w.toFixed(2), heightPt: +h.toFixed(2), widthMm: mm(w), heightMm: mm(h), count: pages.length, pages: compactPages(pages),
    }));

    const encrypted = core.isEncrypted(pdfDoc);
    probe = mupdf.Document.openDocument(stream, 'application/pdf').asPDF(); // belum diberi password
    const needsOpenPassword = Boolean(probe.needsPassword());
    const access = encrypted ? authenticate(probe, password) : 0;
    const permissions = readPermissions(pdfDoc);
    const metadataFlag = readDict(pdfDoc.getTrailer().get('Encrypt'))?.get('EncryptMetadata');

    const fieldTypes = { Tx: 0, Btn: 0, Ch: 0, Sig: 0 };
    let signatures = 0;
    const form = forEachField(pdfDoc, (field, type) => {
      if (type in fieldTypes) fieldTypes[type]++;
      if (type === 'Sig' && !field.get('V').isNull()) signatures++;
      if (hasScript(field) && field.get('Subtype').isNull()) counts.scripts++;
    });
    if (actionType(root.get('OpenAction')) === 'JavaScript') counts.scripts++;
    if (hasScript(root)) counts.scripts++;
    const names = readDict(root.get('Names'));
    readNameTree(names?.get('EmbeddedFiles')).forEach(({ value }) => addFile(value));
    arrayItems(root.get('AF')).forEach(addFile);

    const standards = [];
    const xmpPart = (prefix) => (xmp.doc ? xmpValue(xmp.doc, prefix, 'part') : '');
    if (xmpPart('pdfaid')) standards.push(`PDF/A-${xmpPart('pdfaid')}${xmpValue(xmp.doc, 'pdfaid', 'conformance').toLowerCase()}`);
    if (xmpPart('pdfuaid')) standards.push(`PDF/UA-${xmpPart('pdfuaid')}`);
    if (custom.GTS_PDFXVersion) standards.push(custom.GTS_PDFXVersion);
    const extension = readDict(readDict(root.get('Extensions'))?.get('ADBE'))?.get('ExtensionLevel');

    const properties = {
      ok: true,
      filePath,
      fileName: path.basename(filePath),
      folder: path.dirname(filePath),
      fileSize: source.stat.size,
      fileCreatedAt: stat.birthtime.toISOString(),
      fileModifiedAt: stat.mtime.toISOString(),
      pdfVersion: (pdfDoc.getMetaData('format') || '').replace(/^PDF\s*/i, '') || null,
      adobeExtensionLevel: extension?.isNumber() ? extension.asNumber() : null,
      pageCount: pdfDoc.countPages(),
      pageSizes,
      metadata: basic,
      customProperties: custom,
      xmp: { present: xmp.present, broken: xmp.broken, outOfSync: xmp.outOfSync },
      security: {
        encrypted,
        method: baseEngine.formatEncryptionLabel(pdfDoc.getMetaData('encryption')),
        needsOpenPassword,
        openedAs: !encrypted ? 'none' : access & 4 ? 'owner' : 'user',
        restricted: encrypted && Object.values(permissions).some((allowed) => !allowed),
        metadataEncrypted: encrypted && !(metadataFlag?.isBoolean() && !metadataFlag.asBoolean()),
        printing: !permissions.print ? 'none' : permissions.printHighQuality ? 'high' : 'low',
        permissions,
      },
      tagged: isTrue(readDict(root.get('MarkInfo'))?.get('Marked')) && Boolean(readDict(root.get('StructTreeRoot'))),
      fastWebView: isLinearized(source.head(1024).toString('latin1'), source.stat.size),
      language: stringOf(root.get('Lang')) || null,
      initialView: readInitialView(pdfDoc),
      standards,
      fonts: listFonts(pdfDoc),
      contents: {
        signatures,
        signatureFields: fieldTypes.Sig,
        formFields: fieldTypes.Tx + fieldTypes.Btn + fieldTypes.Ch + fieldTypes.Sig,
        xfaForm: Boolean(form && !form.get('XFA').isNull()),
        attachments: files.size,
        attachmentNames: [...files.values()],
        portfolio: Boolean(readDict(root.get('Collection'))),
        javascript: readNameTree(names?.get('JavaScript')).length + counts.scripts,
        layers: readArray(readDict(root.get('OCProperties'))?.get('OCGs'))?.length || 0,
        bookmarks: countOutline(pdfDoc),
        comments: counts.comments,
        links: counts.links,
      },
    };
    const warnings = sourceWarnings(pdfDoc);
    [pdfDoc, source].forEach(core.confirmRead);
    return finish(properties, warnings);
  } catch (err) {
    return fail(err, 'Gagal membaca properti dokumen. File mungkin rusak.');
  } finally {
    destroyQuietly(probe, stream, pdfDoc);
    source?.close();
  }
}

// ============================================================================
// 8. MENYUNTING ISI HALAMAN
//
// MuPDF menghapus huruf dengan tepat, tetapi tidak menyentuh garis vektor yang hanya sebagian tertutup,
// menghapus kotak pembatas (bukan bentuk aslinya) pada gambar miring, dan mengubah JPEG menjadi data mentah
// yang berkali-kali lebih besar. Karena itu gambar dan garis diproses di sini, langsung di content stream.
// ============================================================================
const OPERAND_WORDS = new Set(['true', 'false', 'null']);
const INLINE_KEYS = {
  BPC: 'BitsPerComponent', CS: 'ColorSpace', D: 'Decode', DP: 'DecodeParms', F: 'Filter', H: 'Height', IM: 'ImageMask', I: 'Interpolate', W: 'Width', L: 'Length',
};
const INLINE_NAMES = {
  '/G': '/DeviceGray', '/RGB': '/DeviceRGB', '/CMYK': '/DeviceCMYK', '/I': '/Indexed', '/AHx': '/ASCIIHexDecode', '/A85': '/ASCII85Decode',
  '/LZW': '/LZWDecode', '/Fl': '/FlateDecode', '/RL': '/RunLengthDecode', '/CCF': '/CCITTFaxDecode', '/DCT': '/DCTDecode',
};

/** BI … ID <data> EI. Panjang data tidak ditulis di PDF 1.x, jadi EI dicari dan diperiksa kewajarannya. */
function readInlineImage(buf, pos) {
  const dict = new Map();
  let at = pos;
  for (;;) {
    const key = readToken(buf, at);
    if (key.type === 'eof') return { dict, data: Buffer.alloc(0), end: buf.length };
    at = key.end;
    if (key.type === 'word' && key.value === 'ID') break;
    if (key.type !== 'name') continue;
    const [value, after] = parsePdfValue(buf, at);
    const name = INLINE_KEYS[key.value] || key.value;
    const expand = (v) => (Array.isArray(v) ? v.map(expand) : INLINE_NAMES[v] || v);
    dict.set(name, name === 'ColorSpace' || name === 'Filter' ? expand(value) : value);
    at = after;
  }
  if (buf[at] === 13 && buf[at + 1] === 10) at += 2;
  else if (CHAR_CLASS[buf[at]] === CHAR_SPACE) at++;
  const start = at;
  let known = Number(dict.get('Length'));
  if (!dict.has('Length') && !dict.has('Filter')) {
    const mask = dict.get('ImageMask') === 'true';
    const n = mask ? 1 : { '/DeviceGray': 1, '/DeviceRGB': 3, '/DeviceCMYK': 4 }[dict.get('ColorSpace')] || (Array.isArray(dict.get('ColorSpace')) ? 1 : NaN);
    known = Math.ceil((Number(dict.get('Width')) * n * (mask ? 1 : Number(dict.get('BitsPerComponent') || 8))) / 8) * Number(dict.get('Height'));
  }
  const from = known > 0 && start + known <= buf.length ? start + known : start;
  for (let i = from; i < buf.length - 1; i++) {
    if (buf[i] !== 0x45 || buf[i + 1] !== 0x49) continue;
    if (i > from && CHAR_CLASS[buf[i - 1]] === 0) continue;
    if (i + 2 < buf.length && CHAR_CLASS[buf[i + 2]] === 0) continue;
    let text = true;
    for (let k = i + 2; k < Math.min(buf.length, i + 14); k++) if (buf[k] > 126 || (buf[k] < 32 && CHAR_CLASS[buf[k]] !== CHAR_SPACE)) text = false;
    if (text) return { dict, data: buf.subarray(start, from > start ? from : i), end: i + 2 };
  }
  return { dict, data: buf.subarray(start), end: buf.length };
}

/** Panggil fn({ op, args, start, end, image? }) untuk tiap operator. `args` = token operan, `start` = awal operan pertama. */
function eachOperator(buf, fn) {
  let args = [];
  let start = -1;
  let pos = 0;
  for (;;) {
    const tok = readToken(buf, pos);
    if (tok.type === 'eof') return;
    pos = tok.end;
    if (start < 0) start = tok.start;
    if (tok.type !== 'word' || OPERAND_WORDS.has(tok.value)) {
      args.push(tok);
      continue;
    }
    if (tok.value === 'BI') {
      const image = readInlineImage(buf, pos);
      pos = image.end;
      fn({ op: 'BI', args, start, end: pos, image });
    } else {
      fn({ op: tok.value, args, start, end: pos });
    }
    args = [];
    start = -1;
  }
}

/** Salin isi asli apa adanya kecuali rentang yang diganti. */
class StreamEditor {
  constructor(buf) {
    this.buf = buf;
    this.edits = [];
  }

  get changed() {
    return this.edits.length > 0;
  }

  replace(start, end, text) {
    this.edits.push({ start, end, text });
  }

  finish() {
    const parts = [];
    let at = 0;
    for (const { start, end, text } of this.edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
      if (start < at) continue; // sudah termasuk penggantian sebelumnya
      parts.push(this.buf.subarray(at, start), Buffer.from(` ${text} `, 'latin1'));
      at = end;
    }
    return Buffer.concat([...parts, this.buf.subarray(at)]);
  }
}

/** Isi halaman sebagai satu stream (larik Contents digabung; batas antar-potongan selalu batas token). */
function readPageContent(pageObj) {
  const contents = pageObj.get('Contents');
  const list = readArray(contents);
  if (!list) return streamBytes(contents) || Buffer.alloc(0);
  const parts = [];
  for (let i = 0; i < list.length; i++) {
    const bytes = streamBytes(list.get(i));
    if (bytes) parts.push(bytes, Buffer.from('\n'));
  }
  return Buffer.concat(parts);
}

function writePageContent(pdfDoc, pageObj, bytes) {
  pageObj.put('Contents', pdfDoc.addStream(bytes, {}));
}

/** Salinan Resources milik sendiri: halaman atau form lain yang berbagi kamus yang sama tidak ikut berubah. */
function privateResources(pdfDoc, holder, source) {
  const own = pdfDoc.newDictionary();
  readDict(source)?.forEach((value, key) => own.put(key, value));
  for (const kind of PRUNED_RESOURCES) {
    const sub = readDict(own.get(kind));
    if (!sub) continue;
    const copy = pdfDoc.newDictionary();
    sub.forEach((value, key) => copy.put(key, value));
    own.put(kind, copy);
  }
  holder.put('Resources', own);
  return holder.get('Resources').resolve();
}

function freshName(dict, prefix) {
  let n = 1;
  while (!dict.get(`${prefix}${n}`).isNull()) n++;
  return `${prefix}${n}`;
}

// ---------------------------------------------------------------------------
// Teks pengganti
//
// ActualText, Alt, dan E menyebut isi dengan kata-kata: itulah yang disalin, dicari, dan dibacakan pembaca layar.
// Tempatnya bisa di tanda isi (BDC … EMC), di daftar properti bernama, atau di pohon struktur, dan semuanya tetap ada
// walau huruf atau gambarnya sudah dihapus.
// ---------------------------------------------------------------------------
const TAG_TEXT = ['ActualText', 'Alt', 'E'];

/** Operan BDC atau DP: { map, end } untuk kamus sebaris, { ref, dict } untuk daftar bernama. mcid -1 = tidak ada. */
function readTag(bytes, getResources, operand) {
  if (operand?.type === '<<') {
    const [map, end] = parsePdfValue(bytes, operand.start);
    return { map, end, mcid: Number(map.get('MCID') ?? -1) };
  }
  const ref = operand?.type === 'name' ? readDict(getResources().get('Properties'))?.get(operand.value) : null;
  const dict = readDict(ref);
  return { ref, dict, mcid: dict?.get('MCID').isNumber() ? dict.get('MCID').asNumber() : -1 };
}

function numberTreeGet(node, key, depth = 0) {
  const dict = readDict(node);
  if (!dict || depth > 40) return null;
  const nums = arrayItems(dict.get('Nums'));
  for (let i = 0; i + 1 < nums.length; i += 2) if (nums[i].isNumber() && nums[i].asNumber() === key) return nums[i + 1];
  for (const kid of arrayItems(dict.get('Kids'))) {
    const limits = readNumbers(readDict(kid)?.get('Limits'));
    if (limits?.length === 2 && (key < limits[0] || key > limits[1])) continue;
    const found = numberTreeGet(kid, key, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Elemen struktur untuk isi bertanda nomor `mcid` di halaman atau form `holder`; tanpa mcid: untuk objek itu sendiri. */
function structElement(pdfDoc, holder, mcid = null) {
  const tree = readDict(getCatalog(pdfDoc).get('StructTreeRoot'));
  const key = holder.get(mcid === null ? 'StructParent' : 'StructParents');
  if (!tree || !key.isNumber()) return null;
  const entry = numberTreeGet(tree.get('ParentTree'), key.asNumber());
  if (mcid === null) return readDict(entry);
  const list = readArray(entry);
  return list && mcid >= 0 && mcid < list.length ? readDict(list.get(mcid)) : null;
}

/** Buang teks pengganti dari sebuah elemen struktur dan induk-induknya: induk bisa menyebut isi yang sama. */
function dropElementText(element, keys) {
  for (let node = element, depth = 0; node && depth < 40; node = readDict(node.get('P')), depth++) {
    for (const key of keys) if (!node.get(key).isNull()) node.delete(key);
  }
}

/**
 * Buang teks pengganti dari satu tanda isi, di content stream maupun di pohon struktur. Daftar bernama bisa dipakai
 * halaman lain, jadi yang diubah salinannya; aslinya dihapus deleteRetired() bila tidak ada lagi yang memakainya.
 */
function stripTag(env, editor, { bytes, getResources, holder, operand, keys }) {
  if (!operand || !keys.length) return;
  const { map, end, ref, dict, mcid } = readTag(bytes, getResources, operand);
  if (map && keys.filter((key) => map.delete(key)).length) editor.replace(operand.start, end, writePdfValue(map, hexString));
  if (dict && keys.some((key) => !dict.get(key).isNull())) {
    const lists = readDict(getResources(true).get('Properties'));
    const copy = env.pdfDoc.newDictionary();
    dict.forEach((value, key) => !keys.includes(key) && copy.put(key, value));
    const name = freshName(lists, 'PSTanda');
    lists.put(name, copy);
    editor.replace(operand.start, operand.end, `/${name}`);
    if (refNum(ref)) env.retired.add(refNum(ref));
  }
  if (mcid >= 0) dropElementText(structElement(env.pdfDoc, holder, mcid), keys);
}

/** Daftar properti yang memuat teks pengganti dijadikan objek sendiri, supaya bisa dihapus begitu tidak lagi dipakai. */
function detachTagLists(pdfDoc) {
  forEachDict(pdfDoc, (dict) => {
    const lists = readDict(dict.get('Properties'));
    const direct = [];
    lists?.forEach((value, name) => !value.isIndirect() && value.isDictionary() && TAG_TEXT.some((key) => !value.get(key).isNull()) && direct.push([name, value]));
    for (const [name, value] of direct) lists.put(name, pdfDoc.addObject(value));
  });
}

function toPdfObject(pdfDoc, value) {
  if (Buffer.isBuffer(value)) return pdfDoc.newByteString(value);
  if (Array.isArray(value)) {
    const list = pdfDoc.newArray();
    value.forEach((v) => list.push(toPdfObject(pdfDoc, v)));
    return list;
  }
  if (value instanceof Map) {
    const dict = pdfDoc.newDictionary();
    value.forEach((v, k) => dict.put(k, toPdfObject(pdfDoc, v)));
    return dict;
  }
  if (value.startsWith('/')) return pdfDoc.newName(readToken(Buffer.from(value, 'latin1'), 0).value);
  if (value === 'true' || value === 'false') return pdfDoc.newBoolean(value === 'true');
  const ref = /^(\d+) \d+ R$/.exec(value);
  if (ref) return pdfDoc.newIndirect(Number(ref[1]));
  const n = Number(value);
  return Number.isFinite(n) ? (Number.isInteger(n) ? pdfDoc.newInteger(n) : pdfDoc.newReal(n)) : pdfDoc.newNull();
}

// ---------------------------------------------------------------------------
// Geometri: semua "tanda" berupa poligon cembung berlawanan arah jarum jam di ruang halaman PDF
// ---------------------------------------------------------------------------
const IDENTITY = [1, 0, 0, 1, 0, 0];
const FAR = 2e4; // pt; lebih besar daripada halaman terbesar yang mungkin
const multiply = (a, b) => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];
const transform = (m, [x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

function invertMatrix(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

function boundsOf(points) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
}

const boxesTouch = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

function makeMark(points) {
  let area = 0;
  points.forEach(([x, y], i) => {
    const [nx, ny] = points[(i + 1) % points.length];
    area += x * ny - nx * y;
  });
  const ring = area < 0 ? [...points].reverse() : points;
  return { ring, box: boundsOf(ring) };
}

const rectMark = ([x0, y0, x1, y1]) => makeMark([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);

/** Jarak bertanda titik terhadap sisi a→b; positif = di dalam (kiri) untuk poligon berlawanan arah jarum jam. */
const sideOf = (a, b, p) => ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1);

const insideMark = (mark, p, slack = 0) => mark.ring.every((a, i) => sideOf(a, mark.ring[(i + 1) % mark.ring.length], p) >= -slack);

/** Potong poligon dengan satu garis; sisakan sisi dalam (sign 1) atau luar (sign -1). */
function clipRing(ring, a, b, sign) {
  const out = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i];
    const q = ring[(i + 1) % ring.length];
    const dp = sideOf(a, b, p) * sign;
    const dq = sideOf(a, b, q) * sign;
    if (dp >= 0) out.push(p);
    if (dp >= 0 !== dq >= 0) {
      const t = dp / (dp - dq);
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
    }
  }
  return out;
}

/** Bagian poligon di luar tanda, sebagai beberapa poligon yang tidak tumpang tindih (aturan isi tetap berlaku). */
function ringOutside(ring, mark) {
  const pieces = [];
  let rest = ring;
  for (let i = 0; i < mark.ring.length && rest.length > 2; i++) {
    const a = mark.ring[i];
    const b = mark.ring[(i + 1) % mark.ring.length];
    const outer = clipRing(rest, a, b, -1);
    if (outer.length > 2) pieces.push(outer);
    rest = clipRing(rest, a, b, 1);
  }
  return pieces;
}

function ringsOutside(rings, marks) {
  for (const m of marks) rings = rings.flatMap((ring) => (boxesTouch(boundsOf(ring), m.box) ? ringOutside(ring, m) : [ring]));
  return rings;
}

const ringsOverlap = (ring, mark) => {
  let rest = ring;
  for (let i = 0; i < mark.ring.length && rest.length > 2; i++) rest = clipRing(rest, mark.ring[i], mark.ring[(i + 1) % mark.ring.length], 1);
  if (rest.length < 3) return false;
  const b = boundsOf(rest);
  return b[2] - b[0] > 0.01 && b[3] - b[1] > 0.01;
};

/** Rentang parameter [t0, t1] ruas p→q yang berada di dalam tanda (lebih dari `slack` dari tepinya), atau null. */
function segmentInside(p, q, mark, slack = 0) {
  let t0 = 0;
  let t1 = 1;
  for (let i = 0; i < mark.ring.length; i++) {
    const a = mark.ring[i];
    const b = mark.ring[(i + 1) % mark.ring.length];
    const dp = sideOf(a, b, p) - slack;
    const dq = sideOf(a, b, q) - slack;
    if (dp <= 0 && dq <= 0) return null;
    if (dp < 0) t0 = Math.max(t0, dp / (dp - dq));
    else if (dq < 0) t1 = Math.min(t1, dp / (dp - dq));
  }
  return t1 - t0 > 1e-9 ? [t0, t1] : null;
}

/** Bagian garis di luar tanda. `line` = { points, closed }. */
/**
 * Bagian garis di luar tanda. Untuk garis putus-putus `length` mengukur panjang ruas di ruang garis itu: tiap potongan
 * mencatat jaraknya dari awal subpath (`from`) supaya polanya bisa dilanjutkan tanpa bergeser.
 */
function lineOutside(line, mark, length = null) {
  const pts = line.closed ? [...line.points, line.points[0]] : line.points;
  const pieces = [];
  let current = [pts[0]];
  let [start, walked] = [line.from || 0, line.from || 0];
  let cut = false;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [p, q] = [pts[i], pts[i + 1]];
    const inside = segmentInside(p, q, mark);
    const step = length ? length(p, q) : 0;
    if (!inside) {
      current.push(q);
      walked += step;
      continue;
    }
    cut = true;
    const at = (t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
    if (inside[0] > 0) current.push(at(inside[0]));
    pieces.push({ points: current, from: start });
    current = inside[1] < 1 ? [at(inside[1]), q] : [q];
    start = walked + step * inside[1];
    walked += step;
  }
  if (!cut) return [line];
  // Bentuk tertutup yang titik awalnya di luar tanda: sambung potongan terakhir dengan yang pertama. Garis putus-putus tidak,
  // karena polanya dimulai lagi dari titik awal itu.
  if (line.closed && !length && pieces.length && current.length > 1 && pieces[0].points.length > 1) pieces[0] = { points: [...current, ...pieces[0].points.slice(1)], from: start };
  else pieces.push({ points: current, from: start });
  return pieces.filter((piece) => piece.points.length > 1).map(({ points, from }) => ({ points, closed: false, from }));
}

const crossesMark = (points, closed, mark, slack = 0) => {
  for (let i = 0; i + 1 < points.length + (closed ? 1 : 0); i++) if (segmentInside(points[i], points[(i + 1) % points.length], mark, slack)) return true;
  return false;
};

/** Segmen path → titik-titik; kurva Bézier diluruskan dengan selisih di bawah 0,05 pt. */
function flattenSubpath(sub) {
  const points = [];
  let last = null;
  for (const seg of sub.segments) {
    if (seg.length === 1) {
      points.push(seg[0]);
    } else {
      const [c1, c2, end] = seg;
      const bend = Math.max(Math.hypot(last[0] - 2 * c1[0] + c2[0], last[1] - 2 * c1[1] + c2[1]), Math.hypot(c1[0] - 2 * c2[0] + end[0], c1[1] - 2 * c2[1] + end[1]));
      const steps = clamp(Math.ceil(Math.sqrt((0.75 * bend) / 0.05)), 2, 64);
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const u = 1 - t;
        points.push([0, 1].map((k) => u * u * u * last[k] + 3 * u * u * t * c1[k] + 3 * u * t * t * c2[k] + t * t * t * end[k]));
      }
    }
    last = points[points.length - 1];
  }
  return points;
}

const between = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];

/** Bagian kurva Bézier di antara parameter a dan b. */
function curvePart(points, a, b) {
  return [[a, a, a], [a, a, b], [a, b, b], [b, b, b]].map((params) => params.reduce((list, t) => list.slice(1).map((q, i) => between(list[i], q, t)), points)[0]);
}

/**
 * Garis tepi bidang (segmen dari sebuah subpath) tanpa bagiannya yang di dalam tanda. Titik masuknya disambung lurus ke
 * titik keluarnya, jadi bidang itu di luar tanda tetap sama persis. null = seluruh garis tepinya di dalam tanda.
 */
function outlineOutside(segments, mark) {
  const kept = [];
  let touched = false;
  let joined = false; // ujung yang terakhir disimpan adalah awal segmen berikutnya
  let p = segments[0][0];
  for (const seg of [...segments.slice(1), [p]]) {
    const points = [p, ...seg];
    const line = seg.length > 1 ? flattenSubpath({ segments: [[p], seg] }) : points;
    const parts = [];
    let from = 0;
    for (let i = 0; i + 1 < line.length; i++) {
      const inside = segmentInside(line[i], line[i + 1], mark);
      if (!inside) continue;
      touched = true;
      const [a, b] = inside.map((t) => (i + t) / (line.length - 1));
      if (a > from) parts.push([from, a]);
      from = b;
    }
    if (from < 1) parts.push([from, 1]);
    for (const [a, b] of parts) {
      const [start, ...rest] = seg.length > 1 ? curvePart(points, a, b) : [between(points[0], points[1], a), between(points[0], points[1], b)];
      if (!joined || a > 0) kept.push([start]);
      kept.push(a === 0 && b === 1 ? seg : rest);
      joined = b === 1;
    }
    if (!parts.length) joined = false;
    p = seg[seg.length - 1];
  }
  if (!touched) return segments;
  return kept.length ? kept : null;
}

// ---------------------------------------------------------------------------
// Menghapus piksel gambar
// ---------------------------------------------------------------------------
function colorComponents(cs) {
  const name = nameOf(cs);
  if (name) return { DeviceRGB: 3, CalRGB: 3, DeviceCMYK: 4 }[name] || 1;
  const list = readArray(cs);
  const family = nameOf(list?.get(0));
  if (family === 'ICCBased') return list.get(1).resolve().get('N').isNumber() ? list.get(1).resolve().get('N').asNumber() : 3;
  if (family === 'DeviceN') return readArray(list.get(1))?.length || 1;
  return { CalRGB: 3, Lab: 3 }[family] || (list ? { DeviceRGB: 3, DeviceCMYK: 4 }[family] || 1 : 0);
}

/** Nilai sampel "putih" per komponen, supaya area yang dihapus tampak kosong walau tanpa kotak penutup. */
function blankSample(dict, n, bpc) {
  const max = 2 ** bpc - 1;
  const decode = readNumbers(dict.get('Decode'));
  const inverted = (c) => Boolean(decode && decode[c * 2] > decode[c * 2 + 1]);
  if (isTrue(dict.get('ImageMask'))) return [inverted(0) ? 0 : 1];
  const cs = dict.get('ColorSpace');
  const list = readArray(cs);
  const family = nameOf(list?.get(0)) || nameOf(cs);
  if (family === 'Indexed') {
    const baseN = colorComponents(list.get(1)) || 3;
    const table = list.get(3).isString() ? Buffer.from(list.get(3).asByteString()) : streamBytes(list.get(3)) || Buffer.alloc(0);
    let best = 0;
    let bestLight = -Infinity;
    for (let i = 0; (i + 1) * baseN <= table.length && i <= max; i++) {
      let light = 0;
      for (let c = 0; c < baseN; c++) light += baseN === 4 ? -table[i * baseN + c] : table[i * baseN + c];
      if (light > bestLight) [best, bestLight] = [i, light];
    }
    return [best];
  }
  const subtractive = n === 4 || family === 'Separation' || family === 'DeviceN';
  return Array.from({ length: n }, (_, c) => {
    if (family === 'Lab' && c > 0) return Math.round(max / 2);
    return subtractive !== inverted(c) ? 0 : max;
  });
}

/** Tulis satu piksel; `row` = letak baris piksel itu di `raw`. */
function putSample(raw, { n, bpc }, row, x, values) {
  for (let c = 0; c < n; c++) {
    const bit = (x * n + c) * bpc;
    const at = row + (bit >> 3);
    if (bpc === 8) raw[at] = values[c];
    else if (bpc === 16) raw.writeUInt16BE(values[c], at);
    else {
      const shift = 8 - bpc - (bit & 7);
      raw[at] = (raw[at] & ~((2 ** bpc - 1) << shift)) | (values[c] << shift);
    }
  }
}

/** Isi semua sampel yang tersentuh poligon (koordinat piksel, y ke bawah). */
function fillSamples(raw, { w, h, n, bpc, rowBytes }, polygons, blank) {
  const bits = n * bpc;
  const uniform = blank.every((v) => v === 0) ? 0 : blank.every((v) => v === 2 ** bpc - 1) ? 255 : -1;
  const setSample = (row, x) => putSample(raw, { n, bpc }, row, x, blank);
  for (const ring of polygons) {
    const [, top, , bottom] = boundsOf(ring);
    for (let y = Math.max(0, Math.floor(top + 1e-6)); y < Math.min(h, Math.ceil(bottom - 1e-6)); y++) {
      const band = clipRing(clipRing(ring, [0, y], [1, y], 1), [0, y + 1], [1, y + 1], -1);
      if (band.length < 2) continue;
      const [left, , right] = boundsOf(band);
      const x0 = Math.max(0, Math.floor(left + 1e-6));
      const x1 = Math.min(w, Math.ceil(right - 1e-6));
      if (x1 <= x0) continue;
      const row = y * rowBytes;
      if (uniform >= 0) {
        // Byte penuh diisi sekaligus; sampel di tepi yang berbagi byte diisi satu per satu.
        const from = Math.ceil((x0 * bits) / 8);
        const to = Math.floor((x1 * bits) / 8);
        if (to > from) {
          raw.fill(uniform, row + from, row + to);
          for (let x = x0; x < x1 && x * bits < from * 8; x++) setSample(row, x);
          for (let x = x1 - 1; x >= x0 && (x + 1) * bits > to * 8; x--) setSample(row, x);
          continue;
        }
      }
      for (let x = x0; x < x1; x++) setSample(row, x);
    }
  }
}

/** Kompresi lossless dengan filter PNG per baris (Sub/Up) untuk gambar 8-bit; jauh lebih kecil untuk foto dan tangkapan layar. */
function deflateSamples(raw, { w, h, n, bpc, rowBytes }) {
  if (bpc !== 8) return { data: zlib.deflateSync(raw), parms: null };
  const out = Buffer.allocUnsafe((rowBytes + 1) * h);
  const sub = Buffer.allocUnsafe(rowBytes);
  const up = Buffer.allocUnsafe(rowBytes);
  const cost = (v) => (v < 128 ? v : 256 - v);
  for (let y = 0; y < h; y++) {
    const at = y * rowBytes;
    let [costNone, costSub, costUp] = [0, 0, 0];
    for (let i = 0; i < rowBytes; i++) {
      const v = raw[at + i];
      sub[i] = v - (i >= n ? raw[at + i - n] : 0);
      up[i] = v - (y ? raw[at + i - rowBytes] : 0);
      costNone += cost(v);
      costSub += cost(sub[i]);
      costUp += cost(up[i]);
    }
    const best = Math.min(costNone, costSub, costUp);
    const to = y * (rowBytes + 1);
    out[to] = best === costUp ? 2 : best === costSub ? 1 : 0;
    (best === costUp ? up : best === costSub ? sub : raw.subarray(at, at + rowBytes)).copy(out, to + 1);
  }
  return { data: zlib.deflateSync(out), parms: new Map([['Predictor', '15'], ['Colors', String(n)], ['Columns', String(w)]]) };
}

// Tabel kuantisasi luminans baku JPEG (urutan zigzag): dipakai menebak kualitas asli agar penyandian ulang tidak menambah cacat.
const JPEG_LUMA = [
  16, 11, 12, 14, 12, 10, 16, 14, 13, 14, 18, 17, 16, 19, 24, 40, 26, 24, 22, 22, 24, 49, 35, 37, 29, 40, 58, 51, 61, 60, 57, 51,
  56, 55, 64, 72, 92, 78, 64, 68, 87, 69, 55, 56, 80, 109, 81, 87, 95, 98, 103, 104, 103, 62, 77, 113, 121, 112, 100, 120, 92, 101, 103, 99,
];

function jpegQuality(jpeg) {
  const eachSegment = (fn) => {
    for (let p = 2; p + 4 < jpeg.length && jpeg[p] === 0xff && jpeg[p + 1] !== 0xda; p += 2 + jpeg.readUInt16BE(p + 2)) if (fn(jpeg[p + 1], p + 4)) return;
  };
  let table = null;
  eachSegment((marker, at) => {
    if (marker === 0xdb && jpeg[at] === 0) table = jpeg.subarray(at + 1, at + 65);
    return Boolean(table);
  });
  for (let q = 100; table && q >= 1; q--) {
    const scale = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;
    if (JPEG_LUMA.every((v, i) => clamp(Math.floor((v * scale + 50) / 100), 1, 255) === table[i])) return clamp(q, 85, 100);
  }
  return 95;
}

const IMAGE_KEYS_DROPPED = new Set(['Filter', 'DecodeParms', 'Length', 'Alternates', 'Metadata', 'OPI', 'AF', 'PieceInfo', 'LastModified', 'SMaskInData', 'Thumb']);

/** Sampel mentah sebuah gambar dalam ruang warnanya sendiri, siap diubah lalu ditulis lagi oleh writeSamples(). */
function readSamples({ pdfDoc }, ref) {
  const dict = ref.resolve();
  const w = dict.get('Width').asNumber();
  const h = dict.get('Height').asNumber();
  if (!(w > 0 && h > 0)) throw new SecurityError('IMAGE_FAILED', 'Ukuran gambar tidak terbaca.');
  const filterList = readArray(dict.get('Filter'));
  const filter = nameOf(filterList ? filterList.get(filterList.length - 1) : dict.get('Filter'));

  let raw = null;
  let n = 0;
  let bpc = isTrue(dict.get('ImageMask')) ? 1 : dict.get('BitsPerComponent').isNumber() ? dict.get('BitsPerComponent').asNumber() : 8;
  if (filter === 'JPXDecode') {
    let image = null;
    let pixmap = null;
    try {
      image = pdfDoc.loadImage(ref);
      pixmap = image.toPixmap();
      n = pixmap.getNumberOfComponents();
      bpc = 8;
      if (pixmap.getAlpha() || pixmap.getWidth() !== w || pixmap.getHeight() !== h) throw new SecurityError('IMAGE_FAILED', 'Gambar JPEG 2000 ini tidak bisa diproses.');
      const stride = pixmap.getStride();
      const src = pixmap.getPixels();
      raw = Buffer.allocUnsafe(w * n * h);
      for (let y = 0; y < h; y++) raw.set(src.subarray(y * stride, y * stride + w * n), y * w * n);
    } finally {
      destroyQuietly(pixmap, image);
    }
  } else {
    raw = streamBytes(ref);
    if (!raw) throw new SecurityError('IMAGE_FAILED', 'Data gambar rusak.');
    n = filter === 'DCTDecode' ? Math.round(raw.length / (w * h)) : isTrue(dict.get('ImageMask')) ? 1 : colorComponents(dict.get('ColorSpace')) || 1;
    if (filter === 'DCTDecode') bpc = 8;
  }
  const rowBytes = Math.ceil((w * n * bpc) / 8);
  if (raw.length < rowBytes * h) raw = Buffer.concat([raw, Buffer.alloc(rowBytes * h - raw.length)]);
  return { dict, filter, raw: raw.subarray(0, rowBytes * h), w, h, n, bpc, rowBytes };
}

/** Gambar baru dari sampel yang sudah diubah. JPEG tetap JPEG, sisanya lossless. `masks`: pengganti topeng transparansinya. */
function writeSamples({ mupdf, pdfDoc }, ref, image, masks) {
  const { dict, filter, raw, w, h, n, bpc } = image;
  const out = pdfDoc.newDictionary();
  dict.forEach((value, key) => {
    if (!IMAGE_KEYS_DROPPED.has(key)) out.put(key, value);
  });
  out.put('Width', w);
  out.put('Height', h);
  if (!isTrue(dict.get('ImageMask'))) out.put('BitsPerComponent', bpc);
  let data = null;
  if (['DCTDecode', 'JPXDecode'].includes(filter) && [1, 3, 4].includes(n)) {
    let pixmap = null;
    try {
      pixmap = new mupdf.Pixmap({ 1: mupdf.ColorSpace.DeviceGray, 3: mupdf.ColorSpace.DeviceRGB, 4: mupdf.ColorSpace.DeviceCMYK }[n], [0, 0, w, h], false);
      pixmap.getPixels().set(raw);
      const original = filter === 'DCTDecode' ? ref.readRawStream() : null;
      data = Buffer.from(pixmap.asJPEG(original ? jpegQuality(Buffer.from(original.asUint8Array())) : 95, false));
      destroyQuietly(original);
    } finally {
      destroyQuietly(pixmap);
    }
    out.put('Filter', pdfDoc.newName('DCTDecode'));
    if (dict.get('ColorSpace').isNull()) out.put('ColorSpace', pdfDoc.newName({ 1: 'DeviceGray', 3: 'DeviceRGB', 4: 'DeviceCMYK' }[n]));
  } else {
    const packed = deflateSamples(raw, image);
    data = packed.data;
    out.put('Filter', pdfDoc.newName('FlateDecode'));
    if (packed.parms) out.put('DecodeParms', toPdfObject(pdfDoc, packed.parms));
  }
  for (const [key, mask] of Object.entries(masks)) if (mask) out.put(key, mask);
  return pdfDoc.addRawStream(data, out);
}

/** Olah topeng transparansi sebuah gambar dengan fn(topeng, kunci). */
const mapMasks = (dict, fn) => Object.fromEntries(['SMask', 'Mask'].filter((key) => dict.get(key).isStream()).map((key) => [key, fn(dict.get(key), key)]));

/**
 * Salinan gambar dengan piksel di bawah `polygons` dihapus. Poligon memakai ruang gambar PDF (0..1, y ke atas).
 * Format dan ruang warna asli dipertahankan. Topeng transparansi ikut dihapus, karena bentuk tanda tangan atau logo
 * sering hanya tersimpan di sana.
 */
function eraseImage(env, ref, polygons, role = 'image') {
  const image = readSamples(env, ref);
  const { dict, raw, w, h, n, bpc } = image;
  const inverted = readNumbers(dict.get('Decode'));
  const transparent = [inverted && inverted[0] > inverted[1] ? 2 ** bpc - 1 : 0];
  const pixels = polygons.map((ring) => makeMark(ring.map(([x, y]) => [x * w, (1 - y) * h])).ring);
  fillSamples(raw, image, pixels, role === 'smask' ? transparent : blankSample(dict, n, bpc));
  env.images++;
  return writeSamples(env, ref, image, mapMasks(dict, (mask, key) => eraseImage(env, mask, polygons, key === 'SMask' ? 'smask' : 'mask')));
}

// ---------------------------------------------------------------------------
// Tulisan lama di bawah suntingan hasil pindai
//
// Saat tulisan di gambar pindaian disunting, editor menutup tinta lamanya dengan tambalan sewarna kertas; gambar aslinya
// tidak disentuh. Di sini tambalan itu dilebur: tinta di bawahnya diganti warna kertas di sekitarnya, lalu tambalannya
// dibuang. Rupa halamannya tetap sama, tetapi tulisan lamanya tidak bisa dibuka lagi.
// ---------------------------------------------------------------------------
const isScanPatch = (ref) => ref.isStream() && !ref.resolve().get(core.SCAN_PATCH_KEY).isNull();

/** Urutan menggambar: deretan letak operator dari halaman sampai form terdalam. Form didahulukan daripada isinya. */
const isBefore = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i];
  return a.length < b.length;
};

/** Warna gambar sebagai RGB 8-bit, menurut MuPDF. */
function imageColors({ mupdf, pdfDoc }, ref) {
  let image = null;
  let own = null;
  let rgb = null;
  try {
    image = pdfDoc.loadImage(ref);
    own = image.toPixmap();
    rgb = own.convertToColorSpace(mupdf.ColorSpace.DeviceRGB);
    return { data: Buffer.from(rgb.getPixels()), stride: rgb.getStride(), step: rgb.getNumberOfComponents(), w: rgb.getWidth(), h: rgb.getHeight() };
  } finally {
    destroyQuietly(rgb, own, image);
  }
}

/** Bentuk sebuah tambalan: covers(x, y) di piksel topengnya, warna kertas dari kiri ke kanan, dan kotak tiap gugus tintanya. */
function readScanPatch(env, ref) {
  const mask = ref.resolve().get('Mask');
  const { raw, w, h, rowBytes } = readSamples(env, mask);
  const inverted = readNumbers(mask.get('Decode'))?.[0] === 1;
  const covers = (x, y) => x >= 0 && y >= 0 && x < w && y < h && Boolean(raw[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7))) === inverted;
  const spans = [];
  let span = null;
  for (let x = 0; x < w; x++) {
    let [top, bottom] = [h, 0];
    for (let y = 0; y < h; y++) if (covers(x, y)) [top, bottom] = [Math.min(top, y), y + 1];
    if (bottom <= top) span = null;
    else if (!span) spans.push((span = [x, top, x + 1, bottom]));
    else [span[1], span[2], span[3]] = [Math.min(span[1], top), x + 1, Math.max(span[3], bottom)];
  }
  const { data, step, w: count } = imageColors(env, ref);
  const tones = Array.from({ length: count }, (_, i) => [0, 1, 2].map((k) => data[i * step + k]));
  return { w, h, covers, spans, tones };
}

/**
 * Salinan gambar dengan piksel di bawah `patches` diganti sampel kertas dari gambar itu sendiri, jadi ruang warna apa pun
 * tetap cocok. null bila tidak ada piksel yang tertutup. Untuk topeng, "kertas" adalah nilai terbanyak di sekitarnya.
 */
function settleImage(env, ref, ctm, patches, role = 'image') {
  const image = readSamples(env, ref);
  const { dict, raw, w, h, n, bpc, rowBytes } = image;
  const flat = role === 'mask' || isTrue(dict.get('ImageMask'));
  const covered = new Uint8Array(w * h);
  const jobs = patches.map((patch) => {
    const toPatch = multiply(ctm, patch.inverse);
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map((p) => transform(invertMatrix(ctm), transform(patch.ctm, p)));
    const box = boundsOf(corners.map(([x, y]) => [x * w, (1 - y) * h]));
    const [x0, y0, x1, y1] = [Math.max(0, Math.floor(box[0])), Math.max(0, Math.floor(box[1])), Math.min(w, Math.ceil(box[2])), Math.min(h, Math.ceil(box[3]))];
    const pixels = [];
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const [u, v] = transform(toPatch, [(x + 0.5) / w, 1 - (y + 0.5) / h]);
        if (!patch.covers(Math.floor(u * patch.w), Math.floor((1 - v) * patch.h))) continue;
        covered[y * w + x] = 1;
        pixels.push([x, y, clamp(Math.floor(u * patch.tones.length), 0, patch.tones.length - 1)]);
      }
    }
    return { patch, pixels, box: [x0, y0, x1, y1] };
  }).filter((job) => job.pixels.length);
  if (!jobs.length) return null;

  const bits = n * bpc;
  const read = (x, y) => Array.from({ length: n }, (_, c) => {
    const bit = x * bits + c * bpc;
    const at = y * rowBytes + (bit >> 3);
    return bpc === 8 ? raw[at] : bpc === 16 ? raw.readUInt16BE(at) : (raw[at] >> (8 - bpc - (bit & 7))) & (2 ** bpc - 1);
  });
  const colors = flat ? null : imageColors(env, ref);
  for (const { patch, pixels, box: [x0, y0, x1, y1] } of jobs) {
    const margin = Math.max(4, Math.round((y1 - y0) * 0.6));
    const around = [Math.max(0, x0 - margin), Math.max(0, y0 - margin), Math.min(w, x1 + margin), Math.min(h, y1 + margin)];
    const each = (fn) => {
      for (let y = around[1]; y < around[3]; y++) for (let x = around[0]; x < around[2]; x++) if (!covered[y * w + x]) fn(x, y);
    };
    let paper = null; // sampel kertas tiap warna tambalan
    if (flat) {
      const votes = new Map();
      each((x, y) => {
        const [value] = read(x, y);
        votes.set(value, (votes.get(value) || 0) + 1);
      });
      const usual = [...votes].sort((a, b) => b[1] - a[1])[0];
      paper = patch.tones.map(() => [usual ? usual[0] : blankSample(dict, n, bpc)[0]]);
    } else {
      const sx = colors.w / w;
      const sy = colors.h / h;
      const best = patch.tones.map(() => ({ cost: Infinity, sample: null }));
      const wide = (x1 - x0) / patch.tones.length;
      each((x, y) => {
        const at = Math.floor((y + 0.5) * sy) * colors.stride + Math.floor((x + 0.5) * sx) * colors.step;
        patch.tones.forEach((tone, i) => {
          const far = Math.abs(x - x0 - (i + 0.5) * wide) / Math.max(1, x1 - x0);
          const cost = Math.abs(colors.data[at] - tone[0]) + Math.abs(colors.data[at + 1] - tone[1]) + Math.abs(colors.data[at + 2] - tone[2]) + far * 4;
          if (cost < best[i].cost) best[i] = { cost, sample: [x, y] };
        });
      });
      paper = best.map(({ sample }) => (sample ? read(...sample) : blankSample(dict, n, bpc)));
    }
    for (const [x, y, tone] of pixels) putSample(raw, image, y * rowBytes, x, paper[tone]);
  }
  env.images++;
  return writeSamples(env, ref, image, mapMasks(dict, (mask) => settleImage(env, mask, ctm, patches, 'mask') || mask));
}

/** Panjang garis yang tertutup tambalan dan panjang seluruhnya, dicuplik tiap 0,4 titik. */
function coveredLength(lines, patches) {
  const sum = { all: 0, covered: 0 };
  for (const { points, closed } of lines) {
    const ring = closed ? [...points, points[0]] : points;
    for (let i = 1; i < ring.length; i++) {
      const [[ax, ay], [bx, by]] = [ring[i - 1], ring[i]];
      const length = Math.hypot(bx - ax, by - ay);
      const steps = Math.min(4000, Math.ceil(length / 0.4));
      sum.all += length;
      for (let k = 0; k < steps; k++) {
        const t = (k + 0.5) / steps;
        const hit = patches.some((patch) => {
          const [u, v] = transform(patch.inverse, [ax + (bx - ax) * t, ay + (by - ay) * t]);
          return patch.covers(Math.floor(u * patch.w), Math.floor((1 - v) * patch.h));
        });
        if (hit) sum.covered += length / steps;
      }
    }
  }
  return sum;
}

// ---------------------------------------------------------------------------
// Menghapus gambar & garis vektor di bawah tanda
// ---------------------------------------------------------------------------
const PAINT_OPS = {
  f: ['f', false, false], F: ['f', false, false], 'f*': ['f*', false, false], S: ['', true, false], s: ['', true, true],
  B: ['f', true, false], 'B*': ['f*', true, false], b: ['f', true, true], 'b*': ['f*', true, true],
};

function numberWriter(scale) {
  const digits = clamp(Math.ceil(Math.log10(Math.max(scale, 1e-6))) + 4, 2, 10);
  return (v) => {
    const s = v.toFixed(digits).replace(/\.?0+$/, '');
    return s === '-0' ? '0' : s;
  };
}

/**
 * Telusuri content stream dan hapus gambar serta garis di bawah `marks` (poligon di ruang halaman).
 *   env.mode 'cut'     : garis yang hanya sebagian tertutup dipotong tepat di batas tanda
 *   env.mode 'covered' : hanya garis yang seluruhnya tertutup yang dihapus (dipakai untuk isi di luar halaman)
 *   env.wholeOnly      : gambar yang hanya sebagian tertutup dibiarkan
 *   env.patches        : daftar yang diisi tambalan editor beserta letaknya; tidak ada yang diubah
 *   env.settling       : `marks` berasal dari tambalan editor (`mark.patch`); hanya yang digambar sebelum tambalan itu yang dibersihkan
 * Form XObject disalin dulu sebelum diubah, karena bisa dipakai halaman lain. `outer` = keadaan tempat form itu dilukis:
 * klip aktif, pola yang mewarnai bidang, dan bingkai (BBox) yang juga berlaku sebagai klip.
 * Mengembalikan isi baru, atau null bila tidak ada yang perlu diubah.
 */
function eraseUnderMarks(env, bytes, getResources, holder, baseMatrix, marks, depth = 0, outer = { clips: [], tile: null, frame: null }) {
  const editor = new StreamEditor(bytes);
  const stack = [];
  const tags = []; // tanda isi yang masih terbuka: { operand, cut, alive, layer }
  const patterns = new Map(); // nama pola → { ops: letak operatornya, removed, alive }
  const tiles = []; // pemakaian pola yang bisa membentuk gambar: { name, start, end, area: sudut semua bidangnya, hit: ada yang tersentuh tanda }
  const cutting = env.mode === 'cut' && !env.patches && !env.settling;
  let ctm = baseMatrix;
  let inks = { fill: null, stroke: null, tile: outer.tile }; // pola yang sedang dipakai mewarnai; tile = pemakaiannya di `tiles`
  let { clips } = outer; // klip aktif yang bertepi di dalam tanda: { dead, done, trim }
  const meet = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  // Kotak yang pasti tampak di halaman; null = tidak diketahui: klip berbentuk lain atau dari huruf, topeng, tembus pandang, atau di
  // dalam form dan pola. Isi layer juga belum tentu tampak.
  let view = depth ? null : ['MediaBox', 'CropBox'].map((key) => readNumbers(holder.getInheritable(key))).filter((b) => b?.length === 4).reduce((a, b) => meet(a, boundsOf([b.slice(0, 2), b.slice(2)])), [-Infinity, -Infinity, Infinity, Infinity]);
  let width = 1;
  let dash = outer.dash || null; // pola garis putus-putus: { array, phase }; form mewarisinya dari pemanggilnya
  const paints = []; // semua yang dilukis di halaman, berurutan: { at, box }; huruf tidak, karena hanya menutup sedikit
  const upright = (subs) => {
    const points = subs.length === 1 && subs[0].segments.every((seg) => seg.length === 1) ? subs[0].segments.map(([point]) => point) : [];
    const level = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 || Math.abs(a[1] - b[1]) < 1e-6;
    return points.length >= 4 && points.length <= 5 && new Set(points.map(String)).size === 4 && points.every((point, i) => level(point, points[(i + 1) % points.length]));
  };
  const narrow = (subs) => (view = view && upright(subs) ? meet(view, boundsOf(subs[0].segments.flat())) : null);
  const paint = (box) => !depth && paints.push({ at: now, box });
  let path = null;
  let subStart = [0, 0];
  let now = 0;

  const here = () => [...env.trail, now];
  const touching = (box) => marks.filter((m) => boxesTouch(m.box, box) && (!m.patch || isBefore(here(), m.patch.at)));
  const note = () => tags.forEach((tag) => (tag.cut = true));
  const strip = (operand, keys) => stripTag(env, editor, { bytes, getResources, holder, operand, keys });
  const closeTag = (tag) => tag?.cut && env.strip && strip(tag.operand, env.alive === tag.alive ? env.strip.empty : env.strip.cut);
  const lookup = (kind, name) => readDict(getResources().get(kind))?.get(name) || null;
  const register = (kind, prefix, ref) => {
    const res = getResources(true);
    let dict = readDict(res.get(kind));
    if (!dict) {
      res.put(kind, env.pdfDoc.newDictionary());
      dict = res.get(kind).resolve();
    }
    const name = freshName(dict, prefix);
    dict.put(name, ref);
    return name;
  };

  /** Catat nasib pola yang baru saja dipakai: masih terlukis di suatu tempat, atau isinya terhapus. */
  const painted = (fate, ...kinds) => {
    if (fate === 'alive') env.alive++;
    kinds.forEach((kind) => inks[kind] && (patterns.get(inks[kind])[fate] = true));
  };

  /** Penulis garis di koordinat saat ini: daftar titik, dengan kurva sebagai [c1, c2, ujung]. null = matriksnya tidak bisa dibalik. */
  const pathWriter = () => {
    const inverse = invertMatrix(ctm);
    if (!inverse) return null;
    const fmt = numberWriter(Math.max(Math.hypot(ctm[0], ctm[1]), Math.hypot(ctm[2], ctm[3])));
    return (list, closed) => list.map((item, i) => {
      const seg = Array.isArray(item[0]) ? item : [item];
      return `${seg.map((p) => transform(inverse, p).map(fmt).join(' ')).join(' ')} ${i ? (seg.length > 1 ? 'c' : 'l') : 'm'}`;
    }).join(' ') + (closed ? ' h' : '');
  };

  const outsideClip = (emit, box, hits) => `${ringsOutside([rectMark(box).ring], hits).map((ring) => emit(ring, true)).join('\n')} W n`;

  /** Garis tepi bidang tanpa bagiannya yang di dalam tanda. '' = seluruhnya di dalam, null = tidak ada tepi di dalam tanda. */
  const trimOutline = (subs, hits, emit) => {
    const rest = subs.map((sub) => hits.reduce((segments, m) => segments && outlineOutside(segments, m), sub.segments));
    if (rest.every((segments, i) => segments === subs[i].segments)) return null;
    return rest.map((segments, i) => (segments === subs[i].segments && subs[i].end ? bytes.latin1Slice(subs[i].start, subs[i].end) : segments && emit(segments, true))).filter(Boolean).join('\n');
  };

  /**
   * Klip menentukan bentuk semua yang dilukis sesudahnya. Tepinya yang di dalam tanda dibuang, lalu tandanya dilubangi.
   * Mengembalikan { text, dead }, atau null bila tidak ada tepi di dalam tanda; dead = tidak ada lagi yang tampak lewat klip ini.
   */
  const trimClip = (subs, rule) => {
    const [x0, y0, x1, y1] = boundsOf(subs.flatMap((sub) => sub.segments.flat()));
    const hits = cutting ? touching([x0 - 0.01, y0 - 0.01, x1 + 0.01, y1 + 0.01]) : [];
    const emit = hits.length ? pathWriter() : null;
    if (!emit) return null;
    let outline = trimOutline(subs, hits, emit);
    if (outline === null) return null;
    const corner = hits[0].ring[0];
    if (!outline) return { text: `${emit([corner, corner, corner], true)} W n`, dead: true };
    // Kotak tegak lurus tetap menjadi kotak: klip seperti itu digambar tanpa penghalusan tepi, dan sisinya tidak boleh bergeser.
    const upright = subs.length === 1 && subs[0].segments.every((seg) => seg.length === 1 && [x0, x1].includes(seg[0][0]) && [y0, y1].includes(seg[0][1]));
    const corners = upright ? ringsOutside([rectMark([x0, y0, x1, y1]).ring], hits).flat() : [];
    if (corners.length) outline = emit(rectMark(boundsOf(corners)).ring, true);
    return { text: `${rule ? `${outline} ${rule} n ` : ''}${outsideClip(emit, [x0 - 1, y0 - 1, x1 + 1, y1 + 1], hits)}`, dead: false };
  };

  const addClip = (subs, rule, start, end) => {
    const trimmed = trimClip(subs, rule);
    if (!trimmed) return;
    const clip = { dead: trimmed.dead, done: false };
    clip.trim = () => {
      if (clip.done) return;
      clip.done = true;
      editor.replace(start, end, trimmed.text);
      env.paths++;
      note();
    };
    clips = [...clips, clip];
    // Klip berupa satu kotak dipakai hampir semua dokumen untuk membatasi tulisan, jadi baru dipotong bila ada bidang yang dilukis lewat klip itu.
    if (subs.length > 1 || subs[0].segments.length > 5 || subs[0].segments.some((seg) => seg.length > 1)) clip.trim();
  };

  /** Bidang yang menutupi tanda tampak sebentuk klipnya, jadi semua klip aktif harus sudah dipotong. */
  const trimClips = () => {
    clips.forEach((clip) => clip.trim());
    if (clips.length) note();
  };
  const unseen = () => clips.some((clip) => clip.dead);

  const addPoint = (x, y) => {
    const p = transform(ctm, [x, y]);
    path.points.push(p);
    return p;
  };
  const beginPath = (op) => {
    if (!path) path = { start: op.start, end: op.end, subs: [], points: [], clip: '' };
  };
  const beginSub = (x, y, start) => {
    path.subs.push({ segments: [[addPoint(x, y)]], closed: false, start });
    subStart = [x, y];
  };
  /** Setelah `h` atau `re`, operator berikutnya menyambung dari titik awal subpath sebelumnya. */
  const currentSub = () => {
    const sub = path.subs[path.subs.length - 1];
    if (!sub || sub.closed) beginSub(subStart[0], subStart[1]);
    return path.subs[path.subs.length - 1];
  };

  const paintPath = (op) => {
    const { subs, clip, start, end, points } = path;
    const [fill, stroke, close] = PAINT_OPS[op.op];
    const box = boundsOf(points);
    // Garis lurus mendatar/tegak tidak punya lebar; beri sedikit ruang agar tetap dianggap bersentuhan.
    const hits = touching([box[0] - 0.01, box[1] - 0.01, box[2] + 0.01, box[3] + 0.01]);
    const used = [fill && 'fill', stroke && 'stroke'].filter(Boolean);
    const original = bytes.latin1Slice(start, end);
    const hidden = unseen();
    const trimmed = clip ? trimClip(subs, clip) : null;
    if (trimmed) clips = [...clips, { dead: trimmed.dead, done: true, trim() {} }];
    // Garis bisa melebar sampai ujung sudut lancipnya.
    const halo = stroke ? 5 * Math.max(width, 1) * Math.max(Math.hypot(ctm[0], ctm[1]), Math.hypot(ctm[2], ctm[3])) : 0;
    paint([box[0] - halo, box[1] - halo, box[2] + halo, box[3] + halo]);
    const plain = fill && inks.tile && view && !tags.some((tag) => tag.layer) && upright(subs) ? meet(view, box) : null;
    if (clip) narrow(subs);
    const keepClip = trimmed ? trimmed.text : clip ? `${original} ${clip} n` : '';
    if (env.settling) {
      // Tulisan berupa garis (huruf yang dijadikan kurva): yang tertutup seluruhnya dibuang, yang sebagian membuat tambalannya dipertahankan.
      const patches = [...new Set(hits.map((m) => m.patch))];
      const { all, covered } = patches.length ? coveredLength(subs.map((sub) => ({ points: flattenSubpath(sub), closed: sub.closed || fill })), patches) : { all: 0, covered: 0 };
      if (covered > 0.9 * all) editor.replace(start, op.end, keepClip);
      else if (covered > 3) patches.forEach((patch) => (patch.stuck = true));
      return;
    }
    if (hidden || hits.some((m) => points.every((p) => insideMark(m, p)))) {
      editor.replace(start, op.end, keepClip);
      painted('removed', ...used);
      env.paths++;
      note();
      return;
    }
    painted('alive', ...used);
    if (fill) inks.tile?.area.push(box.slice(0, 2), box.slice(2));
    if (plain) inks.tile.plain.push({ box: plain, at: now });
    if (!hits.length || env.mode === 'covered') return;
    if (fill && inks.tile) inks.tile.hit = true;

    if (close && subs.length) subs[subs.length - 1].closed = true;
    const lines = subs.map((sub) => ({ points: flattenSubpath(sub), closed: sub.closed }));
    const cutFill = fill && (inks.tile || hits.some((m) => lines.some((l) => l.points.length > 1 && crossesMark(l.points, true, m))));
    const cutStroke = stroke && hits.some((m) => lines.some((l) => l.points.length > 1 && crossesMark(l.points, l.closed, m)));
    // Tanda yang seluruhnya di dalam bidang polos tidak perlu dipotong: tidak ada bentuk yang terbaca di sana selain tepi klipnya.
    if (fill && !cutFill) trimClips();
    if (!cutFill && !cutStroke && !trimmed) return;
    const emit = pathWriter();
    if (!emit) return;
    const parts = [];
    if (fill) {
      if (cutFill && subs.some((sub) => sub.segments.some((seg) => seg.length > 1))) {
        // Kurva tidak diluruskan: pada bidang yang dipotong pun tepinya di luar tanda harus tetap sama.
        const outline = trimOutline(subs, hits, emit) ?? original;
        if (outline) parts.push(`q ${outsideClip(emit, [box[0] - 1, box[1] - 1, box[2] + 1, box[3] + 1], hits)} ${outline} ${fill} Q`);
      } else if (cutFill) {
        const rings = ringsOutside(lines.filter((l) => l.points.length > 2).map((l) => l.points), hits);
        if (rings.length) parts.push(`${rings.map((ring) => emit(ring, true)).join('\n')} ${fill}`);
      } else {
        parts.push(`${original} ${fill}`);
      }
    }
    if (stroke) {
      if (cutStroke) {
        let rest = lines.filter((l) => l.points.length > 1);
        // Garis putus-putus: tiap potongan meneruskan pola dari titik yang sama seperti semula, jadi putusnya tidak bergeser.
        const inverse = dash && invertMatrix(ctm);
        const length = inverse ? (p, q) => Math.hypot(...[0, 1].map((k) => transform(inverse, q)[k] - transform(inverse, p)[k])) : null;
        for (const m of hits) rest = rest.flatMap((l) => lineOutside(l, m, length));
        if (rest.length && length) parts.push(rest.map((l) => `q [${dash.array.join(' ')}] ${+(dash.phase + (l.from || 0)).toFixed(4)} d ${emit(l.points, l.closed)} S Q`).join('\n'));
        else if (rest.length) parts.push(`${rest.map((l) => emit(l.points, l.closed)).join('\n')} S`);
      } else {
        parts.push(`${original} ${close ? 's' : 'S'}`);
      }
    }
    if (keepClip) parts.push(keepClip);
    editor.replace(start, op.end, parts.join('\n'));
    env.paths++;
    note();
  };

  /** Gambar mengisi kotak satuan yang dipetakan CTM. Mengembalikan 'remove', objek pengganti, atau null bila tidak tersentuh. */
  const redactImage = (ref) => {
    if (env.patches) {
      if (isScanPatch(ref)) env.patches.push({ ref, ctm, at: here() });
      return null;
    }
    if (env.settling && isScanPatch(ref)) {
      const own = marks.find((m) => String(m.patch.at) === String(here()))?.patch;
      return own && !own.stuck ? 'remove' : null;
    }
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map((p) => transform(ctm, p));
    const hits = touching(boundsOf(corners)).filter((m) => ringsOverlap(makeMark(corners).ring, m));
    if (!hits.length) return null;
    if (env.settling) {
      const patches = [...new Set(hits.map((m) => m.patch))];
      const key = `tambalan|${refNum(ref)}|${JSON.stringify([ctm, patches.map((patch) => [patch.id, patch.ctm])])}`;
      if (!env.cache.has(key)) {
        try {
          env.cache.set(key, invertMatrix(ctm) && settleImage(env, ref, ctm, patches));
        } catch {
          // Gambar yang tidak bisa diurai tidak diubah, jadi tambalannya harus tetap menutupinya.
          env.cache.set(key, 'stuck');
        }
      }
      if (env.cache.get(key) !== 'stuck') return env.cache.get(key);
      patches.forEach((patch) => (patch.stuck = true));
      return null;
    }
    const inverse = invertMatrix(ctm);
    if (!inverse || hits.some((m) => corners.every((p) => insideMark(m, p, 0.25)))) return 'remove';
    if (env.wholeOnly) return null;
    const key = `${refNum(ref)}|${JSON.stringify([ctm, hits.map((m) => m.ring)])}`;
    if (!env.cache.has(key)) {
      try {
        env.cache.set(key, eraseImage(env, ref, hits.map((m) => m.ring.map((p) => transform(inverse, p)))));
      } catch {
        // Gambar yang tidak bisa diurai dihapus utuh: lebih baik hilang daripada bocor. Pengguna diberi tahu.
        env.lostImages++;
        env.cache.set(key, 'remove');
      }
    }
    return env.cache.get(key);
  };

  const redactForm = (ref, through) => {
    const form = ref.resolve();
    const matrix = readNumbers(form.get('Matrix')) || IDENTITY;
    const inner = multiply(matrix, ctm);
    const bbox = readNumbers(form.get('BBox'));
    const frame = bbox?.length === 4 ? [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]].map((p) => transform(inner, p)) : null;
    if (frame && !env.patches && !touching(boundsOf(frame)).length) return null;
    env.trail.push(now);
    try {
      return rewriteForm(env.pdfDoc, ref, getResources, (content, resources) => eraseUnderMarks(env, content, resources, form, inner, marks, depth + 1, { ...through, frame }));
    } finally {
      env.trail.pop();
    }
  };

  const retire = (ref) => {
    if (refNum(ref)) env.retired.add(refNum(ref));
  };

  /**
   * Bagian tanda di tiap petak pola yang tampak, dipindah ke petak `first`. `shown` = bagian itu juga tampak di petak lain
   * di luar semua tanda, jadi isinya tidak bisa dihapus tanpa ikut menghapus yang terlihat di sana; `plainly` = salah satu
   * salinan itu pasti terlihat (`sure`). Pola yang petaknya sangat banyak hanya diperiksa di petak tetangganya dan di satu
   * petak utuh yang pasti terlihat, jadi `known` = sudah pasti tidak ada salinan yang tampak.
   */
  const tileParts = (cell, steps, space, seen, first, last, sure) => {
    const whole = (last[0] - first[0] + 1) * (last[1] - first[1] + 1) <= 400;
    const inverse = invertMatrix(space);
    const tiny = 0.01 / Math.sqrt(Math.abs(space[0] * space[3] - space[1] * space[2]));
    const cellAt = (i, j) => [cell[0] + i * steps[0], cell[1] + j * steps[1], cell[2] + i * steps[0], cell[3] + j * steps[1]];
    const shift = (ring, i, j) => ring.map(([x, y]) => [x + i * steps[0], y + j * steps[1]]);
    const cut = (ring, [x0, y0, x1, y1]) => {
      const edge = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      let rest = x1 - x0 > tiny && y1 - y0 > tiny ? ring : [];
      for (let k = 0; k < 4 && rest.length > 2; k++) rest = clipRing(rest, edge[k], edge[(k + 1) % 4], 1);
      const b = rest.length > 2 ? boundsOf(rest) : null;
      return b && b[2] - b[0] > tiny && b[3] - b[1] > tiny ? rest : null;
    };
    const covered = (ring) => marks.some((m) => ring.every((p) => insideMark(m, transform(space, p), 0.01)));
    const span = (box, k) => [Math.max(first[k], Math.floor((box[k] - cell[k + 2]) / steps[k] + 0.001) + 1), Math.min(last[k], Math.ceil((box[k + 2] - cell[k]) / steps[k] - 0.001) - 1)];
    const reach = whole ? Infinity : 2;
    // Isi setiap petak sama, jadi satu petak utuh yang pasti terlihat sudah memperlihatkan semua bagiannya. Dicari dari
    // tanda pertama ke luar, sampai batas tertentu.
    let plainCell;
    const anyPlainCell = () => {
      if (plainCell !== undefined) return plainCell;
      const middle = boundsOf(marks[0].ring.map((p) => transform(inverse, p)));
      const [ci, cj] = [0, 1].map((k) => clamp(Math.floor(((middle[k] + middle[k + 2]) / 2 - cell[k]) / steps[k]), first[k], last[k]));
      plainCell = false;
      for (let r = 0, checked = 0; !plainCell && checked < 4000 && r <= Math.max(last[0] - first[0], last[1] - first[1]); r++) {
        for (let a = Math.max(first[0], ci - r); a <= Math.min(last[0], ci + r) && !plainCell; a++) {
          for (let b = Math.max(first[1], cj - r); b <= Math.min(last[1], cj + r) && !plainCell; b++) {
            if (Math.max(Math.abs(a - ci), Math.abs(b - cj)) !== r) continue;
            checked++;
            const [x0, y0, x1, y1] = cellAt(a, b);
            plainCell = x0 >= seen[0] && y0 >= seen[1] && x1 <= seen[2] && y1 <= seen[3] && Boolean(sure([[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => transform(space, p))));
          }
        }
      }
      return plainCell;
    };
    const parts = [];
    for (const m of marks) {
      const ring = m.ring.map((p) => transform(inverse, p));
      const [[i0, i1], [j0, j1]] = [0, 1].map((k) => span(boundsOf(ring), k));
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const part = cut(ring, meet(seen, cellAt(i, j)));
          if (!part) continue;
          let [shown, plainly] = [false, false];
          const done = () => plainly || (shown && !sure);
          for (let a = Math.max(first[0], i - reach); a <= Math.min(last[0], i + reach) && !done(); a++) {
            for (let b = Math.max(first[1], j - reach); b <= Math.min(last[1], j + reach) && !done(); b++) {
              const copy = (a !== i || b !== j) && cut(shift(part, a - i, b - j), meet(seen, cellAt(a, b)));
              if (!copy || covered(copy)) continue;
              shown = true;
              plainly = Boolean(sure?.(shift(part, a - i, b - j).map((p) => transform(space, p))));
            }
          }
          if (!plainly && sure && !whole && anyPlainCell()) [shown, plainly] = [true, true];
          parts.push({ ...m, ...makeMark(shift(part, first[0] - i, first[1] - j).map((p) => transform(space, p))), shown, plainly, known: whole || shown });
        }
      }
    }
    return parts;
  };

  /**
   * Pola yang mewarnai bidang di bawah tanda. Bidangnya sudah dilubangi; isi polanya dibersihkan seperti form (mis. gambar
   * latar dari Chrome). Bagian yang juga tampak di petak lain di luar tanda tidak bisa dibersihkan. Itu tidak apa bila
   * salinannya pasti terlihat; bila belum tentu, pengguna diberi tahu.
   */
  const redactTile = ({ name, start, end, area, plain }) => {
    const ref = lookup('Pattern', name);
    const pattern = ref.resolve();
    const cell = readNumbers(pattern.get('BBox'));
    const steps = ['XStep', 'YStep'].map((key) => (pattern.get(key).isNumber() ? Math.abs(pattern.get(key).asNumber()) : 0));
    const space = multiply(readNumbers(pattern.get('Matrix')) || IDENTITY, baseMatrix);
    const inverse = invertMatrix(space);
    if (!isTiling(ref)) {
      const corners = shadingCorners(readDict(pattern.get('Shading'))).map((p) => transform(space, p));
      if (touching(boundsOf(corners)).length) env.hollowed++;
      return;
    }
    if (!inverse || cell?.length !== 4 || !steps[0] || !steps[1]) return;
    const [x0, y0, x1, y1] = boundsOf(area);
    const seen = boundsOf([[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => transform(inverse, p)));
    const first = [0, 1].map((k) => Math.floor((seen[k] - cell[k + 2]) / steps[k] + 0.001) + 1);
    const last = [0, 1].map((k) => Math.ceil((seen[k + 2] - cell[k]) / steps[k] - 0.001) - 1);
    // Salinan yang pasti terlihat: di dalam bidang kotak yang tidak terpotong klip lain, petaknya tidak saling menimpa, tidak
    // menyentuh tanda, dan tidak tertimpa lukisan sesudahnya. Lukisan yang terlalu banyak tidak diperiksa satu per satu.
    const fills = plain.map((fill) => ({ ...fill, later: paints.filter((p) => p.at > fill.at && boxesTouch(p.box, fill.box)) })).filter((fill) => fill.later.length <= 500);
    const apart = steps[0] >= cell[2] - cell[0] && steps[1] >= cell[3] - cell[1];
    const sure = apart && fills.length ? (ring) => {
      const box = boundsOf(ring);
      return !marks.some((m) => boxesTouch(m.box, box))
        && fills.some((fill) => box[0] >= fill.box[0] && box[1] >= fill.box[1] && box[2] <= fill.box[2] && box[3] <= fill.box[3] && !fill.later.some((p) => boxesTouch(p.box, box)));
    } : null;
    const all = first[0] === last[0] && first[1] === last[1] ? marks.map((m) => ({ ...m, known: true })) : tileParts(cell, steps, space, seen, first, last, sure);
    // Corak garis dan bidang yang berulang tidak menyimpan apa pun yang tidak tampak juga di luar tanda.
    if (depth >= 20 || (all.some((part) => (part.shown || !part.known) && !part.plainly) && carriesContent(ref))) env.hollowed++;
    const parts = all.filter((part) => part.known && !part.shown);
    if (depth >= 20) return;
    const inner = multiply([1, 0, 0, 1, first[0] * steps[0], first[1] * steps[1]], space);
    const next = parts.length && rewriteForm(env.pdfDoc, ref, getResources, (content, resources) => eraseUnderMarks(env, content, resources, pattern, inner, parts, depth + 1));
    if (!next) return;
    editor.replace(start, end, `/${register('Pattern', 'PSSensor', next)}`);
    retire(ref);
  };

  if (outer.frame) addClip([{ segments: outer.frame.map((p) => [p]) }], '', 0, 0);
  eachOperator(bytes, (op) => {
    const num = (i) => (op.args[i]?.type === 'num' ? op.args[i].value : 0);
    now = op.start;
    switch (op.op) {
      case 'q':
        stack.push([ctm, inks, clips, view, width, dash]);
        return;
      case 'Q':
        if (stack.length) [ctm, inks, clips, view, width, dash] = stack.pop();
        return;
      case 'w':
        width = num(0);
        return;
      case 'd': {
        const values = op.args.filter((arg) => arg.type === 'num').map((arg) => arg.value);
        dash = values.length > 1 && values.slice(0, -1).some((v) => v > 0) ? { array: values.slice(0, -1), phase: values[values.length - 1] } : null;
        return;
      }
      case 'Tr':
        if (num(0) >= 4) view = null; // huruf menjadi klip
        return;
      case 'cm':
        ctm = multiply([0, 1, 2, 3, 4, 5].map(num), ctm);
        return;
      case 'g':
      case 'rg':
      case 'k':
      case 'cs':
      case 'sc':
        inks = { ...inks, fill: null, tile: null };
        return;
      case 'G':
      case 'RG':
      case 'K':
      case 'CS':
      case 'SC':
        inks = { ...inks, stroke: null };
        return;
      case 'scn':
      case 'SCN': {
        const last = op.args[op.args.length - 1];
        const name = last?.type === 'name' ? last.value : null;
        inks = op.op === 'SCN' ? { ...inks, stroke: name } : { ...inks, fill: name, tile: null };
        if (!name) return;
        if (!patterns.has(name)) patterns.set(name, { ops: [], removed: false, alive: false });
        patterns.get(name).ops.push([op.start, op.end]);
        if (op.op === 'scn' && cutting && drawsShapes(lookup('Pattern', name))) tiles.push((inks.tile = { name, start: last.start, end: last.end, area: [], plain: [], hit: false }));
        return;
      }
      case 'Tj':
      case 'TJ':
      case "'":
      case '"':
        // Huruf berwarna pola dilukis sebagai klip huruf lalu polanya, jadi tepi klip lain bisa terlihat lewat huruf itu.
        if (inks.fill || inks.stroke) trimClips();
        painted('alive', 'fill', 'stroke');
        return;
      case 'BMC':
      case 'BDC':
        tags.push({ operand: op.args[1], cut: false, alive: env.alive, layer: op.args[0]?.value === 'OC' });
        return;
      case 'EMC':
        closeTag(tags.pop());
        return;
      case 'DP': // titik tanpa isi: tidak jelas menyebut bagian mana, jadi teksnya dibuang bila ada yang disensor
        if (env.strip) strip(op.args[1], env.strip.cut);
        return;
      case 'sh': {
        paint(view || [-Infinity, -Infinity, Infinity, Infinity]);
        // Gradasi biasa tampak sebentuk klipnya saja. Gradasi jala bisa berbentuk apa pun, dan datanya tidak bisa dipotong.
        const shading = op.args[0]?.type === 'name' ? lookup('Shading', op.args[0].value) : null;
        const corners = cutting && drawsShapes(shading) ? shadingCorners(readDict(shading)).map((p) => transform(ctm, p)) : null;
        const hits = corners ? touching(boundsOf(corners)) : [];
        const gone = unseen() || hits.some((m) => corners.every((p) => insideMark(m, p)));
        trimClips();
        if (gone) note();
        painted(gone ? 'removed' : 'alive');
        if (gone) {
          editor.replace(op.start, op.end, '');
          env.paths++;
        } else if (hits.length && pathWriter()) {
          const [x0, y0, x1, y1] = boundsOf(corners);
          editor.replace(op.start, op.end, `q ${outsideClip(pathWriter(), [x0 - 1, y0 - 1, x1 + 1, y1 + 1], hits)} ${bytes.latin1Slice(op.start, op.end)} Q`);
          env.paths++;
          env.hollowed++;
          note();
        }
        return;
      }
      case 'm':
        beginPath(op);
        beginSub(num(0), num(1), op.start);
        break;
      case 'l':
        beginPath(op);
        currentSub().segments.push([addPoint(num(0), num(1))]);
        break;
      case 'c':
        beginPath(op);
        currentSub().segments.push([addPoint(num(0), num(1)), addPoint(num(2), num(3)), addPoint(num(4), num(5))]);
        break;
      case 'v': {
        beginPath(op);
        const segments = currentSub().segments;
        const previous = segments[segments.length - 1];
        segments.push([previous[previous.length - 1], addPoint(num(0), num(1)), addPoint(num(2), num(3))]);
        break;
      }
      case 'y': {
        beginPath(op);
        const segments = currentSub().segments;
        const c1 = addPoint(num(0), num(1));
        const end = addPoint(num(2), num(3));
        segments.push([c1, end, end]);
        break;
      }
      case 're': {
        beginPath(op);
        const [x, y, rw, rh] = [0, 1, 2, 3].map(num);
        beginSub(x, y, op.start);
        const sub = path.subs[path.subs.length - 1];
        sub.segments.push([addPoint(x + rw, y)], [addPoint(x + rw, y + rh)], [addPoint(x, y + rh)]);
        sub.closed = true;
        break;
      }
      case 'h':
        if (path?.subs.length) path.subs[path.subs.length - 1].closed = true;
        break;
      case 'W':
      case 'W*':
        if (path) path.clip = op.op;
        return;
      case 'n':
        if (path?.clip) addClip(path.subs, path.clip, path.start, op.end);
        if (path?.clip) narrow(path.subs);
        path = null;
        return;
      case 'Do': {
        const ref = op.args[0]?.type === 'name' ? lookup('XObject', op.args[0].value) : null;
        if (!ref || !ref.isStream()) return;
        const subtype = nameOf(ref.resolve().get('Subtype'));
        const frame = subtype === 'Form' ? readNumbers(ref.resolve().get('BBox')) : [0, 0, 1, 1];
        const matrix = subtype === 'Form' ? multiply(readNumbers(ref.resolve().get('Matrix')) || IDENTITY, ctm) : ctm;
        paint(frame?.length === 4 ? boundsOf([[frame[0], frame[1]], [frame[2], frame[1]], [frame[2], frame[3]], [frame[0], frame[3]]].map((p) => transform(matrix, p))) : [-Infinity, -Infinity, Infinity, Infinity]);
        const before = env.alive;
        const result = unseen() ? 'remove' : subtype === 'Image' ? redactImage(ref) : subtype === 'Form' && depth < 20 ? redactForm(ref, { clips, tile: inks.tile, dash }) : null;
        // Form yang seluruh isinya terhapus tidak lagi menggambar apa pun.
        const empty = result === 'remove' || (result && subtype === 'Form' && env.alive === before);
        painted(empty ? 'removed' : 'alive', 'fill', 'stroke');
        if (clips.some((clip) => clip.done)) note();
        if (!result) return;
        editor.replace(op.start, op.end, empty ? '' : `/${register('XObject', 'PSSensor', result)} Do`);
        if (result === 'remove') env.images++;
        retire(ref);
        note();
        if (env.strip) dropElementText(structElement(env.pdfDoc, ref.resolve()), empty ? env.strip.empty : env.strip.cut);
        return;
      }
      case 'BI': {
        const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map((p) => transform(ctm, p));
        paint(boundsOf(corners));
        if (!unseen() && !touching(boundsOf(corners)).length) {
          painted('alive', 'fill');
          return;
        }
        const dict = env.pdfDoc.newDictionary();
        op.image.dict.forEach((value, key) => dict.put(key, toPdfObject(env.pdfDoc, value)));
        const cs = dict.get('ColorSpace');
        const named = cs.isName() ? lookup('ColorSpace', cs.asName()) : null;
        if (named && !named.isNull()) dict.put('ColorSpace', named);
        dict.put('Type', env.pdfDoc.newName('XObject'));
        dict.put('Subtype', env.pdfDoc.newName('Image'));
        const result = unseen() ? 'remove' : redactImage(env.pdfDoc.addRawStream(op.image.data, dict));
        painted(result === 'remove' ? 'removed' : 'alive', 'fill');
        if (!result) return;
        editor.replace(op.start, op.end, result === 'remove' ? '' : `/${register('XObject', 'PSSensor', result)} Do`);
        if (result === 'remove') env.images++;
        note();
        return;
      }
      case 'gs': {
        // Grup topeng (dipakai PowerPoint dan Illustrator) bisa memuat bentuk gambar yang sama persis.
        const state = op.args[0]?.type === 'name' ? readDict(lookup('ExtGState', op.args[0].value)) : null;
        const mask = readDict(state?.get('SMask'));
        if (mask || (state?.get('ca').isNumber() && state.get('ca').asNumber() < 1)) view = null;
        const pattern = state?.get('D');
        if (pattern?.isArray()) {
          const array = readNumbers(pattern.get(0)) || [];
          dash = array.some((v) => v > 0) ? { array, phase: pattern.get(1).isNumber() ? pattern.get(1).asNumber() : 0 } : null;
        }
        const group = mask?.get('G');
        const result = !group?.isStream() || depth >= 20 || env.patches || env.settling ? null : env.mode === 'cut' && mayShowText(streamBytes(group)) ? eraseInMask(env, group, ctm, marks) : redactForm(group, { clips: [], tile: null });
        if (!result) return;
        const newMask = env.pdfDoc.newDictionary();
        mask.forEach((value, key) => newMask.put(key, value));
        newMask.put('G', result);
        const newState = env.pdfDoc.newDictionary();
        state.forEach((value, key) => newState.put(key, value));
        newState.put('SMask', newMask);
        editor.replace(op.start, op.end, `/${register('ExtGState', 'PSSensor', env.pdfDoc.addObject(newState))} gs`);
        retire(group);
        return;
      }
      default:
        if (!PAINT_OPS[op.op]) return;
        if (path) paintPath(op);
        path = null;
        return;
    }
    path.end = op.end;
    const sub = path.subs[path.subs.length - 1];
    if (sub?.start !== undefined) sub.end = op.end;
  });
  tags.forEach(closeTag);
  tiles.filter((use) => use.hit && patterns.get(use.name).alive).forEach(redactTile);
  // Pola yang semua lukisannya terhapus tidak boleh tertinggal: isinya (mis. tulisan latar) masih bisa dibaca dari file.
  for (const [name, { ops, removed, alive }] of patterns) {
    if (!removed || alive) continue;
    ops.forEach(([start, end]) => editor.replace(start, end, ''));
    retire(lookup('Pattern', name));
  }
  return editor.changed ? editor.finish() : null;
}

const FORM_KEYS_DROPPED = new Set(['Length', 'Filter', 'DecodeParms', 'PieceInfo', 'LastModified', 'Metadata', 'AF']);

/**
 * Form baru dengan isi hasil `edit(isi, resources)`, atau null bila tidak berubah. Form aslinya tidak disentuh karena
 * bisa dipakai halaman lain. `resources(true)` menyalin kamus Resources sebelum ditulisi.
 */
function rewriteForm(pdfDoc, ref, getParentResources, edit) {
  const content = streamBytes(ref);
  if (!content) return null;
  const form = ref.resolve();
  // Form tanpa Resources memakai milik induknya (kebiasaan PDF lama).
  const own = readDict(form.get('Resources'));
  let copy = null;
  const resources = (write) => {
    if (write && !copy) copy = privateResources(pdfDoc, pdfDoc.newDictionary(), own || getParentResources());
    return copy || own || getParentResources();
  };
  const changed = edit(content, resources);
  if (!changed) return null;
  const dict = pdfDoc.newDictionary();
  form.forEach((value, key) => {
    if (!FORM_KEYS_DROPPED.has(key)) dict.put(key, value);
  });
  if (copy) {
    pruneResources(copy, changed);
    dict.put('Resources', copy);
  }
  return pdfDoc.addStream(changed, dict);
}

const NAMED_BY = { Do: 'XObject', gs: 'ExtGState', scn: 'Pattern', SCN: 'Pattern', sh: 'Shading', BDC: 'Properties', DP: 'Properties' };
/** Kamus yang dipangkas pruneResources(), jadi selalu harus disalin dulu oleh privateResources(). */
const PRUNED_RESOURCES = ['XObject', 'ExtGState', 'Pattern', 'Shading', 'Properties'];

/** Nama resource yang benar-benar dipakai sebuah content stream. */
function usedNames(bytes) {
  const used = Object.fromEntries(PRUNED_RESOURCES.map((kind) => [kind, new Set()]));
  eachOperator(bytes, (op) => {
    const name = op.args[op.args.length - 1];
    if (NAMED_BY[op.op] && name?.type === 'name') used[NAMED_BY[op.op]].add(name.value);
  });
  return used;
}

const isForm = (ref) => ref.isStream() && nameOf(ref.resolve().get('Subtype')) === 'Form';

/** Buang isi kamus Resources yang tidak lagi dipakai, supaya versi asli gambar, form, atau teks pengganti tidak ikut tersimpan. */
function pruneResources(resources, bytes) {
  const used = usedNames(bytes);
  const entries = new Map(PRUNED_RESOURCES.map((kind) => [kind, []]));
  for (const [kind, list] of entries) readDict(resources.get(kind))?.forEach((ref, name) => list.push([name, ref]));
  // Form, pola, atau huruf Type 3 tanpa Resources meminjam kamus ini, jadi isinya tidak bisa dipastikan tidak terpakai.
  if (entries.get('XObject').some(([name, ref]) => used.XObject.has(name) && isForm(ref) && isBorrower(ref))) return;
  if (entries.get('Pattern').some(([name, ref]) => used.Pattern.has(name) && isTiling(ref) && isBorrower(ref))) return;
  let type3 = false;
  readDict(resources.get('Font'))?.forEach((font) => (type3 ||= isType3(font) && isBorrower(font)));
  if (type3) return;
  for (const [kind, list] of entries) {
    const dict = readDict(resources.get(kind));
    for (const [name] of list) if (!used[kind].has(name)) dict.delete(name);
  }
}

const newEraseEnv = (mupdf, pdfDoc, mode) => ({ mupdf, pdfDoc, mode, images: 0, paths: 0, lostImages: 0, hollowed: 0, cache: new Map(), retired: new Set(), fonts: new Map(), strip: null, alive: 0, trail: [], patches: null, settling: false });

/** Hapus gambar & garis di bawah `marks` pada satu halaman. Resources bersama tidak ikut berubah. */
function eraseOnPage(env, pageObj, marks) {
  return rewritePage(env, pageObj, (bytes, resources) => eraseUnderMarks(env, bytes, resources, pageObj, IDENTITY, marks));
}

/** Tambalan editor di satu halaman, termasuk yang berada di dalam form: [{ ref, ctm, at }]. */
function scanPatchesOn(env, pageObj) {
  const resources = readDict(pageObj.getInheritable('Resources')) || env.pdfDoc.newDictionary();
  const found = (env.patches = []);
  try {
    eraseUnderMarks(env, readPageContent(pageObj), () => resources, pageObj, IDENTITY, []);
  } finally {
    env.patches = null;
  }
  return found;
}

/** Ada tambalan editor di dokumen ini? Pemeriksaan cepat sebelum menelusuri isi tiap halaman. */
function hasScanPatches(pdfDoc) {
  let found = false;
  forEachObject(pdfDoc, (obj, n, ref) => (found ||= isScanPatch(ref)));
  return found;
}

/** Lebur semua tambalan editor di satu halaman. Mengembalikan banyaknya yang selesai. */
function settleScanPatches(env, pageObj) {
  const patches = [];
  for (const { ref, ctm, at } of scanPatchesOn(env, pageObj)) {
    const inverse = invertMatrix(ctm);
    if (inverse && ref.resolve().get('Mask').isStream()) patches.push({ ...readScanPatch(env, ref), id: refNum(ref), ctm, inverse, at, stuck: false });
  }
  if (!patches.length) return 0;
  const marks = patches.flatMap((patch) => patch.spans.map(([x0, y0, x1, y1]) => ({
    ...makeMark([[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => transform(patch.ctm, [x / patch.w, 1 - y / patch.h]))), patch,
  })));
  env.settling = true;
  try {
    eraseOnPage(env, pageObj, marks);
  } finally {
    env.settling = false;
  }
  return patches.filter((patch) => !patch.stuck).length;
}

/** Ganti isi halaman dengan hasil `edit(isi, resources)`; null berarti tidak ada yang berubah. */
function rewritePage(env, pageObj, edit) {
  const shared = pageObj.getInheritable('Resources');
  let own = null;
  const resources = (write) => {
    if (write && !own) own = privateResources(env.pdfDoc, pageObj, shared);
    return own || readDict(shared) || env.pdfDoc.newDictionary();
  };
  const next = edit(readPageContent(pageObj), resources);
  if (!next) return false;
  pruneResources(resources(true), next);
  retireContents(env, pageObj);
  writePageContent(env.pdfDoc, pageObj, next);
  return true;
}

function retireContents(env, pageObj) {
  const contents = pageObj.get('Contents');
  const list = readArray(contents);
  if (refNum(contents)) env.retired.add(refNum(contents));
  for (let i = 0; list && i < list.length; i++) if (refNum(list.get(i))) env.retired.add(refNum(list.get(i)));
}

/**
 * Nomor objek yang dipakai menggambar halaman: content stream dan XObject (bersarang), ditambah tampilan anotasi
 * (`annots`) serta grup topeng, pola, dan daftar teks pengganti (`nested`). `memo` hanya boleh dipakai ulang dengan
 * pilihan yang sama.
 */
function drawnObjects(pageObj, memo = new Map(), { annots = true, nested = true } = {}) {
  const collect = (bytes, res, trail) => {
    const used = usedNames(bytes);
    const found = new Set();
    const follow = (ref) => {
      const id = refNum(ref);
      if (id) found.add(id);
      if (!(isForm(ref) || (ref.isStream() && ref.resolve().get('PatternType').isNumber())) || trail.has(id)) return;
      if (!memo.has(id)) memo.set(id, collect(streamBytes(ref) || Buffer.alloc(0), readDict(ref.resolve().get('Resources')) || res, new Set(trail).add(id)));
      memo.get(id).forEach((n) => found.add(n));
    };
    const pick = (kind, fn) => {
      const dict = readDict(res?.get(kind));
      for (const name of used[kind]) if (dict && !dict.get(name).isNull()) fn(dict.get(name));
    };
    pick('XObject', follow);
    if (!nested) return found;
    pick('Properties', (list) => TAG_TEXT.some((key) => !readDict(list)?.get(key).isNull()) && refNum(list) && found.add(refNum(list)));
    pick('Pattern', follow);
    pick('ExtGState', (state) => {
      const group = readDict(readDict(state)?.get('SMask'))?.get('G');
      if (group?.isStream()) follow(group);
    });
    return found;
  };
  const out = collect(readPageContent(pageObj), readDict(pageObj.getInheritable('Resources')), new Set());
  const contents = pageObj.get('Contents');
  const list = readArray(contents);
  if (refNum(contents)) out.add(refNum(contents));
  for (let i = 0; list && i < list.length; i++) if (refNum(list.get(i))) out.add(refNum(list.get(i)));
  if (annots) forEachAppearance(pageObj, (stream) => {
    if (refNum(stream)) out.add(refNum(stream));
    collect(streamBytes(stream) || Buffer.alloc(0), readDict(stream.resolve().get('Resources')), new Set([refNum(stream)])).forEach((n) => out.add(n));
  });
  return out;
}

/**
 * Hapus versi asli objek yang sudah disensor. Objek itu bisa masih terdaftar di Resources bersama, pohon struktur,
 * atau kunci lain walau tidak digambar lagi; menghapus objeknya memutus semua rujukan sekaligus.
 * Yang masih digambar halaman lain dibiarkan, karena halaman itu memang tidak ditandai.
 */
function deleteRetired(pdfDoc, retired) {
  if (!retired.size) return;
  const memo = new Map();
  const drawn = new Set();
  core.forEachPageObject(pdfDoc, (page) => drawnObjects(page, memo).forEach((n) => drawn.add(n)));
  for (const number of retired) if (!drawn.has(number)) pdfDoc.deleteObject(number);
}

// ============================================================================
// 9. HURUF YANG TIDAK TERLIHAT
//
// Teks tersembunyi tidak bisa dikenali dari isi file saja: teks putih di atas putih, teks yang tertimpa kotak, dan
// teks mode 3 sama-sama tampak biasa di content stream. Karena itu halaman digambar dua kali, dengan dan tanpa teks;
// huruf yang bisa hilang tanpa mengubah satu piksel pun adalah huruf yang tidak terlihat.
// ============================================================================
const DRAW_CALLS = [
  'fillPath', 'strokePath', 'clipPath', 'clipStrokePath', 'fillText', 'strokeText', 'clipText', 'clipStrokeText', 'ignoreText', 'fillShade', 'fillImage',
  'fillImageMask', 'clipImageMask', 'popClip', 'beginMask', 'endMask', 'beginGroup', 'endGroup', 'beginTile', 'endTile', 'beginLayer', 'endLayer',
];
const TEXT_CALLS = { fillText: 0, strokeText: 1, ignoreText: 2, clipText: 3, clipStrokeText: 3 };
const COLOR_AT = { fillPath: 3, strokePath: 3, fillText: 2, strokeText: 3, fillImageMask: 2, beginMask: 2 }; // letak ruang warna; warnanya sesudahnya
const INVISIBLE_DIFF = 8; // selisih warna (dari 255) yang tidak tertangkap mata
const SCAN_IMAGE_AREA = 0.4; // gambar seluas ini (dari halaman) dianggap hasil pindaian
const UNREADABLE_SIZE = 0.4; // pt; huruf sekecil ini tidak terbaca walau halaman diperbesar 800%
const MAX_OVERLAP_GROUPS = 8;

/** mupdf.js hanya menerima warna 1, 3, atau 4 komponen. Warna khusus percetakan (DeviceN) diubah dulu ke RGB. */
function plainColor(mupdf, space, color) {
  if ([1, 3, 4].includes(color.length)) return [space, color];
  if (!color.length) return [mupdf.ColorSpace.DeviceGray, [0]];
  const sample = new mupdf.Pixmap(space, [0, 0, 1, 1], false);
  let rgb = null;
  try {
    sample.getPixels().set(color.map((v) => Math.round(clamp(v, 0, 1) * 255)));
    rgb = sample.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, false);
    return [mupdf.ColorSpace.DeviceRGB, [...rgb.getPixels().subarray(0, 3)].map((v) => v / 255)];
  } finally {
    destroyQuietly(sample, rgb);
  }
}

/**
 * Perangkat gambar yang meneruskan panggilan ke `target` (boleh null), kecuali yang ditangani `over`.
 * Pembungkus objek dilepas saat itu juga: bila menunggu pengumpul sampah, MuPDF melepas memori yang sudah tidak ada
 * dan seluruh proses berhenti.
 */
function relayDevice(mupdf, target, over) {
  const calls = {};
  const release = (arg) => {
    if (arg instanceof mupdf.Shade) {
      // mupdf.js menyerahkan gradasi tanpa menambah hitungan rujukannya. Melepasnya membebaskan objek yang masih dipakai
      // MuPDF, jadi pembungkusnya cukup dilupakan.
      mupdf.Shade._finalizer?.unregister(arg);
      arg.pointer = 0;
    } else if (typeof arg?.destroy === 'function') {
      arg.destroy();
    }
  };
  for (const name of DRAW_CALLS) {
    const handler = over[name] || (target ? (...args) => target[name](...args) : null);
    if (!handler) continue;
    calls[name] = (...args) => {
      try {
        const at = target ? COLOR_AT[name] : 0;
        return handler(...(at ? [...args.slice(0, at), ...plainColor(mupdf, args[at], args[at + 1]), ...args.slice(at + 2)] : args));
      } finally {
        args.forEach(release);
      }
    };
  }
  return new mupdf.Device(calls);
}

function glyphsOf(text) {
  const list = [];
  text.walk({
    showGlyph(font, trm, gid, code, wmode) {
      const ch = code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      // Huruf lanjutan ligatur (mis. "fi") tidak punya glyph sendiri.
      if (gid < 0 && list.length) list[list.length - 1].text += ch;
      else list.push({ font, trm, gid, text: ch, wmode });
    },
  });
  return list;
}

/**
 * Jalankan isi halaman ke `target`. Tiap huruf mendapat nomor urut yang sama dengan urutan kode di content stream.
 *   onText(call, args, glyphs, first) : kelompok huruf; `first` = nomor urut huruf pertamanya
 *   onPaint(call, args)               : gambar dan garis
 *   onNested(call, args, glyphs, tile) : huruf di dalam topeng atau pola; bukan bagian dari urutan itu
 */
function runContents(mupdf, page, matrix, target, { onText, onPaint = null, onNested = null }) {
  let next = 0;
  let nested = 0;
  let tiles = 0;
  let last = null;
  const over = {};
  for (const call of DRAW_CALLS) {
    const pass = (args) => (target ? target[call](...args) : undefined);
    const rank = TEXT_CALLS[call];
    if (rank !== undefined) {
      over[call] = (...args) => {
        if (nested) {
          onNested?.(call, args, glyphsOf(args[0]), tiles > 0);
          return pass(args);
        }
        const glyphs = glyphsOf(args[0]);
        // Mode isi+garis+klip memanggil beberapa operasi untuk huruf yang sama; hitung sekali saja.
        const key = `${args[0].pointer}|${glyphs.length}|${glyphs.length ? `${glyphs[0].gid}|${glyphs[0].trm.join()}` : ''}`;
        const repeat = last && last.key === key && rank > last.rank;
        const first = repeat ? last.first : next;
        if (!repeat) next += glyphs.length;
        last = { key, rank, first };
        return onText(call, args, glyphs, first, () => pass(args));
      };
      continue;
    }
    over[call] = (...args) => {
      last = null;
      if (call === 'beginMask' || call === 'beginTile') nested++;
      else if (call === 'endMask' || call === 'endTile') nested--;
      if (call === 'beginTile') tiles++;
      else if (call === 'endTile') tiles--;
      if (onPaint && !nested) onPaint(call, args);
      return pass(args);
    };
  }
  const device = relayDevice(mupdf, target, over);
  try {
    page.runPageContents(device, matrix);
    device.close();
  } finally {
    destroyQuietly(device);
  }
  return next;
}

const matrixOfText = (call, args) => args[call === 'strokeText' || call === 'clipStrokeText' ? 2 : 1];

function glyphCorners(glyph, ctm) {
  let adv = 0.5;
  try {
    adv = glyph.font.advanceGlyph(glyph.gid, glyph.wmode) || 0.5;
  } catch {
    // font tanpa data lebar: setengah em cukup untuk menandai posisinya
  }
  const m = multiply(glyph.trm, ctm);
  const shape = glyph.wmode ? [[-0.5, -adv], [0.5, -adv], [0.5, 0], [-0.5, 0]] : [[0, -0.25], [adv, -0.25], [adv, 0.95], [0, 0.95]];
  return { corners: shape.map((p) => transform(m, p)), size: Math.hypot(m[2], m[3]), origin: [m[4], m[5]] };
}

/** Batas daerah yang masih tampak lewat klip yang baru dipasang, atau null bila tidak diketahui (topeng lunak). */
function clipBounds(call, args) {
  if (call === 'clipPath' || call === 'clipText') return args[0].getBounds(null, args[call === 'clipPath' ? 2 : 1]);
  if (call === 'clipStrokePath' || call === 'clipStrokeText') return args[0].getBounds(args[1], args[2]);
  if (call === 'clipImageMask') return boundsOf([[0, 0], [1, 0], [1, 1], [0, 1]].map((p) => transform(args[1], p)));
  return null;
}

/**
 * Semua huruf dan gambar di halaman (ruang tampilan MuPDF), beserta jumlah objek yang seluruhnya di luar halaman.
 * `nested` = huruf di dalam topeng dan pola (`tile`); letak huruf pola adalah letak satu petaknya, bukan di layar.
 */
function collectPage(mupdf, page) {
  const bounds = page.getBounds();
  const pageArea = Math.max(1, (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]));
  const outside = (box) => box[2] <= bounds[0] || box[0] >= bounds[2] || box[3] <= bounds[1] || box[1] >= bounds[3];
  const glyphs = [];
  const images = [];
  const nested = [];
  const views = []; // batas daerah yang masih tampak lewat semua klip aktif
  const narrow = (call, args) => {
    const [view, box] = [views[views.length - 1], clipBounds(call, args)];
    views.push(!box ? view : !view ? box : [Math.max(view[0], box[0]), Math.max(view[1], box[1]), Math.min(view[2], box[2]), Math.min(view[3], box[3])]);
  };
  let outsideShapes = 0;
  let order = 0;
  const total = runContents(mupdf, page, mupdf.Matrix.identity, null, {
    onNested(call, args, list, tile) {
      for (const g of list) {
        const { corners, size, origin } = glyphCorners(g, matrixOfText(call, args));
        nested.push({ text: g.text, corners, box: boundsOf(corners), size, origin, tile });
      }
    },
    onText(call, args, list, first) {
      order++;
      if (call.startsWith('clip')) narrow(call, args);
      const ctm = matrixOfText(call, args);
      list.forEach((g, i) => {
        const known = glyphs[first + i];
        if (known) {
          known.calls.push(call);
          return;
        }
        const { corners, size, origin } = glyphCorners(g, ctm);
        const box = boundsOf(corners);
        glyphs[first + i] = { index: first + i, text: g.text, corners, box, size, origin, order, calls: [call], outside: outside(box) };
      });
    },
    onPaint(call, args) {
      order++;
      if (call === 'fillImage' || call === 'fillImageMask') {
        const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map((p) => transform(args[1], p));
        const box = boundsOf(corners);
        const past = Math.max(bounds[0] - box[0], bounds[1] - box[1], box[2] - bounds[2], box[3] - bounds[3]);
        const grain = Math.max(Math.hypot(args[1][0], args[1][1]) / args[0].getWidth(), Math.hypot(args[1][2], args[1][3]) / args[0].getHeight());
        images.push({ order, grain, ring: makeMark(corners), box, view: views[views.length - 1] || null, area: ((box[2] - box[0]) * (box[3] - box[1])) / pageArea, outside: outside(box), past });
      } else if (call === 'popClip') {
        views.pop();
      } else if (call.startsWith('clip') || call === 'endMask') {
        narrow(call, args);
      } else if (call === 'fillPath' || call === 'strokePath') {
        const box = call === 'fillPath' ? args[0].getBounds(null, args[2]) : args[0].getBounds(args[1], args[2]);
        if (box[2] > box[0] || box[3] > box[1]) outsideShapes += outside(box) ? 1 : 0;
      }
    },
  });
  return { bounds, glyphs, images, nested, outsideShapes, total };
}

const pixelFrame = (bounds, scale) => [Math.floor(bounds[0] * scale), Math.floor(bounds[1] * scale), Math.ceil(bounds[2] * scale), Math.ceil(bounds[3] * scale)];

/** Lembar putih seukuran halaman yang dilukis oleh `paint(device)`. */
function drawPage(mupdf, bounds, scale, paint) {
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, pixelFrame(bounds, scale), false);
  pixmap.clear(255);
  const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
  try {
    paint(device);
    device.close();
  } finally {
    destroyQuietly(device);
  }
  return pixmap;
}

/** Kelompok tumpang tindih: huruf yang saling menimpa diuji terpisah supaya yang di bawah tidak dianggap terlihat. */
function assignGroups(glyphs) {
  const cell = 24;
  const grid = new Map();
  let groups = 1;
  for (const g of glyphs) {
    const [w, h] = [g.box[2] - g.box[0], g.box[3] - g.box[1]];
    g.inner = [g.box[0] + w * 0.15, g.box[1] + h * 0.1, g.box[2] - w * 0.15, g.box[3] - h * 0.1];
    const taken = new Set();
    g.over = [];
    const cells = [];
    for (let x = Math.floor(g.box[0] / cell); x <= Math.floor(g.box[2] / cell) && cells.length < 400; x++) {
      for (let y = Math.floor(g.box[1] / cell); y <= Math.floor(g.box[3] / cell) && cells.length < 400; y++) cells.push(`${x},${y}`);
    }
    const near = new Set();
    for (const key of cells) grid.get(key)?.forEach((other) => near.add(other));
    for (const other of near) {
      if (!boxesTouch(g.inner, other.box) && !boxesTouch(g.box, other.inner)) continue;
      taken.add(other.group);
      g.over.push(other);
    }
    g.group = 0;
    while (taken.has(g.group) && g.group < MAX_OVERLAP_GROUPS - 1) g.group++;
    groups = Math.max(groups, g.group + 1);
    for (const key of cells) {
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(g);
    }
  }
  return groups;
}

/**
 * Tandai huruf yang tidak terlihat: g.hidden, dan g.ocr bila huruf itu lapisan OCR di atas/di balik hasil pindaian.
 * Anotasi sengaja tidak ikut digambar: teks di bawah catatan tempel bukan data tersembunyi.
 */
function markHiddenGlyphs(mupdf, page, scan, skip) {
  const { bounds, images } = scan;
  const candidates = scan.glyphs.filter((g) => !g.outside && g.text.trim() && !skip.has(g.index));
  if (!candidates.length) return;
  const groups = assignGroups(candidates);
  const scale = clamp(Math.sqrt(4e6 / ((bounds[2] - bounds[0]) * (bounds[3] - bounds[1]))), 0.2, 2);
  const matrix = mupdf.Matrix.scale(scale, scale);
  const nothing = new mupdf.Path();
  const gray = mupdf.ColorSpace.DeviceGray;
  const draw = (paint) => drawPage(mupdf, bounds, scale, paint);
  /** Kelompok huruf yang sama tanpa (atau hanya dengan) anggota `group`. */
  const subset = (glyphs, first, keep) => {
    const text = new mupdf.Text();
    glyphs.forEach((g, i) => {
      if (keep(first + i)) text.showGlyph(g.font, g.trm, g.gid, 0, g.wmode);
    });
    return text;
  };

  let full = null;
  /** Gambar halaman tanpa `members`, lalu tandai yang hilangnya tidak mengubah apa pun. */
  const judge = (members) => {
    const ids = new Set(members.map((g) => g.index));
    let without = null;
    let ink = null;
    try {
      without = draw((device) => {
        runContents(mupdf, page, matrix, device, {
          onText(call, args, glyphs, first, pass) {
            const hits = glyphs.filter((_, i) => ids.has(first + i)).length;
            if (!hits) return pass();
            // Teks sebagai bentuk pemotong: tanpa hurufnya, yang dilukis di baliknya tidak boleh tampak.
            if (hits === glyphs.length) return call.startsWith('clip') ? device.clipPath(nothing, false, matrix) : undefined;
            const rest = subset(glyphs, first, (index) => !ids.has(index));
            try {
              return device[call](rest, ...args.slice(1));
            } finally {
              destroyQuietly(rest);
            }
          },
        });
      });
      ink = draw((device) => {
        runContents(mupdf, page, matrix, null, {
          onText(call, args, glyphs, first) {
            const own = subset(glyphs, first, (index) => ids.has(index));
            device.fillText(own, matrixOfText(call, args), gray, [0], 1);
            destroyQuietly(own);
          },
        });
      });
      comparePixels(members, full, without, ink, pixelFrame(bounds, scale), scale);
    } finally {
      destroyQuietly(without, ink);
    }
  };
  // Huruf yang sama di titik yang sama (tebal buatan, bayangan, teks ganda)
  const twins = candidates.flatMap((g) => g.over.filter((o) => o.text === g.text && Math.hypot(o.origin[0] - g.origin[0], o.origin[1] - g.origin[1]) < g.size * 0.35).map((o) => [g, o]));
  try {
    full = draw((device) => page.runPageContents(device, matrix));
    for (let group = 0; group < groups; group++) judge(candidates.filter((g) => g.group === group));
    // Salinan yang saling menutupi tampak tidak berguna satu per satu, padahal salah satunya harus tetap ada.
    const pairs = new Set(twins.filter(([g, o]) => g.hidden && o.hidden).flat());
    if (pairs.size) judge([...pairs]);
  } finally {
    destroyQuietly(full, nothing);
  }
  settleTwins(candidates, twins);
  // Huruf yang tetap tidak terbaca walau diperbesar (mis. 0,1 pt) tidak terlihat, walau ada tintanya. Pembandingnya hanya
  // tulisan yang terbaca, supaya banyaknya huruf kecil tidak menurunkannya. Label gambar teknik yang diperkecil (0,7 pt ke
  // atas) dan teks mikro tetap terbaca bila diperbesar. Huruf yang lebarnya jauh melebihi ukurannya (font Type 3 dengan
  // skala sendiri) tidak bisa dinilai dari ukurannya.
  const readable = candidates.filter((g) => g.size >= 1).map((g) => g.size).sort((x, y) => x - y);
  const usual = readable.length ? readable[Math.floor(readable.length / 2)] : Infinity;
  for (const g of candidates) {
    const [a, b] = g.corners;
    if (g.size < UNREADABLE_SIZE && g.size * 8 < usual && Math.hypot(b[0] - a[0], b[1] - a[1]) < g.size * 3) g.hidden = true;
  }
  for (const g of candidates) {
    if (!g.hidden) continue;
    const middle = [(g.box[0] + g.box[2]) / 2, (g.box[1] + g.box[3]) / 2];
    const invisible = g.calls.every((call) => call === 'ignoreText');
    g.ocr = images.some((im) => im.area >= SCAN_IMAGE_AREA && (invisible || im.order > g.order) && insideMark(im.ring, middle));
  }
}

/**
 * Dari dua huruf kembar cukup salah satunya yang terlihat, jadi yang tertutup ikut dianggap terlihat (`twin`). Kecuali
 * kembarnya kebetulan: teks lama yang ditimpa teks baru bisa punya satu huruf sama, sedangkan tetangganya tetap tertutup.
 */
function settleTwins(candidates, twins) {
  for (const [g, other] of twins) {
    if (Boolean(g.hidden) === Boolean(other.hidden)) continue;
    (g.hidden ? g : other).twin = true;
    g.hidden = other.hidden = false;
  }
  candidates.forEach((g, i) => {
    const beside = [candidates[i - 1], candidates[i + 1]].filter((o) => o && Math.abs(o.index - g.index) <= 2 && Math.hypot(o.origin[0] - g.origin[0], o.origin[1] - g.origin[1]) < g.size * 2.5);
    if (g.twin && beside.length && beside.every((o) => o.hidden)) {
      g.hidden = true;
      g.twin = false;
    }
  });
}

function comparePixels(glyphs, full, without, ink, [x0, y0, x1, y1], scale) {
  const stride = full.getStride();
  const [a, b, c] = [full.getPixels(), without.getPixels(), ink.getPixels()];
  for (const g of glyphs) {
    const left = Math.max(0, Math.floor(g.inner[0] * scale) - x0);
    const right = Math.min(x1 - x0, Math.ceil(g.inner[2] * scale) - x0);
    const top = Math.max(0, Math.floor(g.inner[1] * scale) - y0);
    const bottom = Math.min(y1 - y0, Math.ceil(g.inner[3] * scale) - y0);
    let dark = 0;
    for (let y = top; y < bottom; y++) for (let x = left, at = y * stride + left * 3; x < right; x++, at += 3) dark = Math.max(dark, 255 - c[at]);
    // Huruf tanpa tinta (glyph kosong) atau yang tergambar di luar kotaknya: jangan menebak.
    if (dark < 40) continue;
    let change = 0;
    for (let y = top; y < bottom && change <= INVISIBLE_DIFF; y++) {
      for (let x = left, at = y * stride + left * 3; x < right; x++, at += 3) {
        if (255 - c[at] < dark / 2) continue;
        for (let k = 0; k < 3; k++) change = Math.max(change, Math.abs(a[at + k] - b[at + k]));
      }
    }
    g.hidden = change <= INVISIBLE_DIFF;
  }
}

// ---------------------------------------------------------------------------
// Mencocokkan huruf dengan kode di content stream
// ---------------------------------------------------------------------------
/** Rentang kode sebuah CMap: [panjang byte, terendah, tertinggi]. */
function codespaceRanges(bytes) {
  const ranges = [];
  let pos = 0;
  let inside = false;
  let low = null;
  const value = (b) => b.reduce((n, v) => n * 256 + v, 0);
  for (;;) {
    const tok = readToken(bytes, pos);
    if (tok.type === 'eof') return ranges;
    pos = tok.end;
    if (tok.type === 'word') {
      inside = tok.value === 'begincodespacerange' || (inside && tok.value !== 'endcodespacerange');
      low = null;
    } else if (inside && tok.type === 'str') {
      if (low) ranges.push([low.length, value(low), value(tok.value)]);
      low = low ? null : tok.value;
    }
  }
}

/** Cara memecah string menjadi kode huruf untuk satu font, atau `split: null` bila CMap-nya tidak dikenali. */
function fontCodes(font) {
  const subtype = nameOf(font?.get('Subtype'));
  if (subtype !== 'Type0') return { type3: subtype === 'Type3', split: font ? (bytes) => Array(bytes.length).fill(1) : null };
  const encoding = font.get('Encoding');
  const name = nameOf(encoding);
  let ranges = encoding.isStream() ? codespaceRanges(streamBytes(encoding) || Buffer.alloc(0)) : [];
  if (/^Identity-|UCS2|UTF16/.test(name)) ranges = [[2, 0, 0xffff]];
  if (!ranges.length) return { type3: false, split: null };
  return {
    type3: false,
    split: (bytes) => {
      const sizes = [];
      for (let at = 0; at < bytes.length; ) {
        let code = 0;
        let size = 1;
        for (let n = 1; n <= 4 && at + n <= bytes.length; n++) {
          code = code * 256 + bytes[at + n - 1];
          if (ranges.some(([len, lo, hi]) => len === n && code >= lo && code <= hi)) {
            size = n;
            break;
          }
        }
        sizes.push(size);
        at += size;
      }
      return sizes;
    },
  };
}

/**
 * Telusuri kode huruf menurut urutan gambar (termasuk di dalam form) dan jadikan huruf terpilih tak terlihat (mode 3),
 * supaya setelahnya bisa dihapus MuPDF tanpa mengenai huruf lain di posisi yang sama. Isi `walk`:
 *   count, exact, type3, others   hasil: jumlah kode, kecocokan encoding, huruf Type 3, dan jumlah isi lain yang tampil
 *   layers, pick(nomor)           layer tersembunyi dilewati; huruf yang dipilih
 *   spans                         bila ada, tiap isi bertanda dicatat: { holder, first, last, mcid, actual, hollow }
 *   strip                         bila ada, teks pengganti ikut dibuang: { hits(awal, akhir, hollow), cut, empty }.
 *                                 `cut` = kunci yang dibuang bila sebagian isinya kena, `empty` = bila tidak ada lagi
 *                                 yang tampil. `hollow` = sejak semula tidak berisi apa pun
 */
function hideCodes(env, bytes, getResources, walk, holder, state = { font: null, mode: 0 }, depth = 0) {
  const editor = new StreamEditor(bytes);
  const stack = [];
  const tags = [];
  let { font, mode } = state;
  const lookup = (kind, name) => readDict(getResources().get(kind))?.get(name) || null;
  const closeTag = ({ operand, first, others }) => {
    if (!operand) return;
    const hollow = first === walk.count && walk.others === others;
    if (walk.spans) {
      const { map, dict, mcid } = readTag(bytes, getResources, operand);
      const own = map?.get('ActualText');
      const actual = Buffer.isBuffer(own) ? env.pdfDoc.newByteString(own).asString() : dict?.get('ActualText').isString() ? dict.get('ActualText').asString() : null;
      walk.spans.push({ holder, first, last: walk.count, mcid, actual, hollow });
    }
    if (walk.strip?.hits(first, walk.count, hollow)) stripTag(env, editor, { bytes, getResources, holder, operand, keys: walk.others === others ? walk.strip.empty : walk.strip.cut });
  };
  const useFont = (ref) => {
    const id = refNum(ref);
    if (!id || !env.fonts.has(id)) {
      const info = fontCodes(readDict(ref));
      if (!id) return info;
      env.fonts.set(id, info);
    }
    return env.fonts.get(id);
  };

  const show = (op, items, prefix) => {
    if (!font?.split) {
      walk.exact = false;
      return;
    }
    const runs = []; // { hide, parts }
    const add = (hide, part) => {
      if (!runs.length || runs[runs.length - 1].hide !== hide) runs.push({ hide, parts: [] });
      runs[runs.length - 1].parts.push(part);
    };
    for (const item of items) {
      if (item.type === 'num') {
        add(runs.length ? runs[runs.length - 1].hide : false, String(item.value));
        continue;
      }
      if (item.type !== 'str') continue;
      let at = 0;
      for (const size of font.split(item.value)) {
        const index = walk.count++;
        const picked = walk.pick(index);
        if (font.type3) walk.type3.add(index);
        if (!picked) walk.others++;
        add(picked, item.value.subarray(at, at + size));
        at += size;
      }
    }
    if (!runs.some((run) => run.hide)) return;
    const text = runs.map(({ hide, parts }) => {
      const merged = [];
      for (const part of parts) {
        if (Buffer.isBuffer(part) && Buffer.isBuffer(merged[merged.length - 1])) merged[merged.length - 1] = Buffer.concat([merged[merged.length - 1], part]);
        else merged.push(part);
      }
      return `${hide ? 3 : mode} Tr [${merged.map((p) => (Buffer.isBuffer(p) ? hexString(p) : p)).join(' ')}] TJ`;
    });
    editor.replace(op.start, op.end, `${prefix} ${text.join(' ')} ${mode} Tr`);
  };

  eachOperator(bytes, (op) => {
    const arg = op.args[0];
    const hidden = tags.some((tag) => tag.hidden);
    switch (op.op) {
      case 'q':
        stack.push([font, mode]);
        return;
      case 'Q':
        if (stack.length) [font, mode] = stack.pop();
        return;
      case 'Tr':
        if (arg?.type === 'num') mode = arg.value;
        return;
      case 'Tf':
        if (arg?.type === 'name') font = useFont(lookup('Font', arg.value));
        return;
      case 'gs': {
        const own = arg?.type === 'name' ? readArray(readDict(lookup('ExtGState', arg.value))?.get('Font')) : null;
        if (own) font = useFont(own.get(0));
        return;
      }
      case 'BMC':
      case 'BDC':
        tags.push({
          hidden: op.op === 'BDC' && arg?.value === 'OC' && op.args[1]?.type === 'name' && walk.layers.isHidden(lookup('Properties', op.args[1].value)),
          operand: op.args[1],
          first: walk.count,
          others: walk.others,
        });
        return;
      case 'EMC': {
        const tag = tags.pop();
        if (tag) closeTag(tag);
        return;
      }
      case 'Tj':
        if (!hidden) show(op, op.args, '');
        return;
      case 'TJ':
        if (!hidden) show(op, op.args.filter((t) => t.type === 'str' || t.type === 'num'), '');
        return;
      case "'":
        if (!hidden) show(op, op.args, 'T*');
        return;
      case '"':
        if (!hidden && op.args.length === 3) show(op, [op.args[2]], `${op.args[0].value} Tw ${op.args[1].value} Tc T*`);
        return;
      case 'Do': {
        const ref = arg?.type === 'name' ? lookup('XObject', arg.value) : null;
        if (hidden || !ref || walk.layers.isHidden(readDict(ref)?.get('OC'))) return;
        if (depth > 20 || !isForm(ref)) {
          walk.others++;
          return;
        }
        const next = rewriteForm(env.pdfDoc, ref, getResources, (content, resources) => hideCodes(env, content, resources, walk, ref.resolve(), { font, mode }, depth + 1));
        if (!next) return;
        const res = getResources(true);
        if (!readDict(res.get('XObject'))) res.put('XObject', env.pdfDoc.newDictionary());
        const dict = res.get('XObject').resolve();
        const name = freshName(dict, 'PSTeks');
        dict.put(name, next);
        editor.replace(op.start, op.end, `/${name} Do`);
        if (refNum(ref)) env.retired.add(refNum(ref));
        return;
      }
      default:
        if (!hidden && (PAINT_OPS[op.op] || op.op === 'sh' || op.op === 'BI')) walk.others++;
    }
  });
  return editor.changed ? editor.finish() : null;
}

const newWalk = (layers, pick = () => false) => ({ count: 0, exact: true, type3: new Set(), others: 0, layers, pick });

/** Hitung kode huruf satu halaman tanpa mengubah apa pun. */
function countCodes(env, pageObj, layers) {
  const walk = { ...newWalk(layers), spans: [] };
  const shared = readDict(pageObj.getInheritable('Resources')) || env.pdfDoc.newDictionary();
  hideCodes(env, readPageContent(pageObj), () => shared, walk, pageObj);
  return walk;
}

/**
 * Huruf satu halaman dengan tanda hidden / ocr / outside. `exact` false berarti nomor urut huruf tidak cocok dengan
 * content stream (encoding langka), sehingga huruf yang bertumpuk tidak bisa dibedakan saat dihapus. `hollow` = teks
 * pengganti yang tidak mewakili isi apa pun: tidak tampak, tetapi bisa diambil dari file.
 */
function scanPage(env, page, pageObj, layers) {
  const scan = collectPage(env.mupdf, page);
  const walk = countCodes(env, pageObj, layers);
  scan.exact = walk.exact && walk.count === scan.total;
  scan.hollow = walk.spans.filter((span) => span.hollow && span.actual?.trim()).map((span) => span.actual);
  // Huruf Type 3 digambar sebagai bentuk biasa dan dilaporkan "tak terlihat" oleh MuPDF, padahal tampak.
  const type3 = scan.exact ? walk.type3 : new Set(walk.type3.size ? scan.glyphs.filter((g) => g.calls.includes('ignoreText')).map((g) => g.index) : []);
  markHiddenGlyphs(env.mupdf, page, scan, type3);
  return scan;
}

// ---------------------------------------------------------------------------
// Menghapus huruf
// ---------------------------------------------------------------------------
const TEXT_REMOVE = 0;
const TEXT_REMOVE_INVISIBLE = 2;
const DEFAULT_SPACES = ['DefaultGray', 'DefaultRGB', 'DefaultCMYK'];
const ORIGIN_KEY = 'PSAsal';

const isBorrower = (ref) => Boolean(readDict(ref)?.get('Resources').isNull());
const isType3 = (ref) => nameOf(readDict(ref)?.get('Subtype')) === 'Type3';
const isTiling = (ref) => Boolean(ref?.isStream()) && ref.resolve().get('PatternType').isNumber();
/** Pola ubin, gradasi jala, dan gradasi fungsi bisa membentuk gambar atau tulisan; gradasi lurus dan melingkar hanya warna. */
function drawsShapes(ref) {
  if (isTiling(ref)) return true;
  const dict = readDict(ref);
  const type = (readDict(dict?.get('Shading')) || dict)?.get('ShadingType');
  return Boolean(type?.isNumber()) && ![2, 3].includes(type.asNumber());
}
/** Sudut bidang terluas yang bisa dilukis gradasi jala atau gradasi fungsi. */
function shadingCorners(shading) {
  const byFunction = shading.get('ShadingType').asNumber() === 1;
  const [x0, x1, y0, y1] = readNumbers(shading.get(byFunction ? 'Domain' : 'Decode')) || (byFunction ? [0, 1, 0, 1] : [-FAR, FAR, -FAR, FAR]);
  const matrix = (byFunction && readNumbers(shading.get('Matrix'))) || IDENTITY;
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => transform(matrix, p));
}

/** Apakah di kamus ini (atau di dalam formnya) ada yang memakai Resources tanpa menyebutnya? Lihat nameEverything(). */
function hidesNames(res, trail = new Set()) {
  let found = false;
  const look = (kind, test) => readDict(res?.get(kind))?.forEach((ref) => (found ||= test(ref)));
  look('Font', (ref) => isType3(ref) && isBorrower(ref));
  look('Pattern', (ref) => isTiling(ref) && isBorrower(ref));
  look('ExtGState', (ref) => Boolean(readArray(readDict(ref)?.get('Font'))));
  look('XObject', (ref) => {
    if (!isForm(ref) || trail.has(refNum(ref))) return false;
    return isBorrower(ref) || hidesNames(readDict(ref.resolve().get('Resources')), new Set(trail).add(refNum(ref)));
  });
  return found;
}

/**
 * Penyaring isi MuPDF hanya menyisakan isi Resources yang disebut langsung. Form, pola, dan font Type 3 lama boleh tidak
 * punya Resources dan meminjam milik halaman; gambar yang mereka pinjam akan hilang. Di sini peminjam diganti salinan
 * yang membawa kamusnya sendiri, dan font yang dipasang lewat gs ditulis sebagai Tf biasa.
 */
function nameEverything(env, bytes, getResources, depth = 0) {
  const { pdfDoc } = env;
  const editor = new StreamEditor(bytes);
  const renamed = new Map();
  let lent = null;
  const copyOf = (dict, skip = []) => {
    const copy = pdfDoc.newDictionary();
    dict.forEach((value, key) => !skip.includes(key) && copy.put(key, value));
    return copy;
  };
  const register = (kind, name, make) => {
    const key = `${kind}/${name}`;
    if (!renamed.has(key)) {
      const item = make();
      const res = getResources(true);
      // Kamus Font tidak disalin oleh privateResources(), jadi disalin di sini sebelum ditambahi.
      if (!readDict(res.get(kind)) || (kind === 'Font' && !renamed.has('Font'))) res.put(kind, copyOf(readDict(res.get(kind)) || pdfDoc.newDictionary()));
      renamed.set(kind, true);
      const dict = readDict(res.get(kind));
      const fresh = freshName(dict, 'PSMilik');
      dict.put(fresh, item);
      renamed.set(key, fresh);
    }
    return renamed.get(key);
  };
  const ownCopy = (ref) => {
    lent ||= pdfDoc.addObject(copyOf(getResources()));
    const dict = copyOf(ref.resolve(), ['Length', 'Filter', 'DecodeParms']);
    dict.put('Resources', lent);
    return ref.isStream() ? pdfDoc.addStream(streamBytes(ref) || Buffer.alloc(0), dict) : pdfDoc.addObject(dict);
  };
  eachOperator(bytes, (op) => {
    const last = op.args[op.args.length - 1];
    const lookup = (kind, token = last) => (token?.type === 'name' ? readDict(getResources().get(kind))?.get(token.value) || null : null);
    if (op.op === 'Tf') {
      const font = lookup('Font', op.args[0]);
      if (font && isType3(font) && isBorrower(font)) editor.replace(op.args[0].start, op.args[0].end, `/${register('Font', op.args[0].value, () => ownCopy(font))}`);
    } else if (op.op === 'scn' || op.op === 'SCN') {
      const pattern = lookup('Pattern');
      if (isTiling(pattern) && isBorrower(pattern)) editor.replace(last.start, last.end, `/${register('Pattern', last.value, () => ownCopy(pattern))}`);
    } else if (op.op === 'gs') {
      const state = readDict(lookup('ExtGState'));
      const font = readArray(state?.get('Font'));
      if (!font) return;
      const name = register('ExtGState', last.value, () => pdfDoc.addObject(copyOf(state, ['Font'])));
      editor.replace(op.start, op.end, `/${name} gs /${register('Font', `gs ${last.value}`, () => font.get(0))} ${core.num(font.get(1).asNumber())} Tf`);
    } else if (op.op === 'Do' && depth < 20) {
      const ref = lookup('XObject');
      if (!ref || !isForm(ref)) return;
      const form = isBorrower(ref) ? ownCopy(ref) : ref;
      const next = rewriteForm(pdfDoc, form, getResources, (content, resources) => nameEverything(env, content, resources, depth + 1)) || form;
      if (next !== ref) editor.replace(op.start, op.end, `/${register('XObject', `${last.value}|${op.start}`, () => next)} Do`);
    }
  });
  return editor.changed ? editor.finish() : null;
}

const defaultSpaces = (holder) => {
  const spaces = readDict(readDict(holder.getInheritable('Resources'))?.get('ColorSpace'));
  return DEFAULT_SPACES.map((key) => [key, spaces?.get(key)]).filter(([, value]) => value && !value.isNull());
};

/**
 * Jalankan penyaring isi MuPDF pada satu halaman tanpa kehilangan ruang warna bawaannya: DefaultRGB dan sejenisnya
 * berlaku tanpa pernah disebut di isi halaman, jadi ikut terbuang dan seluruh warnanya bergeser.
 */
function filterPage(env, pageObj, run) {
  const { pdfDoc } = env;
  if (hidesNames(readDict(pageObj.getInheritable('Resources')))) rewritePage(env, pageObj, (bytes, resources) => nameEverything(env, bytes, resources));
  const restore = (holder, spaces) => {
    const res = readDict(holder.get('Resources'));
    if (!spaces.length || !res) return;
    if (!readDict(res.get('ColorSpace'))) res.put('ColorSpace', pdfDoc.newDictionary());
    for (const [key, value] of spaces) readDict(res.get('ColorSpace')).put(key, value);
  };
  const own = defaultSpaces(pageObj);
  const forms = new Map(); // MuPDF membuat salinan tiap form beserta kunci kamusnya, jadi asalnya bisa dititipkan di sana
  const marked = (id) => (pdfDoc.newIndirect(id).isStream() ? pdfDoc.newIndirect(id).resolve() : null);
  for (const id of drawnObjects(pageObj)) {
    const form = marked(id);
    const spaces = form && nameOf(form.get('Subtype')) === 'Form' ? defaultSpaces(form) : [];
    if (!spaces.length) continue;
    forms.set(id, spaces);
    form.put(ORIGIN_KEY, id);
  }
  try {
    run();
  } finally {
    restore(pageObj, own);
    for (const id of forms.size ? new Set([...forms.keys(), ...drawnObjects(pageObj)]) : []) {
      const form = marked(id);
      const origin = form?.get(ORIGIN_KEY);
      if (!origin?.isNumber()) continue;
      if (!forms.has(id)) restore(form, forms.get(origin.asNumber()) || []);
      form.delete(ORIGIN_KEY);
    }
  }
}

/** Garis tipis dari tengah huruf pertama ke tengah huruf terakhir: cukup untuk menghapusnya tanpa menyentuh tetangga atau baris di dekatnya. */
function thinQuad(first, last = first) {
  const at = ([bl, br, , tl], u, v) => [bl[0] + (br[0] - bl[0]) * u + (tl[0] - bl[0]) * v, bl[1] + (br[1] - bl[1]) * u + (tl[1] - bl[1]) * v];
  return [...at(first, 0.45, 0.46), ...at(last, 0.55, 0.46), ...at(first, 0.45, 0.45), ...at(last, 0.55, 0.45)];
}

/**
 * Hapus huruf di bawah `quads` (ruang tampilan MuPDF); gambar, garis, dan anotasi tidak disentuh. Anotasi disisihkan
 * dulu: MuPDF menerapkan semua tanda Redact di halaman sekaligus dan membuang tautan yang tersentuh.
 */
function removeGlyphs(env, index, quads, method = TEXT_REMOVE) {
  if (!quads.length) return;
  const { pdfDoc } = env;
  const pageObj = pdfDoc.findPage(index).resolve();
  const annots = pageObj.get('Annots');
  pageObj.delete('Annots');
  retireContents(env, pageObj);
  const forms = drawnObjects(pageObj);
  const page = pdfDoc.loadPage(index);
  try {
    const mark = page.createAnnotation('Redact').getObject();
    const toUser = env.mupdf.Matrix.invert(page.getTransform());
    const points = quads.flatMap((q) => [0, 2, 4, 6].map((k) => transform(toUser, [q[k], q[k + 1]])));
    const numbers = (values) => {
      const list = pdfDoc.newArray();
      values.forEach((v) => list.push(v));
      return list;
    };
    mark.put('QuadPoints', numbers(points.flat()));
    mark.put('Rect', numbers(boundsOf(points)));
    filterPage(env, pageObj, () => page.applyRedactions(false, 0, 0, method));
  } finally {
    destroyQuietly(page);
    if (annots.isNull()) pageObj.delete('Annots');
    else pageObj.put('Annots', annots);
  }
  // Form yang disaring MuPDF diganti salinan baru; versi lamanya masih memuat teks asli.
  const after = drawnObjects(pageObj);
  for (const id of forms) if (!after.has(id)) env.retired.add(id);
}

/** Gabungkan huruf bersebelahan di satu baris menjadi satu garis, supaya halaman penuh teks tetap cepat diproses. */
function quadsFor(glyphs) {
  const quads = [];
  let run = null;
  const flush = () => {
    if (run) quads.push(thinQuad(run[0].corners, run[run.length - 1].corners));
    run = null;
  };
  for (const g of glyphs) {
    const prev = run?.[run.length - 1];
    const near = prev && g.index === prev.index + 1 && Math.abs(g.size - prev.size) < 0.01 && Math.hypot(g.corners[0][0] - prev.corners[1][0], g.corners[0][1] - prev.corners[1][1]) < g.size * 0.3;
    if (!near) flush();
    run = run || [];
    run.push(g);
  }
  flush();
  return quads;
}

/**
 * Hapus huruf terpilih dari satu halaman. Mengembalikan jumlah yang tidak bisa dihapus dengan aman (bertumpuk dengan
 * huruf lain pada halaman yang encoding-nya tidak bisa dipetakan).
 */
function dropGlyphs(env, index, scan, chosen, layers) {
  if (!chosen.length) return 0;
  const picked = new Set(chosen.map((g) => g.index));
  // Spasi di antara huruf yang dihapus ikut dibuang.
  for (const g of scan.glyphs) if (!g.text.trim() && picked.has(g.index - 1) && picked.has(g.index + 1)) picked.add(g.index);
  const targets = scan.glyphs.filter((g) => picked.has(g.index));
  const pageObj = env.pdfDoc.findPage(index).resolve();
  const before = new Int32Array(scan.total + 1);
  for (let i = 0; i < scan.total; i++) before[i + 1] = before[i] + Number(picked.has(i));
  // Bila kodenya tidak bisa dicocokkan dengan huruf di layar, semua teks pengganti di halaman ini ikut dibuang.
  const strip = { hits: (first, last) => !scan.exact || before[last] > before[first], cut: ['ActualText', 'E'], empty: scan.exact ? TAG_TEXT : ['ActualText', 'E'] };
  const walk = { ...newWalk(layers, (n) => scan.exact && picked.has(n)), strip };
  rewritePage(env, pageObj, (bytes, resources) => hideCodes(env, bytes, resources, walk, pageObj));
  if (scan.exact) {
    removeGlyphs(env, index, quadsFor(targets), TEXT_REMOVE_INVISIBLE);
    return 0;
  }
  const blocked = targets.filter((g) => (g.over || []).some((other) => !picked.has(other.index)));
  removeGlyphs(env, index, quadsFor(targets.filter((g) => !blocked.includes(g))));
  return blocked.length;
}

// ---------------------------------------------------------------------------
// Layer (optional content)
// ---------------------------------------------------------------------------
function arrayItems(obj) {
  const list = readArray(obj);
  const out = [];
  for (let i = 0; list && i < list.length; i++) out.push(list.get(i));
  return out;
}

/** Status layer saat dokumen dibuka di layar. `isHidden(obj)` menerima OCG, OCMD, atau nilai kosong. */
function readLayers(pdfDoc) {
  const props = readDict(getCatalog(pdfDoc).get('OCProperties'));
  const config = readDict(props?.get('D'));
  const groups = new Map(); // nomor objek → { ref, name, visible }
  const base = nameOf(config?.get('BaseState')) !== 'OFF';
  for (const ref of arrayItems(props?.get('OCGs'))) {
    const dict = readDict(ref);
    if (refNum(ref) && dict) groups.set(refNum(ref), { ref, name: stringOf(dict.get('Name')) || 'Tanpa nama', visible: base });
  }
  const set = (key, visible) => {
    for (const ref of arrayItems(config?.get(key))) if (groups.has(refNum(ref))) groups.get(refNum(ref)).visible = visible;
  };
  set('ON', true);
  set('OFF', false);
  for (const item of arrayItems(config?.get('AS'))) {
    const usage = readDict(item);
    if (nameOf(usage?.get('Event')) !== 'View' || !arrayItems(usage.get('Category')).some((c) => nameOf(c) === 'View')) continue;
    for (const ref of arrayItems(usage.get('OCGs'))) {
      const state = nameOf(readDict(readDict(readDict(ref)?.get('Usage'))?.get('View'))?.get('ViewState'));
      if (state && groups.has(refNum(ref))) groups.get(refNum(ref)).visible = state !== 'OFF';
    }
  }

  const isOn = (ref) => groups.get(refNum(ref))?.visible ?? true;
  const evaluate = (expr, depth = 0) => {
    const [head, ...rest] = arrayItems(expr);
    if (!head || depth > 20) return isOn(expr);
    const op = nameOf(head);
    if (op === 'Not') return !evaluate(rest[0], depth + 1);
    if (op === 'Or') return rest.some((r) => evaluate(r, depth + 1));
    return rest.every((r) => evaluate(r, depth + 1));
  };
  const isHidden = (ref) => {
    const dict = groups.size ? readDict(ref) : null;
    if (!dict) return false;
    if (nameOf(dict.get('Type')) !== 'OCMD') return !isOn(ref);
    if (readArray(dict.get('VE'))) return !evaluate(dict.get('VE'));
    const own = dict.get('OCGs');
    const members = (readArray(own) ? arrayItems(own) : [own]).filter((m) => groups.has(refNum(m)));
    if (!members.length) return false;
    const policy = nameOf(dict.get('P')) || 'AnyOn';
    const visible = { AllOn: members.every(isOn), AnyOff: members.some((m) => !isOn(m)), AllOff: members.every((m) => !isOn(m)) }[policy] ?? members.some(isOn);
    return !visible;
  };
  return { groups, hidden: [...groups.values()].filter((g) => !g.visible), isHidden };
}

const PATH_OPS = new Set(['m', 'l', 'c', 'v', 'y', 're', 'h']);
const SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);

/**
 * Isi content stream tanpa bagian yang berada di layer tersembunyi. Operator status (warna, matriks, klip) tetap ada
 * karena bisa memengaruhi isi sesudahnya. Null bila tidak ada yang berubah. `out.shifted` = ada teks tampak yang
 * posisinya bergantung pada teks yang dibuang.
 */
function withoutHiddenLayers(env, bytes, getResources, holder, layers, out) {
  const editor = new StreamEditor(bytes);
  const tags = []; // tanda isi yang masih terbuka: { mine, operand, cut, alive }
  const lookup = (kind, name) => readDict(getResources().get(kind))?.get(name) || null;
  let pathStart = -1;
  let clip = false;
  let advanced = false;
  let alive = 0;
  const paint = (hidden) => {
    if (!hidden) alive++;
    else tags.forEach((tag) => (tag.cut = true));
  };
  eachOperator(bytes, (op) => {
    const arg = op.args[0];
    const hidden = tags.some((tag) => tag.mine);
    const inPath = pathStart >= 0;
    if (op.op === 'BMC' || op.op === 'BDC') {
      const mine = op.op === 'BDC' && arg?.value === 'OC' && op.args[1]?.type === 'name' && layers.isHidden(lookup('Properties', op.args[1].value));
      tags.push({ mine, operand: mine ? null : op.args[1], cut: hidden || mine, alive });
      if (mine) editor.replace(op.start, op.end, '/Span BMC');
    } else if (op.op === 'EMC') {
      const tag = tags.pop();
      if (tag?.cut) stripTag(env, editor, { bytes, getResources, holder, operand: tag.operand, keys: alive === tag.alive ? TAG_TEXT : ['ActualText', 'E'] });
    } else if (op.op === 'DP') {
      if (hidden) stripTag(env, editor, { bytes, getResources, holder, operand: op.args[1], keys: TAG_TEXT });
    } else if (PATH_OPS.has(op.op)) {
      if (hidden && !inPath) pathStart = op.start;
    } else if (op.op === 'W' || op.op === 'W*') {
      clip = true;
    } else if (PAINT_OPS[op.op] || op.op === 'n') {
      if (op.op !== 'n') paint(hidden);
      if (hidden && clip) editor.replace(op.start, op.end, 'n');
      else if (hidden) editor.replace(inPath ? pathStart : op.start, op.end, '');
      pathStart = -1;
      clip = false;
    } else if (op.op === 'Do') {
      const ref = arg?.type === 'name' ? lookup('XObject', arg.value) : null;
      const gone = hidden || Boolean(ref?.isStream() && layers.isHidden(ref.resolve().get('OC')));
      paint(gone);
      if (!gone) return;
      editor.replace(op.start, op.end, '');
      if (refNum(ref)) env.retired.add(refNum(ref));
    } else if (SHOW_OPS.has(op.op)) {
      paint(hidden);
      if (hidden) {
        const spacing = op.op === '"' && op.args.length === 3 ? `${op.args[0].value} Tw ${op.args[1].value} Tc ` : '';
        editor.replace(op.start, op.end, op.op === "'" || op.op === '"' ? `${spacing}T*` : '');
        advanced = true;
      } else if (advanced && op.op !== "'" && op.op !== '"') {
        out.shifted = true;
      }
    } else if (op.op === 'sh' || op.op === 'BI') {
      paint(hidden);
      if (hidden) editor.replace(op.start, op.end, '');
    } else if (['Td', 'TD', 'Tm', 'T*', 'BT', 'ET'].includes(op.op)) {
      advanced = false;
    }
  });
  return editor.changed ? editor.finish() : null;
}

/** Hapus isi layer tersembunyi dari seluruh dokumen, lalu buang layernya dari daftar layer. */
function removeHiddenLayers(env, layers, warnings) {
  const { pdfDoc } = env;
  const shifted = [];
  core.forEachPageObject(pdfDoc, (page, index) => {
    const out = { shifted: false };
    rewritePage(env, page, (bytes, resources) => withoutHiddenLayers(env, bytes, resources, page, layers, out));
    if (out.shifted) shifted.push(index);
    dropAnnots(pdfDoc, page, (annot) => layers.isHidden(annot.get('OC')));
  });
  forEachObject(pdfDoc, (obj, n, ref) => {
    if (!ref.isStream() || !(nameOf(obj.get('Subtype')) === 'Form' || obj.get('PatternType').isNumber())) return;
    const empty = pdfDoc.newDictionary();
    let own = null;
    const resources = (write) => {
      if (write && !own) own = privateResources(pdfDoc, obj, obj.get('Resources'));
      return own || readDict(obj.get('Resources')) || empty;
    };
    const next = withoutHiddenLayers(env, streamBytes(ref) || Buffer.alloc(0), resources, obj, layers, {});
    if (!next) return;
    ref.writeStream(next);
    if (own) pruneResources(own, next);
  });
  if (shifted.length) warnings.push(`Teks di halaman ${compactPages(shifted)} menyambung langsung dari layer tersembunyi, jadi posisinya bisa bergeser. Periksa halaman itu.`);

  const gone = new Set(layers.hidden.map((g) => refNum(g.ref)));
  const prune = (holder, key) => {
    const list = readArray(holder?.get(key));
    if (!list) return;
    const keep = pdfDoc.newArray();
    for (const item of arrayItems(list)) {
      if (gone.has(refNum(item))) continue;
      const box = pdfDoc.newDictionary();
      box.put('x', item);
      if (!refNum(item) && readArray(item)) prune(box, 'x');
      keep.push(box.get('x'));
    }
    holder.put(key, keep);
  };
  forEachObject(pdfDoc, (obj) => {
    if (nameOf(obj.get('Type')) !== 'OCMD') return;
    const own = obj.get('OCGs');
    const members = readArray(own) ? arrayItems(own) : [own];
    const expression = obj.get('VE').isNull() ? '' : obj.get('VE').toString(true);
    const inExpression = [...gone].some((n) => new RegExp(`(^|[^\\d])${n} \\d+ R`).test(expression));
    if (!inExpression && !members.some((m) => gone.has(refNum(m)))) return;
    // Isi yang masih terlihat tidak boleh lagi bergantung pada layer yang sudah tidak ada.
    obj.delete('VE');
    if (readArray(own)) prune(obj, 'OCGs');
    if (inExpression || !readArray(own) || !readArray(obj.get('OCGs')).length) obj.delete('OCGs');
  });
  const root = getCatalog(pdfDoc);
  const props = readDict(root.get('OCProperties'));
  prune(props, 'OCGs');
  for (const config of [readDict(props.get('D')), ...arrayItems(props.get('Configs')).map(readDict)]) {
    for (const key of ['ON', 'OFF', 'Order', 'Locked', 'RBGroups']) prune(config, key);
    for (const item of arrayItems(config?.get('AS'))) prune(readDict(item), 'OCGs');
  }
  if (!readArray(props.get('OCGs'))?.length) root.delete('OCProperties');
  for (const n of gone) pdfDoc.deleteObject(n);
}

/** Buang anotasi yang memenuhi `test`. Objeknya ikut dihapus, karena pohon struktur masih bisa merujuknya. */
function dropAnnots(pdfDoc, pageObj, test) {
  const all = [];
  const gone = new Set();
  let count = 0;
  forEachAnnot(pageObj, (annot, ref) => {
    const drop = test(annot, ref);
    all.push({ ref, drop });
    if (!drop) return;
    count++;
    const element = structElement(pdfDoc, annot);
    if (element) [...TAG_TEXT, 'T'].forEach((key) => !element.get(key).isNull() && element.delete(key));
    for (const target of [ref, annot.get('Popup')]) if (refNum(target)) gone.add(refNum(target));
  });
  if (!count) return 0;
  const keep = pdfDoc.newArray();
  for (const { ref, drop } of all) if (!drop && !gone.has(refNum(ref))) keep.push(ref);
  if (keep.length) pageObj.put('Annots', keep);
  else pageObj.delete('Annots');
  for (const n of gone) pdfDoc.deleteObject(n);
  return count;
}

// ============================================================================
// 10. DATA TERSEMBUNYI
//
// Satu pemeriksa dipakai dua kali: menampilkan temuan ke pengguna, dan membuktikan bahwa hasil sanitasi sudah bersih.
// ============================================================================
/** `shown` = terlihat pengguna di halaman atau panel, jadi tidak ikut dibersihkan kecuali diminta. */
const HIDDEN_CATEGORIES = [
  { id: 'metadata', label: 'Properti dokumen & keterangan foto' },
  { id: 'xmp', label: 'Metadata XMP' },
  { id: 'attachments', label: 'Lampiran & media' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'actions', label: 'Tindakan otomatis & tautan ke program' },
  { id: 'hiddenText', label: 'Teks tersembunyi' },
  { id: 'hiddenLayers', label: 'Layer tersembunyi' },
  { id: 'scanEdits', label: 'Tulisan lama di balik suntingan hasil pindai' },
  { id: 'offPage', label: 'Isi di luar area halaman' },
  { id: 'revisions', label: 'Revisi lama & objek terhapus' },
  { id: 'thumbnails', label: 'Gambar mini halaman' },
  { id: 'pieceInfo', label: 'Data internal aplikasi pembuat' },
  { id: 'other', label: 'Data internal lain' },
  { id: 'ocrText', label: 'Lapisan teks OCR', shown: true },
  { id: 'comments', label: 'Komentar & markup', shown: true },
  { id: 'formFields', label: 'Kolom formulir', shown: true },
  { id: 'bookmarks', label: 'Daftar isi (bookmark)', shown: true },
];
const CATEGORY_IDS = HIDDEN_CATEGORIES.map((c) => c.id);
const categoryLabel = (id) => HIDDEN_CATEGORIES.find((c) => c.id === id).label;

const INFO_LABELS = {
  Title: 'Judul', Author: 'Penulis', Subject: 'Subjek', Keywords: 'Kata kunci', Creator: 'Aplikasi', Producer: 'Pembuat PDF', CreationDate: 'Dibuat', ModDate: 'Diubah', Trapped: 'Trapping',
};
const MEDIA_ANNOTS = new Set(['FileAttachment', 'RichMedia', 'Screen', 'Movie', 'Sound', '3D']);
const PROGRAM_ACTIONS = new Set([
  'Launch', 'GoToR', 'GoToE', 'Thread', 'Sound', 'Movie', 'Hide', 'SubmitForm', 'ResetForm', 'ImportData', 'SetOCGState', 'Rendition', 'Trans', 'GoTo3DView', 'RichMediaExecute',
]);
const ALL_ACTIONS = new Set([...PROGRAM_ACTIONS, 'JavaScript', 'GoTo', 'URI', 'Named']);
const OTHER_NAMES = { Templates: 'Templat halaman', Pages: 'Templat halaman', AlternatePresentations: 'Presentasi alternatif', URLS: 'Alamat sumber Web Capture', IDS: 'Data Web Capture' };
const OTHER_KEYS = { SpiderInfo: 'Riwayat Web Capture', Legal: 'Pernyataan legal', Threads: 'Alur artikel' };
const OTHER_IMAGE_KEYS = { OPI: 'Lokasi file gambar asli (OPI)', Alternates: 'Versi lain dari gambar' };
const HIDDEN_OR_NOVIEW = 2 | 32;
// Markup yang biasa dipakai menutup teks. Stempel dan coretan tidak termasuk: tintanya hanya kebetulan mengenai huruf.
const COVERING_ANNOTS = new Set(['Square', 'Circle', 'Polygon', 'FreeText', 'Redact', 'Highlight']);

const clip = (text, max = 80) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/** Setiap kamus di dokumen, termasuk yang bersarang langsung di objek lain. fn(kamus, nomorObjek, rujukan). */
function forEachDict(pdfDoc, fn) {
  forEachObject(pdfDoc, (obj, n, ref) => walkDirect(obj, (d) => d.isDictionary() && fn(d, n, ref)));
}

// ---------------------------------------------------------------------------
// Keterangan di dalam gambar (EXIF, XMP, IPTC)
// ---------------------------------------------------------------------------
function codedImage(ref, dict) {
  const filter = dict.get('Filter');
  const filters = readArray(filter) ? arrayItems(filter).map(nameOf) : [nameOf(filter)];
  const kind = filters[filters.length - 1];
  if (kind !== 'DCTDecode' && kind !== 'JPXDecode') return null;
  let buf = null;
  try {
    buf = ref.readRawStream();
    const raw = Buffer.from(buf.asUint8Array());
    if (filters.length === 1) return { kind, data: raw };
    if (filters.length === 2 && filters[0] === 'FlateDecode' && !readArray(dict.get('DecodeParms'))) return { kind, data: zlib.inflateSync(raw) };
    return { kind, data: null };
  } catch {
    return { kind, data: null };
  } finally {
    destroyQuietly(buf);
  }
}

/**
 * JPEG tanpa EXIF, XMP, IPTC, komentar, dan data tambahan setelah akhir gambar. Profil warna tetap ada.
 * `notes` = bagian yang dibuang.
 */
function stripJpeg(jpeg) {
  const removed = new Set();
  const keep = [];
  const notes = [];
  if (jpeg.readUInt16BE(0) !== 0xffd8) return { data: jpeg, removed, notes };
  let at = 2;
  let from = 0;
  while (at + 4 <= jpeg.length) {
    if (jpeg[at] !== 0xff) {
      const next = jpeg.indexOf(0xff, at); // lewati isi gambar terkompresi
      if (next < 0) break;
      at = next;
      continue;
    }
    const marker = jpeg[at + 1];
    if (marker === 0 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd7)) {
      at += marker === 0xff ? 1 : 2;
      continue;
    }
    if (marker === 0xd9) {
      const rest = jpeg.subarray(at + 2);
      if (rest.some((b) => b !== 0)) {
        removed.add('data di belakang gambar');
        notes.push(rest);
      }
      keep.push(jpeg.subarray(from, at + 2));
      return { data: removed.size ? Buffer.concat(keep) : jpeg, removed, notes };
    }
    const size = 2 + jpeg.readUInt16BE(at + 2);
    const tag = jpeg.toString('latin1', at + 4, at + 16);
    const color = marker === 0xe2 && tag.startsWith('ICC_PROFILE');
    const thumbnail = marker === 0xe0 && tag.startsWith('JFXX');
    if (marker === 0xfe || thumbnail || (marker >= 0xe1 && marker <= 0xef && marker !== 0xee && !color)) {
      removed.add(marker === 0xfe ? 'komentar' : thumbnail ? 'gambar mini' : marker === 0xed ? 'IPTC' : marker === 0xe1 ? (tag.startsWith('Exif') ? 'EXIF' : 'XMP') : 'data kamera');
      notes.push(jpeg.subarray(at + 4, at + size));
      keep.push(jpeg.subarray(from, at));
      from = at + size;
    }
    at += size;
  }
  keep.push(jpeg.subarray(from));
  return { data: removed.size ? Buffer.concat(keep) : jpeg, removed, notes };
}

/** JPEG 2000 tanpa kotak XML dan UUID (XMP, EXIF, GPS). */
function stripJpx(jpx) {
  const removed = new Set();
  const keep = [];
  const notes = [];
  for (let at = 0; at + 8 <= jpx.length; ) {
    let size = jpx.readUInt32BE(at);
    if (size === 1 && at + 16 <= jpx.length) size = Number(jpx.readBigUInt64BE(at + 8));
    if (size === 0 || at + size > jpx.length) size = jpx.length - at;
    if (size < 8) return { data: jpx, removed: new Set(), notes: [] };
    const type = jpx.latin1Slice(at + 4, at + 8);
    const note = ['xml ', 'uuid', 'uinf'].includes(type);
    if (note) removed.add('XMP');
    (note ? notes : keep).push(jpx.subarray(at, at + size));
    at += size;
  }
  return { data: removed.size ? Buffer.concat(keep) : jpx, removed, notes };
}

/** fn(ref, kamus, bersih | null) untuk tiap gambar JPEG/JPEG 2000; null = terbungkus filter yang tidak bisa diperiksa. */
function forEachCodedImage(pdfDoc, fn) {
  forEachObject(pdfDoc, (obj, n, ref) => {
    if (!ref.isStream() || nameOf(obj.get('Subtype')) !== 'Image') return;
    const image = codedImage(ref, obj);
    if (!image) return;
    fn(ref, obj, image.data && image.data.length > 4 ? (image.kind === 'DCTDecode' ? stripJpeg : stripJpx)(image.data) : null, image.kind);
  });
}

// ---------------------------------------------------------------------------
// Revisi lama & objek yatim
// ---------------------------------------------------------------------------
/** Isi satu bagian xref: Map nomor → letak (teks) atau null bila bebas, dan letak bagian sebelumnya. */
function readXrefSection(bytes, offset) {
  const entries = new Map();
  let tok = readToken(bytes, offset);
  if (tok.value === 'xref') {
    tok = readToken(bytes, tok.end);
    while (tok.type === 'num') {
      const count = readToken(bytes, tok.end);
      let pos = count.end;
      for (let i = 0; i < count.value; i++) {
        const at = readToken(bytes, pos);
        const kind = readToken(bytes, readToken(bytes, at.end).end);
        if (kind.value !== 'n' && kind.value !== 'f') return null;
        entries.set(tok.value + i, kind.value === 'n' && at.value > 0 ? `@${at.value}` : null);
        pos = kind.end;
      }
      tok = readToken(bytes, pos);
    }
    if (tok.value !== 'trailer') return null;
    const [dict] = parsePdfValue(bytes, tok.end);
    if (!(dict instanceof Map)) return null;
    if (dict.has('XRefStm')) {
      // File hibrida buatan Office: objek di dalam object stream hanya tercatat di sini, jadi bukan revisi terpisah.
      const extra = readXrefSection(bytes, Number(dict.get('XRefStm')));
      extra?.entries.forEach((where, n) => {
        if (!entries.get(n)) entries.set(n, where);
      });
    }
    return { entries, prev: dict.has('Prev') ? Number(dict.get('Prev')) : null };
  }
  const word = readToken(bytes, readToken(bytes, tok.end).end);
  if (word.value !== 'obj') return null;
  const [dict, after] = parsePdfValue(bytes, word.end);
  if (!(dict instanceof Map) || dict.get('Type') !== '/XRef') return null;
  let start = readToken(bytes, after).end;
  if (bytes[start] === 13) start++;
  if (bytes[start] === 10) start++;
  let data = bytes.subarray(start, start + Number(dict.get('Length')));
  if (dict.has('Filter')) {
    if ([dict.get('Filter')].flat()[0] !== '/FlateDecode') return null;
    data = zlib.inflateSync(data);
  }
  const widths = dict.get('W').map(Number);
  const width = widths.reduce((a, b) => a + b, 0);
  const parms = [dict.get('DecodeParms')].flat()[0];
  if (parms instanceof Map && Number(parms.get('Predictor') || 1) >= 10) data = undoPngPredictor(data, Number(parms.get('Columns') || 1));
  const index = dict.has('Index') ? dict.get('Index').map(Number) : [0, Number(dict.get('Size'))];
  const read = (at, size) => {
    let v = 0;
    for (let i = 0; i < size; i++) v = v * 256 + data[at + i];
    return v;
  };
  let at = 0;
  for (let i = 0; i + 1 < index.length; i += 2) {
    for (let n = index[i]; n < index[i] + index[i + 1] && at + width <= data.length; n++, at += width) {
      const kind = widths[0] ? read(at, widths[0]) : 1;
      const a = read(at + widths[0], widths[1]);
      entries.set(n, kind === 1 ? `@${a}` : kind === 2 ? `${a}/${read(at + widths[0] + widths[1], widths[2])}` : null);
    }
  }
  return { entries, prev: dict.has('Prev') ? Number(dict.get('Prev')) : null };
}

function undoPngPredictor(data, columns) {
  const rows = Math.floor(data.length / (columns + 1));
  const out = Buffer.alloc(rows * columns);
  for (let r = 0; r < rows; r++) {
    const filter = data[r * (columns + 1)];
    for (let i = 0; i < columns; i++) {
      const at = r * columns + i;
      const left = i ? out[at - 1] : 0;
      const up = r ? out[at - columns] : 0;
      const corner = i && r ? out[at - columns - 1] : 0;
      const p = left + up - corner;
      const paeth = Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - corner) ? left : Math.abs(p - up) <= Math.abs(p - corner) ? up : corner;
      out[at] = data[r * (columns + 1) + 1 + i] + [0, left, up, (left + up) >> 1, paeth][filter];
    }
  }
  return out;
}

/** Versi lama objek yang masih tersimpan di file: { sections, objects }, atau null bila tabelnya tidak terbaca. */
function countSuperseded(bytes) {
  try {
    const anchor = bytes.lastIndexOf('startxref');
    let at = readToken(bytes, anchor + 9).value;
    const current = new Map();
    const seen = new Set();
    let sections = 0;
    let objects = 0;
    while (Number.isInteger(at) && at >= 0 && !seen.has(at)) {
      seen.add(at);
      const section = readXrefSection(bytes, at);
      if (!section) return null;
      let replaced = 0;
      section.entries.forEach((where, n) => {
        if (!current.has(n)) current.set(n, where);
        else if (where && current.get(n) !== where) replaced++;
      });
      if (replaced) sections++;
      objects += replaced;
      at = section.prev;
    }
    return { sections, objects };
  } catch {
    return null;
  }
}

/** Objek yang masih dirujuk dari akar dokumen. `extra` = akar tambahan yang sedang dilepas dari katalog. */
function reachableObjects(pdfDoc, extra = null) {
  const links = new Map();
  const skip = new Set();
  const refsIn = (obj) => {
    const found = [];
    walkDirect(obj, (d) => d.forEach((value) => {
      if (value.isIndirect()) found.push(value.asIndirect());
    }));
    return found;
  };
  let linearized = false;
  forEachObject(pdfDoc, (obj, n) => {
    links.set(n, refsIn(obj));
    if (!obj.isDictionary()) return;
    if (!obj.get('Linearized').isNull()) linearized = true;
    if (['ObjStm', 'XRef'].includes(nameOf(obj.get('Type'))) || !obj.get('Linearized').isNull()) skip.add(n);
  });
  const reached = new Set();
  const queue = refsIn(pdfDoc.getTrailer());
  if (extra && !extra.isNull()) queue.push(...(refNum(extra) ? [refNum(extra)] : refsIn(extra)));
  while (queue.length) {
    const n = queue.pop();
    if (reached.has(n)) continue;
    reached.add(n);
    for (const next of links.get(n) || []) queue.push(next);
  }
  return { reached, links, skip, linearized };
}

/** Jumlah objek yang tidak lagi dirujuk dari mana pun tetapi isinya masih ada di file. */
function countOrphans(pdfDoc) {
  const { reached, links, skip, linearized } = reachableObjects(pdfDoc);
  // Kamus kosong sisa pembuat PDF (mis. "<</Names[]>>" dari Office) tidak memuat informasi apa pun.
  const isEmpty = (n) => !pdfDoc.newIndirect(n).isStream() && pdfDoc.newIndirect(n).resolve().toString(true).length < 24;
  let count = 0;
  for (const n of links.keys()) if (!reached.has(n) && !skip.has(n) && !isEmpty(n)) count++;
  return Math.max(0, count - (linearized ? 1 : 0)); // file "tampilan web cepat" punya satu stream petunjuk yang memang tidak dirujuk
}

const DRAWING_LABELS = { XObject: 'gambar atau potongan halaman', Pattern: 'pola', ExtGState: 'topeng gambar', Properties: 'teks pengganti' };

/**
 * Isi yang terdaftar di Resources tetapi tidak dipakai content stream mana pun, mis. gambar halaman lain yang terbawa
 * saat PDF dipecah. Pembaca PDF tidak menampilkannya, tetapi siapa pun bisa mengambilnya dari file. Yang tidak bisa
 * dipastikan (stream rusak, pemilik kamus tidak dikenal) dianggap terpakai.
 * Mengembalikan [{ kind, dict, name }].
 */
function unusedDrawings(pdfDoc) {
  const listed = new Map(); // kamus per jenis → { kind, used: nama yang dipakai, atau null bila semuanya dianggap terpakai }
  const loose = Object.fromEntries(PRUNED_RESOURCES.map((kind) => [kind, new Set()]));
  const keyOf = (ref) => refNum(ref) || `*${ref.resolve().pointer}`;
  const entryOf = (res, kind) => {
    const ref = res?.get(kind);
    if (!readDict(ref)) return null;
    if (!listed.has(keyOf(ref))) listed.set(keyOf(ref), { kind, used: new Set() });
    return listed.get(keyOf(ref));
  };
  const note = (bytes, res, trail = new Set()) => {
    const used = bytes ? usedNames(bytes) : null;
    for (const kind of PRUNED_RESOURCES) {
      const entry = entryOf(res, kind);
      if (!entry) continue;
      if (!used) entry.used = null;
      for (const name of used?.[kind] || []) {
        entry.used?.add(name);
        const item = readDict(res.get(kind)).get(name);
        const inner = kind === 'ExtGState' ? readDict(readDict(item)?.get('SMask'))?.get('G') : item;
        // Form dan pola tanpa Resources sendiri memakai kamus ini juga.
        const draws = inner?.isStream() && (isForm(inner) || inner.resolve().get('PatternType').isNumber());
        if (draws && inner.resolve().get('Resources').isNull() && !trail.has(refNum(inner))) note(streamBytes(inner), res, new Set(trail).add(refNum(inner)));
      }
    }
  };
  forEachObject(pdfDoc, (obj, n, ref) => {
    if (!obj.isDictionary()) return;
    const type = nameOf(obj.get('Type'));
    const res = readDict(obj.get('Resources'));
    if (type === 'Page' || type === 'Template' || (!ref.isStream() && !obj.get('Contents').isNull() && !obj.get('MediaBox').isNull())) {
      const own = readDict(obj.getInheritable('Resources'));
      const contents = obj.get('Contents');
      const parts = (readArray(contents) ? arrayItems(contents) : [contents]).filter((part) => part.isStream()).map(streamBytes);
      note(parts.includes(null) ? null : Buffer.concat(parts.flatMap((part) => [part, Buffer.from('\n')])), own);
      forEachAppearance(obj, (stream) => stream.resolve().get('Resources').isNull() && note(streamBytes(stream), own));
    } else if (type === 'Pages') {
      PRUNED_RESOURCES.forEach((kind) => entryOf(res, kind));
    } else if (ref.isStream() && res && (nameOf(obj.get('Subtype')) === 'Form' || !obj.get('BBox').isNull())) {
      note(streamBytes(ref), res);
    } else if (nameOf(obj.get('Subtype')) === 'Type3') {
      readDict(obj.get('CharProcs'))?.forEach((glyph) => {
        const bytes = streamBytes(glyph);
        if (res) note(bytes, res);
        else if (bytes) Object.entries(usedNames(bytes)).forEach(([kind, names]) => names.forEach((name) => loose[kind].add(name)));
      });
    }
  });

  const reached = new Set();
  const skipped = [];
  const queue = [];
  const visit = (value, id, depth = 0) => {
    if (depth > 60) return;
    const children = [];
    if (value.isArray()) children.push(...arrayItems(value));
    else if (value.isDictionary()) {
      const entry = listed.get(id || `*${value.pointer}`);
      value.forEach((child, name) => {
        if (entry?.used && !entry.used.has(name) && !loose[entry.kind].has(name)) skipped.push({ kind: entry.kind, dict: value, name, child });
        else children.push(child);
      });
    }
    for (const child of children) {
      if (child.isIndirect()) queue.push(child.asIndirect());
      else visit(child, 0, depth + 1);
    }
  };
  visit(pdfDoc.getTrailer(), 0);
  while (queue.length) {
    const n = queue.pop();
    if (reached.has(n)) continue;
    reached.add(n);
    visit(pdfDoc.newIndirect(n).resolve(), n);
  }
  const holdsContent = ({ kind, child }) => {
    if (kind === 'XObject' || kind === 'Pattern') return child.isStream();
    const dict = readDict(child);
    return Boolean(dict) && (kind === 'ExtGState' ? Boolean(readDict(dict.get('SMask'))) : TAG_TEXT.some((key) => !dict.get(key).isNull()));
  };
  return skipped.filter((item) => !reached.has(refNum(item.child)) && holdsContent(item));
}

// ---------------------------------------------------------------------------
// Tindakan (JavaScript, buka program, kirim formulir, …)
// ---------------------------------------------------------------------------
const isScript = (action) => nameOf(action.get('S')) === 'JavaScript' || (nameOf(action.get('S')) === 'URI' && /^\s*javascript:/i.test(stringOf(action.get('URI'))));
const XFA_SCRIPT = /<([\w.-]+:)?script\b[^>]*?(\/>|>[\s\S]*?<\/\1script>)/g;

function xfaParts(pdfDoc) {
  const xfa = readDict(getCatalog(pdfDoc).get('AcroForm'))?.get('XFA');
  if (!xfa || xfa.isNull()) return [];
  return (readArray(xfa) ? arrayItems(xfa) : [xfa]).filter((ref) => ref.isStream());
}

/** Buang tindakan terpilih di mana pun letaknya. Tindakan lain dalam rangkaian yang sama tetap berjalan. */
function pruneActions(pdfDoc, { scripts, programs }) {
  const dropped = (action) => (isScript(action) ? scripts : programs && PROGRAM_ACTIONS.has(nameOf(action.get('S'))));
  const toArray = (list) => {
    const out = pdfDoc.newArray();
    list.forEach((item) => out.push(item));
    return out;
  };
  const clean = (value, depth = 0) => {
    const action = readDict(value);
    if (!action || depth > 50) return null;
    const next = action.get('Next');
    const followers = (readArray(next) ? arrayItems(next) : [next]).map((item) => clean(item, depth + 1)).filter(Boolean);
    if (dropped(action)) {
      const [head, ...rest] = followers;
      if (rest.length) readDict(head).put('Next', toArray([...(readArray(readDict(head).get('Next')) ? arrayItems(readDict(head).get('Next')) : [readDict(head).get('Next')]).filter((x) => !x.isNull()), ...rest]));
      return head || null;
    }
    if (!next.isNull()) {
      if (followers.length) action.put('Next', followers.length > 1 ? toArray(followers) : followers[0]);
      else action.delete('Next');
    }
    if (scripts && !action.get('JS').isNull()) action.delete('JS');
    return value;
  };
  const apply = (dict, key) => {
    const value = dict.get(key);
    const type = actionType(value);
    if (!ALL_ACTIONS.has(type)) return;
    const next = clean(value);
    if (!next) dict.delete(key);
    else if (next !== value) dict.put(key, next);
  };
  forEachDict(pdfDoc, (dict) => {
    apply(dict, 'A');
    apply(dict, 'PA');
    const extra = readDict(dict.get('AA'));
    if (!extra) return;
    if (programs) {
      dict.delete('AA');
      return;
    }
    const keys = [];
    extra.forEach((value, key) => keys.push(key));
    keys.forEach((key) => apply(extra, key));
    if (keys.every((key) => extra.get(key).isNull())) dict.delete('AA');
  });
  const root = getCatalog(pdfDoc);
  apply(root, 'OpenAction');
  if (programs && actionType(root.get('OpenAction')) && actionType(root.get('OpenAction')) !== 'GoTo') root.delete('OpenAction');
  if (!scripts) return;
  readDict(root.get('Names'))?.delete('JavaScript');
  for (const ref of xfaParts(pdfDoc)) {
    const text = (streamBytes(ref) || Buffer.alloc(0)).toString('utf8');
    if (text.search(XFA_SCRIPT) >= 0) ref.writeStream(Buffer.from(text.replace(XFA_SCRIPT, ''), 'utf8'));
  }
}

// ---------------------------------------------------------------------------
// Pemeriksaan
// ---------------------------------------------------------------------------
/** Teks yang tertutup markup berisi warna pekat, mis. kotak hitam yang dikira sensor. */
function markCoveredGlyphs(mupdf, page, pageObj, scan) {
  const covers = [];
  const toFitz = page.getTransform();
  forEachAnnot(pageObj, (annot) => {
    const rect = COVERING_ANNOTS.has(nameOf(annot.get('Subtype'))) ? readNumbers(annot.get('Rect')) : null;
    const flags = annot.get('F').isNumber() ? annot.get('F').asNumber() : 0;
    if (rect?.length === 4 && !(flags & HIDDEN_OR_NOVIEW)) covers.push(boundsOf([[rect[0], rect[1]], [rect[2], rect[3]], [rect[0], rect[3]], [rect[2], rect[1]]].map((p) => transform(toFitz, p))));
  });
  const candidates = covers.length ? scan.glyphs.filter((g) => g.inner && !g.hidden && covers.some((c) => boxesTouch(c, g.inner))) : [];
  if (!candidates.length) return;
  const { bounds } = scan;
  const scale = clamp(Math.sqrt(4e6 / ((bounds[2] - bounds[0]) * (bounds[3] - bounds[1]))), 0.2, 2);
  const matrix = mupdf.Matrix.scale(scale, scale);
  const nothing = new mupdf.Path();
  const pictures = [true, false].map((withText) => drawPage(mupdf, bounds, scale, (device) => {
    if (withText) page.runPageContents(device, matrix);
    else runContents(mupdf, page, matrix, device, { onText: (call) => (call.startsWith('clip') ? device.clipPath(nothing, false, matrix) : undefined) });
    page.runPageAnnots(device, matrix);
  }));
  const [a, b] = pictures.map((p) => p.getPixels());
  const stride = pictures[0].getStride();
  const [x0, y0, x1, y1] = pixelFrame(bounds, scale);
  for (const g of candidates) {
    let change = 0;
    for (let y = Math.max(0, Math.floor(g.inner[1] * scale) - y0); y < Math.min(y1 - y0, Math.ceil(g.inner[3] * scale) - y0); y++) {
      for (let x = Math.max(0, Math.floor(g.inner[0] * scale) - x0) * 3; x < Math.min(x1 - x0, Math.ceil(g.inner[2] * scale) - x0) * 3; x++) change = Math.max(change, Math.abs(a[y * stride + x] - b[y * stride + x]));
    }
    if (change <= INVISIBLE_DIFF) g.hidden = g.covered = true;
  }
  destroyQuietly(nothing, ...pictures);
}

function fileLabel(ref) {
  try {
    const { fileName, size } = core.readFileSpec(ref);
    return size ? `${fileName} (${plural(size, 'byte')})` : fileName;
  } catch {
    return 'File rusak';
  }
}

/** Kumpulan temuan per kategori. */
class Findings {
  constructor() {
    this.map = new Map(CATEGORY_IDS.map((id) => [id, { count: 0, samples: [], pages: new Set(), notes: new Set() }]));
  }

  add(id, sample = '', page = -1, count = 1) {
    const entry = this.map.get(id);
    entry.count += count;
    if (page >= 0) entry.pages.add(page);
    const text = clip(sample);
    if (text && entry.samples.length < 8 && !entry.samples.includes(text)) entry.samples.push(text);
  }

  note(id, text) {
    this.map.get(id).notes.add(text);
  }

  counts(ids = CATEGORY_IDS) {
    return Object.fromEntries(ids.map((id) => [id, this.map.get(id).count]));
  }
}

const COMMENT_LABELS = {
  Text: 'Catatan', FreeText: 'Teks bebas', Line: 'Garis', Square: 'Kotak', Circle: 'Lingkaran', Polygon: 'Poligon', PolyLine: 'Garis bersambung', Highlight: 'Stabilo',
  Underline: 'Garis bawah', Squiggly: 'Garis bergelombang', StrikeOut: 'Coretan teks', Stamp: 'Stempel', Caret: 'Sisipan', Ink: 'Coretan tangan', Redact: 'Tanda sensor',
};

/** Periksa kategori yang diminta. `bytes` = isi file, untuk mencari revisi lama. */
async function findHiddenData(mupdf, pdfDoc, bytes, wanted, warnings, onPage = null) {
  const out = new Findings();
  const want = (id) => wanted.has(id);
  const root = getCatalog(pdfDoc);

  if (want('revisions')) {
    const old = bytes ? countSuperseded(bytes) : { sections: 0, objects: 0 };
    if (!old) out.note('revisions', 'Tabel objek file tidak terbaca, jadi revisi lama tidak bisa dihitung.');
    else if (old.objects) out.add('revisions', `${plural(old.sections, 'revisi lama')} (${plural(old.objects, 'objek sudah diganti')})`, -1, old.objects);
    const orphans = countOrphans(pdfDoc);
    if (orphans) out.add('revisions', plural(orphans, 'objek tidak terpakai lagi'), -1, orphans);
  }

  if (want('metadata')) {
    for (const [key, value] of Object.entries(readInfo(pdfDoc))) if (value) out.add('metadata', `${INFO_LABELS[key] || key}: ${value}`);
    let unreadable = 0;
    forEachCodedImage(pdfDoc, (ref, dict, clean) => {
      if (!clean) unreadable++;
      else if (clean.removed.size) out.add('metadata', `Gambar ${dict.get('Width').asNumber()}×${dict.get('Height').asNumber()}: ${[...clean.removed].join(', ')}`);
    });
    if (unreadable) out.note('metadata', `Keterangan di dalam ${plural(unreadable, 'gambar')} tidak bisa diperiksa.`);
  }

  forEachDict(pdfDoc, (dict, n) => {
    if (want('xmp') && dict.get('Metadata').isStream()) out.add('xmp', dict.get('Type').isName() ? `${nameOf(dict.get('Type'))} (objek ${n})` : `Objek ${n}`);
    if (want('attachments') && readDict(dict.get('EF'))) {
      out.add('attachments', fileLabel(dict));
    }
    if (want('pieceInfo')) {
      const info = readDict(dict.get('PieceInfo'));
      const apps = [];
      info?.forEach((value, key) => apps.push(key));
      if (info) out.add('pieceInfo', apps.join(', '));
    }
    const type = nameOf(dict.get('S'));
    if (want('javascript') && (isScript(dict) || (type === 'Rendition' && !dict.get('JS').isNull()))) {
      const code = dict.get('JS');
      out.add('javascript', stringOf(code) || (streamBytes(code) || stringOf(dict.get('URI'))).toString());
    }
    if (want('actions')) {
      if (PROGRAM_ACTIONS.has(type)) {
        const target = readDict(dict.get('F')) ? fileLabel(dict.get('F')) : stringOf(dict.get('F'));
        out.add('actions', `${type}${target ? `: ${target}` : ''}`);
      }
      readDict(dict.get('AA'))?.forEach((action, key) => {
        if (['GoTo', 'URI', 'Named'].includes(actionType(action))) out.add('actions', `Otomatis (${key}): ${actionType(action)} ${stringOf(readDict(action).get('URI'))}`);
      });
    }
  });
  if (want('actions') && ['URI', 'Named'].includes(actionType(root.get('OpenAction')))) out.add('actions', `Saat dibuka: ${actionType(root.get('OpenAction'))} ${stringOf(readDict(root.get('OpenAction')).get('URI'))}`);
  if (want('javascript')) {
    for (const ref of xfaParts(pdfDoc)) for (const hit of (streamBytes(ref) || Buffer.alloc(0)).toString('utf8').match(XFA_SCRIPT) || []) out.add('javascript', `Skrip formulir XFA: ${hit.replace(/<[^>]*>/g, '')}`);
  }
  if (want('attachments') && readDict(root.get('Collection'))) out.add('attachments', 'Portofolio PDF');

  if (want('hiddenLayers')) for (const layer of readLayers(pdfDoc).hidden) out.add('hiddenLayers', layer.name);
  if (want('bookmarks')) {
    const count = countOutline(pdfDoc);
    if (count) out.add('bookmarks', '', -1, count);
    for (const item of core.readOutline(pdfDoc).slice(0, 8)) out.add('bookmarks', item.title, -1, 0);
  }
  if (want('formFields')) {
    let concealed = 0;
    const form = forEachField(pdfDoc, (field, type) => {
      const value = field.get('V').resolve();
      const shown = value.isString() ? value.asString() : value.isName() && type !== 'Sig' ? value.asName() : type === 'Sig' && !value.isNull() ? '(ditandatangani)' : '';
      out.add('formFields', `${stringOf(field.get('T')) || 'Tanpa nama'}${shown ? ` = ${shown}` : ''}`);
      if (field.get('F').isNumber() && field.get('F').asNumber() & HIDDEN_OR_NOVIEW) concealed++;
    });
    if (form && !form.get('XFA').isNull()) out.add('formFields', 'Formulir XFA');
    if (concealed) out.note('formFields', `${plural(concealed, 'kolom')} tidak terlihat di layar.`);
  }
  if (want('other')) {
    const names = readDict(root.get('Names'));
    for (const [key, label] of Object.entries(OTHER_NAMES)) if (names && !names.get(key).isNull()) out.add('other', label);
    for (const [key, label] of Object.entries(OTHER_KEYS)) if (!root.get(key).isNull()) out.add('other', label);
    const rights = readDict(root.get('Perms'));
    if (rights && (!rights.get('UR3').isNull() || !rights.get('UR').isNull())) out.add('other', 'Hak pakai Adobe Reader');
    forEachObject(pdfDoc, (obj, n, ref) => {
      if (ref.isStream()) for (const [key, label] of Object.entries(OTHER_IMAGE_KEYS)) if (!obj.get(key).isNull()) out.add('other', label);
    });
    const unused = unusedDrawings(pdfDoc);
    for (const [kind, label] of Object.entries(DRAWING_LABELS)) {
      const count = new Set(unused.filter((item) => item.kind === kind).map(({ child }, i) => refNum(child) || `*${i}`)).size;
      if (count) out.add('other', `${plural(count, label)} yang tidak dipakai halaman mana pun`, -1, count);
    }
  }

  const scanText = want('hiddenText') || want('ocrText') || want('offPage');
  const patched = want('scanEdits') && hasScanPatches(pdfDoc);
  const env = newEraseEnv(mupdf, pdfDoc, 'covered');
  const layers = readLayers(pdfDoc);
  const covered = [];
  const total = pdfDoc.countPages();
  for (let index = 0; index < total; index++) {
    const pageObj = pdfDoc.findPage(index).resolve();
    if (want('thumbnails') && !pageObj.get('Thumb').isNull()) out.add('thumbnails', '', index);
    const patches = patched ? scanPatchesOn(env, pageObj).length : 0;
    if (patches) out.add('scanEdits', `Halaman ${index + 1}: ${plural(patches, 'bagian')} yang sudah diganti`, index, patches);
    forEachAnnot(pageObj, (annot) => {
      const subtype = nameOf(annot.get('Subtype'));
      if (want('comments') && COMMENT_TYPES.has(subtype) && subtype !== 'Popup') {
        const author = stringOf(annot.get('T'));
        const text = stringOf(annot.get('Contents'));
        out.add('comments', `${COMMENT_LABELS[subtype]}${author ? ` (${author})` : ''}${text ? `: ${text}` : ''}`, index);
      }
      if (want('attachments') && MEDIA_ANNOTS.has(subtype) && subtype !== 'FileAttachment') out.add('attachments', `Media ${subtype}`, index);
    });
    if (scanText) {
      const page = pdfDoc.loadPage(index);
      try {
        const scan = scanPage(env, page, pageObj, layers);
        markCoveredGlyphs(mupdf, page, pageObj, scan);
        if (scan.glyphs.some((g) => g.covered)) covered.push(index);
        for (const [id, list] of Object.entries(groupFindings(scan))) if (want(id) && list.length) out.add(id, wordsOf(list), index, list.length);
        if (want('hiddenText')) for (const text of scan.hollow) out.add('hiddenText', text, index, [...text].filter((c) => c.trim()).length);
        if (want('offPage')) {
          const shapes = scan.outsideShapes + picturesBeyond(mupdf, page, scan).length + outsideAnnots(page, pageObj, scan.bounds).length;
          if (shapes) out.add('offPage', plural(shapes, 'gambar atau garis'), index, shapes);
        }
      } finally {
        destroyQuietly(page);
      }
    }
    onPage?.(index, total);
    if (index % 8 === 7) await nextTick();
  }
  if (covered.length) out.note('hiddenText', `Di halaman ${compactPages(covered)} ada teks yang tertutup kotak komentar. Teks itu masih bisa disalin dari filenya.`);
  if (out.map.get('scanEdits').count) out.note('scanEdits', 'Tulisan asli di gambar pindaiannya hanya ditutupi tambalan sewarna kertas dan masih bisa dibuka lagi dari filenya.');
  if (want('ocrText') && out.map.get('ocrText').count) out.note('ocrText', 'Teks ini membuat hasil pindaian bisa dicari dan disalin.');
  return out;
}

function groupFindings(scan) {
  const printable = scan.glyphs.filter((g) => g.text.trim());
  return {
    hiddenText: printable.filter((g) => g.hidden && !g.ocr && !g.outside),
    ocrText: printable.filter((g) => g.hidden && g.ocr && !g.outside),
    offPage: printable.filter((g) => g.outside),
  };
}

/** Teks contoh dari huruf terpilih: spasi disisipkan bila urutannya terputus. */
function wordsOf(glyphs) {
  let text = '';
  let previous = -2;
  for (const g of glyphs) {
    if (text && g.index !== previous + 1) text += ' ';
    text += g.text;
    previous = g.index;
    if (text.length > 120) break;
  }
  return text;
}

// Gambar latar lazim dilebihkan sedikit melewati tepi; yang dihitung hanya bagian yang cukup besar untuk memuat isi.
const IMAGE_MARGIN = 12;

/** Gambar yang bagian luarnya (lewat tepi halaman) benar-benar bergambar. Sisi yang putih polos bukan isi. */
function picturesBeyond(mupdf, page, scan) {
  const [x0, y0, x1, y1] = scan.bounds;
  return scan.images.filter((im) => {
    // Kelonggaran: sampel di garis potong hanya tertutup sebagian, dan kompresi JPEG merembes sampai satu blok (8 sampel).
    const margin = im.outside ? 0 : IMAGE_MARGIN + Math.max(4, 9 * im.grain);
    if (!im.outside && im.past <= margin) return false;
    const scale = clamp(Math.sqrt(1e6 / Math.max(1, (im.box[2] - im.box[0]) * (im.box[3] - im.box[1]))), 0.02, 2);
    const matrix = mupdf.Matrix.scale(scale, scale);
    let order = 0;
    const picture = drawPage(mupdf, im.box, scale, (device) => runContents(mupdf, page, matrix, null, {
      onText: () => void order++,
      onPaint(call, args) {
        order++;
        if (order === im.order) device[call](...args);
      },
    }));
    try {
      const [px0, py0, px1, py1] = pixelFrame(im.box, scale);
      const [data, stride] = [picture.getPixels(), picture.getStride()];
      const [l, t, r, b] = [(x0 - margin) * scale, (y0 - margin) * scale, (x1 + margin) * scale, (y1 + margin) * scale];
      for (let y = py0; y < py1; y++) {
        for (let x = px0; x < px1; x++) {
          if (x + 1 > l && x < r && y + 1 > t && y < b) continue;
          const at = (y - py0) * stride + (x - px0) * 3;
          if (Math.min(data[at], data[at + 1], data[at + 2]) < 255 - INVISIBLE_DIFF) return true;
        }
      }
      return false;
    } finally {
      destroyQuietly(picture);
    }
  });
}

/** Anotasi yang seluruhnya berada di luar halaman. */
function outsideAnnots(page, pageObj, bounds) {
  const toFitz = page.getTransform();
  const found = [];
  forEachAnnot(pageObj, (annot, ref) => {
    const rect = readNumbers(annot.get('Rect'));
    if (rect?.length !== 4 || ['Popup', 'Widget'].includes(nameOf(annot.get('Subtype')))) return;
    const box = boundsOf([[rect[0], rect[1]], [rect[2], rect[3]], [rect[0], rect[3]], [rect[2], rect[1]]].map((p) => transform(toFitz, p)));
    if (box[2] > box[0] && (box[2] <= bounds[0] || box[0] >= bounds[2] || box[3] <= bounds[1] || box[1] >= bounds[3])) found.push(refNum(ref));
  });
  return found.filter(Boolean);
}

function pickCategories(selection, fallback) {
  const choice = selection ?? fallback;
  if (choice === 'all') return new Set(CATEGORY_IDS);
  if (choice === 'hidden') return new Set(HIDDEN_CATEGORIES.filter((c) => !c.shown).map((c) => c.id));
  const list = Array.isArray(choice) ? choice : choice && typeof choice === 'object' ? Object.keys(choice).filter((k) => choice[k]) : [choice];
  const unknown = list.find((id) => !CATEGORY_IDS.includes(id));
  if (unknown !== undefined) throw new SecurityError('INVALID_CATEGORY', `Jenis data "${unknown}" tidak dikenali.`);
  if (!list.length) throw new SecurityError('NOTHING_SELECTED', 'Pilih minimal satu jenis data yang ingin dibersihkan.');
  return new Set(list);
}

/**
 * Data yang tidak terlihat tetapi ikut terkirim bersama file.
 * @param {{filePath:string, password?:string, categories?:'all'|'hidden'|string[]}} payload
 */
async function inspectHiddenData(payload = {}, onProgress = null) {
  const { filePath, password = '' } = payload;
  let pdfDoc = null;
  try {
    const wanted = pickCategories(payload.categories, 'all');
    const mupdf = await getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password);
    const warnings = sourceWarnings(pdfDoc);
    const found = await findHiddenData(mupdf, pdfDoc, fs.readFileSync(filePath), wanted, warnings, (index, total) => {
      onProgress?.({ current: index + 1, total, stage: 'inspect', message: `Memeriksa halaman ${index + 1} dari ${total}…` });
    });
    const categories = HIDDEN_CATEGORIES.filter((c) => wanted.has(c.id)).map(({ id, label, shown = false }) => {
      const entry = found.map.get(id);
      const pages = [...entry.pages].sort((a, b) => a - b);
      return { id, label, count: entry.count, visible: shown, samples: entry.samples, pages: pages.length ? compactPages(pages) : null, note: [...entry.notes].join(' ') || null };
    });
    const counts = found.counts([...wanted]);
    return finish({
      ok: true,
      pageCount: pdfDoc.countPages(),
      categories,
      counts,
      totalFound: Object.values(counts).reduce((a, b) => a + b, 0),
      hiddenFound: categories.filter((c) => !c.visible).reduce((sum, c) => sum + c.count, 0),
    }, warnings);
  } catch (err) {
    return fail(err, 'Gagal memeriksa data tersembunyi. File mungkin rusak.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ---------------------------------------------------------------------------
// Pembersihan
// ---------------------------------------------------------------------------
/** Empat pita raksasa di luar kotak `box` (ruang halaman PDF). */
function outsideBands([x0, y0, x1, y1], margin = 0) {
  const far = 200000;
  const [l, b, r, t] = [x0 - margin, y0 - margin, x1 + margin, y1 + margin];
  return [[-far, -far, l, far], [r, -far, far, far], [-far, -far, far, b], [-far, t, far, far]].map(rectMark);
}

/** Ratakan formulir: nilai yang terlihat menjadi isi halaman biasa, kolom dan data di baliknya hilang. */
function flattenFields(pdfDoc) {
  const nodes = new Set();
  const collect = (ref, depth) => {
    const id = refNum(ref);
    if (depth > 40 || (id && nodes.has(id))) return;
    if (id) nodes.add(id);
    for (const kid of arrayItems(readDict(ref)?.get('Kids'))) collect(kid, depth + 1);
  };
  arrayItems(readDict(getCatalog(pdfDoc).get('AcroForm'))?.get('Fields')).forEach((ref) => collect(ref, 0));
  core.forEachPageObject(pdfDoc, (page) => {
    // Kolom yang disembunyikan tidak boleh mendadak tampak setelah diratakan.
    dropAnnots(pdfDoc, page, (annot) => nameOf(annot.get('Subtype')) === 'Widget' && annot.get('F').isNumber() && Boolean(annot.get('F').asNumber() & HIDDEN_OR_NOVIEW));
    forEachAnnot(page, (annot, ref) => {
      if (nameOf(annot.get('Subtype')) === 'Widget' && refNum(ref)) nodes.add(refNum(ref));
    });
  });
  pdfDoc.bake(false, true);
  getCatalog(pdfDoc).delete('AcroForm');
  for (const n of nodes) pdfDoc.deleteObject(n);
}

function removeAttachments(pdfDoc, warnings) {
  const root = getCatalog(pdfDoc);
  const streams = new Set();
  const media = [];
  core.forEachPageObject(pdfDoc, (page, index) => {
    const isMedia = (annot) => MEDIA_ANNOTS.has(nameOf(annot.get('Subtype')));
    forEachAnnot(page, (annot) => {
      if (isMedia(annot) && nameOf(annot.get('Subtype')) !== 'FileAttachment') media.push(index);
    });
    dropAnnots(pdfDoc, page, isMedia);
  });
  forEachDict(pdfDoc, (dict) => {
    readDict(dict.get('EF'))?.forEach((file) => {
      if (refNum(file)) streams.add(refNum(file));
    });
    for (const key of ['EF', 'RF']) if (!dict.get(key).isNull()) dict.delete(key);
    if (!dict.get('AF').isNull()) dict.delete('AF');
  });
  forEachObject(pdfDoc, (obj, n, ref) => {
    if (ref.isStream() && nameOf(obj.get('Type')) === 'EmbeddedFile') streams.add(n);
  });
  readDict(root.get('Names'))?.delete('EmbeddedFiles');
  root.delete('Collection');
  if (nameOf(root.get('PageMode')) === 'UseAttachments') root.delete('PageMode');
  for (const n of streams) pdfDoc.deleteObject(n);
  if (media.length) warnings.push(`Video, suara, atau model 3D di halaman ${compactPages([...new Set(media)])} ikut dihapus.`);
}

function removeImageNotes(pdfDoc) {
  forEachCodedImage(pdfDoc, (ref, dict, clean, kind) => clean?.removed.size && writeCodedImage(pdfDoc, ref, dict, clean.data, kind));
}

function writeCodedImage(pdfDoc, ref, dict, data, kind) {
  ref.writeRawStream(data);
  if (!readArray(dict.get('Filter'))) return;
  dict.put('Filter', pdfDoc.newName(kind));
  dict.delete('DecodeParms');
}

/** Hapus huruf tersembunyi dan isi di luar halaman. Mengembalikan halaman yang berubah → kotak huruf yang tertutup komentar. */
async function cleanPages(env, wanted, warnings, onPage) {
  const { mupdf, pdfDoc } = env;
  const changed = new Map();
  const covered = [];
  const stuck = [];
  const layers = readLayers(pdfDoc);
  const total = pdfDoc.countPages();
  for (let index = 0; index < total; index++) {
    const pageObj = pdfDoc.findPage(index).resolve();
    const page = pdfDoc.loadPage(index);
    let scan = null;
    let strays = [];
    let beyond = [];
    let box = null;
    try {
      scan = scanPage(env, page, pageObj, layers);
      markCoveredGlyphs(mupdf, page, pageObj, scan);
      strays = outsideAnnots(page, pageObj, scan.bounds);
      if (wanted.has('offPage')) beyond = picturesBeyond(mupdf, page, scan);
      const toUser = mupdf.Matrix.invert(page.getTransform());
      const [x0, y0, x1, y1] = scan.bounds;
      box = boundsOf([[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => transform(toUser, p)));
    } finally {
      destroyQuietly(page);
    }
    if (wanted.has('hiddenText') && scan.hollow.length) {
      const strip = { hits: (first, last, hollow) => hollow, cut: [], empty: ['ActualText', 'E'] };
      rewritePage(env, pageObj, (bytes, resources) => hideCodes(env, bytes, resources, { ...newWalk(layers), strip }, pageObj));
      changed.set(index, []);
    }
    const groups = groupFindings(scan);
    const chosen = Object.keys(groups).filter((id) => wanted.has(id)).flatMap((id) => groups[id]).sort((a, b) => a.index - b.index);
    if (chosen.length) {
      if (dropGlyphs(env, index, scan, chosen, layers)) stuck.push(index);
      const under = chosen.filter((g) => g.covered).map((g) => g.box);
      if (under.length) covered.push(index);
      changed.set(index, under);
    }
    if (wanted.has('offPage')) {
      env.wholeOnly = true;
      env.strip = { cut: [], empty: TAG_TEXT };
      const whole = (scan.outsideShapes > 0 || beyond.some((im) => im.outside)) && eraseOnPage(env, pageObj, outsideBands(box));
      env.wholeOnly = false;
      env.strip = null;
      const partial = beyond.some((im) => !im.outside) && eraseOnPage(env, pageObj, outsideBands(box, IMAGE_MARGIN));
      if (strays.length) dropAnnots(pdfDoc, pageObj, (annot, ref) => strays.includes(refNum(ref)));
      if ((whole || partial) && !changed.has(index)) changed.set(index, []);
    }
    onPage?.(index, total);
    if (index % 8 === 7) await nextTick();
  }
  if (stuck.length) warnings.push(`Sebagian teks tersembunyi di halaman ${compactPages(stuck)} bertumpuk dengan teks yang terlihat dan tidak bisa dihapus terpisah. Pakai Sensor Permanen untuk area itu.`);
  if (covered.length) warnings.push(`Teks yang tertutup kotak komentar di halaman ${compactPages(covered)} ikut dihapus.`);
  return changed;
}

/** Halaman yang gambarnya berbeda di dua dokumen. `pages` = nomor halaman → kotak yang dilewati. Anotasi tidak dibandingkan. */
function changedPictures(mupdf, before, after, pages, withWidgets) {
  const differ = [];
  for (const [index, skipped] of [...pages].sort((a, b) => a[0] - b[0])) {
    const shots = [before, after].map((doc, i) => {
      const page = doc.loadPage(index);
      try {
        const bounds = page.getBounds();
        const scale = clamp(Math.sqrt(1.5e6 / Math.max(1, (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]))), 0.1, 1.5);
        const matrix = mupdf.Matrix.scale(scale, scale);
        return drawPage(mupdf, bounds, scale, (device) => {
          page.runPageContents(device, matrix);
          if (withWidgets && i === 0) page.runPageWidgets(device, matrix);
          for (const [x0, y0, x1, y1] of skipped) {
            const cover = new mupdf.Path();
            cover.rect(x0, y0, x1, y1);
            device.fillPath(cover, false, matrix, mupdf.ColorSpace.DeviceGray, [1], 1);
            destroyQuietly(cover);
          }
        });
      } finally {
        destroyQuietly(page);
      }
    });
    const [a, b] = shots.map((p) => p.getPixels());
    let far = a.length === b.length ? 0 : Infinity;
    for (let i = 0; i < a.length && far !== Infinity; i++) if (Math.abs(a[i] - b[i]) > 40) far++;
    if (far > a.length * 2e-5 + 12) differ.push(index);
    destroyQuietly(...shots);
  }
  return differ;
}

/**
 * Hapus data tersembunyi secara permanen. Tidak pernah disimpan inkremental.
 * @param {object} payload
 *   filePath, password, outputPath,
 *   categories: 'all' | 'hidden' (semua yang tidak terlihat di halaman) | daftar id dari inspectHiddenData()
 */
async function sanitizePdf(payload = {}, onProgress = null) {
  const { filePath, password = '', outputPath = null } = payload;
  let pdfDoc = null;
  let original = null;
  try {
    const wanted = pickCategories(payload.categories, 'all').add('revisions'); // penulisan ulang selalu membuang revisi lama
    const mupdf = await getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password);
    const warnings = sourceWarnings(pdfDoc);
    const root = getCatalog(pdfDoc);
    const pageCount = pdfDoc.countPages();
    const steps = pageCount * 3 + 2;
    const progress = (done, message) => onProgress?.({ current: Math.min(done, steps - 1), total: steps, stage: 'sanitize', message });

    const before = await findHiddenData(mupdf, pdfDoc, fs.readFileSync(filePath), new Set(CATEGORY_IDS), warnings, (i) => progress(i + 1, `Memeriksa halaman ${i + 1} dari ${pageCount}…`));
    const has = (id) => wanted.has(id) && before.map.get(id).count > 0;
    const env = newEraseEnv(mupdf, pdfDoc, 'covered');
    detachTagLists(pdfDoc);
    const changed = new Map(); // halaman yang tampilannya harus dibandingkan → kotak yang dilewati
    const touch = (index, boxes = []) => changed.set(index, [...(changed.get(index) || []), ...boxes]);

    // Teks dan layer lebih dulu: yang tertutup komentar harus sudah hilang sebelum komentarnya dihapus.
    if (has('hiddenLayers')) {
      removeHiddenLayers(env, readLayers(pdfDoc), warnings);
      for (let i = 0; i < pageCount; i++) touch(i);
    }
    if (has('hiddenText') || has('ocrText') || has('offPage')) {
      (await cleanPages(env, wanted, warnings, (i) => progress(pageCount + i + 1, `Membersihkan halaman ${i + 1} dari ${pageCount}…`))).forEach((boxes, i) => touch(i, boxes));
    }
    if (has('scanEdits')) {
      for (let i = 0; i < pageCount; i++) {
        if (settleScanPatches(env, pdfDoc.findPage(i).resolve())) touch(i);
        await nextTick();
      }
    }
    if (has('ocrText')) warnings.push('Lapisan teks OCR dihapus, jadi dokumen hasil pindaian ini tidak bisa lagi dicari atau disalin teksnya.');
    if (has('comments')) core.forEachPageObject(pdfDoc, (page) => dropAnnots(pdfDoc, page, (annot) => COMMENT_TYPES.has(nameOf(annot.get('Subtype')))));
    if (has('formFields')) {
      core.forEachPageObject(pdfDoc, (page, index) => forEachAnnot(page, (annot) => nameOf(annot.get('Subtype')) === 'Widget' && !changed.has(index) && touch(index)));
      flattenFields(pdfDoc);
    }
    if (has('attachments')) removeAttachments(pdfDoc, warnings);
    if (has('javascript') || has('actions')) pruneActions(pdfDoc, { scripts: wanted.has('javascript'), programs: wanted.has('actions') });
    if (has('thumbnails')) core.forEachPageObject(pdfDoc, (page) => page.delete('Thumb'));
    if (has('pieceInfo')) forEachDict(pdfDoc, (dict) => ['PieceInfo', 'LastModified'].forEach((key) => !dict.get(key).isNull() && dict.delete(key)));
    if (has('other')) {
      Object.keys(OTHER_NAMES).forEach((key) => readDict(root.get('Names'))?.delete(key));
      Object.keys(OTHER_KEYS).forEach((key) => root.delete(key));
      ['UR', 'UR3'].forEach((key) => readDict(root.get('Perms'))?.delete(key));
      forEachObject(pdfDoc, (obj, n, ref) => {
        if (ref.isStream()) Object.keys(OTHER_IMAGE_KEYS).forEach((key) => !obj.get(key).isNull() && obj.delete(key));
      });
    }
    if (has('bookmarks')) core.writeOutline(mupdf, pdfDoc, []);
    if (wanted.has('xmp')) {
      const standard = readXmp(pdfDoc).doc;
      if (standard && xmpValue(standard, 'pdfaid', 'part')) warnings.push('Dokumen ini berstandar PDF/A. Tanpa metadata XMP, hasilnya tidak lagi memenuhi standar itu.');
      forEachDict(pdfDoc, (dict) => {
        if (!dict.get('Metadata').isNull()) dict.delete('Metadata');
      });
    }
    if (wanted.has('metadata')) {
      pdfDoc.getTrailer().delete('Info');
      root.delete('Info');
      removeImageNotes(pdfDoc);
    }
    deleteRetired(pdfDoc, env.retired);
    // Terakhir, karena isi yang baru dibuang di atas bisa meninggalkan daftar yang tidak lagi terpakai.
    if (wanted.has('other')) for (const { dict, name } of unusedDrawings(pdfDoc)) dict.delete(name);
    if (env.lostImages) warnings.push(`${plural(env.lostImages, 'gambar')} rusak dan dihapus utuh karena bagian di luar halamannya tidak bisa dipotong.`);

    progress(pageCount * 2 + 1, 'Memeriksa hasil…');
    await nextTick();
    const { bytes, warnings: saveWarnings } = serializeSafely(mupdf, pdfDoc, password, { garbage: 4, allowIncremental: false });
    destroyQuietly(pdfDoc);
    pdfDoc = null;

    let after = null;
    let check = null;
    try {
      check = openBytes(mupdf, bytes, password);
      if (check.countPages() !== pageCount) throw new SecurityError('VERIFY_FAILED', 'Jumlah halaman berubah setelah dibersihkan. File tidak disimpan.');
      after = await findHiddenData(mupdf, check, bytes, wanted, [], (i) => progress(pageCount * 2 + i + 1, `Memastikan halaman ${i + 1} dari ${pageCount} bersih…`));
      original = openSource(mupdf, filePath, password);
      const differ = changedPictures(mupdf, original, check, changed, has('formFields'));
      if (differ.length) warnings.push(`Tampilan halaman ${compactPages(differ)} sedikit berubah setelah dibersihkan. Periksa halaman itu.`);
    } finally {
      destroyQuietly(check);
    }

    const remaining = Object.fromEntries(Object.entries(after.counts([...wanted])).filter(([, count]) => count > 0));
    const left = Object.keys(remaining);
    if (left.length) warnings.unshift(`Belum sepenuhnya bersih. Masih tersisa: ${left.map((id) => `${categoryLabel(id)} (${remaining[id]})`).join(', ')}.`);
    if (remaining.scanEdits) warnings.push('Tulisan lama yang tersisa itu menyatu dengan gambar atau garis lain. Tandai areanya di Sensor Permanen untuk menghapusnya.');
    const kept = Object.fromEntries(Object.entries(before.counts()).filter(([id, count]) => count > 0 && !wanted.has(id)));
    if (Object.keys(kept).length) warnings.push(`Tidak ikut dibersihkan: ${Object.keys(kept).map((id) => `${categoryLabel(id)} (${kept[id]})`).join(', ')}.`);
    for (const id of wanted) before.map.get(id).notes.forEach((note) => id === 'metadata' && warnings.push(note));

    const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, '_sanitized', '.pdf'));
    withCode('WRITE_FAILED', () => core.writeFileAtomically(finalPath, bytes));
    onProgress?.({ current: steps, total: steps, stage: 'done', message: 'Selesai' });
    return finish({
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: bytes.length,
      removed: Object.fromEntries(Object.entries(before.counts([...wanted])).map(([id, count]) => [id, count - (remaining[id] || 0)]).filter(([, count]) => count > 0)),
      remaining,
      kept,
      verified: left.length === 0,
    }, [...warnings, ...saveWarnings]);
  } catch (err) {
    return fail(err, 'Gagal membersihkan data tersembunyi. File mungkin rusak.');
  } finally {
    destroyQuietly(pdfDoc, original);
  }
}

// ============================================================================
// 11. MENCARI TEKS UNTUK DISENSOR
//
// Satu kemunculan yang terlewat sama dengan bocor, jadi teks halaman dibaca dari beberapa sudut: menurut urutan isi
// file, menurut letak di layar, melewati pergantian baris, huruf berjarak, dan teks pengganti (ActualText).
// ============================================================================
const MASK = '█████';
const STOP = '\u0001'; // pemisah yang tidak cocok dengan spasi maupun huruf
const NO_LAYERS = { groups: new Map(), hidden: [], isHidden: () => false };

const FOLDED = new Map(
  [
    ['\u2010\u2011\u2012\u2013\u2014\u2015\u2212\ufe58\ufe63\uff0d', '-'],
    ['\u2018\u2019\u201a\u201b\u2032\u02bc', "'"],
    ['\u201c\u201d\u201e\u201f\u2033', '"'],
    ['\u00ad\u200b\u200c\u200d\u200e\u200f\u2060\ufeff', ''],
  ].flatMap(([from, to]) => [...from].map((ch) => [ch, to]))
);

function foldChar(ch) {
  if (ch < '\u0080') return ch;
  const known = FOLDED.get(ch);
  if (known !== undefined) return known;
  const plain = ch.normalize('NFKC');
  return /^\s$/.test(plain) ? ' ' : plain;
}

/**
 * Samakan karakter yang tampak sama: spasi khusus, tanda hubung, kutip, ligatur, huruf lebar penuh, aksen terurai.
 * `starts`/`ends` = letak tiap karakter hasil di teks asal.
 */
function foldText(source) {
  let text = '';
  const starts = [];
  const ends = [];
  for (let at = 0; at < source.length; ) {
    const ch = String.fromCodePoint(source.codePointAt(at));
    const next = at + ch.length;
    const joined = text && ch >= '\u0300' && /^\p{M}$/u.test(ch) ? (text[text.length - 1] + ch).normalize('NFC') : '';
    if (joined.length === 1) {
      text = text.slice(0, -1) + joined;
      ends[ends.length - 1] = next;
    } else {
      const folded = foldChar(ch);
      text += folded;
      for (let i = 0; i < folded.length; i++) {
        starts.push(at);
        ends.push(next);
      }
    }
    at = next;
  }
  return { text, starts, ends };
}

// ---------------------------------------------------------------------------
// Pola
// ---------------------------------------------------------------------------
const escapeRegex = (text) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, (ch) => (ch === '-' ? '\\x2d' : `\\${ch}`));
const WORD_START = '(?<![\\p{L}\\p{N}_])';
const WORD_END = '(?![\\p{L}\\p{N}_])';

/** Kata yang diketik pengguna. Boleh terpotong di akhir baris; nomor panjang cocok walau pemisahnya berbeda. */
function literalSource(text) {
  const clean = foldText(text).text.trim();
  if (/^[\d\s./-]+$/.test(clean) && clean.replace(/\D/g, '').length >= 9) return [...clean.replace(/\D/g, '')].join('(?:[ ./\\x2d]|-?\\n)?');
  const words = clean.split(/\s+/).filter(Boolean);
  const size = words.join('').length;
  // Kata pendek hanya disambung lewat baris bila ada tanda hubungnya; tanpa itu terlalu banyak salah tebak.
  const inner = size >= 6 ? '(?:-?\\n)?' : '(?:-\\n)?';
  return words.map((word) => [...word].map(escapeRegex).join(inner)).join(size >= 8 ? '\\s*' : '\\s+');
}

const digitsOf = (text) => text.replace(/\D/g, '');

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

/** Nomor kartu kredit/debit: awalan penerbit, panjang, dan angka pemeriksanya cocok. */
function isCard(digits) {
  const size = digits.length;
  const known =
    (/^4/.test(digits) && [13, 16, 19].includes(size)) ||
    (/^(5[1-5]|2[2-7])/.test(digits) && size === 16) ||
    (/^3[47]/.test(digits) && size === 15) ||
    (/^3[0689]/.test(digits) && size === 14) ||
    (/^(35|6)/.test(digits) && size >= 16);
  return known && luhn(digits);
}

const isDay = (d) => d >= 1 && d <= 31;
const isMonth = (m) => m >= 1 && m <= 12;
const isYear = (y) => (y.length === 4 ? y >= 1900 && y <= 2100 : y.length === 2);
/** Susunan NIK/No. KK: kode provinsi, lalu tanggal pada angka ke-7 (hari +40 untuk perempuan). */
const fitsNik = (digits) => /^(1[1-9]|21|3[1-6]|5[1-3]|6[1-5]|7[1-6]|8[12]|9[1-7])/.test(digits) && (isDay(digits.slice(6, 8)) || isDay(digits.slice(6, 8) - 40)) && isMonth(digits.slice(8, 10));
/** Nomor telepon dalam negeri dengan jumlah angka (termasuk 0 di depan) antara `min` dan `max`. */
const isPhone = (min, max) => (text) => {
  const size = digitsOf(text).replace(/^620?/, '0').length;
  return size >= min && size <= max;
};

/**
 * pick() untuk nomor berkelompok: awalan terpanjang yang memenuhi `fits` dan berhenti di batas kelompok. Dua nomor yang
 * bersebelahan ("0812345678 0813456789") terbaca sebagai satu; tanpa dipotong, keduanya ditolak dan terlewat.
 */
const leading = (fits) => (m) => {
  const text = m[0];
  for (let end = text.length; end > 0; end--) {
    if (/\d/.test(text[end - 1]) && !/\d/.test(text[end] || '') && fits(text.slice(0, end))) return [m.index, m.index + end];
  }
  return null;
};

/**
 * pick() untuk nomor rekening di awal (atau, bila `last`, di akhir) deretan angka `group`. Nilai uang, tanggal, dan nomor
 * lain di sebelahnya ("1234567890 1.250.000") tidak ikut.
 */
const account = (group, last = false) => (m) => {
  if (group > 1 && /\b(rp|idr|usd)\b/i.test(m[1])) return null;
  const [start] = m.indices[group];
  const words = [...m[group].matchAll(/\S+/g)].map((w) => ({ from: start + w.index, to: start + w.index + w[0].length, size: digitsOf(w[0]).length, text: w[0] }));
  if (last) words.reverse();
  let size = 0;
  let found = null;
  for (const word of words) {
    size += word.size;
    if (size > 18 || /^(\d{1,3}(\.\d{3})+|\d{1,2}([-.])\d{1,2}\3\d{4})$/.test(word.text)) break;
    if (size < 9) continue;
    found = last ? [word.from, words[0].to] : [words[0].from, word.to];
    if (word === words[0]) break; // sudah lengkap tanpa kelompok berikutnya
  }
  return found;
};

const APART = '(?<!\\d|\\d[.,])'; // bukan lanjutan bilangan lain, misalnya "1.250" atau "0,25"
const GAP = '(?: ?[.\\x2d] ?| )';
const MONTHS = 'Jan(?:uari|uary)?|Feb(?:ruari|ruary)?|Mar(?:et|ch)?|Apr(?:il)?|Mei|May|Jun[ie]?|Jul[iy]?|Agu(?:stus)?|Agt|Ags|Aug(?:ust)?|Sep(?:t|tember)?|Okt(?:ober)?|Oct(?:ober)?|No[pv](?:ember)?|Des(?:ember)?|Dec(?:ember)?';
const BANKS = 'BCA|BRI|BNI|BSI|BTN|BTPN|BJB|Mandiri|CIMB(?:\\s+Niaga)?|Danamon|Permata|Maybank|Panin|OCBC(?:\\s+NISP)?|Mega|Bukopin|Muamalat|Sinarmas|Jago|SeaBank|Bank\\s+(?:DKI|Jateng|Jatim|Kalteng|Kalsel|Kalbar|Kaltimtara|Sumut|Riau\\s*Kepri|Nagari|Papua|Aceh)';
const ACCOUNT = '(\\d[\\d .\\x2d]{7,44}\\d)(?!\\d)';
const ACCOUNT_WORDS = `(?<!\\p{L})(?:rek(?:ening)?|acc(?:ount)?|acct|a/c|virtual\\s+account|va|${BANKS})(?!\\p{L})`;
const PHONE_WORDS = '(?<!\\p{L})(?:telp|tlp|telepon|telephone|phone|mobile|fax|faks|hp|handphone|ponsel|wa|whatsapp|cp)\\.?(?:\\s*(?:no|nomor)\\.?)?\\s*[:/]?\\s*';
/** Pemisah antara dua nomor yang disebut berurutan: "1234567890 / 0987654321". */
const NEXT = '(?:\\s*[,/&]\\s*|\\s+(?:dan|atau)\\s+| )';

/**
 * Jenis data yang bisa dicari tanpa mengetik pola. Tiap aturan: { re, pick? }. pick(m) mengembalikan rentang
 * [awal, akhir] yang disensor, atau null bila temuan itu bukan data yang dimaksud.
 */
const PRESETS = {
  nik: {
    label: 'NIK / No. KK',
    rules: [
      { re: '(?<!\\d)[1-9]\\d{15}(?!\\d)' },
      {
        re: `${APART}[1-9]\\d{3}([ .\\x2d])\\d{4}\\1\\d{4}\\1\\d{4}(?!\\d)`,
        // Yang susunannya cocok langsung diambil, walau lolos hitungan nomor kartu: satu dari sepuluh NIK Kalimantan dan
        // Jawa Timur begitu. Selebihnya bisa nomor kartu, deretan tahun, atau potongan deretan yang lebih panjang.
        pick: (m) => {
          const digits = digitsOf(m[0]);
          const end = m.index + m[0].length;
          const sliced = /\d{4}[ .-]$/.test(m.input.slice(Math.max(0, m.index - 5), m.index)) || /^[ .-]\d{4}/.test(m.input.slice(end, end + 5));
          const doubtful = sliced || isCard(digits) || m[0].split(/\D/).every((g) => g >= 1900 && g <= 2100);
          return doubtful && !fitsNik(digits) ? null : [m.index, end];
        },
      },
      { re: `${APART}[1-9]\\d(?:\\d{4}|([ .\\x2d])\\d{2}\\1\\d{2})([ .\\x2d])\\d{6}\\2\\d{4}(?!\\d)` },
      // Pengelompokan lain, termasuk KTP lama ("62.7105.120390.0001").
      { re: `${APART}\\d{2}(?:[ .\\x2d]?\\d{2}){5}[ .\\x2d]?\\d{4}(?!\\d)`, pick: (m) => (fitsNik(digitsOf(m[0])) ? [m.index, m.index + m[0].length] : null) },
    ],
  },
  npwp: {
    label: 'NPWP',
    rules: [
      { re: `(?<!\\d)\\d{2}[. ]\\d{3}[. ]\\d{3}[. ]\\d${GAP}\\d{3}[. ]\\d{3}(?!\\d)` },
      { re: '(?<!\\d)(?:\\d{15}|0\\d{15}|0\\d{3}(?:[ .\\x2d]\\d{4}){3})(?!\\d)' },
      { re: 'N\\.?P\\.?W\\.?P\\.?[^\\d\\n]{0,20}\\n?(\\d{16}|\\d{4}(?:[ .\\x2d]\\d{4}){3})(?!\\d)', pick: (m) => m.indices[1] },
    ],
  },
  email: {
    label: 'Alamat email',
    rules: [{ re: '[\\p{L}\\p{N}._%+\\x2d]+@[\\p{L}\\p{N}\\x2d]+(?:\\.[\\p{L}\\p{N}\\x2d]+)*\\.\\p{L}{2,}' }],
  },
  telepon: {
    label: 'Nomor telepon',
    rules: [
      {
        re: `${APART}(?:\\+?62|\\(\\+?62\\)|0)${GAP}?(?:\\(0\\) ?)?\\(?8[1-9]\\d{0,2}\\)?(?:(?:${GAP}?\\d{3,5}){2,3}|(?:${GAP}\\d{2}){4,5})(?!\\d)`,
        pick: leading(isPhone(10, 13)),
      },
      {
        re: `${APART}(?:\\(0[2-79]\\d{1,2}\\)|\\(?\\+62\\)?[ .\\x2d]?\\(?[2-79]\\d{1,2}\\)?|0[2-79]\\d{1,2})[ ./\\x2d]{0,3}\\d{3,4}${GAP}?\\d{2,5}(?!\\d)`,
        pick: leading(isPhone(9, 12)),
      },
      // Nomor kedua dan seterusnya tanpa kode wilayah: "(0536) 3221234, 3221235".
      { re: `(?<=(?:\\(0\\d{2,3}\\)|(?<!\\d)0\\d{2,3}|${PHONE_WORDS})[ ./\\x2d]{0,3}(?:\\d{3,4}${GAP}?\\d{3,4}(?:\\s*[,/&]\\s*|\\s+(?:dan|atau)\\s+)){1,3})\\d{3,4}${GAP}?\\d{3,4}(?!\\d|[.,]\\d)` },
      {
        re: `${APART}\\+(?!62)\\d{1,3}[ .\\x2d]?(?:\\(\\d{1,4}\\)[ .\\x2d]?)?\\d{2,5}(?:[ .\\x2d]?\\d{2,5}){1,4}(?!\\d)`,
        pick: leading((text) => digitsOf(text).length >= 8 && digitsOf(text).length <= 15),
      },
      {
        re: `${PHONE_WORDS}(\\(?\\d{2,4}\\)?[ .\\x2d]?\\d{3,4}(?:[ .\\x2d]?\\d{2,4})?)(?!\\d)`,
        pick: (m) => (digitsOf(m[1]).length >= 6 && digitsOf(m[1]).length <= 13 ? m.indices[1] : null),
      },
    ],
  },
  'kartu-kredit': {
    label: 'Nomor kartu',
    rules: [
      {
        re: `${APART}(?:\\d{4}([ .\\x2d])\\d{4}\\1\\d{4}\\1\\d{1,7}|\\d{4}[ \\x2d]\\d{6}[ \\x2d]\\d{4,5}|\\d{13,19})(?!\\d)`,
        pick: (m) => (isCard(digitsOf(m[0])) ? [m.index, m.index + m[0].length] : null),
      },
    ],
  },
  rekening: {
    label: 'Nomor rekening',
    // Di tabel, kata penandanya hanya ada di judul kolom.
    column: { heading: /^(?:(?:no|nomor)\b\.?\s*)?(?:rek(?:ening)?|acc(?:ount)?|acct|a\/c|virtual\s+account|va)\b\D{0,14}$/i, re: `^\\D{0,3}${ACCOUNT}\\D{0,3}$`, pick: account(1) },
    rules: [
      { re: `${ACCOUNT_WORDS}([^\\d\\n]{0,40}\\n?[^\\d\\n]{0,10})${ACCOUNT}`, pick: account(2) },
      { re: `(?<=${ACCOUNT_WORDS}[^\\d\\n]{0,50}(?:\\d{9,18}${NEXT}){1,3})\\d{9,18}(?!\\d|[.,\\x2d]\\d)` },
      { re: `${APART}${ACCOUNT}\\s*\\(?(?:bank\\s+)?(?:${BANKS})(?!\\p{L})`, pick: account(1, true) },
      { re: `${APART}(?:\\d{3}\\x2d\\d{2}\\x2d\\d{7}\\x2d\\d|\\d{4}\\x2d\\d{2}\\x2d\\d{6}\\x2d\\d{2}\\x2d\\d|\\d{3}\\x2d\\d{6}\\x2d\\d)(?!\\d)` },
    ],
  },
  tanggal: {
    label: 'Tanggal',
    rules: [
      {
        // Yang diikuti pemisah dan angka lagi adalah nomor dokumen ("16-12-2026-001"), kecuali bila itu tanggal kedua.
        re: '(?<!\\d)(\\d{1,2})( ?[./\\x2d] ?| )(\\d{1,2})\\2(\\d{4}|\\d{2})(?!\\d)(?!\\2\\d(?!\\d?\\2\\d{1,2}\\2\\d{2}))',
        pick: (m) => {
          const [whole, a, sep, b, year] = m;
          if (!isYear(year) || (year.length === 2 && !'/-'.includes(sep)) || (sep === ' ' && (a.length < 2 || b.length < 2))) return null;
          const head = m.input.slice(Math.max(0, m.index - 12), m.index);
          if (sep !== ' ' && head.endsWith(sep) && /\d$/.test(head.slice(0, -sep.length)) && !/\d{1,2}\D{1,3}\d{1,2}\D{1,3}\d{2,4}\D{1,3}$/.test(head)) return null;
          return (isDay(a) && isMonth(b)) || (isMonth(a) && isDay(b)) ? [m.index, m.index + whole.length] : null;
        },
      },
      {
        re: '(?<![\\d./\\x2d])(\\d{4})([./\\x2d])(\\d{1,2})\\2(\\d{1,2})(?!\\d|[./\\x2d]\\d)',
        pick: (m) => (isYear(m[1]) && isMonth(m[3]) && isDay(m[4]) ? [m.index, m.index + m[0].length] : null),
      },
      {
        re: `(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*(?:\\x2d|s/d|s\\.d\\.?|sampai|hingga)\\s*\\d{1,2})?[\\s/\\x2d]+(?:${MONTHS})\\.?,?[\\s/\\x2d]+(?:\\d{4}|\\d{2})(?!\\d)`,
        pick: (m) => (isDay(m[1]) ? [m.index, m.index + m[0].length] : null),
      },
      {
        re: `(?<!\\p{L})(?:${MONTHS})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+\\d{4}(?!\\d)`,
        pick: (m) => (isDay(m[1]) ? [m.index, m.index + m[0].length] : null),
      },
    ],
  },
};
const PRESET_NAMES = { phone: 'telepon', hp: 'telepon', card: 'kartu-kredit', kartu: 'kartu-kredit', date: 'tanggal', account: 'rekening' };

/** Pola pengguna yang bisa menelan seluruh baris ("Nama: .*") tidak boleh dijalankan melewati pergantian baris. */
const isGreedyPattern = (source) => {
  const bare = source.replace(/\\[\s\S]/g, (m) => (/[DWS]/.test(m[1]) ? '.' : 'x')).replace(/\[\^/g, '.[').replace(/\[[^\]]*\]/g, 'x');
  return bare.includes('.');
};

const asList = (value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : String(value).split(/\r?\n/));

/** Mesin pencari untuk satu permintaan; dipakai sama persis saat mencari, menghapus, dan membuktikan hasilnya. */
const GRAM = 6;
/** Teks tanpa spasi dan pemisah yang boleh diselipkan pola (lihat literalSource), huruf kecil bila besar-kecilnya diabaikan. */
const squeeze = (text, anyCase) => (anyCase ? text.toLowerCase().replace(/\u017f/g, 's') : text).replace(/[\s./-]/g, '');
const gramHash = (text, at) => {
  let hash = 2166136261;
  for (let i = at; i < at + GRAM; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0) & 0xffffff;
};
/** Tanda potongan GRAM huruf yang ada di `flat`. Bisa keliru menyatakan ada, tidak pernah keliru menyatakan tidak ada. */
function gramsOf(flat) {
  const bits = new Uint8Array(1 << 21);
  for (let at = 0; at + GRAM <= flat.length; at++) {
    const hash = gramHash(flat, at);
    bits[hash >> 3] |= 1 << (hash & 7);
  }
  return bits;
}
const keyFits = (bits, key) => [0, (key.length - GRAM) >> 1, key.length - GRAM].every((at) => {
  const hash = gramHash(key, at);
  return bits[hash >> 3] & (1 << (hash & 7));
});

class Matcher {
  constructor({ patterns, presets, useRegex = false, caseSensitive = false, wholeWord = false } = {}) {
    const flags = caseSensitive ? 'gmu' : 'gimu';
    this.rules = [];
    this.columns = [];
    this.wholeWord = wholeWord;
    this.anyCase = !caseSensitive;
    for (const raw of new Set(asList(patterns).map((p) => String(p).trim()).filter(Boolean))) {
      const literal = !useRegex || !/[\\^$.*+?()[\]{}|]/.test(raw);
      let source = literal ? literalSource(raw) : [...raw.normalize('NFC')].map((ch) => (ch < '\u0080' ? ch : escapeRegex(foldChar(ch)))).join('');
      if (!source) continue;
      if (wholeWord) source = `${WORD_START}(?:${source})${WORD_END}`;
      let re = null;
      try {
        re = new RegExp(source, flags);
      } catch {
        try {
          // Pola lama seperti "[\w\-]" sah tanpa mode Unicode. Batas kata tetap memakai bentuk yang dipahami mode itu.
          re = new RegExp(wholeWord ? `(?<![\\wÀ-ɏ])(?:${literal ? source : raw})(?![\\wÀ-ɏ])` : source, flags.replace('u', ''));
        } catch {
          throw new SecurityError('INVALID_PATTERN', `Pola "${clip(raw, 40)}" bukan regex yang sah. Periksa tanda kurung dan garis miringnya.`);
        }
      }
      const least = literal ? foldText(raw).text.replace(/[\s./-]/g, '').length : 0; // teks yang lebih pendek pasti tidak memuatnya
      // Huruf pola tanpa spasi dan pemisah: semua potongannya pasti ada di teks yang memuat pola itu.
      const key = literal ? squeeze(foldText(raw).text, !caseSensitive) : '';
      this.rules.push({ label: raw, literal, least, re, joined: !literal && !isGreedyPattern(raw), key: key.length >= GRAM && /^[\x21-\x7e]+$/.test(key) ? key : null });
    }
    for (const raw of new Set(asList(presets).map((p) => String(p).trim().toLowerCase()).filter(Boolean))) {
      const id = PRESETS[raw] ? raw : PRESET_NAMES[raw];
      if (!id) throw new SecurityError('INVALID_PRESET', `Jenis data "${raw}" tidak dikenali. Pilihan: ${Object.keys(PRESETS).join(', ')}.`);
      const { label, rules, column } = PRESETS[id];
      for (const { re, pick } of rules) this.rules.push({ label, preset: id, re: new RegExp(re, 'dgimu'), pick, joined: true });
      if (column) this.columns.push({ label, preset: id, heading: column.heading, re: new RegExp(column.re, 'dgimu'), pick: column.pick });
    }
  }

  get empty() {
    return this.rules.length === 0;
  }

  /** Rentang temuan satu aturan di `text` (sudah disamakan bentuknya). */
  *ranges(rule, text) {
    const { re } = rule;
    if (rule.least > text.length) return;
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!m[0]) {
        skipEmptyMatch(re, text);
        continue;
      }
      let [from, to] = (rule.pick ? rule.pick(m) : [m.index, m.index + m[0].length]) || [0, 0];
      // Bila temuan ditolak atau dipendekkan, data berikutnya bisa mulai di tengah teks yang sudah dilewati.
      if (rule.pick) re.lastIndex = Math.max(to, m.index + 1);
      if (to <= from) continue;
      while (from < to && /\s/.test(text[from])) from++;
      while (to > from && /\s/.test(text[to - 1])) to--;
      if (to > from) yield [from, to];
    }
  }

  /** Temuan di teks biasa (metadata, bookmark, komentar …); from/to = letak di teks asal. */
  find(source) {
    if (!source || this.empty) return [];
    const { text, starts, ends } = foldText(source);
    const hits = [];
    // Banyak pola di teks yang panjang (mis. semua baris halaman di lampiran besar): pola yang pasti tidak ada dilewati.
    const seen = this.rules.length * text.length > 5e6 ? gramsOf(squeeze(text, this.anyCase)) : null;
    for (const rule of this.rules) {
      if (seen && rule.key && !keyFits(seen, rule.key)) continue;
      for (const [from, to] of this.ranges(rule, text)) hits.push({ from: starts[from], to: ends[to - 1], label: rule.label });
    }
    hits.sort((a, b) => a.from - b.from || b.to - a.to);
    const merged = [];
    for (const hit of hits) {
      const last = merged[merged.length - 1];
      if (last && hit.from < last.to) last.to = Math.max(last.to, hit.to);
      else merged.push({ ...hit });
    }
    return merged
      .map((h) => ({ ...h, text: source.slice(h.from, h.to), before: source.slice(Math.max(0, h.from - 40), h.from), after: source.slice(h.to, h.to + 40) }))
      .filter((h) => /[^█\s]/.test(h.text));
  }

  has(source) {
    return this.find(source).length > 0;
  }

  mask(source) {
    let text = source;
    // Bagian yang tersisa bisa kembali cocok setelah tetangganya ditutup.
    for (let round = 0; round < 4; round++) {
      const hits = this.find(text);
      if (!hits.length) return text;
      for (const { from, to } of hits.reverse()) text = text.slice(0, from) + MASK + text.slice(to);
    }
    return MASK;
  }
}

// ---------------------------------------------------------------------------
// Teks halaman
// ---------------------------------------------------------------------------
const LETTER_GAP = 0.03; // jarak (em) antarhuruf yang tidak lagi serapat tulisan biasa
const SPACE_GAP = 0.15; // mulai jarak (em) ini MuPDF menyisipkan spasi
const CELL_GAP = 1; // jarak (em) yang lebih lebar dari spasi biasa: kemungkinan kolom lain
const LINE_GAP = 2.5; // jarak (em) yang memutus baris di tampilan
/**
 * Pasangan yang lazim dirapatkan kerning ("AV", "TA", "Yo", "11", "Y."), paling jauh KERN em, juga di tengah tulisan berjarak.
 * Tanda baca hanya sesudah huruf yang memang dirapatkan: "a, b, c" dengan spasi sempit bukan tulisan berjarak.
 */
const KERN = 0.18;
const KERN_PAIR = /^(?:[AFJKLPRTVWXY][A-Zaceg-jo-y]|[BCDGOQSU][AJTVWXYZ]|[aceghmnops][vwxyTVWY]|[fkrtvwxyz][ac-gostuy]|1[17]|7[0-9]|[FPTVWYrvwy][.,])$/u;

/** Huruf dan baris satu halaman menurut MuPDF, termasuk yang terpotong atau di luar halaman. */
function readPageText(page, options = '') {
  const chars = [];
  const lines = [];
  let block = -1;
  let start = 0;
  let wmode = 0;
  const stext = page.toStructuredText(`preserve-whitespace,clip=no${options}`);
  try {
    // mupdf.js memotong kode huruf di atas U+FFFF; asText() memuatnya utuh dengan urutan yang sama.
    const runes = [...stext.asText()];
    let at = 0;
    stext.walk({
      beginTextBlock: () => void block++,
      beginLine(box, mode) {
        start = chars.length;
        wmode = mode;
      },
      onChar(c, origin, font, size, quad) {
        const code = runes[at++]?.codePointAt(0) || 0;
        chars.push({ c: code > 0xffff && String.fromCharCode(code) === c ? String.fromCodePoint(code) : c, origin, size, quad, wmode, line: lines.length });
      },
      endLine() {
        at++;
        let [from, to] = [start, chars.length];
        while (from < to && !chars[from].c.trim()) from++;
        while (to > from && !chars[to - 1].c.trim()) to--;
        if (to > from) lines.push({ from, to, block });
        else for (let i = start; i < chars.length; i++) chars[i].line = -1;
      },
      endTextBlock: () => void at++,
    });
  } finally {
    destroyQuietly(stext);
  }

  // Arah tulisan; huruf tanpa lebar (sisa ligatur) mengikuti huruf sebelumnya.
  let dir = [1, 0];
  for (const ch of chars) {
    const [ulx, uly, urx, ury] = ch.quad;
    const len = Math.hypot(urx - ulx, ury - uly);
    if (len > 0.01) dir = [(urx - ulx) / len, (ury - uly) / len];
    ch.dir = dir;
    ch.flat = len <= 0.01;
    ch.from = ulx * dir[0] + uly * dir[1];
    ch.to = urx * dir[0] + ury * dir[1];
    ch.base = ch.origin[0] * dir[1] - ch.origin[1] * dir[0]; // makin besar = makin tinggi dari garis dasar baris di bawahnya
  }
  return { chars, lines };
}

/** Teks yang siap dicari. owner[i] = nomor huruf asal karakter ke-i, atau -1 untuk sisipan (baris baru, spasi). */
function makeView(items, chars) {
  let source = '';
  const owners = [];
  for (const item of items) {
    const own = typeof item === 'number';
    const ch = own ? chars[item].c : item;
    for (let k = 0; k < ch.length; k++) owners.push(own ? item : -1);
    source += ch;
  }
  const { text, starts } = foldText(source);
  // Jarak antarkolom ditandai tab: jenis data siap pakai tidak boleh menyambung angka dari dua kolom, pola pengguna boleh.
  return { cells: text, text: text.replace(/\t/g, ' '), owner: starts.map((i) => owners[i]) };
}

/** Isi satu baris untuk makeView(); spasi yang lebih lebar dari biasa menjadi tab. */
function lineItems(chars, { from, to }) {
  const items = [];
  for (let i = from; i < to; i++) {
    if (chars[i].c.trim()) {
      items.push(i);
      continue;
    }
    let next = i;
    while (next < to && !chars[next].c.trim()) next++;
    let prev = i - 1;
    while (prev > from && !chars[prev].c.trim()) prev--;
    items.push(next < to && chars[next].from - chars[prev].to > CELL_GAP * chars[next].size ? '\t' : ' ');
    i = next - 1;
  }
  return items;
}

/** Jarak (em) dari huruf ke-k di `list` ke tepi terluar tiga huruf di depannya. */
function gapBefore(chars, list, k) {
  let edge = -Infinity;
  for (let j = Math.max(0, k - 3); j < k; j++) edge = Math.max(edge, chars[list[j]].to);
  return (chars[list[k]].from - edge) / chars[list[k]].size;
}

/** Baris menurut letaknya di layar, untuk teks yang digambar tidak berurutan atau satu per satu. */
function visualLines(chars) {
  const directions = new Map();
  chars.forEach((ch, i) => {
    if (!ch.c.trim()) return;
    const key = Math.round(Math.atan2(ch.dir[1], ch.dir[0]) * 36);
    if (!directions.has(key)) directions.set(key, []);
    directions.get(key).push(i);
  });
  const rows = [];
  for (const list of directions.values()) {
    list.sort((a, b) => chars[b].base - chars[a].base || a - b);
    let row = null;
    for (const i of list) {
      if (!row || Math.abs(chars[i].base - row.base) > 0.25 * Math.min(chars[i].size, row.size)) rows.push((row = { base: chars[i].base, size: chars[i].size, list: [] }));
      row.list.push(i);
    }
  }
  return rows.map(({ list }) => {
    list.sort((a, b) => chars[a].from - chars[b].from || a - b);
    const items = [];
    list.forEach((i, k) => {
      if (k) {
        const gap = gapBefore(chars, list, k);
        if (gap > LINE_GAP) items.push(STOP);
        else if (gap > CELL_GAP) items.push('\t');
        else if (gap > 0.18) items.push(' ');
      }
      items.push(i);
    });
    return items;
  });
}

/**
 * Baris dengan nomor di kotak-kotak formulir ("3 1 7 4 …") dan judul berjarak ("B U D I") yang dirapatkan kembali, atau
 * null bila tidak ada. Patokannya jarak yang terukur: spasi sisipan MuPDF bisa ada di antara semua huruf, bisa juga tidak.
 * `ends` = ujung yang ikut disambung ke tulisan biasa di sebelahnya, karena huruf pertama atau terakhirnya bisa menempel di
 * sana ("(B U D I"). `seams` lalu diisi pasangan huruf yang tidak mungkin berada dalam satu temuan.
 */
function closeUp(items, chars, ends, seams) {
  const list = items.filter((i) => typeof i === 'number' && !chars[i].flat);
  const gaps = list.map((i, k) => (k ? gapBefore(chars, list, k) : Infinity));
  const kerned = (k) => k > 0 && KERN_PAIR.test(chars[list[k - 1]].c + chars[list[k]].c);
  // Pasangan yang dirapatkan di tengah tulisan berjarak: ada jarak renggang di dekatnya yang paling banyak KERN lebih lebar.
  // Bukan hanya yang terdekat, karena pasangan di sebelahnya bisa ikut dirapatkan ("O K T A V I A") atau batas kata.
  const tucked = (k) => kerned(k) && [-3, -2, -1, 1, 2, 3].some((n) => gaps[k + n] >= SPACE_GAP - 0.02 && gaps[k + n] - gaps[k] < KERN);
  const apart = (k) => k >= list.length || gaps[k] > LETTER_GAP || tucked(k);
  const spaces = new Map(); // huruf → perlu spasi di depannya atau tidak
  for (let from = 0, to = 0; from < list.length; from = Math.max(to, from + 1)) {
    for (to = from; to < list.length && apart(to) && apart(to + 1) && (to === from || gaps[to] <= LINE_GAP); ) to++;
    // Tiga angka yang berjauhan lebih mungkin isi tabel daripada satu nomor; tiga huruf bisa sebuah nama.
    if (to - from < (list.slice(from, to).every((i) => /\p{L}/u.test(chars[i].c)) ? 3 : 4)) continue;
    const inside = Array.from({ length: to - from - 1 }, (_, n) => from + 1 + n);
    const even = inside.filter((k) => !kerned(k));
    const steady = (even.length > 1 ? even : inside).map((k) => gaps[k]).sort((a, b) => a - b);
    const usual = steady[(steady.length - 1) >> 1];
    // Di sebelah huruf yang hanya sedikit renggang, jarak yang jauh lebih lebar selalu batas kata.
    const level = (k) => (k > from && k < to && gaps[k] < SPACE_GAP && !kerned(k) ? gaps[k] : usual);
    for (let k = from + 1; k < to; k++) spaces.set(list[k], gaps[k] > Math.min(usual, level(k - 1), level(k + 1)) * 1.6 + 0.1);
    for (const end of ends) {
      const next = end === 'awal' ? from : to;
      if (gaps[next] < SPACE_GAP || !(gaps[next] <= usual + 0.1)) continue;
      spaces.set(list[next], false);
      seams.push(end === 'awal' ? [list[from - 2], list[from]] : [list[to - 1], list[to + 1]]);
    }
  }
  const out = [];
  let changed = false;
  items.forEach((item, k) => {
    if (typeof item !== 'number' && spaces.has(items[k + 1])) changed ||= !spaces.get(items[k + 1]);
    else if (spaces.get(item)) out.push(' ', item);
    else out.push(item);
  });
  return changed ? out : null;
}

/** Isi sel di bawah judul kolom yang cocok dengan `heading`, misalnya "No. Rekening". */
function cellsBelow(rows, chars, heading) {
  const columns = [];
  const below = [];
  for (const items of rows) {
    let cell = [];
    for (const item of [...items, STOP]) {
      if (item !== STOP && item !== '\t') {
        cell.push(item);
        continue;
      }
      const glyphs = cell.filter((i) => typeof i === 'number').map((i) => chars[i]);
      if (glyphs.length) {
        const box = { dir: glyphs[0].dir, base: glyphs[0].base, from: Math.min(...glyphs.map((g) => g.from)), to: Math.max(...glyphs.map((g) => g.to)) };
        if (heading.test(cell.map((i) => (typeof i === 'number' ? chars[i].c : i)).join('').trim())) columns.push(box);
        else if (columns.some((c) => c.base > box.base && c.from < box.to && c.to > box.from && Math.abs(c.dir[0] * box.dir[0] + c.dir[1] * box.dir[1] - 1) < 0.01)) below.push(cell);
      }
      cell = [];
    }
  }
  return below;
}

/** Baris yang berakhir dengan tanda hubung; yang "lunak" juga tampak di layar walau kodenya tak terlihat. */
const hyphenEnd = (chars, line) => foldChar(chars[line.to - 1].c) === '-' || chars[line.to - 1].c === '\u00ad';

/** Potongan temuan per baris: [{ line, first, last }]. */
function splitByLine(order, chars) {
  const parts = [];
  for (const i of order) {
    const last = parts[parts.length - 1];
    if (last && last.line === chars[i].line) last.last = i;
    else parts.push({ line: chars[i].line, first: i, last: i });
  }
  return parts;
}

/**
 * Apakah temuan yang menyeberang baris memang satu teks yang terpotong, bukan dua isi yang kebetulan bertetangga?
 * Baris hanya terpotong di tengah kata bila sudah penuh, atau sesudah tanda hubung dan tanda baca alamat.
 * `tight` = disambung tanpa spasi.
 */
function isWrapped({ chars, lines }, order, tight) {
  const parts = splitByLine(order, chars);
  if (parts.length < 2 || parts.length > 3) return false;
  const width = (n) => chars[lines[n].to - 1].to - chars[lines[n].from].from;
  return parts.slice(1).every((tail, k) => {
    const head = parts[k];
    const hyphen = hyphenEnd(chars, lines[head.line]);
    const end = lines[head.line].to - 1;
    if (tail.line !== head.line + 1 || (head.last !== end && !(hyphen && head.last === end - 1)) || tail.first !== lines[tail.line].from) return false;
    const headWhole = head.first === lines[head.line].from;
    const tailWhole = tail.last === lines[tail.line].to - 1;
    if (hyphen) return true;
    if (!tight) return !(headWhole && tailWhole);
    const [before, after] = [foldChar(chars[head.last].c), foldChar(chars[tail.first].c)];
    if (/[@_/?&=+#%]/.test(before) || /[@_/?&=+#%]/.test(after)) return true;
    if (headWhole && tailWhole) return width(head.line) > width(tail.line) * 1.05;
    return width(head.line) >= width(tail.line) * 0.98 && (headWhole || after === '.');
  });
}

/** Semua temuan di teks satu halaman: [{ order: nomor huruf berurutan, text, before, after, label, preset }]. */
function matchPageText(content, matcher) {
  const { chars, lines } = content;
  const found = [];
  const at = new Map(); // nomor huruf → temuan yang memakainya

  const add = (view, [from, to], rule) => {
    const { text } = view;
    const order = [];
    for (let i = from; i < to; i++) if (view.owner[i] >= 0 && view.owner[i] !== order[order.length - 1]) order.push(view.owner[i]);
    if (!order.length) return;
    // Satu glyph ligatur memuat beberapa huruf dan hanya bisa dihapus utuh.
    while (order[0] > 0 && chars[order[0]].flat && chars[order[0] - 1].line === chars[order[0]].line) order.unshift(order[0] - 1);
    for (let next = order[order.length - 1] + 1; chars[next]?.flat && chars[next].line === chars[next - 1].line; next++) order.push(next);
    const set = new Set(order);
    const rivals = new Set([...set].flatMap((i) => at.get(i) || []));
    for (const other of rivals) if (other.set.size >= set.size && order.every((i) => other.set.has(i))) return;
    const limit = (s) => s.replace(/\s+/g, ' ');
    const words = text.slice(from, to);
    const hit = {
      order,
      set,
      label: rule.label,
      preset: rule.preset || null,
      text: rule.literal && words.includes('\n') ? rule.label : limit(words),
      before: limit(text.slice(Math.max(0, from - 40), from)),
      after: limit(text.slice(to, to + 40)),
    };
    for (const other of rivals) {
      if (![...other.set].every((i) => set.has(i))) continue;
      other.dropped = true;
    }
    found.push(hit);
    for (const i of set) at.set(i, [...(at.get(i) || []).filter((h) => !h.dropped), hit]);
  };
  const scan = (view, rules, accept = null) => {
    for (const rule of rules) {
      const text = rule.preset ? view.cells : view.text;
      for (const range of matcher.ranges(rule, text)) {
        if (accept && !accept(view.owner.slice(range[0], range[1]).filter((i) => i >= 0))) continue;
        add(view, range, rule);
      }
    }
  };

  const rows = lines.map((l) => lineItems(chars, l));
  const scanRows = (list, accept) => {
    const join = (items, k) => (k + 1 === list.length ? items : [...(chars[lines[k].to - 1].c === '\u00ad' ? [...items.slice(0, -1), '-'] : items), '\n']);
    scan(makeView(list.flatMap(join), chars), matcher.rules, accept);
  };
  const scanSegments = (items, accept) => {
    let segment = [];
    for (const item of [...items, STOP]) {
      if (item !== STOP) segment.push(item);
      else if (segment.length) {
        scan(makeView(segment, chars), matcher.rules, accept);
        segment = [];
      }
    }
  };
  scanRows(rows);

  const joined = matcher.rules.filter((r) => r.joined);
  // Dua atau tiga baris sekaligus, bukan seluruh halaman: batas "bukan angka" di ujung pola harus tetap melihat akhir baris.
  for (let k = 0; joined.length && k + 1 < rows.length; k++) {
    for (const size of [2, 3]) {
      if (k + size > rows.length) continue;
      const window = (between) => rows.slice(k, k + size).flatMap((items, i) => (i + 1 < size ? between(items, lines[k + i]) : items));
      scan(makeView(window((items) => [...items, ' ']), chars), joined, (order) => isWrapped(content, order, false));
      scan(makeView(window((items) => items), chars), joined, (order) => isWrapped(content, order, true));
      if (hyphenEnd(chars, lines[k]) || (size === 3 && hyphenEnd(chars, lines[k + 1]))) {
        scan(makeView(window((items, l) => (hyphenEnd(chars, l) ? items.slice(0, -1) : [...items, ' '])), chars), joined, (order) => isWrapped(content, order, false));
      }
    }
  }

  const visual = visualLines(chars);
  const known = new Set(rows.map((items) => items.filter((i) => typeof i === 'number').join()));
  const extra = visual.filter((items) => !known.has(items.filter((i) => typeof i === 'number').join()));
  extra.forEach((items) => scanSegments(items));
  for (const ends of [[], ['awal'], ['akhir'], ['awal', 'akhir']]) {
    const seams = [];
    const [close, others] = [rows, extra].map((list) => list.map((items) => closeUp(items, chars, ends, seams)));
    if (![...close, ...others].some(Boolean)) break;
    if (ends.length && !seams.length) continue;
    const accept = (order) => !seams.some(([a, b]) => order.includes(a) && order.includes(b));
    if (close.some(Boolean)) scanRows(close.map((items, k) => items || rows[k]), accept);
    others.filter(Boolean).forEach((items) => scanSegments(items, accept));
  }
  for (const rule of matcher.columns) for (const cell of cellsBelow(visual, chars, rule.heading)) scan(makeView(cell, chars), [rule]);

  return found.filter((h) => !h.dropped).sort((a, b) => a.order[0] - b.order[0]);
}

// ---------------------------------------------------------------------------
// Kotak sensor
// ---------------------------------------------------------------------------
/**
 * Kotak untuk huruf terpilih (ruang tampilan MuPDF), satu per potongan baris dan mengikuti arah tulisan. Tingginya satu
 * em supaya tidak mengenai baris tetangga. `loose` untuk lapisan OCR, yang letaknya tidak persis di atas tulisan
 * aslinya: kotaknya diperlebar sampai spasi di kiri dan kanannya.
 */
function marksFor(chars, order, loose = false) {
  const runs = [];
  const ends = new Map(); // deret → [nomor huruf pertama, terakhir]
  for (const i of order) {
    const ch = chars[i];
    const run = runs[runs.length - 1];
    const prev = run && run[run.length - 1];
    const follows = prev && prev.wmode === ch.wmode && prev.dir[0] * ch.dir[0] + prev.dir[1] * ch.dir[1] > 0.99 && (ch.wmode ? prev.line === ch.line : Math.abs(prev.base - ch.base) < 0.45 * Math.max(prev.size, ch.size) && ch.from - prev.to < 3.2 * ch.size && ch.from - prev.to > -1.5 * ch.size);
    if (follows) run.push(ch);
    else runs.push([ch]);
    const own = runs[runs.length - 1];
    ends.set(own, [ends.get(own)?.[0] ?? i, i]);
  }
  /** Lebar spasi di sebelah huruf ke-i, kecuali sedikit di ujungnya supaya kata tetangga tidak tersentuh. */
  const spaceAt = (i, next) => (chars[i + next]?.line === chars[i].line && !chars[i + next].c.trim() ? Math.max(0, chars[i + next].to - chars[i + next].from) * 0.85 : 0);
  return runs.map((run) => {
    const corners = run.flatMap(({ quad }) => [0, 2, 4, 6].map((k) => [quad[k], quad[k + 1]]));
    if (run[0].wmode) return { ...rectMark(boundsOf(corners)), angle: 0 };
    const u = run[0].dir;
    const up = [u[1], -u[0]];
    const heights = corners.map((p) => p[0] * up[0] + p[1] * up[1]);
    const size = Math.max(...run.map((c) => c.size));
    const bases = run.map((c) => c.origin[0] * up[0] + c.origin[1] * up[1]);
    const tall = Math.max(...heights) - Math.min(...heights);
    const [bottom, top] = loose ? [Math.min(...heights) - tall * 0.08, Math.max(...heights) + tall * 0.08] : [Math.min(...bases) - size * 0.22, Math.max(...bases) + size * 0.78];
    const [start, end] = ends.get(run);
    const left = Math.min(...run.map((c) => c.from)) - (loose ? Math.max(tall * 0.12, spaceAt(start, -1)) : 0);
    const right = Math.max(...run.map((c) => c.to)) + (loose ? Math.max(tall * 0.12, spaceAt(end, 1)) : 0);
    const at = (s, t) => [u[0] * s + up[0] * t, u[1] * s + up[1] * t];
    return { ...makeMark([at(left, bottom), at(right, bottom), at(right, top), at(left, top)]), angle: Math.atan2(-u[1], u[0]) };
  });
}

/** Poligon di ruang tampilan ↔ koordinat norm. Poligon miring juga menyertakan `quad`, karena kotak tegaknya terlalu besar. */
function markToNorm({ ring, box, angle }, [x0, y0, x1, y1]) {
  const [w, h] = [x1 - x0, y1 - y0];
  const rect = { xNorm: (box[0] - x0) / w, yNorm: (box[1] - y0) / h, wNorm: (box[2] - box[0]) / w, hNorm: (box[3] - box[1]) / h };
  const straight = ring.every((p, i) => Math.min(Math.abs(p[0] - ring[(i + 1) % ring.length][0]), Math.abs(p[1] - ring[(i + 1) % ring.length][1])) < 0.05);
  if (!straight) rect.quad = ring.flatMap(([x, y]) => [(x - x0) / w, (y - y0) / h]);
  if (Math.abs(angle || 0) > 0.001) rect.angle = angle;
  return rect;
}

function markFromNorm(rect, [x0, y0, x1, y1]) {
  const [w, h] = [x1 - x0, y1 - y0];
  const angle = finiteOr(rect.angle, 0);
  if (Array.isArray(rect.quad) && rect.quad.length === 8 && rect.quad.every(Number.isFinite)) {
    return { ...makeMark([0, 2, 4, 6].map((k) => [x0 + rect.quad[k] * w, y0 + rect.quad[k + 1] * h])), angle };
  }
  const [x, y, rw, rh] = [rect.xNorm, rect.yNorm, rect.wNorm, rect.hNorm].map(Number);
  if (![x, y, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0) throw new SecurityError('INVALID_AREA', 'Area sensor tidak sah. Tandai ulang areanya.');
  return { ...rectMark([x0 + x * w, y0 + y * h, x0 + (x + rw) * w, y0 + (y + rh) * h]), angle };
}

const centerOf = (box) => [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2];
/** Tak satu pun huruf ini tampak; kembar yang kebetulan sama dengan huruf di atasnya (lihat settleTwins) tidak dihitung. */
const isCovered = (glyphs) => glyphs.every((g) => g.hidden || g.twin) && glyphs.some((g) => g.hidden);

/** Pencari huruf menurut titik asalnya: fn([x, y]) → huruf dalam jarak setengah poin. */
function glyphFinder(glyphs) {
  const cells = new Map();
  for (const g of glyphs) {
    const key = `${Math.floor(g.origin[0])},${Math.floor(g.origin[1])}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(g);
  }
  const near = (v) => new Set([Math.floor(v - 0.5), Math.floor(v + 0.5)]);
  return ([x, y]) => [...near(x)].flatMap((cx) => [...near(y)].flatMap((cy) => cells.get(`${cx},${cy}`) || [])).filter((g) => Math.abs(g.origin[0] - x) < 0.5 && Math.abs(g.origin[1] - y) < 0.5);
}

/** Huruf di layar yang membentuk satu temuan. Tulisan lain yang menimpanya di titik yang sama tidak termasuk. */
function glyphsOfHit({ chars, order }, at) {
  const options = order.map((i) => chars[i]).filter((ch) => ch.c.trim()).map((ch) => {
    const here = at(ch.origin);
    const same = here.filter((g) => foldText(g.text).text.includes(foldText(ch.c).text));
    return same.length ? same : here;
  });
  // Huruf yang kembar dengan tulisan lain dipilih menurut urutan huruf di dekatnya yang sudah pasti.
  const sure = options.flatMap((list, k) => (list.length === 1 ? [{ k, index: list[0].index }] : []));
  return options.flatMap((list, k) => {
    if (list.length < 2 || !sure.length) return list;
    const near = sure.reduce((a, b) => (Math.abs(b.k - k) < Math.abs(a.k - k) ? b : a));
    const off = (g) => Math.abs(g.index - near.index - (k - near.k));
    return [list.reduce((a, b) => (off(b) < off(a) ? b : a))];
  });
}

const glyphsUnder = (glyphs, marks) => glyphs.filter((g) => marks.some((m) => boxesTouch(m.box, g.box) && insideMark(m, centerOf(g.box))));

// ---------------------------------------------------------------------------
// Tulisan yang tidak bisa dicari
// ---------------------------------------------------------------------------
const UNREADABLE = /^[\ufffd\ue000-\uf8ff]/; // huruf tanpa arti, atau kode yang hanya dimengerti font itu sendiri
/** Font yang isinya ikon, bukan huruf. Nama lengkapnya yang dibandingkan: "TradingGothic" dan "SitkaHeading" font biasa. */
const ICON_FONT = /^(?:[A-Z]{6}\+)?(?:symbol(?:mt|ps)?|wingdings|webdings|(?:itc)?zapf ?dingbats|dingbats|mt ?extra|marlett|segoe ?(?:mdl2 ?assets|fluent ?icons|ui ?symbol|ui ?emoji)|(?:apple|noto) ?color ?emoji|noto ?emoji|emoji ?one|font ?awesome|material ?(?:icons|symbols)(?: ?(?:outlined|round(?:ed)?|sharp|two ?tone))?|glyphicons(?: ?halflings)?|(?:open|bookshelf) ?symbol|noto ?sans ?symbols|ms ?reference ?specialty|fa-(?:solid|regular|brands|light)|ionicons|octicons|icomoon|fontello)(?:[-,\s\d_].*)?$/i;
const WRITING_PIXELS = 8e5; // besar gambar halaman yang diperiksa: huruf 7 pt di kertas A4 masih terpisah

/**
 * Adakah kata yang hurufnya tidak terbaca? Satu huruf saja sudah membuat kata itu terlewat saat dicari. Bulatan daftar,
 * centang, dan ikon yang berdiri sendiri bukan huruf.
 */
function hasUnreadableWord(mupdf, page) {
  let found = false;
  let last = null;
  let shapeless = 0;
  runContents(mupdf, page, mupdf.Matrix.identity, null, {
    onText(call, args, glyphs) {
      for (const g of found ? [] : glyphs) {
        const font = g.font.getName();
        const unread = UNREADABLE.test(g.text) && !ICON_FONT.test(font);
        if (!unread && !/[\p{L}\p{N}]/u.test(g.text)) {
          last = null;
          continue;
        }
        const lost = g.text === '\ufffd';
        const { corners, size } = glyphCorners(g, matrixOfText(call, args));
        const [start, end] = g.wmode ? [corners[3], corners[0]] : corners;
        const gap = last ? Math.hypot(start[0] - last.end[0], start[1] - last.end[1]) / size : Infinity;
        const joined = gap <= SPACE_GAP;
        const same = last?.font === font;
        // Huruf tak terbaca yang berurutan: kata bila bentuknya berbeda-beda, hiasan bila itu-itu saja.
        let shapes = null;
        if (unread) {
          shapes = last?.shapes && same && gap <= (lost ? 0.6 : SPACE_GAP) ? last.shapes : new Set();
          shapes.add(g.gid || `tanpa bentuk ${shapeless++}`);
        }
        const inWord = joined && (same ? unread !== Boolean(last.shapes) : !unread && last.enclosed);
        found ||= inWord || (unread && shapes.size >= (lost && joined ? 2 : 3));
        last = { font, end, shapes, enclosed: lost && joined && (last.enclosed || !last.shapes) };
      }
    },
  });
  return found;
}

/** Luas gambar di halaman (0..1), tanpa yang di dalam topeng dan pola. Huruf dan garis tidak diurai, jadi cepat. */
function imageShare(mupdf, page, bounds) {
  let share = 0;
  let nested = 0;
  const enter = () => void nested++;
  const leave = () => void nested--;
  const add = (_image, matrix) => {
    const box = boundsOf([[0, 0], [1, 0], [1, 1], [0, 1]].map((p) => transform(matrix, p)));
    const width = Math.min(box[2], bounds[2]) - Math.max(box[0], bounds[0]);
    const height = Math.min(box[3], bounds[3]) - Math.max(box[1], bounds[1]);
    if (!nested && width > 0 && height > 0) share += (width * height) / ((bounds[2] - bounds[0]) * (bounds[3] - bounds[1]));
  };
  const device = relayDevice(mupdf, null, { fillImage: add, fillImageMask: add, beginMask: enter, endMask: leave, beginTile: enter, endTile: leave });
  try {
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
  } finally {
    destroyQuietly(device);
  }
  return share;
}

/** Garis tabel, garis bawah, dan garis buku tulis menyambung huruf-huruf; yang panjang dan tipis dibuang dari `ink`. */
function dropRules(ink, width, height) {
  const [long, thin] = [40, 4];
  const gone = [];
  const sweep = (count, length, at, across) => {
    for (let line = 0; line < count; line++) {
      for (let from = 0; from < length; ) {
        const tone = ink[at(line, from)];
        let to = from + 1;
        while (to < length && ink[at(line, to)] === tone) to++;
        for (let k = from; tone && to - from >= long && k < to; k++) {
          const here = at(line, k);
          let thick = 1;
          for (let n = 1; thick <= thin && ink[here - n * across] === tone; n++) thick++;
          for (let n = 1; thick <= thin && ink[here + n * across] === tone; n++) thick++;
          if (thick <= thin) gone.push(here);
        }
        from = to;
      }
    }
  };
  sweep(height, width, (y, x) => y * width + x, width);
  sweep(width, height, (x, y) => y * width + x, 1);
  for (const at of gone) ink[at] = 0;
}

/** Noda tinta seukuran huruf, dari kiri ke kanan. */
function letterBlobs(ink, width, height) {
  const seen = new Uint8Array(ink.length);
  const stack = [];
  const blobs = [];
  for (let first = 0; first < ink.length; first++) {
    const tone = ink[first];
    if (!tone || seen[first]) continue;
    let [x0, y0, x1, y1] = [width, height, 0, 0];
    let area = 0;
    seen[first] = 1;
    stack.push(first);
    while (stack.length) {
      const at = stack.pop();
      area++;
      const x = at % width;
      const y = (at - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let ny = y - 1; ny <= y + 1; ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (ink[next] !== tone || seen[next]) continue;
          seen[next] = 1;
          stack.push(next);
        }
      }
    }
    const h = y1 - y0 + 1;
    if (h >= 4 && h <= 60 && x1 - x0 < h * 8) blobs.push({ x0, y0, x1, y1, w: x1 - x0 + 1, h, tone, area });
  }
  return blobs.sort((a, b) => a.x0 - b.x0);
}

/**
 * Jumlah huruf yang tersusun sebagai baris tulisan: berjajar rapat, kakinya sejajar, dan ada ruang kosong di atas dan di
 * bawahnya. Foto, corak, dan bingkai juga punya banyak noda, tetapi tidak tersusun begitu. `broken` = baris pendek yang
 * mirip tulisan, terlalu sedikit untuk dihitung: sisa tulisan halus yang pecah karena gambarnya diperkecil.
 */
function lettersInRows(ink, width, height) {
  const blobs = letterBlobs(ink, width, height);
  if (blobs.length > 12000) return { letters: 0, broken: 0, crowded: true };
  const alone = ({ x0, y0, x1, y1, h, tone }) => {
    const gap = Math.max(2, Math.round(h * 0.4));
    let other = 0;
    for (let k = 1; k <= gap; k++) {
      for (let x = x0; x <= x1; x++) other += (ink[(y0 - k) * width + x] === tone) + (ink[(y1 + k) * width + x] === tone);
    }
    return other <= (x1 - x0 + 1) * gap * 0.25;
  };
  const level = (row) => Math.max(...['y0', 'y1'].map((edge) => row.filter((b, i) => i && Math.abs(b[edge] - row[i - 1][edge]) <= Math.max(1, b.h * 0.15)).length)) / (row.length - 1);
  // Huruf berbeda-beda bentuknya, juga huruf mesin tik yang semuanya sama lebar; hiasan yang berulang itu-itu saja bentuknya.
  const sameShape = (a, b, slack) => {
    if (Math.abs(a.w - b.w) > 1 + a.w * slack || Math.abs(a.h - b.h) > 1 + a.h * slack) return false;
    const allowed = Math.max(a.area, b.area) * 2 * slack;
    if (Math.abs(a.area - b.area) > allowed) return false;
    let differ = 0;
    for (let y = 0; y < Math.max(a.h, b.h); y++) {
      for (let x = 0; x < Math.max(a.w, b.w); x++) {
        const inA = y < a.h && x < a.w && ink[(a.y0 + y) * width + a.x0 + x] === a.tone;
        differ += inA !== (y < b.h && x < b.w && ink[(b.y0 + y) * width + b.x0 + x] === b.tone);
      }
      if (differ > allowed) return false;
    }
    return true;
  };
  /** Berapa bentuk berbeda di `row`, sampai `enough`; baris panjang cukup dinilai dari awalnya. */
  const shapes = (row, enough, slack = 0.1) => {
    const kinds = [];
    for (const blob of row.slice(0, 60)) {
      if (!kinds.some((k) => sameShape(k, blob, slack))) kinds.push(blob);
      if (kinds.length >= enough) break;
    }
    return kinds.length;
  };
  /** Corak berulang dengan irama tetap: noda ke-i sebentuk dengan noda ke-(i + n). */
  const rhythmic = (whole) => [1, 2, 3, 4, 5, 6, 7, 8].some((n) => {
    const row = whole.slice(0, 60);
    const pairs = row.length - n;
    return pairs >= 4 && row.filter((b, i) => i >= n && sameShape(row[i - n], b, 0.17)).length >= pairs * 0.65;
  });
  const isBlock = (b) => b.area >= b.w * b.h * 0.85;
  const isWriting = (row, short) => level(row) >= (short ? 0.6 : 0.4)
    && row.filter(alone).length >= row.length * 0.7
    && row.filter(isBlock).length <= row.length * 0.5
    && shapes(row, Math.ceil(short ? row.length * 0.7 : Math.max(4, Math.sqrt(Math.min(row.length, 60)) * 1.2))) >= (short ? row.length * 0.7 : Math.max(4, Math.sqrt(Math.min(row.length, 60)) * 1.2))
    && !rhythmic(row);

  const rows = [];
  let open = [];
  for (const blob of blobs) {
    open = open.filter((row) => blob.x0 - row[row.length - 1].x1 <= 90);
    let nearest = null;
    let least = Infinity;
    for (const row of open) {
      const before = row[row.length - 1];
      const [low, high] = before.h < blob.h ? [before.h, blob.h] : [blob.h, before.h];
      const gap = blob.x0 - before.x1;
      if (before.tone !== blob.tone || gap >= least || gap > high * 1.5 || high > low * 2.5) continue;
      if (Math.min(before.y1, blob.y1) - Math.max(before.y0, blob.y0) < low * 0.5) continue;
      nearest = row;
      least = gap;
    }
    if (nearest) {
      nearest.push(blob);
      continue;
    }
    rows.push([blob]);
    open.push(rows[rows.length - 1]);
  }
  const count = (list) => list.reduce((sum, row) => sum + row.length, 0);
  const written = count(rows.filter((row) => row.length >= 8 && isWriting(row)));
  if (written * 5 >= blobs.length) return { letters: written, broken: 0 };
  // Nama pendek di daftar hadir: sebaris hanya beberapa huruf, tetapi bertumpuk rata kiri dan mengisi sebagian besar halamannya.
  const short = rows.filter((row) => row.length >= 3 && row.length < 8 && isWriting(row, true));
  const listed = short.filter((row) => short.filter((other) => Math.abs(other[0].x0 - row[0].x0) <= 2).length >= 4);
  const total = written + count(listed);
  return { letters: total * 2.5 >= blobs.length && shapes(listed.flat(), 8, 0.17) >= 8 ? total : 0, broken: short.length };
}

/**
 * Jumlah huruf yang terlihat di gambar-gambar halaman dan tidak ditutup teks `glyphs`; NaN bila tidak bisa dipastikan:
 * gambarnya terlalu ramai, atau tampak baris yang mirip tulisan tetapi tidak bisa dilihat lebih tajam atau tetap banyak
 * sesudahnya. `sharp` = perbesaran dari ukuran pemeriksaan biasa.
 */
function writtenLetters(mupdf, page, bounds, glyphs, sharp = 1) {
  const base = clamp(Math.sqrt(WRITING_PIXELS / ((bounds[2] - bounds[0]) * (bounds[3] - bounds[1]))), 0.1, 2);
  const scale = base * sharp;
  const nothing = () => undefined;
  // Titik gambar per piksel lembar, dari gambar terburam yang tidak kecil.
  let detail = Infinity;
  const measure = (call) => (image, matrix, ...rest) => {
    const [across, down] = [Math.hypot(matrix[0], matrix[1]), Math.hypot(matrix[2], matrix[3])];
    if (across * down >= base * base * (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]) * 0.01) detail = Math.min(detail, image.getWidth() / across, image.getHeight() / down);
    return device[call](image, matrix, ...rest);
  };
  let device;
  const sheet = drawPage(mupdf, bounds, scale, (target) => {
    device = target;
    const images = relayDevice(mupdf, device, { ...Object.fromEntries(['fillText', 'strokeText', 'ignoreText', 'fillPath', 'strokePath', 'fillShade'].map((call) => [call, nothing])), fillImage: measure('fillImage'), fillImageMask: measure('fillImageMask') });
    try {
      page.runPageContents(images, mupdf.Matrix.scale(scale, scale));
      images.close();
    } finally {
      destroyQuietly(images);
    }
  });
  const [width, height, stride] = [sheet.getWidth(), sheet.getHeight(), sheet.getStride()];
  const gray = new Uint8Array(width * height);
  const sums = new Uint32Array((width + 1) * (height + 1));
  const pixels = sheet.getPixels();
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      const at = y * stride + x * 3;
      const value = (pixels[at] * 77 + pixels[at + 1] * 151 + pixels[at + 2] * 28) >> 8;
      gray[y * width + x] = value;
      row += value;
      sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1] + row;
    }
  }
  destroyQuietly(sheet);

  // Tinta diukur terhadap sekitarnya, supaya kertas yang berbayang dan latar berwarna tetap terbaca: 1 gelap, 2 terang.
  // Tepi halaman dilewati: bingkai hiasan ada di sana, dan motifnya bisa berjajar seperti huruf.
  const ink = new Uint8Array(width * height);
  const [edgeX, edgeY] = [Math.round(width * 0.1), Math.round(height * 0.1)];
  const reach = Math.round(12 * sharp);
  for (let y = edgeY; y < height - edgeY; y++) {
    const top = Math.max(0, y - reach) * (width + 1);
    const bottom = Math.min(height, y + reach + 1) * (width + 1);
    const rows = (bottom - top) / (width + 1);
    for (let x = edgeX; x < width - edgeX; x++) {
      const left = Math.max(0, x - reach);
      const right = Math.min(width, x + reach + 1);
      const mean = (sums[bottom + right] - sums[top + right] - sums[bottom + left] + sums[top + left]) / (rows * (right - left));
      const value = gray[y * width + x];
      if (value < mean * 0.8 - 4) ink[y * width + x] = 1;
      else if (value > mean * 1.25 + 12) ink[y * width + x] = 2;
    }
  }
  const [x0, y0] = pixelFrame(bounds, scale);
  dropRules(ink, width, height);
  for (const { box } of glyphs) {
    const [left, right] = [box[0] * scale - x0, box[2] * scale - x0].map((v) => Math.round(clamp(v, 0, width)));
    for (let y = Math.max(0, Math.round(box[1] * scale - y0)); y < Math.min(height, box[3] * scale - y0); y++) ink.fill(0, y * width + left, y * width + right);
  }
  const upright = lettersInRows(ink, width, height);
  if (upright.crowded) return NaN;
  if (upright.letters) return upright.letters;
  // Pindaian yang rebah: barisnya menurun, bukan mendatar.
  const turned = new Uint8Array(ink.length);
  for (let at = 0; at < ink.length; at++) turned[(at % width) * height + Math.floor(at / width)] = ink[at];
  const sideways = lettersInRows(turned, height, width);
  const { letters } = sideways;
  // Tulisan indah yang halus pecah menjadi serpihan bila gambarnya diperkecil. Bila gambarnya cukup tajam, dilihat sekali
  // lagi lebih besar. Gambar yang buram tidak diperbesar: bentuk yang dikaburkan bisa mirip huruf. Baris patah yang tidak
  // bisa dilihat lebih tajam, atau yang masih banyak sesudahnya, belum pasti bukan tulisan.
  const finer = 1.5;
  const broken = Math.max(upright.broken, sideways.broken);
  if (letters || !broken) return letters;
  if (sharp > 1) return broken >= 3 ? NaN : 0;
  if (base * finer > 3 || detail < finer) return NaN; // paling tajam 3 piksel per poin, juga untuk halaman A5 dan slide
  return writtenLetters(mupdf, page, bounds, glyphs, finer);
}

/**
 * Huruf hiasan: watermark yang miring, sangat besar, atau tulisan sama yang diulang-ulang. Huruf seperti itu bukan lapisan
 * OCR dan bukan isi yang diketik, jadi tidak membuat tulisan di gambar bisa dicari.
 */
function ornamentGlyphs(glyphs) {
  const calls = new Map();
  for (const g of glyphs) {
    if (!calls.has(g.order)) calls.set(g.order, []);
    calls.get(g.order).push(g);
  }
  const textOf = (list) => list.map((g) => g.text).join('').replace(/\s+/g, ' ').trim();
  const repeats = new Map();
  for (const list of calls.values()) {
    const text = textOf(list);
    if (text.length >= 3) repeats.set(text, (repeats.get(text) || 0) + 1);
  }
  const ornament = new Set();
  for (const list of calls.values()) {
    const repeated = repeats.get(textOf(list)) >= 3;
    for (const g of list) {
      const [a, b] = g.corners;
      const slant = (Math.abs(Math.atan2(b[1] - a[1], b[0] - a[0])) * 180) / Math.PI % 90;
      if (repeated || g.size >= 36 || (slant > 10 && slant < 80)) ornament.add(g);
    }
  }
  return ornament;
}

/**
 * Adakah tulisan di dalam gambar besar yang tidak ikut tercari? Lapisan OCR membuatnya bisa dicari. Gambar latar tanpa
 * tulisan tidak dihitung, begitu juga kop surat di balik isi yang jauh lebih banyak. `letters` = jumlah huruf di halaman.
 */
function hasUnreadWriting(mupdf, page, letters) {
  const bounds = page.getBounds();
  if (imageShare(mupdf, page, bounds) <= SCAN_IMAGE_AREA / 2) return false;
  // Halaman yang hanya berupa gambar, paling banyak dengan judul pendek atau nomor halaman, hampir selalu pindaian. Gambarnya tidak
  // dinilai: penilaian itu melewatkan tulisan tangan bertinta muda dan tulisan indah yang kecil, dan membuat pencarian di dokumen
  // pindaian yang tebal jauh lebih lambat. Foto berjudul pendek ikut diberitahukan; itu sisi yang aman.
  if (letters < 10) return true;
  const all = collectPage(mupdf, page);
  const { images } = all;
  const ornament = ornamentGlyphs(all.glyphs);
  const glyphs = all.glyphs.filter((g) => !ornament.has(g));
  let typed = 0;
  let layer = 0;
  for (const g of glyphs) {
    const under = g.text.trim() ? images.filter((im) => insideMark(im.ring, centerOf(g.box))) : [];
    if (!under.length) continue;
    typed++;
    if (g.calls.every((call) => call === 'ignoreText') || under.some((im) => im.order > g.order)) layer++;
    if (layer >= 100) return false; // lapisan OCR yang lebih sedikit dinilai dari tulisan yang ditutupnya
  }
  const written = writtenLetters(mupdf, page, bounds, glyphs);
  return written > 0 && written * 3 >= typed;
}

/**
 * Temuan di satu halaman, lengkap dengan kotak sensornya. Dokumen harus dibuka tanpa OCProperties supaya isi layer
 * tersembunyi ikut terbaca (lihat exposeLayers). Dengan `judged`, dinilai juga apakah semua tulisannya bisa dicari.
 */
function findOnPage(env, index, matcher, judged = false) {
  const page = env.pdfDoc.loadPage(index);
  try {
    const bounds = page.getBounds();
    const plain = readPageText(page, ',ignore-actualtext');
    let found = matchPageText(plain, matcher).map((hit) => ({ ...hit, marks: marksFor(plain.chars, hit.order), chars: plain.chars }));
    const replaced = readPageText(page);
    if (replaced.chars.length !== plain.chars.length || replaced.chars.some((ch, i) => ch.c !== plain.chars[i].c)) {
      for (const hit of matchPageText(replaced, matcher)) {
        const marks = marksFor(replaced.chars, hit.order);
        const known = marks.every((m) => found.some((f) => f.marks.some((o) => m.ring.every((p) => insideMark(o, p, 0.5)))));
        if (!known) found.push({ ...hit, marks, chars: replaced.chars });
      }
    }
    if (found.length) {
      const scan = scanWithLayers(env, page, env.pdfDoc.findPage(index).resolve(), index);
      // Teks di dalam pola dan topeng bukan isi halaman itu sendiri; findElsewhere() yang mencari dan membersihkannya.
      const at = glyphFinder(scan.glyphs);
      const nestedAt = glyphFinder(scan.nested);
      if (scan.nested.length) found = found.filter((hit) => glyphsOfHit(hit, at).length || !glyphsOfHit(hit, nestedAt).length);
      for (const hit of found) {
        const glyphs = glyphsOfHit(hit, at);
        hit.ocr = glyphs.some((g) => g.ocr);
        if (hit.ocr) hit.marks = marksFor(hit.chars, hit.order, true);
        hit.hidden = !hit.ocr && isCovered(glyphs);
        hit.outside = glyphs.length > 0 && glyphs.every((g) => g.outside);
      }
    }
    if (!judged) return { bounds, found };
    const letters = plain.chars.filter((ch) => ch.c.trim());
    return {
      bounds,
      found,
      scanned: hasUnreadWriting(env.mupdf, page, letters.length),
      garbled: letters.some((ch) => UNREADABLE.test(ch.c)) && hasUnreadableWord(env.mupdf, page),
    };
  } finally {
    destroyQuietly(page);
  }
}

/**
 * Layer tersembunyi tidak ikut dibaca MuPDF. Daftar layer dilepas SEBELUM halaman pertama dimuat supaya isinya ikut
 * dicari dan dihapus. Panggil hasilnya untuk memasangnya kembali.
 */
function exposeLayers(env) {
  const root = getCatalog(env.pdfDoc);
  const props = root.get('OCProperties');
  if (props.isNull()) return () => undefined;
  root.delete('OCProperties');
  env.detached = props;
  return () => root.put('OCProperties', props);
}

/**
 * scanPage() untuk dokumen yang layernya dilepas: huruf yang tidak tampak di `env.visible` (dokumen yang sama dengan
 * layer terpasang) ditandai tak terlihat, supaya tidak ditutup kotak di atas isi lain yang tampak.
 */
function scanWithLayers(env, page, pageObj, index) {
  const scan = scanPage(env, page, pageObj, NO_LAYERS);
  if (!env.visible || index >= env.visible.countPages()) return scan;
  const shown = env.visible.loadPage(index);
  try {
    const keyOf = (g) => `${g.text}|${Math.round(g.origin[0])}|${Math.round(g.origin[1])}`;
    const seen = new Set(collectPage(env.mupdf, shown).glyphs.map(keyOf));
    for (const g of scan.glyphs) if (!seen.has(keyOf(g))) g.hidden = true;
    return scan;
  } finally {
    destroyQuietly(shown);
  }
}

// ============================================================================
// 12. TEKS DI LUAR ISI HALAMAN
//
// Bookmark, komentar, kolom formulir, metadata, tautan, teks alternatif, lampiran. Tiap temuan membawa cara
// membersihkannya sendiri, jadi pencarian, pembersihan, dan pembuktian akhir memakai daftar yang sama persis.
// ============================================================================
/** Nama tempat-tempat di luar halaman, untuk kalimat: "daftar isi (bookmark), lampiran". */
const placesOf = (items) => [...new Set(items.map((item) => (SOURCE_LABELS[item.source] || SOURCE_LABELS.other).toLowerCase()))].join(', ');
const SOURCE_LABELS = {
  metadata: 'Properti dokumen',
  bookmark: 'Daftar isi (bookmark)',
  comment: 'Komentar',
  field: 'Kolom formulir',
  link: 'Tautan',
  alt: 'Teks alternatif',
  attachment: 'Lampiran',
  javascript: 'JavaScript',
  signature: 'Tanda tangan digital',
  name: 'Nama tujuan atau layer',
  drawing: 'Pola latar atau gambar yang tidak tampil',
  other: 'Data lain',
};

const SIGNATURE_NOTE = 'Tanda tangan digital yang memuat teks itu dilepas. Bila capnya masih tampak di halaman, tandai areanya untuk ikut menghapusnya.';

/** Kunci yang isinya kode teknis: gaya huruf, cap waktu, sidik jari, nama font. */
const TECHNICAL_KEYS = new Set(['ID', 'CheckSum', 'DA', 'DS', 'M', 'CreationDate', 'ModDate', 'LastModified', 'Lang', 'CharSet', 'Registry', 'Ordering', 'FontFamily', 'FontName']);
const TECHNICAL_TYPES = new Set(['Font', 'FontDescriptor', 'OutputIntent', 'Encoding', 'CMap', 'XRef', 'ObjStm', 'Sig_Lock']);
const TECHNICAL_STREAMS = new Set(['FontFile', 'FontFile2', 'FontFile3', 'ToUnicode', 'CIDSet', 'CIDToGIDMap', 'Encoding', 'DestOutputProfile', 'Thumb']);

/**
 * Semua string di satu objek: fn(pemilik, kunci, nilai, rantai, jalur). rantai = pemilik lalu induk-induknya; jalur =
 * kunci tempat masing-masing berada di induknya. Rujukan tidak diikuti.
 */
function forEachString(obj, fn, parents = [], path = []) {
  if (parents.length > 60) return;
  const entries = [];
  if (obj.isDictionary()) obj.forEach((value, key) => entries.push([key, value]));
  else if (obj.isArray()) for (let i = 0; i < obj.length; i++) entries.push([i, obj.get(i)]);
  const chain = [obj, ...parents];
  for (const [key, value] of entries) {
    if (value.isString()) fn(obj, key, value, chain, path);
    else if (!value.isIndirect() && (value.isDictionary() || value.isArray())) forEachString(value, fn, chain, [key, ...path]);
  }
}

/** Jenis data menurut kamus terdekat yang dikenali. */
function sourceOf(chain, key) {
  if (key === 'JS') return 'javascript';
  for (const dict of chain) {
    if (!dict.isDictionary()) continue;
    const type = nameOf(dict.get('Type'));
    const subtype = nameOf(dict.get('Subtype'));
    if (!dict.get('ByteRange').isNull()) return 'signature';
    if (type === 'Filespec' || readDict(dict.get('EF'))) return 'attachment';
    if (subtype === 'Widget' || !dict.get('FT').isNull()) return 'field';
    if (subtype && !dict.get('Rect').isNull()) return subtype === 'Link' ? 'link' : 'comment';
    if (nameOf(dict.get('S')) === 'URI') return 'link';
    if (type === 'OCG') return 'name';
    if (type === 'StructElem' || (!dict.get('S').isNull() && !dict.get('P').isNull() && !dict.get('K').isNull())) return 'alt';
    if (!dict.get('Title').isNull() && !dict.get('Parent').isNull()) return 'bookmark';
    if (!dict.get('T').isNull() && (!dict.get('Kids').isNull() || !dict.get('Parent').isNull())) return 'field';
  }
  return ['Alt', 'ActualText', 'E'].includes(key) ? 'alt' : 'other';
}

// ---------------------------------------------------------------------------
// Teks di dalam XML, HTML, dan file biner
// ---------------------------------------------------------------------------
const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescapeXml = (text) =>
  text.replace(/&(?:#x([\da-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (all, hex, dec, name) => {
    if (name) return XML_ENTITIES[name.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
const escapeXml = (text) => text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
const TECHNICAL_XML = /^(?:xmlns(?::.*)?|xml:\w+|x:xmptk|rdf:(?:about|resource|parseType)|(?:xmp|xap|xmpMM|stEvt|stRef|photoshop):(?:\w+Date|DateCreated|when|\w*(?:Instance|Document)ID))$/;

/** Jalankan `edit(teks)` pada tiap teks dan nilai atribut. Nama namespace dan cap waktu teknis dilewati. */
function mapMarkup(source, edit) {
  const swap = (raw) => {
    const plain = unescapeXml(raw);
    const next = edit(plain);
    return next === plain ? raw : escapeXml(next);
  };
  let tag = '';
  return source.replace(/<([^>]*)>|[^<]+/g, (all, body) => {
    if (body === undefined) return TECHNICAL_XML.test(tag) ? all : swap(all);
    tag = /^[\w:.-]+/.exec(body)?.[0] || '';
    return all.replace(/([\w:.-]+)(\s*=\s*)("[^"]*"|'[^']*')/g, (attr, name, eq, quoted) => {
      if (TECHNICAL_XML.test(name)) return attr;
      const value = quoted.slice(1, -1);
      const next = swap(value);
      return next === value ? attr : `${name}${eq}"${next}"`;
    });
  });
}

/** Temuan di teks bertanda; `split` = kata yang dicari terpecah oleh tag, jadi tidak bisa ditutup satu per satu. */
function findInMarkup(source, matcher, inline = true) {
  const hits = [];
  mapMarkup(source, (text) => {
    hits.push(...matcher.find(text));
    return text;
  });
  if (hits.length || !inline) return { hits, split: false };
  // Akhir paragraf dan sel tetap memisahkan kata; tag di tengah kalimat tidak.
  const flat = unescapeXml(source.replace(/<\/(?:\w+:)?(?:p|div|li|td|tr|c|si|row|h\d)>|<(?:\w+:)?(?:br|tab)\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, ''));
  const across = matcher.find(flat);
  return { hits: across, split: across.length > 0 };
}

/** Teks biasa dari byte, atau null bila isinya biner. */
function decodeText(bytes) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return decodeXml(bytes);
  if (bytes.subarray(0, 8192).includes(0)) return null;
  const text = bytes.toString('utf8');
  return text.includes('\ufffd') ? bytes.toString('latin1') : text;
}

/** Potongan terbaca di data biner, sebagai ASCII/UTF-8 dan UTF-16. */
function stringsIn(bytes) {
  const readable = (text) => text.match(/[\p{L}\p{N}\p{P}\p{Zs}+@=<>$|~^]{4,}/gu)?.join('\n') || '';
  const even = bytes.subarray(0, bytes.length & ~1);
  const odd = bytes.subarray(1, 1 + ((bytes.length - 1) & ~1));
  return [bytes.toString('utf8'), bytes.toString('latin1'), even.toString('utf16le'), odd.toString('utf16le')].map(readable).join('\n');
}

/** Temuan di data biner: cukup satu, tanpa potongan di sekitarnya karena itu bukan tulisan. */
const findInBinary = (bytes, matcher) => matcher.find(stringsIn(bytes)).slice(0, 1).map((hit) => ({ ...hit, before: '', after: '' }));

/** Cari di isi lampiran. `unread` = jenis file yang isinya tidak bisa (seluruhnya) diperiksa. */
async function findInAttachment(env, name, bytes, matcher, depth) {
  const magic = bytes.toString('latin1', 0, 4);
  if (magic === '%PDF') {
    let doc = null;
    if (depth > 2) return { hits: [], unread: true };
    try {
      doc = env.mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
      if (doc.needsPassword() && !doc.authenticatePassword('')) return { hits: [], unread: true };
      const inner = newEraseEnv(env.mupdf, doc, 'cut');
      exposeLayers(inner);
      let unread = false;
      for (let i = 0; i < doc.countPages(); i++) {
        const { found, scanned, garbled } = findOnPage(inner, i, matcher, true);
        if (found.length) return { hits: found, unread: false };
        unread ||= scanned || garbled;
      }
      const { items, unread: deeper } = await findElsewhere(inner, matcher, depth + 1);
      return { hits: items, unread: unread || deeper.length > 0 };
    } catch {
      return { hits: [], unread: true };
    } finally {
      destroyQuietly(doc);
    }
  }
  if (magic.startsWith('PK')) {
    try {
      const zip = await JSZip.loadAsync(bytes);
      let unread = false;
      for (const entry of Object.values(zip.files)) {
        if (entry.dir) continue;
        const inner = Buffer.from(await entry.async('uint8array'));
        const text = decodeText(inner);
        const result = text !== null ? findInMarkup(text, matcher) : depth > 2 ? { hits: [], unread: true } : await findInAttachment(env, entry.name, inner, matcher, depth + 1);
        if (result.hits.length) return { hits: result.hits, unread: false };
        unread ||= Boolean(result.unread);
      }
      return { hits: [], unread };
    } catch {
      return { hits: [], unread: true };
    }
  }
  const text = decodeText(bytes);
  if (text !== null) return { hits: findInMarkup(text, matcher).hits, unread: /\.(eml|mht|mhtml)$/i.test(name) && /base64/i.test(text) };
  return { hits: findInBinary(bytes, matcher), unread: true };
}

/** Lepas satu lampiran dari semua tempat yang merujuknya. */
function dropAttachment(pdfDoc, spec) {
  const id = refNum(spec);
  const files = [];
  readDict(readDict(spec)?.get('EF'))?.forEach((file) => files.push(file));
  if (id) {
    core.forEachPageObject(pdfDoc, (page) => dropAnnots(pdfDoc, page, (annot) => refNum(annot.get('FS')) === id));
    const tree = readNameTree(readDict(getCatalog(pdfDoc).get('Names'))?.get('EmbeddedFiles'));
    if (tree.some((entry) => refNum(entry.value) === id)) writeNameTree(pdfDoc, 'EmbeddedFiles', tree.filter((entry) => refNum(entry.value) !== id));
    forEachDict(pdfDoc, (dict) => {
      const list = readArray(dict.get('AF'));
      if (!list || !arrayItems(list).some((item) => refNum(item) === id)) return;
      const keep = pdfDoc.newArray();
      for (const item of arrayItems(list)) if (refNum(item) !== id) keep.push(item);
      if (keep.length) dict.put('AF', keep);
      else dict.delete('AF');
    });
    pdfDoc.deleteObject(id);
  } else {
    readDict(spec)?.delete('EF');
  }
  for (const file of files) if (refNum(file)) pdfDoc.deleteObject(refNum(file));
}

// ---------------------------------------------------------------------------
// Nama (tujuan tautan, lampiran, pilihan formulir)
// ---------------------------------------------------------------------------
function readNameTree(node, depth = 0) {
  const dict = readDict(node);
  if (!dict || depth > 40) return [];
  const names = arrayItems(dict.get('Names'));
  const entries = [];
  for (let i = 0; i + 1 < names.length; i += 2) entries.push({ key: names[i], value: names[i + 1] });
  return [...entries, ...arrayItems(dict.get('Kids')).flatMap((kid) => readNameTree(kid, depth + 1))];
}

/** Tulis ulang satu pohon nama sebagai daftar datar yang terurut menurut byte, seperti yang diwajibkan standar. */
function writeNameTree(pdfDoc, kind, entries) {
  const names = readDict(getCatalog(pdfDoc).get('Names'));
  if (!entries.length) {
    names?.delete(kind);
    return;
  }
  const bytesOf = (obj) => Buffer.from(obj.asByteString());
  const list = pdfDoc.newArray();
  for (const { key, value } of [...entries].sort((a, b) => Buffer.compare(bytesOf(a.key), bytesOf(b.key)))) {
    list.push(key);
    list.push(value);
  }
  const tree = pdfDoc.newDictionary();
  tree.put('Names', list);
  names.put(kind, tree);
}

/** Ganti nama yang memuat teks sensitif dengan nama netral, berikut semua yang merujuknya. */
function renameTree(pdfDoc, kind, matcher) {
  const entries = readNameTree(readDict(getCatalog(pdfDoc).get('Names'))?.get(kind));
  const taken = new Set(entries.map((e) => stringOf(e.key)));
  const renamed = new Map();
  for (const entry of entries) {
    const old = stringOf(entry.key);
    if (!matcher.has(old)) continue;
    let n = 1;
    while (taken.has(`disensor-${n}`)) n++;
    taken.add(`disensor-${n}`);
    renamed.set(old, `disensor-${n}`);
    entry.key = pdfDoc.newString(`disensor-${n}`);
  }
  if (!renamed.size) return;
  writeNameTree(pdfDoc, kind, entries);
  if (kind !== 'Dests') return;
  forEachDict(pdfDoc, (dict) => {
    for (const key of ['Dest', 'D']) {
      const value = dict.get(key);
      const next = renamed.get(stringOf(value) || nameOf(value));
      if (next) dict.put(key, pdfDoc.newString(next));
    }
  });
}

/** Tujuan bernama gaya PDF 1.1: kamus Dests di katalog dengan nama sebagai kunci. */
function renameOldDests(pdfDoc, matcher) {
  const dests = readDict(getCatalog(pdfDoc).get('Dests'));
  const keys = [];
  dests?.forEach((value, key) => keys.push(key));
  keys.filter((key) => matcher.has(key)).forEach((old, i) => {
    const next = `disensor-${i + 1}`;
    dests.put(next, dests.get(old));
    dests.delete(old);
    forEachDict(pdfDoc, (dict) => {
      for (const key of ['Dest', 'D']) if ((nameOf(dict.get(key)) || stringOf(dict.get(key))) === old) dict.put(key, pdfDoc.newName(next));
    });
  });
}

/** Kotak centang dan tombol pilihan menyimpan nilainya sebagai nama, di beberapa tempat sekaligus. */
function stateNames(field) {
  const names = new Set();
  const widgets = [field, ...arrayItems(field.get('Kids')).map(readDict).filter(Boolean)];
  for (const widget of widgets) {
    for (const key of ['N', 'D', 'R']) {
      const states = readDict(widget.get('AP'))?.get(key);
      if (states && !states.isStream()) readDict(states)?.forEach((value, name) => names.add(name));
    }
    for (const key of ['AS', 'V', 'DV']) if (nameOf(widget.get(key))) names.add(nameOf(widget.get(key)));
  }
  return { names: [...names], widgets };
}

function renameState(pdfDoc, field, old) {
  const { names, widgets } = stateNames(field);
  let n = 1;
  while (names.includes(`Pilihan${n}`)) n++;
  const next = `Pilihan${n}`;
  const holders = [...widgets];
  for (let parent = readDict(field.get('Parent')), depth = 0; parent && depth < 20; parent = readDict(parent.get('Parent')), depth++) holders.push(parent);
  for (const holder of holders) {
    for (const key of ['AS', 'V', 'DV']) if (nameOf(holder.get(key)) === old) holder.put(key, pdfDoc.newName(next));
    for (const key of ['N', 'D', 'R']) {
      const entry = readDict(holder.get('AP'))?.get(key);
      const states = entry && !entry.isStream() ? readDict(entry) : null;
      if (!states || states.get(old).isNull()) continue;
      states.put(next, states.get(old));
      states.delete(old);
    }
  }
}

/**
 * Tanda tangan yang memuat teks sensitif (nama di sertifikat) dilepas. Capnya ikut dihapus: cap "ditandatangani secara
 * digital" tanpa tanda tangannya menyesatkan. `owner` = kolomnya, bila tanda tangan itu bukan objek tersendiri.
 */
function dropSignature(pdfDoc, id, owner = null) {
  const release = (field) => {
    field.delete('V');
    for (const widget of [field, ...arrayItems(field.get('Kids')).map(readDict)]) widget?.delete('AP');
  };
  const holders = owner ? [owner] : [];
  if (id) forEachDict(pdfDoc, (dict) => refNum(dict.get('V')) === id && holders.push(dict));
  holders.forEach(release);
  const root = getCatalog(pdfDoc);
  let signed = false;
  forEachField(pdfDoc, (field, type) => void (signed ||= type === 'Sig' && !field.get('V').isNull()));
  if (!signed) readDict(root.get('AcroForm'))?.delete('SigFlags');
  const rights = readDict(root.get('Perms'));
  if (['DocMDP', 'UR3', 'UR'].some((key) => refNum(rights?.get(key)) === id)) root.delete('Perms');
  if (id) pdfDoc.deleteObject(id);
}

// ---------------------------------------------------------------------------
// Form di luar isi halaman
// ---------------------------------------------------------------------------
/** Jalankan `fn(nomorHalaman, kamusHalaman)` pada halaman sementara yang hanya menggambar `ref`. */
function withFormPage(env, ref, fn) {
  const { pdfDoc } = env;
  const form = ref.resolve();
  const matrix = readNumbers(form.get('Matrix')) || IDENTITY;
  const [x0, y0, x1, y1] = readNumbers(form.get('BBox')) || [0, 0, 1000, 1000];
  const box = boundsOf([[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => transform(matrix, p)));
  const resources = pdfDoc.newDictionary();
  const xobjects = pdfDoc.newDictionary();
  xobjects.put('PSForm', ref);
  resources.put('XObject', xobjects);
  const media = [Math.floor(box[0]) - 20, Math.floor(box[1]) - 20, Math.ceil(box[2]) + 20, Math.ceil(box[3]) + 20];
  pdfDoc.insertPage(-1, pdfDoc.addPage(media, 0, resources, '/PSForm Do'));
  const index = pdfDoc.countPages() - 1;
  try {
    return fn(index, pdfDoc.findPage(index).resolve());
  } finally {
    pdfDoc.deletePage(index);
  }
}

/** Pola gambar (tiling) dibungkus sebagai form supaya bisa dibaca dengan cara yang sama. */
function patternAsForm(pdfDoc, ref) {
  const pattern = ref.resolve();
  const dict = pdfDoc.newDictionary();
  dict.put('Type', pdfDoc.newName('XObject'));
  dict.put('Subtype', pdfDoc.newName('Form'));
  for (const key of ['BBox', 'Resources']) if (!pattern.get(key).isNull()) dict.put(key, pattern.get(key));
  return pdfDoc.addStream(streamBytes(ref) || Buffer.alloc(0), dict);
}

const mayShowText = (bytes) => /T[jJ]|['"]|\bDo\b/.test((bytes || Buffer.alloc(0)).latin1Slice());
/** Petak pola yang bisa membawa keterangan: gambar, tulisan, form, gradasi, atau pola lain; bukan sekadar garis dan bidang. */
const carriesContent = (ref) => /T[jJ]|['"]|\b(?:Do|BI|sh)\b|\/[^\s/[\]()<>{}%]+\s+(?:scn|SCN)\b/.test((streamBytes(ref) || Buffer.alloc(0)).latin1Slice());

/** Form yang digambar halaman sementara setelah isinya dihapus, atau null bila seluruh isinya ikut hilang. */
function formLeft(pageObj) {
  const name = [...usedNames(readPageContent(pageObj)).XObject][0];
  const form = name ? readDict(readDict(pageObj.getInheritable('Resources'))?.get('XObject'))?.get(name) : null;
  return form?.isStream() ? form : null;
}

/**
 * Grup topeng tanpa isi di bawah `marks` (ruang halaman); `ctm` = matriks saat topengnya dipasang. Null bila tidak ada
 * yang berubah. Penghapus huruf MuPDF tidak masuk ke grup topeng, jadi grupnya dikerjakan sebagai halaman tersendiri.
 */
function eraseInMask(env, group, ctm, marks) {
  const inverse = invertMatrix(ctm);
  if (!inverse) return null;
  const inner = { ...env, lostImages: 0 };
  return withFormPage(env, group, (index, pageObj) => {
    const page = env.pdfDoc.loadPage(index);
    const toFitz = page.getTransform();
    destroyQuietly(page);
    erasePage(inner, index, marks.map((m) => ({ ...makeMark(m.ring.map((p) => transform(toFitz, transform(inverse, p)))), area: m.area })));
    env.lostImages += inner.lostImages;
    const left = formLeft(pageObj);
    if (left && refNum(left) === refNum(group)) return null;
    const resources = left?.resolve().get('Resources');
    return rewriteForm(env.pdfDoc, group, () => env.pdfDoc.newDictionary(), (content, own) => {
      if (resources && !resources.isNull()) resources.forEach((value, key) => own(true).put(key, value));
      return left ? streamBytes(left) || Buffer.from(' ') : Buffer.from(' ');
    });
  });
}

/** Salinan form tanpa teks sensitif, dengan kotak hitam di tempatnya. */
function redactedForm(env, ref, matcher) {
  return withFormPage(env, ref, (index, pageObj) => {
    const marks = findOnPage(env, index, matcher).found.flatMap((hit) => hit.marks);
    const { toUser } = erasePage(env, index, marks);
    let next = formLeft(pageObj);
    if (!next || refNum(next) === refNum(ref)) {
      next = rewriteForm(env.pdfDoc, ref, () => env.pdfDoc.newDictionary(), () => Buffer.from(' '));
    }
    const inverse = invertMatrix(readNumbers(next.resolve().get('Matrix')) || IDENTITY);
    if (inverse && marks.length) {
      const boxes = marks.map(({ ring }) => `${ringPath(ring.map((p) => transform(toUser, p)))} f`).join('\n');
      next.writeStream(Buffer.concat([Buffer.from('q\n'), streamBytes(next) || Buffer.alloc(0), Buffer.from(`\nQ\nq ${inverse.map(core.num).join(' ')} cm 0 g\n${boxes}\nQ\n`)]));
    }
    if (refNum(ref)) env.retired.add(refNum(ref));
    return next;
  });
}

const ringPath = (ring) => `${ring.map(([x, y], i) => `${core.num(x)} ${core.num(y)} ${i ? 'l' : 'm'}`).join(' ')} h`;

// ---------------------------------------------------------------------------
// Teks pengganti di dalam content stream
// ---------------------------------------------------------------------------
const unicodeString = (text) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);

/** Ubah string di tanda isi (BDC/DP), mis. ActualText. `edit(kunci, teks, letak)` → teks baru, atau null untuk membuangnya. */
function editTagStrings(pdfDoc, bytes, edit) {
  if (!['ActualText', '/Alt', '/E', '/T'].some((key) => bytes.includes(key))) return null;
  const editor = new StreamEditor(bytes);
  eachOperator(bytes, (op) => {
    if ((op.op !== 'BDC' && op.op !== 'DP') || op.args[1]?.type !== '<<') return;
    const [map, end] = parsePdfValue(bytes, op.args[1].start);
    let changed = false;
    for (const [key, value] of [...map]) {
      if (!Buffer.isBuffer(value) || TECHNICAL_KEYS.has(key)) continue;
      const text = pdfDoc.newByteString(value).asString();
      const next = edit(key, text, op.start);
      if (next === text) continue;
      changed = true;
      if (next === null) map.delete(key);
      else map.set(key, unicodeString(next));
    }
    if (changed) editor.replace(op.args[1].start, end, writePdfValue(map, hexString));
  });
  return editor.changed ? editor.finish() : null;
}

// ---------------------------------------------------------------------------
// Penelusuran
// ---------------------------------------------------------------------------
/**
 * Semua temuan di luar isi halaman: { items: [{ source, text, before, after, label, pageIndex, clean }], unread }.
 * clean() membuang temuan itu dari dokumen. `notes` = akibat yang perlu diketahui pengguna.
 */
async function findElsewhere(env, matcher, depth = 0) {
  const { pdfDoc } = env;
  const items = [];
  const unread = [];
  const root = getCatalog(pdfDoc);
  const { reached } = reachableObjects(pdfDoc, env.detached);
  const infoId = refNum(pdfDoc.getTrailer().get('Info'));
  const cryptId = refNum(pdfDoc.getTrailer().get('Encrypt'));
  const pageOf = new Map();
  core.forEachPageObject(pdfDoc, (page, index) => forEachAnnot(page, (annot, ref) => refNum(ref) && pageOf.set(refNum(ref), index)));

  const add = (source, hits, clean, { id = 0, note = '', page = null } = {}) => {
    hits.forEach((hit, i) => {
      items.push({ source, label: hit.label, text: hit.text, before: hit.before || '', after: hit.after || '', pageIndex: pageOf.has(id) ? pageOf.get(id) : page, clean: i ? null : clean, note: i ? '' : note });
    });
  };

  // String di semua kamus
  const treeArrays = new Set(); // larik Names/Limits yang berdiri sebagai objek sendiri
  forEachDict(pdfDoc, (dict) => ['Names', 'Limits'].forEach((key) => refNum(dict.get(key)) && treeArrays.add(refNum(dict.get(key)))));
  const visit = (holder, key, value, chain, path, id) => {
    if (TECHNICAL_KEYS.has(key) || chain.some((d) => d.isDictionary() && TECHNICAL_TYPES.has(nameOf(d.get('Type'))))) return;
    // Nama di pohon nama dan tujuan tautan diganti bersamaan di bawah, supaya tautannya tidak putus.
    if (holder.isArray() && (['Names', 'Limits'].includes(path[0]) || (!path.length && treeArrays.has(id)))) return;
    if ((key === 'Dest' || key === 'D') && destNames.has(value.asString())) return;
    const source = id === infoId || path[0] === 'Info' ? 'metadata' : sourceOf(chain, key);
    if (source === 'signature' && key === 'Contents') return; // diperiksa sebagai data biner di bawah
    const text = value.asString();
    if (!text) return;
    if (key === 'RC' || key === 'RV') {
      const { hits } = findInMarkup(text, matcher);
      if (hits.length) add(source, hits, () => holder.delete(key), { id });
      return;
    }
    let hits = matcher.find(text);
    let masked = () => matcher.mask(text);
    if (!hits.length && source === 'link') {
      // Alamat tautan bisa menyandikan spasi dan aksen: "?nama=Budi%20Santoso".
      const plain = decodeUrl(text);
      hits = plain === text ? [] : matcher.find(plain);
      masked = () => matcher.mask(plain);
    }
    if (!hits.length) return;
    if (source === 'javascript') add(source, hits, () => holder.put(key, pdfDoc.newString('')), { id, note: 'Skrip JavaScript yang memuat teks itu dikosongkan.' });
    else if (source === 'signature') add(source, hits, () => dropSignature(pdfDoc, chain.length > 1 ? 0 : id, chain[1]), { id, note: SIGNATURE_NOTE });
    else add(source, hits, () => holder.put(key, pdfDoc.newString(masked())), { id });
  };
  const destNames = new Set(readNameTree(readDict(root.get('Names'))?.get('Dests')).map((e) => stringOf(e.key)));
  const info = pdfDoc.getTrailer().get('Info');
  if (!infoId && readDict(info)) forEachString(readDict(info), (holder, key, value, chain, path) => visit(holder, key, value, chain, [...path, 'Info'], 0));
  if (env.detached && !refNum(env.detached) && readDict(env.detached)) forEachString(env.detached, (holder, key, value, chain, path) => visit(holder, key, value, chain, path, 0));
  forEachObject(pdfDoc, (obj, n) => {
    if (!reached.has(n) || n === cryptId) return;
    forEachString(obj, (holder, key, value, chain, path) => visit(holder, key, value, chain, path, n));
    if (!obj.isDictionary() || obj.get('ByteRange').isNull() || !obj.get('Contents').isString()) return;
    const hits = findInBinary(Buffer.from(obj.get('Contents').asByteString()), matcher);
    if (hits.length) add('signature', hits, () => dropSignature(pdfDoc, n), { id: n, note: SIGNATURE_NOTE });
  });

  // Nama kunci di properti dokumen
  for (const dict of [readDict(info), readDict(root.get('Info'))]) {
    const keys = [];
    dict?.forEach((value, key) => keys.push(key));
    for (const key of keys) if (!STANDARD_INFO_KEYS.has(key) && matcher.has(key)) add('metadata', matcher.find(key), () => dict.delete(key));
  }

  // Pohon nama
  const kinds = [];
  readDict(root.get('Names'))?.forEach((value, key) => kinds.push(key));
  for (const kind of kinds) {
    const hits = readNameTree(readDict(root.get('Names')).get(kind)).flatMap((e) => matcher.find(stringOf(e.key)));
    if (hits.length) add({ EmbeddedFiles: 'attachment', JavaScript: 'javascript' }[kind] || 'name', hits, () => renameTree(pdfDoc, kind, matcher));
  }
  const oldNames = [];
  readDict(root.get('Dests'))?.forEach((value, key) => oldNames.push(...matcher.find(key)));
  if (oldNames.length) add('name', oldNames, () => renameOldDests(pdfDoc, matcher));
  const seenFields = new Set();
  forEachField(pdfDoc, (field, type, ref) => {
    if (type !== 'Btn' || seenFields.has(refNum(ref))) return;
    seenFields.add(refNum(ref));
    for (const name of stateNames(field).names) {
      const hits = matcher.find(name);
      if (hits.length) add('field', hits, () => renameState(pdfDoc, field, name), { id: refNum(ref) });
    }
  });

  // Lampiran
  const specs = [];
  forEachObject(pdfDoc, (obj, n, ref) => {
    if (reached.has(n) && obj.isDictionary() && readDict(obj.get('EF'))) specs.push(ref);
  });
  for (const ref of specs) {
    const { fileName, read } = core.readFileSpec(ref);
    let result = { hits: [], unread: true };
    try {
      const bytes = read();
      if (bytes) result = await findInAttachment(env, fileName, bytes, matcher, depth);
    } catch {
      // lampiran rusak: sama seperti yang tidak bisa diperiksa
    }
    if (result.hits.length) add('attachment', result.hits.slice(0, 1), () => dropAttachment(pdfDoc, ref), { note: `Lampiran "${matcher.mask(fileName)}" memuat teks itu dan ikut dihapus.` });
    else if (result.unread) unread.push(fileName);
  }

  // Stream
  const roles = new Map();
  const note = (ref, role) => refNum(ref) && roles.set(refNum(ref), role);
  const appearances = new Map(); // nomor objek → { ref, owners: [[kamus, kunci]], source, id }
  core.forEachPageObject(pdfDoc, (page) => {
    const contents = page.get('Contents');
    (readArray(contents) ? arrayItems(contents) : [contents]).forEach((ref) => note(ref, 'content'));
    forEachAnnot(page, (annot, annotRef) => {
      forEachAnnotAppearance(annot, (stream, owner, key) => {
        const id = refNum(stream);
        if (!id) return;
        if (!appearances.has(id)) appearances.set(id, { ref: stream, owners: [], source: sourceOf([annot], ''), id: refNum(annotRef) });
        appearances.get(id).owners.push([owner, key]);
      });
    });
  });
  xfaParts(pdfDoc).forEach((ref) => note(ref, 'xfa'));
  forEachObject(pdfDoc, (obj) => {
    walkDirect(obj, (holder) => {
      if (holder.isArray()) {
        if (['ICCBased', 'Indexed', 'Separation', 'DeviceN'].includes(nameOf(holder.get(0)))) arrayItems(holder).forEach((item) => note(item, 'skip'));
        return;
      }
      holder.forEach((value, key) => {
        if (!value.isIndirect()) return;
        if (TECHNICAL_STREAMS.has(key)) note(value, 'skip');
        else if (key === 'JS') note(value, 'script');
        else if (key === 'Metadata') note(value, 'xmp');
      });
      for (const key of ['EF', 'CharProcs']) readDict(holder.get(key))?.forEach((value) => note(value, 'skip'));
    });
  });

  const drawn = new Set();
  const inAnnots = new Set();
  const usedOn = new Map(); // pola dan topeng → halaman pertama yang memakainya
  const memos = [new Map(), new Map(), new Map()];
  core.forEachPageObject(pdfDoc, (page, index) => {
    drawnObjects(page, memos[0], { annots: false, nested: false }).forEach((n) => drawn.add(n));
    drawnObjects(page, memos[1], { nested: false }).forEach((n) => inAnnots.add(n));
    drawnObjects(page, memos[2], { annots: false }).forEach((n) => usedOn.has(n) || usedOn.set(n, index));
  });
  forEachCodedImage(pdfDoc, (ref, dict, clean, kind) => {
    if (!clean?.notes.length || !reached.has(refNum(ref))) return;
    const hits = findInBinary(Buffer.concat(clean.notes), matcher);
    if (hits.length) add('metadata', hits, () => writeCodedImage(pdfDoc, ref, dict, clean.data, kind), { page: usedOn.get(refNum(ref)), note: 'Keterangan foto (EXIF, XMP) yang memuat teks itu dihapus.' });
  });

  const streams = [];
  forEachObject(pdfDoc, (obj, n, ref) => {
    if (reached.has(n) && ref.isStream()) streams.push([n, ref]);
  });
  for (const [n, ref] of streams) {
    const dict = ref.resolve();
    const form = nameOf(dict.get('Subtype')) === 'Form';
    const pattern = dict.get('PatternType').isNumber() && dict.get('PatternType').asNumber() === 1;
    const role = roles.get(n) || (form || pattern ? 'form' : 'data');
    if (role === 'skip' || nameOf(dict.get('Subtype')) === 'Image' || ['EmbeddedFile', 'XRef', 'ObjStm', 'CMap'].includes(nameOf(dict.get('Type')))) continue;
    if (['FunctionType', 'ShadingType', 'HalftoneType'].some((key) => !dict.get(key).isNull())) continue;
    const bytes = streamBytes(ref);
    if (!bytes) continue;

    if (role === 'content' || role === 'form') {
      const hits = [];
      editTagStrings(pdfDoc, bytes, (key, text) => {
        hits.push(...matcher.find(text));
        return text;
      });
      if (hits.length) add('alt', hits, () => ref.writeStream(editTagStrings(pdfDoc, streamBytes(ref), (key, text) => matcher.mask(text)) || bytes));
      if (role === 'content' || drawn.has(n) || !mayShowText(bytes)) continue;
      const appearance = appearances.get(n);
      if (!appearance && inAnnots.has(n)) continue; // bagian dari tampilan anotasi lain, diperiksa dari sana
      const target = pattern && !form ? patternAsForm(pdfDoc, ref) : ref;
      const { found } = withFormPage(env, target, (index) => findOnPage(env, index, matcher));
      if (!found.length) continue;
      const clean = () => {
        const next = redactedForm(env, pattern && !form ? patternAsForm(pdfDoc, ref) : ref, matcher);
        if (appearance) appearance.owners.forEach(([owner, key]) => owner.put(key, next));
        else {
          ref.writeStream(streamBytes(next) || Buffer.alloc(0));
          if (!next.resolve().get('Resources').isNull()) ref.put('Resources', next.resolve().get('Resources'));
        }
      };
      add(appearance ? appearance.source : 'drawing', found, clean, { id: appearance?.id || 0, page: usedOn.get(n) });
      continue;
    }

    const text = role === 'xmp' ? decodeXml(bytes) : decodeText(bytes);
    if (text === null) {
      const hits = findInBinary(bytes, matcher);
      if (hits.length) add('other', hits, () => ref.writeStream(Buffer.alloc(0)), { note: 'Data internal yang memuat teks itu dikosongkan.' });
      continue;
    }
    if (role === 'script') {
      const hits = matcher.find(text);
      if (hits.length) add('javascript', hits, () => ref.writeStream(Buffer.alloc(0)), { note: 'Skrip JavaScript yang memuat teks itu dikosongkan.' });
      continue;
    }
    const { hits, split } = findInMarkup(text, matcher, role !== 'xmp');
    if (!hits.length) continue;
    const write = (value) => ref.writeStream(Buffer.from(value, 'utf8'));
    if (split) add(role === 'xfa' ? 'field' : role === 'xmp' ? 'metadata' : 'other', hits, () => write(''), { note: 'Data XML yang memuat teks itu dikosongkan, karena katanya terpecah oleh format.' });
    else add(role === 'xfa' ? 'field' : role === 'xmp' ? 'metadata' : 'other', hits, () => write(mapMarkup(text, (part) => matcher.mask(part))));
  }
  return { items, unread };
}

function decodeUrl(url) {
  try {
    return decodeURIComponent(url.replace(/\+/g, ' '));
  } catch {
    return url;
  }
}

/**
 * Bersihkan semua temuan, atau hanya yang jenisnya `only`. Tautan yang alamatnya disensor dibuang karena tidak lagi
 * menuju ke mana pun.
 */
async function cleanElsewhere(env, matcher, warnings, only = null) {
  const { pdfDoc } = env;
  const all = await findElsewhere(env, matcher);
  const items = all.items.filter((item) => !only || item.source === only);
  const unread = only ? [] : all.unread;
  // Lampiran dan tanda tangan terakhir: membuangnya menghapus objek yang stringnya masih dirujuk temuan lain.
  const last = ({ source }) => Number(source === 'attachment' || source === 'signature');
  for (const { clean, note } of [...items].sort((a, b) => last(a) - last(b))) {
    clean?.();
    if (note) warnings.push(note);
  }
  const dead = (action) => stringOf(readDict(action)?.get('URI')).includes(MASK);
  let links = 0;
  core.forEachPageObject(pdfDoc, (page) => {
    links += dropAnnots(pdfDoc, page, (annot) => nameOf(annot.get('Subtype')) === 'Link' && dead(annot.get('A')));
  });
  forEachDict(pdfDoc, (dict) => {
    if (dead(dict.get('A'))) dict.delete('A');
  });
  if (links) warnings.push(`${plural(links, 'tautan')} yang alamatnya memuat teks itu ikut dihapus.`);
  if (unread.length) warnings.push(`Isi lampiran ini tidak bisa diperiksa: ${unread.map((name) => `"${matcher.mask(name)}"`).join(', ')}. Buka dan periksa sendiri, atau hapus lampirannya.`);
  return items;
}

// ============================================================================
// 13. SENSOR PERMANEN
//
// Urutannya: cari semua temuan, hapus isi di bawah tiap tanda (huruf, piksel gambar, garis, teks pengganti), bersihkan
// tempat lain, gambar kotak penutup, tulis ulang file, lalu buka hasilnya dan buktikan tidak ada yang tersisa.
// ============================================================================
const AREA_OVERLAP = 0.2; // huruf yang tertutup area buatan pengguna sebanyak ini ikut dihapus

const ringArea = (ring) => Math.abs(ring.reduce((sum, [x, y], i) => sum + x * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * y, 0)) / 2;

/** Luas bagian `ring` yang berada di dalam tanda. */
function sharedArea(ring, mark) {
  if (!boxesTouch(boundsOf(ring), mark.box)) return 0;
  let rest = ring;
  for (let i = 0; i < mark.ring.length && rest.length > 2; i++) rest = clipRing(rest, mark.ring[i], mark.ring[(i + 1) % mark.ring.length], 1);
  return rest.length > 2 ? ringArea(rest) : 0;
}

/** Badan huruf tanpa ruang kosong di atas dan bawahnya, supaya area yang menyerempet baris tetangga tidak menghapusnya. */
function glyphBody({ corners: [bl, br, tr, tl] }) {
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  return [mix(bl, tl, 0.2), mix(br, tr, 0.2), mix(br, tr, 0.8), mix(bl, tl, 0.8)];
}

function underMarks(glyphs, marks) {
  return glyphs.filter((g) =>
    marks.some((m) => {
      if (!boxesTouch(m.box, g.box)) return false;
      if (insideMark(m, centerOf(g.box))) return true;
      const body = m.area ? glyphBody(g) : null;
      return Boolean(body) && sharedArea(body, m) >= AREA_OVERLAP * ringArea(body);
    })
  );
}

// ---------------------------------------------------------------------------
// Menghapus isi di bawah tanda
// ---------------------------------------------------------------------------
/** Buang teks pengganti untuk huruf yang akan dihapus. Mengembalikan huruf tambahan yang harus ikut hilang, yaitu bila satu teks pengganti mewakili beberapa huruf. */
function dropTagText(env, pageObj, scan, targets, keys) {
  const walk = { ...newWalk(NO_LAYERS), spans: [] };
  const shared = readDict(pageObj.getInheritable('Resources')) || env.pdfDoc.newDictionary();
  hideCodes(env, readPageContent(pageObj), () => shared, walk, pageObj);
  if (!walk.spans.length) return [];
  // Bila kode di content stream tidak bisa dicocokkan dengan huruf di layar, semua teks pengganti di halaman ini dibuang.
  const exact = walk.exact && walk.count === scan.total;
  const before = new Int32Array(scan.total + 1);
  for (const g of targets) before[g.index + 1] = 1;
  for (let i = 0; i < scan.total; i++) before[i + 1] += before[i];
  const hits = (first, last) => !exact || before[last] > before[first];

  const extra = new Set();
  for (const { first, last, actual } of walk.spans) {
    if (exact && actual !== null && hits(first, last) && [...actual].length !== last - first) for (let i = first; i < last; i++) extra.add(i);
  }
  const strip = { hits, cut: keys, empty: keys };
  rewritePage(env, pageObj, (bytes, resources) => hideCodes(env, bytes, resources, { ...newWalk(NO_LAYERS), strip }, pageObj));
  return scan.glyphs.filter((g) => extra.has(g.index));
}

/** Kotak tambahan untuk huruf yang ikut dihapus di luar tanda semula, satu per deret huruf yang bersebelahan. */
function marksAround(glyphs) {
  const runs = [];
  for (const g of glyphs) {
    const run = runs[runs.length - 1];
    const prev = run?.[run.length - 1];
    if (prev && g.index === prev.index + 1 && Math.hypot(g.corners[0][0] - prev.corners[1][0], g.corners[0][1] - prev.corners[1][1]) < g.size * 0.6) run.push(g);
    else runs.push([g]);
  }
  const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  return runs.map((run) => {
    const [bl, , , tl] = run[0].corners;
    const [, br, tr] = run[run.length - 1].corners;
    return { ...makeMark([mix(bl, tl, 0.03), mix(br, tr, 0.03), mix(br, tr, 0.86), mix(bl, tl, 0.86)]), angle: Math.atan2(bl[1] - br[1], br[0] - bl[0]) };
  });
}

/**
 * Hapus huruf, piksel gambar, dan garis di bawah `marks` (ruang tampilan MuPDF) pada satu halaman. Bila huruf di
 * sekitarnya terpaksa ikut hilang, tandanya ditambahkan ke `marks` supaya tidak ada yang lenyap tanpa bekas.
 */
function erasePage(env, index, marks) {
  const { mupdf, pdfDoc } = env;
  const pageObj = pdfDoc.findPage(index).resolve();
  let toUser = null;
  const read = () => {
    const page = pdfDoc.loadPage(index);
    try {
      toUser = mupdf.Matrix.invert(page.getTransform());
      return collectPage(mupdf, page);
    } finally {
      destroyQuietly(page);
    }
  };
  const scan = read();
  const areas = marks.some((m) => m.area);
  const keys = areas ? [...TAG_TEXT, 'T'] : ['ActualText', 'E'];
  let targets = underMarks(scan.glyphs, marks);
  const extra = targets.length ? dropTagText(env, pageObj, scan, targets, keys) : [];
  const removed = targets.length;
  if (extra.length) {
    const open = extra.filter((g) => g.text.trim() && !marks.some((m) => insideMark(m, centerOf(g.box))));
    if (open.length) marks.push(...marksAround(extra));
    targets = [...new Set([...targets, ...extra])].sort((a, b) => a.index - b.index);
  }
  for (let attempt = 0; targets.length; attempt++) {
    if (attempt === 3) throw new SecurityError('REDACTION_INCOMPLETE', `Sebagian teks di halaman ${index + 1} tidak bisa dihapus, jadi file tidak disimpan. Ubah halaman itu menjadi gambar, lalu sensor lagi.`);
    const full = ({ corners: [bl, br, tr, tl] }) => [...tl, ...tr, ...bl, ...br];
    removeGlyphs(env, index, attempt === 0 ? quadsFor(targets) : targets.map((g) => (attempt === 1 ? thinQuad(g.corners) : full(g))));
    targets = underMarks(read().glyphs, marks);
  }
  env.strip = areas ? { cut: keys, empty: keys } : null;
  eraseOnPage(env, pageObj, marks.map((m) => ({ ...makeMark(m.ring.map((p) => transform(toUser, p))), area: m.area })));
  env.strip = null;
  return { toUser, removed };
}

/** Hapus huruf tak terlihat di bawah tanda tanpa menyentuh huruf, gambar, atau garis lain di tempat yang sama. */
function eraseHidden(env, index, marks) {
  const pageObj = env.pdfDoc.findPage(index).resolve();
  const page = env.pdfDoc.loadPage(index);
  let scan = null;
  try {
    scan = scanWithLayers(env, page, pageObj, index);
  } finally {
    destroyQuietly(page);
  }
  // Per deret huruf, supaya huruf yang kebetulan sama dengan tulisan di atasnya tidak tertinggal.
  const runs = [];
  for (const g of glyphsUnder(scan.glyphs, marks)) {
    const run = runs[runs.length - 1];
    if (run && g.index - run[run.length - 1].index <= 2) run.push(g);
    else runs.push([g]);
  }
  const chosen = runs.flatMap((run) => {
    const letters = run.filter((g) => g.text.trim());
    return isCovered(letters.filter((g) => !g.outside)) ? run : run.filter((g) => g.hidden || g.outside);
  });
  if (!chosen.length) return;
  dropTagText(env, pageObj, scan, chosen, ['ActualText', 'E']);
  if (dropGlyphs(env, index, scan, chosen, NO_LAYERS)) erasePage(env, index, marks);
}

/** Anotasi di bawah tanda. Tautan selalu dibuang; yang lain hanya di bawah area yang digambar pengguna, dan isinya dicatat di `texts`. */
function dropCoveredAnnots(env, index, marks, texts) {
  const { pdfDoc } = env;
  const page = pdfDoc.loadPage(index);
  const toFitz = page.getTransform();
  destroyQuietly(page);
  const dropped = { link: 0, field: 0, comment: 0 };
  dropAnnots(pdfDoc, pdfDoc.findPage(index).resolve(), (annot) => {
    const subtype = nameOf(annot.get('Subtype'));
    const rect = readNumbers(annot.get('Rect'));
    if (subtype === 'Popup' || rect?.length !== 4) return false;
    const { ring, box } = makeMark([[rect[0], rect[1]], [rect[2], rect[1]], [rect[2], rect[3]], [rect[0], rect[3]]].map((p) => transform(toFitz, p)));
    const limit = subtype === 'Link' ? 0.25 : 0.05;
    const hit = marks.some((m) => {
      if (subtype !== 'Link' && !m.area) return false;
      const shared = sharedArea(ring, m);
      return shared > limit * ringArea(ring) || shared > limit * ringArea(m.ring) || (ringArea(ring) < 0.01 && insideMark(m, centerOf(box)));
    });
    if (hit) dropped[subtype === 'Link' ? 'link' : subtype === 'Widget' ? 'field' : 'comment']++;
    if (hit && subtype !== 'Link') linesOfAnnot(pdfDoc, annot).forEach((text) => texts.add(text));
    return hit;
  });
  if (dropped.field) pruneFields(pdfDoc);
  return dropped;
}

/** Buang rujukan ke kolom formulir yang objeknya sudah dihapus. */
function pruneFields(pdfDoc) {
  const form = readDict(getCatalog(pdfDoc).get('AcroForm'));
  if (!form) return;
  const toArray = (items) => {
    const list = pdfDoc.newArray();
    items.forEach((item) => list.push(item));
    return list;
  };
  const isAlive = (ref, depth = 0) => {
    const field = readDict(ref);
    if (!field || depth > 40) return false;
    const kids = readArray(field.get('Kids'));
    if (!kids) return true;
    const keep = arrayItems(kids).filter((kid) => isAlive(kid, depth + 1));
    if (keep.length && keep.length < kids.length) field.put('Kids', toArray(keep));
    return keep.length > 0;
  };
  for (const key of ['Fields', 'CO']) {
    const list = readArray(form.get(key));
    if (list) form.put(key, toArray(arrayItems(list).filter((ref) => isAlive(ref))));
  }
}

/** Kosongkan satu halaman: isi, gambar, anotasi, kolom formulir, dan teks penggantinya. */
function blankPage(env, index, texts) {
  const { pdfDoc } = env;
  let fields = 0;
  const page = pdfDoc.loadPage(index);
  try {
    linesOfGlyphs(collectPage(env.mupdf, page).glyphs).forEach((text) => texts.add(text));
  } finally {
    destroyQuietly(page);
  }
  const pageObj = pdfDoc.findPage(index).resolve();
  const walk = { ...newWalk(NO_LAYERS), spans: [] };
  const shared = readDict(pageObj.getInheritable('Resources')) || pdfDoc.newDictionary();
  hideCodes(env, readPageContent(pageObj), () => shared, walk, pageObj);
  for (const { holder, mcid } of walk.spans) if (mcid >= 0) dropElementText(structElement(pdfDoc, holder, mcid), [...TAG_TEXT, 'T']);
  drawnObjects(pageObj).forEach((id) => env.retired.add(id));
  dropAnnots(pdfDoc, pageObj, (annot) => {
    linesOfAnnot(pdfDoc, annot).forEach((text) => texts.add(text));
    if (nameOf(annot.get('Subtype')) === 'Widget') fields++;
    return true;
  });
  pruneFields(pdfDoc);
  pageObj.put('Resources', pdfDoc.newDictionary());
  pageObj.put('Contents', pdfDoc.addStream(' ', {}));
  for (const key of ['Metadata', 'AA', 'B', 'AF']) pageObj.delete(key);
  return fields;
}

// ---------------------------------------------------------------------------
// Kotak penutup
// ---------------------------------------------------------------------------
function countGlyphs({ mupdf, pdfDoc }, index) {
  const page = pdfDoc.loadPage(index);
  try {
    return runContents(mupdf, page, mupdf.Matrix.identity, null, { onText: () => undefined });
  } finally {
    destroyQuietly(page);
  }
}

/** Gambar kotak (dan teks penutup) di atas isi halaman. Mengembalikan jumlah huruf penutup dan kotak yang terlalu kecil untuknya. */
function coverMarks(env, painter, index, marks, { fill, overlayText }) {
  const { mupdf, pdfDoc } = env;
  if (!fill && !overlayText) return { glyphs: 0, boxes: 0, tooSmall: 0 };
  const before = overlayText ? countGlyphs(env, index) : 0;
  const pageObj = pdfDoc.findPage(index).resolve();
  const page = pdfDoc.loadPage(index);
  let frame = null;
  let toUser = null;
  try {
    frame = core.getPageFrame(mupdf, page);
    toUser = mupdf.Matrix.invert(page.getTransform());
  } finally {
    destroyQuietly(page);
  }
  const ops = [];
  if (fill) ops.push(`${fill.map(core.num).join(' ')} rg`, ...marks.map(({ ring }) => `${ringPath(ring.map((p) => transform(toUser, p)))} f`));
  let tooSmall = 0;
  if (overlayText) {
    const light = !fill || 0.299 * fill[0] + 0.587 * fill[1] + 0.114 * fill[2] > 0.55;
    const unit = painter.layout(overlayText, { family: 'Helvetica', bold: true, size: 1 }).width || 1;
    const texts = [];
    for (const { ring, angle = 0 } of marks) {
      const u = [Math.cos(angle), -Math.sin(angle)];
      const up = [u[1], -u[0]];
      const along = ring.map((p) => p[0] * u[0] + p[1] * u[1]);
      const across = ring.map((p) => p[0] * up[0] + p[1] * up[1]);
      const [w, h] = [Math.max(...along) - Math.min(...along), Math.max(...across) - Math.min(...across)];
      const size = Math.min(h * 0.72, (w * 0.92) / unit, 36);
      if (size < 3.5) {
        tooSmall++;
        continue;
      }
      const line = painter.layout(overlayText, { family: 'Helvetica', bold: true, size });
      const s = (Math.max(...along) + Math.min(...along)) / 2 - line.width / 2;
      const t = (Math.max(...across) + Math.min(...across)) / 2 - size * 0.35;
      const [x, y] = [u[0] * s + up[0] * t, u[1] * s + up[1] * t];
      texts.push(painter.ops(pageObj, line, { x: x - frame.bounds[0], y: frame.bounds[3] - y, color: light ? '#000000' : '#ffffff', angleDeg: (angle * 180) / Math.PI }));
    }
    if (texts.length) ops.push(`q ${frame.cm}`, ...texts, 'Q');
  }
  core.appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
  return { glyphs: overlayText ? countGlyphs(env, index) - before : 0, boxes: fill ? marks.length : 0, tooSmall };
}

// ---------------------------------------------------------------------------
// Pembuktian
// ---------------------------------------------------------------------------
/**
 * Apakah masih ada gambar yang terbaca di bawah tanda. Tiap gambar dilukis sendirian di lembar putih; sisa yang polos bukan
 * isi. Hanya bagian di dalam batas klipnya yang dinilai: bagian lain tidak pernah tampak di halaman.
 */
function pictureLeft(mupdf, page, scan, marks) {
  const { bounds } = scan;
  for (const im of scan.images) {
    const seen = im.view ? [Math.max(im.box[0], im.view[0]), Math.max(im.box[1], im.view[1]), Math.min(im.box[2], im.view[2]), Math.min(im.box[3], im.view[3])] : im.box;
    const near = marks.filter((m) => boxesTouch(m.box, seen));
    if (!near.length) continue;
    const scale = clamp(Math.min(1 / im.grain, Math.sqrt(4e6 / Math.max(1, (bounds[2] - bounds[0]) * (bounds[3] - bounds[1])))), 0.1, 4);
    const slack = Math.max(1.5 / scale, 9 * im.grain); // pikselnya bercampur di garis potong, dan JPEG merembes satu blok
    let order = 0;
    const picture = drawPage(mupdf, bounds, scale, (device) => runContents(mupdf, page, mupdf.Matrix.scale(scale, scale), null, {
      onText: () => void order++,
      onPaint(call, args) {
        order++;
        if (order === im.order) device[call](...args);
      },
    }));
    try {
      const [px0, py0, px1, py1] = pixelFrame(bounds, scale);
      const [data, stride] = [picture.getPixels(), picture.getStride()];
      for (const mark of near) {
        const low = [255, 255, 255];
        const high = [0, 0, 0];
        for (let y = Math.max(py0, Math.floor(Math.max(mark.box[1], seen[1]) * scale)); y < Math.min(py1, Math.ceil(Math.min(mark.box[3], seen[3]) * scale)); y++) {
          for (let x = Math.max(px0, Math.floor(Math.max(mark.box[0], seen[0]) * scale)); x < Math.min(px1, Math.ceil(Math.min(mark.box[2], seen[2]) * scale)); x++) {
            if (!insideMark(mark, [(x + 0.5) / scale, (y + 0.5) / scale], -slack) || !insideMark(im.ring, [(x + 0.5) / scale, (y + 0.5) / scale], -slack)) continue;
            const at = (y - py0) * stride + (x - px0) * 3;
            for (let k = 0; k < 3; k++) {
              low[k] = Math.min(low[k], data[at + k]);
              high[k] = Math.max(high[k], data[at + k]);
            }
          }
        }
        if (low.some((v, k) => high[k] - v > 64)) return true;
      }
    } finally {
      destroyQuietly(picture);
    }
  }
  return false;
}

const SHAPE_SLACK = 0.25; // pt; jarak dari tepi tanda yang belum dianggap masuk, karena garis potongnya tepat di tepi itu

/** Subpath sebuah Path MuPDF di ruang halaman, dengan kurva yang belum diluruskan. */
function subpathsOf(path, ctm) {
  const subs = [];
  const begin = (p) => subs.push({ segments: [[p]], closed: false });
  const add = (...points) => {
    const last = subs[subs.length - 1];
    if (last?.closed) begin(last.segments[0][0]);
    subs[subs.length - 1]?.segments.push(points.map((p) => transform(ctm, p)));
  };
  path.walk({
    moveTo: (x, y) => begin(transform(ctm, [x, y])),
    lineTo: (x, y) => add([x, y]),
    curveTo: (x1, y1, x2, y2, x3, y3) => add([x1, y1], [x2, y2], [x3, y3]),
    closePath() {
      if (subs.length) subs[subs.length - 1].closed = true;
    },
  });
  return subs;
}

/** Apakah titik `p` di dalam bidang yang dibatasi `rings`. */
function insideRings(rings, p, evenOdd) {
  let turns = 0;
  for (const ring of rings) {
    for (let i = 0; i < ring.length; i++) {
      const [a, b] = [ring[i], ring[(i + 1) % ring.length]];
      if (a[1] <= p[1] !== b[1] <= p[1] && a[0] + ((p[1] - a[1]) / (b[1] - a[1])) * (b[0] - a[0]) > p[0]) turns += a[1] < b[1] ? 1 : -1;
    }
  }
  return evenOdd ? turns % 2 !== 0 : turns !== 0;
}

/**
 * Apakah masih ada bidang, garis, atau gradasi yang terbaca di bawah tanda. Dinilai dari apa yang digambar MuPDF, bukan dari
 * isi file, supaya bentuk yang terlewat saat menghapus tetap ketahuan. Bidang polos yang semua tepinya di luar tanda boleh
 * tersisa. `boxes` = jumlah kotak penutup, yang selalu digambar paling akhir.
 */
function shapeLeft(mupdf, page, marks, boxes) {
  const left = []; // { fill: nomor urut bidang, box }
  const clips = []; // { crosses, covers, frame }; tanpa `crosses` = klip dari huruf, gambar, atau topeng, dengan batasnya bila diketahui
  let fills = 0;
  let fresh = 0; // bentuk sejak huruf terakhir
  const relate = (path, ctm, filled, evenOdd) => {
    const box = path.getBounds(null, ctm);
    const near = marks.filter((m) => boxesTouch(m.box, [box[0] - 0.01, box[1] - 0.01, box[2] + 0.01, box[3] + 0.01]));
    if (!near.length || !invertMatrix(ctm)) return { box, crosses: [], covers: [], frame: false };
    const subs = subpathsOf(path, ctm);
    const lines = subs.map((sub) => ({ points: flattenSubpath(sub), closed: filled || sub.closed }));
    const crosses = near.filter((m) => lines.some((l) => l.points.length > 1 && crossesMark(l.points, l.closed, m, SHAPE_SLACK)));
    const covers = filled ? near.filter((m) => !crosses.includes(m) && insideRings(lines.map((l) => l.points), centerOf(m.box), evenOdd)) : [];
    return { box, crosses, covers, frame: subs.length === 1 && subs[0].segments.length <= 5 && subs[0].segments.every((seg) => seg.length === 1) };
  };
  // Klip huruf dan klip topeng hanya diketahui batasnya: di luar batas itu tidak ada yang tampak.
  const visible = (m) => clips.every((clip) => (clip.crosses ? clip.crosses.includes(m) || clip.covers.includes(m) : !clip.box || boxesTouch(clip.box, m.box)));
  const shaped = (m, any = true) => clips.some((clip) => clip.crosses?.includes(m) && (any || !clip.frame));
  const keep = (box, found) => {
    if (found) left.push({ fill: fills, box });
  };
  runContents(mupdf, page, mupdf.Matrix.identity, null, {
    onText(call, args, glyphs) {
      if (call.startsWith('clip')) clips.push({ box: clipBounds(call, args) });
      // Huruf Type 3 yang digambar langsung: bentuknya datang lebih dulu, lalu hurufnya. Huruf sudah diperiksa tersendiri.
      if (call === 'ignoreText' && glyphs.length === 1) {
        const box = boundsOf(glyphCorners(glyphs[0], matrixOfText(call, args)).corners);
        for (let i = left.length - 1; i >= fresh; i--) if (boxesTouch(left[i].box, box)) left.splice(i, 1);
      }
      fresh = left.length;
    },
    onPaint(call, args) {
      if (call === 'popClip') clips.pop();
      else if (call === 'clipPath') clips.push(relate(args[0], args[2], true, args[1]));
      else if (call === 'clipStrokePath') clips.push(relate(args[0], args[2], false));
      else if (call === 'clipImageMask' || call === 'endMask') clips.push({ box: clipBounds(call, args) });
      else if (call === 'fillPath') {
        fills++;
        const { box, crosses, covers } = relate(args[0], args[2], true, args[1]);
        keep(box, crosses.some(visible) || covers.some((m) => visible(m) && shaped(m)));
      } else if (call === 'strokePath') {
        const { box, crosses } = relate(args[0], args[2], false);
        keep(box, crosses.some(visible));
      } else if (call === 'fillShade') {
        keep(page.getBounds(), marks.some((m) => visible(m) && shaped(m)));
      } else if (call === 'endTile') {
        keep(page.getBounds(), marks.some((m) => visible(m) && (shaped(m) || clips.every((clip) => clip.crosses))));
      } else if (call === 'fillImage' || call === 'fillImageMask') {
        const { ring, box } = makeMark([[0, 0], [1, 0], [1, 1], [0, 1]].map((p) => transform(args[1], p)));
        keep(box, marks.some((m) => visible(m) && shaped(m, false) && ringsOverlap(ring, m)));
      }
    },
  });
  return left.some(({ fill }) => fill <= fills - boxes);
}

/** Buka hasil yang akan disimpan dan cari lagi semuanya. Mengembalikan sisa yang masih ditemukan. */
async function checkRedaction(mupdf, bytes, password, { plan, matcher, pages, searching, everywhere, pageCount }, onPage) {
  const left = [];
  let pdfDoc = null;
  let visible = null;
  try {
    pdfDoc = openBytes(mupdf, bytes, password);
    if (pdfDoc.countPages() !== pageCount) throw new SecurityError('VERIFY_FAILED', 'Jumlah halaman berubah setelah disensor. File tidak disimpan.');
    const env = newEraseEnv(mupdf, pdfDoc, 'cut');
    if (readLayers(pdfDoc).hidden.length) visible = env.visible = openBytes(mupdf, bytes, password);
    exposeLayers(env);
    for (let i = 0; i < pages.length; i++) {
      const index = pages[i];
      const entry = plan.get(index);
      const unseen = entry?.marks.filter((m) => m.hidden) || [];
      if (searching || (unseen.length && !matcher.empty)) {
        for (const hit of findOnPage(env, index, matcher).found) {
          // Temuan lain yang tidak dipilih pengguna memang boleh tertinggal.
          const picked = (hit.hidden || hit.outside) && hit.marks.some((m) => unseen.some((u) => boxesTouch(u.box, m.box)));
          if (searching || picked) left.push({ source: 'page', pageIndex: index, text: hit.text });
        }
      }
      if (entry) {
        const page = pdfDoc.loadPage(index);
        try {
          const scan = collectPage(mupdf, page);
          const solid = entry.marks.filter((m) => !m.hidden);
          const own = [...scan.glyphs.filter((g) => g.index < scan.total - entry.overlayGlyphs), ...scan.nested.filter((g) => !g.tile)];
          const glyphs = entry.whole ? own : underMarks(own, solid);
          if (glyphs.length) left.push({ source: 'page', pageIndex: index, text: wordsOf(glyphs) });
          else if (entry.whole ? scan.images.length : pictureLeft(mupdf, page, scan, solid)) left.push({ source: 'page', pageIndex: index, text: 'gambar' });
          else if (shapeLeft(mupdf, page, solid, entry.overlayBoxes)) left.push({ source: 'page', pageIndex: index, text: 'garis atau bidang' });
        } finally {
          destroyQuietly(page);
        }
      }
      onPage?.(i, pages.length);
      if (i % 8 === 7) await nextTick();
    }
    if (everywhere || searching) {
      const { items } = await findElsewhere(env, matcher);
      for (const item of items) if (everywhere || item.source === 'drawing') left.push({ source: item.source, pageIndex: item.pageIndex, text: item.text });
    }
    return left;
  } finally {
    destroyQuietly(pdfDoc, visible);
  }
}

// ---------------------------------------------------------------------------
// Fungsi untuk UI
// ---------------------------------------------------------------------------
const describeLeft = (left) => [...new Set(left.map((l) => (l.source === 'page' ? `halaman ${l.pageIndex + 1}` : SOURCE_LABELS[l.source].toLowerCase())))].slice(0, 5).join(', ');

/** Nomor halaman (0-based) yang diminta, terurut. */
const pagesOf = (range, total) => withCode('INVALID_RANGE', () => core.parsePageRange(range, total)).sort((a, b) => a - b);

function unsearchableWarnings({ scanned, garbled, broken }) {
  const warnings = [];
  if (broken.length) warnings.push(`Halaman ${compactPages(broken)} rusak, jadi isinya tidak bisa dicari.`);
  if (scanned.length) warnings.push(`Tulisan di dalam gambar di halaman ${compactPages(scanned)} tidak bisa dicari. Jalankan OCR dulu, atau tandai areanya dengan tangan.`);
  if (garbled.length) warnings.push(`Sebagian huruf di halaman ${compactPages(garbled)} memakai kode font yang tidak terbaca, jadi pencariannya bisa melewatkan teks. Periksa halaman itu dan tandai areanya dengan tangan bila perlu.`);
  return warnings;
}

/** Cari di halaman terpilih: { results: Map nomor halaman → { bounds, found }, scanned, garbled, broken }. */
async function searchPages(env, matcher, pages, onPage) {
  const results = new Map();
  const scanned = [];
  const garbled = [];
  const broken = [];
  for (let i = 0; i < pages.length; i++) {
    let result = null;
    try {
      result = findOnPage(env, pages[i], matcher, true);
    } catch {
      broken.push(pages[i]);
      continue;
    }
    // Daftar huruf satu halaman besar; yang dibutuhkan setelah ini hanya kotaknya.
    result.found.forEach((hit) => {
      delete hit.chars;
      delete hit.set;
      delete hit.order;
    });
    if (result.found.length) results.set(pages[i], result);
    if (result.scanned) scanned.push(pages[i]);
    if (result.garbled) garbled.push(pages[i]);
    onPage?.(i, pages.length);
    if (i % 8 === 7) await nextTick();
  }
  return { results, scanned, garbled, broken };
}

/**
 * Cari teks yang akan disensor, di halaman dan di tempat lain yang ikut terkirim bersama file.
 * @param {object} payload
 *   filePath, password, patterns: string[], presets: ('nik'|'npwp'|'email'|'telepon'|'kartu-kredit'|'rekening'|'tanggal')[],
 *   useRegex, caseSensitive, wholeWord, pageRange: '1-3, 5'
 */
async function searchRedactMatches(payload = {}, onProgress = null) {
  const { filePath, password = '', pageRange = '' } = payload;
  let pdfDoc = null;
  let visible = null;
  try {
    const matcher = new Matcher(payload);
    if (matcher.empty) throw new SecurityError('NO_PATTERN', 'Tulis minimal satu kata, atau pilih satu jenis data yang ingin dicari.');
    const mupdf = await getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password);
    const warnings = sourceWarnings(pdfDoc);
    const totalPages = pdfDoc.countPages();
    const pages = pagesOf(pageRange, totalPages);
    const env = newEraseEnv(mupdf, pdfDoc, 'cut');
    if (readLayers(pdfDoc).hidden.length) visible = env.visible = openSource(mupdf, filePath, password);
    exposeLayers(env);
    const { results, ...unclear } = await searchPages(env, matcher, pages, (i, total) => {
      onProgress?.({ current: i + 1, total, stage: 'search', message: `Mencari di halaman ${pages[i] + 1}…` });
    });

    const matches = [];
    const perPage = [];
    for (const [pageIndex, { bounds, found }] of results) {
      found.forEach((hit, k) => {
        matches.push({
          id: `h${pageIndex + 1}-${k + 1}`,
          source: 'page',
          pageIndex,
          pageNumber: pageIndex + 1,
          text: hit.text,
          before: hit.before,
          after: hit.after,
          context: `${hit.before}${hit.text}${hit.after}`.trim(),
          pattern: hit.label,
          preset: hit.preset,
          rects: hit.marks.map((m) => markToNorm(m, bounds)),
          hidden: Boolean(hit.hidden || hit.outside),
          ocr: Boolean(hit.ocr),
        });
      });
      perPage.push({ pageNumber: pageIndex + 1, count: found.length, samples: [...new Set(found.map((h) => h.text))].slice(0, 6) });
    }

    const { items, unread } = await findElsewhere(env, matcher);
    const grouped = new Map();
    for (const { source, label, text, before, after, pageIndex } of items) {
      const key = JSON.stringify([source, text, pageIndex]);
      if (grouped.has(key)) grouped.get(key).count++;
      else grouped.set(key, { id: `l${grouped.size + 1}`, source, sourceLabel: SOURCE_LABELS[source], pageIndex, pageNumber: pageIndex === null ? null : pageIndex + 1, text, before, after, context: `${before}${text}${after}`.replace(/\s+/g, ' ').trim(), pattern: label, count: 1 });
    }
    warnings.push(...unsearchableWarnings(unclear));
    if (unread.length) warnings.push(`Isi lampiran ini tidak bisa diperiksa: ${unread.map((name) => `"${name}"`).join(', ')}.`);
    return finish({
      ok: true,
      totalPages,
      totalMatches: matches.length,
      perPage,
      matches,
      elsewhere: [...grouped.values()],
      totalElsewhere: grouped.size,
      unsearchablePages: [...new Set(Object.values(unclear).flat())].sort((a, b) => a - b).map((i) => i + 1),
    }, warnings);
  } catch (err) {
    return fail(err, 'Gagal mencari teks di dokumen ini. File mungkin rusak.');
  } finally {
    destroyQuietly(pdfDoc, visible);
  }
}

/** Tanda dari pilihan pengguna: { plan, texts }. plan = nomor halaman → { marks, count, whole }. */
function readSelection({ matches, areas, pages }, pageCount, boundsOfPage) {
  const plan = new Map();
  const texts = new Set();
  const entryFor = (pageIndex) => {
    const index = Number(pageIndex);
    if (!Number.isInteger(index) || index < 0 || index >= pageCount) throw new SecurityError('INVALID_PAGE', `Halaman ${Number.isFinite(index) ? index + 1 : pageIndex} tidak ada. Dokumen ini hanya punya ${pageCount} halaman.`);
    if (!plan.has(index)) plan.set(index, { marks: [], count: 0, whole: false, overlayGlyphs: 0, overlayBoxes: 0 });
    return plan.get(index);
  };
  for (const match of matches || []) {
    if (match.text) texts.add(String(match.text));
    if (match.source && match.source !== 'page') continue;
    const rects = Array.isArray(match.rects) ? match.rects : [];
    if (!rects.length) throw new SecurityError('INVALID_AREA', 'Temuan yang dipilih tidak punya letak di halaman. Jalankan pencarian lagi.');
    const entry = entryFor(match.pageIndex);
    rects.forEach((rect) => entry.marks.push({ ...markFromNorm(rect, boundsOfPage(match.pageIndex)), hidden: Boolean(match.hidden), ocr: Boolean(match.ocr) }));
    entry.count++;
  }
  for (const area of areas || []) {
    const entry = entryFor(area.pageIndex);
    entry.marks.push({ ...markFromNorm(area, boundsOfPage(area.pageIndex)), area: true });
    entry.count++;
  }
  const whole = Array.isArray(pages) ? pages : pages ? pagesOf(pages, pageCount) : [];
  for (const pageIndex of whole) {
    const entry = entryFor(pageIndex);
    entry.whole = true;
    entry.count++;
  }
  return { plan, texts: [...texts] };
}

/** Pratinjau PNG halaman pertama yang berubah. */
function previewOf(mupdf, bytes, password, index) {
  let pdfDoc = null;
  let page = null;
  let pixmap = null;
  try {
    pdfDoc = openBytes(mupdf, bytes, password);
    page = pdfDoc.loadPage(index);
    const [x0, , x1] = page.getBounds();
    const scale = clamp(900 / Math.max(1, x1 - x0), 0.2, 2);
    pixmap = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
    return `data:image/png;base64,${Buffer.from(pixmap.asPNG()).toString('base64')}`;
  } catch {
    return null;
  } finally {
    destroyQuietly(pixmap, page, pdfDoc);
  }
}

/**
 * Hapus permanen teks, area, atau halaman terpilih, lalu buktikan hasilnya bersih sebelum disimpan.
 * @param {object} payload
 *   filePath, password, outputPath, patterns, presets, useRegex, caseSensitive, wholeWord, pageRange (lihat searchRedactMatches)
 *   matches     : temuan terpilih dari searchRedactMatches(); bila diisi, hanya itu yang disensor di halaman
 *   areas       : [{ pageIndex, xNorm, yNorm, wNorm, hNorm }]
 *   pages       : halaman yang dikosongkan seluruhnya, [nomor mulai 0] atau '2-3'
 *   fillColor   : warna kotak (default hitam), atau null/'none' untuk tanpa kotak
 *   overlayText : tulisan di dalam kotak, mis. 'DISENSOR'
 *   cleanEverywhere : bersihkan juga bookmark, komentar, formulir, metadata, tautan, lampiran (default ya)
 */
async function applyPermanentRedaction(payload = {}, onProgress = null) {
  const { filePath, password = '', outputPath = null, cleanEverywhere = true, pageRange = '', fillColor = '#000000' } = payload;
  const overlayText = String(payload.overlayText ?? '').trim();
  let pdfDoc = null;
  let visible = null;
  let painter = null;
  try {
    const selected = Array.isArray(payload.matches);
    const pattern = new Matcher(payload);
    if (!selected && pattern.empty && !payload.areas?.length && !payload.pages?.length) {
      throw new SecurityError('NOTHING_SELECTED', 'Belum ada yang disensor. Tulis kata yang dicari, tandai area, atau pilih halaman.');
    }
    const noFill = fillColor === null || /^(none|transparent)$/i.test(String(fillColor));
    const fill = noFill ? null : core.hexToRgb01(fillColor, '#000000');
    const mupdf = await getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password);
    const warnings = sourceWarnings(pdfDoc);
    const pageCount = pdfDoc.countPages();
    const env = newEraseEnv(mupdf, pdfDoc, 'cut');
    if (readLayers(pdfDoc).hidden.length) visible = env.visible = openSource(mupdf, filePath, password);
    detachTagLists(pdfDoc);
    const restoreLayers = exposeLayers(env);
    const bounds = new Map();
    const boundsOfPage = (index) => {
      if (!bounds.has(index)) {
        const page = pdfDoc.loadPage(Number(index));
        bounds.set(index, page.getBounds());
        destroyQuietly(page);
      }
      return bounds.get(index);
    };
    const { plan, texts } = readSelection(payload, pageCount, boundsOfPage);
    const pages = pagesOf(pageRange, pageCount);
    // Temuan yang dipilih satu per satu: kata yang sama di tempat lain tetap dibersihkan, tetapi kemunculan lain di halaman dibiarkan.
    const matcher = selected ? new Matcher({ patterns: texts, caseSensitive: payload.caseSensitive, wholeWord: payload.wholeWord }) : pattern;
    const searching = !selected && !pattern.empty;
    if (overlayText && !matcher.empty && matcher.has(overlayText)) throw new SecurityError('INVALID_OVERLAY', 'Teks penutup memuat kata yang sedang disensor. Ganti teks penutupnya.');
    const steps = pages.length * 2 + plan.size + 3;
    let done = 0;
    const step = (stage, message) => onProgress?.({ current: Math.min(++done, steps - 1), total: steps, stage, message });
    // Kata itu baru boleh dikatakan tidak ada di halaman bila semua halaman diperiksa dan semua tulisannya bisa dicari.
    let notOnPages = pages.length === pageCount ? 'tidak ada di halaman' : `tidak ditemukan di halaman ${compactPages(pages)}`;

    if (searching) {
      const { results, ...unclear } = await searchPages(env, pattern, pages, (i) => step('search', `Mencari di halaman ${pages[i] + 1}…`));
      if (unclear.broken.length) {
        throw new SecurityError('PAGE_BROKEN', `Halaman ${compactPages(unclear.broken)} rusak dan isinya tidak bisa diperiksa, jadi file tidak disimpan. Hapus halaman itu dulu, atau batasi sensor ke halaman lain.`);
      }
      for (const [index, { found }] of results) {
        if (!plan.has(index)) plan.set(index, { marks: [], count: 0, whole: false, overlayGlyphs: 0, overlayBoxes: 0 });
        const entry = plan.get(index);
        for (const hit of found) hit.marks.forEach((m) => entry.marks.push({ ...m, hidden: Boolean(hit.hidden || hit.outside), ocr: hit.ocr }));
        entry.count += found.length;
      }
      warnings.push(...unsearchableWarnings(unclear));
      if (unclear.scanned.length || unclear.garbled.length) notOnPages = `tidak ditemukan di halaman ${compactPages(pages)}`;
    }
    const everywhere = cleanEverywhere && !matcher.empty;
    // Pola latar dan topeng tampil di halaman, jadi tetap dibersihkan walau pengguna hanya meminta isi halaman.
    const only = everywhere ? null : 'drawing';
    const elsewhere = everywhere || searching ? await findElsewhere(env, matcher) : { items: [] };
    const outside = elsewhere.items;
    if (only) elsewhere.items = elsewhere.items.filter((item) => item.source === only);
    if (!plan.size && !elsewhere.items.length) {
      const message = outside.length
        ? `Kata yang dicari ${notOnPages}, hanya di ${placesOf(outside)}. Nyalakan pilihan Bersihkan juga di luar halaman untuk menghapusnya dari sana.`
        : 'Tidak ditemukan teks yang cocok untuk disensor di PDF ini.';
      throw new SecurityError('NO_MATCH', message, warnings.length ? { warnings } : null);
    }

    // Tulisan lama di bawah suntingan hasil pindai tidak ada di lapisan teks, jadi tidak bisa dicari: selalu ikut dihapus.
    const settled = [];
    for (const index of hasScanPatches(pdfDoc) ? (cleanEverywhere ? Array.from({ length: pageCount }, (_, i) => i) : [...plan.keys()]) : []) {
      if (!plan.get(index)?.whole && settleScanPatches(env, pdfDoc.findPage(index).resolve())) settled.push(index);
    }
    if (settled.length) warnings.push(`Di halaman ${compactPages(settled.sort((a, b) => a - b))}, tulisan asli di bawah suntingan hasil pindai ikut dihapus dari gambarnya.`);

    // Teks di bawah area dan di halaman yang dikosongkan: dicatat supaya kemunculannya di tempat lain bisa diberitahukan.
    const areaTexts = new Set();
    let blankedFields = 0;
    const dropped = { link: 0, field: 0, comment: 0 };
    const droppedOn = new Set();
    const hollowed = [];
    for (const [index, entry] of [...plan].sort((a, b) => a[0] - b[0])) {
      const pageObj = pdfDoc.findPage(index).resolve();
      if (entry.whole) {
        const [x0, y0, x1, y1] = boundsOfPage(index);
        blankedFields += blankPage(env, index, areaTexts);
        entry.marks = [{ ...rectMark([x0, y0, x1, y1]), angle: 0, area: true }];
      } else {
        const hidden = entry.marks.filter((m) => m.hidden);
        const solid = entry.marks.filter((m) => !m.hidden);
        if (solid.some((m) => m.area)) {
          const page = pdfDoc.loadPage(index);
          try {
            linesOfGlyphs(underMarks(collectPage(mupdf, page).glyphs, solid.filter((m) => m.area))).forEach((text) => areaTexts.add(text));
          } finally {
            destroyQuietly(page);
          }
        }
        if (hidden.length) eraseHidden(env, index, hidden);
        if (solid.length) {
          env.hollowed = 0;
          erasePage(env, index, solid);
          if (env.hollowed) hollowed.push(index);
          entry.marks = [...solid, ...hidden];
          for (const [kind, count] of Object.entries(dropCoveredAnnots(env, index, solid, areaTexts))) {
            dropped[kind] += count;
            if (count) droppedOn.add(index);
          }
        }
      }
      for (const key of ['Thumb', 'PieceInfo', 'LastModified']) if (!pageObj.get(key).isNull()) pageObj.delete(key);
      step('redact', `Menyensor halaman ${index + 1}…`);
      await nextTick();
    }
    const unseen = [...plan.values()].reduce((sum, { marks }) => sum + marks.filter((m) => m.hidden).length, 0);
    if (unseen) warnings.push(`${plural(unseen, 'temuan')} adalah teks yang tidak tampak di halaman, jadi dihapus tanpa kotak penutup.`);
    const guessed = [...plan].filter(([, { marks }]) => marks.some((m) => m.ocr)).map(([index]) => index).sort((a, b) => a - b);
    if (guessed.length) warnings.push(`Temuan di halaman ${compactPages(guessed)} berasal dari teks OCR, jadi letak kotaknya mengikuti perkiraan OCR. Periksa apakah tulisan di gambarnya tertutup seluruhnya.`);
    const names = [[dropped.link, 'tautan'], [dropped.field, 'kolom formulir'], [dropped.comment, 'komentar']].filter(([n]) => n).map(([n, label]) => plural(n, label));
    if (names.length) warnings.push(`Di halaman ${compactPages([...droppedOn].sort((a, b) => a - b))}, ${names.join(', ')} di bawah kotak sensor ikut dihapus.`);
    if (hollowed.length) warnings.push(`Di halaman ${compactPages(hollowed)}, gradasi atau pola latar di bawah kotak sensor hanya dilubangi, dan data aslinya masih ada di file. Ubah halaman itu menjadi gambar bila isinya rahasia.`);
    const form = readDict(getCatalog(pdfDoc).get('AcroForm'));
    if ((dropped.field || blankedFields) && form && !form.get('XFA').isNull()) {
      form.delete('XFA');
      warnings.push('Data formulir XFA ikut dihapus karena menyimpan salinan semua isian. Formulirnya tetap bisa diisi sebagai formulir PDF biasa.');
    }

    let cleaned = [];
    if (elsewhere.items.length || everywhere) {
      step('clean', 'Membersihkan bookmark, komentar, dan metadata…');
      cleaned = await cleanElsewhere(env, matcher, warnings, only);
    }
    if (!everywhere && !matcher.empty) {
      warnings.push('Bookmark, komentar, formulir, dan metadata tidak ikut diperiksa. Teks yang sama bisa masih ada di sana.');
    }
    // Data privat aplikasi pembuat (mis. Illustrator) bisa memuat seluruh isi asli halaman.
    let pieces = 0;
    forEachDict(pdfDoc, (dict) => {
      if (dict.get('PieceInfo').isNull()) return;
      dict.delete('PieceInfo');
      pieces++;
    });
    if (pieces) warnings.push('Data privat aplikasi pembuat dokumen dihapus, karena bisa memuat isi asli halaman.');

    let tooSmall = 0;
    painter = core.createTextPainter(mupdf, pdfDoc);
    const within = (a, b) => a.ring.every((p) => insideMark(b, p, 0.5));
    for (const [index, entry] of plan) {
      // Kotak yang seluruhnya di dalam kotak lain tidak digambar lagi.
      const marks = entry.marks.filter((m, i, all) => !m.hidden && !all.some((o, k) => k !== i && !o.hidden && within(m, o) && (k < i || !within(o, m))));
      if (!marks.length) continue;
      const result = coverMarks(env, painter, index, marks, { fill, overlayText });
      entry.overlayGlyphs = result.glyphs;
      entry.overlayBoxes = result.boxes;
      tooSmall += result.tooSmall;
    }
    if (tooSmall) warnings.push(`Teks penutup tidak muat di ${plural(tooSmall, 'kotak')}, jadi kotak itu dibiarkan polos.`);
    if (env.lostImages) warnings.push(`${plural(env.lostImages, 'gambar')} rusak dan dihapus utuh karena tidak bisa dipotong.`);
    deleteRetired(pdfDoc, env.retired);
    restoreLayers();

    step('verify', 'Memastikan tidak ada yang tersisa…');
    await nextTick();
    const { bytes, warnings: saveWarnings } = serializeSafely(mupdf, pdfDoc, password, { garbage: 4, allowIncremental: false, subsetFonts: painter.usedEmbeddedFonts() });
    painter.destroy();
    painter = null;
    destroyQuietly(pdfDoc);
    pdfDoc = null;

    const checked = searching ? pages : [...plan.keys()].sort((a, b) => a - b);
    const left = await checkRedaction(mupdf, bytes, password, { plan, matcher, pages: checked, searching, everywhere, pageCount }, (i) => step('verify', `Memeriksa halaman ${checked[i] + 1}…`));
    if (left.length) {
      throw new SecurityError('REDACTION_INCOMPLETE', `Teks yang disensor masih tersisa di ${describeLeft(left)}, jadi file tidak disimpan. Coba tandai areanya dengan tangan, atau ubah halaman itu menjadi gambar.`, { remaining: left.slice(0, 50) });
    }
    if (areaTexts.size && cleanEverywhere) {
      const echoes = await findEchoes(mupdf, bytes, password, [...areaTexts]);
      const from = new Set([...plan.values()].filter((e) => e.marks.some((m) => m.area)).map((e) => (e.whole ? 'di halaman yang dikosongkan' : 'di bawah area sensor')));
      if (echoes.length) warnings.push(`Teks ${[...from].join(' atau ')} juga muncul di ${[...new Set(echoes.map((e) => SOURCE_LABELS[e.source].toLowerCase()))].join(', ')} dan tidak dihapus dari sana. Cari kata itu bila harus hilang seluruhnya.`);
    }
    if (searching && cleaned.length && ![...plan.values()].some((entry) => entry.count)) warnings.push(`Kata yang dicari ${notOnPages}, hanya di ${placesOf(cleaned)}, dan sudah dihapus dari sana.`);
    if (pageRange && searching && pages.length < pageCount) warnings.push(`Kata yang dicari hanya dihapus di halaman ${compactPages(pages)}. Halaman lain tidak diperiksa.`);

    const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, '_redacted', '.pdf'));
    withCode('WRITE_FAILED', () => core.writeFileAtomically(finalPath, bytes));
    const perPageCounts = [...plan].sort((a, b) => a[0] - b[0]).map(([index, { count }]) => ({ pageNumber: index + 1, count }));
    onProgress?.({ current: steps, total: steps, stage: 'done', message: 'Selesai' });
    return finish({
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: bytes.length,
      totalRedacted: perPageCounts.reduce((sum, p) => sum + p.count, 0),
      perPageCounts,
      totalElsewhere: cleaned.length,
      cleanedElsewhere: Object.fromEntries([...new Set(cleaned.map((c) => c.source))].map((source) => [source, cleaned.filter((c) => c.source === source).length])),
      verified: true,
      previewDataUrl: previewOf(mupdf, bytes, password, perPageCounts.length ? perPageCounts[0].pageNumber - 1 : 0),
    }, [...warnings, ...saveWarnings]);
  } catch (err) {
    return fail(err, 'Gagal menyensor dokumen ini. File mungkin rusak.');
  } finally {
    painter?.destroy();
    destroyQuietly(pdfDoc, visible);
  }
}

/** Baris-baris teks yang cukup khas untuk dicari di tempat lain. */
const tellingLines = (texts) => texts.flatMap((text) => text.split(/[\r\n]+/)).map((text) => text.replace(/\s+/g, ' ').trim()).filter((text) => text.replace(/[^\p{L}\p{N}]/gu, '').length >= 5);

/** Teks yang dibentuk sederet huruf, per baris. */
function linesOfGlyphs(glyphs) {
  const runs = [];
  let run = null;
  for (const g of glyphs) {
    const prev = run?.[run.length - 1];
    if (!prev || g.index !== prev.index + 1 || Math.abs(g.origin[0] - prev.origin[0]) + Math.abs(g.origin[1] - prev.origin[1]) > 4 * g.size) runs.push((run = []));
    run.push(g);
  }
  return tellingLines(runs.map((list) => list.map((g) => g.text).join('')));
}

/** Isian kolom formulir atau isi komentar yang akan dihapus, per baris. */
function linesOfAnnot(pdfDoc, annot) {
  const texts = [];
  const read = (value) => {
    if (value.isArray()) arrayItems(value).forEach(read);
    else if (nameOf(readDict(value)?.get('Type')) === 'Sig') read(value.get('Name'));
    else texts.push(value.isStream() ? pdfDoc.newByteString(streamBytes(value) || Buffer.alloc(0)).asString() : stringOf(value));
  };
  const widget = nameOf(annot.get('Subtype')) === 'Widget';
  for (const key of widget ? ['V', 'DV'] : ['Contents']) read(widget ? annot.getInheritable(key) : annot.get(key));
  // Daftar pilihan menyimpan kodenya saja; yang tampak di halaman adalah pasangannya.
  const chosen = new Set(texts);
  for (const item of widget ? arrayItems(annot.getInheritable('Opt')) : []) {
    const [code, shown] = arrayItems(item);
    if (shown && chosen.has(stringOf(code))) texts.push(stringOf(shown));
  }
  const rich = stringOf(annot.get(widget ? 'RV' : 'RC'));
  texts.push(unescapeXml(rich.replace(/<\/(?:p|div|li)>|<br\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, '')));
  return tellingLines(texts);
}

async function findEchoes(mupdf, bytes, password, texts) {
  let pdfDoc = null;
  try {
    pdfDoc = openBytes(mupdf, bytes, password);
    return (await findElsewhere(newEraseEnv(mupdf, pdfDoc, 'cut'), new Matcher({ patterns: texts }))).items;
  } finally {
    destroyQuietly(pdfDoc);
  }
}

module.exports = {
  protectPdf,
  editMetadata,
  getDocumentProperties,
  inspectHiddenData,
  sanitizePdf,
  searchRedactMatches,
  applyPermanentRedaction,
};
