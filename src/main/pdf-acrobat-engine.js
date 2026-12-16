const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Tesseract = require('tesseract.js');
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

function parsePageRangeIndices(rangeText, totalPages) {
  const clean = String(rangeText || '').trim();
  if (!clean) return Array.from({ length: totalPages }, (_, i) => i);
  const set = new Set();
  for (const part of clean.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token.includes('-')) {
      const [aRaw, bRaw] = token.split('-');
      const a = Math.max(1, Math.min(totalPages, parseInt(aRaw, 10) || 1));
      const b = bRaw === 'end' ? totalPages : Math.max(1, Math.min(totalPages, parseInt(bRaw, 10) || totalPages));
      for (let p = Math.min(a, b); p <= Math.max(a, b); p++) set.add(p - 1);
    } else {
      const p = parseInt(token, 10);
      if (Number.isFinite(p) && p >= 1 && p <= totalPages) set.add(p - 1);
    }
  }
  const arr = Array.from(set).sort((a, b) => a - b);
  return arr.length > 0 ? arr : Array.from({ length: totalPages }, (_, i) => i);
}

function safeResolve(obj) {
  if (!obj || (typeof obj.isNull === 'function' && obj.isNull())) return null;
  try {
    const r = typeof obj.isIndirect === 'function' && obj.isIndirect() ? obj.resolve() : obj;
    return !r || (typeof r.isNull === 'function' && r.isNull()) ? null : r;
  } catch {
    return null;
  }
}

function getPageBox(pageObj) {
  let box = pageObj.getInheritable('CropBox');
  if (!box || box.isNull()) box = pageObj.getInheritable('MediaBox');
  const resolved = safeResolve(box);
  if (resolved && resolved.isArray() && resolved.length >= 4) {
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

function resolveTessdataDir() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'assets', 'tessdata') : '',
    process.resourcesPath ? path.join(process.resourcesPath, 'tessdata') : '',
    path.join(__dirname, '..', '..', 'assets', 'tessdata'),
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, 'eng.traineddata.gz'))) {
      return dir;
    }
  }
  return path.join(__dirname, '..', '..', 'assets', 'tessdata');
}

