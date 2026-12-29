// ============================================================================
// KOMENTAR, DAFTAR ISI, TAUTAN, UKURAN
//
// Dua lapis:
//   - fungsi dokumen terbuka (suggestOutline, findTextLinks, buildCommentData, parseCommentData, buildCommentSummary):
//     dipakai sesi pembaca, sinkron, tidak mengubah dokumen yang diberikan;
//   - fungsi file (listComments dan seterusnya): buka, ubah, simpan.
// Membaca dan membuat komentar sendiri selalu lewat pdf-annot-model.js.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { DOMParser } = require('@xmldom/xmldom');
const core = require('./pdf-core');
const model = require('./pdf-annot-model');
const { buildTextLayer, rectsForRange } = require('./pdf-text-layer');

const { destroyQuietly, clamp, finiteOr, num } = core;

class ReviewError extends Error {
  constructor(message, code = 'REVIEW') {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
  }
}

// MuPDF yang sudah dimuat; fungsi sinkron memakainya bila pemanggil tidak mengirim `mupdf`.
let lib = null;
async function getMuPDF() {
  lib = await core.getMuPDF();
  return lib;
}
function useLib(mupdf) {
  if (mupdf) lib = mupdf;
  if (!lib) throw new ReviewError('Mesin PDF belum siap. Coba lagi sebentar.');
  return lib;
}

/** Kegagalan untuk pengguna: pesan yang memang ditulis untuknya diteruskan, pesan teknis MuPDF/Node tidak. */
function fail(err, message) {
  const known = err instanceof core.PdfOpenError || core.isOutOfMemory(err) || ['ReviewError', 'AnnotError'].includes(err?.name) || /\b(tidak|sedang|penuh|sudah)\b/i.test(String(err?.message || ''));
  if (!known) core.reportError('pdf-review-engine', err);
  return known ? core.failure(err, message) : { ok: false, error: message };
}

const TYPE_LABEL = {
  highlight: 'Stabilo',
  underline: 'Garis bawah',
  strikeout: 'Coret',
  squiggly: 'Garis bergelombang',
  note: 'Catatan tempel',
  freetext: 'Teks',
  callout: 'Teks dengan panah penunjuk',
  ink: 'Pena',
  line: 'Garis',
  arrow: 'Panah',
  rectangle: 'Kotak',
  ellipse: 'Elips',
  polygon: 'Poligon',
  polyline: 'Garis bersambung',
  cloud: 'Awan revisi',
  stamp: 'Stempel',
  image: 'Gambar',
  caret: 'Sisipan',
  attachment: 'Lampiran file',
  'measure-distance': 'Ukur jarak',
  'measure-perimeter': 'Ukur keliling',
  'measure-area': 'Ukur luas',
  unknown: 'Komentar lain',
};
const STATUS_LABEL = { none: '', accepted: 'Diterima', rejected: 'Ditolak', completed: 'Selesai', cancelled: 'Dibatalkan' };

// ============================================================================
// 1. MEMBACA KAMUS KOMENTAR
// ============================================================================
const isSet = (o) => Boolean(o) && !o.isNull();
const solid = (o) => (isSet(o) ? o.resolve() : null);
const dictOf = (o) => {
  const d = solid(o);
  return d?.isDictionary() ? d : null;
};
const nameOf = (o) => (isSet(o) && o.isName() ? o.asName() : '');
const textOf = (o) => (isSet(o) && o.isString() ? o.asString() : '');
const numberOf = (o, fallback = 0) => (isSet(o) && o.isNumber() ? o.asNumber() : fallback);
function numbersOf(o) {
  const a = solid(o);
  if (!a?.isArray()) return null;
  return Array.from({ length: a.length }, (_, i) => numberOf(a.get(i), NaN)).filter(Number.isFinite);
}

/** Isi /Annots apa adanya, termasuk balasan dan status yang dilipat oleh model komentar. */
function rawAnnots(doc, pageIndex) {
  const list = solid(doc.findPage(pageIndex).get('Annots'));
  const out = [];
  for (let i = 0; list?.isArray() && i < list.length; i++) {
    const ref = list.get(i);
    const dict = dictOf(ref);
    if (dict) out.push({ index: i, ref, number: ref.isIndirect() ? ref.asIndirect() : 0, dict, subtype: nameOf(dict.get('Subtype')) });
  }
  return out;
}
const isMarkup = (raw) => !['Widget', 'Link', 'Popup'].includes(raw.subtype);

/** Komentar satu halaman; halaman tanpa komentar tidak perlu dimuat. */
function commentsOfPage(doc, pageIndex) {
  return rawAnnots(doc, pageIndex).some(isMarkup) ? model.listAnnotations(lib, doc, pageIndex) : [];
}

/**
 * Komentar, balasan, dan status satu halaman untuk diekspor: { pageIndex, raw, id, parentId, group }.
 * Balasan ditunjuk dengan nama (/NM) karena nomor objek tidak berlaku di luar file ini.
 */
function exportEntries(doc, pageIndex) {
  const raws = rawAnnots(doc, pageIndex).filter(isMarkup);
  if (!raws.length) return [];
  const listed = new Map(model.listAnnotations(lib, doc, pageIndex).map((a) => [a.annotIndex, a]));
  const taken = new Set([...listed.values()].map((a) => a.id));
  for (const raw of raws) {
    raw.id = listed.get(raw.index)?.id;
    if (raw.id) continue;
    const name = textOf(raw.dict.get('NM'));
    raw.id = name && !taken.has(name) ? name : `psp-${pageIndex}-${raw.index}`;
    taken.add(raw.id);
  }
  const byNumber = new Map(raws.filter((r) => r.number).map((r) => [r.number, r.id]));
  const userUnit = numberOf(doc.findPage(pageIndex).get('UserUnit'), 1) || 1;
  return raws.map((raw) => {
    const irt = raw.dict.get('IRT');
    const parentId = isSet(irt) ? (irt.isString() ? irt.asString() : (irt.isIndirect() && byNumber.get(irt.asIndirect())) || '') : '';
    return { pageIndex, userUnit, raw, id: raw.id, parentId, group: nameOf(raw.dict.get('RT')) === 'Group', plain: listed.get(raw.index)?.contents };
  });
}

// ============================================================================
// 2. EKSPOR: XFDF & FDF
// ============================================================================
const XFDF_NAME = {
  Text: 'text',
  Highlight: 'highlight',
  Underline: 'underline',
  StrikeOut: 'strikeout',
  Squiggly: 'squiggly',
  FreeText: 'freetext',
  Ink: 'ink',
  Line: 'line',
  Square: 'square',
  Circle: 'circle',
  Polygon: 'polygon',
  PolyLine: 'polyline',
  Stamp: 'stamp',
  Caret: 'caret',
  FileAttachment: 'fileattachment',
};
const SUBTYPE_OF = Object.fromEntries(Object.entries(XFDF_NAME).map(([k, v]) => [v, k]));
const FLAG_NAMES = ['invisible', 'hidden', 'print', 'nozoom', 'norotate', 'noview', 'readonly', 'locked', 'togglenoview', 'lockedcontents'];
const MEASURE_KEYS = { X: 'axis', D: 'distance', A: 'area' };

const xmlText = (value) =>
  String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
const xmlAttr = (value) => xmlText(value).replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');
const decimal = (v) => String(Math.round(v * 1e6) / 1e6);
const hexOf = (bytes) => Buffer.from(bytes).toString('hex').toUpperCase();
const pairsText = (list) => {
  const out = [];
  for (let i = 0; i + 1 < list.length; i += 2) out.push(`${decimal(list[i])},${decimal(list[i + 1])}`);
  return out.join(';');
};

function streamBytes(stream, raw) {
  const buf = raw ? stream.readRawStream() : stream.readStream();
  try {
    return Buffer.from(buf.asUint8Array());
  } finally {
    destroyQuietly(buf);
  }
}

const SKIP_KEYS = new Set(['P', 'Parent', 'Popup', 'IRT', 'StructParent', 'StructParents', 'Length']);
const isStructure = (dict) => ['Page', 'Pages', 'Catalog', 'StructElem'].includes(nameOf(dict.get('Type')));

/** Objek PDF dalam bentuk XML seperti yang ditulis Acrobat di dalam <appearance>. */
function objectToXml(o, key = null, trail = []) {
  const k = key === null ? '' : ` KEY="${xmlAttr(key)}"`;
  if (!isSet(o)) return '';
  const number = o.isIndirect() ? o.asIndirect() : 0;
  if (trail.length > 40 || (number && trail.includes(number))) return '';
  const next = number ? [...trail, number] : trail;
  if (o.isBoolean()) return `<BOOL${k} VAL="${o.asBoolean()}"/>`;
  if (o.isInteger()) return `<INT${k} VAL="${o.asNumber()}"/>`;
  if (o.isNumber()) return `<FIXED${k} VAL="${decimal(o.asNumber())}"/>`;
  if (o.isName()) return `<NAME${k} VAL="${xmlAttr(o.asName())}"/>`;
  if (o.isString()) {
    const bytes = Buffer.from(o.asByteString());
    return bytes.every((b) => b >= 0x20 && b < 0x7f) ? `<STRING${k} VAL="${xmlAttr(bytes.toString('latin1'))}"/>` : `<STRING${k} ENCODING="HEX" VAL="${hexOf(bytes)}"/>`;
  }
  const body = [];
  if (o.isArray()) {
    for (let i = 0; i < o.length; i++) body.push(objectToXml(o.get(i), null, next));
    return `<ARRAY${k}>${body.join('')}</ARRAY>`;
  }
  if (isStructure(o)) return '';
  o.forEach((v, name) => {
    if (!SKIP_KEYS.has(String(name))) body.push(objectToXml(v, String(name), next));
  });
  if (!o.isStream()) return `<DICT${k}>${body.join('')}</DICT>`;
  return `<STREAM${k}>${body.join('')}<DATA MODE="RAW" ENCODING="HEX">${hexOf(streamBytes(o, true))}</DATA></STREAM>`;
}

function normalStream(dict) {
  let n = solid(dict.get('AP', 'N'));
  if (n && !n.isStream() && n.isDictionary()) n = solid(n.get(nameOf(dict.get('AS')) || 'Off'));
  return n?.isStream() ? n : null;
}

/** Hanya tampilan normal yang dikirim. Data stempel aplikasi ini dititipkan di kamusnya supaya tetap bisa disunting. */
function appearanceXml(dict) {
  const n = normalStream(dict);
  if (!n) return '';
  const own = ['PSPStamp', 'PSPKind'].map((key) => objectToXml(dict.get(key), key)).join('');
  const stream = objectToXml(n, 'N');
  const at = stream.lastIndexOf('<DATA '); // yang terakhir milik tampilan itu sendiri; sebelumnya milik gambar dan huruf di dalamnya
  return `<appearance>${Buffer.from(`<DICT KEY="AP">${stream.slice(0, at)}${own}${stream.slice(at)}</DICT>`, 'utf8').toString('base64')}</appearance>`;
}

function measureXml(measure, userUnit) {
  const parts = [];
  for (const [key, element] of Object.entries(MEASURE_KEYS)) {
    const f = dictOf(solid(measure.get(key))?.isArray() ? solid(measure.get(key)).get(0) : null);
    if (!f) continue;
    let c = numberOf(f.get('C'), 1);
    // Skala persis aplikasi ini; /C hanya tersimpan sampai tujuh angka.
    const own = /^([\d.e+-]+)\|\d$/.exec(textOf(measure.get('PSPScale')));
    if (own && key === 'X') c = exactFactor(Number(own[1]) * userUnit, textOf(f.get('U')), c);
    parts.push(`<${element}><number-format u="${xmlAttr(textOf(f.get('U')))}" c="${c}" f="${nameOf(f.get('F')) || 'D'}" d="${numberOf(f.get('D'), 100)}"/></${element}>`);
  }
  return `<measure rateValue="${xmlAttr(textOf(measure.get('R')))}">${parts.join('')}</measure>`;
}
const MM_PER = { mm: 1, cm: 10, m: 1000, km: 1e6, in: 25.4, ft: 304.8, yd: 914.4, mi: 1609344, pt: 25.4 / 72 };
/** Angka /C berketelitian penuh bila cocok dengan yang tersimpan, selain itu angka tersimpan. */
function exactFactor(ratio, unit, stored) {
  const c = (ratio * (25.4 / 72)) / (MM_PER[unit.trim()] || NaN);
  return Math.abs(c - stored) <= Math.abs(stored) * 1e-5 ? c : stored;
}

function xfdfElement(entry) {
  const { raw, pageIndex } = entry;
  const { dict } = raw;
  const tag = XFDF_NAME[raw.subtype];
  const attrs = [];
  const children = [];
  const put = (name, value) => {
    if (value !== '' && value !== null && value !== undefined) attrs.push(`${name}="${xmlAttr(value)}"`);
  };
  const colorOf = (key) => {
    const c = numbersOf(dict.get(key));
    return c?.length ? core.rgb01ToHex(c).toUpperCase() : '';
  };
  const list = (key) => (numbersOf(dict.get(key)) || []).map(decimal).join(',');
  put('page', pageIndex);
  put('rect', list('Rect'));
  put('color', colorOf('C'));
  put('interior-color', colorOf('IC'));
  const flags = numberOf(dict.get('F'));
  put('flags', FLAG_NAMES.filter((_, i) => flags & (1 << i)).join(','));
  put('name', entry.id);
  put('title', textOf(dict.get('T')));
  put('subject', textOf(dict.get('Subj')));
  put('date', textOf(dict.get('M')));
  put('creationdate', textOf(dict.get('CreationDate')));
  if (isSet(dict.get('CA'))) put('opacity', decimal(numberOf(dict.get('CA'), 1)));
  if (entry.parentId) {
    put('inreplyto', entry.parentId);
    put('replyType', entry.group ? 'group' : 'reply');
  }
  put('IT', nameOf(dict.get('IT')));

  const bs = dictOf(dict.get('BS'));
  const border = numbersOf(dict.get('Border'));
  const width = bs ? numberOf(bs.get('W'), 1) : border?.length >= 3 ? border[2] : null;
  if (width !== null && !['Text', 'Stamp', 'FileAttachment', 'Caret'].includes(raw.subtype) && !dict.get('QuadPoints').isArray()) put('width', decimal(width));
  const dash = nameOf(bs?.get('S')) === 'D';
  if (nameOf(dict.get('BE', 'S')) === 'C') {
    put('style', 'cloudy');
    put('intensity', decimal(numberOf(dict.get('BE', 'I'), 1)));
  } else if (dash) put('style', 'dash');
  if (dash) put('dashes', (numbersOf(bs.get('D')) || [3]).map(decimal).join(','));

  const endings = dict.get('LE');
  const le = solid(endings)?.isArray() ? [0, 1].map((i) => nameOf(solid(endings).get(i)) || 'None') : nameOf(endings) ? [nameOf(endings), null] : null;
  switch (raw.subtype) {
    case 'Highlight':
    case 'Underline':
    case 'StrikeOut':
    case 'Squiggly':
      put('coords', list('QuadPoints'));
      break;
    case 'Line': {
      const l = numbersOf(dict.get('L')) || [];
      put('start', l.slice(0, 2).map(decimal).join(','));
      put('end', l.slice(2, 4).map(decimal).join(','));
      for (const [key, name] of [['LL', 'leaderLength'], ['LLE', 'leaderExtend'], ['LLO', 'leaderOffset']]) if (numberOf(dict.get(key))) put(name, decimal(numberOf(dict.get(key))));
      if (isSet(dict.get('Cap'))) put('caption', dict.get('Cap').asBoolean() ? 'yes' : 'no');
      break;
    }
    case 'Polygon':
    case 'PolyLine':
      children.push(`<vertices>${pairsText(numbersOf(dict.get('Vertices')) || [])}</vertices>`);
      break;
    case 'Ink': {
      const strokes = solid(dict.get('InkList'));
      const gestures = Array.from({ length: strokes?.isArray() ? strokes.length : 0 }, (_, i) => `<gesture>${pairsText(numbersOf(strokes.get(i)) || [])}</gesture>`);
      children.push(`<inklist>${gestures.join('')}</inklist>`);
      break;
    }
    case 'FreeText':
      put('justification', ['left', 'centered', 'right'][numberOf(dict.get('Q'))]);
      if (numberOf(dict.get('Rotate'))) put('rotation', numberOf(dict.get('Rotate')));
      put('callout', list('CL'));
      children.push(`<defaultappearance>${xmlText(textOf(dict.get('DA')))}</defaultappearance>`);
      if (textOf(dict.get('DS'))) children.push(`<defaultstyle>${xmlText(textOf(dict.get('DS')))}</defaultstyle>`);
      break;
    case 'Text':
      put('state', textOf(dict.get('State')));
      put('statemodel', textOf(dict.get('StateModel')));
      put('icon', nameOf(dict.get('Name')));
      break;
    case 'Stamp':
      put('icon', nameOf(dict.get('Name')));
      children.push(appearanceXml(dict));
      break;
    case 'Caret':
      put('symbol', nameOf(dict.get('Sy')) === 'P' ? 'paragraph' : '');
      break;
    case 'FileAttachment': {
      put('icon', nameOf(dict.get('Name')));
      const spec = isSet(dict.get('FS')) ? readSpec(dict.get('FS')) : null;
      put('file', spec?.fileName);
      const bytes = spec?.read();
      if (!bytes) break;
      put('mimetype', spec.mimeType);
      put('size', bytes.length);
      const packed = zlib.deflateSync(bytes);
      children.push(`<data MODE="raw" encoding="hex" length="${packed.length}" filter="FlateDecode">${hexOf(packed)}</data>`);
      break;
    }
    default:
  }
  if (isSet(dict.get('RD'))) put('fringe', list('RD'));
  if (le && raw.subtype !== 'Text') {
    put('head', le[0]);
    put('tail', le[1]);
  }
  if (dictOf(dict.get('Measure'))) children.push(measureXml(dictOf(dict.get('Measure')), entry.userUnit));
  const contents = textOf(dict.get('Contents')) || entry.plain || '';
  if (contents) children.push(`<contents>${xmlText(contents)}</contents>`);
  const rich = textOf(dict.get('RC'));
  const body = /<body[\s>][\s\S]*<\/body>/i.exec(rich)?.[0];
  if (body && parseXml(body)) children.push(`<contents-richtext>${body}</contents-richtext>`);
  return `<${tag} ${attrs.join(' ')}>${children.join('')}</${tag}>`;
}

