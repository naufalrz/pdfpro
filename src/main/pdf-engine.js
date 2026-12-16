const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');

let mupdfPromise = null;

async function getMuPDF() {
  if (!mupdfPromise) {
    mupdfPromise = import('mupdf').then((mod) => {
      const lib = mod.default || mod;
      if (typeof lib.setLog === 'function') {
        lib.setLog({ error() {}, warning() {} });
      }
      return lib;
    });
  }
  return mupdfPromise;
}

function destroyQuietly(...objs) {
  for (const obj of objs) {
    if (obj && typeof obj.destroy === 'function') {
      try {
        obj.destroy();
      } catch {
        // Ignore already-freed WASM pointers
      }
    }
  }
}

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

function renderPageToDataUrl(mupdf, doc, pageIndex = 0, targetScale = 1.0, maxEdgePx = 420) {
  let page = null;
  let pixmap = null;
  try {
    const pageCount = doc.countPages();
    if (pageCount <= 0) return null;
    const clampedIndex = Math.max(0, Math.min(pageIndex, pageCount - 1));
    page = doc.loadPage(clampedIndex);
    const bounds = page.getBounds();
    const width = Math.max(1, bounds[2] - bounds[0]);
    const height = Math.max(1, bounds[3] - bounds[1]);

    let scale = targetScale;
    if (maxEdgePx) {
      const longest = Math.max(width, height);
      const fitScale = maxEdgePx / longest;
      scale = Math.min(scale, fitScale);
    }
    // Safety cap to prevent excessive WASM memory on huge CAD/poster PDFs
    const maxAllowedScale = 2400 / Math.max(width, height);
    scale = Math.max(0.15, Math.min(scale, maxAllowedScale));

    const matrix = mupdf.Matrix.scale(scale, scale);
    pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
    const pngBytes = pixmap.asPNG();
    return `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;
  } catch {
    return null;
  } finally {
    destroyQuietly(pixmap, page);
  }
}

function analyzePdfBytes(mupdf, bytes, { filePath = '', fileSize = bytes.length, testPassword = '', includePreview = true, expectedPageCount = null } = {}) {
  const fileName = filePath ? path.basename(filePath) : 'document.pdf';
  let baseDoc = null;
  let trailer = null;
  let encryptObj = null;

  try {
    baseDoc = mupdf.Document.openDocument(bytes, 'application/pdf');
    if (!baseDoc || !baseDoc.isPDF()) {
      return {
        ok: false,
        filePath,
        fileName,
        fileSize,
        verdict: 'invalid',
        verdictTitle: 'File Bukan PDF Valid',
        verdictSummary: 'Struktur dokumen PDF tidak dikenali atau file rusak.',
        error: 'File bukan dokumen PDF yang valid atau rusak.',
        checks: [
          {
            label: 'Struktur PDF Valid',
            status: 'fail',
            detail: 'File gagal dibuka sebagai dokumen PDF.',
          },
        ],
      };
    }

    const pdfDoc = baseDoc.asPDF();
    const needsUserPassword = Boolean(pdfDoc.needsPassword());
    const encryptionRaw = pdfDoc.getMetaData('encryption') || 'None';
    const formatRaw = pdfDoc.getMetaData('format') || '';
    const pdfVersion = parsePdfVersion(formatRaw);

    trailer = pdfDoc.getTrailer();
    encryptObj = trailer ? trailer.get('Encrypt') : null;
    const hasEncryptDict = Boolean(encryptObj && !encryptObj.isNull());
    const isEncrypted = hasEncryptDict || needsUserPassword || (encryptionRaw !== 'None' && encryptionRaw !== '');
    const hasOwnerRestrictionsOnly = isEncrypted && !needsUserPassword;
    const encryptionMethod = isEncrypted ? formatEncryptionLabel(encryptionRaw) : 'Tidak Terenkripsi';

    let authenticatedWithTestPassword = false;
    if (needsUserPassword && testPassword) {
      const authCode = pdfDoc.authenticatePassword(testPassword);
      authenticatedWithTestPassword = authCode !== 0;
    }

    const canReadContent = !needsUserPassword || authenticatedWithTestPassword;
    const permissions = canReadContent
      ? readPermissions(pdfDoc)
      : {
          print: false,
          printHighQuality: false,
          copy: false,
          edit: false,
          annotate: false,
          fillForms: false,
          assemble: false,
          accessibility: false,
        };

    const allCorePermsOpen =
      permissions.print &&
      permissions.copy &&
      permissions.edit &&
      permissions.annotate &&
      permissions.fillForms;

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

    // Build 6-point verification audit
    const checks = [
      {
        label: '1. Struktur PDF Valid',
        status: 'pass',
        detail: `Dokumen terbaca normal (${formatRaw || 'PDF'}${pdfDoc.wasRepaired() ? ', diperbaiki otomatis' : ''}).`,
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
        status: hasEncryptDict || isEncrypted ? (needsUserPassword ? 'fail' : 'warn') : 'pass',
        detail:
          hasEncryptDict || isEncrypted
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
        status: !canReadContent
          ? 'fail'
          : pageCount > 0 && (!includePreview || Boolean(previewDataUrl))
          ? 'pass'
          : 'warn',
        detail: !canReadContent
          ? 'Halaman terenkripsi dan tidak bisa dirender tanpa password.'
          : expectedPageCount !== null && pageCount !== expectedPageCount
          ? `Jumlah halaman berubah (${pageCount} vs asal ${expectedPageCount}).`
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
      filePath,
      fileName,
      fileSize,
      pdfVersion,
      encryptionRaw,
      encryptionMethod,
      hasEncryptDict,
      isEncrypted,
      needsUserPassword,
      hasOwnerRestrictionsOnly,
      authenticatedWithTestPassword,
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
    return {
      ok: false,
      filePath,
      fileName,
      fileSize,
      verdict: 'invalid',
      verdictTitle: 'Gagal Membaca PDF',
      verdictSummary: 'File rusak, tidak lengkap, atau bukan dokumen PDF yang valid.',
      error: `Gagal membuka PDF: ${err?.message || 'Format tidak valid'}`,
      checks: [
        {
          label: '1. Struktur PDF Valid',
          status: 'fail',
          detail: err?.message || 'Parser PDF gagal membaca dokumen.',
        },
      ],
    };
  } finally {
    destroyQuietly(encryptObj, trailer, baseDoc);
  }
}

async function inspectPdf(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, filePath, error: 'File tidak ditemukan di disk.' };
  }
  const mupdf = await getMuPDF();
  const bytes = fs.readFileSync(filePath);
  return analyzePdfBytes(mupdf, bytes, { filePath, fileSize: bytes.length, includePreview: true });
}

async function verifyPdf(filePath, testPassword = '') {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, filePath, error: 'File tidak ditemukan di disk.' };
  }
  const mupdf = await getMuPDF();
  const bytes = fs.readFileSync(filePath);
  return analyzePdfBytes(mupdf, bytes, {
    filePath,
    fileSize: bytes.length,
    testPassword,
    includePreview: true,
  });
}

async function renderPagePreview({ filePath, password = '', pageIndex = 0, scale = 1.4 }) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'File tidak ditemukan.' };
  }
  const mupdf = await getMuPDF();
  const bytes = fs.readFileSync(filePath);
  let doc = null;
  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf');
    if (!doc || !doc.isPDF()) return { ok: false, error: 'Bukan file PDF valid.' };
    if (doc.needsPassword()) {
      if (!password || doc.authenticatePassword(password) === 0) {
        return { ok: false, error: 'Dokumen memerlukan password yang benar untuk merender halaman.' };
      }
    }
    const clampedScale = Math.max(0.5, Math.min(Number(scale) || 1.4, 3.0));
    const dataUrl = renderPageToDataUrl(mupdf, doc, pageIndex, clampedScale, null);
    if (!dataUrl) return { ok: false, error: 'Gagal merender halaman.' };
    let widthPt = 595;
    let heightPt = 842;
    let p = null;
    try {
      p = doc.loadPage(Math.max(0, Math.min(pageIndex, doc.countPages() - 1)));
      const b = p.getBounds();
      widthPt = Math.max(1, b[2] - b[0]);
      heightPt = Math.max(1, b[3] - b[1]);
    } finally {
      destroyQuietly(p);
    }
    return { ok: true, dataUrl, pageCount: doc.countPages(), widthPt, heightPt };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal merender halaman.' };
  } finally {
    destroyQuietly(doc);
  }
}

function buildUniqueOutputPath(sourceFilePath, outputDir, suffix = '_unlocked') {
  const dir = outputDir || path.dirname(sourceFilePath);
  const ext = path.extname(sourceFilePath) || '.pdf';
  const baseName = path.basename(sourceFilePath, ext);
  const cleanBase = baseName.endsWith(suffix) ? baseName : `${baseName}${suffix}`;

  let candidate = path.join(dir, `${cleanBase}${ext}`);
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${cleanBase} (${counter})${ext}`);
    counter++;
  }
  return candidate;
}

