// ============================================================================
// PDF CORE — fondasi bersama semua engine.
//
// Semua engine memakai modul ini untuk hal-hal yang gampang salah kalau disalin
// sendiri-sendiri: membuka & menyimpan dokumen (enkripsi dan tanda tangan digital
// tetap terjaga), koordinat halaman (rotasi, CropBox, UserUnit), nama resource
// yang tidak bentrok, teks Unicode, dan penggabungan dokumen tanpa kehilangan isi.
// ============================================================================
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const fontCatalog = require('./font-catalog');

// ============================================================================
// 1. MUPDF
// ============================================================================
let mupdfPromise = null;

/**
 * Pengikat JavaScript mupdf 1.28.6 punya dua cacat yang berakibat pada isi dokumen. Keduanya ditambal di sini, sekali
 * untuk semua mesin:
 *  1. Objek pinjaman (hasil get(), resolve(), dan sejenisnya) ditahan dua kali tetapi dilepas sekali, sehingga
 *     memorinya tidak pernah kembali.
 *  2. Selama kamus sebuah aliran dipegang JavaScript, MuPDF menulis aliran itu TANPA data saat disimpan dengan
 *     garbage=2 ke atas: gambar dan isi halaman hilang tanpa pesan. Karena itu resolve() pada aliran mengembalikan
 *     rujukannya sendiri; get(), put(), dan forEach() bekerja sama saja di atasnya.
 */
function repairBindings({ PDFDocument, PDFObject }) {
  const source = (fn) => Function.prototype.toString.call(fn);
  if (/super\([^)]*keep_obj/.test(source(PDFObject)) && /keep_obj/.test(source(PDFDocument.prototype._fromPDFObjectKeep))) {
    PDFDocument.prototype._fromPDFObjectKeep = function (pointer) {
      return pointer === 0 ? PDFObject.Null : new PDFObject(this, pointer);
    };
  }
  const { resolve } = PDFObject.prototype;
  PDFObject.prototype.resolve = function () {
    return this.isIndirect() && this.isStream() ? this : resolve.call(this);
  };
}

async function getMuPDF() {
  if (!mupdfPromise) {
    mupdfPromise = import('mupdf').then((mod) => {
      const lib = mod.default || mod;
      if (typeof lib.setLog === 'function') lib.setLog({ error() {}, warning() {} });
      repairBindings(lib);
      return lib;
    });
  }
  return mupdfPromise;
}

/**
 * setTimeout untuk menunggu pekerjaan yang mungkin macet. Waktu selama komputer tidur tidak dihitung; dengan setTimeout biasa,
 * pekerjaan yang sedang berjalan langsung dianggap macet begitu laptopnya dibuka lagi.
 * @returns {() => void} pembatal
 */
function awakeTimeout(fn, ms) {
  const tick = clamp(ms / 8, 10, 5000);
  let left = ms;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    left -= Math.min(now - last, 2 * tick);
    last = now;
    if (left > 0) return;
    clearInterval(timer);
    fn();
  }, tick);
  return () => clearInterval(timer);
}

function destroyQuietly(...objs) {
  for (const obj of objs) {
    if (obj && typeof obj.destroy === 'function') {
      try {
        obj.destroy();
      } catch {
        // objek sudah dilepas
      }
    }
  }
}

// ============================================================================
// 2. ANGKA & WARNA
// ============================================================================
function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

/** Angka dari masukan pengguna. 0 adalah nilai sah (berbeda dengan `Number(v) || d`). */
function finiteOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Koordinat ternormalisasi 0..1. 0 adalah nilai sah. */
function normOr(value, fallback) {
  return clamp(finiteOr(value, fallback), 0, 1);
}

function hexToRgb01(hex, fallback = '#0f172a') {
  const parse = (input) => {
    let s = String(input || '').trim().replace(/^#/, '');
    if (/^[0-9a-f]{3}$/i.test(s)) s = s.replace(/./g, '$&$&');
    if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) return null;
    return [0, 2, 4].map((i) => +(parseInt(s.slice(i, i + 2), 16) / 255).toFixed(4));
  };
  return parse(hex) || parse(fallback) || [0, 0, 0];
}

/** Terima warna Gray (1), RGB (3), atau CMYK (4) dalam rentang 0..1. */
function rgb01ToHex(arr, fallback = '#0f172a') {
  if (!arr || arr.length === 0) return fallback;
  let rgb;
  if (arr.length >= 4) {
    const [c, m, y, k] = arr;
    rgb = [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
  } else if (arr.length === 3) {
    rgb = [arr[0], arr[1], arr[2]];
  } else {
    rgb = [arr[0], arr[0], arr[0]];
  }
  return `#${rgb.map((v) => clamp(Math.round(finiteOr(v, 0) * 255), 0, 255).toString(16).padStart(2, '0')).join('')}`;
}

const num = (n) => {
  const s = Number(n).toFixed(4);
  return s.includes('.') ? s.replace(/\.?0+$/, '').replace(/^-0$/, '0') : s;
};

// ============================================================================
// 3. RENTANG HALAMAN
// ============================================================================
/**
 * "1-3, 5, 8-" → [0,1,2,4,7,…]. Mendukung "ganjil", "genap", "akhir", "semua", dan rentang
 * terbalik "5-1". Kosong berarti semua halaman. Masukan yang salah melempar Error berbahasa
 * Indonesia; tidak pernah diam-diam berubah menjadi "semua halaman".
 */
function parsePageRange(text, pageCount) {
  const total = Math.max(0, Math.trunc(finiteOr(pageCount, 0)));
  const all = Array.from({ length: total }, (_, i) => i);
  const raw = String(text ?? '').trim().toLowerCase();
  if (!raw || /^(semua|all|\*)$/.test(raw)) return all;

  const out = [];
  const seen = new Set();
  const push = (i) => {
    if (!seen.has(i)) {
      seen.add(i);
      out.push(i);
    }
  };
  const pageNo = (token) => {
    if (/^(akhir|terakhir|last|end)$/.test(token)) return total;
    if (!/^\d+$/.test(token)) throw new Error(`Rentang halaman "${token}" tidak dikenali. Contoh yang benar: 1-3, 5, 8-.`);
    const n = parseInt(token, 10);
    if (n < 1 || n > total) throw new Error(`Halaman ${n} tidak ada. Dokumen ini hanya punya ${total} halaman.`);
    return n;
  };

  for (const part of raw.replace(/\s*[-–]\s*/g, '-').split(/[,;\s]+/).filter(Boolean)) {
    if (/^(ganjil|odd)$/.test(part)) {
      all.filter((i) => i % 2 === 0).forEach(push);
      continue;
    }
    if (/^(genap|even)$/.test(part)) {
      all.filter((i) => i % 2 === 1).forEach(push);
      continue;
    }
    const m = part.match(/^([a-z0-9]*)-([a-z0-9]*)$/);
    if (m) {
      if (!m[1] && !m[2]) throw new Error('Rentang halaman "-" tidak lengkap. Contoh yang benar: 1-3.');
      const from = m[1] ? pageNo(m[1]) : 1;
      const to = m[2] ? pageNo(m[2]) : total;
      const step = from <= to ? 1 : -1;
      for (let n = from; step > 0 ? n <= to : n >= to; n += step) push(n - 1);
    } else {
      push(pageNo(part) - 1);
    }
  }
  if (out.length === 0) throw new Error('Rentang halaman tidak memilih halaman mana pun.');
  return out;
}

// ============================================================================
// 4. FILE
// ============================================================================
/** Nama file yang aman untuk Windows (karakter terlarang, nama perangkat, panjang). */
function safeFileName(name, fallback = 'dokumen') {
  let s = String(name ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim()
    .slice(0, 120);
  if (!s) s = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = `_${s}`;
  return s;
}

/** Path yang belum terpakai: "laporan.pdf" → "laporan (2).pdf". `taken` = Set nama yang sudah dipesan. */
function buildUniquePath(targetPath, taken = null) {
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  fs.mkdirSync(dir, { recursive: true });
  let candidate = targetPath;
  for (let n = 2; fs.existsSync(candidate) || taken?.has(candidate.toLowerCase()); n++) {
    candidate = path.join(dir, `${base} (${n})${ext}`);
  }
  taken?.add(candidate.toLowerCase());
  return candidate;
}

/** Path pilihan pengguna dipakai apa adanya (boleh menimpa); path otomatis selalu unik. */
function resolveSavePath(explicitOutputPath, fallbackAutoPath) {
  if (explicitOutputPath) {
    fs.mkdirSync(path.dirname(explicitOutputPath), { recursive: true });
    return explicitOutputPath;
  }
  return buildUniquePath(fallbackAutoPath);
}

/** Tulis ke file sementara lalu ganti nama, sehingga file lama tidak rusak bila proses terhenti. */
function writeFileAtomically(targetPath, bytes) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.pdfpro-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmpPath, bytes);
    try {
      fs.renameSync(tmpPath, targetPath);
    } catch (renameErr) {
      if (!['EPERM', 'EACCES', 'EBUSY', 'EEXIST'].includes(renameErr?.code)) throw renameErr;
      // Windows bisa menolak rename walau file masih bisa ditulis (mis. atribut berbagi dari pemindai virus).
      fs.copyFileSync(tmpPath, targetPath);
      fs.unlinkSync(tmpPath);
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    if (['EBUSY', 'EPERM', 'EACCES'].includes(err?.code)) {
      throw new Error(
        `"${path.basename(targetPath)}" tidak bisa ditulis karena sedang dibuka aplikasi lain atau terkunci. Tutup file itu, atau simpan dengan nama lain.`
      );
    }
    if (err?.code === 'ENOSPC') throw new Error('Ruang penyimpanan penuh. File tidak disimpan.');
    throw err;
  }
}

