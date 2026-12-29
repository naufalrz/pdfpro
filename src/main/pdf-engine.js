// ============================================================================
// PDF ENGINE — periksa status kunci, pratinjau halaman, dan buka kunci (satu file atau massal).
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const core = require('./pdf-core');
const { DiskSource, MAX_SIZE } = require('./disk-source');

const { getMuPDF, destroyQuietly } = core;

// ============================================================================
// 1. KESALAHAN & PEMBACAAN FILE
// ============================================================================
class EngineError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Pesan mentah MuPDF/Node berbahasa Inggris tidak pernah diteruskan ke pengguna. */
function describeError(err, fallback) {
  if (err instanceof EngineError || err instanceof core.PdfOpenError) return { error: err.message, code: err.code };
  core.reportError('pdf-engine', err);
  const raw = `${err?.code || ''} ${err?.message || err || ''}`;
  if (/ENOSPC/.test(raw)) return { error: 'Ruang penyimpanan penuh. File tidak disimpan.', code: 'DISK_FULL' };
  if (/EACCES|EPERM|EBUSY|EROFS/.test(raw)) {
    return { error: 'Folder atau file tujuan tidak bisa ditulis. Tutup file yang sedang terbuka, atau pilih folder lain.', code: 'WRITE_FAILED' };
  }
  if (/ENOENT|ENOTDIR|EEXIST/.test(raw)) return { error: 'Folder tujuan tidak ditemukan, atau yang dipilih bukan folder.', code: 'WRITE_FAILED' };
  if (core.isOutOfMemory(err) || /memory|allocation/i.test(raw)) {
    return { error: 'Memori tidak cukup untuk membuka dokumen sebesar ini. Tutup dokumen lain lalu coba lagi.', code: 'OUT_OF_MEMORY' };
  }
  return { error: fallback, code: 'FAILED' };
}

function readSource(filePath, read = fs.readFileSync) {
  if (!filePath || !fs.existsSync(filePath)) throw new EngineError('NOT_FOUND', 'File tidak ditemukan di disk.');
  try {
    return read(filePath);
  } catch (err) {
    if (err?.code === 'EISDIR') throw new EngineError('INVALID', 'Yang dipilih adalah folder, bukan file PDF.');
    if (err?.code === 'ERR_FS_FILE_TOO_LARGE') throw new EngineError('OUT_OF_MEMORY', 'File lebih besar dari 2 GB dan tidak bisa diproses.');
    if (core.isOutOfMemory(err)) throw err; // pesannya dari describeError()
    throw new EngineError('INVALID', 'File tidak bisa dibaca karena terkunci aplikasi lain atau Anda tidak punya izin.');
  }
}

/** Untuk pekerjaan yang hanya membaca: filenya tidak disalin seluruhnya ke memori. `work` menerima { stream, size }. */
async function withSource(filePath, work) {
  const source = readSource(filePath, (name) => new DiskSource(name));
  let stream = null;
  try {
    if (source.stat.size > MAX_SIZE) throw new EngineError('TOO_LARGE', 'File lebih besar dari 2 GB dan tidak bisa diproses.');
    const mupdf = await getMuPDF();
    stream = new mupdf.Stream(source);
    const result = await work(mupdf, { stream, size: source.stat.size });
    core.confirmRead(source);
    return result;
  } finally {
    destroyQuietly(stream);
    source.close();
  }
}

/** Tulis file hasil; pesan Indonesia dari modul inti diteruskan apa adanya. */
function writeOutput(targetPath, bytes) {
  try {
    core.writeFileAtomically(targetPath, bytes);
  } catch (err) {
    if (typeof err?.code === 'string') throw err;
    throw new EngineError('WRITE_FAILED', err.message);
  }
}

/** Password dicoba apa adanya, lalu dalam bentuk Unicode gabungan (papan ketik tertentu mengirim huruf beraksen terurai). */
function authenticate(pdfDoc, password) {
  const raw = String(password ?? '');
  for (const candidate of new Set([raw, raw.normalize('NFC'), raw.normalize('NFKC')])) {
    const result = pdfDoc.authenticatePassword(candidate);
    if (result) return result;
  }
  return 0;
}

