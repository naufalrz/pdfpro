// ============================================================================
// MODEL KOMENTAR — membaca dan mengubah komentar di dokumen yang sedang terbuka.
//
// Semua perubahan ditulis langsung ke kamus PDF, bukan lewat metode PDFAnnotation MuPDF: metode itu membuka
// langkah jurnal sendiri dan menggambar ulang dengan gayanya sendiri. Tampilan (/AP) digambar di sini dalam
// koordinat visual halaman; /Matrix formulir membawanya ke ruang halaman, jadi teks selalu tegak di halaman berotasi.
//
// Fungsi berjalan di dalam beginOperation/endOperation milik pemanggil dan harus deterministik, karena sesi
// pembaca mencatatnya sebagai data dan memutarnya ulang setelah aplikasi tertutup paksa.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./pdf-core');

const { num, clamp, finiteOr } = core;

class AnnotError extends Error {
  constructor(message, code = 'ANNOT') {
    super(message);
    this.name = 'AnnotError';
    this.code = code;
  }
}

const FLAG = { HIDDEN: 2, PRINT: 4, NO_ZOOM: 8, NO_ROTATE: 16, NO_VIEW: 32, READ_ONLY: 64, LOCKED: 128, LOCKED_CONTENTS: 512 };
const LOCK_BITS = FLAG.READ_ONLY | FLAG.LOCKED | FLAG.LOCKED_CONTENTS;
const NOT_LISTED = new Set(['Widget', 'Link', 'Popup']);
const MARKUP_SUBTYPE = { highlight: 'Highlight', underline: 'Underline', strikeout: 'StrikeOut', squiggly: 'Squiggly' };
const SUBTYPE = {
  ...MARKUP_SUBTYPE,
  note: 'Text',
  freetext: 'FreeText',
  callout: 'FreeText',
  ink: 'Ink',
  line: 'Line',
  arrow: 'Line',
  'measure-distance': 'Line',
  rectangle: 'Square',
  ellipse: 'Circle',
  cloud: 'Square',
  polygon: 'Polygon',
  'measure-area': 'Polygon',
  polyline: 'PolyLine',
  'measure-perimeter': 'PolyLine',
  stamp: 'Stamp',
  image: 'Stamp',
  caret: 'Caret',
  attachment: 'FileAttachment',
};
const INTENT = { callout: 'FreeTextCallout', 'measure-distance': 'LineDimension', 'measure-perimeter': 'PolyLineDimension', 'measure-area': 'PolygonDimension' };
const BORDERLESS = new Set(['highlight', 'underline', 'strikeout', 'squiggly', 'note', 'stamp', 'image', 'caret', 'attachment', 'unknown']);
const DEFAULTS = {
  highlight: { color: '#facc15', opacity: 0.5 },
  underline: { color: '#059669' },
  note: { color: '#facc15' },
  caret: { color: '#2563eb' },
  attachment: { color: '#2563eb' },
  freetext: { color: null, borderWidth: 0, textColor: '#111827', fontSize: 12 },
  callout: { borderWidth: 1, interiorColor: '#ffffff', textColor: '#111827', fontSize: 11 },
  ink: { borderWidth: 2 },
  arrow: { lineEndings: ['None', 'OpenArrow'] },
  'measure-distance': { color: '#2563eb', borderWidth: 1, lineEndings: ['Butt', 'Butt'] },
  'measure-perimeter': { color: '#2563eb', borderWidth: 1 },
  'measure-area': { color: '#2563eb', borderWidth: 1 },
};
const LINE_ENDINGS = ['None', 'Square', 'Circle', 'Diamond', 'OpenArrow', 'ClosedArrow', 'Butt', 'ROpenArrow', 'RClosedArrow', 'Slash'];
const STATES = { none: 'None', accepted: 'Accepted', rejected: 'Rejected', completed: 'Completed', cancelled: 'Cancelled' };
const STATE_TEXT = { none: 'Status dihapus', accepted: 'Diterima', rejected: 'Ditolak', completed: 'Selesai', cancelled: 'Dibatalkan' };
const MM_PER = { mm: 1, cm: 10, m: 1000, km: 1e6, in: 25.4, ft: 304.8, yd: 914.4, mi: 1609344, pt: 25.4 / 72 };
const MM_PER_PT = 25.4 / 72;
const TEXT_PAD = 2; // sama dengan jarak tepi kotak ketik di pembaca, supaya teks terlipat di tempat yang sama
const LINE_HEIGHT = 1.2;
const BASELINE = 0.9465;

// ============================================================================
// 1. MEMBACA KAMUS
// ============================================================================
const isSet = (o) => Boolean(o) && !o.isNull();
/** Nilai terurai; kamus aliran tetap berupa rujukan (lihat pdf-core). */
const solid = (o) => (isSet(o) ? o.resolve() : null);

/** Semua kunci sebuah kamus sekaligus. Jauh lebih cepat daripada get() untuk setiap kunci yang mungkin ada. */
function keysOf(dict) {
  const out = Object.create(null);
  dict.forEach((v, k) => (out[k] = v));
  return out;
}
const textOf = (o) => {
  const v = solid(o);
  return v && v.isString() ? v.asString() : '';
};
const nameOf = (o) => {
  const v = solid(o);
  return v && v.isName() ? v.asName() : '';
};
const numberOf = (o, fallback) => {
  const v = solid(o);
  const n = v && v.isNumber() ? v.asNumber() : NaN;
  return Number.isFinite(n) ? n : fallback;
};
/** Larik angka; null bila bukan larik atau ada isi yang bukan angka. */
function numbersOf(o) {
  const v = solid(o);
  if (!v || !v.isArray()) return null;
  const s = v.toString(true, true);
  if (/^\[[-+.\d\s]*\]$/.test(s)) return (s.match(/[-+.\d]+/g) || []).map(Number);
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const n = numberOf(v.get(i), NaN);
    if (Number.isNaN(n)) return null;
    out.push(n);
  }
  return out;
}
const dictOf = (o) => {
  const v = solid(o);
  return v && v.isDictionary() ? v : null;
};
const isoOf = (o) => core.parsePdfDate(textOf(o))?.toISOString() || null;
const colorOf = (o) => {
  const c = numbersOf(o);
  return c && [1, 3, 4].includes(c.length) ? core.rgb01ToHex(c, null) : null;
};
const pairs = (list) => Array.from({ length: Math.floor(list.length / 2) }, (_, i) => [list[i * 2], list[i * 2 + 1]]);
const hull = (points) => {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return [x0, y0, x1, y1];
};
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const mapRect = (m, [x0, y0, x1, y1]) => hull([apply(m, x0, y0), apply(m, x1, y0), apply(m, x1, y1), apply(m, x0, y1)]);

/** Ruang kerja satu halaman: objek halaman dan konversi koordinat. */
function openPage(mupdf, doc, pageIndex) {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= doc.countPages()) throw new AnnotError('Halaman tidak ada di dokumen ini.');
  const page = doc.loadPage(pageIndex);
  try {
    const frame = core.getPageFrame(mupdf, page);
    const { width, height, toUser, bounds: b } = frame;
    const t = page.getTransform();
    const toNormMatrix = [t[0] / width, t[1] / height, t[2] / width, t[3] / height, (t[4] - b[0]) / width, (t[5] - b[1]) / height];
    const round = (v) => Math.round(v * 1e7) / 1e7;
    return {
      mupdf,
      doc,
      pageIndex,
      pageObj: doc.findPage(pageIndex),
      width,
      height,
      toUser,
      unit: Math.sqrt(Math.abs(toUser[0] * toUser[3] - toUser[1] * toUser[2])) || 1, // satuan halaman per titik tampilan (1/UserUnit)
      toNorm: (x, y) => {
        const p = apply(toNormMatrix, x, y);
        return [round(p[0]), round(p[1])];
      },
      toPage: (x, y) => apply(toUser, x * width, height - y * height),
      toVisual: ([x, y]) => [x * width, height - y * height],
    };
  } finally {
    core.destroyQuietly(page);
  }
}

/** Larik /Annots yang layak dipakai, atau null. */
function annotArray(ctx) {
  const list = solid(ctx.pageObj.get('Annots'));
  return list && list.isArray() ? list : null;
}

/**
 * Semua komentar (bukan kolom formulir atau tautan) beserta `id`-nya, urut gambar.
 * Komentar tanpa /NM, atau dengan /NM kembar, memakai id dari isinya sehingga tetap sama setelah disimpan ulang.
 */
function indexAnnots(ctx) {
  const list = annotArray(ctx);
  const entries = [];
  const popups = [];
  const seen = new Set();
  for (let i = 0; list && i < list.length; i++) {
    const ref = list.get(i);
    const number = ref.isIndirect() ? ref.asIndirect() : 0;
    if (number && seen.has(number)) continue;
    const dict = dictOf(ref);
    if (!dict) continue;
    const subtype = nameOf(dict.get('Subtype'));
    if (subtype === 'Popup') popups.push({ index: i, number, dict });
    if (NOT_LISTED.has(subtype)) continue;
    if (number) seen.add(number);
    const keys = keysOf(dict);
    entries.push({ index: i, ref, number, dict, keys, subtype, nm: textOf(keys.NM) });
  }
  const count = new Map();
  for (const e of entries) if (e.nm) count.set(e.nm, (count.get(e.nm) || 0) + 1);
  const derived = new Map();
  for (const e of entries) {
    if (e.nm && count.get(e.nm) === 1) {
      e.id = e.nm;
      continue;
    }
    const rect = (numbersOf(e.keys.Rect) || []).map((v) => v.toFixed(1)).join(' ');
    const parts = [e.nm, e.subtype, rect, textOf(e.keys.Contents), textOf(e.keys.CreationDate), textOf(e.keys.M), textOf(e.keys.T)];
    const key = `x${crypto.createHash('sha1').update(parts.join('\u0001')).digest('hex').slice(0, 24)}`;
    if (!derived.has(key)) derived.set(key, []);
    const same = derived.get(key);
    same.push(e);
    e.id = same.length > 1 ? `${key}-${same.length}` : key;
    e.ambiguous = Boolean(e.nm);
  }
  for (const same of derived.values()) if (same.length > 1) same.forEach((e) => (e.ambiguous = true));
  return { list, entries, popups };
}

/** Hubungan balasan: `parent` terisi hanya untuk balasan dan status, bukan untuk komentar yang digabung (RT /Group). */
function linkReplies(entries) {
  const byNumber = new Map(entries.filter((e) => e.number).map((e) => [e.number, e]));
  const byName = new Map(entries.map((e) => [e.id, e]));
  for (const e of entries) {
    const irt = e.keys.IRT;
    e.isState = Boolean(e.keys.State || e.keys.StateModel);
    e.parent = null;
    if (!isSet(irt)) continue;
    const target = (irt.isIndirect() && byNumber.get(irt.asIndirect())) || (irt.isString() && byName.get(irt.asString())) || null;
    if (!target || target === e) continue;
    if (nameOf(e.keys.RT) === 'Group') e.groupedWith = target;
    else e.parent = target;
  }
  for (const e of entries) {
    const path_ = new Set([e]);
    for (let p = e.parent; p; p = p.parent) {
      if (path_.has(p)) {
        e.parent = null; // rujukan melingkar: perlakukan sebagai komentar biasa
        break;
      }
      path_.add(p);
    }
  }
}

// ============================================================================
// 2. KAMUS → OBJEK KOMENTAR
// ============================================================================
function typeOf(e) {
  const { subtype, keys } = e;
  const it = nameOf(keys.IT);
  const cloudy = () => isSet(keys.BE) && nameOf(dictOf(keys.BE)?.get('S')) === 'C';
  switch (subtype) {
    case 'Highlight':
    case 'Underline':
    case 'Squiggly':
    case 'StrikeOut':
      return subtype.toLowerCase();
    case 'Text':
      return 'note';
    case 'FreeText':
      return it === 'FreeTextCallout' || (numbersOf(keys.CL) || []).length >= 4 ? 'callout' : 'freetext';
    case 'Ink':
      return 'ink';
    case 'Line':
      if (it === 'LineDimension' || dictOf(keys.Measure)) return 'measure-distance';
      return lineEndingsOf(keys).some((n) => n.endsWith('Arrow')) ? 'arrow' : 'line';
    case 'Polygon':
      if (it === 'PolygonDimension' || dictOf(keys.Measure)) return 'measure-area';
      return cloudy() ? 'cloud' : 'polygon';
    case 'PolyLine':
      return it === 'PolyLineDimension' || dictOf(keys.Measure) ? 'measure-perimeter' : 'polyline';
    case 'Square':
      return cloudy() ? 'cloud' : 'rectangle';
    case 'Circle':
      return cloudy() ? 'cloud' : 'ellipse';
    case 'Stamp':
      return nameOf(keys.PSPKind) === 'image' ? 'image' : 'stamp';
    case 'Caret':
      return 'caret';
    case 'FileAttachment':
      return 'attachment';
    default:
      return 'unknown';
  }
}

function lineEndingsOf(keys) {
  const le = solid(keys.LE);
  if (le?.isName()) return [le.asName(), 'None'];
  if (!le?.isArray()) return ['None', 'None'];
  return [0, 1].map((i) => nameOf(le.get(i)) || 'None');
}