function buildUniqueZipEntryName(sourceFilePath, usedNames, suffix = '_unlocked') {
  const ext = path.extname(sourceFilePath) || '.pdf';
  const baseName = path.basename(sourceFilePath, ext);
  const cleanBase = baseName.endsWith(suffix) ? baseName : `${baseName}${suffix}`;

  let candidate = `${cleanBase}${ext}`;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${cleanBase} (${counter})${ext}`;
    counter++;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

async function decryptPdfToBuffer(filePath, password = '') {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'File sumber tidak ditemukan.' };
  }

  const mupdf = await getMuPDF();
  const inputBytes = fs.readFileSync(filePath);
  let doc = null;
  let savedBuffer = null;

  try {
    doc = mupdf.Document.openDocument(inputBytes, 'application/pdf');
    if (!doc || !doc.isPDF()) {
      return { ok: false, error: 'File bukan dokumen PDF yang valid.' };
    }

    const pdfDoc = doc.asPDF();
    if (pdfDoc.needsPassword()) {
      if (!password) {
        return { ok: false, error: 'Password diperlukan untuk membuka PDF ini.' };
      }
      const authResult = pdfDoc.authenticatePassword(password);
      if (authResult === 0) {
        return { ok: false, error: 'Password salah. Periksa kembali huruf besar/kecil atau karakter.' };
      }
    }

    const originalPageCount = pdfDoc.countPages();

    // Lossless decryption: strips /Encrypt dictionary & all restrictions while preserving vector text, fonts, links, bookmarks
    savedBuffer = pdfDoc.saveToBuffer('encrypt=none,garbage=2,compress');
    const outputBytes = Buffer.from(savedBuffer.asUint8Array());

    // Immediately verify the decrypted output bytes!
    const verification = analyzePdfBytes(mupdf, outputBytes, {
      filePath,
      fileSize: outputBytes.length,
      includePreview: true,
      expectedPageCount: originalPageCount,
    });

    if (!verification.ok || verification.needsUserPassword || verification.isEncrypted) {
      return {
        ok: false,
        error: 'Verifikasi gagal: PDF hasil masih terdeteksi memiliki proteksi.',
      };
    }

    return {
      ok: true,
      outputBytes,
      outputSize: outputBytes.length,
      pageCount: originalPageCount,
      verification,
    };
  } catch (err) {
    return {
      ok: false,
      error: `Gagal memproses PDF: ${err?.message || 'Kesalahan tidak diketahui'}`,
    };
  } finally {
    destroyQuietly(savedBuffer, doc);
  }
}

async function unlockSinglePdf({ filePath, password = '', outputMode = 'same', outputDir = null, suffix = '_unlocked' }) {
  const decrypted = await decryptPdfToBuffer(filePath, password);
  if (!decrypted.ok) {
    return decrypted;
  }

  const targetDir = outputMode === 'folder' && outputDir ? outputDir : path.dirname(filePath);
  fs.mkdirSync(targetDir, { recursive: true });
  const outputPath = buildUniqueOutputPath(filePath, targetDir, suffix);
  fs.writeFileSync(outputPath, decrypted.outputBytes);

  return {
    ok: true,
    outputPath,
    outputFileName: path.basename(outputPath),
    outputSize: decrypted.outputSize,
    pageCount: decrypted.pageCount,
    verification: {
      ...decrypted.verification,
      filePath: outputPath,
      fileName: path.basename(outputPath),
    },
  };
}

async function unlockBatchPdfs(
  { items = [], globalPassword = '', outputMode = 'same', outputDir = null, zipPath = null, suffix = '_unlocked' },
  onProgress = null
) {
  const total = items.length;
  const results = [];
  const zip = outputMode === 'zip' ? new JSZip() : null;
  const usedZipNames = new Set();
  let zipEntryCount = 0;

  if (outputMode === 'folder' && outputDir) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  for (let i = 0; i < total; i++) {
    const item = items[i];
    const effectivePassword = item.password || globalPassword || '';
    const fileName = path.basename(item.filePath || '');

    if (typeof onProgress === 'function') {
      onProgress({
        completed: i,
        total,
        currentId: item.id,
        stage: `Memproses (${i + 1}/${total}): ${fileName}`,
      });
    }

    const decrypted = await decryptPdfToBuffer(item.filePath, effectivePassword);
    if (!decrypted.ok) {
      results.push({
        id: item.id,
        filePath: item.filePath,
        ok: false,
        error: decrypted.error,
      });
      continue;
    }

    if (outputMode === 'zip' && zip) {
      const entryName = buildUniqueZipEntryName(item.filePath, usedZipNames, suffix);
      zip.file(entryName, decrypted.outputBytes);
      zipEntryCount++;
      results.push({
        id: item.id,
        filePath: item.filePath,
        ok: true,
        outputPath: zipPath,
        outputFileName: entryName,
        outputSize: decrypted.outputSize,
        pageCount: decrypted.pageCount,
        verification: decrypted.verification,
      });
    } else {
      const targetDir = outputMode === 'folder' && outputDir ? outputDir : path.dirname(item.filePath);
      fs.mkdirSync(targetDir, { recursive: true });
      const outputPath = buildUniqueOutputPath(item.filePath, targetDir, suffix);
      fs.writeFileSync(outputPath, decrypted.outputBytes);
      results.push({
        id: item.id,
        filePath: item.filePath,
        ok: true,
        outputPath,
        outputFileName: path.basename(outputPath),
        outputSize: decrypted.outputSize,
        pageCount: decrypted.pageCount,
        verification: {
          ...decrypted.verification,
          filePath: outputPath,
          fileName: path.basename(outputPath),
        },
      });
    }
  }

  let zipSize = 0;
  if (outputMode === 'zip' && zip && zipPath && zipEntryCount > 0) {
    if (typeof onProgress === 'function') {
      onProgress({
        completed: total,
        total,
        stage: `Mengemas ${zipEntryCount} PDF ke dalam arsip ZIP...`,
      });
    }
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    const zipBuffer = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 },
    });
    fs.writeFileSync(zipPath, zipBuffer);
    zipSize = zipBuffer.length;
  }

  if (typeof onProgress === 'function') {
    onProgress({
      completed: total,
      total,
      stage: 'Selesai',
    });
  }

  return {
    ok: results.some((r) => r.ok),
    results,
    zipPath: outputMode === 'zip' && zipEntryCount > 0 ? zipPath : null,
    zipSize,
  };
}

module.exports = {
  inspectPdf,
  verifyPdf,
  renderPagePreview,
  decryptPdfToBuffer,
  unlockSinglePdf,
  unlockBatchPdfs,
};
