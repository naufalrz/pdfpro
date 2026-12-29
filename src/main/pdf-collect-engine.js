// ============================================================================
// COLLECT ENGINE — membaca nilai dari satu PDF untuk "Kumpulkan Data ke Excel", dan menulis tabelnya.
//
//   listFormFields      kolom isian yang ada di sebuah formulir
//   collectFile         nilai setiap kolom tabel dari satu file, dari isian formulir atau dari teks halamannya
//   describeCollectBox  kotak yang digambar pada dokumen contoh → aturan
//   collectPicture      gambar tempat sebuah nilai, untuk dibandingkan pengguna
//   writeCollected      tabel hasil ke .xlsx atau .csv
//
// Aturan mencari dan mengubah nilainya ada di collect-values.js; pengaturan banyak filenya di collect-service.js.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const core = require('./pdf-core');
const values = require('./collect-values');
const { readTextLayer, readOverlayLayer, linesOf } = require('./pdf-text-layer');
const { readFormEntries, csvCell, systemDelimiter } = require('./pdf-forms-engine');
const { inspectPageSafely, recognizePage, recognizeRegion } = require('./pdf-ocr-engine');

const { destroyQuietly, clamp } = core;

/** Dokumennya dibaca seperlunya dari disk: yang dikumpulkan bisa ratusan file, dan yang dicari biasanya hanya ada di satu halaman. */
async function withDocument({ filePath, password = '' }, fallback, work) {
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
    if (!pdfDoc.countPages()) throw core.noPages();
    const res = await work(mupdf, pdfDoc);
    core.confirmRead(pdfDoc);
    return res;
  } catch (caught) {
    const err = core.readTrouble(pdfDoc) || caught;
    return err?.name === 'FormError' ? { ok: false, error: err.message, code: err.code } : core.failure(err, fallback);
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 1. MEMBACA HALAMAN
// ============================================================================
const PICTURE_SHARE = 0.15; // gambar seluas ini mungkin memuat tulisan yang dicari

/** Hasil OCR yang baru saja dibaca. Mencoba-coba aturan pada dokumen contoh tidak boleh mengenali halaman yang sama berulang kali. */
const recognised = new Map();
const KEPT_PAGES = 24;

async function recognise(key, read) {
  const known = recognised.get(key);
  if (known) return known;
  const { lines, angle } = await read();
  const result = lines.map((line) => ({ a: angle, words: line.words.map((w) => ({ t: w.text, x: w.xNorm, y: w.yNorm, w: w.wNorm, h: w.hNorm, confidence: w.confidence })) }));
  recognised.set(key, result);
  if (recognised.size > KEPT_PAGES) recognised.delete(recognised.keys().next().value);
  return result;
}

/**
 * Tandai kata yang asalnya gambar, walau halamannya sudah punya teks: huruf tak tampak dari OCR, dan huruf yang tertutup gambar
 * yang digambar sesudahnya. Isinya hasil bacaan mesin, jadi tetap perlu dibandingkan dengan gambarnya.
 */
function markPictured(mupdf, page, lines) {
  const [x0, y0, x1, y1] = page.getBounds();
  let shown = [];
  const pictured = [];
  const collect = (list) => (text, ...rest) => {
    const ctm = rest.find((r) => Array.isArray(r) && r.length === 6) || mupdf.Matrix.identity;
    try {
      text.walk({
        showGlyph(font, trm, _glyph, code) {
          destroyQuietly(font);
          if (code > 32) list().push([(trm[4] * ctm[0] + trm[5] * ctm[2] + ctm[4] - x0) / (x1 - x0), (trm[4] * ctm[1] + trm[5] * ctm[3] + ctm[5] - y0) / (y1 - y0)]);
        },
      });
    } finally {
      destroyQuietly(text);
    }
  };
  const visible = collect(() => shown);
  let device = null;
  try {
    device = new mupdf.Device({
      fillText: visible,
      strokeText: visible,
      ignoreText: collect(() => pictured),
      fillImage(image, [a, b, c, d, e, f], alpha) {
        const mask = image.getMask(); // gambar tembus pandang (cap, tanda air) tidak menutupi tulisannya
        const opaque = !mask && alpha === 1;
        destroyQuietly(mask, image);
        const [left, right] = [Math.min(e, e + a, e + c, e + a + c), Math.max(e, e + a, e + c, e + a + c)].map((v) => (v - x0) / (x1 - x0));
        const [top, bottom] = [Math.min(f, f + b, f + d, f + b + d), Math.max(f, f + b, f + d, f + b + d)].map((v) => (v - y0) / (y1 - y0));
        if (!opaque || (right - left) * (bottom - top) < 0.5) return;
        const covered = ([x, y]) => x >= left && x <= right && y >= top && y <= bottom;
        pictured.push(...shown.filter(covered));
        shown = shown.filter((p) => !covered(p));
      },
    });
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
  } catch (err) {
    core.reportError('pdf-collect-engine', err);
    return lines.map((line) => ({ ...line, words: line.words.map((w) => ({ ...w, pictured: true })) })); // asalnya tidak diketahui, jadi semuanya ditandai
  } finally {
    destroyQuietly(device);
  }
  if (!pictured.length) return lines;
  return lines.map((line) => ({ ...line, words: line.words.map((w) => (pictured.some(([x, y]) => x >= w.x - 1e-3 && x <= w.x + w.w + 1e-3 && y >= w.y - 1e-3 && y <= w.y + w.h + 1e-3) ? { ...w, pictured: true } : w)) }));
}

function pageReader(mupdf, pdfDoc, { filePath, ocr = false, language = 'ind+eng', report = () => {} }) {
  const pageCount = pdfDoc.countPages();
  const { stat } = core.sourceOf(pdfDoc);
  const nameOf = (index, area) => [filePath, stat.size, stat.mtimeMs, index, language, area ? Object.values(area).map((v) => v.toFixed(4)) : ''].join('|');

  /** Teks yang sudah ada di halaman, termasuk isian formulir dan kotak teks di atasnya. */
  function open(pageIndex) {
    const info = inspectPageSafely(mupdf, pdfDoc, pageIndex);
    let page = null;
    try {
      page = pdfDoc.loadPage(pageIndex);
      const [x0, y0, x1, y1] = page.getBounds();
      const size = { width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0), pageIndex };
      const read = linesOf(readTextLayer(page));
      const own = read.length && info.imageArea >= 0.1 ? markPictured(mupdf, page, read) : read;
      const over = linesOf(readOverlayLayer(mupdf, pdfDoc, pageIndex));
      return {
        ...values.readPage({ ...size, lines: [...own, ...over] }),
        over,
        needsOcr: !own.length && info.kind === 'scan',
        hasPictures: own.length > 0 && info.kind === 'mixed' && info.imageArea >= PICTURE_SHARE && !info.hidden && !info.ocr,
      };
    } finally {
      destroyQuietly(page);
    }
  }

  /** Kenali tulisan di gambar halaman ini: seluruhnya, atau satu areanya saja. */
  async function recognisePage({ pageIndex, over, shown: [width, height] }, area = null) {
    report(pageIndex);
    let page = null;
    try {
      page = pdfDoc.loadPage(pageIndex);
      const lines = await recognise(nameOf(pageIndex, area), async () => {
        const found = await (area ? recognizeRegion(mupdf, page, area, { language }) : recognizePage(mupdf, page, { language }));
        core.confirmRead(pdfDoc); // gambar yang tidak terbaca digambar sebagai kertas kosong; bacaan seperti itu tidak boleh diingat
        return found;
      });
      return values.readPage({ lines: [...lines, ...over], width, height, pageIndex });
    } finally {
      destroyQuietly(page);
    }
  }

  /** Halaman yang cukup dikenali di sekitar kotaknya. Lembar yang dipindai miring atau terbalik dikenali seluruhnya, karena letak kotaknya ikut berputar. */
  async function recogniseBox(page, rule) {
    const part = await recognisePage(page, values.boxNeighbourhood(rule, page.shown));
    return part.turn === 0 ? part : recognisePage(page);
  }
  return { pageCount, ocr, open, recognisePage, recogniseBox };
}

