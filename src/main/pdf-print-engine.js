// ============================================================================
// MESIN CETAK — menyusun lembar cetak (satu halaman, beberapa halaman per lembar, buklet,
// poster) lalu merendernya. Pratinjau dan hasil cetak memakai penyusun yang sama, jadi yang
// terlihat di pratinjau persis yang keluar di kertas.
//
// Sumbernya file di disk atau sesi pembaca yang sedang terbuka (termasuk perubahan yang
// belum disimpan). Pengiriman ke printer dilakukan print-service.js di proses utama.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const core = require('./pdf-core');
const { inspectPage, judgeSheets, createSheetWriter, matchesSource } = require('./pdf-print-text');

/** Ukuran kertas potret dalam titik (1/72 inci). */
const PAPERS = {
  A3: [841.89, 1190.55],
  A4: [595.28, 841.89],
  A5: [419.53, 595.28],
  B5: [498.9, 708.66],
  F4: [609.45, 935.43], // 215 × 330 mm
  Letter: [612, 792],
  Legal: [612, 1008],
  Tabloid: [792, 1224],
};

const GRIDS = { 2: [1, 2], 4: [2, 2], 6: [2, 3], 8: [2, 4], 9: [3, 3], 16: [4, 4] }; // kolom × baris pada kertas potret
const MAX_SHEET_PIXELS = 72e6;
const MAX_PAGE_PIXELS = 150e6; // di atasnya MuPDF kehabisan memori
const MAX_TEXT_BYTES = 400e6; // PDF lembar dimuat utuh oleh penampil PDF, lalu sekali lagi saat dicetak
const EXAMPLES = 'misalnya warna tembus pandang atau huruf yang tidak disertakan di filenya';
const ENLARGED = 2.2; // halaman sampai dua kali luas kertasnya (A3 di A4) masih digambar utuh

/** Kertas otomatis: pakai ukuran baku terdekat (±6 mm) supaya printer mengenalinya. */
function resolvePaper(name, firstPage) {
  if (PAPERS[name]) return { name, width: PAPERS[name][0], height: PAPERS[name][1] };
  const w = Math.min(firstPage.width, firstPage.height);
  const h = Math.max(firstPage.width, firstPage.height);
  const near = Object.entries(PAPERS).find(([, [pw, ph]]) => Math.abs(pw - w) < 17 && Math.abs(ph - h) < 17);
  if (near) return { name: near[0], width: near[1][0], height: near[1][1] };
  return { name: 'custom', width: core.clamp(w, 142, 1700), height: core.clamp(h, 142, 2550) };
}

function fitBox(page, area, { rotate = 0, scale = null, shrinkOnly = false } = {}) {
  const w = rotate ? page.height : page.width;
  const h = rotate ? page.width : page.height;
  let s = scale ?? Math.min(area.w / w, area.h / h);
  if (shrinkOnly) s = Math.min(1, s);
  return { x: area.x + (area.w - w * s) / 2, y: area.y + (area.h - h * s) / 2, w: w * s, h: h * s, scale: s, rotate };
}

function bestFit(page, area, autoRotate) {
  const upright = fitBox(page, area);
  if (!autoRotate) return upright;
  const turned = fitBox(page, area, { rotate: 90 });
  return turned.scale > upright.scale * 1.02 ? turned : upright;
}

/**
 * Susun lembar. Mengembalikan [{ landscape, cells:[{ pageIndex, x, y, w, h, rotate, clip? }] }]
 * dengan koordinat titik dari kiri-atas lembar (lembar lanskap sudah berukuran lanskap).
 */