function borderOf(keys) {
  const bs = dictOf(keys.BS);
  const old = solid(keys.Border);
  let width = 1;
  let dash = null;
  if (bs) {
    width = numberOf(bs.get('W'), 1);
    if (nameOf(bs.get('S')) === 'D') dash = numbersOf(bs.get('D')) || [3];
  } else if (old?.isArray() && old.length >= 3) {
    width = numberOf(old.get(2), 1);
    dash = old.length > 3 ? numbersOf(old.get(3)) : null;
  }
  if (dash && !dash.some((d) => d > 0)) dash = null;
  return { width: Math.max(0, width), dash };
}

const FONT_ALIASES = { Helv: 'Helvetica', HeBo: 'Helvetica', HeOb: 'Helvetica', Cour: 'Courier New', CoBo: 'Courier New', TiRo: 'Times New Roman', TiBo: 'Times New Roman', ArialMT: 'Arial' };

/** Huruf sebuah kotak teks: gaya Acrobat (/DS) menang atas /DA. */
function textStyleOf(keys, unit) {
  const da = textOf(keys.DA);
  const ds = textOf(keys.DS);
  const font = /\/(\S+)\s+([\d.]+)\s+Tf/.exec(da);
  const ops = (pattern) => {
    const m = [...da.matchAll(pattern)].pop();
    return m ? core.rgb01ToHex(m[1].trim().split(/\s+/).map(Number), null) : null;
  };
  const fill = ops(/((?:[\d.]+\s+){1,4})(?:rg|g|k)(?![A-Za-z])/g);
  const line = ops(/((?:[\d.]+\s+){1,4})(?:RG|G|K)(?![A-Za-z])/g);
  const css = (key) => new RegExp(`(?:^|;)\\s*${key}\\s*:\\s*([^;]+)`, 'i').exec(ds)?.[1].trim() || '';
  const short = css('font');
  const size = parseFloat(css('font-size')) || parseFloat(/([\d.]+)\s*pt/i.exec(short)?.[1]) || Number(font?.[2]) || 0;
  const hex = /#[0-9a-f]{6}/i.exec(css('color'))?.[0].toLowerCase() || null;
  const raw = css('font-family') || short.replace(/[\d.]+\s*pt/i, '').replace(/\b(bold|italic|oblique|normal)\b/gi, '');
  const family = raw.split(',')[0].replace(/['"]/g, '').trim() || font?.[1] || 'Helvetica';
  return {
    fontSize: round2((size > 0 ? size : 12 * unit) / unit),
    fontName: FONT_ALIASES[family] || family,
    bold: /bold|\b[6-9]00\b/i.test(`${short} ${css('font-weight')}`) || /Bo(ld)?/.test(font?.[1] || ''),
    italic: /italic|oblique/i.test(`${short} ${css('font-style')}`) || /Ob(lique)?|Italic/.test(font?.[1] || ''),
    textColor: hex || fill || '#000000',
    borderColor: line || fill || hex || '#000000',
  };
}
const round2 = (v) => Math.round(v * 100) / 100;

/** Quad dalam urutan kiri-atas, kanan-atas, kiri-bawah, kanan-bawah menurut arah baca, apa pun urutan penulisnya. */
function readingQuad(q, width, height) {
  const p = pairs(q);
  const [p1, p2, p3, p4] = p;
  const scaled = (a, b) => [(b[0] - a[0]) * width, (b[1] - a[1]) * height];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const along = scaled(p1, p2);
  const down = [-along[1], along[0]];
  let order;
  if (dot(along, scaled(p3, p4)) >= 0) order = dot(down, scaled(p1, p3)) >= 0 ? p : [p3, p4, p1, p2];
  else order = dot(down, scaled(p1, p4)) >= 0 ? [p1, p2, p4, p3] : [p4, p3, p1, p2];
  return order.flat();
}

const plainFromRich = (html) =>
  html
    .replace(/<\?[^>]*>/g, '')
    .replace(/<\/p>\s*<p[^>]*>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&')
    .trim();

/**
 * Komentar yang tidak ikut berputar bersama halaman: catatan tempel (selalu, menurut aturan PDF) dan ikon atau stempel
 * berbendera NoRotate. Sudut kiri-atas /Rect di ruang halaman menjadi jangkarnya dan isinya tampil tegak.
 */
function staysUpright(e) {
  if (e.subtype === 'Text') return true;
  if (!(numberOf(e.keys.F, 0) & FLAG.NO_ROTATE)) return false;
  return ['Stamp', 'FileAttachment', 'Caret'].includes(e.subtype) || (e.subtype === 'FreeText' && !isSet(e.keys.CL));
}
function boxToPage(ctx, e, b) {
  if (!staysUpright(e)) return hull([ctx.toPage(b.xNorm, b.yNorm), ctx.toPage(b.xNorm + b.wNorm, b.yNorm + b.hNorm)]);
  const [x, y] = ctx.toPage(b.xNorm, b.yNorm);
  return [x, y - b.hNorm * ctx.height * ctx.unit, x + b.wNorm * ctx.width * ctx.unit, y];
}
function boxOf(ctx, rect, e) {
  if (e && staysUpright(e)) {
    const [xNorm, yNorm] = ctx.toNorm(rect[0], rect[3]);
    const round = (v) => Math.round(v * 1e7) / 1e7;
    return { xNorm, yNorm, wNorm: round((rect[2] - rect[0]) / ctx.unit / ctx.width), hNorm: round((rect[3] - rect[1]) / ctx.unit / ctx.height) };
  }
  const t = hull([ctx.toNorm(rect[0], rect[1]), ctx.toNorm(rect[2], rect[3])]);
  return { xNorm: t[0], yNorm: t[1], wNorm: t[2] - t[0], hNorm: t[3] - t[1] };
}

/** Kotak teks di dalam /Rect. Urutan /RD berbeda antar-aplikasi; ujung garis penunjuk menentukan mana yang benar. */
function innerRect(rect, rd, anchor) {
  if (!rd || rd.length < 4 || rd.some((v) => v < 0)) return rect;
  const inset = ([l, b, r, t]) => [rect[0] + l, rect[1] + b, rect[2] - r, rect[3] - t];
  const options = [inset(rd), inset([rd[0], rd[3], rd[2], rd[1]])].filter((r) => r[2] > r[0] && r[3] > r[1]);
  if (!options.length) return rect;
  if (!anchor || options.length < 2) return options[0];
  const off = (r) => Math.hypot(Math.max(r[0] - anchor[0], 0, anchor[0] - r[2]), Math.max(r[1] - anchor[1], 0, anchor[1] - r[3])) + Math.min(...[anchor[0] - r[0], anchor[0] - r[2], anchor[1] - r[1], anchor[1] - r[3]].map(Math.abs));
  return off(options[1]) < off(options[0]) - 0.01 ? options[1] : options[0];
}

function readAnnot(ctx, e) {
  const { keys } = e;
  const type = typeOf(e);
  const pts = (list) => pairs(list).map(([x, y]) => ctx.toNorm(x, y));
  const a = { id: e.id, pageIndex: ctx.pageIndex, annotIndex: e.index, type, author: textOf(keys.T), subject: textOf(keys.Subj), contents: textOf(keys.Contents) };
  if (!a.contents && isSet(keys.RC)) a.contents = plainFromRich(textOf(keys.RC));
  a.createdAt = isoOf(keys.CreationDate);
  a.modifiedAt = isoOf(keys.M);
  a.color = colorOf(keys.C);
  a.interiorColor = colorOf(keys.IC);
  a.opacity = Math.round(clamp(numberOf(keys.CA, 1), 0, 1) * 1000) / 1000;
  const border = BORDERLESS.has(type) ? { width: 0, dash: null } : borderOf(keys);
  a.borderWidth = round2(border.width / ctx.unit);
  const cloudy = isSet(keys.BE) && nameOf(dictOf(keys.BE)?.get('S')) === 'C';
  a.borderStyle = cloudy ? 'cloudy' : border.dash ? 'dashed' : 'solid';

  let points = null;
  if (e.subtype in QUAD_SUBTYPES) {
    const q = numbersOf(keys.QuadPoints) || [];
    a.quads = [];
    for (let i = 0; i + 8 <= q.length; i += 8) a.quads.push(readingQuad(pts(q.slice(i, i + 8)).flat(), ctx.width, ctx.height));
    points = a.quads.flatMap(pairs);
  } else if (type === 'ink') {
    const strokes = solid(keys.InkList);
    a.inkList = [];
    for (let i = 0; strokes?.isArray() && i < strokes.length; i++) {
      const s = pts(numbersOf(strokes.get(i)) || []);
      if (s.length) a.inkList.push(s);
    }
    points = a.inkList.flat();
  } else if (e.subtype === 'Line') {
    const l = numbersOf(keys.L);
    if (l?.length >= 4) {
      points = pts(l.slice(0, 4));
      a.line = points.flat();
    }
    a.lineEndings = lineEndingsOf(keys);
  } else if (e.subtype === 'Polygon' || e.subtype === 'PolyLine') {
    const v = numbersOf(keys.Vertices);
    if (v?.length >= 4) points = a.vertices = pts(v);
    if (e.subtype === 'PolyLine') a.lineEndings = lineEndingsOf(keys);
  }

  const rect = numbersOf(keys.Rect);
  let r = rect?.length >= 4 ? [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])] : null;
  if (e.subtype === 'FreeText') {
    const cl = numbersOf(keys.CL) || [];
    if (type === 'callout' && cl.length >= 4) {
      a.calloutLine = pts(cl);
      a.lineEndings = lineEndingsOf(keys);
    }
    if (r) r = innerRect(r, numbersOf(keys.RD), cl.length >= 4 ? cl.slice(-2) : null);
    const style = textStyleOf(keys, ctx.unit);
    a.fontSize = style.fontSize;
    a.fontName = style.fontName;
    a.bold = style.bold;
    a.italic = style.italic;
    a.textColor = style.textColor;
    a.align = ['left', 'center', 'right'][numberOf(keys.Q, 0)] || 'left';
    a.interiorColor = a.color;
    a.color = a.borderWidth > 0 ? style.borderColor : null;
  }
  if (r) Object.assign(a, boxOf(ctx, r, e));
  else if (points?.length) {
    const h = hull(points);
    Object.assign(a, { xNorm: h[0], yNorm: h[1], wNorm: h[2] - h[0], hNorm: h[3] - h[1] });
  } else Object.assign(a, { xNorm: 0, yNorm: 0, wNorm: 0, hNorm: 0 });

  if (type === 'note' || type === 'attachment' || type === 'stamp') a.icon = nameOf(keys.Name) || { note: 'Note', attachment: 'PushPin', stamp: 'Draft' }[type];
  if (type === 'attachment') {
    const spec = solid(keys.FS);
    a.fileName = spec?.isString() ? path.win32.basename(spec.asString()) : spec?.isDictionary() ? path.win32.basename(textOf(spec.get('UF')) || textOf(spec.get('F')) || 'lampiran') : 'lampiran';
  }
  if (type.startsWith('measure-')) {
    const m = measureOf(ctx, a, dictOf(keys.Measure));
    if (m) a.measure = m.publicInfo;
  }
  const flags = numberOf(keys.F, 0);
  a.locked = Boolean(flags & LOCK_BITS);
  a.hidden = Boolean(flags & (FLAG.HIDDEN | FLAG.NO_VIEW));
  a.print = Boolean(flags & FLAG.PRINT);
  a.status = 'none';
  a.inReplyTo = null;
  a.replies = [];
  return a;
}
const QUAD_SUBTYPES = { Highlight: 1, Underline: 1, StrikeOut: 1, Squiggly: 1 };

function listAnnotations(mupdf, pdfDoc, pageIndex) {
  const ctx = openPage(mupdf, pdfDoc, pageIndex);
  if (!annotArray(ctx)) return [];
  const { entries } = indexAnnots(ctx);
  linkReplies(entries);
  const listed = new Map();
  for (const e of entries) {
    if (e.parent || (e.isState && isSet(e.keys.IRT))) continue;
    const a = readAnnot(ctx, e);
    delete a.bold;
    delete a.italic;
    listed.set(e, a);
  }
  const statusTime = new Map();
  for (const e of entries) {
    if (!e.parent) continue;
    if (e.isState) {
      // Acrobat merangkai perubahan status: setiap status membalas status sebelumnya dari orang yang sama.
      let subject = e.parent;
      while (subject.isState && subject.parent) subject = subject.parent;
      const a = listed.get(subject);
      const state = Object.keys(STATES).find((k) => STATES[k].toLowerCase() === (textOf(e.keys.State) || nameOf(e.keys.State)).toLowerCase());
      const model = textOf(e.keys.StateModel) || nameOf(e.keys.StateModel) || 'Review';
      if (!a || !state || model !== 'Review') continue;
      const time = isoOf(e.keys.M) || isoOf(e.keys.CreationDate) || '';
      if (time < (statusTime.get(subject) || '')) continue;
      statusTime.set(subject, time);
      a.status = state;
      continue;
    }
    let root = e.parent;
    while (root.parent) root = root.parent;
    listed.get(root)?.replies.push({
      id: e.id,
      author: textOf(e.keys.T),
      contents: textOf(e.keys.Contents) || plainFromRich(textOf(e.keys.RC)),
      createdAt: isoOf(e.keys.CreationDate) || isoOf(e.keys.M),
    });
  }
  return [...listed.values()];
}

// ============================================================================
// 3. PENGUKURAN
// ============================================================================
const formatNumber = (value, precision) => value.toLocaleString('id-ID', { minimumFractionDigits: precision, maximumFractionDigits: precision });

function measuredLength(ctx, a) {
  const points = (a.line ? pairs(a.line) : a.vertices || []).map(([x, y]) => [x * ctx.width, y * ctx.height]);
  if (a.type === 'measure-area') {
    let sum = 0;
    points.forEach(([x, y], i) => {
      const [bx, by] = points[(i + 1) % points.length];
      sum += x * by - bx * y;
    });
    return Math.abs(sum) / 2;
  }
  let sum = 0;
  for (let i = 1; i < points.length; i++) sum += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return sum;
}

/** Skala dari kamus /Measure. `caption` menghitung ulang tulisan ukurannya menurut geometri `a`. */
function measureOf(ctx, a, dict) {
  if (!dict) return null;
  const format = (key) => dictOf(solid(dict.get(key))?.isArray() ? solid(dict.get(key)).get(0) : null);
  const x = format('X');
  const d = format('D');
  const area = a.type === 'measure-area';
  const last = (area ? format('A') : null) || d;
  if (!x && !d) return null;
  const perUserUnit = numberOf(x?.get('C'), 1) * (area ? 1 : numberOf(d?.get('C'), 1));
  const unit = (textOf(d?.get('U')) || textOf(x?.get('U')) || '').trim();
  const steps = numberOf(last?.get('D'), 100);
  let precision = clamp(Math.round(Math.log10(Math.max(1, steps))), 0, 6);
  let perPt = perUserUnit * ctx.unit; // satuan ukur per titik tampilan
  let ratio = MM_PER[unit] ? Number(((perPt * MM_PER[unit]) / MM_PER_PT).toPrecision(5)) : null;
  // Skala persis dari aplikasi ini: angka /C tersimpan dengan ketelitian terbatas.
  const own = /^([\d.e+-]+)\|(\d)$/.exec(textOf(dict.get('PSPScale')));
  if (own && MM_PER[unit]) {
    ratio = Number(own[1]);
    precision = Number(own[2]);
    perPt = (ratio * MM_PER_PT) / MM_PER[unit];
  }
  const value = measuredLength(ctx, a) * (area ? perPt * perPt * numberOf(format('A')?.get('C'), 1) : perPt);
  const suffix = area ? textOf(format('A')?.get('U')) || `${unit}²` : unit;
  return {
    publicInfo: { ratio, unit, precision, value: Number(value.toPrecision(10)) },
    caption: `${formatNumber(value, precision)} ${suffix}`.trim(),
    suffix,
  };
}

function writeMeasure(ctx, dict, { ratio, unit, precision }) {
  const scale = finiteOr(ratio, 1);
  const u = unit ?? 'cm';
  const digits = clamp(Math.trunc(finiteOr(precision, 2)), 0, 4);
  if (!(scale > 0)) throw new AnnotError('Skala pengukuran harus lebih besar dari nol.');
  if (!MM_PER[u]) throw new AnnotError('Satuan ukur ini tidak dikenal. Pakai mm, cm, m, km, in, atau ft.');
  const { doc } = ctx;
  const number = (label, factor) => {
    const f = doc.newDictionary();
    f.put('Type', doc.newName('NumberFormat'));
    f.put('U', doc.newString(label));
    f.put('C', factor);
    f.put('F', doc.newName('D'));
    f.put('D', 10 ** digits);
    f.put('RT', doc.newString('.'));
    f.put('RD', doc.newString(','));
    return [f];
  };
  const m = doc.newDictionary();
  m.put('Type', doc.newName('Measure'));
  m.put('Subtype', doc.newName('RL'));
  m.put('R', doc.newString(`1 ${u} = ${formatScale(scale)} ${u}`));
  m.put('X', number(u, (scale * MM_PER_PT) / MM_PER[u] / ctx.unit));
  m.put('D', number(u, 1));
  m.put('A', number(`${u}²`, 1));
  m.put('PSPScale', doc.newString(`${scale}|${digits}`));
  dict.put('Measure', m);
}
const formatScale = (v) => v.toLocaleString('id-ID', { maximumFractionDigits: 6 });

/** Tulisan ukuran baru, tanpa membuang catatan yang ditambahkan pengguna di komentar yang sama. */
function refreshCaption(contents, before, after) {
  if (!contents.trim()) return after.caption;
  if (before && contents.includes(before.caption)) return contents.replace(before.caption, after.caption);
  const [first, ...rest] = contents.split(/\r\n|\r|\n/);
  if (/^[\d.,'"\s]+\S{0,8}(\s?\S{1,4})?$/.test(first)) return [after.caption, ...rest].join('\n');
  return `${after.caption}\n${contents}`;
}

// ============================================================================
// 4. MENGGAMBAR
// ============================================================================
/** Pencatat jalur gambar dalam koordinat visual (titik dari kiri-bawah) yang sekaligus menghitung batasnya. */
class Pen {
  constructor(lineWidth = 0) {
    this.ops = [];
    this.pad = lineWidth / 2;
    this.box = [Infinity, Infinity, -Infinity, -Infinity];
  }
  grow(x, y, pad = this.pad) {
    const b = this.box;
    b[0] = Math.min(b[0], x - pad);
    b[1] = Math.min(b[1], y - pad);
    b[2] = Math.max(b[2], x + pad);
    b[3] = Math.max(b[3], y + pad);
  }
  push(op) {
    if (op) this.ops.push(op);
    return this;
  }
  m(x, y) {
    this.grow(x, y);
    return this.push(`${num(x)} ${num(y)} m`);
  }
  l(x, y) {
    this.grow(x, y);
    return this.push(`${num(x)} ${num(y)} l`);
  }
  c(x1, y1, x2, y2, x, y) {
    this.grow(x1, y1);
    this.grow(x2, y2);
    this.grow(x, y);
    return this.push(`${[x1, y1, x2, y2, x, y].map(num).join(' ')} c`);
  }
  poly(points, close = false) {
    points.forEach(([x, y], i) => (i ? this.l(x, y) : this.m(x, y)));
    return close ? this.push('h') : this;
  }
  ellipse(x0, y0, x1, y1) {
    const [cx, cy, rx, ry] = [(x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2];
    const k = 0.5523;
    this.m(cx + rx, cy);
    this.c(cx + rx, cy + k * ry, cx + k * rx, cy + ry, cx, cy + ry);
    this.c(cx - k * rx, cy + ry, cx - rx, cy + k * ry, cx - rx, cy);
    this.c(cx - rx, cy - k * ry, cx - k * rx, cy - ry, cx, cy - ry);
    this.c(cx + k * rx, cy - ry, cx + rx, cy - k * ry, cx + rx, cy);
    return this.push('h');
  }
  roundRect(x0, y0, x1, y1, r) {
    const k = r * 0.4477;
    this.m(x0 + r, y0).l(x1 - r, y0).c(x1 - k, y0, x1, y0 + k, x1, y0 + r).l(x1, y1 - r).c(x1, y1 - k, x1 - k, y1, x1 - r, y1);
    return this.l(x0 + r, y1).c(x0 + k, y1, x0, y1 - k, x0, y1 - r).l(x0, y0 + r).c(x0, y0 + k, x0 + k, y0, x0 + r, y0).push('h');
  }
}
const rgb = (hex, op) => (hex ? `${core.hexToRgb01(hex).map(num).join(' ')} ${op}` : '');

/** Dokumen sementara untuk huruf dan gambar. MuPDF mengingat huruf/gambar per dokumen dan tetap memakai ingatannya
 *  walau objeknya sudah dibatalkan lewat undo, sehingga teks berikutnya tak terlihat. Disalin dari dokumen lain, hal itu
 *  tidak terjadi, dan huruf yang disematkan bisa dipangkas dulu. */
class Sketch {
  constructor(ctx) {
    this.ctx = ctx;
  }
  open() {
    if (this.tmp) return;
    this.tmp = new this.ctx.mupdf.PDFDocument();
    this.holder = this.tmp.newDictionary();
    this.painter = core.createTextPainter(this.ctx.mupdf, this.tmp);
  }
  text(string, style) {
    this.open();
    return this.painter.layout(string, style);
  }
  wrap(string, width, style) {
    this.open();
    return this.painter.wrap(string, width, style);
  }
  write(line, at) {
    return this.painter.ops(this.holder, line, at);
  }
  image(bytes) {
    this.open();
    let image = null;
    try {
      image = new this.ctx.mupdf.Image(bytes);
      const info = { width: image.getWidth(), height: image.getHeight(), name: core.addPageResource(this.tmp, this.holder, 'XObject', this.tmp.addImage(image), 'Im') };
      if (!(info.width > 0 && info.height > 0)) throw new Error('kosong');
      return info;
    } catch {
      throw new AnnotError('Gambar ini rusak atau formatnya tidak didukung. Pakai PNG atau JPG.', 'BAD_IMAGE');
    } finally {
      core.destroyQuietly(image);
    }
  }
  /** Resource yang dipakai, sudah berada di dokumen tujuan. */
  resources(ops) {
    const own = this.holder?.get('Resources');
    if (!isSet(own)) return this.ctx.doc.newDictionary();
    if (this.painter.usedEmbeddedFonts()) {
      this.tmp.insertPage(-1, this.tmp.addPage([0, 0, 1000, 1000], 0, own, ops));
      this.tmp.subsetFonts();
    }
    const map = this.ctx.doc.newGraftMap();
    try {
      return map.graftObject(own);
    } finally {
      core.destroyQuietly(map);
    }
  }
  close() {
    this.painter?.destroy();
    core.destroyQuietly(this.tmp);
    this.tmp = null;
  }
}

function formDict(ctx, bbox, matrix, resources) {
  const { doc } = ctx;
  const f = doc.newDictionary();
  f.put('Type', doc.newName('XObject'));
  f.put('Subtype', doc.newName('Form'));
  f.put('BBox', bbox);
  if (matrix) f.put('Matrix', matrix);
  f.put('Resources', resources);
  return f;
}
function transparencyGroup(ctx) {
  const g = ctx.doc.newDictionary();
  g.put('S', ctx.doc.newName('Transparency'));
  g.put('Type', ctx.doc.newName('Group'));
  return g;
}
function graphicsState(ctx, resources, opacity, blend) {
  const { doc } = ctx;
  const gs = doc.newDictionary();
  gs.put('Type', doc.newName('ExtGState'));
  gs.put('ca', opacity);
  gs.put('CA', opacity);
  if (blend) gs.put('BM', doc.newName(blend));
  const states = doc.newDictionary();
  states.put('GS0', gs);
  resources.put('ExtGState', states);
}

/** Bungkus formulir agar seluruh gambarnya tembus pandang sebagai satu kesatuan (tumpukan garis tidak menjadi lebih pekat). */
function fadedForm(ctx, inner, bbox, opacity, blend = null) {
  const { doc } = ctx;
  const holding = (ref) => {
    const r = doc.newDictionary();
    const x = doc.newDictionary();
    x.put('Fm0', ref);
    r.put('XObject', x);
    return r;
  };
  const middle = formDict(ctx, bbox, null, holding(inner));
  middle.put('Group', transparencyGroup(ctx));
  const outer = formDict(ctx, bbox, null, holding(doc.addStream('/Fm0 Do', middle)));
  graphicsState(ctx, outer.get('Resources'), opacity, blend);
  outer.put('PSPOpacity', opacity);
  return doc.addStream('/GS0 gs /Fm0 Do', outer);
}

const ARROW = /Arrow$/;
/** Bentuk di ujung garis. Mengembalikan titik tempat garisnya berhenti. */
function drawEnding(pen, style, [x, y], from, lw, fill) {
  const length = Math.hypot(x - from[0], y - from[1]);
  if (!style || style === 'None' || !(length > 0.01)) return [x, y];
  const [ux, uy] = [(x - from[0]) / length, (y - from[1]) / length];
  const size = 4 + 4.5 * lw;
  const at = (along, side) => [x + ux * along - uy * side, y + uy * along + ux * side];
  const paint = fill ? 'B' : 'S';
  if (ARROW.test(style)) {
    const wing = size * 0.42;
    if (style.startsWith('R')) {
      pen.poly([at(0, wing), at(-size, 0), at(0, -wing)], style === 'RClosedArrow').push(style === 'RClosedArrow' ? paint : 'S');
      return at(-size, 0);
    }
    const back = -lw * 1.25; // ujung runcing sambungan garis jatuh tepat di titiknya
    pen.poly([at(back - size, wing), at(back, 0), at(back - size, -wing)], style === 'ClosedArrow').push(style === 'ClosedArrow' ? paint : 'S');
    return style === 'ClosedArrow' ? at(back - size, 0) : at(back, 0);
  }
  const half = size / 2;
  if (style === 'Butt') pen.poly([at(0, half), at(0, -half)]).push('S');
  else if (style === 'Slash') pen.poly([at(half * 0.5, half * 0.87), at(-half * 0.5, -half * 0.87)]).push('S');
  else if (style === 'Circle') pen.ellipse(x - half, y - half, x + half, y + half).push(paint);
  else if (style === 'Square') pen.poly([at(half, half), at(half, -half), at(-half, -half), at(-half, half)], true).push(paint);
  else if (style === 'Diamond') pen.poly([at(half, 0), at(0, -half), at(-half, 0), at(0, half)], true).push(paint);
  else return [x, y];
  return fill || style === 'Butt' || style === 'Slash' ? [x, y] : at(-half, 0);
}

/** Garis awan: busur-busur keluar di sepanjang segi banyak tertutup. */
function cloudPath(pen, input, radius) {
  let points = input.filter(([x, y], i) => Math.hypot(x - input[(i + 1) % input.length][0], y - input[(i + 1) % input.length][1]) > 0.01);
  if (points.length < 3) return pen.poly(input, true);
  const area = points.reduce((s, [x, y], i) => s + x * points[(i + 1) % points.length][1] - points[(i + 1) % points.length][0] * y, 0);
  if (area < 0) points = points.reverse();
  const centers = [];
  points.forEach(([x, y], i) => {
    const [bx, by] = points[(i + 1) % points.length];
    const n = Math.min(400, Math.max(1, Math.ceil(Math.hypot(bx - x, by - y) / (radius * 1.6))));
    for (let k = 0; k < n; k++) centers.push([x + ((bx - x) * k) / n, y + ((by - y) * k) / n]);
  });
  const meets = centers.map(([x, y], i) => {
    const [bx, by] = centers[(i + 1) % centers.length];
    const d = Math.hypot(bx - x, by - y) || 1;
    const h = Math.sqrt(Math.max(0, radius * radius - (d * d) / 4));
    return [(x + bx) / 2 + ((by - y) / d) * h, (y + by) / 2 - ((bx - x) / d) * h];
  });
  const start = meets[meets.length - 1];
  pen.m(start[0], start[1]);
  centers.forEach(([cx, cy], i) => {
    const from = meets[(i + meets.length - 1) % meets.length];
    const to = meets[i];
    const a0 = Math.atan2(from[1] - cy, from[0] - cx);
    let sweep = Math.atan2(to[1] - cy, to[0] - cx) - a0;
    while (sweep < 0) sweep += Math.PI * 2;
    if (sweep > Math.PI * 1.9) {
      pen.l(to[0], to[1]); // sudut ke dalam: busurnya tertutup tetangganya
      return;
    }
    const parts = Math.max(1, Math.ceil(sweep / (Math.PI / 2)));
    const step = sweep / parts;
    const k = (4 / 3) * Math.tan(step / 4) * radius;
    for (let p = 0; p < parts; p++) {
      const [a, b] = [a0 + p * step, a0 + (p + 1) * step];
      pen.c(cx + radius * Math.cos(a) - k * Math.sin(a), cy + radius * Math.sin(a) + k * Math.cos(a), cx + radius * Math.cos(b) + k * Math.sin(b), cy + radius * Math.sin(b) - k * Math.cos(b), cx + radius * Math.cos(b), cy + radius * Math.sin(b));
    }
  });
  return pen.push('h');
}

/** Tulisan di atas bentuk, dengan latar putih tipis supaya terbaca di atas gambar. */
function drawCaption(pen, sketch, text, [x, y], color, { angle = 0, lift = 0 } = {}) {
  const size = 9;
  const line = sketch.text(text.split(/\r\n|\r|\n/)[0], { family: 'Helvetica', size });
  if (!line.width) return;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const at = (dx, dy) => [x + dx * cos - dy * sin, y + dx * sin + dy * cos];
  const [w, h] = [line.width / 2 + 2, size * 1.2];
  const base = lift ? lift : -h / 2;
  const corners = [at(-w, base), at(w, base), at(w, base + h), at(-w, base + h)];
  corners.forEach(([cx, cy]) => pen.grow(cx, cy, 0));
  pen.push('q 1 1 1 rg').push(`${corners.map(([cx, cy], i) => `${num(cx)} ${num(cy)} ${i ? 'l' : 'm'}`).join(' ')} h f Q`);
  const [tx, ty] = at(-line.width / 2, base + size * 0.26);
  pen.push(sketch.write(line, { x: tx, y: ty, color: color || '#000000', angleDeg: (angle * 180) / Math.PI }));
}

const boxVisual = (ctx, a) => [a.xNorm * ctx.width, ctx.height - (a.yNorm + a.hNorm) * ctx.height, (a.xNorm + a.wNorm) * ctx.width, ctx.height - a.yNorm * ctx.height];
const dashOps = (a, keys, ctx) => {
  if (a.borderStyle !== 'dashed') return '[] 0 d';
  const own = borderOf(keys).dash || [3];
  return `[${own.map((d) => num(d / ctx.unit)).join(' ')}] 0 d`;
};
const paintOp = (fill, stroke, close = '') => (fill && stroke ? `${close}B` : fill ? 'f' : stroke ? `${close}S` : 'n');

function drawShape(ctx, a, e, sketch) {
  const lw = a.color ? a.borderWidth : 0;
  const pen = new Pen(lw);
  pen.push(rgb(a.color, 'RG')).push(rgb(a.interiorColor, 'rg')).push(`${num(lw)} w 1 j 1 J ${dashOps(a, e.keys, ctx)}`);
  const op = paintOp(a.interiorColor, lw > 0);
  const result = { pen };
  if (a.vertices || a.line) {
    const points = (a.line ? pairs(a.line) : a.vertices).map(ctx.toVisual);
    const closed = e.subtype === 'Polygon';
    if (closed) {
      if (a.type === 'cloud') cloudPath(pen, points, cloudRadius(e, hull(points)));
      else pen.poly(points, true);
      pen.push(op);
    } else {
      pen.push('0 J 0 j');
      drawOpenLine(ctx, a, e, pen, points, lw);
    }
    const caption = a.type.startsWith('measure-') || (solid(e.keys.Cap)?.isBoolean() && solid(e.keys.Cap).asBoolean()) ? a.contents.trim() : '';
    if (caption) {
      if (closed) drawCaption(pen, sketch, caption, insidePoint(points), a.color);
      else if (a.line) {
        const [p, q] = leaderPoints(ctx, e, points);
        let angle = Math.atan2(q[1] - p[1], q[0] - p[0]);
        if (angle > Math.PI / 2 + 0.001) angle -= Math.PI;
        else if (angle <= -Math.PI / 2 + 0.001) angle += Math.PI;
        drawCaption(pen, sketch, caption, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], a.color, { angle, lift: lw / 2 + 1.5 });
      } else drawCaption(pen, sketch, caption, middleOf(points), a.color);
    }
    return result;
  }
  const [x0, y0, x1, y1] = boxVisual(ctx, a);
  let inset = Math.min(lw / 2, (x1 - x0) / 2, (y1 - y0) / 2);
  if (a.type === 'cloud') {
    const r = cloudRadius(e, [x0, y0, x1, y1]);
    inset += r;
    result.inset = inset;
    const b = [x0 + inset, y0 + inset, x1 - inset, y1 - inset];
    const ring = e.subtype === 'Circle' ? Array.from({ length: 24 }, (_, i) => [(b[0] + b[2]) / 2 + ((b[2] - b[0]) / 2) * Math.cos((i * Math.PI) / 12), (b[1] + b[3]) / 2 + ((b[3] - b[1]) / 2) * Math.sin((i * Math.PI) / 12)]) : [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
    cloudPath(pen, ring, r);
  } else if (e.subtype === 'Circle') pen.ellipse(x0 + inset, y0 + inset, x1 - inset, y1 - inset);
  else pen.push('0 j').poly([[x0 + inset, y0 + inset], [x1 - inset, y0 + inset], [x1 - inset, y1 - inset], [x0 + inset, y1 - inset]], true);
  pen.push(op);
  pen.box = [x0, y0, x1, y1];
  return result;
}

function cloudRadius(e, [x0, y0, x1, y1]) {
  const intensity = clamp(numberOf(dictOf(e.keys.BE)?.get('I'), 1), 0.5, 3);
  return clamp(3 + 3 * intensity, 1, Math.max(1, Math.min(x1 - x0, y1 - y0) / 5));
}

/** Ujung garis yang digambar; garis ukur buatan aplikasi lain bisa digeser dari titik ukurnya (/LL, /LLO). */
function leaderPoints(ctx, e, [p, q]) {
  const ll = numberOf(e.keys.LL, 0) / ctx.unit;
  if (!ll || e.subtype !== 'Line') return [p, q];
  const d = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
  const shift = ll + Math.sign(ll) * (numberOf(e.keys.LLO, 0) / ctx.unit);
  const n = [-(q[1] - p[1]) / d, (q[0] - p[0]) / d];
  return [p, q].map(([x, y]) => [x + n[0] * shift, y + n[1] * shift]);
}

function drawOpenLine(ctx, a, e, pen, points, lw) {
  const fill = a.interiorColor;
  const list = e.subtype === 'Line' ? leaderPoints(ctx, e, points) : points.slice();
  if (e.subtype === 'Line' && numberOf(e.keys.LL, 0)) {
    const extend = numberOf(e.keys.LLE, 0) / ctx.unit;
    points.forEach((p, i) => {
      const d = Math.hypot(list[i][0] - p[0], list[i][1] - p[1]) || 1;
      const k = 1 + extend / d;
      pen.poly([p, [p[0] + (list[i][0] - p[0]) * k, p[1] + (list[i][1] - p[1]) * k]]).push('S');
    });
  }
  const last = list.length - 1;
  const [start, end] = a.lineEndings || ['None', 'None'];
  pen.push('[] 0 d');
  const from = drawEnding(pen, start, list[0], list[1], lw, fill);
  const to = drawEnding(pen, end, list[last], list[last - 1], lw, fill);
  list[0] = from;
  list[last] = to;
  pen.push(`${dashOps(a, e.keys, ctx)}${list.length > 2 ? ' 1 j' : ''}${start === 'None' && end === 'None' && a.type !== 'measure-distance' ? ' 1 J' : ''}`);
  pen.poly(list).push(lw > 0 ? 'S' : 'n');
}

function middleOf(points) {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
  let left = lengths.reduce((a, b) => a + b, 0) / 2;
  for (let i = 0; i < lengths.length; i++) {
    if (left <= lengths[i]) {
      const t = lengths[i] ? left / lengths[i] : 0;
      return [points[i][0] + (points[i + 1][0] - points[i][0]) * t, points[i][1] + (points[i + 1][1] - points[i][1]) * t];
    }
    left -= lengths[i];
  }
  return points[0];
}

/** Titik yang pasti berada di dalam bidang, juga untuk bidang berlekuk. */
function insidePoint(points) {
  let [sum, cx, cy] = [0, 0, 0];
  points.forEach(([x, y], i) => {
    const [bx, by] = points[(i + 1) % points.length];
    const f = x * by - bx * y;
    sum += f;
    cx += (x + bx) * f;
    cy += (y + by) * f;
  });
  const b = hull(points);
  if (Math.abs(sum) < 1e-6) return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  const [x, y] = [cx / (3 * sum), cy / (3 * sum)];
  const cuts = [];
  points.forEach(([ax, ay], i) => {
    const [bx, by] = points[(i + 1) % points.length];
    if (ay > y !== by > y) cuts.push(ax + ((y - ay) / (by - ay)) * (bx - ax));
  });
  cuts.sort((p, q) => p - q);
  let best = null;
  for (let i = 0; i + 1 < cuts.length; i += 2) {
    if (x >= cuts[i] && x <= cuts[i + 1]) return [x, y];
    if (!best || cuts[i + 1] - cuts[i] > best[1] - best[0]) best = [cuts[i], cuts[i + 1]];
  }
  return best ? [(best[0] + best[1]) / 2, y] : [x, y];
}

function drawInk(ctx, a, e) {
  const pen = new Pen(a.borderWidth);
  pen.push(rgb(a.color || '#000000', 'RG')).push(`${num(a.borderWidth)} w 1 j 1 J ${dashOps(a, e.keys, ctx)}`);
  for (const stroke of a.inkList) {
    const points = stroke.map(ctx.toVisual);
    pen.poly(points.length > 1 ? points : [points[0], points[0]]);
  }
  pen.push(a.borderWidth > 0 ? 'S' : 'n');
  return { pen, single: true };
}

function drawMarkup(ctx, a) {
  const pen = new Pen(0);
  const color = a.color || '#000000';
  const quads = a.quads.map((q) => pairs(q).map(ctx.toVisual));
  quads.flat().forEach(([x, y]) => pen.grow(x, y));
  const mix = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
  if (a.type === 'highlight') {
    pen.push(rgb(color, 'rg'));
    for (const [ul, ur, ll, lr] of quads) pen.poly([ll, lr, ur, ul], true);
    return { pen: pen.push('f'), single: true, blend: 'Multiply' };
  }
  pen.push(rgb(color, 'RG')).push('0 J 1 j');
  for (const [ul, ur, ll, lr] of quads) {
    const height = Math.hypot(ul[0] - ll[0], ul[1] - ll[1]);
    const width = Math.hypot(lr[0] - ll[0], lr[1] - ll[1]);
    const thick = clamp(height * 0.06, 0.5, 3);
    pen.push(`${num(thick)} w`);
    if (a.type !== 'squiggly') {
      const t = a.type === 'underline' ? Math.min(0.5, 0.06 + thick / 2 / (height || 1)) : 0.42;
      pen.poly([mix(ll, ul, t), mix(lr, ur, t)]).push('S');
      continue;
    }
    const wave = clamp(height * 0.12, 1, 4);
    const steps = clamp(Math.round(width / wave), 2, 2000);
    const points = Array.from({ length: steps + 1 }, (_, i) => mix(mix(ll, lr, i / steps), mix(ul, ur, i / steps), ((i % 2 ? wave : 0) + thick / 2) / (height || 1)));
    pen.poly(points).push('S');
  }
  return { pen };
}

function textLines(sketch, a, widthPt) {
  const style = { family: a.fontName, bold: a.bold, italic: a.italic, size: a.fontSize };
  return a.contents ? sketch.wrap(a.contents, Math.max(1, widthPt), style).map((t) => sketch.text(t, style)) : [];
}
const textPad = (a) => Math.max(TEXT_PAD, a.color ? a.borderWidth + 1 : 0);

function drawText(ctx, a, e, sketch) {
  const lw = a.color ? a.borderWidth : 0;
  const [x0, y0, x1, y1] = boxVisual(ctx, a);
  const pen = new Pen(lw);
  pen.push(rgb(a.color, 'RG')).push(`${num(lw)} w 0 J 0 j [] 0 d`);
  if (a.type === 'callout' && a.calloutLine?.length > 1 && lw > 0) {
    const points = a.calloutLine.map(ctx.toVisual);
    pen.push(rgb(a.color, 'rg'));
    points[0] = drawEnding(pen, a.lineEndings[0], points[0], points[1], lw, true);
    pen.poly(points).push('S');
  }
  const inset = lw / 2;
  pen.push(rgb(a.interiorColor, 'rg')).push(dashOps(a, e.keys, ctx));
  pen.poly([[x0 + inset, y0 + inset], [x1 - inset, y0 + inset], [x1 - inset, y1 - inset], [x0 + inset, y1 - inset]], true).push(paintOp(a.interiorColor, lw > 0));
  pen.grow(x0, y0, 0);
  pen.grow(x1, y1, 0);
  const pad = textPad(a);
  const lines = textLines(sketch, a, x1 - x0 - pad * 2);
  if (lines.length) {
    pen.push(`q ${num(x0 + lw)} ${num(y0 + lw)} ${num(Math.max(0, x1 - x0 - lw * 2))} ${num(Math.max(0, y1 - y0 - lw * 2))} re W n`);
    lines.forEach((line, i) => {
      const free = x1 - x0 - pad * 2 - line.width;
      const x = x0 + pad + (a.align === 'center' ? free / 2 : a.align === 'right' ? free : 0);
      pen.push(sketch.write(line, { x, y: y1 - pad - a.fontSize * (LINE_HEIGHT * i + BASELINE), color: a.textColor }));
    });
    pen.push('Q');
  }
  return { pen, inner: [x0, y0, x1, y1] };
}

/** Tinggi (0..1) yang dibutuhkan agar semua baris teks terlihat. */
function neededTextHeight(ctx, a) {
  const sketch = new Sketch(ctx);
  try {
    const pad = textPad(a);
    return (textLines(sketch, a, a.wNorm * ctx.width - pad * 2).length * a.fontSize * LINE_HEIGHT + pad * 2) / ctx.height;
  } finally {
    sketch.close();
  }
}

function drawIcon(ctx, a) {
  const [x0, y0, x1, y1] = boxVisual(ctx, a);
  const size = Math.min(x1 - x0, y1 - y0);
  const color = a.color || '#facc15';
  const pen = new Pen(0);
  const s = (v) => v * size;
  const at = (x, y) => [(x0 + x1) / 2 + s(x - 0.5), (y0 + y1) / 2 + s(y - 0.5)];
  const path_ = (points, close) => pen.poly(points.map(([x, y]) => at(x, y)), close);
  pen.push('1 J 1 j [] 0 d');
  if (a.type === 'attachment') {
    pen.push(rgb(color, 'RG')).push(`${num(s(0.09))} w`);
    const c = (...v) => pen.c(...at(v[0], v[1]), ...at(v[2], v[3]), ...at(v[4], v[5]));
    pen.m(...at(0.7, 0.72)).l(...at(0.7, 0.28));
    c(0.7, -0.02, 0.28, -0.02, 0.28, 0.28);
    pen.l(...at(0.28, 0.74));
    c(0.28, 1.0, 0.6, 1.0, 0.6, 0.74);
    pen.l(...at(0.6, 0.32));
    c(0.6, 0.17, 0.4, 0.17, 0.4, 0.32);
    pen.l(...at(0.4, 0.66)).push('S');
  } else if (a.type === 'caret') {
    const [cx, w, h] = [(x0 + x1) / 2, x1 - x0, y1 - y0];
    pen.push(rgb(color, 'rg')).m(x0, y0).c(x0 + w * 0.3, y0, cx, y0 + h * 0.4, cx, y1).c(cx, y0 + h * 0.4, x1 - w * 0.3, y0, x1, y0).push('h f');
  } else {
    const dark = '#3f3f46';
    pen.push(rgb(color, 'rg')).push(rgb(dark, 'RG')).push(`${num(s(0.05))} w`);
    const lines = (list) => list.forEach((l) => path_(l, false).push('S'));
    if (/^Check/.test(a.icon)) pen.push(rgb(color, 'RG')).push(`${num(s(0.16))} w`), lines([[[0.14, 0.48], [0.4, 0.2], [0.86, 0.82]]]);
    else if (/^Cross/.test(a.icon)) pen.push(rgb(color, 'RG')).push(`${num(s(0.16))} w`), lines([[[0.18, 0.18], [0.82, 0.82]], [[0.18, 0.82], [0.82, 0.18]]]);
    else if (a.icon === 'Comment') {
      path_([[0.06, 0.92], [0.94, 0.92], [0.94, 0.3], [0.5, 0.3], [0.28, 0.08], [0.28, 0.3], [0.06, 0.3]], true).push('B');
      lines([[[0.22, 0.73], [0.78, 0.73]], [[0.22, 0.5], [0.62, 0.5]]]);
    } else {
      path_([[0.12, 0.95], [0.88, 0.95], [0.88, 0.28], [0.65, 0.05], [0.12, 0.05]], true).push('B');
      lines([[[0.65, 0.05], [0.65, 0.28], [0.88, 0.28]], [[0.28, 0.76], [0.72, 0.76]], [[0.28, 0.58], [0.72, 0.58]], [[0.28, 0.4], [0.52, 0.4]]]);
    }
  }
  pen.box = [x0, y0, x1, y1];
  return { pen };
}

/** Stempel karet dari keterangan yang disimpan di kamusnya, supaya warnanya masih bisa diganti nanti. */
function drawStamp(ctx, a, e, sketch) {
  const own = dictOf(e.keys.PSPStamp);
  if (!own) return null;
  const color = a.color || '#dc2626';
  const label = textOf(own.get('Label')).toUpperCase();
  const sublabel = textOf(own.get('Sublabel'));
  const [x0, y0, x1, y1] = boxVisual(ctx, a);
  const [w, h] = [x1 - x0, y1 - y0];
  const lw = clamp(h * 0.05, 0.75, 4);
  const pen = new Pen(lw);
  pen.push(rgb(color, 'RG')).push(`${num(lw)} w 1 j [] 0 d`);
  pen.roundRect(x0 + lw / 2, y0 + lw / 2, x1 - lw / 2, y1 - lw / 2, Math.min(h * 0.16, w / 4)).push('S');
  const fit = (text, bold, height) => {
    const unitWidth = sketch.text(text, { bold, size: 100 }).width / 100 || 1;
    return Math.min(height, (w - lw * 2 - Math.min(16, w * 0.12)) / unitWidth);
  };
  const center = (text, bold, size, baseline) => {
    const line = sketch.text(text, { bold, size });
    pen.push(sketch.write(line, { x: (x0 + x1 - line.width) / 2, y: baseline, color }));
  };
  if (sublabel) {
    const big = fit(label, true, h * 0.46);
    const small = fit(sublabel, false, Math.min(h * 0.19, big * 0.75));
    const total = big * 0.72 + h * 0.13 + small * 0.72;
    const bottom = y0 + (h - total) / 2;
    center(label, true, big, bottom + small * 0.72 + h * 0.13);
    center(sublabel, false, small, bottom);
  } else {
    const big = fit(label, true, h * 0.62);
    center(label, true, big, y0 + (h - big * 0.72) / 2);
  }
  pen.box = [x0, y0, x1, y1];
  return { pen };
}

/** Orientasi EXIF (1-8) foto JPEG. */
function jpegOrientation(bytes) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) return 1;
  for (let p = 2; p + 4 < bytes.length && bytes[p] === 0xff; ) {
    const marker = bytes[p + 1];
    const size = bytes.readUInt16BE(p + 2);
    if (marker === 0xda || size < 2) return 1;
    if (marker === 0xe1 && bytes.toString('latin1', p + 4, p + 10) === 'Exif\0\0') {
      const tiff = bytes.subarray(p + 10, p + 2 + size);
      const little = tiff.toString('latin1', 0, 2) === 'II';
      const u16 = (o) => (o + 2 <= tiff.length ? (little ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o)) : 0);
      const ifd = tiff.length >= 8 ? (little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)) : 0;
      for (let i = 0; ifd && i < u16(ifd); i++) if (u16(ifd + 2 + i * 12) === 0x0112) return clamp(u16(ifd + 10 + i * 12), 1, 8);
      return 1;
    }
    p += 2 + size;
  }
  return 1;
}
const EXIF_MATRIX = [null, null, '-1 0 0 1 1 0', '-1 0 0 -1 1 1', '1 0 0 -1 0 1', '0 -1 -1 0 1 1', '0 -1 1 0 0 1', '0 1 1 0 0 0', '0 1 -1 0 1 0'];