// ============================================================================
// 2. NILAI SATU FILE
// ============================================================================
const UNREAD = 'Halamannya hasil scan yang belum punya teks';
const unread = (cell) => ({ ...cell, reason: UNREAD, scan: true });

function formCells(pdfDoc, columns) {
  const entries = new Map(readFormEntries(pdfDoc).map((e) => [e.name, e]));
  if (!entries.size) return { cells: columns.map(() => values.emptyCell('Dokumen ini tidak punya kolom isian formulir')), note: 'Dokumen ini tidak punya kolom isian formulir' };
  return {
    cells: columns.map(({ kind, from }) => {
      const entry = entries.get(from.name);
      if (!entry) return values.emptyCell(`Kolom formulir "${from.name}" tidak ada`);
      const places = entry.place ? [entry.place] : [];
      const text = entry.text.trim() ? entry.text : '';
      if (!text) return { text, state: 'blank', reason: '', places };
      const { exact } = entry;
      // Format kolomnya sendiri lebih pasti daripada bentuk tulisannya: 05/12 di kolom mm/dd adalah 12 Mei.
      if (exact && exact.kind === kind) {
        const value = kind === 'number' ? exact.number : exact.date;
        if (value === null) return { text, state: 'unsure', reason: `Isinya tidak cocok dengan format kolomnya: "${text}"`, places };
        return { text, state: 'ok', reason: '', places, ...(kind === 'number' ? { number: value, numFmt: exact.numFmt } : { date: value, numFmt: 'dd/mm/yyyy' }) };
      }
      return values.makeCell({ text, places, note: '', confidence: null }, kind, {});
    }),
  };
}

