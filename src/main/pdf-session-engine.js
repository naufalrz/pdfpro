// ============================================================================
// SESI PEMBACA — dokumen yang tetap terbuka di memori selama tab-nya terbuka.
//
// Komentar, isian formulir, dan pengaturan halaman langsung mengubah dokumen di memori,
// dengan undo/redo dari jurnal MuPDF, lalu ditulis ke disk saat pengguna menyimpan.
//
// Setiap perubahan juga dicatat sebagai data (`ops`). Catatan itu ditulis ke folder
// pemulihan, sehingga setelah aplikasi tertutup paksa perubahan bisa diputar ulang.
// Setelah dokumen diserialkan, jurnal MuPDF tidak bisa lagi membatalkan operasi sebelumnya
// dan nomor objeknya bisa berubah. Langkah seperti itu dicapai dengan memutar ulang catatan
// tadi di dokumen yang baru dibuka, jadi catatan tidak boleh menyebut nomor objek atau
// bergantung pada file lain yang bisa hilang (lihat keepFile).
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./pdf-core');
const { buildTextLayer, buildOverlayLayer, buildSearchPattern, searchLayer, stripAccents } = require('./pdf-text-layer');

const MAX_DISPLAY_LISTS = 10;
const MAX_PIXELS = 24e6;
const MAX_MATCHES = 5000;
const sessions = new Map();
let nextSession = 1;

// Dimuat saat dibutuhkan supaya membuka dokumen tetap cepat.
const annotModel = () => require('./pdf-annot-model');
const reviewEngine = () => require('./pdf-review-engine');
const formsEngine = () => require('./pdf-forms-engine');
const pagesEngine = () => require('./pdf-pages-engine');

const LOST = {
  ok: false,
  code: 'SESSION_LOST',
  error: 'Dokumen perlu dibuka ulang karena mesin pembaca sempat berhenti.',
};
const BUSY = 'Perubahan sebelumnya masih diproses. Coba lagi sebentar.';

function withSession(fn, fallbackMessage) {
  return async (payload = {}, onProgress) => {
    const session = sessions.get(payload.sessionId);
    if (!session) return { ...LOST };
    try {
      return await fn(session, payload, onProgress);
    } catch (err) {
      return core.failure(err, fallbackMessage);
    }
  };
}

// ---------------------------------------------------------------------------
// Informasi dokumen
// ---------------------------------------------------------------------------
function rectOf(obj) {
  if (!obj || obj.isNull()) return null;
  const a = obj.resolve();
  if (!a.isArray() || a.length < 4) return null;
  const v = [0, 1, 2, 3].map((i) => a.get(i).asNumber());
  return [Math.min(v[0], v[2]), Math.min(v[1], v[3]), Math.max(v[0], v[2]), Math.max(v[1], v[3])];
}

/** Ukuran tampil setiap halaman tanpa memuat isinya (cepat untuk dokumen ribuan halaman). */
function readPageSizes(doc) {
  const rules = core.readPageLabelRules(doc);
  const label = makeLabeler(rules);
  const total = doc.countPages();
  const pages = [];
  for (let i = 0; i < total; i++) {
    let width = 612;
    let height = 792;
    let rotation = 0;
    try {
      const obj = doc.findPage(i);
      const media = rectOf(obj.getInheritable('MediaBox')) || [0, 0, 612, 792];
      const crop = rectOf(obj.getInheritable('CropBox'));
      let box = media;
      if (crop) {
        const r = [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])];
        if (r[2] > r[0] && r[3] > r[1]) box = r;
      }
      const unit = obj.get('UserUnit');
      const scale = unit.isNumber() && unit.asNumber() > 0 ? unit.asNumber() : 1;
      const rot = obj.getInheritable('Rotate');
      rotation = rot && rot.isNumber() ? (((Math.round(rot.asNumber() / 90) * 90) % 360) + 360) % 360 : 0;
      width = (box[2] - box[0]) * scale;
      height = (box[3] - box[1]) * scale;
      if (!(width > 0 && height > 0)) [width, height] = [612, 792];
      if (rotation % 180) [width, height] = [height, width];
    } catch {
      // halaman rusak: pakai ukuran baku agar tata letak tetap utuh
    }
    pages.push({ width: +width.toFixed(2), height: +height.toFixed(2), rotation, label: label(i) });
  }
  return pages;
}

function makeLabeler(rules) {
  if (!rules.length) return (i) => String(i + 1);
  const roman = (n) => {
    const table = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let s = '';
    let v = n;
    for (const [k, r] of table) while (v >= k) [s, v] = [s + r, v - k];
    return s;
  };
  const alpha = (n) => String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);
  const styles = {
    D: String,
    r: roman,
    R: (n) => roman(n).toUpperCase(),
    a: alpha,
    A: (n) => alpha(n).toUpperCase(),
  };
  return (i) => {
    let rule = null;
    for (const r of rules) if (r.start <= i) rule = r;
    if (!rule) return String(i + 1);
    const n = rule.first + i - rule.start;
    return `${rule.prefix}${styles[rule.style] ? styles[rule.style](n) : ''}` || String(i + 1);
  };
}

function readPermissions(doc) {
  const has = (name) => {
    try {
      return doc.hasPermission(name) !== false;
    } catch {
      return true;
    }
  };
  return { print: has('print'), copy: has('copy'), modify: has('edit'), annotate: has('annotate'), form: has('form'), assemble: has('assemble') };
}

function readLayers(doc) {
  const layers = [];
  try {
    for (let i = 0; i < doc.countLayers(); i++) layers.push({ index: i, name: doc.getLayerName(i) || `Layer ${i + 1}`, visible: doc.isLayerVisible(i) });
  } catch {
    return [];
  }
  return layers;
}

function readAttachments(doc) {
  const out = [];
  try {
    for (const [name, ref] of Object.entries(doc.getEmbeddedFiles() || {})) {
      const { read, ...info } = core.readFileSpec(ref);
      out.push({ name, ...info });
    }
  } catch {
    return out;
  }
  return out;
}

const itemsOf = (array) => (array.isArray() ? Array.from({ length: array.length }, (_, i) => array.get(i)) : []);

/** Kolom yang tampak dan boleh diisi: bukan Hidden atau NoView, dan bukan hanya-baca. */
const canFill = (annot) => annot.get('Subtype').asName() === 'Widget' && !(numberOf(annot.get('F')) & 34) && !(numberOf(annot.getInheritable('Ff')) & 1);
const numberOf = (obj) => (obj.isNumber() ? obj.asNumber() : 0);

/**
 * Formulir di dokumen secara ringkas. Kolom tanda tangan tidak dihitung sebagai isian (dokumen yang hanya
 * ditandatangani bukan formulir); yang masih kosong didaftar beserta halamannya. `fieldPages`: halaman yang kolomnya bisa diisi.
 */
function readForm(doc) {
  const form = { hasForm: false, hasSignatures: core.hasDigitalSignatures(doc), unsignedFields: [], fieldPages: [] };
  const empty = new Map(); // nomor objek tampilan kolom → nama kolom
  const visit = (ref, inherited, prefix, depth) => {
    const field = ref.resolve();
    const type = field.get('FT').isName() ? field.get('FT').asName() : inherited;
    const name = [prefix, field.get('T').isString() ? field.get('T').asString() : ''].filter(Boolean).join('.');
    const kids = itemsOf(field.get('Kids'));
    const children = kids.filter((kid) => kid.get('T').isString());
    if (children.length && depth < 8) children.forEach((kid) => visit(kid, type, name, depth + 1));
    else if (type === 'Sig') {
      if (!field.getInheritable('V').isDictionary()) for (const widget of kids.length ? kids : [ref]) if (widget.isIndirect()) empty.set(widget.asIndirect(), name);
    } else if (type) form.hasForm = true;
  };
  try {
    for (const ref of itemsOf(core.getCatalog(doc).get('AcroForm', 'Fields'))) visit(ref, null, '', 0);
    for (let i = 0; (form.hasForm || empty.size) && i < doc.countPages(); i++) {
      const annots = itemsOf(doc.findPage(i).get('Annots'));
      if (annots.some(canFill)) form.fieldPages.push(i);
      for (const annot of annots) {
        if (!annot.isIndirect() || !empty.has(annot.asIndirect())) continue;
        form.unsignedFields.push({ pageIndex: i, name: empty.get(annot.asIndirect()) });
        empty.delete(annot.asIndirect());
      }
    }
  } catch {
    // susunan formulir rusak: yang sempat terbaca tetap dipakai
  }
  return form;
}

const flatOutline = (nodes) => nodes.flatMap((node) => [node, ...flatOutline(node.children)]);