function drawImage(ctx, a, dataUrl, sketch) {
  const data = core.decodeDataUrl(dataUrl);
  if (!data) throw new AnnotError('Gambar ini tidak bisa dibaca. Pakai PNG atau JPG.', 'BAD_IMAGE');
  const { name } = sketch.image(data.bytes);
  const [x0, y0, x1, y1] = boxVisual(ctx, a);
  const turn = EXIF_MATRIX[jpegOrientation(data.bytes)];
  const pen = new Pen(0);
  pen.push(`${num(x1 - x0)} 0 0 ${num(y1 - y0)} ${num(x0)} ${num(y0)} cm${turn ? ` ${turn} cm` : ''} /${name} Do`);
  pen.box = [x0, y0, x1, y1];
  return { pen };
}

const DRAW = {
  Highlight: drawMarkup,
  Underline: drawMarkup,
  StrikeOut: drawMarkup,
  Squiggly: drawMarkup,
  Text: drawIcon,
  FileAttachment: drawIcon,
  Caret: drawIcon,
  FreeText: drawText,
  Ink: drawInk,
  Line: drawShape,
  Square: drawShape,
  Circle: drawShape,
  Polygon: drawShape,
  PolyLine: drawShape,
  Stamp: drawStamp,
};
/** Bisa digambar ulang dari kuncinya? Stempel program lain dan bentuk yang geometrinya hilang tidak bisa. */
function canDraw(a, e) {
  if (!DRAW[e.subtype]) return false;
  if (e.subtype === 'Stamp') return Boolean(dictOf(e.keys.PSPStamp));
  if (a.quads) return a.quads.length > 0;
  if (a.inkList) return a.inkList.length > 0;
  if (e.subtype === 'Line') return Boolean(a.line);
  if (e.subtype === 'Polygon' || e.subtype === 'PolyLine') return Boolean(a.vertices);
  return a.wNorm > 0 && a.hNorm > 0;
}

