const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const JSZip = require('jszip');
const baseEngine = require('./pdf-engine');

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
        // ignore
      }
    }
  }
}

function hexToRgb01(hex) {
  const clean = String(hex || '#1e293b').replace('#', '').trim();
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0');
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return [
    Number.isFinite(r) ? +(r / 255).toFixed(4) : 0.1,
    Number.isFinite(g) ? +(g / 255).toFixed(4) : 0.1,
    Number.isFinite(b) ? +(b / 255).toFixed(4) : 0.1,
  ];
}

function escapePdfLiteral(str) {
  // Replace non-ASCII safely for WinAnsi Helvetica fallback and escape PDF string special chars
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, (ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0xff ? `\\${code.toString(8).padStart(3, '0')}` : '?';
    })
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function parsePageRange(rangeText, totalPages) {
  if (!rangeText || !String(rangeText).trim()) {
    return Array.from({ length: totalPages }, (_, i) => i);
  }
  const indices = [];
  const parts = String(rangeText)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const part of parts) {
    if (part.includes('-')) {
      const [rawStart, rawEnd] = part.split('-').map((s) => s.trim().toLowerCase());
      const start = Math.max(1, parseInt(rawStart, 10) || 1);
      const end = rawEnd === 'end' || rawEnd === 'akhir' || !rawEnd ? totalPages : Math.min(totalPages, parseInt(rawEnd, 10) || totalPages);
      if (start <= end) {
        for (let p = start; p <= end; p++) indices.push(p - 1);
      } else {
        for (let p = start; p >= end; p--) indices.push(p - 1);
      }
    } else {
      const p = parseInt(part, 10);
      if (Number.isInteger(p) && p >= 1 && p <= totalPages) {
        indices.push(p - 1);
      }
    }
  }
  return indices;
}