/**
 * Daftar isi untuk tampilan. `src` adalah nomor urut butirnya, bukan nomor objek, supaya perubahan daftar isi tetap
 * menunjuk butir yang sama saat diputar ulang. `id` hanya pembeda butir di layar.
 */
function outlineOf(doc) {
  let count = 0;
  if (Array.isArray(doc)) return doc; // sudah dibaca dari salinan
  const number = (nodes) =>
    nodes.map(({ src: id, ...node }) => {
      const src = count++;
      return { ...node, id, src, children: number(node.children) };
    });
  return number(core.readOutline(doc));
}

/**
 * Daftar isi dokumen bertanda tangan dibaca dari salinan saat dibuka: MuPDF membetulkan tautan bookmark yang janggal saat membacanya,
 * dan perbaikan itu ikut tersimpan sehingga tanda tangannya disebut tidak sah. Setelah daftar isi atau susunan halaman diubah
 * pengguna, yang dibaca adalah dokumennya sendiri.
 */
function outlineFor(session) {
  const touched = session.ops.slice(0, session.position).some((op) => op.outline || op.structure);
  return outlineOf(session.outline && !touched ? session.outline : session.doc);
}

function describe(session) {
  const { doc } = session;
  const meta = (key) => {
    try {
      return doc.getMetaData(key) || '';
    } catch {
      return '';
    }
  };
  return {
    ok: true,
    sessionId: session.id,
    filePath: session.filePath,
    fileName: path.basename(session.filePath),
    fileSize: session.stat.size,
    mtimeMs: session.stat.mtimeMs,
    pageCount: session.pages.length,
    pages: session.pages,
    title: meta('info:Title'),
    author: meta('info:Author'),
    encrypted: core.isEncrypted(doc),
    permissions: readPermissions(doc),
    outline: outlineFor(session),
    layers: readLayers(doc),
    attachments: readAttachments(doc),
    ...readForm(doc),
    repaired: Boolean(session.repaired),
    recoveryId: recoveryName(session),
    ...state(session),
  };
}

function state(session) {
  return {
    revision: session.revision,
    dirty: session.position !== session.savedPosition,
    canUndo: session.position > 0,
    canRedo: session.position < session.ops.length,
    undoLabel: session.position > 0 ? session.ops[session.position - 1].label : null,
    redoLabel: session.position < session.ops.length ? session.ops[session.position].label : null,
  };
}

// ---------------------------------------------------------------------------
// Buka & tutup
// ---------------------------------------------------------------------------
/** Dokumen siap pakai dari isi sebuah file, dengan riwayat perubahan yang masih kosong. */
async function loadDocument(bytes, password) {
  const mupdf = await core.getMuPDF();
  const doc = core.openPdfBytes(mupdf, bytes, password);
  try {
    if (!doc.countPages()) throw new core.PdfOpenError('INVALID', 'Dokumen ini tidak memiliki halaman yang bisa ditampilkan.');
    // MuPDF memperbaiki daftar isi yang janggal saat pertama dibaca; lakukan sebelum jurnal aktif
    // supaya perbaikan itu tidak terhitung sebagai perubahan pengguna. Dokumen bertanda tangan dibaca dari salinan.
    let outline = null;
    if (!core.hasDigitalSignatures(doc)) {
      // Isian formulir yang meminta digambar ulang ditampilkan seperti nanti tersimpan (label pilihan, bukan kodenya). Belum terhitung
      // perubahan, dan dokumen bertanda tangan tidak disentuh karena perubahan itu ikut tersimpan.
      formsEngine().settleAppearances(mupdf, doc);
      core.readOutline(doc);
    } else {
      const copy = core.openPdfBytes(mupdf, bytes, password);
      try {
        outline = outlineOf(copy);
      } finally {
        core.destroyQuietly(copy);
      }
    }
    doc.enableJournal();
    return {
      mupdf,
      doc,
      pages: readPageSizes(doc),
      ops: [],
      position: 0,
      marks: [doc.getJournal().position],
      savedPosition: 0,
      repaired: typeof doc.wasRepaired === 'function' ? Boolean(doc.wasRepaired()) : false,
      outline,
      lists: new Map(),
      text: new Map(),
      overlay: new Map(),
    };
  } catch (err) {
    core.destroyQuietly(doc);
    throw err;
  }
}

/** Ganti dokumen sesi dengan hasil loadDocument(). */
function adopt(session, next, stat = session.stat) {
  closeCaches(session);
  core.destroyQuietly(session.doc);
  Object.assign(session, next, { stat, revision: session.revision + 1 });
  restoreLayers(session);
}

/** Pilihan tampil/sembunyi layer bukan isi dokumen: MuPDF melupakannya setiap kali dokumen dibuka ulang atau diserialkan. */
function restoreLayers({ doc, layers }) {
  if (!layers) return;
  const now = readLayers(doc);
  for (const { name, visible } of layers) {
    const at = now.findIndex((layer) => layer.name === name);
    if (at < 0) continue;
    const [layer] = now.splice(at, 1);
    if (layer.visible !== visible) doc.setLayerVisible(layer.index, visible);
  }
}

function closeCaches(session) {
  for (const entry of session.lists?.values() || []) core.destroyQuietly(entry.list);
  session.lists = new Map();
  session.text = new Map();
  session.overlay = new Map();
}

/** Ukuran dan waktu ubah file di disk; null bila file tidak ada atau tidak bisa diperiksa. */
function stampOf(filePath) {
  try {
    const { size, mtimeMs } = fs.statSync(filePath);
    return { size, mtimeMs };
  } catch {
    return null;
  }
}

function diskChanged({ filePath, stat }) {
  const now = stampOf(filePath);
  return !now || now.size !== stat.size || Math.abs(now.mtimeMs - stat.mtimeMs) > 1;
}

async function sessionOpen({ filePath, password = '', recoverId = null } = {}) {
  const session = { id: `s${process.pid}-${nextSession++}`, filePath: filePath ? path.resolve(filePath) : '', password: String(password || ''), searchToken: 0, revision: 0 };
  try {
    const stamp = stampOf(session.filePath); // diambil sebelum dibaca: file yang berubah selagi dibaca akan dikenali sebagai berubah
    const bytes = core.readPdfFile(session.filePath);
    adopt(session, await loadDocument(bytes, session.password), { size: bytes.length, mtimeMs: stamp?.mtimeMs ?? 0 });
    const lost = core.lostPages(session.doc);
    let warnings = session.repaired
      ? [`Struktur file ini rusak dan sudah diperbaiki di memori.${lost ? ` ${lost} halaman tercatat di dokumen ini tetapi tidak ada di dalam filenya.` : ''} Simpan ulang untuk memperbaiki filenya.`]
      : [];
    if (recoverId) warnings = warnings.concat(await replayRecovery(session, recoverId));
    sessions.set(session.id, session);
    const info = describe(session);
    if (warnings.length) info.warnings = warnings;
    return info;
  } catch (err) {
    closeCaches(session);
    core.destroyQuietly(session.doc);
    return core.failure(err, 'Gagal membuka dokumen PDF.');
  }
}

/**
 * Ringkasan cepat sebuah file untuk daftar file di alat-alat, tanpa membuka sesi.
 * `thumbEdge` > 0 menyertakan gambar halaman pertama.
 */
async function probePdf({ filePath, password = '', thumbEdge = 0 } = {}) {
  const probe = { lists: new Map() };
  try {
    probe.mupdf = await core.getMuPDF();
    probe.doc = core.openAuthenticatedPdf(probe.mupdf, filePath, password);
    const { doc } = probe;
    const result = {
      ok: true,
      filePath: path.resolve(filePath),
      fileName: path.basename(filePath),
      fileSize: fs.statSync(filePath).size,
      pageCount: doc.countPages(),
      encrypted: core.isEncrypted(doc),
      permissions: readPermissions(doc),
      ...readForm(doc),
    };
    if (thumbEdge > 0 && result.pageCount) {
      try {
        const bounds = displayList(probe, 0, 'all').bounds;
        const { width, height, data } = renderRgba(probe, { pageIndex: 0, scale: thumbEdge / Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]) });
        result.thumb = { width, height, data };
      } catch {
        // halaman pertama rusak: daftar file tetap bisa dipakai tanpa gambar mini
      }
    }
    return result;
  } catch (err) {
    return core.failure(err, 'File PDF ini tidak bisa dibaca.');
  } finally {
    closeCaches(probe);
    core.destroyQuietly(probe.doc);
  }
}