/** Gambar ulang tampilan dari isi kamus, lalu tulis /AP, /Rect, dan /RD. */
function redraw(ctx, e, draw = DRAW[e.subtype]) {
  const { doc } = ctx;
  e.keys = keysOf(e.dict);
  const a = readAnnot(ctx, e);
  const sketch = new Sketch(ctx);
  try {
    const art = draw(ctx, a, e, sketch);
    const bbox = art.pen.box;
    if (!bbox.every(Number.isFinite)) throw new AnnotError('Posisi komentar ini tidak bisa dihitung.');
    const faded = a.opacity < 1 || art.blend;
    const upright = staysUpright(e);
    const matrix = upright ? null : ctx.toUser;
    let ops = art.pen.ops.join('\n');
    if (upright) {
      // MuPDF memutar isi yang tegak terhadap titik nol formulirnya, jadi kotaknya harus mulai dari nol tanpa /Matrix.
      const u = ctx.unit;
      ops = `${num(u)} 0 0 ${num(u)} ${num(-bbox[0] * u)} ${num(-bbox[1] * u)} cm\n${ops}`;
      bbox.splice(0, 4, 0, 0, (bbox[2] - bbox[0]) * u, (bbox[3] - bbox[1]) * u);
    }
    const resources = sketch.resources(ops);
    let stream;
    if (!faded || art.single) {
      if (faded) {
        graphicsState(ctx, resources, a.opacity, art.blend);
        ops = `/GS0 gs\n${ops}`;
      }
      stream = doc.addStream(`q\n${ops}\nQ`, formDict(ctx, bbox, matrix, resources));
    } else {
      const inner = doc.addStream(`q\n${ops}\nQ`, formDict(ctx, bbox, matrix, resources));
      stream = fadedForm(ctx, inner, matrix ? mapRect(matrix, bbox) : bbox, a.opacity, art.blend);
    }
    const ap = doc.newDictionary();
    ap.put('N', stream);
    e.dict.put('AP', ap);
    e.dict.delete('AS');
    const outer = upright ? boxToPage(ctx, e, a) : mapRect(ctx.toUser, bbox);
    e.dict.put('Rect', outer);
    const inner = !upright && (art.inner || (art.inset && [bbox[0] + art.inset, bbox[1] + art.inset, bbox[2] - art.inset, bbox[3] - art.inset]));
    const i = inner && mapRect(ctx.toUser, inner);
    const rd = i && [i[0] - outer[0], i[1] - outer[1], outer[2] - i[2], outer[3] - i[3]].map((v) => Math.max(0, Math.round(v * 1e4) / 1e4));
    if (rd && rd.some((v) => v > 0)) e.dict.put('RD', rd);
    else e.dict.delete('RD');
  } finally {
    sketch.close();
  }
}

