const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

function normalizeOutline(items, doc) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    let page = Number.isInteger(item.page) ? item.page : null;
    if (page === null && item.uri && doc) {
      try {
        const resolved = doc.resolveLink(item.uri);
        if (Number.isInteger(resolved) && resolved >= 0) page = resolved;
      } catch {
        page = null;
      }
    }
    return {
      title: String(item.title || '(Tanpa Judul)').trim(),
      page: page !== null && page >= 0 ? page : 0,
      down: normalizeOutline(item.down, doc),
    };
  });
}

async function loadReaderDocument({ filePath, password = '' }) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'File PDF tidak ditemukan di lokasi tersebut.' };
  }

  const mupdf = await getMuPDF();
  const bytes = fs.readFileSync(filePath);
  let baseDoc = null;

  try {
    baseDoc = mupdf.Document.openDocument(bytes, 'application/pdf');
    if (!baseDoc || !baseDoc.isPDF()) {
      return { ok: false, error: 'File bukan dokumen PDF yang valid.' };
    }

    const pdfDoc = baseDoc.asPDF();
    const needsPw = Boolean(pdfDoc.needsPassword());
    if (needsPw) {
      if (!password) {
        const inspectInfo = await baseEngine.inspectPdf(filePath);
        return {
          ok: true,
          needsPassword: true,
          wrongPassword: false,
          filePath,
          fileName: path.basename(filePath),
          fileSize: bytes.length,
          encryptionMethod: inspectInfo.encryptionMethod || 'Terenkripsi',
          isEncrypted: true,
        };
      }
      if (pdfDoc.authenticatePassword(password) === 0) {
        return {
          ok: true,
          needsPassword: true,
          wrongPassword: true,
          filePath,
          fileName: path.basename(filePath),
          fileSize: bytes.length,
          error: 'Password salah. Coba lagi.',
        };
      }
    }

    const pageCount = pdfDoc.countPages();
    let outline = [];
    try {
      outline = normalizeOutline(pdfDoc.loadOutline(), pdfDoc);
    } catch {
      outline = [];
    }

    const trailer = pdfDoc.getTrailer();
    const encObj = trailer ? trailer.get('Encrypt') : null;
    const isEncrypted = Boolean(encObj && !encObj.isNull()) || needsPw;
    destroyQuietly(encObj, trailer);

    const metadata = {
      title: pdfDoc.getMetaData('info:Title') || '',
      author: pdfDoc.getMetaData('info:Author') || '',
      subject: pdfDoc.getMetaData('info:Subject') || '',
      creator: pdfDoc.getMetaData('info:Creator') || '',
      producer: pdfDoc.getMetaData('info:Producer') || '',
    };

    return {
      ok: true,
      needsPassword: false,
      wrongPassword: false,
      filePath,
      fileName: path.basename(filePath),
      fileSize: bytes.length,
      pageCount,
      isEncrypted,
      hasOwnerRestrictionsOnly: isEncrypted && !needsPw,
      outline,
      metadata,
    };
  } catch (err) {
    return { ok: false, error: `Gagal membuka PDF: ${err?.message || 'Format rusak'}` };
  } finally {
    destroyQuietly(baseDoc);
  }
}