function planSheets(pages, indexes, options = {}) {
  const {
    layout = 'single',
    orientation = 'auto',
    scaling = 'fit',
    customScale = 100,
    perSheet = 2,
    order = 'horizontal',
    autoRotate = true,
    binding = 'left',
    bookletSide = 'both',
    marginPt = 12,
    overlapPt = 14,
    paper,
  } = options;
  const margin = core.clamp(core.finiteOr(marginPt, 12), 0, Math.min(paper.width, paper.height) / 4);
  const sheetSize = (landscape) => (landscape ? { w: paper.height, h: paper.width } : { w: paper.width, h: paper.height });
  const inner = (landscape, m = margin) => {
    const s = sheetSize(landscape);
    return { x: m, y: m, w: s.w - 2 * m, h: s.h - 2 * m };
  };
  const isLandscape = (p) => p.width > p.height;
  const fixed = orientation === 'landscape' ? true : orientation === 'portrait' ? false : null;
  const sheets = [];

  if (layout === 'nup') {
    const [gc, gr] = GRIDS[perSheet] || GRIDS[2];
    const first = pages[indexes[0]];
    const gap = 8;
    const cellsFor = (landscape) => {
      const [cols, rows] = landscape ? [gr, gc] : [gc, gr];
      const a = inner(landscape);
      const w = (a.w - gap * (cols - 1)) / cols;
      const h = (a.h - gap * (rows - 1)) / rows;
      return { cols, rows, cell: (c, r) => ({ x: a.x + c * (w + gap), y: a.y + r * (h + gap), w, h }) };
    };
    const landscape = fixed ?? bestFit(first, cellsFor(true).cell(0, 0), false).scale > bestFit(first, cellsFor(false).cell(0, 0), false).scale;
    const { cols, rows, cell } = cellsFor(landscape);
    for (let i = 0; i < indexes.length; i += cols * rows) {
      const cells = indexes.slice(i, i + cols * rows).map((pageIndex, k) => {
        let c = order === 'vertical' ? Math.floor(k / rows) : k % cols;
        const r = order === 'vertical' ? k % rows : Math.floor(k / cols);
        if (order === 'horizontal-reversed') c = cols - 1 - c;
        return { pageIndex, ...bestFit(pages[pageIndex], cell(c, r), autoRotate) };
      });
      sheets.push({ landscape, cells });
    }
    return sheets;
  }

  if (layout === 'booklet') {
    const list = [...indexes];
    while (list.length % 4) list.push(null);
    const a = inner(true);
    const half = { w: a.w / 2, h: a.h };
    const place = (pageIndex, right) =>
      pageIndex === null ? null : { pageIndex, ...fitBox(pages[pageIndex], { x: a.x + (right ? half.w : 0), y: a.y, ...half }) };
    for (let s = 0; s < list.length / 4; s++) {
      const n = list.length;
      const front = [list[n - 1 - 2 * s], list[2 * s]];
      const back = [list[2 * s + 1], list[n - 2 - 2 * s]];
      for (const [side, pair] of [['front', front], ['back', back]]) {
        if (bookletSide !== 'both' && bookletSide !== side) continue;
        const [l, r] = binding === 'right' ? [pair[1], pair[0]] : pair;
        sheets.push({ landscape: true, side, cells: [place(l, false), place(r, true)].filter(Boolean) });
      }
    }
    return sheets;
  }

  for (const pageIndex of indexes) {
    const page = pages[pageIndex];
    const landscape = fixed ?? isLandscape(page);
    const area = inner(landscape, scaling === 'actual' || scaling === 'custom' ? 0 : margin);
    if (layout === 'poster') {
      const s = core.clamp(core.finiteOr(customScale, 200), 10, 2000) / 100;
      const tile = inner(landscape);
      const overlap = core.clamp(core.finiteOr(overlapPt, 14), 0, Math.min(tile.w, tile.h) / 3);
      const [W, H] = [page.width * s, page.height * s];
      const cols = Math.max(1, Math.ceil((W - overlap) / (tile.w - overlap) - 1e-6));
      const rows = Math.max(1, Math.ceil((H - overlap) / (tile.h - overlap) - 1e-6));
      if (cols * rows > 400) throw new Error('Skala poster terlalu besar. Perkecil skalanya.');
      for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++)
          sheets.push({
            landscape,
            tile: { row: r + 1, col: c + 1, rows, cols },
            cells: [{ pageIndex, x: tile.x - c * (tile.w - overlap), y: tile.y - r * (tile.h - overlap), w: W, h: H, rotate: 0, scale: s, clip: tile }],
          });
      continue;
    }
    const scale = scaling === 'actual' ? 1 : scaling === 'custom' ? core.clamp(core.finiteOr(customScale, 100), 5, 1000) / 100 : null;
    const rotate = fixed !== null && autoRotate && fixed !== isLandscape(page) && scaling !== 'custom' ? 90 : 0;
    sheets.push({ landscape, cells: [{ pageIndex, ...fitBox(page, area, { rotate, scale, shrinkOnly: scaling === 'shrink' }) }] });
  }
  return sheets;
}