async function sessionClose({ sessionId, keepRecovery = false } = {}) {
  const session = sessions.get(sessionId);
  if (!session) return { ok: true };
  sessions.delete(sessionId);
  closeCaches(session);
  core.destroyQuietly(session.doc);
  if (!keepRecovery) removeRecovery(session);
  if (session.versionDir) removeQuietly(session.versionDir);
  return { ok: true };
}

const sessionInfo = withSession(async (session, { checkDisk = false }) => {
  const info = describe(session);
  if (checkDisk) {
    if (stampOf(session.filePath)) info.changedOnDisk = diskChanged(session);
    else info.missingOnDisk = true;
  }
  return info;
}, 'Gagal membaca informasi dokumen.');

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------
/** @param layers 'all' | 'content' (tanpa komentar dan kolom formulir) | 'nofields' (tanpa kolom formulir, untuk perancang formulir) */
function displayList(session, pageIndex, layers) {
  const key = `${pageIndex}|${layers}`;
  const cached = session.lists.get(key);
  if (cached) {
    session.lists.delete(key);
    session.lists.set(key, cached);
    return cached;
  }
  const page = session.doc.loadPage(pageIndex);
  try {
    const entry = { list: core.pageDisplayList(session.mupdf, page, { annotations: layers !== 'content', fields: layers === 'all' }), bounds: page.getBounds() };
    session.lists.set(key, entry);
    if (session.lists.size > MAX_DISPLAY_LISTS) {
      const oldest = session.lists.keys().next().value;
      core.destroyQuietly(session.lists.get(oldest).list);
      session.lists.delete(oldest);
    }
    return entry;
  } finally {
    core.destroyQuietly(page);
  }
}

/** Render RGBA putih buram. `clip` dalam piksel hasil render, untuk petak tajam saat zoom tinggi. */
function renderRgba(session, { pageIndex, scale, rotation = 0, clip = null, layers = 'all' }) {
  const { mupdf } = session;
  const { list, bounds } = displayList(session, pageIndex, layers);
  const turn = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
  let matrix = mupdf.Matrix.concat(mupdf.Matrix.scale(scale, scale), mupdf.Matrix.rotate(turn));
  const r = mupdf.Rect.transform(bounds, matrix);
  matrix = mupdf.Matrix.concat(matrix, mupdf.Matrix.translate(-r[0], -r[1]));
  const fullW = Math.max(1, Math.round(r[2] - r[0]));
  const fullH = Math.max(1, Math.round(r[3] - r[1]));
  let box = [0, 0, fullW, fullH];
  if (clip) {
    const x0 = core.clamp(Math.floor(clip.x), 0, fullW - 1);
    const y0 = core.clamp(Math.floor(clip.y), 0, fullH - 1);
    box = [x0, y0, core.clamp(Math.ceil(clip.x + clip.w), x0 + 1, fullW), core.clamp(Math.ceil(clip.y + clip.h), y0 + 1, fullH)];
  }
  let pix = null;
  let dev = null;
  try {
    pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, true);
    pix.clear(255);
    dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix);
    list.run(dev, matrix);
    dev.close();
    return { width: box[2] - box[0], height: box[3] - box[1], x: box[0], y: box[1], fullWidth: fullW, fullHeight: fullH, data: pix.getPixels().slice() };
  } finally {
    core.destroyQuietly(dev, pix);
  }
}

const sessionRender = withSession(async (session, { pageIndex, scale = 1, rotation = 0, clip = null, annotations = true, fields = true }) => {
  const page = session.pages[pageIndex];
  if (!page) throw new Error('Halaman tidak ada di dokumen ini.');
  let s = core.clamp(core.finiteOr(scale, 1), 0.02, 64);
  const pixels = clip ? clip.w * clip.h : page.width * page.height * s * s;
  if (pixels > MAX_PIXELS) s *= Math.sqrt(MAX_PIXELS / pixels);
  const out = renderRgba(session, { pageIndex, scale: s, rotation, clip: s === scale || !clip ? clip : null, layers: annotations === false ? 'content' : fields === false ? 'nofields' : 'all' });
  return { ok: true, pageIndex, scale: s, rotation, revision: session.revision, ...out };
}, 'Halaman gagal ditampilkan.');

const sessionThumbnails = withSession(async (session, { pageIndexes = [], maxEdge = 160 }) => {
  const items = [];
  for (const pageIndex of pageIndexes.slice(0, 40)) {
    const page = session.pages[pageIndex];
    if (!page) continue;
    try {
      const { width, height, data } = renderRgba(session, { pageIndex, scale: maxEdge / Math.max(page.width, page.height) });
      items.push({ pageIndex, width, height, data });
    } catch {
      items.push({ pageIndex, error: true });
    }
    await new Promise(setImmediate);
  }
  return { ok: true, revision: session.revision, items };
}, 'Gambar mini halaman gagal dibuat.');

/** Potongan halaman beresolusi tinggi untuk alat Snapshot. */
const sessionCopyRegion = withSession(async (session, { pageIndex, xNorm, yNorm, wNorm, hNorm, rotation = 0, dpi = 300 }) => {
  const page = session.pages[pageIndex];
  if (!page) throw new Error('Halaman tidak ada di dokumen ini.');
  const turned = rotation % 180 !== 0;
  const W = turned ? page.height : page.width;
  const H = turned ? page.width : page.height;
  let scale = core.clamp(core.finiteOr(dpi, 300), 36, 600) / 72;
  const area = wNorm * W * hNorm * H;
  if (!(area > 0)) throw new Error('Tandai area yang ingin disalin.');
  if (area * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / area);
  const clip = { x: xNorm * W * scale, y: yNorm * H * scale, w: wNorm * W * scale, h: hNorm * H * scale };
  return { ok: true, dpi: Math.round(scale * 72), ...renderRgba(session, { pageIndex, scale, rotation, clip }) };
}, 'Area halaman gagal disalin.');

// ---------------------------------------------------------------------------
// Teks, tautan, objek halaman
// ---------------------------------------------------------------------------
function textLayer(session, pageIndex) {
  let layer = session.text.get(pageIndex);
  if (!layer) {
    const page = session.doc.loadPage(pageIndex);
    try {
      layer = buildTextLayer(page);
    } finally {
      core.destroyQuietly(page);
    }
    session.text.set(pageIndex, layer);
  }
  return layer;
}

/** Teks isian formulir, kotak teks, dan stempel: terlihat di halaman, jadi ikut dicari. */
function overlayLayer(session, pageIndex) {
  let layer = session.overlay.get(pageIndex);
  if (!layer) session.overlay.set(pageIndex, (layer = buildOverlayLayer(session.mupdf, session.doc, pageIndex)));
  return layer;
}

const sessionTextLayer = withSession(async (session, { pageIndex }) => {
  if (!session.pages[pageIndex]) throw new Error('Halaman tidak ada di dokumen ini.');
  const { lines } = textLayer(session, pageIndex);
  return { ok: true, pageIndex, revision: session.revision, lines };
}, 'Teks halaman gagal dibaca.');

function readLinks(session, page, frame) {
  const out = [];
  for (const [index, link] of page.getLinks().entries()) {
    try {
      const rect = { index, ...frame.normFromFitzRect(link.getBounds()) };
      const uri = String(link.getURI() || '');
      if (link.isExternal()) {
        out.push({ ...rect, kind: /^mailto:/i.test(uri) ? 'email' : /^(file:|[a-z]:\\|\\\\)/i.test(uri) ? 'file' : 'url', uri });
      } else {
        const dest = session.doc.resolveLinkDestination(link);
        const target = session.pages[dest.page];
        if (!target) continue;
        const y = Number.isFinite(dest.y) && /XYZ|FitH|FitBH|FitR/.test(dest.type) ? core.clamp(dest.y / target.height, 0, 1) : 0;
        out.push({ ...rect, kind: 'page', targetPage: dest.page, targetY: y });
      }
    } catch {
      // tautan rusak: lewati, yang lain tetap bisa diklik
    } finally {
      core.destroyQuietly(link);
    }
  }
  return out;
}

const sessionPageObjects = withSession(async (session, { pageIndex }) => {
  if (!session.pages[pageIndex]) throw new Error('Halaman tidak ada di dokumen ini.');
  const { mupdf, doc } = session;
  const page = doc.loadPage(pageIndex);
  let links = [];
  try {
    links = readLinks(session, page, core.getPageFrame(mupdf, page));
  } finally {
    core.destroyQuietly(page);
  }
  // Satu bagian yang rusak tidak boleh mematikan bagian lain di halaman yang sama.
  const attempt = (read) => {
    try {
      return read();
    } catch (err) {
      console.error(`Halaman ${pageIndex + 1}: ${err?.message}`);
      return [];
    }
  };
  return {
    ok: true,
    pageIndex,
    revision: session.revision,
    links,
    annotations: attempt(() => annotModel().listAnnotations(mupdf, doc, pageIndex)),
    widgets: attempt(() => (core.getCatalog(doc).get('AcroForm', 'Fields').isNull() ? [] : formsEngine().listWidgets(mupdf, doc, pageIndex))),
  };
}, 'Isi interaktif halaman gagal dibaca.');