// ============================================================================
// 5. MEMBUKA DOKUMEN
// ============================================================================
class PdfOpenError extends Error {
  /** code: 'NOT_FOUND' | 'INVALID' | 'PASSWORD_REQUIRED' | 'PASSWORD_WRONG' */
  constructor(code, message) {
    super(message);
    this.name = 'PdfOpenError';
    this.code = code;
  }
}

function readPdfFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw new PdfOpenError('NOT_FOUND', 'File PDF tidak ditemukan.');
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    if (['EBUSY', 'EACCES', 'EPERM'].includes(err?.code)) {
      throw new PdfOpenError('INVALID', 'File tidak bisa dibaca karena terkunci atau Anda tidak punya izin.');
    }
    if (err?.code === 'EISDIR') throw new PdfOpenError('INVALID', 'Yang dipilih adalah folder, bukan file PDF.');
    if (err?.code === 'ERR_FS_FILE_TOO_LARGE') throw tooLarge(fs.statSync(filePath).size);
    throw new PdfOpenError('INVALID', 'File bukan dokumen PDF yang valid atau rusak berat.');
  }
}

/** MuPDF hanya bisa memakai memori 2 GB; file yang tidak muat sebenarnya baik-baik saja, bukan rusak. */
const tooLarge = (size) =>
  new PdfOpenError('TOO_LARGE', `File ini terlalu besar (${(size / 1e9).toFixed(1).replace('.', ',')} GB). Batas ukuran PDF yang bisa diproses sekitar 2 GB.`);

const PAGE_INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];
const lostPageCounts = new WeakMap();

/** Halaman yang tercatat di dokumen tetapi tidak ada lagi di dalam filenya. */
const lostPages = (pdfDoc) => lostPageCounts.get(pdfDoc) || 0;

/** Halaman yang benar-benar ada menurut pohonnya, beserta simpul di atasnya; `sound` berarti pohon itu tercatat dengan benar. */
function surveyPageTree(top) {
  const pages = [];
  let sound = true;
  let gone = 0;
  const visit = (node, above) => {
    if (!node.isDictionary()) {
      if (node.isIndirect()) gone++;
      sound = false;
      return;
    }
    const id = node.isIndirect() ? node.asIndirect() : 0;
    if (above.length > 100 || (id && above.some((a) => a.id === id))) {
      sound = false;
      return;
    }
    if (above.length && node.get('Parent').asIndirect() !== above.at(-1).id) sound = false;
    const kids = node.get('Kids');
    if (!kids.isArray()) {
      if (node.get('Type').asName() !== 'Pages') pages.push({ node, above });
      if (!id || node.get('Type').asName() === 'Pages') sound = false;
      return;
    }
    const first = pages.length;
    const path = [...above, { id, node }];
    for (let i = 0; i < kids.length; i++) visit(kids.get(i), path);
    const count = node.get('Count');
    if (!count.isNumber() || count.asNumber() !== pages.length - first) sound = false;
  };
  visit(top, []);
  return { pages, sound, gone };
}

/**
 * Pembuat PDF yang ceroboh mencatat jumlah halaman yang salah atau menyisakan rujukan kosong. MuPDF mempercayai catatan
 * itu: dokumennya ditolak, halamannya hilang tanpa pemberitahuan, atau alat-alatnya gagal. Di sini halaman yang
 * benar-benar ada dihitung sendiri; bila catatannya keliru, pohonnya disusun ulang dan file itu dianggap diperbaiki.
 */
function healPageTree(pdfDoc) {
  const catalog = pdfDoc.getTrailer().get('Root');
  if (!catalog.isDictionary()) return false;
  const top = catalog.get('Pages');
  const { pages, sound, gone } = surveyPageTree(top);
  if (sound || !pages.length || keepsSignedTree(pdfDoc)) return false;

  const declared = top.get('Count').isNumber() ? top.get('Count').asNumber() : 0;
  lostPageCounts.set(pdfDoc, Math.max(0, Math.min(gone, declared - pages.length)));
  const tree = top.isIndirect() ? top : pdfDoc.addObject(top);
  const kids = pdfDoc.newArray();
  for (const { node, above } of pages) {
    for (const key of PAGE_INHERITED) {
      if (!node.get(key).isNull()) continue;
      const source = above.findLast((a) => !a.node.get(key).isNull())?.node;
      if (!source) continue;
      // Satu objek untuk semua halamannya, bukan kamus langsung yang diam-diam dipakai bersama.
      if (!source.get(key).isIndirect()) source.put(key, pdfDoc.addObject(source.get(key)));
      node.put(key, source.get(key));
    }
    const page = node.isIndirect() ? node : pdfDoc.addObject(node);
    page.put('Type', pdfDoc.newName('Page'));
    page.put('Parent', tree);
    kids.push(page);
  }
  for (const key of [...PAGE_INHERITED, 'Parent']) tree.delete(key);
  tree.put('Type', pdfDoc.newName('Pages'));
  tree.put('Kids', kids);
  tree.put('Count', pages.length);
  if (!top.isIndirect()) catalog.put('Pages', tree);
  pdfDoc.setPageTreeCache(false); // buang indeks halaman lama
  pdfDoc.setPageTreeCache(true);
  pdfDoc.wasRepaired = () => true;
  return true;
}

/**
 * Dokumen bertanda tangan digital yang semua halamannya terbaca dibiarkan apa adanya: susunan yang dibetulkan di memori ikut
 * tersimpan saat file itu disimpan sebagai tambahan, dan pemeriksa tanda tangan menyebutnya perubahan.
 */
function keepsSignedTree(pdfDoc) {
  try {
    const count = pdfDoc.countPages();
    if (!count || !hasDigitalSignatures(pdfDoc)) return false;
    for (let i = 0; i < count; i++) if (!pdfDoc.findPage(i).isDictionary()) return false;
    return true;
  } catch {
    return false;
  }
}

/** Buka PDF dari disk. Melempar PdfOpenError dengan `code` yang bisa dipakai UI untuk meminta password. */
function openAuthenticatedPdf(mupdf, filePath, password = '') {
  return openPdfBytes(mupdf, readPdfFile(filePath), password);
}

/** Seperti openAuthenticatedPdf(), dari isi file yang sudah ada di memori. */
function openPdfBytes(mupdf, bytes, password = '') {
  let doc = null;
  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf');
  } catch {
    if (bytes.length > 1e9 && Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-')) throw tooLarge(bytes.length);
    throw new PdfOpenError('INVALID', 'File bukan dokumen PDF yang valid atau rusak berat.');
  }
  if (!doc || !doc.isPDF()) {
    destroyQuietly(doc);
    throw new PdfOpenError('INVALID', 'File bukan dokumen PDF yang valid.');
  }
  const pdfDoc = doc.asPDF();
  if (pdfDoc.needsPassword()) {
    if (!password) {
      destroyQuietly(pdfDoc);
      throw new PdfOpenError('PASSWORD_REQUIRED', 'Dokumen terkunci password. Masukkan password yang benar.');
    }
    if (pdfDoc.authenticatePassword(String(password)) === 0) {
      destroyQuietly(pdfDoc);
      throw new PdfOpenError('PASSWORD_WRONG', 'Dokumen terkunci password. Password yang dimasukkan salah.');
    }
  } else if (password) {
    // Tidak butuh password buka, tetapi password pemilik tetap memberi akses penuh.
    try {
      pdfDoc.authenticatePassword(String(password));
    } catch {
      // ignore
    }
  }
  healPageTree(pdfDoc);
  return pdfDoc;
}

/** Galat dari MuPDF, Node, atau kekeliruan program: pesannya berbahasa Inggris dan tidak berguna bagi pengguna. */
function isTechnical(err) {
  if (err?.syscall || err instanceof TypeError || err instanceof RangeError) return true;
  return /mupdf-wasm|wasm-function|wasm:\/\//.test(String(err?.stack || '').split('\n').slice(0, 4).join('\n'));
}

/** Bentuk gagal yang seragam untuk semua engine. `code` ikut dikirim agar UI bisa meminta password. */
function failure(err, fallbackMessage) {
  const technical = Boolean(fallbackMessage) && isTechnical(err);
  if (technical) console.error('[pdf-core]', err);
  const result = { ok: false, error: technical ? fallbackMessage : err?.message || fallbackMessage };
  if (err?.code && typeof err.code === 'string') result.code = err.code;
  return result;
}

function getCatalog(pdfDoc) {
  return pdfDoc.getTrailer().get('Root').resolve();
}

function isEncrypted(pdfDoc) {
  try {
    return !pdfDoc.getTrailer().get('Encrypt').isNull();
  } catch {
    return false;
  }
}