const inScope = (rule, index, pageCount) => (rule.pages === 'first' ? index === 0 : rule.pages === 'last' ? index === pageCount - 1 : true);

async function textCells(reader, columns) {
  const { pageCount, ocr } = reader;
  const plans = columns.map(({ kind, from }) => ({ kind, rule: from, isLabel: from.type === 'label', at: from.type === 'box' ? values.boxPageIndex(from, pageCount) : null, found: [], page: null, scan: false, pictures: [] }));
  const texts = [];
  for (let index = 0; index < pageCount; index++) {
    const labels = plans.filter((p) => p.isLabel && inScope(p.rule, index, pageCount));
    const boxes = plans.filter((p) => p.at === index);
    if (!labels.length && !boxes.length) continue;
    const page = reader.open(index);
    let whole = page;
    if (page.needsOcr && ocr && labels.length) whole = await reader.recognisePage(page);
    texts.push(whole.text);
    for (const plan of labels) {
      if (page.needsOcr && !ocr) plan.scan = true;
      plan.found.push(values.labelCandidates(whole, plan.rule, plan.kind));
      if (page.hasPictures) plan.pictures.push(page);
    }
    for (const plan of boxes) {
      plan.page = page.needsOcr && ocr && whole === page ? await reader.recogniseBox(page, plan.rule) : whole;
      plan.scan = page.needsOcr && !ocr;
      if (page.hasPictures) plan.pictures.push(page);
    }
    if (index % 20 === 19) await new Promise(setImmediate);
  }

  const notation = values.notationOf(texts);
  const read = (plan) => (plan.isLabel ? values.pickByLabel(plan.found, plan.rule, plan.kind, notation) : values.takeByBox(plan.page, plan.rule, plan.kind, notation));
  const cells = [];
  for (const plan of plans) {
    if (!plan.isLabel && plan.at === null) {
      const { n, from } = plan.rule.page;
      cells.push(values.emptyCell(from === 'back' ? `Halaman ke-${n} dari belakang tidak ada` : `Halaman ${n} tidak ada`));
      continue;
    }
    let cell = read(plan);
    const nothing = plan.isLabel ? !plan.found.some((f) => f.candidates.length) : cell.state === 'empty';
    if (nothing && plan.pictures.length) {
      // Kop dan isinya kadang berupa gambar di halaman yang juga punya teks.
      if (!ocr) cell = { ...cell, reason: `${cell.reason}. Sebagian halamannya berupa gambar yang belum punya teks`, scan: true };
      else if (plan.isLabel) {
        for (const page of plan.pictures) plan.found.push(values.labelCandidates(await reader.recognisePage(page), plan.rule, plan.kind));
        cell = read(plan);
      } else {
        plan.page = await reader.recogniseBox(plan.pictures[0], plan.rule);
        cell = read(plan);
      }
    }
    cells.push(plan.scan && nothing ? unread(cell) : cell);
  }
  return { cells };
}