/** Halaman yang punya komentar, diperiksa dari kamusnya supaya halaman lain tidak perlu dimuat. */
function hasMarkup(doc, pageIndex) {
  const annots = doc.findPage(pageIndex).get('Annots');
  if (!annots || annots.isNull()) return false;
  const list = annots.resolve();
  for (let i = 0; i < list.length; i++) {
    const subtype = list.get(i).get('Subtype');
    if (subtype.isName() && !['Link', 'Widget', 'Popup'].includes(subtype.asName())) return true;
  }
  return false;
}

/** Seluruh komentar di dokumen, untuk panel Komentar. */
const sessionComments = withSession(async (session) => {
  const items = [];
  for (let i = 0; i < session.pages.length; i++) {
    let found = false;
    try {
      found = hasMarkup(session.doc, i);
      if (found) items.push(...annotModel().listAnnotations(session.mupdf, session.doc, i));
    } catch (err) {
      console.error(`Komentar halaman ${i + 1}: ${err?.message}`);
    }
    if (found || i % 50 === 49) {
      await new Promise(setImmediate);
      if (!sessions.has(session.id)) return { ...LOST };
    }
  }
  return { ok: true, revision: session.revision, items };
}, 'Komentar gagal dibaca.');

const sessionSearch = withSession(async (session, payload, onProgress) => {
  const { query, caseSensitive = false, wholeWord = false, regex = false, ignoreAccents = true, pageRange = '' } = payload;
  const q = String(query ?? '');
  if (!q.trim()) return { ok: true, matches: [], totalMatches: 0 };
  const token = ++session.searchToken;
  const pattern = buildSearchPattern(ignoreAccents && !regex ? [...q].map(stripAccents).join('') : q, { caseSensitive, wholeWord, regex });
  const pages = core.parsePageRange(pageRange, session.pages.length);
  const matches = [];
  let textPages = 0;
  for (let k = 0; k < pages.length; k++) {
    const layers = [textLayer(session, pages[k]), overlayLayer(session, pages[k])];
    if (layers.some((layer) => layer.text)) textPages++;
    for (const layer of layers) {
      for (const m of searchLayer(layer, pattern, { ignoreAccents, limit: MAX_MATCHES + 1 - matches.length })) matches.push({ pageIndex: pages[k], ...m });
    }
    if (matches.length > MAX_MATCHES) break;
    if (k % 8 === 7) {
      onProgress?.({ current: k + 1, total: pages.length });
      await new Promise(setImmediate);
      if (session.searchToken !== token) return { ok: false, superseded: true, error: 'Pencarian diganti yang baru.' };
      if (!sessions.has(session.id)) return { ...LOST };
    }
  }
  const truncated = matches.length > MAX_MATCHES;
  if (truncated) matches.length = MAX_MATCHES;
  return { ok: true, matches, totalMatches: matches.length, truncated, noTextPages: pages.length - textPages, pagesSearched: pages.length };
}, 'Pencarian gagal.');

// ---------------------------------------------------------------------------
// Perubahan (semuanya bisa dibatalkan)
// ---------------------------------------------------------------------------
const ALL_PAGES = 'all';

/**
 * Perubahan yang memakai isi file lain (halaman sisipan, lampiran) bisa diputar ulang jauh sesudahnya, saat file itu mungkin
 * sudah dihapus, dipindah, atau diubah. Karena itu isinya disalin dulu ke samping catatan pemulihan, dan ikut dibuang
 * bersamanya. Salinan file berpassword tidak dikunci, supaya passwordnya tidak perlu tertulis di catatan.
 * @returns bagian payload yang menyebut file itu; dibaca dengan sourceOf()
 */
function keepFile(session, filePath, password = '') {
  const plain = { filePath, ...(password ? { password } : {}) };
  try {
    const { size, mtimeMs, birthtime } = fs.statSync(filePath);
    const key = [path.resolve(filePath), size, mtimeMs, Boolean(password)].join('|');
    session.copies ||= new Map();
    if (!session.copies.has(key)) {
      const copy = crypto.randomUUID();
      const target = path.join(filesDir(session), copy);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (password) {
        const source = core.openAuthenticatedPdf(session.mupdf, filePath, password);
        try {
          fs.writeFileSync(target, core.serializePdf(source, { garbage: 0, encryption: 'none', allowIncremental: false }).bytes);
        } finally {
          core.destroyQuietly(source);
        }
      } else fs.copyFileSync(filePath, target);
      session.copies.set(key, copy);
    }
    return { filePath, copy: session.copies.get(key), fileCreatedAt: birthtime.toISOString(), ...(password ? { password: '' } : {}) };
  } catch {
    return plain; // filenya tidak terbaca (atau salinannya tidak bisa ditulis): pesan yang tepat datang dari perubahannya sendiri
  }
}

function sourceOf(session, { filePath, copy }) {
  const kept = copy ? path.join(filesDir(session), copy) : null;
  return kept && fs.existsSync(kept) ? kept : filePath;
}

