// ============================================================================
// PDF FORMS ENGINE — formulir interaktif (AcroForm): baca, isi, buat, ubah, hapus, deteksi
// otomatis, tukar data (FDF/XFDF/CSV/JSON), isi massal dari tabel, dan ratakan (flatten).
//
// Nilai dan tampilan setiap kolom ditulis langsung ke objek PDF. NeedAppearances sengaja tidak
// dipakai: bendera itu membuat tiap pembaca PDF menggambar ulang sendiri dengan hasil berbeda-beda,
// dan sebagian pembaca tidak menggambar apa pun.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const core = require('./pdf-core');
const fontCatalog = require('./font-catalog');

const { num } = core;

// ============================================================================
// 1. KONSTANTA, GALAT, DAN BANTUAN OBJEK PDF
// ============================================================================
/** Bendera kolom (/Ff). */
const FF = {
  READ_ONLY: 1,
  REQUIRED: 1 << 1,
  NO_EXPORT: 1 << 2,
  MULTILINE: 1 << 12,
  PASSWORD: 1 << 13,
  NO_TOGGLE_OFF: 1 << 14,
  RADIO: 1 << 15,
  PUSHBUTTON: 1 << 16,
  COMBO: 1 << 17,
  EDIT: 1 << 18,
  SORT: 1 << 19,
  MULTI_SELECT: 1 << 21,
  COMB: 1 << 24,
  IN_UNISON: 1 << 25,
};
/** Bendera anotasi (/F). */
const AF = { HIDDEN: 2, PRINT: 4, NO_ZOOM: 8, NO_ROTATE: 16, NO_VIEW: 32, LOCKED: 128 };

class FormError extends Error {
  constructor(message, code = 'FORM_INVALID') {
    super(message);
    this.name = 'FormError';
    this.code = code;
  }
}

// Pesan dari modul inti sudah berbahasa Indonesia; galat teknis lain (MuPDF/Node) diganti kalimat umum.
const CORE_MESSAGE = /tidak bisa (ditulis|dibaca)|penyimpanan penuh|[Rr]entang halaman|^Halaman \d+ tidak ada/;
const IO_MESSAGE = {
  ENOENT: 'File atau folder tidak ditemukan. Periksa lokasinya lalu coba lagi.',
  EACCES: 'File atau folder tidak bisa diakses. Periksa izin atau pilih lokasi lain.',
  EPERM: 'File atau folder tidak bisa diakses. Periksa izin atau pilih lokasi lain.',
  EBUSY: 'File sedang dipakai aplikasi lain. Tutup file itu lalu coba lagi.',
  ENOSPC: 'Ruang penyimpanan penuh. File tidak disimpan.',
  EISDIR: 'Lokasi yang dipilih adalah folder, bukan file.',
  EEXIST: 'Nama folder tujuan sudah dipakai sebuah file. Pilih folder lain.',
  ENOTDIR: 'Nama folder tujuan sudah dipakai sebuah file. Pilih folder lain.',
  EROFS: 'Lokasi itu hanya bisa dibaca. Pilih folder lain.',
  ENAMETOOLONG: 'Nama file atau foldernya terlalu panjang. Pilih lokasi atau nama yang lebih pendek.',
};

const isMemoryError = (err) => core.isOutOfMemory(err) || /memory|\bOOM\b/i.test(err?.message || '');

function toFailure(err, fallback) {
  const message = String(err?.message || '');
  if (err instanceof FormError || err instanceof core.PdfOpenError || CORE_MESSAGE.test(message)) return core.failure(err, fallback);
  core.reportError('pdf-forms-engine', err);
  if (isMemoryError(err)) {
    return { ok: false, code: 'OUT_OF_MEMORY', error: 'Memori tidak cukup untuk memproses file ini. Tutup dokumen lain lalu coba lagi.' };
  }
  return { ok: false, error: IO_MESSAGE[err?.code] || fallback };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const quote = (name) => `"${name}"`;
const listNames = (names, max = 5) => {
  const all = [...new Set(names)];
  return all.slice(0, max).map(quote).join(', ') + (all.length > max ? `, dan ${all.length - max} lainnya` : '');
};

const has = (o) =>
  Boolean(o) && !o.isNull() && (o.isDictionary() || o.isArray() || o.isString() || o.isName() || o.isNumber() || o.isBoolean());
const nameOf = (o) => (o && !o.isNull() && o.isName() ? o.asName() : '');
const numOf = (o, fallback) => (o && !o.isNull() && o.isNumber() ? o.asNumber() : fallback);
const keyOf = (o) => (o.isIndirect() ? o.asIndirect() : -o.pointer);
/** Nilai yang benar-benar dikirim pemanggil; 0 dan false termasuk. */
const isSet = (v) => v !== undefined && v !== null && v !== '';

/** Bilangan bulat persis. asNumber() memakai float 32-bit sehingga bit rendah bendera di atas 2^24 bisa hilang. */
function intOf(o, fallback = 0) {
  if (!o || o.isNull() || !o.isNumber()) return fallback;
  const n = parseInt((o.isIndirect() ? o.resolve() : o).toString(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function decodeTextBytes(bytes) {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes);
  return Buffer.from(bytes).toString('latin1');
}

function readStreamBytes(o) {
  const buf = o.readStream();
  try {
    return Buffer.from(buf.asUint8Array());
  } finally {
    core.destroyQuietly(buf);
  }
}

/** Nilai teks dari string, nama, angka, atau stream (isian panjang boleh disimpan sebagai stream). */
function textOf(o) {
  if (!has(o)) return '';
  if (o.isStream()) return decodeTextBytes(readStreamBytes(o));
  if (o.isString()) return o.asString();
  if (o.isName()) return o.asName();
  if (o.isNumber()) return (o.isIndirect() ? o.resolve() : o).toString();
  return '';
}

const numbersOf = (o) => {
  const out = [];
  if (o && !o.isNull() && o.isArray()) for (let i = 0; i < o.length; i++) out.push(numOf(o.get(i), 0));
  return out;
};

function rectOf(o) {
  const r = numbersOf(o);
  if (r.length < 4) return [0, 0, 0, 0];
  return [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
}

/** Kamus di dalam array. Entri null dan rujukan putus, sisa program yang menghapus objek sembarangan, dilewati. */
function dictsIn(arr) {
  const out = [];
  if (!arr.isArray()) return out;
  for (let i = 0; i < arr.length; i++) {
    const o = arr.get(i);
    if (o.isDictionary()) out.push(o);
  }
  return out;
}

function toArray(pdfDoc, values) {
  const arr = pdfDoc.newArray();
  values.forEach((v) => arr.push(v));
  return arr;
}

function subDict(pdfDoc, dict, key) {
  const cur = dict.get(key);
  if (cur.isDictionary()) return cur;
  dict.put(key, pdfDoc.newDictionary());
  return dict.get(key);
}

/** Kamus AcroForm; kamus kosong bila dokumen tidak punya formulir, karena get() pada objek Null melempar galat. */
function getForm(pdfDoc) {
  const form = core.getCatalog(pdfDoc).get('AcroForm');
  return form.isDictionary() ? form : pdfDoc.newDictionary();
}

function pageRotation(pageRef) {
  return (((Math.round(numOf(pageRef.getInheritable('Rotate'), 0) / 90) * 90) % 360) + 360) % 360;
}

// ============================================================================
// 2. MODEL KOLOM
//
// "Kolom" (field) menyimpan nama dan nilai; "widget" adalah kotaknya di halaman. Satu kolom bisa
// punya banyak widget (grup radio, nama yang sama di beberapa halaman).
// ============================================================================
/** Simpul pemegang nama (T) untuk sebuah widget. */
function fieldNodeOf(widget) {
  let node = widget;
  for (let depth = 0; depth < 40; depth++) {
    if (node.get('T').isString()) return node;
    const parent = node.get('Parent');
    if (!parent.isDictionary()) break;
    node = parent;
  }
  return node;
}

function fullNameOf(node) {
  const parts = [];
  let n = node;
  for (let depth = 0; depth < 40 && n.isDictionary(); depth++) {
    const t = n.get('T');
    if (t.isString()) parts.unshift(t.asString());
    n = n.get('Parent');
  }
  return parts.join('.');
}

function typeOf(dict) {
  const ft = nameOf(dict.getInheritable('FT'));
  const ff = intOf(dict.getInheritable('Ff'), 0);
  if (ft === 'Tx') return 'text';
  if (ft === 'Ch') return ff & FF.COMBO ? 'dropdown' : 'listbox';
  if (ft === 'Sig') return 'signature';
  if (ft === 'Btn') return ff & FF.PUSHBUTTON ? 'button' : ff & FF.RADIO ? 'radio' : 'checkbox';
  return 'unknown';
}

const isToggleType = (type) => type === 'checkbox' || type === 'radio';
const isFillable = (type) => type === 'text' || type === 'dropdown' || type === 'listbox' || isToggleType(type);
const uidOf = (w) => `p${w.pageIndex}-w${w.widgetIndex}`;

/** Widget satu halaman, urut sesuai /Annots. `widgetIndex` sama dengan urutan page.getWidgets() milik MuPDF. */
function widgetsOnPage(pdfDoc, pageIndex, write = false) {
  const annots = pdfDoc.findPage(pageIndex).get('Annots');
  const out = [];
  if (!annots.isArray()) return out;
  const n = annots.length;
  for (let i = 0; i < n; i++) {
    let ref = annots.get(i);
    if (!ref.isDictionary() || nameOf(ref.get('Subtype')) !== 'Widget') continue;
    if (write && !ref.isIndirect()) {
      // Widget yang ditulis langsung di dalam array tidak bisa dirujuk dari pohon kolom.
      ref = pdfDoc.addObject(ref);
      annots.put(i, ref);
    }
    const node = fieldNodeOf(ref);
    out.push({ ref, key: keyOf(ref), pageIndex, widgetIndex: out.length, annotIndex: i, node, name: fullNameOf(node), type: typeOf(ref) });
  }
  return out;
}

const namedKidsOf = (node) => dictsIn(node.get('Kids')).filter((kid) => kid.get('T').isString());

/** Seluruh kolom dokumen. Simpul berbeda dengan nama dan jenis yang sama diperlakukan sebagai satu kolom. */
function loadModel(pdfDoc, { write = false } = {}) {
  const fields = new Map();
  const byNode = new Map();
  const byWidget = new Map();
  const byUid = new Map();
  const widgets = [];

  const register = (node, type) => {
    const key = keyOf(node);
    let field = byNode.get(key);
    if (field) return field;
    const name = fullNameOf(node);
    const id = name ? `${name}\u0000${type}` : `#${key}`;
    field = fields.get(id);
    if (!field) {
      field = { name, type, nodes: [], widgets: [] };
      fields.set(id, field);
    }
    field.nodes.push(node);
    byNode.set(key, field);
    return field;
  };

  // Pohon kolom dibaca lebih dulu supaya urutannya sesuai dokumen dan kolom tanpa widget ikut terdata.
  const seen = new Set();
  const walk = (node, depth) => {
    if (!node.isDictionary() || depth > 40 || seen.has(keyOf(node))) return;
    seen.add(keyOf(node));
    const named = namedKidsOf(node);
    if (named.length) {
      named.forEach((kid) => walk(kid, depth + 1));
      return;
    }
    const [firstKid] = dictsIn(node.get('Kids'));
    let type = typeOf(node);
    if (type === 'unknown' && firstKid) type = typeOf(firstKid);
    if (node.get('T').isString() || type !== 'unknown') register(node, type);
  };
  const roots = getForm(pdfDoc).get('Fields');
  if (roots.isArray()) for (let i = 0; i < roots.length; i++) walk(roots.get(i), 0);

  const total = pdfDoc.countPages();
  for (let p = 0; p < total; p++) {
    for (const w of widgetsOnPage(pdfDoc, p, write)) {
      w.field = register(w.node, w.type);
      w.field.widgets.push(w);
      widgets.push(w);
      byWidget.set(w.key, w);
      byUid.set(uidOf(w), w);
    }
  }
  const all = [...fields.values()];
  return { fields: all, widgets, byNode, byWidget, byUid, find: (name) => all.filter((f) => f.name === name) };
}

const flagsOf = (field) => intOf(field.nodes[0].getInheritable('Ff'), 0);
const inherited = (field, key) => field.nodes[0].getInheritable(key);
const isMulti = (field) => field.type === 'listbox' && Boolean(flagsOf(field) & FF.MULTI_SELECT);
const maxLengthOf = (field) => Math.max(0, intOf(inherited(field, 'MaxLen'), 0));

/**
 * Batasan dari tanda tangan digital yang sudah ada, menurut aturan yang juga dipakai Acrobat.
 * `sealed`: penanda tangannya melarang perubahan apa pun. `locks`: kolom yang dikunci saat ditandatangani.
 */
function signatureLimits(fields) {
  const limits = { signed: false, sealed: false, locks: [] };
  for (const field of fields) {
    const value = field.type === 'signature' ? inherited(field, 'V') : null;
    if (!value?.isDictionary()) continue;
    limits.signed = true;
    const refs = value.get('Reference');
    if (!refs.isArray()) continue;
    for (let i = 0; i < refs.length; i++) {
      const method = nameOf(refs.get(i, 'TransformMethod'));
      if (method !== 'DocMDP' && method !== 'FieldMDP') continue;
      const param = (key) => refs.get(i, 'TransformParams', key);
      if (intOf(param('P'), 2) === 1) limits.sealed = true;
      if (method === 'DocMDP') continue;
      const listed = param('Fields');
      limits.locks.push({ action: nameOf(param('Action')) || 'All', names: listed.isArray() ? Array.from({ length: listed.length }, (_, k) => textOf(listed.get(k))) : [] });
    }
  }
  return limits;
}

const isLockedBy = ({ sealed, locks }, { name, type }) =>
  sealed || (type !== 'signature' && locks.some(({ action, names }) => action === 'All' || names.some((n) => name === n || name.startsWith(`${n}.`)) === (action === 'Include')));

const SEALED_MESSAGE = 'Dokumen ini dikunci penanda tangannya: tidak boleh ada yang diubah lagi, termasuk isian formulir. Pakai versi yang belum ditandatangani, atau hapus tanda tangannya lewat menu Tanda Tangan Digital.';
const SIGNED_VOID_WARNING = 'Dokumen ini bertanda tangan digital dan perubahan seperti ini tidak diizinkan setelah penandatanganan, jadi pembaca PDF akan menyatakan tanda tangannya tidak sah lagi. Versi yang ditandatangani masih tersimpan utuh di dalam file. Mengisi kolom yang sudah ada tidak membatalkan tanda tangan.';
const SIGNED_LOOK_WARNING = 'Dokumen ini bertanda tangan digital dan tampilan kolomnya diubah setelah ditandatangani. Sebagian pembaca PDF menganggap perubahan seperti ini membatalkan tanda tangan. Versi yang ditandatangani masih tersimpan utuh di dalam file.';

/** Urutan widget di dalam /Kids simpulnya; dipakai untuk mencocokkan /Opt pada grup radio dan centang. */
function kidIndexOf(w) {
  const kids = w.node.get('Kids');
  if (kids.isArray()) for (let i = 0; i < kids.length; i++) if (keyOf(kids.get(i)) === w.key) return i;
  return 0;
}

/** Pilihan dropdown/listbox: [{ label, value }]; `value` = nilai ekspor. */
function optionItemsOf(field) {
  const opt = inherited(field, 'Opt');
  const out = [];
  if (!opt.isArray()) return out;
  for (let i = 0; i < opt.length; i++) {
    const o = opt.get(i);
    if (o.isArray()) out.push({ value: textOf(o.get(0)), label: textOf(o.get(1)) || textOf(o.get(0)) });
    else out.push({ value: textOf(o), label: textOf(o) });
  }
  return out;
}

/** Pilihan yang dimaksud sebuah teks. `prefer`: yang dicocokkan dulu bila label dan nilai ekspor tertukar. */
function matchOption(items, text, prefer) {
  const [first, second] = prefer === 'export' ? ['value', 'label'] : ['label', 'value'];
  return items.find((o) => o[first] === text) || items.find((o) => o[second] === text) || items.find((o) => loosen(o.label) === loosen(text) || loosen(o.value) === loosen(text));
}

/** Nama PDF mentah ("J#E9") → teks. Byte yang bukan UTF-8 dibaca sebagai Latin-1 (kebiasaan Acrobat lama). */
function decodeRawName(raw) {
  const bytes = Buffer.from(raw.replace(/#([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
  const utf8 = bytes.toString('utf8');
  return utf8.includes('\ufffd') ? bytes.toString('latin1') : utf8;
}

/** Keadaan di kamus tampilan ("N"/"D") sebuah kotak: [{ name, value, broken }]. */
function statesOf(widget, key = 'N') {
  const dict = widget.get('AP', key);
  if (!dict.isDictionary() || dict.isStream()) return [];
  const out = [];
  dict.forEach((value, name) => out.push({ name, value, broken: name.includes('\ufffd') }));
  if (out.some((s) => s.broken)) {
    const raw = [...(dict.isIndirect() ? dict.resolve() : dict).toString(true, true).matchAll(/\/([^\s/<>[\]()]+)(?: \d+ \d+ R|<<)/g)];
    if (raw.length === out.length) out.forEach((s, i) => (s.name = decodeRawName(raw[i][1])));
  }
  return out;
}

/** Nama keadaan "aktif" sebuah kotak centang/radio di kamus tampilannya. */
function onStateOf(widget) {
  for (const key of ['N', 'D']) {
    const on = statesOf(widget, key).find((s) => s.name !== 'Off');
    if (on) return on.name;
  }
  // Tanpa tampilan (formulir buatan program sederhana) nama keadaannya hanya ada di /AS atau di nilai kolom.
  const named = nameOf(widget.get('AS')) || nameOf(widget.get('V'));
  return named === 'Off' ? '' : named;
}

/** Nilai ekspor sebuah kotak: entri /Opt bila ada (nilai non-Latin atau kembar), selain itu nama keadaannya. */
function exportValueOf(w) {
  const opt = w.node.getInheritable('Opt');
  if (opt.isArray()) {
    const v = opt.get(kidIndexOf(w));
    if (has(v)) return textOf(v.isArray() ? v.get(0) : v);
  }
  return onStateOf(w.ref);
}

const isChecked = (w) => {
  const as = nameOf(w.ref.get('AS'));
  if (as) return as !== 'Off';
  const v = nameOf(w.ref.getInheritable('V'));
  return Boolean(v) && v !== 'Off' && v === onStateOf(w.ref);
};

/** Nilai /V sebagai daftar teks (listbox pilihan ganda menyimpan array). */
function rawValuesOf(field, key = 'V', node = field.nodes[0]) {
  const v = node.getInheritable(key);
  if (v.isArray()) {
    const out = [];
    for (let i = 0; i < v.length; i++) out.push(textOf(v.get(i)));
    return out;
  }
  return has(v) ? [textOf(v)] : [];
}

/** Nilai ekspor yang sedang aktif pada grup centang/radio; '' bila tidak ada. */
function selectedExport(field) {
  const on = field.widgets.find(isChecked);
  return on ? exportValueOf(on) : '';
}

// ============================================================================
// 3. FORMAT ANGKA & TANGGAL, SKRIP BAWAAN ACROBAT
//
// Acrobat menyimpan format kolom sebagai panggilan fungsi AF… di /AA. Modul ini tidak menjalankan
// JavaScript; panggilan yang dikenal dibaca dan ditiru, yang lain dilaporkan apa adanya.
// ============================================================================
const JS_TEXT = /^(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')/;
/** Isi sebuah teks bertanda kutip di dalam skrip. */
const jsText = (quoted) =>
  quoted.slice(1, -1).replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g, (_m, u, x, c) => (c === undefined ? String.fromCharCode(parseInt(u || x, 16)) : { n: '\n', r: '\r', t: '\t' }[c] ?? c));

function parseAfCall(js) {
  const src = String(js || '');
  const m = /\b(AF[A-Z][A-Za-z]*(?:_[A-Za-z]+)?)\s*\(/.exec(src);
  if (!m) return null;
  let i = m.index + m[0].length;
  const skip = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };
  const readList = (close) => {
    const out = [];
    for (skip(); i < src.length && src[i] !== close; skip()) {
      if (src[i] === ',') {
        i++;
        continue;
      }
      const before = i;
      out.push(readValue());
      if (i === before) i++;
    }
    i++;
    return out;
  };
  const readValue = () => {
    skip();
    const quoted = JS_TEXT.exec(src.slice(i));
    if (quoted) {
      i += quoted[0].length;
      return jsText(quoted[0]);
    }
    if (src[i] === '[') {
      i++;
      return readList(']');
    }
    const arr = /^new\s+Array\s*\(/.exec(src.slice(i));
    if (arr) {
      i += arr[0].length;
      return readList(')');
    }
    const t = /^[^\s,()[\]]+/.exec(src.slice(i));
    if (!t) return null;
    i += t[0].length;
    if (t[0] === 'true' || t[0] === 'false') return t[0] === 'true';
    const n = Number(t[0]);
    return Number.isFinite(n) ? n : t[0];
  };
  return { fn: m[1], args: readList(')') };
}

/** Skrip sebuah pemicu kolom: F (format), K (ketikan), V (validasi), C (hitung). */
function scriptOf(field, trigger) {
  for (const dict of [...field.nodes, ...field.widgets.map((w) => w.ref)]) {
    const js = dict.get('AA', trigger, 'JS');
    if (has(js)) return textOf(js);
  }
  return '';
}

const DATE_FORMATS = [
  'm/d', 'm/d/yy', 'mm/dd/yy', 'mm/yy', 'd-mmm', 'd-mmm-yy', 'dd-mmm-yy', 'yy-mm-dd', 'mmm-yy', 'mmmm-yy', 'mmm d, yyyy', 'mmmm d, yyyy', 'm/d/yy h:MM tt', 'm/d/yy HH:MM',
];
const TIME_FORMATS = ['HH:MM', 'h:MM tt', 'HH:MM:ss', 'h:MM:ss tt'];
const SEPARATORS = [
  { group: ',', decimal: '.' },
  { group: '', decimal: '.' },
  { group: '.', decimal: ',' },
  { group: '', decimal: ',' },
  { group: "'", decimal: '.' },
];
const NEGATIVE_STYLES = ['minus', 'red', 'parens', 'parens-red'];

/** Format kolom teks: { type:'number'|'percent'|'date'|'time'|'special'|'custom', … } atau null. */
function formatOf(field) {
  if (field.type !== 'text' && field.type !== 'dropdown') return null;
  const js = scriptOf(field, 'F') || scriptOf(field, 'K');
  if (!js.trim()) return null;
  const call = parseAfCall(js);
  const a = call?.args || [];
  const style = (v) => core.clamp(Math.trunc(core.finiteOr(v, 0)), 0, SEPARATORS.length - 1);
  switch (call?.fn) {
    case 'AFNumber_Format':
    case 'AFNumber_Keystroke': {
      const range = parseAfCall(scriptOf(field, 'V'));
      const out = {
        type: 'number',
        decimals: core.clamp(core.finiteOr(a[0], 0), 0, 10),
        separatorStyle: style(a[1]),
        negative: NEGATIVE_STYLES[a[2]] || 'minus',
        currency: typeof a[4] === 'string' ? a[4] : '',
        currencyPosition: a[5] === false ? 'after' : 'before',
      };
      if (range?.fn === 'AFRange_Validate') {
        if (range.args[0] === true) out.min = core.finiteOr(range.args[1], undefined);
        if (range.args[2] === true) out.max = core.finiteOr(range.args[3], undefined);
      }
      return out;
    }
    case 'AFPercent_Format':
    case 'AFPercent_Keystroke':
      return { type: 'percent', decimals: core.clamp(core.finiteOr(a[0], 0), 0, 10), separatorStyle: style(a[1]), negative: 'minus' };
    case 'AFDate_FormatEx':
    case 'AFDate_KeystrokeEx':
      return { type: 'date', pattern: String(a[0] || 'dd/mm/yyyy') };
    case 'AFDate_Format':
    case 'AFDate_Keystroke':
      return { type: 'date', pattern: DATE_FORMATS[a[0]] || 'mm/dd/yy' };
    case 'AFTime_FormatEx':
    case 'AFTime_KeystrokeEx':
      return { type: 'time', pattern: String(a[0] || 'HH:MM') };
    case 'AFTime_Format':
    case 'AFTime_Keystroke':
      return { type: 'time', pattern: TIME_FORMATS[a[0]] || 'HH:MM' };
    case 'AFSpecial_Format':
    case 'AFSpecial_Keystroke':
      return { type: 'special', style: core.finiteOr(a[0], 0) };
    default:
      return { type: 'custom' };
  }
}

// Angka diolah sebagai teks desimal. Lewat float, NIP 18 digit tampil dengan digit akhir yang salah dan
// 1,005 dibulatkan menjadi 1,00.

/** Geser koma desimal: ('0.07005', 2) → '7.005'; ('50', -2) → '0.5'. */
function shiftDecimal(text, places) {
  const [, sign, int, dec] = /^(-?)(\d*)\.?(\d*)$/.exec(text);
  const left = int.padStart(1 + Math.max(0, -places), '0');
  const digits = left + dec.padEnd(Math.max(0, places), '0');
  const at = left.length + places;
  const rest = digits.slice(at).replace(/0+$/, '');
  return `${sign}${digits.slice(0, at).replace(/^0+(?=\d)/, '')}${rest ? `.${rest}` : ''}`;
}

/** Bulatkan angka tanpa tanda ke sejumlah desimal → [bagian bulat, desimal]. */
function roundDecimal(text, decimals) {
  const [int, dec = ''] = text.split('.');
  const kept = BigInt(int + dec.slice(0, decimals).padEnd(decimals, '0')) + (dec[decimals] >= '5' ? 1n : 0n);
  const digits = kept.toString().padStart(decimals + 1, '0');
  return [digits.slice(0, digits.length - decimals), digits.slice(digits.length - decimals)];
}

/** `n`: angka, atau teks baku "1234.5" seperti yang tersimpan di /V. */
function formatNumber(n, f) {
  const sep = SEPARATORS[f.separatorStyle] || SEPARATORS[0];
  const text = typeof n === 'number' ? numberToText(n) : n;
  const [int, dec] = roundDecimal(shiftDecimal(text.replace('-', ''), f.type === 'percent' ? 2 : 0), f.decimals);
  const grouped = sep.group ? int.replace(/\B(?=(\d{3})+$)/g, sep.group) : int;
  let s = dec ? `${grouped}${sep.decimal}${dec}` : grouped;
  const negative = text.startsWith('-') && /[1-9]/.test(s);
  if (f.type === 'percent') s = `${s}%`;
  else if (f.currency) s = f.currencyPosition === 'after' ? `${s}${f.currency}` : `${f.currency}${s}`;
  if (!negative || f.negative === 'red') return s;
  return f.negative?.startsWith('parens') ? `(${s})` : `-${s}`;
}

/**
 * Teks angka → bentuk baku "1234.5" (yang disimpan di /V) tanpa lewat float supaya digit panjang utuh.
 * Titik dan koma dibaca sesuai format kolom: "1.500" di kolom berformat Indonesia adalah seribu lima ratus.
 */
function parseNumberText(input, f) {
  let s = String(input ?? '').trim();
  if (f.currency) s = s.split(f.currency.trim()).join('');
  s = s.replace(/rp\.?/i, '').replace(/[\s\u00a0%]/g, '');
  let negative = false;
  const paren = /^\((.*)\)$/.exec(s);
  if (paren) {
    negative = true;
    s = paren[1];
  }
  if (/^[+-]/.test(s)) {
    negative = negative !== (s[0] === '-');
    s = s.slice(1);
  }
  // Gaya lain hanya dicoba bila isian tidak sah menurut gaya kolomnya, mis. "1,234.56" di kolom Indonesia.
  const id = ['.', ','];
  const en = [',', '.'];
  const ways = { 0: [en, id], 1: [en, id], 4: [["'", '.'], en, id] }[f.separatorStyle] || [id, en];
  for (const [group, decimal] of ways) {
    const m = new RegExp(`^(\\d{1,3}(?:\\${group}\\d{3})+|\\d*)(?:\\${decimal}(\\d*))?$`).exec(s);
    if (!m || !(m[1] || m[2])) continue;
    const n = shiftDecimal(`${m[1].split(group).join('')}.${m[2] || ''}`, 0);
    return negative && /[1-9]/.test(n) ? `-${n}` : n;
  }
  return null;
}

const CANONICAL_NUMBER = /^-?(\d+\.?\d*|\.\d+)$/;

const MONTHS = {
  id: ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};
const DAYS = {
  id: ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'],
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
};
const MONTH_ALIASES = { agt: 7, ags: 7, agst: 7, nop: 10, nopember: 10, peb: 1, pebruari: 1 };
const DATE_TOKEN = /\\.|mmmm|mmm|mm|m|dddd|ddd|dd|d|yyyy|yy|HH|H|hh|h|MM|M|ss|s|tt|t/g;

const dayName = (d) => DAYS.id[new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay()];

function formatDate(d, pattern) {
  const two = (n) => String(n).padStart(2, '0');
  const h12 = d.h % 12 || 12;
  const map = {
    mmmm: () => MONTHS.id[d.m - 1], mmm: () => MONTHS.id[d.m - 1].slice(0, 3), mm: () => two(d.m), m: () => String(d.m),
    dddd: () => dayName(d), ddd: () => dayName(d).slice(0, 3),
    dd: () => two(d.d), d: () => String(d.d), yyyy: () => String(d.y).padStart(4, '0'), yy: () => two(d.y % 100),
    HH: () => two(d.h), H: () => String(d.h), hh: () => two(h12), h: () => String(h12), MM: () => two(d.min), M: () => String(d.min),
    ss: () => two(d.s), s: () => String(d.s), tt: () => (d.h < 12 ? 'am' : 'pm'), t: () => (d.h < 12 ? 'a' : 'p'),
  };
  return pattern.replace(DATE_TOKEN, (t) => (t[0] === '\\' ? t[1] : map[t]()));
}

const isDateValue = (v) => Boolean(v) && typeof v === 'object' && Number.isInteger(v.y) && Number.isInteger(v.m) && Number.isInteger(v.d);

/** Urutan kata di daftar nama bulan/hari (Indonesia atau Inggris, boleh disingkat minimal 3 huruf), atau -1. */
const indexOfName = (names, word) =>
  word.length < 3 ? -1 : [names.id, names.en].map((list) => list.findIndex((x) => x.toLowerCase().startsWith(word))).find((i) => i >= 0) ?? -1;

/**
 * Tanggal ketikan pengguna → { y, m, d, h, min, s }. Menerima ISO (2026-12-31) dan urutan sesuai format
 * kolom. Teks yang mengandung bagian tak dikenal menghasilkan null; menebaknya bisa menyimpan tanggal yang salah.
 */
function parseDateText(input, pattern) {
  if (isDateValue(input)) return input;
  const s = String(input ?? '').trim();
  const make = (y, m, d, h = 0, min = 0, sec = 0) => {
    const t = new Date(Date.UTC(y, m - 1, d));
    if (y < 1 || t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d || h > 23 || min > 59 || sec > 59) return null;
    return { y, m, d, h, min, s: sec };
  };
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/i.exec(s);
  if (iso) {
    const written = make(...iso.slice(1, 7).map((v) => Number(v || 0)));
    const local = new Date(s);
    // Tengah malam UTC hampir selalu berarti "tanggal saja"; jam lain berzona waktu dibaca menurut jam komputer ini.
    const dateOnly = written && !/[hH]/.test(pattern) && !written.h && !written.min;
    if (!written || !iso[7] || dateOnly || Number.isNaN(local.getTime())) return written;
    return make(local.getFullYear(), local.getMonth() + 1, local.getDate(), local.getHours(), local.getMinutes(), local.getSeconds());
  }

  const order = [...new Set((pattern.match(/\\.|m+|d+|y+/g) || []).filter((t) => t[0] !== '\\' && !/^d{3,}$/.test(t)).map((t) => t[0]))];
  const time = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m?)?/i.exec(s);
  const parts = (time ? s.replace(time[0], ' ') : s).match(/\d+|[A-Za-z]+/g) || [];
  const got = {};
  let queue = [...order];
  for (const p of parts) {
    if (/^\d+$/.test(p)) {
      const key = queue.shift();
      if (!key || !(key === 'y' ? [2, 4] : [1, 2]).includes(p.length)) return null;
      got[key] = { n: Number(p), len: p.length };
      continue;
    }
    const low = p.toLowerCase();
    const month = MONTH_ALIASES[low] ?? indexOfName(MONTHS, low);
    if (month >= 0 && queue.includes('m')) {
      got.m = { n: month + 1, len: 2 };
      queue = queue.filter((k) => k !== 'm');
    } else if (indexOfName(DAYS, low) < 0) {
      return null;
    }
  }
  if (queue.length) return null;
  let y = got.y ? got.y.n : new Date().getFullYear();
  if (got.y && got.y.len <= 2) y += y < 50 ? 2000 : 1900;
  let h = time ? Number(time[1]) : 0;
  if (time?.[4]) h = (h % 12) + (/^p/i.test(time[4]) ? 12 : 0);
  return make(y, got.m ? got.m.n : 1, got.d ? got.d.n : 1, h, time ? Number(time[2]) : 0, time?.[3] ? Number(time[3]) : 0);
}

function formatSpecial(text, style) {
  const d = text.replace(/\D/g, '');
  if (style === 0 && d.length === 5) return d;
  if (style === 1 && d.length === 9) return `${d.slice(0, 5)}-${d.slice(5)}`;
  if (style === 2 && d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  if (style === 2 && d.length === 7) return `${d.slice(0, 3)}-${d.slice(3)}`;
  if (style === 3 && d.length === 9) return `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}`;
  return text;
}

/** Teks yang tampil di kotak untuk nilai /V tertentu. */
function displayText(raw, format) {
  if (!raw || !format) return raw;
  if (format.type === 'number' || format.type === 'percent') {
    const canonical = CANONICAL_NUMBER.test(raw) ? raw : parseNumberText(raw, format);
    return canonical === null ? raw : formatNumber(canonical, format);
  }
  if (format.type === 'date') {
    const d = parseDateText(raw, format.pattern);
    return d ? formatDate(d, format.pattern) : raw;
  }
  if (format.type === 'special') return formatSpecial(raw, format.style);
  return raw;
}

/**
 * Bentuk yang aman diedit lalu dikirim balik. Angka baku "1.125" harus tampil "1,125" di kolom berformat
 * Indonesia; kalau tidak, menyimpan ulang tanpa perubahan akan menjadikannya 1125.
 */
function editText(raw, format) {
  if ((format?.type === 'number' || format?.type === 'percent') && CANONICAL_NUMBER.test(raw)) {
    return raw.replace('.', SEPARATORS[format.separatorStyle].decimal);
  }
  return raw.replace(/\r\n?/g, '\n');
}

// ============================================================================
// 4. GAYA WIDGET
// ============================================================================
const STANDARD_FONTS = {
  Helv: 'Helvetica', HeBo: 'Helvetica-Bold', HeOb: 'Helvetica-Oblique', HeBO: 'Helvetica-BoldOblique',
  TiRo: 'Times-Roman', TiBo: 'Times-Bold', TiIt: 'Times-Italic', TiBI: 'Times-BoldItalic',
  Cour: 'Courier', CoBo: 'Courier-Bold', CoOb: 'Courier-Oblique', CoBO: 'Courier-BoldOblique',
  ZaDb: 'ZapfDingbats', Symb: 'Symbol',
};

/** Keluarga standar yang selalu bisa ditampilkan pembaca PDF tanpa font tertanam. */
function standardFamily(baseFont) {
  const s = String(baseFont || '').replace(/[\s,_-]/g, '').toLowerCase();
  if (/^(helvetica|arial)(mt)?(bold|italic|oblique|bolditalic|boldoblique|regular)*(mt)?$/.test(s)) return 'Helvetica';
  if (/^(times|timesroman|timesnewroman|timesnewromanps)(mt)?(bold|italic|bolditalic|regular)*(mt)?$/.test(s)) return 'Times Roman';
  if (/^(courier|couriernew|couriernewps)(mt)?(bold|italic|oblique|bolditalic|boldoblique|regular)*(mt)?$/.test(s)) return 'Courier';
  if (/^(zapfdingbats|symbol)$/.test(s)) return 'Symbol';
  return null;
}

function parseDefaultAppearance(da) {
  const out = { font: '', size: 0, color: [0] };
  const stack = [];
  for (const t of String(da || '').match(/\/[^\s/()<>[\]{}%]*|[-+]?[\d.]+|[A-Za-z*'"]+/g) || []) {
    if (/^[/\d.+-]/.test(t)) {
      stack.push(t);
      continue;
    }
    if (t === 'Tf' && stack.length >= 2) {
      out.size = Math.abs(core.finiteOr(stack[stack.length - 1], 0));
      out.font = stack[stack.length - 2].slice(1).replace(/#([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
    } else if (t === 'g' || t === 'rg' || t === 'k') {
      const c = stack.slice(-{ g: 1, rg: 3, k: 4 }[t]).map(Number);
      if (c.length && c.every(Number.isFinite)) out.color = c;
    }
    stack.length = 0;
  }
  return out;
}

const escapeName = (s) => s.replace(/[^A-Za-z0-9_.,+-]/g, (c) => [...Buffer.from(c, 'utf8')].map((b) => `#${b.toString(16).padStart(2, '0')}`).join(''));

const COLOR_OPS = { 1: ['g', 'G'], 3: ['rg', 'RG'], 4: ['k', 'K'] };
const colorOps = (c, stroke = false) => (c && COLOR_OPS[c.length] ? `${c.map(num).join(' ')} ${COLOR_OPS[c.length][stroke ? 1 : 0]}` : '');
const toRgb = (c) => core.hexToRgb01(core.rgb01ToHex(c));

const buildDefaultAppearance = ({ font, size, color }) => `/${escapeName(font)} ${num(size)} Tf ${colorOps(color)}`;

const BORDER_STYLES = { S: 'solid', D: 'dashed', B: 'beveled', I: 'inset', U: 'underline' };
const ALIGNMENTS = ['left', 'center', 'right'];

/** Semua yang memengaruhi gambar sebuah widget, dibaca dari kamusnya. */
function readStyle(pdfDoc, widget) {
  const form = getForm(pdfDoc);
  const [x0, y0, x1, y1] = rectOf(widget.get('Rect'));
  let rotation = intOf(widget.get('MK', 'R'), null);
  if (rotation === null) {
    // Pembuat formulir lain kadang hanya memutar lewat matriks tampilannya.
    const m = numbersOf(widget.get('AP', 'N', 'Matrix'));
    rotation = m.length === 6 ? Math.round((Math.atan2(m[1], m[0]) * 180) / Math.PI / 90) * 90 : 0;
  }
  rotation = ((rotation % 360) + 360) % 360;
  const borderArray = numbersOf(widget.get('Border'));
  const borderWidth = numOf(widget.get('BS', 'W'), borderArray.length >= 3 ? borderArray[2] : 1);
  const da = textOf(widget.getInheritable('DA')) || textOf(form.get('DA')) || '/Helv 0 Tf 0 g';
  const color = (key) => {
    const c = numbersOf(widget.get('MK', key));
    return COLOR_OPS[c.length] ? c : null;
  };
  const w = x1 - x0;
  const h = y1 - y0;
  return {
    rect: [x0, y0, x1, y1],
    rotation,
    w: rotation % 180 ? h : w,
    h: rotation % 180 ? w : h,
    matrix: { 0: [1, 0, 0, 1, 0, 0], 90: [0, 1, -1, 0, w, 0], 180: [-1, 0, 0, -1, w, h], 270: [0, -1, 1, 0, 0, h] }[rotation] || [1, 0, 0, 1, 0, 0],
    borderWidth: Math.max(0, borderWidth),
    borderStyle: BORDER_STYLES[nameOf(widget.get('BS', 'S'))] || 'solid',
    dash: numbersOf(widget.get('BS', 'D')),
    borderColor: color('BC'),
    backgroundColor: color('BG'),
    caption: textOf(widget.get('MK', 'CA')),
    align: core.clamp(intOf(widget.getInheritable('Q'), intOf(form.get('Q'), 0)), 0, 2),
    da: parseDefaultAppearance(da),
  };
}

const MARKS = { check: '4', circle: 'l', cross: '8', diamond: 'u', square: 'n', star: 'H' };
const markName = (caption, type) => Object.keys(MARKS).find((k) => MARKS[k] === caption) || (type === 'radio' ? 'circle' : 'check');

// ============================================================================
// 5. STUDIO: PENYUSUN TEKS & TAMPILAN (APPEARANCE STREAM)
// ============================================================================
const KAPPA = 0.5523;
const ellipse = (cx, cy, rx, ry) => {
  const p = (x, y) => `${num(cx + x * rx)} ${num(cy + y * ry)}`;
  const k = KAPPA;
  return `${p(1, 0)} m ${p(1, k)} ${p(k, 1)} ${p(0, 1)} c ${p(-k, 1)} ${p(-1, k)} ${p(-1, 0)} c ${p(-1, -k)} ${p(-k, -1)} ${p(0, -1)} c ${p(k, -1)} ${p(1, -k)} ${p(1, 0)} c h`;
};
const polygon = (pts) => `${pts.map(([x, y], i) => `${num(x)} ${num(y)} ${i ? 'l' : 'm'}`).join(' ')} h`;

const FONT_METRICS = {
  Helvetica: { cap: 0.718, asc: 0.92, desc: 0.21, lead: 1.156 },
  'Times Roman': { cap: 0.662, asc: 0.9, desc: 0.217, lead: 1.15 },
  Courier: { cap: 0.571, asc: 0.85, desc: 0.25, lead: 1.13 },
};
/** Arab, Ibrani, Devanagari, Jawa, Bali, Sunda, dan kerabatnya: urutan atau bentuk hurufnya bergantung pada huruf sebelahnya. */
const JOINED_SCRIPTS = /[\u0590-\u0dff\u0f00-\u109f\u1780-\u17ff\u1a00-\u1a1f\u1b00-\u1bff\ua930-\ua9df\ufb1d-\ufdff\ufe70-\ufefc]/;
const DEFAULT_METRICS = { cap: 0.7, asc: 0.93, desc: 0.24, lead: 1.2 };

/**
 * Menggambar tampilan widget. Huruf yang tersedia di font formulir (DR) dipakai langsung supaya kolom
 * tetap bisa diedit di pembaca lain; huruf lain ditanam sebagai subset kecil dari font Windows. Subset
 * dibuat di dokumen sementara karena pdfDoc.subsetFonts() ikut menulis ulang font milik dokumen asli.
 */
class Studio {
  constructor(mupdf, pdfDoc) {
    this.mupdf = mupdf;
    this.pdfDoc = pdfDoc;
    this.faces = new Map();
    this.widths = new Map();
    this.pending = [];
    this.overflowing = new Set();
    this.missing = new Set(); // huruf yang tidak ada di font mana pun
    this.unshaped = new Set(); // kolom berisi aksara yang hurufnya harus disambung
    this.dry = false; // true: hanya mengukur apakah isinya muat (dengan kelonggaran), tanpa mengubah dokumen
    this.scratch = null;
    this.painter = null;
  }

  ink() {
    if (!this.painter) {
      this.scratch = new this.mupdf.PDFDocument();
      this.painter = core.createTextPainter(this.mupdf, this.scratch);
    }
    return this.painter;
  }

  // --- font --------------------------------------------------------------
  /** Font standar di /DR dengan nama baku Acrobat (Helv, ZaDb, …). */
  standardFont(resName) {
    const fonts = subDict(this.pdfDoc, subDict(this.pdfDoc, getForm(this.pdfDoc), 'DR'), 'Font');
    if (fonts.get(resName).isDictionary()) return resName;
    const dict = this.pdfDoc.newDictionary();
    dict.put('Type', this.pdfDoc.newName('Font'));
    dict.put('Subtype', this.pdfDoc.newName('Type1'));
    dict.put('BaseFont', this.pdfDoc.newName(STANDARD_FONTS[resName] || 'Helvetica'));
    dict.put('Name', this.pdfDoc.newName(resName));
    // Font simbol memakai encoding bawaannya; WinAnsi membuat tanda centang hilang di Acrobat.
    if (!/^(ZaDb|Symb)$/.test(resName)) dict.put('Encoding', this.pdfDoc.newName('WinAnsiEncoding'));
    fonts.put(resName, this.pdfDoc.addObject(dict));
    return resName;
  }

  /** Daftarkan font pilihan pengguna ke /DR dan kembalikan nama resource untuk /DA. */
  formFont(family, bold, italic) {
    const desc = fontCatalog.resolveFontDescriptor(family || 'Helvetica', bold, italic);
    if (desc.kind !== 'truetype') {
      return this.standardFont(Object.keys(STANDARD_FONTS).find((k) => STANDARD_FONTS[k] === desc.pdfFontName) || 'Helv');
    }
    const style = `${desc.syntheticBold ? 'Bold' : ''}${desc.syntheticItalic ? 'Italic' : ''}`;
    const baseFont = `${desc.postScript || desc.family}${style ? `,${style}` : ''}`.replace(/\s+/g, '');
    const fonts = subDict(this.pdfDoc, subDict(this.pdfDoc, getForm(this.pdfDoc), 'DR'), 'Font');
    let resName = baseFont.replace(/[^A-Za-z0-9-]/g, '') || 'Huruf';
    for (let n = 2; fonts.get(resName).isDictionary(); n++) {
      if (nameOf(fonts.get(resName, 'BaseFont')) === baseFont) return resName;
      resName = `${resName.replace(/_\d+$/, '')}_${n}`;
    }
    // Lebar huruf diambil dari file font, tetapi file itu sendiri tidak ditanam di /DR (bisa puluhan MB).
    const scratch = new this.mupdf.PDFDocument();
    let font = null;
    try {
      font = new this.mupdf.Font(desc.postScript || desc.family, fs.readFileSync(desc.filePath), desc.subfontIndex || 0);
      const ref = scratch.addSimpleFont(font, 'Latin');
      const fd = ref.get('FontDescriptor');
      ['FontFile', 'FontFile2', 'FontFile3'].forEach((k) => fd.delete(k));
      ref.put('BaseFont', scratch.newName(baseFont));
      fd.put('FontName', scratch.newName(baseFont));
      fonts.put(resName, this.pdfDoc.graftObject(ref));
    } finally {
      core.destroyQuietly(font, scratch);
    }
    return resName;
  }

  /** Huruf yang tersedia di font sederhana: Map karakter → { code, width }. */
  probeFont(fontRef) {
    const scratch = new this.mupdf.PDFDocument();
    let page = null;
    let device = null;
    try {
      const ops = [];
      for (let c = 0; c < 256; c++) {
        const h = c.toString(16).padStart(2, '0');
        ops.push(`BT /F 10 Tf 1 0 0 1 ${c * 100} 10 Tm <${h}${h}> Tj ET`);
      }
      const fonts = scratch.newDictionary();
      fonts.put('F', scratch.graftObject(fontRef));
      const res = scratch.newDictionary();
      res.put('Font', fonts);
      scratch.insertPage(-1, scratch.addPage([0, 0, 25700, 30], 0, res, ops.join('\n')));
      const seen = new Map();
      device = new this.mupdf.Device({
        fillText: (text) =>
          text.walk({
            showGlyph: (_font, trm, gid, uni) => {
              const code = Math.floor((trm[4] + 0.5) / 100);
              const e = seen.get(code);
              if (!e) seen.set(code, { x: trm[4], gid, uni });
              else if (e.width === undefined) e.width = (trm[4] - e.x) / 10;
            },
          }),
      });
      page = scratch.loadPage(0);
      page.run(device, this.mupdf.Matrix.identity);
      device.close();
      const codes = new Map();
      for (const [code, e] of seen) {
        if (e.gid <= 0 || e.uni < 0x20 || e.uni === 0xfffd || !(e.width > 0)) continue;
        const ch = String.fromCodePoint(e.uni);
        if (!codes.has(ch)) codes.set(ch, { code, width: e.width });
      }
      return codes;
    } catch {
      return new Map();
    } finally {
      core.destroyQuietly(page, device, scratch);
    }
  }

  /** Font untuk nama resource di /DA sebuah widget. */
  face(widget, resName) {
    const dr = getForm(this.pdfDoc).get('DR', 'Font');
    let ref = dr.get(resName);
    if (!ref.isDictionary()) ref = widget.get('AP', 'N', 'Resources', 'Font', resName);
    let name = resName;
    if (!ref.isDictionary()) {
      name = this.standardFont(STANDARD_FONTS[resName] ? resName : 'Helv');
      ref = getForm(this.pdfDoc).get('DR', 'Font', name);
    }
    if (!ref.isIndirect()) {
      ref = this.pdfDoc.addObject(ref);
      if (dr.isDictionary()) dr.put(name, ref);
    }
    const key = keyOf(ref);
    if (this.faces.has(key)) return { ...this.faces.get(key), resName: name };

    const rawBase = nameOf(ref.get('BaseFont')) || resName;
    const base = fontCatalog.stripPdfSubsetPrefix(rawBase);
    const std = standardFamily(base);
    const flags = intOf(ref.get('FontDescriptor', 'Flags'), 0);
    const match = std ? null : fontCatalog.matchPdfFontToCatalog(base, { mono: Boolean(flags & 1), serif: Boolean(flags & 2) });
    const embedded = ['FontFile', 'FontFile2', 'FontFile3'].some((k) => ref.get('FontDescriptor', k).isStream());
    const simple = /^(Type1|MMType1|TrueType)$/.test(nameOf(ref.get('Subtype')));
    // Font subset hanya memuat huruf yang dulu dipakai, jadi tidak aman untuk isian baru.
    const direct = simple && rawBase === base && (std || embedded || !match.matchedExact);
    const face = {
      key,
      ref,
      codes: direct ? this.probeFont(ref) : new Map(),
      family: std && std !== 'Symbol' ? std : match ? match.fontFamily : 'Helvetica',
      bold: /bold|black|heavy/i.test(base),
      italic: /italic|oblique/i.test(base),
      metrics: FONT_METRICS[std] || DEFAULT_METRICS,
    };
    this.faces.set(key, face);
    return { ...face, resName: name };
  }

  style(face, size) {
    return { family: face.family, bold: face.bold, italic: face.italic, size };
  }

  charWidth(face, ch) {
    const direct = face.codes.get(ch);
    if (direct) return direct.width;
    const key = `${face.key}|${ch}`;
    let w = this.widths.get(key);
    if (w === undefined) {
      const line = this.ink().layout(ch, this.style(face, 100));
      w = line.width / 100;
      this.widths.set(key, w);
      const run = line.runs[0];
      if (run && (run.face.builtin ? core.winAnsiLiteral(ch) === '(?)' : !run.face.font.encodeCharacter(ch.codePointAt(0)))) this.missing.add(ch);
    }
    return w;
  }

  measure(face, text, size = 1) {
    let w = 0;
    for (const ch of text) w += this.charWidth(face, ch);
    return w * size;
  }

  /** Pecah teks agar muat di `maxWidth` (satuan font ukuran 1 bila size = 1). */
  wrap(face, text, size, maxWidth) {
    const lines = [];
    for (const para of text.split(/\r\n|\r|\n/)) {
      let line = '';
      let width = 0;
      for (const word of para.split(/(\s+)/)) {
        if (!word) continue;
        const w = this.measure(face, word, size);
        if (width + w <= maxWidth || (/^\s+$/.test(word) && line)) {
          line += word;
          width += w;
          continue;
        }
        if (line.trim()) lines.push(line.trimEnd());
        line = '';
        width = 0;
        for (const ch of word.trimStart()) {
          const cw = this.charWidth(face, ch) * size;
          if (line && width + cw > maxWidth) {
            lines.push(line);
            line = '';
            width = 0;
          }
          line += ch;
          width += cw;
        }
      }
      lines.push(line.trimEnd());
    }
    return lines;
  }

  /** Potongan gambar untuk satu baris teks; string = operator jadi, objek = menunggu font tertanam. */
  textParts(face, text, size, x, y, color) {
    const parts = [];
    let run = null;
    const close = () => {
      if (!run) return;
      if (run.codes) {
        parts.push(`BT ${colorOps(color)} /${escapeName(face.resName)} ${num(size)} Tf 1 0 0 1 ${num(run.x)} ${num(y)} Tm <${run.codes}> Tj ET`);
      } else {
        parts.push({ line: this.ink().layout(run.text, this.style(face, size)), x: run.x, y, color: toRgb(color) });
      }
      run = null;
    };
    let cx = x;
    for (const ch of text) {
      const direct = face.codes.get(ch);
      if (run && Boolean(run.codes) !== Boolean(direct)) close();
      if (!run) run = { x: cx, codes: '', text: '' };
      if (direct) run.codes += direct.code.toString(16).padStart(2, '0');
      else run.text += ch;
      cx += this.charWidth(face, ch) * size;
    }
    close();
    return parts;
  }

  // --- tampilan ----------------------------------------------------------
  /** Buat Form XObject lalu panggil `done(ref)`. Yang butuh font tertanam ditunda sampai flush(). */
  addForm(style, parts, faces, done) {
    if (this.dry) return;
    const job = { style, parts, faces, done };
    if (parts.some((p) => typeof p !== 'string')) {
      this.pending.push(job);
      return;
    }
    const pdfDoc = this.pdfDoc;
    const dict = this.formDict(pdfDoc, style);
    dict.put('Resources', pdfDoc.newDictionary());
    const ref = pdfDoc.addStream(parts.join('\n'), dict);
    this.linkFonts(ref, faces);
    done(ref);
  }

  formDict(pdfDoc, style) {
    const dict = pdfDoc.newDictionary();
    dict.put('Type', pdfDoc.newName('XObject'));
    dict.put('Subtype', pdfDoc.newName('Form'));
    dict.put('FormType', 1);
    dict.put('BBox', toArray(pdfDoc, [0, 0, +style.w.toFixed(3), +style.h.toFixed(3)]));
    dict.put('Matrix', toArray(pdfDoc, style.matrix.map((v) => +v.toFixed(3))));
    return dict;
  }

  linkFonts(ref, faces) {
    const used = faces.filter((f) => f.codes.size > 0);
    if (!used.length) return;
    const fonts = subDict(this.pdfDoc, ref.get('Resources'), 'Font');
    for (const f of used) fonts.put(f.resName, f.ref);
  }

  /** Selesaikan semua tampilan yang butuh font tertanam, sekaligus, supaya font dipakai bersama. */
  flush() {
    const jobs = this.pending;
    this.pending = [];
    if (!jobs.length) return;
    const doc = this.scratch;
    const painter = this.painter;
    let map = null;
    try {
      const xobjects = doc.newDictionary();
      const used = new Map();
      const refs = jobs.map((job, i) => {
        const dict = this.formDict(doc, job.style);
        dict.put('Resources', doc.newDictionary());
        const ref = doc.addStream('', dict);
        const ops = job.parts.map((p) => {
          if (typeof p === 'string') return p;
          const s = painter.ops(ref, p.line, p);
          for (const run of p.line.runs) {
            if (run.face.builtin) continue;
            if (!used.has(run.face)) used.set(run.face, new Map());
            for (const ch of run.text) used.get(run.face).set(run.face.font.encodeCharacter(ch.codePointAt(0)), ch);
          }
          return s;
        });
        ref.writeStream(ops.join('\n'));
        xobjects.put(`X${i}`, ref);
        return ref;
      });
      const res = doc.newDictionary();
      res.put('XObject', xobjects);
      doc.insertPage(-1, doc.addPage([0, 0, 1000, 1000], 0, res, jobs.map((_j, i) => `/X${i} Do`).join('\n')));
      if (used.size) {
        doc.subsetFonts();
        for (const [face, glyphs] of used) slimFont(doc, face, glyphs);
      }
      map = this.pdfDoc.newGraftMap();
      jobs.forEach((job, i) => {
        const ref = map.graftObject(refs[i]);
        this.linkFonts(ref, job.faces);
        job.done(ref);
      });
    } finally {
      core.destroyQuietly(map);
      this.dropInk();
    }
  }

  dropInk() {
    this.painter?.destroy();
    core.destroyQuietly(this.scratch);
    this.painter = null;
    this.scratch = null;
  }

  destroy() {
    this.pending = [];
    this.dropInk();
  }
}

/** Buang tabel lebar dan ToUnicode untuk huruf yang tidak dipakai; MuPDF menulisnya untuk seluruh font. */
function slimFont(doc, face, glyphs) {
  const hex = (n) => n.toString(16).padStart(4, '0');
  const utf16 = (ch) => Array.from({ length: ch.length }, (_, i) => hex(ch.charCodeAt(i))).join('');
  const entries = [...glyphs].filter(([gid]) => gid > 0).sort((a, b) => a[0] - b[0]);
  const blocks = [];
  for (let i = 0; i < entries.length; i += 100) {
    const part = entries.slice(i, i + 100);
    blocks.push(`${part.length} beginbfchar\n${part.map(([gid, ch]) => `<${hex(gid)}> <${utf16(ch)}>`).join('\n')}\nendbfchar`);
  }
  face.ref.get('ToUnicode').writeStream(
    `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo <</Registry(Adobe)/Ordering(UCS)/Supplement 0>> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`
  );
  const widths = doc.newArray();
  for (const [gid] of entries) {
    widths.push(gid);
    widths.push(toArray(doc, [Math.round(face.font.advanceGlyph(gid, 0) * 1000)]));
  }
  face.ref.get('DescendantFonts', 0).put('W', widths);
}

/** Latar dan bingkai sebuah widget. `round` untuk radio berbentuk lingkaran. */
function frameOps(s, round = false) {
  const out = [];
  const { w, h, borderWidth: b } = s;
  const r = Math.min(w, h) / 2;
  const shape = (inset) => (round ? ellipse(w / 2, h / 2, r - inset, r - inset) : `${num(inset)} ${num(inset)} ${num(w - 2 * inset)} ${num(h - 2 * inset)} re`);
  if (s.backgroundColor) out.push(`q ${colorOps(s.backgroundColor)} ${shape(round ? b / 2 : 0)} f Q`);
  if (b > 0 && !round && (s.borderStyle === 'beveled' || s.borderStyle === 'inset')) {
    const bg = toRgb(s.backgroundColor || [1]);
    const light = s.borderStyle === 'beveled' ? [1, 1, 1] : [0.5, 0.5, 0.5];
    const dark = s.borderStyle === 'beveled' ? bg.map((v) => v * 0.6) : [0.75, 0.75, 0.75];
    const o = s.borderColor ? b : 0;
    const i = o + b;
    out.push(
      `q ${colorOps(light)} ${polygon([[o, o], [o, h - o], [w - o, h - o], [w - i, h - i], [i, h - i], [i, i]])} f`,
      `${colorOps(dark)} ${polygon([[w - o, h - o], [w - o, o], [o, o], [i, i], [w - i, i], [w - i, h - i]])} f Q`
    );
  }
  if (b > 0 && s.borderColor) {
    const dash = s.borderStyle === 'dashed' ? `[${(s.dash.length ? s.dash : [3]).map(num).join(' ')}] 0 d ` : '';
    const line = s.borderStyle === 'underline' && !round ? `0 ${num(b / 2)} m ${num(w)} ${num(b / 2)} l` : shape(b / 2);
    out.push(`q ${colorOps(s.borderColor, true)} ${num(b)} w ${dash}${line} S Q`);
  }
  return out;
}

const innerInset = (s) => Math.max(1, s.borderWidth * (s.borderStyle === 'beveled' || s.borderStyle === 'inset' ? 2 : 1));

/** Ukuran font otomatis (0 di /DA) untuk satu baris: setinggi kotak, diperkecil bila teks terlalu panjang. */
function fitLine(studio, face, text, availW, availH) {
  const width = studio.measure(face, text);
  return core.clamp(Math.min(availH / face.metrics.lead, width > 0 ? availW / width : Infinity), 4, 200);
}

function baseline(face, size, h, inset) {
  const y = (h - face.metrics.cap * size) / 2;
  const low = inset + face.metrics.desc * size;
  return y < low && low + face.metrics.cap * size <= h - inset ? low : y;
}

const alignX = (align, w, pad, width) => (align === 2 ? w - pad - width : align === 1 ? (w - width) / 2 : pad);

function drawTextBox(studio, widget, s, text, { multiline = false, combCells = 0, owner = '' }) {
  const face = studio.face(widget, s.da.font || 'Helv');
  const inset = innerInset(s);
  const pad = Math.max(2, 2 * inset);
  const availW = Math.max(1, s.w - 2 * pad);
  const parts = frameOps(s);
  const clean = text.replace(/\t/g, '    ').normalize('NFC');
  if (JOINED_SCRIPTS.test(clean)) studio.unshaped.add(owner);
  if (combCells > 1 && s.borderColor && s.borderWidth > 0 && s.borderStyle !== 'underline') {
    const cell = s.w / combCells;
    const lines = Array.from({ length: combCells - 1 }, (_, i) => `${num(cell * (i + 1))} 0 m ${num(cell * (i + 1))} ${num(s.h)} l`);
    parts.push(`q ${colorOps(s.borderColor, true)} ${num(s.borderWidth)} w ${lines.join(' ')} S Q`);
  }
  parts.push('/Tx BMC');
  if (clean) {
    parts.push(`q ${num(inset)} ${num(inset)} ${num(Math.max(0, s.w - 2 * inset))} ${num(Math.max(0, s.h - 2 * inset))} re W n`);
    if (multiline) {
      let size = s.da.size || 12;
      let lines = studio.wrap(face, clean, size, availW);
      const tall = () => pad + (face.metrics.asc + face.metrics.desc) * size + (lines.length - 1) * face.metrics.lead * size;
      while (!s.da.size && size > 4 && tall() > s.h - inset) {
        size = Math.max(4, size - 0.5);
        lines = studio.wrap(face, clean, size, availW);
      }
      if (tall() > s.h + (studio.dry ? face.metrics.lead * size : 0.5)) studio.overflowing.add(owner);
      let y = s.h - pad - face.metrics.asc * size;
      for (const line of lines) {
        if (line && y > -size) parts.push(...studio.textParts(face, line, size, alignX(s.align, s.w, pad, studio.measure(face, line, size)), y, s.da.color));
        y -= face.metrics.lead * size;
      }
    } else if (combCells > 0) {
      const chars = [...clean.replace(/\n/g, ' ')];
      const cell = s.w / combCells;
      const widest = Math.max(...chars.map((ch) => studio.charWidth(face, ch)), 0.3);
      const size = s.da.size || core.clamp(Math.min((s.h - 2 * inset) / face.metrics.lead, (cell * 0.9) / widest), 4, 200);
      const first = s.align === 2 ? combCells - chars.length : s.align === 1 ? Math.floor((combCells - chars.length) / 2) : 0;
      if (chars.length > combCells) studio.overflowing.add(owner);
      const y = baseline(face, size, s.h, inset);
      chars.forEach((ch, i) => {
        const x = (first + i + 0.5) * cell - (studio.charWidth(face, ch) * size) / 2;
        parts.push(...studio.textParts(face, ch, size, x, y, s.da.color));
      });
    } else {
      const line = clean.replace(/\s*\n\s*/g, ' ');
      const size = s.da.size || fitLine(studio, face, line, availW, s.h - 2 * inset);
      const width = studio.measure(face, line, size);
      if (width > (s.w - 2 * inset) * (studio.dry ? 1.05 : 1) + 0.5) studio.overflowing.add(owner);
      // Teks yang lebih lebar dari kotaknya selalu mulai dari kiri supaya awal kalimat tetap terbaca.
      const x = width > availW ? pad : alignX(s.align, s.w, pad, width);
      parts.push(...studio.textParts(face, line, size, x, baseline(face, size, s.h, inset), s.da.color));
    }
    parts.push('Q');
  }
  parts.push('EMC');
  studio.addForm(s, parts, [face], (ref) => setNormalAppearance(studio.pdfDoc, widget, ref));
}

function drawListBox(studio, widget, s, field, node) {
  const face = studio.face(widget, s.da.font || 'Helv');
  const items = optionItemsOf(field);
  const picked = new Set(rawValuesOf(field, 'V', node));
  const inset = innerInset(s);
  const size = s.da.size || 12;
  const row = size * face.metrics.lead;
  const rows = Math.max(1, Math.floor((s.h - 2 * inset) / row));
  const firstPicked = items.findIndex((o) => picked.has(o.value));
  let top = core.clamp(intOf(inherited(field, 'TI'), 0), 0, Math.max(0, items.length - 1));
  if (firstPicked >= 0 && (firstPicked < top || firstPicked >= top + rows)) top = firstPicked;
  if (!studio.dry) field.nodes.forEach((n) => (top ? n.put('TI', top) : n.delete('TI')));
  if (items.some((o, i) => picked.has(o.value) && (i < top || i >= top + rows))) studio.overflowing.add(field.name);
  const parts = [...frameOps(s), '/Tx BMC', `q ${num(inset)} ${num(inset)} ${num(Math.max(0, s.w - 2 * inset))} ${num(Math.max(0, s.h - 2 * inset))} re W n`];
  let y = s.h - inset;
  for (const item of items.slice(top, top + rows + 1)) {
    if (picked.has(item.value)) parts.push(`q 0.6 0.757 0.855 rg ${num(inset)} ${num(y - row)} ${num(s.w - 2 * inset)} ${num(row)} re f Q`);
    const width = studio.measure(face, item.label, size);
    parts.push(...studio.textParts(face, item.label, size, width > s.w - 4 * inset ? 2 * inset : alignX(s.align, s.w, 2 * inset, width), y - face.metrics.asc * size, s.da.color));
    y -= row;
  }
  parts.push('Q', 'EMC');
  studio.addForm(s, parts, [face], (ref) => setNormalAppearance(studio.pdfDoc, widget, ref));
}

/** Tanda di dalam kotak centang/radio, digambar sebagai garis supaya tidak bergantung pada font simbol. */
function markOps(s, mark) {
  const side = Math.min(s.w, s.h);
  const pad = Math.max(innerInset(s) + side * 0.08, side * 0.16);
  const d = Math.max(1, side - 2 * pad);
  const ox = (s.w - d) / 2;
  const oy = (s.h - d) / 2;
  const at = (x, y) => [ox + x * d, oy + y * d];
  const pt = (x, y) => at(x, y).map(num).join(' ');
  const fill = colorOps(s.da.color);
  const stroke = `${colorOps(s.da.color, true)} ${num(d * 0.16)} w 1 J 1 j`;
  if (mark === 'check') return `q ${stroke} ${pt(0.08, 0.5)} m ${pt(0.38, 0.16)} l ${pt(0.94, 0.86)} l S Q`;
  if (mark === 'cross') return `q ${stroke} ${pt(0.12, 0.12)} m ${pt(0.88, 0.88)} l ${pt(0.12, 0.88)} m ${pt(0.88, 0.12)} l S Q`;
  if (mark === 'circle') return `q ${fill} ${ellipse(s.w / 2, s.h / 2, d * 0.34, d * 0.34)} f Q`;
  if (mark === 'square') return `q ${fill} ${polygon([at(0.14, 0.14), at(0.86, 0.14), at(0.86, 0.86), at(0.14, 0.86)])} f Q`;
  if (mark === 'diamond') return `q ${fill} ${polygon([at(0.5, 0.02), at(0.98, 0.5), at(0.5, 0.98), at(0.02, 0.5)])} f Q`;
  const star = Array.from({ length: 10 }, (_, i) => {
    const a = Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 ? 0.21 : 0.52;
    return at(0.5 + r * Math.cos(a), 0.5 + r * Math.sin(a));
  });
  return `q ${fill} ${polygon(star)} f Q`;
}

/** Tampilan "Off" dan satu keadaan aktif untuk kotak centang/radio. */
function drawToggle(studio, w, s, state) {
  const { pdfDoc } = studio;
  const mark = markName(s.caption, w.type);
  const round = w.type === 'radio' && mark === 'circle';
  const frame = frameOps(s, round);
  const states = pdfDoc.newDictionary();
  studio.addForm(s, frame.length ? frame : ['q Q'], [], (ref) => states.put('Off', ref));
  studio.addForm(s, [...frame, markOps(s, mark)], [], (ref) => states.put(state, ref));
  const ap = pdfDoc.newDictionary();
  ap.put('N', states);
  w.ref.put('AP', ap);
  if (!has(w.ref.get('AS'))) w.ref.put('AS', pdfDoc.newName(isChecked(w) ? state : 'Off'));
}

/** Tombol bergambar: gambarnya tidak bisa disusun ulang dari sifat widget, jadi tampilan lamanya dipertahankan. */
const hasIcon = (widget) => has(widget.get('MK', 'I')) && has(widget.get('AP', 'N'));

function drawButton(studio, widget, s) {
  if (hasIcon(widget)) return;
  const face = studio.face(widget, s.da.font || 'Helv');
  const inset = innerInset(s);
  const parts = frameOps(s);
  if (s.caption) {
    const size = s.da.size || Math.min(12, fitLine(studio, face, s.caption, Math.max(1, s.w - 4 * inset), s.h - 2 * inset));
    const x = Math.max(2 * inset, (s.w - studio.measure(face, s.caption, size)) / 2);
    parts.push(...studio.textParts(face, s.caption, size, x, baseline(face, size, s.h, inset), s.da.color));
  }
  studio.addForm(s, parts.length ? parts : ['q Q'], [face], (ref) => setNormalAppearance(studio.pdfDoc, widget, ref));
}

function setNormalAppearance(pdfDoc, widget, ref) {
  const ap = pdfDoc.newDictionary();
  ap.put('N', ref);
  widget.put('AP', ap);
}

/** Teks yang seharusnya tampil di kotak teks atau dropdown: label pilihan, serta angka dan tanggal menurut formatnya. */
function shownTextOf({ field, node }) {
  const raw = rawValuesOf(field, 'V', node);
  if (field.type === 'dropdown') {
    const [value = ''] = raw;
    return optionItemsOf(field).find((o) => o.value === value)?.label ?? displayText(value, formatOf(field));
  }
  const text = raw.join('\n');
  return flagsOf(field) & FF.PASSWORD ? '*'.repeat([...text].length) : displayText(text, formatOf(field));
}

/** Gambar ulang satu widget sesuai isi kamusnya saat ini. */
function drawWidget(studio, w) {
  const { field } = w;
  const s = readStyle(studio.pdfDoc, w.ref);
  if (s.w <= 0 || s.h <= 0) return;
  const ff = flagsOf(field);
  const owner = field.name;
  if (field.type === 'text') {
    const multiline = Boolean(ff & FF.MULTILINE);
    const max = maxLengthOf(field);
    const combCells = ff & FF.COMB && max > 0 && !multiline && !(ff & FF.PASSWORD) ? max : 0;
    if (/red/.test(formatOf(field)?.negative || '') && Number(rawValuesOf(field, 'V', w.node)[0]) < 0) s.da.color = [1, 0, 0];
    drawTextBox(studio, w.ref, s, shownTextOf(w), { multiline, combCells, owner });
  } else if (field.type === 'dropdown') {
    drawTextBox(studio, w.ref, s, shownTextOf(w), { owner });
  } else if (field.type === 'listbox') {
    drawListBox(studio, w.ref, s, field, w.node);
  } else if (field.type === 'checkbox' || field.type === 'radio') {
    drawToggle(studio, w, s, onStateOf(w.ref) || 'Yes');
  } else if (field.type === 'button') {
    drawButton(studio, w.ref, s);
  } else if (field.type === 'signature' && !has(inherited(field, 'V'))) {
    const parts = frameOps(s);
    studio.addForm(s, parts.length ? parts : ['q Q'], [], (ref) => setNormalAppearance(studio.pdfDoc, w.ref, ref));
  }
}

// ============================================================================
// 6. MEMBACA KOLOM
// ============================================================================
const NAMED_ACTIONS = { Print: 'print', NextPage: 'nextPage', PrevPage: 'prevPage', FirstPage: 'firstPage', LastPage: 'lastPage' };
const TAB_MODES = { R: 'row', C: 'column', S: 'structure' };
const tabModeOf = (pageRef) => TAB_MODES[nameOf(pageRef.get('Tabs'))] || 'annotation';

/** Nomor halaman sebuah tujuan: halaman langsung, nomor, atau nama. Null bila tujuannya tidak ada lagi. */
function destinationPage(pdfDoc, dest) {
  if (dest.isString() || dest.isName()) {
    const index = pdfDoc.resolveLink(`#nameddest=${encodeURIComponent(nameOf(dest) || textOf(dest))}`);
    return index >= 0 ? index : null;
  }
  const target = dest.isArray() ? dest.get(0) : null;
  if (!has(target)) return null;
  if (target.isNumber()) return intOf(target, 0);
  const total = pdfDoc.countPages();
  for (let i = 0; i < total; i++) if (keyOf(pdfDoc.findPage(i)) === keyOf(target)) return i;
  return null;
}

/** Aksi sebuah tombol. Skrip tidak pernah dijalankan; hanya skrip cetak/kosongkan yang paling umum dikenali. */
function actionOf(pdfDoc, widget) {
  let a = widget.get('A');
  if (!a.isDictionary()) a = widget.get('AA', 'U');
  if (!a.isDictionary()) return null;
  const kind = nameOf(a.get('S'));
  if (kind === 'ResetForm') {
    const fields = a.get('Fields');
    const names = [];
    if (fields.isArray()) for (let i = 0; i < fields.length; i++) names.push(fields.get(i).isString() ? fields.get(i).asString() : fullNameOf(fields.get(i)));
    return names.length ? { type: 'reset', fields: names, exclude: Boolean(intOf(a.get('Flags'), 0) & 1) } : { type: 'reset' };
  }
  if (kind === 'URI') return { type: 'url', uri: textOf(a.get('URI')) };
  if (kind === 'Named') return { type: NAMED_ACTIONS[nameOf(a.get('N'))] || 'other' };
  if (kind === 'GoTo') return { type: 'page', pageIndex: destinationPage(pdfDoc, a.get('D')) };
  if (kind === 'SubmitForm') return { type: 'submit', uri: textOf(a.get('F', 'F')) || textOf(a.get('F')) };
  if (kind === 'JavaScript') {
    const js = textOf(a.get('JS')).trim();
    if (/^(this\.)?print\([^;]*\);?$/.test(js)) return { type: 'print' };
    if (/^(this\.)?resetForm\(\s*\);?$/.test(js)) return { type: 'reset' };
    return { type: 'script' };
  }
  return { type: 'other' };
}

/** Keluarga font di balik nama resource /DA. */
function fontInfoOf(pdfDoc, widget, resName) {
  let dict = getForm(pdfDoc).get('DR', 'Font', resName);
  if (!dict.isDictionary()) dict = widget.get('AP', 'N', 'Resources', 'Font', resName);
  const base = fontCatalog.stripPdfSubsetPrefix((dict.isDictionary() && nameOf(dict.get('BaseFont'))) || STANDARD_FONTS[resName] || 'Helvetica');
  const std = standardFamily(base);
  const builtin = Object.values(STANDARD_FONTS).includes(base) && std !== 'Symbol';
  return {
    fontFamily: builtin ? std : fontCatalog.matchPdfFontToCatalog(base).fontFamily,
    bold: /bold|black|heavy/i.test(base),
    italic: /italic|oblique/i.test(base),
  };
}

/** Kerangka halaman yang tetap sah setelah halamannya dilepas dari memori. */
function pageFrame(mupdf, pdfDoc, pageIndex) {
  const page = pdfDoc.loadPage(pageIndex);
  try {
    const { width, height, cm, toUser, userRect } = core.getPageFrame(mupdf, page);
    return { width, height, cm, userRect, fromUser: mupdf.Matrix.invert(toUser), rotation: pageRotation(pdfDoc.findPage(pageIndex)) };
  } finally {
    core.destroyQuietly(page);
  }
}

/** /Rect → posisi 0..1 dari kiri-atas halaman yang tampil. */
function normRect(frame, rect) {
  const m = frame.fromUser;
  const at = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  const [ax, ay] = at(rect[0], rect[1]);
  const [bx, by] = at(rect[2], rect[3]);
  const round = (v) => +v.toFixed(6) + 0;
  return {
    xNorm: round(Math.min(ax, bx) / frame.width),
    yNorm: round(1 - Math.max(ay, by) / frame.height),
    wNorm: round(Math.abs(bx - ax) / frame.width),
    hNorm: round(Math.abs(by - ay) / frame.height),
  };
}

/** Nilai sebuah widget: `value` untuk diedit, `rawValue` seperti tersimpan, `displayValue` seperti tampil. */
function valueOf(w) {
  const { field } = w;
  const single = (v) => ({ value: v, rawValue: v, displayValue: v });
  if (field.type === 'text') {
    const raw = rawValuesOf(field, 'V', w.node).join('\n').replace(/\r\n?/g, '\n');
    const format = formatOf(field);
    return { value: editText(raw, format), rawValue: raw, displayValue: displayText(raw, format) };
  }
  if (field.type === 'dropdown' || field.type === 'listbox') {
    const items = optionItemsOf(field);
    const raw = rawValuesOf(field, 'V', w.node);
    const labels = raw.map((v) => items.find((o) => o.value === v)?.label ?? v);
    const multi = isMulti(field);
    return { value: multi ? labels : labels[0] ?? '', rawValue: multi ? raw : raw[0] ?? '', displayValue: labels.join(', ') };
  }
  if (isToggleType(field.type)) {
    const on = field.widgets.find(isChecked);
    if (on) return single(exportValueOf(on));
    // Anggota grup yang aktif bisa berada di halaman lain yang tidak ikut dibaca.
    const v = nameOf(w.node.getInheritable('V'));
    if (!v || v === 'Off') return single('');
    const opt = w.node.getInheritable('Opt');
    return single((opt.isArray() && /^\d+$/.test(v) && textOf(opt.get(Number(v)))) || v);
  }
  if (field.type === 'signature') {
    const v = w.node.getInheritable('V');
    return single(v.isDictionary() ? textOf(v.get('Name')) || 'Ditandatangani' : '');
  }
  return single('');
}

/** Semua sifat sebuah widget; kunci yang bisa diubah memakai nama yang sama dengan `edits`. */
function describeWidget(pdfDoc, frame, w) {
  const { field, ref } = w;
  const { type } = field;
  const ff = intOf(ref.getInheritable('Ff'), 0);
  const af = intOf(ref.get('F'), 0);
  const s = readStyle(pdfDoc, ref);
  const bit = (b) => Boolean(ff & b);
  const isText = type === 'text';
  const isChoice = type === 'dropdown' || type === 'listbox';
  const toggle = isToggleType(type);
  const format = formatOf(field);
  const items = isChoice ? optionItemsOf(field) : [];
  const dv = rawValuesOf(field, 'DV', w.node);
  const labelOf = (v) => items.find((o) => o.value === v)?.label ?? v;
  const initial = toggle && dv[0] && dv[0] !== 'Off' ? field.widgets.find((x) => onStateOf(x.ref) === dv[0]) : null;
  const hex = (c) => (c ? core.rgb01ToHex(c) : null);
  return {
    uid: uidOf(w),
    pageIndex: w.pageIndex,
    widgetIndex: w.widgetIndex,
    name: field.name,
    tooltip: textOf(ref.getInheritable('TU')),
    type,
    ...valueOf(w),
    defaultValue: isText ? editText(dv.join('\n'), format) : isMulti(field) ? dv.map(labelOf) : isChoice ? labelOf(dv[0] ?? '') : initial ? exportValueOf(initial) : '',
    checked: toggle && isChecked(w),
    exportValue: toggle ? exportValueOf(w) : '',
    optionItems: items,
    format,
    multiline: isText && bit(FF.MULTILINE),
    password: isText && bit(FF.PASSWORD),
    comb: isText && bit(FF.COMB) && maxLengthOf(field) > 0,
    maxLength: isText ? maxLengthOf(field) : 0,
    editable: type === 'dropdown' && bit(FF.EDIT),
    multiSelect: isMulti(field),
    sort: isChoice && bit(FF.SORT),
    readOnly: bit(FF.READ_ONLY),
    required: bit(FF.REQUIRED),
    noExport: bit(FF.NO_EXPORT),
    calculated: Boolean(scriptOf(field, 'C').trim()),
    calculation: calculationOf(field),
    hidden: Boolean(af & (AF.HIDDEN | AF.NO_VIEW)),
    visibility: af & AF.HIDDEN ? 'hidden' : af & AF.NO_VIEW ? (af & AF.PRINT ? 'print' : 'hidden') : af & AF.PRINT ? 'visible' : 'screen',
    locked: Boolean(af & AF.LOCKED),
    signed: type === 'signature' && has(w.node.getInheritable('V')),
    align: s.align,
    fontSize: s.da.size,
    ...(toggle || type === 'signature' ? {} : fontInfoOf(pdfDoc, ref, s.da.font || 'Helv')),
    textColor: hex(s.da.color),
    borderColor: hex(s.borderColor),
    backgroundColor: hex(s.backgroundColor),
    borderWidth: s.borderWidth,
    borderStyle: s.borderStyle,
    rotation: (s.rotation - frame.rotation + 360) % 360,
    ...(toggle ? { checkStyle: markName(s.caption, type) } : {}),
    ...(type === 'radio' ? { allowNone: !bit(FF.NO_TOGGLE_OFF) } : {}),
    ...(type === 'button' ? { caption: s.caption, action: actionOf(pdfDoc, ref) } : {}),
    ...normRect(frame, s.rect),
  };
}

/** Beri `tabIndex` (mulai 0) pada widget satu halaman menurut /Tabs, dan kembalikan mode urutannya. */
function assignTabOrder(pageRef, items) {
  const mode = tabModeOf(pageRef);
  let order = items;
  if (mode === 'row' || mode === 'column') {
    const [a, size, b] = mode === 'row' ? ['yNorm', 'hNorm', 'xNorm'] : ['xNorm', 'wNorm', 'yNorm'];
    const middle = (it) => it[a] + it[size] / 2;
    const lines = [];
    for (const it of [...items].sort((p, q) => middle(p) - middle(q))) {
      const line = lines[lines.length - 1];
      if (line && Math.abs(middle(it) - middle(line[0])) <= Math.min(it[size], line[0][size]) / 2) line.push(it);
      else lines.push([it]);
    }
    order = lines.flatMap((line) => line.sort((p, q) => p[b] - q[b]));
  }
  order.forEach((it, i) => (it.tabIndex = i));
  return mode;
}

/** True bila formulir juga menyimpan versi XFA statis. XFA dinamis ditolak karena halamannya tidak ada di file. */
function hasStaticXfa(pdfDoc) {
  const form = getForm(pdfDoc);
  if (!has(form.get('XFA'))) return false;
  const rendering = core.getCatalog(pdfDoc).get('NeedsRendering');
  const fields = form.get('Fields');
  if ((rendering.isBoolean() && rendering.asBoolean()) || !fields.isArray() || !fields.length) {
    throw new FormError(
      'Formulir ini memakai format XFA dinamis (Adobe LiveCycle) yang hanya bisa dibuka di Adobe Acrobat/Reader. Cetak ke PDF dari sana dulu, lalu olah hasilnya di sini.',
      'XFA_DYNAMIC'
    );
  }
  return true;
}

// ============================================================================
// 7. SKRIP HITUNG
// ============================================================================
/** Angka JavaScript → teks tanpa sisa pembulatan biner (0.1+0.2 → "0.3") dan tanpa notasi eksponen. */
function numberToText(n) {
  if (!Number.isFinite(n)) return '';
  if (Number.isInteger(n)) return Math.abs(n) < 1e21 ? String(n) : BigInt(n).toString();
  const s = String(Number(n.toPrecision(15)));
  return /e/i.test(s) ? n.toFixed(10).replace(/\.?0+$/, '') : s;
}

const stripComments = (js) => js.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (m) => (m[0] === '/' ? ' ' : m));

const SCRIPT_TOKEN =
  /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*|\.[A-Za-z_$][\w$]*)|([-+*/()=;,]))/y;

/**
 * Jalankan skrip hitung yang bentuknya dikenal: AFSimple_Calculate dan rentetan penugasan aritmetika
 * (`var a = this.getField("x").value; event.value = a * 2;`, juga keluaran "Simplified field notation").
 * Mengembalikan angka, '' bila hasilnya tidak terdefinisi, atau null bila skripnya di luar itu.
 *
 * @param {(name:string, deep:boolean) => number[]|null} read  nilai kolom; null bila kolomnya tidak ada
 */
function runCalculation(js, read) {
  const src = stripComments(js).trim();
  if (/^AFSimple_Calculate\s*\([\s\S]*\)\s*;?$/.test(src)) {
    const { args } = parseAfCall(src);
    const names = Array.isArray(args[1]) ? args[1] : String(args[1] || '').split(',').map((s) => s.trim());
    const values = [];
    for (const name of names) {
      const found = read(String(name), true);
      if (!found) return null;
      values.push(...found);
    }
    const op = String(args[0]).toUpperCase();
    if (!values.length) return op === 'PRD' ? 1 : 0;
    const total = values.reduce((a, b) => ({ SUM: a + b, AVG: a + b, PRD: a * b, MIN: Math.min(a, b), MAX: Math.max(a, b) })[op]);
    if (total === undefined) return null;
    return Math.round((op === 'AVG' ? total / values.length : total) * 1e6) / 1e6;
  }

  const tokens = [];
  SCRIPT_TOKEN.lastIndex = 0;
  while (SCRIPT_TOKEN.lastIndex < src.length) {
    const m = SCRIPT_TOKEN.exec(src);
    if (!m) return null;
    if (m[1] !== undefined) tokens.push({ n: Number(m[1]) });
    else if (m[2] !== undefined) tokens.push({ s: jsText(m[2]) });
    else if (m[3] !== undefined) tokens.push({ id: m[3] });
    else tokens.push({ op: m[4] });
  }

  const vars = new Map();
  let i = 0;
  const fail = () => {
    throw new FormError('Skrip di luar bentuk yang dikenal.');
  };
  const eat = (op) => (tokens[i]?.op === op ? Boolean(++i) : false);
  const need = (op) => eat(op) || fail();
  const amount = (v) => (typeof v === 'number' ? v : fail());
  const fieldValue = (name) => (read(name, false) || fail())[0];
  const factor = () => {
    const t = tokens[i++] || fail();
    if (t.n !== undefined) return t.n;
    if (t.op === '-') return -amount(factor());
    if (t.op === '+') return amount(factor());
    if (t.op === '(') {
      const v = sum();
      need(')');
      return v;
    }
    if (!t.id) return fail();
    if (/^(this\.)?getField$/.test(t.id)) {
      need('(');
      const name = tokens[i++]?.s ?? fail();
      need(')');
      if (tokens[i]?.id !== '.value') return { field: name };
      i++;
      return fieldValue(name);
    }
    if (/^(AFMakeNumber|Number|parseFloat|Math\.(round|floor|ceil|abs))$/.test(t.id)) {
      need('(');
      const v = amount(sum());
      need(')');
      return t.id.startsWith('Math.') ? Math[t.id.slice(5)](v) : v;
    }
    if (vars.has(t.id)) return vars.get(t.id);
    const owner = vars.get(t.id.replace(/\.value$/, ''));
    return owner?.field ? fieldValue(owner.field) : fail();
  };
  const product = () => {
    let v = factor();
    while (tokens[i]?.op === '*' || tokens[i]?.op === '/') v = tokens[i++].op === '*' ? amount(v) * amount(factor()) : amount(v) / amount(factor());
    return v;
  };
  const sum = () => {
    let v = product();
    while (tokens[i]?.op === '+' || tokens[i]?.op === '-') v = tokens[i++].op === '+' ? amount(v) + amount(product()) : amount(v) - amount(product());
    return v;
  };
  let result = null;
  try {
    while (i < tokens.length) {
      if (eat(';')) continue;
      let t = tokens[i++];
      if (/^(var|let|const)$/.test(t.id || '')) t = tokens[i++];
      if (!t?.id) return null;
      need('=');
      const v = sum();
      if (t.id === 'event.value') result = amount(v);
      else vars.set(t.id, v);
    }
  } catch (err) {
    if (err instanceof FormError) return null;
    throw err;
  }
  if (result === null) return null;
  return Number.isFinite(result) ? result : '';
}

// ============================================================================
// 8. MASUKAN DARI UI → BENTUK BAKU
// ============================================================================
const KINDS = {
  text: ['text'], teks: ['text'], multiline: ['text', { multiline: true }], textarea: ['text', { multiline: true }], password: ['text', { password: true }], comb: ['text', { comb: true }],
  date: ['text', { format: 'date' }], number: ['text', { format: 'number' }], time: ['text', { format: 'time' }], percent: ['text', { format: 'percent' }],
  checkbox: ['checkbox'], radio: ['radio'], dropdown: ['dropdown'], combobox: ['dropdown'], select: ['dropdown'], listbox: ['listbox'], list: ['listbox'],
  button: ['button'], pushbutton: ['button'], signature: ['signature'],
};
const TYPE_LABEL = {
  text: 'kolom teks', checkbox: 'kotak centang', radio: 'pilihan radio', dropdown: 'dropdown', listbox: 'daftar pilihan', button: 'tombol', signature: 'kolom tanda tangan', unknown: 'kolom lain',
};
const DEFAULT_NAME = { text: 'Kolom', checkbox: 'Centang', radio: 'Pilihan', dropdown: 'Dropdown', listbox: 'Daftar', button: 'Tombol', signature: 'TandaTangan' };
const FIELD_TYPE = { text: 'Tx', checkbox: 'Btn', radio: 'Btn', button: 'Btn', dropdown: 'Ch', listbox: 'Ch', signature: 'Sig' };
const FIELD_FLAGS = { radio: FF.RADIO | FF.NO_TOGGLE_OFF, button: FF.PUSHBUTTON, dropdown: FF.COMBO };
/** Ukuran (titik) bila kotak tidak disebut atau terlalu kecil untuk dipakai. */
const DEFAULT_SIZE = { text: [167, 24], multiline: [240, 84], checkbox: [16, 16], radio: [16, 16], dropdown: [167, 24], listbox: [167, 84], button: [108, 28], signature: [180, 60] };

const BOX_KEYS = ['xNorm', 'yNorm', 'wNorm', 'hNorm'];
const PLACE_KEYS = ['pageIndex', ...BOX_KEYS];
const PAINT_KEYS = ['rotation', 'borderColor', 'backgroundColor', 'borderWidth', 'borderStyle', 'fontFamily', 'bold', 'italic', 'fontSize', 'textColor', 'align', 'caption', 'checkStyle'];
const LOOK_KEYS = [...PAINT_KEYS, 'visibility', 'locked', 'action'];
const FILL_KEYS = ['value', 'checked'];
const FIELD_PROPS = [
  'tooltip', 'readOnly', 'required', 'noExport', 'multiline', 'password', 'maxLength', 'comb', 'editable', 'multiSelect', 'sort', 'allowNone', 'options', 'optionItems', 'format', 'calculation', 'defaultValue',
];
const REPAINT_PROPS = ['multiline', 'password', 'maxLength', 'comb', 'options', 'optionItems', 'format'];
const EDIT_KEYS = [...PLACE_KEYS, ...LOOK_KEYS, ...FIELD_PROPS, 'name', 'exportValue', 'value', 'checked'];

const pickKeys = (obj, keys) => Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
const isGiven = (p, keys) => keys.some((k) => p[k] !== undefined);
const isNoColor = (v) => !v || /^(none|transparent|tanpa)$/i.test(v);

/** Isian yang persis sama dengan yang ditampilkan daftar kolom berarti tidak diubah, walau melanggar format kolomnya. */
function isSameValue(now, input) {
  if (isToggleType(now.type)) return typeof input === 'boolean' && input === now.checked;
  const equal = (v) => (Array.isArray(v) && Array.isArray(input) ? sameList(v, input) : v === input);
  return equal(now.value) || equal(now.rawValue) || (!isSet(input) && !now.value.length);
}

/** Kontrol HTML mengirim teks ("11", "left", ""), sedangkan describeWidget() memberi angka, true/false, atau null. */
function isSameProp(key, input, now) {
  const own = now[key];
  if (key === 'value') return isSameValue(now, input);
  if (key === 'options' || key === 'optionItems') return JSON.stringify(normalizeOptions(input, now.optionItems)) === JSON.stringify(now.optionItems);
  if (key === 'format' && !own) return ((typeof input === 'string' ? input : input?.type) || 'none') === 'none';
  if (key === 'align') return own === input || String(own) === input || ALIGNMENTS[own] === String(input).toLowerCase();
  if (/Color$/.test(key)) return isNoColor(input) ? !own : String(input).toLowerCase() === own;
  if (typeof input === 'object' || typeof own === 'object') return JSON.stringify(input ?? null) === JSON.stringify(own ?? null);
  return String(input) === String(own ?? '');
}

/** Bagian `p` yang berbeda dari keadaan `now` (hasil describeWidget). */
const changedProps = (p, now) => Object.fromEntries(EDIT_KEYS.filter((k) => p[k] !== undefined && !isSameProp(k, p[k], now)).map((k) => [k, p[k]]));

function kindOf(spec) {
  const key = String(spec.kind || spec.type || 'text').toLowerCase();
  const [type, props = {}] = KINDS[key] || [];
  if (!type) throw new FormError(`Jenis kolom "${key}" tidak dikenal. Pilih ${listNames(['text', 'multiline', 'date', 'number', 'checkbox', 'radio', 'dropdown', 'listbox', 'button', 'signature'], 10)}.`);
  return { type, props };
}

/** Titik memisahkan tingkat nama ("alamat.kota"); bagian kosong tidak sah di PDF. */
const cleanName = (name) =>
  String(name ?? '')
    .replace(/[\u0000-\u001f]+/g, ' ')
    .split('.')
    .filter((part) => part.trim())
    .join('.')
    .trim();

/**
 * ['A', { label, value }, ['nilai', 'label']] atau teks per baris → [{ label, value }]. Baris kosong dibuang.
 * Yang hanya berupa label mengambil nilai ekspornya dari `known`, supaya daftar label yang dikirim balik UI tidak
 * mengganti "JKT" menjadi "Jakarta".
 */
function normalizeOptions(input, known = []) {
  const list = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/\r?\n/) : [];
  const left = [...known];
  return list
    .map((o) => {
      const paired = Boolean(o) && typeof o === 'object';
      const [label, value] = (!paired ? [o, o] : Array.isArray(o) ? [o[1] ?? o[0], o[0]] : [o.label ?? o.value, o.value ?? o.label]).map((v) => String(v ?? ''));
      const at = left.findIndex((x) => (paired ? x.label === label && x.value === value : x.label.trim() === label.trim()));
      return at >= 0 ? left.splice(at, 1)[0] : { label: label.trim(), value: value.trim() || label.trim() };
    })
    .filter((o) => o.label.trim() || known.includes(o));
}

/** Pilihan dari `options` dan/atau `optionItems`; `old` = pilihan yang sekarang. */
const optionsFrom = (p, old = []) => normalizeOptions(p.options ?? p.optionItems, [...normalizeOptions(p.optionItems), ...old]);

/** Letak tiap widget dari satu permintaan: satu kotak, beberapa (`items`), tumpukan radio (`options`), atau berulang (`pageRange`). */
function placementsOf(type, p, total) {
  let spots = [pickKeys(p, BOX_KEYS)];
  if (Array.isArray(p.items) && p.items.length) {
    spots = p.items.map((it) => ({ ...it }));
  } else if (type === 'radio' && normalizeOptions(p.options).length) {
    const items = normalizeOptions(p.options);
    const step = core.finiteOr(p.hNorm, 0.035 * items.length) / items.length;
    spots = items.map((o, i) => ({ xNorm: p.xNorm, yNorm: core.finiteOr(p.yNorm, 0.1) + i * step, exportValue: o.value, label: o.label }));
  }
  if (isSet(p.pageRange)) return core.parsePageRange(p.pageRange, total).flatMap((pageIndex) => spots.map((s) => ({ ...s, pageIndex })));
  return spots.map((s) => {
    const pageIndex = Math.trunc(core.finiteOr(s.pageIndex ?? p.pageIndex, 0));
    if (pageIndex < 0 || pageIndex >= total) throw new FormError(`Halaman ${pageIndex + 1} tidak ada. Dokumen ini punya ${total} halaman.`);
    return { ...s, pageIndex };
  });
}

const SEPARATOR_NAMES = { en: 0, 'en-plain': 1, id: 2, 'id-plain': 3, swiss: 4 };

/** Format dari UI ('date', { type: 'number', decimals: 0, currency: 'Rp ' }, …) → bentuk yang sama dengan formatOf(). */
function normalizeFormat(input) {
  const f = typeof input === 'string' ? { type: input } : input;
  if (!f || !f.type || f.type === 'none') return null;
  if (f.type === 'number' || f.type === 'percent') {
    const separatorStyle = f.separator !== undefined ? SEPARATOR_NAMES[f.separator] : core.finiteOr(f.separatorStyle, 2);
    if (!SEPARATORS[separatorStyle]) throw new FormError('Gaya pemisah angka tidak dikenal. Pilih id (1.234,56), id-plain (1234,56), en (1,234.56), atau en-plain (1234.56).');
    const decimals = core.clamp(Math.trunc(core.finiteOr(f.decimals, f.type === 'percent' ? 0 : 2)), 0, 10);
    if (f.type === 'percent') return { type: 'percent', decimals, separatorStyle };
    return {
      type: 'number',
      decimals,
      separatorStyle,
      negative: NEGATIVE_STYLES.includes(f.negative) ? f.negative : 'minus',
      currency: String(f.currency ?? ''),
      currencyPosition: f.currencyPosition === 'after' ? 'after' : 'before',
      min: core.finiteOr(f.min, undefined),
      max: core.finiteOr(f.max, undefined),
    };
  }
  if (f.type === 'date' || f.type === 'time') {
    const isDate = f.type === 'date';
    const pattern = String(f.pattern || (isDate ? 'dd/mm/yyyy' : 'HH:MM')).trim();
    const known = isDate ? /^(?=.*y)(?=.*m)[dmyHhMst\s.,:/-]+$/ : /^(?=.*[Hh])(?=.*M)[HhMst\s.:]+$/;
    if (!known.test(pattern)) throw new FormError(`Pola ${isDate ? 'tanggal' : 'jam'} "${pattern}" tidak dikenal. Contoh: ${isDate ? 'dd/mm/yyyy atau d mmmm yyyy' : 'HH:MM'}.`);
    return { type: f.type, pattern };
  }
  if (f.type === 'special') return { type: 'special', style: core.clamp(Math.trunc(core.finiteOr(f.style, 0)), 0, 3) };
  if (f.type === 'custom') throw new FormError('Format yang memakai skrip dari aplikasi lain tidak bisa dibuat dari sini. Pilih number, percent, date, time, atau none.');
  throw new FormError(`Format "${f.type}" tidak dikenal. Pilih number, percent, date, time, atau none.`);
}

const jsLiteral = (s) => JSON.stringify(String(s)).replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Panggilan fungsi bawaan Acrobat, supaya kolom berperilaku sama saat diisi di Acrobat atau Foxit. */
function formatScripts(f) {
  if (f.type === 'number') {
    const args = `${f.decimals}, ${f.separatorStyle}, ${NEGATIVE_STYLES.indexOf(f.negative)}, 0, ${jsLiteral(f.currency)}, ${f.currencyPosition !== 'after'}`;
    const ranged = f.min !== undefined || f.max !== undefined;
    return {
      K: `AFNumber_Keystroke(${args});`,
      F: `AFNumber_Format(${args});`,
      V: ranged ? `AFRange_Validate(${f.min !== undefined}, ${f.min ?? 0}, ${f.max !== undefined}, ${f.max ?? 0});` : null,
    };
  }
  if (f.type === 'percent') return { K: `AFPercent_Keystroke(${f.decimals}, ${f.separatorStyle});`, F: `AFPercent_Format(${f.decimals}, ${f.separatorStyle});` };
  if (f.type === 'special') return { K: `AFSpecial_Keystroke(${f.style});`, F: `AFSpecial_Format(${f.style});` };
  if (f.type === 'date') return { K: `AFDate_KeystrokeEx(${jsLiteral(f.pattern)});`, F: `AFDate_FormatEx(${jsLiteral(f.pattern)});` };
  const index = TIME_FORMATS.indexOf(f.pattern);
  return index >= 0 ? { K: `AFTime_Keystroke(${index});`, F: `AFTime_Format(${index});` } : { F: `AFTime_FormatEx(${jsLiteral(f.pattern)});` };
}

const CALC_OPS = { sum: 'SUM', product: 'PRD', average: 'AVG', min: 'MIN', max: 'MAX' };
/** Nilai sebuah kolom di dalam rumus, seperti yang ditulis calculationScript() dan "Simplified field notation" Acrobat. */
const FIELD_AMOUNT = /AFMakeNumber\(\s*(?:this\.)?getField\(\s*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/]|u[0-9a-fA-F]{4}))*")\s*\)\.value\s*\)/g;

/** Rumus sebuah kolom dalam bentuk yang diterima calculationScript(); { type: 'custom' } bila skripnya di luar itu. */
function calculationOf(field) {
  const js = stripComments(scriptOf(field, 'C')).trim();
  if (!js) return null;
  if (/^AFSimple_Calculate\s*\([\s\S]*\)\s*;?$/.test(js)) {
    const [op, names] = parseAfCall(js).args;
    const type = Object.keys(CALC_OPS).find((k) => CALC_OPS[k] === String(op).toUpperCase());
    const fields = (Array.isArray(names) ? names : String(names ?? '').split(',')).map((s) => String(s).trim()).filter(Boolean);
    if (type && fields.length) return { type, fields };
  }
  const body = /^event\.value\s*=([^;]*);?$/.exec(js)?.[1].trim();
  if (body && /^[\d\s.+\-*/()]*$/.test(body.replace(FIELD_AMOUNT, ''))) {
    const names = [];
    const expression = body.replace(FIELD_AMOUNT, (_m, quoted) => {
      const name = JSON.parse(quoted);
      names.push(name);
      return /^[A-Za-z_][\w.]*$/.test(name) ? name : `[${name}]`;
    });
    if (!names.some((n) => n.includes(']'))) return { expression };
  }
  return { type: 'custom' };
}

/** Nama kolom yang disebut rumus sebuah kolom, termasuk di dalam skrip buatan aplikasi lain. */
function formulaNames(field) {
  const js = stripComments(scriptOf(field, 'C'));
  return calculationOf(field)?.fields || [...js.matchAll(/getField\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)/g)].map((m) => jsText(m[1]));
}

/** { type: 'sum'|'product'|'average'|'min'|'max', fields: […] } atau { expression: 'harga * jumlah' } → skrip Acrobat. */
function calculationScript(spec) {
  if (spec.expression) {
    const expression = String(spec.expression).trim();
    const body = expression.replace(/\[([^\]]+)\]|([A-Za-z_][\w.]*)/g, (_m, quoted, plain) => `AFMakeNumber(this.getField(${jsLiteral(quoted || plain)}).value)`);
    const js = `event.value = ${body};`;
    if (runCalculation(js, () => [1]) === null) {
      throw new FormError(`Rumus "${expression}" tidak bisa dibaca. Pakai nama kolom dan tanda + - * / ( ), mis. harga * jumlah. Nama yang mengandung spasi ditulis [harga satuan].`);
    }
    return js;
  }
  const op = CALC_OPS[spec.type];
  const fields = [].concat(spec.fields || []).map(String).filter(Boolean);
  if (!op || !fields.length) throw new FormError('Rumus hitung belum lengkap. Pilih sum, product, average, min, atau max beserta nama kolom yang dihitung.');
  return `AFSimple_Calculate("${op}", new Array(${fields.map(jsLiteral).join(', ')}));`;
}

/** Alamat tujuan tombol. Hanya skema yang aman; "perusahaan.co.id" dan alamat email dilengkapi otomatis. */
function cleanUri(input, label) {
  let uri = String(input ?? '').trim();
  if (/^[^\s@:/]+@[^\s@/]+\.[^\s@/]+$/.test(uri)) uri = `mailto:${uri}`;
  else if (uri && !/^[a-z][a-z0-9+.-]*:/i.test(uri)) uri = `https://${uri}`;
  if (!/^(https?:\/\/[^\s/]+|ftp:\/\/[^\s/]+|mailto:[^\s@]+@[^\s@]+)/i.test(uri)) throw new FormError(`Alamat tujuan tombol ${label} tidak valid. Contoh: https://perusahaan.co.id.`);
  return uri.replace(/[^\x21-\x7e]/gu, encodeURIComponent);
}

// ============================================================================
// 9. PENYUNTING FORMULIR
// ============================================================================
const FIELD_KEYS = ['FT', 'T', 'TU', 'TM', 'Ff', 'V', 'DV', 'RV', 'DS', 'Opt', 'I', 'TI', 'MaxLen', 'Lock', 'SV', 'Parent'];
const INHERITABLE = ['FT', 'Ff', 'V', 'DV', 'DA', 'Q', 'MaxLen', 'Opt'];
const VALUE_TRIGGERS = ['K', 'F', 'V', 'C'];
const OFF_WORDS = /^(|off|false|tidak|tdk|no|n|0|-)$/i;
const ON_WORDS = /^(on|true|ya|y|yes|1|x|v|✓|✔|☑|☒|centang|checked)$/i;
const sameList = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const loosen = (s) => String(s).toLowerCase().replace(/\s+/g, ' ').trim();

function indexInArray(arr, key) {
  if (arr.isArray()) for (let i = 0; i < arr.length; i++) if (keyOf(arr.get(i)) === key) return i;
  return -1;
}

function removeFromArray(arr, key) {
  for (let i = indexInArray(arr, key); i >= 0; i = indexInArray(arr, key)) arr.delete(i);
}

/** Salinan milik sendiri dari kamus yang mungkin dipakai bersama objek lain. */
function ownDict(pdfDoc, dict, key) {
  const cur = dict.get(key);
  if (cur.isDictionary() && !cur.isIndirect()) return cur;
  const copy = pdfDoc.newDictionary();
  if (cur.isDictionary()) cur.forEach((v, k) => copy.put(k, v));
  dict.put(key, copy);
  return dict.get(key);
}

/** Jalankan `work(rujukan, hapus)` untuk setiap rujukan dari pohon tag ke anotasi `refs`. */
function eachStructureLink(pdfDoc, refs, work) {
  const wanted = new Map();
  for (const ref of refs) {
    const n = intOf(ref.get('StructParent'), -1);
    if (n >= 0) wanted.set(n, keyOf(ref));
  }
  const tree = core.getCatalog(pdfDoc).get('StructTreeRoot', 'ParentTree');
  if (!wanted.size || !tree.isDictionary()) return;
  const points = (o, key) => o.isDictionary() && has(o.get('Obj')) && keyOf(o.get('Obj')) === key;
  const visit = (node, depth) => {
    const nums = node.get('Nums');
    if (nums.isArray()) {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const key = wanted.get(intOf(nums.get(i), -1));
        const elem = nums.get(i + 1);
        if (key === undefined || !elem.isDictionary()) continue;
        const k = elem.get('K');
        if (points(k, key)) work(k, () => elem.delete('K'));
        else if (k.isArray()) for (let j = k.length - 1; j >= 0; j--) if (points(k.get(j), key)) work(k.get(j), () => k.delete(j));
      }
    }
    if (depth < 30) dictsIn(node.get('Kids')).forEach((kid) => visit(kid, depth + 1));
  };
  visit(tree, 0);
}

/** Lepas anotasi dari pohon tag supaya objek yang dihapus tidak tertinggal di dalam file. */
const detachFromStructure = (pdfDoc, refs) => eachStructureLink(pdfDoc, refs, (_link, remove) => remove());

class FormEditor {
  constructor(mupdf, pdfDoc) {
    this.mupdf = mupdf;
    this.pdfDoc = pdfDoc;
    this.studio = new Studio(mupdf, pdfDoc);
    this.notes = new Set();
    this.redraw = new Map();
    this.pages = new Set();
    this.changedNames = new Set();
    this.frames = new Map();
    this.model = loadModel(pdfDoc, { write: true });
    this.limits = signatureLimits(this.model.fields);
    this.restructured = false;
    this.restyled = false;
    this.outdated = [];
    this.onlyPage = null; // pratinjau cukup menggambar kolom di halaman yang dilihat
    this.formulas = new Set();
    this.defaulted = new Set();
    this.numbering = new Map(); // halaman → kunci widget menurut nomor aslinya; kotak baru menyambung di belakang
    for (const w of this.model.widgets) this.remember(w);
  }

  remember(w) {
    if (!this.numbering.has(w.pageIndex)) this.numbering.set(w.pageIndex, []);
    this.numbering.get(w.pageIndex).push(w.key);
  }

  destroy() {
    this.studio.destroy();
  }

  /** Baca ulang susunan kolom setelah ada yang dihapus, dipindah, atau berganti nama. */
  reload() {
    this.model = loadModel(this.pdfDoc, { write: true });
    for (const key of [...this.redraw.keys()]) {
      const w = this.model.byWidget.get(key);
      if (w) this.redraw.set(key, w);
      else this.redraw.delete(key);
    }
  }

  warn(message) {
    this.notes.add(message);
  }

  mark(w) {
    this.redraw.set(w.key, w);
    this.pages.add(w.pageIndex);
  }

  // --- tanda tangan digital -------------------------------------------------
  isLocked(field) {
    return isLockedBy(this.limits, field);
  }

  assertUnlocked(field) {
    if (this.limits.sealed) throw new FormError(SEALED_MESSAGE, 'LOCKED');
    if (this.isLocked(field)) throw new FormError(`Kolom ${quote(field.name)} dikunci oleh tanda tangan digital, jadi isinya tidak bisa diubah.`, 'LOCKED');
  }

  /**
   * Wajib dipanggil sebelum mengubah apa pun selain isian. Perubahan susunan membatalkan tanda tangan yang sudah ada;
   * perubahan tampilan saja (`lookOnly`) dinilai berbeda-beda oleh pembaca PDF.
   */
  restructure(lookOnly = false) {
    if (this.limits.sealed) throw new FormError(SEALED_MESSAGE, 'LOCKED');
    if (lookOnly) this.restyled = true;
    else this.restructured = true;
  }

  assertUnsigned({ field, node }) {
    if (field.type === 'signature' && has(node.getInheritable('V'))) throw new FormError(`Kolom ${quote(field.name)} sudah ditandatangani. Hapus tanda tangannya lewat menu Tanda Tangan Digital dulu.`);
  }

  describe(w) {
    return describeWidget(this.pdfDoc, this.frame(w.pageIndex), w);
  }

  frame(pageIndex) {
    if (!this.frames.has(pageIndex)) this.frames.set(pageIndex, pageFrame(this.mupdf, this.pdfDoc, pageIndex));
    return this.frames.get(pageIndex);
  }

  name(text) {
    return this.pdfDoc.newName(text);
  }

  string(text) {
    return this.pdfDoc.newString(String(text));
  }

  /** Widget yang dituju: { uid }, { pageIndex, widgetIndex }, atau semua kotak sebuah kolom lewat { fieldName }. */
  locate(target) {
    const uid = target?.uid || (target?.widgetIndex !== undefined ? `p${Number(target.pageIndex)}-w${Number(target.widgetIndex)}` : '');
    const name = String(target?.fieldName ?? '');
    const found = uid ? [this.model.byUid.get(uid)].filter(Boolean) : name ? this.model.find(name).flatMap((f) => f.widgets) : [];
    if (found.length) return found;
    throw new FormError(
      uid ? 'Kolom yang dituju sudah tidak ada. Muat ulang daftar kolom lalu coba lagi.' : `Kolom ${quote(name)} tidak ada di dokumen ini.`,
      'FIELD_NOT_FOUND'
    );
  }

  // --- persiapan & penyelesaian --------------------------------------------
  /** Bereskan sisa yang membuat isian baru tampil keliru atau diabaikan pembaca lain. */
  prepare() {
    const form = getForm(this.pdfDoc);
    const xfa = hasStaticXfa(this.pdfDoc); // menolak formulir XFA dinamis
    const need = form.get('NeedAppearances');
    // Selama bendera ini menyala, tampilan yang tersimpan diabaikan pembaca PDF, termasuk yang kita tulis.
    const outdated = has(need) && need.asBoolean() ? this.model.widgets.filter((w) => /^(text|dropdown|listbox)$/.test(w.type) || !has(w.ref.get('AP', 'N'))) : [];
    this.outdated = outdated.filter((w) => this.isLocked(w.field)); // tidak boleh disentuh, kecuali dokumennya diratakan
    if (this.limits.sealed) return;
    if (xfa) {
      this.restructure();
      form.delete('XFA');
      this.warn('Formulir ini juga menyimpan versi XFA (Adobe LiveCycle). Versi itu dilepas supaya Acrobat menampilkan isian yang baru.');
    }
    // Memberi nama kolom setelah dokumen ditandatangani membatalkan tanda tangannya, padahal yang diminta hanya mengisi.
    const nameless = this.limits.signed ? [] : this.model.fields.filter((f) => !f.name && f.type !== 'unknown');
    for (const field of nameless) {
      // Kolom tanpa nama tidak digambar MuPDF dan tidak bisa diekspor.
      field.name = this.freeName(field.type);
      field.nodes.forEach((n) => n.put('T', this.string(field.name)));
      field.widgets.forEach((w) => (w.name = field.name));
    }
    if (nameless.length) this.warn(`${nameless.length} kolom tanpa nama diberi nama ${listNames(nameless.map((f) => f.name))} supaya bisa ditampilkan dan diekspor.`);
    if (has(need)) {
      outdated.filter((w) => !this.isLocked(w.field)).forEach((w) => this.mark(w));
      form.delete('NeedAppearances');
    }
    const root = core.getCatalog(this.pdfDoc);
    const perms = root.get('Perms');
    if (perms.isDictionary() && (has(perms.get('UR3')) || has(perms.get('UR')))) {
      perms.delete('UR3');
      perms.delete('UR');
      if (!has(perms.get('DocMDP'))) root.delete('Perms');
      this.warn('Dokumen ini membawa hak khusus Adobe Reader yang hanya sah selama file tidak diubah program lain. Hak itu dilepas supaya Reader tidak menampilkan pesan galat.');
    }
  }

  ensureForm() {
    const root = core.getCatalog(this.pdfDoc);
    if (!root.get('AcroForm').isDictionary()) root.put('AcroForm', this.pdfDoc.addObject(this.pdfDoc.newDictionary()));
    const form = root.get('AcroForm');
    if (!form.get('Fields').isArray()) form.put('Fields', this.pdfDoc.newArray());
    if (!has(form.get('DA'))) form.put('DA', this.string('/Helv 0 Tf 0 g'));
    this.studio.standardFont('Helv');
    return form;
  }

  /** Gambar ulang semua widget yang berubah. */
  flush() {
    if (this.redraw.size) {
      this.ensureForm();
      for (const w of this.redraw.values()) if (this.onlyPage === null || w.pageIndex === this.onlyPage) drawWidget(this.studio, w);
      this.studio.flush();
      this.redraw.clear();
    }
    const changed = (names) => [...names].filter((name) => this.changedNames.has(name));
    const unshaped = changed(this.studio.unshaped);
    if (unshaped.length) this.warn(`Isi ${listNames(unshaped)} memakai aksara yang hurufnya bersambung (mis. Arab). Isinya tersimpan benar, tetapi susunan hurufnya yang tampil di halaman belum sebagaimana mestinya.`);
    if (this.studio.missing.size) this.warn(`Huruf ${listNames(this.studio.missing)} tidak tersedia di font yang bisa dipakai, jadi tampil sebagai tanda tanya atau kotak kosong.`);
    const cut = changed(this.studio.overflowing);
    if (cut.length) this.warn(`Isi ${listNames(cut)} tidak muat di kotaknya, jadi sebagian tidak terlihat. Perbesar kotaknya atau perkecil ukuran font.`);
  }

  /** Nama kolom bila isinya jelas tidak muat di kotaknya; tampilannya tidak disentuh. */
  hiddenPart(w) {
    this.studio.dry = true;
    this.studio.overflowing.delete(w.field.name);
    try {
      drawWidget(this.studio, w);
      return this.studio.overflowing.has(w.field.name) ? [w.field.name] : [];
    } finally {
      this.studio.dry = false;
    }
  }

  // --- nilai ----------------------------------------------------------------
  /**
   * Teks, angka, atau tanggal → isi yang disimpan. `canonical` untuk data dari file: "1234.5" dibaca apa
   * adanya, bukan menurut pemisah ribuan kolomnya.
   */
  normalizeText(field, input, { canonical = false, format = formatOf(field) } = {}) {
    const label = quote(field.name);
    const ff = flagsOf(field);
    const dated = isDateValue(input);
    let text = dated ? '' : typeof input === 'number' ? numberToText(input) : String(input ?? '').replace(/\r\n?/g, '\n');
    if (!(ff & FF.MULTILINE) || field.type !== 'text') text = text.replace(/\s*\n\s*/g, ' ');
    if (!dated && !text.trim()) return '';

    if (!dated && (format?.type === 'number' || format?.type === 'percent')) {
      const exact = typeof input === 'number' || (canonical && CANONICAL_NUMBER.test(text.trim()));
      let n = exact ? text.trim() : parseNumberText(text, format);
      if (n === null) throw new FormError(`Kolom ${label} hanya menerima angka; "${text.trim()}" tidak bisa dibaca sebagai angka.`);
      if (format.type === 'percent' && !exact && /%\s*$/.test(text)) n = shiftDecimal(n, -2);
      if (format.min !== undefined && Number(n) < format.min) throw new FormError(`Isian kolom ${label} minimal ${formatNumber(format.min, format)}.`);
      if (!exact && format.type === 'number' && n !== this.currentValue(field)) this.warnDoubtfulNumber(label, text.trim(), format);
      if (format.max !== undefined && Number(n) > format.max) throw new FormError(`Isian kolom ${label} maksimal ${formatNumber(format.max, format)}.`);
      return n;
    }
    if (format?.type === 'date') {
      const d = parseDateText(dated ? input : text, format.pattern);
      if (!d) throw new FormError(`Tanggal "${text.trim()}" di kolom ${label} tidak dikenali. Tulis seperti ${formatDate({ y: 2026, m: 12, d: 31, h: 8, min: 30, s: 0 }, format.pattern)}.`);
      text = formatDate(d, format.pattern);
    } else if (dated) {
      text = formatDate(input, format?.type === 'time' ? format.pattern : input.h || input.min ? 'dd/mm/yyyy HH:MM' : 'dd/mm/yyyy');
    } else if (format?.type === 'time') {
      const t = /^([01]?\d|2[0-3])[:.]([0-5]\d)(?:[:.]([0-5]\d))?\s*(?:([ap])\.?m\.?)?$/i.exec(text.trim());
      if (!t) throw new FormError(`Jam "${text.trim()}" di kolom ${label} tidak dikenali. Tulis seperti ${formatDate({ y: 2026, m: 12, d: 31, h: 14, min: 30, s: 0 }, format.pattern)}.`);
      const h = t[4] ? (Number(t[1]) % 12) + (/p/i.test(t[4]) ? 12 : 0) : Number(t[1]);
      text = formatDate({ y: 2026, m: 12, d: 31, h, min: Number(t[2]), s: Number(t[3] || 0) }, format.pattern);
    } else if (format?.type === 'special') {
      text = formatSpecial(text.trim(), format.style);
    }
    const max = field.type === 'text' ? maxLengthOf(field) : 0;
    const length = [...text].length;
    if (max && length > max) throw new FormError(`Isian kolom ${label} terlalu panjang: ${length} karakter, batasnya ${max}.`);
    return text;
  }

  /** Isian yang sah tetapi mungkin dimaksudkan lain; saat mengisi massal tidak ada yang melihat hasilnya satu per satu. */
  warnDoubtfulNumber(label, text, format) {
    const { decimal } = SEPARATORS[format.separatorStyle];
    if (/^0\d/.test(text)) this.warn(`Angka nol di depan isian kolom ${label} hilang karena kolomnya berformat angka. Pakai kolom tanpa format angka untuk nomor telepon, NIK, atau nomor rekening.`);
    if (format.decimals < 3 && new RegExp(`^\\D*[1-9]\\d{0,2}\\${decimal}\\d{3}\\D*$`).test(text)) {
      this.warn(`Di kolom ${label} tanda ${decimal === '.' ? 'titik' : 'koma'} berarti desimal, jadi isian seperti 1${decimal}500 tersimpan sebagai satu setengah, bukan seribu lima ratus. Periksa angkanya.`);
    }
  }

  /** Daftar nilai ekspor yang dipilih. `prefer` diteruskan ke matchOption(). */
  normalizeChoice(field, input, prefer) {
    const items = optionItemsOf(field);
    const multi = isMulti(field);
    const free = field.type === 'dropdown' && flagsOf(field) & FF.EDIT;
    const pick = (text) => matchOption(items, text, prefer);
    const current = rawValuesOf(field);
    const asText = (v) => (typeof v === 'number' ? numberToText(v) : isDateValue(v) ? formatDate(v, 'dd/mm/yyyy') : String(v ?? ''));
    let wanted = [].concat(input).map(asText).filter((v) => v.trim());
    if (multi && wanted.length === 1 && !pick(wanted[0])) {
      // Beberapa pilihan dalam satu teks (mis. dari CSV). Pemisah yang semua potongannya dikenal didahulukan.
      const ways = [/\s*\|\s*/, /\s*\n\s*/, /\s*;\s*/, /\s*,\s*/].map((sep) => wanted[0].split(sep).filter(Boolean));
      wanted = ways.find((parts) => parts.length > 1 && parts.every(pick)) || ways.find((parts) => parts.length > 1) || wanted;
    }
    if (!multi && wanted.length > 1) throw new FormError(`Kolom ${quote(field.name)} hanya menerima satu pilihan.`);
    const chosen = wanted.map((text) => {
      const hit = pick(text);
      // Dua pilihan bisa berlabel sama dengan kode berbeda: yang sedang terpilih dipertahankan, selain itu pengguna diberi tahu.
      const twins = hit && hit.value !== text ? items.filter((o) => o.label === hit.label) : [];
      const kept = twins.find((o) => current.includes(o.value));
      if (kept) return kept.value;
      if (twins.some((o) => o.value !== hit.value)) this.warn(`Pilihan "${hit.label}" di kolom ${quote(field.name)} ada lebih dari satu, jadi yang dipakai yang pertama (${hit.value}). Tulis kodenya bila yang dimaksud pilihan lain.`);
      if (hit) return hit.value;
      if (free) return this.normalizeText(field, text, { canonical: prefer === 'export' });
      throw new FormError(`Pilihan "${text.trim()}" tidak ada di kolom ${quote(field.name)}. Pilihan yang tersedia: ${listNames(items.map((o) => o.label), 8) || 'belum ada'}.`);
    });
    return multi ? items.map((o) => o.value).filter((v, i, all) => chosen.includes(v) && all.indexOf(v) === i) : chosen;
  }

  /** Kotak yang harus menyala, atau null bila tidak ada yang dipilih. */
  normalizeToggle(field, widget, input) {
    if (typeof input === 'boolean' && widget) return input ? widget : isChecked(widget) ? null : this.currentValue(field);
    const text = typeof input === 'number' ? numberToText(input) : typeof input === 'boolean' ? (input ? 'on' : '') : String(input ?? '').trim();
    const match = (test) => (widget && test(widget) ? widget : field.widgets.find(test));
    const exact = text && (match((w) => exportValueOf(w) === text) || match((w) => onStateOf(w.ref) === text));
    if (exact) return exact;
    const loose = text && match((w) => loosen(exportValueOf(w)) === loosen(text)); // "no" bisa berarti pilihan "No", bukan kosong
    if (loose) return loose;
    if (OFF_WORDS.test(text)) return null;
    const values = [...new Set(field.widgets.map(exportValueOf))];
    if (ON_WORDS.test(text) && (widget || values.length === 1)) return widget || field.widgets[0];
    throw new FormError(`Nilai "${text}" tidak dikenal oleh kolom ${quote(field.name)}. Nilai yang tersedia: ${listNames(values, 8)}.`);
  }

  /** Teks, daftar nilai ekspor, atau widget yang menyala; bentuknya sama dengan hasil normalize(). */
  currentValue(field, node = field.nodes[0]) {
    if (isToggleType(field.type)) return field.widgets.find(isChecked) || null;
    const raw = rawValuesOf(field, 'V', node);
    return field.type === 'text' ? raw.join('\n').replace(/\r\n?/g, '\n') : raw;
  }

  isSame(field, next, node) {
    const cur = this.currentValue(field, node);
    if (isToggleType(field.type)) return (cur ? cur.key : 0) === (next ? next.key : 0);
    return field.type === 'text' ? cur === next : sameList(cur, next);
  }

  isUntouched(w, input) {
    const { type } = w.field;
    return isSameValue({ type, ...valueOf(w), checked: isToggleType(type) && isChecked(w) }, input);
  }

  normalize(field, widget, input, { prefer = 'label', canonical = false } = {}) {
    if (field.type === 'text') return this.normalizeText(field, input, { canonical });
    if (!isToggleType(field.type)) return this.normalizeChoice(field, input, prefer);
    if (!this.isLocked(field)) this.ensureStates(field);
    return this.normalizeToggle(field, widget, input);
  }

  /** Tulis nilai hasil normalize() ke kolom beserta semua widgetnya. */
  write(field, value) {
    this.changedNames.add(field.name);
    if (isToggleType(field.type)) {
      this.writeToggle(field, value);
      return;
    }
    const list = field.type === 'text' ? (value === '' ? [] : [value]) : value;
    const items = field.type === 'listbox' ? optionItemsOf(field) : [];
    for (const node of field.nodes) {
      ['V', 'RV', 'I'].forEach((key) => node.delete(key));
      if (list.length > 1) node.put('V', toArray(this.pdfDoc, list.map((v) => this.string(v))));
      else if (list.length || has(node.getInheritable('V'))) node.put('V', this.string(list[0] ?? ''));
      const picked = list.map((v) => items.findIndex((o) => o.value === v)).filter((i) => i >= 0);
      if (picked.length) node.put('I', toArray(this.pdfDoc, picked.sort((a, b) => a - b)));
    }
    for (const w of field.widgets) {
      if (w.key !== keyOf(w.node)) w.ref.delete('V'); // nilai di widget anak menutupi nilai kolomnya
      this.mark(w);
    }
  }

  writeToggle(field, on) {
    const value = on ? exportValueOf(on) : '';
    const together = field.type === 'checkbox' || Boolean(flagsOf(field) & FF.IN_UNISON);
    for (const w of field.widgets) {
      const active = on && (w.key === on.key || (together && exportValueOf(w) === value));
      const next = active ? onStateOf(w.ref) : 'Off';
      if (nameOf(w.ref.get('AS')) !== next) {
        w.ref.put('AS', this.name(next));
        this.pages.add(w.pageIndex);
      }
      if (w.key !== keyOf(w.node)) w.ref.delete('V');
    }
    for (const node of field.nodes) node.put('V', this.name(on ? onStateOf(on.ref) : 'Off'));
  }

  /** Pastikan setiap kotak punya tampilan dan nama keadaan yang bisa dirujuk /V dan /AS. */
  ensureStates(field) {
    for (const w of field.widgets) {
      if (statesOf(w.ref).some((s) => s.broken)) {
        // Nama dengan huruf Latin-1 tidak bisa dirujuk lewat MuPDF; tulis ulang sebagai UTF-8.
        const active = isChecked(w);
        this.putStates(w, onStateOf(w.ref));
        if (active) {
          w.ref.put('AS', this.name(onStateOf(w.ref)));
          w.node.put('V', this.name(onStateOf(w.ref)));
        }
      }
      if (statesOf(w.ref).some((s) => s.name !== 'Off')) continue;
      this.ensureForm();
      const wasOn = isChecked(w);
      this.drawStates(w, onStateOf(w.ref) || (field.type === 'radio' ? String(kidIndexOf(w)) : 'Yes'));
      w.ref.put('AS', this.name(wasOn ? onStateOf(w.ref) : 'Off'));
    }
  }

  drawStates(w, state) {
    drawToggle(this.studio, w, readStyle(this.pdfDoc, w.ref), state);
    this.redraw.delete(w.key);
    this.pages.add(w.pageIndex);
  }

  /** Beri keadaan aktif nama baru tanpa mengubah gambarnya. */
  putStates(w, state) {
    const ap = this.pdfDoc.newDictionary();
    for (const key of ['N', 'D']) {
      const states = statesOf(w.ref, key);
      if (!states.length) continue;
      const dict = this.pdfDoc.newDictionary();
      states.forEach((s) => dict.put(s.name === 'Off' ? 'Off' : state, s.value));
      ap.put(key, dict);
    }
    w.ref.put('AP', ap);
  }

  /** Isi satu kolom. Mengembalikan true bila nilainya berubah. */
  setValue(field, input, { widget = null, ...options } = {}) {
    const next = this.normalize(field, widget, input, options);
    if (this.isSame(field, next, widget?.node)) return false;
    this.assertUnlocked(field);
    this.write(field, next);
    return true;
  }

  /**
   * Terapkan isian dari UI. Satu kolom bisa punya beberapa kotak dan UI mengirim semuanya, jadi kotak yang
   * masih berisi nilai lama (`untouched`) tidak boleh menimpa kotak senama yang baru saja diubah.
   */
  applyUpdates(updates) {
    const perField = new Map();
    const skipped = { locked: [], readOnly: [], password: [], other: [] };
    let count = 0;
    for (const u of updates) {
      const [w] = this.locate(u);
      const { field } = w;
      const untouched = u.untouched || this.isUntouched(w, u.value);
      if (!isFillable(field.type)) {
        if (!untouched) skipped.other.push(field.name);
      } else if (this.isLocked(field)) {
        if (!untouched) skipped.locked.push(field.name);
      } else if (flagsOf(field) & FF.READ_ONLY) {
        if (!untouched) skipped.readOnly.push(field.name);
      } else if (field.type === 'text' && flagsOf(field) & FF.PASSWORD) {
        if (!untouched) skipped.password.push(field.name);
      } else {
        count++;
        if (untouched) continue;
        if (!perField.has(field)) perField.set(field, []);
        perField.get(field).push({ w, input: u.value });
      }
    }
    for (const [field, list] of perField) {
      if (isToggleType(field.type)) {
        for (const { w, input } of list) this.setValue(field, input, { widget: w });
        continue;
      }
      const values = list.map(({ w, input }) => [].concat(this.normalize(field, w, input)));
      const last = values[values.length - 1];
      if (values.some((v) => !sameList(v, last))) this.warn(`Kolom ${quote(field.name)} diisi berbeda di beberapa kotaknya. Semuanya kini berisi "${last.join(', ')}".`);
      const next = field.type === 'text' ? last[0] : last;
      if (!field.nodes.every((node) => this.isSame(field, next, node))) this.write(field, next);
    }
    if (skipped.locked.length && this.limits.sealed) throw new FormError(SEALED_MESSAGE, 'LOCKED');
    if (skipped.locked.length) this.warn(`${listNames(skipped.locked)} dikunci oleh tanda tangan digital, jadi isiannya tidak diubah.`);
    if (skipped.readOnly.length) this.warn(`${listNames(skipped.readOnly)} hanya bisa dibaca, jadi isiannya tidak diubah.`);
    if (skipped.password.length) this.warn(`Isi kolom kata sandi ${listNames(skipped.password)} tidak disimpan ke file, sesuai aturan format PDF.`);
    if (skipped.other.length) this.warn(`${listNames(skipped.other)} bukan kolom isian, jadi nilainya dilewati.`);
    return count;
  }

  /** Kembalikan kolom ke nilai bawaannya (atau kosong). Mengembalikan jumlah kolom yang berubah. */
  reset(fieldNames, exclude = false) {
    const names = fieldNames?.length ? fieldNames.map(String) : null;
    const covers = (name, field) => field.name === name || field.name.startsWith(`${name}.`);
    const missing = names && !exclude ? names.filter((n) => !this.model.fields.some((f) => covers(n, f))) : [];
    if (missing.length) throw new FormError(`Kolom ${listNames(missing)} tidak ada di dokumen ini.`, 'FIELD_NOT_FOUND');
    let count = 0;
    const kept = [];
    for (const field of this.model.fields) {
      if (!isFillable(field.type) || (names && names.some((n) => covers(n, field)) === exclude)) continue;
      let next;
      if (isToggleType(field.type)) {
        if (!this.isLocked(field)) this.ensureStates(field);
        const dv = nameOf(inherited(field, 'DV'));
        next = field.widgets.find((w) => dv !== 'Off' && onStateOf(w.ref) === dv) || null;
      } else {
        const dv = rawValuesOf(field, 'DV');
        next = field.type === 'text' ? dv.join('\n').replace(/\r\n?/g, '\n') : dv;
      }
      if (field.nodes.every((node) => this.isSame(field, next, node))) continue;
      if (this.isLocked(field)) {
        kept.push(field.name);
        continue;
      }
      this.write(field, next);
      count++;
    }
    if (kept.length && this.limits.sealed) throw new FormError(SEALED_MESSAGE, 'LOCKED');
    if (kept.length) this.warn(`${listNames(kept)} dikunci oleh tanda tangan digital, jadi isinya tidak dikosongkan.`);
    return count;
  }

  /** Hitung ulang kolom berumus sesuai urutan /CO. */
  recalculate() {
    const order = getForm(this.pdfDoc).get('CO');
    if (!this.changedNames.size || !order.isArray()) return;
    const numeric = (field) => {
      const raw = isToggleType(field.type) ? selectedExport(field) : rawValuesOf(field)[0] || '';
      return Number(CANONICAL_NUMBER.test(raw) ? raw : parseNumberText(raw, formatOf(field) || {})) || 0;
    };
    const read = (name, deep) => {
      const found = this.model.fields.filter((f) => f.name === name || (deep && f.name.startsWith(`${name}.`)));
      return found.length ? found.map(numeric) : null;
    };
    const unknown = [];
    const stale = [];
    for (let i = 0; i < order.length; i++) {
      const field = this.model.byNode.get(keyOf(order.get(i)));
      const js = field ? scriptOf(field, 'C') : '';
      if (!js.trim() || (field.type !== 'text' && field.type !== 'dropdown')) continue;
      const result = runCalculation(js, read);
      if (result === null) {
        unknown.push(field.name);
        continue;
      }
      const text = result === '' ? '' : numberToText(result);
      const next = field.type === 'text' ? text : [text].filter(Boolean);
      if (this.isSame(field, next)) continue;
      if (this.isLocked(field)) stale.push(field.name);
      else this.write(field, next);
    }
    if (stale.length) this.warn(`${listNames(stale)} dikunci oleh tanda tangan digital, jadi tidak dihitung ulang. Nilainya tidak lagi cocok dengan isian yang baru.`);
    if (unknown.length) this.warn(`${listNames(unknown)} dihitung dengan skrip khusus yang tidak dijalankan di sini. Periksa angkanya sebelum dokumen dikirim.`);
  }

  // --- susunan kolom -----------------------------------------------------------
  /** Kolom sejenis yang sudah memakai nama itu, atau null. Melempar galat bila namanya bentrok. */
  checkName(fullName, type) {
    const { fields } = this.model;
    const same = this.model.find(fullName);
    const clash = same.find((f) => f.type !== type);
    if (clash) throw new FormError(`Nama ${quote(fullName)} sudah dipakai oleh ${TYPE_LABEL[clash.type]}. Pakai nama lain untuk ${TYPE_LABEL[type]} ini.`);
    const above = fields.find((f) => f.name && fullName.startsWith(`${f.name}.`));
    if (above) throw new FormError(`Nama ${quote(fullName)} bentrok dengan kolom ${quote(above.name)}, karena titik dalam nama berarti tingkatan. Pakai nama lain.`);
    const below = fields.find((f) => f.name.startsWith(`${fullName}.`));
    if (below) throw new FormError(`Nama ${quote(fullName)} sudah menjadi nama kelompok untuk kolom ${quote(below.name)}. Pakai nama lain.`);
    return same[0] || null;
  }

  freeName(type) {
    const taken = this.model.fields.map((f) => f.name);
    for (let n = 1; ; n++) {
      const name = `${DEFAULT_NAME[type]}${n}`;
      if (!taken.some((t) => t === name || t.startsWith(`${name}.`))) return name;
    }
  }

  /** Daftarkan simpul kolom ke pohon; tingkat nama yang belum ada dibuatkan. */
  insertNode(node, fullName) {
    const { pdfDoc } = this;
    const parts = fullName.split('.');
    let container = this.ensureForm().get('Fields');
    let parent = null;
    for (const part of parts.slice(0, -1)) {
      let next = dictsIn(container).find((o) => o.get('T').isString() && o.get('T').asString() === part);
      if (!next) {
        next = pdfDoc.addObject(pdfDoc.newDictionary());
        next.put('T', this.string(part));
        if (parent) next.put('Parent', parent);
        container.push(next);
      }
      if (!next.get('Kids').isArray()) next.put('Kids', pdfDoc.newArray());
      parent = next;
      container = next.get('Kids');
    }
    node.put('T', this.string(parts[parts.length - 1]));
    if (parent) node.put('Parent', parent);
    else node.delete('Parent');
    container.push(node);
  }

  /** Cabut simpul dari pohon dan urutan hitung; induk yang menjadi kosong ikut dicabut. */
  removeNode(node) {
    const form = getForm(this.pdfDoc);
    removeFromArray(form.get('CO'), keyOf(node));
    const parent = node.get('Parent');
    if (!parent.isDictionary()) {
      removeFromArray(form.get('Fields'), keyOf(node));
      return;
    }
    removeFromArray(parent.get('Kids'), keyOf(node));
    if (!parent.get('Kids').length) this.removeNode(parent);
  }

  /** Pisahkan kolom yang menyatu dengan widgetnya supaya bisa menampung widget lain. */
  splitMerged(field) {
    const node = field.nodes[0];
    const w = field.widgets.find((x) => x.key === keyOf(node));
    if (!w) return node;
    const dict = this.copyNode(node);
    const form = getForm(this.pdfDoc);
    const parent = dict.get('Parent');
    for (const arr of [parent.isDictionary() ? parent.get('Kids') : form.get('Fields'), form.get('CO')]) {
      const at = indexInArray(arr, w.key);
      if (at >= 0) arr.put(at, dict);
    }
    this.stripFieldKeys(w);
    dict.put('Kids', toArray(this.pdfDoc, [w.ref]));
    w.ref.put('Parent', dict);
    w.node = dict;
    field.nodes = [dict, ...field.nodes.slice(1)];
    this.model.byNode.set(keyOf(dict), field);
    return dict;
  }

  /** Simpul baru berisi sifat kolom (bukan sifat kotaknya) dari simpul lama. */
  copyNode(node) {
    const dict = this.pdfDoc.addObject(this.pdfDoc.newDictionary());
    for (const key of FIELD_KEYS) if (has(node.get(key))) dict.put(key, node.get(key));
    const scripts = VALUE_TRIGGERS.filter((k) => has(node.get('AA', k)));
    if (scripts.length) {
      dict.put('AA', this.pdfDoc.newDictionary());
      scripts.forEach((k) => dict.get('AA').put(k, node.get('AA', k)));
    }
    return dict;
  }

  stripFieldKeys(w) {
    FIELD_KEYS.forEach((key) => w.ref.delete(key));
    if (w.ref.get('AA').isDictionary()) {
      const aa = ownDict(this.pdfDoc, w.ref, 'AA');
      VALUE_TRIGGERS.forEach((k) => aa.delete(k));
    }
  }

  joinKid(field, w) {
    const node = this.splitMerged(field);
    if (!node.get('Kids').isArray()) node.put('Kids', this.pdfDoc.newArray());
    node.get('Kids').push(w.ref);
    w.ref.put('Parent', node);
    Object.assign(w, { node, field, type: field.type, name: field.name });
    field.widgets.push(w);
  }

  /** Kolom kosong baru di pohon; widgetnya menyusul lewat joinKid(). */
  addField(type, fullName, node) {
    this.insertNode(node, fullName);
    const field = { name: fullName, type, nodes: [node], widgets: [] };
    this.model.fields.push(field);
    this.model.byNode.set(keyOf(node), field);
    return field;
  }

  putOnPage(ref, pageIndex) {
    const pageRef = this.pdfDoc.findPage(pageIndex);
    ref.put('P', pageRef);
    if (!pageRef.get('Annots').isArray()) pageRef.put('Annots', this.pdfDoc.newArray());
    pageRef.get('Annots').push(ref);
  }

  takeOffPage(w) {
    const pageRef = this.pdfDoc.findPage(w.pageIndex);
    removeFromArray(pageRef.get('Annots'), w.key);
    if (!pageRef.get('Annots').length) pageRef.delete('Annots');
    this.pages.add(w.pageIndex);
  }

  /** Pindahkan kotak ke halaman lain dan kembalikan widget barunya; letaknya dipasang kemudian lewat applyLook(). */
  moveToPage(w, target) {
    const total = this.pdfDoc.countPages();
    const pageIndex = Math.trunc(core.finiteOr(target, -1));
    if (pageIndex < 0 || pageIndex >= total) throw new FormError(`Kolom ${quote(w.field.name)} diminta pindah ke halaman yang tidak ada. Dokumen ini punya ${total} halaman.`);
    this.takeOffPage(w);
    this.putOnPage(w.ref, pageIndex);
    eachStructureLink(this.pdfDoc, [w.ref], (link) => link.put('Pg', this.pdfDoc.findPage(pageIndex)));
    this.reload();
    const moved = this.model.byWidget.get(w.key);
    this.remember(moved);
    return moved;
  }

  /** Widget baru di halaman; bergabung ke kolom senama bila sudah ada. */
  addWidget(type, fullName, pageIndex, rect) {
    const { pdfDoc } = this;
    const existing = this.checkName(fullName, type);
    const ref = pdfDoc.addObject(pdfDoc.newDictionary());
    ref.put('Type', this.name('Annot'));
    ref.put('Subtype', this.name('Widget'));
    ref.put('Rect', toArray(pdfDoc, rect.map((v) => +v.toFixed(3))));
    ref.put('F', AF.PRINT);
    this.putOnPage(ref, pageIndex);
    const w = { ref, key: keyOf(ref), pageIndex, widgetIndex: this.model.widgets.filter((x) => x.pageIndex === pageIndex).length, name: fullName, type };
    if (existing) {
      this.joinKid(existing, w);
    } else {
      // Grup radio punya simpul induk sendiri karena nilainya milik grup, bukan milik satu tombol.
      const node = type === 'radio' ? pdfDoc.addObject(pdfDoc.newDictionary()) : ref;
      node.put('FT', this.name(FIELD_TYPE[type]));
      if (FIELD_FLAGS[type]) node.put('Ff', FIELD_FLAGS[type]);
      const field = this.addField(type, fullName, node);
      if (node === ref) {
        Object.assign(w, { node, field });
        field.widgets.push(w);
      } else {
        this.joinKid(field, w);
      }
    }
    this.model.widgets.push(w);
    this.model.byWidget.set(w.key, w);
    this.model.byUid.set(uidOf(w), w);
    this.remember(w);
    this.mark(w);
    return { w, joined: Boolean(existing) };
  }

  /** Lepas widget dari kolomnya (halaman tidak disentuh). Kolom tanpa widget tersisa ikut hilang. */
  detachWidget(w) {
    if (w.key !== keyOf(w.node)) {
      removeFromArray(w.node.get('Kids'), w.key);
      if (w.node.get('Kids').length) return;
    }
    this.removeNode(w.node);
  }

  /** Hapus widget dari halaman dan kolomnya. Panggil reload() sesudahnya. */
  deleteWidget(w) {
    const { field } = w;
    this.assertUnsigned(w);
    const rest = field.widgets.filter((x) => x !== w);
    const values = isToggleType(field.type) ? rest.map(exportValueOf) : [];
    const wasOn = isToggleType(field.type) && isChecked(w);
    detachFromStructure(this.pdfDoc, [w.ref]);
    this.detachWidget(w);
    this.takeOffPage(w);
    field.widgets = rest;
    if (values.length) {
      if (has(inherited(field, 'Opt'))) this.renameStates(field, values); // /Opt harus tetap sejajar dengan /Kids
      if (wasOn && !rest.some(isChecked)) this.writeToggle(field, null);
    }
  }

  dropEmptyForm() {
    const form = getForm(this.pdfDoc);
    if (!has(form.get('XFA')) && !form.get('Fields').length) core.getCatalog(this.pdfDoc).delete('AcroForm');
  }

  /**
   * Ganti nama seperti di Acrobat: `whole` memindahkan semua kotak kolom itu, selain itu hanya kotak `w`
   * yang dilepas dari grupnya. Nama yang sudah dipakai kolom sejenis berarti digabung ke sana.
   */
  rename(w, newName, whole) {
    const name = cleanName(newName);
    const { field, node } = w;
    const old = field.name;
    if (!name) throw new FormError(`Nama baru untuk kolom ${quote(old)} masih kosong.`);
    if (name === old) return;
    const target = this.checkName(name, field.type);
    const toggle = isToggleType(field.type);
    const siblings = field.widgets.filter((x) => keyOf(x.node) === keyOf(node));
    const moving = whole ? siblings : [w];
    const staying = siblings.filter((x) => !moving.includes(x));
    const before = toggle ? null : this.currentValue(field, node);
    if (toggle) this.ensureStates(field);

    if (!target && !staying.length) {
      this.relocate(node, old, name);
    } else {
      const exported = new Map(toggle ? siblings.map((x) => [x, exportValueOf(x)]) : []);
      const active = toggle ? moving.find(isChecked) : null;
      const home = target || this.addField(field.type, name, this.copyNode(node));
      if (toggle && !target) ['Opt', 'DV'].forEach((k) => home.nodes[0].delete(k));
      for (const x of moving) {
        const merged = x.key === keyOf(x.node);
        this.detachWidget(x);
        if (merged) this.stripFieldKeys(x);
        this.joinKid(home, x);
        this.mark(x);
      }
      field.widgets = field.widgets.filter((x) => !moving.includes(x));
      if (toggle) {
        this.renameStates(home, home.widgets.map((x) => exported.get(x) ?? exportValueOf(x)));
        this.writeToggle(home, home.widgets.find((x) => !exported.has(x) && isChecked(x)) || active || null);
        if (staying.length) {
          this.renameStates(field, staying.map((x) => exported.get(x)));
          this.writeToggle(field, staying.find(isChecked) || null);
        }
      } else if (target && before.length && !this.isSame(target, before)) {
        if (!this.currentValue(target).length) this.write(target, before);
        else this.warn(`Kolom ${quote(old)} digabung ke ${quote(name)} dan mengikuti isinya. Isi lama "${[].concat(before).join(', ')}" tidak dipakai.`);
      }
    }
    this.reload();
    if (!this.model.find(old).length) this.renameReferences(old, name);
  }

  relocate(node, old, name) {
    const folder = (s) => s.split('.').slice(0, -1).join('.');
    if (folder(name) === folder(old) && node.get('T').isString()) {
      node.put('T', this.string(name.split('.').pop()));
      return;
    }
    // Sifat yang diwarisi dari kelompok lama harus ikut, karena kelompok barunya belum tentu punya.
    for (const key of INHERITABLE) if (!has(node.get(key)) && has(node.getInheritable(key))) node.put(key, node.getInheritable(key));
    const order = getForm(this.pdfDoc).get('CO');
    const calculated = indexInArray(order, keyOf(node)) >= 0;
    this.removeNode(node);
    this.insertNode(node, name);
    if (calculated) order.push(node);
  }

  /** Rumus dan tombol reset menyebut kolom dengan namanya; ikut diganti supaya tetap bekerja. */
  renameReferences(old, name) {
    const swap = (js) => js.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (q) => (q.slice(1, -1) === old ? jsLiteral(name) : q));
    for (const field of this.model.fields) {
      for (const dict of [...field.nodes, ...field.widgets.map((w) => w.ref)]) {
        for (const k of VALUE_TRIGGERS) {
          const js = textOf(dict.get('AA', k, 'JS'));
          if (js.includes(old) && swap(js) !== js) ownDict(this.pdfDoc, ownDict(this.pdfDoc, dict, 'AA'), k).put('JS', this.string(swap(js)));
        }
        const listed = dict.get('A', 'Fields');
        if (listed.isArray()) for (let i = 0; i < listed.length; i++) if (listed.get(i).isString() && listed.get(i).asString() === old) listed.put(i, this.string(name));
      }
    }
  }

  /** `names`: kolom yang ada sebelum dokumen diubah. Rumus yang menyebut kolom yang tidak ada tidak akan pernah terhitung. */
  checkFormulas(names) {
    const known = new Set();
    for (const { name } of this.model.fields) name.split('.').forEach((_part, i, all) => known.add(all.slice(0, i + 1).join('.')));
    for (const field of this.model.fields) {
      const missing = formulaNames(field).filter((n) => !known.has(n));
      const lost = missing.filter((n) => names.has(n));
      if (lost.length) this.warn(`Rumus kolom ${quote(field.name)} masih menyebut ${listNames(lost)} yang sudah dihapus, jadi tidak bisa dihitung lagi.`);
      else if (missing.length && this.formulas.has(scriptOf(field, 'C'))) throw new FormError(`Rumus kolom ${quote(field.name)} menyebut ${listNames(missing)} yang tidak ada di dokumen ini. Periksa nama kolomnya.`);
    }
  }

  /**
   * Beri nilai ekspor pada tiap kotak sebuah grup. Nilai yang tidak aman dijadikan nama PDF (huruf non-ASCII,
   * "Off") disimpan di /Opt dan keadaannya dinamai dengan nomor urut, seperti yang dilakukan Acrobat.
   */
  renameStates(field, values) {
    const node = field.nodes[0];
    const on = field.widgets.find(isChecked);
    const dv = nameOf(node.get('DV'));
    const byDefault = field.widgets.find((w) => dv && dv !== 'Off' && onStateOf(w.ref) === dv);
    const useOpt = values.some((v) => !/^[\x21-\x7e]+( [\x21-\x7e]+)*$/.test(v) || /^off$/i.test(v));
    const order = field.widgets.map(kidIndexOf);
    field.widgets.forEach((w, i) => {
      const state = useOpt ? String(order[i]) : values[i];
      if (!statesOf(w.ref).some((s) => s.name !== 'Off')) this.drawStates(w, state);
      else if (onStateOf(w.ref) !== state) this.putStates(w, state);
    });
    if (useOpt) {
      const opt = Array(Math.max(...order) + 1).fill('');
      order.forEach((k, i) => (opt[k] = values[i]));
      node.put('Opt', toArray(this.pdfDoc, opt.map((v) => this.string(v))));
    } else {
      node.delete('Opt');
    }
    if (byDefault) node.put('DV', this.name(onStateOf(byDefault.ref)));
    this.writeToggle(field, on || null);
  }

  setTabMode(pageIndex, mode) {
    const code = { row: 'R', column: 'C', structure: 'S', annotation: '' }[mode];
    if (code === undefined) throw new FormError(`Urutan Tab "${mode ?? ''}" tidak dikenal. Pilih row, column, structure, atau annotation.`);
    const page = this.pdfDoc.findPage(pageIndex);
    if (tabModeOf(page) === mode) return;
    this.restructure();
    if (code) page.put('Tabs', this.name(code));
    else page.delete('Tabs');
  }

  /**
   * 'row' | 'column' | 'structure' | 'annotation' untuk semua halaman berkolom, atau per halaman:
   * [{ pageIndex, mode }] seperti yang diberikan inspectFormFields, dan [{ pageIndex, order: [widgetIndex, …] }] untuk
   * urutan manual. Nomornya menurut dokumen asal (lihat `numbering`); kotak yang tidak disebut menyusul di belakang.
   */
  setTabOrder(input) {
    if (typeof input === 'string') {
      for (const i of new Set(this.model.widgets.map((w) => w.pageIndex))) this.setTabMode(i, input);
      return;
    }
    const total = this.pdfDoc.countPages();
    for (const { pageIndex, order, mode } of input) {
      if (!(pageIndex >= 0 && pageIndex < total)) throw new FormError(`Urutan Tab diminta untuk halaman yang tidak ada. Dokumen ini punya ${total} halaman.`);
      if (!order) {
        this.setTabMode(pageIndex, mode);
        continue;
      }
      const keys = this.numbering.get(pageIndex) || [];
      if (order.some((i) => keys[i] === undefined)) throw new FormError(`Urutan Tab di halaman ${pageIndex + 1} menyebut kolom yang tidak ada. Muat ulang daftar kolom lalu atur lagi.`, 'FIELD_NOT_FOUND');
      const here = this.model.widgets.filter((w) => w.pageIndex === pageIndex);
      const picked = order.map((i) => this.model.byWidget.get(keys[i])).filter((w) => here.includes(w)); // yang baru saja dihapus atau pindah halaman gugur
      const sorted = [...new Set([...picked, ...here])];
      if (!sorted.length) continue;
      const pageRef = this.pdfDoc.findPage(pageIndex);
      if (tabModeOf(pageRef) === 'annotation' && sorted.every((w, i) => w === here[i])) continue;
      this.restructure();
      const annots = pageRef.get('Annots');
      here
        .map((w) => indexInArray(annots, w.key))
        .sort((a, b) => a - b)
        .forEach((slot, i) => annots.put(slot, sorted[i].ref));
      pageRef.delete('Tabs'); // tanpa /Tabs, tombol Tab mengikuti urutan anotasi
    }
    this.reload();
  }

  // --- sifat -------------------------------------------------------------------
  setFlag(field, bit, on) {
    const next = on ? flagsOf(field) | bit : flagsOf(field) & ~bit;
    field.nodes.forEach((n) => n.put('Ff', next));
    for (const w of field.widgets) if (w.key !== keyOf(w.node)) w.ref.delete('Ff');
  }

  dropTrigger(dict, trigger) {
    if (!dict.get('AA').isDictionary()) return;
    const aa = ownDict(this.pdfDoc, dict, 'AA');
    aa.delete(trigger);
    let left = 0;
    aa.forEach(() => left++);
    if (!left) dict.delete('AA');
  }

  setScript(field, trigger, js) {
    for (const dict of [...field.nodes, ...field.widgets.map((w) => w.ref)]) this.dropTrigger(dict, trigger);
    if (!js) return;
    for (const node of field.nodes) {
      const action = this.pdfDoc.newDictionary();
      action.put('S', this.name('JavaScript'));
      action.put('JS', this.string(js));
      ownDict(this.pdfDoc, node, 'AA').put(trigger, action);
    }
  }

  setOptions(field, p) {
    const old = optionItemsOf(field);
    const items = optionsFrom(p, old);
    const free = field.type === 'dropdown' && flagsOf(field) & FF.EDIT;
    if (!items.length && !free) throw new FormError(`Kolom ${quote(field.name)} belum punya pilihan. Isi daftar pilihannya dulu.`);
    if (flagsOf(field) & FF.SORT) items.sort((a, b) => a.label.localeCompare(b.label, 'id', { numeric: true }));
    for (const node of field.nodes) {
      node.put('Opt', toArray(this.pdfDoc, items.map((o) => (o.value === o.label ? this.string(o.label) : toArray(this.pdfDoc, [this.string(o.value), this.string(o.label)])))));
      node.delete('TI');
    }
    if (free) return;
    const gone = (values) => values.filter((v) => !items.some((o) => o.value === v));
    const namesOf = (values) => values.map((v) => old.find((o) => o.value === v)?.label || v).join(', ');
    const current = rawValuesOf(field);
    const lost = gone(current);
    const lostDefault = gone(rawValuesOf(field, 'DV'));
    if (lostDefault.length) field.nodes.forEach((node) => node.delete('DV'));
    if (lost.length) {
      this.write(field, current.filter((v) => !lost.includes(v)));
      this.warn(`Isi "${namesOf(lost)}" di kolom ${quote(field.name)} dikosongkan karena sudah tidak ada di daftar pilihannya.`);
    } else if (lostDefault.length) {
      this.warn(`Nilai bawaan "${namesOf(lostDefault)}" di kolom ${quote(field.name)} dihapus karena sudah tidak ada di daftar pilihannya.`);
    }
  }

  /** Pasang format baru dan tulis ulang isi lama menurut format itu. */
  setFormat(field, input) {
    const old = formatOf(field);
    const format = normalizeFormat(input);
    const before = field.type === 'text' ? this.currentValue(field) : '';
    const scripts = format ? formatScripts(format) : {};
    for (const k of ['K', 'F']) this.setScript(field, k, scripts[k]);
    // Skrip pemeriksaan buatan aplikasi lain bukan bagian dari format; ia hanya mengalah pada batas min/maks yang baru.
    const check = scriptOf(field, 'V').trim();
    const foreign = check && parseAfCall(check)?.fn !== 'AFRange_Validate';
    if (!foreign || scripts.V) this.setScript(field, 'V', scripts.V);
    if (foreign && scripts.V) this.warn(`Skrip pemeriksaan isi di kolom ${quote(field.name)} diganti dengan batas angka yang baru.`);
    if (!before) return;
    const stored = (old?.type === 'number' || old?.type === 'percent') && CANONICAL_NUMBER.test(before);
    const numeric = format?.type === 'number' || format?.type === 'percent';
    const meant = old?.type === 'date' ? parseDateText(before, old.pattern) || before : stored && !numeric ? displayText(before, old) : before;
    try {
      const next = format || stored ? this.normalizeText(field, format ? meant : displayText(before, old), { canonical: stored, format }) : before;
      if (next !== before) this.write(field, next);
    } catch (err) {
      if (!(err instanceof FormError)) throw err;
      this.warn(`Isi kolom ${quote(field.name)} ("${before}") tidak cocok dengan format barunya. Periksa lalu isi ulang.`);
    }
  }

  setCalculation(field, spec) {
    const order = getForm(this.pdfDoc).get('CO');
    field.nodes.forEach((n) => removeFromArray(order, keyOf(n)));
    const js = spec ? calculationScript(spec) : null;
    this.setScript(field, 'C', js);
    if (!js) return;
    this.formulas.add(js);
    const form = this.ensureForm();
    if (!form.get('CO').isArray()) form.put('CO', this.pdfDoc.newArray());
    form.get('CO').push(field.nodes[0]);
    this.changedNames.add(field.name);
  }

  setAction(w, spec) {
    const { pdfDoc } = this;
    const label = quote(w.field.name);
    if (has(w.ref.get('A', 'Next'))) this.warn(`Tombol ${label} semula menjalankan beberapa aksi berurutan. Semuanya diganti dengan aksi yang baru.`);
    w.ref.delete('A');
    this.dropTrigger(w.ref, 'U'); // tempat lain untuk aksi klik; dipakai pembaca PDF bila /A tidak ada
    if (!spec || spec.type === 'none') return;
    const a = pdfDoc.newDictionary();
    const named = Object.keys(NAMED_ACTIONS).find((k) => NAMED_ACTIONS[k] === spec.type);
    if (spec.type === 'reset') {
      const names = [].concat(spec.fields || []).filter(Boolean);
      a.put('S', this.name('ResetForm'));
      if (names.length) {
        a.put('Fields', toArray(pdfDoc, names.map((n) => this.string(n))));
        a.put('Flags', spec.exclude ? 1 : 0);
      }
    } else if (spec.type === 'url') {
      a.put('S', this.name('URI'));
      a.put('URI', this.string(cleanUri(spec.uri ?? spec.url, label)));
    } else if (spec.type === 'page') {
      const total = pdfDoc.countPages();
      const index = Math.trunc(core.finiteOr(spec.pageIndex, -1));
      if (index < 0 || index >= total) throw new FormError(`Halaman tujuan tombol ${label} tidak ada. Dokumen ini punya ${total} halaman.`);
      a.put('S', this.name('GoTo'));
      a.put('D', toArray(pdfDoc, [pdfDoc.findPage(index), this.name('Fit')]));
    } else if (named) {
      a.put('S', this.name('Named'));
      a.put('N', this.name(named));
    } else {
      throw new FormError(`Aksi tombol "${spec.type}" tidak didukung. Pilih ${listNames(['reset', 'url', 'page', ...Object.values(NAMED_ACTIONS)], 10)}.`);
    }
    w.ref.put('A', a);
  }

  /** Kotak norm → /Rect. Kotak yang terlalu kecil memakai ukuran cadangan; yang keluar halaman digeser masuk. */
  placeRect(frame, box, fallback) {
    const size = (norm, spare, full) => Math.min(full, norm * full >= 4 ? norm * full : spare * full);
    const w = size(box.wNorm, fallback.wNorm, frame.width);
    const h = size(box.hNorm, fallback.hNorm, frame.height);
    const x = core.clamp(box.xNorm * frame.width, 0, frame.width - w);
    const top = core.clamp(box.yNorm * frame.height, 0, frame.height - h);
    return frame.userRect({ x, y: frame.height - top - h, w, h });
  }

  /** Sifat milik satu kotak: letak, warna, font, bingkai, keterlihatan, dan aksi tombol. */
  applyLook(w, p) {
    const { pdfDoc } = this;
    const { type } = w.field;
    const d = w.ref;
    const frame = this.frame(w.pageIndex);
    let repaint = isGiven(p, PAINT_KEYS);

    if (isGiven(p, BOX_KEYS)) {
      const old = rectOf(d.get('Rect'));
      const cur = normRect(frame, old);
      const rect = this.placeRect(frame, Object.fromEntries(BOX_KEYS.map((k) => [k, core.finiteOr(p[k], cur[k])])), cur);
      d.put('Rect', toArray(pdfDoc, rect.map((v) => +v.toFixed(3))));
      repaint ||= Math.abs(rect[2] - rect[0] - (old[2] - old[0])) > 0.01 || Math.abs(rect[3] - rect[1] - (old[3] - old[1])) > 0.01;
      this.pages.add(w.pageIndex);
    }
    if (isGiven(p, ['borderColor', 'backgroundColor', 'rotation', 'caption', 'checkStyle'])) {
      const mk = ownDict(pdfDoc, d, 'MK');
      for (const [prop, key] of [['borderColor', 'BC'], ['backgroundColor', 'BG']]) {
        if (p[prop] === undefined) continue;
        if (isNoColor(p[prop])) mk.delete(key);
        else mk.put(key, toArray(pdfDoc, core.hexToRgb01(p[prop], '#000000')));
      }
      // Ditulis juga bila 0; tanpa /R, readStyle() akan membaca arah lama dari matriks tampilannya.
      if (p.rotation !== undefined) mk.put('R', (((Math.round(core.finiteOr(p.rotation, 0) / 90) * 90 + frame.rotation) % 360) + 360) % 360);
      if (p.caption !== undefined && type === 'button') mk.put('CA', this.string(p.caption ?? ''));
      if (p.checkStyle !== undefined && isToggleType(type)) {
        if (!MARKS[p.checkStyle]) throw new FormError(`Bentuk tanda "${p.checkStyle}" tidak dikenal. Pilih ${listNames(Object.keys(MARKS), 6)}.`);
        mk.put('CA', this.string(MARKS[p.checkStyle]));
      }
    }
    if (isGiven(p, ['borderWidth', 'borderStyle'])) {
      const old = readStyle(pdfDoc, d);
      const style = p.borderStyle ?? old.borderStyle;
      const code = Object.keys(BORDER_STYLES).find((k) => BORDER_STYLES[k] === style);
      if (!code) throw new FormError(`Gaya bingkai "${style}" tidak dikenal. Pilih ${listNames(Object.values(BORDER_STYLES), 6)}.`);
      const bs = ownDict(pdfDoc, d, 'BS');
      bs.put('S', this.name(code));
      bs.put('W', core.clamp(core.finiteOr(p.borderWidth, old.borderWidth), 0, 20));
      if (code === 'D' && !has(bs.get('D'))) bs.put('D', toArray(pdfDoc, [3]));
      d.delete('Border');
    }
    if (isGiven(p, ['fontFamily', 'bold', 'italic', 'fontSize', 'textColor'])) d.put('DA', this.string(this.defaultAppearance(w, p)));
    if (p.align !== undefined) {
      const q = typeof p.align === 'string' ? Math.max(ALIGNMENTS.indexOf(p.align.toLowerCase()), ['0', '1', '2'].indexOf(p.align)) : p.align;
      if (![0, 1, 2].includes(q)) throw new FormError(`Perataan "${p.align}" tidak dikenal. Pilih left, center, atau right.`);
      d.put('Q', q);
    }
    if (isGiven(p, ['visibility', 'locked'])) {
      let flags = intOf(d.get('F'), 0);
      const flag = (bit, on) => (flags = on ? flags | bit : flags & ~bit);
      if (p.visibility !== undefined) {
        if (!/^(visible|hidden|screen|print)$/.test(p.visibility)) throw new FormError(`Keterlihatan "${p.visibility}" tidak dikenal. Pilih visible, hidden, screen, atau print.`);
        flag(AF.HIDDEN, p.visibility === 'hidden');
        flag(AF.PRINT, p.visibility === 'visible' || p.visibility === 'print');
        flag(AF.NO_VIEW, p.visibility === 'print');
      }
      if (p.locked !== undefined) flag(AF.LOCKED, Boolean(p.locked));
      d.put('F', flags);
      this.pages.add(w.pageIndex);
    }
    if (p.action !== undefined && type === 'button') this.setAction(w, p.action);
    if (!repaint) return;
    if (isToggleType(type) && has(d.get('AP', 'N'))) this.ensureStates(w.field);
    if (type === 'button' && hasIcon(d) && isGiven(p, PAINT_KEYS)) this.warn(`Tombol ${quote(w.field.name)} memakai gambar, jadi gambarnya dipertahankan dan perubahan warna atau teksnya tidak terlihat.`);
    this.mark(w);
  }

  /** /DA baru untuk sebuah widget; sifat yang tidak disebut tetap seperti semula. */
  defaultAppearance(w, p) {
    const form = this.ensureForm();
    const da = parseDefaultAppearance(textOf(w.ref.getInheritable('DA')) || textOf(form.get('DA')));
    if (p.textColor) da.color = core.hexToRgb01(p.textColor, '#000000');
    if (isToggleType(w.field.type)) return buildDefaultAppearance({ ...da, font: this.studio.standardFont('ZaDb'), size: 0 });
    if (isGiven(p, ['fontFamily', 'bold', 'italic']) || !da.font) {
      const now = fontInfoOf(this.pdfDoc, w.ref, da.font || 'Helv');
      const family = p.fontFamily || now.fontFamily;
      const found = fontCatalog.resolveFontDescriptor(family).family;
      if (loosen(found) !== loosen(family) && !standardFamily(family)) this.warn(`Font ${quote(family)} tidak terpasang di komputer ini, jadi dipakai ${found}.`);
      da.font = this.studio.formFont(family, p.bold ?? now.bold, p.italic ?? now.italic);
    }
    if (p.fontSize !== undefined) da.size = core.clamp(core.finiteOr(p.fontSize, 0), 0, 300);
    return buildDefaultAppearance(da);
  }

  /** Nilai yang dipasang kembali saat formulir dikosongkan. */
  setDefault(w, value) {
    const { field } = w;
    const toggle = isToggleType(field.type);
    const next = this.normalize(field, w, value);
    const list = [].concat(next ?? []).filter((v) => v !== '');
    // Panel sifat mengirim tiap kotak: "bukan bawaan" dari satu kotak tidak boleh membatalkan kotak segrup yang baru dijadikan bawaan.
    if (toggle && !list.length && this.defaulted.has(field.name)) return;
    if (list.length) this.defaulted.add(field.name);
    for (const node of field.nodes) {
      if (!list.length) node.delete('DV');
      else if (toggle) node.put('DV', this.name(onStateOf(next.ref)));
      else node.put('DV', list.length > 1 ? toArray(this.pdfDoc, list.map((v) => this.string(v))) : this.string(list[0]));
    }
  }

  /** Sifat milik kolom; berlaku untuk semua kotaknya. */
  applyFieldProps(w, p) {
    const { field } = w;
    const { type } = field;
    const label = quote(field.name);
    const flag = (prop, bit, invert = false) => p[prop] !== undefined && this.setFlag(field, bit, Boolean(p[prop]) !== invert);
    if (p.tooltip !== undefined) field.nodes.forEach((n) => (p.tooltip ? n.put('TU', this.string(p.tooltip)) : n.delete('TU')));
    flag('readOnly', FF.READ_ONLY);
    flag('required', FF.REQUIRED);
    flag('noExport', FF.NO_EXPORT);
    if (type === 'text') {
      flag('multiline', FF.MULTILINE);
      flag('password', FF.PASSWORD);
      // Bendera comb tanpa batas karakter tidak berlaku; jangan sampai hidup sendiri saat batasnya baru diisi.
      if (p.maxLength !== undefined && !p.comb && flagsOf(field) & FF.COMB && !maxLengthOf(field)) this.setFlag(field, FF.COMB, false);
      if (p.maxLength !== undefined) {
        const max = Math.max(0, Math.trunc(core.finiteOr(p.maxLength, 0)));
        field.nodes.forEach((n) => (max ? n.put('MaxLen', max) : n.delete('MaxLen')));
        const length = [...this.currentValue(field)].length;
        if (max && length > max) this.warn(`Isi kolom ${label} sekarang ${length} karakter, lebih panjang dari batas barunya (${max}).`);
      }
      flag('comb', FF.COMB);
      const combed = flagsOf(field) & FF.COMB;
      if (combed && isGiven(p, ['comb', 'maxLength']) && !maxLengthOf(field)) throw new FormError(`Kolom ${label} yang memakai satu kotak per huruf harus punya jumlah karakter maksimal (maxLength).`);
      if (combed && isGiven(p, ['comb', 'multiline', 'password']) && flagsOf(field) & (FF.MULTILINE | FF.PASSWORD)) throw new FormError(`Kolom ${label} tidak bisa memakai satu kotak per huruf sekaligus multi-baris atau kata sandi.`);
    }
    if (type === 'dropdown') flag('editable', FF.EDIT);
    if (type === 'listbox') flag('multiSelect', FF.MULTI_SELECT);
    if (type === 'dropdown' || type === 'listbox') {
      flag('sort', FF.SORT);
      if (isGiven(p, ['options', 'optionItems'])) this.setOptions(field, p);
    }
    if (type === 'radio') flag('allowNone', FF.NO_TOGGLE_OFF, true);
    if (type === 'text' || type === 'dropdown') {
      if (p.calculation !== undefined) this.setCalculation(field, p.calculation);
      if (p.format !== undefined) this.setFormat(field, p.format);
    }
    if (p.defaultValue !== undefined && isFillable(type)) this.setDefault(w, p.defaultValue);
    if (isGiven(p, REPAINT_PROPS)) field.widgets.forEach((x) => this.mark(x));
  }

  /**
   * Ubah kolom yang sudah ada. Permintaan lewat `fieldName` berlaku untuk semua kotak kolom itu.
   *
   * `before` = keadaan tiap kotak sebelum permintaan ini dikerjakan. Panel sifat mengirim balik semua yang dibacanya,
   * jadi hanya yang berbeda dari keadaan itu yang ditulis. Menulis ulang sisanya akan menghapus skrip dan rantai aksi
   * buatan aplikasi lain, atau membatalkan perubahan yang baru dibuat lewat kotak lain milik kolom yang sama.
   * `together`: semua kotak lain di grupnya juga diminta berganti nama menjadi nama yang sama.
   * Mengembalikan true bila ada yang diubah.
   */
  edit(target, request, before, together = false) {
    let widgets = this.locate(target);
    let [w] = widgets;
    const whole = !target.uid && target.widgetIndex === undefined;
    const was = widgets.map((x) => before.get(x.key) || this.describe(x));
    const changes = was.map((now) => changedProps(request, now));
    const [p] = changes;
    const keys = changes.flatMap(Object.keys);
    const label = quote(w.field.name);
    if (keys.length) this.assertUnsigned(w);
    const design = keys.filter((k) => !FILL_KEYS.includes(k));
    const harmless = (k) => PAINT_KEYS.includes(k) || k === 'visibility' || k === 'locked' || (k === 'readOnly' && p.readOnly);
    if (design.length) this.restructure(design.every(harmless) && !this.isLocked(w.field));
    const kind = request.kind || request.type;
    if (kind && kind !== w.type && kindOf({ kind }).type !== w.type) throw new FormError(`Jenis kolom ${label} tidak bisa diubah. Hapus lalu buat kolom baru dengan jenis yang diinginkan.`);
    if (whole && widgets.length > 1 && keys.some((k) => PLACE_KEYS.includes(k))) throw new FormError(`Kolom ${label} punya ${widgets.length} kotak. Sebutkan kotak mana yang dipindah.`);
    if (p.pageIndex !== undefined) {
      w = this.moveToPage(w, p.pageIndex);
      widgets = [w];
      changes[0] = { ...pickKeys(was[0], [...BOX_KEYS, 'rotation']), ...p }; // halaman tujuannya bisa berbeda ukuran dan putaran
    }
    const { field } = w;
    // Nilai ekspor dulu, karena nilai bawaan di permintaan yang sama sudah menyebut nilai barunya.
    if (p.exportValue !== undefined && isToggleType(field.type)) this.setExportValue(whole ? widgets : [w], p.exportValue);
    this.applyFieldProps(w, p);
    widgets.forEach((x, i) => this.applyLook(x, changes[i]));
    // Ganti nama dulu: kotak yang dilepas dari grupnya tidak boleh ikut mengubah isi kotak yang tinggal.
    let box = w;
    let follows = false;
    if (p.name !== undefined) {
      const target = this.model.find(cleanName(p.name)).find((f) => f !== field);
      follows = Boolean(target) && !isToggleType(field.type) && this.currentValue(target).length > 0;
      this.rename(w, p.name, whole || together);
      box = this.model.byWidget.get(w.key);
    }
    const value = p.value === undefined && isToggleType(field.type) ? p.checked : p.value;
    if (value !== undefined && isFillable(field.type) && !this.isUntouched(box, value)) {
      if (follows) this.warn(`Kolom ${quote(box.name)} sudah berisi "${valueOf(box).displayValue}", jadi isi "${[].concat(value).join(', ')}" tidak dipakai.`);
      else this.setValue(box.field, value, { widget: box });
    }
    return keys.length > 0;
  }

  setExportValue(widgets, input) {
    const [{ field }] = widgets;
    const value = String(input ?? '').trim();
    if (!value) throw new FormError(`Nilai ekspor kolom ${quote(field.name)} tidak boleh kosong.`);
    if (new Set(widgets.map(exportValueOf)).size > 1) throw new FormError(`Kolom ${quote(field.name)} punya ${widgets.length} pilihan. Sebutkan kotak mana yang nilai ekspornya diubah.`);
    this.ensureStates(field);
    const values = field.widgets.map((x) => (widgets.includes(x) ? value : exportValueOf(x)));
    if (field.type === 'radio' && new Set(values).size < values.length) this.setFlag(field, FF.IN_UNISON, true);
    this.renameStates(field, values);
  }

  /** Buat kolom baru. Mengembalikan jumlah kotak yang dibuat. */
  create(spec) {
    const { type, props } = kindOf(spec);
    const p = { ...props, ...spec };
    if (type !== 'signature' || this.limits.sealed) this.restructure(); // menyiapkan kolom tanda tangan berikutnya diizinkan
    const toggle = isToggleType(type);
    const fullName = cleanName(p.name) || this.freeName(type);
    const known = this.model.find(fullName).length > 0;
    const spots = placementsOf(type, p, this.pdfDoc.countPages());
    if ((type === 'dropdown' || type === 'listbox') && !isGiven(p, ['options', 'optionItems'])) p.options = [];
    let picked = null;
    let field = null;
    for (const spot of spots) {
      const frame = this.frame(spot.pageIndex);
      const [w0, h0] = DEFAULT_SIZE[p.multiline ? 'multiline' : type];
      const spare = { xNorm: 0.1, yNorm: 0.1, wNorm: w0 / frame.width, hNorm: h0 / frame.height };
      const rect = this.placeRect(frame, Object.fromEntries(BOX_KEYS.map((k) => [k, core.finiteOr(spot[k], spare[k])])), spare);
      const { w, joined } = this.addWidget(type, fullName, spot.pageIndex, rect);
      field = w.field;
      const turn = Math.round((frame.rotation + core.finiteOr(spot.rotation ?? p.rotation, 0)) / 90);
      const height = turn % 2 ? rect[2] - rect[0] : rect[3] - rect[1];
      const single = type === 'dropdown' || (type === 'text' && !p.multiline);
      this.applyLook(w, {
        rotation: 0,
        borderColor: '#64748b',
        borderWidth: 1,
        borderStyle: 'solid',
        textColor: '#000000',
        fontSize: type === 'button' || (single && height < 15) ? 0 : 11,
        ...(type === 'button' ? { backgroundColor: '#e2e8f0', caption: fullName } : {}),
        ...(toggle ? { checkStyle: type === 'radio' ? 'circle' : 'check' } : {}),
        ...pickKeys(p, LOOK_KEYS),
        ...pickKeys(spot, LOOK_KEYS),
      });
      if (joined) this.checkJoined(w, p, known);
      else this.applyFieldProps(w, pickKeys(p, toggle ? FIELD_PROPS.filter((k) => k !== 'defaultValue') : FIELD_PROPS));
      if (!toggle) continue;

      const used = field.widgets.filter((x) => x !== w).map(exportValueOf);
      let value = String(spot.exportValue ?? p.exportValue ?? '').trim();
      if (!value) {
        value = type === 'radio' ? 'Pilihan1' : 'Yes';
        for (let n = 2; type === 'radio' && used.includes(value); n++) value = `Pilihan${n}`;
      }
      if (type === 'radio' && used.includes(value)) this.setFlag(field, FF.IN_UNISON, true);
      this.renameStates(field, [...used, value]);
      const asked = spot.checked ?? p.checked ?? spot.value ?? p.value;
      if (asked === true || (isSet(asked) && (asked === value || asked === spot.label || (type === 'checkbox' && ON_WORDS.test(String(asked)))))) picked = w;
    }
    if (toggle) {
      if (picked) this.writeToggle(field, picked);
      // Kotak tambahan untuk grup lama yang bukan bawaan tidak membatalkan pilihan bawaan grup itu.
      if (p.defaultValue !== undefined && (isSet(p.defaultValue) || !known)) this.setDefault(picked || field.widgets[0], p.defaultValue);
    } else if (isFillable(type) && isSet(p.value) && !this.currentValue(field).length) {
      if (type === 'text' && flagsOf(field) & FF.PASSWORD) this.warn(`Isi kolom kata sandi ${quote(fullName)} tidak disimpan ke file, sesuai aturan format PDF.`);
      else this.setValue(field, p.value);
    }
    if (type === 'signature') {
      const form = this.ensureForm();
      form.put('SigFlags', intOf(form.get('SigFlags'), 0) | 1);
    }
    return spots.length;
  }

  /** Kotak baru bernama sama adalah tampilan lain dari kolom yang sudah ada, jadi isi dan pilihannya ikut kolom itu. */
  checkJoined(w, p, known) {
    const { field } = w;
    if (isToggleType(field.type) || !isFillable(field.type)) return;
    const name = quote(field.name);
    // Permintaan yang mengulang isi kolom itu berarti sengaja dibuat kembar.
    if (known && (p.value === undefined || !this.isUntouched(w, p.value))) this.warn(`Kolom ${name} sudah ada, jadi kotak baru selalu menampilkan isi yang sama. Pakai nama lain bila isinya harus berbeda.`);
    if (isSet(p.value) && this.currentValue(field).length && !this.isUntouched(w, p.value)) {
      this.warn(`Beberapa kotak bernama ${name} diisi berbeda. Semuanya berisi "${valueOf(w).displayValue}".`);
    }
    const asked = optionsFrom(p, optionItemsOf(field));
    if (asked.length && !sameList(asked.map((o) => o.value), optionItemsOf(field).map((o) => o.value))) {
      this.warn(`Kolom ${name} memakai daftar pilihan dari kotak pertamanya; daftar lain diabaikan.`);
    }
  }
}

// ============================================================================
// 10. RATAKAN (FLATTEN)
// ============================================================================
const MEDIA_ANNOTS = new Set(['Movie', 'Sound', 'Screen', 'RichMedia', '3D', 'Projection']);

const CONTENT_TOKEN = /%[^\r\n]*|\(|<[0-9A-Fa-f\s]*>|\/[^\s()<>[\]{}/%]*|[^\s()<>[\]{}/%]+/g;

/** Posisi "Q" yang tidak punya pasangan dan jumlah "q" yang belum ditutup di isi halaman. */
function scanGraphicsStates(text) {
  const stray = [];
  let depth = 0;
  CONTENT_TOKEN.lastIndex = 0;
  for (let m = CONTENT_TOKEN.exec(text); m; m = CONTENT_TOKEN.exec(text)) {
    const t = m[0];
    if (t === '(') {
      let level = 1;
      let i = CONTENT_TOKEN.lastIndex;
      for (; i < text.length && level; i++) {
        if (text[i] === '\\') i++;
        else if (text[i] === '(') level++;
        else if (text[i] === ')') level--;
      }
      CONTENT_TOKEN.lastIndex = i;
    } else if (t === 'ID') {
      // Data gambar inline berisi byte acak; lompat ke penutupnya.
      const end = text.slice(CONTENT_TOKEN.lastIndex).search(/\sEI(?=\s|$)/);
      CONTENT_TOKEN.lastIndex = end < 0 ? text.length : CONTENT_TOKEN.lastIndex + end + 3;
    } else if (t === 'q') {
      depth++;
    } else if (t === 'Q') {
      if (depth) depth--;
      else stray.push(m.index);
    }
  }
  return { stray, open: depth };
}

/**
 * Rapikan pasangan q/Q di isi halaman. Sebagian pembuat PDF lupa menutup "q" atau menulis "Q" berlebih;
 * tanpa dirapikan, gambar yang ditambahkan sesudahnya ikut tergeser atau terpotong.
 */
function balanceContents(pdfDoc, pageRef) {
  const contents = pageRef.get('Contents');
  const parts = contents.isArray() ? Array.from({ length: contents.length }, (_, i) => contents.get(i)).filter((p) => p.isStream()) : contents.isStream() ? [contents] : [];
  if (!parts.length) return;
  const text = parts.map((p) => readStreamBytes(p).toString('latin1')).join('\n');
  const { stray, open } = scanGraphicsStates(text);
  if (!stray.length && !open) return;
  const bytes = Buffer.from(`${text}\n${'Q '.repeat(open)}`, 'latin1');
  stray.forEach((at) => (bytes[at] = 0x20));
  pageRef.put('Contents', pdfDoc.addStream(bytes, {}));
}

/** Stream tampilan yang sedang berlaku untuk sebuah anotasi, atau null. */
function currentAppearance(ref) {
  const n = ref.get('AP', 'N');
  if (n.isStream()) return n;
  if (!n.isDictionary()) return null;
  const state = n.get(nameOf(ref.get('AS')) || 'Off');
  return state.isStream() ? state : null;
}

const transformBox = (m, [x0, y0, x1, y1]) => {
  const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

/**
 * Matriks yang menaruh tampilan anotasi tepat seperti di layar pada zoom 100% (ISO 32000, 12.5.5).
 * NoZoom memakai ukuran asli tampilan dan NoRotate membuatnya tetap tegak; keduanya berpangkal di
 * sudut kiri-atas /Rect.
 */
function appearanceMatrix(mupdf, ref, ap, rotation) {
  const [x0, y0, x1, y1] = rectOf(ref.get('Rect'));
  const flags = intOf(ref.get('F'), 0);
  const own = numbersOf(ap.get('Matrix'));
  const box = transformBox(own.length === 6 ? own : [1, 0, 0, 1, 0, 0], rectOf(ap.get('BBox')));
  const free = flags & AF.NO_ZOOM;
  const sx = free || box[2] <= box[0] ? 1 : (x1 - x0) / (box[2] - box[0]);
  const sy = free || box[3] <= box[1] ? 1 : (y1 - y0) / (box[3] - box[1]);
  const m = [sx, 0, 0, sy, x0 - box[0] * sx, (free ? y1 - (box[3] - box[1]) : y0) - box[1] * sy];
  if (!(flags & AF.NO_ROTATE) || !rotation) return m;
  const { concat, translate, rotate } = mupdf.Matrix;
  return concat(concat(concat(m, translate(-x0, -y1)), rotate(rotation)), translate(x0, y1));
}

/** Minta MuPDF membuat tampilan untuk komentar yang tidak membawanya, karena hanya itu yang bisa diratakan. */
function synthesiseAppearances(pdfDoc, pageIndex, keys) {
  const page = pdfDoc.loadPage(pageIndex);
  try {
    for (const annot of page.getAnnotations()) {
      if (keys.has(keyOf(annot.getObject()))) {
        annot.setFlags(annot.getFlags());
        annot.update();
      }
      core.destroyQuietly(annot);
    }
  } finally {
    core.destroyQuietly(page);
  }
}

/** File di dalam komentar lampiran dipindah ke daftar lampiran dokumen supaya tidak hilang bersama komentarnya. */
function rescueAttachment(pdfDoc, ref) {
  let spec = ref.get('FS');
  if (!spec.isDictionary() || !has(spec.get('EF'))) return false;
  if (!spec.isIndirect()) spec = pdfDoc.addObject(spec);
  const taken = new Set(Object.keys(pdfDoc.getEmbeddedFiles() || {}));
  const base = textOf(spec.get('UF')) || textOf(spec.get('F')) || 'lampiran';
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
  pdfDoc.insertEmbeddedFile(name, spec);
  return true;
}

function countAnnotations(pdfDoc) {
  let annots = 0;
  let widgets = 0;
  core.forEachPageObject(pdfDoc, (page) => {
    const list = page.get('Annots');
    if (!list.isArray()) return;
    for (let i = 0; i < list.length; i++) {
      const subtype = nameOf(list.get(i, 'Subtype'));
      if (subtype === 'Widget') widgets++;
      else if (subtype && subtype !== 'Link' && subtype !== 'Popup') annots++;
    }
  });
  return { annots, widgets };
}

/** Jadikan kolom formulir dan/atau komentar bagian tetap dari halaman. */
async function flattenPages(editor, { pageIndexes, forms, annots }, report) {
  const { mupdf, pdfDoc } = editor;
  const gone = { refs: [], widgets: [], annots: 0 };
  if (forms) editor.outdated.forEach((w) => editor.mark(w));
  editor.flush();
  const tally = { hiddenFields: [], cut: [], hiddenNotes: 0, texts: 0, files: 0, kept: new Set(), buttons: 0, signed: [] };
  for (let k = 0; k < pageIndexes.length; k++) {
    const i = pageIndexes[k];
    const pageRef = pdfDoc.findPage(i);
    const list = pageRef.get('Annots');
    const entries = [];
    for (let j = 0; list.isArray() && j < list.length; j++) {
      let ref = list.get(j);
      if (!ref.isDictionary()) continue;
      if (!ref.isIndirect()) {
        ref = pdfDoc.addObject(ref);
        list.put(j, ref);
      }
      const subtype = nameOf(ref.get('Subtype'));
      const w = subtype === 'Widget' ? editor.model.byWidget.get(keyOf(ref)) : null;
      const action = subtype === 'Link' ? 'keep' : subtype === 'Widget' ? (forms ? 'draw' : 'keep') : !annots ? 'keep' : subtype === 'Popup' ? 'drop' : subtype === 'Redact' || MEDIA_ANNOTS.has(subtype) ? 'refuse' : 'draw';
      entries.push({ ref, subtype, w, action });
    }
    const todo = entries.filter((e) => e.action === 'draw');
    if (todo.length) {
      const bare = todo.filter((e) => !has(e.ref.get('AP', 'N')));
      bare.filter((e) => e.w).forEach((e) => editor.mark(e.w));
      editor.flush();
      const notes = new Set(bare.filter((e) => !e.w).map((e) => keyOf(e.ref)));
      if (notes.size) synthesiseAppearances(pdfDoc, i, notes);
    }

    const ops = [];
    // Pembaca PDF menggambar kolom formulir di atas komentar, apa pun urutannya di /Annots.
    for (const e of [...entries].sort((a, b) => (a.subtype === 'Widget') - (b.subtype === 'Widget'))) {
      if (e.action === 'refuse') tally.kept.add(e.subtype === 'Redact' ? 'redact' : 'media');
      if (e.action !== 'draw') continue;
      const { ref, w } = e;
      const hidden = Boolean(intOf(ref.get('F'), 0) & (AF.HIDDEN | AF.NO_VIEW));
      const ap = currentAppearance(ref);
      if (!ap && !w && !hidden) {
        e.action = 'refuse';
        tally.kept.add('blank');
        continue;
      }
      if (w) {
        if (hidden && valueOf(w).displayValue) tally.hiddenFields.push(w.name);
        else if (/^(text|dropdown|listbox)$/.test(w.type) && !editor.changedNames.has(w.name)) tally.cut.push(...editor.hiddenPart(w));
        if (w.type === 'button' && !hidden) tally.buttons++;
        if (w.type === 'signature' && has(w.node.getInheritable('V'))) tally.signed.push(w.name);
      } else {
        if (e.subtype !== 'FreeText' && textOf(ref.get('Contents')).trim()) tally.texts++;
        else if (hidden) tally.hiddenNotes++;
        if (e.subtype === 'FileAttachment' && rescueAttachment(pdfDoc, ref)) tally.files++;
      }
      if (!ap || hidden) continue;
      ap.put('Subtype', pdfDoc.newName('Form')); // wajib untuk operator Do, tetapi sering tidak ditulis di tampilan anotasi
      const m = appearanceMatrix(mupdf, ref, ap, pageRotation(pageRef));
      // Skala butuh lebih banyak desimal daripada koordinat; galat kecil pun menggeser tepi huruf.
      const draw = `q ${m.map((v) => v.toFixed(7).replace(/\.?0+$/, '')).join(' ')} cm /${core.addPageResource(pdfDoc, pageRef, 'XObject', ap, 'PSFlat')} Do Q`;
      const layer = ref.get('OC');
      ops.push(layer.isDictionary() && layer.isIndirect() ? `/OC /${core.addPageResource(pdfDoc, pageRef, 'Properties', layer, 'PSOc')} BDC ${draw} EMC` : draw);
    }
    if (ops.length) {
      balanceContents(pdfDoc, pageRef);
      core.appendOverlayStream(pdfDoc, pageRef, ops.join('\n'));
    }
    const removed = entries.filter((e) => e.action === 'draw' || e.action === 'drop');
    if (removed.length) {
      const left = entries.filter((e) => !removed.includes(e)).map((e) => e.ref);
      if (left.length) pageRef.put('Annots', toArray(pdfDoc, left));
      else pageRef.delete('Annots');
      gone.refs.push(...removed.map((e) => e.ref));
      gone.widgets.push(...removed.map((e) => e.w).filter(Boolean));
      gone.annots += removed.filter((e) => e.action === 'draw' && e.subtype !== 'Widget').length;
      editor.pages.add(i);
    }
    report({ current: k + 1, total: pageIndexes.length, stage: 'flatten', message: `Meratakan halaman ${i + 1}` });
    await tick();
  }

  if (gone.refs.length) editor.restructured = true;
  detachFromStructure(pdfDoc, gone.refs);
  gone.widgets.forEach((w) => editor.detachWidget(w));
  editor.reload();
  if (gone.widgets.length && !editor.model.widgets.length) core.getCatalog(pdfDoc).delete('AcroForm');
  else editor.dropEmptyForm();
  if (tally.signed.length && !core.hasDigitalSignatures(pdfDoc)) core.getCatalog(pdfDoc).delete('Perms');

  if (tally.signed.length) editor.warn(`Tanda tangan digital di ${listNames(tally.signed)} kini hanya berupa gambar, jadi keabsahannya tidak bisa diperiksa lagi.`);
  if (tally.cut.length) editor.warn(`Isi ${listNames(tally.cut)} tidak muat di kotaknya; bagian yang tidak terlihat tidak bisa dibaca lagi setelah diratakan.`);
  if (tally.hiddenFields.length) editor.warn(`Kolom tersembunyi ${listNames(tally.hiddenFields)} tidak tampil di halaman, jadi isinya ikut terhapus.`);
  if (tally.texts) editor.warn(`${tally.texts} komentar berisi teks yang tidak tampil di halaman; teks itu tidak ikut tersimpan. Buat ringkasan komentar dulu bila masih diperlukan.`);
  if (tally.hiddenNotes) editor.warn(`${tally.hiddenNotes} anotasi tersembunyi dibuang karena tidak tampil di halaman.`);
  if (tally.files) editor.warn(`${tally.files} file dari komentar lampiran dipindahkan ke daftar lampiran dokumen.`);
  if (tally.buttons) editor.warn(`${tally.buttons} tombol menjadi gambar biasa dan ikut tercetak.`);
  if (tally.kept.has('redact')) editor.warn('Tanda redaksi dibiarkan karena isi di bawahnya belum disensor. Terapkan redaksinya lewat alat Redaksi.');
  if (tally.kept.has('media')) editor.warn('Anotasi video, suara, atau 3D dibiarkan karena tidak bisa dijadikan gambar diam tanpa kehilangan isinya.');
  if (tally.kept.has('blank')) editor.warn('Sebagian anotasi tidak punya tampilan yang bisa digambar, jadi dibiarkan apa adanya.');
  return { removed: gone.refs.length, flattenedWidgets: gone.widgets.length, flattenedAnnots: gone.annots };
}

// ============================================================================
// 11. FUNGSI UNTUK DOKUMEN DI DISK
// ============================================================================
/** Buka dokumen, jalankan `work`, lalu lepas memorinya. Galat apa pun menjadi { ok: false, error, code? }. `fromDisk`: hanya dibaca. */
function documentTask(fallback, work, { fromDisk = false } = {}) {
  return async (payload, onProgress) => {
    const task = { payload: payload || {}, report: typeof onProgress === 'function' ? onProgress : () => {} };
    try {
      task.mupdf = await core.getMuPDF();
      task.pdfDoc = core.openAuthenticatedPdf(task.mupdf, task.payload.filePath, task.payload.password || '', { fromDisk });
      const result = await work(task);
      if (fromDisk) core.confirmRead(task.pdfDoc);
      return result;
    } catch (err) {
      return toFailure(err, fallback);
    } finally {
      task.editor?.destroy();
      core.destroyQuietly(task.pdfDoc);
    }
  };
}

function startEditing(task) {
  task.editor = new FormEditor(task.mupdf, task.pdfDoc);
  task.editor.prepare();
  return task.editor;
}

function requireFields(model) {
  if (!model.fields.some((f) => isFillable(f.type))) throw new FormError('Dokumen ini tidak punya kolom formulir yang bisa diisi.', 'NO_FORM');
}

/** Halaman yang diminta pratinjau; null bila dokumennya akan disimpan. */
const previewPageOf = ({ pdfDoc, payload }) => (payload.previewOnly ? core.clamp(Math.trunc(core.finiteOr(payload.previewPageIndex, 0)), 0, pdfDoc.countPages() - 1) : null);

/** Simpan dokumen, atau hanya gambar halamannya bila `previewOnly`. Sesudahnya dokumen di memori tidak boleh dipakai lagi. */
function saveResult(task, suffix, extra, { shownPage = null, ...options } = {}) {
  const { pdfDoc, payload, editor } = task;
  const changed = pdfDoc.hasUnsavedChanges();
  const signed = payload.previewOnly && core.hasDigitalSignatures(pdfDoc);
  const { warnings = [], ...saved } = payload.previewOnly
    ? { warnings: signed ? [core.SIGNED_KEPT_WARNING] : [] }
    : core.savePdfDocument(pdfDoc, { outputPath: payload.outputPath || null, fallbackPath: core.siblingPath(payload.filePath, suffix), ...options });
  // Peringatan bawaan core tidak membedakan mengisi (tanda tangan tetap sah) dari mengubah kolom (tidak sah lagi).
  const precise = editor.restructured ? SIGNED_VOID_WARNING : editor.restyled ? SIGNED_LOOK_WARNING : core.SIGNED_KEPT_WARNING;
  const all = [...editor.notes, ...warnings.flatMap((w) => (w !== core.SIGNED_KEPT_WARNING ? [w] : changed ? [precise] : []))];
  const previewPageIndex = previewPageOf(task) ?? shownPage;
  const preview = previewPageIndex === null ? {} : { previewDataUrl: drawPreview(task, previewPageIndex), previewPageIndex };
  return { ok: true, ...saved, ...extra, ...preview, ...(all.length ? { warnings: all } : {}) };
}

function drawPreview({ mupdf, pdfDoc, payload }, pageIndex) {
  // MuPDF mengganti tampilan kolom tanda tangan kosong dengan cap "SIGN". Dengan jenis lain, tampilan aslinya yang digambar.
  for (const w of widgetsOnPage(pdfDoc, pageIndex)) {
    if (w.type === 'signature' && !has(w.node.getInheritable('V')) && has(w.ref.get('AP', 'N'))) w.node.put('FT', pdfDoc.newName('Tx'));
  }
  const page = pdfDoc.loadPage(pageIndex);
  let pix = null;
  let png = null;
  try {
    const b = page.getBounds();
    const [width, height] = [Math.max(1, b[2] - b[0]), Math.max(1, b[3] - b[1])];
    const edge = core.finiteOr(payload.previewMaxEdge, 0);
    const s = edge > 0 ? core.clamp(edge, 64, 4000) / Math.max(width, height) : Math.min(1.5, 900 / width, 1300 / height);
    pix = page.toPixmap(mupdf.Matrix.scale(s, s), mupdf.ColorSpace.DeviceRGB, false, true);
    png = pix.asPNG();
    return `data:image/png;base64,${Buffer.from(png instanceof Uint8Array ? png : png.asUint8Array()).toString('base64')}`;
  } finally {
    core.destroyQuietly(png, pix, page);
  }
}

/**
 * Daftar semua kotak formulir.
 * `fields[]` memuat seluruh sifat describeWidget() ditambah `kind`, `label`, `options` (daftar label), dan
 * `lockedBySignature` (isinya tidak boleh diubah lagi karena tanda tangan digital di dokumen ini).
 * Untuk centang dan radio, `value` adalah true/false milik kotak itu.
 */
const inspectFormFields = documentTask('Gagal membaca kolom formulir.', async ({ mupdf, pdfDoc, report }) => {
  const warnings = [];
  if (hasStaticXfa(pdfDoc)) warnings.push('Formulir ini juga menyimpan versi XFA (Adobe LiveCycle). Versi itu akan dilepas saat formulir disimpan dari sini.');
  const pageCount = pdfDoc.countPages();
  const model = loadModel(pdfDoc);
  const limits = signatureLimits(model.fields);
  if (limits.sealed) warnings.push(SEALED_MESSAGE);
  const byPage = new Map();
  for (const w of model.widgets) byPage.set(w.pageIndex, [...(byPage.get(w.pageIndex) || []), w]);
  const fields = [];
  const tabOrder = [];
  let done = 0;
  for (const [pageIndex, widgets] of byPage) {
    const frame = pageFrame(mupdf, pdfDoc, pageIndex);
    const items = widgets.map((w) => {
      const d = describeWidget(pdfDoc, frame, w);
      return { ...d, kind: d.type, label: d.tooltip || d.name || `Kolom ${w.widgetIndex + 1}`, value: isToggleType(d.type) ? d.checked : d.value, options: d.optionItems.map((o) => o.label), boxCount: w.field.widgets.length, lockedBySignature: isLockedBy(limits, w.field) };
    });
    tabOrder.push({ pageIndex, mode: assignTabOrder(pdfDoc.findPage(pageIndex), items) });
    fields.push(...items);
    report({ current: ++done, total: byPage.size, stage: 'inspect', message: `Membaca kolom halaman ${pageIndex + 1}` });
    await tick();
  }
  const doubled = model.fields.filter((f) => f.name && f.nodes.length > 1).map((f) => f.name);
  if (doubled.length) warnings.push(`Nama ${listNames(doubled)} tercatat ganda di dokumen ini sehingga isinya bisa saling menimpa. Ganti nama salah satunya.`);
  return { ok: true, pageCount, fieldCount: fields.length, fields, tabOrder, ...(warnings.length ? { warnings } : {}) };
}, { fromDisk: true });

/**
 * Isi, buat, ubah, dan hapus kolom dalam satu kali simpan. Nomor widget selalu menurut dokumen asalnya.
 * Panel sifat boleh mengirim balik seluruh butir inspectFormFields(): yang nilainya tidak berubah tidak disentuh.
 *
 * @param {object} payload
 * @param {{pageIndex,widgetIndex,value}[]} payload.updates  isian; boleh memakai `uid` atau `fieldName`
 * @param {object[]} payload.newFields  { kind, name, pageIndex, xNorm, yNorm, wNorm, hNorm, value, options, … }
 * @param {object[]} payload.edits      { uid | pageIndex+widgetIndex | fieldName, sifat baru… }
 * @param {object[]} payload.deletions  { uid | pageIndex+widgetIndex | fieldName }
 * @param {string|object[]} payload.tabOrder   'row' | 'column' | 'structure' | 'annotation', [{ pageIndex, mode }], atau [{ pageIndex, order }]
 * @param {boolean} payload.flatten
 * @param {boolean} payload.previewOnly        tidak ada file yang ditulis; hasilnya hanya gambar halaman `previewPageIndex`
 * @param {number} payload.previewMaxEdge      sisi terpanjang gambar pratinjau dalam piksel
 */
const fillAndCreateFormFields = documentTask('Gagal menyimpan formulir.', async (task) => {
  const { mupdf, pdfDoc, payload, report } = task;
  const { updates, newFields, edits, deletions, tabOrder, flatten = false } = payload;
  const list = (v) => (Array.isArray(v) ? v : []);
  const editor = (task.editor = new FormEditor(mupdf, pdfDoc));
  editor.onlyPage = previewPageOf(task);
  const names = new Set(editor.model.fields.map((f) => f.name));
  const step = (current, message) => report({ current, total: 4, stage: 'save', message });

  // Semua rujukan dicari lebih dulu karena menghapus kolom menggeser nomor widget.
  const pin = (target) => {
    const widgets = editor.locate(target);
    return { target, widgets: widgets.map((w) => w.key), name: widgets[0].name };
  };
  const doomed = [...new Set(list(deletions).flatMap((d) => pin(d).widgets))];
  // Keadaan asal dicatat sebelum apa pun diubah, termasuk oleh prepare().
  const changes = list(edits).map((e) => ({ ...pin(e), before: new Map(editor.locate(e).map((w) => [w.key, editor.describe(w)])) }));
  const values = list(updates).map((u) => ({ ...pin(u), untouched: editor.isUntouched(editor.locate(u)[0], u.value) }));
  editor.prepare();
  const find = (key) => editor.model.byWidget.get(key);
  const address = ({ target, widgets, name }) => {
    const w = find(widgets[0]);
    if (!w) throw new FormError(`Kolom ${quote(name)} diminta dihapus sekaligus diubah. Pilih salah satu lalu simpan lagi.`);
    return target.uid || target.widgetIndex !== undefined ? { uid: uidOf(w) } : { fieldName: w.field.name };
  };

  step(0, 'Menyiapkan kolom formulir');
  if (doomed.length) editor.restructure();
  doomed.map(find).forEach((w) => editor.deleteWidget(w));
  if (doomed.length) editor.reload();
  let editedCount = 0;
  const together = groupRenames(editor, changes);
  for (const c of changes) if (editor.edit(address(c), c.target, c.before, together.has(c))) editedCount++;
  await tick();
  step(1, 'Membuat kolom baru');
  let createdCount = 0;
  for (const spec of list(newFields)) {
    createdCount += editor.create(spec || {});
    if (createdCount % 50 === 49) await tick();
  }
  step(2, 'Mengisi kolom');
  const updatedCount = editor.applyUpdates(values.map((v) => ({ ...address(v), value: v.target.value, untouched: v.untouched })));
  editor.checkFormulas(names);
  editor.recalculate();
  editor.flush();
  if (tabOrder) editor.setTabOrder(tabOrder);
  editor.dropEmptyForm();
  const changedPages = [...editor.pages].sort((a, b) => a - b);
  const signedBefore = core.hasDigitalSignatures(pdfDoc);
  if (flatten) await flattenForms(task);
  step(3, 'Menyimpan dokumen');
  const result = { updatedCount, createdCount, editedCount, deletedCount: doomed.length, flattened: Boolean(flatten) };
  // Setelah tanda tangan diratakan, revisi lama tidak ada gunanya lagi dan tidak boleh ikut terbawa.
  return saveResult(task, '_form', result, { shownPage: changedPages[0] ?? 0, allowIncremental: !(flatten && signedBefore) });
});

/** Ratakan semua kolom sesudah diisi; untuk pratinjau cukup halaman yang dilihat. */
function flattenForms(task) {
  const shown = previewPageOf(task);
  const pageIndexes = shown === null ? Array.from({ length: task.pdfDoc.countPages() }, (_, i) => i) : [shown];
  return flattenPages(task.editor, { pageIndexes, forms: true, annots: false }, task.report);
}

/**
 * Permintaan ganti nama yang mencakup semua kotak sebuah grup. Grup itu berganti nama utuh, supaya nilai bawaan, rumus,
 * dan skripnya ikut; dipecah satu per satu, semuanya akan hilang.
 */
function groupRenames(editor, changes) {
  const groups = new Map();
  for (const c of changes) {
    const w = editor.model.byWidget.get(c.widgets[0]);
    const name = cleanName(c.target.name);
    if (!w || !name || name === c.name) continue;
    const key = `${keyOf(w.node)} ${name}`;
    if (!groups.has(key)) groups.set(key, { node: keyOf(w.node), field: w.field, requests: [], boxes: new Set() });
    groups.get(key).requests.push(c);
    c.widgets.forEach((k) => groups.get(key).boxes.add(k));
  }
  const whole = [...groups.values()].filter((g) => g.field.widgets.filter((x) => keyOf(x.node) === g.node).every((x) => g.boxes.has(x.key)));
  return new Set(whole.flatMap((g) => g.requests));
}

/** { fieldNames?: string[], exclude?: boolean } — kosongkan kolom, atau kembalikan ke nilai bawaannya. */
const resetForm = documentTask('Gagal mengosongkan formulir.', async (task) => {
  const editor = startEditing(task);
  requireFields(editor.model);
  const resetCount = editor.reset(task.payload.fieldNames, Boolean(task.payload.exclude));
  editor.recalculate();
  editor.flush();
  return saveResult(task, '_kosong', { resetCount });
});

/** { flattenAnnots = true, flattenForms = true, pageRange? } — hasilnya tampak sama, tetapi tidak bisa diubah lagi. */
const flattenPdf = documentTask('Gagal meratakan dokumen.', async (task) => {
  const { pdfDoc, payload, report } = task;
  const { flattenAnnots = true, flattenForms = true, pageRange = '' } = payload;
  if (!flattenAnnots && !flattenForms) throw new FormError('Pilih yang ingin diratakan: komentar, formulir, atau keduanya.');
  const pageCount = pdfDoc.countPages();
  const pageIndexes = core.parsePageRange(pageRange, pageCount);
  const before = countAnnotations(pdfDoc);
  const signed = core.hasDigitalSignatures(pdfDoc);
  const editor = flattenForms ? startEditing(task) : (task.editor = new FormEditor(task.mupdf, pdfDoc));
  const { removed, ...counts } = await flattenPages(editor, { pageIndexes, forms: flattenForms, annots: flattenAnnots }, report);
  editor.flush();
  const after = countAnnotations(pdfDoc);
  const result = { pageCount, beforeAnnots: before.annots, beforeWidgets: before.widgets, afterAnnots: after.annots, afterWidgets: after.widgets, ...counts };
  if (!removed && !payload.previewOnly) {
    // Tidak ada yang berubah: salin apa adanya supaya tanda tangan digital di dalamnya tetap sah.
    const outputPath = core.resolveSavePath(payload.outputPath || null, core.siblingPath(payload.filePath, '_flattened'));
    const bytes = fs.readFileSync(payload.filePath);
    core.writeFileAtomically(outputPath, bytes);
    const warnings = [...editor.notes, 'Tidak ada komentar atau kolom formulir yang bisa diratakan di halaman yang dipilih, jadi file disalin apa adanya.'];
    return { ok: true, outputPath, outputFileName: path.basename(outputPath), outputSize: bytes.length, incremental: false, ...result, warnings };
  }
  return saveResult(task, '_flattened', result, { allowIncremental: !signed || core.hasDigitalSignatures(pdfDoc) });
});

// ============================================================================
// 12. FUNGSI UNTUK DOKUMEN YANG SEDANG TERBUKA (SESI PEMBACA)
// ============================================================================
/**
 * Kotak formulir satu halaman untuk diisi langsung di layar, urut sesuai /Annots.
 * Bentuknya sama dengan describeWidget(), kecuali `options` berisi [{ label, value }] dan `readOnly` juga menyala
 * pada kolom yang dikunci tanda tangan digital. Dokumen tidak diubah.
 */
function listWidgets(mupdf, pdfDoc, pageIndex) {
  const widgets = widgetsOnPage(pdfDoc, pageIndex).filter((w) => w.type !== 'unknown');
  if (!widgets.length) return [];
  // Kolom cukup dirakit dari halaman ini saja; membaca seluruh dokumen untuk tiap halaman yang tampil terlalu lambat.
  const fields = new Map();
  for (const w of widgets) {
    const key = keyOf(w.node);
    if (!fields.has(key)) fields.set(key, { name: w.name, type: w.type, nodes: [w.node], widgets: [] });
    w.field = fields.get(key);
    w.field.widgets.push(w);
  }
  const frame = pageFrame(mupdf, pdfDoc, pageIndex);
  const signed = intOf(getForm(pdfDoc).get('SigFlags'), 0) & 1; // tanpa tanda tangan, seluruh dokumen tidak perlu dibaca
  const limits = signed ? signatureLimits(loadModel(pdfDoc).fields) : null;
  const items = widgets.map((w) => {
    const { optionItems, ...rest } = describeWidget(pdfDoc, frame, w);
    const lockedBySignature = Boolean(limits) && isLockedBy(limits, w.field);
    return { ...rest, options: optionItems, readOnly: rest.readOnly || lockedBySignature, lockedBySignature };
  });
  assignTabOrder(pdfDoc.findPage(pageIndex), items);
  return items;
}

/** Jalankan perubahan sebagai satu langkah urungkan. Galat dilempar dengan pesan yang siap ditampilkan. */
function changeOpenDocument(mupdf, pdfDoc, title, change) {
  let editor = null;
  pdfDoc.beginOperation(title);
  try {
    editor = new FormEditor(mupdf, pdfDoc);
    editor.prepare();
    change(editor);
    editor.recalculate();
    editor.flush();
    pdfDoc.endOperation();
    return { affectedPages: [...editor.pages].sort((a, b) => a - b), ...(editor.notes.size ? { warnings: [...editor.notes] } : {}) };
  } catch (err) {
    pdfDoc.abandonOperation();
    const { error, code } = toFailure(err, 'Kolom formulir gagal diisi.');
    throw new FormError(error, code);
  } finally {
    editor?.destroy();
  }
}

/**
 * Isi satu kotak; kotak senama, saudara radio, dan kolom berumus ikut diperbarui.
 * `value`: teks, nama pilihan (array untuk listbox ganda), true/false, atau nilai ekspor centang/radio.
 * Halaman yang sedang dimuat harus dilepas lalu dimuat ulang supaya tampilan barunya terlihat.
 */
function setWidgetValue(mupdf, pdfDoc, { pageIndex, widgetIndex, value }) {
  return changeOpenDocument(mupdf, pdfDoc, 'Isi formulir', (editor) => {
    const [w] = editor.locate({ pageIndex, widgetIndex });
    const { field } = w;
    const label = quote(field.name);
    if (!isFillable(field.type)) throw new FormError(`${label} bukan kolom isian.`);
    if (editor.isLocked(field)) editor.assertUnlocked(field);
    if (flagsOf(field) & FF.READ_ONLY) throw new FormError(`Kolom ${label} hanya bisa dibaca.`);
    if (field.type === 'text' && flagsOf(field) & FF.PASSWORD) throw new FormError(`Isi kolom kata sandi ${label} tidak boleh disimpan di dalam file PDF, jadi tidak bisa diisi di sini.`);
    if (!editor.isUntouched(w, value)) editor.setValue(field, value, { widget: w, prefer: 'export' });
  });
}

/** Tombol "reset" di dokumen yang terbuka: satu langkah urungkan untuk seluruh formulir. */
function resetWidgets(mupdf, pdfDoc, { fieldNames = null, exclude = false } = {}) {
  return changeOpenDocument(mupdf, pdfDoc, 'Kosongkan formulir', (editor) => editor.reset(fieldNames, exclude));
}

// ============================================================================
// 13. TUKAR DATA: FDF, XFDF, CSV, JSON
// ============================================================================
const DATA_FORMATS = ['fdf', 'xfdf', 'csv', 'json'];

// --- FDF -------------------------------------------------------------------
function pdfString(text) {
  if (/^[\x20-\x7e]*$/.test(text)) return `(${text.replace(/[\\()]/g, '\\$&')})`;
  return `<feff${Array.from({ length: text.length }, (_, i) => text.charCodeAt(i).toString(16).padStart(4, '0')).join('')}>`;
}

function buildFdf(entries, sourceName) {
  const root = new Map();
  for (const e of entries) {
    const parts = e.name.split('.');
    let level = root;
    parts.forEach((part, i) => {
      if (!level.has(part)) level.set(part, { kids: new Map() });
      if (i === parts.length - 1) level.get(part).entry = e;
      level = level.get(part).kids;
    });
  }
  const value = (e) => {
    if (e.state && /^[\x21-\x7e]+$/.test(e.state)) return `/${escapeName(e.state)}`;
    return Array.isArray(e.value) ? `[${e.value.map(pdfString).join(' ')}]` : pdfString(e.value);
  };
  const write = (level) =>
    [...level]
      .map(([part, node]) => `<</T${pdfString(part)}${node.entry ? `/V${value(node.entry)}` : ''}${node.kids.size ? `/Kids[\n${write(node.kids)}\n]` : ''}>>`)
      .join('\n');
  return Buffer.concat([
    Buffer.from('%FDF-1.2\n%\xe2\xe3\xcf\xd3\n', 'latin1'),
    Buffer.from(`1 0 obj\n<</FDF<</F${pdfString(sourceName)}/Fields[\n${write(root)}\n]>>>>\nendobj\ntrailer\n<</Root 1 0 R>>\n%%EOF\n`, 'latin1'),
  ]);
}

function readFdf(mupdf, bytes) {
  let doc = null;
  try {
    doc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
    const fields = doc.getTrailer().get('Root', 'FDF', 'Fields');
    const entries = [];
    const walk = (list, prefix, depth) => {
      if (!list.isArray() || depth > 40) return;
      for (let i = 0; i < list.length; i++) {
        const node = list.get(i);
        if (!node.isDictionary()) continue;
        const name = [prefix, textOf(node.get('T'))].filter(Boolean).join('.');
        const v = node.get('V');
        if (v.isArray()) entries.push({ name, value: Array.from({ length: v.length }, (_, k) => textOf(v.get(k))) });
        else if (has(v)) entries.push({ name, value: textOf(v) });
        walk(node.get('Kids'), name, depth + 1);
      }
    };
    walk(fields, '', 0);
    const annots = doc.getTrailer().get('Root', 'FDF', 'Annots');
    return { entries, comments: annots.isArray() ? annots.length : 0 };
  } catch {
    throw new FormError('File FDF tidak bisa dibaca. Pastikan filenya hasil ekspor data formulir.', 'DATA_INVALID');
  } finally {
    core.destroyQuietly(doc);
  }
}

// --- XFDF ------------------------------------------------------------------
const XML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\r': '&#13;' };
const xmlText = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"\r]/g, (c) => XML_ESCAPES[c]);

function buildXfdf(entries, sourceName) {
  const root = new Map();
  for (const e of entries) {
    let level = root;
    const parts = e.name.split('.');
    parts.forEach((part, i) => {
      if (!level.has(part)) level.set(part, { kids: new Map(), values: [] });
      if (i === parts.length - 1) level.get(part).values = [].concat(e.value);
      level = level.get(part).kids;
    });
  }
  const write = (level, pad) =>
    [...level]
      .map(([part, n]) => `${pad}<field name="${xmlText(part)}">${n.values.map((v) => `<value>${xmlText(v)}</value>`).join('')}${n.kids.size ? `\n${write(n.kids, `${pad}  `)}\n${pad}` : ''}</field>`)
      .join('\n');
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">\n<f href="${xmlText(sourceName)}"/>\n<fields>\n${write(root, '  ')}\n</fields>\n</xfdf>\n`,
    'utf8'
  );
}

/** Pembaca XML secukupnya untuk XFDF; tidak mengambil entitas atau berkas luar. */
function parseXml(source) {
  const decode = (s) =>
    s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_m, e) => {
      if (e[0] !== '#') return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()];
      const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
  const root = { name: '', attrs: {}, children: [] };
  const stack = [root];
  const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!(?:[^>[]|\[[\s\S]*?\])*>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let end = 0;
  for (let m = token.exec(source); m; m = token.exec(source)) {
    if (m.index !== end) break;
    end = token.lastIndex;
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.children.push(m[1]);
    else if (m[6] !== undefined) top.children.push(decode(m[6]));
    else if (m[2] !== undefined) {
      if (stack.length < 2 || top.name !== m[2].replace(/^.*:/, '')) return null;
      stack.pop();
    } else if (m[3] !== undefined) {
      const node = { name: m[3].replace(/^.*:/, ''), attrs: {}, children: [] };
      for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[a[1]] = decode(a[2] ?? a[3]);
      top.children.push(node);
      if (!m[5]) stack.push(node);
    }
  }
  return end === source.length && stack.length === 1 ? root : null;
}

function readXfdf(bytes) {
  const declared = /^<\?xml[^>]*encoding\s*=\s*["']([\w-]+)["']/i.exec(bytes.subarray(0, 200).toString('latin1'))?.[1];
  const tree = parseXml(core.decodeText(bytes, declared).replace(/^\ufeff/, '').trim());
  const child = (node, name) => node?.children.find((c) => c.name === name);
  const doc = tree && child(tree, 'xfdf');
  if (!doc) throw new FormError('File XFDF tidak bisa dibaca karena susunan XML-nya rusak atau bukan data formulir.', 'DATA_INVALID');
  const textIn = (node) => node.children.map((c) => (typeof c === 'string' ? c : textIn(c))).join('');
  const entries = [];
  const walk = (node, prefix) => {
    for (const f of node.children) {
      if (f.name !== 'field') continue;
      const name = [prefix, f.attrs.name].filter(Boolean).join('.');
      const values = f.children.filter((c) => c.name === 'value').map(textIn);
      const rich = child(f, 'value-richtext');
      if (values.length) entries.push({ name, value: values.length > 1 ? values : values[0] });
      else if (rich) entries.push({ name, value: textIn(rich).trim() });
      walk(f, name);
    }
  };
  if (child(doc, 'fields')) walk(child(doc, 'fields'), '');
  return { entries, comments: child(doc, 'annots')?.children.filter((c) => c.name).length || 0 };
}

// --- CSV -------------------------------------------------------------------
/** Excel dengan bahasa Indonesia memakai titik koma, karena koma sudah menjadi tanda desimal. */
const systemDelimiter = () => ((1.1).toLocaleString().includes(',') ? ';' : ',');

/** Sel yang akan dibaca Excel sebagai rumus diawali apostrof; isian formulir bisa berasal dari orang luar. */
function csvCell(value, delimiter) {
  const s = /^[=@\t\r]|^[+-](?![\d\s().,/-]*$)/.test(value) ? `'${value}` : value;
  return s.includes(delimiter) || /["\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const uncsvCell = (s) => s.replace(/^'(?=[=@+\-\t\r])/, '');

function parseCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let fresh = true;
  const push = () => {
    row.push(uncsvCell(cell));
    cell = '';
    fresh = true;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"' && fresh) {
      quoted = true;
      fresh = false;
    } else if (c === delimiter) {
      push();
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      push();
      rows.push(row);
      row = [];
    } else {
      cell += c;
      fresh = false;
    }
  }
  if (cell || row.length) {
    push();
    rows.push(row);
  }
  return rows;
}

function readCsvRows(bytes, delimiter = null) {
  let text = core.decodeText(bytes).replace(/^\ufeff/, '');
  const hint = /^sep=(.)\r?\n/i.exec(text); // baris petunjuk milik Excel
  if (hint) text = text.slice(hint[0].length);
  let sep = delimiter || hint?.[1];
  if (!sep) {
    const header = parseCsv(text, '\u0000')[0]?.[0] || '';
    const bare = header.replace(/"[^"]*"/g, '');
    sep = [';', ',', '\t', '|'].map((d) => [d, bare.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  }
  return parseCsv(text, sep);
}

// --- membaca & menulis ------------------------------------------------------
/** Isi semua kolom. `value` = nilai tersimpan (untuk program lain), `shown` = nilai untuk dibaca orang. */
function collectEntries(model) {
  const entries = [];
  for (const field of model.fields) {
    if (!field.name || !isFillable(field.type)) continue;
    const probe = field.widgets[0] || { field, node: field.nodes[0], ref: field.nodes[0] };
    const { value, rawValue } = valueOf({ ...probe, field });
    if (isToggleType(field.type)) {
      const on = field.widgets.find(isChecked);
      entries.push({ name: field.name, value: rawValue || 'Off', shown: rawValue || 'Off', state: on ? (has(inherited(field, 'Opt')) ? '' : onStateOf(on.ref)) : 'Off' });
    } else {
      const items = optionItemsOf(field);
      // Label yang akan terbaca sebagai pilihan lain saat diimpor lagi diganti kodenya.
      const readable = (label, i) => (items.length && matchOption(items, label, 'export')?.value !== [].concat(rawValue)[i] ? [].concat(rawValue)[i] : label);
      entries.push({ name: field.name, value: rawValue, shown: [].concat(value).map(readable).join(' | ') });
    }
  }
  return entries;
}

function formatFromPath(filePath, bytes = null) {
  const ext = path.extname(String(filePath || '')).slice(1).toLowerCase();
  if (DATA_FORMATS.includes(ext)) return ext;
  const head = bytes ? core.decodeText(bytes.subarray(0, 600)).replace(/^\ufeff/, '').trimStart() : '';
  if (head.startsWith('%FDF')) return 'fdf';
  if (head.startsWith('<')) return 'xfdf';
  if (/^[{[]/.test(head)) return 'json';
  return ext === 'txt' || ext === 'tsv' ? 'csv' : '';
}

function readJsonEntries(bytes) {
  let data;
  try {
    data = JSON.parse(core.decodeText(bytes).replace(/^\ufeff/, ''));
  } catch {
    throw new FormError('File JSON tidak bisa dibaca karena susunannya rusak.', 'DATA_INVALID');
  }
  const source = data?.fields ?? data;
  if (Array.isArray(source)) return source.filter((e) => e && e.name !== undefined).map((e) => ({ name: String(e.name), value: e.value }));
  if (!source || typeof source !== 'object') throw new FormError('File JSON tidak berisi data kolom formulir.', 'DATA_INVALID');
  // { "alamat": { "kota": "Bandung" } } sama dengan kolom "alamat.kota".
  const walk = (node, prefix) =>
    Object.entries(node).flatMap(([key, value]) => (value && typeof value === 'object' && !Array.isArray(value) ? walk(value, `${prefix}${key}.`) : [{ name: prefix + key, value }]));
  return walk(source, '');
}

/** Excel meringkas angka panjang menjadi "3,27301E+15" saat menyimpan CSV; digit aslinya sudah hilang dari file. */
const isShortenedNumber = (text) => /^\d([.,]\d+)?E\+\d{2,}$/i.test(String(text ?? '').trim());
const shortenedNote = (names) =>
  `Kolom ${listNames(names)} berisi angka panjang yang sudah diringkas Excel (mis. 3,27301E+15), jadi digit aslinya hilang. Ubah format kolom itu di Excel menjadi Teks, ketik ulang angkanya, lalu simpan lagi.`;

/** CSV satu baris data per formulir; daftar dua kolom "nama, nilai" juga diterima. */
function readCsvEntries(bytes, rowIndex) {
  const rows = readCsvRows(bytes).filter((r) => r.some((c) => c.trim()));
  const head = (rows[0] || []).map((c) => c.trim());
  if (head.length === 2 && /^(nama|name|kolom|field|nama kolom)$/i.test(head[0]) && /^(nilai|value|isi)$/i.test(head[1])) {
    return { entries: rows.slice(1).map(([name, value = '']) => ({ name: name.trim(), value })), extraRows: 0 };
  }
  if (rows.length < 2) throw new FormError('File CSV belum berisi data. Baris pertama untuk nama kolom, baris berikutnya untuk isinya.', 'DATA_INVALID');
  const at = Math.trunc(core.finiteOr(rowIndex, 0));
  const row = rows[at + 1];
  if (!row) throw new FormError(`Baris data ke-${at + 1} tidak ada di file CSV ini.`, 'DATA_INVALID');
  return { entries: head.map((name, i) => ({ name, value: row[i] ?? '' })).filter((e) => e.name), extraRows: isSet(rowIndex) ? 0 : rows.length - 2 };
}

/** { format: 'fdf'|'xfdf'|'csv'|'json', fieldNames?, includeEmpty = true, outputPath? } */
const exportFormData = documentTask('Gagal mengekspor data formulir.', async ({ pdfDoc, payload }) => {
  const { filePath, outputPath = null, fieldNames = null, includeEmpty = true } = payload;
  const format = String(payload.format || formatFromPath(outputPath) || 'fdf').toLowerCase();
  if (!DATA_FORMATS.includes(format)) throw new FormError(`Format data "${format}" tidak didukung. Pilih FDF, XFDF, CSV, atau JSON.`);
  hasStaticXfa(pdfDoc);
  const model = loadModel(pdfDoc);
  requireFields(model);
  const wanted = fieldNames?.length ? new Set(fieldNames.map(String)) : null;
  const entries = collectEntries(model).filter((e) => (!wanted || wanted.has(e.name)) && (includeEmpty || (e.value.length && e.value !== 'Off')));
  if (!entries.length) throw new FormError('Tidak ada isian yang bisa diekspor dari kolom yang dipilih.');
  const source = path.basename(filePath);
  let bytes;
  if (format === 'fdf') bytes = buildFdf(entries, source);
  else if (format === 'xfdf') bytes = buildXfdf(entries, source);
  else if (format === 'json') bytes = Buffer.from(`${JSON.stringify({ source, exportedAt: new Date().toISOString(), fields: Object.fromEntries(entries.map((e) => [e.name, e.value])) }, null, 2)}\n`, 'utf8');
  else {
    const sep = payload.delimiter || systemDelimiter();
    const line = (cells) => cells.map((c) => csvCell(c, sep)).join(sep);
    bytes = Buffer.from(`\ufeff${line(entries.map((e) => e.name))}\r\n${line(entries.map((e) => e.shown))}\r\n`, 'utf8');
  }
  const finalPath = core.resolveSavePath(outputPath, core.siblingPath(filePath, '_data', `.${format}`));
  core.writeFileAtomically(finalPath, bytes);
  const warnings = [];
  const nameless = model.fields.filter((f) => !f.name && isFillable(f.type)).length;
  if (nameless) warnings.push(`${nameless} kolom tanpa nama tidak bisa diekspor. Beri nama dulu lewat alat Formulir.`);
  const fragile = format === 'csv' ? entries.filter((e) => /^(0\d+|\d{16,})$/.test(e.shown)).map((e) => e.name) : [];
  if (fragile.length) warnings.push(`Excel mengubah angka di kolom ${listNames(fragile)} bila file CSV langsung dibuka (nol di depan hilang, digit ke-16 dibulatkan). Buka lewat menu Data > Dari Teks/CSV dan pilih tipe Teks.`);
  return { ok: true, outputPath: finalPath, outputFileName: path.basename(finalPath), outputSize: bytes.length, format, fieldCount: entries.length, ...(warnings.length ? { warnings } : {}) };
});

/** Pencocok nama kolom: persis, lalu tanpa membedakan huruf besar/spasi/tanda, lalu lewat tooltip atau bagian akhir namanya. */
function fieldMatcher(model) {
  const fields = model.fields.filter((f) => f.name && isFillable(f.type));
  const key = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const unique = (list) => (list.length === 1 ? list[0] : null);
  const labels = [(f) => f.name, (f) => textOf(inherited(f, 'TU')), (f) => f.name.split('.').pop()];
  return (name) => {
    const exact = fields.find((f) => f.name === name);
    if (exact || !key(name)) return exact || null;
    for (const label of labels) {
      const hit = unique(fields.filter((f) => key(label(f)) === key(name)));
      if (hit) return hit;
    }
    return null;
  };
}

const isPassword = (field) => field.type === 'text' && Boolean(flagsOf(field) & FF.PASSWORD);

/** Angka atau tanggal yang pasti menurut format kolomnya sendiri; null bila kolomnya tidak berformat atau isinya tidak cocok. */
function exactValue(field, raw) {
  const format = formatOf(field);
  if (!raw || !['number', 'percent', 'date'].includes(format?.type)) return null;
  if (format.type === 'date') {
    const d = /yyyy/.test(format.pattern) && /\d{4}/.test(raw) ? parseDateText(raw, format.pattern) : null;
    return { kind: 'date', date: d && `${String(d.y).padStart(4, '0')}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` };
  }
  const canonical = CANONICAL_NUMBER.test(raw) && raw.replace(/\D/g, '').length <= 15;
  const places = format.decimals ? `.${'0'.repeat(format.decimals)}` : '';
  return { kind: 'number', number: canonical ? Number(raw) : null, numFmt: `${SEPARATORS[format.separatorStyle].group && format.type === 'number' ? '#,##0' : '0'}${places}${format.type === 'percent' ? '%' : ''}` };
}

/**
 * Isian formulir sebuah dokumen yang sudah terbuka, untuk dikumpulkan ke tabel; kolom kata sandi tidak ikut.
 * Teksnya bisa dibaca lagi oleh fillFromTable(), karena itu kotak centang ditulis "Ya" atau "Tidak".
 * @returns [{ name, label, type, kind:'text'|'number'|'date', text, exact, place:{ pageIndex, widgetIndex }|null }]
 *   label = keterangan kolomnya, bila ada; kind = menurut format kolomnya
 */
function readFormEntries(pdfDoc) {
  hasStaticXfa(pdfDoc);
  const model = loadModel(pdfDoc);
  const known = new Map(collectEntries(model).map((e) => [e.name, e]));
  const out = [];
  for (const field of model.fields) {
    const entry = known.get(field.name);
    if (!entry || !isFillable(field.type) || isPassword(field)) continue;
    known.delete(field.name); // nama yang sama dengan jenis berbeda dihitung satu
    const on = isToggleType(field.type) && field.widgets.find(isChecked);
    let text = entry.shown;
    if (isToggleType(field.type) && !on && text === 'Off') text = field.type === 'radio' ? '' : 'Tidak';
    else if (field.type === 'checkbox' && field.widgets.length === 1 && ON_WORDS.test(text)) text = 'Ya';
    const widget = on || field.widgets[0];
    out.push({
      name: field.name,
      label: textOf(inherited(field, 'TU')),
      type: field.type,
      kind: (field.type === 'text' && { number: 'number', percent: 'number', date: 'date' }[formatOf(field)?.type]) || 'text',
      text,
      exact: field.type === 'text' ? exactValue(field, String(entry.value)) : null,
      place: widget ? { pageIndex: widget.pageIndex, widgetIndex: widget.widgetIndex } : null,
    });
  }
  return out;
}

/** { dataPath, format?, rowIndex?, flatten?, outputPath? } — isi formulir dari file FDF, XFDF, CSV, atau JSON. */
const importFormData = documentTask('Gagal mengimpor data formulir.', async (task) => {
  const { mupdf, pdfDoc, payload } = task;
  const { dataPath, rowIndex, flatten = false } = payload;
  if (!dataPath || !fs.existsSync(dataPath)) throw new FormError('File data tidak ditemukan.', 'NOT_FOUND');
  const bytes = fs.readFileSync(dataPath);
  const format = String(payload.format || formatFromPath(dataPath, bytes)).toLowerCase();
  if (!DATA_FORMATS.includes(format)) throw new FormError('Jenis file data tidak dikenal. Pakai FDF, XFDF, CSV, atau JSON.', 'DATA_INVALID');
  const editor = startEditing(task);
  requireFields(editor.model);
  const data = format === 'fdf' ? readFdf(mupdf, bytes) : format === 'xfdf' ? readXfdf(bytes) : format === 'csv' ? readCsvEntries(bytes, rowIndex) : { entries: readJsonEntries(bytes) };

  const match = fieldMatcher(editor.model);
  const unmatchedNames = [];
  const skipped = [];
  const shortened = [];
  let importedCount = 0;
  for (const { name, value } of data.entries) {
    const field = match(name);
    if (!field) {
      unmatchedNames.push(name);
      continue;
    }
    try {
      if (isPassword(field)) throw new FormError('Isi kolom kata sandi tidak boleh disimpan di dalam file PDF.');
      editor.setValue(field, value, { prefer: 'export', canonical: format !== 'csv' });
      importedCount++;
      if (format === 'csv' && isShortenedNumber(value)) shortened.push(field.name);
    } catch (err) {
      if (!(err instanceof FormError) || editor.limits.sealed) throw err;
      skipped.push({ name: field.name, reason: err.message });
    }
  }
  if (!importedCount && !skipped.length) {
    throw new FormError(`Tidak ada nama kolom yang cocok antara file data dan formulir ini. File data berisi ${listNames(unmatchedNames) || 'data kosong'}; formulir berisi ${listNames(editor.model.fields.map((f) => f.name))}.`, 'NO_MATCH');
  }
  if (!importedCount) throw new FormError(`Tidak ada isian yang bisa dipakai. ${skipped[0].reason}`);
  editor.recalculate();
  editor.flush();
  if (unmatchedNames.length) editor.warn(`${listNames(unmatchedNames)} tidak ada di formulir ini, jadi dilewati.`);
  if (skipped.length) editor.warn(`${skipped.length} isian dilewati. ${skipped.slice(0, 3).map((s) => s.reason).join(' ')}`);
  if (shortened.length) editor.warn(shortenedNote(shortened));
  if (data.extraRows) editor.warn(`File CSV berisi ${data.extraRows + 1} baris data; hanya baris pertama yang dipakai. Pakai "Isi dari Tabel" untuk membuat satu PDF per baris.`);
  if (data.comments) editor.warn(`File data juga berisi ${data.comments} komentar yang tidak ikut diimpor. Impor lewat alat Komentar.`);
  const signed = core.hasDigitalSignatures(pdfDoc);
  if (flatten) await flattenForms(task);
  return saveResult(task, '_terisi', { format, importedCount, unmatchedNames, skipped, flattened: Boolean(flatten) }, { allowIncremental: !(flatten && signed) });
});

// ============================================================================
// 14. ISI MASSAL DARI TABEL
// ============================================================================
/** Angka sel Excel seperti yang terlihat di Excel, dengan pemisah Indonesia. */
function excelNumberText(n, numFmt) {
  const fmt = String(numFmt || 'General').split(';')[0].replace(/"[^"]*"|\\.|\[[^\]]*\]|_./g, '');
  if (/^0+$/.test(fmt)) return String(Math.round(n)).padStart(fmt.length, '0'); // mis. kode pos "00000"
  if (!/[0#]/.test(fmt)) return numberToText(n).replace('.', ',');
  const percent = fmt.includes('%');
  const decimals = /\.([0#]+)/.exec(fmt)?.[1].length || 0;
  return formatNumber(n, { type: percent ? 'percent' : 'number', decimals, separatorStyle: /[#0],[#0]/.test(fmt) ? 2 : 3, negative: 'minus' });
}

/** Isi sel → { value, text }: `value` untuk kolom berformat angka/tanggal, `text` untuk kolom teks. */
function excelCell(cell) {
  let v = cell.value;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if (Array.isArray(v.richText)) v = v.richText.map((t) => t.text).join('');
    else if ('formula' in v || 'sharedFormula' in v) v = v.result ?? '';
    else if ('text' in v) v = typeof v.text === 'object' ? (v.text.richText || []).map((t) => t.text).join('') : v.text;
  }
  if (v && typeof v === 'object' && v.error) return { value: '', text: '', error: v.error };
  if (v instanceof Date) {
    // exceljs menyimpan jam dinding sebagai UTC; memakai jam lokal akan menggeser tanggalnya.
    const d = { y: v.getUTCFullYear(), m: v.getUTCMonth() + 1, d: v.getUTCDate(), h: v.getUTCHours(), min: v.getUTCMinutes(), s: v.getUTCSeconds() };
    if (d.y < 1901 && /h/i.test(cell.numFmt || '') && !/[dy]/i.test(cell.numFmt || '')) {
      const time = formatDate(d, 'HH:MM');
      return { value: time, text: time };
    }
    return { value: d, text: formatDate(d, d.h || d.min ? 'dd/mm/yyyy HH:MM' : 'dd/mm/yyyy') };
  }
  if (typeof v === 'number') return { value: v, text: excelNumberText(v, cell.numFmt), rounded: Number.isInteger(v) && Math.abs(v) >= 1e15 };
  if (typeof v === 'boolean') return { value: v, text: v ? 'Ya' : 'Tidak' };
  const text = String(v ?? '').trim();
  return { value: text, text };
}

/** Tabel → { headers, rows: [{ number, cells: Map(judul → { value, text }) }], notes, sheets, sheetName }. */
async function readTable(tablePath, { sheetName = '', delimiter = null } = {}) {
  if (!tablePath || !fs.existsSync(tablePath)) throw new FormError('File tabel tidak ditemukan.', 'NOT_FOUND');
  const ext = path.extname(tablePath).toLowerCase();
  const notes = [];
  const origin = { sheets: [], sheetName: '' };
  let grid = [];
  if (ext === '.xlsx' || ext === '.xlsm') {
    const ExcelJS = require('exceljs');
    const book = new ExcelJS.Workbook();
    try {
      await book.xlsx.load(fs.readFileSync(tablePath));
    } catch (err) {
      if (IO_MESSAGE[err?.code]) throw err;
      throw new FormError('File Excel tidak bisa dibaca. Pastikan filenya tidak berpassword, lalu simpan ulang sebagai .xlsx.', 'DATA_INVALID');
    }
    const sheets = book.worksheets.filter((s) => (s.state === undefined || s.state === 'visible') && s.actualRowCount > 0);
    const sheet = sheetName ? book.getWorksheet(sheetName) : sheets[0];
    if (!sheet) throw new FormError(sheetName ? `Lembar ${quote(sheetName)} tidak ada. Lembar yang tersedia: ${listNames(book.worksheets.map((s) => s.name))}.` : 'File Excel ini tidak punya lembar berisi data.', 'DATA_INVALID');
    Object.assign(origin, { sheets: sheets.map((s) => s.name), sheetName: sheet.name });
    if (!sheetName && sheets.length > 1) notes.push(`File Excel ini punya beberapa lembar; yang dipakai ${quote(sheet.name)}.`);
    const rounded = [];
    const broken = [];
    sheet.eachRow({ includeEmpty: false }, (row, number) => {
      const cells = [];
      row.eachCell({ includeEmpty: true }, (cell, col) => {
        const c = cell.isMerged && cell.master !== cell ? { value: '', text: '' } : excelCell(cell);
        if (c.rounded) rounded.push(cell.address);
        if (c.error) broken.push(`${cell.address} (${c.error})`);
        cells[col - 1] = c;
      });
      grid.push({ number, cells });
    });
    if (rounded.length) notes.push(`Angka lebih dari 15 digit di sel ${listNames(rounded, 4)} sudah dibulatkan oleh Excel, jadi digit akhirnya bisa salah (mis. NIK). Ubah format kolom itu menjadi Teks lalu ketik ulang.`);
    if (broken.length) notes.push(`Sel ${listNames(broken, 4)} berisi galat rumus, jadi dianggap kosong.`);
  } else if (/^\.(csv|tsv|txt)$/.test(ext)) {
    grid = readCsvRows(fs.readFileSync(tablePath), delimiter).map((r, i) => ({ number: i + 1, cells: r.map((c) => ({ value: c.trim(), text: c.trim() })) }));
  } else {
    throw new FormError('Tabel harus berupa file Excel (.xlsx) atau CSV. Simpan ulang dulu dengan salah satu format itu.', 'DATA_INVALID');
  }
  grid = grid.filter((r) => r.cells.some((c) => c && c.text !== ''));
  const head = grid.shift();
  if (!head || !grid.length) throw new FormError('Tabel belum berisi data. Baris pertama untuk judul kolom, baris berikutnya untuk isinya.', 'DATA_INVALID');
  const headers = Array.from(head.cells, (c) => c?.text ?? '');
  const twice = headers.filter((h, i) => h && headers.indexOf(h) !== i);
  if (twice.length) notes.push(`Judul ${listNames(twice)} muncul lebih dari sekali; yang dipakai kolom pertamanya.`);
  const rows = grid.map((r) => {
    const cells = new Map();
    headers.forEach((h, i) => h && !cells.has(h) && cells.set(h, r.cells[i] || { value: '', text: '' }));
    return { number: r.number, cells };
  });
  return { headers: [...new Set(headers.filter(Boolean))], rows, notes, ...origin };
}

/**
 * Pasangkan judul kolom tabel dengan kolom formulir: menurut `mapping` bila judul itu ada di sana (nilai kosong berarti
 * sengaja tidak dipakai), selain itu menurut kemiripan namanya.
 */
function pairColumns({ model, headers, mapping, nameHeader, notes }) {
  const match = fieldMatcher(model);
  const limits = signatureLimits(model.fields);
  const pairs = [];
  const unmatchedColumns = [];
  for (const h of headers) {
    const decided = Boolean(mapping) && Object.hasOwn(mapping, h);
    const asked = decided ? String(mapping[h] ?? '') : '';
    if (decided && !asked) continue;
    const field = asked ? model.find(asked).find((f) => isFillable(f.type)) : match(h);
    if (asked && !field) throw new FormError(`Kolom formulir ${quote(asked)} yang dipasangkan dengan ${quote(h)} tidak ada di dokumen ini.`);
    if (!field) {
      if (h !== nameHeader) unmatchedColumns.push(h);
    } else if (pairs.some((p) => p.name === field.name && p.type === field.type)) {
      notes.add(`Kolom tabel ${quote(h)} dilewati karena kolom formulir ${quote(field.name)} sudah diisi dari kolom lain.`);
    } else if (isLockedBy(limits, field)) {
      notes.add(`Kolom ${quote(field.name)} dikunci oleh tanda tangan digital, jadi tidak diisi.`);
    } else if (isPassword(field)) {
      notes.add(`Kolom kata sandi ${quote(field.name)} tidak diisi karena isinya tidak boleh disimpan di dalam file PDF.`);
    } else {
      pairs.push({ header: h, name: field.name, type: field.type });
    }
  }
  if (unmatchedColumns.length) notes.add(`Kolom tabel ${listNames(unmatchedColumns)} tidak punya pasangan di formulir, jadi tidak dipakai.`);
  return { pairs, unmatchedColumns };
}

/** Isi satu salinan formulir (`task`) dengan satu baris tabel. */
async function fillRow(task, pairs, row) {
  const editor = startEditing(task);
  editor.onlyPage = previewPageOf(task);
  const empty = [];
  for (const p of pairs) {
    const field = editor.model.find(p.name).find((f) => f.type === p.type);
    const cell = row.cells.get(p.header);
    editor.setValue(field, formatOf(field) || isToggleType(field.type) ? cell.value : cell.text, { prefer: 'label' });
    if (flagsOf(field) & FF.REQUIRED && cell.text === '') empty.push(p.name);
  }
  editor.recalculate();
  editor.flush();
  if (empty.length) editor.warn(`Kolom wajib ${listNames(empty)} masih kosong.`);
  const signed = core.hasDigitalSignatures(task.pdfDoc);
  if (task.payload.flatten) await flattenForms(task);
  return saveResult(task, '', {}, { allowIncremental: !(task.payload.flatten && signed) });
}

/**
 * Satu PDF terisi untuk setiap baris tabel.
 *
 * @param {object} payload
 * @param {string} payload.tablePath    .xlsx atau .csv; baris pertama = judul kolom
 * @param {string} payload.sheetName    lembar Excel yang dipakai; kosong = lembar pertama yang berisi
 * @param {string} payload.nameColumn   kolom yang menjadi nama file (opsional)
 * @param {string} payload.outputDir    kosong = folder baru di sebelah formulirnya
 * @param {boolean} payload.flatten
 * @param {object} payload.mapping      { 'Judul kolom tabel': 'nama kolom formulir' | null }, opsional; null = tidak dipakai
 * @param {boolean} payload.previewOnly tidak ada file yang ditulis; hasilnya isi tabel dan pasangannya
 *                                      ({ headers, pairs, sheets, sheetName, totalRows }), ditambah gambar halaman
 *                                      `previewPageIndex` yang terisi baris ke-`previewRowIndex` bila nomor barisnya disebut
 */
async function fillFromTable(payload, onProgress) {
  const { filePath, password = '', tablePath, nameColumn = '', outputDir, flatten = false, mapping, previewOnly = false, previewRowIndex } = payload || {};
  const report = typeof onProgress === 'function' ? onProgress : () => {};
  const notes = new Set();
  const withNotes = (result) => ({ ...result, ...(notes.size ? { warnings: [...notes] } : {}) });
  let mupdf = null;
  let probe = null;
  const fill = async (row, pairs, target) => {
    const task = { payload: { filePath, flatten, ...target }, report: () => {}, mupdf };
    try {
      task.pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
      return await fillRow(task, pairs, row);
    } finally {
      task.editor?.destroy();
      core.destroyQuietly(task.pdfDoc);
    }
  };
  try {
    mupdf = await core.getMuPDF();
    probe = core.openAuthenticatedPdf(mupdf, filePath, password);
    hasStaticXfa(probe);
    const model = loadModel(probe);
    requireFields(model);
    if (signatureLimits(model.fields).sealed) throw new FormError(SEALED_MESSAGE, 'LOCKED');
    const { headers, rows, sheets, sheetName, notes: tableNotes } = await readTable(tablePath, payload);
    tableNotes.forEach((n) => notes.add(n));

    const nameHeader = nameColumn ? headers.find((h) => h === nameColumn) || headers.find((h) => loosen(h) === loosen(nameColumn)) : null;
    if (nameColumn && !nameHeader) throw new FormError(`Kolom ${quote(nameColumn)} untuk nama file tidak ada di tabel. Kolom yang tersedia: ${listNames(headers, 12)}.`);

    const { pairs, unmatchedColumns } = pairColumns({ model, headers, mapping, nameHeader, notes });
    const left = model.fields.filter((f) => f.name && isFillable(f.type) && !pairs.some((p) => p.name === f.name));
    const unfilledFields = left.map((f) => f.name);
    const missed = left.filter((f) => flagsOf(f) & FF.REQUIRED && !(isToggleType(f.type) ? selectedExport(f) : rawValuesOf(f).join(''))).map((f) => f.name);
    if (pairs.length && missed.length) notes.add(`Kolom wajib ${listNames(missed)} tidak diisi dari tabel, jadi tetap kosong.`);
    const shortened = pairs.filter((p) => rows.some((r) => isShortenedNumber(r.cells.get(p.header).text))).map((p) => p.header);
    if (shortened.length) notes.add(shortenedNote(shortened));

    if (previewOnly) {
      const table = { ok: true, headers, pairs, sheets, sheetName, totalRows: rows.length, unmatchedColumns, unfilledFields };
      if (!isSet(previewRowIndex)) return withNotes(table);
      const row = rows[core.clamp(Math.trunc(core.finiteOr(previewRowIndex, 0)), 0, rows.length - 1)];
      const { warnings = [], ...shown } = await fill(row, pairs, { previewOnly, previewPageIndex: payload.previewPageIndex, previewMaxEdge: payload.previewMaxEdge });
      return { ...table, rowNumber: row.number, ...shown, ...(warnings.length ? { warnings } : {}) };
    }
    if (!pairs.length) {
      throw new FormError(`Judul kolom tabel tidak ada yang cocok dengan nama kolom formulir. Tabel: ${listNames(headers, 8)}. Formulir: ${listNames(model.fields.filter((f) => isFillable(f.type)).map((f) => f.name), 8)}.`, 'NO_MATCH');
    }

    const dir = outputDir || core.buildUniquePath(core.siblingPath(filePath, '_terisi', ''));
    const isNewDir = !fs.existsSync(dir);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.basename(filePath, path.extname(filePath));
    const taken = new Set();
    const files = [];
    for (const [i, row] of rows.entries()) {
      const label = nameHeader ? row.cells.get(nameHeader).text : '';
      const fileName = core.safeFileName(label || `${base}_${String(i + 1).padStart(String(rows.length).length, '0')}`);
      report({ current: i, total: rows.length, stage: 'fill', message: `Mengisi ${fileName}` });
      const entry = { rowNumber: row.number };
      files.push(entry);
      try {
        const { ok, outputPath, outputFileName, outputSize, warnings } = await fill(row, pairs, { outputPath: core.buildUniquePath(path.join(dir, `${fileName}.pdf`), taken) });
        Object.assign(entry, { ok, outputPath, outputFileName, outputSize }, warnings ? { warnings } : {});
      } catch (err) {
        Object.assign(entry, toFailure(err, 'Baris ini gagal diproses.'), { outputFileName: `${fileName}.pdf` });
        if (/penyimpanan penuh|[Mm]emori tidak cukup/.test(entry.error)) {
          notes.add(`Proses berhenti di baris ${row.number}: ${entry.error}`);
          break;
        }
      }
      await tick();
    }
    report({ current: rows.length, total: rows.length, stage: 'fill', message: 'Selesai' });

    const created = files.filter((f) => f.ok);
    const failed = files.filter((f) => !f.ok);
    if (!created.length) {
      if (isNewDir && !fs.readdirSync(dir).length) fs.rmdirSync(dir);
      return { ok: false, error: `Tidak ada PDF yang dibuat. Baris ${failed[0].rowNumber}: ${failed[0].error}`, code: 'ALL_FAILED', files };
    }
    if (failed.length) notes.add(`${failed.length} baris gagal: ${failed.slice(0, 3).map((f) => `baris ${f.rowNumber} (${f.error})`).join('; ')}${failed.length > 3 ? '; …' : ''}`);
    for (const message of new Set(created.flatMap((f) => f.warnings || []))) {
      const where = created.filter((f) => f.warnings?.includes(message));
      notes.add(where.length === created.length ? message : `Baris ${where.slice(0, 5).map((f) => f.rowNumber).join(', ')}${where.length > 5 ? ', …' : ''}: ${message}`);
    }
    return withNotes({ ok: true, outputDir: dir, outputPath: dir, files, createdCount: created.length, failedCount: failed.length, totalRows: rows.length, unmatchedColumns, unfilledFields });
  } catch (err) {
    return toFailure(err, 'Gagal mengisi formulir dari tabel.');
  } finally {
    core.destroyQuietly(probe);
  }
}

// ============================================================================
// 15. DETEKSI KOLOM OTOMATIS
//
// Setiap halaman dibaca sebagai huruf dan garis, lalu dicari tempat kosong yang lazim diisi: garis kosong,
// deretan "____" atau "....", kotak, sel tabel, dan kotak centang. Semua posisi memakai ruang baca: titik
// dari kiri-atas, y ke bawah, dengan arah tulisan mendatar (halaman menyamping diputar dulu). Halaman hasil
// pindai tidak punya garis sungguhan; garisnya dicari dari piksel gambarnya.
// ============================================================================
const MAX_SEGMENTS = 40000; // gambar teknik bisa berisi ratusan ribu garis
const MAX_SUGGESTIONS = 300; // per halaman; lebih dari ini hampir pasti kertas kotak-kotak atau grafik

const BOX_GLYPHS = '☐□▢◻⬜❏❐❑❒'; // termasuk kotak Wingdings
const CIRCLE_GLYPHS = '○◯⚪❍⭘';
const BLANK_PATTERNS = [
  ['box', /\[[ \u00a0_]{0,4}\]|\([ \u00a0_]{1,4}\)/g],
  ['box', new RegExp(`[${BOX_GLYPHS}]`, 'g')],
  ['circle', new RegExp(`[${CIRCLE_GLYPHS}]`, 'g')],
  ['run', /_(?:[ \u00a0]{0,2}_){2,}/g],
  ['dots', /\.(?:[ \u00a0]?\.){4,}|[.…·]?(?:…[ \u00a0]?){2,}\.*/g],
  ['gap', /\([ \u00a0]{6,}\)/g],
];

const overlapOf = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);
const covers = (box, x, y) => x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1;
const mapPoint = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const letters = (text) => (text.match(/\p{L}/gu) || []).length;

function brightness(color) {
  if (color.length === 1) return color[0];
  if (color.length === 3) return 0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2];
  if (color.length === 4) return 1 - Math.min(1, 0.3 * color[0] + 0.59 * color[1] + 0.11 * color[2] + color[3]);
  return 0;
}

/**
 * Huruf sebuah halaman dipecah menjadi frasa (calon label) dan tempat kosong yang diketik.
 * `turn` = putaran tulisannya (derajat, berlawanan jarum jam) dan `toRead` = ruang tampilan → ruang baca.
 * `tilt` = kemiringan kertas hasil pindai (radian) yang diluruskan sekalian.
 */
function readPageText(mupdf, page, [bx0, by0, bx1, by1], tilt = 0) {
  const raw = [];
  const votes = { 0: 0, 90: 0, 180: 0, 270: 0 };
  let line = null;
  const st = page.toStructuredText('preserve-whitespace');
  try {
    st.walk({
      beginLine(_bbox, wmode, dir) {
        const turn = wmode ? null : dir[0] > 0.99 ? 0 : dir[1] < -0.99 ? 90 : dir[0] < -0.99 ? 180 : dir[1] > 0.99 ? 270 : null;
        line = { turn, glyphs: [] };
        raw.push(line);
      },
      onChar(c, start, _font, size, quad) {
        if (c.trim() && line.turn !== null) votes[line.turn]++;
        line.glyphs.push({ c, start, size, quad });
      },
    });
  } finally {
    core.destroyQuietly(st);
  }
  const turn = [0, 90, 180, 270].reduce((best, t) => (votes[t] > votes[best] * 2 ? t : best), 0);
  let toRead = { 0: [1, 0, 0, 1, -bx0, -by0], 90: [0, 1, -1, 0, by1, -bx0], 180: [-1, 0, 0, -1, bx1, by1], 270: [0, -1, 1, 0, -by0, bx1] }[turn];
  if (tilt) {
    const [cx, cy] = mapPoint(toRead, (bx0 + bx1) / 2, (by0 + by1) / 2);
    const [c, s] = [Math.cos(tilt), Math.sin(tilt)];
    toRead = mupdf.Matrix.concat(toRead, [c, -s, s, c, cx - c * cx - s * cy, cy + s * cx - c * cy]);
  }

  const ink = [];
  const lines = raw.map((l) => ({
    flat: l.turn === turn,
    glyphs: l.glyphs.map(({ c, start, size, quad: q }) => {
      const [x0, y0, x1, y1] = transformBox(toRead, [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])]);
      const g = { c, size, x0, y0, x1, y1, base: mapPoint(toRead, start[0], start[1])[1] };
      if (c.trim()) ink.push(g);
      return g;
    }),
  }));

  const phrases = [];
  const blanks = [];
  const join = (glyphs) => {
    const solid = glyphs.filter((g) => g.c.trim());
    if (!solid.length) return null;
    const pick = (key, fn) => fn(...solid.map((g) => g[key]));
    const size = pick('size', Math.max);
    return { x0: pick('x0', Math.min), x1: pick('x1', Math.max), y0: pick('y0', Math.min), y1: pick('y1', Math.max), base: solid[0].base, size, text: glyphs.map((g) => g.c).join('').replace(/\s+/g, ' ').trim() };
  };
  for (const { flat, glyphs } of lines) {
    if (!flat || !glyphs.length) continue;
    const owner = [];
    const text = glyphs.map((g, i) => {
      for (let k = 0; k < g.c.length; k++) owner.push(i);
      return g.c;
    }).join('');
    const used = new Array(glyphs.length).fill(null);
    for (const [kind, pattern] of BLANK_PATTERNS) {
      for (const m of text.matchAll(pattern)) {
        const from = owner[m.index];
        const to = owner[m.index + m[0].length - 1];
        if (used.slice(from, to + 1).some(Boolean)) continue;
        const part = glyphs.slice(from, to + 1);
        const size = Math.max(...part.map((g) => g.size));
        const box = { kind, x0: part[0].x0, x1: part[part.length - 1].x1, y0: Math.min(...part.map((g) => g.y0)), y1: Math.max(...part.map((g) => g.y1)), base: part[0].base, size, char: part[0].c };
        const width = box.x1 - box.x0;
        if (kind === 'box' && part.length > 1 && width > size * 2.8) continue;
        if (kind === 'gap') {
          if (width < size * 4) continue;
          box.x0 = part[0].x1;
          box.x1 = part[part.length - 1].x0;
        }
        // "Pendahuluan ........ 3" adalah daftar isi, bukan isian.
        if (kind === 'dots' && /^[\s.]*[\divxlc.,-]*\s*$/i.test(text.slice(m.index + m[0].length)) && /\d|[ivxlc]/i.test(text.slice(m.index + m[0].length))) {
          used.fill('skip', from, to + 1);
          continue;
        }
        used.fill(kind, from, to + 1);
        blanks.push(box);
      }
    }
    let part = [];
    const close = () => {
      const phrase = join(part);
      if (phrase) phrases.push(phrase);
      part = [];
    };
    let last = null;
    glyphs.forEach((g, i) => {
      if (used[i]) {
        close();
        last = null;
        return;
      }
      if (last && g.c.trim() && g.x0 - last.x1 > g.size * 1.2) close();
      part.push(g);
      if (g.c.trim()) last = g;
    });
    close();
  }
  return { ink, phrases, blanks, turn, toRead };
}

/**
 * Garis, kotak huruf, lingkaran kecil, dan gambar di sebuah halaman. Bagian di luar area potong diabaikan.
 * `scanned` = halamannya praktis hanya gambar; lapisan teks OCR tidak tampak atau tertutup gambar itu.
 */
function readPageShapes(mupdf, page, toRead, pageArea, wantGlyphs) {
  const shapes = { h: [], v: [], circles: [], glyphs: [], images: [], crowded: false, scanned: false };
  let covered = 0;
  let visibleTexts = 0;
  const clips = [[-1e6, -1e6, 1e6, 1e6]];
  const scissor = () => clips[clips.length - 1];
  const keepClip = () => clips.push(scissor());
  let count = 0;
  const cut = ([x0, y0, x1, y1]) => {
    const c = scissor();
    return [Math.max(x0, c[0]), Math.max(y0, c[1]), Math.min(x1, c[2]), Math.min(y1, c[3])];
  };
  const addBar = (box) => {
    const [x0, y0, x1, y1] = cut(box);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 0 || h < 0) return;
    if (h <= 3 && w >= h) shapes.h.push({ at: (y0 + y1) / 2, from: x0, to: x1 });
    else if (w <= 3) shapes.v.push({ at: (x0 + x1) / 2, from: y0, to: y1 });
  };
  const addFrame = ([x0, y0, x1, y1]) => {
    addBar([x0, y0, x1, y0]);
    addBar([x0, y1, x1, y1]);
    addBar([x0, y0, x0, y1]);
    addBar([x1, y0, x1, y1]);
  };
  const boundsOf = (pts) => {
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };
  const subpaths = (path, m) => {
    const out = [];
    let cur = null;
    const at = (x, y) => mapPoint(m, x, y);
    path.walk({
      moveTo(x, y) {
        cur = { pts: [at(x, y)], lines: [], curves: 0, closed: false };
        out.push(cur);
      },
      lineTo(x, y) {
        count++;
        if (!cur) return;
        cur.lines.push([cur.pts[cur.pts.length - 1], at(x, y)]);
        cur.pts.push(at(x, y));
      },
      curveTo(_x1, _y1, _x2, _y2, x, y) {
        count++;
        if (cur) cur.curves += cur.pts.push(at(x, y)) ? 1 : 0;
      },
      closePath() {
        if (cur) cur.closed = true;
      },
    });
    return out;
  };
  const isRect = (s) => !s.curves && s.pts.length >= 4 && s.pts.length <= 5 && s.pts.every((p, i, all) => !i || Math.abs(p[0] - all[i - 1][0]) < 0.6 || Math.abs(p[1] - all[i - 1][1]) < 0.6);
  /** Kotak bersudut tumpul: sebagian besar kelilingnya garis lurus di tepi kotak pembungkusnya. */
  const isRounded = (s) => {
    if (s.curves < 4 || s.curves > 40) return false;
    const [x0, y0, x1, y1] = boundsOf(s.pts);
    const onEdge = ([[ax, ay], [bx, by]]) =>
      (Math.abs(ax - bx) < 0.1 && Math.min(ax - x0, x1 - ax) < 0.1) || (Math.abs(ay - by) < 0.1 && Math.min(ay - y0, y1 - ay) < 0.1) ? Math.hypot(ax - bx, ay - by) : 0;
    return s.lines.reduce((sum, l) => sum + onEdge(l), 0) > x1 - x0 + y1 - y0;
  };
  const isCircle = (s) => {
    const [x0, y0, x1, y1] = boundsOf(s.pts);
    return s.curves >= 4 && s.curves === s.pts.length - 1 && x1 - x0 >= 5 && x1 - x0 <= 20 && Math.abs(x1 - x0 - (y1 - y0)) < 1.5;
  };
  const addCircle = (s) => {
    const [x0, y0, x1, y1] = boundsOf(s.pts);
    shapes.circles.push({ x0, y0, x1, y1 });
  };
  const ready = (color, alpha) => {
    if (count > MAX_SEGMENTS) shapes.crowded = true;
    return !shapes.crowded && alpha > 0.1 && brightness(color) < 0.96;
  };
  const addImage = (image, m) => {
    core.destroyQuietly(image);
    const [x0, y0, x1, y1] = cut(transformBox(m, [0, 0, 1, 1]));
    if (x1 <= x0 || y1 <= y0) return;
    shapes.images.push({ x0, y0, x1, y1 });
    covered += (x1 - x0) * (y1 - y0);
    if ((x1 - x0) * (y1 - y0) > pageArea * 0.5) visibleTexts = 0; // teks sebelumnya tertutup gambar ini
  };

  const callbacks = {
    strokePath(path, stroke, ctm, colorspace, color, alpha) {
      if (ready(color, alpha)) {
        const width = stroke.getLineWidth() * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]));
        for (const s of width > 4 ? [] : subpaths(path, ctm)) {
          if (isCircle(s)) addCircle(s);
          else if (isRounded(s)) addFrame(boundsOf(s.pts));
          const pts = s.closed ? [...s.pts, s.pts[0]] : s.pts;
          for (let i = 1; i < pts.length && !s.curves; i++) {
            const box = boundsOf([pts[i - 1], pts[i]]);
            if (box[2] - box[0] < 0.6 || box[3] - box[1] < 0.6) addBar(box);
          }
        }
      }
      core.destroyQuietly(path, stroke, colorspace);
    },
    fillPath(path, _evenOdd, ctm, colorspace, color, alpha) {
      if (ready(color, alpha)) {
        const parts = subpaths(path, ctm);
        const rects = parts.filter((s) => isRect(s) || isRounded(s)).map((s) => boundsOf(s.pts));
        rects.forEach((r) => (r[2] - r[0] <= 3 || r[3] - r[1] <= 3) && addBar(r));
        // Bingkai yang digambar sebagai dua kotak bersarang (luar dikurangi dalam).
        if (parts.length === 2 && rects.length === 2) {
          const [a, b] = rects[0][0] <= rects[1][0] ? rects : [rects[1], rects[0]];
          const gaps = [b[0] - a[0], b[1] - a[1], a[2] - b[2], a[3] - b[3]];
          if (gaps.every((g) => g >= 0 && g <= 3)) addFrame(a.map((v, i) => (v + b[i]) / 2));
        }
        if (parts.length === 2 && parts.every(isCircle)) addCircle(parts[0]);
      }
      core.destroyQuietly(path, colorspace);
    },
    fillImage: addImage,
    fillImageMask(image, m, colorspace) {
      core.destroyQuietly(colorspace);
      addImage(image, m);
    },
    clipPath(path, _evenOdd, ctm) {
      const b = path.getBounds(null, ctm);
      core.destroyQuietly(path);
      clips.push(cut(b));
    },
    clipStrokePath(path, stroke) {
      core.destroyQuietly(path, stroke);
      keepClip();
    },
    clipText(text) {
      core.destroyQuietly(text);
      keepClip();
    },
    clipStrokeText(text, stroke) {
      core.destroyQuietly(text, stroke);
      keepClip();
    },
    clipImageMask(image) {
      core.destroyQuietly(image);
      keepClip();
    },
    endMask: keepClip,
    popClip: () => clips.length > 1 && clips.pop(),
    fillText(text, ctm, colorspace, _color, alpha) {
      if (alpha > 0.05) visibleTexts++;
      // Kotak "☐" diukur dari bentuk hurufnya; kotak karakternya jauh lebih tinggi daripada gambarnya.
      if (wantGlyphs) {
        text.walk({
          showGlyph(font, trm, gid, uni) {
            if (!uni || !(BOX_GLYPHS + CIRCLE_GLYPHS).includes(String.fromCodePoint(uni))) return;
            const one = new mupdf.Text();
            one.showGlyph(font, trm, gid, uni);
            const [x0, y0, x1, y1] = one.getBounds(null, ctm);
            core.destroyQuietly(one);
            if (x1 - x0 > 2 && x1 - x0 < 60) shapes.glyphs.push({ x0, y0, x1, y1 });
          },
        });
      }
      core.destroyQuietly(text, colorspace);
    },
  };
  const device = new mupdf.Device(callbacks);
  try {
    page.runPageContents(device, toRead);
    device.close();
  } finally {
    core.destroyQuietly(device);
  }
  shapes.scanned = covered > pageArea * 0.5 && visibleTexts <= 5;
  return shapes;
}

/**
 * Garis pada gambar hasil pindai: deretan piksel gelap yang panjang, tipis, dan lurus.
 * `tilt` = kemiringan kertasnya (radian), `dark` = bagian piksel gelap di sebuah tempat (0..1), dan
 * `inkAbove` = letak tinta terdekat di atas sebuah garis. Semua letak dalam titik di ruang baca.
 */
function readScan(mupdf, page, toRead, width, height) {
  const scale = Math.min(2, Math.sqrt(9e6 / (width * height))); // 144 dpi; garis 0,5pt masih terlihat
  const w = Math.ceil(width * scale);
  const h = Math.ceil(height * scale);
  const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, w, h], false);
  let device = null;
  let gray;
  try {
    pixmap.clear(255);
    device = new mupdf.DrawDevice(mupdf.Matrix.concat(toRead, mupdf.Matrix.scale(scale, scale)), pixmap);
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
    gray = pixmap.getPixels().slice();
  } finally {
    core.destroyQuietly(device, pixmap);
  }

  // Kertas hasil pindai jarang putih rata (bayangan, kertas berwarna), jadi terangnya diukur per petak.
  const side = 48;
  const cols = Math.ceil(w / side);
  const rows = Math.ceil(h / side);
  const eachTile = (fn) => {
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) fn(r, c, r * side, Math.min(h, (r + 1) * side), c * side, Math.min(w, (c + 1) * side));
  };
  const paper = new Uint8Array(cols * rows);
  eachTile((r, c, y0, y1, x0, x1) => {
    const histogram = new Uint16Array(256);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) histogram[gray[y * w + x]]++;
    let level = 255;
    for (let left = (y1 - y0) * (x1 - x0) * 0.15 - histogram[255]; left > 0 && level > 0; left -= histogram[level]) level--;
    paper[r * cols + c] = level;
  });
  // Tabel sering bergaris abu-abu tipis: untuk mencari garis dipakai juga ambang yang lebih peka.
  const mask = new Uint8Array(w * h);
  const faint = new Uint8Array(w * h);
  eachTile((r, c, y0, y1, x0, x1) => {
    let level = 0;
    for (let i = Math.max(0, r - 1); i <= Math.min(rows - 1, r + 1); i++) for (let k = Math.max(0, c - 1); k <= Math.min(cols - 1, c + 1); k++) level = Math.max(level, paper[i * cols + k]);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = y * w + x;
        if (gray[i] < level * 0.72) mask[i] = 1;
        if (gray[i] < level * 0.85) faint[i] = 1;
      }
    }
  });

  /** Baca baris demi baris; deretan di baris berikutnya yang bersambung dirangkai menjadi satu garis, juga bila miring. */
  const trace = (pixels, rowCount, colCount, rowStep, colStep) => {
    const open = new Set();
    const lines = [];
    const finish = (l) => {
      open.delete(l);
      const length = l.to - l.from + 1;
      const thick = l.n / length;
      const spread = l.xx - (l.x * l.x) / l.n;
      if (thick > 3.2 * scale || l.row - l.first > length * 0.07 + thick + 2) return;
      const slope = spread > 0 ? (l.xy - (l.x * l.y) / l.n) / spread : 0;
      // Puncak huruf kecil yang berderet ("mnu") juga tampak seperti garis, tetapi di satu sisinya penuh kaki huruf.
      const crowd = (side) => {
        let n = 0;
        let total = 0;
        for (let c = l.from + 2 * scale; c <= l.to - 2 * scale; c++) {
          const line = l.y / l.n + slope * (c - l.x / l.n);
          for (let k = 1.5; k <= 3; k += 0.5) {
            const row = Math.round(line + side * (thick / 2 + k * scale * 0.8));
            if (row < 0 || row >= rowCount) continue;
            n += faint[row * rowStep + Math.round(c) * colStep];
            total++;
          }
        }
        return total ? n / total : 0;
      };
      if (crowd(-1) > 0.25 || crowd(1) > 0.25) return;
      lines.push({ at: (l.y / l.n + 0.5) / scale, from: l.from / scale, to: (l.to + 1) / scale, slope });
    };
    const add = (row, a, b) => {
      const n = b - a + 1;
      if (n < 8 * scale) return;
      const mid = (a + b) / 2;
      let line = null;
      for (const l of open) {
        const [c, d] = l.row === row ? l.before : l.last;
        if (a <= d + 3 && b >= c - 3) {
          line = l;
          break;
        }
      }
      if (!line) {
        line = { first: row, row: row - 1, last: [a, b], from: a, to: b, n: 0, x: 0, y: 0, xx: 0, xy: 0 };
        open.add(line);
      }
      if (line.row === row) line.last = [Math.min(a, line.last[0]), Math.max(b, line.last[1])];
      else Object.assign(line, { before: line.last, last: [a, b], row });
      line.from = Math.min(line.from, a);
      line.to = Math.max(line.to, b);
      line.n += n;
      line.x += n * mid;
      line.y += n * row;
      line.xx += n * mid * mid + (n * n * n) / 12;
      line.xy += n * mid * row;
    };
    for (let row = 0; row < rowCount; row++) {
      let from = -1;
      let last = -1;
      for (let c = 0, i = row * rowStep; c < colCount; c++, i += colStep) {
        if (!pixels[i]) continue;
        if (from >= 0 && c - last > 2) {
          add(row, from, last);
          from = -1;
        }
        if (from < 0) from = c;
        last = c;
      }
      if (from >= 0) add(row, from, last);
      for (const l of open) if (l.row < row - 1) finish(l);
    }
    [...open].forEach(finish);
    return lines;
  };
  const across = [mask, faint].flatMap((pixels) => trace(pixels, h, w, w, 1));
  const down = [mask, faint].flatMap((pixels) => trace(pixels, w, h, 1, w));

  // Kemiringan kertas = median kemiringan garis panjang, ditimbang dengan panjangnya.
  const votes = [...across.map((l) => [l.slope, l.to - l.from]), ...down.map((l) => [-l.slope, l.to - l.from])].filter(([, n]) => n >= 60).sort((a, b) => a[0] - b[0]);
  let left = votes.reduce((sum, [, n]) => sum + n, 0) / 2;
  const middle = votes.find(([, n]) => (left -= n) <= 0);
  const px = (v, max) => core.clamp(Math.round(v * scale), 0, max);
  return {
    h: across,
    v: down,
    tilt: middle ? Math.atan(middle[0]) : 0,
    dark(x0, y0, x1, y1) {
      const [a, b, c, d] = [px(x0, w), px(y0, h), px(x1, w), px(y1, h)];
      if (c <= a || d <= b) return 0;
      let n = 0;
      for (let y = b; y < d; y++) for (let x = a; x < c; x++) n += mask[y * w + x];
      return Math.max(0, n - 3) / ((c - a) * (d - b)); // tiga piksel = bintik debu
    },
    /** Tepi kanan tinta yang duduk di awal garis, mis. "Rp" yang tidak terbaca OCR. */
    inkEnd(x0, x1, at) {
      const [a, c] = [px(x0, w), px(x1, w)];
      for (let x = c - 1; x >= a; x--) for (let y = px(at - 9, h); y < px(at - 2, h); y++) if (mask[y * w + x]) return (x + 1) / scale;
      return x0;
    },
    /** Tepi luarnya bergaris penuh sampai ke sudut; huruf besar seperti "D" atau "O" tidak lolos. */
    framed({ x0, y0, x1, y1 }) {
      let [a, b, c, d] = [x0, y0, x1, y1].map((v) => Math.floor(v * scale));
      const filled = (ax, ay, bx, by) => {
        let n = 0;
        for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) n += mask[y * w + x];
        return n / ((bx - ax + 1) * (by - ay + 1));
      };
      const [left, top, right, bottom] = [a, b, c, d];
      for (let k = 0; k < 3 * scale && b > 0 && filled(left, b - 1, right, b - 1) > 0.5; k++) b--;
      for (let k = 0; k < 3 * scale && d < h - 1 && filled(left, d + 1, right, d + 1) > 0.5; k++) d++;
      for (let k = 0; k < 3 * scale && a > 0 && filled(a - 1, top, a - 1, bottom) > 0.5; k++) a--;
      for (let k = 0; k < 3 * scale && c < w - 1 && filled(c + 1, top, c + 1, bottom) > 0.5; k++) c++;
      return Math.min(filled(a, b, c, b), filled(a, d, c, d), filled(a, b, a, d), filled(c, b, c, d)) >= 0.78;
    },
    inkAbove(x0, x1, at, reach) {
      const [a, c] = [px(x0, w), px(x1, w)];
      const stop = px(at - reach, h);
      for (let y = px(at - 2, h); y > stop; y--) {
        let n = 0;
        for (let x = a; x < c; x++) n += mask[y * w + x];
        if (n > 2) return y / scale;
      }
      return at - reach;
    },
  };
}

/** Gabungkan potongan yang segaris: Word, Excel, dan garis putus-putus menggambar satu garis sebagai banyak potongan. */
function joinLines(list) {
  const groups = [];
  for (const s of [...list].sort((a, b) => a.at - b.at)) {
    const group = groups[groups.length - 1];
    if (group && s.at - group[0].at <= 1.2) group.push(s);
    else groups.push([s]);
  }
  return groups.flatMap((group) => {
    const out = [];
    for (const s of group.sort((a, b) => a.from - b.from)) {
      const cur = out[out.length - 1];
      if (cur && s.from <= cur.to + 2.6) cur.to = Math.max(cur.to, s.to);
      else out.push({ ...s });
    }
    return out.filter((s) => s.to - s.from >= 5);
  });
}

/**
 * Semua petak tertutup yang dibentuk garis mendatar dan tegak; `table` = nomor kelompok garis yang saling terhubung.
 * `free` = garis mendatar yang berdiri sendiri (goresan pendek yang menyentuhnya, mis. kaki huruf "p", diabaikan).
 * `combs` = garis bersekat pendek tanpa tutup atas: |_|_|_|_|
 */
function findCells(h, v) {
  const near = 2;
  const meets = (r, c) => c.at >= r.from - near && c.at <= r.to + near && r.at >= c.from - near && r.at <= c.to + near;
  const onRow = h.map((r) => v.reduce((list, c, j) => (meets(r, c) ? [...list, j] : list), []));
  const onCol = v.map((c) => h.reduce((list, r, i) => (meets(r, c) ? [...list, i] : list), []));
  const crossing = onRow.map((list) => new Set(list));

  const parent = Array.from({ length: h.length + v.length }, (_, i) => i);
  const root = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  onRow.forEach((list, i) => list.forEach((j) => (parent[root(i)] = root(h.length + j))));

  const cells = [];
  onRow.forEach((cols, i) => {
    cols.forEach((j, k) => {
      for (const i2 of onCol[j]) {
        if (h[i2].at <= h[i].at + 0.5) continue;
        const j2 = cols.slice(k + 1).find((c) => crossing[i2].has(c));
        if (j2 === undefined) continue;
        cells.push({ x0: v[j].at, y0: h[i].at, x1: v[j2].at, y1: h[i2].at, table: root(i) });
        return;
      }
    });
  });
  const closed = new Set(cells.map((c) => c.table));
  const free = onRow.map((cols, i) => !closed.has(root(i)) && cols.every((j) => v[j].to - v[j].from < 16));
  const combs = [];
  onRow.forEach((all, i) => {
    const cols = all.filter((j) => Math.abs(v[j].to - h[i].at) <= near && v[j].to - v[j].from <= 24).sort((a, b) => v[a].at - v[b].at);
    if (closed.has(root(i)) || cols.length < 5) return;
    const pitch = (v[cols[cols.length - 1]].at - v[cols[0]].at) / (cols.length - 1);
    if (pitch < 6 || pitch > 34 || cols.some((j, k) => k && Math.abs(v[j].at - v[cols[k - 1]].at - pitch) > pitch * 0.15)) return;
    combs.push({ x0: v[cols[0]].at, x1: v[cols[cols.length - 1]].at, y0: h[i].at - core.clamp(pitch, 12, 22), y1: h[i].at, count: cols.length - 1 });
  });
  return { cells: cells.filter((c) => c.x1 - c.x0 >= 5 && c.y1 - c.y0 >= 5), free, combs };
}

/** Teks label → nama kolom yang enak dibaca: tanpa nomor urut, tanda baca penutup, dan titik (pemisah tingkat). */
function nameFromLabel(text, { tail = false } = {}) {
  let s = String(text || '')
    .replace(/[-•▪●✓✔]/g, ' ')
    .replace(/^\s*(?:\(?(?:\d{1,3}|[a-zA-Z]|[ivxIVX]{1,4})[.)]\s*)+(?=\p{L})/u, '')
    .replace(/[\s:;=*,–—-]+$/u, '')
    .replace(/^[\s:;=*,–—-]+/u, '');
  const colon = /[:：]\s*$/.test(String(text || '').trim());
  if (tail) s = s.split(/[;:]\s|[.!?]\s+(?=\p{Lu})/u).pop();
  const words = s.replace(/\./g, ' ').split(/\s+/).filter(Boolean);
  const max = colon ? 8 : tail ? 4 : 6;
  const kept = words.length > max ? (tail ? words.slice(-max) : words.slice(0, max)) : words;
  return kept.join(' ').slice(0, 60).replace(/[\s,;:(/-]+$/u, '').trim();
}

const UNITS = /^[\s:：(]*(rp|idr|usd|sgd|eur|no)\.?[\s)]*$/i;
const YES_NO = /^(ya|tidak|tdk|ada|tidak ada|ok|oke|sesuai|tidak sesuai|baik|rusak|lulus|gagal|yes|no|n\/?a|√|✓|v|paraf ok)$/i;
const SIGN_WORDS = /\b(tanda\s*tangan|tandatangan|ttd|paraf|signature|signed by)\b/i;
const DATE_WORDS = /\b(tanggal|tgl|date)\b/i;

/** Usulan mentah untuk satu halaman: { kind, x0, y0, x1, y1, label, source, … } dalam titik. */
function suggestOnPage({ width, height, text, shapes, scan, taken }) {
  const { ink, phrases, blanks } = text;
  const images = scan ? [] : shapes.images.filter((m) => (m.x1 - m.x0) * (m.y1 - m.y0) < width * height * 0.5);
  const h = joinLines(shapes.h);
  const v = joinLines(shapes.v);
  const lines = shapes.crowded || h.length * v.length > 4e6 ? null : findCells(h, v);
  const loose = lines ? h.filter((l, i) => lines.free[i] && l.to - l.from >= 20) : [];
  const crowdedLines = !lines || loose.length > MAX_SUGGESTIONS; // arsiran atau gambar teknik, bukan formulir
  const allCells = crowdedLines ? [] : lines.cells;
  const combs = crowdedLines ? [] : lines.combs;
  const found = [];
  const blocked = (b) => [...taken, ...found].some((t) => {
    const w = overlapOf(b.x0, b.x1, t.x0, t.x1);
    const hgt = overlapOf(b.y0, b.y1, t.y0, t.y1);
    return w > 0 && hgt > 0 && w * hgt > 0.2 * Math.min((b.x1 - b.x0) * (b.y1 - b.y0), (t.x1 - t.x0) * (t.y1 - t.y0));
  });
  const add = (item) => {
    if (item.x1 - item.x0 < 5 || item.y1 - item.y0 < 5 || blocked(item)) return false;
    found.push(item);
    return true;
  };

  // --- mencari label ----------------------------------------------------------
  const middle = (p) => p.base - p.size * 0.32;
  const sameRow = (p, b) => middle(p) > b.y0 - 2 && middle(p) < b.y1 + 2;
  const rules = (crowdedLines ? [] : loose).map((l) => ({ ...l, x0: l.from, x1: l.to, y0: l.at - 12, y1: l.at + 1 }));
  const leftOf = (b, reach = 60) => {
    // Isian lain di antaranya dilewati: pada "Tempat/tanggal lahir: ____, ____" keduanya berlabel sama.
    const row = [...phrases.filter((p) => sameRow(p, b)), ...[...rules, ...blanks, ...found].filter((o) => overlapOf(o.y0, o.y1, b.y0, b.y1) > 4)]
      .filter((p) => p.x1 <= b.x0 + 2)
      .sort((p, q) => q.x1 - p.x1);
    let edge = b.x0;
    let allowed = reach;
    for (const p of row) {
      if (edge - p.x1 > allowed) return null;
      if (p.text && letters(p.text) >= 2 && !UNITS.test(p.text)) return p;
      if (/^\s*[:：]/.test(p.text || '')) allowed = 220; // "Nama          :" ditata dengan tab
      edge = Math.min(edge, p.x0);
    }
    return null;
  };
  const rightOf = (b, reach) => {
    const stop = Math.min(...[...blanks, ...found].filter((o) => o !== b && o.x0 > b.x1 && overlapOf(o.y0, o.y1, b.y0, b.y1) > 0).map((o) => o.x0), Infinity);
    const row = phrases.filter((p) => sameRow(p, b) && p.x0 >= b.x1 - 2 && p.x0 < stop).sort((p, q) => p.x0 - q.x0);
    return row.length && row[0].x0 - b.x1 <= reach && letters(row[0].text) ? row[0] : null;
  };
  const alongside = (p, b) => overlapOf(p.x0, p.x1, b.x0, b.x1) > Math.min(p.x1 - p.x0, b.x1 - b.x0) * 0.3;
  const above = (b, reach, skip = null) =>
    phrases.filter((p) => p.y1 <= b.y0 + 3 && b.y0 - p.y1 <= reach && alongside(p, b) && letters(p.text) >= 2 && !skip?.has(p)).sort((p, q) => q.y1 - p.y1)[0] || null;
  const below = (b, reach) => phrases.filter((p) => p.y0 >= b.y1 - 3 && p.y0 - b.y1 <= reach && alongside(p, b) && letters(p.text) >= 2).sort((p, q) => p.y0 - q.y0)[0] || null;

  // --- isi tiap sel -------------------------------------------------------------
  const bands = new Map(); // huruf per lajur 10pt, karena satu halaman bisa punya puluhan ribu sel
  const push = (map, key, value) => (map.has(key) ? map.get(key).push(value) : map.set(key, [value]));
  ink.forEach((g) => push(bands, Math.floor((g.y0 + g.y1) / 20), g));
  const inkIn = (b) => {
    const hits = [];
    for (let k = Math.floor(b.y0 / 10); k <= Math.floor(b.y1 / 10); k++) hits.push(...(bands.get(k) || []).filter((g) => covers(b, (g.x0 + g.x1) / 2, (g.y0 + g.y1) / 2)));
    return hits;
  };
  const hasImage = (b) => images.some((m) => overlapOf(m.x0, m.x1, b.x0, b.x1) > 2 && overlapOf(m.y0, m.y1, b.y0, b.y1) > 2);
  const cellsOf = new Map();
  allCells.forEach((c) => push(cellsOf, c.table, c));
  for (const c of allCells) {
    c.ink = inkIn(c);
    c.text = c.ink.length ? phrases.filter((p) => covers(c, (p.x0 + p.x1) / 2, (p.y0 + p.y1) / 2)).sort((p, q) => p.base - q.base || p.x0 - q.x0) : [];
    c.label = c.text.map((p) => p.text).join(' ');
    c.empty = !c.ink.length && !hasImage(c) && !(scan && scan.dark(c.x0 + 2, c.y0 + 2, c.x1 - 2, c.y1 - 2) > 0.008);
    if (scan && !c.empty && !c.label) c.label = '?'; // ada isinya, tetapi tidak terbaca (belum di-OCR)
  }
  let crowdedGrid = shapes.circles.length > MAX_SUGGESTIONS; // titik-titik grafik, bukan pilihan
  for (const [id, table] of cellsOf) {
    if (table.filter((c) => c.empty).length <= MAX_SUGGESTIONS) continue;
    cellsOf.delete(id); // kertas kotak-kotak atau tabel absensi; sisa halamannya tetap diperiksa
    crowdedGrid = true;
  }
  const cells = allCells.filter((c) => cellsOf.has(c.table));

  // --- kotak centang -----------------------------------------------------------
  const toggles = [];
  const squareish = (b, lo, hi) => {
    const w = b.x1 - b.x0;
    const t = b.y1 - b.y0;
    return w >= lo && w <= hi && t >= lo && t <= hi && w / t > 0.7 && w / t < 1.43;
  };
  for (const b of blanks.filter((x) => x.kind === 'box' || x.kind === 'circle')) {
    // Ukuran dari bentuk huruf; "[ ]" memakai ruang di antara kurungnya.
    const shape = shapes.glyphs.find((g) => overlapOf(g.x0, g.x1, b.x0, b.x1) > 0 && overlapOf(g.y0, g.y1, b.y0, b.y1) > 0 && Math.abs((g.x0 + g.x1) / 2 - (b.x0 + b.x1) / 2) < b.size / 2);
    const side = b.size * 0.8;
    const cx = (b.x0 + b.x1) / 2;
    const cy = b.base - b.size * 0.35;
    toggles.push({ round: b.kind === 'circle', ...(shape || { x0: cx - side / 2, x1: cx + side / 2, y0: cy - side / 2, y1: cy + side / 2 }), origin: b });
  }
  if (shapes.circles.length <= MAX_SUGGESTIONS) shapes.circles.filter((c) => !inkIn(c).length).forEach((c) => toggles.push({ ...c, round: true }));

  // Kotak-kotak kecil berjajar = satu huruf per kotak (NIK, nomor rekening, kode pos).
  const combLabel = (b) => leftOf(b, 90) || above(b, 16) || below(b, 12) || leftOf(b, 200);
  const boxes = cells.filter((c) => c.empty && squareish(c, 5, 34)).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const inRow = new Set();
  for (const first of boxes) {
    if (inRow.has(first)) continue;
    const w = first.x1 - first.x0;
    const row = [first];
    for (;;) {
      const last = row[row.length - 1];
      const next = boxes.find((c) => !inRow.has(c) && Math.abs(c.y0 - first.y0) < 1.5 && Math.abs(c.y1 - first.y1) < 1.5 && Math.abs(c.x1 - c.x0 - w) < w * 0.15 && c.x0 >= last.x1 - 1.5 && c.x0 - last.x1 < w * 0.5);
      if (!next || inkIn({ x0: last.x1, x1: next.x0 + 0.1, y0: first.y0, y1: first.y1 }).length) break;
      row.push(next);
    }
    const pitch = row.length > 1 ? (row[row.length - 1].x0 - first.x0) / (row.length - 1) : w;
    const stacked = new Set((cellsOf.get(first.table) || []).filter((c) => Math.abs(c.x0 - first.x0) < 1.5 && Math.abs(c.x1 - first.x1) < 1.5).map((c) => Math.round(c.y0))).size;
    if (row.length < 4 || stacked > 2) continue;
    const gap = Math.max(0, pitch - w);
    const item = { kind: 'text', x0: first.x0 - gap / 2, x1: row[row.length - 1].x1 + gap / 2, y0: first.y0, y1: first.y1, comb: true, maxLength: row.length, source: 'kotak per huruf' };
    const label = combLabel(item);
    if (add({ ...item, label: label?.text, tail: label && label.x1 <= item.x0 + 2 })) row.forEach((c) => inRow.add(c));
  }
  for (const { count, ...box } of combs) {
    const label = combLabel(box);
    if (!inkIn(box).length) add({ ...box, kind: 'text', comb: true, maxLength: count, label: label?.text, tail: label && label.x1 <= box.x0 + 2, source: 'kotak per huruf' });
  }
  for (const c of boxes) {
    if (inRow.has(c) || !squareish(c, 5, 22)) continue;
    const alone = (cellsOf.get(c.table) || []).every((x) => squareish(x, 5, 22));
    if (alone && (!scan || scan.framed(c))) toggles.push({ x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, round: false });
  }

  /** Judul baris dan judul kolom yang berlaku untuk sebuah sel kosong. */
  const inCol = (a, b) => overlapOf(a.x0, a.x1, b.x0, b.x1) > 0.5 * Math.min(a.x1 - a.x0, b.x1 - b.x0);
  const inLine = (a, b) => overlapOf(a.y0, a.y1, b.y0, b.y1) > 0.5 * Math.min(a.y1 - a.y0, b.y1 - b.y0);
  const headsOf = (c, filled) => {
    const rowCells = filled.filter((o) => inLine(o, c) && o.x1 <= c.x0 + 2).sort((a, b) => b.x1 - a.x1);
    const colCells = filled.filter((o) => inCol(o, c) && o.y1 <= c.y0 + 2).sort((a, b) => a.y0 - b.y0);
    return {
      colCells,
      rowHead: rowCells.find((o) => letters(o.label) >= 2),
      rowMark: rowCells.find((o) => /^\(?[\dA-Za-z]{1,4}[.)]?$/.test(o.label)),
      colHead: colCells.find((o) => letters(o.label) >= 1 || YES_NO.test(o.label)),
    };
  };
  const headed = (...heads) => heads.map((c) => nameFromLabel(c?.label)).filter(Boolean).join(' ');
  /** Sel tabel tempat sebuah kotak centang atau lingkaran berada, bila sel itu tidak berisi tulisan lain. */
  const cellAround = (b) => {
    const [cx, cy] = [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
    const around = cells.filter((c) => c.x1 - c.x0 > b.x1 - b.x0 + 2 && c.y1 - c.y0 > b.y1 - b.y0 + 2 && covers(c, cx, cy)).sort((p, q) => p.x1 - p.x0 - (q.x1 - q.x0))[0];
    return around && cellsOf.get(around.table).length > 1 && !letters(around.label) ? around : null;
  };

  // Label dicari per baris, karena "Ya [ ]  Tidak [ ]" ditulis di kiri dan "[ ] Ya  [ ] Tidak" di kanan.
  const rows = [];
  if (toggles.length > MAX_SUGGESTIONS) crowdedGrid = true;
  else {
    for (const t of toggles.sort((a, b) => a.y0 + a.y1 - b.y0 - b.y1)) {
      const row = rows[rows.length - 1];
      if (row && Math.abs(t.y0 + t.y1 - row[0].y0 - row[0].y1) < 8) row.push(t);
      else rows.push([t]);
    }
  }
  const rounds = [];
  const optionTexts = new Set();
  for (const row of rows) {
    row.sort((a, b) => a.x0 - b.x0);
    const leftSided = row.length > 1 && !rightOf(row[row.length - 1], 30) && row.every((t) => leftOf(t, 30));
    for (const t of row) {
      const box = { x0: t.x0, y0: t.y0, x1: t.x1, y1: t.y1 };
      const cell = cellAround(box);
      if (cell) {
        cell.empty = false;
        const { rowHead = null, rowMark, colHead, colCells } = headsOf(cell, cellsOf.get(cell.table).filter((c) => c.label));
        // Pilihannya bernama judul terdekat yang selebar kolomnya; judul yang membentang di atasnya ("Kepuasan" di atas 1, 2, 3) ikut menamai pertanyaannya.
        const own = (o) => o.x1 - o.x0 < (cell.x1 - cell.x0) * 1.6;
        const option = colCells.filter(own).pop() || colHead;
        const scale = colCells.filter((o) => !own(o) && option && o.y1 <= option.y0 + 2).pop() || null;
        const question = headed(rowHead || rowMark, scale);
        const label = headed(rowHead || rowMark, scale, option);
        if (t.round && option) rounds.push({ ...box, label: option.label, whole: label, cell, scale, question });
        else if (label) add({ ...box, kind: 'checkbox', label, checkStyle: t.round ? 'circle' : undefined, source: 'sel tabel' });
        if (label) continue;
      }
      const right = leftSided ? null : rightOf(box, 30);
      const left = right ? null : leftOf(box, 30);
      const label = right || left || above(box, 12);
      if (!t.round) {
        add({ ...box, kind: 'checkbox', label: label?.text, tail: Boolean(left), source: 'kotak centang' });
      } else if (label && !blocked(box)) {
        optionTexts.add(label);
        rounds.push({ ...box, label: label.text, anchor: left || box });
      }
    }
  }
  // Satu kelompok = satu pertanyaan. Lingkaran sebaris atau bersusun rapat disatukan, kecuali pertanyaannya
  // berbeda: menyatukan "1. Ya/Tidak" dengan "2. Ya/Tidak" membuat satu jawaban mengisi dua pertanyaan.
  const groups = [];
  for (const r of rounds) {
    if (r.cell) {
      const home = groups.filter((g) => g.cell?.table === r.cell.table && Math.abs(g.cell.y0 - r.cell.y0) < 2 && g.scale === r.scale).pop();
      if (home && !home.parts.some((p) => p.label === r.label)) home.parts.push(r);
      else groups.push({ cell: r.cell, scale: r.scale, title: { text: r.question }, parts: [r] });
      continue;
    }
    const before = leftOf(r.anchor, 160);
    const title = before && !optionTexts.has(before) ? before : null;
    const asked = (p) => phrases.some((q) => middle(q) > p.y1 && middle(q) < r.y0 && q.x0 < p.x1 && q.x1 > p.x0 - 200); // pertanyaan berikutnya di antaranya
    const beside = groups.filter((g) => !g.cell && g.parts.some((p) => Math.abs(p.y0 - r.y0) < 3)).pop();
    const stacked = groups.filter((g) => !g.cell && g.parts.some((p) => Math.abs(p.x0 - r.x0) < 3 && r.y0 - p.y0 < 32 && !asked(p))).pop();
    const home = beside && (!title || beside.title === title) ? beside : title ? null : stacked;
    if (home && !home.parts.some((p) => p.label === r.label)) home.parts.push(r);
    else groups.push({ title, parts: [r] });
  }
  for (const { cell, title, parts } of groups) {
    const all = { x0: Math.min(...parts.map((p) => p.x0)), x1: Math.max(...parts.map((p) => p.x1)), y0: Math.min(...parts.map((p) => p.y0)), y1: Math.max(...parts.map((p) => p.y1)) };
    const heading = title || (cell ? null : above(all, 24, optionTexts));
    if (parts.length === 1) add({ ...parts[0], label: parts[0].whole || parts[0].label, kind: 'checkbox', checkStyle: 'circle', source: 'lingkaran pilihan' });
    else found.push({ ...all, kind: 'radio', parts, label: heading?.text, tail: Boolean(title) && !cell, source: 'lingkaran pilihan' });
  }

  // --- sel tabel dan kotak isian --------------------------------------------------
  for (const [, table] of cellsOf) {
    const filled = table.filter((c) => c.label);
    if (!filled.length && table.length > 12) continue; // kertas kotak-kotak, bukan formulir
    const top = Math.min(...table.map((c) => c.y0));
    const left = Math.min(...table.map((c) => c.x0));
    for (const c of table) {
      const w = c.x1 - c.x0;
      const t = c.y1 - c.y0;
      const captioned = !c.empty && !hasImage(c) && /[:：]$/.test(c.label) && c.text.length <= 2;
      if ((!c.empty && !captioned) || inRow.has(c) || w < 18 || t < 9 || t > 260) continue;
      if (!captioned && cells.some((o) => o !== c && o.x0 >= c.x0 - 1 && o.x1 <= c.x1 + 1 && o.y0 >= c.y0 - 1 && o.y1 <= c.y1 + 1)) continue; // bingkai luar
      const item = { kind: 'text', x0: c.x0 + 1, y0: c.y0 + 1, x1: c.x1 - 1, y1: c.y1 - 1, source: table.length > 1 ? 'sel tabel' : 'kotak' };
      if (captioned) {
        // "Nama:" di dalam kotaknya sendiri: isian mulai di kanan label, atau di bawahnya bila tidak cukup lebar.
        const last = c.text[c.text.length - 1];
        const bottom = Math.max(...c.text.map((p) => p.y1));
        if (c.x1 - last.x1 >= 60) item.x0 = last.x1 + 3;
        else if (c.y1 - bottom >= 11) item.y0 = bottom;
        else continue;
        add({ ...item, label: c.label, multiline: item.y1 - item.y0 >= 38 });
        continue;
      }
      if (table.length === 1 || !filled.length) {
        if (w * t > width * height * 0.35 || (scan && table.length === 1 && !scan.framed(c))) continue;
        const near = leftOf(item, 90);
        const beside = near || above(item, 16) || below(item, 12);
        const far = beside ? null : leftOf(item, 200);
        const label = beside || far;
        if (!label && w * t > width * height * 0.1) continue;
        add({ ...item, label: label?.text, tail: Boolean(near || far), multiline: t >= 38 });
        continue;
      }
      if (c.y0 < top + 2 && c.x0 < left + 2 && filled.some((o) => inLine(o, c)) && filled.some((o) => inCol(o, c))) continue; // pojok kosong tabel silang
      const { rowHead, rowMark, colHead } = headsOf(c, filled);
      const nextFilled = Math.min(...filled.filter((o) => inLine(o, c) && o.x0 >= c.x1 - 2).map((o) => o.x0), Infinity);
      const peers = rowHead ? table.filter((o) => o.empty && inLine(o, c) && o.x0 >= rowHead.x1 - 2 && o.x1 <= nextFilled + 2).length : 0;
      const title = colHead?.label || '';
      let label;
      if (rowHead && peers < 2) label = rowHead.label;
      else if (rowHead && colHead) label = headed(rowHead, colHead);
      else if (colHead) label = `${nameFromLabel(title)} ${rowMark ? rowMark.label.replace(/\W/g, '') : table.filter((o) => o.empty && inCol(o, c) && o.y0 <= c.y0 + 1).length}`;
      else label = rowHead?.label || leftOf(item, 90)?.text || above(item, 14)?.text;
      if (colHead && YES_NO.test(title.trim()) && t <= 40) {
        const side = Math.min(w, t, 18) - 3;
        const cx = (c.x0 + c.x1) / 2;
        const cy = (c.y0 + c.y1) / 2;
        add({ kind: 'checkbox', x0: cx - side / 2, x1: cx + side / 2, y0: cy - side / 2, y1: cy + side / 2, label, source: 'sel tabel' });
      } else {
        add({ ...item, label, multiline: t >= 38, hint: title });
      }
    }
  }

  // --- garis kosong ------------------------------------------------------------------
  const extent = [...phrases, ...rules];
  const content = extent.length ? Math.max(...extent.map((p) => p.x1)) - Math.min(...extent.map((p) => p.x0)) : width;
  const lineItem = (l) => {
    // Teks yang duduk di atas garis: garis bawah biasa, atau awalan seperti "Rp" di awal garis isian.
    const sitting = phrases.filter((p) => p.base > l.at - 5 && p.base < l.at + 1.5 && overlapOf(p.x0, p.x1, l.from, l.to) > 1);
    let from = l.from;
    for (const p of sitting) {
      if (p.x0 <= l.from + 8 && p.x1 < l.to - 25 && p.x1 - l.from < (l.to - l.from) * 0.4) from = Math.max(from, p.x1 + 3);
      else return null;
    }
    if (scan) {
      const end = scan.inkEnd(from, from + (l.to - from) * 0.4, l.at);
      if (end > from && end < l.to - 25) from = end + 3;
    }
    const inkAt = scan ? scan.inkAbove(from + 1, l.to - 1, l.at, 60) : 0;
    if (scan && l.at - inkAt < 8) return null; // ada tulisan tepat di atasnya
    const roof = Math.max(inkAt, ...ink.map((g) => ({ ...g, foot: Math.min(g.y1, g.base + g.size * 0.22) })).filter((g) => overlapOf(g.x0, g.x1, from, l.to) > 1 && g.foot <= l.at + 1).map((g) => g.foot), ...h.filter((o) => o !== l && o.at < l.at - 4 && overlapOf(o.from, o.to, from, l.to) > 0).map((o) => o.at), 0);
    return { kind: 'text', x0: from, x1: l.to, y0: l.at - core.clamp(l.at - roof - 1, 10, 17), y1: l.at - 0.5, room: l.at - roof, source: 'garis kosong' };
  };
  const ruled = rules.map((l) => ({ l, item: lineItem(l) })).filter((r) => r.item);
  // Labelnya tampak di gambar (di kiri, titik dua tepat sebelum garis, atau di bawah) tetapi belum terbaca OCR.
  const unread = (item, l, short) =>
    scan && (scan.dark(item.x0 - 70, l.at - 10, item.x0 - 2, l.at) > 0.03 || scan.dark(item.x0 - 14, l.at - 10, item.x0 - 2, l.at) > 0 || (short && scan.dark(item.x0, l.at + 2.5, item.x1, l.at + 13) > 0.03));
  let previous = null;
  for (const { l, item } of ruled) {
    const twin = previous && Math.abs(previous.l.from - l.from) < 3 && Math.abs(previous.l.to - l.to) < 3 && l.at - previous.l.at >= 12 && l.at - previous.l.at <= 42 && item.room >= l.at - previous.l.at - 4 ? previous : null;
    const onLeft = leftOf(item);
    if (onLeft && onLeft.base > l.at + 2) continue; // garis hias di samping judul, bukan di bawah tulisan
    const short = l.to - l.from < content * 0.45;
    const onRight = onLeft ? null : rightOf(item, 12);
    const under = onLeft || !short ? null : below({ ...item, y1: l.at }, 14);
    const far = onLeft || onRight || under || l.to - l.from > width * 0.75 ? null : leftOf(item, 200); // label dan garisnya di dua lajur berjauhan
    const onRow = far && far.base <= l.at + 2 ? far : null;
    const over = onLeft ? null : above({ ...item, y0: l.at - Math.min(item.room, 60) }, 8);
    let label = onLeft || onRight || under || onRow || (!over && unread(item, l, short) ? { text: '' } : null);
    let repeat = false;
    if (!label && twin && (twin.label || short)) {
      label = twin.label;
      repeat = true;
    } else if (!label && over && (short || /[:：]$/.test(over.text) || SIGN_WORDS.test(over.text))) {
      label = over;
    } else if (!label && ruled.some((r) => r.l !== l && Math.abs(r.l.from - l.from) < 3 && Math.abs(r.l.to - l.to) < 3 && r.l.at - l.at >= 12 && r.l.at - l.at <= 42 && r.item.room >= r.l.at - l.at - 4)) {
      label = over; // baris pertama dari beberapa garis jawaban
    } else if (!label) {
      continue; // garis pemisah, bukan isian
    }
    if (label?.text && !letters(label.text)) continue;
    const sign = SIGN_WORDS.test(label?.text || '');
    if (sign) item.y0 = l.at - core.clamp(item.room - 2, 17, 56);
    if (add({ ...item, label: label?.text, tail: Boolean(onLeft || onRow), repeat })) previous = { l, label };
  }

  // --- deretan "____" dan "...." --------------------------------------------------------
  for (const b of blanks.filter((x) => x.kind === 'run' || x.kind === 'dots' || x.kind === 'gap')) {
    if (b.x1 - b.x0 < 12) continue;
    const bottom = b.base + b.size * 0.22;
    const item = { kind: 'text', x0: b.x0, x1: b.x1, y0: bottom - core.clamp(b.size * 1.35, 11, 24), y1: bottom, source: b.kind === 'run' ? 'garis ketikan' : b.kind === 'dots' ? 'titik-titik' : 'ruang dalam kurung' };
    const onLeft = leftOf(item, 40);
    const label = onLeft || below(item, 10) || above(item, 60) || rightOf(item, 20);
    add({ ...item, label: label?.text, tail: Boolean(onLeft) });
  }
  if (found.length > MAX_SUGGESTIONS) return { found: [], crowdedLines, crowdedGrid: true };
  return { found, crowdedLines, crowdedGrid };
}

/** Jenis akhir sebuah usulan berdasarkan labelnya dan ruang yang tersedia. */
function refineKind(item) {
  const label = `${item.label || ''} ${item.hint || ''}`;
  if (item.kind !== 'text' || item.comb) return item;
  if (SIGN_WORDS.test(label) && item.y1 - item.y0 >= 14) return { ...item, kind: 'signature', multiline: false };
  // "Tempat, tanggal lahir" berisi dua hal, dan "tanggal ....." yang sempit hanya untuk angka harinya.
  if (DATE_WORDS.test(label) && !/tempat|place|\bjam\b|nomor|\bno\b/i.test(label) && !item.multiline && item.x1 - item.x0 >= 58) return { ...item, kind: 'date' };
  return item;
}

/**
 * Cari tempat kosong yang layak menjadi kolom formulir. Dokumen tidak diubah; `suggestions` bisa langsung
 * dikirim (setelah diperiksa pengguna) sebagai `newFields` ke fillAndCreateFormFields().
 *
 * @param {object} payload { filePath, password?, pageRange? }
 */
const detectFormFields = documentTask('Gagal mendeteksi kolom formulir.', async ({ mupdf, pdfDoc, payload, report }) => {
  const pageCount = pdfDoc.countPages();
  const pageIndexes = core.parsePageRange(payload.pageRange || '', pageCount);
  hasStaticXfa(pdfDoc);
  const model = loadModel(pdfDoc);
  // Awalan nama bertingkat ikut dihindari: "Alamat" tidak bisa dibuat bila sudah ada "Alamat.Kota".
  const names = new Set(model.fields.flatMap((f) => f.name.toLowerCase().split('.').map((_part, i, all) => all.slice(0, i + 1).join('.'))));
  const uniqueName = (base) => {
    let name = base;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base}_${n}`;
    names.add(name.toLowerCase());
    return name;
  };
  const suggestions = [];
  const notes = { scans: [], unread: [], crowded: [], grids: [] };
  for (let k = 0; k < pageIndexes.length; k++) {
    const pageIndex = pageIndexes[k];
    const page = pdfDoc.loadPage(pageIndex);
    try {
      const { width, height, bounds } = core.getPageFrame(mupdf, page);
      let text = readPageText(mupdf, page, bounds);
      const sideways = text.turn % 180 !== 0;
      const [readWidth, readHeight] = sideways ? [height, width] : [width, height];
      const shapes = readPageShapes(mupdf, page, text.toRead, width * height, text.blanks.some((b) => b.kind === 'box' || b.kind === 'circle'));
      let scan = null;
      if (shapes.scanned) {
        scan = readScan(mupdf, page, text.toRead, readWidth, readHeight);
        if (Math.abs(scan.tilt) > 0.0015) {
          text = readPageText(mupdf, page, bounds, scan.tilt);
          scan = readScan(mupdf, page, text.toRead, readWidth, readHeight);
        }
        shapes.h.push(...scan.h);
        shapes.v.push(...scan.v);
        (text.ink.length ? notes.scans : notes.unread).push(pageIndex + 1);
      }
      const widgets = model.widgets.filter((w) => w.pageIndex === pageIndex);
      const frame = widgets.length ? pageFrame(mupdf, pdfDoc, pageIndex) : null;
      const taken = widgets.map((w) => {
        const n = normRect(frame, rectOf(w.ref.get('Rect')));
        const onPage = [n.xNorm * width, n.yNorm * height, (n.xNorm + n.wNorm) * width, (n.yNorm + n.hNorm) * height].map((v, i) => v + bounds[i % 2]);
        const [x0, y0, x1, y1] = transformBox(text.toRead, onPage);
        return { x0, y0, x1, y1 };
      });
      const { found, crowdedLines, crowdedGrid } = suggestOnPage({ width: readWidth, height: readHeight, text, shapes, scan, taken });
      if (crowdedLines) notes.crowded.push(pageIndex + 1);
      if (crowdedGrid) notes.grids.push(pageIndex + 1);
      const toPage = mupdf.Matrix.invert(text.toRead);
      // Titik tengahnya yang dipetakan, supaya kotak di kertas miring tidak ikut membesar.
      const norm = (b) => {
        const [cx, cy] = mapPoint(toPage, (b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2);
        const [w, h] = sideways ? [b.y1 - b.y0, b.x1 - b.x0] : [b.x1 - b.x0, b.y1 - b.y0];
        return { xNorm: +((cx - w / 2 - bounds[0]) / width).toFixed(6), yNorm: +((cy - h / 2 - bounds[1]) / height).toFixed(6), wNorm: +(w / width).toFixed(6), hNorm: +(h / height).toFixed(6) };
      };
      // Urutan baca: baris demi baris dari atas, lalu dari kiri.
      found.sort((a, b) => (Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2) < 6 ? a.x0 - b.x0 : (a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2));
      for (const raw of found) {
        const item = refineKind(raw);
        const values = new Set();
        const exportValue = (label) => {
          const first = nameFromLabel(label) || 'Pilihan';
          let value = first;
          for (let n = 2; values.has(value); n++) value = `${first} ${n}`;
          values.add(value);
          return value;
        };
        const base = nameFromLabel(item.label, { tail: item.tail });
        const type = KINDS[item.kind][0];
        suggestions.push({
          pageIndex,
          kind: item.kind,
          name: uniqueName(base || `${DEFAULT_NAME[type]} ${suggestions.length + 1}`),
          tooltip: String(item.label || '').replace(/\s+/g, ' ').replace(/[\s:]+$/, '').slice(0, 120),
          ...norm(item),
          ...(text.turn ? { rotation: text.turn } : {}),
          ...(item.multiline ? { multiline: true } : {}),
          ...(item.comb ? { comb: true, maxLength: item.maxLength } : {}),
          ...(item.checkStyle ? { checkStyle: item.checkStyle } : {}),
          ...(item.parts ? { items: item.parts.map((p) => ({ pageIndex, ...norm(p), exportValue: exportValue(p.label), label: p.label })) } : {}),
          // Garis dan kotaknya sudah tercetak di halaman; bingkai tambahan hanya menumpuk.
          borderWidth: 0,
          borderColor: 'none',
          source: item.source,
        });
      }
    } finally {
      core.destroyQuietly(page);
    }
    report({ current: k + 1, total: pageIndexes.length, stage: 'detect', message: `Memeriksa halaman ${pageIndex + 1}` });
    await tick();
  }
  const warnings = [];
  const pages = (list) => `Halaman ${list.slice(0, 10).join(', ')}${list.length > 10 ? ', …' : ''}`;
  const scans = [...notes.scans, ...notes.unread].sort((a, b) => a - b);
  if (scans.length) warnings.push(`${pages(scans)} hasil pindai. Garis dan kotaknya dikenali dari gambar, jadi yang pudar atau terputus bisa terlewat; periksa lagi hasilnya.`);
  if (notes.unread.length) warnings.push(`${pages(notes.unread)} belum di-OCR, jadi nama kolomnya tidak terbaca. Jalankan OCR dulu supaya nama kolom terisi otomatis.`);
  if (notes.crowded.length) warnings.push(`${pages(notes.crowded)} berisi gambar garis yang sangat rapat, jadi garis dan kotak isian di halaman itu tidak diperiksa. Buat kolomnya sendiri bila ada.`);
  if (notes.grids.length) warnings.push(`${pages(notes.grids)} berisi ratusan petak atau lingkaran kosong yang rapat (kertas kotak-kotak, tabel absensi, grafik). Bagian itu dilewati; buat kolomnya sendiri bila memang untuk diisi.`);
  return { ok: true, pageCount, suggestions, suggestionCount: suggestions.length, ...(warnings.length ? { warnings } : {}) };
}, { fromDisk: true });

// ============================================================================
// 16. TAMPILAN TERSIMPAN
// ============================================================================
const compactText = (text) => text.normalize('NFKC').replace(/[\s\u00ad]+/g, '');

/** Teks di tampilan tersimpan: widget.key → teks tanpa spasi. Dibaca di dokumen lain karena memuat halaman aslinya saja sudah membuat MuPDF menggantinya. */
function storedTextsOf(mupdf, widgets) {
  const looks = new Map();
  const doc = new mupdf.PDFDocument();
  let map = null;
  try {
    map = doc.newGraftMap();
    for (const w of widgets) {
      const look = w.ref.get('AP', 'N');
      if (!look.isStream()) continue;
      const form = map.graftObject(look);
      form.put('Subtype', doc.newName('Form'));
      const [resources, forms] = [doc.newDictionary(), doc.newDictionary()];
      forms.put('Isi', form);
      resources.put('XObject', forms);
      doc.insertPage(-1, doc.addPage([-14400, -14400, 14400, 14400], 0, resources, '/Isi Do'));
      const page = doc.loadPage(doc.countPages() - 1);
      const text = page.toStructuredText('preserve-whitespace');
      const type3 = usesType3Font(form);
      looks.set(w.key, { text: compactText(text.asText()), honest: !type3 && drawsOnlyText(mupdf, page, form), type3 });
      core.destroyQuietly(text, page);
    }
    return looks;
  } finally {
    core.destroyQuietly(map, doc);
  }
}

/**
 * Apakah tampilan itu hanya berisi tulisan yang lapisan hurufnya jujur, ditambah latar, bingkai, atau garis pemisah kotak? Huruf yang
 * bentuknya lain dari yang diakui lapisan hurufnya, gambar, dan goresan lain berarti teks tampilan itu tidak bisa dipercaya.
 */
function drawsOnlyText(mupdf, page, form) {
  const numbers = (key, usual) => {
    const list = form.get(key).isArray() ? Array.from({ length: form.get(key).length }, (_, i) => form.get(key).get(i).asNumber()) : [];
    return list.length === usual.length ? list : usual;
  };
  const [x0, y0, x1, y1] = numbers('BBox', [0, 0, 0, 0]);
  const m = mupdf.Matrix.concat(numbers('Matrix', [1, 0, 0, 1, 0, 0]), page.getTransform());
  const box = mupdf.Rect.transform([Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)], m);
  const [width, height] = [box[2] - box[0], box[3] - box[1]];
  let honest = true;
  // Latar dan bingkai memenuhi kotaknya; garis pemisah kolom sisir tipis tetapi setinggi atau selebar kotak.
  const plain = ([a, b, c, d]) => {
    const [w, h] = [c - a, d - b];
    return (w >= width * 0.9 && h >= height * 0.9) || (w <= 2 && h >= height * 0.9) || (h <= 2 && w >= width * 0.9) || w <= 0 || h <= 0;
  };
  const glyphs = (text) => {
    text.walk({
      showGlyph: (font, _trm, glyph, unicode) => {
        if (unicode > 32 && font.encodeCharacter(unicode) !== glyph) honest = false;
        core.destroyQuietly(font);
      },
    });
  };
  const device = new mupdf.Device({
    fillPath: (path, _evenOdd, ctm) => {
      if (!plain(path.getBounds(null, ctm))) honest = false;
      core.destroyQuietly(path);
    },
    strokePath: (path, stroke, ctm) => {
      if (!plain(path.getBounds(stroke, ctm))) honest = false;
      core.destroyQuietly(path, stroke);
    },
    fillText: (text) => (glyphs(text), core.destroyQuietly(text)),
    strokeText: (text, stroke) => (glyphs(text), core.destroyQuietly(text, stroke)),
    // Tulisan pemotong bisa memperlihatkan bentuk lain daripada lapisan hurufnya; pembuat formulir biasa tidak memakainya di tampilan isian.
    clipText: (text) => ((honest = false), core.destroyQuietly(text)),
    clipStrokeText: (text, stroke) => ((honest = false), core.destroyQuietly(text, stroke)),
    ignoreText: (text) => core.destroyQuietly(text),
    clipPath: (path) => core.destroyQuietly(path),
    clipStrokePath: (path, stroke) => core.destroyQuietly(path, stroke),
    fillImage: (image) => ((honest = false), core.destroyQuietly(image)),
    fillImageMask: (image) => ((honest = false), core.destroyQuietly(image)),
    clipImageMask: (image) => core.destroyQuietly(image),
    fillShade: (shade) => {
      honest = false;
      shade.constructor._finalizer?.unregister(shade);
      shade.pointer = 0;
    },
  });
  try {
    page.run(device, mupdf.Matrix.identity);
    device.close();
  } catch (err) {
    if (isMemoryError(err)) throw err;
    honest = false;
  } finally {
    core.destroyQuietly(device);
  }
  return honest;
}

/** Huruf Type3 menggambar bentuknya dari isinya sendiri, jadi bentuk itu tidak bisa dicocokkan dengan lapisan hurufnya. */
function usesType3Font(form) {
  const seen = new Set();
  const work = [form];
  while (work.length && seen.size < 1e4) {
    const obj = work.pop();
    if (obj.isIndirect()) {
      if (seen.has(obj.asIndirect())) continue;
      seen.add(obj.asIndirect());
    }
    if (obj.isDictionary() || obj.isStream()) {
      if ((obj.get('Subtype').isName() && obj.get('Subtype').asName() === 'Type3') || !obj.get('CharProcs').isNull()) return true;
      obj.forEach((value) => work.push(value));
    } else if (obj.isArray()) {
      for (let i = 0; i < obj.length; i++) work.push(obj.get(i));
    }
  }
  return false;
}

/** Bilangan yang mungkin dimaksud angka-angka di teks itu, dengan titik atau koma sebagai pemisah ribuan. */
function amountsIn(text) {
  return (String(text).match(/\d[\d.,]*/g) || []).flatMap((token) => {
    const raw = token.replace(/[.,]$/, '');
    return [Number(raw.replace(/\./g, '').replace(',', '.')), Number(raw.replace(/,/g, ''))].filter(Number.isFinite);
  });
}

/**
 * Beri setiap kolom tampilan tersimpan yang sesuai dengan isinya, lalu padamkan NeedAppearances. Selama bendera itu menyala, pembaca PDF
 * menggambar isian menurut caranya sendiri; MuPDF menampilkan kode pilihan, bukan labelnya. Tampilan yang sudah benar dibiarkan, begitu juga
 * kolom yang sudah ditandatangani atau dikunci. Panggil sebelum memuat halaman. Mengembalikan daftar peringatan.
 */
function settleAppearances(mupdf, pdfDoc) {
  const need = getForm(pdfDoc).get('NeedAppearances');
  if (!has(need) || !need.asBoolean()) return [];
  const editor = new FormEditor(mupdf, pdfDoc);
  try {
    if (editor.limits.sealed) return [];
    const isTextual = (w) => w.type === 'text' || w.type === 'dropdown';
    const stored = storedTextsOf(mupdf, editor.model.widgets.filter(isTextual));
    const custom = (w) => formatOf(w.field)?.type === 'custom';
    const isRight = (w) => {
      if (w.type === 'listbox' || !has(w.ref.get('AP', 'N'))) return false;
      if (!isTextual(w)) return true;
      const { text: now = '', honest = false } = stored.get(w.key) || {};
      const wanted = compactText(shownTextOf(w));
      if (!honest) return false;
      if (now === wanted) return true;
      // Hasil skrip format yang tidak dikenal (mis. "1500" tampil "Rp 1.500,00") hanya ada di tampilan tersimpannya: angkanya harus sama persis.
      const letters = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
      if (!custom(w) || letters(wanted) === '') return false;
      const [shown, value] = [amountsIn(now), amountsIn(wanted)];
      if (!/\d/.test(wanted)) return letters(now).includes(letters(wanted)) && !/\d/.test(now);
      return value.length > 0 && (String(wanted).match(/\d[\d.,]*/g) || []).every((token) => amountsIn(token).some((v) => shown.includes(v)));
    };
    const wrong = editor.model.widgets.filter((w) => !isRight(w));
    const locked = wrong.filter((w) => editor.isLocked(w.field)).map((w) => w.field.name);
    wrong.filter((w) => !editor.isLocked(w.field)).forEach((w) => editor.mark(w));
    // Format buatan sendiri tidak bisa ditiru, jadi kolom seperti itu kini tampil tanpa formatnya.
    const plain = wrong.filter((w) => isTextual(w) && custom(w) && has(w.ref.get('AP', 'N')) && !editor.isLocked(w.field)).map((w) => w.field.name);
    // Huruf yang menggambar bentuknya sendiri bisa menampilkan angka lain di pembaca yang memakai tampilan tersimpan.
    const disguised = wrong.filter((w) => stored.get(w.key)?.type3 && !editor.isLocked(w.field)).map((w) => w.field.name);
    if (disguised.length) editor.warn(`Tampilan kolom ${listNames([...new Set(disguised)])} bisa menunjukkan isi lain di pembaca PDF tertentu, jadi digambar ulang dari isinya. Periksa kolom itu sebelum dibagikan.`);
    if (plain.length) editor.warn(`Tampilan kolom ${listNames([...new Set(plain)])} tidak cocok dengan isinya, jadi digambar ulang tanpa format khususnya. Periksa kolom itu sebelum dibagikan.`);
    editor.flush();
    getForm(pdfDoc).delete('NeedAppearances');
    if (locked.length) editor.warn(`Kolom ${listNames([...new Set(locked)])} dikunci oleh tanda tangan digital, jadi tampilannya tidak disesuaikan dengan isinya.`);
    return [...editor.notes];
  } catch (err) {
    if (isMemoryError(err)) throw err;
    return ['Sebagian tampilan isian formulir tidak bisa disiapkan, jadi pembaca PDF lain bisa menampilkannya sedikit berbeda.'];
  } finally {
    editor.destroy();
  }
}

module.exports = {
  inspectFormFields,
  fillAndCreateFormFields,
  detectFormFields,
  resetForm,
  exportFormData,
  importFormData,
  fillFromTable,
  flattenPdf,
  listWidgets,
  setWidgetValue,
  resetWidgets,
  settleAppearances,
  readFormEntries,
  csvCell,
  systemDelimiter,
};