function selectPages(total, { pageRange = '', currentPage = null, pageMode = null, subset = 'all', reverse = false }) {
  let list = pageMode === 'current' ? [core.clamp(core.finiteOr(currentPage, 0), 0, total - 1)] : core.parsePageRange(pageRange, total);
  if (subset === 'odd') list = list.filter((i) => i % 2 === 0);
  if (subset === 'even') list = list.filter((i) => i % 2 === 1);
  if (!list.length) throw new Error('Tidak ada halaman yang cocok dengan pilihan cetak ini.');
  return reverse ? list.reverse() : list;
}

/**
 * Piksel sebuah pixmap. Ambil ulang setiap kali setelah memanggil MuPDF: memori WASM bisa membesar
 * dan membuat larik lama terlepas ("detached ArrayBuffer").
 */
function pixelsOf(pix) {
  return { width: pix.getWidth(), height: pix.getHeight(), comps: pix.getNumberOfComponents(), stride: pix.getStride(), data: pix.getPixels() };
}

/** Keadaan layer ke-i ('ON' atau 'OFF') di layar (use 'View') atau di kertas (use 'Print'). */
function layerState(doc, layer, i, use) {
  const chosen = layer.get('Usage', use, `${use}State`);
  return chosen.isName() ? chosen.asName() : doc.isLayerVisible(i) ? 'ON' : 'OFF';
}

/**
 * Adakah layer atau komentar yang di kertas berbeda dengan di layar, misalnya watermark yang hanya muncul saat dicetak?
 * MuPDF hanya menggambarnya dengan benar lewat pagePixmap(), yang selalu sehalaman penuh.
 */
function differsOnPaper(doc, page) {
  const groups = core.getCatalog(doc).get('OCProperties', 'OCGs');
  for (let i = 0; groups.isArray() && i < groups.length; i++) {
    const layer = groups.get(i);
    if (layerState(doc, layer, i, 'View') !== layerState(doc, layer, i, 'Print')) return true;
  }
  const PRINT_NOT_VIEW = 4 | 32;
  return [...page.getAnnotations(), ...page.getWidgets()].some((a) => (a.getFlags() & PRINT_NOT_VIEW) === PRINT_NOT_VIEW);
}

/** Luas (pt²) halaman terbesar yang diperbesar melebihi kertasnya tetapi tetap harus digambar utuh. */
function largestWholePage(doc, sheets, paper) {
  const areas = new Map();
  for (const { pageIndex, w, h } of sheets.flatMap((s) => s.cells)) if (w * h > ENLARGED * paper.width * paper.height) areas.set(pageIndex, w * h);
  let most = 0;
  for (const [pageIndex, area] of areas) {
    const page = doc.loadPage(pageIndex);
    if (differsOnPaper(doc, page)) most = Math.max(most, area);
    core.destroyQuietly(page);
  }
  return most;
}