const OPERATIONS = {
  annotate(session, { actions }) {
    const model = annotModel();
    const affected = new Set();
    const ids = [];
    const specOf = (spec) => (spec.filePath ? { ...spec, fileName: spec.fileName || path.basename(spec.filePath), filePath: sourceOf(session, spec) } : spec);
    for (const a of actions) {
      const args = [session.mupdf, session.doc];
      const result =
        a.action === 'create'
          ? model.createAnnotation(...args, specOf(a.spec))
          : a.action === 'delete'
          ? model.deleteAnnotation(...args, { pageIndex: a.pageIndex, id: a.id })
          : model.updateAnnotation(...args, { pageIndex: a.pageIndex, id: a.id, patch: a.patch });
      (result.affectedPages || []).forEach((p) => affected.add(p));
      ids.push(result.id);
    }
    return { affectedPages: [...affected], ids };
  },

  setField(session, { pageIndex, widgetIndex, value }) {
    return formsEngine().setWidgetValue(session.mupdf, session.doc, { pageIndex, widgetIndex, value });
  },

  /** Tombol "Kosongkan" di formulir: seluruh kolom sebagai satu langkah urungkan. */
  resetForm(session, { fieldNames, exclude }) {
    return formsEngine().resetWidgets(session.mupdf, session.doc, { fieldNames, exclude });
  },

  outline(session, { tree }) {
    const numbers = flatOutline(core.readOutline(session.doc)).map((node) => node.src);
    const known = (nodes) => nodes.map((node) => ({ ...node, src: numbers[node.src], children: known(node.children || []) }));
    core.writeOutline(session.mupdf, session.doc, known(tree || []));
    return { affectedPages: [], outline: true };
  },

  /** Hapus dulu (nomor urut dari sessionPageObjects), baru tambah; mengubah tautan = keduanya sekaligus. */
  links(session, { add = [], remove = [] }) {
    const { mupdf, doc } = session;
    const affected = new Set();
    const onPage = (pageIndex, fn) => {
      if (!session.pages[pageIndex]) throw new Error('Halaman tidak ada di dokumen ini.');
      const page = doc.loadPage(pageIndex);
      try {
        fn(page);
        affected.add(pageIndex);
      } finally {
        core.destroyQuietly(page);
      }
    };
    for (const { pageIndex, index } of [...remove].sort((a, b) => b.index - a.index)) {
      onPage(pageIndex, (page) => {
        const link = page.getLinks()[index];
        if (!link) throw new Error('Tautan itu sudah tidak ada.');
        page.deleteLink(link);
      });
    }
    for (const item of add) {
      onPage(item.pageIndex, (page) => {
        const rect = core.getPageFrame(mupdf, page).fitzRectFromNorm(item);
        if (item.uri) {
          page.createLink(rect, String(item.uri));
          return;
        }
        const target = session.pages[item.targetPage];
        if (!target) throw new Error('Halaman tujuan tautan tidak ada.');
        page.createLink(rect, doc.formatLinkURI({ type: 'XYZ', page: item.targetPage, x: 0, y: core.normOr(item.targetY, 0) * target.height, zoom: 0 }));
      });
    }
    return { affectedPages: [...affected] };
  },

  /** Lampiran tingkat dokumen. */
  attachments(session, { add = [], remove = [] }) {
    const { doc } = session;
    const existing = new Set(Object.keys(doc.getEmbeddedFiles() || {}));
    for (const name of remove) {
      if (!existing.delete(name)) throw new Error('Lampiran itu sudah tidak ada.');
      doc.deleteEmbeddedFile(name);
    }
    for (const item of add) {
      const source = sourceOf(session, item);
      if (!fs.existsSync(source)) throw new Error(`File "${path.basename(item.filePath)}" tidak ditemukan.`);
      const stat = fs.statSync(source);
      const { name: base, ext } = path.parse(item.filePath);
      let name = `${base}${ext}`;
      for (let n = 2; existing.has(name); n++) name = `${base} (${n})${ext}`;
      existing.add(name);
      doc.insertEmbeddedFile(name, core.createFileSpec(doc, { name, bytes: fs.readFileSync(source), createdAt: item.fileCreatedAt || stat.birthtime, modifiedAt: stat.mtime }));
    }
    return { affectedPages: [], attachments: true };
  },

  async pages(session, payload) {
    const { doc, mupdf } = session;
    const total = doc.countPages();
    const exists = (i) => Number.isInteger(i) && i >= 0 && i < total;
    const list = (payload.pages || []).filter(exists);
    const all = Array.from({ length: total }, (_, i) => i);
    const { inPlace } = pagesEngine();
    let outcome = {};
    switch (payload.op) {
      case 'rotate':
        if (!list.length) throw new Error('Pilih halaman yang akan diputar.');
        for (const i of list) {
          const obj = doc.findPage(i);
          const now = obj.getInheritable('Rotate');
          const deg = now && now.isNumber() ? now.asNumber() : 0;
          obj.put('Rotate', ((deg + core.finiteOr(payload.delta, 90)) % 360 + 360) % 360);
        }
        break;
      case 'delete': {
        const drop = new Set(list);
        if (!drop.size) throw new Error('Pilih halaman yang akan dihapus.');
        if (drop.size >= total) throw new Error('Dokumen harus menyisakan minimal satu halaman.');
        outcome = inPlace.arrange(doc, all.filter((i) => !drop.has(i)));
        break;
      }
      case 'reorder': {
        const order = payload.order || [];
        if (order.length !== total || new Set(order).size !== total || !order.every(exists)) throw new Error('Urutan halaman tidak lengkap.');
        outcome = inPlace.arrange(doc, order);
        break;
      }
      case 'arrange': {
        // Susunan bebas: nomor yang berulang menjadi salinan, yang tidak disebut dihapus.
        const sequence = payload.sequence || [];
        if (!sequence.length || !sequence.every(exists)) throw new Error('Susunan halaman tidak dikenali.');
        if (sequence.length > total + 5000) throw new Error('Terlalu banyak halaman yang digandakan sekaligus.');
        outcome = inPlace.arrange(doc, sequence);
        break;
      }
      case 'labels': {
        const from = core.clamp(Math.trunc(core.finiteOr(payload.from, 0)), 0, total - 1);
        const to = core.clamp(Math.trunc(core.finiteOr(payload.to, total - 1)), from, total - 1);
        const style = ['D', 'R', 'r', 'A', 'a', ''].includes(payload.style) ? payload.style : 'D';
        inPlace.relabel(doc, { from, to, style, prefix: String(payload.prefix ?? ''), first: Math.max(1, Math.trunc(core.finiteOr(payload.first, 1))) });
        break;
      }
      case 'insertBlank': {
        const at = core.clamp(core.finiteOr(payload.at, total), 0, total);
        const ref = session.pages[core.clamp(at - 1, 0, total - 1)];
        const count = core.clamp(Math.trunc(core.finiteOr(payload.count, 1)), 1, 100);
        const box = [0, 0, core.finiteOr(payload.width, ref.width), core.finiteOr(payload.height, ref.height)];
        for (let k = 0; k < count; k++) {
          const page = doc.addPage(box, 0, doc.newDictionary(), '');
          // Potongan halaman dan putaran diwarisi dari induknya bila tidak ditulis sendiri.
          page.put('CropBox', box);
          page.put('Rotate', 0);
          doc.insertPage(at, page);
        }
        break;
      }
      case 'insertFile': {
        const at = core.clamp(core.finiteOr(payload.at, total), 0, total);
        const src = core.openAuthenticatedPdf(mupdf, sourceOf(session, payload), payload.password);
        try {
          const wanted = core.parsePageRange(payload.pageRange, src.countPages());
          outcome = inPlace.insert(doc, src, at, { pages: wanted, bookmarkTitle: payload.bookmarkTitle || null, fileName: path.basename(payload.filePath) });
        } finally {
          core.destroyQuietly(src);
        }
        break;
      }
      case 'replaceFile': {
        if (!list.length) throw new Error('Pilih halaman yang akan diganti.');
        const src = core.openAuthenticatedPdf(mupdf, sourceOf(session, payload), payload.password);
        try {
          const start = Math.trunc(core.finiteOr(payload.sourceStart, 0));
          const available = src.countPages();
          if (start < 0 || start + list.length > available) {
            throw new Error(`"${path.basename(payload.filePath)}" hanya punya ${available} halaman, jadi tidak cukup untuk mengganti ${list.length} halaman mulai dari halaman ${start + 1}.`);
          }
          outcome = inPlace.replace(doc, src, list, start);
        } finally {
          core.destroyQuietly(src);
        }
        break;
      }
      default:
        throw new Error('Perintah halaman tidak dikenal.');
    }
    return { affectedPages: ALL_PAGES, structure: true, ...outcome };
  },
};

async function perform(session, type, payload, label) {
  if (session.busy) throw new Error(BUSY);
  session.busy = true;
  const { doc } = session;
  try {
    doc.beginOperation(label);
    let result;
    try {
      result = await OPERATIONS[type](session, payload);
      if (result.structure || result.outline) core.readOutline(doc);
      doc.endOperation();
    } catch (err) {
      doc.abandonOperation();
      invalidate(session, ALL_PAGES, true);
      throw err;
    }
    if (session.savedPosition > session.position) session.savedPosition = -1; // keadaan tersimpan ada di cabang redo yang terbuang
    session.ops.length = session.position;
    session.marks.length = session.position + 1;
    session.ops.push({
      type,
      payload,
      label,
      affectedPages: result.affectedPages,
      structure: Boolean(result.structure),
      outline: Boolean(result.outline),
      attachments: Boolean(result.attachments),
      removedPages: Boolean(result.gone?.length),
    });
    session.position++;
    session.marks[session.position] = doc.getJournal().position;
    invalidate(session, result.affectedPages, result.structure);
    scheduleRecovery(session);
    return result;
  } finally {
    session.busy = false;
  }
}

function invalidate(session, affectedPages, structure) {
  session.revision++;
  const hit = (pageIndex) => affectedPages === ALL_PAGES || affectedPages.includes(pageIndex);
  for (const [key, entry] of [...session.lists]) {
    if (!hit(parseInt(key, 10))) continue;
    core.destroyQuietly(entry.list);
    session.lists.delete(key);
  }
  for (const pageIndex of [...session.overlay.keys()]) if (hit(pageIndex)) session.overlay.delete(pageIndex);
  if (structure) {
    session.text.clear();
    session.pages = readPageSizes(session.doc);
  }
}

/** Jawaban baku setelah perubahan: halaman yang harus digambar ulang dan, bila perlu, struktur baru. */
function changed(session, result) {
  const out = { ok: true, affectedPages: result.affectedPages, ...state(session) };
  if (result.ids) out.ids = result.ids;
  if (result.structure || result.outline) out.outline = outlineFor(session);
  if (result.structure) Object.assign(out, { structure: true, pages: session.pages, pageCount: session.pages.length, ...readForm(session.doc) });
  if (result.attachments) out.attachments = readAttachments(session.doc);
  if (result.warnings?.length) out.warnings = result.warnings;
  return out;
}

const LABELS = { create: 'Tambah komentar', update: 'Ubah komentar', delete: 'Hapus komentar' };

/** { actions:[{action:'create',spec}|{action:'update',pageIndex,id,patch}|{action:'delete',pageIndex,id}], label? } */
const sessionAnnotate = withSession(async (session, { actions, label }) => {
  // Waktu dan id dicatat bersama perubahannya, supaya hasilnya sama saat diputar ulang.
  const now = new Date().toISOString();
  const list = (actions || []).map((a) => {
    if (a.action === 'create') return { ...a, spec: { createdAt: now, ...a.spec, ...(a.spec.filePath ? keepFile(session, a.spec.filePath) : {}), id: a.spec.id || crypto.randomUUID() } };
    return a.action === 'delete' ? a : { ...a, patch: { modifiedAt: now, ...a.patch } };
  });
  if (!list.length) throw new Error('Tidak ada perubahan komentar.');
  return changed(session, await perform(session, 'annotate', { actions: list }, label || LABELS[list[0].action] || 'Ubah komentar'));
}, 'Komentar gagal disimpan ke dokumen.');