function readSpec(fs_) {
  try {
    if (dictOf(fs_)) return core.readFileSpec(fs_);
  } catch {
    // lampiran rusak: yang dikirim hanya komentarnya
  }
  return { fileName: path.win32.basename(textOf(fs_) || 'lampiran'), mimeType: '', read: () => null };
}

function buildXfdf(entries, fileName) {
  const lines = entries.map(xfdfElement);
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve"><annots>${lines.join('\n')}</annots><f href="${xmlAttr(fileName)}"/></xfdf>\n`,
    'utf8'
  );
}

/** FDF: kamus komentar disalin utuh beserta tampilannya, dengan penomoran objek sendiri. */
function buildFdf(entries, fileName) {
  const bodies = [null]; // objek 1 = akar
  const numbers = new Map();
  const literal = (text) => `<FEFF${Buffer.from(String(text), 'utf16le').swap16().toString('hex').toUpperCase()}>`;
  const nameText = (n) => `/${Buffer.from(String(n), 'utf8').toString('latin1').replace(/[^A-Za-z0-9_.+-]/g, (c) => `#${c.charCodeAt(0).toString(16).padStart(2, '0')}`)}`;
  const write = (o) => {
    if (!isSet(o)) return 'null';
    if (!o.isIndirect()) return direct(o);
    const n = o.asIndirect();
    if (!numbers.has(n)) {
      if (o.isDictionary() && isStructure(o)) return 'null';
      numbers.set(n, bodies.push(null));
      bodies[numbers.get(n) - 1] = direct(o.resolve(), true);
    }
    return `${numbers.get(n)} 0 R`;
  };
  const fields = (o, extra = {}) => {
    const out = [];
    o.forEach((v, key) => {
      if (!SKIP_KEYS.has(String(key)) && !(String(key) in extra)) out.push(`${nameText(key)} ${write(v)}`);
    });
    for (const [key, value] of Object.entries(extra)) if (value !== null) out.push(`${nameText(key)} ${value}`);
    return out.join(' ');
  };
  function direct(o, top = false) {
    if (o.isArray()) return `[${Array.from({ length: o.length }, (_, i) => write(o.get(i))).join(' ')}]`;
    if (!o.isDictionary() && !o.isStream()) return o.toString(true, true);
    if (!top || !o.isStream()) return `<<${fields(o)}>>`;
    const bytes = streamBytes(o, true);
    return Buffer.concat([Buffer.from(`<<${fields(o, { Length: String(bytes.length) })}>>\nstream\n`, 'latin1'), bytes, Buffer.from('\nendstream', 'latin1')]);
  }
  const refs = entries.map((e) => {
    const at = bodies.push(null);
    const extra = { Page: String(e.pageIndex), NM: literal(e.id), IRT: e.parentId ? literal(e.parentId) : null };
    bodies[at - 1] = `<<${fields(e.raw.dict, extra)}>>`;
    return `${at} 0 R`;
  });
  bodies[0] = `<</Type/Catalog/FDF<</F ${literal(fileName)}/UF ${literal(fileName)}/Annots[${refs.join(' ')}]>>>>`;
  const parts = [Buffer.from('%FDF-1.2\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  bodies.forEach((body, i) => parts.push(Buffer.from(`${i + 1} 0 obj\n`), Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'), Buffer.from('\nendobj\n')));
  parts.push(Buffer.from('trailer\n<</Root 1 0 R>>\n%%EOF\n'));
  return Buffer.concat(parts);
}

function commentData(doc, { format = 'xfdf', fileName = 'dokumen.pdf' } = {}) {
  if (!['xfdf', 'fdf'].includes(format)) throw new ReviewError('Format ekspor komentar harus XFDF atau FDF.');
  const entries = [];
  let omitted = 0;
  for (let i = 0; i < doc.countPages(); i++) {
    for (const entry of exportEntries(doc, i)) {
      if (format === 'xfdf' && !XFDF_NAME[entry.raw.subtype]) omitted++;
      else entries.push(entry);
    }
  }
  return { bytes: format === 'fdf' ? buildFdf(entries, fileName) : buildXfdf(entries, fileName), omitted };
}

/** Komentar sebagai file XFDF/FDF untuk dibuka di Acrobat, Foxit, atau aplikasi ini. */
function buildCommentData(mupdf, pdfDoc, options = {}) {
  useLib(mupdf);
  return commentData(pdfDoc, options).bytes;
}

// ============================================================================
// 3. IMPOR: XFDF & FDF
//
// Isi file dituangkan dulu ke kamus PDF di dokumen sementara yang ukuran halamannya sama, lalu dibaca dengan model
// komentar. Dengan begitu kebiasaan tiap aplikasi (urutan /QuadPoints, /RD, gaya teks, teks berformat, balasan)
// ditangani di satu tempat yang sama dengan komentar di PDF biasa.
// ============================================================================
function parseXml(text) {
  let broken = false;
  const bad = () => {
    broken = true;
  };
  try {
    const doc = new DOMParser({ errorHandler: { warning() {}, error: bad, fatalError: bad } }).parseFromString(text, 'text/xml');
    return broken || !doc?.documentElement ? null : doc.documentElement;
  } catch {
    return null;
  }
}
const localName = (el) => String(el.localName || el.nodeName).replace(/^.*:/, '').toLowerCase();
const childrenOf = (el) => Array.from(el?.childNodes || []).filter((n) => n.nodeType === 1);
const childOf = (el, name) => childrenOf(el).find((c) => localName(c) === name) || null;
function attributesOf(el) {
  const out = {};
  for (let i = 0; i < el.attributes.length; i++) out[localName(el.attributes[i])] = el.attributes[i].value;
  return out;
}
const numberList = (text) =>
  String(text ?? '')
    .split(/[\s,;]+/)
    .filter(Boolean)
    .map(Number)
    .filter(Number.isFinite);
const unhex = (text) => Buffer.from(String(text || '').replace(/[^0-9a-f]/gi, ''), 'hex');

