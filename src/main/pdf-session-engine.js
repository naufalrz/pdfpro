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
//
// Dokumen di bawah batas DISK_LIMIT disalin utuh ke memori, jadi aman apa pun yang terjadi pada filenya. Yang lebih besar dibaca dari
// disk seperlunya (lihat disk-source.js) dan bergantung pada filenya selama terbuka: checkSource() memastikan file itu masih
// yang dibuka sebelum setiap panggilan, dan troubleAfter() membuang hasil yang dibaca dari file yang ternyata berubah atau terputus.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./pdf-core');
const { readMark, writeMark, programWarning } = require('./zone-mark');
const { readTextLayer, readOverlayLayer, linesOf, markHeadings, rectsForRange, buildSearchPattern, findOnPage, foldAccents } = require('./pdf-text-layer');
const { KINDS, createPageText, reverseArrangement } = require('./page-text');
const { createDiskCheck, QUICK_MS, PATIENT_MS } = require('./disk-check');
const { differs } = require('./disk-source');

const MAX_DISPLAY_LISTS = 10;
const MAX_PIXELS = 24e6;
const MAX_MATCHES = 5000;
// Dari disk, 250 MB terbuka dalam 20 ms dan memakai puluhan MB memori; disalin dulu perlu setengah detik dan dua kali ukurannya.
const DISK_LIMIT = 200 * 1024 * 1024;
const diskLimit = () => Number(process.env.PDFPRO_DISK_LIMIT ?? DISK_LIMIT);
const TRUST_MS = 500; // selama ini jawaban "filenya masih yang dibuka" tidak ditanyakan lagi
const sessions = new Map();
/** id → sesi yang sedang dibuka lagi oleh takeOver(); panggilan untuknya menunggu. */
const returning = new Map();
/** Id sesi yang tidak jadi dibuka lagi karena filenya keburu diganti program lain. */
const outdated = new Set();
/** id → sesi yang belum bisa dibuka lagi oleh takeOver() karena filenya sedang tidak terjangkau; setiap panggilan mencobanya lagi. */
const parked = new Map();
async function sessionOf(id) {
  if (parked.has(id) && !returning.has(id)) returning.set(id, bringBack(parked.get(id)));
  return sessions.get(id) || (await returning.get(id)) || null;
}
const disk = createDiskCheck();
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

/** Lepas gambar halaman siap pakai milik semua tab; false bila tidak ada yang bisa dilepas. */
function releaseLists() {
  let any = false;
  for (const { lists } of sessions.values()) {
    for (const { list } of lists.values()) core.destroyQuietly(list);
    any ||= lists.size > 0;
    lists.clear();
  }
  return any;
}

/**
 * Semua tab berbagi satu ruang memori MuPDF, dan gambar halaman siap pakai bisa memakai puluhan MB per tab. Bila memorinya habis,
 * semua gambar itu dilepas lalu `work` dicoba sekali lagi. Tanpa yang bisa dilepas, mengulang tidak ada gunanya.
 */
async function withRoom(work) {
  try {
    return await work();
  } catch (err) {
    if (!core.isOutOfMemory(err) || !releaseLists()) throw err;
    return work();
  }
}

function withSession(fn, fallbackMessage) {
  return async (payload = {}, onProgress) => {
    const session = await sessionOf(payload.sessionId);
    if (!session) return absent(payload.sessionId);
    try {
      const refused = onDisk(session) && (await checkSource(session));
      return refused || troubleAfter(session, await fn(session, payload, onProgress));
    } catch (err) {
      if (core.isOutOfMemory(err)) releaseLists(); // supaya percobaan berikutnya lebih mungkin berhasil
      return troubleAfter(session, core.failure(err, fallbackMessage));
    }
  };
}

/** Jawaban untuk sesi yang tidak terbuka di proses ini. */
function absent(id) {
  const waiting = parked.get(id);
  return waiting ? unreachable(waiting, waiting.away) : { ...LOST, ...(outdated.has(id) && { reason: 'changed' }) };
}

// ---------------------------------------------------------------------------
// Dokumen besar yang dibaca dari disk
// ---------------------------------------------------------------------------
/** Sumbernya di disk, atau null bila seluruh isinya ada di memori. */
const onDisk = (session) => core.sourceOf(session.doc);

/** Catat bagian yang dilewati karena rusak. Selama filenya tidak terjangkau semua bagian gagal, dan sebabnya sudah tercatat. */
const reportPart = (session, part, err) => onDisk(session)?.trouble || core.reportError(`pdf-session-engine, ${part}`, err);

/** Cara membuka isi sebuah file, dari memori atau dari disk menurut ukurannya. Boleh dipanggil lebih dari sekali. */
function openerFor(filePath, size = stampOf(filePath)?.size ?? 0) {
  if (size >= diskLimit()) return (mupdf, password) => core.openPdfSource(mupdf, core.diskSource(filePath), password);
  return openerOf(core.readPdfFile(filePath));
}
const openerOf = (bytes) => Object.assign((mupdf, password) => core.openPdfBytes(mupdf, bytes, password), { size: bytes.length });

/**
 * Filenya masih yang dibuka? Ditanyakan lewat disk-check, supaya drive yang mati tidak menahan tab lain. Panggilan yang datang
 * bersamaan menunggu jawaban yang sama, jadi urutannya tetap.
 * @returns jawaban untuk tampilan bila dokumennya sedang tidak bisa dipakai, atau null
 */
function checkSource(session) {
  if (!session.checking && !onDisk(session).trouble && Date.now() - session.checkedAt < TRUST_MS) return null;
  return (session.checking ||= askSource(session).finally(() => (session.checking = null)));
}

/** Seperti checkSource(), tanpa mempercayai jawaban yang baru saja didapat. */
function checkSourceNow(session) {
  session.checkedAt = 0;
  return checkSource(session);
}