/** Komentar yang terakhir disalin. Disimpan utuh, jadi bisa ditempel ke tab lain dan sesudah aslinya dihapus. */
let copied = null;

const sessionCopyComment = withSession(async (session, { pageIndex, id }) => {
  const { spec, box } = reviewEngine().copyComment(session.mupdf, session.doc, { pageIndex, id });
  copied = { spec, box, from: session.pages[pageIndex], source: { sessionId: session.id, pageIndex, id }, pasted: new Map([[`${session.id}|${pageIndex}`, 1]]) };
  return { ok: true };
}, 'Komentar gagal disalin.');

const sessionPasteComment = withSession(async (session, { pageIndex, author }) => {
  if (!copied) throw new Error('Belum ada komentar yang disalin.');
  const { spec, box, from, source, pasted } = copied;
  const to = session.pages[pageIndex];
  if (!to) throw new Error('Halaman tidak ada di dokumen ini.');
  // Ukuran di kertas tetap, kecuali halaman tujuannya terlalu kecil. Tempelan berikutnya bergeser supaya tidak bertumpuk.
  const fit = Math.min(1, to.width / (box.wNorm * from.width || 1), to.height / (box.hNorm * from.height || 1));
  const size = { wNorm: (box.wNorm * from.width * fit) / to.width, hNorm: (box.hNorm * from.height * fit) / to.height };
  const key = `${session.id}|${pageIndex}`;
  const step = 14 * (pasted.get(key) || 0);
  const at = {
    xNorm: core.clamp(box.xNorm + step / to.width, 0, Math.max(0, 1 - size.wNorm)),
    yNorm: core.clamp(box.yNorm + step / to.height, 0, Math.max(0, 1 - size.hNorm)),
  };
  const alive = session.id === source.sessionId && annotModel().listAnnotations(session.mupdf, session.doc, source.pageIndex).some((a) => a.id === source.id);
  const move = ([x, y]) => [at.xNorm + ((x - box.xNorm) * from.width * fit) / to.width, at.yNorm + ((y - box.yNorm) * from.height * fit) / to.height];
  const pairs = (flat) => Array.from({ length: flat.length / 2 }, (_, i) => move([flat[2 * i], flat[2 * i + 1]])).flat();
  const shape = {
    ...(spec.quads && { quads: spec.quads.map(pairs) }),
    ...(spec.inkList && { inkList: spec.inkList.map((stroke) => stroke.map(move)) }),
    ...(spec.vertices && { vertices: spec.vertices.map(move) }),
    ...(spec.line && { line: pairs(spec.line) }),
    ...(spec.calloutLine && { calloutLine: spec.calloutLine.map(move) }),
  };
  const placed = { pageIndex, ...at, ...size, ...(author !== undefined && { author }) };
  const made = alive ? { type: spec.type, ...placed, copyFrom: { pageIndex: source.pageIndex, id: source.id } } : { ...spec, ...shape, ...placed };
  const result = await sessionAnnotate({ sessionId: session.id, actions: [{ action: 'create', spec: made }], label: 'Tempel komentar' });
  if (result.ok) pasted.set(key, (pasted.get(key) || 0) + 1);
  return result;
}, 'Komentar gagal ditempel.');

const sessionSetField = withSession(
  async (session, payload) =>
    changed(session, await perform(session, 'setField', { pageIndex: payload.pageIndex, widgetIndex: payload.widgetIndex, value: payload.value }, 'Isi formulir')),
  'Kolom formulir gagal diisi.'
);

const sessionResetForm = withSession(
  async (session, { fieldNames = null, exclude = false }) => changed(session, await perform(session, 'resetForm', { fieldNames, exclude }, 'Kosongkan formulir')),
  'Formulir gagal dikosongkan.'
);

const PAGE_LABELS = {
  rotate: 'Putar halaman',
  delete: 'Hapus halaman',
  reorder: 'Pindah halaman',
  arrange: 'Susun halaman',
  insertBlank: 'Sisipkan halaman kosong',
  insertFile: 'Sisipkan halaman dari file',
  replaceFile: 'Ganti halaman',
  labels: 'Ubah nomor halaman',
};

const sessionPages = withSession(async (session, { sessionId, label, ...request }) => {
  const payload = request.filePath ? { ...request, ...keepFile(session, request.filePath, request.password) } : request;
  return changed(session, await perform(session, 'pages', payload, label || PAGE_LABELS[payload.op] || 'Ubah halaman'));
}, 'Halaman gagal diubah.');

