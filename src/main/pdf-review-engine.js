const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');
const fontCatalog = require('./font-catalog');

let mupdfPromise = null;
const fontBytesCache = new Map();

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
  const clean = String(hex || '#f59e0b').replace('#', '').trim();
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, '0');
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return [
    Number.isFinite(r) ? +(r / 255).toFixed(4) : 0.96,
    Number.isFinite(g) ? +(g / 255).toFixed(4) : 0.62,
    Number.isFinite(b) ? +(b / 255).toFixed(4) : 0.04,
  ];
}

function rgb01ToHex(arr, fallback = '#f59e0b') {
  if (!Array.isArray(arr) || arr.length === 0) return fallback;
  const r = arr[0] ?? 0;
  const g = arr.length >= 3 ? arr[1] : r;
  const b = arr.length >= 3 ? arr[2] : r;
  const byte = (v) => Math.max(0, Math.min(255, Math.round(Number(v) * 255))).toString(16).padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function escapePdfLiteral(str) {
  return String(str || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, (ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0xff ? `\\${code.toString(8).padStart(3, '0')}` : '?';
    });
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolveSavePath(explicitOutputPath, fallbackAutoPath) {
  if (explicitOutputPath) {
    fs.mkdirSync(path.dirname(explicitOutputPath), { recursive: true });
    return explicitOutputPath;
  }
  const dir = path.dirname(fallbackAutoPath);
  const ext = path.extname(fallbackAutoPath);
  const base = path.basename(fallbackAutoPath, ext);
  fs.mkdirSync(dir, { recursive: true });
  let candidate = fallbackAutoPath;
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${counter})${ext}`);
    counter++;
  }
  return candidate;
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

// ============================================================================
// 1. STICKY NOTES & COMMENTS PANEL (READ, ADD, EDIT, DELETE, EXPORT SUMMARY)
// ============================================================================
async function listComments({ filePath, password = '' }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const comments = [];

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      try {
        page = pdfDoc.loadPage(i);
        const b = page.getBounds();
        const pw = Math.max(1, b[2] - b[0]);
        const ph = Math.max(1, b[3] - b[1]);
        const annots = page.getAnnotations() || [];

        annots.forEach((a, aIdx) => {
          try {
            const type = a.getType ? a.getType() : '';
            if (['Widget', 'Link', 'Popup'].includes(type)) return;
            const contents = a.getContents ? String(a.getContents() || '') : '';
            if (type !== 'Text' && type !== 'FreeText' && !contents.trim()) return;

            const rect = a.getBounds ? a.getBounds() : a.getRect();
            const color = a.getColor ? rgb01ToHex(a.getColor(), '#f59e0b') : '#f59e0b';
            comments.push({
              uid: `p${i}-a${aIdx}`,
              pageIndex: i,
              annotIndex: aIdx,
              type,
              author: (a.getAuthor && a.getAuthor()) || 'Pengguna',
              subject: (a.getSubject && a.getSubject()) || (type === 'Text' ? 'Catatan Tempel' : type),
              contents,
              color,
              xNorm: Math.max(0, Math.min(1, (rect[0] - b[0]) / pw)),
              yNorm: Math.max(0, Math.min(1, (rect[1] - b[1]) / ph)),
              modifiedAt: a.getModificationDate ? String(a.getModificationDate() || '') : '',
            });
          } finally {
            destroyQuietly(a);
          }
        });
      } finally {
        destroyQuietly(page);
      }
    }

    return { ok: true, pageCount: totalPages, comments };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membaca komentar PDF.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

async function saveComments({
  filePath,
  password = '',
  additions = [], // [{ pageIndex, xNorm, yNorm, author, subject, contents, color }]
  updates = [], // [{ pageIndex, annotIndex, author, subject, contents }]
  deletions = [], // [{ pageIndex, annotIndex }]
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();

    // Group updates & deletions per page
    const updMap = new Map();
    for (const u of updates || []) {
      const k = `${u.pageIndex}:${u.annotIndex}`;
      updMap.set(k, u);
    }
    const delSet = new Set((deletions || []).map((d) => `${d.pageIndex}:${d.annotIndex}`));

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      try {
        page = pdfDoc.loadPage(i);
        const b = page.getBounds();
        const pw = Math.max(1, b[2] - b[0]);
        const ph = Math.max(1, b[3] - b[1]);

        const annots = page.getAnnotations() || [];
        const toDelete = [];
        annots.forEach((a, aIdx) => {
          const k = `${i}:${aIdx}`;
          if (delSet.has(k)) {
            toDelete.push(a);
          } else if (updMap.has(k)) {
            const u = updMap.get(k);
            if (u.author !== undefined && a.setAuthor) a.setAuthor(String(u.author));
            if (u.subject !== undefined && a.setSubject) a.setSubject(String(u.subject));
            if (u.contents !== undefined && a.setContents) a.setContents(String(u.contents));
            a.update();
          }
        });
        for (const a of toDelete) {
          page.deleteAnnotation(a);
        }
        annots.forEach((a) => destroyQuietly(a));

        // Add new Sticky Notes on this page
        for (const add of (additions || []).filter((x) => Number(x.pageIndex) === i)) {
          const annot = page.createAnnotation('Text');
          const dx = b[0] + (Number(add.xNorm) || 0.2) * pw;
          const dy = b[1] + (Number(add.yNorm) || 0.2) * ph;
          annot.setRect([dx, dy, dx + 22, dy + 22]);
          if (annot.setIcon) annot.setIcon('Comment');
          if (annot.setAuthor) annot.setAuthor(String(add.author || 'Pengguna'));
          if (annot.setSubject) annot.setSubject(String(add.subject || 'Catatan Tempel'));
          if (annot.setContents) annot.setContents(String(add.contents || ''));
          if (annot.setColor) annot.setColor(hexToRgb01(add.color || '#f59e0b'));
          if (annot.setPopup) annot.setPopup([dx + 26, dy, dx + 230, dy + 110]);
          annot.update();
          destroyQuietly(annot);
        }
      } finally {
        destroyQuietly(page);
      }
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_commented.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      addedCount: (additions || []).length,
      updatedCount: (updates || []).length,
      deletedCount: (deletions || []).length,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menyimpan komentar PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

async function exportCommentsSummary({ filePath, password = '', outputPath = null }) {
  const res = await listComments({ filePath, password });
  if (!res.ok) return res;

  const isHtml = outputPath && path.extname(outputPath).toLowerCase() === '.html';
  const defaultOut = path.join(
    path.dirname(filePath),
    `${path.basename(filePath, path.extname(filePath))}_komentar.txt`
  );
  const finalPath = resolveSavePath(outputPath, defaultOut);

  let content = '';
  if (isHtml) {
    const rows = res.comments
      .map(
        (c, i) =>
          `<tr><td>${i + 1}</td><td>Hal ${c.pageIndex + 1}</td><td>${escapeHtml(c.author)}</td><td>${escapeHtml(c.subject)}</td><td>${escapeHtml(c.contents)}</td></tr>`
      )
      .join('');
    content = `<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Ringkasan Komentar PDF</title>
    <style>body{font-family:'Segoe UI',sans-serif;padding:24px;color:#0f172a;}table{width:100%;border-collapse:collapse;}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left;font-size:13px;}th{background:#eff6ff;}</style></head>
    <body><h1>Ringkasan Komentar: ${escapeHtml(path.basename(filePath))}</h1><p>Total: ${res.comments.length} komentar</p>
    <table><thead><tr><th>#</th><th>Halaman</th><th>Penulis</th><th>Topik</th><th>Isi Komentar</th></tr></thead><tbody>${rows || '<tr><td colspan="5">Tidak ada komentar.</td></tr>'}</tbody></table></body></html>`;
  } else {
    const lines = [
      `RINGKASAN KOMENTAR PDF: ${path.basename(filePath)}`,
      `Total Komentar: ${res.comments.length}`,
      '======================================================',
    ];
    res.comments.forEach((c, idx) => {
      lines.push(`\n[${idx + 1}] Halaman ${c.pageIndex + 1} | ${c.author} — ${c.subject}`);
      lines.push(`    ${c.contents}`);
    });
    content = lines.join('\n');
  }

  fs.writeFileSync(finalPath, content, 'utf8');
  return {
    ok: true,
    outputPath: finalPath,
    outputFileName: path.basename(finalPath),
    count: res.comments.length,
  };
}

// ============================================================================
// 2. BOOKMARKS (OUTLINE TREE) & HYPERLINKS EDITOR
// ============================================================================
function flattenOutlineItems(items, depth = 0, out = []) {
  for (const it of items || []) {
    out.push({
      title: String(it.title || '(Tanpa Judul)').trim(),
      pageNumber: (Number.isInteger(it.page) ? it.page : 0) + 1,
      level: depth,
    });
    if (Array.isArray(it.down) && it.down.length > 0) {
      flattenOutlineItems(it.down, depth + 1, out);
    }
  }
  return out;
}

async function getBookmarksAndLinks({ filePath, password = '' }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    let rawOutline = [];
    try {
      rawOutline = pdfDoc.loadOutline() || [];
    } catch {
      rawOutline = [];
    }
    const bookmarks = flattenOutlineItems(rawOutline);

    const links = [];
    for (let i = 0; i < totalPages; i++) {
      let page = null;
      try {
        page = pdfDoc.loadPage(i);
        const b = page.getBounds();
        const pw = Math.max(1, b[2] - b[0]);
        const ph = Math.max(1, b[3] - b[1]);
        const pageLinks = page.getLinks ? page.getLinks() || [] : [];
        pageLinks.forEach((lk, lIdx) => {
          try {
            const rect = lk.getBounds ? lk.getBounds() : [0, 0, 100, 20];
            const uri = lk.getURI ? String(lk.getURI() || '') : '';
            const isInternal = uri.startsWith('#');
            links.push({
              uid: `p${i}-l${lIdx}`,
              pageIndex: i,
              uri,
              kind: isInternal ? 'page' : 'url',
              targetPage: isInternal ? Math.max(1, parseInt(uri.replace(/\D/g, ''), 10) || 1) : 1,
              xNorm: Math.max(0, Math.min(1, (rect[0] - b[0]) / pw)),
              yNorm: Math.max(0, Math.min(1, (rect[1] - b[1]) / ph)),
              wNorm: Math.max(0.02, Math.min(1, (rect[2] - rect[0]) / pw)),
              hNorm: Math.max(0.015, Math.min(1, (rect[3] - rect[1]) / ph)),
            });
          } finally {
            destroyQuietly(lk);
          }
        });
      } finally {
        destroyQuietly(page);
      }
    }

    return { ok: true, pageCount: totalPages, bookmarks, links };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membaca Daftar Isi & Hyperlink PDF.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

async function saveBookmarksAndLinks({
  filePath,
  password = '',
  bookmarks = [], // [{ title, pageNumber }]
  newLinks = [], // [{ pageIndex, kind: 'url'|'page', url, targetPage, label, xNorm, yNorm, wNorm, hNorm }]
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const root = pdfDoc.getTrailer().get('Root').resolve();

    // 1. Rebuild clean /Outlines tree in Catalog
    if (Array.isArray(bookmarks)) {
      if (bookmarks.length === 0) {
        try {
          root.delete('Outlines');
        } catch {
          // ignore
        }
      } else {
        const outlinesDict = pdfDoc.newDictionary();
        outlinesDict.put('Type', pdfDoc.newName('Outlines'));
        outlinesDict.put('Count', bookmarks.length);
        const outlinesRef = pdfDoc.addObject(outlinesDict);

        const itemRefs = [];
        const itemDicts = [];
        for (const bm of bookmarks) {
          const pIdx = Math.max(0, Math.min((parseInt(bm.pageNumber, 10) || 1) - 1, totalPages - 1));
          const pageObj = pdfDoc.findPage(pIdx);
          const itemDict = pdfDoc.newDictionary();
          itemDict.put('Title', pdfDoc.newString(String(bm.title || `Halaman ${pIdx + 1}`)));
          itemDict.put('Parent', outlinesRef);
          const destArr = pdfDoc.newArray();
          destArr.push(pageObj);
          destArr.push(pdfDoc.newName('Fit'));
          itemDict.put('Dest', destArr);
          const ref = pdfDoc.addObject(itemDict);
          itemDicts.push(itemDict);
          itemRefs.push(ref);
        }

        for (let k = 0; k < itemDicts.length; k++) {
          if (k > 0) itemDicts[k].put('Prev', itemRefs[k - 1]);
          if (k < itemDicts.length - 1) itemDicts[k].put('Next', itemRefs[k + 1]);
        }
        outlinesDict.put('First', itemRefs[0]);
        outlinesDict.put('Last', itemRefs[itemRefs.length - 1]);
        root.put('Outlines', outlinesRef);
        root.put('PageMode', pdfDoc.newName('UseOutlines'));
      }
    }

    // 2. Add clickable Hyperlinks (/Link annotations + optional visible blue underlined label)
    let linksAdded = 0;
    let labelFontObj = null;
    for (const lk of newLinks || []) {
      const pIdx = Math.max(0, Math.min(Number(lk.pageIndex) || 0, totalPages - 1));
      const pageObj = pdfDoc.findPage(pIdx);
      const [x0, y0, x1, y1] = getPageBox(pageObj);
      const pw = Math.max(1, x1 - x0);
      const ph = Math.max(1, y1 - y0);

      const rx = x0 + (Number(lk.xNorm) || 0.1) * pw;
      const rw = Math.max(24, (Number(lk.wNorm) || 0.25) * pw);
      const rh = Math.max(16, (Number(lk.hNorm) || 0.032) * ph);
      const ry = y1 - (Number(lk.yNorm) || 0.1) * ph - rh;

      const linkDict = pdfDoc.newDictionary();
      linkDict.put('Type', pdfDoc.newName('Annot'));
      linkDict.put('Subtype', pdfDoc.newName('Link'));
      const rectArr = pdfDoc.newArray();
      rectArr.push(rx);
      rectArr.push(ry);
      rectArr.push(rx + rw);
      rectArr.push(ry + rh);
      linkDict.put('Rect', rectArr);
      const borderArr = pdfDoc.newArray();
      borderArr.push(0);
      borderArr.push(0);
      borderArr.push(lk.showBorder ? 1 : 0);
      linkDict.put('Border', borderArr);
      const colArr = pdfDoc.newArray();
      colArr.push(0.14);
      colArr.push(0.39);
      colArr.push(0.92);
      linkDict.put('C', colArr);

      if (lk.kind === 'page') {
        const targetIdx = Math.max(0, Math.min((parseInt(lk.targetPage, 10) || 1) - 1, totalPages - 1));
        const destArr = pdfDoc.newArray();
        destArr.push(pdfDoc.findPage(targetIdx));
        destArr.push(pdfDoc.newName('Fit'));
        linkDict.put('Dest', destArr);
      } else {
        const actionDict = pdfDoc.newDictionary();
        actionDict.put('Type', pdfDoc.newName('Action'));
        actionDict.put('S', pdfDoc.newName('URI'));
        actionDict.put('URI', pdfDoc.newString(String(lk.url || 'https://example.com')));
        linkDict.put('A', actionDict);
      }

      const linkRef = pdfDoc.addObject(linkDict);
      let annots = pageObj.get('Annots');
      if (!annots || annots.isNull()) {
        annots = pdfDoc.newArray();
        pageObj.put('Annots', annots);
      } else if (annots.isIndirect()) {
        annots = annots.resolve();
      }
      annots.push(linkRef);

      // Optional visible blue underlined link text
      if (lk.label && String(lk.label).trim()) {
        if (!labelFontObj) labelFontObj = pdfDoc.addSimpleFont(new mupdf.Font('Helvetica'));
        const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
        ensureSubDict('Font').put('PDFLnkF', labelFontObj);
        const fz = Math.max(9, Math.min(18, +(rh * 0.62).toFixed(1)));
        const txtY = ry + (rh - fz * 0.72) / 2;
        const ops = `q 0.14 0.39 0.92 rg 0.14 0.39 0.92 RG 0.8 w BT /PDFLnkF ${fz} Tf ${(rx + 3).toFixed(2)} ${txtY.toFixed(2)} Td (${escapePdfLiteral(lk.label.trim())}) Tj ET ${(rx + 3).toFixed(2)} ${(txtY - 2).toFixed(2)} m ${(rx + rw - 3).toFixed(2)} ${(txtY - 2).toFixed(2)} l S Q`;
        appendOverlayStream(pdfDoc, pageObj, ops);
      }
      linksAdded++;
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_bookmarks_links.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      bookmarkCount: Array.isArray(bookmarks) ? bookmarks.length : 0,
      linksAdded,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menyimpan Daftar Isi & Hyperlink.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 3. MEASURE TOOL (STAMP VECTOR DISTANCE / PERIMETER / AREA CALLOUTS TO PDF)
// ============================================================================
async function stampMeasurements({ filePath, password = '', measurements = [], outputPath = null }) {
  if (!measurements || measurements.length === 0) {
    return { ok: false, error: 'Belum ada pengukuran yang dibuat untuk ditanam ke PDF.' };
  }
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const fontObj = pdfDoc.addSimpleFont(new mupdf.Font('Helvetica-Bold'));

    const byPage = new Map();
    for (const m of measurements) {
      const pIdx = Math.max(0, Math.min(Number(m.pageIndex) || 0, totalPages - 1));
      if (!byPage.has(pIdx)) byPage.set(pIdx, []);
      byPage.get(pIdx).push(m);
    }

    for (const [pIdx, list] of byPage.entries()) {
      const pageObj = pdfDoc.findPage(pIdx);
      const [x0, y0, x1, y1] = getPageBox(pageObj);
      const pw = Math.max(1, x1 - x0);
      const ph = Math.max(1, y1 - y0);
      const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
      ensureSubDict('Font').put('PDFMsrF', fontObj);

      const ops = [];
      for (const m of list) {
        const pts = (m.points || []).map((p) => ({
          x: x0 + (Number(p.xNorm) || 0) * pw,
          y: y1 - (Number(p.yNorm) || 0) * ph,
        }));
        if (pts.length < 2) continue;
        const [r, g, b] = hexToRgb01(m.color || '#dc2626');
        const cmds = pts.map((p, idx) => `${p.x.toFixed(2)} ${p.y.toFixed(2)} ${idx === 0 ? 'm' : 'l'}`);
        if (m.mode === 'area' && pts.length >= 3) cmds.push('h');
        ops.push(`q 1.6 w ${r} ${g} ${b} RG ${cmds.join(' ')} S Q`);

        // Endpoint dots
        for (const p of pts) {
          ops.push(`q ${r} ${g} ${b} rg ${(p.x - 2.5).toFixed(2)} ${(p.y - 2.5).toFixed(2)} 5 5 re f Q`);
        }

        // Measurement label badge at centroid
        const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
        const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
        const label = String(m.label || '');
        if (label) {
          const boxW = Math.max(46, label.length * 5.8 + 10);
          ops.push(
            `q 1 1 1 rg ${r} ${g} ${b} RG 0.9 w ${(cx - boxW / 2).toFixed(2)} ${(cy + 4).toFixed(2)} ${boxW.toFixed(2)} 15 re B ${r} ${g} ${b} rg BT /PDFMsrF 9 Tf ${(cx - boxW / 2 + 5).toFixed(2)} ${(cy + 8.5).toFixed(2)} Td (${escapePdfLiteral(label)}) Tj ET Q`
          );
        }
      }

      if (ops.length > 0) appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_measured.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      count: measurements.length,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menanamkan hasil pengukuran ke PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 4. BATES NUMBERING (LEGAL SEQUENTIAL BATCH NUMBERING + CSV LOG INDEX)
// ============================================================================
async function applyBatesNumbering({
  filePaths = [],
  password = '',
  prefix = 'DOC-',
  suffix = '',
  startNumber = 1,
  digits = 6,
  position = 'bottom-right',
  fontFamily = 'Courier New',
  fontSize = 10,
  color = '#0f172a',
  marginPt = 28,
  outputMode = 'folder', // 'folder' | 'zip'
  outputDir = null,
  zipPath = null,
}) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    return { ok: false, error: 'Tambahkan minimal satu file PDF untuk penomoran Bates.' };
  }
  const mupdf = await getMuPDF();
  const padLen = Math.max(3, Math.min(10, parseInt(digits, 10) || 6));
  const sz = Math.max(7, Math.min(28, Number(fontSize) || 10));
  const margin = Math.max(12, Math.min(120, Number(marginPt) || 28));
  const [r, g, b] = hexToRgb01(color);

  const desc = fontCatalog.resolveFontDescriptor(fontFamily, false, false);
  const useTT = desc.kind === 'truetype' && desc.filePath;
  if (useTT && !fontBytesCache.has(desc.filePath)) {
    fontBytesCache.set(desc.filePath, fs.readFileSync(desc.filePath));
  }

  let cursor = Math.max(0, parseInt(startNumber, 10) || 1);
  const logRows = ['No,Nama File Asal,Jumlah Halaman,Bates Awal,Bates Akhir'];
  const zip = outputMode === 'zip' ? new JSZip() : null;
  const outputFiles = [];
  let totalPagesNumbered = 0;

  try {
    if (outputMode !== 'zip' && outputDir) {
      fs.mkdirSync(outputDir, { recursive: true });
    }

    for (let fIdx = 0; fIdx < filePaths.length; fIdx++) {
      const fp = filePaths[fIdx];
      let pdfDoc = null;
      let fzFont = null;
      let savedBuf = null;
      try {
        pdfDoc = openAuthenticatedPdf(mupdf, fp, password);
        const pageCount = pdfDoc.countPages();
        fzFont = useTT
          ? new mupdf.Font(desc.postScript || desc.family, fontBytesCache.get(desc.filePath), desc.subfontIndex || 0)
          : new mupdf.Font(desc.pdfFontName || 'Courier');
        const fontObj = useTT ? pdfDoc.addSimpleFont(fzFont, 'Latin') : pdfDoc.addSimpleFont(fzFont);

        const batesStart = `${prefix}${String(cursor).padStart(padLen, '0')}${suffix}`;
        let batesEnd = batesStart;

        for (let i = 0; i < pageCount; i++) {
          const code = `${prefix}${String(cursor).padStart(padLen, '0')}${suffix}`;
          batesEnd = code;
          cursor++;
          totalPagesNumbered++;

          const pageObj = pdfDoc.findPage(i);
          const [x0, y0, x1, y1] = getPageBox(pageObj);
          let tw = 0;
          for (const ch of code) {
            try {
              tw += fzFont.advanceGlyph(fzFont.encodeCharacter(ch), 0) * sz;
            } catch {
              tw += sz * 0.6;
            }
          }
          const tx = position.endsWith('left')
            ? x0 + margin
            : position.endsWith('right')
            ? x1 - margin - tw
            : x0 + (x1 - x0 - tw) / 2;
          const ty = position.startsWith('top') ? y1 - margin - sz * 0.7 : y0 + margin;

          const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
          ensureSubDict('Font').put('PDFBatesF', fontObj);
          appendOverlayStream(
            pdfDoc,
            pageObj,
            `q ${r} ${g} ${b} rg BT /PDFBatesF ${sz} Tf ${tx.toFixed(2)} ${ty.toFixed(2)} Td (${escapePdfLiteral(code)}) Tj ET Q`
          );
        }

        try {
          if (useTT && typeof pdfDoc.subsetFonts === 'function') pdfDoc.subsetFonts();
        } catch {
          // ignore
        }

        savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
        const outBytes = Buffer.from(savedBuf.asUint8Array());
        const outName = `${path.basename(fp, path.extname(fp))}_bates.pdf`;

        if (zip) {
          zip.file(outName, outBytes);
          outputFiles.push({ fileName: outName, batesStart, batesEnd, pageCount, size: outBytes.length });
        } else {
          const targetDir = outputDir || path.dirname(fp);
          const dest = resolveSavePath(path.join(targetDir, outName), path.join(targetDir, outName));
          fs.writeFileSync(dest, outBytes);
          outputFiles.push({ fileName: path.basename(dest), outputPath: dest, batesStart, batesEnd, pageCount, size: outBytes.length });
        }

        logRows.push(`${fIdx + 1},"${path.basename(fp).replace(/"/g, '""')}",${pageCount},"${batesStart}","${batesEnd}"`);
      } finally {
        destroyQuietly(savedBuf, fzFont, pdfDoc);
      }
    }

    const csvText = logRows.join('\n');
    let finalOutputPath = null;
    let totalSize = 0;

    if (zip) {
      zip.file('bates_index.csv', csvText);
      const zipBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      const finalZip = resolveSavePath(zipPath, path.join(path.dirname(filePaths[0]), 'bates_numbered.zip'));
      fs.writeFileSync(finalZip, zipBuf);
      finalOutputPath = finalZip;
      totalSize = zipBuf.length;
    } else {
      const targetDir = outputDir || path.dirname(filePaths[0]);
      const logPath = path.join(targetDir, 'bates_index.csv');
      fs.writeFileSync(logPath, csvText, 'utf8');
      finalOutputPath = outputFiles[0]?.outputPath || targetDir;
      totalSize = outputFiles.reduce((a, f) => a + f.size, 0);
    }

    return {
      ok: true,
      outputMode,
      outputPath: finalOutputPath,
      outputFileName: path.basename(finalOutputPath),
      outputSize: totalSize,
      fileCount: outputFiles.length,
      totalPagesNumbered,
      firstBates: outputFiles[0]?.batesStart || '',
      lastBates: outputFiles[outputFiles.length - 1]?.batesEnd || '',
      files: outputFiles,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menerapkan penomoran Bates.' };
  }
}

module.exports = {
  listComments,
  saveComments,
  exportCommentsSummary,
  getBookmarksAndLinks,
  saveBookmarksAndLinks,
  stampMeasurements,
  applyBatesNumbering,
};