async function renderReaderPage({ filePath, password = '', pageIndex = 0, scale = 1.35, rotation = 0 }) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'File tidak ditemukan.' };
  }

  const mupdf = await getMuPDF();
  const bytes = fs.readFileSync(filePath);
  let doc = null;
  let page = null;
  let pix = null;

  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf');
    if (!doc || !doc.isPDF()) return { ok: false, error: 'Bukan file PDF valid.' };
    if (doc.needsPassword()) {
      if (!password || doc.authenticatePassword(password) === 0) {
        return { ok: false, needsPassword: true, error: 'Dokumen memerlukan password.' };
      }
    }

    const pageCount = doc.countPages();
    const clampedIdx = Math.max(0, Math.min(Number(pageIndex) || 0, pageCount - 1));
    page = doc.loadPage(clampedIdx);
    const bounds = page.getBounds();
    const w = Math.max(1, bounds[2] - bounds[0]);
    const h = Math.max(1, bounds[3] - bounds[1]);

    const reqScale = Math.max(0.4, Math.min(3.2, Number(scale) || 1.35));
    const safeScale = Math.min(reqScale, 2600 / Math.max(w, h));
    const rot = ((Number(rotation) || 0) % 360 + 360) % 360;

    let matrix = mupdf.Matrix.scale(safeScale, safeScale);
    if (rot !== 0) {
      matrix = mupdf.Matrix.concat(matrix, mupdf.Matrix.rotate(rot));
    }

    pix = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
    return {
      ok: true,
      pageIndex: clampedIdx,
      pageCount,
      width: pix.getWidth(),
      height: pix.getHeight(),
      pageWidthPt: w,
      pageHeightPt: h,
      dataUrl: `data:image/png;base64,${Buffer.from(pix.asPNG()).toString('base64')}`,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal merender halaman.' };
  } finally {
    destroyQuietly(pix, page, doc);
  }
}

async function searchReaderDocument({ filePath, password = '', query = '' }) {
  if (!query || !String(query).trim()) {
    return { ok: true, totalMatches: 0, matches: [] };
  }
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'File tidak ditemukan.' };
  }

  const mupdf = await getMuPDF();
  const bytes = fs.readFileSync(filePath);
  let doc = null;

  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf');
    if (doc.needsPassword()) {
      if (!password || doc.authenticatePassword(password) === 0) {
        return { ok: false, error: 'Dokumen memerlukan password.' };
      }
    }

    const totalPages = doc.countPages();
    const matches = [];
    const needle = String(query).trim();

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let stext = null;
      try {
        page = doc.loadPage(i);
        const b = page.getBounds();
        const pw = Math.max(1, b[2] - b[0]);
        const ph = Math.max(1, b[3] - b[1]);

        // Collect all case-insensitive matched variants on this page so Ctrl+F matches UPPER/lower/Mixed case
        stext = page.toStructuredText('preserve-whitespace');
        const pageStr = stext.asText() || '';
        const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(escaped, 'gi');
        const variants = new Set();
        let m;
        while ((m = re.exec(pageStr)) !== null) {
          if (m[0]) variants.add(m[0]);
        }
        if (variants.size === 0) variants.add(needle);

        const seenQuadKeys = new Set();
        for (const variant of variants) {
          const hits = page.search(variant) || [];
          for (const quadList of hits) {
            const rects = [];
            for (const q of quadList) {
              const xs = [q[0], q[2], q[4], q[6]];
              const ys = [q[1], q[3], q[5], q[7]];
              const minX = Math.min(...xs);
              const maxX = Math.max(...xs);
              const minY = Math.min(...ys);
              const maxY = Math.max(...ys);
              rects.push({
                xNorm: (minX - b[0]) / pw,
                yNorm: (minY - b[1]) / ph,
                wNorm: Math.max(0.005, (maxX - minX) / pw),
                hNorm: Math.max(0.005, (maxY - minY) / ph),
              });
            }
            const key = rects.map((r) => `${r.xNorm.toFixed(3)},${r.yNorm.toFixed(3)}`).join('|');
            if (!seenQuadKeys.has(key)) {
              seenQuadKeys.add(key);
              matches.push({ pageIndex: i, rects });
            }
          }
        }
      } finally {
        destroyQuietly(stext, page);
      }
    }

    return { ok: true, totalMatches: matches.length, matches };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mencari teks.' };
  } finally {
    destroyQuietly(doc);
  }
}

function parsePrintPageRange(rangeText, totalPages) {
  const clean = String(rangeText || '').trim();
  if (!clean) {
    return Array.from({ length: totalPages }, (_, i) => i);
  }
  const indices = new Set();
  for (const part of clean.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token.includes('-')) {
      const [aRaw, bRaw] = token.split('-');
      const a = Math.max(1, Math.min(totalPages, parseInt(aRaw, 10) || 1));
      const b = Math.max(1, Math.min(totalPages, parseInt(bRaw, 10) || totalPages));
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      for (let p = start; p <= end; p++) indices.add(p - 1);
    } else {
      const p = parseInt(token, 10);
      if (Number.isFinite(p) && p >= 1 && p <= totalPages) indices.add(p - 1);
    }
  }
  const result = Array.from(indices).sort((a, b) => a - b);
  return result.length > 0 ? result : Array.from({ length: totalPages }, (_, i) => i);
}