/** True bila ada kolom tanda tangan yang sudah terisi. */
function hasDigitalSignatures(pdfDoc) {
  try {
    const fields = getCatalog(pdfDoc).get('AcroForm', 'Fields');
    if (!fields || fields.isNull()) return false;
    const visit = (node, inheritedType, depth) => {
      if (depth > 40 || !node.isDictionary()) return false; // entri kosong atau rusak dilewati
      const f = node.resolve();
      if (!f.isDictionary()) return false;
      const ft = f.get('FT');
      const type = ft.isName() ? ft.asName() : inheritedType;
      if (type === 'Sig' && !f.get('V').isNull()) return true;
      const kids = f.get('Kids');
      if (kids.isArray()) {
        for (let i = 0; i < kids.length; i++) if (visit(kids.get(i), type, depth + 1)) return true;
      }
      return false;
    };
    const arr = fields.resolve();
    for (let i = 0; i < arr.length; i++) {
      try {
        if (visit(arr.get(i), '', 0)) return true;
      } catch {
        // satu kolom yang rusak tidak menyembunyikan kolom lain
      }
    }
  } catch {
    // struktur formulir rusak: anggap tidak bertanda tangan
  }
  return false;
}

// ============================================================================
// 6. MENYIMPAN DOKUMEN
// ============================================================================
/**
 * Kunci pada gambar tambalan yang dipasang editor di atas tulisan hasil pindai. Tulisan lamanya masih utuh di gambar di
 * bawahnya sampai "Metadata & Data Tersembunyi" atau "Sensor Permanen" menghapusnya.
 */
const SCAN_PATCH_KEY = 'PSPTambal';

const SIGNED_KEPT_WARNING =
  'Dokumen ini bertanda tangan digital. Perubahan disimpan sebagai revisi baru sehingga tanda tangan lama tetap bisa diperiksa, tetapi pembaca PDF akan menandai dokumen berubah setelah ditandatangani.';
const SIGNED_BROKEN_WARNING =
  'Dokumen ini bertanda tangan digital. Operasi ini menulis ulang seluruh file, jadi tanda tangan lama tidak berlaku lagi.';

/**
 * Serialkan dokumen.
 *  - Enkripsi asli DIPERTAHANKAN. Untuk melepasnya secara sengaja: `encryption: 'none'`;
 *    untuk memasang baru kirim opsi MuPDF, mis. 'encrypt=aes-256,user-password=…'.
 *  - Dokumen bertanda tangan disimpan inkremental supaya tanda tangan lama tetap utuh,
 *    kecuali `allowIncremental: false` (wajib untuk redaksi & sanitasi karena data lama
 *    tidak boleh tersisa di dalam file).
 */
function serializePdf(pdfDoc, { garbage = 2, encryption = 'keep', allowIncremental = true, subsetFonts = false, extraOptions = '' } = {}) {
  const warnings = [];
  const signed = hasDigitalSignatures(pdfDoc);
  if (subsetFonts) {
    try {
      pdfDoc.subsetFonts();
    } catch {
      // font tertanam penuh: file lebih besar tetapi tetap benar
    }
  }
  let buf = null;
  try {
    if (signed && allowIncremental && encryption === 'keep') {
      let can = false;
      try {
        can = pdfDoc.canBeSavedIncrementally();
      } catch {
        can = false;
      }
      if (can) {
        buf = pdfDoc.saveToBuffer('incremental,compress');
        return { bytes: Buffer.from(buf.asUint8Array()), warnings: [SIGNED_KEPT_WARNING], incremental: true };
      }
    }
    if (signed) warnings.push(SIGNED_BROKEN_WARNING);
    const opts = [`garbage=${garbage}`, 'compress'];
    if (extraOptions) opts.push(extraOptions);
    if (encryption === 'none') opts.push('encrypt=none');
    else if (encryption !== 'keep') opts.push(encryption);
    buf = pdfDoc.saveToBuffer(opts.join(','));
    return { bytes: Buffer.from(buf.asUint8Array()), warnings, incremental: false };
  } finally {
    destroyQuietly(buf);
  }
}

/** Serialkan + tulis atomik. Mengembalikan field baku `{outputPath, outputFileName, outputSize, warnings?}`. */
function savePdfDocument(pdfDoc, { outputPath = null, fallbackPath, ...options } = {}) {
  const { bytes, warnings, incremental } = serializePdf(pdfDoc, options);
  const finalPath = resolveSavePath(outputPath, fallbackPath);
  writeFileAtomically(finalPath, bytes);
  const result = {
    outputPath: finalPath,
    outputFileName: path.basename(finalPath),
    outputSize: bytes.length,
    incremental,
  };
  if (warnings.length) result.warnings = warnings;
  return result;
}

/** "C:/x/surat.pdf" + "_stempel" → "C:/x/surat_stempel.pdf" */
function siblingPath(filePath, suffix, ext = null) {
  const e = path.extname(filePath);
  return path.join(path.dirname(filePath), `${path.basename(filePath, e)}${suffix}${ext ?? (e || '.pdf')}`);
}

// ============================================================================
// 7. KOORDINAT HALAMAN
// ============================================================================
/**
 * Kerangka visual sebuah halaman: persis seperti yang dilihat pengguna, sudah memperhitungkan
 * /Rotate, CropBox, dan UserUnit.
 *
 * Dua sistem koordinat yang dipakai engine:
 *   - "norm": 0..1 dari kiri-atas (dikirim UI sebagai xNorm, yNorm, wNorm, hNorm).
 *   - "visual": titik (1/72 inci) dari KIRI-BAWAH, sumbu y ke atas, ukuran `width` × `height`.
 *     Gambar overlay dalam koordinat ini, lalu serahkan `frame` ke appendOverlayStream()
 *     yang menambahkan matriks `cm` ke ruang halaman asli.
 */
function getPageFrame(mupdf, page) {
  const b = page.getBounds();
  const width = Math.max(1, b[2] - b[0]);
  const height = Math.max(1, b[3] - b[1]);
  const inv = mupdf.Matrix.invert(page.getTransform()); // ruang tampilan MuPDF (y ke bawah) → ruang halaman
  const toUser = mupdf.Matrix.concat([1, 0, 0, -1, b[0], b[3]], inv); // visual → ruang halaman
  const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const hull = (m, x0, y0, x1, y1) => {
    const pts = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x1, y1), apply(m, x0, y1)];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };

  return {
    width,
    height,
    bounds: b,
    toUser,
    cm: `${toUser.map(num).join(' ')} cm`,
    /** Titik norm → titik visual (kiri-bawah). */
    pointFromNorm: (xNorm, yNorm) => [xNorm * width, height - yNorm * height],
    /** Kotak norm → kotak visual {x, y, w, h} dengan (x, y) sudut KIRI-BAWAH. */
    boxFromNorm: ({ xNorm, yNorm, wNorm, hNorm }) => ({
      x: xNorm * width,
      y: height - (yNorm + hNorm) * height,
      w: wNorm * width,
      h: hNorm * height,
    }),
    /** Titik visual → ruang halaman asli. */
    userPoint: (x, y) => apply(toUser, x, y),
    /** Kotak visual {x, y, w, h} → [x0,y0,x1,y1] untuk kunci /Rect, /QuadPoints, dll. */
    userRect: ({ x, y, w, h }) => hull(toUser, x, y, x + w, y + h),
    /** Kotak norm → [x0,y0,x1,y1] ruang tampilan MuPDF (dipakai annot.setRect, createLink, search). */
    fitzRectFromNorm: ({ xNorm, yNorm, wNorm = 0, hNorm = 0 }) => [
      b[0] + xNorm * width,
      b[1] + yNorm * height,
      b[0] + (xNorm + wNorm) * width,
      b[1] + (yNorm + hNorm) * height,
    ],
    fitzPointFromNorm: (xNorm, yNorm) => [b[0] + xNorm * width, b[1] + yNorm * height],
    /** Kotak ruang tampilan MuPDF → norm. */
    normFromFitzRect: (r) => ({
      xNorm: (r[0] - b[0]) / width,
      yNorm: (r[1] - b[1]) / height,
      wNorm: (r[2] - r[0]) / width,
      hNorm: (r[3] - r[1]) / height,
    }),
    /** Kotak ruang halaman asli (mis. /Rect) → norm. */
    normFromUserRect: (r) => {
      const t = hull(page.getTransform(), r[0], r[1], r[2], r[3]);
      return { xNorm: (t[0] - b[0]) / width, yNorm: (t[1] - b[1]) / height, wNorm: (t[2] - t[0]) / width, hNorm: (t[3] - t[1]) / height };
    },
  };
}

const ANNOT_FLAG = { HIDDEN: 2, PRINT: 4, NO_VIEW: 32 };

/** Kolom tanda tangan di halaman yang belum diisi. */
function emptySignatures(page) {
  return page.getWidgets().filter((w) => w.getFieldType() === 'signature' && !w.getObject().getInheritable('V').isDictionary());
}

/** Latar dan bingkai sebuah kolom tanda tangan kosong, tanpa cap apa pun. */
function drawEmptySignature(mupdf, widget, device, matrix) {
  const look = widget.getObject().get('MK');
  const color = (key) => {
    const c = look.isDictionary() ? look.get(key) : look;
    return c.isArray() && [1, 3, 4].includes(c.length) ? Array.from({ length: c.length }, (_, i) => num(c.get(i))) : null;
  };
  const spaceOf = (c) => ({ 1: mupdf.ColorSpace.DeviceGray, 3: mupdf.ColorSpace.DeviceRGB, 4: mupdf.ColorSpace.DeviceCMYK })[c.length];
  const [x0, y0, x1, y1] = widget.getBounds();
  const box = (inset) => {
    const path = new mupdf.Path();
    path.rect(x0 + inset, y0 + inset, x1 - inset, y1 - inset);
    return path;
  };
  const fill = color('BG');
  const line = color('BC');
  if (fill) device.fillPath(box(0), false, matrix, spaceOf(fill), fill, 1);
  const width = widget.getObject().get('BS', 'W');
  const lineWidth = width.isNumber() ? width.asNumber() : 1;
  if (line && lineWidth > 0) device.strokePath(box(lineWidth / 2), new mupdf.StrokeState({ lineCap: 'Butt', lineJoin: 'Miter', lineWidth, miterLimit: 10 }), matrix, spaceOf(line), line, 1);
}