/** Render satu halaman ke kotak piksel lembar. Pixmap halaman otomatis terpotong di tepi halaman. */
function drawCell(mupdf, doc, sheetPix, cell, pxPerPt, { colorSpace, markup }) {
  const page = doc.loadPage(cell.pageIndex);
  let pix = null;
  try {
    const b = page.getBounds();
    const { Matrix, Rect } = mupdf;
    let m = Matrix.concat(Matrix.translate(-b[0], -b[1]), Matrix.rotate(cell.rotate));
    const turned = Rect.transform(b, Matrix.concat(Matrix.rotate(0), m));
    const w = turned[2] - turned[0];
    const h = turned[3] - turned[1];
    m = Matrix.concat(m, Matrix.translate(-turned[0], -turned[1]));
    m = Matrix.concat(m, Matrix.scale((cell.w * pxPerPt) / w, (cell.h * pxPerPt) / h));
    const offX = Math.round(cell.x * pxPerPt);
    const offY = Math.round(cell.y * pxPerPt);
    const edge = { x1: sheetPix.getWidth(), y1: sheetPix.getHeight() };
    const clip = cell.clip
      ? { x0: Math.max(0, Math.round(cell.clip.x * pxPerPt)), y0: Math.max(0, Math.round(cell.clip.y * pxPerPt)), x1: Math.min(edge.x1, Math.round((cell.clip.x + cell.clip.w) * pxPerPt)), y1: Math.min(edge.y1, Math.round((cell.clip.y + cell.clip.h) * pxPerPt)) }
      : { x0: 0, y0: 0, ...edge };

    const all = markup !== 'formsOnly' && markup !== 'document';
    const size = (pt) => Math.max(1, all ? Math.ceil(pt * pxPerPt - 0.001) : Math.round(pt * pxPerPt)); // pagePixmap() membulatkan ke atas
    const whole = [0, 0, size(cell.w), size(cell.h)];
    const seen = [Math.max(0, clip.x0 - offX), Math.max(0, clip.y0 - offY), Math.min(whole[2], clip.x1 - offX), Math.min(whole[3], clip.y1 - offY)];
    if (seen[2] <= seen[0] || seen[3] <= seen[1]) return;
    // Halaman yang diperbesar melebihi kertasnya hanya digambar di bagian yang jatuh di kertas itu.
    const pixels = ([x0, y0, x1, y1]) => (x1 - x0) * (y1 - y0);
    const enlarged = pixels(whole) > ENLARGED * pixels(seen);
    if (all && (!enlarged || (pixels(whole) <= MAX_PAGE_PIXELS && differsOnPaper(doc, page)))) pix = core.pagePixmap(mupdf, page, m, colorSpace, { usage: 'Print' });
    else {
      pix = new mupdf.Pixmap(colorSpace, enlarged ? seen : whole, false);
      pix.clear(255);
      const dev = new mupdf.DrawDevice(Matrix.identity, pix);
      core.drawPage(mupdf, page, dev, m, { content: markup !== 'formsOnly', annotations: all, print: true });
      dev.close();
      core.destroyQuietly(dev);
    }

    const px = offX + pix.getX();
    const py = offY + pix.getY();
    const sheet = pixelsOf(sheetPix);
    const { comps: n, data: src, stride: srcStride, width: srcW, height: srcH } = pixelsOf(pix);
    const x0 = Math.max(px, clip.x0);
    const x1 = Math.min(px + srcW, clip.x1);
    const y0 = Math.max(py, clip.y0);
    const y1 = Math.min(py + srcH, clip.y1);
    if (x1 <= x0) return;
    for (let y = y0; y < y1; y++) {
      const from = (y - py) * srcStride + (x0 - px) * n;
      sheet.data.set(src.subarray(from, from + (x1 - x0) * n), y * sheet.stride + x0 * n);
    }
  } finally {
    core.destroyQuietly(pix, page);
  }
}

function drawFrame(sheet, cell, pxPerPt) {
  const t = Math.max(1, Math.round(pxPerPt * 0.5));
  const x0 = core.clamp(Math.round(cell.x * pxPerPt), 0, sheet.width - 1);
  const y0 = core.clamp(Math.round(cell.y * pxPerPt), 0, sheet.height - 1);
  const x1 = core.clamp(Math.round((cell.x + cell.w) * pxPerPt), 1, sheet.width);
  const y1 = core.clamp(Math.round((cell.y + cell.h) * pxPerPt), 1, sheet.height);
  const row = (y) => y >= 0 && y < sheet.height && sheet.data.fill(90, y * sheet.stride + x0 * sheet.comps, y * sheet.stride + x1 * sheet.comps);
  for (let k = 0; k < t; k++) {
    row(y0 + k);
    row(y1 - 1 - k);
  }
  for (let y = y0; y < y1; y++) {
    sheet.data.fill(90, y * sheet.stride + x0 * sheet.comps, y * sheet.stride + Math.min(x0 + t, x1) * sheet.comps);
    sheet.data.fill(90, y * sheet.stride + Math.max(x1 - t, x0) * sheet.comps, y * sheet.stride + x1 * sheet.comps);
  }
}

/** Ukuran lembar dan isinya; `turn` memutar lembar 90° agar semua lembar satu pekerjaan berorientasi sama. */
function orientSheet(plan, paper, turn) {
  const sheetW = plan.landscape ? paper.height : paper.width;
  const sheetH = plan.landscape ? paper.width : paper.height;
  if (!turn) return { sheetW, sheetH, cells: plan.cells };
  // Putar 90° searah jarum jam: (x, y) → (H - y - h, x)
  const box = (c) => ({ x: sheetH - c.y - c.h, y: c.x, w: c.h, h: c.w });
  const cells = plan.cells.map((c) => ({ ...c, ...box(c), rotate: c.rotate + 90, clip: c.clip ? box(c.clip) : undefined }));
  return { sheetW: sheetH, sheetH: sheetW, cells };
}