/** Simpan sebagian halaman sebagai file baru: satu file di `outputPath`, atau satu file per halaman di `outputDir`. */
const sessionExtract = withSession(async (session, { pages = [], separate = false, outputPath = null, outputDir = null }, onProgress) => {
  const total = session.pages.length;
  const list = pages.filter((i) => Number.isInteger(i) && i >= 0 && i < total);
  if (!list.length) throw new Error('Pilih halaman yang akan diekstrak.');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-ekstrak-'));
  try {
    const copy = path.join(workDir, path.basename(session.filePath)); // nama file hasil mengikuti nama dokumennya
    fs.writeFileSync(copy, currentBytes(session));
    const source = { filePath: copy, password: session.password };
    if (separate) {
      const res = await pagesEngine().splitPdf(
        { ...source, mode: 'extract', rangeText: list.map((i) => i + 1).join(','), separateFiles: true, outputDir: outputDir || path.dirname(session.filePath) },
        onProgress
      );
      if (!res.ok) return res;
      const size = res.files.reduce((sum, file) => sum + file.size, 0);
      return { ok: true, outputPath: res.outputDir, outputFileName: path.basename(res.outputDir), outputSize: size, fileCount: res.fileCount, files: res.files, ...(res.warnings ? { warnings: res.warnings } : {}) };
    }
    const target = outputPath || core.siblingPath(session.filePath, '_ekstrak', '.pdf');
    const res = await pagesEngine().organizePages({ ...source, operations: list.map((sourceIndex) => ({ sourceIndex })), outputPath: target }, onProgress);
    return res.ok ? { ...res, fileCount: 1 } : res;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}, 'Halaman gagal diekstrak.');

/** { add:[{pageIndex,xNorm,yNorm,wNorm,hNorm, uri | targetPage,targetY}], remove:[{pageIndex,index}] } */
const sessionLinks = withSession(async (session, { add = [], remove = [], label }) => {
  if (!add.length && !remove.length) throw new Error('Tidak ada perubahan tautan.');
  const fallback = add.length && remove.length ? 'Ubah tautan' : add.length ? 'Tambah tautan' : 'Hapus tautan';
  return changed(session, await perform(session, 'links', { add, remove }, label || fallback));
}, 'Tautan gagal disimpan ke dokumen.');

const sessionOutline = withSession(async (session, { tree }) => changed(session, await perform(session, 'outline', { tree }, 'Ubah daftar isi')), 'Daftar isi gagal disimpan ke dokumen.');

// ---------------------------------------------------------------------------
// Bantuan yang membaca isi dokumen. Hasilnya dikembalikan ke tampilan, lalu diterapkan lewat
// perubahan biasa (daftar isi, tautan, komentar) supaya bisa diurungkan seperti yang lain.
// ---------------------------------------------------------------------------
const sessionSuggestOutline = withSession(async ({ mupdf, doc }, { maxDepth = 3 }) => ({ ok: true, tree: reviewEngine().suggestOutline(mupdf, doc, { maxDepth }) }), 'Judul bab gagal dicari.');

const sessionFindLinks = withSession(async ({ mupdf, doc }) => ({ ok: true, links: reviewEngine().findTextLinks(mupdf, doc) }), 'Alamat web gagal dicari.');

const SUMMARIES = new Set(['pdf', 'html', 'csv', 'txt']);
/** Ringkasan untuk dibaca (pdf, html, csv, txt) atau data untuk dibuka di aplikasi lain (xfdf, fdf), sesuai akhiran `outputPath`. */
const sessionExportComments = withSession(async (session, { outputPath }) => {
  const { mupdf, doc } = session;
  const format = path.extname(outputPath).slice(1).toLowerCase();
  const fileName = path.basename(session.filePath);
  const { buildCommentSummary, buildCommentData } = reviewEngine();
  const bytes = SUMMARIES.has(format) ? await buildCommentSummary(mupdf, doc, { format, fileName }) : buildCommentData(mupdf, doc, { format: format === 'fdf' ? 'fdf' : 'xfdf', fileName });
  core.writeFileAtomically(outputPath, bytes);
  return { ok: true, outputPath, outputFileName: path.basename(outputPath), outputSize: bytes.length };
}, 'Komentar gagal diekspor.');

const sessionImportComments = withSession(async (session, { filePath }) => {
  const { specs, skipped, duplicates, warnings } = reviewEngine().parseCommentData(fs.readFileSync(filePath), { pdfDoc: session.doc, mupdf: session.mupdf });
  if (!specs.length) throw new Error(skipped ? `Tidak ada komentar yang bisa diimpor. ${warnings.join(' ')}` : 'File ini tidak berisi komentar.');
  const now = new Date().toISOString();
  const result = await perform(session, 'annotate', { actions: specs.map((spec) => ({ action: 'create', spec: { createdAt: now, ...spec, id: spec.id || crypto.randomUUID() } })) }, 'Impor komentar');
  return { ...changed(session, result), imported: specs.filter((s) => !s.replyTo).length, replies: specs.filter((s) => s.replyTo).length, duplicates, notes: warnings };
}, 'Komentar gagal diimpor.');

/** { add:[lokasi file], remove:[nama lampiran] } */
const sessionEditAttachments = withSession(async (session, { add = [], remove = [] }) => {
  if (!add.length && !remove.length) throw new Error('Tidak ada perubahan lampiran.');
  const files = add.map((filePath) => keepFile(session, filePath));
  return changed(session, await perform(session, 'attachments', { add: files, remove }, add.length ? 'Tambah lampiran' : 'Hapus lampiran'));
}, 'Lampiran gagal disimpan ke dokumen.');

/** True bila dokumennya masih sama dengan file yang dibuka. File rusak yang sudah diperbaiki di memori tidak termasuk. */
const isIntact = (session) => session.position === session.savedPosition && !session.repaired;

/** Serialisasi mematikan jurnal MuPDF: hanya posisi sekarang yang masih punya tanda, langkah lain dicapai lewat rebuildTo(). */
function serialized(session, write) {
  try {
    return write(session.doc);
  } finally {
    session.marks = [];
    session.marks[session.position] = session.doc.getJournal().position;
    restoreLayers(session);
  }
}

/** Isi file persis seperti saat dibuka: dari disk, atau dari memori bila filenya sudah diubah, dipindah, atau dihapus. */
function originalBytes(session) {
  if (!diskChanged(session)) {
    try {
      return fs.readFileSync(session.filePath);
    } catch {
      // sedang dikunci aplikasi lain: ambil dari memori
    }
  }
  if (session.repaired) throw new Error('File aslinya sudah diubah atau dipindahkan aplikasi lain.');
  // MuPDF menyimpan isi file apa adanya dan menulis revisi baru di belakangnya.
  return serialized(session, (doc) => {
    const buffer = doc.saveToBuffer('incremental');
    try {
      return Buffer.from(buffer.asUint8Array().subarray(0, session.stat.size));
    } finally {
      core.destroyQuietly(buffer);
    }
  });
}

/** Isi dokumen saat ini sebagai file lengkap. */
function currentBytes(session) {
  if (session.busy) throw new Error(BUSY);
  return isIntact(session) ? originalBytes(session) : serialized(session, (doc) => core.serializePdf(doc)).bytes;
}

/**
 * Tulis dokumen yang terbuka ke file sementara bernama sama. Dipakai alat yang masih mengerjakan versi ini saat file aslinya
 * sudah diubah atau dihapus. Filenya dibuang bersama sesinya.
 */
const sessionKeepVersion = withSession(async (session) => {
  session.versionDir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-versi-'));
  const filePath = path.join(session.versionDir, path.basename(session.filePath));
  fs.writeFileSync(filePath, currentBytes(session));
  return { ok: true, filePath };
}, 'Versi sebelumnya gagal dipertahankan.');

/** Geser jurnal ke posisi tepat; false bila langkahnya sudah hilang (mis. terpotong operasi internal MuPDF). */
function moveJournal(doc, target) {
  if (!Number.isInteger(target)) return false;
  const now = () => doc.getJournal().position;
  const go = (to) => {
    while (now() > to && doc.canUndo()) doc.undo();
    while (now() < to && doc.canRedo()) doc.redo();
    return now() === to;
  };
  const start = now();
  if (go(target)) return true;
  go(start);
  return false;
}

/**
 * Buka lagi file asalnya lalu putar ulang `count` perubahan pertama; langkah redo tetap tersedia. Dokumen yang sedang tampil
 * baru diganti sesudah semuanya berhasil, supaya pemutaran yang gagal tidak menghapus pekerjaan yang belum disimpan.
 */
async function rebuildTo(session, count) {
  const { id, filePath, password, recoveryName, tempDir } = session;
  const next = { id, filePath, password, recoveryName, tempDir, revision: 0, replaying: true };
  try {
    Object.assign(next, await loadDocument(originalBytes(session), password));
    for (const op of session.ops.slice(0, count)) await perform(next, op.type, op.payload, op.label);
  } catch (err) {
    closeCaches(next);
    core.destroyQuietly(next.doc);
    throw new Error(`Langkah ini tidak bisa dikembalikan; dokumennya tetap seperti sekarang. ${err.message}`);
  }
  const { mupdf, doc, pages, ops, position, marks, repaired, outline, lists, text, overlay } = next;
  adopt(session, { mupdf, doc, pages, ops: [...ops, ...session.ops.slice(count)], position, marks, repaired, outline, lists, text, overlay });
}

function step(direction) {
  return withSession(async (session) => {
    const undo = direction === 'undo';
    if (session.busy || (undo ? !state(session).canUndo : !state(session).canRedo)) return { ok: true, nothing: true, ...state(session) };
    const op = session.ops[undo ? session.position - 1 : session.position];
    const next = session.position + (undo ? -1 : 1);
    if (moveJournal(session.doc, session.marks[next])) {
      session.position = next;
      invalidate(session, op.affectedPages, op.structure);
    } else {
      await rebuildTo(session, next);
    }
    scheduleRecovery(session);
    return { ...changed(session, { ...op, warnings: null }), label: op.label };
  }, direction === 'undo' ? 'Perubahan gagal dibatalkan.' : 'Perubahan gagal diulangi.');
}

/** Tampil/sembunyi layer hanya memengaruhi tampilan, tidak mengubah file. */
const sessionLayer = withSession(async (session, { index, visible }) => {
  session.doc.setLayerVisible(index, Boolean(visible));
  session.layers = readLayers(session.doc);
  closeCaches(session);
  session.revision++;
  return { ok: true, affectedPages: ALL_PAGES, layers: session.layers, ...state(session) };
}, 'Layer gagal diubah.');

/** Lampiran dokumen disebut dengan `name`; lampiran di halaman (ikon penjepit) dengan `pageIndex` dan `id`. */
const sessionAttachment = withSession(async (session, { name, pageIndex, id, outputPath }) => {
  let bytes = null;
  if (id) {
    bytes = annotModel().readAttachment(session.mupdf, session.doc, { pageIndex, id })?.bytes;
  } else {
    const ref = (session.doc.getEmbeddedFiles() || {})[name];
    if (ref) bytes = core.readFileSpec(ref).read();
  }
  if (!bytes) throw new Error('Lampiran tidak ditemukan di dokumen ini.');
  core.writeFileAtomically(outputPath, bytes);
  return { ok: true, outputPath, outputFileName: path.basename(outputPath), outputSize: bytes.length };
}, 'Lampiran gagal disimpan.');

// ---------------------------------------------------------------------------
// Simpan
// ---------------------------------------------------------------------------
/**
 * Isi file yang akan ditulis. Dokumen bertanda tangan digital biasanya disimpan sebagai tambahan di belakang file lama, dan
 * halaman yang dihapus akan tertinggal di revisi sebelumnya; untuk itu tanda tangannya dijadikan gambar dan file ditulis ulang.
 */
function bytesToSave(session) {
  if (isIntact(session)) return { bytes: originalBytes(session), warnings: [] }; // salinan persis, termasuk tanda tangan digital
  const { mupdf, doc, password } = session;
  const rewrite = session.ops.slice(0, session.position).some((op) => op.removedPages) && core.hasDigitalSignatures(doc);
  const result = serialized(session, () => core.serializePdf(doc, { allowIncremental: !rewrite }));
  if (!rewrite) return result;
  const copy = core.openPdfBytes(mupdf, result.bytes, password); // dokumen yang terbuka tidak disentuh: menulis filenya masih bisa gagal
  try {
    pagesEngine().inPlace.flattenSignatures(copy);
    return { bytes: core.serializePdf(copy).bytes, warnings: ['Tanda tangan digital tidak berlaku lagi karena ada halaman yang dihapus; hanya gambarnya yang tersisa.'] };
  } finally {
    core.destroyQuietly(copy);
  }
}

const sessionSave = withSession(async (session, { outputPath = null, overwriteExternalChanges = false }) => {
  const target = outputPath ? path.resolve(outputPath) : session.filePath;
  const same = target.toLowerCase() === session.filePath.toLowerCase();
  const stale = diskChanged(session);
  if (same && stale && !overwriteExternalChanges && fs.existsSync(target)) {
    return { ok: false, code: 'FILE_CHANGED', error: 'File ini sudah diubah aplikasi lain sejak dibuka. Simpan dengan nama lain supaya perubahan itu tidak tertimpa.' };
  }
  if (session.busy) throw new Error(BUSY);
  let warnings = [];
  if (!same || stale || !isIntact(session)) {
    session.busy = true;
    try {
      const result = bytesToSave(session);
      const next = await loadDocument(result.bytes, session.password); // dibuka dulu: hasil yang tidak terbaca tidak boleh menimpa file yang baik
      try {
        if (next.pages.length !== session.pages.length) throw new Error('Hasil simpannya tidak utuh, jadi file di disk tidak disentuh.');
        core.writeFileAtomically(target, result.bytes);
      } catch (err) {
        core.destroyQuietly(next.doc);
        throw err;
      }
      warnings = result.warnings;
      session.filePath = target;
      adopt(session, next, { size: result.bytes.length, mtimeMs: stampOf(target)?.mtimeMs ?? 0 });
      removeRecovery(session);
    } finally {
      session.busy = false;
    }
  }
  return { ...describe(session), outputPath: target, outputFileName: path.basename(target), outputSize: session.stat.size, ...(warnings.length ? { warnings } : {}) };
}, 'Dokumen gagal disimpan.');

// ---------------------------------------------------------------------------
// Pemulihan setelah aplikasi tertutup paksa
// ---------------------------------------------------------------------------
const RECOVERY_KEEP_MS = 30 * 24 * 3600 * 1000;
const recoveryDir = () => process.env.PDFPRO_RECOVERY_DIR || null;
/** Satu catatan per sesi: alat atau tab lain yang membuka file yang sama tidak menimpa atau menghapus catatan ini. */
const recoveryName = (session) => (session.recoveryName ||= `${Date.now().toString(36)}-${session.id}.json`);
const recoveryFile = (session) => path.join(recoveryDir(), recoveryName(session));

/** Folder salinan file yang dipakai perubahan di sesi ini (keepFile); bernama sama dengan catatan pemulihannya. */
function filesDir(session) {
  if (recoveryDir()) return path.join(recoveryDir(), path.basename(recoveryName(session), '.json'));
  return (session.tempDir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-sesi-')));
}

function removeQuietly(...paths) {
  for (const target of paths) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      // sisa catatan dihapus lagi saat daftar pemulihan dibaca
    }
  }
}