/**
 * Gambar halaman ke sebuah device. MuPDF menempelkan cap merah "SIGN" di kolom tanda tangan yang masih kosong; cap itu
 * bukan isi dokumen dan ikut tercetak, jadi kolom seperti itu digambar sendiri di sini.
 *
 * @param {boolean} options.print  hanya komentar dan kolom yang memang untuk dicetak
 */
function drawPage(mupdf, page, device, matrix, { content = true, annotations = true, fields = true, print = false } = {}) {
  if (content) page.runPageContents(device, matrix);
  const printable = (a) => !print || Boolean(a.getFlags() & ANNOT_FLAG.PRINT);
  if (annotations && !print) page.runPageAnnots(device, matrix);
  else if (annotations) page.getAnnotations().filter(printable).forEach((a) => a.run(device, matrix));
  if (!fields) return;
  const empty = new Set(emptySignatures(page));
  if (!empty.size && !print) {
    page.runPageWidgets(device, matrix);
    return;
  }
  for (const w of page.getWidgets().filter(printable)) {
    if (!empty.has(w)) w.run(device, matrix);
    else if (!(w.getFlags() & (ANNOT_FLAG.HIDDEN | ANNOT_FLAG.NO_VIEW))) drawEmptySignature(mupdf, w, device, matrix);
  }
}

/** Seperti page.toDisplayList(), memakai drawPage(). */
function pageDisplayList(mupdf, page, options) {
  const list = new mupdf.DisplayList(page.getBounds());
  const device = new mupdf.DisplayListDevice(list);
  try {
    drawPage(mupdf, page, device, mupdf.Matrix.identity, options);
    device.close();
    return list;
  } catch (err) {
    destroyQuietly(list);
    throw err;
  } finally {
    destroyQuietly(device);
  }
}

/** Perbesaran yang diminta, dikecilkan bila gambarnya melebihi `maxPixels`: halaman denah bisa berukuran lima meter. */
function boundedScale(page, scale, maxPixels = 40e6) {
  const [x0, y0, x1, y1] = page.getBounds();
  return Math.min(scale, Math.sqrt(maxPixels / Math.max(1, (x1 - x0) * (y1 - y0))));
}

/**
 * Gambar halaman seperti page.toPixmap(), tanpa cap "SIGN" itu. usage 'Print' hanya menyertakan yang boleh dicetak;
 * annotations: false menghilangkan komentar, sedangkan kolom formulir tetap tampil.
 */
function pagePixmap(mupdf, page, matrix, colorSpace, { alpha = false, usage = 'View', annotations = true } = {}) {
  if (annotations && !emptySignatures(page).length) return page.toPixmap(matrix, colorSpace, alpha, true, usage);
  const pixmap = page.toPixmap(matrix, colorSpace, alpha, false, usage);
  const device = new mupdf.DrawDevice(matrix, pixmap);
  try {
    drawPage(mupdf, page, device, mupdf.Matrix.identity, { content: false, annotations, print: usage === 'Print' });
    device.close();
    return pixmap;
  } catch (err) {
    destroyQuietly(pixmap);
    throw err;
  } finally {
    destroyQuietly(device);
  }
}

// ============================================================================
// 8. RESOURCE & CONTENT STREAM
// ============================================================================
/** Kamus Resources milik halaman; yang diwarisi dari induk disalin dulu supaya isi asli tetap tampil. */
function ensurePageResources(pdfDoc, pageObj) {
  let res = pageObj.get('Resources');
  if (!res || res.isNull()) {
    const inherited = pageObj.getInheritable('Resources');
    const own = pdfDoc.newDictionary();
    if (inherited && !inherited.isNull()) inherited.resolve().forEach((v, k) => own.put(k, v));
    pageObj.put('Resources', own);
    res = pageObj.get('Resources');
  }
  res = res.resolve();
  const ensureSubDict = (key) => {
    const sub = res.get(key);
    if (!sub || sub.isNull() || !sub.resolve().isDictionary()) {
      res.put(key, pdfDoc.newDictionary());
      return res.get(key);
    }
    return sub.resolve();
  };
  return { res, ensureSubDict };
}

/**
 * Daftarkan resource dengan nama yang dijamin belum dipakai, dan kembalikan namanya.
 * Objek yang sama di kamus yang sama memakai ulang nama lama.
 */
function addPageResource(pdfDoc, pageObj, kind, ref, prefix = 'PSP') {
  const dict = ensurePageResources(pdfDoc, pageObj).ensureSubDict(kind);
  const refNum = ref.isIndirect() ? ref.asIndirect() : 0;
  const used = new Set();
  let existing = null;
  dict.forEach((v, k) => {
    used.add(String(k));
    if (refNum && v.isIndirect() && v.asIndirect() === refNum) existing = String(k);
  });
  if (existing) return existing;
  let n = 1;
  while (used.has(`${prefix}${n}`)) n++;
  dict.put(`${prefix}${n}`, ref);
  return `${prefix}${n}`;
}

/** ExtGState transparansi. Mengembalikan nama resource (pakai `/Nama gs`). */
function addOpacityState(pdfDoc, pageObj, opacity, blendMode = null) {
  const gs = pdfDoc.newDictionary();
  gs.put('Type', pdfDoc.newName('ExtGState'));
  const a = clamp(finiteOr(opacity, 1), 0, 1);
  gs.put('ca', a);
  gs.put('CA', a);
  if (blendMode) gs.put('BM', pdfDoc.newName(blendMode));
  return addPageResource(pdfDoc, pageObj, 'ExtGState', pdfDoc.addObject(gs), 'PSGs');
}

/**
 * Tambahkan operator gambar di atas (atau di bawah) isi halaman.
 * `frame` dari getPageFrame() membuat koordinat visual jatuh tepat di halaman berotasi.
 */
function appendOverlayStream(pdfDoc, pageObj, ops, { frame = null, under = false } = {}) {
  const body = frame ? `q\n${frame.cm}\n${ops}\nQ\n` : `q\n${ops}\nQ\n`;
  const existing = pageObj.get('Contents');
  const parts = [];
  if (existing && !existing.isNull()) {
    const c = existing.resolve();
    if (c.isArray()) for (let i = 0; i < c.length; i++) parts.push(c.get(i));
    else parts.push(existing);
  }
  const arr = pdfDoc.newArray();
  if (under) {
    arr.push(pdfDoc.addStream(body, {}));
    parts.forEach((p) => arr.push(p));
  } else {
    arr.push(pdfDoc.addStream('q\n', {}));
    parts.forEach((p) => arr.push(p));
    arr.push(pdfDoc.addStream(`\nQ\n${body}`, {}));
  }
  pageObj.put('Contents', arr);
}

// ============================================================================
// 9. TEKS (WINANSI + UNICODE)
// ============================================================================
const CP1252 = new Map(
  Object.entries({
    '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89,
    'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95,
    '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
  })
);

const CP1252_CHARS = new Map([...CP1252].map(([ch, code]) => [code, ch]));
/** TextDecoder('windows-1252') di Node 22 (dipakai Electron) membaca 0x80–0x9F sebagai latin1, jadi "€" dan kutip lengkung hilang. */
const decodeWindows1252 = (bytes) => Buffer.from(bytes).toString('latin1').replace(/[\x80-\x9f]/g, (ch) => CP1252_CHARS.get(ch.charCodeAt(0)) || ch);

/** Isi file teks: BOM, pengodean yang disebut filenya, UTF-8 yang sah, lalu Windows-1252 (bawaan Excel dan Notepad lama). */
function decodeText(bytes, declared = '') {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (/^(iso-8859-1|latin1|windows-1252)$/i.test(declared)) return decodeWindows1252(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return decodeWindows1252(bytes);
  }
}

function winAnsiCode(ch) {
  const cp = ch.codePointAt(0);
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return CP1252.get(ch) ?? -1;
}

/** Literal string PDF `(…)` untuk font sederhana ber-encoding WinAnsi; karakter lain menjadi "?". */
function winAnsiLiteral(text) {
  let s = '';
  for (const ch of String(text ?? '')) {
    const code = winAnsiCode(ch);
    if (code === 0x28 || code === 0x29 || code === 0x5c) s += `\\${String.fromCharCode(code)}`;
    else if (code >= 0x20 && code <= 0x7e) s += String.fromCharCode(code);
    else if (code > 0x7e) s += `\\${code.toString(8).padStart(3, '0')}`;
    else s += '?';
  }
  return `(${s})`;
}

const FALLBACK_FAMILIES = [
  'Segoe UI', 'Arial', 'Segoe UI Symbol', 'Cambria Math', 'Segoe UI Emoji', 'Microsoft YaHei', 'SimSun', 'MS Gothic',
  'Yu Gothic', 'Malgun Gothic', 'Nirmala UI', 'Leelawadee UI', 'Ebrima', 'Javanese Text', 'Microsoft Himalaya',
];