/**
 * Nilai semua kolom dari satu file.
 * @param {object} payload
 *   source  'form' = isian formulir, 'text' = teks di halaman
 *   columns [{ name, kind:'text'|'number'|'date', from }]; from: { type:'field', name } | { type:'label', text, where, take, lines, pages } | aturan kotak
 *   ocr     kenali tulisan di halaman hasil scan
 *   suggest usulkan jenis nilai untuk kolom teks (cells[].looks), selagi pengguna menyusun aturannya
 * @returns {{ ok, cells, pageCount, lostPages, note? }} cells seurut columns; bentuknya di makeCell() collect-values.js. `scan` = nilainya tidak ada karena halamannya belum punya teks
 */
function collectFile(payload, onProgress = null) {
  const { source = 'text', columns = [], ocr = false, suggest = false, language } = payload || {};
  return withDocument(payload, 'File ini gagal dibaca.', async (mupdf, pdfDoc) => {
    const pageCount = pdfDoc.countPages();
    const lostPages = core.lostPages(pdfDoc);
    if (source === 'form') return { ok: true, pageCount, lostPages, ...formCells(pdfDoc, columns) };
    const report = (pageIndex) => onProgress?.({ current: pageIndex, total: pageCount, message: `mengenali tulisan di halaman ${pageIndex + 1}` });
    const { cells } = await textCells(pageReader(mupdf, pdfDoc, { filePath: payload.filePath, ocr, language, report }), columns);
    return { ok: true, pageCount, lostPages, cells: suggest ? cells.map((c, i) => (columns[i].kind === 'text' && c.text ? { ...c, looks: values.kindOf(c.text) } : c)) : cells };
  });
}

/** Kolom isian sebuah formulir, tanpa isinya. */
const listFormFields = (payload) =>
  withDocument(payload, 'Formulir ini gagal dibaca.', async (_mupdf, pdfDoc) => ({ ok: true, fields: readFormEntries(pdfDoc).map(({ name, label, type, kind }) => ({ name, label, type, kind })) }));

/**
 * Aturan dari sebuah kotak pada dokumen contoh.
 * @param payload { filePath, password, pageIndex, area:{ xNorm, yNorm, wNorm, hNorm }, from:'front'|'back', ocr, language }
 * @returns {{ ok, rule, text, kind, name, scan? }} name = usulan judul kolom, dari label di sebelah kotaknya
 */