function resolvePaperMicrons(paperSize, orientation, firstPageWpt, firstPageHpt) {
  // Base portrait dimensions in microns (1 mm = 1000 microns)
  const presets = {
    A4: { w: 210000, h: 297000 },
    Letter: { w: 215900, h: 279400 },
    Legal: { w: 215900, h: 355600 },
    F4: { w: 215000, h: 330000 },
  };

  let wMicrons;
  let hMicrons;
  let isLandscape;

  if (paperSize && presets[paperSize]) {
    const p = presets[paperSize];
    isLandscape = orientation === 'landscape' ? true : orientation === 'portrait' ? false : firstPageWpt > firstPageHpt;
    wMicrons = p.w;
    hMicrons = p.h;
  } else {
    // Auto from PDF page dimensions (72 pt = 25400 microns)
    const rawW = Math.round((firstPageWpt || 595) * (25400 / 72));
    const rawH = Math.round((firstPageHpt || 842) * (25400 / 72));
    const naturalLandscape = rawW > rawH;
    isLandscape = orientation === 'landscape' ? true : orientation === 'portrait' ? false : naturalLandscape;
    // Electron expects portrait base pageSize when landscape=true
    const shortSide = Math.max(50000, Math.min(600000, Math.min(rawW, rawH)));
    const longSide = Math.max(50000, Math.min(900000, Math.max(rawW, rawH)));
    wMicrons = shortSide;
    hMicrons = longSide;
  }

  const cssWmm = ((isLandscape ? hMicrons : wMicrons) / 1000).toFixed(2);
  const cssHmm = ((isLandscape ? wMicrons : hMicrons) / 1000).toFixed(2);
  return { width: wMicrons, height: hMicrons, landscape: isLandscape, cssWmm, cssHmm };
}

async function listSystemPrinters(parentWindow) {
  try {
    if (!parentWindow || parentWindow.isDestroyed()) return { ok: true, printers: [] };
    const list = await parentWindow.webContents.getPrintersAsync();
    const printers = (list || []).map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: Boolean(p.isDefault),
      status: Number(p.status) || 0,
      isOffline: Boolean((Number(p.status) || 0) & 128),
      description: p.description || '',
    }));
    // Put default printer first
    printers.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.displayName.localeCompare(b.displayName));
    return { ok: true, printers };
  } catch (err) {
    return { ok: false, printers: [], error: err?.message || 'Gagal membaca daftar printer.' };
  }
}