const fontBytesCache = new Map();
function readFontBytes(filePath) {
  let bytes = fontBytesCache.get(filePath);
  if (!bytes) {
    bytes = fs.readFileSync(filePath);
    if (fontBytesCache.size >= 12) fontBytesCache.delete(fontBytesCache.keys().next().value);
    fontBytesCache.set(filePath, bytes);
  }
  return bytes;
}

/**
 * Pelukis teks untuk satu dokumen. Karakter yang tidak ada di font pilihan otomatis memakai
 * font Windows lain, sehingga aksen, Sirilik, Arab (tanpa shaping), CJK, dan simbol tidak
 * berubah menjadi "?" atau "\351".
 *
 *   const painter = createTextPainter(mupdf, pdfDoc);
 *   const line = painter.layout('Disetujui – André', { family: 'Arial', bold: true, size: 12 });
 *   ops.push(painter.ops(pageObj, line, { x: 40, y: 700, color: '#0f172a' }));
 *   appendOverlayStream(pdfDoc, pageObj, ops.join('\n'), { frame });
 *   savePdfDocument(pdfDoc, { …, subsetFonts: painter.usedEmbeddedFonts() });
 *   painter.destroy();
 *
 * `x`, `y` = titik awal garis dasar (baseline) dalam koordinat visual.
 */
function createTextPainter(mupdf, pdfDoc) {
  const faces = new Map();
  let embedded = false;

  const loadFace = (family, bold, italic, forceUnicode) => {
    const desc = fontCatalog.resolveFontDescriptor(family, bold, italic);
    const builtin = desc.kind !== 'truetype';
    if (builtin && forceUnicode) return null;
    const key = builtin ? `b|${desc.pdfFontName}` : `t|${desc.filePath}|${desc.subfontIndex}|${+desc.syntheticBold}${+desc.syntheticItalic}`;
    if (faces.has(key)) return faces.get(key);
    let face = null;
    try {
      if (builtin) {
        const font = new mupdf.Font(desc.pdfFontName || 'Helvetica');
        face = { key, builtin: true, font, ref: null, synthBold: false, synthItalic: false, family: desc.family };
      } else {
        const font = new mupdf.Font(desc.postScript || desc.family, readFontBytes(desc.filePath), desc.subfontIndex || 0);
        face = { key, builtin: false, font, ref: null, synthBold: Boolean(desc.syntheticBold), synthItalic: Boolean(desc.syntheticItalic), family: desc.family };
      }
    } catch {
      face = null;
    }
    faces.set(key, face);
    return face;
  };

  const glyph = (face, ch) => {
    try {
      return face.font.encodeCharacter(ch.codePointAt(0));
    } catch {
      return 0;
    }
  };
  /**
   * addFont() memetakan bentuk huruf ke karakter pertama yang memakainya, sehingga spasi terbaca sebagai U+00A0 dan "-"
   * sebagai U+00AD: teksnya tidak ditemukan saat dicari dan salah saat disalin. Petanya ditulis ulang dari huruf yang dipakai.
   */
  const writeUnicodeMap = (face) => {
    const map = face.ref.get('ToUnicode');
    if (!map.isStream()) return;
    const hex = (n) => n.toString(16).padStart(4, '0');
    const rows = [...face.used].map(([gid, ch]) => `<${hex(gid)}><${ch.split('').map((u) => hex(u.charCodeAt(0))).join('')}>`);
    const blocks = [];
    for (let i = 0; i < rows.length; i += 100) blocks.push(`${Math.min(100, rows.length - i)} beginbfchar\n${rows.slice(i, i + 100).join('\n')}\nendbfchar`);
    map.writeStream(
      [
        '/CIDInit /ProcSet findresource begin',
        '12 dict begin',
        'begincmap',
        '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
        '/CMapName /Adobe-Identity-UCS def',
        '/CMapType 2 def',
        '1 begincodespacerange',
        '<0000><ffff>',
        'endcodespacerange',
        ...blocks,
        'endcmap',
        'CMapName currentdict /CMap defineresource pop',
        'end',
        'end',
      ].join('\n')
    );
  };
  const noteGlyphs = (face, text) => {
    face.used ||= new Map();
    const before = face.used.size;
    for (const ch of text) {
      const gid = glyph(face, ch);
      if (!face.used.has(gid)) face.used.set(gid, ch);
    }
    if (face.used.size > before) writeUnicodeMap(face);
  };
  const supports = (face, ch) => Boolean(face) && (face.builtin ? winAnsiCode(ch) >= 0 : glyph(face, ch) > 0);
  const refOf = (face) => {
    if (!face.ref) {
      face.ref = face.builtin ? pdfDoc.addSimpleFont(face.font, 'Latin') : pdfDoc.addFont(face.font);
      if (!face.builtin) embedded = true;
    }
    return face.ref;
  };

  /** Ukur dan pecah satu baris teks menjadi potongan per font. Tab menjadi 4 spasi; baris baru diabaikan. */
  const layout = (text, { family = 'Helvetica', bold = false, italic = false, size = 12 } = {}) => {
    const clean = String(text ?? '').replace(/\t/g, '    ').replace(/[\r\n\u0000-\u001f\u200b\ufeff]/g, '').normalize('NFC');
    const primary = loadFace(family, bold, italic, false) || loadFace('Helvetica', bold, italic, false);
    const runs = [];
    for (const ch of clean) {
      let face = primary;
      if (!supports(primary, ch)) {
        face = null;
        for (const name of FALLBACK_FAMILIES) {
          const candidate = loadFace(name, bold, italic, true);
          if (supports(candidate, ch)) {
            face = candidate;
            break;
          }
        }
        face = face || primary;
      }
      const last = runs[runs.length - 1];
      let advance = 0.5;
      try {
        advance = face.font.advanceGlyph(glyph(face, ch), 0);
      } catch {
        advance = 0.5;
      }
      if (last && last.face === face) {
        last.text += ch;
        last.width += advance * size;
      } else {
        runs.push({ face, text: ch, width: advance * size });
      }
    }
    return { text: clean, size, runs, width: runs.reduce((a, r) => a + r.width, 0), ascent: size * 0.76, descent: size * 0.22 };
  };

  const measure = (text, style) => layout(text, style).width;

  /** Pecah teks (termasuk baris baru) agar muat di lebar `maxWidth`. */
  const wrap = (text, maxWidth, style) => {
    const lines = [];
    for (const para of String(text ?? '').split(/\r\n|\r|\n/)) {
      let current = '';
      for (const word of para.split(/(\s+)/)) {
        if (!word) continue;
        if (!current || measure(current + word, style) <= maxWidth) {
          current += word;
          if (measure(current, style) <= maxWidth) continue;
        } else {
          lines.push(current.trimEnd());
          current = word.trimStart();
        }
        while (current && measure(current, style) > maxWidth && [...current].length > 1) {
          const chars = [...current];
          let n = chars.length - 1;
          while (n > 1 && measure(chars.slice(0, n).join(''), style) > maxWidth) n--;
          lines.push(chars.slice(0, n).join(''));
          current = chars.slice(n).join('');
        }
      }
      lines.push(current.trimEnd());
    }
    return lines;
  };

  /** Operator `BT … ET` untuk hasil layout(). Font otomatis terdaftar di Resources halaman. */
  const ops = (pageObj, line, { x = 0, y = 0, color = '#0f172a', angleDeg = 0, renderMode = 0 } = {}) => {
    if (!line.runs.length) return '';
    const rgb = (Array.isArray(color) ? color : hexToRgb01(color)).map(num).join(' ');
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const out = ['q', `${rgb} rg ${rgb} RG`];
    let offset = 0;
    for (const run of line.runs) {
      const name = addPageResource(pdfDoc, pageObj, 'Font', refOf(run.face), 'PSFont');
      const skew = run.face.synthItalic ? 0.2126 : 0;
      const m = [cos, sin, skew * cos - sin, skew * sin + cos, x + offset * cos, y + offset * sin].map(num).join(' ');
      const mode = renderMode || (run.face.synthBold ? 2 : 0);
      if (!run.face.builtin) noteGlyphs(run.face, run.text);
      const shown = run.face.builtin
        ? winAnsiLiteral(run.text)
        : `<${[...run.text].map((ch) => glyph(run.face, ch).toString(16).padStart(4, '0')).join('')}>`;
      out.push(
        `BT /${name} ${num(line.size)} Tf ${mode} Tr${run.face.synthBold ? ` ${num(line.size * 0.028)} w 1 j` : ''} ${m} Tm ${shown} Tj ET`
      );
      offset += run.width;
    }
    out.push('Q');
    return out.join('\n');
  };

  return {
    layout,
    measure,
    wrap,
    ops,
    usedEmbeddedFonts: () => embedded,
    destroy: () => {
      for (const face of faces.values()) if (face) destroyQuietly(face.font);
      faces.clear();
    },
  };
}

// ============================================================================
// 10. GAMBAR
// ============================================================================
/** "data:image/png;base64,…" → { mime, bytes } atau null. */
function decodeDataUrl(dataUrl) {
  const m = /^data:([\w/+.-]+);base64,(.+)$/s.exec(String(dataUrl || ''));
  if (!m) return null;
  const bytes = Buffer.from(m[2], 'base64');
  return bytes.length ? { mime: m[1].toLowerCase(), bytes } : null;
}