/** Gambar yang sedang dipakai: aliran /AP /N, atau keadaan yang dipilih /AS. */
function normalAppearance(dict) {
  const n = dict.get('AP', 'N');
  if (!isSet(n)) return null;
  if (n.isStream()) return n;
  const state = n.isDictionary() ? n.get(nameOf(dict.get('AS')) || 'Off') : null;
  return isSet(state) && state.isStream() ? state : null;
}

function formHull(stream) {
  const b = numbersOf(stream.get('BBox'));
  const m = numbersOf(stream.get('Matrix'));
  if (!b || b.length < 4) return null;
  return mapRect(m?.length === 6 ? m : [1, 0, 0, 1, 0, 0], b);
}

/** Kepekatan stempel/gambar yang tampilannya tidak boleh digambar ulang: bungkus tampilan aslinya. */
function fadeAppearance(ctx, dict, opacity, before) {
  const now = normalAppearance(dict);
  if (!now) return;
  const wrapped = isSet(now.get('PSPOpacity'));
  const base = wrapped ? now.get('Resources', 'XObject', 'Fm0').get('Resources', 'XObject', 'Fm0') : now;
  const factor = Math.min(1, wrapped || !(before > 0) ? opacity : opacity / before);
  const box = formHull(base);
  if (!box) return;
  const ap = ctx.doc.newDictionary();
  ap.put('N', factor < 1 ? fadedForm(ctx, base, box, factor) : base);
  dict.put('AP', ap);
  dict.delete('AS');
}