async function askSource(session) {
  const source = onDisk(session);
  // Drive yang tertidur perlu beberapa detik. Yang sudah pernah tidak menjawab tidak ditunggu selama itu lagi.
  const now = await disk.check(source.filePath, session.silent ? QUICK_MS : PATIENT_MS);
  session.silent = Boolean(now.away);
  if (!sessions.has(session.id)) return { ...LOST };
  if (onDisk(session) !== source) return null; // disimpan atau dibuka ulang selagi ditanyakan
  if (!now.ok) return unreachable(session, now.away);
  if (differs(now, source.stat)) return replaced(session);
  if (source.trouble && !session.busy) {
    // Sempat terputus. Yang gagal dibaca waktu itu sudah dianggap kosong oleh MuPDF, jadi dokumennya dibuka lagi dari awal.
    try {
      await reopen(session, session.position, { keepText: false });
    } catch (err) {
      return core.failure(err, 'Dokumen ini gagal dibuka ulang.');
    }
  }
  session.checkedAt = Date.now();
  return null;
}

/** Hasil sebuah panggilan hanya berlaku bila semua yang dibacanya memang ada dan berasal dari file yang dibuka. */
function troubleAfter(session, result) {
  const source = sessions.has(session.id) && onDisk(session);
  if (!source || (source.fd === null && !source.trouble)) return result; // tidak ada yang dibaca sejak terakhir dicocokkan
  const trouble = source.check();
  if (!trouble) return result;
  return trouble === 'changed' ? replaced(session) : unreachable(session, true);
}

function unreachable(session, away) {
  const name = `"${path.basename(session.filePath)}"`;
  const kept = state(session).dirty ? ' Perubahan Anda tetap ada di tab ini.' : '';
  const reason = session.stat.size >= diskLimit() ? 'Dokumen sebesar ini dibaca langsung dari filenya, jadi kembalikan' : 'Kembalikan';
  const error = away
    ? `${name} sedang tidak bisa dibaca. Mungkin drive atau jaringannya terputus, atau file itu dikunci program lain. Periksa keduanya, lalu coba lagi.${kept}`
    : `${name} tidak ada lagi di tempatnya. ${reason} file itu ke tempat dan nama semula, lalu coba lagi.${kept}`;
  return { ok: false, code: 'SOURCE_AWAY', error };
}

/**
 * Program lain mengganti isi filenya, jadi sisa dokumen yang dibuka tidak ada lagi di mana pun. Sesinya ditutup seperti saat
 * mesinnya berhenti: tampilan membuka file yang baru dan menerapkan perubahan yang belum disimpan dari catatan pemulihan.
 */
function replaced(session) {
  if (session.busy) return { ok: false, code: 'SOURCE_AWAY', error: BUSY }; // yang sedang mengerjakannya akan menemukan hal yang sama
  const name = `"${path.basename(session.filePath)}"`;
  const { dirty } = state(session);
  if (dirty && !writeRecovery(session) && recoveryDir()) {
    // Tanpa catatan itu, menutup sesinya berarti membuang pekerjaan pengguna.
    return { ok: false, code: 'SOURCE_AWAY', error: `${name} diubah program lain selagi terbuka, jadi perlu dibuka ulang, tetapi perubahan Anda belum bisa dicatat, mungkin karena drive C penuh. Kosongkan sebagian ruangnya, lalu coba lagi. Perubahan Anda tetap ada di tab ini.` };
  }
  sessionClose({ sessionId: session.id, keepRecovery: dirty });
  return { ...LOST, reason: 'changed', error: `${name} diubah program lain selagi terbuka, jadi perlu dibuka ulang.` };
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

/** Dilihat dari kamusnya: readLayers() membuat MuPDF mengunci daftar layernya, dan layer yang disisipkan sesudah itu selalu tampil. */
const hasLayers = (doc) => !core.getCatalog(doc).get('OCProperties').isNull();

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
/** Dokumen siap pakai dari isi sebuah file (lihat openerFor), dengan riwayat perubahan yang masih kosong. */
async function loadDocument(open, password) {
  const mupdf = await core.getMuPDF();
  const doc = open(mupdf, password);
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
      const copy = open(mupdf, password);
      try {
        outline = outlineOf(copy);
        core.confirmRead(copy);
      } finally {
        core.destroyQuietly(copy);
      }
    }
    doc.enableJournal();
    const loaded = {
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
      text: createPageText(),
    };
    core.confirmRead(doc);
    return loaded;
  } catch (err) {
    core.destroyQuietly(doc);
    throw err;
  }
}

/** Ganti dokumen sesi dengan hasil loadDocument(). `keepText`: isi halamannya sama, hanya dokumennya yang dibuka ulang. */
function adopt(session, next, { stat = session.stat, keepText = false } = {}) {
  const { text } = session;
  // Layer yang baru disisipkan bisa tampil sampai dokumennya dibuka ulang, lalu tersembunyi menurut pilihan di filenya.
  const same = keepText && ![session, next].some(({ doc }) => hasLayers(doc));
  closeCaches(session);
  core.destroyQuietly(session.doc);
  Object.assign(session, next, { stat, revision: session.revision + 1, ...(same ? { text } : {}) });
  if (same) text.forget('overlay');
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
  session.text = createPageText();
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
  return !now || differs(now, stat);
}

