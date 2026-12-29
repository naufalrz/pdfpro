// ============================================================================
// OPTIMASI & GAMBAR — perkecil PDF, audit ukuran, PDF ↔ gambar, dan ekstrak teks.
//
// Prinsip kompresi di modul ini: halaman tidak pernah diubah menjadi gambar. Yang diperkecil hanya
// isi file (gambar, font, stream), sehingga teks, tautan, formulir, dan daftar isi tetap hidup.
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const core = require('./pdf-core');
const { tempBeside, noteLeftover } = require('./leftovers');

const deflate = promisify(zlib.deflate);
const { destroyQuietly, finiteOr, clamp } = core;

// ============================================================================
// 1. UMUM
// ============================================================================
/** Kesalahan yang pesannya memang ditulis untuk dibaca pengguna. */
class UserError extends Error {
  constructor(message, code) {
    super(message);
    if (code) this.code = code;
  }
}

/** Termasuk gambar yang ukurannya tidak sanggup ditampung MuPDF atau JavaScript. */
const isOutOfMemory = (err) => core.isOutOfMemory(err) || /overly large|invalid typed array length/i.test(String(err?.message || err || ''));

/** Pesan mentah dari MuPDF/Node (berbahasa Inggris) tidak boleh sampai ke pengguna. */
function friendlyFailure(err, fallback, whenTooLarge = 'Pecah dokumennya menjadi beberapa bagian, lalu proses satu per satu.') {
  const raw = String(err?.message || err || '');
  const origin = String(err?.stack || '').split('\n').slice(0, 4).join('\n');
  const technical = err?.syscall || err instanceof TypeError || err instanceof RangeError || /mupdf-wasm|wasm-function|wasm:\/\//.test(origin);
  if (technical || isOutOfMemory(err)) core.reportError('pdf-optimize-engine', err);
  if (isOutOfMemory(err)) {
    return { ok: false, error: `Memori tidak cukup untuk memproses file ini. ${whenTooLarge}`, code: 'OUT_OF_MEMORY' };
  }
  if (err?.code === 'ENOSPC') return { ok: false, error: 'Ruang penyimpanan penuh. File tidak disimpan.' };
  if (['ENOENT', 'ENOTDIR'].includes(err?.code) && err.syscall) {
    return { ok: false, error: 'Folder tujuan tidak ditemukan atau drive-nya tidak terhubung. Pilih lokasi lain.' };
  }
  if (['EBUSY', 'EPERM', 'EACCES'].includes(err?.code)) {
    return { ok: false, error: 'File atau folder tujuan terkunci atau tidak boleh ditulisi. Tutup aplikasi yang memakainya, atau pilih lokasi lain.' };
  }
  return core.failure(technical ? new Error(fallback) : new UserError(raw || fallback, err?.code), fallback);
}

/**
 * Buka dokumen sumber. MuPDF hanya bisa memakai memori 2 GB; file yang tidak muat gagal dibuka dan
 * tanpa pembedaan ini dilaporkan sebagai "rusak berat", padahal isinya baik-baik saja.
 */
function openSource(mupdf, filePath, password, options) {
  try {
    return core.openAuthenticatedPdf(mupdf, filePath, password, options);
  } catch (err) {
    const size = err.code === 'INVALID' ? fs.statSync(filePath).size : 0;
    if (size > 1e9 && readStart(filePath, 1024).includes('%PDF-')) {
      throw new UserError(`File ini terlalu besar (${(size / 1e9).toFixed(1).replace('.', ',')} GB). Batas ukuran PDF yang bisa diproses sekitar 2 GB.`, 'TOO_LARGE');
    }
    throw err;
  }
}

function readStart(filePath, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, length, 0)).toString('latin1');
  } finally {
    fs.closeSync(fd);
  }
}

const yieldToEventLoop = () => new Promise(setImmediate);

/** Daftar nomor halaman singkat untuk pesan: "1-3, 7" (dipotong bila sangat panjang). */
function describePages(indexes, max = 12) {
  const sorted = [...new Set(indexes)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    parts.push(j > i ? `${sorted[i] + 1}-${sorted[j] + 1}` : String(sorted[i] + 1));
    i = j;
  }
  return parts.length > max ? `${parts.slice(0, max).join(', ')}, dan lainnya` : parts.join(', ');
}

/**
 * File keluaran yang ditulis bertahap ke file sementara dan baru diganti namanya di akhir. Dipakai
 * untuk hasil besar (ZIP, TIFF banyak halaman, PDF dari ratusan foto) yang tidak layak ditampung di
 * memori. Bila proses dihentikan, file tujuan yang lama tetap utuh.
 */
function createAtomicFile(targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = tempBeside(targetPath);
  let fd = fs.openSync(tmpPath, 'w+');
  const forget = noteLeftover(tmpPath);
  let size = 0;
  let kept = false;
  const put = (bytes, position) => {
    for (let done = 0; done < bytes.length; ) done += fs.writeSync(fd, bytes, done, Math.min(bytes.length - done, 1 << 26), position + done);
  };
  const close = () => {
    if (fd !== null) fs.closeSync(fd);
    fd = null;
    forget();
  };
  return {
    get size() {
      return size;
    },
    write(bytes) {
      const at = size;
      put(bytes, at);
      size += bytes.length;
      return at;
    },
    overwrite(position, bytes) {
      put(bytes, position);
    },
    commit() {
      core.flushToDisk(fd);
      close();
      try {
        core.replaceFile(tmpPath, targetPath);
      } catch (err) {
        kept = err?.keptPath === tmpPath;
        throw core.notWritten(err, targetPath);
      }
      return size;
    },
    /** Aman dipanggil di `finally`: setelah commit() tidak melakukan apa-apa selain membuang sisa file sementara. */
    cleanup() {
      try {
        close();
        if (!kept) fs.rmSync(tmpPath, { force: true });
      } catch {
        // sisa file sementara tidak memengaruhi hasil
      }
    },
  };
}

/** Pengganti createAtomicFile() untuk hasil kecil yang langsung diserahkan ke pemanggil sebagai Buffer. */
function createMemoryFile() {
  const parts = [];
  const patches = [];
  let size = 0;
  return {
    get size() {
      return size;
    },
    write(bytes) {
      parts.push(bytes);
      size += bytes.length;
      return size - bytes.length;
    },
    overwrite: (position, bytes) => patches.push([position, bytes]),
    commit() {
      const all = Buffer.concat(parts);
      for (const [position, bytes] of patches) bytes.copy(all, position);
      return all;
    },
    cleanup() {},
  };
}

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(bytes, seed = 0) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(bytes, seed);
  let c = ~seed;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

/**
 * Arsip ZIP yang dialirkan ke disk. PNG/JPEG/TIFF sudah terkompresi, jadi cukup disimpan apa adanya;
 * ratusan halaman tidak pernah menumpuk di memori. Memakai ZIP64 hanya bila ukurannya menuntut.
 */
function createZipArchive(targetPath) {
  const file = createAtomicFile(targetPath);
  const entries = [];
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const cap32 = (v) => Math.min(v, 0xffffffff);
  return {
    add(name, bytes) {
      const nameBytes = Buffer.from(name, 'utf8');
      const head = Buffer.alloc(30);
      const crc = crc32(bytes);
      head.writeUInt32LE(0x04034b50, 0);
      head.writeUInt16LE(20, 4);
      head.writeUInt16LE(0x0800, 6); // nama file UTF-8
      head.writeUInt16LE(dosTime, 10);
      head.writeUInt16LE(dosDate, 12);
      head.writeUInt32LE(crc, 14);
      head.writeUInt32LE(bytes.length, 18);
      head.writeUInt32LE(bytes.length, 22);
      head.writeUInt16LE(nameBytes.length, 26);
      const offset = file.write(head);
      file.write(nameBytes);
      file.write(bytes);
      entries.push({ nameBytes, crc, size: bytes.length, offset });
    },
    finish() {
      const start = file.size;
      for (const e of entries) {
        const extra = e.offset >= 0xffffffff ? Buffer.alloc(12) : Buffer.alloc(0);
        if (extra.length) {
          extra.writeUInt16LE(1, 0);
          extra.writeUInt16LE(8, 2);
          extra.writeBigUInt64LE(BigInt(e.offset), 4);
        }
        const head = Buffer.alloc(46);
        head.writeUInt32LE(0x02014b50, 0);
        head.writeUInt16LE(extra.length ? 45 : 20, 4);
        head.writeUInt16LE(extra.length ? 45 : 20, 6);
        head.writeUInt16LE(0x0800, 8);
        head.writeUInt16LE(dosTime, 12);
        head.writeUInt16LE(dosDate, 14);
        head.writeUInt32LE(e.crc, 16);
        head.writeUInt32LE(e.size, 20);
        head.writeUInt32LE(e.size, 24);
        head.writeUInt16LE(e.nameBytes.length, 28);
        head.writeUInt16LE(extra.length, 30);
        head.writeUInt32LE(cap32(e.offset), 42);
        file.write(Buffer.concat([head, e.nameBytes, extra]));
      }
      const length = file.size - start;
      if (entries.length > 0xfffe || start >= 0xffffffff) {
        const at = file.size;
        const z = Buffer.alloc(76);
        z.writeUInt32LE(0x06064b50, 0);
        z.writeBigUInt64LE(44n, 4);
        z.writeUInt16LE(45, 12);
        z.writeUInt16LE(45, 14);
        z.writeBigUInt64LE(BigInt(entries.length), 24);
        z.writeBigUInt64LE(BigInt(entries.length), 32);
        z.writeBigUInt64LE(BigInt(length), 40);
        z.writeBigUInt64LE(BigInt(start), 48);
        z.writeUInt32LE(0x07064b50, 56);
        z.writeBigUInt64LE(BigInt(at), 64);
        z.writeUInt32LE(1, 72);
        file.write(z);
      }
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(Math.min(entries.length, 0xffff), 8);
      end.writeUInt16LE(Math.min(entries.length, 0xffff), 10);
      end.writeUInt32LE(cap32(length), 12);
      end.writeUInt32LE(cap32(start), 16);
      file.write(end);
      return file.commit();
    },
    cleanup: () => file.cleanup(),
  };
}

// ============================================================================
// 2. PNG
// ============================================================================
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Filter PNG (juga dipakai PDF lewat /Predictor 15). `prev` = baris tepat sebelum `rows`, atau null.
 * Mode adaptif memilih filter dengan selisih terkecil per baris; sangat membantu untuk foto dan
 * gradasi, tetapi sering merugikan teks dan bidang rata, karena itu pemanggil yang memutuskan.
 */
function filterRows(rows, stride, bpp, prev, adaptive) {
  const count = Math.floor(rows.length / stride);
  const out = Buffer.allocUnsafe((stride + 1) * count);
  const zero = new Uint8Array(stride);
  for (let y = 0; y < count; y++) {
    const p = y * stride;
    let o = y * (stride + 1);
    if (!adaptive) {
      out[o++] = 0;
      for (let x = 0; x < stride; x++) out[o + x] = rows[p + x];
      continue;
    }
    const up = y > 0 ? rows : prev || zero;
    const q = y > 0 ? p - stride : 0;
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0;
    for (let x = 0; x < stride; x++) {
      const cur = rows[p + x];
      const a = x >= bpp ? rows[p + x - bpp] : 0;
      const b = up[q + x];
      const c = x >= bpp ? up[q + x - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      let v = cur;
      s0 += v < 128 ? v : 256 - v;
      v = (cur - a) & 255;
      s1 += v < 128 ? v : 256 - v;
      v = (cur - b) & 255;
      s2 += v < 128 ? v : 256 - v;
      v = (cur - ((a + b) >> 1)) & 255;
      s3 += v < 128 ? v : 256 - v;
      v = (cur - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      s4 += v < 128 ? v : 256 - v;
    }
    const best = Math.min(s0, s1, s2, s3, s4);
    const mode = best === s0 ? 0 : best === s2 ? 2 : best === s1 ? 1 : best === s4 ? 4 : 3;
    out[o++] = mode;
    for (let x = 0; x < stride; x++) {
      const cur = rows[p + x];
      if (mode === 0) {
        out[o + x] = cur;
        continue;
      }
      const a = x >= bpp ? rows[p + x - bpp] : 0;
      const b = up[q + x];
      if (mode === 1) out[o + x] = cur - a;
      else if (mode === 2) out[o + x] = cur - b;
      else if (mode === 3) out[o + x] = cur - ((a + b) >> 1);
      else {
        const c = x >= bpp ? up[q + x - bpp] : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        out[o + x] = cur - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
    }
  }
  return out;
}

/**
 * Pilih cara memadatkan baris piksel dari uji cepat pada beberapa potong baris. Untuk foto dan
 * gradasi, filter adaptif + strategi RLE sering lebih kecil daripada level 9 dan jauh lebih cepat;
 * untuk teks dan bidang rata, data tanpa filter yang menang.
 * Mengembalikan { adaptive, strategy, size } dengan `size` = perkiraan ukuran hasil.
 */
function chooseDeflate(rows, stride, bpp) {
  const count = Math.floor(rows.length / stride);
  const take = Math.max(1, Math.min(count, Math.ceil((1 << 17) / stride)));
  const starts = count <= take * 4 ? [0] : [0.1, 0.35, 0.6, 0.85].map((f) => Math.floor((count - take) * f));
  const options = [
    { adaptive: false, strategy: zlib.constants.Z_DEFAULT_STRATEGY, packed: 0 },
    { adaptive: true, strategy: zlib.constants.Z_DEFAULT_STRATEGY, packed: 0 },
    { adaptive: true, strategy: zlib.constants.Z_RLE, packed: 0 },
  ];
  let sampled = 0;
  for (const s of starts) {
    const part = rows.subarray(s * stride, (starts.length === 1 ? count : s + take) * stride);
    const forms = [filterRows(part, stride, bpp, null, false), filterRows(part, stride, bpp, null, true)];
    for (const o of options) o.packed += zlib.deflateSync(forms[+o.adaptive], { level: 5, strategy: o.strategy }).length;
    sampled += part.length;
  }
  const [plain, ...filtered] = options;
  const best = filtered.sort((x, y) => x.packed - y.packed)[0];
  const pick = best.packed < plain.packed * 0.98 ? best : plain;
  return { adaptive: pick.adaptive, strategy: pick.strategy, size: (pick.packed / Math.max(1, sampled)) * rows.length };
}

function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(data, crc32(head.subarray(4))), 0);
  return Buffer.concat([head, data, tail]);
}

/** Penulis PNG yang menerima baris secara bertahap, sehingga halaman 600 DPI tidak perlu utuh di memori. */
class PngEncoder {
  constructor({ width, height, channels, bitDepth = 8, palette = null, dpi = 0 }) {
    this.stride = Math.ceil((width * channels * bitDepth) / 8);
    this.bpp = Math.max(1, (channels * bitDepth) >> 3);
    this.prev = null;
    this.deflater = null;
    this.parts = [];
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = bitDepth;
    ihdr[9] = palette ? 3 : { 1: 0, 2: 4, 3: 2, 4: 6 }[channels];
    this.head = [PNG_SIGNATURE, pngChunk('IHDR', ihdr)];
    if (dpi > 0) {
      const phys = Buffer.alloc(9);
      phys.writeUInt32BE(Math.round(dpi / 0.0254), 0);
      phys.writeUInt32BE(Math.round(dpi / 0.0254), 4);
      phys[8] = 1;
      this.head.push(pngChunk('pHYs', phys));
    }
    if (palette) this.head.push(pngChunk('PLTE', palette));
  }

  async write(rows) {
    if (!this.deflater) {
      const { adaptive, strategy } = chooseDeflate(rows, this.stride, this.bpp);
      this.adaptive = adaptive;
      this.deflater = zlib.createDeflate({ level: 6, strategy });
      this.deflater.on('data', (d) => this.parts.push(d));
    }
    const filtered = filterRows(rows, this.stride, this.bpp, this.prev, this.adaptive);
    this.prev = Buffer.from(rows.subarray(rows.length - this.stride));
    await new Promise((resolve, reject) => this.deflater.write(filtered, (err) => (err ? reject(err) : resolve())));
  }

  async finish() {
    await new Promise((resolve, reject) => {
      this.deflater.once('end', resolve);
      this.deflater.once('error', reject);
      this.deflater.end();
    });
    return Buffer.concat([...this.head, pngChunk('IDAT', Buffer.concat(this.parts)), pngChunk('IEND', Buffer.alloc(0))]);
  }
}

async function encodePng({ data, ...options }) {
  const encoder = new PngEncoder(options);
  await encoder.write(data);
  return encoder.finish();
}

/** Baca struktur PNG tanpa mengurai pikselnya. */
function parsePng(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const info = { idat: [], dpiX: 0, dpiY: 0, orientation: 1, palette: null, trns: null, icc: null, ended: false };
  for (let at = 8; at + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (data.length < length) break;
    if (type === 'IHDR') {
      info.width = data.readUInt32BE(0);
      info.height = data.readUInt32BE(4);
      info.bitDepth = data[8];
      info.colorType = data[9];
      info.interlaced = data[12] === 1;
    } else if (type === 'IDAT') info.idat.push(data);
    else if (type === 'PLTE') info.palette = data;
    else if (type === 'tRNS') info.trns = data;
    else if (type === 'pHYs' && data[8] === 1) {
      info.dpiX = data.readUInt32BE(0) * 0.0254;
      info.dpiY = data.readUInt32BE(4) * 0.0254;
    } else if (type === 'eXIf') info.orientation = readExif(data).orientation || 1;
    else if (type === 'iCCP') {
      try {
        info.icc = zlib.inflateSync(data.subarray(data.indexOf(0) + 2));
      } catch {
        info.icc = null;
      }
    } else if (type === 'IEND') {
      info.ended = true;
      break;
    }
    at += 12 + length;
  }
  info.channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[info.colorType];
  return info.width && info.height && info.channels && info.idat.length ? info : null;
}

/** Balikkan filter PNG; hasilnya baris rapat tanpa bait filter. Gambar berjalin (Adam7) ikut didukung. */
function decodePngPixels(info, inflated) {
  const bits = info.channels * info.bitDepth;
  const bpp = Math.max(1, bits >> 3);
  const stride = Math.ceil((info.width * bits) / 8);
  const out = Buffer.alloc(stride * info.height);
  let at = 0;
  const unfilter = (w, h, target) => {
    const line = Math.ceil((w * bits) / 8);
    for (let y = 0; y < h; y++) {
      const mode = inflated[at++];
      const p = y * line;
      for (let x = 0; x < line; x++) {
        const a = x >= bpp ? target[p + x - bpp] : 0;
        const b = y > 0 ? target[p + x - line] : 0;
        let add = 0;
        if (mode === 1) add = a;
        else if (mode === 2) add = b;
        else if (mode === 3) add = (a + b) >> 1;
        else if (mode === 4) {
          const c = x >= bpp && y > 0 ? target[p + x - line - bpp] : 0;
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
          add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        target[p + x] = inflated[at++] + add;
      }
    }
  };
  if (!info.interlaced) {
    unfilter(info.width, info.height, out);
    return out;
  }
  for (const [x0, y0, dx, dy] of [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]) {
    const w = Math.ceil((info.width - x0) / dx);
    const h = Math.ceil((info.height - y0) / dy);
    if (w <= 0 || h <= 0) continue;
    const line = Math.ceil((w * bits) / 8);
    const part = Buffer.alloc(line * h);
    unfilter(w, h, part);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const from = y * line * 8 + x * bits;
        const to = (y0 + y * dy) * stride * 8 + (x0 + x * dx) * bits;
        if (bits >= 8) part.copy(out, to >> 3, from >> 3, (from + bits) >> 3);
        else {
          const v = (part[from >> 3] >> (8 - bits - (from & 7))) & ((1 << bits) - 1);
          out[to >> 3] |= v << (8 - bits - (to & 7));
        }
      }
    }
  }
  return out;
}

// ============================================================================
// 3. JPEG
// ============================================================================
const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50,
  43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]);
const LUMA_QUANT = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56,
  68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const CHROMA_QUANT = [17, 18, 24, 47, 18, 21, 26, 66, 24, 26, 56, 99, 47, 66, 99, 99];
const DCT_SCALE = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.5411961, 0.275899379];
const BIT_LENGTH = new Uint8Array(1 << 15);
for (let i = 1; i < BIT_LENGTH.length; i++) BIT_LENGTH[i] = 32 - Math.clz32(i);

/** Tabel kuantisasi dengan skala mutu 1–100 yang sama seperti libjpeg (dan hampir semua aplikasi lain). */
function quantTable(isLuma, quality) {
  const scale = quality < 50 ? Math.floor(5000 / quality) : 200 - quality * 2;
  return Uint8Array.from({ length: 64 }, (_, i) => {
    const row = i >> 3;
    const col = i & 7;
    const base = isLuma ? LUMA_QUANT[i] : row < 4 && col < 4 ? CHROMA_QUANT[row * 4 + col] : 99;
    return clamp(Math.floor((base * scale + 50) / 100), 1, 255);
  });
}

/** DCT maju AAN satu dimensi, di tempat. */
function dctPass(d, o, s) {
  const s07 = d[o] + d[o + 7 * s], d07 = d[o] - d[o + 7 * s];
  const s16 = d[o + s] + d[o + 6 * s], d16 = d[o + s] - d[o + 6 * s];
  const s25 = d[o + 2 * s] + d[o + 5 * s], d25 = d[o + 2 * s] - d[o + 5 * s];
  const s34 = d[o + 3 * s] + d[o + 4 * s], d34 = d[o + 3 * s] - d[o + 4 * s];
  const e0 = s07 + s34, e3 = s07 - s34, e1 = s16 + s25, e2 = s16 - s25;
  d[o] = e0 + e1;
  d[o + 4 * s] = e0 - e1;
  const z1 = (e2 + e3) * 0.707106781;
  d[o + 2 * s] = e3 + z1;
  d[o + 6 * s] = e3 - z1;
  const f0 = d34 + d25, f1 = d25 + d16, f2 = d16 + d07;
  const z5 = (f0 - f2) * 0.382683433;
  const z2 = 0.5411961 * f0 + z5;
  const z4 = 1.306562965 * f2 + z5;
  const z3 = f1 * 0.707106781;
  const g1 = d07 + z3, g2 = d07 - z3;
  d[o + 5 * s] = g2 + z2;
  d[o + 3 * s] = g2 - z2;
  d[o + s] = g1 + z4;
  d[o + 7 * s] = g1 - z4;
}

/** Tabel Huffman optimal (lampiran K.2 standar JPEG), panjang kode dibatasi 16 bit. */
function buildHuffmanTable(counts) {
  const freq = new Float64Array(257);
  freq.set(counts);
  freq[256] = 1; // menjamin tidak ada kode yang seluruhnya bit 1
  const size = new Int32Array(257);
  const next = new Int32Array(257).fill(-1);
  for (;;) {
    let a = -1, b = -1;
    for (let i = 0; i < 257; i++) if (freq[i] && (a < 0 || freq[i] <= freq[a])) a = i;
    for (let i = 0; i < 257; i++) if (freq[i] && i !== a && (b < 0 || freq[i] <= freq[b])) b = i;
    if (b < 0) break;
    freq[a] += freq[b];
    freq[b] = 0;
    for (size[a]++; next[a] >= 0; ) size[(a = next[a])]++;
    next[a] = b;
    for (size[b]++; next[b] >= 0; ) size[(b = next[b])]++;
  }
  const bits = new Int32Array(258);
  for (let i = 0; i < 257; i++) if (size[i]) bits[size[i]]++;
  for (let i = 257; i > 16; i--) {
    while (bits[i] > 0) {
      let j = i - 2;
      while (!bits[j]) j--;
      bits[i] -= 2;
      bits[i - 1]++;
      bits[j + 1] += 2;
      bits[j]--;
    }
  }
  let longest = 16;
  while (longest > 0 && !bits[longest]) longest--;
  bits[longest]--;
  const values = [];
  for (let s = 1; s < 258; s++) for (let i = 0; i < 256; i++) if (size[i] === s) values.push(i);
  return { bits: [...bits.subarray(1, 17)], values };
}

/**
 * Encoder JPEG baseline dengan Huffman optimal dan subsampling warna 4:2:0.
 *
 * asJPEG() milik MuPDF selalu 4:4:4 progresif dan membutuhkan seluruh piksel sekaligus. Encoder ini
 * 25–40% lebih kecil pada mutu yang sama, menerima baris secara bertahap, dan hasil baseline-nya
 * terbaca semua aplikasi. Komponen: 1 (abu-abu), 3 (RGB), 4 (CMYK, disimpan sebagai YCCK).
 */
class JpegEncoder {
  constructor({ width, height, components, quality, subsample = true, dpi = 0 }) {
    const q = clamp(Math.round(quality), 1, 100);
    const h = components > 1 && subsample ? 2 : 1;
    Object.assign(this, { width, height, n: components, h, dpi });
    this.quant = [quantTable(true, q), quantTable(false, q)];
    this.divisors = this.quant.map((t) => Float32Array.from(t, (v, i) => 1 / (v * DCT_SCALE[i >> 3] * DCT_SCALE[i & 7] * 8)));
    this.unit = 8 * h;
    this.columns = Math.ceil(width / this.unit);
    this.span = this.columns * this.unit;
    // Bidang Y, Cb, Cr, K untuk satu baris MCU
    this.planes = Array.from({ length: components }, () => new Float32Array(this.span * this.unit));
    this.filled = 0;
    this.rowsDone = 0;
    this.predictors = new Int32Array(components);
    this.counts = Array.from({ length: 4 }, () => new Uint32Array(256));
    this.tokens = [];
    this.current = new Uint32Array(1 << 18);
    this.used = 0;
    this.block = new Float32Array(64);
  }

  /** `samples` = baris rapat (width × components bait per baris). */
  write(samples) {
    const { width, n, span, planes } = this;
    const stride = width * n;
    for (let s = 0; s + stride <= samples.length; s += stride) {
      let o = this.filled * span;
      const end = o + span;
      const [Y, Cb, Cr, K] = planes;
      if (n === 1) for (let x = 0, p = s; x < width; x++) Y[o++] = samples[p++] - 128;
      else {
        for (let x = 0, p = s; x < width; x++, p += n, o++) {
          let r = samples[p], g = samples[p + 1], b = samples[p + 2];
          if (n === 4) {
            r = 255 - r;
            g = 255 - g;
            b = 255 - b;
            K[o] = samples[p + 3] - 128;
          }
          Y[o] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
          Cb[o] = -0.168735892 * r - 0.331264108 * g + 0.5 * b;
          Cr[o] = 0.5 * r - 0.418687589 * g - 0.081312411 * b;
        }
      }
      for (const plane of planes) plane.fill(plane[o - 1], o, end);
      this.rowsDone++;
      if (++this.filled === this.unit) this.flushUnits();
    }
  }

  flushUnits() {
    const { span, unit, planes, h } = this;
    for (; this.filled < unit; this.filled++) {
      const at = this.filled * span;
      for (const plane of planes) plane.copyWithin(at, at - span, at);
    }
    this.filled = 0;
    const half = span >> 1;
    const parts = planes.map((plane, i) => {
      const chroma = i === 1 || i === 2;
      if (!chroma || h === 1) return { plane, span, h, table: chroma ? 1 : 0 };
      const small = new Float32Array(half * 8);
      for (let y = 0, o = 0; y < 8; y++) {
        for (let x = 0, p = y * 2 * span; x < half; x++, p += 2) {
          small[o++] = (plane[p] + plane[p + 1] + plane[p + span] + plane[p + span + 1]) * 0.25;
        }
      }
      return { plane: small, span: half, h: 1, table: 1 };
    });
    for (let m = 0; m < this.columns; m++) {
      for (let i = 0; i < parts.length; i++) {
        const c = parts[i];
        for (let by = 0; by < c.h; by++) {
          for (let bx = 0; bx < c.h; bx++) this.encodeBlock(c.plane, by * 8 * c.span + (m * c.h + bx) * 8, c.span, i, c.table);
        }
      }
    }
  }

  encodeBlock(plane, at, span, component, table) {
    const d = this.block;
    for (let y = 0, o = 0; y < 8; y++, at += span) for (let x = 0; x < 8; x++) d[o++] = plane[at + x];
    for (let i = 0; i < 64; i += 8) dctPass(d, i, 1);
    for (let i = 0; i < 8; i++) dctPass(d, i, 8);
    const div = this.divisors[table];
    if (this.used + 80 > this.current.length) {
      this.tokens.push(this.current.subarray(0, this.used));
      this.current = new Uint32Array(1 << 18);
      this.used = 0;
    }
    const out = this.current;
    let p = this.used;
    const dc = Math.round(d[0] * div[0]);
    const diff = dc - this.predictors[component];
    this.predictors[component] = dc;
    const size = BIT_LENGTH[diff < 0 ? -diff : diff];
    const dcCounts = this.counts[table * 2];
    const acCounts = this.counts[table * 2 + 1];
    dcCounts[size]++;
    // token: [tabel 2 bit][simbol 8 bit][nilai 16 bit]
    out[p++] = (table << 25) | (size << 16) | (diff < 0 ? diff + (1 << size) - 1 : diff);
    const ac = (table << 25) | (1 << 24);
    let run = 0;
    for (let k = 1; k < 64; k++) {
      const z = ZIGZAG[k];
      const f = d[z] * div[z];
      const v = f < 0 ? (f - 0.5) | 0 : (f + 0.5) | 0;
      if (v === 0) {
        run++;
        continue;
      }
      for (; run > 15; run -= 16) {
        acCounts[0xf0]++;
        out[p++] = ac | (0xf0 << 16);
      }
      const bits = BIT_LENGTH[v < 0 ? -v : v];
      const symbol = (run << 4) | bits;
      acCounts[symbol]++;
      out[p++] = ac | (symbol << 16) | (v < 0 ? v + (1 << bits) - 1 : v);
      run = 0;
    }
    if (run) {
      acCounts[0]++;
      out[p++] = ac;
    }
    this.used = p;
  }