// ============================================================================
// 5. MENULIS KUNCI
// ============================================================================
const hexColor = (value, what) => {
  if (!/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(value))) throw new AnnotError(`${what} tidak dikenal.`);
  return core.hexToRgb01(value);
};
const putText = (ctx, dict, key, value) => {
  const text = String(value ?? '');
  if (text || key === 'Contents') dict.put(key, ctx.doc.newString(text));
  else dict.delete(key);
};
const putDate = (ctx, dict, key, value) => {
  if (value && !Number.isNaN(+new Date(value))) dict.put(key, ctx.doc.newString(core.pdfDate(value)));
};

function writeColors(ctx, e, patch) {
  const { dict, subtype } = e;
  const target = subtype === 'FreeText' ? { interiorColor: 'C' } : { color: 'C', interiorColor: 'IC' };
  for (const [field, key] of Object.entries(target)) {
    if (patch[field] === undefined) continue;
    if (patch[field] === null) dict.delete(key);
    else dict.put(key, hexColor(patch[field], 'Warna'));
  }
}

function writeBorder(ctx, e, { width, style }) {
  const { doc } = ctx;
  const { dict } = e;
  const now = borderOf(keysOf(dict));
  const w = width === undefined ? now.width : Math.max(0, finiteOr(width, 1)) * ctx.unit;
  const bs = doc.newDictionary();
  const dashed = style ? style === 'dashed' : Boolean(now.dash);
  bs.put('Type', doc.newName('Border'));
  bs.put('W', w);
  bs.put('S', doc.newName(dashed ? 'D' : 'S'));
  if (dashed) bs.put('D', now.dash || [Math.max(3 * ctx.unit, w * 3), Math.max(2 * ctx.unit, w * 2)]);
  dict.put('BS', bs);
  dict.delete('Border');
  if (!style) return;
  if (style === 'cloudy') {
    if (!['Square', 'Circle', 'Polygon'].includes(e.subtype)) throw new AnnotError('Garis awan hanya bisa dipakai untuk kotak, elips, dan poligon.');
    const be = doc.newDictionary();
    be.put('S', doc.newName('C'));
    be.put('I', 1);
    dict.put('BE', be);
    if (e.subtype === 'Polygon' && !isSet(dict.get('IT'))) dict.put('IT', doc.newName('PolygonCloud'));
  } else if (isSet(dict.get('BE'))) {
    dict.delete('BE');
    if (nameOf(dict.get('IT')) === 'PolygonCloud') dict.delete('IT');
  }
}

/** /DA dan /DS (gaya Acrobat) untuk kotak teks. */
function writeTextStyle(ctx, dict, s) {
  const { doc, unit } = ctx;
  const size = num(s.fontSize * unit);
  const border = s.borderColor ? `${core.hexToRgb01(s.borderColor).map(num).join(' ')} RG ` : '';
  const base = /times|serif/i.test(s.fontName) && !/sans/i.test(s.fontName) ? 'TiRo' : /cour|mono|consol/i.test(s.fontName) ? 'Cour' : s.bold ? 'HeBo' : 'Helv';
  dict.put('DA', doc.newString(`${border}${core.hexToRgb01(s.textColor).map(num).join(' ')} rg /${base} ${size} Tf`));
  const font = `${s.bold ? 'bold ' : ''}${s.italic ? 'italic ' : ''}${s.fontName.replace(/[;:"']/g, '')},sans-serif ${size}pt`;
  dict.put('DS', doc.newString(`font: ${font}; text-align:${s.align}; color:${core.rgb01ToHex(core.hexToRgb01(s.textColor)).toUpperCase()}`));
  dict.put('Q', { left: 0, center: 1, right: 2 }[s.align] ?? 0);
}

const pointOf = (p) => {
  const [x, y] = Array.isArray(p) ? p : [p?.x, p?.y];
  const point = [finiteOr(x, NaN), finiteOr(y, NaN)];
  if (point.some(Number.isNaN)) throw new AnnotError('Posisi komentar tidak lengkap.');
  return point;
};
function pointsToPage(ctx, points, least, what) {
  if (!Array.isArray(points) || points.length < least) throw new AnnotError(`${what} membutuhkan paling sedikit ${least} titik.`);
  return points.map(pointOf).flatMap(([x, y]) => ctx.toPage(x, y));
}
const boxFrom = (spec, fallback = null) => {
  const box = {};
  for (const key of ['xNorm', 'yNorm', 'wNorm', 'hNorm']) {
    box[key] = finiteOr(spec[key], fallback ? fallback[key] : NaN);
    if (Number.isNaN(box[key])) throw new AnnotError('Posisi atau ukuran komentar tidak lengkap.');
  }
  return box;
};

function writeEndings(ctx, dict, subtype, endings) {
  const pair = [0, 1].map((i) => endings?.[i] || 'None');
  if (pair.some((n) => !LINE_ENDINGS.includes(n))) throw new AnnotError('Bentuk ujung garis tidak dikenal.');
  dict.put('LE', subtype === 'FreeText' ? ctx.doc.newName(pair[0]) : pair.map((n) => ctx.doc.newName(n)));
}

function writeGeometry(ctx, e, g) {
  const { dict } = e;
  const { doc } = ctx;
  if (g.quads) {
    if (!g.quads.length || g.quads.some((q) => !Array.isArray(q) || q.length < 8)) throw new AnnotError('Pilih teks yang akan ditandai.');
    dict.put('QuadPoints', g.quads.flatMap((q) => pairs(q.slice(0, 8)).map(pointOf).flatMap(([x, y]) => ctx.toPage(x, y))));
  }
  if (g.inkList) {
    const strokes = g.inkList.filter((s) => Array.isArray(s) && s.length);
    if (!strokes.length) throw new AnnotError('Goresan pena masih kosong.');
    const list = doc.newArray();
    strokes.forEach((s) => list.push(pointsToPage(ctx, s, 1, 'Goresan')));
    dict.put('InkList', list);
  }
  if (g.line) dict.put('L', pointsToPage(ctx, pairs(g.line), 2, 'Garis').slice(0, 4));
  if (g.vertices) dict.put('Vertices', pointsToPage(ctx, g.vertices, e.subtype === 'Polygon' ? 3 : 2, e.subtype === 'Polygon' ? 'Poligon' : 'Garis bersambung'));
  if (g.calloutLine) dict.put('CL', pointsToPage(ctx, g.calloutLine, 2, 'Garis penunjuk').slice(0, 6));
}

/** Titik sambung garis penunjuk di sisi kotak teks yang menghadap ujung panah (sama seperti di pembaca). */
function calloutAnchor(box, tip) {
  const right = box.xNorm + box.wNorm;
  if (tip[0] < box.xNorm) return [box.xNorm, box.yNorm + box.hNorm / 2];
  if (tip[0] > right) return [right, box.yNorm + box.hNorm / 2];
  return [box.xNorm + box.wNorm / 2, tip[1] < box.yNorm ? box.yNorm : box.yNorm + box.hNorm];
}

// ============================================================================
// 6. MEMBUAT
// ============================================================================
function appendAnnot(ctx, dict) {
  const { doc, pageObj } = ctx;
  let list = annotArray(ctx);
  if (!list) {
    const broken = solid(pageObj.get('Annots'));
    pageObj.put('Annots', doc.newArray());
    list = annotArray(ctx);
    if (broken?.isDictionary() && nameOf(broken.get('Subtype'))) list.push(pageObj.get('Annots').isIndirect() ? broken : doc.addObject(broken)); // satu komentar tanpa larik: jangan sampai hilang
  }
  const ref = doc.addObject(dict);
  list.push(ref);
  return ref;
}

function newAnnot(ctx, subtype, spec, entries) {
  const { doc } = ctx;
  const dict = doc.newDictionary();
  dict.put('Type', doc.newName('Annot'));
  dict.put('Subtype', doc.newName(subtype));
  if (ctx.pageObj.isIndirect()) dict.put('P', ctx.pageObj);
  dict.put('F', FLAG.PRINT);
  const taken = new Set(entries.map((e) => e.id));
  const wanted = String(spec.id || '') || `x${crypto.createHash('sha1').update(JSON.stringify(spec)).digest('hex').slice(0, 24)}`;
  let id = wanted;
  for (let n = 2; taken.has(id); n++) id = `${wanted}-${n}`;
  dict.put('NM', doc.newString(id));
  stampMeta(ctx, dict, spec);
  return { dict, subtype, id, index: -1, keys: keysOf(dict) };
}
function stampMeta(ctx, dict, spec) {
  if (spec.author !== undefined) putText(ctx, dict, 'T', spec.author);
  putDate(ctx, dict, 'CreationDate', spec.createdAt);
  putDate(ctx, dict, 'M', spec.modifiedAt || spec.createdAt);
}

/** Beri /NM pada komentar ber-id kembar sebelum halaman berubah, supaya id lainnya tidak bergeser setelah satu dihapus. */
function settleIds(ctx, entries, target = null) {
  for (const e of entries) {
    if (!e.ambiguous && !(e === target && e.nm !== e.id)) continue;
    makeIndirect(ctx, e);
    e.dict.put('NM', ctx.doc.newString(e.id));
  }
}
function makeIndirect(ctx, e) {
  if (e.number) return;
  const ref = ctx.doc.addObject(e.dict);
  annotArray(ctx).put(e.index, ref);
  Object.assign(e, { ref, number: ref.asIndirect(), dict: ref.resolve() });
}

function findEntry(index, id) {
  const e = index.entries.find((x) => x.id === id);
  if (!e) throw new AnnotError('Komentar itu sudah tidak ada di halaman ini.', 'NOT_FOUND');
  return e;
}

const done = (ctx, id) => ({ id, affectedPages: [ctx.pageIndex] });

function createReply(ctx, index, spec) {
  const { doc } = ctx;
  const parent = findEntry(index, spec.replyTo);
  linkReplies(index.entries);
  settleIds(ctx, index.entries, parent);
  makeIndirect(ctx, parent);
  const isState = spec.status !== undefined;
  if (isState && !STATES[spec.status]) throw new AnnotError('Status komentar tidak dikenal.');
  const e = newAnnot(ctx, 'Text', spec, index.entries);
  const author = String(spec.author || '');
  let target = parent;
  if (isState) {
    // Status berikutnya dari orang yang sama membalas statusnya yang lama, sesuai aturan PDF.
    for (const s of index.entries) {
      if (!s.isState || !s.number || textOf(s.keys.T) !== author) continue;
      let subject = s.parent;
      while (subject?.isState) subject = subject.parent;
      if (subject === parent) target = s;
    }
    e.dict.put('StateModel', doc.newString('Review'));
    e.dict.put('State', doc.newString(STATES[spec.status]));
  }
  e.dict.put('IRT', target.ref);
  e.dict.put('RT', doc.newName('R'));
  e.dict.put('Rect', numbersOf(parent.dict.get('Rect'))?.slice(0, 4) || [0, 0, 20, 20]);
  e.dict.put('Name', doc.newName('Comment'));
  e.dict.put('F', FLAG.PRINT | FLAG.NO_ZOOM | FLAG.NO_ROTATE | (isState ? FLAG.HIDDEN : 0));
  putText(ctx, e.dict, 'Contents', spec.contents || (isState ? `${STATE_TEXT[spec.status]}${author ? ` oleh ${author}` : ''}` : ''));
  // Balasan tampil di daftar komentar, bukan sebagai ikon kedua di atas komentar induknya.
  const ap = doc.newDictionary();
  ap.put('N', doc.addStream(' ', formDict(ctx, [0, 0, 1, 1], null, doc.newDictionary())));
  e.dict.put('AP', ap);
  appendAnnot(ctx, e.dict);
  return done(ctx, e.id);
}

/** Salinan nilai langsung; objek tak langsung tetap dirujuk. Kamus langsung tidak boleh dimiliki dua induk sekaligus. */
function cloneValue(doc, o) {
  if (o.isIndirect() || !(o.isArray() || o.isDictionary())) return o;
  const isArray = o.isArray();
  const copy = isArray ? doc.newArray() : doc.newDictionary();
  if (isArray) for (let i = 0; i < o.length; i++) copy.push(cloneValue(doc, o.get(i)));
  else o.forEach((v, k) => copy.put(k, cloneValue(doc, v)));
  return copy;
}