async function printPdfNative(
  {
    filePath,
    password = '',
    deviceName = '',
    silent = false,
    pageRange = '',
    copies = 1,
    color = true,
    paperSize = 'auto',
    orientation = 'auto',
  },
  parentWindow = null
) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'File PDF tidak ditemukan.' };
  }

  const { BrowserWindow } = require('electron');
  const mupdf = await getMuPDF();
  const bytes = fs.readFileSync(filePath);
  let doc = null;
  let tmpHtml = null;
  let printWin = null;

  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf');
    if (!doc || !doc.isPDF()) return { ok: false, error: 'Bukan dokumen PDF valid.' };
    if (doc.needsPassword()) {
      if (!password || doc.authenticatePassword(password) === 0) {
        return { ok: false, error: 'Dokumen terkunci password.' };
      }
    }

    const totalPages = doc.countPages();
    const pageIndices = parsePrintPageRange(pageRange, totalPages);
    const imgTags = [];
    const printDpiScale = 200 / 72;
    let firstW = 595;
    let firstH = 842;

    for (let k = 0; k < pageIndices.length; k++) {
      const i = pageIndices[k];
      let page = null;
      let pix = null;
      try {
        page = doc.loadPage(i);
        const b = page.getBounds();
        const w = Math.max(1, b[2] - b[0]);
        const h = Math.max(1, b[3] - b[1]);
        if (k === 0) {
          firstW = w;
          firstH = h;
        }
        const safeScale = Math.min(printDpiScale, 2400 / Math.max(w, h));
        const cs = color === false ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB;
        pix = page.toPixmap(mupdf.Matrix.scale(safeScale, safeScale), cs, false, true);
        const jpgBase64 = Buffer.from(pix.asJPEG(92, false)).toString('base64');
        imgTags.push(`<div class="print-page"><img src="data:image/jpeg;base64,${jpgBase64}" /></div>`);
      } finally {
        destroyQuietly(pix, page);
      }
    }

    const paper = resolvePaperMicrons(paperSize, orientation, firstW, firstH);

    tmpHtml = path.join(os.tmpdir(), `pdf-studio-print-${process.pid}-${Date.now()}.html`);
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      @page { size: ${paper.cssWmm}mm ${paper.cssHmm}mm; margin: 0; }
      html, body { margin: 0; padding: 0; background: #fff; width: ${paper.cssWmm}mm; }
      .print-page { page-break-after: always; break-after: page; width: ${paper.cssWmm}mm; height: ${paper.cssHmm}mm; display: flex; align-items: center; justify-content: center; overflow: hidden; }
      .print-page:last-child { page-break-after: auto; break-after: auto; }
      .print-page img { max-width: 100%; max-height: 100%; object-fit: contain; display: block; }
    </style></head><body>${imgTags.join('')}</body></html>`;
    fs.writeFileSync(tmpHtml, html, 'utf8');

    // Do NOT attach `parent: parentWindow` to a hidden print window (prevents Windows PrintDlgEx hang/failure)
    printWin = new BrowserWindow({
      show: false,
      width: 900,
      height: 1100,
      webPreferences: { sandbox: true },
    });

    await printWin.loadFile(tmpHtml);
    await new Promise((r) => setTimeout(r, 250));

    const printOpts = {
      silent: Boolean(silent),
      printBackground: true,
      color: color !== false,
      copies: Math.max(1, Math.min(99, parseInt(copies, 10) || 1)),
      landscape: paper.landscape,
      pageSize: { width: paper.width, height: paper.height },
      margins: { marginType: 'none' },
    };
    if (deviceName) {
      printOpts.deviceName = String(deviceName);
    }

    return await new Promise((resolve) => {
      printWin.webContents.print(printOpts, (success, failureReason) => {
        if (printWin && !printWin.isDestroyed()) printWin.destroy();
        if (tmpHtml && fs.existsSync(tmpHtml)) {
          try {
            fs.unlinkSync(tmpHtml);
          } catch {
            // ignore
          }
        }
        if (success) {
          resolve({ ok: true, printedPages: pageIndices.length, deviceName: deviceName || 'Default' });
        } else {
          const canceled = failureReason === 'cancelled';
          const friendly = canceled
            ? 'Pencetakan dibatalkan.'
            : failureReason === 'invalid' || /invalid/i.test(String(failureReason || ''))
            ? 'Printer yang dipilih sedang tidak siap/offline. Coba pilih printer lain (mis. Microsoft Print to PDF) atau nyalakan printer.'
            : `Gagal mencetak: ${failureReason || 'Printer tidak merespons.'}`;
          resolve({ ok: false, canceled, error: friendly });
        }
      });
    });
  } catch (err) {
    if (printWin && !printWin.isDestroyed()) printWin.destroy();
    if (tmpHtml && fs.existsSync(tmpHtml)) {
      try {
        fs.unlinkSync(tmpHtml);
      } catch {
        // ignore
      }
    }
    return { ok: false, error: err?.message || 'Gagal mencetak dokumen PDF.' };
  } finally {
    destroyQuietly(doc);
  }
}

module.exports = {
  loadReaderDocument,
  renderReaderPage,
  searchReaderDocument,
  listSystemPrinters,
  printPdfNative,
  parsePrintPageRange,
};