// ============================================================================
// 2. ANALISIS STATUS KUNCI
// ============================================================================
function formatEncryptionLabel(raw) {
  if (!raw || raw === 'None') return 'Tidak Terenkripsi';
  const str = String(raw);
  if (/256-bit AES/i.test(str)) {
    const rev = str.match(/R(\d)/i)?.[1];
    return rev ? `AES-256 (R${rev})` : 'AES-256';
  }
  if (/128-bit AES/i.test(str)) return 'AES-128';
  if (/128-bit RC4/i.test(str)) return 'RC4-128';
  if (/40-bit RC4/i.test(str)) return 'RC4-40';
  return str;
}

function parsePdfVersion(formatStr) {
  if (!formatStr) return null;
  const match = String(formatStr).match(/PDF\s*([\d.]+)/i);
  return match ? match[1] : String(formatStr);
}

function readPermissions(doc) {
  const check = (perm) => {
    try {
      return Boolean(doc.hasPermission(perm));
    } catch {
      return false;
    }
  };

  return {
    print: check('print'),
    printHighQuality: check('print-hq'),
    copy: check('copy'),
    edit: check('edit'),
    annotate: check('annotate'),
    fillForms: check('form'),
    assemble: check('assemble'),
    accessibility: check('accessibility'),
  };
}

const NO_PERMISSIONS = Object.freeze({
  print: false, printHighQuality: false, copy: false, edit: false, annotate: false, fillForms: false, assemble: false, accessibility: false,
});

function renderPageToDataUrl(mupdf, doc, pageIndex = 0, targetScale = 1.0, maxEdgePx = 420) {
  let page = null;
  let pixmap = null;
  try {
    const pageCount = doc.countPages();
    if (pageCount <= 0) return null;
    page = doc.loadPage(core.clamp(Math.trunc(core.finiteOr(pageIndex, 0)), 0, pageCount - 1));
    const bounds = page.getBounds();
    const longest = Math.max(1, bounds[2] - bounds[0], bounds[3] - bounds[1]);
    let scale = maxEdgePx ? Math.min(targetScale, maxEdgePx / longest) : targetScale;
    // Batas 2400 piksel mencegah memori WASM habis pada gambar teknik dan poster; batas bawah menjaga tetap ada yang terlihat.
    scale = Math.max(8 / longest, Math.min(scale, 2400 / longest));
    pixmap = core.pagePixmap(mupdf, page, mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB);
    return `data:image/png;base64,${Buffer.from(pixmap.asPNG()).toString('base64')}`;
  } catch {
    return null;
  } finally {
    destroyQuietly(pixmap, page);
  }
}

function invalidReport({ filePath, fileName, fileSize }, title, summary, error, detail, code = 'INVALID') {
  return {
    ok: false,
    code,
    filePath,
    fileName,
    fileSize,
    verdict: 'invalid',
    verdictTitle: title,
    verdictSummary: summary,
    error,
    checks: [{ label: '1. Struktur PDF Valid', status: 'fail', detail }],
  };
}