/** Pixmap lembar. */
function renderSheet(mupdf, doc, plan, { paper, pxPerPt, colorSpace, markup, border, turn = false }) {
  const { sheetW, sheetH, cells } = orientSheet(plan, paper, turn);
  const width = Math.max(1, Math.round(sheetW * pxPerPt));
  const height = Math.max(1, Math.round(sheetH * pxPerPt));
  const pix = new mupdf.Pixmap(colorSpace, [0, 0, width, height], false);
  pix.clear(255);
  try {
    for (const cell of cells) {
      drawCell(mupdf, doc, pix, cell, pxPerPt, { colorSpace, markup });
      if (border) drawFrame(pixelsOf(pix), cell.clip || cell, pxPerPt);
    }
    return pix;
  } catch (err) {
    core.destroyQuietly(pix);
    throw err;
  }
}

/** Nomor lembar untuk pesan: "2", "2 dan 5", atau "2, 5, 7, dan 12 lainnya". */
function listSheets(numbers) {
  const shown = numbers.slice(0, 6).map(String);
  if (numbers.length > shown.length) shown.push(`${numbers.length - shown.length} lainnya`);
  return shown.length < 3 ? shown.join(' dan ') : `${shown.slice(0, -1).join(', ')}, dan ${shown.at(-1)}`;
}

/**
 * Tulis semua lembar ke satu PDF berisi huruf dan garis aslinya. Lembar yang tidak bisa dicetak dengan cara itu dipasang
 * sebagai gambar. Mengembalikan { bytes, pictures: [{ sheet, reason }] }; tanpa `bytes` bila sebaiknya semuanya gambar.
 */
async function writeTextSheets(mupdf, doc, sheets, { common, dpi, landscapeJob, checkStop, onProgress }) {
  const { paper, markup, border } = common;
  const comments = markup !== 'document';
  const groups = core.getCatalog(doc).get('OCProperties', 'OCGs');
  const printed = new Set();
  for (let i = 0; groups.isArray() && i < groups.length; i++) if (layerState(doc, groups.get(i), i, 'Print') !== 'OFF') printed.add(groups.get(i).asIndirect());
  // Syarat gabungan (OCMD) dinilai lain oleh tiap penampil, jadi tidak dipercaya.
  const isPrinted = (layer) => layer.get('Type').toString() === '/OCG' && printed.has(layer.asIndirect());

  const reports = new Map();
  for (const { pageIndex } of sheets.flatMap((s) => s.cells)) {
    if (reports.has(pageIndex)) continue;
    const page = doc.loadPage(pageIndex);
    try {
      reports.set(pageIndex, inspectPage(mupdf, doc, page, { comments, isPrinted }));
    } finally {
      core.destroyQuietly(page);
    }
    if (reports.size % 20 === 0) {
      await new Promise(setImmediate);
      checkStop();
    }
  }
  const reasons = judgeSheets(sheets, reports, paper);
  const pictures = () => reasons.flatMap((reason, i) => (reason ? [{ sheet: i + 1, reason }] : []));
  // Bila kebanyakan lembarnya tetap gambar, cara biasa lebih hemat memori dan hasilnya seragam.
  const pointless = () => pictures().length * 2 > sheets.length;
  if (pointless()) return { pictures: pictures() };

  const [width, height] = landscapeJob ? [paper.height, paper.width] : [paper.width, paper.height];
  const writer = createSheetWriter(mupdf, doc, { width, height, comments, border });
  try {
    for (let i = 0; i < sheets.length; i++) {
      checkStop();
      const turn = sheets[i].landscape !== landscapeJob;
      if (!reasons[i]) {
        const { cells } = orientSheet(sheets[i], paper, turn);
        writer.addSheet(cells);
        if (!matchesSource(mupdf, doc, writer, cells, { height, comments })) {
          writer.dropLast();
          reasons[i] = 'different';
          if (pointless()) return { pictures: pictures() };
        }
      }
      if (reasons[i]) {
        const pix = renderSheet(mupdf, doc, sheets[i], { ...common, pxPerPt: dpi / 72, turn });
        try {
          writer.addPicture(pix.asJPEG(94, false));
        } finally {
          core.destroyQuietly(pix);
        }
      }
      onProgress?.({ current: i + 1, total: sheets.length, message: `Menyiapkan lembar ${i + 1} dari ${sheets.length}` });
      await new Promise(setImmediate);
    }
    const bytes = writer.save({ flat: ![...reports.values()].some((r) => r.count > 0) });
    return bytes.length > MAX_TEXT_BYTES ? { pictures: pictures() } : { bytes, pictures: pictures() };
  } finally {
    writer.destroy();
  }
}