function renderPreviewDataUrl(mupdf, pdfDoc, pageIndex = 0, maxEdge = 620) {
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
// 1. OFFLINE OCR (SCAN PDF -> SEARCHABLE & EDITABLE PDF WITH INVISIBLE TEXT LAYER)
// ============================================================================
async function runOcrPdf(
  { filePath, password = '', language = 'ind+eng', pageRange = '', dpi = 220, outputPath = null },
  onProgress = null
) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;
  let worker = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const indices = parsePageRangeIndices(pageRange, totalPages);

    const tessDir = resolveTessdataDir();
    const langCode = ['ind', 'eng', 'ind+eng'].includes(language) ? language : 'ind+eng';
    worker = await Tesseract.createWorker(langCode, 1, {
      langPath: tessDir,
      cachePath: os.tmpdir(),
      gzip: true,
    });

    const ocrFont = new mupdf.Font('Helvetica');
    const ocrFontObj = pdfDoc.addSimpleFont(ocrFont);
    const extractedPages = [];
    let totalWords = 0;
    let confSum = 0;
    let confCount = 0;

    try {
      for (let idxPos = 0; idxPos < indices.length; idxPos++) {
        const pageIdx = indices[idxPos];
        if (typeof onProgress === 'function') {
          onProgress({
            current: idxPos + 1,
            total: indices.length,
            pageNumber: pageIdx + 1,
            percent: Math.round(((idxPos + 0.2) / indices.length) * 100),
          });
        }

        let page = null;
        let pix = null;
        try {
          page = pdfDoc.loadPage(pageIdx);
          const bounds = page.getBounds();
          const invCtm = mupdf.Matrix.invert(page.getTransform());
          const pageW = Math.max(1, bounds[2] - bounds[0]);
          const pageH = Math.max(1, bounds[3] - bounds[1]);

          const reqScale = Math.max(1.5, Math.min(3.5, (Number(dpi) || 220) / 72));
          const safeScale = Math.min(reqScale, 2600 / Math.max(pageW, pageH));
          pix = page.toPixmap(mupdf.Matrix.scale(safeScale, safeScale), mupdf.ColorSpace.DeviceRGB, false, true);
          const pixW = pix.getWidth();
          const pixH = pix.getHeight();
          const pngBytes = Buffer.from(pix.asPNG());

          const rec = await worker.recognize(pngBytes, {}, { blocks: true });
          const pageText = (rec?.data?.text || '').trim();
          extractedPages.push(`--- Halaman ${pageIdx + 1} ---\n${pageText}`);
          if (Number.isFinite(rec?.data?.confidence)) {
            confSum += rec.data.confidence;
            confCount++;
          }

          // Build invisible vector text overlay (3 Tr) at exact OCR line coordinates!
          const ops = ['q BT 3 Tr'];
          let pageWordCount = 0;

          const blocks = rec?.data?.blocks || [];
          for (const block of blocks) {
            for (const para of block.paragraphs || []) {
              for (const line of para.lines || []) {
                const words = (line.words || []).filter((w) => w?.text && String(w.text).trim());
                if (words.length === 0) continue;
                const lineText = words.map((w) => String(w.text).trim()).join(' ');
                if (!lineText) continue;

                const lb = line.bbox;
                if (!lb || lb.x1 <= lb.x0 || lb.y1 <= lb.y0) continue;

                const dispX0 = bounds[0] + (lb.x0 / pixW) * pageW;
                const dispX1 = bounds[0] + (lb.x1 / pixW) * pageW;
                const dispY0 = bounds[1] + (lb.y0 / pixH) * pageH;
                const dispY1 = bounds[1] + (lb.y1 / pixH) * pageH;
                const boxW = Math.max(4, dispX1 - dispX0);
                const boxH = Math.max(5, dispY1 - dispY0);
                const fontSize = Math.max(5, Math.min(72, +(boxH * 0.85).toFixed(1)));
                const dispBaseY = dispY1 - boxH * 0.16;

                // Measure natural width in Helvetica and scale Tz horizontally so Ctrl+F highlights align 1:1
                let natW = 0;
                for (const ch of lineText) {
                  try {
                    natW += ocrFont.advanceGlyph(ocrFont.encodeCharacter(ch), 0) * fontSize;
                  } catch {
                    natW += fontSize * 0.5;
                  }
                }
                const tz = natW > 2 ? Math.max(40, Math.min(220, +((boxW / natW) * 100).toFixed(1))) : 100;
                const tm = mupdf.Matrix.concat([1, 0, 0, -1, dispX0, dispBaseY], invCtm);
                const tmStr = tm.map((n) => Number(n).toFixed(3)).join(' ');
                ops.push(`/PDFOcrF ${fontSize} Tf ${tz} Tz ${tmStr} Tm (${escapePdfLiteral(lineText)}) Tj`);
                pageWordCount += words.length;
              }
            }
          }
          ops.push('ET Q');

          if (pageWordCount > 0) {
            const pageObj = pdfDoc.findPage(pageIdx);
            const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
            const fDict = ensureSubDict('Font');
            fDict.put('PDFOcrF', ocrFontObj);
            appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
            totalWords += pageWordCount;
          }
        } finally {
          destroyQuietly(pix, page);
        }

        if (typeof onProgress === 'function') {
          onProgress({
            current: idxPos + 1,
            total: indices.length,
            pageNumber: pageIdx + 1,
            percent: Math.round(((idxPos + 1) / indices.length) * 100),
          });
        }
      }
    } finally {
      destroyQuietly(ocrFont);
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_ocr.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      pagesProcessed: indices.length,
      totalWords,
      avgConfidence: confCount > 0 ? Math.round(confSum / confCount) : 0,
      extractedText: extractedPages.join('\n\n'),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menjalankan OCR PDF.' };
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // ignore
      }
    }
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 2. INTERACTIVE PDF FORMS (ACROFORM: READ, FILL, CREATE NEW FIELDS, & FLATTEN)
// ============================================================================
async function inspectFormFields({ filePath, password = '' }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const fields = [];

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      try {
        page = pdfDoc.loadPage(i);
        const b = page.getBounds();
        const pw = Math.max(1, b[2] - b[0]);
        const ph = Math.max(1, b[3] - b[1]);
        const widgets = page.getWidgets() || [];

        widgets.forEach((w, wIdx) => {
          try {
            const rect = w.getBounds ? w.getBounds() : w.getRect();
            let kind = 'text';
            if (w.isCheckbox && w.isCheckbox()) kind = 'checkbox';
            else if (w.isRadioButton && w.isRadioButton()) kind = 'radio';
            else if (w.isComboBox && w.isComboBox()) kind = 'dropdown';
            else if (w.isListBox && w.isListBox()) kind = 'listbox';
            else if (w.isPushButton && w.isPushButton()) kind = 'button';

            if (kind === 'button') return;

            let options = [];
            if (kind === 'dropdown' || kind === 'listbox') {
              try {
                options = w.getOptions ? w.getOptions() || [] : [];
              } catch {
                options = [];
              }
            }

            const rawVal = w.getValue ? String(w.getValue() ?? '') : '';
            fields.push({
              uid: `p${i}-w${wIdx}`,
              pageIndex: i,
              widgetIndex: wIdx,
              name: (w.getName && w.getName()) || `Field_${i + 1}_${wIdx + 1}`,
              label: (w.getLabel && w.getLabel()) || (w.getName && w.getName()) || `Kolom ${wIdx + 1}`,
              kind,
              value: kind === 'checkbox' || kind === 'radio' ? rawVal !== '' && rawVal.toLowerCase() !== 'off' : rawVal,
              rawValue: rawVal,
              multiline: Boolean(w.isMultiline && w.isMultiline()),
              readOnly: Boolean(w.isReadOnly && w.isReadOnly()),
              options,
              xNorm: Math.max(0, Math.min(1, (rect[0] - b[0]) / pw)),
              yNorm: Math.max(0, Math.min(1, (rect[1] - b[1]) / ph)),
              wNorm: Math.max(0.015, Math.min(1, (rect[2] - rect[0]) / pw)),
              hNorm: Math.max(0.015, Math.min(1, (rect[3] - rect[1]) / ph)),
            });
          } finally {
            destroyQuietly(w);
          }
        });
      } finally {
        destroyQuietly(page);
      }
    }

    return {
      ok: true,
      pageCount: totalPages,
      fieldCount: fields.length,
      fields,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membaca kolom formulir PDF.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

async function fillAndCreateFormFields({
  filePath,
  password = '',
  updates = [], // [{ pageIndex, widgetIndex, kind, value }]
  newFields = [], // [{ pageIndex, kind: 'text'|'checkbox'|'dropdown', name, value, options: [], xNorm, yNorm, wNorm, hNorm, fontSize }]
  flatten = false,
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();

    // 1. Update existing AcroForm widgets
    const updatesByPage = new Map();
    for (const u of updates || []) {
      const pIdx = Math.max(0, Math.min(Number(u.pageIndex) || 0, totalPages - 1));
      if (!updatesByPage.has(pIdx)) updatesByPage.set(pIdx, []);
      updatesByPage.get(pIdx).push(u);
    }

    let updatedCount = 0;
    for (const [pIdx, list] of updatesByPage.entries()) {
      let page = null;
      try {
        page = pdfDoc.loadPage(pIdx);
        const widgets = page.getWidgets() || [];
        for (const u of list) {
          const w = widgets[u.widgetIndex];
          if (!w) continue;
          if (w.isReadOnly && w.isReadOnly()) continue;

          if (u.kind === 'checkbox' || u.kind === 'radio') {
            const curRaw = String((w.getValue && w.getValue()) ?? '');
            const curChecked = curRaw !== '' && curRaw.toLowerCase() !== 'off';
            const wantChecked = Boolean(u.value);
            if (curChecked !== wantChecked && typeof w.toggle === 'function') {
              w.toggle();
              w.update();
              updatedCount++;
            }
          } else if (u.kind === 'dropdown' || u.kind === 'listbox') {
            if (typeof w.setChoiceValue === 'function') {
              w.setChoiceValue(String(u.value ?? ''));
              w.update();
              updatedCount++;
            }
          } else {
            if (typeof w.setTextValue === 'function') {
              w.setTextValue(String(u.value ?? ''));
              w.update();
              updatedCount++;
            }
          }
        }
        widgets.forEach((w) => destroyQuietly(w));
      } finally {
        destroyQuietly(page);
      }
    }

    // 2. Create brand-new interactive AcroForm fields!
    let createdCount = 0;
    if (Array.isArray(newFields) && newFields.length > 0) {
      const root = pdfDoc.getTrailer().get('Root').resolve();
      let acroForm = root.get('AcroForm');
      if (!acroForm || acroForm.isNull()) {
        acroForm = pdfDoc.newDictionary();
        acroForm.put('Fields', pdfDoc.newArray());
        acroForm.put('NeedAppearances', pdfDoc.newBoolean(true));
        const dr = pdfDoc.newDictionary();
        const drFont = pdfDoc.newDictionary();
        drFont.put('Helv', pdfDoc.addSimpleFont(new mupdf.Font('Helvetica')));
        drFont.put('ZaDb', pdfDoc.addSimpleFont(new mupdf.Font('ZapfDingbats')));
        dr.put('Font', drFont);
        acroForm.put('DR', dr);
        acroForm.put('DA', pdfDoc.newString('/Helv 11 Tf 0 g'));
        root.put('AcroForm', pdfDoc.addObject(acroForm));
      } else {
        acroForm = acroForm.resolve();
        acroForm.put('NeedAppearances', pdfDoc.newBoolean(true));
      }

      let acroFields = acroForm.get('Fields');
      if (!acroFields || acroFields.isNull()) {
        acroFields = pdfDoc.newArray();
        acroForm.put('Fields', acroFields);
      } else if (acroFields.isIndirect()) {
        acroFields = acroFields.resolve();
      }

      for (const nf of newFields) {
        const pIdx = Math.max(0, Math.min(Number(nf.pageIndex) || 0, totalPages - 1));
        const pageObj = pdfDoc.findPage(pIdx);
        const [x0, y0, x1, y1] = getPageBox(pageObj);
        const pw = Math.max(1, x1 - x0);
        const ph = Math.max(1, y1 - y0);

        const rx = x0 + (Number(nf.xNorm) || 0.1) * pw;
        const rw = Math.max(14, (Number(nf.wNorm) || (nf.kind === 'checkbox' ? 0.032 : 0.28)) * pw);
        const rh = Math.max(14, (Number(nf.hNorm) || (nf.kind === 'checkbox' ? 0.024 : 0.035)) * ph);
        const ry = y1 - (Number(nf.yNorm) || 0.1) * ph - rh;

        const fieldDict = pdfDoc.newDictionary();
        fieldDict.put('Type', pdfDoc.newName('Annot'));
        fieldDict.put('Subtype', pdfDoc.newName('Widget'));
        const rectArr = pdfDoc.newArray();
        rectArr.push(rx);
        rectArr.push(ry);
        rectArr.push(rx + rw);
        rectArr.push(ry + rh);
        fieldDict.put('Rect', rectArr);
        fieldDict.put('P', pageObj);
        fieldDict.put('F', 4); // Printable
        fieldDict.put('T', pdfDoc.newString(String(nf.name || `Kolom_${createdCount + 1}`)));

        const mk = pdfDoc.newDictionary();
        const borderCol = pdfDoc.newArray();
        borderCol.push(0.25);
        borderCol.push(0.45);
        borderCol.push(0.85);
        mk.put('BC', borderCol);
        const bgCol = pdfDoc.newArray();
        bgCol.push(0.95);
        bgCol.push(0.97);
        bgCol.push(1.0);
        mk.put('BG', bgCol);
        fieldDict.put('MK', mk);

        const bs = pdfDoc.newDictionary();
        bs.put('W', 1);
        bs.put('S', pdfDoc.newName('S'));
        fieldDict.put('BS', bs);

        if (nf.kind === 'checkbox') {
          fieldDict.put('FT', pdfDoc.newName('Btn'));
          const checked = Boolean(nf.value);
          const stateName = pdfDoc.newName(checked ? 'Yes' : 'Off');
          fieldDict.put('V', stateName);
          fieldDict.put('AS', stateName);
          mk.put('CA', pdfDoc.newString('4')); // ZapfDingbats checkmark
          // Add clean normal appearance streams for Yes & Off so EVERY viewer displays checkbox crisply
          const apDict = pdfDoc.newDictionary();
          const nDict = pdfDoc.newDictionary();
          const boxBbox = [0, 0, rw, rh];
          const offStream = pdfDoc.addStream(
            `q 0.96 0.97 1 rg 0 0 ${rw.toFixed(2)} ${rh.toFixed(2)} re f 0.25 0.45 0.85 RG 1 w 0.5 0.5 ${(rw - 1).toFixed(2)} ${(rh - 1).toFixed(2)} re S Q`,
            { Type: 'XObject', Subtype: 'Form', BBox: boxBbox }
          );
          const yesStream = pdfDoc.addStream(
            `q 0.15 0.39 0.92 rg 0 0 ${rw.toFixed(2)} ${rh.toFixed(2)} re f 1 1 1 RG 1.8 w ${(rw * 0.22).toFixed(2)} ${(rh * 0.52).toFixed(2)} m ${(rw * 0.42).toFixed(2)} ${(rh * 0.26).toFixed(2)} l ${(rw * 0.8).toFixed(2)} ${(rh * 0.76).toFixed(2)} l S Q`,
            { Type: 'XObject', Subtype: 'Form', BBox: boxBbox }
          );
          nDict.put('Off', offStream);
          nDict.put('Yes', yesStream);
          apDict.put('N', nDict);
          fieldDict.put('AP', apDict);
        } else if (nf.kind === 'dropdown') {
          fieldDict.put('FT', pdfDoc.newName('Ch'));
          fieldDict.put('Ff', 131072); // Combo flag
          const optArr = pdfDoc.newArray();
          const opts = Array.isArray(nf.options) && nf.options.length > 0 ? nf.options : ['Pilihan 1', 'Pilihan 2'];
          opts.forEach((o) => optArr.push(pdfDoc.newString(String(o))));
          fieldDict.put('Opt', optArr);
          const val = String(nf.value || opts[0] || '');
          fieldDict.put('V', pdfDoc.newString(val));
          fieldDict.put('DA', pdfDoc.newString(`/Helv ${Number(nf.fontSize) || 11} Tf 0.06 0.09 0.16 rg`));
        } else {
          fieldDict.put('FT', pdfDoc.newName('Tx'));
          if (nf.multiline) fieldDict.put('Ff', 4096);
          fieldDict.put('V', pdfDoc.newString(String(nf.value || '')));
          fieldDict.put('DA', pdfDoc.newString(`/Helv ${Number(nf.fontSize) || 11} Tf 0.06 0.09 0.16 rg`));
        }

        const fieldRef = pdfDoc.addObject(fieldDict);
        acroFields.push(fieldRef);

        let annots = pageObj.get('Annots');
        if (!annots || annots.isNull()) {
          annots = pdfDoc.newArray();
          pageObj.put('Annots', annots);
        } else if (annots.isIndirect()) {
          annots = annots.resolve();
        }
        annots.push(fieldRef);
        createdCount++;
      }

      // Regenerate clean widget appearances on modified pages via MuPDF
      for (const nf of newFields) {
        const pIdx = Math.max(0, Math.min(Number(nf.pageIndex) || 0, totalPages - 1));
        let p = null;
        try {
          p = pdfDoc.loadPage(pIdx);
          const ws = p.getWidgets() || [];
          ws.forEach((w) => {
            try {
              w.update();
            } catch {
              // ignore
            } finally {
              destroyQuietly(w);
            }
          });
        } finally {
          destroyQuietly(p);
        }
      }
    }

    if (flatten) {
      pdfDoc.bake(false, true);
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_form.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      updatedCount,
      createdCount,
      flattened: Boolean(flatten),
      previewDataUrl: renderPreviewDataUrl(mupdf, pdfDoc, 0, 620),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menyimpan formulir PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 3. COMPARE TWO PDFs (TEXT LCS DIFF + PIXEL-LEVEL VISUAL DIFF + REPORT EXPORT)
// ============================================================================
function diffLineArrays(linesA, linesB) {
  const m = linesA.length;
  const n = linesB.length;
  // DP LCS table (bounded cleanly for fast execution)
  if (m * n > 250000) {
    const setA = new Set(linesA);
    const setB = new Set(linesB);
    const out = [];
    for (const l of linesA) out.push({ type: setB.has(l) ? 'same' : 'removed', text: l });
    for (const l of linesB) if (!setA.has(l)) out.push({ type: 'added', text: l });
    return out;
  }

  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (linesA[i] === linesB[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const result = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (linesA[i] === linesB[j]) {
      result.push({ type: 'same', text: linesA[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ type: 'removed', text: linesA[i] });
      i++;
    } else {
      result.push({ type: 'added', text: linesB[j] });
      j++;
    }
  }
  while (i < m) result.push({ type: 'removed', text: linesA[i++] });
  while (j < n) result.push({ type: 'added', text: linesB[j++] });
  return result;
}

async function comparePdfs({ filePathA, passwordA = '', filePathB, passwordB = '', exportReportPath = null }) {
  const mupdf = await getMuPDF();
  let docA = null;
  let docB = null;

  try {
    docA = openAuthenticatedPdf(mupdf, filePathA, passwordA);
    docB = openAuthenticatedPdf(mupdf, filePathB, passwordB);

    const pagesA = docA.countPages();
    const pagesB = docB.countPages();
    const maxPages = Math.max(pagesA, pagesB);

    const pageComparisons = [];
    let totalAdded = 0;
    let totalRemoved = 0;
    let visualChangedPages = 0;

    for (let i = 0; i < maxPages; i++) {
      let pA = null;
      let pB = null;
      let stA = null;
      let stB = null;
      let pixA = null;
      let pixB = null;
      let diffPix = null;
      try {
        let linesA = [];
        let linesB = [];
        let imgADataUrl = null;
        let imgBDataUrl = null;
        let diffDataUrl = null;
        let visualDiffPercent = 0;

        if (i < pagesA) {
          pA = docA.loadPage(i);
          stA = pA.toStructuredText('preserve-whitespace');
          linesA = (stA.asText() || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const bA = pA.getBounds();
          const sA = Math.min(1.1, 560 / Math.max(1, bA[2] - bA[0], bA[3] - bA[1]));
          pixA = pA.toPixmap(mupdf.Matrix.scale(sA, sA), mupdf.ColorSpace.DeviceRGB, false, true);
          imgADataUrl = `data:image/png;base64,${Buffer.from(pixA.asPNG()).toString('base64')}`;
        }

        if (i < pagesB) {
          pB = docB.loadPage(i);
          stB = pB.toStructuredText('preserve-whitespace');
          linesB = (stB.asText() || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          const bB = pB.getBounds();
          const sB = Math.min(1.1, 560 / Math.max(1, bB[2] - bB[0], bB[3] - bB[1]));
          pixB = pB.toPixmap(mupdf.Matrix.scale(sB, sB), mupdf.ColorSpace.DeviceRGB, false, true);
          imgBDataUrl = `data:image/png;base64,${Buffer.from(pixB.asPNG()).toString('base64')}`;
        }

        const textDiff = diffLineArrays(linesA, linesB);
        const added = textDiff.filter((d) => d.type === 'added').length;
        const removed = textDiff.filter((d) => d.type === 'removed').length;
        totalAdded += added;
        totalRemoved += removed;

        // Pixel-level visual diff image
        if (pixA && pixB) {
          const w = Math.max(pixA.getWidth(), pixB.getWidth());
          const h = Math.max(pixA.getHeight(), pixB.getHeight());
          const wA = pixA.getWidth();
          const hA = pixA.getHeight();
          const wB = pixB.getWidth();
          const hB = pixB.getHeight();
          const bufA = pixA.getPixels();
          const bufB = pixB.getPixels();
          const outSamples = new Uint8Array(w * h * 3);
          let changedPx = 0;

          for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
              const outIdx = (y * w + x) * 3;
              const inA = x < wA && y < hA;
              const inB = x < wB && y < hB;
              const idxA = (y * wA + x) * 3;
              const idxB = (y * wB + x) * 3;
              const rA = inA ? bufA[idxA] : 255;
              const gA = inA ? bufA[idxA + 1] : 255;
              const bA = inA ? bufA[idxA + 2] : 255;
              const rB = inB ? bufB[idxB] : 255;
              const gB = inB ? bufB[idxB + 1] : 255;
              const bB = inB ? bufB[idxB + 2] : 255;

              const delta = Math.abs(rA - rB) + Math.abs(gA - gB) + Math.abs(bA - bB);
              if (delta > 36) {
                changedPx++;
                // Highlight changed pixels in vivid red/crimson
                outSamples[outIdx] = 225;
                outSamples[outIdx + 1] = 29;
                outSamples[outIdx + 2] = 72;
              } else {
                // Soft lightened grayscale context of unchanged content
                const lum = Math.round(0.299 * rB + 0.587 * gB + 0.114 * bB);
                const soft = Math.min(255, Math.round(lum * 0.45 + 140));
                outSamples[outIdx] = soft;
                outSamples[outIdx + 1] = soft;
                outSamples[outIdx + 2] = soft;
              }
            }
          }

          visualDiffPercent = +((changedPx / Math.max(1, w * h)) * 100).toFixed(2);
          if (visualDiffPercent > 0.01) visualChangedPages++;
          diffPix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
          diffPix.getPixels().set(outSamples);
          diffDataUrl = `data:image/png;base64,${Buffer.from(diffPix.asPNG()).toString('base64')}`;
        } else {
          visualDiffPercent = 100;
          visualChangedPages++;
        }

        pageComparisons.push({
          pageNumber: i + 1,
          hasChanges: added > 0 || removed > 0 || visualDiffPercent > 0.01,
          addedCount: added,
          removedCount: removed,
          visualDiffPercent,
          textDiff: textDiff.filter((d) => d.type !== 'same').slice(0, 120),
          imgADataUrl,
          imgBDataUrl,
          diffDataUrl,
        });
      } finally {
        destroyQuietly(diffPix, pixB, pixA, stB, stA, pB, pA);
      }
    }

    let reportPath = null;
    if (exportReportPath) {
      const htmlPages = pageComparisons
        .map(
          (pg) => `
          <section class="pg">
            <h2>Halaman ${pg.pageNumber} ${pg.hasChanges ? `<span class="chg">+${pg.addedCount} / -${pg.removedCount} • Visual ${pg.visualDiffPercent}% berbeda</span>` : `<span class="ok">Identik</span>`}</h2>
            <div class="imgs">
              <div><h4>Dokumen Lama</h4>${pg.imgADataUrl ? `<img src="${pg.imgADataUrl}" />` : '<em>Tidak ada halaman</em>'}</div>
              <div><h4>Dokumen Baru</h4>${pg.imgBDataUrl ? `<img src="${pg.imgBDataUrl}" />` : '<em>Tidak ada halaman</em>'}</div>
              <div><h4>Sorotan Perbedaan</h4>${pg.diffDataUrl ? `<img src="${pg.diffDataUrl}" />` : '<em>Halaman berbeda jumlah</em>'}</div>
            </div>
            ${
              pg.textDiff.length
                ? `<div class="diffs">${pg.textDiff
                    .map((d) => `<div class="line ${d.type}">${d.type === 'added' ? '+ ' : '- '}${escapeHtml(d.text)}</div>`)
                    .join('')}</div>`
                : ''
            }
          </section>`
        )
        .join('\n');

      const reportHtml = `<!doctype html><html lang="id"><head><meta charset="utf-8"><title>Laporan Perbandingan PDF</title>
      <style>
        body{font-family:'Segoe UI',sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:24px;}
        .hdr{background:#fff;padding:18px 22px;border-radius:10px;border:1px solid #e2e8f0;margin-bottom:18px;}
        .pg{background:#fff;padding:18px;border-radius:10px;border:1px solid #e2e8f0;margin-bottom:18px;}
        .imgs{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;}
        .imgs img{width:100%;border:1px solid #cbd5e1;border-radius:4px;}
        .chg{color:#dc2626;font-size:13px;font-weight:600;margin-left:8px;}
        .ok{color:#059669;font-size:13px;font-weight:600;margin-left:8px;}
        .diffs{margin-top:12px;font-family:Consolas,monospace;font-size:12px;}
        .line{padding:4px 8px;border-radius:4px;margin-bottom:3px;}
        .line.added{background:#dcfce7;color:#166534;}
        .line.removed{background:#fee2e2;color:#991b1b;text-decoration:line-through;}
      </style></head><body>
      <div class="hdr"><h1>Laporan Perbandingan 2 PDF</h1>
      <p><strong>Dokumen Lama:</strong> ${escapeHtml(path.basename(filePathA))} (${pagesA} hal) &nbsp;|&nbsp; <strong>Dokumen Baru:</strong> ${escapeHtml(path.basename(filePathB))} (${pagesB} hal)</p>
      <p><strong>Ringkasan:</strong> +${totalAdded} baris ditambah, -${totalRemoved} baris dihapus, ${visualChangedPages} halaman memiliki perbedaan visual.</p></div>
      ${htmlPages}</body></html>`;
      fs.mkdirSync(path.dirname(exportReportPath), { recursive: true });
      fs.writeFileSync(exportReportPath, reportHtml, 'utf8');
      reportPath = exportReportPath;
    }

    return {
      ok: true,
      fileNameA: path.basename(filePathA),
      fileNameB: path.basename(filePathB),
      pagesA,
      pagesB,
      totalAdded,
      totalRemoved,
      visualChangedPages,
      identical: totalAdded === 0 && totalRemoved === 0 && visualChangedPages === 0,
      pages: pageComparisons,
      reportPath,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membandingkan dua dokumen PDF.' };
  } finally {
    destroyQuietly(docB, docA);
  }
}

// ============================================================================
// 4. CROP PAGES (VISUAL CROP BOX PER PAGE / ALL / ODD / EVEN / RANGE)
// ============================================================================
async function cropPdfPages({
  filePath,
  password = '',
  cropNorm = { left: 0.05, top: 0.05, right: 0.95, bottom: 0.95 },
  pageScope = 'all', // 'all' | 'current' | 'odd' | 'even' | 'custom'
  currentPageIndex = 0,
  pageRange = '',
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();

    let targetIndices = [];
    if (pageScope === 'current') {
      targetIndices = [Math.max(0, Math.min(Number(currentPageIndex) || 0, totalPages - 1))];
    } else if (pageScope === 'odd') {
      for (let i = 0; i < totalPages; i += 2) targetIndices.push(i);
    } else if (pageScope === 'even') {
      for (let i = 1; i < totalPages; i += 2) targetIndices.push(i);
    } else if (pageScope === 'custom') {
      targetIndices = parsePageRangeIndices(pageRange, totalPages);
    } else {
      targetIndices = Array.from({ length: totalPages }, (_, i) => i);
    }

    const leftN = Math.max(0, Math.min(0.95, Number(cropNorm.left) || 0));
    const topN = Math.max(0, Math.min(0.95, Number(cropNorm.top) || 0));
    const rightN = Math.max(leftN + 0.05, Math.min(1, Number(cropNorm.right) || 1));
    const bottomN = Math.max(topN + 0.05, Math.min(1, Number(cropNorm.bottom) || 1));

    for (const idx of targetIndices) {
      const pageObj = pdfDoc.findPage(idx);
      const [x0, y0, x1, y1] = getPageBox(pageObj);
      const pw = Math.max(1, x1 - x0);
      const ph = Math.max(1, y1 - y0);

      const newX0 = +(x0 + leftN * pw).toFixed(2);
      const newX1 = +(x0 + rightN * pw).toFixed(2);
      const newY1 = +(y1 - topN * ph).toFixed(2);
      const newY0 = +(y1 - bottomN * ph).toFixed(2);

      const boxArr = pdfDoc.newArray();
      boxArr.push(newX0);
      boxArr.push(newY0);
      boxArr.push(newX1);
      boxArr.push(newY1);
      pageObj.put('CropBox', boxArr);
      pageObj.put('MediaBox', boxArr);
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=2');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_cropped.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      croppedPages: targetIndices.length,
      totalPages,
      previewDataUrl: renderPreviewDataUrl(mupdf, pdfDoc, targetIndices[0] || 0, 620),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal memotong halaman PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 5. FULL HEADER & FOOTER (6 ZONES + AUTO DATE/PAGE/FILENAME + TRUETYPE FONTS)
// ============================================================================
async function applyHeaderFooter({
  filePath,
  password = '',
  header = { left: '', center: '', right: '' },
  footer = { left: '', center: '', right: '' },
  fontFamily = 'Arial',
  fontSize = 10,
  bold = false,
  italic = false,
  color = '#334155',
  marginX = 36,
  marginY = 24,
  startPage = 1,
  pageRange = '',
  previewOnly = false,
  outputPath = null,
}) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;
  let fzFont = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const indices = parsePageRangeIndices(pageRange, totalPages);
    const targetIndices = previewOnly ? [indices[0] ?? 0] : indices;

    const desc = fontCatalog.resolveFontDescriptor(fontFamily, Boolean(bold), Boolean(italic));
    let fontObj;
    if (desc.kind === 'truetype' && desc.filePath) {
      if (!fontBytesCache.has(desc.filePath)) fontBytesCache.set(desc.filePath, fs.readFileSync(desc.filePath));
      fzFont = new mupdf.Font(desc.postScript || desc.family, fontBytesCache.get(desc.filePath), desc.subfontIndex || 0);
      fontObj = pdfDoc.addSimpleFont(fzFont, 'Latin');
    } else {
      fzFont = new mupdf.Font(desc.pdfFontName || 'Helvetica');
      fontObj = pdfDoc.addSimpleFont(fzFont);
    }

    const sz = Math.max(6, Math.min(36, Number(fontSize) || 10));
    const mx = Math.max(10, Math.min(180, Number(marginX) || 36));
    const my = Math.max(10, Math.min(140, Number(marginY) || 24));
    const [r, g, b] = hexToRgb01(color);
    const nowStr = new Date().toLocaleDateString('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const fileNameClean = path.basename(filePath, path.extname(filePath));

    const expandTokens = (tpl, pageIdx) =>
      String(tpl || '')
        .replace(/\{page\}|\{n\}/gi, String((Number(startPage) || 1) + pageIdx))
        .replace(/\{total\}/gi, String(totalPages))
        .replace(/\{date\}|\{tanggal\}/gi, nowStr)
        .replace(/\{filename\}|\{file\}/gi, fileNameClean)
        .trim();

    const measureW = (txt) => {
      let w = 0;
      for (const ch of txt) {
        try {
          w += fzFont.advanceGlyph(fzFont.encodeCharacter(ch), 0) * sz;
        } catch {
          w += sz * 0.5;
        }
      }
      return w;
    };

    for (const idx of targetIndices) {
      const pageObj = pdfDoc.findPage(idx);
      const [x0, y0, x1, y1] = getPageBox(pageObj);
      const ops = [];

      const drawZone = (rawTpl, align, isTop) => {
        const txt = expandTokens(rawTpl, idx);
        if (!txt) return;
        const tw = measureW(txt);
        const tx =
          align === 'left'
            ? x0 + mx
            : align === 'right'
            ? x1 - mx - tw
            : x0 + (x1 - x0 - tw) / 2;
        const ty = isTop ? y1 - my - sz * 0.7 : y0 + my;
        ops.push(`q ${r} ${g} ${b} rg BT /PDFHFF ${sz} Tf ${tx.toFixed(2)} ${ty.toFixed(2)} Td (${escapePdfLiteral(txt)}) Tj ET Q`);
      };

      drawZone(header?.left, 'left', true);
      drawZone(header?.center, 'center', true);
      drawZone(header?.right, 'right', true);
      drawZone(footer?.left, 'left', false);
      drawZone(footer?.center, 'center', false);
      drawZone(footer?.right, 'right', false);

      if (ops.length > 0) {
        const { ensureSubDict } = ensurePageResources(pdfDoc, pageObj);
        const fDict = ensureSubDict('Font');
        fDict.put('PDFHFF', fontObj);
        appendOverlayStream(pdfDoc, pageObj, ops.join('\n'));
      }
    }

    if (previewOnly) {
      return {
        ok: true,
        previewDataUrl: renderPreviewDataUrl(mupdf, pdfDoc, targetIndices[0] || 0, 620),
      };
    }

    try {
      if (desc.kind === 'truetype' && typeof pdfDoc.subsetFonts === 'function') pdfDoc.subsetFonts();
    } catch {
      // ignore
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_headerfooter.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      pagesModified: targetIndices.length,
      previewDataUrl: renderPreviewDataUrl(mupdf, pdfDoc, targetIndices[0] || 0, 620),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menerapkan Header & Footer.' };
  } finally {
    destroyQuietly(fzFont, savedBuf, pdfDoc);
  }
}

// ============================================================================
// 6. FLATTEN PDF (BAKE ALL ANNOTATIONS, COMMENTS & FORM WIDGETS PERMANENTLY)
// ============================================================================
async function flattenPdf({ filePath, password = '', flattenAnnots = true, flattenForms = true, outputPath = null }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();

    let beforeAnnots = 0;
    let beforeWidgets = 0;
    for (let i = 0; i < totalPages; i++) {
      const p = pdfDoc.loadPage(i);
      try {
        const annots = p.getAnnotations() || [];
        const widgets = p.getWidgets() || [];
        beforeAnnots += annots.length;
        beforeWidgets += widgets.length;
        annots.forEach((a) => destroyQuietly(a));
        widgets.forEach((w) => destroyQuietly(w));
      } finally {
        destroyQuietly(p);
      }
    }

    pdfDoc.bake(Boolean(flattenAnnots), Boolean(flattenForms));

    let afterAnnots = 0;
    let afterWidgets = 0;
    for (let i = 0; i < totalPages; i++) {
      const p = pdfDoc.loadPage(i);
      try {
        const annots = p.getAnnotations() || [];
        const widgets = p.getWidgets() || [];
        afterAnnots += annots.length;
        afterWidgets += widgets.length;
        annots.forEach((a) => destroyQuietly(a));
        widgets.forEach((w) => destroyQuietly(w));
      } finally {
        destroyQuietly(p);
      }
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_flattened.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      pageCount: totalPages,
      beforeAnnots,
      beforeWidgets,
      afterAnnots,
      afterWidgets,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal meratakan (Flatten) PDF.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

// ============================================================================
// 7. PREFLIGHT AUDIT, PRINT PRODUCTION (GRAYSCALE / CMYK), & PDF/A ARCHIVE
// ============================================================================
async function runPreflightAudit({ filePath, password = '' }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();
    const fileSize = fs.statSync(filePath).size;

    const pageSizes = new Set();
    let totalAnnots = 0;
    let totalWidgets = 0;
    let totalImages = 0;
    let lowDpiImages = 0;
    const embeddedFonts = new Set();
    const unembeddedFonts = new Set();
    const colorSpaces = new Set();

    const root = safeResolve(pdfDoc.getTrailer().get('Root'));
    const hasOutputIntent = Boolean(safeResolve(root?.get('OutputIntents')));
    const hasMetadataStream = Boolean(safeResolve(root?.get('Metadata')));
    const namesDict = safeResolve(root?.get('Names'));
    const hasJavaScript = Boolean(
      (namesDict && safeResolve(namesDict.get('JavaScript'))) ||
        safeResolve(root?.get('OpenAction'))
    );
    const trailer = pdfDoc.getTrailer();
    const isEncrypted = Boolean(safeResolve(trailer.get('Encrypt')));

    for (let i = 0; i < totalPages; i++) {
      const pageObj = pdfDoc.findPage(i);
      const [x0, y0, x1, y1] = getPageBox(pageObj);
      const wMm = Math.round(((x1 - x0) * 25.4) / 72);
      const hMm = Math.round(((y1 - y0) * 25.4) / 72);
      pageSizes.add(`${wMm}×${hMm} mm`);

      const p = pdfDoc.loadPage(i);
      try {
        const annots = p.getAnnotations() || [];
        const widgets = p.getWidgets() || [];
        totalAnnots += annots.length;
        totalWidgets += widgets.length;
        annots.forEach((a) => destroyQuietly(a));
        widgets.forEach((w) => destroyQuietly(w));
      } finally {
        destroyQuietly(p);
      }

      const res = safeResolve(pageObj.get('Resources'));
      if (res) {
        const fonts = safeResolve(res.get('Font'));
        if (fonts && fonts.isDictionary()) {
          fonts.forEach((fVal) => {
            try {
              const fObj = safeResolve(fVal);
              if (!fObj) return;
              const baseFont = fObj.get('BaseFont')?.asName?.() || 'Unknown';
              const desc = safeResolve(fObj.get('FontDescriptor'));
              const isDescendant = safeResolve(fObj.get('DescendantFonts'));
              let hasFile = false;
              if (desc && desc.isDictionary()) {
                hasFile = Boolean(
                  safeResolve(desc.get('FontFile')) ||
                    safeResolve(desc.get('FontFile2')) ||
                    safeResolve(desc.get('FontFile3'))
                );
              }
              if (!hasFile && isDescendant && isDescendant.isArray() && isDescendant.length > 0) {
                const subFont = safeResolve(isDescendant.get(0));
                const subDesc = safeResolve(subFont?.get('FontDescriptor'));
                if (subDesc && subDesc.isDictionary()) {
                  hasFile = Boolean(
                    safeResolve(subDesc.get('FontFile')) ||
                      safeResolve(subDesc.get('FontFile2')) ||
                      safeResolve(subDesc.get('FontFile3'))
                  );
                }
              }
              if (hasFile) embeddedFonts.add(baseFont);
              else unembeddedFonts.add(baseFont);
            } catch {
              // ignore
            }
          });
        }

        const xobjs = safeResolve(res.get('XObject'));
        if (xobjs && xobjs.isDictionary()) {
          xobjs.forEach((xVal) => {
            try {
              const xObj = safeResolve(xVal);
              if (xObj && xObj.get('Subtype')?.asName?.() === 'Image') {
                totalImages++;
                const iw = xObj.get('Width')?.asNumber?.() || 0;
                const ih = xObj.get('Height')?.asNumber?.() || 0;
                const cs = safeResolve(xObj.get('ColorSpace'));
                let csName = cs?.asName?.() || (cs?.isArray?.() ? cs.get(0)?.asName?.() : 'DeviceRGB');
                if (csName === 'ICCBased' && cs?.isArray?.() && cs.length > 1) {
                  const icc = safeResolve(cs.get(1));
                  const nCh = icc?.get?.('N')?.asNumber?.();
                  if (nCh === 1) csName = 'ICCBased (Gray)';
                  else if (nCh === 3) csName = 'ICCBased (RGB)';
                  else if (nCh === 4) csName = 'ICCBased (CMYK)';
                }
                if (csName) colorSpaces.add(csName);
                if (iw > 0 && ih > 0 && Math.max(iw, ih) < 600) {
                  lowDpiImages++;
                }
              }
            } catch {
              // ignore
            }
          });
        }
      }
    }

    const checks = [
      {
        label: 'Bebas Enkripsi (Syarat PDF/A & Cetak Offset)',
        status: isEncrypted ? 'warn' : 'pass',
        detail: isEncrypted ? 'File masih terenkripsi' : 'Bebas enkripsi',
      },
      {
        label: 'Embedding Font',
        status: unembeddedFonts.size > 0 ? 'warn' : 'pass',
        detail:
          unembeddedFonts.size > 0
            ? `${embeddedFonts.size} tertanam, ${unembeddedFonts.size} belum tertanam (${Array.from(unembeddedFonts).slice(0, 4).join(', ')})`
            : `${embeddedFonts.size} font tertanam penuh`,
      },
      {
        label: 'Konsistensi Ukuran Halaman',
        status: pageSizes.size > 1 ? 'info' : 'pass',
        detail: Array.from(pageSizes).join(', '),
      },
      {
        label: 'Anotasi & Formulir Interaktif',
        status: totalAnnots + totalWidgets > 0 ? 'warn' : 'pass',
        detail: `${totalAnnots} anotasi, ${totalWidgets} kolom formulir`,
      },
      {
        label: 'Kualitas Gambar & Ruang Warna',
        status: lowDpiImages > 0 ? 'warn' : 'pass',
        detail: `${totalImages} gambar (${lowDpiImages} resolusi rendah) • Ruang warna: ${colorSpaces.size ? Array.from(colorSpaces).join(', ') : 'Standar RGB/Vektor'}`,
      },
      {
        label: 'Kepatuhan Arsip PDF/A (OutputIntent + XMP + Bebas Skrip)',
        status: hasOutputIntent && hasMetadataStream && !hasJavaScript && !isEncrypted ? 'pass' : 'warn',
        detail: `OutputIntent: ${hasOutputIntent ? 'Ya' : 'Belum'} • XMP: ${hasMetadataStream ? 'Ya' : 'Belum'} • JavaScript: ${hasJavaScript ? 'Ada' : 'Bersih'}`,
      },
    ];

    return {
      ok: true,
      fileName: path.basename(filePath),
      fileSize,
      pageCount: totalPages,
      isEncrypted,
      hasOutputIntent,
      hasMetadataStream,
      hasJavaScript,
      embeddedFontCount: embeddedFonts.size,
      unembeddedFontCount: unembeddedFonts.size,
      totalImages,
      lowDpiImages,
      totalAnnots,
      totalWidgets,
      pageSizes: Array.from(pageSizes),
      colorSpaces: Array.from(colorSpaces),
      checks,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menjalankan audit Preflight.' };
  } finally {
    destroyQuietly(pdfDoc);
  }
}

async function convertColorSpace({ filePath, password = '', mode = 'grayscale', dpi = 200, outputPath = null }) {
  const mupdf = await getMuPDF();
  let srcDoc = null;
  let outDoc = null;
  let savedBuf = null;

  try {
    srcDoc = openAuthenticatedPdf(mupdf, filePath, password);
    outDoc = new mupdf.PDFDocument();
    const totalPages = srcDoc.countPages();
    const targetCs = mode === 'cmyk' ? mupdf.ColorSpace.DeviceCMYK : mupdf.ColorSpace.DeviceGray;
    const reqScale = Math.max(1.2, Math.min(3.5, (Number(dpi) || 200) / 72));

    for (let i = 0; i < totalPages; i++) {
      let page = null;
      let pix = null;
      let img = null;
      try {
        page = srcDoc.loadPage(i);
        const b = page.getBounds();
        const w = Math.max(1, b[2] - b[0]);
        const h = Math.max(1, b[3] - b[1]);
        const safeScale = Math.min(reqScale, 2600 / Math.max(w, h));
        pix = page.toPixmap(mupdf.Matrix.scale(safeScale, safeScale), targetCs, false, true);

        let imgRef;
        if (mode === 'cmyk') {
          // Embed crisp raw CMYK DeviceCMYK JPEG stream natively into PDF!
          const jpegBytes = Buffer.from(pix.asJPEG(92, false));
          const imgDict = outDoc.newDictionary();
          imgDict.put('Type', outDoc.newName('XObject'));
          imgDict.put('Subtype', outDoc.newName('Image'));
          imgDict.put('Width', pix.getWidth());
          imgDict.put('Height', pix.getHeight());
          imgDict.put('ColorSpace', outDoc.newName('DeviceCMYK'));
          imgDict.put('BitsPerComponent', 8);
          imgDict.put('Filter', outDoc.newName('DCTDecode'));
          imgRef = outDoc.addRawStream(jpegBytes, imgDict);
        } else {
          const jpegBytes = Buffer.from(pix.asJPEG(90, false));
          const imgDict = outDoc.newDictionary();
          imgDict.put('Type', outDoc.newName('XObject'));
          imgDict.put('Subtype', outDoc.newName('Image'));
          imgDict.put('Width', pix.getWidth());
          imgDict.put('Height', pix.getHeight());
          imgDict.put('ColorSpace', outDoc.newName('DeviceGray'));
          imgDict.put('BitsPerComponent', 8);
          imgDict.put('Filter', outDoc.newName('DCTDecode'));
          imgRef = outDoc.addRawStream(jpegBytes, imgDict);
        }

        const res = outDoc.newDictionary();
        const xDict = outDoc.newDictionary();
        xDict.put('Im0', imgRef);
        res.put('XObject', xDict);
        const ops = `q ${w.toFixed(2)} 0 0 ${h.toFixed(2)} 0 0 cm /Im0 Do Q`;
        outDoc.insertPage(-1, outDoc.addPage([0, 0, w, h], 0, res, ops));
      } finally {
        destroyQuietly(img, pix, page);
      }
    }

    savedBuf = outDoc.saveToBuffer('compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const suffix = mode === 'cmyk' ? '_cmyk.pdf' : '_grayscale.pdf';
    const defaultOut = path.join(path.dirname(filePath), `${path.basename(filePath, path.extname(filePath))}${suffix}`);
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      pageCount: totalPages,
      mode,
      previewDataUrl: renderPreviewDataUrl(mupdf, outDoc, 0, 560),
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengonversi ruang warna PDF.' };
  } finally {
    destroyQuietly(savedBuf, outDoc, srcDoc);
  }
}

async function convertToPdfA({ filePath, password = '', conformance = '2b', outputPath = null }) {
  const mupdf = await getMuPDF();
  let pdfDoc = null;
  let savedBuf = null;

  try {
    pdfDoc = openAuthenticatedPdf(mupdf, filePath, password);
    const totalPages = pdfDoc.countPages();

    // 1. Flatten all interactive annotations & forms so archival rendering is 100% static
    pdfDoc.bake(true, true);

    // 2. Remove forbidden interactive actions & JavaScript
    const root = safeResolve(pdfDoc.getTrailer().get('Root'));
    try { root.delete('OpenAction'); } catch {}
    try { root.delete('AA'); } catch {}
    try { root.delete('AcroForm'); } catch {}
    const names = safeResolve(root?.get('Names'));
    if (names && names.isDictionary()) {
      try { names.delete('JavaScript'); } catch {}
    }

    // 3. Inject PDF/A-compliant XMP Metadata packet (pdfaid:part + pdfaid:conformance)
    const part = String(conformance).startsWith('1') ? '1' : '2';
    const conf = String(conformance).slice(-1).toUpperCase() || 'B';
    const docTitle = escapeHtml(pdfDoc.getMetaData('info:Title') || path.basename(filePath, path.extname(filePath)));
    const docAuthor = escapeHtml(pdfDoc.getMetaData('info:Author') || 'PDF Studio Pro');
    const isoNow = new Date().toISOString();

    const xmpXml = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">
      <pdfaid:part>${part}</pdfaid:part>
      <pdfaid:conformance>${conf}</pdfaid:conformance>
    </rdf:Description>
    <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${docTitle}</rdf:li></rdf:Alt></dc:title>
      <dc:creator><rdf:Seq><rdf:li>${docAuthor}</rdf:li></rdf:Seq></dc:creator>
    </rdf:Description>
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
      <xmp:CreatorTool>PDF Studio Pro Archive Engine</xmp:CreatorTool>
      <xmp:CreateDate>${isoNow}</xmp:CreateDate>
      <xmp:ModifyDate>${isoNow}</xmp:ModifyDate>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;

    const metaDict = pdfDoc.newDictionary();
    metaDict.put('Type', pdfDoc.newName('Metadata'));
    metaDict.put('Subtype', pdfDoc.newName('XML'));
    const metaRef = pdfDoc.addRawStream(Buffer.from(xmpXml, 'utf8'), metaDict);
    root.put('Metadata', metaRef);

    // 4. Attach standard sRGB GTS_PDFA1 OutputIntent
    const oiDict = pdfDoc.newDictionary();
    oiDict.put('Type', pdfDoc.newName('OutputIntent'));
    oiDict.put('S', pdfDoc.newName('GTS_PDFA1'));
    oiDict.put('OutputConditionIdentifier', pdfDoc.newString('sRGB IEC61966-2.1'));
    oiDict.put('Info', pdfDoc.newString('sRGB IEC61966-2.1'));
    oiDict.put('RegistryName', pdfDoc.newString('http://www.color.org'));
    const oiArr = pdfDoc.newArray();
    oiArr.push(pdfDoc.addObject(oiDict));
    root.put('OutputIntents', oiArr);

    // 5. Subset embedded fonts cleanly & save without encryption
    try {
      if (typeof pdfDoc.subsetFonts === 'function') pdfDoc.subsetFonts();
    } catch {
      // ignore
    }

    savedBuf = pdfDoc.saveToBuffer('encrypt=none,compress,garbage=4');
    const outBytes = Buffer.from(savedBuf.asUint8Array());
    const defaultOut = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, path.extname(filePath))}_PDFA-${part}${conf.toLowerCase()}.pdf`
    );
    const finalPath = resolveSavePath(outputPath, defaultOut);
    fs.writeFileSync(finalPath, outBytes);

    return {
      ok: true,
      outputPath: finalPath,
      outputFileName: path.basename(finalPath),
      outputSize: outBytes.length,
      pageCount: totalPages,
      standard: `PDF/A-${part}${conf.toLowerCase()}`,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal mengonversi ke standar arsip PDF/A.' };
  } finally {
    destroyQuietly(savedBuf, pdfDoc);
  }
}

module.exports = {
  runOcrPdf,
  inspectFormFields,
  fillAndCreateFormFields,
  comparePdfs,
  cropPdfPages,
  applyHeaderFooter,
  flattenPdf,
  runPreflightAudit,
  convertColorSpace,
  convertToPdfA,
};