/** @param bytes isi filenya, atau Stream MuPDF (`fileSize` lalu harus disebut) */
function analyzePdfBytes(mupdf, bytes, { filePath = '', fileSize = bytes.length, testPassword = '', includePreview = true, expectedPageCount = null } = {}) {
  const fileName = filePath ? path.basename(filePath) : 'document.pdf';
  const file = { filePath, fileName, fileSize };
  let baseDoc = null;

  try {
    try {
      baseDoc = mupdf.Document.openDocument(bytes, 'application/pdf');
    } catch (err) {
      if (core.isOutOfMemory(err)) throw err; // bukan bukti bahwa filenya rusak
      baseDoc = null;
    }
    if (!baseDoc || !baseDoc.isPDF()) {
      return invalidReport(
        file,
        'File Bukan PDF Valid',
        'Struktur dokumen PDF tidak dikenali atau file rusak.',
        'File bukan dokumen PDF yang valid atau rusak.',
        'File gagal dibuka sebagai dokumen PDF.'
      );
    }

    const pdfDoc = baseDoc.asPDF();
    const needsUserPassword = Boolean(pdfDoc.needsPassword());
    const encryptionRaw = pdfDoc.getMetaData('encryption') || 'None';
    const formatRaw = pdfDoc.getMetaData('format') || '';
    const pdfVersion = parsePdfVersion(formatRaw);

    const hasEncryptDict = core.isEncrypted(pdfDoc);
    const isEncrypted = hasEncryptDict || needsUserPassword || (encryptionRaw !== 'None' && encryptionRaw !== '');
    const hasOwnerRestrictionsOnly = isEncrypted && !needsUserPassword;
    const encryptionMethod = isEncrypted ? formatEncryptionLabel(encryptionRaw) : 'Tidak Terenkripsi';

    const authenticatedWithTestPassword = Boolean(needsUserPassword && testPassword && authenticate(pdfDoc, testPassword));
    const canReadContent = !needsUserPassword || authenticatedWithTestPassword;
    if (canReadContent) core.healPageTree(pdfDoc);
    const permissions = canReadContent ? readPermissions(pdfDoc) : { ...NO_PERMISSIONS };
    const allCorePermsOpen = permissions.print && permissions.copy && permissions.edit && permissions.annotate && permissions.fillForms;

    let pageCount = null;
    let previewDataUrl = null;
    let metadata = {};

    if (canReadContent) {
      pageCount = pdfDoc.countPages();
      metadata = {
        title: pdfDoc.getMetaData('info:Title') || '',
        author: pdfDoc.getMetaData('info:Author') || '',
        subject: pdfDoc.getMetaData('info:Subject') || '',
        keywords: pdfDoc.getMetaData('info:Keywords') || '',
        creator: pdfDoc.getMetaData('info:Creator') || '',
        producer: pdfDoc.getMetaData('info:Producer') || '',
      };
      if (includePreview && pageCount > 0) {
        previewDataUrl = renderPageToDataUrl(mupdf, pdfDoc, 0, 1.2, 460);
      }
    }
    const repaired = Boolean(pdfDoc.wasRepaired());
    const pageCountChanged = canReadContent && expectedPageCount !== null && pageCount !== expectedPageCount;

    // Audit 6 poin yang ditampilkan di layar verifikasi
    const checks = [
      {
        label: '1. Struktur PDF Valid',
        status: 'pass',
        detail: `Dokumen terbaca normal (${formatRaw || 'PDF'}${repaired ? ', diperbaiki otomatis' : ''}).`,
      },
      {
        label: '2. Password Buka (User Password)',
        status: needsUserPassword ? 'fail' : 'pass',
        detail: needsUserPassword
          ? 'PDF masih meminta password saat dibuka.'
          : 'Tidak memerlukan password untuk membuka dokumen.',
      },
      {
        label: '3. Kamus Enkripsi (/Encrypt)',
        status: isEncrypted ? (needsUserPassword ? 'fail' : 'warn') : 'pass',
        detail: isEncrypted
          ? `Masih terdapat enkripsi aktif: ${encryptionMethod}.`
          : 'Kamus /Encrypt tidak ditemukan — file 100% tidak terenkripsi.',
      },
      {
        label: '4. Izin Dokumen (Cetak, Salin, Edit)',
        status: !canReadContent ? 'fail' : allCorePermsOpen ? 'pass' : 'warn',
        detail: !canReadContent
          ? 'Tidak dapat diverifikasi karena dokumen masih terkunci password.'
          : allCorePermsOpen
          ? 'Semua izin utama (Cetak, Salin, Edit, Anotasi, Formulir) terbuka penuh.'
          : 'Sebagian izin dokumen dibatasi oleh Owner Password.',
      },
      {
        label: '5. Keterbacaan & Render Halaman',
        status: !canReadContent || pageCountChanged ? 'fail' : pageCount > 0 && (!includePreview || previewDataUrl) ? 'pass' : 'warn',
        detail: !canReadContent
          ? 'Halaman terenkripsi dan tidak bisa dirender tanpa password.'
          : pageCountChanged
          ? `Jumlah halaman berubah (${pageCount} vs asal ${expectedPageCount}).`
          : includePreview && !previewDataUrl
          ? `${pageCount} halaman terdeteksi, tetapi halaman pertama gagal dirender.`
          : `${pageCount} halaman terdeteksi dan halaman pertama berhasil dirender dengan bersih.`,
      },
      {
        label: '6. Integritas Metadata & Ukuran',
        status: fileSize > 0 ? 'pass' : 'fail',
        detail: `Ukuran ${fileSize.toLocaleString('id-ID')} byte${metadata.title ? ` • Judul: "${metadata.title}"` : ''}.`,
      },
    ];

    let verdict = 'clean';
    let verdictTitle = '100% BEBAS PASSWORD & ENKRIPSI';
    let verdictSummary = 'PDF ini dapat dibuka di perangkat apa saja tanpa password dan tanpa batasan izin.';

    if (needsUserPassword) {
      verdict = 'locked';
      verdictTitle = 'TERKUNCI PASSWORD BUKA';
      verdictSummary = `Dokumen dilindungi enkripsi ${encryptionMethod} dan memerlukan password untuk dibuka.`;
    } else if (isEncrypted || !allCorePermsOpen) {
      verdict = 'owner-only';
      verdictTitle = 'TERBATAS (KUNCI IZIN / OWNER PASSWORD)';
      verdictSummary = `PDF dapat dibuka tanpa password, namun masih memakai enkripsi ${encryptionMethod} dengan pembatasan izin. Dapat dihapus otomatis tanpa password.`;
    }

    return {
      ok: true,
      ...file,
      pdfVersion,
      encryptionRaw,
      encryptionMethod,
      hasEncryptDict,
      isEncrypted,
      needsUserPassword,
      hasOwnerRestrictionsOnly,
      authenticatedWithTestPassword,
      repaired,
      permissions,
      pageCount,
      metadata,
      previewDataUrl,
      checks,
      verdict,
      verdictTitle,
      verdictSummary,
    };
  } catch (err) {
    const { error, code } = describeError(err, 'Gagal membuka PDF: file rusak atau tidak lengkap.');
    if (code === 'OUT_OF_MEMORY') return invalidReport(file, 'Belum Bisa Diperiksa', error, error, 'Pemeriksaan berhenti karena memori tidak cukup.', code);
    return invalidReport(file, 'Gagal Membaca PDF', 'File rusak, tidak lengkap, atau bukan dokumen PDF yang valid.', error, 'Parser PDF gagal membaca dokumen.', code);
  } finally {
    destroyQuietly(baseDoc);
  }
}