function openSource(mupdf, { sessionId = null, dirty = false, filePath, password = '' }) {
  if (sessionId) {
    const { getSessionDocument } = require('./pdf-session-engine');
    const session = getSessionDocument(sessionId);
    if (session) {
      const { doc, pages } = session; // daftar halamannya diganti setiap kali susunannya berubah
      return { doc, pages, release() {}, isStale: () => getSessionDocument(sessionId)?.pages !== pages };
    }
    // File di disk tidak memuat perubahan yang belum disimpan, jadi tidak boleh menggantikan sesinya diam-diam.
    if (dirty || !filePath) {
      const err = new Error('Dokumen perlu dibuka ulang karena mesin pembaca sempat berhenti. Tutup jendela cetak ini, lalu cetak lagi.');
      err.code = 'SESSION_LOST';
      throw err;
    }
  }
  const doc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
  const pages = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i);
    const b = page.getBounds();
    pages.push({ width: Math.max(1, b[2] - b[0]), height: Math.max(1, b[3] - b[1]) });
    core.destroyQuietly(page);
  }
  return { doc, pages, release: () => core.destroyQuietly(doc) };
}

/**
 * Pratinjau: { sheetIndex, maxEdge } → satu lembar RGBA + jumlah lembar.
 * Cetak: { outputDir, dpi } → file JPEG per lembar, siap dikirim print-service. Dengan quality 'text' hasilnya satu PDF
 *        (`pdf`) berisi huruf aslinya; bila tidak bisa, tetap JPEG disertai alasannya di `warnings`.
 *        Begitu file `stopFile` ada, penyiapannya berhenti di lembar berikutnya.
 * Opsi: pageMode, pageRange, currentPage, subset, reverse, paperSize, orientation, layout, perSheet,
 *       order, border, scaling, customScale, binding, bookletSide, marginPt, overlapPt, color, markup.
 */