  finish() {
    if (this.filled) this.flushUnits();
    this.tokens.push(this.current.subarray(0, this.used));
    const { n, h, counts } = this;
    const tableCount = n > 1 ? 2 : 1;
    const tables = counts.slice(0, tableCount * 2).map(buildHuffmanTable);
    const code = new Uint16Array(1024);
    const length = new Uint8Array(1024);
    let bitTotal = 0;
    tables.forEach((t, i) => {
      let c = 0;
      let k = 0;
      for (let l = 1; l <= 16; l++, c <<= 1) {
        for (let j = 0; j < t.bits[l - 1]; j++) {
          const symbol = t.values[k++];
          code[i * 256 + symbol] = c++;
          length[i * 256 + symbol] = l;
          bitTotal += counts[i][symbol] * (l + (symbol & 15));
        }
      }
    });

    const head = [0xff, 0xd8];
    const u16 = (v) => head.push((v >> 8) & 255, v & 255);
    if (n === 4) {
      head.push(0xff, 0xee);
      u16(14);
      head.push(...Buffer.from('Adobe', 'latin1'), 0, 100, 0, 0, 0, 0, 2); // 2 = YCCK
    } else {
      const density = Math.round(clamp(this.dpi, 0, 65535));
      head.push(0xff, 0xe0);
      u16(16);
      head.push(0x4a, 0x46, 0x49, 0x46, 0, 1, 1, density ? 1 : 0);
      u16(density || 1);
      u16(density || 1);
      head.push(0, 0);
    }
    for (let t = 0; t < tableCount; t++) {
      head.push(0xff, 0xdb);
      u16(67);
      head.push(t, ...Array.from(ZIGZAG, (z) => this.quant[t][z]));
    }
    head.push(0xff, 0xc0);
    u16(8 + 3 * n);
    head.push(8);
    u16(this.height);
    u16(this.width);
    head.push(n);
    const isChroma = (i) => i === 1 || i === 2;
    for (let i = 0; i < n; i++) head.push(i + 1, isChroma(i) ? 0x11 : (h << 4) | h, isChroma(i) ? 1 : 0);
    tables.forEach((t, i) => {
      head.push(0xff, 0xc4);
      u16(19 + t.values.length);
      head.push(((i & 1) << 4) | (i >> 1), ...t.bits, ...t.values);
    });
    head.push(0xff, 0xda);
    u16(6 + 2 * n);
    head.push(n);
    for (let i = 0; i < n; i++) head.push(i + 1, isChroma(i) ? 0x11 : 0);
    head.push(0, 63, 0);

    let out = Buffer.allocUnsafe(Math.ceil(bitTotal / 8) + Math.ceil(bitTotal / 320) + 1024);
    let p = 0;
    let acc = 0;
    let held = 0;
    const put = (value, bits) => {
      acc = (acc << bits) | value;
      held += bits;
      while (held >= 8) {
        const byte = (acc >> (held - 8)) & 255;
        if (p + 2 > out.length) out = Buffer.concat([out, Buffer.allocUnsafe(out.length >> 1)]);
        out[p++] = byte;
        if (byte === 255) out[p++] = 0;
        held -= 8;
      }
      acc &= (1 << held) - 1;
    };
    for (const chunk of this.tokens) {
      for (let i = 0; i < chunk.length; i++) {
        const token = chunk[i];
        const symbol = token >>> 16;
        put(code[symbol], length[symbol]);
        const extra = symbol & 15;
        if (extra) put(token & 0xffff, extra);
      }
    }
    if (held) put((1 << (8 - held)) - 1, 8 - held);
    this.tokens = [];
    return Buffer.concat([Buffer.from(head), out.subarray(0, p), Buffer.from([0xff, 0xd9])]);
  }
}

function encodeJpeg({ data, ...options }) {
  const encoder = new JpegEncoder(options);
  encoder.write(data);
  return encoder.finish();
}

/** Susun ulang profil ICC dari potongan-potongan APP2. */
function joinIccChunks(chunks) {
  if (!chunks.length) return null;
  const sorted = [...chunks].sort((a, b) => a[12] - b[12]);
  return sorted.length === sorted[0][13] ? Buffer.concat(sorted.map((c) => c.subarray(14))) : null;
}

/** Jumlah komponen warna sebuah profil ICC, atau 0 bila datanya bukan profil yang sah. */
function iccComponents(icc) {
  if (!icc || icc.length < 132 || icc.toString('latin1', 36, 40) !== 'acsp') return 0;
  return { 'GRAY': 1, 'RGB ': 3, 'CMYK': 4 }[icc.toString('latin1', 16, 20)] || 0;
}

/** Baca header JPEG: ukuran, komponen, resolusi, orientasi EXIF, profil ICC, dan perkiraan mutu. */
function parseJpeg(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const info = { orientation: 1, dpiX: 0, dpiY: 0, adobeTransform: null, icc: null, lumaQuality: 0 };
  const iccChunks = [];
  let exif = null;
  for (let at = 2; at + 4 <= bytes.length; ) {
    if (bytes[at] !== 0xff) {
      at++;
      continue;
    }
    const marker = bytes[at + 1];
    if (marker === 0xff || marker === 0 || marker === 1 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += marker === 0xff ? 1 : 2;
      continue;
    }
    if (marker === 0xd9) break;
    const length = bytes.readUInt16BE(at + 2);
    const data = bytes.subarray(at + 4, at + 2 + length);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && data.length >= 6) {
      info.sof = marker & 15;
      info.precision = data[0];
      info.height = data.readUInt16BE(1);
      info.width = data.readUInt16BE(3);
      info.components = data[5];
      info.componentIds = Array.from({ length: data[5] }, (_, i) => data[6 + i * 3]);
    } else if (marker === 0xe0 && data.toString('latin1', 0, 4) === 'JFIF' && data.length >= 12) {
      const factor = { 1: 1, 2: 2.54 }[data[7]] || 0;
      info.dpiX = data.readUInt16BE(8) * factor;
      info.dpiY = data.readUInt16BE(10) * factor;
    } else if (marker === 0xe1 && data.toString('latin1', 0, 6) === 'Exif\0\0') {
      exif = exif || readExif(data.subarray(6));
    } else if (marker === 0xe2 && data.toString('latin1', 0, 11) === 'ICC_PROFILE') {
      iccChunks.push(data);
    } else if (marker === 0xee && data.toString('latin1', 0, 5) === 'Adobe') {
      info.adobeTransform = data[11];
    } else if (marker === 0xdb && !info.lumaQuality && (data[0] & 15) === 0) {
      const wide = data[0] >> 4;
      let sum = 0;
      for (let k = 0; k < 64; k++) sum += ((wide ? data.readUInt16BE(1 + k * 2) : data[1 + k]) * 100) / LUMA_QUANT[ZIGZAG[k]];
      const scale = sum / 64;
      info.lumaQuality = Math.round(clamp(scale <= 100 ? (200 - scale) / 2 : 5000 / scale, 1, 100));
    } else if (marker === 0xda) {
      info.scanAt = at;
      break;
    }
    at += 2 + length;
  }
  if (!info.width || !info.components) return null;
  if (exif) {
    info.orientation = exif.orientation || 1;
    if (!info.dpiX && exif.dpiX) Object.assign(info, { dpiX: exif.dpiX, dpiY: exif.dpiY });
  }
  // Tanpa penanda Adobe, komponen bernama "R", "G", "B" berarti datanya tidak pernah diubah ke YCbCr
  info.storedAsRgb = info.adobeTransform === null && String(info.componentIds) === '82,71,66';
  const icc = joinIccChunks(iccChunks);
  info.icc = iccComponents(icc) === info.components ? icc : null;
  // Dicari setelah awal data gambar, karena gambar mini di dalam EXIF punya penanda akhirnya sendiri
  info.complete = Boolean(info.scanAt) && bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) > info.scanAt;
  return info;
}

/**
 * Posisi tepat sesudah penanda akhir gambar. Ponsel sering menempelkan data lain di belakangnya: video "foto
 * bergerak", gambar kedua, atau catatan aplikasi. Tanpa penanda akhir, seluruh data dianggap milik gambar.
 */
function findJpegEnd(bytes, scanAt) {
  for (let at = scanAt; at + 4 <= bytes.length; ) {
    at += 2 + bytes.readUInt16BE(at + 2);
    // Lewati data gambar sampai penanda berikutnya; FF 00 dan RST0–7 adalah bagian dari data itu
    for (;;) {
      at = bytes.indexOf(0xff, at);
      if (at < 0 || at + 1 >= bytes.length) return bytes.length;
      const marker = bytes[at + 1];
      if (marker === 0xff) at++;
      else if (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) at += 2;
      else break;
    }
    if (bytes[at + 1] === 0xd9) return at + 2;
  }
  return bytes.length;
}

/**
 * Buang EXIF (termasuk lokasi GPS), XMP, IPTC, komentar, dan data tempelan di belakang gambar dari sebuah JPEG
 * tanpa menyentuh gambarnya. null bila tidak ada yang perlu dibuang atau strukturnya tidak dikenali.
 */
function stripJpegMetadata(bytes) {
  const end = parseJpeg(bytes)?.scanAt;
  if (!end) return null;
  const parts = [bytes.subarray(0, 2)];
  for (let at = 2; at < end; ) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at++;
      continue;
    }
    const next = at + 2 + bytes.readUInt16BE(at + 2);
    // Yang memengaruhi tampilan hanya APP0 (JFIF), APP2 (profil warna), dan APP14 (jenis warna Adobe)
    const isPrivate = marker === 0xfe || (marker >= 0xe0 && marker <= 0xef && ![0xe0, 0xe2, 0xee].includes(marker));
    if (!isPrivate) parts.push(bytes.subarray(at, next));
    at = next;
  }
  const clean = Buffer.concat([...parts, bytes.subarray(end, findJpegEnd(bytes, end))]);
  return clean.length < bytes.length && parseJpeg(clean)?.complete ? clean : null;
}

// ============================================================================
// 4. TIFF & EXIF
// ============================================================================
const TIFF_TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/** Direktori TIFF (juga struktur di dalam EXIF) sebagai daftar Map tag → array nilai. */
function parseTiffDirectories(bytes, limit = 5000) {
  const order = bytes.toString('latin1', 0, 2);
  if (bytes.length < 8 || (order !== 'II' && order !== 'MM')) return [];
  const le = order === 'II';
  const u16 = (p) => (le ? bytes.readUInt16LE(p) : bytes.readUInt16BE(p));
  const u32 = (p) => (le ? bytes.readUInt32LE(p) : bytes.readUInt32BE(p));
  if (u16(2) !== 42) return [];
  const dirs = [];
  const seen = new Set();
  let at = u32(4);
  while (at && at + 2 <= bytes.length && !seen.has(at) && dirs.length < limit) {
    seen.add(at);
    const tags = new Map();
    const count = u16(at);
    for (let i = 0; i < count; i++) {
      const e = at + 2 + i * 12;
      if (e + 12 > bytes.length) break;
      const type = u16(e + 2);
      const n = u32(e + 4);
      const size = (TIFF_TYPE_SIZE[type] || 0) * n;
      const p = size <= 4 ? e + 8 : u32(e + 8);
      if (!size || p + size > bytes.length) continue;
      const values = [];
      for (let k = 0; k < n; k++) {
        if (type === 3) values.push(u16(p + k * 2));
        else if (type === 4) values.push(u32(p + k * 4));
        else if (type === 5) values.push(u32(p + k * 8) / (u32(p + k * 8 + 4) || 1));
        else if (type === 1 || type === 7) values.push(bytes[p + k]);
        else break;
      }
      tags.set(u16(e), values);
    }
    dirs.push(tags);
    const link = at + 2 + count * 12;
    at = link + 4 <= bytes.length ? u32(link) : 0;
  }
  return dirs;
}

function tiffResolution(tags) {
  const unit = (tags.get(296) || [2])[0];
  const factor = unit === 2 ? 1 : unit === 3 ? 2.54 : 0;
  return { dpiX: ((tags.get(282) || [0])[0] || 0) * factor, dpiY: ((tags.get(283) || [0])[0] || 0) * factor };
}

function readExif(bytes) {
  try {
    const [main] = parseTiffDirectories(bytes, 1);
    if (!main) return {};
    const orientation = (main.get(274) || [1])[0];
    return { orientation: orientation >= 1 && orientation <= 8 ? orientation : 1, ...tiffResolution(main) };
  } catch {
    return {}; // EXIF rusak tidak boleh menggagalkan gambarnya
  }
}

/**
 * Penulis TIFF banyak halaman: RGB/abu-abu 8 bit, kompresi Deflate dengan prediktor horizontal.
 * Tiap strip langsung ditulis ke `file` (disk atau memori) sehingga jumlah halaman tidak dibatasi memori.
 * Halaman yang batal di tengah jalan cukup ditinggalkan: datanya tidak pernah dirujuk.
 */
function createTiffWriter(file) {
  file.write(Buffer.from([0x49, 0x49, 42, 0, 0, 0, 0, 0]));
  let linkAt = 4;
  let page = null;
  const align = () => file.size % 2 && file.write(Buffer.alloc(1));
  return {
    beginPage({ width, height, channels, dpi }) {
      page = { width, height, channels, dpi, offsets: [], sizes: [], rowsPerStrip: Math.max(1, Math.floor((1 << 18) / (width * channels))), pending: null };
    },
    async write(rows) {
      const stride = page.width * page.channels;
      const n = page.channels;
      const data = page.pending ? Buffer.concat([page.pending, rows]) : rows;
      const size = page.rowsPerStrip * stride;
      const usable = data.length - (data.length % size);
      page.pending = usable < data.length ? Buffer.from(data.subarray(usable)) : null;
      for (let s = 0; s < usable; s += size) await this.writeStrip(data.subarray(s, s + size), stride, n);
    },
    async writeStrip(part, stride, n) {
      const out = Buffer.allocUnsafe(part.length);
      for (let p = 0; p < part.length; p += stride) {
        for (let x = 0; x < stride; x++) out[p + x] = x < n ? part[p + x] : part[p + x] - part[p + x - n];
      }
      const packed = await deflate(out, { level: 6 });
      align();
      page.offsets.push(file.write(packed));
      page.sizes.push(packed.length);
    },
    async endPage() {
      const { width, height, channels, dpi, offsets, sizes, rowsPerStrip } = page;
      if (page.pending) await this.writeStrip(page.pending, width * channels, channels);
      align();
      const u32 = (values) => Buffer.from(Uint32Array.from(values).buffer);
      const u16 = (values) => Buffer.from(Uint16Array.from(values).buffer);
      const rational = u32([Math.round(dpi * 1000), 1000]);
      const entries = [
        [256, 4, 1, u32([width])],
        [257, 4, 1, u32([height])],
        [258, 3, channels, u16(Array(channels).fill(8))],
        [259, 3, 1, u16([8])],
        [262, 3, 1, u16([channels === 1 ? 1 : 2])],
        [273, 4, offsets.length, u32(offsets)],
        [277, 3, 1, u16([channels])],
        [278, 4, 1, u32([rowsPerStrip])],
        [279, 4, sizes.length, u32(sizes)],
        [282, 5, 1, rational],
        [283, 5, 1, rational],
        [296, 3, 1, u16([2])],
        [317, 3, 1, u16([2])],
      ];
      const dir = Buffer.alloc(2 + entries.length * 12 + 4);
      dir.writeUInt16LE(entries.length, 0);
      entries.forEach(([tag, type, count, value], i) => {
        const p = 2 + i * 12;
        dir.writeUInt16LE(tag, p);
        dir.writeUInt16LE(type, p + 2);
        dir.writeUInt32LE(count, p + 4);
        if (value.length <= 4) value.copy(dir, p + 8);
        else {
          align();
          dir.writeUInt32LE(file.write(value), p + 8);
        }
      });
      align();
      const at = file.write(dir);
      if (file.size > 0xffffffff) {
        throw new UserError('Hasil TIFF melebihi 4 GB, batas format TIFF. Turunkan resolusi, pilih sebagian halaman, atau simpan satu file per halaman.');
      }
      const link = Buffer.alloc(4);
      link.writeUInt32LE(at, 0);
      file.overwrite(linkAt, link);
      linkAt = at + 2 + entries.length * 12;
      page = null;
    },
    finish: () => file.commit(),
    cleanup: () => file.cleanup(),
  };
}

// ============================================================================
// 5. CCITT GRUP 4 (hitam-putih 1 bit)
// ============================================================================
// Kode panjang deret: indeks 0–63 = kode akhir, 64+ = kode kelipatan 64. Format "kode dalam biner".
const WHITE_RUNS = (
  '00110101 000111 0111 1000 1011 1100 1110 1111 10011 10100 00111 01000 001000 000011 110100 110101 101010 101011 0100111 0001100 0001000 0010111 ' +
  '0000011 0000100 0101000 0101011 0010011 0100100 0011000 00000010 00000011 00011010 00011011 00010010 00010011 00010100 00010101 00010110 00010111 ' +
  '00101000 00101001 00101010 00101011 00101100 00101101 00000100 00000101 00001010 00001011 01010010 01010011 01010100 01010101 00100100 00100101 ' +
  '01011000 01011001 01011010 01011011 01001010 01001011 00110010 00110011 00110100 ' +
  '11011 10010 010111 0110111 00110110 00110111 01100100 01100101 01101000 01100111 011001100 011001101 011010010 011010011 011010100 011010101 ' +
  '011010110 011010111 011011000 011011001 011011010 011011011 010011000 010011001 010011010 011000 010011011'
).split(' ');
const BLACK_RUNS = (
  '0000110111 010 11 10 011 0011 0010 00011 000101 000100 0000100 0000101 0000111 00000100 00000111 000011000 0000010111 0000011000 0000001000 ' +
  '00001100111 00001101000 00001101100 00000110111 00000101000 00000010111 00000011000 000011001010 000011001011 000011001100 000011001101 ' +
  '000001101000 000001101001 000001101010 000001101011 000011010010 000011010011 000011010100 000011010101 000011010110 000011010111 000001101100 ' +
  '000001101101 000011011010 000011011011 000001010100 000001010101 000001010110 000001010111 000001100100 000001100101 000001010010 000001010011 ' +
  '000000100100 000000110111 000000111000 000000100111 000000101000 000001011000 000001011001 000000101011 000000101100 000001011010 000001100110 ' +
  '000001100111 ' +
  '0000001111 000011001000 000011001001 000001011011 000000110011 000000110100 000000110101 0000001101100 0000001101101 0000001001010 0000001001011 ' +
  '0000001001100 0000001001101 0000001110010 0000001110011 0000001110100 0000001110101 0000001110110 0000001110111 0000001010010 0000001010011 ' +
  '0000001010100 0000001010101 0000001011010 0000001011011 0000001100100 0000001100101'
).split(' ');
const LONG_RUNS = (
  '00000001000 00000001100 00000001101 000000010010 000000010011 000000010100 000000010101 000000010110 000000010111 000000011100 000000011101 ' +
  '000000011110 000000011111'
).split(' ');
const toCodes = (list) => [...list, ...LONG_RUNS].map((s) => [parseInt(s, 2), s.length]);
const RUN_CODES = [toCodes(WHITE_RUNS), toCodes(BLACK_RUNS)];
const VERTICAL_CODES = { 0: [1, 1], 1: [3, 3], 2: [3, 6], 3: [3, 7], '-1': [2, 3], '-2': [2, 6], '-3': [2, 7] };

/** Posisi pergantian warna dalam satu baris; dimulai dari putih dan diakhiri penjaga selebar baris. */
function findTransitions(bits, start, width, invert, out) {
  let n = 0;
  let color = 1; // bit 1 = putih
  const flip = invert ? 0xff : 0;
  for (let x = 0; x < width; x += 8) {
    const byte = bits[start + (x >> 3)] ^ flip;
    if (byte === (color ? 0xff : 0)) continue;
    const end = Math.min(8, width - x);
    for (let b = 0; b < end; b++) {
      if (((byte >> (7 - b)) & 1) !== color) {
        out[n++] = x + b;
        color ^= 1;
      }
    }
  }
  out[n] = out[n + 1] = out[n + 2] = width;
  return n;
}

/** Kompresi CCITT Grup 4 tanpa kehilangan data. `bits` = baris 1 bit rapat per bait; `blackIs1` membalik arti bit. */
function encodeG4(bits, width, height, blackIs1 = false) {
  const stride = Math.ceil(width / 8);
  let ref = new Int32Array(width + 4).fill(width);
  let cur = new Int32Array(width + 4);
  let out = Buffer.allocUnsafe(Math.max(1024, (stride * height) >> 2));
  let p = 0;
  let acc = 0;
  let held = 0;
  const put = (value, length) => {
    acc = (acc << length) | value;
    held += length;
    while (held >= 8) {
      if (p === out.length) out = Buffer.concat([out, Buffer.allocUnsafe(out.length)]);
      out[p++] = (acc >> (held - 8)) & 255;
      held -= 8;
    }
    acc &= (1 << held) - 1;
  };
  const putRun = (length, color) => {
    const codes = RUN_CODES[color];
    for (; length > 2623; length -= 2560) put(...codes[codes.length - 1]);
    if (length > 63) put(...codes[63 + (length >> 6)]);
    put(...codes[length & 63]);
  };
  for (let y = 0; y < height; y++) {
    findTransitions(bits, y * stride, width, blackIs1, cur);
    let a0 = -1;
    let color = 0;
    let ci = 0;
    let ri = 0;
    while (a0 < width) {
      // b1 = pergantian pertama di baris acuan, di kanan a0, menuju warna yang berlawanan
      while (ri > 1 && ref[ri - 2] > a0) ri -= 2;
      if ((ri & 1) !== color) ri += ri > 0 && ref[ri - 1] > a0 ? -1 : 1;
      while (ref[ri] <= a0 && ref[ri] < width) ri += 2;
      const b1 = ref[ri];
      const b2 = b1 < width ? ref[ri + 1] : width;
      const a1 = cur[ci];
      if (b2 < a1) {
        put(1, 4);
        a0 = b2;
        continue;
      }
      const d = a1 - b1;
      if (d >= -3 && d <= 3) {
        put(...VERTICAL_CODES[d]);
        a0 = a1;
        color ^= 1;
        ci++;
      } else {
        const a2 = a1 < width ? cur[ci + 1] : width;
        put(1, 3);
        putRun(a1 - Math.max(0, a0), color);
        putRun(a2 - a1, color ^ 1);
        a0 = a2;
        ci += 2;
      }
    }
    [ref, cur] = [cur, ref];
  }
  put(1, 12);
  put(1, 12);
  if (held) put(0, 8 - held);
  return out.subarray(0, p);
}

// ============================================================================
// 6. PIKSEL: UBAH UKURAN, PALET, STREAM GAMBAR
// ============================================================================
/** Bobot tiap piksel hasil. Lebar kernel mengikuti rasio pengecilan supaya tidak ada piksel sumber yang terlewat. */
function resampleWeights(from, to, smooth) {
  const ratio = Math.max(1, from / to);
  const support = (smooth ? 1 : 2) * ratio;
  const taps = Math.min(from, Math.ceil(support * 2) + 1);
  const starts = new Int32Array(to);
  const weights = new Float32Array(to * taps);
  const kernel = (x) => {
    const t = Math.abs(x);
    if (smooth) return t < 1 ? 1 - t : 0;
    if (t < 1) return 1.5 * t * t * t - 2.5 * t * t + 1;
    return t < 2 ? -0.5 * t * t * t + 2.5 * t * t - 4 * t + 2 : 0;
  };
  for (let i = 0; i < to; i++) {
    const center = ((i + 0.5) * from) / to - 0.5;
    const first = Math.ceil(center - support);
    const start = clamp(first, 0, from - taps);
    starts[i] = start;
    let sum = 0;
    for (let k = first; k <= center + support; k++) {
      const w = kernel((k - center) / ratio);
      weights[i * taps + clamp(k, start, start + taps - 1) - start] += w; // di tepi gambar, piksel tepi diulang
      sum += w;
    }
    for (let t = 0; t < taps; t++) weights[i * taps + t] /= sum;
  }
  return { starts, weights, taps };
}

/**
 * Ubah ukuran piksel 8 bit. Bicubic untuk gambar; `smooth` (tanpa lonjakan negatif) untuk mask
 * transparansi supaya tidak muncul garis halo di tepinya.
 */