function decodeXmlBytes(buffer) {
  const declared = /^[^>]*encoding=["']([\w-]+)["']/i.exec(buffer.toString('latin1', 0, 200));
  return core.decodeText(buffer, declared?.[1]).replace(/^\ufeff/, '');
}

/** Kebalikan objectToXml(). */
function xmlToObject(doc, el, depth = 0) {
  const a = attributesOf(el);
  if (depth > 60) return doc.newNull();
  switch (localName(el)) {
    case 'bool':
      return doc.newBoolean(/^(true|1)$/i.test(a.val));
    case 'int':
      return doc.newInteger(Math.trunc(finiteOr(a.val, 0)));
    case 'fixed':
    case 'real':
      return doc.newReal(finiteOr(a.val, 0));
    case 'name':
      return doc.newName(String(a.val ?? ''));
    case 'string':
      return /hex/i.test(a.encoding || '') ? doc.newByteString(unhex(a.val)) : doc.newString(String(a.val ?? el.textContent ?? ''));
    case 'array': {
      const arr = doc.newArray();
      childrenOf(el).forEach((c) => arr.push(xmlToObject(doc, c, depth + 1)));
      return arr;
    }
    case 'dict':
    case 'stream': {
      const dict = doc.newDictionary();
      let data = null;
      for (const c of childrenOf(el)) {
        if (localName(c) === 'data') data = c;
        else if (c.getAttribute('KEY')) dict.put(c.getAttribute('KEY'), xmlToObject(doc, c, depth + 1));
      }
      if (localName(el) === 'dict') return dict;
      const d = data ? attributesOf(data) : {};
      const bytes = /hex/i.test(d.encoding || '') ? unhex(data.textContent) : Buffer.from(data?.textContent || '', 'latin1');
      // RAW = masih terkompresi menurut /Filter; FILTERED = sudah berupa isi akhirnya.
      if (/raw/i.test(d.mode || '') && isSet(dict.get('Filter'))) return doc.addRawStream(bytes, dict);
      dict.delete('Filter');
      dict.delete('DecodeParms');
      return doc.addStream(bytes, dict);
    }
    default:
      return doc.newNull();
  }
}

/** <measure> → /Measure. `unitScale` = satuan halaman per titik tampilan (1/UserUnit). */
function measureDict(doc, el, unitScale) {
  const found = {};
  for (const c of childrenOf(el)) {
    const key = { a: 'A', d: 'D', x: 'X' }[localName(c).replace('axis', 'x')[0]];
    const a = attributesOf(childrenOf(c)[0] || c);
    if (key && a.c !== undefined) found[key] = { c: finiteOr(a.c, 1), d: Math.max(1, Math.trunc(finiteOr(a.d, 100))), u: String(a.u || ''), f: a.f || 'D' };
  }
  if (!found.X && !found.D) return null;
  const m = doc.newDictionary();
  m.put('Type', doc.newName('Measure'));
  m.put('Subtype', doc.newName('RL'));
  m.put('R', doc.newString(el.getAttribute('rateValue') || ''));
  for (const [key, v] of Object.entries(found)) {
    const f = doc.newDictionary();
    f.put('Type', doc.newName('NumberFormat'));
    f.put('U', doc.newString(v.u));
    f.put('C', v.c);
    f.put('D', v.d);
    f.put('F', doc.newName(v.f));
    const list = doc.newArray();
    list.push(f);
    m.put(key, list);
  }
  // Angka di kamus PDF hanya tujuh digit; skala persisnya dititipkan seperti yang dilakukan model komentar.
  const mm = MM_PER[found.X?.u.trim()];
  if (mm && found.X.c > 0 && (!found.D || (found.D.c === 1 && found.D.u.trim() === found.X.u.trim()))) {
    const ratio = Number(((found.X.c * unitScale * mm) / (25.4 / 72)).toPrecision(9));
    m.put('PSPScale', doc.newString(`${ratio}|${clamp(Math.round(Math.log10((found.D || found.X).d)), 0, 4)}`));
  }
  return m;
}

/** Satu elemen di <annots> → kamus komentar, atau alasan (teks) bila tidak bisa dipakai. */
function dictFromXfdf(doc, el, unitScale) {
  const a = attributesOf(el);
  const subtype = SUBTYPE_OF[localName(el)];
  if (!subtype) return 'jenisnya tidak didukung';
  const d = doc.newDictionary();
  const name = (key, value) => value && d.put(key, doc.newName(String(value)));
  const text = (key, value) => value && d.put(key, doc.newString(String(value)));
  const list = (key, value, least) => {
    const n = numberList(value);
    if (n.length >= least) d.put(key, n);
    return n.length >= least;
  };
  const color = (key, value) => /^#[0-9a-f]{6}$/i.test(value || '') && d.put(key, core.hexToRgb01(value));
  name('Type', 'Annot');
  name('Subtype', subtype);
  if (!list('Rect', a.rect, 4)) return 'posisinya tidak terbaca';
  color('C', a.color);
  color('IC', a['interior-color']);
  let flags = 0;
  for (const f of String(a.flags ?? 'print').toLowerCase().split(/[\s,]+/)) if (FLAG_NAMES.includes(f)) flags |= 1 << FLAG_NAMES.indexOf(f);
  d.put('F', flags);
  text('NM', a.name);
  text('T', a.title);
  text('Subj', a.subject);
  text('M', a.date);
  text('CreationDate', a.creationdate);
  if (a.opacity !== undefined) d.put('CA', clamp(finiteOr(a.opacity, 1), 0, 1));
  text('IRT', a.inreplyto);
  if (a.inreplyto) name('RT', /^group$/i.test(a.replytype || '') ? 'Group' : 'R');
  name('IT', a.it || a.intent);
  const style = String(a.style || '').toLowerCase();
  if (a.width !== undefined || style) {
    const dashes = numberList(a.dashes);
    const dashed = style.startsWith('dash') || dashes.length > 0;
    const bs = doc.newDictionary();
    bs.put('W', Math.max(0, finiteOr(a.width, 1)));
    bs.put('S', doc.newName(dashed ? 'D' : 'S'));
    if (dashed) bs.put('D', dashes.length ? dashes : [3]);
    d.put('BS', bs);
  }
  if (style === 'cloudy') {
    const be = doc.newDictionary();
    be.put('S', doc.newName('C'));
    be.put('I', finiteOr(a.intensity, 1));
    d.put('BE', be);
  }
  const contents = childOf(el, 'contents');
  const rich = childOf(el, 'contents-richtext');
  if (contents || a.contents) d.put('Contents', doc.newString(contents ? contents.textContent : a.contents));
  if (rich) text('RC', childrenOf(rich).map(String).join('') || rich.textContent);
  list('RD', a.fringe, 4);
  if (a.head || a.tail) {
    const le = doc.newArray();
    le.push(doc.newName(a.head || 'None'));
    le.push(doc.newName(a.tail || 'None'));
    d.put('LE', subtype === 'FreeText' ? doc.newName(a.head || 'None') : le);
  }
  name('Name', a.icon);

  switch (subtype) {
    case 'Highlight':
    case 'Underline':
    case 'StrikeOut':
    case 'Squiggly':
      if (!list('QuadPoints', a.coords, 8)) return 'posisi teksnya tidak terbaca';
      break;
    case 'Line': {
      const points = [...numberList(a.start).slice(0, 2), ...numberList(a.end).slice(0, 2)];
      if (points.length < 4) return 'titik garisnya tidak terbaca';
      d.put('L', points);
      if (/^(yes|true|1)$/i.test(a.caption || '')) d.put('Cap', true);
      break;
    }
    case 'Polygon':
    case 'PolyLine':
      if (!list('Vertices', childOf(el, 'vertices')?.textContent || a.vertices, 4)) return 'titik bentuknya tidak terbaca';
      break;
    case 'Ink': {
      const strokes = doc.newArray();
      for (const g of childrenOf(childOf(el, 'inklist'))) {
        const points = numberList(g.textContent);
        if (points.length > 1) strokes.push(points);
      }
      if (!strokes.length) return 'goresannya tidak terbaca';
      d.put('InkList', strokes);
      break;
    }
    case 'FreeText':
      text('DA', childOf(el, 'defaultappearance')?.textContent);
      text('DS', childOf(el, 'defaultstyle')?.textContent);
      d.put('Q', { centered: 1, center: 1, right: 2 }[String(a.justification || '').toLowerCase()] ?? 0);
      list('CL', a.callout, 4);
      break;
    case 'Text':
      text('State', a.state);
      text('StateModel', a.statemodel);
      break;
    case 'Stamp':
      putAppearance(doc, d, childOf(el, 'appearance')?.textContent);
      break;
    case 'FileAttachment': {
      const bytes = attachedBytes(childOf(el, 'data'));
      if (typeof bytes === 'string') return bytes;
      d.put('FS', core.createFileSpec(doc, { name: a.file || 'lampiran', bytes, createdAt: 0 }));
      break;
    }
    default:
  }
  const measure = childOf(el, 'measure');
  const m = measure ? measureDict(doc, measure, unitScale) : null;
  if (m) d.put('Measure', m);
  return d;
}

function putAppearance(doc, dict, packed) {
  const root = packed ? parseXml(Buffer.from(packed.replace(/\s+/g, ''), 'base64').toString('utf8')) : null;
  const ap = root ? xmlToObject(doc, root) : null;
  if (!ap?.isDictionary()) return;
  const n = ap.get('N');
  for (const key of ['PSPStamp', 'PSPKind']) if (n.isStream() && isSet(n.get(key))) dict.put(key, n.get(key));
  dict.put('AP', ap);
}

/** Isi file di elemen <data>, atau alasan (teks) bila tidak ada atau rusak. */
function attachedBytes(data) {
  if (!data) return 'isi file lampirannya tidak disertakan';
  const a = attributesOf(data);
  const bytes = /base64/i.test(a.encoding || '') ? Buffer.from(data.textContent, 'base64') : unhex(data.textContent);
  if (!/flate/i.test(a.filter || '')) return bytes;
  try {
    return zlib.inflateSync(bytes);
  } catch {
    return /filtered/i.test(a.mode || '') ? bytes : 'isi file lampirannya rusak';
  }
}

/** Ukuran halaman tujuan: dari dokumennya, atau dari daftar { width, height, rotation } dalam ukuran tampil. */
function pageShapes(pdfDoc, pages) {
  if (pdfDoc) {
    return Array.from({ length: pdfDoc.countPages() }, (_, i) => {
      const obj = pdfDoc.findPage(i);
      const box = (key) => {
        const b = numbersOf(obj.getInheritable(key));
        return b?.length >= 4 ? b.slice(0, 4) : null;
      };
      return { media: box('MediaBox') || [0, 0, 612, 792], crop: box('CropBox'), rotate: numberOf(obj.getInheritable('Rotate')), unit: numberOf(obj.get('UserUnit'), 1) || 1 };
    });
  }
  if (!Array.isArray(pages) || !pages.length) throw new ReviewError('Ukuran halaman dokumen tujuan belum diketahui.');
  return pages.map((p) => {
    const rotate = finiteOr(p.rotation, 0);
    const turned = Math.round(rotate / 90) % 2 !== 0;
    const [w, h] = [finiteOr(p.width, 595), finiteOr(p.height, 842)];
    return { media: turned ? [0, 0, h, w] : [0, 0, w, h], crop: null, rotate, unit: 1 };
  });
}

function openFdf(buffer) {
  let doc = null;
  try {
    doc = lib.Document.openDocument(buffer, 'application/pdf').asPDF();
    if (dictOf(doc.getTrailer().get('Root', 'FDF'))) return doc;
  } catch {
    // bukan struktur FDF yang bisa dibaca; pesannya di bawah
  }
  destroyQuietly(doc);
  throw new ReviewError('File FDF ini rusak dan tidak bisa dibaca.', 'INVALID');
}

/** Tuangkan semua komentar di file ke dokumen sementara. Mengembalikan Map halaman tujuan → halaman sementara. */
function pourComments(temp, data, isFdf, shapes, skip) {
  const slots = new Map();
  const add = (pageIndex, make) => {
    const shape = Number.isInteger(pageIndex) ? shapes[pageIndex] : null;
    if (!shape) return skip('halamannya tidak ada di dokumen ini');
    const made = make(shape);
    if (typeof made === 'string') return skip(made);
    if (!slots.has(pageIndex)) {
      const page = temp.addPage(shape.media, shape.rotate, temp.newDictionary(), '');
      if (shape.crop) page.put('CropBox', shape.crop);
      if (shape.unit !== 1) page.put('UserUnit', shape.unit);
      page.put('Annots', temp.newArray());
      temp.insertPage(-1, page);
      slots.set(pageIndex, temp.countPages() - 1);
    }
    return temp.findPage(slots.get(pageIndex)).get('Annots').push(made.isIndirect() ? made : temp.addObject(made));
  };
  const ignored = ['popup', 'link', 'widget'];
  if (!isFdf) {
    const root = parseXml(decodeXmlBytes(data));
    if (!root || localName(root) !== 'xfdf') throw new ReviewError('File ini bukan data komentar XFDF atau FDF yang bisa dibaca.', 'INVALID');
    for (const el of childrenOf(childOf(root, 'annots'))) {
      if (!ignored.includes(localName(el))) add(Number(el.getAttribute('page') || NaN), (shape) => dictFromXfdf(temp, el, 1 / shape.unit));
    }
    return slots;
  }
  const fdf = openFdf(data);
  const map = temp.newGraftMap();
  try {
    const list = solid(fdf.getTrailer().get('Root', 'FDF', 'Annots'));
    const items = [];
    for (let i = 0; list?.isArray() && i < list.length; i++) {
      const dict = dictOf(list.get(i));
      if (!dict || ignored.includes(nameOf(dict.get('Subtype')).toLowerCase())) continue;
      for (const key of ['P', 'Popup', 'Parent']) dict.delete(key);
      items.push({ ref: list.get(i), dict });
    }
    // Penyalinan dimulai setelah semua kamus dibersihkan, karena balasan menarik induknya ikut tersalin.
    for (const { ref, dict } of items) {
      add(numberOf(dict.get('Page'), -1), () => (XFDF_NAME[nameOf(dict.get('Subtype'))] ? map.graftObject(ref) : 'jenisnya tidak didukung'));
    }
    return slots;
  } finally {
    destroyQuietly(map, fdf);
  }
}

/**
 * Baca file XFDF/FDF menjadi spec untuk createAnnotation(), induk selalu sebelum balasannya.
 *
 * Komentar yang sudah ada di `pdfDoc` (id dan isi sama) tidak dibuat dua kali, sehingga hasil tinjauan beberapa orang
 * bisa diimpor bergantian ke dokumen yang sama; `keepAll` mematikan pemeriksaan itu.
 *
 * @returns {{ specs:object[], skipped:number, duplicates:number, warnings:string[] }}
 */
function parseCommentData(buffer, { mupdf = null, pdfDoc = null, pages = null, keepAll = false } = {}) {
  useLib(mupdf);
  const data = Buffer.from(buffer || []);
  const head = data.toString('latin1', 0, 1024);
  const isFdf = head.includes('%FDF-');
  if (!isFdf && head.includes('%PDF-')) throw new ReviewError('Ini file PDF, bukan data komentar. Pilih file .xfdf atau .fdf.', 'INVALID');
  const shapes = pageShapes(pdfDoc, pages);
  const reasons = new Map();
  const skip = (reason) => {
    reasons.set(reason, (reasons.get(reason) || 0) + 1);
    return null;
  };
  const notes = [];
  const specs = [];
  let duplicates = 0;
  const temp = new lib.PDFDocument();
  try {
    const slots = pourComments(temp, data, isFdf, shapes, skip);
    for (const [pageIndex, at] of [...slots].sort((x, y) => x[0] - y[0])) {
      const existing = existingComments(keepAll ? null : pdfDoc, pageIndex);
      /** Catat spec bila isinya baru; mengembalikan id yang berlaku di dokumen tujuan. */
      const emit = (spec, signature) => {
        const same = existing.get(spec.id);
        if (same === signature) {
          duplicates++;
          return spec.id;
        }
        let { id } = spec;
        for (let n = 2; id && existing.has(id); n++) id = `${spec.id}-${n}`;
        if (id) existing.set(id, signature);
        specs.push(id ? { ...spec, id } : spec);
        return id;
      };
      const raws = rawAnnots(temp, at);
      for (const a of model.listAnnotations(lib, temp, at)) {
        const raw = raws.find((r) => r.index === a.annotIndex);
        const states = statesOf(raws, raw);
        const spec = toSpec(temp, at, a, raw, { skip, notes });
        if (!spec) {
          for (let n = a.replies.length; n > 0; n--) skip('komentar yang dibalasnya dilewati');
          continue;
        }
        const replyTo = emit({ ...spec, pageIndex }, signatureOf(a));
        for (const { id, author, contents, createdAt } of a.replies) {
          emit({ type: 'note', pageIndex, replyTo, id, author, contents, ...(createdAt && { createdAt }) }, signatureOf({ type: 'reply', author, contents }));
        }
        for (const s of states) emit({ type: 'note', pageIndex, replyTo, ...s }, signatureOf({ type: 'state', contents: s.status, author: s.author }));
      }
    }
  } finally {
    destroyQuietly(temp);
  }
  if (!specs.length && duplicates) throw new ReviewError('Semua komentar di file ini sudah ada di dokumen.', 'NOTHING_NEW');
  const warnings = [...reasons].map(([reason, n]) => `${n} komentar dilewati karena ${reason}.`).concat(notes);
  return { specs, skipped: [...reasons.values()].reduce((sum, n) => sum + n, 0), duplicates, warnings };
}

const signatureOf = (a) => JSON.stringify([a.type, String(a.contents || '').replace(/\r\n?/g, '\n'), a.author || '']);

/** id → isi ringkas semua komentar, balasan, dan status yang sudah ada di halaman tujuan. */
function existingComments(pdfDoc, pageIndex) {
  const out = new Map();
  const raws = pdfDoc ? rawAnnots(pdfDoc, pageIndex).filter(isMarkup) : [];
  if (!raws.length) return out;
  for (const a of model.listAnnotations(lib, pdfDoc, pageIndex)) {
    out.set(a.id, signatureOf(a));
    for (const r of a.replies) out.set(r.id, signatureOf({ ...r, type: 'reply' }));
  }
  for (const raw of raws) {
    const id = textOf(raw.dict.get('NM'));
    if (id && stateOf(raw) && !out.has(id)) out.set(id, signatureOf({ type: 'state', contents: stateOf(raw), author: textOf(raw.dict.get('T')) }));
  }
  return out;
}

function stateOf(raw) {
  const state = textOf(raw.dict.get('State')).toLowerCase();
  return state in STATUS_LABEL && (textOf(raw.dict.get('StateModel')) || 'Review') === 'Review' ? state : '';
}

/** Riwayat status sebuah komentar, urut waktu. Status boleh membalas status sebelumnya (kebiasaan Acrobat). */
function statesOf(raws, raw) {
  const parentOf = (r) => {
    const irt = r.dict.get('IRT');
    if (!isSet(irt)) return null;
    if (irt.isString()) return raws.find((x) => textOf(x.dict.get('NM')) === irt.asString()) || null;
    return (irt.isIndirect() && raws.find((x) => x.number === irt.asIndirect())) || null;
  };
  const iso = (r, key) => core.parsePdfDate(textOf(r.dict.get(key)))?.toISOString();
  const out = [];
  for (const r of raws.filter(stateOf)) {
    let subject = parentOf(r);
    for (let depth = 0; subject && stateOf(subject) && depth < 100; depth++) subject = parentOf(subject);
    if (subject !== raw) continue;
    const modifiedAt = iso(r, 'M');
    const s = { status: stateOf(r), id: textOf(r.dict.get('NM')), author: textOf(r.dict.get('T')), contents: textOf(r.dict.get('Contents')), createdAt: iso(r, 'CreationDate') || modifiedAt, modifiedAt };
    out.push(Object.fromEntries(Object.entries(s).filter(([, v]) => v)));
  }
  return out.sort((x, y) => String(x.modifiedAt || '').localeCompare(String(y.modifiedAt || '')));
}

const SPEC_KEYS = [
  'type', 'id', 'author', 'subject', 'contents', 'color', 'interiorColor', 'opacity', 'borderWidth', 'borderStyle', 'quads', 'inkList', 'vertices', 'line',
  'calloutLine', 'lineEndings', 'fontSize', 'fontName', 'textColor', 'align', 'icon', 'locked', 'hidden', 'print',
];

/** Komentar yang terbaca → spec createAnnotation(); null bila dilewati (alasannya sudah dicatat). */
function toSpec(doc, pageIndex, a, raw, { skip, notes }) {
  const { dict } = raw;
  if (a.type === 'unknown') return skip('jenisnya tidak didukung');
  const points = a.quads || a.inkList || a.vertices || a.line;
  if (points && !points.length) return skip('posisinya tidak terbaca');
  const spec = {};
  for (const key of SPEC_KEYS) if (a[key] !== undefined && a[key] !== '') spec[key] = a[key];
  if (a.createdAt || a.modifiedAt) spec.createdAt = a.createdAt || a.modifiedAt;
  if (a.modifiedAt) spec.modifiedAt = a.modifiedAt;
  if (!points) {
    Object.assign(spec, { xNorm: a.xNorm, yNorm: a.yNorm, wNorm: a.wNorm, hNorm: a.hNorm });
    if (!(a.wNorm > 0 && a.hNorm > 0)) {
      if (!['note', 'attachment', 'caret'].includes(a.type)) return skip('ukurannya nol');
      const size = pageSize(doc, pageIndex);
      Object.assign(spec, { wNorm: NOTE_SIZE / size.width, hNorm: NOTE_SIZE / size.height });
    }
  }
  if (a.type === 'freetext' || a.type === 'callout') {
    const style = `${textOf(dict.get('DA'))} ${textOf(dict.get('DS'))}`;
    spec.bold = /HeBo|bold/i.test(style);
    spec.italic = /italic|oblique/i.test(style);
  } else if (a.type.startsWith('measure-')) {
    const m = a.measure;
    if (m?.ratio > 0 && MM_PER[m.unit]) spec.measure = { ratio: m.ratio, unit: m.unit, precision: Math.min(4, m.precision) };
    // Skala yang tidak dikenal tidak ditebak: bentuk dan tulisannya tetap dibawa sebagai garis biasa.
    else spec.type = { 'measure-distance': 'line', 'measure-perimeter': 'polyline', 'measure-area': 'polygon' }[a.type];
  } else if (a.type === 'cloud' && raw.subtype === 'Circle') {
    Object.assign(spec, { type: 'ellipse', borderStyle: 'cloudy' });
  } else if (a.type === 'attachment') {
    const bytes = readSpec(dict.get('FS')).read();
    if (!bytes) return skip('isi file lampirannya tidak disertakan');
    spec.fileName = core.safeFileName(a.fileName, 'lampiran');
    if (spec.fileName !== a.fileName) notes.push(`Nama lampiran "${a.fileName}" disesuaikan menjadi "${spec.fileName}".`);
    spec.fileData = bytes.toString('base64');
  } else if (a.type === 'stamp' || a.type === 'image') {
    const own = dictOf(dict.get('PSPStamp'));
    const color = a.color || '#dc2626';
    for (const key of ['icon', 'color', 'interiorColor']) delete spec[key];
    if (a.type === 'stamp' && own) spec.stamp = { label: textOf(own.get('Label')), sublabel: textOf(own.get('Sublabel')), color };
    else if (normalStream(dict)) Object.assign(spec, { type: 'image' }, renderStamp(doc, pageIndex, a, raw));
    else {
      const label = String(a.icon || '').replace(/^(SB|SH|PSP|#)/, '').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
      Object.assign(spec, { type: 'stamp', stamp: { label: label || a.subject || a.contents || 'Stempel', color } });
    }
  }
  return spec;
}
const NOTE_SIZE = 20;

/**
 * Satu komentar tanpa balasannya sebagai bahan salinan yang berdiri sendiri: { spec, box }. Gambar, stempel, dan isi
 * lampirannya ikut di dalam spec, jadi bisa dibuat lagi di dokumen lain walaupun aslinya sudah tidak ada.
 */
function copyComment(mupdf, pdfDoc, { pageIndex, id }) {
  useLib(mupdf);
  const entry = exportEntries(pdfDoc, pageIndex).find((e) => e.id === id);
  const a = entry && commentsOfPage(pdfDoc, pageIndex).find((c) => c.id === id);
  if (!a) throw new ReviewError('Komentar itu sudah tidak ada di halaman ini.', 'NOT_FOUND');
  const { specs, warnings } = parseCommentData(buildFdf([{ ...entry, parentId: '' }], 'salinan.pdf'), { mupdf, pdfDoc, keepAll: true });
  if (!specs.length) throw new ReviewError(`Komentar ini tidak bisa disalin. ${warnings.join(' ')}`.trim(), 'UNSUPPORTED');
  const { id: _, pageIndex: __, createdAt, modifiedAt, ...spec } = specs[0];
  return { spec, box: { xNorm: a.xNorm, yNorm: a.yNorm, wNorm: a.wNorm, hNorm: a.hNorm } };
}

function pageSize(doc, pageIndex) {
  const page = doc.loadPage(pageIndex);
  try {
    const { width, height, bounds } = core.getPageFrame(lib, page);
    return { width, height, bounds };
  } finally {
    destroyQuietly(page);
  }
}

/** Tampilan stempel atau gambar sebagai PNG transparan, tepat sebesar kotak komentarnya: { image, opacity }. */
function renderStamp(doc, pageIndex, a, raw) {
  raw.dict.put('F', 4); // yang disembunyikan pun harus tergambar; spec membawa tanda sembunyinya sendiri
  let native = 0;
  dictOf(normalStream(raw.dict).get('Resources', 'XObject'))?.forEach((x) => {
    if (nameOf(x.get('Subtype')) === 'Image') native = Math.max(native, numberOf(x.get('Width')));
  });
  const { width, height, bounds: b } = pageSize(doc, pageIndex);
  const [w, h] = [a.wNorm * width, a.hNorm * height];
  const scale = Math.min(Math.max(300 / 72, native / w), 4000 / Math.max(w, h));
  const [W, H] = [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
  const order = rawAnnots(doc, pageIndex).filter(isMarkup).findIndex((r) => r.index === raw.index);
  const page = doc.loadPage(pageIndex);
  let pixmap = null;
  let device = null;
  let png = null;
  try {
    pixmap = new lib.Pixmap(lib.ColorSpace.DeviceRGB, [0, 0, W, H], true);
    pixmap.clear();
    device = new lib.DrawDevice(lib.Matrix.identity, pixmap);
    const [sx, sy] = [W / w, H / h];
    page.getAnnotations()[order].run(device, [sx, 0, 0, sy, -(b[0] + a.xNorm * width) * sx, -(b[1] + a.yNorm * height) * sy]);
    device.close();
    // Transparansi komentar sudah ikut tergambar; dikeluarkan lagi supaya tetap bisa diatur sesudah impor.
    let opacity = 1;
    if (a.opacity > 0 && a.opacity < 1) {
      const pixels = pixmap.getPixels();
      let most = 0;
      for (let i = 3; i < pixels.length; i += 4) most = Math.max(most, pixels[i]);
      if (most <= a.opacity * 255 + 2) {
        for (let i = 0; i < pixels.length; i++) pixels[i] = Math.min(255, Math.round(pixels[i] / a.opacity));
        opacity = a.opacity;
      }
    }
    png = pixmap.asPNG();
    return { image: `data:image/png;base64,${Buffer.from(png.asUint8Array ? png.asUint8Array() : png).toString('base64')}`, opacity };
  } finally {
    destroyQuietly(png, device, pixmap, page);
  }
}

// ============================================================================
// 4. RINGKASAN KOMENTAR
// ============================================================================
const dateText = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(+d) ? `${d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })} ${d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}` : '';
};
const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

/** Teks dokumen yang ditandai stabilo, garis bawah, atau coretan; tanpa ini baris ringkasannya kosong. */
function markedText(layer, quads) {
  const boxes = quads.map((q) => [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])]);
  const inside = (x, y) => boxes.some((b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]);
  const words = [];
  for (const line of layer.lines) {
    for (const w of line.words) {
      const n = w.t.length;
      const flat = line.a === 0;
      const kept = [...Array(n).keys()].filter((i) => inside(flat ? w.x + (w.w * (w.c[i] + w.c[i + 1])) / 2 : w.x + w.w / 2, flat ? w.y + w.h / 2 : w.y + (w.h * (w.c[i] + w.c[i + 1])) / 2));
      if (kept.length) words.push(w.t.slice(kept[0], kept[kept.length - 1] + 1));
    }
  }
  return oneLine(words.join(' ')).slice(0, 600);
}

function summaryRows(doc) {
  const rows = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const list = commentsOfPage(doc, i);
    if (!list.length) continue;
    let layer = null;
    if (list.some((a) => a.quads?.length)) {
      const page = doc.loadPage(i);
      try {
        layer = buildTextLayer(page);
      } catch {
        layer = null; // isi halaman rusak: komentarnya tetap diringkas, tanpa kutipan
      } finally {
        destroyQuietly(page);
      }
    }
    const raws = rawAnnots(doc, i);
    const stampLabel = (a) => (a.type === 'stamp' ? textOf(raws.find((r) => r.index === a.annotIndex)?.dict.get('PSPStamp', 'Label')) : '');
    list.sort((a, b) => a.yNorm - b.yNorm || a.xNorm - b.xNorm);
    for (const a of list) {
      rows.push({
        no: rows.length + 1,
        page: i + 1,
        type: TYPE_LABEL[a.type] || TYPE_LABEL.unknown,
        author: a.author || 'Tanpa nama',
        date: dateText(a.modifiedAt || a.createdAt),
        status: STATUS_LABEL[a.status] || '',
        subject: a.subject && a.subject.toLowerCase() !== (TYPE_LABEL[a.type] || '').toLowerCase() ? a.subject : '',
        text: String(a.contents || stampLabel(a)).replace(/\r\n?/g, '\n').trim(),
        quote: layer && a.quads?.length ? markedText(layer, a.quads) : '',
        file: a.fileName || '',
        color: a.color || a.interiorColor || '#94a3b8',
        replies: a.replies.map((r) => ({ author: r.author || 'Tanpa nama', date: dateText(r.createdAt), text: String(r.contents || '').replace(/\r\n?/g, '\n').trim() })),
      });
    }
  }
  return rows;
}
function totalsText(rows) {
  if (!rows.length) return 'Tidak ada komentar.';
  const authors = new Set(rows.flatMap((r) => [r.author, ...r.replies.map((x) => x.author)]));
  const replies = rows.reduce((n, r) => n + r.replies.length, 0);
  return `${rows.length} komentar${replies ? ` dan ${replies} balasan` : ''} dari ${authors.size} orang di ${new Set(rows.map((r) => r.page)).size} halaman`;
}
const replyText = (r) => `${r.author}${r.date ? ` (${r.date})` : ''}: ${r.text}`;