/** Operator yang menggambar XObject gambar ke kotak visual {x, y, w, h}. */
function imageOps(resourceName, { x, y, w, h }, opacityName = null) {
  return `q ${opacityName ? `/${opacityName} gs ` : ''}${num(w)} 0 0 ${num(h)} ${num(x)} ${num(y)} cm /${resourceName} Do Q`;
}

// ============================================================================
// 11. STRUKTUR DOKUMEN: GABUNG, DAFTAR ISI, LABEL
// ============================================================================
function forEachPageObject(pdfDoc, fn) {
  const total = pdfDoc.countPages();
  for (let i = 0; i < total; i++) fn(pdfDoc.findPage(i).resolve(), i);
}

/** Ganti tujuan bernama dengan tujuan eksplisit, karena nama tidak ikut pindah ke dokumen lain. */
function resolveNamedDestinations(pdfDoc) {
  const root = getCatalog(pdfDoc);
  let tree = {};
  try {
    tree = pdfDoc.loadNameTree('Dests') || {};
  } catch {
    tree = {};
  }
  const legacy = root.get('Dests');
  const lookup = (name) => {
    let d = tree[name];
    if ((!d || d.isNull()) && legacy && !legacy.isNull()) d = legacy.resolve().get(name);
    if (!d || d.isNull()) return null;
    d = d.resolve();
    if (d.isDictionary()) d = d.get('D').resolve();
    return d.isArray() ? d : null;
  };
  const nameOf = (obj) => {
    if (!obj || obj.isNull()) return null;
    const o = obj.resolve();
    if (o.isName()) return o.asName();
    if (o.isString()) return o.asString();
    return null;
  };
  const fix = (dict) => {
    const direct = nameOf(dict.get('Dest'));
    if (direct !== null) {
      const d = lookup(direct);
      if (d) dict.put('Dest', d);
      else dict.delete('Dest');
    }
    const action = dict.get('A');
    if (action && !action.isNull() && action.resolve().isDictionary()) {
      const a = action.resolve();
      const s = a.get('S');
      if (s.isName() && s.asName() === 'GoTo') {
        const named = nameOf(a.get('D'));
        const d = named !== null ? lookup(named) : null;
        if (d) a.put('D', d);
      }
    }
  };
  forEachPageObject(pdfDoc, (page) => {
    const annots = page.get('Annots');
    if (!annots || annots.isNull()) return;
    const arr = annots.resolve();
    for (let i = 0; i < arr.length; i++) {
      const a = arr.get(i).resolve();
      if (a.isDictionary()) fix(a);
    }
  });
  const seen = new Set();
  const walk = (node) => {
    let item = node;
    while (item && !item.isNull()) {
      const id = item.isIndirect() ? item.asIndirect() : 0;
      if (id && seen.has(id)) break;
      if (id) seen.add(id);
      const it = item.resolve();
      fix(it);
      if (!it.get('First').isNull()) walk(it.get('First'));
      item = it.get('Next');
    }
  };
  const outlines = root.get('Outlines');
  if (outlines && !outlines.isNull()) walk(outlines.resolve().get('First'));
}

function outlineTopItems(outlinesDict) {
  const items = [];
  const seen = new Set();
  let item = outlinesDict.get('First');
  while (item && !item.isNull()) {
    const id = item.isIndirect() ? item.asIndirect() : 0;
    if (id && seen.has(id)) break;
    if (id) seen.add(id);
    items.push(item);
    item = item.resolve().get('Next');
  }
  return items;
}

function linkOutlineSiblings(pdfDoc, parentRef, items, { open = true } = {}) {
  const parent = parentRef.resolve();
  items.forEach((ref, i) => {
    const it = ref.resolve();
    it.put('Parent', parentRef);
    if (i > 0) it.put('Prev', items[i - 1]);
    else it.delete('Prev');
    if (i < items.length - 1) it.put('Next', items[i + 1]);
    else it.delete('Next');
  });
  if (items.length === 0) {
    ['First', 'Last', 'Count'].forEach((k) => parent.delete(k));
    return;
  }
  parent.put('First', items[0]);
  parent.put('Last', items[items.length - 1]);
  const visible = items.reduce((sum, ref) => {
    const c = ref.resolve().get('Count');
    const n = c.isNumber() ? c.asNumber() : 0;
    return sum + 1 + Math.max(0, n);
  }, 0);
  parent.put('Count', open ? visible : -visible);
}

/** Tinggi tampil halaman dari kamusnya saja, tanpa memuat isi halaman. */
function pageHeightReader(pdfDoc) {
  const cache = new Map();
  const box = (obj, key) => {
    const b = obj.getInheritable(key);
    if (!b || b.isNull() || b.resolve().length < 4) return null;
    const v = [0, 1, 2, 3].map((i) => b.resolve().get(i).asNumber());
    return [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])];
  };
  return (index) => {
    if (cache.has(index)) return cache.get(index);
    let height = 792;
    try {
      const obj = pdfDoc.findPage(index);
      const media = box(obj, 'MediaBox') || [0, 0, 612, 792];
      const crop = box(obj, 'CropBox');
      let b = media;
      if (crop) {
        const r = [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])];
        if (r[2] > r[0] && r[3] > r[1]) b = r;
      }
      const rot = obj.getInheritable('Rotate');
      const turned = rot && rot.isNumber() && Math.round(rot.asNumber() / 90) % 2 !== 0;
      const unit = obj.get('UserUnit');
      height = (turned ? b[2] - b[0] : b[3] - b[1]) * (unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1);
    } catch {
      // halaman rusak: tinggi baku cukup untuk menentukan posisi gulir
    }
    cache.set(index, height);
    return height;
  };
}

/**
 * Tulis ulang daftar isi dari pohon [{ title, pageIndex, y?, uri?, open?, bold?, italic?, color?, children:[] }].
 * `y` = posisi tujuan ternormalisasi dari atas halaman (opsional; tanpa `y` tujuan berupa "muat halaman").
 * Butir hasil readOutline() membawa `src`: tujuan aslinya (posisi, zoom, aksi apa pun) dipertahankan utuh,
 * kecuali `retarget` bernilai true.
 */
function writeOutline(mupdf, pdfDoc, tree) {
  const root = getCatalog(pdfDoc);
  if (!Array.isArray(tree) || tree.length === 0) {
    root.delete('Outlines');
    const mode = root.get('PageMode');
    if (mode.isName() && mode.asName() === 'UseOutlines') root.delete('PageMode');
    return 0;
  }
  const total = pdfDoc.countPages();
  let count = 0;
  const build = (nodes, depth) =>
    nodes.map((node) => {
      count++;
      const dict = pdfDoc.newDictionary();
      dict.put('Title', pdfDoc.newString(String(node.title || '').trim() || 'Tanpa judul'));
      const old = node.src && !node.retarget ? outlineItemAt(pdfDoc, node.src) : null;
      if (old) {
        for (const key of ['Dest', 'A', 'SE']) {
          const value = old.get(key);
          if (!value.isNull()) dict.put(key, value);
        }
      } else if (node.uri) {
        const a = pdfDoc.newDictionary();
        a.put('S', pdfDoc.newName('URI'));
        a.put('URI', pdfDoc.newString(String(node.uri)));
        dict.put('A', a);
      } else {
        const idx = clamp(Math.trunc(finiteOr(node.pageIndex, 0)), 0, Math.max(0, total - 1));
        const dest = pdfDoc.newArray();
        dest.push(pdfDoc.findPage(idx));
        if (node.y !== undefined && node.y !== null) {
          const page = pdfDoc.loadPage(idx);
          const frame = getPageFrame(mupdf, page);
          const [ux, uy] = frame.userPoint(0, frame.height * (1 - normOr(node.y, 0)));
          destroyQuietly(page);
          dest.push(pdfDoc.newName('XYZ'));
          dest.push(+ux.toFixed(2));
          dest.push(+uy.toFixed(2));
          dest.push(pdfDoc.newNull());
        } else {
          dest.push(pdfDoc.newName('Fit'));
        }
        dict.put('Dest', dest);
      }
      const flags = (node.italic ? 1 : 0) | (node.bold ? 2 : 0);
      if (flags) dict.put('F', flags);
      if (node.color) {
        const c = pdfDoc.newArray();
        hexToRgb01(node.color).forEach((v) => c.push(v));
        dict.put('C', c);
      }
      const ref = pdfDoc.addObject(dict);
      if (Array.isArray(node.children) && node.children.length && depth < 60) {
        linkOutlineSiblings(pdfDoc, ref, build(node.children, depth + 1), { open: node.open !== false });
      }
      return ref;
    });
  const outlines = pdfDoc.newDictionary();
  outlines.put('Type', pdfDoc.newName('Outlines'));
  const ref = pdfDoc.addObject(outlines);
  linkOutlineSiblings(pdfDoc, ref, build(tree, 0));
  root.put('Outlines', ref);
  return count;
}

/** Kamus butir daftar isi berdasarkan nomor objeknya; null bila objek itu bukan (lagi) butir daftar isi. */
function outlineItemAt(pdfDoc, number) {
  try {
    const dict = pdfDoc.newIndirect(number).resolve();
    return dict.isDictionary() && !dict.get('Title').isNull() ? dict : null;
  } catch {
    return null;
  }
}