function resample(src, w, h, n, dw, dh, smooth = false) {
  const X = resampleWeights(w, dw, smooth);
  const Y = resampleWeights(h, dh, smooth);
  const line = dw * n;
  const ring = Array.from({ length: Y.taps }, () => new Float32Array(line));
  const sum = new Float32Array(line);
  const out = Buffer.allocUnsafe(line * dh);
  const shrinkRow = (row, to) => {
    const { starts, weights, taps } = X;
    for (let x = 0, o = 0, k = 0; x < dw; x++) {
      let p = row + starts[x] * n;
      if (n === 1) {
        let a = 0;
        for (let t = 0; t < taps; t++) a += weights[k++] * src[p++];
        to[o++] = a;
      } else if (n === 3) {
        let a = 0, b = 0, c = 0;
        for (let t = 0; t < taps; t++, p += 3) {
          const f = weights[k++];
          a += f * src[p];
          b += f * src[p + 1];
          c += f * src[p + 2];
        }
        to[o++] = a;
        to[o++] = b;
        to[o++] = c;
      } else {
        for (let c = 0; c < n; c++) {
          let a = 0;
          for (let t = 0; t < taps; t++) a += weights[k + t] * src[p + t * n + c];
          to[o++] = a;
        }
        k += taps;
      }
    }
  };
  let ready = 0;
  for (let y = 0, o = 0; y < dh; y++) {
    const first = Y.starts[y];
    for (ready = Math.max(ready, first); ready < first + Y.taps; ready++) shrinkRow(ready * w * n, ring[ready % Y.taps]);
    sum.fill(0);
    for (let t = 0; t < Y.taps; t++) {
      const f = Y.weights[y * Y.taps + t];
      if (!f) continue;
      const row = ring[(first + t) % Y.taps];
      for (let x = 0; x < line; x++) sum[x] += f * row[x];
    }
    for (let x = 0; x < line; x++) {
      const v = sum[x] + 0.5;
      out[o++] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  return out;
}

/** Perkecil gambar 1 bit dengan merata-ratakan lalu membulatkan, sehingga tebal garis teks tetap terjaga. */
function resampleBits(bits, w, h, dw, dh) {
  const gray = resample(unpackBits(bits, w, h, 1).map((v) => (v ? 255 : 0)), w, h, 1, dw, dh, true);
  return packBits(gray.map((v) => (v > 127 ? 1 : 0)), dw, dh, 1);
}

function unpackBits(data, w, h, bpc) {
  const stride = Math.ceil((w * bpc) / 8);
  const out = Buffer.allocUnsafe(w * h);
  const mask = (1 << bpc) - 1;
  for (let y = 0, o = 0; y < h; y++) {
    const p = y * stride;
    for (let x = 0, bit = 0; x < w; x++, bit += bpc) out[o++] = (data[p + (bit >> 3)] >> (8 - bpc - (bit & 7))) & mask;
  }
  return out;
}

function packBits(values, w, h, bpc) {
  if (bpc === 8) return values;
  const stride = Math.ceil((w * bpc) / 8);
  const out = Buffer.alloc(stride * h);
  for (let y = 0, i = 0; y < h; y++) {
    const p = y * stride;
    for (let x = 0, bit = 0; x < w; x++, bit += bpc) out[p + (bit >> 3)] |= values[i++] << (8 - bpc - (bit & 7));
  }
  return out;
}

/** Daftar warna unik (maksimal `limit`) dan indeks tiap piksel, atau null bila warnanya terlalu banyak. */
function buildPalette(px, n, limit = 256) {
  const total = Math.floor(px.length / n);
  const keys = new Int32Array(1024);
  const slots = new Int16Array(1024).fill(-1);
  const colors = [];
  const indexes = Buffer.allocUnsafe(total);
  let lastKey = 0;
  let last = -1;
  for (let i = 0, p = 0; i < total; i++, p += n) {
    const key = n === 1 ? px[p] : n === 3 ? (px[p] << 16) | (px[p + 1] << 8) | px[p + 2] : (px[p] << 24) | (px[p + 1] << 16) | (px[p + 2] << 8) | px[p + 3];
    if (key !== lastKey || last < 0) {
      let s = (Math.imul(key, 0x9e3779b1) >>> 22) & 1023;
      while (slots[s] >= 0 && keys[s] !== key) s = (s + 1) & 1023;
      if (slots[s] < 0) {
        if (colors.length === limit) return null;
        keys[s] = key;
        slots[s] = colors.length;
        colors.push(p);
      }
      lastKey = key;
      last = slots[s];
    }
    indexes[i] = last;
  }
  return { table: Buffer.concat(colors.map((p) => px.subarray(p, p + n))), count: colors.length, indexes };
}

const bitsFor = (count) => (count <= 2 ? 1 : count <= 4 ? 2 : count <= 16 ? 4 : 8);

/** Inflate yang ketat: data terpotong atau rusak menghasilkan null, tidak pernah isi sebagian. */
function inflateStrict(raw) {
  try {
    return zlib.inflateSync(raw, { maxOutputLength: 1 << 30 });
  } catch {
    return null;
  }
}

/** Baris piksel → data Flate untuk PDF, dengan atau tanpa prediktor PNG. */
async function flateImage({ data, width, height, colors, bpc }) {
  const stride = Math.ceil((width * colors * bpc) / 8);
  const rows = data.subarray(0, stride * height);
  const bpp = Math.max(1, (colors * bpc) >> 3);
  const { adaptive, strategy } = bpc >= 8 ? chooseDeflate(rows, stride, bpp) : { adaptive: false };
  if (!adaptive) return { raw: await deflate(rows, { level: 9 }), parms: null };
  return {
    raw: await deflate(filterRows(rows, stride, bpp, null, true), { level: 7, strategy }),
    parms: { Predictor: 15, Colors: colors, BitsPerComponent: bpc, Columns: width },
  };
}

const asBuffer = (muBuffer) => {
  try {
    return Buffer.from(muBuffer.asUint8Array());
  } finally {
    destroyQuietly(muBuffer);
  }
};
const readRaw = (ref) => asBuffer(ref.readRawStream());
const readDecoded = (ref) => asBuffer(ref.readStream());

const FILTER_NAMES = { Fl: 'FlateDecode', LZW: 'LZWDecode', A85: 'ASCII85Decode', AHx: 'ASCIIHexDecode', RL: 'RunLengthDecode', CCF: 'CCITTFaxDecode', DCT: 'DCTDecode' };
const nameOf = (obj, fallback = '') => (obj && obj.isName() ? obj.asName() : fallback);
const numberOf = (obj, fallback = 0) => (obj && obj.isNumber() ? obj.asNumber() : fallback);
const listOf = (obj) => {
  if (!obj || obj.isNull()) return [];
  if (!obj.isArray()) return [obj];
  return Array.from({ length: obj.length }, (_, i) => obj.get(i));
};
const filtersOf = (dict) => listOf(dict.get('Filter')).map((f) => FILTER_NAMES[nameOf(f)] || nameOf(f));
const IMAGE_CODECS = new Set(['DCTDecode', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode']);
const LOSSLESS_FILTERS = new Set(['FlateDecode', 'LZWDecode', 'ASCII85Decode', 'ASCIIHexDecode', 'RunLengthDecode']);

/**
 * File JPEG di dalam sebuah gambar PDF, juga bila masih dibungkus filter lain (ASCII85 lazim di PDF lama).
 * null bila gambarnya bukan JPEG, bungkusnya tidak dikenal, atau datanya rusak.
 */
function readJpeg(pdfDoc, ref, filters = filtersOf(ref)) {
  const wrappers = filters.slice(0, -1);
  if (filters.at(-1) !== 'DCTDecode' || !wrappers.every((f) => LOSSLESS_FILTERS.has(f))) return null;
  const raw = readRaw(ref);
  if (!wrappers.length) return raw;
  if (wrappers[0] === 'FlateDecode' && !inflateStrict(raw)) return null;
  const without = (key) => {
    const kept = pdfDoc.newArray();
    listOf(ref.get(key)).slice(0, wrappers.length).forEach((v) => kept.push(v));
    return kept;
  };
  const dict = pdfDoc.newDictionary();
  dict.put('Filter', without('Filter'));
  if (ref.get('DecodeParms').isArray()) dict.put('DecodeParms', without('DecodeParms'));
  const unwrapped = pdfDoc.addRawStream(raw, dict);
  try {
    return readDecoded(unwrapped);
  } finally {
    pdfDoc.deleteObject(unwrapped);
  }
}

/** Parameter milik DCTDecode (mis. ColorTransform), yang selalu menjadi filter terakhir. */
function jpegParms(ref) {
  const parms = ref.get('DecodeParms').isArray() ? listOf(ref.get('DecodeParms')).at(-1) : filtersOf(ref).length === 1 ? ref.get('DecodeParms') : null;
  return parms?.isDictionary() ? parms : null;
}

/** Keluarga dan jumlah komponen sebuah ColorSpace, atau null bila tidak dikenali. */
function describeColorSpace(cs, depth = 0) {
  if (!cs || cs.isNull() || depth > 4) return null;
  const device = { DeviceGray: 1, G: 1, CalGray: 1, DeviceRGB: 3, RGB: 3, CalRGB: 3, DeviceCMYK: 4, CMYK: 4 };
  if (cs.isName()) return device[cs.asName()] ? { family: cs.asName(), n: device[cs.asName()] } : null;
  if (!cs.isArray() || !cs.length) return null;
  const family = nameOf(cs.get(0));
  if (device[family]) return { family, n: device[family] };
  if (family === 'ICCBased') return { family, n: numberOf(cs.get(1, 'N')) };
  if (family === 'Lab') return { family, n: 3 };
  if (family === 'Separation') return { family, n: 1 };
  if (family === 'DeviceN') return { family, n: cs.get(1).isArray() ? cs.get(1).length : 0 };
  if (family === 'Indexed' || family === 'I') return { family: 'Indexed', n: 1, base: describeColorSpace(cs.get(1), depth + 1) };
  return null;
}

/** Ringkasan sebuah image XObject. `ref` harus berupa rujukan tidak langsung. */
function describeImage(ref) {
  const width = numberOf(ref.get('Width'));
  const height = numberOf(ref.get('Height'));
  const stencil = ref.get('ImageMask').isBoolean() && ref.get('ImageMask').asBoolean();
  const cs = stencil ? { family: 'DeviceGray', n: 1 } : describeColorSpace(ref.get('ColorSpace'));
  const bpc = stencil ? 1 : numberOf(ref.get('BitsPerComponent'), 8);
  const mask = ref.get('Mask');
  const softMask = ref.get('SMask');
  const decode = listOf(ref.get('Decode')).map((v) => numberOf(v));
  const usual = !decode.length || decode.every((v, i) => v === (i % 2 ? (cs?.family === 'Indexed' ? (1 << bpc) - 1 : 1) : 0));
  return {
    num: ref.asIndirect(),
    width,
    height,
    bpc,
    cs,
    stencil,
    filters: filtersOf(ref),
    colorKey: mask.isArray(),
    maskNum: mask.isStream() && mask.isIndirect() ? mask.asIndirect() : 0,
    softMaskNum: softMask.isStream() && softMask.isIndirect() ? softMask.asIndirect() : 0,
    matte: softMask.isDictionary() && softMask.get('Matte').isArray(),
    alphaInside: numberOf(ref.get('SMaskInData')) > 0,
    inverted: decode.length >= 2 && decode.every((v, i) => v === (i % 2 ? 0 : 1)),
    plainDecode: usual,
  };
}

/** Sampel mentah (persis seperti tersimpan) untuk gambar berkompresi tanpa kehilangan data; null bila rusak atau tidak didukung. */
function readSamples(ref, info) {
  if (!info.cs?.n || info.width < 1 || info.height < 1 || ![1, 2, 4, 8, 16].includes(info.bpc)) return null;
  if (info.filters.some((f) => IMAGE_CODECS.has(f) || f === 'Crypt')) return null;
  const size = Math.ceil((info.width * info.cs.n * info.bpc) / 8) * info.height;
  if (size > 1 << 29) return null;
  if (info.filters[0] === 'FlateDecode' && !inflateStrict(readRaw(ref))) return null;
  const data = readDecoded(ref);
  return data.length >= size ? data.subarray(0, size) : null;
}

// ============================================================================
// 7. ISI DOKUMEN: RESOURCE TERPAKAI & UKURAN TAMPIL GAMBAR
// ============================================================================
/**
 * MuPDF.js 1.28 menahan satu referensi tambahan pada hasil loadImage(), sehingga destroy() saja
 * membuat data gambar menetap di memori sampai proses berakhir: pada PDF hasil pindai ratusan
 * halaman, memori habis. Referensi itu hanya dilepas bila pustaka yang terpasang memang begitu.
 */
function releaseImage(mupdf, image) {
  const pointer = image?.pointer;
  if (!pointer) return;
  destroyQuietly(image);
  if (releaseImage.extra === undefined) {
    releaseImage.extra =
      /new Image\(libmupdf\._wasm_pdf_load_image/.test(String(mupdf.PDFDocument.prototype.loadImage)) && /_wasm_keep_image\(data\)/.test(String(mupdf.Image));
  }
  if (releaseImage.extra) mupdf.Image._drop(pointer);
}

function* eachObject(pdfDoc) {
  const total = pdfDoc.countObjects();
  for (let num = 1; num < total; num++) yield pdfDoc.newIndirect(num);
}

/** Tampilkan semua layer. Hanya berlaku di memori; keadaan layer yang tersimpan di file tidak berubah. */
function showAllLayers(pdfDoc) {
  for (let i = 0; i < pdfDoc.countLayers(); i++) pdfDoc.setLayerVisible(i, true);
}

/** Semua nama yang muncul di content stream. Boleh berlebih (nama di dalam teks ikut), tidak pernah kurang. */
function namesIn(bytes) {
  const names = new Set();
  for (const m of bytes.toString('latin1').matchAll(/\/([^\x00\t\n\f\r ()<>[\]{}/%]+)/g)) {
    names.add(m[1].includes('#') ? m[1].replace(/#([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))) : m[1]);
  }
  return names;
}
// Nama non-ASCII bisa ditulis dengan beberapa cara; anggap saja terpakai
const isNamed = (names, key) => names.has(key) || /[^\x21-\x7e]/.test(key);

/** Isi halaman utuh, atau null bila ada bagian yang rusak. */
function pageContent(pageObj) {
  const parts = [];
  for (const part of listOf(pageObj.get('Contents'))) {
    if (!part.isStream()) continue;
    if (filtersOf(part)[0] === 'FlateDecode' && !inflateStrict(readRaw(part))) return null;
    parts.push(readDecoded(part), Buffer.from('\n'));
  }
  return Buffer.concat(parts);
}

/**
 * Nomor objek gambar yang mungkin tergambar di sebuah halaman, termasuk lewat Form XObject, pola,
 * mask transparansi, dan tampilan anotasi. Hanya yang disebut di isi halaman: banyak PDF hasil
 * pecahan memakai satu kamus Resources berisi ratusan gambar untuk semua halaman.
 */
function createImageFinder() {
  const cache = new Map();
  const visit = (names, resources, found, active) => {
    if (!resources.isDictionary()) return;
    const each = (kind, fn) => {
      const dict = resources.get(kind);
      if (dict.isDictionary()) dict.forEach((v, k) => isNamed(names, k) && v.isDictionary() && fn(v));
    };
    each('XObject', (v) => {
      if (!v.isIndirect()) return;
      if (nameOf(v.get('Subtype')) === 'Image') found.add(v.asIndirect());
      else enter(v, resources, found, active);
    });
    each('Pattern', (v) => enter(v, resources, found, active));
    each('ExtGState', (v) => enter(v.get('SMask', 'G'), resources, found, active));
  };
  const enter = (ref, inherited, found, active) => {
    if (!ref.isStream() || active.has(ref.asIndirect())) return;
    const num = ref.asIndirect();
    const own = ref.get('Resources');
    let images = own.isDictionary() ? cache.get(num) : null;
    if (!images) {
      images = new Set();
      visit(namesIn(readDecoded(ref)), own.isDictionary() ? own : inherited, images, new Set([...active, num]));
      if (own.isDictionary()) cache.set(num, images);
    }
    images.forEach((i) => found.add(i));
  };
  return (pageObj) => {
    const found = new Set();
    const resources = pageObj.getInheritable('Resources');
    const content = Buffer.concat(listOf(pageObj.get('Contents')).filter((c) => c.isStream()).flatMap((c) => [readDecoded(c), Buffer.from('\n')]));
    visit(namesIn(content), resources, found, new Set());
    for (const annot of listOf(pageObj.get('Annots'))) {
      const look = annot.isDictionary() ? annot.get('AP', 'N') : null;
      if (!look || look.isNull()) continue;
      if (look.isStream()) enter(look, resources, found, new Set());
      else if (look.isDictionary()) look.forEach((v) => enter(v, resources, found, new Set()));
    }
    return found;
  };
}

/**
 * Ukuran tampil terbesar tiap gambar dalam titik, diukur dari matriks yang benar-benar dipakai MuPDF
 * saat menggambar halaman. Gambar yang ukurannya tidak bisa dipastikan tidak masuk ke peta ini,
 * sehingga resolusinya tidak akan diturunkan.
 */
async function measureImages(mupdf, pdfDoc, onPage) {
  const shown = new Map();
  const doubtful = new Set();
  const pages = new Map();
  const findImages = createImageFinder();
  showAllLayers(pdfDoc); // gambar di layer yang sedang disembunyikan juga harus terukur

  const total = pdfDoc.countPages();
  for (let index = 0; index < total; index++) {
    const held = new Map();
    const maskSizes = new Set();
    let page = null;
    let device = null;
    let candidates = [];
    const sizeKey = (image) => `${image.getWidth()}x${image.getHeight()}`;
    const note = (image, m, isClip) => {
      const num = held.get(image.pointer)?.num;
      if (num) {
        const size = shown.get(num) || { w: 0, h: 0 };
        shown.set(num, { w: Math.max(size.w, Math.hypot(m[0], m[1])), h: Math.max(size.h, Math.hypot(m[2], m[3])) });
      } else if (!isClip || !maskSizes.has(sizeKey(image))) doubtful.add(sizeKey(image));
      destroyQuietly(image);
    };
    try {
      candidates = [...findImages(pdfDoc.findPage(index))];
      for (const num of candidates) {
        if (!pages.has(num)) pages.set(num, index);
        const ref = pdfDoc.newIndirect(num);
        for (const key of ['SMask', 'Mask']) {
          const mask = ref.get(key);
          if (mask.isStream()) maskSizes.add(`${numberOf(mask.get('Width'))}x${numberOf(mask.get('Height'))}`);
        }
        try {
          const image = pdfDoc.loadImage(ref);
          held.set(image.pointer, { num, image });
        } catch {
          // gambar rusak: tidak terukur, jadi tidak akan diubah
        }
      }
      device = new mupdf.Device({
        fillImage: (image, m) => note(image, m, false),
        fillImageMask: (image, m) => note(image, m, false),
        clipImageMask: (image, m) => note(image, m, true),
      });
      page = pdfDoc.loadPage(index);
      page.run(device, mupdf.Matrix.identity);
      device.close();
    } catch {
      for (const num of candidates) {
        const ref = pdfDoc.newIndirect(num);
        doubtful.add(`${numberOf(ref.get('Width'))}x${numberOf(ref.get('Height'))}`);
      }
    } finally {
      for (const { image } of held.values()) releaseImage(mupdf, image);
      destroyQuietly(device, page);
    }
    onPage?.(index);
    await yieldToEventLoop();
  }
  for (const num of [...shown.keys()]) {
    const ref = pdfDoc.newIndirect(num);
    if (doubtful.has(`${numberOf(ref.get('Width'))}x${numberOf(ref.get('Height'))}`)) shown.delete(num);
  }
  // Mask mengikuti ukuran gambar pemiliknya
  for (const [num, size] of [...shown]) {
    for (const key of ['SMask', 'Mask']) {
      const mask = pdfDoc.newIndirect(num).get(key);
      if (!mask.isStream()) continue;
      const old = shown.get(mask.asIndirect()) || { w: 0, h: 0 };
      shown.set(mask.asIndirect(), { w: Math.max(old.w, size.w), h: Math.max(old.h, size.h) });
    }
  }
  return { shown, pages };
}

const RESOURCE_KINDS = ['XObject', 'Font', 'ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'Properties'];

/**
 * Buang resource yang tidak disebut di isi mana pun. Kamus yang dipakai bersama hanya dipangkas
 * berdasarkan gabungan nama dari semua pemakainya; bila satu saja pemakainya tidak terbaca utuh,
 * kamus itu dibiarkan.
 */
function pruneUnusedResources(pdfDoc) {
  const usage = new Map(); // alamat kamus → { dict, names, keep }
  const loose = new Set(); // nama dari Form XObject lama yang menumpang Resources pemanggilnya
  const register = (resources, names) => {
    if (!resources.isDictionary()) return;
    for (const kind of RESOURCE_KINDS) {
      if (!resources.get(kind).isDictionary()) continue;
      const dict = resources.get(kind).resolve();
      const entry = usage.get(dict.pointer) || { dict, names: new Set(), keep: false };
      if (names) names.forEach((n) => entry.names.add(n));
      else entry.keep = true;
      usage.set(dict.pointer, entry);
    }
  };
  const counted = new Set();
  const registerPage = (page) => {
    const content = pageContent(page);
    register(page.getInheritable('Resources'), content && namesIn(content));
    counted.add(page.resolve().pointer);
  };
  core.forEachPageObject(pdfDoc, registerPage);
  for (const ref of eachObject(pdfDoc)) {
    if (!ref.isDictionary()) continue;
    // Halaman templat formulir berada di luar pohon halaman, tetapi bisa memakai kamus yang sama
    if (['Page', 'Template'].includes(nameOf(ref.get('Type'))) && !counted.has(ref.resolve().pointer)) registerPage(ref);
    const resources = ref.get('Resources');
    if (ref.isStream()) {
      const subtype = nameOf(ref.get('Subtype'));
      if (!resources.isDictionary() && subtype !== 'Form') continue;
      const broken = filtersOf(ref)[0] === 'FlateDecode' && !inflateStrict(readRaw(ref));
      const names = broken ? null : namesIn(readDecoded(ref));
      if (resources.isDictionary()) register(resources, names);
      else if (names) names.forEach((n) => loose.add(n));
      else return 0;
    } else if (nameOf(ref.get('Subtype')) === 'Type3') {
      if (resources.isDictionary()) register(resources, null);
      // Huruf Type3 tanpa Resources sendiri memakai milik halaman tempatnya dipakai
      else if (ref.get('CharProcs').isDictionary()) ref.get('CharProcs').forEach((glyph) => glyph.isStream() && namesIn(readDecoded(glyph)).forEach((n) => loose.add(n)));
    }
  }
  register(core.getCatalog(pdfDoc).get('AcroForm', 'DR'), null);

  let removed = 0;
  for (const { dict, names, keep } of usage.values()) {
    if (keep) continue;
    const unused = [];
    // Default* berlaku tanpa pernah disebut di isi halaman
    dict.forEach((_, key) => !isNamed(names, key) && !loose.has(key) && !/^Default(Gray|RGB|CMYK)$/.test(key) && unused.push(key));
    unused.forEach((key) => dict.delete(key));
    removed += unused.length;
  }
  return removed;
}

// ============================================================================
// 8. KOMPRESI GAMBAR
// ============================================================================
const MAX_DECODED_IMAGE = 400 * 1024 * 1024;
const BILEVEL_TRIGGER_DPI = 450;
const BILEVEL_DPI = 300;

/** Tulis hasil kompresi ke objek gambar. Kunci yang tidak terkait penyandian (SMask, OC, Metadata, …) tidak disentuh. */
function writeImage(pdfDoc, ref, { raw, filter, parms, width, height, bpc, colorSpace, palette, dropDecode }) {
  ref.put('Width', width);
  ref.put('Height', height);
  ref.put('BitsPerComponent', bpc);
  ref.put('Filter', filter); // satu nama atau daftar nama
  if (parms) ref.put('DecodeParms', parms);
  else ref.delete('DecodeParms');
  if (palette) {
    const indexed = pdfDoc.newArray();
    for (const item of [pdfDoc.newName('Indexed'), colorSpace || ref.get('ColorSpace'), palette.count - 1, pdfDoc.newByteString(new Uint8Array(palette.table))]) indexed.push(item);
    ref.put('ColorSpace', indexed);
  } else if (colorSpace) ref.put('ColorSpace', colorSpace);
  if (dropDecode || palette) ref.delete('Decode');
  ref.writeRawStream(raw);
}

/**
 * Bentuk tersimpan terkecil tanpa kehilangan data untuk sampel yang sudah terurai: CCITT Grup 4 atau
 * Flate untuk 1 bit, palet (`usePalette`) bila warnanya sedikit, selain itu Flate dengan/tanpa prediktor.
 * `palette` pada hasil berarti gambar harus memakai ruang warna Indexed di atas ruang warna asalnya.
 */
async function packSamples({ data, width, height, colors, bpc, usePalette = false, isMask = false }) {
  if (bpc === 1 && colors === 1) {
    let ones = 0;
    for (let i = 0; i < data.length; i += 7) ones += data[i] === 0xff ? 2 : data[i] ? 1 : 0;
    const blackIs1 = ones < data.length / 7;
    const g4 = encodeG4(data, width, height, blackIs1);
    const flat = await deflate(data, { level: 9 });
    if (flat.length < g4.length) return { raw: flat, filter: 'FlateDecode', parms: null, width, height, bpc };
    const parms = { K: -1, Columns: width, Rows: height };
    if (blackIs1) parms.BlackIs1 = true;
    return { raw: g4, filter: 'CCITTFaxDecode', parms, width, height, bpc };
  }
  if (bpc === 8 && (usePalette || isMask)) {
    const palette = buildPalette(data, colors, colors === 1 ? 16 : 256);
    if (palette) {
      const bits = bitsFor(palette.count);
      if (!isMask) {
        const packed = await packSamples({ data: packBits(palette.indexes, width, height, bits), width, height, colors: 1, bpc: bits });
        return { ...packed, palette: { table: palette.table, count: palette.count }, overhead: palette.table.length };
      }
      // Mask transparansi wajib DeviceGray: boleh dipersempit hanya bila nilainya tepat di kisi bit yang lebih kecil
      const grid = [1, 2, 4].find((b) => palette.table.every((v) => v % (255 / ((1 << b) - 1)) === 0));
      if (grid) {
        const step = 255 / ((1 << grid) - 1);
        return packSamples({ data: packBits(data.map((v) => v / step), width, height, grid), width, height, colors: 1, bpc: grid });
      }
    }
  }
  const { raw, parms } = await flateImage({ data, width, height, colors, bpc });
  return { raw, filter: 'FlateDecode', parms, width, height, bpc };
}

/** Ukuran piksel yang cukup untuk `dpi` pada ukuran tampilnya; null bila gambarnya memang tidak lebih rapat dari itu. */
function targetSize(info, size, dpi, trigger = dpi * 1.1) {
  if (!size || !dpi || size.w <= 0 || size.h <= 0) return null;
  const fit = (pixels, points) => ((pixels * 72) / points > trigger ? Math.max(1, Math.round((points / 72) * dpi)) : pixels);
  const width = fit(info.width, size.w);
  const height = fit(info.height, size.h);
  return width < info.width || height < info.height ? { width, height } : null;
}

/** Perkecil gambar hitam-putih yang jauh lebih rapat daripada kemampuan printer kantor. */
async function shrinkBilevel(pdfDoc, ref, info, size, options) {
  const density = options.bilevelDpi || Math.max(BILEVEL_DPI, options.imageDpi);
  const trigger = options.bilevelDpi ? density * 1.2 : Math.max(BILEVEL_TRIGGER_DPI, options.imageDpi * 1.5);
  const target = options.imageDpi ? targetSize(info, size, density, trigger) : null;
  if (!target || info.colorKey) return null;
  const stride = Math.ceil(info.width / 8);
  const bits = readDecoded(ref);
  if (bits.length < stride * info.height) return null;
  const data = resampleBits(bits, info.width, info.height, target.width, target.height);
  return { ...(await packSamples({ data, ...target, colors: 1, bpc: 1 })), resized: true };
}

/** True bila gambar bisa menghasilkan warna selain abu-abu. */
function isColorful({ cs, stencil }) {
  const space = cs?.family === 'Indexed' ? cs.base : cs;
  return !stencil && (!space || space.n !== 1 || ['Separation', 'DeviceN'].includes(space.family));
}

/**
 * Ubah palet gambar Indexed menjadi abu-abu tanpa menyentuh pikselnya. Paletnya dibaca sebagai gambar
 * satu baris, sehingga konversi warnanya sama persis dengan gambar biasa di ruang warna yang sama.
 */
function grayPalette(mupdf, pdfDoc, ref) {
  const space = ref.get('ColorSpace');
  const base = describeColorSpace(space.get(1));
  const lookup = space.get(3).isStream() ? readDecoded(space.get(3)) : Buffer.from(space.get(3).asByteString());
  const count = Math.min(numberOf(space.get(2)) + 1, Math.floor(lookup.length / (base?.n || 1)));
  if (!base?.n || count < 1) return false;
  const strip = pdfDoc.addStream(lookup.subarray(0, count * base.n), { Type: 'XObject', Subtype: 'Image', Width: count, Height: 1, BitsPerComponent: 8, ColorSpace: space.get(1) });
  let image = null;
  let pixmap = null;
  let gray = null;
  try {
    image = pdfDoc.loadImage(strip);
    pixmap = image.toPixmap();
    gray = pixmap.convertToColorSpace(mupdf.ColorSpace.DeviceGray, false);
    const table = new Uint8Array(gray.getPixels()).slice(0, count);
    const indexed = pdfDoc.newArray();
    for (const item of [pdfDoc.newName('Indexed'), pdfDoc.newName('DeviceGray'), count - 1, pdfDoc.newByteString(table)]) indexed.push(item);
    ref.put('ColorSpace', indexed);
    return true;
  } finally {
    destroyQuietly(gray, pixmap);
    releaseImage(mupdf, image);
    pdfDoc.deleteObject(strip);
  }
}

/** Piksel sebuah gambar di ruang warna aslinya, atau abu-abu bila `toGray`. null bila susunannya tidak didukung. */
function decodePhoto(mupdf, pdfDoc, ref, info, toGray) {
  let image = null;
  let pixmap = null;
  let gray = null;
  try {
    image = pdfDoc.loadImage(ref);
    pixmap = image.toPixmap();
    if (pixmap.getAlpha() || !pixmap.getColorSpace()) return null;
    if (toGray) gray = pixmap.convertToColorSpace(mupdf.ColorSpace.DeviceGray, false);
    const source = gray || pixmap;
    const n = source.getNumberOfComponents();
    const width = source.getWidth();
    const height = source.getHeight();
    if (width !== info.width || height !== info.height || source.getStride() !== width * n || ![1, 3, 4].includes(n)) return null;
    return { data: Buffer.from(source.getPixels()), n, width, height };
  } finally {
    destroyQuietly(gray, pixmap);
    releaseImage(mupdf, image);
  }
}

/** Gambar abu-abu/warna: turunkan resolusi dan/atau simpan sebagai JPEG. null = gambar ini dibiarkan. */
async function shrinkPhoto(mupdf, pdfDoc, ref, info, size, options, isMask) {
  if (info.colorKey || info.matte || info.alphaInside || info.filters.includes('Crypt')) return null;
  const isJpeg = info.filters.at(-1) === 'DCTDecode';
  const isJpx = info.filters.at(-1) === 'JPXDecode';
  const space = info.cs?.family === 'Indexed' ? info.cs.base : info.cs;
  const toGray = options.grayscale && !isMask && isColorful(info);
  // JPEG tidak cocok untuk Lab dan DeviceN, kecuali pikselnya sekalian diubah ke abu-abu
  if (!space ? !isJpx || info.cs : !toGray && (space.family === 'Lab' || (space.family === 'DeviceN' && space.n !== 1))) return null;
  const target = targetSize(info, size, options.imageDpi);
  const quality = options.jpegQuality || 85;
  if (!target && !toGray && (isMask || !options.jpegQuality)) return null;

  let sourceQuality = 100;
  if (isJpeg) {
    const head = parseJpeg(readJpeg(pdfDoc, ref, info.filters) || Buffer.alloc(0));
    if (!head?.complete) return { broken: true };
    sourceQuality = head.lumaQuality || 100;
    // Menyandikan ulang JPEG yang mutunya sudah setara hanya menambah cacat tanpa menghemat tempat
    if (!target && !toGray && sourceQuality <= quality + 3) return null;
  }
  if (!isJpeg && info.filters[0] === 'FlateDecode' && !inflateStrict(readRaw(ref))) return { broken: true };
  if (isJpx && !target && !toGray) return null;
  if (info.width * info.height * (space?.n || 3) > MAX_DECODED_IMAGE) return { tooLarge: true };

  const photo = options.memory?.photo(info.num) || decodePhoto(mupdf, pdfDoc, ref, info, toGray);
  if (!photo) return null;
  options.memory?.keepPhoto(info.num, photo);
  let { data, width, height } = photo;
  const { n } = photo;
  if (target) {
    data = resample(data, width, height, n, target.width, target.height, isMask);
    ({ width, height } = target);
  }

  // Ruang warna asli (termasuk profil ICC) dipertahankan karena pikselnya tidak dikonversi
  let colorSpace = null;
  if (toGray || (!info.cs && n === 1)) colorSpace = pdfDoc.newName('DeviceGray');
  else if (!info.cs) colorSpace = pdfDoc.newName(n === 3 ? 'DeviceRGB' : 'DeviceCMYK');
  else if (info.cs.family === 'Indexed') colorSpace = ref.get('ColorSpace').get(1);
  const result = { width, height, resized: Boolean(target), toGray, dropDecode: true };

  if (isMask) return { ...(await packSamples({ data, width, height, colors: 1, bpc: 8, isMask: true })), ...result };
  const raw = encodeJpeg({ data, width, height, components: n, quality: Math.min(quality, sourceQuality + 5) });
  const jpeg = await packJpeg(raw);
  // Tangkapan layar, tabel, dan logo jauh lebih tajam (dan sering lebih kecil) tanpa JPEG
  if (chooseDeflate(data, width * n, n).size < raw.length * 1.6) {
    const exact = await packSamples({ data, width, height, colors: n, bpc: 8, usePalette: true });
    if (exact.raw.length + (exact.overhead || 0) <= jpeg.raw.length * 1.4) return { ...exact, colorSpace, ...result };
  }
  return { ...jpeg, bpc: 8, colorSpace, ...result };
}

/**
 * Bungkus JPEG dengan Flate bila itu menghemat. Kertas putih dan bidang rata di halaman pindai menjadi pola
 * berulang yang tidak dipadatkan JPEG sendiri; pada foto hampir tidak ada bedanya, jadi dibiarkan polos.
 */
async function packJpeg(raw, parms = null) {
  const packed = await deflate(raw, { level: 9 });
  if (packed.length >= raw.length * 0.96) return { raw, filter: 'DCTDecode', parms };
  return { raw: packed, filter: ['FlateDecode', 'DCTDecode'], parms: parms && [null, parms] };
}

/** Data JPEG yang sama dalam bentuk tersimpan terkecil, tanpa data tempelan di belakangnya. null bila rusak. */
async function tidyJpeg(pdfDoc, ref, info) {
  const jpeg = readJpeg(pdfDoc, ref, info.filters);
  const head = jpeg && parseJpeg(jpeg);
  if (!head?.complete) return null;
  return { ...(await packJpeg(jpeg.subarray(0, findJpegEnd(jpeg, head.scanAt)), jpegParms(ref))), width: info.width, height: info.height, bpc: info.bpc };
}

/**
 * Yang mahal dan tidak bergantung pada tingkat kompresinya cukup dikerjakan sekali per gambar, supaya mencoba beberapa
 * tingkat tidak mengurai gambar yang sama berulang kali. Piksel satu halaman pindai 300 dpi memakan 26 MB, jadi dibatasi.
 */
function createImageMemory(limit = 256 * 1024 * 1024) {
  const photos = new Map();
  const made = new Map();
  let used = 0;
  return {
    photo: (num) => photos.get(num),
    keepPhoto(num, photo) {
      if (photos.has(num) || used + photo.data.length > limit) return;
      photos.set(num, photo);
      used += photo.data.length;
    },
    async once(key, make) {
      if (!made.has(key)) made.set(key, await make());
      return made.get(key);
    },
  };
}

/**
 * Bentuk terbaik untuk satu gambar, belum ditulis ke dokumen. Hasil hanya dipakai bila benar-benar lebih
 * kecil; perubahan yang mengorbankan mutu harus menghemat cukup banyak, dan kalah bila bentuk tanpa
 * kehilangan data ternyata sama kecilnya.
 */
async function planImage(mupdf, pdfDoc, info, size, options, isMask) {
  const ref = pdfDoc.newIndirect(info.num);
  const once = (kind, make) => (options.memory ? options.memory.once(`${kind}${info.num}`, make) : make());
  const before = readRaw(ref).length;
  const bytesOf = (made) => made.raw.length + (made.overhead || 0);
  let reduced = null;
  let exact = null;
  const recolored = Boolean(options.grayscale && !isMask && info.cs?.family === 'Indexed' && isColorful(info) && grayPalette(mupdf, pdfDoc, ref));
  if (recolored) info.cs = describeColorSpace(ref.get('ColorSpace'));
  if (options.imageDpi || options.jpegQuality || options.grayscale) {
    const bilevel = info.bpc === 1 && info.cs?.n === 1 && !(options.grayscale && isColorful(info));
    reduced = bilevel ? await shrinkBilevel(pdfDoc, ref, info, size, options) : await shrinkPhoto(mupdf, pdfDoc, ref, info, size, options, isMask);
    if (reduced?.broken || reduced?.tooLarge) return reduced;
    const limit = reduced?.toGray ? Infinity : reduced?.resized ? 0.95 : 0.8; // abu-abu diminta pengguna, bukan sekadar cara menghemat
    if (reduced && bytesOf(reduced) >= before * limit) reduced = null;
    // JPEG aslinya mungkin sudah cukup kecil bila dikemas lebih rapat, tanpa mutunya turun
    if (reduced && !reduced.toGray && bytesOf(reduced) > before * 0.4 && info.filters.at(-1) === 'DCTDecode') {
      exact = await once('rapi', () => tidyJpeg(pdfDoc, ref, info));
      if (exact && bytesOf(reduced) >= bytesOf(exact) * limit) reduced = null;
    }
  }

  if (!reduced && !exact) exact = await once('rapi', () => tidyJpeg(pdfDoc, ref, info));
  const data = exact || reduced?.toGray ? null : readSamples(ref, info);
  const sameMeaning = !info.colorKey && !info.matte && info.plainDecode && !info.stencil;
  const worthTrying = () =>
    !reduced || info.bpc < 8 || (sameMeaning && info.bpc === 8 && buildPalette(data, info.cs.n)) || chooseDeflate(data, (info.width * info.cs.n * info.bpc) / 8, (info.cs.n * info.bpc) / 8).size < bytesOf(reduced) * 1.5;
  if (data && worthTrying()) {
    exact = await once('padat', () =>
      packSamples({
        data,
        width: info.width,
        height: info.height,
        colors: info.cs.n,
        bpc: info.bpc,
        usePalette: sameMeaning && !isMask && info.cs.family !== 'Indexed',
        isMask: sameMeaning && isMask && info.cs.family === 'DeviceGray',
      })
    );
  }
  if (exact && bytesOf(exact) >= before * 0.99) exact = null;
  const best = exact && (!reduced || bytesOf(exact) <= bytesOf(reduced)) ? exact : reduced;
  if (!best) return recolored ? { before, after: before, resized: false } : null;
  return { before, after: bytesOf(best), resized: Boolean(best.resized), best };
}

/** Kerjakan `fn` untuk satu gambar. Gambar yang rusak atau terlalu besar tidak menghentikan gambar lainnya. */
async function tryImage(fn) {
  try {
    return await fn();
  } catch (err) {
    return isOutOfMemory(err) ? { tooLarge: true } : { broken: true };
  }
}

function writePlan(pdfDoc, info, plan) {
  if (plan?.best) writeImage(pdfDoc, pdfDoc.newIndirect(info.num), plan.best);
  return plan;
}

// ============================================================================
// 9. KOMPRESI PDF
// ============================================================================
const COMPRESS_LEVELS = {
  lossless: { imageDpi: 0, jpegQuality: 0 },
  balanced: { imageDpi: 144, jpegQuality: 76, removeThumbnails: true },
  maximum: { imageDpi: 96, jpegQuality: 56, removeThumbnails: true, removePrivateData: true },
  target: { imageDpi: 0, jpegQuality: 0, removeThumbnails: true, removePrivateData: true }, // gambarnya mengikuti TARGET_STEPS
};
/**
 * Tingkat "sampai ukuran tertentu", dari yang paling halus: tanpa kehilangan mutu, lalu 300 dpi mutu 85 turun bertahap sampai
 * 72 dpi mutu 28. Tiap langkah kira-kira sepersembilan lebih kecil dari sebelumnya. Mutu JPEG turun belakangan, karena tulisan
 * lebih dulu rusak oleh cacat JPEG daripada oleh resolusi. Di bawah langkah terakhir tulisan hasil pindai tidak terbaca lagi.
 */
const TARGET_STEPS = [
  { imageDpi: 0, jpegQuality: 0 },
  ...Array.from({ length: 26 }, (_, i) => {
    const t = i / 25;
    return { imageDpi: Math.round(300 * (72 / 300) ** t), jpegQuality: Math.round(85 - 57 * t ** 1.5), bilevelDpi: t > 0.6 ? 200 : 0 };
  }),
];
const MIN_TARGET = 10 * 1024;
const HELD_PREFIX = 'pdfpro-kecil-'; // main.js membersihkan semua sisa pdfpro-* di folder sementara
// Pencarian objek kembar di MuPDF membandingkan semua pasangan; di atas batas ini waktunya menjadi menitan
const MAX_OBJECTS_FOR_DEDUPE = 80000;

function readCompressOptions(level, custom) {
  if (level !== 'custom') {
    if (!Object.hasOwn(COMPRESS_LEVELS, level)) throw new UserError('Tingkat kompresi tidak dikenal. Pilih lossless, balanced, maximum, target, atau custom.');
    return { ...COMPRESS_LEVELS[level] };
  }
  const given = custom || {};
  const imageDpi = finiteOr(given.imageDpi, 150);
  const jpegQuality = finiteOr(given.jpegQuality, 76);
  if (imageDpi !== 0 && (imageDpi < 36 || imageDpi > 1200)) {
    throw new UserError('Resolusi gambar harus 36–1200 DPI, atau 0 untuk mempertahankan resolusi asli.');
  }
  if (jpegQuality < 0 || jpegQuality > 100) throw new UserError('Mutu JPEG harus 1–100, atau 0 agar gambar tidak dikompres ulang.');
  return {
    imageDpi,
    jpegQuality,
    grayscale: Boolean(given.grayscale),
    removeMetadata: Boolean(given.removeMetadata),
    removeThumbnails: Boolean(given.removeThumbnails),
    flattenForms: Boolean(given.flattenForms),
    removePrivateData: Boolean(given.removeMetadata),
  };
}

/** Ukuran untuk dibaca pengguna. 1 KB = 1024 byte, sama seperti di layar dan di Windows. */
function sizeText(bytes) {
  const [value, unit] = bytes >= 1048576 ? [bytes / 1048576, 'MB'] : [bytes / 1024, 'KB'];
  return `${value.toLocaleString('id-ID', { maximumFractionDigits: unit === 'MB' ? 2 : 1 })} ${unit}`;
}

function readTarget(targetBytes) {
  const bytes = Math.floor(finiteOr(targetBytes, 0));
  if (bytes < MIN_TARGET) throw new UserError(`Isi ukuran yang ingin dicapai, paling kecil ${sizeText(MIN_TARGET)}.`);
  return bytes;
}

/** Batas yang dituju. Sebagian situs menghitung 1 KB = 1000 byte, jadi hasilnya dibuat muat menurut kedua hitungan. */
const aimBelow = (bytes) => Math.floor(bytes * (bytes < 1048576 ? 1000 / 1024 : 1e6 / 1048576));

/** Semua gambar di dokumen. `helpers` = mask dan gambar mini: ikut dipadatkan, tetapi bukan gambar menurut pengguna. */
function listImages(pdfDoc) {
  const images = [];
  const helpers = new Set();
  core.forEachPageObject(pdfDoc, (page) => page.get('Thumb').isStream() && helpers.add(page.get('Thumb').asIndirect()));
  for (const ref of eachObject(pdfDoc)) {
    if (!ref.isStream() || nameOf(ref.get('Subtype')) !== 'Image') continue;
    const info = describeImage(ref);
    images.push(info);
    if (info.softMaskNum) helpers.add(info.softMaskNum);
    if (info.maskNum) helpers.add(info.maskNum);
  }
  const softMasks = new Set(images.map((i) => i.softMaskNum).filter(Boolean));
  const matted = new Set(images.filter((i) => i.matte).map((i) => i.softMaskNum));
  for (const info of images) if (matted.has(info.num)) info.matte = true; // ukuran mask ber-Matte harus sama persis dengan gambarnya
  return { images, helpers, softMasks };
}

/**
 * Cari langkah TARGET_STEPS terhalus yang membuat seluruh file tidak lebih dari `aim` byte, bila isi selain gambarnya
 * memakan `fixed` byte. Pencariannya memakai sebagian gambar, dari yang terbesar sampai yang terkecil, lalu dipastikan
 * dengan semua gambar. Belum ada yang ditulis ke dokumen.
 * @returns {{ step: number, plans: Map<number, object> }} plans: nomor gambar → rencananya
 */
async function fitImages({ mupdf, pdfDoc, images, shown, softMasks, fixed, aim }, onTry) {
  const memory = createImageMemory();
  const weight = new Map(images.map((info) => [info.num, readRaw(pdfDoc.newIndirect(info.num)).length]));
  const bytesOf = (num, plan) => plan?.after ?? weight.get(num); // tanpa rencana: gambarnya dibiarkan
  const last = TARGET_STEPS.length - 1;
  const every = Math.ceil(images.length / clamp(Math.round(images.length / 5), 4, 10)) || 1;
  const sample = [...images].sort((a, b) => weight.get(b.num) - weight.get(a.num)).filter((_, i) => i % every === 0);
  const expected = 4 * sample.length + (every > 1 ? images.length : 0);
  const plansOf = TARGET_STEPS.map(() => new Map());
  let tried = 0;

  /** Ukuran semua gambar di `list` pada satu langkah. */
  const sizeAt = async (step, list) => {
    let sum = 0;
    for (const info of list) {
      if (!plansOf[step].has(info.num)) {
        onTry(Math.min(1, tried++ / expected));
        const options = { ...TARGET_STEPS[step], memory };
        plansOf[step].set(info.num, await tryImage(() => planImage(mupdf, pdfDoc, info, shown.get(info.num), options, softMasks.has(info.num))));
        await yieldToEventLoop();
      }
      sum += bytesOf(info.num, plansOf[step].get(info.num));
    }
    return sum;
  };
  const sum = (list) => list.reduce((total, info) => total + weight.get(info.num), 0);
  const scale = sum(images) / (sum(sample) || 1);
  const guess = async (step) => scale * (await sizeAt(step, sample));

  /** Selisih langkah sampai gambar yang sekarang `size` byte pas dengan jatahnya; tiap langkah kira-kira 11% lebih kecil. */
  const stepsToFit = (size) => Math.ceil(Math.log(size / Math.max(1, aim - fixed)) / 0.118);

  let low = fixed > aim ? last : 0;
  let high = last;
  let probe = (low + high) >> 1;
  for (let tries = 1; low < high; tries++) {
    const size = await guess(probe);
    if (fixed + size <= aim) high = probe;
    else low = probe + 1;
    probe = tries < 4 ? clamp(probe + stepsToFit(size), low, high - 1) : (low + high) >> 1;
  }
  let step = low;
  let size = await sizeAt(step, images);
  const guessedWell = fixed + size <= aim;
  while (fixed + size > aim && step < last) {
    plansOf[step].clear();
    step = Math.min(last, step + Math.max(1, stepsToFit(size)));
    size = await sizeAt(step, images);
  }
  // Taksirannya bisa juga terlalu besar, sehingga langkah yang lebih halus sebenarnya masih muat
  while (guessedWell && every > 1 && step > 0 && fixed + (await guess(step - 1)) * (size / (await guess(step) || 1)) <= aim) {
    const gentler = await sizeAt(step - 1, images);
    if (fixed + gentler > aim) break;
    size = gentler;
    step--;
  }
  // Sisa jatahnya dipakai untuk menaikkan sebagian gambar satu langkah, dari rencana yang sudah telanjur dihitung
  const plans = plansOf[step];
  for (const [num, finer] of plansOf[step - 1] || []) {
    const gain = bytesOf(num, finer) - bytesOf(num, plans.get(num));
    if (fixed + size + gain > aim) continue;
    plans.set(num, finer);
    size += gain;
  }
  return { step, plans };
}

function openPdfBytes(mupdf, bytes, password) {
  const pdfDoc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
  if (pdfDoc.needsPassword() || password) pdfDoc.authenticatePassword(String(password || ''));
  return pdfDoc;
}

/** Bagian PDF/A yang diklaim dokumen (1, 2, 3, …), atau 0. */
function pdfaPart(pdfDoc) {
  const xmp = core.getCatalog(pdfDoc).get('Metadata');
  if (!xmp.isStream()) return 0;
  return Number(/pdfaid:part\s*(?:>|=\s*["'])\s*(\d)/.exec(readDecoded(xmp).toString('utf8'))?.[1] || 0);
}

function countFormFields(pdfDoc) {
  let count = 0;
  core.forEachPageObject(pdfDoc, (page) => {
    for (const a of listOf(page.get('Annots'))) if (a.isDictionary() && nameOf(a.get('Subtype')) === 'Widget') count++;
  });
  return count;
}

/** Buang data privat aplikasi pembuat. Nama stempel dari aplikasi ini (pdf-stamp-engine.js) kecil dan masih dipakai Hapus Stempel, jadi hanya dibuang bila `all`. */
function dropPrivateData(ref, all) {
  const info = ref.get('PieceInfo');
  if (!info.isDictionary()) return false;
  if (all || !info.get('PDFStudioPro').isDictionary()) {
    ref.delete('PieceInfo');
    return true;
  }
  const others = [];
  info.forEach((_value, key) => key !== 'PDFStudioPro' && others.push(key));
  others.forEach((key) => info.delete(key));
  return others.length > 0;
}

/** Terapkan penghapusan yang diminta. Mengembalikan rincian apa saja yang benar-benar dibuang. */
function removeUnwanted(pdfDoc, options) {
  const removed = { thumbnails: 0, metadata: 0, privateData: 0, formFields: 0 };
  if (options.flattenForms) {
    removed.formFields = countFormFields(pdfDoc);
    if (removed.formFields) pdfDoc.bake(false, true);
  }
  if (options.removeThumbnails) {
    core.forEachPageObject(pdfDoc, (page) => {
      if (!page.get('Thumb').isStream()) return;
      page.delete('Thumb');
      removed.thumbnails++;
    });
  }
  if (options.removeMetadata) {
    const trailer = pdfDoc.getTrailer();
    if (trailer.get('Info').isDictionary()) removed.metadata++;
    trailer.delete('Info');
  }
  if (options.removeMetadata || options.removePrivateData) {
    for (const ref of eachObject(pdfDoc)) {
      if (!ref.isDictionary()) continue;
      if (dropPrivateData(ref, options.removeMetadata)) removed.privateData++;
      if (!options.removeMetadata) continue;
      if (ref.get('Metadata').isStream()) {
        ref.delete('Metadata');
        removed.metadata++;
      }
      if (ref.isStream() && nameOf(ref.get('Subtype')) === 'Image') {
        const jpeg = readJpeg(pdfDoc, ref);
        const clean = jpeg && stripJpegMetadata(jpeg);
        if (!clean) continue;
        const parms = jpegParms(ref);
        ref.put('Filter', pdfDoc.newName('DCTDecode'));
        if (parms) ref.put('DecodeParms', parms);
        else ref.delete('DecodeParms');
        ref.writeRawStream(clean);
        removed.metadata++;
      }
    }
  }
  return removed;
}

/**
 * Pencarian objek kembar saat menyimpan menyatukan semua kamus yang isinya sama persis. Itu benar untuk
 * font atau gambar, tetapi tidak untuk anotasi, layer, dan elemen struktur: tautan yang sama di tiap halaman
 * akan menjadi satu objek milik semua halaman (mengubah satu = mengubah semua), begitu juga dua layer bernama
 * sama atau sel-sel tabel yang kosong.
 */
function keepDistinct(pdfDoc) {
  const total = pdfDoc.countPages();
  for (let i = 0; i < total; i++) {
    const page = pdfDoc.findPage(i); // harus rujukan, bukan isi halamannya
    for (const annot of listOf(page.get('Annots'))) {
      if (page.isIndirect() && annot.isIndirect() && annot.isDictionary() && !annot.get('P').isDictionary()) annot.put('P', page);
    }
  }
  const seen = new Set();
  const separate = (obj, number) => {
    const written = obj.resolve().toString(true);
    if (seen.has(written)) obj.put('XXNomor', number); // awalan XX memang disediakan standar PDF untuk kunci pribadi
    seen.add(written);
  };
  listOf(core.getCatalog(pdfDoc).get('OCProperties', 'OCGs')).forEach((layer, i) => layer.isDictionary() && separate(layer, i));
  for (const ref of eachObject(pdfDoc)) {
    // Elemen struktur yang berisi tidak mungkin kembar karena isinya hanya milik satu elemen
    const isEmptyElement = ref.isDictionary() && ref.get('S').isName() && ref.get('P').isDictionary() && !listOf(ref.get('K')).length;
    if (isEmptyElement) separate(ref, ref.asIndirect());
  }
}

/** Padatkan ulang stream selain gambar (isi halaman, font, lampiran, …) tanpa mengubah datanya. */
async function recompressStreams(pdfDoc, skip) {
  for (const ref of eachObject(pdfDoc)) {
    if (!ref.isStream() || skip.has(ref.asIndirect()) || ['XRef', 'ObjStm', 'Metadata'].includes(nameOf(ref.get('Type')))) continue;
    const filters = filtersOf(ref);
    if (!filters.length || !filters.every((f) => LOSSLESS_FILTERS.has(f))) continue;
    const raw = readRaw(ref);
    if (filters.length === 1 && filters[0] === 'FlateDecode') {
      const data = inflateStrict(raw);
      const packed = data && (await deflate(data, { level: 9 }));
      if (packed && packed.length < raw.length * 0.99) ref.writeRawStream(packed); // prediktor tetap berlaku karena datanya sama
      continue;
    }
    if (filters[0] === 'FlateDecode' && !inflateStrict(raw)) continue;
    const data = readDecoded(ref);
    const packed = await deflate(data, { level: 9 });
    if (!data.length || packed.length >= raw.length) continue;
    ref.put('Filter', pdfDoc.newName('FlateDecode'));
    ref.delete('DecodeParms');
    ref.writeRawStream(packed);
  }
}

/**
 * Objek yang isinya ikut diperiksa MuPDF saat mencari huruf yang terpakai: halaman, tampilan anotasi yang
 * sedang berlaku, dan Form XObject di dalamnya.
 */
function examinedForGlyphs(pdfDoc) {
  const seen = new Set();
  const enter = (obj) => {
    if (!obj.isDictionary() || !obj.isIndirect() || seen.has(obj.asIndirect())) return;
    seen.add(obj.asIndirect());
    const resources = obj.getInheritable('Resources');
    if (resources.isDictionary() && resources.get('XObject').isDictionary()) resources.get('XObject').forEach((form) => form.isStream() && enter(form));
  };
  const total = pdfDoc.countPages();
  for (let i = 0; i < total; i++) {
    const page = pdfDoc.findPage(i);
    enter(page);
    for (const annot of listOf(page.get('Annots'))) {
      if (!annot.isDictionary() || numberOf(annot.get('F')) & 2 || !annot.get('OC').isNull()) continue; // 2 = disembunyikan
      const look = annot.get('AP', 'N');
      if (look.isStream()) enter(look);
      else if (look.isDictionary() && annot.get('AS').isName()) enter(look.get(nameOf(annot.get('AS'))));
    }
  }
  return seen;
}

/**
 * Sisakan hanya glyph yang dipakai di setiap font tertanam. Font yang juga dipakai di tempat yang tidak
 * diperiksa MuPDF dikembalikan utuh sesudahnya, karena hurufnya akan hilang begitu tempat itu tampil:
 * kolom formulir yang diisi nanti (AcroForm/DR), status lain kotak centang, tombol saat ditekan, anotasi
 * tersembunyi, pola, mask transparansi, huruf Type3, dan halaman templat.
 */
function subsetFonts(pdfDoc) {
  const kept = new Map();
  const copy = (obj) => {
    if (obj.isIndirect()) {
      remember(obj);
      return obj;
    }
    if (obj.isArray()) {
      const out = pdfDoc.newArray();
      obj.forEach((v) => out.push(copy(v)));
      return out;
    }
    if (obj.isDictionary()) {
      const out = pdfDoc.newDictionary();
      obj.forEach((v, k) => out.put(k, copy(v)));
      return out;
    }
    return obj;
  };
  const remember = (ref) => {
    const num = ref.asIndirect();
    if (kept.has(num) || !(ref.isDictionary() || ref.isArray()) || nameOf(ref.get('Subtype')) === 'Type3') return;
    const entry = { ref, raw: ref.isStream() ? readRaw(ref) : null };
    kept.set(num, entry);
    entry.object = copy(ref.resolve());
  };
  const protect = (fonts) => fonts.isDictionary() && fonts.forEach((font) => copy(font));
  protect(core.getCatalog(pdfDoc).get('AcroForm', 'DR', 'Font'));
  const examined = examinedForGlyphs(pdfDoc);
  const widths = [];
  for (const ref of eachObject(pdfDoc)) {
    if (!ref.isDictionary()) continue;
    if (!examined.has(ref.asIndirect()) && nameOf(ref.get('Type')) !== 'Pages') protect(ref.get('Resources', 'Font'));
    if (ref.get('Widths').isArray()) widths.push([ref, copy(ref.get('Widths'))]);
  }
  pdfDoc.subsetFonts();
  // MuPDF membulatkan lebar huruf, padahal lebar pecahan (lazim dari LaTeX) menentukan letak huruf berikutnya
  for (const [ref, original] of widths) ref.put('Widths', original);
  for (const { ref, object, raw } of kept.values()) {
    ref.writeObject(object);
    if (raw) ref.writeRawStream(raw);
  }
}

/**
 * Tampilan dan teks satu halaman (termasuk kolom formulir dan anotasi), atau null bila halaman tidak bisa digambar.
 * Biasanya cukup tampilan kecil; `close` = dua kali ukuran asli.
 */
function lookAtPage(mupdf, pdfDoc, index, colorSpace = mupdf.ColorSpace.DeviceRGB, close = false) {
  let page = null;
  let list = null;
  let text = null;
  let pixmap = null;
  try {
    page = pdfDoc.loadPage(index);
    const b = page.getBounds();
    const w = Math.max(1, b[2] - b[0]);
    const h = Math.max(1, b[3] - b[1]);
    const scale = close ? Math.min(2, Math.sqrt(25e6 / (w * h))) : Math.min(0.6, 700 / Math.max(w, h));
    list = page.toDisplayList(true);
    text = list.toStructuredText('preserve-whitespace');
    const words = text.asText();
    pixmap = list.toPixmap(mupdf.Matrix.scale(scale, scale), colorSpace, false);
    return { text: words, width: pixmap.getWidth(), height: pixmap.getHeight(), n: pixmap.getNumberOfComponents(), pixels: Buffer.from(pixmap.getPixels()) };
  } catch (err) {
    if (isOutOfMemory(err)) throw err; // bukan halaman rusak: hasilnya belum sempat diperiksa
    return null;
  } finally {
    destroyQuietly(pixmap, text, list, page);
  }
}

/** Selisih terang rata-rata terbesar (0–255) di antara petak 8×8 piksel; peka pada huruf atau gambar yang hilang. */
function largestDifference(a, b) {
  if (a.width !== b.width || a.height !== b.height) return 255;
  const n = a.n;
  let worst = 0;
  for (let ty = 0; ty < a.height; ty += 8) {
    for (let tx = 0; tx < a.width; tx += 8) {
      const w = Math.min(8, a.width - tx);
      const h = Math.min(8, a.height - ty);
      const sum = new Array(n).fill(0);
      for (let y = ty; y < ty + h; y++) {
        for (let x = tx, p = (y * a.width + tx) * n; x < tx + w; x++, p += n) {
          for (let c = 0; c < n; c++) sum[c] += a.pixels[p + c] - b.pixels[p + c];
        }
      }
      for (let c = 0; c < n; c++) worst = Math.max(worst, Math.abs(sum[c]) / (w * h));
    }
  }
  return worst;
}

/** True bila ada piksel yang jelas berwarna; selisih kecil antarkanal dari profil warna diabaikan. */
function hasColor(look) {
  for (let p = 0; look && p < look.pixels.length; p += 3) {
    const [r, g, b] = [look.pixels[p], look.pixels[p + 1], look.pixels[p + 2]];
    if (Math.max(r, g, b) - Math.min(r, g, b) > 24) return true;
  }
  return false;
}

/**
 * Pemeriksaan akhir sebelum hasil kompresi dipercaya: teks setiap halaman harus sama, tampilannya
 * harus setara dengan sumber, dan pemangkasan font tidak boleh mengubah satu huruf pun.
 * Bila ada layer, semuanya diperiksa sekali lagi dalam keadaan tampil. `plain` = versi sebelum font
 * dipangkas.
 *
 * Mengembalikan { damage, unseen, colored }: `damage` = null bila lolos atau { page, cause }; `unseen` =
 * halaman sumber yang tidak bisa digambar sehingga tidak ada pembandingnya; `colored` = halaman yang masih
 * berwarna padahal diminta abu-abu.
 */
async function inspectResult(mupdf, { source, plain, result }, { lossy, grayscale, ignoreOrder }, onPage) {
  const total = source.countPages();
  const layersOf = (doc) => JSON.stringify(Array.from({ length: doc.countLayers() }, (_, i) => [doc.getLayerName(i), doc.isLayerVisible(i)]));
  const unseen = [];
  const colored = [];
  const damaged = (page, cause) => ({ damage: { page, cause }, unseen, colored });
  if (result.countPages() !== total || layersOf(source) !== layersOf(result)) return damaged(0, 'content');
  // Bila gambar sengaja diubah ke abu-abu, yang dibandingkan adalah versi abu-abu keduanya
  const look = (doc, i, close) => lookAtPage(mupdf, doc, i, grayscale ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, close);
  // MuPDF mengecilkan gambar berpalet dengan cara lain daripada gambar RGB, jadi tampilan kecil bisa
  // berbeda padahal pikselnya sama. Selisih baru dianggap kerusakan bila tetap ada saat dilihat dari dekat.
  const differs = (docA, a, docB, b, i, limit) => {
    if (largestDifference(a, b) <= limit) return false;
    const closeA = look(docA, i, true);
    const closeB = look(docB, i, true);
    return !closeA || !closeB || largestDifference(closeA, closeB) > limit;
  };
  const tolerance = lossy ? 32 : 8;
  const order = (text) => (ignoreOrder ? text.split('\n').sort().join('\n') : text);
  const rounds = source.countLayers() ? 2 : 1;
  for (let step = 0; step < total * rounds; step++) {
    const i = step % total;
    if (step === total) [source, plain, result].filter(Boolean).forEach(showAllLayers);
    const before = look(source, i);
    if (before) {
      const after = look(result, i);
      const middle = plain ? look(plain, i) : null;
      const fontsOk = !plain || (after && middle && middle.text === after.text && !differs(plain, middle, result, after, i, 1.5));
      if (!fontsOk) return damaged(i, 'fonts');
      if (!after || order(before.text) !== order(after.text) || differs(source, before, result, after, i, tolerance)) return damaged(i, 'content');
      if (grayscale && step < total && hasColor(lookAtPage(mupdf, result, i))) colored.push(i);
    } else if (step < total) {
      unseen.push(i);
    }
    onPage?.(i, (step + 1) / (total * rounds));
    await yieldToEventLoop();
  }
  return { damage: null, unseen, colored };
}

/**
 * Perkecil PDF tanpa mengubah halaman menjadi gambar: teks, tautan, formulir, dan daftar isi tetap utuh.
 *
 * level:
 *   lossless  hanya pemadatan ulang; tampilan identik
 *   balanced  gambar di atas 144 DPI diturunkan ke 144 DPI, JPEG mutu 76
 *   maximum   gambar di atas 96 DPI diturunkan ke 96 DPI, JPEG mutu 56
 *   target    gambar diturunkan sehalus mungkin sampai file tidak lebih dari `targetBytes`; lihat TARGET_STEPS
 *   custom    { imageDpi = 150 (0 = tetap), jpegQuality = 76 (0 = jangan kompres ulang), grayscale,
 *               removeMetadata, removeThumbnails, flattenForms }
 *
 * Hasil tidak pernah lebih besar dari sumber: bila tidak ada yang bisa dihemat, yang disimpan adalah
 * salinan sumber (`unchanged: true`), kecuali strukturnya rusak, karena salinannya akan rusak juga. Dokumen
 * bertanda tangan digital juga disalin apa adanya, kecuali `breakSignatures: true`.
 *
 * Bila `targetBytes` tidak tercapai, belum ada yang ditulis ke `outputPath`: jawabannya { ok: false, code: 'TARGET_MISSED',
 * smallestSize, heldPath }, dan hasil terkecilnya menunggu di heldPath sampai keepCompressed() dipanggil. Dengan
 * `allowLarger` hasil terkecil itu langsung disimpan beserta peringatannya.
 */
async function compressPdf(request = {}, onProgress) {
  const { filePath, password = '', level = 'lossless', custom = null, targetBytes = 0, allowLarger = false, outputPath = null, breakSignatures = false, keepFonts = false } = request;
  const opened = new Set();
  const track = (doc) => (opened.add(doc), doc);
  const close = (doc) => (opened.delete(doc), destroyQuietly(doc));
  try {
    let options = readCompressOptions(level, custom);
    const target = level === 'target' ? readTarget(targetBytes) : 0;
    const mupdf = await core.getMuPDF();
    let pdfDoc = track(openSource(mupdf, filePath, password));
    const originalSize = fs.statSync(filePath).size;
    const alreadySmall = originalSize <= target;
    const goal = alreadySmall ? 0 : target; // 0 = tidak perlu mencari ukuran
    if (alreadySmall) options = readCompressOptions('lossless');
    const pageCount = pdfDoc.countPages();
    const warnings = [];
    const signed = core.hasDigitalSignatures(pdfDoc);
    const details = { imagesFound: 0, imagesDownsampled: 0, imageBytesBefore: 0, imageBytesAfter: 0, unusedResources: 0, fontsSubset: false };

    const finish = (bytes, extra = {}) => {
      const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, '_compressed', '.pdf'));
      core.writeFileAtomically(finalPath, bytes);
      const savedBytes = originalSize - bytes.length;
      return {
        ok: true,
        outputPath: finalPath,
        outputFileName: path.basename(finalPath),
        originalSize,
        outputSize: bytes.length,
        savedBytes,
        savedPercent: originalSize > 0 ? Math.round((savedBytes / originalSize) * 1000) / 10 : 0,
        pageCount,
        level,
        imagesProcessed: 0,
        unchanged: false,
        ...(target ? { targetBytes: target, alreadySmall } : {}),
        ...extra,
        details,
        ...(warnings.length ? { warnings } : {}),
      };
    };
    /** Hasilnya tidak layak dipakai: `reason` diikuti "jadi …". */
    const keepSource = (reason) => {
      if (goal && !allowLarger) return { ok: false, code: 'TARGET_MISSED', originalSize, error: `${reason}, jadi ukuran ${sizeText(goal)} tidak bisa dicapai. Belum ada yang disimpan.` };
      const asked = [options.grayscale && 'ubah ke abu-abu', options.removeMetadata && 'hapus metadata', options.flattenForms && 'ratakan formulir'].filter(Boolean);
      warnings.length = 0;
      const missed = goal ? `ukuran ${sizeText(goal)} tidak bisa dicapai dan ` : '';
      warnings.push(`${reason}, jadi ${missed}yang disimpan adalah salinan file asli.${asked.length ? ` Pilihan ${asked.join(', ')} juga belum diterapkan.` : ''}`);
      return finish(fs.readFileSync(filePath), { unchanged: true, ...(goal ? { targetMissed: true } : {}) });
    };

    if (signed && !breakSignatures) {
      return keepSource('Dokumen ini bertanda tangan digital. Kompresi akan membatalkan tanda tangannya');
    }
    const repaired = pdfDoc.wasRepaired();
    if (repaired) warnings.push('Struktur file sumber rusak dan diperbaiki saat dibuka. Periksa kelengkapan halaman hasilnya.');

    let furthest = 0;
    const report = (done, total, stage, message) => onProgress?.({ current: (furthest = Math.max(furthest, done)), total, stage, message });
    report(0, 100, 'prepare', 'Membaca dokumen');

    // 1. Buang yang tidak terpakai lalu buka ulang, sehingga sisanya hanya objek hidup tanpa kembaran
    const wasPdfA = pdfaPart(pdfDoc);
    const claimsPdfA = options.removeMetadata ? 0 : wasPdfA;
    const removed = removeUnwanted(pdfDoc, options);
    details.removed = removed;
    details.unusedResources = pruneUnusedResources(pdfDoc);
    keepDistinct(pdfDoc);
    const garbage = pdfDoc.countObjects() > MAX_OBJECTS_FOR_DEDUPE ? 2 : 4;
    const packing = claimsPdfA === 1 ? '' : 'objstms'; // PDF/A-1 tidak mengizinkan object stream
    const save = (doc, extraOptions) => core.serializePdf(doc, { garbage, allowIncremental: false, extraOptions }).bytes;
    // Di PDF/A dilewati karena daftar glyph (CIDSet) wajib cocok dengan isi font
    const trimFonts = (plain) => {
      if (claimsPdfA || keepFonts) return plain;
      const doc = track(openPdfBytes(mupdf, plain, password));
      try {
        subsetFonts(doc);
        const smaller = save(doc, packing);
        return smaller.length < plain.length ? smaller : plain;
      } catch (err) {
        if (isOutOfMemory(err)) throw err;
        const message = 'Font tertanam tidak bisa dipangkas, jadi disimpan utuh.';
        if (!warnings.includes(message)) warnings.push(message);
        return plain;
      } finally {
        close(doc);
      }
    };
    let cleaned = save(pdfDoc, '');
    close(pdfDoc);
    pdfDoc = track(openPdfBytes(mupdf, cleaned, password));
    cleaned = null; // sudah disalin ke memori MuPDF; untuk pindaian ratusan MB, salinan ini terasa

    // 2. Mode ukuran memadatkan isi lainnya lebih dulu, supaya sisa jatah untuk gambarnya diketahui
    let withoutImages = 0;
    if (goal) {
      report(2, 100, 'streams', 'Memadatkan isi halaman');
      await recompressStreams(pdfDoc, new Set(listImages(pdfDoc).images.map((i) => i.num)));
      const base = save(pdfDoc, packing);
      close(pdfDoc);
      withoutImages = trimFonts(base).length;
      pdfDoc = track(openPdfBytes(mupdf, base, password));
    }

    // 3. Gambar
    const { images, helpers, softMasks } = listImages(pdfDoc);
    details.imagesFound = images.filter((i) => !helpers.has(i.num)).length;
    let shown = new Map();
    let pagesOf = new Map();
    if ((options.imageDpi || goal) && images.length) {
      ({ shown, pages: pagesOf } = await measureImages(mupdf, pdfDoc, (i) => report(5 + (20 * (i + 1)) / pageCount, 100, 'measure', `Mengukur gambar di halaman ${i + 1} dari ${pageCount}`)));
    }
    let fitted = null;
    if (goal) {
      for (const { num } of images) withoutImages -= readRaw(pdfDoc.newIndirect(num)).length;
      const searching = `Mencari mutu gambar terbaik di bawah ${sizeText(goal)}`;
      fitted = await fitImages({ mupdf, pdfDoc, images, shown, softMasks, fixed: withoutImages, aim: aimBelow(goal) }, (share) => report(25 + 40 * share, 100, 'images', searching));
      const { imageDpi, jpegQuality } = TARGET_STEPS[fitted.step];
      details.fitted = { imageDpi, jpegQuality };
    }
    const changed = new Set();
    const untouched = { broken: [], tooLarge: [] };
    for (const [k, info] of images.entries()) {
      if (!goal) report(25 + (40 * k) / images.length, 100, 'images', `Memadatkan gambar ${k + 1} dari ${images.length}`);
      const result = await tryImage(async () => writePlan(pdfDoc, info, fitted ? fitted.plans.get(info.num) : await planImage(mupdf, pdfDoc, info, shown.get(info.num), options, softMasks.has(info.num))));
      if (result?.broken) untouched.broken.push(info.num);
      else if (result?.tooLarge) untouched.tooLarge.push(info.num);
      else if (result) {
        details.imageBytesBefore += result.before;
        details.imageBytesAfter += result.after;
        if (result.resized) details.imagesDownsampled++;
        changed.add(info.num);
        images.forEach((i) => (i.softMaskNum === info.num || i.maskNum === info.num) && changed.add(i.num));
      }
      await yieldToEventLoop();
    }
    fitted = null; // gambar yang sudah disandikan tidak perlu ditahan selama pemeriksaan
    const imagesProcessed = [...changed].filter((num) => !helpers.has(num)).length;
    const where = (nums) => {
      const pages = nums.map((n) => pagesOf.get(n)).filter((p) => p !== undefined);
      return pages.length ? ` (halaman ${describePages(pages)})` : '';
    };
    if (untouched.broken.length) warnings.push(`${untouched.broken.length} gambar datanya rusak, jadi dibiarkan apa adanya${where(untouched.broken)}.`);
    if (untouched.tooLarge.length) warnings.push(`${untouched.tooLarge.length} gambar terlalu besar untuk diolah, jadi dibiarkan apa adanya${where(untouched.tooLarge)}.`);

    if (options.grayscale) {
      const colorful = images.filter((i) => !helpers.has(i.num) && isColorful(describeImage(pdfDoc.newIndirect(i.num)))).map((i) => i.num);
      if (colorful.length) warnings.push(`${colorful.length} gambar tetap berwarna karena jenisnya tidak bisa diubah ke abu-abu${where(colorful)}.`);
    }

    // 4. Stream lain, lalu font
    report(66, 100, 'streams', 'Memadatkan isi halaman');
    if (!goal) await recompressStreams(pdfDoc, new Set(images.map((i) => i.num)));
    const plainBytes = save(pdfDoc, packing);
    close(pdfDoc);
    report(70, 100, 'fonts', 'Memangkas font');
    let bytes = trimFonts(plainBytes);
    const useless = () => bytes.length >= originalSize && !repaired;
    const optimal = alreadySmall ? `File ini sudah di bawah ${sizeText(target)} dan tidak bisa dipadatkan lagi` : 'File ini sudah optimal. Tidak ada ruang yang bisa dihemat';
    if (useless()) return keepSource(optimal);

    // 5. Bandingkan dengan sumber sebelum dianggap berhasil
    const source = track(openSource(mupdf, filePath, password));
    const lossy = Boolean(options.imageDpi || options.jpegQuality || options.grayscale || details.fitted?.imageDpi);
    const checks = { lossy, grayscale: options.grayscale, ignoreOrder: options.flattenForms };
    const check = async (candidate, plain) => {
      const docs = { source, result: track(openPdfBytes(mupdf, candidate, password)), plain: plain && track(openPdfBytes(mupdf, plain, password)) };
      const verdict = await inspectResult(mupdf, docs, checks, (i, share) => report(75 + 24 * share, 100, 'verify', `Memeriksa hasil halaman ${i + 1} dari ${pageCount}`));
      close(docs.result);
      close(docs.plain);
      return verdict;
    };
    let { damage, unseen, colored } = await check(bytes, bytes === plainBytes ? null : plainBytes);
    if (damage?.cause === 'fonts' && goal && plainBytes.length > goal) {
      // Tanpa pemangkasan font hasilnya tidak muat lagi, jadi jatah gambarnya dihitung ulang
      destroyQuietly(...opened);
      opened.clear();
      return await compressPdf({ ...request, keepFonts: true }, onProgress && ((p) => onProgress({ ...p, current: Math.max(p.current, furthest) })));
    }
    if (damage?.cause === 'fonts') {
      warnings.push('Pemangkasan font mengubah tampilan sebagian huruf, jadi font disimpan utuh.');
      bytes = plainBytes;
      if (useless()) return keepSource(optimal);
      ({ damage, unseen, colored } = await check(bytes, null));
    }
    if (damage) {
      const reason = repaired ? 'File sumber rusak dan penyusunan ulangnya mengubah tampilan' : 'Hasil kompresi berbeda dari aslinya di';
      return keepSource(`${reason} halaman ${damage.page + 1}`);
    }
    details.fontsSubset = bytes !== plainBytes;
    if (unseen.length) warnings.push(`Halaman ${describePages(unseen)} rusak di file sumber dan tidak bisa digambar, jadi hasilnya tidak bisa dibandingkan.`);
    if (colored.length) warnings.push(`Pilihan abu-abu hanya mengubah gambar, bukan teks dan garis. Halaman ${describePages(colored)} masih memuat warna.`);

    if (signed) warnings.push('Tanda tangan digital di dokumen ini tidak berlaku lagi karena seluruh file ditulis ulang.');
    if (removed.formFields) warnings.push(`${removed.formFields} kolom formulir diratakan menjadi isi halaman dan tidak bisa diisi lagi.`);
    if (removed.privateData && !options.removeMetadata) warnings.push('Data khusus aplikasi pembuat (misalnya data edit Illustrator) dibuang.');
    if (removed.metadata && wasPdfA) warnings.push('Metadata dihapus, jadi dokumen ini tidak lagi memenuhi PDF/A.');
    if (details.fitted?.imageDpi && details.fitted.imageDpi < 110 && details.imagesDownsampled) {
      warnings.push(`Supaya muat, resolusi gambarnya diturunkan sampai ${details.fitted.imageDpi} dpi. Periksa apakah tulisan hasil pindainya masih terbaca.`);
    }
    report(100, 100, 'done', 'Selesai');
    if (!goal || bytes.length <= goal) return finish(bytes, { imagesProcessed });

    const missed = `Ukuran ${sizeText(goal)} tidak tercapai${withoutImages > goal ? ` karena isi selain gambarnya saja sudah ${sizeText(withoutImages)}` : ''}. Yang terkecil dari file ini ${sizeText(bytes.length)}.`;
    if (allowLarger) {
      warnings.unshift(missed);
      return finish(bytes, { imagesProcessed, targetMissed: true });
    }
    const heldPath = path.join(core.makeWorkDir('kecil'), 'hasil.pdf');
    fs.writeFileSync(heldPath, bytes);
    return { ok: false, code: 'TARGET_MISSED', error: missed, originalSize, smallestSize: bytes.length, heldPath, warnings };
  } catch (err) {
    return friendlyFailure(err, 'Gagal mengompresi PDF.');
  } finally {
    destroyQuietly(...opened);
  }
}

/**
 * Simpan hasil terkecil dari compressPdf() yang tidak mencapai ukuran tujuannya ke `outputPath`, atau buang bila
 * `outputPath` kosong. `heldPath` datang dari jendela, jadi hanya folder sementara buatan compressPdf() yang diterima.
 */
function keepCompressed({ heldPath = '', outputPath = null } = {}) {
  try {
    const dir = path.dirname(path.resolve(String(heldPath)));
    if (path.dirname(dir) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith(HELD_PREFIX)) throw new UserError('Hasil sementaranya tidak ditemukan. Kompres lagi file ini.');
    if (outputPath) {
      if (!fs.existsSync(heldPath)) throw new UserError('Hasil sementaranya sudah terhapus. Kompres lagi file ini.');
      core.writeFileAtomically(outputPath, fs.readFileSync(heldPath));
    }
    core.removeWorkDir(dir);
    return outputPath ? { ok: true, outputPath, outputFileName: path.basename(outputPath), outputSize: fs.statSync(outputPath).size } : { ok: true };
  } catch (err) {
    return friendlyFailure(err, 'Hasil kompresi tidak bisa disimpan.');
  }
}

// ============================================================================
// 10. AUDIT PEMAKAIAN RUANG
// ============================================================================
const CATEGORIES = ['images', 'fonts', 'content', 'forms', 'attachments', 'metadata', 'other'];

/**
 * Rincian ukuran file per kategori. Jumlah semua kategori selalu sama dengan ukuran file.
 *
 * Stream (gambar, font, isi halaman, …) dihitung tepat dari panjang tersimpannya. Objek kecil yang
 * bukan stream tidak punya ukuran pasti karena bisa dikemas bersama-sama, jadi sisanya dibagi
 * menurut panjang tulisannya.
 *
 * @returns {{ok, fileSize, pageCount, bytes, percent, counts, details, largest, warnings?}}
 *   bytes/percent : {images, fonts, content, forms, attachments, metadata, other}
 *   details       : bagian dari `other` dan `images` yang layak dirinci, dalam byte
 *   largest       : 10 item terbesar [{category, label, bytes, pageNumber?}]
 */
async function auditSpaceUsage({ filePath, password = '' } = {}, onProgress) {
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password, { fromDisk: true });
    const fileSize = fs.statSync(filePath).size;
    const pageCount = pdfDoc.countPages();
    const catalog = core.getCatalog(pdfDoc);
    const trailer = pdfDoc.getTrailer();
    const owner = new Map(); // nomor objek → kategori; yang lebih dulu mengklaim yang menang
    const items = [];
    const pageOf = new Map();

    // Jangan menyeberang ke halaman atau objek induk lewat rujukan balik
    const links = new Set(['Parent', 'P', 'Pg', 'Dest', 'D', 'Prev', 'Page', 'StructParent', 'Popup', 'IRT', 'ParentTree', 'SA']);
    const claim = (root, category, stop = () => false) => {
      const stack = [root];
      while (stack.length) {
        const obj = stack.pop();
        if (obj.isIndirect()) {
          const num = obj.asIndirect();
          if (owner.has(num) || stop(obj)) continue;
          owner.set(num, category);
        }
        if (obj.isDictionary()) obj.forEach((v, k) => !links.has(k) && (v.isIndirect() || v.isDictionary() || v.isArray()) && stack.push(v));
        else if (obj.isArray()) obj.forEach((v) => (v.isIndirect() || v.isDictionary() || v.isArray()) && stack.push(v));
      }
    };
    const isPage = (obj) => obj.isDictionary() && ['Page', 'Pages'].includes(nameOf(obj.get('Type')));

    const pages = [];
    core.forEachPageObject(pdfDoc, (page) => pages.push(page));
    const findImages = createImageFinder();
    for (const [index, page] of pages.entries()) {
      for (const num of findImages(page)) if (!pageOf.has(num)) pageOf.set(num, index + 1);
      if (page.get('Thumb').isStream()) claim(page.get('Thumb'), 'thumbnails');
      onProgress?.({ current: index + 1, total: pageCount, stage: 'audit', message: `Memeriksa halaman ${index + 1} dari ${pageCount}` });
      if (index % 20 === 19) await yieldToEventLoop();
    }
    const everything = [...eachObject(pdfDoc)];
    for (const ref of everything) {
      if (ref.isStream() && nameOf(ref.get('Subtype')) === 'Image') claim(ref, 'images', (o) => !o.isStream() || nameOf(o.get('Subtype')) !== 'Image');
    }
    for (const ref of everything) {
      if (ref.isDictionary() && (nameOf(ref.get('Type')) === 'Font' || ref.get('FontFile2').isStream() || ref.get('FontFile3').isStream() || ref.get('FontFile').isStream())) claim(ref, 'fonts');
      else if (ref.isStream() && nameOf(ref.get('Type')) === 'Metadata') claim(ref, 'metadata');
    }
    claim(catalog.get('Names', 'EmbeddedFiles'), 'attachments');
    for (const ref of everything) {
      if (!ref.isDictionary()) continue;
      const type = nameOf(ref.get('Type'));
      if (type === 'Filespec' || type === 'EmbeddedFile' || ref.get('EF').isDictionary()) claim(ref, 'attachments');
      if (ref.get('PieceInfo').isDictionary()) claim(ref.get('PieceInfo'), 'metadata', isPage);
    }
    claim(trailer.get('Info'), 'metadata');
    claim(catalog.get('AcroForm'), 'forms', isPage);
    for (const page of pages) {
      for (const annot of listOf(page.get('Annots'))) {
        if (annot.isDictionary()) claim(annot, nameOf(annot.get('Subtype')) === 'Widget' ? 'forms' : 'annotations', isPage);
      }
    }
    for (const page of pages) {
      claim(page.get('Contents'), 'content');
      claim(page.getInheritable('Resources'), 'content', isPage);
    }
    for (const ref of everything) if (ref.isStream() && nameOf(ref.get('Subtype')) === 'Form') claim(ref, 'content', isPage);
    claim(catalog.get('StructTreeRoot'), 'structure', isPage);
    claim(catalog.get('Outlines'), 'bookmarks', isPage);
    claim(trailer.get('Root'), 'document');
    claim(trailer.get('Encrypt'), 'document');
    for (const page of pages) claim(page, 'document');

    const totals = {};
    const add = (key, bytes) => (totals[key] = (totals[key] || 0) + bytes);
    const textBytes = {};
    let streamTotal = 0;
    let textTotal = 0;
    for (const ref of everything) {
      const num = ref.asIndirect();
      const type = ref.isStream() ? nameOf(ref.get('Type')) : '';
      if (type === 'ObjStm' || type === 'XRef') continue; // hanya wadah; isinya dihitung lewat objek di dalamnya
      const category = owner.get(num) || 'unused';
      if (ref.isStream()) {
        const buffer = ref.readRawStream();
        const size = buffer.getLength();
        destroyQuietly(buffer);
        streamTotal += size;
        add(category, size);
        items.push({ num, category, bytes: size });
      } else if (!ref.isDictionary() && !ref.isArray() && category === 'unused') continue; // nomor kosong
      // resolve() pada stream mengembalikan rujukannya sendiri (lihat pdf-core), jadi kamusnya dihitung per kunci.
      let written = 20;
      if (ref.isStream()) ref.forEach((value, key) => (written += key.length + 2 + value.toString(true).length));
      else written += ref.resolve().toString(true).length;
      textBytes[category] = (textBytes[category] || 0) + written;
      textTotal += written;
    }
    // Bila objeknya dikemas dalam object stream, faktornya jauh di bawah 1; kelebihan di atas 1,3 berarti sisa revisi lama
    const factor = textTotal ? Math.min(1.3, Math.max(0, fileSize - streamTotal) / textTotal) : 0;
    for (const [category, written] of Object.entries(textBytes)) add(category, written * factor);

    const group = { thumbnails: 'images', annotations: 'other', structure: 'other', bookmarks: 'other', document: 'other', unused: 'other' };
    const bytes = Object.fromEntries(CATEGORIES.map((k) => [k, 0]));
    for (const [key, value] of Object.entries(totals)) bytes[group[key] || key] += value;
    for (const key of CATEGORIES) bytes[key] = Math.round(bytes[key]);
    const known = CATEGORIES.reduce((sum, k) => sum + bytes[k], 0);
    // Stream bertumpuk (file rusak atau berbagi data) bisa membuat jumlahnya sedikit melebihi ukuran file
    const overhead = Math.max(0, fileSize - known);
    if (known > fileSize) for (const key of CATEGORIES) bytes[key] = Math.floor((bytes[key] * fileSize) / known);
    bytes.other += fileSize - CATEGORIES.reduce((sum, k) => sum + bytes[k], 0);

    const label = (item) => {
      const ref = pdfDoc.newIndirect(item.num);
      if (item.category === 'images' || item.category === 'thumbnails') {
        const info = describeImage(ref);
        const codec = { DCTDecode: 'JPEG', JPXDecode: 'JPEG 2000', JBIG2Decode: 'JBIG2', CCITTFaxDecode: 'CCITT', FlateDecode: 'Flate', LZWDecode: 'LZW' }[info.filters.at(-1)] || 'tanpa kompresi';
        return `${item.category === 'thumbnails' ? 'Gambar mini' : 'Gambar'} ${info.width} × ${info.height} (${codec})`;
      }
      if (item.category === 'fonts') return fontNames.get(item.num) ? `Font ${fontNames.get(item.num)}` : 'Data font';
      return { content: 'Isi halaman', forms: 'Tampilan formulir', attachments: 'File lampiran', metadata: 'Metadata', annotations: 'Tampilan komentar', unused: 'Data yang tidak terpakai' }[item.category] || 'Data lain';
    };
    const fontNames = new Map();
    let fontCount = 0;
    for (const ref of everything) {
      if (!ref.isDictionary()) continue;
      for (const key of ['FontFile', 'FontFile2', 'FontFile3']) {
        const file = ref.get(key);
        if (!file.isStream() || fontNames.has(file.asIndirect())) continue;
        fontNames.set(file.asIndirect(), nameOf(ref.get('FontName'), 'tanpa nama').replace(/^[A-Z]{6}\+/, ''));
        fontCount++;
      }
    }
    const round = (v) => Math.round(v || 0);
    const masks = new Set(everything.filter((r) => owner.get(r.asIndirect()) === 'images').flatMap((r) => [r.get('SMask'), r.get('Mask')]).filter((m) => m.isStream()).map((m) => m.asIndirect()));
    core.confirmRead(pdfDoc);
    const result = {
      ok: true,
      fileSize,
      pageCount,
      bytes,
      percent: Object.fromEntries(CATEGORIES.map((k) => [k, fileSize ? Math.round((bytes[k] / fileSize) * 1000) / 10 : 0])),
      counts: {
        images: items.filter((i) => i.category === 'images' && !masks.has(i.num)).length,
        fonts: fontCount,
        attachments: everything.filter((r) => r.isStream() && nameOf(r.get('Type')) === 'EmbeddedFile').length,
        formFields: countFormFields(pdfDoc),
      },
      details: {
        thumbnails: round(totals.thumbnails),
        annotations: round(totals.annotations),
        bookmarks: round(totals.bookmarks),
        structure: round(totals.structure),
        document: round(totals.document),
        unused: round(totals.unused),
        overhead: round(overhead),
      },
      largest: items
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 10)
        .filter((i) => i.bytes > 0)
        .map((i) => ({ category: group[i.category] || i.category, label: label(i), bytes: i.bytes, ...(pageOf.has(i.num) ? { pageNumber: pageOf.get(i.num) } : {}) })),
    };
    if (pdfDoc.wasRepaired()) result.warnings = ['Struktur file rusak dan diperbaiki saat dibuka, jadi rinciannya hanya mencakup bagian yang masih terbaca.'];
    return result;
  } catch (err) {
    return friendlyFailure(err, 'Gagal menghitung pemakaian ruang PDF.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 11. PDF → GAMBAR
// ============================================================================
const MIN_DPI = 72;
const MAX_DPI = 600;
const BAND_BYTES = 48 * 1024 * 1024;
const MAX_PAGE_PIXELS = 900e6;
const MAX_JPEG_SIDE = 65500;

/** Tujuan hasil: folder (nama unik) atau satu arsip ZIP. File ZIP baru muncul setelah finish(). */
function createImageOutput({ mode, dir, zipPath }) {
  const taken = new Set();
  const zip = mode === 'zip' ? createZipArchive(zipPath) : null;
  if (!zip) fs.mkdirSync(dir, { recursive: true });
  return {
    /** Nama yang belum terpakai untuk file yang ditulis pemanggil sendiri. */
    reserve: (fileName) => core.buildUniquePath(path.join(dir, fileName), taken),
    save(fileName, bytes) {
      if (!zip) {
        const outputPath = this.reserve(fileName);
        core.writeFileAtomically(outputPath, bytes);
        return { fileName: path.basename(outputPath), outputPath, size: bytes.length };
      }
      zip.add(fileName, bytes);
      return { fileName, size: bytes.length };
    },
    /** Field hasil yang dipakai bersama oleh pdfToImages dan extractImages. */
    finish(files) {
      if (zip) {
        const zipSize = zip.finish();
        return { outputMode: 'zip', zipPath, zipSize, outputPath: zipPath, outputFileName: path.basename(zipPath), outputSize: zipSize };
      }
      const single = files.length === 1 ? files[0] : null;
      return {
        outputMode: 'folder',
        outputDir: dir,
        outputPath: single ? single.outputPath : dir,
        outputFileName: path.basename(single ? single.outputPath : dir),
        outputSize: files.reduce((sum, f) => sum + f.size, 0),
      };
    },
    cleanup: () => zip?.cleanup(),
  };
}

const outputTarget = ({ filePath, outputMode, outputDir, zipPath }, suffix) => ({
  mode: outputMode === 'zip' ? 'zip' : 'folder',
  dir: outputDir || path.dirname(filePath),
  zipPath: zipPath || (outputMode === 'zip' ? core.buildUniquePath(core.siblingPath(filePath, suffix, '.zip')) : null),
});

/** Isi halaman sebagai daftar gambar ulang. Tanpa komentar, kolom formulir tetap ikut karena bagian dari dokumen. */
function recordPage(mupdf, page, includeAnnotations) {
  return core.pageDisplayList(mupdf, page, { annotations: Boolean(includeAnnotations) });
}

/** Pixmap beralpha milik MuPDF menyimpan warna yang sudah dikalikan alpha; PNG menyimpannya terpisah. */
function unpremultiply(px, n) {
  for (let p = 0; p < px.length; p += n) {
    const a = px[p + n - 1];
    if (a === 255 || a === 0) continue;
    for (let c = 0; c < n - 1; c++) px[p + c] = Math.min(255, Math.round((px[p + c] * 255) / a));
  }
  return px;
}

/**
 * Gambar halaman pita demi pita lalu serahkan barisnya ke `write(rows)`. Halaman A3 600 DPI
 * membutuhkan ±210 MB bila utuh; per pita paling banyak BAND_BYTES.
 */
async function renderBands(mupdf, list, { bounds, width, height, colorSpace, alpha }, write) {
  const matrix = mupdf.Matrix.concat(
    mupdf.Matrix.translate(-bounds[0], -bounds[1]),
    mupdf.Matrix.scale(width / (bounds[2] - bounds[0]), height / (bounds[3] - bounds[1]))
  );
  const n = colorSpace.getNumberOfComponents() + (alpha ? 1 : 0);
  let rows = Math.max(16, Math.floor(BAND_BYTES / (width * n) / 16) * 16);
  for (let y = 0; y < height; ) {
    const end = Math.min(height, y + rows);
    let pixmap = null;
    let device = null;
    let pixels;
    try {
      pixmap = new mupdf.Pixmap(colorSpace, [0, y, width, end], alpha);
      if (alpha) pixmap.clear();
      else pixmap.clear(255);
      device = new mupdf.DrawDevice(matrix, pixmap);
      list.run(device, mupdf.Matrix.identity);
      device.close();
      pixels = Buffer.from(pixmap.getPixels());
    } catch (err) {
      if (!isOutOfMemory(err) || rows <= 16) throw err;
      rows = Math.max(16, (rows >> 5) << 4);
      continue;
    } finally {
      destroyQuietly(device, pixmap);
    }
    await write(alpha ? unpremultiply(pixels, n) : pixels);
    y = end;
    await yieldToEventLoop();
  }
}

/**
 * Ubah halaman PDF menjadi gambar.
 *
 * format 'png' | 'jpeg' | 'tiff' · dpi 72–600 (juga ditulis ke dalam file gambarnya) · colorMode 'rgb' | 'gray'
 * transparent (PNG) · includeAnnotations = komentar ikut digambar · jpegQuality 1–100
 * outputMode 'folder' | 'zip' · multiPage (TIFF): semua halaman dalam satu file, baku untuk mode folder
 */
async function pdfToImages(
  {
    filePath,
    password = '',
    format = 'png',
    dpi = 150,
    jpegQuality = 88,
    pageRange = '',
    outputMode = 'folder',
    outputDir = null,
    zipPath = null,
    colorMode = 'rgb',
    transparent = false,
    includeAnnotations = true,
    multiPage = null,
  } = {},
  onProgress
) {
  let pdfDoc = null;
  let output = null;
  let tiff = null;
  try {
    const kind = { png: 'png', jpeg: 'jpeg', jpg: 'jpeg', tiff: 'tiff', tif: 'tiff' }[String(format).toLowerCase()];
    if (!kind) throw new UserError('Format gambar tidak dikenal. Pilih PNG, JPEG, atau TIFF.');
    const warnings = [];
    const asked = finiteOr(dpi, NaN);
    if (!Number.isFinite(asked) || asked <= 0) throw new UserError(`Resolusi harus berupa angka ${MIN_DPI}–${MAX_DPI} DPI.`);
    const baseDpi = clamp(asked, MIN_DPI, MAX_DPI);
    if (baseDpi !== asked) warnings.push(`Resolusi ${asked} DPI di luar batas ${MIN_DPI}–${MAX_DPI}, jadi dipakai ${baseDpi} DPI.`);
    const quality = clamp(finiteOr(jpegQuality, 88), 1, 100);
    const alpha = Boolean(transparent) && kind === 'png';
    if (transparent && !alpha) warnings.push(`Latar transparan hanya tersedia untuk PNG, jadi latar ${kind.toUpperCase()} dibuat putih.`);

    const mupdf = await core.getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password, { fromDisk: true });
    const totalPages = pdfDoc.countPages();
    const indexes = core.parsePageRange(pageRange, totalPages);
    const gray = /^(gray|grey|grayscale|abu)/i.test(String(colorMode));
    const colorSpace = gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB;
    const channels = (gray ? 1 : 3) + (alpha ? 1 : 0);
    const baseName = path.basename(filePath, path.extname(filePath));
    const padding = String(totalPages).length;
    const extension = { png: 'png', jpeg: 'jpg', tiff: 'tif' }[kind];

    const target = outputTarget({ filePath, outputMode, outputDir, zipPath }, '_gambar');
    output = createImageOutput(target);
    const oneFile = kind === 'tiff' && target.mode === 'folder' && multiPage !== false;
    if (kind === 'tiff' && target.mode === 'zip' && multiPage) warnings.push('Di dalam ZIP, TIFF disimpan satu file per halaman.');
    const tiffPath = oneFile ? output.reserve(`${baseName}.${extension}`) : null;
    if (oneFile) tiff = createTiffWriter(createAtomicFile(tiffPath));

    const files = [];
    const rendered = [];
    const failed = [];
    const tooLarge = [];
    for (const [k, pageIndex] of indexes.entries()) {
      onProgress?.({ current: k, total: indexes.length, stage: 'render', message: `Membuat gambar halaman ${pageIndex + 1}` });
      let page = null;
      let list = null;
      try {
        page = pdfDoc.loadPage(pageIndex);
        const bounds = page.getBounds();
        const points = [Math.max(1, bounds[2] - bounds[0]), Math.max(1, bounds[3] - bounds[1])];
        const sizeAt = (d) => points.map((p) => Math.max(1, Math.round((p * d) / 72)));
        const limit = Math.min(Math.sqrt((MAX_PAGE_PIXELS * 5184) / (points[0] * points[1])), kind === 'jpeg' ? (MAX_JPEG_SIDE * 72) / Math.max(...points) : Infinity);
        const pageDpi = Math.min(baseDpi, Math.floor(limit));
        const [width, height] = sizeAt(pageDpi);
        if (pageDpi < baseDpi) warnings.push(`Halaman ${pageIndex + 1} terlalu besar untuk ${baseDpi} DPI, jadi dibuat pada ${pageDpi} DPI (${width} × ${height} piksel).`);
        list = recordPage(mupdf, page, includeAnnotations);

        const fileName = `${baseName}_hal-${String(pageIndex + 1).padStart(padding, '0')}.${extension}`;
        const shape = { bounds: [bounds[0], bounds[1], bounds[0] + points[0], bounds[1] + points[1]], width, height, colorSpace, alpha };
        let saved;
        if (kind === 'tiff') {
          const writer = tiff || createTiffWriter(createMemoryFile());
          writer.beginPage({ width, height, channels, dpi: pageDpi });
          await renderBands(mupdf, list, shape, (rows) => writer.write(rows));
          await writer.endPage();
          if (!tiff) saved = output.save(fileName, writer.finish());
        } else {
          const encoder =
            kind === 'png'
              ? new PngEncoder({ width, height, channels, dpi: pageDpi })
              : new JpegEncoder({ width, height, components: channels, quality, subsample: quality < 90, dpi: pageDpi });
          await renderBands(mupdf, list, shape, (rows) => encoder.write(rows));
          core.confirmRead(pdfDoc); // halaman yang baru setengah terbaca tidak ditulis
          saved = output.save(fileName, await encoder.finish());
        }
        rendered.push(pageIndex);
        if (saved) files.push({ ...saved, pageNumber: pageIndex + 1, width, height, dpi: pageDpi });
      } catch (err) {
        // Kegagalan menulis file berlaku untuk semua halaman, jadi tidak ada gunanya diteruskan
        if (err?.syscall || ['ENOSPC', 'READ_FAILED'].includes(err?.code) || err instanceof UserError) throw err;
        (isOutOfMemory(err) ? tooLarge : failed).push(pageIndex);
      } finally {
        destroyQuietly(list, page);
      }
      await yieldToEventLoop();
    }
    core.confirmRead(pdfDoc);
    if (!rendered.length) throw tooLarge.length ? new Error('out of memory') : new UserError('Tidak ada halaman yang berhasil dijadikan gambar. File mungkin rusak.');
    if (failed.length) warnings.push(`Halaman ${describePages(failed)} tidak bisa digambar karena isinya rusak, jadi dilewati.`);
    if (tooLarge.length) warnings.push(`Halaman ${describePages(tooLarge)} dilewati karena memorinya tidak cukup. Coba resolusi yang lebih rendah untuk halaman itu.`);
    if (tiff) {
      const size = tiff.finish();
      files.push({ fileName: path.basename(tiffPath), outputPath: tiffPath, size, pageCount: rendered.length, dpi: baseDpi });
    }
    const where = output.finish(files);
    onProgress?.({ current: indexes.length, total: indexes.length, stage: 'done', message: 'Selesai' });
    return { ok: true, ...where, count: rendered.length, files, format: kind, dpi: baseDpi, colorMode: gray ? 'gray' : 'rgb', ...(warnings.length ? { warnings } : {}) };
  } catch (err) {
    return friendlyFailure(err, 'Gagal mengonversi PDF ke gambar.', 'Coba resolusi lebih rendah atau rentang halaman yang lebih pendek.');
  } finally {
    tiff?.cleanup();
    output?.cleanup();
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 12. AMBIL GAMBAR ASLI
// ============================================================================
/** Sisipkan profil ICC ke JPEG tanpa menyentuh data gambarnya. */
function embedIccInJpeg(jpeg, icc) {
  const parts = [];
  const room = 65519;
  const count = Math.ceil(icc.length / room);
  for (let i = 0; i < count; i++) {
    const data = icc.subarray(i * room, (i + 1) * room);
    const head = Buffer.alloc(18);
    head.writeUInt16BE(0xffe2, 0);
    head.writeUInt16BE(data.length + 16, 2);
    head.write('ICC_PROFILE\0', 4, 'latin1');
    head[16] = i + 1;
    head[17] = count;
    parts.push(head, data);
  }
  // JFIF (APP0) wajib tetap menjadi segmen pertama
  const at = jpeg[2] === 0xff && jpeg[3] === 0xe0 ? 4 + jpeg.readUInt16BE(4) : 2;
  return Buffer.concat([jpeg.subarray(0, at), ...parts, jpeg.subarray(at)]);
}

/** JPEG di dalam PDF yang bisa disimpan apa adanya sebagai file .jpg dengan warna yang tetap benar; selain itu null. */
function originalJpeg(pdfDoc, ref, info) {
  if (info.softMaskNum || info.maskNum || info.colorKey || !info.cs) return null;
  const jpeg = readJpeg(pdfDoc, ref, info.filters);
  const head = jpeg && parseJpeg(jpeg);
  if (!head?.complete || head.width !== info.width || head.height !== info.height || head.components !== info.cs.n) return null;
  if (head.components === 4) {
    // File .jpg CMYK buatan Adobe menyimpan nilai terbalik. Di PDF hal itu ditandai /Decode [1 0 …].
    return info.cs.family !== 'DeviceN' && head.adobeTransform !== null && info.inverted ? jpeg : null;
  }
  if (!info.plainDecode || !['DeviceGray', 'DeviceRGB', 'CalGray', 'CalRGB', 'ICCBased', 'G', 'RGB'].includes(info.cs.family)) return null;
  if (info.cs.family === 'ICCBased' && !head.icc) {
    const icc = readDecoded(ref.get('ColorSpace').get(1));
    if (iccComponents(icc) === head.components && !/s\0?R\0?G\0?B/.test(icc.toString('latin1')) && icc.length < 4e6) return embedIccInJpeg(jpeg, icc);
  }
  return jpeg;
}

/** Sampel 1 atau 16 bit yang bisa langsung menjadi PNG tanpa diturunkan ke 8 bit. */
async function originalSamples(ref, info) {
  if (info.softMaskNum || info.maskNum || info.colorKey || !info.cs || !['DeviceGray', 'DeviceRGB', 'CalGray', 'CalRGB'].includes(info.cs.family)) return null;
  if (!(info.bpc === 1 && info.cs.n === 1) && info.bpc !== 16) return null;
  if (!info.plainDecode && !info.inverted) return null;
  const size = Math.ceil((info.width * info.cs.n * info.bpc) / 8) * info.height;
  if (info.filters[0] === 'FlateDecode' && !inflateStrict(readRaw(ref))) return null;
  const decoded = readDecoded(ref);
  if (decoded.length < size) return null;
  const data = info.plainDecode ? decoded.subarray(0, size) : decoded.subarray(0, size).map((v) => 255 - v);
  return encodePng({ data, width: info.width, height: info.height, channels: info.cs.n, bitDepth: info.bpc });
}

/** Gambar apa pun → PNG abu-abu/RGB, dengan kanal alpha dari mask-nya bila ada. */
async function imageToPng(mupdf, image) {
  let pixmap = null;
  let converted = null;
  let mask = null;
  let maskPixmap = null;
  try {
    const width = image.getWidth();
    const height = image.getHeight();
    if (width * height * 4 > MAX_DECODED_IMAGE) return null;
    pixmap = image.toPixmap();
    const space = pixmap.getColorSpace();
    if (!space) {
      // Gambar stensil: bagian yang dicat menjadi hitam di atas latar tembus pandang
      const ink = Buffer.from(pixmap.getPixels());
      const data = Buffer.alloc(ink.length * 2);
      for (let i = 0; i < ink.length; i++) data[i * 2 + 1] = ink[i];
      return encodePng({ data, width, height, channels: 2 });
    }
    const gray = space.getNumberOfComponents() === 1 && /gray/i.test(space.getName());
    mask = image.getMask();
    // Alpha pada pixmap hanya berarti untuk colour key; pada mask ber-Matte nilainya selalu 255
    const hasAlpha = Boolean(pixmap.getAlpha());
    converted = pixmap.convertToColorSpace(gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, hasAlpha);
    const n = gray ? 1 : 3;
    let data = Buffer.from(converted.getPixels());
    if (hasAlpha && !mask) return encodePng({ data: unpremultiply(data, n + 1), width, height, channels: n + 1 });

    if (mask) {
      maskPixmap = mask.toPixmap();
      let alpha = Buffer.from(maskPixmap.getPixels());
      const [mw, mh] = [maskPixmap.getWidth(), maskPixmap.getHeight()];
      if (alpha.length !== mw * mh) return null;
      if (mw !== width || mh !== height) alpha = resample(alpha, mw, mh, 1, width, height, true);
      const step = n + (hasAlpha ? 1 : 0);
      const merged = Buffer.allocUnsafe(width * height * (n + 1));
      for (let i = 0, p = 0; i < width * height; i++) {
        for (let c = 0; c < n; c++) merged[p++] = data[i * step + c];
        merged[p++] = alpha[i];
      }
      data = merged;
    }
    return encodePng({ data, width, height, channels: n + (mask ? 1 : 0) });
  } finally {
    destroyQuietly(maskPixmap, converted, pixmap);
    releaseImage(mupdf, mask);
  }
}

/**
 * Simpan gambar yang tertanam di halaman terpilih. JPEG disalin tanpa dikompres ulang (`original`, profil
 * warnanya disertakan bila perlu); jenis lain menjadi PNG tanpa kehilangan mutu. Gambar yang sama di
 * beberapa halaman hanya disimpan sekali.
 *
 * `minSize` melewatkan gambar yang lebar atau tingginya di bawah sekian piksel (garis, ikon kecil).
 * files: [{ fileName, outputPath?, size, width, height, format:'jpeg'|'png', original, pages:[…] }]
 */
async function extractImages(
  { filePath, password = '', pageRange = '', outputMode = 'folder', outputDir = null, zipPath = null, minSize = 0 } = {},
  onProgress
) {
  let pdfDoc = null;
  let output = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = openSource(mupdf, filePath, password);
    showAllLayers(pdfDoc); // gambar di layer tersembunyi juga bagian dari dokumen
    const indexes = core.parsePageRange(pageRange, pdfDoc.countPages());
    const padding = String(pdfDoc.countPages()).length;
    const baseName = path.basename(filePath, path.extname(filePath));
    const smallest = Math.max(0, finiteOr(minSize, 0));
    const target = outputTarget({ filePath, outputMode, outputDir, zipPath }, '_gambar-asli');
    const findImages = createImageFinder();
    const found = new Map(); // kunci gambar → entri file
    const broken = new Set();
    const tooLarge = new Set();
    const unreadable = [];
    let small = 0;

    for (const [k, pageIndex] of indexes.entries()) {
      onProgress?.({ current: k, total: indexes.length, stage: 'extract', message: `Mencari gambar di halaman ${pageIndex + 1}` });
      const held = new Map();
      const seen = []; // urutan tampil di halaman ini
      let page = null;
      let device = null;
      try {
        for (const num of findImages(pdfDoc.findPage(pageIndex))) {
          try {
            const image = pdfDoc.loadImage(pdfDoc.newIndirect(num));
            held.set(image.pointer, { num, image });
          } catch (err) {
            (isOutOfMemory(err) ? tooLarge : broken).add(num);
          }
        }
        const note = (image) => {
          const num = held.get(image.pointer)?.num || 0;
          if (num) destroyQuietly(image);
          if (!num || !seen.some((s) => s.num === num)) seen.push({ num, image: num ? null : image });
        };
        device = new mupdf.Device({ fillImage: note, fillImageMask: note });
        page = pdfDoc.loadPage(pageIndex);
        page.run(device, mupdf.Matrix.identity);
        device.close();

        let order = 0;
        for (const { num, image: inline } of seen) {
          const known = num && found.get(`obj:${num}`);
          if (known) {
            if (known.pages.at(-1) !== pageIndex + 1) known.pages.push(pageIndex + 1);
            order++;
            continue;
          }
          const image = inline || [...held.values()].find((h) => h.num === num).image;
          const [width, height] = [image.getWidth(), image.getHeight()];
          if (Math.min(width, height) < smallest) {
            small++;
            continue;
          }
          const ref = num ? pdfDoc.newIndirect(num) : null;
          let jpeg = null;
          let png = null;
          try {
            const info = ref && describeImage(ref);
            if (info?.filters[0] === 'FlateDecode' && !inflateStrict(readRaw(ref))) throw new Error('data rusak');
            jpeg = ref && originalJpeg(pdfDoc, ref, info);
            png = jpeg ? null : (ref && (await originalSamples(ref, info))) || (await imageToPng(mupdf, image));
            if (!jpeg && !png) tooLarge.add(num || `${pageIndex}:${order}`);
          } catch (err) {
            // Satu gambar yang gagal tidak boleh ikut menggugurkan gambar lain di halaman itu
            (isOutOfMemory(err) ? tooLarge : broken).add(num || `${pageIndex}:${order}`);
          }
          if (!jpeg && !png) continue;
          const bytes = jpeg || png;
          const key = num ? `obj:${num}` : `isi:${crypto.createHash('sha1').update(bytes).digest('hex')}`;
          if (found.has(key)) {
            if (found.get(key).pages.at(-1) !== pageIndex + 1) found.get(key).pages.push(pageIndex + 1);
            continue;
          }
          output = output || createImageOutput(target);
          const fileName = `${baseName}_hal-${String(pageIndex + 1).padStart(padding, '0')}_gambar-${++order}.${jpeg ? 'jpg' : 'png'}`;
          found.set(key, { ...output.save(fileName, bytes), width, height, format: jpeg ? 'jpeg' : 'png', original: Boolean(jpeg), pages: [pageIndex + 1] });
        }
      } catch (err) {
        if (err?.syscall || err?.code === 'ENOSPC' || isOutOfMemory(err)) throw err;
        unreadable.push(pageIndex);
      } finally {
        for (const { image } of seen) destroyQuietly(image);
        for (const { image } of held.values()) releaseImage(mupdf, image);
        destroyQuietly(device, page);
      }
      await yieldToEventLoop();
    }

    const files = [...found.values()];
    const warnings = [];
    if (broken.size) warnings.push(`${broken.size} gambar datanya rusak, jadi tidak disimpan.`);
    if (tooLarge.size) warnings.push(`${tooLarge.size} gambar terlalu besar untuk dibuka, jadi tidak disimpan.`);
    if (unreadable.length) warnings.push(`Halaman ${describePages(unreadable)} tidak bisa dibaca, jadi dilewati.`);
    if (small) warnings.push(`${small} gambar lebih kecil dari ${smallest} piksel dilewati.`);
    if (!files.length) {
      const reason = warnings.length ? ` ${warnings.join(' ')}` : ' Teks dan garis di PDF bukan gambar; gunakan "PDF ke Gambar" untuk memotret halamannya.';
      return { ok: false, error: `Tidak ada gambar yang bisa diambil dari halaman yang dipilih.${reason}`, code: 'NO_IMAGES' };
    }
    const where = output.finish(files);
    onProgress?.({ current: indexes.length, total: indexes.length, stage: 'done', message: 'Selesai' });
    return { ok: true, ...where, count: files.length, files, ...(warnings.length ? { warnings } : {}) };
  } catch (err) {
    return friendlyFailure(err, 'Gagal mengambil gambar dari PDF.');
  } finally {
    output?.cleanup();
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 13. GAMBAR → PDF
// ============================================================================
/** Nilai JavaScript → sintaks PDF. String dipakai apa adanya, jadi nama ditulis "/Nama" dan rujukan "5 0 R". */
function pdfSyntax(value) {
  if (Array.isArray(value)) return `[${value.map(pdfSyntax).join(' ')}]`;
  if (value && typeof value === 'object') {
    return `<<${Object.entries(value).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `/${k} ${pdfSyntax(v)}`).join('')}>>`;
  }
  return typeof value === 'number' ? String(+value.toFixed(4)) : String(value);
}

/**
 * Penulis PDF yang langsung mengalir ke disk. Ratusan foto resolusi penuh tidak muat di heap MuPDF
 * (±2 GB), sedangkan di sini yang ada di memori hanya satu gambar.
 */
function createPdfWriter(targetPath) {
  const file = createAtomicFile(targetPath);
  const offsets = [];
  const hash = crypto.createHash('md5');
  file.write(Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1'));
  return {
    reserve: () => offsets.push(0),
    object(value, num = this.reserve()) {
      offsets[num - 1] = file.write(Buffer.from(`${num} 0 obj\n${pdfSyntax(value)}\nendobj\n`, 'latin1'));
      return num;
    },
    stream(dict, bytes, num = this.reserve()) {
      offsets[num - 1] = file.write(Buffer.from(`${num} 0 obj\n${pdfSyntax({ ...dict, Length: bytes.length })}\nstream\n`, 'latin1'));
      file.write(bytes);
      file.write(Buffer.from('\nendstream\nendobj\n', 'latin1'));
      hash.update(bytes.subarray(0, 4096));
      return num;
    },
    finish(root, info) {
      const start = file.size;
      const id = `<${hash.update(String(start)).digest('hex')}>`;
      const rows = offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('');
      const trailer = pdfSyntax({ Size: offsets.length + 1, Root: `${root} 0 R`, Info: `${info} 0 R`, ID: [id, id] });
      file.write(Buffer.from(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${rows}trailer\n${trailer}\nstartxref\n${start}\n%%EOF\n`, 'latin1'));
      return file.commit();
    },
    cleanup: () => file.cleanup(),
  };
}

const DEVICE_SPACES = { 1: '/DeviceGray', 3: '/DeviceRGB', 4: '/DeviceCMYK' };
const DEFAULT_IMAGE_DPI = 96;

function detectRaster(bytes) {
  const text = (from, to) => bytes.toString('latin1', from, to);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpeg';
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (['II*\0', 'MM\0*'].includes(text(0, 4))) return 'tiff';
  if (['II+\0', 'MM\0+'].includes(text(0, 4))) return 'bigtiff';
  if (text(0, 4) === 'GIF8') return 'gif';
  if (text(0, 2) === 'BM') return 'bmp';
  if (text(0, 1024).includes('%PDF-')) return 'pdf';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'webp';
  if (text(4, 8) === 'ftyp') return /avif|avis/.test(text(8, 32)) ? 'avif' : 'heic';
  return 'other';
}

/** Piksel hasil urai MuPDF: warna rapat tanpa alpha, dan bidang alpha terpisah bila memang dipakai. */
function readPixmap(mupdf, pixmap) {
  let converted = null;
  try {
    const space = pixmap.getColorSpace();
    const keepAlpha = Boolean(pixmap.getAlpha());
    const native = space && DEVICE_SPACES[space.getNumberOfComponents()] && !/lab/i.test(space.getName());
    if (!native) converted = pixmap.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, keepAlpha);
    const source = converted || pixmap;
    const step = source.getNumberOfComponents();
    const n = step - (keepAlpha ? 1 : 0);
    const px = Buffer.from(source.getPixels());
    const size = { width: source.getWidth(), height: source.getHeight(), n };
    if (!keepAlpha) return { ...size, data: px, alpha: null };
    let low = 255;
    let high = 0;
    for (let p = n; p < px.length; p += step) {
      if (px[p] < low) low = px[p];
      if (px[p] > high) high = px[p];
    }
    // BMP 32 bit umumnya mengisi bait keempat dengan 0 tanpa maksud transparan
    const real = low < 255 && high > 0;
    if (real) unpremultiply(px, step);
    const data = Buffer.allocUnsafe(size.width * size.height * n);
    const alpha = real ? Buffer.allocUnsafe(size.width * size.height) : null;
    for (let i = 0, p = 0, q = 0; p < px.length; i++, p += step) {
      for (let c = 0; c < n; c++) data[q++] = px[p + c];
      if (real) alpha[i] = px[p + n];
    }
    return { ...size, data, alpha };
  } finally {
    destroyQuietly(converted);
  }
}

/** Piksel terurai → gambar siap tanam, tanpa kehilangan data. */
async function packPixels({ data, width, height, n, alpha = null, icc = null, bpc = 8 }) {
  const main = await packSamples({ data, width, height, colors: n, bpc, usePalette: bpc === 8 });
  const mask = alpha && alpha.some((v) => v !== 255) ? await packSamples({ data: alpha, width, height, colors: 1, bpc: 8, isMask: true }) : null;
  return { width, height, main: { ...main, space: DEVICE_SPACES[n], icc: iccComponents(icc) === n ? icc : null }, mask };
}

/** Gambar yang dibaca lewat pengurai bawaan MuPDF (BMP, JPEG 2000, PSD, JPEG jenis langka, …). */
async function frameViaMuPDF(mupdf, bytes) {
  let image = null;
  let pixmap = null;
  try {
    image = new mupdf.Image(bytes);
    if (image.getWidth() * image.getHeight() * 4 > MAX_DECODED_IMAGE) throw new UserError('Gambar terlalu besar untuk dibuka.');
    const resolution = { dpiX: image.getXResolution(), dpiY: image.getYResolution() };
    pixmap = image.toPixmap();
    return { ...(await packPixels(readPixmap(mupdf, pixmap))), ...resolution, orientation: 1 };
  } finally {
    destroyQuietly(pixmap, image);
  }
}

async function frameFromJpeg(mupdf, bytes) {
  const info = parseJpeg(bytes);
  if (!info) throw new UserError('File JPEG rusak: kepala gambarnya tidak terbaca.');
  if (!info.complete) throw new UserError('File JPEG terpotong, kemungkinan belum selesai disalin atau diunduh.');
  const { width, height, components, dpiX, dpiY, orientation } = info;
  if (!height || info.precision !== 8 || ![0, 1, 2].includes(info.sof) || !DEVICE_SPACES[components]) {
    return { ...(await frameViaMuPDF(mupdf, bytes)), dpiX, dpiY, orientation };
  }
  const main = { raw: bytes.subarray(0, findJpegEnd(bytes, info.scanAt)), filter: 'DCTDecode', parms: info.storedAsRgb ? { ColorTransform: 0 } : null, bpc: 8, space: DEVICE_SPACES[components], icc: info.icc };
  if (components === 4 && info.adobeTransform !== null) main.decode = [1, 0, 1, 0, 1, 0, 1, 0]; // kebiasaan Adobe: nilai CMYK terbalik
  return { width, height, dpiX, dpiY, orientation, main, mask: null };
}

async function frameFromPng(mupdf, bytes) {
  const info = parsePng(bytes);
  if (!info) throw new UserError('File PNG rusak.');
  const { width, height, bitDepth, colorType, channels, dpiX, dpiY, orientation, trns } = info;
  const compressed = Buffer.concat(info.idat);
  const inflated = inflateStrict(compressed);
  const stride = Math.ceil((width * channels * bitDepth) / 8);
  if (!inflated || (!info.interlaced && inflated.length < (stride + 1) * height)) throw new UserError('File PNG rusak atau terpotong.');
  const base = { dpiX, dpiY, orientation };
  const colors = colorType === 3 ? 3 : channels - (colorType & 4 ? 1 : 0);
  const icc = iccComponents(info.icc) === colors ? info.icc : null;

  if (colorType & 4) {
    const px = decodePngPixels(info, inflated);
    const bytesPer = bitDepth / 8;
    const step = channels * bytesPer;
    const data = Buffer.allocUnsafe(width * height * colors * bytesPer);
    const alpha = Buffer.allocUnsafe(width * height);
    for (let i = 0, p = 0, q = 0; i < alpha.length; i++, p += step) {
      for (let c = 0; c < colors * bytesPer; c++) data[q++] = px[p + c];
      alpha[i] = px[p + colors * bytesPer];
    }
    return { ...(await packPixels({ data, width, height, n: colors, alpha, icc, bpc: bitDepth })), ...base };
  }

  const main = { bpc: bitDepth, space: DEVICE_SPACES[colors], icc, filter: 'FlateDecode' };
  let mask = null;
  if (colorType === 3) {
    if (!info.palette) throw new UserError('File PNG rusak: paletnya tidak ada.');
    const count = Math.min(1 << bitDepth, Math.floor(info.palette.length / 3));
    main.palette = { count, table: info.palette.subarray(0, count * 3) };
    if (trns && trns.some((v) => v !== 255)) {
      const indexes = decodePngPixels(info, inflated);
      const values = bitDepth === 8 ? indexes : unpackBits(indexes, width, height, bitDepth);
      mask = await packSamples({ data: values.map((v) => (v < trns.length ? trns[v] : 255)), width, height, colors: 1, bpc: 8, isMask: true });
    }
  } else if (trns) {
    main.colorKey = Array.from({ length: colors }, (_, c) => trns.readUInt16BE(c * 2)).flatMap((v) => [v, v]);
  }
  if (info.interlaced) {
    const packed = await flateImage({ data: decodePngPixels(info, inflated), width, height, colors: channels, bpc: bitDepth });
    Object.assign(main, packed);
  } else {
    // Data PNG adalah Flate + prediktor yang sama persis dengan /Predictor 15 di PDF
    main.raw = compressed;
    main.parms = { Predictor: 15, Colors: channels, BitsPerComponent: bitDepth, Columns: width };
  }
  return { width, height, ...base, main, mask };
}

/** Urai data LZW sebuah bingkai GIF menjadi nomor warna per piksel. */
function decodeGifIndexes(data, codeSize, count) {
  const clear = 1 << codeSize;
  const prefix = new Uint16Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);
  for (let i = 0; i < clear; i++) suffix[i] = i;
  const out = new Uint8Array(count);
  let filled = 0;
  let at = 0;
  let acc = 0;
  let held = 0;
  let width = codeSize + 1;
  let next = clear + 2;
  let previous = -1;
  let first = 0;
  while (filled < count) {
    while (held < width) {
      if (at >= data.length) throw new UserError('File GIF terpotong.');
      acc |= data[at++] << held;
      held += 8;
    }
    const code = acc & ((1 << width) - 1);
    acc >>>= width;
    held -= width;
    if (code === clear) {
      width = codeSize + 1;
      next = clear + 2;
      previous = -1;
      continue;
    }
    if (code === clear + 1) throw new UserError('File GIF terpotong.');
    if (code > next || (previous < 0 && code >= clear)) throw new UserError('File GIF rusak.');
    let depth = 0;
    let walk = code;
    if (code === next) {
      stack[depth++] = first;
      walk = previous;
    }
    for (; walk >= clear; walk = prefix[walk]) stack[depth++] = suffix[walk];
    first = suffix[walk];
    stack[depth++] = first;
    while (depth && filled < count) out[filled++] = stack[--depth];
    if (previous >= 0 && next < 4096) {
      prefix[next] = previous;
      suffix[next++] = first;
      if (next === 1 << width && width < 12) width++;
    }
    previous = code;
  }
  return out;
}

/**
 * Bingkai pertama sebuah GIF. Diurai sendiri karena pembaca bawaan MuPDF mengganti piksel transparan
 * dengan warna latar. `frames` dihitung agar animasi bisa diberitahukan ke pengguna.
 */
function decodeGif(bytes) {
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (!width || !height) throw new UserError('File GIF rusak.');
  if (width * height * 4 > MAX_DECODED_IMAGE) throw new UserError('Gambar terlalu besar untuk dibuka.');
  const paletteSize = (flags) => (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  const data = Buffer.alloc(width * height * 3, 255);
  const alpha = Buffer.alloc(width * height);
  let at = 13 + paletteSize(bytes[10]);
  const globalPalette = bytes.subarray(13, at);
  let frames = 0;
  let clearIndex = -1;
  const readBlocks = () => {
    const parts = [];
    while (at < bytes.length && bytes[at]) {
      parts.push(bytes.subarray(at + 1, at + 1 + bytes[at]));
      at += bytes[at] + 1;
    }
    at++;
    return parts;
  };
  while (at < bytes.length) {
    if (bytes[at] === 0x21) {
      const label = bytes[at + 1];
      at += 2;
      const [head] = readBlocks();
      if (label === 0xf9 && !frames && head?.length >= 4) clearIndex = head[0] & 1 ? head[3] : -1;
      continue;
    }
    if (bytes[at] !== 0x2c || at + 11 > bytes.length) break;
    const [left, top, w, h] = [1, 3, 5, 7].map((k) => bytes.readUInt16LE(at + k));
    const flags = bytes[at + 9];
    const local = paletteSize(flags);
    const palette = local ? bytes.subarray(at + 10, at + 10 + local) : globalPalette;
    const codeSize = bytes[at + 10 + local];
    at += 11 + local;
    const packed = readBlocks();
    if (++frames > 1) continue;
    if (codeSize < 2 || codeSize > 8 || !palette.length) throw new UserError('File GIF rusak.');
    const indexes = decodeGifIndexes(Buffer.concat(packed), codeSize, w * h);
    // Baris berjalin disimpan dalam empat putaran
    const rows = flags & 0x40 ? [[0, 8], [4, 8], [2, 4], [1, 2]].flatMap(([from, step]) => Array.from({ length: Math.ceil(Math.max(0, h - from) / step) }, (_, i) => from + i * step)) : null;
    for (let y = 0, i = 0; y < h; y++) {
      const row = top + (rows ? rows[y] : y);
      for (let x = 0; x < w; x++, i++) {
        const v = indexes[i];
        if (v === clearIndex || row >= height || left + x >= width) continue;
        const p = row * width + left + x;
        palette.copy(data, p * 3, v * 3, v * 3 + 3);
        alpha[p] = 255;
      }
    }
  }
  if (!frames) throw new UserError('File GIF rusak atau terpotong.');
  return { data, alpha, width, height, n: 3, frames };
}

/** Semua halaman TIFF satu per satu. Gambar mini dan topeng (NewSubfileType bit 0 dan 2) bukan halaman, jadi dilewati. */
async function* framesFromTiff(mupdf, bytes) {
  const dirs = parseTiffDirectories(bytes);
  let doc = null;
  try {
    doc = mupdf.Document.openDocument(bytes, 'image/tiff');
    const total = doc.countPages();
    for (let i = 0; i < total; i++) {
      const tags = dirs[i] || new Map();
      const tag = (id, fallback = 0) => (tags.has(id) ? tags.get(id)[0] : fallback);
      if (tag(254) & 5 && total > 1) continue;
      const orientation = tag(274, 1);
      const base = { ...tiffResolution(tags), orientation: orientation >= 1 && orientation <= 8 ? orientation : 1 };
      let page = null;
      let device = null;
      let pixmap = null;
      try {
        const width = tag(256);
        const height = tag(257);
        const bits = tag(258, 1);
        if (width * height * 4 > MAX_DECODED_IMAGE) throw new UserError('Gambar terlalu besar untuk dibuka.');
        const strips = tags.get(273) || [];
        if (tag(259) === 4 && strips.length === 1 && tag(266, 1) === 1 && !tag(293) && tag(262) <= 1 && bits === 1 && tag(277, 1) === 1) {
          // Faks Grup 4 dalam satu strip bisa dipindahkan apa adanya
          const raw = bytes.subarray(strips[0], strips[0] + tag(279));
          const parms = { K: -1, Columns: width, Rows: height, ...(tag(262) === 1 ? { BlackIs1: true } : {}) };
          yield { width, height, ...base, main: { raw, filter: 'CCITTFaxDecode', parms, bpc: 1, space: '/DeviceGray' }, mask: null };
          continue;
        }
        device = new mupdf.Device({
          fillImage(image) {
            try {
              if (!pixmap) pixmap = image.toPixmap();
            } finally {
              destroyQuietly(image);
            }
          },
        });
        page = doc.loadPage(i);
        page.run(device, mupdf.Matrix.identity);
        device.close();
        if (!pixmap) throw new UserError('Isi halaman TIFF ini tidak terbaca.');
        const pixels = readPixmap(mupdf, pixmap);
        if (bits === 1 && pixels.n === 1 && !pixels.alpha) {
          const data = packBits(pixels.data.map((v) => (v > 127 ? 1 : 0)), pixels.width, pixels.height, 1);
          const packed = await packSamples({ data, width: pixels.width, height: pixels.height, colors: 1, bpc: 1 });
          yield { width: pixels.width, height: pixels.height, ...base, main: { ...packed, space: '/DeviceGray' }, mask: null };
        } else if ([6, 7].includes(tag(259)) && !pixels.alpha) {
          // Aslinya JPEG berpotongan. Disimpan tanpa kompresi JPEG ukurannya bisa sepuluh kali lipat.
          const raw = encodeJpeg({ data: pixels.data, width: pixels.width, height: pixels.height, components: pixels.n, quality: 92, subsample: false });
          yield { width: pixels.width, height: pixels.height, ...base, main: { raw, filter: 'DCTDecode', parms: null, bpc: 8, space: DEVICE_SPACES[pixels.n] }, mask: null, note: 'reencoded' };
        } else {
          const profile = tags.get(34675);
          yield { ...(await packPixels({ ...pixels, icc: profile ? Buffer.from(profile) : null })), ...base, note: bits > 8 ? 'reduced' : null };
        }
      } catch (err) {
        yield { error: err, pageNumber: i + 1 };
      } finally {
        destroyQuietly(pixmap, device, page);
      }
    }
  } finally {
    destroyQuietly(doc);
  }
}

/** Baca satu file gambar menjadi satu atau beberapa bingkai siap tanam. */
async function* readRasterFile(mupdf, filePath) {
  let bytes;
  try {
    if (!fs.statSync(filePath).isFile()) throw new UserError('Ini folder, bukan file gambar.');
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw new UserError('File tidak ditemukan.');
    if (err?.syscall) throw new UserError('File tidak bisa dibaca karena terkunci atau Anda tidak punya izin.');
    throw err;
  }
  if (!bytes.length) throw new UserError('File kosong.');
  const kind = detectRaster(bytes);
  if (kind === 'pdf') throw new UserError('File ini PDF, bukan gambar.');
  if (kind === 'bigtiff') throw new UserError('TIFF jenis BigTIFF belum didukung.');
  if (['webp', 'heic', 'avif'].includes(kind)) throw new UserError(`Format ${kind === 'webp' ? 'WebP' : kind.toUpperCase()} belum didukung. Simpan dulu sebagai JPG atau PNG.`);
  if (kind === 'tiff') yield* framesFromTiff(mupdf, bytes);
  else if (kind === 'jpeg') yield await frameFromJpeg(mupdf, bytes);
  else if (kind === 'png') yield await frameFromPng(mupdf, bytes);
  else if (kind === 'gif') {
    const { frames, ...pixels } = decodeGif(bytes);
    yield { ...(await packPixels(pixels)), dpiX: 0, dpiY: 0, orientation: 1, note: frames > 1 ? 'animation' : null };
  } else {
    const frame = await frameViaMuPDF(mupdf, bytes);
    // MuPDF membulatkan DPI milik BMP ke bawah, jadi dibaca langsung dari headernya
    if (kind === 'bmp' && bytes.length >= 54 && bytes.readUInt32LE(14) >= 40) {
      Object.assign(frame, { dpiX: bytes.readInt32LE(38) * 0.0254, dpiY: bytes.readInt32LE(42) * 0.0254 });
    }
    yield frame;
  }
}

// Ukuran dalam titik (1/72 inci), posisi tegak
const PAPER_SIZES = { a3: [841.89, 1190.55], a4: [595.28, 841.89], a5: [419.53, 595.28], letter: [612, 792], legal: [612, 1008], f4: [609.45, 935.43] };
const MAX_PAGE_POINTS = 14400;

/**
 * Matriks yang menempatkan gambar tepat di kotak (x, y, w, h) dengan arah yang benar menurut
 * orientasi EXIF 1–8. `w` dan `h` adalah ukuran setelah diputar.
 */
function orientedMatrix(orientation, x, y, w, h) {
  return {
    1: [w, 0, 0, h, x, y],
    2: [-w, 0, 0, h, x + w, y],
    3: [-w, 0, 0, -h, x + w, y + h],
    4: [w, 0, 0, -h, x, y + h],
    5: [0, -h, -w, 0, x + w, y + h],
    6: [0, -h, w, 0, x, y + h],
    7: [0, h, w, 0, x, y],
    8: [0, h, -w, 0, x + w, y],
  }[orientation];
}

function readPaper(pageSize, orientation) {
  if (pageSize === 'auto') return null;
  if (pageSize && typeof pageSize === 'object') {
    const size = [finiteOr(pageSize.width, 0), finiteOr(pageSize.height, 0)];
    if (size.some((v) => v < 20 || v > MAX_PAGE_POINTS)) throw new UserError(`Ukuran halaman harus 20–${MAX_PAGE_POINTS} titik.`);
    return size;
  }
  const size = PAPER_SIZES[String(pageSize || 'a4').toLowerCase()];
  if (!size) throw new UserError('Ukuran halaman tidak dikenal. Pilih auto, A3, A4, A5, Letter, Legal, atau F4.');
  const [short, long] = [Math.min(...size), Math.max(...size)];
  return orientation === 'landscape' ? [long, short] : [short, long];
}

/** Susunan petak terbaik untuk `count` gambar di kertas `width` × `height`. */
function gridFor(count, width, height) {
  let best = [1, count];
  let score = 0;
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    const cell = Math.min(width / cols / 4, height / rows / 3) + Math.min(width / cols / 3, height / rows / 4) - (cols * rows - count) * 1e-3;
    if (cell > score) [best, score] = [[cols, rows], cell];
  }
  return best;
}

/**
 * Buat PDF dari gambar, urut sesuai `imagePaths`. JPEG disalin tanpa dikompres ulang (video "foto bergerak"
 * yang menempel di belakangnya tidak ikut), jenis lain disimpan tanpa kehilangan mutu, transparansi tetap, dan
 * setiap halaman TIFF menjadi gambar sendiri.
 *
 * pageSize    'auto' (ukuran asli menurut DPI gambar tanpa margin; tanpa info DPI dianggap 96) | 'a3' | 'a4' | 'a5' |
 *             'letter' | 'legal' | 'f4' | { width, height } dalam titik, dipakai persis seperti yang diberikan
 * orientation 'portrait' | 'landscape' | 'auto' (kertas mengikuti bentuk tiap gambar)
 * fitMode     'fit' (utuh di dalam margin) | 'fill' (memenuhi area, tepinya terpotong) | 'actual' (ukuran asli)
 * Gambar yang tidak terbaca dilewati dan dilaporkan di `skipped` serta `warnings`.
 */
async function imagesToPdf(
  { imagePaths = [], pageSize = 'a4', orientation = 'portrait', marginPt = 24, fitMode = 'fit', imagesPerPage = 1, outputPath = null } = {},
  onProgress
) {
  const paths = (Array.isArray(imagePaths) ? imagePaths : [imagePaths]).filter(Boolean).map(String);
  if (!paths.length) return { ok: false, error: 'Tambahkan minimal 1 file gambar (PNG / JPG).' };
  let writer = null;
  try {
    const perPage = clamp(Math.trunc(finiteOr(imagesPerPage, 1)), 1, 64);
    const warnings = [];
    let sheet = pageSize;
    if (pageSize === 'auto' && perPage > 1) {
      sheet = 'a4';
      warnings.push('Ukuran halaman otomatis hanya untuk satu gambar per halaman, jadi dipakai kertas A4.');
    }
    if (!['fit', 'fill', 'actual'].includes(fitMode)) throw new UserError('Cara penempatan gambar tidak dikenal. Pilih fit, fill, atau actual.');
    const paper = readPaper(sheet, orientation);
    const margin = Math.max(0, finiteOr(marginPt, 24));
    const mupdf = await core.getMuPDF();
    const finalPath = core.resolveSavePath(outputPath, core.siblingPath(paths[0], '', '.pdf'));
    writer = createPdfWriter(finalPath);
    const pagesNum = writer.reserve();
    const kids = [];
    const profiles = new Map();
    const loaded = new Map(); // isi file yang sama hanya ditanam sekali
    const skipped = [];
    const notes = { reencoded: new Set(), reduced: new Set(), animation: new Set(), shrunk: new Set() };
    let imageCount = 0;
    let cells = [];

    const spaceOf = ({ space, icc, palette }) => {
      let base = space;
      if (icc) {
        const key = crypto.createHash('sha1').update(icc).digest('hex');
        if (!profiles.has(key)) {
          const n = iccComponents(icc);
          profiles.set(key, writer.stream({ N: n, Alternate: DEVICE_SPACES[n], Filter: '/FlateDecode' }, zlib.deflateSync(icc, { level: 9 })));
        }
        base = ['/ICCBased', `${profiles.get(key)} 0 R`];
      }
      return palette ? ['/Indexed', base, palette.count - 1, `<${palette.table.toString('hex')}>`] : base;
    };
    const imageDict = ({ width, height }, part, extra) => ({
      Type: '/XObject',
      Subtype: '/Image',
      Width: width,
      Height: height,
      BitsPerComponent: part.bpc,
      Filter: `/${part.filter}`,
      DecodeParms: part.parms,
      Decode: part.decode,
      ...extra,
    });
    const embed = (frame) => {
      const { main, mask } = frame;
      const maskNum = mask ? writer.stream(imageDict(frame, mask, { ColorSpace: '/DeviceGray' }), mask.raw) : 0;
      const extra = { ColorSpace: spaceOf(main) };
      if (maskNum) extra.SMask = `${maskNum} 0 R`;
      else if (main.colorKey) extra.Mask = main.colorKey;
      return { num: writer.stream(imageDict(frame, main, extra), main.raw), width: frame.width, height: frame.height, orientation: frame.orientation, transparent: Boolean(maskNum), ...physicalSize(frame) };
    };
    const physicalSize = ({ width, height, dpiX, dpiY, orientation: turn }) => {
      const sane = (v) => (v >= 20 && v <= 5000 ? v : 0);
      const x = sane(dpiX) || sane(dpiY) || DEFAULT_IMAGE_DPI;
      const y = sane(dpiY) || x;
      const size = [(width * 72) / x, (height * 72) / y];
      return { points: turn >= 5 ? size.reverse() : size };
    };
    const addPage = (pageWidth, pageHeight, placed) => {
      const ops = placed.map(({ image, box, clip }, i) => {
        const cut = clip ? `${clip.map((v) => +v.toFixed(3)).join(' ')} re W n ` : '';
        return `q ${cut}${orientedMatrix(image.orientation, ...box).map((v) => +v.toFixed(4)).join(' ')} cm /Im${i} Do Q`;
      });
      const contents = writer.stream({}, Buffer.from(ops.join('\n'), 'latin1'));
      kids.push(
        writer.object({
          Type: '/Page',
          Parent: `${pagesNum} 0 R`,
          MediaBox: [0, 0, pageWidth, pageHeight],
          Resources: { XObject: Object.fromEntries(placed.map(({ image }, i) => [`Im${i}`, `${image.num} 0 R`])) },
          Contents: `${contents} 0 R`,
          Group: placed.some((p) => p.image.transparent) ? { S: '/Transparency', CS: '/DeviceRGB' } : null,
        })
      );
    };
    const flushSheet = () => {
      if (!cells.length) return;
      let [pw, ph] = paper;
      const [iw, ih] = cells[0].points;
      if (orientation === 'auto' && iw > ih !== pw > ph && perPage === 1) [pw, ph] = [ph, pw];
      const availW = Math.max(10, pw - margin * 2);
      const availH = Math.max(10, ph - margin * 2);
      const [cols, rows] = perPage === 1 ? [1, 1] : gridFor(perPage, availW, availH);
      const gap = perPage === 1 ? 0 : Math.min(12, margin / 2);
      const cw = (availW - gap * (cols - 1)) / cols;
      const ch = (availH - gap * (rows - 1)) / rows;
      const placed = cells.map((image, i) => {
        const [w0, h0] = image.points;
        const fit = Math.min(cw / w0, ch / h0);
        const scale = fitMode === 'fill' ? Math.max(cw / w0, ch / h0) : fitMode === 'actual' ? Math.min(1, fit) : fit;
        const [w, h] = [w0 * scale, h0 * scale];
        const cellX = (pw - availW) / 2 + (i % cols) * (cw + gap);
        const cellY = (ph + availH) / 2 - ch - Math.floor(i / cols) * (ch + gap);
        return { image, box: [cellX + (cw - w) / 2, cellY + (ch - h) / 2, w, h], clip: fitMode === 'fill' ? [cellX, cellY, cw, ch] : null };
      });
      addPage(pw, ph, placed);
      cells = [];
    };
    const place = (image, fileName) => {
      imageCount++;
      if (paper) {
        cells.push(image);
        if (cells.length === perPage) flushSheet();
        return;
      }
      const [w, h] = image.points;
      const scale = Math.min(1, MAX_PAGE_POINTS / Math.max(w, h));
      if (scale < 1) notes.shrunk.add(fileName);
      const [pw, ph] = [Math.max(3, w * scale), Math.max(3, h * scale)];
      addPage(pw, ph, [{ image, box: [0, 0, pw, ph] }]);
    };

    for (const [k, filePath] of paths.entries()) {
      const fileName = path.basename(filePath);
      onProgress?.({ current: k, total: paths.length, stage: 'images', message: `Menambahkan ${fileName}` });
      const reject = (err, suffix = '') => {
        if (err?.code === 'ENOSPC' || err?.syscall) throw err; // gagal menulis hasil, bukan kesalahan gambarnya
        const fallback = isOutOfMemory(err) ? 'Gambar terlalu besar untuk dibuka.' : 'File bukan gambar yang didukung atau isinya rusak.';
        skipped.push({ filePath, fileName: fileName + suffix, error: err instanceof UserError ? err.message : fallback });
      };
      try {
        const reuse = loaded.get(path.resolve(filePath));
        if (reuse) reuse.forEach((image) => place(image, fileName));
        else {
          const images = [];
          for await (const frame of readRasterFile(mupdf, filePath)) {
            if (frame.error) {
              reject(frame.error, ` (halaman ${frame.pageNumber})`);
              continue;
            }
            if (frame.note) notes[frame.note].add(fileName);
            const image = embed(frame);
            images.push(image);
            place(image, fileName);
            await yieldToEventLoop();
          }
          if (!images.length && !skipped.some((s) => s.filePath === filePath)) throw new UserError('Tidak ada gambar di dalam file ini.');
          loaded.set(path.resolve(filePath), images);
        }
      } catch (err) {
        reject(err);
      }
      await yieldToEventLoop();
    }
    if (paper) flushSheet();
    if (!kids.length) {
      const reasons = skipped.slice(0, 3).map((s) => `${s.fileName}: ${s.error}`).join(' ');
      return { ok: false, error: `Tidak ada gambar valid yang berhasil dikonversi. ${reasons}`.trim(), skipped };
    }

    writer.object({ Type: '/Pages', Count: kids.length, Kids: kids.map((n) => `${n} 0 R`) }, pagesNum);
    const root = writer.object({ Type: '/Catalog', Pages: `${pagesNum} 0 R` });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const info = writer.object({ Producer: '(PDF Studio Pro)', CreationDate: `(D:${stamp}Z)` });
    const outputSize = writer.finish(root, info);

    if (skipped.length) {
      const list = skipped.slice(0, 5).map((s) => `${s.fileName} (${s.error.replace(/\.$/, '')})`).join('; ');
      warnings.push(`${skipped.length} gambar dilewati: ${list}${skipped.length > 5 ? '; dan lainnya' : ''}.`);
    }
    const names = (set) => [...set].slice(0, 5).join(', ') + (set.size > 5 ? ', dan lainnya' : '');
    if (notes.animation.size) warnings.push(`GIF animasi hanya bisa diambil bingkai pertamanya: ${names(notes.animation)}.`);
    if (notes.reencoded.size) warnings.push(`TIFF berkompresi JPEG dikompres ulang pada mutu 92: ${names(notes.reencoded)}.`);
    if (notes.reduced.size) warnings.push(`TIFF 16 bit disimpan sebagai 8 bit per warna: ${names(notes.reduced)}.`);
    if (notes.shrunk.size) warnings.push(`Ukuran asli melebihi batas halaman PDF (5 meter), jadi diperkecil: ${names(notes.shrunk)}.`);
    onProgress?.({ current: paths.length, total: paths.length, stage: 'done', message: 'Selesai' });
    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize,
      pageCount: kids.length,
      imageCount,
      skipped,
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (err) {
    return friendlyFailure(err, 'Gagal membuat PDF dari gambar.', 'Kurangi jumlah atau ukuran gambarnya.');
  } finally {
    writer?.cleanup();
  }
}

// ============================================================================
// 14. URUTAN BACA TEKS
// ============================================================================
// Urutan teks di dalam file PDF bebas: Word menulis footer lebih dulu, tiap sel tabel berdiri sendiri,
// dan dua kolom bisa berselang-seling. Karena itu urutannya disusun ulang dari posisi huruf:
//   1. tabel bergaris dibaca sel per sel menurut garisnya;
//   2. kolom teks (brosur, jurnal, dokumen dwibahasa) dibaca kolom per kolom;
//   3. sisanya dibaca baris per baris, dan jarak lebar di dalam baris menjadi TAB.
//
// "Potongan" = teks sebaris tanpa jarak lebar: { text, x0, x1, y: garis dasar, size, gap: jarak antarkata tersempit }.
// Tabel yang sudah tersusun ikut beredar sebagai satu potongan dengan `block` (baris jadi) dan `bottom`.
const LIST_MARKER = /^(?:[•◦▪▫■□●○‣⁃∙·➢➤►▶◆◇❖✓✔\-–—*]|o|\(?(?:\d{1,3}|[a-z]|[ivxlcdm]{1,6})[.)]|\d{1,2}(?:\.\d{1,2}){1,3}\.?)$/i;
const RTL_LETTERS = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/g;
const RTL_LETTER = /^[\u05d0-\u05ea\u0620-\u064a\u0671-\u06d3]$/;
const NUMERIC_LINE = /^(?:Rp\.?\s*)?[\d\s.,:%()/+\-–]*\d[\d\s.,:%()/+\-–]*$/i;
// Butir dari font Symbol/Wingdings yang tidak membawa padanan Unicode
const SYMBOL_BULLETS = { '\uf0b7': '•', '\uf0a7': '▪', '\uf0d8': '➢', '\uf0fc': '✓', '\uf0a8': '▫', '\uf076': '❖' };

function quantile(values, q) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

/** Ukuran huruf yang paling banyak dipakai; satuan untuk semua ambang jarak. */
function bodySize(items) {
  const weights = new Map();
  for (const it of items) {
    const size = Math.round(it.size * 2) / 2;
    weights.set(size, (weights.get(size) || 0) + it.text.length);
  }
  return [...weights].sort((a, b) => b[1] - a[1])[0]?.[0] || 10;
}

/**
 * Kumpulkan teks dan garis sebuah halaman, dikelompokkan menurut arah tulisan dan diputar sehingga
 * setiap kelompok mendatar. Tulisan miring dan tulisan tegak CJK dibiarkan menurut urutan aslinya.
 */
function readPageText(stext) {
  const groups = new Map();
  const loose = [];
  const vectors = [];
  let unknown = 0;
  let line = null;
  let item = null;
  const along = (k, x, y) => (k === 0 ? x : k === 1 ? y : k === 2 ? -x : -y);
  const across = (k, x, y) => (k === 0 ? y : k === 1 ? -x : k === 2 ? -y : x);
  const close = () => {
    if (item) (line.group ? line.group.items : loose).push(item);
    item = null;
  };
  stext.walk({
    onVector: (box, flags) => void vectors.push({ box, outline: flags.isStroked && flags.isRectangle }),
    beginLine(_box, wmode, dir) {
      const angle = Math.atan2(dir[1], dir[0]);
      const turns = Math.round(angle / (Math.PI / 2));
      const skew = angle - turns * (Math.PI / 2);
      const quarter = (turns + 4) % 4;
      line = { quarter, skew, group: null, space: false, held: '' };
      if (wmode || Math.abs(skew) > 0.18) return;
      if (!groups.has(quarter)) groups.set(quarter, { quarter, items: [] });
      line.group = groups.get(quarter);
    },
    onChar(c, origin, _font, size, q) {
      if (/\s/.test(c)) {
        line.space = true;
        return;
      }
      if (c < ' ' || c === '\u200b' || c === '\ufeff') return;
      if (c === '\ufffd') unknown++;
      const k = line.quarter;
      const [a, b, d, e] = [along(k, q[0], q[1]), along(k, q[2], q[3]), along(k, q[4], q[5]), along(k, q[6], q[7])];
      const x0 = Math.min(a, b, d, e);
      const x1 = Math.max(a, b, d, e);
      // Satu glif Arab bisa mewakili beberapa huruf (mis. lafaz "Allah"). MuPDF memberi huruf-huruf itu
      // terbalik: yang tanpa lebar lebih dulu, lalu huruf pertamanya.
      if (x1 - x0 < size * 0.01 && item && RTL_LETTER.test(c)) {
        line.held = c + line.held;
        return;
      }
      const held = line.held;
      line.held = '';
      const gap = item ? Math.max(x0 - item.x1, item.x0 - x1) : 0;
      // Jarak lebar memutus potongan, begitu juga jarak sedang yang jauh melebihi jarak antarkata lainnya
      if (line.group && item && gap > 0.6 * Math.max(size, item.size) && (gap > 1.2 * Math.max(size, item.size) || gap > 2 * item.gap)) close();
      if (!item) item = { text: '', x0, x1, y: across(k, origin[0], origin[1]), at: along(k, origin[0], origin[1]), size, skew: line.skew, gap: Infinity };
      else if (line.space) {
        item.text += ' ';
        item.gap = Math.min(item.gap, Math.max(gap, size * 0.1));
      }
      line.space = false;
      // Tanda hubung lunak yang benar-benar tergambar berarti kata itu dipenggal di sini
      item.text += (c === '\u00ad' ? '-' : SYMBOL_BULLETS[c] || c) + held;
      item.x0 = Math.min(item.x0, x0);
      item.x1 = Math.max(item.x1, x1);
      item.size = Math.max(item.size, size);
    },
    endLine() {
      if (item && line.held) item.text += [...line.held].reverse().join('');
      close();
    },
  });

  for (const group of groups.values()) {
    // Hasil pindai yang agak miring diluruskan dulu agar kata-kata sebaris tetap sebaris
    const skew = quantile(group.items.map((it) => it.skew), 0.5);
    const slope = Math.abs(skew) > 0.002 ? Math.tan(skew) : 0;
    for (const it of group.items) {
      const shift = slope * it.y;
      it.y -= slope * it.at;
      it.x0 += shift;
      it.x1 += shift;
    }
    group.shapes = slope
      ? []
      : vectors.map(({ box, outline }) => {
          const [x0, x1] = [along(group.quarter, box[0], box[1]), along(group.quarter, box[2], box[3])].sort((p, q) => p - q);
          const [y0, y1] = [across(group.quarter, box[0], box[1]), across(group.quarter, box[2], box[3])].sort((p, q) => p - q);
          return { x0, x1, y0, y1, outline };
        });
  }
  const size = (g) => g.items.reduce((n, it) => n + it.text.length, 0);
  return { groups: [...groups.values()].filter((g) => g.items.length).sort((a, b) => size(b) - size(a)), loose, unknown };
}

/** Satukan potongan yang garis dasarnya sama. Teks yang dicetak dua kali (tebal palsu, bayangan) cukup sekali. */
function buildRows(items) {
  const rows = [];
  for (const it of [...items].sort((a, b) => a.y - b.y || a.x0 - b.x0)) {
    let home = null;
    let repeated = false;
    for (let i = rows.length - 1; i >= 0 && !home && !repeated; i--) {
      const row = rows[i];
      if (it.y - row.y > it.size + row.size) break;
      if (it.y - row.y > 0.35 * Math.min(it.size, row.size)) continue;
      const clash = row.items.find((o) => Math.min(o.x1, it.x1) - Math.max(o.x0, it.x0) > 0.3 * Math.min(o.x1 - o.x0, it.x1 - it.x0));
      repeated = Boolean(clash && !clash.block && clash.text === it.text && Math.abs(clash.x0 - it.x0) < 0.25 * it.size);
      if (!clash) home = row;
    }
    if (repeated) continue;
    if (home) {
      home.items.push(it);
      home.size = Math.max(home.size, it.size);
    } else rows.push({ y: it.y, size: it.size, items: [it] });
  }
  for (const row of rows) row.items.sort((a, b) => a.x0 - b.x0);
  return rows;
}

// ---------------------------------------------------------------------------
// Tabel bergaris
// ---------------------------------------------------------------------------
/** Garis sejajar yang terputus-putus di tempat yang sama → satu garis. `p` = posisi, `a`–`b` = rentang. */
function mergeRules(rules) {
  const out = [];
  const sorted = rules.sort((u, v) => u.p - v.p);
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j < sorted.length && sorted[j].p - sorted[i].p <= 2) j++;
    let last = null;
    for (const r of sorted.slice(i, j).sort((u, v) => u.a - v.a)) {
      if (last && r.a <= last.b + 3) last.b = Math.max(last.b, r.b);
      else out.push((last = { ...r }));
    }
    i = j;
  }
  return out;
}

/** Garis mendatar (H) dan tegak (V) sebuah halaman; kotak berbingkai dihitung sebagai empat garis. */
function readRules(shapes) {
  const flat = [];
  const tall = [];
  for (const { x0, x1, y0, y1, outline } of shapes) {
    const w = x1 - x0;
    const h = y1 - y0;
    if (h <= 5 && w >= 6 && w > h * 3) flat.push({ p: (y0 + y1) / 2, a: x0, b: x1 });
    else if (w <= 5 && h >= 6 && h > w * 3) tall.push({ p: (x0 + x1) / 2, a: y0, b: y1 });
    else if (outline && w > 5 && h > 5) {
      flat.push({ p: y0, a: x0, b: x1 }, { p: y1, a: x0, b: x1 });
      tall.push({ p: x0, a: y0, b: y1 }, { p: x1, a: y0, b: y1 });
    }
  }
  if (flat.length + tall.length > 20000) return { H: [], V: [] }; // gambar teknik, bukan tabel
  const rules = { H: mergeRules(flat), V: mergeRules(tall) };
  return rules.H.length * rules.V.length > 4e6 ? { H: [], V: [] } : rules;
}

/** Tabel yang terbentuk dari garis mendatar dan tegak yang saling bertemu. */
function findGrids({ H, V }) {
  const parent = Array.from({ length: H.length + V.length }, (_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  H.forEach((h, i) =>
    V.forEach((v, j) => {
      if (v.p >= h.a - 3 && v.p <= h.b + 3 && h.p >= v.a - 3 && h.p <= v.b + 3) parent[find(i)] = find(H.length + j);
    })
  );
  const grids = new Map();
  const gridOf = (i) => {
    const key = find(i);
    if (!grids.has(key)) grids.set(key, { rows: [], cols: [], x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
    return grids.get(key);
  };
  const grow = (g, x0, y0, x1, y1) => Object.assign(g, { x0: Math.min(g.x0, x0), y0: Math.min(g.y0, y0), x1: Math.max(g.x1, x1), y1: Math.max(g.y1, y1) });
  H.forEach((h, i) => grow(gridOf(i), h.a, h.p, h.b, h.p).rows.push(h));
  V.forEach((v, j) => grow(gridOf(H.length + j), v.p, v.a, v.p, v.b).cols.push(v));
  return [...grids.values()].filter((g) => g.rows.length >= 2 && g.cols.some((v) => v.p > g.x0 + 5 && v.p < g.x1 - 5));
}

/**
 * Tabel yang hanya bergaris mendatar. Batas kolomnya dicari dari celah tegak yang tetap kosong di antara
 * garis-garis itu, lalu diperlakukan seperti garis tegak.
 */
function findRuledTables(rules, items) {
  const em = bodySize(items);
  const rows = buildRows(items);
  const lines = rules.filter((r) => r.b - r.a > em * 6).sort((u, v) => u.p - v.p);
  const found = [];
  for (let i = 0; i < lines.length - 1; i++) {
    let { a: x0, b: x1 } = lines[i];
    const members = [lines[i]];
    const between = (from, to) =>
      rows
        .filter((r) => r.y - r.size * 0.3 > from && r.y - r.size * 0.3 < to)
        .map((r) => ({ ...r, items: r.items.filter((it) => it.x1 > x0 - em && it.x0 < x1 + em) }))
        .filter((r) => r.items.length);
    const narrow = (strips, list) => list.reduce((left, row) => cutStrips(left, row, em * 0.8), strips);
    let strips = [[-Infinity, Infinity]];
    let bands = 0;
    let best = null;
    for (let j = i + 1; j < lines.length; j++) {
      const r = lines[j];
      if (Math.min(x1, r.b) - Math.max(x0, r.a) < Math.min(x1 - x0, r.b - r.a) * 0.8) continue;
      [x0, x1] = [Math.min(x0, r.a), Math.max(x1, r.b)];
      const band = between(members[members.length - 1].p, r.p);
      members.push(r);
      strips = narrow(strips, band);
      const inner = innerStrips(strips);
      if (band.length) bands++;
      if (inner.length) best = { rows: [...members], strips, count: inner.length, bands, x0, x1, last: j };
      else if (bands > 1) break;
    }
    if (!best) continue;
    ({ x0, x1 } = best);
    // Judul kolom sering berada di atas garis pertama, dan baris jumlah di bawah garis terakhir
    const attach = (list) => {
      const next = narrow(best.strips, list);
      if (!list.some((r) => r.items.length > 1) || innerStrips(next).length < best.count) return false;
      best.strips = next;
      best.bands++;
      return true;
    };
    const [first, last] = [best.rows[0].p, best.rows[best.rows.length - 1].p];
    const head = between(first - em * 2.2, first);
    const tail = between(last, last + em * 2.2);
    const y0 = attach(head) ? Math.min(...head.map((r) => r.y - r.size * 1.1)) : first;
    const y1 = attach(tail) ? Math.max(...tail.map((r) => r.y + r.size * 0.4)) : last;
    if (best.bands < 2) continue;
    const cols = innerStrips(best.strips).map(([a, b]) => ({ p: (a + b) / 2, a: y0, b: y1 }));
    found.push({ rows: y0 < first ? [{ p: y0, a: x0, b: x1 }, ...best.rows] : best.rows, cols, x0, x1, y0, y1 });
    i = best.last;
  }
  return found;
}

/** Banyaknya pergantian baris di sebuah sel, dan berapa di antaranya yang bukan karena kalimatnya terlipat. */
function countBreaks({ rows, left, items }, grid) {
  const middle = (items[0].y + items[items.length - 1].y) / 2;
  const right = Math.min(grid.x1, ...grid.cols.filter((c) => c.p > left + 5 && c.a <= middle && c.b >= middle).map((c) => c.p));
  const hard = rows.slice(1).filter((row, i) => {
    const next = row.items[0];
    return Math.max(...rows[i].items.map((it) => it.x1)) + firstWordWidth(next) + next.size * 1.5 < right;
  });
  return { all: rows.length - 1, hard: hard.length };
}

/** Beberapa baris data tanpa garis pemisah di satu lajur tabel, lazim di laporan keuangan dan faktur. */
function isUnruled(cells, grid, headed) {
  const tall = cells.filter((c) => c.rows.length > 1);
  if (cells.length < 2 || !tall.length) return false;
  if (tall.some((c) => c.rows.filter((r) => NUMERIC_LINE.test(joinItems(r.items))).length > c.rows.length * 0.6)) return true;
  if (!headed || tall.length < 2) return false;
  const all = cells.flatMap((c) => c.rows.map((r) => ({ c, y: r.y })));
  const level = all.filter((l) => all.some((o) => o.c !== l.c && Math.abs(o.y - l.y) < 2)).length;
  const breaks = tall.map((c) => countBreaks(c, grid));
  const sum = (key) => breaks.reduce((n, b) => n + b[key], 0);
  return level >= all.length * 0.6 && sum('hard') >= sum('all') * 0.5;
}

/** Susun isi sebuah tabel bergaris: satu baris tabel = satu baris teks, sel dipisah TAB. */
function tableBlock(grid, items, depth) {
  const cells = new Map();
  for (const it of items) {
    const x = it.x0 + Math.min(it.size, it.x1 - it.x0) / 2;
    const y = it.y - it.size * 0.3;
    let top = grid.y0;
    let left = grid.x0;
    for (const r of grid.rows) if (r.p <= y && r.p > top && r.a <= x && r.b >= x) top = r.p;
    for (const c of grid.cols) if (c.p <= x && c.p > left && c.a <= y && c.b >= y) left = c.p;
    const key = `${Math.round(top / 3)}|${Math.round(left / 3)}`;
    if (!cells.has(key)) cells.set(key, { top, left, items: [] });
    cells.get(key).items.push(it);
  }
  const edges = [...cells.values()].map((c) => c.left).sort((a, b) => a - b).filter((x, i, all) => !i || x - all[i - 1] > 4);
  const bands = [];
  for (const cell of [...cells.values()].sort((a, b) => a.top - b.top || a.left - b.left)) {
    cell.col = edges.findLastIndex((x) => cell.left >= x - 4);
    cell.rows = buildRows(cell.items);
    const band = bands[bands.length - 1];
    if (band && cell.top - band.top <= 4) band.cells.push(cell);
    else bands.push({ top: cell.top, cells: [cell] });
  }
  const out = [];
  for (const { cells: list } of bands) {
    list.sort((a, b) => a.col - b.col);
    const nested = list.some((c) => c.items.some((it) => it.block));
    const boxes = list.length > 1 && list.every((c) => c.rows.length >= 3) && list.some((c) => countBreaks(c, grid).hard);
    if (!nested && isUnruled(list, grid, bands.length > 1)) {
      const columns = list.slice(1).map((c) => c.left);
      for (const row of buildRows(list.flatMap((c) => c.items))) out.push('\t'.repeat(list[0].col) + joinItems(row.items, columns));
    } else if (nested || boxes || list.some((c) => c.rows.length > 12)) {
      // Kotak formulir, sel berisi paragraf, atau tabel di dalam sel: isinya diurai sendiri-sendiri
      for (const c of list) out.push(...arrangeText(c.items, depth + 1), '');
    } else {
      let text = '';
      let col = 0;
      for (const c of list) {
        text += '\t'.repeat(c.col - col) + c.rows.map((r) => joinItems(r.items)).join(' ');
        col = c.col;
      }
      out.push(text);
    }
  }
  return {
    text: '',
    block: out,
    x0: grid.x0,
    x1: grid.x1,
    y: Math.min(...items.map((it) => it.y)),
    bottom: Math.max(...items.map((it) => it.bottom ?? it.y)),
    size: bodySize(items),
    gap: Infinity,
  };
}

// ---------------------------------------------------------------------------
// Kolom
// ---------------------------------------------------------------------------
/** Sisa celah tegak setelah dipotong isi sebuah baris. Celah paling kiri dan kanan berujung tak hingga. */
function cutStrips(strips, row, minWidth) {
  let out = strips;
  for (const { x0, x1 } of row.items) {
    out = out.flatMap(([a, b]) => (x1 <= a || x0 >= b ? [[a, b]] : [[a, x0], [x1, b]].filter(([p, q]) => q - p >= minWidth)));
  }
  return out;
}
const innerStrips = (strips) => strips.filter(([a, b]) => a > -Infinity && b < Infinity);
const columnIndex = (edges, item) => edges.reduce((n, x) => n + (x < item.x0 + item.size * 0.2 ? 1 : 0), 0);

const firstWordWidth = ({ text, x0, x1 }) => ((x1 - x0) / text.length) * (text.split(' ')[0].length + 1);

/** Isi tiap kolom: baris-barisnya, kepadatan, jarak baris, dan apakah isinya kalimat yang bersambung. */
function describeColumns(rows, edges, em) {
  const cols = Array.from({ length: edges.length + 1 }, () => ({ lines: [], blocks: 0 }));
  for (const row of rows) {
    const parts = new Map();
    for (const it of row.items) {
      const c = cols[columnIndex(edges, it)];
      if (it.block) c.blocks++;
      else if (parts.has(c)) Object.assign(parts.get(c), { x1: it.x1, text: `${parts.get(c).text} ${it.text}` });
      else parts.set(c, { y: row.y, x0: it.x0, x1: it.x1, text: it.text });
    }
    for (const [c, part] of parts) c.lines.push(part);
  }
  for (const c of cols) {
    const n = c.lines.length;
    const width = Math.max(...c.lines.map((l) => l.x1)) - Math.min(...c.lines.map((l) => l.x0));
    const share = (test) => c.lines.filter(test).length / Math.max(1, n);
    c.markers = n > 0 && !c.blocks && c.lines.every((l) => LIST_MARKER.test(l.text));
    c.pitch = quantile(c.lines.slice(1).map((l, i) => l.y - c.lines[i].y), 0.25) || em * 1.2;
    c.texty = n >= 3 && quantile(c.lines.map((l) => l.text.length), 0.5) >= 18 && quantile(c.lines.map((l) => (l.x1 - l.x0) / width), 0.5) >= 0.6;
    c.numeric = share((l) => NUMERIC_LINE.test(l.text)) >= 0.6;
    c.sparse = n >= 3 && quantile(c.lines.slice(1).map((l, i) => l.y - c.lines[i].y), 0.5) > em * 2.2;
    // Kalimat yang terlipat: kata berikutnya memang tidak muat lagi dan diawali huruf kecil, atau tepi kanannya rata
    const right = Math.max(...c.lines.map((l) => l.x1));
    const wrapped = c.lines.filter((l, i) => i && /^\p{Ll}/u.test(l.text) && c.lines[i - 1].x1 + firstWordWidth(l) > right).length;
    c.flowing = c.texty && (wrapped >= n * 0.4 || share((l) => l.x1 - l.x0 >= width * 0.97) >= 0.5);
  }
  return cols;
}

/** Bagian baris yang garis dasarnya sama dengan baris di kolom lain; tinggi pada tabel, rendah pada kolom teks. */
function alignedShare(cols, em) {
  const all = cols.flatMap((c, i) => c.lines.map((l) => ({ y: l.y, i })));
  return all.filter((l) => all.some((o) => o.i !== l.i && Math.abs(o.y - l.y) <= em * 0.2)).length / Math.max(1, all.length);
}

/**
 * Daftar istilah: label pendek di kiri, penjelasan beberapa baris di kanan, dan tiap label sejajar dengan
 * awal paragrafnya. Mengembalikan batas atas tiap pasangan, atau null bila bukan daftar seperti itu.
 */
function findLabelRows([left, right], em) {
  if (left.blocks || left.flowing || left.lines.length < 2 || !right.texty) return null;
  const starts = right.lines.filter((l, i) => !i || l.y - right.lines[i - 1].y > right.pitch * 1.15).map((l) => l.y);
  const groups = left.lines.filter((l, i) => !i || l.y - left.lines[i - 1].y > right.pitch * 1.3).map((l) => l.y);
  const matched = groups.filter((y) => starts.some((s) => Math.abs(s - y) <= em * 0.3));
  return groups.length >= 2 && matched.length >= groups.length * 0.8 ? matched.map((y) => y - em * 0.9) : null;
}

/** Apakah celah-celah ini memisahkan kolom teks yang berdiri sendiri (bukan kolom tabel)? */
function judgeColumns(rows, strips, em) {
  let edges = strips.map(([a, b]) => (a + b) / 2);
  const first = describeColumns(rows, edges, em);
  edges = edges.filter((_, k) => !first[k].markers); // nomor atau butir daftar menyatu dengan teks di kanannya
  if (!edges.length) return null;

  // Pecah di jarak tegak yang lebar, lalu buang bagian yang jelas-jelas tabel atau baris terpisah di ujungnya
  const whole = describeColumns(rows, edges, em).filter((c) => c.lines.length >= 3);
  if (whole.length < 2) return null;
  const pitch = Math.min(...whole.map((c) => c.pitch));
  const chunks = [];
  rows.forEach((row, i) => {
    const gap = i ? row.y - rows[i - 1].y : 0;
    if (!i || gap > pitch * 1.7) chunks.push({ from: i, to: i + 1, gap });
    else chunks[chunks.length - 1].to = i + 1;
  });
  for (const chunk of chunks) {
    const cols = describeColumns(rows.slice(chunk.from, chunk.to), edges, em).filter((c) => c.lines.length || c.blocks);
    chunk.single = cols.length < 2;
    chunk.table = cols.length > 1 && chunk.to - chunk.from > 1 && alignedShare(cols, em) >= 0.7 && !cols.some((c) => c.flowing);
  }
  let best = null;
  for (let i = 0; i < chunks.length; i++) {
    let j = i;
    while (j < chunks.length && !chunks[j].table) j++;
    if (j > i && (!best || chunks[j - 1].to - chunks[i].from > best.size)) best = { lo: i, hi: j - 1, size: chunks[j - 1].to - chunks[i].from };
    i = j;
  }
  if (!best) return null;
  let { lo, hi } = best;
  // Jarak yang tidak wajar = jauh di atas jarak antarparagraf lain di kolom yang sama
  const unusual = (k) => chunks[k].gap > Math.max(pitch * 2.5, 1.5 * Math.max(0, ...chunks.slice(lo + 1, hi + 1).filter((c) => c !== chunks[k]).map((c) => c.gap)));
  const apart = (c) => c.single || c.to - c.from <= 2; // kepala dan kaki halaman, atau baris lepas
  while (hi > lo && apart(chunks[hi]) && unusual(hi)) hi--;
  while (lo < hi && apart(chunks[lo]) && unusual(lo + 1)) lo++;
  const [from, to] = [chunks[lo].from, chunks[hi].to];

  const cols = describeColumns(rows.slice(from, to), edges, em);
  const labels = cols.length === 2 ? findLabelRows(cols, em) : null;
  if (labels) return { from, to, edges, labels, score: to - from };
  const solid = cols.filter((c) => c.lines.length >= 3);
  if (solid.length < 2 || solid.some((c) => c.sparse)) return null;
  const flowing = solid.filter((c) => c.flowing);
  const prose = solid.every((c) => c.texty) && flowing.length * 2 >= solid.length;
  const besideProse = flowing.some((f) => f.lines.length >= 4 && solid.every((c) => !c.numeric && c.pitch <= f.pitch * 1.3));
  const unrelated = alignedShare(solid, em) < 0.35 && solid.every((c) => c.pitch <= em * 1.9);
  return prose || besideProse || unrelated ? { from, to, edges, score: (to - from) * (solid.length - 1) } : null;
}

/** Kolom teks terbesar di daerah ini, atau null. */
function findTextColumns(rows, em) {
  let best = null;
  for (let i = 0; i < rows.length; i++) {
    let strips = [[-Infinity, Infinity]];
    for (let j = i; j <= rows.length; j++) {
      const next = j < rows.length ? cutStrips(strips, rows[j], em) : [];
      const inner = innerStrips(strips);
      const lost = inner.some(([a, b]) => !next.some(([p, q]) => p < b && q > a));
      if (lost && j - i >= 3 && (!best || (j - i) * inner.length > best.score)) {
        const found = judgeColumns(rows.slice(i, j), inner, em);
        if (found && (!best || found.score > best.score)) best = { ...found, from: found.from + i, to: found.to + i };
      }
      if (inner.length && !innerStrips(next).length) break;
      strips = next;
    }
  }
  return best;
}

/**
 * Baris berurutan yang kolomnya lurus (tabel tanpa garis), supaya sel kosong tetap mendapat TAB dan
 * hasil salinannya jatuh di kolom yang benar saat ditempel ke Excel. Hasil: batas kolom untuk tiap baris.
 */
function alignCells(rows, em) {
  const n = rows.length;
  const usable = rows.map((r) => !r.items.some((it) => it.block));
  const multi = rows.map((r, i) => usable[i] && r.items.length > 1);
  const best = new Float64Array(n + 1);
  const pick = Array(n).fill(null);
  for (let i = n - 1; i >= 0; i--) {
    best[i] = best[i + 1];
    if (!multi[i]) continue;
    let strips = [[-Infinity, Infinity]];
    let inner = [];
    let count = 0;
    let filled = 0;
    for (let j = i; j < Math.min(n, i + 300) && usable[j]; j++) {
      strips = cutStrips(strips, rows[j], em * 0.25);
      const before = inner;
      inner = innerStrips(strips);
      if (!inner.length) break;
      const edges = inner.map(([a, b]) => (a + b) / 2);
      const spread = (r) => new Set(r.items.map((it) => columnIndex(edges, it))).size - 1;
      const same = inner.length === before.length && inner.every(([a, b], k) => a < before[k][1] && b > before[k][0]);
      filled = same ? filled + spread(rows[j]) : rows.slice(i, j + 1).reduce((sum, r) => sum + spread(r), 0);
      if (!multi[j] || ++count < 2) continue;
      const gain = filled - 0.5 + best[j + 1];
      if (gain >= best[i]) {
        best[i] = gain;
        pick[i] = { to: j + 1, strips: inner };
      }
    }
  }
  const tables = Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const band = pick[i];
    if (!band) continue;
    const part = rows.slice(i, band.to);
    let edges = band.strips.map(([a, b]) => (a + b) / 2);
    // Teks rata kanan-kiri yang renggang bisa kebetulan bercelah di tempat sama; kolom tabel tepinya lurus
    const steady = (k) => {
      const items = part.flatMap((r) => r.items.filter((it) => columnIndex(edges, it) === k));
      const near = (pos) => {
        const mid = quantile(items.map(pos), 0.5);
        return items.filter((it) => Math.abs(pos(it) - mid) <= em * 0.35).length / Math.max(1, items.length);
      };
      return Math.max(near((it) => it.x0), near((it) => it.x1), near((it) => (it.x0 + it.x1) / 2)) >= 0.6;
    };
    const complete = edges.length > 1 && part.every((r) => r.items.length === edges.length + 1);
    const keep = edges.map((_, k) => complete || band.strips[k][1] - band.strips[k][0] >= em * 1.5 || steady(k + 1));
    edges = edges.filter((_, k) => keep[k]);
    const onlyMarkers = edges.length === 1 && part.every((r) => r.items.every((it) => columnIndex(edges, it) > 0 || LIST_MARKER.test(it.text)));
    if (edges.length && !onlyMarkers) tables.fill({ edges }, i, band.to);
    i = band.to - 1;
  }
  return tables;
}

/** Satu baris potongan → teks. `edges` = batas kolom tabel bila ada. */
function joinItems(items, edges = []) {
  const letters = items.map((it) => it.text).join('');
  const rtl = (letters.match(RTL_LETTERS) || []).length > letters.length / 2;
  const list = rtl ? [...items].reverse() : items;
  const gaps = list.slice(1).map((it, i) => (rtl ? list[i].x0 - it.x1 : it.x0 - list[i].x1));
  const tightest = Math.min(Infinity, ...items.map((it) => it.gap), ...gaps.filter((g) => g > 0));
  const figures = items.length > 1 && items.every((it) => NUMERIC_LINE.test(it.text));
  let text = '';
  let col = 0;
  list.forEach((it, i) => {
    const c = rtl ? 0 : columnIndex(edges, it);
    if (c > col) text += '\t'.repeat(c - col);
    else if (i) {
      const gap = gaps[i - 1];
      const size = Math.max(it.size, list[i - 1].size);
      const marker = i === 1 && LIST_MARKER.test(list[0].text);
      // Baris rata kanan-kiri yang renggang jarak antarkatanya sama semua, jadi tidak dianggap kolom
      const wide = gap > size * 2.5 || (gap > size * 1.5 && gap > tightest * 2.5) || (gap > size * 0.8 && figures);
      if (wide && !marker) text += '\t';
      else if (gap > size * 0.15) text += ' ';
    }
    col = Math.max(col, c);
    text += it.text;
  });
  return text.trimEnd();
}

/** Baca baris per baris. Jarak tegak yang lebih lebar dari biasanya menjadi baris kosong. */
function formatRows(rows) {
  const em = bodySize(rows.flatMap((r) => r.items));
  const tables = alignCells(rows, em);
  const distances = rows.slice(1).map((r, i) => r.y - rows[i].y).filter((d) => d > em * 0.5);
  const common = quantile(distances, 0.25);
  const pitch = distances.length >= 4 ? common : Math.min(common || Infinity, em * 1.5);
  const out = [];
  let waiting = []; // tabel di kanan teks ditulis setelah teks di sampingnya selesai
  let previous = null;
  const release = (y) => {
    for (const b of waiting.filter((w) => w.bottom < y)) out.push('', ...b.block, '');
    waiting = waiting.filter((w) => w.bottom >= y);
  };
  rows.forEach((row, i) => {
    release(row.y - row.size * 0.5);
    const text = row.items.filter((it) => !it.block);
    if (text.length) {
      const gap = previous ? row.y - previous.y : 0;
      const sameTable = previous && tables[i] && tables[i] === tables[previous.index];
      if (gap > pitch * (sameTable ? 2.2 : 1.3) && gap - pitch > em * 0.25) out.push('');
      out.push(joinItems(text, tables[i]?.edges));
      previous = { y: row.y, index: i };
    }
    for (const it of row.items) {
      if (!it.block) continue;
      if (text.some((t) => t.x0 < it.x0)) waiting.push(it);
      else out.push('', ...it.block, '');
    }
  });
  release(Infinity);
  return out;
}

/** Susun potongan teks menurut urutan baca. Hasil berupa baris; string kosong = baris kosong. */
function arrangeText(items, depth = 0) {
  const rows = buildRows(items);
  if (!rows.length) return [];
  const columns = depth < 10 && rows.length >= 3 ? findTextColumns(rows, bodySize(items)) : null;
  if (!columns) return formatRows(rows);
  const { from, to, edges, labels } = columns;
  const inside = rows.slice(from, to).flatMap((r) => r.items);
  if (labels) {
    const everywhere = { a: -Infinity, b: Infinity };
    const grid = {
      rows: labels.map((p) => ({ p, ...everywhere })),
      cols: [{ p: edges[0], ...everywhere }],
      x0: Math.min(...inside.map((it) => it.x0)),
      x1: Math.max(...inside.map((it) => it.x1)),
      y0: rows[from].y - rows[from].size,
    };
    return [...arrangeText(rows.slice(0, from).flatMap((r) => r.items), depth + 1), '', ...tableBlock(grid, inside, depth).block, '', ...arrangeText(rows.slice(to).flatMap((r) => r.items), depth + 1)];
  }
  const parts = [
    rows.slice(0, from).flatMap((r) => r.items),
    ...Array.from({ length: edges.length + 1 }, (_, k) => inside.filter((it) => columnIndex(edges, it) === k)),
    rows.slice(to).flatMap((r) => r.items),
  ];
  const out = [];
  for (const part of parts) {
    const lines = arrangeText(part, depth + 1);
    while (out.length && !out[out.length - 1]) out.pop();
    // Kalimat yang berlanjut di kolom berikutnya tidak diputus baris kosong
    if (out.length && !/^\p{Ll}/u.test(lines.find(Boolean) || '')) out.push('');
    out.push(...lines);
  }
  return out;
}

/** Tiruan tata letak dengan spasi, untuk huruf berlebar tetap. */
function layoutText(items) {
  const rows = buildRows(items);
  const left = Math.min(...items.map((it) => it.x0));
  const average = items.reduce((s, it) => s + it.x1 - it.x0, 0) / items.reduce((s, it) => s + it.text.length, 0);
  // Petak dipersempit seperlunya agar teks yang bersebelahan tidak mendorong kolom di kanannya
  const ratios = rows.flatMap((r) => r.items.slice(1).map((it, i) => (it.x0 - r.items[i].x0) / (r.items[i].text.length + 1)));
  const cell = clamp(ratios.length ? quantile(ratios, 0.1) : average, average * 0.55, average) || 1;
  // Jarak baris diukur ke teks tepat di bawahnya, karena baris dua kolom bisa berselang-seling
  const below = rows.map((r, i) => rows.slice(i + 1, i + 12).find((o) => o.items.some((p) => r.items.some((it) => it.x0 < p.x1 && it.x1 > p.x0)))?.y - r.y);
  const pitch = quantile(below.filter((d) => d > 0), 0.25) || 1;
  const out = [];
  rows.forEach((row, i) => {
    if (i) out.push(...Array(clamp(Math.round((row.y - rows[i - 1].y) / pitch) - 1, 0, 3)).fill(''));
    let text = '';
    row.items.forEach((it, k) => {
      const touching = k > 0 && it.x0 - row.items[k - 1].x1 <= it.size * 0.15;
      text = text.padEnd(Math.max(Math.round((it.x0 - left) / cell), text.length + (k && !touching ? 1 : 0))) + it.text;
    });
    out.push(text);
  });
  return out;
}

/** Teks satu halaman. */
function composePage({ groups, loose }, layout) {
  const parts = groups.map(({ items, shapes }) => {
    if (layout) return layoutText(items);
    let rest = items;
    const rules = readRules(shapes);
    const grids = findGrids(rules);
    const free = rules.H.filter((h) => !grids.some((g) => h.p >= g.y0 - 3 && h.p <= g.y1 + 3 && h.a < g.x1 && h.b > g.x0));
    const area = (g) => (g.x1 - g.x0) * (g.y1 - g.y0);
    // Dari yang terkecil, supaya tabel di dalam sel tersusun sebelum tabel yang memuatnya
    for (const grid of [...grids, ...findRuledTables(free, items)].sort((a, b) => area(a) - area(b))) {
      const within = (it) => {
        const x = (it.x0 + it.x1) / 2;
        const y = it.y - it.size * 0.3;
        return x > grid.x0 - 2 && x < grid.x1 + 2 && y > grid.y0 - 2 && y < grid.y1 + 2;
      };
      const inside = rest.filter(within);
      if (inside.length) rest = [...rest.filter((it) => !within(it)), tableBlock(grid, inside, 0)];
    }
    return arrangeText(rest);
  });
  if (loose.length) parts.push(loose.map((it) => it.text));
  return parts
    .map((lines) => lines.map((l) => l.trimEnd()).join('\n'))
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\s+$/g, '');
}

// ============================================================================
// 15. EKSTRAK TEKS
// ============================================================================
/** Halaman tanpa teks yang memuat gambar hampir pasti hasil pindai; halaman kosong tidak perlu diperingatkan. */
function hasPicture(mupdf, list) {
  let found = false;
  const note = (image) => {
    found = true;
    destroyQuietly(image);
  };
  const device = new mupdf.Device({ fillImage: note, fillImageMask: note });
  try {
    list.run(device, mupdf.Matrix.identity);
    device.close();
  } finally {
    destroyQuietly(device);
  }
  return found;
}

/**
 * Ekstrak teks menurut urutan baca.
 *
 * layout              true = tiru tata letak halaman dengan spasi (untuk huruf berlebar tetap)
 * includePageHeaders  beri judul "=== Halaman N ===" di tiap halaman
 * includeAnnotations  ikut sertakan isi formulir dan catatan yang terlihat di halaman
 * bom                 tulis penanda UTF-8 di awal file, untuk aplikasi lama yang salah menebak pengodean
 * maxChars            batasi teks yang dikembalikan (0 = tanpa batas); file yang disimpan selalu lengkap
 * saveTxtPath         ditulis tepat di lokasi ini; file lama ditimpa karena pengguna sudah memilihnya sendiri
 */
async function extractText(
  { filePath, password = '', pageRange = '', includePageHeaders = true, layout = false, includeAnnotations = true, bom = false, maxChars = 0, saveTxtPath = null } = {},
  onProgress
) {
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    if (saveTxtPath && path.resolve(String(saveTxtPath)).toLowerCase() === path.resolve(String(filePath)).toLowerCase()) {
      throw new UserError('File teks tidak boleh menimpa PDF sumbernya. Pilih nama file lain.');
    }
    pdfDoc = openSource(mupdf, filePath, password, { fromDisk: true });
    const totalPages = pdfDoc.countPages();
    const indexes = core.parsePageRange(pageRange, totalPages);
    const pages = [];
    const scanned = [];
    const unreadable = [];
    const failed = [];
    for (const [k, i] of indexes.entries()) {
      onProgress?.({ current: k, total: indexes.length, stage: 'text', message: `Membaca teks halaman ${i + 1}` });
      let page = null;
      let list = null;
      let stext = null;
      let text = '';
      try {
        page = pdfDoc.loadPage(i);
        list = core.pageDisplayList(mupdf, page, { annotations: Boolean(includeAnnotations), fields: Boolean(includeAnnotations) });
        stext = list.toStructuredText('preserve-whitespace,vectors');
        const content = readPageText(stext);
        text = composePage(content, Boolean(layout));
        if (content.unknown) unreadable.push(i);
        if (!text && hasPicture(mupdf, list)) scanned.push(i);
      } catch (err) {
        if (isOutOfMemory(err)) throw err;
        failed.push(i);
      } finally {
        destroyQuietly(stext, list, page);
      }
      pages.push({ pageNumber: i + 1, text });
      await yieldToEventLoop();
    }
    core.confirmRead(pdfDoc);
    if (failed.length === indexes.length) throw new UserError('Teks tidak bisa dibaca karena isi halaman rusak.');

    const fullText = pages.map((p) => (includePageHeaders ? `=== Halaman ${p.pageNumber} ===\n${p.text}` : p.text)).join('\n\n');
    const charCount = pages.reduce((n, p) => n + p.text.length, 0);
    const wordCount = pages.reduce((n, p) => n + (p.text.match(/\S+/g) || []).length, 0);
    const warnings = [];
    if (failed.length) warnings.push(`Isi halaman ${describePages(failed)} rusak dan tidak terbaca.`);
    if (scanned.length) warnings.push(`Halaman ${describePages(scanned)} berupa gambar tanpa teks. Jalankan OCR dulu agar teksnya bisa diambil.`);
    if (unreadable.length) {
      warnings.push(`Sebagian huruf di halaman ${describePages(unreadable)} tidak bisa dikenali karena fontnya tidak menyertakan daftar karakter, dan ditulis sebagai "\ufffd".`);
    }

    let saved = {};
    if (saveTxtPath) {
      const bytes = Buffer.from((bom ? '\ufeff' : '') + fullText, 'utf8');
      core.writeFileAtomically(saveTxtPath, bytes);
      saved = { outputFileName: path.basename(saveTxtPath), outputSize: bytes.length };
    }

    const limit = Math.max(0, Math.trunc(finiteOr(maxChars, 0)));
    const truncated = limit > 0 && fullText.length > limit;
    let shown = pages;
    if (truncated) {
      let left = limit;
      shown = [];
      for (const p of pages) {
        if (left <= 0) break;
        shown.push({ ...p, text: p.text.slice(0, left) });
        left -= p.text.length;
      }
      warnings.push(
        `Yang ditampilkan hanya ${limit.toLocaleString('id-ID')} karakter pertama dari ${fullText.length.toLocaleString('id-ID')}. ` +
          (saveTxtPath ? 'File yang disimpan berisi seluruh teks.' : 'Simpan sebagai .txt untuk mendapatkan seluruh teks.')
      );
    }
    onProgress?.({ current: indexes.length, total: indexes.length, stage: 'done', message: 'Selesai' });
    return {
      ok: true,
      pageCount: indexes.length,
      totalPages,
      charCount,
      wordCount,
      text: truncated ? fullText.slice(0, limit) : fullText,
      pages: shown,
      truncated,
      outputPath: saveTxtPath || null,
      ...saved,
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (err) {
    return friendlyFailure(err, 'Gagal mengekstrak teks PDF.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

module.exports = {
  compressPdf, keepCompressed, auditSpaceUsage, pdfToImages, extractImages, imagesToPdf, extractText,
  // Dipakai juga oleh pdf-scan-engine.js
  MAX_DECODED_IMAGE, describeImage, createImageFinder, releaseImage, pageContent, inflateStrict, readRaw, readDecoded, readJpeg, parseJpeg, decodePhoto,
  encodeJpeg, packJpeg, packSamples, chooseDeflate, unpackBits, packBits, writeImage, describePages, sizeText,
};