async function sessionOpen({ filePath, password = '', recoverId = null } = {}) {
  const session = { id: `s${process.pid}-${nextSession++}`, filePath: filePath ? path.resolve(filePath) : '', password: String(password || ''), searchToken: 0, revision: 0 };
  try {
    const stamp = stampOf(session.filePath); // diambil sebelum dibaca: file yang berubah selagi dibaca akan dikenali sebagai berubah
    const open = openerFor(session.filePath, stamp?.size);
    session.zoneMark = readMark(session.filePath); // dibaca sekarang: menyimpan di atas file ini menghapus tandanya
    const loaded = await withRoom(() => loadDocument(open, session.password));
    adopt(session, loaded, { stat: { ...(onDisk(loaded)?.stat || { size: open.size, mtimeMs: stamp?.mtimeMs ?? 0 }) } });
    const lost = core.lostPages(session.doc);
    let warnings = session.repaired
      ? [`Struktur file ini rusak dan sudah diperbaiki di memori.${lost ? ` ${lost} halaman tercatat di dokumen ini tetapi tidak ada di dalam filenya.` : ''} Simpan ulang untuk memperbaiki filenya.`]
      : [];
    if (recoverId) warnings = warnings.concat(await replayRecovery(session, recoverId));
    const info = describe(session);
    core.confirmRead(session.doc);
    sessions.set(session.id, session);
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
    probe.doc = await withRoom(() => core.openAuthenticatedPdf(probe.mupdf, filePath, password, { fromDisk: true }));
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
    core.confirmRead(doc);
    return result;
  } catch (err) {
    return core.failure(err, 'File PDF ini tidak bisa dibaca.');
  } finally {
    closeCaches(probe);
    core.destroyQuietly(probe.doc);
  }
}

async function sessionClose({ sessionId, keepRecovery = false } = {}) {
  const session = (await sessionOf(sessionId)) || parked.get(sessionId);
  if (!session) return { ok: true };
  sessions.delete(sessionId);
  parked.delete(sessionId);
  closeCaches(session);
  core.destroyQuietly(session.doc);
  if (!keepRecovery) removeRecovery(session);
  if (session.versionDir) removeQuietly(session.versionDir);
  return { ok: true };
}

const sessionInfo = withSession(async (session, { checkDisk = false }) => {
  if (!checkDisk) return describe(session);
  if (onDisk(session)) return (await checkSourceNow(session)) || { ...describe(session), changedOnDisk: false };
  const { stat } = session;
  const now = await disk.check(session.filePath, QUICK_MS);
  if (!sessions.has(session.id)) return { ...LOST }; // tabnya ditutup selagi diperiksa
  if (!now.ok) return { ...describe(session), missingOnDisk: !now.away };
  return { ...describe(session), changedOnDisk: session.stat === stat && differs(now, stat) }; // disimpan selagi diperiksa: yang berubah oleh kita sendiri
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
  const request = { pageIndex, scale: s, rotation, clip: s === scale || !clip ? clip : null, layers: annotations === false ? 'content' : fields === false ? 'nofields' : 'all' };
  const out = await withRoom(() => renderRgba(session, request));
  return { ok: true, pageIndex, scale: s, rotation, revision: session.revision, ...out };
}, 'Halaman gagal ditampilkan.');

const sessionThumbnails = withSession(async (session, { pageIndexes = [], maxEdge = 160 }, onProgress) => {
  const items = [];
  let full = null;
  for (const pageIndex of pageIndexes.slice(0, 40)) {
    const page = session.pages[pageIndex];
    if (!page) continue;
    onProgress?.({ working: pageIndex });
    try {
      const { width, height, data } = await withRoom(() => renderRgba(session, { pageIndex, scale: maxEdge / Math.max(page.width, page.height) }));
      items.push({ pageIndex, width, height, data });
    } catch (err) {
      reportPart(session, 'gambar mini', err);
      if (core.isOutOfMemory(err)) full = err;
      items.push({ pageIndex, error: true });
    }
    await new Promise(setImmediate);
    // Ditutup selagi digambar: halaman sisanya tidak rusak. Tanpa SESSION_LOST, supaya peminta yang sudah pergi tidak membukanya lagi.
    if (!sessions.has(session.id)) return { ok: false, cancelled: true, error: 'Dokumen sudah ditutup.' };
  }
  // Satu halaman yang tidak muat di memori tidak boleh menahan gambar halaman lain. Bila tidak satu pun jadi, memorinya memang
  // penuh dan halaman-halamannya tidak rusak; gambarnya diminta lagi nanti.
  if (full && items.every((item) => item.error)) throw full;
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
/**
 * Membaca teks halaman yang belum tersimpan di session.text; jenisnya lihat KINDS di page-text.js. Dokumennya diambil dari sesi
 * setiap kali: menyimpan atau mengurungkan selagi pencarian berjalan menggantinya dengan yang baru.
 */
const pageReader = (session) => (kind, pageIndex) => {
  const { mupdf, doc } = session;
  if (kind === 'overlay') return readOverlayLayer(mupdf, doc, pageIndex);
  const page = doc.loadPage(pageIndex);
  try {
    return readTextLayer(page);
  } finally {
    core.destroyQuietly(page);
  }
};

const sessionTextLayer = withSession(async (session, { pageIndex }) => {
  if (!session.pages[pageIndex]) throw new Error('Halaman tidak ada di dokumen ini.');
  const lines = linesOf(session.text.layerOf('content', pageIndex, pageReader(session)));
  markHeadings(session.doc, pageIndex, lines);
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
      reportPart(session, 'isi halaman', err);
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
      reportPart(session, 'komentar', err);
    }
    if (found || i % 50 === 49) {
      await new Promise(setImmediate);
      if (!sessions.has(session.id)) return { ...LOST };
    }
  }
  return { ok: true, revision: session.revision, items };
}, 'Komentar gagal dibaca.');