function describeCollectBox(payload) {
  const { pageIndex = 0, area, from = 'front', ocr = false, language } = payload || {};
  return withDocument(payload, 'Kotak ini gagal dibaca.', async (mupdf, pdfDoc) => {
    const reader = pageReader(mupdf, pdfDoc, { filePath: payload.filePath, ocr, language });
    let page = reader.open(clamp(pageIndex, 0, reader.pageCount - 1));
    const scan = page.needsOcr && !ocr;
    if (page.needsOcr && ocr) {
      // Seluruh lebar halamannya ikut dibaca supaya label di sebelah kotaknya dikenali.
      const y = Math.max(0, area.yNorm - 0.04);
      const strip = await reader.recognisePage(page, { xNorm: 0, yNorm: y, wNorm: 1, hNorm: Math.min(1, area.yNorm + area.hNorm + 0.04) - y });
      page = strip.turn === 0 ? strip : await reader.recognisePage(page);
    }
    const rule = values.boxRule(page, area, { from, pageCount: reader.pageCount });
    const { text } = values.takeByBox(page, rule, 'text');
    return { ok: true, rule, text, kind: values.kindOf(text), name: rule.anchor?.text || '', scan };
  });
}

// ============================================================================
// 3. GAMBAR TEMPAT SEBUAH NILAI
// ============================================================================
/**
 * Potongan halaman di sekitar sebuah nilai, dengan nilainya diberi garis.
 * @param payload { filePath, password, places:[{ pageIndex, xNorm, … } | { pageIndex, widgetIndex }] } yang di halaman pertama daftar itu yang digambar
 */
function collectPicture(payload) {
  const { places = [] } = payload || {};
  return withDocument(payload, 'Gambar halamannya tidak bisa dibuat.', async (mupdf, pdfDoc) => {
    const pageIndex = clamp(places[0]?.pageIndex ?? 0, 0, pdfDoc.countPages() - 1);
    let page = null;
    let pixmap = null;
    let device = null;
    try {
      page = pdfDoc.loadPage(pageIndex);
      const [px0, py0, px1, py1] = page.getBounds();
      const [W, H] = [px1 - px0, py1 - py0];
      const widgets = places.some((p) => p.widgetIndex !== undefined) ? page.getWidgets() : [];
      const marks = places
        .filter((p) => p.pageIndex === pageIndex)
        .map((p) => (p.widgetIndex === undefined ? [px0 + p.xNorm * W, py0 + p.yNorm * H, px0 + (p.xNorm + p.wNorm) * W, py0 + (p.yNorm + p.hNorm) * H] : widgets[p.widgetIndex]?.getBounds()))
        .filter(Boolean);
      const hull = marks.length ? [Math.min(...marks.map((m) => m[0])), Math.min(...marks.map((m) => m[1])), Math.max(...marks.map((m) => m[2])), Math.max(...marks.map((m) => m[3]))] : [px0, py0, px1, py1];
      // Label di sebelahnya ikut terlihat, supaya jelas nilai siapa ini.
      const crop = [Math.max(px0, hull[0] - 190), Math.max(py0, hull[1] - 34), Math.min(px1, hull[2] + 90), Math.min(py1, hull[3] + 34)];
      const scale = Math.min(2, 1400 / Math.max(crop[2] - crop[0], crop[3] - crop[1]));
      const matrix = [scale, 0, 0, scale, -crop[0] * scale, -crop[1] * scale];
      const box = [0, 0, Math.max(1, Math.round((crop[2] - crop[0]) * scale)), Math.max(1, Math.round((crop[3] - crop[1]) * scale))];
      pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, false);
      pixmap.clear(255);
      device = new mupdf.DrawDevice(matrix, pixmap);
      core.drawPage(mupdf, page, device, mupdf.Matrix.identity);
      for (const [x0, y0, x1, y1] of marks) {
        const outline = new mupdf.Path();
        outline.rect(x0 - 2, y0 - 2, x1 + 2, y1 + 2);
        device.strokePath(outline, new mupdf.StrokeState({ lineCap: 'Butt', lineJoin: 'Miter', lineWidth: 1.4, miterLimit: 10 }), mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, [0.85, 0.33, 0.05], 1);
      }
      device.close();
      return { ok: true, dataUrl: `data:image/png;base64,${Buffer.from(pixmap.asPNG()).toString('base64')}`, width: box[2], height: box[3], pageIndex, pageCount: pdfDoc.countPages() };
    } finally {
      destroyQuietly(device, pixmap, page);
    }
  });
}