function summaryTxt(rows, fileName) {
  const out = [`RINGKASAN KOMENTAR: ${fileName}`, totalsText(rows), '='.repeat(60)];
  const indent = (text, pad) => text.split('\n').map((l) => pad + l).join('\r\n');
  for (const r of rows) {
    out.push('', `[${r.no}] Halaman ${r.page} | ${[r.type, r.author, r.date, r.status].filter(Boolean).join(' | ')}`);
    if (r.subject) out.push(`    Subjek: ${oneLine(r.subject)}`);
    if (r.file) out.push(`    File: ${r.file}`);
    if (r.quote) out.push(`    Teks yang ditandai: "${r.quote}"`);
    if (r.text) out.push(indent(r.text, '    '));
    for (const x of r.replies) out.push(indent(`Balasan ${replyText(x)}`, '      '));
  }
  return Buffer.from(`﻿${out.join('\r\n')}\r\n`, 'utf8');
}

function summaryCsv(rows) {
  const cell = (value) => {
    let s = String(value ?? '');
    // Isi komentar ditulis orang lain; tanpa tanda kutip di depan, Excel menjalankannya sebagai rumus.
    if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?[\d.,]+%?$/.test(s)) s = `'${s}`;
    return `"${s.replace(/"/g, '""')}"`;
  };
  const lines = [['No', 'Halaman', 'Jenis', 'Penulis', 'Tanggal', 'Status', 'Subjek', 'Isi', 'Teks yang ditandai', 'File', 'Balasan']];
  for (const r of rows) lines.push([r.no, r.page, r.type, r.author, r.date, r.status, r.subject, r.text, r.quote, r.file, r.replies.map(replyText).join('\n')]);
  return Buffer.from(`﻿${lines.map((l) => l.map(cell).join(',')).join('\r\n')}\r\n`, 'utf8');
}