async function inspectPdf(filePath) {
  return verifyPdf(filePath, '');
}

async function verifyPdf(filePath, testPassword = '') {
  try {
    return await withSource(filePath, (mupdf, { stream, size }) => analyzePdfBytes(mupdf, stream, { filePath, fileSize: size, testPassword }));
  } catch (err) {
    return { ok: false, filePath, ...describeError(err, 'Gagal memeriksa file PDF.') };
  }
}

async function renderPagePreview({ filePath, password = '', pageIndex = 0, scale = 1.4 } = {}) {
  let doc = null;
  try {
    const mupdf = await getMuPDF();
    doc = openForReading(mupdf, readSource(filePath), password);
    const pageCount = doc.countPages();
    if (pageCount <= 0) throw new EngineError('INVALID', 'Dokumen ini tidak memiliki halaman.');
    const index = core.clamp(Math.trunc(core.finiteOr(pageIndex, 0)), 0, pageCount - 1);
    const dataUrl = renderPageToDataUrl(mupdf, doc, index, core.clamp(core.finiteOr(scale, 1.4), 0.5, 3), null);
    if (!dataUrl) throw new EngineError('RENDER_FAILED', `Halaman ${index + 1} gagal dirender. Isi halaman itu mungkin rusak.`);
    const page = doc.loadPage(index);
    const b = page.getBounds();
    destroyQuietly(page);
    return { ok: true, dataUrl, pageCount, widthPt: Math.max(1, b[2] - b[0]), heightPt: Math.max(1, b[3] - b[1]) };
  } catch (err) {
    return { ok: false, ...describeError(err, 'Gagal merender halaman.') };
  } finally {
    destroyQuietly(doc);
  }
}