/** Pencarian baru menghentikan yang lama, tetapi hanya dari kolom cari yang sama: `seat` membedakan dua tampilan atas satu dokumen. */
const sessionSearch = withSession(async (session, payload, onProgress) => {
  const { query, caseSensitive = false, wholeWord = false, regex = false, ignoreAccents = true, pageRange = '', seat = 'utama' } = payload;
  const q = String(query ?? '');
  if (!q.trim()) return { ok: true, matches: [], totalMatches: 0 };
  const token = ++session.searchToken;
  const latest = (session.searches ||= new Map()).set(seat, token);
  const pattern = buildSearchPattern(ignoreAccents && !regex ? foldAccents(q) : q, { caseSensitive, wholeWord, regex });
  const pages = core.parsePageRange(pageRange, session.pages.length);
  const read = pageReader(session);
  const matches = [];
  let textPages = 0;
  for (let k = 0; k < pages.length; k++) {
    const pageIndex = pages[k];
    const texts = KINDS.map((kind) => session.text.textOf(kind, pageIndex, read));
    if (texts.some(({ text }) => text)) textPages++;
    texts.forEach(({ text, plain }, i) => {
      const found = findOnPage(text, pattern, { ignoreAccents, plain, limit: MAX_MATCHES + 1 - matches.length });
      if (!found.length) return;
      const layer = session.text.layerOf(KINDS[i], pageIndex, read, token);
      for (const m of found) matches.push({ pageIndex, rects: rectsForRange(layer, m.start, m.end), before: m.before, text: m.text, after: m.after });
    });
    if (matches.length > MAX_MATCHES) break;
    if (k % 8 === 7) {
      onProgress?.({ current: k + 1, total: pages.length });
      await new Promise(setImmediate);
      if (latest.get(seat) !== token) return { ok: false, superseded: true, error: 'Pencarian diganti yang baru.' };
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
        const source = core.openAuthenticatedPdf(session.mupdf, filePath, password, { fromDisk: true });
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
    // Teks halaman yang sudah dibaca mengikuti perubahannya: from[i] = nomor lama halaman ke-i, -1 bila isinya baru.
    const fresh = new Set();
    let from = [...all];
    const makeRoom = (at) => from.splice(at, 0, ...Array(doc.countPages() - total).fill(-1));
    let outcome = {};
    switch (payload.op) {
      case 'rotate': {
        if (!list.length) throw new Error('Pilih halaman yang akan diputar.');
        const turned = new Set();
        for (const i of list) {
          const obj = doc.findPage(i);
          const now = obj.getInheritable('Rotate');
          const deg = now && now.isNumber() ? now.asNumber() : 0;
          obj.put('Rotate', ((deg + core.finiteOr(payload.delta, 90)) % 360 + 360) % 360);
          turned.add(obj.asIndirect());
        }
        // Satu objek halaman bisa dipakai di dua tempat, dan ikut berputar di keduanya.
        for (const i of all) if (turned.has(doc.findPage(i).asIndirect())) fresh.add(i);
        break;
      }
      case 'delete': {
        const drop = new Set(list);
        if (!drop.size) throw new Error('Pilih halaman yang akan dihapus.');
        if (drop.size >= total) throw new Error('Dokumen harus menyisakan minimal satu halaman.');
        from = all.filter((i) => !drop.has(i));
        outcome = inPlace.arrange(doc, from);
        break;
      }
      case 'reorder': {
        const order = payload.order || [];
        if (order.length !== total || new Set(order).size !== total || !order.every(exists)) throw new Error('Urutan halaman tidak lengkap.');
        from = [...order];
        outcome = inPlace.arrange(doc, order);
        break;
      }
      case 'arrange': {
        // Susunan bebas: nomor yang berulang menjadi salinan, yang tidak disebut dihapus.
        const sequence = payload.sequence || [];
        if (!sequence.length || !sequence.every(exists)) throw new Error('Susunan halaman tidak dikenali.');
        if (sequence.length > total + 5000) throw new Error('Terlalu banyak halaman yang digandakan sekaligus.');
        const seen = new Set();
        from = sequence.map((i) => (seen.has(i) || !seen.add(i) ? -1 : i)); // salinan dibaca sendiri: tanda tangan di salinannya menjadi gambar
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
        makeRoom(at);
        break;
      }
      case 'insertFile': {
        const at = core.clamp(core.finiteOr(payload.at, total), 0, total);
        const src = core.openAuthenticatedPdf(mupdf, sourceOf(session, payload), payload.password, { fromDisk: true });
        try {
          const wanted = core.parsePageRange(payload.pageRange, src.countPages());
          outcome = inPlace.insert(doc, src, at, { pages: wanted, bookmarkTitle: payload.bookmarkTitle || null, fileName: path.basename(payload.filePath) });
          core.confirmRead(src);
          makeRoom(at);
        } finally {
          core.destroyQuietly(src);
        }
        break;
      }
      case 'replaceFile': {
        if (!list.length) throw new Error('Pilih halaman yang akan diganti.');
        const src = core.openAuthenticatedPdf(mupdf, sourceOf(session, payload), payload.password, { fromDisk: true });
        try {
          const start = Math.trunc(core.finiteOr(payload.sourceStart, 0));
          const available = src.countPages();
          if (start < 0 || start + list.length > available) {
            throw new Error(`"${path.basename(payload.filePath)}" hanya punya ${available} halaman, jadi tidak cukup untuk mengganti ${list.length} halaman mulai dari halaman ${start + 1}.`);
          }
          outcome = inPlace.replace(doc, src, list, start);
          core.confirmRead(src);
          list.forEach((i) => fresh.add(i));
        } finally {
          core.destroyQuietly(src);
        }
        break;
      }
      default:
        throw new Error('Perintah halaman tidak dikenal.');
    }
    // Di dokumen berlayer semua teks dibaca lagi: layer yang tampil di halaman lain bisa berubah karena ada yang disisipkan atau
    // dihapus, dan karena dokumennya sempat diserialkan.
    return { affectedPages: ALL_PAGES, structure: true, places: from, from: hasLayers(doc) ? null : from.map((i) => (fresh.has(i) ? -1 : i)), ...outcome };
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
      core.confirmRead(doc); // yang diubah berdasarkan isi yang tidak terbaca tidak boleh tercatat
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
      from: result.from || null,
      places: result.places || null,
      pagesBefore: session.pages.length,
      outline: Boolean(result.outline),
      attachments: Boolean(result.attachments),
      removedPages: Boolean(result.gone?.length),
    });
    session.position++;
    session.marks[session.position] = doc.getJournal().position;
    invalidate(session, result.affectedPages, result.structure, result.from);
    scheduleRecovery(session);
    return result;
  } finally {
    session.busy = false;
  }
}