// ============================================================================
// 4. TABEL
// ============================================================================
const FILLS = { empty: 'FFFECACA', unsure: 'FFFEF08A', ocr: 'FFDBEAFE' };
const LEGEND = 'Merah: dikosongkan karena nilainya tidak ditemukan atau ada beberapa calon.\nKuning: terisi, tetapi perlu dibandingkan dengan dokumennya.\nBiru: dibaca dari gambar hasil scan.';
const MAX_CELL = 32767;

/** Teks yang boleh ada di sel Excel. Huruf kendali membuat Excel menganggap filenya rusak, dan "_x0041_" dibacanya sebagai huruf A. */
// eslint-disable-next-line no-control-regex
const safeText = (text) => text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '').toWellFormed().slice(0, MAX_CELL).replace(/_(?=x[0-9a-f]{4}_)/gi, '_x005F_');

/** Judul kolom tetap; bila sudah dipakai pengguna untuk kolomnya sendiri, dipakai nama lain. */
function fixedHeaders(columns) {
  const taken = new Set(columns.map((c) => c.name.toLowerCase()));
  const free = (...names) => names.find((n) => !taken.has(n.toLowerCase())) ?? names.at(-1);
  return { file: free('File', 'File PDF', 'File sumber'), folder: free('Folder', 'Folder PDF', 'Folder sumber'), review: free('Perlu diperiksa', 'Perlu diperiksa (hasil)', 'Catatan pemeriksaan') };
}

const dateValue = (iso) => new Date(`${iso}T00:00:00Z`);