/** Buka byte PDF; password yang kurang atau salah dilaporkan dengan `code` agar UI bisa memintanya lagi. */
function openForReading(mupdf, bytes, password) {
  let doc = null;
  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf');
  } catch (err) {
    if (core.isOutOfMemory(err)) throw err;
    doc = null;
  }
  if (!doc || !doc.isPDF()) {
    destroyQuietly(doc);
    throw new EngineError('INVALID', 'File bukan dokumen PDF yang valid atau rusak berat.');
  }
  const pdfDoc = doc.asPDF();
  if (pdfDoc.needsPassword()) {
    const problem = !password
      ? new EngineError('PASSWORD_REQUIRED', 'Password diperlukan untuk membuka PDF ini.')
      : authenticate(pdfDoc, password)
      ? null
      : new EngineError('PASSWORD_WRONG', 'Password salah. Periksa kembali huruf besar/kecil atau karakter.');
    if (problem) {
      destroyQuietly(pdfDoc);
      throw problem;
    }
  }
  core.healPageTree(pdfDoc);
  return pdfDoc;
}

// ============================================================================
// 3. BUKA KUNCI
// ============================================================================
/** Ringkasan struktur untuk memastikan membuka kunci tidak menghilangkan apa pun. */
function structureOf(pdfDoc) {
  const count = (obj) => {
    if (!obj || obj.isNull()) return 0;
    const r = obj.resolve();
    return r.isArray() ? r.length : 0;
  };
  const keysOf = (tree) => {
    try {
      return Object.keys(pdfDoc.loadNameTree(tree) || {}).length;
    } catch {
      return 0;
    }
  };
  const root = core.getCatalog(pdfDoc);
  let annots = 0;
  let contents = 0;
  const drawn = new Set();
  core.forEachPageObject(pdfDoc, (page) => {
    annots += count(page.get('Annots'));
    const own = page.get('Contents');
    contents += own.isStream() ? 1 : count(own);
    const resources = page.getInheritable('Resources');
    if (!resources.isDictionary()) return;
    resources.get('XObject').forEach((ref) => {
      if (ref.isStream()) drawn.add(ref.asIndirect());
    });
  });
  const outlineSize = (items) => items.reduce((sum, it) => sum + 1 + outlineSize(it.children || []), 0);
  return JSON.stringify({
    halaman: pdfDoc.countPages(),
    'isi halaman': contents,
    gambar: drawn.size,
    anotasi: annots,
    'daftar isi': outlineSize(core.readOutline(pdfDoc)),
    formulir: count(root.get('AcroForm', 'Fields')),
    layer: count(root.get('OCProperties', 'OCGs')),
    lampiran: keysOf('EmbeddedFiles'),
    'tag aksesibilitas': root.get('StructTreeRoot').isNull() ? 0 : 1,
  });
}