/** Baca daftar isi sebagai pohon dengan bentuk yang sama seperti masukan writeOutline(). */
function readOutline(pdfDoc) {
  let raw = [];
  try {
    raw = pdfDoc.loadOutline() || [];
  } catch {
    raw = [];
  }
  const heightOf = pageHeightReader(pdfDoc);
  // loadOutline() memberi judul & tujuan; kamus aslinya memberi nomor objek, warna, dan gaya huruf.
  const convert = (items, parent) => {
    if (!items?.length) return [];
    let dicts = [];
    try {
      dicts = parent ? outlineTopItems(parent) : [];
    } catch {
      dicts = [];
    }
    const paired = dicts.length === items.length;
    return items.map((it, k) => {
      const ref = paired ? dicts[k] : null;
      const dict = ref ? ref.resolve() : null;
      const uri = String(it.uri || '');
      const external = /^[a-z][a-z0-9+.-]*:/i.test(uri);
      const known = Number.isInteger(it.page) && it.page >= 0;
      const node = {
        title: String(it.title || '').trim() || 'Tanpa judul',
        pageIndex: known ? it.page : 0,
        open: it.open !== false,
        children: convert(it.down, dict),
      };
      if (external) node.uri = uri;
      else if (!known) node.broken = true;
      const at = /[?&]zoom=[^,&]*,[^,&]*,([-\d.]+)/.exec(uri);
      if (known && at && Number.isFinite(+at[1])) node.y = clamp(+at[1] / heightOf(it.page), 0, 1);
      if (ref?.isIndirect()) node.src = ref.asIndirect();
      const flags = dict?.get('F');
      if (flags?.isNumber()) {
        if (flags.asNumber() & 1) node.italic = true;
        if (flags.asNumber() & 2) node.bold = true;
      }
      const color = dict?.get('C');
      if (color && !color.isNull() && color.resolve().isArray() && color.resolve().length === 3) {
        const hex = rgb01ToHex([0, 1, 2].map((i) => color.resolve().get(i).asNumber()));
        if (hex !== '#000000') node.color = hex;
      }
      return node;
    });
  };
  const outlines = getCatalog(pdfDoc).get('Outlines');
  return convert(raw, outlines && !outlines.isNull() ? outlines.resolve() : null);
}

/** Bungkus seluruh daftar isi yang ada di bawah satu judul (dipakai saat menggabung file). */
function wrapOutlineUnderTitle(pdfDoc, title, pageIndex = 0) {
  const root = getCatalog(pdfDoc);
  const current = root.get('Outlines');
  const items = current && !current.isNull() ? outlineTopItems(current.resolve()) : [];
  const dict = pdfDoc.newDictionary();
  dict.put('Title', pdfDoc.newString(title));
  const dest = pdfDoc.newArray();
  dest.push(pdfDoc.findPage(pageIndex));
  dest.push(pdfDoc.newName('Fit'));
  dict.put('Dest', dest);
  const ref = pdfDoc.addObject(dict);
  if (items.length) linkOutlineSiblings(pdfDoc, ref, items, { open: false });
  const outlines = pdfDoc.newDictionary();
  outlines.put('Type', pdfDoc.newName('Outlines'));
  const outRef = pdfDoc.addObject(outlines);
  linkOutlineSiblings(pdfDoc, outRef, [ref]);
  root.put('Outlines', outRef);
}

// ============================================================================
// LAMPIRAN
// ============================================================================
const MIME_TYPES = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  xml: 'application/xml',
  json: 'application/json',
  html: 'text/html',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const mimeTypeOf = (fileName) => MIME_TYPES[path.extname(String(fileName)).slice(1).toLowerCase()] || 'application/octet-stream';

/** Tanggal PDF: D:20261216225000+07'00' */
function pdfDate(value = new Date()) {
  const d = new Date(value);
  const two = (n) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  const offset = -d.getTimezoneOffset();
  return `D:${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}${offset < 0 ? '-' : '+'}${two(offset / 60)}'${two(offset % 60)}'`;
}