function summaryHtml(rows, fileName) {
  const esc = (s) => xmlText(s).replace(/"/g, '&quot;');
  const multi = (s) => esc(s).replace(/\n/g, '<br>');
  const body = rows
    .map((r) => {
      const parts = [];
      if (r.subject) parts.push(`<p class="subject">${esc(r.subject)}</p>`);
      if (r.file) parts.push(`<p class="subject">File: ${esc(r.file)}</p>`);
      if (r.quote) parts.push(`<blockquote>${esc(r.quote)}</blockquote>`);
      if (r.text) parts.push(`<p>${multi(r.text)}</p>`);
      for (const x of r.replies) parts.push(`<p class="reply"><b>${esc(x.author)}</b> <span class="date">${esc(x.date)}</span><br>${multi(x.text)}</p>`);
      return `<tr><td>${r.no}</td><td>${r.page}</td><td class="type"><i style="background:${esc(r.color)}"></i>${esc(r.type)}</td><td>${esc(r.author)}</td><td class="date">${esc(r.date)}</td><td>${esc(r.status)}</td><td class="text">${parts.join('')}</td></tr>`;
    })
    .join('\n');
  return Buffer.from(
    `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><title>Ringkasan komentar ${esc(fileName)}</title>
<style>
body{font:13px/1.5 "Segoe UI",Arial,sans-serif;color:#0f172a;margin:24px}
h1{font-size:20px;margin:0}
.total{color:#475569;margin:2px 0 16px}
table{width:100%;border-collapse:collapse}
th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f1f5f9}
.type,.date{white-space:nowrap}
.date{color:#475569}
.type i{display:inline-block;width:10px;height:10px;margin-right:6px;border:1px solid #94a3b8;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.text p,blockquote{margin:0 0 6px;overflow-wrap:anywhere}
.subject{color:#475569}
blockquote{padding-left:8px;border-left:3px solid #cbd5e1;color:#334155}
.reply{margin-left:16px!important}
@page{margin:15mm}
@media print{body{margin:0;font-size:11px}thead{display:table-header-group}tr{break-inside:avoid}}
</style></head>
<body><h1>Ringkasan komentar: ${esc(fileName)}</h1><p class="total">${esc(totalsText(rows))}</p>
${rows.length ? `<table><thead><tr><th>No</th><th>Halaman</th><th>Jenis</th><th>Penulis</th><th>Tanggal</th><th>Status</th><th>Isi</th></tr></thead><tbody>\n${body}\n</tbody></table>` : ''}
</body></html>\n`,
    'utf8'
  );
}

/** Laporan A4 siap cetak. */
function summaryPdf(rows, fileName) {
  const [W, H, M] = [595.28, 841.89, 48];
  const doc = new lib.PDFDocument();
  const painter = core.createTextPainter(lib, doc);
  const pages = [];
  let y = 0;
  try {
    const newPage = () => {
      doc.insertPage(-1, doc.addPage([0, 0, W, H], 0, doc.newDictionary(), ''));
      pages.push({ obj: doc.findPage(doc.countPages() - 1), ops: [] });
      y = H - M;
    };
    const room = (height) => {
      if (y - height < M + 16) newPage();
    };
    const draw = (text, x, style, color = '#0f172a', right = null) => {
      const line = painter.layout(text, { family: 'Segoe UI', ...style });
      const page = pages[pages.length - 1];
      page.ops.push(painter.ops(page.obj, line, { x: right === null ? x : right - line.width, y, color }));
      return line.width;
    };
    const paragraph = (text, x, style, color, bar = false) => {
      const step = style.size * 1.4;
      for (const line of painter.wrap(text, W - M - x, { family: 'Segoe UI', ...style })) {
        room(step);
        y -= step;
        draw(line, x, style, color);
        if (bar) pages[pages.length - 1].ops.push(`q 0.8 0.83 0.88 RG 2 w ${num(x - 7)} ${num(y - style.size * 0.3)} m ${num(x - 7)} ${num(y + style.size * 1.1)} l S Q`);
      }
    };
    newPage();
    paragraph('Ringkasan komentar', M, { size: 18, bold: true });
    paragraph(fileName, M, { size: 10 }, '#475569');
    paragraph(totalsText(rows), M, { size: 10 }, '#475569');
    let shown = 0;
    for (const r of rows) {
      if (r.page !== shown) {
        room(62);
        y -= 28;
        draw(`Halaman ${r.page}`, M, { size: 12, bold: true });
        y -= 6;
        pages[pages.length - 1].ops.push(`q 0.8 0.83 0.88 RG 0.75 w ${num(M)} ${num(y)} m ${num(W - M)} ${num(y)} l S Q`);
        shown = r.page;
      }
      room(40);
      y -= 20;
      pages[pages.length - 1].ops.push(`q ${core.hexToRgb01(r.color).map(num).join(' ')} rg 0.58 0.64 0.72 RG 0.5 w ${num(M)} ${num(y - 0.5)} 8 8 re B Q`);
      const meta = [r.date, r.status].filter(Boolean).join(' · ');
      const metaWidth = meta ? painter.measure(meta, { family: 'Segoe UI', size: 8.5 }) + 10 : 0;
      const [title] = painter.wrap(`${r.no}. ${r.type} · ${oneLine(r.author)}`, W - M * 2 - 14 - metaWidth, { family: 'Segoe UI', size: 10, bold: true });
      draw(title, M + 14, { size: 10, bold: true });
      if (meta) draw(meta, 0, { size: 8.5 }, '#475569', W - M);
      if (r.subject) paragraph(oneLine(r.subject), M + 14, { size: 9 }, '#475569');
      if (r.file) paragraph(`File: ${r.file}`, M + 14, { size: 9 }, '#475569');
      if (r.quote) paragraph(r.quote, M + 22, { size: 9 }, '#475569', true);
      if (r.text) paragraph(r.text, M + 14, { size: 10 });
      for (const x of r.replies) {
        y -= 3;
        paragraph([x.author, x.date].filter(Boolean).map(oneLine).join(' · '), M + 32, { size: 8.5, bold: true }, '#334155');
        paragraph(x.text, M + 32, { size: 9.5 });
      }
    }
    pages.forEach((page, i) => {
      const line = painter.layout(`Halaman ${i + 1} dari ${pages.length}`, { family: 'Segoe UI', size: 8 });
      page.ops.push(painter.ops(page.obj, line, { x: W - M - line.width, y: 28, color: '#64748b' }));
      core.appendOverlayStream(doc, page.obj, page.ops.filter(Boolean).join('\n'));
    });
    doc.setMetaData('info:Title', `Ringkasan komentar: ${fileName}`);
    return core.serializePdf(doc, { subsetFonts: true }).bytes;
  } finally {
    painter.destroy();
    destroyQuietly(doc);
  }
}

const SUMMARY = { txt: summaryTxt, csv: summaryCsv, html: summaryHtml, pdf: summaryPdf };
/** Ringkasan komentar untuk dibaca atau dicetak: txt, csv (dibuka di Excel), html, atau pdf. */
function buildCommentSummary(mupdf, pdfDoc, { format = 'txt', fileName = 'dokumen.pdf' } = {}) {
  useLib(mupdf);
  if (!SUMMARY[format]) throw new ReviewError('Format ringkasan harus TXT, CSV, HTML, atau PDF.');
  return SUMMARY[format](summaryRows(pdfDoc), fileName);
}

// ============================================================================
// 5. ALAMAT WEB & EMAIL DI DALAM TEKS
// ============================================================================
const ADDRESS = /(?:\b(?:https?|ftp):\/\/|\bwww\.(?=[a-z0-9]))[^\s<>"“”«»|]+|\b[a-z0-9][\w.+%'-]*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b/gi;
const OPEN_ADDRESS = /(?:(?:https?|ftp):\/\/|www\.)[^\s<>"“”]*$|[\w.+%'-]+@[\w.-]*$/i;

/** Buang tanda baca kalimat di ujung alamat; kurung tutup hanya dibuang bila pasangannya tidak ada di dalam alamat. */
function trimAddress(text) {
  let s = text;
  for (;;) {
    const last = s[s.length - 1];
    const opener = { ')': '(', ']': '[', '}': '{' }[last];
    if (/[.,;:!?'’”"…*_]/.test(last) || (opener && s.split(last).length > s.split(opener).length)) s = s.slice(0, -1);
    else return s;
  }
}

/** Apakah kata pertama baris berikut masih bagian dari alamat yang terpotong di ujung baris? */
function continuesAddress(open, next, alone) {
  if (!/^[\w%/?#&=~.+-]/.test(next)) return false;
  if (/@[\w.-]*$/.test(open) && !/\.[a-z]{2,}$/i.test(open)) return /^[a-z0-9-]*(\.[a-z0-9-]+)*\.?$/i.test(next) && (/@$/.test(open) || /[.]/.test(next) || /[.-]$/.test(open));
  if (open.includes('@')) return false;
  const addressLike = /[\d_=?%&#~]/.test(next) || /\.(html?|php|aspx?|jsp|pdf|docx?|xlsx?|com|net|org|id)\b/i.test(next) || next.split('/').length > 2;
  if (/[-_?&=#%+~]$/.test(open)) return true;
  if (/[./]$/.test(open)) return addressLike || (alone && /^[a-z0-9-]+\/?$/.test(next) && open.split('/').length > 4);
  return addressLike || (alone && /[/.-]/.test(next));
}

/** Teks halaman dengan alamat yang terpotong antarbaris disambung lagi. at[i] = posisi huruf ke-i di layer.text. */
function joinedText(layer) {
  const text = [];
  const at = [];
  let offset = 0;
  let open = '';
  layer.lines.forEach((line, li) => {
    const size = line.words.reduce((n, w) => n + w.t.length + 1, 0);
    const own = layer.text.slice(offset, offset + size - 1);
    const next = layer.lines[li + 1];
    for (let i = 0; i < own.length; i++) {
      text.push(own[i]);
      at.push(offset + i);
    }
    const tail = OPEN_ADDRESS.exec(open && !/\s/.test(own) ? open + own : own)?.[0] || '';
    let glue = false;
    if (tail && next && next.a === line.a) {
      const first = next.words[0];
      const last = line.words[line.words.length - 1];
      const below = line.a !== 0 || (first.y > last.y && first.y - last.y < last.h * 2.5);
      const overlap = line.a !== 0 || (first.x < last.x + last.w && next.words.some((w) => w.x + w.w > line.words[0].x));
      // Kata itu memang tidak muat lagi di baris sebelumnya; kalau muat, penulisnya sengaja pindah baris.
      const right = Math.max(...layer.lines.filter((l) => l.a === 0 && l.words[0].x < last.x + last.w && l.words[0].x > line.words[0].x - 0.25).map((l) => l.words[l.words.length - 1].x + l.words[l.words.length - 1].w));
      const full = line.a !== 0 || last.x + last.w + first.w > right - 0.01;
      glue = below && overlap && full && continuesAddress(tail, first.t, next.words.length === 1);
    }
    open = glue ? tail : '';
    if (!glue) {
      text.push('\n');
      at.push(offset + size - 1);
    }
    offset += size;
  });
  return { text: text.join(''), at };
}

function addressUri(text) {
  if (/^[^/:]+@/.test(text)) return `mailto:${text}`;
  const uri = /^www\./i.test(text) ? `https://${text}` : text;
  try {
    const { hostname } = new URL(uri);
    if (!/[^.]\.[^.]|^localhost$|^\[/.test(hostname)) return '';
    return asciiUri(uri);
  } catch {
    return '';
  }
}
/** URI di PDF harus ASCII; huruf lain ditulis dalam bentuk persen. */
const asciiUri = (uri) => (/^[\x21-\x7e]+$/.test(uri) ? uri : new URL(uri).href);

/** Alamat web dan email di teks yang belum menjadi tautan. Alamat yang terpotong dua baris menghasilkan dua kotak. */
function findTextLinks(mupdf, pdfDoc, { pageIndexes = null } = {}) {
  useLib(mupdf);
  const total = pdfDoc.countPages();
  const out = [];
  for (const pageIndex of pageIndexes || Array.from({ length: total }, (_, i) => i)) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= total) continue;
    let page = null;
    try {
      page = pdfDoc.loadPage(pageIndex);
      const layer = buildTextLayer(page);
      if (!/@|www\.|:\/\//i.test(layer.text)) continue;
      const frame = core.getPageFrame(lib, page);
      const linked = page.getLinks().map((link) => {
        const box = frame.normFromFitzRect(link.getBounds());
        destroyQuietly(link);
        return box;
      });
      const covered = (r) =>
        linked.some((l) => {
          const w = Math.min(r.xNorm + r.wNorm, l.xNorm + l.wNorm) - Math.max(r.xNorm, l.xNorm);
          const h = Math.min(r.yNorm + r.hNorm, l.yNorm + l.hNorm) - Math.max(r.yNorm, l.yNorm);
          return w > 0 && h > 0 && w * h > r.wNorm * r.hNorm * 0.3;
        });
      const { text, at } = joinedText(layer);
      for (const m of text.matchAll(ADDRESS)) {
        const address = trimAddress(m[0]);
        const uri = addressUri(address);
        if (!uri) continue;
        const boxes = rectsForRange(layer, at[m.index], at[m.index + address.length - 1] + 1);
        for (const r of boxes) if (r.wNorm > 0 && r.hNorm > 0 && !covered(r)) out.push({ pageIndex, ...r, uri });
      }
    } catch {
      // halaman rusak: halaman lain tetap diperiksa
    } finally {
      destroyQuietly(page);
    }
  }
  return out;
}

// ============================================================================
// 6. DAFTAR ISI DARI JUDUL BAB
// ============================================================================
const ROMAN = '[IVXLC]{1,6}';
const CHAPTER = new RegExp(`^(BAB|BAGIAN|LAMPIRAN|CHAPTER|PART|APPENDIX)\\s+(${ROMAN}|\\d{1,3}|[A-Z])\\b`, 'i');
const ARTICLE = /^(Pasal|Article)\s+\d{1,3}[A-Z]?$/i;

/** Kedalaman menurut penomoran judul; null bila tidak bernomor. */
function numberingOf(text) {
  if (CHAPTER.test(text)) return 0;
  if (/^(Pasal|Article)\s+\d{1,3}[A-Z]?(\s*[:.–-]?\s+\S.*)?$/i.test(text)) return 2;
  const decimal_ = /^(\d{1,2}(?:\.\d{1,2}){0,5})[.)]?\s+(?=\p{L})/u.exec(text);
  if (decimal_) return 2 + decimal_[1].split('.').length - 1;
  if (new RegExp(`^(?:${ROMAN}|[A-Z])\\.\\s+(?=\\p{L})`, 'u').test(text)) return 1;
  return null;
}

/** Baris teks halaman: { text, size, bold, x0, x1, y0, y1 } dalam 0..1, potongan di garis yang sama digabung. */
function readLines(page) {
  const b = page.getBounds();
  const [W, H] = [Math.max(1, b[2] - b[0]), Math.max(1, b[3] - b[1])];
  const lines = [];
  let line = null;
  const st = page.toStructuredText('preserve-whitespace');
  try {
    st.walk({
      beginLine(bbox, _mode, dir) {
        line = dir[0] > 0.99 ? { chars: [], sizes: new Map(), bold: 0, count: 0, box: [Infinity, Infinity, -Infinity, -Infinity] } : null;
      },
      onChar(c, _origin, font, size, q) {
        if (line) {
          line.chars.push(c);
          if (/\S/.test(c)) {
            const s = Math.round(size * 2) / 2;
            line.sizes.set(s, (line.sizes.get(s) || 0) + 1);
            line.count++;
            if (font.isBold() || /bold|black|heavy/i.test(font.getName())) line.bold++;
            line.box = [Math.min(line.box[0], q[0], q[4]), Math.min(line.box[1], q[1], q[3]), Math.max(line.box[2], q[2], q[6]), Math.max(line.box[3], q[5], q[7])];
          }
        }
        destroyQuietly(font);
      },
      endLine() {
        if (line?.count) {
          const [size] = [...line.sizes].sort((p, q) => q[1] - p[1])[0];
          const [x0, y0, x1, y1] = line.box;
          lines.push({ text: oneLine(line.chars.join('').replace(/­/g, '')), count: line.count, size, bold: line.bold >= line.count * 0.8, x0: (x0 - b[0]) / W, x1: (x1 - b[0]) / W, y0: (y0 - b[1]) / H, y1: (y1 - b[1]) / H, W, H });
        }
        line = null;
      },
    });
  } finally {
    destroyQuietly(st);
  }
  const out = [];
  for (const l of lines) {
    const last = out[out.length - 1];
    const sameRow = last && Math.abs(last.y1 - l.y1) * H < Math.min(last.size, l.size) * 0.35 && l.x0 >= last.x1 - 0.005;
    const gap = sameRow ? (l.x0 - last.x1) * W : 0;
    // Nomor dan judulnya sering terpisah tab.
    if (sameRow && (gap < l.size * 1.2 || (gap < l.size * 5 && new RegExp(`^((BAB|Pasal)\\s+)?([\\d.]+|${ROMAN}|[A-Z])[.)]?$`, 'i').test(last.text)))) {
      last.text = `${last.text} ${l.text}`;
      last.x1 = Math.max(last.x1, l.x1);
      last.y0 = Math.min(last.y0, l.y0);
      last.bold = last.bold && l.bold;
      last.count += l.count;
    } else out.push({ ...l });
  }
  for (const l of out) l.alone = !out.some((o) => o !== l && Math.abs((o.y0 + o.y1) / 2 - (l.y0 + l.y1) / 2) * H < l.size * 0.5);
  return out;
}

const repeatKey = (text) => text.toLowerCase().replace(/\d+/g, '#').replace(/\b[ivxlc]+\b/g, '#');

/** Judul yang dikenali dari bentuk hurufnya: [{ title, pageIndex, y, size, bold, number }]. */
function visualHeadings(doc) {
  const pages = [];
  for (let i = 0; i < doc.countPages(); i++) {
    let page = null;
    try {
      page = doc.loadPage(i);
      pages.push(readLines(page));
    } catch {
      pages.push([]);
    } finally {
      destroyQuietly(page);
    }
  }
  // Ukuran huruf isi = yang paling banyak hurufnya.
  const histogram = new Map();
  for (const l of pages.flat()) histogram.set(l.size, (histogram.get(l.size) || 0) + l.count);
  if (!histogram.size) return [];
  const body = [...histogram].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0];
  // Kepala dan kaki halaman: tulisan sama (selain angka) di tempat yang sama pada beberapa halaman.
  const seen = new Map();
  pages.forEach((lines) => {
    const keys = new Set(lines.filter((l) => l.y1 < 0.14 || l.y0 > 0.86).map((l) => `${repeatKey(l.text)}|${Math.round(l.y0 * 50)}`));
    keys.forEach((k) => seen.set(k, (seen.get(k) || 0) + 1));
  });
  const limit = pages.length < 3 ? 2 : 3;
  const isRepeated = (l) => (l.y1 < 0.14 || l.y0 > 0.86) && [-1, 0, 1].reduce((n, d) => n + (seen.get(`${repeatKey(l.text)}|${Math.round(l.y0 * 50) + d}`) || 0), 0) >= limit;

  const out = [];
  pages.forEach((lines, pageIndex) => {
    const leader = (t) => /(\.\s?){4,}|…\s?…|_{4,}/.test(t);
    const contents = lines.filter((l) => leader(l.text)).length >= 3 || lines.some((l) => /^(daftar isi|table of contents)$/i.test(l.text));
    const usable = lines.filter((l) => !isRepeated(l));
    usable.forEach((l, i) => {
      const { text } = l;
      const letters = (text.match(/\p{L}/gu) || []).length;
      if (letters < 2 || letters < text.replace(/\s/g, '').length * 0.4 || text.length > 160 || leader(text)) return;
      if (contents && /\s[\divxlc]+$/i.test(text)) return;
      const number = numberingOf(text);
      const sentence = /[.;,:]$/.test(text) && !CHAPTER.test(text);
      const big = l.size >= body * 1.15 && l.size - body >= 1;
      const next = usable[i + 1];
      const leads = next && !next.bold && next.y0 > l.y0 && next.text.length > 40;
      const short = text.length <= 90;
      const last = out[out.length - 1];
      const follows = last && last.pageIndex === pageIndex && last.index === i - 1 && l.y0 > last.y && (l.y0 - last.y1) * l.H < l.size * 1.6;
      let ok = false;
      if (big) ok = !sentence || number !== null;
      else if (sentence || !l.alone || l.size < body * 0.95) ok = false;
      else if (l.bold) ok = short && (number !== null || (follows && last.bare) || (leads && text.split(' ').length <= 12));
      else ok = (CHAPTER.test(text) && text === text.toUpperCase() && text.length <= 60) || ARTICLE.test(text) || (number > 2 && short && /^[\d.]+\s+\p{Lu}/u.test(text) && next && next.y0 > l.y0);
      if (!ok) return;
      // Judul dua baris, dan nama bab di bawah "BAB I" atau "Pasal 3".
      const named = last?.bare && number === null;
      if (follows && number === null && ((last.size === l.size && last.bold === l.bold) || named)) {
        last.title = `${last.title} ${text}`;
        Object.assign(last, { index: i, y1: l.y1, bare: false });
        return;
      }
      out.push({ title: text, pageIndex, y: l.y0, y1: l.y1, index: i, size: big ? l.size : body, bold: l.bold, number, bare: new RegExp(`^(BAB|BAGIAN|LAMPIRAN|CHAPTER|PART|Pasal|Article)\\s+(${ROMAN}|\\d+|[A-Z])$`, 'i').test(text) });
    });
  });
  // Bila terlalu banyak baris "berjudul", hurufnya memang dipakai untuk isi: hanya yang bernomor atau jelas lebih besar yang dipercaya.
  const lineCount = pages.reduce((n, l) => n + l.length, 0);
  return out.length > 6 && out.length > lineCount * 0.4 ? out.filter((h) => h.number !== null || h.size >= body * 1.3) : out;
}

/** Judul dari tag H1–H6: [{ title, pageIndex, y, level }]. */
function taggedHeadings(doc) {
  const root = core.getCatalog(doc);
  const tree = dictOf(root.get('StructTreeRoot'));
  if (!tree) return [];
  const roles = dictOf(tree.get('RoleMap'));
  const levelOf = (name) => {
    for (let n = name, i = 0; n && i < 10; n = nameOf(roles?.get(n)), i++) {
      const m = /^H([1-6])?$/.exec(n);
      if (m) return Number(m[1] || 1);
    }
    return 0;
  };
  const pageOf = new Map();
  core.forEachPageObject(doc, (_page, i) => {
    const ref = doc.findPage(i);
    if (ref.isIndirect()) pageOf.set(ref.asIndirect(), i);
  });
  const found = [];
  const seen = new Set();
  const marks = (node, pg, into, depth) => {
    if (!isSet(node) || depth > 40) return;
    if (node.isNumber()) {
      if (pg !== undefined) into.push([pg, node.asNumber()]);
      return;
    }
    const o = node.resolve();
    if (o.isArray()) {
      for (let i = 0; i < o.length; i++) marks(o.get(i), pg, into, depth + 1);
    } else if (o.isDictionary()) {
      const own = o.get('Pg');
      const at = own.isIndirect() ? pageOf.get(own.asIndirect()) : pg;
      if (nameOf(o.get('Type')) === 'MCR') marks(o.get('MCID'), at, into, depth + 1);
      else marks(o.get('K'), at, into, depth + 1);
    }
  };
  const walk = (node, pg, depth) => {
    if (!isSet(node) || depth > 200 || node.isNumber()) return;
    if (node.isIndirect()) {
      if (seen.has(node.asIndirect())) return;
      seen.add(node.asIndirect());
    }
    const o = node.resolve();
    if (o.isArray()) {
      for (let i = 0; i < o.length; i++) walk(o.get(i), pg, depth + 1);
      return;
    }
    if (!o.isDictionary()) return;
    const own = o.get('Pg');
    const at = own.isIndirect() ? pageOf.get(own.asIndirect()) : pg;
    const level = levelOf(nameOf(o.get('S')));
    if (!level) return walk(o.get('K'), at, depth + 1);
    const item = { level, marks: [], title: oneLine(textOf(o.get('ActualText'))) };
    marks(o.get('K'), at, item.marks, 0);
    if (item.marks.length) found.push(item);
  };
  walk(tree.get('K'), undefined, 0);
  if (!found.length) return [];

  // MuPDF tidak memberi tahu nomor tag saat menggambar. Di salinan halaman, setiap penanda /MCID diganti menjadi
  // layer bernama sama, yang dilaporkan lewat beginLayer().
  const wanted = new Map();
  for (const f of found) for (const [pg, id] of f.marks) wanted.set(pg, (wanted.get(pg) || new Set()).add(id));
  const texts = new Map();
  const temp = new lib.PDFDocument();
  try {
    for (const [pg, ids] of wanted) {
      temp.graftPage(-1, doc, pg);
      const index = temp.countPages() - 1;
      const contents = solid(temp.findPage(index).get('Contents'));
      const parts = contents?.isArray() ? Array.from({ length: contents.length }, (_, i) => contents.get(i)) : contents ? [contents] : [];
      let source = Buffer.concat(parts.flatMap((p) => [streamBytes(p, false), Buffer.from('\n')])).toString('latin1');
      const property = dictOf(temp.findPage(index).get('Resources', 'Properties'));
      source = source.replace(/\/[^\s/<>[\]()]+\s*(?:<<((?:[^<>]|<(?!<)|>(?!>)|<<[^<>]*>>)*)>>|\/([^\s/<>[\]()]+))\s*BDC\b/g, (all, inline, name) => {
        const id = inline !== undefined ? /\/MCID\s+(\d+)/.exec(inline)?.[1] : numberOf(dictOf(property?.get(name))?.get('MCID'), -1);
        return ids.has(Number(id)) && id !== undefined ? `/Layer <</Title(M${Number(id)})>> BDC` : all;
      });
      const stream = temp.addStream(Buffer.from(source, 'latin1'), {});
      temp.findPage(index).put('Contents', stream);
      readMarked(temp, index, (id, entry) => texts.set(`${pg}:${id}`, entry));
    }
  } catch {
    return [];
  } finally {
    destroyQuietly(temp);
  }
  const out = [];
  for (const f of found) {
    const parts = f.marks.map(([pg, id]) => ({ pg, ...texts.get(`${pg}:${id}`) })).filter((p) => p.text?.trim());
    const title = f.title || oneLine(parts.map((p) => p.text).join(''));
    if (title && parts.length) out.push({ title: title.slice(0, 250), pageIndex: parts[0].pg, y: parts[0].y, level: f.level - 1 });
  }
  return out;
}

/** Kumpulkan teks dan posisi atas setiap layer "M<nomor>" di satu halaman. */
function readMarked(doc, index, report) {
  const open = [];
  const found = new Map();
  const add = (text, ctm) => {
    const layer = [...open].reverse().find((n) => /^M\d+$/.test(n));
    if (!layer) return;
    const entry = found.get(layer) || { text: '', top: Infinity, end: null };
    text.walk({
      showGlyph(font, trm, _glyph, unicode) {
        const m = lib.Matrix.concat(trm, ctm);
        const size = Math.hypot(m[2], m[3]) || 1;
        const ch = unicode > 0 ? String.fromCodePoint(unicode) : '';
        if (entry.end && /\S/.test(ch) && !/\s$/.test(entry.text) && (Math.abs(m[5] - entry.end[1]) > size * 0.5 || m[4] - entry.end[0] > size * 0.9)) entry.text += ' ';
        entry.text += ch;
        let advance = 0.5;
        try {
          advance = font.advanceGlyph(_glyph, 0);
        } catch {
          advance = 0.5;
        }
        entry.end = [m[4] + m[0] * advance, m[5]];
        if (/\S/.test(ch)) entry.top = Math.min(entry.top, m[5] - size);
      },
    });
    found.set(layer, entry);
  };
  const page = doc.loadPage(index);
  const device = new lib.Device({
    beginLayer: (name) => open.push(name),
    endLayer: () => open.pop(),
    fillText: (text, ctm) => add(text, ctm),
    strokeText: (text, _stroke, ctm) => add(text, ctm),
    ignoreText: (text, ctm) => add(text, ctm),
  });
  try {
    page.runPageContents(device, lib.Matrix.identity);
    device.close();
    const b = page.getBounds();
    for (const [name, e] of found) report(Number(name.slice(1)), { text: e.text, y: Number.isFinite(e.top) ? clamp((e.top - b[1]) / (b[3] - b[1]), 0, 1) : 0 });
  } finally {
    destroyQuietly(device, page);
  }
}

/** Peringkat judul dari ukuran huruf, lalu tebal, lalu penomoran. */
function rankHeadings(items) {
  const sizes = [];
  for (const s of [...new Set(items.map((h) => h.size))].sort((a, b) => b - a)) {
    if (!sizes.length || sizes[sizes.length - 1] - s >= 0.75) sizes.push(s);
  }
  return items.map((h) => {
    const size = sizes.findIndex((s) => Math.abs(s - h.size) < 0.75);
    // Judul bernomor di ukuran yang sama dengan judul biasa berada di bawahnya, kecuali BAB.
    return { ...h, level: size * 100 + (h.bold ? 0 : 20) + (h.number === null ? 1 : h.number) };
  });
}

function nest(items, maxDepth, { tagged = false } = {}) {
  const root = [];
  const stack = [];
  // Judul dokumen yang hanya satu di awal berdiri sendiri, bukan induk semua bab.
  const lone = !tagged && items.length > 2 && items.filter((h) => h.level <= items[0].level).length === 1;
  items.forEach((h, i) => {
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
    const node = { title: h.title, pageIndex: h.pageIndex, y: Math.round(clamp(h.y - 0.008, 0, 1) * 1e4) / 1e4, open: items.length <= 40, children: [] };
    if (stack.length < maxDepth) (stack.length ? stack[stack.length - 1].node.children : root).push(node);
    if (!(lone && i === 0)) stack.push({ level: h.level, node });
  });
  return root;
}

/**
 * Usulan daftar isi dari judul di dokumen: [{ title, pageIndex, y, open, children }]; [] bila tidak ada yang meyakinkan.
 * Tag H1–H6 dipakai bila dokumennya bertag judul, karena itu kata penulisnya sendiri; selain itu bentuk huruf dan penomoran.
 */
function suggestOutline(mupdf, pdfDoc, { maxDepth = 3 } = {}) {
  useLib(mupdf);
  const depth = clamp(Math.trunc(finiteOr(maxDepth, 3)), 1, 6);
  const tagged = taggedHeadings(pdfDoc);
  if (tagged.length > 1) return nest(tagged, depth, { tagged: true });
  const visual = visualHeadings(pdfDoc);
  return nest(visual.length ? rankHeadings(visual) : tagged, depth);
}

// ============================================================================
// 7. KOMENTAR DI FILE
// ============================================================================
/** Buka, kerjakan, tutup. Kegagalan apa pun menjadi { ok:false, error }. */
async function withPdf({ filePath, password = '' }, message, fn) {
  let doc = null;
  try {
    const mupdf = await getMuPDF();
    doc = core.openAuthenticatedPdf(mupdf, filePath, password);
    return await fn(doc, mupdf);
  } catch (err) {
    return fail(err, message);
  } finally {
    destroyQuietly(doc);
  }
}

function save(doc, { filePath, outputPath }, suffix, notes = [], options = {}) {
  const saved = core.savePdfDocument(doc, { outputPath, fallbackPath: core.siblingPath(filePath, suffix, '.pdf'), ...options });
  const warnings = [...notes, ...(saved.warnings || [])];
  delete saved.warnings;
  return warnings.length ? { ...saved, warnings } : saved;
}

const breathe = () => new Promise(setImmediate);

/** Semua komentar di dokumen. Balasan ada di `replies`, status di `status`. */
async function listComments(payload, onProgress) {
  return withPdf(payload || {}, 'Komentar di PDF ini gagal dibaca.', async (doc) => {
    const pageCount = doc.countPages();
    const comments = [];
    for (let i = 0; i < pageCount; i++) {
      for (const a of commentsOfPage(doc, i)) {
        comments.push({ ...a, uid: `p${i}-a${a.annotIndex}`, author: a.author || 'Tanpa nama', subject: a.subject || TYPE_LABEL[a.type] || TYPE_LABEL.unknown, color: a.color || a.interiorColor || '#f59e0b', modifiedAt: a.modifiedAt || a.createdAt || '' });
      }
      if (i % 25 === 24) {
        onProgress?.({ current: i + 1, total: pageCount, stage: 'read', message: `Membaca halaman ${i + 1} dari ${pageCount}` });
        await breathe();
      }
    }
    return { ok: true, pageCount, comments };
  });
}

const PATCH_KEYS = [
  'author', 'subject', 'contents', 'color', 'interiorColor', 'opacity', 'borderWidth', 'borderStyle', 'xNorm', 'yNorm', 'wNorm', 'hNorm', 'line', 'vertices', 'inkList',
  'quads', 'calloutLine', 'lineEndings', 'fontSize', 'fontName', 'textColor', 'align', 'icon', 'locked', 'hidden', 'print', 'bold', 'italic',
];

/**
 * Tambah, ubah, dan hapus komentar.
 *   additions: [{ pageIndex, xNorm, yNorm, contents, author, subject, color }] menjadi catatan tempel; `type` dan kunci
 *              createAnnotation() lainnya juga diterima (termasuk replyTo)
 *   updates:   [{ pageIndex, id | annotIndex, …kunci yang diubah }]
 *   deletions: [{ pageIndex, id | annotIndex }]
 * Semua atau tidak sama sekali: satu permintaan yang tidak bisa dijalankan membatalkan penyimpanan.
 */
async function saveComments(payload) {
  const { additions, updates, deletions } = payload || {};
  return withPdf(payload || {}, 'Komentar gagal disimpan ke PDF.', async (doc, mupdf) => {
    const [add, change, remove] = [additions, updates, deletions].map((x) => (Array.isArray(x) ? x : []));
    if (!add.length && !change.length && !remove.length) throw new ReviewError('Belum ada perubahan komentar untuk disimpan.', 'NOTHING_TO_SAVE');
    // annotIndex menunjuk urutan di file asal, jadi semuanya diterjemahkan ke id sebelum ada yang berubah.
    const lists = new Map();
    const idOf = (item) => {
      const pageIndex = Number(item.pageIndex);
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.countPages()) throw new ReviewError(`Halaman ${pageIndex + 1 || '?'} tidak ada di dokumen ini.`);
      if (!lists.has(pageIndex)) lists.set(pageIndex, commentsOfPage(doc, pageIndex));
      const list = lists.get(pageIndex);
      const found = item.id ? list.some((a) => a.id === item.id || a.replies.some((r) => r.id === item.id)) && item.id : list.find((a) => a.annotIndex === Number(item.annotIndex ?? NaN))?.id;
      if (!found) throw new ReviewError(`Komentar yang dipilih di halaman ${pageIndex + 1} sudah tidak ada di file ini. Muat ulang daftar komentarnya.`, 'NOT_FOUND');
      return { pageIndex, id: found };
    };
    const edits = change.map((u) => ({ ...idOf(u), patch: { ...Object.fromEntries(PATCH_KEYS.filter((k) => u[k] !== undefined).map((k) => [k, u[k]])), modifiedAt: u.modifiedAt || new Date().toISOString() } }));
    const removals = [...new Map(remove.map(idOf).map((r) => [`${r.pageIndex}:${r.id}`, r])).values()];

    for (const e of edits) model.updateAnnotation(mupdf, doc, e);
    for (const r of removals) {
      // Menghapus komentar ikut menghapus balasannya, yang mungkin juga ada di daftar hapus.
      if (commentsOfPage(doc, r.pageIndex).some((a) => a.id === r.id || a.replies.some((x) => x.id === r.id))) model.deleteAnnotation(mupdf, doc, r);
    }
    for (const item of add) {
      const spec = { author: 'Pengguna', createdAt: new Date().toISOString(), id: crypto.randomUUID(), ...item, type: item.type || 'note', pageIndex: Number(item.pageIndex) };
      if (spec.type === 'note' && !spec.replyTo) {
        if (!Number.isInteger(spec.pageIndex) || spec.pageIndex < 0 || spec.pageIndex >= doc.countPages()) throw new ReviewError(`Halaman ${spec.pageIndex + 1 || '?'} tidak ada di dokumen ini.`);
        const size = pageSize(doc, spec.pageIndex);
        spec.subject = spec.subject ?? 'Catatan Tempel';
        spec.color = spec.color || '#f59e0b';
        spec.wNorm = finiteOr(spec.wNorm, NOTE_SIZE / size.width);
        spec.hNorm = finiteOr(spec.hNorm, NOTE_SIZE / size.height);
        // Ikon di tepi kanan atau bawah digeser masuk supaya tidak terpotong.
        for (const [pos, len] of [['xNorm', 'wNorm'], ['yNorm', 'hNorm']]) spec[pos] = clamp(finiteOr(spec[pos], NaN), 0, Math.max(0, 1 - spec[len]));
        if (Number.isNaN(spec.xNorm) || Number.isNaN(spec.yNorm)) throw new ReviewError('Posisi catatan tempel belum ditentukan.');
      }
      model.createAnnotation(mupdf, doc, spec);
    }
    return { ok: true, ...save(doc, payload, '_commented', [], { subsetFonts: hasTextBox(add) }), addedCount: add.length, updatedCount: edits.length, deletedCount: removals.length };
  });
}
const hasTextBox = (specs) => specs.some((s) => ['freetext', 'callout', 'stamp'].includes(s.type) || String(s.type).startsWith('measure-'));

/** Ringkasan dan data komentar tidak boleh menimpa dokumen sumbernya. */
function sidePath({ filePath, outputPath = null }, suffix, ext) {
  if (outputPath && path.resolve(outputPath).toLowerCase() === path.resolve(filePath).toLowerCase()) throw new ReviewError('Pilih nama lain: file ini akan menimpa dokumen PDF aslinya.', 'SAME_FILE');
  return core.resolveSavePath(outputPath, core.siblingPath(filePath, suffix, ext));
}

const extensionOf = (p) => path.extname(String(p || '')).slice(1).toLowerCase();
async function exportCommentsSummary(payload) {
  const { filePath, outputPath = null } = payload || {};
  return withPdf(payload || {}, 'Ringkasan komentar gagal dibuat.', async (doc, mupdf) => {
    const wanted = String(payload.format || extensionOf(outputPath) || 'txt').toLowerCase();
    const format = { htm: 'html' }[wanted] || (SUMMARY[wanted] ? wanted : payload.format ? wanted : 'txt');
    const finalPath = sidePath(payload, '_komentar', `.${format}`);
    const bytes = buildCommentSummary(mupdf, doc, { format, fileName: path.basename(filePath) });
    core.writeFileAtomically(finalPath, bytes);
    let count = 0;
    for (let i = 0; i < doc.countPages(); i++) count += commentsOfPage(doc, i).length;
    return { ok: true, outputPath: finalPath, outputFileName: path.basename(finalPath), outputSize: bytes.length, count };
  });
}

/** Data komentar untuk aplikasi lain. `format` 'xfdf' (bawaan) atau 'fdf'; tanpa itu mengikuti akhiran `outputPath`. */
async function exportComments(payload) {
  const { filePath, outputPath = null } = payload || {};
  return withPdf(payload || {}, 'Komentar gagal diekspor.', async (doc) => {
    const format = String(payload.format || (extensionOf(outputPath) === 'fdf' ? 'fdf' : 'xfdf')).toLowerCase();
    let count = 0;
    for (let i = 0; i < doc.countPages(); i++) count += commentsOfPage(doc, i).length;
    if (!count) throw new ReviewError('Dokumen ini tidak punya komentar untuk diekspor.', 'EMPTY');
    const { bytes, omitted } = commentData(doc, { format, fileName: path.basename(filePath) });
    const finalPath = sidePath(payload, '_komentar', `.${format}`);
    core.writeFileAtomically(finalPath, bytes);
    const result = { ok: true, outputPath: finalPath, outputFileName: path.basename(finalPath), outputSize: bytes.length, format, count: count - omitted };
    if (omitted) result.warnings = [`${omitted} komentar tidak ikut karena jenisnya tidak ada di format XFDF. Pakai FDF untuk menyertakannya.`];
    return result;
  });
}

async function importComments(payload) {
  const { inputPath } = payload || {};
  return withPdf(payload || {}, 'Komentar gagal diimpor.', async (doc, mupdf) => {
    if (!inputPath || !fs.existsSync(inputPath)) throw new ReviewError('File komentar tidak ditemukan.', 'NOT_FOUND');
    const { specs, skipped, duplicates, warnings } = parseCommentData(fs.readFileSync(inputPath), { mupdf, pdfDoc: doc });
    if (!specs.length) throw new ReviewError(skipped ? `Tidak ada komentar yang bisa diimpor. ${warnings.join(' ')}` : 'File ini tidak berisi komentar.', 'EMPTY');
    for (const spec of specs) model.createAnnotation(mupdf, doc, { ...spec, id: spec.id || crypto.randomUUID() });
    return { ok: true, ...save(doc, payload, '_komentar', warnings, { subsetFonts: hasTextBox(specs) }), imported: specs.length, skipped, duplicates };
  });
}

// ============================================================================
// 8. DAFTAR ISI & TAUTAN DI FILE
// ============================================================================
/**
 * Tautan di satu halaman, beserta kamusnya: { index, kind, uri?, targetIndex?, targetY?, xNorm…, dict }.
 * MuPDF menerjemahkan tujuannya; kamusnya dicocokkan lewat kotak yang sama supaya bisa diubah di tempat.
 */
function readLinks(doc, pageIndex) {
  const raws = rawAnnots(doc, pageIndex).filter((r) => r.subtype === 'Link');
  if (!raws.length) return [];
  const page = doc.loadPage(pageIndex);
  try {
    const frame = core.getPageFrame(lib, page);
    const links = page.getLinks();
    const out = [];
    const near = (a, b) => ['xNorm', 'yNorm', 'wNorm', 'hNorm'].every((k) => Math.abs(a[k] - b[k]) < 0.002);
    let from = 0;
    for (const raw of raws) {
      const rect = numbersOf(raw.dict.get('Rect'));
      if (!rect || rect.length < 4) continue;
      const box = frame.normFromUserRect([Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])]);
      const at = links.findIndex((l, i) => i >= from && near(frame.normFromFitzRect(l.getBounds()), box));
      const item = { index: raw.index, kind: 'other', uri: '', ...box, dict: raw.dict };
      out.push(item);
      if (at < 0) continue;
      from = at + 1;
      const link = links[at];
      const uri = String(link.getURI() || '');
      if (link.isExternal()) {
        Object.assign(item, { kind: /^mailto:/i.test(uri) ? 'email' : /^(file:|[a-z]:\\|\\\\)/i.test(uri) ? 'file' : 'url', uri });
        continue;
      }
      const dest = doc.resolveLinkDestination(link);
      if (!(dest?.page >= 0)) continue;
      const height = pageSize(doc, dest.page).height;
      Object.assign(item, { kind: 'page', uri, targetIndex: dest.page, targetY: Number.isFinite(dest.y) && /XYZ|FitH|FitBH|FitR/.test(dest.type) ? clamp(dest.y / height, 0, 1) : 0 });
    }
    links.forEach((l) => destroyQuietly(l));
    return out;
  } finally {
    destroyQuietly(page);
  }
}

function flattenOutline(nodes, level = 0, out = []) {
  for (const { children, pageIndex, ...node } of nodes) {
    out.push({ ...node, pageNumber: pageIndex + 1, level });
    flattenOutline(children || [], level + 1, out);
  }
  return out;
}

/**
 * Daftar isi sebagai `bookmarks` (urut, dengan `level`) dan `tree` (bersarang), serta semua tautan.
 * `targetPage` tautan dihitung dari 1. Butir dengan `src` mempertahankan tujuan aslinya bila disimpan kembali.
 */
async function getBookmarksAndLinks(payload) {
  return withPdf(payload || {}, 'Daftar isi dan tautan PDF ini gagal dibaca.', async (doc) => {
    const pageCount = doc.countPages();
    const tree = core.readOutline(doc);
    const links = [];
    for (let i = 0; i < pageCount; i++) {
      for (const { dict, targetIndex, ...link } of readLinks(doc, i)) links.push({ uid: `p${i}-l${link.index}`, pageIndex: i, ...link, targetPage: targetIndex === undefined ? null : targetIndex + 1 });
    }
    return { ok: true, pageCount, bookmarks: flattenOutline(tree), tree, links };
  });
}

const atLeast = (value) => (value === undefined || value === null || value === '' ? null : Number(value));

/** Masukan UI (datar dengan `level`, atau bersarang) → pohon writeOutline(); masukan yang salah ditolak, bukan ditebak. */
function outlineTree(doc, input) {
  const total = doc.countPages();
  const originals = new Map(flattenOutline(core.readOutline(doc)).filter((n) => n.src).map((n) => [n.src, n]));
  let position = 0;
  const convert = (item) => {
    position++;
    const title = String(item?.title ?? '').trim();
    if (!title) throw new ReviewError(`Judul daftar isi nomor ${position} masih kosong.`, 'BAD_INPUT');
    const node = { title, open: item.open !== false };
    for (const key of ['bold', 'italic', 'color']) if (item[key]) node[key] = item[key];
    const original = item.src ? originals.get(item.src) : null;
    const uri = String(item.uri ?? '').trim();
    const page = atLeast(item.pageNumber) ?? (atLeast(item.pageIndex) === null ? null : Number(item.pageIndex) + 1);
    const y = atLeast(item.y);
    const samePlace = original && !item.retarget && (page === null || page === original.pageNumber) && (y === null || Math.abs(y - (original.y ?? y)) < 1e-6) && uri === (original.uri || '');
    if (samePlace) return { ...node, src: item.src };
    if (uri && !(original && page !== null && page !== original.pageNumber)) return { ...node, uri: checkedUri(uri, `Tujuan judul "${title}"`) };
    if (!Number.isInteger(page)) throw new ReviewError(`Halaman tujuan judul "${title}" belum diisi.`, 'BAD_INPUT');
    if (page < 1 || page > total) throw new ReviewError(`Judul "${title}" menunjuk halaman ${page}, padahal dokumen ini hanya punya ${total} halaman.`, 'BAD_INPUT');
    node.pageIndex = page - 1;
    // Posisi di halaman lama tidak berlaku lagi setelah halamannya diganti.
    const stale = original && page !== original.pageNumber && y !== null && y === original.y;
    if (y !== null) node.y = stale ? 0 : core.normOr(y, 0);
    return node;
  };
  const nested = (items, depth) => items.map((item) => ({ ...convert(item), children: Array.isArray(item.children) && depth < 60 ? nested(item.children, depth + 1) : [] }));
  if (input.some((b) => Array.isArray(b?.children))) return { tree: nested(input, 0), count: position };
  const root = [];
  const stack = [];
  for (const item of input) {
    const node = { ...convert(item), children: [] };
    const level = clamp(Math.trunc(finiteOr(item.level, 0)), 0, stack.length);
    stack.length = level;
    (level ? stack[level - 1].children : root).push(node);
    stack.push(node);
  }
  return { tree: root, count: position };
}

/** Alamat tautan yang sah, atau Error yang menyebut apa yang salah. */
function checkedUri(value, what) {
  let uri = String(value ?? '').trim();
  const bad = (reason) => {
    throw new ReviewError(`${what}: ${reason}`, 'BAD_INPUT');
  };
  if (!uri) bad('alamatnya belum diisi.');
  if (/^[^\s/:@]+@[^\s/:@]+\.[^\s/:@]+$/.test(uri)) uri = `mailto:${uri}`;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(uri) || /^[a-z0-9.-]+\.[a-z]{2,}:\d+/i.test(uri)) uri = `https://${uri}`;
  let url = null;
  try {
    url = new URL(uri);
  } catch {
    bad(`"${value}" bukan alamat web atau email yang benar.`);
  }
  const { protocol, hostname } = url;
  if (!['http:', 'https:', 'ftp:', 'mailto:', 'tel:'].includes(protocol)) bad(`alamat "${protocol}" tidak diizinkan. Pakai alamat web, email, atau telepon.`);
  if (/^(https?|ftp):$/.test(protocol) && (!hostname || !/[.:]|^localhost$/.test(hostname))) bad(`"${value}" bukan alamat web yang benar.`);
  if (protocol === 'mailto:' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(decodeURIComponent(url.pathname))) bad(`"${value}" bukan alamat email yang benar.`);
  return asciiUri(uri);
}

/** Tulis tujuan tautan ke kamusnya. */
function writeTarget(doc, dict, link, what) {
  const { kind } = link;
  if (kind === 'page') {
    const total = doc.countPages();
    const page = atLeast(link.targetPage);
    if (!Number.isInteger(page)) throw new ReviewError(`${what}: halaman tujuannya belum diisi.`, 'BAD_INPUT');
    if (page < 1 || page > total) throw new ReviewError(`${what}: halaman ${page} tidak ada. Dokumen ini punya ${total} halaman.`, 'BAD_INPUT');
    const dest = doc.newArray();
    dest.push(doc.findPage(page - 1));
    if (atLeast(link.targetY) === null) dest.push(doc.newName('Fit'));
    else {
      const loaded = doc.loadPage(page - 1);
      const frame = core.getPageFrame(lib, loaded);
      const [x, y] = frame.userPoint(0, frame.height * (1 - core.normOr(link.targetY, 0)));
      destroyQuietly(loaded);
      dest.push(doc.newName('XYZ'));
      dest.push(x);
      dest.push(y);
      dest.push(doc.newNull());
    }
    dict.delete('A');
    dict.put('Dest', dest);
    return;
  }
  if (!['url', 'email', undefined].includes(kind)) throw new ReviewError(`${what}: jenis tautan "${kind}" tidak dikenal.`, 'BAD_INPUT');
  const address = kind === 'email' ? link.email ?? link.url ?? link.uri : link.url ?? link.uri;
  const uri = checkedUri(address, what);
  if (kind === 'email' && !uri.startsWith('mailto:')) throw new ReviewError(`${what}: "${address}" bukan alamat email yang benar.`, 'BAD_INPUT');
  const action = doc.newDictionary();
  action.put('S', doc.newName('URI'));
  action.put('URI', doc.newString(uri));
  dict.delete('Dest');
  dict.put('A', action);
}

const BOX_KEYS = ['xNorm', 'yNorm', 'wNorm', 'hNorm'];
function linkBox(link, fallback, what) {
  const box = {};
  for (const key of BOX_KEYS) {
    box[key] = finiteOr(link[key], fallback[key] ?? NaN);
    if (Number.isNaN(box[key])) throw new ReviewError(`${what}: posisinya di halaman belum ditentukan.`, 'BAD_INPUT');
  }
  const x = clamp(box.xNorm, 0, 1);
  const y = clamp(box.yNorm, 0, 1);
  const out = { xNorm: x, yNorm: y, wNorm: Math.min(1, box.xNorm + box.wNorm) - x, hNorm: Math.min(1, box.yNorm + box.hNorm) - y };
  if (!(out.wNorm > 0.001 && out.hNorm > 0.001)) throw new ReviewError(`${what}: kotaknya terlalu kecil atau di luar halaman.`, 'BAD_INPUT');
  return out;
}

function writeLink(doc, pageIndex, fn) {
  const page = doc.loadPage(pageIndex);
  try {
    return fn(core.getPageFrame(lib, page), doc.findPage(pageIndex));
  } finally {
    destroyQuietly(page);
  }
}
const annotList = (doc, pageObj) => {
  if (!solid(pageObj.get('Annots'))?.isArray()) pageObj.put('Annots', doc.newArray());
  return pageObj.get('Annots');
};

function addLink(doc, pageIndex, link, what) {
  writeLink(doc, pageIndex, (frame, pageObj) => {
    const box = linkBox(link, { wNorm: 0.25, hNorm: 0.032 }, what);
    const dict = doc.newDictionary();
    dict.put('Type', doc.newName('Annot'));
    dict.put('Subtype', doc.newName('Link'));
    dict.put('Rect', frame.userRect(frame.boxFromNorm(box)));
    dict.put('Border', [0, 0, link.showBorder ? 1 : 0]);
    dict.put('C', [0.14, 0.39, 0.92]);
    dict.put('F', 4);
    writeTarget(doc, dict, link, what);
    annotList(doc, pageObj).push(doc.addObject(dict));
  });
}

/** Tulisan tautan biru bergaris bawah di dalam kotaknya; mengecil bila kotaknya sempit. */
function drawLinkLabels(doc, painter, pageIndex, links) {
  writeLink(doc, pageIndex, (frame, pageObj) => {
    const ops = links.map((link) => {
      const box = frame.boxFromNorm(linkBox(link, { wNorm: 0.25, hNorm: 0.032 }, 'Tautan'));
      const style = { family: link.fontFamily || 'Helvetica', size: clamp(box.h * 0.62, 5, 18) };
      const text = oneLine(link.label);
      const width = painter.measure(text, style);
      if (width > box.w - 4) style.size = Math.max(4, (style.size * (box.w - 4)) / width);
      const line = painter.layout(text, style);
      const [x, y] = [box.x + 2, box.y + (box.h - style.size * 0.7) / 2];
      const under = y - style.size * 0.16;
      return `${painter.ops(pageObj, line, { x, y, color: '#2463eb' })}\nq 0.14 0.39 0.92 RG ${num(Math.max(0.5, style.size * 0.06))} w ${num(x)} ${num(under)} m ${num(x + line.width)} ${num(under)} l S Q`;
    });
    core.appendOverlayStream(doc, pageObj, ops.join('\n'), { frame });
  });
}

/**
 * Simpan daftar isi dan tautan.
 *   bookmarks:     [{ title, pageNumber, level?, y?, uri?, bold?, italic?, color?, open?, src? }] atau bersarang dengan `children`.
 *                  Tidak dikirim = daftar isi tidak disentuh; [] = daftar isi dihapus.
 *   newLinks:      [{ pageIndex, kind:'url'|'page'|'email', url | targetPage, targetY? | email, label?, xNorm, yNorm, wNorm, hNorm }]
 *   linkUpdates:   [{ uid | pageIndex+index, …yang diubah }]
 *   linkDeletions: [uid | { uid } | { pageIndex, index }]
 */
async function saveBookmarksAndLinks(payload) {
  const { bookmarks = null, newLinks, linkUpdates, linkDeletions } = payload || {};
  return withPdf(payload || {}, 'Daftar isi dan tautan gagal disimpan.', async (doc, mupdf) => {
    const [added, updates, deletions] = [newLinks, linkUpdates, linkDeletions].map((x) => (Array.isArray(x) ? x : []));
    if (!Array.isArray(bookmarks) && !added.length && !updates.length && !deletions.length) throw new ReviewError('Belum ada perubahan daftar isi atau tautan untuk disimpan.', 'NOTHING_TO_SAVE');
    const total = doc.countPages();
    const checkPage = (value, what) => {
      const pageIndex = Number(value ?? NaN);
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= total) throw new ReviewError(`${what}: halamannya tidak ada di dokumen ini.`, 'BAD_INPUT');
      return pageIndex;
    };

    let bookmarkCount = 0;
    if (Array.isArray(bookmarks)) {
      const { tree, count } = outlineTree(doc, bookmarks);
      core.writeOutline(mupdf, doc, tree);
      bookmarkCount = count;
      if (count) showOutlinePanel(doc);
    }

    const cache = new Map();
    const locate = (ref) => {
      const m = /^p(\d+)-l(\d+)$/.exec(typeof ref === 'string' ? ref : ref?.uid || '');
      const pageIndex = checkPage(m ? m[1] : ref?.pageIndex, 'Tautan yang dipilih');
      const index = Number(m ? m[2] : ref?.index ?? NaN);
      if (!cache.has(pageIndex)) cache.set(pageIndex, readLinks(doc, pageIndex));
      const link = cache.get(pageIndex).find((l) => l.index === index);
      if (!link) throw new ReviewError(`Tautan yang dipilih di halaman ${pageIndex + 1} sudah tidak ada di file ini.`, 'NOT_FOUND');
      return { pageIndex, link };
    };
    const changes = updates.map((u) => ({ u, ...locate(u) }));
    const removals = deletions.map(locate);
    for (const { u, pageIndex, link } of changes) {
      const what = `Tautan di halaman ${pageIndex + 1}`;
      if (BOX_KEYS.some((k) => u[k] !== undefined)) {
        const box = linkBox(u, link, what);
        writeLink(doc, pageIndex, (frame) => link.dict.put('Rect', frame.userRect(frame.boxFromNorm(box))));
        link.dict.delete('QuadPoints');
      }
      const target = ['kind', 'url', 'uri', 'email', 'targetPage', 'targetY'];
      if (target.some((k) => u[k] !== undefined)) {
        const kind = u.kind || (u.targetPage !== undefined || (u.targetY !== undefined && link.kind === 'page') ? 'page' : u.email !== undefined ? 'email' : 'url');
        const before = { targetPage: link.targetIndex === undefined ? undefined : link.targetIndex + 1, url: link.kind === 'page' ? undefined : link.uri };
        // Hanya `kind` dan kotak yang dikirim ulang tanpa perubahan: tujuan asli (zoom, aksi lain) dibiarkan.
        const same = kind === link.kind && (kind === 'page' ? Number(u.targetPage ?? before.targetPage) === before.targetPage && (u.targetY === undefined || Math.abs(u.targetY - link.targetY) < 1e-6) : (u.url ?? u.uri ?? u.email ?? before.url) === before.url);
        if (!same) writeTarget(doc, link.dict, { ...before, ...u, url: u.url ?? u.uri ?? before.url, kind }, what);
      }
    }
    const gone = new Map();
    for (const { pageIndex, link } of removals) gone.set(pageIndex, (gone.get(pageIndex) || new Set()).add(link.index));
    for (const [pageIndex, indexes] of gone) {
      const list = solid(doc.findPage(pageIndex).get('Annots'));
      [...indexes].sort((a, b) => b - a).forEach((i) => list.delete(i));
    }

    const labels = new Map();
    added.forEach((link, i) => {
      const what = `Tautan baru nomor ${i + 1}`;
      const pageIndex = checkPage(link?.pageIndex, what);
      addLink(doc, pageIndex, link, what);
      if (oneLine(link.label)) labels.set(pageIndex, [...(labels.get(pageIndex) || []), link]);
    });
    const painter = core.createTextPainter(mupdf, doc);
    try {
      for (const [pageIndex, links] of labels) drawLinkLabels(doc, painter, pageIndex, links);
      const saved = save(doc, payload, '_bookmarks_links', [], { subsetFonts: painter.usedEmbeddedFonts() });
      return { ok: true, ...saved, bookmarkCount, linksAdded: added.length, linksUpdated: changes.length, linksDeleted: [...gone.values()].reduce((n, s) => n + s.size, 0) };
    } finally {
      painter.destroy();
    }
  });
}

/** Panel daftar isi terbuka saat dokumen dibuka, kecuali pembuatnya sudah memilih tampilan lain. */
function showOutlinePanel(doc) {
  const root = core.getCatalog(doc);
  if (['', 'UseNone'].includes(nameOf(root.get('PageMode')))) root.put('PageMode', doc.newName('UseOutlines'));
}

/**
 * Susun daftar isi dari judul bab lalu simpan. Daftar isi yang sudah ada dipertahankan dan yang baru ditaruh di bawahnya,
 * kecuali `replace: true`.
 */
async function generateBookmarksFromHeadings(payload) {
  const { maxDepth = 3, replace = false } = payload || {};
  return withPdf(payload || {}, 'Daftar isi otomatis gagal disusun.', async (doc, mupdf) => {
    const tree = suggestOutline(mupdf, doc, { maxDepth });
    if (!tree.length) throw new ReviewError('Tidak ada judul bab yang bisa dikenali di dokumen ini.', 'NOTHING_FOUND');
    const old = core.readOutline(doc);
    core.writeOutline(mupdf, doc, replace ? tree : [...old, ...tree]);
    showOutlinePanel(doc);
    const notes = old.length ? [replace ? 'Daftar isi lama diganti dengan yang baru.' : 'Daftar isi lama dipertahankan; judul yang baru ditambahkan di bawahnya.'] : [];
    return { ok: true, ...save(doc, payload, '_daftar_isi', notes), bookmarkCount: flattenOutline(tree).length, tree };
  });
}

/** Jadikan semua alamat web dan email di teks sebagai tautan. `pageRange` contoh "1-3, 5"; kosong berarti semua. */
async function autoLinkUrls(payload) {
  return withPdf(payload || {}, 'Tautan otomatis gagal dibuat.', async (doc, mupdf) => {
    const pageIndexes = Array.isArray(payload.pageIndexes) ? payload.pageIndexes : core.parsePageRange(payload.pageRange, doc.countPages());
    const links = findTextLinks(mupdf, doc, { pageIndexes });
    if (!links.length) throw new ReviewError('Tidak ada alamat web atau email yang belum menjadi tautan.', 'NOTHING_FOUND');
    for (const link of links) addLink(doc, link.pageIndex, { ...link, kind: link.uri.startsWith('mailto:') ? 'email' : 'url' }, 'Tautan');
    return { ok: true, ...save(doc, payload, '_tautan'), linksAdded: links.length, links };
  });
}

// ============================================================================
// 9. MENANAM HASIL UKUR
// ============================================================================
const MEASURE_TYPE = { distance: 'measure-distance', perimeter: 'measure-perimeter', area: 'measure-area' };

/**
 * measurements: [{ pageIndex, mode:'distance'|'perimeter'|'area', points:[{xNorm,yNorm}], color, label?,
 *                  measure:{ratio,unit,precision} | ratio, unit, precision }]
 * Dengan skala: komentar ukuran sungguhan yang nilainya dihitung dari geometri halaman. Dengan `label` saja skalanya
 * tidak diketahui, jadi bentuk dan tulisannya digambar di halaman, bukan dinyatakan sebagai ukuran berskala.
 */
async function stampMeasurements(payload) {
  const { measurements } = payload || {};
  if (!Array.isArray(measurements) || !measurements.length) return { ok: false, error: 'Belum ada pengukuran yang dibuat untuk ditanam ke PDF.' };
  return withPdf(payload, 'Hasil ukur gagal ditanam ke PDF.', async (doc, mupdf) => {
    const total = doc.countPages();
    const drawn = new Map();
    const values = [];
    const createdAt = new Date().toISOString();
    measurements.forEach((m, i) => {
      const what = `Pengukuran nomor ${i + 1}`;
      const pageIndex = Number(m?.pageIndex ?? NaN);
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= total) throw new ReviewError(`${what}: halamannya tidak ada di dokumen ini.`, 'BAD_INPUT');
      const type = MEASURE_TYPE[m.mode || 'distance'];
      if (!type) throw new ReviewError(`${what}: jenis ukuran "${m.mode}" tidak dikenal.`, 'BAD_INPUT');
      const points = (m.points || []).map((p) => [finiteOr(p?.xNorm, NaN), finiteOr(p?.yNorm, NaN)]);
      const least = type === 'measure-area' ? 3 : 2;
      if (points.length < least || points.flat().some(Number.isNaN)) throw new ReviewError(`${what} membutuhkan paling sedikit ${least} titik.`, 'BAD_INPUT');
      const label = oneLine(m.label);
      const scale = m.measure || (m.ratio !== undefined || m.unit !== undefined ? { ratio: m.ratio, unit: m.unit, precision: m.precision } : null);
      if (!scale && label) {
        drawn.set(pageIndex, [...(drawn.get(pageIndex) || []), { points, label, color: m.color || '#dc2626', closed: type === 'measure-area' }]);
        values.push({ pageIndex, label });
        return;
      }
      const spec = { id: crypto.randomUUID(), pageIndex, color: m.color || '#dc2626', author: m.author || 'Pengguna', subject: TYPE_LABEL[type], createdAt, measure: { ratio: 1, unit: 'cm', precision: 2, ...Object.fromEntries(Object.entries(scale || {}).filter(([, v]) => v !== undefined)) } };
      // Jarak dengan lebih dari dua titik adalah panjang garis bersambung.
      if (type === 'measure-distance' && points.length === 2) Object.assign(spec, { type, line: points.flat() });
      else Object.assign(spec, { type: type === 'measure-distance' ? 'measure-perimeter' : type, vertices: points });
      const { id } = model.createAnnotation(mupdf, doc, spec);
      const made = commentsOfPage(doc, pageIndex).find((a) => a.id === id);
      values.push({ pageIndex, id, label: made.contents, value: made.measure?.value, unit: made.measure?.unit });
    });
    const notes = [];
    if (drawn.size) {
      drawMeasurements(mupdf, doc, drawn);
      notes.push('Pengukuran tanpa skala ditanam sebagai gambar di halaman, jadi tidak bisa disunting sebagai komentar ukuran.');
    }
    return { ok: true, ...save(doc, payload, '_measured', notes, { subsetFonts: true }), count: measurements.length, values };
  });
}

function drawMeasurements(mupdf, doc, byPage) {
  const painter = core.createTextPainter(mupdf, doc);
  try {
    for (const [pageIndex, list] of byPage) {
      writeLink(doc, pageIndex, (frame, pageObj) => {
        const ops = [];
        for (const m of list) {
          const rgb = core.hexToRgb01(m.color).map(num).join(' ');
          const pts = m.points.map(([x, y]) => frame.pointFromNorm(x, y));
          ops.push(`q 1.6 w ${rgb} RG ${pts.map((p, i) => `${num(p[0])} ${num(p[1])} ${i ? 'l' : 'm'}`).join(' ')} ${m.closed ? 's' : 'S'} Q`);
          for (const p of pts) ops.push(`q ${rgb} rg ${num(p[0] - 2.5)} ${num(p[1] - 2.5)} 5 5 re f Q`);
          const line = painter.layout(m.label, { family: 'Helvetica', bold: true, size: 9 });
          const boxW = line.width + 10;
          const x = clamp(pts.reduce((a, p) => a + p[0], 0) / pts.length - boxW / 2, 1, Math.max(1, frame.width - boxW - 1));
          const y = clamp(pts.reduce((a, p) => a + p[1], 0) / pts.length + 4, 1, Math.max(1, frame.height - 16));
          ops.push(`q 1 1 1 rg ${rgb} RG 0.9 w ${num(x)} ${num(y)} ${num(boxW)} 15 re B Q`, painter.ops(pageObj, line, { x: x + 5, y: y + 4.5, color: m.color }));
        }
        core.appendOverlayStream(doc, pageObj, ops.join('\n'), { frame });
      });
    }
  } finally {
    painter.destroy();
  }
}

module.exports = {
  // dokumen terbuka
  suggestOutline,
  findTextLinks,
  buildCommentData,
  parseCommentData,
  buildCommentSummary,
  copyComment,
  // file
  listComments,
  saveComments,
  exportCommentsSummary,
  exportComments,
  importComments,
  getBookmarksAndLinks,
  saveBookmarksAndLinks,
  generateBookmarksFromHeadings,
  autoLinkUrls,
  stampMeasurements,
};