/** Dekripsi tanpa mengubah isi. Hasil dibuka ulang dan dibandingkan dengan sumber sebelum dinyatakan berhasil. */
async function decryptPdfToBuffer(filePath, password = '') {
  let pdfDoc = null;
  let savedBuffer = null;
  let check = null;

  try {
    const mupdf = await getMuPDF();
    const source = readSource(filePath);
    pdfDoc = openForReading(mupdf, source, password);
    const pageCount = pdfDoc.countPages();
    if (pageCount <= 0) throw new EngineError('INVALID', 'Dokumen ini tidak memiliki halaman yang bisa dibaca.');
    const warnings = [];
    const repaired = pdfDoc.wasRepaired();
    if (repaired) warnings.push('Struktur file sumber rusak dan diperbaiki otomatis. Periksa kembali isi hasilnya, karena bagian yang rusak bisa hilang.');
    const wasEncrypted = core.isEncrypted(pdfDoc);
    if (!wasEncrypted) warnings.push('Dokumen ini memang tidak terkunci. Hasilnya salinan dengan isi yang sama.');
    // Menulis ulang file yang tidak terkunci tidak ada gunanya dan malah merusak tanda tangan digitalnya.
    const rewrite = wasEncrypted || repaired;
    if (rewrite && core.hasDigitalSignatures(pdfDoc)) warnings.push(core.SIGNED_BROKEN_WARNING);

    const before = structureOf(pdfDoc);
    let outputBytes = source;
    if (rewrite) {
      // Bukan garbage=2 ke atas: pada tingkat itu MuPDF bisa menulis gambar yang objeknya sedang dipegang JS tanpa isinya.
      savedBuffer = pdfDoc.saveToBuffer('encrypt=none,garbage=1,compress');
      outputBytes = Buffer.from(savedBuffer.asUint8Array());
    }
    destroyQuietly(savedBuffer, pdfDoc);
    savedBuffer = null;
    pdfDoc = null;

    const verification = analyzePdfBytes(mupdf, outputBytes, { filePath, expectedPageCount: pageCount });
    if (verification.code === 'OUT_OF_MEMORY') throw new EngineError(verification.code, verification.error);
    if (!verification.ok || verification.needsUserPassword || verification.isEncrypted) {
      throw new EngineError('VERIFY_FAILED', 'Verifikasi gagal: PDF hasil masih terdeteksi memiliki proteksi.');
    }
    check = openForReading(mupdf, outputBytes, '');
    if (structureOf(check) !== before) {
      throw new EngineError('VERIFY_FAILED', 'Verifikasi gagal: sebagian isi dokumen berubah saat kunci dibuka. File tidak disimpan.');
    }

    const result = { ok: true, outputBytes, outputSize: outputBytes.length, pageCount, wasEncrypted, verification };
    if (warnings.length) result.warnings = warnings;
    return result;
  } catch (err) {
    return { ok: false, ...describeError(err, 'Gagal memproses PDF. File mungkin rusak.') };
  } finally {
    destroyQuietly(check, savedBuffer, pdfDoc);
  }
}

/** "laporan.pdf" → "laporan_unlocked.pdf"; akhiran tidak digandakan bila sudah ada. */
function unlockedName(sourceFilePath, suffix = '_unlocked') {
  const ext = path.extname(sourceFilePath) || '.pdf';
  const baseName = path.basename(sourceFilePath, path.extname(sourceFilePath));
  return `${baseName.endsWith(suffix) ? baseName : `${baseName}${suffix}`}${ext}`;
}

function buildUniqueZipEntryName(sourceFilePath, usedNames, suffix) {
  const name = unlockedName(sourceFilePath, suffix);
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let n = 2; usedNames.has(candidate.toLowerCase()); n++) candidate = `${base} (${n})${ext}`;
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/** Simpan satu hasil dekripsi di samping sumbernya atau ke folder pilihan. */
function saveUnlocked(decrypted, { filePath, outputMode, outputDir, suffix }) {
  const targetDir = outputMode === 'folder' && outputDir ? outputDir : path.dirname(filePath);
  const outputPath = core.buildUniquePath(path.join(targetDir, unlockedName(filePath, suffix)));
  writeOutput(outputPath, decrypted.outputBytes);
  const outputFileName = path.basename(outputPath);
  const result = {
    ok: true,
    outputPath,
    outputFileName,
    outputSize: decrypted.outputSize,
    pageCount: decrypted.pageCount,
    wasEncrypted: decrypted.wasEncrypted,
    verification: { ...decrypted.verification, filePath: outputPath, fileName: outputFileName },
  };
  if (decrypted.warnings) result.warnings = decrypted.warnings;
  return result;
}