/** Kebalikan pdfDate(); null bila tidak terbaca. */
function parsePdfDate(text) {
  const m = /^D?:?(\d{4})(\d\d)?(\d\d)?(\d\d)?(\d\d)?(\d\d)?(?:([Zz+-])(\d\d)?'?(\d\d)?)?/.exec(String(text || ''));
  if (!m) return null;
  const [, y, mo = '01', da = '01', h = '00', mi = '00', s = '00', sign, oh = '00', om = '00'] = m;
  const zone = !sign ? '' : /z/i.test(sign) ? 'Z' : `${sign}${oh}:${om}`;
  const date = new Date(`${y}-${mo}-${da}T${h}:${mi}:${s}${zone}`);
  return Number.isNaN(+date) ? null : date;
}

/**
 * Objek /Filespec dengan isi file di dalamnya; mengembalikan rujukannya.
 * PDFDocument.addEmbeddedFile() bawaan MuPDF tidak dipakai: ia meninggalkan operasi jurnal yang
 * tidak pernah ditutup, sehingga undo di sesi pembaca macet.
 */
function createFileSpec(pdfDoc, { name, bytes, mimeType = mimeTypeOf(name), createdAt = new Date(), modifiedAt = createdAt, description = '' }) {
  const params = pdfDoc.newDictionary();
  params.put('Size', bytes.length);
  params.put('CreationDate', pdfDoc.newString(pdfDate(createdAt)));
  params.put('ModDate', pdfDoc.newString(pdfDate(modifiedAt)));
  params.put('CheckSum', pdfDoc.newByteString(crypto.createHash('md5').update(bytes).digest()));
  const file = pdfDoc.newDictionary();
  file.put('Type', pdfDoc.newName('EmbeddedFile'));
  file.put('Subtype', pdfDoc.newName(mimeType));
  file.put('Params', params);
  const stream = pdfDoc.addStream(bytes, file);
  const ef = pdfDoc.newDictionary();
  ef.put('F', stream);
  ef.put('UF', stream);
  const spec = pdfDoc.newDictionary();
  spec.put('Type', pdfDoc.newName('Filespec'));
  spec.put('F', pdfDoc.newString(String(name)));
  spec.put('UF', pdfDoc.newString(String(name)));
  spec.put('EF', ef);
  if (description) spec.put('Desc', pdfDoc.newString(description));
  return pdfDoc.addObject(spec);
}

/** Keterangan lampiran dari /Filespec; `read()` mengambil isinya (null bila rusak atau hanya rujukan ke luar). */
function readFileSpec(ref) {
  const spec = ref.resolve();
  const text = (o) => (o && !o.isNull() && o.isString() ? o.asString() : '');
  const ef = spec.get('EF');
  const stream = !ef.isNull() ? [ef.get('UF'), ef.get('F')].find((o) => o && !o.isNull()) || null : null;
  const params = stream ? stream.get('Params') : null;
  const value = (key) => (params && !params.isNull() ? params.get(key) : null);
  const size = value('Size');
  const type = stream ? stream.get('Subtype') : null;
  const read = () => {
    if (!stream) return null;
    const buf = stream.readStream();
    const bytes = Buffer.from(buf.asUint8Array());
    destroyQuietly(buf);
    return bytes;
  };
  return {
    fileName: path.win32.basename(text(spec.get('UF')) || text(spec.get('F')) || 'lampiran'),
    mimeType: type && !type.isNull() && type.isName() ? type.asName() : '',
    description: text(spec.get('Desc')),
    size: size && !size.isNull() && size.isNumber() ? size.asNumber() : stream ? read().length : 0,
    createdAt: parsePdfDate(text(value('CreationDate')))?.toISOString() || null,
    modifiedAt: parsePdfDate(text(value('ModDate')))?.toISOString() || null,
    read,
  };
}

/** [{ start, style: 'D'|'R'|'r'|'A'|'a'|'', prefix, first }] dari /PageLabels. */
function readPageLabelRules(pdfDoc) {
  const rules = [];
  try {
    const visit = (node, depth) => {
      if (!node || node.isNull() || depth > 30) return;
      const n = node.resolve();
      const nums = n.get('Nums');
      if (nums.isArray()) {
        for (let i = 0; i + 1 < nums.length; i += 2) {
          const d = nums.get(i + 1).resolve();
          const s = d.get('S');
          const p = d.get('P');
          const st = d.get('St');
          rules.push({
            start: nums.get(i).asNumber(),
            style: s.isName() ? s.asName() : '',
            prefix: p.isString() ? p.asString() : '',
            first: st.isNumber() ? st.asNumber() : 1,
          });
        }
      }
      const kids = n.get('Kids');
      if (kids.isArray()) for (let i = 0; i < kids.length; i++) visit(kids.get(i), depth + 1);
    };
    visit(getCatalog(pdfDoc).get('PageLabels'), 0);
  } catch {
    return [];
  }
  return rules.sort((a, b) => a.start - b.start);
}

function writePageLabelRules(pdfDoc, rules) {
  const root = getCatalog(pdfDoc);
  if (!rules || rules.length === 0) {
    root.delete('PageLabels');
    return;
  }
  const list = [...rules].sort((a, b) => a.start - b.start);
  if (list[0].start !== 0) list.unshift({ start: 0, style: 'D', prefix: '', first: 1 });
  const nums = pdfDoc.newArray();
  for (const r of list) {
    const d = pdfDoc.newDictionary();
    if (r.style) d.put('S', pdfDoc.newName(r.style));
    if (r.prefix) d.put('P', pdfDoc.newString(r.prefix));
    if (r.first && r.first !== 1) d.put('St', r.first);
    nums.push(r.start);
    nums.push(d);
  }
  const labels = pdfDoc.newDictionary();
  labels.put('Nums', nums);
  root.put('PageLabels', pdfDoc.addObject(labels));
}

/**
 * Tambahkan SELURUH halaman `src` ke akhir `dst` beserta komentar, tautan, kolom formulir,
 * daftar isi, layer, lampiran, dan label halaman. Untuk sebagian halaman saja, panggil
 * `src.rearrangePages([...])` lebih dulu. `src` berubah dan harus dibuang setelahnya.
 *
 * @param {object} options
 * @param {string|null} options.bookmarkTitle  judul daftar isi yang membungkus isi file ini
 * @returns {{firstPage:number, pageCount:number, renamedFields:string[]}}
 */
function appendDocument(dst, src, { bookmarkTitle = null } = {}) {
  const firstPage = dst.countPages();
  const pageCount = src.countPages();
  if (pageCount === 0) return { firstPage, pageCount: 0, renamedFields: [] };

  resolveNamedDestinations(src);
  forEachPageObject(src, (page) => {
    page.delete('StructParents');
    const annots = page.get('Annots');
    if (annots && !annots.isNull()) {
      const arr = annots.resolve();
      for (let i = 0; i < arr.length; i++) {
        const a = arr.get(i).resolve();
        if (a.isDictionary()) a.delete('StructParent');
      }
    }
  });

  const map = dst.newGraftMap();
  try {
    const srcRoot = getCatalog(src);
    const dstRoot = getCatalog(dst);
    const srcLabels = readPageLabelRules(src);
    const dstLabels = readPageLabelRules(dst);

    // Seluruh pohon halaman disalin sekaligus: satu graft map menjaga semua rujukan silang tetap benar.
    const pages = map.graftObject(srcRoot.get('Pages'));
    const dstPages = dstRoot.get('Pages');
    pages.put('Parent', dstPages);
    dstPages.get('Kids').push(pages);
    dstPages.put('Count', firstPage + pageCount);

    // Kolom formulir
    const renamedFields = [];
    const srcForm = srcRoot.get('AcroForm');
    const srcFields = srcForm && !srcForm.isNull() ? srcForm.resolve().get('Fields') : null;
    if (srcFields && !srcFields.isNull() && srcFields.resolve().length > 0) {
      let form = dstRoot.get('AcroForm');
      if (!form || form.isNull()) {
        dstRoot.put('AcroForm', dst.addObject(dst.newDictionary()));
        form = dstRoot.get('AcroForm');
      }
      form = form.resolve();
      form.delete('XFA');
      if (form.get('Fields').isNull()) form.put('Fields', dst.newArray());
      const fields = form.get('Fields').resolve();
      const taken = new Set();
      for (let i = 0; i < fields.length; i++) {
        const t = fields.get(i).resolve().get('T');
        if (t.isString()) taken.add(t.asString());
      }
      const grafted = map.graftObject(srcFields).resolve();
      for (let i = 0; i < grafted.length; i++) {
        const ref = grafted.get(i);
        const f = ref.resolve();
        const t = f.get('T');
        if (t.isString() && taken.has(t.asString())) {
          const base = t.asString();
          let n = 2;
          while (taken.has(`${base}_${n}`)) n++;
          f.put('T', dst.newString(`${base}_${n}`));
          renamedFields.push(`${base} → ${base}_${n}`);
          taken.add(`${base}_${n}`);
        } else if (t.isString()) {
          taken.add(t.asString());
        }
        fields.push(ref);
      }
      const srcDr = srcForm.resolve().get('DR');
      if (srcDr && !srcDr.isNull()) {
        const dr = map.graftObject(srcDr).resolve();
        if (form.get('DR').isNull()) form.put('DR', dr);
        else {
          const target = form.get('DR').resolve();
          dr.forEach((sub, kind) => {
            const s = sub.resolve();
            if (!s.isDictionary()) return;
            if (target.get(kind).isNull()) target.put(kind, s);
            else {
              const t = target.get(kind).resolve();
              s.forEach((v, k) => {
                if (t.get(k).isNull()) t.put(k, v);
              });
            }
          });
        }
      }
      if (form.get('DA').isNull()) {
        const da = srcForm.resolve().get('DA');
        if (da.isString()) form.put('DA', dst.newString(da.asString()));
      }
    }

    // Daftar isi
    const srcOutline = srcRoot.get('Outlines');
    let topItems = [];
    if (srcOutline && !srcOutline.isNull() && !srcOutline.resolve().get('First').isNull()) {
      topItems = outlineTopItems(map.graftObject(srcOutline).resolve());
    }
    if (bookmarkTitle) {
      const dict = dst.newDictionary();
      dict.put('Title', dst.newString(bookmarkTitle));
      const dest = dst.newArray();
      dest.push(dst.findPage(firstPage));
      dest.push(dst.newName('Fit'));
      dict.put('Dest', dest);
      const ref = dst.addObject(dict);
      if (topItems.length) linkOutlineSiblings(dst, ref, topItems, { open: false });
      topItems = [ref];
    }
    if (topItems.length) {
      let outlines = dstRoot.get('Outlines');
      if (!outlines || outlines.isNull()) {
        const dict = dst.newDictionary();
        dict.put('Type', dst.newName('Outlines'));
        dstRoot.put('Outlines', dst.addObject(dict));
        outlines = dstRoot.get('Outlines');
      }
      linkOutlineSiblings(dst, outlines, [...outlineTopItems(outlines.resolve()), ...topItems]);
    }

    // Layer (Optional Content)
    const srcOc = srcRoot.get('OCProperties');
    if (srcOc && !srcOc.isNull()) {
      const oc = map.graftObject(srcOc).resolve();
      const dstOc = dstRoot.get('OCProperties');
      if (!dstOc || dstOc.isNull()) {
        dstRoot.put('OCProperties', oc);
      } else {
        const target = dstOc.resolve();
        const appendArray = (from, to, key) => {
          const list = from.get(key);
          if (!list || list.isNull() || !list.resolve().isArray()) return;
          if (to.get(key).isNull()) to.put(key, dst.newArray());
          const t = to.get(key).resolve();
          const l = list.resolve();
          for (let i = 0; i < l.length; i++) t.push(l.get(i));
        };
        appendArray(oc, target, 'OCGs');
        const sd = oc.get('D').resolve();
        const td = target.get('D').resolve();
        if (sd.isDictionary() && td.isDictionary()) ['ON', 'OFF', 'Order', 'RBGroups', 'Locked'].forEach((k) => appendArray(sd, td, k));
      }
    }

    // Lampiran
    let files = {};
    try {
      files = src.getEmbeddedFiles() || {};
    } catch {
      files = {};
    }
    const names = Object.keys(files);
    if (names.length) {
      const existing = new Set(Object.keys(dst.getEmbeddedFiles() || {}));
      for (const name of names) {
        let unique = name;
        for (let n = 2; existing.has(unique); n++) unique = `${name} (${n})`;
        existing.add(unique);
        dst.insertEmbeddedFile(unique, map.graftObject(files[name]));
      }
    }

    // Label halaman
    if (srcLabels.length || dstLabels.length) {
      const base = dstLabels.length ? dstLabels : [{ start: 0, style: 'D', prefix: '', first: 1 }];
      const extra = srcLabels.length ? srcLabels : [{ start: 0, style: 'D', prefix: '', first: 1 }];
      writePageLabelRules(dst, [...base.filter((r) => r.start < firstPage), ...extra.map((r) => ({ ...r, start: r.start + firstPage }))]);
    }
    return { firstPage, pageCount, renamedFields };
  } finally {
    destroyQuietly(map);
  }
}

module.exports = {
  // mupdf & utilitas
  getMuPDF,
  awakeTimeout,
  destroyQuietly,
  clamp,
  finiteOr,
  normOr,
  num,
  hexToRgb01,
  rgb01ToHex,
  parsePageRange,
  // file
  safeFileName,
  buildUniquePath,
  resolveSavePath,
  siblingPath,
  writeFileAtomically,
  // dokumen
  PdfOpenError,
  readPdfFile,
  openAuthenticatedPdf,
  openPdfBytes,
  healPageTree,
  lostPages,
  failure,
  getCatalog,
  isEncrypted,
  hasDigitalSignatures,
  serializePdf,
  savePdfDocument,
  SIGNED_KEPT_WARNING,
  SIGNED_BROKEN_WARNING,
  SCAN_PATCH_KEY,
  // halaman
  getPageFrame,
  emptySignatures,
  drawPage,
  pageDisplayList,
  pagePixmap,
  boundedScale,
  ensurePageResources,
  addPageResource,
  addOpacityState,
  appendOverlayStream,
  // teks & gambar
  winAnsiLiteral,
  createTextPainter,
  decodeText,
  decodeWindows1252,
  decodeDataUrl,
  imageOps,
  // struktur
  forEachPageObject,
  resolveNamedDestinations,
  writeOutline,
  readOutline,
  wrapOutlineUnderTitle,
  readPageLabelRules,
  writePageLabelRules,
  mimeTypeOf,
  pdfDate,
  parsePdfDate,
  createFileSpec,
  readFileSpec,
  appendDocument,
};