/** @param from  letak lama setiap halaman bila susunannya berubah, lihat arrange() di page-text.js; tanpa itu semua teks dibaca lagi */
function invalidate(session, affectedPages, structure, from = null) {
  session.revision++;
  const hit = (pageIndex) => affectedPages === ALL_PAGES || affectedPages.includes(pageIndex);
  for (const [key, entry] of [...session.lists]) {
    if (!hit(parseInt(key, 10))) continue;
    core.destroyQuietly(entry.list);
    session.lists.delete(key);
  }
  session.text.forget('overlay', affectedPages === ALL_PAGES ? null : affectedPages);
  if (structure) {
    session.text.arrange(from || []);
    session.pages = readPageSizes(session.doc);
  }
}

/** Letak lama halaman sesudah langkah `op` diurungkan atau diulangi. */
const arrangementOf = (op, undo) => op.from && (undo ? reverseArrangement(op.from, op.pagesBefore) : op.from);
/** Yang sama untuk tempat membacanya. Halaman yang diputar atau diganti isinya tetap di tempatnya, jadi `from` tidak bisa dipakai. */
const placesOf = (op, undo) => op.places && (undo ? reverseArrangement(op.places, op.pagesBefore) : op.places);

/** Jawaban baku setelah perubahan: halaman yang harus digambar ulang dan, bila perlu, struktur baru. places[i] = nomor lama halaman ke-i, -1 bila baru. */
function changed(session, result) {
  const out = { ok: true, affectedPages: result.affectedPages, ...state(session) };
  if (result.ids) out.ids = result.ids;
  if (result.structure || result.outline) out.outline = outlineFor(session);
  if (result.structure) Object.assign(out, { structure: true, places: result.places || null, pages: session.pages, pageCount: session.pages.length, ...readForm(session.doc) });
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
  const workDir = core.makeWorkDir('ekstrak');
  try {
    let filePath = onDisk(session)?.filePath;
    if (filePath && isIntact(session)) {
      // Dokumen besar yang belum diubah dibaca langsung dari filenya sendiri, asalkan itu masih yang tampil di layar.
      const refused = await checkSourceNow(session);
      if (refused) return refused;
    } else {
      filePath = path.join(workDir, path.basename(session.filePath)); // nama file hasil mengikuti nama dokumennya
      writeCurrent(session, filePath);
    }
    const source = { filePath, password: session.password };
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
    core.removeWorkDir(workDir);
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
  core.confirmRead(doc);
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

/**
 * Serialisasi mematikan jurnal MuPDF: hanya posisi sekarang yang masih punya tanda, langkah lain dicapai lewat rebuildTo().
 * Dokumen yang tetap terbuka ditulis dengan LIVE: garbage=2 merapatkan nomor objeknya, dan bila itu terjadi dua kali (ekstrak lalu
 * simpan) gambar di halaman sisipan bisa tertulis tanpa datanya. garbage=1 membuang objek yang sama.
 */
const LIVE = { garbage: 1 };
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

/** Seperti openerFor(), untuk isi file persis seperti saat dibuka. */
function originalOf(session) {
  const source = onDisk(session);
  if (!source) return openerOf(originalBytes(session));
  return (mupdf, password) => core.openPdfSource(mupdf, core.diskSource(source.filePath, source.stat), password);
}

/** Perkiraan ukuran hasil simpannya, bila besar: filenya sendiri ditambah file yang disisipkan. */
function expectedSize(session) {
  let size = session.stat.size;
  for (const copy of session.copies?.values() || []) size += stampOf(path.join(filesDir(session), copy))?.size || 0;
  return size >= diskLimit() ? size : 0;
}

/** Tulis dokumen saat ini sebagai file lengkap ke `filePath`, milik kita sendiri. */
function writeCurrent(session, filePath) {
  if (session.busy) throw new Error(BUSY);
  const intact = isIntact(session);
  if (intact && onDisk(session)) core.copySource(onDisk(session), filePath);
  else if (intact) fs.writeFileSync(filePath, originalBytes(session));
  else serialized(session, (doc) => core.serializePdf(doc, { ...LIVE, expectedSize: expectedSize(session), take: (data) => fs.writeFileSync(filePath, data) }));
}

/**
 * Tulis dokumen yang terbuka ke file sementara bernama sama. Dipakai alat yang masih mengerjakan versi ini saat file aslinya
 * sudah diubah atau dihapus. Filenya dibuang bersama sesinya.
 */
const sessionKeepVersion = withSession(async (session) => {
  session.versionDir ||= core.makeWorkDir('versi');
  const filePath = path.join(session.versionDir, path.basename(session.filePath));
  writeCurrent(session, filePath);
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

async function rebuildTo(session, count) {
  try {
    await reopen(session, count);
  } catch (err) {
    throw new Error(`Langkah ini tidak bisa dikembalikan; dokumennya tetap seperti sekarang. ${core.failure(err, 'Perubahan sebelumnya gagal diulangi.').error}`);
  }
}

/**
 * Buka lagi file asalnya lalu putar ulang `count` perubahan pertama; langkah redo tetap tersedia. Dokumen yang sedang tampil
 * baru diganti sesudah semuanya berhasil, supaya pemutaran yang gagal tidak menghapus pekerjaan yang belum disimpan.
 */
async function reopen(session, count, { keepText = true, original = originalOf } = {}) {
  const { id, filePath, password, recoveryName, tempDir } = session;
  const next = { id, filePath, password, recoveryName, tempDir, revision: 0, replaying: true };
  try {
    Object.assign(next, await withRoom(() => loadDocument(original(session), password)));
    for (const op of session.ops.slice(0, count)) await perform(next, op.type, op.payload, op.label);
  } catch (err) {
    closeCaches(next);
    core.destroyQuietly(next.doc);
    throw err;
  }
  const { mupdf, doc, pages, ops, position, marks, repaired, outline, lists } = next;
  // Isi halamannya sama seperti sebelum dibuka ulang, kecuali halaman sisipan yang dibaca lagi dari file yang tidak sempat disalin.
  const same = keepText && !ops.some(({ payload }) => payload.filePath && !payload.copy);
  adopt(session, { mupdf, doc, pages, ops: [...ops, ...session.ops.slice(count)], position, marks, repaired, outline, lists, text: next.text }, { keepText: same });
}

function step(direction) {
  return withSession(async (session) => {
    const undo = direction === 'undo';
    if (session.busy || (undo ? !state(session).canUndo : !state(session).canRedo)) return { ok: true, nothing: true, ...state(session) };
    const op = session.ops[undo ? session.position - 1 : session.position];
    const next = session.position + (undo ? -1 : 1);
    if (moveJournal(session.doc, session.marks[next])) {
      session.position = next;
      invalidate(session, op.affectedPages, op.structure, arrangementOf(op, undo));
    } else {
      await rebuildTo(session, next);
      if (op.structure) session.text.arrange(arrangementOf(op, undo) || []);
    }
    scheduleRecovery(session);
    return { ...changed(session, { ...op, places: placesOf(op, undo), warnings: null }), label: op.label };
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

/**
 * Lampiran dokumen disebut dengan `name`; lampiran di halaman (ikon penjepit) dengan `pageIndex` dan `id`.
 * Lampiran yang bisa menjalankan program baru ditulis bila `confirmed`; sebelum itu jawabannya RISKY_FILE.
 */
const sessionAttachment = withSession(async (session, { name, pageIndex, id, outputPath, confirmed = false }) => {
  let bytes = null;
  let fileName = '';
  if (id) {
    ({ bytes, fileName } = annotModel().readAttachment(session.mupdf, session.doc, { pageIndex, id }));
  } else {
    const ref = (session.doc.getEmbeddedFiles() || {})[name];
    if (ref) {
      const spec = core.readFileSpec(ref);
      fileName = spec.fileName;
      bytes = spec.read();
    }
  }
  if (!bytes) throw new Error('Lampiran tidak ditemukan di dokumen ini.');
  const warning = confirmed ? null : programWarning([fileName]) || programWarning([path.basename(outputPath)]);
  if (warning) return { ok: false, code: 'RISKY_FILE', error: warning };
  core.confirmRead(session.doc);
  core.writeFileAtomically(outputPath, bytes);
  writeMark(outputPath, session.zoneMark);
  return { ok: true, outputPath, outputFileName: path.basename(outputPath), outputSize: bytes.length };
}, 'Lampiran gagal disimpan.');

// ---------------------------------------------------------------------------
// Simpan
// ---------------------------------------------------------------------------
/**
 * Versi yang akan ditulis: `bytes` di memori, atau bila besar `tmpPath`, file sementara di sebelah `target` yang tinggal diganti
 * namanya. Dokumen bertanda tangan digital biasanya disimpan sebagai tambahan di belakang file lama, dan halaman yang dihapus akan
 * tertinggal di revisi sebelumnya; untuk itu tanda tangannya dijadikan gambar dan file ditulis ulang.
 */
function versionToSave(session, target) {
  const beside = (write) => ({ tmpPath: core.writeBeside(target, noted(write)) });
  if (isIntact(session)) {
    // Salinan persis, termasuk tanda tangan digital.
    return { ...(onDisk(session) ? beside((tmpPath) => core.copySource(onDisk(session), tmpPath)) : { bytes: originalBytes(session) }), warnings: [] };
  }
  const { mupdf, doc, password } = session;
  const rewrite = session.ops.slice(0, session.position).some((op) => op.removedPages) && core.hasDigitalSignatures(doc);
  const large = { expectedSize: expectedSize(session), take: (data) => (data.length < diskLimit() ? { bytes: Buffer.from(data) } : beside((tmpPath) => core.writeFlushed(tmpPath, data))) };
  const result = serialized(session, () => core.serializePdf(doc, { ...LIVE, ...large, allowIncremental: !rewrite }));
  if (!rewrite) return result;
  let copy = null;
  try {
    copy = openerOfVersion(result)(mupdf, password); // dokumen yang terbuka tidak disentuh: menulis filenya masih bisa gagal
    pagesEngine().inPlace.flattenSignatures(copy);
    return { ...core.serializePdf(copy, large), warnings: ['Tanda tangan digital tidak berlaku lagi karena ada halaman yang dihapus; hanya gambarnya yang tersisa.'] };
  } finally {
    core.destroyQuietly(copy);
    discardVersion(result);
  }
}
const openerOfVersion = ({ bytes, tmpPath }) => (bytes ? openerOf(bytes) : openerFor(tmpPath));
const discardVersion = ({ tmpPath }) => tmpPath && removeQuietly(tmpPath, ...tempNote(tmpPath));

/**
 * Menulis dokumen besar perlu beberapa detik, dan bila aplikasinya mati di tengahnya tertinggal file sebesar itu di sebelah aslinya.
 * Letaknya dicatat dulu, lalu dropLeftover() menghapusnya saat aplikasi dibuka lagi.
 */
const noted = (write) => (tmpPath) => {
  const [note] = tempNote(tmpPath);
  try {
    if (note) fs.mkdirSync(recoveryDir(), { recursive: true });
    if (note) fs.writeFileSync(note, tmpPath);
  } catch {
    // tanpa catatan ini menyimpan tetap berjalan
  }
  try {
    write(tmpPath);
  } catch (err) {
    removeQuietly(...tempNote(tmpPath));
    throw err;
  }
};
const tempNote = (tmpPath) => (recoveryDir() ? [path.join(recoveryDir(), `${path.basename(tmpPath)}.sisa`)] : []);

/** File sementara itu tidak pernah satu-satunya versi yang utuh: dokumen besar tidak ditimpa di tempat (`copy: false`). */
async function dropLeftover(note) {
  const name = path.basename(note, '.sisa');
  if (name.startsWith(`.pdfpro-${process.pid}-`)) return; // sedang ditulis
  try {
    const tmpPath = await fs.promises.readFile(note, 'utf8');
    if (path.basename(tmpPath) === name) {
      await fs.promises.access(path.dirname(tmpPath));
      await fs.promises.rm(tmpPath, { force: true });
    }
    removeQuietly(note);
  } catch {
    // drive-nya sedang tidak terpasang: dicoba lagi lain kali
  }
}

/** Hasil yang tidak muat di memori MuPDF tidak tertolong dengan menutup tab lain, jadi pesannya berbeda dari kehabisan memori biasa. */
function notSaved(err, session) {
  const size = expectedSize(session);
  if (!core.isOutOfMemory(err) || size < 0.9 * core.MAX_SAVED) return err;
  return new core.PdfOpenError('TOO_LARGE', `"${path.basename(session.filePath)}" terlalu besar untuk disimpan dengan perubahannya (${(size / 1e9).toFixed(1).replace('.', ',')} GB). Perubahan Anda masih ada di tab ini. Hapus sebagian halamannya dulu, lalu simpan dengan nama lain.`);
}

const sessionSave = withSession(async (session, { outputPath = null, overwriteExternalChanges = false }) => {
  const target = outputPath ? path.resolve(outputPath) : session.filePath;
  const same = target.toLowerCase() === session.filePath.toLowerCase();
  const refused = onDisk(session) && (await checkSourceNow(session));
  if (refused) return refused;
  const stale = diskChanged(session);
  if (same && stale && !overwriteExternalChanges && fs.existsSync(target)) {
    return { ok: false, code: 'FILE_CHANGED', error: 'File ini sudah diubah aplikasi lain sejak dibuka. Simpan dengan nama lain supaya perubahan itu tidak tertimpa.' };
  }
  if (session.busy) throw new Error(BUSY);
  let warnings = [];
  if (!same || stale || !isIntact(session)) {
    session.busy = true;
    if (state(session).dirty && expectedSize(session)) writeRecovery(session); // menulisnya lama; seandainya aplikasinya mati di tengahnya
    try {
      const [result, next] = await withRoom(async () => {
        const made = versionToSave(session, target);
        try {
          return [made, await loadDocument(openerOfVersion(made), session.password)]; // dibuka dulu: hasil yang tidak terbaca tidak boleh menimpa file yang baik
        } catch (err) {
          discardVersion(made);
          throw err;
        }
      });
      try {
        if (next.pages.length !== session.pages.length) throw new Error('Hasil simpannya tidak utuh, jadi file di disk tidak disentuh.');
        if (same) core.confirmRead(session.doc); // menulis dokumen besar perlu beberapa detik; program lain bisa menyimpan di sana sementara itu
        if (result.bytes) core.writeFileAtomically(target, result.bytes, { copy: !onDisk(session) }); // yang masih dibaca dari sana tidak ditimpa di tempat
        else core.replaceWith(target, result.tmpPath, { copy: false });
        discardVersion(result); // file sementaranya sudah berganti nama; tinggal catatannya
      } catch (err) {
        core.destroyQuietly(next.doc);
        discardVersion(result);
        throw err;
      }
      onDisk(next)?.moved(target);
      swollen ||= Boolean(result.tmpPath);
      warnings = result.warnings;
      session.filePath = target;
      const flattened = warnings.length > 0; // gambar tanda tangan pindah ke isi halaman
      const stat = onDisk(next)?.stat || { size: result.bytes.length, mtimeMs: stampOf(target)?.mtimeMs ?? 0 };
      adopt(session, next, { stat: { ...stat }, keepText: !flattened });
      removeRecovery(session);
    } catch (err) {
      throw notSaved(err, session);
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
const TOOL_DRAFTS = 'alat'; // milik draft-store.js, bukan salinan file dari sebuah sesi
const recoveryDir = () => process.env.PDFPRO_RECOVERY_DIR || null;
/** Satu catatan per sesi: alat atau tab lain yang membuka file yang sama tidak menimpa atau menghapus catatan ini. */
const recoveryName = (session) => (session.recoveryName ||= `${Date.now().toString(36)}-${session.id}.json`);
const recoveryFile = (session) => path.join(recoveryDir(), recoveryName(session));

/** Folder salinan file yang dipakai perubahan di sesi ini (keepFile); bernama sama dengan catatan pemulihannya. */
function filesDir(session) {
  if (recoveryDir()) return path.join(recoveryDir(), path.basename(recoveryName(session), '.json'));
  return (session.tempDir ||= core.makeWorkDir('sesi'));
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
  session.recoveryTimer = setTimeout(() => writeRecovery(session), 1200);
  session.recoveryTimer.unref?.();
}

/** @returns {boolean} false bila perubahannya tidak tercatat */
function writeRecovery(session) {
  if (!recoveryDir()) return false;
  clearTimeout(session.recoveryTimer);
  try {
    if (session.position === session.savedPosition) {
      removeQuietly(recoveryFile(session)); // salinan filenya masih dipakai langkah ulang
      return true;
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
    core.writeFileAtomically(recoveryFile(session), Buffer.from(JSON.stringify(record)), { flush: false }); // sering ditulis ulang, dan hanya catatan cadangan
    return true;
  } catch {
    return false; // gagal menulis catatan pemulihan tidak boleh mengganggu pekerjaan pengguna
  }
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
    warnings.push(`Hanya ${restored} dari ${record.ops.length} perubahan yang bisa dipulihkan: ${core.failure(err, 'Perubahan berikutnya gagal diterapkan.').error}`);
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
  await Promise.all(returning.values()); // salinan file milik sesi yang sedang dibuka lagi bukan sisa
  const dir = recoveryDir();
  if (!dir || !fs.existsSync(dir)) return { ok: true, items: [] };
  const items = [];
  const names = new Set(fs.readdirSync(dir));
  const inUse = new Set([...sessions.values(), ...parked.values()].map((session) => session.recoveryName));
  for (const name of names) {
    if (name === TOOL_DRAFTS) continue;
    if (name.endsWith('.sisa')) {
      dropLeftover(path.join(dir, name)); // tidak ditunggu: drive-nya mungkin lambat menjawab
      continue;
    }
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
      items.push({ id: name, filePath: r.filePath, fileName: path.basename(r.filePath), savedAt: r.savedAt, changes: r.ops.length, needsPassword: r.needsPassword });
    } catch {
      // catatan rusak diabaikan
    }
  }
  // Yang filenya hilang tidak ditawarkan sekarang, tetapi catatannya tetap disimpan. Drive yang lambat menjawab (`away`) belum tentu mati.
  const found = await Promise.all(items.map((item) => disk.check(item.filePath, QUICK_MS)));
  return {
    ok: true,
    items: items
      .map((item, i) => ({ ...item, away: Boolean(found[i].away) }))
      .filter((item, i) => found[i].ok || item.away)
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt)),
  };
}

async function sessionRecoveryDiscard({ id } = {}) {
  if (recoveryDir() && id) discardRecovery(String(id));
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Mengganti proses pembaca (lihat engine-host.js)
// ---------------------------------------------------------------------------
let swollen = false; // baru menyimpan dokumen besar, dan memori yang diambil MuPDF untuk itu tidak pernah dikembalikan

const isSpent = () => swollen || core.isWorn();

/**
 * Semua sesi yang terbuka untuk proses pengganti, atau null bila sekarang ada yang akan hilang: isi lama dokumen yang filenya sudah
 * diganti program lain hanya ada di sini. Perubahan yang belum disimpan dicatat dulu, seandainya proses penggantinya pun gagal.
 */
async function handOver() {
  const open = [...sessions.values()];
  const stats = await Promise.all(open.map((session) => disk.check(session.filePath, QUICK_MS)));
  const safe = (session, i) => sessions.get(session.id) === session && !session.busy && stats[i].ok && !differs(stats[i], session.stat) && (!state(session).dirty || writeRecovery(session));
  if (returning.size || parked.size || sessions.size !== open.length || !open.every(safe)) return null;
  const KEPT = ['id', 'filePath', 'password', 'stat', 'zoneMark', 'recoveryName', 'tempDir', 'versionDir', 'copies', 'layers', 'revision', 'ops', 'position', 'savedPosition'];
  return { copied, nextSession, open: open.map((session) => Object.fromEntries(KEPT.map((key) => [key, session[key]]))) };
}

/** Terima titipan handOver(). Sesinya memakai id yang sama, jadi tampilan tidak perlu tahu bahwa prosesnya berganti. */
function takeOver(handover) {
  ({ copied, nextSession } = handover);
  for (const session of handover.open) returning.set(session.id, bringBack(session));
}

async function bringBack(session) {
  const { id, revision } = session;
  try {
    if (!(await disk.check(session.filePath, QUICK_MS)).ok) throw new Error('Filenya sedang tidak terjangkau.'); // drive yang mati tidak boleh menahan tab lain
    await reopen(session, session.position, { keepText: false, original: sameFile });
    Object.assign(session, { searchToken: 0, revision });
    sessions.set(id, session);
    parked.delete(id);
    return session;
  } catch (err) {
    const now = await disk.check(session.filePath, QUICK_MS);
    if (!now.ok) {
      parked.set(id, Object.assign(session, { away: now.away }));
      return null;
    }
    parked.delete(id);
    if (differs(now, session.stat)) outdated.add(id);
    else core.reportError('pdf-session-engine, membuka lagi', err);
    return null; // tampilan mendapat SESSION_LOST, lalu membukanya sendiri beserta catatan pemulihannya
  } finally {
    returning.delete(id);
  }
}

/** Seperti openerFor(), hanya bila filenya masih yang tadi dibuka. */
function sameFile(session) {
  const { filePath, stat } = session;
  if (stat.size >= diskLimit()) return (mupdf, password) => core.openPdfSource(mupdf, core.diskSource(filePath, stat), password);
  const bytes = core.readPdfFile(filePath);
  if (diskChanged(session)) throw new Error('Filenya sudah berubah.');
  return openerOf(bytes);
}

/** Dipakai mesin cetak (proses yang sama) untuk mencetak perubahan yang belum disimpan. */
function getSessionDocument(sessionId) {
  return sessions.get(sessionId) || null;
}

/** Panggil sebelum getSessionDocument(). Melempar bila file dokumen besarnya sedang tidak terjangkau. */
async function readySession(sessionId) {
  const session = await sessionOf(sessionId);
  const refused = session ? onDisk(session) && (await checkSource(session)) : absent(sessionId);
  if (refused && refused.code !== LOST.code) throw Object.assign(new Error(refused.error), { code: refused.code });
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
  readySession,
  isSpent,
  handOver,
  takeOver,
  DISK_LIMIT,
};