async function unlockSinglePdf({ filePath, password = '', outputMode = 'same', outputDir = null, suffix = '_unlocked' } = {}) {
  const decrypted = await decryptPdfToBuffer(filePath, password);
  if (!decrypted.ok) return decrypted;
  try {
    return saveUnlocked(decrypted, { filePath, outputMode, outputDir, suffix });
  } catch (err) {
    return { ok: false, ...describeError(err, 'Gagal menyimpan PDF hasil buka kunci.') };
  }
}

/** Satu file yang rusak, terkunci, atau gagal ditulis tidak menghentikan file lainnya. */
async function unlockBatchPdfs(
  { items = [], globalPassword = '', outputMode = 'same', outputDir = null, zipPath = null, suffix = '_unlocked' } = {},
  onProgress = null
) {
  const total = items.length;
  const results = [];
  const zip = outputMode === 'zip' ? new JSZip() : null;
  const usedZipNames = new Set();
  const report = (completed, stage, currentId) => {
    if (typeof onProgress !== 'function') return;
    onProgress({ completed, current: completed, total, stage, message: stage, ...(currentId !== undefined ? { currentId } : {}) });
  };
  if (total === 0) return { ok: false, code: 'NO_INPUT', error: 'Belum ada file PDF yang dipilih.', results, zipPath: null, zipSize: 0 };
  if (zip && !zipPath) return { ok: false, code: 'NO_OUTPUT', error: 'Lokasi file ZIP belum dipilih.', results, zipPath: null, zipSize: 0 };

  for (let i = 0; i < total; i++) {
    const item = items[i] || {};
    const source = item.filePath || '';
    report(i, `Memproses (${i + 1}/${total}): ${path.basename(source)}`, item.id);
    await new Promise((resolve) => setImmediate(resolve));

    const base = { id: item.id, filePath: item.filePath };
    let outcome;
    try {
      const decrypted = await decryptPdfToBuffer(source, item.password || globalPassword || '');
      if (!decrypted.ok) {
        outcome = { ok: false, error: decrypted.error, code: decrypted.code };
      } else if (zip) {
        const entryName = buildUniqueZipEntryName(source, usedZipNames, suffix);
        zip.file(entryName, decrypted.outputBytes);
        outcome = {
          ok: true, outputPath: zipPath, outputFileName: entryName, outputSize: decrypted.outputSize, pageCount: decrypted.pageCount,
          wasEncrypted: decrypted.wasEncrypted, verification: decrypted.verification, ...(decrypted.warnings ? { warnings: decrypted.warnings } : {}),
        };
      } else {
        outcome = saveUnlocked(decrypted, { filePath: source, outputMode, outputDir, suffix });
      }
    } catch (err) {
      outcome = { ok: false, ...describeError(err, 'Gagal memproses PDF. File mungkin rusak.') };
    }
    results.push({ ...base, ...outcome });
  }

  let zipSize = 0;
  if (zip && usedZipNames.size > 0) {
    report(total, `Mengemas ${usedZipNames.size} PDF ke dalam arsip ZIP...`);
    try {
      const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
      writeOutput(zipPath, zipBuffer);
      zipSize = zipBuffer.length;
    } catch (err) {
      // Tanpa arsip, tidak ada satu pun hasil yang sampai ke pengguna.
      const failure = describeError(err, 'Gagal membuat arsip ZIP.');
      return { ok: false, ...failure, results: results.map((r) => (r.ok ? { id: r.id, filePath: r.filePath, ok: false, ...failure } : r)), zipPath: null, zipSize: 0 };
    }
  }
  report(total, 'Selesai');

  const succeeded = results.filter((r) => r.ok).length;
  const response = { ok: succeeded > 0, results, succeeded, failed: total - succeeded, zipPath: zipSize > 0 ? zipPath : null, zipSize };
  if (!succeeded) response.error = total === 1 ? results[0].error : 'Tidak ada satu pun file yang berhasil dibuka. Lihat keterangan di tiap file.';
  return response;
}

module.exports = {
  inspectPdf,
  verifyPdf,
  renderPagePreview,
  decryptPdfToBuffer,
  unlockSinglePdf,
  unlockBatchPdfs,
  formatEncryptionLabel,
};