async function buildWorkbook({ rows, columns, source }) {
  const ExcelJS = require('exceljs');
  const book = new ExcelJS.Workbook();
  const headers = fixedHeaders(columns);
  const manyFolders = new Set(rows.map((r) => path.dirname(r.filePath).toLowerCase())).size > 1;
  const sheet = book.addWorksheet('Data', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
  const widthOf = (i, name) => clamp(Math.max(name.length + 2, ...rows.slice(0, 300).map((r) => (r.cells?.[i]?.text || '').split('\n')[0].length + 2)), 12, 46);
  sheet.columns = [
    { header: headers.file, width: 34 },
    ...columns.map((c, i) => ({ header: safeText(c.name), width: widthOf(i, c.name) })),
    { header: headers.review, width: 64 },
    ...(manyFolders ? [{ header: headers.folder, width: 50 }] : []),
  ];
  const last = sheet.columns.length;
  sheet.getRow(1).font = { bold: true };
  sheet.getRow(1).eachCell((cell) => (cell.numFmt = '@'));
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: last } };
  sheet.getCell(1, columns.length + 2).note = LEGEND;

  for (const row of rows) {
    const line = sheet.addRow([]);
    const file = line.getCell(1);
    file.value = { text: safeText(path.basename(row.filePath)), hyperlink: pathToFileURL(row.filePath).href };
    file.font = { color: { argb: 'FF1D4ED8' }, underline: true };
    file.alignment = { vertical: 'top' };
    (row.cells || []).forEach((cell, i) => {
      const at = line.getCell(i + 2);
      if (cell.number !== undefined || cell.date) {
        at.value = cell.date ? dateValue(cell.date) : cell.number;
        at.numFmt = cell.numFmt;
      } else {
        // Selalu teks, bukan rumus: "=1+1" dari dokumen orang lain hanya tulisan, juga setelah selnya disunting di Excel.
        if (cell.text) at.value = safeText(cell.text);
        at.numFmt = '@';
      }
      at.alignment = { vertical: 'top', wrapText: cell.text.includes('\n') };
      if (FILLS[cell.state]) at.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILLS[cell.state] } };
    });
    const review = line.getCell(columns.length + 2);
    if (row.review) review.value = safeText(row.review);
    review.numFmt = '@';
    review.alignment = { vertical: 'top', wrapText: true };
    if (row.error) review.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILLS.empty } };
    if (manyFolders) line.getCell(last).value = safeText(path.dirname(row.filePath));
  }

  // Angka dan tanggal di lembar utama sudah diubah bentuknya; tulisan aslinya tetap bisa dibandingkan.
  if (source === 'text' && columns.some((c) => c.kind !== 'text')) {
    const raw = book.addWorksheet('Teks asli', { views: [{ state: 'frozen', xSplit: 1, ySplit: 1 }] });
    raw.columns = [{ header: headers.file, width: 34 }, ...columns.map((c, i) => ({ header: safeText(c.name), width: widthOf(i, c.name) }))];
    raw.getRow(1).font = { bold: true };
    for (const row of rows) {
      const line = raw.addRow([safeText(path.basename(row.filePath)), ...(row.cells || []).map((c) => (c.text ? safeText(c.text) : null))]);
      line.eachCell((cell) => (cell.numFmt = '@'));
    }
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

function buildCsv({ rows, columns }) {
  const sep = systemDelimiter();
  const headers = fixedHeaders(columns);
  const line = (cells) => cells.map((c) => csvCell(c, sep)).join(sep);
  const table = [
    line([headers.file, ...columns.map((c) => c.name), headers.review, headers.folder]),
    ...rows.map((r) => line([path.basename(r.filePath), ...columns.map((_, i) => r.cells?.[i]?.text ?? ''), r.review || '', path.dirname(r.filePath)])),
  ];
  return Buffer.from(`\ufeff${table.join('\r\n')}\r\n`, 'utf8');
}

/** File yang sedang dibuka Excel tidak bisa diganti. Hasil ratusan file tidak boleh hilang karenanya, jadi disimpan di sebelahnya. */
function writableTarget(outputPath) {
  if (!fs.existsSync(outputPath)) return outputPath;
  try {
    fs.closeSync(fs.openSync(outputPath, 'r+'));
    return outputPath;
  } catch {
    return core.buildUniquePath(outputPath);
  }
}

/**
 * @param payload { rows:[{ filePath, cells, review, error? }], columns:[{ name, kind }], source, outputPath, format:'xlsx'|'csv' }
 */
async function writeCollected({ rows = [], columns = [], source = 'text', outputPath, format = 'xlsx' } = {}) {
  try {
    if (!outputPath) throw new Error('Tentukan tempat menyimpan tabelnya.');
    const bytes = format === 'csv' ? buildCsv({ rows, columns }) : await buildWorkbook({ rows, columns, source });
    const target = writableTarget(outputPath);
    core.writeFileAtomically(target, bytes);
    const warnings = [];
    if (target !== outputPath) warnings.push(`"${path.basename(outputPath)}" yang lama tidak bisa diganti, mungkin karena sedang dibuka di Excel. Tabel ini disimpan dengan nama "${path.basename(target)}".`);
    if (format === 'csv' && rows.some((r) => r.cells?.some((c) => /^(0\d+|\d{16,})$/.test(c.text)))) {
      warnings.push('Excel mengubah angka panjang dan nol di depan bila file CSV langsung dibuka. Buka lewat menu Data > Dari Teks/CSV dan pilih tipe Teks, atau simpan sebagai Excel (.xlsx).');
    }
    return { ok: true, outputPath: target, outputFileName: path.basename(target), outputSize: bytes.length, warnings };
  } catch (err) {
    const res = core.failure(err, 'Tabelnya tidak bisa disimpan di tempat itu. Periksa folder dan drive-nya, atau pilih tempat lain.');
    return res.code === 'OUT_OF_MEMORY' ? res : { ...res, code: 'WRITE_FAILED' };
  }
}

module.exports = { listFormFields, collectFile, describeCollectBox, collectPicture, writeCollected };