function buildUniquePath(targetPath) {
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  fs.mkdirSync(dir, { recursive: true });
  let candidate = targetPath;
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${counter})${ext}`);
    counter++;
  }
  return candidate;
}

function resolveSavePath(explicitOutputPath, fallbackAutoPath) {
  if (explicitOutputPath) {
    fs.mkdirSync(path.dirname(explicitOutputPath), { recursive: true });
    return explicitOutputPath;
  }
  return buildUniquePath(fallbackAutoPath);
}

function openAuthenticatedPdf(mupdf, filePath, password = '') {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('File PDF tidak ditemukan.');
  }
  const bytes = fs.readFileSync(filePath);
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
  if (!doc || !doc.isPDF()) {
    destroyQuietly(doc);
    throw new Error('File bukan dokumen PDF yang valid.');
  }
  const pdfDoc = doc.asPDF();
  if (pdfDoc.needsPassword()) {
    if (!password || pdfDoc.authenticatePassword(password) === 0) {
      destroyQuietly(pdfDoc);
      throw new Error('Dokumen terkunci password. Masukkan password yang benar.');
    }
  }
  return { pdfDoc, inputSize: bytes.length };
}

function ensurePageResources(pdfDoc, pageObj) {
  let res = pageObj.get('Resources');
  if (!res || res.isNull()) {
    const inherited = pageObj.getInheritable('Resources');
    if (inherited && !inherited.isNull()) {
      res = inherited.resolve();
      // Clone shallow dictionary so mutating doesn't unexpectedly share with sibling pages
      const cloned = pdfDoc.newDictionary();
      res.forEach((val, key) => cloned.put(key, val));
      pageObj.put('Resources', cloned);
      res = cloned;
    } else {
      res = pdfDoc.newDictionary();
      pageObj.put('Resources', res);
    }
  } else if (res.isIndirect()) {
    res = res.resolve();
  }

  const ensureSubDict = (key) => {
    let sub = res.get(key);
    if (!sub || sub.isNull()) {
      sub = pdfDoc.newDictionary();
      res.put(key, sub);
      return sub;
    }
    if (sub.isIndirect()) {
      const resolved = sub.resolve();
      const copy = pdfDoc.newDictionary();
      resolved.forEach((v, k) => copy.put(k, v));
      res.put(key, copy);
      return copy;
    }
    return sub;
  };

  return { res, ensureSubDict };
}

function appendOverlayStream(pdfDoc, pageObj, overlayOps) {
  const existing = pageObj.get('Contents');
  const arr = pdfDoc.newArray();
  arr.push(pdfDoc.addStream('q\n', {}));
  if (existing && !existing.isNull()) {
    if (existing.isArray()) {
      for (let i = 0; i < existing.length; i++) {
        arr.push(existing.get(i));
      }
    } else {
      arr.push(existing);
    }
  }
  arr.push(pdfDoc.addStream(`\nQ\nq\n${overlayOps}\nQ\n`, {}));
  pageObj.put('Contents', arr);
}

function getPageMediaBox(pageObj) {
  let mb = pageObj.getInheritable('CropBox');
  if (!mb || mb.isNull()) mb = pageObj.getInheritable('MediaBox');
  if (!mb || mb.isNull()) return [0, 0, 595, 842];
  const resolved = mb.resolve();
  if (resolved.isArray() && resolved.length >= 4) {
    return [
      resolved.get(0).asNumber(),
      resolved.get(1).asNumber(),
      resolved.get(2).asNumber(),
      resolved.get(3).asNumber(),
    ];
  }
  return [0, 0, 595, 842];
}

function renderSinglePageDataUrl(mupdf, doc, pageIndex = 0, maxEdge = 560) {
  let page = null;
  let pix = null;
  try {
    page = doc.loadPage(pageIndex);
    const b = page.getBounds();
    const w = Math.max(1, b[2] - b[0]);
    const h = Math.max(1, b[3] - b[1]);
    const scale = Math.max(0.2, Math.min(2.0, maxEdge / Math.max(w, h)));
    pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    return `data:image/png;base64,${Buffer.from(pix.asPNG()).toString('base64')}`;
  } catch {
    return null;
  } finally {
    destroyQuietly(pix, page);
  }
}

// ============================================================================
// 1. PROTECT / ENCRYPT PDF
// ============================================================================
async function protectPdf({
  filePath,
  openPassword = '',
  userPassword = '',
  ownerPassword = '',
  encryption = 'aes-256',
  permissions = {},
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    if (!userPassword && !ownerPassword) {
      return { ok: false, error: 'Isi minimal Password Buka atau Password Izin (Owner).' };
    }
    if ([userPassword, ownerPassword].some((p) => p && (p.includes(',') || p.includes('=')))) {
      return { ok: false, error: 'Password tidak boleh mengandung karakter koma (,) atau sama dengan (=).' };
    }

    const opened = openAuthenticatedPdf(mupdf, filePath, openPassword);
    pdfDoc = opened.pdfDoc;

    let permBits = 0;
    if (permissions.print) permBits |= 4;
    if (permissions.edit) permBits |= 8;
    if (permissions.copy) permBits |= 16;
    if (permissions.annotate) permBits |= 32;
    if (permissions.fillForms) permBits |= 256;
    if (permissions.accessibility !== false) permBits |= 512;
    if (permissions.assemble) permBits |= 1024;
    if (permissions.printHighQuality) permBits |= 2048;

    const allowedAlg = ['aes-256', 'aes-128', 'rc4-128', 'rc4-40'];
    const alg = allowedAlg.includes(encryption) ? encryption : 'aes-256';
    const effectiveOwner = ownerPassword || userPassword || crypto.randomBytes(10).toString('hex');

    const opts = [`encrypt=${alg}`, `permissions=${permBits}`, `owner-password=${effectiveOwner}`, 'compress', 'garbage=2'];
    if (userPassword) {
      opts.push(`user-password=${userPassword}`);
    }

    savedBuf = pdfDoc.saveToBuffer(opts.join(','));
    const outBytes = Buffer.from(savedBuf.asUint8Array());

    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_protected.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    const verification = await baseEngine.verifyPdf(finalPath, userPassword);
    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      verification,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengenkripsi PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 2. MERGE PDF
// ============================================================================
async function mergePdfs({ items = [], outputPath }) {
  if (!items || items.length < 2) {
    return { ok: false, error: 'Tambahkan minimal 2 file PDF untuk digabungkan.' };
  }
  const mupdf = await getMuPDF();
  let outDoc = null;
  let savedBuf = null;

  try {
    outDoc = new mupdf.PDFDocument();
    let totalPages = 0;

    for (const item of items) {
      let srcDoc = null;
      try {
        const opened = openAuthenticatedPdf(mupdf, item.filePath, item.password || '');
        srcDoc = opened.pdfDoc;
        const pageCount = srcDoc.countPages();
        const selectedIndices = parsePageRange(item.pageRange, pageCount);
        if (selectedIndices.length === 0) {
          throw new Error(`Rentang halaman tidak valid pada file ${path.basename(item.filePath)}.`);
        }
        for (const pageIdx of selectedIndices) {
          outDoc.graftPage(-1, srcDoc, pageIdx);
          totalPages++;
        }
      } finally {
        destroyQuietly(srcDoc);
      }
    }

    if (totalPages === 0) {
      return { ok: false, error: 'Tidak ada halaman yang dapat digabungkan.' };
    }

    savedBuf = outDoc.saveToBuffer('compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const finalPath = resolveSavePath(outputPath, outputPath);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      totalPages,
      sourceCount: items.length,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menggabungkan PDF.' };
  } finally {
    destroyQuietly(savedBuf, outDoc);
  }
}

// ============================================================================
// 3. SPLIT & EXTRACT PDF
// ============================================================================
async function splitPdf({
  filePath,
  password = '',
  mode = 'every', // 'every' | 'ranges' | 'extract'
  everyN = 1,
  rangeText = '',
  outputMode = 'folder', // 'folder' | 'zip'
  outputDir = null,
  zipPath = null,
}) {
  const mupdf = await getMuPDF();
  let srcDoc = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    srcDoc = opened.pdfDoc;
    const totalPages = srcDoc.countPages();
    const baseName = path.basename(filePath, path.extname(filePath));

    // Build groups of 0-based page index arrays
    const groups = [];
    if (mode === 'every') {
      const step = Math.max(1, parseInt(everyN, 10) || 1);
      for (let start = 0; start < totalPages; start += step) {
        const end = Math.min(totalPages, start + step);
        const pages = [];
        for (let i = start; i < end; i++) pages.push(i);
        const label = pages.length === 1 ? `hal-${start + 1}` : `hal-${start + 1}-${end}`;
        groups.push({ name: `${baseName}_${label}.pdf`, pages });
      }
    } else if (mode === 'extract') {
      const pages = parsePageRange(rangeText, totalPages);
      if (pages.length === 0) {
        return { ok: false, error: 'Rentang halaman ekstrak tidak valid. Contoh: 1-3, 5, 8' };
      }
      groups.push({ name: `${baseName}_ekstrak.pdf`, pages });
    } else if (mode === 'ranges') {
      const segments = String(rangeText || '')
        .split(/[;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (segments.length === 0) {
        return { ok: false, error: 'Masukkan rentang pemisahan. Pisahkan bagian dengan titik koma (;), contoh: 1-3; 4-6; 7-end' };
      }
      segments.forEach((seg, idx) => {
        const pages = parsePageRange(seg, totalPages);
        if (pages.length > 0) {
          groups.push({ name: `${baseName}_bagian-${idx + 1}.pdf`, pages });
        }
      });
      if (groups.length === 0) {
        return { ok: false, error: 'Tidak ada halaman valid pada rentang yang dimasukkan.' };
      }
    }

    const zip = outputMode === 'zip' ? new JSZip() : null;
    const createdFiles = [];

    for (const group of groups) {
      let outDoc = null;
      let savedBuf = null;
      try {
        outDoc = new mupdf.PDFDocument();
        for (const pIdx of group.pages) {
          outDoc.graftPage(-1, srcDoc, pIdx);
        }
        savedBuf = outDoc.saveToBuffer('compress,garbage=2');
        const bytes = Buffer.from(savedBuf.asUint8Array());

        if (zip) {
          zip.file(group.name, bytes);
          createdFiles.push({ fileName: group.name, pageCount: group.pages.length, size: bytes.length });
        } else {
          const targetDir = outputDir || path.dirname(filePath);
          const outPath = buildUniquePath(path.join(targetDir, group.name));
          fs.writeFileSync(outPath, bytes);
          createdFiles.push({
            fileName: path.basename(outPath),
            outputPath: outPath,
            pageCount: group.pages.length,
            size: bytes.length,
          });
        }
      } finally {
        destroyQuietly(savedBuf, outDoc);
      }
    }

    if (zip && zipPath) {
      fs.mkdirSync(path.dirname(zipPath), { recursive: true });
      const zipBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
      fs.writeFileSync(zipPath, zipBuf);
      return {
        ok: true,
        outputMode: 'zip',
        zipPath,
        zipSize: zipBuf.length,
        fileCount: createdFiles.length,
        files: createdFiles,
      };
    }

    return {
      ok: true,
      outputMode: 'folder',
      outputDir: outputDir || path.dirname(filePath),
      fileCount: createdFiles.length,
      files: createdFiles,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal memisahkan PDF.' };
  } finally {
    destroyQuietly(srcDoc);
  }
}

// ============================================================================
// 4. ORGANIZE PAGES (THUMBNAILS + REORDER / ROTATE / DUPLICATE / DELETE)
// ============================================================================
async function getPageThumbnails({ filePath, password = '', thumbMaxEdge = 220 }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    pdfDoc = opened.pdfDoc;
    const totalPages = pdfDoc.countPages();
    const pages = [];

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let pix = null;
      try {
        page = pdfDoc.loadPage(i);
        const b = page.getBounds();
        const w = Math.max(1, b[2] - b[0]);
        const h = Math.max(1, b[3] - b[1]);
        const scale = Math.max(0.12, Math.min(1.0, thumbMaxEdge / Math.max(w, h)));
        pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
        const pageObj = pdfDoc.findPage(i);
        const rotObj = pageObj.getInheritable('Rotate');
        const rotation = rotObj && rotObj.isNumber() ? rotObj.asNumber() : 0;

        pages.push({
          sourceIndex: i,
          pageNumber: i + 1,
          width: Math.round(w),
          height: Math.round(h),
          rotation,
          dataUrl: `data:image/png;base64,${Buffer.from(pix.asPNG()).toString('base64')}`,
        });
      } finally {
        destroyQuietly(pix, page);
      }
    }

    return { ok: true, filePath, fileName: path.basename(filePath), totalPages, pages };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal memuat thumbnail halaman PDF.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

async function organizePages({ filePath, password = '', operations = [], outputPath }) {
  if (!operations || operations.length === 0) {
    return { ok: false, error: 'Minimal 1 halaman harus dipertahankan sebelum menyimpan.' };
  }
  const mupdf = await getMuPDF();
  let srcDoc = null;
  let outDoc = null;
  let savedBuf = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    srcDoc = opened.pdfDoc;
    const totalPages = srcDoc.countPages();
    outDoc = new mupdf.PDFDocument();

    for (let idx = 0; idx < operations.length; idx++) {
      const op = operations[idx];
      if (op.sourceIndex < 0 || op.sourceIndex >= totalPages) continue;
      outDoc.graftPage(-1, srcDoc, op.sourceIndex);
      const extraRot = ((Number(op.extraRotation) || 0) % 360 + 360) % 360;
      if (extraRot !== 0) {
        const destPage = outDoc.findPage(outDoc.countPages() - 1);
        const curRotObj = destPage.getInheritable('Rotate');
        const curRot = curRotObj && curRotObj.isNumber() ? curRotObj.asNumber() : 0;
        destPage.put('Rotate', (curRot + extraRot) % 360);
      }
    }

    savedBuf = outDoc.saveToBuffer('compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const finalPath = resolveSavePath(outputPath, outputPath);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      pageCount: outDoc.countPages(),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menyimpan susunan halaman.' };
  } finally {
    destroyQuietly(savedBuf, outDoc, srcDoc);
  }
}

// ============================================================================
// 5. COMPRESS / OPTIMIZE PDF
// ============================================================================
async function compressPdf({ filePath, password = '', level = 'lossless', outputPath = null }) {
  const mupdf = await getMuPDF();
  let srcDoc = null;
  let outDoc = null;
  let savedBuf = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    srcDoc = opened.pdfDoc;
    const originalSize = opened.inputSize;
    const pageCount = srcDoc.countPages();

    let outBytes;
    if (level === 'lossless') {
      try {
        srcDoc.subsetFonts();
      } catch {
        // Font subsetting can occasionally skip custom fonts; safe to ignore
      }
      savedBuf = srcDoc.saveToBuffer('encrypt=none,garbage=4,compress,compress-images,compress-fonts,clean');
      outBytes = Buffer.from(savedBuf.asUint8Array());
    } else {
      const dpi = level === 'maximum' ? 96 : 144;
      const quality = level === 'maximum' ? 56 : 76;
      const scale = dpi / 72;

      outDoc = new mupdf.PDFDocument();
      for (let i = 0; i < pageCount; i++) {
        let page = null;
        let pix = null;
        let img = null;
        try {
          page = srcDoc.loadPage(i);
          const b = page.getBounds();
          const wPt = Math.max(1, b[2] - b[0]);
          const hPt = Math.max(1, b[3] - b[1]);
          const cappedScale = Math.min(scale, 2200 / Math.max(wPt, hPt));
          pix = page.toPixmap(mupdf.Matrix.scale(cappedScale, cappedScale), mupdf.ColorSpace.DeviceRGB, false, true);
          const jpgBytes = pix.asJPEG(quality, false);
          img = new mupdf.Image(jpgBytes);
          const imgObj = outDoc.addImage(img);

          const res = outDoc.newDictionary();
          const xObj = outDoc.newDictionary();
          xObj.put('Im0', imgObj);
          res.put('XObject', xObj);
          const stream = `q ${wPt.toFixed(2)} 0 0 ${hPt.toFixed(2)} 0 0 cm /Im0 Do Q`;
          const newPage = outDoc.addPage([0, 0, wPt, hPt], 0, res, stream);
          outDoc.insertPage(-1, newPage);
        } finally {
          destroyQuietly(img, pix, page);
        }
      }
      savedBuf = outDoc.saveToBuffer('garbage=4,compress');
      outBytes = Buffer.from(savedBuf.asUint8Array());
    }

    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_compressed.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    const savedBytes = originalSize - outBytes.length;
    const savedPercent = originalSize > 0 ? Math.round((savedBytes / originalSize) * 1000) / 10 : 0;

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      originalSize,
      outputSize: outBytes.length,
      savedBytes,
      savedPercent,
      pageCount,
      level,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengompresi PDF.' };
  } finally {
    destroyQuietly(savedBuf, outDoc, srcDoc);
  }
}

// ============================================================================
// 6. PDF TO IMAGES
// ============================================================================
async function pdfToImages({
  filePath,
  password = '',
  format = 'png', // 'png' | 'jpeg'
  dpi = 150,
  jpegQuality = 88,
  pageRange = '',
  outputMode = 'folder', // 'folder' | 'zip'
  outputDir = null,
  zipPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    pdfDoc = opened.pdfDoc;
    const totalPages = pdfDoc.countPages();
    const indices = parsePageRange(pageRange, totalPages);
    if (indices.length === 0) {
      return { ok: false, error: 'Rentang halaman tidak valid.' };
    }

    const scale = Math.max(0.5, Math.min(4.2, (Number(dpi) || 150) / 72));
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const baseName = path.basename(filePath, path.extname(filePath));
    const padLen = String(totalPages).length;
    const zip = outputMode === 'zip' ? new JSZip() : null;
    const files = [];

    for (const pageIdx of indices) {
      let page = null;
      let pix = null;
      try {
        page = pdfDoc.loadPage(pageIdx);
        const b = page.getBounds();
        const cappedScale = Math.min(scale, 3600 / Math.max(1, b[2] - b[0], b[3] - b[1]));
        pix = page.toPixmap(mupdf.Matrix.scale(cappedScale, cappedScale), mupdf.ColorSpace.DeviceRGB, false, true);
        const bytes =
          format === 'jpeg'
            ? Buffer.from(pix.asJPEG(Math.max(30, Math.min(100, Number(jpegQuality) || 88)), false))
            : Buffer.from(pix.asPNG());
        const fileName = `${baseName}_hal-${String(pageIdx + 1).padStart(padLen, '0')}.${ext}`;

        if (zip) {
          zip.file(fileName, bytes);
          files.push({ fileName, size: bytes.length });
        } else {
          const targetDir = outputDir || path.dirname(filePath);
          const outPath = buildUniquePath(path.join(targetDir, fileName));
          fs.writeFileSync(outPath, bytes);
          files.push({ fileName: path.basename(outPath), outputPath: outPath, size: bytes.length });
        }
      } finally {
        destroyQuietly(pix, page);
      }
    }

    if (zip && zipPath) {
      fs.mkdirSync(path.dirname(zipPath), { recursive: true });
      const zipBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
      fs.writeFileSync(zipPath, zipBuf);
      return { ok: true, outputMode: 'zip', zipPath, zipSize: zipBuf.length, count: files.length, files };
    }

    return { ok: true, outputMode: 'folder', outputDir: outputDir || path.dirname(filePath), count: files.length, files };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengonversi PDF ke gambar.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 7. IMAGES TO PDF
// ============================================================================
async function imagesToPdf({
  imagePaths = [],
  pageSize = 'a4', // 'auto' | 'a4' | 'letter'
  orientation = 'portrait', // 'portrait' | 'landscape'
  marginPt = 24,
  outputPath,
}) {
  if (!imagePaths || imagePaths.length === 0) {
    return { ok: false, error: 'Tambahkan minimal 1 file gambar (PNG / JPG).' };
  }
  const mupdf = await getMuPDF();
  let outDoc = null;
  let savedBuf = null;

  try {
    outDoc = new mupdf.PDFDocument();
    const margin = Math.max(0, Number(marginPt) || 0);

    for (const imgPath of imagePaths) {
      if (!fs.existsSync(imgPath)) continue;
      let img = null;
      try {
        const rawBytes = fs.readFileSync(imgPath);
        img = new mupdf.Image(rawBytes);
        const iw = Math.max(1, img.getWidth());
        const ih = Math.max(1, img.getHeight());
        const imgObj = outDoc.addImage(img);

        let pw, ph;
        if (pageSize === 'auto') {
          pw = iw;
          ph = ih;
        } else {
          const baseW = pageSize === 'letter' ? 612 : 595.28;
          const baseH = pageSize === 'letter' ? 792 : 841.89;
          if (orientation === 'landscape') {
            pw = baseH;
            ph = baseW;
          } else {
            pw = baseW;
            ph = baseH;
          }
        }

        const availW = Math.max(10, pw - (pageSize === 'auto' ? 0 : margin * 2));
        const availH = Math.max(10, ph - (pageSize === 'auto' ? 0 : margin * 2));
        const ratio = Math.min(availW / iw, availH / ih);
        const drawW = pageSize === 'auto' ? iw : iw * ratio;
        const drawH = pageSize === 'auto' ? ih : ih * ratio;
        const drawX = (pw - drawW) / 2;
        const drawY = (ph - drawH) / 2;

        const res = outDoc.newDictionary();
        const xObj = outDoc.newDictionary();
        xObj.put('Im0', imgObj);
        res.put('XObject', xObj);

        const stream = `q ${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(2)} cm /Im0 Do Q`;
        const pageObj = outDoc.addPage([0, 0, pw, ph], 0, res, stream);
        outDoc.insertPage(-1, pageObj);
      } finally {
        destroyQuietly(img);
      }
    }

    if (outDoc.countPages() === 0) {
      return { ok: false, error: 'Tidak ada gambar valid yang berhasil dikonversi.' };
    }

    savedBuf = outDoc.saveToBuffer('compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const finalPath = resolveSavePath(outputPath, outputPath);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      pageCount: outDoc.countPages(),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membuat PDF dari gambar.' };
  } finally {
    destroyQuietly(savedBuf, outDoc);
  }
}

// ============================================================================
// 8. EXTRACT TEXT
// ============================================================================
async function extractText({ filePath, password = '', pageRange = '', includePageHeaders = true, saveTxtPath = null }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    pdfDoc = opened.pdfDoc;
    const totalPages = pdfDoc.countPages();
    const indices = parsePageRange(pageRange, totalPages);

    const pages = [];
    const chunks = [];
    for (const i of indices) {
      let page = null;
      let stext = null;
      try {
        page = pdfDoc.loadPage(i);
        stext = page.toStructuredText('preserve-whitespace');
        const txt = stext.asText().trim();
        pages.push({ pageNumber: i + 1, text: txt });
        if (includePageHeaders) {
          chunks.push(`=== Halaman ${i + 1} ===\n${txt}`);
        } else {
          chunks.push(txt);
        }
      } finally {
        destroyQuietly(stext, page);
      }
    }

    const fullText = chunks.join('\n\n');
    const wordCount = fullText ? fullText.split(/\s+/).filter(Boolean).length : 0;

    let finalPath = null;
    if (saveTxtPath) {
      finalPath = buildUniquePath(saveTxtPath);
      fs.writeFileSync(finalPath, fullText, 'utf8');
    }

    return {
      ok: true,
      pageCount: indices.length,
      totalPages,
      charCount: fullText.length,
      wordCount,
      text: fullText,
      pages,
      outputPath: finalPath,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengekstrak teks PDF.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 9. WATERMARK & PAGE NUMBERS (WITH LIVE PREVIEW SUPPORT)
// ============================================================================
async function applyWatermarkAndPageNumbers({
  filePath,
  password = '',
  watermark = {},
  pageNumbers = {},
  previewOnly = false,
  previewPageIndex = 0,
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    pdfDoc = opened.pdfDoc;
    const totalPages = pdfDoc.countPages();
    const targetIndices = previewOnly
      ? [Math.max(0, Math.min(previewPageIndex, totalPages - 1))]
      : Array.from({ length: totalPages }, (_, i) => i);

    const fontBold = new mupdf.Font('Helvetica-Bold');
    const fontReg = new mupdf.Font('Helvetica');
    const fontBoldObj = pdfDoc.addSimpleFont(fontBold);
    const fontRegObj = pdfDoc.addSimpleFont(fontReg);

    const wmOpacity = Math.max(0.05, Math.min(1, Number(watermark.opacity ?? 0.22)));
    const gsWm = pdfDoc.newDictionary();
    gsWm.put('Type', pdfDoc.newName('ExtGState'));
    gsWm.put('ca', wmOpacity);
    gsWm.put('CA', wmOpacity);
    const gsWmRef = pdfDoc.addObject(gsWm);

    const gsFull = pdfDoc.newDictionary();
    gsFull.put('Type', pdfDoc.newName('ExtGState'));
    gsFull.put('ca', 1);
    gsFull.put('CA', 1);
    const gsFullRef = pdfDoc.addObject(gsFull);

    const [wr, wg, wb] = hexToRgb01(watermark.color || '#dc2626');
    const [pr, pg, pb] = hexToRgb01(pageNumbers.color || '#334155');
    const wmText = escapePdfLiteral(watermark.text || 'RAHASIA');
    const wmSize = Math.max(10, Math.min(160, Number(watermark.fontSize) || 54));
    const wmAngleRad = ((Number(watermark.angle ?? 45)) * Math.PI) / 180;
    const cosA = Math.cos(wmAngleRad);
    const sinA = Math.sin(wmAngleRad);

    const pnSize = Math.max(8, Math.min(36, Number(pageNumbers.fontSize) || 11));
    const pnMargin = Math.max(10, Math.min(120, Number(pageNumbers.margin) || 26));
    const pnStart = Number.isFinite(Number(pageNumbers.startNumber)) ? Number(pageNumbers.startNumber) : 1;
    const pnFormat = pageNumbers.format || 'Halaman {n} dari {total}';
    const pnPos = pageNumbers.position || 'bottom-center';

    for (const idx of targetIndices) {
      const pageObj = pdfDoc.findPage(idx);
      const [x0, y0, x1, y1] = getPageMediaBox(pageObj);
      const pw = Math.max(1, x1 - x0);
      const ph = Math.max(1, y1 - y0);

      const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
      const fDict = ensureSubDict('Font');
      fDict.put('PDFProWmF', fontBoldObj);
      fDict.put('PDFProPnF', fontRegObj);
      const gsDict = ensureSubDict('ExtGState');
      gsDict.put('PDFProGSWm', gsWmRef);
      gsDict.put('PDFProGSFull', gsFullRef);

      const ops = [];

      // Watermark drawing
      if (watermark.enabled && watermark.text && String(watermark.text).trim()) {
        const approxW = String(watermark.text).length * wmSize * 0.56;
        const approxH = wmSize * 0.72;
        const drawStampAt = (cx, cy) => {
          // Center rotated text around (cx, cy)
          const tx = cx - (approxW / 2) * cosA + (approxH / 2) * sinA;
          const ty = cy - (approxW / 2) * sinA - (approxH / 2) * cosA;
          ops.push(
            `q /PDFProGSWm gs ${wr} ${wg} ${wb} rg ${cosA.toFixed(4)} ${sinA.toFixed(4)} ${(-sinA).toFixed(4)} ${cosA.toFixed(4)} ${tx.toFixed(2)} ${ty.toFixed(2)} cm BT /PDFProWmF ${wmSize} Tf (${wmText}) Tj ET Q`
          );
        };

        if (watermark.position === 'tile') {
          const stepX = Math.max(180, approxW * 1.25);
          const stepY = Math.max(150, wmSize * 2.8);
          for (let gx = x0 + stepX * 0.35; gx < x1 + stepX * 0.2; gx += stepX) {
            for (let gy = y0 + stepY * 0.35; gy < y1 + stepY * 0.2; gy += stepY) {
              drawStampAt(gx, gy);
            }
          }
        } else if (watermark.position === 'top') {
          drawStampAt(x0 + pw / 2, y1 - ph * 0.16);
        } else if (watermark.position === 'bottom') {
          drawStampAt(x0 + pw / 2, y0 + ph * 0.16);
        } else {
          drawStampAt(x0 + pw / 2, y0 + ph / 2);
        }
      }

      // Page number drawing
      if (pageNumbers.enabled) {
        const displayNum = pnStart + idx;
        const totalDisplay = pnStart + totalPages - 1;
        const rawLabel = pnFormat.replace(/\{n\}/g, String(displayNum)).replace(/\{total\}/g, String(totalDisplay));
        const safeLabel = escapePdfLiteral(rawLabel);
        const estW = rawLabel.length * pnSize * 0.52;

        const isTop = pnPos.startsWith('top');
        const y = isTop ? y1 - pnMargin - pnSize : y0 + pnMargin;
        let x;
        if (pnPos.endsWith('left')) x = x0 + pnMargin;
        else if (pnPos.endsWith('right')) x = x1 - pnMargin - estW;
        else x = x0 + (pw - estW) / 2;

        ops.push(`q /PDFProGSFull gs ${pr} ${pg} ${pb} rg BT /PDFProPnF ${pnSize} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${safeLabel}) Tj ET Q`);
      }

      if (ops.length > 0) {
        appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
      }
    }

    if (previewOnly) {
      const previewDataUrl = renderSinglePageDataUrl(mupdf, pdfDoc, targetIndices[0], 620);
      return { ok: true, previewDataUrl, pageCount: totalPages };
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_stamped.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      pageCount: totalPages,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menerapkan watermark / nomor halaman.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 10. EDIT & SANITIZE METADATA
// ============================================================================
async function editMetadata({ filePath, password = '', mode = 'update', metadata = {}, outputPath = null }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    pdfDoc = opened.pdfDoc;

    if (mode === 'sanitize') {
      const keys = ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate'];
      for (const k of keys) {
        try {
          pdfDoc.setMetaData(`info:${k}`, '');
        } catch {
          // ignore
        }
      }
      const trailer = pdfDoc.getTrailer();
      if (trailer && !trailer.isNull()) {
        trailer.delete('Info');
        const root = trailer.get('Root');
        if (root && !root.isNull()) {
          const rootDict = root.resolve();
          rootDict.delete('Metadata'); // Removes XMP XML metadata stream!
        }
      }
    } else {
      const map = {
        title: 'info:Title',
        author: 'info:Author',
        subject: 'info:Subject',
        keywords: 'info:Keywords',
        creator: 'info:Creator',
        producer: 'info:Producer',
      };
      for (const [prop, metaKey] of Object.entries(map)) {
        if (prop in metadata) {
          pdfDoc.setMetaData(metaKey, String(metadata[prop] ?? ''));
        }
      }
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const suffix = mode === 'sanitize' ? '_sanitized' : '_metadata';
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}${suffix}.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    const updatedInfo = await baseEngine.inspectPdf(finalPath);
    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      metadata: updatedInfo.metadata,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal memperbarui metadata PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 11. PERMANENT REDACTION (ACROBAT PRO REDACT TOOL)
// ============================================================================
function findPageTermsToRedact(page, patterns, useRegex, caseSensitive) {
  const matchedTerms = new Set();
  const cleanPatterns = (patterns || []).map((p) => String(p).trim()).filter(Boolean);
  if (cleanPatterns.length === 0) return [];

  let stext = null;
  let pageText = '';
  try {
    stext = page.toStructuredText('preserve-whitespace');
    pageText = stext.asText() || '';
  } finally {
    destroyQuietly(stext);
  }

  for (const pat of cleanPatterns) {
    if (useRegex) {
      const flags = caseSensitive ? 'g' : 'gi';
      const re = new RegExp(pat, flags);
      let m;
      while ((m = re.exec(pageText)) !== null) {
        if (m[0] && m[0].trim()) matchedTerms.add(m[0].trim());
        if (m[0].length === 0) re.lastIndex++;
      }
    } else {
      const flags = caseSensitive ? 'g' : 'gi';
      const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(escaped, flags);
      let m;
      while ((m = re.exec(pageText)) !== null) {
        if (m[0]) matchedTerms.add(m[0]);
      }
    }
  }
  return Array.from(matchedTerms);
}

async function searchRedactMatches({ filePath, password = '', patterns = [], useRegex = false, caseSensitive = false }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    pdfDoc = opened.pdfDoc;
    const totalPages = pdfDoc.countPages();
    const perPage = [];
    let totalMatches = 0;

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      try {
        page = pdfDoc.loadPage(i);
        const terms = findPageTermsToRedact(page, patterns, useRegex, caseSensitive);
        let pageHits = 0;
        const samples = [];
        for (const term of terms) {
          const quads = page.search(term);
          if (quads && quads.length > 0) {
            pageHits += quads.length;
            if (samples.length < 6) samples.push(term);
          }
        }
        if (pageHits > 0) {
          perPage.push({ pageNumber: i + 1, count: pageHits, samples });
          totalMatches += pageHits;
        }
      } finally {
        destroyQuietly(page);
      }
    }

    return { ok: true, totalPages, totalMatches, perPage };
  } catch (err) {
    return { ok: false, error: err?.message || 'Pola pencarian / Regex tidak valid.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

async function applyPermanentRedaction({
  filePath,
  password = '',
  patterns = [],
  useRegex = false,
  caseSensitive = false,
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    pdfDoc = opened.pdfDoc;
    const totalPages = pdfDoc.countPages();
    let totalRedacted = 0;
    const perPageCounts = [];

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      try {
        page = pdfDoc.loadPage(i);
        const terms = findPageTermsToRedact(page, patterns, useRegex, caseSensitive);
        let countOnPage = 0;
        for (const term of terms) {
          const hitGroups = page.search(term);
          for (const quadList of hitGroups) {
            const annot = page.createAnnotation('Redact');
            annot.setQuadPoints(quadList);
            annot.update();
            destroyQuietly(annot);
            countOnPage++;
          }
        }
        if (countOnPage > 0) {
          // black_boxes=true, image_method=1 (remove), line_art_method=0, text_method=0 (permanently erase text!)
          page.applyRedactions(true, 1, 0, 0);
          totalRedacted += countOnPage;
          perPageCounts.push({ pageNumber: i + 1, count: countOnPage });
        }
      } finally {
        destroyQuietly(page);
      }
    }

    if (totalRedacted === 0) {
      return { ok: false, error: 'Tidak ditemukan teks yang cocok untuk disensor di PDF ini.' };
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_redacted.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    const previewDataUrl = renderSinglePageDataUrl(mupdf, pdfDoc, perPageCounts[0].pageNumber - 1, 560);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      totalRedacted,
      perPageCounts,
      previewDataUrl,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal melakukan redaksi permanen.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 12. SIGN PDF (EMBED DRAWN / UPLOADED PNG SIGNATURE + OPTIONAL DATE/LABEL)
// ============================================================================
async function signPdf({ filePath, password = '', placements = [], outputPath = null }) {
  if (!placements || placements.length === 0) {
    return { ok: false, error: 'Tambahkan minimal 1 posisi tanda tangan pada halaman PDF.' };
  }
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    const opened = openAuthenticatedPdf(mupdf, filePath, password);
    pdfDoc = opened.pdfDoc;
    const totalPages = pdfDoc.countPages();
    const fontRegObj = pdfDoc.addSimpleFont(new mupdf.Font('Helvetica'));

    for (let idx = 0; idx < placements.length; idx++) {
      const pl = placements[idx];
      const pageIdx = Math.max(0, Math.min(Number(pl.pageIndex) || 0, totalPages - 1));
      const base64Match = String(pl.imageDataUrl || '').match(/^data:image\/[^;]+;base64,(.+)$/);
      if (!base64Match) continue;

      const pngBytes = Buffer.from(base64Match[1], 'base64');
      let img = null;
      try {
        img = new mupdf.Image(pngBytes);
        const imgObj = pdfDoc.addImage(img);
        const pageObj = pdfDoc.findPage(pageIdx);
        const [x0, y0, x1, y1] = getPageMediaBox(pageObj);
        const pw = Math.max(1, x1 - x0);
        const ph = Math.max(1, y1 - y0);

        const w = Math.max(20, (Number(pl.wNorm) || 0.24) * pw);
        const h = Math.max(12, (Number(pl.hNorm) || 0.1) * ph);
        // Convert canvas top-left normalized coords -> PDF bottom-left coords
        const x = x0 + (Number(pl.xNorm) || 0.65) * pw;
        const yTop = y1 - (Number(pl.yNorm) || 0.78) * ph;
        const y = Math.max(y0, yTop - h);

        const resName = `PDFProSig${idx}`;
        const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
        const xObjDict = ensureSubDict('XObject');
        xObjDict.put(resName, imgObj);

        const ops = [`q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm /${resName} Do Q`];

        if (pl.caption && String(pl.caption).trim()) {
          const fDict = ensureSubDict('Font');
          fDict.put('PDFProSigFont', fontRegObj);
          const safeCap = escapePdfLiteral(pl.caption.trim());
          const capY = Math.max(y0 + 4, y - 12);
          ops.push(`q 0.15 0.18 0.25 rg BT /PDFProSigFont 9 Tf ${x.toFixed(2)} ${capY.toFixed(2)} Td (${safeCap}) Tj ET Q`);
        }

        appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
      } finally {
        destroyQuietly(img);
      }
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_signed.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    const firstPage = Math.max(0, Math.min(Number(placements[0].pageIndex) || 0, totalPages - 1));
    const previewDataUrl = renderSinglePageDataUrl(mupdf, pdfDoc, firstPage, 600);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      placementCount: placements.length,
      previewDataUrl,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menempelkan tanda tangan ke PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

module.exports = {
  protectPdf,
  mergePdfs,
  splitPdf,
  getPageThumbnails,
  organizePages,
  compressPdf,
  pdfToImages,
  imagesToPdf,
  extractText,
  applyWatermarkAndPageNumbers,
  editMetadata,
  searchRedactMatches,
  applyPermanentRedaction,
  signPdf,
};