const NOT_COPIED = new Set(['NM', 'P', 'Popup', 'IRT', 'RT', 'Parent', 'StructParent', 'AP', 'AS', 'CreationDate', 'M']);

function createCopy(mupdf, doc, ctx, index, spec) {
  const from = spec.copyFrom;
  const src = from.pageIndex === ctx.pageIndex ? ctx : openPage(mupdf, doc, from.pageIndex);
  const original = findEntry(src === ctx ? index : indexAnnots(src), from.id);
  const a = readAnnot(src, original);
  const { id, author, createdAt } = spec;
  settleIds(ctx, index.entries);
  const e = newAnnot(ctx, original.subtype, { ...spec, id: id || undefined, author, createdAt }, index.entries);
  for (const [k, v] of Object.entries(original.keys)) {
    if (NOT_COPIED.has(k) || (k === 'T' && author !== undefined)) continue;
    e.dict.put(k, cloneValue(doc, v));
  }
  const look = normalAppearance(original.dict);
  if (look) {
    const raw = look.readRawStream();
    const form = doc.newDictionary();
    keysEach(look, (v, k) => k !== 'Length' && form.put(k, cloneValue(doc, v)));
    const ap = doc.newDictionary();
    ap.put('N', doc.addRawStream(raw, form));
    core.destroyQuietly(raw);
    e.dict.put('AP', ap);
  }
  // Bawa seluruh geometri dari ruang halaman asal ke ruang halaman tujuan pada ukuran yang sama, lalu geser atau ubah ukurannya.
  const box = boxFrom(spec, a);
  const scale = { x: (box.wNorm * ctx.width) / (a.wNorm * src.width || 1), y: (box.hNorm * ctx.height) / (a.hNorm * src.height || 1) };
  const upright = staysUpright(original);
  const same = Math.abs(scale.x - 1) < 1e-3 && Math.abs(scale.y - 1) < 1e-3;
  const sx = a.wNorm > 0 ? scale.x : 1;
  const sy = a.hNorm > 0 ? scale.y : 1;
  const [X0, Y1] = [a.xNorm * src.width, src.height - a.yNorm * src.height];
  const [tx, ty] = [box.xNorm * ctx.width, ctx.height - box.yNorm * ctx.height];
  const visual = [sx, 0, 0, sy, tx - X0 * sx, ty - Y1 * sy];
  const M = mupdf.Matrix.concat(mupdf.Matrix.concat(mupdf.Matrix.invert(src.toUser), visual), ctx.toUser);
  e.keys = keysOf(e.dict);
  mapGeometry(ctx, e, (x, y) => apply(M, x, y));
  const rect = numbersOf(e.keys.Rect);
  if (upright) e.dict.put('Rect', boxToPage(ctx, original, box));
  else if (rect?.length >= 4) e.dict.put('Rect', mapRect(M, rect));
  const otherUnit = Math.abs(src.unit - ctx.unit) > 1e-9;
  if (otherUnit) {
    // Ukuran huruf, tebal garis, dan skala ukur tersimpan dalam satuan halaman, yang berbeda di halaman tujuan.
    if (e.subtype === 'FreeText') writeTextStyle(ctx, e.dict, { ...a, borderColor: a.color });
    if (!BORDERLESS.has(a.type)) writeBorder(ctx, e, { width: a.borderWidth });
    if (a.type.startsWith('measure-') && a.measure?.ratio) writeMeasure(ctx, e.dict, a.measure);
  }
  const turned = !upright && (Math.abs(M[1]) > 1e-6 || Math.abs(M[2]) > 1e-6 || M[0] < 0);
  const rd = numbersOf(e.keys.RD);
  const clean = keysOf(e.dict);
  if (look && !upright && (turned || !same || otherUnit)) {
    const n = e.dict.get('AP', 'N');
    n.put('Matrix', mupdf.Matrix.concat(numbersOf(n.get('Matrix')) || [1, 0, 0, 1, 0, 0], [M[0], M[1], M[2], M[3], 0, 0]));
    if (rd && turned && e.subtype === 'FreeText') e.dict.put('Rotate', pageRotation(ctx));
  }
  e.keys = clean;
  appendAnnot(ctx, e.dict);
  if (!same || (rd && turned) || !look) {
    if (e.subtype === 'FreeText' && rd && turned) {
      // Kotak teks dihitung dari sisi-sisi yang ikut berputar.
      const inner = mapRect(M, boxToPage(src, original, a));
      const outer = numbersOf(e.dict.get('Rect'));
      e.dict.put('RD', [inner[0] - outer[0], inner[1] - outer[1], outer[2] - inner[2], outer[3] - inner[3]].map((v) => Math.max(0, v)));
      e.keys = keysOf(e.dict);
    }
    const b = readAnnot(ctx, e);
    if (canDraw(b, e)) redraw(ctx, e);
  }
  return done(ctx, e.id);
}
const keysEach = (o, fn) => o.forEach((v, k) => fn(v, k));
const pageRotation = (ctx) => (((Math.round(numberOf(ctx.pageObj.getInheritable('Rotate'), 0) / 90) * 90) % 360) + 360) % 360;

function createAnnotation(mupdf, pdfDoc, spec) {
  return guarded('Komentar gagal dibuat di halaman ini.', () => {
    if (!spec || typeof spec !== 'object') throw new AnnotError('Data komentar tidak lengkap.');
    const ctx = openPage(mupdf, pdfDoc, spec.pageIndex);
    const index = indexAnnots(ctx);
    if (spec.replyTo) return createReply(ctx, index, spec);
    if (spec.copyFrom) return createCopy(mupdf, pdfDoc, ctx, index, spec);

    const { type } = spec;
    if (!SUBTYPE[type]) throw new AnnotError('Jenis komentar ini tidak bisa dibuat.');
    const s = { color: '#dc2626', opacity: 1, borderWidth: 1.5, ...DEFAULTS[type] };
    for (const [k, v] of Object.entries(spec)) if (v !== undefined) s[k] = v;
    const subtype = type === 'cloud' && s.vertices ? 'Polygon' : SUBTYPE[type];
    const doc = pdfDoc;
    const e = newAnnot(ctx, subtype, s, index.entries);
    const { dict } = e;
    if (s.subject) putText(ctx, dict, 'Subj', s.subject);
    putText(ctx, dict, 'Contents', s.contents ?? (type === 'attachment' ? s.fileName : ''));
    if (INTENT[type]) dict.put('IT', doc.newName(INTENT[type]));
    if (type === 'cloud' && subtype === 'Polygon') dict.put('IT', doc.newName('PolygonCloud'));
    writeOpacity(dict, s.opacity);
    const flags = FLAG.PRINT | (s.locked ? FLAG.LOCKED | FLAG.LOCKED_CONTENTS : 0) | (s.hidden ? FLAG.HIDDEN : 0);
    dict.put('F', s.print === false ? flags & ~FLAG.PRINT : flags);

    // ---- geometri ----
    let box = null;
    if (MARKUP_SUBTYPE[type]) writeGeometry(ctx, e, { quads: s.quads || [] });
    else if (type === 'ink') writeGeometry(ctx, e, { inkList: s.inkList || [] });
    else if (subtype === 'Line') writeGeometry(ctx, e, { line: s.line || [] });
    else if (subtype === 'Polygon' || subtype === 'PolyLine') writeGeometry(ctx, e, { vertices: s.vertices || [] });
    else {
      box = boxFrom(s);
      if (!(box.wNorm > 0 && box.hNorm > 0)) throw new AnnotError('Ukuran komentar harus lebih besar dari nol.');
    }

    // ---- gaya ----
    if (type === 'stamp') writeColors(ctx, e, { color: s.stamp?.color || spec.color || '#dc2626' });
    else if (type !== 'image') writeColors(ctx, e, s);
    if (!BORDERLESS.has(type)) writeBorder(ctx, e, { width: subtype === 'FreeText' && !s.color ? 0 : s.borderWidth, style: type === 'cloud' ? 'cloudy' : s.borderStyle });
    if (subtype === 'Line' || subtype === 'PolyLine') writeEndings(ctx, dict, subtype, s.lineEndings);
    if (subtype === 'FreeText') {
      const style = {
        fontSize: clamp(finiteOr(s.fontSize, 12), 1, 1000),
        fontName: String(s.fontName || 'Helvetica'),
        bold: Boolean(s.bold),
        italic: Boolean(s.italic),
        textColor: core.rgb01ToHex(hexColor(s.textColor || '#111827', 'Warna teks')),
        borderColor: s.color && s.borderWidth > 0 ? s.color : null,
        align: ['left', 'center', 'right'].includes(s.align) ? s.align : 'left',
      };
      if (s.color) hexColor(s.color, 'Warna');
      writeTextStyle(ctx, dict, style);
      const turn = pageRotation(ctx);
      if (turn) dict.put('Rotate', turn);
      growForText(ctx, box, { ...style, contents: String(s.contents ?? ''), color: s.color, borderWidth: s.borderWidth });
      if (type === 'callout') {
        const line = s.calloutLine?.length > 1 ? s.calloutLine : null;
        const tip = line ? pointOf(line[0]) : [Math.max(0, box.xNorm - 40 / ctx.width), Math.min(1, box.yNorm + box.hNorm + 30 / ctx.height)];
        writeGeometry(ctx, e, { calloutLine: line || [tip, calloutAnchor(box, tip)] });
        writeEndings(ctx, dict, subtype, s.lineEndings || ['OpenArrow', 'None']);
      }
    }
    if (type.startsWith('measure-')) {
      writeMeasure(ctx, dict, s.measure || {});
      if (type === 'measure-distance') dict.put('Cap', true);
      if (!String(s.contents ?? '').trim()) {
        e.keys = keysOf(dict);
        putText(ctx, dict, 'Contents', measureOf(ctx, readAnnot(ctx, e), dictOf(dict.get('Measure'))).caption);
      }
    }
    if (type === 'note') dict.put('Name', doc.newName(s.icon || 'Comment'));
    if (type === 'attachment') {
      dict.put('Name', doc.newName(s.icon || 'Paperclip'));
      dict.put('FS', attachFile(ctx, s));
    }
    if (box) dict.put('Rect', boxToPage(ctx, e, box));
    if (type === 'stamp') {
      const label = String(s.stamp?.label || s.contents || '').trim();
      if (!label) throw new AnnotError('Isi tulisan stempelnya.');
      const own = doc.newDictionary();
      own.put('Label', doc.newString(label));
      own.put('Sublabel', doc.newString(String(s.stamp?.sublabel || '')));
      dict.put('PSPStamp', own);
      dict.put('Name', doc.newName(`PSP${label.replace(/[^A-Za-z0-9]/g, '') || 'Stempel'}`));
    }
    if (type === 'image') {
      dict.put('PSPKind', doc.newName('image'));
      dict.put('Name', doc.newName('PSPGambar'));
      redraw(ctx, e, (c, a, _e, sketch) => drawImage(c, a, s.image, sketch));
    } else redraw(ctx, e);
    appendAnnot(ctx, dict);
    return done(ctx, e.id);
  });
}

function writeOpacity(dict, value) {
  const opacity = clamp(finiteOr(value, 1), 0, 1);
  if (opacity < 1) dict.put('CA', opacity);
  else dict.delete('CA');
}

/** Tinggi kotak ditambah ke bawah (sampai tepi halaman) bila teksnya tidak muat, supaya tidak ada baris yang terpotong. */
function growForText(ctx, box, a) {
  if (!a.contents) return;
  const needed = neededTextHeight(ctx, { ...a, ...box });
  if (needed > box.hNorm) box.hNorm = Math.max(box.hNorm, Math.min(needed, 1 - box.yNorm));
}

/** Isi lampiran dari disk, atau dari `fileData` (base64) bila berasal dari komentar yang diimpor atau disalin. */
function attachFile(ctx, { filePath, fileName, fileData, createdAt, fileCreatedAt }) {
  if (!filePath && !fileData) throw new AnnotError('Pilih file yang akan dilampirkan.');
  const name = path.basename(String(fileName || filePath || 'lampiran'));
  if (fileData) return core.createFileSpec(ctx.doc, { name, bytes: Buffer.from(fileData, 'base64'), createdAt: createdAt ? new Date(createdAt) : undefined });
  let bytes;
  let stat;
  try {
    stat = fs.statSync(filePath);
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') throw new AnnotError(`File "${name}" tidak ditemukan, jadi tidak bisa dilampirkan.`, 'NOT_FOUND');
    throw new AnnotError(`File "${name}" tidak bisa dibaca. Tutup aplikasi yang memakainya, lalu coba lagi.`, 'UNREADABLE');
  }
  return core.createFileSpec(ctx.doc, { name, bytes, createdAt: fileCreatedAt || stat.birthtime, modifiedAt: stat.mtime });
}

// ============================================================================
// 7. MENGUBAH & MENGHAPUS
// ============================================================================
/** Terapkan fungsi titik (ruang halaman) ke semua kunci geometri. */
function mapGeometry(ctx, e, fn, { callout = true } = {}) {
  const map = (list) => pairs(list).flatMap(([x, y]) => fn(x, y));
  for (const key of ['QuadPoints', 'Vertices', 'L', callout ? 'CL' : null]) {
    const list = key && numbersOf(e.keys[key]);
    if (list?.length) e.dict.put(key, map(list));
  }
  const strokes = solid(e.keys.InkList);
  if (strokes?.isArray()) {
    const out = ctx.doc.newArray();
    for (let i = 0; i < strokes.length; i++) out.push(map(numbersOf(strokes.get(i)) || []));
    e.dict.put('InkList', out);
  }
}