async function renderPrintSheets(payload = {}, onProgress) {
  let source = null;
  try {
    const mupdf = await core.getMuPDF();
    if (payload.sessionId) await require('./pdf-session-engine').readySession(payload.sessionId);
    source = openSource(mupdf, payload);
    const { doc, pages } = source;
    const indexes = selectPages(pages.length, payload);
    const paper = resolvePaper(payload.paperSize, pages[indexes[0]]);
    const sheets = planSheets(pages, indexes, { ...payload, paper });
    const common = {
      paper,
      colorSpace: payload.color === false ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB,
      markup: payload.markup || 'all',
      border: Boolean(payload.border),
    };

    if (!payload.outputDir) {
      const sheetIndex = core.clamp(Math.trunc(core.finiteOr(payload.sheetIndex, 0)), 0, sheets.length - 1);
      const plan = sheets[sheetIndex];
      const maxEdge = core.clamp(core.finiteOr(payload.maxEdge, 700), 100, 2400);
      const pix = renderSheet(mupdf, doc, plan, { ...common, colorSpace: common.colorSpace, pxPerPt: maxEdge / Math.max(paper.width, paper.height) });
      try {
        core.confirmRead(doc);
        const n = pix.getNumberOfComponents();
        const src = pix.getPixels();
        const stride = pix.getStride();
        const [width, height] = [pix.getWidth(), pix.getHeight()];
        const data = new Uint8ClampedArray(width * height * 4).fill(255);
        for (let y = 0; y < height; y++)
          for (let x = 0, i = y * stride, o = y * width * 4; x < width; x++, i += n, o += 4) {
            data[o] = src[i];
            data[o + 1] = n >= 3 ? src[i + 1] : src[i];
            data[o + 2] = n >= 3 ? src[i + 2] : src[i];
          }
        return {
          ok: true,
          sheetIndex,
          sheetCount: sheets.length,
          pageCount: indexes.length,
          landscape: plan.landscape,
          pageIndexes: plan.cells.map((c) => c.pageIndex),
          scalePercent: Math.round((plan.cells[0]?.scale || 1) * 100),
          tile: plan.tile || null,
          paper,
          width,
          height,
          data,
        };
      } finally {
        core.destroyQuietly(pix);
      }
    }

    fs.mkdirSync(payload.outputDir, { recursive: true });
    const checkStop = () => {
      if (payload.stopFile && fs.existsSync(payload.stopFile)) throw new Error('Pencetakan dibatalkan.');
      // Pembaca tetap bisa dipakai selagi lembarnya disiapkan; nomor halaman sesudah yang dihapus akan bergeser.
      core.confirmRead(doc); // gambar yang tidak terbaca dilewati diam-diam; lembar seperti itu tidak boleh sampai ke kertas
      if (source.isStale?.()) throw Object.assign(new Error('Belum ada yang dicetak karena halaman dokumennya diubah selagi lembarnya disiapkan. Silakan cetak lagi.'), { code: 'DOCUMENT_CHANGED' });
    };
    const landscapeJob = sheets.filter((s) => s.landscape).length * 2 > sheets.length;
    let dpi = core.clamp(core.finiteOr(payload.dpi, 300), 72, 600);
    const warnings = [];
    const limit = (area, reason) => {
      const most = Math.floor(72 * Math.sqrt(MAX_SHEET_PIXELS / area));
      if (dpi <= most) return;
      dpi = most;
      warnings.push(`Resolusi cetak diturunkan ke ${dpi} DPI karena ${reason} sangat besar.`);
    };
    limit(paper.width * paper.height, 'kertasnya');
    if (common.markup === 'all') limit(largestWholePage(doc, sheets, paper) / 2, 'ukuran cetak halamannya');
    const result = { ok: true, sheetCount: sheets.length, pageCount: indexes.length, landscape: landscapeJob, paper, dpi };
    if (payload.quality === 'text') {
      if (payload.layout === 'poster' || common.markup === 'formsOnly') {
        warnings.push('Poster dan isian formulir saja selalu dicetak sebagai gambar.');
      } else {
        const { bytes, pictures } = await writeTextSheets(mupdf, doc, sheets, { common, dpi, landscapeJob, checkStop, onProgress });
        checkStop();
        if (bytes) {
          const pdf = path.join(payload.outputDir, 'lembar.pdf');
          fs.writeFileSync(pdf, bytes);
          // Peringatan resolusi hanya berlaku bila ada lembar yang memang berupa gambar.
          if (pictures.length) warnings.push(`Lembar ${listSheets(pictures.map((p) => p.sheet))} dicetak sebagai gambar karena isinya (${EXAMPLES}) belum bisa dikirim sebagai teks asli.`);
          return { ...result, pdf, pictures, ...(pictures.length ? { warnings } : {}) };
        }
        warnings.push(`Dokumen ini dicetak sebagai gambar seperti biasa karena isinya (${EXAMPLES}) belum bisa dikirim sebagai teks asli.`);
        result.pictures = pictures;
      }
    }

    const files = [];
    for (let i = 0; i < sheets.length; i++) {
      checkStop();
      const pix = renderSheet(mupdf, doc, sheets[i], { ...common, pxPerPt: dpi / 72, turn: sheets[i].landscape !== landscapeJob });
      try {
        const file = path.join(payload.outputDir, `lembar-${String(i + 1).padStart(5, '0')}.jpg`);
        fs.writeFileSync(file, pix.asJPEG(94, false));
        files.push(file);
      } finally {
        core.destroyQuietly(pix);
      }
      onProgress?.({ current: i + 1, total: sheets.length, message: `Menyiapkan lembar ${i + 1} dari ${sheets.length}` });
      await new Promise(setImmediate);
    }
    checkStop();
    result.files = files;
    if (warnings.length) result.warnings = warnings;
    return result;
  } catch (err) {
    return core.failure(err, 'Gagal menyiapkan halaman untuk dicetak.');
  } finally {
    source?.release();
  }
}

module.exports = { PAPERS, resolvePaper, planSheets, selectPages, renderPrintSheets };