function discardRecovery(name) {
  const record = path.join(recoveryDir(), path.basename(name));
  if (record.endsWith('.json')) removeQuietly(record, record.slice(0, -'.json'.length));
}

function scheduleRecovery(session) {
  if (!recoveryDir() || session.replaying) return;
  clearTimeout(session.recoveryTimer);
  session.recoveryTimer = setTimeout(() => {
    try {
      if (session.position === session.savedPosition) {
        removeQuietly(recoveryFile(session)); // salinan filenya masih dipakai langkah ulang
        return;
      }
      const record = {
        version: 1,
        filePath: session.filePath,
        size: session.stat.size,
        mtimeMs: session.stat.mtimeMs,
        savedAt: new Date().toISOString(),
        needsPassword: Boolean(session.password),
        ops: session.ops.slice(0, session.position).map(({ type, payload, label }) => ({ type, payload, label })),
      };
      core.writeFileAtomically(recoveryFile(session), Buffer.from(JSON.stringify(record)));
    } catch {
      // gagal menulis catatan pemulihan tidak boleh mengganggu pekerjaan pengguna
    }
  }, 1200);
  session.recoveryTimer.unref?.();
}

function removeRecovery(session) {
  clearTimeout(session.recoveryTimer);
  if (recoveryDir() && session.recoveryName) discardRecovery(session.recoveryName);
  if (session.tempDir) removeQuietly(session.tempDir);
  session.tempDir = null;
  session.copies = null;
}

async function replayRecovery(session, recoverId) {
  const name = path.basename(String(recoverId));
  let record;
  try {
    record = JSON.parse(fs.readFileSync(path.join(recoveryDir() || '', name), 'utf8'));
  } catch {
    return ['Catatan pemulihannya tidak bisa dibaca. Dokumen dibuka seperti yang terakhir tersimpan.'];
  }
  session.recoveryName = name;
  const sameFile = record.size === session.stat.size && Math.abs(record.mtimeMs - session.stat.mtimeMs) <= 1;
  const warnings = sameFile ? [] : ['File sudah berubah sejak terakhir dibuka, jadi posisi perubahan yang dipulihkan perlu diperiksa.'];
  let restored = 0;
  session.replaying = true;
  try {
    for (const op of record.ops) {
      await perform(session, op.type, op.payload, op.label);
      restored++;
    }
  } catch (err) {
    warnings.push(`Hanya ${restored} dari ${record.ops.length} perubahan yang bisa dipulihkan: ${err.message}`);
    // Catatan lamanya tidak ditimpa, supaya sisanya masih bisa dicoba lagi sesudah penyebabnya dibereskan.
    const files = filesDir(session);
    session.recoveryName = null;
    if (fs.existsSync(files)) fs.cpSync(files, filesDir(session), { recursive: true });
  } finally {
    session.replaying = false;
  }
  scheduleRecovery(session);
  return warnings;
}

async function sessionRecoveryList() {
  const dir = recoveryDir();
  if (!dir || !fs.existsSync(dir)) return { ok: true, items: [] };
  const items = [];
  const names = new Set(fs.readdirSync(dir));
  const inUse = new Set([...sessions.values()].map((session) => session.recoveryName));
  for (const name of names) {
    // Salinan file tanpa catatan: aplikasi berhenti sebelum catatannya ditulis, atau perubahannya sudah diurungkan.
    if (!name.endsWith('.json') && !names.has(`${name}.json`) && !inUse.has(`${name}.json`)) discardRecovery(`${name}.json`);
    if (!name.endsWith('.json')) continue;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      // Catatan ini memuat isi komentar, gambar, dan file yang disisipkan, jadi tidak disimpan selamanya.
      if (Date.now() - Date.parse(r.savedAt) > RECOVERY_KEEP_MS) {
        discardRecovery(name);
        continue;
      }
      if (!fs.existsSync(r.filePath)) continue;
      items.push({ id: name, filePath: r.filePath, fileName: path.basename(r.filePath), savedAt: r.savedAt, changes: r.ops.length, needsPassword: r.needsPassword });
    } catch {
      // catatan rusak diabaikan
    }
  }
  return { ok: true, items: items.sort((a, b) => b.savedAt.localeCompare(a.savedAt)) };
}

async function sessionRecoveryDiscard({ id } = {}) {
  if (recoveryDir() && id) discardRecovery(String(id));
  return { ok: true };
}

/** Dipakai mesin cetak (proses yang sama) untuk mencetak perubahan yang belum disimpan. */
function getSessionDocument(sessionId) {
  return sessions.get(sessionId) || null;
}

module.exports = {
  probePdf,
  sessionOpen,
  sessionClose,
  sessionInfo,
  sessionRender,
  sessionThumbnails,
  sessionCopyRegion,
  sessionTextLayer,
  sessionPageObjects,
  sessionComments,
  sessionSearch,
  sessionAnnotate,
  sessionCopyComment,
  sessionPasteComment,
  sessionSetField,
  sessionResetForm,
  sessionPages,
  sessionExtract,
  sessionOutline,
  sessionLinks,
  sessionEditAttachments,
  sessionSuggestOutline,
  sessionFindLinks,
  sessionExportComments,
  sessionImportComments,
  sessionUndo: step('undo'),
  sessionRedo: step('redo'),
  sessionLayer,
  sessionAttachment,
  sessionSave,
  sessionKeepVersion,
  sessionRecoveryList,
  sessionRecoveryDiscard,
  getSessionDocument,
};