/** Pindahkan komentar ke kotak baru. Mengembalikan true bila tampilannya harus digambar ulang. */
function moveTo(ctx, e, a, box) {
  const rect = numbersOf(e.keys.Rect);
  const near = (p, q, size) => Math.abs(p - q) * size < 0.02;
  const sameSize = near(box.wNorm, a.wNorm, ctx.width) && near(box.hNorm, a.hNorm, ctx.height);
  const still = sameSize && near(box.xNorm, a.xNorm, ctx.width) && near(box.yNorm, a.yNorm, ctx.height);
  if (still) return false;
  if (a.type === 'callout' && a.calloutLine) {
    const [tip, ...rest] = a.calloutLine;
    const follow = ([x, y]) => [a.wNorm ? box.xNorm + ((x - a.xNorm) / a.wNorm) * box.wNorm : x, a.hNorm ? box.yNorm + ((y - a.yNorm) / a.hNorm) * box.hNorm : y];
    const calloutLine = rest.length > 1 ? [tip, ...rest.map(follow)] : [tip, calloutAnchor(box, tip)];
    writeGeometry(ctx, e, { calloutLine });
    e.dict.put('Rect', boxToPage(ctx, e, box));
    e.dict.delete('RD');
    return true;
  }
  if (sameSize && rect?.length >= 4) {
    // Hanya bergeser: cukup pindahkan /Rect, tampilan asli (juga buatan aplikasi lain) tetap utuh.
    const from = ctx.toPage(a.xNorm, a.yNorm);
    const to = ctx.toPage(box.xNorm, box.yNorm);
    const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
    mapGeometry(ctx, e, (x, y) => [x + dx, y + dy]);
    e.dict.put('Rect', [rect[0] + dx, rect[1] + dy, rect[2] + dx, rect[3] + dy]);
    return false;
  }
  const points = a.quads?.flatMap(pairs) || a.inkList?.flat() || a.vertices || (a.line && pairs(a.line));
  if (points?.length) {
    // Tebal garis tidak ikut membesar, jadi yang diskalakan adalah titik-titiknya di dalam tepi yang tetap.
    const h = hull(points);
    const axis = (p0, p1, b0, b1, n0, n1) => {
      const pads = [Math.max(0, p0 - b0), Math.max(0, b1 - p1)];
      const room = n1 - n0 - pads[0] - pads[1];
      if (p1 - p0 < 1e-9) return (v) => v - (p0 + p1) / 2 + (n0 + n1) / 2;
      if (room > 0) return (v) => n0 + pads[0] + ((v - p0) / (p1 - p0)) * room;
      return (v) => n0 + ((v - b0) / (b1 - b0 || 1)) * (n1 - n0);
    };
    const fx = axis(h[0], h[2], a.xNorm, a.xNorm + a.wNorm, box.xNorm, box.xNorm + box.wNorm);
    const fy = axis(h[1], h[3], a.yNorm, a.yNorm + a.hNorm, box.yNorm, box.yNorm + box.hNorm);
    mapGeometry(ctx, e, (x, y) => {
      const [nx, ny] = ctx.toNorm(x, y);
      return ctx.toPage(fx(nx), fy(ny));
    });
  }
  e.dict.put('Rect', boxToPage(ctx, e, box));
  if (e.subtype !== 'FreeText' && e.subtype !== 'Caret') return true;
  e.dict.delete('RD');
  return true;
}

function updateAnnotation(mupdf, pdfDoc, { pageIndex, id, patch } = {}) {
  return guarded('Komentar ini gagal diubah.', () => {
    const p = patch || {};
    const ctx = openPage(mupdf, pdfDoc, pageIndex);
    const index = indexAnnots(ctx);
    const e = findEntry(index, id);
    settleIds(ctx, index.entries, e);
    makeIndirect(ctx, e);
    const { dict } = e;
    e.keys = keysOf(dict);
    const a = readAnnot(ctx, e);
    const given = (key) => p[key] !== undefined;
    const isText = e.subtype === 'FreeText';
    const isMeasure = a.type.startsWith('measure-');
    const oldMeasure = isMeasure ? measureOf(ctx, a, dictOf(e.keys.Measure)) : null;
    let visual = false;

    // ---- keterangan ----
    if (given('author')) putText(ctx, dict, 'T', p.author);
    if (given('subject')) putText(ctx, dict, 'Subj', p.subject);
    if (given('contents') && String(p.contents ?? '') !== a.contents) {
      putText(ctx, dict, 'Contents', p.contents);
      dict.delete('RC'); // versi berformatnya masih berisi teks lama
      visual = isText || isMeasure || isSet(e.keys.Cap);
    }
    putDate(ctx, dict, 'M', p.modifiedAt);
    let flags = numberOf(e.keys.F, 0);
    if (given('locked')) flags = p.locked ? flags | FLAG.LOCKED | FLAG.LOCKED_CONTENTS : flags & ~LOCK_BITS;
    if (given('hidden')) flags = p.hidden ? flags | FLAG.HIDDEN : flags & ~(FLAG.HIDDEN | FLAG.NO_VIEW);
    if (given('print')) flags = p.print ? flags | FLAG.PRINT : flags & ~FLAG.PRINT;
    if (flags !== numberOf(e.keys.F, 0)) dict.put('F', flags);

    // ---- gaya ----
    if (given('icon') && (a.type === 'note' || a.type === 'attachment') && p.icon) {
      dict.put('Name', pdfDoc.newName(String(p.icon)));
      visual = true;
    }
    if (given('color') || given('interiorColor')) {
      writeColors(ctx, e, p);
      visual = true;
    }
    if (isText) {
      let color = given('color') ? p.color : a.color;
      let width = given('borderWidth') ? finiteOr(p.borderWidth, 0) : a.borderWidth;
      // Warna tepi tanpa tebal, atau tebal tanpa warna, tidak akan terlihat; lengkapi pasangannya.
      if (given('color') && color && !(width > 0)) width = 1;
      if (given('borderWidth') && width > 0 && !color) color = textColorOf(p, a);
      if (!color) width = 0;
      if (color) hexColor(color, 'Warna');
      const restyled = ['fontSize', 'textColor', 'align', 'fontName', 'bold', 'italic'].some(given);
      if (restyled || given('color') || given('borderWidth')) {
        writeTextStyle(ctx, dict, {
          fontSize: clamp(finiteOr(p.fontSize, a.fontSize), 1, 1000),
          fontName: String(p.fontName || a.fontName),
          bold: p.bold ?? a.bold,
          italic: p.italic ?? a.italic,
          textColor: textColorOf(p, a),
          borderColor: color && width > 0 ? color : null,
          align: ['left', 'center', 'right'].includes(p.align) ? p.align : a.align,
        });
        dict.delete('RC');
        visual = true;
      }
      if (given('color') || given('borderWidth') || given('borderStyle')) {
        writeBorder(ctx, e, { width, style: p.borderStyle });
        visual = true;
      }
    } else if (!BORDERLESS.has(a.type) && (given('borderWidth') || given('borderStyle'))) {
      writeBorder(ctx, e, { width: p.borderWidth, style: p.borderStyle });
      visual = true;
    }
    if (given('lineEndings') && a.lineEndings) {
      writeEndings(ctx, dict, e.subtype, p.lineEndings);
      visual = true;
    }

    // ---- geometri ----
    const explicit = {};
    if (given('line') && e.subtype === 'Line') explicit.line = p.line;
    if (given('vertices') && (e.subtype === 'Polygon' || e.subtype === 'PolyLine')) explicit.vertices = p.vertices;
    if (given('inkList') && e.subtype === 'Ink') explicit.inkList = p.inkList;
    if (given('quads') && a.quads) explicit.quads = p.quads;
    const boxed = ['xNorm', 'yNorm', 'wNorm', 'hNorm'].some(given);
    let moved = false;
    if (Object.keys(explicit).length) {
      writeGeometry(ctx, e, explicit);
      visual = moved = true;
    } else if (boxed || isText) {
      const box = boxFrom(boxed ? p : {}, a);
      if (boxed && (box.wNorm < 0 || box.hNorm < 0 || (!(box.wNorm > 0 || a.wNorm === 0) || !(box.hNorm > 0 || a.hNorm === 0)))) throw new AnnotError('Ukuran komentar harus lebih besar dari nol.');
      if (isText && (given('contents') || given('fontSize') || given('fontName'))) {
        growForText(ctx, box, { ...a, contents: String(p.contents ?? a.contents), fontSize: clamp(finiteOr(p.fontSize, a.fontSize), 1, 1000), fontName: String(p.fontName || a.fontName) });
      }
      moved = JSON.stringify(box) !== JSON.stringify(boxFrom({}, a));
      if (moved && moveTo(ctx, e, a, box)) visual = true;
    }
    if (given('calloutLine') && a.type === 'callout') {
      writeGeometry(ctx, e, { calloutLine: p.calloutLine });
      visual = true;
    }
    if (isMeasure && moved && oldMeasure && !given('contents')) {
      e.keys = keysOf(dict);
      const now = measureOf(ctx, readAnnot(ctx, e), dictOf(e.keys.Measure));
      if (now.caption !== oldMeasure.caption) {
        putText(ctx, dict, 'Contents', refreshCaption(a.contents, oldMeasure, now));
        dict.delete('RC');
        visual = true;
      }
    }

    // ---- tampilan ----
    const hadLook = Boolean(normalAppearance(dict));
    if (given('opacity')) {
      writeOpacity(dict, p.opacity);
      visual = true;
    }
    e.keys = keysOf(dict);
    const fresh = readAnnot(ctx, e);
    const ownStamp = e.subtype === 'Stamp' && !given('color');
    if (canDraw(fresh, e) && !ownStamp) {
      if (visual || (moved && !hadLook)) redraw(ctx, e);
    } else if (given('opacity')) fadeAppearance(ctx, dict, clamp(finiteOr(p.opacity, 1), 0, 1), a.opacity);
    return done(ctx, e.id);
  });
}
const textColorOf = (p, a) => (p.textColor ? core.rgb01ToHex(hexColor(p.textColor, 'Warna teks')) : a.textColor);

function deleteAnnotation(mupdf, pdfDoc, { pageIndex, id } = {}) {
  return guarded('Komentar ini gagal dihapus.', () => {
    const ctx = openPage(mupdf, pdfDoc, pageIndex);
    const index = indexAnnots(ctx);
    const target = findEntry(index, id);
    linkReplies(index.entries);
    settleIds(ctx, index.entries);
    const gone = new Set([target]);
    const isReply = Boolean(target.parent);
    if (isReply) {
      for (const e of index.entries) {
        if (e.parent !== target) continue;
        if (!e.isState) {
          // Balasan atas balasan ini milik orang lain: naikkan ke induknya.
          e.dict.put('IRT', target.parent.number ? target.parent.ref : target.dict.get('IRT'));
          e.parent = null;
        }
      }
    }
    for (let grew = true; grew; ) {
      grew = false;
      for (const e of index.entries) {
        if (gone.has(e) || !e.parent || !gone.has(e.parent)) continue;
        gone.add(e);
        grew = true;
      }
    }
    for (const e of index.entries) {
      if (gone.has(e) || !gone.has(e.groupedWith)) continue;
      e.dict.delete('IRT');
      e.dict.delete('RT');
    }
    const numbers = new Set([...gone].map((e) => e.number).filter(Boolean));
    const indexes = new Set([...gone].map((e) => e.index));
    const popupOf = new Set([...gone].map((e) => (isSet(e.keys.Popup) && e.keys.Popup.isIndirect() ? e.keys.Popup.asIndirect() : 0)).filter(Boolean));
    for (const pop of index.popups) {
      const parent = pop.dict.get('Parent');
      if (popupOf.has(pop.number) || (isSet(parent) && parent.isIndirect() && numbers.has(parent.asIndirect()))) indexes.add(pop.index);
    }
    const { list } = index;
    for (let i = list.length - 1; i >= 0; i--) {
      const ref = list.get(i);
      if (indexes.has(i) || (ref.isIndirect() && numbers.has(ref.asIndirect()))) list.delete(i);
    }
    return done(ctx, id);
  });
}

function readAttachment(mupdf, pdfDoc, { pageIndex, id } = {}) {
  return guarded('Lampiran gagal dibaca.', () => {
    const ctx = openPage(mupdf, pdfDoc, pageIndex);
    const e = findEntry(indexAnnots(ctx), id);
    const spec = dictOf(e.keys.FS);
    if (!spec) throw new AnnotError('Komentar ini tidak punya file lampiran di dalam dokumen.', 'NO_FILE');
    const info = core.readFileSpec(spec);
    const bytes = info.read();
    if (!bytes) throw new AnnotError('Isi lampiran ini tidak tersimpan di dalam dokumen.', 'NO_FILE');
    return { fileName: info.fileName, bytes };
  });
}

/** Pesan teknis MuPDF tidak boleh sampai ke pengguna. */
function guarded(message, fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof AnnotError || core.isOutOfMemory(err)) throw err; // memori habis bukan salah komentar atau halamannya
    const wrapped = new AnnotError(message);
    wrapped.cause = err;
    throw wrapped;
  }
}

module.exports = { listAnnotations, createAnnotation, updateAnnotation, deleteAnnotation, readAttachment };
