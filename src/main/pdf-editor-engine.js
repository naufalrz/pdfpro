const fs = require('node:fs');
const path = require('node:path');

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
  const clean = String(hex || '#0f172a').replace('#', '').trim();
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0');
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return [
    Number.isFinite(r) ? +(r / 255).toFixed(4) : 0.06,
    Number.isFinite(g) ? +(g / 255).toFixed(4) : 0.09,
    Number.isFinite(b) ? +(b / 255).toFixed(4) : 0.16,
  ];
}

function escapePdfLiteral(str) {
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, (ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0xff ? `\\${code.toString(8).padStart(3, '0')}` : '?';
    })
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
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
  return pdfDoc;
}

function getPageBox(pageObj) {
  let box = pageObj.getInheritable('CropBox');
  if (!box || box.isNull()) box = pageObj.getInheritable('MediaBox');
  if (!box || box.isNull()) return [0, 0, 595, 842];
  const resolved = box.resolve();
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

function ensurePageResources(pdfDoc, pageObj) {
  let res = pageObj.get('Resources');
  if (!res || res.isNull()) {
    const inherited = pageObj.getInheritable('Resources');
    if (inherited && !inherited.isNull()) {
      const resolved = inherited.resolve();
      const cloned = pdfDoc.newDictionary();
      resolved.forEach((v, k) => cloned.put(k, v));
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
      for (let i = 0; i < existing.length; i++) arr.push(existing.get(i));
    } else {
      arr.push(existing);
    }
  }
  arr.push(pdfDoc.addStream(`\nQ\nq\n${overlayOps}\nQ\n`, {}));
  pageObj.put('Contents', arr);
}

function resolveFontName(family = 'helvetica', bold = false, italic = false) {
  const f = String(family || 'helvetica').toLowerCase();
  if (f === 'times') {
    if (bold && italic) return 'Times-BoldItalic';
    if (bold) return 'Times-Bold';
    if (italic) return 'Times-Italic';
    return 'Times-Roman';
  }
  if (f === 'courier') {
    if (bold && italic) return 'Courier-BoldOblique';
    if (bold) return 'Courier-Bold';
    if (italic) return 'Courier-Oblique';
    return 'Courier';
  }
  if (bold && italic) return 'Helvetica-BoldOblique';
  if (bold) return 'Helvetica-Bold';
  if (italic) return 'Helvetica-Oblique';
  return 'Helvetica';
}

function buildEllipseOps(cx, cy, rx, ry) {
  const k = 0.55228475;
  const ox = rx * k;
  const oy = ry * k;
  return [
    `${(cx + rx).toFixed(2)} ${cy.toFixed(2)} m`,
    `${(cx + rx).toFixed(2)} ${(cy + oy).toFixed(2)} ${(cx + ox).toFixed(2)} ${(cy + ry).toFixed(2)} ${cx.toFixed(2)} ${(cy + ry).toFixed(2)} c`,
    `${(cx - ox).toFixed(2)} ${(cy + ry).toFixed(2)} ${(cx - rx).toFixed(2)} ${(cy + oy).toFixed(2)} ${(cx - rx).toFixed(2)} ${cy.toFixed(2)} c`,
    `${(cx - rx).toFixed(2)} ${(cy - oy).toFixed(2)} ${(cx - ox).toFixed(2)} ${(cy - ry).toFixed(2)} ${cx.toFixed(2)} ${(cy - ry).toFixed(2)} c`,
    `${(cx + ox).toFixed(2)} ${(cy - ry).toFixed(2)} ${(cx + rx).toFixed(2)} ${(cy - oy).toFixed(2)} ${(cx + rx).toFixed(2)} ${cy.toFixed(2)} c`,
    'h',
  ].join('\n');
}

function renderPreviewDataUrl(mupdf, pdfDoc, pageIndex = 0, maxEdge = 600) {
  let page = null;
  let pix = null;
  try {
    page = pdfDoc.loadPage(pageIndex);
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
// 1. APPLY VISUAL CANVAS EDITS (TEXT, WHITEOUT, HIGHLIGHT, SHAPES, PEN, IMAGE, STAMP)
// ============================================================================
async function applyCanvasEdits({ filePath, password = '', edits = [], outputPath = null }) {
  if (!edits || edits.length === 0) {
    return { ok: false, error: 'Belum ada perubahan (teks/anotasi/gambar) untuk disimpan.' };
  }

  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();

    // Cache fonts & ExtGState opacity objects per save
    const fontCache = new Map();
    const gsCache = new Map();

    const getFontRef = (pdfFontName) => {
      if (!fontCache.has(pdfFontName)) {
        const resName = `PDFEdF${fontCache.size}`;
        const fObj = pdfDoc.addSimpleFont(new mupdf.Font(pdfFontName));
        fontCache.set(pdfFontName, { resName, fObj });
      }
      return fontCache.get(pdfFontName);
    };

    const getGsRef = (opacity) => {
      const clamped = Math.max(0.05, Math.min(1, Number(opacity ?? 1)));
      const key = clamped.toFixed(2);
      if (!gsCache.has(key)) {
        const resName = `PDFEdGS${gsCache.size}`;
        const d = pdfDoc.newDictionary();
        d.put('Type', pdfDoc.newName('ExtGState'));
        d.put('ca', clamped);
        d.put('CA', clamped);
        const ref = pdfDoc.addObject(d);
        gsCache.set(key, { resName, ref });
      }
      return gsCache.get(key);
    };

    // Group edits by pageIndex
    const byPage = new Map();
    for (const ed of edits) {
      const pIdx = Math.max(0, Math.min(Number(ed.pageIndex) || 0, totalPages - 1));
      if (!byPage.has(pIdx)) byPage.set(pIdx, []);
      byPage.get(pIdx).push(ed);
    }

    let imgCounter = 0;

    for (const [pageIdx, pageEdits] of byPage.entries()) {
      const pageObj = pdfDoc.findPage(pageIdx);
      const [x0, y0, x1, y1] = getPageBox(pageObj);
      const pw = Math.max(1, x1 - x0);
      const ph = Math.max(1, y1 - y0);

      const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
      const usedFonts = new Map();
      const usedGs = new Map();
      const usedXObj = new Map();
      const ops = [];

      for (const ed of pageEdits) {
        const gs = getGsRef(ed.opacity ?? 1);
        usedGs.set(gs.resName, gs.ref);

        if (ed.type === 'whiteout') {
          const [r, g, b] = hexToRgb01(ed.fillColor || '#ffffff');
          const rx = x0 + (Number(ed.xNorm) || 0) * pw;
          const rw = Math.max(2, (Number(ed.wNorm) || 0.1) * pw);
          const rh = Math.max(2, (Number(ed.hNorm) || 0.04) * ph);
          const ry = y1 - ((Number(ed.yNorm) || 0) * ph) - rh;
          ops.push(`q /${gs.resName} gs ${r} ${g} ${b} rg ${rx.toFixed(2)} ${ry.toFixed(2)} ${rw.toFixed(2)} ${rh.toFixed(2)} re f Q`);
        } else if (ed.type === 'highlight') {
          const hlGs = getGsRef(ed.opacity ?? 0.38);
          usedGs.set(hlGs.resName, hlGs.ref);
          const [r, g, b] = hexToRgb01(ed.color || '#facc15');
          const rx = x0 + (Number(ed.xNorm) || 0) * pw;
          const rw = Math.max(2, (Number(ed.wNorm) || 0.1) * pw);
          const rh = Math.max(2, (Number(ed.hNorm) || 0.025) * ph);
          const ry = y1 - ((Number(ed.yNorm) || 0) * ph) - rh;
          ops.push(`q /${hlGs.resName} gs ${r} ${g} ${b} rg ${rx.toFixed(2)} ${ry.toFixed(2)} ${rw.toFixed(2)} ${rh.toFixed(2)} re f Q`);
        } else if (ed.type === 'rect') {
          const [sr, sg, sb] = hexToRgb01(ed.strokeColor || '#dc2626');
          const sw = Math.max(0.5, Number(ed.strokeWidth) || 2);
          const rx = x0 + (Number(ed.xNorm) || 0) * pw;
          const rw = Math.max(2, (Number(ed.wNorm) || 0.1) * pw);
          const rh = Math.max(2, (Number(ed.hNorm) || 0.06) * ph);
          const ry = y1 - ((Number(ed.yNorm) || 0) * ph) - rh;
          if (ed.fillColor && ed.fillColor !== 'none') {
            const [fr, fg, fb] = hexToRgb01(ed.fillColor);
            ops.push(`q /${gs.resName} gs ${sw} w ${sr} ${sg} ${sb} RG ${fr} ${fg} ${fb} rg ${rx.toFixed(2)} ${ry.toFixed(2)} ${rw.toFixed(2)} ${rh.toFixed(2)} re B Q`);
          } else {
            ops.push(`q /${gs.resName} gs ${sw} w ${sr} ${sg} ${sb} RG ${rx.toFixed(2)} ${ry.toFixed(2)} ${rw.toFixed(2)} ${rh.toFixed(2)} re S Q`);
          }
        } else if (ed.type === 'ellipse') {
          const [sr, sg, sb] = hexToRgb01(ed.strokeColor || '#2563eb');
          const sw = Math.max(0.5, Number(ed.strokeWidth) || 2);
          const rx = x0 + (Number(ed.xNorm) || 0) * pw;
          const rw = Math.max(4, (Number(ed.wNorm) || 0.1) * pw);
          const rh = Math.max(4, (Number(ed.hNorm) || 0.08) * ph);
          const ry = y1 - ((Number(ed.yNorm) || 0) * ph) - rh;
          const pathOps = buildEllipseOps(rx + rw / 2, ry + rh / 2, rw / 2, rh / 2);
          if (ed.fillColor && ed.fillColor !== 'none') {
            const [fr, fg, fb] = hexToRgb01(ed.fillColor);
            ops.push(`q /${gs.resName} gs ${sw} w ${sr} ${sg} ${sb} RG ${fr} ${fg} ${fb} rg\n${pathOps}\nB Q`);
          } else {
            ops.push(`q /${gs.resName} gs ${sw} w ${sr} ${sg} ${sb} RG\n${pathOps}\nS Q`);
          }
        } else if (ed.type === 'line' || ed.type === 'arrow') {
          const [sr, sg, sb] = hexToRgb01(ed.strokeColor || '#dc2626');
          const sw = Math.max(0.5, Number(ed.strokeWidth) || 2.5);
          const ax = x0 + (Number(ed.x1Norm) || 0) * pw;
          const ay = y1 - (Number(ed.y1Norm) || 0) * ph;
          const bx = x0 + (Number(ed.x2Norm) || 0) * pw;
          const by = y1 - (Number(ed.y2Norm) || 0) * ph;
          const parts = [`q /${gs.resName} gs 1 J 1 j ${sw} w ${sr} ${sg} ${sb} RG ${sr} ${sg} ${sb} rg ${ax.toFixed(2)} ${ay.toFixed(2)} m ${bx.toFixed(2)} ${by.toFixed(2)} l S`];
          if (ed.type === 'arrow') {
            const angle = Math.atan2(by - ay, bx - ax);
            const headLen = Math.max(9, sw * 4.2);
            const h1x = bx - headLen * Math.cos(angle - Math.PI / 6);
            const h1y = by - headLen * Math.sin(angle - Math.PI / 6);
            const h2x = bx - headLen * Math.cos(angle + Math.PI / 6);
            const h2y = by - headLen * Math.sin(angle + Math.PI / 6);
            parts.push(`${bx.toFixed(2)} ${by.toFixed(2)} m ${h1x.toFixed(2)} ${h1y.toFixed(2)} l ${h2x.toFixed(2)} ${h2y.toFixed(2)} l f`);
          }
          parts.push('Q');
          ops.push(parts.join(' '));
        } else if (ed.type === 'pen' && Array.isArray(ed.points) && ed.points.length >= 2) {
          const [sr, sg, sb] = hexToRgb01(ed.strokeColor || '#0f172a');
          const sw = Math.max(0.5, Number(ed.strokeWidth) || 2.2);
          const cmds = [];
          ed.points.forEach((pt, idx) => {
            const px = x0 + (Number(pt.xNorm) || 0) * pw;
            const py = y1 - (Number(pt.yNorm) || 0) * ph;
            cmds.push(`${px.toFixed(2)} ${py.toFixed(2)} ${idx === 0 ? 'm' : 'l'}`);
          });
          ops.push(`q /${gs.resName} gs 1 J 1 j ${sw} w ${sr} ${sg} ${sb} RG ${cmds.join(' ')} S Q`);
        } else if (ed.type === 'text' && ed.text && String(ed.text).trim()) {
          const pdfFontName = resolveFontName(ed.fontFamily, ed.bold, ed.italic);
          const fontRef = getFontRef(pdfFontName);
          usedFonts.set(fontRef.resName, fontRef.fObj);

          const fontSize = Math.max(6, Math.min(120, Number(ed.fontSize) || 14));
          const lineHeight = fontSize * 1.25;
          const lines = String(ed.text).split('\n');
          const tx = x0 + (Number(ed.xNorm) || 0.1) * pw;
          const topY = y1 - (Number(ed.yNorm) || 0.1) * ph;
          const maxLineLen = Math.max(...lines.map((l) => l.length), 1);
          const estW = maxLineLen * fontSize * 0.58 + 8;
          const estH = lines.length * lineHeight + 4;

          const parts = [`q /${gs.resName} gs`];
          if (ed.bgColor && ed.bgColor !== 'none' && ed.bgColor !== 'transparent') {
            const [br, bg, bb] = hexToRgb01(ed.bgColor);
            parts.push(`${br} ${bg} ${bb} rg ${(tx - 3).toFixed(2)} ${(topY - estH + 2).toFixed(2)} ${estW.toFixed(2)} ${estH.toFixed(2)} re f`);
          }
          const [tr, tg, tb] = hexToRgb01(ed.color || '#0f172a');
          parts.push(`${tr} ${tg} ${tb} rg BT /${fontRef.resName} ${fontSize} Tf`);
          lines.forEach((line, i) => {
            const ly = topY - fontSize * 0.88 - i * lineHeight;
            parts.push(`1 0 0 1 ${tx.toFixed(2)} ${ly.toFixed(2)} Tm (${escapePdfLiteral(line)}) Tj`);
          });
          parts.push('ET Q');
          ops.push(parts.join(' '));
        } else if (ed.type === 'stamp') {
          const stampGs = getGsRef(ed.opacity ?? 0.85);
          usedGs.set(stampGs.resName, stampGs.ref);
          const fontRef = getFontRef('Helvetica-Bold');
          usedFonts.set(fontRef.resName, fontRef.fObj);

          const label = String(ed.label || 'DISETUJUI').toUpperCase();
          const [r, g, b] = hexToRgb01(ed.color || '#059669');
          const sx = x0 + (Number(ed.xNorm) || 0.5) * pw;
          const sw = Math.max(70, (Number(ed.wNorm) || 0.24) * pw);
          const sh = Math.max(26, (Number(ed.hNorm) || 0.065) * ph);
          const sy = y1 - ((Number(ed.yNorm) || 0.2) * ph) - sh;
          const fontSize = Math.max(10, Math.min(sh * 0.52, (sw - 16) / Math.max(1, label.length * 0.62)));
          const approxW = label.length * fontSize * 0.6;
          const textX = sx + (sw - approxW) / 2;
          const textY = sy + (sh - fontSize * 0.72) / 2;

          ops.push(
            `q /${stampGs.resName} gs 2.2 w ${r} ${g} ${b} RG ${sx.toFixed(2)} ${sy.toFixed(2)} ${sw.toFixed(2)} ${sh.toFixed(2)} re S ${r} ${g} ${b} rg BT /${fontRef.resName} ${fontSize.toFixed(1)} Tf ${textX.toFixed(2)} ${textY.toFixed(2)} Td (${escapePdfLiteral(label)}) Tj ET Q`
          );
        } else if (ed.type === 'image' && ed.imageDataUrl) {
          const m = String(ed.imageDataUrl).match(/^data:image\/[^;]+;base64,(.+)$/);
          if (m) {
            let img = null;
            try {
              img = new mupdf.Image(Buffer.from(m[1], 'base64'));
              const imgObj = pdfDoc.addImage(img);
              const resName = `PDFEdIm${imgCounter++}`;
              usedXObj.set(resName, imgObj);
              const ix = x0 + (Number(ed.xNorm) || 0.1) * pw;
              const iw = Math.max(16, (Number(ed.wNorm) || 0.25) * pw);
              const ih = Math.max(16, (Number(ed.hNorm) || 0.15) * ph);
              const iy = y1 - ((Number(ed.yNorm) || 0.1) * ph) - ih;
              ops.push(`q /${gs.resName} gs ${iw.toFixed(2)} 0 0 ${ih.toFixed(2)} ${ix.toFixed(2)} ${iy.toFixed(2)} cm /${resName} Do Q`);
            } finally {
              destroyQuietly(img);
            }
          }
        }
      }

      if (ops.length > 0) {
        if (usedFonts.size > 0) {
          const fDict = ensureSubDict('Font');
          for (const [k, v] of usedFonts.entries()) fDict.put(k, v);
        }
        if (usedGs.size > 0) {
          const gDict = ensureSubDict('ExtGState');
          for (const [k, v] of usedGs.entries()) gDict.put(k, v);
        }
        if (usedXObj.size > 0) {
          const xDict = ensureSubDict('XObject');
          for (const [k, v] of usedXObj.entries()) xDict.put(k, v);
        }
        appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
      }
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_edited.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    const firstEditedPage = Math.max(0, Math.min(Number(edits[0]?.pageIndex) || 0, totalPages - 1));
    const previewDataUrl = renderPreviewDataUrl(mupdf, pdfDoc, firstEditedPage, 600);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      editCount: edits.length,
      pagesModified: byPage.size,
      previewDataUrl,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menyimpan hasil edit PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 2. FIND & REPLACE TEXT IN PDF (ERASE OLD GLYPHS + WRITE REPLACEMENT TEXT)
// ============================================================================
async function findAndReplaceText({
  filePath,
  password = '',
  findText = '',
  replaceText = '',
  caseSensitive = false,
  textColor = '#0f172a',
  bgColor = '#ffffff',
  outputPath = null,
}) {
  if (!findText || !String(findText).trim()) {
    return { ok: false, error: 'Masukkan teks lama yang ingin dicari dan diganti.' };
  }
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const fontObj = pdfDoc.addSimpleFont(new mupdf.Font('Helvetica'));
    const [tr, tg, tb] = hexToRgb01(textColor);
    const [br, bg, bb] = hexToRgb01(bgColor);

    let totalReplaced = 0;
    const perPage = [];

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let stext = null;
      try {
        page = pdfDoc.loadPage(i);
        const bounds = page.getBounds();
        const pageH = Math.max(1, bounds[3] - bounds[1]);

        stext = page.toStructuredText('preserve-whitespace');
        const pageStr = stext.asText() || '';
        const escaped = String(findText).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(escaped, caseSensitive ? 'g' : 'gi');
        const matchedVariants = new Set();
        let m;
        while ((m = re.exec(pageStr)) !== null) {
          if (m[0]) matchedVariants.add(m[0]);
        }

        const replacements = [];
        for (const variant of matchedVariants) {
          const hitGroups = page.search(variant);
          for (const quadList of hitGroups) {
            // Compute bounding box of the matched phrase across quads
            let minX = Infinity;
            let minY = Infinity;
            let maxX = -Infinity;
            let maxY = -Infinity;
            for (const q of quadList) {
              const xs = [q[0], q[2], q[4], q[6]];
              const ys = [q[1], q[3], q[5], q[7]];
              minX = Math.min(minX, ...xs);
              maxX = Math.max(maxX, ...xs);
              minY = Math.min(minY, ...ys);
              maxY = Math.max(maxY, ...ys);
            }
            if (Number.isFinite(minX)) {
              replacements.push({ quadList, minX, minY, maxX, maxY });
            }
          }
        }

        if (replacements.length === 0) continue;

        // Permanently remove old glyphs cleanly without black boxes (black_boxes = false)
        for (const rep of replacements) {
          const annot = page.createAnnotation('Redact');
          annot.setQuadPoints(rep.quadList);
          annot.update();
          destroyQuietly(annot);
        }
        page.applyRedactions(false, 0, 0, 0);

        // Stamp clean background patch & crisp replacement text in exact PDF coords
        const pageObj = pdfDoc.findPage(i);
        const [x0, y0, x1, y1] = getPageBox(pageObj);
        const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
        const fDict = ensureSubDict('Font');
        fDict.put('PDFEdRepF', fontObj);

        const ops = [];
        const safeReplacement = escapePdfLiteral(replaceText);

        for (const rep of replacements) {
          const boxW = Math.max(8, rep.maxX - rep.minX);
          const boxH = Math.max(8, rep.maxY - rep.minY);
          const pdfX = x0 + (rep.minX - bounds[0]);
          const pdfBottomY = y0 + (pageH - (rep.maxY - bounds[1]));
          const fontSize = Math.max(7, Math.min(48, +(boxH * 0.76).toFixed(1)));
          const newTextEstW = String(replaceText).length * fontSize * 0.56;
          const coverW = Math.max(boxW + 2, newTextEstW + 2);

          ops.push(
            `q ${br} ${bg} ${bb} rg ${(pdfX - 1).toFixed(2)} ${(pdfBottomY - 1).toFixed(2)} ${coverW.toFixed(2)} ${(boxH + 2).toFixed(2)} re f Q`
          );
          if (replaceText) {
            const baselineY = pdfBottomY + boxH * 0.2;
            ops.push(
              `q ${tr} ${tg} ${tb} rg BT /PDFEdRepF ${fontSize} Tf ${pdfX.toFixed(2)} ${baselineY.toFixed(2)} Td (${safeReplacement}) Tj ET Q`
            );
          }
        }

        appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
        totalReplaced += replacements.length;
        perPage.push({ pageNumber: i + 1, count: replacements.length });
      } finally {
        destroyQuietly(stext, page);
      }
    }

    if (totalReplaced === 0) {
      return { ok: false, error: `Teks "${findText}" tidak ditemukan di dalam PDF ini.` };
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_replaced.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    const previewDataUrl = renderPreviewDataUrl(mupdf, pdfDoc, perPage[0].pageNumber - 1, 600);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      totalReplaced,
      perPage,
      previewDataUrl,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal melakukan cari & ganti teks.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

module.exports = {
  applyCanvasEdits,
  findAndReplaceText,
};
