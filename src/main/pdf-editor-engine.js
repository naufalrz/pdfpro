const fs = require('node:fs');
const path = require('node:path');
const fontCatalog = require('./font-catalog');

let mupdfPromise = null;
const fontFileBytesCache = new Map();

function readFontBytesCached(filePath) {
  if (!fontFileBytesCache.has(filePath)) {
    fontFileBytesCache.set(filePath, fs.readFileSync(filePath));
  }
  return fontFileBytesCache.get(filePath);
}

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

function rgb01ToHex(colorArr, fallback = '#0f172a') {
  if (!Array.isArray(colorArr) || colorArr.length === 0) return fallback;
  let r;
  let g;
  let b;
  if (colorArr.length >= 3) {
    [r, g, b] = colorArr;
  } else {
    r = g = b = colorArr[0];
  }
  const toByte = (v) => Math.max(0, Math.min(255, Math.round((Number(v) || 0) * 255)));
  return `#${[toByte(r), toByte(g), toByte(b)].map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

function classifyFontStyle(fontObj) {
  let name = '';
  let bold = false;
  let italic = false;
  let serif = false;
  let mono = false;
  try {
    name = String(fontObj?.getName?.() || '');
    bold = Boolean(fontObj?.isBold?.());
    italic = Boolean(fontObj?.isItalic?.());
    serif = Boolean(fontObj?.isSerif?.());
    mono = Boolean(fontObj?.isMono?.());
  } catch {
    // ignore
  }
  const cleanName = fontCatalog.stripPdfSubsetPrefix(name);
  if (!bold && /bold|black|heavy|semibold|demi|medi/i.test(cleanName)) bold = true;
  if (!italic && /italic|oblique|slant/i.test(cleanName)) italic = true;
  if (!mono && /courier|mono|consolas|menlo|dejavusansmono|console/i.test(cleanName)) mono = true;
  if (!serif && !mono && /times|serif|georgia|garamond|cambria|palatino|antiqua|bookman|century(?!gothic)|minion|constantia/i.test(cleanName)) {
    serif = true;
  }
  return { bold, italic, serif, mono, rawName: name, cleanName };
}

function escapePdfLiteral(str) {
  return String(str || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, (ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0xff ? `\\${code.toString(8).padStart(3, '0')}` : '?';
    });
}

function medianNum(values, fallback = 12) {
  if (!values || values.length === 0) return fallback;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function dominantValue(values, fallback) {
  if (!values || values.length === 0) return fallback;
  const counts = new Map();
  let best = fallback;
  let bestCount = -1;
  for (const v of values) {
    const c = (counts.get(v) || 0) + 1;
    counts.set(v, c);
    if (c > bestCount) {
      bestCount = c;
      best = v;
    }
  }
  return best;
}

function walkPageTextSegments(page, pageIndex = 0) {
  const bounds = page.getBounds();
  const bx0 = bounds[0];
  const by0 = bounds[1];
  const pageW = Math.max(1, bounds[2] - bx0);
  const pageH = Math.max(1, bounds[3] - by0);

  let stext = null;
  const rawLines = [];
  try {
    stext = page.toStructuredText('preserve-whitespace');
    let cur = null;
    stext.walk({
      beginLine(bbox, wmode, dir) {
        cur = { bbox, wmode, dir, chars: [] };
      },
      onChar(c, origin, font, size, quad, color) {
        if (!cur) return;
        const style = classifyFontStyle(font);
        const xs = [quad[0], quad[2], quad[4], quad[6]];
        const ys = [quad[1], quad[3], quad[5], quad[7]];
        cur.chars.push({
          c: String(c || ''),
          ox: origin[0],
          oy: origin[1],
          minX: Math.min(...xs),
          maxX: Math.max(...xs),
          minY: Math.min(...ys),
          maxY: Math.max(...ys),
          size: Number(size) || 12,
          rawFontName: style.cleanName,
          serif: style.serif,
          mono: style.mono,
          bold: style.bold,
          italic: style.italic,
          colorHex: rgb01ToHex(color, '#0f172a'),
        });
      },
      endLine() {
        if (cur && cur.chars.length > 0) rawLines.push(cur);
        cur = null;
      },
    });
  } finally {
    destroyQuietly(stext);
  }

  const segments = [];
  let segCounter = 0;

  for (const line of rawLines) {
    if (line.wmode !== 0) continue;
    const dir = line.dir || [1, 0];
    if (dir[0] < 0.65 || Math.abs(dir[1]) > 0.35) continue;

    // Split wide horizontal gaps (e.g. table columns on same visual row)
    const charGroups = [];
    let group = [];
    let prevNonSpace = null;
    for (const ch of line.chars) {
      const isSpace = /^\s$/.test(ch.c);
      if (!isSpace && prevNonSpace) {
        const gap = ch.minX - prevNonSpace.maxX;
        const threshold = Math.max(prevNonSpace.size * 2.1, 22);
        if (gap > threshold && group.length > 0) {
          charGroups.push(group);
          group = [];
        }
      }
      group.push(ch);
      if (!isSpace) prevNonSpace = ch;
    }
    if (group.length > 0) charGroups.push(group);

    for (const grp of charGroups) {
      let start = 0;
      let end = grp.length - 1;
      while (start <= end && /^\s$/.test(grp[start].c)) start++;
      while (end >= start && /^\s$/.test(grp[end].c)) end--;
      if (start > end) continue;

      const slice = grp.slice(start, end + 1);
      const text = slice
        .map((x) => x.c)
        .join('')
        .replace(/\u00A0/g, ' ')
        .replace(/[\u2010\u2011]/g, '-');
      if (!text.trim()) continue;

      const nonSpace = slice.filter((x) => !/^\s$/.test(x.c));
      if (nonSpace.length === 0) continue;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const ch of slice) {
        if (ch.minX < minX) minX = ch.minX;
        if (ch.maxX > maxX) maxX = ch.maxX;
        if (ch.minY < minY) minY = ch.minY;
        if (ch.maxY > maxY) maxY = ch.maxY;
      }
      if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) continue;

      const fontSize = Math.max(5, Math.min(96, +(medianNum(nonSpace.map((x) => x.size), 12)).toFixed(1)));
      const baselineY = medianNum(nonSpace.map((x) => x.oy), maxY - fontSize * 0.2);
      const dominantRawFont = dominantValue(nonSpace.map((x) => x.rawFontName), '');
      const isSerif = nonSpace.filter((x) => x.serif).length >= nonSpace.length / 2;
      const isMono = nonSpace.filter((x) => x.mono).length >= nonSpace.length / 2;
      const matched = fontCatalog.matchPdfFontToCatalog(dominantRawFont, { serif: isSerif, mono: isMono });
      const bold = nonSpace.filter((x) => x.bold).length >= nonSpace.length / 2;
      const italic = nonSpace.filter((x) => x.italic).length >= nonSpace.length / 2;
      const color = dominantValue(nonSpace.map((x) => x.colorHex), '#0f172a');

      segments.push({
        id: `p${pageIndex}-l${segCounter++}`,
        text,
        minX,
        minY,
        maxX,
        maxY,
        baselineY,
        origWidthPt: +(maxX - minX).toFixed(2),
        xNorm: Math.max(0, Math.min(1, (minX - bx0) / pageW)),
        yNorm: Math.max(0, Math.min(1, (minY - by0) / pageH)),
        wNorm: Math.max(0.005, Math.min(1, (maxX - minX) / pageW)),
        hNorm: Math.max(0.005, Math.min(1, (maxY - minY) / pageH)),
        baselineYNorm: Math.max(0, Math.min(1, (baselineY - by0) / pageH)),
        fontFamily: matched.fontFamily,
        originalPdfFont: matched.originalPdfFont || dominantRawFont,
        fontMatchedExact: matched.matchedExact,
        fontSize,
        bold,
        italic,
        color,
      });
    }
  }

  return { bounds, pageW, pageH, segments };
}

// ============================================================================
// 0. EXTRACT EDITABLE ORIGINAL TEXT LINES FOR DIRECT INLINE EDITING
// ============================================================================
async function extractEditableTextLines({ filePath, password = '', pageIndex = 0 }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let page = null;
  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const idx = Math.max(0, Math.min(Number(pageIndex) || 0, totalPages - 1));
    page = pdfDoc.loadPage(idx);
    const { pageW, pageH, segments } = walkPageTextSegments(page, idx);

    return {
      ok: true,
      pageIndex: idx,
      pageCount: totalPages,
      pageWidthPt: pageW,
      pageHeightPt: pageH,
      isLikelyScanned: segments.length === 0,
      lines: segments.map((s) => ({
        id: s.id,
        text: s.text,
        xNorm: s.xNorm,
        yNorm: s.yNorm,
        wNorm: s.wNorm,
        hNorm: s.hNorm,
        baselineYNorm: s.baselineYNorm,
        fontFamily: s.fontFamily,
        originalPdfFont: s.originalPdfFont,
        fontMatchedExact: s.fontMatchedExact,
        origWidthPt: s.origWidthPt,
        fontSize: s.fontSize,
        bold: s.bold,
        italic: s.italic,
        color: s.color,
      })),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membaca lapisan teks PDF.' };
  } finally {
    destroyQuietly(page, pdfDoc);
  }
}

function getAvailableFonts() {
  return { ok: true, ...fontCatalog.getAvailableFontsForUI() };
}

function isWinAnsiSafe(str) {
  // Printable ASCII + Latin-1 Supplement (excluding C1 controls 0x80..0x9F) + common WinAnsi punctuation
  return /^[\x20-\x7E\xA0-\xFF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20AC\u2122]*$/.test(String(str || ''));
}

function createPdfFontManager(mupdf, pdfDoc, prefix = 'PDFEdF') {
  const cache = new Map();
  const fzFontsToDestroy = [];
  let usedTrueType = false;

  const getFont = (fontFamily = 'Arial', bold = false, italic = false, needsFullUnicode = false) => {
    const desc = fontCatalog.resolveFontDescriptor(fontFamily, Boolean(bold), Boolean(italic));
    const mode = desc.kind === 'truetype' ? (needsFullUnicode ? 'tt-cid' : 'tt-simple') : 'bi';
    const key =
      desc.kind === 'truetype'
        ? `${mode}|${desc.filePath}|${desc.subfontIndex}|${desc.syntheticBold ? 1 : 0}|${desc.syntheticItalic ? 1 : 0}`
        : `bi|${desc.pdfFontName}`;

    if (cache.has(key)) return cache.get(key);

    let entry = null;
    if (desc.kind === 'truetype' && desc.filePath) {
      try {
        const bytes = readFontBytesCached(desc.filePath);
        const fzFont = new mupdf.Font(desc.postScript || desc.family, bytes, desc.subfontIndex || 0);
        const fObj = needsFullUnicode ? pdfDoc.addFont(fzFont) : pdfDoc.addSimpleFont(fzFont, 'Latin');
        fzFontsToDestroy.push(fzFont);
        usedTrueType = true;
        entry = {
          resName: `${prefix}${cache.size}`,
          fObj,
          fzFont,
          kind: needsFullUnicode ? 'truetype-cid' : 'truetype-simple',
          syntheticBold: Boolean(desc.syntheticBold),
          syntheticItalic: Boolean(desc.syntheticItalic),
        };
      } catch {
        // Fallback safely to builtin font if a specific TTF fails to load
      }
    }

    if (!entry) {
      const pdfName = desc.pdfFontName || resolveFontName(fontFamily, bold, italic);
      const fzFont = new mupdf.Font(pdfName);
      const fObj = pdfDoc.addSimpleFont(fzFont);
      fzFontsToDestroy.push(fzFont);
      entry = {
        resName: `${prefix}${cache.size}`,
        fObj,
        fzFont,
        kind: 'builtin',
        syntheticBold: false,
        syntheticItalic: false,
      };
    }

    cache.set(key, entry);
    return entry;
  };

  const encodeTextOperand = (entry, text) => {
    const str = String(text || '');
    if (entry.kind === 'truetype-cid' && entry.fzFont) {
      const hex = Array.from(str)
        .map((ch) => {
          let gid = 0;
          try {
            gid = entry.fzFont.encodeCharacter(ch);
          } catch {
            gid = 0;
          }
          return (gid >>> 0).toString(16).padStart(4, '0');
        })
        .join('');
      return `<${hex}>`;
    }
    return `(${escapePdfLiteral(str)})`;
  };

  const measureTextWidthPt = (entry, text, fontSize) => {
    if (!entry?.fzFont || !text) return 0;
    let total = 0;
    for (const ch of String(text)) {
      try {
        const gid = entry.fzFont.encodeCharacter(ch);
        total += entry.fzFont.advanceGlyph(gid, 0) * fontSize;
      } catch {
        total += fontSize * 0.5;
      }
    }
    return total;
  };

  const computeHorizontalScalePct = (entry, referenceText, origWidthPt, fontSize) => {
    if (!referenceText || !origWidthPt || origWidthPt < 10 || !fontSize) return 100;
    const natW = measureTextWidthPt(entry, referenceText, fontSize);
    if (natW < 10) return 100;
    const ratio = origWidthPt / natW;
    if (ratio >= 0.8 && ratio <= 1.22 && Math.abs(ratio - 1) > 0.025) {
      return +(ratio * 100).toFixed(1);
    }
    return 100;
  };

  const buildTextStreamOps = ({
    entry,
    lines,
    dispX,
    dispBaseY,
    fontSize,
    lineHeight,
    invCtm,
    rgb01,
    tzPct = 100,
    gsResName = null,
  }) => {
    const [tr, tg, tb] = rgb01;
    const parts = ['q'];
    if (gsResName) parts.push(`/${gsResName} gs`);
    parts.push(`${tr} ${tg} ${tb} rg`);
    if (entry.syntheticBold) {
      parts.push(`${tr} ${tg} ${tb} RG ${(fontSize * 0.028).toFixed(2)} w 1 j`);
    }
    parts.push(`BT /${entry.resName} ${fontSize} Tf`);
    if (entry.syntheticBold) parts.push('2 Tr');
    if (tzPct && Math.abs(tzPct - 100) > 0.5) parts.push(`${tzPct} Tz`);

    const skewC = entry.syntheticItalic ? 0.2126 : 0;
    lines.forEach((line, idx) => {
      // Display-space matrix [1, 0, skewC, -1, dispX, y] -> PDF user space via invCtm
      const tm = mupdf.Matrix.concat([1, 0, skewC, -1, dispX, dispBaseY + idx * lineHeight], invCtm);
      const tmStr = tm.map((n) => Number(n).toFixed(3)).join(' ');
      parts.push(`${tmStr} Tm ${encodeTextOperand(entry, line)} Tj`);
    });
    parts.push('ET Q');
    return parts.join(' ');
  };

  const finalizeSubsetting = () => {
    if (!usedTrueType) return;
    try {
      if (typeof pdfDoc.subsetFonts === 'function') {
        pdfDoc.subsetFonts();
      }
    } catch {
      // keep full embedded font if subsetting fails on unusual PDFs
    }
  };

  const destroy = () => {
    destroyQuietly(...fzFontsToDestroy);
  };

  return {
    getFont,
    encodeTextOperand,
    measureTextWidthPt,
    computeHorizontalScalePct,
    buildTextStreamOps,
    finalizeSubsetting,
    destroy,
  };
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

function writeFileAtomically(targetPath, bytes) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.pdfpro-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.pdf`);
  try {
    fs.writeFileSync(tmpPath, bytes);
    try {
      fs.renameSync(tmpPath, targetPath);
    } catch {
      // Fallback if Windows target file handle blocks rename overwrite
      fs.writeFileSync(targetPath, bytes);
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') {
      throw new Error('File sedang dibuka oleh aplikasi lain atau tidak memiliki izin tulis. Gunakan "Simpan Sebagai (Ctrl+Shift+S)" ke nama file baru.');
    }
    throw err;
  }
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
  let fontMgr = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();

    // TrueType + Builtin font manager with automatic PDF subsetting
    fontMgr = createPdfFontManager(mupdf, pdfDoc, 'PDFEdF');
    const gsCache = new Map();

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
      // Phase A: Load page geometry & surgically erase original PDF glyphs for any 'edit-text' edits
      let bounds = [0, 0, 595, 842];
      let invCtm = [1, 0, 0, -1, 0, 842];
      let page = null;
      const editTextItems = pageEdits.filter((e) => e.type === 'edit-text');
      try {
        page = pdfDoc.loadPage(pageIdx);
        bounds = page.getBounds();
        invCtm = mupdf.Matrix.invert(page.getTransform());
        const dispW = Math.max(1, bounds[2] - bounds[0]);
        const dispH = Math.max(1, bounds[3] - bounds[1]);

        if (editTextItems.length > 0) {
          for (const ed of editTextItems) {
            const ox = bounds[0] + (Number(ed.origXNorm ?? ed.xNorm) || 0) * dispW;
            const oy = bounds[1] + (Number(ed.origYNorm ?? ed.yNorm) || 0) * dispH;
            const ow = Math.max(2, (Number(ed.origWNorm ?? ed.wNorm) || 0.05) * dispW);
            const oh = Math.max(2, (Number(ed.origHNorm ?? ed.hNorm) || 0.02) * dispH);
            const padX = Math.min(0.4, ow * 0.02);
            const padY = Math.min(1.2, oh * 0.12);
            const rx0 = ox + padX;
            const ry0 = oy + padY;
            const rx1 = Math.max(rx0 + 0.5, ox + ow - padX);
            const ry1 = Math.max(ry0 + 0.5, oy + oh - padY);
            const annot = page.createAnnotation('Redact');
            annot.setQuadPoints([[rx0, ry0, rx1, ry0, rx0, ry1, rx1, ry1]]);
            annot.update();
            destroyQuietly(annot);
          }
          // black_boxes=false, REDACT_IMAGE_NONE=0, REDACT_LINE_ART_NONE=0, REDACT_TEXT_REMOVE=0
          page.applyRedactions(false, 0, 0, 0);
        }
      } finally {
        destroyQuietly(page);
      }

      // Phase B: Re-fetch pageObj after redaction and append crisp vector edits
      const pageObj = pdfDoc.findPage(pageIdx);
      const [x0, y0, x1, y1] = getPageBox(pageObj);
      const pw = Math.max(1, x1 - x0);
      const ph = Math.max(1, y1 - y0);
      const dispW = Math.max(1, bounds[2] - bounds[0]);
      const dispH = Math.max(1, bounds[3] - bounds[1]);

      const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
      const usedFonts = new Map();
      const usedGs = new Map();
      const usedXObj = new Map();
      const ops = [];

      for (const ed of pageEdits) {
        const gs = getGsRef(ed.opacity ?? 1);
        usedGs.set(gs.resName, gs.ref);

        if (ed.type === 'edit-text') {
          const newText = String(ed.text ?? '');
          if (!newText.trim()) continue; // Deleted text line cleanly!
          const needsUnicode = !isWinAnsiSafe(newText.replace(/\n/g, ' '));
          const fontEntry = fontMgr.getFont(ed.fontFamily || 'Arial', Boolean(ed.bold), Boolean(ed.italic), needsUnicode);
          usedFonts.set(fontEntry.resName, fontEntry.fObj);

          const fontSize = Math.max(5, Math.min(120, Number(ed.fontSize) || 12));
          const lineHeight = fontSize * 1.25;
          const lines = newText.split('\n');
          const dispX = bounds[0] + (Number(ed.xNorm) || 0) * dispW;
          const dispBaseY =
            ed.baselineYNorm !== undefined && ed.baselineYNorm !== null
              ? bounds[1] + Number(ed.baselineYNorm) * dispH
              : bounds[1] + (Number(ed.yNorm) || 0) * dispH + fontSize * 0.85;

          // Calibrate horizontal character pitch (Tz) to original PDF line width if font family wasn't manually switched
          const keptMatchedFont = !ed.origMatchedFontFamily || ed.fontFamily === ed.origMatchedFontFamily;
          const tzPct = keptMatchedFont
            ? fontMgr.computeHorizontalScalePct(fontEntry, ed.origText, ed.origWidthPt, fontSize)
            : 100;

          ops.push(
            fontMgr.buildTextStreamOps({
              entry: fontEntry,
              lines,
              dispX,
              dispBaseY,
              fontSize,
              lineHeight,
              invCtm,
              rgb01: hexToRgb01(ed.color || '#0f172a'),
              tzPct,
              gsResName: gs.resName,
            })
          );
        } else if (ed.type === 'whiteout') {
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
          const needsUnicode = !isWinAnsiSafe(String(ed.text).replace(/\n/g, ' '));
          const fontEntry = fontMgr.getFont(ed.fontFamily || 'Arial', Boolean(ed.bold), Boolean(ed.italic), needsUnicode);
          usedFonts.set(fontEntry.resName, fontEntry.fObj);

          const fontSize = Math.max(5, Math.min(120, Number(ed.fontSize) || 14));
          const lineHeight = fontSize * 1.25;
          const lines = String(ed.text).split('\n');
          const dispX = bounds[0] + (Number(ed.xNorm) || 0.1) * dispW;
          const dispTopY = bounds[1] + (Number(ed.yNorm) || 0.1) * dispH;
          const dispBaseY = dispTopY + fontSize * 0.88;

          if (ed.bgColor && ed.bgColor !== 'none' && ed.bgColor !== 'transparent') {
            const maxLineW = Math.max(...lines.map((l) => fontMgr.measureTextWidthPt(fontEntry, l, fontSize)), fontSize * 2);
            const estW = maxLineW + 8;
            const estH = lines.length * lineHeight + 4;
            const tx = x0 + (Number(ed.xNorm) || 0.1) * pw;
            const topY = y1 - (Number(ed.yNorm) || 0.1) * ph;
            const [br, bg, bb] = hexToRgb01(ed.bgColor);
            ops.push(`q /${gs.resName} gs ${br} ${bg} ${bb} rg ${(tx - 3).toFixed(2)} ${(topY - estH + 2).toFixed(2)} ${estW.toFixed(2)} ${estH.toFixed(2)} re f Q`);
          }

          ops.push(
            fontMgr.buildTextStreamOps({
              entry: fontEntry,
              lines,
              dispX,
              dispBaseY,
              fontSize,
              lineHeight,
              invCtm,
              rgb01: hexToRgb01(ed.color || '#0f172a'),
              tzPct: 100,
              gsResName: gs.resName,
            })
          );
        } else if (ed.type === 'stamp') {
          const stampGs = getGsRef(ed.opacity ?? 0.85);
          usedGs.set(stampGs.resName, stampGs.ref);
          const fontRef = fontMgr.getFont('Helvetica', true, false);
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

    fontMgr.finalizeSubsetting();
    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_edited.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    writeFileAtomically(finalPath, outBytes);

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
    if (fontMgr) fontMgr.destroy();
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 2. FIND & REPLACE TEXT IN PDF (SURGICAL GLYPH ERASE + MATCHING TRUETYPE WRITE)
// ============================================================================
async function findAndReplaceText({
  filePath,
  password = '',
  findText = '',
  replaceText = '',
  caseSensitive = false,
  textColor = null,
  bgColor = null,
  outputPath = null,
}) {
  if (!findText || !String(findText).trim()) {
    return { ok: false, error: 'Masukkan teks lama yang ingin dicari dan diganti.' };
  }
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;
  let fontMgr = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    fontMgr = createPdfFontManager(mupdf, pdfDoc, 'PDFEdRepF');

    let totalReplaced = 0;
    const perPage = [];

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let stext = null;
      try {
        page = pdfDoc.loadPage(i);
        const invCtm = mupdf.Matrix.invert(page.getTransform());
        const { segments } = walkPageTextSegments(page, i);

        stext = page.toStructuredText('preserve-whitespace');
        const pageStr = stext.asText() || '';
        const escaped = String(findText).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(escaped, caseSensitive ? 'g' : 'gi');
        const matchedVariants = new Set();
        let m;
        while ((m = re.exec(pageStr)) !== null) {
          if (m[0]) matchedVariants.add(m[0]);
        }

        const matchStyle = (minX, minY, maxX, maxY) => {
          const cx = (minX + maxX) / 2;
          const cy = (minY + maxY) / 2;
          let best = null;
          let bestArea = 0;
          for (const seg of segments) {
            const ox = Math.max(0, Math.min(maxX, seg.maxX) - Math.max(minX, seg.minX));
            const oy = Math.max(0, Math.min(maxY, seg.maxY) - Math.max(minY, seg.minY));
            const area = ox * oy;
            if (area > bestArea) {
              bestArea = area;
              best = seg;
            } else if (!best && cx >= seg.minX - 4 && cx <= seg.maxX + 4 && cy >= seg.minY - 4 && cy <= seg.maxY + 4) {
              best = seg;
            }
          }
          return best;
        };

        const replacements = [];
        for (const variant of matchedVariants) {
          const hitGroups = page.search(variant);
          for (const quadList of hitGroups) {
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
              const style = matchStyle(minX, minY, maxX, maxY);
              replacements.push({ variant, quadList, minX, minY, maxX, maxY, style });
            }
          }
        }

        if (replacements.length === 0) continue;

        // Permanently remove ONLY the matched glyphs (preserving background colors, borders & adjacent punctuation)
        for (const rep of replacements) {
          const tightened = rep.quadList.map((q) => {
            const qMinX = Math.min(q[0], q[2], q[4], q[6]);
            const qMaxX = Math.max(q[0], q[2], q[4], q[6]);
            const qMinY = Math.min(q[1], q[3], q[5], q[7]);
            const qMaxY = Math.max(q[1], q[3], q[5], q[7]);
            const px = Math.min(0.45, (qMaxX - qMinX) * 0.02);
            const py = Math.min(1.0, (qMaxY - qMinY) * 0.1);
            const x0 = qMinX + px;
            const x1 = Math.max(x0 + 0.5, qMaxX - px);
            const y0 = qMinY + py;
            const y1 = Math.max(y0 + 0.5, qMaxY - py);
            return [x0, y0, x1, y0, x0, y1, x1, y1];
          });
          const annot = page.createAnnotation('Redact');
          annot.setQuadPoints(tightened);
          annot.update();
          destroyQuietly(annot);
        }
        page.applyRedactions(false, 0, 0, 0);

        const pageObj = pdfDoc.findPage(i);
        const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
        const usedFonts = new Map();
        const ops = [];

        for (const rep of replacements) {
          if (!replaceText) continue;
          const boxH = Math.max(8, rep.maxY - rep.minY);
          const fontSize = rep.style?.fontSize || Math.max(7, Math.min(48, +(boxH * 0.76).toFixed(1)));
          const fontEntry = fontMgr.getFont(
            rep.style?.fontFamily || 'Arial',
            Boolean(rep.style?.bold),
            Boolean(rep.style?.italic),
            !isWinAnsiSafe(replaceText)
          );
          usedFonts.set(fontEntry.resName, fontEntry.fObj);

          const effectiveColor = textColor || rep.style?.color || '#0f172a';
          const baselineY = rep.style?.baselineY ?? rep.maxY - boxH * 0.2;
          const tzPct = fontMgr.computeHorizontalScalePct(fontEntry, rep.variant, rep.maxX - rep.minX, fontSize);

          ops.push(
            fontMgr.buildTextStreamOps({
              entry: fontEntry,
              lines: [String(replaceText)],
              dispX: rep.minX,
              dispBaseY: baselineY,
              fontSize,
              lineHeight: fontSize * 1.25,
              invCtm,
              rgb01: hexToRgb01(effectiveColor),
              tzPct,
            })
          );
        }

        if (ops.length > 0) {
          const fDict = ensureSubDict('Font');
          for (const [k, v] of usedFonts.entries()) fDict.put(k, v);
          appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
        }
        totalReplaced += replacements.length;
        perPage.push({ pageNumber: i + 1, count: replacements.length });
      } finally {
        destroyQuietly(stext, page);
      }
    }

    if (totalReplaced === 0) {
      return { ok: false, error: `Teks "${findText}" tidak ditemukan di dalam PDF ini.` };
    }

    fontMgr.finalizeSubsetting();
    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_replaced.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    writeFileAtomically(finalPath, outBytes);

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
    if (fontMgr) fontMgr.destroy();
    destroyQuietly(savedBuf, pdfDoc);
  }
}

module.exports = {
  getAvailableFonts,
  extractEditableTextLines,
  applyCanvasEdits,
  findAndReplaceText,
};
